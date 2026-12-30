#!/usr/bin/env node
// closeout-preflight.mjs — 批准执行 lead 收工 0-token 只读一键预检脚本（PraiseZhu/ai-workspace#352）。
// 严格只读：不删除任何工作树/分支/定时任务，不修改仓库文件，不向 GitHub 发送任何写请求。
//
// CLI:
//   node skills/approve-exec/scripts/closeout-preflight.mjs --root <owner/repo#号>
//     [--sync-report <path>] [--repo-dir <owner/repo=path>]... [--projects-root <dir>]
//     [--no-repo-discovery] [--expected-commit <sha>] [--round <n>]
//     [--gh-fixture <path>] [--owner <login>] [--now <ISO>] [--format <json|summary>]
//
// 退出码：
//   0 = 预检完成且收工就绪（ready_for_closeout === true）
//   1 = 预检完成但存在缺项、告警或未清理残留（ready_for_closeout === false）
//   2 = 参数错误或 GitHub/输入读取失败（fail-closed，stdout 仍输出结构化 JSON 错误）
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditMergedPrEntries, CLOSEOUT_STEPS, mergedPrPassEvidence } from './lib/closeout.mjs';
import { isMain, nowIso, sha256 } from './lib/common.mjs';
import { authorAllowed, ghAuthors, ghRunner, isReadOnlyGhRequest, readComments, readIssue } from './lib/github.mjs';
import { parseIssueRef, sectionText, splitSections } from './lib/issue.mjs';
import { mergeRoute, selectChildEvents } from './lib/reconcile-rules.mjs';
import {
  BUILD_ACCEPTOR_REF,
  deviceAliasForId,
  isBuildAcceptorRef,
  isChildSessionRef,
  isLeadSessionRef,
  isRawAddress,
  sameChildSessionValue,
  splitRawAddress,
} from './lib/session-ref.mjs';
import { readFacts } from './reconcile.mjs';
import { inspectMergedPrRemoteBranch, LOCAL_PATH_RE, rootScs } from './render-acceptance-handoff.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_DEPLOY_TARGETS_PATH = resolve(SCRIPT_DIR, '../../build-accept/deploy-targets.json');
const requireFromHere = createRequire(import.meta.url);
let cachedVerification = null;
function loadVerification() {
  if (!cachedVerification) cachedVerification = requireFromHere('../../build-accept/scripts/lib/verification.mjs');
  return cachedVerification;
}

export const CLOSEOUT_PREFLIGHT_SCHEMA = 'approve-exec/closeout-preflight@1';

const HEX64_GLOBAL_RE = /(?<![0-9a-f])[0-9a-f]{64}(?![0-9a-f])/gi;
const RAW_ADDR_GLOBAL_RE = /(?<![0-9a-f])[0-9a-f]{64}::[\w-]+/gi;
const UUID_GLOBAL_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const EMAIL_GLOBAL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const PRIVATE_HOST_RE = /\b(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?:ts\.net|internal|local|lan|home\.arpa)\b/gi;
const PRIVATE_IPV4_RE = /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3})\b/g;
const FILE_URI_LOCAL_PATH_RE = /file:\/\/\/(?:(?:Users|home|tmp|private|var\/folders)\/|[A-Za-z]:[\\/])[^\s"'`<>|)\]},;]*/gi;
const UNIX_HOME_PATH_RE = /(?<![\w./-])\/(?:Users|home)\/[^/\s"'`<>|)\]},;]+(?:\/[^\s"'`<>|)\]},;]*)?/g;
const UNIX_TMP_PATH_RE = /(?<![\w./:-])\/(?:tmp|private|var\/folders)\/[^\s"'`<>|)\]},;]*/g;
const COLON_UNIX_TMP_PATH_RE = /(?<=:)\/(?:tmp|private|var\/folders)\/[^\s"'`<>|)\]},;]*/g;
const WIN_ABS_PATH_RE = /(?<![\w./-])[A-Za-z]:[\\/][^\s"'`<>|)\]},;]*/g;
const SHA40_RE = /^[0-9a-f]{40}$/i;
const SHA_PREFIX_RE = /^[0-9a-f]{7,40}$/i;
const HANDOFF_HEAD_RE = /^\[批准执行\] 交接验收 · 第 (\d+) 次$/;

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const SAFE_PUBLIC_TOKENS = new Set([
  'praisezhu',
  'praisebuild[bot]',
  'praise-qa[bot]',
  'xindong',
  'main',
  'master',
]);

// ── Desensitization ──────────────────────────────────────────────────────────

function collectSensitiveLiteralsFromLocalValues(env = process.env) {
  const path = env?.AI_WORKSPACE_LOCAL_VALUES || join(homedir(), '.config', 'ai-workspace', 'local-values.json');
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    if (!raw || typeof raw !== 'object') return [];
    const literals = new Set();
    const walk = (node, keyPath) => {
      if (typeof node === 'string') {
        const val = node.trim();
        if (val.length < 4) return;
        if (SAFE_PUBLIC_TOKENS.has(val.toLowerCase())) return;
        // Never treat repo slugs or normal short device aliases as redactable unless from sensitive keys
        const sensitiveKey = /(?:device_ids|owner_ids|owner_id|people|email|host|ip|tailscale|account|user|ssh|session|secret|token|key|feishu|lark|slack|chat|open_id)/i.test(keyPath);
        if (sensitiveKey) literals.add(val);
        return;
      }
      if (Array.isArray(node)) {
        for (const item of node) walk(item, keyPath);
        return;
      }
      if (node && typeof node === 'object') {
        for (const [k, v] of Object.entries(node)) {
          walk(v, keyPath ? `${keyPath}.${k}` : k);
        }
      }
    };
    walk(raw, '');
    return [...literals].sort((a, b) => b.length - a.length);
  } catch {
    return [];
  }
}

export function sanitizeSessionRef(raw) {
  if (raw == null) return null;
  const val = String(raw).trim();
  if (!val) return null;
  if (isBuildAcceptorRef(val) || isLeadSessionRef(val) || isChildSessionRef(val)) return val;
  if (isRawAddress(val)) {
    const { deviceId, sessionId } = splitRawAddress(val);
    const alias = deviceAliasForId(deviceId) || 'device';
    const digest = sha256(sessionId).slice(0, 8);
    return `local:${alias}@session-${digest}`;
  }
  if (UUID_GLOBAL_RE.test(val)) {
    UUID_GLOBAL_RE.lastIndex = 0;
    return `session-${sha256(val).slice(0, 8)}`;
  }
  if (HEX64_GLOBAL_RE.test(val)) {
    HEX64_GLOBAL_RE.lastIndex = 0;
    return `device-${sha256(val).slice(0, 8)}`;
  }
  return sanitizeText(val);
}

export function sanitizePath(rawPath, { repoDir = null, homeDir = homedir() } = {}) {
  const raw = String(rawPath ?? '').trim();
  if (!raw) return '<unknown-path>';
  if (repoDir) {
    try {
      const realRepo = existsSync(repoDir) ? realpathSync(repoDir) : resolve(repoDir);
      const realTarget = existsSync(raw) ? realpathSync(raw) : resolve(raw);
      if (realTarget === realRepo) return '<repo>';
      const rel = relative(realRepo, realTarget).replace(/\\/g, '/');
      if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
        return `<repo>/${rel}`;
      }
    } catch {
      // fall through to generic redaction
    }
  }
  const normalized = raw.replace(/\\/g, '/');
  const normHome = String(homeDir || '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (normHome && (normalized === normHome || normalized.startsWith(`${normHome}/`))) {
    return `~${normalized.slice(normHome.length)}`;
  }
  if (LOCAL_PATH_RE.test(raw)) {
    return `<local>/${basename(normalized) || 'path'}`;
  }
  return normalized;
}

export function sanitizeText(input, extraLiterals = []) {
  let out = String(input ?? '');
  if (!out) return out;
  out = out.replace(RAW_ADDR_GLOBAL_RE, (match) => sanitizeSessionRef(match) ?? '<session-redacted>');
  out = out.replace(HEX64_GLOBAL_RE, '<device-redacted>');
  out = out.replace(UUID_GLOBAL_RE, (match) => `session-${sha256(match).slice(0, 8)}`);
  out = out.replace(EMAIL_GLOBAL_RE, '<email-redacted>');
  out = out.replace(PRIVATE_HOST_RE, '<host-redacted>');
  out = out.replace(PRIVATE_IPV4_RE, '<ip-redacted>');
  out = out.replace(FILE_URI_LOCAL_PATH_RE, (match) => `<local>/${basename(match.replace(/\\/g, '/')) || 'path'}`);
  out = out.replace(UNIX_HOME_PATH_RE, (match) => {
    const rest = match.replace(/^\/(?:Users|home)\/[^/]+/, '');
    return `~${rest || ''}`;
  });
  out = out.replace(UNIX_TMP_PATH_RE, (match) => `<local>/${basename(match) || 'tmp'}`);
  out = out.replace(COLON_UNIX_TMP_PATH_RE, (match) => `<local>/${basename(match) || 'tmp'}`);
  out = out.replace(WIN_ABS_PATH_RE, (match) => `<local>/${basename(match.replace(/\\/g, '/')) || 'path'}`);
  for (const literal of extraLiterals) {
    if (typeof literal === 'string' && literal.length >= 4) {
      out = out.replace(new RegExp(escapeRegExp(literal), 'gi'), '<redacted>');
    }
  }
  return out;
}

function redactExtraLiteralsOnly(input, extraLiterals = []) {
  let out = String(input ?? '');
  for (const literal of extraLiterals) {
    if (typeof literal === 'string' && literal.length >= 4) {
      out = out.replace(new RegExp(escapeRegExp(literal), 'gi'), '<redacted>');
    }
  }
  return out;
}

export function sanitizeOutput(
  value,
  extraLiterals = collectSensitiveLiteralsFromLocalValues(),
  { preserveHex64Paths = new Set(), _path = '' } = {},
) {
  if (typeof value === 'string') return sanitizeText(value, extraLiterals);
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeOutput(item, extraLiterals, { preserveHex64Paths, _path }));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      const safeKey = sanitizeText(k, extraLiterals);
      const nextPath = _path ? `${_path}.${safeKey}` : safeKey;
      if (preserveHex64Paths.has(nextPath) && typeof v === 'string' && /^[0-9a-f]{64}$/i.test(v)) {
        out[safeKey] = redactExtraLiteralsOnly(v, extraLiterals);
      } else {
        out[safeKey] = sanitizeOutput(v, extraLiterals, { preserveHex64Paths, _path: nextPath });
      }
    }
    return out;
  }
  return value;
}

