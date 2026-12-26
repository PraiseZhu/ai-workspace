// 2026-11-09 用户定的归档口径：只归档 PR 已结束、停了 2 小时以上、不是置顶、不是用户自己开的会话。
import { afterAll, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import * as archiveGate from '../scripts/archive-gate.mjs';
import { DEFAULT_ARCHIVE_POLICY, filterLines, hasCloseoutMarker, isLocalWorktreeDirty, readObservedLocalArchives, recordLocalArchiveCandidates,
  selectWatchSessions, sql as archiveGateSql, toGateDecision, toRepoSlug, toSessionKind, toWatchLeadIds } from '../scripts/archive-gate.mjs';
import { runArchiveList } from '../scripts/fleet-sweeper.mjs';
import { runSessionArchiveHook } from '../scripts/schedule-checks/session-archive-hook.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/archive-gate.mjs', import.meta.url));
const CONFIG_PATH = fileURLToPath(new URL('../config/fleet-sweeper.config.json', import.meta.url));
const HAS_SQLITE_CLI = spawnSync('sqlite3', ['-version']).error?.code !== 'ENOENT';
const NOW = Date.now();
const H = 3600 * 1000;
const M = 60_000;
const roots = [];
afterAll(() => roots.forEach((p) => rmSync(p, { recursive: true, force: true })));

// helpers

function execSql(db, sql) {
  const handle = new DatabaseSync(db);
  try { handle.exec(sql); } finally { handle.close(); }
}

function temporaryDirectory() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'lethe-gate-')));
  roots.push(dir);
  return dir;
}

const session = (over = {}) => ({ id: 's1', status: 'active', source: 'desktop', orca_role: null, pinned_at: null, active_turn_started_at: NOW - 5 * H, active_turn_pid: 0, last_turn_ended_at: NOW - 4 * H, last_activity_at: NOW - 3 * H, updated_at: NOW - 3 * H, created_at: NOW - 6 * H, ...over });
const merged = [{ number: 12, state: 'MERGED' }];

// 一份真实结构的会话库 + 按参数答复的假 gh；返回运行闸门命令行的函数。
function fixture({ sessions, origins = {}, messages = [], schedules = [], runs = [], refs = [], workers = [], teams = [], linked = [], queue = [], queueTable = true, prs = {}, issues = {}, issueComments = {}, issueCommentsFail = false, ghFails = false, watchLeads = [], watchRetired, watchRemote = 'https://github.com/org/repo.git' }) {
  const tmp = temporaryDirectory();
  const db = join(tmp, 'cindy-test.db');
  const q = (v) => (v == null ? 'NULL' : typeof v === 'number' ? String(v) : `'${String(v).replace(/'/g, "''")}'`);
  const sql = [
    'CREATE TABLE sessions (id TEXT, status TEXT, source TEXT, orca_role TEXT, pinned_at INTEGER, active_turn_started_at INTEGER, active_turn_pid INTEGER, last_turn_ended_at INTEGER, last_activity_at INTEGER, updated_at INTEGER, created_at INTEGER, title TEXT);',
    'CREATE TABLE messages (session_id TEXT, role TEXT, agent_meta TEXT, created_at INTEGER, content TEXT);',
    'CREATE TABLE schedules (id TEXT, target_session_id TEXT, status TEXT, persistent_session INTEGER, skip_log_session_id TEXT);',
    'CREATE TABLE schedule_runs (id TEXT, session_id TEXT, schedule_id TEXT, fired_at INTEGER, finished_at INTEGER, status TEXT);',
    'CREATE TABLE session_pr_refs (session_id TEXT, owner TEXT, repo TEXT, pr_number INTEGER, removed_at INTEGER);',
    'CREATE TABLE orca_workers (session_id TEXT, team_id TEXT, status TEXT);',
    'CREATE TABLE orca_teams (id TEXT, lead_session_id TEXT, status TEXT);',
    'CREATE TABLE bot_session_links (session_id TEXT);',
    ...(queueTable ? ['CREATE TABLE agent_input_queue_snapshots (session_id TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at INTEGER NOT NULL);'] : []),
    ...sessions.map((s) => `INSERT INTO sessions VALUES (${[s.id, s.status, s.source, s.orca_role, s.pinned_at, s.active_turn_started_at, s.active_turn_pid, s.last_turn_ended_at, s.last_activity_at, s.updated_at, s.created_at, s.title ?? s.id].map(q).join(', ')});`),
    ...Object.entries(origins).map(([id, kind]) => `INSERT INTO messages VALUES (${q(id)}, 'user', ${q(JSON.stringify({ origin: { kind } }))}, 1, 'start');`),
    ...messages.map((row) => `INSERT INTO messages VALUES (${row.map(q).join(', ')});`),
    ...schedules.map((row) => `INSERT INTO schedules (id, target_session_id, status, persistent_session) VALUES (${row.map(q).join(', ')});`),
    ...runs.map((row) => `INSERT INTO schedule_runs VALUES (${row.map(q).join(', ')});`),
    ...refs.map(([id, n]) => `INSERT INTO session_pr_refs VALUES (${q(id)}, 'org', 'repo', ${n}, NULL);`),
    ...workers.map(([id, team, status]) => `INSERT INTO orca_workers VALUES (${q(id)}, ${q(team)}, ${q(status)});`),
    ...teams.map(([id, lead, status = 'active']) => `INSERT INTO orca_teams VALUES (${q(id)}, ${q(lead)}, ${q(status)});`),
    ...linked.map((id) => `INSERT INTO bot_session_links VALUES (${q(id)});`),
    ...queue.map(([id, payload]) => `INSERT INTO agent_input_queue_snapshots VALUES (${q(id)}, ${q(payload)}, 1);`),
  ].join('\n');
  execSql(db, sql);
  // 盯梢目录：所在仓库的 git 远端 + 登记册（一个 PR 一个 JSON，记着它开的 lead 会话）+ 已完成会话名单。
  const home = join(tmp, 'watcher');
  execFileSync('git', ['init', '-q', home]);
  if (watchRemote) execFileSync('git', ['-C', home, 'remote', 'add', 'origin', watchRemote]);
  const registry = join(home, 'state', 'prs'); mkdirSync(registry, { recursive: true });
  watchLeads.forEach(([id, number]) => writeFileSync(join(registry, `${number}-${id}.json`), JSON.stringify({ number, sessionId: id, lastException: { event: { sessionId: 'u2' } } })));
  if (watchRetired !== undefined) writeFileSync(join(home, 'state', 'retired-sessions.json'), typeof watchRetired === 'string' ? watchRetired : JSON.stringify({ version: 1, sessions: watchRetired }));
  const bin = join(tmp, 'bin'); mkdirSync(bin);
  const log = join(tmp, 'gh.log');
  const ghScript = join(bin, 'gh');
  writeFileSync(ghScript, `#!${process.execPath}
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(' ') + '\\n');
${ghFails ? "process.stderr.write('error connecting to api.github.com\\n'); process.exit(1);" : ''}
const endpoint = process.argv[3] || '';
const [endpointPath, endpointQuery = ''] = endpoint.split('?');
const commentsMatch = /^repos\\/([^/]+\\/[^/]+)\\/issues\\/(\\d+)\\/comments$/.exec(endpointPath);
if (commentsMatch) {
  if (${JSON.stringify(issueCommentsFail)}) { process.stderr.write('gh: Internal Server Error (HTTP 500)\\n'); process.exit(1); }
  const issueComments = ${JSON.stringify(issueComments)};
  const [, slug, rawN] = commentsMatch;
  const n = Number(rawN);
  const key = slug + '#' + n;
  const entry = key in issueComments ? issueComments[key] : n in issueComments ? issueComments[n] : [];
  if (entry === null || entry === 'FAIL') { process.stderr.write('gh: API error (HTTP 500)\\n'); process.exit(1); }
  if (typeof entry === 'string') { process.stdout.write(entry); process.exit(0); }
  const params = new URLSearchParams(endpointQuery);
  const page = Number(params.get('page') || '1');
  const perPage = Number(params.get('per_page') || '100');
  if (entry && !Array.isArray(entry) && typeof entry === 'object' && Array.isArray(entry.pages)) {
    const pageData = entry.pages[page - 1];
    if (pageData === 'FAIL') { process.stderr.write('gh: page error (HTTP 500)\\n'); process.exit(1); }
    process.stdout.write(JSON.stringify(pageData ?? []));
    process.exit(0);
  }
  if (!Array.isArray(entry)) { process.stdout.write(JSON.stringify(entry)); process.exit(0); }
  process.stdout.write(JSON.stringify(entry.slice((page - 1) * perPage, page * perPage)));
  process.exit(0);
}
const n = Number(endpointPath.split('/').pop());
if (/\\/issues\\/\\d+$/.test(endpointPath)) {
  const issues = ${JSON.stringify(issues)};
  const slug = endpointPath.replace(/^repos\\//, '').replace(/\\/issues\\/\\d+$/, '');
  const key = slug + '#' + n;
  const entry = key in issues ? issues[key] : n in issues ? issues[n] : undefined;
  if (entry === undefined) { process.stderr.write('gh: Not Found (HTTP 404)\\n'); process.exit(1); }
  if (entry && typeof entry === 'object') { process.stdout.write(JSON.stringify(entry)); process.exit(0); }
  process.stdout.write(JSON.stringify({ number: n, state: entry === 'OPEN' ? 'open' : 'closed' }));
  process.exit(0);
}
const prs = ${JSON.stringify(prs)};
if (!(n in prs)) { process.stderr.write('gh: Not Found (HTTP 404)\\n'); process.exit(1); }
const state = prs[n];
process.stdout.write(JSON.stringify({ number: n, state: state === 'OPEN' ? 'open' : 'closed', merged_at: state === 'MERGED' ? '2026-11-09T00:00:00Z' : null }));
`);
  chmodSync(ghScript, 0o755);
  if (process.platform === 'win32') {
    writeFileSync(join(bin, 'gh.cmd'), `@echo off\r\n"${process.execPath}" "${ghScript}" %*\r\n`);
  }
  const run = (args, input = '', env = {}) => spawnSync(process.execPath, [SCRIPT, ...args], { input, encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`, LETHE_CINDY_DB: db, LETHE_GATE_CACHE: join(tmp, 'cache.json'), LETHE_WATCH_HOMES: home, ...env } });
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).length : 0);
  const logLines = () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : []);
  return { run, calls, logLines, home, db, tmp };
}

describe('archive decision', () => {
  it('uses 5 minutes for quiet runs and 30 minutes for notified or unknown runs', () => {
    const ended = (minutes, notified) => ({
      kind: 'scheduled', scheduleBound: false, prStates: [], session: session(), nowMs: NOW,
      scheduledRun: { finishedAt: NOW - minutes * M, notified },
    });
    expect(toGateDecision(ended(4, false)).archive).toBe(false);
    expect(toGateDecision(ended(5, false)).archive).toBe(true);
    for (const notified of [true, undefined]) {
      expect(toGateDecision(ended(29, notified)).archive).toBe(false);
      expect(toGateDecision(ended(30, notified)).archive).toBe(true);
    }
    expect(toGateDecision({ ...ended(30, true), prStates: [{ number: 5, state: 'OPEN' }] }).archive).toBe(false);
    expect(toGateDecision({ ...ended(30, true), prStates: [{ number: 5, state: 'UNKNOWN' }] }).archive).toBe(false);
  });
  it('requires 10 minutes with terminal PRs and 2 hours for both sides of a worker with no PR (SC2)', () => {
    const idle = (minutes, fields = {}) => session({ updated_at: NOW - minutes * M, last_activity_at: NOW - minutes * M,
      last_turn_ended_at: NOW - minutes * M, active_turn_started_at: null, ...fields });
    expect(DEFAULT_ARCHIVE_POLICY.workerFallbackMinutes).toBe(120);
    expect(JSON.parse(readFileSync(CONFIG_PATH, 'utf8')).archivePolicy.workerFallbackMinutes).toBe(120);
    for (const kind of ['dispatched', 'worker']) {
      expect(toGateDecision({ kind, scheduleBound: false, prStates: merged, session: idle(9), nowMs: NOW }).archive).toBe(false);
      expect(toGateDecision({ kind, scheduleBound: false, prStates: merged, session: idle(10), nowMs: NOW }).archive).toBe(true);
    }
    const worker = (minutes, lead, extra = {}) => toGateDecision({ kind: 'worker', scheduleBound: false, prStates: [], session: idle(minutes), lead, nowMs: NOW, ...extra }).archive;
    expect(worker(10, idle(60, { status: 'archived' }))).toBe(true);
    expect(worker(119, idle(120))).toBe(false);
    expect(worker(120, idle(119))).toBe(false);
    expect(worker(120, idle(120, { active_turn_pid: 123 }))).toBe(false);
    expect(worker(120, idle(120, { active_turn_started_at: NOW - M, last_turn_ended_at: NOW - 2 * M }))).toBe(false);
    expect(worker(120, idle(120))).toBe(true);
    // Worker with an open or unknown PR must wait for every PR to end even past 2 hours.
    expect(worker(180, idle(180), { prStates: [{ number: 12, state: 'OPEN' }] })).toBe(false);
    expect(worker(180, idle(180), { prStates: [{ number: 12, state: 'UNKNOWN' }] })).toBe(false);
    // Policy override above minimum is honored.
    expect(worker(120, idle(120), { policy: { workerFallbackMinutes: 240 } })).toBe(false);
    expect(worker(240, idle(240), { policy: { workerFallbackMinutes: 240 } })).toBe(true);
  });
  it('archives a worker without PR when its last assistant line is 【已收尾】 and it is idle 10 minutes (SC1)', () => {
    const idle = (minutes, fields = {}) => session({ orca_role: 'worker', updated_at: NOW - minutes * M,
      last_activity_at: NOW - minutes * M, last_turn_ended_at: NOW - minutes * M, active_turn_started_at: null, ...fields });
    expect(toGateDecision({ kind: 'worker', scheduleBound: false, prStates: [], closeout: true, session: idle(10), nowMs: NOW }))
      .toEqual({ archive: true, reason: 'Orca worker 已标记收尾' });
    expect(toGateDecision({ kind: 'worker', scheduleBound: false, prStates: [], closeout: true, session: idle(9), nowMs: NOW }).archive).toBe(false);
    expect(toGateDecision({ kind: 'worker', scheduleBound: false, prStates: [], closeout: true, session: idle(10, { active_turn_pid: 99 }), nowMs: NOW }).archive).toBe(false);
    expect(toGateDecision({ kind: 'worker', scheduleBound: false, prStates: [], closeout: true, workerBusy: true, session: idle(10), nowMs: NOW }).archive).toBe(false);
    expect(toGateDecision({ kind: 'worker', scheduleBound: false, prStates: [], closeout: false, session: idle(10), nowMs: NOW }).archive).toBe(false);
    expect(toGateDecision({ kind: 'worker', scheduleBound: false, prStates: [{ number: 12, state: 'OPEN' }], closeout: true, session: idle(120), nowMs: NOW }).archive).toBe(false);
    expect(hasCloseoutMarker('已完成\n【已收尾】\n')).toBe(true);
    expect(hasCloseoutMarker('【已收尾】\n还有后续')).toBe(false);
    expect(hasCloseoutMarker('> 【已收尾】')).toBe(false);
    expect(hasCloseoutMarker('```md\n【已收尾】')).toBe(false);
    expect(hasCloseoutMarker('```md\n【已收尾】\n```')).toBe(false);
  });
  it('lets a spawned, long-idle session through only when every PR has ended', () => {
    expect(toGateDecision({ scheduleBound: false, session: session(), kind: 'worker', prStates: merged, nowMs: NOW })).toMatchObject({ archive: true });
    expect(toGateDecision({ scheduleBound: false, session: session(), kind: 'dispatched', prStates: [{ number: 12, state: 'CLOSED' }, { number: 13, state: 'MERGED' }], nowMs: NOW }).archive).toBe(true);
  });
  for (const [name, args, reason] of [
    ['pinned', { session: session({ pinned_at: 1 }), kind: 'worker', prStates: merged }, '置顶会话由用户自己归档'],
    ['opened by the user', { session: session(), kind: 'user', prStates: merged }, '用户自己开的会话由用户自己归档'],
    ['partner session', { session: session({ source: 'bot' }), kind: 'dispatched', prStates: merged }, '伙伴会话归宿主管理'],
    ['bot linked', { session: session(), kind: 'dispatched', prStates: merged, botLinked: true }, '伙伴会话归宿主管理'],
    ['turn still running', { session: session({ active_turn_started_at: NOW - H, last_turn_ended_at: NOW - 2 * H }), kind: 'worker', prStates: merged }, '正在运行'],
    ['worker marked running', { session: session(), kind: 'worker', prStates: merged, workerBusy: true }, '正在运行'],
    ['stopped under 10 minutes', { session: session({ last_activity_at: NOW - 5 * 60000, updated_at: NOW - 5 * 60000, last_turn_ended_at: NOW - 5 * 60000 }), kind: 'worker', prStates: merged }, '不到 10 分钟'],
    ['no PR found', { session: session(), kind: 'worker', prStates: [] }, '查不到这个会话的 PR'],
    ['PR still open', { session: session(), kind: 'worker', prStates: [{ number: 12, state: 'MERGED' }, { number: 13, state: 'OPEN' }] }, 'PR 还开着：#13'],
    ['PR state unreadable', { session: session(), kind: 'worker', prStates: [{ number: 12, state: 'UNKNOWN' }] }, 'PR 状态读不到：#12'],
    ['already archived', { session: session({ status: 'archived' }), kind: 'worker', prStates: merged }, '已不是活动会话'],
  ]) {
    it(`keeps a session that is ${name}`, () => {
      const d = toGateDecision({ scheduleBound: false, nowMs: NOW, ...args });
      expect(d.archive).toBe(false);
      expect(d.reason).toContain(reason);
    });
  }
  it('treats missing timestamps as not idle rather than idle forever', () => {
    const d = toGateDecision({ scheduleBound: false, session: session({ last_activity_at: null, updated_at: null, last_turn_ended_at: null, active_turn_started_at: null }), kind: 'worker', prStates: merged, nowMs: NOW });
    expect(d).toMatchObject({ archive: false, reason: '才停了 0 分钟，不到 10 分钟' });
  });
  it('reads stake-out leads only from the lead fields of a registry record', () => {
    const record = { sessionId: 'lead-now', retiredSession: { sessionId: 'lead-old' }, predecessors: [{ sessionId: 'lead-first' }, {}],
      activeTask: { sessionId: 'task' }, lastException: { event: { sessionId: 'someone-else' } }, excludedThreads: { sessionId: 'excluded' } };
    expect(toWatchLeadIds(record)).toEqual(['lead-now', 'lead-old', 'lead-first']);
    expect(toWatchLeadIds(null)).toEqual([]);
  });
  it('only workers, dispatched sessions and stake-out leads count as not opened by the user', () => {
    expect(toSessionKind({ session: { orca_role: 'worker' } })).toBe('worker');
    expect(toSessionKind({ session: {}, origin: 'session' })).toBe('dispatched');
    expect(toSessionKind({ session: {}, watchLead: true })).toBe('watch-lead');
    expect(toSessionKind({ session: { orca_role: 'lead' }, origin: 'user' })).toBe('user');
  });
});

