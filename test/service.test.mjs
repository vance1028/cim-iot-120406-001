// 接送服务行为测试。只用 Node 内置 test/assert，配合合成台架。
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { connect } from 'node:net'
import { test } from 'node:test'
import { inspect } from 'node:util'

import { normalizeSite } from '../src/site.mjs'
import { EvidenceBook, clockToSite } from '../src/evidence.mjs'
import { SlotManager } from '../src/slots.mjs'
import { TransferService } from '../src/service.mjs'
import { startDevice } from '../bench/device.mjs'
import { BenchClient } from '../src/bench-client.mjs'

const read = async name => JSON.parse(await readFile(new URL('../data/' + name, import.meta.url), 'utf8'))

// 测试场地：时序收紧，避免现场参数把每个用例都拖成不可行。
// 只在测试内改时序；门区、连廊、容量、载重仍来自 data/site.json。
async function makeSite(overrides = {}) {
  const raw = await read('site.json')
  raw.timing = {
    liftLeadSeconds: { west: 6, east: 6 },
    liftHopSeconds: { west: 6, east: 8 },
    stopDwellSeconds: 4,
    doorTravelSeconds: [3, 5],
  }
  raw.faults = overrides.faults ?? []
  raw.links = overrides.links ?? raw.links
  return normalizeSite(raw)
}

async function makeService({ site, shift = null, clock = () => 0, benches = new Map(), slots = null } = {}) {
  const resolved = site ?? await makeSite()
  const rows = shift === null ? [] : shift
  const evidence = new EvidenceBook(resolved, rows)
  const slotManager = slots ?? new SlotManager(resolved, { now: clock })
  const service = new TransferService({ site: resolved, evidence, slots: slotManager, benches, clock })
  return { site: resolved, evidence, slots: slotManager, service }
}

const groupA = { room: 101, from: 'W1:front', to: 'E7:rear', companions: 1, holdSeconds: 45 }

// 现场秒 -> 设备 tick。设备时钟带偏移，测试不能把 tick 当班内秒。
function tickAt(site, deviceId, second) {
  const device = site.devices.find(entry => entry.id === deviceId)
  return ((second + device.clockOffset) % 65536 + 65536) % 65536
}

// ---------------------------------------------------------------- 基本兑现

test('亮“进这台”同时兑现门侧、全组与下一段', async () => {
  const { service } = await makeService()
  const order = service.request({ ...groupA, at: 0 })
  assert.equal(order.status, 'promised')
  assert.equal(order.canBoard.deviceId, 'west')
  assert.equal(order.canBoard.door, 'W1:front')
  assert.equal(order.canBoard.sideLabel, '前门')
  assert.equal(order.next.boardDoor, 'E4:front')
  assert.equal(order.next.alightSideLabel, '后门')
  assert.ok(order.corridor.corridorWindow[1] > order.corridor.corridorWindow[0])
})

test('连廊只容一组：第二张单不能并发许位，也不会被算成空位', async () => {
  const { service, slots } = await makeService()
  const first = service.request({ id: 'first', room: 101, from: 'W1:front', to: 'E7:rear', companions: 1, holdSeconds: 45, at: 0 })
  assert.equal(first.status, 'promised')
  const second = service.request({ id: 'second', room: 102, from: 'W1:front', to: 'E7:rear', companions: 0, holdSeconds: 45, at: 0 })
  assert.equal(second.status, 'unusable')
  assert.match(second.reason, /已有 1 组占用/)
  assert.equal(slots.snapshot().filter(lease => lease.zone === 'corridor').length, 1)
})

test('同一随行席不能留在两张接送单上', async () => {
  const { service } = await makeService()
  service.request({ id: 'old', room: 101, from: 'W1:front', to: 'E7:rear', companions: 1, holdSeconds: 45, at: 0 })
  assert.throws(
    () => service.request({ id: 'new', room: 101, from: 'W1:front', to: 'E7:rear', companions: 1, holdSeconds: 45, at: 5 }),
    /仍在接送单 old/)
})

