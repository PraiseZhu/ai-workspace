import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { captureRecovery, verifyRecovery } from '../scripts/cleanup-recovery.mjs';
import { buildCentralPrResolver, runFleetSweeper } from '../scripts/fleet-sweeper.mjs';
import { collectInventory, executePlan } from '../scripts/lethe-agent.mjs';
import { evaluateSafetyGates } from '../scripts/lib/branch-equivalence.mjs';
import * as branchEq from '../scripts/lib/branch-equivalence.mjs';
import { collectCleanup, runCleanup } from '../scripts/merged-cleanup.mjs';
import * as repoWorktrees from '../scripts/repo-worktrees.mjs';
import { prependPath, writeNodeShim } from './helpers/cross-platform.mjs';

const temps = [];
const normPath = (p) => String(p ?? '').replaceAll('\\', '/');
afterEach(() => {
  while (temps.length) rmSync(temps.pop(), { recursive: true, force: true });
});

function makeTemp(prefix) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  temps.push(dir);
  return dir;
}

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, '-c', 'commit.gpgsign=false', ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_TERMINAL_PROMPT: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function createEmptySessionDb(root, rows = []) {
  const dbPath = join(root, 'cindy.db');
  const db = new DatabaseSync(dbPath);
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
  const insert = db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  for (const r of rows) {
    insert.run(
      r.id,
      r.status,
      r.source ?? 'desktop',
      r.working_dir ?? null,
      r.worktree_path ?? null,
      r.remote_host_id ?? null,
      r.parent_session_id ?? null,
      null,
      null,
    );
  }
  db.close();
  return dbPath;
}

