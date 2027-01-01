// @ts-check
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { parseIssueRef, PlanError } from './issue.mjs';
import { RunError } from './session-title.mjs';
import { APP_CONFIG, appDefinition, DEFAULT_APP, DEFAULT_OWNER, FALLBACK_APPS, MISSING_INSTALLATION, MISSING_PERMISSION, getInstallationToken } from './app-token.mjs';

const reject = (msg) => { throw new PlanError(msg); };
const rejectRun = (msg) => { throw new RunError(msg); };

/**
 * 夹具里的评论写入：追加到该评论区最后一页（满 100 条开新页），作者取夹具 `api user`，评论 id 全局递增。
 * 纯函数，CLI 夹具与测试共用。
 */
export function fixturePost(fixture, args) {
  const path = args[3];
  const body = (args.find((a) => a.startsWith('body=')) ?? 'body=').slice(5);
  let page = 1;
  while (Array.isArray(fixture[`api ${path}?per_page=100&page=${page + 1}`])) page += 1;
  let key = `api ${path}?per_page=100&page=${page}`;
  if ((fixture[key] ?? []).length >= 100) key = `api ${path}?per_page=100&page=${page + 1}`;
  fixture.__next_comment_id = (fixture.__next_comment_id ?? 1000) + 1;
  const comment = {
    id: fixture.__next_comment_id,
    body,
    user: { login: fixture['api user']?.login ?? 'fixture-user' },
    html_url: `https://github.com/${path.replace(/^repos\//, '')}#issuecomment-${fixture.__next_comment_id}`,
  };
  fixture[key] = [...(fixture[key] ?? []), comment];
  return comment;
}

/** 夹具里的 `gh api -X PATCH repos/<r>/issues/<n>` 或 `repos/<r>/issues/comments/<id>`：改写正文。 */
export function fixturePatch(fixture, args) {
  const path = args[3];
  const body = (args.find((a) => a.startsWith('body=')) ?? 'body=').slice(5);
  const commentMatch = /^(repos\/[^/]+\/[^/]+)\/issues\/comments\/(\d+)$/.exec(String(path ?? ''));
  if (commentMatch) {
    const [, repoPrefix, rawId] = commentMatch;
    const targetId = Number(rawId);
    for (const [key, list] of Object.entries(fixture)) {
      if (!key.startsWith(`api ${repoPrefix}/issues/`) || !key.includes('/comments?per_page=100&page=') || !Array.isArray(list)) continue;
      const idx = list.findIndex((item) => item?.id === targetId);
      if (idx >= 0) {
        const updated = { ...list[idx], body };
        list[idx] = updated;
        return updated;
      }
    }
    throw new Error(`gh 夹具缺少评论: ${path}`);
  }
  const key = `api ${path}`;
  if (!Object.hasOwn(fixture, key)) throw new Error(`gh 夹具缺少: ${key}`);
  fixture[key] = { ...fixture[key], body };
  return fixture[key];
}

export function githubOwner(args, fallback) {
  const repoIndex = args.indexOf('--repo');
  if (repoIndex >= 0 && typeof args[repoIndex + 1] === 'string') return args[repoIndex + 1].split('/')[0];
  const path = args.find((arg) => /^repos\/[^/]+\/[^/]+(?:\/|$)/.test(arg));
  if (path) return path.split('/')[1];
  return fallback;
}

const WRITE_METHODS = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);

// 每次只读调用最多尝试 3 次（首次 + 2 次退避重试：5 秒、15 秒）。
export const DEFAULT_RETRY_DELAYS_MS = Object.freeze([5_000, 15_000]);
// 进程级重试总预算：批准执行对账（reconcile.mjs 520s / reconcile-tick.py 540s）每轮 ~95-146s、~100 次调用；
// 全进程封顶 6 次重试与 60s 退避等待，即使全网偶发故障额外耗时（<= 60s 等待 + 6*12s 请求）也远低于 520s 上限。
export const DEFAULT_PROCESS_MAX_RETRIES = 6;
export const DEFAULT_PROCESS_RETRY_WAIT_MS = 60_000;

const SLEEP_SAB = new Int32Array(new SharedArrayBuffer(4));

