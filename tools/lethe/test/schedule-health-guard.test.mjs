// 全量定时健康审计（#350 SC1）：构造测试库，核对连错判定、skipped/aborted 不计入、
// 高档位 / 未配模型 / 绑定会话异常识别、白名单暂停建议、防重发与只读降级。
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SCHEDULE_HEALTH_STATE_FILE,
  countConsecutiveFailures,
  runScheduleHealthGuard,
} from '../scripts/schedule-health-guard.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/schedule-health-guard.mjs', import.meta.url));
const NOW = Date.UTC(2026, 11, 18, 3, 0);
const temps = [];
const makeDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'lethe-schedule-health-'));
  temps.push(dir);
  return dir;
};
afterEach(() => {
  while (temps.length) rmSync(temps.pop(), { recursive: true, force: true });
});

const SCHEMA = `
  CREATE TABLE schedules (id TEXT, name TEXT, status TEXT, effort TEXT, model TEXT, model_group TEXT, execution_mode TEXT,
    persistent_session INTEGER, target_session_id TEXT);
  CREATE TABLE schedule_runs (id TEXT, schedule_id TEXT, session_id TEXT, fired_at INTEGER, finished_at INTEGER, status TEXT, error_msg TEXT);
  CREATE TABLE sessions (id TEXT, status TEXT, archived_at INTEGER, total_token_usage INTEGER, list_message_count INTEGER);
`;