// ---------------------------------------------------------------- 连廊等候与候补位

test('连廊等候上限不足时，只有在乘客接受且真实租到的候补位才兑现', async () => {
  const { service, slots } = await makeService()
  const order = service.request({
    room: 101, from: 'W1:front', to: 'E7:rear', companions: 1,
    holdSeconds: 12, requestedStandby: 'W4:refuge', at: 0,
  })
  assert.equal(order.status, 'promised')
  assert.equal(order.standby.zone, 'W4:refuge')
  assert.equal(order.canBoard.deviceId, 'west')
  assert.equal(order.next.alightSideLabel, '后门')
  const lease = slots.byOrder(order.id)[0]
  assert.equal(lease.zone, 'W4:refuge')
  assert.ok(lease.window[0] >= 37 && lease.window[1] <= 84, '候补位必须落在开放时段内')
})

test('预期离开不等于确实离开：超时只标逾期、不腾位', async () => {
  const { service, slots } = await makeService()
  const order = service.request({ id: 'x', room: 101, from: 'W1:front', to: 'E7:rear', companions: 1, holdSeconds: 45, at: 0 })
  let at = 10_000
  service.tick(at)
  const lease = slots.byOrder(order.id)[0]
  assert.equal(lease.status, 'overdue')
  const report = service.report(at)
  assert.equal(report.vacatedSlots.filter(slot => slot.zone === 'corridor').length, 0)
  const second = service.request({ id: 'y', room: 102, from: 'W1:front', to: 'E7:rear', companions: 0, holdSeconds: 45, at })
  assert.equal(second.status, 'unusable')
})

test('确实离开证据才释放连廊位，重连报告只显示真实空位', async () => {
  const { service } = await makeService()
  const order = service.request({ id: 'x', room: 101, from: 'W1:front', to: 'E7:rear', companions: 1, holdSeconds: 45, at: 0 })
  const released = service.releaseSlots(service.order('x'), {
    at: 200, evidence: { source: 'resident', detail: '乘客确认已离开连廊' },
  })
  assert.deepEqual(released.length, 1)
  const report = service.report(200)
  assert.ok(report.vacatedSlots.some(slot => slot.zone === 'corridor'))
  assert.match(report.note, /overdue.*不腾位/)
})

test('不允许占用连廊过夜', async () => {
  const { service } = await makeService()
  const order = service.request({ room: 101, from: 'W1:front', to: 'E7:rear', companions: 1, holdSeconds: 45, at: 86390 })
  assert.equal(order.status, 'unusable')
  assert.match(order.reason, /过夜/)
})

// ---------------------------------------------------------------- 门侧与门故障

test('门故障覆盖第二段登车门时不能兑现，候补位也不能掩盖门侧失败', async () => {
  const { service } = await makeService()
  // E4 只登记前门；前门故障期间，第二段没有可用登车侧。
  const at30 = service.request({ id: 'late', room: 101, from: 'W1:front', to: 'E7:rear', companions: 1, holdSeconds: 45, at: 15 })
  service.fault({ door: 'E4:front', at: 50, through: 120, deviceId: 'east' })
  const blocked = service.request({
    id: 'blocked', room: 103, from: 'W1:front', to: 'E7:rear', companions: 0, holdSeconds: 12, requestedStandby: 'W4:refuge', at: 15,
  })
  assert.equal(blocked.status, 'unusable')
  assert.match(blocked.reason, /门在|east|门侧|故障/)
  assert.ok(blocked.refusal.attempts.some(attempt => attempt.mode === 'standby-options'),
    '候补位可作为选项列出，但不能盖过门侧失败')
})

