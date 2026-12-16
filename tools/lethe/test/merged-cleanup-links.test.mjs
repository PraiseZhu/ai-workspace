// 2026-11-09 用户定的收尾范围：PR 合并或关闭后，相关本地分支和工作树都清；
// 没有 PR 的临时工作树不存备份直接删；恢复材料只留 30 天。这里逐条验证这些规则和它们的保护边界。
import { afterAll, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { listArchivedSessionBranches, listArchivedSessionCleanups, pruneRecoveryMaterials, runCleanup } from '../scripts/merged-cleanup.mjs';
import { toNumberTokens } from '../scripts/cleanup-provider.mjs';
import { listTerminalSessionWorktreePaths, lookupSessionBranchOwnership, toAcceptedBundles } from '../scripts/session-evidence.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/merged-cleanup.mjs', import.meta.url));
const RECOVERY_SCRIPT = fileURLToPath(new URL('../scripts/cleanup-recovery.mjs', import.meta.url));
const SLUG = 'test/cleanup-fixture';
const roots = [];
afterAll(() => roots.forEach(p => rmSync(p, { recursive: true, force: true })));
const git = (cwd, args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
const branches = repo => git(repo, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']).split('\n').filter(Boolean);
const DAY = 24 * 3600 * 1000;

function execSql(db, sql) {
  const handle = new DatabaseSync(db);
  try { handle.exec(sql); } finally { handle.close(); }
}

// helpers

// 仓库带一个本地裸仓当 origin，refs/remotes/origin/main 真实存在；PR 查询全部走假 gh 的路由表。
function fixture() {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'lethe-links-'))); roots.push(tmp);
  const origin = join(tmp, 'origin.git');
  execFileSync('git', ['init', '--bare', '-b', 'main', origin]);
  const repo = join(tmp, 'Project Fixture'); mkdirSync(repo);
  git(repo, ['init', '-b', 'main']); git(repo, ['config', 'user.name', 'fixture']); git(repo, ['config', 'user.email', 'fixture@invalid.test']);
  writeFileSync(join(repo, 'a.txt'), 'initial\n'); git(repo, ['add', '.']); git(repo, ['commit', '-m', 'initial']);
  git(repo, ['remote', 'add', 'origin', origin]); git(repo, ['push', '-q', '-u', 'origin', 'main']);
  git(repo, ['remote', 'set-url', 'origin', `https://github.com/${SLUG}.git`]);
  git(repo, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main']);
  const bin = join(tmp, 'bin'); mkdirSync(bin);
  const routes = join(tmp, 'routes.json'); writeFileSync(routes, '{}');
  const ghScript = join(bin, 'gh');
  writeFileSync(ghScript, `#!${process.execPath}
const fs = require('node:fs');
const routes = JSON.parse(fs.readFileSync(${JSON.stringify(routes)}, 'utf8'));
const args = process.argv.slice(2);
const key = args[0] === 'pr' && args[1] === 'list' ? 'pr list ' + args[args.indexOf('--head') + 1] : args.slice(0, 2).join(' ');
if (!(key in routes)) { process.stderr.write('gh: Not Found (HTTP 404)\\n'); process.exit(1); }
let value = routes[key];
if (value && Array.isArray(value.__seq)) {
  const counter = ${JSON.stringify(routes)} + '.' + Buffer.from(key).toString('hex').slice(0, 120);
  const n = fs.existsSync(counter) ? Number(fs.readFileSync(counter, 'utf8')) : 0;
  fs.writeFileSync(counter, String(n + 1));
  value = value.__seq[Math.min(n, value.__seq.length - 1)];
}
process.stdout.write(JSON.stringify(value));
`);
  chmodSync(ghScript, 0o755);
  if (process.platform === 'win32') {
    writeFileSync(join(bin, 'gh.cmd'), `@echo off\r\n"${process.execPath}" "${ghScript}" %*\r\n`);
  }
  const config = { version: 2, scanRoots: [repo], scanDepth: 1, statePath: join(tmp, 'recycle', 'runtime', 'state.json'), recoveryRoot: join(tmp, 'recycle', 'recovery'),
    retentionRoots: [], maxRecoveryBytes: 64 * 1024 * 1024, maxActions: 20, maxRunMs: 120000, protectedBranches: ['main', 'master'], testMode: true, mergedHeadEvidence: true, scratchIdleHours: 24,
    sessionEvidence: { testSnapshot: { hostProtocol: 'test', references: [], livePaths: [] } } };
  return { tmp, repo, bin, routes, config };
}
const setRoutes = (f, table) => writeFileSync(f.routes, JSON.stringify(table));
const prRow = (number, state, head, name) => ({ number, state, headRefOid: head, headRefName: name, baseRefName: 'main', isCrossRepository: false, mergedAt: state === 'MERGED' ? '2026-11-08T12:00:00Z' : null });
function commitOn(f, branch, file = 'b.txt') {
  git(f.repo, ['switch', '-q', '-c', branch]); writeFileSync(join(f.repo, file), `${branch}\n`); git(f.repo, ['add', '.']); git(f.repo, ['commit', '-q', '-m', branch]);
  const head = git(f.repo, ['rev-parse', 'HEAD']); git(f.repo, ['switch', '-q', 'main']);
  return head;
}
function worktreeOn(f, branch, name) {
  const wt = join(f.repo, '.worktrees', name); git(f.repo, ['worktree', 'add', '-q', '-b', branch, wt]);
  writeFileSync(join(wt, 'c.txt'), `${branch}\n`); git(wt, ['add', '.']); git(wt, ['commit', '-q', '-m', branch]);
  return { wt, head: git(wt, ['rev-parse', 'HEAD']) };
}
function scratchOn(f, rel, { ageMs = 2 * DAY, dirty = true } = {}) {
  const wt = join(f.repo, rel); mkdirSync(dirname(wt), { recursive: true });
  git(f.repo, ['worktree', 'add', '-q', '--detach', wt, 'main']);
  if (dirty) writeFileSync(join(wt, 'perf-result.json'), '{"ms":12}\n');
  age(wt, ageMs);
  return wt;
}
function age(wt, ageMs) {
  const past = new Date(Date.now() - ageMs);
  const gitDir = git(wt, ['rev-parse', '--absolute-git-dir']);
  for (const file of [join(wt, 'perf-result.json'), join(gitDir, 'index'), join(gitDir, 'HEAD'), join(gitDir, 'logs', 'HEAD'), wt]) if (existsSync(file)) utimesSync(file, past, past);
}
async function withGh(f, action) {
  const oldPath = process.env.PATH, oldEnv = process.env.NODE_ENV;
  process.env.PATH = `${f.bin}${delimiter}${oldPath}`; process.env.NODE_ENV = 'test';
  try { return await action(); } finally { process.env.PATH = oldPath; process.env.NODE_ENV = oldEnv; }
}
const rowFor = (report, match) => report.rows.find(r => (r.branch || r.paths.join(' ')).includes(match));

// merged-cleanup 的工作树删除与恢复包落盘依赖 POSIX lsof 与 POSIX 0o700/0o600 权限检查；
// Windows 生产端不跑 merged-cleanup apply（由 lethe-agent 接管），生产代码在 Windows 上对这两步明确 fail-closed 拒绝。
const posixApplyIt = it.skipIf(process.platform === 'win32');

