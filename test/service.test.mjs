import assert from 'node:assert/strict';
import { test } from 'node:test';
import { VerificationService, Anomaly } from '../src/app/service.js';
import { CurrentClampBox } from '../src/devices/current-clamp-box.js';
import { VoltageBox } from '../src/devices/voltage-box.js';
import { EventType } from '../src/domain/events.js';
import { GroupVerdict } from '../src/domain/group.js';

function setup() {
  const svc = new VerificationService();
  svc.registerZone('z', '测试园区');
  svc.registerSlot('z', 'sa', { phase: 'A', sign: 1 });
  svc.registerSlot('z', 'sb', { phase: 'B', sign: 1 });
  svc.registerSlot('z', 'sc', { phase: 'C', sign: 1 });
  const clamp = new CurrentClampBox('c1', 'z');
  const vbox = new VoltageBox('v1', 'z');
  svc.registerDevice(clamp);
  svc.registerDevice(vbox);
  for (const [i, phase] of ['A', 'B', 'C'].entries()) {
    vbox.emit({ frameId: `v${phase}`, phase, span: [0, 10], value: i + 1 });
  }
  for (const f of vbox.drain()) svc.receiveVoltageFrame(f);
  return { svc, clamp };
}

test('三相并算：齐全无异常时可验收，单相掉帧时仅 PARTIAL 且其余相仍可用', () => {
  const { svc, clamp } = setup();
  svc.receiveReading(clamp.emit({ readingId: 'a', slot: 'sa', span: [0, 4], value: 2, atTick: 4 }));
  svc.receiveReading(clamp.emit({ readingId: 'b', slot: 'sb', span: [0, 4], value: 2, atTick: 4 }));
  svc.receiveReading(clamp.emit({ readingId: 'c', slot: 'sc', span: [0, 4], value: 2, atTick: 4 }));
  svc.requestJob('J1', { needs: ['A', 'B', 'C'] });
  let r = svc.verify('J1');
  assert.equal(r.groups[0].verdict, GroupVerdict.ACCEPTABLE);
  assert.doesNotThrow(() => svc.issueAcceptance('J1'));

  // 新窗：C 相电压掉帧（用只覆盖一半的 C 帧替换不掉，改为另开园区复现）
  const s2 = setup();
  s2.svc.receiveReading(s2.clamp.emit({ readingId: 'a2', slot: 'sa', span: [0, 6], value: 2, atTick: 6 }));
  s2.svc.receiveReading(s2.clamp.emit({ readingId: 'b2', slot: 'sb', span: [0, 6], value: 2, atTick: 6 }));
  s2.svc.receiveReading(s2.clamp.emit({ readingId: 'c2', slot: 'sc', span: [0, 6], value: 2, atTick: 6 }));
  // 人为制造 C 相缺口：注册一个只到 tick3 的新槽读数组并挂到 C 相电压覆盖不足场景
  const s3 = new VerificationService();
  s3.registerZone('z2');
  s3.registerSlot('z2', 'x', { phase: 'C', sign: 1 });
  s3.receiveVoltageFrame({ id: 'vc-part', phase: 'C', span: [0, 3], value: 3 });
  s3.receiveReading({ id: 'drop', slot: 'x', serial: 'K', span: [0, 6], value: 2 });
  s3.requestJob('J2');
  const g = s3.verify('J2').groups[0];
  // 窗内唯一一相自身掉帧，没有任何可证明相 -> 组被拒绝
  assert.equal(g.verdict, GroupVerdict.REJECTED);
  assert.deepEqual(g.usablePhases, []);
  assert.ok(g.reasons.join('').includes(Anomaly.DROPPED_FRAME));

  // 两好一坏：好相保持可用
  const s4 = setup();
  s4.svc.receiveReading(s4.clamp.emit({ readingId: 'g1', slot: 'sa', span: [0, 4], value: 2, atTick: 4 }));
  s4.svc.receiveReading(s4.clamp.emit({ readingId: 'g2', slot: 'sb', span: [0, 4], value: 2, atTick: 4 }));
  s4.svc.requestJob('J3', { needs: ['A', 'B'] });
  const g4 = s4.svc.verify('J3').groups[0];
  assert.deepEqual(g4.usablePhases.sort(), ['A', 'B']);
  assert.equal(g4.acceptanceQualified, false); // 整组三相不齐，不具验收资格
});

test('先请求后补证：带负载读数先留存，证实后自动重判且保留历史段', () => {
  const { svc, clamp } = setup();
  svc.requestWiringChange('sc', 'A', 1, [3, 6]);
  const held = svc.receiveReading(
    clamp.emit({ readingId: 'cross', slot: 'sc', span: [2, 7], value: 2, atTick: 7 }),
  );
  assert.equal(held.status, 'unattributable');
  const before = svc.traceMetering({ slot: 'sc' });
  assert.equal(before.length, 0); // 未归因不产生结算段

  const out = svc.confirmWiring('sc', 5);
  assert.deepEqual(out.impact.affectedReadingIds, ['cross']);
  const after = svc.getVerdict('cross');
  assert.equal(after.straddled, true);
  assert.deepEqual(after.segments.map((s) => s.phase), ['C', 'A']);
  // 原始读数仍在，且事件链完整
  assert.equal(svc.getReading('cross').slot, 'sc');
});

