// @ts-check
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
