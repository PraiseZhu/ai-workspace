// missed-demand-hook.mjs — 「漏交需求巡检与群会话清理」定时任务的零 token 前置检查（Cindy preRunHook）。
//
// 只读本机 Cindy SQLite（只读打开，不写库）和本脚本自己的增量游标，判断这一轮要不要唤醒模型：
//   A. 近期有 BUILD 的非 canonical 会话活动（群话题、Slack/飞书线程、私聊线程等；routine 自动化会话不算）；
//   B. 有闲置超过 6 小时、仍未归档、不在运行中的 BUILD 群会话；
//   C. 有飞书或微信渠道会话还没切到目标模型（默认 gemini-4-neon，含「待下一轮生效」的切换）。
// 三项都为空 → 输出 CINDY_PRECHECK_OK 并 exit 2（跳过模型，0 token）；
// 任一项命中 → 输出脱敏结构化摘要（只有计数、角色、渠道、闲置时长和会话哈希，不含会话 ID、标题、消息）+ CINDY_PRECHECK_OK 并 exit 0；
// 库缺失或打不开、表结构不对、配置缺失、游标损坏 → 输出 fallback 摘要并 exit 0（回退放行，由模型按原提示词全量巡检），
// 不输出 CINDY_PRECHECK_OK，绝不 exit 2。
//
// 用法：
//   node skills/build-accept/scripts/missed-demand-hook.mjs [--db <cindy-*.db>] [--state <游标文件>]
//     [--build-session <BUILD 主会话 ID>] [--bot-id <BUILD 伙伴 ID>] [--now <ISO 或毫秒>]
//     [--lookback-minutes 130] [--group-idle-hours 6] [--target-model gemini-4-neon] [--channels feishu,wechat]
//     [--channel-renotify-hours 24]
// 环境变量：CINDY_DB_PATH、BUILD_ACCEPT_STATE_DIR、MISSED_DEMAND_HOOK_STATE、BUILD_ACCEPT_TARGET_SESSION_ID、
//   BUILD_ACCEPT_BOT_ID、MISSED_DEMAND_TARGET_MODEL、AI_WORKSPACE_LOCAL_VALUES（默认读 session_ids.build）。

import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const PRECHECK_MARKER = 'CINDY_PRECHECK_OK';
export const STATE_FILE_NAME = 'missed-demand-hook.json';
export const DEFAULTS = Object.freeze({
  lookbackMinutes: 130,
  groupIdleHours: 6,
  targetModel: 'gemini-4-neon',
  channels: ['feishu', 'wechat'],
  channelRenotifyHours: 24,
});
const DB_NAME_RE = /^cindy-[^.]+\.db$/;
const REQUIRED_COLUMNS = {
  sessions: ['id', 'status', 'model', 'pending_model_choice', 'last_activity_at', 'updated_at', 'archived_at',
    'active_turn_started_at', 'last_turn_ended_at'],
  bot_session_links: ['bot_id', 'session_id', 'role', 'route_key', 'archived_at'],
};

export class HookFallback extends Error {
  constructor(reason, detail = '') {
    super(detail ? `${reason}: ${detail}` : reason);
    this.reason = reason;
    this.detail = String(detail || '').slice(0, 200);
  }
}

export function sessionRef(id) {
  return createHash('sha256').update(String(id)).digest('hex').slice(0, 12);
}

function loadLocalValues(env) {
  const p = env.AI_WORKSPACE_LOCAL_VALUES || join(homedir(), '.config', 'ai-workspace', 'local-values.json');
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8'));
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {}
  return {};
}

function defaultAppData(env) {
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support');
  if (process.platform === 'win32') return env.APPDATA || join(homedir(), 'AppData', 'Roaming');
  return env.XDG_CONFIG_HOME || join(homedir(), '.config');
}

/**
 * 找本机 Cindy 主库：先看 CindyGlobal，没有再看 Cindy（旧版目录常留着不再写入的旧库，不和新目录混算）；
 * 取第一个有 cindy-<账号>.db 的目录，目录里必须恰好 1 个；一个都没有或同目录多于 1 个都回退放行。
 */
export function discoverDatabase({ env = process.env, appDataDir } = {}) {
  if (env.CINDY_DB_PATH) return env.CINDY_DB_PATH;
  const appData = appDataDir || defaultAppData(env);
  for (const dir of ['CindyGlobal', 'Cindy']) {
    let names = [];
    try { names = readdirSync(join(appData, dir)); } catch { continue; }
    const found = names.filter((name) => DB_NAME_RE.test(name)).map((name) => join(appData, dir, name));
    if (found.length === 1) return found[0];
    if (found.length > 1) throw new HookFallback('db_ambiguous', `${dir} 下有 ${found.length} 个 Cindy 会话库，请用 --db 指定`);
  }
  throw new HookFallback('db_missing', '本机没有找到 Cindy 会话库');
}