describe('PR links beyond the local tip', () => {
  posixApplyIt('a closed (unmerged) PR on the same branch name removes the branch and worktree, keeping a recovery copy', async () => {
    const f = fixture();
    const { wt, head } = worktreeOn(f, 'feature/closed', 'closed');
    setRoutes(f, { 'pr list feature/closed': [prRow(7, 'CLOSED', head, 'feature/closed')] });
    await withGh(f, async () => {
      const result = await runCleanup(f.config, { apply: true });
      expect(rowFor(result, 'feature/closed').outcome, result.text).toBe('removed');
      expect(existsSync(wt)).toBe(false);
      expect(branches(f.repo)).toEqual(['main']);
      expect(readdirSync(f.config.recoveryRoot).length).toBeGreaterThan(0);
    });
  });
  posixApplyIt('a merged PR on the same name no longer needs the local tip to equal the PR head', async () => {
    const f = fixture();
    const head = commitOn(f, 'feature/after-merge');
    setRoutes(f, { 'pr list feature/after-merge': [prRow(8, 'MERGED', 'a'.repeat(40), 'feature/after-merge')] });
    await withGh(f, async () => {
      const result = await runCleanup(f.config, { apply: true });
      expect(rowFor(result, 'feature/after-merge').outcome, result.text).toBe('removed');
      expect(branches(f.repo)).toEqual(['main']);
      expect(head).toMatch(/^[a-f0-9]{40}$/);
    });
  });
  posixApplyIt('a local branch tracking a differently named remote branch is judged by the remote name', async () => {
    const f = fixture();
    const head = commitOn(f, 'keel/run-1');
    const origin = join(f.tmp, 'origin.git');
    git(f.repo, ['push', '-q', origin, 'keel/run-1:fix/1745-gate']);
    git(f.repo, ['update-ref', 'refs/remotes/origin/fix/1745-gate', head]);
    git(f.repo, ['config', 'branch.keel/run-1.remote', 'origin']); git(f.repo, ['config', 'branch.keel/run-1.merge', 'refs/heads/fix/1745-gate']);
    // PR 合并后远端分支被删：跟踪配置还在，远端引用已经没了。
    git(f.repo, ['update-ref', '-d', 'refs/remotes/origin/fix/1745-gate']);
    setRoutes(f, { 'pr list keel/run-1': [], 'pr list fix/1745-gate': [prRow(1755, 'MERGED', head, 'fix/1745-gate')] });
    await withGh(f, async () => {
      const result = await runCleanup(f.config, { apply: true });
      const row = rowFor(result, 'keel/run-1');
      expect(row.outcome, result.text).toBe('removed');
      expect(row.pr).toMatchObject({ number: 1755, via: 'upstream' });
    });
  });
  posixApplyIt('a PR number in the branch name links to that PR', async () => {
    const f = fixture();
    commitOn(f, 'vigil/pr-1599-wip');
    setRoutes(f, { 'pr list vigil/pr-1599-wip': [], [`api repos/${SLUG}/issues/1599`]: { number: 1599, state: 'closed', pull_request: { merged_at: '2026-11-05T21:16:05Z' } } });
    await withGh(f, async () => {
      const result = await runCleanup(f.config, { apply: true });
      expect(rowFor(result, 'vigil/pr-1599-wip').outcome, result.text).toBe('removed');
      expect(branches(f.repo)).toEqual(['main']);
    });
  });
  posixApplyIt('an issue number links only to PRs whose branch carries the same number, and an open one keeps it', async () => {
    const f = fixture();
    commitOn(f, 'backup/1694-pre-rebase');
    const cross = n => ({ event: 'cross-referenced', source: { issue: { number: n, pull_request: {}, repository_url: `https://api.github.com/repos/${SLUG}` } } });
    const base = {
      'pr list backup/1694-pre-rebase': [],
      [`api repos/${SLUG}/issues/1694`]: { number: 1694, state: 'open' },
      [`api repos/${SLUG}/issues/1694/timeline?per_page=100`]: [cross(1999), cross(1833)],
      [`api repos/${SLUG}/pulls/1999`]: { number: 1999, state: 'closed', merged_at: '2026-11-08T08:45:29Z', head: { ref: 'feat/1694-chat', sha: 'b'.repeat(40) } },
      [`api repos/${SLUG}/pulls/1833`]: { number: 1833, state: 'open', merged_at: null, head: { ref: 'feat/unrelated', sha: 'c'.repeat(40) } },
    };
    setRoutes(f, base);
    await withGh(f, async () => {
      const preview = await runCleanup(f.config);
      expect(rowFor(preview, 'backup/1694').outcome, preview.text).toBe('eligible');
      expect(rowFor(preview, 'backup/1694').pr).toMatchObject({ number: 1999, state: 'MERGED', via: 'number' });
    });
    setRoutes(f, { ...base, [`api repos/${SLUG}/issues/1694/timeline?per_page=100`]: [cross(1999), cross(2000)],
      [`api repos/${SLUG}/pulls/2000`]: { number: 2000, state: 'open', merged_at: null, head: { ref: 'fix/1694-followup', sha: 'd'.repeat(40) } } });
    await withGh(f, async () => {
      const result = await runCleanup(f.config, { apply: true });
      const row = rowFor(result, 'backup/1694');
      expect(row.outcome).toBe('waiting'); expect(row.reason).toContain('#2000');
      expect(branches(f.repo)).toContain('backup/1694-pre-rebase');
    });
  });
  it('a closed PR on the local name does not win over an open PR on the tracked remote name', async () => {
    const f = fixture();
    const head = commitOn(f, 'keel/run-2');
    git(f.repo, ['config', 'branch.keel/run-2.remote', 'origin']); git(f.repo, ['config', 'branch.keel/run-2.merge', 'refs/heads/fix/1800-live']);
    setRoutes(f, { 'pr list keel/run-2': [prRow(1799, 'CLOSED', head, 'keel/run-2')], 'pr list fix/1800-live': [prRow(1800, 'OPEN', head, 'fix/1800-live')] });
    await withGh(f, async () => {
      const result = await runCleanup(f.config, { apply: true });
      expect(rowFor(result, 'keel/run-2')).toMatchObject({ outcome: 'waiting', reason: 'PR 尚未合并' });
      expect(branches(f.repo)).toContain('keel/run-2');
    });
  });
  it('a branch or worktree named keep is never touched, and a branch with no PR stays and is counted', async () => {
    const f = fixture();
    commitOn(f, 'keep/pr-1940-pending', 'k.txt');
    commitOn(f, 'round-extra-local', 'r.txt');
    const keptWorktree = scratchOn(f, '.worktrees/perf-keep');
    setRoutes(f, { 'pr list keep/pr-1940-pending': [prRow(1940, 'MERGED', 'e'.repeat(40), 'keep/pr-1940-pending')], 'pr list round-extra-local': [] });
    await withGh(f, async () => {
      const result = await runCleanup(f.config, { apply: true });
      expect(rowFor(result, 'keep/pr-1940').outcome).toBe('protected');
      expect(rowFor(result, 'perf-keep')).toMatchObject({ outcome: 'protected', reason: '名字里写了 keep，保留' });
      expect(existsSync(keptWorktree)).toBe(true);
      expect(rowFor(result, 'round-extra-local')).toMatchObject({ outcome: 'waiting', reason: '没有关联的 PR' });
      expect(result.text).toContain('1 个本地分支找不到对应的 PR');
      expect(branches(f.repo)).toEqual(['keep/pr-1940-pending', 'main', 'round-extra-local']);
    });
  });
});