// ── Strict Read-Only GitHub Guard ────────────────────────────────────────────

export function createReadOnlyGh(gh, { memoize = true } = {}) {
  if (typeof gh !== 'function') throw new Error('缺少有效的 gh 读取函数');
  const cache = new Map();
  const guarded = (args) => {
    if (!Array.isArray(args) || !isReadOnlyGhRequest(args)) {
      throw new Error(`只读预检拒绝执行非只读 gh 命令：${Array.isArray(args) ? args.join(' ') : String(args)}`);
    }
    const key = memoize ? JSON.stringify(args) : null;
    if (memoize && cache.has(key)) return structuredClone(cache.get(key));
    const result = gh(args);
    if (memoize) cache.set(key, structuredClone(result));
    return result;
  };
  guarded.owner = gh.owner;
  guarded.__login = gh.__login;
  if (gh.__supportsGraphql) guarded.__supportsGraphql = true;
  return guarded;
}

// ── Strict Read-Only Local Git Inspection ────────────────────────────────────

const ALLOWED_GIT_SUBCOMMANDS = new Set([
  'worktree',
  'status',
  'for-each-ref',
  'rev-parse',
  'remote',
  'merge-base',
  'rev-list',
  'symbolic-ref',
]);

function runReadOnlyGit(repoDir, args, { exec = spawnSync, timeoutMs = 15_000 } = {}) {
  const sub = args[0];
  if (!ALLOWED_GIT_SUBCOMMANDS.has(sub)) {
    throw new Error(`只读预检拒绝执行 git 子命令：${sub}`);
  }
  if (sub === 'worktree' && args[1] !== 'list') {
    throw new Error(`只读预检拒绝执行 git worktree ${args[1] ?? ''}`);
  }
  if (sub === 'remote' && args[1] !== 'get-url') {
    throw new Error(`只读预检拒绝执行 git remote ${args[1] ?? ''}`);
  }
  const res = exec('git', ['-C', repoDir, ...args], {
    encoding: 'utf8',
    timeout: timeoutMs,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (res.error) {
    return { ok: false, status: null, stdout: '', stderr: String(res.error.message || res.error) };
  }
  if (res.signal) {
    return { ok: false, status: null, stdout: String(res.stdout ?? ''), stderr: `killed by signal ${res.signal}` };
  }
  return {
    ok: res.status === 0,
    status: res.status,
    stdout: String(res.stdout ?? ''),
    stderr: String(res.stderr ?? ''),
  };
}

function expandHome(rawPath, homeDir = homedir()) {
  if (typeof rawPath !== 'string') return '';
  if (rawPath === '~') return homeDir;
  if (rawPath.startsWith('~/')) return join(homeDir, rawPath.slice(2));
  return rawPath;
}

function parseRepoSlugFromRemoteUrl(remoteUrl) {
  const raw = String(remoteUrl ?? '').trim();
  const m = /(?:github\.com[:/])([\w.-]+\/[\w.-]+?)(?:\.git)?$/i.exec(raw);
  return m ? m[1] : null;
}

export function parseRepoDirSpecs(rawList, defaultRepo = null) {
  const map = new Map();
  const list = Array.isArray(rawList) ? rawList : (rawList ? [rawList] : []);
  for (const item of list) {
    const str = String(item ?? '').trim();
    if (!str) continue;
    const eq = str.indexOf('=');
    if (eq > 0 && /^[\w.-]+\/[\w.-]+$/.test(str.slice(0, eq).trim())) {
      const repo = str.slice(0, eq).trim();
      const dir = expandHome(str.slice(eq + 1).trim());
      map.set(repo.toLowerCase(), { repo, dir, source: 'cli' });
    } else if (defaultRepo) {
      map.set(defaultRepo.toLowerCase(), { repo: defaultRepo, dir: expandHome(str), source: 'cli' });
    } else {
      throw new Error(`--repo-dir 须写成 <owner/repo>=<路径>（多仓时不可省略仓名）：${str}`);
    }
  }
  return map;
}

function discoverRepoDirsFromDeployTargets(deployTargetsPath = DEFAULT_DEPLOY_TARGETS_PATH, homeDir = homedir()) {
  const map = new Map();
  if (!deployTargetsPath || !existsSync(deployTargetsPath)) return map;
  try {
    const parsed = JSON.parse(readFileSync(deployTargetsPath, 'utf8'));
    for (const target of parsed?.targets ?? []) {
      const repo = typeof target?.repo === 'string' ? target.repo.trim() : '';
      const vs = target?.versionSource;
      if (!repo || vs?.type !== 'git-head' || vs?.sshHost || typeof vs?.path !== 'string') continue;
      const key = repo.toLowerCase();
      if (!map.has(key)) {
        map.set(key, { repo, dir: expandHome(vs.path, homeDir), source: 'deploy-targets' });
      }
    }
  } catch {
    // ignore malformed optional catalog; missing repo dir still fails closed later
  }
  return map;
}

function discoverRepoDirsFromProjectsRoot(projectsRoot, wantedLowerSet, { exec = spawnSync } = {}) {
  const map = new Map();
  if (!projectsRoot || !existsSync(projectsRoot) || wantedLowerSet.size === 0) return map;
  let entries = [];
  try {
    entries = readdirSync(projectsRoot, { withFileTypes: true });
  } catch {
    return map;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name.startsWith('_')) continue;
    const candidate = join(projectsRoot, entry.name);
    if (!existsSync(join(candidate, '.git'))) continue;
    const remote = runReadOnlyGit(candidate, ['remote', 'get-url', 'origin'], { exec, timeoutMs: 5_000 });
    if (!remote.ok) continue;
    const slug = parseRepoSlugFromRemoteUrl(remote.stdout);
    if (!slug) continue;
    const key = slug.toLowerCase();
    if (wantedLowerSet.has(key) && !map.has(key)) {
      map.set(key, { repo: slug, dir: candidate, source: 'projects-root' });
    }
  }
  return map;
}

export function resolveRepoDirs(repos, {
  cliRepoDirs = new Map(),
  projectsRoot = join(homedir(), 'AI-Agent', 'Claude', 'projects'),
  discover = true,
  deployTargetsPath = DEFAULT_DEPLOY_TARGETS_PATH,
  homeDir = homedir(),
  exec = spawnSync,
} = {}) {
  const resolved = new Map();
  const deployMap = discover ? discoverRepoDirsFromDeployTargets(deployTargetsPath, homeDir) : new Map();
  const missing = new Set();

  for (const repo of repos) {
    const key = repo.toLowerCase();
    if (cliRepoDirs.has(key)) {
      resolved.set(key, { ...cliRepoDirs.get(key), repo });
    } else if (deployMap.has(key)) {
      resolved.set(key, { ...deployMap.get(key), repo });
    } else {
      missing.add(key);
    }
  }

  if (discover && missing.size > 0) {
    const scanned = discoverRepoDirsFromProjectsRoot(projectsRoot, missing, { exec });
    for (const [key, entry] of scanned.entries()) {
      resolved.set(key, entry);
      missing.delete(key);
    }
  }

  // Include any extra cliRepoDirs not already in repos list
  for (const [key, entry] of cliRepoDirs.entries()) {
    if (!resolved.has(key)) resolved.set(key, entry);
  }

  return resolved;
}

export function parseWorktreePorcelain(stdout) {
  const entries = [];
  let current = null;
  for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line) {
      if (current) entries.push(current);
      current = null;
      continue;
    }
    if (line.startsWith('worktree ')) {
      if (current) entries.push(current);
      current = { path: line.slice('worktree '.length).trim(), head: null, branch: null, detached: false, bare: false, prunable: false };
    } else if (current) {
      if (line.startsWith('HEAD ')) current.head = line.slice('HEAD '.length).trim();
      else if (line.startsWith('branch ')) current.branch = line.slice('branch '.length).trim().replace(/^refs\/heads\//, '');
      else if (/^locked( |$)/.test(line)) current.locked = true;
      else if (line === 'detached') current.detached = true;
      else if (line === 'bare') current.bare = true;
      else if (line === 'prunable' || line.startsWith('prunable ')) current.prunable = true;
    }
  }
  if (current) entries.push(current);
  return entries;
}

function parsePorcelainStatus(stdout) {
  const lines = String(stdout ?? '').split(/\r?\n/).filter((l) => l.length > 0);
  let modified = 0;
  let untracked = 0;
  for (const line of lines) {
    if (line.startsWith('??')) untracked += 1;
    else modified += 1;
  }
  return { dirty: lines.length > 0, modified_count: modified, untracked_count: untracked, total_changes: lines.length };
}

