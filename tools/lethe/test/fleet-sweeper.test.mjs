import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildCentralPrResolver,
  collectDeviceInventory,
  evaluateWakeDecision,
  executeDevicePlan,
  renderPendingBriefingMd,
  runAsync,
  runFleetSweeper,
  runLinuxSsh,
  sanitizeBriefingText,
} from '../scripts/fleet-sweeper.mjs';
import { runFleetHook, summarizeWake } from '../scripts/schedule-checks/fleet-sweeper-hook.mjs';
import { runScheduleHealthGuard } from '../scripts/schedule-health-guard.mjs';
import { runSessionRunawayGuard } from '../scripts/session-runaway-guard.mjs';

const temps = [];
function makeStateDir() {
  const d = mkdtempSync(join(tmpdir(), 'lethe-fleet-'));
  temps.push(d);
  return d;
}

afterEach(() => {
  while (temps.length) rmSync(temps.pop(), { recursive: true, force: true });
});

describe('fleet-sweeper orchestration & zero-token hook', () => {
  it('protects recovery sources and missing origins without widening the cleanup preview', async () => {
    const base = {
      kind: 'branch', repoRoot: '/a/demo', repoName: 'demo', originUrl: 'https://github.com/example/demo.git',
      branch: 'topic', defaultBranch: 'main', headOid: 'e'.repeat(40), idleHours: 100,
      sessionEvidence: { ok: true, active: false }, runtimeReferenced: { ok: true, referenced: false },
      equivalence: { kind: 'zero-ahead', ahead: 0 }, dirty: false, occupied: false,
    };
    const archived = { ok: true, matched: true, live: false, allCommitsOnDefault: false };
    const candidates = [
      { ...base, id: 'normal' },
      { ...base, id: 'backup', repoRoot: '/b/demo' },
      { ...base, id: 'dirty', originUrl: null, dirty: true, worktreePath: '/a/w', archivedSessionOwnership: archived },
      { ...base, id: 'unique', originUrl: null, equivalence: { kind: 'diverged', ahead: 1 }, archivedSessionOwnership: archived },
      { ...base, id: 'busy', worktreePath: '/a/busy', runtimeReferenced: { ok: true, referenced: true } },
    ];
    const run = async (protectedRecoveryRepos, mode = 'preview') => {
      const lookups = [];
      const plans = [];
      const report = await runFleetSweeper({
        mode, skipCloud: true,
        configOverride: {
          stateDir: makeStateDir(), policy: { emptyBranchProtectHours: 72, protectedBranches: ['main'] },
          thresholds: { defaultMinFreeGb: 1, maxRecoveryGb: 25 },
          workstations: [{ id: 'sample', os: 'darwin', aiAgentDir: '/a', protectedRecoveryRepos }],
        },
        adapters: {
          selfId: 'sample',
          collectDevice: async () => ({ online: true, inventory: {
            candidates, expiredRecoveryCount: 1, freeBytes: 100 * 1024 ** 3, sessionHealth: { ok: true }, errors: [],
          } }),
          resolvePr: (cand) => { lookups.push(cand.id); return { ok: true, open: false, state: null }; },
          executeDevice: async (_dev, _self, plan) => { plans.push(plan); return { ok: true }; },
          prStateOf: () => 'UNKNOWN',
        },
      });
      return { ids: report.devices.sample.actions.map(a => a.id), lookups, plans, summary: report.devices.sample.archivedSession };
    };
    expect((await run(undefined)).ids).toEqual(['normal', 'backup']);
    const preview = await run(['/b/demo']);
    expect(preview.ids).toEqual(['normal']);
    expect(preview.lookups).toEqual(['normal', 'busy']);
    expect(preview.plans).toEqual([]);
    expect(preview.summary.kept).toBe(2);
    expect(preview.summary.keptByReason).toEqual({ '缺少 origin，无法确认交付，保留': 2 });
    // The agent also prunes by age when executing unrelated actions on the same device.
    const { plans } = await run(['/b/demo'], 'tick');
    expect(plans).toHaveLength(1);
    expect(plans[0].pruneExpiredRecovery).toBe(false);
    expect(plans[0].recoveryRetentionDays * 86400000).toBeGreaterThan(Date.now());
    expect(plans[0].actions.map(a => a.id)).toEqual(['normal']);
  });

  it('deduplicates identical GitHub branch lookups across multiple machines', () => {
    let calls = 0;
    const head = 'b'.repeat(40);
    // 与 lookupBranchPr 的真实返回一致：已合并 / 已关闭放在 merged / closed 数组里（#17：旧夹具写成不存在的 link 字段）
    const resolvePr = buildCentralPrResolver({
      lookupBranch: () => {
        calls += 1;
        return { ok: true, open: false, merged: [{ number: 77, head, mergedAt: '2026-11-20T01:00:00Z', base: 'main' }], closed: [] };
      },
      lookupCommit: () => { throw new Error('按分支名已查到结论时不应再按提交查'); },
    });
    const cand = { kind: 'branch', originUrl: 'git@github.com:PraiseZhu/demo.git', defaultBranch: 'main', branch: 'feat/x', upstreamBranch: 'feat/x', headOid: head };
    expect(resolvePr(cand)).toMatchObject({ ok: true, state: 'MERGED', number: 77 });
    expect(resolvePr(cand)).toMatchObject({ ok: true, state: 'MERGED', number: 77 });
    expect(calls).toBe(1);
  });

  it('does not treat a merged PR as covering local commits made after it merged (#17 SC2)', () => {
    const resolvePr = buildCentralPrResolver({
      lookupBranch: () => ({ ok: true, open: false, merged: [{ number: 77, head: 'c'.repeat(40), mergedAt: '2026-11-20T01:00:00Z', base: 'main' }], closed: [] }),
      lookupCommit: () => ({ ok: true, open: false, merged: [], prs: [], notOnRemote: true }),
      lookupNumber: () => ({ ok: true, kind: 'none', prs: [] }),
    });
    const cand = { kind: 'branch', originUrl: 'git@github.com:PraiseZhu/demo.git', defaultBranch: 'main', branch: 'feat/x', headOid: 'd'.repeat(40) };
    expect(resolvePr(cand)).toMatchObject({ ok: true, open: false, state: null });
  });

  it('re-checks a CLOSED PR right before deleting and skips it when it was reopened (PR #18 review)', async () => {
    const head = 'e'.repeat(40);
    const cand = {
      id: 'closed-1', kind: 'branch', repoRoot: '/a/r', repoName: 'r', commonDir: '/a/r/.git', originUrl: 'git@github.com:PraiseZhu/demo.git',
      defaultBranch: 'main', branch: 'feat/closed', headOid: head, worktreePath: null, isPrimary: false, locked: false, hasKeepSentinel: false,
      dirty: false, occupied: false, sessionEvidence: { ok: true, active: false, terminal: false }, runtimeReferenced: { ok: true, referenced: false },
      orcaLedgerActive: false, equivalence: { kind: 'diverged', ahead: 1, behind: 0 }, idleHours: 100,
    };
    const run = async (fresh) => {
      const executed = [];
      const report = await runFleetSweeper({
        mode: 'tick',
        configOverride: {
          stateDir: makeStateDir(),
          policy: { scratchIdleHours: 24, equivalentBranchIdleHours: 48, emptyBranchProtectHours: 72, protectedBranches: ['main'] },
          thresholds: { defaultMinFreeGb: 1, maxRecoveryGb: 25, staleDirtyBacklogDays: 7 },
          workstations: [{ id: 'm4-pro', os: 'darwin', aiAgentDir: '/a', minFreeGb: 1 }],
        },
        nowMs: Date.UTC(2026, 10, 29, 6, 0, 0),
        adapters: {
          selfId: 'm4-pro',
          collectDevice: async () => ({ online: true, inventory: { freeBytes: 100 * 1024 ** 3, recoveryBytes: 0, repoCount: 1, sessionHealth: { ok: true }, candidates: [cand], errors: [] } }),
          resolvePr: () => ({ ok: true, open: false, state: 'CLOSED', number: 5 }),
          recheckPr: () => fresh,
          prStateOf: () => 'UNKNOWN',
          executeDevice: async (_dev, _self, plan) => { executed.push(...plan.actions.map((a) => a.id)); return { ok: true, reclaimed: plan.actions.length, failed: 0, results: [] }; },
          runCloud: () => ({ ok: true, freeBytes: null, removed: [] }),
        },
        skipCloud: true,
      });
      return { executed, report };
    };
    const reopened = await run({ ok: true, open: true, reason: 'PR 尚未合并（#5）' });
    expect(reopened.executed).toEqual([]);
    expect(reopened.report.totals.planned).toBe(0);
    expect((await run({ ok: false, reason: 'HTTP 502' })).executed).toEqual([]);
    expect((await run({ ok: true, open: false, state: 'CLOSED', number: 5 })).executed).toEqual(['closed-1']);
  });

  it('handles offline devices gracefully, flags low disk on m3max, and enforces daemon cooldown', async () => {
    const stateDir = makeStateDir();
    const configOverride = {
      stateDir,
      daemonCooldownMinutes: 25,
      consecutiveBlockAlertThreshold: 3,
      policy: { scratchIdleHours: 24, equivalentBranchIdleHours: 48, emptyBranchProtectHours: 72, protectedBranches: ['main'] },
      thresholds: { defaultMinFreeGb: 30, maxRecoveryGb: 1.8, staleDirtyBacklogDays: 7 },
      workstations: [
        { id: 'm4-pro', os: 'darwin', aiAgentDir: '/a', minFreeGb: 30 },
        { id: 'm3max', os: 'darwin', aiAgentDir: '/a', minFreeGb: 50 },
        { id: 'm2-air', os: 'darwin', aiAgentDir: '/a', minFreeGb: 30 },
      ],
      cloudCleaner: { id: 'praise-cloud', sshHost: 'praise-cloud', minFreeGb: 8 },
    };

    const nowMs = Date.UTC(2026, 10, 24, 6, 0, 0);
    const report = await runFleetSweeper({
      mode: 'tick',
      configOverride,
      nowMs,
      adapters: {
        selfId: 'm4-pro',
        collectDevice: async (dev) => {
          if (dev.id === 'm2-air') return { online: false, error: 'Connection timed out' };
          if (dev.id === 'm3max') {
            return {
              online: true,
              inventory: { freeBytes: 42 * 1024 ** 3, recoveryBytes: 0, repoCount: 3, sessionHealth: { ok: true }, candidates: [], errors: [] },
            };
          }
          return {
            online: true,
            inventory: { freeBytes: 200 * 1024 ** 3, recoveryBytes: 0, repoCount: 2, sessionHealth: { ok: true }, candidates: [], errors: [] },
          };
        },
        runCloud: () => ({ ok: true, status: 'ok', freeBytes: 20 * 1024 ** 3, removed: [], kept: [] }),
      },
    });

    expect(report.status).toBe('ATTENTION');
    expect(report.onlineDevices).toEqual(['m4-pro', 'm3max']);
    expect(report.offlineDevices).toHaveLength(1);
    expect(report.alerts.some((a) => a.includes('m3max') && a.includes('50 GB'))).toBe(true);
    expect(report.needsModelWake).toBe(true);
  });

  it('returns exitCode 2 (0 token) from fleet-sweeper-hook when clean/quiet, and skips daemon re-run within 25m', async () => {
    const stateDir = makeStateDir();
    const configOverride = {
      stateDir,
      daemonCooldownMinutes: 25,
      dailyBriefingHour: 9,
      dailyBriefingMinuteWindow: 30,
      policy: { scratchIdleHours: 24, equivalentBranchIdleHours: 48, emptyBranchProtectHours: 72, protectedBranches: ['main'] },
      thresholds: { defaultMinFreeGb: 30, maxRecoveryGb: 1.8, staleDirtyBacklogDays: 7 },
      workstations: [{ id: 'm4-pro', os: 'darwin', aiAgentDir: '/a', minFreeGb: 30 }],
      cloudCleaner: { id: 'praise-cloud', sshHost: 'praise-cloud', minFreeGb: 8 },
    };

    const quietTime = new Date(2026, 10, 24, 14, 15, 0).getTime();
    const hookRes = await runFleetHook({
      configOverride,
      nowMs: quietTime,
      adapters: {
        selfId: 'm4-pro',
        collectDevice: async () => ({
          online: true,
          inventory: { freeBytes: 250 * 1024 ** 3, recoveryBytes: 1024, repoCount: 4, sessionHealth: { ok: true }, candidates: [], errors: [] },
        }),
        runCloud: () => ({ ok: true, status: 'ok', freeBytes: 22 * 1024 ** 3, removed: [], kept: [] }),
      },
    });
    expect(hookRes.marker).toBe('CINDY_PRECHECK_OK');
    expect(hookRes.exitCode).toBe(2);

    // 10 minutes later launchd daemon fires -> must return SKIPPED_RECENT
    const daemonRes = await runFleetSweeper({
      mode: 'tick',
      daemon: true,
      configOverride,
      nowMs: quietTime + 10 * 60_000,
    });
    expect(daemonRes.status).toBe('SKIPPED_RECENT');
  });

  it('wakes model once during 09:00 briefing window when 24h reclaimed > 0', () => {
    const baseReport = { errors: [], alerts: [], totals: { failed: 0, persistentBlocked: 0, staleDirtyBacklog: 0 }, daily24hReclaimed: 3 };
    const morning = new Date(2026, 10, 24, 9, 10, 0);
    const first = evaluateWakeDecision(baseReport, { lastBriefingDay: null }, morning, {});
    expect(first.needsModelWake).toBe(true);
    expect(first.briefingTriggered).toBe(true);

    const second = evaluateWakeDecision(baseReport, { lastBriefingDay: first.today }, morning, {});
    expect(second.needsModelWake).toBe(false);
  });

  it('suppresses the same disk and cleanup problems as their reported numbers change', () => {
    const at = new Date(2026, 11, 5, 22, 7);
    const report = (gb, count) => ({
      alerts: [`m4-pro 剩余磁盘 ${gb} GB 低于阈值 30 GB`],
      errors: [`m4-pro 执行失败: ${count} 项失败`],
      totals: { failed: count, persistentBlocked: count },
    });
    const first = evaluateWakeDecision(report('29.4', 1), {}, at);
    const meta = { lastAlertSignature: first.alertSignature, lastAlertAtMs: +at };
    expect(first.alertTriggered).toBe(true);
    expect(evaluateWakeDecision(report('29.1', 2), meta, new Date(+at + 30 * 60_000))).toMatchObject({
      needsModelWake: false, suppressedDuplicateAlert: true, alertSignature: first.alertSignature,
    });
    expect(evaluateWakeDecision(report('29.1', 2), meta, new Date(+at + 24 * 3_600_000)).alertTriggered).toBe(true);
    const different = evaluateWakeDecision({ alerts: ['m1-max 其他告警'] }, { recentAlerts: first.recentAlerts }, new Date(+at + 60_000));
    expect(different.alertTriggered).toBe(true);
    expect(evaluateWakeDecision(report('29.0', 3), { recentAlerts: different.recentAlerts }, new Date(+at + 120_000)).alertTriggered).toBe(false);
  });

  it('reports a shallow-history gap once without including it in the blocked streak', async () => {
    const stateDir = makeStateDir();
    const configOverride = { stateDir, workstations: [{ id: 'm4-pro' }] };
    const candidate = {
      id: 'shallow-branch', kind: 'branch', branch: 'old', headOid: 'a'.repeat(40),
      repoRoot: '/r/Project Fixture', repoName: 'Project Fixture', defaultBranch: 'main',
      sessionEvidence: { ok: true, active: false }, occupied: false,
      equivalence: { kind: 'shallow-unproven', reason: '浅克隆缺少分支已并入默认分支的证据' },
    };
    const adapters = {
      selfId: 'm4-pro',
      collectDevice: async () => ({ online: true, inventory: { candidates: [candidate], freeBytes: 100 * 1024 ** 3 } }),
      resolvePr: () => ({ ok: true }),
    };
    const tick = (nowMs) => runFleetSweeper({ mode: 'tick', configOverride, adapters, nowMs, skipCloud: true });
    const at = Date.UTC(2026, 11, 5, 15, 7);
    const first = await tick(at);
    expect(first.status).toBe('OK');
    expect(first.devices['m4-pro'].shallowUnproven).toMatchObject([{ branch: 'old' }]);
    expect(first.totals).toMatchObject({ blocked: 0, persistentBlocked: 0, kept: 1 });
    const next = await tick(at + 30 * 60_000);
    expect(next.devices['m4-pro'].shallowUnproven).toEqual([]);
    expect(next.totals).toMatchObject({ blocked: 0, persistentBlocked: 0, reclaimed: 0 });
  });

  it('reports a spent shallow-history budget only once per repository across branch changes', async () => {
    const stateDir = makeStateDir();
    const configOverride = { stateDir, workstations: [{ id: 'm4-pro' }] };
    const candidate = {
      id: 'shallow-branch', kind: 'branch', branch: 'old', headOid: 'a'.repeat(40),
      repoRoot: '/r/Project Fixture', repoName: 'Project Fixture', defaultBranch: 'main',
      sessionEvidence: { ok: true, active: false }, occupied: false,
      equivalence: { kind: 'shallow-unproven', reason: '浅克隆补取已达单仓累计上限', limitReached: true },
    };
    let candidates = [candidate, { ...candidate, id: 'second', branch: 'second' }];
    const adapters = {
      selfId: 'm4-pro',
      collectDevice: async () => ({ online: true, inventory: { candidates, freeBytes: 100 * 1024 ** 3 } }),
      resolvePr: () => ({ ok: true, open: false }),
    };
    const at = Date.UTC(2026, 11, 5, 15, 7);
    const tick = (minutes) => runFleetSweeper({ mode: 'tick', configOverride, adapters, nowMs: at + minutes * 60_000, skipCloud: true });
    const first = await tick(0);
    expect(first.devices['m4-pro'].shallowUnproven).toMatchObject([{ branch: 'old' }]);
    candidates = [];
    await tick(30);
    candidates = [{ ...candidate, id: 'third', branch: 'third', headOid: 'b'.repeat(40) }];
    const later = await tick(60);
    expect(later.devices['m4-pro'].shallowUnproven).toEqual([]);
    expect(later.totals).toMatchObject({ blocked: 0, kept: 1, reclaimed: 0 });
  });

  it('deduplicates unchanged alerts for 24h (exit 2), keeps daemon cooldown in ATTENTION, treats uninstalled App org as keep, and prunes expired recovery even with 0 actions', async () => {
    const stateDir = makeStateDir();
    let executeCalls = 0;
    let extraAlert = false;
    const configOverride = {
      stateDir,
      daemonCooldownMinutes: 25,
      alertCooldownHours: 24,
      consecutiveBlockAlertThreshold: 3,
      policy: { scratchIdleHours: 24, equivalentBranchIdleHours: 48, emptyBranchProtectHours: 72, protectedBranches: ['main'] },
      thresholds: { defaultMinFreeGb: 30, maxRecoveryGb: 25, staleDirtyBacklogDays: 7 },
      workstations: [{ id: 'm3max', os: 'darwin', aiAgentDir: '/a', minFreeGb: 50 }],
      cloudCleaner: { id: 'praise-cloud', sshHost: 'praise-cloud', minFreeGb: 8 },
    };

    const t0 = new Date(2026, 10, 24, 14, 0, 0).getTime();
    const makeAdapters = () => ({
      selfId: 'm4-pro',
      collectDevice: async () => ({
        online: true,
        inventory: {
          freeBytes: 42 * 1024 ** 3, // < 50 GB -> triggers disk alert
          recoveryBytes: extraAlert ? 30 * 1024 ** 3 : 1024,
          expiredRecoveryCount: 2, // should trigger executeDevice even though actions = []
          repoCount: 1,
          sessionHealth: { ok: true },
          candidates: [
            {
              id: 'cindy-branch-1',
              kind: 'branch',
              repoRoot: '/a/Claude/projects/Project CINDY',
              repoName: 'Project CINDY',
              commonDir: '/a/Claude/projects/Project CINDY/.git',
              originUrl: 'git@github.com:makecindy/cindy.git',
              defaultBranch: 'main',
              branch: 'cindy/epic-goodall',
              headOid: '1111111111111111111111111111111111111111',
              worktreePath: null,
              isPrimary: false,
              locked: false,
              hasKeepSentinel: false,
              dirty: false,
              occupied: false,
              sessionEvidence: { ok: true, active: false, terminal: false },
              runtimeReferenced: { ok: true, referenced: false },
              orcaLedgerActive: false,
              equivalence: { kind: 'diverged', ahead: 1, behind: 0 },
              idleHours: 100,
            },
          ],
          errors: [],
        },
      }),
      resolvePr: () => ({ ok: false, reason: 'sweeper-gh: App 没装到账号 makecindy，按查询失败处理' }),
      executeDevice: async () => {
        executeCalls += 1;
        return { ok: true, reclaimed: 0, driftSkipped: 0, failed: 0, expiredRecoveryPruned: 2, results: [] };
      },
      runCloud: () => ({ ok: true, status: 'ok', freeBytes: 20 * 1024 ** 3, removed: [], kept: [] }),
    });

    // Round 1: new disk alert wakes model (exit 0), makecindy is kept (blocked=0), expired recovery triggers executeDevice
    const r1 = await runFleetHook({ configOverride, nowMs: t0, adapters: makeAdapters() });
    expect(r1.exitCode).toBe(0);
    expect(r1.report.status).toBe('ATTENTION');
    expect(r1.report.totals.blocked).toBe(0);
    expect(r1.report.totals.kept).toBe(1);
    expect(executeCalls).toBe(1);

    // 10m later: launchd daemon MUST still honor 25m cooldown even when status === 'ATTENTION'
    const daemonSkip = await runFleetSweeper({ mode: 'tick', daemon: true, configOverride, nowMs: t0 + 10 * 60_000, adapters: makeAdapters() });
    expect(daemonSkip.status).toBe('SKIPPED_RECENT');

    // 30m later: IDENTICAL alert signature -> MUST suppress duplicate model wake (exit 2 = 0 tokens!)
    const r2 = await runFleetHook({ configOverride, nowMs: t0 + 30 * 60_000, adapters: makeAdapters() });
    expect(r2.exitCode).toBe(2);
    expect(r2.report.needsModelWake).toBe(false);

    // 60m later: NEW alert added -> wakes model immediately (exit 0)
    extraAlert = true;
    const r3 = await runFleetHook({ configOverride, nowMs: t0 + 60 * 60_000, adapters: makeAdapters() });
    expect(r3.exitCode).toBe(0);
    expect(r3.report.needsModelWake).toBe(true);
  });
});

