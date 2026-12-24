import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { evaluateWakeDecision, renderPendingBriefingMd, runFleetSweeper } from '../scripts/fleet-sweeper.mjs';
import { parseBackupState, parseLocalSnapshots, planLocalSnapshots, runLocalSnapshotTrim } from '../scripts/lib/local-snapshots.mjs';

const pad = (n) => String(n).padStart(2, '0');
// 快照名按本机时区写、备份记录按 UTC 写：夹具从同一个时刻生成两种写法，任何时区跑都成立。
const idOf = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
};
const utc = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 24, 6, 0, 0);
const REF = NOW - 2 * HOUR;

const listText = (ids) => ['Snapshots for disk /System/Volumes/Data:', ...ids.map((id) => `com.apple.TimeMachine.${id}.local`)].join('\n');
const destination = ({ ref = REF, done = [REF - HOUR, REF + HOUR / 2] } = {}) => `<dict>
  <key>DestinationID</key><string>x</string>
  ${ref === null ? '' : `<key>ReferenceLocalSnapshotDate</key>\n<date>${utc(ref)}</date>`}
  <key>SnapshotDates</key>\n<array>${done.map((ms) => `<date>${utc(ms)}</date>`).join('\n')}</array></dict>`;

/** 假系统命令：只在内存里删，记录每一次调用。 */
function fakeMac({ times, xml = destination(), mounted = true, threads = 40, limit = 12288, undeletable = [], broken = [] }) {
  const ids = new Set(times.map(idOf));
  const deleted = [];
  const run = async (cmd, args) => {
    const name = cmd.split('/').pop();
    const key = name === 'tmutil' ? args[0] : name;
    if (broken.includes(key)) return { ok: false, stdout: '' };
    const out = {
      pgrep: () => '713\n',
      ps: () => ['HEADER', ...Array.from({ length: threads }, () => 'thread')].join('\n'),
      sysctl: () => `${limit}\n`,
      defaults: () => xml,
      destinationinfo: () => `Name : Backup\nKind : Local\n${mounted ? 'Mount Point   : /Volumes/Backup\n' : ''}`,
      listlocalsnapshots: () => listText([...ids]),
      deletelocalsnapshots: () => {
        deleted.push(args[1]);
        if (!undeletable.includes(args[1])) ids.delete(args[1]);
        return '';
      },
    }[key];
    if (!out) throw new Error(`没有准备的命令：${cmd} ${args.join(' ')}`);
    return { ok: true, stdout: out() };
  };
  return { run, ids, deleted };
}

const trim = (mac, extra = {}) => runLocalSnapshotTrim({
  deviceId: 'm4-pro', config: { backupStaleHours: 4 }, write: true, run: mac.run, nowMs: NOW, freeBytes: () => 0, ...extra,
});

describe('本机 Time Machine 快照瘦身', () => {
  it('只留基准和比它更新的，更早的全部删掉', async () => {
    const older = Array.from({ length: 23 }, (_, i) => REF - (23 - i) * HOUR);
    const mac = fakeMac({ times: [...older, REF, REF + HOUR] });
    const result = await trim(mac);
    expect(mac.deleted).toEqual(older.map(idOf));
    expect([...mac.ids]).toEqual([idOf(REF), idOf(REF + HOUR)]);
    expect(result).toMatchObject({ ok: true, total: 25, planned: 23, deleted: 23, failed: 0, skipped: null, alerts: [] });
  });

  it('预览只出计划，不发删除命令', async () => {
    const mac = fakeMac({ times: [REF - HOUR, REF] });
    expect(await trim(mac, { write: false })).toMatchObject({ planned: 1, deleted: 0 });
    expect(mac.deleted).toEqual([]);
  });

  it.each([
    ['备份盘没挂载', { mounted: false }, '备份盘没有挂载'],
    ['备份盘没有基准', { xml: destination({ ref: null }) }, '读不到备份基准'],
    ['两块备份盘里有一块没有基准', { xml: destination() + destination({ ref: null }) }, '读不到备份基准'],
    ['从没完成过备份', { xml: destination({ done: [] }) }, '基准之后没有完成的备份'],
    ['基准之后没有完成的备份', { xml: destination({ done: [REF - HOUR] }) }, '基准之后没有完成的备份'],
  ])('%s：一份都不删', async (_name, opts, skipped) => {
    const mac = fakeMac({ times: [REF - 2 * HOUR, REF - HOUR, REF], ...opts });
    expect(await trim(mac)).toMatchObject({ skipped, planned: 0, deleted: 0 });
    expect(mac.deleted).toEqual([]);
  });

  it('两块备份盘进度不同：以更早的基准为界', async () => {
    const mac = fakeMac({ times: [REF - 3 * HOUR, REF - 2 * HOUR, REF - HOUR, REF], xml: destination() + destination({ ref: REF - 2 * HOUR }) });
    await trim(mac);
    expect(mac.deleted).toEqual([idOf(REF - 3 * HOUR)]);
  });

  it('基准那份快照已不在本机：仍留最新一份', () => {
    const snapshots = parseLocalSnapshots(listText([idOf(REF - 2 * HOUR), idOf(REF - HOUR)]));
    const plan = planLocalSnapshots({ snapshots, state: parseBackupState(destination()), destinationMounted: true });
    expect(plan.keep.map((s) => s.id)).toEqual([idOf(REF - HOUR)]);
  });

  it('读系统命令失败：不删，并告警', async () => {
    for (const broken of [['defaults'], ['listlocalsnapshots'], ['destinationinfo']]) {
      const mac = fakeMac({ times: [REF - HOUR, REF], broken });
      const result = await trim(mac);
      expect(mac.deleted).toEqual([]);
      expect(result.ok).toBe(false);
      expect(result.alerts).toHaveLength(1);
    }
  });

  it('删除结果以重新列出的为准；到时限就停，剩下的下一轮再删', async () => {
    const stuck = idOf(REF - 2 * HOUR);
    const mac = fakeMac({ times: [REF - 2 * HOUR, REF - HOUR, REF], undeletable: [stuck] });
    const result = await trim(mac);
    expect(result).toMatchObject({ deleted: 1, failed: 1 });
    expect(result.alerts).toEqual(['m4-pro Time Machine 本机快照清理有 1 项失败']);

    const slow = fakeMac({ times: [REF - 3 * HOUR, REF - 2 * HOUR, REF - HOUR, REF] });
    let tick = 0;
    expect(await trim(slow, { clock: () => (tick++) * 50_000 })).toMatchObject({ planned: 3, deleted: 1, failed: 0 });
  });

  it('太久没完成备份、storagekitd 线程快用满时告警，且同一问题下一轮文字不变', async () => {
    const mac = fakeMac({ times: [REF], threads: 12288 });
    const first = await trim(mac, { nowMs: NOW + 5 * HOUR });
    const second = await trim(mac, { nowMs: NOW + 6 * HOUR });
    expect(first.alerts).toHaveLength(2);
    expect(first.alerts[0]).toContain('sudo killall -9 storagekitd');
    expect(first.alerts[1]).toContain('太久没有完成备份');
    expect(second.alerts).toEqual(first.alerts);

    const report = (alerts) => ({ alerts, errors: [], totals: {} });
    const at = new Date(NOW + 5 * HOUR);
    const wake = evaluateWakeDecision(report(first.alerts), {}, at, {});
    expect(wake.needsModelWake).toBe(true);
    expect(evaluateWakeDecision(report(second.alerts), { recentAlerts: wake.recentAlerts }, new Date(at.getTime() + HOUR), {}).needsModelWake).toBe(false);
  });
});

