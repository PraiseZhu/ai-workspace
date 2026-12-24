// 本机 Time Machine 快照瘦身（只在中枢 Mac 上跑，配置 workstations[].localSnapshots 开启）：
//   - 只留「基准快照」（最近一次成功备份所用的那份）和比它更新的；更早的已经在备份盘上有对应备份，直接删。
//   - 基准不能删：Time Machine 靠它算增量，删了下一次要重新全盘比对。
//   - 备份盘没挂载、备份记录或快照列表读取失败或对不上、任一备份盘没有基准时，本轮一份都不删。
//   - 顺带盯备份链路：太久没有完成备份、storagekitd 线程快用满（用满后备份会一直停在准备阶段）时告警。
// 告警文字里不放每轮都会变的数字：evaluateWakeDecision 按文字去重，数字一变就会重复唤醒。
import { statfsSync } from 'node:fs';

const VOLUME = '/System/Volumes/Data';
const TMUTIL = '/usr/bin/tmutil';
const NAME_RE = /^com\.apple\.TimeMachine\.(\d{4})-(\d{2})-(\d{2})-(\d{2})(\d{2})(\d{2})\.local$/;
// 列表里除了快照，只认标题行和系统更新留下的快照；其他行一律当成输出残缺。
const OTHER_LINE_RE = /^(Snapshots for .*|com\.apple\.os\.update-\S+)$/;
const THREAD_ALERT_RATIO = 0.8;
const HOUR_MS = 3_600_000;

const pad = (n) => String(n).padStart(2, '0');