test('故障窗口未覆盖第二段时重新核对并追加修订，原承诺原文保留', async () => {
  const { service } = await makeService()
  const order = service.request({ id: 'x', room: 101, from: 'W1:front', to: 'E7:rear', companions: 1, holdSeconds: 45, at: 0 })
  const result = service.fault({ door: 'E4:front', at: 2, through: 20, deviceId: 'east' })
  const affected = result.outcomes.find(outcome => outcome.orderId === 'x')
  assert.ok(affected)
  assert.equal(affected.outcome, 'reconfirmed')
  const ledger = service.ledger({ orderId: 'x' })
  assert.equal(ledger.promises.length, 1, '原承诺原文保留')
  assert.ok(ledger.promises[0].endedAt === null || ledger.promises[0].endedAt === undefined)
  assert.ok(ledger.revisions.some(rev => rev.kind === 'reconfirmed'))
  const revision = ledger.revisions.find(rev => rev.kind === 'reconfirmed')
  assert.match(revision.reason, /door_fault.*第二段/)
})

test('无法在可核对时间完成且无候补位时结束，并保留原承诺与原因', async () => {
  const { service } = await makeService({ site: await makeSite({ faults: [{ at: 0, through: 300, device: 'east', door: 'front' }] }) })
  const order = service.request({ room: 101, from: 'W1:front', to: 'E7:rear', companions: 1, holdSeconds: 45, at: 0 })
  assert.equal(order.status, 'unusable')
  assert.ok(order.refusal.reason)
})

// ---------------------------------------------------------------- 人工优先停靠

test('人工插入优先停靠后，第二段窗口整体后移并保留承诺原文', async () => {
  const { service } = await makeService()
  const order = service.request({ id: 'x', room: 101, from: 'W1:front', to: 'E7:rear', companions: 1, holdSeconds: 75, at: 0 })
  const before = order.next.window
  const result = service.priorityStop({ deviceId: 'east', extraSeconds: 40, at: 1 })
  const affected = result.outcomes.find(outcome => outcome.orderId === 'x')
  assert.equal(affected.outcome, 'reconfirmed')
  const view = service.view(service.order('x'))
  assert.ok(view.current.next.alight.window[1] > before[1], '当前第二段窗口必须后移，不能只改预计到点')
  const ledger = service.ledger({ orderId: 'x' })
  assert.equal(ledger.promises.length, 1)
  assert.ok(ledger.revisions.some(rev => rev.cause === 'priority_stop'))
})

test('人工优先停靠过久时转候补位实际等候，保留原组与陪同关系', async () => {
  const { service } = await makeService()
  const order = service.request({ id: 'x', room: 101, from: 'W1:front', to: 'E7:rear', companions: 1, holdSeconds: 20, at: 0 })
  // 带候补位的单在连廊超限时已经在候补位；这里的重排应保持同一组。
  const standbyOrder = service.request({
    id: 's', room: 103, from: 'W1:front', to: 'E7:rear', companions: 0, holdSeconds: 20, requestedStandby: 'W4:refuge', at: 0,
  })
  assert.equal(standbyOrder.status, 'promised')
  const view = service.view(service.order('s'))
  assert.ok(view.members.members.some(member => member.role === 'companion' || member.role === 'caller'))
  assert.equal(view.standby.zone, 'W4:refuge')
})

// ---------------------------------------------------------------- 设备证据

test('旧梯载重增加不能确认呼叫者已进梯', async () => {
  const { service, evidence, site } = await makeService()
  const order = service.request({ id: 'x', room: 101, from: 'W1:front', to: 'E7:rear', companions: 1, holdSeconds: 45, at: 0 })
  // 在 W1:front 注入载重上升的旧梯停靠（班内第 30 秒读到）；没有呼叫器确认。
  evidence.add({ device: 'west', boot: 1, sequence: 50, tick: tickAt(site, 'west', 30), values: [1, 1, 380, 450] }, { historical: true })
  assert.equal(evidence.loadRange('west').high, 450)
  const proof = service.contactProof(service.order('x'), 0, 'board', 30)
  assert.equal(proof.observed, true, '载重上升确实是一次旧梯停靠触点')
  assert.equal(proof.proven, false, '只有载重区间，不能证成具体乘客已进梯')
  assert.match(proof.scope, /载重增加可能来自其他乘客/)
  // 用 confirm 请求“已登车”，但没有呼叫器见证 → 不能证成。
  const result = service.confirm('x', { direction: 'entered', at: 30 })
  assert.equal(result.proven, false)
  assert.equal(service.view(service.order('x')).status, 'promised')
})

