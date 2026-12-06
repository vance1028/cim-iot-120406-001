// 证据层：把台架寄存器与现场来件解释成“设备事实”。
//
// 只相信可核对的三类事实：
//   1. 某台设备在某运行周期（boot）内序号不倒退地报告过某个值；
//   2. 旧梯停靠码只证明“楼层 + 门区触点 + 载重区间”，不证明谁进了轿厢；
//   3. 呼叫器配重/进出方向只证明呼叫器所在门区发生的变化，不等于呼叫者本人登车。
//
// 现场秒：班始后的秒数。台架时钟每秒一格但带误差；资料另存 referenceAt 与 receivedAt，
// 二者独立，不能用登记时刻冒充对照时刻。

export const MOD = 65536
export const SIDES = ['front', 'rear']
export const SIDE_LABEL = { front: '前门', rear: '后门' }
export const DIRECTION = { 0: 'unconfirmed', 1: 'entered', 2: 'exited' }
export const DIRECTION_CODE = { unconfirmed: 0, entered: 1, exited: 2 }

export const wrap = value => ((value % MOD) + MOD) % MOD

export function clockToSite(tick, device) {
  return wrap(tick - device.clockOffset)
}

export function siteToDevice(second, device) {
  return wrap(second + device.clockOffset)
}

export function doorKey(floor, side) {
  return `${floor}:${side}`
}

export function parseDoorKey(door) {
  const [floor, side] = String(door).split(':')
  if (!floor) return null
  return { floor: Number(floor), floorLabel: floor, side: SIDES.includes(side) ? side : null, rawSide: side }
}

export class EvidenceError extends Error {
  constructor(message) { super(message); this.name = 'EvidenceError' }
}

function sideCode(code) {
  return code === 1 ? 'front' : code === 2 ? 'rear' : null
}

// 旧梯 stop: [楼层, 门侧(1前/2后), 载重下界, 载重上界]
// 贯通梯 door: [楼层, 门侧(1前/2后), 累计进组, 累计出组]
//
// 设备只报数字楼层；楼号来自设备所在的楼（west=W，east=E）。门区键统一为
// `W1:front` / `E4:front`，与场地表的停靠点一一对应。
export function decodeLift(device, values) {
  if (!Array.isArray(values) || values.length !== 4) throw new EvidenceError('停靠记录须为四项数值')
  const [floor, sideRaw, a, b] = values
  const side = sideCode(sideRaw)
  if (!Number.isInteger(floor) || floor <= 0) throw new EvidenceError('停靠记录缺少有效楼层')
  if (!side) throw new EvidenceError('停靠记录缺少有效门侧')
  const floorLabel = floorLabelOf(device.id, floor)
  const door = doorKey(floorLabel, side)
  const base = { device: device.id, kind: device.channel === 'stop' ? 'stop' : 'door', floor, floorLabel, side, sideLabel: SIDE_LABEL[side], door }
  if (device.channel === 'stop') {
    if (!(a >= 0 && b >= a)) throw new EvidenceError('载重区间不合法')
    return { ...base, loadLowKg: a, loadHighKg: b, loadKg: [a, b] }
  }
  if (!(a >= 0 && b >= 0)) throw new EvidenceError('进出组计数不合法')
  return { ...base, enteredGroups: a, exitedGroups: b }
}

// 楼号前缀：旧梯在西楼（W），贯通梯在东楼（E）。现场表也按这一约定。
export function floorLabelOf(deviceId, floor) {
  const prefix = deviceId === 'west' ? 'W' : deviceId === 'east' ? 'E' : ''
  return `${prefix}${floor}`
}

// 呼叫器 presence: [房号代号, 方向(0未确认/1进/2出), 陪同数, 轮椅数]
export function decodePresence(values) {
  if (!Array.isArray(values) || values.length !== 4) throw new EvidenceError('呼叫器记录须为四项数值')
  const [room, rawDirection, companions, wheelchairs] = values
  if (!Number.isInteger(room) || room <= 0) throw new EvidenceError('呼叫器记录缺少房号代号')
  const direction = DIRECTION[rawDirection]
  if (!direction) throw new EvidenceError('呼叫器方向无效')
  if (!(companions >= 0 && wheelchairs >= 0)) throw new EvidenceError('呼叫器人数或轮椅数无效')
  return { kind: 'presence', room, direction, companions, wheelchairs }
}

