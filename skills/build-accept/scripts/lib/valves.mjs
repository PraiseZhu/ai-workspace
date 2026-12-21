// @ts-check
// valves.mjs — 看板派单的 6 个自动阀门 + GitHub 额度阀门（纯函数判据 + 采集函数）。
// 阈值集中放在 VALVE_THRESHOLDS；机器余量函数导出供 原技能仓 #148 复用。
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import { matchGlob } from '../../../approve-exec/scripts/lib/pr-checks.mjs';
import { parseIssueRef } from '../../../approve-exec/scripts/lib/issue.mjs';
import { authorAllowed, ghAuthors, readComments, readRoot } from '../../../approve-exec/scripts/lib/github.mjs';
import { baseAllowed } from '../../../approve-exec/scripts/charter.mjs';
import { isBuildPreMergeNonMivoRepo, isMivoAutoQueued, MIVO_REPOS, mergeRoute } from '../../../approve-exec/scripts/lib/reconcile-rules.mjs';
import { parseEvents } from '../../../approve-exec/scripts/event.mjs';
import { history } from '../accept.mjs';

function loadLocalValues() {
  const p = process.env.AI_WORKSPACE_LOCAL_VALUES || join(homedir(), ".config", "ai-workspace", "local-values.json");
  try {
    const parsed = JSON.parse(readFileSync(p, "utf8"));
    if (parsed && typeof parsed === "object") return parsed;
  } catch {}
  return {};
}
function resolveDeviceId(envKey, localKeys, fallback = '') {
  const fromEnv = String(process.env[envKey] || '').trim();
  if (fromEnv) return fromEnv;
  const devs = loadLocalValues().device_ids ?? {};
  for (const k of localKeys) {
    const v = String(devs[k] || '').trim();
    if (v) return v;
  }
  return String(fallback || '').trim();
}
export const M3_MAX_DEVICE_ID = resolveDeviceId('BUILD_ACCEPT_M3_MAX_DEVICE_ID', ['m3max', 'm3-max']);
export const M4_PRO_DEVICE_ID = resolveDeviceId('BUILD_ACCEPT_M4_PRO_DEVICE_ID', ['m4-pro', 'm4pro']);
export const GOOGLE_CLOUD_DEVICE_ID = resolveDeviceId('BUILD_ACCEPT_GOOGLE_CLOUD_DEVICE_ID', ['google-cloud', 'google_cloud']);

// 保留只读报告 API，实际阀门计数不再使用子 PR 预审状态。
export function isPreMergeEligible(repo, number, pr = {}, charter = null) {
  const name = String(repo ?? '').toLowerCase();
  const fromBuild = Boolean(charter?.acceptor_session);
  if (fromBuild && charter?.mode === 'direct') return true;
  if (MIVO_REPOS.has(name)) return !isMivoAutoQueued({ repo, number, base: pr.base?.ref, body: pr.body, author: pr.user?.login });
  if (isBuildPreMergeNonMivoRepo(name)) return true;
  if (mergeRoute(name) === 'self') return fromBuild && (!charter.merge?.auto_request || !baseAllowed(charter, pr.base?.ref ?? null));
  return fromBuild;
}

/** 全部阀门起步阈值（集中配置，跑满一周后按实测调整）。 */
export const VALVE_THRESHOLDS = Object.freeze({
  repoMergeQueue: Object.freeze({
    maxOpenNonDraftPrs: 5,
  }),
  praiseCloudSessions: Object.freeze({
    maxSessions: 35,
  }),
  opusQuota: Object.freeze({
    minRemainingPercent: 20,
  }),
  machineHeadroom: Object.freeze({
    m3maxMinFreeMemPercent: 15,
    m3maxMaxLoad1m: 12,
    m4proMinFreeMemPercent: 30,
  }),
  buildPendingAccept: Object.freeze({
    maxPending: 5,
  }),
  githubRateLimit: Object.freeze({
    minRemainingPercent: 20,
  }),
});

const TIER_WEIGHT = Object.freeze({
  max_20x: 20,
  max_5x: 5,
  pro: 1,
});

const CLAUDE_BIN_RE = /\/claude-code\/[^\s/]+\/claude(?:\s|$)/;
const SESSION_FLAG_RE = /--(?:resume|session-id)(?:=|\s+)([^\s]+)/;
const MEM_FREE_PCT_RE = /System-wide memory free percentage:\s*(\d+(?:\.\d+)?)%/i;
const LOADAVG_RE = /\{\s*(\d+(?:\.\d+)?)\s+\d+(?:\.\d+)?\s+\d+(?:\.\d+)?\s*\}/;
const PREMERGE_REQ_RE = /^\[批准执行\] 合并前验收请求(?=$|\s)/;
const PREMERGE_VERDICT_RE = /^\[BUILD\] 合并前验收(?:通过|不通过)(?=$|\s)/;
const SHA40_RE = /\b[0-9a-f]{40}\b/gi;
const BUILD_LOGIN = 'praisebuild[bot]';

const round1 = (n) => Math.round(n * 10) / 10;
const isFiniteNonNeg = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;

function disabledResult(id, name, scope, reason) {
  const detail = reason ? `（${reason}）` : '';
  return {
    id,
    name,
    scope,
    enabled: false,
    open: true,
    unknown: false,
    reason: `${id} 未启用${detail}`,
  };
}

