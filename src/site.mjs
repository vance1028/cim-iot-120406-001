// 场地模型：把 data/site.json 读成静态可排程事实。
//
// 这里只回答“有哪些门区”“哪台梯停哪层开哪侧”“连廊/候补位容量与开放时间”
// “某扇门在某段是否故障”。不在这里推断人员位置，也不估算承诺。

export const DEFAULT_TIMING = {
  liftLeadSeconds: { west: 18, east: 18 },
  liftHopSeconds: { west: 12, east: 12 },
  stopDwellSeconds: 8,
  doorTravelSeconds: [5, 9],
  clockSlackSeconds: 3,
}

export const SIDES = ['front', 'rear']
export const SIDE_LABEL = { front: '前门', rear: '后门' }

export class SiteError extends Error {
  constructor(message) { super(message); this.name = 'SiteError' }
}

export function normalizeSite(raw = {}) {
  const timing = mergeTiming(raw.timing)
  const faults = (raw.faults ?? []).map(normalizeFault)
  return {
    ...raw,
    devices: (raw.devices ?? []).map(device => ({ ...device })),
    lifts: (raw.devices ?? []).filter(device => liftChannel(device)),
    stops: (raw.stops ?? []).map(normalizeStop),
    links: (raw.links ?? []).map(normalizeLink),
    faults,
    timing,
    waitingGroups: raw.waitingGroups ?? { corridor: 1 },
    reserve: raw.reserve ?? {},
    liftCapacityKg: raw.liftCapacityKg ?? {},
    corridorDoorTravel: raw.corridorDoorTravel ?? timing.doorTravelSeconds,
    stopDwellSeconds: raw.stopDwellSeconds ?? timing.stopDwellSeconds,
    dayEndSecond: raw.dayEndSecond ?? 86400,
  }
}

export function liftChannel(device) {
  return device.channel === 'stop' || device.channel === 'door'
}

function mergeTiming(raw = {}) {
  const timing = { ...DEFAULT_TIMING, ...raw }
  timing.liftLeadSeconds = { ...DEFAULT_TIMING.liftLeadSeconds, ...(raw.liftLeadSeconds ?? {}) }
  timing.liftHopSeconds = { ...DEFAULT_TIMING.liftHopSeconds, ...(raw.liftHopSeconds ?? {}) }
  return timing
}

function normalizeStop(entry) {
  const [deviceId, floor, side] = entry
  if (!deviceId || !SIDES.includes(side)) throw new SiteError(`停靠点不完整：${entry.join('/')}`)
  // 场地表用 W1/E4；也接受纯数字并补上楼号前缀（west=W，east=E）。
  const label = /^[A-Za-z]/.test(String(floor)) ? String(floor) : `${deviceId === 'east' ? 'E' : 'W'}${floor}`
  return { deviceId, floor: label, side, door: `${label}:${side}` }
}

function normalizeLink(entry) {
  const [a, b, min, max] = entry
  if (!a || !b) throw new SiteError(`连廊连接不完整：${entry.join('/')}`)
  const low = Number.isFinite(min) ? min : 0
  const high = Number.isFinite(max) ? Math.max(max, low) : low
  return { a, b, min: low, max: high }
}

function normalizeFault(fault) {
  return {
    at: fault.at,
    through: fault.through ?? Infinity,
    device: fault.device ?? null,
    door: fault.door ?? null,
  }
}

// ---------------------------------------------------------------- stops

export function lifts(site) {
  return site.lifts.map(device => device.id)
}

export function deviceById(site, id) {
  return site.devices.find(device => device.id === id) ?? null
}

export function stopForDoor(site, door) {
  return site.stops.find(stop => stop.door === door) ?? null
}

export function stopsForLift(site, deviceId) {
  return site.stops.filter(stop => stop.deviceId === deviceId)
}

export function deviceOfDoor(site, door) {
  return stopForDoor(site, door)?.deviceId ?? null
}

export function doorExists(site, door) {
  return Boolean(stopForDoor(site, door))
}

export function doorInfo(site, door) {
  const stop = stopForDoor(site, door)
  if (!stop) return null
  return {
    door,
    floor: stop.floor,
    side: stop.side,
    sideLabel: SIDE_LABEL[stop.side],
    deviceId: stop.deviceId,
  }
}

// 两台梯在同一楼层各自登记的门侧可能不同；doorInfo 保证不会把 E4 的前门
// 当成 E4 的后门。

// ---------------------------------------------------------------- links

export function isRefuge(zone) {
  return String(zone).includes('refuge')
}

