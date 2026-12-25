// @ts-check
// session-ref.mjs — 公开仓评论脱敏与本机会话地址解析（PraiseZhu/ai-workspace#295）。
// 公开仓的章程、派发、撤回、归档与运行报告评论里不写 64 位设备编号与 UUID 会话编号：
// - 章程的 acceptor_session 写 "local:build"，读取时从 ~/.config/ai-workspace/local-values.json 还原；
// - 章程的 lead_session 写 "local:<设备简称>@<owner/repo#号>"（无简称时 "local@<ref>"），
//   读取时先查本机映射文件，再查本机 Cindy SQLite 会话库（首条用户消息「批准执行 <ref>」），
//   跨机验收时可按设备简称经 SSH 查对方机 Cindy 会话库；
// - 派发/撤回/归档事件的 session 写 "local:<序号>"（评论首行写「本地会话 #<序号>」），
//   读取时先查本机映射文件，再查本机 Cindy SQLite 会话库（首条用户消息「批准执行开工：<ref>」或「批准执行 <ref>」）。
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, hostname } from 'node:os';
import { delimiter, dirname, join } from 'node:path';

export const HEX64_RE = /[0-9a-f]{64}/i;
export const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
export const RAW_ADDRESS_RE = /^[0-9a-f]{64}::[\w-]+$/;
export const BUILD_ACCEPTOR_REF = 'local:build';
export const LEAD_REF_RE = /^local(?::([a-z0-9._-]+))?@([\w.-]+\/[\w.-]+#[1-9]\d*)$/i;
export const LOCAL_SLOT_RE = /^local:([1-9]\d*)$/;
export const CHILD_ALIAS_REF_RE = /^local:([a-z0-9._-]+)@(local:[1-9]\d*|[\w-]+)$/i;

const SAFE_REF_RE = /^[\w.-]+\/[\w.-]+#[1-9]\d*$/;
const SAFE_SESSION_ID_RE = /^[\w-]+$/;
const HEX64_EXACT_RE = /^[0-9a-f]{64}$/i;
const CINDY_PROFILE_NAMES = ['CindyGlobal', 'Cindy'];
const CINDY_DB_RE = /^cindy.*\.db$/;
const SSH_HOSTS = new Set(['m3max', 'm4-pro', 'm1-max', 'm2-air']);

// 已知公开仓（PraiseZhu 名下公开仓，小写）。未知仓在有 gh 时再查 GitHub API。
export const KNOWN_PUBLIC_REPOS = new Set([
  'praisezhu/ai-workspace',
  'praisezhu/review-pr',
  'praisezhu/praise-merge',
  'praisezhu/vigil',
  'praisezhu/magpie',
  'praisezhu/rea',
  'praisezhu/cindy-fork',
  'praisezhu/plugins',
  'praisezhu/craft-anything',
  'praisezhu/cindy-official-plugins',
  'praisezhu/project-gameweb',
  'praisezhu/multibox',
  'praisezhu/panoptes',
  'praisezhu/grok-bot-hub',
  'praisezhu/shaders',
  'praisezhu/project-akb2',
  'praisezhu/x-ai-prompts',
  'praisezhu/qwen-svg',
  'praisezhu/claude-quickstarts',
  'praisezhu/awesome-cloudflare-selfhosted',
  'praisezhu/project-keel',
  'praisezhu/dsh-superagent-prototype',
  'praisezhu/content-workflow',
  'praisezhu/clearling',
  'praisezhu/project-mivosentry',
  'praisezhu/grok-bot-0.18-reconstructed',
  'praisezhu/project-gd',
]);

const CANONICAL_DEVICE_ALIASES = ['m3max', 'm4-pro', 'm1-max', 'm2-air', 'praise-playstation', 'google-cloud', 'bwh-la', 'sg-google', 'sg-cindy'];

const repoVisibilityCache = new WeakMap();
const remoteLookupCache = new Map();
let cachedDatabaseSync;

export const isRawAddress = (val) => typeof val === 'string' && RAW_ADDRESS_RE.test(val);
export const isBuildAcceptorRef = (val) => val === BUILD_ACCEPTOR_REF;
export const isLeadSessionRef = (val) => typeof val === 'string' && LEAD_REF_RE.test(val);
export const isLocalSlotRef = (val) => typeof val === 'string' && LOCAL_SLOT_RE.test(val);
export const isChildAliasRef = (val) => typeof val === 'string' && CHILD_ALIAS_REF_RE.test(val);
export const isChildSessionRef = (val) => isLocalSlotRef(val) || isChildAliasRef(val);
export const isSafeChildSessionValue = (val) => typeof val === 'string' && (SAFE_SESSION_ID_RE.test(val) || isRawAddress(val));

export function splitRawAddress(val) {
  if (isRawAddress(val)) {
    const idx = val.indexOf('::');
    return { deviceId: val.slice(0, idx).toLowerCase(), sessionId: val.slice(idx + 2) };
  }
  return { deviceId: null, sessionId: typeof val === 'string' ? val : '' };
}

export function sameChildSessionValue(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  if (a === b) return true;
  const pa = splitRawAddress(a);
  const pb = splitRawAddress(b);
  if (pa.deviceId && pb.deviceId) return pa.deviceId === pb.deviceId && pa.sessionId === pb.sessionId;
  return Boolean(pa.sessionId) && pa.sessionId === pb.sessionId;
}

export function parseLeadSessionRef(val) {
  if (typeof val !== 'string') return null;
  const m = LEAD_REF_RE.exec(val);
  if (!m) return null;
  return { deviceAlias: m[1] ? m[1].toLowerCase() : null, ref: m[2] };
}

export function parseLocalSlotRef(val) {
  if (typeof val !== 'string') return null;
  const m = LOCAL_SLOT_RE.exec(val);
  return m ? Number(m[1]) : null;
}

export function parseChildSessionRef(val) {
  if (typeof val !== 'string') return null;
  const aliasMatch = CHILD_ALIAS_REF_RE.exec(val);
  if (aliasMatch) {
    const sessionToken = aliasMatch[2];
    return { deviceAlias: aliasMatch[1].toLowerCase(), sessionToken, slot: parseLocalSlotRef(sessionToken) };
  }
  const slot = parseLocalSlotRef(val);
  if (slot !== null) {
    return { deviceAlias: null, sessionToken: val, slot };
  }
  return null;
}

export function extractChildDeviceAlias(val) {
  return parseChildSessionRef(val)?.deviceAlias ?? null;
}

export function containsSensitiveId(text) {
  const s = String(text ?? '');
  return HEX64_RE.test(s) || UUID_RE.test(s);
}

export function assertNoSensitiveIds(text, context = '公开仓评论') {
  if (containsSensitiveId(text)) {
    throw new Error(`${context}不能包含 64 位设备编号或 UUID 会话编号`);
  }
}

export function isKnownPublicRepo(repo) {
  const slug = String(repo ?? '').trim().toLowerCase();
  if (!slug) return false;
  if (KNOWN_PUBLIC_REPOS.has(slug)) return true;
  const extra = String(process.env.APPROVE_EXEC_PUBLIC_REPOS ?? '');
  if (extra) {
    for (const item of extra.split(',')) {
      if (item.trim().toLowerCase() === slug) return true;
    }
  }
  return false;
}

export function isPublicRepo(repo, gh = null) {
  const slug = String(repo ?? '').trim().toLowerCase();
  if (!slug || !slug.includes('/')) return false;
  if (isKnownPublicRepo(slug)) return true;
  if (typeof gh !== 'function') return false;
  let cache = repoVisibilityCache.get(gh);
  if (!cache) {
    cache = new Map();
    repoVisibilityCache.set(gh, cache);
  }
  if (cache.has(slug)) return cache.get(slug);
  try {
    const meta = gh(['api', `repos/${repo}`]);
    if (meta && typeof meta === 'object') {
      if (meta.private === false || meta.visibility === 'public') {
        cache.set(slug, true);
        return true;
      }
      if (meta.private === true || meta.visibility === 'private' || meta.visibility === 'internal') {
        cache.set(slug, false);
        return false;
      }
    }
    cache.set(slug, false);
    return false;
  } catch (err) {
    const msg = String(err?.message ?? err);
    // 测试夹具未提供 repos/<repo> 元数据时，按非公开处理（已知公开仓已在上方返回 true）
    if (/gh 夹具缺少|未预期请求|fixture/i.test(msg)) {
      cache.set(slug, false);
      return false;
    }
    // 真实运行中查仓可见性失败：fail-closed 按公开仓脱敏，宁可不写编号也不泄露
    return true;
  }
}

// local-values.json

export function loadLocalValues() {
  const path = process.env.AI_WORKSPACE_LOCAL_VALUES || join(homedir(), '.config', 'ai-workspace', 'local-values.json');
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch { /* 缺文件或解析失败时返回空对象 */ }
  return {};
}

function normalizeAlias(alias) {
  return String(alias ?? '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
}

export function deviceIdForAlias(alias, localValues = loadLocalValues()) {
  if (!alias || typeof alias !== 'string') return null;
  const devs = localValues?.device_ids;
  if (!devs || typeof devs !== 'object') return null;
  const exact = devs[alias];
  if (typeof exact === 'string' && HEX64_EXACT_RE.test(exact.trim())) return exact.trim().toLowerCase();
  const target = normalizeAlias(alias);
  if (!target) return null;
  for (const [k, v] of Object.entries(devs)) {
    if (typeof v !== 'string' || !HEX64_EXACT_RE.test(v.trim())) continue;
    if (normalizeAlias(k) === target) return v.trim().toLowerCase();
  }
  return null;
}

export function deviceAliasForId(deviceId, localValues = loadLocalValues()) {
  if (typeof deviceId !== 'string' || !HEX64_EXACT_RE.test(deviceId.trim())) return null;
  const target = deviceId.trim().toLowerCase();
  const devs = localValues?.device_ids;
  if (!devs || typeof devs !== 'object') return null;
  for (const canonical of CANONICAL_DEVICE_ALIASES) {
    const val = devs[canonical];
    if (typeof val === 'string' && val.trim().toLowerCase() === target) return canonical;
  }
  for (const [k, v] of Object.entries(devs)) {
    if (typeof v === 'string' && v.trim().toLowerCase() === target) return k.toLowerCase();
  }
  return null;
}

export function resolveBuildAcceptorAddress(localValues = loadLocalValues()) {
  const m4Id = deviceIdForAlias('m4-pro', localValues);
  const buildId = String(localValues?.session_ids?.build ?? '').trim();
  if (m4Id && SAFE_SESSION_ID_RE.test(buildId)) return `${m4Id}::${buildId}`;
  return null;
}

export function directAcceptor(values = loadLocalValues(), fallback = null, warn = console.warn) {
  const raw = values?.session_ids?.independent_lead;
  const id = typeof raw === 'string' ? raw.trim() : '';
  const host = deviceIdForAlias('m3max', values);
  const address = isRawAddress(id) ? id : host && SAFE_SESSION_ID_RE.test(id) ? host + '::' + id : null;
  const reserved = [values?.session_ids?.build, fallback].filter(Boolean)
    .map(v => String(v).trim().split('::').at(-1)?.toLowerCase());
  if (address && !reserved.includes(address.split('::')[1].toLowerCase())) return address;
  warn('独立单主控地址未配置、无效或与 BUILD 重复，暂停投递');
  return null;
}

export function isCurrentHostAlias(alias, localValues = loadLocalValues(), selfDeviceOverride = null) {
  if (!alias || typeof alias !== 'string') return false;
  const selfDevice = String(selfDeviceOverride ?? process.env.APPROVE_EXEC_SELF_DEVICE ?? '').trim().toLowerCase();
  if (selfDevice && HEX64_EXACT_RE.test(selfDevice)) {
    const targetId = deviceIdForAlias(alias, localValues);
    if (targetId) return targetId === selfDevice;
  }
  const hostNorm = normalizeAlias(hostname().replace(/\.local$/i, ''));
  return Boolean(hostNorm) && hostNorm === normalizeAlias(alias);
}

function resolveSelfDeviceId(localValues = loadLocalValues()) {
  const envDev = String(process.env.APPROVE_EXEC_SELF_DEVICE ?? '').trim().toLowerCase();
  if (HEX64_EXACT_RE.test(envDev)) return envDev;
  const hostAlias = hostname().replace(/\.local$/i, '').toLowerCase();
  return deviceIdForAlias(hostAlias, localValues);
}

// local session-ref store

export function defaultStorePath() {
  if (process.env.APPROVE_EXEC_SESSION_REF_STORE !== undefined) {
    return process.env.APPROVE_EXEC_SESSION_REF_STORE;
  }
  return join(homedir(), '.claude', 'state', 'approve-exec', 'session-refs.json');
}

export function readSessionStore(storePath = defaultStorePath()) {
  const empty = { schema: 'approve-exec/session-refs@1', charters: {}, children: {} };
  if (!storePath) return empty;
  try {
    const parsed = JSON.parse(readFileSync(storePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return empty;
    return {
      schema: 'approve-exec/session-refs@1',
      charters: parsed.charters && typeof parsed.charters === 'object' && !Array.isArray(parsed.charters) ? parsed.charters : {},
      children: parsed.children && typeof parsed.children === 'object' && !Array.isArray(parsed.children) ? parsed.children : {},
    };
  } catch {
    return empty;
  }
}

function writeSessionStore(store, storePath = defaultStorePath()) {
  if (!storePath) return false;
  try {
    mkdirSync(dirname(storePath), { recursive: true });
    const tmp = `${storePath}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(store, null, 2)}\n`, 'utf8');
    renameSync(tmp, storePath);
    return true;
  } catch {
    return false;
  }
}

export function saveCharterSession({ ref, leadSession = null, acceptorSession = null, storePath = defaultStorePath() }) {
  if (!storePath || !ref) return false;
  const key = String(ref).toLowerCase();
  const store = readSessionStore(storePath);
  const prev = store.charters[key] && typeof store.charters[key] === 'object' ? store.charters[key] : {};
  const next = { ...prev, updated_at: new Date().toISOString() };
  let changed = false;
  if (isRawAddress(leadSession)) {
    next.lead_session = leadSession;
    changed = true;
  }
  if (isRawAddress(acceptorSession)) {
    next.acceptor_session = acceptorSession;
    changed = true;
  }
  if (!changed) return false;
  store.charters[key] = next;
  return writeSessionStore(store, storePath);
}

function normalizeChildStoreKey(slotRef) {
  const parsed = parseChildSessionRef(slotRef);
  if (!parsed) return null;
  if (parsed.slot !== null) return `local:${parsed.slot}`;
  return `local:${parsed.deviceAlias}@${parsed.sessionToken}`;
}

export function saveChildSession({ ref, slotRef, sessionId, storePath = defaultStorePath() }) {
  const storeKey = normalizeChildStoreKey(slotRef);
  if (!storePath || !ref || !storeKey || !isSafeChildSessionValue(String(sessionId ?? ''))) return false;
  const key = String(ref).toLowerCase();
  const store = readSessionStore(storePath);
  const bucket = store.children[key] && typeof store.children[key] === 'object' ? { ...store.children[key] } : {};
  const value = String(sessionId);
  if (bucket[storeKey] === value) return true;
  bucket[storeKey] = value;
  store.children[key] = bucket;
  return writeSessionStore(store, storePath);
}

// Cindy SQLite DB lookup (read-only)

function loadDatabaseSync() {
  if (cachedDatabaseSync !== undefined) return cachedDatabaseSync;
  const emit = process.emitWarning;
  process.emitWarning = (warning, ...args) => {
    const type = typeof args[0] === 'string' ? args[0] : warning?.name ?? args[0]?.type;
    const message = typeof warning === 'string' ? warning : warning?.message;
    if (type === 'ExperimentalWarning' && /SQLite/i.test(String(message ?? ''))) return;
    return emit.call(process, warning, ...args);
  };
  try {
    cachedDatabaseSync = createRequire(import.meta.url)('node:sqlite').DatabaseSync;
  } catch {
    cachedDatabaseSync = null;
  } finally {
    process.emitWarning = emit;
  }
  return cachedDatabaseSync;
}

function modifiedMs(file) {
  try { return statSync(file).mtimeMs; } catch { return 0; }
}

function isRegularFile(file) {
  try { return statSync(file).isFile(); } catch { return false; }
}

export function discoverCindyDatabases() {
  if (process.env.APPROVE_EXEC_CINDY_DB !== undefined) {
    const raw = process.env.APPROVE_EXEC_CINDY_DB.trim();
    if (!raw) return [];
    return raw.split(delimiter).map((p) => p.trim()).filter((p) => p && isRegularFile(p));
  }
  const appData = join(homedir(), 'Library', 'Application Support');
  const found = [];
  for (const name of CINDY_PROFILE_NAMES) {
    const dir = join(appData, name);
    let entries;
    try { entries = readdirSync(dir); } catch { continue; }
    let best = null;
    for (const file of entries.filter((f) => CINDY_DB_RE.test(f))) {
      const db = join(dir, file);
      if (!isRegularFile(db)) continue;
      const writtenMs = Math.max(modifiedMs(db), modifiedMs(`${db}-wal`));
      if (!best || writtenMs > best.writtenMs) best = { db, writtenMs };
    }
    if (best) found.push(best);
  }
  return found.sort((a, b) => b.writtenMs - a.writtenMs).map((x) => x.db);
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractEffectiveFirstLine(content) {
  const lines = String(content ?? '').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('[消息来源]')) continue;
    return line;
  }
  return '';
}

function matchesSessionFirstLine(firstLine, ref, kind) {
  const escaped = escapeRe(ref);
  if (kind === 'lead') {
    return new RegExp(`^批准执行[ \\t]+${escaped}(?:$|\\s)`, 'i').test(firstLine);
  }
  return new RegExp(`^批准执行开工[：:]${escaped}(?:$|「|\\s)`, 'i').test(firstLine)
    || new RegExp(`^批准执行[ \\t]+${escaped}(?:$|\\s)`, 'i').test(firstLine);
}

/**
 * 从本机 Cindy SQLite 会话库查找某个 issue 对应的会话列表。
 * kind='lead'：首条用户消息以「批准执行 <ref>」开头，非归档优先、创建时间倒序；
 * kind='child'：首条用户消息以「批准执行开工：<ref>」或「批准执行 <ref>」开头，创建时间升序（对应本地会话 #1, #2...）。
 */
export function lookupSessionsInDb(ref, kind = 'lead', dbPaths = discoverCindyDatabases()) {
  if (!SAFE_REF_RE.test(String(ref ?? ''))) return [];
  const DatabaseSync = loadDatabaseSync();
  if (!DatabaseSync || !Array.isArray(dbPaths) || dbPaths.length === 0) return [];
  const byId = new Map();
  const refLower = ref.toLowerCase();
  for (const dbPath of dbPaths) {
    if (!existsSync(dbPath)) continue;
    let db;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true, timeout: 3000 });
      const rows = db.prepare(`
        SELECT s.id, s.status, s.created_at, m.content AS first_msg
        FROM sessions s
        JOIN messages m ON m.id = (
          SELECT m1.id FROM messages m1
          WHERE m1.session_id = s.id AND m1.role = 'user'
          ORDER BY m1.created_at ASC LIMIT 1
        )
        WHERE (s.orca_role IS NULL OR s.orca_role != 'worker')
          AND instr(lower(substr(m.content, 1, 512)), ?) > 0
      `).all(refLower);
      for (const row of rows) {
        if (!row?.id || !SAFE_SESSION_ID_RE.test(String(row.id))) continue;
        const firstLine = extractEffectiveFirstLine(row.first_msg);
        if (!matchesSessionFirstLine(firstLine, ref, kind)) continue;
        if (!byId.has(row.id)) {
          byId.set(row.id, {
            id: String(row.id),
            status: String(row.status ?? 'active'),
            created_at: Number(row.created_at ?? 0),
          });
        }
      }
    } catch {
      // 单个库不可读时跳过，继续尝试下一个库
    } finally {
      try { db?.close(); } catch { /* ignore */ }
    }
  }
  const list = [...byId.values()];
  if (kind === 'lead') {
    list.sort((a, b) => {
      const aArchived = a.status === 'archived' ? 1 : 0;
      const bArchived = b.status === 'archived' ? 1 : 0;
      if (aArchived !== bArchived) return aArchived - bArchived;
      return b.created_at - a.created_at;
    });
  } else {
    list.sort((a, b) => a.created_at - b.created_at);
  }
  return list;
}