function makeRepoFixture({ repoName = 'Project Fixture', slug = 'PraiseZhu/demo' } = {}) {
  const root = makeTemp('lethe-blindspots-');
  const aiAgentDir = join(root, 'AI-Agent');
  const projectsDir = join(aiAgentDir, 'Claude', 'projects');
  const bare = join(root, 'origin.git');
  const repo = join(projectsDir, repoName);
  const appData = join(root, 'app-data');
  const recoveryRoot = join(root, 'recovery');
  const stateDir = join(root, 'state');
  mkdirSync(projectsDir, { recursive: true });
  mkdirSync(appData, { recursive: true });
  mkdirSync(recoveryRoot, { recursive: true, mode: 0o700 });
  git(root, ['init', '--bare', bare]);
  git(root, ['init', '-b', 'main', repo]);
  git(repo, ['remote', 'add', 'origin', `git@github.com:${slug}.git`]);
  writeFileSync(join(repo, 'README.md'), 'base\n');
  git(repo, ['add', 'README.md']);
  git(repo, ['commit', '-m', 'init']);
  git(repo, ['push', bare, 'main:refs/heads/main']);
  git(repo, ['update-ref', 'refs/remotes/origin/main', git(repo, ['rev-parse', 'HEAD'])]);
  git(repo, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main']);
  return { root, aiAgentDir, bare, repo, appData, recoveryRoot, stateDir, slug };
}

function makeFleetConfig(stateDir, workstations = [{ id: 'm4-pro', os: process.platform, aiAgentDir: '/a', minFreeGb: 1 }]) {
  return {
    stateDir,
    policy: { scratchIdleHours: 24, equivalentBranchIdleHours: 48, emptyBranchProtectHours: 72, protectedBranches: ['main'] },
    thresholds: { defaultMinFreeGb: 1, maxRecoveryGb: 25, staleDirtyBacklogDays: 7 },
    workstations,
  };
}

describe('repo-worktrees dirty status classification', () => {
  it('distinguishes clean, untracked-only, and tracked dirty states (fail-closed on unknown)', () => {
    expect(typeof repoWorktrees.classifyDirtyCounts).toBe('function');
    expect(typeof repoWorktrees.parsePorcelainV2Status).toBe('function');
    expect(repoWorktrees.classifyDirtyCounts({ dirty: 0, tracked: 0, untracked: 0 })).toEqual({
      dirtyKind: 'clean', trackedDirty: false, untrackedOnly: false,
    });
    expect(repoWorktrees.classifyDirtyCounts({ dirty: 2, tracked: 0, untracked: 2 })).toEqual({
      dirtyKind: 'untracked-only', trackedDirty: false, untrackedOnly: true,
    });
    expect(repoWorktrees.classifyDirtyCounts({ dirty: 3, tracked: 1, untracked: 2 })).toEqual({
      dirtyKind: 'tracked', trackedDirty: true, untrackedOnly: false,
    });
    expect(repoWorktrees.classifyDirtyCounts({ dirty: null, tracked: null, untracked: null })).toEqual({
      dirtyKind: 'unknown', trackedDirty: true, untrackedOnly: false,
    });

    const untrackedOnly = repoWorktrees.parsePorcelainV2Status('? _tmp/a.txt\0? _tmp/b.log\0? e2e-summary.md\0? .worktree-keep\0');
    expect(untrackedOnly).toMatchObject({
      ok: true,
      dirty: true,
      tracked: 0,
      untracked: 3,
      trackedDirty: false,
      untrackedOnly: true,
      dirtyKind: 'untracked-only',
      untrackedPaths: ['_tmp/a.txt', '_tmp/b.log', 'e2e-summary.md'],
    });

    const withTracked = repoWorktrees.parsePorcelainV2Status('1 .M N... 100644 100644 100644 abc abc README.md\0? _tmp/a.txt\0');
    expect(withTracked).toMatchObject({
      ok: true,
      dirty: true,
      tracked: 1,
      untracked: 1,
      trackedDirty: true,
      untrackedOnly: false,
      dirtyKind: 'tracked',
    });

    const withRename = repoWorktrees.parsePorcelainV2Status('2 R. N... 100644 100644 100644 abc abc R100 new.txt\0old.txt\0');
    expect(withRename).toMatchObject({ ok: true, tracked: 1, untracked: 0, trackedDirty: true, dirtyKind: 'tracked' });

    expect(repoWorktrees.parsePorcelainV2Status('X unexpected-entry\0')).toMatchObject({ trackedDirty: true, untrackedOnly: false });
    expect(repoWorktrees.parsePorcelainV2Status(null)).toMatchObject({ ok: false, trackedDirty: true, untrackedOnly: false });
  });
});

describe('SC1 & SC2: untracked-only vs tracked dirty worktrees on merged PRs', () => {
  it('SC1: plans untracked-only merged worktrees (branch & detached) and saves all untracked files into verified recovery before removing', async () => {
    const f = makeRepoFixture({ repoName: 'Project Cindy-Mivo-Plugin', slug: 'xindong/cindy-mivo-plugin' });
    const dbPath = createEmptySessionDb(f.root);

    // 1. Named branch worktree with only untracked drafts (_tmp/* + e2e summary)
    const branchWt = join(f.repo, '.worktrees', 'arrow-nudge-undo');
    git(f.repo, ['worktree', 'add', '-b', 'fix/arrow-nudge-single-undo', branchWt]);
    writeFileSync(join(branchWt, 'feature.txt'), 'undo fix\n');
    git(branchWt, ['add', 'feature.txt']);
    git(branchWt, ['commit', '-m', 'fix undo']);
    const branchHead = git(branchWt, ['rev-parse', 'HEAD']);
    mkdirSync(join(branchWt, '_tmp'), { recursive: true });
    writeFileSync(join(branchWt, '_tmp', 'draft-1.log'), 'draft 1\n');
    writeFileSync(join(branchWt, '_tmp', 'draft-2.json'), '{"ok":true}\n');
    writeFileSync(join(branchWt, 'e2e-summary.md'), 'e2e passed\n');

    // 2. Detached worktree with only untracked drafts
    const detachedWt = join(f.repo, '.worktrees', 'arrow-nudge-withdraw');
    git(f.repo, ['worktree', 'add', '--detach', detachedWt, branchHead]);
    mkdirSync(join(detachedWt, '_tmp'), { recursive: true });
    writeFileSync(join(detachedWt, '_tmp', 'trace.txt'), 'trace\n');
    writeFileSync(join(detachedWt, 'e2e-summary.md'), 'withdraw e2e\n');

    const futureNow = Date.now() + 25 * 3_600_000;
    const configOverride = makeFleetConfig(f.stateDir);
    const adapters = {
      selfId: 'm4-pro',
      collectDevice: async () => ({
        online: true,
        inventory: await collectInventory({
          aiAgentDir: f.aiAgentDir,
          fetchOrigin: false,
          appData: f.appData,
          databasesOverride: [dbPath],
          nowMs: futureNow,
          processProbe: { ok: true, checkPath: () => false },
        }),
      }),
      resolvePr: (cand) => {
        if (cand.headOid === branchHead) {
          return { ok: true, open: false, state: 'MERGED', number: cand.kind === 'branch' ? 174 : 176 };
        }
        return { ok: true, open: false, state: null, number: null };
      },
      prStateOf: () => 'MERGED',
      executeDevice: async (_dev, _self, plan) => executePlan(plan, {
        dryRun: false,
        appData: f.appData,
        databasesOverride: [dbPath],
        recoveryRootOverride: f.recoveryRoot,
        processProbe: { ok: true, checkPath: () => false },
      }),
    };

    const preview = await runFleetSweeper({ mode: 'preview', configOverride, adapters, skipCloud: true });
    expect(preview.totals.planned).toBe(2);
    expect(preview.devices['m4-pro'].actions.map((a) => ({ ...a, worktreePath: normPath(a.worktreePath) }))).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ branch: 'fix/arrow-nudge-single-undo', untrackedOnly: true, preserveRecovery: true, pathKind: 'PR_MERGED' }),
        expect.objectContaining({ branch: null, worktreePath: normPath(detachedWt), untrackedOnly: true, preserveRecovery: true, pathKind: 'DETACHED_PR_MERGED' }),
      ]),
    );
    expect(existsSync(branchWt)).toBe(true);
    expect(existsSync(detachedWt)).toBe(true);

    const tick = await runFleetSweeper({ mode: 'tick', configOverride, adapters, skipCloud: true });
    expect(tick.totals.failed).toBe(0);
    expect(tick.totals.reclaimed).toBe(2);
    expect(existsSync(branchWt)).toBe(false);
    expect(existsSync(detachedWt)).toBe(false);

    const results = tick.devices['m4-pro'].execResults;
    const branchRes = results.find((r) => r.branch === 'fix/arrow-nudge-single-undo');
    const detachedRes = results.find((r) => r.branch === null);
    expect(branchRes).toMatchObject({ outcome: 'reclaimed', savedRecovery: true, untrackedSavedCount: 3 });
    expect(detachedRes).toMatchObject({ outcome: 'reclaimed', savedRecovery: true, untrackedSavedCount: 2 });

    // Verify every untracked file is actually stored inside the recovery package
    for (const [res, expectedFiles] of [
      [branchRes, ['_tmp/draft-1.log', '_tmp/draft-2.json', 'e2e-summary.md']],
      [detachedRes, ['_tmp/trace.txt', 'e2e-summary.md']],
    ]) {
      expect(existsSync(res.receiptPath)).toBe(true);
      const receipt = JSON.parse(readFileSync(res.receiptPath, 'utf8'));
      if (process.platform === 'win32') {
        expect(receipt.untrackedCount).toBe(expectedFiles.length);
        expect(receipt.untrackedFiles.map((x) => x.path).sort()).toEqual([...expectedFiles].sort());
      } else {
        expect(verifyRecovery(res.receiptPath, { rehearse: true })).toBe(true);
        const manifest = JSON.parse(readFileSync(receipt.artifacts.manifest.path, 'utf8'));
        const captured = new Set(manifest.rows.filter((r) => r.type === 'file').map((r) => r.path));
        const savedUntracked = expectedFiles.filter((rel) => captured.has(rel));
        expect(savedUntracked.length).toBe(expectedFiles.length);
      }
    }
  });

  it('SC2: keeps a merged worktree when 1 tracked file is modified and explains tracked changes in keptDetails', async () => {
    const f = makeRepoFixture({ repoName: 'Project Cindy-Mivo-Plugin', slug: 'xindong/cindy-mivo-plugin' });
    const dbPath = createEmptySessionDb(f.root);

    const wt = join(f.repo, '.worktrees', 'tracked-dirty-wt');
    git(f.repo, ['worktree', 'add', '-b', 'fix/tracked-dirty', wt]);
    writeFileSync(join(wt, 'README.md'), 'modified tracked file\n');
    mkdirSync(join(wt, '_tmp'), { recursive: true });
    writeFileSync(join(wt, '_tmp', 'draft.txt'), 'draft\n');

    const configOverride = makeFleetConfig(f.stateDir);
    const adapters = {
      selfId: 'm4-pro',
      collectDevice: async () => ({
        online: true,
        inventory: await collectInventory({
          aiAgentDir: f.aiAgentDir,
          fetchOrigin: false,
          appData: f.appData,
          databasesOverride: [dbPath],
          processProbe: { ok: true, checkPath: () => false },
        }),
      }),
      resolvePr: () => ({ ok: true, open: false, state: 'MERGED', number: 174 }),
      prStateOf: () => 'MERGED',
    };

    const preview = await runFleetSweeper({ mode: 'preview', configOverride, adapters, skipCloud: true });
    expect(preview.totals.planned).toBe(0);
    expect(preview.totals.kept).toBe(1);
    expect(existsSync(wt)).toBe(true);

    const keptDetails = preview.devices['m4-pro'].keptDetails;
    expect(keptDetails).toHaveLength(1);
    expect({ ...keptDetails[0], worktreePath: normPath(keptDetails[0].worktreePath) }).toMatchObject({ branch: 'fix/tracked-dirty', worktreePath: normPath(wt) });
    expect(keptDetails[0].reasons.some((r) => r.includes('有已跟踪改动'))).toBe(true);
  });

  it('TOCTOU guard: aborts untracked-only removal if a tracked file edit appears before executePlan runs', async () => {
    const f = makeRepoFixture({ repoName: 'Project Cindy-Mivo-Plugin', slug: 'xindong/cindy-mivo-plugin' });
    const dbPath = createEmptySessionDb(f.root);
    const wt = join(f.repo, '.worktrees', 'toctou-tracked');
    git(f.repo, ['worktree', 'add', '-b', 'fix/toctou', wt]);
    const head = git(wt, ['rev-parse', 'HEAD']);
    writeFileSync(join(wt, 'draft.txt'), 'untracked\n');

    const inv = await collectInventory({
      aiAgentDir: f.aiAgentDir,
      fetchOrigin: false,
      appData: f.appData,
      databasesOverride: [dbPath],
      processProbe: { ok: true, checkPath: () => false },
    });
    const cand = inv.candidates.find((c) => c.branch === 'fix/toctou');
    expect(cand.untrackedOnly).toBe(true);

    // Mutate tracked file after inventory was captured
    writeFileSync(join(wt, 'README.md'), 'late tracked edit\n');

    const res = await executePlan({
      actions: [{
        id: cand.id,
        repoRoot: cand.repoRoot,
        commonDir: cand.commonDir,
        defaultBranch: 'main',
        branch: cand.branch,
        headOid: head,
        worktreePath: wt,
        action: 'remove-worktree-and-branch',
        pathKind: 'PR_MERGED',
        untrackedOnly: true,
        preserveRecovery: true,
      }],
    }, {
      appData: f.appData,
      databasesOverride: [dbPath],
      recoveryRootOverride: f.recoveryRoot,
      processProbe: { ok: true, checkPath: () => false },
    });

    expect(res.reclaimed).toBe(0);
    expect(res.results[0]).toMatchObject({ outcome: 'drift-skipped' });
    expect(existsSync(wt)).toBe(true);
  });

  it('review regressions: preserves 24h cooldown for fresh non-terminal worktrees, drift-skips disappeared detached target, and aborts on post-capture dirty drift', async () => {
    // 1. Fresh non-terminal detached & named worktrees on merged PR still obey 24h cooldown
    const freshBase = {
      repoRoot: '/repo/demo',
      defaultBranch: 'main',
      headOid: 'a'.repeat(40),
      worktreePath: '/repo/demo/.worktrees/fresh-review',
      isPrimary: false,
      locked: false,
      hasKeepSentinel: false,
      dirty: false,
      occupied: false,
      sessionEvidence: { ok: true, active: false, terminal: false },
      runtimeReferenced: { ok: true, referenced: false },
      orcaLedgerActive: false,
      prLookup: { ok: true, open: false, state: 'MERGED', number: 10 },
      idleHours: 0.2,
    };
    expect(evaluateSafetyGates({ ...freshBase, kind: 'detached', branch: null }).decision).toBe('keep');
    expect(evaluateSafetyGates({ ...freshBase, kind: 'branch', branch: 'feat/fresh' }).decision).toBe('keep');
    expect(evaluateSafetyGates({
      ...freshBase, kind: 'detached', branch: null, dirty: true, dirtyKind: 'untracked-only', trackedDirty: false, untrackedOnly: true,
    }).decision).toBe('keep');

    // 2. remove-detached-worktree whose target directory already disappeared -> drift-skipped (never failed: 1)
    const f = makeRepoFixture({ repoName: 'Project Demo', slug: 'PraiseZhu/demo' });
    const dbPath = createEmptySessionDb(f.root);
    const detachedWt = join(f.repo, '.worktrees', 'gone-detached');
    git(f.repo, ['worktree', 'add', '--detach', detachedWt]);
    const head = git(detachedWt, ['rev-parse', 'HEAD']);
    const commonDir = git(f.repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    rmSync(detachedWt, { recursive: true, force: true });

    const goneRes = await executePlan({
      actions: [{
        id: 'detached-gone-1',
        repoRoot: f.repo,
        commonDir,
        defaultBranch: 'main',
        branch: null,
        headOid: head,
        worktreePath: detachedWt,
        action: 'remove-detached-worktree',
        pathKind: 'DETACHED_PR_MERGED',
        untrackedOnly: true,
        preserveRecovery: true,
      }],
    }, {
      appData: f.appData,
      databasesOverride: [dbPath],
      recoveryRootOverride: f.recoveryRoot,
      processProbe: { ok: true, checkPath: () => false },
    });
    expect(goneRes).toMatchObject({ ok: true, failed: 0, reclaimed: 0 });
    expect(goneRes.results[0]).toMatchObject({ outcome: 'drift-skipped' });

    // 3. Post-capture guards: real captureRecovery (no fake receipt) verifies both
    //    assertRecoverySourceUnchanged (after capture) and finalDirty (between pre-check and capture).
    if (process.platform !== 'win32') {
      const wtDriftAfter = join(f.repo, '.worktrees', 'post-capture-drift-after');
      git(f.repo, ['worktree', 'add', '--detach', wtDriftAfter, head]);
      writeFileSync(join(wtDriftAfter, 'draft.txt'), 'initial\n');
      const driftAfterRes = await executePlan({
        actions: [{
          id: 'detached-drift-after',
          repoRoot: f.repo,
          commonDir,
          defaultBranch: 'main',
          branch: null,
          headOid: head,
          worktreePath: wtDriftAfter,
          action: 'remove-detached-worktree',
          pathKind: 'DETACHED_PR_MERGED',
          untrackedOnly: true,
          preserveRecovery: true,
        }],
      }, {
        appData: f.appData,
        databasesOverride: [dbPath],
        recoveryRootOverride: f.recoveryRoot,
        processProbe: { ok: true, checkPath: () => false },
        captureRecoveryFn: (args) => {
          const cap = captureRecovery(args);
          writeFileSync(join(wtDriftAfter, 'late-new.txt'), 'appeared after capture\n');
          return cap;
        },
      });
      expect(driftAfterRes.reclaimed).toBe(0);
      expect(driftAfterRes.results[0].reason).toMatch(/RECOVERY_SOURCE_CHANGED/);
      expect(existsSync(wtDriftAfter)).toBe(true);

      const wtDriftBetween = join(f.repo, '.worktrees', 'post-capture-drift-between');
      git(f.repo, ['worktree', 'add', '--detach', wtDriftBetween, head]);
      writeFileSync(join(wtDriftBetween, 'draft.txt'), 'initial\n');
      const driftBetweenRes = await executePlan({
        actions: [{
          id: 'detached-drift-between',
          repoRoot: f.repo,
          commonDir,
          defaultBranch: 'main',
          branch: null,
          headOid: head,
          worktreePath: wtDriftBetween,
          action: 'remove-detached-worktree',
          pathKind: 'DETACHED_PR_MERGED',
          untrackedOnly: true,
          preserveRecovery: true,
        }],
      }, {
        appData: f.appData,
        databasesOverride: [dbPath],
        recoveryRootOverride: f.recoveryRoot,
        processProbe: { ok: true, checkPath: () => false },
        captureRecoveryFn: (args) => {
          writeFileSync(join(wtDriftBetween, 'between-checks.txt'), 'appeared before capture\n');
          return captureRecovery(args);
        },
      });
      expect(driftBetweenRes).toMatchObject({ ok: true, failed: 0, reclaimed: 0 });
      expect(driftBetweenRes.results[0]).toMatchObject({ outcome: 'drift-skipped' });
      expect(driftBetweenRes.results[0].reason).toMatch(/未入恢复包的新未跟踪文件/);
      expect(existsSync(wtDriftBetween)).toBe(true);
    }

    // 4. Windows untracked-only recovery path (runs on both POSIX and Windows):
    //    verifies budget enforcement + full verified backup & removal.
    const wtWinBudget = join(f.repo, '.worktrees', 'win-untracked-budget');
    git(f.repo, ['worktree', 'add', '--detach', wtWinBudget, head]);
    writeFileSync(join(wtWinBudget, 'big.txt'), '0123456789abcdef\n');
    const budgetRes = await executePlan({
      actions: [{
        id: 'win-budget-1',
        repoRoot: f.repo,
        commonDir,
        defaultBranch: 'main',
        branch: null,
        headOid: head,
        worktreePath: wtWinBudget,
        action: 'remove-detached-worktree',
        pathKind: 'DETACHED_PR_MERGED',
        untrackedOnly: true,
        preserveRecovery: true,
      }],
    }, {
      platform: 'win32',
      maxRecoveryBytes: 1,
      appData: f.appData,
      databasesOverride: [dbPath],
      recoveryRootOverride: f.recoveryRoot,
      processProbe: { ok: true, checkPath: () => false },
    });
    expect(budgetRes.reclaimed).toBe(0);
    expect(budgetRes.results[0].reason).toMatch(/超过上限/);
    expect(existsSync(wtWinBudget)).toBe(true);

    const wtWinOk = join(f.repo, '.worktrees', 'win-untracked-ok');
    git(f.repo, ['worktree', 'add', '--detach', wtWinOk, head]);
    mkdirSync(join(wtWinOk, '_tmp'), { recursive: true });
    writeFileSync(join(wtWinOk, '_tmp', 'a.log'), 'hello-a\n');
    writeFileSync(join(wtWinOk, 'draft.md'), 'hello-b\n');
    const winOkRes = await executePlan({
      actions: [{
        id: 'win-ok-1',
        repoRoot: f.repo,
        commonDir,
        defaultBranch: 'main',
        branch: null,
        headOid: head,
        worktreePath: wtWinOk,
        action: 'remove-detached-worktree',
        pathKind: 'DETACHED_PR_MERGED',
        untrackedOnly: true,
        preserveRecovery: true,
      }],
    }, {
      platform: 'win32',
      appData: f.appData,
      databasesOverride: [dbPath],
      recoveryRootOverride: f.recoveryRoot,
      processProbe: { ok: true, checkPath: () => false },
    });
    expect(winOkRes).toMatchObject({ ok: true, failed: 0, reclaimed: 1 });
    expect(winOkRes.results[0]).toMatchObject({ outcome: 'reclaimed', savedRecovery: true, untrackedSavedCount: 2 });
    const winReceipt = JSON.parse(readFileSync(winOkRes.results[0].receiptPath, 'utf8'));
    expect(winReceipt).toMatchObject({ kind: 'win32-untracked-worktree', untrackedCount: 2 });
    expect(existsSync(wtWinOk)).toBe(false);
  });
});

