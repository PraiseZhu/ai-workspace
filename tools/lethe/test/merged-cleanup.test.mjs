import { afterAll, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanupSignature, collectCleanup, renderCleanup, runCleanup, toSweeperPath, hasLocalFeatureBranch, noOccupied } from '../scripts/merged-cleanup.mjs';
import { remoteIdentity } from '../scripts/cleanup-provider.mjs';
import { restoreRecovery } from '../scripts/cleanup-recovery.mjs';
import { isBenignLsofStderr } from '../scripts/lib/lsof-parse.mjs';
import { prependPath, writeNodeShim } from './helpers/cross-platform.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/merged-cleanup.mjs', import.meta.url));

const roots = [];
afterAll(() => roots.forEach(p => rmSync(p, { recursive: true, force: true })));
const git = (cwd, args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
function fixture({ state = 'MERGED', status = 'archived', dirty = false, repoName = 'Project Fixture' } = {}) {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'merged-cleanup-'))); roots.push(tmp);
  const repo = join(tmp, repoName); mkdirSync(repo);
  git(repo, ['init', '-b', 'main']); git(repo, ['config', 'user.name', 'fixture']); git(repo, ['config', 'user.email', 'fixture@invalid.test']);
  writeFileSync(join(repo, 'a.txt'), 'initial\n'); git(repo, ['add', '.']); git(repo, ['commit', '-m', 'initial']);
  git(repo, ['remote', 'add', 'origin', 'https://github.com/test/cleanup-fixture.git']);
  const wt = join(repo, '.worktrees', 'task'); git(repo, ['worktree', 'add', '-b', 'feature/task', wt]);
  writeFileSync(join(wt, 'a.txt'), 'merged change\n'); git(wt, ['commit', '-am', 'feature']);
  const head = git(wt, ['rev-parse', 'HEAD']);
  if (dirty) { writeFileSync(join(wt, 'a.txt'), 'local tail\n'); writeFileSync(join(wt, 'tail.txt'), 'private fixture\n'); }
  const bin = join(tmp, 'bin'); mkdirSync(bin);
  const prs = [{ number: 1, state, headRefOid: head, headRefName: 'feature/task', baseRefName: 'main', isCrossRepository: false, mergedAt: state === 'MERGED' ? '2026-09-29T12:00:00Z' : null }];
  const prPath = join(tmp, 'prs.json'); writeFileSync(prPath, JSON.stringify(prs));
  writeNodeShim(bin, 'gh', `import { readFileSync } from 'node:fs';\nprocess.stdout.write(readFileSync(${JSON.stringify(prPath)}, 'utf8'));\n`);
  const config = { version: 2, scanRoots: [repo], scanDepth: 1, statePath: join(tmp, 'runtime', 'state.json'), recoveryRoot: join(tmp, 'recovery'), maxRecoveryBytes: 1024 * 1024, maxActions: 10, maxRunMs: 120000, protectedBranches: ['main', 'master'], testMode: true, sessionEvidence: { testSnapshot: { hostProtocol: 'test', references: [{ id: 'owner-1', status, workingDir: wt, worktreePath: wt, source: 'user' }], livePaths: [] } } };
  return { tmp, repo, wt, head, bin, config, prPath };
}
function quietWorktree(f, ms) {
  const gitDir = git(f.wt, ['rev-parse', '--absolute-git-dir']);
  const past = new Date(Date.now() - ms);
  for (const file of [join(f.wt, 'a.txt'), join(gitDir, 'index'), join(gitDir, 'HEAD'), join(gitDir, 'logs', 'HEAD')]) utimesSync(file, past, past);
}
function registerRuntimeReference(f, document, fields = ['skill.path']) {
  const file = join(f.tmp, 'runtime-primary.json');
  if (document !== undefined) writeFileSync(file, typeof document === 'string' ? document : JSON.stringify(document));
  f.config.runtimeReferences = [{ file, fields }];
  return file;
}
async function withFixture(f, action) {
  const oldPath = process.env.PATH, oldEnv = process.env.NODE_ENV;
  process.env.PATH = prependPath(f.bin, oldPath); process.env.NODE_ENV = 'test';
  try { return await action(); } finally { process.env.PATH = oldPath; process.env.NODE_ENV = oldEnv; }
}

