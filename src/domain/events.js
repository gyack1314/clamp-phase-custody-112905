// 事件溯源存储：所有状态变化都是只追加事件；回退不删除历史，只登记 void 标记。
// 读数属于现场事实，不可物理删除；可作废的是依据读数作出的判定与完工动作。

export const EventType = Object.freeze({
  ZONE_REGISTERED: 'zone-registered',
  SLOT_REGISTERED: 'slot-registered',
  DEVICE_REGISTERED: 'device-registered',
  WIRING_BASELINE: 'wiring-baseline',
  WIRING_REQUEST: 'wiring-request',
  WIRING_RESOLVE: 'wiring-resolve',
  READING_RECEIVED: 'reading-received',
  ANOMALY_ACKNOWLEDGED: 'anomaly-acknowledged',
  JOB_REQUESTED: 'job-requested',
  JOB_VERIFIED: 'job-verified',
  ACCEPTANCE_ISSUED: 'acceptance-issued',
  COMPLETION_LINKED: 'completion-linked',
  COMPLETION_SUSPENDED: 'completion-suspended',
  COMPLETION_CLOSED: 'completion-closed',
  REWORK_REQUESTED: 'rework-requested',
  ROLLBACK: 'rollback',
});

export class EventStore {
  #seq = 0;
  #events = [];

  append(type, payload = {}) {
    const event = { id: `e${(this.#seq += 1)}`, type, at: this.#events.length, payload };
    this.#events.push(event);
    return event;
  }

  /**
   * 回退某事件：登记 rollback 事件。raw 读数事件禁止回退（完整性要求）；
   * 判定/完工类事件回退后，reducer 重放时跳过被作废事件及其级联。
   */
  voidEvent(eventId, reason) {
    const target = this.#events.find((e) => e.id === eventId);
    if (!target) throw new Error(`事件 ${eventId} 不存在，无法回退`);
    if (target.type === EventType.READING_RECEIVED) {
      throw new Error('读数是现场事实，不能删除或回退；只能作废其判定并重做必要测点');
    }
    if (target.voidedBy) throw new Error(`事件 ${eventId} 已被 ${target.voidedBy} 回退`);
    const rollback = this.append(EventType.ROLLBACK, { targetEventId: eventId, reason });
    target.voidedBy = rollback.id;
    return rollback;
  }

  /** 重放有效事件（跳过已回退事件；rollback 标记本身也不参与状态折叠）。 */
  replay() {
    return this.#events.filter((e) => !e.voidedBy && e.type !== EventType.ROLLBACK);
  }

  all() {
    return this.#events.map((e) => ({ ...e }));
  }

  get(eventId) {
    return this.#events.find((e) => e.id === eventId) ?? null;
  }

  get size() {
    return this.#events.length;
  }
}
