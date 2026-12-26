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

const OPUS_56_RE = /(?:^|[^a-z0-9])(?:claude[-_.\s/]*)?opus[-_.\s/]*5[-_.\s]?6(?=$|[^0-9])|(?:^|[^a-z0-9])claude[-_.\s/]*5[-_.\s]?6[-_.\s/]*opus(?=$|[^0-9])/i;
const VIDEO_CLAUDE_RE = /claude|opus|sonnet|haiku/i;

export function isOpus56Model(model) {
  return typeof model === 'string' && OPUS_56_RE.test(model.trim());
}

export function isOpus56Candidate(candidate) {
  if (!candidate || typeof candidate !== 'object') return false;
  return isOpus56Model(candidate.model) || isOpus56Model(candidate.merged?.model);
}

export function hasOpus56Candidate(route) {
  return Array.isArray(route?.candidates) && route.candidates.some(isOpus56Candidate);
}

function isValidNonFallbackCandidate(candidate) {
  return Boolean(
    candidate &&
    typeof candidate === 'object' &&
    typeof candidate.agentKind === 'string' && candidate.agentKind.trim() &&
    typeof candidate.providerId === 'string' && candidate.providerId.trim() &&
    typeof candidate.model === 'string' && candidate.model.trim() &&
    candidate.tier !== 'fallback',
  );
}

function isForbiddenVideoCandidate(candidate) {
  return Boolean(
    candidate &&
    typeof candidate === 'object' &&
    (candidate.agentKind === 'cc' ||
      candidate.providerId === 'anthropic' ||
      VIDEO_CLAUDE_RE.test(String(candidate.model ?? '')) ||
      VIDEO_CLAUDE_RE.test(String(candidate.merged?.model ?? ''))),
  );
}

function eligible(route) {
  if (!route || typeof route !== 'object' || typeof route.id !== 'string' || !route.id.startsWith('praise-') || route.parent) {
    return false;
  }
  if (hasOpus56Candidate(route)) return false;
  if (!['praise-build', 'praise-decide'].includes(route.id)) return true;
  const first = route.candidates?.[0];
  return first?.agentKind === 'cc' && first.providerId === 'anthropic' && first.model === 'claude-opus-5-5';
}

export function eligibleVideoRoute(route) {
  return Boolean(
    route &&
    typeof route === 'object' &&
    typeof route.id === 'string' &&
    route.id.startsWith('video-') &&
    !route.parent &&
    !hasOpus56Candidate(route),
  );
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

export function sanitizeManagedBannedCandidates(config, { prefixes = ['praise-', 'video-'], managedIds = new Set() } = {}) {
  assertConfigShape(config);
  const routes = [...(config.routes ?? [])];
  const activePrefixes = prefixes.filter(p => typeof p === 'string' && p.length > 0);
  const isManagedId = id => typeof id === 'string' && (managedIds.has(id) || activePrefixes.some(p => id.startsWith(p)));
  /** @type {string[]} */
  const sanitized = [];
  /** @type {Array<{id: string, reason: string}>} */
  const blockedReasons = [];
  const seenBlocked = new Set();
  const block = (id, reason) => {
    const key = `${id}::${reason}`;
    if (!seenBlocked.has(key)) {
      seenBlocked.add(key);
      blockedReasons.push({ id, reason });
    }
  };
  for (let i = 0; i < routes.length; i++) {
    const live = routes[i];
    const id = live?.id;
    if (!isManagedId(id)) continue;
    if (!hasOpus56Candidate(live)) continue;
    const dupCount = routes.filter(r => r?.id === id).length;
    if (dupCount !== 1) {
      block(id, '存在重复路由 id 且含禁用 Opus 5.6 候选，无法安全自动迁移');
      continue;
    }
    if (live.parent) {
      block(id, '子路由（含 parent）含禁用 Opus 5.6 候选，无法安全自动迁移');
      continue;
    }
    const kept = live.candidates.filter(c => !isOpus56Candidate(c));
    if (kept.length === 0) {
      block(id, '移除禁用 Opus 5.6 候选后无剩余可用候选，无法安全自动迁移');
      continue;
    }
    if (id.startsWith('video-') && kept.some(isForbiddenVideoCandidate)) {
      block(id, '移除禁用 Opus 5.6 候选后剩余候选仍含视频路由禁用的 Claude / anthropic 来源，无法安全自动迁移');
      continue;
    }
    if (!kept.some(isValidNonFallbackCandidate)) {
      block(id, '移除禁用 Opus 5.6 候选后缺少有效非兜底候选，无法安全自动迁移');
      continue;
    }
    routes[i] = { ...live, candidates: kept };
    sanitized.push(id);
  }
  return {
    config: sanitized.length ? { ...config, routes } : config,
    changed: sanitized.length > 0,
    sanitized,
    blockedReasons,
  };
}

const VALID_HARNESSES = new Set(['acp', 'codex', 'pi', 'cc']);
const PLACEHOLDER_MODEL_RE = /^(?:unknown|null|undefined|auto|default|n\/a|-)$/;

function candidateIdentityIssue(candidate) {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return '候选不是有效对象，无法确定 model / harness 身份';
  }
  const rawHarness = typeof candidate.agentKind === 'string' ? candidate.agentKind.trim().toLowerCase() : '';
  const harness = rawHarness.replace(/^claude-code$/, 'cc').replace(/^(?:antigravity|agy)$/, 'acp');
  const rawModel = typeof candidate.model === 'string' ? candidate.model.trim().toLowerCase() : '';
  const model = rawModel === 'n/a' ? '' : rawModel.split('/').at(-1);
  const badHarness = !VALID_HARNESSES.has(harness);
  const badModel = !model || PLACEHOLDER_MODEL_RE.test(model);
  if (badHarness && badModel) return '候选缺少可识别的 model 与 harness 身份';
  if (badModel) return '候选缺少可识别的 model 身份';
  if (badHarness) return '候选缺少可识别的 harness 身份';
  return null;
}

