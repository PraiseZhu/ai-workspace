import { spawnSync } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { GIT_ENV } from './repo-worktrees.mjs';
import { spawnCommandSync } from './lib/spawn-command.mjs';
import { companyGitHost } from './lib/local-values.mjs';
import { inspectReadOnlySqliteMode, openReadOnlyNodeSqlite, sqliteReadOnlyLocation } from './lib/sqlite-readonly.mjs';

export function remoteIdentity(remote) {
  let host, slug;
  try {
    const u = new URL(remote);
    host = u.hostname;
    slug = u.pathname.replace(/^\//, '');
  } catch {
    const match = String(remote).match(/^(?:[^@/]+@)?([^:/]+):(.+)$/);
    if (!match) return null;
    [, host, slug] = match;
  }
  slug = slug.replace(/\.git\/?$/, '').replace(/\/$/, '');
  if (!/^[\w.-]+\/[\w./-]+$/.test(slug) || slug.includes('..')) return null;
  return { host, slug, provider: host === 'github.com' ? 'github' : /gitlab/.test(host) || host.includes(companyGitHost()) ? 'gitlab' : 'unknown' };
}

function request(bin, args, cwd) {
  const env = { ...GIT_ENV, GIT_TERMINAL_PROMPT: '0' };
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'PATH') delete env[key];
  }
  env.PATH = process.env.PATH ?? '';
  delete env.GH_REPO;
  delete env.GITLAB_PROJECT_ID;
  const p = spawnCommandSync(bin, args, { cwd, env, encoding: 'utf8', timeout: 30_000, maxBuffer: 16 * 1024 * 1024 });
  if (p.error || p.status !== 0) {
    const detail = String(p.stderr || p.error?.message || '').trim().split('\n').filter(Boolean).pop() || '';
    throw new Error(`无法查询 PR 合并状态，请检查本机 GitHub/GitLab CLI 连接${detail ? `（${detail.slice(0, 160)}）` : ''}`);
  }
  return JSON.parse(p.stdout);
}

// GitHub owns the fork relationship. Remote names and matching commit IDs alone
// do not establish that one repository is authoritative for another.
export function githubRemoteSlug(remote) {
  const slug = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i
    .exec(remote ?? '')?.[1]?.toLowerCase() ?? null;
  return slug && !slug.split('/').some((part) => part === '.' || part === '..') ? slug : null;
}

export function sweeperGhPath(home = homedir()) {
  const dir = join(home, '.local', 'share', 'sweeper-gh', 'bin');
  const names = process.platform === 'win32' ? ['gh.exe', 'gh.cmd', 'gh.bat', 'gh'] : ['gh'];
  for (const name of names) {
    const file = join(dir, name);
    try {
      accessSync(file, constants.X_OK);
      if (statSync(file).isFile()) return file;
    } catch { /* try next */ }
  }
  return null;
}

export function lookupGitHubForkParent(repoRoot, remote, { home } = {}) {
  const slug = githubRemoteSlug(remote);
  const gh = sweeperGhPath(home);
  if (!slug || !gh) return null;
  try {
    const repo = request(gh, ['api', '--hostname', 'github.com', `repos/${slug}`], repoRoot);
    if (repo?.full_name?.toLowerCase() !== slug || repo?.fork !== true) return null;
    return repo.parent?.full_name?.toLowerCase() ?? null;
  } catch { return null; }
}

function gitValue(cwd, args) {
  const env = { ...GIT_ENV, GIT_TERMINAL_PROMPT: '0' };
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'PATH') delete env[key];
  }
  env.PATH = process.env.PATH ?? '';
  const p = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-C', cwd, ...args], { env, encoding: 'utf8', timeout: 30_000 });
  if (p.error || p.status !== 0) return null;
  const value = String(p.stdout || '').trim();
  return value || null;
}

export function branchPushIdentity(repoRoot, originRemote, branch) {
  const remoteName = gitValue(repoRoot, ['config', '--get', `branch.${branch}.pushRemote`])
    || gitValue(repoRoot, ['config', '--get', 'remote.pushDefault']);
  const url = remoteName ? gitValue(repoRoot, ['remote', 'get-url', remoteName]) : null;
  return remoteIdentity(url || originRemote);
}

