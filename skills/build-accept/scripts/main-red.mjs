#!/usr/bin/env node
// BUILD 处理 Mivo main 变红的命令行工具。
// 用法：
//   node skills/build-accept/scripts/main-red.mjs facts <运行号> [--attempt <n>] [--repo <owner/repo>] [--state-dir <目录>]
//   node skills/build-accept/scripts/main-red.mjs rerun <运行号> [--repo <owner/repo>] [--state-dir <目录>]
//   node skills/build-accept/scripts/main-red.mjs draft <运行号> --kind flaky|broken|dispatch [--fix-pr <号>] [--reason <人话原因>] [--repo <owner/repo>] [--state-dir <目录>]

import { isMain } from '../../approve-exec/scripts/lib/common.mjs';
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { getInstallationToken } from '../../approve-exec/scripts/lib/app-token.mjs';
import { BUILD_DISPATCH_FOOTER } from '../../approve-exec/scripts/lib/build-dispatch-footer.mjs';
import { AGGREGATOR_JOB_NAMES, JOB_TIMEOUT_MESSAGE, classifyFlaky, draftReasonForSignature } from './lib/main-red-signatures.mjs';

export const DEFAULT_REPO = 'xindong/cindy-mivo-plugin';
export const DEFAULT_API_BASE = 'https://api.github.com';
export const DEFAULT_STATE_DIR = join(homedir(), '.claude', 'state', 'build-accept');
export const STATE_FILE_NAME = 'main-red.json';
export const DEFAULT_LOG_TAIL_LINES = 80;
export const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const LOCK_WAIT_MS = 20_000;
const LOCK_STALE_MS = 60_000;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_REASON_CHARS = 300;
export const PRAISE_QA_APP = 'Praise QA';
export const REPEAT_RERUN_MESSAGE = '同类偶发 7 天内第 2 次，按手册开根治 issue';

const FAILED_JOB_CONCLUSIONS = new Set(['failure', 'timed_out', 'startup_failure', 'action_required']);
const MAX_JOB_PAGES = 10;
const MAX_REDIRECTS = 5;

const TOKEN_PATTERN = /\b(?:gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,})\b/g;
const LOCAL_PATH_PATTERN = /(?:(?<![\w.-])\/(?:Users|home|tmp|private|var|opt|etc|Volumes|root|srv|mnt)\/[^\s]*|(?<![\w./-])~\/[^\s]*|\b[A-Za-z]:[\\/][^\s]+|(?<![\w./-])[Ff][Ii][Ll][Ee]:(?:[\\/]|~\/)[^\s]*)/;
const SESSION_ID_PATTERN = /(?:[0-9a-f]{64}::[0-9a-f-]{8,}|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b)/i;
const LOG_TIMESTAMP_PREFIX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s*/;
const LOG_LINE_PATTERN = /(?:^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\b|##\[(?:error|warning|group|endgroup|command)\]|\b(?:Error|TypeError|ReferenceError|SyntaxError|RangeError|ErrnoException)\s*:|\bat\s+[^\s]+\s+\([^)]+:\d+:\d+\)|\b(?:npm|pnpm|yarn)\s+(?:error|ERR!)\b|\berror\s+TS\d{4}\s*:|\b(?:spawnSync|execFileSync|ETXTBSY|ECONNRESET|ETIMEDOUT|EAI_AGAIN)\b|Process completed with exit code \d+)/i;

const ALLOWED_FLAGS_BY_COMMAND = Object.freeze({
  facts: new Set(['--attempt', '--repo', '--state-dir', '--api-base']),
  rerun: new Set(['--repo', '--state-dir', '--api-base']),
  draft: new Set(['--kind', '--fix-pr', '--reason', '--repo', '--state-dir']),
});

export class MainRedError extends Error {
  constructor(message, { exitCode = 2, code = 'MAIN_RED_ERROR' } = {}) {
    super(message);
    this.name = 'MainRedError';
    this.exitCode = exitCode;
    this.code = code;
  }
}

export function resolveStateDir(stateDir = null, env = process.env) {
  if (stateDir) return stateDir;
  if (env?.BUILD_ACCEPT_STATE_DIR) return env.BUILD_ACCEPT_STATE_DIR;
  return join(env?.HOME || homedir(), '.claude', 'state', 'build-accept');
}

export function stateFilePath(stateDir = null, env = process.env) {
  return join(resolveStateDir(stateDir, env), STATE_FILE_NAME);
}

export function parsePositiveInt(raw, label) {
  const str = String(raw ?? '').trim();
  if (!/^[1-9]\d*$/.test(str)) {
    throw new MainRedError(`${label} 必须是正整数，当前为：${str || '空'}`);
  }
  const num = Number(str);
  if (!Number.isSafeInteger(num)) {
    throw new MainRedError(`${label} 超出安全整数范围：${str}`);
  }
  return num;
}

export function parseRepo(raw = DEFAULT_REPO) {
  const repo = String(raw ?? '').trim();
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new MainRedError(`仓库名格式无效（应为 owner/repo）：${repo || '空'}`);
  }
  return repo;
}

