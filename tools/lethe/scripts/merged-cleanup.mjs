#!/usr/bin/env node
// Daily preview/check/run still settle worktrees once a day: the hourly
// schedule only runs that pass on the first fire at or after 06:00 (worktreeDue).
// recent / recent-check is the post-merge fast path and is not gated by that
// window. It asks gh for this account's PRs merged in the last N hours
// (default 6, override with --hours), keeps only local branches of those head
// names, then reuses observe / revalidate / executeRow. Schedule recent
// independently (for example after a merge); it shares the daily cleanup lock
// and state file and does not relax any delete gates.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, openSync, closeSync, readSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { GIT_ENV, parsePorcelainV2Status } from './repo-worktrees.mjs';
import { parsePorcelainWorktrees } from './repo-worktrees-core.mjs';
import { listRecentMergedHeadBranches, lookupBranchPr, lookupCommitPr, lookupNumberPrs, remoteIdentity, toNumberTokens } from './cleanup-provider.mjs';
import { inspectSessions, withResourceLock, resolveHistoricalWorktreePaths, resolveRecordedOwnership, lookupSessionBranchOwnership, listTerminalSessionWorktreePaths, physicalPath } from './session-evidence.mjs';
import { inspectRuntimeReferences } from './runtime-references.mjs';
import { captureRecovery, verifyRecovery, assertRecoverySourceUnchanged, readShallowBoundary, restoreBundleObjects, REGENERABLE_DIRS } from './cleanup-recovery.mjs';
import { selectProfileMainDatabases } from './lib/cindy-profile.mjs';
import { toSweeperPath } from './lib/sweeper-path.mjs';
import { companyGitHost } from './lib/local-values.mjs';
import { evaluateLsofResult } from './lib/lsof-parse.mjs';
import { applySubagentMaintenance, planSubagentMaintenance, problemSignature, renderSubagentMaintenance, subagentNeedsRun } from './cindy-subagent-runs.mjs';

export const RELEASE = 'merged-pr-v2-20260930';
const CONFIG = join(import.meta.dirname, '..', 'config', 'merged-cleanup.config.json');
const EXCLUDED = new Set(['.git', 'node_modules', '.worktrees', '.claude', '.codex', '.cindy-worktrees', '.xdt-worktrees', '.venv', '.cache', 'cache', 'state', '_backup', '_tmp', 'archive', 'archived', '.build', 'dist']);
const hash = x => createHash('sha256').update(typeof x === 'string' || Buffer.isBuffer(x) ? x : JSON.stringify(x)).digest('hex');
const inside = (root, path) => { const r = relative(root, path); return r === '' || (r !== '..' && !r.startsWith(`..${sep}`) && !isAbsolute(r)); };
const git = (cwd, args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-C', cwd, ...args], { env: { ...GIT_ENV, GIT_TERMINAL_PROMPT: '0' }, encoding: 'utf8', timeout: 30_000, maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd();
const tryGit = (cwd, args) => { try { return git(cwd, args); } catch { return null; } };
const physical = p => { try { return realpathSync(p); } catch { return resolve(p); } };
const pathLeaf = p => String(p).replace(/[\\/]+$/, '').split(/[\\/]/).at(-1) || String(p);
const label = r => `${r.repoName}${r.pr ? ` PR #${r.pr.number}` : ''}${r.branch ? ` (${r.branch})` : ''}`;
const verifiedOwnerScopes = new WeakMap();
const sourceRevision = () => hash(['merged-cleanup.mjs', 'cleanup-provider.mjs', 'session-evidence.mjs', 'runtime-references.mjs', 'cleanup-recovery.mjs', 'repo-worktrees.mjs', 'repo-worktrees-core.mjs'].map(file => hash(readFileSync(join(import.meta.dirname, file)))).join('\n'));

export function loadCleanupConfig(path = CONFIG) {
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  if (raw.version !== 2 || !Array.isArray(raw.scanRoots) || !raw.scanRoots.length) throw new Error('自动收尾配置版本或扫描范围无效');
  const base = raw.homeDir || homedir();
  const abs = p => isAbsolute(p) ? p : resolve(base, p);
  const config = { ...raw, scanRoots: raw.scanRoots.map(abs), statePath: abs(raw.statePath), recoveryRoot: abs(raw.recoveryRoot), retentionRoots: (raw.retentionRoots || []).map(abs), protectedBranches: raw.protectedBranches || ['main', 'master'] };
  for (const key of ['scanDepth', 'maxRecoveryBytes', 'maxActions', 'maxRunMs']) if (!Number.isSafeInteger(config[key]) || config[key] < 1) throw new Error(`自动收尾配置 ${key} 无效`);
  if (config.scanDepth > 12 || config.maxActions > 200 || config.maxRunMs > 3600000) throw new Error('自动收尾配置超过安全预算');
  if (!raw.testMode && (inside(resolve(base, 'AI-Agent'), config.recoveryRoot) || inside(resolve(base, 'AI-Agent'), config.statePath))) throw new Error('私密恢复材料和运行状态不能放进同步工作区');
  if (raw.recoveryRetentionDays !== undefined && (!Number.isSafeInteger(raw.recoveryRetentionDays) || raw.recoveryRetentionDays < 7 || raw.recoveryRetentionDays > 365)) throw new Error('自动收尾配置 recoveryRetentionDays 应为 7–365 天');
  if (raw.scratchIdleHours !== undefined && (!Number.isSafeInteger(raw.scratchIdleHours) || raw.scratchIdleHours < 1 || raw.scratchIdleHours > 720)) throw new Error('自动收尾配置 scratchIdleHours 应为 1–720 小时');
  // 到期清理只许动恢复材料目录的兄弟目录（同在 worktree-recycle 下），别处一律拒绝。
  if (config.retentionRoots.some(root => dirname(root) !== dirname(config.recoveryRoot) || root === dirname(config.statePath))) throw new Error('自动收尾配置 retentionRoots 只能是恢复材料目录的同级目录，且不能是运行状态目录');
  return config;
}

function stateRead(config) {
  if (!existsSync(config.statePath)) return { version: 2, resources: {}, lastSignature: null };
  const state = JSON.parse(readFileSync(config.statePath, 'utf8'));
  if (state.version !== 2 || !state.resources || typeof state.resources !== 'object') throw new Error('自动收尾状态损坏，已停止删除');
  return state;
}

function atomicJson(path, value) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  renameSync(temp, path);
}

export function discoverRepositories(config) {
  const repos = new Map(), errors = [];
  const walk = (path, depth) => {
    if (!existsSync(path)) return;
    let entries;
    try { entries = readdirSync(path, { withFileTypes: true }); } catch { errors.push({ path, reason: '仓库目录不可读' }); return; }
    if (entries.some(e => e.name === '.git')) {
      const top = tryGit(path, ['rev-parse', '--show-toplevel']);
      const common = tryGit(path, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
      if (top && common && physical(top) === physical(path)) repos.set(physical(common), physical(path));
      else errors.push({ path, reason: '仓库身份无法核实' });
    }
    if (depth >= config.scanDepth) return;
    for (const entry of entries) if (entry.isDirectory() && !EXCLUDED.has(entry.name) && !entry.name.startsWith('.sync-conflict')) walk(join(path, entry.name), depth + 1);
  };
  for (const root of config.scanRoots) {
    if (!existsSync(root)) errors.push({ path: root, reason: '配置的扫描根不存在' });
    else walk(root, 0);
  }
  for (const path of config.repositoryPaths || []) walk(resolve(path), config.scanDepth);
  return { repos: [...repos.entries()].map(([common, root]) => ({ common, root })), errors };
}

function oldResourcePaths(common, branch) {
  const ledgerPath = join(import.meta.dirname, '..', 'state', 'ledger.json');
  if (!existsSync(ledgerPath)) return [];
  try {
    const entries = Object.values(JSON.parse(readFileSync(ledgerPath, 'utf8')).entries || {});
    return [...new Set(entries.filter(e => e.evidence?.branch === branch && physical(e.evidence.commonDir) === common).map(e => e.evidence.literalPath))];
  } catch { throw new Error('旧清理账本无法读取，不能回填任务关联'); }
}

function relatedHead(root, head, prHead) {
  return head === prHead || tryGit(root, ['merge-base', '--is-ancestor', head, prHead]) !== null || tryGit(root, ['merge-base', '--is-ancestor', prHead, head]) !== null;
}

// PR links

const KEEP_NAME = /(?:^|[/_.-])keep(?:[/_.-]|$)/i;
const AUTOMATION_SEGMENTS = new Set(['_ops', 'state']);
const shortName = path => path ? path.split(sep).slice(-2).join('/') : '';

// 直接读跟踪配置：PR 合并后远端分支常被删掉，那时 @{upstream} 已解析不出来，配置还在。
function upstreamName(root, branch) {
  if (tryGit(root, ['config', '--get', `branch.${branch}.remote`]) !== 'origin') return null;
  return tryGit(root, ['config', '--get', `branch.${branch}.merge`])?.match(/^refs\/heads\/(.+)$/)?.[1] ?? null;
}

// 国际版电脑上旧目录 Cindy 停写但留着换版前的会话记录，新目录 CindyGlobal 记着之后的，两边都要查。
function sessionPrDatabases(config) {
  if (config.sessionPrDatabase != null) return [config.sessionPrDatabase].flat();
  if (config.sessionEvidence?.appDataDir) return selectProfileMainDatabases(config.sessionEvidence.appDataDir).map(d => d.db);
  return config.testMode ? [] : selectProfileMainDatabases().map(d => d.db);
}

export function allCommitsOnDefault(root, defaultBranch, head) {
  if (!defaultBranch || !head) return false;
  return tryGit(root, ['merge-base', '--is-ancestor', head, `refs/remotes/origin/${defaultBranch}`]) !== null;
}

export function isWorktreeCleanForDirectDelete(wtPath) {
  if (!existsSync(wtPath)) return true;
  const status = tryGit(wtPath, ['status', '--porcelain=v2', '-z', '--untracked-files=all', '--ignored=matching']);
  if (status === null) return false;
  if (!status) return true;
  const entries = status.split('\0');
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry) continue;
    if (entry.startsWith('! ')) {
      const rel = entry.slice(2).replace(/\/+$/, '');
      const base = rel.split('/').at(-1);
      if (!base || !REGENERABLE_DIRS.has(base)) return false;
      continue;
    }
    return false;
  }
  return true;
}

