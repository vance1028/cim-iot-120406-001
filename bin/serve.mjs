#!/usr/bin/env node
// 本地接送服务启动入口。
//
//   npm run serve -- [端口] [场地表] [班次表] [--west=端口] [--east=端口]
//
// 不传台架端口时为离线模式（用班次资料与注入观测核对）；传入后与合成台架联机。
import { createService, startServer } from '../src/server.mjs'

const args = process.argv.slice(2)
const positional = args.filter(arg => !arg.startsWith('--'))
const endpoints = {}
for (const arg of args) {
  const match = arg.match(/^--(west|east)=(\d+)$/)
  if (match) endpoints[match[1]] = Number(match[2])
}

async function main() {
  const [port = '0', sitePath = 'data/site.json', shiftPath = 'data/shift.json'] = positional
  const context = await createService({
    sitePath, shiftPath, endpoints,
    mode: Object.keys(endpoints).length ? 'live' : 'offline',
  })
  const server = await startServer(context, Number(port))
  console.log(JSON.stringify({
    service: 'corridor-lift-transfer',
    port: server.address().port,
    mode: Object.keys(endpoints).length ? 'live' : 'offline',
    devices: Object.keys(endpoints),
  }))
  const shutdown = () => { server.close(() => process.exit(0)) }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

main().catch(error => { console.error(error.message); process.exitCode = 1 })