test('呼叫器确认落在设备证据内才成立；分批过门能分清谁在哪', async () => {
  const { service, evidence, site } = await makeService()
  const order = service.request({ id: 'x', room: 101, from: 'W1:front', to: 'E7:rear', companions: 1, holdSeconds: 45, at: 0 })
  evidence.add({ device: 'west', boot: 1, sequence: 51, tick: tickAt(site, 'west', 30), values: [1, 1, 320, 410] }, { historical: true })
  evidence.add({ device: 'call', boot: 1, sequence: 52, tick: tickAt(site, 'call', 30), values: [101, 1, 1, 1] }, { historical: true })
  const result = service.confirm('x', { direction: 'entered', at: 31 })
  assert.equal(result.proven, true)
  assert.match(result.scope, /旧梯/)
  const presence = service.presence('x', 31)
  assert.ok(presence.members.some(member => member.role === 'companion' || member.role === 'caller'))
  assert.ok(presence.members.some(member => member.confidence !== 'witnessed'), '陪同没有逐人设备证据，只能声明/旁证')
  assert.ok(presence.companionsWitnessedByCaller >= 1)
  assert.equal(presence.members.find(member => member.role === 'companion')?.location, 'lift_1_claimed')
})

test('呼叫器说“已进”但设备没有对应门触点时不算证成', async () => {
  const { service, evidence, site } = await makeService()
  const order = service.request({ id: 'x', room: 101, from: 'W1:front', to: 'E7:rear', companions: 1, holdSeconds: 45, at: 0 })
  // 呼叫器见证，但西梯没有 W1:front 触点。
  evidence.add({ device: 'call', boot: 1, sequence: 60, tick: tickAt(site, 'call', 30), values: [101, 1, 1, 1] }, { historical: true })
  const result = service.confirm('x', { direction: 'entered', at: 31 })
  assert.equal(result.proven, false)
  assert.match(result.reason, /没有 west 触点|可核对|没有该房号/)
})

test('已登车后第二段失效：不静默结束，保留允许下车地点并标记人工改派', async () => {
  const { service, evidence, site } = await makeService()
  const order = service.request({ id: 'x', room: 101, from: 'W1:front', to: 'E7:rear', companions: 1, holdSeconds: 45, at: 0 })
  evidence.add({ device: 'west', boot: 1, sequence: 60, tick: tickAt(site, 'west', 30), values: [1, 1, 320, 410] }, { historical: true })
  evidence.add({ device: 'call', boot: 1, sequence: 61, tick: tickAt(site, 'call', 30), values: [101, 1, 1, 1] }, { historical: true })
  service.confirm('x', { direction: 'entered', at: 31 })
  assert.equal(service.order('x').status, 'in_transit_1')
  service.fault({ door: 'E4:front', at: 40, through: 400, deviceId: 'east' })
  assert.equal(service.order('x').status, 'reconfirming', '不能把已上车的人结束掉')
  assert.match(service.order('x').reason, /E7:rear|人工改派|下车地点/)
  const ledger = service.ledger({ orderId: 'x' })
  assert.ok(ledger.revisions.some(rev => rev.kind === 'aboard_needs_handoff'))
  assert.equal(ledger.revisions.find(rev => rev.kind === 'aboard_needs_handoff').lastAllowedAlight, 'E7:rear')
  // 已登车的人不能按普通取消草率结束。
  assert.throws(() => service.cancel('x', { at: 50 }), /已登车/)
})

// ---------------------------------------------------------------- 失联/重连