export function channelOf(device) {
  return device.channel ?? (device.id === 'call' ? 'presence' : device.id === 'west' ? 'stop' : 'door')
}

// 证据索引。样本是否“已落账”由服务层决定；这里提供去重与查询。
export class EvidenceBook {
  constructor(site, rows = []) {
    this.site = site
    this.devices = new Map(site.devices.map(device => [device.id, device]))
    this.samples = []             // 已承认样本，按 siteSecond 排序后查询
    this.keys = new Map()         // `${device}/${boot}/${sequence}` -> sample
    this.pending = []             // 运行中注入、尚未与台架回读对齐的样本
    this.rejections = []
    this.idle = new Map()
    this.epoch = new Map(site.devices.map(device => [device.id, { boot: null, sequence: -1 }]))
    for (const row of rows) this.add(row, { historical: true, cause: 'shift' })
    this.snapshotIdle()
  }

  device(id) {
    const device = this.devices.get(id)
    if (!device) throw new EvidenceError(`未接入设备 ${id}`)
    return device
  }

  snapshotIdle() {
    for (const device of this.site.devices) {
      if (channelOf(device) === 'presence') continue
      try {
        const fact = decodeLift(device, device.idle)
        this.idle.set(device.id, { ...fact, siteSecond: 0, idle: true })
      } catch (error) {
        this.rejections.push({ at: 0, device: device.id, reason: error.message })
      }
    }
  }

  // 返回 { fresh, sample }。同 boot+sequence 重放只更新 receivedAt；relay 行不新增证据。
  // historical 为班次资料（已由现场落账）；否则进入 pending，等台架回读确认。
  add(row, { historical = false, cause = 'live' } = {}) {
    const device = this.device(row.device)
    if (!Number.isInteger(row.boot) || !Number.isInteger(row.sequence)) {
      this.rejections.push({ at: row.receivedAt ?? null, device: row.device, reason: '缺少运行周期或序号' })
      return { fresh: false, sample: null }
    }
    const key = `${row.device}/${row.boot}/${row.sequence}`
    const existing = this.keys.get(key)
    if (existing) {
      // 回送/重放：同一运行周期同一序号只更新登记时刻，不新增证据、不改对照时刻。
      existing.relay = existing.relay || Boolean(row.relay)
      const receivedAt = row.receivedAt ?? clockToSite(row.tick, device)
      existing.receivedAt = Math.max(existing.receivedAt, receivedAt)
      return { fresh: false, sample: existing }
    }
    const pendingMatch = this.pending.find(entry =>
      entry.device === row.device && entry.boot === row.boot && entry.sequence === row.sequence)
    if (pendingMatch) {
      // 同一样本第二次到达：视为重放，只更新 receivedAt。
      pendingMatch.receivedAt = Math.max(pendingMatch.receivedAt, row.receivedAt ?? pendingMatch.receivedAt)
      return { fresh: false, sample: pendingMatch }
    }
    let fact
    try {
      fact = channelOf(device) === 'presence' ? decodePresence(row.values) : decodeLift(device, row.values)
    } catch (error) {
      this.rejections.push({ at: row.receivedAt ?? null, device: row.device, reason: error.message, row })
      return { fresh: false, sample: null }
    }
    const sample = {
      device: row.device,
      boot: row.boot,
      sequence: row.sequence,
      tick: row.tick,
      relay: Boolean(row.relay),
      referenceAt: row.referenceAt ?? clockToSite(row.tick, device),
      receivedAt: row.receivedAt ?? clockToSite(row.tick, device),
      siteSecond: row.siteSecond ?? clockToSite(row.tick, device),
      fact,
      cause,
    }
    if (!historical) {
      sample.pending = true
      this.pending.push(sample)
      return { fresh: false, sample }
    }
    return this.commit(sample)
  }

