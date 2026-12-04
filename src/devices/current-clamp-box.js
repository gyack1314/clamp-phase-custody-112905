// 模拟电流钳盒。现场事实分四项独立报告：槽位 slot（机柜固定）、
// 钳身序号 serial（钳子可换相移动）、钳盒自报相位 claimedPhase、自报方向 claimedSign。
// 自报相位/方向可能与实际接线不符——配对核以接线事实簿为准，自报值仅用于异常核对。

let serialCounter = 0;

export class CurrentClampBox {
  constructor(id, zoneId, { serial } = {}) {
    this.kind = 'current-clamp';
    this.id = id;
    this.zoneId = zoneId;
    this.serial = serial ?? `CLAMP-${String(++serialCounter).padStart(4, '0')}`;
    this.#frames = [];
  }

  #frames;

  /**
   * 产生一条电流读数。claimedPhase/claimedSign 是钳子当前的自报，
   * 允许缺失（老式钳盒只报槽位与序号），也允许故意报错以模拟现场换错相。
   */
  emit({ readingId, slot, span, value, claimedPhase = null, claimedSign = null, atTick }) {
    const frame = {
      id: readingId,
      deviceId: this.id,
      kind: 'current',
      slot,
      serial: this.serial,
      span: [...span],
      value,
      claimedPhase,
      claimedSign,
      atTick,
    };
    this.#frames.push(frame);
    return structuredClone(frame);
  }

  drain() {
    const out = this.#frames.map((f) => structuredClone(f));
    this.#frames.length = 0;
    return out;
  }
}