// 查会话归属：
// 1. 若关联会话记下了本仓 PR：所有会话都已归档且 PR 都已合并或关闭时，走原有 PR 清理；
// 2. 若关联会话均已归档或删除、且分支没有任何 PR（含按 commit 复核）：返回 archivedSession，由调用方按内容是否已在默认分支决定直接删还是先存恢复包；
// 3. 任一会话库不可读、会话状态缺失或已知 ownerSessionIds 对不上时 fail-closed 返回 ok: false。
function linkFromSessions({ root, defaultBranch }, remote, branch, head, worktreePaths, config, { ownerSessionIds = [], terminalEvidence = [] } = {}) {
  const databases = sessionPrDatabases(config);
  const identity = remote && remoteIdentity(remote);
  const slug = identity?.slug ?? null;
  const ownership = lookupSessionBranchOwnership({
    repoRoot: root,
    branch,
    worktreePaths,
    slug,
    databases,
    ownerSessionIds,
    terminalEvidence,
  });
  if (!ownership.ok) return { ok: false, reason: ownership.reason, ...(ownership.evidenceReason && { evidenceReason: ownership.evidenceReason }) };
  if (!ownership.matched) return { ok: true, link: null };
  if (ownership.live) return { ok: true, open: true, reason: '用过这个工作树的会话还没归档' };
  if (ownership.prs.length) {
    const prs = [];
    for (const number of ownership.prs) {
      const looked = lookupNumberPrs(root, remote, number);
      if (!looked.ok) return { ok: false, reason: looked.reason };
      prs.push(...looked.prs);
    }
    const open = prs.filter(p => p.state === 'OPEN');
    if (open.length) return { ok: true, open: true, reason: `PR 尚未合并（#${open.map(p => p.number).join('、#')}）` };
    const pick = prs.find(p => p.state === 'MERGED') || prs[0];
    if (pick) return { ok: true, link: { number: pick.number, head: null, state: pick.state, via: 'session' } };
  }
  // 本地还有默认分支之外的提交时，再按 commit 查一次 GitHub，防止同提交用别的远端分支名开了 PR。
  if (identity?.provider === 'github' && head && !allCommitsOnDefault(root, defaultBranch, head)) {
    const commitPr = lookupCommitPr(root, remote, head);
    if (!commitPr.ok) return { ok: false, reason: commitPr.reason };
    const open = (commitPr.prs || []).filter(p => p.state === 'OPEN' && (p.headRef === branch || p.headSha === head));
    if (open.length) return { ok: true, open: true, reason: `PR 尚未合并（#${open.map(p => p.number).join('、#')}）` };
    const ended = (commitPr.prs || []).find(p => (p.state === 'MERGED' || p.state === 'CLOSED') && p.headSha === head);
    if (ended) return { ok: true, link: { number: ended.number, head: ended.headSha, state: ended.state, via: 'commit' } };
  }
  return { ok: true, link: null, archivedSession: { sessionIds: ownership.sessionIds } };
}

function linkFromNumbers(root, remote, name) {
  const tokens = toNumberTokens(name);
  if (!tokens.length) return { ok: true, link: null };
  if (tokens.length > 2) return { ok: true, link: null, reason: '名字里有多个编号，无法确定对应的 PR' };
  const prs = [];
  for (const number of tokens) {
    const found = lookupNumberPrs(root, remote, number);
    if (!found.ok) return { ok: false, reason: found.reason };
    prs.push(...found.prs);
  }
  if (!prs.length) return { ok: true, link: null };
  const open = prs.filter(p => p.state === 'OPEN');
  if (open.length) return { ok: true, open: true, reason: `PR 尚未合并（#${open.map(p => p.number).join('、#')}）` };
  const pick = prs.find(p => p.state === 'MERGED') || prs[0];
  return { ok: true, link: { number: pick.number, head: null, state: pick.state, via: 'number' } };
}

// 依次按本地分支名、跟踪的远端分支名、名字里的编号、会话记录找 PR；找不到 PR 但能证明所属会话已归档/删除时返回 archivedSession。
// 只要有一个开着的 PR 就等待。临时检出（detached）先按提交找，再按目录名里的编号找。
export function resolveLink({ root, defaultBranch }, remote, branch, head, worktreePath, config = {}, ownershipOpts = {}) {
  if (branch) {
    // 本地名和远端名都要查完：任一名字下有开着的 PR 就等待，然后才按「已合并优先、其次已关闭」取关联。
    const names = [...new Set([branch, upstreamName(root, branch)])].filter(n => n && n !== defaultBranch);
    let mergedLink = null, closedLink = null;
    for (const name of names) {
      const lookup = lookupBranchPr(root, remote, name);
      if (!lookup.ok) return { ok: false, reason: lookup.reason };
      if (lookup.open) return { ok: true, open: true, reason: 'PR 尚未合并' };
      const via = name === branch ? 'branch' : 'upstream';
      const merged = lookup.merged.sort((a, b) => Date.parse(b.mergedAt) - Date.parse(a.mergedAt));
      const pick = merged.find(p => relatedHead(root, head, p.head)) || merged[0];
      if (pick) mergedLink ??= { ...pick, state: 'MERGED', via };
      const closed = lookup.closed?.[0];
      if (closed) closedLink ??= { number: closed.number, head: closed.head, state: 'CLOSED', via };
    }
    if (mergedLink || closedLink) return { ok: true, link: mergedLink || closedLink };
    const byNumber = linkFromNumbers(root, remote, branch);
    if (!byNumber.ok || byNumber.open || byNumber.link) return byNumber;
    const wtPaths = Array.isArray(worktreePath) ? worktreePath.filter(Boolean) : worktreePath ? [worktreePath] : [];
    return linkFromSessions({ root, defaultBranch }, remote, branch, head, wtPaths, config, ownershipOpts);
  }
  const lookup = lookupCommitPr(root, remote, head);
  // 远端没有这个提交（本地独有，例如 trial-merge 工作树）时不算失败，继续按目录名里的编号找。
  if (!lookup.ok && !/No commit found for SHA/i.test(String(lookup.reason))) return { ok: false, reason: lookup.reason };
  if (lookup.ok && lookup.open) return { ok: true, open: true, reason: 'PR 尚未合并' };
  const pick = lookup.ok ? lookup.merged.find(p => p.head === head) : null;
  if (pick) return { ok: true, link: { ...pick, state: 'MERGED', via: 'commit' } };
  const singlePath = Array.isArray(worktreePath) ? worktreePath[0] : worktreePath;
  return linkFromNumbers(root, remote, shortName(singlePath));
}

// scratch worktrees

