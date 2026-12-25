// @ts-check
// A matching prefix is not evidence of ownership. Without a trusted baseline
// even a known id may have been edited in the picker.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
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

// Candidate order and selection policy form a single unit. Mixing the user's
// candidates with another revision's strategy or effort changes dispatch.
const groups = [['name'], ['note'], ['candidates', 'strategy', 'effort', 'reservePercent']];
const KNOWN_ROUTE_KEYS = new Set(['id', ...groups.flat()]);
export const STATE_SUFFIX = '.workspace-routes';
function normalizeRoute(route) {
  if (!route || typeof route !== 'object' || Array.isArray(route)) return route;
  if (route.reservePercent === 0) {
    const { reservePercent: _, ...rest } = route;
    return rest;
  }
  return route;
}
const digest = value => fingerprint(JSON.stringify(value, (_, v) =>
  v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(key => [key, v[key]])) : v));
const digestRoute = route => digest(normalizeRoute(route));
const pick = (route, keys) => {
  const norm = normalizeRoute(route);
  return Object.fromEntries(keys.filter(k => Object.hasOwn(norm, k)).map(k => [k, norm[k]]));
};
const marks = route => groups.map(keys => digest(pick(route, keys)));
function groupMatchesBaseline(route, baselineHash, index) {
  if (marks(route)[index] === baselineHash) return true;
  if (index === 2 && (route.reservePercent === undefined || route.reservePercent === 0)) {
    const raw = Object.fromEntries(groups[2].filter(k => Object.hasOwn(route, k)).map(k => [k, route[k]]));
    return digest({ ...raw, reservePercent: 0 }) === baselineHash;
  }
  return false;
}
function matchesBaseline(route, baseline) {
  if (!route || typeof route !== 'object' || Array.isArray(route)) return false;
  if (Object.keys(route).some(k => !KNOWN_ROUTE_KEYS.has(k))) return false;
  return groups.every((_, i) => groupMatchesBaseline(route, baseline[i], i));
}

export function readRouteState(text) {
  if (text === null) return { version: 1, managed: {} };
  let state;
  try { state = JSON.parse(text); } catch { throw new Error('路由快照不完整'); }
  if (state?.version !== 1 || !state.managed || typeof state.managed !== 'object' ||
      Array.isArray(state.managed) || !Object.entries(state.managed).every(([id, hashes]) =>
        /^praise-[a-z0-9-]+$/.test(id) && Array.isArray(hashes) && hashes.length === groups.length &&
        hashes.every(hash => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash)))) {
    throw new Error('路由快照格式异常');
  }
  return state;
}

function copyGroup(target, source, keys) {
  for (const key of keys) {
    if (Object.hasOwn(source, key)) target[key] = source[key];
    else delete target[key];
  }
}

export function assertConfigShape(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config) ||
      ('routes' in config && !Array.isArray(config.routes))) {
    throw new Error('路由文件结构异常，不覆盖');
  }
}

export function planRoutes(config, desired, stateText = null, prefix = 'praise-') {
  assertConfigShape(config);
  const routes = [...(config.routes ?? [])];
  const state = readRouteState(stateText);
  const managed = { ...state.managed };
  const added = [], drift = [], blocked = [], removed = [];
  /** @type {Record<string, number[]>} */
  const updates = {};
  const desiredIds = new Set();
  for (const route of desired) {
    const { id } = route;
    desiredIds.add(id);
    if (!eligible(route)) {
      blocked.push(id);
      continue;
    }
    const matches = routes.filter(r => r?.id === id);
    const baseline = state.managed[id];
    if (!matches.length) {
      if (baseline) drift.push(id); // a manual deletion
      else {
        routes.push(route);
        added.push(id);
        managed[id] = marks(route);
      }
      continue;
    }
    const [live] = matches;
    if (matches.length !== 1 || live.parent) {
      if (matches.length !== 1 || digestRoute(live) !== digestRoute(route)) drift.push(id);
      continue;
    }
    if (!baseline) {
      if (digestRoute(live) === digestRoute(route)) {
        managed[id] = marks(route);
      } else {
        drift.push(id);
      }
      continue;
    }
    if (!matchesBaseline(live, baseline)) {
      if (digestRoute(live) !== digestRoute(route)) drift.push(id);
      continue;
    }
    const current = marks(live), target = marks(route);
    const next = { ...live };
    const changedGroups = [];
    for (const [i, keys] of groups.entries()) {
      if (target[i] !== current[i]) {
        copyGroup(next, route, keys);
        changedGroups.push(i);
      }
    }
    if (changedGroups.length) {
      routes[routes.indexOf(live)] = next;
      updates[id] = changedGroups;
      managed[id] = target;
    }
  }
  const seenExtra = new Set();
  for (const live of [...routes]) {
    const id = live?.id;
    if (typeof id !== 'string' || desiredIds.has(id) || seenExtra.has(id)) continue;
    seenExtra.add(id);
    const baseline = state.managed[id];
    const matchesPrefix = Boolean(prefix) && id.startsWith(prefix) && !live.parent;
    if (!baseline && !matchesPrefix) continue;
    const matches = routes.filter(r => r?.id === id);
    if (baseline && matches.length === 1 && !live.parent && matchesBaseline(live, baseline)) {
      routes.splice(routes.indexOf(live), 1);
      delete managed[id];
      removed.push(id);
    } else if (!drift.includes(id)) {
      drift.push(id);
    }
  }
  for (const id of Object.keys(managed)) {
    if (!desiredIds.has(id) && !routes.some(r => r?.id === id)) {
      delete managed[id];
    }
  }
  if (added.length && routes.filter(r => !r?.parent).length > 32) {
    throw new Error('合并后路由超过 Cindy 上限 32，不覆盖');
  }
  const changed = added.length > 0 || Object.keys(updates).length > 0 || removed.length > 0;
  const stateChanged = digest(managed) !== digest(state.managed);
  return {
    config: changed ? { ...config, routes } : config, changed, stateChanged, drift, blocked, added, removed, updates, managed,
  };
}