describe('Cindy session worktree branches', () => {
  function sessionDb(f, rows, file = 'cindy-test.db') {
    const db = join(f.tmp, file);
    const q = (v) => v == null ? 'NULL' : `'${String(v).replaceAll("'", "''")}'`;
    const sql = [
      'CREATE TABLE sessions (id TEXT, status TEXT, source TEXT, working_dir TEXT, worktree_path TEXT, remote_host_id TEXT);',
      'CREATE TABLE session_pr_refs (session_id TEXT, owner TEXT, repo TEXT, pr_number INTEGER, removed_at INTEGER);',
      ...rows.flatMap(r => [
        `INSERT INTO sessions VALUES (${q(r.id)}, ${q(r.status)}, 'desktop', NULL, ${q(join(f.repo, '.cindy-worktrees', r.name))}, NULL);`,
        ...(r.pr ? [`INSERT INTO session_pr_refs VALUES (${q(r.id)}, 'test', 'cleanup-fixture', ${r.pr}, NULL);`] : []),
      ]),
    ].join('\n');
    execSql(db, sql);
    f.config.sessionPrDatabase = db;
    return db;
  }
  posixApplyIt('an orphan cindy/<name> branch whose archived session recorded a merged PR is removed', async () => {
    const f = fixture();
    commitOn(f, 'cindy/humble-mclean');
    commitOn(f, 'cindy/still-open', 'o.txt');
    sessionDb(f, [{ id: 's1', status: 'archived', name: 'humble-mclean', pr: 1945 }, { id: 's2', status: 'active', name: 'still-open', pr: 1946 }]);
    setRoutes(f, { 'pr list cindy/humble-mclean': [], 'pr list cindy/still-open': [], [`api repos/${SLUG}/issues/1945`]: { number: 1945, state: 'closed', pull_request: { merged_at: '2026-11-07T10:00:00Z' } } });
    await withGh(f, async () => {
      const result = await runCleanup(f.config, { apply: true });
      expect(rowFor(result, 'cindy/humble-mclean')).toMatchObject({ outcome: 'removed', pr: { number: 1945, via: 'session' } });
      expect(rowFor(result, 'cindy/still-open')).toMatchObject({ outcome: 'waiting', reason: '用过这个工作树的会话还没归档' });
      expect(branches(f.repo)).toEqual(['cindy/still-open', 'main']);
    });
  });

  // lethe#9：国际版电脑上，换版前的会话只记在停写的旧库里，换版后的记在新库里。
  posixApplyIt('session PR links are looked up across every Cindy profile database', async () => {
    const f = fixture();
    commitOn(f, 'cindy/before-switch');
    commitOn(f, 'cindy/after-switch', 'a.txt');
    commitOn(f, 'cindy/still-open', 'o.txt');
    const legacy = sessionDb(f, [{ id: 's1', status: 'archived', name: 'before-switch', pr: 1945 }, { id: 's3', status: 'archived', name: 'still-open', pr: 1947 }], 'cindy-legacy.db');
    const global = sessionDb(f, [{ id: 's2', status: 'archived', name: 'after-switch', pr: 1946 }, { id: 's4', status: 'active', name: 'still-open', pr: 1947 }], 'cindy-global.db');
    f.config.sessionPrDatabase = [global, legacy];
    const merged = n => ({ number: n, state: 'closed', pull_request: { merged_at: '2026-11-07T10:00:00Z' } });
    setRoutes(f, { 'pr list cindy/before-switch': [], 'pr list cindy/after-switch': [], 'pr list cindy/still-open': [],
      [`api repos/${SLUG}/issues/1945`]: merged(1945), [`api repos/${SLUG}/issues/1946`]: merged(1946), [`api repos/${SLUG}/issues/1947`]: merged(1947) });
    await withGh(f, async () => {
      const result = await runCleanup(f.config, { apply: true });
      expect(rowFor(result, 'cindy/before-switch')).toMatchObject({ outcome: 'removed', pr: { number: 1945, via: 'session' } });
      expect(rowFor(result, 'cindy/after-switch')).toMatchObject({ outcome: 'removed', pr: { number: 1946, via: 'session' } });
      expect(rowFor(result, 'cindy/still-open')).toMatchObject({ outcome: 'waiting', reason: '用过这个工作树的会话还没归档' });
      expect(branches(f.repo)).toEqual(['cindy/still-open', 'main']);
    });
  });

  it('an unreadable profile database keeps session-linked branches', async () => {
    const f = fixture();
    commitOn(f, 'cindy/before-switch');
    const good = sessionDb(f, [{ id: 's1', status: 'archived', name: 'before-switch', pr: 1945 }], 'cindy-good.db');
    const broken = join(f.tmp, 'cindy-broken.db');
    writeFileSync(broken, 'not a database');
    f.config.sessionPrDatabase = [good, broken];
    setRoutes(f, { 'pr list cindy/before-switch': [], [`api repos/${SLUG}/issues/1945`]: { number: 1945, state: 'closed', pull_request: { merged_at: '2026-11-07T10:00:00Z' } } });
    await withGh(f, async () => {
      const result = await runCleanup(f.config, { apply: true });
      expect(rowFor(result, 'cindy/before-switch').outcome).not.toBe('removed');
      expect(branches(f.repo)).toContain('cindy/before-switch');
    });
  });
});

describe('scratch worktrees without a PR', () => {
  posixApplyIt('an idle detached worktree on main is removed without a recovery copy', async () => {
    const f = fixture();
    const wt = scratchOn(f, '.worktrees/perf-19bacca21');
    const head = git(wt, ['rev-parse', 'HEAD']);
    setRoutes(f, { [`api repos/${SLUG}/commits/${head}/pulls?per_page=100`]: [] });
    await withGh(f, async () => {
      const result = await runCleanup(f.config, { apply: true });
      expect(rowFor(result, 'perf-19bacca21').outcome, result.text).toBe('removed');
      expect(existsSync(wt)).toBe(false);
      expect(existsSync(f.config.recoveryRoot) ? readdirSync(f.config.recoveryRoot) : []).toEqual([]);
      expect(result.text).toContain('没有 PR 的临时工作树');
    });
  });
  it('an open PR that appears between the scan and the delete keeps the scratch worktree', async () => {
    const f = fixture();
    const wt = scratchOn(f, '.worktrees/perf-late');
    const head = git(wt, ['rev-parse', 'HEAD']);
    const late = { number: 2100, state: 'open', merged_at: null, head: { sha: head, repo: { full_name: SLUG } }, base: { ref: 'main', repo: { full_name: SLUG } } };
    setRoutes(f, { [`api repos/${SLUG}/commits/${head}/pulls?per_page=100`]: { __seq: [[], [late]] } });
    await withGh(f, async () => {
      const result = await runCleanup(f.config, { apply: true });
      expect(rowFor(result, 'perf-late')).toMatchObject({ outcome: 'blocked', reason: '临时工作树出现了关联 PR 或状态无法核实，稍后自动重查' });
      expect(existsSync(wt)).toBe(true);
    });
  });
  it('keeps scratch worktrees that are recent, carry extra commits, belong to automation, or sit under a lock', async () => {
    const f = fixture();
    const recent = scratchOn(f, '.worktrees/test/recent', { ageMs: 3600 * 1000 });
    const extra = scratchOn(f, '.worktrees/test/extra');
    writeFileSync(join(extra, 'x.txt'), 'x\n'); git(extra, ['add', '.']); git(extra, ['commit', '-q', '-m', 'local only']); age(extra, 2 * DAY);
    const automation = scratchOn(f, '_ops/watcher/state/baseline-worktrees/abc');
    const runtime = scratchOn(f, '.worktrees/lifeline-runtime');
    git(f.repo, ['worktree', 'lock', runtime]);
    const child = scratchOn(f, '.worktrees/lifeline-runtime/.worktrees/patrol-a');
    const table = {};
    for (const wt of [recent, extra, automation, runtime, child]) table[`api repos/${SLUG}/commits/${git(wt, ['rev-parse', 'HEAD'])}/pulls?per_page=100`] = [];
    setRoutes(f, table);
    await withGh(f, async () => {
      const result = await runCleanup(f.config, { apply: true });
      expect(rowFor(result, 'test/recent')).toMatchObject({ outcome: 'waiting', reason: '临时工作树 24 小时内有改动' });
      expect(rowFor(result, 'test/extra')).toMatchObject({ outcome: 'waiting', reason: '有默认分支之外的提交，也没有关联的 PR' });
      expect(rowFor(result, 'baseline-worktrees/abc')).toMatchObject({ outcome: 'protected', reason: '自动化运行目录里的工作树，保留' });
      expect(rowFor(result, 'patrol-a')).toMatchObject({ outcome: 'protected', reason: '上锁目录里的工作树，保留' });
      for (const wt of [recent, extra, automation, runtime, child]) expect(existsSync(wt)).toBe(true);
    });
  });
});

