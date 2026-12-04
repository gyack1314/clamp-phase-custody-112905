// 核验服务门面：登记园区/设备、办理换相请求与实物确认、接收读数、
// 三相并算核验、出具验收、处理补证更正、联动完工、最小重做、回退与计量溯源。
// 状态全部由 EventStore 重放折叠，任何命令都先落事件再改内存态。

import { EventStore, EventType } from '../domain/events.js';
import { SlotWiring } from '../domain/wiring.js';
import { Anomaly, PairStatus, pairReading } from '../domain/pairing.js';
import { evaluateGroup, signature } from '../domain/group.js';
import {
  diffVerdicts,
  impactedCompletions,
  requiredReworkPoints,
  summarizeVerification,
} from '../domain/jobs.js';
import { flattenVerdict, trace } from '../domain/provenance.js';

export class VerificationService {
  constructor() {
    this.store = new EventStore();
    this.#fold();
  }

  // ---- 折叠态 ----
  #zones = new Map();
  #slots = new Map(); // slotId(全局) -> {zoneId, wiring:SlotWiring, baseline}
  #devices = new Map();
  #readings = new Map(); // readingId -> 原始帧（永不删除）
  #voltageFrames = [];
  #verdicts = new Map(); // readingId -> 当前判定
  #segments = []; // 已结算段（含被取代的历史段）
  #acknowledged = new Set();
  #jobs = new Map();
  #completions = new Map();
  #acceptances = new Map();

  // ============ 登记 ============