function headRepositorySlug(row) {
  if (typeof row.headRepository?.nameWithOwner === 'string' && row.headRepository.nameWithOwner) return row.headRepository.nameWithOwner;
  const owner = row.headRepositoryOwner?.login;
  const name = row.headRepository?.name;
  if (typeof owner === 'string' && owner && typeof name === 'string' && name) return `${owner}/${name}`;
  return null;
}

function matchesLocalBranchHead(row, branch, pushIdentity) {
  if (row.headRefName !== branch) return false;
  if (!row.isCrossRepository) return true;
  const slug = headRepositorySlug(row);
  return !!(slug && pushIdentity?.slug && slug === pushIdentity.slug);
}

export function listRecentMergedHeadBranches({ hours = 6, now = new Date(), cwd = process.cwd() } = {}) {
  if (!Number.isSafeInteger(hours) || hours < 1 || hours > 336) throw new Error('recent --hours 无效');
  const since = new Date(now.getTime() - hours * 3600 * 1000).toISOString();
  // 扫地僧走 GitHub App 安装令牌（#7）：令牌没有「当前用户」，作者要写明登录名；安装按账号分开，所以每个账号各查一次再合并。
  const author = process.env.LETHE_GH_AUTHOR || 'PraiseZhu';
  const owners = String(process.env.LETHE_GH_OWNERS || 'PraiseZhu,xindong,makecindy').split(',').map(s => s.trim()).filter(Boolean);
  const rows = [];
  for (const owner of owners) {
    const part = request('gh', ['search', 'prs', '--author', author, '--owner', owner, '--merged-at', `>=${since}`, '--json', 'repository,number,url', '--limit', '100'], cwd);
    if (!Array.isArray(part)) throw new Error(`无法查询最近已合并的 PR（${owner}）`);
    if (part.length >= 100) throw new Error(`最近已合并 PR 数量不完整（${owner}），暂缓收尾`);
    for (const row of part) if (!rows.some(r => r.repository?.nameWithOwner === row.repository?.nameWithOwner && r.number === row.number)) rows.push(row);
  }
  const names = new Set();
  for (const row of rows) {
    const slug = row.repository?.nameWithOwner;
    if (typeof slug !== 'string' || !slug || !Number.isInteger(row.number)) throw new Error('最近已合并 PR 查询结果不完整');
    const detail = request('gh', ['pr', 'view', String(row.number), '--repo', slug, '--json', 'number,headRefName,headRepository'], cwd);
    const pr = Array.isArray(detail) ? detail.find(item => item.number === row.number) : detail;
    if (!pr || typeof pr.headRefName !== 'string' || !pr.headRefName) throw new Error('最近已合并 PR 缺少 head 分支名');
    names.add(pr.headRefName);
  }
  return names;
}

export function lookupBranchPr(repoRoot, remote, branch) {
  const identity = remoteIdentity(remote);
  if (!identity || identity.provider === 'unknown') return { ok: false, reason: '仓库没有可识别的 PR/MR 查询通道' };
  try {
    let rows;
    if (identity.provider === 'github') {
      const pushIdentity = branchPushIdentity(repoRoot, remote, branch);
      // GraphQL 额度用完时不改走 REST 兜底（会把 REST 额度一起耗光）：查询失败就按查不到处理，分支保留（#7）。
      rows = request('gh', ['pr', 'list', '--repo', identity.slug, '--head', branch, '--state', 'all', '--limit', '100', '--json', 'number,state,headRefOid,headRefName,baseRefName,isCrossRepository,headRepository,headRepositoryOwner,mergedAt,url'], repoRoot);
      if (!Array.isArray(rows) || rows.length >= 100) throw new Error('该分支 PR 历史不完整，暂缓收尾');
      if (rows.some(r => !Number.isInteger(r.number) || !['OPEN', 'CLOSED', 'MERGED'].includes(r.state) || typeof r.headRefName !== 'string' || typeof r.isCrossRepository !== 'boolean')) throw new Error('PR 查询结果不完整');
      if (rows.some(r => r.isCrossRepository && !headRepositorySlug(r))) throw new Error('PR 查询结果不完整');
      rows = rows.filter(r => matchesLocalBranchHead(r, branch, pushIdentity));
      return { ok: true, open: rows.some(r => r.state === 'OPEN'), merged: rows.filter(r => r.state === 'MERGED' && /^[a-f0-9]{40,64}$/.test(r.headRefOid) && r.mergedAt).map(r => ({ number: r.number, head: r.headRefOid, mergedAt: r.mergedAt, base: r.baseRefName })),
        closed: rows.filter(r => r.state === 'CLOSED').map(r => ({ number: r.number, head: r.headRefOid ?? null })) };
    }
    rows = [];
    const project = encodeURIComponent(identity.slug);
    for (let page = 1; page <= 10; page++) {
      const part = request('glab', ['api', '--hostname', identity.host, `projects/${project}/merge_requests?scope=all&state=all&source_branch=${encodeURIComponent(branch)}&per_page=100&page=${page}`], repoRoot);
      if (!Array.isArray(part)) throw new Error('MR 查询结果不完整');
      rows.push(...part);
      if (part.length < 100) break;
      if (page === 10) throw new Error('该分支 MR 历史不完整，暂缓收尾');
    }
    if (rows.some(r => !Number.isInteger(r.iid) || !['opened', 'closed', 'merged', 'locked'].includes(r.state) || typeof r.source_branch !== 'string' || r.source_project_id == null || r.target_project_id == null)) throw new Error('MR 查询结果不完整');
    rows = rows.filter(r => r.source_branch === branch && r.source_project_id === r.target_project_id);
    return { ok: true, open: rows.some(r => ['opened', 'locked'].includes(r.state)), merged: rows.filter(r => r.state === 'merged' && /^[a-f0-9]{40,64}$/.test(r.sha) && r.merged_at).map(r => ({ number: r.iid, head: r.sha, mergedAt: r.merged_at, base: r.target_branch })),
      closed: rows.filter(r => r.state === 'closed').map(r => ({ number: r.iid, head: r.sha ?? null })) };
  } catch (error) {
    return { ok: false, reason: error.message };
  }
}

