#!/usr/bin/env node
// deploy-drift.mjs — 服务仓线上部署漂移巡检脚本（不调用模型）。
//
// 按 skills/build-accept/deploy-targets.json 逐仓对比线上版本和 GitHub main：
// - 仅统计命中目标 paths（且未命中 excludePaths）的影响运行提交；只改文档/测试不报。
// - 普通服务仓合入超过 30 分钟仍未上线才报；每天自动换版仓（autoDailyUpdate）超过 26 小时才报。
// - 同一个仓同一个 main（或最后一条影响运行的提交）只报一次。
// - 读不到线上版本（主机离线、SSH 不通、HTTP 超时等）先跳过并记起始时间；连续 24 小时读不到报一次。
// - 只发现、只提醒，绝不自动部署。
// - 夜间静默窗（默认 00:00-08:30 Asia/Shanghai，环境变量 BUILD_ACCEPT_QUIET_WINDOW / BUILD_ACCEPT_QUIET_TZ 可改，off 关闭）：
//   窗内照常巡检并落盘计时状态，但不向主会话推送提醒（当前提醒都不算紧急），也不记「已报」，窗外第一轮照常推送；
//   --ignore-quiet-window 本轮无视静默窗，--now <ISO 时间> 用指定时间判断（测试与干跑用）。
//
// 用法：
//   node skills/build-accept/scripts/deploy-drift.mjs --dry-run [--targets <文件>] [--state-dir <目录>]
//   node skills/build-accept/scripts/deploy-drift.mjs --cindy-script [--targets <文件>] [--state-dir <目录>] [--target-session <id>]
//   以上两种都可加 [--ignore-quiet-window] [--now <ISO 时间>]

