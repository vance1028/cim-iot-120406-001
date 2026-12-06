// 接送服务：把住户请求翻译成可兑现的两段接送，并且只在设备可证明的范围里推进。
//
// 逐条对应现场要求：
//   1. 呼叫器提出发/到达门区、随行人数、能否连廊等候及上限；只接两座合成电梯。
//   2. 亮“进这台”必须同时兑现门侧、全组能上、下一步有地方下。
//   3. 已上车的人必须有允许的下车地点，不能把人送进无门的连廊。
//   4. 连廊容量有限；预期离开不等于确实离开；同一位置不并发许给两张单。
//   5. 轮椅与陪同分批过门：按呼叫器人数/设备组计数说清谁在哪，不把读数绑姓名。
//   6. 重量增加可能来自别人，不能据此确认呼叫者已进梯。
//   7. 旧梯短时失联：已收到的停靠仍可能执行；联机一侧能接就继续，住户看到哪段还能走。
//   8. 接续要把换乘门移动、两台梯实际到门区间、连廊现占位一起算。
//   9. 未上梯者可稍迟出发；受理与实际可进梯要在呼叫器上分开显示。
//  10. 一侧门故障/人工优先停靠：不能只更新预计到点；要么第二段在可核对时间内完成，
//      要么在乘客已接受的候补位实际等候，并保留原组与陪同关系。
//  11. 已走一段退回起点：可重呼同一目的地，但同一席位与连廊位不能留两张单上。
//  12. 线路仍有其他乘客时可办新接送。
//  13. 物业把实际停靠请求交给台架；同一趟可多次停靠。
//  14. 失联重连：哪个停靠还可能开门、谁的下一段有效、哪处连廊余位真的空出。
//  15. 承诺原文封存，后来为何等候/改门/结束可查。

import { randomUUID } from 'node:crypto'
import { SlotError } from './slots.mjs'
import { assess, buildRoute, standbyCandidates, windowsFor } from './planner.mjs'
import {
  deviceById,
  deviceOfDoor,
  doorExists,
  doorUsableDuring,
  stopForDoor,
} from './site.mjs'
import { channelOf, siteToDevice } from './evidence.mjs'
import { stopRequestValues } from './bench-client.mjs'

export class RequestError extends Error {
  constructor(message, code = 'REQUEST') { super(message); this.name = 'RequestError'; this.code = code }
}

const ENDED_STATES = new Set(['ended', 'cancelled', 'superseded'])

export class TransferService {
  constructor({ site, evidence, slots, benches = new Map(), clock = () => 0, log = () => {} }) {
    this.site = site
    this.evidence = evidence
    this.slots = slots
    this.benches = benches                 // Map<deviceId, BenchClient>
    this.clock = clock
    this.log = log
    this.orders = new Map()
    this.promises = new Map()              // promiseId -> immutable promise record
    this.revisions = []                    // 承诺的后续修订
    this.audit = []                        // 设备请求、门变化、释放等逐条留痕
    this.seatRegistry = new Map()          // seatKey -> orderId
    this.deviceState = new Map(
      [...site.devices].filter(device => channelOf(device) !== 'presence')
        .map(device => [device.id, { online: true, since: 0, reason: null, boot: null, sequence: null, reconnects: [] }]))
    this.offsets = {}                      // deviceId -> 额外延误秒（人工优先停靠）
    this.tickIndex = -1
  }

  now() { return Math.floor(this.clock()) }

  // ------------------------------------------------------------- 订单登记

  request(input) {
    const at = input.at ?? this.now()
    const base = this.buildOrder(input, at)
    this.orders.set(base.id, base)
    this.claimSeats(base)
    this.auditPush(at, 'request', { orderId: base.id, room: base.room, from: base.from, to: base.to })
    return this.commitPlan(base, at, { cause: 'request', input })
  }

  buildOrder(input, at) {
    const room = Number(input.room)
    if (!Number.isInteger(room) || room <= 0) throw new RequestError('呼叫器房号代号无效', 'BAD_ROOM')
    const companions = input.companions ?? 0
    const wheelchairCount = input.wheelchairCount ?? 1
    const holdSeconds = input.holdSeconds ?? 0
    if (!Number.isInteger(companions) || companions < 0) throw new RequestError('随行人数无效', 'BAD_GROUP')
    if (!Number.isInteger(wheelchairCount) || wheelchairCount < 0) throw new RequestError('轮椅数无效', 'BAD_GROUP')
    if (!(Number.isFinite(holdSeconds) && holdSeconds >= 0)) throw new RequestError('连廊等候上限无效', 'BAD_HOLD')
    if (!doorExists(this.site, input.from)) throw new RequestError(`出发门区 ${input.from} 未登记`, 'DOOR_UNKNOWN')
    if (!doorExists(this.site, input.to)) throw new RequestError(`到达门区 ${input.to} 未登记`, 'DOOR_UNKNOWN')

    let route
    try { route = buildRoute(this.site, input.from, input.to) } catch (error) {
      if (error.name === 'PlanError') throw new RequestError(error.message, error.code)
      throw error
    }

    const seatKeys = seatKeysFor(room, companions, wheelchairCount)
    const conflict = this.seatConflict(seatKeys)
    if (conflict) {
      throw new RequestError(`席位 ${conflict.seat} 仍在接送单 ${conflict.orderId} 上`, 'SEAT_CONFLICT')
    }

    // 房号对应的合成体重来自现场表；缺省按人数/轮椅估区间。
    const siteKg = this.site.groups?.[String(room)]?.grossKg ?? estimateKg(this.site, companions + wheelchairCount)
    let groupKg = input.groupKg ?? siteKg
    // 不能拿别人的合成体重当本单证据：只允许不高于场地表房号值。
    if (input.groupKg && this.site.groups?.[String(room)] && input.groupKg[1] > siteKg[1]) {
      throw new RequestError(`随行体重 ${input.groupKg[1]}kg 高于房号 ${room} 的合成体重上界 ${siteKg[1]}kg`, 'GROUP_KG')
    }return {
      id: input.id ?? randomUUID(),
      room,
      from: input.from,
      to: input.to,
      companions,
      wheelchairCount,
      holdSeconds,
      groupKg,
      allowCorridor: input.allowCorridor ?? true,
      requestedStandby: input.requestedStandby ?? null,
      route,
      seatKeys,
      status: 'reconfirming',
      createdAt: at,
      accepted: null,
      boarding: null,
      next: null,
      standbyZone: null,
      leaseIds: [],
      promiseIds: [],
      members: buildMembers(room, companions, wheelchairCount),
      groupEvidence: [],
      returnedToOrigin: false,
      delay: 0,
      endReason: null,
      recalledFrom: input.recalledFrom ?? null,
      reason: null,
    }
  }

  seatConflict(seatKeys) {
    for (const seat of seatKeys) {
      const orderId = this.seatRegistry.get(seat)
      if (!orderId) continue
      const order = this.orders.get(orderId)
      if (order && !ENDED_STATES.has(order.status)) return { seat, orderId }
    }
    return null
  }

  claimSeats(order) {
    for (const seat of order.seatKeys) this.seatRegistry.set(seat, order.id)
  }

  releaseSeats(order) {
    for (const seat of order.seatKeys) {
      if (this.seatRegistry.get(seat) === order.id) this.seatRegistry.delete(seat)
    }
  }

  // ------------------------------------------------------------- 规划与承诺