function unknownResult(id, name, scope, detail, extra = {}) {
  return {
    id,
    name,
    scope,
    enabled: true,
    open: false,
    unknown: true,
    reason: detail ? `${id}_unknown: ${detail}` : `${id}_unknown`,
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// 阀门①：同一仓等着进 main 的非草稿 PR（只挡这个仓）
// ---------------------------------------------------------------------------

export function checkRepoMergeQueueValve(
  snapshot,
  thresholds = VALVE_THRESHOLDS.repoMergeQueue,
) {
  const id = 'repo_merge_queue';
  const name = '同仓合并口';
  const repo = snapshot?.repo ?? null;
  if (snapshot?.enabled === false) {
    return { ...disabledResult(id, name, 'repo', snapshot.reason), repo };
  }
  if (!snapshot || snapshot.ok === false || !isFiniteNonNeg(snapshot.openNonDraftToMainCount)) {
    return unknownResult(id, name, 'repo', snapshot?.error ?? '缺少非草稿 PR 计数', { repo });
  }
  const count = snapshot.openNonDraftToMainCount;
  const max = thresholds.maxOpenNonDraftPrs;
  const open = count <= max;
  return {
    id,
    name,
    scope: 'repo',
    repo,
    enabled: true,
    open,
    unknown: false,
    reason: `${repo ?? '目标仓'} 等进 main 的非草稿 PR 为 ${count} 个（阈值 ≤ ${max}）`,
    metrics: { count, max },
  };
}

export function collectRepoMergeQueue(gh, repo, options = undefined) {
  const allowedAuthors = options && typeof options === 'object'
    && !(options instanceof Set)
    && !Array.isArray(options)
    && Object.hasOwn(options, 'allowedAuthors')
    ? options.allowedAuthors
    : options !== undefined
      ? options
    : new Set([...ghAuthors(gh)].filter((author) => author !== 'praisebuild[bot]'));
  const authors = allowedAuthors instanceof Set || Array.isArray(allowedAuthors)
    ? new Set([...allowedAuthors].map((a) => String(a).toLowerCase()))
    : allowedAuthors;
  try {
    const prs = [];
    for (let page = 1; page <= 10; page++) {
      const batch = gh(['api', `repos/${repo}/pulls?state=open&base=main&per_page=100&page=${page}`]);
      if (!Array.isArray(batch)) {
        return { ok: false, repo, error: 'pulls API 返回的不是数组' };
      }
      prs.push(...batch);
      if (batch.length < 100) break;
    }
    const nonDraft = prs.filter((pr) => !pr?.draft && (!pr?.user || authorAllowed(pr?.user, authors)));
    return {
      ok: true,
      repo,
      openNonDraftToMainCount: nonDraft.length,
      prNumbers: nonDraft.map((pr) => pr.number),
    };
  } catch (error) {
    return { ok: false, repo, error: error?.message ?? String(error) };
  }
}

// ---------------------------------------------------------------------------
// 阀门②：praise-cloud 上的 Claude 托管会话数
// ---------------------------------------------------------------------------

/** 解析 `ps -eo pid,user,args` 输出，统计 praise-cloud 上 cindy 用户的 Claude 引擎会话数（按会话 ID 去重）。 */
export function parsePraiseCloudClaudeSessions(psOutput) {
  if (typeof psOutput !== 'string') {
    return { ok: false, error: 'ps 输出不是字符串' };
  }
  let sawHeaderOrProc = false;
  const keys = new Set();
  for (const rawLine of psOutput.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^PID\s+USER\b/i.test(line)) {
      sawHeaderOrProc = true;
      continue;
    }
    const match = /^(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!match) continue;
    sawHeaderOrProc = true;
    const [, pid, user, args] = match;
    if (user !== 'cindy') continue;
    if (!CLAUDE_BIN_RE.test(args)) continue;
    const sessionMatch = SESSION_FLAG_RE.exec(args);
    keys.add(sessionMatch ? `session:${sessionMatch[1]}` : `pid:${pid}`);
  }
  if (!sawHeaderOrProc) {
    return { ok: false, error: 'ps 输出为空或不含有效表头/进程行' };
  }
  return { ok: true, count: keys.size, sessions: [...keys].sort() };
}

export function checkPraiseCloudSessionsValve(
  snapshot,
  thresholds = VALVE_THRESHOLDS.praiseCloudSessions,
) {
  const id = 'praise_cloud_sessions';
  const name = 'Claude 托管云主机';
  if (snapshot?.enabled === false) {
    return disabledResult(id, name, 'global', snapshot.reason);
  }
  if (!snapshot || snapshot.ok === false || !isFiniteNonNeg(snapshot.count)) {
    return unknownResult(id, name, 'global', snapshot?.error ?? '缺少 praise-cloud 会话计数');
  }
  const count = snapshot.count;
  const max = thresholds.maxSessions;
  const open = count <= max;
  return {
    id,
    name,
    scope: 'global',
    enabled: true,
    open,
    unknown: false,
    reason: `praise-cloud Claude 会话 ${count} 个（阈值 ≤ ${max}）`,
    metrics: { count, max },
  };
}

export function collectPraiseCloudSessions({
  exec = execFileSync,
  sshHost = 'praise-cloud',
  timeoutMs = 15_000,
} = {}) {
  try {
    const stdout = exec(
      'ssh',
      ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', sshHost, 'ps -eo pid,user,args'],
      { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
    );
    return parsePraiseCloudClaudeSessions(stdout);
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
}

// ---------------------------------------------------------------------------
// 阀门③：Opus 订阅额度（经 Cindy script usage.read 注入，或未启用）
// ---------------------------------------------------------------------------

/** 从 Cindy `usage.get_subscription_usage` 的 accounts 数组计算 Opus 池加权剩余额度百分比。 */
export function computeOpusPoolRemaining(accounts, now = Date.now()) {
  if (!Array.isArray(accounts) || accounts.length === 0) {
    return { ok: false, error: '没有订阅账号数据' };
  }
  let weightedRemainingSum = 0;
  let weightSum = 0;
  const details = [];
  const recentAuthFailureMs = 7 * 24 * 60 * 60 * 1000;
  const unusableStatus = /^(?:paused|suspended|disabled|disconnected|expired|unauthorized|unavailable|signed[_-]?out|logged[_-]?out|revoked|invalid|error|auth[_-]?(?:failed|required)|authentication[_-]?failed)$/i;
  const authOkStatus = /^(?:connected|active|ready|ok|healthy|available|authenticated)$/i;
  const recentFailure = (acc) => {
    if (acc?.paused === true || acc?.isPaused === true) return true;
    for (const key of ['status', 'usageStatus', 'authStatus', 'authenticationStatus']) {
      const value = String(acc?.[key] ?? '').trim();
      if (unusableStatus.test(value)) return true;
      if (key === 'status' && value && value !== 'stale' && !authOkStatus.test(value)) return true;
    }
    if (acc?.authFailed === true || acc?.authenticationFailed === true || acc?.authError === true) return true;
    for (const key of ['lastAuthFailureAt', 'authFailureAt', 'lastAuthErrorAt', 'authErrorAt']) {
      const raw = acc?.[key];
      if (raw === undefined || raw === null || raw === '') continue;
      const ms = typeof raw === 'number' ? raw : Date.parse(String(raw));
      if (Number.isFinite(ms) && ms > 0 && now - ms >= 0 && now - ms <= recentAuthFailureMs) return true;
    }
    return false;
  };
  for (const acc of accounts) {
    const provider = String(acc?.providerId ?? acc?.provider ?? '').toLowerCase();
    if (provider && provider !== 'anthropic') continue;
    if (recentFailure(acc)) continue;
    const windows = Array.isArray(acc?.windows) ? acc.windows : [];
    const relevant = windows.filter((w) => (
      (w?.id === 'five_hour' || w?.id === 'seven_day')
      && typeof w?.usedPercent === 'number'
      && Number.isFinite(w.usedPercent)
    ));
    if (relevant.length === 0) continue;
    const windowRemainings = relevant.map((w) => {
      const resetMs = typeof w.resetsAt === 'number' && Number.isFinite(w.resetsAt) ? w.resetsAt * 1000 : null;
      const effectiveUsed = resetMs !== null && resetMs <= now ? 0 : Math.min(100, Math.max(0, w.usedPercent));
      return 100 - effectiveUsed;
    });
    const remaining = Math.min(...windowRemainings);
    const tier = String(acc?.plan?.tier ?? '').toLowerCase();
    const weight = TIER_WEIGHT[tier] ?? 1;
    weightedRemainingSum += weight * remaining;
    weightSum += weight;
    details.push({
      accountId: acc.accountId ?? null,
      tier: tier || null,
      weight,
      remainingPercent: round1(remaining),
      usageStatus: acc.usageStatus ?? null,
    });
  }
  if (weightSum === 0) {
    return { ok: false, error: '没有可用的 Anthropic 订阅额度窗口' };
  }
  return {
    ok: true,
    remainingPercent: round1(weightedRemainingSum / weightSum),
    accounts: details,
  };
}

export function checkOpusQuotaValve(
  snapshot,
  thresholds = VALVE_THRESHOLDS.opusQuota,
  { now = Date.now() } = {},
) {
  const id = 'opus_quota';
  const name = 'Opus 订阅额度';
  if (snapshot?.enabled === false) {
    return disabledResult(id, name, 'global', snapshot.reason);
  }
  if (!snapshot || snapshot.ok === false) {
    return unknownResult(id, name, 'global', snapshot?.error ?? '缺少 Opus 额度数据');
  }
  let remainingPercent = null;
  let accounts = null;
  if (typeof snapshot.remainingPercent === 'number' && Number.isFinite(snapshot.remainingPercent)) {
    remainingPercent = snapshot.remainingPercent;
  } else if (Array.isArray(snapshot.accounts)) {
    const computed = computeOpusPoolRemaining(snapshot.accounts, now);
    if (!computed.ok) return unknownResult(id, name, 'global', computed.error);
    remainingPercent = computed.remainingPercent;
    accounts = computed.accounts;
  }
  if (remainingPercent === null || remainingPercent < 0 || remainingPercent > 100) {
    return unknownResult(id, name, 'global', 'Opus 剩余额度数值无效');
  }
  const min = thresholds.minRemainingPercent;
  const open = remainingPercent >= min;
  return {
    id,
    name,
    scope: 'global',
    enabled: true,
    open,
    unknown: false,
    reason: `Opus 池剩余额度 ${round1(remainingPercent)}%（阈值 ≥ ${min}%）`,
    metrics: { remainingPercent: round1(remainingPercent), min, ...(accounts ? { accounts } : {}) },
  };
}

// ---------------------------------------------------------------------------
// 阀门④：执行机内存与负载（M3 MAX 优先，否则 M4 PRO；导出给 #148 复用）
// ---------------------------------------------------------------------------

/** 解析 `memory_pressure | tail -n 5; sysctl -n vm.loadavg` 输出。 */
export function parseMacHeadroomOutput(stdout) {
  if (typeof stdout !== 'string') {
    return { ok: false, error: '命令输出不是字符串' };
  }
  const memMatch = MEM_FREE_PCT_RE.exec(stdout);
  const loadMatch = LOADAVG_RE.exec(stdout);
  if (!memMatch) return { ok: false, error: '解析不到 System-wide memory free percentage' };
  if (!loadMatch) return { ok: false, error: '解析不到 vm.loadavg' };
  const freeMemPercent = Number(memMatch[1]);
  const load1m = Number(loadMatch[1]);
  if (!Number.isFinite(freeMemPercent) || freeMemPercent < 0 || freeMemPercent > 100) {
    return { ok: false, error: `可用内存百分比非法: ${memMatch[1]}` };
  }
  if (!Number.isFinite(load1m) || load1m < 0) {
    return { ok: false, error: `1 分钟负载非法: ${loadMatch[1]}` };
  }
  return { ok: true, freeMemPercent, load1m };
}

/** @returns {{ok: true, freeMemPercent: number, load1m?: number, error?: never} | {ok: false, error: string}} */
function normalizeMachineReading(reading, { requireLoad = false } = {}) {
  if (!reading || reading.ok === false) {
    return { ok: false, error: reading?.error ?? '未采集到指标' };
  }
  const mem = reading.freeMemPercent;
  const load = reading.load1m;
  if (typeof mem !== 'number' || !Number.isFinite(mem) || mem < 0 || mem > 100) {
    return { ok: false, error: '缺少有效 freeMemPercent' };
  }
  if (requireLoad && (typeof load !== 'number' || !Number.isFinite(load) || load < 0)) {
    return { ok: false, error: '缺少有效 load1m' };
  }
  return {
    ok: true,
    freeMemPercent: mem,
    ...(typeof load === 'number' && Number.isFinite(load) ? { load1m: load } : {}),
  };
}

/** @returns {{id: string, name: string, open: boolean, unknown?: boolean, reason: string, device?: string, host?: string, machine?: string, metrics?: object, [key: string]: unknown}} */
export function checkMachineHeadroomValve(
  snapshot,
  thresholds = VALVE_THRESHOLDS.machineHeadroom,
) {
  const id = 'machine_headroom';
  const name = '执行机内存与负载';
  if (snapshot?.enabled === false) {
    return { ...disabledResult(id, name, 'global', snapshot.reason), device: null, host: null, machine: null };
  }
  if (!snapshot || snapshot.ok === false) {
    return unknownResult(id, name, 'global', snapshot?.error ?? '缺少执行机余量数据', {
      device: null,
      host: null,
      machine: null,
    });
  }
  const m3 = normalizeMachineReading(snapshot.m3max, { requireLoad: true });
  const m4 = normalizeMachineReading(snapshot.m4pro, { requireLoad: false });
  const metrics = {
    m3max: m3.ok ? { freeMemPercent: m3.freeMemPercent, load1m: m3.load1m } : { ok: false, error: m3.error },
    m4pro: m4.ok ? { freeMemPercent: m4.freeMemPercent, ...(m4.load1m !== undefined ? { load1m: m4.load1m } : {}) } : { ok: false, error: m4.error },
  };

  if (m3.ok && m3.freeMemPercent >= thresholds.m3maxMinFreeMemPercent && m3.load1m <= thresholds.m3maxMaxLoad1m) {
    const m3Device = resolveDeviceId('BUILD_ACCEPT_M3_MAX_DEVICE_ID', ['m3max', 'm3-max']) || null;
    const missingHint = m3Device ? '' : '（缺少本机 device_ids.m3max 配置）';
    return {
      id,
      name,
      scope: 'global',
      enabled: true,
      open: true,
      unknown: false,
      device: m3Device,
      host: 'm3max',
      machine: 'M3 MAX',
      reason: `M3 MAX 有余量（可用内存 ${m3.freeMemPercent}% ≥ ${thresholds.m3maxMinFreeMemPercent}%，1 分钟负载 ${m3.load1m} ≤ ${thresholds.m3maxMaxLoad1m}）${missingHint}`,
      metrics,
    };
  }

  if (m4.ok && m4.freeMemPercent >= thresholds.m4proMinFreeMemPercent) {
    const m3Summary = m3.ok
      ? `可用内存 ${m3.freeMemPercent}%、1 分钟负载 ${m3.load1m}`
      : `采集失败（${m3.error}）`;
    const m4Device = resolveDeviceId('BUILD_ACCEPT_M4_PRO_DEVICE_ID', ['m4-pro', 'm4pro']) || null;
    const missingHint = m4Device ? '' : '（缺少本机 device_ids.m4-pro 配置）';
    return {
      id,
      name,
      scope: 'global',
      enabled: true,
      open: true,
      unknown: false,
      device: m4Device,
      host: 'm4-pro',
      machine: 'M4 PRO',
      reason: `M3 MAX 不满足（${m3Summary}），分流 M4 PRO（可用内存 ${m4.freeMemPercent}% ≥ ${thresholds.m4proMinFreeMemPercent}%）${missingHint}`,
      metrics,
    };
  }

  if (!m3.ok || !m4.ok) {
    const errs = [];
    if (!m3.ok) errs.push(`M3 MAX: ${m3.error}`);
    if (!m4.ok) errs.push(`M4 PRO: ${m4.error}`);
    return unknownResult(id, name, 'global', errs.join('；'), {
      device: null,
      host: null,
      machine: null,
      metrics,
    });
  }

  return {
    id,
    name,
    scope: 'global',
    enabled: true,
    open: false,
    unknown: false,
    device: null,
    host: null,
    machine: null,
    reason: `两台执行机均紧张：M3 MAX 可用内存 ${m3.freeMemPercent}%（阈值 ≥ ${thresholds.m3maxMinFreeMemPercent}%）、1 分钟负载 ${m3.load1m}（阈值 ≤ ${thresholds.m3maxMaxLoad1m}）；M4 PRO 可用内存 ${m4.freeMemPercent}%（阈值 ≥ ${thresholds.m4proMinFreeMemPercent}%）`,
    metrics,
  };
}

/** 导出给 原技能仓 #148 复用：根据双机余量选择 M3 MAX、M4 PRO 或返回等待。 */
export function selectExecutionMachine(
  snapshot,
  thresholds = VALVE_THRESHOLDS.machineHeadroom,
) {
  const verdict = checkMachineHeadroomValve(snapshot, thresholds);
  return {
    device: verdict.device,
    host: verdict.host,
    machine: verdict.machine,
    wait: !verdict.open,
    unknown: verdict.unknown,
    reason: verdict.reason,
    metrics: verdict.metrics ?? null,
  };
}

export function collectMacHeadroom({
  host = 'local',
  exec = execFileSync,
  timeoutMs = 15_000,
} = {}) {
  const cmd = 'memory_pressure | tail -n 5; sysctl -n vm.loadavg';
  try {
    const stdout = host === 'local'
      ? exec('sh', ['-c', cmd], { encoding: 'utf8', timeout: timeoutMs })
      : exec('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', host, cmd], { encoding: 'utf8', timeout: timeoutMs });
    return parseMacHeadroomOutput(stdout);
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
}

export function collectMachineHeadroom({
  exec = execFileSync,
  localHostname = hostname(),
  m3Host = 'm3max',
  m4Host = 'm4-pro',
  timeoutMs = 15_000,
} = {}) {
  const hostLower = String(localHostname ?? '').toLowerCase();
  const isM3Local = /^m3[-_ ]?max\b/.test(hostLower);
  const isM4Local = /^m4[-_ ]?pro\b/.test(hostLower);
  return {
    ok: true,
    m3max: collectMacHeadroom({ host: isM3Local ? 'local' : m3Host, exec, timeoutMs }),
    m4pro: collectMacHeadroom({ host: isM4Local ? 'local' : m4Host, exec, timeoutMs }),
  };
}

// ---------------------------------------------------------------------------
// 阀门⑤：同一块代码（范围 / 热点文件重叠）与依赖 issue 未关闭
// ---------------------------------------------------------------------------

function normalizeScopePattern(pattern) {
  const trimmed = String(pattern ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!trimmed) return '';
  if (trimmed.endsWith('/')) {
    const base = trimmed.replace(/\/+$/, '');
    return base ? `${base}/**` : '**';
  }
  return trimmed;
}

function segmentPatternsIntersect(segA, segB) {
  if (segA === segB) return true;
  if (segA === '*' || segB === '*') return true;
  const lenA = segA.length;
  const lenB = segB.length;
  const memo = new Map();
  const dp = (i, j) => {
    const key = i * (lenB + 1) + j;
    if (memo.has(key)) return memo.get(key);
    let res = false;
    if (i === lenA && j === lenB) {
      res = true;
    } else if (i < lenA && segA[i] === '*') {
      res = dp(i + 1, j) || (j < lenB && (dp(i, j + 1) || dp(i + 1, j + 1)));
    } else if (j < lenB && segB[j] === '*') {
      res = dp(i, j + 1) || (i < lenA && (dp(i + 1, j) || dp(i + 1, j + 1)));
    } else if (i < lenA && j < lenB && (segA[i] === '?' || segB[j] === '?' || segA[i] === segB[j])) {
      res = dp(i + 1, j + 1);
    }
    memo.set(key, res);
    return res;
  };
  return dp(0, 0);
}

function collapseDoubleStars(segs) {
  const out = [];
  for (const seg of segs) {
    if (seg === '**' && out.at(-1) === '**') continue;
    out.push(seg);
  }
  return out;
}

function globsIntersect(a, b) {
  const segsA = collapseDoubleStars(a.split('/').filter(Boolean));
  const segsB = collapseDoubleStars(b.split('/').filter(Boolean));
  const lenA = segsA.length;
  const lenB = segsB.length;
  const memo = new Map();
  const dp = (i, j) => {
    const key = i * (lenB + 1) + j;
    if (memo.has(key)) return memo.get(key);
    let res = false;
    if (i === lenA && j === lenB) {
      res = true;
    } else if (i < lenA && segsA[i] === '**') {
      res = dp(i + 1, j) || (j < lenB && dp(i, j + 1));
    } else if (j < lenB && segsB[j] === '**') {
      res = dp(i, j + 1) || (i < lenA && dp(i + 1, j));
    } else if (i < lenA && j < lenB && segmentPatternsIntersect(segsA[i], segsB[j])) {
      res = dp(i + 1, j + 1);
    }
    memo.set(key, res);
    return res;
  };
  return dp(0, 0);
}

/** 判断两条文件路径或 glob 范围是否存在潜在重叠（保留尾斜杠目录语义并支持段级 * / ** 交集判定）。 */
export function scopesOverlap(rawA, rawB) {
  const a = normalizeScopePattern(rawA);
  const b = normalizeScopePattern(rawB);
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.startsWith(`${b}/`) || b.startsWith(`${a}/`)) return true;
  if (matchGlob(a, b) || matchGlob(b, a)) return true;

  const hasWildA = /[*?]/.test(a);
  const hasWildB = /[*?]/.test(b);
  if (!hasWildA && !hasWildB) return false;
  return globsIntersect(a, b);
}

function normalizeScopesByRepo(entity) {
  if (entity?.scopesByRepo && typeof entity.scopesByRepo === 'object') {
    const out = {};
    for (const [repo, scopes] of Object.entries(entity.scopesByRepo)) {
      if (Array.isArray(scopes) && scopes.length > 0) out[repo.toLowerCase()] = scopes;
    }
    return out;
  }
  const repo = String(entity?.repo ?? '').toLowerCase();
  const scopes = Array.isArray(entity?.scopes) ? entity.scopes : [];
  return repo && scopes.length > 0 ? { [repo]: scopes } : {};
}

function normalizeOpenPrFilesByRepo(entity) {
  if (entity?.openPrFilesByRepo && typeof entity.openPrFilesByRepo === 'object') {
    const out = {};
    for (const [repo, files] of Object.entries(entity.openPrFilesByRepo)) {
      if (Array.isArray(files) && files.length > 0) out[repo.toLowerCase()] = files;
    }
    return out;
  }
  const repo = String(entity?.repo ?? '').toLowerCase();
  const files = Array.isArray(entity?.openPrFiles) ? entity.openPrFiles : [];
  return repo && files.length > 0 ? { [repo]: files } : {};
}

/** 热点文件用于 (b) 同目录判定的目录：skills/<第一层> 归到技能目录，其余归到顶层目录，根目录文件无目录（返回 null）。 */
function hotFileDirectory(rawPath) {
  const normalized = normalizeScopePattern(rawPath);
  if (!normalized) return null;
  const segs = normalized.split('/').filter(Boolean);
  if (segs.length >= 3 && segs[0] === 'skills') {
    return `${segs[0]}/${segs[1]}`;
  }
  if (segs.length >= 2) {
    return segs[0];
  }
  return null;
}

/**
 * 判断同仓在推进总 issue 是否可能改到热点文件 H：
 * - (a) 开着的子 issue 范围与 H 重叠；
 * - (b) 开着的子 issue 范围里有与 H 同属一个技能目录（或顶层目录）的路径；
 * - (c) 开着的关联 PR 改动文件包含 H；若关联 PR 改动文件或状态读取失败则 fail-closed 返回 unknown。
 */
function matchActiveHotFile(active, repo, hotPath) {
  const aScopes = normalizeScopesByRepo(active)[repo] ?? [];
  for (const as of aScopes) {
    if (scopesOverlap(as, hotPath)) {
      return {
        matched: true,
        rule: 'a',
        detail: as,
        label: `(a) 开着的子 issue 范围与热点文件重叠（${as}）`,
      };
    }
  }

  const hotDir = hotFileDirectory(hotPath);
  if (hotDir) {
    const hotDirGlob = `${hotDir}/**`;
    for (const as of aScopes) {
      if (scopesOverlap(as, hotDirGlob)) {
        return {
          matched: true,
          rule: 'b',
          detail: as,
          label: `(b) 开着的子 issue 范围同属目录 ${hotDir}（${as}）`,
        };
      }
    }
  }

  if (active?.openPrFilesLookupFailed === true || active?.workStatus?.lookupFailed === true) {
    return {
      matched: false,
      unknown: true,
      error: active?.openPrFilesLookupError ?? active?.workStatus?.lookupError ?? '关联 PR 改动文件读取失败',
    };
  }

  const aPrFiles = normalizeOpenPrFilesByRepo(active)[repo] ?? [];
  for (const file of aPrFiles) {
    if (scopesOverlap(file, hotPath)) {
      return {
        matched: true,
        rule: 'c',
        detail: file,
        label: `(c) 开着的关联 PR 改动文件包含热点文件（${file}）`,
      };
    }
  }

  return { matched: false, unknown: false };
}

function normalizeRepoKeyMap(mapLike) {
  const out = new Map();
  if (!mapLike) return out;
  const entries = mapLike instanceof Map ? mapLike.entries() : Object.entries(mapLike);
  for (const [repo, value] of entries) {
    out.set(String(repo).toLowerCase(), value);
  }
  return out;
}

/**
 * 判断在推进的总 issue / 独立 issue 是否「只剩验收或统计」（不再占用代码重叠与热点文件）。
 * 规则（原技能仓 #209）：
 * - 缺少状态信息、字段非法、标题为 [总] 但无子 issue，或读取失败（lookupFailed）→ 否（按仍在推进处理）；
 * - 有 GitHub 子 issue（childCount > 0）：openChildCount === 0 且 openPrCount === 0 → 是；
 * - 无子 issue 的独立 issue（childCount === 0）：mergedPrCount >= 1 且 openPrCount === 0 → 是；
 * - 其余情况（仍有开着的子 issue、开着的关联 PR，或独立 issue 尚未合并任何 PR）→ 否。
 */
export function evaluateAcceptOnlyActiveRoot(active) {
  const status = active?.workStatus;
  if (!status || typeof status !== 'object' || status.lookupFailed === true) {
    return { acceptOnly: false, reason: null };
  }
  const { childCount, openChildCount, openPrCount, mergedPrCount, isParentWithoutChildren } = status;
  if (!Number.isInteger(childCount) || childCount < 0) {
    return { acceptOnly: false, reason: null };
  }
  if (childCount > 0) {
    if (!Number.isInteger(openChildCount) || openChildCount < 0) {
      return { acceptOnly: false, reason: null };
    }
    if (openChildCount > 0) {
      return { acceptOnly: false, reason: null };
    }
    if (!Number.isInteger(openPrCount) || openPrCount < 0) {
      return { acceptOnly: false, reason: null };
    }
    if (openPrCount === 0) {
      return {
        acceptOnly: true,
        reason: `子 issue 已全关（${childCount}/${childCount}）且无开着关联 PR`,
      };
    }
    return { acceptOnly: false, reason: null };
  }
  if (isParentWithoutChildren === true) {
    return { acceptOnly: false, reason: null };
  }
  if (!Number.isInteger(openPrCount) || openPrCount < 0 || !Number.isInteger(mergedPrCount) || mergedPrCount < 0) {
    return { acceptOnly: false, reason: null };
  }
  if (mergedPrCount >= 1 && openPrCount === 0) {
    return {
      acceptOnly: true,
      reason: `独立 issue 已有 ${mergedPrCount} 个已合并关联 PR 且无开着关联 PR`,
    };
  }
  return { acceptOnly: false, reason: null };
}

/** @param {{candidate?: object, activeRoots?: object[], repoCardsByRepo?: object, openIssueRefs?: Set<string>, depLookupFailed?: boolean, depLookupError?: string, activeScopeFailedRepos?: Set<string>, enabled?: boolean, disabledReason?: string}} [options] */
export function checkCodeOverlapValve({
  candidate,
  activeRoots = [],
  repoCardsByRepo = {},
  openIssueRefs = new Set(),
  depLookupFailed = false,
  depLookupError = null,
  activeScopeFailedRepos = new Set(),
  enabled = true,
  disabledReason = null,
} = {}) {
  const id = 'code_overlap';
  const name = '同一块代码与依赖';
  if (enabled === false) {
    return disabledResult(id, name, 'candidate', disabledReason);
  }
  if (!candidate) {
    return unknownResult(id, name, 'candidate', '缺少候选信息');
  }
  if (depLookupFailed) {
    return unknownResult(id, name, 'candidate', depLookupError ?? '依赖 issue 状态查询失败');
  }

  const openSet = new Set([...openIssueRefs].map((r) => String(r).toLowerCase()));
  const deps = Array.isArray(candidate.dependencies) ? candidate.dependencies : [];
  const openDeps = deps.filter((ref) => openSet.has(String(ref).toLowerCase()));
  if (openDeps.length > 0) {
    return {
      id: 'dependency',
      name: '依赖 issue',
      scope: 'candidate',
      enabled: true,
      open: false,
      unknown: false,
      reason: `依赖 issue 未关闭：${openDeps.join('、')}`,
      metrics: { openDeps },
    };
  }

  const failedRepos = new Set([...activeScopeFailedRepos].map((r) => String(r).toLowerCase()));
  const candScopesByRepo = normalizeScopesByRepo(candidate);
  const candRepos = new Set(Object.keys(candScopesByRepo));
  if (candidate.repo) candRepos.add(String(candidate.repo).toLowerCase());

  for (const repo of candRepos) {
    if (failedRepos.has(repo)) {
      return unknownResult(id, name, 'candidate', `在推进总 issue 的范围读取失败（${repo}）`);
    }
  }

  const cards = normalizeRepoKeyMap(repoCardsByRepo);
  const overlaps = [];
  const sameFiles = [];
  const unknownHotFileLookups = [];
  const skippedAcceptOnly = [];
  const seenSkipped = new Set();

  for (const [repo, candScopes] of Object.entries(candScopesByRepo)) {
    const matchedActives = activeRoots.filter((active) => {
      const aScopes = normalizeScopesByRepo(active);
      const aPrFiles = normalizeOpenPrFilesByRepo(active);
      const aChildRepos = Array.isArray(active?.childRepos)
        ? active.childRepos.map((r) => String(r ?? '').toLowerCase())
        : [];
      return Boolean(aScopes[repo]?.length)
        || Boolean(aPrFiles[repo]?.length)
        || aChildRepos.includes(repo)
        || String(active?.repo ?? '').toLowerCase() === repo;
    });
    if (matchedActives.length === 0) continue;

    const repoActives = [];
    for (const active of matchedActives) {
      const acceptVerdict = evaluateAcceptOnlyActiveRoot(active);
      if (acceptVerdict.acceptOnly) {
        const ref = active?.ref ?? 'active-root';
        const key = String(ref).toLowerCase();
        if (!seenSkipped.has(key)) {
          seenSkipped.add(key);
          skippedAcceptOnly.push({
            ref,
            repo: active?.repo ?? repo,
            reason: acceptVerdict.reason,
          });
        }
        continue;
      }
      repoActives.push(active);
    }
    if (repoActives.length === 0) continue;

    for (const active of repoActives) {
      const aScopes = normalizeScopesByRepo(active)[repo] ?? [];
      for (const cs of candScopes) {
        for (const as of aScopes) {
          const csNorm = normalizeScopePattern(cs);
          const asNorm = normalizeScopePattern(as);
          if (!csNorm || !asNorm || !scopesOverlap(cs, as)) continue;
          const exactConcrete = !/[?*]/.test(csNorm) && !/[?*]/.test(asNorm)
            && !csNorm.endsWith('/') && !asNorm.endsWith('/') && csNorm === asNorm;
          if (exactConcrete) {
            sameFiles.push({ repo, withRoot: active.ref ?? 'active-root', file: csNorm });
            continue;
          }
          const wildcard = /[?*]/.test(csNorm) || /[?*]/.test(asNorm) || csNorm.endsWith('/') || asNorm.endsWith('/');
          if (wildcard) {
            if (active?.openPrFilesLookupFailed === true || active?.workStatus?.lookupFailed === true) {
              return unknownResult(
                id,
                name,
                'candidate',
                `在推进总 issue（${active.ref ?? 'active-root'}）的关联 PR 改动文件读取失败，无法核对通配范围（${active.openPrFilesLookupError ?? active.workStatus?.lookupError ?? '未知错误'}）`,
                { metrics: { overlaps: [], sameFiles, skippedAcceptOnly } },
              );
            }
            const prFiles = normalizeOpenPrFilesByRepo(active)[repo] ?? [];
            const concreteHit = prFiles.find((file) => {
              const fileNorm = normalizeScopePattern(file);
              return fileNorm && !/[?*]/.test(fileNorm) && !fileNorm.endsWith('/')
                && scopesOverlap(csNorm, fileNorm) && scopesOverlap(asNorm, fileNorm);
            });
            if (!concreteHit) continue;
            overlaps.push({
              kind: 'scope_pr',
              repo,
              withRoot: active.ref ?? 'active-root',
              candidatePattern: cs,
              activePattern: as,
              changedFile: concreteHit,
            });
            continue;
          }
          if (scopesOverlap(cs, as)) {
            overlaps.push({
              kind: 'scope',
              repo,
              withRoot: active.ref ?? 'active-root',
              candidatePattern: cs,
              activePattern: as,
            });
          }
        }
      }
    }

    const hotFiles = cards.get(repo)?.hot_files ?? [];
    for (const cs of candScopes) {
      for (const hot of hotFiles) {
        if (!hot?.path || !scopesOverlap(cs, hot.path)) continue;
        for (const active of repoActives) {
          const hit = matchActiveHotFile(active, repo, hot.path);
          if (hit.matched) {
            overlaps.push({
              kind: 'hot_file',
              repo,
              withRoot: active.ref ?? 'active-root',
              candidatePattern: cs,
              hotFile: hot.path,
              matchRule: hit.rule,
              matchDetail: hit.detail,
              matchLabel: hit.label,
            });
          } else if (hit.unknown) {
            unknownHotFileLookups.push({
              repo,
              ref: active.ref ?? 'active-root',
              hotFile: hot.path,
              error: hit.error,
            });
          }
        }
      }
    }
  }

  if (overlaps.length > 0) {
    const first = overlaps[0];
    const reason = first.kind === 'hot_file'
      ? `与在推进的总 issue（${first.withRoot}）触碰仓库卡热点文件 ${first.hotFile}（命中 ${first.matchLabel}）`
      : `与在推进的总 issue（${first.withRoot}）范围重叠（${first.candidatePattern} ↔ ${first.activePattern}）`;
    return {
      id,
      name,
      scope: 'candidate',
      enabled: true,
      open: false,
      unknown: false,
      reason,
      metrics: { overlaps, sameFiles, skippedAcceptOnly },
    };
  }

  if (unknownHotFileLookups.length > 0) {
    const first = unknownHotFileLookups[0];
    return unknownResult(
      id,
      name,
      'candidate',
      `在推进总 issue（${first.ref}）的关联 PR 改动文件读取失败，无法核对热点文件 ${first.hotFile}（${first.error}）`,
      { metrics: { overlaps: [], skippedAcceptOnly, unknownHotFileLookups } },
    );
  }

  return {
    id,
    name,
    scope: 'candidate',
    enabled: true,
    open: true,
    unknown: false,
    reason: '无范围/热点文件重叠且外部依赖已关闭',
    metrics: { overlaps: [], sameFiles, skippedAcceptOnly },
  };
}

// ---------------------------------------------------------------------------
// 阀门⑥：BUILD 待处理验收请求数（GitHub 推算）
// ---------------------------------------------------------------------------

export function checkBuildPendingAcceptValve(
  snapshot,
  thresholds = VALVE_THRESHOLDS.buildPendingAccept,
) {
  const id = 'build_pending_accept';
  const name = 'BUILD 验收排队';
  if (snapshot?.enabled === false) {
    return disabledResult(id, name, 'global', snapshot.reason);
  }
  if (!snapshot || snapshot.ok === false || !isFiniteNonNeg(snapshot.count)) {
    return unknownResult(id, name, 'global', snapshot?.error ?? '缺少 BUILD 待处理验收计数');
  }
  const count = snapshot.count;
  const max = thresholds.maxPending;
  const open = count <= max;
  return {
    id,
    name,
    scope: 'global',
    enabled: true,
    open,
    unknown: false,
    reason: `BUILD 待处理验收 ${count} 条（阈值 ≤ ${max}）`,
    metrics: {
      count,
      max,
      pendingHandoffs: snapshot.pendingHandoffs ?? [],
    },
  };
}

/**
 * 按 GitHub 推算 BUILD 待处理的验收数：
 * 只统计已贴交接评论、还没有更新验收评论的开着总 issue 数。
 */
/** @param {{ghForOwner?: Function, activeRoots?: {ref:string}[], openRootRefs?: string[]}} [options] */
export function collectBuildPendingAccept({
  ghForOwner,
  activeRoots = [],
  openRootRefs = [],
} = {}) {
  try {
    const pendingHandoffs = [];
    const seenRoots = new Set();
    const rootRefs = [
      ...activeRoots.map((r) => r.ref),
      ...openRootRefs,
    ].filter(Boolean);

    for (const rootRef of rootRefs) {
      const key = rootRef.toLowerCase();
      if (seenRoots.has(key)) continue;
      seenRoots.add(key);
      const { repo, number } = parseIssueRef(rootRef);
      const owner = repo.split('/')[0];
      const gh = ghForOwner(owner);
      const comments = readComments(gh, `repos/${repo}/issues/${number}/comments`);
      const { verdicts, handoffs } = history(comments);
      const latestHandoff = handoffs.at(-1)?.comment;
      const latestVerdict = verdicts.at(-1)?.comment;
      if (latestHandoff && (!latestVerdict || latestHandoff.id > latestVerdict.id)) {
        pendingHandoffs.push(rootRef);
      }
    }

    return {
      ok: true,
      count: pendingHandoffs.length,
      pendingHandoffs,
      pendingPremergePrs: [],
    };
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
}

// ---------------------------------------------------------------------------
// GitHub 剩余额度阀门
// ---------------------------------------------------------------------------

function pctOfBucket(bucket) {
  if (!bucket || typeof bucket.limit !== 'number' || typeof bucket.remaining !== 'number') return null;
  if (!Number.isFinite(bucket.limit) || !Number.isFinite(bucket.remaining) || bucket.limit <= 0 || bucket.remaining < 0) return null;
  return (bucket.remaining / bucket.limit) * 100;
}

export function checkGithubRateLimitValve(
  snapshot,
  thresholds = VALVE_THRESHOLDS.githubRateLimit,
) {
  const id = 'github_rate_limit';
  const name = 'GitHub API 额度';
  if (snapshot?.enabled === false) {
    return disabledResult(id, name, 'global', snapshot.reason);
  }
  if (!snapshot || snapshot.ok === false) {
    return unknownResult(id, name, 'global', snapshot?.error ?? '缺少 GitHub 额度数据');
  }

  let remainingPercent = null;
  let corePct = null;
  let graphqlPct = null;

  if (typeof snapshot.remainingPercent === 'number' && Number.isFinite(snapshot.remainingPercent)) {
    remainingPercent = snapshot.remainingPercent;
  } else if (snapshot.core || snapshot.graphql) {
    corePct = pctOfBucket(snapshot.core);
    graphqlPct = pctOfBucket(snapshot.graphql);
    const valid = [corePct, graphqlPct].filter((v) => v !== null);
    if (valid.length > 0) remainingPercent = Math.min(...valid);
  } else {
    remainingPercent = pctOfBucket(snapshot);
  }

  if (remainingPercent === null || remainingPercent < 0 || remainingPercent > 100) {
    return unknownResult(id, name, 'global', 'GitHub 额度数值无效');
  }
  const min = thresholds.minRemainingPercent;
  const open = remainingPercent >= min;
  const rounded = round1(remainingPercent);
  return {
    id,
    name,
    scope: 'global',
    enabled: true,
    open,
    unknown: false,
    reason: `GitHub API 剩余额度 ${rounded}%（阈值 ≥ ${min}%）`,
    metrics: {
      remainingPercent: rounded,
      min,
      ...(corePct !== null ? { coreRemainingPercent: round1(corePct) } : {}),
      ...(graphqlPct !== null ? { graphqlRemainingPercent: round1(graphqlPct) } : {}),
    },
  };
}

export function collectGithubRateLimit(gh) {
  try {
    const res = gh(['api', 'rate_limit']);
    const core = res?.resources?.core ?? null;
    const graphql = res?.resources?.graphql ?? null;
    if (!core && !graphql) {
      return { ok: false, error: 'rate_limit 响应缺少 resources.core/graphql' };
    }
    return {
      ok: true,
      ...(core ? { core: { limit: core.limit, remaining: core.remaining, reset: core.reset } } : {}),
      ...(graphql ? { graphql: { limit: graphql.limit, remaining: graphql.remaining, reset: graphql.reset } } : {}),
    };
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
}