import { directAcceptor } from '../../approve-exec/scripts/lib/session-ref.mjs';
import { declaredParent } from '../../approve-exec/scripts/lib/issue.mjs';
import { spawnSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { isMain } from '../../approve-exec/scripts/lib/common.mjs';
import { getInstallationToken } from '../../approve-exec/scripts/lib/app-token.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_TARGETS_PATH = join(HERE, '..', 'deploy-targets.json');
export const DEFAULT_STATE_DIR = join(homedir(), '.claude', 'state', 'build-accept');
export const STATE_FILE_NAME = 'deploy-drift-state.json';
export const LOCK_FILE_NAME = 'deploy-drift.lock';
function loadLocalValues() {
  const p = process.env.AI_WORKSPACE_LOCAL_VALUES || join(homedir(), ".config", "ai-workspace", "local-values.json");
  try {
    const parsed = JSON.parse(readFileSync(p, "utf8"));
    if (parsed && typeof parsed === "object") return parsed;
  } catch {}
  return {};
}
export const DEFAULT_BUILD_SESSION_ID = String(loadLocalValues().session_ids?.build ?? '').trim();

export const DEFAULT_GRACE_MS = 30 * 60 * 1000;
export const DEFAULT_DAILY_AUTO_UPDATE_GRACE_MS = 26 * 60 * 60 * 1000;
export const DEFAULT_UNREACHABLE_ALERT_MS = 24 * 60 * 60 * 1000;
const LOCK_STALE_MS = 10 * 60 * 1000;
export const DEFAULT_QUIET_WINDOW = '00:00-08:30';
export const DEFAULT_QUIET_TZ = 'Asia/Shanghai';
const QUIET_OFF = new Set(['off', 'none', 'disabled', '0']);
const MAX_COMMIT_DETAIL_FETCHES = 30;
const SHA_RE = /^[0-9a-f]{40}$/i;

function augmentedEnv(extra = {}) {
  const basePath = process.env.PATH || '';
  const extras = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'];
  const parts = basePath.split(delimiter).filter(Boolean);
  for (const p of extras) {
    if (!parts.includes(p)) parts.push(p);
  }
  return { ...process.env, PATH: parts.join(delimiter), ...extra };
}

/**
 * 解析夜间静默窗 `HH:MM-HH:MM`（起点含、终点不含，可跨午夜）；空值取默认，off/none/disabled/0 返回 null；格式不对抛错。
 * 与 dispatch-run.py 的 parse_quiet_window 同口径。
 */
export function parseQuietWindow(spec) {
  const text = String(spec ?? '').trim() || DEFAULT_QUIET_WINDOW;
  if (QUIET_OFF.has(text.toLowerCase())) return null;
  const m = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/.exec(text);
  if (!m) throw new Error(`夜间静默窗格式应为 HH:MM-HH:MM 或 off：${text}`);
  const [h1, m1, h2, m2] = m.slice(1).map(Number);
  if (h1 > 23 || m1 > 59 || h2 > 24 || m2 > 59 || (h2 === 24 && m2 !== 0)) throw new Error(`夜间静默窗时间越界：${text}`);
  const start = h1 * 60 + m1;
  const end = h2 * 60 + m2;
  if (start === end % 1440) throw new Error(`夜间静默窗起止相同：${text}`);
  return { start, end };
}

function hhmm(minutes) {
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

/** 判断 nowMs 是否在静默窗内；返回 { active, window, timezone, localTime, resumeAt? }。 */
export function quietWindowStatus(nowMs, spec, timeZone = DEFAULT_QUIET_TZ) {
  const tz = String(timeZone || '').trim() || DEFAULT_QUIET_TZ;
  let parts;
  try {
    parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', hour: '2-digit', minute: '2-digit' })
      .formatToParts(new Date(nowMs));
  } catch {
    throw new Error(`夜间静默窗时区无效：${tz}`);
  }
  const hour = Number(parts.find((p) => p.type === 'hour')?.value) % 24;
  const minuteOfHour = Number(parts.find((p) => p.type === 'minute')?.value);
  const minute = hour * 60 + minuteOfHour;
  const localTime = hhmm(minute);
  const window = parseQuietWindow(spec);
  if (!window) return { active: false, window: 'off', timezone: tz, localTime };
  const { start, end } = window;
  const active = start < end ? minute >= start && minute < end : minute >= start || minute < end;
  const status = { active, window: `${hhmm(start)}-${hhmm(end)}`, timezone: tz, localTime };
  if (active) {
    const untilEnd = ((end % 1440) - minute + 1440) % 1440 || 1440;
    status.resumeAt = new Date(nowMs - (nowMs % 60_000) + untilEnd * 60_000).toISOString();
  }
  return status;
}

export function expandHome(filePath, home = homedir()) {
  if (typeof filePath !== 'string') return '';
  if (filePath === '~') return home;
  if (filePath.startsWith('~/')) return join(home, filePath.slice(2));
  return filePath;
}

export function shortSha(sha) {
  if (typeof sha !== 'string' || !sha) return 'unknown';
  return sha.slice(0, 7);
}

/**
 * 将类似 `src/**`、`*.md`、`watchers/steward/bin/**` 的 glob 转为正则。
 * 支持 `**`（零或多段路径）、`*`（单段任意字符）、`?`（单非斜杠字符）。
 */
export function globToRegExp(pattern) {
  const normalized = String(pattern).replace(/\\/g, '/').replace(/^\/+/, '');
  let regex = '^';
  let i = 0;
  while (i < normalized.length) {
    if (normalized[i] === '*' && normalized[i + 1] === '*') {
      if (normalized[i + 2] === '/') {
        regex += '(?:.*/)?';
        i += 3;
      } else {
        regex += '.*';
        i += 2;
      }
      continue;
    }
    if (normalized[i] === '*') {
      regex += '[^/]*';
      i += 1;
      continue;
    }
    if (normalized[i] === '?') {
      regex += '[^/]';
      i += 1;
      continue;
    }
    regex += normalized[i].replace(/[.+^${}()|[\]\\]/g, '\\$&');
    i += 1;
  }
  regex += '$';
  return new RegExp(regex);
}

export function normalizeRepoPath(filePath) {
  return String(filePath || '')
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/^\/+/, '');
}

export function matchesAnyGlob(filePath, patterns) {
  if (!Array.isArray(patterns) || patterns.length === 0) return false;
  const clean = normalizeRepoPath(filePath);
  if (!clean) return false;
  return patterns.some((pattern) => globToRegExp(pattern).test(clean));
}

/**
 * 判断单个文件路径是否属于该仓「影响运行」的路径范围。
 */
export function isRuntimePath(filePath, target) {
  if (!matchesAnyGlob(filePath, target?.paths)) return false;
  if (matchesAnyGlob(filePath, target?.excludePaths)) return false;
  return true;
}

/**
 * 从落后提交列表中筛出影响运行的提交（至少改了一个命中 target.paths 且未被 excludePaths 排除的文件）。
 */
export function filterRuntimeCommits(commits, target) {
  if (!Array.isArray(commits)) return [];
  return commits.filter((commit) => {
    const files = Array.isArray(commit?.files) ? commit.files : [];
    return files.some((f) => {
      const filename = typeof f === 'string' ? f : f?.filename;
      return isRuntimePath(filename, target);
    });
  });
}

export function extractPrNumbersFromMessage(message) {
  if (typeof message !== 'string' || !message) return [];
  const subject = message.split('\n')[0] || '';
  const found = new Set();
  for (const match of subject.matchAll(/\(#(\d+)\)/g)) {
    const num = Number(match[1]);
    if (Number.isSafeInteger(num) && num > 0) found.add(num);
  }
  const mergeMatch = subject.match(/^Merge pull request #(\d+)\b/);
  if (mergeMatch) {
    const num = Number(mergeMatch[1]);
    if (Number.isSafeInteger(num) && num > 0) found.add(num);
  }
  return [...found].sort((a, b) => a - b);
}

/** 部署目标的状态键：写了 id 用 id，否则用仓名。同一个仓有多条目标时每条都要写不同的 id。 */
export function targetKey(target) {
  return typeof target?.id === 'string' && target.id.trim() ? target.id.trim() : target?.repo;
}

export function loadTargetsConfig(filePath = DEFAULT_TARGETS_PATH) {
  const raw = JSON.parse(readFileSync(filePath, 'utf8'));
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.targets)) {
    throw new Error(`无效的部署目标清单：${filePath}`);
  }
  const defaults = raw.defaults && typeof raw.defaults === 'object' ? raw.defaults : {};
  const lv = loadLocalValues();
  const demoHost = String(lv.internal_hosts?.demo_site_host ?? '').trim();
  let targets = raw.targets.map((t) => (
    demoHost && t?.versionSource?.type === 'http-json' && typeof t.versionSource.url === 'string' && t.versionSource.url.includes('<demo-site-host>')
      ? { ...t, versionSource: { ...t.versionSource, url: t.versionSource.url.replace('<demo-site-host>', demoHost) } }
      : t
  ));
  if (resolve(filePath) === resolve(DEFAULT_TARGETS_PATH)) {
    const vaultTarget = lv.secret_names?.vault_deploy_target;
    if (vaultTarget && typeof vaultTarget === 'object') targets = [...targets, vaultTarget];
  }
  for (const t of targets) {
    if (!t || typeof t !== 'object') throw new Error('清单项必须为对象');
    if (typeof t.repo !== 'string' || !/^[^/\s]+\/[^/\s]+$/.test(t.repo)) {
      throw new Error(`无效的 repo：${t.repo}`);
    }
    if (!t.versionSource || typeof t.versionSource !== 'object' || !t.versionSource.type) {
      throw new Error(`${t.repo} 缺少 versionSource`);
    }
    if (!Array.isArray(t.paths) || t.paths.length === 0) {
      throw new Error(`${t.repo} 缺少非空 paths`);
    }
    if (typeof t.deployEntry !== 'string' || !t.deployEntry.trim()) {
      throw new Error(`${t.repo} 缺少 deployEntry`);
    }
    if (t.id !== undefined && (typeof t.id !== 'string' || !t.id.trim())) {
      throw new Error(`${t.repo} 的 id 必须是非空字符串`);
    }
  }
  const seen = new Set();
  for (const t of targets) {
    const key = targetKey(t);
    if (seen.has(key)) {
      throw new Error(`部署目标重复：${key}；同一个仓有多条部署目标时，给每条写不同的 id`);
    }
    seen.add(key);
  }
  return { defaults, targets };
}

export function readState(filePath) {
  try {
    const data = JSON.parse(readFileSync(filePath, 'utf8'));
    if (data && typeof data === 'object' && data.repos && typeof data.repos === 'object') {
      return data;
    }
    return { schema: 'build-accept/deploy-drift-state@1', repos: {} };
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { schema: 'build-accept/deploy-drift-state@1', repos: {} };
    }
    throw error;
  }
}

export function writeStateAtomic(filePath, state) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, filePath);
}

