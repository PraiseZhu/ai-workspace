#!/usr/bin/env node
// 全设备扫地僧单机代理（跨 macOS / Windows / Linux）：
//   inventory [--json] [--no-fetch] [--ai-agent <dir>] [--config <file>]
//     → 只读采集本机磁盘、Cindy 会话状态、进程占用、工作树与分支快照（零删除）。
//   execute --plan <plan.json> [--dry-run] [--json]
//     → 本机互斥锁 + 二次 TOCTOU 复验 + 本机 30 天恢复包存证复验 + 原子回收。
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, hostname } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  defaultCindyAppData,
  isExcludedRepoScanPath,
  isForbiddenPath,
  listRecoveryRoots,
  normalizePathForCompare,
  resolveRecycleRoot,
  selectProfileMainDatabases,
} from './lib/cindy-profile.mjs';
import { evaluateLsofResult } from './lib/lsof-parse.mjs';
import { readCindyWorkspacePaths } from './lib/sqlite-readonly.mjs';
import { reclaimCliSessions, scanCliSessions } from './cli-session-reclaim.mjs';
import {
  evaluateBranchEquivalence,
  hasKeepName,
  isCindyManagedWorktree,
  isProtectedBranchName,
} from './lib/branch-equivalence.mjs';
import {
  githubRemoteSlug,
  lookupGitHubForkParent,
  remoteIdentity,
  sweeperGhPath,
  toNumberTokens,
} from './cleanup-provider.mjs';
import {
  allCommitsOnDefault,
  isWorktreeCleanForDirectDelete,
  toSweeperPath,
} from './merged-cleanup.mjs';
import {
  assertRecoverySourceUnchanged,
  captureRecovery,
  DEFAULT_RECOVERY_MAX_BYTES,
  readShallowBoundary,
  REGENERABLE_DIRS,
  restoreBundleObjects,
  verifyRecovery,
} from './cleanup-recovery.mjs';
import { companyGitHost } from './lib/local-values.mjs';
import { parsePorcelainWorktrees } from './repo-worktrees-core.mjs';
import { GIT_ENV as CLEAN_GIT_ENV, parsePorcelainV2Status } from './repo-worktrees.mjs';
import { inspectRuntimeReferences } from './runtime-references.mjs';
import {
  lookupSessionBranchOwnership,
  physicalPath,
  readOwnershipSnapshot,
  readSessionFacts,
  readSessionsCrossPlatform,
  resolveHistoricalWorktreePaths,
  resolveRecordedOwnership,
} from './session-evidence.mjs';

