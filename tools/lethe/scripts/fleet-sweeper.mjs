#!/usr/bin/env node
// 全设备统一扫地僧中枢编排器（常驻 m4-pro，7x24 零 Token 确定性脚本）：
//   preview [--json] [--only <id>] [--no-fetch] [--skip-cloud]
//     → 并发采集全设备只读快照 + 中心 GitHub App 裁决 + 输出计划（零删除）。
//   tick [--json] [--daemon] [--self-heal-cindy] [--only <id>] [--skip-cloud]
//     → 完整执行：采集 → 中心裁决 → 分发本机原子存证与回收 → Cloud /tmp 回收
//       → 本机定时健康与失控会话护栏（配置 automationGuards 时，只读 Cindy 库）→ 判定是否需要唤醒模型。
//   status [--json]
//     → 输出最近一次全设备巡检报告。
import { spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, hostname, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readObservedLocalArchives, recordLocalArchiveCandidates, toGateDecision, toSessionKind } from './archive-gate.mjs';
import { lookupBranchPr, lookupCommitPr, lookupNumberPrs, readGitHubNumberedPrState, remoteIdentity } from './cleanup-provider.mjs';
import { runCloudTmpReclaim } from './cloud-tmp-reclaim.mjs';
import { canArchiveWorktreeSessions, evaluateSafetyGates, resolveMergedPrByHead } from './lib/branch-equivalence.mjs';
import { collectInventory, executePlan } from './lethe-agent.mjs';
import { toSweeperPath } from './lib/sweeper-path.mjs';
import { companyGitHost, resolveDeviceIds } from './lib/local-values.mjs';
import { describeFinding, runScheduleHealthGuard } from './schedule-health-guard.mjs';
import { describeRunaway, runSessionRunawayGuard } from './session-runaway-guard.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const TOOL_ROOT = resolve(HERE, '..');
const DEFAULT_CONFIG_PATH = join(TOOL_ROOT, 'config', 'fleet-sweeper.config.json');
const LOCK_STALE_MS = 20 * 60 * 1000;
const GB = 1024 ** 3;
const SSH_COMMON_ARGS = [
  '-o', 'BatchMode=yes',
  '-o', 'ConnectTimeout=5',
  '-o', 'ServerAliveInterval=10',
  '-o', 'ServerAliveCountMax=2',
];
const SSH_ARCHIVE_ARGS = ['-o', 'ControlMaster=no', '-o', 'ControlPath=none'];
const MAC_PATH_PREFIX = `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:${process.env.PATH || ''}`;

export function detectSelfDeviceId() {
  if (process.env.LETHE_SELF_ID) return process.env.LETHE_SELF_ID;
  if (process.env.FLEET_SELF_ID) return process.env.FLEET_SELF_ID;
  if (existsSync('/Volumes/AKB2/Obsidian')) return 'm4-pro';
  const h = hostname().toLowerCase();
  if (h.includes('mini') || h.includes('m4')) return 'm4-pro';
  if (h.includes('air') || h.includes('m2')) return 'm2-air';
  if (h.includes('m3')) return 'm3max';
  if (process.platform === 'win32') return 'praise-playstation';
  return 'm1-max';
}

export function loadFleetConfig(configPath = DEFAULT_CONFIG_PATH) {
  const raw = JSON.parse(readFileSync(configPath, 'utf8'));
  const stateDir = resolve(TOOL_ROOT, raw.stateDir || 'state');
  // 设备编号、内部域名不进仓：配置里写 <device-id:设备别名>，这里换成本机配置的真实值；
  // 本机配置缺文件或缺键时直接报错，不按空配置去清理。
  companyGitHost();
  return { ...raw, ...(raw.workstations && { workstations: resolveDeviceIds(raw.workstations) }), stateDir, configPath };
}

function readJsonOr(file, fallback) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return fallback; }
}

function atomicWriteJson(file, data) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  renameSync(tmp, file);
}

function acquireHubLock(lockFile) {
  mkdirSync(dirname(lockFile), { recursive: true });
  const tryOpen = () => {
    const fd = openSync(lockFile, 'wx', 0o600);
    writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: Date.now(), host: hostname() }));
    closeSync(fd);
    return () => { try { unlinkSync(lockFile); } catch {} };
  };
  try {
    return tryOpen();
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    let stale = false;
    try {
      const info = JSON.parse(readFileSync(lockFile, 'utf8'));
      const age = Date.now() - Number(info.startedAt || 0);
      let alive = false;
      if (Number.isSafeInteger(info.pid)) {
        try { process.kill(info.pid, 0); alive = true; } catch (e) { alive = e.code !== 'ESRCH'; }
      }
      stale = !alive || age > LOCK_STALE_MS;
    } catch {
      stale = true;
    }
    if (!stale) return null;
    try { unlinkSync(lockFile); } catch {}
    return tryOpen();
  }
}

