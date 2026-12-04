import { pathToFileURL } from 'node:url'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:net'

const frameSize = 20
const operations = ['read', 'write', 'observe', 'restart']

function checksum(frame) {
  let total = 0
  for (const byte of frame.subarray(0, frameSize - 2)) total = (total + byte) & 0xffff
  return total
}

function decode(frame) {
  if (frame[0] !== 0x54 || frame.readUInt16LE(18) !== checksum(frame)) return {}
  return {
    operation: operations[frame[1] - 1],
    id: frame.readUInt16LE(2),
    tick: frame.readUInt16LE(4),
    values: Array.from({ length: 4 }, (_, index) => frame.readInt16LE(8 + index * 2)),
  }
}

function encode(reply) {
  const frame = Buffer.alloc(frameSize)
  frame[0] = 0x54
  frame[1] = reply.ok ? 0x81 : 0xff
  frame.writeUInt16LE(reply.id ?? 0, 2)
  frame.writeUInt16LE(reply.tick, 4)
  frame.writeUInt16LE(reply.boot, 6)
  for (const [index, value] of reply.values.entries()) frame.writeInt16LE(value, 8 + index * 2)
  frame.writeUInt16LE(reply.sequence, 16)
  frame.writeUInt16LE(checksum(frame), 18)
  return frame
}

function isVector(values) {
  return Array.isArray(values) && values.length === 4 &&
    values.every(value => Number.isInteger(value) && value >= -32768 && value <= 32767)
}

function deviceState(device) {
  let values = [...device.idle]
  let sequence = 0
  let boot = 1
  let tick = device.clockOffset
  return request => {
    const { id, operation } = request
    const knownId = Number.isInteger(id) && id >= 0 && id <= 65535
    let ok = knownId
    if (ok && operation === 'restart') {
      values = [...device.idle]
      sequence = 0
      boot = (boot + 1) & 0xffff
      tick = 0
    } else if (ok && (operation === 'observe' || operation === 'write')) {
      ok = isVector(request.values) && (operation === 'observe' || device.writable)
      if (ok) {
        const sampleTick = request.tick
        ok = Number.isInteger(sampleTick) && sampleTick >= 0 && sampleTick <= 65535
        if (ok) {
          values = [...request.values]
          sequence = (sequence + 1) & 0xffff
          tick = sampleTick
        }
      }
    } else if (operation !== 'read') {
      ok = false
    }
    return { ok, id: knownId ? id : 0, device: device.id, boot, sequence, tick, values }
  }
}

export function startDevice(device, port = 0) {
  const handle = deviceState(device)
  const server = createServer(socket => {
    let pending = Buffer.alloc(0)
    socket.on('error', () => socket.destroy())
    socket.on('data', chunk => {
      pending = Buffer.concat([pending, chunk])
      if (pending.length > 8192) {
        socket.destroy()
        return
      }
      if (device.wire === 'legacy') {
        while (pending.length >= frameSize) {
          socket.write(encode(handle(decode(pending.subarray(0, frameSize)))))
          pending = pending.subarray(frameSize)
        }
        return
      }
      for (let end = pending.indexOf(10); end !== -1; end = pending.indexOf(10)) {
        let request
        try { request = JSON.parse(pending.subarray(0, end).toString('utf8')) } catch { request = {} }
        pending = pending.subarray(end + 1)
        socket.write(JSON.stringify(handle(request && typeof request === 'object' ? request : {})) + '\n')
      }
    })
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => resolve(server))
  })
}

async function main() {
  const [id, port = '0', manifest] = process.argv.slice(2)
  const source = manifest ?? new URL('../data/site.json', import.meta.url)
  const { devices } = JSON.parse(await readFile(source, 'utf8'))
  const device = devices.find(candidate => candidate.id === id)
  if (!device) throw new Error('请选用台架表中的设备名')
  const server = await startDevice(device, Number(port))
  console.log(JSON.stringify({ device: id, port: server.address().port, wire: device.wire }))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}
