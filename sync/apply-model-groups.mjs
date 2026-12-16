#!/usr/bin/env node
/**
 * apply-model-groups.mjs — write the shared Cindy smart routes (`praise-*`) into this device's model-groups.json.
 *
 * Definition: sync/model-groups.routes.json (single source). Cindy keeps smart routes per device in
 * `<Cindy data dir>/owners/<owner>/model-groups.json` and re-reads the file when it changes, so writing it is enough.
 *
 * Merge rules (per target file):
 *   - this device's definition routes go first, in definition order (the Cindy model picker lists routes in file
 *     order, so `praise-decide` sits at the top; 2026-12-05 user request); same id = overwrite;
 *   - other `praise-` routes (dropped from the definition or not meant for this device) are removed;
 *   - every other route follows in its original order, and every other top-level field (Lead Agent, sourceRoutes,
 *     hiddenAuto, ...) stays as is.
 * Nothing is written when the routes are already equal, so a second run leaves the file byte-for-byte unchanged.
 * Before overwriting an existing file a copy is kept next to it as `model-groups.json.bak-<time>`.
 *
 * CLI: node sync/apply-model-groups.mjs [--device <name>] [--dry-run] [--json] [--file <model-groups.json>]
 * Device: --device > FLEET_SELF_ID > hostname (see `devices[].hostnames` in the definition). Unknown device = skip.
 */

import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { homedir, hostname } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = resolve(HERE, '..');
export const ROUTES_FILE_REL = 'sync/model-groups.routes.json';
export const MODEL_GROUPS_FILE = 'model-groups.json';
export const LOCAL_VALUES_ENV = 'AI_WORKSPACE_LOCAL_VALUES';

const PLACEHOLDER_RE = /^<(device-id|owner-id):([a-z0-9_-]+)>$/i;
const ANY_PLACEHOLDER_RE = /^<[^<>]+>$/;
const PLACEHOLDER_SECTIONS = {
  'device-id': 'device_ids',
  'owner-id': 'owner_ids',
};

// Cindy limits (makecindy/cindy apps/desktop/src/shared/modelGroups.ts MODEL_GROUP_LIMITS): over the limit Cindy
// silently truncates, so refuse instead.
const LIMITS = { routes: 32, candidates: 16, id: 64, name: 40 };
// Route strategies Cindy accepts (manage_custom_routes `strategy` enum).
const STRATEGIES = ['expiring', 'order', 'rotate', 'cheapest', 'drain', 'headroom', 'weighted'];

// Cindy data dir names under the platform's app-data base; the first one is the usual name on that platform.
const APP_DIR_NAMES = {
  darwin: ['Cindy', 'CindyGlobal'],
  win32: ['CindyGlobal', 'Cindy'],
  linux: ['CindyGlobal', 'Cindy'],
};

// helpers

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export function localValuesPath({ env = process.env, homeDir = homedir() } = {}) {
  return env?.[LOCAL_VALUES_ENV] || join(homeDir, '.config', 'ai-workspace', 'local-values.json');
}

export function readLocalValues({ env = process.env, homeDir = homedir() } = {}) {
  const path = localValuesPath({ env, homeDir });
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    throw new Error(
      `缺本机配置 ${path}（${err.code || err.message}）：apply-model-groups 需要 owner_ids、device_ids 才能运行，不按占位值写路由`,
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`本机配置 ${path} 不是合法 JSON（${err.message}）`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`本机配置 ${path} 顶层必须是 JSON 对象`);
  }
  return { path, values: parsed };
}

function resolvePlaceholderValue(raw, fieldLabel, getLoaded) {
  if (typeof raw !== 'string') return raw;
  const trimmed = raw.trim();
  const match = PLACEHOLDER_RE.exec(trimmed);
  if (!match) {
    if (ANY_PLACEHOLDER_RE.test(trimmed)) {
      throw new Error(`routes 定义包含未识别的占位值：${fieldLabel}`);
    }
    return raw;
  }
  const section = PLACEHOLDER_SECTIONS[match[1].toLowerCase()];
  const key = match[2];
  const { path, values } = getLoaded();
  const resolved = values?.[section]?.[key];
  if (typeof resolved !== 'string' || !resolved.trim() || ANY_PLACEHOLDER_RE.test(resolved.trim())) {
    throw new Error(`本机配置 ${path} 缺 ${section}.${key}（用于 ${fieldLabel}）`);
  }
  return resolved.trim();
}