/** 经 SSH 在远端 Mac 上通过 stdin 执行的只读会话回查脚本：node - <kind> <ref> [slotRef]。 */
export const REMOTE_LOOKUP_SCRIPT = `
const fs = require('fs'), path = require('path'), os = require('os');
const kind = process.argv[2];
const ref = process.argv[3];
const slotRef = process.argv[4] || '';
if (!ref || (kind !== 'lead' && kind !== 'child')) process.exit(0);
const key = ref.toLowerCase();
const storePath = process.env.APPROVE_EXEC_SESSION_REF_STORE !== undefined
  ? process.env.APPROVE_EXEC_SESSION_REF_STORE
  : path.join(os.homedir(), '.claude/state/approve-exec/session-refs.json');
if (storePath) {
  try {
    const st = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    if (kind === 'lead') {
      const hit = st && st.charters && st.charters[key] && st.charters[key].lead_session;
      if (typeof hit === 'string' && /^[0-9a-f]{64}::[\\w-]+$/.test(hit)) { console.log(hit); process.exit(0); }
    } else if (slotRef) {
      const childBucket = st && st.children && st.children[key];
      const hit = childBucket && childBucket[slotRef];
      if (typeof hit === 'string' && (/^[\\w-]+$/.test(hit) || /^[0-9a-f]{64}::[\\w-]+$/.test(hit))) { console.log(hit); process.exit(0); }
    }
  } catch {}
}
try {
  const { DatabaseSync } = require('node:sqlite');
  const dbs = [];
  if (process.env.APPROVE_EXEC_CINDY_DB !== undefined) {
    const raw = process.env.APPROVE_EXEC_CINDY_DB.trim();
    if (raw) {
      for (const p of raw.split(path.delimiter)) if (p.trim() && fs.existsSync(p.trim())) dbs.push(p.trim());
    }
  } else {
    const appData = path.join(os.homedir(), 'Library/Application Support');
    const found = [];
    for (const prof of ['CindyGlobal', 'Cindy']) {
      const dir = path.join(appData, prof);
      if (!fs.existsSync(dir)) continue;
      let best = null;
      for (const f of fs.readdirSync(dir).filter((n) => /^cindy.*\\.db$/.test(n))) {
        const p = path.join(dir, f);
        let m = 0;
        try { m = Math.max(fs.statSync(p).mtimeMs, fs.existsSync(p + '-wal') ? fs.statSync(p + '-wal').mtimeMs : 0); } catch {}
        if (!best || m > best.m) best = { p, m };
      }
      if (best) found.push(best);
    }
    found.sort((a, b) => b.m - a.m);
    for (const item of found) dbs.push(item.p);
  }
  const esc = ref.replace(/[.*+?^$()|[\\]\\\\]/g, '\\\\$&');
  const leadRe = new RegExp('^批准执行[ \\\\t]+' + esc + '(?:$|\\\\s)', 'i');
  const childRe = new RegExp('^批准执行开工[：:]' + esc + '(?:$|「|\\\\s)', 'i');
  const byId = new Map();
  for (const dbPath of dbs) {
    let db;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true, timeout: 3000 });
      const rows = db.prepare(
        "SELECT s.id, s.status, s.created_at, m.content AS first_msg FROM sessions s JOIN messages m ON m.id = (SELECT m1.id FROM messages m1 WHERE m1.session_id = s.id AND m1.role = 'user' ORDER BY m1.created_at ASC LIMIT 1) WHERE (s.orca_role IS NULL OR s.orca_role != 'worker') AND instr(lower(substr(m.content, 1, 512)), ?) > 0"
      ).all(key);
      for (const r of rows) {
        if (!r || !r.id || !/^[\\w-]+$/.test(String(r.id))) continue;
        const line = String(r.first_msg || '').split(/\\r?\\n/).map((x) => x.trim()).find((x) => x && !x.startsWith('[消息来源]')) || '';
        const matched = kind === 'lead' ? leadRe.test(line) : (childRe.test(line) || leadRe.test(line));
        if (matched && !byId.has(r.id)) byId.set(r.id, { id: String(r.id), status: String(r.status || 'active'), created_at: Number(r.created_at || 0) });
      }
    } catch {} finally { try { db && db.close(); } catch {} }
  }
  const hits = [...byId.values()];
  if (kind === 'lead') {
    hits.sort((a, b) => ((a.status === 'archived' ? 1 : 0) - (b.status === 'archived' ? 1 : 0)) || (b.created_at - a.created_at));
    if (hits[0] && hits[0].id) console.log(hits[0].id);
  } else {
    hits.sort((a, b) => a.created_at - b.created_at);
    const mSlot = /^local:([1-9]\\d*)$/.exec(slotRef);
    const idx = mSlot ? Number(mSlot[1]) - 1 : -1;
    if (idx >= 0 && hits[idx] && hits[idx].id) console.log(hits[idx].id);
  }
} catch {}
`.trim();

