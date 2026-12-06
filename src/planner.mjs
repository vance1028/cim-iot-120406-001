// 路线与可行性。给住户亮“进这台”前，必须同时兑现：
//   门侧、全组能上、下一步有地方下。
// 两段接续还要把换乘门移动、两台梯可能实际到门的区间、连廊现占位一起算。
import {
  arrivalWindow,
  capacityOf,
  corridorFromLift,
  doorExists,
  doorInfo,
  doorTravel,
  doorUsableDuring,
  refugeFromDoor,
  reserveInfo,
  rideSeconds,
  stopForDoor,
  deviceOfDoor,
} from './site.mjs'

export class PlanError extends Error {
  constructor(message, code = 'PLAN') {
    super(message)
    this.name = 'PlanError'
    this.code = code
  }
}

// 同楼直达只一段；跨楼必须恰经一条连廊换乘。
export function buildRoute(site, fromDoor, toDoor) {
  if (fromDoor === toDoor) throw new PlanError('出发门区与到达门区相同', 'SAME_DOOR')
  const from = doorInfo(site, fromDoor)
  if (!from) throw new PlanError(`出发门区 ${fromDoor} 不属于已接入电梯`, 'DOOR_UNKNOWN')
  const to = doorInfo(site, toDoor)
  if (!to) throw new PlanError(`到达门区 ${toDoor} 未登记`, 'DOOR_UNKNOWN')
  if (from.deviceId === to.deviceId) {
    return { from, to, legs: [{ deviceId: from.deviceId, board: from, alight: to }], transfer: null }
  }
  const crossing = corridorFromLift(site, from.deviceId, { toward: to.deviceId })
  if (!crossing) throw new PlanError(`从 ${fromDoor} 到 ${toDoor} 没有可核对的连廊换乘`, 'NO_LINK')
  const firstAlight = doorInfo(site, crossing.from)
  const secondBoard = doorInfo(site, crossing.to)
  if (!firstAlight || !secondBoard) throw new PlanError(`连廊端点 ${crossing.from}/${crossing.to} 未登记`, 'NO_LINK')
  return {
    from,
    to,
    legs: [
      { deviceId: from.deviceId, board: from, alight: firstAlight },
      { deviceId: to.deviceId, board: secondBoard, alight: to },
    ],
    transfer: { from: crossing.from, to: crossing.to, link: crossing.link },
  }
}

// 计算两段窗口。delay 为“稍迟从起始楼层出发”的秒数。
// 结果全部是“可能实际到门”的区间，不是承诺到点。
export function windowsFor(site, route, { at = 0, delay = 0, offsets = {}, standby = null } = {}) {
  const anchor = at + delay
  const dwell = site.timing.stopDwellSeconds
  const first = route.legs[0]
  const leg1Arrive = arrivalWindow(site, first.deviceId, anchor, offsets)
  const leg1Board = [leg1Arrive[0] + dwell, leg1Arrive[1] + dwell]
  const leg1Alight = [leg1Arrive[0] + rideSeconds(site, first.deviceId, first.board.floor, first.alight.floor),
    leg1Arrive[1] + rideSeconds(site, first.deviceId, first.board.floor, first.alight.floor)]
  if (!route.transfer) {
    return { leg1Arrive, leg1Board, leg1Alight, leg2Board: null, leg2Alight: null, corridor: null, final: leg1Alight, standby: null }
  }
  const [doorLow, doorHigh] = doorTravel(site)
  let corridorEntry
  let standbyWindow = null
  if (standby) {
    const link = standby.refugeLink
    const [openFrom, openTo] = standby.open ?? [-Infinity, Infinity]
    const wait = Math.max(0, standby.waitSeconds ?? 0)
    const arrive = [
      leg1Alight[0] + doorLow + link.min,
      leg1Alight[1] + doorHigh + link.max,
    ]
    if (standby.arrivalWindow) {
      arrive[0] = Math.max(arrive[0], standby.arrivalWindow[0])
      arrive[1] = Math.max(arrive[1], standby.arrivalWindow[1])
    }
    const from = Math.max(arrive[0], openFrom)
    const to = Math.min(Math.max(arrive[1], openFrom) + wait, openTo)
    standbyWindow = [Math.ceil(from), Math.ceil(to)]
    // 离开候补位后走回连廊端点，再穿过换乘门。
    corridorEntry = [
      standbyWindow[1] + link.min + doorLow,
      standbyWindow[1] + link.max + doorHigh,
    ]
  } else {
    corridorEntry = [
      leg1Alight[0] + doorLow + route.transfer.link.min,
      leg1Alight[1] + doorHigh + route.transfer.link.max,
    ]
  }
  const second = route.legs[1]
  const leg2Arrive = arrivalWindow(site, second.deviceId, corridorEntry[0], offsets)
  const leg2ArriveLate = arrivalWindow(site, second.deviceId, corridorEntry[1], offsets)
  const leg2Board = [Math.min(corridorEntry[0], leg2Arrive[0]), Math.max(corridorEntry[1], leg2ArriveLate[1])]
  const ride2 = rideSeconds(site, second.deviceId, second.board.floor, second.alight.floor)
  const leg2Alight = [leg2Arrive[0] + ride2, leg2ArriveLate[1] + ride2]
  return {
    leg1Arrive,
    leg1Board,
    leg1Alight,
    corridor: corridorEntry,
    leg2Arrive,
    leg2Board,
    leg2Alight,
    final: leg2Alight,
    standby: standbyWindow,
    corridorWaitMax: Math.max(0, leg2Board[1] - corridorEntry[0]),
    corridorWaitMin: Math.max(0, leg2Board[0] - corridorEntry[1]),
  }
}

