// @ts-check
// 刷新材料只从原派工方的本机记录取。GitHub 和交接正文只提供待核事实。
import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { localKnowledge } from './knowledge-delivery.mjs';
import { createIndex } from './knowledge-index.mjs';
import { knowledgePilot, productAuthor, readSpecialty } from './repo-card.mjs';
import { concrete } from './specialty.mjs';
import { parseIssueRef, sectionText, splitSections, toScope } from './issue.mjs';
import { readIssue, readPrFileEntries } from './github.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const unique = paths => [...new Set(paths)].sort();
function requireValid(ok) {
  if (!ok) throw new Error('任务知识来源、权限或版本待核');
}

export function createRefresh() {
  let reader, root, lastIndex, data;
  return function refresh({ record, repo, ref, author, role, setting, scope, entries, head, pr, upstream,
    now = Date.now() }) {
    const { baseline, release, knowledge: k, opening } = record;
    requireValid(digest(baseline?.source) && digest(baseline.version) && sha(head) &&
      Number.isSafeInteger(pr) && pr > 0 && k.ref === ref && k.repo === repo && k.newTask === true &&
      productAuthor(author) && k.author === author && knowledgePilot(repo, setting) &&
      ['lead', 'acceptance'].includes(role) && release.status === 'active' &&
      sha(release.merged) && release.installed === release.merged && sha(release.reviewed) &&
      release.reviewed === release.head && Number.isFinite(Date.parse(release.expires)) &&
      Date.parse(release.expires) > now);
    const access = k.roles?.[role];
    const original = opening?.roles?.[role];
    requireValid(opening?.author === author && opening.ref === ref &&
      hash(opening.named ?? []) === hash(k.named ?? []) &&
      hash(opening.readOnly ?? []) === hash(k.readOnly ?? []));
    const product = access?.product === true, specialty = access?.specialty === true;
    requireValid((!product || original?.product === true) && (!specialty || original?.specialty === true) &&
      (product || specialty) && (!product || isAbsolute(k.root)) &&
      (product || !k.named?.length) && scope.length && scope.length <= 200 && scope.every(concrete));
    const files = entries.map(f => {
      requireValid(concrete(f.filename) && (!f.previous_filename || concrete(f.previous_filename)) &&
        (f.status !== 'renamed' || f.previous_filename));
      return [f.filename, f.previous_filename ?? null, f.status, f.sha];
    }).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    const changed = unique(files.flatMap(([p, old]) => old ? [p, old] : [p]));
    const task = { scope: unique(scope), changed, readOnly: k.readOnly ?? [], named: k.named ?? [],
      renames: files.filter(f => f[1]).map(([p, old]) => [old, p]) };
    if (!reader || root !== k.root) {
      root = k.root;
      reader = createIndex(root);
    }
    const grant = { repo, author, role, setting, workflow: 'task', product, specialty,
      version: k.version, digest: k.digest };
    const index = reader.read(grant, task);
    if (lastIndex !== index) {
      data = specialty ? readSpecialty(repo) : null;
      lastIndex = index;
    }
    const source = hash([repo, product && k.version, product && k.digest, data]);
    requireValid(source === release.source && (!specialty || data) && reader.read(grant, task) === index &&
      !index.missing.length && !index.conflicts.length);
    const boundary = hash([ref, repo, author, role, product, specialty, setting, task.readOnly, task.named]);
    const items = {};
    for (const item of index.items) {
      const module = data?.modules.find(m => 'specialty:' + m.id === item.key);
      const relevant = files.filter(([p, old]) => item.reasons.some(r =>
        [p, old].some(path => path && (r === path || r.endsWith(':' + path)))));
      items[hash(item.key)] = hash([item, module, relevant, boundary]);
    }
    const version = hash([baseline.source, baseline.version, boundary, release.head, release.merged, source, index.version, task, files, upstream, pr, head]);
    const before = record.previous?.[role];
    if (before) requireValid(before.ok === true && digest(before.version) && before.items && !Array.isArray(before.items) &&
      Object.entries(before.items).every(([key, value]) => digest(key) && digest(value)));
    const prior = before?.items ?? {};
    const affected = unique([...Object.keys(items), ...Object.keys(prior)])
      .filter(key => items[key] !== prior[key]);
    requireValid(affected.every(digest));
    const pending = index.uncertain.length || affected.length || baseline.source !== source ||
      (before ? before.version !== version : product || index.items.length > 0);
    const ok = !pending || record.confirmed?.[role] === version;
    return { ok, baseline: { source: baseline.source, version: baseline.version }, source, version,
      items, affected, uncertain: index.uncertain.length, parses: reader.stats.parses };
  };
}

const refresh = createRefresh();
export function reviewKnowledge({ file, ref, author, role, head, pr, upstream, body, entries }) {
  const { repo } = parseIssueRef(ref);
  const setting = process.env.APPROVE_EXEC_SPECIALTY;
  if (file === undefined || !setting) return null;
  const manifest = localKnowledge(file);
  const record = manifest?.tasks?.[ref];
  requireValid(record && record.pr === pr && sha(upstream) && entries.length > 0);
  const sections = splitSections(body);
  requireValid(sections.filter(s => s.heading.startsWith('范围')).length === 1);
  const scope = toScope(sectionText(sections, '范围'), ref).filter(concrete);
  const result = refresh({ record, ref, repo, author, role, head, pr, upstream, scope, entries, setting });
  requireValid(hash(localKnowledge(file)) === hash(manifest));
  return { result, record, scope };
}

export function mergedKnowledge(gh, merged, file) {
  if (file === undefined || !process.env.APPROVE_EXEC_SPECIALTY) return [];
  const manifest = localKnowledge(file);
  requireValid(manifest?.tasks && Object.keys(manifest.tasks).length);
  const rows = [];
  for (const [item, record] of Object.entries(manifest.tasks)) {
    const { repo, number } = parseIssueRef(item);
    const pr = record.pr;
    requireValid(Number.isSafeInteger(pr) && pr > 0);
    const entry = merged.find(m => m.item === item && m.ref === repo + '#' + pr);
    requireValid(entry && sha(entry.head));
    const pull = gh(['api', 'repos/' + repo + '/pulls/' + pr]);
    requireValid(pull.merged_at && pull.head.sha === entry.head);
    const entries = readPrFileEntries(gh, repo, pr);
    requireValid(entries.length === pull.changed_files);
    const issue = readIssue(gh, repo, number);
    const author = issue.user.login;
    requireValid(productAuthor(pull.user.login));
    const checked = reviewKnowledge({ file, ref: item, author, role: 'acceptance', head: entry.head,
      pr, upstream: pull.base.sha, body: issue.body, entries });
    if (!checked?.result.ok) throw new Error('交接前复核受影响项 ' + JSON.stringify(checked?.result));
    rows.push({ ...checked, item, pr, head: entry.head, author, repo, issue: number,
      paths: unique(entries.flatMap(f => [f.filename, f.previous_filename].filter(Boolean))) });
  }
  requireValid(hash(localKnowledge(file)) === hash(manifest));
  return rows;
}

export function knowledgeLines(rows) {
  return rows.map(({ result: r, record, item, head }) =>
    '任务索引 ' + hash([item, head]) + ' 基准 ' + r.baseline.source + '/' + r.baseline.version +
    ' 当前 ' + r.source + '/' + r.version + ' 受影响 ' + r.affected.length +
    ' 候选依据 ' + hash(record.facts ?? []));
}