describe('recovery retention and housekeeping', () => {
  it('drops recovery material older than the retention window unless an unfinished record still needs it', () => {
    const f = fixture();
    const sibling = join(dirname(f.config.recoveryRoot), 'session-cleanup');
    const config = { ...f.config, recoveryRetentionDays: 30, retentionRoots: [sibling] };
    const make = (root, name, ageDays) => { const p = join(root, name); mkdirSync(p, { recursive: true }); writeFileSync(join(p, 'receipt.json'), '{}'); const t = new Date(Date.now() - ageDays * DAY); utimesSync(join(p, 'receipt.json'), t, t); utimesSync(p, t, t); return p; };
    const old = make(config.recoveryRoot, 'old', 40), fresh = make(config.recoveryRoot, 'fresh', 3), pending = make(config.recoveryRoot, 'pending', 40), oldSibling = make(sibling, '20261001-000000', 40);
    const state = { resources: { a: { phase: 'preserved', recovery: [join(pending, 'receipt.json')] }, b: { phase: 'removed', recovery: [join(old, 'receipt.json')] } } };
    const deep = make(config.recoveryRoot, 'deep', 40);
    mkdirSync(join(deep, 'a', 'b'), { recursive: true }); writeFileSync(join(deep, 'a', 'b', 'new.json'), '{}');
    for (const p of [join(deep, 'a', 'b'), join(deep, 'a'), deep]) { const t = new Date(Date.now() - 40 * DAY); utimesSync(p, t, t); }
    expect(pruneRecoveryMaterials(config, state)).toBe(2);
    expect(existsSync(old)).toBe(false); expect(existsSync(oldSibling)).toBe(false);
    expect(existsSync(fresh)).toBe(true); expect(existsSync(pending)).toBe(true); expect(existsSync(deep)).toBe(true);
  });
  it('does not follow a retention root that has been replaced by a link to somewhere else', () => {
    const f = fixture();
    const outside = join(f.tmp, 'elsewhere'); mkdirSync(join(outside, 'precious'), { recursive: true });
    const t = new Date(Date.now() - 90 * DAY); utimesSync(join(outside, 'precious'), t, t);
    const linked = join(dirname(f.config.recoveryRoot), 'keel-branches');
    mkdirSync(dirname(linked), { recursive: true }); symlinkSync(outside, linked);
    expect(pruneRecoveryMaterials({ ...f.config, recoveryRetentionDays: 30, retentionRoots: [linked] }, { resources: {} })).toBe(0);
    expect(existsSync(join(outside, 'precious'))).toBe(true);
  });
  it('a run that finds another round holding the lock steps aside without failing', () => {
    const f = fixture();
    const config = { ...f.config };
    const configPath = join(f.tmp, 'cleanup.config.json'); writeFileSync(configPath, JSON.stringify(config));
    mkdirSync(dirname(config.statePath), { recursive: true });
    writeFileSync(`${config.statePath}.lock`, JSON.stringify({ version: 2, pid: process.pid, nonce: 'held-by-test' }));
    const result = spawnSync(process.execPath, [SCRIPT, 'run', '--force', '--config', configPath], { encoding: 'utf8', env: { ...process.env, HOME: f.tmp, USERPROFILE: f.tmp, PATH: `${f.bin}${delimiter}${process.env.PATH}`, NODE_ENV: 'test' } });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('另一轮清理正在进行，本轮跳过');
  });
  it('reads PR numbers out of names without mistaking dates or hashes', () => {
    expect(toNumberTokens('vigil/pr-1599-wip2')).toEqual([1599]);
    expect(toNumberTokens('watch-pr1713-local-fixes')).toEqual([1713]);
    expect(toNumberTokens('backup/1694-pre-rebase-e7eadeefa')).toEqual([1694]);
    expect(toNumberTokens('test/perf-pr1490-before-ec6cf72f4')).toEqual([1490]);
    expect(toNumberTokens('keel/keel-run-20261104063148-bcfd')).toEqual([]);
    expect(toNumberTokens('cindy-sync-backup-20261022-153807')).toEqual([]);
    expect(toNumberTokens('lifeline-v3-runtime-b741988b06e4')).toEqual([]);
    expect(toNumberTokens('chore/1362-sync-main-into-canvas-s2-9')).toEqual([1362]);
    expect(toNumberTokens('.worktrees/perf-201dd73ca')).toEqual([]);
    expect(toNumberTokens('.worktrees/merge-gate-1687')).toEqual([1687]);
    expect(toNumberTokens('backup-2026-11-09')).toEqual([]);
    expect(toNumberTokens('snap_2026.11')).toEqual([]);
  });
  it('accepts locally recorded Cindy bundle hashes in either list form', () => {
    const h = 'f'.repeat(64);
    expect(toAcceptedBundles(JSON.stringify([h, { hash: h.replace(/f/g, 'e'), version: '0.1.130' }, { hash: 'bad' }]))).toEqual([h, 'e'.repeat(64)]);
    expect(() => toAcceptedBundles('{}')).toThrow('认可名单应为数组');
  });
});

