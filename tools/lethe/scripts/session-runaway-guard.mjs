#!/usr/bin/env node
// 非人工自动化会话防失控看门狗（只读，零 token）：
//   node scripts/session-runaway-guard.mjs [--db <cindy*.db>] [--state-dir <目录>] [--max-turns N] [--max-tokens N]
// 只看「运行中」的自动化会话（未归档，正在跑一轮或最近 activeWindowMinutes 内有活动），
// 单会话助手轮次（assistant 消息数）、工具调用数或累计 token 任一超过阈值就出一条告警。
// 自动化会话 = Orca worker、定时任务开的会话、或首条用户消息来自别的会话 / 定时 / Orca 的会话。
// 一律排除：置顶会话、伙伴主会话（bot_session_links）、首条消息由人发的会话、中途有人直接发过消息的会话、
// 以及 excludeSessionIds 点名的会话。脚本只读会话库、从不停止任何会话；
// 防重发记录只写 --state-dir 下独立的 session-runaway-state.json。
import { pathToFileURL } from 'node:url';
import { isRunning } from './archive-gate.mjs';
import { selectCindyDatabases } from './lib/cindy-profile.mjs';
import { inspectReadOnlySqliteMode, openReadOnlyNodeSqlite, verifyReadOnlySqliteSnapshot } from './lib/sqlite-readonly.mjs';
import { applyAlertDedup } from './schedule-health-guard.mjs';

export const RUNAWAY_DEFAULTS = Object.freeze({
  maxAssistantTurns: 300,
  maxToolCalls: 3000,
  maxTokens: 50_000_000,
  activeWindowMinutes: 30,
  excludeSessionIds: [],
  renotifyHours: 24,
});
export const RUNAWAY_STATE_FILE = 'session-runaway-state.json';
const AUTOMATION_ORIGINS = new Set(['session', 'scheduler', 'orca']);

const text = (value) => (value == null ? '' : String(value));

/**
 * 判断一个会话是不是「非人工自动化会话」。返回 { automation, reason }。
 * session: { id, source, orca_role, pinned_at }
 * facts: { firstOrigin, humanMessages, botLinked }
 */
export function classifyAutomation(session, facts = {}, excluded = new Set()) {
  if (excluded.has(text(session.id))) return { automation: false, reason: 'excluded' };
  if (session.pinned_at != null) return { automation: false, reason: 'pinned' };
  if (facts.botLinked) return { automation: false, reason: 'bot-main' };
  const origin = text(facts.firstOrigin);
  const automation = text(session.orca_role) === 'worker' || text(session.source) === 'scheduler' || AUTOMATION_ORIGINS.has(origin);
  if (!automation) return { automation: false, reason: 'user' };
  // 首条之后又有人直接发过消息：已转为人工对话，不算失控自动化。
  if ((Number(facts.humanMessages) || 0) > 0) return { automation: false, reason: 'human-joined' };
  return { automation: true, reason: text(session.orca_role) === 'worker' ? 'worker' : (origin || text(session.source)) };
}

/** 纯判定：rows 是候选会话（已含统计），返回告警清单。 */
export function evaluateRunaway(rows = [], options = {}) {
  const opts = { ...RUNAWAY_DEFAULTS, ...options };
  const excluded = new Set((opts.excludeSessionIds ?? []).map(text));
  const alerts = [];
  let automationSessions = 0;
  for (const row of rows) {
    const kind = classifyAutomation(row, row, excluded);
    if (!kind.automation) continue;
    automationSessions += 1;
    const turns = Number(row.assistantTurns) || 0;
    const toolCalls = Number(row.toolCalls) || 0;
    const tokens = Number(row.total_token_usage) || 0;
    const over = [];
    if (turns >= opts.maxAssistantTurns) over.push('turns');
    if (toolCalls >= opts.maxToolCalls) over.push('tool-calls');
    if (tokens >= opts.maxTokens) over.push('tokens');
    if (!over.length) continue;
    alerts.push({ kind: 'runaway-session', sessionId: text(row.id), title: text(row.title), sessionKind: kind.reason,
      assistantTurns: turns, toolCalls, tokens, over, running: isRunning(row) });
  }
  return { candidates: rows.length, automationSessions, alerts };
}