// 分支名或目录名里的 3–5 位编号（如 backup/1694-pre-rebase、vigil/pr-1599-wip、perf-pr1490-before）。
// 前面必须是分隔符或 pr，后面不能再接字母或数字，日期串、提交哈希片段（如 perf-201dd73ca）都不会被当成编号；
// 带分隔符的日期（backup-2026-11-09、2026.11）先整体去掉，年份不会被读成编号。
export function toNumberTokens(name) {
  const found = new Set();
  const text = String(name).replace(/(?:19|20)\d{2}[-_./]\d{1,2}(?:[-_./]\d{1,2})?/g, ' ');
  for (const m of text.matchAll(/(?:^|[^A-Za-z0-9]|pr)(\d{3,5})(?![0-9A-Za-z])/gi)) found.add(Number(m[1]));
  return [...found];
}

// Cindy 会话自带的工作树分支 cindy/<名>：找到用过这个工作树的会话，读它们记下的 PR。
// 只读数据库；会话还没归档时返回 live，交给调用方等待。
export function lookupSessionPrs(database, worktreeName, slug) {
  if (!/^[\w.-]+$/.test(worktreeName) || !/^[\w.-]+\/[\w.-]+$/.test(slug)) return { ok: true, sessions: 0, prs: [] };
  let immutable;
  try {
    ({ immutable } = inspectReadOnlySqliteMode(database));
  } catch {
    return { ok: false, reason: '本机会话记录读不到，暂缓收尾' };
  }
  const query = `SELECT s.id, s.status, r.owner || '/' || r.repo AS slug, r.pr_number AS number FROM sessions s
    LEFT JOIN session_pr_refs r ON r.session_id = s.id AND r.removed_at IS NULL
    WHERE s.worktree_path LIKE '%/.cindy-worktrees/${worktreeName}' OR s.worktree_path LIKE '%/.cindy-worktrees/${worktreeName}/'`;
  const cliLocation = sqliteReadOnlyLocation(database, immutable);
  const p = spawnSync('sqlite3', ['-readonly', '-json', cliLocation, query], { encoding: 'utf8', timeout: 30_000, maxBuffer: 16 * 1024 * 1024 });
  let rows;
  if (p.error?.code === 'ENOENT') {
    let handle;
    try {
      handle = openReadOnlyNodeSqlite(database, { immutable, timeout: 3000 });
      rows = handle.prepare(query).all().map((row) => ({ ...row }));
    } catch {
      return { ok: false, reason: '本机会话记录读不到，暂缓收尾' };
    } finally {
      try { handle?.close(); } catch { /* ignore */ }
    }
  } else {
    if (p.error || p.status !== 0) return { ok: false, reason: '本机会话记录读不到，暂缓收尾' };
    rows = p.stdout.trim() ? JSON.parse(p.stdout) : [];
  }
  const sessions = new Set(rows.map(r => r.id));
  const live = rows.some(r => !['archived', 'deleted'].includes(r.status));
  const prs = [...new Set(rows.filter(r => r.slug?.toLowerCase() === slug.toLowerCase() && Number.isInteger(r.number)).map(r => r.number))];
  return { ok: true, sessions: sessions.size, live, prs };
}