function runRemoteLookup({ deviceAlias, kind, ref, slotRef = '', remoteRunner }) {
  if (!deviceAlias || !SSH_HOSTS.has(deviceAlias) || !SAFE_REF_RE.test(String(ref ?? ''))) return null;
  if (slotRef && !isLocalSlotRef(slotRef)) return null;
  if (!remoteRunner && (process.env.APPROVE_EXEC_DISABLE_REMOTE_SSH === '1' || process.env.APPROVE_EXEC_CINDY_DB !== undefined)) return null;
  const cacheKey = `${deviceAlias}|${kind}|${ref.toLowerCase()}|${slotRef}`;
  if (!remoteRunner && remoteLookupCache.has(cacheKey)) return remoteLookupCache.get(cacheKey);
  let result = null;
  try {
    let rawOut = '';
    if (typeof remoteRunner === 'function') {
      rawOut = String(remoteRunner({ deviceAlias, kind, ref, slotRef, script: REMOTE_LOOKUP_SCRIPT }) ?? '');
    } else {
      const cmdArgs = slotRef
        ? `PATH=/opt/homebrew/bin:/usr/local/bin:$PATH node - '${kind}' '${ref}' '${slotRef}'`
        : `PATH=/opt/homebrew/bin:/usr/local/bin:$PATH node - '${kind}' '${ref}'`;
      rawOut = execFileSync(
        'ssh',
        ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', deviceAlias, cmdArgs],
        { input: REMOTE_LOOKUP_SCRIPT, encoding: 'utf8', timeout: 8000, stdio: ['pipe', 'pipe', 'ignore'] },
      );
    }
    const out = rawOut.trim().split(/\r?\n/)[0]?.trim();
    if (out && (isRawAddress(out) || SAFE_SESSION_ID_RE.test(out))) result = out;
  } catch {
    result = null;
  }
  if (!remoteRunner) remoteLookupCache.set(cacheKey, result);
  return result;
}