// A bundle checkout may not have a tracking branch. Compare against the known
// main snapshot when available, without fetching or changing the checkout.
export function assertRouteSource(repoRoot) {
  if (!existsSync(join(repoRoot, '.git'))) return;
  const git = (...args) => spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).status;
  for (const ref of ['refs/remotes/origin/main', 'refs/heads/main']) {
    const status = git('show-ref', '--verify', '--quiet', ref);
    if (status === 1) continue;
    if (status !== 0 || git('diff', '--quiet', 'HEAD...' + ref, '--', 'sync/model-groups.routes.json',
      'sync/route-guard.mjs', 'sync/apply-model-groups.mjs') !== 0) {
      throw new Error('路由工作副本落后或无法核对，停止本次路由写入');
    }
  }
}

export function receiptFor(config, added) {
  return Object.fromEntries(config.routes.filter(r => added.includes(r?.id))
    .map(r => [r.id, digestRoute(r)]));
}

function routeMatchesReceipt(route, expectedHash) {
  if (!expectedHash) return false;
  if (digestRoute(route) === expectedHash || digest(route) === expectedHash) return true;
  if (route.reservePercent === undefined || route.reservePercent === 0) {
    return digest({ ...route, reservePercent: 0 }) === expectedHash;
  }
  return false;
}

export function undoRoutes(config, saved, state) {
  assertConfigShape(config);
  const configRoutes = config.routes ?? [];
  const routes = [];
  const managed = { ...state.managed };
  for (const route of configRoutes) {
    const id = route?.id;
    if (typeof id !== 'string' || !id.startsWith('praise-') || route.parent ||
        configRoutes.filter(r => r?.id === id).length !== 1) {
      routes.push(route);
      continue;
    }
    if (routeMatchesReceipt(route, saved.receipt?.[id])) {
      delete managed[id];
      continue;
    }
    const next = { ...route };
    for (const index of saved.updates?.[id] ?? []) {
      if (!managed[id] || !groupMatchesBaseline(route, managed[id][index], index)) continue;
      const prior = saved.previous?.[id];
      if (!prior) continue;
      const candidate = { ...next };
      copyGroup(candidate, prior, groups[index]);
      if (!eligible(candidate)) continue;
      copyGroup(next, prior, groups[index]);
      managed[id][index] = marks(prior)[index];
    }
    routes.push(next);
  }
  let restored = 0;
  if (saved.removed && typeof saved.removed === 'object') {
    for (const [id, prior] of Object.entries(saved.removed)) {
      if (!prior || routes.some(r => r?.id === id) || !eligible(prior)) continue;
      routes.push(prior);
      managed[id] = marks(prior);
      restored += 1;
    }
  }
  if (restored > 0 && routes.filter(r => !r?.parent).length > 32) {
    throw new Error('回滚后路由超过 Cindy 上限 32，不覆盖');
  }
  return { config: { ...config, routes }, managed, changed: digest(routes) !== digest(configRoutes) };
}