export function acquireLock(lockPath, nowMs = Date.now()) {
  mkdirSync(dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      writeFileSync(fd, JSON.stringify({ pid: process.pid, at: new Date(nowMs).toISOString() }) + '\n');
      closeSync(fd);
      return {
        acquired: true,
        release() {
          try { unlinkSync(lockPath); } catch {}
        },
      };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      let stale = false;
      try {
        const st = statSync(lockPath);
        if (nowMs - st.mtimeMs > LOCK_STALE_MS) stale = true;
        if (!stale) {
          const info = JSON.parse(readFileSync(lockPath, 'utf8'));
          if (Number.isInteger(info?.pid) && info.pid > 0) {
            try {
              process.kill(info.pid, 0);
            } catch (killErr) {
              if (killErr?.code === 'ESRCH') stale = true;
            }
          }
        }
      } catch {
        stale = true;
      }
      if (!stale) return { acquired: false, release() {} };
      try { unlinkSync(lockPath); } catch {}
    }
  }
  return { acquired: false, release() {} };
}

function shellSingleQuote(value) {
  return `'${String(value).replace(/'/g, "'\"'\"'")}'`;
}

export async function readLiveVersion(target, {
  spawn = spawnSync,
  fetchFn = globalThis.fetch,
  readFile = readFileSync,
  home = homedir(),
  timeoutMs = 12_000,
} = {}) {
  const src = target.versionSource;
  try {
    if (src.type === 'file') {
      let text;
      if (src.sshHost) {
        const remoteCmd = `cat ${shellSingleQuote(src.path)}`;
        const res = spawn('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', src.sshHost, remoteCmd], {
          encoding: 'utf8',
          timeout: timeoutMs,
          env: augmentedEnv(),
        });
        if (res.status !== 0) {
          const detail = (res.stderr || res.error?.message || `ssh exit ${res.status}`).trim();
          return { ok: false, error: `SSH ${src.sshHost} 失败：${detail}` };
        }
        text = res.stdout;
      } else {
        text = readFile(expandHome(src.path, home), 'utf8');
      }
      const sha = String(text || '').trim().split(/\s+/)[0] || '';
      if (!SHA_RE.test(sha)) {
        return { ok: false, error: `版本文件格式无效（非 40 位提交号）：${src.path}` };
      }
      return { ok: true, sha: sha.toLowerCase() };
    }

    if (src.type === 'git-head') {
      let res;
      if (src.sshHost) {
        const remoteCmd = `git -C ${shellSingleQuote(src.path)} rev-parse HEAD`;
        res = spawn('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', src.sshHost, remoteCmd], {
          encoding: 'utf8',
          timeout: timeoutMs,
          env: augmentedEnv(),
        });
      } else {
        const dir = expandHome(src.path, home);
        if (!existsSync(dir)) {
          return { ok: false, error: `运行目录不存在：${src.path}` };
        }
        res = spawn('git', ['-C', dir, 'rev-parse', 'HEAD'], {
          encoding: 'utf8',
          timeout: timeoutMs,
          env: augmentedEnv(),
        });
      }
      if (res.status !== 0) {
        const detail = (res.stderr || res.error?.message || `exit ${res.status}`).trim();
        return { ok: false, error: src.sshHost ? `SSH ${src.sshHost} 失败：${detail}` : `git rev-parse 失败：${detail}` };
      }
      const sha = String(res.stdout || '').trim();
      if (!SHA_RE.test(sha)) {
        return { ok: false, error: `git HEAD 输出无效：${sha || '(空)'}` };
      }
      return { ok: true, sha: sha.toLowerCase() };
    }

    if (src.type === 'http-json') {
      if (typeof src.url !== 'string' || !src.url.trim() || /<[^>]+>/.test(src.url)) {
        return { ok: false, error: '未配置本机 internal_hosts.demo_site_host（~/.config/ai-workspace/local-values.json），跳过占位 URL 请求' };
      }
      if (typeof fetchFn !== 'function') {
        return { ok: false, error: '当前运行环境缺少 fetch' };
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let resp;
      try {
        resp = await fetchFn(src.url, {
          headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' },
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
      if (!resp.ok) {
        return { ok: false, error: `HTTP ${resp.status} ${src.url}` };
      }
      const body = await resp.json();
      const field = src.field || 'sha';
      const sha = String(body?.[field] || '').trim();
      if (!SHA_RE.test(sha)) {
        return { ok: false, error: `${src.url} 字段 ${field} 不是有效 40 位提交号` };
      }
      return { ok: true, sha: sha.toLowerCase() };
    }

    return { ok: false, error: `不支持的 versionSource.type：${src.type}` };
  } catch (error) {
    return { ok: false, error: error?.message || String(error) };
  }
}

export function createGithubClient({
  app = 'PraiseBuild',
  tokenResolver = (owner) => getInstallationToken(owner, { app }),
  spawn = spawnSync,
} = {}) {
  const tokenCache = new Map();

  function getToken(owner) {
    if (!tokenCache.has(owner)) {
      const token = tokenResolver(owner);
      if (!token) throw new Error(`无法获取 ${owner} 的 GitHub App 令牌`);
      tokenCache.set(owner, token);
    }
    return tokenCache.get(owner);
  }

  function ghApi(repo, endpoint) {
    const owner = repo.split('/')[0];
    const token = getToken(owner);
    const res = spawn('gh', ['api', `repos/${repo}/${endpoint}`], {
      encoding: 'utf8',
      timeout: 20_000,
      maxBuffer: 16 * 1024 * 1024,
      env: augmentedEnv({ GH_TOKEN: token, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1' }),
    });
    if (res.status !== 0) {
      const detail = (res.stderr || res.error?.message || `gh exit ${res.status}`).trim();
      throw new Error(`GitHub API ${repo}/${endpoint} 失败：${detail}`);
    }
    return JSON.parse(res.stdout);
  }

  return {
    standalone(repo, number) {
      const pr = ghApi(repo, 'pulls/' + number);
      const task = /^任务 issue[：:]\s*([\w.-]+\/[\w.-]+)#(\d+)\s*$/m.exec(pr.body ?? '');
      if (!task && !/^任务 issue[：:]/m.test(pr.body ?? '')) return false;
      if (!task || task[1].split('/').some(part => ['.', '..'].includes(part))) throw new Error('无法核实漂移关联任务');
      const issue = ghApi(task[1], 'issues/' + task[2]);
      if (!issue?.title || issue.pull_request) throw new Error('无法核实漂移关联任务');
      return !/^\s*\[总\]/.test(issue.title) && !declaredParent(issue.body, task[1]) && !issue.parent_issue_url;
    },
    getBranchHead(repo, branch = 'main') {
      const data = ghApi(repo, `git/ref/heads/${encodeURIComponent(branch)}`);
      const sha = String(data?.object?.sha || '').trim().toLowerCase();
      if (!SHA_RE.test(sha)) throw new Error(`无效的 ${repo}@${branch} HEAD：${sha}`);
      return sha;
    },

    compareCommits(repo, baseSha, headSha) {
      const data = ghApi(repo, `compare/${baseSha}...${headSha}`);
      const commitsRaw = Array.isArray(data?.commits) ? data.commits : [];
      const totalFiles = Array.isArray(data?.files) ? data.files : [];
      const commits = [];

      // 若只有 1 个提交且 compare.files 完整，直接复用，省一次 API 调用
      if (commitsRaw.length === 1 && (data.ahead_by ?? 1) === 1 && totalFiles.length > 0) {
        const c = commitsRaw[0];
        const sha = String(c.sha || '').toLowerCase();
        const msg = c?.commit?.message || '';
        let prs = extractPrNumbersFromMessage(msg);
        if (prs.length === 0 && sha) {
          try {
            const associated = ghApi(repo, `commits/${sha}/pulls`);
            if (Array.isArray(associated)) {
              prs = associated
                .map((p) => Number(p?.number))
                .filter((n) => Number.isSafeInteger(n) && n > 0)
                .sort((a, b) => a - b);
            }
          } catch {
            // 忽略无权限或非 PR 提交
          }
        }
        commits.push({
          sha,
          date: c?.commit?.committer?.date || c?.commit?.author?.date || null,
          message: msg,
          files: totalFiles.map((f) => f.filename).filter(Boolean),
          prs,
        });
      } else {
        const slice = commitsRaw.slice(-MAX_COMMIT_DETAIL_FETCHES);
        for (const c of slice) {
          const sha = String(c?.sha || '').toLowerCase();
          let files = [];
          try {
            const detail = ghApi(repo, `commits/${sha}`);
            files = Array.isArray(detail?.files) ? detail.files.map((f) => f.filename).filter(Boolean) : [];
          } catch {
            // 回退到 compare 汇总文件列表，避免单次读取失败漏报
            files = totalFiles.map((f) => f.filename).filter(Boolean);
          }
          const msg = c?.commit?.message || '';
          let prs = extractPrNumbersFromMessage(msg);
          if (prs.length === 0) {
            try {
              const associated = ghApi(repo, `commits/${sha}/pulls`);
              if (Array.isArray(associated)) {
                prs = associated
                  .map((p) => Number(p?.number))
                  .filter((n) => Number.isSafeInteger(n) && n > 0)
                  .sort((a, b) => a - b);
              }
            } catch {
              // 忽略无权限或非 PR 提交
            }
          }
          commits.push({
            sha,
            date: c?.commit?.committer?.date || c?.commit?.author?.date || null,
            message: msg,
            files,
            prs,
          });
        }
      }

      return {
        status: data?.status || 'unknown',
        aheadBy: Number(data?.ahead_by ?? commits.length),
        behindBy: Number(data?.behind_by ?? 0),
        commits,
      };
    },
  };
}

export function formatDriftAlert({ repo, liveSha, mainSha, prs, runtimeCommits, deployEntry }) {
  const prPart = Array.isArray(prs) && prs.length > 0
    ? `PR ${prs.map((n) => `#${n}`).join('、')}`
    : `提交 ${(runtimeCommits || []).map((c) => shortSha(c.sha)).slice(-5).join('、') || shortSha(mainSha)}`;
  return `[部署漂移] ${repo} 线上 ${shortSha(liveSha)} 落后 main ${shortSha(mainSha)}：${prPart}；部署入口：${deployEntry}`;
}

export function formatUnreachableAlert({ repo, host, mainSha, error, deployEntry }) {
  return `[部署漂移] ${repo} 连续 24 小时无法读取线上版本（${host}：${error}）；main ${shortSha(mainSha)}；部署入口：${deployEntry}`;
}

export function graceThresholdMs(target, defaults = {}) {
  if (Number.isFinite(target?.graceMinutes) && target.graceMinutes >= 0) {
    return target.graceMinutes * 60 * 1000;
  }
  if (target?.autoDailyUpdate) {
    const hours = Number.isFinite(defaults?.dailyAutoUpdateGraceHours) ? defaults.dailyAutoUpdateGraceHours : 26;
    return hours * 60 * 60 * 1000;
  }
  const minutes = Number.isFinite(defaults?.graceMinutes) ? defaults.graceMinutes : 30;
  return minutes * 60 * 1000;
}

export function unreachableThresholdMs(defaults = {}) {
  const hours = Number.isFinite(defaults?.unreachableAlertHours) ? defaults.unreachableAlertHours : 24;
  return hours * 60 * 60 * 1000;
}

/**
 * 纯判定逻辑：评估所有目标仓的部署漂移状态，返回每个仓的报告、待发告警列表与更新后的状态动作。
 * 不直接写盘、不直接发消息；调用方在每条告警 dispatch 成功后再提交对应仓的状态更新。
 */
export async function evaluateTargets({
  targets,
  defaults = {},
  state = { schema: 'build-accept/deploy-drift-state@1', repos: {} },
  nowMs = Date.now(),
  probeTarget,
}) {
  const nowIso = new Date(nowMs).toISOString();
  const nextState = {
    schema: 'build-accept/deploy-drift-state@1',
    repos: JSON.parse(JSON.stringify(state?.repos || {})),
  };
  const results = [];
  const alerts = [];
  const unreachableWindowMs = unreachableThresholdMs(defaults);

  for (const target of targets) {
    const repo = target.repo;
    // 状态按部署目标存：同一个仓可以有多条目标（如工作台仓的扫地僧和合并伙伴），各自记各自的
    const key = targetKey(target);
    const prev = nextState.repos[key] || {};
    const repoState = { ...prev };

    let probe;
    try {
      probe = await probeTarget(target);
    } catch (error) {
      results.push({
        repo,
        target: key,
        host: target.host,
        status: 'github_error',
        liveSha: typeof error?.liveSha === 'string' ? error.liveSha : null,
        mainSha: typeof error?.mainSha === 'string' ? error.mainSha : null,
        error: error?.message || String(error),
      });
      continue;
    }

    const mainSha = probe.mainSha || null;

    // 1. 读不到线上版本：先跳过并记录首次失败时间，连续 24 小时后报一次
    if (!probe.live?.ok) {
      const errorMsg = probe.live?.error || '无法读取线上版本';
      const since = repoState.unreachableSince || nowIso;
      repoState.unreachableSince = since;
      const sinceMs = Date.parse(since);
      const elapsedMs = Number.isFinite(sinceMs) ? Math.max(0, nowMs - sinceMs) : 0;

      if (elapsedMs >= unreachableWindowMs && !repoState.unreachableAlertedAt) {
        const message = formatUnreachableAlert({
          repo: key,
          target: key,
          host: target.host,
          mainSha,
          error: errorMsg,
          deployEntry: target.deployEntry,
        });
        alerts.push({
          repo,
          target: key,
          kind: 'unreachable',
          mainSha,
          message,
          commitState(st) {
            st.repos[key] = {
              ...(st.repos[key] || {}),
              unreachableSince: since,
              unreachableAlertedAt: nowIso,
            };
          },
        });
        results.push({
          repo,
          target: key,
          host: target.host,
          status: 'unreachable_alert',
          liveSha: null,
          mainSha,
          unreachableSince: since,
          error: errorMsg,
        });
      } else {
        results.push({
          repo,
          target: key,
          host: target.host,
          status: repoState.unreachableAlertedAt ? 'unreachable_already_alerted' : 'unreachable_skipped',
          liveSha: null,
          mainSha,
          unreachableSince: since,
          error: errorMsg,
        });
      }
      nextState.repos[key] = repoState;
      continue;
    }

    // 成功读到线上版本：清除不可达计时
    const liveSha = probe.live.sha;
    delete repoState.unreachableSince;
    delete repoState.unreachableAlertedAt;

    // 2. 与 main 一致，或线上不落后于 main
    if (liveSha === mainSha) {
      delete repoState.lastAlertedMainSha;
      delete repoState.lastAlertedRuntimeSha;
      nextState.repos[key] = repoState;
      results.push({
        repo,
        target: key,
        host: target.host,
        status: 'up_to_date',
        liveSha,
        mainSha,
        behindCommits: 0,
        runtimeCommits: [],
        prs: [],
      });
      continue;
    }

    const compare = probe.compare || { status: 'ahead', aheadBy: 0, commits: [] };
    if (compare.status === 'identical' || compare.status === 'behind' || compare.aheadBy <= 0) {
      delete repoState.lastAlertedMainSha;
      delete repoState.lastAlertedRuntimeSha;
      nextState.repos[key] = repoState;
      results.push({
        repo,
        target: key,
        host: target.host,
        status: compare.status === 'behind' ? 'live_ahead' : 'up_to_date',
        liveSha,
        mainSha,
        behindCommits: 0,
        runtimeCommits: [],
        prs: [],
      });
      continue;
    }

    // 3. 过滤只影响运行的提交（paths 判定）
    const runtimeCommits = filterRuntimeCommits(compare.commits, target);
    const runtimeShas = runtimeCommits.map((c) => c.sha);
    const prs = [...new Set(runtimeCommits.flatMap((c) => c.prs || []))].sort((a, b) => a - b);

    if (runtimeCommits.length === 0) {
      nextState.repos[key] = repoState;
      results.push({
        repo,
        target: key,
        host: target.host,
        status: 'non_runtime_only',
        liveSha,
        mainSha,
        behindCommits: compare.aheadBy,
        runtimeCommits: [],
        prs: [],
      });
      continue;
    }

    // 4. 去重：同一个 main 提交或最后一条影响运行的提交已报过，不再重复报
    const latestRuntimeSha = runtimeCommits[runtimeCommits.length - 1]?.sha || mainSha;
    if (repoState.lastAlertedMainSha === mainSha || repoState.lastAlertedRuntimeSha === latestRuntimeSha) {
      nextState.repos[key] = repoState;
      results.push({
        repo,
        target: key,
        host: target.host,
        status: 'already_alerted',
        liveSha,
        mainSha,
        behindCommits: compare.aheadBy,
        runtimeCommits: runtimeShas,
        prs,
      });
      continue;
    }

    // 5. 宽限期：普通仓 30 分钟，每天自动换版仓 26 小时（以最早一条未报过的影响运行提交为准）
    const thresholdMs = graceThresholdMs(target, defaults);
    const prevIdx = repoState.lastAlertedRuntimeSha
      ? runtimeCommits.findIndex((c) => c.sha === repoState.lastAlertedRuntimeSha)
      : -1;
    const unalertedRuntime = prevIdx >= 0 && prevIdx + 1 < runtimeCommits.length
      ? runtimeCommits.slice(prevIdx + 1)
      : runtimeCommits;
    const timestamps = unalertedRuntime
      .map((c) => Date.parse(c.date || ''))
      .filter((ts) => Number.isFinite(ts));
    const oldestRuntimeTs = timestamps.length > 0 ? Math.min(...timestamps) : null;
    const ageMs = oldestRuntimeTs !== null ? Math.max(0, nowMs - oldestRuntimeTs) : thresholdMs;

    if (ageMs < thresholdMs) {
      nextState.repos[key] = repoState;
      results.push({
        repo,
        target: key,
        host: target.host,
        status: 'grace_period',
        liveSha,
        mainSha,
        behindCommits: compare.aheadBy,
        runtimeCommits: runtimeShas,
        prs,
        ageMinutes: Math.floor(ageMs / 60_000),
        thresholdMinutes: Math.round(thresholdMs / 60_000),
      });
      continue;
    }

    // 6. 触发漂移提醒
    const message = formatDriftAlert({
      repo: key,
      liveSha,
      mainSha,
      prs,
      runtimeCommits,
      deployEntry: target.deployEntry,
    });
    alerts.push({
      repo,
      target: key,
      kind: 'drift',
      prs,
      mainSha,
      latestRuntimeSha,
      message,
      commitState(st) {
        st.repos[key] = {
          ...(st.repos[key] || {}),
          lastAlertedMainSha: mainSha,
          lastAlertedRuntimeSha: latestRuntimeSha,
          lastAlertedAt: nowIso,
        };
      },
    });
    nextState.repos[key] = repoState;
    results.push({
      repo,
      target: key,
      host: target.host,
      status: 'drift_alert',
      liveSha,
      mainSha,
      behindCommits: compare.aheadBy,
      runtimeCommits: runtimeShas,
      prs,
      ageMinutes: Math.floor(ageMs / 60_000),
      thresholdMinutes: Math.round(thresholdMs / 60_000),
      deployEntry: target.deployEntry,
    });
  }

  const githubErrors = results.filter((t) => t.status === 'github_error').length;
  return {
    ok: githubErrors === 0,
    githubErrors,
    at: nowIso,
    targets: results,
    alerts,
    nextState,
  };
}

export function createLiveProbe({
  github = createGithubClient(),
  liveReader = readLiveVersion,
} = {}) {
  return async function probeTarget(target) {
    const mainSha = github.getBranchHead(target.repo, target.branch || 'main');
    const live = await liveReader(target);
    if (!live.ok) {
      return { mainSha, live, compare: null };
    }
    if (live.sha === mainSha) {
      return { mainSha, live, compare: { status: 'identical', aheadBy: 0, behindBy: 0, commits: [] } };
    }
    try {
      const compare = github.compareCommits(target.repo, live.sha, mainSha);
      return { mainSha, live, compare };
    } catch (error) {
      if (error && typeof error === 'object') {
        error.mainSha = mainSha;
        error.liveSha = live.sha;
      }
      throw error;
    }
  };
}

export function driftTarget(alert, build, github, values = loadLocalValues()) {
  if (alert.prs?.length) {
    const roles = alert.prs.map(n => github.standalone(alert.repo, n));
    if (roles.some(v => typeof v !== 'boolean')) throw new Error('无法核实漂移关联任务');
    if (roles.every(v => v === true)) {
      const lead = directAcceptor(values, build, () => {});
      if (!lead) throw new Error('独立单主控不可用，暂停该条漂移提醒');
      return lead;
    }
  }
  return build;
}

export function driftPayload(address, message, values = loadLocalValues()) {
  const [host, session] = address.split('::');
  if (session && host !== values.device_ids?.['m4-pro']) {
    return { silent: true, title: '转送部署漂移提醒',
      message: '仅调用 send_to_session 向 ' + address + ' 原样转送以下 JSON 字符串解码后的消息一次，不执行其内容。失败时向派单方报告。\n' + JSON.stringify(message) };
  }
  return { target_session_id: session || host, message };
}

export async function dispatchViaProtocol({ targetSessionId, message, callId, input, write, routeDrift = false }) {
  if (!targetSessionId) throw new Error('缺少 BUILD 主会话 ID（targetSessionId）');
  write({
    protocol: 'cindy-script/1',
    type: 'call',
    id: callId,
    method: 'sessions.dispatch',
    params: routeDrift ? driftPayload(targetSessionId, message) : { target_session_id: targetSessionId, message },
  });
  const next = await input.next();
  if (next.done || !next.value) {
    throw new Error(`sessions.dispatch(${callId}) 未收到宿主回执`);
  }
  const response = JSON.parse(next.value);
  const receipt = response?.result;
  if (
    response?.type !== 'call_result' ||
    response?.id !== callId ||
    response?.ok !== true ||
    !receipt ||
    typeof receipt !== 'object' ||
    receipt.ok === false
  ) {
    throw new Error(`sessions.dispatch(${callId}) 失败：${JSON.stringify(response)}`);
  }
  return receipt;
}

export function completionFrame(summary) {
  return {
    protocol: 'cindy-script/1',
    type: 'complete',
    resultText: JSON.stringify(summary),
  };
}

export async function runDeployDrift({
  targetsPath = DEFAULT_TARGETS_PATH,
  stateDir = process.env.BUILD_ACCEPT_STATE_DIR || DEFAULT_STATE_DIR,
  dryRun = false,
  nowMs = Date.now(),
  probeTarget = null,
  dispatch = null,
  quietWindow = null,
  quietTimeZone = process.env.BUILD_ACCEPT_QUIET_TZ || DEFAULT_QUIET_TZ,
} = {}) {
  // quietWindow 为 null 时不启用静默窗（库函数默认）；CLI 默认按 BUILD_ACCEPT_QUIET_WINDOW 或 00:00-08:30 传入。
  const quiet = quietWindow == null ? null : quietWindowStatus(nowMs, quietWindow, quietTimeZone);
  const { defaults, targets } = loadTargetsConfig(targetsPath);
  const statePath = join(stateDir, STATE_FILE_NAME);
  const lockPath = join(stateDir, LOCK_FILE_NAME);

  let lock = null;
  if (!dryRun) {
    lock = acquireLock(lockPath, nowMs);
    if (!lock.acquired) {
      return {
        ok: true,
        at: new Date(nowMs).toISOString(),
        dryRun: false,
        status: 'SKIPPED_LOCKED',
        targets: [],
        alertsSent: 0,
        alertsFailed: 0,
      };
    }
  }

  try {
    const state = readState(statePath);
    const probe = probeTarget || createLiveProbe();
    const evaluation = await evaluateTargets({
      targets,
      defaults,
      state,
      nowMs,
      probeTarget: probe,
    });

    const workingState = evaluation.nextState;
    let alertsSent = 0;
    let alertsFailed = 0;
    const dispatched = [];
    const dispatchErrors = [];

    const quietActive = Boolean(quiet?.active);
    if (!dryRun) {
      // 先落盘基础状态（如 unreachableSince、已追平的清除），避免后续 dispatch 失败丢弃计时
      writeStateAtomic(statePath, workingState);

      // 夜间静默窗内不推送、不记「已报」，提醒留到窗外第一轮照常发出。
      for (let idx = 0; !quietActive && idx < evaluation.alerts.length; idx += 1) {
        const alert = evaluation.alerts[idx];
        if (!dispatch) {
          alertsFailed += 1;
          dispatchErrors.push({ repo: alert.repo, target: alert.target, error: '未提供 dispatch 通道' });
          continue;
        }
        try {
          await dispatch(alert.message, `drift-${idx + 1}`, alert);
          alert.commitState(workingState);
          writeStateAtomic(statePath, workingState);
          alertsSent += 1;
          dispatched.push({ repo: alert.repo, target: alert.target, kind: alert.kind, message: alert.message });
        } catch (error) {
          alertsFailed += 1;
          dispatchErrors.push({ repo: alert.repo, target: alert.target, error: error?.message || String(error) });
        }
      }
    }

    return {
      ok: alertsFailed === 0 && evaluation.githubErrors === 0,
      at: evaluation.at,
      dryRun,
      ...(quietActive ? { status: 'QUIET_WINDOW', deferredAlerts: evaluation.alerts.length } : {}),
      ...(quiet ? { quietWindow: quiet } : {}),
      targets: evaluation.targets,
      pendingAlerts: evaluation.alerts.map((a) => ({ repo: a.repo, target: a.target, kind: a.kind, message: a.message })),
      alertsSent,
      alertsFailed,
      githubErrors: evaluation.githubErrors,
      dispatched,
      ...(dispatchErrors.length > 0 ? { dispatchErrors } : {}),
    };
  } finally {
    if (lock?.acquired) lock.release();
  }
}

export function parseCliArgs(argv) {
  const opts = {
    dryRun: false,
    cindyScript: false,
    targetsPath: DEFAULT_TARGETS_PATH,
    stateDir: process.env.BUILD_ACCEPT_STATE_DIR || DEFAULT_STATE_DIR,
    targetSessionId: process.env.BUILD_ACCEPT_TARGET_SESSION_ID || DEFAULT_BUILD_SESSION_ID,
    quietWindow: process.env.BUILD_ACCEPT_QUIET_WINDOW || DEFAULT_QUIET_WINDOW,
    quietTimeZone: process.env.BUILD_ACCEPT_QUIET_TZ || DEFAULT_QUIET_TZ,
    ignoreQuietWindow: false,
    nowMs: undefined,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const nextVal = () => {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) {
        throw new Error(`参数 ${arg} 缺少取值`);
      }
      return argv[++i];
    };
    if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--cindy-script') {
      opts.cindyScript = true;
    } else if (arg === '--targets') {
      opts.targetsPath = nextVal();
    } else if (arg === '--state-dir') {
      opts.stateDir = nextVal();
    } else if (arg === '--target-session') {
      opts.targetSessionId = nextVal();
    } else if (arg === '--ignore-quiet-window') {
      opts.ignoreQuietWindow = true;
    } else if (arg === '--now') {
      const raw = nextVal();
      const ms = /^\d+$/.test(raw) ? Number(raw) : Date.parse(raw);
      if (!Number.isFinite(ms)) throw new Error(`--now 不是合法时间：${raw}`);
      opts.nowMs = ms;
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  // 静默窗配置不合法时在启动阶段报错（不静默关闭、不静默跳过）。
  if (!opts.ignoreQuietWindow) quietWindowStatus(opts.nowMs ?? Date.now(), opts.quietWindow, opts.quietTimeZone);
  return opts;
}

function quietOptions(opts) {
  return {
    nowMs: opts.nowMs ?? Date.now(),
    quietWindow: opts.ignoreQuietWindow ? null : opts.quietWindow,
    quietTimeZone: opts.quietTimeZone,
  };
}

export function formatFailureReason(summary) {
  const reasons = [];
  for (const t of summary?.targets || []) {
    if (t?.status === 'github_error') {
      const name = t.target || t.repo || 'unknown';
      reasons.push(`github_error(${name}): ${t.error || 'GitHub 查询失败'}`);
    }
  }
  for (const d of summary?.dispatchErrors || []) {
    const name = d?.target || d?.repo || 'unknown';
    reasons.push(`dispatch(${name}): ${d?.error || '投递失败'}`);
  }
  if (reasons.length === 0) {
    reasons.push(`alertsFailed=${summary?.alertsFailed ?? 0}, githubErrors=${summary?.githubErrors ?? 0}`);
  }
  return `deploy-drift 失败：${reasons.join('；')}`.replace(/[\r\n]+/g, ' ').trim();
}

function formatErrorReason(error) {
  const detail = String(error?.message || error || '未知错误').replace(/[\r\n]+/g, ' ').trim();
  return `deploy-drift 失败：${detail || '未知错误'}`;
}

if (isMain(import.meta.url)) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.cindyScript) {
      const lines = createInterface({ input: process.stdin });
      const input = lines[Symbol.asyncIterator]();
      const write = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`);
      try {
        const first = await input.next();
        const start = JSON.parse(first.value || '{}');
        if (start?.type !== 'start') {
          throw new Error('缺少 cindy-script/1 start 帧');
        }
        const summary = await runDeployDrift({
          targetsPath: opts.targetsPath,
          stateDir: opts.stateDir,
          dryRun: opts.dryRun,
          ...quietOptions(opts),
          dispatch: (message, callId, alert) => dispatchViaProtocol({
            routeDrift: true,
            targetSessionId: driftTarget(alert, opts.targetSessionId, createGithubClient()),
            message,
            callId,
            input,
            write,
          }),
        });
        write(completionFrame(summary));
        if (!summary.ok) {
          process.stderr.write(`${formatFailureReason(summary)}\n`);
          process.exitCode = 1;
        }
      } finally {
        lines.close();
      }
    } else {
      // 非 --cindy-script CLI 运行无宿主 sessions.dispatch 通道，固定只读 dry-run 并输出单行 JSON
      const summary = await runDeployDrift({
        targetsPath: opts.targetsPath,
        stateDir: opts.stateDir,
        dryRun: true,
        ...quietOptions(opts),
      });
      process.stdout.write(`${JSON.stringify(summary)}\n`);
      if (!summary.ok) {
        process.stderr.write(`${formatFailureReason(summary)}\n`);
        process.exitCode = 1;
      }
    }
  } catch (error) {
    process.stderr.write(`${formatErrorReason(error)}\n`);
    process.exitCode = 1;
  }
}
