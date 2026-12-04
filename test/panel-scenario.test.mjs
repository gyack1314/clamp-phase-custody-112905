import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadPanel } from '../src/scenario/load-panel.js';
import { closeOut, runPanel } from '../src/scenario/run-panel.js';
import { Anomaly } from '../src/domain/pairing.js';

const inputs = fileURLToPath(new URL('../inputs/', import.meta.url));
const panel = await loadPanel(inputs);

/** 只重放事件序列的前 n 个事件，用于观察中间状态（如换相已请求但未证实）。 */
function replayPrefix(panelData, count) {
  const prefix = { ...panelData, events: panelData.events.slice(0, count) };
  return runPanel(prefix);
}

test('panel 场景：换相请求期间跨区间读数不可归因，证实后才可拆量', () => {
  // 事件序列前三个：request/move/reading(y) —— confirm 尚未到达
  const pending = replayPrefix(panel, 3);
  const pendingY = pending.svc.getVerdict('y');
  assert.equal(pendingY.status, 'unattributable');
  assert.ok(pendingY.anomalies.some((a) => a.code === Anomaly.UNATTRIBUTABLE));
  // 落在可能范围之后的 z 只能临时判定
  assert.equal(pending.svc.getVerdict('z').status, 'provisional');
  // 完全在范围之前的 x 与他槽 w 不受影响
  assert.equal(pending.svc.getVerdict('x').status, 'attributed');
  assert.equal(pending.svc.getVerdict('w').status, 'attributed');

  // 事件前四个：request/move/reading(y)/confirm —— confirm 精确时刻 5 后可拆，
  // 但 A 段 [3,5) 电压只覆盖到 4，仍带掉帧；correct(4) 尚未到达
  const atConfirm = replayPrefix(panel, 4);
  const confirmedY = atConfirm.svc.getVerdict('y');
  assert.equal(confirmedY.straddled, true);
  assert.deepEqual(confirmedY.segments.map((s) => s.span), [[3, 5], [5, 7]]);
  assert.ok(confirmedY.anomalies.some((a) => a.code === Anomaly.DROPPED_FRAME));
});

test('panel 场景：首次核验不具整组验收资格，验收被拒绝', () => {
  const run = runPanel(panel);
  const verifyStages = run.stages.filter((s) => s.summary);
  const first = verifyStages[0];
  assert.equal(first.summary.acceptanceQualified, false);
  assert.match(first.acceptanceError, /不具整组验收资格/);
  // 部分单相仍可证明：x（A 相全程覆盖）与 w（B 相全程覆盖）
  assert.ok(first.summary.provableReadingIds.includes('x'));
  assert.ok(first.summary.provableReadingIds.includes('w'));
});

test('panel 场景：correct 精确时刻 4 后重判，更正影响面正确', () => {
  const run = runPanel(panel);
  const { svc } = run;
  const y = svc.getVerdict('y');
  // A 段 [3,4) 掉 1 tick；C 段 [4,7) 全程覆盖且倒向
  assert.deepEqual(y.segments.map((s) => s.phase), ['A', 'C']);
  assert.equal(y.segments[0].energy, 6); // 2 * 3 * 1
  assert.equal(y.segments[1].energy, -24); // -1 * 2 * 4 * 3
  assert.equal(y.energy, -18);
  // v [4,6) 完整 C 相、倒向：-1 * 2 * 4 * 2 = -16
  assert.equal(svc.getVerdict('v').energy, -16);
  assert.ok(svc.getVerdict('v').anomalies.some((a) => a.code === Anomaly.REVERSED));
  // z [6,8) C：-1 * 2 * 4 * 2 = -16
  assert.equal(svc.getVerdict('z').energy, -16);

  const impactStage = run.stages.find((s) => s.correction?.affected);
  assert.ok(impactStage.impact.affectedReadingIds.includes('y'));
  assert.ok(impactStage.impact.affectedReadingIds.includes('v'));
});

test('panel 场景：rangeControl 两条独立路径复算一致', () => {
  const run = runPanel(panel);
  const { servicePath, kernelPath } = run.independent;
  assert.equal(servicePath.actual.energy, -16);
  assert.deepEqual(servicePath.actual.phases, ['C']);
  assert.equal(kernelPath.energy, -16);
  assert.deepEqual(kernelPath.segments.map((s) => s.phase), ['C']);
  assert.ok(kernelPath.anomalies.some((a) => a.code === Anomaly.REVERSED));
});

test('panel 场景：异常确认后整组通过验收，联动完工可关闭并可溯源', () => {
  const run = runPanel(panel);
  const closed = closeOut(run.svc, panel, run);
  assert.equal(run.svc.getJob('J').status, 'accepted');
  assert.equal(closed.completion.status, 'closed');
  const rows = closed.traceC;
  assert.ok(rows.length >= 2); // v [4,6) 与 y 的 C 段 [4,7)
  for (const row of rows) {
    assert.equal(row.phase, 'C');
    assert.equal(row.sign, -1);
    assert.ok(row.wiring.evidenceEventIds.length >= 1);
    assert.ok(row.voltageFrameIds.length >= 1);
  }
});

test('panel 场景：验收后再补证会撤回验收并暂停联动完工', () => {
  const run = runPanel(panel);
  const { svc } = run;
  closeOut(svc, panel, run);
  assert.equal(svc.getJob('J').status, 'accepted');
  // 更晚到达的第二份证据（仍在初始可能范围内）
  const out = svc.correctWiring('s', 6, '验收后补到的第二份实物证据');
  assert.deepEqual(out.correction.withdrawnAcceptances, ['J']);
  assert.deepEqual(out.correction.suspendedCompletions, ['comp-J']);
  assert.equal(svc.getCompletion('comp-J').status, 'suspended');
  assert.equal(svc.getJob('J').status, 'rework');
  // 原始读数与历史段均保留
  assert.ok(svc.getReading('y'));
  assert.ok(svc.traceMetering({ phase: 'C' }).some((r) => r.current === false));
});