  // 规划：先算路线与两段窗口，再尝试连廊与候补位。返回可落地方案。
  plan(order, at, { cause = 'plan', hops = [], acceptedStandby = null } = {}) {
    const attempts = []
    let standby = null
    let reserveZone = null
    const requestedStandby = acceptedStandby ?? order.requestedStandby

    const baseOptions = {
      at,
      delay: order.delay,
      holdSeconds: order.holdSeconds,
      groupKg: order.groupKg,
      companions: order.companions,
      wheelchairCount: order.wheelchairCount,
      offsets: this.offsets,
    }

    // 有候补位请求（或已在候补位）时先按其实际等候规划。
    if (requestedStandby) {
      const candidates = standbyCandidates(this.site, order.route, at, { delay: order.delay })
        .filter(candidate => candidate.zone === requestedStandby)
      const picked = candidates[0]
      if (!picked) {
        attempts.push({ mode: 'standby', zone: requestedStandby, ok: false, reason: '该候补位不存在' })
      } else if (!picked.usable) {
        attempts.push({ mode: 'standby', zone: picked.zone, ok: false, reason: picked.reason ?? '候补位不在开放时段' })
      } else {
        const window = standbyWindow(this.site, order.route, at, order.delay, picked, order.holdSeconds)
        const check = checkStandbySlot(this.slots, this.site, order, picked.zone, window)
        const trial = assess(this.site, order.route, {
          ...baseOptions,
          standby: { ...picked, waitSeconds: order.holdSeconds, window },
          reserveZone: picked.zone,
        })
        const hard = trial.checks.filter(item => item.key.startsWith('doorSide') || item.key.startsWith('fullGroup'))
        const viable = check.ok && trial.ok && hard.every(item => item.ok)
        attempts.push({ mode: 'standby', zone: picked.zone, ok: viable, reason: check.reason ?? trial.failed[0]?.reason ?? null })
        if (viable) {
          standby = { ...picked, waitSeconds: order.holdSeconds, window }
          reserveZone = picked.zone
        }
      }
    }

    let assessment = assess(this.site, order.route, { ...baseOptions, standby, reserveZone })
    attempts.push({ mode: standby ? 'standby' : 'corridor', ok: assessment.ok, failed: assessment.failed.map(check => check.key) })

    if (assessment.ok && order.allowCorridor && order.route.transfer) {
      const window = corridorLeaseWindow(this.site, order.route, assessment.windows)
      const check = this.slots.check('corridor', window, { excludeOrderId: order.id })
      attempts.push({ mode: 'corridor', ok: check.ok, reason: check.reason })
      if (!check.ok) {
        assessment = { ...assessment, ok: false, failed: [...assessment.failed, { key: 'corridorSlot', reason: check.reason }] }
      }
    }

    // 连廊不可用：只把候补位列为“可接受的选项”，是否去别处等由住户决定
    // （requestedStandby）。服务不替住户挑位，也不能拿候补位掩盖门侧/载重失败。
    const standbyOptions = []
    if (!assessment.ok && !standby && order.allowCorridor !== false) {
      for (const candidate of standbyCandidates(this.site, order.route, at, { delay: order.delay })) {
        const window = standbyWindow(this.site, order.route, at, order.delay, candidate, order.holdSeconds)
        if (!candidate.usable || !window) {
          standbyOptions.push({ zone: candidate.zone, usable: false, reason: candidate.reason ?? '候补位不在开放时段' })
          continue
        }
        const check = this.slots.check(candidate.zone, window, { excludeOrderId: order.id })
        const trial = assess(this.site, order.route, {
          ...baseOptions, standby: { ...candidate, waitSeconds: order.holdSeconds, window }, reserveZone: candidate.zone,
        })
        const hard = trial.checks.filter(item => item.key.startsWith('doorSide') || item.key.startsWith('fullGroup'))
        const viable = check.ok && hard.every(item => item.ok)
        standbyOptions.push({
          zone: candidate.zone, usable: viable, window,
          reason: viable ? '接受后在该候补位实际等候' : (check.reason ?? trial.failed[0]?.reason ?? '不可用'),
        })
      }
      attempts.push({ mode: 'standby-options', options: standbyOptions })
    }

    // requestedStandby 校验不通过时，仍把实际可选的候补位列出，便于呼叫器让住户改选。
    if (requestedStandby && !standby && standbyOptions.length === 0 && !assessment.ok) {
      for (const candidate of standbyCandidates(this.site, order.route, at, { delay: order.delay })) {
        const window = standbyWindow(this.site, order.route, at, order.delay, candidate, order.holdSeconds)
        if (!candidate.usable || !window) {
          standbyOptions.push({ zone: candidate.zone, usable: false, reason: candidate.reason ?? '候补位不在开放时段' })
          continue
        }
        const check = this.slots.check(candidate.zone, window, { excludeOrderId: order.id })
        standbyOptions.push({
          zone: candidate.zone, usable: check.ok, window,
          reason: candidate.zone === requestedStandby
            ? (check.reason ?? '门侧或载重不满足，候补位不能掩盖')
            : (check.ok ? '可改选此候补位' : check.reason),
        })
      }
      attempts.push({ mode: 'standby-options', options: standbyOptions })
    }

    // 候补位只解决“下一步/连廊等候”，门侧与全组能上仍须独立成立。
    if (standby) {
      const hard = assessment.checks.filter(check =>
        check.key.startsWith('doorSide') || check.key.startsWith('fullGroup'))
      assessment = { ...assessment, ok: assessment.ok && hard.every(check => check.ok) }
    }

    const corridorWindow = (assessment.ok && assessment.windows.corridor && order.allowCorridor && !standby)
      ? corridorLeaseWindow(this.site, order.route, assessment.windows)
      : null

    return {
      ok: assessment.ok,
      assessment,
      standby,
      reserveZone,
      corridorWindow,
      attempts,
      standbyOptions,
      cause,
    }
  }

  commitPlan(order, at, { cause = 'plan', input = null } = {}) {
    const plan = this.plan(order, at, { cause })
    if (!plan.ok) {
      order.status = 'unusable'
      order.reason = planReason(plan)
      order.refusal = {
        at, reason: order.reason, checks: plan.assessment.checks, attempts: plan.attempts,
        standbyOptions: plan.standbyOptions ?? [],
      }
      this.auditPush(at, 'refused', { orderId: order.id, reason: order.reason })
      return this.view(order)
    }

    // 租位：连廊优先，其次乘客已接受的候补位。租不到则整单不承诺。
    try {
      if (plan.corridorWindow && !plan.standby) {
        const lease = this.slots.reserve('corridor', order.id, plan.corridorWindow, { at, reason: '连廊等候位' })
        this.replaceLeases(order, [lease.id], at)
      } else if (plan.standby) {
        const lease = this.slots.reserve(plan.standby.zone, order.id, plan.standby.window, { at, reason: '乘客已接受的候补位' })
        this.replaceLeases(order, [lease.id], at)
      }
    } catch (error) {
      if (error instanceof SlotError) {
        order.status = 'unusable'
        order.reason = error.message
        order.refusal = { at, reason: error.message, checks: plan.assessment.checks }
        return this.view(order)
      }
      throw error
    }

    // 新规划若需要替换旧位置的租约，旧租约先作废（仍保留修订记录）。
    order.standbyZone = plan.standby?.zone ?? null
    order.accepted = {
      at,
      boardWindow: plan.assessment.windows.leg1Board.map(Math.ceil),
      note: '受理只表示已登记；实际可进梯见 boarding 与设备触点',
    }

    const promise = this.issuePromise(order, at, plan, cause)
    order.promiseIds = [promise.id]
    order.status = 'promised'
    order.boardWindow = promise.boardingWindow
    order.next = promise.next
    order.assessment = plan.assessment
    order.assessmentAt = at
    return this.view(order)
  }

  // 同单换位：旧租约作废（保留审计），新租约接管；旧位置不会因为换位而被当作“确实离开”。
  replaceLeases(order, leaseIds, at) {
    for (const leaseId of order.leaseIds) {
      const lease = this.slots.leases.get(leaseId)
      if (lease && lease.status !== 'released' && lease.status !== 'void') {
        this.slots.void(leaseId, { at, reason: '改排新位置' })
        this.auditPush(at, 'slot_void', { orderId: order.id, zone: lease.zone, reason: '改排新位置' })
      }
    }
    order.leaseIds = [...leaseIds]
  }

  // 承诺原文不可变：记录当时门侧、窗口、下一段、候补位与三条核对。
  issuePromise(order, at, plan, cause) {
    const check = plan.assessment.checks
    const first = order.route.legs[0]
    const second = order.route.legs[1] ?? null
    const windows = plan.assessment.windows
    const promise = {
      id: randomUUID(),
      orderId: order.id,
      issuedAt: at,
      cause,
      from: order.from,
      to: order.to,
      seats: [...order.seatKeys],
      companions: order.companions,
      wheelchairCount: order.wheelchairCount,
      groupKg: order.groupKg,
      holdSeconds: order.holdSeconds,
      delay: order.delay,
      board: entryFor(first.board, windows.leg1Board),
      alight: entryFor(first.alight, windows.leg1Alight),
      next: second
        ? {
            deviceId: second.deviceId,
            board: entryFor(second.board, windows.leg2Board),
            alight: entryFor(second.alight, windows.leg2Alight),
          }
        : {
            deviceId: first.deviceId,
            alight: entryFor(first.alight, windows.leg1Alight),
          },
      transfer: order.route.transfer
        ? { from: order.route.transfer.from, to: order.route.transfer.to, corridorWindow: windows.corridor.map(Math.ceil), waitMax: windows.corridorWaitMax }
        : null,
      standby: plan.standby
        ? { zone: plan.standby.zone, window: plan.standby.window, waitSeconds: plan.standby.waitSeconds }
        : null,
      checks: check.map(item => ({
        key: item.key,
        ok: item.ok,
        reason: item.reason ?? null,
        side: item.sideLabel ?? null,
        door: item.board ?? null,
        capacity: item.capacity ?? null,
        waitMax: item.waitMax ?? null,
      })),
      verified: {
        doorSide: check.filter(item => item.key.startsWith('doorSide')).every(item => item.ok),
        fullGroup: check.filter(item => item.key.startsWith('fullGroup')).every(item => item.ok),
        nextStep: check.find(item => item.key === 'nextStep')?.ok ?? false,
      },
      status: 'active',
      endedAt: null,
      endReason: null,
    }
    this.promises.set(promise.id, promise)
    this.revisions.push({
      at, kind: 'issued', orderId: order.id, promiseId: promise.id,
      reason: cause,
      board: promise.board,
      next: promise.next,
      standby: promise.standby,
    })
    this.auditPush(at, 'promise', { orderId: order.id, promiseId: promise.id, verified: promise.verified })
    return promise
  }

