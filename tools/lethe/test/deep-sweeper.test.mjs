// #17 深度版：跨机会话归档（SC5）、恢复包瘦身（SC6）、两个 Cindy 目录都清过期包（SC7）。
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readObservedLocalArchives } from '../scripts/archive-gate.mjs';
import { captureRecovery, verifyRecovery } from '../scripts/cleanup-recovery.mjs';
import {
  buildArchiveBatches,
  buildPrStateResolver,
  runArchiveList,
  runDeviceArchiveGate,
  toArchiveCandidates,
  toArchiveTarget,
  toSessionArchiveDecision,
} from '../scripts/fleet-sweeper.mjs';
import { evaluateSafetyGates } from '../scripts/lib/branch-equivalence.mjs';
import { collectInventory, executePlan } from '../scripts/lethe-agent.mjs';
import { readSessionFacts } from '../scripts/session-evidence.mjs';

const owned = [];
afterEach(() => { while (owned.length) rmSync(owned.pop(), { recursive: true, force: true }); });
const temp = (prefix) => { const d = realpathSync(mkdtempSync(join(tmpdir(), prefix))); owned.push(d); return d; };
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const NOW = Date.UTC(2026, 10, 29, 10, 0, 0);
const HOUR = 3_600_000;
const windowsWithoutSqlite = process.platform === 'win32'
  && spawnSync('sqlite3', ['-version']).error?.code === 'ENOENT';
const POLICY = { scratchIdleHours: 24, equivalentBranchIdleHours: 48, emptyBranchProtectHours: 72, protectedBranches: ['main'] };
const M1 = { id: 'm1-max', os: 'darwin', cindyDeviceId: 'DEV-M1', agentScript: '/x/lethe-agent.mjs' };
const M4 = { id: 'm4-pro', os: 'darwin', cindyDeviceId: 'DEV-M4' };

const session = (over = {}) => ({
  id: 's1', status: 'active', title: 'Worker · reviewer · prereview', source: null, orca_role: 'worker', pinned_at: null,
  active_turn_started_at: null, active_turn_pid: null, last_turn_ended_at: NOW - 3 * HOUR, last_activity_at: NOW - 3 * HOUR,
  updated_at: NOW - 3 * HOUR, created_at: NOW - 30 * HOUR, ...over,
});
const fact = (over = {}, sessionOver = {}) => ({
  session: session(sessionOver), origin: 'orca', botLinked: false, scheduleBound: false, workerStatus: 'idle', leadSessionId: 'lead',
  prRefs: [{ slug: 'xindong/mivo-canvas-plugin', number: 2954 }], ...over,
});
const merged = () => 'MERGED';

const heldCandidate = (over = {}) => ({
  kind: 'branch', repoRoot: '/r/Project Mivo', repoName: 'Project Mivo', defaultBranch: 'main', branch: 'cindy/curious-goodall',
  headOid: 'a'.repeat(40), worktreePath: '/r/Project Mivo/.cindy-worktrees/curious-goodall', isPrimary: false, locked: false,
  hasKeepSentinel: false, dirty: false, occupied: false, sessionEvidence: { ok: true, active: true, terminal: false },
  activeSessionIds: ['s1'], runtimeReferenced: { ok: true, referenced: false }, orcaLedgerActive: false,
  equivalence: { kind: 'diverged', ahead: 3, behind: 1 }, idleHours: 20, ...over,
});
const MERGED_PR = { ok: true, open: false, state: 'MERGED', number: 2954 };

