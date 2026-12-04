# 园区夹钳换相核验服务（clamp-phase-custody）

配电检修核对场景：机柜槽号固定、电流钳可换到另一相；同样的电流配上错误相的电压，
会得到“外观正常但错误”的功率。本服务以**接线事实时间线 + 采集时标**决定哪些电流
与电压确实可配对，并办理换相核验、验收、联动完工、补证更正与回退。

时间为半开整数 tick 区间 `[lo, hi)`；**区间起点等于切换时刻时，该起点归入新配置**。

## 领域规则与实现位置

| 现场要求 | 规则 | 实现 |
| --- | --- | --- |
| 槽位/序号/相位/方向分报 | 电流帧四字段独立，自报相位与方向不参与配对，只用于异常核对 | `src/devices/current-clamp-box.js`、`pairing.js` |
| 同电流错相电压 | 配对相位一律以接线事实簿为准，冲突记 `phase-mismatch`，绝不凑出外观正常的功率 | `src/domain/pairing.js` |
| 先请求后补证 | `request` 只登记可能范围 `when`；相交读数 `unattributable` 原样留存；`confirm/correct` 给精确时刻后才可解释 | `src/domain/wiring.js` |
| 总表累计的合成区间 | 未证实时不归给新回路；精确时刻到位且确实可分时才拆量，拆段各自配对并记 `straddle` | `pairReading`、`ticks.splitAt` |
| 单相掉帧 | 如实报告电压缺口 tick，该相不可证明，其余相仍可使用 | `ticks.coverGaps/integrate`、`group.js` |
| 倒向 | 权威 `sign=-1` 记 `reversed`，量可证明但验收前须人工确认 | `pairing.js`、`acknowledgeAnomaly` |
| 跨实效点的一组数据 | 三相比对中标记 `straddle`；切分点精确且各段可配对才算可拆量 | `src/domain/group.js` |
| 部分单相可用 ≠ 整组合格 | 组判定 `acceptable/partial/rejected`；验收按工单需求相位的可证明性与未决异常双条件 | `group.js`、`VerificationService.verify` |
| 带负载读数保留 | 读数事件不可回退/删除；判定变化时旧结算段标记 `supersededBy` 永久保留 | `events.js`、`provenance.js` |
| 验收后补证 | 自动对比新旧判定：撤回受影响验收、暂停命中的联动完工项、给出最小重做测点 | `jobs.diffVerdicts`、`#handleCorrectionImpact` |
| 不破坏完整性的最小重做 | 只重做能量或状态变化的测点；原始读数与历史段不动 | `jobs.requiredReworkPoints` |
| 回退 | 判定/完工事件可登记 rollback，重放时跳过；读数事件在存储层禁止回退 | `EventStore.voidEvent` |
| 计量溯源 | 每段能量可查槽、相、方向、时标、电压帧与接线证据事件，并区分当前/被取代版本 | `src/domain/provenance.js`、`traceMetering` |
| 独立复核 | `rangeControl` 另起服务路径与纯核路径两套实现互证，不引用主服务判定 | `src/scenario/range-control.js` |
| 继续接新区/新设备 | 注册表登记园区、槽位与设备；新设备实现统一帧形状即可接入 | `src/devices/registry.js`、服务登记命令 |

## 目录结构

```
src/domain/   ticks 区间数学 · wiring 接线时间线 · pairing 配对核 ·
              group 三相比对 · jobs 工单策略 · events 事件存储 · provenance 溯源
src/devices/  模拟电流钳盒、电压盒、园区/设备注册表
src/app/      VerificationService 门面（全部命令先落事件再折叠状态）
src/scenario/ panel.json 装载、事件序列演练、rangeControl 独立复核
src/cli/      端到端演示入口
test/         node:test 规则测试（28 个）
```

事件溯源：所有变化只追加到 `EventStore`，内存态由重放确定性折叠；回退不删历史，
只登记 `rollback` 标记，重放时跳过被作废事件。

## 本地运行

```sh
npm ci --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs        # 离线资料外层检查
npm test                       # 28 个测试
npm run demo                   # 按 inputs/panel.json 事件序列端到端演练
```

`npm run demo` 逐步打印：换相请求期间的留存与临时读数、confirm(5) 后的首次拆量与
掉帧、首次核验被拒（部分单相可证明但整组不具资格）、correct(4) 后的重判与更正影响面、
rangeControl 双路径独立复核、异常确认后的验收与联动完工、C 相计量溯源（含被取代段）。

也可传入另一个资料目录：`node src/cli/demo.mjs /path/to/inputs`。

## panel 场景关键数值（电流 2、倒向 sign=-1）

- 读数 `y [3,7)`：correct(4) 后拆为 A 段 `[3,4)` 能量 `+6` 与 C 段 `[4,7)` 能量 `-24`，合计 `-18`；
- 读数 `v [4,6)`、`z [6,8)`：C 相倒向，各 `-16`；
- rangeControl 的 C 相 `[4,6)`：服务路径与纯核路径均得 `-16`，独立复核一致。

## 服务命令速览

```js
svc.registerZone(zoneId);
svc.registerSlot(zoneId, slotId, { phase, sign }, targetPhase?);
svc.registerDevice(new CurrentClampBox(id, zoneId));
svc.requestWiringChange(slotId, phase, sign, [lo, hi]); // 先发请求
svc.confirmWiring(slotId, atTick);                       // 后补实物确认
svc.correctWiring(slotId, atTick, reason);               // 验收后补证更正
svc.receiveReading(clamp.emit({ readingId, slot, span, value, claimedPhase, claimedSign, atTick }));
svc.receiveVoltageFrame({ id, phase, span, value });
svc.acknowledgeAnomaly(window, phase, code);             // 或 acknowledgeAllOpen(groups)
svc.requestJob(jobId, { needs: ['A','B','C'], independent });
svc.verify(jobId); svc.issueAcceptance(jobId);
svc.linkCompletion(id, jobId, needs); svc.closeCompletion(id);
svc.rollback(eventId, reason); svc.rebuild();
svc.traceMetering({ span, phase, slot });
```
