// 设备与园区注册表。新区、新设备（未来可出现新种类仪表）在此登记即可接入，
// 领域核只依赖统一的读数/电压帧形状，不依赖具体设备实现。

export class DeviceRegistry {
  #zones = new Map();
  #devices = new Map();

  registerZone(zoneId, label = zoneId) {
    if (this.#zones.has(zoneId)) throw new Error(`园区 ${zoneId} 已登记`);
    this.#zones.set(zoneId, { zoneId, label, slots: new Set(), devices: new Set() });
    return this;
  }

  registerSlot(zoneId, slotId, baseline) {
    const zone = this.#requireZone(zoneId);
    if (zone.slots.has(slotId)) throw new Error(`槽位 ${slotId} 已在园区 ${zoneId} 登记`);
    zone.slots.add(slotId);
    return { zoneId, slotId, baseline: { ...baseline } };
  }

  registerDevice(device) {
    if (!device?.id || !device?.kind) throw new Error('设备必须带 id 与 kind');
    if (this.#devices.has(device.id)) throw new Error(`设备 ${device.id} 已登记`);
    this.#requireZone(device.zoneId).devices.add(device.id);
    this.#devices.set(device.id, device);
    return this;
  }

  getDevice(id) {
    return this.#devices.get(id) ?? null;
  }

  listDevices(zoneId) {
    if (!zoneId) return [...this.#devices.values()];
    return [...this.#zones.get(zoneId)?.devices ?? []].map((id) => this.#devices.get(id));
  }

  hasZone(zoneId) {
    return this.#zones.has(zoneId);
  }

  #requireZone(zoneId) {
    const zone = this.#zones.get(zoneId);
    if (!zone) throw new Error(`园区 ${zoneId} 未登记`);
    return zone;
  }
}