  // ------------------------------------------------------------- 设备派停

  // 物业把实际停靠请求交给台架。同一趟可多次停靠；每次记录回包序号与门触点。
  async dispatch(orderId, { legIndex = 0, at = this.now() } = {}) {
    const order = this.order(orderId)
    if (ENDED_STATES.has(order.status) || order.status === 'unusable') {
      throw new RequestError(`接送单 ${orderId} 状态 ${order.status} 不能派停靠`, 'ORDER_STATE')
    }
    const leg = order.route.legs[legIndex]
    if (!leg) throw new RequestError(`接送单 ${orderId} 没有第 ${legIndex + 1} 段`, 'LEG_MISSING')
    const deviceId = leg.deviceId
    const door = leg.board.door
    const stop = stopForDoor(this.site, door)
    if (!stop || stop.deviceId !== deviceId) throw new RequestError(`${deviceId} 未登记停靠 ${door}`, 'STOP_UNKNOWN')
    const bench = this.benches.get(deviceId)
    const recordValues = stopRequestValues(this.site, deviceId, door)
    const record = {
      id: randomUUID(),
      orderId,
      legIndex,
      deviceId,
      door,
      values: recordValues,
      requestedAt: at,
      status: 'requested',
      acceptedAt: null,
      benchBoot: null,
      benchSequence: null,
      error: null,
      witnessedAt: null,
    }
    order.requests = order.requests ?? []
    order.requests.push(record)

    // 失联一侧：停靠请求暂存，重连后补写；轿厢仍可能执行失联前已收到的停靠。
    if (!bench) {
      record.status = 'held_offline'
      order.status = 'boarding'
      order.reason = `${deviceId} 未连接台架；停靠请求暂存，若已有停靠被轿厢收到仍可能执行`
      this.auditPush(at, 'dispatch_held', { orderId, deviceId, door, reason: 'bench_missing' })
      return record
    }

    const state = this.deviceState.get(deviceId)
    if (!state.online) {
      record.status = 'held_offline'
      order.status = 'boarding'
      order.reason = `${deviceId} 失联；停靠请求暂存，重连后补写。轿厢仍可能执行失联前已收到的停靠`
      this.auditPush(at, 'dispatch_held', { orderId, deviceId, door })
      return record
    }

    await this.writeStop(record, at)
    return record
  }

  async writeStop(record, at) {
    const bench = this.benches.get(record.deviceId)
    const device = deviceById(this.site, record.deviceId)
    const state = this.deviceState.get(record.deviceId)
    let reply
    try {
      reply = await bench.write(record.values, siteToDevice(at, device))
    } catch (error) {
      record.status = 'write_failed'
      record.error = error.message
      state.online = false
      state.since = at
      state.reason = '写入失败：' + error.message
      this.auditPush(at, 'write_failed', { orderId: record.orderId, deviceId: record.deviceId, error: error.message })
      const order = this.orders.get(record.orderId)
      if (order) { order.status = 'boarding'; order.reason = `${record.deviceId} 写入失败，停靠未获台架受理` }
      return record
    }
    if (!reply || !reply.ok) {
      record.status = 'rejected'
      record.reply = reply
      this.auditPush(at, 'write_rejected', { orderId: record.orderId, deviceId: record.deviceId, door: record.door, reply })
      const order = this.orders.get(record.orderId)
      if (order) order.reason = `${record.deviceId} 台架拒绝停靠请求；原承诺保留，不改写成已到点`
      return record
    }
    record.status = 'accepted'
    record.acceptedAt = at
    record.benchBoot = reply.boot
    record.benchSequence = reply.sequence
    record.reply = reply
    state.sequence = reply.sequence
    state.boot = reply.boot
    const order = this.orders.get(record.orderId)
    if (order) {
      order.status = 'boarding'
      order.boarding = { ...(order.boarding ?? {}), dispatchedAt: at, deviceId: record.deviceId, door: record.door, stopAcceptedSequence: reply.sequence }
    }
    this.auditPush(at, 'dispatch_accepted', { orderId: record.orderId, deviceId: record.deviceId, door: record.door, sequence: reply.sequence, boot: reply.boot })
    return record
  }

  // ------------------------------------------------------------- 设备来件

  // 运行中注入现场观测。先挂 pending，再回读台架，序号推进才承认。
  async observe(row, at = this.now()) {
    const result = this.evidence.add(row, { historical: false, cause: 'live' })
    if (!result.sample) return result
    if (result.sample.pending) return this.reconcilePending(result.sample, at)
    if (result.fresh) this.applyEvidence(result.sample, at)
    return result
  }

  async reconcilePending(sample, at) {
    const bench = this.benches.get(sample.device)
    if (!bench) return { confirmed: false, reason: '未连接台架，无法确认现场注入', sample }
    let reply
    try {
      const tick = siteToDevice(at, deviceById(this.site, sample.device))
      reply = await bench.read(tick)
    } catch (error) {
      sample.pending = true
      return { confirmed: false, reason: `台架不可读：${error.message}`, sample }
    }
    const confirmed = this.evidence.confirmPending(sample, { boot: reply?.boot, sequence: reply?.sequence })
    if (confirmed.fresh) this.applyEvidence(sample, at)
    return { confirmed: confirmed.fresh, reason: confirmed.reason ?? null, benchReply: reply, sample }
  }

  // 班次资料重放：已由现场落账，直接承认；relay 行不重复确认。
  replay(row) {
    const result = this.evidence.add(row, { historical: true, cause: 'replay' })
    if (result.fresh) this.applyEvidence(result.sample, result.sample.siteSecond)
    return result
  }

  applyEvidence(sample, at) {
    const fact = sample.fact
    if (fact.kind === 'presence') this.applyCaller(fact, sample)
    else this.applyLift(fact, sample)
  }

  // 呼叫器：方向变化 + 房号。只证明呼叫器所在门区及随行申报，不证明每个座位。
  applyCaller(fact, sample) {
    for (const order of this.liveOrders()) {
      if (order.room !== fact.room) continue
      order.groupEvidence.push({
        at: sample.siteSecond, source: 'call', direction: fact.direction,
        companions: fact.companions, wheelchairs: fact.wheelchairs,
        sequence: sample.sequence, boot: sample.boot,
      })
      if (fact.direction === 'entered') {
        const proof = this.contactProof(order, 0, 'board', sample.siteSecond)
        order.callerClaim = { direction: 'entered', attemptedAt: sample.siteSecond, proof }
        // 呼叫器见 1 进：只把呼叫者标为“申报已进”，其余陪同未逐人确认。
        setMember(order, 'caller', 'lift_1_claimed', proof.observed ? 'witnessed' : 'claimed', {
          at: sample.siteSecond, evidence: proof,
        })
        if (proof.observed) order.status = 'in_transit_1'
      } else if (fact.direction === 'exited') {
        const lastLeg = order.route.legs.length - 1
        const proof = this.contactProof(order, lastLeg, 'alight', sample.siteSecond)
        order.callerClaim = { direction: 'exited', attemptedAt: sample.siteSecond, proof }
        setMember(order, 'caller', 'destination_claimed', proof.observed ? 'witnessed' : 'claimed', {
          at: sample.siteSecond, evidence: proof,
        })
        if (proof.observed) {
          order.status = 'arrived'
          // 到达后释放其占用的连廊/候补位（确实离开证据 = 呼叫器 + 设备触点）。
          this.releaseSlots(order, {
            at: sample.siteSecond,
            evidence: { source: 'caller_exited_with_contact', callSequence: sample.sequence, contact: proof.door },
          })
        }
      } else if (fact.direction === 'unconfirmed') {
        order.groupEvidence.push({ at: sample.siteSecond, source: 'call_reset', note: '呼叫器复位，未确认登车' })
      }
    }
  }

  // 电梯停靠/门事件：只证明楼层、门侧、（旧梯）载重区间、（东梯）进出组。
  applyLift(fact, sample) {
    for (const order of this.liveOrders()) {
      const touches = order.route.legs.some(leg =>
        leg.board.door === fact.door || leg.alight.door === fact.door)
      if (!touches) continue
      order.groupEvidence.push({
        at: sample.siteSecond, source: fact.device, kind: fact.kind, door: fact.door,
        entered: fact.enteredGroups ?? null, exited: fact.exitedGroups ?? null,
        loadKg: fact.loadKg ?? null, sequence: sample.sequence, boot: sample.boot,
      })
      if (fact.kind === 'stop') {
        // 旧梯：载重增加可能来自其他乘客——绝不确认呼叫者已进梯。
        this.noteContact(order, sample)
      } else {
        this.noteContact(order, sample)
        if (fact.exitedGroups > 0) {
          // 东梯出组可作“确实离开”的旁证之一，但只在呼叫器/现场确认同向时释放。
          this.noteExitCandidate(order, fact, sample)
        }
      }
    }
    this.auditPush(sample.siteSecond, 'lift_contact', {
      device: fact.device, door: fact.door, side: fact.side,
      entered: fact.enteredGroups ?? null, exited: fact.exitedGroups ?? null, loadKg: fact.loadKg ?? null,
    })
  }

