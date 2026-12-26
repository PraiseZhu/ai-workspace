import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyPausedReminderDedup,
  buildScheduleDeleteBatches,
  classifyDeviceSchedules,
  DAY_MS,
  HOUR_MS,
  parseDeviceSchedulesOutput,
  parsePrTrigger,
  parsePullRequestDetails,
  readLocalSchedules,
  runSchedulePrune,
  SCHEDULE_PRUNE_BATCHES_FILE,
  SCHEDULE_PRUNE_STATE_FILE,
} from '../scripts/schedule-prune.mjs';
import { runSessionArchiveHook } from '../scripts/schedule-checks/session-archive-hook.mjs';
import { runArchiveList } from '../scripts/fleet-sweeper.mjs';
import { loadNodeDatabaseSync } from '../scripts/lib/sqlite-readonly.mjs';

const NOW = Date.parse('2026-12-26T02:15:00Z'); // 2026-12-26 10:15 Asia/Shanghai
const tempDirs = [];

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'lethe-schedule-prune-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('schedule-prune classification rules (SC1–SC3)', () => {
  it('SC1: deletes expired one-off schedules >= 72h after last_fired_at, keeps 71h and active recurring schedules', () => {
    const schedules = [
      { id: 'oneoff-72h', name: '满72h一次性', status: 'expired', recurring: false, last_fired_at: NOW - 72 * HOUR_MS, pr_trigger: null },
      { id: 'oneoff-96h', name: '满96h一次性', status: 'expired', recurring: 0, last_fired_at: NOW - 96 * HOUR_MS, pr_trigger: null },
      { id: 'oneoff-71h', name: '仅71h一次性', status: 'expired', recurring: false, last_fired_at: NOW - 71 * HOUR_MS, pr_trigger: null },
      { id: 'oneoff-72h-minus-1ms', name: '差1ms满72h', status: 'expired', recurring: false, last_fired_at: NOW - (72 * HOUR_MS - 1), pr_trigger: null },
      { id: 'oneoff-no-fired', name: '无触发时间一次性', status: 'expired', recurring: false, last_fired_at: null, pr_trigger: null },
      { id: 'oneoff-active', name: '未触发一次性', status: 'active', recurring: false, last_fired_at: null, pr_trigger: null },
      { id: 'recurring-active', name: '启用中循环定时', status: 'active', recurring: true, last_fired_at: NOW - 10 * DAY_MS, pr_trigger: null },
      { id: 'recurring-expired', name: '过期循环定时无PR', status: 'expired', recurring: true, last_fired_at: NOW - 10 * DAY_MS, pr_trigger: null },
    ];

    const res = classifyDeviceSchedules({ device: 'm4-pro', deviceId: 'local', schedules, nowMs: NOW });

    expect(res.toDelete.map((x) => x.id)).toEqual(['oneoff-72h', 'oneoff-96h']);
    expect(res.toDelete.every((x) => x.category === 'expired-one-off')).toBe(true);
    expect(res.paused).toEqual([]);
    expect(res.toDelete.map((x) => x.id)).not.toContain('oneoff-71h');
    expect(res.toDelete.map((x) => x.id)).not.toContain('oneoff-72h-minus-1ms');
    expect(res.toDelete.map((x) => x.id)).not.toContain('oneoff-no-fired');
    expect(res.toDelete.map((x) => x.id)).not.toContain('recurring-active');
    expect(res.toDelete.map((x) => x.id)).not.toContain('recurring-expired');
  });

  it('SC2: deletes prTrigger schedules whose PR merged/closed >= 72h regardless of status; keeps open, <72h, or unknown PRs', () => {
    const prFixtures = {
      'org/repo#1': { state: 'MERGED', mergedAt: new Date(NOW - 72 * HOUR_MS).toISOString(), closedAt: new Date(NOW - 72 * HOUR_MS).toISOString() },
      'org/repo#2': { state: 'CLOSED', mergedAt: null, closedAt: new Date(NOW - 80 * HOUR_MS).toISOString() },
      'org/repo#3': { state: 'MERGED', mergedAt: new Date(NOW - 71 * HOUR_MS).toISOString(), closedAt: new Date(NOW - 71 * HOUR_MS).toISOString() },
      'org/repo#4': { state: 'CLOSED', mergedAt: null, closedAt: new Date(NOW - 71 * HOUR_MS).toISOString() },
      'org/repo#5': { state: 'OPEN', mergedAt: null, closedAt: null },
      'org/repo#6': { state: 'UNKNOWN', mergedAt: null, closedAt: null },
      'org/repo#7': { state: 'MERGED', mergedAt: null, closedAt: null },
    };
    const prLookup = (slug, num) => prFixtures[`${slug.toLowerCase()}#${num}`] ?? { state: 'UNKNOWN', mergedAt: null, closedAt: null };

    const schedules = [
      { id: 'pr-merged-active', name: 'PR #1', status: 'active', recurring: 1, pr_trigger: JSON.stringify({ url: 'https://github.com/org/repo/pull/1', change: 'any' }) },
      { id: 'pr-merged-paused', name: 'PR #1 paused', status: 'paused', recurring: 1, updated_at: NOW - 20 * DAY_MS, pr_trigger: JSON.stringify({ url: 'https://github.com/org/repo/pull/1', change: 'any' }) },
      { id: 'pr-closed-expired', name: 'PR #2 expired', status: 'expired', recurring: 1, pr_trigger: JSON.stringify({ url: 'https://github.com/org/repo/pull/2', change: 'any' }) },
      { id: 'pr-closed-active', name: 'PR #2 active', status: 'active', recurring: 1, pr_trigger: JSON.stringify({ url: 'https://github.com/org/repo/pull/2', change: 'any' }) },
      { id: 'pr-merged-71h', name: 'PR #3 <72h', status: 'expired', recurring: 1, pr_trigger: JSON.stringify({ url: 'https://github.com/org/repo/pull/3', change: 'any' }) },
      { id: 'pr-closed-71h', name: 'PR #4 <72h', status: 'paused', recurring: 1, updated_at: NOW - 20 * DAY_MS, pr_trigger: JSON.stringify({ url: 'https://github.com/org/repo/pull/4', change: 'any' }) },
      { id: 'pr-open-paused', name: 'PR #5 open paused', status: 'paused', recurring: 1, updated_at: NOW - 30 * DAY_MS, pr_trigger: JSON.stringify({ url: 'https://github.com/org/repo/pull/5', change: 'any' }) },
      { id: 'pr-unknown', name: 'PR #6 unknown', status: 'expired', recurring: 1, pr_trigger: JSON.stringify({ url: 'https://github.com/org/repo/pull/6', change: 'any' }) },
      { id: 'pr-missing-ended', name: 'PR #7 no timestamp', status: 'expired', recurring: 1, pr_trigger: JSON.stringify({ url: 'https://github.com/org/repo/pull/7', change: 'any' }) },
      { id: 'pr-bad-trigger', name: 'PR bad url', status: 'paused', recurring: 1, updated_at: NOW - 30 * DAY_MS, pr_trigger: '{"url":"https://gitlab.example.com/a/b/-/merge_requests/9"}' },
    ];

    const res = classifyDeviceSchedules({ device: 'm1-max', deviceId: 'dev-m1', schedules, prLookup, nowMs: NOW });

    expect(res.toDelete.map((x) => x.id)).toEqual([
      'pr-merged-active',
      'pr-merged-paused',
      'pr-closed-expired',
      'pr-closed-active',
    ]);
    expect(res.toDelete.every((x) => x.category === 'pr-ended')).toBe(true);
    // 带 prTrigger 的定时即使 paused 超过 14 天，也绝不进暂停提醒清单
    expect(res.paused).toEqual([]);
    expect(res.unknownPrs.map((x) => x.id)).toEqual(['pr-unknown', 'pr-missing-ended', 'pr-bad-trigger']);
  });

  it('SC3: lists non-PR schedules paused >= 14 days without deleting them, and suppresses duplicate reminder within 7 days', () => {
    const schedules = [
      { id: 'paused-14d', name: '暂停刚好14天', status: 'paused', recurring: 1, updated_at: NOW - 14 * DAY_MS, pr_trigger: null },
      { id: 'paused-20d', name: '暂停20天', status: 'paused', recurring: 1, updated_at: NOW - 20 * DAY_MS, pr_trigger: null },
      { id: 'paused-13d', name: '暂停13天', status: 'paused', recurring: 1, updated_at: NOW - 13 * DAY_MS, pr_trigger: null },
      { id: 'paused-with-pr', name: '暂停的PR跟进', status: 'paused', recurring: 1, updated_at: NOW - 30 * DAY_MS, pr_trigger: '{"url":"https://github.com/org/repo/pull/99"}' },
    ];

    const res = classifyDeviceSchedules({
      device: 'm4-pro',
      deviceName: 'M4 PRO',
      deviceId: 'local',
      schedules,
      prLookup: () => ({ state: 'OPEN', mergedAt: null, closedAt: null }),
      nowMs: NOW,
    });

    expect(res.toDelete).toEqual([]);
    expect(res.paused.map((x) => ({ id: x.id, pausedDays: x.pausedDays }))).toEqual([
      { id: 'paused-14d', pausedDays: 14 },
      { id: 'paused-20d', pausedDays: 20 },
    ]);

    const stateDir = makeTempDir();
    // 第 1 次运行：触发提醒
    const first = applyPausedReminderDedup({ stateDir, paused: res.paused, nowMs: NOW, write: true, markRanDate: '2026-12-26' });
    expect(first.shouldRemindPaused).toBe(true);
    expect(first.newPaused.map((x) => x.id)).toEqual(['paused-14d', 'paused-20d']);

    // 7 天内（+3 天、+6 天 23 小时）同一批再次运行：不再触发提醒
    const within3d = applyPausedReminderDedup({ stateDir, paused: res.paused, nowMs: NOW + 3 * DAY_MS, write: true, markRanDate: '2026-12-29' });
    expect(within3d.shouldRemindPaused).toBe(false);
    expect(within3d.newPaused).toEqual([]);

    const within6d23h = applyPausedReminderDedup({ stateDir, paused: res.paused, nowMs: NOW + 7 * DAY_MS - HOUR_MS, write: true, markRanDate: '2027-01-01' });
    expect(within6d23h.shouldRemindPaused).toBe(false);
    expect(within6d23h.newPaused).toEqual([]);

    // 满 7 天后再运行：重新触发提醒
    const after7d = applyPausedReminderDedup({ stateDir, paused: res.paused, nowMs: NOW + 7 * DAY_MS, write: true, markRanDate: '2027-01-02' });
    expect(after7d.shouldRemindPaused).toBe(true);
    expect(after7d.newPaused.map((x) => x.id)).toEqual(['paused-14d', 'paused-20d']);
  });
});

