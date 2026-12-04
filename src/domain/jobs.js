// 工单与联动完工策略（纯函数，状态由服务折叠事件维护）。
// 验收资格只看“可证明且无未决异常”的判定；部分单相可用不等于整组合格。
// 补证到达后，要判明：哪些回路判定被更正、哪些已联动完工项必须暂停。

import { PairStatus } from './pairing.js';

/** 汇总一次核验中所有读数判定，给出工单层结论。 */
export function summarizeVerification(readingVerdicts, groups) {
  const provable = readingVerdicts.filter((v) => v.status === PairStatus.ATTRIBUTED && v.coveredTicks === v.totalTicks);
  const unattributable = readingVerdicts.filter((v) => v.status === PairStatus.UNATTRIBUTABLE);
  const provisional = readingVerdicts.filter((v) => v.status === PairStatus.PROVISIONAL);
  const qualifiedGroups = groups.filter((g) => g.acceptanceQualified);
  const blockedGroups = groups.filter((g) => !g.acceptanceQualified);

  const acceptanceQualified =
    readingVerdicts.length > 0 &&
    unattributable.length === 0 &&
    provisional.length === 0 &&
    blockedGroups.length === 0;

  return {
    acceptanceQualified,
    provableReadingIds: provable.map((v) => v.readingId),
    unattributableReadingIds: unattributable.map((v) => v.readingId),
    provisionalReadingIds: provisional.map((v) => v.readingId),
    qualifiedGroupWindows: qualifiedGroups.map((g) => g.window),
    blockedGroupWindows: blockedGroups.map((g) => g.window),
    blockedReasons: blockedGroups.flatMap((g) => g.reasons.map((r) => `${g.window} ${r}`)),
  };
}

/**
 * 补证前后两次判定对比，得到更正影响面。
 * @param {Map} before 读数 id -> 旧判定
 * @param {Map} after  读数 id -> 新判定
 */
export function diffVerdicts(before, after) {
  const changed = [];
  for (const [id, next] of after) {
    const prev = before.get(id);
    if (!prev || !sameVerdict(prev, next)) {
      changed.push({
        readingId: id,
        before: prev ? compact(prev) : null,
        after: compact(next),
        energyChanged: !prev || prev.energy !== next.energy,
      });
    }
  }
  return {
    changed,
    affectedReadingIds: changed.map((c) => c.readingId),
  };
}

/** 依据受影响读数，找出需要暂停的联动完工项（needs 命中即暂停）。 */
export function impactedCompletions(completions, affectedReadingIds, affectedPhases) {
  return completions
    .filter((c) => c.status === 'closed')
    .map((completion) => {
      const hitNeeds = completion.needs.filter((n) => affectedPhases.has(n));
      return hitNeeds.length ? { completion, hitNeeds } : null;
    })
    .filter(Boolean);
}

/** 只需重做受影响读数对应的测点（不破坏完整性时的最小重做集）。 */
export function requiredReworkPoints(changedReadings) {
  return changedReadings
    .filter((c) => c.energyChanged || c.after.status !== 'attributed')
    .map((c) => c.readingId);
}

function sameVerdict(a, b) {
  return (
    a.status === b.status &&
    a.energy === b.energy &&
    a.coveredTicks === b.coveredTicks &&
    a.totalTicks === b.totalTicks &&
    a.straddled === b.straddled &&
    JSON.stringify(a.anomalies.map((x) => `${x.code}@${x.detail ?? ''}`)) ===
      JSON.stringify(b.anomalies.map((x) => `${x.code}@${x.detail ?? ''}`)) &&
    JSON.stringify(a.segments.map((s) => [s.span, s.phase, s.sign, s.energy])) ===
      JSON.stringify(b.segments.map((s) => [s.span, s.phase, s.sign, s.energy]))
  );
}

function compact(v) {
  return {
    status: v.status,
    energy: v.energy,
    coveredTicks: v.coveredTicks,
    totalTicks: v.totalTicks,
    anomalies: v.anomalies.map((a) => a.code),
  };
}