// merged-cleanup 的 apply 删除依赖 POSIX lsof（noOccupied）与 POSIX 0o700/0o600 恢复目录权限检查（cleanup-recovery），
// Windows 生产端不跑 merged-cleanup apply（走 lethe-agent），生产代码在 Windows 上对 apply 明确 fail-closed 拒绝。
const posixApplyIt = it.skipIf(process.platform === 'win32');

describe('merged PR cleanup', () => {
  it('parses remotes without accepting an unrelated host or path traversal', () => {
    expect(remoteIdentity('git@github.com:org/repo.git')).toMatchObject({ provider: 'github', slug: 'org/repo' });
    expect(remoteIdentity('https://git.example.invalid/group/sub/repo.git')).toMatchObject({ provider: 'gitlab', slug: 'group/sub/repo' });
    expect(remoteIdentity('git@github.com:org/../repo.git')).toBeNull();
  });
  posixApplyIt.each(['Project Mivo Canvas-Plugin', 'Project Cindy-Mivo-Plugin'])('%s: merged PR and archived owner allow cleanup after preserving uncommitted files', async repoName => {
    const f = fixture({ dirty: true, repoName });
    f.config.scanRoots = [f.tmp];
    await withFixture(f, async () => {
      const preview = await runCleanup(f.config);
      expect(preview.errors).toEqual([]);
      expect(preview.rows).toMatchObject([{ repoName, branch: 'feature/task', outcome: 'eligible', pr: { state: 'MERGED' } }]);
      expect(existsSync(f.wt)).toBe(true);
      const result = await runCleanup(f.config, { apply: true });
      expect(result.rows[0].outcome, result.text).toBe('removed');
      expect(existsSync(f.wt)).toBe(false);
      expect(git(f.repo, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])).toBe('main');
      expect(result.text).toContain('1 个本地分支、1 个工作树');
      const saved = JSON.parse(readFileSync(f.config.statePath, 'utf8'));
      const receipts = Object.values(saved.resources)[0].recovery;
      expect(receipts).toHaveLength(1);
      const restored = join(f.tmp, 'restored');
      restoreRecovery(receipts[0], restored);
      expect(readFileSync(join(restored, 'a.txt'), 'utf8')).toBe('local tail\n');
      expect(readFileSync(join(restored, 'tail.txt'), 'utf8')).toBe('private fixture\n');
      const again = await runCleanup(f.config, { apply: true });
      expect(again.rows).toHaveLength(0); expect(again.text).toContain('没有清理新的');
    });
  });
  it.each(['Project Mivo Canvas-Plugin', 'Project Cindy-Mivo-Plugin'])('%s: an open PR or idle owner keeps the worktree', async repoName => {
    for (const args of [{ state: 'OPEN' }, { status: 'idle' }]) {
      const f = fixture({ ...args, repoName });
      f.config.scanRoots = [f.tmp];
      await withFixture(f, async () => {
        const report = await runCleanup(f.config, { apply: true });
        expect(report.rows).toMatchObject([{ repoName, branch: 'feature/task', outcome: 'waiting' }]);
        expect(existsSync(f.wt)).toBe(true);
        expect(report.text).toContain('无需你处理');
      });
    }
  });
  it('manual keep and lock protect worktrees', async () => {
    const f = fixture(); writeFileSync(join(f.wt, '.worktree-keep'), 'keep');
    await withFixture(f, async () => expect((await runCleanup(f.config, { apply: true })).rows[0].outcome).toBe('protected'));
    rmSync(join(f.wt, '.worktree-keep')); git(f.repo, ['worktree', 'lock', f.wt]);
    await withFixture(f, async () => expect((await runCleanup(f.config, { apply: true })).rows[0].reason).toContain('保留锁'));
    expect(existsSync(f.wt)).toBe(true);
  });
  it('unknown session owner remains a concrete blocked item', async () => {
    const f = fixture(); f.config.sessionEvidence.testSnapshot.references = [];
    await withFixture(f, async () => {
      const report = await runCleanup(f.config, { apply: true });
      expect(report.rows[0].outcome).toBe('blocked'); expect(existsSync(f.wt)).toBe(true);
    });
  });
  it('keeps named and detached ownerless worktrees after days or months of quiet', async () => {
    const named = fixture(); named.config.sessionEvidence.testSnapshot.references = [];
    quietWorktree(named, 7 * 24 * 3600 * 1000);
    await withFixture(named, async () => {
      const report = await runCleanup(named.config, { apply: true });
      expect(report.rows[0].outcome, report.text).toBe('blocked');
      expect(existsSync(named.wt)).toBe(true);
    });

    const detached = fixture(); detached.config.sessionEvidence.testSnapshot.references = [];
    git(detached.wt, ['checkout', '--detach', detached.head]);
    git(detached.repo, ['update-ref', '-d', 'refs/heads/feature/task']);
    quietWorktree(detached, 120 * 24 * 3600 * 1000);
    await withFixture(detached, async () => {
      const report = await runCleanup(detached.config, { apply: true });
      expect(report.rows[0].outcome, report.text).toBe('blocked');
      expect(existsSync(detached.wt)).toBe(true);
    });
  });
  it('protects a terminated owner worktree referenced by a runtime config', async () => {
    const f = fixture({ dirty: true });
    const runtimePath = join(f.wt, 'runtime-skill.js');
    writeFileSync(runtimePath, 'runtime dependency\n');
    registerRuntimeReference(f, { skill: { path: runtimePath } });
    await withFixture(f, async () => {
      const report = await runCleanup(f.config, { apply: true });
      expect(report.rows[0].outcome, report.text).toBe('protected');
      expect(report.rows[0].reason).toBe('运行配置仍引用该工作树，保留');
      expect(existsSync(f.wt)).toBe(true);
      expect(readFileSync(join(f.wt, 'a.txt'), 'utf8')).toBe('local tail\n');
    });
  });
  it('fails closed when a registered runtime config is missing, broken, or missing its field', async () => {
    for (const [label, document] of [
      ['missing', undefined],
      ['broken', '{not-json'],
      ['field-missing', { skill: {} }],
    ]) {
      const f = fixture();
      registerRuntimeReference(f, document);
      await withFixture(f, async () => {
        const report = await runCleanup(f.config, { apply: true });
        expect(report.rows[0].outcome, `${label}: ${report.text}`).toBe('blocked');
        expect(report.rows[0].reason).toBe('运行依赖配置无法核实，保留');
        expect(existsSync(f.wt)).toBe(true);
      });
    }
  });
  posixApplyIt('a merged branch that was never checked out in a worktree is deleted with a recovery bundle', async () => {
    const f = fixture(); f.config.sessionEvidence.testSnapshot.references = [];
    git(f.repo, ['worktree', 'remove', f.wt]);
    await withFixture(f, async () => {
      const report = await runCleanup(f.config, { apply: true });
      expect(report.rows[0].outcome, report.text).toBe('removed');
      expect(git(f.repo, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])).toBe('main');
    });
  });
  posixApplyIt('scoped cross-project ownership keeps an active session and cleans only after its real terminal state', async () => {
    const f = fixture({ dirty: true });
    f.config.sessionEvidence.testSnapshot.references = [{ id: 'owner-1', status: 'active', workingDir: join(f.tmp, 'other-project'), source: 'desktop' }];
    mkdirSync(join(f.tmp, 'runtime'), { mode: 0o700 });
    const stat = lstatSync(f.wt);
    writeFileSync(join(f.tmp, 'runtime', 'owner-bindings.json'), JSON.stringify({ version: 1, bindings: [{
      repoRoot: f.repo, commonDir: join(f.repo, '.git'), branch: 'feature/task', head: f.head,
      path: f.wt, directoryIdentity: `${stat.dev}:${stat.ino}`, ownerSessionIds: [{ id: 'owner-1' }],
      evidence: [{ sessionId: 'owner-1', messageId: 'fixture-assignment', sha256: 'a'.repeat(64) }],
      verifiedAt: new Date().toISOString(), authorizationRef: 'fixture',
    }] }), { mode: 0o600 });
    await withFixture(f, async () => {
      const kept = await runCleanup(f.config, { apply: true });
      expect(kept.rows[0].outcome).toBe('waiting'); expect(existsSync(f.wt)).toBe(true);
      f.config.sessionEvidence.testSnapshot.references[0].status = 'archived';
      const cleaned = await runCleanup(f.config, { apply: true });
      expect(cleaned.rows[0].outcome, cleaned.text).toBe('removed');
      expect(cleaned.rows[0].removedWorktrees).toBe(1); expect(cleaned.rows[0].removedBranches).toBe(1);
      expect(existsSync(f.wt)).toBe(false);
    });
  });
  posixApplyIt('a new live owner after reservation causes a move rollback and preserves data', async () => {
    const f = fixture({ dirty: true });
    const refs = f.config.sessionEvidence.testSnapshot.references;
    let reads = 0;
    Object.defineProperty(f.config.sessionEvidence.testSnapshot, 'references', { get() { return ++reads >= 4 ? refs.map(r => ({ ...r, status: 'idle' })) : refs; } });
    await withFixture(f, async () => {
      const result = await runCleanup(f.config, { apply: true });
      expect(result.rows[0].outcome).toBe('failed');
      expect(existsSync(f.wt)).toBe(true);
      expect(readFileSync(join(f.wt, 'a.txt'), 'utf8')).toBe('local tail\n');
      expect(git(f.repo, ['rev-parse', 'feature/task'])).toBe(f.head);
    });
  });
  posixApplyIt('a runtime reference appearing after reservation rolls the worktree back with content intact', async () => {
    const f = fixture({ dirty: true });
    const runtimeFile = registerRuntimeReference(f, { skill: { path: join(f.tmp, 'unrelated-skill.js') } });
    const snapshot = f.config.sessionEvidence.testSnapshot;
    const refs = snapshot.references;
    let injected = false;
    Object.defineProperty(snapshot, 'references', {
      configurable: true,
      get() {
        if (!injected && !existsSync(f.wt)) {
          writeFileSync(runtimeFile, JSON.stringify({ skill: { path: join(f.wt, 'runtime-skill.js') } }));
          injected = true;
        }
        return refs;
      },
    });
    await withFixture(f, async () => {
      const result = await runCleanup(f.config, { apply: true });
      expect(injected).toBe(true);
      expect(result.rows[0].outcome, result.text).toBe('failed');
      expect(result.rows[0].reason).toBe('运行配置仍引用该工作树，保留');
      expect(existsSync(f.wt)).toBe(true);
      expect(readFileSync(join(f.wt, 'a.txt'), 'utf8')).toBe('local tail\n');
      expect(git(f.repo, ['rev-parse', 'feature/task'])).toBe(f.head);
    });
  });
  it('a proven dead run owner is recovered without deleting unrelated locks', async () => {
    const f = fixture({ state: 'OPEN' }); mkdirSync(join(f.tmp, 'runtime'));
    writeFileSync(`${f.config.statePath}.lock`, JSON.stringify({ version: 2, pid: 2147483647, nonce: 'dead-fixture' }));
    await withFixture(f, async () => {
      const report = await runCleanup(f.config, { apply: true });
      expect(report.rows[0].outcome).toBe('waiting');
      expect(existsSync(`${f.config.statePath}.lock`)).toBe(false);
      expect(existsSync(`${f.config.statePath}.lock.abandoned-dead-fixture`)).toBe(true);
    });
  });
  posixApplyIt('a terminated merged task in a clean primary checkout switches to main without deleting the repository', async () => {
    const f = fixture();
    git(f.repo, ['worktree', 'remove', f.wt]);
    git(f.repo, ['checkout', 'feature/task']);
    git(f.repo, ['update-ref', 'refs/remotes/origin/main', 'main']);
    git(f.repo, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main']);
    f.config.sessionEvidence.testSnapshot.references = [{ id: 'primary-owner', status: 'archived', workingDir: f.repo, source: 'user' }];
    await withFixture(f, async () => {
      const result = await runCleanup(f.config, { apply: true });
      expect(result.rows[0].outcome, result.text).toBe('removed');
      expect(existsSync(f.repo)).toBe(true);
      expect(git(f.repo, ['symbolic-ref', '--short', 'HEAD'])).toBe('main');
      expect(git(f.repo, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])).toBe('main');
    });
  });
  it('report leads with actions and stable signature ignores normal protected roots', () => {
    const r = { rows: [{ id: '1', head: 'x', paths: [], outcome: 'waiting', reason: 'PR 尚未合并' }], errors: [{ path: 'C:\\Users\\praise\\Project Fixture', reason: '仓库身份无法核实' }] };
    expect(renderCleanup(r)).not.toContain('本次任务是什么');
    expect(renderCleanup(r)).toContain('Project Fixture：仓库身份无法核实');
    expect(renderCleanup(r)).not.toContain('C:\\Users\\praise');
    expect(cleanupSignature(r)).toBe(cleanupSignature({ ...r, rows: [...r.rows, { id: 'main', outcome: 'protected' }] }));
  });
  it('branchFilter skips other local branches before any per-branch gh lookup', async () => {
    const f = fixture();
    git(f.repo, ['branch', 'feature/noise', 'main']);
    const logPath = join(f.tmp, 'gh.log');
    writeNodeShim(f.bin, 'gh', `import { appendFileSync, readFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(logPath)}, process.argv.slice(2).join(' ') + '\\n');\nprocess.stdout.write(readFileSync(${JSON.stringify(f.prPath)}, 'utf8'));\n`);
    await withFixture(f, async () => {
      const report = collectCleanup(f.config, { version: 2, resources: {} }, { branchFilter: new Set(['feature/task']) });
      expect(report.rows.map(r => r.branch).sort()).toEqual(['feature/task']);
      const heads = existsSync(logPath) ? readFileSync(logPath, 'utf8').split('\n').filter(l => l.includes('--head')).map(l => l.match(/--head (\S+)/)?.[1]).filter(Boolean) : [];
      expect(heads).toEqual(['feature/task']);
    });
  });
  it.runIf(process.platform === 'win32')('apply fails closed on Windows without deleting worktree or branch', async () => {
    const f = fixture({ dirty: true });
    await withFixture(f, async () => {
      const preview = await runCleanup(f.config);
      expect(preview.rows[0].outcome, preview.text).toBe('eligible');
      const result = await runCleanup(f.config, { apply: true });
      expect(result.rows[0].outcome).toBe('blocked');
      expect(existsSync(f.wt)).toBe(true);
      expect(git(f.repo, ['rev-parse', 'feature/task'])).toBe(f.head);
    });
  });
});