export function resolveRoutesSpec(rawSpec, { env = process.env, homeDir = homedir(), localValues = null } = {}) {
  const spec = structuredClone(rawSpec);
  let loaded = localValues ? { path: '<memory>', values: localValues } : null;
  const getLoaded = () => {
    if (!loaded) loaded = readLocalValues({ env, homeDir });
    return loaded;
  };
  if (spec.ownerId !== undefined) {
    spec.ownerId = resolvePlaceholderValue(spec.ownerId, 'ownerId', getLoaded);
  }
  if (spec.cindyDevices && typeof spec.cindyDevices === 'object') {
    for (const [devName, id] of Object.entries(spec.cindyDevices)) {
      spec.cindyDevices[devName] = resolvePlaceholderValue(id, `cindyDevices.${devName}`, getLoaded);
    }
  }
  return spec;
}

export function loadRoutesSpec(
  repoRoot = DEFAULT_REPO_ROOT,
  { env = process.env, homeDir = homedir(), localValues = null, resolveLocalValues = true } = {},
) {
  const raw = JSON.parse(readFileSync(join(repoRoot, ROUTES_FILE_REL), 'utf8'));
  return resolveLocalValues ? resolveRoutesSpec(raw, { env, homeDir, localValues }) : raw;
}

/** Structural checks on the definition; throws with the offending route / source named. */
export function validateRoutesSpec(spec) {
  const prefix = spec.routeIdPrefix;
  if (!prefix) throw new Error('routes 定义缺 routeIdPrefix');
  if (typeof spec.ownerId !== 'string' || !spec.ownerId.trim() || ANY_PLACEHOLDER_RE.test(spec.ownerId.trim())) {
    throw new Error('routes 定义的 ownerId 缺失或仍为占位值');
  }
  for (const [devName, devId] of Object.entries(spec.cindyDevices || {})) {
    if (typeof devId !== 'string' || !devId.trim() || ANY_PLACEHOLDER_RE.test(devId.trim())) {
      throw new Error(`routes 定义的 cindyDevices.${devName} 缺失或仍为占位值`);
    }
  }
  const ids = new Set();
  for (const route of spec.routes || []) {
    if (!route.id?.startsWith(prefix)) throw new Error(`路由 id 必须以 ${prefix} 开头：${route.id}`);
    if (route.id.length > LIMITS.id) throw new Error(`路由 id 超过 ${LIMITS.id} 字：${route.id}`);
    if (!route.name || route.name.length > LIMITS.name) throw new Error(`路由名为空或超过 ${LIMITS.name} 字：${route.id}`);
    if (ids.has(route.id)) throw new Error(`路由 id 重复：${route.id}`);
    ids.add(route.id);
  }
  for (const route of spec.routes || []) {
    const candidates = resolveCandidates(spec, route);
    if (candidates.length === 0) throw new Error(`路由没有来源：${route.id}`);
    if (candidates.length > LIMITS.candidates) throw new Error(`路由来源超过 ${LIMITS.candidates} 个：${route.id}`);
    for (const c of candidates) {
      if (!['cc', 'codex', 'pi', 'acp'].includes(c.agentKind)) throw new Error(`未知 agentKind ${c.agentKind}：${route.id}`);
      if (!c.providerId || !c.model) throw new Error(`来源缺 providerId 或 model：${route.id}`);
      if (c.at && !spec.cindyDevices?.[c.at]) throw new Error(`来源的 at 不在 cindyDevices 里：${c.at}（${route.id}）`);
    }
  }
  for (const [id, strategy] of Object.entries(spec.autoStrategy || {})) {
    if (!id.startsWith('auto:')) throw new Error(`autoStrategy 只管 auto: 开头的合并供应商路由：${id}`);
    if (!STRATEGIES.includes(strategy)) throw new Error(`autoStrategy 的选法未知：${id}=${strategy}`);
  }
  for (const [name, dev] of Object.entries(spec.devices || {})) {
    if (dev.cindyDevice && !spec.cindyDevices?.[dev.cindyDevice]) {
      throw new Error(`设备 ${name} 的 cindyDevice 不在 cindyDevices 里：${dev.cindyDevice}`);
    }
    if (dev.routes !== 'all') {
      for (const id of dev.routes || []) if (!ids.has(id)) throw new Error(`设备 ${name} 引用了不存在的路由：${id}`);
    }
  }
  return true;
}

function resolveCandidates(spec, route) {
  if (!route.candidatesFrom) return route.candidates || [];
  const base = (spec.routes || []).find((r) => r.id === route.candidatesFrom);
  if (!base || base.candidatesFrom) throw new Error(`candidatesFrom 指向的路由不存在或也是引用：${route.id}`);
  return base.candidates || [];
}

