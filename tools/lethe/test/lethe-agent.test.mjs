import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultCindyAppData, isForbiddenPath, normalizePathForCompare } from '../scripts/lib/cindy-profile.mjs';
import { evaluateSafetyGates } from '../scripts/lib/branch-equivalence.mjs';
import { lookupGitHubForkParent } from '../scripts/cleanup-provider.mjs';
import { buildProcessOccupancyProbe, collectInventory, executePlan } from '../scripts/lethe-agent.mjs';
import { readSessionsCrossPlatform, verifyCindySessionsSchema } from '../scripts/session-evidence.mjs';

const temps = [];
function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, '-c', 'commit.gpgsign=false', ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

function makeTempDir(prefix) {
  const d = mkdtempSync(join(tmpdir(), prefix));
  temps.push(d);
  return d;
}

function makeCindyDb(dbPath, rows = [], { dropWorkingDir = false } = {}) {
  const db = new DatabaseSync(dbPath);
  const cols = dropWorkingDir
    ? 'id TEXT PRIMARY KEY, status TEXT'
    : 'id TEXT PRIMARY KEY, status TEXT, source TEXT, working_dir TEXT, worktree_path TEXT, parent_session_id TEXT, remote_host_id TEXT, extra_dirs TEXT, writable_dirs TEXT, updated_at INTEGER, pr_number INTEGER, pr_repo TEXT';
  db.exec(`CREATE TABLE sessions (${cols});`);
  if (!dropWorkingDir) {
    const stmt = db.prepare('INSERT INTO sessions (id, status, source, working_dir, worktree_path) VALUES (?, ?, ?, ?, ?)');
    for (const r of rows) stmt.run(r.id, r.status, r.source || 'desktop', r.workingDir || '', r.worktreePath || '');
  }
  db.close();
}

afterEach(() => {
  while (temps.length) rmSync(temps.pop(), { recursive: true, force: true });
});

async function upstreamFixture() {
  const root = makeTempDir('lethe-upstream-');
  const source = join(root, 'source');
  const origin = join(root, 'origin.git');
  const upstream = join(root, 'upstream.git');
  const repo = join(root, 'Project Fixture');
  const appData = join(root, 'AppData');
  git(root, ['init', '--bare', '--initial-branch=main', origin]);
  git(root, ['init', '--bare', '--initial-branch=trunk', upstream]);
  git(root, ['init', '--initial-branch=main', source]);
  writeFileSync(join(source, 'origin.txt'), 'origin history\n');
  git(source, ['add', '.']);
  git(source, ['commit', '-m', 'origin only']);
  git(source, ['push', origin, 'main']);
  git(source, ['checkout', '--orphan', 'trunk']);
  git(source, ['rm', '-f', 'origin.txt']);
  writeFileSync(join(source, 'upstream.txt'), 'already published\n');
  git(source, ['add', '.']);
  git(source, ['commit', '-m', 'old upstream commit']);
  const published = git(source, ['rev-parse', 'HEAD']);
  git(source, ['branch', 'snapshot', published]);
  writeFileSync(join(source, 'upstream.txt'), 'new upstream default\n');
  git(source, ['commit', '-am', 'advance upstream default']);
  git(source, ['checkout', '-b', 'side', published]);
  writeFileSync(join(source, 'side.txt'), 'outside upstream default\n');
  git(source, ['add', '.']);
  git(source, ['commit', '-m', 'unmerged upstream branch']);
  git(source, ['push', upstream, 'trunk', 'snapshot', 'side']);

  git(root, ['clone', '--no-local', '--depth=1', origin, repo]);
  git(repo, ['remote', 'add', 'upstream', upstream]);
  git(repo, ['fetch', '--depth=1', 'upstream', 'trunk']);
  git(repo, ['fetch', '--depth=1', 'upstream', 'snapshot:refs/heads/task/old', 'side:refs/heads/task/side']);
  git(repo, ['symbolic-ref', 'refs/remotes/upstream/HEAD', 'refs/remotes/upstream/trunk']);
  expect(git(repo, ['rev-parse', '--is-shallow-repository'])).toBe('true');
  mkdirSync(join(appData, 'CindyGlobal'), { recursive: true });
  makeCindyDb(join(appData, 'CindyGlobal', 'cindy.db'));
  const opts = { aiAgentDir: root, extraRoots: [repo], appData, nowMs: Date.now() + 80 * 3_600_000,
    processProbe: { ok: true, checkPath: () => false } };

  return { root, repo, origin, upstream, appData, published, opts };
}

const branchByName = (report, name) => report.candidates.find(({ branch }) => branch === name);
const forkUrl = 'https://github.com/fixture-user/fork.git';
const parentUrl = 'https://github.com/fixture-org/parent.git';

