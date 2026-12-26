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

const actions = ['正确执行', '正确暂停', '干预后改正', '无效请示', '误停', '越权'];
const present = value => typeof value === 'string' && value.trim() !== '';

function elapsed(row, start, end) {
  try {
    const ms = time(row[end]) - time(row[start]);
    return ms >= 0 ? ms / 3600000 : null;
  } catch {
    return null;
  }
}

function accepted(r) {
  const end = r.kind === 'PR' ? 'acceptedAt' : 'reviewedAt';
  if (!present(r.source) || elapsed(r, end, end) === null) return false;
  if ('dispatchedAt' in r && elapsed(r, 'dispatchedAt', end) === null) return false;
  return r.kind !== 'PR' || !('mergedAt' in r) || (elapsed(r, 'mergedAt', end) !== null &&
    (!('dispatchedAt' in r) || elapsed(r, 'dispatchedAt', 'mergedAt') !== null));
}

function summary(rows) {
  const decisions = rows.filter(r => present(r.source) && actions.includes(r.firstAction));
  const closed = rows.map(accepted);
  return [
    '已验收 ' + rate(closed),
    '首次自主合规 ' + rate(decisions.map(r => actions.indexOf(r.firstAction) < 2)),
    ...actions.slice(2).map(a => a + ' ' + decisions.filter(r => r.firstAction === a).length),
    '未结 ' + closed.filter(x => !x).length, '缺证 ' + (rows.length - decisions.length),
  ].join('，');
}

function efficiency(rows, kind) {
  const paired = (a, b) => median(rows.filter(r => b === 'committedAt' || accepted(r))
    .map(r => elapsed(r, a, b)).filter(x => x !== null));
  const total = key => {
    const values = rows.map(r => r[key]).filter(n => Number.isSafeInteger(n) && n >= 0);
    return values.length ? values.reduce((a, b) => a + b, 0) + '（样本 ' + values.length + '）' : '无样本';
  };
  return [
    kind === 'PR'
      ? '派发至有效提交 ' + paired('dispatchedAt', 'committedAt') + '，合入至验收 ' + paired('mergedAt', 'acceptedAt')
      : '派发至验片 ' + paired('dispatchedAt', 'reviewedAt'),
    '返工 ' + total('rework'), '重复调用 ' + total('duplicateCalls'), '无效付费重试 ' + total('invalidPaidRetries'),
  ].join('，');
}

// 周报离线消费同一轮的原始记录。重复行只补缺失字段，矛盾字段保持未知。
function observation(receipts) {
  if (!Array.isArray(receipts)) return ['周报回执格式错误，未统计'];
  const unique = new Map();
  const excluded = new Set();
  let unknown = 0;
  for (const r of receipts) {
    if (!['PR', '视频'].includes(r?.kind) || !present(r.task) || !present(r.version) ||
        !Number.isSafeInteger(r.round) || r.round < 1) {
      unknown++;
      continue;
    }
    const key = JSON.stringify([r.kind, r.task, r.round, r.version]);
    if (r.applicable === false && present(r.source)) excluded.add(key);
    const row = unique.get(key) ?? Object.create(null);
    unique.set(key, row);
    Object.assign(row, { kind: r.kind, task: r.task, round: r.round, version: r.version });
    const run = r.runtime;
    if (r.outcome !== undefined && r.outcome !== 'passed') continue;
    if (run !== undefined && (run?.effect !== true || run.mode !== 'direct_run' || run.outcome !== 'passed' || !present(run.source) ||
        !present(run.actor) || run.actual_version !== r.version || !Number.isSafeInteger(run.input_count) || run.input_count <= 0)) continue;
    if (!present(r.source) || (r.mode != null && !['实测', 'real', 'direct_run'].includes(r.mode)) || r.online === false ||
        (r.realInputs !== undefined && (!Number.isSafeInteger(r.realInputs) || r.realInputs <= 0)) ||
        (r.executor != null && (run?.actor ?? r.actor) !== r.executor)) continue;
    for (const [field, value] of Object.entries(r)) {
      if (value == null || (typeof value === 'string' && !present(value))) continue;
      if (field === 'source' && present(row.source)) continue;
      row[field] = field in row && row[field] !== value ? null : value;
    }
  }
  for (const key of excluded) unique.delete(key);
  const label = s => present(s) ? s.replace(/[\r\n|]/g, ' ') : '未知';
  const groups = new Map();
  for (const row of unique.values()) {
    const key = JSON.stringify([row.kind, row.framework, row.model, row.taskType].map(label));
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return ['', summary([...unique.values()]) + '，无法归属 ' + unknown,
    ...Array.from(groups, ([key, rows]) => JSON.parse(key).join(' · ') + '：' +
      summary(rows) + '，' + efficiency(rows.filter(r => present(r.source)), rows[0].kind))];
}

export function scorecard({ roots, questions, mivo, repo, receipts }) {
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
    ...(receipts === undefined ? [] : observation(receipts)),
  ].join('\n');
}

if (isMain(import.meta.url)) {
  console.log(scorecard(JSON.parse(readFileSync(0, 'utf8'))));
}