describe('schedule-prune multi-device orchestration, batching, and fail-closed errors (SC4)', () => {
  it('SC4: skips failed device with zero delete batches, records error, processes other devices, and splits batches <= 20 per device', async () => {
    const stateDir = makeTempDir();
    const m1Schedules = Array.from({ length: 25 }, (_, i) => ({
      id: `m1-exp-${String(i + 1).padStart(2, '0')}`,
      name: `过期一次 ${i + 1}`,
      status: 'expired',
      recurring: false,
      last_fired_at: NOW - 80 * HOUR_MS,
      pr_trigger: null,
    }));
    const m4Schedules = [
      { id: 'm4-pr-1', name: 'PR #10', status: 'active', recurring: true, pr_trigger: JSON.stringify({ url: 'https://github.com/org/repo/pull/10', change: 'any' }) },
      { id: 'm4-active-keep', name: '全设备巡检', status: 'active', recurring: true, last_fired_at: NOW - 10 * DAY_MS, pr_trigger: null },
      { id: 'm4-paused-15d', name: '视频对账', status: 'paused', recurring: true, updated_at: NOW - 15 * DAY_MS, pr_trigger: null },
    ];

    const config = {
      stateDir,
      deviceStepTimeoutMs: 60_000,
      archiveDeviceTimeoutMs: 10_000,
      workstations: [
        { id: 'm4-pro', displayName: 'M4 PRO', os: 'darwin', cindyDeviceId: 'dev-m4' },
        { id: 'm1-max', displayName: 'M1 MAX', os: 'darwin', cindyDeviceId: 'dev-m1' },
        { id: 'm2-air', displayName: 'M2 AIR', os: 'darwin', cindyDeviceId: 'dev-m2' },
      ],
    };

    const readDeviceSchedules = vi.fn(async (dev) => {
      if (dev.id === 'm2-air') throw new Error('SSH unreachable: host offline');
      if (dev.id === 'm1-max') return m1Schedules;
      return m4Schedules;
    });
    const lookupPr = vi.fn(async (slug, num) => {
      if (slug === 'org/repo' && num === 10) {
        return { state: 'MERGED', mergedAt: new Date(NOW - 75 * HOUR_MS).toISOString(), closedAt: new Date(NOW - 75 * HOUR_MS).toISOString() };
      }
      return { state: 'UNKNOWN', mergedAt: null, closedAt: null };
    });

    const result = await runSchedulePrune({
      config,
      stateDir,
      nowMs: NOW,
      daily: true,
      adapters: { selfId: 'm4-pro', readDeviceSchedules, lookupPr },
    });

    expect(result.ok).toBe(true);
    expect(result.skipped).toBe(false);
    expect(result.shouldWake).toBe(true);
    expect(result.totalToDelete).toBe(26);
    expect(result.deviceErrors).toEqual([
      expect.objectContaining({ device: 'm2-air', error: expect.stringContaining('SSH unreachable') }),
    ]);

    // 失败设备 m2-air 无任何待删批次
    expect(result.batches.some((b) => b.device === 'm2-air' || b.deviceId === 'dev-m2')).toBe(false);
    // 每批严格单设备且 <= 20 条：m4-pro (1) + m1-max (20 + 5)
    expect(result.batches.map((b) => ({ device: b.device, deviceId: b.deviceId, isLocal: b.isLocal, count: b.count }))).toEqual([
      { device: 'm4-pro', deviceId: 'local', isLocal: true, count: 1 },
      { device: 'm1-max', deviceId: 'dev-m1', isLocal: false, count: 20 },
      { device: 'm1-max', deviceId: 'dev-m1', isLocal: false, count: 5 },
    ]);
    for (const batch of result.batches) {
      expect(batch.schedule_ids.length).toBeLessThanOrEqual(20);
      expect(batch.schedule_ids.length).toBe(batch.count);
    }

    // 落盘 state/schedule-prune-batches.json 与 state/schedule-prune-state.json
    const writtenBatches = JSON.parse(readFileSync(join(stateDir, SCHEDULE_PRUNE_BATCHES_FILE), 'utf8'));
    expect(writtenBatches.totalToDelete).toBe(26);
    expect(writtenBatches.batches).toHaveLength(3);
    expect(writtenBatches.newPaused.map((x) => x.id)).toEqual(['m4-paused-15d']);
    expect(writtenBatches.shouldRemindPaused).toBe(true);
    expect(writtenBatches.deviceErrors).toHaveLength(1);

    const writtenState = JSON.parse(readFileSync(join(stateDir, SCHEDULE_PRUNE_STATE_FILE), 'utf8'));
    expect(writtenState.lastRunDate).toBe('2026-12-26');

    // 同一自然日 15 分钟内在途保护窗口内重入：跳过扫描且保留在途 schedule-prune-batches.json 不被清空
    readDeviceSchedules.mockClear();
    const inFlightSameDay = await runSchedulePrune({
      config,
      stateDir,
      nowMs: NOW + 2 * 60_000,
      daily: true,
      adapters: { selfId: 'm4-pro', readDeviceSchedules, lookupPr },
    });
    expect(inFlightSameDay.skipped).toBe(true);
    expect(inFlightSameDay.shouldWake).toBe(false);
    expect(readDeviceSchedules).not.toHaveBeenCalled();
    const preservedBatches = JSON.parse(readFileSync(join(stateDir, SCHEDULE_PRUNE_BATCHES_FILE), 'utf8'));
    expect(preservedBatches.totalToDelete).toBe(26);
    expect(preservedBatches.batches).toHaveLength(3);

    // 同一自然日过在途保护窗口（如 +1 小时）后再次 daily 运行：跳过扫描并写出空批次文件，避免重复执行与重复提醒
    readDeviceSchedules.mockClear();
    const secondSameDay = await runSchedulePrune({
      config,
      stateDir,
      nowMs: NOW + HOUR_MS,
      daily: true,
      adapters: { selfId: 'm4-pro', readDeviceSchedules, lookupPr },
    });
    expect(secondSameDay.skipped).toBe(true);
    expect(secondSameDay.shouldWake).toBe(false);
    expect(readDeviceSchedules).not.toHaveBeenCalled();
    const clearedBatches = JSON.parse(readFileSync(join(stateDir, SCHEDULE_PRUNE_BATCHES_FILE), 'utf8'));
    expect(clearedBatches.skippedAlreadyRanToday).toBe(true);
    expect(clearedBatches.batches).toEqual([]);
    expect(clearedBatches.newPaused).toEqual([]);

    // 次日首轮运行（待删已清、同一暂停项仍在 7 天内）：会重新扫描，但不重复触发暂停提醒
    const nextDay = await runSchedulePrune({
      config,
      stateDir,
      nowMs: NOW + DAY_MS,
      daily: true,
      adapters: {
        selfId: 'm4-pro',
        readDeviceSchedules: vi.fn(async (dev) => (dev.id === 'm4-pro'
          ? [{ id: 'm4-paused-15d', name: '视频对账', status: 'paused', recurring: true, updated_at: NOW - 15 * DAY_MS, pr_trigger: null }]
          : [])),
        lookupPr,
      },
    });
    expect(nextDay.skipped).toBe(false);
    expect(nextDay.paused.map((x) => x.id)).toEqual(['m4-paused-15d']);
    expect(nextDay.newPaused).toEqual([]);
    expect(nextDay.shouldRemindPaused).toBe(false);
    expect(nextDay.shouldWake).toBe(false);
  });

  it('builds deduplicated single-device delete batches and validates device output strictly', () => {
    const batches = buildScheduleDeleteBatches([
      { device: 'm4-pro', deviceId: 'local', id: 'dup-1', name: 'A', category: 'expired-one-off', reason: 'r' },
      { device: 'm4-pro', deviceId: 'local', id: 'dup-1', name: 'A', category: 'expired-one-off', reason: 'r' },
      { device: 'm1-max', deviceId: 'dev-m1', id: 'dup-1', name: 'A on m1', category: 'expired-one-off', reason: 'r' },
    ], { maxBatchSize: 20 });
    expect(batches).toHaveLength(2);
    expect(batches[0].schedule_ids).toEqual(['dup-1']);
    expect(batches[1].schedule_ids).toEqual(['dup-1']);

    expect(() => parseDeviceSchedulesOutput('not-json')).toThrow();
    expect(() => parseDeviceSchedulesOutput(JSON.stringify({ version: 1, ok: false, error: 'locked' }))).toThrow('locked');
    expect(() => parseDeviceSchedulesOutput(JSON.stringify({ version: 1, ok: true, schedules: [{ id: 'a' }, { id: 'a' }] }))).toThrow();
  });

  it('parses prTrigger formats and GitHub PR API payloads accurately', () => {
    expect(parsePrTrigger(null)).toEqual({ hasPrTrigger: false, ref: null });
    expect(parsePrTrigger('')).toEqual({ hasPrTrigger: false, ref: null });
    expect(parsePrTrigger('{}')).toEqual({ hasPrTrigger: false, ref: null });
    expect(parsePrTrigger('{"url":"https://github.com/PraiseZhu/ai-workspace/pull/686","change":"any"}')).toEqual({
      hasPrTrigger: true,
      ref: { slug: 'PraiseZhu/ai-workspace', number: 686, key: 'praisezhu/ai-workspace#686' },
    });
    expect(parsePrTrigger('not-valid-json')).toEqual({ hasPrTrigger: true, ref: null });
    // P2 回归：合法 JSON 但非对象（数组、布尔、数字、字符串）及原始值均按损坏 PR 触发器 fail-closed，绝不判为非 PR 定时
    for (const corrupt of ['[]', 'true', 'false', '42', '"str"', [], true, false, 0, 1]) {
      expect(parsePrTrigger(corrupt), String(corrupt)).toEqual({ hasPrTrigger: true, ref: null });
    }
    const corruptClassified = classifyDeviceSchedules({
      device: 'm4-pro',
      deviceId: 'local',
      schedules: [
        { id: 'corrupt-exp', name: '损坏数组过期', status: 'expired', recurring: false, last_fired_at: NOW - 80 * HOUR_MS, pr_trigger: '[]' },
        { id: 'corrupt-paused', name: '损坏数字暂停', status: 'paused', recurring: true, updated_at: NOW - 20 * DAY_MS, pr_trigger: '42' },
      ],
      nowMs: NOW,
    });
    expect(corruptClassified.toDelete).toEqual([]);
    expect(corruptClassified.paused).toEqual([]);
    expect(corruptClassified.unknownPrs.map((x) => x.id)).toEqual(['corrupt-exp', 'corrupt-paused']);

    expect(parsePullRequestDetails(JSON.stringify({ number: 12, state: 'closed', merged_at: '2026-12-20T00:00:00Z', closed_at: '2026-12-20T00:00:00Z' }), 12))
      .toEqual({ state: 'MERGED', mergedAt: '2026-12-20T00:00:00Z', closedAt: '2026-12-20T00:00:00Z' });
    expect(parsePullRequestDetails(JSON.stringify({ number: 12, state: 'closed', merged_at: null, closed_at: '2026-12-20T00:00:00Z' }), 12))
      .toEqual({ state: 'CLOSED', mergedAt: null, closedAt: '2026-12-20T00:00:00Z' });
    expect(parsePullRequestDetails(JSON.stringify({ number: 12, state: 'open', merged_at: null, closed_at: null }), 12))
      .toEqual({ state: 'OPEN', mergedAt: null, closedAt: null });
    expect(parsePullRequestDetails(JSON.stringify({ number: 99, state: 'closed' }), 12))
      .toEqual({ state: 'UNKNOWN', mergedAt: null, closedAt: null });
  });

  it('reads schedules table read-only from a real SQLite database and fails closed on missing DB/table', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'cindy-test.db');
    const DatabaseSync = loadNodeDatabaseSync();
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE schedules (
        id TEXT PRIMARY KEY,
        name TEXT,
        status TEXT,
        recurring INTEGER,
        last_fired_at INTEGER,
        updated_at INTEGER,
        pr_trigger TEXT
      );
      INSERT INTO schedules VALUES ('s-1', '一次性', 'expired', 0, ${NOW - 80 * HOUR_MS}, ${NOW - 80 * HOUR_MS}, NULL);
      INSERT INTO schedules VALUES ('s-2', 'PR #1', 'active', 1, ${NOW}, ${NOW}, '{"url":"https://github.com/org/repo/pull/1","change":"any"}');
    `);
    db.close();

    const okRes = readLocalSchedules({ dbPath });
    expect(okRes.ok).toBe(true);
    expect(okRes.schedules).toHaveLength(2);
    expect(okRes.schedules[0]).toMatchObject({ id: 's-1', status: 'expired', recurring: false, pr_trigger: null });
    expect(okRes.schedules[1]).toMatchObject({ id: 's-2', status: 'active', recurring: true });

    const missingRes = readLocalSchedules({ dbPath: join(dir, 'nope.db') });
    expect(missingRes.ok).toBe(false);
    expect(missingRes.schedules).toEqual([]);
  });
});

describe('hook integrations (session-archive-hook & fleet-sweeper archive-list)', () => {
  it('session-archive-hook wakes when schedulePrune has deletions or new paused reminders, otherwise preserves original exit code', () => {
    const stateDir = makeTempDir();
    const legacySkip = () => ({ status: 2, stdout: 'CINDY_PRECHECK_OK\n', stderr: '' });

    const woke = runSessionArchiveHook({
      legacyHook: 'legacy',
      list: () => [],
      run: legacySkip,
      stateDir,
      nowMs: NOW,
      schedulePrune: () => ({ shouldWake: true, totalToDelete: 3, batches: [{ count: 3 }], newPaused: [], deviceErrors: [] }),
    });
    expect(woke.status).toBe(0);
    expect(woke.stdout).toContain('SCHEDULE_PRUNE|delete=3|paused=0');

    const skipped = runSessionArchiveHook({
      legacyHook: 'legacy',
      list: () => [],
      run: legacySkip,
      stateDir,
      nowMs: NOW,
      schedulePrune: () => ({ shouldWake: false, totalToDelete: 0, batches: [], newPaused: [], deviceErrors: [] }),
    });
    expect(skipped.status).toBe(2);
    expect(skipped.stdout).not.toContain('SCHEDULE_PRUNE|');
  });

  it('fleet-sweeper runArchiveList wakes on daily schedulePrune without polluting archive-batches.json', async () => {
    const stateDir = makeTempDir();
    const config = {
      stateDir,
      deviceStepTimeoutMs: 30_000,
      archiveDeviceTimeoutMs: 10_000,
      workstations: [{ id: 'm4-pro', os: 'darwin', cindyDeviceId: 'dev-m4' }],
    };
    const emptyGate = async () => ({
      ok: true,
      status: 0,
      stdout: JSON.stringify({ version: 2, lines: [], pending: [] }),
      stderr: '',
    });

    const woke = await runArchiveList({
      config,
      nowMs: NOW,
      adapters: {
        selfId: 'm4-pro',
        runGate: emptyGate,
        runSchedulePrune: async () => ({
          ok: true,
          shouldWake: true,
          totalToDelete: 2,
          batches: [{ device: 'm4-pro', deviceId: 'local', count: 2, schedule_ids: ['a', 'b'] }],
          newPaused: [],
          deviceErrors: [],
          unknownPrCount: 0,
        }),
      },
    });
    expect(woke.exitCode).toBe(0);
    expect(woke.lines).toEqual([]);
    const archiveBatches = JSON.parse(readFileSync(join(stateDir, 'archive-batches.json'), 'utf8'));
    expect(archiveBatches.batches).toEqual([]);

    const skipped = await runArchiveList({
      config,
      nowMs: NOW + HOUR_MS,
      adapters: {
        selfId: 'm4-pro',
        runGate: emptyGate,
        runSchedulePrune: async () => ({
          ok: true,
          skipped: true,
          shouldWake: false,
          totalToDelete: 0,
          batches: [],
          newPaused: [],
          deviceErrors: [],
          unknownPrCount: 0,
        }),
      },
    });
    expect(skipped.exitCode).toBe(2);
  });
});