describe('session archive decision (SC5, same rules as archive-gate)', () => {
  it('keeps a session when an older remote agent omits schedule binding evidence', () => {
    const old = fact();
    delete old.scheduleBound;
    expect(toSessionArchiveDecision(old, merged, NOW)).toMatchObject({ archive: false, reason: '定时任务绑定情况不可确认为无绑定' });
    expect(toSessionArchiveDecision(fact({ scheduleBound: 'false' }), merged, NOW).archive).toBe(false);
  });
  it('archives a stopped worker / dispatched session whose PRs are all finished', () => {
    expect(toSessionArchiveDecision(fact(), merged, NOW)).toMatchObject({ archive: true });
    expect(toSessionArchiveDecision(fact({ origin: 'session' }, { orca_role: null }), merged, NOW)).toMatchObject({ archive: true });
  });

  it('never archives user-opened, pinned, bot, running, recently active, open-PR or unknown-PR sessions', () => {
    expect(toSessionArchiveDecision(fact({ origin: 'user' }, { orca_role: null }), merged, NOW).archive).toBe(false);
    expect(toSessionArchiveDecision(fact({ origin: null }, { orca_role: null }), merged, NOW).archive).toBe(false);
    expect(toSessionArchiveDecision(fact({}, { pinned_at: NOW - 100 * HOUR }), merged, NOW).archive).toBe(false);
    expect(toSessionArchiveDecision(fact({ botLinked: true }), merged, NOW).archive).toBe(false);
    expect(toSessionArchiveDecision(fact({}, { active_turn_pid: 4242 }), merged, NOW).archive).toBe(false);
    expect(toSessionArchiveDecision(fact({ workerStatus: 'running' }), merged, NOW).archive).toBe(false);
    expect(toSessionArchiveDecision(fact({}, { last_activity_at: NOW - 5 * 60_000, updated_at: NOW - 5 * 60_000, last_turn_ended_at: NOW - 5 * 60_000 }), merged, NOW).archive).toBe(false);
    expect(toSessionArchiveDecision(fact(), () => 'OPEN', NOW).archive).toBe(false);
    expect(toSessionArchiveDecision(fact(), () => 'UNKNOWN', NOW).archive).toBe(false);
    expect(toSessionArchiveDecision(fact({ prRefs: [] }), merged, NOW).archive).toBe(false);
    expect(toSessionArchiveDecision(undefined, merged, NOW).archive).toBe(false);
  });

  it('rejects sessions with userTakenOver, pendingInteraction, pendingUserTurn, or lastTurnErrored in both toSessionArchiveDecision and toArchiveCandidates', () => {
    const base = { dev: M1, selfId: 'm4-pro', prLookup: MERGED_PR, prStateOf: merged, policy: POLICY, nowMs: NOW };
    const cases = [
      [{ userTakenOver: true }, '用户已亲自发言接管，由用户自己归档'],
      [{ pendingInteraction: true }, '等待用户回答或审批'],
      [{ pendingUserTurn: true }, '最新输入尚未完成回复'],
      [{ lastTurnErrored: true }, '最近一轮异常中断待排查'],
    ];
    for (const [flag, expectedReason] of cases) {
      expect(toSessionArchiveDecision(fact(flag), merged, NOW)).toMatchObject({ archive: false, reason: expectedReason });
      expect(toArchiveCandidates({ ...base, candidate: heldCandidate(), sessionFacts: { s1: fact(flag) } })).toEqual([]);
    }
    // Omitting all four flags preserves backwards-compatible defaults (false -> eligible).
    expect(toSessionArchiveDecision(fact(), merged, NOW)).toMatchObject({ archive: true });
    expect(toArchiveCandidates({ ...base, candidate: heldCandidate(), sessionFacts: { s1: fact() } })).toHaveLength(1);
  });

  it('lists eligible Cindy worktree sessions without planning to delete the worktree', () => {
    const base = { dev: M1, selfId: 'm4-pro', prLookup: MERGED_PR, prStateOf: merged, policy: POLICY, nowMs: NOW };
    const picked = toArchiveCandidates({ ...base, candidate: heldCandidate(), sessionFacts: { s1: fact() } });
    expect(picked).toEqual([expect.objectContaining({ device: 'm1-max', target: 'DEV-M1::s1', sessionId: 's1', repo: 'Project Mivo' })]);
    expect(evaluateSafetyGates(heldCandidate({ prLookup: MERGED_PR, sessionEvidence: { ok: true, terminal: true } })))
      .toMatchObject({ decision: 'keep', action: 'none' });
    // 工作树还有别的拒因：不动会话
    expect(toArchiveCandidates({ ...base, candidate: heldCandidate({ dirty: true }), sessionFacts: { s1: fact() } })).toEqual([]);
    expect(toArchiveCandidates({ ...base, candidate: heldCandidate({ hasKeepSentinel: true }), sessionFacts: { s1: fact() } })).toEqual([]);
    expect(toArchiveCandidates({ ...base, prLookup: { ok: true, open: true }, candidate: heldCandidate(), sessionFacts: { s1: fact() } })).toEqual([]);
    // 两个会话里有一个不能归档：一个都不动
    const two = heldCandidate({ activeSessionIds: ['s1', 's2'] });
    expect(toArchiveCandidates({ ...base, candidate: two, sessionFacts: { s1: fact(), s2: fact({ origin: 'user' }, { id: 's2', orca_role: null }) } })).toEqual([]);
    // 没配 Cindy 设备 id 的电脑不出名单；中枢本机用 local::
    expect(toArchiveCandidates({ ...base, dev: { id: 'm2-air' }, candidate: heldCandidate(), sessionFacts: { s1: fact() } })).toEqual([]);
    expect(toArchiveTarget(M4, 'm4-pro', 's9')).toBe('local::s9');
  });
});

