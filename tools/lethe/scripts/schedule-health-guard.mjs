#!/usr/bin/env node
// 本机全量定时任务健康审计（只读，零 token）：
//   node scripts/schedule-health-guard.mjs [--db <cindy*.db>] [--state-dir <目录>] [--pause-allowlist <id或名字,...>]
// 读本机 Cindy 会话库的 schedules / schedule_runs / sessions，只报不改：
//   - consecutive-failures：最近运行连续失败 ≥ 阈值（默认 3）。skipped（前置检查 exit 2）、aborted、
//     interrupted（宿主重启）、running 不算失败也不打断连错，只有 success 打断。
//   - high-effort：运维定时用了高档位（默认 effort=max），配置里点名放行的除外。
//   - model-unset：要调模型的定时既没配 model 也没配 model_group，会落到全局默认模型。
//   - bound-archived / bound-missing / bound-bloated：绑定的持久会话已归档、已不存在或已膨胀。
// stdout 输出一份 JSON，stderr 输出一行中文摘要。读库失败时 JSON 里 ok=false 并带可读错误，退出码 1；
// 审计跑完（不论有没有发现）退出码 0。给了 --state-dir 时，只把「已提醒过」的记录写进该目录下独立的 JSON。
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { selectCindyDatabases } from './lib/cindy-profile.mjs';
import { inspectReadOnlySqliteMode, openReadOnlyNodeSqlite, verifyReadOnlySqliteSnapshot } from './lib/sqlite-readonly.mjs';

export const SCHEDULE_HEALTH_DEFAULTS = Object.freeze({
  consecutiveFailureThreshold: 3,
  recentRunsPerSchedule: 20,
  highEfforts: ['max'],
  allowHighEffort: [],
  boundSessionMaxTokens: 50_000_000,
  boundSessionMaxMessages: 2000,
  pauseAllowlist: [],
  renotifyHours: 24,
});

// 只有这几种算「失败」；其余非 success 状态（skipped / aborted / interrupted / running 等）既不计数也不打断。
export const FAILURE_STATUSES = new Set(['failed', 'error', 'timeout']);
const SUCCESS_STATUSES = new Set(['success']);
export const SCHEDULE_HEALTH_STATE_FILE = 'schedule-health-state.json';

const text = (value) => (value == null ? '' : String(value));
const listOf = (value) => (Array.isArray(value) ? value.map(text).filter(Boolean) : []);

/** 从新到旧遍历运行记录，数连续失败。返回 { count, latestFailedAt, lastError }。 */
export function countConsecutiveFailures(runs) {
  let count = 0;
  let latestFailedAt = null;
  let lastError = null;
  for (const run of runs) {
    const status = text(run.status).toLowerCase();
    if (SUCCESS_STATUSES.has(status)) break;
    if (!FAILURE_STATUSES.has(status)) continue;
    count += 1;
    if (latestFailedAt == null) {
      latestFailedAt = Number.isFinite(Number(run.fired_at)) ? Number(run.fired_at) : null;
      lastError = run.error_msg ? text(run.error_msg).slice(0, 200) : null;
    }
  }
  return { count, latestFailedAt, lastError };
}

/**
 * 纯判定：输入已读出的行，输出发现清单。只看 status=active 的定时任务。
 * schedules: [{ id, name, status, effort, model, model_group, execution_mode, persistent_session, target_session_id }]
 * runsBySchedule: Map<scheduleId, runs[]>（按 fired_at 从新到旧）
 * sessions: Map<sessionId, { id, status, archived_at, total_token_usage, list_message_count }>；
 *   传 null 表示会话表读不到，此时跳过绑定会话检查（不能把读不到当成「会话不存在」）。
 * modelKnown: 库里有 model / model_group 字段时为 true；旧库没有这两个字段时不判「未配模型」。
 */
