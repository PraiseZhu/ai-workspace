import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { buildCentralPrResolver, evaluateWakeDecision, formatArchivedSessionSummary, runFleetSweeper, toArchiveCandidates } from '../scripts/fleet-sweeper.mjs';
import { canArchiveWorktreeSessions, evaluateSafetyGates } from '../scripts/lib/branch-equivalence.mjs';
import { collectInventory, executePlan } from '../scripts/lethe-agent.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const RECOVERY_CLI = resolve(HERE, '..', 'scripts', 'cleanup-recovery.mjs');
const CLEAN_PROBE = { ok: true, checkPath: () => false };

const temps = [];
function makeTempDir(prefix = 'lethe-arch-') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length) {
    rmSync(temps.pop(), { recursive: true, force: true });
  }
});

function git(cwd, args) {
  const r = spawnSync('git', ['-C', cwd, '-c', 'commit.gpgsign=false', ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_TERMINAL_PROMPT: '0',
    },
  });
  if (r.error || r.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed in ${cwd}: ${r.stderr || r.error?.message}`);
  }
  return (r.stdout || '').trim();
}

function branches(repo) {
  return git(repo, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])
    .split(/\r?\n/)
    .filter(Boolean)
    .sort();
}

function createFixture({ repoName = 'Project Demo', originUrl = null } = {}) {
  const root = makeTempDir('lethe-arch-fix-');
  const aiAgentDir = join(root, 'AI-Agent');
  const projectsDir = join(aiAgentDir, 'Claude', 'projects');
  const bare = join(root, 'origin.git');
  const repo = join(projectsDir, repoName);
  const appData = join(root, 'AppData');
  const cindyDir = join(appData, 'CindyGlobal');
  const recoveryRoot = join(root, 'recovery');
  const stateDir = join(root, 'state');

  mkdirSync(projectsDir, { recursive: true });
  mkdirSync(cindyDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  git(root, ['init', '--bare', '-b', 'main', bare]);
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['remote', 'add', 'origin', bare]);
  writeFileSync(join(repo, '.gitignore'), 'node_modules/\n.env.local\n');
  writeFileSync(join(repo, 'README.md'), 'init\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'init']);
  git(repo, ['push', '-u', 'origin', 'main']);
  git(repo, ['remote', 'set-head', 'origin', 'main']);
  if (originUrl) {
    git(repo, ['remote', 'set-url', 'origin', originUrl]);
  }
  return { root, aiAgentDir, projectsDir, bare, repo, appData, cindyDir, recoveryRoot, stateDir };
}

function createSessionDb(dir, rows = [], { filename = 'cindy.db', prRefs = [], legacyNoRemoteHost = false } = {}) {
  const dbPath = join(dir, filename);
  const db = new DatabaseSync(dbPath);
  if (legacyNoRemoteHost) {
    db.exec('CREATE TABLE sessions (id TEXT, status TEXT, working_dir TEXT, worktree_path TEXT);');
    const stmt = db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?)');
    for (const r of rows) {
      stmt.run(r.id, r.status ?? null, r.workingDir ?? null, r.worktreePath ?? null);
    }
  } else {
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        status TEXT,
        source TEXT,
        working_dir TEXT,
        worktree_path TEXT,
        remote_host_id TEXT,
        parent_session_id TEXT,
        extra_dirs TEXT,
        writable_dirs TEXT
      );
      CREATE TABLE session_pr_refs (
        session_id TEXT,
        owner TEXT,
        repo TEXT,
        pr_number INTEGER,
        removed_at INTEGER
      );
    `);
    const ins = db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (const r of rows) {
      ins.run(
        r.id,
        r.status === undefined ? 'archived' : r.status,
        r.source ?? 'desktop',
        r.workingDir ?? null,
        r.worktreePath ?? null,
        r.remoteHostId ?? null,
        r.parentSessionId ?? null,
        r.extraDirs ? JSON.stringify(r.extraDirs) : null,
        r.writableDirs ? JSON.stringify(r.writableDirs) : null,
      );
    }
    const insPr = db.prepare('INSERT INTO session_pr_refs VALUES (?, ?, ?, ?, ?)');
    for (const p of prRefs) {
      insPr.run(p.sessionId, p.owner, p.repo, p.number, p.removedAt ?? null);
    }
  }
  db.close();
  return dbPath;
}

function makeDeviceAdapters(f, {
  dbPath,
  resolvePr = () => ({ ok: true, open: false, state: null, number: null }),
  deviceId = 'm3max',
  executeOpts = {},
} = {}) {
  return {
    selfId: deviceId,
    collectDevice: async () => ({
      online: true,
      inventory: await collectInventory({
        aiAgentDir: f.aiAgentDir,
        fetchOrigin: false,
        appData: f.appData,
        databasesOverride: dbPath === null ? [] : [dbPath],
        processProbe: CLEAN_PROBE,
      }),
    }),
    executeDevice: async (_dev, _self, plan) => executePlan(plan, {
      dryRun: false,
      appData: f.appData,
      databasesOverride: dbPath === null ? [] : [dbPath],
      recoveryRootOverride: f.recoveryRoot,
      processProbe: CLEAN_PROBE,
      ...executeOpts,
    }),
    resolvePr,
    prStateOf: () => 'UNKNOWN',
    runCloud: () => ({ ok: true, freeBytes: null, removed: [] }),
  };
}

function baseFleetConfig(f, deviceId = 'm3max') {
  return {
    stateDir: f.stateDir,
    policy: { scratchIdleHours: 24, equivalentBranchIdleHours: 48, emptyBranchProtectHours: 72, protectedBranches: ['main', 'master'] },
    thresholds: { defaultMinFreeGb: 0, maxRecoveryGb: 25, staleDirtyBacklogDays: 7 },
    workstations: [{ id: deviceId, os: process.platform, aiAgentDir: f.aiAgentDir, minFreeGb: 0 }],
  };
}

