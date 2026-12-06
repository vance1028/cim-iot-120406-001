// 等候位（连廊/候补位）租约。
//
//   - “预期离开”只是排程时刻，不会腾出容量；
//   - 只有“确实离开”的证据才释放；
//   - 同一位置同一时段不并发租给两张接送单；
//   - 不允许排过当天收班（不占用连廊过夜）。
import { randomUUID } from 'node:crypto'

export class SlotError extends Error {
  constructor(message, code = 'SLOT') { super(message); this.name = 'SlotError'; this.code = code }
}

// 逾期仍未离开的租约实际仍占着位：占用区间向右延伸到“此刻”，除非已有确实离开证据。
function effectiveInterval(lease) {
  if (lease.status === 'overdue') return [lease.window[0], Infinity]
  if (lease.status === 'awaiting') return [lease.window[0], Infinity]
  return lease.window
}

function overlaps(a, b) {
  return a[1] > b[0] && a[0] < b[1]
}

export class SlotManager {
  constructor(site, { now = () => 0 } = {}) {
    this.site = site
    this.now = now
    this.leases = new Map()
  }

  info(zone) {
    if (zone === 'corridor') {
      const entry = this.site.waitingGroups?.corridor
      const capacity = typeof entry === 'number' ? entry : entry?.capacity ?? 0
      return { zone, kind: 'corridor', capacity, open: null }
    }
    const reserve = this.site.reserve?.[zone]
    if (!reserve) return null
    return { zone, kind: 'refuge', capacity: reserve.capacity ?? 1, open: reserve.open ? [...reserve.open] : null }
  }

  active(zone = null) {
    this.sweep()
    return [...this.leases.values()].filter(lease =>
      (!zone || lease.zone === zone) && lease.status !== 'released' && lease.status !== 'void')
  }

  // 只检查，不占用。checkWindow 为预计占用区间。
  check(zone, window, { excludeOrderId = null } = {}) {
    const info = this.info(zone)
    if (!info) return { ok: false, reason: `未登记的等候位 ${zone}` }
    if (info.capacity <= 0) return { ok: false, reason: `${zone} 没有容量` }
    if (!(window[0] >= 0 && window[1] >= window[0])) return { ok: false, reason: '等候窗口不合法' }
    if (window[0] >= this.site.dayEndSecond || window[1] > this.site.dayEndSecond) {
      return { ok: false, reason: '不允许占用连廊过夜' }
    }
    if (info.open) {
      if (window[0] < info.open[0] || window[1] > info.open[1]) {
        return { ok: false, reason: `${zone} 只在 ${info.open[0]}-${info.open[1]} 秒开放` }
      }
    }
    const overlapping = this.active(zone).filter(lease =>
      (!excludeOrderId || lease.orderId !== excludeOrderId) &&
      overlaps(effectiveInterval(lease), window))
    if (overlapping.length >= info.capacity) {
      return {
        ok: false,
        reason: `${zone} 已有 ${overlapping.length} 组占用`,
        occupiedBy: overlapping.map(lease => lease.orderId),
      }
    }
    return { ok: true, capacity: info.capacity, open: info.open }
  }

  reserve(zone, orderId, window, { at = this.now(), reason = '' } = {}) {
    const available = this.check(zone, window, { excludeOrderId: orderId })
    if (!available.ok) throw new SlotError(available.reason, 'SLOT_UNAVAILABLE')
    const lease = {
      id: randomUUID(),
      zone,
      orderId,
      window: [Math.ceil(window[0]), Math.ceil(window[1])],
      createdAt: at,
      status: 'expected', // expected | overdue | awaiting | released | void
      releasedAt: null,
      releaseEvidence: null,
      reason,
    }
    this.leases.set(lease.id, lease)
    return lease
  }

  // 重新排程只改变预计离开，不改变占用状态，也不释放。
  reschedule(leaseId, window) {
    const lease = this.leases.get(leaseId)
    if (!lease) throw new SlotError('租约不存在', 'SLOT_MISSING')
    if (lease.status === 'released' || lease.status === 'void') throw new SlotError('租约已结束，不能重排', 'SLOT_CLOSED')
    const check = this.check(lease.zone, window, { excludeOrderId: lease.orderId })
    if (!check.ok) throw new SlotError(check.reason, 'SLOT_UNAVAILABLE')
    lease.window = [Math.ceil(window[0]), Math.ceil(window[1])]
    lease.status = 'expected'
    return lease
  }

  arrive(leaseId, { at = this.now(), evidence = null } = {}) {
    const lease = this.leases.get(leaseId)
    if (!lease) throw new SlotError('租约不存在', 'SLOT_MISSING')
    if (lease.status === 'released' || lease.status === 'void') return lease
    lease.status = 'awaiting'
    lease.arrivedAt = at
    lease.arrivalEvidence = evidence
    return lease
  }

  // 必须带确凿离开证据；预期离开时间本身不是证据。
  release(leaseId, { at = this.now(), evidence } = {}) {
    const lease = this.leases.get(leaseId)
    if (!lease) throw new SlotError('租约不存在', 'SLOT_MISSING')
    if (lease.status === 'released') return lease
    if (!evidence) throw new SlotError('没有确实离开的证据，不能释放等候位', 'SLOT_NO_EVIDENCE')
    lease.status = 'released'
    lease.releasedAt = at
    lease.releaseEvidence = evidence
    return lease
  }

  void(leaseId, { at = this.now(), reason = '' } = {}) {
    const lease = this.leases.get(leaseId)
    if (!lease) return null
    if (lease.status === 'released') return lease
    lease.status = 'void'
    lease.voidedAt = at
    lease.voidReason = reason
    return lease
  }

  // 只标记逾期，不释放。
  sweep(at = this.now()) {
    for (const lease of this.leases.values()) {
      if (lease.status === 'expected' && at > lease.window[1]) {
        lease.status = 'overdue'
        lease.overdueAt = at
      }
    }
  }

  releasedSince(second = 0) {
    return [...this.leases.values()]
      .filter(lease => lease.status === 'released' && lease.releasedAt >= second)
      .map(lease => ({ id: lease.id, zone: lease.zone, orderId: lease.orderId, releasedAt: lease.releasedAt, evidence: lease.releaseEvidence }))
  }

  overdue() {
    return [...this.leases.values()].filter(lease => lease.status === 'overdue')
  }

  byOrder(orderId) {
    return [...this.leases.values()].filter(lease => lease.orderId === orderId)
  }

  snapshot() {
    this.sweep()
    return [...this.leases.values()].map(lease => ({ ...lease }))
  }
}
