// 模拟电压盒。电压按相广播帧 {id, phase, span, value}，与电流槽位解耦：
// 电流钳换到哪一相，就必须用该相同时标的电压帧配对。

export class VoltageBox {
  constructor(id, zoneId) {
    this.kind = 'voltage';
    this.id = id;
    this.zoneId = zoneId;
    this.#frames = [];
  }

  #frames;

  emit({ frameId, phase, span, value }) {
    const frame = {
      id: frameId,
      deviceId: this.id,
      kind: 'voltage',
      phase,
      span: [...span],
      value,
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
