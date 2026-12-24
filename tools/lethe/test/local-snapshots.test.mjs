import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { evaluateWakeDecision, renderPendingBriefingMd, runFleetSweeper } from '../scripts/fleet-sweeper.mjs';
import { runLocalSnapshotTrim, toSnapshotId as idOf } from '../scripts/lib/local-snapshots.mjs';

// 快照名按本机时区写、备份记录按 UTC 写：夹具从同一个时刻生成两种写法，任何时区跑都成立。
const utc = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 24, 6, 0, 0);
const REF = NOW - 2 * HOUR;

const listText = (ids) => ['Snapshots for disk /System/Volumes/Data:', ...ids.map((id) => `com.apple.TimeMachine.${id}.local`)].join('\n');
const destination = ({ id = 'A', ref = REF, done = [REF - HOUR, REF + HOUR / 2] } = {}) => `<dict>
  <key>DestinationID</key>
  <string>${id}</string>
  ${ref === null ? '' : `<key>ReferenceLocalSnapshotDate</key>\n<date>${utc(ref)}</date>`}
  <key>SnapshotDates</key>\n<array>${done.map((ms) => `<date>${utc(ms)}</date>`).join('\n')}</array></dict>`;
const plist = (...dicts) => `<plist version="1.0">\n<dict><key>Destinations</key><array>${dicts.join('\n')}</array>
<key>LastDestinationID</key>\n<string>A</string></dict>\n</plist>\n`;