export function inspectLocalRepo(repo, repoDir, {
  mergedHeads = [],
  baseCommit = null,
  bases = new Map(),
  exec = spawnSync,
  homeDir = homedir(),
} = {}) {
  const headSet = new Set(mergedHeads.filter((h) => typeof h === 'string' && h).map((h) => h.toLowerCase()));
  if (!repoDir || !existsSync(repoDir)) {
    return {
      repo,
      exists: false,
      ok: false,
      error: `目标仓 ${repo} 本地路径不存在`,
      main_head: null,
      main_dirty: false,
      worktrees: [],
      linked_worktrees: [],
      dirty_worktrees: [],
      residual_branches: [],
    };
  }

  const top = runReadOnlyGit(repoDir, ['rev-parse', '--show-toplevel'], { exec });
  if (!top.ok || !top.stdout.trim()) {
    return {
      repo,
      exists: false,
      ok: false,
      error: `目标仓 ${repo} 路径不是有效的 git 仓库（${top.stderr.trim() || `exit ${top.status ?? 'null'}`}）`,
      main_head: null,
      main_dirty: false,
      worktrees: [],
      linked_worktrees: [],
      dirty_worktrees: [],
      residual_branches: [],
    };
  }

  const wtList = runReadOnlyGit(repoDir, ['worktree', 'list', '--porcelain'], { exec });
  if (!wtList.ok) {
    return {
      repo,
      exists: true,
      ok: false,
      error: `读取 ${repo} 工作树失败（${wtList.stderr.trim() || `exit ${wtList.status ?? 'null'}`}）`,
      main_head: null,
      main_dirty: false,
      worktrees: [],
      linked_worktrees: [],
      dirty_worktrees: [],
      residual_branches: [],
    };
  }

  const rawWorktrees = parseWorktreePorcelain(wtList.stdout);
  const mainWtPath = rawWorktrees[0]?.path ?? top.stdout.trim();
  const worktrees = [];
  const attachedBranches = new Set();
  const errors = [];

  const baseCandidates = ['refs/heads/main', 'refs/heads/master', 'refs/remotes/origin/main', 'refs/remotes/origin/master'];
  let baseRef = null;
  let mainHead = null;
  for (const cand of baseCandidates) {
    const rev = runReadOnlyGit(repoDir, ['rev-parse', '--verify', cand], { exec });
    if (rev.ok && SHA40_RE.test(rev.stdout.trim())) {
      baseRef = cand;
      mainHead = rev.stdout.trim();
      break;
    }
  }
  if (!mainHead) {
    const headRev = runReadOnlyGit(repoDir, ['rev-parse', 'HEAD'], { exec });
    if (headRev.ok && SHA40_RE.test(headRev.stdout.trim())) mainHead = headRev.stdout.trim();
  }

  const branchRes = runReadOnlyGit(repoDir, ['for-each-ref', '--format=%(refname:strip=2)\t%(objectname)', 'refs/heads'], { exec });
  if (!branchRes.ok) {
    errors.push(`读取 ${repo} 本地分支失败（${branchRes.stderr.trim() || `exit ${branchRes.status ?? 'null'}`}）`);
  }

  // 新克隆可能没有压缩合并前的提交。没有待分类的本地对象时无需读取其历史。
  const hasCandidates = rawWorktrees.length > 1 || branchRes.stdout.split(/\r?\n/).some(line => {
    const name = line.split('\t')[0];
    return name && name !== 'main' && name !== 'master';
  });
  // 压缩合并后，基线可达的历史不属于本次 PR。精确 head 兼容普通合并。
  const commits = new Set(headSet);
  for (const head of hasCandidates ? headSet : []) {
    const baseline = bases.get(head) ?? baseCommit ?? baseRef;
    if (!baseline || !SHA40_RE.test(head)) continue;
    const fork = runReadOnlyGit(repoDir, ['merge-base', baseline, head], { exec });
    if (!fork.ok || !SHA40_RE.test(fork.stdout.trim())) {
      if (bases.has(head) || baseCommit) errors.push('缺少 PR 基线或提交，请先同步仓库历史');
      continue;
    }
    const range = runReadOnlyGit(repoDir, ['rev-list', head, '--not', baseline], { exec });
    if (!range.ok) errors.push('无法读取 PR 提交范围');
    else for (const oid of range.stdout.trim().split(/\s+/)) if (SHA40_RE.test(oid)) commits.add(oid);
  }

  for (let i = 0; i < rawWorktrees.length; i += 1) {
    const wt = rawWorktrees[i];
    const isMainWt = i === 0;
    if (wt.branch) attachedBranches.add(wt.branch);
    let statusInfo = { dirty: false, modified_count: 0, untracked_count: 0, total_changes: 0, status_error: null };
    if (wt.bare || wt.prunable || !existsSync(wt.path)) {
      if (!wt.bare) statusInfo.status_error = wt.prunable ? 'prunable' : 'missing_dir';
    } else {
      const st = runReadOnlyGit(wt.path, ['status', '--porcelain'], { exec });
      if (!st.ok) {
        statusInfo = {
          dirty: true,
          modified_count: 0,
          untracked_count: 0,
          total_changes: 0,
          status_error: st.stderr.trim() || `git status exit ${st.status ?? 'null'}`,
        };
        if (isMainWt || commits.has(wt.head)) errors.push(`工作树 ${sanitizePath(wt.path, { repoDir: mainWtPath, homeDir })} 状态读取失败`);
      } else {
        statusInfo = { ...parsePorcelainStatus(st.stdout), status_error: null };
      }
    }
    worktrees.push({
      is_main: isMainWt,
      path_label: sanitizePath(wt.path, { repoDir: mainWtPath, homeDir }),
      branch: wt.branch,
      head: wt.head,
      detached: wt.detached,
      prunable: wt.prunable,
      dirty: statusInfo.dirty,
      modified_count: statusInfo.modified_count,
      untracked_count: statusInfo.untracked_count,
      locked: Boolean(wt.locked),
      this_run: !isMainWt && commits.has(wt.head),
      matches_run_pr: commits.has(wt.head),
      ...(statusInfo.status_error ? { status_error: statusInfo.status_error } : {}),
    });
  }

  const residualBranches = [];
  const otherBranches = [];
  if (branchRes.ok) {
    for (const line of branchRes.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const [name, sha] = line.split('\t');
      if (!name || name === 'main' || name === 'master') continue;
      let mergedIntoBase = false;
      if (baseRef && sha) {
        const anc = runReadOnlyGit(repoDir, ['merge-base', '--is-ancestor', sha, baseRef], { exec });
        if (anc.status === 0 && !anc.stderr) mergedIntoBase = true;
      }
      const matchesRunPr = commits.has(sha);
      const attachedWorktree = attachedBranches.has(name);
      (matchesRunPr ? residualBranches : otherBranches).push({
        this_run: matchesRunPr,
        name,
        head: sha || null,
        merged_into_base: mergedIntoBase,
        matches_run_pr: matchesRunPr,
        attached_worktree: attachedWorktree,
      });
    }
  }

  const linkedWorktrees = worktrees.filter((wt) => wt.this_run);
  const dirtyLinkedWorktrees = linkedWorktrees.filter((wt) => wt.dirty || wt.status_error);
  const mainDirty = Boolean(worktrees[0]?.dirty);

  const ok = errors.length === 0
    && linkedWorktrees.length === 0
    && residualBranches.length === 0
    && !mainDirty;

  return {
    repo,
    exists: true,
    ok,
    ...(errors.length ? { error: errors.join('；') } : {}),
    main_head: mainHead,
    main_dirty: mainDirty,
    worktrees,
    other_branches: otherBranches,
    other_worktrees: worktrees.filter(w => !w.is_main && !w.this_run),
    linked_worktrees: linkedWorktrees,
    dirty_worktrees: dirtyLinkedWorktrees,
    residual_branches: residualBranches,
  };
}

export function inspectLocalRepos(repos, {
  repoDirMap = new Map(),
  mergedPrs = [],
  exec = spawnSync,
  homeDir = homedir(),
} = {}) {
  const uniqueRepos = [...new Set([
    ...repos,
    ...[...repoDirMap.values()].map((e) => e.repo),
  ])].sort((a, b) => a.localeCompare(b));

  const byRepo = [];
  const missingRepos = [];
  const issues = [];

  for (const repo of uniqueRepos) {
    const entry = repoDirMap.get(repo.toLowerCase()) ?? null;
    const prs = mergedPrs.filter(pr => pr.repo?.toLowerCase() === repo.toLowerCase() && pr.head);
    const heads = prs.map(pr => pr.head);
    const bases = new Map();
    for (const pr of prs) {
      // BUILD 的记录只有合入提交。普通合并和压缩合并的第一父提交都是合入前的目标分支。
      if (SHA40_RE.test(pr.base_sha)) bases.set(pr.head.toLowerCase(), pr.base_sha);
      else if (SHA40_RE.test(pr.merge_commit_sha) && pr.merge_commit_sha !== pr.head) {
        bases.set(pr.head.toLowerCase(), pr.merge_commit_sha + '^1');
      }
    }
    const info = inspectLocalRepo(repo, entry?.dir ?? null, { mergedHeads: heads, bases, exec, homeDir });
    byRepo.push(info);
    if (!info.exists) {
      missingRepos.push(repo);
      issues.push(info.error);
    } else {
      if (info.error) issues.push(info.error);
      if (info.linked_worktrees.length > 0) {
        const dirtyCount = info.dirty_worktrees.length;
        issues.push(`${repo} 残留 ${info.linked_worktrees.length} 个工作树（其中脏工作树 ${dirtyCount} 个）`);
      }
      if (info.residual_branches.length > 0) {
        issues.push(`${repo} 残留 ${info.residual_branches.length} 个未清本地分支（${info.residual_branches.map((b) => b.name).slice(0, 4).join('、')}）`);
      }
      if (info.main_dirty) {
        issues.push(`${repo} 主检出工作区存在未提交改动`);
      }
    }
  }

  return {
    ok: byRepo.length > 0 && byRepo.every((r) => r.ok),
    repos: byRepo,
    missing_repos: missingRepos,
    residual_worktree_count: byRepo.reduce((sum, r) => sum + r.linked_worktrees.length, 0),
    dirty_worktree_count: byRepo.reduce((sum, r) => sum + r.dirty_worktrees.length, 0),
    dirty_main_count: byRepo.filter((r) => r.main_dirty).length,
    residual_branch_count: byRepo.reduce((sum, r) => sum + r.residual_branches.length, 0),
    issues,
  };
}