// 最近一次改动：目录本身、它的 HEAD/index/日志，以及每个未提交文件。不触发 index 刷新，免得自己把时间戳刷新。
function lastTouched(path) {
  let newest = 0;
  const bump = p => { try { newest = Math.max(newest, lstatSync(p).mtimeMs); } catch { /* 已删除的条目不计 */ } };
  bump(path);
  const gitDir = tryGit(path, ['rev-parse', '--absolute-git-dir']);
  if (!gitDir) return null;
  for (const file of ['HEAD', 'index', join('logs', 'HEAD')]) bump(join(gitDir, file));
  const status = tryGit(path, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (status === null) return null;
  for (const entry of status.split('\0').filter(Boolean).slice(0, 5000)) bump(join(path, entry.slice(3)));
  return newest;
}

// 用户 2026-11-09 定：没有 PR 的临时工作树（性能对比、试合并、手测）不存备份直接删。
// 只删提交已全在默认分支上、空闲够久、没人在用、也不属于自动化运行目录的那些。
function scratchVerdict(repo, wt, head, config) {
  if (!existsSync(wt.path)) return { ok: true };
  if (wt.locked) return { ok: false, outcome: 'protected', reason: '工作树有保留锁' };
  if (existsSync(join(wt.path, '.worktree-keep'))) return { ok: false, outcome: 'protected', reason: '用户明确保留' };
  if (physical(wt.path) !== resolve(wt.path)) return { ok: false, outcome: 'blocked', reason: '工作树路径存在别名，需核实身份' };
  if (!inside(repo.root, physical(wt.path))) return { ok: false, outcome: 'waiting', reason: '临时工作树不在仓库目录内，保留' };
  if (relative(repo.root, physical(wt.path)).split(sep).some(s => AUTOMATION_SEGMENTS.has(s))) return { ok: false, outcome: 'protected', reason: '自动化运行目录里的工作树，保留' };
  if ((repo.worktrees || []).some(o => o.locked && o.path !== wt.path && inside(o.path, wt.path))) return { ok: false, outcome: 'protected', reason: '上锁目录里的工作树，保留' };
  if (!repo.defaultBranch || tryGit(repo.root, ['merge-base', '--is-ancestor', head, `refs/remotes/origin/${repo.defaultBranch}`]) === null) return { ok: false, outcome: 'waiting', reason: '有默认分支之外的提交，也没有关联的 PR' };
  const idleHours = config.scratchIdleHours ?? 24;
  const touched = lastTouched(wt.path);
  if (touched === null) return { ok: false, outcome: 'blocked', reason: '临时工作树状态读不到' };
  if (Date.now() - touched < idleHours * 3600000) return { ok: false, outcome: 'waiting', reason: `临时工作树 ${idleHours} 小时内有改动` };
  const evidence = inspectSessions([wt.path], config);
  if (!evidence.ok) return { ok: false, outcome: 'blocked', reason: '本机任务状态来源不可完整读取，暂缓收尾', evidenceReason: evidence.reason };
  if (evidence.livePaths?.length || (evidence.references || []).some(r => !['archived', 'deleted'].includes(r.status))) return { ok: false, outcome: 'waiting', reason: '有会话还在引用这个临时工作树' };
  return { ok: true };
}

function scopedSessionConfig(row, config) {
  const history = row.branch ? resolveHistoricalWorktreePaths({ repoRoot: row.repo, branch: row.branch, head: row.head }, config) : { paths: [], ownerSessionIds: [], terminalEvidence: [] };
  const recorded = row.branch ? resolveRecordedOwnership({ repoRoot: row.repo, branch: row.branch, head: row.head }, config) : { paths: [], ownerSessionIds: [], terminalEvidence: [] };
  const held = verifiedOwnerScopes.get(row);
  const retained = held?.head === row.head && held.common === row.common ? held.ownerSessionIds : [];
  return { history: { ...history, paths: [...new Set([...history.paths, ...recorded.paths])] }, recorded, config: { ...config, sessionEvidence: { ...config.sessionEvidence,
    ownerSessionIds: [...(config.sessionEvidence?.ownerSessionIds || []), ...history.ownerSessionIds, ...recorded.ownerSessionIds, ...retained], terminalEvidence: history.terminalEvidence } } };
}

function isDetachedWorktreeClean(worktreePath) {
  const proc = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-C', worktreePath, 'status', '--porcelain=v2', '-z', '--untracked-files=all'], {
    env: { ...GIT_ENV, GIT_TERMINAL_PROMPT: '0' },
    encoding: 'utf8',
    timeout: 30_000,
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (proc.error || proc.status !== 0) return false;
  const parsed = parsePorcelainV2Status(proc.stdout || '');
  return parsed.ok && !parsed.dirty;
}

function observe(repo, branch, head, wts, config, state) {
  const paths = wts.map(w => w.path);
  const id = hash(`${repo.common}\0${branch || head}`);
  const prior = state.resources[id];
  let knownPaths = [...new Set([...paths, ...(prior?.paths || []), ...(branch ? oldResourcePaths(repo.common, branch) : [])])];
  const row = { id, repo: repo.root, common: repo.common, repoName: pathLeaf(repo.root), branch, head, paths: knownPaths, worktrees: wts, outcome: 'waiting', reason: null };
  const runtime = inspectRuntimeReferences(knownPaths, config);
  if (!runtime.ok || runtime.referenced) return { ...row, outcome: runtime.ok ? 'protected' : 'blocked', reason: runtime.reason };
  if (branch && config.protectedBranches.some(p => branch === p || branch.startsWith(`${p}/`))) return { ...row, outcome: 'protected', reason: '默认或长期分支' };
  if (wts.some(w => w.isPrimary || w.path === repo.root)) {
    if (!branch || !repo.defaultBranch || repo.defaultBranch === branch) return { ...row, outcome: 'protected', reason: '主仓库或默认分支，保留目录' };
    row.primaryCheckout = true; row.defaultBranch = repo.defaultBranch;
  }
  if (KEEP_NAME.test(branch || '') || wts.some(w => KEEP_NAME.test(shortName(w.path)))) return { ...row, outcome: 'protected', reason: '名字里写了 keep，保留' };
  const remote = tryGit(repo.root, ['remote', 'get-url', 'origin']);
  if (!remote) return { ...row, outcome: 'protected', reason: '本地仓库没有 PR 远端' };
  row.repoDefault = repo.defaultBranch;
  const scoped = scopedSessionConfig(row, config);
  const linkedWtPaths = wts.filter(w => !w.isPrimary && w.path !== repo.root).map(w => w.path);
  const resolved = resolveLink(
    { root: repo.root, defaultBranch: repo.defaultBranch },
    remote,
    branch,
    head,
    linkedWtPaths,
    config,
    { ownerSessionIds: scoped.config.sessionEvidence?.ownerSessionIds, terminalEvidence: scoped.history.terminalEvidence },
  );
  if (!resolved.ok) return { ...row, outcome: 'blocked', reason: resolved.reason, ...(resolved.evidenceReason && { evidenceReason: resolved.evidenceReason }) };
  if (resolved.open) return { ...row, reason: resolved.reason };
  if (!resolved.link && !resolved.archivedSession) {
    if (branch) return { ...row, reason: resolved.reason || '没有关联的 PR' };
    const verdict = scratchVerdict(repo, wts[0], head, config);
    if (!verdict.ok) return { ...row, outcome: verdict.outcome, reason: verdict.reason, ...(verdict.evidenceReason && { evidenceReason: verdict.evidenceReason }) };
    row.scratch = true;
    row.generation = hash(`${row.id}\0${head}\0scratch`);
    if (prior?.generation === row.generation && prior.failures >= 3 && Date.now() < (prior.retryAfter || 0)) return { ...row, outcome: 'blocked', reason: `${prior.lastError}；暂缓重试，24 小时后自动复查` };
    return { ...row, outcome: 'eligible' };
  }
  const pr = resolved.link || null;
  if (pr) row.pr = pr;
  if (resolved.archivedSession) {
    if (row.primaryCheckout) return { ...row, outcome: 'protected', reason: '主检出当前分支，保留' };
    row.archivedSession = true;
    row.sessionIds = resolved.archivedSession.sessionIds;
    const onDefault = allCommitsOnDefault(repo.root, repo.defaultBranch, head);
    const allClean = wts.every(w => isWorktreeCleanForDirectDelete(w.path));
    row.skipRecovery = onDefault && allClean;
  }
  knownPaths = [...new Set([...knownPaths, ...scoped.history.paths])]; row.paths = knownPaths;
  // A merged branch that no worktree ever checked out has no task to wait for; it is deleted with a bundle.
  if (!knownPaths.length && !row.branch) return { ...row, outcome: 'blocked', reason: '缺少该分支的执行任务关联，无法证明 session 已结束' };
  if (!knownPaths.length) row.branchOnly = true;
  else {
  const evidence = inspectSessions(knownPaths, scoped.config);
  row.sessionIds = [...new Set([...(row.sessionIds || []), ...(evidence.references || []).map(r => r.id)])];
  row.atomic = evidence.atomic;
  if (!evidence.ok) return { ...row, outcome: 'blocked', reason: '本机任务状态来源不可完整读取，暂缓收尾', evidenceReason: evidence.reason };
  if (!evidence.terminal) {
    // 2026-10-23：session 记录被清理后，这些对象永远等不到任务证据。找不到执行任务、
    // 关联的 PR 已合并或已关闭（2026-11-09 用户定：关了的 PR 也清）时，只有显式开启
    // mergedHeadEvidence 才走这条路。还有会话引用的照常等待；仍需通过后面的
    // 锁/哨兵/别名/占用检查，删除一律照常生成恢复材料。
    const missingOwner = ['session-owner-unknown', 'session-owner-missing'].includes(evidence.reason);
    const cleanDetachedMergedPr = Boolean(
      !branch
        && pr?.state === 'MERGED'
        && pr.head === head
        && evidence.reason === 'session-owner-unknown'
        && wts.length > 0
        && wts.every(w => existsSync(w.path) && isDetachedWorktreeClean(w.path)),
    );
    if ((config.mergedHeadEvidence && missingOwner && pr) || cleanDetachedMergedPr) {
      row.terminalEvidenceSource = 'merged-pr-head';
      if (cleanDetachedMergedPr && !config.mergedHeadEvidence) row.requireCleanDetached = true;
    } else {
      return {
        ...row,
        outcome: missingOwner ? 'blocked' : 'waiting',
        reason: evidence.reason === 'session-owner-missing'
          ? '所属会话 ID 与会话库记录对不上，暂缓收尾'
          : missingOwner ? '未找到可核实的执行任务，暂缓收尾' : '关联任务尚未结束或仍有运行占用',
        ...(missingOwner && { evidenceReason: evidence.reason }),
      };
    }
  }
  }
  for (const wt of wts) {
    if (wt.locked) return { ...row, outcome: 'blocked', reason: '工作树有保留锁' };
    if (existsSync(join(wt.path, '.worktree-keep'))) return { ...row, outcome: 'protected', reason: '用户明确保留' };
    if (existsSync(wt.path) && physical(wt.path) !== resolve(wt.path)) return { ...row, outcome: 'blocked', reason: '工作树路径存在别名，需核实身份' };
  }
  const linkKey = pr ? (pr.head ?? `#${pr.number}`) : `archived-session:${row.skipRecovery ? 'direct' : 'preserve'}`;
  row.generation = hash(`${row.id}\0${head}\0${linkKey}\0${wts.map(w => { try { const s = lstatSync(w.path); return `${s.dev}:${s.ino}`; } catch { return 'missing'; } }).sort().join(',')}`);
  if (prior?.generation === row.generation && prior.failures >= 3 && Date.now() < (prior.retryAfter || 0)) return { ...row, outcome: 'blocked', reason: `${prior.lastError}；暂缓重试，24 小时后自动复查` };
  return { ...row, outcome: 'eligible' };
}

// 有没有可能要清的本地分支：扫描目录时有读不到的、或任何仓库读不到分支列表，都按「有」算，宁可照常查也不漏清（#7）
export function hasLocalFeatureBranch(config, discover = discoverRepositories) {
  const discovered = discover(config);
  if (discovered.errors?.length) return true;
  for (const repo of discovered.repos) {
    const defaultBranch = tryGit(repo.root, ['symbolic-ref', 'refs/remotes/origin/HEAD'])?.replace(/^refs\/remotes\/origin\//, '');
    const names = tryGit(repo.root, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']);
    if (names === null) return true;
    if (names.split('\n').filter(Boolean).some(b => b !== defaultBranch && !config.protectedBranches.some(p => b === p || b.startsWith(`${p}/`)))) return true;
  }
  return false;
}

const MANAGED_BRANCH_RE = /^(cindy|xdt)\/([\w.-]+)$/;

// 本地快速筛出「所属会话已归档/已删除」的候选分支名（纯本地 SQLite + git，不发 GitHub 请求），供 2 分钟入口接入。
// 严格遵循删除归属边界：只认 cindy/<名>（匹配 .cindy-worktrees/<名>）、xdt/<名>（匹配 .xdt-worktrees/<名>），
// 或 Cindy 的 worktrees.json / 回收日志 / owner-bindings 明确记录了该分支的条目。
export function listArchivedSessionBranches(config, discover = discoverRepositories) {
  const databases = sessionPrDatabases(config);
  if (!databases.length) return new Set();
  const terminal = listTerminalSessionWorktreePaths(databases);
  const discovered = discover(config);
  const matched = new Set();
  const safeNorm = (p) => { try { return physicalPath(p); } catch { return null; } };
  for (const repo of discovered.repos) {
    try {
      const wts = parsePorcelainWorktrees(git(repo.root, ['worktree', 'list', '--porcelain'])).map((w, i) => ({ ...w, isPrimary: i === 0 }));
      const defaultBranch = tryGit(repo.root, ['symbolic-ref', 'refs/remotes/origin/HEAD'])?.replace(/^refs\/remotes\/origin\//, '');
      const branches = git(repo.root, ['for-each-ref', '--format=%(refname:short)%00%(objectname)', 'refs/heads'])
        .split('\n').filter(Boolean).map(r => { const [branch, head] = r.split('\0'); return { branch, head }; });
      const repoPhys = safeNorm(repo.root);
      for (const { branch, head } of branches) {
        if (branch === defaultBranch || config.protectedBranches.some(p => branch === p || branch.startsWith(`${p}/`))) continue;
        const attached = wts.filter(w => w.branchRef === `refs/heads/${branch}`);
        if (attached.some(w => w.isPrimary || w.path === repo.root)) continue;
        const attachedPaths = attached.map(w => safeNorm(w.path));
        const managed = MANAGED_BRANCH_RE.exec(branch);
        if (managed) {
          const container = managed[1] === 'cindy' ? '.cindy-worktrees' : '.xdt-worktrees';
          const expected = safeNorm(join(repo.root, container, managed[2]));
          const managedAttachedOk = Boolean(
            expected
              && expected !== repoPhys
              && attachedPaths.every(p => p && p === expected),
          );
          if (managedAttachedOk) {
            if (!terminal.ok || terminal.worktreePaths.has(expected)) {
              matched.add(branch);
              continue;
            }
          }
        }
        const history = resolveHistoricalWorktreePaths({ repoRoot: repo.root, branch, head }, config);
        const recorded = resolveRecordedOwnership({ repoRoot: repo.root, branch, head }, config);
        if (history.ownerSessionIds.length || recorded.ownerSessionIds.length) {
          matched.add(branch);
        }
      }
    } catch { /* 仓库读取失败由 collectCleanup 统一报告 */ }
  }
  return matched;
}

// 给 2 分钟「worktree 与历史会话秒清」前置钩子调用：只检查所属会话已归档/删除的候选分支，发现可清对象时输出唤醒行。
export function listArchivedSessionCleanups(config = loadCleanupConfig()) {
  const databases = sessionPrDatabases(config);
  if (!databases.length) return [];
  const terminal = listTerminalSessionWorktreePaths(databases);
  if (!terminal.ok) throw new Error(terminal.reason || '本机会话记录读不到');
  const branchFilter = listArchivedSessionBranches(config);
  if (!branchFilter.size) return [];
  const report = collectCleanup(config, stateRead(config), { branchFilter });
  return report.rows
    .filter(r => r.outcome === 'eligible' && r.archivedSession)
    .map(r => `ARCHIVED_BRANCH|${r.repoName}|${r.branch}|${r.skipRecovery ? 'direct' : 'preserve'}`);
}

export function collectCleanup(config, state, adapters = {}) {
  const discovered = adapters.discover ? adapters.discover(config) : discoverRepositories(config);
  const rows = [], started = Date.now();
  for (const repo of discovered.repos) {
    if (Date.now() - started > config.maxRunMs) { discovered.errors.push({ path: repo.root, reason: '巡检超时，未检查的仓库保留' }); break; }
    try {
      const wts = parsePorcelainWorktrees(git(repo.root, ['worktree', 'list', '--porcelain'])).map((w,i) => ({ ...w, isPrimary: i === 0 }));
      const defaultRef = tryGit(repo.root, ['symbolic-ref', 'refs/remotes/origin/HEAD']);
      const defaultBranch = defaultRef?.replace(/^refs\/remotes\/origin\//, '');
      const branches = git(repo.root, ['for-each-ref', '--format=%(refname:short)%00%(objectname)', 'refs/heads']).split('\n').filter(Boolean).map(r => { const [branch, head] = r.split('\0'); return { branch, head }; });
      for (const { branch, head } of branches) {
        if (Date.now() - started > config.maxRunMs) throw new Error('巡检预算耗尽');
        if (branch === defaultBranch || config.protectedBranches.some(p => branch === p || branch.startsWith(`${p}/`))) continue;
        if (adapters.branchFilter && !adapters.branchFilter.has(branch)) continue;
        const attached = wts.filter(w => w.branchRef === `refs/heads/${branch}`);
        rows.push(observe({ ...repo, defaultBranch, worktrees: wts }, branch, head, attached, config, state));
      }
      if (!adapters.branchFilter) {
        for (const wt of wts.filter(w => w.detached && !w.isPrimary && w.path !== repo.root)) rows.push(observe({ ...repo, defaultBranch, worktrees: wts }, null, wt.head, [wt], config, state));
      }
    } catch { discovered.errors.push({ path: repo.root, reason: '该仓库的 Git 或任务状态查询失败' }); }
  }
  return { release: RELEASE, sourceRevision: sourceRevision(), rows, errors: discovered.errors, repositories: discovered.repos.length };
}

// macOS 的 lsof 在 /usr/sbin，Linux（含 CI）在 /usr/bin；都找不到时调用失败，按「有人占用」保留。
const LSOF = ['/usr/sbin/lsof', '/usr/bin/lsof'].find(p => existsSync(p)) ?? '/usr/sbin/lsof';
export function noOccupied(path, { spawnFn = spawnSync, lsofBin = LSOF } = {}) {
  try {
    const proc = spawnFn(lsofBin, ['-nP', '-F', 'pcn', '+D', path], { encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] });
    return evaluateLsofResult(proc, path) === 'idle';
  } catch {
    return false;
  }
}

function revalidate(row, config, paths = row.paths) {
  const runtime = inspectRuntimeReferences([...row.paths, ...paths], config);
  if (!runtime.ok || runtime.referenced) throw new Error(runtime.reason);
  if (physical(tryGit(row.repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']) || '') !== row.common) throw new Error('仓库身份已变化，保留');
  const current = row.branch ? tryGit(row.repo, ['rev-parse', `refs/heads/${row.branch}`]) : row.head;
  if (current !== row.head) throw new Error('分支刚被推进，保留新提交');
  const scoped = scopedSessionConfig(row, config);
  const linkedWtPaths = row.worktrees.filter(w => !w.isPrimary && w.path !== row.repo).map(w => w.path);
  const again = resolveLink(
    { root: row.repo, defaultBranch: row.repoDefault },
    git(row.repo, ['remote', 'get-url', 'origin']),
    row.branch,
    row.head,
    linkedWtPaths,
    config,
    { ownerSessionIds: scoped.config.sessionEvidence?.ownerSessionIds, terminalEvidence: scoped.history.terminalEvidence },
  );
  if (row.archivedSession) {
    if (!again.ok) throw new Error('PR 或所属会话状态无法核实，保留');
    if (again.open) throw new Error('出现未合并 PR 或活跃会话，保留');
    if (again.link) throw new Error('分支出现了关联 PR，稍后自动重查');
    if (!again.archivedSession) throw new Error('所属会话归档状态已变化，保留');
    if (row.skipRecovery && !allCommitsOnDefault(row.repo, row.repoDefault, row.head)) throw new Error('分支提交已不再完全包含于默认分支，稍后自动重查');
  } else if (!again.ok || again.open || again.link?.number !== row.pr.number || again.link.state !== row.pr.state) {
    throw new Error('PR 合并状态已变化或无法核实，保留');
  }
  if (row.branchOnly && !paths.length && !scoped.history.paths.length) return { ok: true, terminal: true, references: [], livePaths: [] };
  const evidence = inspectSessions(paths.length ? paths : scoped.history.paths, scoped.config);
  // observe() 已按 mergedHeadEvidence 放行的对象（工作树 HEAD 就是已合并 PR 的 head），
  // 这里只要求能读到状态、PR 复核仍在上面通过即可；其余情况维持 fail-closed。
  if (!evidence.ok) throw new Error('发现新的任务引用或运行占用，保留');
  const hasActiveSession = Boolean(evidence.livePaths?.length || (evidence.references || []).some(r => !['archived', 'deleted'].includes(r.status)));
  if (hasActiveSession || (!evidence.terminal && row.terminalEvidenceSource !== 'merged-pr-head')) throw new Error('发现新的任务引用或运行占用，保留');
  if (row.requireCleanDetached && !row.worktrees.every(w => !existsSync(w.path) || isDetachedWorktreeClean(w.path))) {
    throw new Error('分离工作树出现新改动，保留');
  }
  if (scoped.recorded.ownerSessionIds.length) verifiedOwnerScopes.set(row, { head: row.head, common: row.common, ownerSessionIds: scoped.recorded.ownerSessionIds });
  return evidence;
}

async function deleteBranchTransaction(row) {
  const locks = [];
  const nonce = randomUUID();
  try {
    const worktrees = parsePorcelainWorktrees(git(row.repo, ['worktree', 'list', '--porcelain']));
    for (const wt of worktrees.filter(w => existsSync(w.path)).sort((a,b) => a.path.localeCompare(b.path))) {
      const directory = git(wt.path, ['rev-parse', '--path-format=absolute', '--git-dir']);
      const path = join(directory, 'HEAD.lock');
      if (existsSync(path)) {
        let owner;
        try { owner = JSON.parse(readFileSync(path, 'utf8')); } catch { throw new Error('有 Git 操作正在进行，稍后重试'); }
        let dead = false;
        if (owner.label === 'patrol-checkout-lock' && Number.isSafeInteger(owner.pid)) try { process.kill(owner.pid, 0); } catch (error) { dead = error.code === 'ESRCH'; }
        if (!dead) throw new Error('有 Git 操作正在进行，稍后重试');
        if (JSON.parse(readFileSync(path, 'utf8')).nonce !== owner.nonce) throw new Error('Git 操作锁已变化，稍后重试');
        rmSync(path);
      }
      const fd = openSync(path, 'wx', 0o600);
      writeFileSync(fd, JSON.stringify({ label: 'patrol-checkout-lock', pid: process.pid, nonce })); closeSync(fd); locks.push(path);
    }
    return await new Promise((resolveResult, reject) => {
    const child = spawn('git', ['-c', 'core.hooksPath=/dev/null', '-C', row.repo, 'update-ref', '--stdin'], { env: GIT_ENV, stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '', prepared = false, committed = false, problem = null;
    const timeout = setTimeout(() => { problem = new Error('分支删除事务超时，已保留恢复材料'); child.kill('SIGTERM'); }, 30000);
    child.stderr.resume();
    child.on('error', () => { clearTimeout(timeout); reject(new Error('分支删除事务无法启动')); });
    child.stdout.on('data', data => {
      output += data.toString();
      if (!prepared && output.includes('prepare: ok')) {
        prepared = true;
        try {
          if (parsePorcelainWorktrees(git(row.repo, ['worktree', 'list', '--porcelain'])).some(w => w.branchRef === `refs/heads/${row.branch}`)) throw new Error('分支刚被重新检出，保留');
          child.stdin.end('commit\n');
        } catch (error) { problem = error; child.stdin.end('abort\n'); }
      }
      if (output.includes('commit: ok')) committed = true;
    });
    child.on('close', code => {
      clearTimeout(timeout);
      if (!problem && code === 0 && committed) resolveResult();
      else reject(problem || new Error('分支提交已变化或删除事务被拒，保留'));
    });
    child.stdin.write(`start\ndelete refs/heads/${row.branch} ${row.head}\nprepare\n`);
    });
  } finally {
    for (const path of locks) if (JSON.parse(readFileSync(path, 'utf8')).nonce === nonce) rmSync(path);
  }
}

function recoveryDirectory(root, directory) {
  if (!inside(resolve(root), resolve(directory))) throw new Error('恢复材料路径越界，未删除');
  for (const path of [root, directory]) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    const stat = lstatSync(path);
    if (!stat.isDirectory() || stat.isSymbolicLink() || physical(path) !== resolve(path) || (stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid())) throw new Error('私密恢复目录的身份或权限不正确，未删除');
  }
}

function privateFileHash(path, maxBytes) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) || stat.size > maxBytes) throw new Error('分支恢复包超过预算或权限不正确，未删除');
  const fd = openSync(path, 'r'), buffer = Buffer.alloc(1024 * 1024), digest = createHash('sha256');
  try { let n; while ((n = readSync(fd, buffer, 0, buffer.length, null)) > 0) digest.update(buffer.subarray(0,n)); } finally { closeSync(fd); }
  const after = lstatSync(path);
  if (after.ino !== stat.ino || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) throw new Error('分支恢复包正在变化，未删除');
  return digest.digest('hex');
}

// 临时工作树按用户要求不存备份：重新核对登记、提交、空闲、会话和进程占用，全部通过才删。
function removeScratch(row, config, record, result, persist) {
  const wt = row.worktrees[0];
  const registry = parsePorcelainWorktrees(git(row.repo, ['worktree', 'list', '--porcelain']));
  const current = registry.find(w => w.path === wt.path);
  if (current) {
    if (!current.detached || current.head !== row.head) throw new Error('工作树登记或提交已变化，保留');
    const verdict = scratchVerdict({ root: row.repo, defaultBranch: row.repoDefault, worktrees: registry }, current, row.head, config);
    if (!verdict.ok) throw new Error(`${verdict.reason}，稍后自动重查`);
    const again = resolveLink({ root: row.repo, defaultBranch: row.repoDefault }, git(row.repo, ['remote', 'get-url', 'origin']), null, row.head, wt.path, config);
    if (!again.ok || again.open || again.link) throw new Error('临时工作树出现了关联 PR 或状态无法核实，稍后自动重查');
    if (existsSync(wt.path) && !noOccupied(wt.path)) throw new Error('工作树正在使用或明确保留，稍后自动重查');
    record.phase = 'removing-scratch'; persist();
    git(row.repo, ['worktree', 'remove', '--force', wt.path]);
    if (existsSync(wt.path) || parsePorcelainWorktrees(git(row.repo, ['worktree', 'list', '--porcelain'])).some(w => w.path === wt.path)) throw new Error('工作树移除后验失败');
    result.removedWorktrees++; result.removedScratch = 1;
  }
  record.phase = 'removed'; record.failures = 0; record.finishedAt = new Date().toISOString(); persist();
  result.outcome = 'removed';
  return result;
}

async function executeRow(row, config, state, persist) {
  const generation = row.generation;
  let record = state.resources[row.id];
  if (!record || record.generation !== generation) record = { generation, paths: row.paths, head: row.head, branch: row.branch, repo: row.repo, pr: row.pr, moves: [], phase: 'pending' };
  state.resources[row.id] = record;
  const result = { ...row, removedWorktrees: 0, removedBranches: 0, removedRegistrations: 0, saved: 0 };
  row.execution = result;
  const reservedPath = path => join(row.repo, '.cindy-worktrees', `.patrol-reserved-${generation.slice(0, 20)}-${hash(path).slice(0, 8)}`);
  const targets = [...new Set([...row.paths, ...row.worktrees.flatMap(w => [w.path, reservedPath(w.path)]), ...record.moves.map(m => m.to)])].sort();
  const lockNext = async index => index < targets.length ? withResourceLock(targets[index], () => lockNext(index + 1), config) : runLocked();
  const runLocked = async () => {
    if (row.scratch) return removeScratch(row, config, record, result, persist);
    revalidate(row, config, [...row.paths, ...record.moves.map(m => m.to)]);
    for (const wt of row.worktrees) {
      if (wt.isPrimary || wt.path === row.repo) {
        if (row.archivedSession) throw new Error('主检出当前分支，保留');
        if (!row.primaryCheckout || !row.defaultBranch) throw new Error('主仓库默认分支无法核实，保留');
        if (git(row.repo, ['status', '--porcelain=v2', '-z', '--untracked-files=all'])) throw new Error('主仓库有额外改动，保留现场和任务分支');
        if (!noOccupied(row.repo)) throw new Error('主仓库仍有进程使用，等待结束后再切回默认分支');
        if (!tryGit(row.repo, ['rev-parse', '--verify', `refs/heads/${row.defaultBranch}^{commit}`])) throw new Error('本地默认分支不存在，保留主仓库任务分支');
        revalidate(row, config);
        record.phase = 'switching-primary'; persist();
        git(row.repo, ['checkout', '--no-overwrite-ignore', row.defaultBranch]);
        if (git(row.repo, ['symbolic-ref', '--short', 'HEAD']) !== row.defaultBranch) throw new Error('主仓库切回默认分支后验失败，保留任务分支');
        result.switchedPrimary = (result.switchedPrimary || 0) + 1;
        continue;
      }
      let move = record.moves.find(m => m.from === wt.path || m.to === wt.path);
      const registry = parsePorcelainWorktrees(git(row.repo, ['worktree', 'list', '--porcelain']));
      if (move && !existsSync(move.to) && !registry.some(w => w.path === move.to) && existsSync(move.from) && registry.some(w => w.path === move.from && w.head === row.head)) {
        record.moves = record.moves.filter(m => m !== move); move = null; persist();
      }
      let actual = move?.to || wt.path;
      const registered = registry.find(w => w.path === actual);
      if (!registered && !existsSync(actual)) continue;
      if (!registered || registered.head !== row.head || registered.locked || Boolean(registered.detached) !== !row.branch) throw new Error('工作树登记或提交已变化，保留');
      if (!existsSync(actual)) {
        record.phase = 'removing-registration'; persist();
        git(row.repo, ['worktree', 'remove', actual]);
        result.removedRegistrations++;
        persist();
        continue;
      }
      if (existsSync(join(actual, '.worktree-keep')) || !noOccupied(actual)) throw new Error('工作树正在使用或明确保留，稍后自动重查');
      const stat = lstatSync(actual);
      const identity = `${stat.dev}:${stat.ino}`;
      let receipt = null;
      if (row.skipRecovery) {
        if (!allCommitsOnDefault(row.repo, row.repoDefault, row.head) || !isWorktreeCleanForDirectDelete(actual)) {
          throw new Error('工作树在清理前出现新改动，稍后自动重查');
        }
        revalidate(row, config, [...row.paths, actual]);
        if (`${lstatSync(actual).dev}:${lstatSync(actual).ino}` !== identity || !noOccupied(actual)) throw new Error('检查后工作树身份或占用已变化，保留');
      } else {
        receipt = captureRecovery({ repoRoot: row.repo, worktreePath: actual, head: row.head, recoveryRoot: config.recoveryRoot, resourceId: `${generation}-${hash(wt.path).slice(0, 12)}`, maxBytes: config.maxRecoveryBytes });
        record.recovery = [...new Set([...(record.recovery || []), receipt.receiptPath])];
        result.saved++;
        record.phase = 'preserved'; persist();
        revalidate(row, config, [...row.paths, actual]);
        if (`${lstatSync(actual).dev}:${lstatSync(actual).ino}` !== identity || !noOccupied(actual)) throw new Error('保存后工作树身份或占用已变化，保留');
        assertRecoverySourceUnchanged(receipt, actual);
      }
      if (!move) {
        const reserved = reservedPath(actual);
        mkdirSync(dirname(reserved), { recursive: true });
        if (physical(dirname(reserved)) !== resolve(dirname(reserved)) || lstatSync(dirname(reserved)).isSymbolicLink()) throw new Error('预留容器存在路径别名，未删除');
        const reservation = inspectSessions([reserved], config);
        if (!reservation.ok || (!reservation.atomic && reservation.lockProtocol !== 'test')) throw new Error('宿主不支持预留目录的启动互斥，未删除');
        if (existsSync(reserved)) throw new Error('预留目录已存在，保留且不覆盖');
        move = { from: actual, to: reserved, identity, receiptPath: receipt?.receiptPath ?? null, phase: 'moving' };
        record.moves.push(move); persist();
        git(row.repo, ['worktree', 'move', actual, reserved]);
        actual = reserved;
        move.phase = 'reserved'; persist();
      }
      try {
        revalidate(row, config, [...row.paths, actual]);
        if (existsSync(move.from) || existsSync(join(actual, '.worktree-keep')) || !noOccupied(actual)) throw new Error('预留后发现新任务、目录或进程占用，撤回清理');
        if (`${lstatSync(actual).dev}:${lstatSync(actual).ino}` !== identity) throw new Error('预留目录身份漂移，撤回清理');
        if (row.skipRecovery) {
          if (!allCommitsOnDefault(row.repo, row.repoDefault, row.head) || !isWorktreeCleanForDirectDelete(actual)) {
            throw new Error('预留后工作树出现新改动，稍后自动重查');
          }
        } else {
          verifyRecovery(receipt, { rehearse: false });
          assertRecoverySourceUnchanged(receipt, actual);
        }
        if (!noOccupied(actual)) throw new Error('最后复验发现进程占用，撤回清理');
        const reservation = inspectSessions([actual], config);
        if (!reservation.ok || (!reservation.atomic && reservation.lockProtocol !== 'test')) throw new Error('预留目录的宿主启动协议无法核实，撤回清理');
        revalidate(row, config, [...row.paths, actual]);
        // A preserved immutable snapshot covers dirty/ignored data; --force is never an error fallback.
        record.phase = 'removing'; move.phase = 'removing'; persist();
        git(row.repo, ['worktree', 'remove', '--force', actual]);
        if (existsSync(actual) || parsePorcelainWorktrees(git(row.repo, ['worktree', 'list', '--porcelain'])).some(w => w.path === actual)) throw new Error('工作树移除后验失败，保留恢复证据');
        move.phase = 'removed'; result.removedWorktrees++; persist();
      } catch (error) {
        if (existsSync(actual) && !existsSync(move.from)) {
          try { git(row.repo, ['worktree', 'move', actual, move.from]); record.moves = record.moves.filter(m => m !== move); persist(); } catch { throw new Error('清理已撤回但目录回迁失败，恢复材料已保存，需要处理'); }
        }
        throw error;
      }
    }
    if (row.branch) {
      const registered = parsePorcelainWorktrees(git(row.repo, ['worktree', 'list', '--porcelain']));
      if (registered.some(w => w.branchRef === `refs/heads/${row.branch}`)) throw new Error('分支仍被工作树检出，等待下轮');
      revalidate(row, config, [...row.paths, ...record.moves.map(m => m.to)]);
      if (row.skipRecovery) {
        if (!allCommitsOnDefault(row.repo, row.repoDefault, row.head)) throw new Error('分支提交已不再完全包含于默认分支，稍后自动重查');
      } else {
        // Preserve branch-only resources without introducing a checkout or exposing content.
        if (!record.branchBundle) {
          const dir = join(config.recoveryRoot, generation);
          recoveryDirectory(config.recoveryRoot, dir);
          const bundle = join(dir, 'branch.bundle');
          const partial = `${bundle}.partial-${randomUUID()}`;
          git(row.repo, ['bundle', 'create', partial, `refs/heads/${row.branch}`]);
          chmodSync(partial, 0o600);
          git(row.repo, ['bundle', 'verify', partial]);
          if (!git(row.repo, ['bundle', 'list-heads', partial]).startsWith(`${row.head} `)) throw new Error('分支恢复包提交不符，未删除');
          const checksum = privateFileHash(partial, config.maxRecoveryBytes);
          const shallow = readShallowBoundary(row.repo, row.head);
          const isolated = join(dir, `.verify-${randomUUID()}`);
          recoveryDirectory(config.recoveryRoot, isolated);
          try {
            git(isolated, ['init', '--bare', '--quiet']);
            restoreBundleObjects(isolated, partial, row.head, shallow, 'refs/check/branch');
            if (git(isolated, ['rev-parse', 'refs/check/branch']) !== row.head) throw new Error('分支恢复演练不符，未删除');
          } finally { rmSync(isolated, { recursive: true, force: true }); }
          renameSync(partial, bundle);
          const shallowPath = join(dir, 'branch-shallow.json');
          atomicJson(shallowPath, shallow);
          record.branchBundle = { path: bundle, sha256: checksum, shallowPath, shallow, shallowSha256: privateFileHash(shallowPath, config.maxRecoveryBytes) }; persist();
        }
        if (privateFileHash(record.branchBundle.path, config.maxRecoveryBytes) !== record.branchBundle.sha256) throw new Error('分支恢复包校验失败，未删除');
        if (record.branchBundle.shallowPath && privateFileHash(record.branchBundle.shallowPath, config.maxRecoveryBytes) !== record.branchBundle.shallowSha256) throw new Error('分支恢复包历史边界校验失败，未删除');
        revalidate(row, config, [...row.paths, ...record.moves.map(m => m.to)]);
      }
      if (parsePorcelainWorktrees(git(row.repo, ['worktree', 'list', '--porcelain'])).some(w => w.branchRef === `refs/heads/${row.branch}`)) throw new Error('分支刚被重新检出，保留');
      record.phase = 'removing-branch'; persist();
      await deleteBranchTransaction(row);
      if (parsePorcelainWorktrees(git(row.repo, ['worktree', 'list', '--porcelain'])).some(w => w.branchRef === `refs/heads/${row.branch}`)) {
        git(row.repo, ['update-ref', `refs/heads/${row.branch}`, row.head, '0'.repeat(row.head.length)]);
        throw new Error('出现新的分支检出，已恢复分支并保留');
      }
      if (tryGit(row.repo, ['rev-parse', '--verify', `refs/heads/${row.branch}`]) !== null) throw new Error('分支删除后验失败');
      result.removedBranches++;
    }
    if (row.archivedSession) {
      result.removedArchivedSession = 1;
      if (row.skipRecovery) result.removedArchivedDirect = 1;
    }
    if (record.recovery?.length) result.recoveryPaths = [...record.recovery];
    if (record.branchBundle?.path) result.branchBundlePath = record.branchBundle.path;
    record.phase = 'removed'; record.failures = 0; record.finishedAt = new Date().toISOString(); persist();
    result.outcome = 'removed';
    return result;
  };
  return lockNext(0);
}

// recovery retention

// 恢复材料只留 recoveryRetentionDays 天（用户 2026-11-09 定 30 天）；还没清理完的记录引用的材料不删。
export function pruneRecoveryMaterials(config, state, now = Date.now()) {
  if (!config.recoveryRetentionDays) return 0;
  const cutoff = now - config.recoveryRetentionDays * 86400000;
  const pending = Object.values(state.resources).filter(r => r.phase !== 'removed')
    .flatMap(r => [...(r.recovery || []), r.branchBundle?.path, ...(r.moves || []).map(m => m.receiptPath)]).filter(Boolean);
  // 逐层找最新的修改时间（不跟随链接）；条目太多数不完时当作「刚改过」，不删。
  const newest = top => {
    let latest = 0, seen = 0;
    const stack = [top];
    while (stack.length) {
      const path = stack.pop();
      const stat = lstatSync(path);
      latest = Math.max(latest, stat.mtimeMs);
      if (++seen > 20000) return now;
      if (stat.isDirectory() && !stat.isSymbolicLink()) for (const name of readdirSync(path)) stack.push(join(path, name));
    }
    return latest;
  };
  let removed = 0;
  for (const root of [config.recoveryRoot, ...config.retentionRoots]) {
    if (!existsSync(root)) continue;
    // 根目录本身必须是真实目录：被换成链接时不跟过去删别处的东西。
    const rootStat = lstatSync(root);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || physical(root) !== resolve(root)) continue;
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      const full = join(root, entry.name);
      if (entry.isSymbolicLink() || pending.some(p => inside(full, p)) || newest(full) >= cutoff) continue;
      rmSync(full, { recursive: true, force: true });
      removed++;
    }
  }
  return removed;
}

export function cleanupSignature(report) {
  return hash({ sourceRevision: report.sourceRevision, rows: report.rows.filter(r => !['protected', 'removed'].includes(r.outcome)).map(r => ({ id: r.id, head: r.head, paths: r.paths, outcome: r.outcome, reason: r.reason, pr: r.pr, sessionIds: r.sessionIds })).sort((a,b) => a.id.localeCompare(b.id)), errors: report.errors });
}

export function renderCleanup(report) {
  const sum = key => report.rows.reduce((n, r) => n + (r[key] || 0), 0);
  const worktrees = sum('removedWorktrees'), branches = sum('removedBranches'), registrations = sum('removedRegistrations');
  const exceptions = report.rows.filter(r => ['blocked', 'failed'].includes(r.outcome));
  const lines = [worktrees || branches || registrations ? `已清理 ${branches} 个本地分支、${worktrees} 个工作树、${registrations} 条失效登记。` : '本轮没有清理新的分支或工作树。'];
  if (sum('saved')) lines.push('工作树内容已保存并通过恢复验证。');
  if (sum('switchedPrimary')) lines.push(`已将 ${sum('switchedPrimary')} 个干净主仓库切回默认分支，主目录保留。`);
  if (sum('removedScratch')) lines.push(`其中 ${sum('removedScratch')} 个是没有 PR 的临时工作树，按约定未存备份。`);
  if (sum('removedArchivedDirect')) lines.push(`其中 ${sum('removedArchivedDirect')} 个是已归档会话的无 PR 分支（内容已在默认分支），按约定未存备份。`);
  if (report.prunedRecovery) lines.push(`已删除 ${report.prunedRecovery} 份超过保留期的恢复材料。`);
  const unlinked = report.rows.filter(r => r.branch && r.outcome === 'waiting' && r.reason === '没有关联的 PR').length;
  if (unlinked) lines.push(`另有 ${unlinked} 个本地分支找不到对应的 PR，按约定保留。`);
  if (!exceptions.length && !report.errors.length) lines.push('无需你处理；未合并或任务未结束的对象会继续自动等待。');
  if (exceptions.length) {
    lines.push(`有 ${exceptions.length} 个对象暂未收尾：`);
    for (const row of exceptions.slice(0, 6)) lines.push(`${label(row)}：${row.reason}`);
    if (exceptions.length > 6) lines.push(`其余 ${exceptions.length - 6} 个原因见运行记录。`);
  }
  for (const error of report.errors.slice(0, 3)) lines.push(`${pathLeaf(error.path)}：${error.reason}`);
  return lines.join('\n');
}

export function renderRecentCleanup(report) {
  const cleaned = report.rows.filter(r => r.outcome === 'removed');
  const kept = report.rows.filter(r => r.outcome !== 'removed');
  const lines = [];
  if (cleaned.length) {
    lines.push('已清理：');
    for (const row of cleaned) lines.push(`${label(row)}：已删除本地分支和工作树`);
  } else lines.push('本轮没有清理新的分支或工作树。');
  if (kept.length) {
    lines.push('保留：');
    for (const row of kept) lines.push(`${label(row)}：${row.reason || row.outcome}`);
  }
  for (const error of report.errors.slice(0, 3)) lines.push(`${pathLeaf(error.path)}：${error.reason}`);
  return lines.join('\n');
}

function parseRecentHours(argv) {
  const index = argv.indexOf('--hours');
  if (index < 0) return 6;
  const hours = Number(argv[index + 1]);
  if (!Number.isSafeInteger(hours) || hours < 1 || hours > 336) throw new Error('recent --hours 无效');
  return hours;
}

export async function runCleanup(config, { apply = false, adapters = {} } = {}) {
  if (!apply) {
    const report = collectCleanup(config, stateRead(config), adapters);
    return { ...report, signature: cleanupSignature(report), text: renderCleanup(report) };
  }
  mkdirSync(dirname(config.statePath), { recursive: true, mode: 0o700 });
  const lockPath = `${config.statePath}.lock`;
  let fd;
  try { fd = openSync(lockPath, 'wx', 0o600); } catch {
    let owner;
    try { owner = JSON.parse(readFileSync(lockPath, 'utf8')); } catch { throw new Error('清理锁来源无法确认，已停止删除'); }
    if (owner.version !== 2 || !Number.isSafeInteger(owner.pid) || !owner.nonce) throw new Error('清理锁来源无法确认，已停止删除');
    let dead = false;
    try { process.kill(owner.pid, 0); } catch (error) { dead = error.code === 'ESRCH'; }
    if (!dead) throw new Error('另一轮清理还在运行，本轮未删除');
    const gate = `${lockPath}.reclaim`;
    let gateFd;
    try {
      gateFd = openSync(gate, 'wx', 0o600);
      if (JSON.parse(readFileSync(lockPath, 'utf8')).nonce !== owner.nonce) throw new Error('清理锁已变化，本轮未删除');
      renameSync(lockPath, `${lockPath}.abandoned-${owner.nonce}`);
      fd = openSync(lockPath, 'wx', 0o600);
    } finally { if (gateFd !== undefined) { closeSync(gateFd); rmSync(gate); } }
  }
  const nonce = randomUUID(); writeFileSync(fd, JSON.stringify({ version: 2, pid: process.pid, nonce }));
  try {
    const state = stateRead(config);
    const report = collectCleanup(config, state, adapters);
    const persist = () => atomicJson(config.statePath, state);
    const started = Date.now(); let actions = 0;
    for (let i = 0; i < report.rows.length; i++) {
      const row = report.rows[i];
      if (row.outcome !== 'eligible') continue;
      if (actions >= config.maxActions || Date.now() - started > config.maxRunMs) break;
      try { report.rows[i] = await executeRow(row, config, state, persist); } catch (error) {
        const record = state.resources[row.id];
        if (record) { record.failures = (record.failures || 0) + 1; record.lastError = error.message; if (record.failures >= 3) record.retryAfter = Date.now() + 86400000; persist(); }
        // 「正在使用/明确保留」「分支刚被推进」「仍有工作树检出」属可重试的暂缓，不是失败，不计入退出码
        const retryable = /正在使用或明确保留|分支刚被推进|仍被工作树检出|已恢复分支并保留|稍后自动重查/.test(error.message);
        report.rows[i] = { ...(row.execution || row), outcome: retryable ? 'blocked' : 'failed', reason: error.message };
        delete report.rows[i].execution;
      }
      actions++;
    }
    report.prunedRecovery = pruneRecoveryMaterials(config, state);
    state.lastSignature = cleanupSignature(report);
    state.lastRun = { at: new Date().toISOString(), release: RELEASE, report };
    persist();
    return { ...report, signature: state.lastSignature, text: renderCleanup(report) };
  } finally {
    closeSync(fd);
    if (JSON.parse(readFileSync(lockPath, 'utf8')).nonce === nonce) rmSync(lockPath);
  }
}

// The schedule fires hourly so Cindy's Subagent records are looked at every time
// (cindy-subagent-runs.mjs); worktrees are still settled once a day, on the first fire at or after 06:00.
const schedulePath = config => join(dirname(config.statePath), 'schedule.json');
const localDay = date => `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
function readSchedule(config) { try { return JSON.parse(readFileSync(schedulePath(config), 'utf8')); } catch { return {}; } }
export const worktreeDue = (schedule, now = new Date()) => now.getHours() >= 6 && schedule.worktreeDay !== localDay(now);

async function main() {
  // 本机配置缺文件或缺键时报错退出，不按空配置去清理。
  companyGitHost();
  const command = process.argv[2] || 'preview';
  const index = process.argv.indexOf('--config');
  const config = loadCleanupConfig(index >= 0 ? process.argv[index + 1] : CONFIG);
  if (!['preview', 'check', 'run', 'recent', 'recent-check'].includes(command)) throw new Error('用法：merged-cleanup.mjs preview|check|run|recent|recent-check [--config path] [--hours N] [--json]');
  if (command === 'recent' || command === 'recent-check') {
    const hours = parseRecentHours(process.argv);
    // 本地没有可清的功能分支就不查 GitHub（#7）：空跑不再每次花三个账号的搜索请求
    const hasLocal = hasLocalFeatureBranch(config);
    const archivedBranches = hasLocal ? listArchivedSessionBranches(config) : new Set();
    const mergedBranches = hasLocal ? listRecentMergedHeadBranches({ hours }) : new Set();
    const adapters = { branchFilter: new Set([...mergedBranches, ...archivedBranches]) };
    if (command === 'recent-check') {
      const report = await runCleanup(config, { adapters });
      // Like check: an unrelated unreadable directory or missing evidence withholds the OK marker
      // but does not block a branch that is already eligible; run re-verifies every row.
      if (report.errors.length || report.rows.some(r => r.evidenceReason)) process.stderr.write(`${renderRecentCleanup(report)}\n`);
      else process.stdout.write('CINDY_PRECHECK_OK\n');
      process.exitCode = report.rows.some(r => r.outcome === 'eligible') ? 0 : 2;
      return;
    }
    const report = await runCleanup(config, { apply: true, adapters });
    const text = renderRecentCleanup(report);
    const failed = report.rows.some(r => r.outcome === 'failed') || report.errors.length > 0;
    if (process.env.CINDY_SCRIPT_PROTOCOL === '1' || process.env.XDT_MAKER_SCRIPT_PROTOCOL === '1') process.stdout.write(`${JSON.stringify({ protocol: 'cindy-script/1', type: 'complete', resultText: text })}\n`);
    else process.stdout.write(`${process.argv.includes('--json') ? JSON.stringify(report, null, 2) : text}\n`);
    if (failed) { process.stderr.write(`${text}\n`); process.exitCode = 1; }
    return;
  }
  const now = new Date(), schedule = readSchedule(config);
  // --force：秒清触发器已确认有对象可清时，跳过一次/天的节流
  const forced = process.argv.includes('--force');
  const due = command === 'preview' || forced || worktreeDue(schedule, now);
  const subagents = planSubagentMaintenance({ daily: due });
  if (command === 'check') {
    const report = due ? await runCleanup(config) : null;
    const worktreeNeedsRun = !!report && (report.rows.some(r => r.outcome === 'eligible') || report.signature !== stateRead(config).lastSignature);
    const next = { ...schedule, ...(due && !worktreeNeedsRun && { worktreeDay: localDay(now) }), ...(!subagents.problems.length && { subagentProblems: null }) };
    if (JSON.stringify(next) !== JSON.stringify(schedule)) atomicJson(schedulePath(config), next);
    if (!report || (!report.errors.length && !report.rows.some(r => r.evidenceReason))) process.stdout.write('CINDY_PRECHECK_OK\n');
    process.exitCode = worktreeNeedsRun || subagentNeedsRun(subagents, schedule.subagentProblems) ? 0 : 2;
    return;
  }
  const done = command === 'run' ? applySubagentMaintenance(subagents) : null;
  // Marked before the worktree pass so a crash there is retried tomorrow, not every hour.
  if (command === 'run') atomicJson(schedulePath(config), { ...schedule, ...(due && { worktreeDay: localDay(now) }), subagentProblems: problemSignature(subagents) });
  let report = null, worktreeError = null, busy = null;
  if (due) try { report = await runCleanup(config, { apply: command === 'run' }); } catch (error) {
    // 扫地僧和定时任务可能同时触发；另一轮正在跑时本轮让路，不算失败。
    if (/另一轮清理还在运行/.test(error.message)) busy = '另一轮清理正在进行，本轮跳过。';
    else worktreeError = `自动收尾未执行完成：${error.message}`;
  }
  const text = [report?.text, busy, worktreeError, ...renderSubagentMaintenance(subagents, done)].filter(Boolean).join('\n') || 'Cindy 子代理记录无需整理。';
  const failed = !!worktreeError || !!done?.failed.length || (!!report && (report.rows.some(r => r.outcome === 'failed') || report.errors.length > 0));
  if (process.env.CINDY_SCRIPT_PROTOCOL === '1' || process.env.XDT_MAKER_SCRIPT_PROTOCOL === '1') process.stdout.write(`${JSON.stringify({ protocol: 'cindy-script/1', type: 'complete', resultText: text })}\n`);
  else process.stdout.write(`${process.argv.includes('--json') ? JSON.stringify({ ...report, subagents: { ...subagents, done } }, null, 2) : text}\n`);
  if (failed) { process.stderr.write(`${text}\n`); process.exitCode = 1; }
}

// 扫地僧的 GitHub 调用走 GitHub App PraiseSweepingMonk（#7）：本机装了 sweeper-gh 包装器、又不在测试里时，
// 入口把它放到 PATH 最前面，cleanup-provider 调的 gh 就会换 App 安装令牌。测试会把假 gh 放进 PATH，所以测试里不放。
export { toSweeperPath };

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.env.PATH = toSweeperPath({ path: process.env.PATH });
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(error => {
  const text = `自动收尾未执行完成：${error.message}`;
  if (process.env.CINDY_SCRIPT_PROTOCOL === '1') process.stdout.write(`${JSON.stringify({ protocol: 'cindy-script/1', type: 'complete', resultText: text })}\n`);
  process.stderr.write(`${text}\n`); process.exitCode = 1;
});
