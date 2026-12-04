// 离线 panel.json 装载器：把资料目录中的面板描述转换为服务命令所需的普通对象。
// 该模块只做形状校验与映射，不做任何领域判定。

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function loadPanel(directory) {
  const raw = await readFile(join(directory, 'panel.json'), 'utf8');
  const panel = JSON.parse(raw);
  validate(panel);
  return panel;
}

function validate(panel) {
  for (const key of ['base', 'change', 'voltages', 'current', 'events']) {
    if (!(key in panel)) throw new Error(`panel.json 缺少字段 ${key}`);
  }
  if (!panel.base || typeof panel.base !== 'object') throw new Error('base 应为槽位接线对象');
  const [lo, hi] = panel.change.when;
  if (!(lo < hi)) throw new Error('change.when 必须是非空半开区间');
  for (const v of panel.voltages) checkSpan(v, 'voltages');
  for (const c of panel.current) checkSpan(c, 'current');
}

function checkSpan(row, where) {
  if (!Array.isArray(row.span) || row.span.length !== 2 || row.span[0] >= row.span[1]) {
    throw new Error(`${where} 中存在非法半开 span`);
  }
}