  noteContact(order, sample) {
    const legIndex = order.route.legs.findIndex(leg => leg.board.door === sample.fact.door)
    if (legIndex === -1) return
    order.contacts = order.contacts ?? []
    order.contacts.push({
      legIndex, door: sample.fact.door, device: sample.fact.device,
      at: sample.siteSecond, sequence: sample.sequence, boot: sample.boot,
      kind: sample.fact.kind, loadKg: sample.fact.loadKg ?? null,
      entered: sample.fact.enteredGroups ?? null, exited: sample.fact.exitedGroups ?? null,
    })
  }

  noteExitCandidate(order, fact, sample) {
    order.exitCandidates = order.exitCandidates ?? []
    order.exitCandidates.push({
      door: fact.door, at: sample.siteSecond, exited: fact.exitedGroups, seq: sample.sequence,
    })
  }

  // 设备侧触点证明：某段在某门区的可核对窗口内出现过触点。
  // 呼叫器/设备报到同一门区，但读数本身不绑定姓名；窗口优先用本单排程窗口。
  contactProof(order, legIndex, phase, nearAt = null) {
    const leg = order.route.legs[legIndex]
    if (!leg) return { proven: false, reason: '没有这一段', observed: false }
    const door = phase === 'board' ? leg.board.door : leg.alight.door
    const device = deviceById(this.site, leg.deviceId)
    const slack = device?.clockErrorSeconds ?? 0
    const windows = order.assessment?.windows
    let window = null
    if (windows) {
      if (legIndex === 0) window = phase === 'board' ? windows.leg1Board : windows.leg1Alight
      else if (legIndex === 1) window = phase === 'board' ? windows.leg2Board : windows.leg2Alight
    }
    // 注入的现场观测可能不在受理时的估计窗口内；此时按“证据时刻附近”核对，
    // 而不是把窗口外真实发生的触点判成不存在。窗口只用于排程估计，不用于否证。
    if (nearAt != null) {
      const tolerance = (device?.clockErrorSeconds ?? 0) + 3
      window = window
        ? [Math.min(window[0], nearAt - tolerance), Math.max(window[1], nearAt + tolerance)]
        : [nearAt - tolerance, nearAt + tolerance]
    }
    if (!window) window = [0, Infinity]
    window = [window[0] - slack, window[1] + slack]
    const samples = this.evidence.contacts(leg.deviceId, door, window)
    if (!samples.length) {
      return {
        proven: false, observed: false, door, device: leg.deviceId,
        reason: `${door} 在可核对时段 ${window.map(Math.floor).join('-')} 没有 ${leg.deviceId} 触点`,
      }
    }
    const latest = samples.at(-1)
    if (leg.deviceId === 'east') {
      const baseline = this.evidence.contacts('east', door, [window[0] - 60, window[0]]).at(-1)
      const delta = baseline && baseline.boot === latest.boot
        ? { entered: latest.fact.enteredGroups - baseline.fact.enteredGroups, exited: latest.fact.exitedGroups - baseline.fact.exitedGroups }
        : null
      return {
        proven: true, observed: true, door, device: leg.deviceId, at: latest.siteSecond,
        sequence: latest.sequence, boot: latest.boot, delta,
        scope: '累计进/出组只证明有组经过，未绑定具体乘客',
      }
    }
    // 旧梯：停靠触点是事实，但载重区间不能归因到具体乘客。只有同时有呼叫器
    // 同门区、同方向的见证，才由 confirm() 组合成“证成”；单凭停靠不证成。
    return {
      proven: false, observed: true, door, device: leg.deviceId, at: latest.siteSecond,
      sequence: latest.sequence, boot: latest.boot, loadKg: latest.fact.loadKg,
      reason: '旧梯停靠只证明楼层、门侧与载重区间，需呼叫器同向确认才可归因',
      scope: '旧梯只证明楼层、门侧与载重区间；载重增加可能来自其他乘客',
    }
  }

  // 呼叫器上“未上/登车/退出”需要设备事实佐证。
  confirm(orderId, { direction, at = this.now(), room = null } = {}) {
    const order = this.order(orderId)
    if (ENDED_STATES.has(order.status)) throw new RequestError(`接送单 ${orderId} 已结束`, 'ORDER_STATE')
    const normalized = normalizeDirection(direction)
    if (room != null && Number(room) !== order.room) {
      return this.confirmView(order, normalized, false, '呼叫器房号与接送单不符')
    }
    const call = this.evidence.presence(order.room, [order.createdAt, at + 1])
    if (!call) return this.confirmView(order, normalized, false, '没有该房号在本单时段内的呼叫器见证')
    const witnessMatches = call.fact.direction === normalized
    const proof = normalized === 'entered'
      ? this.contactProof(order, 0, 'board', call.siteSecond)
      : normalized === 'exited'
        ? this.contactProof(order, order.route.legs.length - 1, 'alight', call.siteSecond)
        : { proven: false, observed: false, reason: '未上以呼叫器复位为准；设备没有登车触点' }
    let proven
    if (normalized === 'unconfirmed') {
      proven = !this.contactProof(order, 0, 'board', call.siteSecond).observed
    } else {
      // 证成 = 呼叫器方向一致 + 设备在对应门区有触点。旧梯触点只作“停靠确实发生”，
      // 载重不用于归因个人；呼叫器方向才是“此人已进”的共同证据。
      proven = witnessMatches && proof.observed
    }
    const result = this.confirmView(order, normalized, proven, proven ? null : (proof.reason ?? '呼叫器与设备证据不一致'), {
      witnessed: call.fact.direction, proof, at: call.siteSecond,
    })
    order.groupEvidence.push({ at, source: 'confirm', claimed: normalized, witnessed: call.fact.direction, proven, proof })
    if (!proven) {
      order.reason = result.reason
      return result
    }
    if (normalized === 'entered') {
      setMember(order, 'caller', 'lift_1', 'witnessed', { at, evidence: proof })
      order.status = 'in_transit_1'
    } else if (normalized === 'exited') {
      setMember(order, 'caller', 'destination', 'witnessed', { at, evidence: proof })
      order.status = 'arrived'
      this.releaseSlots(order, { at, evidence: { source: 'resident_exit_confirmed', contact: proof.door } })
    } else {
      order.status = 'at_origin'
      setMember(order, 'caller', 'origin', 'witnessed', { at, evidence: 'unconfirmed' })
    }
    return result
  }

  confirmView(order, claimed, proven, reason, detail = {}) {
    return {
      orderId: order.id,
      claimed,
      proven,
      reason: reason ?? null,
      scope: detail.proof?.scope ?? null,
      evidence: detail.proof ?? null,
      at: detail.at ?? null,
      members: summarizeMembers(order.members),
    }
  }

  // 分批过门：按呼叫器人数与门区组/载重，说清各席位大致在哪。
  // 呼叫器只报“呼叫者 + N 名陪同已过门”。陪同没有逐人设备证据，
  // 最多把前 N 个席位标为 claimed；其余仍算未过门，不能把读数绑到姓名。
  presence(orderId, at = this.now()) {
    const order = this.order(orderId)
    const call = this.evidence.presence(order.room, [order.createdAt, at + 1])
    const doors = order.route.legs.map((leg, index) => ({
      legIndex: index,
      board: leg.board.door,
      alight: leg.alight.door,
      deviceId: leg.deviceId,
      latest: this.evidence.latestContact(leg.deviceId, leg.board.door),
      loadKg: leg.deviceId === 'west' ? this.evidence.loadRange('west') : null,
    }))
    const witnessedCompanions = call?.fact.direction === 'entered' ? Math.min(call.fact.companions, order.companions) : 0
    const members = order.members.map(member => {
      if (member.role === 'companion') {
        const index = Number(member.seat.split(':').pop())
        const claimed = call?.fact.direction === 'entered' && index <= witnessedCompanions
        const stillOrigin = member.location === 'origin' || member.location === 'lift_1_claimed'
        return {
          ...member,
          location: claimed && stillOrigin ? 'lift_1_claimed' : member.location,
          confidence: claimed && stillOrigin ? 'claimed' : member.confidence,
          batched: claimed && stillOrigin,
        }
      }
      return { ...member, batched: member.confidence !== 'witnessed' && member.location.includes('claimed') }
    })
    const unaccounted = members.filter(member => member.confidence !== 'witnessed').map(member => member.seat)
    return {
      orderId,
      at,
      call: call ? { direction: call.fact.direction, companions: call.fact.companions, wheelchairs: call.fact.wheelchairs, at: call.siteSecond } : null,
      doors,
      members,
      companionsWitnessedByCaller: witnessedCompanions,
      unaccounted,
      summary: presenceSummary(members, witnessedCompanions, order.companions),
      caution: '东梯进/出组计数与旧梯载重区间只作旁证，不能把读数绑到具体座位',
    }
  }