export function describeRunaway(alert) {
  const who = alert.title ? `「${alert.title}」` : alert.sessionId;
  return `${who}已跑 ${alert.assistantTurns} 轮 / ${alert.toolCalls} 次工具调用 / ${Math.round(alert.tokens / 1e6)}M tokens`;
}

export function summarizeRunaway(result) {
  if (!result.ok) return `失控看门狗读不到：${result.error}`;
  if (!result.alerts.length) return `失控看门狗：${result.automationSessions} 个运行中的自动化会话均未超阈值`;
  const parts = result.alerts.slice(0, 5).map(describeRunaway);
  const more = result.alerts.length > 5 ? ` 等 ${result.alerts.length} 个` : '';
  return `失控看门狗：${parts.join('；')}${more}`;
}

function columnsOf(db, table) {
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name));
}

const pick = (columns, name, alias = name) => (columns.has(name) ? `s.${name} AS ${alias}` : `NULL AS ${alias}`);

function readRows(db, nowMs, opts) {
  const sessionCols = columnsOf(db, 'sessions');
  const messageCols = columnsOf(db, 'messages');
  const missing = [...['id', 'status'].filter((c) => !sessionCols.has(c)).map((c) => `sessions.${c}`),
    ...['session_id', 'role'].filter((c) => !messageCols.has(c)).map((c) => `messages.${c}`)];
  if (missing.length) throw Object.assign(new Error(`缺字段 ${missing.join(',')}`), { code: 'schema-unsupported' });
  const sinceMs = nowMs - opts.activeWindowMinutes * 60_000;
  const recent = [];
  if (sessionCols.has('active_turn_pid')) recent.push('s.active_turn_pid > 0');
  if (sessionCols.has('active_turn_started_at')) {
    recent.push(sessionCols.has('last_turn_ended_at')
      ? '(s.active_turn_started_at IS NOT NULL AND (s.last_turn_ended_at IS NULL OR s.active_turn_started_at > s.last_turn_ended_at))'
      : 's.active_turn_started_at IS NOT NULL');
  }
  for (const col of ['last_activity_at', 'updated_at']) if (sessionCols.has(col)) recent.push(`s.${col} >= ${Math.trunc(sinceMs)}`);
  if (!recent.length) throw Object.assign(new Error('sessions 没有可判断运行中的时间字段'), { code: 'schema-unsupported' });
  const archived = sessionCols.has('archived_at') ? ' AND s.archived_at IS NULL' : '';
  const sessions = db.prepare(`SELECT s.id AS id, ${[
    pick(sessionCols, 'title'), pick(sessionCols, 'source'), pick(sessionCols, 'orca_role'), pick(sessionCols, 'pinned_at'),
    pick(sessionCols, 'total_token_usage'), pick(sessionCols, 'active_turn_started_at'),
    pick(sessionCols, 'active_turn_pid'), pick(sessionCols, 'last_turn_ended_at'),
  ].join(', ')} FROM sessions s WHERE s.status = 'active'${archived} AND (${recent.join(' OR ')})`).all();
  if (!sessions.length) return [];
  const hasMeta = messageCols.has('agent_meta');
  const order = messageCols.has('created_at') ? 'created_at, rowid' : 'rowid';
  const originExpr = hasMeta ? "CASE WHEN json_valid(agent_meta) THEN json_extract(agent_meta, '$.origin.kind') END" : 'NULL';
  const stats = db.prepare(`SELECT
      SUM(role = 'assistant') AS assistantTurns,
      SUM(role = 'tool_use') AS toolCalls,
      SUM(role = 'user' AND (${originExpr}) IS NULL) AS userWithoutOrigin
    FROM messages WHERE session_id = ?`);
  const first = db.prepare(`SELECT ${originExpr} AS kind FROM messages WHERE session_id = ? AND role = 'user' ORDER BY ${order} LIMIT 1`);
  const linked = columnsOf(db, 'bot_session_links').has('session_id')
    ? db.prepare('SELECT 1 AS hit FROM bot_session_links WHERE session_id = ? LIMIT 1') : null;
  return sessions.map((session) => {
    const s = stats.get(session.id) ?? {};
    const firstOrigin = first.get(session.id)?.kind ?? null;
    const userWithoutOrigin = Number(s.userWithoutOrigin) || 0;
    // 首条消息没有来源标记时它就是人发的：首条由 firstOrigin 判，后续人发的消息才计入 humanMessages。
    const humanMessages = firstOrigin == null ? Math.max(0, userWithoutOrigin - 1) : userWithoutOrigin;
    return { ...session, assistantTurns: Number(s.assistantTurns) || 0, toolCalls: Number(s.toolCalls) || 0,
      firstOrigin, humanMessages, botLinked: Boolean(linked?.get(session.id)) };
  });
}