// 完整评估。reserveZone 已由乘客接受且服务已租到位置时传入。
// standby 选项用于“连廊等不了，是否有本楼候补位”。
export function assess(site, route, {
  at = 0,
  delay = 0,
  holdSeconds = 0,
  groupKg = [0, 0],
  companions = 0,
  wheelchairCount = 0,
  offsets = {},
  standby = null,
  reserveZone = null,
} = {}) {
  const windows = windowsFor(site, route, { at, delay, offsets, standby })
  const checks = []
  const highKg = Array.isArray(groupKg) ? Math.max(groupKg[0] ?? 0, groupKg[1] ?? 0) : Number(groupKg) || 0

  for (const [index, leg] of route.legs.entries()) {
    const tag = index + 1
    const boardWindow = index === 0 ? windows.leg1Board : windows.leg2Board
    const alightWindow = index === 0 ? windows.leg1Alight : windows.leg2Alight

    // 门侧：登记门区本身就是该轿厢在该层的开门侧；整个可能到门区间不得被门故障覆盖。
    const board = doorUsableDuring(site, leg.board.door, boardWindow, leg.deviceId)
    const alight = doorUsableDuring(site, leg.alight.door, alightWindow, leg.deviceId)
    checks.push({
      key: `doorSide:${tag}`,
      ok: board.usable && alight.usable,
      pass: board.usable && alight.usable,
      side: leg.board.side,
      sideLabel: leg.board.sideLabel,
      board: leg.board.door,
      alight: leg.alight.door,
      reason: board.usable ? alight.reason : board.reason,
    })

    // 全组能上：载重高界与人数一并算，不能只保轮椅。
    const capacity = capacityOf(site, leg.deviceId)
    const fits = highKg <= capacity
    checks.push({
      key: `fullGroup:${tag}`,
      ok: fits,
      pass: fits,
      groupKg: highKg,
      capacity,
      companions,
      wheelchairCount,
      reason: fits ? null : `载重高界 ${highKg}kg 超过 ${leg.deviceId} 容量 ${capacity}kg，不能承诺全组同乘`,
    })
  }

  // 下一步有地方下：第二段到达门有效；否则必须有乘客已接受、已租到的候补位。
  const second = route.legs[1]
  const nextDoor = second ? second.alight.door : route.to.door
  const nextOk = doorExists(site, nextDoor) && (reserveZone || !second || doorUsableDuring(site, nextDoor, windows.leg2Alight, second.deviceId).usable)
  checks.push({
    key: 'nextStep',
    ok: nextOk,
    pass: nextOk,
    next: nextDoor,
    reserveZone,
    reason: nextOk ? null : `下一步 ${nextDoor} 无效，且无已接受的候补位`,
  })

  // 连廊等候：从到达连廊层到能上第二台梯的最坏时长。候补位可把这段移出连廊。
  if (route.transfer) {
    const holdOk = windows.corridorWaitMax <= Math.max(0, holdSeconds)
    const ok = holdOk || Boolean(reserveZone || standby)
    checks.push({
      key: 'corridorHold',
      ok,
      pass: ok,
      holdSeconds,
      waitMax: windows.corridorWaitMax,
      waitMin: windows.corridorWaitMin,
      standbyZone: standby?.zone ?? reserveZone,
      reason: ok
        ? (holdOk ? null : `连廊等候 ${windows.corridorWaitMax}s 超出 ${holdSeconds}s，改在候补位 ${standby?.zone ?? reserveZone} 实际等候`)
        : `连廊等候 ${windows.corridorWaitMax}s 超出允许的 ${holdSeconds}s，且没有可接受的候补位`,
    })
  } else {
    checks.push({ key: 'corridorHold', ok: true, pass: true, holdSeconds: null, waitMax: 0, reason: null })
  }

  const ok = checks.every(check => check.ok)
  return { ok, checks, failed: checks.filter(check => !check.ok), windows, route, delay, standby, reserveZone }
}

// 找一处可实际等候的候补位（本楼、连廊资料登记）。开放时间要按“实际到达的那段”核，
// 不是在受理时刻核：人到达候补位可能已经过了开放起点。
export function standbyCandidates(site, route, at, { delay = 0 } = {}) {
  const first = route.legs[0]
  const door = first.alight.door
  return refugeFromDoor(site, door)
    .map(({ zone, link }) => {
      const arrival = [
        at + delay + (site.timing.liftLeadSeconds?.[first.deviceId] ?? 18) + (site.timing.stopDwellSeconds ?? 8) + link.min,
        at + delay + (site.timing.liftLeadSeconds?.[first.deviceId] ?? 18) + (site.timing.stopDwellSeconds ?? 8) + link.max,
      ]
      const info = reserveInfo(site, zone, arrival[0])
      const closeEnough = info.open ? arrival[0] < info.open[1] : true
      return {
        zone,
        refugeLink: link,
        usable: Boolean(info.registered) && Boolean(closeEnough),
        open: info.open,
        capacity: info.capacity ?? 1,
        reason: info.registered
          ? (closeEnough ? null : `${zone} 在预计到达时已过开放时段 ${info.open?.join('-')}`)
          : info.reason,
        fromDoor: door,
        arrivalWindow: arrival.map(Math.ceil),
      }
    })
}

// 候选出发延迟：先按小的延迟尝试；太重会变成“没有意义地拖”。
export function* delayCandidates({ maxDelay = 90, step = 5 } = {}) {
  for (let delay = 0; delay <= maxDelay; delay += step) yield delay
}
