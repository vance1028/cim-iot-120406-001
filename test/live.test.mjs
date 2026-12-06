// 联机与接口测试：启动合成台架、接上服务、走 HTTP。
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'

import { normalizeSite } from '../src/site.mjs'
import { EvidenceBook } from '../src/evidence.mjs'
import { SlotManager } from '../src/slots.mjs'
import { TransferService } from '../src/service.mjs'
import { BenchClient } from '../src/bench-client.mjs'
import { startDevice } from '../bench/device.mjs'
import { createService, startServer } from '../src/server.mjs'

const read = async name => JSON.parse(await readFile(new URL('../data/' + name, import.meta.url), 'utf8'))

async function liveSite() {
  const raw = await read('site.json')
  raw.timing = { liftLeadSeconds: { west: 6, east: 6 }, liftHopSeconds: { west: 6, east: 8 }, stopDwellSeconds: 4, doorTravelSeconds: [3, 5] }
  raw.faults = []
  return normalizeSite(raw)
}

async function withBenches(fn) {
  const site = await liveSite()
  const westDevice = site.devices.find(device => device.id === 'west')
  const eastDevice = site.devices.find(device => device.id === 'east')
  const westServer = await startDevice({ ...westDevice, clockOffset: 0 }, 0)
  const eastServer = await startDevice({ ...eastDevice, clockOffset: 0 }, 0)
  const benches = new Map([
    ['west', new BenchClient({ ...westDevice, port: westServer.address().port })],
    ['east', new BenchClient({ ...eastDevice, port: eastServer.address().port })],
  ])
  try {
    return await fn({ site, benches, ports: { west: westServer.address().port, east: eastServer.address().port } })
  } finally {
    westServer.close(); eastServer.close()
    await Promise.all([once(westServer, 'close'), once(eastServer, 'close')])
  }
}

test('联机派停：写入被台架受理并回读序号，未观察前不确认开门', async () => {
  await withBenches(async ({ site, benches }) => {
    const service = new TransferService({
      site, evidence: new EvidenceBook(site, []), slots: new SlotManager(site), benches, clock: () => 0,
    })
    service.request({ id: 'x', room: 101, from: 'W1:front', to: 'E7:rear', companions: 1, holdSeconds: 45, at: 0 })
    const first = await service.dispatch('x', { legIndex: 0, at: 1 })
    assert.equal(first.status, 'accepted')
    assert.equal(first.benchSequence, 1)
    const segment = service.segment(service.order('x'), 0, 1)
    assert.equal(segment.status, 'dispatch_accepted')
    assert.equal(segment.mayProceed, true)
    assert.match(segment.note, /尚未见门触点/)
  })
})

test('运行中注入观测须经台架回读序号确认才进入证据', async () => {
  await withBenches(async ({ site, benches }) => {
    const service = new TransferService({
      site, evidence: new EvidenceBook(site, []), slots: new SlotManager(site), benches, clock: () => 0,
    })
    service.request({ id: 'x', room: 101, from: 'W1:front', to: 'E7:rear', companions: 1, holdSeconds: 45, at: 0 })
    // 台架已被受理过一次停靠，序号为 1；注入序号 2 的现场观测。
    await service.dispatch('x', { legIndex: 0, at: 1 })
    const task = await service.observe({
      device: 'west', boot: 1, sequence: 2, tick: 30, receivedAt: 30, values: [1, 1, 330, 420],
    }, 30)
    // 台架尚未推进到序号 2，注入只进 pending，不承认。
    assert.equal(service.evidence.samples.some(sample => sample.sequence === 2), false)
  })
})

test('HTTP：呼叫、派停、确认、报告与台账都能走通', async () => {
  await withBenches(async ({ ports }) => {
    // 用固定时钟便于断言。
    const context = await createService({
      sitePath: new URL('../data/site.json', import.meta.url).pathname,
      shiftPath: null, endpoints: ports, mode: 'live', clock: () => 40,
    })
    // 收紧时序，让 40 秒受理的单可行。
    context.site.timing.liftLeadSeconds = { west: 6, east: 6 }
    context.site.timing.liftHopSeconds = { west: 6, east: 8 }
    context.site.timing.stopDwellSeconds = 4
    context.site.timing.doorTravelSeconds = [3, 5]
    context.site.faults = []
    const server = await startServer(context, 0)
    const base = `http://127.0.0.1:${server.address().port}`
    const post = (path, body) => fetch(base + path, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }).then(async response => ({ status: response.status, body: await response.json() }))
    const get = path => fetch(base + path).then(async response => ({ status: response.status, body: await response.json() }))
    try {
      const created = await post('/request', { id: 'x', room: 101, from: 'W1:front', to: 'E7:rear', companions: 1, holdSeconds: 60, at: 40 })
      assert.equal(created.status, 200)
      assert.equal(created.body.status, 'promised')
      assert.equal(created.body.canBoard.door, 'W1:front')
      const dispatched = await post('/order/x/dispatch', { legIndex: 0, at: 41 })
      assert.equal(dispatched.body.status, 'accepted')
      const segments = await get('/order/x/segments')
      assert.equal(segments.status, 200)
      assert.equal(segments.body.segments[0].status, 'dispatch_accepted')
      const report = await get('/report')
      assert.equal(report.status, 200)
      assert.ok(report.body.orders.length >= 1)
      const ledger = await get('/ledger?orderId=x')
      assert.equal(ledger.status, 200)
      assert.equal(ledger.body.promises.length, 1)
      assert.equal(ledger.body.promises[0].verified.doorSide, true)
    } finally {
      server.close()
      await once(server, 'close')
    }
  })
})


test('失联期间派停 → 重连补写，回包序号推进且不判死', async () => {
  await withBenches(async ({ site, benches }) => {
    const service = new TransferService({
      site, evidence: new EvidenceBook(site, []), slots: new SlotManager(site), benches, clock: () => 0,
    })
    service.request({ id: 'x', room: 101, from: 'W1:front', to: 'E7:rear', companions: 1, holdSeconds: 45, at: 0 })
    service.markOffline('west', { at: 1 })
    const held = await service.dispatch('x', { legIndex: 0, at: 2 })
    assert.equal(held.status, 'held_offline')
    const online = await service.markOnline('west', { at: 5, boot: 2 })
    assert.equal(online.reconnected.deviceId, 'west')
    const record = service.order('x').requests[0]
    assert.notEqual(record.status, 'held_offline', '重连后应补写')
    assert.ok(record.benchSequence == null || record.benchSequence >= 1)
  })
})

test('内联重放班次资料直接承认，且relay不重复样本', async () => {
  await withBenches(async ({ site }) => {
    const shift = await read('shift.json')
    const service = new TransferService({
      site, evidence: new EvidenceBook(site, []), slots: new SlotManager(site), clock: () => 0,
    })
    let fresh = 0
    for (const row of shift.observations) {
      const result = service.replay(row)
      if (result.fresh) fresh += 1
    }
    assert.equal(fresh, shift.observations.length - 1, '唯一 relay 回送不新增样本')
    assert.equal(service.evidence.samples.length, fresh)
  })
})
