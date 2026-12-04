import assert from 'node:assert/strict';
import { test } from 'node:test';
import { VerificationService, Anomaly } from '../src/app/service.js';
import { CurrentClampBox } from '../src/devices/current-clamp-box.js';
import { VoltageBox } from '../src/devices/voltage-box.js';

test('事件溯源：从空存储重放后判定、溯源与工单状态完全一致', () => {
  const svc = new VerificationService();
  svc.registerZone('z');
  svc.registerSlot('z', 's', { phase: 'A', sign: 1 });
  const clamp = new CurrentClampBox('cl', 'z');
  const vbox = new VoltageBox('vb', 'z');
  svc.registerDevice(clamp);
  svc.registerDevice(vbox);
  vbox.emit({ frameId: 'v1', phase: 'A', span: [0, 8], value: 3 });
  vbox.emit({ frameId: 'v2', phase: 'C', span: [0, 8], value: 4 });
  for (const f of vbox.drain()) svc.receiveVoltageFrame(f);
  svc.requestWiringChange('s', 'C', -1, [3, 6]);
  svc.receiveReading(clamp.emit({ readingId: 'r', slot: 's', span: [2, 7], value: 2, atTick: 7 }));
  svc.confirmWiring('s', 4);
  svc.requestJob('J', { needs: ['A', 'C'] });
  svc.acknowledgeAllOpen(svc.verify('J').groups);
  svc.issueAcceptance('J');

  const rebuilt = new VerificationService();
  rebuilt.loadStore(svc.store); // 从同一事件存储完整重放

  assert.deepEqual(rebuilt.getVerdict('r'), svc.getVerdict('r'));
  assert.deepEqual(rebuilt.traceMetering({}), svc.traceMetering({}));
  assert.equal(rebuilt.getJob('J').status, 'accepted');
  // 原始读数仍在且不可回退
  assert.equal(rebuilt.getReading('r').id, 'r');
  assert.throws(() => rebuilt.rollback(svc.history().find((e) => e.payload.reading).id, 'x'), /现场事实/);
});

test('电压帧晚于读数到达：补帧后自动重配对，历史段保留取代标记', () => {
  const svc = new VerificationService();
  svc.registerZone('z');
  svc.registerSlot('z', 's', { phase: 'A', sign: 1 });
  const clamp = new CurrentClampBox('cl', 'z');
  svc.registerDevice(clamp);
  // 先收电流，无电压 -> 掉帧不可证明
  svc.receiveReading(clamp.emit({ readingId: 'r', slot: 's', span: [0, 4], value: 2, atTick: 4 }));
  const first = svc.getVerdict('r');
  assert.ok(first.anomalies.some((a) => a.code === Anomaly.DROPPED_FRAME));
  assert.equal(first.coveredTicks, 0);
  // 电压盒后补帧
  svc.receiveVoltageFrame({ id: 'late-v', phase: 'A', span: [0, 4], value: 5 });
  const second = svc.getVerdict('r');
  assert.equal(second.energy, 2 * 5 * 4);
  assert.equal(second.coveredTicks, 4);
  // 溯源同时保留旧段（被取代）与新段（当前有效）
  const rows = svc.traceMetering({ slot: 's' });
  assert.ok(rows.some((r2) => r2.current === false && r2.energy === 0));
  assert.ok(rows.some((r2) => r2.current === true && r2.energy === 40));
});

test('多园区并行：槽位与设备隔离，新区接入不影响既有核验', () => {
  const svc = new VerificationService();
  svc.registerZone('north');
  svc.registerZone('south');
  svc.registerSlot('north', 'n1', { phase: 'A', sign: 1 });
  svc.registerSlot('south', 's1', { phase: 'B', sign: 1 });
  const cN = new CurrentClampBox('cn', 'north');
  const cS = new CurrentClampBox('cs', 'south');
  svc.registerDevice(cN);
  svc.registerDevice(cS);
  svc.receiveVoltageFrame({ id: 'va', phase: 'A', span: [0, 3], value: 2 });
  svc.receiveVoltageFrame({ id: 'vb', phase: 'B', span: [0, 3], value: 4 });
  svc.receiveReading(cN.emit({ readingId: 'nr', slot: 'n1', span: [0, 3], value: 1, atTick: 3 }));
  svc.receiveReading(cS.emit({ readingId: 'sr', slot: 's1', span: [0, 3], value: 1, atTick: 3 }));
  assert.equal(svc.getVerdict('nr').energy, 6); // A: 1*2*3
  assert.equal(svc.getVerdict('sr').energy, 12); // B: 1*4*3
  // 新区新槽继续登记
  svc.registerZone('east');
  svc.registerSlot('east', 'e1', { phase: 'C', sign: 1 });
  assert.throws(() => svc.registerSlot('east', 'e1', { phase: 'C', sign: 1 }), /已登记/);
});