  registerZone(zoneId, label) {
    if (this.#zones.has(zoneId)) throw new Error(`园区 ${zoneId} 已登记`);
    this.store.append(EventType.ZONE_REGISTERED, { zoneId, label });
    this.#fold();
    return this;
  }

  registerSlot(zoneId, slotId, baseline, targetPhase = baseline.phase) {
    this.#requireZone(zoneId);
    if (this.#slots.has(slotId)) throw new Error(`槽位 ${slotId} 已登记`);
    this.store.append(EventType.SLOT_REGISTERED, { zoneId, slotId, baseline, targetPhase });
    this.#fold();
    return this;
  }

  registerDevice(device) {
    this.#requireZone(device.zoneId);
    this.store.append(EventType.DEVICE_REGISTERED, {
      id: device.id,
      kind: device.kind,
      zoneId: device.zoneId,
      serial: device.serial ?? null,
    });
    this.#devices.set(device.id, device);
    return this;
  }

  // ============ 换相办理 ============

  /** 现场先发换相请求：只登记可能发生范围，钳子实际位置尚未证实。 */
  requestWiringChange(slotId, phase, sign, when) {
    const slot = this.#requireSlot(slotId);
    const event = this.store.append(EventType.WIRING_REQUEST, {
      slotId, phase, sign, when: [...when],
    });
    slot.wiring = slot.wiring.requestChange(phase, sign, when, event.id);
    this.#reevaluateAll(`换相请求 ${event.id}`);
    return event;
  }

  /** 实物确认（confirm）：独立动作，给出精确切换时刻。 */
  confirmWiring(slotId, atTick) {
    return this.#resolveWiring(slotId, atTick, 'confirm');
  }

  /** 事后更正（correct）：同样给出精确时刻，并触发影响面判定。 */
  correctWiring(slotId, atTick, reason = '事后补证更正') {
    return this.#resolveWiring(slotId, atTick, 'correct', reason);
  }

  /** 供独立复核等场景使用的公开证实入口，按 kind 分派。 */
  resolveWiringChange(slotId, atTick, kind) {
    return kind === 'correct'
      ? this.correctWiring(slotId, atTick)
      : this.confirmWiring(slotId, atTick);
  }

  #resolveWiring(slotId, atTick, kind, reason) {
    const slot = this.#requireSlot(slotId);
    const before = new Map(this.#verdicts);
    const event = this.store.append(EventType.WIRING_RESOLVE, {
      slotId, atTick, kind, reason,
    });
    slot.wiring = slot.wiring.resolveChange(atTick, event.id, kind);
    this.#reevaluateAll(`${kind} ${event.id}`);
    const impact = diffVerdicts(before, this.#verdicts);
    const correction = this.#handleCorrectionImpact(impact, event, reason);
    return { event, impact, correction };
  }

  #handleCorrectionImpact(impact, evidenceEvent, reason) {
    if (impact.changed.length === 0) return { affected: false };
    const affectedPhases = new Set();
    for (const change of impact.changed) {
      const reading = this.#readings.get(change.readingId);
      // 联动完工按回路目标相位挂接，同时保留实际段相位用于审计
      if (reading) affectedPhases.add(this.#slots.get(reading.slot).targetPhase);
      for (const seg of this.#verdicts.get(change.readingId)?.segments ?? []) {
        affectedPhases.add(seg.phase);
      }
    }
    const suspended = [];
    for (const { completion, hitNeeds } of impactedCompletions(
      [...this.#completions.values()],
      new Set(impact.affectedReadingIds),
      affectedPhases,
    )) {
      this.store.append(EventType.COMPLETION_SUSPENDED, {
        completionId: completion.id,
        hitNeeds,
        evidenceEventId: evidenceEvent.id,
        reason,
      });
      completion.status = 'suspended';
      completion.suspendReason = reason;
      suspended.push(completion.id);
    }

    const acceptedJobIds = [...this.#jobs.values()]
      .filter((j) => j.status === 'accepted')
      .map((j) => j.jobId);
    const withdrawn = [];
    for (const jobId of acceptedJobIds) {
      const acceptance = this.#acceptances.get(jobId);
      this.store.voidEvent(acceptance.eventId, `补证 ${evidenceEvent.id} 改变回路判定：${reason}`);
      this.store.append(EventType.REWORK_REQUESTED, {
        jobId,
        points: requiredReworkPoints(impact.changed),
        evidenceEventId: evidenceEvent.id,
      });
      const job = this.#jobs.get(jobId);
      job.status = 'rework';
      job.reworkPoints = requiredReworkPoints(impact.changed);
      withdrawn.push(jobId);
    }
    return {
      affected: true,
      affectedReadingIds: impact.affectedReadingIds,
      affectedPhases: [...affectedPhases],
      suspendedCompletions: suspended,
      withdrawnAcceptances: withdrawn,
      reworkPoints: requiredReworkPoints(impact.changed),
    };
  }

  // ============ 读数接收 ============

  /** 接收电流读数：带负载期间所做的读数原样保留，并绑定采集时适用接线。 */
  receiveReading(reading) {
    if (this.#readings.has(reading.id)) throw new Error(`读数 ${reading.id} 已存在`);
    this.#requireSlot(reading.slot);
    const event = this.store.append(EventType.READING_RECEIVED, { reading: structuredClone(reading) });
    this.#readings.set(reading.id, structuredClone(reading));
    this.#evaluateOne(reading, event.id);
    return this.#verdicts.get(reading.id);
  }

  receiveVoltageFrame(frame) {
    this.store.append(EventType.READING_RECEIVED, { frame: structuredClone(frame) });
    this.#voltageFrames.push(structuredClone(frame));
    this.#reevaluateAll(`电压帧 ${frame.id}`);
  }

  #evaluateOne(reading, receiptEventId) {
    const slot = this.#requireSlot(reading.slot);
    const prior = this.#verdicts.get(reading.id);
    const verdict = pairReading(reading, slot.wiring, this.#voltageFrames);
    this.#verdicts.set(reading.id, verdict);
    if (prior) {
      // 旧段不删除，整代标记被新判定取代，保证溯源可还原历史口径
      for (const seg of this.#segments) {
        if (seg.readingId === reading.id && !seg.supersededBy) {
          seg.supersededBy = receiptEventId;
        }
      }
    }
    for (const seg of flattenVerdict(reading, verdict, receiptEventId)) {
      this.#segments.push(seg);
    }
  }

  #reevaluateAll() {
    for (const reading of this.#readings.values()) {
      const receipt = this.store
        .all()
        .find((e) => e.type === EventType.READING_RECEIVED && e.payload.reading?.id === reading.id);
      this.#evaluateOne(reading, receipt?.id ?? 'replay');
    }
  }

  // ============ 异常确认 ============

  /** 人工确认异常；同一异常同时登记回路相与实际相两种签名，避免口径漏确认。 */
  acknowledgeAnomaly(window, phase, code, note = '现场人工确认') {
    const event = this.store.append(EventType.ANOMALY_ACKNOWLEDGED, { window, phase, code, note });
    this.#acknowledged.add(signature(window, phase, code));
    return event;
  }

  /** 按核验结果把所有未决异常一次性确认（closeOut 与重做场景使用）。 */
  acknowledgeAllOpen(groups, note = '现场核对接线后确认') {
    const seen = new Set();
    for (const group of groups) {
      const all = [...group.phases, ...(group.actualPhases ?? [])];
      for (const phaseState of all) {
        for (const code of phaseState.unresolved) {
          const key = signature(group.window, phaseState.phase, code);
          if (seen.has(key)) continue;
          seen.add(key);
          this.acknowledgeAnomaly(group.window, phaseState.phase, code, note);
        }
      }
    }
  }

  // ============ 工单与验收 ============

  requestJob(jobId, { needs = [], independent = null } = {}) {
    if (this.#jobs.has(jobId)) throw new Error(`工单 ${jobId} 已存在`);
    this.store.append(EventType.JOB_REQUESTED, { jobId, needs, independent });
    this.#jobs.set(jobId, { jobId, needs: [...needs], independent, status: 'requested' });
    return this;
  }

  /** 执行一次核验：重判全部读数、按时间窗做三相比对并给出工单层结论。 */
  verify(jobId) {
    const job = this.#requireJob(jobId);
    const verdicts = [...this.#verdicts.values()];
    const groups = this.#buildGroups();
    const rawSummary = summarizeVerification(verdicts, groups);
    // 整组验收资格按工单需求相位判定：需求相在所有时间窗的并集上可证明，
    // 且没有未决异常；不属于本工单的其他回路读数不阻塞，但仍原样列在 rawSummary。
    const required = new Set(job.needs);
    // 用 (窗, 相, 异常码) 去重：回路相与实际相双口径会产生同义阻塞，只保留一条
    const blockerKeys = new Set();
    const requiredBlockers = [];
    const requiredProvable = new Set();
    const pushBlocker = (window, phase, code, label) => {
      const key = `${window}|${phase}|${code}`;
      if (blockerKeys.has(key)) return;
      blockerKeys.add(key);
      requiredBlockers.push(`${window} ${label} ${phase} 相：${code}`);
    };
    // 可证明性：回路目标相本身可证明（换相后由新相段承载），或实际段相可证明，
    // 任一成立即计入需求相并集；未决异常仍须逐一确认。
    for (const group of groups) {
      for (const phaseState of group.phases) {
        if (required.has(phaseState.phase) && phaseState.usable) {
          requiredProvable.add(phaseState.phase);
        }
        for (const code of phaseState.unresolved) {
          pushBlocker(group.window, phaseState.phase, code, '回路');
        }
      }
      for (const phaseState of group.actualPhases ?? []) {
        if (required.has(phaseState.phase) && phaseState.usable) {
          requiredProvable.add(phaseState.phase);
        }
        for (const code of phaseState.unresolved) {
          pushBlocker(group.window, phaseState.phase, code, '实际');
        }
      }
    }
    const summary = {
      ...rawSummary,
      requiredPhases: [...required],
      requiredProvablePhases: [...requiredProvable],
      // 仅以工单需求相位的可证明性与未决异常为准；其他回路读数不阻塞本工单，
      // 但仍在 rawSummary 中原样列出（部分单相可用不等于整组自动合格）。
      acceptanceQualified:
        required.size > 0 &&
        [...required].every((p) => requiredProvable.has(p)) &&
        requiredBlockers.length === 0,
      blockedReasons: requiredBlockers,
    };
    const event = this.store.append(EventType.JOB_VERIFIED, {
      jobId,
      summary: structuredClone(summary),
      groups: structuredClone(groups),
    });
    job.lastVerification = { eventId: event.id, summary, groups, at: event.id };
    job.status = summary.acceptanceQualified ? 'verifiable' : 'partial';
    return { event, summary, groups };
  }

  /** 正式出具验收；不具资格时拒绝并说明原因。始终基于最新事实重算一次。 */
  issueAcceptance(jobId) {
    const job = this.#requireJob(jobId);
    const { summary, groups } = this.verify(jobId);
    if (!summary.acceptanceQualified) {
      const error = new Error(
        `工单 ${jobId} 不具整组验收资格：${summary.blockedReasons.join('；') || '需求相位缺少可证明读数'}`,
      );
      error.code = 'NOT_ACCEPTABLE';
      error.summary = summary;
      throw error;
    }
    const event = this.store.append(EventType.ACCEPTANCE_ISSUED, {
      jobId,
      readingIds: summary.provableReadingIds,
      groupWindows: summary.qualifiedGroupWindows,
    });
    job.status = 'accepted';
    job.acceptanceEventId = event.id;
    this.#acceptances.set(jobId, { eventId: event.id, jobId, at: event.id });
    return event;
  }

  linkCompletion(completionId, jobId, needs, independent = null) {
    this.#requireJob(jobId);
    if (this.#completions.has(completionId)) throw new Error(`完工项 ${completionId} 已存在`);
    this.store.append(EventType.COMPLETION_LINKED, { completionId, jobId, needs: [...needs], independent });
    this.#completions.set(completionId, {
      id: completionId, jobId, needs: [...needs], independent, status: 'pending',
    });
    return this;
  }

  closeCompletion(completionId) {
    const completion = this.#requireCompletion(completionId);
    const job = this.#requireJob(completion.jobId);
    if (job.status !== 'accepted') {
      throw new Error(`工单 ${completion.jobId} 尚未验收，完工项 ${completionId} 不能关闭`);
    }
    this.store.append(EventType.COMPLETION_CLOSED, { completionId });
    completion.status = 'closed';
    return this;
  }

  /** 重做后重新核验并出具验收（只重算必要测点，原始读数保留）。 */
  reverifyAfterRework(jobId) {
    const result = this.verify(jobId);
    if (result.summary.acceptanceQualified) this.issueAcceptance(jobId);
    return result;
  }

  // ============ 回退 ============

  /** 显式回退判定/完工事件；读数事件在存储层被禁止回退。 */
  rollback(eventId, reason) {
    return this.store.voidEvent(eventId, reason);
  }

  rebuild() {
    this.#fold();
    return this;
  }

  /** 载入外部事件存储（如持久化恢复/跨进程重建）并完整折叠。 */
  loadStore(store) {
    this.store = store;
    return this.rebuild();
  }

  // ============ 溯源 ============

  /** 查一段计量由哪个槽、相位、哪一时刻的接线证据支持。 */
  traceMetering(query = {}) {
    return trace(this.#segments, query);
  }

  getReading(id) {
    return this.#readings.get(id) ? structuredClone(this.#readings.get(id)) : null;
  }

  getVerdict(id) {
    return this.#verdicts.get(id) ? structuredClone(this.#verdicts.get(id)) : null;
  }

  getJob(jobId) {
    return structuredClone(this.#requireJob(jobId));
  }

  getCompletion(id) {
    return structuredClone(this.#requireCompletion(id));
  }

  history() {
    return this.store.all();
  }

  // ============ 内部 ============

  #buildGroups() {
    // 同一时间窗归为一组。双层归集：
    //  - 回路相（槽目标相）：决定验收资格与联动挂接，换相槽仍属原回路；
    //  - 实际段相：配对拆段后的真实相位，决定该相计量是否可证明。
    const windows = new Map();
    for (const reading of this.#readings.values()) {
      const key = `${reading.span[0]}..${reading.span[1]}`;
      if (!windows.has(key)) {
        windows.set(key, { span: [...reading.span], byTarget: new Map(), byActual: new Map() });
      }
      const win = windows.get(key);
      const targetPhase = this.#slots.get(reading.slot).targetPhase;
      const verdict = this.#verdicts.get(reading.id);
      if (!win.byTarget.has(targetPhase)) win.byTarget.set(targetPhase, []);
      win.byTarget.get(targetPhase).push(verdict);
      const actualPhases = verdict.segments.length
        ? [...new Set(verdict.segments.map((s) => s.phase))]
        : [targetPhase];
      for (const actual of actualPhases) {
        if (!win.byActual.has(actual)) win.byActual.set(actual, []);
        win.byActual.get(actual).push(verdict);
      }
    }
    const groups = [];
    for (const [window, { byTarget, byActual }] of windows) {
      const targetVerdicts = [...byTarget.entries()].map(([phase, list]) => ({
        phase,
        verdict: mergePhaseVerdicts(list),
      }));
      const actualVerdicts = [...byActual.entries()].map(([phase, list]) => ({
        phase,
        verdict: mergePhaseVerdicts(list),
      }));
      const group = evaluateGroup(window, targetVerdicts, this.#acknowledged);
      group.actualPhases = evaluateGroup(window, actualVerdicts, this.#acknowledged).phases;
      groups.push(group);
    }
    return groups;
  }

  #fold() {
    this.#zones.clear();
    this.#slots.clear();
    this.#devices.clear();
    this.#readings.clear();
    this.#voltageFrames = [];
    this.#verdicts.clear();
    this.#segments = [];
    this.#acknowledged.clear();
    this.#jobs.clear();
    this.#completions.clear();
    this.#acceptances.clear();

    for (const event of this.store.replay()) {
      const p = event.payload;
      switch (event.type) {
        case EventType.ZONE_REGISTERED:
          this.#zones.set(p.zoneId, { zoneId: p.zoneId, label: p.label });
          break;
        case EventType.SLOT_REGISTERED:
          this.#slots.set(p.slotId, {
            zoneId: p.zoneId,
            baseline: p.baseline,
            targetPhase: p.targetPhase ?? p.baseline.phase,
            wiring: new SlotWiring(p.slotId, p.baseline),
          });
          break;
        case EventType.DEVICE_REGISTERED:
          this.#devices.set(p.id, { id: p.id, kind: p.kind, zoneId: p.zoneId });
          break;
        case EventType.WIRING_REQUEST: {
          const slot = this.#slots.get(p.slotId);
          slot.wiring = slot.wiring.requestChange(p.phase, p.sign, p.when, event.id);
          break;
        }
        case EventType.WIRING_RESOLVE: {
          const slot = this.#slots.get(p.slotId);
          slot.wiring = slot.wiring.resolveChange(p.atTick, event.id, p.kind);
          break;
        }
        case EventType.READING_RECEIVED:
          if (p.frame) this.#voltageFrames.push(structuredClone(p.frame));
          if (p.reading) this.#readings.set(p.reading.id, structuredClone(p.reading));
          break;
        case EventType.ANOMALY_ACKNOWLEDGED:
          this.#acknowledged.add(signature(p.window, p.phase, p.code));
          break;
        case EventType.JOB_REQUESTED:
          this.#jobs.set(p.jobId, {
            jobId: p.jobId, needs: p.needs, independent: p.independent, status: 'requested',
          });
          break;
        case EventType.JOB_VERIFIED:
          this.#jobs.get(p.jobId).lastVerification = {
            eventId: event.id, summary: p.summary, groups: p.groups,
          };
          this.#jobs.get(p.jobId).status = p.summary.acceptanceQualified ? 'verifiable' : 'partial';
          break;
        case EventType.ACCEPTANCE_ISSUED:
          this.#jobs.get(p.jobId).status = 'accepted';
          this.#jobs.get(p.jobId).acceptanceEventId = event.id;
          this.#acceptances.set(p.jobId, { eventId: event.id, jobId: p.jobId });
          break;
        case EventType.COMPLETION_LINKED:
          this.#completions.set(p.completionId, {
            id: p.completionId, jobId: p.jobId, needs: p.needs,
            independent: p.independent, status: 'pending',
          });
          break;
        case EventType.COMPLETION_CLOSED:
          this.#completions.get(p.completionId).status = 'closed';
          break;
        case EventType.COMPLETION_SUSPENDED: {
          const c = this.#completions.get(p.completionId);
          c.status = 'suspended';
          c.suspendReason = p.reason;
          break;
        }
        case EventType.REWORK_REQUESTED: {
          const j = this.#jobs.get(p.jobId);
          j.status = 'rework';
          j.reworkPoints = p.points;
          break;
        }
        default:
          break;
      }
    }
    // 重放结束后按当前事实重算全部判定（确定性派生数据）
    for (const reading of this.#readings.values()) {
      const verdict = pairReading(reading, this.#requireSlot(reading.slot).wiring, this.#voltageFrames);
      this.#verdicts.set(reading.id, verdict);
      for (const seg of flattenVerdict(reading, verdict, 'replay')) this.#segments.push(seg);
    }
  }

  #requireZone(zoneId) {
    if (!this.#zones.has(zoneId)) throw new Error(`园区 ${zoneId} 未登记`);
    return this.#zones.get(zoneId);
  }

  #requireSlot(slotId) {
    const slot = this.#slots.get(slotId);
    if (!slot) throw new Error(`槽位 ${slotId} 未登记`);
    return slot;
  }

  #requireJob(jobId) {
    const job = this.#jobs.get(jobId);
    if (!job) throw new Error(`工单 ${jobId} 不存在`);
    return job;
  }

  #requireCompletion(id) {
    const c = this.#completions.get(id);
    if (!c) throw new Error(`完工项 ${id} 不存在`);
    return c;
  }
}

