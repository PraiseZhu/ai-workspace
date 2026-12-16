import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildCentralPrResolver, evaluateWakeDecision, runFleetSweeper } from '../scripts/fleet-sweeper.mjs';
import { runFleetHook } from '../scripts/schedule-checks/fleet-sweeper-hook.mjs';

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
