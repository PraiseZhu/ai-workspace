#!/usr/bin/env node
// 只读审计近 N 小时（默认 24 小时）未走智能路由的派工记录，并向 local-review-check / batch claim 提供共用宿主路由核对能力。
// 用法：
//   node skills/orca-fanout/scripts/route-audit.mjs [--hours 24] [--db-dir <目录>] [--routes-file <路径>]
//     [--local-values <路径>] [--remote <ssh别名>] [--now <ISO|ms>] [--json] [--show-allowed] [--help]
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { isMain } from '../../approve-exec/scripts/lib/common.mjs';

function resolveSyncFile(name) {
  for (const rel of [`../../../sync/${name}`, `../../../../sync/${name}`]) {
    const candidate = fileURLToPath(new URL(rel, import.meta.url));
    if (existsSync(candidate)) return candidate;
  }
  return fileURLToPath(new URL(`../../../sync/${name}`, import.meta.url));
}

const DEFAULT_ROUTES_PATH = resolveSyncFile('model-groups.routes.json');
const DEFAULT_VIDEO_ROUTES_PATH = resolveSyncFile('video-routes.json');
const REMOTE_HOST_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const PLACEHOLDER_DEVICE_RE = /^<device-id:([^>]+)>$/;
const HEX64_RE = /^[a-f0-9]{64}$/i;
const ADDRESS_RE = /^([a-f0-9]{64})::([\w-]+)$/i;
const OVERRIDE_AT_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)$/;

export const TEST_ROUTES = Object.freeze(['praise-e2e', 'praise-handtest']);

export function cindyDirs(env = process.env, platform = process.platform, home = homedir()) {
  const root = platform === 'darwin'
    ? join(home, 'Library/Application Support')
    : platform === 'win32'
      ? (env.APPDATA || '')
      : (env.XDG_CONFIG_HOME || join(home, '.config'));
  if (!root) return [];
  return ['CindyGlobal', 'Cindy'].map((name) => join(root, name)).filter(existsSync);
}

export function normalizeHarness(raw) {
  const clean = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!clean) return '';
  if (clean === 'claude-code' || clean === 'claude') return 'cc';
  if (clean === 'antigravity' || clean === 'agy') return 'acp';
  return clean;
}

