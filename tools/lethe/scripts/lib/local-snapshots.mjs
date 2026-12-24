// 本机 Time Machine 快照瘦身（只在中枢 Mac 上跑，配置 workstations[].localSnapshots 开启）：
//   - 只留「基准快照」（最近一次成功备份所用的那份）和比它更新的；更早的已经在备份盘上有对应备份，直接删。
//   - 基准不能删：Time Machine 靠它算增量，删了下一次要重新全盘比对。
//   - 备份盘没挂载、读不到基准、任一备份盘没有基准时，本轮一份都不删。
//   - 顺带盯备份链路：太久没有完成备份、storagekitd 线程快用满（用满后备份会一直停在准备阶段）时告警。
// 告警文字里不放每轮都会变的数字：evaluateWakeDecision 按文字去重，数字一变就会重复唤醒。
import { statfsSync } from 'node:fs';

const VOLUME = '/System/Volumes/Data';
const TMUTIL = '/usr/bin/tmutil';
const NAME_RE = /com\.apple\.TimeMachine\.(\d{4})-(\d{2})-(\d{2})-(\d{2})(\d{2})(\d{2})\.local/g;
const THREAD_ALERT_RATIO = 0.8;

const pad = (n) => String(n).padStart(2, '0');

/** `tmutil listlocalsnapshots` 输出 → 按时间升序的 [{ id, ms }]。快照名用本机时区。 */
export function parseLocalSnapshots(text) {
  return [...String(text ?? '').matchAll(NAME_RE)]
    .map(([, y, mo, d, h, mi, s]) => ({
      id: `${y}-${mo}-${d}-${h}${mi}${s}`,
      ms: new Date(+y, +mo - 1, +d, +h, +mi, +s).getTime(),
    }))
    .sort((a, b) => a.ms - b.ms);
}

/** `defaults export com.apple.TimeMachine -` 的 XML → 每个备份盘的基准快照时间与最近一次完成备份的时间。 */
export function parseBackupState(xml) {
  const text = String(xml ?? '');
  const toMs = (value) => Date.parse(value);
  const referenceMs = [...text.matchAll(/<key>ReferenceLocalSnapshotDate<\/key>\s*<date>([^<]+)<\/date>/g)]
    .map((m) => toMs(m[1]))
    .filter(Number.isFinite);
  const completedMs = [...text.matchAll(/<key>SnapshotDates<\/key>\s*<array>([\s\S]*?)<\/array>/g)]
    .flatMap((m) => [...m[1].matchAll(/<date>([^<]+)<\/date>/g)].map((d) => toMs(d[1])))
    .filter(Number.isFinite);
  return {
    destinations: [...text.matchAll(/<key>DestinationID<\/key>/g)].length,
    referenceMs,
    lastBackupMs: completedMs.length ? Math.max(...completedMs) : null,
  };
}

/** 纯判定：哪些留、哪些删；不满足安全条件时返回 skipped 原因且不删。 */
export function planLocalSnapshots({ snapshots, state, destinationMounted }) {
  const keepAll = (skipped) => ({ keep: snapshots, remove: [], skipped });
  if (!snapshots.length) return keepAll(null);
  if (!destinationMounted) return keepAll('备份盘没有挂载');
  if (!state.referenceMs.length || state.referenceMs.length !== state.destinations) return keepAll('读不到备份基准');
  const boundary = Math.min(...state.referenceMs);
  if (state.lastBackupMs === null || state.lastBackupMs < boundary) return keepAll('基准之后没有完成的备份');
  const newest = snapshots.at(-1);
  // 快照名只精确到秒，基准时间也按秒比较。
  const keep = snapshots.filter((s) => s.ms >= Math.floor(boundary / 1000) * 1000 || s === newest);
  return { keep, remove: snapshots.filter((s) => !keep.includes(s)), skipped: null };
}

const readFreeBytes = () => {
  const fs = statfsSync(VOLUME);
  return fs.bavail * fs.bsize;
};