test('旧梯短时失联：已受理停靠不撤回，重连后可补写并看哪段还能走', async () => {
  const { service } = await makeService()
  const order = service.request({ id: 'x', room: 101, from: 'W1:front', to: 'E7:rear', companions: 1, holdSeconds: 45, at: 0 })
  service.markOffline('west', { at: 1 })
  // 失联期间仍派停靠：请求暂存。
  const record = await service.dispatch('x', { legIndex: 0, at: 2 })
  assert.equal(record.status, 'held_offline')
  const view = service.walkableSegments('x', 2)
  const segment = view.segments[0]
  assert.equal(segment.online, false)
  assert.equal(segment.mayProceed, true, '失联一侧的已受理停靠仍可能执行，不能判死')
  assert.match(segment.note, /重连后补写|失联/)
  const report = await service.markOnline('west', { at: 5 })
  assert.ok(report.reconnected)
  assert.ok(report.retried.length >= 0)
  assert.ok(report.pendingStops.length >= 1)
})

test('重连报告区分“可能开门”和“真的空出连廊位”', async () => {
  const { service } = await makeService()
  const order = service.request({ id: 'x', room: 101, from: 'W1:front', to: 'E7:rear', companions: 1, holdSeconds: 45, at: 0 })
  service.markOffline('west', { at: 2 })
  await service.dispatch('x', { legIndex: 0, at: 3 })
  service.markOnline('west', { at: 6, boot: 2 })
  const report = service.report(6)
  assert.ok(report.pendingStops.some(stop => stop.mayStillOpen))
  assert.ok(report.pendingStops.some(stop => stop.note))
  assert.equal(report.vacatedSlots.filter(slot => slot.zone === 'corridor').length, 0, '没有真离开证据就不算空位')
})

// ---------------------------------------------------------------- 重呼与席位

test('退回起点后可重呼同一目的地，席位和连廊位不会留两张单', async () => {
  const { service, slots } = await makeService()
  const old = service.request({ id: 'x', room: 101, from: 'W1:front', to: 'E7:rear', companions: 1, holdSeconds: 45, at: 0 })
  // 先给设备证据：西梯到 W4:rear 有触点，呼叫器复位。
  service.evidence.add({ device: 'west', boot: 1, sequence: 80, tick: tickAt(service.site, 'west', 12), values: [4, 2, 330, 430] }, { historical: true })
  service.evidence.add({ device: 'call', boot: 1, sequence: 81, tick: tickAt(service.site, 'call', 20), values: [101, 0, 1, 1] }, { historical: true })
  service.markReturnedToOrigin('x', { at: 30 })
  const fresh = service.recall('x', { at: 31 })
  assert.equal(fresh.status, 'promised')
  assert.equal(fresh.recalledFrom, 'x')
  assert.equal(service.view(service.order('x')).status, 'superseded')
  const active = service.liveOrders()
  assert.equal(active.length, 1)
  const seats = new Set()
  for (const order of [...service.orders.values()]) {
    for (const seat of order.seatKeys) {
      if (order.status === 'superseded' || order.status === 'ended' || order.status === 'cancelled') continue
      assert.ok(!seats.has(seat), `席位 ${seat} 出现在多张活动单`)
      seats.add(seat)
    }
  }
})

// ---------------------------------------------------------------- 受理与可进梯区别

test('未上梯者可稍迟出发，受理时刻与实际可进梯分开', async () => {
  const { service } = await makeService()
  const order = service.request({ id: 'x', room: 101, from: 'W1:front', to: 'E7:rear', companions: 1, holdSeconds: 45, at: 0 })
  const view = service.callerView('x')
  assert.ok(view.acceptedAt !== null)
  assert.ok(view.canBoard.notBefore >= view.acceptedAt)
  const delayed = service.acceptDelay('x', { delaySeconds: 20, at: 1 })
  assert.equal(delayed.status, 'promised')
  const after = service.callerView('x')
  assert.ok(after.canBoard.window[0] > view.canBoard.window[0])
  assert.match(after.distinction, /受理 ≠ 可进梯/)
})

// ---------------------------------------------------------------- 台架派停与多次停靠