function matchedOpus56Entries(candidates) {
  /** @type {Array<{field: string, value: string}>} */
  const matches = [];
  for (const c of candidates) {
    if (!c || typeof c !== 'object') continue;
    if (isOpus56Model(c.model)) matches.push({ field: 'model', value: String(c.model).trim() });
    if (isOpus56Model(c.merged?.model)) matches.push({ field: 'merged.model', value: String(c.merged.model).trim() });
  }
  return matches;
}

function matchedVideoClaudeEntries(candidates) {
  /** @type {Array<{field: string, value: string}>} */
  const matches = [];
  for (const c of candidates) {
    if (!c || typeof c !== 'object') continue;
    if (typeof c.model === 'string' && VIDEO_CLAUDE_RE.test(c.model)) {
      matches.push({ field: 'model', value: c.model.trim() });
    }
    if (typeof c.merged?.model === 'string' && VIDEO_CLAUDE_RE.test(c.merged.model)) {
      matches.push({ field: 'merged.model', value: c.merged.model.trim() });
    }
    if (c.providerId === 'anthropic') {
      matches.push({ field: 'providerId', value: 'anthropic' });
    }
    if (c.agentKind === 'cc') {
      matches.push({ field: 'agentKind', value: 'cc' });
    }
  }
  return matches;
}

export function auditManagedRoutes(config, { prefixes = ['praise-', 'video-'], expectedIds = [] } = {}) {
  assertConfigShape(config);
  const activePrefixes = prefixes.filter(p => typeof p === 'string' && p.length > 0);
  const isManagedId = id => typeof id === 'string' && activePrefixes.some(p => id.startsWith(p));
  const routes = config.routes ?? [];
  /** @type {Array<{id: string, parent: boolean, candidates: Array<{agentKind: string|null, providerId: string|null, model: string|null, effort: string|null, tier: string|null, merged: boolean}>}>} */
  const covered = [];
  /** @type {Array<{id: string, reason: string, models: string[], matches: Array<{field: string, value: string}>}>} */
  const forbiddenHits = [];
  /** @type {string[]} */
  const emptyRoutes = [];
  /** @type {Array<{id: string, index: number, reason: string}>} */
  const unverifiedRoutes = [];
  let unmanagedCount = 0;
  for (const route of routes) {
    const id = route?.id;
    if (!isManagedId(id)) {
      unmanagedCount += 1;
      continue;
    }
    const list = Array.isArray(route.candidates) ? route.candidates : [];
    covered.push({
      id,
      parent: Boolean(route.parent),
      candidates: list.map(c => ({
        agentKind: typeof c?.agentKind === 'string' ? c.agentKind : null,
        providerId: typeof c?.providerId === 'string' ? c.providerId : null,
        model: typeof c?.model === 'string' ? c.model : null,
        effort: typeof c?.effort === 'string' ? c.effort : null,
        tier: typeof c?.tier === 'string' ? c.tier : null,
        merged: Boolean(c?.merged),
      })),
    });
    if (list.length === 0) {
      emptyRoutes.push(id);
      continue;
    }
    for (let idx = 0; idx < list.length; idx++) {
      const issue = candidateIdentityIssue(list[idx]);
      if (issue) unverifiedRoutes.push({ id, index: idx, reason: issue });
    }
    const opus56Matches = matchedOpus56Entries(list);
    if (opus56Matches.length > 0) {
      forbiddenHits.push({
        id,
        reason: '受管路由包含禁用 Opus 5.6 候选',
        models: opus56Matches.map(m => `${m.field}:${m.value}`),
        matches: opus56Matches,
      });
    } else if (id.startsWith('video-')) {
      const videoClaudeMatches = matchedVideoClaudeEntries(list);
      if (videoClaudeMatches.length > 0) {
        forbiddenHits.push({
          id,
          reason: '视频路由包含禁用 Claude / anthropic 候选',
          models: videoClaudeMatches.map(m => `${m.field}:${m.value}`),
          matches: videoClaudeMatches,
        });
      }
    }
  }
  const coveredIds = new Set(covered.map(r => r.id));
  const missingExpected = expectedIds.filter(id => !coveredIds.has(id));
  return {
    ok: forbiddenHits.length === 0 && emptyRoutes.length === 0 && unverifiedRoutes.length === 0 && missingExpected.length === 0,
    covered,
    forbiddenHits,
    emptyRoutes,
    unverifiedRoutes,
    missingExpected,
    unmanagedCount,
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
      'sync/video-routes.json', 'sync/route-guard.mjs', 'sync/apply-model-groups.mjs') !== 0) {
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
