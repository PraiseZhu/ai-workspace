// 自动化会话防失控看门狗（#350 SC2）：构造测试库，核对超步数 / 超 token 告警、
// 放过用户主会话与人工对话、防重发去重，以及只读与读库失败时的降级。
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { RUNAWAY_STATE_FILE, classifyAutomation, runSessionRunawayGuard } from '../scripts/session-runaway-guard.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/session-runaway-guard.mjs', import.meta.url));
const NOW = Date.UTC(2026, 11, 18, 3, 0);
const temps = [];
const makeDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'lethe-runaway-'));
  temps.push(dir);
  return dir;
};
afterEach(() => {
  while (temps.length) rmSync(temps.pop(), { recursive: true, force: true });
});

const SCHEMA = `
  CREATE TABLE sessions (id TEXT, title TEXT, status TEXT, source TEXT, orca_role TEXT, pinned_at INTEGER, archived_at INTEGER,
    total_token_usage INTEGER, active_turn_started_at INTEGER, active_turn_pid INTEGER, last_turn_ended_at INTEGER,
    last_activity_at INTEGER, updated_at INTEGER);
  CREATE TABLE messages (session_id TEXT, role TEXT, agent_meta TEXT, created_at INTEGER, content TEXT);
  CREATE TABLE bot_session_links (session_id TEXT);
`;

const origin = (kind) => (kind ? JSON.stringify({ origin: { kind } }) : null);

/**
 * sessions: [{ id, source, orca_role, pinned, archived, tokens, running, lastActivityAgoMin, firstOrigin, turns, tools, humanLater, bot }]
 */