describe('filter command', () => {
  it('uses the five-minute window for a successful run with a Cindy silence receipt', () => {
    const ended = NOW - 6 * M;
    const receipt = JSON.stringify({ ok: true, data: { silenced: true, runId: 'run-ok' } });
    const f = fixture({ sessions: [session({ id: 'quiet' })], origins: { quiet: 'scheduler' },
      runs: [['run-ok', 'quiet', 'task', ended - M, ended, 'success']],
      messages: [['quiet', 'tool_result', null, ended - 1, receipt]] });
    const res = f.run(['list']);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toBe('ARCHIVE_SESSION|quiet|quiet|定时任务本轮已结束\n');
  });

  it('keeps failed runs in the notification window even when they have a silence receipt', () => {
    const ended = NOW - 6 * M;
    const receipt = JSON.stringify({ ok: true, data: { silenced: true, runId: 'run-fail' } });
    const f = fixture({ sessions: [session({ id: 'failed' })], origins: { failed: 'scheduler' },
      runs: [['run-fail', 'failed', 'task', ended - M, ended, 'failed']],
      messages: [['failed', 'tool_result', null, ended - 1, receipt],
        ['failed', 'tool_result', null, ended - 2, JSON.stringify({ silenced: true, runId: 'run-fail' })]] });
    const res = f.run(['list']);
    expect(res.status, res.stderr).toBe(2);
    expect(res.stdout).toBe('');
  });

  it('discovers candidates in the active database and checks bindings in both databases', () => {
    const ended = NOW - 8 * M;
    const active = fixture({ sessions: [session({ id: 'current' }), session({ id: 'bound-in-old' })],
      origins: { current: 'scheduler', 'bound-in-old': 'scheduler' },
      runs: [['r1', 'current', 'task', ended - M, ended, 'skipped'], ['r2', 'bound-in-old', 'task', ended - M, ended, 'skipped']] });
    const old = fixture({ sessions: [session({ id: 'old' })], origins: { old: 'scheduler' },
      runs: [['r3', 'old', 'task', ended - M, ended, 'skipped']], schedules: [['s1', 'bound-in-old', 'paused', 0]] });
    const res = active.run(['list'], '', { LETHE_CINDY_DB: `${active.db}${delimiter}${old.db}` });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout.trim()).toBe('ARCHIVE_SESSION|current|current|定时任务本轮已结束');
  });

  it.each([
    ['schedules table', 'DROP TABLE schedules;'],
    ['skip-log column', 'ALTER TABLE schedules DROP COLUMN skip_log_session_id;'],
    ['persistent-session column', 'ALTER TABLE schedules DROP COLUMN persistent_session;'],
  ])('fails closed when the %s cannot be checked', (_name, change) => {
    const f = fixture({ sessions: [session({ id: 'worker', orca_role: 'worker' })], refs: [['worker', 12]], prs: { 12: 'MERGED' } });
    execSql(f.db, change);
    const res = f.run(['filter'], 'ARCHIVE_SESSION|worker|worker\n');
    expect(res.status).toBe(1);
    expect(res.stdout).toBe('');
    expect(res.stderr).toContain('定时任务绑定');
    expect(f.calls()).toBe(0);
  });
  it('reports only candidates whose archiving was subsequently observed in the database', () => {
    const f = fixture({ sessions: [session({ id: 'done', status: 'archived' }), session({ id: 'waiting' }), session({ id: 'other', status: 'archived' })] });
    execSql(f.db, `ALTER TABLE sessions ADD COLUMN archived_at INTEGER;
      UPDATE sessions SET archived_at = ${NOW - M} WHERE status = 'archived';`);
    vi.stubEnv('LETHE_CINDY_DB', f.db);
    try {
      recordLocalArchiveCandidates(f.tmp, ['ARCHIVE_SESSION|done|done', 'ARCHIVE_SESSION|waiting|waiting'], NOW - 2 * M);
      expect(readObservedLocalArchives(f.tmp, NOW - 3 * M, NOW)).toEqual([
        { sessionId: 'done', title: 'done', archivedAt: new Date(NOW - M).toISOString() },
      ]);
      expect(readObservedLocalArchives(f.tmp, NOW - M, NOW)).toEqual([]);
    } finally { vi.unstubAllEnvs(); }
  });
  it('lists unbound scheduler rounds and closed-out dispatches without relying on worktree candidates', () => {
    const finished = NOW - 6 * M;
    const ids = ['quiet', 'unknown', 'bound', 'persistent', 'pinned', 'partner', 'busy', 'followup', 'marker', 'middle', 'quote', 'code', 'reply', 'user'];
    const scheduled = ids.slice(0, 8);
    const f = fixture({
      sessions: ids.map((id) => session({ id, orca_role: id === 'user' ? 'worker' : null,
        active_turn_pid: id === 'busy' ? 123 : 0, pinned_at: id === 'pinned' ? 1 : null })),
      origins: Object.fromEntries(ids.map((id) => [id, scheduled.includes(id) ? 'scheduler' : id === 'user' ? 'user' : 'session'])),
      linked: ['partner'],
      schedules: [['s1', 'bound', 'paused', 0], ['s2', null, 'paused', 1]],
      runs: scheduled.map((id) => [id + '-run', id, id === 'persistent' ? 's2' : 's1', finished - M, finished, id === 'unknown' ? 'success' : 'skipped']),
      messages: [
        ['followup', 'user', null, 3, '继续'],
        ['marker', 'assistant', null, 3, '已完成\n【已收尾】\n'],
        ['middle', 'assistant', null, 3, '【已收尾】\n还有工作'],
        ['quote', 'assistant', null, 3, '> 【已收尾】'],
        ['code', 'assistant', null, 3, '```md\n【已收尾】'],
        ['reply', 'assistant', null, 3, '【已收尾】'],
        ['reply', 'user', null, 4, '继续'],
      ],
    });
    const result = f.run(['list']);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim().split('\n')).toEqual([
      'ARCHIVE_SESSION|quiet|quiet|定时任务本轮已结束',
      'ARCHIVE_SESSION|marker|marker|派发会话已标记收尾',
    ]);
    expect(f.calls()).toBe(0);
  });
  it('keeps only the candidates the gate lets through and passes other lines unchanged', () => {
    const f = fixture({
      sessions: [session({ id: 'w1', orca_role: 'worker' }), session({ id: 'u1' }), session({ id: 'd1' }), session({ id: 'l1' }), session({ id: 'l2' }), session({ id: 'u2' }), session({ id: 'lead1' })],
      origins: { d1: 'session' },
      messages: [['d1', 'assistant', null, 2, 'done']],
      refs: [['d1', 13], ['lead1', 12], ['l1', 14], ['l2', 15], ['u1', 12], ['u2', 12]],
      workers: [['w1', 't1', 'idle']], teams: [['t1', 'lead1', 'completed']],
      prs: { 12: 'MERGED', 13: 'OPEN', 14: 'CLOSED', 15: 'OPEN' },
      watchLeads: [['l1', 14], ['l2', 15]],
    });
    const input = ['SESSIONS|active=6', 'ARCHIVE_SESSION|w1|Worker|worker 静置 3 小时', 'STALE_SESSION|u1|静置 8 天|我的会话', 'ARCHIVE_SESSION|d1|派发|PR 已合并', 'WATCH_LEADS|l1,l2,u2 待归档盯梢 lead'].join('\n');
    const result = f.run(['filter'], input);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim().split('\n')).toEqual(['SESSIONS|active=6', 'ARCHIVE_SESSION|w1|Worker|worker 静置 3 小时', 'WATCH_LEADS|l1 待归档盯梢 lead']);
    expect(result.stderr).toContain('ARCHIVE_GATE|跳过|u1|用户自己开的会话由用户自己归档');
    expect(result.stderr).toContain('ARCHIVE_GATE|跳过|d1|PR 还开着：#13');
    expect(result.stderr).toContain('ARCHIVE_GATE|跳过|l2|PR 还开着：#15');
    // 出现在盯梢名单里但不在盯梢登记册里的会话，仍按用户自己开的处理。
    expect(result.stderr).toContain('ARCHIVE_GATE|跳过|u2|用户自己开的会话由用户自己归档');
  });
  // lethe#9：国际版电脑上，换版前的会话只在停写的旧库里，换版后的在新库里；两个库都要查。
  it('judges sessions from every Cindy profile database, preferring the database in use', () => {
    const legacy = fixture({ sessions: [session({ id: 'w1', orca_role: 'worker' }), session({ id: 'w2', orca_role: 'worker' })], refs: [['w1', 12], ['w2', 13]],
      workers: [['w1', 't1', 'idle'], ['w2', 't1', 'idle']], prs: { 12: 'MERGED', 13: 'MERGED', 14: 'MERGED' } });
    // w2 在两个库里都有：正在用的库说它还在跑（pinned），以正在用的库为准。
    const current = fixture({ sessions: [session({ id: 'g1', orca_role: 'worker' }), session({ id: 'w2', orca_role: 'worker', pinned_at: 1 })], refs: [['g1', 14]], workers: [['g1', 't2', 'idle']] });
    const input = ['ARCHIVE_SESSION|w1|Worker|旧库', 'ARCHIVE_SESSION|w2|Worker|两库都有', 'ARCHIVE_SESSION|g1|Worker|新库'].join('\n');
    const result = legacy.run(['filter'], input, { LETHE_CINDY_DB: `${current.db}${delimiter}${legacy.db}` });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim().split('\n')).toEqual(['ARCHIVE_SESSION|w1|Worker|旧库', 'ARCHIVE_SESSION|g1|Worker|新库']);
    expect(result.stderr).toContain('ARCHIVE_GATE|跳过|w2|置顶会话由用户自己归档');
  });
  it('keeps everything when GitHub cannot be reached', () => {
    const f = fixture({ sessions: [session({ id: 'w1', orca_role: 'worker' })], refs: [['w1', 12]], workers: [['w1', 't1', 'idle']], ghFails: true });
    const result = f.run(['filter'], 'ARCHIVE_SESSION|w1|Worker|worker 静置 3 小时\n');
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('PR 状态读不到：#12');
  });
  it('drops every candidate and exits 1 when the session database cannot be read', () => {
    const f = fixture({ sessions: [] });
    const result = spawnSync(process.execPath, [SCRIPT, 'filter'], { input: 'NOTE|keep me\nARCHIVE_SESSION|w1|x|y\n', encoding: 'utf8', env: { ...process.env, LETHE_CINDY_DB: '/nonexistent/cindy.db' } });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('NOTE|keep me\n');
    expect(result.stderr).toContain('ARCHIVE_GATE|失败');
    expect(f.calls()).toBe(0);
  });
  it('caches finished PR states so the 2-minute hook does not ask GitHub every time', () => {
    const f = fixture({ sessions: [session({ id: 'w1', orca_role: 'worker' })], refs: [['w1', 12]], workers: [['w1', 't1', 'idle']], prs: { 12: 'MERGED' } });
    f.run(['filter'], 'ARCHIVE_SESSION|w1|a|b\n');
    f.run(['filter'], 'ARCHIVE_SESSION|w1|a|b\n');
    expect(f.calls()).toBe(1);
  });
  it('never caches a closed PR, because it can be reopened', () => {
    const f = fixture({ sessions: [session({ id: 'd1' })], origins: { d1: 'session' }, messages: [['d1', 'assistant', null, 2, 'done']], refs: [['d1', 14]], prs: { 14: 'CLOSED' } });
    f.run(['filter'], 'ARCHIVE_SESSION|d1|a|b\n');
    f.run(['filter'], 'ARCHIVE_SESSION|d1|a|b\n');
    expect(f.calls()).toBe(2);
  });
  it('filterLines leaves non-candidate output alone when there is nothing to judge', () => {
    expect(filterLines(['WATCH_DONE|已清 0', 'PERF_ALERT'], () => { throw new Error('should not be called'); })).toEqual({ kept: ['WATCH_DONE|已清 0', 'PERF_ALERT'], skipped: [] });
  });
});

describe('fleet archive gate contract (#23)', () => {
  it('returns the same decisions as local list and keeps protected sessions out (SC2, SC3)', () => {
    const ended = NOW - 40 * M;
    const dispatched = ['done', 'running', 'pinned', 'bot', 'linked', 'bound'];
    const f = fixture({
      sessions: [...dispatched.map((id) => session({ id,
        active_turn_pid: id === 'running' ? 42 : 0,
        pinned_at: id === 'pinned' ? NOW : null,
        source: id === 'bot' ? 'bot' : 'desktop',
      })), session({ id: 'scheduled' }), session({ id: 'user', orca_role: 'worker' })],
      origins: { ...Object.fromEntries(dispatched.map((id) => [id, 'session'])), scheduled: 'scheduler', user: 'user' },
      messages: dispatched.map((id) => [id, 'assistant', null, 2, 'done']),
      schedules: [['paused', 'bound', 'paused', 0]],
      runs: [['run', 'scheduled', 'another-task', ended - M, ended, 'skipped']],
      refs: [...dispatched, 'user'].map((id) => [id, 14]),
      linked: ['linked'],
      prs: { 14: 'CLOSED' },
    });
    const cachePath = join(f.tmp, 'cache.json');
    const cache = JSON.stringify({ 'org/repo#14': { state: 'OPEN', at: NOW } });
    writeFileSync(cachePath, cache);
    const local = f.run(['list']);
    const localCalls = f.calls();
    const remote = f.run(['list', '--json']);
    expect(local.status, local.stderr).toBe(0);
    expect(remote.status, remote.stderr).toBe(0);
    const expected = [
      'ARCHIVE_SESSION|done|done|PR 已结束：#14',
      'ARCHIVE_SESSION|scheduled|scheduled|定时任务本轮已结束',
    ];
    expect(local.stdout.trim().split('\n').sort()).toEqual(expected);
    expect(JSON.parse(remote.stdout)).toEqual({ version: 1, lines: local.stdout.trim().split('\n') });
    expect(localCalls).toBeGreaterThan(0);
    expect(f.calls()).toBe(2 * localCalls);
    expect(readFileSync(cachePath, 'utf8')).toBe(cache);
    const deferred = f.run(['list', '--json', 'e30', '--defer-prs']);
    expect(deferred.status, deferred.stderr).toBe(0);
    expect(JSON.parse(deferred.stdout)).toEqual({
      version: 2,
      lines: [expected[1]],
      pending: [{ line: expected[0], refs: [{ slug: 'org/repo', number: 14 }] }],
      orcaOrphans: [],
      orcaNeedsLeadArchive: [],
      staleUserSessions: { count: 0, sample: [] },
    });
    expect(f.calls()).toBe(2 * localCalls);
  });

  it('returns an empty fleet list for reopened and unknown PRs', () => {
    const f = fixture({ sessions: [session({ id: 'reopened' }), session({ id: 'unknown' }), session({ id: 'new-ref' })],
      origins: { reopened: 'session', unknown: 'session', 'new-ref': 'session' },
      messages: [['reopened', 'assistant', null, 2, 'done'], ['unknown', 'assistant', null, 2, 'done'], ['new-ref', 'assistant', null, 2, 'done']],
      refs: [['reopened', 14], ['unknown', 99], ['new-ref', 14], ['new-ref', 100]], prs: { 14: 'OPEN', 100: 'CLOSED' } });
    const local = f.run(['list']);
    const remote = f.run(['list', '--json']);
    expect(local.status).toBe(2);
    expect(local.stdout).toBe('');
    expect(remote.status, remote.stderr).toBe(0);
    expect(JSON.parse(remote.stdout)).toEqual({ version: 1, lines: [] });
    expect(f.calls()).toBeGreaterThan(0);
    expect(existsSync(join(f.tmp, 'cache.json'))).toBe(false);
  });
});

describe('two-minute archive hook', () => {
  it('runs the legacy worktree check and merges its output with session candidates', () => {
    const run = vi.fn(() => ({ status: 0, stdout: 'WATCH_LEADS|lead waiting\n' }));
    const line = 'ARCHIVE_SESSION|current|candidate|settled';
    const stateDir = temporaryDirectory();
    expect(runSessionArchiveHook({ legacyHook: 'legacy', list: () => [line], run, stateDir, nowMs: NOW }))
      .toMatchObject({ status: 0, stdout: `WATCH_LEADS|lead waiting\n${line}\n` });
    expect(run).toHaveBeenCalledWith(process.execPath, ['legacy'], expect.any(Object));
  });

  it('backs off a session the host did not archive while continuing the legacy check', () => {
    const run = vi.fn(() => ({ status: 0, stdout: 'ARCHIVE_SESSION|retry|candidate|settled\n' }));
    const stateDir = temporaryDirectory();
    const check = (nowMs) => runSessionArchiveHook({ legacyHook: 'legacy', list: () => [], run, stateDir, nowMs });
    expect(check(NOW)).toMatchObject({ status: 0, stdout: 'ARCHIVE_SESSION|retry|candidate|settled\n' });
    expect(check(NOW + 2 * M)).toMatchObject({ status: 2, stdout: '' });
    expect(check(NOW + 30 * M)).toMatchObject({ status: 0, stdout: 'ARCHIVE_SESSION|retry|candidate|settled\n' });
    expect(run).toHaveBeenCalledTimes(3);
  });

  it('wakes the two-minute hook when archived sessions still have no-PR branches to clean, and fails closed on read errors', () => {
    const run = vi.fn(() => ({ status: 2, stdout: 'CINDY_PRECHECK_OK\n' }));
    const stateDir = temporaryDirectory();
    expect(runSessionArchiveHook({
      legacyHook: 'legacy',
      list: () => [],
      listArchivedCleanups: () => ['ARCHIVED_BRANCH|lethe|cindy/noble-borg|direct'],
      run,
      stateDir,
      nowMs: NOW,
    })).toMatchObject({
      status: 0,
      stdout: 'CINDY_PRECHECK_OK\nARCHIVED_BRANCH|lethe|cindy/noble-borg|direct\n',
    });

    expect(runSessionArchiveHook({
      legacyHook: 'legacy',
      list: () => [],
      listArchivedCleanups: () => { throw new Error('本机会话记录读不到'); },
      run,
      stateDir,
      nowMs: NOW,
    })).toMatchObject({
      status: 1,
      stderr: expect.stringContaining('已归档会话分支前置检查失败'),
    });
  });
});

// 2026-11-10 用户定：盯梢一个任务一个会话，做完的旧会话要让伙伴自动归档。
describe('stake-out sessions', () => {
  it('judges a stake-out session by the PR the stake-out opened it for, not by other PRs it mentioned', () => {
    const f = fixture({
      sessions: [session({ id: 'l3' }), session({ id: 'l4' })],
      refs: [['l3', 21]], // l3 聊天里提到过一个还开着的 PR；l4 自己一条 PR 记录都没有
      prs: { 20: 'MERGED', 21: 'OPEN' },
      watchLeads: [['l3', 20], ['l4', 20]],
    });
    const result = f.run(['filter'], 'WATCH_LEADS|l3,l4 待归档盯梢 lead\n');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe('WATCH_LEADS|l3,l4 待归档盯梢 lead');
  });
  it('counts sessions in the stake-out retired list as opened by the stake-out', () => {
    const f = fixture({
      sessions: [session({ id: 'r1' }), session({ id: 'r2' }), session({ id: 'u3' })],
      prs: { 22: 'MERGED', 23: 'OPEN' },
      // 没有会话 id、只有标题的条目不认。
      watchRetired: [{ sessionId: 'r1', number: 22 }, { sessionId: 'r2', number: 23 }, { number: 22, title: '更新日志 PR #22 处理审查意见' }],
    });
    const result = f.run(['filter'], 'WATCH_LEADS|r1,r2,u3 待归档盯梢 lead\n');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe('WATCH_LEADS|r1 待归档盯梢 lead');
    expect(result.stderr).toContain('ARCHIVE_GATE|跳过|r2|PR 还开着：#23');
    expect(result.stderr).toContain('ARCHIVE_GATE|跳过|u3|用户自己开的会话由用户自己归档');
  });
  it('archives a retired stake-out session once a newer session for the same PR takes over, even while the PR is open', () => {
    const f = fixture({
      sessions: [
        session({ id: 'old1', created_at: NOW - 8 * H, active_turn_started_at: NOW - 7 * H, last_turn_ended_at: NOW - 6 * H, last_activity_at: NOW - 6 * H, updated_at: NOW - 6 * H }),
        session({ id: 'new1', created_at: NOW - 5 * H, active_turn_started_at: NOW - 4 * H, last_turn_ended_at: NOW - 3 * H, last_activity_at: NOW - 3 * H, updated_at: NOW - 3 * H }),
      ],
      prs: { 24: 'OPEN' },
      watchRetired: [{ sessionId: 'old1', number: 24 }, { sessionId: 'new1', number: 24 }],
    });
    const result = f.run(['check', 'old1', 'new1']);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('放行|old1|盯梢已退役且被新会话取代');
    expect(result.stdout).toContain('跳过|new1|PR 还开着：#24');
  });
  it('keeps stake-out sessions when the repository of the stake-out cannot be identified', () => {
    const f = fixture({ sessions: [session({ id: 'r1' })], prs: { 22: 'MERGED' }, watchRetired: [{ sessionId: 'r1', number: 22 }], watchRemote: null });
    expect(f.run(['check', 'r1']).stdout).toContain('跳过|r1|PR 状态读不到：#22');
    expect(f.calls()).toBe(0);
  });
  it('lets nothing through when a stake-out record cannot be read, even sessions whose own PRs have ended', () => {
    // d1 是派发会话，自己记录的 PR 已合并；名单坏了就无法确认它是不是盯梢负责的、PR 还开着的会话。
    const f = fixture({ sessions: [session({ id: 'd1' })], origins: { d1: 'session' }, refs: [['d1', 12]], prs: { 12: 'MERGED' }, watchRetired: '{not json' });
    const result = f.run(['filter'], 'NOTE|keep me\nARCHIVE_SESSION|d1|派发|PR 已合并\n');
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('NOTE|keep me\n');
    expect(result.stderr).toContain('ARCHIVE_GATE|失败|盯梢记录读不到');
    const check = f.run(['check', 'd1']);
    expect(check.status).toBe(1);
    expect(check.stdout).toBe('');
  });
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('lets nothing through when the stake-out state folder cannot be opened', () => {
    const f = fixture({ sessions: [session({ id: 'd1' })], origins: { d1: 'session' }, refs: [['d1', 12]], prs: { 12: 'MERGED' }, watchRetired: [{ sessionId: 'd1', number: 13 }] });
    const state = join(f.home, 'state');
    chmodSync(state, 0o000);
    try {
      const result = f.run(['filter'], 'ARCHIVE_SESSION|d1|派发|PR 已合并\n');
      expect(result.status).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('ARCHIVE_GATE|失败|盯梢记录读不到');
    } finally { chmodSync(state, 0o755); }
  });
  it('keeps an unidentifiable record blocking even when another stake-out records the same session', () => {
    const homes = ['https://github.com/org/repo.git', null].map((remote) => {
      const home = realpathSync(mkdtempSync(join(tmpdir(), 'lethe-watch-'))); roots.push(home);
      execFileSync('git', ['init', '-q', home]);
      if (remote) execFileSync('git', ['-C', home, 'remote', 'add', 'origin', remote]);
      mkdirSync(join(home, 'state'));
      writeFileSync(join(home, 'state', 'retired-sessions.json'), JSON.stringify({ version: 1, sessions: [{ sessionId: 'x1', number: remote ? 31 : 30 }] }));
      return home;
    });
    expect([...selectWatchSessions(homes).get('x1').values()]).toEqual([{ slug: 'org/repo', number: 31 }, { slug: null, number: 30 }]);
  });
  it('never lets a stake-out list override a first message marked as opened by the user', () => {
    expect(toSessionKind({ session: {}, origin: 'user', watchLead: true })).toBe('user');
  });
  it('reads the owner/repo of the stake-out from its git remote, only for github.com itself', () => {
    expect(toRepoSlug('https://github.com/xindong/mivo-canvas-plugin.git\n')).toBe('xindong/mivo-canvas-plugin');
    expect(toRepoSlug('git@github.com:makecindy/cindy.git')).toBe('makecindy/cindy');
    expect(toRepoSlug('ssh://git@github.com/org/repo')).toBe('org/repo');
    expect(toRepoSlug('https://gitlab.example.com/a/b.git')).toBe(null);
    expect(toRepoSlug('git@fakegithub.com:owner/repo.git')).toBe(null);
    expect(toRepoSlug('https://evil.example/path/github.com/owner/repo')).toBe(null);
    expect(toRepoSlug('')).toBe(null);
  });
});