  // ------------------------------------------------------------- 连廊位

  releaseSlots(order, { at = this.now(), evidence } = {}) {
    const released = []
    for (const leaseId of order.leaseIds) {
      const lease = this.slots.leases.get(leaseId)
      if (!lease || lease.status === 'released' || lease.status === 'void') continue
      try {
        this.slots.release(leaseId, { at, evidence })
        released.push(leaseId)
        this.auditPush(at, 'slot_released', { orderId: order.id, zone: lease.zone, evidence })
        this.revisions.push({ at, kind: 'slot_released', orderId: order.id, zone: lease.zone, evidence, reason: '确实离开' })
      } catch (error) {
        this.auditPush(at, 'slot_release_refused', { orderId: order.id, leaseId, reason: error.message })
      }
    }
    return released
  }

  // 离开候补位必须带证据；预期离开时间不算。
  leaveStandby(orderId, { at = this.now(), evidence = null } = {}) {
    const order = this.order(orderId)
    if (order.standbyZone && !evidence) {
      throw new RequestError('候补位离开还需乘客或现场确认，预期离开时间不是证据', 'SLOT_NO_EVIDENCE')
    }
    return this.releaseSlots(order, { at, evidence: evidence ?? { source: 'resident', detail: '离开候补位' } })
  }

  // ------------------------------------------------------------- 扰动与重连

  // 门故障。不能只改预计到点：重算第二段，若超出可核对就转实际候补位或结束。
  fault({ door, at = this.now(), through = Infinity, deviceId = null, reason = '门故障' } = {}) {
    const device = deviceId ?? deviceOfDoor(this.site, door)
    const side = String(door).split(':')[1]
    const record = { at, through, device, door: side }
    this.site.faults.push(record)
    this.auditPush(at, 'fault', record)
    return this.reevaluate({ at, cause: 'door_fault', door, deviceId: device, reason })
  }

  clearFault({ deviceId, door = null, at = this.now() } = {}) {
    const before = this.site.faults.length
    const side = door ? String(door).split(':')[1] : null
    this.site.faults = this.site.faults.filter(fault =>
      !(fault.device === deviceId && (!side || fault.door === side)))
    this.auditPush(at, 'fault_cleared', { deviceId, door, removed: before - this.site.faults.length })
    return this.reevaluate({ at, cause: 'fault_cleared', deviceId, door })
  }

  // 人工插入优先停靠：某台梯可能到门时间整体后移，迫使重算。
  priorityStop({ deviceId, extraSeconds = 15, at = this.now(), door = null } = {}) {
    this.offsets[deviceId] = (this.offsets[deviceId] ?? 0) + extraSeconds
    this.auditPush(at, 'priority_stop', { deviceId, extraSeconds, door })
    return this.reevaluate({ at, cause: 'priority_stop', deviceId, door })
  }

  // 重排所有在途承诺。能重排则追加修订；不能则转候补位；再无则结束并保留原承诺。
  reevaluate({ at = this.now(), cause = 'evidence', door = null, deviceId = null, reason = null } = {}) {
    const outcomes = []
    for (const order of this.liveOrders()) {
      if (!touches(order, door, deviceId)) continue
      const existingStandby = this.slots.byOrder(order.id).find(lease =>
        lease.zone !== 'corridor' && (lease.status === 'expected' || lease.status === 'awaiting'))
      // 已在候补位的单：按“乘客已接受候补位”重算。候补位仍是乘客的选择，
      // 只要第二段门区仍可用，就保留在同一位置实际等候，不因一次重算就退单。
      const plan = this.plan(order, at, { cause, acceptedStandby: existingStandby?.zone ?? order.standbyZone })
      if (plan.ok) {
        const previous = this.promises.get(order.promiseIds.at(-1) ?? '')
        const currentStandby = existingStandby
        if (plan.standby && plan.standby.zone !== currentStandby?.zone) {
          // 候补位换了位置：真实租到新位才切换。
          try {
            const lease = this.slots.reserve(plan.standby.zone, order.id, plan.standby.window, { at, reason: `${cause} 后改在候补位等候` })
            this.releaseSlotsWithoutEvidence(order, at, '改在候补位')
            order.leaseIds = [lease.id]
            order.standbyZone = plan.standby.zone
            order.status = 'standby'
            order.reason = `${cause}：第二段需在候补位 ${plan.standby.zone} 实际等候`
            this.recordRevision(order, at, 'standby', cause, {
              standby: plan.standby, next: plan.assessment.windows.leg2Alight.map(Math.ceil), previousPromiseId: previous?.id,
            })
            outcomes.push({ orderId: order.id, outcome: 'standby', zone: plan.standby.zone })
          } catch (error) {
            order.status = 'reconfirming'
            order.reason = `${cause}：候补位 ${plan.standby.zone} 租不到，需要住户重新选择（${error.message}）`
            outcomes.push({ orderId: order.id, outcome: 'reconfirm', reason: order.reason })
          }
          continue
        }
        if (plan.corridorWindow && !currentStandby) {
          const existingCorridor = this.slots.byOrder(order.id).find(lease =>
            lease.zone === 'corridor' && lease.status !== 'released' && lease.status !== 'void')
          if (!existingCorridor) {
            try {
              const lease = this.slots.reserve('corridor', order.id, plan.corridorWindow, { at, reason: '重排后连廊可接续' })
              this.releaseSlotsWithoutEvidence(order, at, '重排改用连廊')
              order.leaseIds = [lease.id]
            } catch {
              // 连廊租不到：保持原安排。
            }
          }
        }
        order.assessment = plan.assessment
        order.assessmentAt = at
        if (currentStandby && !plan.standby) {
          // 候补位继续保留（乘客已接受），状态仍为 standby，等第二段有效再说。
          order.status = 'standby'
          order.reason = `第二段门区已重新核对；乘客仍在已接受的候补位 ${currentStandby.zone} 等候`
        } else {
          order.status = currentStandby || plan.standby ? 'standby' : 'promised'
          order.reason = null
        }
        const revision = this.recordRevision(order, at, 'reconfirmed', cause, {
          board: entryFor(order.route.legs[0].board, plan.assessment.windows.leg1Board),
          next: entryFor(order.route.legs[1]?.alight ?? order.route.to, plan.assessment.windows.final),
          corridor: plan.assessment.windows.corridor?.map(Math.ceil) ?? null,
          standby: plan.standby ?? (currentStandby ? { zone: currentStandby.zone, window: currentStandby.window } : null),
        })
        outcomes.push({ orderId: order.id, outcome: 'reconfirmed', revisionId: revision.id, previousPromiseId: previous?.id })
        continue
      }
      // 重排失败：已有候补位且仍开放则留在候补位，否则结束。
      const standbyLease = this.slots.byOrder(order.id).find(lease =>
        lease.zone !== 'corridor' && lease.status !== 'released' && lease.status !== 'void')
      if (standbyLease && standbyLease.status !== 'overdue') {
        order.status = 'standby'
        order.reason = `${cause} 使第二段无法按原时长接续；保留原组与原随行关系，在已接受的候补位 ${standbyLease.zone} 实际等候`
        this.recordRevision(order, at, 'standby_hold', cause, {
          standby: { zone: standbyLease.zone, window: standbyLease.window },
          previousPromiseId: order.promiseIds.at(-1) ?? null,
        })
        outcomes.push({ orderId: order.id, outcome: 'standby_hold', zone: standbyLease.zone })
      } else {
        // 若已有乘客登车，不能把该组“结束”在无下车地点的地方；原承诺的最后一段
        // 到达门仍须保留为允许的下车地点，并显式记录“需人工接管/改派”。
        const aboard = order.members.filter(member =>
          member.location.includes('lift') || member.location.includes('transit'))
        if (aboard.length) {
          order.status = 'reconfirming'
          order.reason = `${cause}：已登车 ${aboard.length} 个席位，第二段目标 ${order.route.legs.at(-1).alight.door} 仍保留为允许的下车地点；需物业人工改派，不得静默结束`
          this.recordRevision(order, at, 'aboard_needs_handoff', cause, {
            aboard: aboard.map(member => member.seat),
            lastAllowedAlight: order.route.legs.at(-1).alight.door,
            previousPromiseId: order.promiseIds.at(-1) ?? null,
          })
          outcomes.push({ orderId: order.id, outcome: 'aboard_needs_handoff', aboard: aboard.length })
        } else {
          this.applyEnd(order, at, {
            kind: 'ended',
            reason: `${cause}：第二段无法在可核对时间内完成，且没有乘客已接受的可用候补位`,
            cause,
          })
          outcomes.push({ orderId: order.id, outcome: 'ended', reason: order.endReason })
        }
      }
    }
    return { at, cause, outcomes }
  }