export function readGitHubNumberedPrState(item, number) {
  if (item?.number !== number || !item.pull_request) return 'UNKNOWN';
  return item.pull_request.merged_at ? 'MERGED' : String(item.state).toUpperCase();
}

// 编号是 PR 就按这个 PR 判；是 issue 就找引用它、而且分支名带同一编号的同仓 PR。
export function lookupNumberPrs(repoRoot, remote, number) {
  const identity = remoteIdentity(remote);
  if (!identity || identity.provider !== 'github') return { ok: false, reason: '仓库没有可识别的编号查询通道' };
  try {
    let item;
    try { item = request('gh', ['api', `repos/${identity.slug}/issues/${number}`], repoRoot); } catch (error) {
      if (/HTTP 404|Not Found/i.test(error.message)) return { ok: true, kind: 'none', prs: [] };
      throw error;
    }
    if (!item || item.number !== number) throw new Error('编号查询结果不完整');
    if (item.pull_request) return { ok: true, kind: 'pr', prs: [{ number, state: readGitHubNumberedPrState(item, number) }] };
    const events = request('gh', ['api', `repos/${identity.slug}/issues/${number}/timeline?per_page=100`], repoRoot);
    if (!Array.isArray(events) || events.length >= 100) throw new Error('issue 关联记录不完整，暂缓收尾');
    const linked = new Set(events.filter(e => e?.event === 'cross-referenced' && e.source?.issue?.pull_request
      && String(e.source.issue.repository_url ?? '').endsWith(`/repos/${identity.slug}`)).map(e => e.source.issue.number));
    const prs = [];
    for (const n of linked) {
      const pr = request('gh', ['api', `repos/${identity.slug}/pulls/${n}`], repoRoot);
      if (!pr || pr.number !== n || typeof pr.head?.ref !== 'string') throw new Error('关联 PR 查询结果不完整');
      if (!toNumberTokens(pr.head.ref).includes(number)) continue;
      prs.push({ number: n, state: pr.merged_at ? 'MERGED' : String(pr.state).toUpperCase() });
    }
    return { ok: true, kind: 'issue', prs };
  } catch (error) {
    return { ok: false, reason: error.message };
  }
}

export function lookupCommitPr(repoRoot, remote, head) {
  const identity = remoteIdentity(remote);
  if (!identity || identity.provider !== 'github') return { ok: false, reason: '临时检出缺少可核实的 PR 关联' };
  try {
    let rows;
    try { rows = request('gh', ['api', `repos/${identity.slug}/commits/${head}/pulls?per_page=100`], repoRoot); } catch (error) {
      // HTTP 422「No commit found for SHA」：提交只在本地、GitHub 上没有，也就没有关联 PR，不算查询失败。
      if (/No commit found for SHA/i.test(error.message)) return { ok: true, open: false, merged: [], prs: [], notOnRemote: true };
      throw error;
    }
    if (!Array.isArray(rows) || rows.length >= 100 || rows.some(r => !Number.isInteger(r.number) || !r.head?.sha || !r.base?.repo?.full_name)) throw new Error('临时检出的 PR 关联不完整');
    const local = rows.filter(r => r.head?.repo?.full_name === identity.slug && r.base.repo.full_name === identity.slug);
    // prs 带上每个关联 PR 的 head 分支名和 head 提交：调用方据此区分「本分支的 PR」和「碰巧包含这个提交的别的 PR」。
    const prs = local.map(r => ({ number: r.number, state: r.merged_at ? 'MERGED' : String(r.state).toUpperCase(), headRef: r.head.ref ?? null, headSha: r.head.sha, mergedAt: r.merged_at ?? null, base: r.base.ref }));
    return { ok: true, open: local.some(r => r.state === 'open'), merged: local.filter(r => r.merged_at && r.head.sha === head).map(r => ({ number: r.number, head: r.head.sha, mergedAt: r.merged_at, base: r.base.ref })), prs };
  } catch (error) { return { ok: false, reason: error.message }; }
}