function mergePhaseVerdicts(verdicts) {
  const anomalies = verdicts.flatMap((v) => v.anomalies);
  const status = verdicts.some((v) => v.status === PairStatus.UNATTRIBUTABLE)
    ? PairStatus.UNATTRIBUTABLE
    : verdicts.some((v) => v.status === PairStatus.PROVISIONAL)
      ? PairStatus.PROVISIONAL
      : PairStatus.ATTRIBUTED;
  const coveredTicks = verdicts.reduce((s, v) => s + v.coveredTicks, 0);
  const droppedTicks = verdicts.reduce((s, v) => s + (v.droppedTicks ?? 0), 0);
  return {
    status,
    energy: verdicts.reduce((s, v) => s + v.energy, 0),
    magnitude: verdicts.reduce((s, v) => s + v.magnitude, 0),
    coveredTicks,
    droppedTicks,
    totalTicks: coveredTicks + droppedTicks,
    anomalies,
    segments: verdicts.flatMap((v) => v.segments),
    straddled: verdicts.some((v) => v.straddled),
    evidenceEventIds: [...new Set(verdicts.flatMap((v) => v.evidenceEventIds))],
  };
}

// 便捷再导出：应用层只需依赖 service 一个入口即可拿到异常码枚举
export { Anomaly };
