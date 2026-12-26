#!/usr/bin/env node
// cleanup-guard — cleanup-branch skill 的判定核心(仅支持 GitHub 远端)。
// 只读探针 + 裁决,不执行任何删除;删除动作由 SKILL.md 流程在拿到 allow 裁决后执行,
// 并在删除紧前重跑本 guard 做 TOCTOU 末刻重验(比对 branch/head/allow 是否漂移)。
//
// 裁决契约(与 2026-08-05 共识版一致):
//   普通路径 allow 条件 = 全部探针成功 + 工作区干净 + HEAD 已并入基线 + 无 open PR
//                        + 无 .worktree-keep 哨兵 + worktree 未 locked
//   "已并入基线" = HEAD 是基线祖先(mergedVia=ancestor),或(github)存在 base=基线分支的
//                  已合并 PR,其 head == HEAD 或 HEAD 是其祖先(mergedVia=pr,覆盖 squash 合并;
//                  按本地分支名、远端跟踪分支名及当前提交 SHA 关联查找,兼容改名推送)
//                  或其后只合入基线且文件树等于最后合入的基线提交(mergedVia=pr-base-merge)。
//   --force        = 允许丢弃本地 dirty / 未合并提交,但 keep 与 locked 依然不可穿透;
//                    PR 查询失败不阻断 force 的【本地】回收(远端处理另由 SKILL.md 的
//                    SHA 绑定门独立判定,本 guard 不授权任何远端删除)
//   PR 查询失败    = providerOk=false → 普通路径 fail-closed(拒绝)
//
// 退出码: 0=allow  3=refuse  2=用法/环境硬错误
// 输出: --json 时 stdout 为单个 JSON 裁决对象;否则人读摘要。

import { isMain } from '../../approve-exec/scripts/lib/common.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { getInstallationToken, INSTALLATION_OWNERS } from '../../approve-exec/scripts/lib/app-token.mjs';
import { ghEnvFor } from '../../approve-exec/scripts/lib/github.mjs';

export const GH_APP = 'PraiseSweepingMonk';
export const CLEANUP_PERMISSIONS = Object.freeze({
  contents: 'read',
  metadata: 'read',
  pull_requests: 'read',
});
const KEEP_SENTINEL = '.worktree-keep';
const GIT_ENV = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
const PR_TIMEOUT_MS = Number(process.env.CLEANUP_GUARD_PR_TIMEOUT_MS || 15_000);
const REPO_SEGMENT_RE = /^[A-Za-z0-9_.-]+$/;

const hasInstalledOwner = (owner) => INSTALLATION_OWNERS.some((item) => item.toLowerCase() === String(owner ?? '').toLowerCase());

function resolveAppToken(owner, options) {
  if (!hasInstalledOwner(owner)) {
    const error = new Error(`${options.app} App 没有 owner ${owner} 的安装`);
    error.code = 'MISSING_INSTALLATION';
    throw error;
  }
  return getInstallationToken(owner, options);
}

export function ghEnvForCleanup(githubRepo, { env = GIT_ENV, getToken } = {}) {
  const owner = String(githubRepo ?? '').split('/')[0];
  return ghEnvFor(owner, {
    app: GH_APP,
    repository: githubRepo,
    permissions: CLEANUP_PERMISSIONS,
    env,
    getToken: getToken ?? resolveAppToken,
  });
}

function die(message) {
  console.error(`error: ${message}`);
  process.exit(2);
}

export function parseArgs(argv) {
  const opts = { force: false, json: false, base: 'origin/main' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--force') opts.force = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--base') {
      const value = argv[i + 1];
      if (!value || value.startsWith('-')) die('--base 缺少值');
      opts.base = value;
      i++;
    } else die(`未知参数: ${arg}`);
  }
  return opts;
}

