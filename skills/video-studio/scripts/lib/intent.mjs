import { appendFileSync, lstatSync, mkdirSync, readFileSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import { checkedDirectory, checkedFile } from './assets.mjs';
import { sha256Buffer, sha256File } from './film.mjs';
import { VsError } from './paths.mjs';

const filled = value => typeof value === 'string' && value.trim().length > 0;
const digest = row => sha256Buffer(JSON.stringify(row));
const empty = '意图清单为空，请用 intent add 补登用户原话';

function requireIntent(ok, message) {
  if (!ok) throw new VsError(2, 'INVALID_INTENT', message);
}

function apply(entries, row) {
  const { type, id, at, quote, message } = row;
  requireIntent(filled(id) && filled(at) && Number.isFinite(Date.parse(at)), '意图缺少编号或有效时间');
  if (type === 'add') {
    requireIntent(!entries.has(id), id + ' 重复登记');
    requireIntent(filled(quote) && filled(message), id + ' 缺用户原话或消息号');
    entries.set(id, { id, at, quote, message, answer: null });
    return;
  }
  requireIntent(type === 'answer' && entries.has(id), id + ' 答复没有对应意图');
  const { prev, hash, ...answer } = row;
  entries.get(id).answer = answer;
}

function read(dir) {
  const entries = new Map();
  let prev = null;
  const folder = join(checkedDirectory(dir), 'intent');
  if (!lstatSync(folder, { throwIfNoEntry: false })) return { entries, prev };
  const path = checkedFile(folder, 'ledger.jsonl', { optional: true });
  if (!lstatSync(path, { throwIfNoEntry: false })) return { entries, prev };
  const text = readFileSync(path, 'utf8');
  requireIntent(!text || text.endsWith('\n'), '意图清单末行不完整');
  for (const [i, line] of text.split('\n').slice(0, -1).entries()) {
    const problem = '意图清单第 ' + (i + 1) + ' 行哈希链损坏';
    let row;
    try { row = JSON.parse(line); } catch { requireIntent(false, problem); }
    const { hash, ...payload } = row ?? {};
    requireIntent(payload.prev === prev && hash === digest(payload) &&
      line === JSON.stringify({ ...payload, hash }), problem);
    apply(entries, row);
    prev = sha256Buffer(line);
  }
  return { entries, prev };
}

function problems(dir, answer) {
  if (!answer) return ['未答复'];
  if (answer.status === '已做') {
    let actual;
    try { actual = sha256File(checkedFile(dir, answer.evidence)); }
    catch { return ['证据文件缺失或不可读']; }
    return actual === answer.sha256 ? [] : ['证据 SHA-256 缺失或不符'];
  }
  if (!['用户改了', '用户不要了'].includes(answer.status)) return ['答复状态无效'];
  const errors = [];
  if (!filled(answer.quote)) errors.push('缺用户原话');
  if (!filled(answer.message)) errors.push('缺消息号');
  return errors;
}

export function recordIntent(dir, type, { id, at = new Date().toISOString(), quote, message, status, evidence }) {
  const folder = join(checkedDirectory(dir), 'intent');
  checkedDirectory(folder, true);
  const lock = join(folder, '.write-lock');
  mkdirSync(lock);
  try {
    const { entries, prev } = read(dir);
    const row = { type, id, at, prev };
    if (type === 'answer') row.status = status;
    if (type === 'answer' && status === '已做') {
      row.evidence = evidence;
      row.sha256 = sha256File(checkedFile(dir, evidence));
    } else {
      Object.assign(row, { quote, message });
    }
    apply(entries, row);
    if (type === 'answer' && status !== '已做') {
      const errors = problems(dir, row);
      requireIntent(!errors.length, id + ' ' + errors.join('、'));
    }
    const line = JSON.stringify({ ...row, hash: digest(row) });
    appendFileSync(join(folder, 'ledger.jsonl'), line + '\n', { mode: 0o600 });
    return { ok: true, item: entries.get(id) };
  } finally {
    rmdirSync(lock);
  }
}

export function listIntents(dir) {
  return [...read(dir).entries.values()];
}

export function checkIntents(dir, gate) {
  requireIntent(['g0', 'g3'].includes(gate), '需要 --gate g0 或 g3');
  let items;
  try { items = listIntents(dir); }
  catch (err) {
    return { ok: false, gate, items: [], issues: [err instanceof VsError ? err.message : '意图清单读取失败'] };
  }
  const issues = items.flatMap(({ id, answer }) => problems(dir, answer).map(reason => id + ' ' + reason));
  if (!items.length) issues.push(empty);
  return { ok: !issues.length, gate, items, issues, missing: !items.length };
}