function runAsync(cmd, args, { timeout = 90_000, input, env, signal } = {}) {
  return new Promise((resolvePromise) => {
    if (signal?.aborted) {
      resolvePromise({ ok: false, status: -1, stdout: '', stderr: '', timedOut: true });
      return;
    }
    const usePipe = input !== undefined;
    const child = spawn(cmd, args, {
      env: { ...process.env, PATH: MAC_PATH_PREFIX, ...env },
      stdio: [usePipe ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = signal ? undefined : setTimeout(() => { timedOut = true; child.kill('SIGTERM'); }, timeout);
    const finish = (ok, status, error = stderr) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      resolvePromise({ ok, status, stdout, stderr: error, timedOut });
    };
    const abort = () => {
      timedOut = true;
      child.kill('SIGKILL');
      // An SSH descendant can hold these pipes open after the direct child exits.
      child.stdout.destroy();
      child.stderr.destroy();
      child.stdin?.destroy();
      child.unref();
      finish(false, -1);
    };
    signal?.addEventListener('abort', abort, { once: true });
    child.stdout.setEncoding('utf8').on('data', (d) => { stdout += d; });
    child.stderr.setEncoding('utf8').on('data', (d) => { stderr += d; });
    child.on('error', (err) => finish(false, -1, `${stderr}\n${err.message}`));
    child.on('close', (code) => finish(!timedOut && code === 0, code ?? -1));
    if (usePipe) child.stdin.end(input);
  });
}

async function runMacSsh(dev, cmd, timeout, signal) {
  const hosts = [dev.sshHost, dev.sshHostAlt].filter(Boolean);
  let last = null;
  for (const host of hosts) {
    const wrapped = `export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.nvm/versions/node/$(ls $HOME/.nvm/versions/node 2>/dev/null | tail -1)/bin:/usr/bin:/bin:/usr/sbin:/sbin:$PATH"; ${cmd}`;
    const sshArgs = signal ? [...SSH_COMMON_ARGS, ...SSH_ARCHIVE_ARGS] : SSH_COMMON_ARGS;
    const r = await runAsync('ssh', [...sshArgs, host, wrapped], { timeout, signal,
      env: signal ? { PATH: process.env.PATH } : undefined });
    if (r.ok || signal?.aborted || !/Could not resolve hostname/i.test(r.stderr)) return r;
    last = r;
  }
  return last || { ok: false, status: -1, stdout: '', stderr: 'no ssh host' };
}

function parseTrailingJson(stdout) {
  const trimmed = String(stdout || '').trim();
  if (!trimmed) throw new Error('空输出');
  try { return JSON.parse(trimmed); } catch {}
  const lines = trimmed.split(/\r?\n/).filter((l) => l.trim().startsWith('{'));
  if (lines.length) return JSON.parse(lines[lines.length - 1]);
  throw new Error(`无法解析 JSON: ${trimmed.slice(0, 160)}`);
}

async function collectDeviceInventory(dev, selfId, { fetchOrigin = true, timeout = 90_000 } = {}) {
  if (dev.id === selfId) {
    return {
      online: true,
      inventory: await collectInventory({ aiAgentDir: dev.aiAgentDir, fetchOrigin }),
    };
  }
  const noFetchFlag = fetchOrigin ? '' : ' --no-fetch';
  if (dev.os === 'win32') {
    const check = await runAsync(
      'ssh',
      [...SSH_COMMON_ARGS, dev.scpHost, `if (Test-Path '${dev.agentScript}') { node '${dev.agentScript}' inventory --ai-agent '${dev.aiAgentDir}'${noFetchFlag} } else { Write-Output '{"missingAgent":true}' }`],
      { timeout },
    );
    if (!check.ok) return { online: false, error: (check.stderr || 'win ssh unreachable').trim().slice(0, 200) };
    const parsed = parseTrailingJson(check.stdout);
    if (parsed.missingAgent) {
      return { online: true, missingAgent: true, error: `Windows 未安装 ${dev.agentScript}（需先经 sync-fleet 同步 lethe）` };
    }
    return { online: true, inventory: parsed };
  }

  const r = await runMacSsh(
    dev,
    `if [ -f "${dev.agentScript}" ]; then node "${dev.agentScript}" inventory --ai-agent "${dev.aiAgentDir}"${noFetchFlag}; else echo '{"missingAgent":true}'; fi`,
    timeout,
  );
  if (!r.ok) return { online: false, error: (r.stderr || (r.timedOut ? 'timeout' : 'ssh unreachable')).trim().slice(0, 200) };
  const parsed = parseTrailingJson(r.stdout);
  if (parsed.missingAgent) {
    return { online: true, missingAgent: true, error: `${dev.id} 尚未同步 lethe-agent.mjs` };
  }
  return { online: true, inventory: parsed };
}

async function executeDevicePlan(dev, selfId, plan, { dryRun = false, timeout = 90_000 } = {}) {
  if (!plan.actions.length && !plan.pruneExpiredRecovery) {
    return { ok: true, reclaimed: 0, driftSkipped: 0, failed: 0, expiredRecoveryPruned: 0, results: [] };
  }
  if (dev.id === selfId) {
    return executePlan(plan, { dryRun });
  }
  const tag = `${dev.id}-${Date.now()}-${process.pid}`;
  const localPlan = join(tmpdir(), `lethe-plan-${tag}.json`);
  writeFileSync(localPlan, JSON.stringify(plan, null, 2), 'utf8');
  try {
    const dryFlag = dryRun ? ' --dry-run' : '';
    if (dev.os === 'win32') {
      await runAsync('ssh', [...SSH_COMMON_ARGS, dev.scpHost, `New-Item -ItemType Directory -Force -Path '${dev.winTmpScpDir}' | Out-Null`], { timeout: 15_000 });
      const remoteWinPlan = `${dev.winTmpScpDir}/plan-${tag}.json`;
      const cp = await runAsync('scp', [...SSH_COMMON_ARGS, localPlan, `${dev.scpHost}:${remoteWinPlan}`], { timeout: 20_000 });
      if (!cp.ok) return { ok: false, reclaimed: 0, driftSkipped: 0, failed: plan.actions.length, error: `scp plan 失败: ${cp.stderr}` };
      const r = await runAsync(
        'ssh',
        [...SSH_COMMON_ARGS, dev.scpHost, `node '${dev.agentScript}' execute --plan '${remoteWinPlan}'${dryFlag}; Remove-Item -Force -ErrorAction SilentlyContinue '${remoteWinPlan}'`],
        { timeout },
      );
      return r.ok ? parseTrailingJson(r.stdout) : { ok: false, reclaimed: 0, driftSkipped: 0, failed: plan.actions.length, error: r.stderr.slice(0, 200) };
    }
    const remotePlan = `/tmp/lethe-plan-${tag}.json`;
    const hosts = [dev.sshHost, dev.sshHostAlt].filter(Boolean);
    let cp = { ok: false, stderr: 'no ssh host' };
    let chosenHost = hosts[0];
    for (const h of hosts) {
      cp = await runAsync('scp', [...SSH_COMMON_ARGS, localPlan, `${h}:${remotePlan}`], { timeout: 20_000 });
      chosenHost = h;
      if (cp.ok || !/Could not resolve hostname/i.test(cp.stderr)) break;
    }
    if (!cp.ok) return { ok: false, reclaimed: 0, driftSkipped: 0, failed: plan.actions.length, error: `scp plan 失败: ${cp.stderr}` };
    const r = await runMacSsh({ ...dev, sshHost: chosenHost, sshHostAlt: null }, `node "${dev.agentScript}" execute --plan "${remotePlan}"${dryFlag}; rm -f "${remotePlan}"`, timeout);
    return r.ok ? parseTrailingJson(r.stdout) : { ok: false, reclaimed: 0, driftSkipped: 0, failed: plan.actions.length, error: r.stderr.slice(0, 200) };
  } finally {
    try { unlinkSync(localPlan); } catch {}
  }
}

/**
 * 中心 GitHub App 去重查询：把 5 台机器的所有待查分支/编号/提交聚合去重后，在 m4-pro 上只查一次 GitHub。
 */
export function buildCentralPrResolver({
  lookupBranch = lookupBranchPr,
  lookupNumber = lookupNumberPrs,
  lookupCommit = lookupCommitPr,
  cwd = TOOL_ROOT,
} = {}) {
  const branchCache = new Map();
  const numberCache = new Map();
  const commitCache = new Map();

  const cachedBranch = (remote, name) => {
    const key = `${remote}::${name}`;
    if (!branchCache.has(key)) branchCache.set(key, lookupBranch(cwd, remote, name));
    return branchCache.get(key);
  };
  const cachedNumber = (remote, num) => {
    const key = `${remote}::${num}`;
    if (!numberCache.has(key)) numberCache.set(key, lookupNumber(cwd, remote, num));
    return numberCache.get(key);
  };
  const cachedCommit = (remote, head) => {
    const key = `${remote}::${head}`;
    if (!commitCache.has(key)) commitCache.set(key, lookupCommit(cwd, remote, head));
    return commitCache.get(key);
  };

  return function resolveCandidatePr(candidate) {
    if (candidate.kind === 'zombie-registration') return null;
    if (!candidate.originUrl || !remoteIdentity(candidate.originUrl)) {
      return { ok: true, open: false, state: null, number: null };
    }
    const remote = candidate.originUrl;

    if (candidate.kind === 'branch' && candidate.branch) {
      const names = [...new Set([candidate.branch, candidate.upstreamBranch])].filter(
        (n) => n && n !== candidate.defaultBranch,
      );
      let merged = null;
      let closed = null;
      for (const name of names) {
        const res = cachedBranch(remote, name);
        if (!res.ok) return { ok: false, reason: res.reason || 'GitHub 分支查询失败' };
        if (res.open) return { ok: true, open: true, reason: res.reason || '存在 OPEN PR' };
        // 只认合并 / 关闭时的最新提交就是本地这个提交的 PR：本地在 PR 结束后又提交过的，交给下面的等价性判断。
        merged ??= toTerminalAtHead(res.merged, candidate.headOid);
        closed ??= toTerminalAtHead(res.closed, candidate.headOid);
      }
      if (merged) return { ok: true, open: false, state: 'MERGED', number: merged.number };
      if (closed) return { ok: true, open: false, state: 'CLOSED', number: closed.number };

      // Cindy 会话分支在本地叫 cindy/<名字>，PR 可能用别的分支名：按本地最新提交再查一次。
      // 已归档会话分支且提交已全在默认分支上时跳过按提交反查，避免误匹配默认分支上的合并 PR。
      if (candidate.headOid && !candidate.archivedSessionOwnership?.allCommitsOnDefault) {
        const byCommit = toCommitVerdict(cachedCommit(remote, candidate.headOid), candidate);
        if (byCommit) return byCommit;
      }

      // 查会话登记 PR 号（全量核对）以及分支名里的 1-2 个编号
      const nameNumbers = (candidate.numberTokens || []).length <= 2 ? (candidate.numberTokens || []) : [];
      const numbers = [...new Set([...(candidate.sessionPrNumbers || []), ...nameNumbers])];
      if (numbers.length > 0) {
        const prs = [];
        for (const n of numbers) {
          const r = cachedNumber(remote, n);
          if (!r.ok) return { ok: false, reason: r.reason || 'GitHub 编号查询失败' };
          prs.push(...(r.prs || []));
        }
        const openPrs = prs.filter((p) => p.state === 'OPEN');
        if (openPrs.length) return { ok: true, open: true, reason: `PR 尚未合并（#${openPrs.map((p) => p.number).join('、#')}）` };
        const pick = prs.find((p) => p.state === 'MERGED') || prs[0];
        if (pick) return { ok: true, open: false, state: pick.state, number: pick.number };
      }
      return { ok: true, open: false, state: null, number: null };
    }

    // detached 工作树按 commit 或目录编号查 PR
    if (candidate.headOid) {
      const byCommit = toCommitVerdict(cachedCommit(remote, candidate.headOid), candidate);
      if (byCommit) return byCommit;
    }
    return { ok: true, open: false, state: null, number: null };
  };
}

/** 从已合并 / 已关闭 PR 列表里挑出结束时最新提交等于本地提交的那个；没有就返回 null。 */
export function toTerminalAtHead(list, headOid) {
  if (!Array.isArray(list) || !headOid) return null;
  return list.find((p) => p && p.head === headOid) || null;
}

/**
 * 按提交查到的 PR 怎么算（纯函数）。`commits/<sha>/pulls` 会把「碰巧包含这个提交」的其他 PR 也列出来，
 * 所以开着的 PR 只有 head 分支名就是本地分支、或 head 提交就是本地提交时才算本对象的 PR；
 * 已合并 / 已关闭只认 head 提交等于本地提交的。返回 null 表示按提交没查到能用的结论，继续往下查。
 */
export function toCommitVerdict(res, candidate) {
  if (!res?.ok) return { ok: false, reason: res?.reason || 'GitHub commit 查询失败' };
  const prs = Array.isArray(res.prs) ? res.prs : [];
  const head = candidate.headOid;
  const own = (p) => p.headSha === head || (candidate.branch && p.headRef === candidate.branch);
  const open = prs.filter((p) => p.state === 'OPEN' && own(p));
  if (open.length) return { ok: true, open: true, reason: `PR 尚未合并（#${open.map((p) => p.number).join('、#')}）` };
  const merged = resolveMergedPrByHead(head, prs);
  if (merged) return { ok: true, open: false, state: 'MERGED', number: merged.number };
  const closed = prs.find((p) => p.state === 'CLOSED' && p.headSha === head);
  if (closed) return { ok: true, open: false, state: 'CLOSED', number: closed.number };
  return null;
}

function formatReasonCounts(map) {
  const entries = Object.entries(map || {}).filter(([, count]) => count > 0);
  if (!entries.length) return '';
  return entries.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([reason, count]) => `${reason} ${count}`).join('、');
}

export function formatArchivedSessionSummary(deviceReports = {}) {
  const lines = [];
  for (const [devId, dev] of Object.entries(deviceReports)) {
    const a = dev?.archivedSession;
    if (!dev?.online || !a) continue;
    const hasActivity = (a.planned || 0) > 0 || (a.reclaimed || 0) > 0 || (a.recoverySaved || 0) > 0
      || (a.kept || 0) > 0 || (a.blocked || 0) > 0;
    if (!hasActivity) continue;
    const parts = [];
    if ((a.reclaimed || 0) > 0) {
      parts.push(`清理 ${a.reclaimed} 条（直删 ${a.directDeleted || 0}、存恢复包 ${a.recoverySaved || 0}）`);
    } else if ((a.planned || 0) > 0) {
      parts.push(`计划清理 ${a.planned} 条（直删 ${a.plannedDirect || 0}、先存恢复包 ${a.plannedPreserve || 0}）`);
    } else {
      parts.push('清理 0 条（存恢复包 0）');
    }
    const keptDetail = formatReasonCounts(a.keptByReason);
    parts.push(`保留 ${a.kept || 0} 条${keptDetail ? `（${keptDetail}）` : ''}`);
    if ((a.blocked || 0) > 0) {
      const blockedDetail = formatReasonCounts(a.blockedByReason);
      parts.push(`阻断 ${a.blocked} 条${blockedDetail ? `（${blockedDetail}）` : ''}`);
    }
    if ((a.unownedBranches || 0) > 0) {
      parts.push(`无归属无 PR 分支 ${a.unownedBranches} 条`);
    }
    lines.push(`${devId}: ${parts.join('，')}`);
  }
  return lines;
}

const GUARD_WAKE_LIMIT = 5;

/**
 * 本机零 token 护栏：全量定时健康审计 + 自动化会话失控看门狗（都只读 Cindy 库）。
 * 只有配置里写了 automationGuards（且没写 enabled:false）才跑；两个护栏各自降级，任何异常都不抛出。
 * newAlerts 只含本轮新出现（防重发窗口外）的告警，供唤醒判定使用；errors 是读不到库等降级原因。
 */
export function runAutomationGuards({ config = {}, stateDir, nowMs = Date.now(), write = true, guards = {}, prevErrorStreak = 0 } = {}) {
  const settings = config.automationGuards;
  if (!settings || settings.enabled === false) return null;
  const call = (name, fn, options) => {
    try { return fn({ stateDir, nowMs, write, options: options ?? {} }); }
    catch (error) { return { ok: false, guard: name, error: error?.message || String(error) }; }
  };
  const scheduleHealth = call('schedule-health', guards.scheduleHealth || runScheduleHealthGuard, settings.scheduleHealth);
  const sessionRunaway = call('session-runaway', guards.sessionRunaway || runSessionRunawayGuard, settings.sessionRunaway);
  const newAlerts = [
    ...(scheduleHealth.newFindings ?? []).map(describeFinding),
    ...(sessionRunaway.newAlerts ?? []).map(describeRunaway),
  ];
  const errors = [scheduleHealth, sessionRunaway].filter((r) => !r.ok).map((r) => `${r.guard}：${r.error}`);
  const brief = (r, keys) => Object.fromEntries(['ok', 'error', 'summaryText', ...keys].filter((k) => r[k] !== undefined).map((k) => [k, r[k]]));
  return {
    scheduleHealth: brief(scheduleHealth, ['activeSchedules', 'findings', 'newFindings', 'suggestedPause']),
    sessionRunaway: brief(sessionRunaway, ['automationSessions', 'alerts', 'newAlerts', 'thresholds']),
    newAlerts,
    errors,
    errorStreak: errors.length ? prevErrorStreak + 1 : 0,
    errorStreakAlert: Math.max(1, Number(settings.errorStreakAlert) || 3),
  };
}

/**
 * 纯判定函数：决定本轮执行完确定性脚本后，是否需要唤醒大模型（exit 0）还是 0 Token 静默跳过（exit 2）。
 */
export function evaluateWakeDecision(report, prevMeta = {}, now = new Date(), config = {}) {
  const wakeReasons = [];
  const alertCandidates = [];
  if (report.errors?.length) alertCandidates.push(`巡检或执行出错（${report.errors.length} 项）`);
  if (report.alerts?.length) alertCandidates.push(`磁盘/健康告警（${report.alerts.length} 项）`);
  if ((report.totals?.failed || 0) > 0) alertCandidates.push(`清理失败 ${report.totals.failed} 项`);
  if ((report.totals?.persistentBlocked || 0) > 0) {
    alertCandidates.push(`存在连续 ${config.consecutiveBlockAlertThreshold ?? 3} 轮被阻断对象（${report.totals.persistentBlocked} 项）`);
  }

  // 构建确定性告警签名：同一组未解除的告警在 alertCooldownHours（默认 24h）内只唤醒 1 次，杜绝每 30 分钟烧 token
  const problem = (message) => message
    .replace(/\b\d+(?:\.\d+)? (?=GB\b|分钟|项失败|轮)/g, '')
    .trim();
  const rawSigParts = [
    ...(report.errors || []).map((e) => `err:${problem(e)}`),
    ...(report.alerts || []).map((a) => `alert:${problem(a)}`),
    ...((report.totals?.failed || 0) > 0 ? ['failed'] : []),
    ...((report.totals?.persistentBlocked || 0) > 0 ? ['pblock'] : []),
  ];
  const alertSignature = rawSigParts.length ? [...new Set(rawSigParts)].sort().join(' || ') : null;
  const cooldownMs = (config.alertCooldownHours ?? 24) * 3_600_000;
  const recentAlerts = Object.fromEntries(Object.entries(prevMeta.recentAlerts ?? {})
    .filter(([, at]) => Number.isFinite(at) && now.getTime() - at >= 0 && now.getTime() - at < cooldownMs));
  const lastAlertAt = recentAlerts[alertSignature]
    ?? (prevMeta.lastAlertSignature === alertSignature ? prevMeta.lastAlertAtMs : null);
  const isDuplicateWithinCooldown = Boolean(
    alertSignature
      && Number.isFinite(lastAlertAt)
      && (now.getTime() - lastAlertAt) >= 0
      && (now.getTime() - lastAlertAt) < cooldownMs,
  );
  const alertTriggered = Boolean(alertSignature && !isDuplicateWithinCooldown);
  if (alertTriggered) {
    recentAlerts[alertSignature] = now.getTime();
    wakeReasons.push(...alertCandidates);
  }

  // 定时连错 / 失控会话：护栏自己按 key 防重发，这里只收本轮新出现的告警。
  const guards = report.automationGuards;
  if (guards?.newAlerts?.length) {
    const more = guards.newAlerts.length > GUARD_WAKE_LIMIT ? ` 等 ${guards.newAlerts.length} 项` : '';
    wakeReasons.push(`定时与会话护栏：${guards.newAlerts.slice(0, GUARD_WAKE_LIMIT).join('；')}${more}`);
  }
  // 护栏读不到库：偶发锁忙不打扰，连续达到阈值的那一轮唤醒一次，恢复后清零。
  if (guards?.errors?.length && guards.errorStreak === guards.errorStreakAlert) {
    wakeReasons.push(`定时与会话护栏连续 ${guards.errorStreak} 轮读不到会话库（${guards.errors.join('；')}）`);
  }

  // 每日早报窗（默认 09:00–09:29，每天至多触发一次，仅在 24h 有真实清理或长期脏分支积压时唤醒）
  const localHour = now.getHours();
  const localMin = now.getMinutes();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const briefHour = config.dailyBriefingHour ?? 9;
  const briefWin = config.dailyBriefingMinuteWindow ?? 30;
  const inBriefWindow = localHour === briefHour && localMin < briefWin && prevMeta.lastBriefingDay !== today;
  const hasDailySignal = (report.daily24hReclaimed || 0) > 0 || (report.totals?.staleDirtyBacklog || 0) > 0;
  if (inBriefWindow && hasDailySignal) {
    const arch = report.totals?.archivedSession;
    const hasArch = arch && ((arch.reclaimed || 0) > 0 || (arch.recoverySaved || 0) > 0 || (arch.kept || 0) > 0 || (arch.blocked || 0) > 0);
    const archDevices = hasArch ? formatArchivedSessionSummary(report.devices || {}) : [];
    const archSuffix = hasArch
      ? `；已归档会话分支清理 ${arch.reclaimed || 0} 项（恢复包 ${arch.recoverySaved || 0}），保留 ${arch.kept || 0} 项${arch.blocked ? `，阻断 ${arch.blocked} 项` : ''}${archDevices.length ? `［${archDevices.join('；')}］` : ''}`
      : '';
    wakeReasons.push(`每日 09:00 摘要（24h 回收 ${report.daily24hReclaimed || 0} 项，长期脏分支积压 ${report.totals?.staleDirtyBacklog || 0} 项${archSuffix}）`);
  }

  return {
    needsModelWake: wakeReasons.length > 0,
    wakeReasons,
    alertSignature,
    alertTriggered,
    recentAlerts,
    suppressedDuplicateAlert: isDuplicateWithinCooldown,
    briefingTriggered: inBriefWindow && hasDailySignal,
    today,
  };
}

function maybeSelfHealCindy(config, meta, nowMs) {
  if (process.platform !== 'darwin') return null;
  const ps = spawnSync('pgrep', ['-x', 'Cindy'], { encoding: 'utf8', timeout: 5_000 });
  if (ps.status === 0) {
    meta.cindyDownSinceMs = null;
    return { running: true, healed: false };
  }
  if (!meta.cindyDownSinceMs) meta.cindyDownSinceMs = nowMs;
  const downMinutes = (nowMs - meta.cindyDownSinceMs) / 60_000;
  if (downMinutes >= 60) {
    spawnSync('open', ['-gj', '-a', 'Cindy'], { timeout: 10_000 });
    return { running: false, healed: true, downMinutes: Math.round(downMinutes) };
  }
  return { running: false, healed: false, downMinutes: Math.round(downMinutes) };
}

/**
 * 中枢查 PR 状态（给会话归档用）：MERGED / CLOSED / OPEN，查不到或编号是 issue 时为 UNKNOWN。
 * 只缓存 MERGED（合并后不会再变）；CLOSED 可能被重新打开，和 archive-gate 一样每次现查。
 */
export function buildPrStateResolver({ lookupNumber = lookupNumberPrs, cwd = TOOL_ROOT } = {}) {
  const merged = new Set();
  return function prStateOf(slug, number) {
    const key = `${String(slug).toLowerCase()}#${number}`;
    if (merged.has(key)) return 'MERGED';
    const res = lookupNumber(cwd, `https://github.com/${slug}`, number);
    const state = res?.ok && res.kind === 'pr' ? res.prs?.find((p) => p.number === number)?.state : null;
    if (state === 'MERGED') merged.add(key);
    return ['MERGED', 'CLOSED', 'OPEN'].includes(state) ? state : 'UNKNOWN';
  };
}

/** 归档目标写法：中枢本机用 local::<id>，别的电脑用 <Cindy 设备 id>::<id>；没配设备 id 的电脑不出名单。 */
export function toArchiveTarget(dev, selfId, sessionId) {
  if (dev.id === selfId) return `local::${sessionId}`;
  return dev.cindyDeviceId ? `${dev.cindyDeviceId}::${sessionId}` : null;
}

/** 按 archive-gate 的同一规则判一个会话（纯函数，PR 状态由调用方给）。盯梢退役判定只在盯梢所在电脑做，这里不判。 */
export function toSessionArchiveDecision(fact, prStateOf, nowMs, policy) {
  if (!fact?.session) return { archive: false, reason: '会话不存在' };
  const kind = toSessionKind({ session: fact.session, origin: fact.origin, watchLead: false });
  const prStates = kind === 'user' ? [] : (fact.prRefs || []).map((p) => ({
    slug: p.slug, number: p.number, state: p.slug ? prStateOf(p.slug, p.number) : 'UNKNOWN',
  }));
  const decision = toGateDecision({
    session: fact.session,
    kind,
    prStates,
    botLinked: Boolean(fact.botLinked),
    scheduleBound: fact.scheduleBound,
    workerBusy: fact.workerStatus === 'running',
    scheduledRun: fact.scheduledRun,
    closeout: fact.closeout,
    lead: fact.lead,
    policy,
    nowMs,
  });
  return { ...decision, prStates };
}

/**
 * 会话结束后满足清理条件的对象可以提名关联会话。Cindy 托管工作树始终由 Cindy 回收。
 * 占着这个对象的会话必须全部能归档才列入名单——只归档一部分放不出工作树，就一个都不动。
 */
export function toArchiveCandidates({ dev, selfId, candidate, prLookup, sessionFacts = {}, prStateOf, policy, archivePolicy, nowMs }) {
  const ids = candidate.activeSessionIds || [];
  if (!ids.length || !candidate.sessionEvidence?.ok || !candidate.sessionEvidence.active) return [];
  if (!canArchiveWorktreeSessions({ ...candidate, prLookup }, policy)) return [];
  const picked = [];
  for (const id of ids) {
    const fact = sessionFacts[id];
    const decision = toSessionArchiveDecision(fact, prStateOf, nowMs, archivePolicy);
    const target = toArchiveTarget(dev, selfId, id);
    if (!decision.archive || !target) return [];
    picked.push({
      device: dev.id,
      target,
      sessionId: id,
      title: String(fact.session.title || '').slice(0, 60),
      reason: decision.reason,
      prStates: decision.prStates,
      repo: candidate.repoName,
      worktreePath: candidate.worktreePath || null,
    });
  }
  return picked;
}

async function runDeviceArchiveGate(dev, selfId, { policy, signal }) {
  const args = ['list', '--json', Buffer.from(JSON.stringify(policy ?? {})).toString('base64url'), '--defer-prs'];
  if (dev.id === selfId) {
    return runAsync(process.execPath, [join(HERE, 'archive-gate.mjs'), ...args], {
      signal, env: { PATH: process.env.PATH },
    });
  }
  if (!dev.agentScript?.endsWith('/lethe-agent.mjs')) throw new Error('未配置 lethe-agent 路径');
  const script = dev.agentScript.replace(/lethe-agent\.mjs$/, 'archive-gate.mjs');
  if (dev.os === 'win32') {
    const command = "node '" + script.replaceAll("'", "''") + "' " + args.join(' ') + '; exit $LASTEXITCODE';
    return runAsync('ssh', [...SSH_COMMON_ARGS, ...SSH_ARCHIVE_ARGS, dev.scpHost, command], { signal });
  }
  const quoted = "'" + script.replaceAll("'", "'\\''") + "'";
  return runMacSsh(dev, 'node ' + quoted + ' ' + args.join(' '), undefined, signal);
}

function parseDeviceArchiveEvidence(stdout) {
  let response;
  try { response = JSON.parse(stdout); } catch { throw new Error('归档判断输出不是有效 JSON'); }
  if (response?.version !== 2 || !Array.isArray(response.lines) || !Array.isArray(response.pending)) {
    throw new Error('归档判断输出格式不支持');
  }
  const ids = new Set();
  for (const candidate of response.pending) {
    if (!Array.isArray(candidate?.refs) || !candidate.refs.length || candidate.refs.some((ref) =>
      !ref || typeof ref.slug !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(ref.slug) ||
      ref.slug.includes('..') || ref.slug.split('/').includes('.') ||
      !Number.isSafeInteger(ref.number) || ref.number < 1)) throw new Error('待核对 PR 格式不对');
  }
  for (const line of [...response.lines, ...response.pending.map(candidate => candidate.line)]) {
    const match = typeof line === 'string' && /^ARCHIVE_SESSION\|([\w-]{1,80})\|[^|\r\n]*\|[^|\r\n]+$/.exec(line);
    if (!match || match[0] !== line || ids.has(match[1])) throw new Error('归档候选行格式不对或 ID 重复');
    ids.add(match[1]);
  }
  return { lines: response.lines, pending: response.pending };
}

const archivePrKey = ({ slug, number }) => `${slug.toLowerCase()}#${number}`;

async function lookupArchivePr(slug, number, roundSignal) {
  const signal = AbortSignal.any([roundSignal, AbortSignal.timeout(30_000)]);
  const result = await runAsync('gh', ['api', '--hostname', 'github.com', `repos/${slug}/issues/${number}`], {
    signal, env: { PATH: toSweeperPath({ path: process.env.PATH }) },
  });
  return result.ok ? readGitHubNumberedPrState(JSON.parse(result.stdout), number) : 'UNKNOWN';
}

async function resolveArchivePrs(results, remainingMs, lookup) {
  const refs = new Map();
  for (const { pending = [] } of results) {
    for (const candidate of pending) {
      for (const ref of candidate.refs) refs.set(archivePrKey(ref), ref);
    }
  }
  const states = new Map();
  if (!refs.size || remainingMs < 1) return states;
  const signal = AbortSignal.timeout(remainingMs);
  const jobs = refs.entries();
  await Promise.all(Array.from({ length: Math.min(refs.size, 6) }, async () => {
    for (const [key, { slug, number }] of jobs) {
      if (signal.aborted) break;
      try { states.set(key, await lookup(slug, number, signal)); }
      catch { states.set(key, 'UNKNOWN'); }
    }
  }));
  return states;
}

function shouldNoteWindowsArchiveError(stateDir, device, reason, nowMs) {
  const dayMs = 24 * 60 * 60 * 1000;
  const path = join(stateDir, 'archive-list-windows-errors.json');
  const release = acquireHubLock(join(stateDir, 'archive-list-windows-errors.lock'));
  if (!release) return false;
  try {
    const stored = readJsonOr(path, []);
    const recent = Array.isArray(stored) ? stored.filter((item) =>
      Number.isFinite(item?.at) && nowMs - item.at >= 0 && nowMs - item.at < dayMs) : [];
    if (recent.some((item) => item.device === device && item.reason === reason)) return false;
    atomicWriteJson(path, [...recent, { device, reason, at: nowMs }]);
    return true;
  } finally {
    release();
  }
}

/** Hourly precheck. Devices enforce local protections; the hub checks their pending PRs. */
export async function runArchiveList({ config, nowMs = Date.now(), adapters = {} } = {}) {
  const selfId = adapters.selfId || detectSelfDeviceId();
  const runGate = adapters.runGate || runDeviceArchiveGate;
  const roundBudgetMs = config.deviceStepTimeoutMs ?? 240_000;
  const timeoutMs = Math.min(config.archiveDeviceTimeoutMs ?? 60_000, roundBudgetMs);
  if (!Number.isSafeInteger(roundBudgetMs) || roundBudgetMs > 2_147_483_647 || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error('归档检查超时配置无效');
  }
  const startedAt = performance.now();
  const results = await Promise.all((config.workstations || []).map(async (dev) => {
    if (!/^[\w-]+$/.test(dev.id) || (dev.id !== selfId && !/^[\w-]+$/.test(dev.cindyDeviceId ?? ''))) {
      return { dev, reason: '设备 ID 未配置或格式不对' };
    }
    const controller = new AbortController();
    const timeoutError = new Error('归档判断超时（' + timeoutMs + ' ms）');
    let timer;
    try {
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(timeoutError);
          controller.abort();
        }, timeoutMs);
      });
      const result = await Promise.race([runGate(dev, selfId, { policy: config.archivePolicy, signal: controller.signal }), deadline]);
      if (result.timedOut) throw timeoutError;
      if (!result.ok) throw new Error(result.stderr?.trim() || '归档判断退出码 ' + result.status);
      return { dev, ...parseDeviceArchiveEvidence(result.stdout) };
    } catch (error) {
      return { dev, reason: String(error?.message || error).replace(/\s+/g, ' ').slice(0, 180).trim() || '归档判断失败' };
    } finally {
      clearTimeout(timer);
    }
  }));
  const prStates = await resolveArchivePrs(results, Math.floor(roundBudgetMs - (performance.now() - startedAt)),
    adapters.lookupArchivePr || lookupArchivePr);
  const lines = [];
  const notes = [];
  for (const { dev, lines: candidates, pending, reason } of results) {
    if (reason) {
      let note = true;
      if (dev.os === 'win32') {
        try { note = shouldNoteWindowsArchiveError(config.stateDir, dev.id, reason, nowMs); }
        catch (error) { notes.push('Windows 归档检查错误记录写入失败：' + error.message); }
      }
      if (note) notes.push(dev.id + ' 会话归档检查失败：' + reason);
      continue;
    }
    let unknown = 0;
    for (const candidate of pending) {
      const states = candidate.refs.map(ref => prStates.get(archivePrKey(ref)));
      if (states.every(state => state === 'MERGED' || state === 'CLOSED')) candidates.push(candidate.line);
      else if (states.some(state => !['MERGED', 'CLOSED', 'OPEN'].includes(state))) unknown += 1;
    }
    if (unknown) notes.push(`${dev.id} 有 ${unknown} 个候选会话的 PR 状态读不到`);
    if (dev.id === selfId && candidates.length) {
      try { recordLocalArchiveCandidates(config.stateDir, candidates, nowMs, { hourly: true }); }
      catch (error) { notes.push('本机会话候选登记失败：' + error.message); }
    }
    for (const candidate of candidates) {
      const [, id, title, reason] = candidate.split('|');
      const target = dev.id === selfId ? id : dev.cindyDeviceId + '::' + id;
      lines.push(['ARCHIVE_SESSION', target, dev.id, title, reason].join('|'));
    }
  }
  return { exitCode: lines.length ? 0 : 2, lines, notes };
}