function writeConfig(f) {
  const path = join(f.tmp, 'cleanup.config.json');
  writeFileSync(path, `${JSON.stringify(f.config, null, 2)}\n`);
  return path;
}

function writeGh(f, { search = [], failSearch = false, prs } = {}) {
  const searchPath = join(f.tmp, 'search.json');
  writeFileSync(searchPath, JSON.stringify(search));
  const prPath = prs ? (writeFileSync(f.prPath, JSON.stringify(prs)), f.prPath) : f.prPath;
  const logPath = join(f.tmp, 'gh.log');
  writeNodeShim(f.bin, 'gh', `import { appendFileSync, readFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(logPath)}, args.join(' ') + '\\n');
if (args[0] === 'search') {
  ${failSearch ? "process.stderr.write('search failed\\n'); process.exit(1);" : `process.stdout.write(readFileSync(${JSON.stringify(searchPath)}, 'utf8')); process.exit(0);`}
}
process.stdout.write(readFileSync(${JSON.stringify(prPath)}, 'utf8'));
`);
  return logPath;
}

// 子代理记录整理按 HOME 找 Cindy 目录；给脚本一个只含空子代理目录的 HOME，结果不随本机或 CI 环境变化。
function runScript(f, args, extraEnv = {}) {
  const home = join(f.tmp, 'home');
  mkdirSync(join(home, 'Library', 'Application Support', 'Cindy', 'pi-agent-home', 'runtime'), { recursive: true });
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { ...process.env, HOME: home, USERPROFILE: home, PATH: prependPath(f.bin, process.env.PATH), NODE_ENV: 'test', ...extraEnv },
  });
}

