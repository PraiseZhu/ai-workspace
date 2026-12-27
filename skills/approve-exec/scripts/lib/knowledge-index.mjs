// @ts-check
import { checkView, fitKnowledge } from './knowledge-core.mjs';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { CARDS_DIR, knowledgePilot, productAuthor, readSpecialty, toCardFile } from './repo-card.mjs';
import { concrete } from './specialty.mjs';

const hash = data => createHash('sha256').update(data).digest('hex');
const code = s => typeof s === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(s);
const modes = ['改动', '保持', '只读', '待核'];
function check(ok) {
  if (!ok) throw new Error('索引输入或来源无效');
}

function stamp(path) {
  check(realpathSync(path) === path);
  const s = statSync(path, { bigint: true });
  check(s.isFile() && s.size <= 8388608n);
  return [s.dev, s.ino, s.size, s.ctimeNs, s.mtimeNs].join('/');
}

// 只投影定位字段。自由文本、凭据、命令都不属于快照协议。
function productRows(data, grant) {
  check(data.repo === grant.repo && data.version === grant.version && Array.isArray(data.rules));
  const rows = new Map();
  const conflicts = new Set();
  for (const r of data.rules) {
    if (r.status !== 'active') continue;
    check(Object.keys(r).every(k => ['id','file','paths','revision','status'].includes(k)) &&
      code(r.id) && code(r.revision) && concrete(r.file) && Array.isArray(r.paths) && r.paths.every(concrete));
    const row = { id: r.id, revision: r.revision, file: r.file, paths: [...new Set(r.paths)].sort() };
    const old = rows.get(r.id);
    if (old && JSON.stringify(old) !== JSON.stringify(row)) conflicts.add(r.id);
    rows.set(r.id, row);
  }
  for (const id of conflicts) rows.delete(id);
  return { rows: [...rows.values()], conflicts: [...conflicts].sort() };
}

function select({ scope = [], changed = [], renames = [], readOnly = [], named = [] }, product, modules, pilot) {
  const paths = new Map();
  function add(path, reason) {
    check(concrete(path));
    if (!paths.has(path)) paths.set(path, new Set());
    paths.get(path).add(reason);
  }
  for (const p of scope) add(p, '范围');
  for (const p of changed) add(p, '实际');
  for (const p of readOnly) add(p, '只读');
  for (const pair of renames) {
    check(Array.isArray(pair) && pair.length === 2);
    add(pair[0], '旧名');
    add(pair[1], '新名');
  }
  const mentions = new Map();
  for (const { id, mode } of named) {
    check(code(id) && modes.includes(mode));
    if (!mentions.has(id)) mentions.set(id, new Set());
    mentions.get(id).add(mode);
  }
  const items = [];
  const uncertain = [];
  for (const { id, revision, file, paths: targets } of product.rows) {
    const reasons = [];
    const explicit = mentions.get(id);
    if (explicit) reasons.push('点名');
    if (paths.has(file)) reasons.push('规则文件');
    for (const p of [file, ...targets]) {
      for (const reason of paths.get(p) ?? []) reasons.push(reason + ':' + p);
    }
    if (!reasons.length) continue;
    const readonly = readOnly.includes(file) || (reasons.length && reasons.every(reason => reason.startsWith('只读:')));
    const mode = readonly ? '只读' : explicit ? (explicit.size === 1 ? [...explicit][0] : '待核')
      : '待核';
    if (explicit?.size > 1 || (readonly && explicit?.has('改动'))) uncertain.push('product:' + id);
    items.push({ key: 'product:' + id, revision, file, mode, required: Boolean(explicit),
      reasons: [...new Set(reasons)].sort() });
    mentions.delete(id);
  }
  const hits = new Map();
  for (const p of paths.keys()) {
    const matches = modules.filter(m => m.paths.some(x => x.endsWith('/') ? p.startsWith(x) : p === x));
    if (matches.length > 1) uncertain.push(p);
    if (matches.length !== 1 || !scope.includes(p) || readOnly.includes(p)) continue;
    const { id } = matches[0];
    if (!hits.has(id)) hits.set(id, []);
    hits.get(id).push(p);
  }
  if (hits.size > 1) uncertain.push('interface-review');
  for (const [id, reasons] of hits) items.push({ key: 'specialty:' + id, revision: '1',
    file: 'specialties/' + pilot + '.json', mode: '待核', required: false, reasons: reasons.sort() });
  items.sort((a,b) => Number(b.required) - Number(a.required) || a.key.localeCompare(b.key, 'en'));
  return { items, conflicts: product.conflicts, missing: [...mentions.keys()].sort(), uncertain: uncertain.sort() };
}