// statuses 从旧到新写入。
function buildDb(dir, { schedules = [], runs = {}, sessions = [], schema = SCHEMA } = {}) {
  const file = join(dir, 'cindy-fixture.db');
  const db = new DatabaseSync(file);
  db.exec(schema);
  if (!schedules.length && !Object.keys(runs).length && !sessions.length) {
    db.close();
    return file;
  }
  const sch = db.prepare(`INSERT INTO schedules (id, name, status, effort, model, model_group, execution_mode, persistent_session, target_session_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const s of schedules) {
    sch.run(s.id, s.name ?? s.id, s.status ?? 'active', s.effort ?? null, 'model' in s ? s.model : 'm', s.model_group ?? null,
      s.execution_mode ?? 'agent', s.persistent_session ?? 0, s.target_session_id ?? null);
  }
  const run = db.prepare('INSERT INTO schedule_runs (id, schedule_id, fired_at, finished_at, status, error_msg) VALUES (?, ?, ?, ?, ?, ?)');
  for (const [scheduleId, statuses] of Object.entries(runs)) {
    statuses.forEach((status, i) => {
      const at = NOW - (statuses.length - i) * 600_000;
      run.run(`${scheduleId}-r${i}`, scheduleId, at, at + 1000, status, status === 'failed' ? `boom ${i}` : null);
    });
  }
  const ses = db.prepare('INSERT INTO sessions (id, status, archived_at, total_token_usage, list_message_count) VALUES (?, ?, ?, ?, ?)');
  for (const s of sessions) ses.run(s.id, s.status ?? 'active', s.archived_at ?? null, s.tokens ?? 0, s.messages ?? 0);
  db.close();
  return file;
}

function fingerprint(dir, file) {
  return { hash: createHash('sha256').update(readFileSync(file)).digest('hex'), files: readdirSync(dir).sort() };
}

const FIXTURE = {
  schedules: [
    { id: 'fail-3', name: '漏交巡检' },
    { id: 'fail-2', name: '只败两次' },
    { id: 'recovered' },
    { id: 'skips-only' },
    { id: 'paused-fail', status: 'paused' },
    { id: 'max-agent', effort: 'max' },
    { id: 'max-script', effort: 'max', execution_mode: 'script' },
    { id: 'max-allowed', name: '点名放行', effort: 'max' },
    { id: 'high-ok', effort: 'high' },
    { id: 'no-model', model: null },
    { id: 'group-only', model: null, model_group: 'praise-small-logic' },
    { id: 'script-no-model', model: null, execution_mode: 'script' },
    { id: 'bound-archived', persistent_session: 1, target_session_id: 's-archived' },
    { id: 'bound-archived-at', target_session_id: 's-archived-at' },
    { id: 'bound-bloated', target_session_id: 's-big' },
    { id: 'bound-missing', target_session_id: 's-gone' },
    { id: 'bound-ok', target_session_id: 's-ok' },
  ],
  runs: {
    // 连续 3 次失败，中间夹着 skipped / aborted / interrupted，不打断也不计数。
    'fail-3': ['success', 'failed', 'skipped', 'failed', 'aborted', 'interrupted', 'failed', 'skipped'],
    // 2 次失败 + 一串 skipped：skipped 不能被算成失败凑够 3 次。
    'fail-2': ['success', 'failed', 'skipped', 'skipped', 'failed', 'skipped', 'aborted', 'aborted'],
    recovered: ['failed', 'failed', 'failed', 'success'],
    'skips-only': ['skipped', 'skipped', 'skipped', 'aborted', 'aborted', 'aborted'],
    'paused-fail': ['failed', 'failed', 'failed', 'failed'],
  },
  sessions: [
    { id: 's-archived', status: 'archived' },
    { id: 's-archived-at', status: 'active', archived_at: NOW - 1000 },
    { id: 's-big', tokens: 80_000_000, messages: 120 },
    { id: 's-ok', tokens: 1_000_000, messages: 50 },
  ],
};

describe('countConsecutiveFailures', () => {
  it('counts only failed runs until the latest success, skipping skipped/aborted/interrupted/running', () => {
    const newestFirst = (list) => list.map((status) => ({ status })).reverse();
    expect(countConsecutiveFailures(newestFirst(['success', 'failed', 'skipped', 'failed', 'aborted', 'failed'])).count).toBe(3);
    expect(countConsecutiveFailures(newestFirst(['failed', 'failed', 'success', 'failed'])).count).toBe(1);
    expect(countConsecutiveFailures(newestFirst(['skipped', 'aborted', 'interrupted', 'running', 'skipped'])).count).toBe(0);
    expect(countConsecutiveFailures(newestFirst(['failed', 'failed', 'failed', 'running'])).count).toBe(3);
    expect(countConsecutiveFailures([]).count).toBe(0);
  });
});

describe('schedule-health-guard on a constructed database (SC1)', () => {
  it('flags ≥3 consecutive failures, effort=max, unset model and archived/missing/bloated bound sessions', () => {
    const dir = makeDir();
    const dbPath = buildDb(dir, FIXTURE);
    const result = runScheduleHealthGuard({ dbPath, nowMs: NOW, options: { allowHighEffort: ['点名放行'], pauseAllowlist: ['fail-3', 'max-agent'] } });
    expect(result.ok).toBe(true);
    expect(result.activeSchedules).toBe(FIXTURE.schedules.length - 1);
    const got = result.findings.map((f) => `${f.kind}:${f.scheduleId}`).sort();
    expect(got).toEqual([
      'bound-archived:bound-archived',
      'bound-archived:bound-archived-at',
      'bound-bloated:bound-bloated',
      'bound-missing:bound-missing',
      'consecutive-failures:fail-3',
      'high-effort:max-agent',
      'model-unset:no-model',
    ]);
    const fail = result.findings.find((f) => f.kind === 'consecutive-failures');
    expect(fail).toMatchObject({ count: 3, name: '漏交巡检', lastError: 'boom 6' });
    // 只有白名单里且真的连错的任务进暂停建议；max-agent 在白名单但没连错，不建议暂停。
    expect(result.suggestedPause).toEqual([{ scheduleId: 'fail-3', name: '漏交巡检', count: 3 }]);
    expect(result.summaryText).toContain('「漏交巡检」连续失败 3 次');
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
  });

  it('never counts skipped/aborted as failures even when they dominate recent runs', () => {
    const dir = makeDir();
    const dbPath = buildDb(dir, {
      schedules: [{ id: 'gate' }],
      runs: { gate: ['failed', 'failed', ...Array(15).fill('skipped'), 'aborted', 'aborted'] },
    });
    const result = runScheduleHealthGuard({ dbPath, nowMs: NOW });
    expect(result.ok).toBe(true);
    expect(result.findings).toEqual([]);
  });

  it('still detects 3 consecutive failures when separated or followed by more than recentRunsPerSchedule skipped runs', () => {
    const dir = makeDir();
    const dbPath = buildDb(dir, {
      schedules: [{ id: 'gate-fail' }, { id: 'gate-recovered' }],
      runs: {
        'gate-fail': ['failed', ...Array(12).fill('skipped'), 'failed', ...Array(12).fill('skipped'), 'failed', ...Array(10).fill('skipped')],
        'gate-recovered': ['failed', 'failed', ...Array(15).fill('skipped'), 'success', ...Array(15).fill('skipped'), 'failed', 'failed'],
      },
    });
    const result = runScheduleHealthGuard({ dbPath, nowMs: NOW });
    expect(result.ok).toBe(true);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({ kind: 'consecutive-failures', scheduleId: 'gate-fail', count: 3 });
  });

  it('dedups findings through its own state file and re-reports after the renotify window', () => {
    const dir = makeDir();
    const stateDir = join(dir, 'state');
    const dbPath = buildDb(dir, FIXTURE);
    const first = runScheduleHealthGuard({ dbPath, stateDir, nowMs: NOW });
    expect(first.newFindings.length).toBe(first.findings.length);
    const second = runScheduleHealthGuard({ dbPath, stateDir, nowMs: NOW + 30 * 60_000 });
    expect(second.findings.length).toBe(first.findings.length);
    expect(second.newFindings).toEqual([]);
    const later = runScheduleHealthGuard({ dbPath, stateDir, nowMs: NOW + 25 * 3_600_000 });
    expect(later.newFindings.length).toBe(first.findings.length);
    expect(readdirSync(stateDir)).toEqual([SCHEDULE_HEALTH_STATE_FILE]);
  });

  it('does not write state when write=false (preview)', () => {
    const dir = makeDir();
    const stateDir = join(dir, 'state');
    const dbPath = buildDb(dir, FIXTURE);
    runScheduleHealthGuard({ dbPath, stateDir, nowMs: NOW, write: false });
    expect(existsSync(stateDir)).toBe(false);
  });

  it('leaves the database byte-for-byte unchanged and creates no -wal/-shm files', () => {
    const dir = makeDir();
    const dbPath = buildDb(dir, FIXTURE);
    const before = fingerprint(dir, dbPath);
    runScheduleHealthGuard({ dbPath, nowMs: NOW });
    const cli = spawnSync(process.execPath, [SCRIPT, '--db', dbPath], { encoding: 'utf8' });
    expect(cli.status).toBe(0);
    expect(JSON.parse(cli.stdout)).toMatchObject({ ok: true, guard: 'schedule-health' });
    expect(fingerprint(dir, dbPath)).toEqual(before);
  });

  it('tolerates older schemas that lack optional columns', () => {
    const dir = makeDir();
    const dbPath = buildDb(dir, {
      schema: `CREATE TABLE schedules (id TEXT, name TEXT, status TEXT, effort TEXT, model TEXT, model_group TEXT, execution_mode TEXT,
          persistent_session INTEGER, target_session_id TEXT);
        CREATE TABLE schedule_runs (id TEXT, schedule_id TEXT, fired_at INTEGER, finished_at INTEGER, status TEXT, error_msg TEXT);
        CREATE TABLE sessions (id TEXT, status TEXT, archived_at INTEGER, total_token_usage INTEGER, list_message_count INTEGER);`,
      schedules: [{ id: 'a' }],
      runs: { a: ['failed', 'failed', 'failed'] },
    });
    // 去掉可选字段后重建：只保留必需字段。
    const db = new DatabaseSync(dbPath);
    db.exec(`CREATE TABLE s2 AS SELECT id, status FROM schedules; DROP TABLE schedules; ALTER TABLE s2 RENAME TO schedules;
      CREATE TABLE r2 AS SELECT schedule_id, status, fired_at FROM schedule_runs; DROP TABLE schedule_runs; ALTER TABLE r2 RENAME TO schedule_runs;`);
    db.close();
    const result = runScheduleHealthGuard({ dbPath, nowMs: NOW });
    expect(result.ok).toBe(true);
    expect(result.findings.map((f) => f.kind)).toEqual(['consecutive-failures']);
  });

  it('degrades to a readable error instead of throwing when the database is missing, unknown or locked', () => {
    const dir = makeDir();
    const missing = runScheduleHealthGuard({ dbPath: join(dir, 'nope.db'), nowMs: NOW });
    expect(missing).toMatchObject({ ok: false, findings: [], newFindings: [] });
    expect(missing.error).toContain('会话库不存在');

    const noRuns = buildDb(dir, { schema: 'CREATE TABLE schedules (id TEXT, status TEXT);' });
    const unknown = runScheduleHealthGuard({ dbPath: noRuns, nowMs: NOW });
    expect(unknown.ok).toBe(false);
    expect(unknown.error).toMatch(/schedule_runs|表结构/);

    const busy = runScheduleHealthGuard({ dbPath: noRuns, nowMs: NOW,
      readTables: () => { throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 }); } });
    expect(busy.ok).toBe(false);
    expect(busy.error).toContain('会话库忙');
    expect(busy.summaryText).toContain('读不到');

    const cli = spawnSync(process.execPath, [SCRIPT, '--db', join(dir, 'nope.db')], { encoding: 'utf8' });
    expect(cli.status).toBe(1);
    expect(JSON.parse(cli.stdout)).toMatchObject({ ok: false });
  });

  it('retries once when the catalog changes mid-read', () => {
    let calls = 0;
    const result = runScheduleHealthGuard({ dbPath: '/x.db', nowMs: NOW, readTables: () => {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error('session-catalog-changed'), { code: 'session-catalog-changed' });
      return { schedules: [], runsBySchedule: new Map(), sessions: new Map() };
    } });
    expect(calls).toBe(2);
    expect(result.ok).toBe(true);
  });

  it('classifies P0 vs P1/P2 severities and downgrades one-off tasks (recurring=0) to P2 with oneOff=true', () => {
    const dir = makeDir();
    const schemaWithRecurring = `
      CREATE TABLE schedules (id TEXT, name TEXT, status TEXT, effort TEXT, model TEXT, model_group TEXT, execution_mode TEXT,
        persistent_session INTEGER, target_session_id TEXT, recurring INTEGER);
      CREATE TABLE schedule_runs (id TEXT, schedule_id TEXT, session_id TEXT, fired_at INTEGER, finished_at INTEGER, status TEXT, error_msg TEXT);
      CREATE TABLE sessions (id TEXT, status TEXT, archived_at INTEGER, total_token_usage INTEGER, list_message_count INTEGER);
    `;
    const dbPath = join(dir, 'recurring.db');
    const db = new DatabaseSync(dbPath);
    db.exec(schemaWithRecurring);
    const ins = db.prepare(`INSERT INTO schedules (id, name, status, effort, model, model_group, execution_mode, persistent_session, target_session_id, recurring)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    ins.run('rec-fail', '循环失败', 'active', 'medium', 'm', null, 'agent', 0, null, 1);
    ins.run('rec-max', '循环高档', 'active', 'max', 'm', null, 'agent', 0, null, 1);
    ins.run('rec-bloat', '循环膨胀', 'active', 'medium', 'm', null, 'agent', 1, 's-bloat', 1);
    ins.run('rec-nomodel', '循环无模型', 'active', 'medium', null, null, 'agent', 0, null, 1);
    ins.run('oneoff-max', '一次性高档', 'active', 'max', null, null, 'agent', 1, 's-bloat', 0);
    ins.run('oneoff-missing', '一次性缺失', 'active', 'medium', 'm', null, 'agent', 1, 's-missing', 0);
    const run = db.prepare('INSERT INTO schedule_runs (id, schedule_id, fired_at, finished_at, status, error_msg) VALUES (?, ?, ?, ?, ?, ?)');
    for (let i = 0; i < 3; i += 1) run.run(`rf-${i}`, 'rec-fail', NOW - (3 - i) * 60_000, NOW, 'failed', 'err');
    db.prepare('INSERT INTO sessions (id, status, archived_at, total_token_usage, list_message_count) VALUES (?, ?, ?, ?, ?)')
      .run('s-bloat', 'active', null, 80_000_000, 100);
    db.close();

    const stateDir = join(dir, 'state');
    const first = runScheduleHealthGuard({ dbPath, stateDir, nowMs: NOW });
    expect(first.ok).toBe(true);

    const byKey = new Map(first.findings.map((f) => [`${f.kind}:${f.scheduleId}`, f]));
    expect(byKey.get('consecutive-failures:rec-fail')).toMatchObject({ severity: 'P0' });
    expect(byKey.get('bound-missing:oneoff-missing')).toMatchObject({ severity: 'P0' });
    expect(byKey.get('high-effort:rec-max')).toMatchObject({ severity: 'P1' });
    expect(byKey.get('high-effort:rec-max').oneOff).toBeUndefined();
    expect(byKey.get('bound-bloated:rec-bloat')).toMatchObject({ severity: 'P1' });
    expect(byKey.get('model-unset:rec-nomodel')).toMatchObject({ severity: 'P2' });
    expect(byKey.get('high-effort:oneoff-max')).toMatchObject({ severity: 'P2', oneOff: true });
    expect(byKey.get('model-unset:oneoff-max')).toMatchObject({ severity: 'P2', oneOff: true });
    expect(byKey.get('bound-bloated:oneoff-max')).toMatchObject({ severity: 'P2', oneOff: true });

    expect(first.p0Findings.map((f) => `${f.kind}:${f.scheduleId}`).sort()).toEqual([
      'bound-missing:oneoff-missing',
      'consecutive-failures:rec-fail',
    ]);
    expect(first.newP0Findings).toHaveLength(2);
    expect(first.digestFindings).toHaveLength(6);
    expect(first.newDigestFindings).toHaveLength(6);

    const second = runScheduleHealthGuard({ dbPath, stateDir, nowMs: NOW + 30 * 60_000 });
    expect(second.p0Findings).toHaveLength(2);
    expect(second.newP0Findings).toEqual([]);
    expect(second.digestFindings).toHaveLength(6);
    expect(second.newDigestFindings).toEqual([]);
  });
});
