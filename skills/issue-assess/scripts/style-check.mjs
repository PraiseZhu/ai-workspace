#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { resolve, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

// Executable form of the Cindy issue-analysis layout observed on makecindy/cindy since 2026-10-08
// (references/assessment-contract.md「Cindy 样式规格」). It accepts the variants Cindy itself uses and
// rejects the old fixed-column draft; the renderer's narrower structure is enforced by validate().
export const LIMITS = { standard: 2300, non_product: 1100 };
const JUDGEMENT = /^(?:\*\*(?:更新／)?判断(?:：\*\*|\*\*：)|##\s*(?:更新／)?判断\s*$)/m;
const ACTION = /\*\*(?:首要)?行动(?:：\*\*|\*\*：)|^##\s*(?:首要)?行动\s*$/m;
const OLD_COLUMNS = /^##\s*(?:现场|核实结果|反证核对|证据边界|建议验收)\s*$/m;
const INTERNAL = [['核实项', '内部编号「核实项」'], ['支持结论', '内部用语「支持结论」'], ['脚本未证明', '内部流程用语'], ['[[', '未渲染的证据引用']];
export function visibleBody(comment) {
  const lines = String(comment).replace(/\r\n?/g, '\n').split('\n');
  while (lines.length && (!lines[0].trim() || /^\s*<!--.*-->\s*$/.test(lines[0]))) lines.shift();
  while (lines.length && (!lines.at(-1).trim() || /^\s*<!--.*-->\s*$/.test(lines.at(-1)) || /^\s*<sub>[^<]*<\/sub>\s*$/.test(lines.at(-1)))) lines.pop();
  return lines.join('\n').trim();
}
export function checkStyle(comment, { kind = 'standard' } = {}) {
  const errors = [], body = visibleBody(comment);
  const sections = (body.match(/^### \S/gm) || []).length;
  const chars = Array.from(body).length, limit = LIMITS[kind] ?? LIMITS.standard;
  const judgement = body.search(JUDGEMENT), action = body.search(ACTION);
  if (judgement !== 0) errors.push('正文必须以判断开头（「**判断：**」「**更新／判断：**」或「## 判断」）');
  if (action < 0) errors.push('缺少行动段（「**行动：**」或「**首要行动：**」）');
  else if (judgement >= 0 && action < judgement) errors.push('行动段必须在判断之后');
  if (/^\*\*(?:更新／)?判断(?:：\*\*|\*\*：)\s*\*{0,2}(?:更新／)?判断[：:]/.test(body)) errors.push('判断标签重复');
  if (/\*\*(?:首要)?行动(?:：\*\*|\*\*：)\s*\*{0,2}(?:首要)?行动[：:]/.test(body)) errors.push('行动标签重复');
  if (sections > (kind === 'non_product' ? 1 : 3)) errors.push(`依据小节（###）过多：${sections}`);
  if (OLD_COLUMNS.test(body)) errors.push('出现旧版固定栏目（现场/核实结果/反证核对/证据边界/建议验收）');
  if (/^\s*\|.*\|\s*$/m.test(body)) errors.push('不能使用表格');
  for (const [needle, label] of INTERNAL) if (body.includes(needle)) errors.push(`正文出现${label}`);
  if (/\[E\d+[\] ·]/.test(body)) errors.push('正文出现内部证据编号');
  if (chars > limit) errors.push(`可见正文 ${chars} 字，超过上限 ${limit}`);
  return { ok: errors.length === 0, errors, metrics: { chars, sections } };
}

if (process.argv[1] && existsSync(resolve(process.argv[1])) && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]))) {
  const args = process.argv.slice(2), opt = name => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
  const path = opt('--comment'), kind = opt('--kind') ?? 'standard';
  if (!path || !isAbsolute(path) || !Object.hasOwn(LIMITS, kind)) { console.error('用法：style-check.mjs --comment /absolute/comment.md [--kind standard|non_product]'); process.exitCode = 2; }
  else { const r = checkStyle(readFileSync(path, 'utf8'), { kind }); console.log(JSON.stringify(r)); process.exitCode = r.ok ? 0 : 1; }
}