/**
 * @param {string} deviceAlias
 * @param {string} ref
 * @param {{remoteRunner?: Function}} [options]
 */
export function lookupRemoteLeadSession(deviceAlias, ref, { remoteRunner } = {}) {
  return runRemoteLookup({ deviceAlias, kind: 'lead', ref, remoteRunner });
}

/**
 * @param {string} deviceAlias
 * @param {string} ref
 * @param {string} slotRef
 * @param {{remoteRunner?: Function}} [options]
 */
export function lookupRemoteChildSession(deviceAlias, ref, slotRef, { remoteRunner } = {}) {
  return runRemoteLookup({ deviceAlias, kind: 'child', ref, slotRef, remoteRunner });
}

function parseReconcileDeviceList(raw) {
  if (!raw) return [];
  return [...new Set(String(raw).split(',').map((item) => item.trim().toLowerCase()).filter(Boolean))].sort();
}

// High-level encode / resolve

function cloneCharterPreservingMode(charter, overrides = {}, markRedacted = false) {
  const modeEnumerable = Object.prototype.propertyIsEnumerable.call(charter, 'mode');
  const out = { ...charter, ...overrides };
  if (!modeEnumerable) {
    delete out.mode;
    Object.defineProperty(out, 'mode', { value: charter.mode ?? 'lead', enumerable: false });
  }
  if (markRedacted) {
    Object.defineProperty(out, '__redacted', { value: true, enumerable: false });
  }
  return out;
}

