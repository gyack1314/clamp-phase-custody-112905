// 配对核：依据“当前连接事实 + 采集时标”判定一条电流读数能与哪些相电压配对。
// 钳盒自报的槽位/序号/相位/方向只是声明；相位与方向一律以接线事实簿为准，
// 声明与事实冲突时如实记异常，绝不拿错误相的电压凑出“外观正常”的功率。

import { integrate, intersection, length } from './ticks.js';
import { WiringStatus } from './wiring.js';

export const Anomaly = Object.freeze({
  PHASE_MISMATCH: 'phase-mismatch', // 钳盒自报相位与权威事实不符
  DIRECTION_MISMATCH: 'direction-mismatch', // 钳盒自报方向与权威事实不符
  REVERSED: 'reversed', // 权威接线本身为反向（倒向）
  DROPPED_FRAME: 'dropped-frame', // 该相电压掉帧，部分 tick 无电压可配
  UNATTRIBUTABLE: 'unattributable', // 区间跨过未证实换相，不能归给任一回路
  PROVISIONAL: 'provisional', // 可临时展示，但不得作为验收依据
  STRADDLE: 'straddle', // 读数恰好跨过接线实效点
});

export const PairStatus = Object.freeze({
  ATTRIBUTED: 'attributed',
  PROVISIONAL: 'provisional',
  UNATTRIBUTABLE: 'unattributable',
});

/**
 * @param {object} reading 电流读数 {id, slot, serial, span, value, claimedPhase?, claimedSign?}
 * @param {SlotWiring} slotWiring 该槽接线事实簿
 * @param {Array} voltageFrames 电压盒帧 [{id, phase, span, value}]
 */
export function pairReading(reading, slotWiring, voltageFrames) {
  const facts = slotWiring.query(reading.span);
  const anomalies = [];

  if (facts.status === WiringStatus.PENDING && facts.parts.length === 0) {
    // 读数与未证实换相范围相交（或落在其后）：现场总表仍在累计，
    // 合成区间不能直接归给新回路，读数仅原样留存。
    return {
      readingId: reading.id,
      status: facts.provisional ? PairStatus.PROVISIONAL : PairStatus.UNATTRIBUTABLE,
      straddled: true,
      segments: [],
      energy: 0,
      magnitude: 0,
      coveredTicks: 0,
      totalTicks: length(reading.span),
      anomalies: [
        {
          code: facts.provisional ? Anomaly.PROVISIONAL : Anomaly.UNATTRIBUTABLE,
          detail: facts.reason,
        },
      ],
      evidenceEventIds: [],
    };
  }

  const segments = [];
  const evidenceEventIds = new Set();
  let energy = 0;
  let magnitude = 0;
  let coveredTicks = 0;
  let droppedTicks = 0;

  for (const part of facts.parts) {
    // 设备声明与事实簿逐段核对（声明不参与配对，只做异常报告）。
    if (reading.claimedPhase && reading.claimedPhase !== part.phase) {
      anomalies.push({
        code: Anomaly.PHASE_MISMATCH,
        detail: `槽 ${reading.slot} 自报 ${reading.claimedPhase}，事实为 ${part.phase}（${part.span[0]}..${part.span[1]}）`,
      });
    }
    if (reading.claimedSign != null && reading.claimedSign !== part.sign) {
      anomalies.push({
        code: Anomaly.DIRECTION_MISMATCH,
        detail: `槽 ${reading.slot} 自报方向 ${reading.claimedSign}，事实为 ${part.sign}（${part.span[0]}..${part.span[1]}）`,
      });
    }
    if (part.sign === -1) {
      anomalies.push({
        code: Anomaly.REVERSED,
        detail: `槽 ${reading.slot} 在 ${part.span[0]}..${part.span[1]} 为倒向接线`,
      });
    }

    const phaseFrames = voltageFrames.filter(
      (f) => f.phase === part.phase && intersection(f.span, part.span),
    );
    const result = integrate(part.span, part.sign, reading.value, phaseFrames);
    if (result.gaps.length) {
      droppedTicks += result.gaps.reduce((sum, g) => sum + length(g), 0);
      anomalies.push({
        code: Anomaly.DROPPED_FRAME,
        detail: `${part.phase} 相电压缺口 ${result.gaps.map((g) => `[${g[0]},${g[1]})`).join(',')}`,
        gaps: result.gaps,
      });
    }
    energy += result.energy;
    magnitude += result.magnitude;
    coveredTicks += result.covered;
    segments.push({
      span: part.span,
      phase: part.phase,
      sign: part.sign,
      frameIds: phaseFrames
        .filter((f) => intersection(f.span, part.span))
        .map((f) => f.id),
      ...result,
    });
    if (slotWiring.change) {
      for (const id of slotWiring.change.evidenceEventIds) evidenceEventIds.add(id);
    }
  }

  const straddled = facts.status === WiringStatus.RESOLVED && segments.length > 1;
  if (straddled) {
    anomalies.push({
      code: Anomaly.STRADDLE,
      detail: `读数 ${reading.id} 跨过精确实效点 tick=${slotWiring.change.atTick}，已按事实拆为 ${segments.length} 段`,
      atTick: slotWiring.change.atTick,
    });
  }

  const provisional = facts.status === WiringStatus.PENDING;
  if (provisional) {
    anomalies.push({ code: Anomaly.PROVISIONAL, detail: facts.reason });
  }

  return {
    readingId: reading.id,
    status: provisional ? PairStatus.PROVISIONAL : PairStatus.ATTRIBUTED,
    straddled,
    segments,
    energy,
    magnitude,
    coveredTicks,
    droppedTicks,
    totalTicks: length(reading.span),
    anomalies,
    evidenceEventIds: [...evidenceEventIds],
  };
}

/**
 * 单条读数可否作为可证明的单相计量使用：
 * 必须已归因、电压全程覆盖。倒向/声明不符只影响验收资格，不抹掉可证明的量。
 */
export function isProvable(verdict) {
  return (
    verdict.status === PairStatus.ATTRIBUTED &&
    verdict.coveredTicks === verdict.totalTicks &&
    verdict.totalTicks > 0
  );
}
