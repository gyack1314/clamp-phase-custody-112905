// rangeControl 独立复核：不引用主服务的任何判定，另起一套最小事实，
// 直接用同一套领域核（ticks 积分 + wiring + pairing）复算指定电流/电压配对，
// 用于独立验证换相后的重判结果是否成立。

import { pairReading } from '../domain/pairing.js';
import { SlotWiring } from '../domain/wiring.js';
import { VerificationService } from '../app/service.js';

/**
 * @param {object} rangeControl {voltage:{phase,span,value}, current:{slot,span,value}}
 * @param {object} panel 原始面板（提供 base/change 与证据时刻）
 * @param {object} resolved {atTick, kind} 已证实的精确切换时刻
 */
export function independentCheck(rangeControl, panel, resolved) {
  const probe = new VerificationService();
  probe.registerZone('range-control', '独立复核园区');
  const baseline = panel.base[rangeControl.current.slot];
  probe.registerSlot('range-control', rangeControl.current.slot, baseline);
  probe.requestWiringChange(
    rangeControl.current.slot,
    panel.change.phase,
    panel.change.sign,
    panel.change.when,
  );
  probe.resolveWiringChange(
    rangeControl.current.slot,
    resolved.atTick,
    resolved.kind,
  );
  const frame = rangeControl.voltage;
  probe.receiveVoltageFrame({
    id: 'rc-voltage',
    phase: frame.phase,
    span: frame.span,
    value: frame.value,
  });
  const reading = {
    id: 'rc-current',
    slot: rangeControl.current.slot,
    serial: 'RC-PROBE',
    span: rangeControl.current.span,
    value: rangeControl.current.value,
  };
  const verdict = probe.receiveReading(reading);
  return {
    expectedEnergy:
      panel.change.sign * rangeControl.current.value * frame.value *
      (frame.span[1] - frame.span[0]),
    actual: {
      energy: verdict.energy,
      magnitude: verdict.magnitude,
      coveredTicks: verdict.coveredTicks,
      phases: verdict.segments.map((s) => s.phase),
    },
    verdict,
  };
}

/** 不经过服务，直接用纯领域核复核（双实现路径互证）。 */
export function bareKernelCheck(rangeControl, panel, atTick) {
  const slot = rangeControl.current.slot;
  const wiring = new SlotWiring(slot, panel.base[slot])
    .requestChange(panel.change.phase, panel.change.sign, panel.change.when, 'rc-req')
    .resolveChange(atTick, 'rc-resolve', 'confirm');
  const verdict = pairReading(
    {
      id: 'rc-bare',
      slot,
      serial: 'RC-BARE',
      span: rangeControl.current.span,
      value: rangeControl.current.value,
    },
    wiring,
    [{ id: 'rc-v', ...rangeControl.voltage }],
  );
  return verdict;
}
