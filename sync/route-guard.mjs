// A matching prefix is not evidence of ownership. Without a trusted baseline
// even a known id may have been edited in the picker.
import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';

export function fingerprint(text) {
  return text === null ? 'missing' : createHash('sha256').update(text).digest('hex');
}

function eligible(route) {
  if (!route.id.startsWith('praise-') || route.parent) return false;
  if (!['praise-build', 'praise-decide'].includes(route.id)) return true;
  const first = route.candidates?.[0];
  return first?.agentKind === 'cc' && first.providerId === 'anthropic' &&
    first.model === 'claude-opus-5-5' && !route.candidates.some(c => c.model === 'claude-opus-5-6');
}

export function planRoutes(config, desired) {
  if (!config || typeof config !== 'object' || Array.isArray(config) ||
      ('routes' in config && !Array.isArray(config.routes))) {
    throw new Error('路由文件结构异常，不覆盖');
  }
  const before = config.routes ?? [];
  const additions = [];
  const drift = [];
  const blocked = [];
  for (const route of desired) {
    if (!eligible(route)) {
      blocked.push(route.id);
      continue;
    }
    const matches = before.filter(r => r?.id === route.id);
    if (!matches.length) additions.push(route);
    else if (matches.length !== 1 || !isDeepStrictEqual(matches[0], route)) drift.push(route.id);
  }
  const routes = [...before, ...additions];
  if (additions.length && routes.filter(r => !r?.parent).length > 32) {
    throw new Error('合并后路由超过 Cindy 上限 32，不覆盖');
  }
  return {
    config: additions.length ? { ...config, routes } : config,
    changed: additions.length > 0, drift, blocked,
    added: additions.map(r => r.id),
  };
}
