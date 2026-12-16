// 合同测试（#17 SC1–SC3）：真 lookupBranchPr / lookupCommitPr + 真 buildCentralPrResolver + 真 evaluateSafetyGates，
// 只把 gh 换成按参数吐出 GitHub 真实返回格式的脚本。旧单测用假结果绕过了 provider，字段对不上（link vs merged）没被发现。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildCentralPrResolver, toArchiveCandidates } from '../scripts/fleet-sweeper.mjs';
import { evaluateSafetyGates } from '../scripts/lib/branch-equivalence.mjs';
import { prependPath, writeNodeShim } from './helpers/cross-platform.mjs';

const SLUG = 'xindong/mivo-canvas-plugin';
const REMOTE = `git@github.com:${SLUG}.git`;
const TIP = '492ff1e38f2b3a4c5d6e7f8091a2b3c4d5e6f701';
const OTHER = '9f4fe3fdb0000000000000000000000000000000';
let dir;
let oldPath;

function ghRow({ number, state, headRefName, headRefOid, mergedAt = null }) {
  return {
    number, state, headRefOid, headRefName, baseRefName: 'main', isCrossRepository: false, mergedAt,
    headRepository: { nameWithOwner: SLUG }, headRepositoryOwner: { login: 'xindong' },
    url: `https://github.com/${SLUG}/pull/${number}`,
  };
}

function apiRow({ number, state, ref, sha, mergedAt = null }) {
  return {
    number, state, merged_at: mergedAt,
    head: { ref, sha, repo: { full_name: SLUG } },
    base: { ref: 'main', repo: { full_name: SLUG } },
  };
}

/** 写入这一轮 gh 的返回：branch 是 `gh pr list --json` 的结果，commit 是 `gh api commits/<sha>/pulls` 的结果或 '422'。 */
function setGh({ branch = [], commit = [] }) {
  writeFileSync(join(dir, 'branch.json'), JSON.stringify(branch));
  if (commit === '422') writeFileSync(join(dir, 'commit-422'), '');
  else {
    rmSync(join(dir, 'commit-422'), { force: true });
    writeFileSync(join(dir, 'commit.json'), JSON.stringify(commit));
  }
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'lethe-pr-contract-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeNodeShim(bin, 'gh', [
    "import { existsSync, readFileSync } from 'node:fs';",
    'const joined = process.argv.slice(2).join(" ");',
    `if (joined.includes('pr list')) { process.stdout.write(readFileSync(${JSON.stringify(join(dir, 'branch.json'))}, 'utf8')); process.exit(0); }`,
    `if (joined.includes('/commits/')) {`,
    `  if (existsSync(${JSON.stringify(join(dir, 'commit-422'))})) { process.stderr.write(${JSON.stringify(`gh: No commit found for SHA: ${TIP} (HTTP 422)\n`)}); process.exit(1); }`,
    `  process.stdout.write(readFileSync(${JSON.stringify(join(dir, 'commit.json'))}, 'utf8')); process.exit(0);`,
    '}',
    "if (joined.includes('/issues/')) { process.stderr.write('gh: Not Found (HTTP 404)\\n'); process.exit(1); }",
    'process.stderr.write(`unexpected gh call: ${joined}\\n`);',
    'process.exit(1);',
    '',
  ].join('\n'));
  oldPath = process.env.PATH;
  process.env.PATH = prependPath(bin, oldPath);
});

afterAll(() => {
  process.env.PATH = oldPath;
  rmSync(dir, { recursive: true, force: true });
});

afterEach(() => setGh({}));

const branchCandidate = (over = {}) => ({
  kind: 'branch',
  repoRoot: '/repo/Project Mivo Canvas-Plugin',
  repoName: 'Project Mivo Canvas-Plugin',
  originUrl: REMOTE,
  defaultBranch: 'main',
  branch: 'cindy/curious-goodall',
  upstreamBranch: null,
  headOid: TIP,
  worktreePath: '/repo/Project Mivo Canvas-Plugin/.cindy-worktrees/curious-goodall',
  isPrimary: false,
  locked: false,
  hasKeepSentinel: false,
  dirty: false,
  occupied: false,
  sessionEvidence: { ok: true, active: false, terminal: true },
  runtimeReferenced: { ok: true, referenced: false },
  orcaLedgerActive: false,
  equivalence: { kind: 'diverged', ahead: 3, behind: 40 },
  numberTokens: [],
  sessionPrNumbers: [],
  idleHours: 30,
  ...over,
});