describe('worker closeout, fallback, and node:sqlite fallback (#25)', () => {
  it('enforces worker closeout rules and keeps protected workers out (SC1, SC3)', () => {
    const idle = (id, minutes, fields = {}) => session({
      id, orca_role: 'worker',
      updated_at: NOW - minutes * M, last_activity_at: NOW - minutes * M,
      last_turn_ended_at: NOW - minutes * M, active_turn_started_at: null, ...fields,
    });
    const leadIdle = session({
      id: 'lead-idle', orca_role: 'lead',
      updated_at: NOW - 130 * M, last_activity_at: NOW - 130 * M,
      last_turn_ended_at: NOW - 130 * M, active_turn_started_at: null,
    });
    const leadFresh = session({
      id: 'lead-fresh', orca_role: 'lead',
      updated_at: NOW - 30 * M, last_activity_at: NOW - 30 * M,
      last_turn_ended_at: NOW - 30 * M, active_turn_started_at: null,
    });
    const f = fixture({
      sessions: [
        leadIdle,
        leadFresh,
        idle('w-closeout', 15),
        idle('w-closeout-fresh', 9),
        idle('w-middle', 15),
        idle('w-quote', 15),
        idle('w-code', 15),
        idle('w-reply', 15),
        idle('w-fallback', 130),
        idle('w-fallback-short', 110),
        idle('w-running-pid', 130, { active_turn_pid: 42 }),
        idle('w-running-turn', 130, { active_turn_started_at: NOW - M, last_turn_ended_at: NOW - 2 * M }),
        idle('w-busy', 130),
        idle('w-pinned', 130, { pinned_at: NOW }),
        idle('w-bot', 130, { source: 'bot' }),
        idle('w-bot-linked', 130),
        idle('w-sched-bound', 130),
        idle('w-sched-persistent', 130),
        idle('w-user', 130),
      ],
      origins: { 'w-user': 'user' },
      workers: [
        ['w-closeout', 't-fresh', 'idle'],
        ['w-closeout-fresh', 't-fresh', 'idle'],
        ['w-middle', 't-fresh', 'idle'],
        ['w-quote', 't-fresh', 'idle'],
        ['w-code', 't-fresh', 'idle'],
        ['w-reply', 't-fresh', 'idle'],
        ['w-fallback', 't-idle', 'idle'],
        ['w-fallback-short', 't-idle', 'idle'],
        ['w-running-pid', 't-idle', 'idle'],
        ['w-running-turn', 't-idle', 'idle'],
        ['w-busy', 't-idle', 'running'],
        ['w-pinned', 't-idle', 'idle'],
        ['w-bot', 't-idle', 'idle'],
        ['w-bot-linked', 't-idle', 'idle'],
        ['w-sched-bound', 't-idle', 'idle'],
        ['w-sched-persistent', 't-idle', 'idle'],
        ['w-user', 't-idle', 'idle'],
      ],
      teams: [['t-idle', 'lead-idle', 'completed'], ['t-fresh', 'lead-fresh', 'completed']],
      linked: ['w-bot-linked'],
      schedules: [['sched-1', 'w-sched-bound', 'paused', 0], ['sched-2', null, 'paused', 1]],
      runs: [['run-p', 'w-sched-persistent', 'sched-2', NOW - 140 * M, NOW - 135 * M, 'skipped']],
      messages: [
        ['w-closeout', 'assistant', null, 3, '已完成\n【已收尾】\n'],
        ['w-closeout-fresh', 'assistant', null, 3, '已完成\n【已收尾】\n'],
        ['w-middle', 'assistant', null, 3, '【已收尾】\n还有工作'],
        ['w-quote', 'assistant', null, 3, '> 【已收尾】'],
        ['w-code', 'assistant', null, 3, '```md\n【已收尾】'],
        ['w-reply', 'assistant', null, 3, '【已收尾】'],
        ['w-reply', 'user', null, 4, '继续'],
        ['w-running-pid', 'assistant', null, 3, '【已收尾】'],
        ['w-running-turn', 'assistant', null, 3, '【已收尾】'],
        ['w-busy', 'assistant', null, 3, '【已收尾】'],
        ['w-pinned', 'assistant', null, 3, '【已收尾】'],
        ['w-bot', 'assistant', null, 3, '【已收尾】'],
        ['w-bot-linked', 'assistant', null, 3, '【已收尾】'],
        ['w-sched-bound', 'assistant', null, 3, '【已收尾】'],
        ['w-sched-persistent', 'assistant', null, 3, '【已收尾】'],
        ['w-user', 'assistant', null, 3, '【已收尾】'],
      ],
    });
    const res = f.run(['list']);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout.trim().split('\n').sort()).toEqual([
      'ARCHIVE_SESSION|w-closeout|w-closeout|Orca worker 已标记收尾',
      'ARCHIVE_SESSION|w-fallback|w-fallback|Orca lead 与 worker 均已达到无 PR 空闲门槛',
    ]);
  });

  it('produces identical list --json --defer-prs output via node:sqlite when sqlite3 CLI is absent (SC4)', () => {
    const ended = NOW - 40 * M;
    const idle = (id, minutes, fields = {}) => session({
      id,
      updated_at: NOW - minutes * M, last_activity_at: NOW - minutes * M,
      last_turn_ended_at: NOW - minutes * M, active_turn_started_at: null, ...fields,
    });
    const f = fixture({
      sessions: [
        idle('lead-idle', 130, { orca_role: 'lead' }),
        idle('lead-pr', 30, { orca_role: 'lead' }),
        idle('w-closeout', 15, { orca_role: 'worker' }),
        idle('w-closeout-with-pr', 15, { orca_role: 'worker' }),
        idle('w-fallback', 130, { orca_role: 'worker' }),
        idle('w-pr', 20, { orca_role: 'worker' }),
        idle('w-pinned', 130, { orca_role: 'worker', pinned_at: NOW }),
        idle('d-closeout', 15),
        idle('d-pr', 20),
        idle('sched-quiet', 40),
        idle('user-own', 200),
      ],
      origins: { 'd-closeout': 'session', 'd-pr': 'session', 'sched-quiet': 'scheduler', 'user-own': 'user' },
      workers: [
        ['w-closeout', 't-idle', 'idle'],
        ['w-closeout-with-pr', 't-pr', 'idle'],
        ['w-fallback', 't-idle', 'idle'],
        ['w-pr', 't-pr', 'idle'],
        ['w-pinned', 't-idle', 'idle'],
      ],
      teams: [['t-idle', 'lead-idle', 'completed'], ['t-pr', 'lead-pr', 'completed']],
      refs: [['d-pr', 14], ['lead-pr', 15]],
      runs: [['r-quiet', 'sched-quiet', 'task', ended - M, ended, 'skipped']],
      messages: [
        ['w-closeout', 'assistant', null, 3, '【已收尾】'],
        ['w-closeout-with-pr', 'assistant', null, 3, '【已收尾】'],
        ['d-closeout', 'assistant', null, 3, '【已收尾】'],
        ['d-pr', 'assistant', null, 2, 'done'],
      ],
    });
    const emptyBin = join(f.tmp, 'no-sqlite-bin');
    mkdirSync(emptyBin);
    const noWatch = join(f.tmp, 'no-watch-home');
    const policyArg = Buffer.from(JSON.stringify({ workerFallbackMinutes: 120 })).toString('base64url');
    const viaNodeSqlite = f.run(['list', '--json', policyArg, '--defer-prs'], '', {
      PATH: emptyBin,
      LETHE_WATCH_HOMES: noWatch,
    });
    expect(viaNodeSqlite.status, viaNodeSqlite.stderr).toBe(0);
    const parsedFallback = JSON.parse(viaNodeSqlite.stdout);
    expect(parsedFallback.version).toBe(2);
    expect([...parsedFallback.lines].sort()).toEqual([
      'ARCHIVE_SESSION|d-closeout|d-closeout|派发会话已标记收尾',
      'ARCHIVE_SESSION|sched-quiet|sched-quiet|定时任务本轮已结束',
      'ARCHIVE_SESSION|w-closeout|w-closeout|Orca worker 已标记收尾',
      'ARCHIVE_SESSION|w-fallback|w-fallback|Orca lead 与 worker 均已达到无 PR 空闲门槛',
    ]);
    expect([...parsedFallback.pending].sort((a, b) => a.line.localeCompare(b.line))).toEqual([
      { line: 'ARCHIVE_SESSION|d-pr|d-pr|PR 已结束：#14', refs: [{ slug: 'org/repo', number: 14 }] },
      { line: 'ARCHIVE_SESSION|w-closeout-with-pr|w-closeout-with-pr|PR 已结束：#15', refs: [{ slug: 'org/repo', number: 15 }] },
      { line: 'ARCHIVE_SESSION|w-pr|w-pr|PR 已结束：#15', refs: [{ slug: 'org/repo', number: 15 }] },
    ]);
    if (HAS_SQLITE_CLI) {
      const viaCli = f.run(['list', '--json', policyArg, '--defer-prs'], '', { LETHE_WATCH_HOMES: noWatch });
      expect(viaCli.status, viaCli.stderr).toBe(0);
      expect(JSON.parse(viaCli.stdout)).toEqual(parsedFallback);
    }
  });

  it('keeps the database read-only and skips a failing device without exiting 1 in node:sqlite mode (SC5)', async () => {
    const f = fixture({
      sessions: [session({ id: 'w1', orca_role: 'worker' })],
      messages: [['w1', 'assistant', null, 3, '【已收尾】']],
    });
    const dbDir = join(f.tmp, 'ro-check');
    mkdirSync(dbDir);
    const dbCopy = join(dbDir, 'cindy.db');
    writeFileSync(dbCopy, readFileSync(f.db));
    const beforeBytes = readFileSync(dbCopy);
    const beforeMtime = statSync(dbCopy).mtimeMs;
    const beforeEntries = new Set(readdirSync(dbDir));
    const emptyBin = join(f.tmp, 'empty-bin');
    mkdirSync(emptyBin);
    const noWatch = join(f.tmp, 'no-watch');

    const okRun = f.run(['list', '--json', 'e30', '--defer-prs'], '', {
      PATH: emptyBin,
      LETHE_CINDY_DB: dbCopy,
      LETHE_WATCH_HOMES: noWatch,
    });
    expect(okRun.status, okRun.stderr).toBe(0);
    expect(JSON.parse(okRun.stdout)).toEqual({
      version: 2,
      lines: ['ARCHIVE_SESSION|w1|w1|Orca worker 已标记收尾'],
      pending: [],
      orcaOrphans: [],
      orcaNeedsLeadArchive: [],
      staleUserSessions: { count: 0, sample: [] },
    });
    expect(readFileSync(dbCopy).equals(beforeBytes)).toBe(true);
    expect(statSync(dbCopy).mtimeMs).toBe(beforeMtime);
    const allowedExtra = new Set([`${basename(dbCopy)}-wal`, `${basename(dbCopy)}-shm`]);
    for (const entry of readdirSync(dbDir)) {
      expect(beforeEntries.has(entry) || allowedExtra.has(entry)).toBe(true);
    }

    // Missing DB and corrupt DB must not create files, must fail archive-gate cleanly, and runArchiveList skips the device without exit 1.
    const missingDb = join(dbDir, 'does-not-exist.db');
    const corruptDb = join(dbDir, 'corrupt.db');
    writeFileSync(corruptDb, 'not a sqlite file');
    for (const badDb of [missingDb, corruptDb]) {
      const badRun = f.run(['list', '--json', 'e30', '--defer-prs'], '', {
        PATH: emptyBin,
        LETHE_CINDY_DB: badDb,
        LETHE_WATCH_HOMES: noWatch,
      });
      expect(badRun.status).toBe(1);
      expect(badRun.stdout).toBe('');
      expect(badRun.stderr).toContain('archive-gate: 会话库读不到：');
      expect(badRun.stderr).not.toContain('ExperimentalWarning');
      expect(badRun.stderr).not.toContain('ENOENT');

      const stateDir = join(f.tmp, `state-${basename(badDb)}`);
      mkdirSync(stateDir, { recursive: true });
      const winDev = { id: 'praise-playstation', os: 'win32', cindyDeviceId: 'DEV-WIN', agentScript: 'D:/x/lethe-agent.mjs' };
      const macDev = { id: 'm4-pro', os: 'darwin', cindyDeviceId: 'DEV-M4', agentScript: '/x/lethe-agent.mjs' };
      const solo = await runArchiveList({
        config: { stateDir, workstations: [winDev] },
        nowMs: NOW,
        adapters: { selfId: 'm4-pro', runGate: () => ({ ok: false, stdout: badRun.stdout, stderr: badRun.stderr }) },
      });
      expect(solo.exitCode).toBe(2);
      expect(solo.lines).toEqual([]);
      expect(solo.notes).toHaveLength(1);
      expect(solo.notes[0]).toContain('praise-playstation 会话归档检查失败：archive-gate: 会话库读不到：');

      const mixed = await runArchiveList({
        config: { stateDir: join(f.tmp, `state-mixed-${basename(badDb)}`), workstations: [winDev, macDev] },
        nowMs: NOW,
        adapters: {
          selfId: 'm4-pro',
          runGate: (dev) => dev === winDev
            ? { ok: false, stdout: badRun.stdout, stderr: badRun.stderr }
            : { ok: true, stdout: JSON.stringify({ version: 2, lines: ['ARCHIVE_SESSION|ok1|Done|Orca worker 已标记收尾'], pending: [] }) },
        },
      });
      expect(mixed.exitCode).toBe(0);
      expect(mixed.lines).toEqual(['ARCHIVE_SESSION|ok1|m4-pro|Done|Orca worker 已标记收尾']);
      expect(mixed.notes).toHaveLength(1);
    }
    expect(existsSync(missingDb)).toBe(false);
  });

  describe('shared read-only sqlite opener (#33)', () => {
    const WAL_GATE_DDL = `
      PRAGMA journal_mode = WAL;
      CREATE TABLE sessions (id TEXT, status TEXT, source TEXT, orca_role TEXT, pinned_at INTEGER, active_turn_started_at INTEGER, active_turn_pid INTEGER, last_turn_ended_at INTEGER, last_activity_at INTEGER, updated_at INTEGER, created_at INTEGER, title TEXT);
      CREATE TABLE messages (session_id TEXT, role TEXT, agent_meta TEXT, created_at INTEGER, content TEXT);
      CREATE TABLE schedules (id TEXT, target_session_id TEXT, status TEXT, persistent_session INTEGER, skip_log_session_id TEXT);
      CREATE TABLE schedule_runs (id TEXT, session_id TEXT, schedule_id TEXT, fired_at INTEGER, finished_at INTEGER, status TEXT);
      CREATE TABLE session_pr_refs (session_id TEXT, owner TEXT, repo TEXT, pr_number INTEGER, removed_at INTEGER);
      CREATE TABLE orca_workers (session_id TEXT, team_id TEXT, status TEXT);
      CREATE TABLE orca_teams (id TEXT, lead_session_id TEXT, status TEXT);
      CREATE TABLE bot_session_links (session_id TEXT);
      CREATE TABLE agent_input_queue_snapshots (session_id TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at INTEGER NOT NULL);
    `;

    function insertWorkerSql(id) {
      const s = session({ id, orca_role: 'worker' });
      const q = (v) => (v == null ? 'NULL' : typeof v === 'number' ? String(v) : `'${String(v).replace(/'/g, "''")}'`);
      return [
        `INSERT INTO sessions VALUES (${[s.id, s.status, s.source, s.orca_role, s.pinned_at, s.active_turn_started_at, s.active_turn_pid, s.last_turn_ended_at, s.last_activity_at, s.updated_at, s.created_at, s.id].map(q).join(', ')});`,
        `INSERT INTO messages VALUES (${q(id)}, 'assistant', NULL, 3, '【已收尾】');`,
      ].join('\n');
    }

    function runGate(dbPath, { forceNodeSqlite = false } = {}) {
      const env = { ...process.env };
      const noWatch = join(temporaryDirectory(), 'no-watch');
      const cachePath = join(temporaryDirectory(), 'cache.json');
      if (forceNodeSqlite) {
        const emptyBin = join(temporaryDirectory(), 'empty-bin');
        mkdirSync(emptyBin, { recursive: true });
        for (const key of Object.keys(env)) {
          if (key.toLowerCase() === 'path') delete env[key];
        }
        env.PATH = emptyBin;
      }
      return spawnSync(process.execPath, [SCRIPT, 'list', '--json', 'e30', '--defer-prs'], {
        encoding: 'utf8',
        env: { ...env, LETHE_CINDY_DB: dbPath, LETHE_GATE_CACHE: cachePath, LETHE_WATCH_HOMES: noWatch },
      });
    }

    function createClosedWalGateDb(dir, name = 'cindy.db') {
      mkdirSync(dir, { recursive: true });
      const dbPath = join(dir, name);
      const handle = new DatabaseSync(dbPath);
      try {
        handle.exec(WAL_GATE_DDL);
        handle.exec(insertWorkerSql('w-base'));
        handle.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      } finally {
        handle.close();
      }
      expect(readdirSync(dir)).toEqual([name]);
      return dbPath;
    }

    it('SC1: reads a closed WAL database without leaving -wal or -shm sidecars in both CLI and node:sqlite paths', () => {
      const expected = ['ARCHIVE_SESSION|w-base|w-base|Orca worker 已标记收尾'];

      const nodeDir = join(temporaryDirectory(), 'wal-closed-node');
      const nodeDb = createClosedWalGateDb(nodeDir);
      const viaNode = runGate(nodeDb, { forceNodeSqlite: true });
      expect(viaNode.status, viaNode.stderr).toBe(0);
      expect(JSON.parse(viaNode.stdout).lines).toEqual(expected);
      expect(readdirSync(nodeDir)).toEqual(['cindy.db']);

      if (HAS_SQLITE_CLI) {
        const cliDir = join(temporaryDirectory(), 'wal-closed-cli');
        const cliDb = createClosedWalGateDb(cliDir);
        const viaCli = runGate(cliDb, { forceNodeSqlite: false });
        expect(viaCli.status, viaCli.stderr).toBe(0);
        expect(JSON.parse(viaCli.stdout).lines).toEqual(expected);
        expect(readdirSync(cliDir)).toEqual(['cindy.db']);
      }
    });

    it('SC2: reads newly committed rows from an active non-empty -wal before checkpoint in both CLI and node:sqlite paths', () => {
      const dbDir = join(temporaryDirectory(), 'wal-active');
      mkdirSync(dbDir, { recursive: true });
      const dbPath = join(dbDir, 'cindy.db');
      const writer = new DatabaseSync(dbPath);
      try {
        writer.exec(WAL_GATE_DDL);
        writer.exec(insertWorkerSql('w-base'));
        writer.exec('PRAGMA wal_checkpoint(TRUNCATE);');
        writer.exec('PRAGMA wal_autocheckpoint = 0;');
        writer.exec(insertWorkerSql('w-wal-live'));
        expect(statSync(`${dbPath}-wal`).size).toBeGreaterThan(0);
        expect(existsSync(`${dbPath}-shm`)).toBe(true);

        const expected = [
          'ARCHIVE_SESSION|w-base|w-base|Orca worker 已标记收尾',
          'ARCHIVE_SESSION|w-wal-live|w-wal-live|Orca worker 已标记收尾',
        ];
        const viaNode = runGate(dbPath, { forceNodeSqlite: true });
        expect(viaNode.status, viaNode.stderr).toBe(0);
        expect([...JSON.parse(viaNode.stdout).lines].sort()).toEqual(expected);

        if (HAS_SQLITE_CLI) {
          const viaCli = runGate(dbPath, { forceNodeSqlite: false });
          expect(viaCli.status, viaCli.stderr).toBe(0);
          expect([...JSON.parse(viaCli.stdout).lines].sort()).toEqual(expected);
        }
      } finally {
        writer.close();
      }
    });

    it('SC3: fails closed on non-empty -journal or non-empty -wal without -shm in both CLI and node:sqlite paths', () => {
      const modes = HAS_SQLITE_CLI ? [true, false] : [true];

      // 1. Non-empty -journal
      const journalDir = join(temporaryDirectory(), 'with-journal');
      const journalDb = createClosedWalGateDb(journalDir);
      writeFileSync(`${journalDb}-journal`, Buffer.alloc(512, 0xaa));
      for (const forceNodeSqlite of modes) {
        const res = runGate(journalDb, { forceNodeSqlite });
        expect(res.status).toBe(1);
        expect(res.stdout).toBe('');
        expect(res.stderr).toContain('archive-gate: 会话库读不到：session-database-recovery-required');
      }

      // 2. Non-empty -wal without -shm
      const noShmDir = join(temporaryDirectory(), 'wal-without-shm');
      const noShmDb = createClosedWalGateDb(noShmDir);
      writeFileSync(`${noShmDb}-wal`, Buffer.alloc(512, 0xbb));
      expect(existsSync(`${noShmDb}-shm`)).toBe(false);
      for (const forceNodeSqlite of modes) {
        const res = runGate(noShmDb, { forceNodeSqlite });
        expect(res.status).toBe(1);
        expect(res.stdout).toBe('');
        expect(res.stderr).toContain('archive-gate: 会话库读不到：session-wal-index-missing');
      }
      expect(existsSync(`${noShmDb}-shm`)).toBe(false);
    });

    it('TOCTOU: fails closed with session-catalog-changed when -wal is written between inspect and query completion in both CLI and node:sqlite paths', () => {
      const commitWalDuringRead = (dbFile) => {
        const writer = new DatabaseSync(dbFile);
        writer.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; UPDATE sessions SET active_turn_pid = 99999 WHERE id = 'w-base';");
        expect(statSync(`${dbFile}-wal`).size).toBeGreaterThan(0);
        return writer;
      };

      // 1. node:sqlite fallback path (force sqlite3 ENOENT via empty PATH)
      const nodeDb = createClosedWalGateDb(join(temporaryDirectory(), 'toctou-node'));
      const emptyBin = join(temporaryDirectory(), 'toctou-empty-bin');
      mkdirSync(emptyBin, { recursive: true });
      const savedPathEntries = Object.keys(process.env)
        .filter((key) => key.toLowerCase() === 'path')
        .map((key) => [key, process.env[key]]);
      let writer;
      try {
        for (const [key] of savedPathEntries) delete process.env[key];
        process.env.PATH = emptyBin;
        expect(() => archiveGateSql(nodeDb, 'SELECT id, active_turn_pid FROM sessions', {
          afterInspect: (dbFile, snap) => {
            expect(snap.immutable).toBe(true);
            writer = commitWalDuringRead(dbFile);
          },
        })).toThrow(/会话库读不到：session-catalog-changed/);
      } finally {
        writer?.close();
        delete process.env.PATH;
        for (const [key, value] of savedPathEntries) process.env[key] = value;
      }

      // 2. sqlite3 CLI path (when sqlite3 CLI is available)
      if (HAS_SQLITE_CLI) {
        const cliDb = createClosedWalGateDb(join(temporaryDirectory(), 'toctou-cli'));
        writer = undefined;
        try {
          expect(() => archiveGateSql(cliDb, 'SELECT id, active_turn_pid FROM sessions', {
            afterInspect: (dbFile, snap) => {
              expect(snap.immutable).toBe(true);
              writer = commitWalDuringRead(dbFile);
            },
          })).toThrow(/会话库读不到：session-catalog-changed/);
        } finally {
          writer?.close();
        }
      }
    });
  });
});