describe('hourly archive-list discovers candidates directly on each workstation (#23)', () => {
  const M3 = { id: 'm3max', os: 'darwin', cindyDeviceId: 'DEV-M3' };
  const M2 = { id: 'm2-air', os: 'darwin', cindyDeviceId: 'DEV-M2' };
  const WIN = { id: 'praise-playstation', os: 'win32', cindyDeviceId: 'DEV-WIN' };
  const setup = (workstations = [M4, M1, M3, M2, WIN], overrides = {}) => ({
    stateDir: temp('lethe-archive-list-'), workstations, archivePolicy: {}, ...overrides,
  });
  const response = (...lines) => ({ ok: true, stdout: JSON.stringify({ version: 2, lines, pending: [] }) });
  const candidate = (id) => 'ARCHIVE_SESSION|' + id + '|Finished|PR 已结束：#2954';
  const run = (config, runGate, nowMs = NOW) => runArchiveList({ config, nowMs, adapters: { selfId: 'm4-pro', runGate } });

  it('includes all workstations and no-worktree sessions without a patrol report (SC1, SC5)', async () => {
    const config = setup();
    const runGate = vi.fn((dev) => response(candidate(dev.id + '-done')));
    const result = await run(config, runGate);
    expect(runGate.mock.calls.map(([dev]) => dev.id)).toEqual(['m4-pro', 'm1-max', 'm3max', 'm2-air', 'praise-playstation']);
    expect(result).toEqual({ exitCode: 0, notes: [], lines: [
      'ARCHIVE_SESSION|m4-pro-done|m4-pro|Finished|PR 已结束：#2954',
      'ARCHIVE_SESSION|DEV-M1::m1-max-done|m1-max|Finished|PR 已结束：#2954',
      'ARCHIVE_SESSION|DEV-M3::m3max-done|m3max|Finished|PR 已结束：#2954',
      'ARCHIVE_SESSION|DEV-M2::m2-air-done|m2-air|Finished|PR 已结束：#2954',
      'ARCHIVE_SESSION|DEV-WIN::praise-playstation-done|praise-playstation|Finished|PR 已结束：#2954',
    ] });
  });

  it.skipIf(windowsWithoutSqlite)('records hourly local candidates so their completed archives appear in the next report', async () => {
    const config = setup([M4]);
    const dbFile = join(config.stateDir, 'cindy.db');
    const db = new DatabaseSync(dbFile);
    db.exec('CREATE TABLE sessions (id TEXT, title TEXT, status TEXT, archived_at INTEGER);');
    db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?)').run('hourly', 'Hourly session', 'archived', NOW + 1000);
    db.close();
    const result = await run(config, () => response('ARCHIVE_SESSION|hourly|Hourly session|settled'));
    expect(result).toMatchObject({ exitCode: 0, lines: ['ARCHIVE_SESSION|hourly|m4-pro|Hourly session|settled'] });
    vi.stubEnv('LETHE_CINDY_DB', dbFile);
    try {
      expect(readObservedLocalArchives(config.stateDir, NOW, NOW + 2000))
        .toEqual([{ sessionId: 'hourly', title: 'Hourly session', archivedAt: new Date(NOW + 1000).toISOString() }]);
    } finally { vi.unstubAllEnvs(); }
  });

  it('reports an hourly journal failure while still outputting the validated candidate', async () => {
    const config = setup([M4]);
    mkdirSync(join(config.stateDir, 'hourly-local-archive-candidates.json'));
    const result = await run(config, () => response('ARCHIVE_SESSION|hourly|Hourly session|settled'));
    expect(result).toMatchObject({ exitCode: 0, lines: ['ARCHIVE_SESSION|hourly|m4-pro|Hourly session|settled'] });
    expect(result.notes).toEqual([expect.stringContaining('本机会话候选登记失败')]);
  });

  it('returns exit 2 on an empty list regardless of missing, stale or fresh patrol data (SC6)', async () => {
    const config = setup([M1]);
    const reportPath = join(config.stateDir, 'last_fleet_report.json');
    expect((await run(config, () => response())).exitCode).toBe(2);
    writeFileSync(reportPath, JSON.stringify({ timestamp: new Date(NOW - 3 * HOUR).toISOString(),
      sessionsToArchive: [{ device: M1.id, sessionId: 'old-report' }] }));
    expect((await run(config, () => response())).exitCode).toBe(2);
    writeFileSync(reportPath, JSON.stringify({ timestamp: new Date(NOW).toISOString(), sessionsToArchive: [] }));
    expect((await run(config, () => response())).exitCode).toBe(2);
  });

  it.each([
    ['SSH', () => ({ ok: false, stderr: 'ssh unreachable', stdout: response(candidate('partial')).stdout }), 'ssh unreachable'],
    ['timeout', () => ({ ok: false, timedOut: true, stdout: response(candidate('partial')).stdout }), '归档判断超时（60000 ms）'],
    ['malformed JSON', () => ({ ok: true, stdout: 'bad' }), '归档判断输出不是有效 JSON'],
    ['invalid candidate after a valid one', () => response(candidate('partial'), 'invalid'), '归档候选行格式不对或 ID 重复'],
    ['gate error', () => { throw new Error('数据库不可用'); }, '数据库不可用'],
  ])('isolates %s and discards every candidate from that device (SC4)', async (_name, fail, reason) => {
    const config = setup([M1, M4]);
    const result = await run(config, (dev) => dev === M1 ? fail() : response(candidate('healthy')));
    expect(result).toEqual({ exitCode: 0,
      lines: ['ARCHIVE_SESSION|healthy|m4-pro|Finished|PR 已结束：#2954'],
      notes: ['m1-max 会话归档检查失败：' + reason] });
  });

  it('reports the same Windows problem once per 24 hours without producing candidates (SC5)', async () => {
    const config = setup([WIN]);
    const missing = () => ({ ok: false, stderr: '会话库读不到：spawnSync sqlite3 ENOENT' });
    const first = await run(config, missing);
    expect(first).toEqual({ exitCode: 2, lines: [], notes: ['praise-playstation 会话归档检查失败：会话库读不到：spawnSync sqlite3 ENOENT'] });
    expect(await run(config, missing, NOW + 23 * HOUR)).toEqual({ exitCode: 2, lines: [], notes: [] });
    const offline = () => ({ ok: false, stderr: 'ssh unreachable' });
    expect((await run(config, offline, NOW + 23 * HOUR)).notes).toEqual(['praise-playstation 会话归档检查失败：ssh unreachable']);
    expect(await run(config, missing, NOW + 24 * HOUR)).toEqual(first);
  });

  it('resolves PR-only candidates with the hub even when the target gh is unavailable', async () => {
    const config = setup([M1, M3]);
    const pending = [
      { line: candidate('merged'), refs: [{ slug: 'org/private', number: 2954 }] },
      { line: 'ARCHIVE_SESSION|closed|Finished|PR 已结束：#2955', refs: [{ slug: 'org/private', number: 2955 }] },
      { line: candidate('mixed'), refs: [{ slug: 'org/private', number: 2954 }, { slug: 'org/private', number: 2956 }] },
      { line: candidate('open'), refs: [{ slug: 'org/private', number: 2957 }] },
    ];
    const lookup = vi.fn((_slug, number) => ({ 2954: 'MERGED', 2955: 'CLOSED', 2957: 'OPEN' }[number] ?? 'UNKNOWN'));
    const result = await runArchiveList({ config, adapters: { selfId: 'm4-pro', lookupArchivePr: lookup,
      runGate: () => ({ ok: true, stdout: JSON.stringify({ version: 2, lines: [], pending }) }),
    } });
    expect(result.lines).toEqual([
      'ARCHIVE_SESSION|DEV-M1::merged|m1-max|Finished|PR 已结束：#2954',
      'ARCHIVE_SESSION|DEV-M1::closed|m1-max|Finished|PR 已结束：#2955',
      'ARCHIVE_SESSION|DEV-M3::merged|m3max|Finished|PR 已结束：#2954',
      'ARCHIVE_SESSION|DEV-M3::closed|m3max|Finished|PR 已结束：#2955',
    ]);
    expect(lookup.mock.calls.map(([, number]) => number).sort()).toEqual([2954, 2955, 2956, 2957]);
  });

  it.skipIf(process.platform === 'win32')('exits the CLI after SSH timeout even if a descendant still holds both pipes', () => {
    const dir = temp('lethe-archive-ssh-');
    const configPath = join(dir, 'config.json');
    const config = setup([{ ...M1, sshHost: 'fixture-host' }], { archiveDeviceTimeoutMs: 1_000 });
    writeFileSync(configPath, JSON.stringify(config));
    const ready = join(dir, 'ssh-ready');
    writeFileSync(join(dir, 'ssh'), [
      '#!/bin/sh',
      `"${process.execPath}" --input-type=commonjs -e '`,
      'const { spawn } = require("node:child_process");',
      'spawn(process.execPath, ["-e", "setTimeout(() => {}, 3200)"], { stdio: ["ignore", process.stdout, process.stderr] }).unref();',
      'require("node:fs").writeFileSync(process.argv[1], "ready");',
      `' "${ready}"`,
    ].join('\n'), { mode: 0o755 });
    const cli = fileURLToPath(new URL('../scripts/fleet-sweeper.mjs', import.meta.url));
    const result = spawnSync(process.execPath, [cli, 'archive-list', '--config', configPath], {
      encoding: 'utf8', timeout: 2500,
      env: { ...process.env, PATH: dir + ':' + process.env.PATH, LETHE_SELF_ID: 'm4-pro' },
    });
    expect(existsSync(ready), result.stderr).toBe(true);
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('归档判断超时（1000 ms）');
  });

  it.runIf(windowsWithoutSqlite)('handles the real Windows archive-gate failure when sqlite3 is missing and db is unreadable (SC5)', async () => {
    const config = setup([WIN]);
    const dbFile = join(config.stateDir, 'cindy.db');
    new DatabaseSync(dbFile).close();
    const gate = fileURLToPath(new URL('../scripts/archive-gate.mjs', import.meta.url));
    const child = spawnSync(process.execPath, [gate, 'list', '--json', 'e30', '--defer-prs'], {
      encoding: 'utf8', env: { ...process.env, LETHE_CINDY_DB: dbFile },
    });
    expect(child.status, child.stderr).toBe(1);
    expect(child.stdout).toBe('');
    expect(child.stderr).not.toContain('ENOENT');
    const runGate = () => ({ ok: false, stdout: child.stdout, stderr: child.stderr });
    expect(await run(config, runGate)).toEqual({ exitCode: 2, lines: [],
      notes: ['praise-playstation 会话归档检查失败：archive-gate: 会话库读不到：no such table: sessions'] });
    expect(await run(config, runGate, NOW + HOUR)).toEqual({ exitCode: 2, lines: [], notes: [] });
  });

  it.each([
    [{}, 60_000],
    [{ archiveDeviceTimeoutMs: 12_000, deviceStepTimeoutMs: 20_000 }, 12_000],
    [{ archiveDeviceTimeoutMs: 120_000, deviceStepTimeoutMs: 20_000 }, 20_000],
  ])('bounds all simultaneous device checks with %j (SC6)', async (overrides, deadline) => {
    vi.useFakeTimers();
    try {
      const config = setup([M1, M3, M4], overrides);
      const signals = [];
      const result = run(config, (dev, _self, { signal }) => {
        signals.push(signal);
        return dev === M4 ? response() : new Promise(() => {});
      });
      expect(signals).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(deadline - 1);
      expect(signals.every((signal) => !signal.aborted)).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(await result).toEqual({ exitCode: 2, lines: [], notes: [M1, M3].map((dev) =>
        dev.id + ' 会话归档检查失败：归档判断超时（' + deadline + ' ms）') });
      expect(signals.map((signal) => signal.aborted)).toEqual([true, true, false]);
    } finally { vi.useRealTimers(); }
  });
});

