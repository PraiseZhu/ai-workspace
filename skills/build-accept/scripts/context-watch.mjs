import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync, unlinkSync, realpathSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { resolve, sep } from 'node:path';
import { isMain } from '../../approve-exec/scripts/lib/common.mjs';
import { auditDispatches, cindyDirs, formatAuditReport, runRemoteAudit } from '../../orca-fanout/scripts/route-audit.mjs';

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

function digestKey(prefix, text) {
  return `${prefix}:${createHash('sha256').update(String(text)).digest('hex').slice(0, 16)}`;
}

function readDailyAuditState(stateFile, today) {
  try {
    const raw = JSON.parse(readFileSync(stateFile, 'utf8'));
    if (raw && raw.day === today && typeof raw.complete === 'boolean' && Array.isArray(raw.alertedKeys)) {
      return {
        day: today,
        complete: raw.complete,
        alertedKeys: raw.alertedKeys.map(String),
        completedHosts: Array.isArray(raw.completedHosts) ? raw.completedHosts.map(String) : [],
      };
    }
  } catch (error) {
    if (error.code !== 'ENOENT') {
      // 旧格式或损坏文件不阻断当日巡检，重置为当日未完成状态。
    }
  }
  return { day: today, complete: false, alertedKeys: [], completedHosts: [] };
}

function defaultDailyRouteAudit({ hours = 24, now = Date.now(), peers = [], completedHosts = [] } = {}) {
  const dirs = cindyDirs();
  if (!dirs.length) return { complete: true, sections: [], completedHosts };
  const localHost = hostname().replace(/\.local$/i, '') || 'local';
  const done = new Set(completedHosts);
  const sections = [];
  let complete = true;

  const localKey = `local:${localHost}`;
  if (!done.has(localKey)) {
    try {
      const localRes = auditDispatches({ dbDirs: dirs, hours, now, hostLabel: localHost });
      done.add(localKey);
      const localText = formatAuditReport(localRes);
      if (localText) {
        sections.push({ key: localKey, text: localText });
      }
    } catch (err) {
      complete = false;
      const msg = String(err?.message ?? err).replace(/[\r\n]+/g, ' ');
      sections.push({
        key: `local-error:${localHost}`,
        text: `本机（${localHost}）路由自查读取宿主记录失败：${msg}`,
      });
    }
  }

  for (const host of peers) {
    const remoteKey = `remote:${host}`;
    if (done.has(remoteKey)) continue;
    try {
      const remoteRes = runRemoteAudit(host, hours);
      done.add(remoteKey);
      const remoteText = formatAuditReport(remoteRes);
      if (remoteText) {
        sections.push({ key: remoteKey, text: remoteText });
      }
    } catch (err) {
      complete = false;
      const msg = String(err?.message ?? err).replace(/[\r\n]+/g, ' ');
      const kind = /缺少 node/.test(msg) ? 'missing-node' : 'failed';
      sections.push({
        key: `remote-error:${host}:${kind}`,
        text: `远端主机（${host}）路由自查未完成：${msg}`,
      });
    }
  }

  return { complete, sections, completedHosts: [...done] };
}

function normalizeAuditOutcome(raw) {
  if (!raw) return { complete: true, sections: [], completedHosts: null };
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return {
      complete: true,
      sections: trimmed ? [{ key: digestKey('audit', trimmed), text: trimmed }] : [],
      completedHosts: null,
    };
  }
  const complete = raw.complete !== false;
  const sections = Array.isArray(raw.sections)
    ? raw.sections.filter((s) => s && typeof s.text === 'string' && s.text.trim())
    : (typeof raw.text === 'string' && raw.text.trim()
      ? [{ key: digestKey('audit', raw.text.trim()), text: raw.text.trim() }]
      : []);
  const completedHosts = Array.isArray(raw.completedHosts) ? raw.completedHosts.map(String) : null;
  return { complete, sections, completedHosts };
}

export function dailyRouteAudit(file, { running = false, now = Date.now(), runAudit, peers } = {}) {
  if (!file || running) return '';
  const today = shanghaiDay(now);
  const stateFile = `${file}.route-audit-state.json`;
  const state = readDailyAuditState(stateFile, today);
  if (state.complete) return '';

  const resolvedPeers = peers ?? (/^m4[-_]?pro/i.test(hostname()) ? ['m3max'] : []);
  const outcome = normalizeAuditOutcome(
    runAudit
      ? runAudit({ now, peers: resolvedPeers, completedHosts: state.completedHosts })
      : defaultDailyRouteAudit({ now, peers: resolvedPeers, completedHosts: state.completedHosts }),
  );

  const alerted = new Set(state.alertedKeys);
  const freshTexts = [];
  for (const section of outcome.sections) {
    const key = String(section.key || digestKey('section', section.text));
    if (alerted.has(key)) continue;
    alerted.add(key);
    freshTexts.push(section.text.trim());
  }

  const nextState = {
    day: today,
    complete: outcome.complete,
    alertedKeys: [...alerted],
    completedHosts: outcome.completedHosts ?? state.completedHosts,
  };
  const tmp = `${stateFile}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(nextState), { mode: 0o600 });
  renameSync(tmp, stateFile);

  if (!freshTexts.length) return '';
  return `[巡检] 每日路由自查（${today}）\n${freshTexts.join('\n\n')}`;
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
