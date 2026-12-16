import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { evaluateBranchEquivalence, evaluateSafetyGates } from '../scripts/lib/branch-equivalence.mjs';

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

function makeFixtureRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'lethe-eq-'));
  temps.push(dir);
  const bare = join(dir, 'origin.git');
  const work = join(dir, 'repo');
  execFileSync('git', ['init', '--bare', bare]);
  execFileSync('git', ['init', '-b', 'main', work]);
  git(work, ['remote', 'add', 'origin', bare]);
  writeFileSync(join(work, 'README.md'), 'base\n');
  git(work, ['add', '.']);
  git(work, ['commit', '-m', 'init']);
  git(work, ['push', '-u', 'origin', 'main']);
  return { dir, bare, work };
}

afterEach(() => {
  while (temps.length) rmSync(temps.pop(), { recursive: true, force: true });
});

it('requires a successful origin PR lookup with upstream-only containment', () => {
  const candidate = { kind: 'branch', repoRoot: '/repo', defaultBranch: 'main', branch: 'task/stale',
    equivalence: { kind: 'zero-ahead', ahead: 0, containedBy: 'upstream/main', upstreamVerified: true },
    sessionEvidence: { ok: true, terminal: true }, idleHours: 100 };
  for (const prLookup of [undefined, { ok: false, reason: 'App 没装到账号' }, { ok: false, reason: '网络超时' }, { ok: true, open: true }]) {
    expect(evaluateSafetyGates({ ...candidate, prLookup })).toMatchObject({ decision: 'keep', action: 'none' });
  }
  expect(evaluateSafetyGates({ ...candidate, prLookup: { ok: true, open: false } })).toMatchObject({ decision: 'reclaim', action: 'delete-branch' });
  expect(evaluateSafetyGates({ ...candidate, equivalence: { ...candidate.equivalence, upstreamVerified: undefined },
    prLookup: { ok: true, open: false } })).toMatchObject({ decision: 'keep', action: 'none' });
});

it('keeps a disconnected shallow tip and recognizes a tip contained by the shallow default branch', () => {
  const { dir, bare, work } = makeFixtureRepo();
  const old = git(work, ['rev-parse', 'HEAD']);
  git(work, ['branch', 'old', old]);
  git(work, ['push', 'origin', 'old']);
  writeFileSync(join(work, 'README.md'), 'main advanced\n');
  git(work, ['commit', '-am', 'advance']);
  git(work, ['push', 'origin', 'main']);
  const shallow = join(dir, 'shallow');
  git(dir, ['clone', '--no-local', '--depth=1', '--branch', 'main', bare, shallow]);
  git(shallow, ['fetch', '--depth=1', 'origin', 'old:old']);
  expect(evaluateBranchEquivalence(shallow, 'origin/main', 'old')).toMatchObject({ kind: 'shallow-unproven' });
  git(shallow, ['fetch', '--deepen=1', 'origin', 'main']);
  expect(evaluateBranchEquivalence(shallow, 'origin/main', 'old')).toMatchObject({ kind: 'zero-ahead', ahead: 0 });
  expect(evaluateSafetyGates({ kind: 'branch', worktreePath: '/repo/.cindy-worktrees/old' })).toMatchObject({
    decision: 'keep', action: 'none', reasons: ['Cindy 会话工作树由 Cindy 回收'],
  });
});