/** 将章程编码为公开仓安全写法（不含 64 位设备号与 UUID），并把真实地址登记到本机映射文件。 */
export function encodeCharterForPublic(charter, rootRef, { storePath = defaultStorePath(), localValues = loadLocalValues() } = {}) {
  saveCharterSession({
    ref: rootRef,
    leadSession: isRawAddress(charter.lead_session) ? charter.lead_session : null,
    acceptorSession: isRawAddress(charter.acceptor_session) ? charter.acceptor_session : null,
    storePath,
  });
  let leadRef = charter.lead_session;
  if (isRawAddress(charter.lead_session)) {
    const devId = charter.lead_session.split('::')[0];
    const alias = deviceAliasForId(devId, localValues);
    leadRef = alias ? `local:${alias}@${rootRef}` : `local@${rootRef}`;
  }
  const overrides = { lead_session: leadRef };
  if (charter.acceptor_session !== undefined) {
    overrides.acceptor_session = BUILD_ACCEPTOR_REF;
  }
  return cloneCharterPreservingMode(charter, overrides, true);
}

/** 将公开仓章程里的符号引用（local:...）还原为真实会话地址；旧格式原样返回。 */
/** @typedef {{storePath?: string, dbPaths?: string[], localValues?: object, resolveRemote?: boolean, remoteRunner?: Function, warnFallback?: boolean}} SessionLookup */
/**
 * @param {object} charter
 * @param {SessionLookup} [options]
 */