export async function runFleetSweeper({
  mode = 'preview',
  configPath = DEFAULT_CONFIG_PATH,
  configOverride,
  daemon = false,
  selfHealCindy = false,
  fetchOrigin = true,
  skipCloud = false,
  onlyDevice = null,
  nowMs = Date.now(),
  adapters = {},
} = {}) {
  const config = configOverride || loadFleetConfig(configPath);
  const stateDir = config.stateDir;
  mkdirSync(stateDir, { recursive: true });
  const lockFile = join(stateDir, 'fleet-sweeper.lock');
  const reportFile = join(stateDir, 'last_fleet_report.json');
  const metaFile = join(stateDir, 'fleet-meta.json');
  const briefingFile = join(stateDir, 'pending_briefing.json');

  const release = acquireHubLock(lockFile);
  if (!release) {
    return { status: 'SKIPPED_LOCKED', needsModelWake: false, wakeReasons: [] };
  }

  try {
    const prevReport = readJsonOr(reportFile, null);
    const meta = readJsonOr(metaFile, { blockedStreaks: {}, lastBriefingDay: null, cindyDownSinceMs: null });

    // launchd 守护模式的冷却护栏：若 Cindy 定时任务 25 分钟内刚跑过（OK 或 ATTENTION 均属已完成巡检），毫秒退出不双跑
    if (daemon && prevReport?.timestamp && (prevReport.status === 'OK' || prevReport.status === 'ATTENTION')) {
      const ageMin = (nowMs - Date.parse(prevReport.timestamp)) / 60_000;
      if (ageMin >= 0 && ageMin < (config.daemonCooldownMinutes ?? 25)) {
        return {
          status: 'SKIPPED_RECENT',
          ageMinutes: Math.round(ageMin),
          needsModelWake: false,
          wakeReasons: [],
        };
      }
    }

    const selfId = adapters.selfId || detectSelfDeviceId();
    const targets = (config.workstations || []).filter((d) => !onlyDevice || d.id === onlyDevice);
    const collectFn = adapters.collectDevice || collectDeviceInventory;
    const executeFn = adapters.executeDevice || executeDevicePlan;
    const resolvePr = adapters.resolvePr || buildCentralPrResolver();
    const prStateOf = adapters.prStateOf || buildPrStateResolver();
    const cloudFn = adapters.runCloud || runCloudTmpReclaim;
    const sessionsToArchive = [];
    // 按「PR 已关闭」判回收的对象：执行前重新查一次（关闭的 PR 可以被重新打开）
    const closedCandidates = new Map();

    const onlineDevices = [];
    const offlineDevices = [];
    const deviceReports = {};
    const alerts = [];
    const errors = [];
    const nextBlockedStreaks = {};
    const nextShallowUnproven = {};
    const reportedShallowLimits = new Set(meta.reportedShallowLimits ?? []);
    const staleDirtyThresholdHours = (config.thresholds?.staleDirtyBacklogDays ?? 7) * 24;

    let totalReclaimed = 0;
    let totalPlanned = 0;
    let totalKept = 0;
    let totalBlocked = 0;
    let totalFailed = 0;
    let totalPersistentBlocked = 0;
    let totalStaleDirtyBacklog = 0;
    const totalArchivedSession = {
      planned: 0,
      plannedDirect: 0,
      plannedPreserve: 0,
      reclaimed: 0,
      directDeleted: 0,
      recoverySaved: 0,
      kept: 0,
      blocked: 0,
      unownedBranches: 0,
    };
    const bumpReason = (bag, reason) => {
      const key = String(reason || '其他');
      bag[key] = (bag[key] || 0) + 1;
    };

    // Phase 1: 并发采集全设备只读快照
    const collected = await Promise.all(
      targets.map(async (dev) => ({
        dev,
        res: await collectFn(dev, selfId, { fetchOrigin, timeout: config.deviceStepTimeoutMs ?? 90_000 }),
      })),
    );

    // Phase 2: 中心 GitHub App 裁决 + 磁盘告警检查 + 生成各机执行计划
    const plansByDevice = new Map();
    for (const { dev, res } of collected) {
      if (!res.online) {
        offlineDevices.push({ id: dev.id, reason: res.error || 'offline' });
        deviceReports[dev.id] = { online: false, reason: res.error || 'offline' };
        continue;
      }
      onlineDevices.push(dev.id);
      if (res.missingAgent || !res.inventory) {
        errors.push(`${dev.id}: ${res.error || 'missing inventory'}`);
        deviceReports[dev.id] = { online: true, error: res.error };
        continue;
      }

      const inv = res.inventory;
      const minFreeGb = dev.minFreeGb ?? config.thresholds?.defaultMinFreeGb ?? 30;
      const maxRecGb = config.thresholds?.maxRecoveryGb ?? 1.8;
      if (inv.freeBytes !== null && inv.freeBytes < minFreeGb * GB) {
        alerts.push(`${dev.id} 剩余磁盘 ${(inv.freeBytes / GB).toFixed(1)} GB 低于阈值 ${minFreeGb} GB`);
      }
      if ((inv.recoveryBytes || 0) > maxRecGb * GB) {
        alerts.push(`${dev.id} 恢复回收区 ${(inv.recoveryBytes / GB).toFixed(2)} GB 超过上限 ${maxRecGb} GB`);
      }
      if (inv.sessionHealth && !inv.sessionHealth.ok) {
        alerts.push(`${dev.id} Cindy 会话库核验异常: ${inv.sessionHealth.reason}`);
      }

      const actions = [];
      const kept = [];
      const blocked = [];
      const shallowUnproven = [];
      const archivedSession = {
        planned: 0,
        plannedDirect: 0,
        plannedPreserve: 0,
        reclaimed: 0,
        directDeleted: 0,
        recoverySaved: 0,
        kept: 0,
        blocked: 0,
        unownedBranches: 0,
        keptByReason: {},
        blockedByReason: {},
      };

      for (const cand of inv.candidates || []) {
        const prLookup = resolvePr(cand);
        const verdict = evaluateSafetyGates({ ...cand, prLookup }, config.policy);
        if (verdict.decision === 'reclaim') {
          if (verdict.pathKind === 'PR_CLOSED') closedCandidates.set(`${dev.id}:${cand.id}`, cand);
          const isArchived = verdict.pathKind === 'ARCHIVED_SESSION';
          if (isArchived) {
            archivedSession.planned += 1;
            if (verdict.skipRecovery) archivedSession.plannedDirect += 1;
            else archivedSession.plannedPreserve += 1;
          }
          actions.push({
            id: cand.id,
            repoRoot: cand.repoRoot,
            repoName: cand.repoName,
            commonDir: cand.commonDir,
            defaultBranch: cand.defaultBranch,
            branch: cand.branch,
            headOid: cand.headOid,
            worktreePath: cand.worktreePath,
            action: verdict.action,
            pathKind: verdict.pathKind,
            ...(isArchived ? { skipRecovery: Boolean(verdict.skipRecovery), archivedSession: true } : {}),
            ...(verdict.allowCindyManaged ? { allowCindyManaged: true } : {}),
            ...(verdict.untrackedOnly ? { untrackedOnly: true, preserveRecovery: true, untrackedCount: cand.untrackedCount ?? 0 } : {}),
            ...(verdict.preserveRecovery ? { preserveRecovery: true } : {}),
            reasons: verdict.reasons,
          });
        } else if (verdict.decision === 'blocked') {
          const streakKey = `${dev.id}:${cand.id}`;
          const streak = (meta.blockedStreaks?.[streakKey] || 0) + 1;
          nextBlockedStreaks[streakKey] = streak;
          if (streak >= (config.consecutiveBlockAlertThreshold ?? 3)) totalPersistentBlocked += 1;
          if (verdict.archivedSession) {
            archivedSession.blocked += 1;
            bumpReason(archivedSession.blockedByReason, verdict.reasons[0] || '阻断');
          }
          blocked.push({ id: cand.id, repo: cand.repoName, branch: cand.branch, worktreePath: cand.worktreePath, reasons: verdict.reasons, streak });
        } else {
          if (cand.equivalence?.kind === 'shallow-unproven' && verdict.reasons.includes(cand.equivalence.reason)) {
            const key = cand.equivalence.limitReached
              ? `${dev.id}:shallow-limit:${cand.commonDir ?? cand.repoRoot}`
              : `${dev.id}:${cand.id}:${cand.headOid}`;
            if (!reportedShallowLimits.has(key) && !nextShallowUnproven[key] && !meta.shallowUnproven?.[key]) {
              shallowUnproven.push({ id: cand.id, repo: cand.repoName, branch: cand.branch, reason: cand.equivalence.reason });
            }
            if (cand.equivalence.limitReached) reportedShallowLimits.add(key);
            else nextShallowUnproven[key] = true;
          }
          if (cand.dirty && (cand.idleHours || 0) >= staleDirtyThresholdHours) totalStaleDirtyBacklog += 1;
          if (verdict.archivedSession) {
            archivedSession.kept += 1;
            bumpReason(archivedSession.keptByReason, verdict.reasons[0] || '保留');
          } else if (cand.kind === 'branch' && cand.archivedSessionOwnership?.ok && !cand.archivedSessionOwnership.matched
              && (!prLookup || (prLookup.ok && !prLookup.open && !prLookup.state))) {
            archivedSession.unownedBranches += 1;
          }
          const keptReasons = Array.isArray(verdict.reasons) ? verdict.reasons.map((r) => String(r || '').trim()).filter(Boolean) : [];
          kept.push({
            id: cand.id,
            kind: cand.kind,
            repo: cand.repoName,
            branch: cand.branch ?? null,
            worktreePath: cand.worktreePath ?? null,
            reasons: keptReasons.length ? keptReasons : ['保留（未提供具体原因）'],
          });
        }
        if (verdict.decision !== 'reclaim') {
          for (const item of toArchiveCandidates({ dev, selfId, candidate: cand, prLookup, sessionFacts: inv.sessionFacts, prStateOf,
            policy: config.policy, archivePolicy: config.archivePolicy, nowMs })) {
            if (!sessionsToArchive.some((s) => s.target === item.target)) sessionsToArchive.push(item);
          }
        }
      }

      totalPlanned += actions.length;
      totalKept += kept.length;
      totalBlocked += blocked.length;
      const pruneExpiredRecovery = (inv.expiredRecoveryCount || 0) > 0;
      plansByDevice.set(dev.id, { dev, plan: { generatedAt: new Date(nowMs).toISOString(), deviceId: dev.id, actions, pruneExpiredRecovery }, kept, blocked, shallowUnproven, archivedSession, inv });
    }

    // Phase 3: 分发本机原子执行（含无待删动作但存在过期 30 天存证的机器）+ praise-cloud 孤儿 /tmp 清理
    // 执行前用不带缓存的新查询复核「PR 已关闭」的对象，已重新打开或查不到的这一轮不删。
    const recheckPr = mode === 'tick' && closedCandidates.size ? (adapters.recheckPr || buildCentralPrResolver()) : null;
    for (const [devId, entry] of plansByDevice.entries()) {
      const { dev, plan, kept, blocked, shallowUnproven, archivedSession, inv } = entry;
      if (recheckPr) {
        plan.actions = plan.actions.filter((action) => {
          const cand = closedCandidates.get(`${devId}:${action.id}`);
          if (!cand) return true;
          const fresh = recheckPr(cand);
          if (fresh?.ok && !fresh.open && fresh.state === 'CLOSED') return true;
          kept.push({
            id: cand.id,
            kind: cand.kind,
            repo: cand.repoName,
            branch: cand.branch ?? null,
            worktreePath: cand.worktreePath ?? null,
            reasons: ['执行前复核：PR 已不是关闭状态或查不到，本轮不删'],
          });
          totalPlanned -= 1;
          totalKept += 1;
          return false;
        });
      }
      let execRes = { ok: true, reclaimed: 0, driftSkipped: 0, failed: 0, expiredRecoveryPruned: 0, results: [] };
      if (mode === 'tick' && (plan.actions.length > 0 || plan.pruneExpiredRecovery)) {
        execRes = await executeFn(dev, selfId, plan, { dryRun: false, timeout: config.deviceStepTimeoutMs ?? 90_000 });
        if (!execRes.ok) errors.push(`${devId} 执行失败: ${execRes.error || `${execRes.failed} 项失败`}`);
      }
      for (const r of execRes.results || []) {
        if (r.pathKind !== 'ARCHIVED_SESSION') continue;
        if (r.outcome === 'reclaimed') {
          archivedSession.reclaimed += 1;
          if (r.savedRecovery || (!r.skipRecovery && r.receiptPath)) archivedSession.recoverySaved += 1;
          else archivedSession.directDeleted += 1;
        } else if (r.outcome === 'drift-skipped' || r.outcome === 'skipped') {
          archivedSession.kept += 1;
          bumpReason(archivedSession.keptByReason, r.reason || '执行前复核跳过');
        }
      }
      totalArchivedSession.planned += archivedSession.planned;
      totalArchivedSession.plannedDirect += archivedSession.plannedDirect;
      totalArchivedSession.plannedPreserve += archivedSession.plannedPreserve;
      totalArchivedSession.reclaimed += archivedSession.reclaimed;
      totalArchivedSession.directDeleted += archivedSession.directDeleted;
      totalArchivedSession.recoverySaved += archivedSession.recoverySaved;
      totalArchivedSession.kept += archivedSession.kept;
      totalArchivedSession.blocked += archivedSession.blocked;
      totalArchivedSession.unownedBranches += archivedSession.unownedBranches;
      totalReclaimed += execRes.reclaimed || 0;
      totalFailed += execRes.failed || 0;
      deviceReports[devId] = {
        online: true,
        freeGb: inv.freeBytes !== null ? Number((inv.freeBytes / GB).toFixed(1)) : null,
        recoveryMb: Number(((inv.recoveryBytes || 0) / (1024 ** 2)).toFixed(1)),
        repoCount: inv.repoCount,
        planned: plan.actions.length,
        reclaimed: execRes.reclaimed || 0,
        driftSkipped: execRes.driftSkipped || 0,
        failed: execRes.failed || 0,
        kept: kept.length,
        blocked: blocked.length,
        archivedSession,
        actions: plan.actions,
        execResults: execRes.results || [],
        keptDetails: kept,
        blockedDetails: blocked.slice(0, 20),
        shallowUnproven,
        inventoryErrors: (inv.errors || []).slice(0, 10),
      };
    }

    let cloudReport = null;
    if (!skipCloud && config.cloudCleaner && (!onlyDevice || onlyDevice === config.cloudCleaner.id)) {
      cloudReport = cloudFn({
        sshHost: config.cloudCleaner.sshHost,
        maxAgeHours: config.cloudCleaner.maxAgeHours ?? 24,
        lockPath: config.cloudCleaner.lockPath || '/tmp/cloud-pr-test.lock',
        dryRun: mode !== 'tick',
      });
      if (!cloudReport.ok) {
        errors.push(`praise-cloud /tmp 巡检失败: ${cloudReport.reason}`);
      } else {
        const minCloudGb = config.cloudCleaner.minFreeGb ?? 8;
        if (cloudReport.freeBytes !== null && cloudReport.freeBytes < minCloudGb * GB) {
          alerts.push(`praise-cloud /tmp 剩余 ${(cloudReport.freeBytes / GB).toFixed(1)} GB 低于阈值 ${minCloudGb} GB`);
        }
        if (mode === 'tick') totalReclaimed += (cloudReport.removed || []).length;
      }
    }

    const cindyWatch = daemon && selfHealCindy ? maybeSelfHealCindy(config, meta, nowMs) : null;
    if (cindyWatch && !cindyWatch.running && cindyWatch.healed) {
      alerts.push(`m4-pro Cindy 桌面端离线 ${cindyWatch.downMinutes} 分钟，launchd 已触发自愈拉起`);
    }

    // 统计近 24 小时历史累计回收数
    const histFile = join(stateDir, `sweeper-history-${new Date(nowMs).toISOString().slice(0, 7)}.jsonl`);
    let daily24hReclaimed = totalReclaimed;
    if (existsSync(histFile)) {
      const cutoff24h = nowMs - 86_400_000;
      for (const line of readFileSync(histFile, 'utf8').split(/\r?\n/).filter(Boolean)) {
        try {
          const item = JSON.parse(line);
          if (Date.parse(item.timestamp) >= cutoff24h) daily24hReclaimed += Number(item.reclaimed || 0);
        } catch {}
      }
    }

    const status = errors.length > 0 || totalFailed > 0
      ? 'ERROR'
      : alerts.length > 0 || totalPersistentBlocked > 0
        ? 'ATTENTION'
        : 'OK';

    let observedSessionArchives = [];
    let archiveObservationError = null;
    try {
      observedSessionArchives = readObservedLocalArchives(stateDir, Date.parse(prevReport?.timestamp || '') || nowMs - 86_400_000, nowMs);
    } catch (error) { archiveObservationError = error.message; }
    const archivedSessionSummary = formatArchivedSessionSummary(deviceReports);
    const archivedSessionByDevice = Object.fromEntries(
      Object.entries(deviceReports)
        .filter(([, d]) => d.online && d.archivedSession)
        .map(([id, d]) => [id, d.archivedSession]),
    );
    const report = {
      status,
      mode,
      timestamp: new Date(nowMs).toISOString(),
      hubDevice: selfId,
      onlineDevices,
      offlineDevices,
      totals: {
        planned: totalPlanned,
        reclaimed: totalReclaimed,
        kept: totalKept,
        blocked: totalBlocked,
        persistentBlocked: totalPersistentBlocked,
        failed: totalFailed,
        staleDirtyBacklog: totalStaleDirtyBacklog,
        sessionsToArchive: sessionsToArchive.length,
        archivedSession: totalArchivedSession,
      },
      daily24hReclaimed,
      alerts,
      errors,
      devices: deviceReports,
      archivedSessionSummary,
      cloud: cloudReport,
      cindyWatch,
      // 只因会话没归档才删不掉的工作树对应的会话名单；供巡检诊断。每小时的 archive-list 自行发现归档候选。
      sessionsToArchive,
      observedSessionArchives,
      ...(archiveObservationError ? { archiveObservationError } : {}),
    };

    const automationGuards = runAutomationGuards({
      config, stateDir, nowMs, write: mode === 'tick', guards: adapters.automationGuards, prevErrorStreak: Number(meta.guardErrorStreak) || 0,
    });
    if (automationGuards) report.automationGuards = automationGuards;

    const wake = evaluateWakeDecision(report, meta, new Date(nowMs), config);
    report.needsModelWake = wake.needsModelWake;
    report.wakeReasons = wake.wakeReasons;

    if (mode === 'tick') {
      atomicWriteJson(reportFile, report);
      meta.blockedStreaks = nextBlockedStreaks;
      meta.shallowUnproven = nextShallowUnproven;
      meta.reportedShallowLimits = [...reportedShallowLimits];
      meta.recentAlerts = wake.recentAlerts;
      if (!wake.alertSignature) {
        meta.lastAlertSignature = null;
        meta.lastAlertAtMs = null;
      } else if (wake.alertTriggered) {
        meta.lastAlertSignature = wake.alertSignature;
        meta.lastAlertAtMs = nowMs;
      }
      if (wake.briefingTriggered) meta.lastBriefingDay = wake.today;
      if (automationGuards) meta.guardErrorStreak = automationGuards.errorStreak;
      atomicWriteJson(metaFile, meta);
      appendFileSync(histFile, `${JSON.stringify({
        timestamp: report.timestamp,
        status: report.status,
        reclaimed: totalReclaimed,
        archivedSessionReclaimed: totalArchivedSession.reclaimed,
        archivedSessionRecoverySaved: totalArchivedSession.recoverySaved,
        failed: totalFailed,
        alerts: alerts.length,
        online: onlineDevices,
        offline: offlineDevices.map((o) => o.id),
      })}\n`, 'utf8');
      if (wake.needsModelWake) {
        atomicWriteJson(briefingFile, {
          timestamp: report.timestamp,
          status: report.status,
          wakeReasons: wake.wakeReasons,
          alerts,
          errors,
          totals: report.totals,
          daily24hReclaimed,
          offlineDevices,
          cloud: cloudReport,
          archivedSessionByDevice,
          archivedSessionSummary,
          ...(automationGuards ? { automationGuards } : {}),
        });
      }
    }

    return report;
  } finally {
    release();
  }
}