function defaultSleep(ms) {
  if (ms > 0) Atomics.wait(SLEEP_SAB, 0, 0, ms);
}

export function createRetryBudget({
  maxRetries = DEFAULT_PROCESS_MAX_RETRIES,
  maxWaitMs = DEFAULT_PROCESS_RETRY_WAIT_MS,
} = {}) {
  return { maxRetries, maxWaitMs, retriesUsed: 0, waitUsedMs: 0 };
}

const processRetryBudget = createRetryBudget();

function writesGitHub(args) {
  return args.some((arg, index) => arg === '-X' && WRITE_METHODS.has(String(args[index + 1] ?? '').toUpperCase()));
}

/** 仅允许纯只读 `gh api` 请求自动重试；凡含写方法或 `-X`/`-f`/`-F`/`--input`/`--method` 等一律视为写请求，绝不自动重试。 */
export function isReadOnlyGhRequest(args) {
  if (!Array.isArray(args) || args.length === 0 || args[0] !== 'api') return false;
  for (let i = 1; i < args.length; i++) {
    const arg = String(args[i]);
    if (arg === '-X' || arg === '--method' || arg.startsWith('-X') || arg.startsWith('--method=')) return false;
    if (arg === '-f' || arg === '-F' || arg === '--raw-field' || arg === '--field' || arg === '--input') return false;
    if (
      arg.startsWith('-f')
      || arg.startsWith('-F')
      || arg.startsWith('--raw-field=')
      || arg.startsWith('--field=')
      || arg.startsWith('--input=')
    ) return false;
    if (WRITE_METHODS.has(arg.toUpperCase())) return false;
  }
  return true;
}

/** 仅对 GitHub 偶发 502/503/504、服务端暂不可用、ECONNRESET 及单次超时重试；4xx（含限流）一律不重试。 */
export function isTransientGhError(error) {
  if (!error) return false;
  const text = [error.stderr, error.stdout, error.message]
    .filter((part) => part !== undefined && part !== null)
    .map(String)
    .join('\n');
  if (/\bHTTP\s+4\d\d\b/i.test(text)) return false;
  if (error.code === 'ETIMEDOUT' || error.code === 'ECONNRESET') return true;
  return /\bHTTP\s+50[234]\b/i.test(text)
    || /No server is currently available/i.test(text)
    || /couldn't respond to your request in time/i.test(text)
    || /\bECONNRESET\b/i.test(text)
    || /connection reset by peer/i.test(text)
    || /\b(?:ETIMEDOUT|i\/o timeout|TLS handshake timeout|context deadline exceeded|Client\.Timeout exceeded)\b/i.test(text);
}

function clearAppCredentials(env) {
  for (const key of Object.keys(env)) {
    if (/_APP_(?:ID|KEY)$/.test(key)) delete env[key];
  }
  for (const name of Object.keys(APP_CONFIG)) {
    const definition = appDefinition(name);
    if (!definition?.envPrefix) continue;
    delete env[`${definition.envPrefix}_APP_ID`];
    delete env[`${definition.envPrefix}_APP_KEY`];
  }
}

