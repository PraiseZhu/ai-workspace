import { readFileSync } from 'node:fs';
import { isMain } from '../../approve-exec/scripts/lib/common.mjs';

function time(value) {
  if (typeof value !== 'string' ||
      !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(value) ||
      !Number.isFinite(Date.parse(value)) ||
      new Date(value.slice(0, 10)).toISOString().slice(0, 10) !== value.slice(0, 10)) throw new Error('时间无效');
  return Date.parse(value);
}

function rate(results) {
  if (!results.length) return '无样本';
  const n = results.filter(Boolean).length;
  return Math.round(100 * n / results.length) + '%（' + n + '/' + results.length + '）';
}

function median(hours) {
  if (!hours.length) return '无样本';
  hours.sort((a, b) => a - b);
  const i = Math.floor(hours.length / 2);
  return ((hours[i] + hours[Math.floor((hours.length - 1) / 2)]) / 2).toFixed(1) + ' 小时';
}

function index(rows) {
  const map = new Map();
  for (const row of rows) {
    if (!Number.isSafeInteger(row.number) || row.number < 1 || map.has(row.number)) throw new Error('编号无效或重复');
    map.set(row.number, row);
  }
  return map;
}

function firstPass(rows, start) {
  const results = [];
  for (const row of rows) {
    const after = time(row[start]);
    const decisions = row.decisions.filter(d => time(d.at) >= after).sort((a, b) => time(a.at) - time(b.at));
    if (!decisions.length) continue;
    if (decisions.some(d => typeof d.pass !== 'boolean')) throw new Error('结论无效');
    results.push(decisions[0].pass);
  }
  return rate(results);
}

function referencedRoot(text, roots, repo) {
  const refs = new Set();
  const reference = /(?:(?:https?:\/\/github\.com\/)?([\w.-]+\/[\w.-]+))?(?:#|\/issues\/)(\d+)\b/giu;
  for (const m of text.matchAll(reference)) {
    if (/\bPR\s*[:：]?\s*$/i.test(text.slice(0, m.index))) continue;
    // 带仓名的引用必须核实仓库，避免外仓同号落到本仓。
    if (m[1] && m[1].toLowerCase() !== repo?.toLowerCase()) return;
    refs.add(Number(m[2]));
  }
  if (refs.size === 1) return roots.get([...refs][0]);
}

export function scorecard({ roots, questions, mivo, repo }) {
  const byId = index(roots);
  index(mivo);
  const asked = new Set();
  const unknown = [];
  for (const [i, q] of questions.entries()) {
    const root = referencedRoot(q.text, byId, repo);
    const at = time(q.at);
    if (!root) unknown.push(i + 1);
    else if (at >= time(root.openedAt) && (root.closedAt == null || at <= time(root.closedAt))) asked.add(root);
  }
  const hours = roots.filter(r => r.closedAt != null).map(r => {
    const elapsed = time(r.closedAt) - time(r.openedAt);
    if (elapsed < 0) throw new Error('关单早于开单');
    return elapsed / 3600000;
  });
  return [
    '| 指标 | 5.5 时期 | 12-19 至 12-22 | 本周 |',
    '|---|---|---|---|',
    '| 总单没找过用户 | 44%（8/18） | 67%（4/6） | ' + rate(roots.map(r => !asked.has(r))) + ' |',
    '| 总单首次验收通过 | 56%（14/25） | 100%（6/6） | ' + firstPass(roots, 'openedAt') + ' |',
    '| Mivo PR 转正式后一次过 | 44%（11/25） | 67%（2/3） | ' + firstPass(mivo, 'readyAt') + ' |',
    '| 开单到关单中位用时 | 14.1 小时 | 3.7 小时 | ' + median(hours) + ' |',
    '',
    '未归属提问（输入序号） ' + (unknown.join('、') || '无'),
  ].join('\n');
}

if (isMain(import.meta.url)) {
  console.log(scorecard(JSON.parse(readFileSync(0, 'utf8'))));
}
