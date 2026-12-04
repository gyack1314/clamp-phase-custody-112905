// 端到端演示入口：node src/cli/demo.mjs [资料目录]
// 按 panel.json 的事件序列逐步打印换相核验全过程。

import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadPanel } from '../scenario/load-panel.js';
import { closeOut, runPanel } from '../scenario/run-panel.js';

const bundled = fileURLToPath(new URL('../../inputs/', import.meta.url));
const directory = process.argv[2] ? resolve(process.argv[2]) : bundled;

const panel = await loadPanel(directory);
const run = runPanel(panel);
const { svc } = run;

const line = (ch = '=') => console.log(ch.repeat(72));
line();
console.log('园区夹钳换相核验演练（半开 tick，区间起点等于切换时归新配置）');
line();

for (const stage of run.stages) {
  console.log(`\n■ ${stage.title}`);
  if (stage.verdicts) {
    for (const v of stage.verdicts) {
      const tags = v.anomalies.map((a) => a.code).join(',') || '-';
      console.log(
        `  读数 ${v.readingId}: ${v.status} 能量=${v.energy} 覆盖=${v.coveredTicks}/${v.totalTicks} 异常=[${tags}]`,
      );
      for (const seg of v.segments) {
        console.log(
          `    └ 段 [${seg.span[0]},${seg.span[1]}) ${seg.phase} 相 sign=${seg.sign} 能量=${seg.energy} 电压帧=[${seg.frameIds.join(',')}]`,
        );
      }
    }
  }
  if (stage.summary) {
    console.log(`  工单层: 验收资格=${stage.summary.acceptanceQualified}`);
    console.log(`    可证明单相=${stage.summary.provableReadingIds.join(',') || '无'}`);
    console.log(`    未归因=${stage.summary.unattributableReadingIds.join(',') || '无'} 临时=${stage.summary.provisionalReadingIds.join(',') || '无'}`);
    for (const reason of stage.summary.blockedReasons) console.log(`    阻塞: ${reason}`);
  }
  if (stage.acceptanceError) console.log(`  验收被拒绝: ${stage.acceptanceError}`);
  if (stage.impact?.changed?.length) {
    console.log(`  补证影响面: 受影响读数=${stage.impact.affectedReadingIds.join(',')}`);
    if (stage.correction?.suspendedCompletions?.length) {
      console.log(`  暂停联动完工=${stage.correction.suspendedCompletions.join(',')}`);
    }
    if (stage.correction?.withdrawnAcceptances?.length) {
      console.log(`  撤回验收=${stage.correction.withdrawnAcceptances.join(',')} 重做测点=${stage.correction.reworkPoints.join(',')}`);
    }
  }
}

if (run.independent) {
  line('-');
  console.log('■ rangeControl 独立复核（两条实现路径互证）');
  const { servicePath, kernelPath } = run.independent;
  console.log(`  服务路径: 期望能量=${servicePath.expectedEnergy} 实际=${servicePath.actual.energy} 相=${servicePath.actual.phases.join(',')} 覆盖=${servicePath.actual.coveredTicks}`);
  console.log(`  纯核路径: 能量=${kernelPath.energy} 相=${kernelPath.segments.map((s) => s.phase).join(',')} 异常=[${kernelPath.anomalies.map((a) => a.code).join(',')}]`);
}

line('-');
console.log('■ 异常确认后的验收与联动完工收尾');
const closed = closeOut(svc, panel, run);
for (const msg of closed.log) console.log(`  ${msg}`);
console.log('  C 相 [4,6) 计量溯源:');
for (const seg of closed.traceC) {
  console.log(
    `    槽=${seg.slot} 读数=${seg.readingId} 相=${seg.phase} sign=${seg.sign} 能量=${seg.energy} 证据事件=[${seg.wiring.evidenceEventIds.join(',')}] 当前有效=${seg.current}`,
  );
}
line();