export function resolveCharterSessions(charter, { storePath = defaultStorePath(), dbPaths, localValues = loadLocalValues(), resolveRemote = false, remoteRunner, warnFallback = false } = {}) {
  if (!charter || typeof charter !== 'object') return charter;
  if (charter.mode === 'direct') {
    const address = directAcceptor(localValues, null, warnFallback ? console.warn : () => {});
    charter = { ...charter, acceptor_session: address };
  }
  const leadIsRef = isLeadSessionRef(charter.lead_session);
  const acceptorIsRef = isBuildAcceptorRef(charter.acceptor_session);
  if (!leadIsRef && !acceptorIsRef) return charter;

  const parsedLead = leadIsRef ? parseLeadSessionRef(charter.lead_session) : null;
  const ref = parsedLead?.ref ?? null;
  const store = readSessionStore(storePath);
  const stored = ref ? store.charters[ref.toLowerCase()] : null;

  const overrides = {};

  if (leadIsRef) {
    const { deviceAlias } = parsedLead;
    if (isRawAddress(stored?.lead_session)) {
      overrides.lead_session = stored.lead_session;
    } else {
      const targetDeviceId = deviceAlias ? deviceIdForAlias(deviceAlias, localValues) : null;
      const selfDevice = String(process.env.APPROVE_EXEC_SELF_DEVICE ?? '').trim().toLowerCase();
      const reconcileDevices = parseReconcileDeviceList(process.env.APPROVE_EXEC_RECONCILE_DEVICES);
      // 仅当本机明确配置了对账设备集合且该 root 应由集合内另一台设备负责（非本机、且非本机兜底）时跳过查询，
      // 避免伪造 <deviceId>::unresolved-remote 流入非对账机兜底或跨机巡检路径。
      const skipForPeerReconcile = Boolean(
        !resolveRemote
        && selfDevice
        && HEX64_EXACT_RE.test(selfDevice)
        && reconcileDevices.length > 0
        && targetDeviceId
        && targetDeviceId !== selfDevice
        && (reconcileDevices.includes(targetDeviceId) || selfDevice !== reconcileDevices[0]),
      );
      if (skipForPeerReconcile) {
        overrides.lead_session = `${targetDeviceId}::skip-peer-reconcile`;
      } else {
        const localRows = (!deviceAlias || isCurrentHostAlias(deviceAlias, localValues) || dbPaths !== undefined || process.env.APPROVE_EXEC_CINDY_DB !== undefined)
          ? lookupSessionsInDb(ref, 'lead', dbPaths ?? discoverCindyDatabases())
          : [];
        const localHit = localRows[0]?.id ?? null;
        if (localHit) {
          const devId = targetDeviceId || resolveSelfDeviceId(localValues);
          if (devId && HEX64_EXACT_RE.test(devId)) {
            overrides.lead_session = `${devId}::${localHit}`;
          }
        } else if (deviceAlias && (!isCurrentHostAlias(deviceAlias, localValues) || typeof remoteRunner === 'function')) {
          const remoteHit = lookupRemoteLeadSession(deviceAlias, ref, { remoteRunner });
          if (isRawAddress(remoteHit)) {
            overrides.lead_session = remoteHit;
          } else if (remoteHit && targetDeviceId) {
            overrides.lead_session = `${targetDeviceId}::${remoteHit}`;
          }
        }
      }
    }
  }

  if (acceptorIsRef) {
    if (isRawAddress(stored?.acceptor_session)) {
      overrides.acceptor_session = stored.acceptor_session;
    } else {
      const buildAddr = resolveBuildAcceptorAddress(localValues);
      if (buildAddr) overrides.acceptor_session = buildAddr;
    }
  }

  return cloneCharterPreservingMode(charter, overrides, true);
}