/** 只读打开会话库并读出候选会话与统计；读完复核库文件没被换掉。 */
export function readRunawayRows(dbPath, nowMs, opts = RUNAWAY_DEFAULTS) {
  const snapshot = inspectReadOnlySqliteMode(dbPath);
  const db = openReadOnlyNodeSqlite(dbPath, { immutable: snapshot.immutable });
  let rows;
  try { rows = readRows(db, nowMs, opts); } finally { db.close(); }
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

/** 跑一次看门狗。读库错误降级为 { ok:false, error }，不抛出。 */
export function runSessionRunawayGuard({ dbPath, stateDir, nowMs = Date.now(), options = {}, write = true, readRows: read = readRunawayRows } = {}) {
  const opts = { ...RUNAWAY_DEFAULTS, ...options };
  const base = { ok: false, guard: 'session-runaway', generatedAt: new Date(nowMs).toISOString(),
    thresholds: { maxAssistantTurns: opts.maxAssistantTurns, maxToolCalls: opts.maxToolCalls, maxTokens: opts.maxTokens } };
  let rows;
  try {
    const file = dbPath ?? selectCindyDatabases()[0]?.db;
    if (!file) throw Object.assign(new Error('本机找不到 Cindy 会话库'), { code: 'ENOENT' });
    try { rows = read(file, nowMs, opts); }
    catch (error) {
      if (error?.code !== 'session-catalog-changed') throw error;
      rows = read(file, nowMs, opts);
    }
  } catch (error) {
    const result = { ...base, error: describeError(error), alerts: [], newAlerts: [] };
    return { ...result, summaryText: summarizeRunaway(result) };
  }
  const evaluated = evaluateRunaway(rows, opts);
  let fresh;
  try {
    fresh = new Set(applyAlertDedup({ stateDir, fileName: RUNAWAY_STATE_FILE, keys: evaluated.alerts.map((a) => a.sessionId), nowMs,
      renotifyMs: opts.renotifyHours * 3_600_000, write }));
  } catch (error) {
    fresh = new Set(evaluated.alerts.map((a) => a.sessionId));
    base.stateError = describeError(error);
  }
  const result = { ...base, ok: true, ...evaluated, newAlerts: evaluated.alerts.filter((a) => fresh.has(a.sessionId)) };
  return { ...result, summaryText: summarizeRunaway(result) };
}

function parseArgs(argv) {
  const get = (flag) => {
    const i = argv.indexOf(flag);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : null;
  };
  const options = {};
  const num = (flag, key) => {
    const value = Number(get(flag));
    if (get(flag) != null && Number.isFinite(value) && value > 0) options[key] = value;
  };
  num('--max-turns', 'maxAssistantTurns');
  num('--max-tool-calls', 'maxToolCalls');
  num('--max-tokens', 'maxTokens');
  return { dbPath: get('--db') ?? undefined, stateDir: get('--state-dir') ?? undefined, options };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = runSessionRunawayGuard(parseArgs(process.argv.slice(2)));
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    process.stderr.write(`${result.summaryText}\n`);
    process.exitCode = result.ok ? 0 : 1;
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ ok: false, guard: 'session-runaway', error: describeError(error) })}\n`);
    process.exitCode = 1;
  }
}