export function evaluateScheduleHealth({ schedules = [], runsBySchedule = new Map(), sessions = new Map(), modelKnown = true, options = {} } = {}) {
  const opts = { ...SCHEDULE_HEALTH_DEFAULTS, ...options };
  const highEfforts = new Set(listOf(opts.highEfforts).map((e) => e.toLowerCase()));
  const allowHigh = new Set(listOf(opts.allowHighEffort));
  const pauseAllow = new Set(listOf(opts.pauseAllowlist));
  const findings = [];
  const suggestedPause = [];
  const active = schedules.filter((s) => text(s.status) === 'active');
  for (const schedule of active) {
    const id = text(schedule.id);
    const name = text(schedule.name);
    const base = { scheduleId: id, name };
    const isOneOff = schedule.recurring === 0 || schedule.recurring === false;
    const oneOffMeta = isOneOff ? { oneOff: true } : {};
    const failures = countConsecutiveFailures(runsBySchedule.get(id) ?? []);
    if (failures.count >= opts.consecutiveFailureThreshold) {
      findings.push({ kind: 'consecutive-failures', severity: 'P0', ...base, count: failures.count, latestFailedAt: failures.latestFailedAt, lastError: failures.lastError });
      if (pauseAllow.has(id) || (name && pauseAllow.has(name))) suggestedPause.push({ ...base, count: failures.count });
    }
    const agentRun = text(schedule.execution_mode) !== 'script';
    const effort = text(schedule.effort).toLowerCase();
    if (agentRun && effort && highEfforts.has(effort) && !allowHigh.has(id) && !(name && allowHigh.has(name))) {
      findings.push({ kind: 'high-effort', severity: isOneOff ? 'P2' : 'P1', ...oneOffMeta, ...base, effort });
    }
    if (modelKnown && agentRun && !text(schedule.model) && !text(schedule.model_group)) {
      findings.push({ kind: 'model-unset', severity: 'P2', ...oneOffMeta, ...base });
    }
    const bound = text(schedule.target_session_id);
    if (bound && sessions) {
      const session = sessions.get(bound);
      if (!session) findings.push({ kind: 'bound-missing', severity: 'P0', ...base, sessionId: bound });
      else if (text(session.status) === 'archived' || session.archived_at != null) {
        findings.push({ kind: 'bound-archived', severity: 'P0', ...base, sessionId: bound });
      } else {
        const tokens = Number(session.total_token_usage) || 0;
        const messages = Number(session.list_message_count) || 0;
        if (tokens >= opts.boundSessionMaxTokens || messages >= opts.boundSessionMaxMessages) {
          findings.push({ kind: 'bound-bloated', severity: isOneOff ? 'P2' : 'P1', ...oneOffMeta, ...base, sessionId: bound, tokens, messages });
        }
      }
    }
  }
  const p0Findings = findings.filter((f) => f.severity === 'P0');
  const digestFindings = findings.filter((f) => f.severity !== 'P0');
  return { schedules: schedules.length, activeSchedules: active.length, findings, p0Findings, digestFindings, suggestedPause };
}

const KIND_LABEL = {
  'consecutive-failures': '连续失败',
  'high-effort': '高档位',
  'model-unset': '未配模型',
  'bound-archived': '绑定已归档会话',
  'bound-missing': '绑定会话不存在',
  'bound-bloated': '绑定会话膨胀',
};

export function findingKey(finding) {
  return `${finding.kind}:${finding.scheduleId ?? finding.sessionId ?? ''}`;
}

export function describeFinding(finding) {
  const who = finding.name ? `「${finding.name}」` : finding.scheduleId;
  switch (finding.kind) {
    case 'consecutive-failures': return `${who}连续失败 ${finding.count} 次`;
    case 'high-effort': return `${who}用 effort=${finding.effort}`;
    case 'bound-bloated': return `${who}绑定会话已膨胀（${Math.round(finding.tokens / 1e6)}M tokens${finding.messages ? ` / ${finding.messages} 条消息` : ''}）`;
    default: return `${who}${KIND_LABEL[finding.kind] ?? finding.kind}`;
  }
}

export function summarizeScheduleHealth(result) {
  if (!result.ok) return `定时健康审计读不到：${result.error}`;
  if (!result.findings.length) return `定时健康：${result.activeSchedules} 条启用中的定时任务无异常`;
  const parts = result.findings.slice(0, 5).map(describeFinding);
  const more = result.findings.length > 5 ? ` 等 ${result.findings.length} 项` : '';
  return `定时健康：${parts.join('；')}${more}`;
}

function readJson(file, fallback) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
}