export function ghEnvFor(owner, { app = DEFAULT_APP, write = false, env = process.env, token = null, getToken = getInstallationToken, fallback = true, ...options } = {}) {
  let selected = token;
  let selectedApp = app;
  if (!selected && getToken) {
    const result = fallback ? selectAppForOwner(owner, { app, write, env, getToken, ...options }) : { app, token: getToken(owner, { ...options, app, write, env }) };
    selected = result.token;
    selectedApp = result.app;
    if (!selected) {
      process.stderr.write(`personal_fallback: ${owner}\n`);
      return personalGhEnv(env);
    }
  }
  const result = { ...env, GH_TOKEN: selected, GH_PROMPT_DISABLED: '1', GH_HOST: 'github.com', GH_APP: selectedApp };
  for (const key of ['GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'GH_DEBUG']) delete result[key];
  clearAppCredentials(result);
  return result;
}

export function ghAppEnv(owner, options = {}) {
  return ghEnvFor(owner, { ...options, fallback: false });
}

export function selectAppForOwner(owner, { app = DEFAULT_APP, write = false, env = process.env, getToken = getInstallationToken, ...options } = {}) {
  const requested = String(app);
  const candidates = [requested, ...FALLBACK_APPS].filter((name, index, all) => all.findIndex((item) => item.toLowerCase() === name.toLowerCase()) === index);
  for (const candidate of candidates) {
    try {
      const token = getToken(owner, { ...options, app: candidate, write, env });
      return { app: candidate, token };
    } catch (error) {
      const canFallback = error?.code === MISSING_INSTALLATION
        || error?.code === MISSING_PERMISSION
        || /没有 owner .* 的安装/.test(error?.message ?? '');
      if (!canFallback) throw error;
    }
  }
  return { app: null, token: null };
}

export function personalGhEnv(env = process.env) {
  const result = { ...env };
  delete result.GH_TOKEN;
  delete result.GITHUB_TOKEN;
  delete result.GH_ENTERPRISE_TOKEN;
  delete result.GITHUB_ENTERPRISE_TOKEN;
  clearAppCredentials(result);
  return result;
}

// 外部仓库只允许读取 PR 及核实其提交所需的差异，不开放任意 API。
export function isPullRead(args) {
  if (args.length !== 2 || !isReadOnlyGhRequest(args)) return false;
  const path = /^repos\/[\w.-]+\/[\w.-]+\/(.+)$/.exec(args[1])?.[1] ?? '';
  return /^pulls(?:\/\d+(?:\/(?:files|reviews|commits))?)?(?:\?.*)?$/.test(path)
    || /^issues\/\d+\/timeline\?per_page=100&page=\d+$/.test(path)
    || /^commits\/[a-f0-9]{40}(?:\/(?:status|check-runs\?per_page=100))?$/i.test(path)
    || /^compare\/[\w.%-]+\.\.\.[a-f0-9]{40}$/i.test(path);
}

/** @typedef {{delaysMs?: number[], budget?: ReturnType<typeof createRetryBudget>, sleep?: (ms:number) => void}} RetryOptions */
/**
 * @param {string} fixturePath
 * @param {{timeout?: () => number, onCoreRemaining?: (remaining:number) => void, owner?: string, externalPullReads?: boolean, externalBudget?: boolean, retry?: RetryOptions}} [options]
 */
export function ghRunner(
  fixturePath,
  {
    timeout,
    onCoreRemaining,
    owner = process.env.APPROVE_EXEC_OWNER || DEFAULT_OWNER,
    externalPullReads = false,
    externalBudget = false,
    retry = {},
  } = {},
) {
  if (fixturePath) {
    const runFixture = (args) => {
      const fixture = JSON.parse(readFileSync(fixturePath, 'utf8'));
      if (args[1] === '-X' && (args[2] === 'POST' || args[2] === 'PATCH')) {
        const out = args[2] === 'POST' ? fixturePost(fixture, args) : fixturePatch(fixture, args);
        writeFileSync(fixturePath, JSON.stringify(fixture));
        return out;
      }
      const key = args.join(' ');
      if (!Object.hasOwn(fixture, key)) throw new Error(`gh 夹具缺少: ${key}`);
      return fixture[key];
    };
    runFixture.owner = owner;
    runFixture.__login = JSON.parse(readFileSync(fixturePath, 'utf8'))['api user']?.login ?? owner;
    return runFixture;
  }
  const retryDelaysMs = Array.isArray(retry.delaysMs) ? retry.delaysMs : DEFAULT_RETRY_DELAYS_MS;
  const retryBudget = retry.budget ?? processRetryBudget;
  const sleep = retry.sleep ?? defaultSleep;
  const run = (args) => {
    const canRetry = isReadOnlyGhRequest(args);
    const includeHeaders = onCoreRemaining && args[0] === 'api';
    const command = includeHeaders ? [...args, '--include'] : args;
    const targetOwner = githubOwner(args, owner);
    // 只给跨组织的 PR 只读接口使用现有的外仓身份选择，写操作沿用严格 App 身份。
    const externalPull = externalBudget
      ? (args.length === 2 && args[0] === 'api' && args[1] === 'rate_limit') || isPullRead(args)
      : externalPullReads && targetOwner.toLowerCase() !== owner.toLowerCase() && isPullRead(args);
    if (externalBudget && (!externalPull || targetOwner.toLowerCase() !== owner.toLowerCase())) {
      rejectRun('外仓额度只用于该仓的 PR 只读查询');
    }
    const env = externalPull ? ghEnvFor(targetOwner) : ghAppEnv(targetOwner, { write: writesGitHub(args) });
    for (let attempt = 0; ; attempt++) {
      /** @type {import('node:child_process').ExecFileSyncOptionsWithStringEncoding} */
      const options = { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 };
      if (timeout) Object.assign(options, { timeout: timeout(), killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'] });
      try {
        const response = execFileSync('gh', command, { ...options, env });
        if (!includeHeaders) return JSON.parse(response);
        const boundary = /\r?\n\r?\n/.exec(response);
        if (!boundary) reject('gh 响应缺少 HTTP 响应头');
        const headers = response.slice(0, boundary.index);
        const remaining = /^x-ratelimit-remaining:\s*(\d+)\s*$/mi.exec(headers);
        if (remaining && /^x-ratelimit-resource:\s*core\s*$/mi.test(headers)) onCoreRemaining(Number(remaining[1]));
        return JSON.parse(response.slice(boundary.index + boundary[0].length));
      } catch (error) {
        const delayMs = retryDelaysMs[attempt];
        const roundExhausted = Boolean(timeout && timeout() <= 1);
        if (
          canRetry
          && delayMs !== undefined
          && !roundExhausted
          && isTransientGhError(error)
          && retryBudget.retriesUsed < retryBudget.maxRetries
          && retryBudget.waitUsedMs + delayMs <= retryBudget.maxWaitMs
        ) {
          retryBudget.retriesUsed += 1;
          retryBudget.waitUsedMs += delayMs;
          sleep(delayMs);
          continue;
        }
        if (!timeout) throw error;
        const detail = error.code === 'ETIMEDOUT' ? '请求超时' : error.stderr?.trim().split(/\r?\n/)[0] || error.code || error.message;
        throw new Error(`gh ${args.join(' ')}: ${detail}`, { cause: error });
      }
    }
  };
  run.owner = owner;
  run.__login = owner;
  run.__supportsGraphql = true;
  return run;
}

export function countGhCalls(run) {
  const calls = { total: 0, by_repo: {}, other: 0 };
  const gh = (args) => {
    const repo = /^repos\/([^/]+\/[^/]+)\//.exec(args[1])?.[1];
    calls.total++;
    if (repo) calls.by_repo[repo] = (calls.by_repo[repo] ?? 0) + 1;
    else calls.other++;
    return run(args);
  };
  gh.owner = run.owner;
  gh.__login = run.__login;
  if (run.__supportsGraphql) gh.__supportsGraphql = true;
  return { gh, calls };
}

export function readIssue(gh, repo, number) {
  return gh(['api', `repos/${repo}/issues/${number}`]);
}

export function readRoot(gh, ref, listedIssue = null) {
  const root = parseIssueRef(ref);
  const issue = listedIssue ?? readIssue(gh, root.repo, root.number);
  // GitHub 每个父 issue 最多挂 100 个子 issue，一页取完。
  const subs = gh(['api', `repos/${root.repo}/issues/${root.number}/sub_issues?per_page=100`]);
  const children = (Array.isArray(subs) ? subs : []).map((s) => {
    const repo = String(s.repository_url ?? '').split('/').slice(-2).join('/');
    if (!/^[^/]+\/[^/]+$/.test(repo)) reject(`${root.ref} 的子 issue #${s.number} 读不出所在仓`);
    return { repo, issue: typeof s.body === 'string' ? s : readIssue(gh, repo, s.number) };
  });
  return { root: { ...root, issue }, children };
}

const MAX_COMMENT_PAGES = 50;

/** 分页读完一个 issue 的评论（每页 100 条，最多 50 页，超过就拒绝，不拿半截结果查重）。 */
export function readComments(gh, path) {
  const all = [];
  for (let page = 1; page <= MAX_COMMENT_PAGES; page++) {
    const batch = gh(['api', `${path}?per_page=100&page=${page}`]);
    if (!Array.isArray(batch)) rejectRun(`读评论返回的不是数组: ${path} 第 ${page} 页`);
    all.push(...batch);
    if (batch.length < 100) return all;
  }
  rejectRun(`${path} 评论超过 ${MAX_COMMENT_PAGES * 100} 条，无法完整查重`);
}

/** 按仓库和 issue 号分页读取 issue 评论（供派单确认与验收读取界面稿确认评论）。 */
export function readIssueComments(gh, repo, number) {
  return readComments(gh, `repos/${repo}/issues/${number}/comments`);
}

export function ghLogin(gh, owner = gh.__login ?? gh.owner ?? process.env.APPROVE_EXEC_OWNER ?? DEFAULT_OWNER) {
  const login = owner;
  if (typeof login !== 'string' || !login) rejectRun('读不到用于过滤评论的 owner');
  return login;
}

export function ghAuthors(gh, owner = gh.__login ?? gh.owner ?? process.env.APPROVE_EXEC_OWNER ?? DEFAULT_OWNER) {
  return new Set([ghLogin(gh, owner).toLowerCase(), 'praisebuild[bot]']);
}

export function authorAllowed(user, authors) {
  if (!authors) return true;
  const login = String(user?.login ?? user ?? '').toLowerCase();
  if (authors instanceof Set) return authors.has(login);
  return login === String(authors).toLowerCase();
}

const MAX_PR_FILE_PAGES = 30; // GitHub PR 文件列表最多 3000 条

/** 只读分页拉取 PR 改动文件明细（含 filename、status、additions、deletions、patch 等）。 */
export function readPrFileEntries(gh, repo, pr, { maxPages = MAX_PR_FILE_PAGES } = {}) {
  const entries = [];
  for (let page = 1; page <= maxPages; page++) {
    const batch = gh(['api', `repos/${repo}/pulls/${pr}/files?per_page=100&page=${page}`]);
    if (!Array.isArray(batch)) rejectRun(`读 PR #${pr} 改动文件返回的不是数组（第 ${page} 页）`);
    entries.push(...batch);
    if (batch.length < 100) return entries;
  }
  throw new Error(`PR #${pr} 改动文件超过 ${maxPages * 100} 个，无法完整核对范围`);
}

/** 只读读取同一总 issue 下同仓的其他未关闭子 issue（供撞车检查读取其「范围」）。 */
export function readSiblingIssues(gh, parentRef, { excludeRef = null, repo = null } = {}) {
  const { children } = readRoot(gh, parentRef);
  const excludeLower = excludeRef ? excludeRef.toLowerCase() : null;
  const repoLower = repo ? repo.toLowerCase() : null;
  const out = [];
  for (const child of children) {
    const ref = `${child.repo}#${child.issue.number}`;
    if (excludeLower && ref.toLowerCase() === excludeLower) continue;
    if (repoLower && child.repo.toLowerCase() !== repoLower) continue;
    if (child.issue.state !== 'open') continue;
    out.push({ ref, repo: child.repo, issue: child.issue });
  }
  return out;
}

/** 只读读取同仓其他开着的任务 PR 的改动文件列表（排除当前 PR）。 */
export function readOpenTaskPrFiles(gh, repo, openTaskPrs, { excludePr = null } = {}) {
  const seen = new Map();
  for (const [ref, prs] of Object.entries(openTaskPrs ?? {})) {
    for (const p of prs ?? []) {
      const num = Number(p?.number);
      if (!Number.isInteger(num) || num < 1 || num === excludePr) continue;
      if (!seen.has(num)) seen.set(num, ref);
    }
  }
  const out = [];
  for (const [prNum, ref] of seen.entries()) {
    const entries = readPrFileEntries(gh, repo, prNum);
    const files = [...new Set(entries.flatMap((e) => (e.previous_filename ? [e.filename, e.previous_filename] : [e.filename])).filter(Boolean))];
    out.push({ pr: prNum, ref, files });
  }
  return out;
}