describe('approve-exec open issue protection (#44)', () => {
    const idle30 = (id = 's1', over = {}) => session({
      id,
      pinned_at: null,
      active_turn_started_at: NOW - 40 * M,
      last_turn_ended_at: NOW - 30 * M,
      last_activity_at: NOW - 30 * M,
      updated_at: NOW - 30 * M,
      ...over,
    });
    const dispatchedMeta = JSON.stringify({ origin: { kind: 'session' } });
    const revHex = 'a'.repeat(64);
    const decHex = 'b'.repeat(64);
    const buildVerdictComment = (result, { id = 100, round = 1, login = 'praisebuild[bot]', marker = `<!-- build-accept v1 ${revHex} ${decHex} -->` } = {}) => ({
      id,
      user: { login },
      body: `[BUILD] 总 issue 验收 · 第 ${round} 次：${result}\n- SC1 通过：ok${marker ? `\n\n${marker}` : ''}`,
    });
    const buildWaiveComment = ({ id = 110, verdictId = 100, login = 'praisebuild[bot]', marker = `<!-- build-accept:waive v1 ${verdictId} -->` } = {}) => ({
      id,
      user: { login },
      body: `免测关闭（2026-12-14 用户决定）\n\n- 用户决定：免测关闭${marker ? `\n\n${marker}` : ''}`,
    });

    it('parses approve-exec issue reference only from the first line of the first user message', () => {
      expect(typeof archiveGate.parseApproveExecIssue).toBe('function');
      expect(archiveGate.parseApproveExecIssue('批准执行 PraiseZhu/x#1')).toEqual({ slug: 'PraiseZhu/x', number: 1, ref: 'PraiseZhu/x#1' });
      expect(archiveGate.parseApproveExecIssue('批准执行 PraiseZhu/lethe#44\n章程：{"mode":"direct"}')).toEqual({ slug: 'PraiseZhu/lethe', number: 44, ref: 'PraiseZhu/lethe#44' });
      expect(archiveGate.parseApproveExecIssue('  批准执行\torg.name/repo-1#99  \r\n第二行')).toEqual({ slug: 'org.name/repo-1', number: 99, ref: 'org.name/repo-1#99' });
      expect(archiveGate.parseApproveExecIssue('第一行\n批准执行 PraiseZhu/x#1')).toBeNull();
      expect(archiveGate.parseApproveExecIssue('批准执行开工：PraiseZhu/x#1「标题」')).toBeNull();
      expect(archiveGate.parseApproveExecIssue('批准执行 PraiseZhu/x#1 多余文字')).toBeNull();
      expect(archiveGate.parseApproveExecIssue('批准执行 ../x#1')).toBeNull();
      expect(archiveGate.parseApproveExecIssue('批准执行 PraiseZhu/x#0')).toBeNull();
      expect(archiveGate.parseApproveExecIssue(null)).toBeNull();
    });

    it('parses BUILD final acceptance verdicts from issue comments strictly', () => {
      expect(typeof archiveGate.parseBuildFinalVerdict).toBe('function');
      expect(archiveGate.parseBuildFinalVerdict([])).toBe('PENDING');
      expect(archiveGate.parseBuildFinalVerdict([buildVerdictComment('通过')])).toBe('FINAL');
      expect(archiveGate.parseBuildFinalVerdict([buildVerdictComment('待上线后核')])).toBe('FINAL');
      expect(archiveGate.parseBuildFinalVerdict([buildWaiveComment()])).toBe('FINAL');
      expect(archiveGate.parseBuildFinalVerdict([buildWaiveComment({ marker: `<!-- build-accept v1 ${revHex} ${decHex} -->` })])).toBe('FINAL');
      expect(archiveGate.parseBuildFinalVerdict([buildVerdictComment('不通过')])).toBe('PENDING');
      expect(archiveGate.parseBuildFinalVerdict([buildVerdictComment('待人工手测')])).toBe('PENDING');
      // Non-BUILD authors and unmarked comments cannot satisfy the gate.
      expect(archiveGate.parseBuildFinalVerdict([buildVerdictComment('通过', { login: 'PraiseZhu' })])).toBe('PENDING');
      expect(archiveGate.parseBuildFinalVerdict([buildVerdictComment('通过', { marker: '' })])).toBe('PENDING');
      expect(archiveGate.parseBuildFinalVerdict([buildWaiveComment({ marker: '' })])).toBe('PENDING');
      expect(archiveGate.parseBuildFinalVerdict([{
        id: 101,
        user: { login: 'praisebuild[bot]' },
        body: `[BUILD] 总 issue 验收 · 第 1 次：通过\n<!-- build-accept v1 ${revHex} ${decHex} -->\n后续正文`,
      }])).toBe('PENDING');
      // Earlier 待上线后核 followed by newer 不通过 (or a new charter/dispatch) returns to PENDING.
      expect(archiveGate.parseBuildFinalVerdict([
        buildVerdictComment('不通过', { id: 202, round: 2 }),
        buildVerdictComment('待上线后核', { id: 201, round: 1 }),
      ])).toBe('PENDING');
      expect(archiveGate.parseBuildFinalVerdict([
        buildVerdictComment('待上线后核', { id: 301, round: 1 }),
        { id: 302, user: { login: 'praisebuild[bot]' }, body: '批准执行章程：2026-12-14\n\n<!-- approve-exec:charter v1 {"mode":"direct"} -->' },
      ])).toBe('PENDING');
      // Waive comment after 待人工手测 reaches FINAL.
      expect(archiveGate.parseBuildFinalVerdict([
        buildVerdictComment('待人工手测', { id: 401, round: 1 }),
        buildWaiveComment({ id: 402, verdictId: 401 }),
      ])).toBe('FINAL');
      expect(archiveGate.parseBuildFinalVerdict(null)).toBe('UNKNOWN');
      expect(archiveGate.parseBuildFinalVerdict([null])).toBe('UNKNOWN');
    });

    it('SC1: keeps unpinned approve-exec session with merged PR and 30m idle when issue is open', () => {
      const pure = toGateDecision({
        session: idle30(),
        kind: 'dispatched',
        scheduleBound: false,
        prStates: merged,
        approveExecIssue: { slug: 'PraiseZhu/x', number: 1, ref: 'PraiseZhu/x#1', state: 'OPEN', verdict: 'PENDING' },
        nowMs: NOW,
      });
      expect(pure).toEqual({ archive: false, reason: '批准执行的 issue 还开着：PraiseZhu/x#1' });

      const f = fixture({
        sessions: [idle30('ae-open')],
        messages: [
          ['ae-open', 'user', dispatchedMeta, 1, '批准执行 PraiseZhu/x#1\n章程：{"mode":"direct"}'],
          ['ae-open', 'assistant', null, 2, 'done'],
        ],
        refs: [['ae-open', 12]],
        prs: { 12: 'MERGED' },
        issues: { 'PraiseZhu/x#1': 'OPEN' },
        issueComments: { 'PraiseZhu/x#1': [] },
      });
      const check = f.run(['check', 'ae-open']);
      expect(check.status, check.stderr).toBe(0);
      expect(check.stdout.trim()).toBe('跳过|ae-open|批准执行的 issue 还开着：PraiseZhu/x#1');
      expect(f.logLines()).toEqual([
        'api repos/PraiseZhu/x/issues/1',
        'api repos/PraiseZhu/x/issues/1/comments?per_page=100&page=1',
      ]);

      // PENDING issue state is cached for 10 minutes just like OPEN PRs.
      const checkCached = f.run(['check', 'ae-open']);
      expect(checkCached.status, checkCached.stderr).toBe(0);
      expect(checkCached.stdout.trim()).toBe('跳过|ae-open|批准执行的 issue 还开着：PraiseZhu/x#1');
      expect(f.calls()).toBe(2);

      const list = f.run(['list']);
      expect(list.status, list.stderr).toBe(2);
      expect(list.stdout).toBe('');

      const deferred = f.run(['list', '--json', '', '--defer-prs']);
      expect(deferred.status, deferred.stderr).toBe(0);
      expect(JSON.parse(deferred.stdout)).toEqual({ version: 2, lines: [], pending: [], orcaOrphans: [], orcaNeedsLeadArchive: [], staleUserSessions: { count: 0, sample: [] } });
    });

    it('SC7: keeps approve-exec session when PR merge auto-closed the issue without a BUILD final verdict', () => {
      const pure = toGateDecision({
        session: idle30(),
        kind: 'dispatched',
        scheduleBound: false,
        prStates: merged,
        approveExecIssue: { slug: 'PraiseZhu/x', number: 1, ref: 'PraiseZhu/x#1', state: 'CLOSED', verdict: 'PENDING' },
        nowMs: NOW,
      });
      expect(pure).toEqual({ archive: false, reason: '批准执行的 issue 还没有 BUILD 最终验收结论：PraiseZhu/x#1' });

      const f = fixture({
        sessions: [idle30('ae-autoclosed')],
        messages: [
          ['ae-autoclosed', 'user', dispatchedMeta, 1, '批准执行 PraiseZhu/x#1\n章程：{"mode":"direct"}'],
          ['ae-autoclosed', 'assistant', null, 2, 'done'],
        ],
        refs: [['ae-autoclosed', 12]],
        prs: { 12: 'MERGED' },
        issues: { 'PraiseZhu/x#1': 'CLOSED' },
        issueComments: {
          'PraiseZhu/x#1': [
            { id: 1, user: { login: 'praisebuild[bot]' }, body: '[批准执行] 交接验收 · 第 1 次\n等待验收' },
          ],
        },
      });
      const check = f.run(['check', 'ae-autoclosed']);
      expect(check.status, check.stderr).toBe(0);
      expect(check.stdout.trim()).toBe('跳过|ae-autoclosed|批准执行的 issue 还没有 BUILD 最终验收结论：PraiseZhu/x#1');
      expect(f.run(['list']).status).toBe(2);
      expect(JSON.parse(f.run(['list', '--json', '', '--defer-prs']).stdout)).toEqual({ version: 2, lines: [], pending: [], orcaOrphans: [], orcaNeedsLeadArchive: [], staleUserSessions: { count: 0, sample: [] } });

      // Re-run after earlier 待上线后核 + newer 不通过 stays kept even if PR merge auto-closed the issue.
      const fRetry = fixture({
        sessions: [idle30('ae-retry')],
        messages: [
          ['ae-retry', 'user', dispatchedMeta, 1, '批准执行 PraiseZhu/lethe#44'],
          ['ae-retry', 'assistant', null, 2, 'done'],
        ],
        refs: [['ae-retry', 47]],
        prs: { 47: 'MERGED' },
        issues: { 'PraiseZhu/lethe#44': 'CLOSED' },
        issueComments: {
          'PraiseZhu/lethe#44': [
            buildVerdictComment('待上线后核', { id: 7, round: 1 }),
            buildVerdictComment('不通过', { id: 8, round: 2 }),
          ],
        },
      });
      expect(fRetry.run(['check', 'ae-retry']).stdout.trim())
        .toBe('跳过|ae-retry|批准执行的 issue 还没有 BUILD 最终验收结论：PraiseZhu/lethe#44');
    });

    it('SC2: archives approve-exec session with the existing PR reason once BUILD records a final verdict', () => {
      const pure = toGateDecision({
        session: idle30(),
        kind: 'dispatched',
        scheduleBound: false,
        prStates: merged,
        approveExecIssue: { slug: 'PraiseZhu/x', number: 1, ref: 'PraiseZhu/x#1', state: 'CLOSED', verdict: 'FINAL' },
        nowMs: NOW,
      });
      expect(pure).toEqual({ archive: true, reason: 'PR 已结束：#12' });

      const f = fixture({
        sessions: [idle30('ae-closed')],
        messages: [
          ['ae-closed', 'user', dispatchedMeta, 1, '批准执行 PraiseZhu/x#1\n章程：{"mode":"direct"}'],
          ['ae-closed', 'assistant', null, 2, 'done'],
        ],
        refs: [['ae-closed', 12]],
        prs: { 12: 'MERGED' },
        issues: { 'PraiseZhu/x#1': 'CLOSED' },
        issueComments: { 'PraiseZhu/x#1': [buildVerdictComment('通过', { id: 10 })] },
      });
      const check = f.run(['check', 'ae-closed']);
      expect(check.status, check.stderr).toBe(0);
      expect(check.stdout.trim()).toBe('放行|ae-closed|PR 已结束：#12');

      // FINAL verdict is never cached (a later 不通过 / re-dispatch can reopen work), while MERGED PR is cached.
      const checkAgain = f.run(['check', 'ae-closed']);
      expect(checkAgain.status, checkAgain.stderr).toBe(0);
      expect(checkAgain.stdout.trim()).toBe('放行|ae-closed|PR 已结束：#12');
      expect(f.logLines().filter((line) => line === 'api repos/PraiseZhu/x/issues/1')).toHaveLength(2);
      expect(f.logLines().filter((line) => line.startsWith('api repos/PraiseZhu/x/issues/1/comments'))).toHaveLength(2);
      expect(f.logLines().filter((line) => line.includes('/pulls/12'))).toHaveLength(1);

      const list = f.run(['list']);
      expect(list.status, list.stderr).toBe(0);
      expect(list.stdout).toBe('ARCHIVE_SESSION|ae-closed|ae-closed|PR 已结束：#12\n');

      const deferred = f.run(['list', '--json', '', '--defer-prs']);
      expect(deferred.status, deferred.stderr).toBe(0);
      expect(JSON.parse(deferred.stdout)).toEqual({
        version: 2,
        lines: [],
        pending: [{ line: 'ARCHIVE_SESSION|ae-closed|ae-closed|PR 已结束：#12', refs: [{ slug: 'org/repo', number: 12 }] }],
        orcaOrphans: [],
        orcaNeedsLeadArchive: [],
        staleUserSessions: { count: 0, sample: [] },
      });

      // 待上线后核 leaves the issue OPEN on GitHub, yet counts as BUILD final verdict for archiving the session.
      const fPostLaunch = fixture({
        sessions: [idle30('ae-postlaunch')],
        messages: [
          ['ae-postlaunch', 'user', dispatchedMeta, 1, '批准执行 PraiseZhu/x#2'],
          ['ae-postlaunch', 'assistant', null, 2, 'done'],
        ],
        refs: [['ae-postlaunch', 12]],
        prs: { 12: 'MERGED' },
        issues: { 'PraiseZhu/x#2': 'OPEN' },
        issueComments: { 'PraiseZhu/x#2': [buildVerdictComment('待上线后核', { id: 20 })] },
      });
      expect(fPostLaunch.run(['check', 'ae-postlaunch']).stdout.trim()).toBe('放行|ae-postlaunch|PR 已结束：#12');

      // 免测关闭 counts as BUILD final verdict.
      const fWaive = fixture({
        sessions: [idle30('ae-waive')],
        messages: [
          ['ae-waive', 'user', dispatchedMeta, 1, '批准执行 PraiseZhu/x#3'],
          ['ae-waive', 'assistant', null, 2, 'done'],
        ],
        refs: [['ae-waive', 12]],
        prs: { 12: 'MERGED' },
        issues: { 'PraiseZhu/x#3': 'CLOSED' },
        issueComments: { 'PraiseZhu/x#3': [buildVerdictComment('待人工手测', { id: 30 }), buildWaiveComment({ id: 31, verdictId: 30 })] },
      });
      expect(fWaive.run(['check', 'ae-waive']).stdout.trim()).toBe('放行|ae-waive|PR 已结束：#12');

      // Paginated comments (>100): reads page 2 to find BUILD verdict.
      const filler = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, user: { login: 'praisebuild[bot]' }, body: `note ${i + 1}` }));
      const fPaged = fixture({
        sessions: [idle30('ae-paged')],
        messages: [
          ['ae-paged', 'user', dispatchedMeta, 1, '批准执行 PraiseZhu/x#4'],
          ['ae-paged', 'assistant', null, 2, 'done'],
        ],
        refs: [['ae-paged', 12]],
        prs: { 12: 'MERGED' },
        issues: { 'PraiseZhu/x#4': 'CLOSED' },
        issueComments: { 'PraiseZhu/x#4': [...filler, buildVerdictComment('通过', { id: 101 })] },
      });
      expect(fPaged.run(['check', 'ae-paged']).stdout.trim()).toBe('放行|ae-paged|PR 已结束：#12');
      expect(fPaged.logLines().filter((line) => line.startsWith('api repos/PraiseZhu/x/issues/4/comments'))).toEqual([
        'api repos/PraiseZhu/x/issues/4/comments?per_page=100&page=1',
        'api repos/PraiseZhu/x/issues/4/comments?per_page=100&page=2',
      ]);
    });

    it('SC3: keeps approve-exec session fail-closed when the issue state or comments cannot be read', () => {
      const pure = toGateDecision({
        session: idle30(),
        kind: 'dispatched',
        scheduleBound: false,
        prStates: merged,
        approveExecIssue: { slug: 'PraiseZhu/x', number: 1, ref: 'PraiseZhu/x#1', state: 'UNKNOWN', verdict: 'UNKNOWN' },
        nowMs: NOW,
      });
      expect(pure.archive).toBe(false);
      expect(pure.reason).toContain('读不到');
      expect(pure.reason).toContain('PraiseZhu/x#1');

      const pureCommentsUnknown = toGateDecision({
        session: idle30(),
        kind: 'dispatched',
        scheduleBound: false,
        prStates: merged,
        approveExecIssue: { slug: 'PraiseZhu/x', number: 1, ref: 'PraiseZhu/x#1', state: 'CLOSED', verdict: 'UNKNOWN' },
        nowMs: NOW,
      });
      expect(pureCommentsUnknown.archive).toBe(false);
      expect(pureCommentsUnknown.reason).toBe('批准执行的 issue 验收结论读不到：PraiseZhu/x#1');

      const missing = fixture({
        sessions: [idle30('ae-missing')],
        messages: [
          ['ae-missing', 'user', dispatchedMeta, 1, '批准执行 PraiseZhu/x#1'],
          ['ae-missing', 'assistant', null, 2, 'done'],
        ],
        refs: [['ae-missing', 12]],
        prs: { 12: 'MERGED' },
        issues: {},
      });
      const checkMissing = missing.run(['check', 'ae-missing']);
      expect(checkMissing.status, checkMissing.stderr).toBe(0);
      expect(checkMissing.stdout.trim()).toBe('跳过|ae-missing|批准执行的 issue 状态读不到：PraiseZhu/x#1');
      expect(missing.run(['list']).status).toBe(2);
      expect(JSON.parse(missing.run(['list', '--json', '', '--defer-prs']).stdout)).toEqual({ version: 2, lines: [], pending: [], orcaOrphans: [], orcaNeedsLeadArchive: [], staleUserSessions: { count: 0, sample: [] } });

      const commentsFail = fixture({
        sessions: [idle30('ae-comments-fail')],
        messages: [
          ['ae-comments-fail', 'user', dispatchedMeta, 1, '批准执行 PraiseZhu/x#1'],
          ['ae-comments-fail', 'assistant', null, 2, 'done'],
        ],
        refs: [['ae-comments-fail', 12]],
        prs: { 12: 'MERGED' },
        issues: { 'PraiseZhu/x#1': 'CLOSED' },
        issueCommentsFail: true,
      });
      const checkCommentsFail = commentsFail.run(['check', 'ae-comments-fail']);
      expect(checkCommentsFail.status, checkCommentsFail.stderr).toBe(0);
      expect(checkCommentsFail.stdout.trim()).toBe('跳过|ae-comments-fail|批准执行的 issue 验收结论读不到：PraiseZhu/x#1');
      expect(commentsFail.run(['list']).status).toBe(2);
      expect(JSON.parse(commentsFail.run(['list', '--json', '', '--defer-prs']).stdout)).toEqual({ version: 2, lines: [], pending: [], orcaOrphans: [], orcaNeedsLeadArchive: [], staleUserSessions: { count: 0, sample: [] } });

      const commentsMalformed = fixture({
        sessions: [idle30('ae-comments-bad')],
        messages: [
          ['ae-comments-bad', 'user', dispatchedMeta, 1, '批准执行 PraiseZhu/x#1'],
          ['ae-comments-bad', 'assistant', null, 2, 'done'],
        ],
        refs: [['ae-comments-bad', 12]],
        prs: { 12: 'MERGED' },
        issues: { 'PraiseZhu/x#1': 'CLOSED' },
        issueComments: { 'PraiseZhu/x#1': 'not-json' },
      });
      expect(commentsMalformed.run(['check', 'ae-comments-bad']).stdout.trim())
        .toBe('跳过|ae-comments-bad|批准执行的 issue 验收结论读不到：PraiseZhu/x#1');

      const page2Fails = fixture({
        sessions: [idle30('ae-page2-fail')],
        messages: [
          ['ae-page2-fail', 'user', dispatchedMeta, 1, '批准执行 PraiseZhu/x#5'],
          ['ae-page2-fail', 'assistant', null, 2, 'done'],
        ],
        refs: [['ae-page2-fail', 12]],
        prs: { 12: 'MERGED' },
        issues: { 'PraiseZhu/x#5': 'CLOSED' },
        issueComments: {
          'PraiseZhu/x#5': {
            pages: [
              Array.from({ length: 100 }, (_, i) => (i === 0 ? buildVerdictComment('通过', { id: 1 }) : { id: i + 1, user: { login: 'praisebuild[bot]' }, body: 'x' })),
              'FAIL',
            ],
          },
        },
      });
      expect(page2Fails.run(['check', 'ae-page2-fail']).stdout.trim())
        .toBe('跳过|ae-page2-fail|批准执行的 issue 验收结论读不到：PraiseZhu/x#5');

      const ghDown = fixture({
        sessions: [idle30('ae-down')],
        messages: [
          ['ae-down', 'user', dispatchedMeta, 1, '批准执行 PraiseZhu/x#1'],
          ['ae-down', 'assistant', null, 2, 'done'],
        ],
        refs: [['ae-down', 12]],
        prs: { 12: 'MERGED' },
        ghFails: true,
      });
      const checkDown = ghDown.run(['check', 'ae-down']);
      expect(checkDown.status, checkDown.stderr).toBe(0);
      expect(checkDown.stdout.trim()).toBe('跳过|ae-down|批准执行的 issue 状态读不到：PraiseZhu/x#1');

      const prNumberInsteadOfIssue = fixture({
        sessions: [idle30('ae-pr')],
        messages: [
          ['ae-pr', 'user', dispatchedMeta, 1, '批准执行 PraiseZhu/x#9'],
          ['ae-pr', 'assistant', null, 2, 'done'],
        ],
        refs: [['ae-pr', 12]],
        prs: { 12: 'MERGED' },
        issues: { 'PraiseZhu/x#9': { number: 9, state: 'closed', pull_request: { url: 'https://api.github.com/repos/PraiseZhu/x/pulls/9' } } },
      });
      const checkPr = prNumberInsteadOfIssue.run(['check', 'ae-pr']);
      expect(checkPr.status, checkPr.stderr).toBe(0);
      expect(checkPr.stdout.trim()).toBe('跳过|ae-pr|批准执行的 issue 状态读不到：PraiseZhu/x#9');
    });

    it('SC4: leaves non-approve-exec dispatched sessions, workers, scheduled runs, and pinned protection unchanged', () => {
      expect(toGateDecision({
        session: idle30('pinned', { pinned_at: NOW - H }),
        kind: 'dispatched',
        scheduleBound: false,
        prStates: merged,
        approveExecIssue: { slug: 'PraiseZhu/x', number: 1, ref: 'PraiseZhu/x#1', state: 'OPEN', verdict: 'PENDING' },
        nowMs: NOW,
      })).toEqual({ archive: false, reason: '置顶会话由用户自己归档' });

      const ended = NOW - 40 * M;
      const f = fixture({
        sessions: [idle30('plain'), idle30('worker1', { orca_role: 'worker' }), idle30('sched1')],
        messages: [
          ['plain', 'user', dispatchedMeta, 1, '普通派发任务\n批准执行 PraiseZhu/x#1'],
          ['plain', 'assistant', null, 2, 'done'],
          ['worker1', 'user', JSON.stringify({ origin: { kind: 'orca' } }), 1, '审查 PR #12'],
          ['worker1', 'assistant', null, 2, 'done'],
          ['sched1', 'user', JSON.stringify({ origin: { kind: 'scheduler' } }), 1, '定时检查'],
        ],
        refs: [['plain', 12], ['worker1', 12]],
        runs: [['run-1', 'sched1', 'task-1', ended - M, ended, 'skipped']],
        prs: { 12: 'MERGED' },
        issues: {},
      });
      const list = f.run(['list']);
      expect(list.status, list.stderr).toBe(0);
      expect(list.stdout.trim().split('\n').sort()).toEqual([
        'ARCHIVE_SESSION|plain|plain|PR 已结束：#12',
        'ARCHIVE_SESSION|sched1|sched1|定时任务本轮已结束',
        'ARCHIVE_SESSION|worker1|worker1|PR 已结束：#12',
      ]);
      expect(f.logLines().some((line) => line.includes('/issues/'))).toBe(false);
    });

    it('keeps closeout-marked approve-exec session until BUILD posts a final verdict', () => {
      const fOpen = fixture({
        sessions: [idle30('ae-closeout')],
        messages: [
          ['ae-closeout', 'user', dispatchedMeta, 1, '批准执行 PraiseZhu/x#7'],
          ['ae-closeout', 'assistant', null, 2, '已完成\n【已收尾】'],
        ],
        issues: { 'PraiseZhu/x#7': 'OPEN' },
        issueComments: { 'PraiseZhu/x#7': [] },
      });
      expect(fOpen.run(['check', 'ae-closeout']).stdout.trim()).toBe('跳过|ae-closeout|批准执行的 issue 还开着：PraiseZhu/x#7');

      const fAutoClosed = fixture({
        sessions: [idle30('ae-closeout')],
        messages: [
          ['ae-closeout', 'user', dispatchedMeta, 1, '批准执行 PraiseZhu/x#7'],
          ['ae-closeout', 'assistant', null, 2, '已完成\n【已收尾】'],
        ],
        issues: { 'PraiseZhu/x#7': 'CLOSED' },
        issueComments: { 'PraiseZhu/x#7': [] },
      });
      expect(fAutoClosed.run(['check', 'ae-closeout']).stdout.trim())
        .toBe('跳过|ae-closeout|批准执行的 issue 还没有 BUILD 最终验收结论：PraiseZhu/x#7');

      const fAccepted = fixture({
        sessions: [idle30('ae-closeout')],
        messages: [
          ['ae-closeout', 'user', dispatchedMeta, 1, '批准执行 PraiseZhu/x#7'],
          ['ae-closeout', 'assistant', null, 2, '已完成\n【已收尾】'],
        ],
        issues: { 'PraiseZhu/x#7': 'CLOSED' },
        issueComments: { 'PraiseZhu/x#7': [buildVerdictComment('通过', { id: 70 })] },
      });
      expect(fAccepted.run(['check', 'ae-closeout']).stdout.trim()).toBe('放行|ae-closeout|派发会话已标记收尾');
    });
  });

