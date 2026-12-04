// 计量溯源：查一段计量由哪个槽、哪个相、哪一时刻的接线证据支持。
// 每个结算段都带配对时的接线片段与证据事件 id，可双向追溯。

/**
 * 按时间窗/相/槽查询已结算的计量段。
 * @param {Array} settled 服务保存的段记录（来自 pairReading.segments 展开）
 * @param {{span?, phase?, slot?}} query
 */
export function trace(settled, query = {}) {
  const { span, phase, slot } = query;
  return settled
    .filter((seg) => {
      if (phase && seg.phase !== phase) return false;
      if (slot && seg.slot !== slot) return false;
      if (span && !(seg.span[0] < span[1] && span[0] < seg.span[1])) return false;
      return true;
    })
    .map((seg) => ({
      slot: seg.slot,
      readingId: seg.readingId,
      phase: seg.phase,
      sign: seg.sign,
      span: seg.span,
      energy: seg.energy,
      magnitude: seg.magnitude,
      voltageFrameIds: seg.frameIds,
      wiring: {
        effectiveFrom: seg.span[0],
        phaseAtCapture: seg.phase,
        signAtCapture: seg.sign,
        evidenceEventIds: seg.evidenceEventIds,
      },
      supersededBy: seg.supersededBy ?? null,
      current: !seg.supersededBy,
    }));
}

/** 把一次配对判定展开为可入库的段记录。 */
export function flattenVerdict(reading, verdict, receiptEventId) {
  return verdict.segments.map((seg) => ({
    slot: reading.slot,
    readingId: reading.id,
    phase: seg.phase,
    sign: seg.sign,
    span: seg.span,
    energy: seg.energy,
    magnitude: seg.magnitude,
    covered: seg.covered,
    gaps: seg.gaps,
    frameIds: seg.frameIds,
    evidenceEventIds: verdict.evidenceEventIds,
    receiptEventId,
  }));
}