describe('archived session branches without a PR (#26)', () => {
  const sqlQuote = (v) => v == null ? 'NULL' : `'${String(v).replaceAll("'", "''")}'`;
  function richSessionDb(f, rows, file = 'cindy-archived.db') {
    const db = join(f.tmp, file);
    const sql = [
      'CREATE TABLE sessions (id TEXT, status TEXT, source TEXT, working_dir TEXT, worktree_path TEXT, parent_session_id TEXT, remote_host_id TEXT, extra_dirs TEXT, writable_dirs TEXT);',
      'CREATE TABLE session_pr_refs (session_id TEXT, owner TEXT, repo TEXT, pr_number INTEGER, removed_at INTEGER);',
      ...rows.flatMap(r => [
        `INSERT INTO sessions VALUES (${sqlQuote(r.id)}, ${sqlQuote(r.status)}, ${sqlQuote(r.source ?? 'desktop')}, ${sqlQuote(r.workingDir ?? null)}, ${sqlQuote(r.worktreePath ?? null)}, ${sqlQuote(r.parentSessionId ?? null)}, ${sqlQuote(r.remoteHostId ?? null)}, ${sqlQuote(r.extraDirs ? JSON.stringify(r.extraDirs) : '[]')}, ${sqlQuote(r.writableDirs ? JSON.stringify(r.writableDirs) : '[]')});`,
        ...(r.pr ? [`INSERT INTO session_pr_refs VALUES (${sqlQuote(r.id)}, 'test', 'cleanup-fixture', ${r.pr}, NULL);`] : []),
      ]),
    ].join('\n');
    execSql(db, sql);
    f.config.sessionPrDatabase = db;
    return db;
  }

  posixApplyIt('SC1: deletes branch and clean residual worktree of an archived/deleted session with no PR and no unique commits without saving recovery', async () => {
    const f = fixture();
    // 1) worktree already reclaimed by Cindy (branch-only at main)
    git(f.repo, ['branch', 'cindy/noble-borg', 'main']);
    git(f.repo, ['branch', 'cindy/deleted-sess', 'main']);
    // 2) clean residual worktree at main (even with ignored regenerable node_modules)
    const wt = join(f.repo, '.cindy-worktrees', 'silly-knuth');
    git(f.repo, ['worktree', 'add', '-q', '-b', 'cindy/silly-knuth', wt, 'main']);
    writeFileSync(join(f.repo, '.gitignore'), 'node_modules/\n');
    git(f.repo, ['add', '.gitignore']); git(f.repo, ['commit', '-q', '-m', 'ignore node_modules']);
    git(f.repo, ['push', '-q', join(f.tmp, 'origin.git'), 'main']);
    git(f.repo, ['update-ref', 'refs/remotes/origin/main', git(f.repo, ['rev-parse', 'main'])]);
    git(wt, ['merge', '-q', '--ff-only', 'main']);
    mkdirSync(join(wt, 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(wt, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n');

    richSessionDb(f, [
      { id: 's-borg', status: 'archived', worktreePath: join(f.repo, '.cindy-worktrees', 'noble-borg') },
      { id: 's-del', status: 'deleted', worktreePath: join(f.repo, '.cindy-worktrees', 'deleted-sess') },
      { id: 's-knuth', status: 'archived', worktreePath: wt, workingDir: wt },
    ]);
    f.config.sessionEvidence = {
      testSnapshot: {
        hostProtocol: 'test',
        references: [{ id: 's-knuth', status: 'archived', source: 'desktop', workingDir: wt, worktreePath: wt }],
        livePaths: [],
      },
    };
    setRoutes(f, {
      'pr list cindy/noble-borg': [],
      'pr list cindy/deleted-sess': [],
      'pr list cindy/silly-knuth': [],
    });

    await withGh(f, async () => {
      const result = await runCleanup(f.config, { apply: true });
      expect(rowFor(result, 'cindy/noble-borg')).toMatchObject({ outcome: 'removed', archivedSession: true, skipRecovery: true, saved: 0 });
      expect(rowFor(result, 'cindy/deleted-sess')).toMatchObject({ outcome: 'removed', archivedSession: true, skipRecovery: true, saved: 0 });
      expect(rowFor(result, 'cindy/silly-knuth')).toMatchObject({ outcome: 'removed', archivedSession: true, skipRecovery: true, saved: 0, removedWorktrees: 1, removedBranches: 1 });
      expect(existsSync(wt)).toBe(false);
      expect(branches(f.repo)).toEqual(['main']);
      expect(existsSync(f.config.recoveryRoot) ? readdirSync(f.config.recoveryRoot) : []).toEqual([]);
    });
  });

  posixApplyIt('SC2: saves verified recovery pack before deleting unique commits or uncommitted changes, and cleanup-recovery verify/restore recovers everything', async () => {
    const f = fixture();
    // 1) branch-only unique commit (worktree already reclaimed by Cindy)
    const orphanHead = commitOn(f, 'cindy/orphan-commit', 'only-branch.txt');

    // 2) residual worktree with unique commit + unstaged edit + staged file + untracked file
    const wt = join(f.repo, '.cindy-worktrees', 'wip-work');
    git(f.repo, ['worktree', 'add', '-q', '-b', 'cindy/wip-work', wt, 'main']);
    writeFileSync(join(wt, 'committed.txt'), 'unique-commit-payload\n');
    git(wt, ['add', 'committed.txt']);
    git(wt, ['commit', '-q', '-m', 'local unique work']);
    const uniqueHead = git(wt, ['rev-parse', 'HEAD']);
    writeFileSync(join(wt, 'a.txt'), 'modified-unstaged\n');
    writeFileSync(join(wt, 'staged.txt'), 'staged-content\n');
    git(wt, ['add', 'staged.txt']);
    writeFileSync(join(wt, 'draft.txt'), 'untracked-draft\n');

    // 3) worktree on main (0 unique commits) with ONLY uncommitted change
    const dirtyOnMain = join(f.repo, '.cindy-worktrees', 'dirty-on-main');
    git(f.repo, ['worktree', 'add', '-q', '-b', 'cindy/dirty-on-main', dirtyOnMain, 'main']);
    writeFileSync(join(dirtyOnMain, 'note.txt'), 'do-not-lose\n');

    richSessionDb(f, [
      { id: 's-wip', status: 'archived', worktreePath: wt, workingDir: wt },
      { id: 's-orphan', status: 'archived', worktreePath: join(f.repo, '.cindy-worktrees', 'orphan-commit') },
      { id: 's-dirty', status: 'archived', worktreePath: dirtyOnMain, workingDir: dirtyOnMain },
    ]);
    f.config.sessionEvidence = {
      testSnapshot: {
        hostProtocol: 'test',
        references: [
          { id: 's-wip', status: 'archived', source: 'desktop', workingDir: wt, worktreePath: wt },
          { id: 's-dirty', status: 'archived', source: 'desktop', workingDir: dirtyOnMain, worktreePath: dirtyOnMain },
        ],
        livePaths: [],
      },
    };
    setRoutes(f, {
      'pr list cindy/wip-work': [],
      [`api repos/${SLUG}/commits/${uniqueHead}/pulls?per_page=100`]: [],
      'pr list cindy/orphan-commit': [],
      [`api repos/${SLUG}/commits/${orphanHead}/pulls?per_page=100`]: [],
      'pr list cindy/dirty-on-main': [],
    });

    await withGh(f, async () => {
      const result = await runCleanup(f.config, { apply: true });
      const wipRow = rowFor(result, 'cindy/wip-work');
      const orphanRow = rowFor(result, 'cindy/orphan-commit');
      const dirtyRow = rowFor(result, 'cindy/dirty-on-main');
      expect(wipRow).toMatchObject({ outcome: 'removed', archivedSession: true, skipRecovery: false, saved: 1 });
      expect(orphanRow).toMatchObject({ outcome: 'removed', archivedSession: true, skipRecovery: false, removedBranches: 1 });
      expect(dirtyRow).toMatchObject({ outcome: 'removed', archivedSession: true, skipRecovery: false, saved: 1 });
      expect(existsSync(wt)).toBe(false);
      expect(existsSync(dirtyOnMain)).toBe(false);
      expect(branches(f.repo)).toEqual(['main']);

      // Verify & restore worktree recovery pack via scripts/cleanup-recovery.mjs CLI
      expect(wipRow.recoveryPaths?.length).toBe(1);
      const receiptPath = wipRow.recoveryPaths[0];
      const verify = spawnSync(process.execPath, [RECOVERY_SCRIPT, 'verify', '--receipt', receiptPath], { encoding: 'utf8' });
      expect(verify.status, verify.stderr).toBe(0);
      expect(JSON.parse(verify.stdout)).toEqual({ ok: true });

      const restored = join(f.tmp, 'restored-wip');
      const restore = spawnSync(process.execPath, [RECOVERY_SCRIPT, 'restore', '--receipt', receiptPath, '--dest', restored], { encoding: 'utf8' });
      expect(restore.status, restore.stderr).toBe(0);
      expect(git(restored, ['rev-parse', 'HEAD'])).toBe(uniqueHead);
      expect(readFileSync(join(restored, 'committed.txt'), 'utf8')).toBe('unique-commit-payload\n');
      expect(readFileSync(join(restored, 'a.txt'), 'utf8')).toBe('modified-unstaged\n');
      expect(readFileSync(join(restored, 'staged.txt'), 'utf8')).toBe('staged-content\n');
      expect(git(restored, ['diff', '--cached', '--name-only'])).toContain('staged.txt');
      expect(readFileSync(join(restored, 'draft.txt'), 'utf8')).toBe('untracked-draft\n');

      // Verify & restore dirty-on-main recovery pack
      const dirtyReceipt = dirtyRow.recoveryPaths[0];
      expect(spawnSync(process.execPath, [RECOVERY_SCRIPT, 'verify', '--receipt', dirtyReceipt], { encoding: 'utf8' }).status).toBe(0);
      const restoredDirty = join(f.tmp, 'restored-dirty');
      expect(spawnSync(process.execPath, [RECOVERY_SCRIPT, 'restore', '--receipt', dirtyReceipt, '--dest', restoredDirty], { encoding: 'utf8' }).status).toBe(0);
      expect(readFileSync(join(restoredDirty, 'note.txt'), 'utf8')).toBe('do-not-lose\n');

      // Verify branch-only bundle can be verified and fetched to recover unique commit
      expect(orphanRow.branchBundlePath).toBeTruthy();
      expect(existsSync(orphanRow.branchBundlePath)).toBe(true);
      const bare = join(f.tmp, 'restored-orphan.git');
      execFileSync('git', ['init', '--bare', '-q', bare]);
      git(bare, ['fetch', '-q', orphanRow.branchBundlePath, 'refs/heads/cindy/orphan-commit:refs/heads/recovered']);
      expect(git(bare, ['rev-parse', 'refs/heads/recovered'])).toBe(orphanHead);
    });
  });

  posixApplyIt('SC2 contract: aborts deletion without touching branch or worktree when recovery capture fails', async () => {
    const f = fixture();
    const wt = join(f.repo, '.cindy-worktrees', 'must-preserve');
    git(f.repo, ['worktree', 'add', '-q', '-b', 'cindy/must-preserve', wt, 'main']);
    writeFileSync(join(wt, 'precious.txt'), 'important-user-work\n');
    git(wt, ['add', 'precious.txt']);
    git(wt, ['commit', '-q', '-m', 'precious']);
    const head = git(wt, ['rev-parse', 'HEAD']);

    richSessionDb(f, [{ id: 's-pres', status: 'archived', worktreePath: wt, workingDir: wt }]);
    f.config.maxRecoveryBytes = 1; // force captureRecovery to fail on budget
    f.config.sessionEvidence = {
      testSnapshot: {
        hostProtocol: 'test',
        references: [{ id: 's-pres', status: 'archived', source: 'desktop', workingDir: wt, worktreePath: wt }],
        livePaths: [],
      },
    };
    setRoutes(f, {
      'pr list cindy/must-preserve': [],
      [`api repos/${SLUG}/commits/${head}/pulls?per_page=100`]: [],
    });

    await withGh(f, async () => {
      const result = await runCleanup(f.config, { apply: true });
      expect(rowFor(result, 'cindy/must-preserve').outcome).toBe('failed');
      expect(existsSync(wt)).toBe(true);
      expect(branches(f.repo)).toContain('cindy/must-preserve');
    });
  });

  it('SC3: never touches active sessions, active child sessions, open PRs, keep names, .worktree-keep, locked worktrees, primary checkout, or default branch', async () => {
    const f = fixture();
    // 1) active session
    git(f.repo, ['branch', 'cindy/active-sess', 'main']);
    // 2) archived parent with active child session
    git(f.repo, ['branch', 'cindy/has-live-child', 'main']);
    // 3) open PR by branch name
    git(f.repo, ['branch', 'cindy/open-branch-pr', 'main']);
    // 4) open PR by commit lookup (pushed under another remote branch name)
    const openCommitHead = commitOn(f, 'cindy/open-commit-pr', 'open-commit.txt');
    // 5) branch name with keep
    git(f.repo, ['branch', 'cindy/keep-branch', 'main']);
    // 6) worktree with .worktree-keep sentinel
    const keepWt = join(f.repo, '.cindy-worktrees', 'sentinel-wt');
    git(f.repo, ['worktree', 'add', '-q', '-b', 'cindy/sentinel-wt', keepWt, 'main']);
    writeFileSync(join(keepWt, '.worktree-keep'), 'keep\n');
    // 7) locked worktree
    const lockedWt = join(f.repo, '.cindy-worktrees', 'locked-wt');
    git(f.repo, ['worktree', 'add', '-q', '-b', 'cindy/locked-wt', lockedWt, 'main']);
    git(f.repo, ['worktree', 'lock', lockedWt]);
    // 8) primary checkout switched to an archived session branch with no PR
    git(f.repo, ['switch', '-q', '-c', 'cindy/on-primary']);

    richSessionDb(f, [
      { id: 's-active', status: 'active', worktreePath: join(f.repo, '.cindy-worktrees', 'active-sess') },
      { id: 's-parent', status: 'archived', worktreePath: join(f.repo, '.cindy-worktrees', 'has-live-child') },
      { id: 's-child', status: 'active', parentSessionId: 's-parent' },
      { id: 's-open-br', status: 'archived', worktreePath: join(f.repo, '.cindy-worktrees', 'open-branch-pr') },
      { id: 's-open-cm', status: 'archived', worktreePath: join(f.repo, '.cindy-worktrees', 'open-commit-pr') },
      { id: 's-keep', status: 'archived', worktreePath: join(f.repo, '.cindy-worktrees', 'keep-branch') },
      { id: 's-sentinel', status: 'archived', worktreePath: keepWt, workingDir: keepWt },
      { id: 's-locked', status: 'archived', worktreePath: lockedWt, workingDir: lockedWt },
      { id: 's-primary', status: 'archived', worktreePath: join(f.repo, '.cindy-worktrees', 'on-primary') },
    ]);
    f.config.sessionEvidence = {
      testSnapshot: {
        hostProtocol: 'test',
        references: [
          { id: 's-sentinel', status: 'archived', source: 'desktop', workingDir: keepWt, worktreePath: keepWt },
          { id: 's-locked', status: 'archived', source: 'desktop', workingDir: lockedWt, worktreePath: lockedWt },
        ],
        livePaths: [],
      },
    };
    setRoutes(f, {
      'pr list cindy/active-sess': [],
      'pr list cindy/has-live-child': [],
      'pr list cindy/open-branch-pr': [prRow(301, 'OPEN', git(f.repo, ['rev-parse', 'main']), 'cindy/open-branch-pr')],
      'pr list cindy/open-commit-pr': [],
      [`api repos/${SLUG}/commits/${openCommitHead}/pulls?per_page=100`]: [
        { number: 302, state: 'open', merged_at: null, head: { ref: 'feat/renamed', sha: openCommitHead, repo: { full_name: SLUG } }, base: { ref: 'main', repo: { full_name: SLUG } } },
      ],
      'pr list cindy/sentinel-wt': [],
      'pr list cindy/locked-wt': [],
      'pr list cindy/on-primary': [],
    });

    await withGh(f, async () => {
      const result = await runCleanup(f.config, { apply: true });
      expect(rowFor(result, 'cindy/active-sess')).toMatchObject({ outcome: 'waiting', reason: '用过这个工作树的会话还没归档' });
      expect(rowFor(result, 'cindy/has-live-child')).toMatchObject({ outcome: 'waiting', reason: '用过这个工作树的会话还没归档' });
      expect(rowFor(result, 'cindy/open-branch-pr')).toMatchObject({ outcome: 'waiting', reason: 'PR 尚未合并' });
      expect(rowFor(result, 'cindy/open-commit-pr')).toMatchObject({ outcome: 'waiting', reason: 'PR 尚未合并（#302）' });
      expect(rowFor(result, 'cindy/keep-branch')).toMatchObject({ outcome: 'protected' });
      expect(rowFor(result, 'cindy/sentinel-wt')).toMatchObject({ outcome: 'protected', reason: '用户明确保留' });
      expect(rowFor(result, 'cindy/locked-wt')).toMatchObject({ outcome: 'blocked', reason: '工作树有保留锁' });
      expect(rowFor(result, 'cindy/on-primary')).toMatchObject({ outcome: 'protected', reason: '主检出当前分支，保留' });
      expect(git(f.repo, ['symbolic-ref', '--short', 'HEAD'])).toBe('cindy/on-primary');
      expect(existsSync(keepWt)).toBe(true);
      expect(existsSync(lockedWt)).toBe(true);
      expect(branches(f.repo).sort()).toEqual([
        'cindy/active-sess', 'cindy/has-live-child', 'cindy/keep-branch', 'cindy/locked-wt',
        'cindy/on-primary', 'cindy/open-branch-pr', 'cindy/open-commit-pr', 'cindy/sentinel-wt', 'main',
      ]);
    });
  });

  it('SC4: keeps unowned branches without PR (including same worktree name in another repo) and counts them', async () => {
    const f = fixture();
    git(f.repo, ['branch', 'cindy/never-in-db', 'main']);
    commitOn(f, 'local/no-owner', 'local.txt');
    // Same worktree name exists only in a DIFFERENT repository
    richSessionDb(f, [
      { id: 's-other-repo', status: 'archived', worktreePath: join(f.tmp, 'OtherRepo', '.cindy-worktrees', 'never-in-db') },
    ]);
    setRoutes(f, {
      'pr list cindy/never-in-db': [],
      'pr list local/no-owner': [],
    });

    await withGh(f, async () => {
      const result = await runCleanup(f.config, { apply: true });
      expect(rowFor(result, 'cindy/never-in-db')).toMatchObject({ outcome: 'waiting', reason: '没有关联的 PR' });
      expect(rowFor(result, 'local/no-owner')).toMatchObject({ outcome: 'waiting', reason: '没有关联的 PR' });
      expect(result.text).toContain('另有 2 个本地分支找不到对应的 PR，按约定保留。');
      expect(branches(f.repo).sort()).toEqual(['cindy/never-in-db', 'local/no-owner', 'main']);
    });
  });

  it('SC5: blocks instead of deleting when session DB is unreadable, status is missing, or owner session ID mismatches', async () => {
    // 5a: corrupt DB
    const f1 = fixture();
    git(f1.repo, ['branch', 'cindy/db-broken', 'main']);
    const broken = join(f1.tmp, 'broken.db');
    writeFileSync(broken, 'corrupt-sqlite');
    f1.config.sessionPrDatabase = broken;
    setRoutes(f1, { 'pr list cindy/db-broken': [] });
    await withGh(f1, async () => {
      const result = await runCleanup(f1.config, { apply: true });
      expect(rowFor(result, 'cindy/db-broken')).toMatchObject({ outcome: 'blocked', evidenceReason: 'session-database-invalid' });
      expect(branches(f1.repo)).toContain('cindy/db-broken');
    });

    // 5b: NULL status in DB
    const f2 = fixture();
    git(f2.repo, ['branch', 'cindy/null-status', 'main']);
    richSessionDb(f2, [{ id: 's-null', status: null, worktreePath: join(f2.repo, '.cindy-worktrees', 'null-status') }]);
    setRoutes(f2, { 'pr list cindy/null-status': [] });
    await withGh(f2, async () => {
      const result = await runCleanup(f2.config, { apply: true });
      expect(rowFor(result, 'cindy/null-status')).toMatchObject({ outcome: 'blocked', evidenceReason: 'session-status-unreadable' });
      expect(branches(f2.repo)).toContain('cindy/null-status');
    });

    // 5c: expected ownerSessionId does not match any session in DB (会话 ID 对不上)
    const f3 = fixture();
    git(f3.repo, ['branch', 'cindy/id-mismatch', 'main']);
    richSessionDb(f3, [{ id: 's-other-id', status: 'archived', worktreePath: join(f3.repo, '.cindy-worktrees', 'id-mismatch') }]);
    f3.config.sessionEvidence = { ...f3.config.sessionEvidence, ownerSessionIds: ['s-expected-missing'] };
    setRoutes(f3, { 'pr list cindy/id-mismatch': [] });
    await withGh(f3, async () => {
      const result = await runCleanup(f3.config, { apply: true });
      expect(rowFor(result, 'cindy/id-mismatch')).toMatchObject({ outcome: 'blocked', evidenceReason: 'session-owner-missing' });
      expect(branches(f3.repo)).toContain('cindy/id-mismatch');
    });

    // 5d: legacy DB without remote_host_id must treat status as unknown (fail-closed)
    const f4 = fixture();
    git(f4.repo, ['branch', 'cindy/legacy-br', 'main']);
    const legacyDb = join(f4.tmp, 'legacy-no-remote.db');
    execSql(legacyDb, [
      'CREATE TABLE sessions (id TEXT, status TEXT, working_dir TEXT, worktree_path TEXT);',
      `INSERT INTO sessions VALUES ('s-legacy', 'archived', NULL, ${sqlQuote(join(f4.repo, '.cindy-worktrees', 'legacy-br'))});`,
    ].join('\n'));
    f4.config.sessionPrDatabase = legacyDb;
    setRoutes(f4, { 'pr list cindy/legacy-br': [] });
    await withGh(f4, async () => {
      const result = await runCleanup(f4.config, { apply: true });
      expect(rowFor(result, 'cindy/legacy-br')).toMatchObject({ outcome: 'blocked', evidenceReason: 'session-status-unreadable' });
      expect(branches(f4.repo)).toContain('cindy/legacy-br');
    });
  });

  it('2-minute fast path: recent-check, recent, and listArchivedSessionCleanups discover and clean archived-session branches with no PR', async () => {
    const f = fixture();
    git(f.repo, ['branch', 'cindy/two-min-clean', 'main']);
    richSessionDb(f, [{ id: 's-2m', status: 'archived', worktreePath: join(f.repo, '.cindy-worktrees', 'two-min-clean') }]);
    const configPath = join(f.tmp, 'cleanup.config.json');
    writeFileSync(configPath, JSON.stringify(f.config));
    setRoutes(f, {
      'search prs': [],
      'pr list cindy/two-min-clean': [],
    });

    await withGh(f, async () => {
      expect(listArchivedSessionCleanups(f.config)).toEqual(['ARCHIVED_BRANCH|Project Fixture|cindy/two-min-clean|direct']);
      const check = spawnSync(process.execPath, [SCRIPT, 'recent-check', '--config', configPath], {
        encoding: 'utf8', env: { ...process.env, HOME: f.tmp, USERPROFILE: f.tmp, PATH: `${f.bin}${delimiter}${process.env.PATH}`, NODE_ENV: 'test' },
      });
      expect(check.status, check.stderr).toBe(0);
      expect(check.stdout).toContain('CINDY_PRECHECK_OK');

      const apply = spawnSync(process.execPath, [SCRIPT, 'recent', '--config', configPath], {
        encoding: 'utf8', env: { ...process.env, HOME: f.tmp, USERPROFILE: f.tmp, PATH: `${f.bin}${delimiter}${process.env.PATH}`, NODE_ENV: 'test' },
      });
      expect(apply.status, `${apply.stdout}\n${apply.stderr}`).toBe(0);
      expect(branches(f.repo)).toEqual(['main']);
      expect(listArchivedSessionCleanups(f.config)).toEqual([]);
    });
  });

  it('P1: never deletes a manual worktree or a switched-branch worktree when only working_dir or old worktree_path matches an archived session', async () => {
    const f = fixture();
    // Case 1: user's manual worktree on feat/my-work where an archived session merely chatted (working_dir set, worktree_path NULL)
    const manualWt = join(f.repo, '.worktrees', 'manual-work');
    git(f.repo, ['worktree', 'add', '-q', '-b', 'feat/my-work', manualWt, 'main']);
    // Case 2: user's manual worktree even if worktree_path in DB pointed to .worktrees/manual-wt-2
    const manualWt2 = join(f.repo, '.worktrees', 'manual-wt-2');
    git(f.repo, ['worktree', 'add', '-q', '-b', 'feat/manual-2', manualWt2, 'main']);
    // Case 3: old managed .cindy-worktrees/old-slot worktree switched onto a different branch feat/new-idea
    const reusedWt = join(f.repo, '.cindy-worktrees', 'old-slot');
    git(f.repo, ['worktree', 'add', '-q', '-b', 'feat/new-idea', reusedWt, 'main']);

    richSessionDb(f, [
      { id: 's-chat', status: 'archived', workingDir: manualWt, worktreePath: null },
      { id: 's-manual2', status: 'archived', workingDir: manualWt2, worktreePath: manualWt2 },
      { id: 's-old-slot', status: 'archived', workingDir: reusedWt, worktreePath: reusedWt },
    ]);
    f.config.sessionEvidence = {
      testSnapshot: {
        hostProtocol: 'test',
        references: [
          { id: 's-chat', status: 'archived', source: 'desktop', workingDir: manualWt, worktreePath: null },
          { id: 's-manual2', status: 'archived', source: 'desktop', workingDir: manualWt2, worktreePath: manualWt2 },
          { id: 's-old-slot', status: 'archived', source: 'desktop', workingDir: reusedWt, worktreePath: reusedWt },
        ],
        livePaths: [],
      },
    };
    setRoutes(f, {
      'pr list feat/my-work': [],
      'pr list feat/manual-2': [],
      'pr list feat/new-idea': [],
    });

    await withGh(f, async () => {
      expect([...listArchivedSessionBranches(f.config)]).toEqual([]);
      expect(listArchivedSessionCleanups(f.config)).toEqual([]);
      const result = await runCleanup(f.config, { apply: true });
      expect(rowFor(result, 'feat/my-work')).toMatchObject({ outcome: 'waiting', reason: '没有关联的 PR' });
      expect(rowFor(result, 'feat/manual-2')).toMatchObject({ outcome: 'waiting', reason: '没有关联的 PR' });
      expect(rowFor(result, 'feat/new-idea')).toMatchObject({ outcome: 'waiting', reason: '没有关联的 PR' });
      expect(result.text).toContain('另有 3 个本地分支找不到对应的 PR，按约定保留。');
      expect(existsSync(manualWt)).toBe(true);
      expect(existsSync(manualWt2)).toBe(true);
      expect(existsSync(reusedWt)).toBe(true);
      expect(branches(f.repo).sort()).toEqual(['feat/manual-2', 'feat/my-work', 'feat/new-idea', 'main']);
    });
  });

  it('P1: still protects a managed archived worktree when another active session references a subdirectory via working_dir, and allows historical xdt/<name>', async () => {
    const f = fixture();
    const activeSubWt = join(f.repo, '.cindy-worktrees', 'active-sub');
    git(f.repo, ['worktree', 'add', '-q', '-b', 'cindy/active-sub', activeSubWt, 'main']);
    mkdirSync(join(activeSubWt, 'packages', 'app'), { recursive: true });
    git(f.repo, ['branch', 'xdt/legacy-slot', 'main']);

    richSessionDb(f, [
      { id: 's-owner', status: 'archived', worktreePath: activeSubWt, workingDir: activeSubWt },
      { id: 's-live-sub', status: 'active', worktreePath: null, workingDir: join(activeSubWt, 'packages', 'app') },
      { id: 's-xdt', status: 'archived', worktreePath: join(f.repo, '.xdt-worktrees', 'legacy-slot') },
    ]);
    f.config.sessionEvidence = {
      testSnapshot: {
        hostProtocol: 'test',
        references: [{ id: 's-owner', status: 'archived', source: 'desktop', workingDir: activeSubWt, worktreePath: activeSubWt }],
        livePaths: [],
      },
    };
    setRoutes(f, {
      'pr list cindy/active-sub': [],
      'pr list xdt/legacy-slot': [],
    });

    await withGh(f, async () => {
      const result = await runCleanup(f.config, { apply: true });
      expect(rowFor(result, 'cindy/active-sub')).toMatchObject({ outcome: 'waiting', reason: '用过这个工作树的会话还没归档' });
      expect(rowFor(result, 'xdt/legacy-slot')).toMatchObject({ outcome: 'removed', archivedSession: true, skipRecovery: true });
      expect(existsSync(activeSubWt)).toBe(true);
      expect(branches(f.repo).sort()).toEqual(['cindy/active-sub', 'main']);
    });
  });

  it('P2: falls back to read-only node:sqlite when sqlite3 CLI is unavailable, and fails closed on legacy DB missing remote_host_id or unrecovered journal', async () => {
    const f = fixture();
    const managedPath = join(f.repo, '.cindy-worktrees', 'no-cli');
    const db = richSessionDb(f, [{ id: 's-nocli', status: 'archived', worktreePath: managedPath }]);

    // Simulate missing sqlite3 CLI by pointing PATH to an empty directory
    const emptyBin = join(f.tmp, 'empty-bin');
    mkdirSync(emptyBin);
    const oldPath = process.env.PATH;
    process.env.PATH = emptyBin;
    try {
      const ownership = lookupSessionBranchOwnership({
        repoRoot: f.repo,
        branch: 'cindy/no-cli',
        databases: [db],
      });
      expect(ownership).toMatchObject({ ok: true, matched: true, live: false, sessionIds: ['s-nocli'] });

      const terminal = listTerminalSessionWorktreePaths([db]);
      expect(terminal.ok).toBe(true);
      expect(terminal.worktreePaths.size).toBe(1);

      // Corrupt DB still fails closed with session-database-invalid under node:sqlite fallback
      const corrupt = join(f.tmp, 'corrupt-nocli.db');
      writeFileSync(corrupt, 'not a sqlite file');
      expect(lookupSessionBranchOwnership({
        repoRoot: f.repo,
        branch: 'cindy/no-cli',
        databases: [corrupt],
      })).toMatchObject({ ok: false, evidenceReason: 'session-database-invalid' });
    } finally {
      process.env.PATH = oldPath;
    }

    // Legacy DB without remote_host_id must treat status as unknown (fail-closed)
    const legacyDb = join(f.tmp, 'legacy-no-remote.db');
    const q = (v) => `'${String(v).replaceAll("'", "''")}'`;
    execSql(legacyDb, [
      'CREATE TABLE sessions (id TEXT, status TEXT, working_dir TEXT, worktree_path TEXT);',
      `INSERT INTO sessions VALUES ('s-legacy', 'archived', NULL, ${q(join(f.repo, '.cindy-worktrees', 'legacy-br'))});`,
    ].join('\n'));
    expect(listTerminalSessionWorktreePaths([legacyDb]).worktreePaths.size).toBe(0);
    expect(lookupSessionBranchOwnership({
      repoRoot: f.repo,
      branch: 'cindy/legacy-br',
      databases: [legacyDb],
    })).toMatchObject({ ok: false, evidenceReason: 'session-status-unreadable' });

    // Non-empty -journal file fails closed with session-database-recovery-required
    const journalDb = join(f.tmp, 'journaled.db');
    execSql(journalDb, [
      'CREATE TABLE sessions (id TEXT, status TEXT, source TEXT, working_dir TEXT, worktree_path TEXT, remote_host_id TEXT);',
      `INSERT INTO sessions VALUES ('s-j', 'archived', 'desktop', NULL, ${q(managedPath)}, NULL);`,
    ].join('\n'));
    writeFileSync(`${journalDb}-journal`, 'pending-rollback-journal');
    expect(lookupSessionBranchOwnership({
      repoRoot: f.repo,
      branch: 'cindy/no-cli',
      databases: [journalDb],
    })).toMatchObject({ ok: false, evidenceReason: 'session-database-recovery-required' });
  });

  it('P2-1a: does not delete a reused managed slot checked out onto another archived managed branch', async () => {
    const f = fixture();
    const slotA = join(f.repo, '.cindy-worktrees', 'slot-a');
    const slotB = join(f.repo, '.cindy-worktrees', 'slot-b');
    git(f.repo, ['worktree', 'add', '-q', '-b', 'cindy/slot-b', slotA, 'main']);
    const db = richSessionDb(f, [
      { id: 's-a', status: 'archived', workingDir: slotA, worktreePath: slotA },
      { id: 's-b', status: 'archived', workingDir: slotB, worktreePath: slotB },
    ]);
    f.config.sessionEvidence = {
      testSnapshot: {
        hostProtocol: 'test',
        references: [
          { id: 's-a', status: 'archived', source: 'desktop', workingDir: slotA, worktreePath: slotA },
          { id: 's-b', status: 'archived', source: 'desktop', workingDir: slotB, worktreePath: slotB },
        ],
        livePaths: [],
      },
    };
    setRoutes(f, { 'pr list cindy/slot-b': [] });

    expect(lookupSessionBranchOwnership({
      repoRoot: f.repo,
      branch: 'cindy/slot-b',
      worktreePaths: [slotA],
      databases: [db],
    })).toMatchObject({ ok: true, matched: false });

    await withGh(f, async () => {
      expect([...listArchivedSessionBranches(f.config)]).toEqual([]);
      expect(listArchivedSessionCleanups(f.config)).toEqual([]);
      const result = await runCleanup(f.config, { apply: true });
      expect(rowFor(result, 'cindy/slot-b')).toMatchObject({ outcome: 'waiting', reason: '没有关联的 PR' });
      expect(existsSync(slotA)).toBe(true);
      expect(branches(f.repo).sort()).toEqual(['cindy/slot-b', 'main']);
    });
  });

  it('P2-1b: does not wake the 2-minute hook or clean an archived managed branch checked out in a manual worktree', async () => {
    const f = fixture();
    const oldSlotA = join(f.repo, '.cindy-worktrees', 'slot-a');
    const manualWt = join(f.repo, '.worktrees', 'manual-slot-a');
    git(f.repo, ['worktree', 'add', '-q', '-b', 'cindy/slot-a', manualWt, 'main']);
    const db = richSessionDb(f, [
      { id: 's-a', status: 'archived', workingDir: oldSlotA, worktreePath: oldSlotA },
      { id: 's-manual', status: 'archived', workingDir: manualWt, worktreePath: null },
    ]);
    f.config.sessionEvidence = {
      testSnapshot: {
        hostProtocol: 'test',
        references: [
          { id: 's-manual', status: 'archived', source: 'desktop', workingDir: manualWt, worktreePath: null },
        ],
        livePaths: [],
      },
    };
    setRoutes(f, { 'pr list cindy/slot-a': [] });

    expect(lookupSessionBranchOwnership({
      repoRoot: f.repo,
      branch: 'cindy/slot-a',
      worktreePaths: [manualWt],
      databases: [db],
    })).toMatchObject({ ok: true, matched: false });

    // Explicit Rule 2 ownership still protects the attached manual worktree when a live session references it
    const dbWithLiveRef = richSessionDb(f, [
      { id: 's-a', status: 'archived', workingDir: oldSlotA, worktreePath: oldSlotA },
      { id: 's-live-manual', status: 'active', workingDir: manualWt, worktreePath: null },
    ], 'cindy-live-ref.db');
    expect(lookupSessionBranchOwnership({
      repoRoot: f.repo,
      branch: 'cindy/slot-a',
      worktreePaths: [manualWt],
      databases: [dbWithLiveRef],
      ownerSessionIds: ['s-a'],
    })).toMatchObject({ ok: true, matched: true, live: true });

    f.config.sessionPrDatabase = db;
    await withGh(f, async () => {
      expect([...listArchivedSessionBranches(f.config)]).toEqual([]);
      expect(listArchivedSessionCleanups(f.config)).toEqual([]);
      const result = await runCleanup(f.config, { apply: true });
      expect(rowFor(result, 'cindy/slot-a')).toMatchObject({ outcome: 'waiting', reason: '没有关联的 PR' });
      expect(existsSync(manualWt)).toBe(true);
      expect(branches(f.repo).sort()).toEqual(['cindy/slot-a', 'main']);
    });
  });
});