  // 设备序号只增不减；重启号变化才允许归零。倒退的同周期样本拒绝。
  commit(sample) {
    const epoch = this.epoch.get(sample.device)
    if (epoch.boot === sample.boot && sample.sequence <= epoch.sequence) {
      this.rejections.push({ at: sample.receivedAt, device: sample.device, reason: '同周期序号未推进', sample })
      return { fresh: false, sample: null }
    }
    if (epoch.boot !== null && sample.boot !== epoch.boot) {
      // 新的运行周期：旧周期未确认的 pending 全部作废。
      for (const old of this.pending.filter(entry => entry.device === sample.device)) old.invalidated = '运行周期已变化'
      this.pending = this.pending.filter(entry => entry.device !== sample.device)
    }
    epoch.boot = sample.boot
    epoch.sequence = sample.sequence
    const key = `${sample.device}/${sample.boot}/${sample.sequence}`
    if (this.keys.has(key)) return { fresh: false, sample: null }
    sample.pending = false
    this.keys.set(key, sample)
    this.samples.push(sample)
    if (channelOf(this.devices.get(sample.device)) !== 'presence') {
      this.idle.set(sample.device, { ...sample.fact, siteSecond: sample.siteSecond })
    }
    return { fresh: true, sample }
  }

  // 台架回读确认后承认一条 pending 注入。
  confirmPending(sample, { boot, sequence } = {}) {
    const index = this.pending.indexOf(sample)
    if (index === -1) return { fresh: false, sample: null }
    this.pending.splice(index, 1)
    if (typeof boot === 'number' && boot !== sample.boot) return { fresh: false, sample, reason: '运行周期已变化' }
    if (typeof sequence === 'number' && sequence < sample.sequence) return { fresh: false, sample, reason: '台架序号未达到该样本' }
    return this.commit(sample)
  }

  pendingFor(deviceId = null) {
    return this.pending.filter(entry => !deviceId || entry.device === deviceId)
  }

  // 某门区在窗口内的触点。relay 行仍可作为回送证据，但不会改变时间。
  contacts(deviceId, door, window = null) {
    return this.samples
      .filter(sample => channelOf(this.devices.get(sample.device)) !== 'presence')
      .filter(sample => sample.device === deviceId && sample.fact.door === door)
      .filter(sample => !window || (sample.siteSecond >= window[0] && sample.siteSecond <= window[1]))
      .sort((a, b) => a.siteSecond - b.siteSecond)
  }

  latestContact(deviceId, door) {
    return this.contacts(deviceId, door).at(-1) ?? null
  }

  latestFor(deviceId, window = null) {
    return this.samples
      .filter(sample => sample.device === deviceId)
      .filter(sample => !window || (sample.siteSecond >= window[0] && sample.siteSecond <= window[1]))
      .sort((a, b) => a.siteSecond - b.siteSecond).at(-1) ?? null
  }

  presence(room, window = null) {
    return this.samples
      .filter(sample => sample.fact.kind === 'presence' && sample.fact.room === room)
      .filter(sample => !window || (sample.siteSecond >= window[0] && sample.siteSecond <= window[1]))
      .sort((a, b) => a.siteSecond - b.siteSecond).at(-1) ?? null
  }

  // 某门区累计进/出组在窗口前后的差。只证明“组数变化”，不绑定姓名。
  groupDelta(door, fromSecond, toSecond) {
    const before = this.contacts('east', door).filter(sample => sample.siteSecond <= fromSecond).at(-1)
    const after = this.contacts('east', door).filter(sample => sample.siteSecond >= toSecond).at(-1)
    if (!before || !after) return null
    const sameRun = before.boot === after.boot && after.sequence > before.sequence
    if (!sameRun) return null
    return {
      entered: after.fact.enteredGroups - before.fact.enteredGroups,
      exited: after.fact.exitedGroups - before.fact.exitedGroups,
      from: before.siteSecond,
      to: after.siteSecond,
    }
  }

  loadRange(deviceId) {
    const sample = this.idle.get(deviceId)
    if (!sample || sample.kind !== 'stop') return null
    return { low: sample.loadLowKg, high: sample.loadHighKg, at: sample.siteSecond, sequence: sample.sequence, boot: sample.boot }
  }
}