// ── Five-Device Sync Report Inspection ───────────────────────────────────────

function defaultSyncReportCandidates(env = process.env, homeDir = homedir()) {
  const candidates = [];
  if (env?.FLEET_SYNC_REPORT) candidates.push(expandHome(env.FLEET_SYNC_REPORT, homeDir));
  if (env?.FLEET_STATE_DIR) candidates.push(join(expandHome(env.FLEET_STATE_DIR, homeDir), 'last_sync_report.json'));
  candidates.push(join(homeDir, 'AI-Agent', 'Claude', 'projects', 'Project ClaudeHome', '_tmp', 'fleet-state', 'last_sync_report.json'));
  candidates.push(join(homeDir, 'AI-Agent', 'Claude', 'projects', 'Project ClaudeHome', 'state', 'last_sync_report.json'));
  return [...new Set(candidates)];
}

function repoNamesForSyncReport(repo) {
  const slug = String(repo ?? '').split('/').at(-1) || '';
  const lower = String(repo ?? '').toLowerCase();
  const names = new Set([slug, slug.toLowerCase(), lower]);
  if (lower === 'praisezhu/ai-workspace') {
    names.add('Project ClaudeHome');
    names.add('ai-workspace');
  } else if (lower === 'praisezhu/vigil') {
    names.add('Project Vigil');
    names.add('vigil');
  } else if (lower === 'praisezhu/review-pr') {
    names.add('Review-pr');
    names.add('review-pr');
  } else if (lower === 'xindong/cindy-mivo-plugin') {
    names.add('Project Cindy-Mivo-Plugin');
    names.add('cindy-mivo-plugin');
  }
  return names;
}

function commitsMatchOrDescend(expectedSha, reportedSha, repoDir = null, exec = spawnSync) {
  if (!expectedSha || !reportedSha) return false;
  const exp = String(expectedSha).trim().toLowerCase();
  const rep = String(reportedSha).trim().toLowerCase();
  if (!SHA_PREFIX_RE.test(exp) || !SHA_PREFIX_RE.test(rep)) return false;
  if (exp === rep) return true;
  if (exp.length !== rep.length && (exp.startsWith(rep) || rep.startsWith(exp))) return true;
  if (repoDir && existsSync(repoDir) && SHA40_RE.test(exp) && SHA40_RE.test(rep)) {
    const anc = runReadOnlyGit(repoDir, ['merge-base', '--is-ancestor', exp, rep], { exec });
    if (anc.status === 0 && !anc.stderr) return true;
  }
  return false;
}

