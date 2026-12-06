// 本地 HTTP 接送台：住户呼叫器、物业调度、现场核对都走这一个本地端口。
// 只使用 Node 内置 http。设备侧通过 TCP 台架连接。
//
// 端点：
//   POST /request       住户呼叫（出发/到达门区、随行、轮椅、连廊等候上限）
//   POST /order/:id/dispatch   物业派停靠给某台梯（可 legIndex 多次）
//   POST /order/:id/confirm    呼叫器确认 未上/登车/退出
//   POST /order/:id/presence   分批过门时核对该组位置
//   POST /order/:id/recall     退回起点后同席位重呼
//   POST /order/:id/delay      未上梯者接受稍迟出发
//   POST /order/:id/cancel
//   GET  /order/:id            呼叫器视图
//   GET  /order/:id/segments   还能走哪一段
//   GET  /ledger               承诺台账（?orderId=）
//   GET  /report               物业核对（失联重连/停靠可能开门/真实余位）
//   POST /observe              现场注入观测
//   POST /replay               班次资料重放
//   POST /device/:id/offline|online
//   POST /fault                门故障
//   POST /priority             人工插入优先停靠

import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { normalizeSite } from './site.mjs'
import { EvidenceBook } from './evidence.mjs'
import { SlotManager } from './slots.mjs'
import { TransferService } from './service.mjs'
import { clientsFor } from './bench-client.mjs'

export async function createService({ sitePath, shiftPath, endpoints = {}, clock = null, mode = 'live' }) {
  const site = normalizeSite(JSON.parse(await readFile(sitePath, 'utf8')))
  let observations = []
  if (shiftPath) {
    const shift = JSON.parse(await readFile(shiftPath, 'utf8'))
    observations = shift.observations ?? []
  }
  const evidence = new EvidenceBook(site, observations)
  const startedAt = Date.now()
  // 测试可用外部时钟；运行时以班始后的真实秒数计。
  const clockFn = clock ?? (() => Math.floor((Date.now() - startedAt) / 1000))
  const slots = new SlotManager(site, { now: clockFn })
  const benches = mode === 'live' ? clientsFor(site, endpoints) : new Map()
  const service = new TransferService({ site, evidence, slots, benches, clock: clockFn })
  return { site, evidence, slots, benches, service, clock: clockFn }
}

function json(res, status, body) {
  const payload = JSON.stringify(body, null, 2)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload) })
  res.end(payload)
}

function routeOf(url) {
  const parsed = new URL(url, 'http://127.0.0.1')
  const parts = parsed.pathname.split('/').filter(Boolean)
  return { parts, query: parsed.searchParams }
}

export function startServer(context, port = 0) {
  const { service, evidence } = context
  const server = createServer(async (req, res) => {
    try {
      const { parts, query } = routeOf(req.url)
      const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readJson(req) : {}
      const method = req.method
      if (method === 'GET' && parts.length === 0) return json(res, 200, { ok: true, service: 'corridor-lift-transfer' })
      if (method === 'POST' && parts[0] === 'request') return json(res, 200, service.request(body))
      if (parts[0] === 'order' && parts.length >= 2) {
        const id = decodeURIComponent(parts[1])
        const action = parts[2]
        if (method === 'GET' && !action) return json(res, 200, service.view(service.order(id)))
        if (method === 'GET' && action === 'segments') return json(res, 200, service.walkableSegments(id, body.at))
        if (method === 'POST' && action === 'dispatch') return json(res, 200, await service.dispatch(id, body))
        if (method === 'POST' && action === 'confirm') return json(res, 200, service.confirm(id, body))
        if (method === 'POST' && action === 'presence') return json(res, 200, service.presence(id, body.at))
        if (method === 'POST' && action === 'recall') return json(res, 200, service.recall(id, body))
        if (method === 'POST' && action === 'delay') return json(res, 200, service.acceptDelay(id, body))
        if (method === 'POST' && action === 'cancel') return json(res, 200, service.cancel(id, body))
        if (method === 'POST' && action === 'return') return json(res, 200, service.markReturnedToOrigin(id, body))
        if (method === 'POST' && action === 'leave-standby') return json(res, 200, service.leaveStandby(id, body))
      }
      if (method === 'GET' && parts[0] === 'ledger') return json(res, 200, service.ledger({ orderId: query.get('orderId') }))
      if (method === 'GET' && parts[0] === 'report') {
        service.tick(body.at ?? context.clock())
        return json(res, 200, service.report(context.clock()))
      }
      if (method === 'GET' && parts[0] === 'snapshot') return json(res, 200, service.snapshot())
      if (method === 'POST' && parts[0] === 'observe') return json(res, 200, await service.observe(body))
      if (method === 'POST' && parts[0] === 'replay') {
        const shift = JSON.parse(await readFile(body.path, 'utf8'))
        const results = []
        for (const row of shift.observations ?? []) results.push(service.replay(row))
        return json(res, 200, { replayed: results.filter(r => r.fresh).length, results })
      }
      if (method === 'POST' && parts[0] === 'fault') return json(res, 200, service.fault(body))
      if (method === 'POST' && parts[0] === 'fault-clear') return json(res, 200, service.clearFault(body))
      if (method === 'POST' && parts[0] === 'priority') return json(res, 200, service.priorityStop(body))
      if (method === 'POST' && parts[0] === 'device' && parts.length >= 3) {
        const id = decodeURIComponent(parts[1])
        if (parts[2] === 'offline') return json(res, 200, service.markOffline(id, body))
        if (parts[2] === 'online') return json(res, 200, await service.markOnline(id, body))
      }
      if (method === 'POST' && parts[0] === 'tick') return json(res, 200, service.tick(body.at))
      if (method === 'GET' && parts[0] === 'evidence') {
        return json(res, 200, {
          samples: evidence.samples.length,
          pending: evidence.pending.length,
          rejections: evidence.rejections,
          idle: [...evidence.idle.values()],
        })
      }
      return json(res, 404, { ok: false, error: '未知端点' })
    } catch (error) {
      json(res, error.code ? 400 : 500, { ok: false, error: error.message, code: error.code ?? null })
    }
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => resolve(server))
  })
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let raw = ''
    req.on('data', chunk => {
      raw += chunk
      if (raw.length > 1 << 20) { reject(new Error('请求体过大')); req.destroy() }
    })
    req.on('end', () => {
      if (!raw.trim()) return resolve({})
      try { resolve(JSON.parse(raw)) } catch (error) { reject(new Error('请求体不是 JSON')) }
    })
    req.once('error', reject)
  })
}

async function main() {
  const [port = '0', sitePath = 'data/site.json', shiftPath = 'data/shift.json'] = process.argv.slice(2)
  const endpoints = {}
  for (const [index, arg] of process.argv.slice(2).entries()) {
    if (arg.startsWith('--west=')) endpoints.west = Number(arg.slice(7))
    if (arg.startsWith('--east=')) endpoints.east = Number(arg.slice(7))
  }
  const live = Object.keys(endpoints).length > 0
  const context = await createService({ sitePath, shiftPath, endpoints, mode: live ? 'live' : 'offline' })
  const server = await startServer(context, Number(port))
  console.log(JSON.stringify({ service: 'corridor-lift-transfer', port: server.address().port, mode: live ? 'live' : 'offline' }))
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(error => { console.error(error.message); process.exitCode = 1 })
}