  // 改排时更换等候位：旧位不再由本单占用，但保留“预期离开≠确实离开”的审计。
  releaseSlotsWithoutEvidence(order, at, why) {
    for (const leaseId of order.leaseIds) {
      const lease = this.slots.leases.get(leaseId)
      if (!lease || lease.status === 'released' || lease.status === 'void') continue
      this.slots.void(leaseId, { at, reason: why })
      this.auditPush(at, 'slot_void', { orderId: order.id, zone: lease.zone, reason: why })
    }
    order.leaseIds = []
  }

  recordRevision(order, at, kind, cause, detail = {}) {
    const revision = {
      id: randomUUID(),
      at, kind, cause, orderId: order.id,
      previousPromiseId: order.promiseIds.at(-1) ?? null,
      reason: revisionReason(kind, cause, detail),
      ...detail,
    }
    this.revisions.push(revision)
    this.auditPush(at, 'revision', { orderId: order.id, revisionId: revision.id, kind, cause })
    return revision
  }

  // 台架断线：该梯覆盖的承诺改为“未确认”，但联机一侧仍可继续；已受理停靠不撤回。
  markOffline(deviceId, { at = this.now(), reason = '通信中断' } = {}) {
    const state = this.deviceState.get(deviceId)
    if (!state) throw new RequestError(`未知台架 ${deviceId}`, 'DEVICE_UNKNOWN')
    if (!state.online) return this.report(at)
    state.online = false
    state.since = at
    state.reason = reason
    for (const order of this.liveOrders()) {
      if (order.route.legs.some(leg => leg.deviceId === deviceId)) {
        if (!ENDED_STATES.has(order.status)) {
          order.status = 'reconfirming'
          order.reason = `${deviceId} 失联；已收到的停靠仍可能执行，另一侧无故障的段仍可接`
        }
      }
    }
    this.auditPush(at, 'offline', { deviceId, reason })
    return this.report(at)
  }

  // 重连：补写失联期间积压的停靠；给出哪些停靠可能开门、谁的下一段有效、哪处真的空出。
  async markOnline(deviceId, { at = this.now(), boot = null, reason = '重连' } = {}) {
    const state = this.deviceState.get(deviceId)
    if (!state) throw new RequestError(`未知台架 ${deviceId}`, 'DEVICE_UNKNOWN')
    state.online = true
    state.reconnectedAt = at
    state.reason = null
    if (boot != null) {
      state.boot = boot
      state.sequence = null
    }
    state.reconnects.push({ at, boot })
    this.auditPush(at, 'online', { deviceId, boot, reason })
    const retried = []
    for (const order of this.liveOrders()) {
      for (const record of (order.requests ?? []).filter(entry =>
        entry.deviceId === deviceId && entry.status === 'held_offline')) {
        await this.writeStop(record, at)
        retried.push(record.id)
      }
    }
    // 重连后按当前证据重排；已受理停靠保留为“仍可能执行”。
    const result = this.reevaluate({ at, cause: 'reconnect', deviceId })
    return { ...this.report(at), reconnected: { deviceId, boot }, retried, reevaluation: result.outcomes }
  }

  leaveStandy(orderId, options) { return this.leaveStandby(orderId, options) }

  // 兼容别名
  reconnect(deviceId, options) { return this.markOnline(deviceId, options) }

  // 物业查证：停靠可能开门、下一段有效、连廊真实余位。
  report(at = this.now()) {
    const pendingStops = []
    for (const order of [...this.orders.values()]) {
      for (const record of order.requests ?? []) {
        if (record.status === 'rejected') continue
        const state = this.deviceState.get(record.deviceId)
        const witnessed = this.evidence.contacts(record.deviceId, record.door, [record.requestedAt, at + 30]).length > 0
        pendingStops.push({
          orderId: order.id,
          deviceId: record.deviceId,
          legIndex: record.legIndex,
          door: record.door,
          status: record.status,
          online: state?.online ?? false,
          witnessed,
          mayStillOpen: !witnessed && ['accepted', 'held_offline', 'write_failed', 'requested'].includes(record.status),
          note: stopNote(record, witnessed, state),
        })
      }
    }
    const orders = [...this.orders.values()].map(order => ({
      orderId: order.id,
      status: order.status,
      room: order.room,
      promiseId: order.promiseIds.at(-1) ?? null,
      segments: order.route.legs.map((leg, index) => this.segment(order, index, at)),
      nextLeg: this.nextLeg(order, at),
      standbyZone: order.standbyZone,
    }))
    return {
      at,
      devices: [...this.deviceState.entries()].map(([deviceId, state]) => ({ deviceId, ...state })),
      pendingStops,
      orders,
      vacatedSlots: this.slots.releasedSince(at - 300),
      overdueSlots: this.slots.overdue().map(lease => ({ id: lease.id, zone: lease.zone, orderId: lease.orderId, window: lease.window })),
      note: '预期离开(overdue)不腾位；只有确实离开的证据进入 vacatedSlots',
    }
  }

  segment(order, legIndex, at = this.now()) {
    const leg = order.route.legs[legIndex]
    if (!leg) return null
    const state = this.deviceState.get(leg.deviceId)
    const record = (order.requests ?? []).find(entry => entry.legIndex === legIndex)
    const witnessed = this.evidence.contacts(leg.deviceId, leg.board.door, [order.createdAt, at + 30]).length > 0
    let status
    if (witnessed) status = 'contact_witnessed'
    else if (record?.status === 'accepted') status = 'dispatch_accepted'
    else if (record?.status === 'held_offline') status = 'held_offline'
    else if (record?.status === 'write_failed') status = 'write_failed'
    else if (record?.status === 'rejected') status = 'rejected'
    else status = 'not_dispatched'
    return {
      legIndex,
      deviceId: leg.deviceId,
      board: leg.board.door,
      boardSide: leg.board.sideLabel,
      alight: leg.alight.door,
      alightSide: leg.alight.sideLabel,
      online: state?.online ?? false,
      status,
      mayProceed: witnessed || record?.status === 'accepted' || record?.status === 'held_offline' || record?.status === 'write_failed',
      note: status === 'dispatch_accepted' ? '台架已受理停靠，尚未见门触点；失联期间轿厢仍可能执行'
        : status === 'held_offline' ? '失联，停靠请求未写入；重连后补写'
          : status === 'write_failed' ? '写入失败，未获台架受理；不能当作已到点'
            : status === 'rejected' ? '台架拒绝，原承诺保留但不推进' : null,
    }
  }

  nextLeg(order, at = this.now()) {
    const second = order.route.legs[1]
    if (!second) return { legIndex: 0, valid: true, note: '同楼直达，无第二段' }
    const promise = this.promises.get(order.promiseIds.at(-1) ?? '')
    const board = doorUsableDuring(this.site, second.board.door, [at, at + 1], second.deviceId)
    const alight = doorUsableDuring(this.site, second.alight.door, [at, at + 1], second.deviceId)
    const lease = this.slots.byOrder(order.id).find(entry => entry.status !== 'released' && entry.status !== 'void')
    return {
      legIndex: 1,
      valid: board.usable && alight.usable,
      board: second.board.door,
      alight: second.alight.door,
      standbyZone: lease?.zone ?? order.standbyZone ?? null,
      reservedWindow: promise?.next?.window ?? null,
      note: board.usable ? (alight.usable ? '第二段门区当前可用' : alight.reason) : board.reason,
    }
  }

  // ------------------------------------------------------------- 重呼与结束

  // 已走一段后按设备证据退回起点：保留席位，等待同一组重呼。
  markReturnedToOrigin(orderId, { at = this.now(), evidence } = {}) {
    const order = this.order(orderId)
    if (ENDED_STATES.has(order.status)) throw new RequestError('接送单已结束', 'ORDER_STATE')
    const first = order.route.legs[0]
    const arrivedSeen = this.contactProof(order, 0, 'alight', at)
    const callBack = this.evidence.presence(order.room, [order.createdAt, at + 1])
    if (!evidence && !(arrivedSeen.observed && callBack?.fact.direction === 'unconfirmed')) {
      throw new RequestError('没有设备/呼叫器证据证明该组走出一段又退回起点', 'NO_EVIDENCE')
    }
    order.returnedToOrigin = true
    for (const member of order.members) {
      member.location = 'origin'
      member.confidence = 'returned'
      member.returnedAt = at
    }
    order.groupEvidence.push({ at, source: 'return', evidence: evidence ?? { door: first.alight.door } })
    this.auditPush(at, 'returned_to_origin', { orderId, evidence })
    return this.view(order)
  }