export function inspectFleetSync({
  syncReportPath = null,
  repos = [],
  expectedCommit = null,
  mergedPrs = [],
  repoDirMap = new Map(),
  env = process.env,
  homeDir = homedir(),
  exec = spawnSync,
} = {}) {
  const aiWorkspaceInvolved = repos.some((r) => r.toLowerCase() === 'praisezhu/ai-workspace');
  const explicitReport = Boolean(syncReportPath);
  const candidates = explicitReport
    ? [expandHome(syncReportPath, homeDir)]
    : defaultSyncReportCandidates(env, homeDir);
  const foundPath = candidates.find((p) => p && existsSync(p)) ?? null;

  if (!foundPath) {
    const reason = explicitReport
      ? `指定的五机同步报告不存在：${sanitizePath(candidates[0], { homeDir })}`
      : '未找到五机同步报告 last_sync_report.json（请传 --sync-report 或设置 FLEET_SYNC_REPORT / FLEET_STATE_DIR）';
    return {
      required: aiWorkspaceInvolved || explicitReport,
      present: false,
      degraded: true,
      ok: false,
      status: 'missing',
      report_path: sanitizePath(candidates[0] ?? 'last_sync_report.json', { homeDir }),
      timestamp: null,
      online_devices: [],
      offline_devices: [],
      selfcheck: { pass: 0, fail: 0, skip: 0, failed_devices: [] },
      commit_alignment: {
        repo: aiWorkspaceInvolved ? 'PraiseZhu/ai-workspace' : (repos[0] ?? null),
        expected: expectedCommit || null,
        checked: false,
        aligned: false,
        reported: {},
        mismatched_devices: [],
      },
      alerts: [],
      error: reason,
      issues: [reason],
    };
  }

  let report;
  try {
    report = JSON.parse(readFileSync(foundPath, 'utf8'));
    if (!report || typeof report !== 'object' || Array.isArray(report)) {
      throw new Error('报告顶层不是 JSON 对象');
    }
  } catch (err) {
    const reason = `五机同步报告解析失败：${err.message}`;
    return {
      required: aiWorkspaceInvolved || explicitReport,
      present: true,
      degraded: true,
      ok: false,
      status: 'invalid',
      report_path: sanitizePath(foundPath, { homeDir }),
      timestamp: null,
      online_devices: [],
      offline_devices: [],
      selfcheck: { pass: 0, fail: 0, skip: 0, failed_devices: [] },
      commit_alignment: {
        repo: aiWorkspaceInvolved ? 'PraiseZhu/ai-workspace' : (repos[0] ?? null),
        expected: expectedCommit || null,
        checked: false,
        aligned: false,
        reported: {},
        mismatched_devices: [],
      },
      alerts: [],
      error: reason,
      issues: [reason],
    };
  }

  const issues = [];
  const status = typeof report.status === 'string' ? report.status : 'UNKNOWN';
  if (status !== 'OK') {
    issues.push(`五机同步状态为 ${status}（非 OK）`);
  }
  if (report.dryRun === true) {
    issues.push('五机同步报告为 dryRun 模式，未执行真实同步');
  }

  const reportMs = Date.parse(report.timestamp ?? '');
  const timestampValid = typeof report.timestamp === 'string' && Number.isFinite(reportMs);
  if (!timestampValid) {
    issues.push('五机同步报告缺少合法的 timestamp 时间戳');
  }

  const onlineDevices = Array.isArray(report.onlineDevices) ? report.onlineDevices.map((d) => sanitizeText(String(d))) : [];
  const offlineDevices = Array.isArray(report.offlineDevices) ? report.offlineDevices.map((d) => sanitizeText(String(d))) : [];
  if (onlineDevices.length === 0) {
    issues.push('五机同步报告缺少在线设备列表（onlineDevices 为空）');
  }
  if (offlineDevices.length > 0) {
    issues.push(`同步报告有离线设备：${offlineDevices.join('、')}`);
  }

  const selfcheck = { pass: 0, fail: 0, skip: 0, failed_devices: [] };
  const hasSelfcheck = Boolean(report.selfcheck && typeof report.selfcheck === 'object' && !Array.isArray(report.selfcheck) && Object.keys(report.selfcheck).length > 0);
  if (!hasSelfcheck) {
    issues.push('五机同步报告缺少 selfcheck 自检明细');
  } else {
    for (const [dev, entry] of Object.entries(report.selfcheck)) {
      const st = entry?.status;
      if (st === 'pass') selfcheck.pass += 1;
      else if (st === 'fail') {
        selfcheck.fail += 1;
        selfcheck.failed_devices.push(sanitizeText(dev));
      } else {
        selfcheck.skip += 1;
      }
    }
  }
  if (selfcheck.fail > 0) {
    issues.push(`B1 自检失败设备：${selfcheck.failed_devices.join('、')}`);
  }

  const alerts = Array.isArray(report.alerts) ? report.alerts.map((a) => sanitizeText(String(a))) : [];
  if (alerts.length > 0) {
    issues.push(`同步报告含 ${alerts.length} 条告警：${alerts.slice(0, 2).join('；')}`);
  }

  const targetRepos = repos.length ? repos : ['PraiseZhu/ai-workspace'];
  const primaryRepo = aiWorkspaceInvolved ? 'PraiseZhu/ai-workspace' : targetRepos[0];
  const primaryNames = repoNamesForSyncReport(primaryRepo);
  const allTargetNames = new Set();
  for (const r of targetRepos) {
    for (const n of repoNamesForSyncReport(r)) {
      allTargetNames.add(n);
      allTargetNames.add(n.toLowerCase());
    }
  }
  const matchesAnyTargetRepo = (name) => {
    const s = String(name ?? '');
    return Boolean(s) && (allTargetNames.has(s) || allTargetNames.has(s.toLowerCase()));
  };
  const primaryDir = repoDirMap.get(primaryRepo.toLowerCase())?.dir ?? null;

  // Determine expected commit SHA:
  // Explicit --expected-commit wins; otherwise pick the latest merged PR by merged_at (not array order)
  // and avoid letting a stale local main self-confirm an outdated sync report.
  const primaryMergedPrs = mergedPrs
    .filter((p) => p.repo?.toLowerCase() === primaryRepo.toLowerCase() && (p.merge_commit_sha || p.head))
    .slice()
    .sort((a, b) => {
      const ta = Date.parse(a.merged_at ?? '');
      const tb = Date.parse(b.merged_at ?? '');
      if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb;
      if (Number.isFinite(ta) !== Number.isFinite(tb)) return Number.isFinite(ta) ? 1 : -1;
      return (Number(a.number) || 0) - (Number(b.number) || 0);
    });
  const latestPrimaryPr = primaryMergedPrs.at(-1) ?? null;
  const latestPrimaryMergedMs = Date.parse(latestPrimaryPr?.merged_at ?? '');
  let localMainHead = null;
  let localMainCommitterMs = Number.NaN;
  if (primaryDir && existsSync(primaryDir)) {
    const rev = runReadOnlyGit(primaryDir, ['rev-parse', 'refs/heads/main'], { exec });
    if (rev.ok && SHA40_RE.test(rev.stdout.trim())) localMainHead = rev.stdout.trim();
    const dt = runReadOnlyGit(primaryDir, ['for-each-ref', '--format=%(committerdate:iso-strict)', 'refs/heads/main'], { exec });
    if (dt.ok && dt.stdout.trim()) localMainCommitterMs = Date.parse(dt.stdout.trim());
  }
  const latestPrSha = (latestPrimaryPr?.merge_commit_sha && SHA40_RE.test(latestPrimaryPr.merge_commit_sha))
    ? latestPrimaryPr.merge_commit_sha
    : (latestPrimaryPr?.head && SHA40_RE.test(latestPrimaryPr.head) ? latestPrimaryPr.head : null);

  let expected = expectedCommit ? String(expectedCommit).trim() : null;
  if (!expected) {
    const localMainStale = Boolean(
      localMainHead
      && latestPrSha
      && localMainHead.toLowerCase() !== latestPrSha.toLowerCase()
      && !commitsMatchOrDescend(latestPrSha, localMainHead, primaryDir, exec)
      && (!Number.isFinite(localMainCommitterMs) || !Number.isFinite(latestPrimaryMergedMs) || localMainCommitterMs < latestPrimaryMergedMs),
    );
    if (localMainStale) {
      expected = latestPrSha;
    } else if (localMainHead) {
      expected = localMainHead;
    } else if (latestPrSha) {
      expected = latestPrSha;
    }
  }

  // Inspect per-device git state and commit heads in report across ALL target repos
  const reportedHeads = {};
  const gitProblems = [];
  const hasGitMap = Boolean(report.git && typeof report.git === 'object' && !Array.isArray(report.git) && Object.keys(report.git).length > 0);
  if (!hasGitMap) {
    gitProblems.push('五机同步报告缺少 git 同步明细');
  }
  if (typeof report.commit === 'string' && SHA_PREFIX_RE.test(report.commit.trim())) {
    reportedHeads.report = report.commit.trim();
  } else if (typeof report.head === 'string' && SHA_PREFIX_RE.test(report.head.trim())) {
    reportedHeads.report = report.head.trim();
  }
  if (report.repo_heads && typeof report.repo_heads === 'object') {
    for (const [k, v] of Object.entries(report.repo_heads)) {
      if (primaryNames.has(k) || primaryNames.has(k.toLowerCase())) {
        if (typeof v === 'string' && SHA_PREFIX_RE.test(v.trim())) reportedHeads.repo_heads = v.trim();
      }
    }
  }

  if (hasGitMap) {
    for (const [dev, g] of Object.entries(report.git)) {
      const safeDev = sanitizeText(dev);
      if (!g || typeof g !== 'object') continue;
      if (typeof g.error === 'string' && g.error) {
        gitProblems.push(`${safeDev} Git 扫描报错：${sanitizeText(g.error)}`);
        continue;
      }
      // Mac format: dirtySkipped / branchSkipped / errors / heads — check ALL target repos
      for (const dirtyRepo of Array.isArray(g.dirtySkipped) ? g.dirtySkipped : []) {
        if (matchesAnyTargetRepo(dirtyRepo)) {
          gitProblems.push(`${safeDev} 因工作区脏跳过同步 ${dirtyRepo}`);
        }
      }
      for (const br of Array.isArray(g.branchSkipped) ? g.branchSkipped : []) {
        const name = typeof br === 'string' ? br : br?.name;
        if (name && matchesAnyTargetRepo(name)) {
          gitProblems.push(`${safeDev} 因非主分支跳过同步 ${name}`);
        }
      }
      for (const errItem of Array.isArray(g.errors) ? g.errors : []) {
        const name = typeof errItem === 'string' ? errItem : errItem?.name;
        if (!name || matchesAnyTargetRepo(name)) {
          gitProblems.push(`${safeDev} 同步 ${name || primaryRepo} 失败`);
        }
      }
      if (g.heads && typeof g.heads === 'object') {
        for (const [repoKey, sha] of Object.entries(g.heads)) {
          if ((primaryNames.has(repoKey) || primaryNames.has(repoKey.toLowerCase())) && typeof sha === 'string' && SHA_PREFIX_RE.test(sha.trim())) {
            reportedHeads[safeDev] = sha.trim();
          }
        }
      }
      // Windows bundle format: git[dev][repoSlug] = { action, head } — check ALL target repos
      for (const [repoKey, entry] of Object.entries(g)) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        if (primaryNames.has(repoKey) || primaryNames.has(repoKey.toLowerCase())) {
          if (typeof entry.head === 'string' && SHA_PREFIX_RE.test(entry.head.trim())) {
            reportedHeads[safeDev] = entry.head.trim();
          }
        }
        if (matchesAnyTargetRepo(repoKey)) {
          const action = String(entry.action ?? '');
          const badAction = action === 'failed'
            || action.endsWith('-failed')
            || action === 'missing-local'
            || action === 'dirty-skipped'
            || action === 'branch-skipped'
            || action.startsWith('would-');
          if (badAction) {
            gitProblems.push(`${safeDev} 同步 ${repoKey} 异常（${action}）`);
          }
        }
      }
    }
  }
  issues.push(...gitProblems);

  // Check commit alignment against expected SHA (fail-closed when expected is known but no reported SHA exists)
  const mismatchedDevices = [];
  const reportedEntries = Object.entries(reportedHeads);
  let unverifiedCommit = false;
  if (expected && reportedEntries.length > 0) {
    for (const [dev, sha] of reportedEntries) {
      if (!commitsMatchOrDescend(expected, sha, primaryDir, exec)) {
        mismatchedDevices.push({ device: dev, reported: sha, expected });
      }
    }
  } else if (expected && reportedEntries.length === 0) {
    unverifiedCommit = true;
    issues.push(`五机同步报告未记录 ${primaryRepo} 的提交号，无法核对是否对齐 ${expected.slice(0, 10)}`);
  }
  if (mismatchedDevices.length > 0) {
    issues.push(`五机同步提交号未对齐（期望 ${expected.slice(0, 10)}，落后设备：${mismatchedDevices.map((m) => `${m.device}@${m.reported.slice(0, 10)}`).join('、')}）`);
  }

  // Check staleness vs latest merged PR timestamp
  let stale = !timestampValid;
  const latestMergedMs = mergedPrs
    .map((p) => Date.parse(p.merged_at ?? ''))
    .filter(Number.isFinite)
    .sort((a, b) => a - b)
    .at(-1);
  if (timestampValid && Number.isFinite(latestMergedMs) && reportMs < latestMergedMs) {
    stale = true;
    issues.push(`同步报告时间（${report.timestamp}）早于最近 PR 合并时间，须重跑五机同步`);
  }

  const commitAligned = Boolean(
    expected
      ? (reportedEntries.length > 0 && mismatchedDevices.length === 0 && !stale && !unverifiedCommit)
      : (timestampValid && hasGitMap && gitProblems.length === 0 && !stale),
  );

  const ok = status === 'OK'
    && report.dryRun !== true
    && timestampValid
    && onlineDevices.length > 0
    && offlineDevices.length === 0
    && hasSelfcheck
    && selfcheck.fail === 0
    && alerts.length === 0
    && hasGitMap
    && gitProblems.length === 0
    && mismatchedDevices.length === 0
    && !unverifiedCommit
    && !stale;

  return {
    required: aiWorkspaceInvolved || explicitReport,
    present: true,
    degraded: false,
    ok,
    status,
    report_path: sanitizePath(foundPath, { homeDir }),
    timestamp: report.timestamp ?? null,
    online_devices: onlineDevices,
    offline_devices: offlineDevices,
    selfcheck,
    stale,
    commit_alignment: {
      repo: primaryRepo,
      expected,
      checked: Boolean(expected && reportedEntries.length > 0),
      aligned: commitAligned,
      reported: reportedHeads,
      mismatched_devices: mismatchedDevices,
    },
    alerts,
    issues,
  };
}

// ── Strict Read-Only Remote Branch Inspection ────────────────────────────────

export function inspectRemoteBranches({ gh, mergedPrs = [], prDetailsByRef = new Map(), prDetailErrorsByRef = new Map() } = {}) {
  const branches = [];
  const residuals = [];
  const issues = [];

  for (const pr of mergedPrs) {
    if (!pr?.merged) continue;
    const key = pr.ref.toLowerCase();
    const detailError = prDetailErrorsByRef.get(key) ?? null;
    const pull = prDetailsByRef.get(key) ?? null;
    if (detailError || !pull) {
      const msg = detailError || '缺少 PR 详情';
      branches.push({
        pr: pr.ref,
        repo: pr.repo,
        number: pr.number,
        branch: null,
        merged_head: pr.head ?? null,
        status: 'error',
        exists: null,
        tip_sha: null,
        matches_merged_head: null,
        protected: null,
        deletable: false,
        error: msg,
      });
      issues.push(`${pr.ref} 远端分支未核实（无法读取 PR 详情：${msg}）`);
      continue;
    }
    try {
      const info = inspectMergedPrRemoteBranch({
        gh,
        repo: pr.repo,
        prNumber: pr.number,
        headSha: pr.head,
        pull,
        checkOpenPrs: false,
      });
      if (info.skipped) {
        const msg = info.reason || 'PR 详情缺少 head.ref';
        branches.push({ ...info, status: 'error', error: msg });
        issues.push(`${pr.ref} 远端分支未核实（${msg}）`);
        continue;
      }
      branches.push(info);
      if (info.exists) {
        residuals.push({
          pr: info.pr,
          repo: info.repo,
          branch: info.branch,
          merged_head: info.merged_head,
          tip_sha: info.tip_sha,
          matches_merged_head: info.matches_merged_head,
          protected: info.protected,
          deletable: info.deletable,
          reason: info.reason,
        });
        const tipShort = info.tip_sha ? info.tip_sha.slice(0, 10) : '未知';
        issues.push(`${info.pr} 远端分支 ${info.branch} 仍残留（末端 ${tipShort}，${info.matches_merged_head ? '等于合并 head' : info.reason}）`);
      }
    } catch (error) {
      const msg = String(error?.message ?? error);
      const branch = typeof pull?.head?.ref === 'string' ? pull.head.ref.trim() : null;
      branches.push({
        pr: pr.ref,
        repo: pr.repo,
        number: pr.number,
        branch,
        merged_head: pr.head ?? null,
        status: 'error',
        exists: null,
        tip_sha: null,
        matches_merged_head: null,
        protected: null,
        deletable: false,
        error: msg,
      });
      issues.push(`${pr.ref} 远端分支核对失败：${msg}`);
    }
  }

  return {
    ok: residuals.length === 0 && issues.length === 0,
    checked_count: branches.length,
    residual_count: residuals.length,
    residuals,
    branches,
    issues,
  };
}