export function parseGithubRepo(remoteUrl) {
  if (typeof remoteUrl !== 'string') return null;
  const trimmed = remoteUrl.trim();
  if (!trimmed) return null;
  let pathPart = null;
  const scpMatch = /^git@github\.com:([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(trimmed);
  if (scpMatch) {
    pathPart = [scpMatch[1], scpMatch[2]];
  } else {
    try {
      const parsed = new URL(trimmed);
      if (parsed.hostname.toLowerCase() !== 'github.com') return null;
      if (!['https:', 'http:', 'ssh:', 'git:'].includes(parsed.protocol)) return null;
      const cleaned = parsed.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
      const parts = cleaned.split('/');
      if (parts.length !== 2) return null;
      pathPart = parts;
    } catch {
      return null;
    }
  }
  const [owner, repo] = pathPart;
  if (!REPO_SEGMENT_RE.test(owner) || !REPO_SEGMENT_RE.test(repo)) return null;
  return `${owner}/${repo}`;
}

export function isCommitNotFoundError(stdout = '', stderr = '') {
  const out = String(stdout || '');
  const err = String(stderr || '');
  try {
    const parsed = JSON.parse(out);
    if (String(parsed?.status) === '422' && /no commit found for sha/i.test(String(parsed?.message || ''))) {
      return true;
    }
  } catch {
    // 非 JSON 输出,继续走文本判定
  }
  const combined = `${out}\n${err}`;
  return /no commit found for sha/i.test(combined) && /(?:http\s*422|\b422\b)/i.test(combined);
}

export function parseSlurpedPages(stdout) {
  const parsed = JSON.parse(stdout);
  if (!Array.isArray(parsed)) throw new Error('commit pulls 返回非数组');
  if (parsed.length === 0) return [];
  if (parsed.every((page) => Array.isArray(page))) return parsed.flat();
  if (parsed.every((item) => item && typeof item === 'object' && !Array.isArray(item))) return parsed;
  throw new Error('commit pulls 分页结构异常');
}

export function collectOpenPrNumbers({
  branchPulls = [],
  commitPulls = [],
  githubRepo,
  head,
  headBranches = [],
  alreadyMerged = false,
  ancestorMerged = false,
}) {
  const isMerged = alreadyMerged || ancestorMerged;
  const openPrNumbers = new Set();
  const repoLower = githubRepo.toLowerCase();
  const headBranchSet = new Set(headBranches);
  for (const pr of branchPulls) {
    if (typeof pr?.number === 'number') openPrNumbers.add(pr.number);
  }
  for (const pr of commitPulls) {
    if (pr?.state !== 'open' || typeof pr?.number !== 'number') continue;
    const baseRepo = pr.base?.repo?.full_name;
    if (baseRepo && baseRepo.toLowerCase() !== repoLower) continue;
    const headRepo = pr.head?.repo?.full_name;
    const sameHeadRepo = !headRepo || headRepo.toLowerCase() === repoLower;
    const matchesTrackedBranch = typeof pr.head?.ref === 'string' && headBranchSet.has(pr.head.ref);
    if (!sameHeadRepo && !matchesTrackedBranch) continue;
    const matchesExactTip = pr.head?.sha === head;
    if (matchesExactTip || matchesTrackedBranch || !isMerged) {
      openPrNumbers.add(pr.number);
    }
  }
  return openPrNumbers;
}

export function findCoveringMergedPr({
  branchPulls = [],
  commitPulls = [],
  githubRepo,
  baseBranch,
  head,
  coversHead,
}) {
  const repoLower = githubRepo.toLowerCase();
  for (const pr of branchPulls) {
    if (pr?.baseRefName !== baseBranch || !pr?.headRefOid) continue;
    if (coversHead(pr.headRefOid)) {
      return {
        number: pr.number,
        headRefOid: pr.headRefOid,
        headRefName: pr.headRefName ?? null,
      };
    }
  }
  for (const pr of commitPulls) {
    if (!pr?.merged_at) continue;
    if (pr.base?.ref !== baseBranch) continue;
    const baseRepo = pr.base?.repo?.full_name;
    if (baseRepo && baseRepo.toLowerCase() !== repoLower) continue;
    const headSha = pr.head?.sha;
    if (typeof headSha !== 'string' || !headSha) continue;
    if (coversHead(headSha)) {
      const headRepo = pr.head?.repo?.full_name;
      const sameHeadRepo = !headRepo || headRepo.toLowerCase() === repoLower;
      return {
        number: pr.number,
        headRefOid: headSha,
        headRefName: sameHeadRepo ? (pr.head?.ref ?? null) : null,
      };
    }
  }
  return null;
}

function git(args, options = {}) {
  return execFileSync('git', args, {
    encoding: 'utf8',
    env: GIT_ENV,
    stdio: ['ignore', 'pipe', options.allowFailure ? 'ignore' : 'pipe'],
  }).trimEnd();
}

function tryGit(args) {
  try {
    return git(args, { allowFailure: true });
  } catch {
    return null;
  }
}

// 只沿本地第一父链回溯，不能把从侧边合入的 PR 当成本地起点。
function onlyBaseMergesSince(prHead, head, base) {
  if (!head || !/^[0-9a-f]{40}$/.test(prHead) || head === prHead) return false;
  let current = head;
  while (current !== prHead) {
    const parents = tryGit(['show', '-s', '--format=%P', current])?.split(' ');
    if (!parents || parents.length < 2) return false;
    const [first, ...merged] = parents;
    for (const parent of merged) {
      if (spawnSync('git', ['merge-base', '--is-ancestor', parent, base], {
        env: GIT_ENV, stdio: 'ignore',
      }).status !== 0) return false;
    }
    if (current === head) {
      const tree = tryGit(['rev-parse', head + '^{tree}']);
      if (!tree || tree !== tryGit(['rev-parse', merged.at(-1) + '^{tree}'])) return false;
    }
    current = first;
  }
  return true;
}

function resolveUpstreamBranch(localBranch, baseBranch) {
  const ref = tryGit(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
  if (!ref || !ref.startsWith('origin/')) return null;
  const name = ref.slice('origin/'.length);
  if (!name || name === localBranch || name === 'main' || name === 'master' || name === baseBranch) {
    return null;
  }
  return name;
}

function fetchCommitPulls(githubRepo, head, ghEnv) {
  const res = spawnSync(
    'gh',
    ['api', '--paginate', '--slurp', `repos/${githubRepo}/commits/${head}/pulls?per_page=100`],
    { encoding: 'utf8', env: ghEnv, timeout: PR_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  if (res.error) throw res.error;
  if (res.status !== 0) {
    if (isCommitNotFoundError(res.stdout, res.stderr)) return [];
    throw new Error(`gh api commit pulls 退出码 ${res.status ?? 'null'}`);
  }
  return parseSlurpedPages(res.stdout);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const probeErrors = [];
  const reasons = [];

  const toplevel = tryGit(['rev-parse', '--show-toplevel']);
  if (!toplevel) die('cwd 不在 git 仓内');
  const commonDir = tryGit(['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (!commonDir) die('无法解析 git common dir');

  // 基线必须可解析,否则 merged 判定整体失真 → 硬错误而非 refuse。
  const baseCheck = spawnSync('git', ['rev-parse', '--verify', '--quiet', `${opts.base}^{commit}`], {
    env: GIT_ENV,
    stdio: 'ignore',
  });
  if (baseCheck.status !== 0) die(`基线 "${opts.base}" 无法解析,先 git fetch origin`);
  const baseSha = git(['rev-parse', `${opts.base}^{commit}`]);
  const baseBranch = opts.base.replace(/^origin\//, '');

  const branch = tryGit(['symbolic-ref', '--short', '-q', 'HEAD']);
  const head = tryGit(['rev-parse', 'HEAD']);
  if (!head) die('无法解析 HEAD');
  if (!branch) reasons.push('detached HEAD:无分支语义,本 skill 不处理 detached 检出');
  const isMainBranch = branch === 'main' || branch === 'master';
  if (isMainBranch) reasons.push('当前在主分支,没有 feature 分支可清理');

  // locked:从 porcelain 找到当前 worktree 自己的注册项。
  // 必须整行精确匹配 `worktree <toplevel>`——子串 includes 会被路径前缀碰撞
  // (/x/wt 与 /x/wt-extra)让后一个块覆写判定(R1 验收实测证伪过)。
  let locked = false;
  const porcelain = tryGit(['worktree', 'list', '--porcelain']);
  if (porcelain === null) {
    probeErrors.push('worktree list --porcelain 失败');
  } else {
    for (const block of porcelain.split(/\n\n+/)) {
      const lines = block.split('\n');
      if (lines.includes(`worktree ${toplevel}`) && lines.some((l) => l === 'locked' || l.startsWith('locked '))) {
        locked = true;
      }
    }
  }
  if (locked) reasons.push('worktree 处于 locked 状态(--force 不可穿透,先手动 git worktree unlock)');

  const hasKeep = existsSync(join(toplevel, KEEP_SENTINEL));
  if (hasKeep) reasons.push(`存在 ${KEEP_SENTINEL} 哨兵(--force 不可穿透,需先手动移除)`);

  // dirty:排除哨兵文件自身(未跟踪的哨兵文件本身不计 dirty)
  let dirty = null;
  const statusOut = tryGit(['status', '--porcelain=v1']);
  if (statusOut === null) probeErrors.push('git status 失败');
  else dirty = statusOut.split('\n').filter(Boolean).filter((l) => l.slice(3) !== KEEP_SENTINEL).length;
  if (dirty !== null && dirty > 0 && !opts.force) {
    reasons.push(`工作区有 ${dirty} 项未提交改动,普通路径拒删(丢弃请显式 --force)`);
  }

  // 合并判定(三态)
  let merged = null;
  const ancestor = spawnSync('git', ['merge-base', '--is-ancestor', 'HEAD', opts.base], {
    env: GIT_ENV,
    stdio: 'ignore',
  });
  if (ancestor.status === 0) merged = true;
  else if (ancestor.status === 1) merged = false;
  else probeErrors.push(`merge-base --is-ancestor 退出码 ${ancestor.status ?? 'null'}`);

  // open PR 门(仅 github→gh;其他远端 providerOk=false → 普通路径 fail-closed)
  // 同时按本地分支名、远端跟踪分支名和当前提交 SHA 关联查找,覆盖改名推送(如 git push origin HEAD:<PR 分支名>)。
  let providerOk = false;
  let provider = 'unknown';
  let openPrCount = null;
  let branchOpenPulls = [];
  let commitPulls = [];
  const remoteUrl = tryGit(['remote', 'get-url', 'origin']) ?? '';
  const githubRepo = parseGithubRepo(remoteUrl);
  const upstreamBranch = branch && !isMainBranch ? resolveUpstreamBranch(branch, baseBranch) : null;
  const headBranches = branch ? [branch, ...(upstreamBranch ? [upstreamBranch] : [])] : [];
  let ghEnv = null;
  if (branch && githubRepo) {
    try {
      ghEnv = ghEnvForCleanup(githubRepo);
    } catch (err) {
      die(err.message);
    }
  }
  try {
    if (branch && githubRepo) {
      provider = 'github';
      for (const headBranch of headBranches) {
        const out = execFileSync('gh', ['pr', 'list', '--head', headBranch, '--state', 'open', '--json', 'number,headRefOid,headRefName'], {
          encoding: 'utf8', env: ghEnv, timeout: PR_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'],
        });
        const parsed = JSON.parse(out);
        if (!Array.isArray(parsed)) throw new Error('open PR 返回非数组');
        branchOpenPulls.push(...parsed);
      }
      openPrCount = collectOpenPrNumbers({
        branchPulls: branchOpenPulls,
        commitPulls: [],
        githubRepo,
        head,
        headBranches,
        alreadyMerged: merged === true,
      }).size;
      if (!isMainBranch) {
        commitPulls = fetchCommitPulls(githubRepo, head, ghEnv);
      }
      providerOk = true;
    }
  } catch {
    providerOk = false;
  }

  // squash/rebase 合并兜底:ancestor 判 false 时,查已合并进基线分支的 PR。
  // 只有本地 HEAD == PR head,或 HEAD 是 PR head 的祖先(合并后远端又被推进),
  // 才算"内容已随 PR 进入基线"——绑定的是 commit,不是 PR 页面上的 merged 字样。
  let mergedVia = merged === true ? 'ancestor' : null;
  let mergedPr = null;
  if (merged === false && provider === 'github' && providerOk && githubRepo && !isMainBranch) {
    const coversHead = (prHeadOid) => prHeadOid === head || spawnSync('git', ['merge-base', '--is-ancestor', 'HEAD', prHeadOid], {
      env: GIT_ENV, stdio: 'ignore',
    }).status === 0;
    try {
      const branchMergedPulls = [];
      for (const headBranch of headBranches) {
        const out = execFileSync('gh', ['pr', 'list', '--head', headBranch, '--state', 'merged', '--limit', '20',
          '--json', 'number,headRefOid,headRefName,baseRefName'], {
          encoding: 'utf8', env: ghEnv, timeout: PR_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'],
        });
        const parsed = JSON.parse(out);
        if (!Array.isArray(parsed)) throw new Error('merged PR 返回非数组');
        branchMergedPulls.push(...parsed.map((pr) => ({ ...pr, headRefName: pr.headRefName ?? headBranch })));
      }
      const candidates = {
        branchPulls: branchMergedPulls,
        commitPulls,
        githubRepo,
        baseBranch,
        head,
      };
      mergedPr = findCoveringMergedPr({ ...candidates, coversHead });
      if (mergedPr) {
        mergedVia = 'pr';
      } else {
        mergedPr = findCoveringMergedPr({
          ...candidates,
          coversHead: (oid) => onlyBaseMergesSince(oid, head, opts.base),
        });
        if (mergedPr) mergedVia = 'pr-base-merge';
      }
    } catch {
      probeErrors.push('已合并 PR 查询失败(gh pr list --state merged)');
    }
    if (mergedPr) merged = true;
  }

  if (providerOk && githubRepo) {
    openPrCount = collectOpenPrNumbers({
      branchPulls: branchOpenPulls,
      commitPulls,
      githubRepo,
      head,
      headBranches,
      alreadyMerged: merged === true,
    }).size;
  }
  if (!providerOk && !opts.force) {
    reasons.push(`PR 查询通道不可用(provider=${provider},仅支持 GitHub),无法排除在途 PR,普通路径 fail-closed`);
  }
  if ((openPrCount ?? 0) > 0) {
    reasons.push(`分支仍有 ${openPrCount} 个 open PR,先关闭或合并再清理(--force 不豁免在途 PR)`);
  }
  if (merged === false && !opts.force) {
    reasons.push('HEAD 未并入基线,也没有覆盖本地 HEAD 的已合并 PR,删除会丢提交,普通路径拒删(丢弃请显式 --force)');
  }

  if (probeErrors.length > 0) {
    reasons.push(...probeErrors.map((e) => `探针失败: ${e}`));
  }

  const allow = reasons.length === 0;
  const verdict = {
    allow,
    mode: opts.force ? 'force' : 'normal',
    branch: branch ?? 'DETACHED',
    head,
    toplevel,
    commonDir,
    base: opts.base,
    baseSha,
    checks: { dirty, merged, mergedVia, mergedPr, locked, hasKeep, provider, providerOk, openPrCount },
    probeErrors,
    reasons,
  };

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(verdict, null, 2)}\n`);
  } else {
    console.log(`裁决: ${allow ? 'ALLOW' : 'REFUSE'}(${verdict.mode})  分支: ${verdict.branch} @ ${head.slice(0, 8)}`);
    for (const reason of reasons) console.log(`  - ${reason}`);
  }
  process.exit(allow ? 0 : 3);
}

if (isMain(import.meta.url)) {
  main();
}