function buildDb(dir, sessions, schema = SCHEMA) {
  const file = join(dir, 'cindy-fixture.db');
  const db = new DatabaseSync(file);
  db.exec(schema);
  if (!sessions.length) {
    db.close();
    return file;
  }
  const ses = db.prepare(`INSERT INTO sessions (id, title, status, source, orca_role, pinned_at, archived_at, total_token_usage,
    active_turn_started_at, active_turn_pid, last_turn_ended_at, last_activity_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const msg = db.prepare('INSERT INTO messages (session_id, role, agent_meta, created_at, content) VALUES (?, ?, ?, ?, ?)');
  const bot = db.prepare('INSERT INTO bot_session_links (session_id) VALUES (?)');
  db.exec('BEGIN');
  for (const s of sessions) {
    const last = NOW - (s.lastActivityAgoMin ?? 1) * 60_000;
    const startedAt = 'activeTurnStartedAt' in s ? s.activeTurnStartedAt : (s.running ? NOW - 5000 : null);
    const endedAt = 'lastTurnEndedAt' in s ? s.lastTurnEndedAt : null;
    const pid = 'activeTurnPid' in s ? s.activeTurnPid : null;
    ses.run(s.id, s.title ?? s.id, s.archived ? 'archived' : 'active', s.source ?? 'desktop', s.orca_role ?? null,
      s.pinned ? NOW - 1 : null, s.archived ? NOW - 1 : null, s.tokens ?? 0, startedAt, pid, endedAt, last, last);
    let t = NOW - 10 * 86_400_000;
    msg.run(s.id, 'user', 'firstOrigin' in s ? origin(s.firstOrigin) : origin('session'), (t += 1), 'go');
    for (let i = 0; i < (s.turns ?? 0); i += 1) msg.run(s.id, 'assistant', null, (t += 1), 'ok');
    for (let i = 0; i < (s.tools ?? 0); i += 1) msg.run(s.id, 'tool_use', null, (t += 1), '{}');
    // 会话间转发的后续消息带来源标记，不算人工介入。
    msg.run(s.id, 'user', origin('session'), (t += 1), 'follow-up from lead');
    if (s.humanLater) msg.run(s.id, 'user', null, (t += 1), '我自己来接手');
    if (s.bot) bot.run(s.id);
  }
  db.exec('COMMIT');
  db.close();
  return file;
}

const FIXTURE = [
  { id: 'worker-turns', orca_role: 'worker', firstOrigin: 'orca', turns: 320, running: true },
  { id: 'sched-tokens', source: 'scheduler', firstOrigin: 'scheduler', turns: 5, tokens: 60_000_000 },
  { id: 'dispatched-tools', firstOrigin: 'session', turns: 10, tools: 3100, running: true },
  { id: 'worker-small', orca_role: 'worker', firstOrigin: 'orca', turns: 12, tokens: 2_000_000, running: true },
  // 以下都超阈值，但必须放过：
  { id: 'user-main', firstOrigin: null, turns: 500, tokens: 90_000_000, running: true },
  { id: 'human-joined', firstOrigin: 'session', turns: 400, tokens: 70_000_000, running: true, humanLater: true },
  { id: 'pinned', firstOrigin: 'session', turns: 400, running: true, pinned: true },
  { id: 'bot-main', firstOrigin: 'session', turns: 400, running: true, bot: true },
  { id: 'excluded', firstOrigin: 'session', turns: 400, running: true },
  // 不在运行中：已归档，或很久没动静。
  { id: 'archived', orca_role: 'worker', firstOrigin: 'orca', turns: 400, archived: true },
  { id: 'idle', orca_role: 'worker', firstOrigin: 'orca', turns: 400, lastActivityAgoMin: 180 },
];

function fingerprint(dir, file) {
  return { hash: createHash('sha256').update(readFileSync(file)).digest('hex'), files: readdirSync(dir).sort() };
}

describe('classifyAutomation', () => {
  it('treats workers, scheduler sessions and session/scheduler/orca-originated sessions as automation only while no human joined', () => {
    expect(classifyAutomation({ id: 'a', orca_role: 'worker' }, {}).automation).toBe(true);
    expect(classifyAutomation({ id: 'a', source: 'scheduler' }, {}).automation).toBe(true);
    expect(classifyAutomation({ id: 'a' }, { firstOrigin: 'session' }).automation).toBe(true);
    expect(classifyAutomation({ id: 'a' }, { firstOrigin: null })).toEqual({ automation: false, reason: 'user' });
    expect(classifyAutomation({ id: 'a' }, { firstOrigin: 'session', humanMessages: 1 }).reason).toBe('human-joined');
    expect(classifyAutomation({ id: 'a', pinned_at: 1, orca_role: 'worker' }, {}).reason).toBe('pinned');
    expect(classifyAutomation({ id: 'a', orca_role: 'worker' }, { botLinked: true }).reason).toBe('bot-main');
    expect(classifyAutomation({ id: 'a', orca_role: 'worker' }, {}, new Set(['a'])).reason).toBe('excluded');
  });
});

describe('session-runaway-guard on a constructed database (SC2)', () => {
  it('alerts on running automation sessions over the turn / tool-call / token thresholds and spares user and human sessions', () => {
    const dir = makeDir();
    const dbPath = buildDb(dir, FIXTURE);
    const result = runSessionRunawayGuard({ dbPath, nowMs: NOW, options: { excludeSessionIds: ['excluded'] } });
    expect(result.ok).toBe(true);
    const got = Object.fromEntries(result.alerts.map((a) => [a.sessionId, a.over]));
    expect(got).toEqual({
      'worker-turns': ['turns'],
      'sched-tokens': ['tokens'],
      'dispatched-tools': ['tool-calls'],
    });
    const worker = result.alerts.find((a) => a.sessionId === 'worker-turns');
    expect(worker).toMatchObject({ kind: 'runaway-session', assistantTurns: 320, sessionKind: 'worker', running: true });
    expect(result.automationSessions).toBe(4);
    expect(result.thresholds).toEqual({ maxAssistantTurns: 300, maxToolCalls: 3000, maxTokens: 50_000_000 });
    expect(result.summaryText).toContain('已跑 320 轮');
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
  });

  it('respects configured thresholds', () => {
    const dir = makeDir();
    const dbPath = buildDb(dir, FIXTURE);
    const result = runSessionRunawayGuard({ dbPath, nowMs: NOW, options: { maxAssistantTurns: 10, maxTokens: 1e12, maxToolCalls: 1e9, excludeSessionIds: ['excluded'] } });
    expect(result.alerts.map((a) => a.sessionId).sort()).toEqual(['dispatched-tools', 'worker-small', 'worker-turns']);
  });

  it('matches archive-gate isRunning semantics: ignores finished idle sessions whose active_turn_started_at was not cleared', () => {
    const dir = makeDir();
    const dbPath = buildDb(dir, [
      // 已结束且超窗（< 与 =）：即使保留了 active_turn_started_at 也不得误报为运行中。
      { id: 'finished-idle', orca_role: 'worker', firstOrigin: 'orca', turns: 350, lastActivityAgoMin: 240,
        activeTurnStartedAt: NOW - 245 * 60_000, lastTurnEndedAt: NOW - 240 * 60_000 },
      { id: 'finished-equal-idle', orca_role: 'worker', firstOrigin: 'orca', turns: 350, lastActivityAgoMin: 240,
        activeTurnStartedAt: NOW - 240 * 60_000, lastTurnEndedAt: NOW - 240 * 60_000 },
      // 已结束但仍在 activeWindowMinutes 内：仍应告警，但 running 为 false。
      { id: 'finished-recent', orca_role: 'worker', firstOrigin: 'orca', turns: 350, lastActivityAgoMin: 5,
        activeTurnStartedAt: NOW - 10 * 60_000, lastTurnEndedAt: NOW - 5 * 60_000 },
      // 上一轮结束、新一轮已开始且未结束：即使 last_activity_at 较老也算 running。
      { id: 'restarted-running', orca_role: 'worker', firstOrigin: 'orca', turns: 350, lastActivityAgoMin: 240,
        activeTurnStartedAt: NOW - 60_000, lastTurnEndedAt: NOW - 240 * 60_000 },
      // 记录了 active_turn_pid > 0：即使时间戳已旧也算 running。
      { id: 'pid-running', orca_role: 'worker', firstOrigin: 'orca', turns: 350, lastActivityAgoMin: 240,
        activeTurnStartedAt: NOW - 245 * 60_000, lastTurnEndedAt: NOW - 240 * 60_000, activeTurnPid: 4242 },
    ]);
    const result = runSessionRunawayGuard({ dbPath, nowMs: NOW });
    expect(result.ok).toBe(true);
    expect(Object.fromEntries(result.alerts.map((a) => [a.sessionId, a.running]))).toEqual({
      'finished-recent': false,
      'restarted-running': true,
      'pid-running': true,
    });
  });

  it('deduplicates alerts through its own state file and alerts again after the renotify window', () => {
    const dir = makeDir();
    const stateDir = join(dir, 'state');
    const dbPath = buildDb(dir, FIXTURE);
    const options = { excludeSessionIds: ['excluded'] };
    const first = runSessionRunawayGuard({ dbPath, stateDir, nowMs: NOW, options });
    expect(first.newAlerts.map((a) => a.sessionId).sort()).toEqual(['dispatched-tools', 'sched-tokens', 'worker-turns']);
    const second = runSessionRunawayGuard({ dbPath, stateDir, nowMs: NOW + 10 * 60_000, options });
    expect(second.alerts.length).toBe(3);
    expect(second.newAlerts).toEqual([]);
    const later = runSessionRunawayGuard({ dbPath, stateDir, nowMs: NOW + 25 * 3_600_000, options: { ...options, activeWindowMinutes: 26.5 * 60 } });
    expect(later.newAlerts.length).toBe(3);
    expect(readdirSync(stateDir)).toEqual([RUNAWAY_STATE_FILE]);
    const state = JSON.parse(readFileSync(join(stateDir, RUNAWAY_STATE_FILE), 'utf8'));
    expect(Object.keys(state.notified).sort()).toEqual(['dispatched-tools', 'sched-tokens', 'worker-turns']);
  });

  it('does not write state in preview (write=false)', () => {
    const dir = makeDir();
    const stateDir = join(dir, 'state');
    runSessionRunawayGuard({ dbPath: buildDb(dir, FIXTURE), stateDir, nowMs: NOW, write: false });
    expect(existsSync(stateDir)).toBe(false);
  });

  it('reads the database without changing it, including through the CLI', () => {
    const dir = makeDir();
    const dbPath = buildDb(dir, FIXTURE);
    const before = fingerprint(dir, dbPath);
    runSessionRunawayGuard({ dbPath, nowMs: NOW });
    const stateDir = makeDir();
    const cli = spawnSync(process.execPath, [SCRIPT, '--db', dbPath, '--state-dir', stateDir], { encoding: 'utf8' });
    expect(cli.status).toBe(0);
    expect(JSON.parse(cli.stdout)).toMatchObject({ ok: true, guard: 'session-runaway' });
    expect(fingerprint(dir, dbPath)).toEqual(before);
  });

  it('degrades to a readable error when the database is missing, has an unknown schema, or is locked', () => {
    const dir = makeDir();
    const missing = runSessionRunawayGuard({ dbPath: join(dir, 'nope.db'), nowMs: NOW });
    expect(missing).toMatchObject({ ok: false, alerts: [], newAlerts: [] });
    expect(missing.error).toContain('会话库不存在');

    const noMessages = buildDb(dir, [], 'CREATE TABLE sessions (id TEXT, status TEXT, last_activity_at INTEGER);');
    const unknown = runSessionRunawayGuard({ dbPath: noMessages, nowMs: NOW });
    expect(unknown.ok).toBe(false);
    expect(unknown.error).toMatch(/messages|表结构/);

    const busy = runSessionRunawayGuard({ dbPath: noMessages, nowMs: NOW,
      readRows: () => { throw new Error('database is locked'); } });
    expect(busy.ok).toBe(false);
    expect(busy.error).toContain('会话库忙');

    const cli = spawnSync(process.execPath, [SCRIPT, '--db', join(dir, 'nope.db')], { encoding: 'utf8' });
    expect(cli.status).toBe(1);
    expect(JSON.parse(cli.stdout)).toMatchObject({ ok: false });
  });

  it('recovers from a corrupt dedup state file: reports once, rewrites it, then stays quiet', () => {
    const dir = makeDir();
    const stateDir = makeDir();
    const dbPath = buildDb(dir, FIXTURE);
    writeFileSync(join(stateDir, RUNAWAY_STATE_FILE), '{not json');
    const options = { excludeSessionIds: ['excluded'] };
    const first = runSessionRunawayGuard({ dbPath, stateDir, nowMs: NOW, options });
    expect(first.ok).toBe(true);
    expect(first.newAlerts.length).toBe(3);
    const second = runSessionRunawayGuard({ dbPath, stateDir, nowMs: NOW + 60_000, options });
    expect(second.newAlerts).toEqual([]);
  });
});