/** 时刻 → 快照名里的本机时间写法。 */
export function toSnapshotId(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

/** 去掉空行和首尾空白。 */
const toLines = (text) => String(text ?? '').split('\n').map((line) => line.trim()).filter(Boolean);

/** `tmutil listlocalsnapshots` 输出 → 按时间升序的 [{ id, ms }]，有认不出的行就抛错。快照名用本机时区。 */
export function parseLocalSnapshots(text) {
  const lines = toLines(text);
  if (lines.some((line) => !NAME_RE.test(line) && !OTHER_LINE_RE.test(line))) throw new Error('快照列表不完整');
  return lines
    .map((line) => NAME_RE.exec(line))
    .filter(Boolean)
    .map(([, y, mo, d, h, mi, s]) => ({
      id: `${y}-${mo}-${d}-${h}${mi}${s}`,
      ms: new Date(+y, +mo - 1, +d, +h, +mi, +s).getTime(),
    }))
    .sort((a, b) => a.ms - b.ms);
}

/**
 * `defaults export com.apple.TimeMachine -` 的 XML → 每块备份盘的 { id, referenceMs, lastBackupMs }。
 * 输出不完整就抛错。键按字母排序，基准和完成记录都排在 DestinationID 之后，所以按它切段就能逐盘对应。
 */
export function parseBackupDestinations(xml) {
  const text = String(xml ?? '').trim();
  if (!text.endsWith('</plist>')) throw new Error('备份记录不完整');
  const dateMs = (value) => (value === undefined ? null : Date.parse(value));
  return text.split('<key>DestinationID</key>').slice(1).map((part) => {
    const completed = /<key>SnapshotDates<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(part)?.[1] ?? '';
    const times = [...completed.matchAll(/<date>([^<]+)<\/date>/g)].map((m) => dateMs(m[1]));
    return {
      id: /^\s*<string>([^<]+)<\/string>/.exec(part)?.[1] ?? null,
      referenceMs: dateMs(/<key>ReferenceLocalSnapshotDate<\/key>\s*<date>([^<]+)<\/date>/.exec(part)?.[1]),
      lastBackupMs: times.length ? Math.max(...times) : null,
    };
  });
}

/** `tmutil destinationinfo` → 每块备份盘的 { id, mounted }；各盘之间用一行 = 或 > 开头的分隔线隔开。 */
export function parseDestinationInfo(text) {
  const field = (block, name) => new RegExp(`^${name}[ \\t]*:[ \\t]*(\\S.*)$`, 'm').exec(block)?.[1] ?? null;
  return String(text ?? '').split(/^[>=]+[ \t=]*$/m).filter((block) => block.trim())
    .map((block) => ({ id: field(block, 'ID'), mounted: field(block, 'Mount Point') !== null }));
}

/** 纯判定：哪些留、哪些删；任何一项对不上都返回 skipped 原因，一份不删。 */
export function planLocalSnapshots({ snapshots, destinations, disks, nowMs }) {
  const keepAll = (skipped) => ({ keep: snapshots, remove: [], skipped });
  if (!snapshots.length) return keepAll(null);
  const idList = (items) => items.map((d) => d.id).sort().join();
  if (!disks.length || idList(destinations) !== idList(disks)) return keepAll('备份盘清单对不上');
  if (disks.some((d) => !d.mounted)) return keepAll('备份盘没有挂载');
  if (destinations.some((d) => !Number.isFinite(d.referenceMs))) return keepAll('读不到备份基准');
  if (destinations.some((d) => !(d.lastBackupMs >= d.referenceMs))) return keepAll('基准之后没有完成的备份');
  // 快照名只有本机时间、没有时区：这段时间里时钟拨过（夏令时），同一个名字可能对应两个时刻，等旧快照过期再清。
  const offset = (ms) => new Date(ms).getTimezoneOffset();
  if (offset(snapshots[0].ms - 2 * HOUR_MS) !== offset(nowMs)) return keepAll('本机时钟刚切换过夏令时');
  // 每块盘的基准都必须能在列表里按名字找到：换过时区、输出缺行、基准已被系统清掉时都会对不上。
  const referenceIds = destinations.map((d) => toSnapshotId(d.referenceMs));
  if (referenceIds.some((id) => !snapshots.some((s) => s.id === id))) return keepAll('基准快照不在本机列表里');
  const boundary = Math.min(...snapshots.filter((s) => referenceIds.includes(s.id)).map((s) => s.ms));
  return { keep: snapshots.filter((s) => s.ms >= boundary), remove: snapshots.filter((s) => s.ms < boundary), skipped: null };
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

  // storagekitd 单独查：只用来告警，不参与删不删的判定；放在前面，免得被后面的失败吞掉。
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
    const destinations = parseBackupDestinations(await read('/usr/bin/defaults', ['export', '/Library/Preferences/com.apple.TimeMachine', '-']));
    const lastBackupMs = Math.max(...destinations.map((d) => d.lastBackupMs ?? -Infinity));
    if (Number.isFinite(lastBackupMs)) {
      result.lastBackupAt = new Date(lastBackupMs).toISOString();
      if (nowMs - lastBackupMs > (config.backupStaleHours ?? 4) * HOUR_MS) {
        const at = new Date(lastBackupMs);
        alerts.push(`${deviceId} Time Machine 太久没有完成备份（上次 ${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}）`);
      }
    }
    const list = async () => parseLocalSnapshots(await read(TMUTIL, ['listlocalsnapshots', VOLUME]));
    const snapshots = await list();
    const disks = parseDestinationInfo(await read(TMUTIL, ['destinationinfo']));
    // 夏令时按读完列表后的时刻判断：用巡检开始的时刻，会漏掉途中刚好拨钟的那几秒。
    const plan = planLocalSnapshots({ snapshots, destinations, disks, nowMs: clock() });
    Object.assign(result, { total: snapshots.length, kept: plan.keep.map((s) => s.id), planned: plan.remove.length, skipped: plan.skipped });
    if (!write || !plan.remove.length) return result;

    const before = freeBytes();
    const deadline = clock() + (config.maxRunMs ?? 90_000);
    const attempted = [];
    const rejected = new Set();
    for (const snapshot of plan.remove) {
      if (clock() >= deadline) break; // 没删完的下一轮接着删
      attempted.push(snapshot.id);
      const r = await run(TMUTIL, ['deletelocalsnapshots', snapshot.id], { timeout: 30_000 });
      if (!r.ok) rejected.add(snapshot.id);
    }
    // 命令报成功、并且重新列出时确实没了才算删掉；该留的不在列表里，说明列表本身不可信。
    const left = new Set((await list()).map((s) => s.id));
    if (plan.keep.some((s) => !left.has(s.id))) throw new Error('清理后核对不到应保留的快照');
    result.failed = attempted.filter((id) => rejected.has(id) || left.has(id)).length;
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
