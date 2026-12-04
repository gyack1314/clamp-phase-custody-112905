// 半开整数 tick 区间 [lo, hi) 的全部区间运算。
// 领域约定：区间起点等于切换时刻时，该起点归入新接线配置（[t, b) 用新配置）。

export const length = (span) => span[1] - span[0];

export const intersects = (a, b) => a[0] < b[1] && b[0] < a[1];

export const intersection = (a, b) => {
  const lo = Math.max(a[0], b[0]);
  const hi = Math.min(a[1], b[1]);
  return lo < hi ? [lo, hi] : null;
};

export const containsTick = (span, t) => span[0] <= t && t < span[1];

/** 在精确时刻 t 处切开半开区间；t 等于起点时整段归入 after（新配置侧）。 */
export function splitAt(span, t) {
  const [a, b] = span;
  if (t <= a) return { before: null, after: [a, b] };
  if (t >= b) return { before: [a, b], after: null };
  return { before: [a, t], after: [t, b] };
}

/** 合并相交或相邻的区间，按起点排序。 */
export function mergeSpans(spans) {
  const sorted = [...spans].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [];
  for (const span of sorted) {
    const last = merged[merged.length - 1];
    if (last && span[0] <= last[1]) {
      last[1] = Math.max(last[1], span[1]);
    } else {
      merged.push([span[0], span[1]]);
    }
  }
  return merged;
}

/** 目标区间未被 frames 覆盖的缺口（半开子区间列表）。 */
export function coverGaps(target, frames) {
  const covered = mergeSpans(
    frames.map((f) => f.span).filter((span) => intersects(span, target)),
  );
  const gaps = [];
  let cursor = target[0];
  for (const [lo, hi] of covered) {
    if (lo > cursor) gaps.push([cursor, lo]);
    cursor = Math.max(cursor, hi);
    if (cursor >= target[1]) break;
  }
  if (cursor < target[1]) gaps.push([cursor, target[1]]);
  return gaps;
}

/**
 * 在 target 上按电压帧逐段结算能量：Σ sign · I · V · 覆盖 tick 数。
 * 返回 { energy, magnitude, covered, gaps }，掉帧 tick 不计能量但如实报告。
 */
export function integrate(target, sign, current, voltageFrames) {
  let energy = 0;
  let magnitude = 0;
  let covered = 0;
  for (const frame of voltageFrames) {
    const part = intersection(target, frame.span);
    if (!part) continue;
    const ticks = length(part);
    covered += ticks;
    energy += sign * current * frame.value * ticks;
    magnitude += current * frame.value * ticks;
  }
  return {
    energy,
    magnitude,
    covered,
    gaps: coverGaps(target, voltageFrames),
  };
}