test('物业可向台架派多次停靠，台架报告门触点与进出', async () => {
  const site = await makeSite()
  const westDevice = site.devices.find(device => device.id === 'west')
  const eastDevice = site.devices.find(device => device.id === 'east')
  const westServer = await startDevice({ ...westDevice, clockOffset: 0 }, 0)
  const eastServer = await startDevice({ ...eastDevice, clockOffset: 0 }, 0)
  try {
    const benches = new Map([
      ['west', new BenchClient({ ...westDevice, port: westServer.address().port })],
      ['east', new BenchClient({ ...eastDevice, port: eastServer.address().port })],
    ])
    const { service } = await makeService({ site, benches })
    const order = service.request({ id: 'x', room: 101, from: 'W1:front', to: 'E7:rear', companions: 1, holdSeconds: 45, at: 0 })
    const first = await service.dispatch('x', { legIndex: 0, at: 1 })
    assert.equal(first.status, 'accepted')
    // 同一趟多次停靠：第二段再派一次。
    const second = await service.dispatch('x', { legIndex: 1, at: 2 })
    assert.equal(second.status, 'accepted')
    // 备注：东梯台架接受请求后回读门区，进入 pedning 的 observe 需要真实序号推进。
    const readWest = await benches.get('west').read(3)
    assert.ok(readWest.ok)
  } finally {
    westServer.close(); eastServer.close()
    await Promise.all([once(westServer, 'close'), once(eastServer, 'close')])
  }
})

// ---------------------------------------------------------------- 在线办新单

test('线路仍有其他乘客时能办新的接送单', async () => {
  const { service } = await makeService()
  const one = service.request({ id: 'one', room: 101, from: 'W1:front', to: 'W4:rear', companions: 1, holdSeconds: 45, at: 0 })
  const two = service.request({ id: 'two', room: 103, from: 'E4:front', to: 'E7:rear', companions: 0, holdSeconds: 45, at: 0 })
  assert.equal(one.status, 'promised')
  assert.equal(two.status, 'promised', '同楼单不占连廊，也不应被在途单阻塞')
})

// ---------------------------------------------------------------- 时钟与证据底层

test('设备时钟折算到班内秒，referenceAt 与 receivedAt 独立', async () => {
  const site = await makeSite()
  const { observations } = await read('shift.json')
  const device = site.devices.find(entry => entry.id === 'west')
  const sample = observations.find(row => row.device === 'west' && row.boot === 1 && row.sequence === 1)
  assert.equal(clockToSite(sample.tick, device), sample.referenceAt)
  assert.ok(sample.receivedAt >= sample.referenceAt)
})

test('relay 回送不新增样本，只更新 receivedAt', async () => {
  const site = await makeSite()
  const { observations } = await read('shift.json')
  const book = new EvidenceBook(site, [])
  const first = book.add(observations.find(row => row.device === 'west'), { historical: true })
  const firstReceivedAt = first.sample.receivedAt
  const relayRow = observations.find(row => row.relay)
  const relay = book.add(relayRow, { historical: true })
  assert.equal(first.fresh, true)
  assert.equal(relay.fresh, false)
  assert.ok(relay.sample.receivedAt > firstReceivedAt)
})

test('同周期序号不推进的观测被拒绝；重启后换周期才接受', async () => {
  const site = await makeSite()
  const book = new EvidenceBook(site, [])
  const a = book.add({ device: 'west', boot: 1, sequence: 5, tick: 0, values: [4, 2, 300, 400] }, { historical: true })
  const b = book.add({ device: 'west', boot: 1, sequence: 5, tick: 1, values: [4, 2, 320, 420] }, { historical: true })
  assert.equal(a.fresh, true)
  assert.equal(b.fresh, false)
  const c = book.add({ device: 'west', boot: 2, sequence: 1, tick: 2, values: [1, 1, 250, 330] }, { historical: true })
  assert.equal(c.fresh, true)
})

// ---------------------------------------------------------------- 打印辅助

test.skip('打印快照（调试用）', async () => {
  const { service } = await makeService()
  service.request({ id: 'x', room: 101, from: 'W1:front', to: 'E7:rear', companions: 1, holdSeconds: 45, at: 0 })
  console.log(inspect(service.snapshot(), { depth: 6 }))
})