it('keeps a Cindy-managed worktree even if a previous sweep already planned to remove it', async () => {
  const root = temp('lethe-cindy-reclaim-');
  const repo = join(root, 'repo');
  const appData = join(root, 'app-data');
  const databasePath = join(root, 'cindy.db');
  const db = new DatabaseSync(databasePath);
  db.exec('CREATE TABLE sessions (id TEXT, status TEXT, working_dir TEXT, worktree_path TEXT)');
  db.close();
  mkdirSync(appData);
  mkdirSync(repo);
  git(repo, 'init', '-b', 'main');
  git(repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '--allow-empty', '-m', 'root');
  const path = join(repo, '.cindy-worktrees', 'curious-goodall');
  git(repo, 'worktree', 'add', '-b', 'cindy/curious-goodall', path);
  const result = await executePlan({ actions: [{ id: 'old-plan', action: 'remove-worktree-and-branch', pathKind: 'PR_MERGED',
    repoRoot: repo, commonDir: join(repo, '.git'), branch: 'cindy/curious-goodall', worktreePath: path,
    headOid: git(repo, 'rev-parse', 'HEAD') }] }, {
    appData, databasesOverride: [databasePath], processProbe: { ok: true, checkPath: () => false },
  });
  expect(result).toMatchObject({ failed: 0, reclaimed: 0, results: [{ outcome: 'skipped', reason: 'Cindy 会话工作树由 Cindy 回收' }] });
  expect(existsSync(path)).toBe(true);
});

