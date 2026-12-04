// 三相并算组：把同一时间窗内 A/B/C 三相的配对判定放在一起核验。
// 必须区分三类情形：
//   1. 单相掉帧——该相量不完整，整组不具验收资格，但其余相可证明的单相仍可用；
//   2. 倒向——该相能量符号反转，需显式确认后才可验收；
//   3. 一组数据恰好跨接线实效点——只有切分点精确、各段都能配对时才算可拆量。

import { Anomaly, PairStatus, isProvable } from './pairing.js';

export const GroupVerdict = Object.freeze({
  ACCEPTABLE: 'acceptable', // 三相齐全且全部可证明、无未确认异常
  PARTIAL: 'partial', // 部分相可证明，整组不具验收资格
  REJECTED: 'rejected', // 没有任何一相可证明
});

/**
 * @param {string} window 组标识（时间窗，如 [2,8)）
 * @param {Array<{phase, verdict}>} phaseVerdicts 每相（回路目标相）的配对判定
 * @param {Set<string>} acknowledgedAnomalies 已被人工显式确认的异常签名
 */
export function evaluateGroup(window, phaseVerdicts, acknowledgedAnomalies = new Set()) {
  const phases = phaseVerdicts.map(({ phase, verdict }) => {
    const openAnomalies = [];
    const codes = new Set(verdict.anomalies.map((a) => a.code));

    const provable = isProvable(verdict);
    if (!provable) {
      if (verdict.status === PairStatus.UNATTRIBUTABLE) {
        openAnomalies.push(Anomaly.UNATTRIBUTABLE);
      } else if (verdict.status === PairStatus.PROVISIONAL) {
        openAnomalies.push(Anomaly.PROVISIONAL);
      } else if (codes.has(Anomaly.DROPPED_FRAME)) {
        openAnomalies.push(Anomaly.DROPPED_FRAME);
      }
    }
    // 倒向/声明不符即使量可证明，也保持开放直到人工确认
    for (const code of [Anomaly.REVERSED, Anomaly.PHASE_MISMATCH, Anomaly.DIRECTION_MISMATCH]) {
      if (codes.has(code)) openAnomalies.push(code);
    }
    if (verdict.straddled && provable) {
      // 跨实效点本身不是缺陷，但留下可审计标记；未确认时组级保持谨慎
      openAnomalies.push(Anomaly.STRADDLE);
    }

    const unresolved = openAnomalies.filter(
      (code) => !acknowledgedAnomalies.has(signature(window, phase, code)),
    );

    return {
      phase,
      provable,
      energy: verdict.energy,
      magnitude: verdict.magnitude,
      anomalyCodes: [...codes],
      unresolved,
      usable: provable, // 部分可证明的单相仍可用
    };
  });

  const usablePhases = phases.filter((p) => p.usable).map((p) => p.phase);
  const allThreeUsable = phases.length === 3 && phases.every((p) => p.usable);
  const noOpen = phases.every((p) => p.unresolved.length === 0);

  let verdict;
  if (usablePhases.length === 0) verdict = GroupVerdict.REJECTED;
  else if (allThreeUsable && noOpen) verdict = GroupVerdict.ACCEPTABLE;
  else verdict = GroupVerdict.PARTIAL;

  return {
    window,
    verdict,
    phases,
    usablePhases,
    acceptanceQualified: verdict === GroupVerdict.ACCEPTABLE,
    reasons: phases.flatMap((p) =>
      p.unresolved.map((code) => `${p.phase} 相：${code}`),
    ),
  };
}

export function signature(window, phase, code) {
  return `${window}|${phase}|${code}`;
}