describe('reconcile fixer sessions (#367)', () => {
  const FIXER = '修复员 · 疏通 owner/repo#1丨1218';
  // 最后一次运行出错：本轮已结束、末行是报错而不是【已收尾】。
  const fixerSession = (idleMinutes, over = {}) => session({ id: 'fx', title: FIXER, source: 'scheduler',
    active_turn_started_at: NOW - (idleMinutes + 5) * M, last_turn_ended_at: NOW - idleMinutes * M,
    last_activity_at: NOW - idleMinutes * M, updated_at: NOW - idleMinutes * M, ...over });
  const errored = [['fx', 'assistant', null, 3, 'API Error: 500 Internal Server Error']];
  const decide = (over = {}) => toGateDecision({ session: fixerSession(121), kind: 'scheduled', prStates: [], scheduleBound: false,
    queuedMessages: 0, nowMs: NOW, ...over });

  it('archives an errored fixer idle 2 hours 1 minute without 【已收尾】, for dispatched and scheduler origins (SC1)', () => {
    for (const origin of ['scheduler', 'session']) {
      const f = fixture({ sessions: [fixerSession(121)], origins: { fx: origin }, messages: errored });
      const result = f.run(['check', 'fx']);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toBe('放行|fx|对账修复员空闲满 2 小时\n');
      const listed = f.run(['list']);
      expect(listed.stdout).toBe(`ARCHIVE_SESSION|fx|${FIXER}|对账修复员空闲满 2 小时\n`);
      expect(f.calls()).toBe(0);
    }
    expect(decide({ kind: 'dispatched' })).toEqual({ archive: true, reason: '对账修复员空闲满 2 小时' });
    expect(decide().reason).toContain('对账修复员');
  });

  it('keeps a fixer idle only 1 hour 59 minutes (SC2)', () => {
    const f = fixture({ sessions: [fixerSession(119)], origins: { fx: 'scheduler' }, messages: errored });
    expect(f.run(['check', 'fx']).stdout).toBe('跳过|fx|才停了 119 分钟，不到 2 小时\n');
    expect(decide({ session: fixerSession(119), kind: 'dispatched' })).toEqual({ archive: false, reason: '才停了 119 分钟，不到 2 小时' });
  });

  it('keeps a running fixer or one with a queued message, and fails closed when the queue cannot be read (SC3)', () => {
    const running = fixture({ sessions: [fixerSession(121, { active_turn_started_at: NOW - M })], origins: { fx: 'scheduler' }, messages: errored });
    expect(running.run(['check', 'fx']).stdout).toBe('跳过|fx|正在运行\n');
    const pid = fixture({ sessions: [fixerSession(121, { active_turn_pid: 4321 })], origins: { fx: 'session' }, messages: errored });
    expect(pid.run(['check', 'fx']).stdout).toBe('跳过|fx|正在运行\n');
    const queued = fixture({ sessions: [fixerSession(121)], origins: { fx: 'scheduler' }, messages: errored,
      queue: [['fx', JSON.stringify([{ clientId: 'c1', text: '批准执行对账：疏通 x' }])]] });
    expect(queued.run(['check', 'fx']).stdout).toBe('跳过|fx|还有 1 条排队消息\n');
    const empty = fixture({ sessions: [fixerSession(121)], origins: { fx: 'scheduler' }, messages: errored, queue: [['fx', '[]']] });
    expect(empty.run(['check', 'fx']).stdout).toBe('放行|fx|对账修复员空闲满 2 小时\n');
    const garbled = fixture({ sessions: [fixerSession(121)], origins: { fx: 'scheduler' }, messages: errored, queue: [['fx', '{not json']] });
    expect(garbled.run(['check', 'fx']).stdout).toBe('跳过|fx|排队消息读不到\n');
    const noTable = fixture({ sessions: [fixerSession(121)], origins: { fx: 'scheduler' }, messages: errored, queueTable: false });
    expect(noTable.run(['check', 'fx']).stdout).toBe('跳过|fx|排队消息读不到\n');
    expect(decide({ queuedMessages: 1 })).toEqual({ archive: false, reason: '还有 1 条排队消息' });
    expect(decide({ queuedMessages: null })).toEqual({ archive: false, reason: '排队消息读不到' });
    expect(decide({ workerBusy: true }).archive).toBe(false);
  });

  it('keeps a fixer-titled session opened by the user, pinned, bound to a schedule, or linked to a partner (SC4)', () => {
    const user = fixture({ sessions: [fixerSession(121)], origins: { fx: 'user' }, messages: errored });
    expect(user.run(['check', 'fx']).stdout).toBe('跳过|fx|用户自己开的会话由用户自己归档\n');
    const noOrigin = fixture({ sessions: [fixerSession(121)], messages: errored });
    expect(noOrigin.run(['check', 'fx']).stdout).toBe('跳过|fx|用户自己开的会话由用户自己归档\n');
    const pinned = fixture({ sessions: [fixerSession(121, { pinned_at: 1 })], origins: { fx: 'scheduler' }, messages: errored });
    expect(pinned.run(['check', 'fx']).stdout).toBe('跳过|fx|置顶会话由用户自己归档\n');
    const bound = fixture({ sessions: [fixerSession(121)], origins: { fx: 'scheduler' }, messages: errored, schedules: [['s1', 'fx', 'paused', 0]] });
    expect(bound.run(['check', 'fx']).stdout).toBe('跳过|fx|定时任务绑定情况不可确认为无绑定\n');
    const partner = fixture({ sessions: [fixerSession(121)], origins: { fx: 'session' }, messages: errored, linked: ['fx'] });
    expect(partner.run(['check', 'fx']).stdout).toBe('跳过|fx|伙伴会话归宿主管理\n');
    const bot = fixture({ sessions: [fixerSession(121, { source: 'bot' })], origins: { fx: 'session' }, messages: errored });
    expect(bot.run(['check', 'fx']).stdout).toBe('跳过|fx|伙伴会话归宿主管理\n');
    const worker = fixture({ sessions: [fixerSession(121, { orca_role: 'worker' })], origins: { fx: 'session' }, messages: errored });
    expect(worker.run(['check', 'fx']).stdout).toBe('跳过|fx|查不到这个会话的 PR 或收尾证据\n');
    expect(decide({ kind: 'user' }).archive).toBe(false);
    expect(decide({ session: fixerSession(121, { pinned_at: 1 }) }).archive).toBe(false);
    expect(decide({ scheduleBound: true }).archive).toBe(false);
    expect(decide({ scheduleBound: undefined }).archive).toBe(false);
  });

  it('keeps a fixer whose attached PR is still open or unreadable', () => {
    const f = fixture({ sessions: [fixerSession(121)], origins: { fx: 'scheduler' }, messages: errored, refs: [['fx', 7]], prs: { 7: 'OPEN' } });
    expect(f.run(['check', 'fx']).stdout).toBe('跳过|fx|PR 还开着：#7\n');
    expect(decide({ prStates: [{ number: 7, state: 'UNKNOWN' }] }).archive).toBe(false);
  });

  it('leaves other dispatched sessions on the 【已收尾】 rule and the hub path unchanged when no queue is read (SC5)', () => {
    const ids = ['plain', 'closed', 'near'];
    const f = fixture({
      sessions: [session({ id: 'plain', title: '修复员疏通 owner/repo#1丨1218' }), session({ id: 'closed', title: '执行 · 修复员 · x' }), session({ id: 'near', title: ' 修复员 · 疏通' })],
      origins: Object.fromEntries(ids.map((id) => [id, 'session'])),
      messages: [['plain', 'assistant', null, 3, 'API Error'], ['closed', 'assistant', null, 3, '完成\n【已收尾】'], ['near', 'assistant', null, 3, 'API Error']],
    });
    expect(f.run(['check', ...ids]).stdout.trim().split('\n')).toEqual([
      'plain|查不到这个会话的 PR 或收尾证据', 'closed|派发会话已标记收尾', 'near|查不到这个会话的 PR 或收尾证据',
    ].map((line, i) => `${i === 1 ? '放行' : '跳过'}|${line}`));
    // 中枢按会话事实判定时不读排队表：修复员沿用原来的派发会话条件。
    expect(decide({ kind: 'dispatched', queuedMessages: undefined })).toEqual({ archive: false, reason: '查不到这个会话的 PR 或收尾证据' });
    expect(decide({ kind: 'dispatched', queuedMessages: undefined, closeout: true })).toEqual({ archive: true, reason: '派发会话已标记收尾' });
  });
});