// #350 SC3：总扫地僧前置检查接入全量定时健康审计与失控会话看门狗。
describe('fleet-sweeper-hook automation guards (#350)', () => {
  const at = Date.UTC(2026, 11, 5, 15, 7);

  function buildGuardDb({ failedRuns = 0, runawayTurns = 0 } = {}) {
    const dir = makeStateDir();
    const file = join(dir, 'cindy-fixture.db');
    const db = new DatabaseSync(file);
    db.exec(`
      CREATE TABLE schedules (id TEXT, name TEXT, status TEXT, effort TEXT, model TEXT, model_group TEXT, execution_mode TEXT,
        persistent_session INTEGER, target_session_id TEXT);
      CREATE TABLE schedule_runs (id TEXT, schedule_id TEXT, fired_at INTEGER, finished_at INTEGER, status TEXT, error_msg TEXT);
      CREATE TABLE sessions (id TEXT, title TEXT, status TEXT, source TEXT, orca_role TEXT, pinned_at INTEGER, archived_at INTEGER,
        total_token_usage INTEGER, active_turn_started_at INTEGER, last_activity_at INTEGER, updated_at INTEGER, list_message_count INTEGER);
      CREATE TABLE messages (session_id TEXT, role TEXT, agent_meta TEXT, created_at INTEGER);
      INSERT INTO schedules VALUES ('patrol', '漏交巡检', 'active', 'medium', NULL, 'praise-small-logic', 'agent', 0, NULL);
    `);
    const run = db.prepare('INSERT INTO schedule_runs VALUES (?, ?, ?, ?, ?, ?)');
    const statuses = ['success', ...Array(failedRuns).fill('failed'), 'skipped'];
    statuses.forEach((status, i) => run.run(`r${i}`, 'patrol', at - (statuses.length - i) * 60_000, at, status, null));
    db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, NULL)')
      .run('w1', '长跑 worker', 'active', 'desktop', 'worker', 1_000, at - 1000, at, at);
    const msg = db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?)');
    msg.run('w1', 'user', JSON.stringify({ origin: { kind: 'orca' } }), 1);
    for (let i = 0; i < runawayTurns; i += 1) msg.run('w1', 'assistant', null, i + 2);
    db.close();
    return file;
  }

  function setup(dbPath, extra = {}) {
    const stateDir = makeStateDir();
    const configOverride = { stateDir, workstations: [{ id: 'm4-pro' }], automationGuards: { errorStreakAlert: 3 }, ...extra };
    const adapters = {
      selfId: 'm4-pro',
      collectDevice: async () => ({ online: true, inventory: { candidates: [], freeBytes: 100 * 1024 ** 3 } }),
      resolvePr: () => ({ ok: true }),
      automationGuards: {
        scheduleHealth: (args) => runScheduleHealthGuard({ ...args, dbPath }),
        sessionRunaway: (args) => runSessionRunawayGuard({ ...args, dbPath }),
      },
    };
    const hook = (minutes) => runFleetHook({ configOverride, adapters, nowMs: at + minutes * 60_000, skipCloud: true });
    return { stateDir, configOverride, adapters, hook };
  }

  it('stays silent (exit 2) when there is no new anomaly outside the briefing window', async () => {
    const { hook } = setup(buildGuardDb({ failedRuns: 2, runawayTurns: 10 }));
    const res = await hook(0);
    expect(res.exitCode).toBe(2);
    expect(res.report.automationGuards).toMatchObject({ newAlerts: [], errors: [], errorStreak: 0 });
    expect(res.report.automationGuards.scheduleHealth).toMatchObject({ ok: true, activeSchedules: 1, findings: [] });
    expect(res.report.automationGuards.sessionRunaway).toMatchObject({ ok: true, automationSessions: 1, alerts: [] });
  });

  it('wakes (exit 0) with a short summary on consecutive failures, then dedups the same alert', async () => {
    const { hook, stateDir } = setup(buildGuardDb({ failedRuns: 3 }));
    const first = await hook(0);
    expect(first.exitCode).toBe(0);
    expect(first.report.wakeReasons).toEqual(['定时与会话护栏：「漏交巡检」连续失败 3 次']);
    expect(first.summary).toEqual([
      '需要全设备扫地僧汇报：定时与会话护栏：「漏交巡检」连续失败 3 次',
      '定时健康：「漏交巡检」连续失败 3 次',
    ]);
    expect(readdirSync(stateDir)).toContain('schedule-health-state.json');
    const second = await hook(30);
    expect(second.exitCode).toBe(2);
    expect(second.report.automationGuards.scheduleHealth.findings).toHaveLength(1);
    expect(second.report.automationGuards.newAlerts).toEqual([]);
  });

  it('wakes (exit 0) on a runaway automation session', async () => {
    const { hook } = setup(buildGuardDb({ runawayTurns: 301 }));
    const res = await hook(0);
    expect(res.exitCode).toBe(0);
    expect(res.summary.join('\n')).toContain('失控看门狗：「长跑 worker」已跑 301 轮');
    expect((await hook(30)).exitCode).toBe(2);
  });

  it('wakes once when the guards keep failing to read the database for 3 ticks, and resets after recovery', async () => {
    let broken = true;
    const failing = (name) => (args) => (broken ? { ok: false, guard: name, error: '会话库忙（被锁）' }
      : { ok: true, guard: name, findings: [], newFindings: [], alerts: [], newAlerts: [] });
    const { configOverride } = setup('/unused.db');
    const adapters = {
      selfId: 'm4-pro',
      collectDevice: async () => ({ online: true, inventory: { candidates: [], freeBytes: 100 * 1024 ** 3 } }),
      resolvePr: () => ({ ok: true }),
      automationGuards: { scheduleHealth: failing('schedule-health'), sessionRunaway: failing('session-runaway') },
    };
    const hook = (minutes) => runFleetHook({ configOverride, adapters, nowMs: at + minutes * 60_000, skipCloud: true });
    expect((await hook(0)).exitCode).toBe(2);
    expect((await hook(30)).exitCode).toBe(2);
    const third = await hook(60);
    expect(third.exitCode).toBe(0);
    expect(third.report.wakeReasons[0]).toContain('连续 3 轮读不到会话库');
    expect((await hook(90)).exitCode).toBe(2);
    broken = false;
    const recovered = await hook(120);
    expect(recovered.exitCode).toBe(2);
    expect(recovered.report.automationGuards.errorStreak).toBe(0);
  });

  it('a guard that throws does not break the sweeper round', async () => {
    const { configOverride, adapters } = setup('/unused.db');
    adapters.automationGuards = { scheduleHealth: () => { throw new Error('boom'); }, sessionRunaway: () => { throw new Error('boom'); } };
    const res = await runFleetHook({ configOverride, adapters, nowMs: at, skipCloud: true });
    expect(res.exitCode).toBe(2);
    expect(res.report.status).toBe('OK');
    expect(res.report.automationGuards.errors).toEqual(['schedule-health：boom', 'session-runaway：boom']);
  });

  it('does not run the guards without automationGuards config, and preview never writes guard state', async () => {
    let calls = 0;
    const counting = () => { calls += 1; return { ok: true, findings: [], newFindings: [], alerts: [], newAlerts: [] }; };
    const { configOverride, adapters, stateDir } = setup(buildGuardDb({ failedRuns: 3 }));
    const noGuards = { ...configOverride, automationGuards: undefined };
    const off = await runFleetSweeper({ mode: 'tick', configOverride: noGuards,
      adapters: { ...adapters, automationGuards: { scheduleHealth: counting, sessionRunaway: counting } }, nowMs: at, skipCloud: true });
    expect(calls).toBe(0);
    expect(off.automationGuards).toBeUndefined();
    const preview = await runFleetSweeper({ mode: 'preview', configOverride, adapters, nowMs: at, skipCloud: true });
    expect(preview.automationGuards.newAlerts).toHaveLength(1);
    expect(existsSync(join(stateDir, 'schedule-health-state.json'))).toBe(false);
    expect(existsSync(join(stateDir, 'session-runaway-state.json'))).toBe(false);
  });

  it('keeps off-hour runs silent (exit 2) on P1/P2-only schedule findings and surfaces them in the 09:00 briefing', async () => {
    const dir = makeStateDir();
    const dbPath = join(dir, 'p1-p2.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE schedules (id TEXT, name TEXT, status TEXT, effort TEXT, model TEXT, model_group TEXT, execution_mode TEXT,
        persistent_session INTEGER, target_session_id TEXT, recurring INTEGER);
      CREATE TABLE schedule_runs (id TEXT, schedule_id TEXT, fired_at INTEGER, finished_at INTEGER, status TEXT, error_msg TEXT);
      CREATE TABLE sessions (id TEXT, title TEXT, status TEXT, source TEXT, orca_role TEXT, pinned_at INTEGER, archived_at INTEGER,
        total_token_usage INTEGER, active_turn_started_at INTEGER, last_activity_at INTEGER, updated_at INTEGER, list_message_count INTEGER);
      CREATE TABLE messages (session_id TEXT, role TEXT, agent_meta TEXT, created_at INTEGER);
      INSERT INTO schedules VALUES ('s-max', '高档巡检', 'active', 'max', NULL, NULL, 'agent', 0, NULL, 1);
    `);
    db.close();

    const stateDir = makeStateDir();
    writeFileSync(join(stateDir, 'cloud-stale-user-sessions.json'), JSON.stringify({
      version: 1,
      updatedAt: new Date(2026, 10, 24, 8, 30, 0).toISOString(),
      total: 3,
      byDevice: { 'sg-google': { count: 3, sample: [{ id: 'u1', title: 'Old cloud chat', idleDays: 9 }] } },
    }));
    const configOverride = { stateDir, workstations: [{ id: 'm4-pro', profile: 'workstation' }], automationGuards: { errorStreakAlert: 3 } };
    const adapters = {
      selfId: 'm4-pro',
      collectDevice: async () => ({ online: true, inventory: { candidates: [], freeBytes: 120 * 1024 ** 3, cliStats: { totalBytes: 50 * 1024 ** 2 } } }),
      resolvePr: () => ({ ok: true }),
      automationGuards: {
        scheduleHealth: (args) => runScheduleHealthGuard({ ...args, dbPath }),
        sessionRunaway: (args) => runSessionRunawayGuard({ ...args, dbPath }),
      },
    };

    // Off-hour (14:15): P1/P2 findings MUST NOT wake the model!
    const offHour = new Date(2026, 10, 24, 14, 15, 0).getTime();
    const quiet = await runFleetHook({ configOverride, adapters, nowMs: offHour, skipCloud: true });
    expect(quiet.exitCode).toBe(2);
    expect(quiet.report.needsModelWake).toBe(false);
    expect(quiet.report.automationGuards.newAlerts).toEqual([]);
    expect(quiet.report.automationGuards.digestAlerts.length).toBeGreaterThanOrEqual(2);
    expect(summarizeWake(quiet.report)).toEqual([]);

    // 09:05 briefing window: P1/P2 digest + stale cloud user sessions trigger the daily briefing and render pending_briefing.md!
    const morning = new Date(2026, 10, 24, 9, 5, 0).getTime();
    const briefed = await runFleetHook({ configOverride, adapters, nowMs: morning, skipCloud: true });
    expect(briefed.exitCode).toBe(0);
    expect(briefed.report.needsModelWake).toBe(true);
    expect(briefed.report.wakeReasons[0]).toContain('定时 P1/P2 提醒');
    expect(briefed.report.wakeReasons[0]).toContain('云端空闲 ≥7 天用户会话 3 个');
    // summarizeWake MUST NOT attach scheduleHealth.summaryText when there are no P0 findings.
    expect(briefed.summary.some((line) => line.startsWith('定时健康：'))).toBe(false);
    expect(existsSync(join(stateDir, 'pending_briefing.md'))).toBe(true);
    const md = readFileSync(join(stateDir, 'pending_briefing.md'), 'utf8').trim();
    const mdLines = md.split('\n');
    expect(mdLines.length).toBeGreaterThanOrEqual(4);
    expect(mdLines.length).toBeLessThanOrEqual(6);
    expect(md.length).toBeLessThanOrEqual(1500);
    expect(md).toContain('云端空闲 ≥7 天用户会话 3 个');
    expect(md).toContain('定时 P1/P2 提醒');
  });
});

describe('Linux cloud SSH, multi-cloud /tmp reclaim, and pending_briefing.md sanitization', () => {
  const sgCloud = {
    id: 'sg-cindy',
    displayName: 'SG-Cindy',
    profile: 'cloud-cli-test',
    os: 'linux',
    sshHost: 'sg-cindy',
    sshHostAlt: 'cindy-sg-cindy',
    serviceUser: 'ubuntu',
    aiAgentDir: '/home/ubuntu/AI-Agent',
    scanRoots: ['/home/ubuntu/AI-Agent', '/home/ubuntu/projects'],
    nodeBinCandidates: ['/home/ubuntu/.config/Cindy/remote-desktop-service/state/node'],
    minFreeGb: 15,
    maxRecoveryGb: 3,
    recoveryRetentionDays: 7,
    cliReclaimMode: 'reclaim',
    cliLogRetentionDays: 7,
    tmpReclaim: true,
  };

  it('runLinuxSsh falls back to sshHostAlt on DNS error and wraps command with serviceUser + node resolver', async () => {
    const calls = [];
    const runAsyncFn = async (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      if (calls.length === 1) return { ok: false, status: 255, stdout: '', stderr: 'ssh: Could not resolve hostname sg-cindy' };
      return { ok: true, status: 0, stdout: 'ok', stderr: '' };
    };
    const res = await runLinuxSsh(sgCloud, '"$LETHE_NODE" -v', { needNode: true, input: '{"hello":1}', runAsyncFn });
    expect(res.ok).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[0].args).toContain('sg-cindy');
    expect(calls[0].args).toContain('ControlMaster=no');
    expect(calls[0].args).toContain('ControlPath=none');
    expect(calls[1].args).toContain('cindy-sg-cindy');
    expect(calls[1].args).toContain('ControlMaster=no');
    expect(calls[1].args).toContain('ControlPath=none');
    expect(calls[1].opts.input).toBe('{"hello":1}');
    const remoteScript = calls[1].args[calls[1].args.length - 1];
    expect(remoteScript).toContain('ubuntu');
    expect(remoteScript).toContain('LETHE_NODE');
    expect(remoteScript).toContain('</dev/null');
    const bashCheck = spawnSync('bash', ['-n', '-c', remoteScript], { encoding: 'utf8' });
    if (bashCheck.error?.code !== 'ENOENT') {
      expect(bashCheck.status, bashCheck.stderr).toBe(0);
    }
  });

  it('collectDeviceInventory and executeDevicePlan sync thin agent, pass Linux cloud flags, and stream plan via stdin without /tmp', async () => {
    const syncCalls = [];
    const sshCalls = [];
    const fakeSync = {
      remoteThinAgentDir: (dev) => `/home/${dev.serviceUser}/.local/share/lethe`,
      remoteThinScriptPath: (dev, name) => `/home/${dev.serviceUser}/.local/share/lethe/scripts/${name}`,
      buildLinuxExecPrefix: (dev) => ({ shellWrap: (cmd) => `WRAP(${dev.serviceUser})::${cmd}` }),
      buildNodeResolverSnippet: () => 'LETHE_NODE=/usr/bin/node',
      syncThinAgent: async (dev) => {
        syncCalls.push(dev.id);
        return { ok: true, synced: true, digest: 'abc', remoteDir: `/home/${dev.serviceUser}/.local/share/lethe`, host: dev.sshHost };
      },
    };
    const runAsyncFn = async (_cmd, args, opts) => {
      sshCalls.push({ remoteCmd: args[args.length - 1], input: opts?.input });
      return { ok: true, status: 0, stdout: JSON.stringify({ freeBytes: 30 * 1024 ** 3, candidates: [], ok: true, reclaimed: 1, failed: 0, results: [] }), stderr: '' };
    };

    const gateway = { ...sgCloud, id: 'us-google', profile: 'cloud-gateway', serviceUser: 'cindy', sshHost: 'praise-cloud', sshHostAlt: undefined };
    const invRes = await collectDeviceInventory(gateway, 'm4-pro', { fetchOrigin: false, runAsyncFn, thinAgentSync: fakeSync });
    expect(invRes.online).toBe(true);
    expect(syncCalls).toEqual(['us-google']);
    expect(sshCalls[0].remoteCmd).toContain('--company-git-host');
    expect(sshCalls[0].remoteCmd).toContain('git.example.invalid');
    expect(sshCalls[0].remoteCmd).toContain('--profile');
    expect(sshCalls[0].remoteCmd).toContain('cloud-gateway');
    expect(sshCalls[0].remoteCmd).toContain('--skip-git-repos');
    expect(sshCalls[0].remoteCmd).toContain('--recovery-retention-days 7');
    expect(sshCalls[0].remoteCmd).toContain('--cli-reclaim-mode');
    expect(sshCalls[0].remoteCmd).toContain('--cli-retention-days 7');
    expect(sshCalls[0].remoteCmd).toContain('--scan-roots');

    const execRes = await executeDevicePlan(gateway, 'm4-pro', { actions: [], cliReclaim: { enabled: true, retentionDays: 7 } }, { runAsyncFn, thinAgentSync: fakeSync });
    expect(execRes.ok).toBe(true);
    expect(sshCalls[1].remoteCmd).toContain('/home/cindy/.local/share/lethe/.plan-');
    expect(sshCalls[1].remoteCmd).not.toContain('/tmp/');
    expect(sshCalls[1].remoteCmd).toContain('--company-git-host');
    expect(JSON.parse(sshCalls[1].input)).toMatchObject({ cliReclaim: { enabled: true, retentionDays: 7 } });
  });

  it('honors per-device maxRecoveryGb, injects cloud cliReclaim plan, and runs multi-cloud /tmp reclaim respecting lowPriority and skipCloud', async () => {
    const stateDir = makeStateDir();
    const seenPlans = {};
    const tmpCalls = [];
    const bwh = { ...sgCloud, id: 'bwh-la', displayName: 'US-Linux', sshHost: 'bwh-la', sshHostAlt: undefined, serviceUser: 'cindy', lowPriority: true, minFreeGb: 20, maxRecoveryGb: 1.5 };
    const configOverride = {
      stateDir,
      thresholds: { defaultMinFreeGb: 30, maxRecoveryGb: 25, staleDirtyBacklogDays: 7 },
      workstations: [bwh, sgCloud],
    };
    const report = await runFleetSweeper({
      mode: 'tick',
      configOverride,
      nowMs: new Date(2026, 10, 24, 14, 0, 0).getTime(),
      adapters: {
        selfId: 'm4-pro',
        collectDevice: async (dev) => ({
          online: true,
          inventory: {
            freeBytes: 25 * 1024 ** 3,
            recoveryBytes: dev.id === 'sg-cindy' ? 4 * 1024 ** 3 : 1 * 1024 ** 3, // exceeds sg-cindy maxRecoveryGb=3 (not global 25!)
            repoCount: 1,
            sessionHealth: { ok: true },
            candidates: [],
            errors: [],
            cliReclaim: { totalBytes: 0, deletedFiles: 0, deletedBytes: 0 },
          },
        }),
        executeDevice: async (dev, _self, plan) => {
          seenPlans[dev.id] = plan;
          return {
            ok: true,
            reclaimed: 0,
            failed: 0,
            results: [],
            cliReclaimResult: { deletedFiles: 4, deletedBytes: 25 * 1024 ** 2, reclaimedBytes: 25 * 1024 ** 2 },
            ...(dev.id === 'sg-cindy' ? { lowDiskGuardTriggered: true, lowDiskSkipped: 1 } : {}),
          };
        },
        runCloud: (opts) => {
          tmpCalls.push(opts);
          return { ok: true, status: 'ok', freeBytes: 25 * 1024 ** 3, removed: ['/tmp/fleet-pr-test-old'], kept: [] };
        },
      },
    });

    expect(report.alerts.some((a) => a.includes('sg-cindy') && a.includes('超过上限 3 GB'))).toBe(true);
    expect(seenPlans['sg-cindy']).toMatchObject({
      recoveryRetentionDays: 7,
      maxRecoveryBytes: 2 * 1024 ** 3,
      minFreeBytes: 15 * 1024 ** 3,
      cliReclaim: { enabled: true, retentionDays: 7, tmuxIdleHours: 24, orphanMinHours: 24, killOrphans: true },
    });
    expect(seenPlans['bwh-la'].maxRecoveryBytes).toBe(Math.round(1.5 * 1024 ** 3));
    // Non-lowPriority cloud runs before lowPriority bwh-la, and bwh-la passes serviceUser='cindy'.
    expect(tmpCalls.map((c) => c.deviceId)).toEqual(['sg-cindy', 'bwh-la']);
    expect(tmpCalls[0].serviceUser).toBeUndefined();
    expect(tmpCalls[1].serviceUser).toBe('cindy');
    expect(report.devices['sg-cindy'].cliReclaim).toEqual({ deletedFiles: 4, deletedBytes: 25 * 1024 ** 2, reclaimedBytes: 25 * 1024 ** 2 });
    expect(report.devices['sg-cindy'].lowDiskGuardTriggered).toBe(true);
    expect(report.devices['sg-cindy'].lowDiskSkipped).toBe(1);
    expect(report.devices['sg-cindy'].tmpReclaim.removed).toEqual(['/tmp/fleet-pr-test-old']);
    const rendered = renderPendingBriefingMd(report, report);
    expect(rendered).toContain('50.0 MB（8 文件）');
  });

  it('sanitizeBriefingText and renderPendingBriefingMd redact paths, 64-hex IDs, IPv4, and secret tokens within 4-6 lines and <= 1500 chars', () => {
    const hexId = 'a1b2c3d4'.repeat(8);
    const raw = [
      '路径 /Users/praise/AI-Agent/secret 和 /home/cindy/.config/db 和 D:/Users/praise/work',
      `ID ${hexId} IP 10.20.30.40 令牌 sk-proj-1234567890abcd ghp_1234567890abcdef ghs_9876543210abcdef`,
    ].join(' ');
    const clean = sanitizeBriefingText(raw);
    expect(clean).not.toContain('/Users/praise');
    expect(clean).not.toContain('/home/cindy');
    expect(clean).not.toContain('D:/Users/praise');
    expect(clean).not.toContain(hexId);
    expect(clean).not.toContain('10.20.30.40');
    expect(clean).not.toContain('sk-proj-');
    expect(clean).not.toContain('ghp_');
    expect(clean).not.toContain('ghs_');

    const md = renderPendingBriefingMd(
      {
        status: 'ATTENTION',
        wakeReasons: [`磁盘告警 192.168.1.9 ${hexId} /home/cindy/work sk-secret12345678`],
        alerts: ['sg-google 剩余磁盘 6.5 GB 低于阈值 8 GB'],
        errors: [],
        totals: { reclaimed: 5, failed: 0, staleDirtyBacklog: 1, persistentBlocked: 0 },
        daily24hReclaimed: 12,
        offlineDevices: [{ id: 'm2-air' }],
        staleCloudUserSessions: { total: 2, byDevice: { 'sg-google': { count: 2, sample: [] } } },
        automationGuards: { newAlerts: [], digestAlerts: ['「高档任务」用 effort=max'] },
      },
      {
        devices: {
          'm4-pro': { online: true, profile: 'workstation', freeGb: 120.5, cliReclaim: { totalBytes: 80 * 1024 ** 2 } },
          'sg-google': { online: true, displayName: 'SG-Google', profile: 'cloud-cli-test', freeGb: 6.5, cliReclaim: { reclaimedBytes: 42 * 1024 ** 2, reclaimedFiles: 6 }, tmpReclaim: { ok: true, removed: ['x'] } },
        },
      },
    );
    const lines = md.split('\n');
    expect(lines.length).toBeGreaterThanOrEqual(4);
    expect(lines.length).toBeLessThanOrEqual(6);
    expect(md.length).toBeLessThanOrEqual(1500);
    expect(md).toContain('本轮回收 5 项');
    expect(md).toContain('24h 累计 12 项');
    expect(md).toContain('SG-Google 6.5 GB');
    expect(md).toContain('m2-air');
    expect(md).not.toContain('192.168.1.9');
    expect(md).not.toContain(hexId);
    expect(md).not.toContain('/home/cindy');
    expect(md).not.toContain('sk-secret');
  });

  it('runAsync timeout cleanly destroys pipes and resolves timedOut=true even when a grandchild holds stdout/stderr open', async () => {
    const childScript = [
      'const { spawn } = require("node:child_process");',
      'const grand = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], {',
      '  stdio: ["ignore", "inherit", "inherit"],',
      '  detached: true,',
      '});',
      'grand.unref();',
      'process.stdout.write("GRANDPID:" + grand.pid + "\\n");',
      'setTimeout(() => {}, 10000);',
    ].join('\n');

    const started = Date.now();
    let grandPid = null;
    try {
      const res = await runAsync(process.execPath, ['-e', childScript], { timeout: 350 });
      const elapsedMs = Date.now() - started;
      const m = /GRANDPID:(\d+)/.exec(res.stdout || '');
      if (m) grandPid = Number(m[1]);
      expect(res.ok).toBe(false);
      expect(res.status).toBe(-1);
      expect(res.timedOut).toBe(true);
      expect(elapsedMs).toBeLessThan(3500);
    } finally {
      if (grandPid) {
        try { process.kill(grandPid, 'SIGKILL'); } catch {}
      }
    }
  });
});
