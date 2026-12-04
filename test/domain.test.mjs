import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  coverGaps,
  intersects,
  intersection,
  length,
  mergeSpans,
  splitAt,
} from '../src/domain/ticks.js';
import { SlotWiring, WiringStatus } from '../src/domain/wiring.js';
import { Anomaly, PairStatus, isProvable, pairReading } from '../src/domain/pairing.js';

test('半开区间：起点等于切换时刻时整段归新配置侧', () => {
  assert.deepEqual(splitAt([4, 8], 4), { before: null, after: [4, 8] });
  assert.deepEqual(splitAt([4, 8], 8), { before: [4, 8], after: null });
  assert.deepEqual(splitAt([2, 8], 5), { before: [2, 5], after: [5, 8] });
  assert.equal(length([3, 7]), 4);
  assert.equal(intersects([2, 4], [4, 6]), false); // 半开：4 不相交
  assert.deepEqual(intersection([2, 6], [4, 8]), [4, 6]);
});

test('电压帧覆盖缺口与相邻帧合并', () => {
  assert.deepEqual(mergeSpans([[2, 4], [4, 6], [7, 9]]), [[2, 6], [7, 9]]);
  assert.deepEqual(coverGaps([2, 8], [{ span: [2, 4] }, { span: [6, 7] }]), [[4, 6], [7, 8]]);
  assert.deepEqual(coverGaps([2, 8], [{ span: [2, 8] }]), []);
});

test('接线时间线：请求期间相交读数不可单相解释', () => {
  const w = new SlotWiring('s', { phase: 'A', sign: 1 });
  const pending = w.requestChange('C', -1, [4, 6], 'e1');
  assert.equal(pending.query([3, 7]).status, WiringStatus.PENDING);
  assert.deepEqual(pending.query([2, 4]).parts, [
    { span: [2, 4], phase: 'A', sign: 1 },
  ]);
  // 完全位于可能范围之后：仅临时，不可采信
  const after = pending.query([6, 8]);
  assert.equal(after.status, WiringStatus.PENDING);
  assert.equal(after.provisional.phase, 'C');
});

test('接线时间线：精确时刻证实后才可拆量，且起点归新配置', () => {
  const w = new SlotWiring('s', { phase: 'A', sign: 1 })
    .requestChange('C', -1, [4, 6], 'e1')
    .resolveChange(5, 'e2', 'confirm');
  const q = w.query([3, 7]);
  assert.equal(q.status, WiringStatus.RESOLVED);
  assert.deepEqual(q.parts.map((p) => p.span), [[3, 5], [5, 7]]);
  assert.deepEqual(q.parts.map((p) => p.phase), ['A', 'C']);
  // 区间起点恰好等于切换时刻 -> 整段新配置
  assert.deepEqual(w.query([5, 7]).parts.map((p) => p.phase), ['C']);
});

test('精确时刻必须落在请求声明的可能范围内', () => {
  const w = new SlotWiring('s', { phase: 'A', sign: 1 }).requestChange('C', -1, [4, 6], 'e1');
  assert.throws(() => w.resolveChange(7, 'e2', 'confirm'), /初始可能范围/);
});

const V = [
  { id: 'va', phase: 'A', span: [2, 4], value: 3 },
  { id: 'vc1', phase: 'C', span: [4, 6], value: 4 },
  { id: 'vc2', phase: 'C', span: [6, 8], value: 4 },
  { id: 'vb', phase: 'B', span: [2, 8], value: 2 },
];

test('配对核：同电流配错相电压不会发生——相位以事实簿为准', () => {
  const w = new SlotWiring('s', { phase: 'A', sign: 1 });
  // 钳盒自报 C 相，但槽位事实是 A 相：只记异常，仍按 A 相电压配对
  const verdict = pairReading(
    { id: 'r1', slot: 's', serial: 'K1', span: [2, 4], value: 2, claimedPhase: 'C', claimedSign: 1 },
    w,
    V,
  );
  assert.equal(verdict.status, PairStatus.ATTRIBUTED);
  assert.equal(verdict.energy, 2 * 3 * 2); // 12，而非 C 相电压算出的外观值
  assert.ok(verdict.anomalies.some((a) => a.code === Anomaly.PHASE_MISMATCH));
});

test('配对核：未证实换相期间读数只留存不归因', () => {
  const w = new SlotWiring('s', { phase: 'A', sign: 1 }).requestChange('C', -1, [4, 6], 'e1');
  const verdict = pairReading(
    { id: 'r2', slot: 's', serial: 'K1', span: [3, 7], value: 2 },
    w,
    V,
  );
  assert.equal(verdict.status, PairStatus.UNATTRIBUTABLE);
  assert.equal(verdict.energy, 0);
  assert.ok(verdict.anomalies.some((a) => a.code === Anomaly.UNATTRIBUTABLE));
});

test('配对核：证实后跨实效点读数按事实拆量', () => {
  const w = new SlotWiring('s', { phase: 'A', sign: 1 })
    .requestChange('C', -1, [4, 6], 'e1')
    .resolveChange(4, 'e2', 'correct');
  const verdict = pairReading(
    { id: 'r3', slot: 's', serial: 'K1', span: [3, 7], value: 2 },
    w,
    V,
  );
  assert.equal(verdict.status, PairStatus.ATTRIBUTED);
  assert.equal(verdict.straddled, true);
  assert.deepEqual(verdict.segments.map((s) => s.phase), ['A', 'C']);
  // A 段 [3,4): 2*3*1=6；C 段 [4,7): sign=-1 * 2*4*3 = -24
  assert.equal(verdict.energy, 6 - 24);
  assert.ok(verdict.anomalies.some((a) => a.code === Anomaly.STRADDLE));
  assert.ok(verdict.anomalies.some((a) => a.code === Anomaly.REVERSED));
  assert.ok(isProvable(verdict)); // 量可证明（倒向只影响验收资格）
});

test('配对核：单相掉帧如实报缺口且不可证明', () => {
  const w = new SlotWiring('s', { phase: 'A', sign: 1 });
  const verdict = pairReading(
    { id: 'r4', slot: 's', serial: 'K1', span: [2, 8], value: 2 },
    w,
    V,
  );
  assert.ok(verdict.anomalies.some((a) => a.code === Anomaly.DROPPED_FRAME));
  assert.equal(verdict.coveredTicks, 2);
  assert.equal(verdict.droppedTicks, 4);
  assert.equal(isProvable(verdict), false);
});

test('配对核：自报方向与事实冲突记方向异常', () => {
  const w = new SlotWiring('s', { phase: 'B', sign: -1 });
  const verdict = pairReading(
    { id: 'r5', slot: 's', serial: 'K1', span: [2, 4], value: 1, claimedSign: 1 },
    w,
    V,
  );
  const codes = verdict.anomalies.map((a) => a.code);
  assert.ok(codes.includes(Anomaly.DIRECTION_MISMATCH));
  assert.ok(codes.includes(Anomaly.REVERSED));
  assert.equal(verdict.energy, -1 * 1 * 2 * 2); // 权威 sign=-1
});
