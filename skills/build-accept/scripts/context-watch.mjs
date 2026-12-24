import { readFileSync, writeFileSync, renameSync, unlinkSync, realpathSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { resolve, sep } from 'node:path';
import { isMain } from '../../approve-exec/scripts/lib/common.mjs';
import { auditDispatches, cindyDirs, formatAuditReport, main as runRouteAuditCli } from '../../orca-fanout/scripts/route-audit.mjs';

export function watch({ tokens, running }, file) {
  if (!Number.isSafeInteger(tokens) || tokens < 0) throw new Error('读不到上下文用量');
  if (typeof running !== 'boolean') throw new Error('读不到主会话运行状态');
  if (!file) throw new Error('需要独立的换班状态文件');
  // 排他的临时文件同时充当锁，避免两个轮询同时发出提醒。
  const lock = file + '.pending';
  writeFileSync(lock, '', { flag: 'wx', mode: 0o600 });
  let next;
  try {
    let last = 'low';
    try {
      last = readFileSync(file, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (!['low', 'waiting', 'sent'].includes(last)) throw new Error('换班状态损坏');
    next = tokens < 300_000 ? 'low' : last === 'sent' ? 'sent' : running ? 'waiting' : 'sent';
    writeFileSync(lock, next);
    renameSync(lock, file);
    if (last !== 'sent' && next === 'sent') return '主会话上下文已达 30 万，请先更新任务总表再压缩，准备换班。';
    return '';
  } catch (error) {
    unlinkSync(lock);
    throw error;
  }
}

function shanghaiDay(now = Date.now()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(now));
}

function isUnderTmpdir(file) {
  try {
    const tmp = realpathSync(tmpdir());
    const target = resolve(file);
    return target === tmp || target.startsWith(tmp + sep) || resolve(file).startsWith(resolve(tmpdir()) + sep);
  } catch {
    return false;
  }
}

function defaultDailyRouteAudit({ hours = 24, now = Date.now(), peers = [] } = {}) {
  const dirs = cindyDirs();
  if (!dirs.length) return '';
  const localHost = hostname().replace(/\.local$/i, '') || 'local';
  const args = ['--hours', String(hours), '--host-label', localHost, '--now', String(now)];
  if (peers.length) args.push('--remote', peers.join(','));
  try {
    return runRouteAuditCli(args).text;
  } catch (err) {
    // 远端不可达时不丢本机自查结果，单独降级并附一行提示。
    if (peers.length) {
      const localText = formatAuditReport(auditDispatches({ dbDirs: dirs, hours, now, hostLabel: localHost }));
      const peerNote = `远端主机（${peers.join(',')}）路由自查未完成：${String(err.message).replace(/[\r\n]+/g, ' ')}`;
      return localText ? `${localText}\n${peerNote}` : peerNote;
    }
    return `路由自查读取宿主记录失败：${String(err.message).replace(/[\r\n]+/g, ' ')}`;
  }
}

export function dailyRouteAudit(file, { running = false, now = Date.now(), runAudit, peers } = {}) {
  if (!file || running) return '';
  const today = shanghaiDay(now);
  const stampFile = `${file}.route-audit-day`;
  let lastDay = '';
  try {
    lastDay = readFileSync(stampFile, 'utf8').trim();
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (lastDay === today) return '';

  const resolvedPeers = peers ?? (/^m4[-_]?pro/i.test(hostname()) ? ['m3max'] : []);
  const text = (runAudit ? runAudit({ now }) : defaultDailyRouteAudit({ now, peers: resolvedPeers })) || '';
  const tmp = `${stampFile}.tmp.${process.pid}`;
  writeFileSync(tmp, today, { mode: 0o600 });
  renameSync(tmp, stampFile);
  if (!text.trim()) return '';
  return `[巡检] 每日路由自查（${today}）\n${text.trim()}`;
}

if (isMain(import.meta.url)) {
  const snap = JSON.parse(readFileSync(0, 'utf8'));
  const file = process.argv[2];
  const parts = [];
  const shiftMsg = watch(snap, file);
  if (shiftMsg) parts.push(shiftMsg);
  if (process.env.CONTEXT_WATCH_RUN_ROUTE_AUDIT === '1' || (file && !isUnderTmpdir(file))) {
    const auditMsg = dailyRouteAudit(file, { running: snap.running });
    if (auditMsg) parts.push(auditMsg);
  }
  if (parts.length) console.log(parts.join('\n\n'));
}