describe('central PR resolver against real gh output shapes', () => {
  it('SC1: a MERGED PR found by branch name whose head is the local tip reclaims as PR_MERGED', () => {
    setGh({ branch: [ghRow({ number: 2954, state: 'MERGED', headRefName: 'cindy/curious-goodall', headRefOid: TIP, mergedAt: '2026-11-27T10:00:00Z' })] });
    const cand = branchCandidate();
    const pr = buildCentralPrResolver()(cand);
    expect(pr).toEqual({ ok: true, open: false, state: 'MERGED', number: 2954 });
    expect(evaluateSafetyGates({ ...cand, prLookup: pr })).toMatchObject({ decision: 'keep', action: 'none' });
    const v = evaluateSafetyGates({ ...cand, prLookup: pr, worktreePath: cand.worktreePath.replace('.cindy-worktrees', '.worktrees') });
    expect(v.decision).toBe('reclaim');
    expect(v.pathKind).toBe('PR_MERGED');
  });

  it('SC1: a CLOSED PR found by branch name whose head is the local tip reclaims as PR_CLOSED', () => {
    setGh({ branch: [ghRow({ number: 2390, state: 'CLOSED', headRefName: 'cindy/curious-goodall', headRefOid: TIP })] });
    const cand = branchCandidate();
    const pr = buildCentralPrResolver()(cand);
    expect(pr).toEqual({ ok: true, open: false, state: 'CLOSED', number: 2390 });
    expect(evaluateSafetyGates({ ...cand, prLookup: pr })).toMatchObject({ decision: 'keep', action: 'none' });
    expect(evaluateSafetyGates({ ...cand, prLookup: pr, worktreePath: cand.worktreePath.replace('.cindy-worktrees', '.worktrees') }).pathKind).toBe('PR_CLOSED');
  });

  it('SC2: branch name has no PR, the commit lookup finds the merged PR under another head name, unrelated open PRs do not count', () => {
    setGh({
      branch: [],
      commit: [
        apiRow({ number: 2917, state: 'open', ref: 'cindy/clever-panini', sha: OTHER }),
        apiRow({ number: 2963, state: 'closed', ref: 'feat/2961-device-assessment', sha: TIP, mergedAt: '2026-11-28T02:00:00Z' }),
      ],
    });
    const cand = branchCandidate();
    const pr = buildCentralPrResolver()(cand);
    expect(pr).toEqual({ ok: true, open: false, state: 'MERGED', number: 2963 });
    expect(evaluateSafetyGates({ ...cand, prLookup: pr })).toMatchObject({ decision: 'keep', action: 'none' });
    expect(evaluateSafetyGates({ ...cand, prLookup: pr, worktreePath: cand.worktreePath.replace('.cindy-worktrees', '.worktrees') }).decision).toBe('reclaim');
  });

  it('uses GitHub terminal PR evidence to list the session on a kept Cindy worktree', () => {
    setGh({ branch: [ghRow({ number: 2954, state: 'MERGED', headRefName: 'cindy/curious-goodall', headRefOid: TIP, mergedAt: '2026-11-27T10:00:00Z' })] });
    const candidate = branchCandidate({ activeSessionIds: ['worker'], sessionEvidence: { ok: true, active: true } });
    const prLookup = buildCentralPrResolver()(candidate);
    const sessionFacts = { worker: { session: { status: 'active', orca_role: 'worker', updated_at: 1 },
      scheduleBound: false, prRefs: [{ slug: SLUG, number: 2954 }] } };
    expect(toArchiveCandidates({ candidate, prLookup, sessionFacts, prStateOf: () => 'MERGED', nowMs: 3_600_000,
      dev: { id: 'remote', cindyDeviceId: 'device' }, selfId: 'hub' }))
      .toMatchObject([{ target: 'device::worker', worktreePath: candidate.worktreePath }]);
    expect(evaluateSafetyGates({ ...candidate, prLookup })).toMatchObject({ decision: 'keep', action: 'none' });
  });

  it('SC2: an open PR whose head branch is this branch is still OPEN even when found only by commit', () => {
    setGh({ branch: [], commit: [apiRow({ number: 2985, state: 'open', ref: 'cindy/curious-goodall', sha: OTHER })] });
    const cand = branchCandidate();
    const pr = buildCentralPrResolver()(cand);
    expect(pr).toMatchObject({ ok: true, open: true });
    expect(evaluateSafetyGates({ ...cand, prLookup: pr }).decision).toBe('keep');
  });

  it('SC2: a merged PR whose head is not the local tip is not trusted; divergent local work stays', () => {
    setGh({ branch: [ghRow({ number: 2954, state: 'MERGED', headRefName: 'cindy/curious-goodall', headRefOid: OTHER, mergedAt: '2026-11-27T10:00:00Z' })], commit: [] });
    const cand = branchCandidate();
    const pr = buildCentralPrResolver()(cand);
    expect(pr).toMatchObject({ ok: true, open: false, state: null });
    expect(evaluateSafetyGates({ ...cand, prLookup: pr }).decision).toBe('keep');
  });

  it('SC3: HTTP 422 (commit not on GitHub) is "no PR", not a failure; detached local-only work is kept, not blocked', () => {
    setGh({ commit: '422' });
    const detached = branchCandidate({ kind: 'detached', branch: null, detachedOnDefault: false, equivalence: undefined });
    const pr = buildCentralPrResolver()(detached);
    expect(pr).toEqual({ ok: true, open: false, state: null, number: null });
    expect(evaluateSafetyGates({ ...detached, prLookup: pr }).decision).toBe('keep');
  });
});
