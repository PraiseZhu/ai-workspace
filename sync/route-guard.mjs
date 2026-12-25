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
export const STATE_SUFFIX = '.workspace-routes';
const digest = value => fingerprint(JSON.stringify(value, (_, v) =>
  v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(key => [key, v[key]])) : v));
const pick = (route, keys) => Object.fromEntries(keys.filter(k => Object.hasOwn(route, k)).map(k => [k, route[k]]));
const marks = route => groups.map(keys => digest(pick(route, keys)));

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

export function planRoutes(config, desired, stateText = null) {
  if (!config || typeof config !== 'object' || Array.isArray(config) ||
      ('routes' in config && !Array.isArray(config.routes))) {
    throw new Error('路由文件结构异常，不覆盖');
  }
  const routes = [...(config.routes ?? [])];
  const state = readRouteState(stateText);
  const managed = { ...state.managed };
  const added = [], drift = [], blocked = [];
  const updates = {};
  for (const route of desired) {
    const { id } = route;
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
    if (!baseline || matches.length !== 1 || live.parent) {
      if (matches.length !== 1 || digest(live) !== digest(route)) drift.push(id);
      continue;
    }
    const current = marks(live), target = marks(route);
    const next = { ...live };
    const changed = [];
    for (const [i, keys] of groups.entries()) {
      if (current[i] !== baseline[i]) {
        if (!drift.includes(id)) drift.push(id);
      } else if (target[i] !== current[i]) {
        copyGroup(next, route, keys);
        changed.push(i);
      }
    }
    if (changed.length) {
      routes[routes.indexOf(live)] = next;
      updates[id] = changed;
      managed[id] = baseline.map((hash, i) => changed.includes(i) ? target[i] : hash);
    }
  }
  if (added.length && routes.filter(r => !r?.parent).length > 32) {
    throw new Error('合并后路由超过 Cindy 上限 32，不覆盖');
  }
  const changed = added.length > 0 || Object.keys(updates).length > 0;
  return {
    config: changed ? { ...config, routes } : config, changed, drift, blocked, added, updates, managed,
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
    .map(r => [r.id, digest(r)]));
}

export function undoRoutes(config, saved, state) {
  const routes = [];
  const managed = { ...state.managed };
  for (const route of config.routes) {
    const id = route?.id;
    if (typeof id !== 'string' || !id.startsWith('praise-') || route.parent ||
        config.routes.filter(r => r?.id === id).length !== 1) {
      routes.push(route);
      continue;
    }
    if (saved.receipt[id] === digest(route)) {
      delete managed[id];
      continue;
    }
    const next = { ...route };
    const current = marks(route);
    for (const index of saved.updates[id] ?? []) {
      if (current[index] !== managed[id][index]) continue;
      const prior = saved.previous[id];
      const candidate = { ...next };
      copyGroup(candidate, prior, groups[index]);
      if (!eligible(candidate)) continue;
      copyGroup(next, prior, groups[index]);
      managed[id][index] = marks(prior)[index];
    }
    routes.push(next);
  }
  return { config: { ...config, routes }, managed, changed: digest(routes) !== digest(config.routes) };
}
