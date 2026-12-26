#!/usr/bin/env node
// @ts-check
/**
 * apply-model-groups.mjs — write the shared Cindy smart routes (`praise-*`) into this device's model-groups.json.
 *
 * Definition: sync/model-groups.routes.json (single source). Cindy keeps smart routes per device in
 * `<Cindy data dir>/owners/<owner>/model-groups.json` and re-reads the file when it changes, so writing it is enough.
 *
 * Tracks a baseline per managed `praise-*` route in `.workspace-routes`: untouched routes follow repo updates and
 * deletions; hand-edited routes stay untouched and report drift. Video routes (`video-*`) add missing entries and refresh managed notes.
 * CLI: node sync/apply-model-groups.mjs [--device <name>] [--dry-run] [--json] [--file <path>]
 * Use --expect <revision> with --file to bind a write to its preview.
 * Use --rollback <receipt.json> with --file to undo that file's changes.
 * Device: --device > FLEET_SELF_ID > hostname (see `devices[].hostnames` in the definition). Unknown device = skip.
 */

import { existsSync, readFileSync, renameSync, writeFileSync, unlinkSync, linkSync, lstatSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import {
  assertConfigShape,
  assertRouteSource,
  auditManagedRoutes,
  eligibleVideoRoute,
  fingerprint,
  isOpus56Candidate,
  planRoutes,
  readRouteState,
  receiptFor,
  sanitizeManagedBannedCandidates,
  STATE_SUFFIX,
  undoRoutes,
} from './route-guard.mjs';
import { homedir, hostname } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = resolve(HERE, '..');
export const ROUTES_FILE_REL = 'sync/model-groups.routes.json';
export const VIDEO_ROUTES_FILE_REL = 'sync/video-routes.json';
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
const LIMITS = { routes: 32, candidates: 16, id: 64, name: 40, note: 300 };
// Route strategies Cindy accepts (manage_custom_routes `strategy` enum).
const STRATEGIES = ['expiring', 'order', 'rotate', 'cheapest', 'drain', 'headroom', 'weighted'];
const AGENT_KINDS = ['cc', 'codex', 'pi', 'acp'];
// Efforts a route may carry. Cindy silently lowers `persistent` in a route to `max` (sanitizeModelGroupRouteEffort),
// so the director's persistent effort is set per task when the session is opened, never in the definition.
const ROUTE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const TASK_ONLY_EFFORTS = ['persistent', 'ultra'];
const CANDIDATE_TIERS = ['primary', 'secondary', 'fallback'];
const CLAUDE_MODEL_RE = /claude/i;
const DOMESTIC_MODEL_RE = /^(?:deepseek\/|qwen\/|minimax\/|xiaomi\/mimo|z-ai\/glm|tencent\/hy)/i;
function checkGptSource(c, label) {
  if (/^(?:openai\/)?gpt-/i.test(c.model) &&
      (c.providerId !== 'openai-sub-0615a691' || c.at !== 'PC' || c.agentKind !== 'codex' || c.merged)) {
    throw new Error(`GPT 只能使用 PC 的指定订阅：${label}`);
  }
}

const VIDEO_ROUTE_PREFIX = 'video-';
const CINDY_AI_PROVIDER = 'xd';
const ANTHROPIC_PROVIDER = 'anthropic';
const ANTHROPIC_MERGED_ID = 'auto:anthropic';

// Cindy data dir names under the platform's app-data base; the first one is the usual name on that platform.
const APP_DIR_NAMES = {
  darwin: ['Cindy', 'CindyGlobal'],
  win32: ['CindyGlobal', 'Cindy'],
  linux: ['CindyGlobal', 'Cindy'],
};

// helpers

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
  } catch {
    throw new Error(`本机配置 ${path} 不是合法 JSON（内容已隐藏）`);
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

function validateCandidateMerged(merged, label) {
  if (merged === undefined) return;
  if (typeof merged !== 'string' || !merged.startsWith('auto:') || !merged.slice('auto:'.length).trim()) {
    throw new Error(`${label} 的 merged 必须是 auto: 开头的非空字符串：${String(merged)}`);
  }
}

function validateCandidateTier(tier, label) {
  if (tier === undefined) return;
  if (typeof tier !== 'string' || !CANDIDATE_TIERS.includes(tier)) {
    throw new Error(`${label} 的 tier 未知：${String(tier)}`);
  }
}

// The same model has different limits on native and plugin providers.
export function candidateEfforts(spec, candidate) {
  const allowed = spec.modelEfforts?.[candidate.model];
  if (!Array.isArray(allowed)) return [];
  if (candidate.model !== 'claude-opus-5-5') return allowed;
  const native = candidate.agentKind === 'cc' && candidate.providerId === ANTHROPIC_PROVIDER &&
    ['US-Google', 'US-Linux'].includes(candidate.at);
  const plugin = candidate.agentKind === 'acp' && candidate.at === 'PC' &&
    candidate.providerId === 'acp-plugin:_root__cindy-antigravity-acp:agy';
  const supported = native ? ROUTE_EFFORTS : plugin ? ['low', 'medium', 'high'] : [];
  return allowed.filter(level => supported.includes(level));
}

function checkModelEffort(spec, route, candidate, label) {
  const allowed = candidateEfforts(spec, candidate);
  const effort = candidate.effort ?? route.effort;
  if (!allowed.includes(effort)) {
    throw new Error(`${label} 不支持强度 ${effort}，请核对型号档位`);
  }
  if (!candidate.effort && route.id !== 'video-qc-b') {
    throw new Error(`${label} 必须单独写明强度`);
  }
}

function validateRouteReservePercent(reservePercent, label) {
  if (reservePercent === undefined) return;
  if (!Number.isInteger(reservePercent) || reservePercent < 0 || reservePercent > 100) {
    throw new Error(`${label} 的 reservePercent 必须是 0–100 整数：${String(reservePercent)}`);
  }
}

function assertDomesticOnlyRoutes(deviceName, routes) {
  for (const route of routes) {
    for (const c of route.candidates || []) {
      if (c.providerId !== CINDY_AI_PROVIDER) {
        throw new Error(
          `设备 ${deviceName} 开启了 domesticOnly，禁止非 Cindy AI（xd）来源：${c.providerId}/${c.model}（${route.id}）`,
        );
      }
      if (!DOMESTIC_MODEL_RE.test(c.model)) {
        throw new Error(`设备 ${deviceName} 开启了 domesticOnly，禁止非国产模型：${c.model}（${route.id}）`);
      }
    }
  }
}

function buildCindyDeviceGuardMap(spec) {
  const map = new Map();
  for (const [deviceName, dev] of Object.entries(spec?.devices || {})) {
    if (dev.domesticOnly !== undefined && typeof dev.domesticOnly !== 'boolean') {
      throw new Error(`设备 ${deviceName} 的 domesticOnly 必须是布尔值`);
    }
    if (!dev.cindyDevice) continue;
    map.set(dev.cindyDevice, {
      deviceName,
      forbidden: new Set(dev.forbiddenProviders || []),
      domesticOnly: dev.domesticOnly === true,
    });
  }
  return map;
}

function assertCandidateTargetDevice(c, label, cindyDeviceGuards, { isClaude = false } = {}) {
  if (!c?.at) return;
  const target = cindyDeviceGuards.get(c.at);
  if (!target) return;
  if (target.forbidden.has(c.providerId) || (isClaude && target.forbidden.has(ANTHROPIC_PROVIDER))) {
    throw new Error(`来源指向设备 ${c.at}（${target.deviceName}），该设备禁止来源 ${c.providerId}：${label}`);
  }
  if (target.domesticOnly) {
    if (c.providerId !== CINDY_AI_PROVIDER) {
      throw new Error(
        `来源指向 domesticOnly 设备 ${c.at}（${target.deviceName}），禁止非 Cindy AI（xd）来源：${label}`,
      );
    }
    if (!DOMESTIC_MODEL_RE.test(c.model)) {
      throw new Error(`来源指向 domesticOnly 设备 ${c.at}（${target.deviceName}），禁止非国产模型：${label}`);
    }
  }
}

// A pool can silently introduce another device. Pin the role, order and source together.
function checkManagedRoute(route, candidates) {
  const agy = 'acp-plugin:_root__cindy-antigravity-acp:agy';
  const opus = 'claude-opus-5-5';
  const neon = 'gemini-4-neon';
  const build = route.id === 'praise-build';
  if (build || route.id === 'praise-decide') {
    const expected = [
      ['cc', 'anthropic', opus, build ? 'US-Google' : 'US-Linux', build ? 'xhigh' : 'high',
        build ? undefined : ANTHROPIC_MERGED_ID],
      ['acp', agy, neon, 'PC', 'xhigh', undefined],
    ];
    if (!build) expected.push(['acp', agy, opus, 'PC', 'high', undefined]);
    const actual = candidates.map(c => [c.agentKind, c.providerId, c.model, c.at, c.effort, c.merged]);
    if (route.strategy !== 'order' || route.effort !== 'xhigh' || route.reservePercent !== 0 ||
        candidates.some(c => c.tier !== undefined) || JSON.stringify(actual) !== JSON.stringify(expected))
      throw new Error(route.id + ' 必须按 Opus 5.5 核准来源、顺序和档位派工（BUILD 固定 US-Google，主控保留合并池）');
  }
  if (/^praise-review(-deep)?(-agy)?$/.test(route.id) || route.id === 'praise-im') {
    const acp = route.id.endsWith('-agy') || route.id === 'praise-im';
    const effort = route.id.includes('-deep') ? 'xhigh' : 'high';
    const [c] = candidates;
    // Preserve the configured fallback. Actual review evidence must still meet the review tier.
    const backup = candidates[1];
    const valid = route.id === 'praise-im' ? candidates.length === 1 :
      candidates.length === 2 && backup.agentKind === 'pi' && backup.providerId === 'xd' &&
      backup.model === 'deepseek/deepseek-v4.1-flash' && backup.effort === 'max' &&
      backup.tier === 'fallback' && backup.at === undefined;
    if (!valid || c.at !== 'PC' || c.effort !== effort || route.effort !== effort ||
        (c.tier && c.tier !== 'primary') || (acp
          ? c.agentKind !== 'acp' || c.providerId !== agy || c.model !== neon
          : c.model !== 'gpt-6.3-astra'))
      throw new Error(route.id + ' 来源或强度不符，禁止降档');
  }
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
  const cindyDeviceGuards = buildCindyDeviceGuardMap(spec);
  const ids = new Set();
  for (const route of spec.routes || []) {
    if (!route.id?.startsWith(prefix)) throw new Error(`路由 id 必须以 ${prefix} 开头：${route.id}`);
    if (route.id.length > LIMITS.id) throw new Error(`路由 id 超过 ${LIMITS.id} 字：${route.id}`);
    if (!route.name || route.name.length > LIMITS.name) throw new Error(`路由名为空或超过 ${LIMITS.name} 字：${route.id}`);
    if (ids.has(route.id)) throw new Error(`路由 id 重复：${route.id}`);
    validateRouteReservePercent(route.reservePercent, `路由 ${route.id}`);
    ids.add(route.id);
  }
  let claudeAllowed = new Set();
  if (spec.claudeAllowedRoutes !== undefined) {
    if (
      !Array.isArray(spec.claudeAllowedRoutes) ||
      spec.claudeAllowedRoutes.some((id) => typeof id !== 'string' || !id.trim())
    ) {
      throw new Error('routes 定义的 claudeAllowedRoutes 必须是字符串数组');
    }
    for (const id of spec.claudeAllowedRoutes) {
      if (!['praise-decide', 'praise-build'].includes(id)) {
        throw new Error(`claudeAllowedRoutes 禁止授权其他路由：${id}`);
      }
      if (!ids.has(id)) throw new Error(`claudeAllowedRoutes 引用了不存在的路由：${id}`);
    }
    claudeAllowed = new Set(spec.claudeAllowedRoutes);
  }
  for (const route of spec.routes || []) {
    const candidates = resolveCandidates(spec, route);
    if (candidates.length === 0) throw new Error(`路由没有来源：${route.id}`);
    if (candidates.length > LIMITS.candidates) throw new Error(`路由来源超过 ${LIMITS.candidates} 个：${route.id}`);
    for (const c of candidates) {
      const label = `${c?.providerId}/${c?.model}（${route.id}）`;
      if (!AGENT_KINDS.includes(c.agentKind)) throw new Error(`未知 agentKind ${c.agentKind}：${route.id}`);
      if (!c.providerId || !c.model) throw new Error(`来源缺 providerId 或 model：${route.id}`);
      if (c.at && !spec.cindyDevices?.[c.at]) throw new Error(`来源的 at 不在 cindyDevices 里：${c.at}（${route.id}）`);
      validateCandidateMerged(c.merged, `来源 ${label}`);
      validateCandidateTier(c.tier, `来源 ${label}`);
      if (c.providerId === CINDY_AI_PROVIDER && CLAUDE_MODEL_RE.test(c.model)) {
        throw new Error(`Cindy AI（xd）禁止使用 Claude 模型：${label}`);
      }
      if (isOpus56Candidate(c)) {
        throw new Error(`受管工作台路由禁止使用 Opus 5.6（不在核准来源内）：${label}`);
      }
      if (['praise-build', 'praise-decide'].includes(route.id) && /^(?:openai\/)?gpt-/i.test(c.model)) {
        throw new Error(`${route.id} 禁止 GPT：${label}`);
      }
      checkGptSource(c, label);
      const isClaude = c.merged === ANTHROPIC_MERGED_ID || c.providerId === ANTHROPIC_PROVIDER || CLAUDE_MODEL_RE.test(c.model);
      if (isClaude) {
        if (!claudeAllowed.has(route.id)) {
          throw new Error(`路由 ${route.id} 不在 claudeAllowedRoutes 里，禁止使用 Claude 来源：${label}`);
        }
      }
      assertCandidateTargetDevice(c, label, cindyDeviceGuards, { isClaude });
      if (c.merged && !(route.id === 'praise-decide' && c === candidates[0] && c.merged === ANTHROPIC_MERGED_ID))
        throw new Error(route.id + ' 禁止隐式合并来源');
      checkModelEffort(spec, route, c, label);
      if (['US-Google', 'US-Linux'].includes(c.at) && !isClaude)
        throw new Error(route.id + ' 不能使用美国 Claude 网关');
    }
    checkManagedRoute(route, candidates);

  }
  for (const [id, strategy] of Object.entries(spec.autoStrategy || {})) {
    if (!id.startsWith('auto:')) throw new Error(`autoStrategy 只管 auto: 开头的合并供应商路由：${id}`);
    if (!STRATEGIES.includes(strategy)) throw new Error(`autoStrategy 的选法未知：${id}=${strategy}`);
  }
  for (const [name, dev] of Object.entries(spec.devices || {})) {
    if (dev.cindyDevice && !spec.cindyDevices?.[dev.cindyDevice]) {
      throw new Error(`设备 ${name} 的 cindyDevice 不在 cindyDevices 里：${dev.cindyDevice}`);
    }
    if (dev.domesticOnly !== undefined && typeof dev.domesticOnly !== 'boolean') {
      throw new Error(`设备 ${name} 的 domesticOnly 必须是布尔值`);
    }
    if (dev.routes !== 'all') {
      for (const id of dev.routes || []) if (!ids.has(id)) throw new Error(`设备 ${name} 引用了不存在的路由：${id}`);
    }
    if (dev.domesticOnly === true) {
      assertDomesticOnlyRoutes(name, selectRoutesForDevice(spec, name));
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
 * sync/video-routes.json as a parsed object, or null only when the file does not exist. Unreadable JSON, or JSON
 * whose top level is not an object (e.g. `null` written by a broken script), throws.
 */
export function loadVideoRoutesSpec(repoRoot = DEFAULT_REPO_ROOT) {
  const path = join(repoRoot, VIDEO_ROUTES_FILE_REL);
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw new Error(`读不到视频路由定义 ${VIDEO_ROUTES_FILE_REL}（${err.code || err.message}）`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`视频路由定义 ${VIDEO_ROUTES_FILE_REL} 不是合法 JSON：${String(err.message).slice(0, 120)}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`视频路由定义 ${VIDEO_ROUTES_FILE_REL} 顶层必须是 JSON 对象`);
  }
  return parsed;
}

function checkVideoEffort(effort, label) {
  if (effort === undefined) return;
  if (TASK_ONLY_EFFORTS.includes(effort)) {
    throw new Error(`${label} 写了 ${effort}：持久档只能在开会话时按任务设，路由里不写`);
  }
  if (!ROUTE_EFFORTS.includes(effort)) throw new Error(`${label} 的档位未知：${effort}`);
}

/**
 * Checks on the video definition against the (resolved) PR definition; throws with the offending route id or
 * source named. Video routes may only live on devices that take every PR route, only use sources on the
 * vision-verified list, and never carry a task-only effort.
 */
export function validateVideoRoutesSpec(video, pr) {
  if (!video || typeof video !== 'object' || Array.isArray(video)) throw new Error('视频路由定义顶层必须是 JSON 对象');
  const prefix = video.routeIdPrefix;
  if (prefix !== VIDEO_ROUTE_PREFIX) throw new Error(`视频路由定义的 routeIdPrefix 必须是 ${VIDEO_ROUTE_PREFIX}：${prefix}`);
  if (prefix === pr.routeIdPrefix) throw new Error(`视频路由的前缀不能和 PR 路由相同：${prefix}`);
  if (!Array.isArray(video.routes)) throw new Error('视频路由定义缺 routes 列表');
  if (!Array.isArray(video.visionVerified)) throw new Error('视频路由定义缺 visionVerified 列表');
  const verified = new Set(video.visionVerified);
  const cindyDeviceGuards = buildCindyDeviceGuardMap(pr);
  const prIds = new Set((pr.routes || []).map((r) => r.id));
  const ids = new Set();
  for (const route of video.routes) {
    const id = route?.id;
    if (typeof id !== 'string' || !id.startsWith(prefix)) throw new Error(`视频路由 id 必须以 ${prefix} 开头：${id}`);
    if (id.length > LIMITS.id) throw new Error(`视频路由 id 超过 ${LIMITS.id} 字：${id}`);
    if (ids.has(id)) throw new Error(`视频路由 id 重复：${id}`);
    if (prIds.has(id)) throw new Error(`视频路由 id 和 PR 路由重名：${id}`);
    ids.add(id);
    if (typeof route.name !== 'string' || !route.name.trim() || route.name.length > LIMITS.name) {
      throw new Error(`视频路由名为空或超过 ${LIMITS.name} 字：${id}`);
    }
    if (route.note !== undefined && (typeof route.note !== 'string' || route.note.length > LIMITS.note)) {
      throw new Error(`视频路由 note 超过 ${LIMITS.note} 字：${id}`);
    }
    if (!STRATEGIES.includes(route.strategy)) throw new Error(`视频路由的选法未知：${id}=${route.strategy}`);
    checkVideoEffort(route.effort, `视频路由 ${id}`);
    validateRouteReservePercent(route.reservePercent, `视频路由 ${id}`);
    const candidates = route.candidates;
    if (!Array.isArray(candidates) || candidates.length === 0) throw new Error(`视频路由没有来源：${id}`);
    if (candidates.length > LIMITS.candidates) throw new Error(`视频路由来源超过 ${LIMITS.candidates} 个：${id}`);
    for (const c of candidates) {
      const label = `${c?.model}@${c?.at}（${id}）`;
      if (!AGENT_KINDS.includes(c?.agentKind)) throw new Error(`未知 agentKind ${c?.agentKind}：${label}`);
      if (!c.providerId || !c.model) throw new Error(`来源缺 providerId 或 model：${label}`);
      validateCandidateMerged(c.merged, `来源 ${label}`);
      validateCandidateTier(c.tier, `来源 ${label}`);
      if (c.providerId === CINDY_AI_PROVIDER && CLAUDE_MODEL_RE.test(c.model)) {
        throw new Error(`视频路由 Cindy AI（xd）禁止使用 Claude 模型：${label}`);
      }
      if (isOpus56Candidate(c)) {
        throw new Error(`视频路由禁止使用 Opus 5.6：${label}`);
      }
      if (c.agentKind === 'cc' || c.providerId === ANTHROPIC_PROVIDER || /claude|opus|sonnet|haiku/i.test(c.model)) {
        throw new Error(`视频路由禁止使用 Claude / anthropic 来源：${label}`);
      }
      if (!c.at || !pr.cindyDevices?.[c.at]) throw new Error(`来源的 at 不在 PR 定义的 cindyDevices 里：${label}`);
      assertCandidateTargetDevice(c, label, cindyDeviceGuards);
      checkGptSource(c, label);
      if (!verified.has(`${c.model}@${c.at}`)) throw new Error(`来源不在看图通过名单 visionVerified 里：${label}`);
      checkVideoEffort(c.effort, `来源 ${label}`);
      checkModelEffort(pr, route, c, label);
    }
  }
  for (const route of video.routes) {
    if (route.independentOf === undefined) continue;
    const other = video.routes.find((r) => r.id === route.independentOf);
    if (!other || other.id === route.id) throw new Error(`independentOf 指向的路由不存在：${route.id} → ${route.independentOf}`);
    const firstModel = other.candidates[0].model;
    const clash = route.candidates.find((c) => c.model === firstModel);
    if (clash) {
      throw new Error(`${route.id} 要独立于 ${other.id}，却含它的首选模型 ${firstModel}@${clash.at}`);
    }
  }
  const devices = video.devices;
  if (!devices || typeof devices !== 'object' || Array.isArray(devices)) throw new Error('视频路由定义缺 devices');
  for (const [name, wanted] of Object.entries(devices)) {
    const prDev = pr.devices?.[name];
    if (!prDev) throw new Error(`视频路由的电脑不在 PR 定义的 devices 里：${name}`);
    if (prDev.routes !== 'all') throw new Error(`视频路由只能装在 PR 定义里 routes 为 all 的电脑：${name}`);
    if (wanted === 'all') continue;
    if (!Array.isArray(wanted)) throw new Error(`视频路由 devices.${name} 只能是 "all" 或路由 id 列表`);
    for (const id of wanted) if (!ids.has(id)) throw new Error(`电脑 ${name} 引用了不存在的视频路由：${id}`);
  }
  return true;
}

/** One definition route as stored on a device (see selectRoutesForDevice). Null when no source is left. */
function toDeviceRoute(route, candidates, { cindyDevices, selfCindyId, forbidden }) {
  const out = candidates
    .filter((c) => !forbidden.has(c.providerId) &&
      !(forbidden.has(ANTHROPIC_PROVIDER) && CLAUDE_MODEL_RE.test(c.model)))
    .map((c) => {
      const agentDeviceId = c.at ? cindyDevices[c.at] : null;
      return {
        agentKind: c.agentKind,
        providerId: c.providerId,
        model: c.model,
        ...(agentDeviceId && agentDeviceId !== selfCindyId ? { agentDeviceId } : {}),
        ...(c.merged ? { merged: { id: c.merged, model: c.model } } : {}),
        ...(c.tier ? { tier: c.tier } : {}),
        ...(c.effort ? { effort: c.effort } : {}),
      };
    });
  if (out.length === 0) return null;
  return {
    id: route.id,
    name: route.name,
    strategy: route.strategy,
    candidates: out,
    ...(route.effort ? { effort: route.effort } : {}),
    ...(route.reservePercent !== undefined ? { reservePercent: route.reservePercent } : {}),
    ...(route.note ? { note: route.note } : {}),
  };
}

/**
 * Routes as they are stored on one device: `at` becomes `agentDeviceId`, except when the source runs on that device
 * itself; sources whose provider the device forbids are dropped (a route left without sources is dropped too).
 */
export function selectRoutesForDevice(spec, deviceName) {
  const dev = spec.devices?.[deviceName];
  if (!dev) throw new Error(`routes 定义里没有设备：${deviceName}`);
  if (dev.domesticOnly !== undefined && typeof dev.domesticOnly !== 'boolean') {
    throw new Error(`设备 ${deviceName} 的 domesticOnly 必须是布尔值`);
  }
  const ctx = {
    cindyDevices: spec.cindyDevices || {},
    selfCindyId: dev.cindyDevice ? spec.cindyDevices[dev.cindyDevice] : null,
    forbidden: new Set(dev.forbiddenProviders || []),
  };
  const wanted = dev.routes === 'all' ? null : new Set(dev.routes || []);
  const out = [];
  for (const route of spec.routes || []) {
    if (wanted && !wanted.has(route.id)) continue;
    const stored = toDeviceRoute(route, resolveCandidates(spec, route), ctx);
    if (stored) out.push(stored);
  }
  if (dev.domesticOnly === true) {
    assertDomesticOnlyRoutes(deviceName, out);
  }
  return out;
}

/**
 * Video routes as stored on one device, resolved with the PR definition's device ids. A device the video
 * definition does not list gets none. `independentOf` is a definition-only check and is not written to Cindy.
 */
export function selectVideoRoutesForDevice(video, pr, deviceName) {
  const wantedSpec = video.devices?.[deviceName];
  if (wantedSpec === undefined) return [];
  const dev = pr.devices?.[deviceName];
  if (!dev) throw new Error(`routes 定义里没有设备：${deviceName}`);
  const ctx = {
    cindyDevices: pr.cindyDevices || {},
    selfCindyId: dev.cindyDevice ? pr.cindyDevices[dev.cindyDevice] : null,
    forbidden: new Set(dev.forbiddenProviders || []),
  };
  const wanted = wantedSpec === 'all' ? null : new Set(wantedSpec);
  const out = [];
  for (const route of video.routes || []) {
    if (wanted && !wanted.has(route.id)) continue;
    const stored = toDeviceRoute(route, route.candidates || [], ctx);
    if (stored) out.push(stored);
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

// Keep the old signature for callers. Auto strategies are never written; appendOnlyRoutes (video-*) fill gaps and refresh notes,
// while existing managed routes (praise-* / video-*) carrying banned Opus 5.6 candidates are safely stripped or blocked.
export function mergeModelGroups(existing, routes, prefix, autoStrategy = null, stateText = null, appendOnlyRoutes = []) {
  const plan = planRoutes(existing, routes, stateText, prefix);
  let config = plan.config;
  let changed = plan.changed;
  const added = [...plan.added];
  const blocked = [...plan.blocked];
  const refreshedNotes = [];
  if (Array.isArray(appendOnlyRoutes) && appendOnlyRoutes.length > 0) {
    const outRoutes = [...(config.routes ?? [])];
    const extraAdded = [];
    for (const route of appendOnlyRoutes) {
      if (!route || typeof route.id !== 'string') continue;
      if (!eligibleVideoRoute(route)) {
        if (!blocked.includes(route.id)) blocked.push(route.id);
        continue;
      }
      const matches = outRoutes.filter(r => r?.id === route.id);
      if (matches.length) {
        const [current] = matches;
        if (matches.length !== 1 || current.parent) {
          if (!plan.drift.includes(route.id)) plan.drift.push(route.id);
          continue;
        }
        if (route.id.startsWith(VIDEO_ROUTE_PREFIX) && typeof route.note === 'string' && current.note !== route.note) {
          outRoutes[outRoutes.indexOf(current)] = { ...current, note: route.note };
          refreshedNotes.push(route.id);
        }
        continue;
      }
      outRoutes.push(route);
      extraAdded.push(route.id);
    }
    if (extraAdded.length > 0 || refreshedNotes.length > 0) {
      if (outRoutes.filter(r => !r?.parent).length > LIMITS.routes) {
        throw new Error('合并后路由超过 Cindy 上限 32，不覆盖');
      }
      config = { ...config, routes: outRoutes };
      changed = true;
      added.push(...extraAdded);
    }
  }
  const managedIds = new Set([
    ...(routes || []).map(r => r?.id),
    ...(appendOnlyRoutes || []).map(r => r?.id),
  ].filter(id => typeof id === 'string' && id.length > 0));
  const auditPrefixes = [prefix, VIDEO_ROUTE_PREFIX].filter(p => typeof p === 'string' && p.length > 0);
  const cleanup = sanitizeManagedBannedCandidates(config, { prefixes: auditPrefixes, managedIds });
  if (cleanup.changed) {
    config = cleanup.config;
    changed = true;
  }
  for (const item of cleanup.blockedReasons) {
    if (!blocked.includes(item.id)) blocked.push(item.id);
  }
  const audit = auditManagedRoutes(config, { prefixes: auditPrefixes });
  return {
    ...plan,
    refreshedNotes,
    config,
    changed,
    added,
    blocked,
    sanitized: cleanup.sanitized,
    blockedReasons: cleanup.blockedReasons,
    audit,
  };
}

export function renderModelGroupsText(existingText, routes, prefix, autoStrategy = null, stateText = null, appendOnlyRoutes = []) {
  let existing = {};
  if (existingText !== null) {
    try {
      existing = JSON.parse(existingText);
    } catch {
      throw new Error('model-groups.json 不是合法 JSON，不覆盖');
    }
  }
  const { config, ...plan } = mergeModelGroups(existing, routes, prefix, autoStrategy, stateText, appendOnlyRoutes);
  return { ...plan, text: plan.changed ? JSON.stringify(config, null, 2) + '\n' : existingText };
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

/**
 * @param {object} spec
 * @param {{device?: string, env?: NodeJS.ProcessEnv, host?: string}} [options]
 */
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

function snapshot(file) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw new Error('目标不是普通文件');
  return readFileSync(file, 'utf8');
}

function commitRoutes(file, current, text, now, stateText, nextState) {
  const tmp = file + '.tmp-' + randomUUID();
  const stateFile = file + STATE_SUFFIX;
  const stage = tmp + STATE_SUFFIX;
  const backup = current === null ? undefined : backupPathFor(file, now);
  const options = { flag: 'wx', mode: 0o600 };
  try {
    writeFileSync(tmp, text, options);
    writeFileSync(stage, nextState, options);
    if (snapshot(tmp) !== text || snapshot(stage) !== nextState) throw new Error('路由临时文件不完整');
    if (backup) writeFileSync(backup, current, options);
    if (snapshot(file) !== current || snapshot(stateFile) !== stateText) throw new Error('写入前路由发生变化，已保留现场');
    if (current === null) linkSync(tmp, file);
    else renameSync(tmp, file);
    if (snapshot(file) !== text) throw new Error('路由写入后回读不一致');
    renameSync(stage, stateFile);
    if (snapshot(stateFile) !== nextState) throw new Error('路由快照回读不一致');
    return backup;
  } finally {
    if (existsSync(tmp)) unlinkSync(tmp);
    if (existsSync(stage)) unlinkSync(stage);
  }
}

function commitStateOnly(file, current, stateText, nextState) {
  const stateFile = file + STATE_SUFFIX;
  const stage = file + '.tmp-' + randomUUID() + STATE_SUFFIX;
  const options = { flag: 'wx', mode: 0o600 };
  try {
    writeFileSync(stage, nextState, options);
    if (snapshot(stage) !== nextState) throw new Error('路由快照临时文件不完整');
    if (snapshot(file) !== current || snapshot(stateFile) !== stateText) throw new Error('写入前路由发生变化，已保留现场');
    renameSync(stage, stateFile);
    if (snapshot(stateFile) !== nextState) throw new Error('路由快照回读不一致');
  } finally {
    if (existsSync(stage)) unlinkSync(stage);
  }
}

/** @typedef {{id:string,reason:string}} BlockedReason */
/** @typedef {{path:string,action:string,backup?:string,receipt?:string,revision?:string,added?:string[],updated?:string[],removed?:string[],drift?:string[],blocked?:string[],sanitized?:string[],blockedReasons?:BlockedReason[]}} FileResult */
/** @returns {FileResult} */
export function applyToFile(filePath, routes, prefix, {
  dryRun = false, now = new Date(), expected = undefined, rollback = undefined, appendOnlyRoutes = [],
} = {}) {
  const current = snapshot(filePath);
  const stateText = snapshot(filePath + STATE_SUFFIX);
  const state = readRouteState(stateText);
  const undoText = rollback ? snapshot(rollback) : null;
  const revision = fingerprint(JSON.stringify([
    'route-sync@2',
    resolve(filePath),
    current,
    stateText,
    rollback ? undoText : routes,
    appendOnlyRoutes,
  ]));
  if (expected !== undefined && expected !== revision) throw new Error('预览后路由发生变化，请重新预览');
  let parsedCurrent = null;
  if (rollback && current !== null) {
    try {
      parsedCurrent = JSON.parse(current);
    } catch {
      throw new Error('model-groups.json 不是合法 JSON，不覆盖');
    }
    assertConfigShape(parsedCurrent);
  }
  const plan = rollback
    ? {
        added: [],
        drift: [],
        blocked: [],
        removed: [],
        updates: {},
        refreshedNotes: [],
        sanitized: [],
        blockedReasons: [],
        audit: null,
        text: current,
        managed: state.managed,
        stateChanged: false,
      }
    : renderModelGroupsText(current, routes, prefix, null, stateText, appendOnlyRoutes);
  const { added, drift, blocked, removed, updates } = plan;
  const sanitized = plan.sanitized ?? [];
  const blockedReasons = plan.blockedReasons ?? [];
  const info = {
    path: filePath,
    revision,
    added,
    drift,
    blocked,
    updated: [...Object.keys(updates), ...plan.refreshedNotes],
    removed,
    ...(sanitized.length ? { sanitized } : {}),
    ...(blockedReasons.length ? { blockedReasons } : {}),
  };
  if (!rollback && blockedReasons.length > 0) {
    const err = new Error(
      `无法安全迁移含禁用 Opus 5.6 候选的受管路由，已阻断：${blockedReasons.map(b => `${b.id}（${b.reason}）`).join('；')}`,
    );
    Object.assign(err, { routeInfo: info });
    throw err;
  }
  if (!rollback && plan.audit && plan.audit.forbiddenHits.length > 0) {
    const err = new Error(
      `计划写入的受管路由仍含禁用候选，已拒绝写入：${plan.audit.forbiddenHits.map(h => `${h.id}（${h.reason}）`).join('；')}`,
    );
    Object.assign(err, { routeInfo: info });
    throw err;
  }
  let { text, managed } = plan;
  const target = fingerprint(resolve(filePath));
  const auditPrefixes = [prefix || 'praise-', VIDEO_ROUTE_PREFIX];
  if (rollback) {
    const saved = JSON.parse(undoText);
    if (saved.target !== target || !saved.run) throw new Error('回滚凭据与目标不符');
    if (parsedCurrent === null || !parsedCurrent.routes || state.undone === saved.run) return { ...info, action: 'unchanged' };
    if (state.run !== saved.run || state.proof !== fingerprint(undoText)) throw new Error('回滚凭据不是最近一次写入');
    if (saved.backup && Object.keys(saved.updates).length) {
      const original = snapshot(saved.backup);
      if (fingerprint(original) !== saved.original) throw new Error('回滚备份不匹配');
      saved.previous = Object.fromEntries(JSON.parse(original).routes.map(r => [r.id, r]));
    }
    const next = undoRoutes(parsedCurrent, saved, state);
    const rollbackAudit = auditManagedRoutes(next.config, { prefixes: auditPrefixes });
    if (rollbackAudit.forbiddenHits.length > 0) {
      throw new Error(`回滚不得恢复禁用候选：${rollbackAudit.forbiddenHits.map(h => h.id).join('、')}`);
    }
    if (next.changed) text = JSON.stringify(next.config, null, 2) + '\n';
    managed = next.managed;
  }
  if (text === current) {
    if (!rollback && plan.stateChanged && !dryRun) {
      const run = randomUUID();
      const lock = filePath + '.workspace-lock';
      const options = { flag: 'wx', mode: 0o600 };
      try {
        writeFileSync(lock, run, options);
        try {
          const next = { ...state, version: 1, managed };
          commitStateOnly(filePath, current, stateText, JSON.stringify(next));
        } finally {
          if (snapshot(lock) === run) unlinkSync(lock);
        }
      } catch (err) {
        if (err && typeof err === 'object') Object.assign(err, { routeInfo: info });
        throw err;
      }
    }
    return { ...info, action: 'unchanged' };
  }
  const action = current === null ? 'create' : 'update';
  if (dryRun) return { ...info, action: 'would-' + action };
  const run = randomUUID();
  const lock = filePath + '.workspace-lock';
  const options = { flag: 'wx', mode: 0o600 };
  try {
    writeFileSync(lock, run, options);
    try {
      let receipt;
      const next = { version: 1, managed, run };
      if (rollback) next.undone = state.run;
      else {
        const before = current === null ? [] : JSON.parse(current).routes ?? [];
        const previous = Object.fromEntries(Object.keys(updates).map(id => [id, before.find(r => r?.id === id)]));
        const removedRoutes = Object.fromEntries(removed.map(id => [id, before.find(r => r?.id === id)]));
        const body = JSON.stringify({
          target,
          run,
          previous,
          updates,
          ...(removed.length ? { removed: removedRoutes } : {}),
          receipt: receiptFor(JSON.parse(text), added),
        });
        receipt = filePath + '.receipt-' + run + '.json';
        writeFileSync(receipt, body, options);
        next.proof = fingerprint(body);
      }
      const backup = commitRoutes(filePath, current, text, now, stateText, JSON.stringify(next));
      const persistedText = snapshot(filePath);
      if (persistedText !== null) {
        const postAudit = auditManagedRoutes(JSON.parse(persistedText), { prefixes: auditPrefixes });
        if (postAudit.forbiddenHits.length > 0) {
          throw new Error(`路由写入后回读核验发现残留禁用候选：${postAudit.forbiddenHits.map(h => h.id).join('、')}`);
        }
      }
      return { ...info, action: action + 'd', backup, receipt };
    } finally {
      if (snapshot(lock) === run) unlinkSync(lock);
    }
  } catch (err) {
    if (err && typeof err === 'object') Object.assign(err, { routeInfo: info });
    throw err;
  }
}

function desensitizedFileLabel(filePath) {
  const parts = resolve(filePath).split(/[\\/]+/);
  const ownersIdx = parts.lastIndexOf('owners');
  if (ownersIdx >= 1) return `${parts[ownersIdx - 1]}/model-groups.json`;
  return basename(filePath);
}

function desensitizeFsError(err) {
  const code = typeof err?.code === 'string' && /^[A-Z0-9_]+$/.test(err.code) ? err.code : null;
  if (code) return `读取配置失败（${code}）`;
  if (err?.message === '目标不是普通文件') return err.message;
  return '读取配置失败（IO_ERROR）';
}

/**
 * 脱敏核验本机或指定 model-groups.json 的生效受管路由（含已有 video-* 路由），不输出 ownerId、deviceId 或绝对家目录。
 */
export function verifyModelGroups({
  repoRoot = DEFAULT_REPO_ROOT, spec = undefined, videoSpec = undefined, device = undefined, platform = process.platform, homeDir = homedir(),
  env = process.env, host = hostname(), files = undefined, localValues = null,
} = {}) {
  const resolvedSpec = spec ?? loadRoutesSpec(repoRoot, { env, homeDir, localValues });
  validateRoutesSpec(resolvedSpec);
  const name = detectDeviceName(resolvedSpec, { device, env, host });
  if (!name || !resolvedSpec.devices[name]) {
    return { ok: false, device: name ?? null, error: '未识别当前设备，无法核验受管路由', files: [], unverified: [] };
  }
  const routes = selectRoutesForDevice(resolvedSpec, name);
  const resolvedVideo = videoSpec !== undefined ? videoSpec : loadVideoRoutesSpec(repoRoot);
  let videoRoutes = [];
  if (resolvedVideo !== null) {
    validateVideoRoutesSpec(resolvedVideo, resolvedSpec);
    videoRoutes = selectVideoRoutesForDevice(resolvedVideo, resolvedSpec, name);
  }
  const expectedRoutes = [...routes, ...videoRoutes].map(r => r.id);
  const targets = files || findModelGroupsFiles({ platform, homeDir, ownerId: resolvedSpec.ownerId });
  const otherDevices = Object.keys(resolvedSpec.devices || {}).filter(d => d !== name);
  const unverified = otherDevices.map(d => `其他设备未在本机回读：${d}`);
  if (!targets.length) {
    const reason = files !== undefined ? '未提供待核验的配置文件' : '本机未发现 Cindy 数据目录';
    return {
      ok: false,
      device: name,
      error: reason,
      expectedRoutes,
      files: [],
      unverified: [reason, ...unverified],
    };
  }
  const prefixes = [resolvedSpec.routeIdPrefix, VIDEO_ROUTE_PREFIX].filter(Boolean);
  const fileReports = targets.map(file => {
    const label = desensitizedFileLabel(file);
    let text;
    try {
      text = snapshot(file);
    } catch (err) {
      return { label, exists: false, ok: false, error: desensitizeFsError(err), coveredRoutes: [], forbiddenHits: [], emptyRoutes: [], unverifiedRoutes: [], missingExpectedRoutes: expectedRoutes, unmanagedCount: 0 };
    }
    if (text === null) {
      return { label, exists: false, ok: false, error: '配置文件不存在', coveredRoutes: [], forbiddenHits: [], emptyRoutes: [], unverifiedRoutes: [], missingExpectedRoutes: expectedRoutes, unmanagedCount: 0 };
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { label, exists: true, ok: false, error: 'model-groups.json 不是合法 JSON', coveredRoutes: [], forbiddenHits: [], emptyRoutes: [], unverifiedRoutes: [], missingExpectedRoutes: expectedRoutes, unmanagedCount: 0 };
    }
    const audit = auditManagedRoutes(parsed, { prefixes, expectedIds: expectedRoutes });
    for (const u of audit.unverifiedRoutes) {
      unverified.push(`${label} ${u.id}[${u.index}] 未验证：${u.reason}`);
    }
    return {
      label,
      exists: true,
      ok: audit.ok,
      coveredRoutes: audit.covered,
      forbiddenHits: audit.forbiddenHits,
      emptyRoutes: audit.emptyRoutes,
      unverifiedRoutes: audit.unverifiedRoutes,
      missingExpectedRoutes: audit.missingExpected,
      unmanagedCount: audit.unmanagedCount,
    };
  });
  return {
    ok: fileReports.every(r => r.ok),
    device: name,
    expectedRoutes,
    files: fileReports,
    unverified,
  };
}

/** @typedef {{device?:string,host?:string,action?:string,routes?:string[]|number,results?:FileResult[],error?:string}} ApplyResult */
/** @returns {ApplyResult} */
export function applyModelGroups({
  repoRoot = DEFAULT_REPO_ROOT, spec = undefined, videoSpec = undefined, device = undefined, platform = process.platform, homeDir = homedir(),
  env = process.env, host = hostname(), files = undefined, dryRun = false, now = new Date(),
  localValues = null, expected = undefined,
} = {}) {
  const resolvedSpec = spec ?? loadRoutesSpec(repoRoot, { env, homeDir, localValues });
  validateRoutesSpec(resolvedSpec);
  const name = detectDeviceName(resolvedSpec, { device, env, host });
  if (!name) return { device: null, action: 'skipped-unknown-device', host: String(host) };
  if (!resolvedSpec.devices[name]) return { device: name, action: 'skipped-unknown-device' };
  const routes = selectRoutesForDevice(resolvedSpec, name);
  const resolvedVideo = videoSpec !== undefined ? videoSpec : loadVideoRoutesSpec(repoRoot);
  let videoRoutes = [];
  if (resolvedVideo !== null) {
    validateVideoRoutesSpec(resolvedVideo, resolvedSpec);
    videoRoutes = selectVideoRoutesForDevice(resolvedVideo, resolvedSpec, name);
  }
  const targets = files || findModelGroupsFiles({ platform, homeDir, ownerId: resolvedSpec.ownerId });
  if (!targets.length) return { device: name, action: 'skipped-no-cindy-data', routes: routes.length + videoRoutes.length };
  assertRouteSource(repoRoot);
  const errors = [];
  const results = targets.map(file => {
    try {
      return applyToFile(file, routes, resolvedSpec.routeIdPrefix, {
        dryRun,
        now,
        expected,
        appendOnlyRoutes: videoRoutes,
      });
    } catch (err) {
      errors.push(err.message);
      const routeInfo = err && typeof err === 'object' && 'routeInfo' in err ? err.routeInfo : null;
      return {
        path: file,
        action: 'error',
        ...(routeInfo ? {
          drift: routeInfo.drift,
          blocked: routeInfo.blocked,
          ...(routeInfo.blockedReasons?.length ? { blockedReasons: routeInfo.blockedReasons } : {}),
        } : {}),
      };
    }
  });
  return {
    device: name,
    routes: [...routes, ...videoRoutes].map(r => r.id),
    results,
    ...(errors.length ? { error: errors.join(' / ') } : {}),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const valueOf = (flag) => {
    const i = args.indexOf(flag);
    return i >= 0 && !args[i + 1]?.startsWith('--') ? args[i + 1] : undefined;
  };
  const file = valueOf('--file');
  try {
    if (args.includes('--verify')) {
      if (args.includes('--file') && !file) throw new Error('请指定有效的 --file 路径');
      const report = verifyModelGroups({
        device: valueOf('--device'),
        ...(file ? { files: [resolve(file)] } : {}),
      });
      if (args.includes('--json')) {
        console.log(JSON.stringify(report));
      } else {
        console.log(`[apply-model-groups --verify] device=${report.device ?? 'unknown'} ok=${report.ok}`);
        for (const f of report.files ?? []) {
          console.log(`  ${f.label}: ok=${f.ok} covered=${f.coveredRoutes.length} forbidden=${f.forbiddenHits.length}`);
        }
      }
      if (!report.ok) process.exit(1);
      process.exit(0);
    }
    const expected = valueOf('--expect');
    const rollback = valueOf('--rollback');
    if ((args.includes('--file') && !file) || (args.includes('--expect') && (!file || !expected)) ||
        (args.includes('--rollback') && (!file || !rollback))) throw new Error('请指定 --file 和有效的预览版本或回滚凭据');
    /** @type {ApplyResult} */
    const res = rollback ? { results: [applyToFile(resolve(file), [], '', {
      dryRun: args.includes('--dry-run'), rollback, expected,
    })] } : applyModelGroups({
      expected,
      device: valueOf('--device'),
      dryRun: args.includes('--dry-run'),
      ...(file ? { files: [resolve(file)] } : {}),
    });
    if (args.includes('--json')) {
      console.log(JSON.stringify(res));
    } else {
      console.log(`[apply-model-groups] ${res.device ?? ''} ${res.action ?? ''}`.trim());
      for (const result of res.results ?? []) console.log('  ' + JSON.stringify(result));
    }
    if (res.error) throw new Error(res.error);
  } catch (err) {
    console.error(`[apply-model-groups] 错误：${err.message || err}`);
    process.exit(1);
  }
}