export function normalizeModel(raw) {
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

function readJsonOptional(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function resolvePlaceholderDevice(raw, deviceIds) {
  const str = String(raw ?? '').trim();
  const m = PLACEHOLDER_DEVICE_RE.exec(str);
  if (!m) return str || null;
  const key = m[1];
  const mapped = deviceIds?.[key];
  return typeof mapped === 'string' && HEX64_RE.test(mapped.trim()) ? mapped.trim().toLowerCase() : null;
}

export function loadRouteCatalog({
  routesFile = process.env.AI_WORKSPACE_ROUTES_FILE || DEFAULT_ROUTES_PATH,
  videoRoutesFile = process.env.AI_WORKSPACE_VIDEO_ROUTES_FILE || DEFAULT_VIDEO_ROUTES_PATH,
  localValuesPath = process.env.AI_WORKSPACE_LOCAL_VALUES || join(homedir(), '.config', 'ai-workspace', 'local-values.json'),
} = {}) {
  const mainDoc = readJsonOptional(routesFile);
  if (!mainDoc || !Array.isArray(mainDoc.routes)) {
    throw new Error(`无法读取路由定义文件 ${routesFile}`);
  }
  const videoDoc = readJsonOptional(videoRoutesFile);
  const localValues = readJsonOptional(localValuesPath);
  const deviceIds = (localValues && typeof localValues.device_ids === 'object' && localValues.device_ids) || {};

  const routesById = new Map();
  const routeIdsByName = new Map();
  const allRoutes = [
    ...mainDoc.routes,
    ...(Array.isArray(videoDoc?.routes) ? videoDoc.routes : []),
  ];
  for (const r of allRoutes) {
    if (!r || typeof r.id !== 'string' || !r.id.trim()) continue;
    const id = r.id.trim();
    const candidates = Array.isArray(r.candidates) ? r.candidates : [];
    routesById.set(id, { id, name: String(r.name ?? '').trim(), candidates });
    if (typeof r.name === 'string' && r.name.trim()) {
      routeIdsByName.set(r.name.trim(), id);
    }
  }

  const deviceRoutes = new Map();
  const deviceAliases = new Map();
  const cindyDevices = (mainDoc.cindyDevices && typeof mainDoc.cindyDevices === 'object') ? mainDoc.cindyDevices : {};
  const videoDevices = (videoDoc?.devices && typeof videoDoc.devices === 'object') ? videoDoc.devices : {};

  function registerDeviceKey(key, routesSpec, aliasLabel) {
    if (!key) return;
    const norm = String(key).trim().toLowerCase();
    if (!norm) return;
    deviceRoutes.set(norm, routesSpec);
    if (aliasLabel) deviceAliases.set(norm, aliasLabel);
  }

  if (mainDoc.devices && typeof mainDoc.devices === 'object') {
    for (const [devKey, spec] of Object.entries(mainDoc.devices)) {
      if (!spec || typeof spec !== 'object') continue;
      let mainSpec;
      if (spec.routes === 'all') {
        mainSpec = 'all';
      } else if (Array.isArray(spec.routes)) {
        mainSpec = new Set(spec.routes.map((x) => String(x).trim()).filter(Boolean));
      } else {
        mainSpec = new Set();
      }
      let videoSpec;
      const vEntry = videoDevices[devKey];
      if (vEntry === 'all') {
        videoSpec = 'all';
      } else if (Array.isArray(vEntry)) {
        videoSpec = new Set(vEntry.map((x) => String(x).trim()).filter(Boolean));
      } else {
        videoSpec = new Set();
      }
      const routeSpec = { main: mainSpec, video: videoSpec };
      const label = spec.cindyDevice || devKey;
      registerDeviceKey(devKey, routeSpec, label);
      if (spec.cindyDevice) {
        registerDeviceKey(spec.cindyDevice, routeSpec, label);
        const mappedId = resolvePlaceholderDevice(cindyDevices[spec.cindyDevice], deviceIds);
        if (mappedId) registerDeviceKey(mappedId, routeSpec, label);
      }
      if (Array.isArray(spec.hostnames)) {
        for (const h of spec.hostnames) registerDeviceKey(h, routeSpec, label);
      }
      const directId = deviceIds[devKey];
      if (typeof directId === 'string' && HEX64_RE.test(directId.trim())) {
        registerDeviceKey(directId.trim().toLowerCase(), routeSpec, label);
      }
    }
  }
  for (const [alias, placeholder] of Object.entries(cindyDevices)) {
    const mappedId = resolvePlaceholderDevice(placeholder, deviceIds);
    const existing = deviceRoutes.get(alias.toLowerCase());
    if (mappedId && existing !== undefined) {
      registerDeviceKey(mappedId, existing, alias);
    }
  }

  return { routesById, routeIdsByName, deviceRoutes, deviceAliases };
}

export function deviceAlias(catalog, targetDevice) {
  const clean = String(targetDevice ?? '').trim();
  if (!clean) return 'local';
  const hit = catalog?.deviceAliases?.get(clean.toLowerCase());
  if (hit) return hit;
  if (HEX64_RE.test(clean)) return `device:${clean.slice(0, 8)}`;
  return clean;
}

/**
 * 返回 true（目标电脑有该路由）、false（已知目标电脑确实没有该路由）、null（未知目标电脑，不能放行）。
 */
export function deviceHasRoute(catalog, targetDevice, routeId) {
  const clean = String(targetDevice ?? '').trim().toLowerCase();
  if (!clean || clean === 'local') return true;
  const spec = catalog?.deviceRoutes?.get(clean);
  if (spec === undefined) return null;
  const bucket = String(routeId).startsWith('video-') ? spec.video : spec.main;
  if (bucket === 'all') return catalog.routesById.has(routeId);
  return bucket.has(routeId);
}

export function modelInRouteCandidates(catalog, routeId, { model, harness = '' } = {}) {
  const route = catalog?.routesById?.get(routeId);
  if (!route) return false;
  const normModel = normalizeModel(model);
  if (!normModel) return false;
  const normHarness = normalizeHarness(harness);
  return route.candidates.some((c) => {
    const candModel = normalizeModel(c?.model);
    if (!candModel || candModel !== normModel) return false;
    if (!normHarness) return true;
    const candHarness = normalizeHarness(c?.agentKind);
    return !candHarness || candHarness === normHarness;
  });
}

// 跨机缺路由回退的唯一固定格式（单独成行，不猜自然语言）：
// 跨机缺路由：<目标机别名> 无 <路由 id>
export const MISSING_ROUTE_LINE_RE = /^跨机缺路由：([A-Za-z0-9._-]+)\s+无\s+((?:praise|video)-[a-z0-9-]+)$/;

export function parseMissingRouteLines(text) {
  const out = [];
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    const m = MISSING_ROUTE_LINE_RE.exec(line);
    if (m) out.push({ device: m[1], routeId: m[2].toLowerCase() });
  }
  return out;
}

export function formatMissingRouteLine(catalog, targetDevice, routeId) {
  return `跨机缺路由：${deviceAlias(catalog, targetDevice)} 无 ${routeId}`;
}

function sameTargetDevice(catalog, declaredDevice, targetDevice) {
  const a = String(declaredDevice ?? '').trim();
  const b = String(targetDevice ?? '').trim();
  if (!a || !b || HEX64_RE.test(a)) return false;
  const aliasA = catalog?.deviceAliases?.get(a.toLowerCase());
  const aliasB = catalog?.deviceAliases?.get(b.toLowerCase());
  if (aliasA && aliasB) return aliasA.toLowerCase() === aliasB.toLowerCase();
  return a.toLowerCase() === b.toLowerCase();
}

export function hasMissingRouteReason(text, routeId = null, { catalog = null, targetDevice = '' } = {}) {
  const lines = parseMissingRouteLines(text);
  if (!lines.length) return false;
  const wantRoute = routeId ? String(routeId).trim().toLowerCase() : '';
  return lines.some((entry) => {
    if (wantRoute && entry.routeId !== wantRoute) return false;
    if (targetDevice) return sameTargetDevice(catalog, entry.device, targetDevice);
    return !HEX64_RE.test(entry.device);
  });
}

/**
 * 核对「核对规则」第 2 种允许派法（目标电脑没有这条路由，按规则第 6 条显式传该路由候选里的型号）。
 * 三样缺一不可：型号在该路由候选里、目标电脑确实没有这条路由、派发说明含固定说明行「跨机缺路由：<目标机别名> 无 <路由 id>」。
 */
export function checkMissingRouteFallback({ targetDevice, model, harness = '', message = '' }, candidateRoutes, catalog) {
  const parsedLines = parseMissingRouteLines(message);
  const mentionedInMsg = [...new Set(parsedLines.map((x) => x.routeId))]
    .filter((id) => catalog?.routesById?.has(id));
  const routesToTry = Array.isArray(candidateRoutes) && candidateRoutes.length
    ? candidateRoutes
    : (mentionedInMsg.length > 0 ? mentionedInMsg : [...(catalog?.routesById?.keys() ?? [])]);
  const cleanDevice = String(targetDevice ?? '').trim();
  const isRemote = Boolean(cleanDevice) && cleanDevice.toLowerCase() !== 'local';
  const cleanModel = normalizeModel(model);

  if (!isRemote) {
    return { ok: false, missing: ['目标电脑不是缺少该路由的远端设备（本机须直接传 model_group）'] };
  }

  let bestMissing = null;
  let bestScore = Infinity;
  for (const routeId of routesToTry) {
    const hasRoute = deviceHasRoute(catalog, cleanDevice, routeId);
    const inCandidates = Boolean(cleanModel) && modelInRouteCandidates(catalog, routeId, { model: cleanModel, harness });
    const hasReason = hasMissingRouteReason(message, routeId, { catalog, targetDevice: cleanDevice });
    const missing = [];
    if (hasRoute === true) missing.push(`目标电脑（${deviceAlias(catalog, cleanDevice)}）已有路由 ${routeId}，不得绕开`);
    else if (hasRoute === null) missing.push(`无法确认目标电脑（${deviceAlias(catalog, cleanDevice)}）是否缺少路由 ${routeId}`);
    if (!inCandidates) missing.push(`型号 ${model || '空'}${harness ? `（${normalizeHarness(harness)}）` : ''} 不在路由 ${routeId} 的候选中`);
    if (!hasReason) {
      missing.push(`派发说明缺少固定行「${formatMissingRouteLine(catalog, cleanDevice, routeId)}」`);
    }
    if (missing.length === 0) {
      return { ok: true, routeId, reason: 'remote_missing_route', targetDevice: cleanDevice };
    }
    // 优先展示「目标机确缺该路由且型号在候选中、仅缺固定说明行」的路由，方便派单方直接照抄提示行
    const score = missing.length * 10 + (hasRoute === false ? 0 : 4) + (inCandidates ? 0 : 2);
    if (score < bestScore) {
      bestScore = score;
      bestMissing = missing;
    }
  }
  return { ok: false, missing: bestMissing ?? ['不满足目标电脑缺路由的显式传型号条件'] };
}

/**
 * 唯一例外：用户当次点名型号。必须同时提供用户原话与时间，缺任一项拒绝。
 */
export function parseUserOverride({ quote, at } = {}) {
  const hasQuote = quote !== undefined && quote !== null && String(quote).trim() !== '';
  const hasAt = at !== undefined && at !== null && String(at).trim() !== '';
  if (!hasQuote && !hasAt) {
    if (quote !== undefined || at !== undefined) {
      throw new Error('用户点名型号例外必须同时提供非空的用户原话（--user-override-quote）和时间（--user-override-at），缺一不可');
    }
    return null;
  }
  if (!hasQuote || !hasAt) {
    throw new Error('用户点名型号例外必须同时提供用户原话（--user-override-quote）和时间（--user-override-at），缺一不可');
  }
  const cleanQuote = String(quote).replace(/[\r\n]+/g, ' ').trim();
  const cleanAt = String(at).trim();
  if (cleanQuote.includes('-->')) {
    throw new Error('--user-override-quote 不能包含 HTML 注释结束符 -->');
  }
  if (!OVERRIDE_AT_RE.test(cleanAt) || Number.isNaN(Date.parse(cleanAt.replace(' ', 'T')))) {
    throw new Error(`--user-override-at 必须是合法的日期时间（如 2026-12-23T10:30:00+08:00），当前：${cleanAt}`);
  }
  return { quote: cleanQuote, at: cleanAt };
}

/**
 * 按 review-packets.mjs 给出的 review_route 算出允许的审查路由列表：
 * 同侧（Codex 侧 vs -agy 侧）只能升不能降（light <= standard <= deep），不能跨侧。
 */
export function allowedReviewRoutes(expectedReviewRoute) {
  const raw = String(expectedReviewRoute ?? '').trim();
  const m = /^praise-review(?:-(light|deep))?(-agy)?$/.exec(raw);
  if (!m) throw new Error(`无效的预期审查路由：${raw}`);
  const tier = m[1] || 'standard';
  const suffix = m[2] || '';
  if (tier === 'deep') return [`praise-review-deep${suffix}`];
  if (tier === 'standard') return [`praise-review${suffix}`, `praise-review-deep${suffix}`];
  return [`praise-review-light${suffix}`, `praise-review${suffix}`, `praise-review-deep${suffix}`];
}

function tableColumns(db, table) {
  try {
    return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
  } catch {
    return new Set();
  }
}

function safeJsonParse(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

/**
 * 解析一条 tool_use 消息内容，提取派工动作（create_worker / create_workers / send_to_session 新建会话）。
 */
export function extractDispatchItemsFromToolUse(rawContent) {
  const obj = typeof rawContent === 'string' ? safeJsonParse(rawContent) : rawContent;
  if (!obj || typeof obj !== 'object') return [];
  const tn = String(obj.toolName || obj.name || '').trim();
  if (!tn) return [];
  let action = null;
  let args = obj.input && typeof obj.input === 'object' ? obj.input : {};

  if (/(?:^|[:_])(?:run_tool|call_tool)$/.test(tn) && typeof args.name === 'string') {
    const inner = args.name.trim();
    if (inner === 'create_worker' || inner === 'create_workers' || inner === 'send_to_session') {
      action = inner;
      args = (args.arguments && typeof args.arguments === 'object')
        ? args.arguments
        : (args.args && typeof args.args === 'object' ? args.args : {});
    }
  } else if (/(?:^|[:_])create_workers$/.test(tn)) {
    action = 'create_workers';
  } else if (/(?:^|[:_])create_worker$/.test(tn)) {
    action = 'create_worker';
  } else if (/(?:^|[:_])send_to_session$/.test(tn)) {
    action = 'send_to_session';
  }
  if (!action) return [];

  if (action === 'create_workers') {
    const list = Array.isArray(args.workers) ? args.workers : [];
    if (list.length === 0 && args.saved_team_id) {
      return [{
        kind: 'worker',
        tool: action,
        index: 0,
        role: '',
        label: `saved_team:${String(args.saved_team_id).slice(0, 12)}`,
        model_group: '',
        model: '',
        harness: '',
        target_device: '',
        message: '',
        saved_team_id: String(args.saved_team_id),
      }];
    }
    return list.filter((w) => w && typeof w === 'object').map((w, index) => ({
      kind: 'worker',
      tool: action,
      index,
      role: String(w.role ?? '').trim(),
      label: String(w.label ?? '').trim(),
      model_group: typeof w.model_group === 'string' ? w.model_group.trim() : '',
      model: typeof w.model === 'string' ? w.model.trim() : '',
      harness: normalizeHarness(w.agent ?? w.agent_kind ?? ''),
      target_device: typeof w.execution_device_id === 'string' ? w.execution_device_id.trim() : '',
      message: String(w.initial_task ?? w.task ?? w.prompt ?? ''),
    }));
  }

  if (action === 'create_worker') {
    return [{
      kind: 'worker',
      tool: action,
      index: 0,
      role: String(args.role ?? '').trim(),
      label: String(args.label ?? '').trim(),
      model_group: typeof args.model_group === 'string' ? args.model_group.trim() : '',
      model: typeof args.model === 'string' ? args.model.trim() : '',
      harness: normalizeHarness(args.agent ?? args.agent_kind ?? ''),
      target_device: typeof args.execution_device_id === 'string' ? args.execution_device_id.trim() : '',
      message: String(args.initial_task ?? args.task ?? args.prompt ?? ''),
    }];
  }

  // send_to_session：仅新建会话属于派工；带 target_session_id 或 session_id 是给已有会话发消息；空参数探测调用跳过。
  const existingTarget = String(args.target_session_id ?? args.session_id ?? '').trim();
  if (existingTarget) return [];
  const hasAnyDispatchArg = Boolean(
    String(args.message ?? '').trim()
    || String(args.title ?? '').trim()
    || String(args.model_group ?? '').trim()
    || String(args.model ?? '').trim()
    || String(args.agent_kind ?? args.agent ?? '').trim(),
  );
  if (!hasAnyDispatchArg) return [];
  return [{
    kind: 'session',
    tool: action,
    index: 0,
    role: 'session',
    label: String(args.title ?? '').trim(),
    title: String(args.title ?? '').trim(),
    model_group: typeof args.model_group === 'string' ? args.model_group.trim() : '',
    model: typeof args.model === 'string' ? args.model.trim() : '',
    harness: normalizeHarness(args.agent_kind ?? args.agent ?? ''),
    target_device: typeof args.device === 'string' ? args.device.trim() : '',
    message: String(args.message ?? ''),
  }];
}

function readPluginModelRoutes(db, sessionId, catalog) {
  if (!sessionId) return [];
  const rows = db.prepare(`
    SELECT agent_meta, created_at FROM messages
    WHERE session_id = ? AND agent_meta IS NOT NULL AND agent_meta LIKE '%pluginModelRoute%'
    ORDER BY created_at ASC, rowid ASC
  `).all(sessionId);
  const routes = [];
  for (const row of rows) {
    const meta = safeJsonParse(row.agent_meta);
    const pmr = meta?.pluginModelRoute;
    if (!pmr || typeof pmr !== 'object') continue;
    const explicitId = [pmr.groupId, pmr.routeId, pmr.modelGroup, pmr.model_group]
      .find((v) => typeof v === 'string' && v.trim());
    const name = typeof pmr.pluginName === 'string' ? pmr.pluginName.trim() : '';
    const resolvedId = explicitId ? explicitId.trim() : (catalog?.routeIdsByName?.get(name) ?? null);
    routes.push({
      source: String(pmr.source ?? '').trim(),
      outcome: String(pmr.outcome ?? '').trim(),
      pluginName: name,
      routeId: resolvedId,
      reason: String(pmr.reason ?? '').trim(),
      created_at: row.created_at ?? null,
    });
  }
  return routes;
}

function readToolResultText(db, sessionId, toolUseId, msgCols) {
  if (!toolUseId || !msgCols.has('tool_use_id')) return null;
  const row = db.prepare(`
    SELECT content FROM messages
    WHERE session_id = ? AND role = 'tool_result' AND tool_use_id = ?
    ORDER BY created_at ASC, rowid ASC LIMIT 1
  `).get(sessionId, toolUseId);
  return row ? String(row.content ?? '') : null;
}

function isFailedToolResult(rawText) {
  if (!rawText) return false;
  const parsed = safeJsonParse(rawText);
  if (!parsed || typeof parsed !== 'object') return false;
  if (parsed.diagnostics && (parsed.diagnostics.isError === true || parsed.diagnostics.ok === false)) return true;
  if (parsed.isError === true || parsed.ok === false) return true;
  return false;
}

function findWorkerToolUse(db, worker) {
  const msgCols = tableColumns(db, 'messages');
  if (!msgCols.has('session_id') || !msgCols.has('role') || !msgCols.has('content')) return null;
  const selectToolUseId = msgCols.has('tool_use_id') ? 'tool_use_id' : 'NULL AS tool_use_id';
  const selectCreated = msgCols.has('created_at') ? 'created_at' : '0 AS created_at';
  const rows = db.prepare(`
    SELECT content, ${selectToolUseId}, ${selectCreated}
    FROM messages
    WHERE session_id = ? AND role = 'tool_use'
      AND (content LIKE '%create_worker%' OR content LIKE '%saved_team_id%')
    ORDER BY created_at DESC, rowid DESC
  `).all(worker.lead_session_id);

  const workerIds = [worker.id, worker.session_id, worker.remote_session_id].filter(Boolean);
  const candidates = [];

  for (const row of rows) {
    const items = extractDispatchItemsFromToolUse(row.content).filter((i) => i.kind === 'worker');
    if (!items.length) continue;
    const resText = readToolResultText(db, worker.lead_session_id, row.tool_use_id, msgCols);
    const resultMatchesWorker = Boolean(resText && workerIds.some((id) => resText.includes(id)));

    for (const item of items) {
      let score = 0;
      const labelMatch = Boolean(worker.label && item.label && worker.label === item.label);
      const roleMatch = Boolean(worker.role && item.role && worker.role === item.role);
      if (resultMatchesWorker) {
        if (items.length === 1 || labelMatch || roleMatch) score += 100;
        else continue;
      }
      if (labelMatch) score += 50;
      else if (worker.label && item.label && worker.label !== item.label) continue;
      if (roleMatch) score += 20;
      if (!resultMatchesWorker && !labelMatch && !roleMatch) continue;
      const timeDiff = (Number.isFinite(worker.created_at) && Number.isFinite(row.created_at) && worker.created_at > 1000 && row.created_at > 1000)
        ? Math.abs(worker.created_at - row.created_at)
        : 0;
      if (timeDiff > 120_000 && !resultMatchesWorker) continue;
      candidates.push({ item, score, timeDiff, created_at: row.created_at ?? 0 });
    }
  }

  if (!candidates.length) return null;
  candidates.sort((a, b) => (b.score - a.score) || (a.timeDiff - b.timeDiff) || (b.created_at - a.created_at));
  return candidates[0].item;
}

/**
 * 核对单个 Orca Worker（审查员或测试员）的宿主派工路由记录。
 */
export function verifyWorkerRoute({ db, worker, role, expectedRoutes, userOverride = null, catalog = loadRouteCatalog() }) {
  const roleLabel = role === 'tester' ? '测试员' : '审查员';
  const expectedText = expectedRoutes.join(' 或 ');
  const toolItem = findWorkerToolUse(db, worker);
  const pmrList = readPluginModelRoutes(db, worker.session_id, catalog);
  const routedPmr = pmrList.filter((p) => p.source === 'model-group' && p.outcome === 'routed' && p.routeId);
  const effectivePmr = routedPmr.at(-1) ?? null;

  if (!toolItem && !effectivePmr) {
    throw new Error(`未找到${roleLabel}的宿主派工记录，按没走路由处理；必须传 model_group: ${expectedText}`);
  }

  const toolGroup = toolItem?.model_group || '';
  if (toolGroup) {
    if (effectivePmr && effectivePmr.routeId && effectivePmr.routeId !== toolGroup) {
      throw new Error(`${roleLabel}宿主派工记录冲突（tool_use 为 ${toolGroup}，pluginModelRoute 为 ${effectivePmr.routeId}）`);
    }
    if (!expectedRoutes.includes(toolGroup)) {
      throw new Error(`${roleLabel}走了错误路由 ${toolGroup}，应传 model_group: ${expectedText}`);
    }
    return { ok: true, mode: 'model_group', route: toolGroup };
  }

  if (!toolItem && effectivePmr) {
    if (!expectedRoutes.includes(effectivePmr.routeId)) {
      throw new Error(`${roleLabel}走了错误路由 ${effectivePmr.routeId}，应传 model_group: ${expectedText}`);
    }
    return { ok: true, mode: 'plugin_model_route', route: effectivePmr.routeId };
  }

  // 直接写死型号（或未传 model_group）
  const targetDevice = toolItem.target_device || worker.execution_device_id || '';
  const fallback = checkMissingRouteFallback({
    targetDevice,
    model: toolItem.model,
    harness: toolItem.harness,
    message: toolItem.message,
  }, expectedRoutes, catalog);
  if (fallback.ok) {
    return { ok: true, mode: 'remote_missing_route', route: fallback.routeId, targetDevice: fallback.targetDevice };
  }

  if (userOverride) {
    return { ok: true, mode: 'user_override', override: userOverride };
  }

  const extra = targetDevice && targetDevice.toLowerCase() !== 'local'
    ? `；跨机显式回退校验未通过（${fallback.missing.join('；')}）`
    : '';
  const actualDesc = toolItem.model ? `直接指定型号 ${toolItem.model}` : '未传 model_group';
  throw new Error(`${roleLabel}未走智能路由（${actualDesc}），必须传 model_group: ${expectedText}${extra}`);
}

function splitSessionAddress(session) {
  const str = String(session ?? '').trim();
  const m = ADDRESS_RE.exec(str);
  if (m) return { device: m[1].toLowerCase(), sessionId: m[2] };
  return { device: '', sessionId: str };
}

function findSessionToolUseInDb(db, { fullSession, bareSessionId, title, itemRef }) {
  const msgCols = tableColumns(db, 'messages');
  if (!msgCols.has('session_id') || !msgCols.has('role') || !msgCols.has('content')) return null;
  const selectToolUseId = msgCols.has('tool_use_id') ? 'tool_use_id' : 'NULL AS tool_use_id';
  const selectCreated = msgCols.has('created_at') ? 'created_at' : '0 AS created_at';
  const rows = db.prepare(`
    SELECT session_id, content, ${selectToolUseId}, ${selectCreated}
    FROM messages
    WHERE role = 'tool_use' AND content LIKE '%send_to_session%'
    ORDER BY created_at DESC, rowid DESC
  `).all();

  const matches = [];
  for (const row of rows) {
    const items = extractDispatchItemsFromToolUse(row.content).filter((i) => i.kind === 'session');
    if (!items.length) continue;
    const item = items[0];
    const resText = readToolResultText(db, row.session_id, row.tool_use_id, msgCols);
    if (isFailedToolResult(resText)) continue;
    const resultHasSession = Boolean(resText && (resText.includes(fullSession) || resText.includes(bareSessionId)));
    const titleMatch = Boolean(title && item.title && item.title === title);
    const refMatch = Boolean(itemRef && item.message && item.message.toLowerCase().includes(String(itemRef).toLowerCase()));
    if (!resultHasSession && !titleMatch) continue;
    let score = 0;
    if (resultHasSession) score += 100;
    if (titleMatch) score += 40;
    if (refMatch) score += 20;
    matches.push({ item: { ...item, lead_session_id: row.session_id }, score, created_at: row.created_at ?? 0 });
  }
  if (!matches.length) return null;
  matches.sort((a, b) => (b.score - a.score) || (b.created_at - a.created_at));
  return matches[0].item;
}

function readSessionRouteMeta(db, sessionId) {
  if (!sessionId) return null;
  const cols = tableColumns(db, 'sessions');
  if (!cols.has('id')) return null;
  const fields = ['id'];
  if (cols.has('agent_kind')) fields.push('agent_kind');
  if (cols.has('model')) fields.push('model');
  if (cols.has('provider_id')) fields.push('provider_id');
  const row = db.prepare(`SELECT ${fields.join(', ')} FROM sessions WHERE id = ?`).get(sessionId);
  if (!row) return null;
  return {
    id: row.id,
    harness: normalizeHarness(row.agent_kind ?? ''),
    model: normalizeModel(row.model ?? ''),
    provider_id: typeof row.provider_id === 'string' ? row.provider_id.trim() : '',
  };
}

function listDbFiles(dbDirs) {
  const files = [];
  for (const dir of dbDirs) {
    if (!dir || !existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isFile() && /^cindy-.+\.db$/.test(entry.name)) {
        files.push(join(dir, entry.name));
      }
    }
  }
  return files;
}

/**
 * 只读解析宿主库中某个执行会话的派工记录与发起主控会话信息。
 */
export function resolveSessionDispatch({
  dbDirs = cindyDirs(),
  session,
  title = '',
  itemRef = '',
  catalog = loadRouteCatalog(),
}) {
  const { device: addrDevice, sessionId: bareSessionId } = splitSessionAddress(session);
  const files = listDbFiles(dbDirs);
  if (!files.length) {
    return { ok: false, reason: 'no_db', bareSessionId, addrDevice, toolItem: null, effectivePmr: null, leadSession: null };
  }

  let toolItem = null;
  let effectivePmr = null;
  let leadSession = null;
  let nonEmptyCount = 0;

  for (const file of files) {
    let db;
    try {
      db = new DatabaseSync(file, { readOnly: true, timeout: 0 });
    } catch (err) {
      throw new Error(`读取宿主会话库失败（${err.message}），按没走路由处理`);
    }
    try {
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' LIMIT 1").get()) continue;
      nonEmptyCount += 1;
      if (!toolItem) {
        toolItem = findSessionToolUseInDb(db, { fullSession: String(session), bareSessionId, title, itemRef });
        if (toolItem?.lead_session_id && !leadSession) {
          leadSession = readSessionRouteMeta(db, toolItem.lead_session_id);
        }
      }
      if (!effectivePmr) {
        const sessionExists = db.prepare('SELECT 1 FROM sessions WHERE id = ?').get(bareSessionId);
        if (sessionExists) {
          const pmrList = readPluginModelRoutes(db, bareSessionId, catalog);
          const routedPmr = pmrList.filter((p) => p.source === 'model-group' && p.outcome === 'routed' && p.routeId);
          effectivePmr = routedPmr.at(-1) ?? null;
        }
      }
    } finally {
      db.close();
    }
  }

  if (nonEmptyCount === 0 || (!toolItem && !effectivePmr)) {
    return { ok: false, reason: 'missing_host_record', bareSessionId, addrDevice, toolItem: null, effectivePmr: null, leadSession };
  }
  return { ok: true, bareSessionId, addrDevice, toolItem, effectivePmr, leadSession };
}

/**
 * 核对执行会话（batch.mjs claim）的宿主派工路由记录。
 */
export function verifySessionRoute({
  dbDirs = cindyDirs(),
  session,
  title = '',
  itemRef = '',
  expectedRoutes,
  userOverride = null,
  catalog = loadRouteCatalog(),
  dispatchInfo = null,
}) {
  const expectedText = expectedRoutes.join(' 或 ');
  const info = dispatchInfo ?? resolveSessionDispatch({ dbDirs, session, title, itemRef, catalog });
  if (!info.ok) {
    if (info.reason === 'no_db') {
      throw new Error(`未找到可读取的宿主会话库，按没走路由处理；应传 model_group: ${expectedText}`);
    }
    throw new Error(`未找到执行会话 ${info.bareSessionId} 的宿主派工记录，按没走路由处理；必须传 model_group: ${expectedText}`);
  }
  const { toolItem, effectivePmr, addrDevice } = info;

  const toolGroup = toolItem?.model_group || '';
  if (toolGroup) {
    if (effectivePmr && effectivePmr.routeId && effectivePmr.routeId !== toolGroup) {
      throw new Error(`执行会话宿主派工记录冲突（tool_use 为 ${toolGroup}，pluginModelRoute 为 ${effectivePmr.routeId}）`);
    }
    if (!expectedRoutes.includes(toolGroup)) {
      throw new Error(`执行会话走了错误路由 ${toolGroup}，应传 model_group: ${expectedText}`);
    }
    return { ok: true, mode: 'model_group', route: toolGroup };
  }

  if (!toolItem && effectivePmr) {
    if (!expectedRoutes.includes(effectivePmr.routeId)) {
      throw new Error(`执行会话走了错误路由 ${effectivePmr.routeId}，应传 model_group: ${expectedText}`);
    }
    return { ok: true, mode: 'plugin_model_route', route: effectivePmr.routeId };
  }

  const targetDevice = toolItem.target_device || addrDevice || '';
  const fallback = checkMissingRouteFallback({
    targetDevice,
    model: toolItem.model,
    harness: toolItem.harness,
    message: toolItem.message,
  }, expectedRoutes, catalog);
  if (fallback.ok) {
    return { ok: true, mode: 'remote_missing_route', route: fallback.routeId, targetDevice: fallback.targetDevice };
  }

  if (userOverride) {
    return { ok: true, mode: 'user_override', override: userOverride };
  }

  const extra = targetDevice && targetDevice.toLowerCase() !== 'local'
    ? `；跨机显式回退校验未通过（${fallback.missing.join('；')}）`
    : '';
  const actualDesc = toolItem.model ? `直接指定型号 ${toolItem.model}` : '未传 model_group';
  throw new Error(`执行会话未走智能路由（${actualDesc}），必须传 model_group: ${expectedText}${extra}`);
}

/**
 * 只读扫描近 hours 小时内的全部派工 tool_use（create_worker / create_workers / send_to_session 新建会话）。
 */
export function auditDispatches({
  dbDirs = cindyDirs(),
  hours = 24,
  now = Date.now(),
  catalog = loadRouteCatalog(),
  hostLabel = 'local',
} = {}) {
  const numHours = Number(hours);
  if (!Number.isFinite(numHours) || numHours <= 0) {
    throw new Error(`--hours 必须是正数，当前：${hours}`);
  }
  const nowMs = typeof now === 'number' ? now : Date.parse(now);
  if (!Number.isFinite(nowMs)) throw new Error(`--now 不是合法时间：${now}`);
  const cutoff = nowMs - numHours * 3600 * 1000;

  const files = listDbFiles(dbDirs);
  if (!files.length) {
    throw new Error('未找到可读取的宿主会话库（CindyGlobal / Cindy）');
  }

  const seenKeys = new Set();
  let scanned = 0;
  let routed = 0;
  let nonEmptyCount = 0;
  const leaks = [];
  const allowedFallbacks = [];

  for (const file of files) {
    const db = new DatabaseSync(file, { readOnly: true, timeout: 0 });
    try {
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' LIMIT 1").get()) continue;
      nonEmptyCount += 1;
      const msgCols = tableColumns(db, 'messages');
      if (!msgCols.has('role') || !msgCols.has('content') || !msgCols.has('created_at')) {
        throw new Error('宿主库缺少 messages 必需列');
      }
      const selectToolUseId = msgCols.has('tool_use_id') ? 'tool_use_id' : 'NULL AS tool_use_id';
      const selectSessionId = msgCols.has('session_id') ? 'session_id' : 'NULL AS session_id';
      const rows = db.prepare(`
        SELECT ${selectSessionId}, ${selectToolUseId}, content, created_at
        FROM messages
        WHERE role = 'tool_use' AND created_at >= ? AND created_at <= ?
          AND (content LIKE '%create_worker%' OR content LIKE '%send_to_session%' OR content LIKE '%saved_team_id%')
        ORDER BY created_at DESC, rowid DESC
      `).all(cutoff, nowMs);

      for (const row of rows) {
        const items = extractDispatchItemsFromToolUse(row.content);
        if (!items.length) continue;
        const resText = readToolResultText(db, row.session_id, row.tool_use_id, msgCols);
        const failed = isFailedToolResult(resText);

        for (const item of items) {
          const dedupeKey = row.tool_use_id
            ? `${row.tool_use_id}:${item.index}`
            : `${row.created_at}:${item.tool}:${item.index}:${item.label}:${item.model}`;
          if (seenKeys.has(dedupeKey)) continue;
          seenKeys.add(dedupeKey);
          scanned += 1;

          if (item.model_group && catalog.routesById.has(item.model_group)) {
            routed += 1;
            continue;
          }

          const fallback = checkMissingRouteFallback({
            targetDevice: item.target_device,
            model: item.model,
            harness: item.harness,
            message: item.message,
          }, null, catalog);

          const baseRecord = {
            at: new Date(row.created_at).toISOString(),
            host: hostLabel,
            tool: item.tool,
            kind: item.kind,
            role: item.role || item.kind,
            label: (item.label || '').slice(0, 60),
            model: item.model || '(未指定)',
            harness: item.harness || '(未指定)',
            target_device: deviceAlias(catalog, item.target_device),
            failed,
          };

          if (fallback.ok) {
            allowedFallbacks.push({
              ...baseRecord,
              fallback_route: fallback.routeId,
              reason: '目标电脑无此路由，已按规则第 6 条显式传候选型号并写明原因',
            });
          } else {
            leaks.push({
              ...baseRecord,
              ...(item.model_group ? { invalid_model_group: item.model_group } : {}),
              reason: item.saved_team_id
                ? '使用 saved_team_id 且未显式传 model_group'
                : item.model_group
                  ? `传入未定义路由 ${item.model_group}`
                  : item.target_device && item.target_device.toLowerCase() !== 'local'
                    ? `未传 model_group，且跨机回退缺项：${fallback.missing.join('；')}`
                    : '未传 model_group（直接指定型号或走默认）',
            });
          }
        }
      }
    } finally {
      db.close();
    }
  }

  if (nonEmptyCount === 0) {
    throw new Error('宿主会话库均为空库，无法完成路由自查');
  }

  const byBucket = {};
  for (const leak of leaks) {
    const key = `${leak.role} | ${leak.model} | ${leak.harness}`;
    byBucket[key] = (byBucket[key] || 0) + 1;
  }

  return {
    ok: true,
    hours: numHours,
    scanned,
    routed,
    leaks,
    allowed_fallbacks: allowedFallbacks,
    summary: {
      scanned,
      routed,
      leak_count: leaks.length,
      allowed_fallback_count: allowedFallbacks.length,
      by_bucket: byBucket,
    },
  };
}

export function mergeAuditResults(results, hours) {
  const leaks = [];
  const allowedFallbacks = [];
  let scanned = 0;
  let routed = 0;
  for (const r of results) {
    scanned += r.scanned;
    routed += r.routed;
    leaks.push(...r.leaks);
    allowedFallbacks.push(...r.allowed_fallbacks);
  }
  const byBucket = {};
  for (const leak of leaks) {
    const key = `${leak.role} | ${leak.model} | ${leak.harness}`;
    byBucket[key] = (byBucket[key] || 0) + 1;
  }
  return {
    ok: true,
    hours,
    scanned,
    routed,
    leaks,
    allowed_fallbacks: allowedFallbacks,
    summary: {
      scanned,
      routed,
      leak_count: leaks.length,
      allowed_fallback_count: allowedFallbacks.length,
      by_bucket: byBucket,
    },
  };
}

export function formatAuditReport(result, { showAllowed = false } = {}) {
  const hasLeaks = result.leaks.length > 0;
  const hasAllowed = result.allowed_fallbacks.length > 0;
  if (!hasLeaks && (!showAllowed || !hasAllowed)) return '';

  const lines = [];
  if (hasLeaks) {
    lines.push(`[路由自查] 近 ${result.hours} 小时发现 ${result.leaks.length} 条未走智能路由的派工（共扫描 ${result.scanned} 条，正常走路由 ${result.routed} 条）：`);
    for (const [bucket, count] of Object.entries(result.summary.by_bucket).sort((a, b) => b[1] - a[1])) {
      lines.push(`- ${bucket}：${count} 次`);
    }
    lines.push('明细（已脱敏）：');
    for (const item of result.leaks.slice(0, 30)) {
      const failTag = item.failed ? ' [失败重试]' : '';
      lines.push(`  - ${item.at} [${item.host}] ${item.tool} role=${item.role} label=${item.label || '-'} model=${item.model} harness=${item.harness} target=${item.target_device}${failTag}（${item.reason}）`);
    }
    if (result.leaks.length > 30) {
      lines.push(`  - ... 其余 ${result.leaks.length - 30} 条已省略`);
    }
  }
  if (hasAllowed && (hasLeaks || showAllowed)) {
    lines.push(`允许回退（不算漏网，共 ${result.allowed_fallbacks.length} 条）：`);
    for (const item of result.allowed_fallbacks.slice(0, 20)) {
      lines.push(`  - ${item.at} [${item.host}] ${item.tool} role=${item.role} label=${item.label || '-'} model=${item.model} harness=${item.harness} target=${item.target_device} fallback=${item.fallback_route}`);
    }
  }
  return lines.join('\n');
}

export function buildRemoteAuditShellCommand(host, hours, scriptPath = '$HOME/.claude/skills/orca-fanout/scripts/route-audit.mjs') {
  if (!REMOTE_HOST_RE.test(host)) throw new Error(`非法的远端主机别名：${host}`);
  const numHours = Number(hours);
  if (!Number.isFinite(numHours) || numHours <= 0) throw new Error(`--hours 必须是正数，当前：${hours}`);
  return [
    'NODE_BIN="$(command -v node 2>/dev/null || true)"',
    'if [ -z "$NODE_BIN" ]; then',
    '  for p in /opt/homebrew/bin/node /usr/local/bin/node "$HOME/.volta/bin/node" "$HOME/.asdf/shims/node" "$HOME/.fnm/current/bin/node"; do',
    '    if [ -x "$p" ]; then NODE_BIN="$p"; break; fi',
    '  done',
    'fi',
    'if [ -z "$NODE_BIN" ]; then',
    '  NODE_BIN="$(zsh -lc \'command -v node\' 2>/dev/null | awk \'NF{line=$0} END{print line}\')"',
    'fi',
    'if [ -z "$NODE_BIN" ]; then',
    '  NODE_BIN="$(bash -lc \'command -v node\' 2>/dev/null | awk \'NF{line=$0} END{print line}\')"',
    'fi',
    'if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then',
    '  echo "REMOTE_NODE_MISSING: 远端主机缺少 node（非登录与登录 shell 均未找到）" >&2',
    '  exit 127',
    'fi',
    `exec "$NODE_BIN" "${scriptPath}" --hours ${numHours} --host-label "${host}" --json`,
  ].join('\n');
}

export function runRemoteAudit(host, hours, exec = execFileSync) {
  if (!REMOTE_HOST_RE.test(host)) throw new Error(`非法的远端主机别名：${host}`);
  const remoteCmd = buildRemoteAuditShellCommand(host, hours);
  let raw;
  try {
    raw = exec('ssh', [
      '-o', 'ConnectTimeout=10',
      '-o', 'BatchMode=yes',
      host,
      remoteCmd,
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000, maxBuffer: 8 << 20 });
  } catch (err) {
    const stderrText = String(err?.stderr ?? '').trim();
    if (err?.status === 127 || /REMOTE_NODE_MISSING|command not found.*node|node: not found/i.test(stderrText)) {
      throw new Error(`远端主机 ${host} 缺少 node（非登录与登录 shell 均未找到），无法完成路由自查`);
    }
    const detail = stderrText ? stderrText.split(/\r?\n/).filter(Boolean).slice(-1)[0] : String(err?.message ?? 'SSH 执行失败');
    throw new Error(`远端主机 ${host} 路由自查执行失败：${detail}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`远端主机 ${host} 路由自查未返回有效 JSON`);
  }
  if (!parsed || parsed.ok !== true) throw new Error(`远端 ${host} 路由自查返回无效结果`);
  return parsed;
}

const HELP_TEXT = [
  '用法：node skills/orca-fanout/scripts/route-audit.mjs [选项]',
  '只读检查近 N 小时（默认 24 小时）宿主 Cindy 记录里未走智能路由的派工。',
  '没有漏网时默认输出为空（exit 0）；数据库缺失或损坏时退出码 2。',
  '',
  '选项：',
  '  --hours <N>          扫描窗口小时数（默认 24）',
  '  --db-dir <目录>      指定 Cindy 数据库目录（可重复传）',
  '  --routes-file <路径> 指定路由定义 JSON',
  '  --local-values <路径> 指定 local-values.json',
  '  --remote <ssh别名>   同时经 SSH 只读汇总远端主机（可重复传或逗号分隔）',
  '  --host-label <名称>  本机记录标签（默认 local）',
  '  --now <ISO|ms>       指定当前时间（测试用）',
  '  --json               输出结构化 JSON（始终包含 leaks 与 allowed_fallbacks）',
  '  --show-allowed       文本模式下即使无漏网也列出允许的跨机回退',
  '  --help               显示此帮助',
].join('\n');

function parseCliArgs(argv) {
  const out = { dbDirs: [], remotes: [], hours: 24, json: false, showAllowed: false, help: false, hostLabel: 'local' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { out.help = true; continue; }
    if (a === '--json') { out.json = true; continue; }
    if (a === '--show-allowed') { out.showAllowed = true; continue; }
    if (!a.startsWith('--') || i + 1 >= argv.length) throw new Error(`参数无效：${a}`);
    const val = argv[++i];
    if (a === '--hours') out.hours = Number(val);
    else if (a === '--db-dir') out.dbDirs.push(val);
    else if (a === '--routes-file') out.routesFile = val;
    else if (a === '--local-values') out.localValuesPath = val;
    else if (a === '--remote') out.remotes.push(...val.split(',').map((s) => s.trim()).filter(Boolean));
    else if (a === '--host-label') out.hostLabel = val;
    else if (a === '--now') out.now = /^\d+$/.test(val) ? Number(val) : val;
    else throw new Error(`未知参数：${a}`);
  }
  return out;
}

export function main(argv = process.argv.slice(2), { exec = execFileSync } = {}) {
  const opts = parseCliArgs(argv);
  if (opts.help) return { help: true, text: HELP_TEXT };
  const catalog = loadRouteCatalog({
    ...(opts.routesFile ? { routesFile: opts.routesFile } : {}),
    ...(opts.localValuesPath ? { localValuesPath: opts.localValuesPath } : {}),
  });
  const localResult = auditDispatches({
    dbDirs: opts.dbDirs.length ? opts.dbDirs : cindyDirs(),
    hours: opts.hours,
    ...(opts.now !== undefined ? { now: opts.now } : {}),
    catalog,
    hostLabel: opts.hostLabel,
  });
  const results = [localResult];
  for (const host of opts.remotes) {
    results.push(runRemoteAudit(host, opts.hours, exec));
  }
  const merged = results.length === 1 ? localResult : mergeAuditResults(results, opts.hours);
  return {
    result: merged,
    text: opts.json ? JSON.stringify(merged, null, 2) : formatAuditReport(merged, { showAllowed: opts.showAllowed }),
  };
}

if (isMain(import.meta.url)) {
  try {
    const out = main();
    if (out.text) process.stdout.write(out.text + '\n');
  } catch (err) {
    process.stderr.write(`route-audit: ${String(err.message).replace(/[\r\n]+/g, ' ')}\n`);
    process.exitCode = 2;
  }
}