describe('Orca orphan isolation and stale user session summary', () => {
  const D = 24 * H;

  it('isolates Orca orphan workers (active team with archived/deleted/missing lead) out of lines and pending into orcaOrphans', () => {
    const f = fixture({
      sessions: [
        session({ id: 'lead-archived', status: 'archived', orca_role: 'lead' }),
        session({ id: 'lead-deleted', status: 'deleted', orca_role: 'lead' }),
        session({ id: 'lead-done', status: 'archived', orca_role: 'lead' }),
        session({ id: 'w-orphan-arch', title: 'Orphan Archived Lead', orca_role: 'worker' }),
        session({ id: 'w-orphan-del', title: 'Orphan Deleted Lead', orca_role: 'worker' }),
        session({ id: 'w-orphan-miss', title: 'Orphan Missing Lead', orca_role: 'worker' }),
        session({ id: 'w-orphan-pr', title: 'Orphan With PR', orca_role: 'worker' }),
        session({ id: 'w-closed-team', title: 'Closed Team Worker', orca_role: 'worker' }),
      ],
      workers: [
        ['w-orphan-arch', 'team-arch', 'idle'],
        ['w-orphan-del', 'team-del', 'idle'],
        ['w-orphan-miss', 'team-miss', 'idle'],
        ['w-orphan-pr', 'team-arch', 'idle'],
        ['w-closed-team', 'team-closed', 'idle'],
      ],
      teams: [
        ['team-arch', 'lead-archived', 'active'],
        ['team-del', 'lead-deleted', 'active'],
        ['team-miss', 'lead-gone', 'active'],
        ['team-closed', 'lead-done', 'completed'],
      ],
      refs: [['w-orphan-pr', 12]],
      messages: [
        ['w-orphan-arch', 'assistant', null, 3, '【已收尾】'],
        ['w-orphan-del', 'assistant', null, 3, '【已收尾】'],
        ['w-orphan-miss', 'assistant', null, 3, '【已收尾】'],
        ['w-closed-team', 'assistant', null, 3, '【已收尾】'],
      ],
      prs: { 12: 'MERGED' },
    });

    const deferred = f.run(['list', '--json', 'e30', '--defer-prs']);
    expect(deferred.status, deferred.stderr).toBe(0);
    const parsed = JSON.parse(deferred.stdout);
    expect(parsed.version).toBe(2);
    expect(parsed.lines).toEqual(['ARCHIVE_SESSION|w-closed-team|Closed Team Worker|Orca worker 已标记收尾']);
    expect(parsed.pending).toEqual([]);
    expect(parsed.orcaOrphans.map((o) => o.id).sort()).toEqual([
      'w-orphan-arch',
      'w-orphan-del',
      'w-orphan-miss',
      'w-orphan-pr',
    ]);
    expect(parsed.orcaOrphans.find((o) => o.id === 'w-orphan-arch')).toMatchObject({
      id: 'w-orphan-arch',
      title: 'Orphan Archived Lead',
      teamId: 'team-arch',
      leadSessionId: 'lead-archived',
      reason: 'Orca 活跃团队孤儿 worker（lead 已归档或缺失）',
    });

    // `check` MUST print 跳过 for orphan workers and make zero gh API calls.
    const checked = f.run(['check', 'w-orphan-arch', 'w-orphan-pr']);
    expect(checked.status, checked.stderr).toBe(0);
    expect(checked.stdout.trim().split('\n')).toEqual([
      '跳过|w-orphan-arch|Orca 活跃团队孤儿 worker（lead 已归档或缺失）',
      '跳过|w-orphan-pr|Orca 活跃团队孤儿 worker（lead 已归档或缺失）',
    ]);
    expect(f.calls()).toBe(0);

    // Plain list command also strips all Orca orphans.
    const plain = f.run(['list']);
    expect(plain.status, plain.stderr).toBe(0);
    expect(plain.stdout.trim()).toBe('ARCHIVE_SESSION|w-closed-team|Closed Team Worker|Orca worker 已标记收尾');
    expect(f.calls()).toBe(0);
  });

  it('SC5: routes active-team workers with non-archived lead into orcaNeedsLeadArchive instead of ARCHIVE_SESSION/batches while keeping orphans in orcaOrphans', async () => {
    const f = fixture({
      sessions: [
        session({ id: 'lead-active', status: 'active', orca_role: 'lead' }),
        session({ id: 'lead-archived', status: 'archived', orca_role: 'lead' }),
        session({ id: 'lead-done', status: 'archived', orca_role: 'lead' }),
        session({ id: 'w-active-lead', title: 'Active Team Live Lead Worker', orca_role: 'worker' }),
        session({ id: 'w-active-lead-pr', title: 'Active Team Live Lead PR Worker', orca_role: 'worker' }),
        session({ id: 'w-orphan-arch', title: 'Orphan Archived Lead', orca_role: 'worker' }),
        session({ id: 'w-orphan-miss', title: 'Orphan Missing Lead', orca_role: 'worker' }),
        session({ id: 'w-closed-team', title: 'Closed Team Worker', orca_role: 'worker' }),
      ],
      workers: [
        ['w-active-lead', 'team-live', 'idle'],
        ['w-active-lead-pr', 'team-live', 'done'],
        ['w-orphan-arch', 'team-arch', 'idle'],
        ['w-orphan-miss', 'team-miss', 'idle'],
        ['w-closed-team', 'team-closed', 'idle'],
      ],
      teams: [
        ['team-live', 'lead-active', 'active'],
        ['team-arch', 'lead-archived', 'active'],
        ['team-miss', 'lead-gone', 'active'],
        ['team-closed', 'lead-done', 'completed'],
      ],
      refs: [['w-active-lead-pr', 12], ['lead-active', 12]],
      messages: [
        ['w-active-lead', 'assistant', null, 3, '【已收尾】'],
        ['w-active-lead-pr', 'assistant', null, 3, '【已收尾】'],
        ['w-orphan-arch', 'assistant', null, 3, '【已收尾】'],
        ['w-orphan-miss', 'assistant', null, 3, '【已收尾】'],
        ['w-closed-team', 'assistant', null, 3, '【已收尾】'],
      ],
      prs: { 12: 'MERGED' },
    });

    const deferred = f.run(['list', '--json', 'e30', '--defer-prs']);
    expect(deferred.status, deferred.stderr).toBe(0);
    const parsed = JSON.parse(deferred.stdout);
    expect(parsed.lines).toEqual(['ARCHIVE_SESSION|w-closed-team|Closed Team Worker|Orca worker 已标记收尾']);
    expect(parsed.pending).toEqual([]);
    expect(parsed.orcaOrphans.map((o) => o.id).sort()).toEqual(['w-orphan-arch', 'w-orphan-miss']);
    expect(parsed.orcaNeedsLeadArchive.map((o) => o.id).sort()).toEqual(['w-active-lead', 'w-active-lead-pr']);
    expect(parsed.orcaNeedsLeadArchive.find((o) => o.id === 'w-active-lead')).toMatchObject({
      id: 'w-active-lead',
      title: 'Active Team Live Lead Worker',
      teamId: 'team-live',
      leadSessionId: 'lead-active',
      reason: 'Orca 活跃团队 worker（需 Lead 用 archive_worker 归档）',
    });

    // `check` skips active-team non-archived-lead workers without hitting GitHub.
    const checked = f.run(['check', 'w-active-lead', 'w-active-lead-pr', 'w-orphan-arch']);
    expect(checked.status, checked.stderr).toBe(0);
    expect(checked.stdout.trim().split('\n')).toEqual([
      '跳过|w-active-lead|Orca 活跃团队 worker（需 Lead 用 archive_worker 归档）',
      '跳过|w-active-lead-pr|Orca 活跃团队 worker（需 Lead 用 archive_worker 归档）',
      '跳过|w-orphan-arch|Orca 活跃团队孤儿 worker（lead 已归档或缺失）',
    ]);
    expect(f.calls()).toBe(0);

    // Plain `list` keeps them out of ARCHIVE_SESSION stdout and reports them on stderr.
    const plain = f.run(['list']);
    expect(plain.status, plain.stderr).toBe(0);
    expect(plain.stdout.trim()).toBe('ARCHIVE_SESSION|w-closed-team|Closed Team Worker|Orca worker 已标记收尾');
    expect(plain.stderr).toContain('ORCA_NEEDS_LEAD_ARCHIVE|w-active-lead|lead-active|team-live|');
    expect(plain.stderr).toContain('ORCA_NEEDS_LEAD_ARCHIVE|w-active-lead-pr|lead-active|team-live|');

    // `filter` strips active-team lead-managed workers as well.
    const filtered = f.run(['filter'], 'ARCHIVE_SESSION|w-active-lead|Active|done\nARCHIVE_SESSION|w-closed-team|Closed|done\n');
    expect(filtered.status, filtered.stderr).toBe(0);
    expect(filtered.stdout.trim()).toBe('ARCHIVE_SESSION|w-closed-team|Closed|done');
    expect(filtered.stderr).toContain('ARCHIVE_GATE|跳过|w-active-lead|Orca 活跃团队 worker（需 Lead 用 archive_worker 归档）');

    // Hub `runArchiveList` excludes them from batches, records device+leadSessionId in archive-batches.json and precheck notes.
    const stateDir = temporaryDirectory();
    const res = await runArchiveList({
      config: {
        stateDir,
        workstations: [{ id: 'm1-max', profile: 'mac-workstation', os: 'darwin', cindyDeviceId: 'DEV-M1' }],
        archivePolicy: {},
      },
      nowMs: NOW,
      adapters: {
        selfId: 'm4-pro',
        runGate: () => ({ ok: true, stdout: deferred.stdout }),
      },
    });
    expect(res.exitCode).toBe(0);
    expect(res.lines).toEqual(['ARCHIVE_SESSION|DEV-M1::w-closed-team|m1-max|Closed Team Worker|Orca worker 已标记收尾']);
    expect(res.notes).toEqual(expect.arrayContaining([
      '需 Lead 用 archive_worker|m1-max|DEV-M1::w-active-lead|lead=lead-active|team=team-live',
      '需 Lead 用 archive_worker|m1-max|DEV-M1::w-active-lead-pr|lead=lead-active|team=team-live',
    ]));
    const batchDoc = JSON.parse(readFileSync(join(stateDir, 'archive-batches.json'), 'utf8'));
    expect(batchDoc.batches.flatMap((b) => b.session_ids)).toEqual(['DEV-M1::w-closed-team']);
    expect(batchDoc.orcaNeedsLeadArchive.map((item) => ({ device: item.device, id: item.id, leadSessionId: item.leadSessionId }))).toEqual([
      { device: 'm1-max', id: 'w-active-lead', leadSessionId: 'lead-active' },
      { device: 'm1-max', id: 'w-active-lead-pr', leadSessionId: 'lead-active' },
    ]);
    expect(batchDoc.orcaOrphans.map((item) => item.id).sort()).toEqual(['w-orphan-arch', 'w-orphan-miss']);
  });

  it('SC2: ignores expired schedules in readScheduleBindings while keeping active, paused, unknown/NULL status, and missing-status-column schedules bound', () => {
    const f = fixture({
      sessions: [
        session({ id: 'd-expired-target' }),
        session({ id: 'd-expired-skiplog' }),
        session({ id: 'd-expired-persist' }),
        session({ id: 'd-active' }),
        session({ id: 'd-paused' }),
        session({ id: 'd-unknown' }),
        session({ id: 'd-null-status' }),
        session({ id: 'd-mixed' }),
      ],
      origins: {
        'd-expired-target': 'session',
        'd-expired-skiplog': 'session',
        'd-expired-persist': 'session',
        'd-active': 'session',
        'd-paused': 'session',
        'd-unknown': 'session',
        'd-null-status': 'session',
        'd-mixed': 'session',
      },
      messages: [
        ['d-expired-target', 'assistant', null, 2, 'done'],
        ['d-expired-skiplog', 'assistant', null, 2, 'done'],
        ['d-expired-persist', 'assistant', null, 2, 'done'],
        ['d-active', 'assistant', null, 2, 'done'],
        ['d-paused', 'assistant', null, 2, 'done'],
        ['d-unknown', 'assistant', null, 2, 'done'],
        ['d-null-status', 'assistant', null, 2, 'done'],
        ['d-mixed', 'assistant', null, 2, 'done'],
      ],
      refs: [
        ['d-expired-target', 12],
        ['d-expired-skiplog', 12],
        ['d-expired-persist', 12],
        ['d-active', 12],
        ['d-paused', 12],
        ['d-unknown', 12],
        ['d-null-status', 12],
        ['d-mixed', 12],
      ],
      schedules: [
        ['s-exp-1', 'd-expired-target', 'expired', 0],
        ['s-exp-pers', null, 'EXPIRED', 1],
        ['s-act', 'd-active', 'active', 0],
        ['s-pause', 'd-paused', 'paused', 0],
        ['s-unk', 'd-unknown', 'mystery', 0],
        ['s-null', 'd-null-status', null, 0],
        ['s-mix-exp', 'd-mixed', 'expired', 0],
        ['s-mix-act', 'd-mixed', 'active', 0],
      ],
      runs: [
        ['r-exp-pers', 'd-expired-persist', 's-exp-pers', NOW - 3 * H, NOW - 2 * H, 'success'],
      ],
      prs: { 12: 'MERGED' },
    });
    execSql(f.db, "INSERT INTO schedules (id, target_session_id, status, persistent_session, skip_log_session_id) VALUES ('s-exp-skip', NULL, 'expired', 0, 'd-expired-skiplog');");

    const checked = f.run([
      'check',
      'd-expired-target',
      'd-expired-skiplog',
      'd-expired-persist',
      'd-active',
      'd-paused',
      'd-unknown',
      'd-null-status',
      'd-mixed',
    ]);
    expect(checked.status, checked.stderr).toBe(0);
    expect(checked.stdout.trim().split('\n')).toEqual([
      '放行|d-expired-target|PR 已结束：#12',
      '放行|d-expired-skiplog|PR 已结束：#12',
      '放行|d-expired-persist|PR 已结束：#12',
      '跳过|d-active|定时任务绑定情况不可确认为无绑定',
      '跳过|d-paused|定时任务绑定情况不可确认为无绑定',
      '跳过|d-unknown|定时任务绑定情况不可确认为无绑定',
      '跳过|d-null-status|定时任务绑定情况不可确认为无绑定',
      '跳过|d-mixed|定时任务绑定情况不可确认为无绑定',
    ]);

    // When the schedules table lacks the status column, matching schedule rows remain bound (fail-closed).
    const noStatus = fixture({
      sessions: [session({ id: 'd-nostatus' }), session({ id: 'd-unbound' })],
      origins: { 'd-nostatus': 'session', 'd-unbound': 'session' },
      messages: [
        ['d-nostatus', 'assistant', null, 2, 'done'],
        ['d-unbound', 'assistant', null, 2, 'done'],
      ],
      refs: [['d-nostatus', 12], ['d-unbound', 12]],
      schedules: [['s-legacy', 'd-nostatus', 'expired', 0]],
      prs: { 12: 'MERGED' },
    });
    execSql(noStatus.db, 'ALTER TABLE schedules DROP COLUMN status;');
    const noStatusCheck = noStatus.run(['check', 'd-nostatus', 'd-unbound']);
    expect(noStatusCheck.status, noStatusCheck.stderr).toBe(0);
    expect(noStatusCheck.stdout.trim().split('\n')).toEqual([
      '跳过|d-nostatus|定时任务绑定情况不可确认为无绑定',
      '放行|d-unbound|PR 已结束：#12',
    ]);
  });

  it('degrades gracefully when orca_workers or orca_teams tables or columns are missing', () => {
    const f = fixture({
      sessions: [session({ id: 'd1', title: 'Dispatched Done' })],
      origins: { d1: 'session' },
      messages: [['d1', 'assistant', null, 3, '【已收尾】']],
    });
    execSql(f.db, 'DROP TABLE orca_workers; DROP TABLE orca_teams;');
    const res = f.run(['list', '--json', 'e30', '--defer-prs']);
    expect(res.status, res.stderr).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual({
      version: 2,
      lines: ['ARCHIVE_SESSION|d1|Dispatched Done|派发会话已标记收尾'],
      pending: [],
      orcaOrphans: [],
      orcaNeedsLeadArchive: [],
      staleUserSessions: { count: 0, sample: [] },
    });
  });

  it('summarizes active origin=user sessions idle >= 7 days without ever adding them to lines or pending', () => {
    const stale10d = NOW - 10 * D;
    const stale7d = NOW - 7 * D - H;
    const fresh3d = NOW - 3 * D;
    const f = fixture({
      sessions: [
        session({ id: 'u-old-10', title: 'Old User 10d', last_activity_at: stale10d, updated_at: stale10d, last_turn_ended_at: stale10d, active_turn_started_at: null }),
        session({ id: 'u-old-7', title: 'Old User 7d', last_activity_at: stale7d, updated_at: stale7d, last_turn_ended_at: stale7d, active_turn_started_at: null }),
        session({ id: 'u-fresh', title: 'Fresh User', last_activity_at: fresh3d, updated_at: fresh3d, last_turn_ended_at: fresh3d, active_turn_started_at: null }),
        session({ id: 'u-pinned', title: 'Pinned User', pinned_at: stale10d, last_activity_at: stale10d, updated_at: stale10d, last_turn_ended_at: stale10d, active_turn_started_at: null }),
        session({ id: 'u-bot', title: 'Bot User', source: 'bot', last_activity_at: stale10d, updated_at: stale10d, last_turn_ended_at: stale10d, active_turn_started_at: null }),
        session({ id: 'u-linked', title: 'Linked Bot User', last_activity_at: stale10d, updated_at: stale10d, last_turn_ended_at: stale10d, active_turn_started_at: null }),
        session({ id: 'u-running', title: 'Running User', active_turn_pid: 999, last_activity_at: stale10d, updated_at: stale10d, last_turn_ended_at: stale10d, active_turn_started_at: null }),
      ],
      origins: {
        'u-old-10': 'user',
        'u-old-7': 'user',
        'u-fresh': 'user',
        'u-pinned': 'user',
        'u-bot': 'user',
        'u-linked': 'user',
        'u-running': 'user',
      },
      linked: ['u-linked'],
    });
    const res = f.run(['list', '--json', 'e30', '--defer-prs']);
    expect(res.status, res.stderr).toBe(0);
    const parsed = JSON.parse(res.stdout);
    expect(parsed.lines).toEqual([]);
    expect(parsed.pending).toEqual([]);
    expect(parsed.staleUserSessions.count).toBe(2);
    expect(parsed.staleUserSessions.sample).toEqual([
      { id: 'u-old-10', title: 'Old User 10d', idleDays: 10 },
      { id: 'u-old-7', title: 'Old User 7d', idleDays: 7 },
    ]);
  });
});

