#!/usr/bin/env node
// flows.mjs — 把 spec.flows(流程清单)打印成 PR 正文「用户能看到的变化」一节。
//
//   node scripts/flows.mjs --demo <demo-dir>
//
// 和附贴块「演示了这几条流程」用同一个函数(lib/flows.toChangeLines),PR 写的和 demo 演的是同一份。
// 清单写得不成形(漏 scope 项、入口只能从状态面板到、缺看得见的结果……)时 exit 2 并列出问题,
// 不打印半份清单。清单能不能真的点通,由 verify 门 G 在浏览器里判。

import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { validateSpec } from './lib/schema.mjs';
import { toChangeLines } from './lib/flows.mjs';

const args = process.argv.slice(2);
const i = args.indexOf('--demo');
if (i === -1 || !args[i + 1]) {
  console.error('用法:node scripts/flows.mjs --demo <demo-dir>');
  process.exit(2);
}
const specPath = join(resolve(args[i + 1]), 'spec.json');
if (!existsSync(specPath)) {
  console.error(`spec.json 不存在:${specPath}`);
  process.exit(2);
}
let spec;
try {
  spec = JSON.parse(readFileSync(specPath, 'utf8'));
} catch (err) {
  console.error(`spec.json 解析失败:${err.message}`);
  process.exit(2);
}
const problems = validateSpec(spec);
if (problems.length) {
  console.error(problems.map((p) => `- ${p}`).join('\n'));
  process.exit(2);
}
const lines = toChangeLines(spec);
if (lines.length === 0) {
  console.error(spec.meta?.tier === 'style' ? '只改样式:没有流程清单,PR 正文写改前/改后对比截图即可' : 'spec 里没有 flows');
  process.exit(spec.meta?.tier === 'style' ? 0 : 2);
}
console.log(['### 用户能看到的变化', '', ...lines].join('\n'));