function auxSize(file, suffix) {
  try {
    const st = lstatSync(`${file}${suffix}`);
    return st.isFile() ? st.size : -1;
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

/** 只读打开：没有非空 -wal 时用 immutable=1（不生成 -wal/-shm）；活跃 WAL 库普通只读打开；残留 -journal 或缺 -shm 回退放行。 */
export function openReadOnly(file) {
  let st;
  try { st = lstatSync(file); } catch (error) {
    throw new HookFallback(error?.code === 'ENOENT' ? 'db_missing' : 'db_unreadable', error?.code || error?.message);
  }
  if (!st.isFile()) throw new HookFallback('db_unreadable', '会话库不是普通文件');
  const journal = auxSize(file, '-journal');
  if (journal) throw new HookFallback('db_unreadable', '会话库有未恢复的 -journal');
  const wal = auxSize(file, '-wal');
  const immutable = !wal;
  if (!immutable && auxSize(file, '-shm') == null) throw new HookFallback('db_unreadable', '活跃 WAL 库缺少 -shm');
  let DatabaseSync;
  const emit = process.emitWarning;
  process.emitWarning = (warning, ...args) => {
    const msg = typeof warning === 'string' ? warning : warning?.message;
    if (/SQLite/i.test(String(msg ?? ''))) return;
    return emit.call(process, warning, ...args);
  };
  try {
    DatabaseSync = createRequire(import.meta.url)('node:sqlite').DatabaseSync;
  } catch (error) {
    throw new HookFallback('sqlite_unavailable', error?.message);
  } finally {
    process.emitWarning = emit;
  }
  const location = immutable ? `${pathToFileURL(file).href}?mode=ro&immutable=1` : file;
  try {
    const db = new DatabaseSync(location, { readOnly: true, timeout: 3000 });
    db.prepare('SELECT count(*) AS n FROM sqlite_master').get();
    return db;
  } catch (error) {
    throw new HookFallback('db_unreadable', error?.message);
  }
}

export function assertSchema(db) {
  for (const [table, cols] of Object.entries(REQUIRED_COLUMNS)) {
    let have;
    try {
      have = new Set(db.prepare(`PRAGMA table_info("${table}")`).all().map((r) => r.name));
    } catch (error) {
      throw new HookFallback('schema_unreadable', `${table}: ${error?.message}`);
    }
    if (have.size === 0) throw new HookFallback('schema_missing', `缺少表 ${table}`);
    const missing = cols.filter((c) => !have.has(c));
    if (missing.length) throw new HookFallback('schema_missing', `${table} 缺少列 ${missing.join(',')}`);
  }
}

/** 由 BUILD 主会话（canonical）反查 BUILD 伙伴 ID；显式给了 botId 时直接用。 */
export function resolveBotId(db, { botId, buildSessionId }) {
  if (botId) return botId;
  if (!buildSessionId) throw new HookFallback('config_missing', '没有 BUILD 主会话 ID（local-values.json 的 session_ids.build 或 --build-session）');
  const row = db.prepare("SELECT bot_id FROM bot_session_links WHERE session_id = ? AND role = 'canonical' LIMIT 1").get(buildSessionId);
  if (!row?.bot_id) throw new HookFallback('build_session_not_local', '本机库里没有这个 BUILD 主会话的 canonical 关联');
  return row.bot_id;
}

export function channelOf(routeKey, role) {
  const key = String(routeKey || '');
  const im = /^im:([a-z0-9_-]+):/i.exec(key);
  if (im) return im[1].toLowerCase();
  if (key.startsWith('group:')) return 'cindy-group';
  if (key.startsWith('dm-thread:')) return 'dm-thread';
  return role || 'unknown';
}

function activityOf(row) {
  const v = Number(row.last_activity_at ?? row.updated_at ?? 0);
  return Number.isFinite(v) ? v : 0;
}

function isRunning(row) {
  const started = Number(row.active_turn_started_at || 0);
  if (!started) return false;
  const ended = Number(row.last_turn_ended_at || 0);
  return !ended || ended < started;
}

export function readState(file) {
  let text;
  try { text = readFileSync(file, 'utf8'); } catch (error) {
    if (error?.code === 'ENOENT') return { schemaVersion: 1, threadWatermarkMs: 0, channelNotified: {} };
    throw new HookFallback('state_unreadable', error?.code || error?.message);
  }
  let data;
  try { data = JSON.parse(text); } catch (error) {
    throw new HookFallback('state_corrupt', `游标不是合法 JSON（${file}）`);
  }
  const wm = data?.threadWatermarkMs;
  const cn = data?.channelNotified;
  if (!data || typeof data !== 'object' || data.schemaVersion !== 1 || !Number.isFinite(wm) || wm < 0
    || !cn || typeof cn !== 'object' || Array.isArray(cn) || Object.values(cn).some((v) => !Number.isFinite(v))) {
    throw new HookFallback('state_corrupt', `游标结构无效（${file}）`);
  }
  return { schemaVersion: 1, threadWatermarkMs: wm, channelNotified: { ...cn } };
}

export function writeStateAtomic(file, state) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = join(dirname(file), `.${STATE_FILE_NAME}.tmp-${process.pid}`);
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(tmp, file);
}

/** 纯判定：给定库连接、配置与游标，算出三项命中和下一份游标（不写任何东西）。 */
export function evaluate(db, { botId, buildSessionId, nowMs, state, lookbackMinutes, groupIdleHours, targetModel, channels, channelRenotifyHours }) {
  const rows = db.prepare(`
    SELECT s.id, s.status, s.model, s.pending_model_choice, s.last_activity_at, s.updated_at, s.archived_at,
           s.active_turn_started_at, s.last_turn_ended_at, l.role, l.route_key
      FROM bot_session_links l JOIN sessions s ON s.id = l.session_id
     WHERE l.bot_id = ? AND l.archived_at IS NULL AND s.status != 'deleted'`).all(botId);
  const lookbackStart = nowMs - lookbackMinutes * 60_000;
  const windowStart = Math.max(lookbackStart, state.threadWatermarkMs || 0);
  const idleCutoff = nowMs - groupIdleHours * 3_600_000;
  const renotifyMs = channelRenotifyHours * 3_600_000;
  const channelSet = new Set(channels);

  const threads = [];
  const idleGroups = [];
  const channelModel = [];
  for (const row of rows) {
    if (row.id === buildSessionId || row.role === 'canonical' || row.role === 'routine') continue;
    const act = activityOf(row);
    const base = { ref: sessionRef(row.id), role: row.role, channel: channelOf(row.route_key, row.role) };
    if (act > windowStart && act <= nowMs + 60_000) {
      threads.push({ ...base, minutesAgo: Math.max(0, Math.round((nowMs - act) / 60_000)), activityMs: act });
    }
    const active = row.status === 'active' && row.archived_at == null;
    if (active && row.role === 'group' && act > 0 && act < idleCutoff && !isRunning(row)) {
      idleGroups.push({ ...base, idleHours: Math.floor((nowMs - act) / 3_600_000) });
    }
    if (active && row.role === 'channel' && channelSet.has(base.channel)) {
      const effective = String(row.model || '');
      const pending = String(row.pending_model_choice || '');
      if (effective !== targetModel && !pending.includes(targetModel)) {
        const last = state.channelNotified[base.ref];
        if (!(Number.isFinite(last) && nowMs - last < renotifyMs)) channelModel.push({ ...base, model: effective || 'unknown' });
      }
    }
  }

  const nextState = {
    schemaVersion: 1,
    threadWatermarkMs: Math.max(state.threadWatermarkMs || 0, ...threads.map((t) => t.activityMs)),
    channelNotified: Object.fromEntries(
      Object.entries(state.channelNotified).filter(([, ts]) => nowMs - ts < renotifyMs),
    ),
  };
  for (const c of channelModel) nextState.channelNotified[c.ref] = nowMs;
  nextState.updatedAt = new Date(nowMs).toISOString();

  const reasons = [];
  if (threads.length) reasons.push('recent_thread_activity');
  if (idleGroups.length) reasons.push('idle_group_sessions');
  if (channelModel.length) reasons.push('channel_model_not_switched');
  return {
    wake: reasons.length > 0,
    reasons,
    threads: threads.map(({ activityMs, ...rest }) => rest),
    idleGroups,
    channelModel,
    nextState,
  };
}

function numberOpt(value, name) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} 必须是正数：${value}`);
  return n;
}

export function parseNow(value) {
  if (value == null || value === '') return Date.now();
  const n = /^\d+$/.test(String(value)) ? Number(value) : Date.parse(String(value));
  if (!Number.isFinite(n)) throw new Error(`--now 不是合法时间：${value}`);
  return n;
}

export function parseArgs(argv, env = process.env) {
  const opts = {
    db: null,
    state: env.MISSED_DEMAND_HOOK_STATE || join(env.BUILD_ACCEPT_STATE_DIR || join(homedir(), '.claude', 'state', 'build-accept'), STATE_FILE_NAME),
    buildSessionId: env.BUILD_ACCEPT_TARGET_SESSION_ID || null,
    botId: env.BUILD_ACCEPT_BOT_ID || null,
    now: null,
    lookbackMinutes: DEFAULTS.lookbackMinutes,
    groupIdleHours: DEFAULTS.groupIdleHours,
    targetModel: env.MISSED_DEMAND_TARGET_MODEL || DEFAULTS.targetModel,
    channels: [...DEFAULTS.channels],
    channelRenotifyHours: DEFAULTS.channelRenotifyHours,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) throw new Error(`参数 ${arg} 缺少取值`);
      return argv[++i];
    };
    if (arg === '--db') opts.db = next();
    else if (arg === '--state') opts.state = next();
    else if (arg === '--build-session') opts.buildSessionId = next();
    else if (arg === '--bot-id') opts.botId = next();
    else if (arg === '--now') opts.now = next();
    else if (arg === '--lookback-minutes') opts.lookbackMinutes = numberOpt(next(), arg);
    else if (arg === '--group-idle-hours') opts.groupIdleHours = numberOpt(next(), arg);
    else if (arg === '--target-model') opts.targetModel = next();
    else if (arg === '--channels') opts.channels = next().split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    else if (arg === '--channel-renotify-hours') opts.channelRenotifyHours = numberOpt(next(), arg);
    else throw new Error(`未知参数：${arg}`);
  }
  return opts;
}

function fallbackResult(error, nowMs) {
  return {
    exitCode: 0,
    marker: false,
    summary: { wake: true, fallback: true, reason: error.reason, detail: error.detail, at: new Date(nowMs).toISOString() },
    stderr: `missed-demand-hook 回退放行（${error.reason}）：${error.detail || error.message}`,
  };
}

/** 主流程：返回 { exitCode, marker, summary, stderr }；只会是 exit 0 或 exit 2（参数错误时抛出，由 CLI 以 exit 1 阻止本轮）。 */
export function runHook(opts, { env = process.env } = {}) {
  const nowMs = parseNow(opts.now);
  let db;
  try {
    const state = readState(opts.state);
    const file = opts.db || discoverDatabase({ env });
    db = openReadOnly(file);
    assertSchema(db);
    const buildSessionId = opts.buildSessionId || String(loadLocalValues(env).session_ids?.build ?? '').trim() || null;
    const botId = resolveBotId(db, { botId: opts.botId, buildSessionId });
    const result = evaluate(db, { ...opts, botId, buildSessionId, nowMs, state });
    const summary = {
      wake: result.wake,
      at: new Date(nowMs).toISOString(),
      reasons: result.reasons,
      counts: { threads: result.threads.length, idleGroups: result.idleGroups.length, channelModel: result.channelModel.length },
      threads: result.threads,
      idleGroups: result.idleGroups,
      channelModel: result.channelModel,
    };
    if (!result.wake) return { exitCode: 2, marker: true, summary, stderr: '' };
    let stderr = '';
    try {
      writeStateAtomic(opts.state, result.nextState);
    } catch (error) {
      stderr = `missed-demand-hook 游标写入失败（本轮照常放行）：${error?.code || error?.message}`;
      summary.cursorWriteFailed = true;
    }
    return { exitCode: 0, marker: true, summary, stderr };
  } catch (error) {
    if (error instanceof HookFallback) return fallbackResult(error, nowMs);
    return fallbackResult(new HookFallback('unexpected_error', error?.message || String(error)), nowMs);
  } finally {
    try { db?.close(); } catch {}
  }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href;
  }
}

if (isMainModule()) {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`missed-demand-hook 参数错误：${error.message}\n`);
    process.exit(1);
  }
  let outcome;
  try {
    outcome = runHook(opts);
  } catch (error) {
    process.stderr.write(`missed-demand-hook 参数错误：${error.message}\n`);
    process.exit(1);
  }
  const { exitCode, marker, summary, stderr } = outcome;
  process.stdout.write(`${JSON.stringify(summary)}\n`);
  if (marker) process.stdout.write(`${PRECHECK_MARKER}\n`);
  if (stderr) process.stderr.write(`${stderr}\n`);
  process.exitCode = exitCode;
}