export function corridorLinks(site) {
  return site.links.filter(link => !isRefuge(link.a) && !isRefuge(link.b))
}

export function refugeLinks(site) {
  return site.links.filter(link => isRefuge(link.a) || isRefuge(link.b))
}

export function corridorBetween(site, fromDoor, toDoor) {
  for (const link of corridorLinks(site)) {
    if (link.a === fromDoor && link.b === toDoor) return { link, from: link.a, to: link.b }
    if (link.b === fromDoor && link.a === toDoor) return { link, from: link.b, to: link.a }
  }
  return null
}

// 从某台梯所在的门区，找它到另一台梯连廊端点的连接。
export function corridorFromLift(site, deviceId, { toward = null } = {}) {
  for (const link of corridorLinks(site)) {
    const aSide = deviceOfDoor(site, link.a)
    const bSide = deviceOfDoor(site, link.b)
    if (aSide === deviceId && bSide && (!toward || bSide === toward)) {
      return { link, from: link.a, to: link.b, otherLift: bSide }
    }
    if (bSide === deviceId && aSide && (!toward || aSide === toward)) {
      return { link, from: link.b, to: link.a, otherLift: aSide }
    }
  }
  return null
}

export function refugeFromDoor(site, door) {
  return refugeLinks(site)
    .map(link => link.a === door ? { zone: link.b, link }
      : link.b === door ? { zone: link.a, link } : null)
    .filter(Boolean)
}

// ---------------------------------------------------------------- capacity & time

export function capacityOf(site, deviceId) {
  return site.liftCapacityKg?.[deviceId] ?? Infinity
}

export function zoneCapacity(site, zone) {
  const entry = site.waitingGroups?.[zone]
  if (typeof entry === 'number') return entry
  return entry?.capacity ?? 0
}

export function reserveInfo(site, zone, at) {
  const reserve = site.reserve?.[zone]
  if (!reserve) return { registered: false, usable: false, reason: '未登记候补位' }
  const [openFrom, openTo] = reserve.open ?? [-Infinity, Infinity]
  if (at < openFrom || at >= openTo) {
    return { registered: true, usable: false, reason: `候补位只在 ${openFrom}-${openTo} 秒开放`, open: [openFrom, openTo], capacity: reserve.capacity ?? 1 }
  }
  return { registered: true, usable: true, reason: null, open: [openFrom, openTo], capacity: reserve.capacity ?? 1 }
}

export function doorFaults(site, door, window, deviceId = null) {
  const { side } = doorParts(door)
  return site.faults.filter(fault =>
    (!deviceId || !fault.device || fault.device === deviceId) &&
    (!fault.door || fault.door === side) &&
    fault.at < window[1] && (fault.through ?? Infinity) > window[0])
}

function doorParts(door) {
  const [floor, side] = String(door).split(':')
  return { floor, side }
}

export function doorUsableDuring(site, door, window, deviceId = null) {
  if (!doorExists(site, door)) return { usable: false, reason: `门区 ${door} 未登记`, faults: [] }
  if (deviceId && deviceOfDoor(site, door) !== deviceId) {
    return { usable: false, reason: `门区 ${door} 不属于 ${deviceId}`, faults: [] }
  }
  const faults = doorFaults(site, door, window, deviceId)
  return {
    usable: faults.length === 0,
    reason: faults.length
      ? `门在 ${faults.map(fault => `${fault.at}-${fault.through}`).join('、')} 秒故障`
      : null,
    faults,
  }
}

// 某台梯可能实际到门的区间。anchor 为预计起算点；offsets 叠加人工优先停靠。
export function arrivalWindow(site, deviceId, anchor, offsets = {}) {
  const device = deviceById(site, deviceId)
  const lead = site.timing.liftLeadSeconds?.[deviceId] ?? 18
  const error = Math.min(device?.clockErrorSeconds ?? 0, site.timing.clockSlackSeconds ?? 3)
  const extra = offsets[deviceId] ?? 0
  return [
    Math.ceil(anchor + Math.max(0, lead - error) + extra),
    Math.ceil(anchor + lead + error + extra),
  ]
}

export function rideSeconds(site, deviceId, boardFloor, alightFloor) {
  const hop = site.timing.liftHopSeconds?.[deviceId] ?? 12
  const floors = Math.abs(Number(boardFloor) - Number(alightFloor))
  return (floors || 1) * hop
}

export function doorTravel(site) {
  const raw = site.timing.doorTravelSeconds ?? site.corridorDoorTravel ?? [5, 9]
  return Array.isArray(raw) ? [raw[0] ?? 5, raw[1] ?? raw[0] ?? 9] : [raw, raw]
}