  // 同一席位重呼同一目的地：旧单结束、租约作废、席位先释放，再建新单。
  recall(orderId, { at = this.now() } = {}) {
    const old = this.order(orderId)
    if (ENDED_STATES.has(old.status)) throw new RequestError('旧单已结束，不能重呼', 'ORDER_ENDED')
    if (!old.returnedToOrigin) throw new RequestError('住户尚未按证据退回起点，不能重呼', 'NOT_AT_ORIGIN')
    this.applyEnd(old, at, { kind: 'recalled', reason: '已走一段后退回起点，由同一席位重呼同一目的地' })
    old.status = 'superseded'
    const fresh = this.buildOrder({
      room: old.room, from: old.from, to: old.to,
      companions: old.companions, wheelchairCount: old.wheelchairCount,
      holdSeconds: old.holdSeconds, groupKg: old.groupKg,
      allowCorridor: old.allowCorridor,
      requestedStandby: old.standbyZone ?? old.requestedStandby ?? null,
      recalledFrom: old.id,
      id: randomUUID(),
    }, at)
    fresh.returnedToOrigin = true
    // 旧席位已由 applyEnd 释放；新单重新占用，保证同一随行席不在两张单上。
    this.orders.set(fresh.id, fresh)
    this.claimSeats(fresh)
    this.auditPush(at, 'recall', { fromOrderId: old.id, orderId: fresh.id })
    return this.commitPlan(fresh, at, { cause: 'recall' })
  }

  // 未上梯者可以“稍迟出发”：住户接受延迟后重排，受理与实际可进梯分开显示。
  acceptDelay(orderId, { delaySeconds, at = this.now() } = {}) {
    const order = this.order(orderId)
    if (ENDED_STATES.has(order.status)) throw new RequestError('接送单已结束', 'ORDER_STATE')
    if (!Number.isFinite(delaySeconds) || delaySeconds < 0) throw new RequestError('延迟秒数无效', 'BAD_DELAY')
    const before = order.promiseIds.at(-1)
    order.delay = Math.max(order.delay, Math.ceil(delaySeconds))
    const plan = this.plan(order, at, { cause: 'delay' })
    if (!plan.ok) {
      order.status = 'unusable'
      order.reason = planReason(plan)
      return this.view(order)
    }
    const promise = this.issuePromise(order, at, plan, 'delay')
    order.promiseIds.push(promise.id)
    order.status = 'promised'
    this.recordRevision(order, at, 'delayed', 'delay', {
      previousPromiseId: before,
      delay: order.delay,
      board: promise.board,
      boardWindow: promise.board.window,
    })
    return this.view(order)
  }

  // 当前可兑现的投影（会随重排变化）；承诺原文另存于 ledger。呼叫器与物业看这一份。
  currentProjection(order) {
    if (!order.assessment) return null
    const windows = order.assessment.windows
    const first = order.route.legs[0]
    const second = order.route.legs[1]
    return {
      updatedAt: order.assessmentAt ?? null,
      board: entryFor(first.board, windows.leg1Board),
      alight: entryFor(first.alight, windows.leg1Alight),
      next: second
        ? { deviceId: second.deviceId, board: entryFor(second.board, windows.leg2Board), alight: entryFor(second.alight, windows.leg2Alight) }
        : { deviceId: first.deviceId, alight: entryFor(first.alight, windows.leg1Alight) },
      corridor: order.route.transfer
        ? { from: order.route.transfer.from, to: order.route.transfer.to, corridorWindow: windows.corridor.map(Math.ceil), waitMax: windows.corridorWaitMax }
        : null,
      standby: order.standbyZone ? { zone: order.standbyZone } : null,
      checks: order.assessment.checks.map(check => ({ key: check.key, ok: check.ok, reason: check.reason ?? null })),
    }
  }

  // 呼叫器显示：受理时刻 vs 实际可进梯的区别。
  callerView(orderId) {
    const order = this.order(orderId)
    const promise = this.promises.get(order.promiseIds.at(-1) ?? '')
    const next = promise ? {
      board: promise.next.board ?? null,
      boardDoor: promise.next.board?.door ?? null,
      boardSideLabel: promise.next.board?.sideLabel ?? null,
      boardWindow: promise.next.board?.window ?? null,
      door: promise.next.alight?.door ?? promise.next.door ?? null,
      alightDoor: promise.next.alight?.door ?? promise.next.door ?? null,
      side: promise.next.alight?.side ?? null,
      sideLabel: promise.next.alight?.sideLabel ?? promise.next.sideLabel ?? null,
      window: promise.next.alight?.window ?? promise.next.window ?? null,
      deviceId: promise.next.deviceId ?? null,
    } : (order.next ?? null)
    return {
      orderId: order.id,
      room: order.room,
      status: order.status,
      acceptedAt: order.accepted?.at ?? null,
      accepted: order.accepted ? { note: order.accepted.note } : null,
      canBoard: promise ? {
        device: promise.board.deviceId,
        door: promise.board.door,
        side: promise.board.sideLabel,
        window: promise.board.window,
        notBefore: promise.board.window[0],
      } : null,
      next,
      standby: promise?.standby ?? null,
      delay: order.delay,
      distinction: promise
        ? '受理 ≠ 可进梯：boarding.window 未到或设备未开对应门侧时，请在呼叫器附近等候'
        : '尚未受理出可进梯时段',
      reason: order.reason,
    }
  }

  cancel(orderId, { at = this.now(), reason = '住户取消' } = {}) {
    const order = this.order(orderId)
    if (ENDED_STATES.has(order.status)) throw new RequestError('接送单已结束', 'ORDER_ENDED')
    const aboard = order.members.filter(member => member.location.includes('lift') || member.location.includes('transit'))
    if (aboard.length) {
      throw new RequestError(
        `已登车 ${aboard.length} 个席位，不能按取消结束；请先把人送到允许的下车地点`,
        'ABOARD_CANCEL')
    }
    this.applyEnd(order, at, { kind: 'cancelled', reason })
    order.status = 'cancelled'
    return this.view(order)
  }

  // 供测试/物业直接查租约明细（公开视图不泄露内部 id，但这里需要）。
  leaseIdsFor(orderId) {
    return [...this.order(orderId).leaseIds]
  }

  applyEnd(order, at, { kind = 'ended', reason = '', cause = null } = {}) {
    // 结束不代表“确实离开”；租约作废而非按释放处理，以免被误当空位证据。
    for (const leaseId of order.leaseIds) {
      const lease = this.slots.leases.get(leaseId)
      if (lease && lease.status !== 'released' && lease.status !== 'void') {
        this.slots.void(leaseId, { at, reason: reason || kind })
      }
    }
    for (const promise of [...this.promises.values()].filter(entry =>
      entry.orderId === order.id && entry.status === 'active')) {
      promise.status = 'ended'
      promise.endedAt = at
      promise.endReason = reason || kind
      this.revisions.push({ at, kind: 'ended', orderId: order.id, promiseId: promise.id, reason: promise.endReason, cause })
    }
    this.releaseSeats(order)
    order.endReason = reason || kind
    order.endedAt = at
    if (kind !== 'recalled') order.status = kind === 'ended' ? 'ended' : order.status
    this.auditPush(at, 'end', { orderId: order.id, kind, reason })
    return order
  }

  // ------------------------------------------------------------- 主循环

  // 到时推进：超时租约占位不释放；记录逾期提醒。
  tick(at = this.now()) {
    this.slots.sweep(at)
    for (const lease of this.slots.overdue()) {
      const order = this.orders.get(lease.orderId)
      if (!order.overdueNotified) {
        order.overdueNotified = true
        this.auditPush(at, 'slot_overdue', { orderId: order.id, zone: lease.zone, leaseId: lease.id })
        if (!ENDED_STATES.has(order.status) && order.status !== 'unusable') {
          order.status = 'reconfirming'
          order.reason = `连廊/候补位 ${lease.zone} 已过预期离开时刻但没有确实离开证据，位置仍被占用；需现场确认`
        }
      }
    }
    this.tickIndex = at
    return this.report(at)
  }

  // ------------------------------------------------------------- 查询

  order(id) {
    const order = this.orders.get(id)
    if (!order) throw new RequestError(`没有接送单 ${id}`, 'ORDER_MISSING')
    return order
  }

  liveOrders() {
    return [...this.orders.values()].filter(order => !ENDED_STATES.has(order.status) && order.status !== 'unusable')
  }

  view(order) {
    const promise = this.promises.get(order.promiseIds.at(-1) ?? '')
    return {
      id: order.id,
      room: order.room,
      from: order.from,
      to: order.to,
      companions: order.companions,
      wheelchairCount: order.wheelchairCount,
      holdSeconds: order.holdSeconds,
      groupKg: order.groupKg,
      seats: [...order.seatKeys],
      status: order.status,
      createdAt: order.createdAt,
      delay: order.delay,
      accepted: order.accepted,
      boarding: order.boarding,
      boardingStop: promise?.board ?? null,
      stopRequested: promise?.board ?? null,
      canBoard: promise?.board ?? null,
      next: normalizePromiseNext(promise?.next ?? null),
      current: this.currentProjection(order),
      corridor: promise?.transfer ?? null,
      standby: promise?.standby ?? null,
      leaseIds: [...order.leaseIds],
      reason: order.reason,
      refusal: order.refusal ?? null,
      promiseIds: [...order.promiseIds],
      recalledFrom: order.recalledFrom,
      returnedToOrigin: order.returnedToOrigin,
      members: summarizeMembers(order.members),
      evidence: order.groupEvidence.map(entry => ({ ...entry })),
    }
  }