async function main() {
  process.env.PATH = toSweeperPath({ path: process.env.PATH });
  const argv = process.argv.slice(2);
  const cmd = argv[0] || 'preview';
  const getArg = (flag) => {
    const idx = argv.indexOf(flag);
    return idx >= 0 && argv[idx + 1] ? argv[idx + 1] : null;
  };
  const configPath = getArg('--config') || DEFAULT_CONFIG_PATH;

  if (cmd === 'status') {
    const config = loadFleetConfig(configPath);
    const report = readJsonOr(join(config.stateDir, 'last_fleet_report.json'), { status: 'NEVER_RUN' });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }

  if (cmd === 'archive-list') {
    const res = await runArchiveList({ config: loadFleetConfig(configPath) });
    for (const line of res.lines) process.stdout.write(`${line}\n`);
    for (const note of res.notes) process.stderr.write(`ARCHIVE_LIST|${note}\n`);
    process.exitCode = res.exitCode;
    return;
  }

  const report = await runFleetSweeper({
    mode: cmd === 'tick' ? 'tick' : 'preview',
    configPath,
    daemon: argv.includes('--daemon'),
    selfHealCindy: argv.includes('--self-heal-cindy'),
    fetchOrigin: !argv.includes('--no-fetch'),
    skipCloud: argv.includes('--skip-cloud'),
    onlyDevice: getArg('--only'),
  });
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (report.status === 'ERROR') process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    process.stderr.write(`${err.message || err}\n`);
    process.exit(1);
  });
}