describe('扫地僧接入', () => {
  const temps = [];
  afterEach(() => { while (temps.length) rmSync(temps.pop(), { recursive: true, force: true }); });

  const sweep = async ({ mode = 'tick', selfId = 'm4-pro', enabled = true, alerts = [] } = {}) => {
    const stateDir = mkdtempSync(join(tmpdir(), 'lethe-snapshots-'));
    temps.push(stateDir);
    const order = [];
    const calls = [];
    const report = await runFleetSweeper({
      mode,
      skipCloud: true,
      nowMs: NOW,
      configOverride: {
        stateDir,
        policy: { protectedBranches: ['main'] },
        thresholds: { defaultMinFreeGb: 1, maxRecoveryGb: 25 },
        workstations: [
          { id: 'm4-pro', os: 'darwin', aiAgentDir: '/a', ...(enabled ? { localSnapshots: { enabled: true } } : {}) },
          { id: 'm1-max', os: 'darwin', aiAgentDir: '/a' },
        ],
      },
      adapters: {
        selfId,
        trimLocalSnapshots: async (opts) => {
          order.push('trim');
          calls.push(opts);
          return { ok: true, deleted: 3, alerts };
        },
        collectDevice: async (dev) => {
          order.push(dev.id);
          return { online: true, inventory: { freeBytes: 100 * 1024 ** 3, recoveryBytes: 0, repoCount: 0, sessionHealth: { ok: true }, candidates: [], errors: [] } };
        },
        resolvePr: () => ({ ok: true, open: false, state: null }),
        prStateOf: () => 'UNKNOWN',
        executeDevice: async () => ({ ok: true, reclaimed: 0, failed: 0, results: [] }),
        runCloud: () => ({ ok: true, freeBytes: null, removed: [] }),
      },
    });
    return { report, order, calls };
  };

  it('先清快照再采集剩余空间；tick 才真删，preview 只看', async () => {
    const tick = await sweep();
    expect(tick.order[0]).toBe('trim');
    expect(tick.calls[0]).toMatchObject({ deviceId: 'm4-pro', write: true });
    expect(tick.report.localSnapshots).toMatchObject({ deleted: 3 });
    expect((await sweep({ mode: 'preview' })).calls[0].write).toBe(false);
  });

  it('没开启的机器、以及不是在开启的那台机器上运行时，都不清', async () => {
    expect((await sweep({ enabled: false })).calls).toEqual([]);
    expect((await sweep({ selfId: 'm1-max' })).calls).toEqual([]);
  });

  it('备份告警进报告，简报里的所需动作写检查备份而不是磁盘余量', async () => {
    const { report } = await sweep({ alerts: ['m4-pro Time Machine 太久没有完成备份（上次 12-24 10:40）'] });
    expect(report.status).toBe('ATTENTION');
    expect(report.needsModelWake).toBe(true);
    const md = renderPendingBriefingMd({}, report);
    expect(md).toContain('所需动作：检查 Time Machine 备份与本机快照');
    expect(md).not.toContain('关注磁盘余量');
  });
});