  walkableSegments(orderId, at = this.now()) {
    const order = this.order(orderId)
    return {
      orderId,
      status: order.status,
      segments: order.route.legs.map((leg, index) => this.segment(order, index, at)),
      nextLeg: this.nextLeg(order, at),
      standbyZone: order.standbyZone,
      promises: [...this.promises.values()].filter(entry => entry.orderId === orderId),
      note: '联机一侧有证据即可继续；失联一侧只标“未确认”，不撤回已受理停靠',
    }
  }

  // 承诺台账：原文 + 后续修订 + 结束原因，供查证“为何等候/改门/结束”。
  ledger({ orderId = null } = {}) {
    const promises = [...this.promises.values()].filter(entry => !orderId || entry.orderId === orderId)
    return {
      promises: promises.map(promise => ({
        ...promise,
        revisions: this.revisions.filter(rev => rev.promiseId === promise.id || (rev.orderId === promise.orderId && (rev.kind === 'slot_released' || rev.kind === 'ended'))),
      })),
      revisions: this.revisions.filter(rev => !orderId || rev.orderId === orderId),
      audit: this.audit.filter(entry => !orderId || entry.orderId === orderId),
    }
  }

  snapshot() {
    return {
      at: this.now(),
      orders: [...this.orders.values()].map(order => this.view(order)),
      promises: [...this.promises.values()],
      slots: this.slots.snapshot(),
      devices: [...this.deviceState.entries()].map(([deviceId, state]) => ({ deviceId, ...state })),
      audit: [...this.audit],
    }
  }

  auditPush(at, kind, detail = {}) {
    const entry = { at, kind, ...detail }
    this.audit.push(entry)
    this.log(entry)
    return entry
  }
}

// ---------------------------------------------------------------- helpers

function seatKeysFor(room, companions, wheelchairCount) {
  const seats = [`${room}/caller`]
  for (let index = 1; index < Math.max(1, wheelchairCount); index += 1) seats.push(`${room}/wheelchair:${index}`)
  for (let index = 1; index <= companions; index += 1) seats.push(`${room}/companion:${index}`)
  return seats
}

function buildMembers(room, companions, wheelchairCount) {
  const members = [{ seat: `${room}/caller`, role: 'caller', label: '轮椅住户', location: 'origin', confidence: 'declared' }]
  for (let index = 1; index < Math.max(1, wheelchairCount); index += 1) {
    members.push({ seat: `${room}/wheelchair:${index}`, role: 'wheelchair', label: `轮椅 ${index}`, location: 'origin', confidence: 'declared' })
  }
  for (let index = 1; index <= companions; index += 1) {
    members.push({ seat: `${room}/companion:${index}`, role: 'companion', label: `陪同 ${index}`, location: 'origin', confidence: 'declared' })
  }
  return members
}

function setMember(order, role, location, confidence, extra = {}) {
  for (const member of order.members) {
    if (member.role !== role) continue
    member.location = location
    member.confidence = confidence
    Object.assign(member, extra)
  }
}

function summarizeMembers(members) {
  const counts = {}
  for (const member of members) counts[member.location] = (counts[member.location] ?? 0) + 1
  return {
    total: members.length,
    counts,
    members: members.map(member => ({
      seat: member.seat, role: member.role, label: member.label,
      location: member.location, confidence: member.confidence,
      batched: member.batched ?? false,
    })),
  }
}

function presenceSummary(members, companionsWitnessed, declaredCompanions) {
  const claimedIn = members.filter(member => member.location.includes('claimed') || member.location === 'lift_1').length
  const atOrigin = members.filter(member => member.location === 'origin').length
  const atDestination = members.filter(member => member.location === 'destination' || member.location === 'destination_claimed').length
  const parts = []
  if (claimedIn) parts.push(`${claimedIn} 个席位见申报/触点（其中 ${members.filter(m => m.confidence === 'witnessed').length} 个有设备佐证）`)
  if (atOrigin) parts.push(`${atOrigin} 个席位仍在起点`)
  if (atDestination) parts.push(`${atDestination} 个席位在到达门区`)
  if (declaredCompanions > companionsWitnessed) {
    parts.push(`呼叫器只报 ${companionsWitnessed} 名陪同已过门，余下 ${declaredCompanions - companionsWitnessed} 名不能绑定读数`)
  }
  return parts.join('；') || '尚无人员位置证据'
}

function normalizeDirection(direction) {
  const map = {
    unboarded: 'unconfirmed', not_boarded: 'unconfirmed', not_entered: 'unconfirmed',
    unconfirmed: 'unconfirmed', entered: 'entered', board: 'entered', exited: 'exited', exit: 'exited',
  }
  const normalized = map[direction]
  if (!normalized) throw new RequestError('确认方向须为 未上 / 登车 / 退出', 'BAD_DIRECTION')
  return normalized
}

function estimateKg(site, people) {
  const perPerson = site.perPersonKg ?? 75
  const wheelchair = site.wheelchairKg ?? 65
  return [people * perPerson, people * perPerson + wheelchair]
}

function entryFor(info, window) {
  return {
    deviceId: info.deviceId,
    door: info.door,
    side: info.side,
    sideLabel: info.sideLabel,
    window: (window ?? [0, 0]).map(Math.ceil),
  }
}

// 对外统一的“下一段”视图：board/alight 结构，且兼容早期 door/window 字段。
function normalizePromiseNext(next) {
  if (!next) return null
  const windows = next.alight?.window ?? next.window ?? [0, 0]
  const door = next.alight?.door ?? next.door ?? null
  const out = {
    board: next.board ?? null,
    alight: next.alight ?? { door, side: next.side ?? null, sideLabel: next.sideLabel ?? null, window: windows },
    deviceId: next.deviceId ?? null,
    boardDoor: next.board?.door ?? next.boardDoor ?? null,
    boardSideLabel: next.board?.sideLabel ?? next.boardSideLabel ?? null,
    boardWindow: next.board?.window ?? next.boardWindow ?? null,
    door,
    alightDoor: door,
    alightSideLabel: next.alight?.sideLabel ?? next.sideLabel ?? null,
    side: next.alight?.side ?? null,
    sideLabel: next.alight?.sideLabel ?? next.sideLabel ?? null,
    window: windows,
  }
  return out
}

function corridorLeaseWindow(site, route, windows) {
  return [Math.ceil(windows.corridor[0]), Math.ceil(windows.leg2Board[1])]
}

function standbyWindow(site, route, at, delay, candidate, waitSeconds) {
  const windows = windowsFor(site, route, { at, delay, standby: { ...candidate, waitSeconds } })
  return windows.standby ?? null
}

// 候补位检查：先看自身开放/容量，再按同一规则查时段冲突。
function checkStandbySlot(slots, site, order, zone, window) {
  if (!window) return { ok: false, reason: '候补位在预计到达时不在开放时段' }
  const info = slots.info(zone)
  if (!info) return { ok: false, reason: `未登记的等候位 ${zone}` }
  if (window[0] < 0 || window[1] < window[0]) return { ok: false, reason: '候补位等候窗口不合法' }
  if (info.open && (window[0] < info.open[0] || window[1] > info.open[1])) {
    return { ok: false, reason: `${zone} 只在 ${info.open[0]}-${info.open[1]} 秒开放`, window }
  }
  const check = slots.check(zone, window, { excludeOrderId: order.id })
  return check.ok ? { ...check, window } : { ...check, window }
}

function planReason(plan) {
  const failed = plan.assessment.failed

  return failed.map(check => check.reason ?? check.key).join('；') || '没有可兑现的路线'
}

function revisionReason(kind, cause, detail) {
  if (kind === 'standby') return `${cause}：无法在可核对时间内完成第二段，改在候补位 ${detail.standby?.zone} 实际等候`
  if (kind === 'standby_hold') return `${cause}：第二段暂不可用，保留原组在候补位 ${detail.standby?.zone} 实际等候`
  if (kind === 'delayed') return `住户接受稍迟出发 ${detail.delay}s`
  if (kind === 'reconfirmed') return `${cause}：重新核对第二段与连廊占位，承诺原文保留`
  return cause
}

function touches(order, door, deviceId) {
  return order.route.legs.some(leg =>
    (!deviceId || leg.deviceId === deviceId) &&
    (!door || leg.board.door === door || leg.alight.door === door))
}

function stopNote(record, witnessed, state) {
  if (witnessed) return '已见门触点'
  if (record.status === 'accepted') return '台架已受理，尚未见门触点；轿厢仍可能执行'
  if (record.status === 'held_offline') return '设备失联，请求尚未写入；重连后补写'
  if (record.status === 'write_failed') return '写入失败，未获台架受理'
  if (record.status === 'requested') return '请求已登记，尚未写入台架'
  return state?.online === false ? '设备失联' : null
}

export { seatKeysFor, buildMembers, entryFor, corridorLeaseWindow }