describe('PR state lookups for archiving never reuse a CLOSED answer (PR #18 review)', () => {
  it('asks again for CLOSED (it can be reopened) but reuses MERGED', () => {
    const answers = { 1: ['CLOSED', 'OPEN'], 2: ['MERGED', 'OPEN'] };
    const calls = { 1: 0, 2: 0 };
    const prStateOf = buildPrStateResolver({
      lookupNumber: (_cwd, _remote, n) => ({ ok: true, kind: 'pr', prs: [{ number: n, state: answers[n][calls[n]++] }] }),
    });
    expect(prStateOf('PraiseZhu/demo', 1)).toBe('CLOSED');
    expect(prStateOf('PraiseZhu/demo', 1)).toBe('OPEN');
    expect(calls[1]).toBe(2);
    expect(prStateOf('PraiseZhu/demo', 2)).toBe('MERGED');
    expect(prStateOf('PraiseZhu/demo', 2)).toBe('MERGED');
    expect(calls[2]).toBe(1);
  });
});

describe('readSessionFacts reads a real Cindy-shaped database (SC5, device side)', () => {
  it('returns session facts, first-message origin, worker lead PR refs, and ignores removed refs', async () => {
    const dir = temp('lethe-facts-');
    const file = join(dir, 'cindy-test.db');
    const db = new DatabaseSync(file);
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, working_dir TEXT, worktree_path TEXT, title TEXT, source TEXT, orca_role TEXT,
        pinned_at INTEGER, active_turn_started_at INTEGER, active_turn_pid INTEGER, last_turn_ended_at INTEGER, last_activity_at INTEGER,
        updated_at INTEGER, created_at INTEGER);
      CREATE TABLE messages (session_id TEXT, role TEXT, created_at INTEGER, agent_meta TEXT);
      CREATE TABLE orca_teams (id TEXT, lead_session_id TEXT);
      CREATE TABLE orca_workers (session_id TEXT, status TEXT, team_id TEXT);
      CREATE TABLE session_pr_refs (session_id TEXT, owner TEXT, repo TEXT, pr_number INTEGER, removed_at INTEGER);
      CREATE TABLE bot_session_links (session_id TEXT);
      CREATE TABLE schedules (id TEXT, target_session_id TEXT, skip_log_session_id TEXT, persistent_session INTEGER);
      CREATE TABLE schedule_runs (session_id TEXT, schedule_id TEXT);
      INSERT INTO sessions VALUES ('w1','active','/r','/r/.cindy-worktrees/a','Worker · reviewer',NULL,'worker',NULL,NULL,NULL,1,1,1,1);
      INSERT INTO sessions VALUES ('d1','active','/r','/r/.cindy-worktrees/b','#2928-派发',NULL,NULL,NULL,NULL,NULL,1,1,1,1);
      INSERT INTO sessions VALUES ('lead','active','/r',NULL,'lead',NULL,NULL,NULL,NULL,NULL,1,1,1,1);
      INSERT INTO messages VALUES ('w1','user',1,'{"origin":{"kind":"orca"}}');
      INSERT INTO messages VALUES ('d1','user',1,'{"origin":{"kind":"session"}}');
      INSERT INTO messages VALUES ('d1','user',2,'{"origin":{"kind":"user"}}');
      INSERT INTO orca_teams VALUES ('t1','lead');
      INSERT INTO orca_workers VALUES ('w1','idle','t1');
      INSERT INTO session_pr_refs VALUES ('lead','xindong','mivo-canvas-plugin',2954,NULL);
      INSERT INTO session_pr_refs VALUES ('d1','xindong','mivo-canvas-plugin',2928,NULL);
      INSERT INTO session_pr_refs VALUES ('d1','xindong','mivo-canvas-plugin',2000,99);
      INSERT INTO bot_session_links VALUES ('lead');
    `);
    db.close();
    const res = await readSessionFacts([file], ['w1', 'd1', 'lead', "x';DROP"]);
    expect(res.ok).toBe(true);
    expect(res.facts.get('w1')).toMatchObject({ origin: 'orca', workerStatus: 'idle', leadSessionId: 'lead', botLinked: false, prRefs: [{ slug: 'xindong/mivo-canvas-plugin', number: 2954 }] });
    expect(res.facts.get('w1').session).toMatchObject({ id: 'w1', status: 'active', orca_role: 'worker' });
    expect(res.facts.get('d1')).toMatchObject({ origin: 'session', prRefs: [{ slug: 'xindong/mivo-canvas-plugin', number: 2928 }] });
    expect(res.facts.get('lead').botLinked).toBe(true);
    expect(res.facts.has("x';DROP")).toBe(false);
  });

  it('reads closeout marker for Orca workers in readSessionFacts (#25)', async () => {
    const dir = temp('lethe-facts-worker-');
    const file = join(dir, 'cindy-test.db');
    const db = new DatabaseSync(file);
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, working_dir TEXT, worktree_path TEXT, title TEXT, source TEXT, orca_role TEXT,
        pinned_at INTEGER, active_turn_started_at INTEGER, active_turn_pid INTEGER, last_turn_ended_at INTEGER, last_activity_at INTEGER,
        updated_at INTEGER, created_at INTEGER);
      CREATE TABLE messages (session_id TEXT, role TEXT, created_at INTEGER, agent_meta TEXT, content TEXT);
      CREATE TABLE orca_teams (id TEXT, lead_session_id TEXT);
      CREATE TABLE orca_workers (session_id TEXT, status TEXT, team_id TEXT);
      CREATE TABLE session_pr_refs (session_id TEXT, owner TEXT, repo TEXT, pr_number INTEGER, removed_at INTEGER);
      CREATE TABLE bot_session_links (session_id TEXT);
      CREATE TABLE schedules (id TEXT, target_session_id TEXT, skip_log_session_id TEXT, persistent_session INTEGER);
      CREATE TABLE schedule_runs (session_id TEXT, schedule_id TEXT);
      INSERT INTO sessions VALUES ('w-done','active','/r',NULL,'Worker done',NULL,'worker',NULL,NULL,NULL,1,1,1,1);
      INSERT INTO sessions VALUES ('w-mid','active','/r',NULL,'Worker mid',NULL,'worker',NULL,NULL,NULL,1,1,1,1);
      INSERT INTO messages VALUES ('w-done','user',1,'{"origin":{"kind":"orca"}}','go');
      INSERT INTO messages VALUES ('w-done','assistant',2,NULL,'全部完成\n【已收尾】');
      INSERT INTO messages VALUES ('w-mid','user',1,'{"origin":{"kind":"orca"}}','go');
      INSERT INTO messages VALUES ('w-mid','assistant',2,NULL,'【已收尾】\n还有后续');
    `);
    db.close();
    const res = await readSessionFacts([file], ['w-done', 'w-mid']);
    expect(res.ok).toBe(true);
    expect(res.facts.get('w-done').closeout).toBe(true);
    expect(res.facts.get('w-mid').closeout).toBe(false);
  });
});