describe('SC3: branch name unmatched -> match by merged PR head commit', () => {
  it('branch-equivalence: reclaims when branch head equals a merged PR head, keeps when 1 commit ahead', () => {
    const mergedHead = 'c2d88916'.padEnd(40, 'a');
    const aheadHead = 'd3e99a27'.padEnd(40, 'b');
    const mergedPrHeads = [{ number: 342, head: mergedHead, state: 'MERGED' }];

    expect(typeof branchEq.resolveMergedPrByHead).toBe('function');
    expect(branchEq.resolveMergedPrByHead(mergedHead, mergedPrHeads)).toEqual({ number: 342, head: mergedHead });
    expect(branchEq.resolveMergedPrByHead(aheadHead, mergedPrHeads)).toBeNull();

    const base = {
      kind: 'branch',
      repoRoot: '/repo/panoptes',
      defaultBranch: 'main',
      branch: 'cindy/amazing-ritchie',
      worktreePath: '/repo/panoptes/.cindy-worktrees/amazing-ritchie',
      isPrimary: false,
      locked: false,
      hasKeepSentinel: false,
      dirty: false,
      occupied: false,
      sessionEvidence: { ok: true, active: false, terminal: false },
      archivedSessionOwnership: { ok: true, matched: false, live: false, sessionIds: [] },
      runtimeReferenced: { ok: true, referenced: false },
      orcaLedgerActive: false,
      prLookup: { ok: true, open: false, state: null, number: null },
      equivalence: { kind: 'diverged', ahead: 1, behind: 5 },
      idleHours: 100,
    };

    const matched = evaluateSafetyGates({ ...base, headOid: mergedHead, mergedPrHeads });
    expect(matched).toMatchObject({ decision: 'reclaim', action: 'remove-worktree-and-branch', pathKind: 'PR_MERGED', allowCindyManaged: true });

    const oneAhead = evaluateSafetyGates({ ...base, headOid: aheadHead, mergedPrHeads });
    expect(oneAhead).toMatchObject({ decision: 'keep', action: 'none' });
  });

  it('runFleetSweeper: reclaims cindy/<name> branch whose head equals merged PR #342 head and keeps branch with 1 extra commit', async () => {
    const f = makeRepoFixture({ repoName: 'Project Panoptes', slug: 'PraiseZhu/panoptes' });
    const dbPath = createEmptySessionDb(f.root);

    // 1. Orphan .cindy-worktrees/amazing-ritchie at PR #342 merged head
    const wtMatched = join(f.repo, '.cindy-worktrees', 'amazing-ritchie');
    git(f.repo, ['worktree', 'add', '-b', 'cindy/amazing-ritchie', wtMatched]);
    writeFileSync(join(wtMatched, 'argus.txt'), 'pr 342 change\n');
    git(wtMatched, ['add', 'argus.txt']);
    git(wtMatched, ['commit', '-m', 'pr 342 commit']);
    const pr342Head = git(wtMatched, ['rev-parse', 'HEAD']);

    // 2. Branch with 1 extra local commit beyond PR #342 head
    const wtExtra = join(f.repo, '.cindy-worktrees', 'extra-commit');
    git(f.repo, ['worktree', 'add', '-b', 'cindy/extra-commit', wtExtra, pr342Head]);
    writeFileSync(join(wtExtra, 'extra.txt'), 'unmerged follow-up\n');
    git(wtExtra, ['add', 'extra.txt']);
    git(wtExtra, ['commit', '-m', 'local extra commit']);

    const resolvePr = buildCentralPrResolver({
      lookupBranch: () => ({ ok: true, open: false, merged: [], closed: [] }),
      lookupCommit: (_cwd, _remote, sha) => {
        if (sha === pr342Head) {
          return {
            ok: true,
            open: false,
            merged: [{ number: 342, head: pr342Head }],
            prs: [{ number: 342, state: 'MERGED', headRef: 'feat/panoptes-341-canvas', headSha: pr342Head }],
          };
        }
        return { ok: true, open: false, merged: [], prs: [], notOnRemote: true };
      },
      lookupNumber: () => ({ ok: true, kind: 'none', prs: [] }),
    });

    const futureNow = Date.now() + 25 * 3_600_000;
    const configOverride = makeFleetConfig(f.stateDir);
    const adapters = {
      selfId: 'm4-pro',
      collectDevice: async () => ({
        online: true,
        inventory: await collectInventory({
          aiAgentDir: f.aiAgentDir,
          fetchOrigin: false,
          appData: f.appData,
          databasesOverride: [dbPath],
          nowMs: futureNow,
          processProbe: { ok: true, checkPath: () => false },
        }),
      }),
      resolvePr,
      prStateOf: () => 'MERGED',
      executeDevice: async (_dev, _self, plan) => executePlan(plan, {
        dryRun: false,
        appData: f.appData,
        databasesOverride: [dbPath],
        recoveryRootOverride: f.recoveryRoot,
        processProbe: { ok: true, checkPath: () => false },
      }),
    };

    const tick = await runFleetSweeper({ mode: 'tick', configOverride, adapters, skipCloud: true });
    expect(tick.totals.failed).toBe(0);
    expect(tick.totals.reclaimed).toBe(1);
    expect(tick.totals.kept).toBe(1);
    expect(existsSync(wtMatched)).toBe(false);
    expect(existsSync(wtExtra)).toBe(true);
    expect(tick.devices['m4-pro'].keptDetails.map((k) => ({ ...k, worktreePath: normPath(k.worktreePath) }))).toEqual([
      expect.objectContaining({ branch: 'cindy/extra-commit', worktreePath: normPath(wtExtra) }),
    ]);
  });
});