// ── Summary Helper (<= 10 Chinese lines) ─────────────────────────────────────

export function capSummaryLines(lines, maxLines = 10) {
  const clean = lines.map((l) => String(l ?? '').replace(/\s+/g, ' ').trim()).filter(Boolean);
  if (clean.length <= maxLines) return clean;
  const kept = clean.slice(0, maxLines - 1);
  kept.push(`…另有 ${clean.length - (maxLines - 1)} 条告警/缺项，详见 JSON 字段`);
  return kept;
}

// ── Closeout Preflight Core ──────────────────────────────────────────────────

function countExistingHandoffs(comments, authors) {
  let maxRound = 0;
  for (const c of Array.isArray(comments) ? comments : []) {
    if (!authorAllowed(c.user, authors)) continue;
    const first = String(c.body ?? '').split('\n')[0].trim();
    const m = HANDOFF_HEAD_RE.exec(first);
    if (m) maxRound = Math.max(maxRound, Number(m[1]));
  }
  return maxRound;
}

function buildHandoffSkeleton({
  rootRef,
  round,
  scs,
  children,
  prSummaries,
  localGit,
  remoteBranches,
  fleetSync,
  now,
}) {
  const checkRows = children.map((child) => {
    const pr = prSummaries.find((p) => p.item.toLowerCase() === child.ref.toLowerCase()) ?? null;
    if (!pr) {
      return {
        ref: child.ref,
        state: child.closed ? 'closed' : 'open',
        pr: null,
      };
    }
    const route = mergeRoute(pr.repo);
    return {
      ref: child.ref,
      // render-acceptance-handoff.mjs treats state === 'closed' exclusively as "计划时已关闭" (no PR).
      // Rows with a PR must never use 'closed', even if the child issue is closed before archiving.
      state: child.archived ? 'archived' : (pr.merged ? 'merged' : 'open'),
      pr: pr.number,
      lane: route === 'partner' ? 'gated-handoff' : 'personal',
      accepted_head: pr.accepted_head ?? pr.head ?? null,
      current_head: pr.head ?? null,
      merged: pr.merged,
      head_moved: Boolean(pr.accepted_head && pr.head && pr.accepted_head !== pr.head),
      pushed_after_ready: false,
    };
  });

  const repoByName = new Map(localGit.repos.map((r) => [r.repo.toLowerCase(), r]));
  const remoteByPr = new Map((remoteBranches?.branches ?? []).map((b) => [b.pr.toLowerCase(), b]));
  const closeoutPrs = {};
  for (const pr of prSummaries) {
    if (!pr.merged) continue;
    const repoInfo = repoByName.get(pr.repo.toLowerCase());
    const remoteInfo = remoteByPr.get(pr.ref.toLowerCase()) ?? null;
    const remoteResidual = remoteInfo?.status === 'residual' || remoteInfo?.status === 'error';
    const worktreeClean = Boolean(
      repoInfo?.exists
      && repoInfo.linked_worktrees.length === 0
      && repoInfo.residual_branches.length === 0
      && !remoteResidual,
    );
    const childEntry = children.find((c) => c.ref.toLowerCase() === pr.item.toLowerCase());
    const archived = Boolean(childEntry?.archived);
    const isAiWorkspace = pr.repo.toLowerCase() === 'praisezhu/ai-workspace';

    const remoteSuffix = remoteInfo?.status === 'already_deleted'
      ? `；远端分支 ${remoteInfo.branch} 平台已删`
      : (remoteInfo?.status === 'residual'
        ? `；远端分支 ${remoteInfo.branch} 残留（末端 ${remoteInfo.tip_sha ? remoteInfo.tip_sha.slice(0, 10) : '未知'}）`
        : '');

    closeoutPrs[pr.ref] = {
      deploy: isAiWorkspace && fleetSync.ok
        ? {
            status: 'done',
            target: `${pr.repo} 五机同步（${fleetSync.online_devices.length} 台在线，status=${fleetSync.status}）`,
            source: fleetSync.report_path,
            checked_at: now,
          }
        : {
            status: 'pending',
            target: `<待确认 ${pr.repo} 部署/同步状态>`,
            source: isAiWorkspace ? fleetSync.report_path : 'deploy-entry',
            checked_at: now,
          },
      first_run: {
        status: 'pending',
        target: `<待填写 ${pr.ref} 首轮运行证据>`,
        source: isAiWorkspace ? fleetSync.report_path : 'first-run-check',
        checked_at: now,
      },
      schedules_deleted: {
        status: 'pending',
        target: '待核查 M3 MAX / M4 PRO 本 run 定时任务',
        source: 'schedule_list',
        checked_at: now,
      },
      worktree_cleaned: worktreeClean
        ? {
            status: 'done',
            target: `${pr.repo} 0 残留工作树、0 残留本地分支${remoteSuffix}`,
            source: 'closeout-preflight (git worktree list / git branch)',
            checked_at: now,
          }
        : {
            status: 'pending',
            target: repoInfo?.exists
              ? `<待清理：${pr.repo} 残留 ${repoInfo.linked_worktrees.length} 工作树、${repoInfo.residual_branches.length} 分支${remoteSuffix}>`
              : `<待核查：${pr.repo} 本地目录未找到${remoteSuffix}>`,
            source: 'closeout-preflight (git worktree list / git branch)',
            checked_at: now,
          },
      archived: archived
        ? {
            status: 'done',
            target: `${pr.item} 执行会话已归档`,
            source: 'closeout-preflight (github events)',
            checked_at: now,
          }
        : {
            status: 'pending',
            target: `<待归档：${pr.item} 执行会话>`,
            source: 'archive_sessions',
            checked_at: now,
          },
    };
  }

  const scRows = scs.map((s) => ({
    id: s.id,
    result: '通过',
    evidence: '<待 lead 填写验证证据>',
    hint: '',
  }));

  const postLaunch = [];
  if (fleetSync.present) {
    postLaunch.push(
      `五机同步：status=${fleetSync.status}，在线 ${fleetSync.online_devices.length} 台，离线 ${fleetSync.offline_devices.length} 台，自检 pass=${fleetSync.selfcheck.pass}/fail=${fleetSync.selfcheck.fail}`,
    );
  } else if (fleetSync.required) {
    postLaunch.push('<待补跑五机同步并写入 last_sync_report.json 结果>');
  }

  return {
    round,
    ledger: {
      root: { ref: rootRef },
      run_id: `preflight-${sha256(`${rootRef}:${now}`).slice(0, 8)}`,
    },
    check: { rows: checkRows },
    result: {
      conclusion: `<待 lead 填写总 issue ${rootRef} 验收结论>`,
      sc: scRows,
      focus: [],
      not_verified: [],
      post_launch: postLaunch,
      scope: [`涉及仓库：${[...new Set(prSummaries.map((p) => p.repo))].sort().join('、') || '无'}`],
      automation_cleanup: '<待核查 M3 MAX / M4 PRO 定时任务后填写删除清单或 0 条确认>',
      closeout: {
        residual_schedules: 0,
        prs: closeoutPrs,
      },
    },
  };
}

