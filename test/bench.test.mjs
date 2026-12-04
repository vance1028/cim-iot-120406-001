import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { connect } from 'node:net'
import { test } from 'node:test'
import { startDevice } from '../bench/device.mjs'

const source = name => new URL('../data/' + name, import.meta.url)
const read = async name => JSON.parse(await readFile(source(name), 'utf8'))
const { devices } = await read('site.json')
const { observations, requests } = await read('shift.json')

async function exchange(port, chunks, expectedBytes, newlineCount = 0) {
  const socket = connect({ host: '127.0.0.1', port })
  let response = Buffer.alloc(0)
  try {
    await once(socket, 'connect')
    const finished = new Promise((resolve, reject) => {
      socket.on('data', chunk => {
        response = Buffer.concat([response, chunk])
        if (newlineCount ? response.toString().split('\n').length > newlineCount : response.length >= expectedBytes) {
          resolve(response)
        }
      })
      socket.once('error', reject)
      socket.setTimeout(2000, () => reject(new Error('台架没有返回完整记录')))
    })
    for (const chunk of chunks) socket.write(chunk)
    return await finished
  } finally {
    socket.destroy()
  }
}

function frame(code, id, tick, values = [0, 0, 0, 0]) {
  const buffer = Buffer.alloc(20)
  buffer[0] = 0x54
  buffer[1] = code
  buffer.writeUInt16LE(id, 2)
  buffer.writeUInt16LE(tick, 4)
  for (const [index, value] of values.entries()) buffer.writeInt16LE(value, 8 + index * 2)
  buffer.writeUInt16LE(buffer.subarray(0, 18).reduce((sum, byte) => sum + byte, 0) & 0xffff, 18)
  return buffer
}

test('交班原始观测与设备表可对应，时间和序号分开保存', () => {
  const inventory = new Map(devices.map(device => [device.id, device]))
  const sampleKeys = new Set()
  for (const row of observations) {
    assert.ok(inventory.has(row.device))
    assert.ok(row.receivedAt >= row.referenceAt)
    assert.ok(row.tick >= 0 && row.tick <= 65535)
    assert.equal(row.values.length, 4)
    const key = [row.device, row.boot, row.sequence].join('/')
    if (sampleKeys.has(key)) assert.ok(row.relay)
    sampleKeys.add(key)
  }
  assert.ok(observations.some(row => row.relay))
  assert.equal(new Set(requests.map(request => request.id)).size, requests.length)
})

for (const device of devices) {
  test(`${device.id} 的独立连接可读取现场新记录与重启号`, async () => {
    const server = await startDevice(device)
    try {
      const port = server.address().port
      const values = device.idle.map((value, index) => index === 0 ? value + 1 : value)
      if (device.wire === 'legacy') {
        const observed = frame(3, 14, 65535, values)
        const short = observed.subarray(0, 6)
        const tail = Buffer.concat([observed.subarray(6), frame(1, 15, 0)])
        const result = await exchange(port, [short, tail], 40)
        assert.equal(result[0], 0x54)
        assert.equal(result[1], 0x81)
        assert.equal(result.readUInt16LE(22), 15)
        assert.equal(result.readUInt16LE(24), 65535)
        assert.equal(result.readInt16LE(28), values[0])
        const invalid = frame(3, 16, 0, values)
        invalid[18] ^= 1
        const rejected = await exchange(port, [invalid], 20)
        assert.equal(rejected[1], 0xff)
        assert.equal(rejected.readUInt16LE(16), 1)
        const restarted = await exchange(port, [frame(4, 17, 0)], 20)
        assert.equal(restarted.readUInt16LE(6), 2)
        assert.equal(restarted.readUInt16LE(16), 0)
      } else {
        const request = JSON.stringify({ id: 20, operation: 'observe', tick: 65535, values }) + '\n'
        const readAgain = JSON.stringify({ id: 21, operation: 'read' }) + '\n'
        const result = await exchange(port, [request.slice(0, 7), request.slice(7) + readAgain], 0, 2)
        const [, observed] = result.toString().trimEnd().split('\n').map(JSON.parse)
        assert.equal(observed.id, 21)
        assert.equal(observed.tick, 65535)
        assert.deepEqual(observed.values, values)
        const write = JSON.stringify({ id: 22, operation: 'write', tick: 0, values }) + '\n'
        const reply = JSON.parse((await exchange(port, [write], 0, 1)).toString())
        assert.equal(reply.ok, device.writable)
        const restart = '{"id":23,"operation":"restart"}\n'
        const restarted = JSON.parse((await exchange(port, [restart], 0, 1)).toString())
        assert.equal(restarted.boot, 2)
        assert.equal(restarted.sequence, 0)
        assert.deepEqual(restarted.values, device.idle)
      }
    } finally {
      server.close()
      await once(server, 'close')
    }
  })
}