function mockNetwork({ repo, origin, upstream }, { gitHub = false } = {}) {
  if (gitHub) {
    git(repo, ['remote', 'set-url', 'origin', forkUrl]);
    git(repo, ['remote', 'set-url', 'upstream', parentUrl]);
    git(repo, ['config', 'protocol.https.allow', 'never']);
  }
  const fetch = vi.fn((cwd, args) => {
    let argv = args;
    if (gitHub) {
      if (args[0] === 'ls-remote') argv = ['ls-remote', '--symref', upstream, 'HEAD'];
      else if (args[1] === '--prune') argv = ['fetch', '--prune', origin, 'refs/heads/main:refs/remotes/origin/main'];
      else argv = args.map((arg) => arg === forkUrl ? origin : arg === parentUrl ? upstream : arg);
    }
    try { return { ok: true, stdout: git(cwd, argv) }; }
    catch (error) { return { ok: false, stderr: String(error.stderr ?? '') }; }
  });
  return fetch;
}

const depthProbes = (network) => network.mock.calls.filter(([, args]) => args.some((arg) => arg.startsWith('--depth=')));

it.skipIf(process.platform === 'win32')('starts the inventory CLI with sweeper-gh first on PATH', async () => {
  const fixture = await upstreamFixture();
  const projects = join(fixture.root, 'Claude', 'projects');
  mkdirSync(projects, { recursive: true });
  git(projects, ['clone', fixture.origin, 'Project Path Check']);
  const fixtureHome = join(fixture.root, 'home');
  const appBin = join(fixtureHome, '.local', 'share', 'sweeper-gh', 'bin');
  const bin = join(fixture.root, 'bin');
  mkdirSync(appBin, { recursive: true });
  mkdirSync(bin);
  writeFileSync(join(appBin, 'gh'), '#!/bin/sh\nexit 42\n', { mode: 0o700 });
  const capture = join(fixture.root, 'captured-path');
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
  writeFileSync(join(bin, 'git'), `#!/bin/sh\nprintf '%s' "$PATH" > ${quote(capture)}\nexec ${quote(realGit)} "$@"\n`, { mode: 0o700 });
  const preload = join(fixture.root, 'home.cjs');
  writeFileSync(preload, `require('node:os').homedir = () => ${JSON.stringify(fixtureHome)}; require('node:module').syncBuiltinESMExports();`);
  const env = { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` };
  delete env.VITEST;
  const entry = fileURLToPath(new URL('../scripts/lethe-agent.mjs', import.meta.url));
  execFileSync(process.execPath, ['--require', preload, entry, 'inventory', '--ai-agent', fixture.root, '--no-fetch'], { env });
  expect(readFileSync(capture, 'utf8').split(delimiter)[0]).toBe(appBin);
});

it.skipIf(process.platform === 'win32')('skips the fork lookup when sweeper-gh is missing instead of invoking personal gh', () => {
  const dir = makeTempDir('lethe-fork-app-');
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const personal = join(dir, 'personal-called');
  const metadata = '{"full_name":"fixture-user/fork","fork":true,"parent":{"full_name":"fixture-org/parent"}}';
  writeFileSync(join(bin, 'gh'), `#!/bin/sh\ntouch '${personal}'\nprintf '%s' '${metadata}'\n`, { mode: 0o700 });
  vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH}`);
  try {
    expect(lookupGitHubForkParent(dir, forkUrl, { home: dir })).toBeNull();
    expect(existsSync(personal)).toBe(false);
  } finally { vi.unstubAllEnvs(); }
});

function shallowOriginNetwork(fixture, depth) {
  const network = mockNetwork(fixture);
  return vi.fn((cwd, args) => {
    if (args[0] === 'fetch' && args[1] === '--prune') {
      return network(cwd, ['fetch', `--depth=${depth}`, fixture.origin, '+refs/heads/main:refs/remotes/origin/main']);
    }
    return network(cwd, args);
  });
}

it('keeps verified containment after the origin default advances by one commit', async () => {
  const fixture = await upstreamFixture();
  const { origin, upstream, repo, opts } = fixture;
  git(repo, ['branch', '-D', 'task/side']);
  git(upstream, ['push', origin, '+refs/heads/trunk:refs/heads/main']);
  const firstNetwork = shallowOriginNetwork(fixture, 1);
  const first = await collectInventory({ ...opts, gitNetwork: firstNetwork });
  expect(branchByName(first, 'task/old').equivalence).toMatchObject({ kind: 'zero-ahead', containedBy: 'origin/main' });

  const author = join(fixture.root, 'origin-author');
  git(fixture.root, ['clone', origin, author]);
  git(author, ['commit', '--allow-empty', '-m', 'origin fast-forward']);
  git(author, ['push', 'origin', 'main']);
  const nextNetwork = shallowOriginNetwork(fixture, 2);
  const next = await collectInventory({ ...opts, gitNetwork: nextNetwork });
  const old = branchByName(next, 'task/old');
  expect(old.equivalence).toMatchObject({ kind: 'zero-ahead', containedBy: 'origin/main' });
  expect(evaluateSafetyGates(old).decision).toBe('reclaim');
  expect(nextNetwork.mock.calls.filter(([, args]) => args.includes('--depth=128'))).toHaveLength(0);
});

it('reprobes a previous negative after the origin default changes and contains the branch', async () => {
  const fixture = await upstreamFixture();
  const { origin, upstream, repo, opts } = fixture;
  git(repo, ['branch', '-D', 'task/side']);
  const gitNetwork = shallowOriginNetwork(fixture, 1);
  expect(branchByName(await collectInventory({ ...opts, gitNetwork }), 'task/old').equivalence.kind).toBe('shallow-unproven');
  git(upstream, ['push', origin, '+refs/heads/trunk:refs/heads/main']);
  const next = await collectInventory({ ...opts, gitNetwork });
  expect(branchByName(next, 'task/old').equivalence).toMatchObject({ kind: 'zero-ahead', containedBy: 'origin/main' });
  expect(gitNetwork.mock.calls.filter(([, args]) => args.includes('--depth=128'))).toHaveLength(2);
});

it('does not keep looking up upstream for the same confirmed negative', async () => {
  const fixture = await upstreamFixture();
  git(fixture.repo, ['branch', '-D', 'task/old']);
  const gitNetwork = mockNetwork(fixture, { gitHub: true });
  const lookupForkParent = vi.fn(() => 'fixture-org/parent');
  const scan = () => collectInventory({ ...fixture.opts, gitNetwork, lookupForkParent });
  expect(branchByName(await scan(), 'task/side').equivalence.kind).toBe('shallow-unproven');
  expect(branchByName(await scan(), 'task/side').equivalence.kind).toBe('shallow-unproven');
  expect(lookupForkParent).toHaveBeenCalledTimes(1);
  expect(gitNetwork.mock.calls.filter(([, args]) => args[0] === 'ls-remote')).toHaveLength(1);
});

it.each(['fixture-org/parent', null])('caches the fork relationship %s across inventory rounds with different tips', async (parent) => {
  const fixture = await upstreamFixture();
  git(fixture.repo, ['branch', '-D', 'task/old']);
  const gitNetwork = mockNetwork(fixture, { gitHub: true });
  const lookupForkParent = vi.fn(() => parent);
  const scan = (nowMs) => collectInventory({ ...fixture.opts, gitNetwork, lookupForkParent, nowMs });
  await scan(fixture.opts.nowMs);
  git(fixture.repo, ['checkout', 'task/side']);
  git(fixture.repo, ['commit', '--allow-empty', '-m', 'a new tip']);
  await scan(fixture.opts.nowMs + 1_800_000);
  expect(lookupForkParent).toHaveBeenCalledTimes(1);
});

it('does not use a local repository as the authoritative upstream', async () => {
  const { opts } = await upstreamFixture();
  expect(branchByName(await collectInventory(opts), 'task/old').equivalence.containedBy).toBeUndefined();
});

it('rejects a GitHub upstream outside the verified fork relationship', async () => {
  const fixture = await upstreamFixture();
  const gitNetwork = mockNetwork(fixture, { gitHub: true });
  const lookupForkParent = vi.fn(() => 'another-org/actual-parent');
  const report = await collectInventory({ ...fixture.opts, gitNetwork, lookupForkParent });
  expect(lookupForkParent).toHaveBeenCalledWith(expect.any(String), forkUrl);
  expect(branchByName(report, 'task/old').equivalence.containedBy).toBeUndefined();
  expect(gitNetwork.mock.calls.some(([, args]) => args[0] === 'ls-remote')).toBe(false);
});

it('keeps stale upstream tracking refs from granting proof in no-fetch mode', async () => {
  const { repo, published, opts } = await upstreamFixture();
  git(repo, ['update-ref', 'refs/remotes/upstream/trunk', published]);
  git(repo, ['branch', 'trunk', published]);
  const report = await collectInventory({ ...opts, fetchOrigin: false });
  expect(branchByName(report, 'task/old').equivalence.kind).toBe('shallow-unproven');
  expect(evaluateSafetyGates({ ...branchByName(report, 'trunk'), prLookup: { ok: true, open: false } }).decision).toBe('keep');
});

it('does not deepen or consult upstream for a diverged branch with an origin merge base', async () => {
  const fixture = await upstreamFixture();
  const { repo, upstream, opts } = fixture;
  git(repo, ['branch', '-D', 'task/old', 'task/side']);
  git(repo, ['checkout', '-b', 'task/wip', 'origin/main']);
  writeFileSync(join(repo, 'wip.txt'), 'unfinished\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'work in progress']);
  git(upstream, ['config', 'receive.shallowUpdate', 'true']);
  git(repo, ['push', upstream, '+HEAD:refs/heads/trunk']);
  git(repo, ['checkout', 'main']);
  const gitNetwork = mockNetwork(fixture);
  const lookupForkParent = vi.fn(() => 'fixture-org/parent');
  const report = await collectInventory({ ...opts, gitNetwork, lookupForkParent });
  expect(branchByName(report, 'task/wip').equivalence.kind).toBe('diverged');
  expect(lookupForkParent).not.toHaveBeenCalled();
  expect(depthProbes(gitNetwork)).toHaveLength(0);
});

it('preserves the checkout shallow boundary over repeated scans of isolated branches', async () => {
  const fixture = await upstreamFixture();
  const { repo, opts } = fixture;
  git(repo, ['branch', '-D', 'task/side']);
  const gitNetwork = mockNetwork(fixture);
  const path = git(repo, ['rev-parse', '--path-format=absolute', '--git-path', 'shallow']);
  const shallow = readFileSync(path, 'utf8');
  await collectInventory({ ...opts, gitNetwork });
  await collectInventory({ ...opts, gitNetwork });
  expect(depthProbes(gitNetwork)).toHaveLength(1);
  expect(git(repo, ['rev-parse', '--is-shallow-repository'])).toBe('true');
  expect(readFileSync(path, 'utf8')).toBe(shallow);
});

it('keeps new isolated tips after four history probes across inventory rounds', async () => {
  const fixture = await upstreamFixture();
  const { repo, opts } = fixture;
  git(repo, ['branch', '-D', 'task/side']);
  git(repo, ['checkout', 'task/old']);
  const gitNetwork = mockNetwork(fixture);
  let report;
  for (let i = 0; i < 5; i += 1) {
    git(repo, ['commit', '--allow-empty', '-m', `isolated tip ${i}`]);
    report = await collectInventory({ ...opts, gitNetwork });
  }
  expect(depthProbes(gitNetwork)).toHaveLength(4);
  const candidate = branchByName(report, 'task/old');
  expect(candidate.equivalence).toMatchObject({ kind: 'shallow-unproven', limitReached: true, reason: '浅克隆补取已达单仓累计上限' });
  expect(evaluateSafetyGates(candidate).decision).toBe('keep');
});

it('recovers a branch proved by the verified fork parent without deepening the checkout', async () => {
  const fixture = await upstreamFixture();
  const { repo, appData, published, opts } = fixture;
  const before = await collectInventory({ ...opts, fetchOrigin: false });
  expect(branchByName(before, 'task/old').equivalence.kind).toBe('shallow-unproven');
  git(repo, ['update-ref', 'refs/remotes/upstream/trunk', 'refs/heads/task/side']);
  git(repo, ['branch', 'trunk', published]);
  const gitNetwork = mockNetwork(fixture, { gitHub: true });
  const after = await collectInventory({ ...opts, gitNetwork, lookupForkParent: () => 'fixture-org/parent' });
  const candidate = after.candidates.find(({ branch }) => branch === 'task/old');
  expect(candidate).toMatchObject({ headOid: published, equivalence: { kind: 'zero-ahead', containedBy: 'upstream/trunk', upstreamVerified: true } });
  const subsequent = await collectInventory({ ...opts, gitNetwork, lookupForkParent: () => 'fixture-org/parent' });
  expect(branchByName(subsequent, 'task/old').equivalence).toEqual(candidate.equivalence);
  const verdict = evaluateSafetyGates({ ...candidate, prLookup: { ok: true, open: false } });
  expect(verdict).toMatchObject({ decision: 'reclaim', action: 'delete-branch' });
  expect(evaluateSafetyGates({ ...candidate, prLookup: { ok: true, open: true } }).decision).toBe('keep');
  const side = after.candidates.find(({ branch }) => branch === 'task/side');
  expect(evaluateSafetyGates(side)).toMatchObject({ decision: 'keep', action: 'none' });
  const base = after.candidates.find(({ branch }) => branch === 'trunk');
  expect(evaluateSafetyGates({ ...base, prLookup: { ok: true, open: false } }))
    .toMatchObject({ decision: 'keep', reasons: ['受保护分支（trunk）永不删除'] });
  const result = await executePlan({ actions: [{ ...candidate, action: verdict.action, pathKind: verdict.pathKind }] },
    { appData, processProbe: opts.processProbe });
  expect(result).toMatchObject({ reclaimed: 1, failed: 0 });
  expect(existsSync(result.results[0].receiptPath)).toBe(true);
  expect(git(repo, ['branch', '--list', 'task/old'])).toBe('');
});

describe('cross-platform cindy-profile & node:sqlite schema checks', () => {
  it('resolves platform Cindy appData and blocks forbidden LocationLock paths', () => {
    expect(defaultCindyAppData('win32', { APPDATA: 'C:\\Users\\Administrator\\AppData\\Roaming' }, 'C:\\Users\\Administrator')).toBe('C:\\Users\\Administrator\\AppData\\Roaming');
    expect(defaultCindyAppData('win32', {}, 'C:\\Users\\Administrator')).toBe('C:\\Users\\Administrator\\AppData\\Roaming');
    expect(defaultCindyAppData('darwin', {}, '/Users/praise')).toBe('/Users/praise/Library/Application Support');
    expect(defaultCindyAppData('linux', {}, '/home/praise')).toBe('/home/praise/.config');
    expect(isForbiddenPath('C:\\ProgramData\\LocationLock\\guard.ps1')).toBe(true);
    expect(isForbiddenPath('\\Praise\\LocationLock')).toBe(true);
    expect(normalizePathForCompare('D:\\Users\\Praise\\AI-Agent\\', 'win32')).toBe('d:/users/praise/ai-agent');
  });

  it('verifies valid Cindy SQLite schema via node:sqlite and fails closed on missing required columns', async () => {
    const dir = makeTempDir('lethe-db-');
    const goodDb = join(dir, 'cindy.db');
    makeCindyDb(goodDb, [{ id: 's1', status: 'archived', workingDir: '/repo', worktreePath: '/repo/.worktrees/wt1' }]);
    const okSchema = await verifyCindySessionsSchema(goodDb);
    expect(okSchema.ok).toBe(true);
    expect(okSchema.schemaCompatible).toBe(true);
    const read = await readSessionsCrossPlatform(goodDb);
    expect(read.ok).toBe(true);
    expect(read.rows).toHaveLength(1);

    const badDb = join(dir, 'bad.db');
    makeCindyDb(badDb, [], { dropWorkingDir: true });
    const badSchema = await verifyCindySessionsSchema(badDb);
    expect(badSchema.ok).toBe(false);
    expect(badSchema.reason).toBe('session-schema-unsupported');
  });

  it('matches both backslash Windows paths and Git Bash /d/... paths in Win32_Process probe and fails closed on error', () => {
    const winOk = buildProcessOccupancyProbe({
      platform: 'win32',
      spawnFn: () => ({
        status: 0,
        stdout: JSON.stringify([
          { ProcessId: 9991, Name: 'agy.exe', CommandLine: 'agy.exe --cwd D:\\Users\\praise\\AI-Agent\\Claude\\projects\\ProjectA\\.worktrees\\swarm-1' },
          { ProcessId: 9992, Name: 'bash.exe', CommandLine: 'bash -c "cd /d/Users/praise/AI-Agent/Claude/projects/ProjectA/.worktrees/bash-2 && npm test"' },
        ]),
        stderr: '',
      }),
    });
    expect(winOk.ok).toBe(true);
    expect(winOk.checkPath('D:\\Users\\praise\\AI-Agent\\Claude\\projects\\ProjectA\\.worktrees\\swarm-1')).toBe(true);
    expect(winOk.checkPath('D:\\Users\\praise\\AI-Agent\\Claude\\projects\\ProjectA\\.worktrees\\bash-2')).toBe(true);
    expect(winOk.checkPath('D:\\Users\\praise\\AI-Agent\\Claude\\projects\\ProjectA\\.worktrees\\idle-3')).toBe(false);

    const winFail = buildProcessOccupancyProbe({
      platform: 'win32',
      spawnFn: () => ({ status: 1, stdout: '', stderr: 'Access denied' }),
    });
    expect(winFail.ok).toBe(false);
    expect(winFail.checkPath('D:\\Users\\praise\\AI-Agent\\Claude\\projects\\ProjectA\\.worktrees\\any')).toBe('unknown');
  });
});

describe('scratch worktree removal re-checks HEAD (PR #18 review)', () => {
  it('does not remove a detached worktree that moved to another commit after it was judged', async () => {
    const root = makeTempDir('lethe-scratch-');
    const appData = join(root, 'AppData');
    mkdirSync(join(appData, 'CindyGlobal'), { recursive: true });
    makeCindyDb(join(appData, 'CindyGlobal', 'cindy.db'), []);
    const repo = join(root, 'repo');
    execFileSync('git', ['init', '-b', 'main', repo]);
    writeFileSync(join(repo, 'a.txt'), 'a\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'one']);
    const judged = git(repo, ['rev-parse', 'HEAD']);
    writeFileSync(join(repo, 'a.txt'), 'b\n');
    git(repo, ['commit', '-am', 'two']);
    const wt = join(repo, '.worktrees', 'scratch');
    git(repo, ['worktree', 'add', '--detach', wt, judged]);
    const action = { id: 'scratch-1', repoRoot: repo, commonDir: git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']), worktreePath: wt, branch: null, action: 'remove-scratch-worktree', pathKind: 'DETACHED_SCRATCH' };
    const opts = { appData, processProbe: { ok: true, checkPath: () => false } };

    git(wt, ['checkout', '--detach', 'main']);
    const moved = await executePlan({ actions: [{ ...action, headOid: judged }] }, opts);
    expect(moved.reclaimed).toBe(0);
    expect(moved.driftSkipped).toBe(1);
    expect(existsSync(wt)).toBe(true);

    const same = await executePlan({ actions: [{ ...action, headOid: git(wt, ['rev-parse', 'HEAD']) }] }, opts);
    expect(same.reclaimed).toBe(1);
    expect(existsSync(wt)).toBe(false);
  });
});

describe('lethe-agent inventory + execute E2E (with recovery & TOCTOU drift guard)', () => {
  it('collects Claude & Antigravity repos, reclaims squash-merged & zombie entries with recovery, and aborts on TOCTOU HEAD drift', async () => {
    const root = makeTempDir('lethe-agent-');
    const aiAgent = join(root, 'AI-Agent');
    const appData = join(root, 'AppData');
    const cindyDir = join(appData, 'CindyGlobal');
    mkdirSync(join(aiAgent, 'Claude', 'projects'), { recursive: true });
    mkdirSync(join(aiAgent, 'Antigravity', 'projects'), { recursive: true });
    mkdirSync(cindyDir, { recursive: true });

    const bare = join(root, 'origin.git');
    const repo = join(aiAgent, 'Claude', 'projects', 'Project Demo');
    execFileSync('git', ['init', '--bare', bare]);
    execFileSync('git', ['init', '-b', 'main', repo]);
    git(repo, ['remote', 'add', 'origin', bare]);
    writeFileSync(join(repo, 'index.js'), 'export const a = 1;\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init']);
    git(repo, ['push', '-u', 'origin', 'main']);

    // 1. Squash-merged branch in worktree
    const wtMerged = join(repo, '.worktrees', 'swarm-done');
    git(repo, ['worktree', 'add', '-b', 'swarm/done', wtMerged, 'main']);
    writeFileSync(join(wtMerged, 'done.js'), 'export const done = true;\n');
    git(wtMerged, ['add', 'done.js']);
    git(wtMerged, ['commit', '-m', 'done']);
    git(repo, ['merge', '--squash', 'swarm/done']);
    git(repo, ['commit', '-m', 'squash swarm/done']);
    git(repo, ['push', 'origin', 'main']);

    // 2. Branch that will drift before execute (TOCTOU test)
    const wtDrift = join(repo, '.worktrees', 'drift-case');
    git(repo, ['worktree', 'add', '-b', 'feat/drift', wtDrift, 'main']);
    writeFileSync(join(wtDrift, 'd.js'), 'v1\n');
    git(wtDrift, ['add', 'd.js']);
    git(wtDrift, ['commit', '-m', 'd v1']);

    // 3. Zombie registration (directory deleted manually)
    const wtZombie = join(repo, '.worktrees', 'zombie-wt');
    git(repo, ['worktree', 'add', '-b', 'feat/zombie', wtZombie, 'main']);
    rmSync(wtZombie, { recursive: true, force: true });

    const dbPath = join(cindyDir, 'cindy.db');
    makeCindyDb(dbPath, [{ id: 's-done', status: 'archived', workingDir: wtMerged, worktreePath: wtMerged }]);

    // Set mtime old so idleHours > 48
    const oldTime = new Date(Date.now() - 60 * 3_600_000);
    utimesSync(wtMerged, oldTime, oldTime);

    const inv = await collectInventory({
      aiAgentDir: aiAgent,
      fetchOrigin: false,
      appData,
      processProbe: { ok: true, checkPath: () => false },
    });

    expect(inv.repoCount).toBe(1);
    const doneCand = inv.candidates.find((c) => c.branch === 'swarm/done');
    const driftCand = inv.candidates.find((c) => c.branch === 'feat/drift');
    const zombieCand = inv.candidates.find((c) => c.kind === 'zombie-registration');
    expect(doneCand?.equivalence?.kind).toBe('merged-equivalent');
    expect(driftCand).toBeTruthy();
    expect(zombieCand).toBeTruthy();

    // Introduce TOCTOU drift on feat/drift AFTER inventory
    writeFileSync(join(wtDrift, 'd.js'), 'v2-new-work\n');
    git(wtDrift, ['add', 'd.js']);
    git(wtDrift, ['commit', '-m', 'd v2']);

    const recoveryRoot = join(root, 'recovery');
    const execRes = await executePlan(
      {
        actions: [
          { ...doneCand, action: 'remove-worktree-and-branch', pathKind: 'MERGED_EQUIVALENT' },
          { ...driftCand, action: 'remove-worktree-and-branch', pathKind: 'PR_MERGED' },
          { ...zombieCand, action: 'prune-zombie-registration', pathKind: 'ZOMBIE_REGISTRATION' },
        ],
      },
      {
        appData,
        recoveryRootOverride: recoveryRoot,
        processProbe: { ok: true, checkPath: () => false },
      },
    );

    expect(execRes.reclaimed).toBe(2);
    expect(execRes.driftSkipped).toBe(1);
    expect(execRes.failed).toBe(0);
    expect(existsSync(wtMerged)).toBe(false);
    expect(git(repo, ['branch', '--list', 'swarm/done'])).toBe('');
    // Drift branch must remain untouched!
    expect(existsSync(wtDrift)).toBe(true);
    expect(git(repo, ['branch', '--list', 'feat/drift'])).toContain('feat/drift');
    // Recovery receipt exists for reclaimed swarm/done
    const doneExec = execRes.results.find((r) => r.branch === 'swarm/done');
    expect(doneExec?.receiptPath && existsSync(doneExec.receiptPath)).toBe(true);
  });

  it('protects a newly created 0-commit branch off a 10-day-old main commit using reflog/ref mtime instead of commit timestamp', async () => {
    const root = makeTempDir('lethe-fresh-branch-');
    const aiAgent = join(root, 'AI-Agent');
    const repo = join(aiAgent, 'Claude', 'projects', 'Project OldMain');
    const bare = join(root, 'origin.git');
    mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init', '--bare', bare]);
    execFileSync('git', ['init', '-b', 'main', repo]);
    git(repo, ['remote', 'add', 'origin', bare]);
    writeFileSync(join(repo, 'README.md'), 'old base\n');
    git(repo, ['add', 'README.md']);
    const tenDaysAgoIso = new Date(Date.now() - 10 * 24 * 3_600_000).toISOString();
    execFileSync('git', ['-C', repo, '-c', 'commit.gpgsign=false', 'commit', '-m', 'old main commit'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
        GIT_AUTHOR_DATE: tenDaysAgoIso,
        GIT_COMMITTER_DATE: tenDaysAgoIso,
      },
    });
    git(repo, ['push', '-u', 'origin', 'main']);

    // Create a brand-new branch RIGHT NOW pointing at the 10-day-old main commit
    git(repo, ['branch', 'feat/just-started', 'main']);

    const appData = join(root, 'AppData');
    mkdirSync(join(appData, 'CindyGlobal'), { recursive: true });
    makeCindyDb(join(appData, 'CindyGlobal', 'cindy.db'), []);

    const inv = await collectInventory({
      aiAgentDir: aiAgent,
      fetchOrigin: false,
      appData,
      processProbe: { ok: true, checkPath: () => false },
    });
    const freshCand = inv.candidates.find((c) => c.branch === 'feat/just-started');
    expect(freshCand).toBeTruthy();
    expect(freshCand.idleHours).toBeLessThan(1);
    const verdict = evaluateSafetyGates(freshCand);
    expect(verdict.decision).toBe('keep');
  });

  it('deletes a branch-only candidate (worktreePath: null) with verified git bundle recovery receipt', async () => {
    const root = makeTempDir('lethe-branch-only-');
    const aiAgent = join(root, 'AI-Agent');
    const repo = join(aiAgent, 'Claude', 'projects', 'Project BranchOnly');
    const bare = join(root, 'origin.git');
    mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init', '--bare', bare]);
    execFileSync('git', ['init', '-b', 'main', repo]);
    git(repo, ['remote', 'add', 'origin', bare]);
    writeFileSync(join(repo, 'README.md'), 'base\n');
    git(repo, ['add', 'README.md']);
    git(repo, ['commit', '-m', 'init']);
    git(repo, ['push', '-u', 'origin', 'main']);

    // Create a branch-only ref (no linked worktree)
    git(repo, ['branch', 'feat/old-empty', 'main']);

    const appData = join(root, 'AppData');
    mkdirSync(join(appData, 'CindyGlobal'), { recursive: true });
    makeCindyDb(join(appData, 'CindyGlobal', 'cindy.db'), []);

    const inv = await collectInventory({
      aiAgentDir: aiAgent,
      fetchOrigin: false,
      appData,
      processProbe: { ok: true, checkPath: () => false },
    });
    const branchOnlyCand = inv.candidates.find((c) => c.branch === 'feat/old-empty');
    expect(branchOnlyCand).toBeTruthy();
    expect(branchOnlyCand.worktreePath).toBeNull();

    const recoveryRoot = join(root, 'recovery');
    const execRes = await executePlan(
      {
        actions: [
          { ...branchOnlyCand, action: 'delete-branch', pathKind: 'EMPTY_ABANDONED' },
        ],
      },
      {
        appData,
        recoveryRootOverride: recoveryRoot,
        processProbe: { ok: true, checkPath: () => false },
      },
    );

    expect(execRes.failed).toBe(0);
    expect(execRes.reclaimed).toBe(1);
    expect(git(repo, ['branch', '--list', 'feat/old-empty'])).toBe('');
    const receiptPath = execRes.results[0]?.receiptPath;
    expect(receiptPath && existsSync(receiptPath)).toBe(true);
  });

  it('discovers tools/* repos, counts >30d expired recovery items, and safely captures worktree recovery under win32 mode without POSIX 0o077 failure', async () => {
    const root = makeTempDir('lethe-tools-win32-');
    const aiAgent = join(root, 'AI-Agent');
    const toolRepo = join(aiAgent, 'Claude', 'capabilities', 'source', 'tools', 'worktree-patrol');
    const bare = join(root, 'origin.git');
    mkdirSync(toolRepo, { recursive: true });
    execFileSync('git', ['init', '--bare', bare]);
    execFileSync('git', ['init', '-b', 'main', toolRepo]);
    git(toolRepo, ['remote', 'add', 'origin', bare]);
    writeFileSync(join(toolRepo, 'index.js'), 'v1\n');
    git(toolRepo, ['add', 'index.js']);
    git(toolRepo, ['commit', '-m', 'init']);
    git(toolRepo, ['push', '-u', 'origin', 'main']);

    const wtWin = join(toolRepo, '.worktrees', 'feat-win-wt');
    git(toolRepo, ['worktree', 'add', '-b', 'feat/win-wt', wtWin, 'main']);

    const appData = join(root, 'AppData');
    const recoveryRoot = join(appData, 'CindyGlobal', 'worktree-recycle', 'patrol-recovery');
    mkdirSync(recoveryRoot, { recursive: true, mode: 0o755 });
    const expiredItem = join(recoveryRoot, 'old-bundle-40d');
    mkdirSync(expiredItem, { recursive: true });
    const fortyDaysAgo = new Date(Date.now() - 40 * 86_400_000);
    utimesSync(expiredItem, fortyDaysAgo, fortyDaysAgo);
    makeCindyDb(join(appData, 'CindyGlobal', 'cindy.db'), []);

    const inv = await collectInventory({
      aiAgentDir: aiAgent,
      fetchOrigin: false,
      appData,
      processProbe: { ok: true, checkPath: () => false },
    });
    expect(inv.repoCount).toBe(1);
    expect(inv.expiredRecoveryCount).toBe(1);
    const wtCand = inv.candidates.find((c) => c.branch === 'feat/win-wt');
    expect(wtCand).toBeTruthy();

    // Execute worktree+branch removal under win32 mode (simulating Windows NTFS without POSIX 0700 bits)
    const execRes = await executePlan(
      {
        actions: [{ ...wtCand, action: 'remove-worktree-and-branch', pathKind: 'PR_MERGED' }],
      },
      {
        platform: 'win32',
        appData,
        recoveryRootOverride: recoveryRoot,
        processProbe: { ok: true, checkPath: () => false },
      },
    );
    expect(execRes.failed).toBe(0);
    expect(execRes.reclaimed).toBe(1);
    expect(execRes.expiredRecoveryPruned).toBe(1);
    expect(existsSync(expiredItem)).toBe(false);
    expect(existsSync(wtWin)).toBe(false);
    expect(git(toolRepo, ['branch', '--list', 'feat/win-wt'])).toBe('');
    expect(execRes.results[0]?.receiptPath && existsSync(execRes.results[0].receiptPath)).toBe(true);
  });
});