const EXCLUDED_DIRS = new Set(['node_modules', '.git', '.worktrees', '.cindy-worktrees', '.xdt-worktrees', '.claude', '_tmp', '_backup', 'dist', 'build']);
const TERMINAL_STATUSES = new Set(['archived', 'deleted']);
const WATCHED_PROCESS_RE = /(?:^|[\\/])(?:agy|claude|codex|git|node|python3?|vitest|npm|pnpm|yarn|cargo|go|opencode|pi|pytest|jest|playwright|chrome|chromium)(?:\.exe)?$/i;
const LOCK_STALE_MS = 20 * 60 * 1000;
const SHALLOW_DEEPEN_COMMITS = 128;
const SHALLOW_ATTEMPT_LIMIT = 4;
const FORK_PARENT_TTL_MS = 24 * 3_600_000;
const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', LC_ALL: 'C' };
const ISOLATED_GIT_ENV = { ...CLEAN_GIT_ENV, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', LC_ALL: 'C' };
delete ISOLATED_GIT_ENV.GIT_SHALLOW_FILE;

function runGit(repoRoot, args, { timeout = 20_000, isolated = false, raw = false } = {}) {
  const res = spawnSync('git', ['-C', repoRoot, ...args], {
    encoding: 'utf8',
    timeout,
    env: { ...(isolated ? ISOLATED_GIT_ENV : GIT_ENV), PATH: process.env.PATH },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    ok: !res.error && res.status === 0,
    status: res.status ?? -1,
    stdout: raw ? (res.stdout || '') : (res.stdout || '').trim(),
    stderr: (res.stderr || '').trim(),
    error: res.error ? String(res.error.message || res.error) : null,
  };
}

function inspectWorktreeDirtyState(wtPath) {
  const res = runGit(wtPath, ['status', '--porcelain=v2', '-z', '--untracked-files=all'], { raw: true });
  if (!res.ok) {
    return {
      ok: false,
      dirty: true,
      dirtyKind: 'unknown',
      trackedDirty: true,
      untrackedOnly: false,
      tracked: 0,
      untracked: 0,
      untrackedPaths: [],
    };
  }
  return parsePorcelainV2Status(res.stdout);
}

function tryGit(repoRoot, args, opts) {
  const r = runGit(repoRoot, args, opts);
  return r.ok ? r.stdout : null;
}

function sha256(value) {
  return createHash('sha256').update(String(value)).digest('hex');
}

function parseJsonArrayField(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.filter((v) => typeof v === 'string');
  try {
    const parsed = JSON.parse(String(raw));
    return Array.isArray(parsed) ? parsed.filter((v) => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

export function detectFreeBytes(targetDir) {
  try {
    const probe = existsSync(targetDir) ? targetDir : homedir();
    const st = statfsSync(probe);
    return Number(st.bavail) * Number(st.bsize);
  } catch {
    return null;
  }
}

export function directorySizeBytes(rootDir, maxEntries = 20_000) {
  if (!existsSync(rootDir)) return 0;
  let total = 0;
  let seen = 0;
  const stack = [rootDir];
  while (stack.length && seen < maxEntries) {
    const cur = stack.pop();
    let entries;
    try { entries = readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      seen += 1;
      const full = join(cur, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) stack.push(full);
      else if (e.isFile()) {
        try { total += statSync(full).size; } catch {}
      }
    }
  }
  return total;
}

/**
 * 发现本机工作区下的所有业务 Git 仓库（同时覆盖 Claude/projects 与 Antigravity/projects），
 * 严格跳过黑名单路径（如 Windows LocationLock / .gemini）。
 */
export function discoverWorkspaceRepos({
  aiAgentDir,
  scanRoots,
  extraRoots = [],
  dynamicRoots = [],
  scanDepth = 3,
  platform = process.platform,
  skipGitRepos = false,
} = {}) {
  if (skipGitRepos) return { repos: [], errors: [] };
  const base = aiAgentDir || join(homedir(), 'AI-Agent');
  const roots = Array.isArray(scanRoots) && scanRoots.length > 0
    ? [...scanRoots, ...extraRoots]
    : [
        join(base, 'Claude', 'projects'),
        join(base, 'Antigravity', 'projects'),
        join(base, 'Claude', 'capabilities', 'source', 'tools'),
        join(base, 'Claude', 'capabilities', 'source', 'Review-pr'),
        ...extraRoots,
      ];
  const seenCommon = new Map();
  const errors = [];

  const walk = (dir, depth) => {
    if (isExcludedRepoScanPath(dir) || isForbiddenPath(dir) || !existsSync(dir)) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch {
      errors.push({ path: dir, reason: '目录不可读' });
      return;
    }
    if (entries.some((e) => e.name === '.git')) {
      const top = tryGit(dir, ['rev-parse', '--show-toplevel']);
      const common = tryGit(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
      if (top && common && normalizePathForCompare(top, platform) === normalizePathForCompare(dir, platform)) {
        const key = normalizePathForCompare(common, platform);
        if (!seenCommon.has(key)) seenCommon.set(key, { common, root: dir });
      } else {
        errors.push({ path: dir, reason: 'Git 仓库身份核验失败' });
      }
      return;
    }
    if (depth >= scanDepth) return;
    for (const e of entries) {
      if (!e.isDirectory() || e.isSymbolicLink()) continue;
      if (EXCLUDED_DIRS.has(e.name) || e.name.startsWith('.sync-conflict')) continue;
      walk(join(dir, e.name), depth + 1);
    }
  };

  for (const r of roots) walk(r, 0);
  for (const rawDir of dynamicRoots || []) {
    if (!rawDir || typeof rawDir !== 'string') continue;
    if (isExcludedRepoScanPath(rawDir) || isForbiddenPath(rawDir) || !existsSync(rawDir)) continue;
    const top = tryGit(rawDir, ['rev-parse', '--show-toplevel']);
    if (!top) continue;
    if (isExcludedRepoScanPath(top) || isForbiddenPath(top)) continue;
    const common = tryGit(top, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    if (!common) continue;
    const primaryRoot = basename(common) === '.git' && existsSync(dirname(common)) ? dirname(common) : top;
    if (isExcludedRepoScanPath(primaryRoot) || isForbiddenPath(primaryRoot)) continue;
    const key = normalizePathForCompare(common, platform);
    if (!seenCommon.has(key)) seenCommon.set(key, { common, root: primaryRoot });
  }
  return { repos: [...seenCommon.values()], errors };
}

/**
 * 解析本机 Cindy 数据库集合，返回活跃会话路径集合、终态会话路径集合以及 cindy/<name> 关联 PR 映射。
 */
export async function collectLocalCindySessions({ appData, platform = process.platform, databasesOverride } = {}) {
  const dbs = databasesOverride
    ? databasesOverride.map((db) => ({ db }))
    : selectProfileMainDatabases(appData ?? defaultCindyAppData(platform));
  if (dbs.length === 0) {
    return {
      ok: true,
      databases: [],
      activePaths: new Set(),
      terminalPaths: new Set(),
      cindyWorktreePrs: new Map(),
      cindyWorktreeByPath: new Map(),
      schemaWarnings: [],
    };
  }

  const activePaths = new Set();
  const terminalPaths = new Set();
  const cindyWorktreePrs = new Map();
  const cindyWorktreeByPath = new Map();
  const activeIdsByPath = new Map();
  const schemaWarnings = [];

  for (const { db } of dbs) {
    const res = await readSessionsCrossPlatform(db);
    if (!res.ok) {
      return {
        ok: false,
        reason: res.reason,
        database: db,
        databases: dbs.map((d) => d.db),
        activePaths,
        terminalPaths,
        cindyWorktreePrs,
        cindyWorktreeByPath,
        schemaWarnings: [res.reason],
      };
    }
    for (const row of res.rows) {
      const status = String(row.status || '').toLowerCase();
      const isTerminal = TERMINAL_STATUSES.has(status);
      const referenced = [
        row.worktreePath,
        row.workingDir,
        ...parseJsonArrayField(row.extraDirs),
        ...parseJsonArrayField(row.writableDirs),
      ].filter(Boolean);

      for (const rawPath of referenced) {
        const norm = normalizePathForCompare(rawPath, platform);
        if (!norm) continue;
        if (isTerminal) terminalPaths.add(norm);
        else {
          activePaths.add(norm);
          if (row.id) {
            if (!activeIdsByPath.has(norm)) activeIdsByPath.set(norm, new Set());
            activeIdsByPath.get(norm).add(row.id);
          }
        }
      }

      // 记录 cindy/<name> 工作树关联过的会话终态与 PR 号
      if (row.worktreePath) {
        const m = String(row.worktreePath).replace(/\\/g, '/').match(/\.cindy-worktrees\/([\w.-]+)$/);
        if (m) {
          const wtName = m[1];
          const entry = cindyWorktreePrs.get(wtName) || { active: false, prs: new Set(), sessions: 0, activeIds: new Set() };
          entry.sessions += 1;
          if (!isTerminal) {
            entry.active = true;
            if (row.id) entry.activeIds.add(row.id);
          }
          if (row.prNumber) entry.prs.add(Number(row.prNumber));
          cindyWorktreePrs.set(wtName, entry);

          const pathKey = safePhysical(row.worktreePath) || normalizePathForCompare(row.worktreePath, platform);
          if (pathKey) {
            const byPath = cindyWorktreeByPath.get(pathKey) || { active: false, prs: new Set(), sessions: 0, activeIds: new Set() };
            byPath.sessions += 1;
            if (!isTerminal) {
              byPath.active = true;
              if (row.id) byPath.activeIds.add(row.id);
            }
            if (row.prNumber) byPath.prs.add(Number(row.prNumber));
            cindyWorktreeByPath.set(pathKey, byPath);
          }
        }
      }
    }
  }

  return {
    ok: true,
    databases: dbs.map((d) => d.db),
    activePaths,
    terminalPaths,
    cindyWorktreePrs,
    cindyWorktreeByPath,
    activeIdsByPath,
    schemaWarnings,
  };
}

/** 引用某个目录的未归档会话 id；判定范围与 isPathInSet 一致（目录本身、其子目录或其上级目录被会话引用都算）。 */
export function selectActiveSessionIds(targetPath, activeIdsByPath, platform = process.platform) {
  if (!targetPath || !activeIdsByPath) return [];
  const norm = normalizePathForCompare(targetPath, platform);
  if (!norm) return [];
  const ids = new Set();
  for (const [p, set] of activeIdsByPath) {
    if (p === norm || p.startsWith(`${norm}/`) || norm.startsWith(`${p}/`)) for (const id of set) ids.add(id);
  }
  return [...ids];
}

/**
 * 读取仓库内活跃的 Orca worktree-ledger 台账路径。
 */
export function collectOrcaActivePaths(repoRoot, platform = process.platform) {
  const active = new Set();
  const candidates = [
    join(repoRoot, '.worktrees', 'ledger.json'),
    join(repoRoot, '_tmp', 'worktree-ledger.json'),
  ];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    try {
      const data = JSON.parse(readFileSync(file, 'utf8'));
      const entries = Array.isArray(data?.entries) ? data.entries : Object.values(data?.entries || {});
      for (const item of entries) {
        const state = String(item?.state || item?.status || '').toLowerCase();
        if (!['reclaimed', 'done', 'removed', 'closed'].includes(state) && item?.worktreePath) {
          active.add(normalizePathForCompare(item.worktreePath, platform));
        }
      }
    } catch {
      // 台账文件损坏按保守策略将整个 .worktrees 标活跃
      active.add(normalizePathForCompare(join(repoRoot, '.worktrees'), platform));
    }
  }
  return active;
}

/**
 * 跨平台进程占用探测器：
 * - macOS / Linux: ps 命令行批量扫描 + 逐工作树 lsof（找不到 lsof 时标 unknown fail-closed）
 * - Windows: 单次 PowerShell Get-CimInstance Win32_Process JSON 扫描（失败/超时标 unknown fail-closed）
 */
export function buildProcessOccupancyProbe({ platform = process.platform, spawnFn = spawnSync, lsofBin: lsofBinOverride } = {}) {
  if (platform === 'win32') {
    const psCmd = "Get-CimInstance Win32_Process | Select-Object ProcessId,Name,CommandLine | ConvertTo-Json -Compress";
    const res = spawnFn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psCmd], {
      encoding: 'utf8',
      timeout: 20_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (res.error || res.status !== 0) {
      return {
        ok: false,
        checkPath: () => 'unknown',
      };
    }
    let list = [];
    try {
      const parsed = JSON.parse((res.stdout || '').trim() || '[]');
      list = Array.isArray(parsed) ? parsed : [parsed];
    } catch {
      return { ok: false, checkPath: () => 'unknown' };
    }
    const cmdLines = list
      .filter((p) => p && Number(p.ProcessId) !== process.pid && p.CommandLine)
      .map((p) => String(p.CommandLine)
        .replace(/\\/g, '/')
        .replace(/(^|[\s"'=])\/([a-z])\//gi, '$1$2:/')
        .toLowerCase());

    return {
      ok: true,
      checkPath: (targetPath) => {
        const norm = normalizePathForCompare(targetPath, 'win32');
        if (!norm) return 'unknown';
        return cmdLines.some((line) => line.includes(norm));
      },
    };
  }

  // POSIX (darwin / linux)
  const lsofBin = lsofBinOverride ?? ['/usr/sbin/lsof', '/usr/bin/lsof'].find((p) => existsSync(p));
  const psRes = spawnFn('ps', ['-axo', 'pid=,comm=,args='], {
    encoding: 'utf8',
    timeout: 10_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const psLines = psRes.ok === false || psRes.error || psRes.status !== 0
    ? null
    : String(psRes.stdout || '')
        .split(/\r?\n/)
        .filter((line) => {
          const m = line.trim().match(/^(\d+)\s+(\S+)\s+(.*)$/);
          return m && Number(m[1]) !== process.pid && WATCHED_PROCESS_RE.test(m[2]);
        });

  return {
    ok: Boolean(lsofBin && psLines !== null),
    checkPath: (targetPath) => {
      if (!existsSync(targetPath)) return false;
      const norm = normalizePathForCompare(targetPath, platform);
      if (psLines && psLines.some((line) => line.includes(norm))) return true;
      if (!lsofBin) return 'unknown';
      const r = spawnFn(lsofBin, ['-nP', '-F', 'pcn', '+D', targetPath], {
        encoding: 'utf8',
        timeout: 20_000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const verdict = evaluateLsofResult(r, targetPath);
      if (verdict === 'occupied') return true;
      if (verdict === 'idle') return false;
      return 'unknown';
    },
  };
}

function resolveDefaultBranch(repoRoot) {
  const sym = tryGit(repoRoot, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
  if (sym && sym.startsWith('origin/')) return sym.slice('origin/'.length);
  for (const name of ['main', 'master']) {
    if (tryGit(repoRoot, ['rev-parse', '--verify', `refs/remotes/origin/${name}`])) return name;
    if (tryGit(repoRoot, ['rev-parse', '--verify', `refs/heads/${name}`])) return name;
  }
  return 'main';
}

function writePrivateJson(file, record) {
  const temp = `${file}.${randomUUID()}.partial`;
  try {
    writeFileSync(temp, JSON.stringify(record), { mode: 0o600, flag: 'wx' });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

function isVerifiedForkParent(repoRoot, { lookupForkParent, originUrl, upstreamUrl, cacheDir, nowMs }) {
  const origin = githubRemoteSlug(originUrl);
  const upstream = githubRemoteSlug(upstreamUrl);
  if (!origin || !upstream || origin === upstream || !lookupForkParent) return false;
  const file = join(cacheDir, `${sha256(JSON.stringify([origin, upstream]))}.json`);
  try {
    const cached = JSON.parse(readFileSync(file, 'utf8'));
    const age = nowMs - cached.checkedAt;
    if (age >= 0 && age < FORK_PARENT_TTL_MS && typeof cached.matches === 'boolean') return cached.matches;
  } catch { /* Missing or unreadable evidence is checked again before use. */ }
  const matches = lookupForkParent(repoRoot, originUrl) === upstream;
  try {
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    writePrivateJson(file, { matches, checkedAt: nowMs });
  } catch { /* A verified live response is usable even if caching fails. */ }
  return matches;
}

function readUpstreamDefault(repoRoot, { gitNetwork, ...verification }) {
  if (!isVerifiedForkParent(repoRoot, verification)) return null;
  const result = gitNetwork(repoRoot, ['ls-remote', '--symref', 'upstream', 'HEAD'], { timeout: 15_000 });
  const advertised = result.ok ? result.stdout : null;
  const branch = advertised?.match(/^ref: refs\/heads\/(.+)\tHEAD$/m)?.[1];
  const oid = advertised?.match(/^([0-9a-f]{40}|[0-9a-f]{64})\tHEAD$/m)?.[1];
  return branch && oid ? { branch, oid } : null;
}

function shallowRecordPath(ledger, remote, url, head) {
  return join(ledger, `${sha256(JSON.stringify([remote, url, head]))}.json`);
}

function readShallowRecord(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function hasShallowProof(file) {
  try { return readShallowRecord(file)?.contained === true; }
  catch { return false; }
}

function shallowAttempts(record) {
  if (!record) return 0;
  if (record.attempts === undefined) return 1;
  if (!Number.isSafeInteger(record.attempts) || record.attempts < 0) throw new Error('浅克隆补取次数读不到');
  return record.attempts;
}

// Reserve each attempt durably before contacting the remote. The existing checkout's
// shallow file must never become part of the probe's mutable state.
function checkShallowAncestry({ ledger, repoRoot, attemptedRemotes, gitNetwork, remote, url, tip, head }) {
  const isOid = (value) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value ?? '');
  if (!isOid(tip) || !isOid(head)) return {};
  const options = { timeout: 15_000, isolated: true };
  const ancestor = (cwd, base) => runGit(cwd, ['--no-replace-objects', 'merge-base', '--is-ancestor', base, tip], options).ok;
  let release;
  let probe;
  try {
    release = acquireFileLock(join(ledger, 'inventory.lock'));
    const record = shallowRecordPath(ledger, remote, url, head);
    const previous = readShallowRecord(record);
    const attempts = shallowAttempts(previous);
    if (previous?.tip === tip) return { contained: previous.contained === true, cachedNegative: previous.contained !== true };
    const oldProof = previous?.contained === true && isOid(previous.tip);
    if ((oldProof && ancestor(repoRoot, previous.tip)) || (remote === 'upstream' && ancestor(repoRoot, head))) {
      writePrivateJson(record, { tip, contained: true, attempts });
      return { contained: true };
    }
    let totalAttempts = 0;
    for (const name of readdirSync(ledger).filter((name) => /^[a-f0-9]{64}\.json$/.test(name))) {
      const saved = readShallowRecord(join(ledger, name));
      totalAttempts += shallowAttempts(saved);
    }
    if (totalAttempts >= SHALLOW_ATTEMPT_LIMIT) {
      return { limitReached: true };
    }
    if (attemptedRemotes.has(remote)) return {};
    attemptedRemotes.add(remote);
    writePrivateJson(record, { tip, contained: false, attempts: attempts + 1 });
    probe = mkdtempSync(join(ledger, 'checkout-'));
    const format = tip.length === 64 ? 'sha256' : 'sha1';
    if (!runGit(probe, ['init', '--bare', `--object-format=${format}`], options).ok) return {};
    const fetched = gitNetwork(probe, ['fetch', `--depth=${SHALLOW_DEEPEN_COMMITS}`, '--no-tags',
      '--no-recurse-submodules', '--no-write-fetch-head', '--', url, tip], options);
    if (!fetched.ok || !(ancestor(probe, head) || (oldProof && ancestor(probe, previous.tip)))) return {};
    writePrivateJson(record, { tip, contained: true, attempts: attempts + 1 });
    return { contained: true };
  } catch {
    return { cachedNegative: true };
  } finally {
    try { if (probe) rmSync(probe, { recursive: true, force: true }); }
    catch { /* The bounded probe is disposable. Preserve the recorded attempt. */ }
    finally { release?.(); }
  }
}

function pathLastTouchedMs(targetPath) {
  if (!existsSync(targetPath)) return 0;
  let latest = 0;
  try { latest = Math.max(latest, statSync(targetPath).mtimeMs); } catch {}
  try {
    for (const e of readdirSync(targetPath, { withFileTypes: true }).slice(0, 200)) {
      if (e.name === '.git' || e.name === 'node_modules') continue;
      try { latest = Math.max(latest, statSync(join(targetPath, e.name)).mtimeMs); } catch {}
    }
  } catch {}
  return latest;
}

function branchActivityMs(repoRoot, commonDir, branch, wtPath) {
  let latest = 0;
  const commitTs = tryGit(repoRoot, ['log', '-1', '--format=%ct', `refs/heads/${branch}`]);
  if (commitTs && /^\d+$/.test(commitTs)) latest = Math.max(latest, Number(commitTs) * 1000);
  const reflogGd = tryGit(repoRoot, ['reflog', '-1', '--date=unix', '--format=%gd', `refs/heads/${branch}`]);
  const reflogMatch = reflogGd?.match(/@\{(\d+)\}/);
  if (reflogMatch) latest = Math.max(latest, Number(reflogMatch[1]) * 1000);
  if (commonDir) {
    const refParts = branch.split('/');
    for (const p of [join(commonDir, 'refs', 'heads', ...refParts), join(commonDir, 'logs', 'refs', 'heads', ...refParts)]) {
      try { latest = Math.max(latest, statSync(p).mtimeMs); } catch {}
    }
  }
  if (wtPath && existsSync(wtPath)) latest = Math.max(latest, pathLastTouchedMs(wtPath));
  return latest;
}

function upstreamBranchName(repoRoot, branch) {
  if (tryGit(repoRoot, ['config', '--get', `branch.${branch}.remote`]) !== 'origin') return null;
  const merge = tryGit(repoRoot, ['config', '--get', `branch.${branch}.merge`]);
  return merge?.match(/^refs\/heads\/(.+)$/)?.[1] ?? null;
}

function safePhysical(value) {
  try { return physicalPath(value); } catch { return null; }
}

function hasWorktreePathAlias(repoRoot, wtPath) {
  if (!wtPath || !existsSync(wtPath)) return false;
  try {
    if (lstatSync(wtPath).isSymbolicLink()) return true;
    const wtPhys = safePhysical(wtPath);
    if (!wtPhys) return true;
    const resolvedWt = resolve(wtPath);
    const resolvedRepo = resolve(repoRoot);
    const repoPhys = safePhysical(repoRoot);
    const cmp = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
    if (repoPhys && cmp(resolvedWt).startsWith(`${cmp(resolvedRepo)}${sep}`)) {
      const rel = relative(resolvedRepo, resolvedWt);
      return cmp(wtPhys) !== cmp(join(repoPhys, rel));
    }
    return cmp(wtPhys) !== cmp(resolvedWt);
  } catch {
    return true;
  }
}

function resolveArchivedBranchOwnership({
  repoRoot,
  branch,
  headOid,
  worktreePaths = [],
  originUrl = null,
  databases = [],
  preloadedSnapshot = null,
  appData,
  recycleRoot,
}) {
  const historyConfig = appData ? { sessionEvidence: { appDataDir: appData } } : {};
  const history = resolveHistoricalWorktreePaths({ repoRoot, branch, head: headOid }, historyConfig);
  let recorded = { paths: [], ownerSessionIds: [], terminalEvidence: [] };
  if (recycleRoot && existsSync(join(recycleRoot, 'patrol-runtime', 'owner-bindings.json'))) {
    try {
      recorded = resolveRecordedOwnership(
        { repoRoot, branch, head: headOid },
        { statePath: join(recycleRoot, 'patrol-runtime', 'state.json') },
      );
    } catch (err) {
      return {
        ok: false,
        reason: '分支归属记录核验失败，暂缓收尾',
        evidenceReason: err?.code || 'session-owner-binding-invalid',
      };
    }
  }
  const ownerSessionIds = [...history.ownerSessionIds, ...recorded.ownerSessionIds];
  const slug = originUrl ? (remoteIdentity(originUrl)?.slug ?? null) : null;
  return lookupSessionBranchOwnership({
    repoRoot,
    branch,
    worktreePaths,
    slug,
    databases,
    ownerSessionIds,
    terminalEvidence: history.terminalEvidence,
    preloadedSnapshot,
  });
}

function isPathInSet(targetPath, pathSet, platform) {
  if (!targetPath || !pathSet || pathSet.size === 0) return false;
  const norm = normalizePathForCompare(targetPath, platform);
  if (pathSet.has(norm)) return true;
  for (const item of pathSet) {
    if (norm.startsWith(`${item}/`) || item.startsWith(`${norm}/`)) return true;
  }
  return false;
}

export async function collectInventory({
  aiAgentDir,
  profile = 'workstation',
  scanRoots,
  extraRoots = [],
  skipGitRepos = profile === 'cloud-gateway',
  recoveryRetentionDays = 30,
  cliReclaimMode = 'stats',
  cliRetentionDays = 7,
  fetchOrigin = true,
  runtimeReferences = [],
  appData,
  databasesOverride,
  platform = process.platform,
  nowMs = Date.now(),
  processProbe,
  gitNetwork = runGit,
  lookupForkParent,
  cliHome,
  cliSpawnFn,
  cliLsofBin,
} = {}) {
  const baseDir = aiAgentDir || join(homedir(), 'AI-Agent');
  const recycleRoot = resolveRecycleRoot({ platform, appData });
  const forkParentLookup = lookupForkParent ?? (sweeperGhPath() ? lookupGitHubForkParent : null);
  const forkCacheDir = join(recycleRoot, 'patrol-shallow', 'fork-parents');
  // 两个 Cindy 数据目录的恢复包都算：换版后旧目录不再收新包，但旧包要照样计体积、按期清掉。
  const recoveryRoots = listRecoveryRoots({ platform, appData });
  const freeBytes = detectFreeBytes(baseDir);
  const recoveryBytes = recoveryRoots.reduce((sum, root) => sum + directorySizeBytes(root), 0);
  const expiredRecoveryCount = recoveryRoots.reduce((sum, root) => sum + countExpiredRecovery(root, recoveryRetentionDays, nowMs), 0);

  const sessions = await collectLocalCindySessions({ appData, platform, databasesOverride });
  const ownershipSnapshot = sessions.databases.length
    ? readOwnershipSnapshot(sessions.databases)
    : { ok: true, entries: [] };
  const activeIdsOf = (path, cindyName) => {
    if (!sessions.ok) return [];
    const ids = new Set(path ? selectActiveSessionIds(path, sessions.activeIdsByPath, platform) : []);
    const info = cindyName ? sessions.cindyWorktreePrs.get(cindyName) : null;
    for (const id of info?.activeIds ?? []) ids.add(id);
    return [...ids];
  };
  const probe = processProbe || buildProcessOccupancyProbe({ platform });
  const dynamicRoots = [];
  if (!skipGitRepos && sessions.databases.length > 0) {
    for (const db of sessions.databases) {
      const ws = readCindyWorkspacePaths(db);
      if (ws.ok) dynamicRoots.push(...ws.paths);
    }
  }
  const { repos, errors } = discoverWorkspaceRepos({
    aiAgentDir: baseDir,
    scanRoots,
    extraRoots,
    dynamicRoots,
    platform,
    skipGitRepos,
  });
  const candidates = [];

  for (const { common, root } of repos) {
    const defaultBranch = resolveDefaultBranch(root);
    const originUrl = tryGit(root, ['remote', 'get-url', 'origin']);
    const wtRaw = tryGit(root, ['worktree', 'list', '--porcelain']);
    if (!wtRaw) {
      errors.push({ path: root, reason: 'git worktree list 失败' });
      continue;
    }
    const worktrees = parsePorcelainWorktrees(wtRaw);
    const refsRaw = tryGit(root, ['for-each-ref', '--format=%(refname:short)\t%(objectname)', 'refs/heads']);
    const branchRows = (refsRaw || '').split(/\r?\n/).filter(Boolean).map((line) => {
      const [branch, headOid] = line.split('\t');
      return { branch, headOid };
    });
    const hasWorkToInspect = worktrees.length > 1 || branchRows.some((b) => b.branch !== defaultBranch);

    let originRefreshed = false;
    if (fetchOrigin && originUrl && hasWorkToInspect) {
      const fetched = gitNetwork(root, ['fetch', '--prune', 'origin', defaultBranch], { timeout: 15_000 });
      originRefreshed = fetched.ok;
      if (!fetched.ok) {
        errors.push({ path: root, reason: `fetch 跳过（离线或鉴权限制）: ${fetched.stderr.slice(0, 120)}` });
      }
    }

    const originTip = tryGit(root, ['rev-parse', '--verify', `refs/remotes/origin/${defaultBranch}`]);
    const defaultRef = originTip ? `origin/${defaultBranch}` : defaultBranch;
    const upstreamUrl = tryGit(root, ['remote', 'get-url', 'upstream']);
    const branchDefaultRef = (!originUrl && !upstreamUrl) || defaultRef.startsWith('origin/') ? defaultRef : null;
    const trackedUpstream = tryGit(root, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/upstream/HEAD']);
    const ledger = join(recycleRoot, 'patrol-shallow', sha256(normalizePathForCompare(common, platform)));
    const attemptedRemotes = new Set();
    let upstreamDefault;
    const orcaActive = collectOrcaActivePaths(root, platform);
    const wtByBranch = new Map();

    // 1. 检查全部非主 worktree（含缺失目录的僵尸注册残根与 detached 临时工作树）
    for (const wt of worktrees) {
      const isPrimary = normalizePathForCompare(wt.path, platform) === normalizePathForCompare(root, platform);
      const branch = wt.branchRef?.startsWith('refs/heads/') ? wt.branchRef.slice('refs/heads/'.length) : null;
      if (branch) wtByBranch.set(branch, { ...wt, isPrimary });

      if (isPrimary) continue;

      const exists = existsSync(wt.path);
      const runtimeCheck = runtimeReferences.length
        ? inspectRuntimeReferences([wt.path], { runtimeReferences })
        : { ok: true, referenced: false };

      const sessionActive = sessions.ok ? isPathInSet(wt.path, sessions.activePaths, platform) : false;
      const sessionTerminal = sessions.ok ? (!sessionActive && isPathInSet(wt.path, sessions.terminalPaths, platform)) : false;
      const sessionEvidence = sessions.ok
        ? { ok: true, active: sessionActive, terminal: sessionTerminal }
        : { ok: false, reason: sessions.reason };

      // Path 4: 僵尸注册残根
      if (!exists) {
        candidates.push({
          id: sha256(`zombie:${common}:${wt.path}`),
          kind: 'zombie-registration',
          repoRoot: root,
          repoName: basename(root),
          commonDir: common,
          originUrl,
          defaultBranch,
          branch,
          headOid: wt.head || null,
          worktreePath: wt.path,
          isPrimary: false,
          locked: Boolean(wt.locked),
          hasKeepSentinel: false,
          dirty: false,
          occupied: false,
          sessionEvidence,
          runtimeReferenced: runtimeCheck,
          orcaLedgerActive: isPathInSet(wt.path, orcaActive, platform),
          idleHours: 999,
        });
        continue;
      }

      // Path 3: detached 临时工作树
      if (!branch) {
        const dirtyState = inspectWorktreeDirtyState(wt.path);
        const detachedOnDefault = Boolean(
          wt.head && runGit(root, ['merge-base', '--is-ancestor', wt.head, defaultRef]).ok,
        );
        const touched = pathLastTouchedMs(wt.path);
        const idleHours = touched > 0 ? Math.max(0, (nowMs - touched) / 3_600_000) : 0;
        candidates.push({
          id: sha256(`detached:${common}:${wt.path}`),
          kind: 'detached',
          platform,
          repoRoot: root,
          repoName: basename(root),
          commonDir: common,
          originUrl,
          defaultBranch,
          branch: null,
          headOid: wt.head || null,
          worktreePath: wt.path,
          isPrimary: false,
          locked: Boolean(wt.locked),
          hasKeepSentinel: existsSync(join(wt.path, '.worktree-keep')),
          dirty: dirtyState.dirty,
          dirtyKind: dirtyState.dirtyKind,
          trackedDirty: dirtyState.trackedDirty,
          untrackedOnly: dirtyState.untrackedOnly,
          untrackedCount: dirtyState.untracked,
          occupied: probe.checkPath(wt.path),
          sessionEvidence,
          activeSessionIds: sessionActive ? activeIdsOf(wt.path, null) : [],
          runtimeReferenced: runtimeCheck,
          orcaLedgerActive: isPathInSet(wt.path, orcaActive, platform),
          detachedOnDefault,
          numberTokens: toNumberTokens(basename(wt.path)),
          idleHours,
        });
      }
    }

    // 2. 检查全部本地命名分支（绑定或不绑定工作树）
    const rootNorm = normalizePathForCompare(root, platform);
    for (const { branch, headOid } of branchRows) {
      if (branch === defaultBranch) continue;
      const wt = wtByBranch.get(branch) || null;
      const wtPath = wt && existsSync(wt.path) ? wt.path : null;
      const isPrimary = Boolean(wt?.isPrimary);
      const linkedWtPaths = worktrees
        .filter((w) => w.branchRef === `refs/heads/${branch}` && normalizePathForCompare(w.path, platform) !== rootNorm)
        .map((w) => w.path);
      const dirtyState = wtPath
        ? inspectWorktreeDirtyState(wtPath)
        : { dirty: false, dirtyKind: 'clean', trackedDirty: false, untrackedOnly: false, untracked: 0 };
      const runtimeCheck = runtimeReferences.length && wtPath
        ? inspectRuntimeReferences([wtPath], { runtimeReferences })
        : { ok: true, referenced: false };

      let sessionActive = false;
      let sessionTerminal = false;
      let sessionPrNumbers = [];
      if (sessions.ok) {
        if (wtPath) {
          sessionActive = isPathInSet(wtPath, sessions.activePaths, platform);
          sessionTerminal = !sessionActive && isPathInSet(wtPath, sessions.terminalPaths, platform);
        }
        const cindyMatch = branch.match(/^cindy\/([\w.-]+)$/);
        if (cindyMatch) {
          const expectedKey = safePhysical(join(root, '.cindy-worktrees', cindyMatch[1]))
            || normalizePathForCompare(join(root, '.cindy-worktrees', cindyMatch[1]), platform);
          const info = (expectedKey && sessions.cindyWorktreeByPath?.get(expectedKey)) || null;
          if (info) {
            if (info.active) sessionActive = true;
            else if (info.sessions > 0) sessionTerminal = true;
            sessionPrNumbers = [...info.prs];
          }
        }
      }

      const rawOwnership = resolveArchivedBranchOwnership({
        repoRoot: root,
        branch,
        headOid,
        worktreePaths: linkedWtPaths,
        originUrl,
        databases: sessions.databases,
        preloadedSnapshot: ownershipSnapshot,
        appData,
        recycleRoot,
      });
      if (rawOwnership.ok && rawOwnership.matched && rawOwnership.prs?.length) {
        sessionPrNumbers = [...new Set([...sessionPrNumbers, ...rawOwnership.prs])];
      }
      const archivedSessionOwnership = rawOwnership.ok
        ? {
            ok: true,
            matched: rawOwnership.matched,
            live: rawOwnership.live,
            sessionIds: rawOwnership.sessionIds,
            ...(rawOwnership.matched && !rawOwnership.live
              ? {
                  allCommitsOnDefault: allCommitsOnDefault(root, defaultBranch, headOid),
                  worktreeCleanForDirectDelete: linkedWtPaths.every((p) => isWorktreeCleanForDirectDelete(p)),
                  pathAlias: Boolean(wtPath && hasWorktreePathAlias(root, wtPath)),
                }
              : {}),
          }
        : {
            ok: false,
            reason: rawOwnership.reason,
            evidenceReason: rawOwnership.evidenceReason,
          };

      const sessionEvidence = sessions.ok
        ? { ok: true, active: sessionActive, terminal: sessionTerminal }
        : { ok: false, reason: sessions.reason };

      const lastMs = branchActivityMs(root, common, branch, wtPath);
      const idleHours = lastMs > 0 ? Math.max(0, (nowMs - lastMs) / 3_600_000) : 0;
      const branchRef = `refs/heads/${branch}`;
      let equivalence = branchDefaultRef
        ? evaluateBranchEquivalence(root, branchDefaultRef, branchRef)
        : { kind: 'diverged' };
      if (equivalence.kind === 'shallow-unproven' && originRefreshed && originUrl && originTip) {
        const check = (remote, url, tip) => checkShallowAncestry({ ledger, repoRoot: root, attemptedRemotes, gitNetwork, remote, url, tip, head: headOid });
        const origin = check('origin', originUrl, originTip);
        if (origin.contained) {
          equivalence = { kind: 'zero-ahead', ahead: 0, containedBy: defaultRef };
        } else if (origin.limitReached) {
          equivalence = { kind: 'shallow-unproven', reason: '浅克隆补取已达单仓累计上限', limitReached: true };
        } else if (!origin.cachedNegative || hasShallowProof(shallowRecordPath(ledger, 'upstream', upstreamUrl, headOid))) {
          if (upstreamDefault === undefined) upstreamDefault = readUpstreamDefault(root, {
            gitNetwork, lookupForkParent: forkParentLookup, originUrl, upstreamUrl, cacheDir: forkCacheDir, nowMs,
          });
          const upstream = upstreamDefault && check('upstream', upstreamUrl, upstreamDefault.oid);
          if (upstream?.contained) {
            equivalence = { kind: 'zero-ahead', ahead: 0, containedBy: `upstream/${upstreamDefault.branch}`, upstreamVerified: true };
          } else if (upstream?.limitReached) {
            equivalence = { kind: 'shallow-unproven', reason: '浅克隆补取已达单仓累计上限', limitReached: true };
          }
        }
      }

      candidates.push({
        id: sha256(`branch:${common}:${branch}`),
        kind: 'branch',
        platform,
        repoRoot: root,
        repoName: basename(root),
        commonDir: common,
        originUrl,
        defaultBranch,
        upstreamDefaultBranch: upstreamDefault?.branch ?? (trackedUpstream?.startsWith('upstream/') ? trackedUpstream.slice('upstream/'.length) : null),
        branch,
        upstreamBranch: upstreamBranchName(root, branch),
        headOid,
        worktreePath: wtPath,
        isPrimary,
        locked: Boolean(wt?.locked),
        hasKeepSentinel: Boolean(wtPath && existsSync(join(wtPath, '.worktree-keep'))),
        dirty: dirtyState.dirty,
        dirtyKind: dirtyState.dirtyKind,
        trackedDirty: dirtyState.trackedDirty,
        untrackedOnly: dirtyState.untrackedOnly,
        untrackedCount: dirtyState.untracked,
        occupied: wtPath ? probe.checkPath(wtPath) : false,
        sessionEvidence,
        archivedSessionOwnership,
        activeSessionIds: sessionActive ? activeIdsOf(wtPath, branch.match(/^cindy\/([\w.-]+)$/)?.[1] ?? null) : [],
        runtimeReferenced: runtimeCheck,
        orcaLedgerActive: Boolean(wtPath && isPathInSet(wtPath, orcaActive, platform)),
        equivalence,
        numberTokens: toNumberTokens(branch),
        sessionPrNumbers,
        idleHours,
      });
    }
  }

  // 只因活跃会话被保留的对象要靠归档会话放行：把这些会话的事实一并带给中枢，由中枢按 archive-gate 规则判定。
  const sessionFacts = {};
  const factIds = [...new Set(candidates.flatMap((c) => c.activeSessionIds || []))];
  if (sessions.ok && factIds.length) {
    const read = await readSessionFacts(sessions.databases, factIds);
    if (read.ok) for (const [id, fact] of read.facts) sessionFacts[id] = fact;
    else errors.push({ path: 'cindy-sessions', reason: `会话事实读取失败: ${read.reason}` });
  }

  let cliReclaim = null;
  if (cliReclaimMode !== 'off') {
    cliReclaim = await scanCliSessions({
      mode: cliReclaimMode,
      retentionDays: cliRetentionDays,
      appData,
      databasesOverride,
      nowMs,
      platform,
      ...(cliHome ? { home: cliHome } : {}),
      ...(cliSpawnFn ? { spawnFn: cliSpawnFn } : {}),
      ...(cliLsofBin !== undefined ? { lsofBin: cliLsofBin } : {}),
    });
  }

  return {
    version: 2,
    hostname: hostname(),
    platform,
    profile,
    capturedAt: new Date(nowMs).toISOString(),
    aiAgentDir: baseDir,
    recycleRoot,
    recoveryRoots,
    recoveryRetentionDays,
    freeBytes,
    recoveryBytes,
    expiredRecoveryCount,
    cliReclaim,
    sessionFacts,
    sessionHealth: { ok: sessions.ok, reason: sessions.reason || null, dbCount: sessions.databases.length },
    processProbeOk: probe.ok,
    repoCount: repos.length,
    candidates,
    errors,
  };
}

function acquireFileLock(lockFile) {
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
    if (!stale) throw new Error('本机 lethe-agent 正在运行，本轮让路');
    try { unlinkSync(lockFile); } catch {}
    return tryOpen();
  }
}

async function deleteBranchAtomicCas(repoRoot, branch, expectedHead) {
  const locks = [];
  const nonce = randomUUID();
  try {
    const wtRaw = tryGit(repoRoot, ['worktree', 'list', '--porcelain']) || '';
    const worktrees = parsePorcelainWorktrees(wtRaw);
    for (const wt of worktrees.filter((w) => existsSync(w.path)).sort((a, b) => a.path.localeCompare(b.path))) {
      const gitDir = tryGit(wt.path, ['rev-parse', '--path-format=absolute', '--git-dir']);
      if (!gitDir) continue;
      const headLock = join(gitDir, 'HEAD.lock');
      if (existsSync(headLock)) throw new Error('仓库正在进行 Git 操作（HEAD.lock 存在），保留分支');
      const fd = openSync(headLock, 'wx', 0o600);
      writeFileSync(fd, JSON.stringify({ label: 'lethe-agent-cas', pid: process.pid, nonce }));
      closeSync(fd);
      locks.push(headLock);
    }
    await new Promise((resolvePromise, rejectPromise) => {
      const child = spawn('git', ['-c', 'core.hooksPath=/dev/null', '-C', repoRoot, 'update-ref', '--stdin'], {
        env: GIT_ENV,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let out = '';
      let prepared = false;
      let committed = false;
      let errObj = null;
      const timer = setTimeout(() => { errObj = new Error('update-ref 事务超时'); child.kill('SIGTERM'); }, 30_000);
      child.stderr.resume();
      child.on('error', (e) => { clearTimeout(timer); rejectPromise(e); });
      child.stdout.on('data', (chunk) => {
        out += chunk.toString();
        if (!prepared && out.includes('prepare: ok')) {
          prepared = true;
          try {
            const nowWts = parsePorcelainWorktrees(tryGit(repoRoot, ['worktree', 'list', '--porcelain']) || '');
            if (nowWts.some((w) => w.branchRef === `refs/heads/${branch}`)) {
              throw new Error('分支刚被重新检出，中止删除');
            }
            child.stdin.end('commit\n');
          } catch (e) {
            errObj = e;
            child.stdin.end('abort\n');
          }
        }
        if (out.includes('commit: ok')) committed = true;
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (!errObj && code === 0 && committed) resolvePromise();
        else rejectPromise(errObj || new Error(`分支 OID 漂移或事务被拒（exit=${code}）`));
      });
      child.stdin.write(`start\ndelete refs/heads/${branch} ${expectedHead}\nprepare\n`);
    });
  } finally {
    for (const p of locks) {
      try {
        if (JSON.parse(readFileSync(p, 'utf8')).nonce === nonce) unlinkSync(p);
      } catch {}
    }
  }
}

function tryRemoveEmptyWorktreeContainer(wtPath) {
  const parent = dirname(wtPath);
  const name = basename(parent);
  if (!['.worktrees', '.claude', '.cindy-worktrees', '.xdt-worktrees'].includes(name)) return;
  try {
    if (readdirSync(parent).length === 0) rmSync(parent, { recursive: false });
  } catch {}
}

export function countExpiredRecovery(recoveryRoot, retentionDays = 30, nowMs = Date.now()) {
  if (!existsSync(recoveryRoot)) return 0;
  const cutoff = nowMs - retentionDays * 86_400_000;
  let count = 0;
  try {
    for (const entry of readdirSync(recoveryRoot, { withFileTypes: true })) {
      try {
        if (statSync(join(recoveryRoot, entry.name)).mtimeMs < cutoff) count += 1;
      } catch {}
    }
  } catch {}
  return count;
}

export function pruneExpiredRecovery(recoveryRoot, retentionDays = 30, nowMs = Date.now()) {
  if (!existsSync(recoveryRoot)) return 0;
  const cutoff = nowMs - retentionDays * 86_400_000;
  let removed = 0;
  for (const entry of readdirSync(recoveryRoot, { withFileTypes: true })) {
    const full = join(recoveryRoot, entry.name);
    try {
      if (statSync(full).mtimeMs < cutoff) {
        rmSync(full, { recursive: true, force: true });
        removed += 1;
      }
    } catch {}
  }
  return removed;
}

function captureBranchOnlyRecovery({ repoRoot, branch, headOid, recoveryRoot, resourceId }) {
  if (!branch || !headOid) throw new Error('分支存证缺少 branch 或 headOid');
  const dir = join(recoveryRoot, resourceId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const bundlePath = join(dir, 'branch.bundle');
  const partial = `${bundlePath}.partial-${randomUUID()}`;
  const created = runGit(repoRoot, ['bundle', 'create', partial, `refs/heads/${branch}`], { timeout: 60_000 });
  if (!created.ok) throw new Error(`分支恢复包创建失败: ${created.stderr}`);
  try { chmodSync(partial, 0o600); } catch {}
  const verified = runGit(repoRoot, ['bundle', 'verify', partial], { timeout: 30_000 });
  if (!verified.ok) throw new Error(`分支恢复包校验失败: ${verified.stderr}`);
  const heads = tryGit(repoRoot, ['bundle', 'list-heads', partial]) || '';
  if (!heads.startsWith(`${headOid} `)) throw new Error('分支恢复包 HEAD 不符，未删除');
  const shallow = readShallowBoundary(repoRoot, headOid);
  const isolated = join(dir, `.verify-${randomUUID()}`);
  mkdirSync(isolated, { recursive: true, mode: 0o700 });
  try {
    const init = runGit(isolated, ['init', '--bare', '--quiet']);
    if (!init.ok) throw new Error(`分支恢复演练初始化失败: ${init.stderr}`);
    restoreBundleObjects(isolated, partial, headOid, shallow, 'refs/check/branch');
    if (tryGit(isolated, ['rev-parse', 'refs/check/branch']) !== headOid) {
      throw new Error('分支恢复演练 OID 不符，未删除');
    }
  } finally {
    rmSync(isolated, { recursive: true, force: true });
  }
  renameSync(partial, bundlePath);
  const receiptPath = join(dir, 'receipt.json');
  const receipt = {
    schemaVersion: 1,
    kind: 'branch-only',
    repoRoot,
    branch,
    headOid,
    bundlePath,
    shallow,
    capturedAt: new Date().toISOString(),
    recoveryCommand: `git -C "${repoRoot}" fetch "${bundlePath}" refs/heads/${branch}:refs/heads/${branch}`,
  };
  writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
  return { receiptPath, bundlePath };
}

function assertWindowsNoNonRegenerableIgnored(worktreePath) {
  const ignored = runGit(worktreePath, ['status', '--porcelain=v2', '-z', '--ignored=matching', '--untracked-files=all'], { raw: true });
  if (!ignored.ok) throw new Error('Windows 工作树状态不可读，拒绝删除以防丢数据');
  for (const entry of ignored.stdout.split('\0').filter(Boolean)) {
    if (!entry.startsWith('! ')) continue;
    const rel = entry.slice(2).replace(/\/+$/, '');
    const base = rel.split('/').at(-1);
    if (!base || !REGENERABLE_DIRS.has(base)) {
      throw new Error('Windows 工作树存在不可再生忽略文件，拒绝删除以防丢数据');
    }
  }
}

function captureWindowsWorktreeRecovery({ repoRoot, worktreePath, branch, headOid, recoveryRoot, resourceId, allowUntrackedOnly = false, maxBytes = DEFAULT_RECOVERY_MAX_BYTES }) {
  let untrackedPaths = [];
  if (allowUntrackedOnly) {
    const dirtyState = inspectWorktreeDirtyState(worktreePath);
    if (!dirtyState.ok || dirtyState.trackedDirty) {
      throw new Error('Windows 工作树存在已跟踪改动或状态不可读，拒绝删除以防丢数据');
    }
    assertWindowsNoNonRegenerableIgnored(worktreePath);
    untrackedPaths = dirtyState.untrackedPaths;
  } else {
    const st = runGit(worktreePath, ['status', '--porcelain=v2', '--untracked-files=all']);
    if (!st.ok || st.stdout.length > 0 || !isWorktreeCleanForDirectDelete(worktreePath)) {
      throw new Error('Windows 工作树存在未提交改动或不可再生忽略文件，拒绝删除以防丢数据');
    }
  }
  const actualHead = tryGit(worktreePath, ['rev-parse', 'HEAD']);
  if (!actualHead || (headOid && actualHead !== headOid)) {
    throw new Error('Windows 工作树 HEAD 漂移，中止删除');
  }
  const dir = join(recoveryRoot, resourceId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const bundlePath = join(dir, 'history.bundle');
  const partial = `${bundlePath}.partial-${randomUUID()}`;
  const refArg = branch ? `refs/heads/${branch}` : 'HEAD';
  const created = runGit(worktreePath, ['bundle', 'create', partial, refArg], { timeout: 60_000 });
  if (!created.ok) throw new Error(`Windows 恢复包创建失败: ${created.stderr}`);
  const verified = runGit(worktreePath, ['bundle', 'verify', partial], { timeout: 30_000 });
  if (!verified.ok) throw new Error(`Windows 恢复包校验失败: ${verified.stderr}`);
  const heads = tryGit(worktreePath, ['bundle', 'list-heads', partial]) || '';
  if (!heads.startsWith(`${actualHead} `)) throw new Error('Windows 恢复包 HEAD 不符，未删除');
  const shallow = readShallowBoundary(repoRoot, actualHead);
  const isolated = join(dir, `.verify-${randomUUID()}`);
  mkdirSync(isolated, { recursive: true, mode: 0o700 });
  try {
    const init = runGit(isolated, ['init', '--bare', '--quiet']);
    if (!init.ok) throw new Error(`Windows 恢复演练初始化失败: ${init.stderr}`);
    restoreBundleObjects(isolated, partial, actualHead, shallow, 'refs/check/wt');
    if (tryGit(isolated, ['rev-parse', 'refs/check/wt']) !== actualHead) {
      throw new Error('Windows 恢复演练 OID 不符，未删除');
    }
  } finally {
    rmSync(isolated, { recursive: true, force: true });
  }
  renameSync(partial, bundlePath);
  const untrackedSaved = [];
  if (untrackedPaths.length > 0) {
    const untrackedRoot = join(dir, 'untracked');
    mkdirSync(untrackedRoot, { recursive: true, mode: 0o700 });
    let totalBytes = lstatSync(bundlePath).size;
    for (const relPath of untrackedPaths) {
      if (!relPath || isAbsolute(relPath) || relPath.split(/[\\/]/).some((seg) => seg === '..')) {
        throw new Error(`未跟踪文件路径不安全: ${relPath}`);
      }
      const src = join(worktreePath, relPath);
      const dst = join(untrackedRoot, relPath);
      const stFile = lstatSync(src);
      if (!stFile.isFile() || stFile.isSymbolicLink()) {
        throw new Error(`Windows 仅支持备份普通未跟踪文件: ${relPath}`);
      }
      totalBytes += stFile.size;
      if (totalBytes > maxBytes) {
        throw new Error(`Windows 未跟踪文件恢复包超过上限（${maxBytes} bytes），中止删除`);
      }
      const srcHash = sha256(readFileSync(src));
      mkdirSync(dirname(dst), { recursive: true, mode: 0o700 });
      copyFileSync(src, dst);
      const dstHash = sha256(readFileSync(dst));
      if (dstHash !== srcHash) throw new Error(`未跟踪文件恢复包校验不符: ${relPath}`);
      untrackedSaved.push({ path: relPath, sha256: dstHash, bytes: stFile.size });
    }
    if (untrackedSaved.length !== untrackedPaths.length) {
      throw new Error('未跟踪文件恢复包数量不符，中止删除');
    }
  }
  if (allowUntrackedOnly) {
    const postDirty = inspectWorktreeDirtyState(worktreePath);
    if (!postDirty.ok || postDirty.trackedDirty) {
      throw new Error('Windows 工作树在恢复包捕获期间出现已跟踪改动，中止删除');
    }
    assertWindowsNoNonRegenerableIgnored(worktreePath);
    const prevSorted = [...untrackedPaths].sort();
    const postSorted = [...postDirty.untrackedPaths].sort();
    if (prevSorted.length !== postSorted.length || prevSorted.some((p, idx) => p !== postSorted[idx])) {
      throw new Error('Windows 工作树在恢复包捕获期间未跟踪文件列表已变化，中止删除');
    }
    for (const saved of untrackedSaved) {
      const curSrc = join(worktreePath, saved.path);
      const curStat = lstatSync(curSrc);
      if (!curStat.isFile() || curStat.isSymbolicLink() || curStat.size !== saved.bytes || sha256(readFileSync(curSrc)) !== saved.sha256) {
        throw new Error(`Windows 工作树未跟踪文件在恢复包捕获期间已变化（${saved.path}），中止删除`);
      }
    }
  } else {
    const postSt = runGit(worktreePath, ['status', '--porcelain=v2', '--untracked-files=all']);
    if (!postSt.ok || postSt.stdout.length > 0 || !isWorktreeCleanForDirectDelete(worktreePath)) {
      throw new Error('Windows 工作树在恢复包捕获期间出现新改动，中止删除');
    }
  }
  if (tryGit(worktreePath, ['rev-parse', 'HEAD']) !== actualHead) {
    throw new Error('Windows 工作树在恢复包捕获期间 HEAD 漂移，中止删除');
  }
  const receiptPath = join(dir, 'receipt.json');
  const receipt = {
    schemaVersion: 1,
    kind: untrackedSaved.length ? 'win32-untracked-worktree' : 'win32-clean-worktree',
    repoRoot,
    worktreePath,
    branch: branch || null,
    headOid: actualHead,
    bundlePath,
    shallow,
    ...(untrackedSaved.length ? { untrackedFiles: untrackedSaved, untrackedCount: untrackedSaved.length } : {}),
    capturedAt: new Date().toISOString(),
    recoveryCommand: branch
      ? `git -C "${repoRoot}" fetch "${bundlePath}" refs/heads/${branch}:refs/heads/${branch} && git -C "${repoRoot}" worktree add "${worktreePath}" "${branch}"`
      : `git -C "${repoRoot}" fetch "${bundlePath}" HEAD:refs/recovery/${resourceId} && git -C "${repoRoot}" worktree add --detach "${worktreePath}" "refs/recovery/${resourceId}"`,
  };
  writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
  return { receiptPath, bundlePath, untrackedFiles: untrackedSaved.map((f) => f.path), untrackedCount: untrackedSaved.length };
}

export async function executePlan(plan, {
  dryRun = false,
  platform = process.platform,
  appData,
  databasesOverride,
  recoveryRootOverride,
  maxRecoveryBytes,
  recoveryRetentionDays,
  minFreeBytes,
  detectFreeBytesFn = detectFreeBytes,
  processProbe,
  captureRecoveryFn = captureRecovery,
  verifyRecoveryFn = verifyRecovery,
  captureBranchOnlyRecoveryFn = captureBranchOnlyRecovery,
  cliHome,
  cliSpawnFn,
  cliLsofBin,
  cliKillFn,
  cliCurrentUser,
} = {}) {
  const effectiveRetentionDays = Number.isFinite(recoveryRetentionDays)
    ? recoveryRetentionDays
    : Number.isFinite(plan?.recoveryRetentionDays)
      ? plan.recoveryRetentionDays
      : 30;
  const hasCallerMaxRec = Number.isFinite(maxRecoveryBytes);
  const hasPlanMaxRec = Number.isFinite(plan?.maxRecoveryBytes);
  const effectiveMaxRecoveryBytes = hasCallerMaxRec && hasPlanMaxRec
    ? Math.min(maxRecoveryBytes, plan.maxRecoveryBytes)
    : hasCallerMaxRec
      ? maxRecoveryBytes
      : hasPlanMaxRec
        ? plan.maxRecoveryBytes
        : DEFAULT_RECOVERY_MAX_BYTES;
  const effectiveMinFreeBytes = Number.isFinite(minFreeBytes)
    ? minFreeBytes
    : Number.isFinite(plan?.minFreeBytes)
      ? plan.minFreeBytes
      : null;
  const recycleRoot = resolveRecycleRoot({ platform, appData });
  const recoveryRoot = recoveryRootOverride || join(recycleRoot, 'patrol-recovery');
  const lockFile = join(recycleRoot, 'locks', 'lethe-agent.lock');
  const release = acquireFileLock(lockFile);

  try {
    const freeBytes = detectFreeBytesFn(recycleRoot);
    const lowDiskGuardTriggered = Number.isFinite(effectiveMinFreeBytes) && freeBytes !== null && freeBytes < effectiveMinFreeBytes;
    const sessions = await collectLocalCindySessions({ appData, platform, databasesOverride });
    const probe = processProbe || buildProcessOccupancyProbe({ platform });
    const results = [];

    for (const item of plan.actions || []) {
      const isArchivedSession = item.pathKind === 'ARCHIVED_SESSION';
      const isDirectZeroLoss = item.action === 'prune-zombie-registration'
        || item.action === 'remove-scratch-worktree'
        || (isArchivedSession && item.skipRecovery === true && !Boolean(item.untrackedOnly) && item.preserveRecovery !== true);
      const entryResult = {
        id: item.id,
        repoRoot: item.repoRoot,
        branch: item.branch || null,
        worktreePath: item.worktreePath || null,
        action: item.action,
        pathKind: item.pathKind,
        outcome: 'skipped',
        receiptPath: null,
        bundlePath: null,
        savedRecovery: false,
        skipRecovery: Boolean(item.skipRecovery),
        reason: null,
      };

      if (lowDiskGuardTriggered && !isDirectZeroLoss) {
        entryResult.outcome = 'low-disk-skipped';
        entryResult.reason = '磁盘剩余空间低于低盘保护阈值，跳过需生成恢复包的回收动作';
        results.push(entryResult);
        continue;
      }

      try {
        // 二次 TOCTOU 防误删门禁
        const allowCindyManaged = isArchivedSession
          || item.allowCindyManaged === true
          || item.pathKind === 'DETACHED_PR_MERGED';
        if (!allowCindyManaged && isCindyManagedWorktree(item.worktreePath, item.repoRoot)) {
          entryResult.reason = 'Cindy 会话工作树由 Cindy 回收';
          results.push(entryResult);
          continue;
        }
        if (isForbiddenPath(item.repoRoot) || isForbiddenPath(item.worktreePath)) {
          throw new Error('命中系统黑名单路径，拒绝执行');
        }
        if (!sessions.ok) throw new Error(`Cindy 会话库复验不可读: ${sessions.reason}`);
        const curCommon = tryGit(item.repoRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
        if (!curCommon || normalizePathForCompare(curCommon, platform) !== normalizePathForCompare(item.commonDir, platform)) {
          throw new Error('仓库身份漂移，中止');
        }
        if (item.worktreePath && isPathInSet(item.worktreePath, sessions.activePaths, platform)) {
          throw new Error('工作树刚出现活跃会话引用，中止');
        }
        if (item.worktreePath && existsSync(item.worktreePath)) {
          if (existsSync(join(item.worktreePath, '.worktree-keep'))) throw new Error('出现 .worktree-keep 哨兵，中止');
          const occ = probe.checkPath(item.worktreePath);
          if (occ !== false) throw new Error('工作树被进程占用或占用状态未知，中止');
          if (!isArchivedSession && item.action !== 'prune-zombie-registration') {
            const wtRaw = tryGit(item.repoRoot, ['worktree', 'list', '--porcelain']);
            if (wtRaw === null) throw new Error('无法读取工作树登记，中止');
            const curWts = parsePorcelainWorktrees(wtRaw);
            const sameWtPath = (a, b) => {
              if (!a || !b) return false;
              const pa = safePhysical(a);
              const pb = safePhysical(b);
              if (pa && pb && pa === pb) return true;
              return normalizePathForCompare(a, platform) === normalizePathForCompare(b, platform);
            };
            const registered = curWts.find((w) => sameWtPath(w.path, item.worktreePath)) || null;
            if (!registered) throw new Error('目标工作树登记已变化，中止');
            if (registered.locked) throw new Error('工作树处于 locked 状态，保留');
            if (item.branch) {
              if (registered.detached || registered.branchRef !== `refs/heads/${item.branch}`) {
                throw new Error('目标工作树已切换分支或处于 detached HEAD，变化中止');
              }
            } else if (!registered.detached) {
              throw new Error('目标工作树已切换分支，不再处于 detached 状态，中止');
            }
          }
        }
        if (item.branch && item.headOid) {
          const curHead = tryGit(item.repoRoot, ['rev-parse', `refs/heads/${item.branch}`]);
          if (curHead !== item.headOid) throw new Error('分支 HEAD 已变化（新提交），中止');
        }

        let archivedAttached = [];
        if (isArchivedSession) {
          if (!item.branch || item.branch === item.defaultBranch || isProtectedBranchName(item.branch)) {
            throw new Error('受保护分支不可删除，保留');
          }
          if (item.action === 'switch-primary-and-delete-branch') {
            throw new Error('主检出当前分支，保留');
          }
          if (hasKeepName(item.branch) || hasKeepName(item.worktreePath)) {
            throw new Error('名称含 keep 保留标记，保留');
          }
          const wtRaw = tryGit(item.repoRoot, ['worktree', 'list', '--porcelain']);
          if (wtRaw === null) throw new Error('无法读取工作树登记，中止');
          const curWts = parsePorcelainWorktrees(wtRaw);
          const rootNorm = normalizePathForCompare(item.repoRoot, platform);
          const samePath = (a, b) => {
            if (!a || !b) return false;
            const pa = safePhysical(a);
            const pb = safePhysical(b);
            if (pa && pb && pa === pb) return true;
            return normalizePathForCompare(a, platform) === normalizePathForCompare(b, platform);
          };
          const verifyWorktreeSafe = (wtPath, registered) => {
            if (normalizePathForCompare(wtPath, platform) === rootNorm) {
              throw new Error('主检出当前分支，保留');
            }
            if (registered?.locked) throw new Error('工作树处于 locked 状态，保留');
            if (hasKeepName(wtPath)) throw new Error('名称含 keep 保留标记，保留');
            if (existsSync(wtPath)) {
              if (existsSync(join(wtPath, '.worktree-keep'))) throw new Error('出现 .worktree-keep 哨兵，中止');
              if (hasWorktreePathAlias(item.repoRoot, wtPath)) throw new Error('工作树路径存在别名，中止');
              if (isPathInSet(wtPath, sessions.activePaths, platform)) throw new Error('工作树刚出现活跃会话引用，中止');
              const occ = probe.checkPath(wtPath);
              if (occ !== false) throw new Error('工作树被进程占用或占用状态未知，中止');
            }
          };

          if (item.worktreePath) {
            const registeredTarget = curWts.find((w) => samePath(w.path, item.worktreePath)) || null;
            verifyWorktreeSafe(item.worktreePath, registeredTarget);
            if (existsSync(item.worktreePath)) {
              if (!registeredTarget) {
                throw new Error('目标工作树登记已变化，中止');
              }
              if (registeredTarget.branchRef !== `refs/heads/${item.branch}`) {
                throw new Error('目标工作树已切换分支或处于 detached HEAD，变化中止');
              }
              if (item.headOid && registeredTarget.head !== item.headOid) {
                throw new Error('目标工作树 HEAD 已变化，中止');
              }
              const liveSym = tryGit(item.worktreePath, ['symbolic-ref', '--quiet', 'HEAD']);
              if (liveSym !== `refs/heads/${item.branch}`) {
                throw new Error('目标工作树已切换分支或处于 detached HEAD，变化中止');
              }
              const liveWtHead = tryGit(item.worktreePath, ['rev-parse', 'HEAD']);
              if (item.headOid && liveWtHead !== item.headOid) {
                throw new Error('目标工作树 HEAD 已变化，中止');
              }
            } else if (registeredTarget) {
              if (registeredTarget.branchRef !== `refs/heads/${item.branch}`) {
                throw new Error('目标工作树登记分支已变化，中止');
              }
              if (item.headOid && registeredTarget.head !== item.headOid) {
                throw new Error('目标工作树登记 HEAD 已变化，中止');
              }
            }
          }

          archivedAttached = curWts.filter((w) => w.branchRef === `refs/heads/${item.branch}`);
          for (const w of archivedAttached) {
            verifyWorktreeSafe(w.path, w);
          }
          const originUrl = tryGit(item.repoRoot, ['remote', 'get-url', 'origin']);
          const ownershipPaths = [
            ...archivedAttached.map((w) => w.path),
            ...(item.worktreePath && !archivedAttached.some((w) => samePath(w.path, item.worktreePath)) ? [item.worktreePath] : []),
          ];
          const liveOwnership = resolveArchivedBranchOwnership({
            repoRoot: item.repoRoot,
            branch: item.branch,
            headOid: item.headOid,
            worktreePaths: ownershipPaths,
            originUrl,
            databases: sessions.databases,
            preloadedSnapshot: null,
            appData,
            recycleRoot,
          });
          if (!liveOwnership.ok) throw new Error(liveOwnership.reason || '本机会话记录读不到，暂缓收尾');
          if (!liveOwnership.matched) throw new Error('分支归属或工作树路径已变化，中止');
          if (liveOwnership.live) throw new Error('所属或关联会话刚变为活跃，中止');
        }

        if (dryRun) {
          entryResult.outcome = 'dry-run-ok';
          results.push(entryResult);
          continue;
        }

        // 执行不同安全动作
        if (item.action === 'prune-zombie-registration') {
          if (item.worktreePath && existsSync(item.worktreePath)) {
            throw new Error('目标工作树目录已恢复存在，不再作为僵尸清理');
          }
          mkdirSync(recoveryRoot, { recursive: true });
          const metaFile = join(recoveryRoot, `zombie-${item.id.slice(0, 12)}-${Date.now()}.json`);
          writeFileSync(metaFile, JSON.stringify({ ...item, prunedAt: new Date().toISOString() }, null, 2), { mode: 0o600 });
          const pr = runGit(item.repoRoot, ['worktree', 'prune']);
          if (!pr.ok) throw new Error(`git worktree prune 失败: ${pr.stderr}`);
          entryResult.receiptPath = metaFile;
          entryResult.outcome = 'reclaimed';
          results.push(entryResult);
          continue;
        }

        if (item.action === 'remove-scratch-worktree') {
          // 临时检出不留恢复包：判定后切到了别的提交，就不是当初判过的那份内容
          if (item.headOid && tryGit(item.worktreePath, ['rev-parse', 'HEAD']) !== item.headOid) {
            throw new Error('scratch 工作树 HEAD 已变化（切到别的提交），中止');
          }
          const st = runGit(item.worktreePath, ['status', '--porcelain=v2', '--untracked-files=all']);
          if (!st.ok || st.stdout.length > 0) throw new Error('scratch 工作树刚出现未提交改动，中止');
          const rm = runGit(item.repoRoot, ['worktree', 'remove', item.worktreePath]);
          if (!rm.ok) throw new Error(`worktree remove 失败（拒用 --force）: ${rm.stderr}`);
          tryRemoveEmptyWorktreeContainer(item.worktreePath);
          entryResult.outcome = 'reclaimed';
          results.push(entryResult);
          continue;
        }

        const recoveryTarget = item.worktreePath && existsSync(item.worktreePath) ? item.worktreePath : null;
        if (item.action === 'remove-detached-worktree' && !recoveryTarget) {
          throw new Error('目标分离工作树目录已不存在（已变化），跳过并留待下轮清理登记');
        }
        const isUntrackedOnlyReclaim = Boolean(item.untrackedOnly);
        const directArchivedDelete = isArchivedSession && item.skipRecovery === true && !isUntrackedOnlyReclaim && item.preserveRecovery !== true;
        let preCaptureUntrackedPaths = [];

        if (isUntrackedOnlyReclaim && recoveryTarget) {
          const preDirty = inspectWorktreeDirtyState(recoveryTarget);
          if (!preDirty.ok || preDirty.trackedDirty) {
            throw new Error('工作树出现已跟踪改动或状态不可读，中止回收');
          }
          preCaptureUntrackedPaths = preDirty.untrackedPaths;
        }

        if (directArchivedDelete) {
          if (!allCommitsOnDefault(item.repoRoot, item.defaultBranch, item.headOid)) {
            throw new Error('分支提交已不再完全包含于默认分支，中止');
          }
          if (recoveryTarget && !isWorktreeCleanForDirectDelete(recoveryTarget)) {
            throw new Error('工作树在清理前出现新改动，中止');
          }
          for (const w of archivedAttached) {
            if (existsSync(w.path) && !isWorktreeCleanForDirectDelete(w.path)) {
              throw new Error('工作树在清理前出现新改动，中止');
            }
          }
        } else {
          // 涉及分支或有内容工作树：必须先生成并独立空仓复验 30 天本机恢复包！
          mkdirSync(recoveryRoot, { recursive: true, mode: 0o700 });
          if (platform !== 'win32') {
            try { chmodSync(recoveryRoot, 0o700); } catch {}
          }
          const resourceId = `${item.id.slice(0, 16)}-${Date.now()}`;
          if (recoveryTarget && platform === 'win32') {
            const cap = captureWindowsWorktreeRecovery({
              repoRoot: item.repoRoot,
              worktreePath: recoveryTarget,
              branch: item.branch,
              headOid: item.headOid,
              recoveryRoot,
              resourceId,
              allowUntrackedOnly: isUntrackedOnlyReclaim,
              maxBytes: effectiveMaxRecoveryBytes,
            });
            entryResult.receiptPath = cap.receiptPath;
            entryResult.bundlePath = cap.bundlePath;
            entryResult.savedRecovery = true;
            if (isUntrackedOnlyReclaim) {
              entryResult.untrackedSavedCount = cap.untrackedCount ?? 0;
              entryResult.untrackedFiles = cap.untrackedFiles ?? [];
            }
          } else if (recoveryTarget) {
            const cap = captureRecoveryFn({
              repoRoot: item.repoRoot,
              worktreePath: recoveryTarget,
              head: item.headOid,
              recoveryRoot,
              resourceId,
              maxBytes: effectiveMaxRecoveryBytes,
            });
            verifyRecoveryFn(cap.receiptPath, { rehearse: true });
            if (isArchivedSession || isUntrackedOnlyReclaim) {
              assertRecoverySourceUnchanged(cap, recoveryTarget);
            }
            if (isUntrackedOnlyReclaim) {
              if (cap.artifacts?.manifest?.path && existsSync(cap.artifacts.manifest.path)) {
                const manifest = JSON.parse(readFileSync(cap.artifacts.manifest.path, 'utf8'));
                const capturedPaths = new Set(
                  (manifest.rows || []).filter((r) => r.type === 'file' || r.type === 'symlink').map((r) => r.path),
                );
                const missing = preCaptureUntrackedPaths.filter((p) => !capturedPaths.has(p));
                if (missing.length > 0) {
                  throw new Error(`恢复包缺少未跟踪文件（${missing.slice(0, 3).join(', ')}），中止删除`);
                }
              }
              entryResult.untrackedSavedCount = preCaptureUntrackedPaths.length;
              entryResult.untrackedFiles = preCaptureUntrackedPaths;
            }
            entryResult.receiptPath = cap.receiptPath;
            entryResult.savedRecovery = true;
          } else {
            const cap = captureBranchOnlyRecoveryFn({
              repoRoot: item.repoRoot,
              branch: item.branch,
              headOid: item.headOid,
              recoveryRoot,
              resourceId,
            });
            entryResult.receiptPath = cap.receiptPath;
            entryResult.bundlePath = cap.bundlePath;
            entryResult.savedRecovery = true;
          }
        }

        if (item.preserveRecovery === true && !entryResult.savedRecovery) {
          throw new Error('未完成恢复包保存，拒绝继续回收');
        }
        if (isUntrackedOnlyReclaim && recoveryTarget) {
          const finalDirty = inspectWorktreeDirtyState(recoveryTarget);
          if (!finalDirty.ok || finalDirty.trackedDirty) {
            throw new Error('删除前复核工作树出现已跟踪改动或状态不可读，中止');
          }
          const capturedSet = new Set(entryResult.untrackedFiles || preCaptureUntrackedPaths);
          if (finalDirty.untrackedPaths.some((p) => !capturedSet.has(p))) {
            throw new Error('删除前复核工作树出现未入恢复包的新未跟踪文件（已变化），中止');
          }
        }

        if (item.action === 'switch-primary-and-delete-branch') {
          const st = runGit(item.repoRoot, ['status', '--porcelain=v2', '--untracked-files=all']);
          if (!st.ok || st.stdout.length > 0) throw new Error('主仓库出现新改动，保留当前分支');
          const ck = runGit(item.repoRoot, ['checkout', '--no-overwrite-ignore', item.defaultBranch]);
          if (!ck.ok) throw new Error(`主仓库切回 ${item.defaultBranch} 失败: ${ck.stderr}`);
          await deleteBranchAtomicCas(item.repoRoot, item.branch, item.headOid);
          entryResult.outcome = 'reclaimed';
        } else if (item.action === 'remove-detached-worktree') {
          if (!entryResult.savedRecovery) {
            throw new Error('未保存恢复包，拒绝移除含未跟踪文件的 detached 工作树');
          }
          const finalSym = tryGit(recoveryTarget, ['symbolic-ref', '--quiet', 'HEAD']);
          const finalHead = tryGit(recoveryTarget, ['rev-parse', 'HEAD']);
          if (finalSym !== null || (item.headOid && finalHead !== item.headOid)) {
            throw new Error('删除前复核 detached 工作树状态或 HEAD 已变化，中止');
          }
          const rm = runGit(item.repoRoot, ['worktree', 'remove', '--force', recoveryTarget]);
          if (!rm.ok) throw new Error(`worktree remove 失败: ${rm.stderr}`);
          tryRemoveEmptyWorktreeContainer(recoveryTarget);
          entryResult.outcome = 'reclaimed';
        } else if (item.action === 'remove-worktree-and-branch') {
          if (recoveryTarget) {
            if (isArchivedSession || isUntrackedOnlyReclaim) {
              const finalSym = tryGit(recoveryTarget, ['symbolic-ref', '--quiet', 'HEAD']);
              const finalHead = tryGit(recoveryTarget, ['rev-parse', 'HEAD']);
              if (finalSym !== `refs/heads/${item.branch}` || (item.headOid && finalHead !== item.headOid)) {
                throw new Error('删除前复核目标工作树分支或 HEAD 已变化，中止');
              }
            }
            const allowForce = isArchivedSession || (isUntrackedOnlyReclaim && entryResult.savedRecovery === true);
            const rmArgs = allowForce
              ? ['worktree', 'remove', '--force', recoveryTarget]
              : ['worktree', 'remove', recoveryTarget];
            const rm = runGit(item.repoRoot, rmArgs);
            if (!rm.ok) {
              throw new Error(allowForce ? `worktree remove 失败: ${rm.stderr}` : `worktree remove 失败（拒用 --force）: ${rm.stderr}`);
            }
            tryRemoveEmptyWorktreeContainer(recoveryTarget);
          } else if (isArchivedSession) {
            for (const w of archivedAttached) {
              if (!existsSync(w.path)) {
                runGit(item.repoRoot, ['worktree', 'remove', w.path]);
              }
            }
          }
          await deleteBranchAtomicCas(item.repoRoot, item.branch, item.headOid);
          entryResult.outcome = 'reclaimed';
        } else if (item.action === 'delete-branch') {
          if (isArchivedSession) {
            for (const w of archivedAttached) {
              if (!existsSync(w.path)) {
                runGit(item.repoRoot, ['worktree', 'remove', w.path]);
              }
            }
          }
          await deleteBranchAtomicCas(item.repoRoot, item.branch, item.headOid);
          entryResult.outcome = 'reclaimed';
        }
      } catch (err) {
        entryResult.outcome = /漂移|活跃|占|哨兵|变化|改动|恢复存在|主检出当前分支|locked|keep|不再完全包含/.test(String(err.message)) ? 'drift-skipped' : 'failed';
        entryResult.reason = String(err.message || err);
      }
      results.push(entryResult);
    }

    // 过期恢复包两个 Cindy 目录都清（新包只写当前目录）；测试用 recoveryRootOverride 时只清指定目录。
    const pruneRoots = recoveryRootOverride ? [recoveryRoot] : listRecoveryRoots({ platform, appData });
    const expiredRecoveryPruned = dryRun ? 0 : pruneRoots.reduce((sum, root) => sum + pruneExpiredRecovery(root, effectiveRetentionDays), 0);

    let cliReclaimResult = null;
    if (plan?.cliReclaim?.enabled) {
      cliReclaimResult = await reclaimCliSessions({
        ...plan.cliReclaim,
        apply: !dryRun,
        appData,
        databasesOverride,
        platform,
        ...(cliHome ? { home: cliHome } : {}),
        ...(cliSpawnFn ? { spawnFn: cliSpawnFn } : {}),
        ...(cliLsofBin !== undefined ? { lsofBin: cliLsofBin } : {}),
        ...(cliKillFn ? { killFn: cliKillFn } : {}),
        ...(cliCurrentUser ? { currentUser: cliCurrentUser } : {}),
      });
    }

    return {
      ok: results.every((r) => r.outcome !== 'failed'),
      hostname: hostname(),
      platform,
      dryRun,
      freeBytes,
      lowDiskGuardTriggered,
      lowDiskSkipped: results.filter((r) => r.outcome === 'low-disk-skipped').length,
      reclaimed: results.filter((r) => r.outcome === 'reclaimed').length,
      driftSkipped: results.filter((r) => r.outcome === 'drift-skipped').length,
      failed: results.filter((r) => r.outcome === 'failed').length,
      expiredRecoveryPruned,
      cliReclaimResult,
      results,
    };
  } finally {
    release();
  }
}

async function main() {
  process.env.PATH = toSweeperPath({ path: process.env.PATH });
  const argv = process.argv.slice(2);
  const cmd = argv[0] || 'inventory';
  const getArg = (flag) => {
    const idx = argv.indexOf(flag);
    return idx >= 0 && argv[idx + 1] ? argv[idx + 1] : null;
  };
  const companyHostArg = getArg('--company-git-host');
  if (companyHostArg && companyHostArg.trim()) {
    process.env.LETHE_COMPANY_GIT_HOST = companyHostArg.trim();
  }
  // 本机配置缺文件或缺键时报错退出，不按空配置去清理。
  companyGitHost();

  if (cmd === 'inventory') {
    const profile = getArg('--profile') || 'workstation';
    const scanRootsRaw = getArg('--scan-roots');
    let scanRoots;
    if (scanRootsRaw) {
      const parsed = JSON.parse(Buffer.from(scanRootsRaw, 'base64url').toString('utf8'));
      if (!Array.isArray(parsed) || !parsed.every((s) => typeof s === 'string')) {
        throw new Error('--scan-roots 必须是 base64url 编码的 JSON 字符串数组');
      }
      scanRoots = parsed;
    }
    const skipGitRepos = argv.includes('--skip-git-repos') ? true : profile === 'cloud-gateway';
    const retentionRaw = getArg('--recovery-retention-days');
    const recoveryRetentionDays = retentionRaw !== null ? Number(retentionRaw) : 30;
    const cliReclaimMode = getArg('--cli-reclaim-mode') || 'stats';
    const cliRetentionRaw = getArg('--cli-retention-days');
    const cliRetentionDays = cliRetentionRaw !== null ? Number(cliRetentionRaw) : 7;

    const report = await collectInventory({
      aiAgentDir: getArg('--ai-agent') || undefined,
      profile,
      scanRoots,
      skipGitRepos,
      recoveryRetentionDays,
      cliReclaimMode,
      cliRetentionDays,
      fetchOrigin: !argv.includes('--no-fetch'),
    });
    process.stdout.write(`${JSON.stringify(report)}\n`);
    return;
  }

  if (cmd === 'execute') {
    const planFile = getArg('--plan');
    if (!planFile) throw new Error('execute 缺少 --plan <file>');
    const plan = JSON.parse(readFileSync(planFile, 'utf8'));
    const report = await executePlan(plan, { dryRun: argv.includes('--dry-run') });
    process.stdout.write(`${JSON.stringify(report)}\n`);
    if (!report.ok) process.exitCode = 1;
    return;
  }

  if (cmd === 'session-facts') {
    // 归档前复核用：只读本机会话库，输出指定会话的最新事实（不查 GitHub）。
    const ids = String(getArg('--ids') || '').split(',').filter(Boolean);
    const sessions = await collectLocalCindySessions({});
    const read = sessions.ok ? await readSessionFacts(sessions.databases, ids) : { ok: false, reason: sessions.reason, facts: new Map() };
    process.stdout.write(`${JSON.stringify({ ok: read.ok, reason: read.reason || null, facts: Object.fromEntries(read.facts) })}\n`);
    if (!read.ok) process.exitCode = 1;
    return;
  }

  throw new Error(`未知子命令: ${cmd}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    process.stderr.write(`${err.message || err}\n`);
    process.exit(1);
  });
}