describe('evaluateBranchEquivalence (real git merge-tree)', () => {
  it('identifies squash-merged / swarm sub-branch as merged-equivalent', () => {
    const { work } = makeFixtureRepo();
    git(work, ['checkout', '-b', 'swarm/parser']);
    writeFileSync(join(work, 'parser.js'), 'export const x = 1;\n');
    git(work, ['add', 'parser.js']);
    git(work, ['commit', '-m', 'add parser']);

    git(work, ['checkout', 'main']);
    git(work, ['merge', '--squash', 'swarm/parser']);
    git(work, ['commit', '-m', 'squash swarm/parser']);
    git(work, ['push', 'origin', 'main']);

    const res = evaluateBranchEquivalence(work, 'origin/main', 'refs/heads/swarm/parser');
    expect(res.kind).toBe('merged-equivalent');
    expect(res.ahead).toBe(1);
  });

  it('rejects a branch that was merged and then REVERTED on origin/main', () => {
    const { work } = makeFixtureRepo();
    git(work, ['checkout', '-b', 'feat/reverted']);
    writeFileSync(join(work, 'feature.txt'), 'new feature\n');
    git(work, ['add', 'feature.txt']);
    git(work, ['commit', '-m', 'add feature']);

    git(work, ['checkout', 'main']);
    git(work, ['merge', '--squash', 'feat/reverted']);
    git(work, ['commit', '-m', 'squash feat/reverted']);
    git(work, ['revert', '--no-edit', 'HEAD']);
    git(work, ['push', 'origin', 'main']);

    const res = evaluateBranchEquivalence(work, 'origin/main', 'refs/heads/feat/reverted');
    expect(res.kind).toBe('diverged');
  });

  it('classifies brand-new 0-commit branch as zero-ahead (never merged)', () => {
    const { work } = makeFixtureRepo();
    git(work, ['branch', 'feat/brand-new']);
    const res = evaluateBranchEquivalence(work, 'origin/main', 'refs/heads/feat/brand-new');
    expect(res.kind).toBe('zero-ahead');
    expect(res.ahead).toBe(0);
  });

  it('classifies empty-commit-only branch as noop-commits-only', () => {
    const { work } = makeFixtureRepo();
    git(work, ['checkout', '-b', 'feat/empty-only']);
    git(work, ['commit', '--allow-empty', '-m', 'placeholder']);
    git(work, ['checkout', 'main']);
    const res = evaluateBranchEquivalence(work, 'origin/main', 'refs/heads/feat/empty-only');
    expect(res.kind).toBe('noop-commits-only');
  });
});