/**
 * Routes as they are stored on one device: `at` becomes `agentDeviceId`, except when the source runs on that device
 * itself; sources whose provider the device forbids are dropped (a route left without sources is dropped too).
 */
export function selectRoutesForDevice(spec, deviceName) {
  const dev = spec.devices?.[deviceName];
  if (!dev) throw new Error(`routes 定义里没有设备：${deviceName}`);
  const selfCindyId = dev.cindyDevice ? spec.cindyDevices[dev.cindyDevice] : null;
  const forbidden = new Set(dev.forbiddenProviders || []);
  const wanted = dev.routes === 'all' ? null : new Set(dev.routes || []);
  const out = [];
  for (const route of spec.routes || []) {
    if (wanted && !wanted.has(route.id)) continue;
    const candidates = resolveCandidates(spec, route)
      .filter((c) => !forbidden.has(c.providerId))
      .map((c) => {
        const agentDeviceId = c.at ? spec.cindyDevices[c.at] : null;
        return {
          agentKind: c.agentKind,
          providerId: c.providerId,
          model: c.model,
          ...(agentDeviceId && agentDeviceId !== selfCindyId ? { agentDeviceId } : {}),
          ...(c.effort ? { effort: c.effort } : {}),
        };
      });
    if (candidates.length === 0) continue;
    out.push({
      id: route.id,
      name: route.name,
      strategy: route.strategy,
      candidates,
      ...(route.effort ? { effort: route.effort } : {}),
    });
  }
  return out;
}

/**
 * Strategy of Cindy's auto-merged provider routes (`auto:*`, e.g. `auto:anthropic`) for one device, or null.
 * Only devices that take every route (`routes: "all"`) get it, so the two lead machines pick the same way.
 */
export function selectAutoStrategyForDevice(spec, deviceName) {
  const dev = spec.devices?.[deviceName];
  if (!dev || dev.routes !== 'all' || !spec.autoStrategy) return null;
  return { ...spec.autoStrategy };
}

/**
 * Pure merge of one parsed model-groups.json with this device's routes. `autoStrategy` (optional) sets those
 * `auto:*` keys in the file's `autoStrategy`; keys it does not name stay as they are.
 */
export function mergeModelGroups(existing, routes, prefix, autoStrategy = null) {
  const base = existing && typeof existing === 'object' && !Array.isArray(existing) ? existing : {};
  const before = Array.isArray(base.routes) ? base.routes : [];
  const next = [...routes];
  for (const route of before) {
    const id = route && typeof route === 'object' ? route.id : undefined;
    if (typeof id === 'string' && id.startsWith(prefix)) continue;
    next.push(route);
  }
  const userRoutes = next.filter((r) => !(r && typeof r === 'object' && r.parent));
  if (userRoutes.length > LIMITS.routes) {
    throw new Error(`合并后路由 ${userRoutes.length} 条，超过 Cindy 上限 ${LIMITS.routes}`);
  }
  const autoBefore = base.autoStrategy && typeof base.autoStrategy === 'object' ? base.autoStrategy : {};
  const autoNext = autoStrategy ? { ...autoBefore, ...autoStrategy } : autoBefore;
  const routesChanged = canonicalJson(before) !== canonicalJson(next);
  const autoChanged = Boolean(autoStrategy) && canonicalJson(autoBefore) !== canonicalJson(autoNext);
  const changed = routesChanged || autoChanged;
  if (!changed) return { config: base, changed };
  return { config: { ...base, routes: next, ...(autoChanged ? { autoStrategy: autoNext } : {}) }, changed };
}

/**
 * Text in, text out (used for remote targets such as CindyCloud, read and written over SSH).
 * `existingText` null = file missing. Unparseable JSON is an error: never overwrite a file we cannot read.
 */
export function renderModelGroupsText(existingText, routes, prefix, autoStrategy = null) {
  let existing = {};
  if (existingText != null && existingText.trim() !== '') {
    try {
      existing = JSON.parse(existingText);
    } catch (err) {
      throw new Error(`model-groups.json 不是合法 JSON，不覆盖：${String(err.message).slice(0, 120)}`);
    }
  }
  const { config, changed } = mergeModelGroups(existing, routes, prefix, autoStrategy);
  const created = existingText == null;
  return { changed: changed || created, text: changed || created ? `${JSON.stringify(config, null, 2)}\n` : existingText };
}