// cleanup-recovery.mjs 依赖 POSIX 0o700/0o600 权限位、目录 fsync 与 POSIX tar -p，Windows 生产端由 lethe-agent 的 captureWindowsWorktreeRecovery 接管，cleanup-recovery 明确以 RECOVERY_UNSAFE_DIRECTORY 拒绝。
describe.skipIf(process.platform === 'win32')('recovery packs skip regenerable ignored directories (SC6)', () => {
  it('drops ignored node_modules, keeps ignored build/dist, tracked dist content, untracked files and other ignored files, and still restores', () => {
    const root = temp('lethe-slim-');
    const repo = join(root, 'repo');
    mkdirSync(repo);
    git(repo, 'init', '--quiet', '--initial-branch=main');
    git(repo, 'config', 'user.email', 'fixture@example.invalid');
    git(repo, 'config', 'user.name', 'fixture');
    writeFileSync(join(repo, '.gitignore'), 'node_modules/\nbuild/\ndist/\n.env.local\n');
    writeFileSync(join(repo, 'a.txt'), 'a\n');
    mkdirSync(join(repo, 'dist'));
    writeFileSync(join(repo, 'dist', 'keep.js'), 'tracked inside ignored dist\n');
    git(repo, 'add', '.gitignore', 'a.txt');
    git(repo, 'add', '-f', 'dist/keep.js');
    git(repo, 'commit', '--quiet', '-m', 'base');
    mkdirSync(join(repo, 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(repo, 'node_modules', 'pkg', 'index.js'), 'x'.repeat(4096));
    mkdirSync(join(repo, 'build'));
    writeFileSync(join(repo, 'build', 'out.js'), 'built\n');
    writeFileSync(join(repo, 'dist', 'generated.js'), 'generated next to tracked file\n');
    writeFileSync(join(repo, '.env.local'), 'TOKEN_PLACEHOLDER=1\n');
    writeFileSync(join(repo, 'notes.txt'), 'untracked\n');
    const head = git(repo, 'rev-parse', 'HEAD');
    const receipt = captureRecovery({ repoRoot: repo, worktreePath: repo, head, recoveryRoot: join(root, 'recovery'), resourceId: 'slim', maxBytes: 16 * 1024 ** 2 });
    expect(receipt.preState.excludedRegenerable).toEqual(['node_modules']);
    const listed = execFileSync('tar', ['-tf', receipt.artifacts.tree.path], { encoding: 'utf8' }).split('\n').map((p) => p.replace(/^\.\//, ''));
    expect(listed.some((p) => p.startsWith('node_modules'))).toBe(false);
    // dist/、build/ 这类通用名字可能混进手放的文件，照常打包（PR #18 审查）
    for (const kept of ['a.txt', 'notes.txt', '.env.local', 'dist/keep.js', 'dist/generated.js', 'build/out.js']) expect(listed).toContain(kept);
    expect(() => verifyRecovery(receipt.receiptPath, { rehearse: true })).not.toThrow();
  });
});

describe('expired recovery packs are pruned and counted in both Cindy profiles (SC7)', () => {
  it('collectInventory sums both roots and executePlan prunes both', async () => {
    const root = temp('lethe-roots-');
    const appData = join(root, 'appdata');
    const old = (NOW - 40 * 24 * HOUR) / 1000;
    for (const profile of ['Cindy', 'CindyGlobal']) {
      const dir = join(appData, profile, 'worktree-recycle', 'patrol-recovery', `${profile}-old`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'history.bundle'), 'x'.repeat(1000));
      utimesSync(dir, old, old);
    }
    const aiAgent = join(root, 'AI-Agent');
    mkdirSync(join(aiAgent, 'Claude', 'projects'), { recursive: true });
    const inv = await collectInventory({ aiAgentDir: aiAgent, fetchOrigin: false, appData, nowMs: NOW, processProbe: { ok: true, checkPath: () => false } });
    expect(inv.recoveryRoots).toHaveLength(2);
    expect(inv.recoveryBytes).toBe(2000);
    expect(inv.expiredRecoveryCount).toBe(2);
    const res = await executePlan({ actions: [] }, { appData, processProbe: { ok: true, checkPath: () => false } });
    expect(res.expiredRecoveryPruned).toBe(2);
    for (const profile of ['Cindy', 'CindyGlobal']) {
      expect(readdirSync(join(appData, profile, 'worktree-recycle', 'patrol-recovery'))).toEqual([]);
    }
    expect(existsSync(join(appData, 'Cindy', 'worktree-recycle', 'patrol-recovery'))).toBe(true);
  });
});

describe('archive batching, Linux cloud archive-gate, and archive-batches.json state output', () => {
  it('buildArchiveBatches groups strictly by device (local vs deviceId), chunks <= 20, exposes human device name separately from deviceId, and keeps exact target strings', () => {
    const sgHexId = '1111111111111111111111111111111111111111111111111111111111111111';
    const lines = [
      ...Array.from({ length: 25 }, (_, i) => `ARCHIVE_SESSION|local-s${i}|m4-pro|T${i}|done`),
      ...Array.from({ length: 22 }, (_, i) => `ARCHIVE_SESSION|${sgHexId}::sg-s${i}|sg-google|T${i}|done`),
      'ARCHIVE_SESSION|DEV-M1::m1-s0|m1-max|T0|done',
    ];
    const batches = buildArchiveBatches(lines, { maxBatchSize: 20 });
    expect(batches.map((b) => [b.device, b.deviceId, b.count])).toEqual([
      ['m4-pro', 'local', 20],
      ['m4-pro', 'local', 5],
      ['sg-google', sgHexId, 20],
      ['sg-google', sgHexId, 2],
      ['m1-max', 'DEV-M1', 1],
    ]);
    for (const batch of batches) {
      expect(batch.session_ids).toEqual(batch.targets);
      expect(batch.session_ids.length).toBeLessThanOrEqual(20);
      expect(batch.targets.length).toBeLessThanOrEqual(20);
      expect(batch.device).not.toMatch(/^[0-9a-f]{64}$/i);
      if (batch.deviceId === 'local') {
        expect(batch.only_if_safe).toBe(true);
      } else {
        expect('only_if_safe' in batch).toBe(false);
      }
      for (const target of batch.session_ids) {
        if (batch.deviceId === 'local') expect(target.includes('::')).toBe(false);
        else expect(target.startsWith(`${batch.deviceId}::`)).toBe(true);
      }
    }
    expect(batches.flatMap((b) => b.session_ids)).toEqual([
      ...Array.from({ length: 25 }, (_, i) => `local-s${i}`),
      ...Array.from({ length: 22 }, (_, i) => `${sgHexId}::sg-s${i}`),
      'DEV-M1::m1-s0',
    ]);
    expect(batches.flatMap((b) => b.targets)).toEqual(batches.flatMap((b) => b.session_ids));
  });

  it('runDeviceArchiveGate supports Linux cloud devices via thin-agent sync + LETHE_NODE', async () => {
    const calls = [];
    const fakeSync = {
      remoteThinAgentDir: (dev) => `/home/${dev.serviceUser}/.local/share/lethe`,
      remoteThinScriptPath: (dev, name) => `/home/${dev.serviceUser}/.local/share/lethe/scripts/${name}`,
      buildLinuxExecPrefix: (dev) => ({ shellWrap: (cmd) => `WRAP(${dev.serviceUser})::${cmd}` }),
      buildNodeResolverSnippet: () => 'LETHE_NODE=/opt/node22/bin/node',
      syncThinAgent: async (dev) => {
        calls.push({ kind: 'sync', id: dev.id });
        return { ok: true, synced: true, digest: 'd1', remoteDir: `/home/${dev.serviceUser}/.local/share/lethe`, host: dev.sshHost };
      },
    };
    const runAsyncFn = async (_cmd, args) => {
      calls.push({ kind: 'ssh', host: args[args.length - 2], cmd: args[args.length - 1] });
      return { ok: true, status: 0, stdout: JSON.stringify({ version: 2, lines: [], pending: [], orcaOrphans: [], staleUserSessions: { count: 0, sample: [] } }), stderr: '' };
    };
    const dev = { id: 'sg-google', profile: 'cloud-cli-test', os: 'linux', sshHost: 'praise-cloud-sg', serviceUser: 'cindy', cindyDeviceId: 'DEV-SG' };
    const res = await runDeviceArchiveGate(dev, 'm4-pro', { policy: {}, runAsyncFn, thinAgentSync: fakeSync });
    expect(res.ok).toBe(true);
    expect(calls[0]).toEqual({ kind: 'sync', id: 'sg-google' });
    expect(calls[1].host).toBe('praise-cloud-sg');
    expect(calls[1].cmd).toContain('LETHE_NODE=/opt/node22/bin/node');
    expect(calls[1].cmd).toContain('/home/cindy/.local/share/lethe/scripts/archive-gate.mjs');
  });

  it('runArchiveList atomically writes archive-batches.json & cloud-stale-user-sessions.json while keeping orcaOrphans out of lines', async () => {
    const stateDir = temp('lethe-batches-');
    const SG = { id: 'sg-google', profile: 'cloud-cli-test', os: 'linux', cindyDeviceId: 'DEV-SG' };
    const config = { stateDir, workstations: [M4, SG], archivePolicy: {} };
    const res = await runArchiveList({
      config,
      nowMs: NOW,
      adapters: {
        selfId: 'm4-pro',
        runGate: (dev) => dev.id === 'sg-google'
          ? {
            ok: true,
            stdout: JSON.stringify({
              version: 2,
              lines: ['ARCHIVE_SESSION|sg-w1|SG Done|Orca worker 已标记收尾'],
              pending: [],
              orcaOrphans: [{ id: 'sg-orphan', title: 'Orphan', teamId: 't1', leadSessionId: 'lead1', reason: 'Orca lead 已归档' }],
              staleUserSessions: { count: 2, sample: [{ id: 'u1', title: 'User 1', idleDays: 10 }] },
            }),
          }
          : {
            ok: true,
            stdout: JSON.stringify({
              version: 2,
              lines: ['ARCHIVE_SESSION|m4-w1|M4 Done|Orca worker 已标记收尾'],
              pending: [],
              orcaOrphans: [],
              staleUserSessions: { count: 1, sample: [{ id: 'u-local', title: 'Local User', idleDays: 8 }] },
            }),
          },
      },
    });
    expect(res).toEqual({
      exitCode: 0,
      lines: [
        'ARCHIVE_SESSION|m4-w1|m4-pro|M4 Done|Orca worker 已标记收尾',
        'ARCHIVE_SESSION|DEV-SG::sg-w1|sg-google|SG Done|Orca worker 已标记收尾',
      ],
      notes: [],
    });
    const batchDoc = JSON.parse(readFileSync(join(stateDir, 'archive-batches.json'), 'utf8'));
    expect(batchDoc.version).toBe(1);
    expect(batchDoc.totalTargets).toBe(2);
    expect(batchDoc.batches).toHaveLength(2);
    const localBatch = batchDoc.batches.find((b) => b.deviceId === 'local');
    const remoteBatch = batchDoc.batches.find((b) => b.deviceId === 'DEV-SG');
    expect(localBatch).toMatchObject({
      device: 'm4-pro',
      deviceId: 'local',
      session_ids: ['m4-w1'],
      targets: ['m4-w1'],
      only_if_safe: true,
    });
    expect(remoteBatch).toMatchObject({
      device: 'sg-google',
      deviceId: 'DEV-SG',
      session_ids: ['DEV-SG::sg-w1'],
      targets: ['DEV-SG::sg-w1'],
    });
    expect('only_if_safe' in remoteBatch).toBe(false);
    expect(batchDoc.orcaOrphans).toEqual([
      { device: 'sg-google', id: 'sg-orphan', title: 'Orphan', teamId: 't1', leadSessionId: 'lead1', reason: 'Orca lead 已归档' },
    ]);
    expect(batchDoc.orcaNeedsLeadArchive).toEqual([]);
    expect(batchDoc.staleUserSessionsByDevice['sg-google'].count).toBe(2);
    const cloudStale = JSON.parse(readFileSync(join(stateDir, 'cloud-stale-user-sessions.json'), 'utf8'));
    expect(cloudStale.total).toBe(2);
    expect(Object.keys(cloudStale.byDevice)).toEqual(['sg-google']);
  });

  it('runArchiveList keeps active-team lead-managed workers out of batches, writes orcaNeedsLeadArchive and emits precheck notes', async () => {
    const stateDir = temp('lethe-lead-workers-');
    const M1 = { id: 'm1-max', profile: 'mac-workstation', os: 'darwin', cindyDeviceId: 'DEV-M1' };
    const config = { stateDir, workstations: [M4, M1], archivePolicy: {} };
    const res = await runArchiveList({
      config,
      nowMs: NOW,
      adapters: {
        selfId: 'm4-pro',
        runGate: (dev) => dev.id === 'm1-max'
          ? {
            ok: true,
            stdout: JSON.stringify({
              version: 2,
              lines: ['ARCHIVE_SESSION|m1-normal|M1 Normal|PR 已结束：#12'],
              pending: [],
              orcaOrphans: [],
              orcaNeedsLeadArchive: [{
                id: 'm1-worker-1',
                title: 'Active Team Worker',
                teamId: 'team-m1',
                leadSessionId: 'lead-m1',
                reason: 'Orca 活跃团队 worker（需 Lead 用 archive_worker 归档）',
              }],
              staleUserSessions: { count: 0, sample: [] },
            }),
          }
          : {
            ok: true,
            stdout: JSON.stringify({
              version: 2,
              lines: [],
              pending: [],
              orcaOrphans: [],
              orcaNeedsLeadArchive: [],
              staleUserSessions: { count: 0, sample: [] },
            }),
          },
      },
    });
    expect(res.exitCode).toBe(0);
    expect(res.lines).toEqual([
      'ARCHIVE_SESSION|DEV-M1::m1-normal|m1-max|M1 Normal|PR 已结束：#12',
    ]);
    expect(res.notes).toEqual([
      '需 Lead 用 archive_worker|m1-max|DEV-M1::m1-worker-1|lead=lead-m1|team=team-m1',
    ]);
    const batchDoc = JSON.parse(readFileSync(join(stateDir, 'archive-batches.json'), 'utf8'));
    expect(batchDoc.batches).toHaveLength(1);
    expect(batchDoc.batches[0].session_ids).toEqual(['DEV-M1::m1-normal']);
    expect(batchDoc.orcaNeedsLeadArchive).toEqual([
      {
        device: 'm1-max',
        target: 'DEV-M1::m1-worker-1',
        id: 'm1-worker-1',
        title: 'Active Team Worker',
        teamId: 'team-m1',
        leadSessionId: 'lead-m1',
        reason: 'Orca 活跃团队 worker（需 Lead 用 archive_worker 归档）',
      },
    ]);
  });
});