describe('fleet-sweeper archived-session no-PR branch cleanup (#29)', () => {
  it('SC1: tick directly deletes archived/deleted session branches and clean residual worktrees on default without saving recovery', async () => {
    const f = createFixture();
    // 1. archived orphan branch at main
    git(f.repo, ['branch', 'cindy/noble-borg', 'main']);
    // 2. deleted session orphan branch at main
    git(f.repo, ['branch', 'cindy/deleted-sess', 'main']);
    // 3. archived session with clean residual .cindy-worktrees/<name> + regenerable ignored node_modules
    const cleanWt = join(f.repo, '.cindy-worktrees', 'silly-knuth');
    git(f.repo, ['worktree', 'add', '-q', '-b', 'cindy/silly-knuth', cleanWt, 'main']);
    mkdirSync(join(cleanWt, 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(cleanWt, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n');
    // 4. historical xdt/<name> with clean .xdt-worktrees/<name>
    const xdtWt = join(f.repo, '.xdt-worktrees', 'legacy-slot');
    git(f.repo, ['worktree', 'add', '-q', '-b', 'xdt/legacy-slot', xdtWt, 'main']);

    const dbPath = createSessionDb(f.cindyDir, [
      { id: 's-borg', status: 'archived', worktreePath: join(f.repo, '.cindy-worktrees', 'noble-borg') },
      { id: 's-del', status: 'deleted', worktreePath: join(f.repo, '.cindy-worktrees', 'deleted-sess') },
      { id: 's-knuth', status: 'archived', worktreePath: cleanWt },
      { id: 's-xdt', status: 'archived', worktreePath: xdtWt },
    ]);

    const report = await runFleetSweeper({
      mode: 'tick',
      configOverride: baseFleetConfig(f),
      skipCloud: true,
      adapters: makeDeviceAdapters(f, { dbPath }),
    });

    expect(report.status).toBe('OK');
    expect(report.devices.m3max.reclaimed).toBe(4);
    expect(report.devices.m3max.archivedSession).toMatchObject({
      planned: 4,
      plannedDirect: 4,
      plannedPreserve: 0,
      reclaimed: 4,
      directDeleted: 4,
      recoverySaved: 0,
      kept: 0,
      blocked: 0,
    });
    expect(branches(f.repo)).toEqual(['main']);
    expect(existsSync(cleanWt)).toBe(false);
    expect(existsSync(xdtWt)).toBe(false);
    expect(existsSync(f.recoveryRoot)).toBe(false);
    expect(report.devices.m3max.execResults.every((r) => r.savedRecovery === false && r.receiptPath === null)).toBe(true);
  });

  it('SC2: saves verified recovery pack before deleting unique commits or uncommitted changes and restores via cleanup-recovery CLI', async () => {
    const f = createFixture();
    // 1. orphan branch with unique commit (works on all platforms including win32)
    git(f.repo, ['checkout', '-q', '-b', 'cindy/orphan-commit']);
    writeFileSync(join(f.repo, 'orphan.txt'), 'unique orphan commit\n');
    git(f.repo, ['add', 'orphan.txt']);
    git(f.repo, ['commit', '-m', 'orphan work']);
    const orphanHead = git(f.repo, ['rev-parse', 'HEAD']);
    git(f.repo, ['checkout', '-q', 'main']);

    // 2. worktree with unique commit + uncommitted modified + untracked + non-regenerable ignored .env.local
    const wipWt = join(f.repo, '.cindy-worktrees', 'wip-work');
    git(f.repo, ['worktree', 'add', '-q', '-b', 'cindy/wip-work', wipWt, 'main']);
    writeFileSync(join(wipWt, 'feature.txt'), 'committed work\n');
    git(wipWt, ['add', 'feature.txt']);
    git(wipWt, ['commit', '-m', 'wip commit']);
    const wipHead = git(wipWt, ['rev-parse', 'HEAD']);
    writeFileSync(join(wipWt, 'feature.txt'), 'committed work + local edit\n');
    writeFileSync(join(wipWt, 'notes-untracked.txt'), 'untracked note\n');
    writeFileSync(join(wipWt, '.env.local'), 'SECRET_KEY=demo-value\n');

    // 3. worktree at main (0 unique commits) with dirty edit
    const dirtyMainWt = join(f.repo, '.cindy-worktrees', 'dirty-on-main');
    git(f.repo, ['worktree', 'add', '-q', '-b', 'cindy/dirty-on-main', dirtyMainWt, 'main']);
    writeFileSync(join(dirtyMainWt, 'README.md'), 'dirty edit on main\n');

    const dbPath = createSessionDb(f.cindyDir, [
      { id: 's-orphan', status: 'archived', worktreePath: join(f.repo, '.cindy-worktrees', 'orphan-commit') },
      { id: 's-wip', status: 'archived', worktreePath: wipWt },
      { id: 's-dirty', status: 'archived', worktreePath: dirtyMainWt },
    ]);

    let worktreeCaptureCalls = 0;
    let worktreeVerifyCalls = 0;
    const { captureRecovery, verifyRecovery } = await import('../scripts/cleanup-recovery.mjs');
    const report = await runFleetSweeper({
      mode: 'tick',
      configOverride: baseFleetConfig(f),
      skipCloud: true,
      adapters: makeDeviceAdapters(f, {
        dbPath,
        executeOpts: {
          captureRecoveryFn: (opts) => { worktreeCaptureCalls += 1; return captureRecovery(opts); },
          verifyRecoveryFn: (p, opts) => { worktreeVerifyCalls += 1; return verifyRecovery(p, opts); },
        },
      }),
    });

    const resultsByBranch = Object.fromEntries(report.devices.m3max.execResults.map((r) => [r.branch, r]));

    // Orphan branch is preserved via branch.bundle and deleted on every platform
    expect(resultsByBranch['cindy/orphan-commit']).toMatchObject({
      outcome: 'reclaimed',
      pathKind: 'ARCHIVED_SESSION',
      savedRecovery: true,
      skipRecovery: false,
    });
    expect(existsSync(resultsByBranch['cindy/orphan-commit'].bundlePath)).toBe(true);
    expect(branches(f.repo)).not.toContain('cindy/orphan-commit');
    git(f.repo, ['fetch', resultsByBranch['cindy/orphan-commit'].bundlePath, 'refs/heads/cindy/orphan-commit:refs/heads/restored-orphan']);
    expect(git(f.repo, ['rev-parse', 'refs/heads/restored-orphan'])).toBe(orphanHead);

    if (process.platform === 'win32') {
      // On Windows, dirty worktrees fail-closed to protect uncommitted changes
      expect(existsSync(wipWt)).toBe(true);
      expect(existsSync(dirtyMainWt)).toBe(true);
      return;
    }

    expect(worktreeCaptureCalls).toBe(2);
    expect(worktreeVerifyCalls).toBe(2);
    expect(report.devices.m3max.archivedSession).toMatchObject({
      planned: 3,
      plannedDirect: 0,
      plannedPreserve: 3,
      reclaimed: 3,
      directDeleted: 0,
      recoverySaved: 3,
    });
    expect(existsSync(wipWt)).toBe(false);
    expect(existsSync(dirtyMainWt)).toBe(false);
    expect(branches(f.repo)).toEqual(['main', 'restored-orphan']);

    // Verify and restore wip-work via scripts/cleanup-recovery.mjs CLI
    const wipReceipt = resultsByBranch['cindy/wip-work'].receiptPath;
    expect(existsSync(wipReceipt)).toBe(true);
    const verifyOut = JSON.parse(execFileSync(process.execPath, [RECOVERY_CLI, 'verify', '--receipt', wipReceipt], { encoding: 'utf8' }));
    expect(verifyOut).toMatchObject({ ok: true });

    const restoreDest = join(f.root, 'restored-wip');
    const restoreOut = JSON.parse(execFileSync(process.execPath, [RECOVERY_CLI, 'restore', '--receipt', wipReceipt, '--dest', restoreDest], { encoding: 'utf8' }));
    expect(restoreOut).toMatchObject({ ok: true });
    expect(git(restoreDest, ['rev-parse', 'HEAD'])).toBe(wipHead);
    expect(readFileSync(join(restoreDest, 'feature.txt'), 'utf8')).toBe('committed work + local edit\n');
    expect(readFileSync(join(restoreDest, 'notes-untracked.txt'), 'utf8')).toBe('untracked note\n');
    expect(readFileSync(join(restoreDest, '.env.local'), 'utf8')).toBe('SECRET_KEY=demo-value\n');

    // Verify and restore dirty-on-main too
    const dirtyReceipt = resultsByBranch['cindy/dirty-on-main'].receiptPath;
    const restoreDirtyDest = join(f.root, 'restored-dirty-main');
    const restoreDirtyOut = JSON.parse(execFileSync(process.execPath, [RECOVERY_CLI, 'restore', '--receipt', dirtyReceipt, '--dest', restoreDirtyDest], { encoding: 'utf8' }));
    expect(restoreDirtyOut).toMatchObject({ ok: true });
    expect(readFileSync(join(restoreDirtyDest, 'README.md'), 'utf8')).toBe('dirty edit on main\n');
  });

  it('SC2 contract: aborts without touching branch or worktree when recovery capture fails', async () => {
    const f = createFixture();
    // Orphan branch with unique commit
    git(f.repo, ['checkout', '-q', '-b', 'cindy/fail-orphan']);
    writeFileSync(join(f.repo, 'a.txt'), 'a\n');
    git(f.repo, ['add', 'a.txt']);
    git(f.repo, ['commit', '-m', 'orphan']);
    git(f.repo, ['checkout', '-q', 'main']);

    // Dirty worktree
    const wt = join(f.repo, '.cindy-worktrees', 'fail-wt');
    git(f.repo, ['worktree', 'add', '-q', '-b', 'cindy/fail-wt', wt, 'main']);
    writeFileSync(join(wt, 'payload.txt'), 'must not lose this data\n');

    const dbPath = createSessionDb(f.cindyDir, [
      { id: 's-fo', status: 'archived', worktreePath: join(f.repo, '.cindy-worktrees', 'fail-orphan') },
      { id: 's-fw', status: 'archived', worktreePath: wt },
    ]);

    const report = await runFleetSweeper({
      mode: 'tick',
      configOverride: baseFleetConfig(f),
      skipCloud: true,
      adapters: makeDeviceAdapters(f, {
        dbPath,
        executeOpts: {
          maxRecoveryBytes: 1,
          captureBranchOnlyRecoveryFn: () => { throw new Error('simulated branch bundle capture failure'); },
        },
      }),
    });

    expect(report.status).toBe('ERROR');
    expect(report.devices.m3max.reclaimed).toBe(0);
    expect(report.devices.m3max.failed).toBeGreaterThanOrEqual(1);
    expect(branches(f.repo)).toContain('cindy/fail-orphan');
    expect(branches(f.repo)).toContain('cindy/fail-wt');
    expect(existsSync(wt)).toBe(true);
    expect(readFileSync(join(wt, 'payload.txt'), 'utf8')).toBe('must not lose this data\n');
  });

  it('SC3: preserves all PR #28 protections under fleet-sweeper tick (active/child/subdir/open PR/keep/sentinel/locked/primary/default/reused slot/manual wt/unowned)', async () => {
    const f = createFixture({ originUrl: 'git@github.com:PraiseZhu/demo.git' });
    // Secondary repo to verify cross-repo same worktree name is NOT matched
    const otherRepo = join(f.projectsDir, 'Project Other');
    mkdirSync(otherRepo, { recursive: true });
    git(otherRepo, ['init', '-b', 'main']);
    writeFileSync(join(otherRepo, 'x.txt'), 'x\n');
    git(otherRepo, ['add', '.']);
    git(otherRepo, ['commit', '-m', 'init']);

    // 1. Active owner session
    git(f.repo, ['branch', 'cindy/active-sess', 'main']);
    // 2. Archived parent with active child session
    git(f.repo, ['branch', 'cindy/has-live-child', 'main']);
    // 3. Archived owner with active session referencing subdirectory via working_dir
    const activeSubWt = join(f.repo, '.cindy-worktrees', 'active-sub');
    git(f.repo, ['worktree', 'add', '-q', '-b', 'cindy/active-sub', activeSubWt, 'main']);
    mkdirSync(join(activeSubWt, 'packages', 'app'), { recursive: true });
    // 4. Open PR by branch name
    git(f.repo, ['branch', 'cindy/open-branch-pr', 'main']);
    // 5. Open PR by commit SHA (different remote branch name)
    git(f.repo, ['checkout', '-q', '-b', 'cindy/open-commit-pr']);
    writeFileSync(join(f.repo, 'c.txt'), 'commit pr\n');
    git(f.repo, ['add', 'c.txt']);
    git(f.repo, ['commit', '-m', 'open commit pr']);
    const openCommitSha = git(f.repo, ['rev-parse', 'HEAD']);
    git(f.repo, ['checkout', '-q', 'main']);
    // 6. Open PR recorded in session_pr_refs
    git(f.repo, ['branch', 'cindy/open-session-pr', 'main']);
    // 7. keep in branch name
    git(f.repo, ['branch', 'cindy/keep-branch', 'main']);
    // 8. .worktree-keep sentinel
    const keepWt = join(f.repo, '.cindy-worktrees', 'sentinel-wt');
    git(f.repo, ['worktree', 'add', '-q', '-b', 'cindy/sentinel-wt', keepWt, 'main']);
    writeFileSync(join(keepWt, '.worktree-keep'), 'do not remove\n');
    // 9. locked worktree
    const lockedWt = join(f.repo, '.cindy-worktrees', 'locked-wt');
    git(f.repo, ['worktree', 'add', '-q', '-b', 'cindy/locked-wt', lockedWt, 'main']);
    git(f.repo, ['worktree', 'lock', lockedWt]);
    // 10. Reused managed slot checked out onto another archived managed branch
    const slotA = join(f.repo, '.cindy-worktrees', 'slot-a');
    const slotB = join(f.repo, '.cindy-worktrees', 'slot-b');
    git(f.repo, ['worktree', 'add', '-q', '-b', 'cindy/slot-b', slotA, 'main']);
    // 11. Reused managed slot checked out onto non-managed feature branch
    const oldSlot = join(f.repo, '.cindy-worktrees', 'old-slot');
    git(f.repo, ['worktree', 'add', '-q', '-b', 'feat/reused-idea', oldSlot, 'main']);
    // 12. Archived managed branch checked out in manual worktree
    const manualWt = join(f.repo, '.worktrees', 'manual-slot');
    git(f.repo, ['worktree', 'add', '-q', '-b', 'cindy/manual-br', manualWt, 'main']);
    // 13. Unowned branch (archived session exists only in Project Other with same name)
    git(f.repo, ['branch', 'cindy/other-repo-only', 'main']);
    // 14. Primary checkout switched onto archived session branch
    git(f.repo, ['checkout', '-q', '-b', 'cindy/on-primary']);

    const dbPath = createSessionDb(
      f.cindyDir,
      [
        { id: 's-active', status: 'active', worktreePath: join(f.repo, '.cindy-worktrees', 'active-sess') },
        { id: 's-parent', status: 'archived', worktreePath: join(f.repo, '.cindy-worktrees', 'has-live-child') },
        { id: 's-child', status: 'active', parentSessionId: 's-parent' },
        { id: 's-sub-owner', status: 'archived', worktreePath: activeSubWt },
        { id: 's-sub-live', status: 'active', workingDir: join(activeSubWt, 'packages', 'app') },
        { id: 's-open-br', status: 'archived', worktreePath: join(f.repo, '.cindy-worktrees', 'open-branch-pr') },
        { id: 's-open-cm', status: 'archived', worktreePath: join(f.repo, '.cindy-worktrees', 'open-commit-pr') },
        { id: 's-open-ref', status: 'archived', worktreePath: join(f.repo, '.cindy-worktrees', 'open-session-pr') },
        { id: 's-keep', status: 'archived', worktreePath: join(f.repo, '.cindy-worktrees', 'keep-branch') },
        { id: 's-sentinel', status: 'archived', worktreePath: keepWt },
        { id: 's-locked', status: 'archived', worktreePath: lockedWt },
        { id: 's-slot-a', status: 'archived', worktreePath: slotA },
        { id: 's-slot-b', status: 'archived', worktreePath: slotB },
        { id: 's-old-slot', status: 'archived', worktreePath: oldSlot },
        { id: 's-manual-owner', status: 'archived', worktreePath: join(f.repo, '.cindy-worktrees', 'manual-br') },
        { id: 's-other-repo', status: 'archived', worktreePath: join(otherRepo, '.cindy-worktrees', 'other-repo-only') },
        { id: 's-primary', status: 'archived', worktreePath: join(f.repo, '.cindy-worktrees', 'on-primary') },
      ],
      {
        prRefs: [{ sessionId: 's-open-ref', owner: 'PraiseZhu', repo: 'demo', number: 404 }],
      },
    );

    const resolvePr = buildCentralPrResolver({
      lookupBranch: (_cwd, _remote, name) => {
        if (name === 'cindy/open-branch-pr') return { ok: true, open: true, merged: [], closed: [], reason: 'PR 尚未合并（#101）' };
        return { ok: true, open: false, merged: [], closed: [] };
      },
      lookupCommit: (_cwd, _remote, sha) => {
        if (sha === openCommitSha) {
          return { ok: true, prs: [{ number: 202, state: 'OPEN', headRef: 'feat/renamed-pr', headSha: openCommitSha }] };
        }
        return { ok: true, prs: [] };
      },
      lookupNumber: (_cwd, _remote, num) => {
        if (num === 404) return { ok: true, kind: 'pr', prs: [{ number: 404, state: 'OPEN' }] };
        return { ok: true, kind: 'none', prs: [] };
      },
    });

    const beforeBranches = branches(f.repo);
    const inv = await collectInventory({
      aiAgentDir: f.aiAgentDir,
      fetchOrigin: false,
      appData: f.appData,
      databasesOverride: [dbPath],
      processProbe: CLEAN_PROBE,
    });
    const policy = baseFleetConfig(f).policy;
    const verdictByBranch = Object.fromEntries(
      inv.candidates
        .filter((c) => c.kind === 'branch' && c.repoName === 'Project Demo')
        .map((c) => [c.branch, { cand: c, verdict: evaluateSafetyGates({ ...c, prLookup: resolvePr(c) }, policy) }]),
    );

    // Assert every protection independently (none masked by an unrelated repo-wide active session)
    expect(verdictByBranch['cindy/active-sess'].verdict).toMatchObject({ decision: 'keep', reasons: ['存在未归档的活跃关联会话'] });
    expect(verdictByBranch['cindy/has-live-child'].verdict).toMatchObject({ decision: 'keep', reasons: ['用过这个工作树的会话还没归档'] });
    expect(verdictByBranch['cindy/active-sub'].verdict).toMatchObject({ decision: 'keep', reasons: ['存在未归档的活跃关联会话'] });
    expect(verdictByBranch['cindy/open-branch-pr'].verdict).toMatchObject({ decision: 'keep', reasons: ['PR 尚未合并（#101）'] });
    expect(verdictByBranch['cindy/open-commit-pr'].verdict).toMatchObject({ decision: 'keep', reasons: ['PR 尚未合并（#202）'] });
    expect(verdictByBranch['cindy/open-session-pr'].verdict).toMatchObject({ decision: 'keep', reasons: ['PR 尚未合并（#404）'] });
    expect(verdictByBranch['cindy/keep-branch'].verdict).toMatchObject({ decision: 'keep', reasons: ['分支或路径名包含 keep 保留标记'] });
    expect(verdictByBranch['cindy/sentinel-wt'].verdict.decision).toBe('keep');
    expect(verdictByBranch['cindy/sentinel-wt'].verdict.reasons[0]).toBe('存在 .worktree-keep 哨兵文件');
    expect(verdictByBranch['cindy/sentinel-wt'].verdict.reasons.join(' ')).not.toMatch(/活跃|归档/);
    expect(verdictByBranch['cindy/locked-wt'].verdict).toMatchObject({ decision: 'keep', reasons: ['工作树处于 git locked 状态'] });
    expect(verdictByBranch['cindy/on-primary'].verdict.decision).toBe('keep');
    expect(verdictByBranch['cindy/on-primary'].verdict.reasons).toContain('主检出当前分支，保留');
    expect(verdictByBranch['cindy/slot-b'].cand.archivedSessionOwnership).toMatchObject({ ok: true, matched: false });
    expect(verdictByBranch['cindy/slot-b'].verdict).toMatchObject({ decision: 'keep', reasons: ['Cindy 会话工作树由 Cindy 回收'] });
    expect(verdictByBranch['feat/reused-idea'].cand.archivedSessionOwnership).toMatchObject({ ok: true, matched: false });
    expect(verdictByBranch['feat/reused-idea'].verdict).toMatchObject({ decision: 'keep', reasons: ['Cindy 会话工作树由 Cindy 回收'] });
    expect(verdictByBranch['cindy/manual-br'].cand.archivedSessionOwnership).toMatchObject({ ok: true, matched: false });
    expect(verdictByBranch['cindy/manual-br'].verdict.decision).toBe('keep');
    expect(verdictByBranch['cindy/manual-br'].verdict.reasons.join(' ')).not.toMatch(/活跃|归档/);
    expect(verdictByBranch['cindy/other-repo-only'].cand.archivedSessionOwnership).toMatchObject({ ok: true, matched: false });
    expect(verdictByBranch['cindy/other-repo-only'].verdict.decision).toBe('keep');
    expect(verdictByBranch['cindy/other-repo-only'].verdict.reasons.join(' ')).not.toMatch(/活跃|归档/);

    const report = await runFleetSweeper({
      mode: 'tick',
      configOverride: baseFleetConfig(f),
      skipCloud: true,
      adapters: makeDeviceAdapters(f, { dbPath, resolvePr }),
    });

    expect(report.devices.m3max.planned).toBe(0);
    expect(report.devices.m3max.reclaimed).toBe(0);
    expect(branches(f.repo)).toEqual(beforeBranches);
    expect(git(f.repo, ['symbolic-ref', '--short', 'HEAD'])).toBe('cindy/on-primary');
    expect(existsSync(activeSubWt)).toBe(true);
    expect(existsSync(keepWt)).toBe(true);
    expect(existsSync(lockedWt)).toBe(true);
    expect(existsSync(slotA)).toBe(true);
    expect(existsSync(oldSlot)).toBe(true);
    expect(existsSync(manualWt)).toBe(true);
    expect(report.devices.m3max.archivedSession.kept).toBe(10);
    expect(report.devices.m3max.archivedSession.keptByReason).toMatchObject({
      '用过这个工作树的会话还没归档': 1,
      'PR 尚未合并（#101）': 1,
      'PR 尚未合并（#202）': 1,
      'PR 尚未合并（#404）': 1,
      '分支或路径名包含 keep 保留标记': 1,
      '存在 .worktree-keep 哨兵文件': 1,
      '工作树处于 git locked 状态': 1,
    });
    expect(report.devices.m3max.archivedSession.unownedBranches).toBe(4);

    // Independently verify primary-checkout protection with zero active sessions anywhere in the repo
    const fp = createFixture({ repoName: 'Project PrimaryOnly' });
    git(fp.repo, ['checkout', '-q', '-b', 'cindy/primary-only']);
    const primaryDb = createSessionDb(fp.cindyDir, [
      { id: 's-po', status: 'archived', worktreePath: join(fp.repo, '.cindy-worktrees', 'primary-only') },
    ]);
    const primaryReport = await runFleetSweeper({
      mode: 'tick',
      configOverride: baseFleetConfig(fp),
      skipCloud: true,
      adapters: makeDeviceAdapters(fp, { dbPath: primaryDb }),
    });
    expect(primaryReport.devices.m3max.reclaimed).toBe(0);
    expect(primaryReport.devices.m3max.archivedSession.keptByReason).toEqual({ '主检出当前分支，保留': 1 });
    expect(git(fp.repo, ['symbolic-ref', '--short', 'HEAD'])).toBe('cindy/primary-only');
  });

  it('SC3 fail-closed: blocks and never deletes when session DB is unreadable, journaled, legacy, or status is null', async () => {
    const cases = [
      {
        name: 'corrupt DB',
        setup: (f) => {
          const p = join(f.cindyDir, 'cindy.db');
          writeFileSync(p, 'not a sqlite db');
          return p;
        },
      },
      {
        name: 'non-empty journal file',
        setup: (f, wt) => {
          const p = createSessionDb(f.cindyDir, [{ id: 's1', status: 'archived', worktreePath: wt }]);
          writeFileSync(`${p}-journal`, 'pending rollback journal');
          return p;
        },
      },
      {
        name: 'legacy schema without remote_host_id',
        setup: (f, wt) => createSessionDb(f.cindyDir, [{ id: 's1', status: 'archived', worktreePath: wt }], { legacyNoRemoteHost: true }),
      },
      {
        name: 'null status row',
        setup: (f, wt) => createSessionDb(f.cindyDir, [{ id: 's1', status: null, worktreePath: wt }]),
      },
    ];

    for (const tc of cases) {
      const f = createFixture();
      const wt = join(f.repo, '.cindy-worktrees', 'must-block');
      git(f.repo, ['worktree', 'add', '-q', '-b', 'cindy/must-block', wt, 'main']);
      const dbPath = tc.setup(f, wt);

      const report = await runFleetSweeper({
        mode: 'tick',
        configOverride: baseFleetConfig(f),
        skipCloud: true,
        adapters: makeDeviceAdapters(f, { dbPath }),
      });

      expect(report.devices.m3max.reclaimed, tc.name).toBe(0);
      expect(report.devices.m3max.blocked, tc.name).toBeGreaterThanOrEqual(1);
      expect(report.devices.m3max.archivedSession.blocked, tc.name).toBeGreaterThanOrEqual(1);
      expect(branches(f.repo), tc.name).toContain('cindy/must-block');
      expect(existsSync(wt), tc.name).toBe(true);
    }
  });

  it('SC3 TOCTOU: executePlan aborts with drift-skipped if session becomes active between inventory and execute', async () => {
    const f = createFixture();
    const wt = join(f.repo, '.cindy-worktrees', 'flips-active');
    git(f.repo, ['worktree', 'add', '-q', '-b', 'cindy/flips-active', wt, 'main']);
    const dbPath = createSessionDb(f.cindyDir, [{ id: 's-flip', status: 'archived', worktreePath: wt }]);

    const report = await runFleetSweeper({
      mode: 'tick',
      configOverride: baseFleetConfig(f),
      skipCloud: true,
      adapters: {
        ...makeDeviceAdapters(f, { dbPath }),
        executeDevice: async (_dev, _self, plan) => {
          // Simulate session becoming active right before executePlan runs
          const db = new DatabaseSync(dbPath);
          db.exec("UPDATE sessions SET status = 'active' WHERE id = 's-flip';");
          db.close();
          return executePlan(plan, {
            dryRun: false,
            appData: f.appData,
            databasesOverride: [dbPath],
            recoveryRootOverride: f.recoveryRoot,
            processProbe: CLEAN_PROBE,
          });
        },
      },
    });

    expect(report.devices.m3max.reclaimed).toBe(0);
    expect(report.devices.m3max.driftSkipped).toBe(1);
    expect(report.devices.m3max.archivedSession.kept).toBe(1);
    expect(branches(f.repo)).toContain('cindy/flips-active');
    expect(existsSync(wt)).toBe(true);
  });

  it('SC4: preserves existing PR-merged cleanup in the same tick round alongside archived-session cleanup', async () => {
    const f = createFixture({ originUrl: 'git@github.com:PraiseZhu/demo.git' });
    // 1. PR-merged branch in .worktrees/ (existing path)
    const prWt = join(f.repo, '.worktrees', 'merged-pr');
    git(f.repo, ['worktree', 'add', '-q', '-b', 'feat/merged-pr', prWt, 'main']);
    writeFileSync(join(prWt, 'done.txt'), 'done\n');
    git(prWt, ['add', 'done.txt']);
    git(prWt, ['commit', '-m', 'merged work']);
    const prHead = git(prWt, ['rev-parse', 'HEAD']);
    // 2. Archived-session no-PR branch at main (new path)
    git(f.repo, ['branch', 'cindy/arch-direct', 'main']);

    const dbPath = createSessionDb(f.cindyDir, [
      { id: 's-pr', status: 'archived', worktreePath: prWt },
      { id: 's-arch', status: 'archived', worktreePath: join(f.repo, '.cindy-worktrees', 'arch-direct') },
    ]);

    const resolvePr = buildCentralPrResolver({
      lookupBranch: (_cwd, _remote, name) => {
        if (name === 'feat/merged-pr') {
          return { ok: true, open: false, merged: [{ number: 88, head: prHead, mergedAt: '2026-12-01T00:00:00Z' }], closed: [] };
        }
        return { ok: true, open: false, merged: [], closed: [] };
      },
      lookupCommit: () => ({ ok: true, prs: [] }),
      lookupNumber: () => ({ ok: true, kind: 'none', prs: [] }),
    });

    const report = await runFleetSweeper({
      mode: 'tick',
      configOverride: baseFleetConfig(f),
      skipCloud: true,
      adapters: makeDeviceAdapters(f, { dbPath, resolvePr }),
    });

    expect(report.status).toBe('OK');
    expect(report.devices.m3max.reclaimed).toBe(2);
    const byBranch = Object.fromEntries(report.devices.m3max.execResults.map((r) => [r.branch, r]));
    expect(byBranch['feat/merged-pr']).toMatchObject({ pathKind: 'PR_MERGED', outcome: 'reclaimed', savedRecovery: true });
    expect(byBranch['cindy/arch-direct']).toMatchObject({ pathKind: 'ARCHIVED_SESSION', outcome: 'reclaimed', savedRecovery: false });
    expect(branches(f.repo)).toEqual(['main']);
    expect(existsSync(prWt)).toBe(false);
  });

  it('SC5: writes per-device archived-session reclaimed, recovery, and kept-with-reason stats into last_fleet_report.json, pending_briefing.json, and 09:00 wakeReasons', async () => {
    const f = createFixture({ originUrl: 'git@github.com:PraiseZhu/demo.git' });
    // Direct delete
    git(f.repo, ['branch', 'cindy/direct-1', 'main']);
    // Preserve delete (orphan with unique commit)
    git(f.repo, ['checkout', '-q', '-b', 'cindy/preserve-1']);
    writeFileSync(join(f.repo, 'p.txt'), 'preserve\n');
    git(f.repo, ['add', 'p.txt']);
    git(f.repo, ['commit', '-m', 'preserve']);
    git(f.repo, ['checkout', '-q', 'main']);
    // Kept: active session
    git(f.repo, ['branch', 'cindy/active-1', 'main']);
    // Kept: keep name
    git(f.repo, ['branch', 'cindy/keep-1', 'main']);

    const dbPath = createSessionDb(f.cindyDir, [
      { id: 's1', status: 'archived', worktreePath: join(f.repo, '.cindy-worktrees', 'direct-1') },
      { id: 's2', status: 'archived', worktreePath: join(f.repo, '.cindy-worktrees', 'preserve-1') },
      { id: 's3', status: 'active', worktreePath: join(f.repo, '.cindy-worktrees', 'active-1') },
      { id: 's4', status: 'archived', worktreePath: join(f.repo, '.cindy-worktrees', 'keep-1') },
    ]);

    const morningMs = new Date(2026, 11, 6, 9, 10, 0).getTime();
    const configOverride = {
      ...baseFleetConfig(f, 'm3max'),
      dailyBriefingHour: 9,
      dailyBriefingMinuteWindow: 30,
    };

    const report = await runFleetSweeper({
      mode: 'tick',
      configOverride,
      nowMs: morningMs,
      skipCloud: true,
      adapters: makeDeviceAdapters(f, { dbPath }),
    });

    // Check last_fleet_report.json on disk
    const savedReport = JSON.parse(readFileSync(join(f.stateDir, 'last_fleet_report.json'), 'utf8'));
    expect(savedReport.devices.m3max.archivedSession).toMatchObject({
      planned: 2,
      reclaimed: 2,
      directDeleted: 1,
      recoverySaved: 1,
      kept: 2,
      blocked: 0,
    });
    expect(Object.values(savedReport.devices.m3max.archivedSession.keptByReason).reduce((a, b) => a + b, 0)).toBe(2);
    expect(savedReport.totals.archivedSession).toMatchObject({
      reclaimed: 2,
      directDeleted: 1,
      recoverySaved: 1,
      kept: 2,
    });
    expect(savedReport.archivedSessionSummary).toHaveLength(1);
    expect(savedReport.archivedSessionSummary[0]).toContain('m3max');
    expect(savedReport.archivedSessionSummary[0]).toContain('清理 2 条');
    expect(savedReport.archivedSessionSummary[0]).toContain('存恢复包 1');
    expect(savedReport.archivedSessionSummary[0]).toContain('保留 2 条');

    // Check pending_briefing.json on disk (09:00 briefing window triggered)
    expect(report.needsModelWake).toBe(true);
    const briefing = JSON.parse(readFileSync(join(f.stateDir, 'pending_briefing.json'), 'utf8'));
    expect(briefing.archivedSessionByDevice.m3max).toMatchObject({
      reclaimed: 2,
      directDeleted: 1,
      recoverySaved: 1,
      kept: 2,
    });
    expect(briefing.archivedSessionSummary[0]).toContain('m3max');
    expect(briefing.wakeReasons.some((w) => w.includes('已归档会话分支清理 2 项（恢复包 1），保留 2 项'))).toBe(true);

    // Pure helper sanity check
    expect(formatArchivedSessionSummary(savedReport.devices)).toEqual(savedReport.archivedSessionSummary);
    const wakeAgain = evaluateWakeDecision(savedReport, { lastBriefingDay: null }, new Date(morningMs), configOverride);
    expect(wakeAgain.wakeReasons.some((w) => w.includes('m3max'))).toBe(true);
  });

  it('P1 regression: executePlan aborts without deleting when target worktree switches to detached HEAD + new commit, another branch + dirty file, or becomes locked between inventory and execute', async () => {
    const f = createFixture();
    // Case A: direct-delete planned worktree switches to detached HEAD with a brand-new commit
    const detachWt = join(f.repo, '.cindy-worktrees', 'toctou-detach');
    git(f.repo, ['worktree', 'add', '-q', '-b', 'cindy/toctou-detach', detachWt, 'main']);
    // Case B: direct-delete planned worktree switches to feat/new-idea with an uncommitted file
    const switchWt = join(f.repo, '.cindy-worktrees', 'toctou-switch');
    git(f.repo, ['worktree', 'add', '-q', '-b', 'cindy/toctou-switch', switchWt, 'main']);
    // Case C: direct-delete planned worktree gets locked before execute
    const lockWt = join(f.repo, '.cindy-worktrees', 'toctou-lock');
    git(f.repo, ['worktree', 'add', '-q', '-b', 'cindy/toctou-lock', lockWt, 'main']);

    const dbPath = createSessionDb(f.cindyDir, [
      { id: 's-detach', status: 'archived', worktreePath: detachWt },
      { id: 's-switch', status: 'archived', worktreePath: switchWt },
      { id: 's-lock', status: 'archived', worktreePath: lockWt },
    ]);

    let detachedNewHead = null;
    const report = await runFleetSweeper({
      mode: 'tick',
      configOverride: baseFleetConfig(f),
      skipCloud: true,
      adapters: {
        ...makeDeviceAdapters(f, { dbPath }),
        executeDevice: async (_dev, _self, plan) => {
          expect(plan.actions.map((a) => a.branch).sort()).toEqual([
            'cindy/toctou-detach',
            'cindy/toctou-lock',
            'cindy/toctou-switch',
          ]);
          // Mutate all 3 worktrees after inventory and before executePlan while refs/heads/cindy/* stays at main!
          git(detachWt, ['checkout', '-q', '--detach', 'HEAD']);
          writeFileSync(join(detachWt, 'detached-work.txt'), 'new detached commit\n');
          git(detachWt, ['add', 'detached-work.txt']);
          git(detachWt, ['commit', '-m', 'detached work']);
          detachedNewHead = git(detachWt, ['rev-parse', 'HEAD']);

          git(switchWt, ['checkout', '-q', '-b', 'feat/new-idea']);
          writeFileSync(join(switchWt, 'wip.txt'), 'uncommitted new idea\n');

          git(f.repo, ['worktree', 'lock', lockWt]);

          return executePlan(plan, {
            dryRun: false,
            appData: f.appData,
            databasesOverride: [dbPath],
            recoveryRootOverride: f.recoveryRoot,
            processProbe: CLEAN_PROBE,
          });
        },
      },
    });

    expect(report.devices.m3max.reclaimed).toBe(0);
    expect(report.devices.m3max.driftSkipped).toBe(3);
    expect(existsSync(detachWt)).toBe(true);
    expect(git(detachWt, ['rev-parse', 'HEAD'])).toBe(detachedNewHead);
    expect(readFileSync(join(detachWt, 'detached-work.txt'), 'utf8')).toBe('new detached commit\n');
    expect(existsSync(switchWt)).toBe(true);
    expect(git(switchWt, ['symbolic-ref', '--short', 'HEAD'])).toBe('feat/new-idea');
    expect(readFileSync(join(switchWt, 'wip.txt'), 'utf8')).toBe('uncommitted new idea\n');
    expect(existsSync(lockWt)).toBe(true);
    expect(branches(f.repo)).toEqual([
      'cindy/toctou-detach',
      'cindy/toctou-lock',
      'cindy/toctou-switch',
      'feat/new-idea',
      'main',
    ]);
  });

  it('P2 regression: canArchiveWorktreeSessions and toArchiveCandidates still nominate active Cindy worktrees with merged PR when archivedSessionOwnership is present, without nominating active no-PR or unreadable-DB sessions', () => {
    const baseCandidate = {
      kind: 'branch',
      repoRoot: '/r/Project Mivo',
      repoName: 'Project Mivo',
      defaultBranch: 'main',
      branch: 'cindy/curious-goodall',
      headOid: 'a'.repeat(40),
      worktreePath: '/r/Project Mivo/.cindy-worktrees/curious-goodall',
      isPrimary: false,
      locked: false,
      hasKeepSentinel: false,
      dirty: false,
      occupied: false,
      sessionEvidence: { ok: true, active: true, terminal: false },
      archivedSessionOwnership: { ok: true, matched: true, live: true, sessionIds: ['s1'] },
      activeSessionIds: ['s1'],
      runtimeReferenced: { ok: true, referenced: false },
      orcaLedgerActive: false,
      equivalence: { kind: 'diverged', ahead: 2, behind: 0 },
      idleHours: 20,
    };
    const mergedPr = { ok: true, open: false, state: 'MERGED', number: 2954 };
    const noPr = { ok: true, open: false, state: null, number: null };
    const policy = { scratchIdleHours: 24, equivalentBranchIdleHours: 48, emptyBranchProtectHours: 72, protectedBranches: ['main'] };

    // 1. Merged PR + active Cindy session with archivedSessionOwnership.live=true -> MUST nominate for archiving!
    expect(canArchiveWorktreeSessions({ ...baseCandidate, prLookup: mergedPr }, policy)).toBe(true);
    const now = Date.UTC(2026, 11, 6, 12, 0, 0);
    const fact = {
      session: {
        id: 's1', status: 'active', title: 'Worker · test', source: null, orca_role: 'worker',
        pinned_at: null, active_turn_started_at: null, active_turn_pid: null,
        last_turn_ended_at: now - 3_600_000, last_activity_at: now - 3_600_000, updated_at: now - 3_600_000, created_at: now - 7_200_000,
      },
      origin: 'orca',
      botLinked: false,
      scheduleBound: false,
      workerStatus: 'idle',
      leadSessionId: 'lead',
      prRefs: [{ slug: 'xindong/mivo-canvas-plugin', number: 2954 }],
    };
    const nominated = toArchiveCandidates({
      dev: { id: 'm1-max', cindyDeviceId: 'DEV-M1' },
      selfId: 'm4-pro',
      candidate: baseCandidate,
      prLookup: mergedPr,
      sessionFacts: { s1: fact },
      prStateOf: () => 'MERGED',
      policy,
      nowMs: now,
    });
    expect(nominated).toEqual([expect.objectContaining({ target: 'DEV-M1::s1', sessionId: 's1' })]);

    // 2. No PR + active Cindy session -> MUST NOT falsely enter ARCHIVED_SESSION path!
    expect(canArchiveWorktreeSessions({ ...baseCandidate, prLookup: noPr }, policy)).toBe(false);

    // 3. Unreadable session DB (archivedSessionOwnership.ok === false) -> MUST stay fail-closed!
    expect(canArchiveWorktreeSessions({
      ...baseCandidate,
      prLookup: mergedPr,
      archivedSessionOwnership: { ok: false, reason: '本机会话记录读不到，暂缓收尾', evidenceReason: 'session-database-unreadable' },
    }, policy)).toBe(false);
  });

  it('P2 regression: Windows captureWindowsWorktreeRecovery refuses deletion when a non-regenerable ignored file (.env.local) appears before executePlan', async () => {
    const f = createFixture();
    // Clean archived worktree with unique commit (so skipRecovery: false -> enters Windows recovery path)
    const winWt = join(f.repo, '.cindy-worktrees', 'win-env-guard');
    git(f.repo, ['worktree', 'add', '-q', '-b', 'cindy/win-env-guard', winWt, 'main']);
    writeFileSync(join(winWt, 'feature.txt'), 'unique commit on win\n');
    git(winWt, ['add', 'feature.txt']);
    git(winWt, ['commit', '-m', 'win commit']);
    const headOid = git(winWt, ['rev-parse', 'HEAD']);

    const dbPath = createSessionDb(f.cindyDir, [
      { id: 's-win', status: 'archived', worktreePath: winWt },
    ]);

    // Between inventory and executePlan, a non-regenerable git-ignored file (.env.local) appears
    writeFileSync(join(winWt, '.env.local'), 'TOP_SECRET=do-not-delete\n');

    const res = await executePlan(
      {
        actions: [{
          id: 'win-env-1',
          repoRoot: f.repo,
          repoName: 'Project Demo',
          commonDir: git(f.repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
          defaultBranch: 'main',
          branch: 'cindy/win-env-guard',
          headOid,
          worktreePath: winWt,
          action: 'remove-worktree-and-branch',
          pathKind: 'ARCHIVED_SESSION',
          skipRecovery: false,
          archivedSession: true,
        }],
      },
      {
        dryRun: false,
        platform: 'win32',
        appData: f.appData,
        databasesOverride: [dbPath],
        recoveryRootOverride: f.recoveryRoot,
        processProbe: CLEAN_PROBE,
      },
    );

    expect(res.reclaimed).toBe(0);
    expect(res.driftSkipped).toBe(1);
    expect(res.results[0].reason).toContain('不可再生忽略文件');
    expect(existsSync(winWt)).toBe(true);
    expect(readFileSync(join(winWt, '.env.local'), 'utf8')).toBe('TOP_SECRET=do-not-delete\n');
    expect(branches(f.repo)).toContain('cindy/win-env-guard');
  });
});