// 每个已授权的调用方持有自己的读取器。最多保留 32 份成功结果。
export function createIndex(root) {
  const cache = new Map();
  const stats = { builds: 0, parses: 0, files: 0, bytes: 0 };
  function read(grant, task) {
    check(task && typeof task === 'object' && !Array.isArray(task));
    for (const k of Object.keys(task)) check(['scope','changed','readOnly','renames','named'].includes(k) && Array.isArray(task[k]));
    const { repo, role, author, setting, version, digest, specialty } = grant;
    check(typeof repo === 'string' && repo.length <= 160 && concrete(repo) && /^[\w.-]+\/[\w.-]+$/.test(repo) && code(role));
    const pilot = specialty === true && grant.workflow === 'task' && knowledgePilot(repo, setting);
    const allowed = grant.product === true && productAuthor(author);
    const file = allowed && join(realpathSync(root), 'knowledge.json');
    const sources = [];
    if (allowed) {
      check(code(version) && typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest));
      sources.push(file);
    }
    if (pilot) sources.push(toCardFile(repo), join(CARDS_DIR, 'specialties', pilot + '.json'));
    const signature = () => sources.map(stamp).join(',');
    const before = signature();
    const audience = hash(JSON.stringify([repo, role, allowed, pilot]));
    const key = JSON.stringify([audience, allowed && digest, allowed && version, task, before]);
    if (cache.has(key)) return cache.get(key);
    let product = { rows: [], conflicts: [] };
    if (allowed) {
      const raw = readFileSync(file);
      stats.files++;
      stats.bytes += raw.length;
      check(hash(raw) === digest);
      product = productRows(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)), grant);
      stats.parses++;
    }
    const data = pilot ? readSpecialty(repo) : null;
    if (pilot) {
      check(data);
      stats.files += 2;
      stats.bytes += sources.slice(-2).reduce((n,p) => n + statSync(p).size, 0);
      stats.parses += 2;
    }
    const result = select(task, product, data?.modules ?? [], pilot);
    check(signature() === before);
    const versionId = hash(JSON.stringify([audience, allowed && version, allowed && digest, data, result]));
    const value = freeze({ repo, audience, version: versionId, productVersion: allowed ? version : null, pilot: pilot || null, ...result });
    stats.builds++;
    if (cache.size >= 32) cache.delete(cache.keys().next().value);
    cache.set(key, value);
    return value;
  }
  return { read, stats };
}

function freeze(value) {
  if (value && typeof value === 'object') {
    for (const v of Object.values(value)) freeze(v);
    Object.freeze(value);
  }
  return value;
}

/** @param {{keys?: string[], offset?: number, limit?: number, version?: string}} [options] */
export function query(index, options = {}) {
  const { keys, offset = 0, limit = 64, version } = options;
  check(Number.isSafeInteger(offset) && offset >= 0 && offset <= index.items.length &&
    Number.isInteger(limit) && limit > 0 && limit <= 256 && (version === undefined || checkView({ version, audience: index.audience }, index)));
  const { items, ...meta } = index;
  if (keys !== undefined) {
    check(Array.isArray(keys) && keys.length > 0 && keys.length <= 256);
    const found = items.filter(i => keys.includes(i.key));
    check(found.length === new Set(keys).size);
    return { ...meta, items: found };
  }
  const page = items.slice(offset, offset + limit);
  const end = offset + page.length;
  return { ...meta, total: items.length, next: end < items.length ? end : null, items: page };
}

export function summary(index) {
  const { items, conflicts, missing, uncertain } = index;
  const required = items.filter(i => i.required).length;
  const header = n => '任务知识 ' + index.repo + ' ' + index.version +
    '\n总数' + items.length + ' 必读' + required + ' 已列' + n + ' 未列' + (items.length-n) +
    ' 冲突' + conflicts.length + ' 缺失' + missing.length + ' 待核线索' + uncertain.length +
    '\n完整取回 knowledge-index.mjs --json --offset 0 --version ' + index.version + '，按 next 续取；批量 --keys 来源:编号,...';
  const result = fitKnowledge(items, 2047, prefix => header(prefix.length) +
    prefix.map(item => '\n' + (item.required ? '必读' : '候选') + ' ' + item.mode + ' ' + item.key).join(''),
    { monotonic: true });
  if (!result) throw new RangeError('摘要标题超限');
  return result.text;
}

export function diffIndex(before, after) {
  check(before.repo === after.repo && before.audience === after.audience);
  const old = new Map(before.items.map(i => [i.key, JSON.stringify(i)]));
  const changed = [];
  for (const i of after.items) {
    if (old.get(i.key) !== JSON.stringify(i)) changed.push(i.key);
    old.delete(i.key);
  }
  return { changed, removed: [...old.keys()] };
}