/** Existing Cindy owner dirs on this device (only dirs that already exist: never invent a Cindy install). */
export function findModelGroupsFiles({ platform = process.platform, homeDir = homedir(), ownerId }) {
  const base =
    platform === 'darwin'
      ? join(homeDir, 'Library', 'Application Support')
      : platform === 'win32'
        ? join(homeDir, 'AppData', 'Roaming')
        : join(homeDir, '.config');
  const names = APP_DIR_NAMES[platform] || APP_DIR_NAMES.linux;
  return names
    .map((name) => join(base, name, 'owners', ownerId))
    .filter((dir) => existsSync(dir))
    .map((dir) => join(dir, MODEL_GROUPS_FILE));
}

export function detectDeviceName(spec, { device, env = process.env, host = hostname() } = {}) {
  if (device) return device;
  if (env.FLEET_SELF_ID) return env.FLEET_SELF_ID;
  const short = String(host).replace(/\.local$/i, '').toLowerCase();
  for (const [name, dev] of Object.entries(spec.devices || {})) {
    if ((dev.hostnames || []).some((h) => h.toLowerCase() === short)) return name;
  }
  return null;
}

export function backupPathFor(filePath, now = new Date()) {
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  let candidate = `${filePath}.bak-${stamp}`;
  let idx = 1;
  while (existsSync(candidate)) candidate = `${filePath}.bak-${stamp}-${idx++}`;
  return candidate;
}

/** Merge into one file on disk. Returns { path, action, backup? }. */
export function applyToFile(filePath, routes, prefix, { dryRun = false, now = new Date(), autoStrategy = null } = {}) {
  const exists = existsSync(filePath);
  const current = exists ? readFileSync(filePath, 'utf8') : null;
  const { changed, text } = renderModelGroupsText(current, routes, prefix, autoStrategy);
  if (!changed) return { path: filePath, action: 'unchanged' };
  if (dryRun) return { path: filePath, action: exists ? 'would-update' : 'would-create' };
  let backup;
  if (exists) {
    backup = backupPathFor(filePath, now);
    copyFileSync(filePath, backup);
  }
  const tmp = join(dirname(filePath), `.${basename(filePath)}.tmp-${process.pid}-${now.getTime()}`);
  writeFileSync(tmp, text);
  renameSync(tmp, filePath);
  return { path: filePath, action: exists ? 'updated' : 'created', ...(backup ? { backup } : {}) };
}

export function applyModelGroups({
  repoRoot = DEFAULT_REPO_ROOT,
  spec,
  device,
  platform = process.platform,
  homeDir = homedir(),
  env = process.env,
  host = hostname(),
  files,
  dryRun = false,
  now = new Date(),
  localValues = null,
} = {}) {
  const resolvedSpec = spec ?? loadRoutesSpec(repoRoot, { env, homeDir, localValues });
  validateRoutesSpec(resolvedSpec);
  const name = detectDeviceName(resolvedSpec, { device, env, host });
  if (!name) return { device: null, action: 'skipped-unknown-device', host: String(host) };
  if (!resolvedSpec.devices[name]) return { device: name, action: 'skipped-unknown-device' };
  const routes = selectRoutesForDevice(resolvedSpec, name);
  const targets = files || findModelGroupsFiles({ platform, homeDir, ownerId: resolvedSpec.ownerId });
  if (targets.length === 0) return { device: name, action: 'skipped-no-cindy-data', routes: routes.length };
  const autoStrategy = selectAutoStrategyForDevice(resolvedSpec, name);
  const results = targets.map((f) => applyToFile(f, routes, resolvedSpec.routeIdPrefix, { dryRun, now, autoStrategy }));
  return { device: name, routes: routes.map((r) => r.id), results };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const valueOf = (flag) => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const file = valueOf('--file');
  try {
    const res = applyModelGroups({
      device: valueOf('--device'),
      dryRun: args.includes('--dry-run'),
      ...(file ? { files: [resolve(file)] } : {}),
    });
    if (args.includes('--json')) {
      console.log(JSON.stringify(res));
    } else {
      const detail = (res.results || []).map((r) => `${r.action} ${r.path}${r.backup ? ` (备份 ${r.backup})` : ''}`);
      console.log(`[apply-model-groups] device=${res.device} ${res.action || ''}`.trim());
      for (const line of detail) console.log(`  ${line}`);
    }
  } catch (err) {
    console.error(`[apply-model-groups] 错误：${err.message || err}`);
    process.exit(1);
  }
}