function markWorktreeDoneToday(f) {
  const now = new Date();
  const day = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`;
  mkdirSync(dirname(f.config.statePath), { recursive: true, mode: 0o700 });
  writeFileSync(join(dirname(f.config.statePath), 'schedule.json'), JSON.stringify({ worktreeDay: day }));
}

describe('merged PR recent cleanup', () => {
  it('recent-check is not gated by the daily worktreeDue window and reports nothing to clean as exit 2', async () => {
    const f = fixture();
    const configPath = writeConfig(f);
    writeGh(f, { search: [] });
    markWorktreeDoneToday(f);
    await withFixture(f, async () => {
      const result = runScript(f, ['recent-check', '--config', configPath]);
      expect(result.status).toBe(2);
      expect(result.stdout).toContain('CINDY_PRECHECK_OK');
      const daily = runScript(f, ['check', '--config', configPath]);
      expect(daily.status).toBe(2);
      expect(daily.stdout).toContain('CINDY_PRECHECK_OK');
    });
  });
  it('hasLocalFeatureBranch treats an unreadable scan directory as possibly holding branches (#7)', () => {
    const config = { protectedBranches: ['main'] };
    expect(hasLocalFeatureBranch(config, () => ({ repos: [], errors: [] }))).toBe(false);
    expect(hasLocalFeatureBranch(config, () => ({ repos: [], errors: [{ path: '/x', reason: '目录不可读' }] }))).toBe(true);
  });
  it('recent-check does not query GitHub when no local feature branch is left (#7)', async () => {
    const f = fixture();
    git(f.repo, ['worktree', 'remove', '--force', f.wt]); git(f.repo, ['branch', '-D', 'feature/task']);
    const configPath = writeConfig(f);
    const logPath = writeGh(f, { search: [{ repository: { nameWithOwner: 'test/cleanup-fixture' }, number: 1, url: 'https://github.com/test/cleanup-fixture/pull/1' }] });
    markWorktreeDoneToday(f);
    await withFixture(f, async () => {
      const result = runScript(f, ['recent-check', '--config', configPath]);
      expect(result.status, result.stderr).toBe(2);
      expect(result.stdout).toContain('CINDY_PRECHECK_OK');
      expect(existsSync(logPath) ? readFileSync(logPath, 'utf8') : '').not.toMatch(/^search /m);
    });
  });
  it('recent-check exits 0 when a recently merged local branch is eligible', async () => {
    const f = fixture();
    const configPath = writeConfig(f);
    const logPath = writeGh(f, { search: [{ repository: { nameWithOwner: 'test/cleanup-fixture' }, number: 1, url: 'https://github.com/test/cleanup-fixture/pull/1' }] });
    markWorktreeDoneToday(f);
    await withFixture(f, async () => {
      const result = runScript(f, ['recent-check', '--config', configPath]);
      expect(result.stderr, result.stdout).not.toMatch(/用法/);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('CINDY_PRECHECK_OK');
      // gh search 的日期过滤是 --merged-at；写成 --merged <日期> 会被当成搜索词，真实环境永远返回空。
      const search = readFileSync(logPath, 'utf8').split('\n').find(l => l.startsWith('search '));
      expect(search).toMatch(/--merged-at >=\d{4}-\d{2}-\d{2}T/);
    });
  });
  it('recent-check still lets an eligible branch through when an unrelated directory cannot be verified', async () => {
    const f = fixture();
    mkdirSync(join(f.repo, 'stray')); writeFileSync(join(f.repo, 'stray', '.git'), 'gitdir: /nonexistent/worktree\n');
    const configPath = writeConfig(f);
    writeGh(f, { search: [{ repository: { nameWithOwner: 'test/cleanup-fixture' }, number: 1, url: 'https://github.com/test/cleanup-fixture/pull/1' }] });
    markWorktreeDoneToday(f);
    await withFixture(f, async () => {
      const result = runScript(f, ['recent-check', '--config', configPath]);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).not.toContain('CINDY_PRECHECK_OK');
      expect(result.stderr).toContain('仓库身份无法核实');
    });
  });
  it('recent-check stays fail-closed when gh search fails', async () => {
    const f = fixture();
    const configPath = writeConfig(f);
    writeGh(f, { failSearch: true });
    await withFixture(f, async () => {
      const result = runScript(f, ['recent-check', '--config', configPath]);
      expect(result.status).not.toBe(0);
      expect(result.status).not.toBe(2);
      expect(result.stdout).not.toContain('CINDY_PRECHECK_OK');
    });
  });
  posixApplyIt('recent applies through the shared lock and emits a cindy-script complete frame', async () => {
    const f = fixture({ dirty: true });
    const configPath = writeConfig(f);
    writeGh(f, { search: [{ repository: { nameWithOwner: 'test/cleanup-fixture' }, number: 1, url: 'https://github.com/test/cleanup-fixture/pull/1' }] });
    markWorktreeDoneToday(f);
    await withFixture(f, async () => {
      const result = runScript(f, ['recent', '--config', configPath], { CINDY_SCRIPT_PROTOCOL: '1' });
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
      const frame = JSON.parse(result.stdout.trim().split('\n').at(-1));
      expect(frame).toMatchObject({ protocol: 'cindy-script/1', type: 'complete' });
      expect(frame.resultText).toMatch(/PR #1/);
      expect(frame.resultText).toMatch(/feature\/task/);
      expect(existsSync(f.wt)).toBe(false);
      expect(git(f.repo, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])).toBe('main');
    });
  });
});

// #7：merged-cleanup 入口把 sweeper-gh 包装器放到 PATH 最前面（测试里不放）。
describe('#7 toSweeperPath', () => {
  const home = join('h');
  const dir = join(home, '.local', 'share', 'sweeper-gh', 'bin');
  const usrBin = join('usr', 'bin');
  const binDir = join('bin');
  const ghFile = join(dir, 'gh');
  it('装了包装器且不在测试里：包装器放到最前，原有重复项去掉', () => {
    expect(toSweeperPath({ path: [usrBin, dir, binDir].join(delimiter), home, exists: p => p === ghFile, env: {} })).toBe([dir, usrBin, binDir].join(delimiter));
  });
  it('没装包装器：PATH 不变', () => {
    expect(toSweeperPath({ path: [usrBin, binDir].join(delimiter), home, exists: () => false, env: {} })).toBe([usrBin, binDir].join(delimiter));
  });
  it('在测试里（VITEST）：PATH 不变，假 gh 照常生效', () => {
    expect(toSweeperPath({ path: [join('fake'), usrBin].join(delimiter), home, exists: () => true, env: { VITEST: 'true' } })).toBe([join('fake'), usrBin].join(delimiter));
  });
});

// #30 SC4：noOccupied() 忽略无关挂载点警告、对真实进程记录与 lsof 异常保持 fail-closed。
describe('noOccupied lsof parsing (#30 SC4)', () => {
  const target = '/home/ubuntu/worktree-a';
  const fuseWarning = "lsof: WARNING: can't stat() fuse.portal file system /run/user/1001/doc\n      Output information may be incomplete.\n";

  it('treats unrelated mount stat warning with empty stdout and exit 1 as idle', () => {
    const fakeSpawn = () => ({ status: 1, stdout: '', stderr: fuseWarning, error: null, signal: null });
    expect(noOccupied(target, { spawnFn: fakeSpawn, lsofBin: '/usr/bin/lsof' })).toBe(true);
    expect(isBenignLsofStderr(fuseWarning, target)).toBe(true);
  });

  it('treats any process record in stdout as occupied even when unrelated warnings are present', () => {
    const occupiedZero = () => ({ status: 0, stdout: 'p12345\ncnode\nn/home/ubuntu/worktree-a\n', stderr: '', error: null, signal: null });
    const occupiedOneWithWarn = () => ({ status: 1, stdout: 'p12345\ncnode\nn/home/ubuntu/worktree-a\n', stderr: fuseWarning, error: null, signal: null });
    expect(noOccupied(target, { spawnFn: occupiedZero, lsofBin: '/usr/bin/lsof' })).toBe(false);
    expect(noOccupied(target, { spawnFn: occupiedOneWithWarn, lsofBin: '/usr/bin/lsof' })).toBe(false);
  });

  it('stays fail-closed (occupied) on lsof errors, non-benign stderr, overlapping mount warning, or unparseable output', () => {
    // spawn error / ENOENT
    expect(noOccupied(target, { spawnFn: () => ({ status: null, stdout: '', stderr: '', error: new Error('ENOENT'), signal: null }), lsofBin: '/usr/bin/lsof' })).toBe(false);
    // exit code 2
    expect(noOccupied(target, { spawnFn: () => ({ status: 2, stdout: '', stderr: '', error: null, signal: null }), lsofBin: '/usr/bin/lsof' })).toBe(false);
    // signal / timeout
    expect(noOccupied(target, { spawnFn: () => ({ status: null, stdout: '', stderr: '', error: null, signal: 'SIGTERM' }), lsofBin: '/usr/bin/lsof' })).toBe(false);
    // unknown stderr error
    expect(noOccupied(target, { spawnFn: () => ({ status: 1, stdout: '', stderr: 'lsof: status error on /home/ubuntu/worktree-a: Permission denied\n', error: null, signal: null }), lsofBin: '/usr/bin/lsof' })).toBe(false);
    // warning whose mount overlaps target path (ancestor / same / child)
    const overlapping = "lsof: WARNING: can't stat() fuse.portal file system /home/ubuntu\n      Output information may be incomplete.\n";
    expect(noOccupied(target, { spawnFn: () => ({ status: 1, stdout: '', stderr: overlapping, error: null, signal: null }), lsofBin: '/usr/bin/lsof' })).toBe(false);
    // non-empty stdout without p<pid>
    expect(noOccupied(target, { spawnFn: () => ({ status: 1, stdout: 'garbage\n', stderr: '', error: null, signal: null }), lsofBin: '/usr/bin/lsof' })).toBe(false);
    // spawn throws synchronously
    expect(noOccupied(target, { spawnFn: () => { throw new Error('boom'); }, lsofBin: '/usr/bin/lsof' })).toBe(false);
  });
});