/** 假系统命令：只在内存里删，记录每一次调用。 */
function fakeMac({ times, xml = plist(destination()), disks = ['A'], offline = [], mountPoint = '/Volumes/Backup', threads = 40, limit = 12288, undeletable = [], broken = [], relist, tail = '' }) {
  const ids = new Set(times.map(idOf));
  const deleted = [];
  let lists = 0;
  const run = async (cmd, args) => {
    const name = cmd.split('/').pop();
    const key = name === 'tmutil' ? args[0] : name;
    if (broken.includes(key)) return { ok: false, stdout: '' };
    const out = {
      pgrep: () => '713\n',
      ps: () => ['HEADER', ...Array.from({ length: threads }, () => 'thread')].join('\n'),
      sysctl: () => `${limit}\n`,
      defaults: () => xml,
      destinationinfo: () => disks.map((id) => `${'='.repeat(52)}\nName          : Backup\nKind          : Local\n${offline.includes(id) ? '' : `Mount Point   : ${mountPoint}\n`}ID            : ${id}\n`).join(''),
      listlocalsnapshots: () => (relist !== undefined && lists++ > 0 ? relist : listText([...ids]) + tail),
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
  deviceId: 'm4-pro', config: { backupStaleHours: 4 }, write: true, run: mac.run, nowMs: NOW, clock: () => NOW, freeBytes: () => 0, ...extra,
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
    ['备份盘没挂载', { offline: ['A'] }, '备份盘没有挂载'],
    ['挂载位置是空的', { mountPoint: '' }, '备份盘没有挂载'],
    ['两块备份盘只挂了一块', { disks: ['A', 'B'], offline: ['B'], xml: plist(destination(), destination({ id: 'B' })) }, '备份盘没有挂载'],
    ['备份盘没有基准', { xml: plist(destination({ ref: null })) }, '读不到备份基准'],
    ['两块备份盘里有一块没有基准', { disks: ['A', 'B'], xml: plist(destination(), destination({ id: 'B', ref: null })) }, '读不到备份基准'],
    ['记录里少了一块备份盘', { disks: ['A', 'B'] }, '备份盘清单对不上'],
    ['从没完成过备份', { xml: plist(destination({ done: [] })) }, '基准之后没有完成的备份'],
    ['两块盘里有一块在基准之后没有完成的备份', { disks: ['A', 'B'], xml: plist(destination(), destination({ id: 'B', done: [REF - HOUR] })) }, '基准之后没有完成的备份'],
    ['基准快照不在本机列表里', { xml: plist(destination({ ref: REF - 90 * 60_000 })) }, '基准快照不在本机列表里'],
  ])('%s：一份都不删', async (_name, opts, skipped) => {
    const mac = fakeMac({ times: [REF - 2 * HOUR, REF - HOUR, REF], ...opts });
    expect(await trim(mac)).toMatchObject({ skipped, planned: 0, deleted: 0 });
    expect(mac.deleted).toEqual([]);
  });

  it('两块备份盘进度不同：以更早的基准为界', async () => {
    const mac = fakeMac({ times: [REF - 3 * HOUR, REF - 2 * HOUR, REF - HOUR, REF], disks: ['B', 'A'], xml: plist(destination(), destination({ id: 'B', ref: REF - 2 * HOUR })) });
    await trim(mac);
    expect(mac.deleted).toEqual([idOf(REF - 3 * HOUR)]);
  });

  it('夏令时回拨那天同一个快照名可能对应两个时刻：不删', () => {
    // 洛杉矶 2026-11-01 09:00 UTC 从夏令时拨回：基准是第二个 01:30，另有第二个 01:45 和 02:00 还没备份出去。
    const script = `
      import { planLocalSnapshots, parseLocalSnapshots, toSnapshotId } from ${JSON.stringify(new URL('../scripts/lib/local-snapshots.mjs', import.meta.url).href)};
      const at = (h, m) => Date.UTC(2026, 10, 1, h, m);
      const plan = (times, ref, nowMs) => planLocalSnapshots({
        snapshots: parseLocalSnapshots(times.map((ms) => 'com.apple.TimeMachine.' + toSnapshotId(ms) + '.local').join('\\n')),
        destinations: [{ id: 'A', referenceMs: ref, lastBackupMs: ref + 1 }], disks: [{ id: 'A', mounted: true }], nowMs,
      });
      const during = plan([at(7, 30), at(9, 30), at(9, 45), at(10, 0)], at(9, 30), at(10, 5));
      const later = plan([at(34, 0), at(35, 0)], at(35, 0), at(36, 0));
      console.log(JSON.stringify([during.remove.length, during.skipped, later.remove.length, later.skipped]));`;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', env: { ...process.env, TZ: 'America/Los_Angeles' } });
    expect(r.stderr).toBe('');
    expect(JSON.parse(r.stdout)).toEqual([0, '本机时钟刚切换过夏令时', 1, null]);
  });

  it('巡检途中刚好拨钟：按读完列表后的时刻判断，不删', async () => {
    const mac = fakeMac({ times: [REF - HOUR, REF] });
    const original = Date.prototype.getTimezoneOffset;
    // 只有「现在」落在拨钟之后；巡检开始时刻 NOW 仍在拨钟之前。
    Date.prototype.getTimezoneOffset = function offset() { return this.getTime() > NOW ? 480 : 420; };
    try {
      expect(await trim(mac, { clock: () => NOW + 7_000 })).toMatchObject({ skipped: '本机时钟刚切换过夏令时', deleted: 0 });
    } finally { Date.prototype.getTimezoneOffset = original; }
    expect(mac.deleted).toEqual([]);
  });

  it('快照列表末行残缺：不删，并告警；系统更新快照不算残缺', async () => {
    const torn = fakeMac({ times: [REF - HOUR, REF], tail: '\ncom.apple.TimeMachine.2026-12-24-13' });
    expect((await trim(torn)).alerts).toEqual(['m4-pro Time Machine 本机快照清理出错：快照列表不完整']);
    expect(torn.deleted).toEqual([]);
    const update = fakeMac({ times: [REF - HOUR, REF], tail: '\ncom.apple.os.update-ABC123' });
    expect(await trim(update)).toMatchObject({ deleted: 1, alerts: [] });
  });

  it('备份记录只返回了前半截：不删，并告警', async () => {
    const full = plist(destination(), destination({ id: 'B', ref: REF - 2 * HOUR }));
    const mac = fakeMac({ times: [REF - 3 * HOUR, REF - 2 * HOUR, REF], disks: ['A', 'B'], xml: full.slice(0, full.lastIndexOf('<dict>')) });
    const result = await trim(mac);
    expect(mac.deleted).toEqual([]);
    expect(result.alerts).toEqual(['m4-pro Time Machine 本机快照清理出错：备份记录不完整']);
  });

  it('清理后列表读回来是空的：不算删成功，并告警', async () => {
    const mac = fakeMac({ times: [REF - HOUR, REF], relist: '' });
    expect(await trim(mac)).toMatchObject({ ok: false, deleted: 0, alerts: ['m4-pro Time Machine 本机快照清理出错：清理后核对不到应保留的快照'] });
  });

  it('删除命令报错：计入失败', async () => {
    const mac = fakeMac({ times: [REF - HOUR, REF], broken: ['deletelocalsnapshots'] });
    expect(await trim(mac)).toMatchObject({ deleted: 0, failed: 1 });
    // 复查列表碰巧漏了它，也不能因此算删成功。
    const missing = fakeMac({ times: [REF - HOUR, REF], broken: ['deletelocalsnapshots'], relist: listText([idOf(REF)]) });
    expect(await trim(missing)).toMatchObject({ deleted: 0, failed: 1 });
  });

  it('只影响告警的线程查询失败：不挡清理', async () => {
    const mac = fakeMac({ times: [REF - HOUR, REF], broken: ['pgrep', 'sysctl'] });
    expect(await trim(mac)).toMatchObject({ ok: true, deleted: 1, storagekitThreads: null, alerts: [] });
  });

  it('读备份状态或快照列表的命令失败：不删，并告警', async () => {
    for (const broken of [['defaults'], ['listlocalsnapshots'], ['destinationinfo']]) {
      const mac = fakeMac({ times: [REF - HOUR, REF], broken });
      const result = await trim(mac);
      expect(mac.deleted).toEqual([]);
      expect(result.ok).toBe(false);
      expect(result.alerts).toHaveLength(1);
    }
  });

  it('命令报成功但快照还在也算失败；到时限就停，剩下的下一轮再删', async () => {
    const stuck = idOf(REF - 2 * HOUR);
    const mac = fakeMac({ times: [REF - 2 * HOUR, REF - HOUR, REF], undeletable: [stuck] });
    const result = await trim(mac);
    expect(result).toMatchObject({ deleted: 1, failed: 1 });
    expect(result.alerts).toEqual(['m4-pro Time Machine 本机快照清理有 1 项失败']);

    const slow = fakeMac({ times: [REF - 3 * HOUR, REF - 2 * HOUR, REF - HOUR, REF] });
    let tick = 0;
    expect(await trim(slow, { clock: () => NOW + (tick++) * 45_000 })).toMatchObject({ planned: 3, deleted: 1, failed: 0 });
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