function isLoopbackHost(hostname) {
  const h = String(hostname ?? '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === '127.0.0.1' || h === 'localhost' || h === '::1';
}

export function validateApiBase(raw = DEFAULT_API_BASE) {
  let url;
  try {
    url = new URL(String(raw ?? DEFAULT_API_BASE));
  } catch {
    throw new MainRedError(`API 地址无效：${raw}`);
  }
  const isOfficial = url.protocol === 'https:' && url.hostname.toLowerCase() === 'api.github.com';
  const isLocal = (url.protocol === 'http:' || url.protocol === 'https:') && isLoopbackHost(url.hostname);
  if (!isOfficial && !isLocal) {
    throw new MainRedError(`拒绝向非 GitHub / 非本机回环地址发送请求：${url.origin}`);
  }
  return url.origin + url.pathname.replace(/\/+$/, '');
}

export function redactTokens(text, knownTokens = []) {
  let out = String(text ?? '');
  for (const token of knownTokens) {
    if (typeof token === 'string' && token.length > 0) {
      out = out.split(token).join('[REDACTED]');
    }
  }
  return out.replace(TOKEN_PATTERN, '[REDACTED]');
}

export function tailLines(logText, maxLines = DEFAULT_LOG_TAIL_LINES, knownTokens = []) {
  const raw = redactTokens(logText, knownTokens);
  const lines = raw.split(/\r?\n/);
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines.slice(-maxLines);
}

function normalizeLogLine(line) {
  return String(line ?? '').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function hashLogLine(line) {
  return createHash('sha256').update(line).digest('hex').slice(0, 16);
}

const MEANINGFUL_LOG_LINE = /[\p{L}\p{N}]{2,}/u;
const ASCII_WORD_CHAR = /[A-Za-z0-9_]/;

function collectLogLineFingerprints(logTexts) {
  const seen = new Set();
  const fingerprints = [];
  const add = (line) => {
    if (line.length < 2 || !MEANINGFUL_LOG_LINE.test(line)) return;
    const h = hashLogLine(line);
    const key = `${line.length}:${h}`;
    if (seen.has(key)) return;
    seen.add(key);
    fingerprints.push({ l: line.length, h });
  };
  for (const text of logTexts) {
    for (const rawLine of String(text ?? '').split(/\r?\n/)) {
      const normalized = normalizeLogLine(rawLine);
      add(normalized);
      const stripped = normalizeLogLine(normalized.replace(LOG_TIMESTAMP_PREFIX, ''));
      add(stripped);
    }
  }
  return fingerprints;
}

function containsFingerprintedLogLine(text, fingerprints) {
  if (!Array.isArray(fingerprints) || fingerprints.length === 0) return false;
  const byLength = new Map();
  for (const fp of fingerprints) {
    if (!fp || !Number.isInteger(fp.l) || fp.l < 2 || typeof fp.h !== 'string') continue;
    if (fp.l > text.length) continue;
    let set = byLength.get(fp.l);
    if (!set) {
      set = new Set();
      byLength.set(fp.l, set);
    }
    set.add(fp.h);
  }
  for (const [len, hashes] of byLength.entries()) {
    for (let i = 0; i <= text.length - len; i += 1) {
      const slice = text.slice(i, i + len);
      if (len < 6) {
        const prev = i > 0 ? text[i - 1] : '';
        const next = i + len < text.length ? text[i + len] : '';
        if ((prev && ASCII_WORD_CHAR.test(prev) && ASCII_WORD_CHAR.test(slice[0]))
          || (next && ASCII_WORD_CHAR.test(next) && ASCII_WORD_CHAR.test(slice[slice.length - 1]))) {
          continue;
        }
      }
      if (hashes.has(hashLogLine(slice))) {
        return true;
      }
    }
  }
  return false;
}

export function sanitizeDraftText(text, { knownTokens = [], logLineFingerprints = [], checkLogContent = false } = {}) {
  const raw = String(text ?? '');
  for (const token of knownTokens) {
    if (token && raw.includes(token)) {
      throw new MainRedError('草稿内容不得包含令牌');
    }
  }
  if (TOKEN_PATTERN.test(raw)) {
    TOKEN_PATTERN.lastIndex = 0;
    throw new MainRedError('草稿内容不得包含令牌');
  }
  TOKEN_PATTERN.lastIndex = 0;
  if (LOCAL_PATH_PATTERN.test(raw)) {
    throw new MainRedError('草稿内容不得包含本机路径');
  }
  if (SESSION_ID_PATTERN.test(raw)) {
    throw new MainRedError('草稿内容不得包含会话 ID');
  }
  const singleLine = normalizeLogLine(raw);
  if (checkLogContent) {
    if (singleLine.length > MAX_REASON_CHARS) {
      throw new MainRedError(`--reason 过长（最多 ${MAX_REASON_CHARS} 字），请用一句人话概括原因`);
    }
    if (LOG_LINE_PATTERN.test(singleLine)) {
      throw new MainRedError('草稿原因不得包含日志原文');
    }
    if (containsFingerprintedLogLine(singleLine, logLineFingerprints)) {
      throw new MainRedError('草稿原因不得包含日志原文');
    }
  }
  return singleLine;
}

export function readState(filePath) {
  if (!existsSync(filePath)) {
    return { schema_version: 1, seen_facts: {}, reruns: [] };
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch (error) {
    throw new MainRedError(`状态文件损坏，无法解析 ${filePath}：${error.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new MainRedError(`状态文件格式无效：${filePath}`);
  }
  if (!parsed.seen_facts || typeof parsed.seen_facts !== 'object' || Array.isArray(parsed.seen_facts)) {
    throw new MainRedError(`状态文件损坏（seen_facts 必须是对象）：${filePath}`);
  }
  if (!Array.isArray(parsed.reruns)) {
    throw new MainRedError(`状态文件损坏（reruns 必须是数组）：${filePath}`);
  }
  for (const entry of parsed.reruns) {
    if (
      !entry
      || typeof entry !== 'object'
      || Array.isArray(entry)
      || typeof entry.repo !== 'string'
      || !entry.repo.trim()
      || !Number.isSafeInteger(Number(entry.run_id))
      || Number(entry.run_id) <= 0
      || typeof entry.at !== 'string'
      || !Number.isFinite(Date.parse(entry.at))
    ) {
      throw new MainRedError(`状态文件损坏（reruns 条目无效）：${filePath}`);
    }
  }
  return {
    schema_version: 1,
    seen_facts: parsed.seen_facts,
    reruns: parsed.reruns,
  };
}

export function writeStateAtomic(filePath, state) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  renameSync(tmp, filePath);
}

function tryAcquireLock(lockPath) {
  try {
    const fd = openSync(lockPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    const holder = { pid: process.pid, at: Date.now(), nonce: randomBytes(8).toString('hex') };
    const buf = Buffer.from(JSON.stringify(holder));
    writeSync(fd, buf, 0, buf.length);
    closeSync(fd);
    return holder;
  } catch (error) {
    if (error?.code === 'EEXIST') return null;
    throw error;
  }
}

function releaseLock(lockPath, holder) {
  try {
    const current = JSON.parse(readFileSync(lockPath, 'utf8'));
    if (current?.nonce === holder.nonce) unlinkSync(lockPath);
  } catch {
    // ignore cleanup race
  }
}

export function isStaleLock(lockPath) {
  try {
    const data = JSON.parse(readFileSync(lockPath, 'utf8'));
    const pid = Number(data?.pid);
    if (!Number.isInteger(pid) || pid <= 0) {
      try {
        return Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS;
      } catch {
        return false;
      }
    }
    if (pid === process.pid) return false;
    try {
      process.kill(pid, 0);
      return false;
    } catch (err) {
      if (err?.code === 'ESRCH') return true;
      return false;
    }
  } catch (error) {
    if (error?.code === 'ENOENT') return true;
    if (!(error instanceof SyntaxError)) return false;
    try {
      return Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS;
    } catch {
      return false;
    }
  }
}

const sleepAsync = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function withStateLock(filePath, fn, { lockWaitMs = LOCK_WAIT_MS } = {}) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lockPath = `${filePath}.lock`;
  const deadline = Date.now() + lockWaitMs;
  for (;;) {
    const holder = tryAcquireLock(lockPath);
    if (holder) {
      try {
        return await fn();
      } finally {
        releaseLock(lockPath, holder);
      }
    }
    if (existsSync(lockPath) && isStaleLock(lockPath)) {
      try { unlinkSync(lockPath); } catch { /* lost race */ }
      continue;
    }
    if (Date.now() >= deadline) {
      throw new MainRedError(`等待状态文件锁超时：${lockPath}`);
    }
    await sleepAsync(25);
  }
}

function factKey(repo, runId, attempt) {
  return `${repo.toLowerCase()}:${runId}:${attempt}`;
}

function latestFactForRun(state, repo, runId) {
  const prefix = `${repo.toLowerCase()}:${runId}:`;
  let best = null;
  for (const [key, entry] of Object.entries(state.seen_facts ?? {})) {
    if (!key.startsWith(prefix)) continue;
    if (!best || Number(entry?.attempt ?? 0) > Number(best?.attempt ?? 0)) {
      best = entry;
    }
  }
  return best;
}

function countRecentSignatureRuns(state, repo, signature, nowMs) {
  if (!signature) return 0;
  const repoLower = repo.toLowerCase();
  const runs = new Set();
  for (const entry of Object.values(state.seen_facts ?? {})) {
    if (!entry || String(entry.repo ?? '').toLowerCase() !== repoLower) continue;
    if (entry.signature !== signature) continue;
    const seenAt = Date.parse(entry.first_seen_at ?? entry.last_seen_at ?? '');
    if (!Number.isFinite(seenAt) || nowMs - seenAt >= SEVEN_DAYS_MS) continue;
    runs.add(Number(entry.run_id));
  }
  return runs.size;
}

function countRecentRerunSignatureRuns(state, repo, signature, excludeRunId, nowMs) {
  if (!signature) return 0;
  const repoLower = repo.toLowerCase();
  const runs = new Set();
  for (const entry of state.reruns ?? []) {
    if (!entry || String(entry.repo ?? '').toLowerCase() !== repoLower) continue;
    if (entry.signature !== signature) continue;
    if (Number(entry.run_id) === Number(excludeRunId)) continue;
    const at = Date.parse(entry.at ?? '');
    if (!Number.isFinite(at) || nowMs - at >= SEVEN_DAYS_MS) continue;
    runs.add(Number(entry.run_id));
  }
  return runs.size;
}

export async function githubRequest({
  apiBase = DEFAULT_API_BASE,
  path,
  method = 'GET',
  token,
  expectText = false,
  allowNotFound = false,
  fetchImpl = fetch,
}) {
  const base = validateApiBase(apiBase);
  const initialUrl = new URL(`${base}${path.startsWith('/') ? path : `/${path}`}`);
  let currentUrl = initialUrl;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const sameOrigin = currentUrl.origin === initialUrl.origin;
    const headers = {
      Accept: expectText ? '*/*' : 'application/vnd.github+json',
      'User-Agent': 'praise-build-accept-main-red',
    };
    if (sameOrigin) {
      headers['X-GitHub-Api-Version'] = '2022-11-28';
      headers.Authorization = `Bearer ${token}`;
    }

    let response;
    try {
      response = await fetchImpl(currentUrl.toString(), {
        method,
        headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      const msg = redactTokens(error?.message ?? String(error), [token]);
      throw new MainRedError(`GitHub 请求失败（${method} ${path}）：${msg}`);
    }

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers?.get?.('location');
      if (!location) {
        throw new MainRedError(`GitHub 重定向缺少 Location（${method} ${path}，HTTP ${response.status}）`);
      }
      const nextUrl = new URL(location, currentUrl);
      if (initialUrl.protocol === 'https:' && nextUrl.protocol !== 'https:' && !isLoopbackHost(nextUrl.hostname)) {
        throw new MainRedError(`拒绝降级到非 HTTPS 重定向目标（${method} ${path}）`);
      }
      currentUrl = nextUrl;
      continue;
    }

    if (allowNotFound && (response.status === 404 || response.status === 410)) {
      return { ok: false, status: response.status, data: null };
    }

    const bodyText = await response.text();
    if (response.status < 200 || response.status >= 300) {
      let detail = '';
      try {
        const parsed = JSON.parse(bodyText);
        if (typeof parsed?.message === 'string') detail = `：${redactTokens(parsed.message, [token])}`;
      } catch {
        // ignore non-JSON error body
      }
      throw new MainRedError(`GitHub 返回 HTTP ${response.status}（${method} ${path}）${detail}`);
    }

    if (expectText) {
      return { ok: true, status: response.status, data: bodyText };
    }
    if (response.status === 204 || bodyText.trim() === '') {
      return { ok: true, status: response.status, data: {} };
    }
    try {
      return { ok: true, status: response.status, data: JSON.parse(bodyText) };
    } catch {
      throw new MainRedError(`GitHub 返回的不是合法 JSON（${method} ${path}）`);
    }
  }

  throw new MainRedError(`GitHub 重定向次数过多（${method} ${path}）`);
}

function resolveQaToken(owner, repo, permissions, { getToken, env, apiBase }) {
  if (getToken === getInstallationToken && env?.MAIN_RED_TEST_TOKEN) {
    const validated = new URL(validateApiBase(apiBase));
    if (isLoopbackHost(validated.hostname)) {
      return String(env.MAIN_RED_TEST_TOKEN);
    }
  }
  let token;
  try {
    token = getToken(owner, {
      app: PRAISE_QA_APP,
      repository: repo,
      permissions,
      env,
    });
  } catch (error) {
    throw new MainRedError(`获取 ${PRAISE_QA_APP} 令牌失败（${repo}）：${error.message}`);
  }
  if (typeof token !== 'string' || !token) {
    throw new MainRedError(`获取 ${PRAISE_QA_APP} 令牌为空（${repo}）`);
  }
  return token;
}

async function fetchAttemptJobs({ apiBase, repo, runId, attempt, token, fetchImpl }) {
  const jobs = [];
  for (let page = 1; page <= MAX_JOB_PAGES; page += 1) {
    const res = await githubRequest({
      apiBase,
      path: `/repos/${repo}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100&page=${page}`,
      token,
      fetchImpl,
    });
    const batch = Array.isArray(res.data?.jobs) ? res.data.jobs : null;
    if (!batch) {
      throw new MainRedError(`读取作业列表返回格式无效（run ${runId} attempt ${attempt}）`);
    }
    jobs.push(...batch);
    const total = Number(res.data?.total_count);
    if (batch.length < 100 || (Number.isFinite(total) && jobs.length >= total)) {
      break;
    }
  }
  return jobs;
}

async function findLastGreenRun({ apiBase, repo, run, runId, token, fetchImpl }) {
  const branch = run?.head_branch || 'main';
  const params = new URLSearchParams({
    branch,
    status: 'success',
    per_page: '30',
  });
  if (run?.event) params.set('event', String(run.event));
  if (run?.created_at) params.set('created', `<=${run.created_at}`);

  const basePath = run?.workflow_id
    ? `/repos/${repo}/actions/workflows/${run.workflow_id}/runs`
    : `/repos/${repo}/actions/runs`;
  const res = await githubRequest({
    apiBase,
    path: `${basePath}?${params.toString()}`,
    token,
    fetchImpl,
  });

  const candidates = Array.isArray(res.data?.workflow_runs) ? res.data.workflow_runs : [];
  const runCreatedMs = Date.parse(run?.created_at ?? '');
  const filtered = candidates.filter((item) => {
    if (!item || Number(item.id) === Number(runId)) return false;
    if (item.conclusion && item.conclusion !== 'success') return false;
    if (run?.workflow_id && item.workflow_id && Number(item.workflow_id) !== Number(run.workflow_id)) return false;
    if (run?.event && item.event && item.event !== run.event) return false;
    if (Number.isFinite(runCreatedMs) && item.created_at) {
      const itemMs = Date.parse(item.created_at);
      if (Number.isFinite(itemMs) && itemMs > runCreatedMs) return false;
    }
    return typeof item.head_sha === 'string' && item.head_sha.length > 0;
  });

  filtered.sort((a, b) => {
    const diff = Date.parse(b.created_at ?? '') - Date.parse(a.created_at ?? '');
    if (Number.isFinite(diff) && diff !== 0) return diff;
    return Number(b.id ?? 0) - Number(a.id ?? 0);
  });

  return filtered[0] ?? null;
}

async function fetchMergedPrsBetween({ apiBase, repo, baseSha, headSha, token, fetchImpl }) {
  if (!baseSha || !headSha || baseSha === headSha) {
    return { merged_prs: [], merged_pr_details: [] };
  }
  const compareRes = await githubRequest({
    apiBase,
    path: `/repos/${repo}/compare/${encodeURIComponent(baseSha)}...${encodeURIComponent(headSha)}`,
    token,
    fetchImpl,
  });
  const commits = Array.isArray(compareRes.data?.commits) ? compareRes.data.commits : [];
  if (commits.length === 0) {
    return { merged_prs: [], merged_pr_details: [] };
  }

  const prMap = new Map();
  for (let idx = 0; idx < commits.length; idx += 1) {
    const sha = commits[idx]?.sha;
    if (!sha) continue;
    const pullsRes = await githubRequest({
      apiBase,
      path: `/repos/${repo}/commits/${encodeURIComponent(sha)}/pulls`,
      token,
      fetchImpl,
    });
    const pulls = Array.isArray(pullsRes.data) ? pullsRes.data : [];
    for (const pr of pulls) {
      const num = Number(pr?.number);
      if (!Number.isSafeInteger(num) || num <= 0) continue;
      if (!pr?.merged_at) continue;
      if (!prMap.has(num)) {
        prMap.set(num, {
          number: num,
          title: typeof pr.title === 'string' ? pr.title : '',
          merged_at: pr.merged_at,
          html_url: typeof pr.html_url === 'string' ? pr.html_url : null,
          author: typeof pr.user?.login === 'string' ? pr.user.login : null,
          _order: idx,
        });
      }
    }
  }

  const sorted = [...prMap.values()].sort((a, b) => {
    const ta = Date.parse(a.merged_at);
    const tb = Date.parse(b.merged_at);
    if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb;
    if (a._order !== b._order) return a._order - b._order;
    return a.number - b.number;
  });

  return {
    merged_prs: sorted.map((p) => p.number),
    merged_pr_details: sorted.map(({ _order, ...detail }) => detail),
  };
}

export async function collectFacts({
  runId,
  attempt = null,
  repo = DEFAULT_REPO,
  stateDir = null,
  apiBase = DEFAULT_API_BASE,
  env = process.env,
  nowMs = Date.now(),
  logTailLines = DEFAULT_LOG_TAIL_LINES,
  getToken = getInstallationToken,
  fetchImpl = fetch,
}) {
  const parsedRunId = parsePositiveInt(runId, '运行号');
  const parsedAttempt = attempt === null || attempt === undefined ? null : parsePositiveInt(attempt, '--attempt');
  const parsedRepo = parseRepo(repo);
  const owner = parsedRepo.split('/')[0];
  const filePath = stateFilePath(stateDir, env);

  const token = resolveQaToken(
    owner,
    parsedRepo,
    { actions: 'read', checks: 'read', contents: 'read', metadata: 'read', pull_requests: 'read' },
    { getToken, env, apiBase },
  );

  const runPath = parsedAttempt !== null
    ? `/repos/${parsedRepo}/actions/runs/${parsedRunId}/attempts/${parsedAttempt}`
    : `/repos/${parsedRepo}/actions/runs/${parsedRunId}`;
  const runRes = await githubRequest({ apiBase, path: runPath, token, fetchImpl });
  const run = runRes.data;
  const resolvedAttempt = parsedAttempt ?? parsePositiveInt(run?.run_attempt ?? 1, 'run_attempt');

  const jobs = await fetchAttemptJobs({
    apiBase,
    repo: parsedRepo,
    runId: parsedRunId,
    attempt: resolvedAttempt,
    token,
    fetchImpl,
  });

  const failedJobsForClassify = [];
  const failedJobsOutput = [];

  for (const job of jobs) {
    let timeoutAnnotation = false;
    if (job?.conclusion === 'cancelled' && !AGGREGATOR_JOB_NAMES.has(job.name)) {
      // 只有平台明确报告超时才纳入取消作业。注解不可用时沿用原判定。
      try {
        for (let page = 1; ; page += 1) {
          const { data } = await githubRequest({
            apiBase, token, fetchImpl,
            path: `/repos/${parsedRepo}/check-runs/${job.id}/annotations?per_page=100&page=${page}`,
          });
          if (!Array.isArray(data)) break;
          timeoutAnnotation = data.some(entry => JOB_TIMEOUT_MESSAGE.test(entry?.message ?? ''));
          if (timeoutAnnotation || data.length < 100) break;
        }
      } catch {
        continue;
      }
    }
    if (!timeoutAnnotation && !FAILED_JOB_CONCLUSIONS.has(job?.conclusion)) continue;

    const logRes = await githubRequest({
      apiBase,
      path: `/repos/${parsedRepo}/actions/jobs/${job.id}/logs`,
      token,
      expectText: true,
      allowNotFound: true,
      fetchImpl,
    });
    const fullLogText = logRes.ok ? redactTokens(logRes.data, [token]) : '';
    const logTail = logRes.ok ? tailLines(fullLogText, logTailLines, [token]) : [];
    failedJobsForClassify.push({
      id: job.id,
      name: job.name,
      conclusion: job.conclusion,
      timeout_annotation: timeoutAnnotation,
      log_text: fullLogText,
      log_tail: logTail,
    });
    const outJob = {
      id: job.id,
      name: job.name,
      conclusion: job.conclusion,
      html_url: job.html_url ?? null,
      log_tail: logTail,
    };
    if (!logRes.ok) {
      outJob.log_unavailable = true;
      outJob.log_status = logRes.status;
    }
    failedJobsOutput.push(outJob);
  }

  const classification = classifyFlaky({ run, failedJobs: failedJobsForClassify });
  const lastGreen = await findLastGreenRun({
    apiBase,
    repo: parsedRepo,
    run,
    runId: parsedRunId,
    token,
    fetchImpl,
  });
  const lastGreenSha = lastGreen?.head_sha ?? null;

  const { merged_prs, merged_pr_details } = await fetchMergedPrsBetween({
    apiBase,
    repo: parsedRepo,
    baseSha: lastGreenSha,
    headSha: run?.head_sha ?? null,
    token,
    fetchImpl,
  });

  const logLineFingerprints = collectLogLineFingerprints(failedJobsForClassify.map((j) => j.log_text));
  const { duplicate, sameSignatureCount7d } = await withStateLock(filePath, async () => {
    const state = readState(filePath);
    const key = factKey(parsedRepo, parsedRunId, resolvedAttempt);
    const existing = state.seen_facts[key];
    const isDuplicate = Boolean(existing);
    const nowIso = new Date(nowMs).toISOString();

    state.seen_facts[key] = {
      repo: parsedRepo,
      run_id: parsedRunId,
      attempt: resolvedAttempt,
      first_seen_at: existing?.first_seen_at ?? nowIso,
      last_seen_at: nowIso,
      count: Number(existing?.count ?? 0) + 1,
      head_sha: run?.head_sha ?? null,
      workflow_name: run?.name ?? null,
      flaky: classification.flaky,
      signature: classification.signature,
      signature_description: classification.signature_description,
      failed_job_names: failedJobsOutput.map((j) => j.name),
      merged_prs,
      log_line_fingerprints: logLineFingerprints,
    };
    const count7d = countRecentSignatureRuns(state, parsedRepo, classification.signature, nowMs);
    writeStateAtomic(filePath, state);
    return { duplicate: isDuplicate, sameSignatureCount7d: count7d };
  });

  return {
    repo: parsedRepo,
    run_id: parsedRunId,
    attempt: resolvedAttempt,
    workflow_name: run?.name ?? null,
    head_sha: run?.head_sha ?? null,
    head_branch: run?.head_branch ?? null,
    conclusion: run?.conclusion ?? null,
    html_url: run?.html_url ?? null,
    created_at: run?.created_at ?? null,
    failed_jobs: failedJobsOutput,
    last_green_sha: lastGreenSha,
    last_green_run_id: lastGreen?.id ?? null,
    merged_prs,
    merged_pr_details,
    flaky: classification.flaky,
    signature: classification.signature,
    signature_description: classification.signature_description,
    matched_signatures: classification.matched_signatures,
    same_signature_count_7d: sameSignatureCount7d,
    duplicate,
  };
}

export async function rerunFailedJobs({
  runId,
  repo = DEFAULT_REPO,
  stateDir = null,
  apiBase = DEFAULT_API_BASE,
  env = process.env,
  nowMs = Date.now(),
  getToken = getInstallationToken,
  fetchImpl = fetch,
}) {
  const parsedRunId = parsePositiveInt(runId, '运行号');
  const parsedRepo = parseRepo(repo);
  const owner = parsedRepo.split('/')[0];
  const filePath = stateFilePath(stateDir, env);

  return withStateLock(filePath, async () => {
    const state = readState(filePath);
    const repoLower = parsedRepo.toLowerCase();
    const priorWithin7d = state.reruns.find((entry) => {
      if (!entry || String(entry.repo ?? '').toLowerCase() !== repoLower) return false;
      if (Number(entry.run_id) !== parsedRunId) return false;
      const atMs = Date.parse(entry.at ?? '');
      return Number.isFinite(atMs) && nowMs - atMs < SEVEN_DAYS_MS;
    });

    if (priorWithin7d) {
      throw new MainRedError(REPEAT_RERUN_MESSAGE, { exitCode: 2, code: 'REPEAT_RERUN_BLOCKED' });
    }

    const token = resolveQaToken(
      owner,
      parsedRepo,
      { actions: 'write', metadata: 'read' },
      { getToken, env, apiBase },
    );

    const endpoint = `/repos/${parsedRepo}/actions/runs/${parsedRunId}/rerun-failed-jobs`;
    await githubRequest({
      apiBase,
      path: endpoint,
      method: 'POST',
      token,
      fetchImpl,
    });

    const fact = latestFactForRun(state, parsedRepo, parsedRunId);
    const signature = fact?.signature ?? null;
    const priorSameSig = countRecentRerunSignatureRuns(state, parsedRepo, signature, parsedRunId, nowMs);
    const nowIso = new Date(nowMs).toISOString();

    state.reruns = state.reruns.filter((entry) => {
      const atMs = Date.parse(entry?.at ?? '');
      return Number.isFinite(atMs) && nowMs - atMs < RETENTION_MS;
    });
    state.reruns.push({
      repo: parsedRepo,
      run_id: parsedRunId,
      at: nowIso,
      signature,
    });
    writeStateAtomic(filePath, state);

    return {
      ok: true,
      repo: parsedRepo,
      run_id: parsedRunId,
      endpoint,
      rerun_at: nowIso,
      signature,
      repeat_signature_7d: priorSameSig >= 1,
    };
  });
}

export const MAIN_RED_FIX_DISPATCH_RULES = Object.freeze([
  '从当前 main 开干净工作树，用 CI 同样的命令本机复现并修到全部通过才推分支开 PR；',
  '本机复现不了先按偶发处理（不硬改代码，回报 BUILD 按偶发重跑一次）；',
  '30 分钟修不好但能确定是哪个 PR 引起的，先开回退 PR（同样本机先跑绿）让 main 恢复，再另开根治 PR；',
  'PR 正文必写三段：根因（哪个提交、为何坏、为何当时检查没拦住）、涉及面（用 git grep 列出同样写法的其他位置、调用方、受影响的其他工作流如 nightly 及开着的 PR）、防再犯（撤掉修复就失败的测试或补检查规则）。',
]);

export function buildFixDispatchPrompt({
  runId,
  reason = null,
  repo = DEFAULT_REPO,
  fact = null,
} = {}) {
  const parsedRunId = parsePositiveInt(runId, '运行号');
  const parsedRepo = parseRepo(repo);
  const sanitizedReason = reason !== null && reason !== undefined
    ? sanitizeDraftText(reason, { logLineFingerprints: fact?.log_line_fingerprints ?? [], checkLogContent: true })
    : null;
  if (sanitizedReason !== null && sanitizedReason.length === 0) {
    throw new MainRedError('--reason 不能为空');
  }
  const head = [
    `修复 ${parsedRepo} main 变红（run ${parsedRunId}）`,
    ...(sanitizedReason ? [`背景：${sanitizedReason}`] : []),
    '修复要求：',
    ...MAIN_RED_FIX_DISPATCH_RULES.map((rule) => `- ${rule}`),
    BUILD_DISPATCH_FOOTER,
  ];
  return head.map((line) => sanitizeDraftText(line)).join('\n');
}

export function buildDraft({
  runId,
  kind,
  fixPr = null,
  reason = null,
  repo = DEFAULT_REPO,
  stateDir = null,
  env = process.env,
}) {
  const parsedRunId = parsePositiveInt(runId, '运行号');
  const parsedRepo = parseRepo(repo);
  if (kind !== 'flaky' && kind !== 'broken' && kind !== 'dispatch') {
    throw new MainRedError(`--kind 必须是 flaky、broken 或 dispatch，当前为：${kind || '空'}`);
  }
  const parsedFixPr = fixPr === null || fixPr === undefined ? null : parsePositiveInt(fixPr, '--fix-pr');

  const filePath = stateFilePath(stateDir, env);
  const state = readState(filePath);
  const fact = latestFactForRun(state, parsedRepo, parsedRunId);
  if (kind === 'dispatch') {
    return buildFixDispatchPrompt({ runId: parsedRunId, reason, repo: parsedRepo, fact });
  }
  const sanitizedReason = reason !== null && reason !== undefined
    ? sanitizeDraftText(reason, { logLineFingerprints: fact?.log_line_fingerprints ?? [], checkLogContent: true })
    : null;
  if (sanitizedReason !== null && sanitizedReason.length === 0) {
    throw new MainRedError('--reason 不能为空');
  }

  let draft;
  if (kind === 'flaky') {
    const cause = sanitizedReason ?? draftReasonForSignature(fact?.signature ?? null);
    draft = `原因：${cause}，和代码无关，已重跑失败作业，转绿后照常合。`;
  } else {
    let causePart;
    if (sanitizedReason) {
      causePart = sanitizedReason;
    } else if (Array.isArray(fact?.merged_prs) && fact.merged_prs.length > 0) {
      const prs = fact.merged_prs.map((n) => `#${n}`).join('、');
      causePart = `main 检查出现代码或配置问题（本次变红前的合入：${prs}），现在从 main 新开的分支也会受影响`;
    } else {
      causePart = 'main 检查出现代码或配置问题，现在从 main 新开的分支也会受影响';
    }
    const actionPart = parsedFixPr !== null
      ? `BUILD 正在修，修复 PR #${parsedFixPr}，合入前请先别手动合并`
      : 'BUILD 正在定位并准备修复 PR，合入前请先别手动合并';
    draft = `原因：${causePart}；${actionPart}。`;
  }

  return sanitizeDraftText(draft);
}

export function parseCliArgs(argv) {
  const [command, ...rest] = argv;
  if (!command || !Object.hasOwn(ALLOWED_FLAGS_BY_COMMAND, command)) {
    throw new MainRedError('用法：main-red.mjs <facts|rerun|draft> <运行号> [选项]');
  }

  const options = {
    command,
    runId: null,
    attempt: null,
    repo: DEFAULT_REPO,
    stateDir: null,
    kind: null,
    fixPr: null,
    reason: null,
    apiBase: null,
  };

  const allowedFlags = ALLOWED_FLAGS_BY_COMMAND[command];
  for (let i = 0; i < rest.length; i += 1) {
    const arg = String(rest[i]);
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const flag = eq >= 0 ? arg.slice(0, eq) : arg;
      if (!allowedFlags.has(flag)) {
        throw new MainRedError(`子命令 ${command} 不支持参数：${flag}`);
      }
      let value;
      if (eq >= 0) {
        value = arg.slice(eq + 1);
      } else {
        value = rest[i + 1];
        if (value === undefined || String(value).startsWith('--')) {
          throw new MainRedError(`参数 ${flag} 缺少值`);
        }
        i += 1;
      }
      if (flag === '--attempt') options.attempt = value;
      else if (flag === '--repo') options.repo = value;
      else if (flag === '--state-dir') options.stateDir = value;
      else if (flag === '--kind') options.kind = value;
      else if (flag === '--fix-pr') options.fixPr = value;
      else if (flag === '--reason') options.reason = value;
      else if (flag === '--api-base') options.apiBase = value;
    } else if (options.runId === null) {
      options.runId = arg;
    } else {
      throw new MainRedError(`多余的位置参数：${arg}`);
    }
  }

  if (options.runId === null) {
    throw new MainRedError(`子命令 ${command} 缺少 <运行号>`);
  }
  return options;
}

export async function main(
  argv = process.argv.slice(2),
  {
    env = process.env,
    nowMs = Date.now(),
    stdout = process.stdout,
    stderr = process.stderr,
    getToken = getInstallationToken,
    fetchImpl = fetch,
    apiBase = null,
  } = {},
) {
  try {
    const parsed = parseCliArgs(argv);
    const resolvedApiBase = apiBase ?? parsed.apiBase ?? env?.MAIN_RED_API_BASE ?? DEFAULT_API_BASE;

    if (parsed.command === 'facts') {
      const result = await collectFacts({
        runId: parsed.runId,
        attempt: parsed.attempt,
        repo: parsed.repo,
        stateDir: parsed.stateDir,
        apiBase: resolvedApiBase,
        env,
        nowMs,
        getToken,
        fetchImpl,
      });
      stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return 0;
    }

    if (parsed.command === 'rerun') {
      const result = await rerunFailedJobs({
        runId: parsed.runId,
        repo: parsed.repo,
        stateDir: parsed.stateDir,
        apiBase: resolvedApiBase,
        env,
        nowMs,
        getToken,
        fetchImpl,
      });
      stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return 0;
    }

    if (parsed.command === 'draft') {
      const text = buildDraft({
        runId: parsed.runId,
        kind: parsed.kind,
        fixPr: parsed.fixPr,
        reason: parsed.reason,
        repo: parsed.repo,
        stateDir: parsed.stateDir,
        env,
      });
      stdout.write(`${text}\n`);
      return 0;
    }

    throw new MainRedError(`未知子命令：${parsed.command}`);
  } catch (error) {
    const exitCode = error instanceof MainRedError ? error.exitCode : 1;
    stderr.write(`${error.message}\n`);
    return exitCode;
  }
}

if (isMain(import.meta.url)) {
  process.exitCode = await main();
}