describe('P0 V1: real Cindy DB human message recognition & takeover protection', () => {
  const D = 24 * H;
  const dispatchedMeta = JSON.stringify({ origin: { kind: 'session' } });
  const schedulerMeta = JSON.stringify({ origin: { kind: 'scheduler' } });
  const orcaMeta = JSON.stringify({ origin: { kind: 'orca' } });
  const userMeta = JSON.stringify({ origin: { kind: 'user' } });
  const FIXER = '修复员 · 疏通 owner/repo#1丨1219';

  it('blocks archiving in toGateDecision whenever userTakenOver is true, before fixer/scheduled/idle/superseded/prStates', () => {
    const fresh = session({ updated_at: NOW - M, last_activity_at: NOW - M, last_turn_ended_at: NOW - M, active_turn_started_at: null });
    for (const extra of [
      { kind: 'dispatched', closeout: true, prStates: merged },
      { kind: 'worker', closeout: true, prStates: merged },
      { kind: 'scheduled', scheduledRun: { finishedAt: NOW - 40 * M, notified: false }, prStates: [] },
      { kind: 'watch-lead', superseded: true, prStates: merged },
      { kind: 'dispatched', session: session({ title: FIXER }), queuedMessages: 0, prStates: [] },
      { kind: 'dispatched', session: fresh, prStates: merged },
    ]) {
      expect(toGateDecision({
        session: session(),
        scheduleBound: false,
        userTakenOver: true,
        nowMs: NOW,
        ...extra,
      })).toEqual({ archive: false, reason: '用户已亲自发言接管，由用户自己归档' });
    }
  });

  it('detects human takeover (rn > 1 with NULL / {} / invalid JSON / origin.kind=user) while allowing automated follow-ups', () => {
    const ended = NOW - 40 * M;
    const f = fixture({
      sessions: [
        session({ id: 'd-null' }),
        session({ id: 'd-empty' }),
        session({ id: 'd-badjson' }),
        session({ id: 'd-user-kind' }),
        session({ id: 'd-auto-followup' }),
        session({ id: 'w-human', orca_role: 'worker' }),
        session({ id: 's-human' }),
        session({ id: 'fx-human', title: FIXER }),
        session({ id: 'wl-old', created_at: NOW - 8 * H, active_turn_started_at: NOW - 7 * H, last_turn_ended_at: NOW - 6 * H, last_activity_at: NOW - 6 * H, updated_at: NOW - 6 * H }),
        session({ id: 'wl-new', created_at: NOW - 5 * H }),
      ],
      origins: {
        'd-null': 'session',
        'd-empty': 'session',
        'd-badjson': 'session',
        'd-user-kind': 'session',
        'd-auto-followup': 'session',
        's-human': 'scheduler',
        'fx-human': 'session',
      },
      workers: [['w-human', 't1', 'idle']],
      runs: [['r-human', 's-human', 'task-1', ended - M, ended, 'skipped']],
      refs: [['d-null', 12], ['d-empty', 12], ['d-badjson', 12], ['d-user-kind', 12], ['w-human', 12]],
      watchRetired: [{ sessionId: 'wl-old', number: 24 }, { sessionId: 'wl-new', number: 24 }],
      prs: { 12: 'MERGED', 24: 'OPEN' },
      messages: [
        // Human rn > 1 followed by assistant closeout still stays blocked (user took over).
        ['d-null', 'assistant', null, 2, 'done'],
        ['d-null', 'user', null, 3, '我来接管一下'],
        ['d-null', 'assistant', null, 4, '好的\n【已收尾】'],

        ['d-empty', 'assistant', null, 2, 'done'],
        ['d-empty', 'user', '{}', 3, '补充要求'],
        ['d-empty', 'assistant', null, 4, '已补充\n【已收尾】'],

        ['d-badjson', 'assistant', null, 2, 'done'],
        ['d-badjson', 'user', '{not-json', 3, '异常 meta'],
        ['d-badjson', 'assistant', null, 4, '【已收尾】'],

        ['d-user-kind', 'assistant', null, 2, 'done'],
        ['d-user-kind', 'user', userMeta, 3, '显式 user'],
        ['d-user-kind', 'assistant', null, 4, '【已收尾】'],

        // Automated origin.kind='session' follow-up followed by assistant closeout is allowed.
        ['d-auto-followup', 'assistant', null, 2, 'step 1'],
        ['d-auto-followup', 'user', dispatchedMeta, 3, '自动追问'],
        ['d-auto-followup', 'assistant', null, 4, '全部完成\n【已收尾】'],

        // Orca worker taken over by human.
        ['w-human', 'user', orcaMeta, 1, 'worker task'],
        ['w-human', 'assistant', null, 2, 'done'],
        ['w-human', 'user', null, 3, '人类接手'],
        ['w-human', 'assistant', null, 4, '【已收尾】'],

        // Scheduled session taken over by human.
        ['s-human', 'assistant', null, 2, 'ok'],
        ['s-human', 'user', null, 3, '人类追问'],
        ['s-human', 'assistant', null, 4, '答复'],

        // Fixer taken over by human.
        ['fx-human', 'assistant', null, 2, 'API Error'],
        ['fx-human', 'user', null, 3, '我手工排查'],
        ['fx-human', 'assistant', null, 4, '好的'],

        // Superseded watch-lead taken over by human (rn=1 has null meta -> origin is null -> watch-lead).
        ['wl-old', 'user', null, 1, '盯梢启动'],
        ['wl-old', 'assistant', null, 2, 'ok'],
        ['wl-old', 'user', null, 3, '人工介入'],
        ['wl-old', 'assistant', null, 4, '收到'],
      ],
    });

    const check = f.run(['check', 'd-null', 'd-empty', 'd-badjson', 'd-user-kind', 'd-auto-followup', 'w-human', 's-human', 'fx-human', 'wl-old']);
    expect(check.status, check.stderr).toBe(0);
    expect(check.stdout.trim().split('\n')).toEqual([
      '跳过|d-null|用户已亲自发言接管，由用户自己归档',
      '跳过|d-empty|用户已亲自发言接管，由用户自己归档',
      '跳过|d-badjson|用户已亲自发言接管，由用户自己归档',
      '跳过|d-user-kind|用户已亲自发言接管，由用户自己归档',
      '放行|d-auto-followup|派发会话已标记收尾',
      '跳过|w-human|用户已亲自发言接管，由用户自己归档',
      '跳过|s-human|用户已亲自发言接管，由用户自己归档',
      '跳过|fx-human|用户已亲自发言接管，由用户自己归档',
      '跳过|wl-old|用户已亲自发言接管，由用户自己归档',
    ]);
    expect(f.calls()).toBe(0);
  });

  it('excludes rewound rows consistently in firstMessages, userTakenOver, scheduledRun extra count, and discoverStaleUserSessions', () => {
    const stale10d = NOW - 10 * D;
    const ended = NOW - 40 * M;
    const f = fixture({
      sessions: [
        session({ id: 'd-rewound-human' }),
        session({ id: 'd-rewound-first' }),
        session({ id: 's-rewound-extra' }),
        session({ id: 'u-rewound-first', title: 'Rewound To Human', last_activity_at: stale10d, updated_at: stale10d, last_turn_ended_at: stale10d, active_turn_started_at: null }),
      ],
      runs: [['r-rew', 's-rewound-extra', 'task-1', ended - M, ended, 'skipped']],
      messages: [
        // d-rewound-human: human followup was rewound -> NOT taken over.
        ['d-rewound-human', 'user', dispatchedMeta, 1, 'start'],
        ['d-rewound-human', 'assistant', null, 2, '【已收尾】'],
        ['d-rewound-human', 'user', null, 3, '误发后撤回'],
        // d-rewound-first: first user row (origin=user) was rewound -> next non-rewound row (origin=session) is rn=1.
        ['d-rewound-first', 'user', userMeta, 1, 'rewound user'],
        ['d-rewound-first', 'user', dispatchedMeta, 2, 'actual dispatch'],
        ['d-rewound-first', 'assistant', null, 3, '【已收尾】'],
        // s-rewound-extra: second user message on scheduled session was rewound -> extra count = 1.
        ['s-rewound-extra', 'user', schedulerMeta, 1, 'sched start'],
        ['s-rewound-extra', 'user', null, 2, 'rewound followup'],
        // u-rewound-first: first automated row rewound -> second human NULL-meta row becomes rn=1.
        ['u-rewound-first', 'user', dispatchedMeta, 1, 'rewound dispatch'],
        ['u-rewound-first', 'user', null, 2, '人类真正发起'],
      ],
    });
    execSql(f.db, `
      ALTER TABLE messages ADD COLUMN rewind_at INTEGER;
      UPDATE messages SET rewind_at = 999 WHERE session_id = 'd-rewound-human' AND created_at = 3;
      UPDATE messages SET rewind_at = 999 WHERE session_id = 'd-rewound-first' AND created_at = 1;
      UPDATE messages SET rewind_at = 999 WHERE session_id = 's-rewound-extra' AND created_at = 2;
      UPDATE messages SET rewind_at = 999 WHERE session_id = 'u-rewound-first' AND created_at = 1;
    `);
    const check = f.run(['check', 'd-rewound-human', 'd-rewound-first', 's-rewound-extra']);
    expect(check.status, check.stderr).toBe(0);
    expect(check.stdout.trim().split('\n')).toEqual([
      '放行|d-rewound-human|派发会话已标记收尾',
      '放行|d-rewound-first|派发会话已标记收尾',
      '放行|s-rewound-extra|定时任务本轮已结束',
    ]);
    const deferred = f.run(['list', '--json', 'e30', '--defer-prs']);
    expect(deferred.status, deferred.stderr).toBe(0);
    const parsed = JSON.parse(deferred.stdout);
    expect(parsed.staleUserSessions).toEqual({
      count: 1,
      sample: [{ id: 'u-rewound-first', title: 'Rewound To Human', idleDays: 10 }],
    });
  });

  it('discovers real Cindy DB stale user sessions (NULL / {} / user meta) while excluding workers, schedule-bound, pinned, bot, and automated origins', () => {
    const stale12d = NOW - 12 * D;
    const stale9d = NOW - 9 * D;
    const stale8d = NOW - 8 * D;
    const old = (id, ts, over = {}) => session({
      id, title: id, last_activity_at: ts, updated_at: ts, last_turn_ended_at: ts, active_turn_started_at: null, ...over,
    });
    const f = fixture({
      sessions: [
        old('u-null', stale12d),
        old('u-empty-json', stale9d),
        old('u-explicit', stale8d),
        old('u-bad-json', stale12d),
        old('u-session-origin', stale12d),
        old('u-sched-origin', stale12d),
        old('u-orca-origin', stale12d),
        old('u-worker', stale12d, { orca_role: 'worker' }),
        old('u-pinned', stale12d, { pinned_at: stale12d }),
        old('u-bot', stale12d, { source: 'bot' }),
        old('u-linked', stale12d),
        old('u-sched-target', stale12d),
        old('u-sched-skiplog', stale12d),
        old('u-sched-persistent', stale12d),
      ],
      linked: ['u-linked'],
      schedules: [
        ['sc1', 'u-sched-target', 'active', 0],
        ['sc2', null, 'active', 1],
      ],
      runs: [['run-pers', 'u-sched-persistent', 'sc2', stale12d - M, stale12d, 'success']],
      messages: [
        ['u-null', 'user', null, 1, 'hi'],
        ['u-empty-json', 'user', '{}', 1, 'hi'],
        ['u-explicit', 'user', userMeta, 1, 'hi'],
        ['u-bad-json', 'user', '{broken', 1, 'hi'],
        ['u-session-origin', 'user', dispatchedMeta, 1, 'hi'],
        ['u-sched-origin', 'user', schedulerMeta, 1, 'hi'],
        ['u-orca-origin', 'user', orcaMeta, 1, 'hi'],
        ['u-worker', 'user', null, 1, 'worker with null meta'],
        ['u-pinned', 'user', null, 1, 'hi'],
        ['u-bot', 'user', null, 1, 'hi'],
        ['u-linked', 'user', null, 1, 'hi'],
        ['u-sched-target', 'user', null, 1, 'hi'],
        ['u-sched-skiplog', 'user', null, 1, 'hi'],
        ['u-sched-persistent', 'user', null, 1, 'hi'],
      ],
    });
    execSql(f.db, "INSERT INTO schedules (id, target_session_id, status, persistent_session, skip_log_session_id) VALUES ('sc3', NULL, 'active', 0, 'u-sched-skiplog');");

    const res = f.run(['list', '--json', 'e30', '--defer-prs']);
    expect(res.status, res.stderr).toBe(0);
    const parsed = JSON.parse(res.stdout);
    expect(parsed.staleUserSessions).toEqual({
      count: 3,
      sample: [
        { id: 'u-null', title: 'u-null', idleDays: 12 },
        { id: 'u-empty-json', title: 'u-empty-json', idleDays: 9 },
        { id: 'u-explicit', title: 'u-explicit', idleDays: 8 },
      ],
    });

    // Degrades gracefully when schedules / schedule_runs tables are missing in a minimal DB.
    const minimal = fixture({
      sessions: [old('u-min', NOW - 10 * D)],
      messages: [['u-min', 'user', null, 1, 'hi']],
    });
    execSql(minimal.db, 'DROP TABLE schedules; DROP TABLE schedule_runs;');
    const minRes = minimal.run(['list', '--json', 'e30', '--defer-prs']);
    expect(minRes.status, minRes.stderr).toBe(0);
    expect(JSON.parse(minRes.stdout).staleUserSessions).toEqual({
      count: 1,
      sample: [{ id: 'u-min', title: 'u-min', idleDays: 10 }],
    });
  });
});