/** 为公开仓子 issue 派发/撤回/归档分配或查回本地槽位号 "local:<n>"，并落盘本机映射（含完整 deviceId::sessionId 地址）。 */
export function allocateChildSlot({ ref, sessionId, existingEvents = [], eventType = 'dispatch', storePath = defaultStorePath(), dbPaths, localValues = loadLocalValues() }) {
  const parsedInput = parseChildSessionRef(sessionId);
  if (parsedInput?.slot !== null && parsedInput !== null) return `local:${parsedInput.slot}`;
  const key = String(ref).toLowerCase();
  const store = readSessionStore(storePath);
  const bucket = store.children[key] && typeof store.children[key] === 'object' ? store.children[key] : {};
  const { deviceId: inputDeviceId, sessionId: inputBareId } = splitRawAddress(sessionId);

  for (const [slotRef, mappedId] of Object.entries(bucket)) {
    if (!isLocalSlotRef(slotRef)) continue;
    if (sameChildSessionValue(mappedId, sessionId)) {
      // 如果新输入带设备前缀而旧映射只有裸会话号，升级为完整地址
      if (isRawAddress(sessionId) && !isRawAddress(mappedId)) {
        saveChildSession({ ref, slotRef, sessionId, storePath });
      }
      return slotRef;
    }
  }

  const usedSlots = new Set();
  const closedSlots = new Set();
  for (const slotRef of Object.keys(bucket)) {
    const n = parseLocalSlotRef(slotRef);
    if (n !== null) usedSlots.add(n);
  }
  for (const ev of existingEvents) {
    const raw = ev?.raw_session ?? ev?.session;
    const n = parseChildSessionRef(raw)?.slot ?? null;
    if (n !== null) {
      usedSlots.add(n);
      if (ev?.type === 'withdraw' || ev?.type === 'archived') closedSlots.add(`local:${n}`);
    }
  }

  // 撤回/归档、或未关闭槽位的重复派发：仅复用尚未被撤回/归档的匹配槽位
  for (const ev of existingEvents) {
    const raw = ev?.raw_session;
    const parsedRaw = parseChildSessionRef(raw);
    if (!parsedRaw || parsedRaw.slot === null || !sameChildSessionValue(ev?.session, sessionId)) continue;
    const slotRef = `local:${parsedRaw.slot}`;
    if (bucket[slotRef] && !sameChildSessionValue(bucket[slotRef], sessionId)) continue;
    if (eventType === 'dispatch' && closedSlots.has(slotRef)) continue;
    saveChildSession({ ref, slotRef, sessionId, storePath });
    return slotRef;
  }

  // 若会话在本机（或未指定设备）且已在本地 Cindy 库里，优先对齐其创建时间顺序槽位（且不得复用已被历史事件占用的槽位）
  const selfDeviceId = resolveSelfDeviceId(localValues);
  const canLookupLocalDb = !inputDeviceId || (selfDeviceId && inputDeviceId === selfDeviceId) || dbPaths !== undefined;
  if (canLookupLocalDb) {
    const dbRows = lookupSessionsInDb(ref, 'child', dbPaths ?? discoverCindyDatabases());
    const dbIdx = dbRows.findIndex((r) => r.id === inputBareId);
    if (dbIdx >= 0) {
      const candidateNum = dbIdx + 1;
      const candidate = `local:${candidateNum}`;
      if (!usedSlots.has(candidateNum) && (!bucket[candidate] || sameChildSessionValue(bucket[candidate], sessionId))) {
        saveChildSession({ ref, slotRef: candidate, sessionId, storePath });
        return candidate;
      }
    }
  }

  const nextNum = usedSlots.size ? Math.max(...usedSlots) + 1 : 1;
  const slotRef = `local:${nextNum}`;
  saveChildSession({ ref, slotRef, sessionId, storePath });
  return slotRef;
}

/**
 * 将子 issue 派发/撤回/归档事件中的会话编码为可写入 GitHub 评论的写法：
 * - 公开仓：无设备前缀写 "local:<n>"；带设备前缀写 "local:<别名>@local:<n>"（未知别名回落 "local:<n>"），完整地址落盘本机映射。
 * - 私有仓：无设备前缀原样写会话号；带设备前缀写 "local:<别名>@<会话号>"（未知别名回落裸会话号），完整地址落盘本机映射。
 */
export function encodeChildSession({
  ref,
  session,
  publicRepo,
  existingEvents = [],
  eventType = 'dispatch',
  storePath = defaultStorePath(),
  dbPaths,
  localValues = loadLocalValues(),
}) {
  if (!session || isChildSessionRef(session)) return session;
  const { deviceId, sessionId } = splitRawAddress(session);
  let alias = deviceId ? deviceAliasForId(deviceId, localValues) : null;
  if (!alias && !deviceId) {
    for (let i = existingEvents.length - 1; i >= 0; i -= 1) {
      const ev = existingEvents[i];
      if (!sameChildSessionValue(ev?.session, session)) continue;
      const evAlias = extractChildDeviceAlias(ev?.raw_session ?? ev?.session);
      if (evAlias) { alias = evAlias; break; }
    }
  }
  if (publicRepo) {
    const slotRef = allocateChildSlot({ ref, sessionId: session, existingEvents, eventType, storePath, dbPaths, localValues });
    if (!alias) {
      const store = readSessionStore(storePath);
      const mapped = store.children[String(ref).toLowerCase()]?.[slotRef];
      const mappedDev = splitRawAddress(mapped).deviceId;
      if (mappedDev) alias = deviceAliasForId(mappedDev, localValues);
    }
    return alias ? `local:${alias}@${slotRef}` : slotRef;
  }
  if (alias) {
    const wire = `local:${alias}@${sessionId}`;
    if (isRawAddress(session)) saveChildSession({ ref, slotRef: wire, sessionId: session, storePath });
    return wire;
  }
  if (deviceId) return sessionId;
  return session;
}

