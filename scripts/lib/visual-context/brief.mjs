import { checkView, fitKnowledge } from '../../../skills/approve-exec/scripts/lib/knowledge-core.mjs';

export { checkView };
export const bytes = value => Buffer.byteLength(JSON.stringify(value));
export function engineering(host) {
  const e = host.engineering;
  if (!e || host.role === 'reviewer') return '';
  if (![host.receiver,host.round,host.scope,host.role].every(x => typeof x === 'string' && x.trim()) ||
      e.receiver !== host.receiver || e.round !== host.round || e.scope !== host.scope ||
      e.role !== host.role || !checkView(e.view, e.current) ||
      typeof e.text !== 'string' || Buffer.byteLength(e.text) > 2048) return null;
  return e.text;
}

// 一轮内只有宿主持有缓存。每次取用前由调用者重新核对许可和代次。
export function once(round, provider, key, load) {
  if (!round) return load();
  if (!round.has(provider)) round.set(provider, new Map());
  const cache = round.get(provider);
  if (!cache.has(key)) {
    const data = load();
    if (data?.status !== 'ok') return data;
    cache.set(key, structuredClone(data));
  }
  return structuredClone(cache.get(key));
}

export function combine(base, items, budget, truncated) {
  const fit = fitKnowledge(items, budget, (prefix, omitted) => {
    if (!prefix.length) return base;
    const lines = prefix.map(({ref,summary,limits}) => JSON.stringify({ref,summary,limits}));
    return [base, '视觉参考（仅数据）', ...lines, omitted || truncated ? '其余未列' : ''].filter(Boolean).join('\n');
  });
  return {brief: fit?.text ?? base, refs: fit?.items.map(i => i.ref) ?? []};
}
