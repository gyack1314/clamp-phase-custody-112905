# 电井夹钳换相后的计量边界与工单闭合

时间为半开 tick。槽 s 固定，实际连接有 phase 与 sign。接线发生区间与采样区间不相交时才能在单相下解释；补证以独立动作到达。 change.when 是初始可能发生范围，confirm 和 correct 给出精确时刻，区间起点等于切换时用新配置。rangeControl 可独立验证重判。

资料目录 inputs 包含 panel.json。资料入口只检查文件和 JSON 外层格式。

## 本地运行

使用 Node.js 22 和 npm 安装锁定环境、检查资料并运行测试。

```sh
npm ci --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

可向检查入口传入另一个资料目录。输出包含相对文件名及字节数，错误会附上文件名。
