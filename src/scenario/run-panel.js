// panel 场景端到端演练：按 events 序列驱动服务，逐阶段留存报告。
// 覆盖：先请求后补证、带负载读数留存、跨实效点拆量、首次核验不具整组资格、
// 更正后重判、独立复核、异常确认、验收、联动完工与计量溯源。

import { CurrentClampBox } from '../devices/current-clamp-box.js';
import { VoltageBox } from '../devices/voltage-box.js';
import { VerificationService } from '../app/service.js';
import { bareKernelCheck, independentCheck } from './range-control.js';

export function buildService(panel, zoneId = 'park-1') {
  const svc = new VerificationService();
  svc.registerZone(zoneId, '园区配电检修');
  // 目标相位是回路归属相（槽的原相），换相只改变实际段相位；
  // 这样需求 A 相仍归集到槽 s，实际 C 段通过配对异常（倒向/跨点）呈现。
  for (const [slotId, baseline] of Object.entries(panel.base)) {
    svc.registerSlot(zoneId, slotId, baseline, baseline.phase);
  }
  const clamp = new CurrentClampBox('clamp-1', zoneId);
  const vbox = new VoltageBox('vbox-1', zoneId);
  svc.registerDevice(clamp);
  svc.registerDevice(vbox);
  return { svc, clamp, vbox };
}

export function runPanel(panel, { zoneId = 'park-1' } = {}) {
  const { svc, clamp, vbox } = buildService(panel, zoneId);
  const stages = [];
  const snapshot = (title) =>
    stages.push({
      title,
      verdicts: panel.current.map((r) => svc.getVerdict(r.id)).filter(Boolean),
    });

  // 电压帧先行（电压盒持续广播）
  for (const [i, v] of panel.voltages.entries()) {
    vbox.emit({ frameId: `V${i}`, phase: v.phase, span: v.span, value: v.value });
  }
  for (const frame of vbox.drain()) svc.receiveVoltageFrame(frame);

  const jobs = new Map();
  for (const linked of panel.linked ?? []) {
    svc.requestJob(linked.job, { needs: linked.needs, independent: linked.independent });
    jobs.set(linked.job, linked);
  }

  // 除事件序列点名的读数外，其余读数视为设备缓存中的现场读数先入库
  const namedReadings = new Set(
    panel.events.filter((e) => e[0] === 'reading').map((e) => e[1]),
  );
  for (const row of panel.current) {
    if (namedReadings.has(row.id)) continue;
    const frame = clamp.emit({
      readingId: row.id, slot: row.slot, span: row.span, value: row.value, atTick: row.span[1],
    });
    svc.receiveReading(frame);
  }

  let resolved = null;
  for (const event of panel.events) {
    const [kind, ...args] = event;
    if (kind === 'request') {
      const jobId = args[0];
      stages.push({ title: `换相请求前工单 ${jobId} 已建立`, jobs: [svc.getJob(jobId)] });
    } else if (kind === 'move') {
      // 现场移动钳子：先发换相请求，实物尚未确认
      svc.requestWiringChange(panel.change.slot, panel.change.phase, panel.change.sign, panel.change.when);
      snapshot('换相请求已登记（可能范围未证实）');
    } else if (kind === 'reading') {
      const row = panel.current.find((r) => r.id === args[0]);
      const frame = clamp.emit({
        readingId: row.id, slot: row.slot, span: row.span, value: row.value, atTick: row.span[1],
      });
      svc.receiveReading(frame); // 带负载读数原样保留，绑定当时适用接线
      snapshot(`带负载读数 ${row.id} 入库（换相尚未证实）`);
    } else if (kind === 'confirm' || kind === 'correct') {
      const [slotId, atTick] = args;
      const out = kind === 'confirm'
        ? (() => { const r = svc.confirmWiring(slotId, atTick); return { ...r, kind }; })()
        : (() => { const r = svc.correctWiring(slotId, atTick); return { ...r, kind }; })();
      resolved = { atTick, kind };
      snapshot(`${kind === 'confirm' ? '实物确认' : '事后更正'}：精确时刻 tick=${atTick}`);
      stages[stages.length - 1].correction = out.correction;
      stages[stages.length - 1].impact = out.impact;
    } else if (kind === 'verify') {
      const jobId = args[0];
      const result = svc.verify(jobId);
      let acceptanceError = null;
      try {
        svc.issueAcceptance(jobId);
      } catch (error) {
        acceptanceError = error.code === 'NOT_ACCEPTABLE' ? error.message : null;
        if (!acceptanceError) throw error;
      }
      stages.push({
        title: `核验 ${jobId}`,
        summary: result.summary,
        groups: result.groups,
        acceptanceError,
        job: svc.getJob(jobId),
      });
    }
  }

  // 独立复核（rangeControl 走两条独立实现路径）；未到证实阶段时跳过
  const independent = panel.rangeControl && resolved
    ? {
        servicePath: independentCheck(panel.rangeControl, panel, resolved),
        kernelPath: bareKernelCheck(panel.rangeControl, panel, resolved.atTick),
      }
    : null;

  return { svc, stages, resolved, independent };
}

/** 异常确认后补验收与联动完工的收尾演示。 */
export function closeOut(svc, panel, run) {
  const log = [];
  const jobId = panel.linked[0]?.job;
  if (!jobId) return { log };

  // 对核验中仍开放的异常逐项人工确认（同时覆盖回路相与实际段相口径）
  const last = run.stages.filter((s) => s.groups).at(-1);
  if (last) {
    svc.acknowledgeAllOpen(last.groups);
    log.push('已确认全部未决异常（倒向/跨实效点等）');
  }
  const re = svc.verify(jobId);
  const acceptance = svc.issueAcceptance(jobId);
  log.push(`工单 ${jobId} 验收通过 ${acceptance.id}`);

  const completionId = `comp-${jobId}`;
  svc.linkCompletion(completionId, jobId, panel.linked[0].needs, panel.linked[0].independent);
  svc.closeCompletion(completionId);
  log.push(`联动完工项 ${completionId} 已关闭`);

  // 溯源：查 C 相 [4,6) 这段计量由谁支持
  const traceC = svc.traceMetering({ phase: 'C', span: [4, 6] });
  return { log, summary: re.summary, completion: svc.getCompletion(completionId), traceC };
}