describe('SC4: detached worktree at merged PR head', () => {
  it('branch-equivalence & runFleetSweeper: reclaims clean detached worktree at merged PR head when idle, keeps when active session occupies it', async () => {
    const f = makeRepoFixture({ repoName: 'Project Praise-Merge', slug: 'PraiseZhu/praise-merge' });
    const wtIdle = join(f.repo, '.cindy-worktrees', 'dazzling-engelbart');
    const wtActive = join(f.repo, '.cindy-worktrees', 'busy-reviewer');

    // Create a commit representing merged PR #73 head (not ancestor of origin/main because squash-merged)
    const tmpBranch = join(f.repo, '.worktrees', 'tmp-build');
    git(f.repo, ['worktree', 'add', '-b', 'tmp/pr73', tmpBranch]);
    writeFileSync(join(tmpBranch, 'notify.txt'), 'pr 73\n');
    git(tmpBranch, ['add', 'notify.txt']);
    git(tmpBranch, ['commit', '-m', 'pr 73']);
    const pr73Head = git(tmpBranch, ['rev-parse', 'HEAD']);
    git(f.repo, ['worktree', 'remove', tmpBranch]);
    git(f.repo, ['branch', '-D', 'tmp/pr73']);

    git(f.repo, ['worktree', 'add', '--detach', wtIdle, pr73Head]);
    git(f.repo, ['worktree', 'add', '--detach', wtActive, pr73Head]);

    const dbPath = createEmptySessionDb(f.root, [
      { id: 'worker-archived', status: 'archived', worktree_path: wtIdle },
      { id: 'worker-live', status: 'active', worktree_path: wtActive },
    ]);

    const resolvePr = buildCentralPrResolver({
      lookupCommit: (_cwd, _remote, sha) => (sha === pr73Head
        ? { ok: true, open: false, merged: [{ number: 73, head: pr73Head }], prs: [{ number: 73, state: 'MERGED', headRef: 'feat/ci-red', headSha: pr73Head }] }
        : { ok: true, open: false, merged: [], prs: [] }),
    });

    const configOverride = makeFleetConfig(f.stateDir);
    const adapters = {
      selfId: 'm4-pro',
      collectDevice: async () => ({
        online: true,
        inventory: await collectInventory({
          aiAgentDir: f.aiAgentDir,
          fetchOrigin: false,
          appData: f.appData,
          databasesOverride: [dbPath],
          processProbe: { ok: true, checkPath: () => false },
        }),
      }),
      resolvePr,
      prStateOf: () => 'MERGED',
      executeDevice: async (_dev, _self, plan) => executePlan(plan, {
        dryRun: false,
        appData: f.appData,
        databasesOverride: [dbPath],
        recoveryRootOverride: f.recoveryRoot,
        processProbe: { ok: true, checkPath: () => false },
      }),
    };

    const tick = await runFleetSweeper({ mode: 'tick', configOverride, adapters, skipCloud: true });
    expect(tick.totals.failed).toBe(0);
    expect(tick.totals.reclaimed).toBe(1);
    expect(tick.totals.kept).toBe(1);
    expect(existsSync(wtIdle)).toBe(false);
    expect(existsSync(wtActive)).toBe(true);
    expect(tick.devices['m4-pro'].keptDetails.map((k) => ({ ...k, worktreePath: normPath(k.worktreePath) }))).toEqual([
      expect.objectContaining({
        worktreePath: normPath(wtActive),
        reasons: expect.arrayContaining([expect.stringContaining('活跃')]),
      }),
    ]);
  });

  it('merged-cleanup: marks clean detached worktree at merged PR head eligible when idle and waiting when occupied by active session', async () => {
    const tmp = makeTemp('merged-cleanup-detached-');
    const repo = join(tmp, 'Project Praise-Merge');
    mkdirSync(repo);
    git(repo, ['init', '-b', 'main']);
    writeFileSync(join(repo, 'a.txt'), 'base\n');
    git(repo, ['add', 'a.txt']);
    git(repo, ['commit', '-m', 'init']);
    git(repo, ['remote', 'add', 'origin', 'https://github.com/PraiseZhu/praise-merge.git']);

    const buildWt = join(repo, '.worktrees', 'build-pr');
    git(repo, ['worktree', 'add', '-b', 'feat/pr73', buildWt]);
    writeFileSync(join(buildWt, 'a.txt'), 'pr 73\n');
    git(buildWt, ['commit', '-am', 'pr 73']);
    const prHead = git(buildWt, ['rev-parse', 'HEAD']);
    git(repo, ['worktree', 'remove', buildWt]);
    git(repo, ['branch', '-D', 'feat/pr73']);

    const wtIdle = join(repo, '.cindy-worktrees', 'dazzling-engelbart');
    const wtActive = join(repo, '.cindy-worktrees', 'live-reviewer');
    git(repo, ['worktree', 'add', '--detach', wtIdle, prHead]);
    git(repo, ['worktree', 'add', '--detach', wtActive, prHead]);

    const bin = join(tmp, 'bin');
    mkdirSync(bin);
    const restPrs = [{
      number: 73,
      state: 'closed',
      merged_at: '2026-12-10T10:01:13Z',
      head: { ref: 'feat/ci-red-cindy-group', sha: prHead, repo: { full_name: 'PraiseZhu/praise-merge' } },
      base: { ref: 'main', repo: { full_name: 'PraiseZhu/praise-merge' } },
    }];
    const prFile = join(tmp, 'rest-prs.json');
    writeFileSync(prFile, JSON.stringify(restPrs));
    writeNodeShim(bin, 'gh', `import { readFileSync } from 'node:fs';\nprocess.stdout.write(readFileSync(${JSON.stringify(prFile)}, 'utf8'));\n`);

    const config = {
      version: 2,
      scanRoots: [repo],
      scanDepth: 1,
      statePath: join(tmp, 'runtime', 'state.json'),
      recoveryRoot: join(tmp, 'recovery'),
      retentionRoots: [],
      maxRecoveryBytes: 64 * 1024 * 1024,
      maxActions: 10,
      maxRunMs: 120_000,
      protectedBranches: ['main', 'master'],
      testMode: true,
      sessionEvidence: {
        testSnapshot: {
          hostProtocol: 'test',
          references: [{ id: 'live-1', status: 'active', workingDir: wtActive, worktreePath: wtActive, source: 'orca' }],
          livePaths: [wtActive],
        },
      },
    };

    const oldPath = process.env.PATH;
    const oldEnv = process.env.NODE_ENV;
    process.env.PATH = prependPath(bin, oldPath);
    process.env.NODE_ENV = 'test';
    try {
      const hasPath = (row, target) => row.paths.some((p) => normPath(p) === normPath(target));
      const report = collectCleanup(config, { resources: {} });
      const idleRow = report.rows.find((r) => hasPath(r, wtIdle));
      const activeRow = report.rows.find((r) => hasPath(r, wtActive));
      expect(idleRow).toMatchObject({ outcome: 'eligible', pr: { number: 73, state: 'MERGED' } });
      expect(activeRow).toMatchObject({ outcome: 'waiting' });

      if (process.platform !== 'win32') {
        const applied = await runCleanup(config, { apply: true });
        expect(applied.rows.find((r) => hasPath(r, wtIdle)).outcome).toBe('removed');
        expect(existsSync(wtIdle)).toBe(false);
        expect(existsSync(wtActive)).toBe(true);
      }
    } finally {
      process.env.PATH = oldPath;
      process.env.NODE_ENV = oldEnv;
    }
  });
});