/**
 * 防重发：同一 key 在 renotifyMs 内只算一次「新」。write=false 时只判不落盘（预览）。
 * 状态只写 stateDir 下的独立 JSON，不碰 Cindy 库。返回新出现的 key 列表。
 */
export function applyAlertDedup({ stateDir, fileName, keys, nowMs = Date.now(), renotifyMs, write = true }) {
  if (!stateDir) return [...new Set(keys)];
  const file = join(stateDir, fileName);
  let prev;
  // 状态文件损坏时按空记录处理并在本轮重写，避免坏文件让同一告警每轮都被当成新告警。
  try { prev = readJson(file, {}); } catch (error) { if (!(error instanceof SyntaxError)) throw error; prev = {}; }
  const notified = {};
  for (const [key, at] of Object.entries(prev?.notified ?? {})) {
    // 过了冷却期的旧记录直接丢弃，文件不会无限增长。
    if (Number.isFinite(at) && nowMs - at >= 0 && nowMs - at < renotifyMs) notified[key] = at;
  }
  const fresh = [];
  for (const key of new Set(keys)) {
    if (notified[key] != null) continue;
    fresh.push(key);
    notified[key] = nowMs;
  }
  if (write) {
    mkdirSync(stateDir, { recursive: true });
    const temp = `${file}.${process.pid}.${Date.now()}.partial`;
    writeFileSync(temp, `${JSON.stringify({ version: 1, updatedAt: new Date(nowMs).toISOString(), notified }, null, 2)}\n`, 'utf8');
    renameSync(temp, file);
  }
  return fresh;
}

function columnsOf(db, table) {
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name));
}

const pick = (columns, name) => (columns.has(name) ? name : `NULL AS ${name}`);

function readRows(db, opts) {
  const scheduleCols = columnsOf(db, 'schedules');
  const runCols = columnsOf(db, 'schedule_runs');
  for (const [table, cols, need] of [['schedules', scheduleCols, ['id', 'status']], ['schedule_runs', runCols, ['schedule_id', 'status', 'fired_at']]]) {
    const missing = need.filter((c) => !cols.has(c));
    if (missing.length) throw Object.assign(new Error(`${table} 缺字段 ${missing.join(',')}`), { code: 'schema-unsupported' });
  }
  const schedules = db.prepare(`SELECT ${['id', 'name', 'status', 'effort', 'model', 'model_group', 'execution_mode', 'persistent_session', 'target_session_id', 'recurring']
    .map((c) => pick(scheduleCols, c)).join(', ')} FROM schedules`).all();
  const terminal = [...SUCCESS_STATUSES, ...FAILURE_STATUSES];
  const placeholders = terminal.map(() => '?').join(', ');
  const limit = Math.max(1, Math.trunc(opts.recentRunsPerSchedule));
  const runs = db.prepare(`SELECT schedule_id, status, fired_at, ${pick(runCols, 'error_msg')} FROM (
      SELECT *, ROW_NUMBER() OVER (PARTITION BY schedule_id ORDER BY fired_at DESC) rn FROM schedule_runs
      WHERE schedule_id IN (SELECT id FROM schedules WHERE status = 'active')
        AND LOWER(status) IN (${placeholders})
    ) WHERE rn <= ${limit} ORDER BY schedule_id, fired_at DESC`).all(...terminal);
  const runsBySchedule = new Map();
  for (const run of runs) {
    if (!runsBySchedule.has(run.schedule_id)) runsBySchedule.set(run.schedule_id, []);
    runsBySchedule.get(run.schedule_id).push(run);
  }
  const bound = [...new Set(schedules.filter((s) => s.status === 'active' && s.target_session_id).map((s) => String(s.target_session_id)))];
  const sessionCols = columnsOf(db, 'sessions');
  const sessions = sessionCols.has('id') ? new Map() : null;
  if (bound.length && sessions) {
    const stmt = db.prepare(`SELECT id, ${['status', 'archived_at', 'total_token_usage', 'list_message_count'].map((c) => pick(sessionCols, c)).join(', ')}
      FROM sessions WHERE id = ?`);
    for (const id of bound) {
      const row = stmt.get(id);
      if (row) sessions.set(id, row);
    }
  }
  return { schedules, runsBySchedule, sessions, modelKnown: scheduleCols.has('model') || scheduleCols.has('model_group') };
}