/**
 * @param {{ deviceId: string, config: { backupStaleHours?: number, maxRunMs?: number }, write: boolean,
 *   run: (cmd: string, args: string[], opts: { timeout: number }) => Promise<{ ok: boolean, stdout: string }>,
 *   nowMs?: number, freeBytes?: () => number, clock?: () => number }} opts
 */
export async function runLocalSnapshotTrim({ deviceId, config, write, run, nowMs = Date.now(), freeBytes = readFreeBytes, clock = Date.now }) {
  const read = async (cmd, args) => {
    const r = await run(cmd, args, { timeout: 20_000 });
    if (!r.ok) throw new Error(`${cmd.split('/').pop()} ${args[0]} 没有正常返回`);
    return r.stdout;
  };
  const alerts = [];
  const result = { ok: true, total: 0, kept: [], planned: 0, deleted: 0, failed: 0, skipped: null, lastBackupAt: null, storagekitThreads: null, freedBytes: 0, alerts };

  // storagekitd 先查：它用满线程后 tmutil 的部分命令也可能不返回，这条告警不能被后面的失败吞掉。
  try {
    const pid = (await read('/usr/bin/pgrep', ['-x', 'storagekitd'])).trim().split(/\s+/)[0];
    const threads = (await read('/bin/ps', ['-M', '-p', pid])).trim().split('\n').length - 1;
    const limit = Number((await read('/usr/sbin/sysctl', ['-n', 'kern.num_taskthreads'])).trim());
    result.storagekitThreads = { threads, limit };
    if (limit > 0 && threads >= limit * THREAD_ALERT_RATIO) {
      alerts.push(`${deviceId} 系统磁盘服务 storagekitd 线程快用满，用满后 Time Machine 会卡住，需执行 sudo killall -9 storagekitd`);
    }
  } catch { /* 服务按需启动，没在跑时查不到属正常 */ }

  try {
    const state = parseBackupState(await read('/usr/bin/defaults', ['export', '/Library/Preferences/com.apple.TimeMachine', '-']));
    if (state.lastBackupMs !== null) {
      result.lastBackupAt = new Date(state.lastBackupMs).toISOString();
      if (nowMs - state.lastBackupMs > (config.backupStaleHours ?? 4) * 3_600_000) {
        const at = new Date(state.lastBackupMs);
        alerts.push(`${deviceId} Time Machine 太久没有完成备份（上次 ${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}）`);
      }
    }
    const list = async () => parseLocalSnapshots(await read(TMUTIL, ['listlocalsnapshots', VOLUME]));
    const snapshots = await list();
    const destinationMounted = /^Mount Point\s*:\s*\S/m.test(await read(TMUTIL, ['destinationinfo']));
    const plan = planLocalSnapshots({ snapshots, state, destinationMounted });
    Object.assign(result, { total: snapshots.length, kept: plan.keep.map((s) => s.id), planned: plan.remove.length, skipped: plan.skipped });
    if (!write || !plan.remove.length) return result;

    const before = freeBytes();
    const deadline = clock() + (config.maxRunMs ?? 90_000);
    const attempted = [];
    for (const snapshot of plan.remove) {
      if (clock() >= deadline) break; // 没删完的下一轮接着删
      attempted.push(snapshot.id);
      await run(TMUTIL, ['deletelocalsnapshots', snapshot.id], { timeout: 30_000 });
    }
    // 以重新列出的结果为准，不信删除命令的退出码。
    const left = new Set((await list()).map((s) => s.id));
    result.failed = attempted.filter((id) => left.has(id)).length;
    result.deleted = attempted.length - result.failed;
    result.freedBytes = Math.max(0, freeBytes() - before);
    if (result.failed) alerts.push(`${deviceId} Time Machine 本机快照清理有 ${result.failed} 项失败`);
  } catch (error) {
    result.ok = false;
    result.error = error.message;
    alerts.push(`${deviceId} Time Machine 本机快照清理出错：${error.message}`);
  }
  return result;
}