export function runCloseoutPreflight({
  gh,
  rootRef,
  now = nowIso(),
  syncReportPath = null,
  repoDirs = [],
  projectsRoot = join(homedir(), 'AI-Agent', 'Claude', 'projects'),
  discoverRepos = true,
  deployTargetsPath = DEFAULT_DEPLOY_TARGETS_PATH,
  expectedCommit = null,
  round = null,
  evidencePath = null,
  evidenceData = null,
  originalsPath = null,
  originalsData = null,
  readOriginal = null,
  env = process.env,
  homeDir = homedir(),
  exec = spawnSync,
} = {}) {
  if (!rootRef) throw new Error('缺少 --root <owner/repo#号>');
  const parsedRoot = parseIssueRef(rootRef);
  const roGh = createReadOnlyGh(gh);
  const authors = ghAuthors(roGh);

  // Reuse reconcile.mjs readFacts for consistent child/PR/event aggregation
  const facts = readFacts({ gh: roGh, rootRef: parsedRoot.ref, now });
  const rootIssue = readIssue(roGh, parsedRoot.repo, parsedRoot.number);
  const rootComments = readComments(roGh, `repos/${parsedRoot.repo}/issues/${parsedRoot.number}/comments`);
  const sections = splitSections(rootIssue?.body ?? '');
  const scs = rootScs(sectionText(sections, '整体验收') ?? sectionText(sections, '验收标准'));

  const charter = facts.charter;
  const direct = charter?.mode === 'direct';
  const leadSessionSafe = sanitizeSessionRef(charter?.lead_session ?? null);

  const reposSet = new Set([parsedRoot.repo]);
  const childrenSummary = [];
  const prSummaries = [];
  const prDetailsByRef = new Map();
  const prDetailErrorsByRef = new Map();
  const childSessions = [];
  const eventsByChild = new Map();

  for (const child of facts.children ?? []) {
    const parsedChild = parseIssueRef(child.ref);
    reposSet.add(parsedChild.repo);
    const events = Array.isArray(child.events) ? child.events : [];
    eventsByChild.set(child.ref.toLowerCase(), events);

    // Match batch.mjs unarchivedSessions semantics: track every unique dispatched session
    // and match against archived events by session identity (not only latestDispatch / timestamp).
    const dispatchedEntries = [];
    const seenSessions = new Set();
    const archivedKeys = new Set();
    const withdrawnKeys = new Set();
    for (const ev of events) {
      const rawSess = ev.raw_session ?? ev.session ?? null;
      const resSess = ev.session ?? rawSess;
      if (ev.type === 'dispatch' && resSess) {
        if (!seenSessions.has(resSess) && !dispatchedEntries.some((d) => sameChildSessionValue(d.session, resSess))) {
          seenSessions.add(resSess);
          dispatchedEntries.push({ rawSession: rawSess, session: resSess });
        }
      } else if (ev.type === 'archived' && (rawSess || resSess)) {
        if (rawSess) archivedKeys.add(rawSess);
        if (resSess) archivedKeys.add(resSess);
      } else if (ev.type === 'withdraw' && (rawSess || resSess)) {
        if (rawSess) withdrawnKeys.add(rawSess);
        if (resSess) withdrawnKeys.add(resSess);
      }
    }
    const archivedList = [...archivedKeys];
    const withdrawnList = [...withdrawnKeys];
    const isSessionArchived = (entry) => archivedKeys.has(entry.rawSession)
      || archivedKeys.has(entry.session)
      || archivedList.some((k) => sameChildSessionValue(k, entry.session));
    const isSessionWithdrawn = (entry) => withdrawnKeys.has(entry.rawSession)
      || withdrawnKeys.has(entry.session)
      || withdrawnList.some((k) => sameChildSessionValue(k, entry.session));

    for (const entry of dispatchedEntries) {
      const entryArchived = isSessionArchived(entry);
      const entryActive = !entryArchived && !isSessionWithdrawn(entry);
      const safeSess = sanitizeSessionRef(entry.rawSession ?? entry.session);
      if (safeSess) {
        childSessions.push({
          item: child.ref,
          session: safeSess,
          archived: entryArchived,
          active: entryActive,
        });
      }
    }
    const latestDispatched = dispatchedEntries.at(-1) ?? null;
    const archived = dispatchedEntries.length > 0
      ? dispatchedEntries.every((entry) => isSessionArchived(entry))
      : archivedList.length > 0;
    const safeSession = latestDispatched ? sanitizeSessionRef(latestDispatched.rawSession ?? latestDispatched.session) : null;

    const pr = child.pr && !child.pr.closed_unmerged ? child.pr : null;
    const passKind = direct ? 'prereview' : 'verdict_pass';
    const latestPass = pr
      ? events.filter((e) => e.type === passKind && e.pr === pr.number).at(-1) ?? null
      : null;

    if (pr) {
      const prRef = `${parsedChild.repo}#${pr.number}`;
      let mergeCommitSha = null;
      if (pr.merged) {
        try {
          const prDetail = roGh(['api', `repos/${parsedChild.repo}/pulls/${pr.number}`]);
          mergeCommitSha = prDetail?.merge_commit_sha ?? null;
          if (prDetail && typeof prDetail === 'object') prDetailsByRef.set(prRef.toLowerCase(), prDetail);
          else prDetailErrorsByRef.set(prRef.toLowerCase(), 'PR 详情响应不是对象');
        } catch (err) {
          prDetailErrorsByRef.set(prRef.toLowerCase(), String(err?.message ?? err));
        }
      }
      prSummaries.push({
        item: child.ref,
        repo: parsedChild.repo,
        number: pr.number,
        ref: prRef,
        state: pr.merged ? 'merged' : (pr.draft ? 'draft' : 'open'),
        draft: pr.draft === true,
        merged: pr.merged === true,
        merged_at: pr.merged_at ?? null,
        head: pr.head ?? null,
        base_sha: prDetailsByRef.get(prRef.toLowerCase())?.base?.sha ?? null,
        merge_commit_sha: mergeCommitSha,
        accepted_head: latestPass?.head ?? null,
        head_moved: Boolean(latestPass?.head && pr.head && latestPass.head !== pr.head),
        url: `https://github.com/${parsedChild.repo}/pull/${pr.number}`,
      });
    }

    childrenSummary.push({
      ref: child.ref,
      repo: parsedChild.repo,
      closed: child.closed === true,
      state_reason: child.state_reason ?? null,
      pr: pr ? `${parsedChild.repo}#${pr.number}` : null,
      merged: pr?.merged === true,
      archived,
      session: safeSession,
    });
  }

  // Audit merged PR pass records via shared closeout helper (read-only)
  const mergedEntries = prSummaries
    .filter((p) => p.merged)
    .map((p) => ({ item: p.item, ref: p.ref, head: p.head }));
  const auditProblems = auditMergedPrEntries({
    merged: mergedEntries,
    direct,
    eventsFor: (itemRef) => eventsByChild.get(itemRef.toLowerCase()) ?? [],
    gh: roGh,
  });
  const auditByPr = new Map();
  for (const ap of auditProblems) {
    const list = auditByPr.get(ap.pr.toLowerCase()) ?? [];
    list.push(`${ap.problem}（${ap.evidence}）`);
    auditByPr.set(ap.pr.toLowerCase(), list);
  }
  for (const pr of prSummaries) {
    const probs = auditByPr.get(pr.ref.toLowerCase()) ?? [];
    pr.pass_record_ok = pr.merged ? probs.length === 0 : null;
    if (probs.length) pr.pass_record_issues = probs;
  }

  const repos = [...reposSet].sort((a, b) => a.localeCompare(b));
  const cliRepoMap = parseRepoDirSpecs(repoDirs, repos.length === 1 ? repos[0] : null);
  const repoDirMap = resolveRepoDirs(repos, {
    cliRepoDirs: cliRepoMap,
    projectsRoot,
    discover: discoverRepos,
    deployTargetsPath,
    homeDir,
    exec,
  });

  const localGit = inspectLocalRepos(repos, {
    repoDirMap,
    mergedPrs: prSummaries.filter((p) => p.merged),
    exec,
    homeDir,
  });

  const remoteBranches = inspectRemoteBranches({
    gh: roGh,
    mergedPrs: prSummaries.filter((p) => p.merged),
    prDetailsByRef,
    prDetailErrorsByRef,
  });

  const fleetSync = inspectFleetSync({
    syncReportPath,
    repos,
    expectedCommit,
    mergedPrs: prSummaries.filter((p) => p.merged),
    repoDirMap,
    env,
    homeDir,
    exec,
  });

  const openChildren = childrenSummary.filter((c) => !c.closed);
  const unmergedPrs = prSummaries.filter((p) => !p.merged);
  const closedWithoutMergedPr = childrenSummary.filter((c) => c.closed && !c.merged && c.state_reason !== 'not_planned');
  const unarchivedSessions = childSessions.filter((s) => !s.archived);
  const allDone = childrenSummary.length > 0
    && openChildren.length === 0
    && unmergedPrs.length === 0
    && closedWithoutMergedPr.length === 0;

  const blockers = [];
  const warnings = [];

  if (openChildren.length > 0) {
    blockers.push(`仍有 ${openChildren.length} 个未关闭子 issue：${openChildren.map((c) => c.ref).join('、')}`);
  }
  if (unmergedPrs.length > 0) {
    blockers.push(`仍有 ${unmergedPrs.length} 个未合并 PR：${unmergedPrs.map((p) => p.ref).join('、')}`);
  }
  if (closedWithoutMergedPr.length > 0) {
    blockers.push(`存在 ${closedWithoutMergedPr.length} 个已关闭但无已合并 PR 的子 issue：${closedWithoutMergedPr.map((c) => c.ref).join('、')}`);
  }
  if (childrenSummary.length === 0) {
    blockers.push(`${parsedRoot.ref} 未发现任何子 issue 或关联任务`);
  }
  for (const ap of auditProblems) {
    blockers.push(`子 PR 审测核查不通过（${ap.pr}）：${ap.problem}`);
  }
  if (!localGit.ok) {
    blockers.push(...localGit.issues);
  }
  if (!remoteBranches.ok) {
    blockers.push(...remoteBranches.issues);
  }
  if (!fleetSync.ok) {
    blockers.push(...fleetSync.issues);
  }
  if (unarchivedSessions.length > 0) {
    warnings.push(`仍有 ${unarchivedSessions.length} 个执行会话未记归档事件：${unarchivedSessions.map((s) => s.item).join('、')}`);
  }

  // Delivery & actual run-scope provenance check (strictly read-only)
  const mergedPassEvidence = mergedPrPassEvidence({
    merged: mergedEntries,
    gh: roGh,
    eventsFor: (itemRef) => eventsByChild.get(itemRef.toLowerCase()) ?? [],
  });
  const passActorByPr = new Map(mergedPassEvidence.map((e) => [e.pr.toLowerCase(), e.evidence_actor ?? null]));

  let resolvedOriginals = originalsData;
  if (resolvedOriginals === null && originalsPath) {
    resolvedOriginals = JSON.parse(readFileSync(originalsPath, 'utf8'));
  }
  let resolvedEvidence = evidenceData;
  if (resolvedEvidence === null && evidencePath) {
    resolvedEvidence = JSON.parse(readFileSync(evidencePath, 'utf8'));
  }

  let scopeCheck = { checked: false, ok: true, by_actor: null, sc_results: [], problems: [] };
  if (resolvedEvidence !== null && resolvedEvidence !== undefined) {
    const candidate = resolvedEvidence?.result && typeof resolvedEvidence.result === 'object'
      ? resolvedEvidence.result
      : resolvedEvidence;
    const rawScRows = candidate && typeof candidate === 'object' && !Array.isArray(candidate) && Array.isArray(candidate.sc)
      ? candidate.sc
      : null;
    const { evaluateVerificationBundle } = loadVerification();
    const bundle = evaluateVerificationBundle({
      rootRef: parsedRoot.ref,
      mergedPrs: mergedEntries,
      scItems: scs,
      rows: rawScRows,
      claimant: direct ? 'executor' : 'lead',
      evidenceRecords: Array.isArray(candidate?.evidence_records) ? candidate.evidence_records : [],
      originals: resolvedOriginals,
      readOriginal,
      requireOriginal: true,
      requireAllScRows: true,
    });
    scopeCheck = {
      checked: true,
      ok: bundle.ok,
      by_actor: bundle.by_actor,
      sc_results: bundle.sc_results,
      problems: bundle.problems.map((p) => p.message),
    };
    if (!bundle.ok) {
      for (const msg of scopeCheck.problems) {
        blockers.push(`交付与实跑范围核查不通过：${msg}`);
      }
    }
  }

  const deliveryVerification = {
    delivered_prs: prSummaries
      .filter((p) => p.merged)
      .map((p) => ({
        pr: p.ref,
        item: p.item,
        head: p.head,
        accepted_head: p.accepted_head,
        head_moved: p.head_moved,
        pass_record_ok: p.pass_record_ok,
        evidence_actor: passActorByPr.get(p.ref.toLowerCase()) ?? null,
      })),
    scope_check: scopeCheck,
  };

  const nextRound = Number.isInteger(round) && round > 0
    ? round
    : countExistingHandoffs(rootComments, authors) + 1;

  const handoffSkeleton = buildHandoffSkeleton({
    rootRef: parsedRoot.ref,
    round: nextRound,
    scs,
    children: childrenSummary,
    prSummaries,
    localGit,
    remoteBranches,
    fleetSync,
    now,
  });

  const readyForCloseout = allDone && blockers.length === 0;

  const rawSummaryLines = [
    `[收工预检] ${parsedRoot.ref}：${readyForCloseout ? '就绪（0 阻塞）' : `未就绪（阻塞 ${blockers.length} 项，告警 ${warnings.length} 项）`}`,
    `子项与 PR：子 issue ${childrenSummary.length - openChildren.length}/${childrenSummary.length} 已关，PR ${mergedEntries.length}/${prSummaries.length} 已合${repos.length > 1 ? `（跨 ${repos.length} 仓）` : ''}`,
    `会话汇总：lead=${leadSessionSafe || '无'}，子会话 ${childSessions.length} 个（未归档 ${unarchivedSessions.length} 个）`,
    `本地残留：工作树 ${localGit.residual_worktree_count} 个（脏 ${localGit.dirty_worktree_count}）${localGit.dirty_main_count ? `、主检出脏 ${localGit.dirty_main_count}` : ''}，分支 ${localGit.residual_branch_count} 个，缺目录 ${localGit.missing_repos.length} 个${remoteBranches.residual_count > 0 ? `；远端分支残留 ${remoteBranches.residual_count} 个` : ''}`,
    `五机同步：${fleetSync.present ? `status=${fleetSync.status}，在线 ${fleetSync.online_devices.length} 台，自检 fail=${fleetSync.selfcheck.fail}` : `缺失（${fleetSync.required ? '必需' : '非 ai-workspace 仓'}）`}`,
    `交接骨架：第 ${nextRound} 次，覆盖 ${scs.length} 条 SC 与 ${Object.keys(handoffSkeleton.result.closeout.prs).length} 个已合 PR`,
    ...blockers.slice(0, 3).map((b) => `阻塞：${b}`),
    ...(blockers.length === 0 ? warnings.slice(0, 2).map((w) => `告警：${w}`) : []),
  ];
  const summaryLines = capSummaryLines(rawSummaryLines, 10);

  const payload = {
    schema: CLOSEOUT_PREFLIGHT_SCHEMA,
    ok: true,
    ready_for_closeout: readyForCloseout,
    read_only: true,
    checked_at: now,
    root: parsedRoot.ref,
    blockers,
    warnings,
    run_summary: {
      root: parsedRoot.ref,
      state: rootIssue?.state ?? (facts.root_closed ? 'closed' : 'open'),
      mode: direct ? 'direct' : 'lead',
      repos,
      cross_repo: repos.length > 1,
      all_done: allDone,
      total_children: childrenSummary.length,
      closed_children: childrenSummary.length - openChildren.length,
      merged_prs: mergedEntries.length,
      total_prs: prSummaries.length,
      sessions: {
        lead: leadSessionSafe,
        children: childSessions,
        unarchived_count: unarchivedSessions.length,
      },
      children: childrenSummary,
      prs: prSummaries,
      audit_problems: auditProblems,
    },
    local_git: localGit,
    remote_branches: remoteBranches,
    fleet_sync: fleetSync,
    delivery_verification: deliveryVerification,
    handoff_skeleton: handoffSkeleton,
    summary_lines: summaryLines,
    summary: summaryLines.join('\n'),
  };

  return sanitizeOutput(payload, undefined, {
    preserveHex64Paths: new Set([
      'delivery_verification.scope_check.sc_results.records.version',
      'delivery_verification.scope_check.sc_results.stale_records.version',
      'delivery_verification.scope_check.sc_results.by_actor.executor.cited_records.version',
      'delivery_verification.scope_check.sc_results.by_actor.lead.cited_records.version',
      'delivery_verification.scope_check.sc_results.by_actor.build.cited_records.version',
      'delivery_verification.scope_check.sc_results.by_actor.user.cited_records.version',
      'delivery_verification.scope_check.by_actor.executor.cited_records.version',
      'delivery_verification.scope_check.by_actor.lead.cited_records.version',
      'delivery_verification.scope_check.by_actor.build.cited_records.version',
      'delivery_verification.scope_check.by_actor.user.cited_records.version',
    ]),
  });
}