/** 只读打开会话库并读出审计所需的行；读完复核库文件没被换掉。 */
export function readScheduleTables(dbPath, opts = SCHEDULE_HEALTH_DEFAULTS) {
  const snapshot = inspectReadOnlySqliteMode(dbPath);
  const db = openReadOnlyNodeSqlite(dbPath, { immutable: snapshot.immutable });
  let rows;
  try { rows = readRows(db, opts); } finally { db.close(); }
  verifyReadOnlySqliteSnapshot(dbPath, snapshot);
  return rows;
}

function describeError(error) {
  const code = error?.code || error?.errcode;
  const message = error?.message || String(error);
  if (/SQLITE_BUSY|database is locked/i.test(message) || code === 'SQLITE_BUSY') return `会话库忙（被锁），本轮跳过：${message}`;
  if (code === 'ENOENT') return `会话库不存在：${error.path ?? message}`;
  if (/no such table|no such column/i.test(message)) return `会话库表结构不认识：${message}`;
  return code && code !== message ? `${code}：${message}` : message;
}

/**
 * 跑一次审计。任何读库错误都不抛出，降级为 { ok:false, error }，调用方（总扫地僧）照常继续。
 */
export function runScheduleHealthGuard({ dbPath, stateDir, nowMs = Date.now(), options = {}, write = true, readTables = readScheduleTables } = {}) {
  const opts = { ...SCHEDULE_HEALTH_DEFAULTS, ...options };
  const base = { ok: false, guard: 'schedule-health', generatedAt: new Date(nowMs).toISOString() };
  let rows;
  try {
    const file = dbPath ?? selectCindyDatabases()[0]?.db;
    if (!file) throw Object.assign(new Error('本机找不到 Cindy 会话库'), { code: 'ENOENT' });
    try { rows = readTables(file, opts); }
    catch (error) {
      // Cindy 正在写库导致快照复核没过时重读一次，还不行再降级。
      if (error?.code !== 'session-catalog-changed') throw error;
      rows = readTables(file, opts);
    }
  } catch (error) {
    const result = { ...base, error: describeError(error), findings: [], newFindings: [], p0Findings: [], newP0Findings: [], digestFindings: [], newDigestFindings: [], suggestedPause: [] };
    return { ...result, summaryText: summarizeScheduleHealth(result) };
  }
  const evaluated = evaluateScheduleHealth({ ...rows, options: opts });
  let freshKeys;
  try {
    freshKeys = new Set(applyAlertDedup({ stateDir, fileName: SCHEDULE_HEALTH_STATE_FILE, keys: evaluated.findings.map(findingKey), nowMs,
      renotifyMs: opts.renotifyHours * 3_600_000, write }));
  } catch (error) {
    // 状态文件坏了不影响审计结果：本轮全部当新发现报，并带上错误。
    freshKeys = new Set(evaluated.findings.map(findingKey));
    base.stateError = describeError(error);
  }
  const newFindings = evaluated.findings.filter((f) => freshKeys.has(findingKey(f)));
  const newP0Findings = newFindings.filter((f) => f.severity === 'P0');
  const newDigestFindings = newFindings.filter((f) => f.severity !== 'P0');
  const result = { ...base, ok: true, ...evaluated, newFindings, newP0Findings, newDigestFindings };
  return { ...result, summaryText: summarizeScheduleHealth(result) };
}

function parseArgs(argv) {
  const get = (flag) => {
    const i = argv.indexOf(flag);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : null;
  };
  const allow = get('--pause-allowlist');
  return { dbPath: get('--db') ?? undefined, stateDir: get('--state-dir') ?? undefined,
    options: allow ? { pauseAllowlist: allow.split(',').map((s) => s.trim()).filter(Boolean) } : {} };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = runScheduleHealthGuard(parseArgs(process.argv.slice(2)));
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    process.stderr.write(`${result.summaryText}\n`);
    process.exitCode = result.ok ? 0 : 1;
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ ok: false, guard: 'schedule-health', error: describeError(error) })}\n`);
    process.exitCode = 1;
  }
}