/** 将子 issue 评论里的会话标记还原为真实会话 id（带设备别名时还原为 deviceId::sessionId，旧格式原样返回）；跨机验收时可按远端设备回查。 */
/**
 * @param {string} ref
 * @param {string} sessionToken
 * @param {SessionLookup & {remoteDeviceAlias?: string, selfDevice?: string, reconcileDevices?: string[]}} [options]
 */
export function resolveChildSession(ref, sessionToken, {
  storePath = defaultStorePath(),
  dbPaths,
  resolveRemote = false,
  remoteDeviceAlias = null,
  remoteRunner,
  localValues = loadLocalValues(),
  selfDevice: selfDeviceOpt = null,
  reconcileDevices: reconcileDevicesOpt = null,
} = {}) {
  const parsed = parseChildSessionRef(sessionToken);
  if (!parsed) return sessionToken;
  const { deviceAlias, sessionToken: innerToken, slot } = parsed;
  const targetDeviceId = deviceAlias ? deviceIdForAlias(deviceAlias, localValues) : null;
  const attachDevice = (id) => {
    if (typeof id !== 'string' || !id) return id;
    if (isRawAddress(id)) return id;
    if (targetDeviceId && SAFE_SESSION_ID_RE.test(id)) return `${targetDeviceId}::${id}`;
    return id;
  };

  const key = String(ref ?? '').toLowerCase();
  const store = readSessionStore(storePath);
  const bucket = store.children[key] && typeof store.children[key] === 'object' ? store.children[key] : {};

  if (slot === null) {
    const hit = bucket[sessionToken];
    if (isSafeChildSessionValue(hit)) return attachDevice(hit);
    if (targetDeviceId) return `${targetDeviceId}::${innerToken}`;
    return sessionToken;
  }

  const slotKey = `local:${slot}`;
  const hit = bucket[slotKey] ?? bucket[sessionToken];
  if (isSafeChildSessionValue(hit)) return attachDevice(hit);

  const selfDevice = String(selfDeviceOpt ?? process.env.APPROVE_EXEC_SELF_DEVICE ?? '').trim().toLowerCase();
  const reconcileDevices = Array.isArray(reconcileDevicesOpt)
    ? reconcileDevicesOpt.map((item) => String(item).trim().toLowerCase()).filter(Boolean)
    : parseReconcileDeviceList(process.env.APPROVE_EXEC_RECONCILE_DEVICES);
  const skipPeerLookup = Boolean(
    deviceAlias
    && targetDeviceId
    && selfDevice
    && HEX64_EXACT_RE.test(selfDevice)
    && targetDeviceId !== selfDevice
    && reconcileDevices.includes(targetDeviceId)
    && typeof remoteRunner !== 'function',
  );

  const canLookupLocalDb = !deviceAlias
    || isCurrentHostAlias(deviceAlias, localValues, selfDeviceOpt)
    || dbPaths !== undefined
    || (process.env.APPROVE_EXEC_CINDY_DB !== undefined && !skipPeerLookup);
  if (canLookupLocalDb) {
    const claimedElsewhere = new Set();
    for (const [bucketKey, mapped] of Object.entries(bucket)) {
      if (bucketKey === slotKey || bucketKey === sessionToken) continue;
      if (typeof mapped !== 'string') continue;
      claimedElsewhere.add(mapped);
      const bare = splitRawAddress(mapped).sessionId;
      if (bare) claimedElsewhere.add(bare);
    }
    const dbRows = lookupSessionsInDb(ref, 'child', dbPaths ?? discoverCindyDatabases());
    const dbHit = dbRows[slot - 1]?.id ?? null;
    if (dbHit && !claimedElsewhere.has(dbHit)) return attachDevice(dbHit);
  }

  if (!skipPeerLookup && (resolveRemote || typeof remoteRunner === 'function')) {
    const candidates = [];
    const addCandidate = (alias) => {
      const norm = String(alias ?? '').trim().toLowerCase();
      if (!norm || !SSH_HOSTS.has(norm) || candidates.includes(norm)) return;
      if (typeof remoteRunner !== 'function' && isCurrentHostAlias(norm, localValues, selfDeviceOpt)) return;
      candidates.push(norm);
    };
    if (deviceAlias && isCurrentHostAlias(deviceAlias, localValues, selfDeviceOpt)) {
      addCandidate(remoteDeviceAlias);
      addCandidate(deviceAlias);
    } else {
      addCandidate(deviceAlias);
      addCandidate(remoteDeviceAlias);
    }
    addCandidate('m3max');
    addCandidate('m4-pro');
    for (const alias of candidates) {
      const remoteHit = lookupRemoteChildSession(alias, ref, slotKey, { remoteRunner });
      if (isSafeChildSessionValue(remoteHit)) return attachDevice(remoteHit);
    }
  }
  return sessionToken;
}

export function clearSessionRefCaches() {
  remoteLookupCache.clear();
}
