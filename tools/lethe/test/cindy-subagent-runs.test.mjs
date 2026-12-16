import { afterAll, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applySubagentMaintenance, KEEP_RECENT, planSubagentMaintenance, problemSignature, renderSubagentMaintenance, subagentNeedsRun } from '../scripts/cindy-subagent-runs.mjs';
import { worktreeDue } from '../scripts/merged-cleanup.mjs';

const HOUR = 3_600_000, DAY = 24 * HOUR;
// Folder ages come from birthtime, which a test cannot backdate, so time moves forward instead.
const NOW = Date.now() + 3 * DAY;
const roots = [];
afterAll(() => roots.forEach(p => rmSync(p, { recursive: true, force: true })));

function userData() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cindy-subagent-'))); roots.push(dir);
  mkdirSync(join(dir, 'pi-agent-home', 'runtime', 'pi-subagent-runs'), { recursive: true });
  return dir;
}
function addRun(base, session, run, status) {
  const dir = join(base, 'pi-agent-home', 'runtime', 'pi-subagent-runs', session, run);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'status.json'), typeof status === 'string' ? status : JSON.stringify({ runId: run, ...status }));
  return dir;
}
const reasons = plan => Object.fromEntries(plan.moves.map(m => [m.run, m.reason]));

describe('Cindy Subagent record maintenance', () => {
  it('daily pass archives finished runs older than a day and their emptied session folder', () => {
    const base = userData();
    addRun(base, 'old-session', 'old-run', { state: 'completed', updatedAt: NOW - 2 * DAY });
    addRun(base, 'mixed', 'recent-run', { state: 'failed', updatedAt: NOW - HOUR });
    mkdirSync(join(base, 'pi-agent-home', 'runtime', 'pi-subagent-runs', 'empty-session'));
    const plan = planSubagentMaintenance({ userData: base, now: NOW, daily: true });
    expect(reasons(plan)).toEqual({ 'old-run': 'old' });
    expect(plan.emptyRoots.sort()).toEqual(['empty-session', 'old-session']);
    const done = applySubagentMaintenance(plan);
    expect(done).toMatchObject({ old: 1, roots: 2, failed: [] });
    expect(existsSync(join(plan.archiveRoot, 'old-session', 'old-run', 'status.json'))).toBe(true);
    expect(readdirSync(plan.source)).toEqual(['mixed']);
    expect(renderSubagentMaintenance(plan, done)[0]).toContain('已把 1 条 Cindy 子代理记录移到归档（结束超过 1 天 1 条）');
  });

  it('hourly pass leaves day-old runs alone but trims a crowded folder to the newest ones', () => {
    const base = userData();
    for (let i = 0; i < KEEP_RECENT + 5; i++) addRun(base, 'busy', `run-${String(i).padStart(2, '0')}`, { state: 'completed', updatedAt: NOW - (i + 1) * 60_000 });
    addRun(base, 'other', 'yesterday', { state: 'completed', updatedAt: NOW - 2 * DAY });
    const plan = planSubagentMaintenance({ userData: base, now: NOW, daily: false });
    expect(plan.moves.map(m => m.run).sort()).toEqual(['run-20', 'run-21', 'run-22', 'run-23', 'run-24', 'yesterday']);
    expect(new Set(plan.moves.map(m => m.reason))).toEqual(new Set(['crowded']));
    expect(plan.emptyRoots).toEqual([]);
    expect(plan.remaining).toBe(KEEP_RECENT);
  });

  it('archives a stuck launch whose process is gone, but only reports one whose process still lives', () => {
    const base = userData();
    addRun(base, 's', 'dead-launch', { state: 'queued', runnerInstanceId: 'launch-pending-x', updatedAt: NOW - 2 * HOUR });
    addRun(base, 's', 'live-but-silent', { state: 'running', runnerPid: process.pid, updatedAt: NOW - 2 * HOUR });
    addRun(base, 's', 'fresh', { state: 'running', runnerPid: 999_999, updatedAt: NOW - 60_000 });
    const plan = planSubagentMaintenance({ userData: base, now: NOW, daily: false });
    expect(reasons(plan)).toEqual({ 'dead-launch': 'stuck' });
    expect(plan.problems.join('\n')).toContain('有 1 条子代理记录超过 1 小时没更新、进程却还在');
    expect(applySubagentMaintenance(plan).stuck).toBe(1);
  });

  it('leaves a run that changed after planning where Cindy can see it', () => {
    const base = userData();
    const dir = addRun(base, 's', 'r', { state: 'queued', updatedAt: NOW - 2 * HOUR });
    const plan = planSubagentMaintenance({ userData: base, now: NOW, daily: false });
    writeFileSync(join(dir, 'status.json'), JSON.stringify({ state: 'running', updatedAt: NOW }));
    const done = applySubagentMaintenance(plan);
    expect(done.stuck).toBe(0);
    expect(done.failed[0]).toContain('记录刚有变化');
    expect(existsSync(dir)).toBe(true);
  });

  it('reports a changed layout instead of silently doing nothing', () => {
    const missing = realpathSync(mkdtempSync(join(tmpdir(), 'cindy-subagent-'))); roots.push(missing);
    expect(planSubagentMaintenance({ userData: missing, now: NOW }).problems[0]).toContain('找不到 Cindy 的子代理目录');

    const unreadable = userData();
    addRun(unreadable, 's', 'r', '{"state":"paused-v2"}');
    const plan = planSubagentMaintenance({ userData: unreadable, now: NOW });
    expect(plan.moves).toEqual([]);
    expect(plan.problems.join('\n')).toContain('有 1 条子代理记录读不懂');

    const moved = userData();
    const elsewhere = join(moved, 'owners', 'abc', 'pi-agent-home', 'runtime', 'pi-subagent-runs', 's', 'r');
    mkdirSync(elsewhere, { recursive: true });
    writeFileSync(join(elsewhere, 'status.json'), JSON.stringify({ state: 'completed', updatedAt: NOW - HOUR }));
    expect(planSubagentMaintenance({ userData: moved, now: NOW }).problems.join('\n')).toContain('新位置 owners/abc 也写了子代理记录');
    expect(planSubagentMaintenance({ userData: `${moved}/`, now: NOW }).problems.join('\n')).toContain('新位置 owners/abc 也写了子代理记录');
  });

  it('wakes the schedule for work or a new problem, not for a problem already reported', () => {
    const base = userData();
    expect(subagentNeedsRun(planSubagentMaintenance({ userData: base, now: NOW }), null)).toBe(false);
    addRun(base, 's', 'r', '{}');
    const plan = planSubagentMaintenance({ userData: base, now: NOW });
    expect(subagentNeedsRun(plan, null)).toBe(true);
    expect(subagentNeedsRun(plan, problemSignature(plan))).toBe(false);
  });

  it('settles worktrees once a day, from 06:00', () => {
    expect(worktreeDue({}, new Date(2026, 9, 15, 5, 0))).toBe(false);
    expect(worktreeDue({}, new Date(2026, 9, 15, 6, 0))).toBe(true);
    expect(worktreeDue({ worktreeDay: '2026-10-15' }, new Date(2026, 9, 15, 9, 0))).toBe(false);
    expect(worktreeDue({ worktreeDay: '2026-10-14' }, new Date(2026, 9, 15, 9, 0))).toBe(true);
  });
});
