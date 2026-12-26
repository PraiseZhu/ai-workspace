// @ts-check
import { sectionText, splitSections, toScope } from './issue.mjs';
import { readSpecialty } from './repo-card.mjs';

// 只接受已展开的仓内相对文件名。目录线索以斜杠结尾，普通文件只认全等。
export function concrete(path) {
  return typeof path === 'string' && path.length <= 256 &&
    path.split('/').every(part => /^[\p{L}\p{N}_.-]+$/u.test(part) && !/^\.+$/.test(part));
}

export function recommend({ repo, version, workflow, scope, dependencies = [], peers = [], sources = {} }, cardsDir) {
  const data = readSpecialty(repo, cardsDir);
  const suggestions = [];
  const conflicts = [];
  const uncertain = [];
  const readOnly = [...new Set(dependencies)];
  const result = { suggestions, conflicts, uncertain, readOnly };
  if (!data || workflow !== 'task' || version !== data.version || !scope.length ||
      ![...scope, ...dependencies, ...peers, ...Object.keys(sources), ...Object.values(sources)].every(concrete)) {
    uncertain.push('unsupported-or-stale');
    return result;
  }
  for (const path of new Set(scope)) {
    if (peers.includes(path)) conflicts.push({ type: 'same-file', path });
    if (readOnly.includes(path)) conflicts.push({ type: 'read-only', path });
    const source = Object.hasOwn(sources, path) ? sources[path] : path;
    if (peers.some(peer => peer !== path && (Object.hasOwn(sources, peer) ? sources[peer] : peer) === source))
      conflicts.push({ type: 'shared-source', path, source });
    const hits = data.modules.filter(m => m.paths.some(p => p.endsWith('/') ? path.startsWith(p) : path === p));
    if (hits.length !== 1 || readOnly.includes(path)) {
      uncertain.push(path);
      continue;
    }
    const { paths, ...knowledge } = hits[0];
    const found = suggestions.find(s => s.id === knowledge.id);
    if (found) found.evidence.push(path);
    else suggestions.push({ ...knowledge, evidence: [path] });
  }
  if (suggestions.length > 1) conflicts.push({ type: 'interface-review', modules: suggestions.map(s => s.id) });
  return result;
}

const pilots = new Map([
  ['praisezhu/ai-workspace', 'workspace'],
  ['xindong/cindy-mivo-plugin', 'canvas'],
]);

function enabled(repo, setting) {
  const pilot = pilots.get(repo.toLowerCase());
  return pilot && (setting === pilot || setting === 'workspace,canvas');
}

// 只在真实入口显式传入开关。离线比较和旧调用者始终取原请求。
export function specialtySuffix({ repo, ref, body, cardsDir, setting }) {
  if (!enabled(repo, setting)) return '';
  let scope;
  try {
    const sections = splitSections(body);
    if (sections.filter(s => s.heading.startsWith('范围')).length !== 1) return '';
    scope = toScope(sectionText(sections, '范围'), ref).filter(concrete);
    if (!scope.length || scope.length > 200) return '';
  } catch {
    return '';
  }
  const { suggestions } = recommend({ repo, workflow: 'task', version: 1, scope }, cardsDir);
  if (!suggestions.length) return '';
  const lines = ['专业说明（仅供参考，不改变授权、负责人、范围或验收条件）'];
  if (suggestions.length > 1) lines.push('跨模块，接口边界需复核。');
  for (const m of suggestions) {
    lines.push(`【${m.id}】${m.responsibility}。接口：${m.interface}（${m.owner}）。`,
      `既有决定：${m.decision}。历史问题：${m.pitfall}。验证建议：${m.verify}。`);
  }
  const suffix = '\n\n' + lines.join('\n');
  return Buffer.byteLength(suffix) <= 2048 ? suffix : '';
}

// 验收记录只提供分类线索。只保留已知模块和问题类别，绝不复述原文。
export function specialtyProposal(record, setting) {
  const { repo, version, scope, verdict, notes, workflow } = record;
  if (typeof repo !== 'string' || !enabled(repo, setting) || verdict !== 'pass' ||
      !Array.isArray(scope) || scope.length > 200 || !Array.isArray(notes) ||
      !notes.every(note => typeof note === 'string')) return null;
  const { suggestions } = recommend({ repo, version, workflow, scope });
  if (suggestions.length !== 1) return null;
  const [module] = suggestions;
  const categories = [
    { kind: 'ownership', pattern: /归属|接管|重派/, proposal: '复核接管前后的归属，避免重复派发' },
    { kind: 'boundary', pattern: /接口|越界|跨模块/, proposal: '补充跨模块接口与只读边界的验证' },
    { kind: 'rollback', pattern: /回退|撤销|取消/, proposal: '对照撤销前后的状态，覆盖中途回退' },
  ];
  const hit = categories.find(({ pattern }) => notes.some(note => pattern.test(note)));
  if (!hit) return null;
  const { kind, proposal } = hit;
  return {
    fingerprint: `specialty-${pilots.get(repo.toLowerCase())}-v${version}-${module.id}-${kind}`,
    title: `专业候选：${module.responsibility}`, proposal,
  };
}
