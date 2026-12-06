// 台架客户端（仅 Node 内置 net）。
//
// 旧款固定 20 字节小端帧；新款逐行 JSON。本服务只接两台合成电梯，
// call 是现场呼叫器，不在此连接。
import { connect } from 'node:net'
import { once } from 'node:events'

export const FRAME_SIZE = 20
export const OP = { read: 1, write: 2, observe: 3, restart: 4 }

function sums(bytes, length = FRAME_SIZE - 2) {
  let total = 0
  for (let index = 0; index < length; index += 1) total = (total + bytes[index]) & 0xffff
  return total
}

export function encodeLegacy({ op = 'read', id = 0, tick = 0, values = [0, 0, 0, 0] }) {
  const frame = Buffer.alloc(FRAME_SIZE)
  frame[0] = 0x54
  frame[1] = OP[op]
  frame.writeUInt16LE(id & 0xffff, 2)
  frame.writeUInt16LE(tick & 0xffff, 4)
  values.forEach((value, index) => frame.writeInt16LE(value, 8 + index * 2))
  frame.writeUInt16LE(sums(frame), 18)
  return frame
}

export function decodeLegacy(frame) {
  if (frame.length < FRAME_SIZE || frame[0] !== 0x54) return { ok: false, reason: '帧头不符' }
  if (frame.readUInt16LE(18) !== sums(frame)) return { ok: false, reason: '校验和不符' }
  return {
    ok: frame[1] === 0x81,
    id: frame.readUInt16LE(2),
    tick: frame.readUInt16LE(4),
    boot: frame.readUInt16LE(6),
    values: Array.from({ length: 4 }, (_, index) => frame.readInt16LE(8 + index * 2)),
    sequence: frame.readUInt16LE(16),
  }
}

export class BenchClient {
  constructor(device, { timeoutMs = 3000 } = {}) {
    this.device = device
    this.timeoutMs = timeoutMs
  }

  call(operation, { tick = 0, values = [0, 0, 0, 0], id = 0 } = {}) {
    const device = this.device
    const socket = connect({ host: '127.0.0.1', port: device.port })
    let buffer = Buffer.alloc(0)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { socket.destroy(); reject(new Error(`${device.id} 台架超时`)) }, this.timeoutMs)
      const done = value => { clearTimeout(timer); socket.destroy(); resolve(value) }
      const fail = error => { clearTimeout(timer); socket.destroy(); reject(error) }
      socket.once('connect', () => {
        if (device.wire === 'legacy') socket.write(encodeLegacy({ op: operation, id, tick, values }))
        else socket.write(JSON.stringify({ id, operation, ...(operation === 'read' ? {} : { tick, values }) }) + '\n')
      })
      socket.on('data', chunk => {
        buffer = Buffer.concat([buffer, chunk])
        if (device.wire === 'legacy') {
          if (buffer.length >= FRAME_SIZE) done(decodeLegacy(buffer.subarray(0, FRAME_SIZE)))
          return
        }
        const nl = buffer.indexOf(10)
        if (nl !== -1) {
          try { done(JSON.parse(buffer.subarray(0, nl).toString('utf8'))) } catch (error) { fail(error) }
        }
      })
      socket.once('error', fail)
      socket.once('close', () => {
        if (buffer.length === 0) fail(new Error(`${device.id} 台架断开`))
      })
    })
  }

  read(tick = 0) { return this.call('read', { tick }) }
  write(values, tick = 0) { return this.call('write', { values, tick }) }
  observe(values, tick = 0, id = 0) { return this.call('observe', { values, tick, id }) }
  restart() { return this.call('restart') }
}

// 把服务层的停靠请求编码成设备值。只使用场地表登记的门侧。
// 场地表楼层是 W1/E4 这样的门区标签，设备只收数字楼层，须去前缀。
export function stopRequestValues(site, deviceId, door) {
  const stop = site.stops.find(entry => entry.deviceId === deviceId && entry.door === door)
  if (!stop) throw new Error(`${deviceId} 未登记停靠点 ${door}`)
  const side = stop.side === 'front' ? 1 : 2
  const floor = Number(String(stop.floor).replace(/^[A-Za-z]+/, ''))
  if (!Number.isInteger(floor) || floor <= 0) throw new Error(`停靠点 ${door} 楼层 ${stop.floor} 无法编码`)
  // 旧梯写停靠码：楼层、门侧、载重上下界（请求占位，实际以回读为准）。
  // 贯通梯写门区请求：楼层、门侧、累计进/出组（沿用当前读数由台架覆盖）。
  return [floor, side, 0, 0]
}

export function clientsFor(site, endpoints) {
  const clients = new Map()
  for (const [deviceId, port] of Object.entries(endpoints ?? {})) {
    const device = site.devices.find(entry => entry.id === deviceId)
    if (!device || device.channel === 'presence') continue
    clients.set(deviceId, new BenchClient({ ...device, port }))
  }
  return clients
}