describe('P0 V2: queue checks, unfinished interactions, unanswered turns, last-turn errors, dirty worktrees', () => {
  const dispatchedMeta = JSON.stringify({ origin: { kind: 'session' } });
  const orcaMeta = JSON.stringify({ origin: { kind: 'orca' } });
  const FIXER = '修复员 · 疏通 owner/repo#2丨1219';

  it('enforces queue checks across all session kinds (dispatched, worker, scheduled, watch-lead) without breaking approve-exec protection', () => {
    // Pure unit checks
    for (const extra of [
      { kind: 'dispatched', closeout: true, prStates: merged },
      { kind: 'worker', closeout: true, prStates: merged },
      { kind: 'scheduled', scheduledRun: { finishedAt: NOW - 40 * M, notified: false }, prStates: [] },
      { kind: 'watch-lead', superseded: true, prStates: merged },
    ]) {
      expect(toGateDecision({ session: session(), scheduleBound: false, queuedMessages: 2, nowMs: NOW, ...extra }))
        .toEqual({ archive: false, reason: '还有 2 条排队消息' });
      expect(toGateDecision({ session: session(), scheduleBound: false, queuedMessages: null, nowMs: NOW, ...extra }))
        .toEqual({ archive: false, reason: '排队消息读不到' });
    }

    const ended = NOW - 40 * M;
    const oneQueued = JSON.stringify([{ clientId: 'c1', text: 'pending msg' }]);
    const f = fixture({
      sessions: [
        session({ id: 'd-q' }),
        session({ id: 'd-badq' }),
        session({ id: 'd-ok' }),
        session({ id: 'w-q', orca_role: 'worker' }),
        session({ id: 's-q' }),
        session({ id: 'wl-q' }),
        session({ id: 'ae-q' }),
      ],
      origins: { 'd-q': 'session', 'd-badq': 'session', 'd-ok': 'session', 's-q': 'scheduler' },
      runs: [['r-q', 's-q', 'task-1', ended - M, ended, 'skipped']],
      refs: [['d-q', 12], ['d-ok', 12], ['w-q', 12], ['ae-q', 12]],
      watchLeads: [['wl-q', 12]],
      prs: { 12: 'MERGED' },
      issues: { 'PraiseZhu/x#88': 'OPEN' },
      issueComments: { 'PraiseZhu/x#88': [] },
      messages: [
        ['d-q', 'assistant', null, 2, '【已收尾】'],
        ['d-badq', 'assistant', null, 2, '【已收尾】'],
        ['d-ok', 'assistant', null, 2, '【已收尾】'],
        ['w-q', 'assistant', null, 2, '【已收尾】'],
        ['ae-q', 'user', dispatchedMeta, 1, '批准执行 PraiseZhu/x#88'],
        ['ae-q', 'assistant', null, 2, 'done'],
      ],
      queue: [
        ['d-q', oneQueued],
        ['d-badq', '{bad'],
        ['d-ok', '[]'],
        ['w-q', oneQueued],
        ['s-q', oneQueued],
        ['wl-q', oneQueued],
        ['ae-q', '[]'],
      ],
    });

    const check = f.run(['check', 'd-q', 'd-badq', 'd-ok', 'w-q', 's-q', 'wl-q', 'ae-q']);
    expect(check.status, check.stderr).toBe(0);
    expect(check.stdout.trim().split('\n')).toEqual([
      '跳过|d-q|还有 1 条排队消息',
      '跳过|d-badq|排队消息读不到',
      '放行|d-ok|PR 已结束：#12',
      '跳过|w-q|还有 1 条排队消息',
      '跳过|s-q|还有 1 条排队消息',
      '跳过|wl-q|还有 1 条排队消息',
      '跳过|ae-q|批准执行的 issue 还开着：PraiseZhu/x#88',
    ]);

    // Missing queue table fails closed for non-fixer candidates too.
    const noQueueTable = fixture({
      sessions: [session({ id: 'd-notbl' })],
      origins: { 'd-notbl': 'session' },
      messages: [['d-notbl', 'assistant', null, 2, '【已收尾】']],
      queueTable: false,
    });
    expect(noQueueTable.run(['check', 'd-notbl']).stdout.trim()).toBe('跳过|d-notbl|排队消息读不到');
  });

  it('blocks unanswered ask_user / plan_review across all kinds and allows answered or rewound interactions', () => {
    for (const extra of [
      { kind: 'dispatched', closeout: true, prStates: merged },
      { kind: 'worker', closeout: true, prStates: merged },
      { kind: 'scheduled', scheduledRun: { finishedAt: NOW - 40 * M, notified: false }, prStates: [] },
      { kind: 'watch-lead', superseded: true, prStates: merged },
      { kind: 'dispatched', session: session({ title: FIXER }), queuedMessages: 0, prStates: [] },
    ]) {
      expect(toGateDecision({ session: session(), scheduleBound: false, pendingInteraction: true, nowMs: NOW, ...extra }))
        .toEqual({ archive: false, reason: '等待用户回答或审批' });
    }

    const ended = NOW - 40 * M;
    const f = fixture({
      sessions: [
        session({ id: 'd-ask' }),
        session({ id: 'w-plan', orca_role: 'worker' }),
        session({ id: 'fx-ask', title: FIXER }),
        session({ id: 's-plan' }),
        session({ id: 'wl-ask', created_at: NOW - 8 * H }),
        session({ id: 'wl-new', created_at: NOW - 5 * H }),
        session({ id: 'd-answered' }),
        session({ id: 'd-rewound-ask' }),
      ],
      origins: { 'd-ask': 'session', 'fx-ask': 'session', 's-plan': 'scheduler', 'd-answered': 'session', 'd-rewound-ask': 'session' },
      runs: [['r-plan', 's-plan', 'task-1', ended - M, ended, 'skipped']],
      refs: [['d-ask', 12], ['w-plan', 12], ['d-answered', 12], ['d-rewound-ask', 12]],
      watchRetired: [{ sessionId: 'wl-ask', number: 24 }, { sessionId: 'wl-new', number: 24 }],
      prs: { 12: 'MERGED', 24: 'OPEN' },
      messages: [
        ['d-ask', 'assistant', null, 2, '【已收尾】'],
        ['d-ask', 'ask_user', null, 3, '请选择方案'],

        ['w-plan', 'user', orcaMeta, 1, 'start'],
        ['w-plan', 'assistant', null, 2, '【已收尾】'],
        ['w-plan', 'plan_review', null, 3, '请审批计划'],

        ['fx-ask', 'assistant', null, 2, 'error'],
        ['fx-ask', 'ask_user', null, 3, '确认操作'],

        ['s-plan', 'plan_review', null, 3, '审批'],

        ['wl-ask', 'assistant', null, 2, 'ok'],
        ['wl-ask', 'ask_user', null, 3, '等你确认'],

        ['d-answered', 'ask_user', null, 2, '请选择'],
        ['d-answered', 'user', dispatchedMeta, 3, '自动回答'],
        ['d-answered', 'assistant', null, 4, '【已收尾】'],

        ['d-rewound-ask', 'assistant', null, 2, '【已收尾】'],
        ['d-rewound-ask', 'ask_user', null, 3, '已撤回的提问'],
      ],
    });
    execSql(f.db, `
      ALTER TABLE messages ADD COLUMN rewind_at INTEGER;
      UPDATE messages SET rewind_at = 999 WHERE session_id = 'd-rewound-ask' AND role = 'ask_user';
    `);
    const check = f.run(['check', 'd-ask', 'w-plan', 'fx-ask', 's-plan', 'wl-ask', 'd-answered', 'd-rewound-ask']);
    expect(check.status, check.stderr).toBe(0);
    expect(check.stdout.trim().split('\n')).toEqual([
      '跳过|d-ask|等待用户回答或审批',
      '跳过|w-plan|等待用户回答或审批',
      '跳过|fx-ask|等待用户回答或审批',
      '跳过|s-plan|等待用户回答或审批',
      '跳过|wl-ask|等待用户回答或审批',
      '放行|d-answered|PR 已结束：#12',
      '放行|d-rewound-ask|PR 已结束：#12',
    ]);
    expect(f.calls()).toBe(1); // Only PR #12 checked once (cached) for d-answered & d-rewound-ask; blocked ones made 0 calls.
  });

  it('blocks unanswered user turns (first prompt & automated follow-up) for dispatched/worker/watch-lead while allowing fixer & scheduled', () => {
    expect(toGateDecision({ session: session(), kind: 'dispatched', scheduleBound: false, prStates: merged, pendingUserTurn: true, nowMs: NOW }))
      .toEqual({ archive: false, reason: '最新输入尚未完成回复' });
    expect(toGateDecision({ session: session(), kind: 'worker', scheduleBound: false, prStates: merged, pendingUserTurn: true, nowMs: NOW }))
      .toEqual({ archive: false, reason: '最新输入尚未完成回复' });
    expect(toGateDecision({ session: session(), kind: 'watch-lead', scheduleBound: false, superseded: true, prStates: [], pendingUserTurn: true, nowMs: NOW }))
      .toEqual({ archive: false, reason: '最新输入尚未完成回复' });
    expect(toGateDecision({ session: session({ title: FIXER }), kind: 'dispatched', scheduleBound: false, queuedMessages: 0, prStates: [], pendingUserTurn: true, nowMs: NOW }))
      .toEqual({ archive: true, reason: '对账修复员空闲满 2 小时' });
    expect(toGateDecision({ session: session(), kind: 'scheduled', scheduleBound: false, scheduledRun: { finishedAt: NOW - 40 * M, notified: false }, prStates: [], pendingUserTurn: true, nowMs: NOW }))
      .toEqual({ archive: true, reason: '定时任务本轮已结束' });

    const ended = NOW - 40 * M;
    const f = fixture({
      sessions: [
        session({ id: 'd-first-only' }),
        session({ id: 'd-auto-unanswered' }),
        session({ id: 'w-unanswered', orca_role: 'worker' }),
        session({ id: 'wl-unanswered', created_at: NOW - 8 * H }),
        session({ id: 'wl-newer', created_at: NOW - 5 * H }),
        session({ id: 'fx-unanswered', title: FIXER }),
        session({ id: 's-unanswered' }),
      ],
      origins: { 'd-first-only': 'session', 'd-auto-unanswered': 'session', 'fx-unanswered': 'session', 's-unanswered': 'scheduler' },
      runs: [['r-u', 's-unanswered', 'task-1', ended - M, ended, 'skipped']],
      refs: [['d-first-only', 12], ['d-auto-unanswered', 12], ['w-unanswered', 12]],
      watchRetired: [{ sessionId: 'wl-unanswered', number: 24 }, { sessionId: 'wl-newer', number: 24 }],
      prs: { 12: 'MERGED', 24: 'OPEN' },
      messages: [
        ['d-auto-unanswered', 'assistant', null, 2, '【已收尾】'],
        ['d-auto-unanswered', 'user', dispatchedMeta, 3, '新的自动指令还没回复'],
        ['w-unanswered', 'user', orcaMeta, 1, 'start'],
        ['w-unanswered', 'assistant', null, 2, 'ok'],
        ['w-unanswered', 'user', orcaMeta, 3, '追问还没回复'],
        ['wl-unanswered', 'user', null, 1, '盯梢指令还没回复'],
      ],
    });
    const check = f.run(['check', 'd-first-only', 'd-auto-unanswered', 'w-unanswered', 'wl-unanswered', 'fx-unanswered', 's-unanswered']);
    expect(check.status, check.stderr).toBe(0);
    expect(check.stdout.trim().split('\n')).toEqual([
      '跳过|d-first-only|最新输入尚未完成回复',
      '跳过|d-auto-unanswered|最新输入尚未完成回复',
      '跳过|w-unanswered|最新输入尚未完成回复',
      '跳过|wl-unanswered|最新输入尚未完成回复',
      '放行|fx-unanswered|对账修复员空闲满 2 小时',
      '放行|s-unanswered|定时任务本轮已结束',
    ]);
    expect(f.calls()).toBe(0);
  });

  it('blocks last-turn errors for dispatched/worker/watch-lead (including tie timestamp) while allowing recovered, rewound, fixer, and scheduled', () => {
    expect(toGateDecision({ session: session(), kind: 'dispatched', scheduleBound: false, closeout: true, prStates: merged, lastTurnErrored: true, nowMs: NOW }))
      .toEqual({ archive: false, reason: '最近一轮异常中断待排查' });
    expect(toGateDecision({ session: session(), kind: 'worker', scheduleBound: false, closeout: true, prStates: merged, lastTurnErrored: true, nowMs: NOW }))
      .toEqual({ archive: false, reason: '最近一轮异常中断待排查' });
    expect(toGateDecision({ session: session(), kind: 'watch-lead', scheduleBound: false, superseded: true, prStates: [], lastTurnErrored: true, nowMs: NOW }))
      .toEqual({ archive: false, reason: '最近一轮异常中断待排查' });
    expect(toGateDecision({ session: session({ title: FIXER }), kind: 'dispatched', scheduleBound: false, queuedMessages: 0, prStates: [], lastTurnErrored: true, nowMs: NOW }))
      .toEqual({ archive: true, reason: '对账修复员空闲满 2 小时' });
    expect(toGateDecision({ session: session(), kind: 'scheduled', scheduleBound: false, scheduledRun: { finishedAt: NOW - 40 * M, notified: true }, prStates: [], lastTurnErrored: true, nowMs: NOW }))
      .toEqual({ archive: true, reason: '定时任务本轮已结束' });

    const ended = NOW - 40 * M;
    const f = fixture({
      sessions: [
        session({ id: 'd-err' }),
        session({ id: 'd-tie' }),
        session({ id: 'd-recovered' }),
        session({ id: 'd-rewound-err' }),
        session({ id: 'w-err', orca_role: 'worker' }),
        session({ id: 'wl-err', created_at: NOW - 8 * H }),
        session({ id: 'wl-newer', created_at: NOW - 5 * H }),
        session({ id: 'fx-err', title: FIXER }),
        session({ id: 's-err' }),
      ],
      origins: { 'd-err': 'session', 'd-tie': 'session', 'd-recovered': 'session', 'd-rewound-err': 'session', 'fx-err': 'session', 's-err': 'scheduler' },
      runs: [['r-err', 's-err', 'task-1', ended - M, ended, 'failed']],
      refs: [['d-err', 12], ['d-tie', 12], ['d-recovered', 12], ['d-rewound-err', 12], ['w-err', 12]],
      watchRetired: [{ sessionId: 'wl-err', number: 24 }, { sessionId: 'wl-newer', number: 24 }],
      prs: { 12: 'MERGED', 24: 'OPEN' },
      messages: [
        ['d-err', 'assistant', null, 2, '【已收尾】'],
        ['d-err', 'error', null, 3, 'HTTP 500'],

        ['d-tie', 'assistant', null, 2, '【已收尾】'],
        ['d-tie', 'error', null, 2, 'same timestamp error'],

        ['d-recovered', 'error', null, 2, 'transient error'],
        ['d-recovered', 'assistant', null, 3, '恢复完成\n【已收尾】'],

        ['d-rewound-err', 'assistant', null, 2, '【已收尾】'],
        ['d-rewound-err', 'error', null, 3, 'rewound error'],

        ['w-err', 'assistant', null, 2, '【已收尾】'],
        ['w-err', 'error', null, 3, 'worker crash'],

        ['wl-err', 'assistant', null, 2, 'ok'],
        ['wl-err', 'error', null, 3, 'lead crash'],

        ['fx-err', 'assistant', null, 2, 'failed'],
        ['fx-err', 'error', null, 3, 'API 500'],

        ['s-err', 'error', null, 3, 'cron failed'],
      ],
    });
    execSql(f.db, `
      ALTER TABLE messages ADD COLUMN rewind_at INTEGER;
      UPDATE messages SET rewind_at = 999 WHERE session_id = 'd-rewound-err' AND role = 'error';
    `);
    const check = f.run(['check', 'd-err', 'd-tie', 'd-recovered', 'd-rewound-err', 'w-err', 'wl-err', 'fx-err', 's-err']);
    expect(check.status, check.stderr).toBe(0);
    expect(check.stdout.trim().split('\n')).toEqual([
      '跳过|d-err|最近一轮异常中断待排查',
      '跳过|d-tie|最近一轮异常中断待排查',
      '放行|d-recovered|PR 已结束：#12',
      '放行|d-rewound-err|PR 已结束：#12',
      '跳过|w-err|最近一轮异常中断待排查',
      '跳过|wl-err|最近一轮异常中断待排查',
      '放行|fx-err|对账修复员空闲满 2 小时',
      '放行|s-err|定时任务本轮已结束',
    ]);
  });

  it('blocks dirty or unreadable local worktrees on non-closeout PR sessions (including --defer-prs) while allowing closeout, clean, and nonexistent paths', () => {
    // Pure unit checks
    expect(toGateDecision({ session: session(), kind: 'dispatched', scheduleBound: false, prStates: merged, closeout: false, worktreeDirty: true, nowMs: NOW }))
      .toEqual({ archive: false, reason: '会话工作树仍有未提交改动' });
    expect(toGateDecision({ session: session(), kind: 'dispatched', scheduleBound: false, prStates: merged, closeout: true, worktreeDirty: true, nowMs: NOW }))
      .toEqual({ archive: true, reason: 'PR 已结束：#12' });

    const wtRoot = temporaryDirectory();
    const cleanRepo = join(wtRoot, 'clean-wt');
    const dirtyRepo = join(wtRoot, 'dirty-wt');
    const nonGitDir = join(wtRoot, 'not-a-repo');
    const missingDir = join(wtRoot, 'does-not-exist');
    mkdirSync(cleanRepo, { recursive: true });
    mkdirSync(dirtyRepo, { recursive: true });
    mkdirSync(nonGitDir, { recursive: true });
    for (const repo of [cleanRepo, dirtyRepo]) {
      execFileSync('git', ['init', '-q', repo]);
      execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com']);
      execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test']);
      writeFileSync(join(repo, 'README.md'), 'init\n');
      execFileSync('git', ['-C', repo, 'add', 'README.md']);
      execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'init']);
    }
    writeFileSync(join(dirtyRepo, 'uncommitted.txt'), 'wip\n');

    expect(isLocalWorktreeDirty(null)).toBe(false);
    expect(isLocalWorktreeDirty('')).toBe(false);
    expect(isLocalWorktreeDirty(missingDir)).toBe(false);
    expect(isLocalWorktreeDirty(cleanRepo)).toBe(false);
    expect(isLocalWorktreeDirty(dirtyRepo)).toBe(true);
    expect(isLocalWorktreeDirty(nonGitDir)).toBe(true);

    const f = fixture({
      sessions: [
        session({ id: 'd-dirty' }),
        session({ id: 'd-nongit' }),
        session({ id: 'd-dirty-closeout' }),
        session({ id: 'd-clean' }),
        session({ id: 'd-missing' }),
      ],
      origins: {
        'd-dirty': 'session',
        'd-nongit': 'session',
        'd-dirty-closeout': 'session',
        'd-clean': 'session',
        'd-missing': 'session',
      },
      messages: [
        ['d-dirty', 'assistant', null, 2, 'PR created'],
        ['d-nongit', 'assistant', null, 2, 'PR created'],
        ['d-dirty-closeout', 'assistant', null, 2, 'done\n【已收尾】'],
        ['d-clean', 'assistant', null, 2, 'PR created'],
        ['d-missing', 'assistant', null, 2, 'PR created'],
      ],
      refs: [['d-dirty', 12], ['d-nongit', 12], ['d-dirty-closeout', 12], ['d-clean', 12], ['d-missing', 12]],
      prs: { 12: 'MERGED' },
    });
    const q = (v) => `'${String(v).replace(/'/g, "''")}'`;
    execSql(f.db, `
      ALTER TABLE sessions ADD COLUMN worktree_path TEXT;
      UPDATE sessions SET worktree_path = ${q(dirtyRepo)} WHERE id IN ('d-dirty', 'd-dirty-closeout');
      UPDATE sessions SET worktree_path = ${q(nonGitDir)} WHERE id = 'd-nongit';
      UPDATE sessions SET worktree_path = ${q(cleanRepo)} WHERE id = 'd-clean';
      UPDATE sessions SET worktree_path = ${q(missingDir)} WHERE id = 'd-missing';
    `);

    // --defer-prs catches local dirty & unreadable worktrees BEFORE emitting pending and without any gh calls.
    const deferred = f.run(['list', '--json', 'e30', '--defer-prs']);
    expect(deferred.status, deferred.stderr).toBe(0);
    const parsed = JSON.parse(deferred.stdout);
    expect(parsed.lines).toEqual([]);
    expect(parsed.pending.map((p) => p.line).sort()).toEqual([
      'ARCHIVE_SESSION|d-clean|d-clean|PR 已结束：#12',
      'ARCHIVE_SESSION|d-dirty-closeout|d-dirty-closeout|PR 已结束：#12',
      'ARCHIVE_SESSION|d-missing|d-missing|PR 已结束：#12',
    ]);
    expect(f.calls()).toBe(0);

    // Direct check prints exact skip reasons for dirty & non-git worktrees.
    const check = f.run(['check', 'd-dirty', 'd-nongit', 'd-dirty-closeout', 'd-clean', 'd-missing']);
    expect(check.status, check.stderr).toBe(0);
    expect(check.stdout.trim().split('\n')).toEqual([
      '跳过|d-dirty|会话工作树仍有未提交改动',
      '跳过|d-nongit|会话工作树仍有未提交改动',
      '放行|d-dirty-closeout|PR 已结束：#12',
      '放行|d-clean|PR 已结束：#12',
      '放行|d-missing|PR 已结束：#12',
    ]);
  });

  it('uses --no-optional-locks and GIT_OPTIONAL_LOCKS=0 in isLocalWorktreeDirty and never invokes git on ineligible sessions', () => {
    const wtRoot = temporaryDirectory();
    const existingDir = join(wtRoot, 'wt');
    mkdirSync(existingDir, { recursive: true });

    const spySpawn = vi.fn(() => ({ status: 0, stdout: ' M file.js\n' }));
    expect(isLocalWorktreeDirty(existingDir, { spawn: spySpawn })).toBe(true);
    expect(spySpawn).toHaveBeenCalledTimes(1);
    expect(spySpawn).toHaveBeenCalledWith(
      'git',
      ['--no-optional-locks', '-C', existingDir, 'status', '--porcelain'],
      expect.objectContaining({
        encoding: 'utf8',
        timeout: 10_000,
        env: expect.objectContaining({ GIT_OPTIONAL_LOCKS: '0' }),
      }),
    );

    const freshTs = NOW - 2 * M;
    const f = fixture({
      sessions: [
        session({ id: 'd-running', active_turn_pid: 9999 }),
        session({ id: 'd-fresh', last_activity_at: freshTs, updated_at: freshTs, last_turn_ended_at: freshTs, active_turn_started_at: null }),
        session({ id: 'd-pinned', pinned_at: NOW - H }),
        session({ id: 'u-own' }),
        session({ id: 'd-queued' }),
        session({ id: 'd-errored' }),
        session({ id: 'd-pending-ask' }),
        session({ id: 'd-eligible-dirty' }),
      ],
      origins: {
        'd-running': 'session',
        'd-fresh': 'session',
        'd-pinned': 'session',
        'u-own': 'user',
        'd-queued': 'session',
        'd-errored': 'session',
        'd-pending-ask': 'session',
        'd-eligible-dirty': 'session',
      },
      refs: [
        ['d-running', 12],
        ['d-fresh', 12],
        ['d-pinned', 12],
        ['u-own', 12],
        ['d-queued', 12],
        ['d-errored', 12],
        ['d-pending-ask', 12],
        ['d-eligible-dirty', 12],
      ],
      queue: [['d-queued', JSON.stringify([{ text: 'queued' }])]],
      messages: [
        ['d-running', 'assistant', null, 2, 'working'],
        ['d-fresh', 'assistant', null, 2, 'done'],
        ['d-pinned', 'assistant', null, 2, 'done'],
        ['u-own', 'assistant', null, 2, 'done'],
        ['d-queued', 'assistant', null, 2, 'done'],
        ['d-errored', 'assistant', null, 2, 'done'],
        ['d-errored', 'error', null, 3, 'boom'],
        ['d-pending-ask', 'assistant', null, 2, 'done'],
        ['d-pending-ask', 'ask_user', null, 3, 'confirm?'],
        ['d-eligible-dirty', 'assistant', null, 2, 'done'],
      ],
    });
    const q = (v) => `'${String(v).replace(/'/g, "''")}'`;
    execSql(f.db, `
      ALTER TABLE sessions ADD COLUMN worktree_path TEXT;
      UPDATE sessions SET worktree_path = ${q(existingDir)};
    `);

    const dirtyProbe = vi.fn(() => true);
    vi.stubEnv('LETHE_CINDY_DB', f.db);
    vi.stubEnv('LETHE_WATCH_HOMES', f.home);
    try {
      const decisions = archiveGate.judgeSessions(
        ['d-running', 'd-fresh', 'd-pinned', 'u-own', 'd-queued', 'd-errored', 'd-pending-ask', 'd-eligible-dirty'],
        { nowMs: NOW, deferPrs: true, isWorktreeDirty: dirtyProbe },
      );
      expect(dirtyProbe).toHaveBeenCalledTimes(1);
      expect(dirtyProbe).toHaveBeenCalledWith(existingDir);
      expect(decisions.get('d-running')).toMatchObject({ archive: false, reason: '正在运行' });
      expect(decisions.get('d-fresh').archive).toBe(false);
      expect(decisions.get('d-fresh').reason).toContain('不到 10 分钟');
      expect(decisions.get('d-pinned')).toMatchObject({ archive: false, reason: '置顶会话由用户自己归档' });
      expect(decisions.get('u-own')).toMatchObject({ archive: false, reason: '用户自己开的会话由用户自己归档' });
      expect(decisions.get('d-queued')).toMatchObject({ archive: false, reason: '还有 1 条排队消息' });
      expect(decisions.get('d-errored')).toMatchObject({ archive: false, reason: '最近一轮异常中断待排查' });
      expect(decisions.get('d-pending-ask')).toMatchObject({ archive: false, reason: '等待用户回答或审批' });
      expect(decisions.get('d-eligible-dirty')).toMatchObject({ archive: false, reason: '会话工作树仍有未提交改动' });
      expect(decisions.get('d-eligible-dirty').pendingPrs).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('breaks same-timestamp ties by rowid DESC on pendingUserTurn (assistant->user blocked vs user->assistant allowed)', () => {
    const f = fixture({
      sessions: [
        session({ id: 'tie-a-then-u' }),
        session({ id: 'tie-u-then-a' }),
      ],
      origins: {
        'tie-a-then-u': 'session',
        'tie-u-then-a': 'session',
      },
      refs: [['tie-a-then-u', 12], ['tie-u-then-a', 12]],
      prs: { 12: 'MERGED' },
      messages: [
        // Identical created_at=10: assistant inserted first (lower rowid), automated user inserted second (higher rowid) -> pendingUserTurn = true.
        ['tie-a-then-u', 'assistant', null, 10, 'step 1'],
        ['tie-a-then-u', 'user', dispatchedMeta, 10, 'follow-up'],
        // Identical created_at=10: automated user inserted first (lower rowid), assistant inserted second (higher rowid) -> pendingUserTurn = false.
        ['tie-u-then-a', 'user', dispatchedMeta, 10, 'follow-up'],
        ['tie-u-then-a', 'assistant', null, 10, 'answered'],
      ],
    });
    const check = f.run(['check', 'tie-a-then-u', 'tie-u-then-a']);
    expect(check.status, check.stderr).toBe(0);
    expect(check.stdout.trim().split('\n')).toEqual([
      '跳过|tie-a-then-u|最新输入尚未完成回复',
      '放行|tie-u-then-a|PR 已结束：#12',
    ]);
  });

  it('handles legacy DBs lacking messages.agent_meta and messages.content gracefully and fails closed on rn > 1 userTakenOver', () => {
    const current = fixture({
      sessions: [session({ id: 'd-current' })],
      origins: { 'd-current': 'session' },
      messages: [['d-current', 'assistant', null, 2, 'done\n【已收尾】']],
      prs: { 12: 'MERGED' },
    });
    const legacy = fixture({
      sessions: [
        session({ id: 'w-legacy-ok', orca_role: 'worker' }),
        session({ id: 'w-legacy-followup', orca_role: 'worker' }),
      ],
      refs: [['w-legacy-ok', 12], ['w-legacy-followup', 12]],
      prs: { 12: 'MERGED' },
    });
    // Recreate messages table in legacy DB WITHOUT agent_meta and WITHOUT content columns.
    execSql(legacy.db, `
      DROP TABLE messages;
      CREATE TABLE messages (session_id TEXT, role TEXT, created_at INTEGER);
      INSERT INTO messages VALUES ('w-legacy-ok', 'user', 1);
      INSERT INTO messages VALUES ('w-legacy-ok', 'assistant', 2);
      INSERT INTO messages VALUES ('w-legacy-followup', 'user', 1);
      INSERT INTO messages VALUES ('w-legacy-followup', 'assistant', 2);
      INSERT INTO messages VALUES ('w-legacy-followup', 'user', 3);
      INSERT INTO messages VALUES ('w-legacy-followup', 'assistant', 4);
    `);

    const check = current.run(
      ['check', 'd-current', 'w-legacy-ok', 'w-legacy-followup'],
      '',
      { LETHE_CINDY_DB: `${current.db}${delimiter}${legacy.db}` },
    );
    expect(check.status, check.stderr).toBe(0);
    expect(check.stdout.trim().split('\n')).toEqual([
      '放行|d-current|派发会话已标记收尾',
      '放行|w-legacy-ok|PR 已结束：#12',
      '跳过|w-legacy-followup|用户已亲自发言接管，由用户自己归档',
    ]);
  });
});
