// 每个槽位的接线事实时间线（按槽位分别维护）。
// 事实分两级：
//   1. 初始登记 base：已知 phase/sign，全域适用；
//   2. 换相事实：先到 request（仅给出可能发生范围 when:[lo,hi) 与目标配置），
//      后到 confirm/correct（独立动作，给出精确切换时刻）。
// 读数区间与“未确认可能范围”相交时无法单相解释，只能先留存；
// 精确时刻到位后，区间才可按事实切分（只有确实可分时才拆量）。

export const WiringStatus = Object.freeze({
  KNOWN: 'known', // 全程接线事实明确
  PENDING: 'pending', // 存在已请求但未精确证实的换相
  RESOLVED: 'resolved', // 精确切换时刻已证实
});

/** 单槽位接线事实簿，纯函数式更新，服务侧按槽保存版本。 */
export class SlotWiring {
  constructor(slot, base) {
    this.slot = slot;
    this.base = { ...base };
    this.change = null; // {phase, sign, when:[lo,hi), status, atTick, evidenceEventIds:[]}
  }

  requestChange(phase, sign, when, eventId) {
    if (this.change && this.change.status !== WiringStatus.RESOLVED) {
      throw new Error(`槽 ${this.slot} 已有未证实的换相请求，不能重复登记`);
    }
    const copy = this._copy();
    copy.change = {
      phase,
      sign,
      when: [...when],
      status: WiringStatus.PENDING,
      atTick: null,
      evidenceEventIds: [eventId],
    };
    return copy;
  }

  /** confirm/correct 共用：用独立证据动作把可能范围收紧为精确时刻。 */
  resolveChange(atTick, eventId, kind) {
    if (!this.change) throw new Error(`槽 ${this.slot} 无待证实的换相，不能 ${kind}`);
    const [lo, hi] = this.change.when;
    if (!(lo <= atTick && atTick <= hi)) {
      throw new Error(
        `精确时刻 ${atTick} 不在初始可能范围 [${lo}, ${hi}) 内（${kind} 必须落在请求声明的范围）`,
      );
    }
    const copy = this._copy();
    copy.change = {
      ...this.change,
      status: WiringStatus.RESOLVED,
      atTick,
      evidenceEventIds: [...this.change.evidenceEventIds, eventId],
      lastEvidence: kind,
    };
    return copy;
  }

  /**
   * 查询半开区间 span 内的接线事实。
   * 返回 { status, parts, anomalies }：
   *  - KNOWN：整段接线恒定，parts 单元素；
   *  - PENDING：区间与未确认可能范围相交，不可单相解释；
   *  - RESOLVED：按精确时刻切开，parts 一段或两段（确实可分时才给两段）。
   */
  query(span) {
    if (!this.change) {
      return {
        status: WiringStatus.KNOWN,
        parts: [{ span, phase: this.base.phase, sign: this.base.sign }],
      };
    }
    const c = this.change;
    if (c.status === WiringStatus.PENDING) {
      // 完全落在可能范围之前：仍是旧配置；完全落在可能范围之后：仅作临时判定，
      // 验收不得采信（现场钳子可能已在范围内任意时刻移动）。
      if (span[1] <= c.when[0]) {
        return {
          status: WiringStatus.KNOWN,
          parts: [{ span, phase: this.base.phase, sign: this.base.sign }],
        };
      }
      if (span[0] >= c.when[1]) {
        return {
          status: WiringStatus.PENDING,
          provisional: { phase: c.phase, sign: c.sign },
          parts: [],
          reason: `区间位于未证实换相范围 [${c.when[0]},${c.when[1]}) 之后`,
        };
      }
      return {
        status: WiringStatus.PENDING,
        parts: [],
        reason: `区间与未证实换相范围 [${c.when[0]},${c.when[1]}) 相交`,
      };
    }
    // RESOLVED：区间起点等于切换时刻时整段归新配置（splitAt 语义）。
    const { before, after } = splitAtSpan(span, c.atTick);
    const parts = [];
    if (before) parts.push({ span: before, phase: this.base.phase, sign: this.base.sign });
    if (after) parts.push({ span: after, phase: c.phase, sign: c.sign });
    return { status: WiringStatus.RESOLVED, parts };
  }

  /** 当前权威接线（供实时展示）；未确认时标注 tentative。 */
  currentAt(tick) {
    if (!this.change) return { ...this.base, confirmed: true };
    if (this.change.status === WiringStatus.RESOLVED) {
      return tick < this.change.atTick
        ? { ...this.base, confirmed: true }
        : { phase: this.change.phase, sign: this.change.sign, confirmed: true };
    }
    if (tick < this.change.when[0]) return { ...this.base, confirmed: true };
    return {
      phase: this.change.phase,
      sign: this.change.sign,
      confirmed: false,
      tentativeWindow: this.change.when,
    };
  }

  _copy() {
    const copy = Object.create(SlotWiring.prototype);
    copy.slot = this.slot;
    copy.base = { ...this.base };
    copy.change = this.change ? structuredClone(this.change) : null;
    return copy;
  }
}

function splitAtSpan(span, t) {
  const [a, b] = span;
  if (t <= a) return { before: null, after: [a, b] };
  if (t >= b) return { before: [a, b], after: null };
  return { before: [a, t], after: [t, b] };
}