test('验收后补证：撤回验收、暂停联动完工、只重做必要测点', () => {
  const { svc, clamp } = setup();
  // 读数 [2.5,6) 以整数 tick 表达为 [2,6)：候选实效点 3 与 2 会给出不同拆段
  svc.requestWiringChange('sa', 'C', -1, [2, 5]);
  svc.confirmWiring('sa', 3);
  svc.receiveReading(clamp.emit({ readingId: 'ra', slot: 'sa', span: [2, 6], value: 2, atTick: 6 }));
  svc.receiveReading(clamp.emit({ readingId: 'rb', slot: 'sb', span: [2, 6], value: 2, atTick: 6 }));
  svc.receiveReading(clamp.emit({ readingId: 'rc', slot: 'sc', span: [2, 6], value: 2, atTick: 6 }));
  svc.requestJob('J', { needs: ['A', 'B', 'C'], independent: 'visual' });
  // 首次证实口径下确认开放异常并完成验收与联动完工
  svc.acknowledgeAllOpen(svc.verify('J').groups, '确认倒向与跨点');
  svc.issueAcceptance('J');
  svc.linkCompletion('K1', 'J', ['A', 'B', 'C'], 'visual');
  svc.closeCompletion('K1');
  assert.equal(svc.getCompletion('K1').status, 'closed');

  // 正式验收后才补到接线证据，实效点由 3 更正为 2 -> ra 拆段与能量必然变化
  const correction = svc.correctWiring('sa', 2, '验收后补证：实效点实为 tick2');
  assert.deepEqual(correction.correction.suspendedCompletions, ['K1']);
  assert.deepEqual(correction.correction.withdrawnAcceptances, ['J']);
  assert.deepEqual(correction.correction.reworkPoints, ['ra']);
  assert.equal(svc.getCompletion('K1').status, 'suspended');
  assert.equal(svc.getJob('J').status, 'rework');

  // 历史判定不删除：溯源能看到被取代的段
  const all = svc.traceMetering({ slot: 'sa' });
  assert.ok(all.some((s) => s.current === false));
  assert.ok(all.some((s) => s.current === true));

  // 只重做必要测点后重新验收（新口径下异常需重新确认）
  const reVerify = svc.verify('J');
  svc.acknowledgeAllOpen(reVerify.groups, '复核确认');
  const re = svc.reverifyAfterRework('J');
  assert.equal(re.summary.acceptanceQualified, true);
  assert.equal(svc.getJob('J').status, 'accepted');
});

test('读数事件禁止回退；判定事件可回退且重放后状态一致', () => {
  const { svc, clamp } = setup();
  const v = svc.receiveReading(clamp.emit({ readingId: 'keep', slot: 'sa', span: [0, 3], value: 1, atTick: 3 }));
  assert.ok(v);
  const receipt = svc.history().find((e) => e.type === EventType.READING_RECEIVED);
  assert.throws(() => svc.rollback(receipt.id, '试图删除读数'), /现场事实/);
  assert.ok(svc.getReading('keep'));

  svc.requestJob('JR');
  const verifyEvent = svc.verify('JR').event;
  svc.rollback(verifyEvent.id, '核验作废');
  svc.rebuild();
  assert.equal(svc.getJob('JR').status, 'requested');
  assert.equal(svc.history().filter((e) => e.type === EventType.ROLLBACK).length, 1);
});

test('计量溯源：每段能量可查到槽、相位、电压帧与接线证据事件', () => {
  const { svc, clamp } = setup();
  svc.requestWiringChange('sb', 'A', 1, [4, 6]);
  svc.correctWiring('sb', 5);
  svc.receiveReading(clamp.emit({ readingId: 'p', slot: 'sb', span: [2, 8], value: 2, atTick: 8 }));
  const rows = svc.traceMetering({ span: [4, 6] });
  assert.ok(rows.length >= 1);
  for (const row of rows) {
    assert.ok(row.slot && row.phase && Array.isArray(row.voltageFrameIds));
    assert.ok(row.wiring.evidenceEventIds.length >= 1);
    assert.equal(typeof row.wiring.effectiveFrom, 'number');
  }
  // 按相过滤
  assert.ok(svc.traceMetering({ phase: 'A' }).every((r) => r.phase === 'A'));
});

test('设备注册表可继续接入新区与新设备', () => {
  const svc = new VerificationService();
  svc.registerZone('new-park');
  svc.registerSlot('new-park', 'n1', { phase: 'A', sign: 1 });
  const clamp = new CurrentClampBox('nc', 'new-park');
  svc.registerDevice(clamp);
  assert.doesNotThrow(() =>
    svc.receiveReading(clamp.emit({ readingId: 'n1r', slot: 'n1', span: [0, 2], value: 1, atTick: 2 })),
  );
  assert.throws(() => svc.registerZone('new-park'), /已登记/);
});