describe('evaluateSafetyGates (8 anti-false-delete gates + 6 anti-missed-delete paths)', () => {
  const baseBranch = {
    kind: 'branch',
    repoRoot: '/Users/praise/AI-Agent/Claude/projects/Project Demo',
    defaultBranch: 'main',
    branch: 'feat/demo',
    headOid: 'a'.repeat(40),
    worktreePath: '/Users/praise/AI-Agent/Claude/projects/Project Demo/.worktrees/demo',
    isPrimary: false,
    locked: false,
    hasKeepSentinel: false,
    dirty: false,
    occupied: false,
    sessionEvidence: { ok: true, active: false, terminal: true },
    runtimeReferenced: { ok: true, referenced: false },
    orcaLedgerActive: false,
    prLookup: { ok: true, open: false, state: 'MERGED', number: 42 },
    equivalence: { kind: 'merged-equivalent', ahead: 1, behind: 0 },
    idleHours: 1,
  };

  it('reclaims cleanly on PR_MERGED with terminal session', () => {
    const v = evaluateSafetyGates(baseBranch);
    expect(v.decision).toBe('reclaim');
    expect(v.action).toBe('remove-worktree-and-branch');
    expect(v.pathKind).toBe('PR_MERGED');
  });

  it('hard-blocks LocationLock Windows paths and .gemini paths', () => {
    expect(evaluateSafetyGates({ ...baseBranch, worktreePath: 'C:\\ProgramData\\LocationLock\\wt' }).decision).toBe('keep');
    expect(evaluateSafetyGates({ ...baseBranch, worktreePath: '/Users/praise/.gemini/antigravity-cli' }).decision).toBe('keep');
  });

  it('keeps protected branches, keep sentinels, locked, _ops, Orca active, and active Cindy sessions', () => {
    expect(evaluateSafetyGates({ ...baseBranch, branch: 'integration/phase-2' }).decision).toBe('keep');
    expect(evaluateSafetyGates({ ...baseBranch, hasKeepSentinel: true }).decision).toBe('keep');
    expect(evaluateSafetyGates({ ...baseBranch, branch: 'feat/keep-experiment' }).decision).toBe('keep');
    expect(evaluateSafetyGates({ ...baseBranch, locked: true }).decision).toBe('keep');
    expect(evaluateSafetyGates({ ...baseBranch, worktreePath: '/repo/_ops/watcher/wt' }).decision).toBe('keep');
    expect(evaluateSafetyGates({ ...baseBranch, orcaLedgerActive: true }).decision).toBe('keep');
    expect(evaluateSafetyGates({ ...baseBranch, sessionEvidence: { ok: true, active: true, terminal: false } }).decision).toBe('keep');
  });

  it('fails closed on unknown occupancy, unreadable Cindy DB, or GitHub error', () => {
    expect(evaluateSafetyGates({ ...baseBranch, occupied: 'unknown' }).decision).toBe('blocked');
    expect(evaluateSafetyGates({ ...baseBranch, sessionEvidence: { ok: false, reason: 'schema-mismatch' } }).decision).toBe('blocked');
    // 本地 git 证明不了内容已并入（diverged）时，GitHub 查不到照旧阻断
    expect(evaluateSafetyGates({ ...baseBranch, equivalence: { kind: 'diverged', ahead: 3, behind: 0 }, prLookup: { ok: false, reason: 'rate-limit' } }).decision).toBe('blocked');
  });

  it('does not block on GitHub failure when local git already proves the content is in the default branch (#17 SC4)', () => {
    const failed = { ok: false, reason: '无法查询 PR 合并状态（GraphQL: Could not resolve to a Repository）' };
    const appMissing = { ok: false, reason: 'sweeper-gh: App 没装到账号 makecindy' };
    const equivalentOld = { ...baseBranch, prLookup: failed, equivalence: { kind: 'merged-equivalent', ahead: 2, behind: 5 }, idleHours: 50 };
    const v1 = evaluateSafetyGates(equivalentOld);
    expect(v1.decision).toBe('reclaim');
    expect(v1.pathKind).toBe('MERGED_EQUIVALENT');
    // 冷却窗照旧生效
    expect(evaluateSafetyGates({ ...equivalentOld, idleHours: 10 }).decision).toBe('keep');
    const mergedAncestor = { ...baseBranch, prLookup: appMissing, equivalence: { kind: 'zero-ahead', ahead: 0, behind: 9 }, idleHours: 80 };
    const v2 = evaluateSafetyGates(mergedAncestor);
    expect(v2.decision).toBe('reclaim');
    expect(v2.pathKind).toBe('EMPTY_ABANDONED');
    // 有未提交改动时不算本地证明：照旧阻断
    expect(evaluateSafetyGates({ ...equivalentOld, dirty: true }).decision).toBe('blocked');
    // 其他硬门不受影响
    expect(evaluateSafetyGates({ ...equivalentOld, locked: true }).decision).toBe('keep');
    expect(evaluateSafetyGates({ ...equivalentOld, sessionEvidence: { ok: true, active: true, terminal: false } }).decision).toBe('keep');
  });

  it('still blocks on transient GitHub failures even with local proof: an open PR may just be invisible this round (PR #18 review)', () => {
    const proven = { ...baseBranch, equivalence: { kind: 'merged-equivalent', ahead: 1, behind: 3 }, idleHours: 100 };
    for (const reason of ['API rate limit exceeded', 'HTTP 502: Bad Gateway', 'error connecting to api.github.com', '']) {
      expect(evaluateSafetyGates({ ...proven, prLookup: { ok: false, reason } }).decision).toBe('blocked');
    }
    expect(evaluateSafetyGates({ ...proven, kind: 'detached', branch: null, detachedOnDefault: true, prLookup: { ok: false, reason: 'timeout' } }).decision).toBe('blocked');
  });

  it('detached checkouts: GitHub failure is ignored only when the commit is already on the default branch (#17 SC4)', () => {
    const detached = {
      ...baseBranch,
      kind: 'detached',
      branch: null,
      sessionEvidence: { ok: true, active: false, terminal: false },
      prLookup: { ok: false, reason: '临时检出缺少可核实的 PR 关联' },
      idleHours: 30,
    };
    const onMain = evaluateSafetyGates({ ...detached, detachedOnDefault: true });
    expect(onMain.decision).toBe('reclaim');
    expect(onMain.pathKind).toBe('DETACHED_SCRATCH');
    expect(evaluateSafetyGates({ ...detached, detachedOnDefault: false }).decision).toBe('blocked');
  });

  it('protects newly created 0-commit empty branch for 72h, then reclaims after 72h clean', () => {
    const emptyNew = {
      ...baseBranch,
      prLookup: { ok: true, open: false, state: null, number: null },
      equivalence: { kind: 'zero-ahead', ahead: 0, behind: 0 },
      idleHours: 12,
    };
    expect(evaluateSafetyGates(emptyNew).decision).toBe('keep');
    const emptyOld = { ...emptyNew, idleHours: 73 };
    const v = evaluateSafetyGates(emptyOld);
    expect(v.decision).toBe('reclaim');
    expect(v.pathKind).toBe('EMPTY_ABANDONED');
  });

  it('requires 48h quiet cooldown for PR-less merged-equivalent (/swarm) sub-branch', () => {
    const swarmRecent = {
      ...baseBranch,
      branch: 'swarm/worker-1',
      prLookup: { ok: true, open: false, state: null, number: null },
      sessionEvidence: { ok: true, active: false, terminal: false },
      equivalence: { kind: 'merged-equivalent', ahead: 2, behind: 0 },
      idleHours: 10,
    };
    expect(evaluateSafetyGates(swarmRecent).decision).toBe('keep');
    const swarmOld = { ...swarmRecent, idleHours: 50 };
    const v = evaluateSafetyGates(swarmOld);
    expect(v.decision).toBe('reclaim');
    expect(v.pathKind).toBe('MERGED_EQUIVALENT');
  });

  it('reclaims clean detached scratch worktree on default after 24h idle and prunes zombie registrations', () => {
    const scratch = {
      ...baseBranch,
      kind: 'detached',
      branch: null,
      prLookup: { ok: true, open: false, state: null, number: null },
      sessionEvidence: { ok: true, active: false, terminal: false },
      detachedOnDefault: true,
      idleHours: 25,
    };
    expect(evaluateSafetyGates(scratch)).toMatchObject({ decision: 'reclaim', action: 'remove-scratch-worktree', pathKind: 'DETACHED_SCRATCH' });
    // 临时检出删时不留恢复包：只认已合并的 PR，关闭未合并的 PR 不算内容已进默认分支（PR #18 审查）
    const offMain = { ...scratch, detachedOnDefault: false, equivalence: { kind: 'diverged', ahead: 2, behind: 0 } };
    expect(evaluateSafetyGates({ ...offMain, prLookup: { ok: true, open: false, state: 'CLOSED', number: 5 } }).decision).toBe('keep');
    expect(evaluateSafetyGates({ ...offMain, prLookup: { ok: true, open: false, state: 'MERGED', number: 5 } }).decision).toBe('reclaim');

    const zombie = {
      kind: 'zombie-registration',
      repoRoot: '/repo',
      defaultBranch: 'main',
      branch: 'feat/gone',
      worktreePath: '/repo/.worktrees/gone',
      isPrimary: false,
      locked: false,
      sessionEvidence: { ok: true, active: false, terminal: false },
      runtimeReferenced: { ok: true, referenced: false },
      orcaLedgerActive: false,
    };
    expect(evaluateSafetyGates(zombie)).toMatchObject({ decision: 'reclaim', action: 'prune-zombie-registration', pathKind: 'ZOMBIE_REGISTRATION' });
  });
});