describe('SC5: last_fleet_report.json outputs keptDetails with non-empty reasons for every device', () => {
  it('writes keptDetails per online device with at least one reason string per kept object', async () => {
    const stateDir = makeTemp('lethe-report-');
    const configOverride = makeFleetConfig(stateDir, [
      { id: 'm4-pro', os: 'darwin', aiAgentDir: '/a', minFreeGb: 1 },
      { id: 'm3max', os: 'darwin', aiAgentDir: '/a', minFreeGb: 1 },
    ]);

    const cand = (overrides) => ({
      id: 'c-1',
      kind: 'branch',
      repoRoot: '/a/repo',
      repoName: 'repo',
      commonDir: '/a/repo/.git',
      originUrl: 'git@github.com:PraiseZhu/demo.git',
      defaultBranch: 'main',
      branch: 'feat/x',
      headOid: 'a'.repeat(40),
      worktreePath: '/a/repo/.worktrees/x',
      isPrimary: false,
      locked: false,
      hasKeepSentinel: false,
      dirty: false,
      dirtyKind: 'clean',
      trackedDirty: false,
      untrackedOnly: false,
      occupied: false,
      sessionEvidence: { ok: true, active: false, terminal: false },
      runtimeReferenced: { ok: true, referenced: false },
      orcaLedgerActive: false,
      equivalence: { kind: 'diverged', ahead: 2, behind: 0 },
      idleHours: 10,
      ...overrides,
    });

    const report = await runFleetSweeper({
      mode: 'tick',
      configOverride,
      skipCloud: true,
      adapters: {
        selfId: 'm4-pro',
        collectDevice: async (dev) => ({
          online: true,
          inventory: {
            freeBytes: 100 * 1024 ** 3,
            recoveryBytes: 0,
            repoCount: 2,
            sessionHealth: { ok: true },
            errors: [],
            candidates: dev.id === 'm4-pro'
              ? [
                  cand({ id: 'm4-open', branch: 'feat/open-pr' }),
                  cand({ id: 'm4-locked', branch: 'feat/locked', locked: true }),
                ]
              : [
                  cand({ id: 'm3-tracked', branch: 'feat/tracked', dirty: true, dirtyKind: 'tracked', trackedDirty: true }),
                  cand({ id: 'm3-active', kind: 'detached', branch: null, sessionEvidence: { ok: true, active: true, terminal: false } }),
                ],
          },
        }),
        resolvePr: (c) => {
          if (c.id === 'm4-open') return { ok: true, open: true, reason: '存在 OPEN PR #99' };
          if (c.id === 'm3-tracked' || c.id === 'm3-active') return { ok: true, open: false, state: 'MERGED', number: 12 };
          return { ok: true, open: false, state: null, number: null };
        },
        prStateOf: () => 'OPEN',
      },
    });

    const persisted = JSON.parse(readFileSync(join(stateDir, 'last_fleet_report.json'), 'utf8'));
    expect(persisted.totals.kept).toBe(4);
    for (const devId of ['m4-pro', 'm3max']) {
      const devReport = persisted.devices[devId];
      expect(Array.isArray(devReport.keptDetails)).toBe(true);
      expect(devReport.keptDetails).toHaveLength(devReport.kept);
      for (const item of devReport.keptDetails) {
        expect(typeof item.id).toBe('string');
        expect(Array.isArray(item.reasons)).toBe(true);
        expect(item.reasons.length).toBeGreaterThanOrEqual(1);
        for (const reason of item.reasons) {
          expect(typeof reason).toBe('string');
          expect(reason.trim().length).toBeGreaterThan(0);
        }
      }
    }
    expect(persisted.devices.m3max.keptDetails.find((k) => k.id === 'm3-tracked').reasons.join(' ')).toContain('有已跟踪改动');
    expect(report.devices['m4-pro'].keptDetails).toEqual(persisted.devices['m4-pro'].keptDetails);
  });
});