// ── CLI ──────────────────────────────────────────────────────────────────────

export function parseCloseoutCliArgs(argv) {
  const opts = {
    root: null,
    syncReport: null,
    repoDirs: [],
    projectsRoot: join(homedir(), 'AI-Agent', 'Claude', 'projects'),
    discoverRepos: true,
    expectedCommit: null,
    round: null,
    evidencePath: null,
    originalsPath: null,
    ghFixture: null,
    owner: null,
    now: null,
    format: 'json',
  };
  const positionals = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`参数 ${a} 缺少取值`);
      i += 1;
      return argv[i];
    };
    if (a === '--root') opts.root = next();
    else if (a === '--sync-report') opts.syncReport = next();
    else if (a === '--repo-dir') opts.repoDirs.push(next());
    else if (a === '--projects-root') opts.projectsRoot = expandHome(next());
    else if (a === '--no-repo-discovery') opts.discoverRepos = false;
    else if (a === '--expected-commit') opts.expectedCommit = next();
    else if (a === '--round') {
      const n = Number(next());
      if (!Number.isInteger(n) || n < 1) throw new Error('--round 必须是正整数');
      opts.round = n;
    } else if (a === '--evidence') opts.evidencePath = next();
    else if (a === '--originals') opts.originalsPath = next();
    else if (a === '--gh-fixture') opts.ghFixture = next();
    else if (a === '--owner') opts.owner = next();
    else if (a === '--now') opts.now = next();
    else if (a === '--format') {
      const fmt = next();
      if (!['json', 'summary'].includes(fmt)) throw new Error('--format 只能是 json 或 summary');
      opts.format = fmt;
    } else if (a.startsWith('--')) {
      throw new Error(`不认识的参数：${a}`);
    } else {
      positionals.push(a);
    }
  }
  if (!opts.root && positionals.length === 1) opts.root = positionals[0];
  if (!opts.root) {
    throw new Error('用法：closeout-preflight.mjs --root <owner/repo#号> [--sync-report <path>] [--repo-dir <repo=path>]... [--format json|summary]');
  }
  return opts;
}

export function main(argv = process.argv.slice(2)) {
  try {
    const opts = parseCloseoutCliArgs(argv);
    const gh = ghRunner(opts.ghFixture, {
      ...(opts.owner ? { owner: opts.owner } : {}),
    });
    const res = runCloseoutPreflight({
      gh,
      rootRef: opts.root,
      now: opts.now || nowIso(),
      syncReportPath: opts.syncReport,
      repoDirs: opts.repoDirs,
      projectsRoot: opts.projectsRoot,
      discoverRepos: opts.discoverRepos,
      expectedCommit: opts.expectedCommit,
      round: opts.round,
      evidencePath: opts.evidencePath,
      originalsPath: opts.originalsPath,
    });
    if (opts.format === 'summary') {
      process.stdout.write(`${res.summary}\n`);
    } else {
      process.stdout.write(`${JSON.stringify(res)}\n`);
    }
    return res.ready_for_closeout ? 0 : 1;
  } catch (err) {
    const errPayload = sanitizeOutput({
      schema: CLOSEOUT_PREFLIGHT_SCHEMA,
      ok: false,
      ready_for_closeout: false,
      read_only: true,
      error: err?.message ?? String(err),
    });
    process.stdout.write(`${JSON.stringify(errPayload)}\n`);
    process.stderr.write(`[ERROR] ${errPayload.error}\n`);
    return 2;
  }
}

if (isMain(import.meta.url)) process.exitCode = main();
