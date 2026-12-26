import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CLEANUP_PERMISSIONS,
  collectOpenPrNumbers,
  findCoveringMergedPr,
  GH_APP,
  ghEnvForCleanup,
  isCommitNotFoundError,
  parseGithubRepo,
  parseSlurpedPages,
} from './cleanup-guard.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const GUARD_SCRIPT = join(HERE, 'cleanup-guard.mjs');

function seedSweepTokenCache(stateDir, tokens = { PraiseZhu: 'sweep-praisezhu-token', xindong: 'sweep-xindong-token' }) {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const permissionsKey = JSON.stringify(Object.fromEntries(Object.entries(CLEANUP_PERMISSIONS).sort()));
  const suffix = Buffer.from(permissionsKey).toString('base64url');
  for (const [owner, token] of Object.entries(tokens)) {
    const file = join(stateDir, `token-praisesweepingmonk-${owner.toLowerCase()}-${suffix}.json`);
    writeFileSync(file, JSON.stringify({ owner, permissionsKey, token, expiresAt: Date.now() + 3600_000 }), { mode: 0o600 });
  }
  return stateDir;
}

function makeTempRepo(remoteUrl = 'git@github.com:PraiseZhu/demo-repo.git') {
  const root = mkdtempSync(join(tmpdir(), 'cleanup-guard-test-'));
  const repo = join(root, 'repo');
  const fakeBin = join(root, 'bin');
  const stateDir = seedSweepTokenCache(join(root, 'state'));
  mkdirSync(repo, { recursive: true });
  mkdirSync(fakeBin, { recursive: true });

  const gitEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  const g = (args, cwd = repo) => execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' }).trim();

  g(['init', '-b', 'main']);
  writeFileSync(join(repo, 'README.md'), 'init\n');
  g(['add', 'README.md']);
  g(['commit', '-m', 'init']);
  const mainSha = g(['rev-parse', 'HEAD']);
  g(['remote', 'add', 'origin', remoteUrl]);
  g(['update-ref', 'refs/remotes/origin/main', mainSha]);

  return { root, repo, fakeBin, stateDir, gitEnv, g, mainSha };
}

function writeFakeGh(fakeBin, scriptBody) {
  const ghPath = join(fakeBin, 'gh');
  writeFileSync(ghPath, `#!/usr/bin/env node\n${scriptBody}\n`);
  chmodSync(ghPath, 0o755);
  return ghPath;
}

function runGuard(cwd, fakeBin, args = ['--json'], extraEnv = {}) {
  const stateDir = extraEnv.APPROVE_EXEC_STATE_DIR || join(dirname(fakeBin), 'state');
  return spawnSync(process.execPath, [GUARD_SCRIPT, ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${fakeBin}:${process.env.PATH || ''}`,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      APPROVE_EXEC_STATE_DIR: stateDir,
      ...extraEnv,
    },
  });
}

test('parseGithubRepo accepts GitHub SSH/HTTPS URLs and rejects non-GitHub hosts', () => {
  assert.equal(parseGithubRepo('git@github.com:PraiseZhu/ai-workspace.git'), 'PraiseZhu/ai-workspace');
  assert.equal(parseGithubRepo('git@github.com:PraiseZhu/ai-workspace'), 'PraiseZhu/ai-workspace');
  assert.equal(parseGithubRepo('https://github.com/PraiseZhu/ai-workspace.git'), 'PraiseZhu/ai-workspace');
  assert.equal(parseGithubRepo('https://github.com/PraiseZhu/ai-workspace/'), 'PraiseZhu/ai-workspace');
  assert.equal(parseGithubRepo('ssh://git@github.com:22/PraiseZhu/ai-workspace.git'), 'PraiseZhu/ai-workspace');
  assert.equal(parseGithubRepo('https://gitlab.com/PraiseZhu/ai-workspace.git'), null);
  assert.equal(parseGithubRepo('https://github.com.evil.com/PraiseZhu/ai-workspace.git'), null);
  assert.equal(parseGithubRepo('git@evil-github.com:PraiseZhu/ai-workspace.git'), null);
  assert.equal(parseGithubRepo('https://github.com/PraiseZhu/ai-workspace/extra'), null);
});

test('isCommitNotFoundError distinguishes GitHub 422 unpushed SHA from other failures', () => {
  assert.equal(
    isCommitNotFoundError('{"message":"No commit found for SHA: abc","status":"422"}', 'gh: No commit found for SHA: abc (HTTP 422)'),
    true,
  );
  assert.equal(isCommitNotFoundError('', 'gh: No commit found for SHA: abc (HTTP 422)'), true);
  assert.equal(isCommitNotFoundError('{"message":"API rate limit exceeded","status":"403"}', 'HTTP 403'), false);
  assert.equal(isCommitNotFoundError('{"message":"Internal Server Error","status":"500"}', 'HTTP 500'), false);
});

test('parseSlurpedPages flattens paginated arrays and rejects malformed payloads', () => {
  assert.deepEqual(parseSlurpedPages('[]'), []);
  assert.deepEqual(parseSlurpedPages('[[{"number":1}],[{"number":2}]]'), [{ number: 1 }, { number: 2 }]);
  assert.deepEqual(parseSlurpedPages('[{"number":1}]'), [{ number: 1 }]);
  assert.throws(() => parseSlurpedPages('{"message":"error"}'));
  assert.throws(() => parseSlurpedPages('[[{"number":1}],{"bad":true}]'));
});

test('collectOpenPrNumbers deduplicates branch + commit open PRs and ignores unrelated stacked PR on ancestor-merged branch', () => {
  const head = 'a'.repeat(40);
  const open = collectOpenPrNumbers({
    branchPulls: [{ number: 10 }],
    commitPulls: [
      { number: 10, state: 'open', head: { sha: head, ref: 'feat/a', repo: { full_name: 'PraiseZhu/demo' } }, base: { repo: { full_name: 'PraiseZhu/demo' } } },
      { number: 11, state: 'open', head: { sha: head, ref: 'renamed/a', repo: { full_name: 'PraiseZhu/demo' } }, base: { repo: { full_name: 'PraiseZhu/demo' } } },
      { number: 12, state: 'closed', merged_at: '2026-11-30T11:00:00Z', head: { sha: head, ref: 'renamed/a' } },
      { number: 13, state: 'open', head: { sha: 'b'.repeat(40), ref: 'fork/a', repo: { full_name: 'other/demo' } }, base: { repo: { full_name: 'PraiseZhu/demo' } } },
    ],
    githubRepo: 'PraiseZhu/demo',
    head,
    headBranches: ['feat/a'],
    ancestorMerged: false,
  });
  assert.deepEqual([...open].sort((a, b) => a - b), [10, 11]);

  const afterAncestorMerge = collectOpenPrNumbers({
    branchPulls: [],
    commitPulls: [
      { number: 20, state: 'open', head: { sha: 'c'.repeat(40), ref: 'feat/stacked', repo: { full_name: 'PraiseZhu/demo' } }, base: { repo: { full_name: 'PraiseZhu/demo' } } },
    ],
    githubRepo: 'PraiseZhu/demo',
    head,
    headBranches: ['feat/a'],
    ancestorMerged: true,
  });
  assert.equal(afterAncestorMerge.size, 0);
});

test('findCoveringMergedPr requires merged_at, matching base branch, and commit coverage', () => {
  const head = 'a'.repeat(40);
  const res = findCoveringMergedPr({
    branchPulls: [],
    commitPulls: [
      // closed without merge -> must ignore
      { number: 41, state: 'closed', merged_at: null, base: { ref: 'main', repo: { full_name: 'PraiseZhu/demo' } }, head: { ref: 'docs/x', sha: head } },
      // merged into non-base branch -> must ignore
      { number: 42, state: 'closed', merged_at: '2026-11-30T10:00:00Z', base: { ref: 'integration/x', repo: { full_name: 'PraiseZhu/demo' } }, head: { ref: 'docs/x', sha: head } },
      // valid squash-merged PR under renamed branch
      { number: 45, state: 'closed', merged_at: '2026-11-30T11:37:57Z', base: { ref: 'main', repo: { full_name: 'PraiseZhu/demo' } }, head: { ref: 'docs/merge-review-tiers', sha: head } },
    ],
    githubRepo: 'PraiseZhu/demo',
    baseBranch: 'main',
    head,
    coversHead: (sha) => sha === head,
  });
  assert.deepEqual(res, {
    number: 45,
    headRefOid: head,
    headRefName: 'docs/merge-review-tiers',
  });
});

test('CLI allows squash-merged branch pushed under a renamed remote PR branch (commit SHA match)', () => {
  const { root, repo, fakeBin, g } = makeTempRepo();
  try {
    g(['checkout', '-b', 'cindy/proud-archimedes']);
    writeFileSync(join(repo, 'doc.md'), 'change\n');
    g(['add', 'doc.md']);
    g(['commit', '-m', 'docs change']);
    const featureSha = g(['rev-parse', 'HEAD']);

    writeFakeGh(fakeBin, `
      const args = process.argv.slice(2);
      if (args[0] === 'pr' && args[1] === 'list') {
        process.stdout.write('[]');
        process.exit(0);
      }
      if (args[0] === 'api') {
        const page1 = [];
        const page2 = [{
          number: 45,
          state: 'closed',
          merged_at: '2026-11-30T11:37:57Z',
          base: { ref: 'main', repo: { full_name: 'PraiseZhu/demo-repo' } },
          head: { ref: 'docs/merge-review-tiers', sha: ${JSON.stringify(featureSha)}, repo: { full_name: 'PraiseZhu/demo-repo' } },
        }];
        process.stdout.write(JSON.stringify([page1, page2]));
        process.exit(0);
      }
      process.exit(1);
    `);

    const res = runGuard(repo, fakeBin);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const verdict = JSON.parse(res.stdout);
    assert.equal(verdict.allow, true);
    assert.equal(verdict.checks.merged, true);
    assert.equal(verdict.checks.mergedVia, 'pr');
    assert.deepEqual(verdict.checks.mergedPr, {
      number: 45,
      headRefOid: featureSha,
      headRefName: 'docs/merge-review-tiers',
    });
    assert.equal(verdict.checks.openPrCount, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI refuses (even with --force) when commit has an open PR under a renamed remote branch', () => {
  const { root, repo, fakeBin, g } = makeTempRepo();
  try {
    g(['checkout', '-b', 'cindy/proud-archimedes']);
    writeFileSync(join(repo, 'doc.md'), 'wip\n');
    g(['add', 'doc.md']);
    g(['commit', '-m', 'wip']);
    const featureSha = g(['rev-parse', 'HEAD']);

    writeFakeGh(fakeBin, `
      const args = process.argv.slice(2);
      if (args[0] === 'pr' && args[1] === 'list') {
        process.stdout.write('[]');
        process.exit(0);
      }
      if (args[0] === 'api') {
        process.stdout.write(JSON.stringify([[{
          number: 99,
          state: 'open',
          merged_at: null,
          base: { ref: 'main', repo: { full_name: 'PraiseZhu/demo-repo' } },
          head: { ref: 'docs/in-flight', sha: ${JSON.stringify(featureSha)}, repo: { full_name: 'PraiseZhu/demo-repo' } },
        }]]));
        process.exit(0);
      }
      process.exit(1);
    `);

    const normalRes = runGuard(repo, fakeBin, ['--json']);
    assert.equal(normalRes.status, 3);
    const normalVerdict = JSON.parse(normalRes.stdout);
    assert.equal(normalVerdict.allow, false);
    assert.equal(normalVerdict.checks.openPrCount, 1);

    const forceRes = runGuard(repo, fakeBin, ['--json', '--force']);
    assert.equal(forceRes.status, 3);
    const forceVerdict = JSON.parse(forceRes.stdout);
    assert.equal(forceVerdict.allow, false);
    assert.equal(forceVerdict.checks.openPrCount, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI treats GitHub HTTP 422 unpushed SHA as 0 commit PRs and still refuses unmerged local commits', () => {
  const { root, repo, fakeBin, g } = makeTempRepo();
  try {
    g(['checkout', '-b', 'cindy/local-only']);
    writeFileSync(join(repo, 'local.txt'), 'unpushed\n');
    g(['add', 'local.txt']);
    g(['commit', '-m', 'local unpushed']);

    writeFakeGh(fakeBin, `
      const args = process.argv.slice(2);
      if (args[0] === 'pr' && args[1] === 'list') {
        process.stdout.write('[]');
        process.exit(0);
      }
      if (args[0] === 'api') {
        process.stdout.write(JSON.stringify({ message: 'No commit found for SHA: x', status: '422' }));
        process.stderr.write('gh: No commit found for SHA: x (HTTP 422)\\n');
        process.exit(1);
      }
      process.exit(1);
    `);

    const res = runGuard(repo, fakeBin);
    assert.equal(res.status, 3);
    const verdict = JSON.parse(res.stdout);
    assert.equal(verdict.allow, false);
    assert.equal(verdict.checks.providerOk, true);
    assert.equal(verdict.checks.openPrCount, 0);
    assert.equal(verdict.checks.merged, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI fails closed on HTTP 500 from commit pulls API and never drops open PR already found by branch', () => {
  const { root, repo, fakeBin, g } = makeTempRepo();
  try {
    g(['checkout', '-b', 'cindy/api-error']);
    writeFileSync(join(repo, 'x.txt'), 'x\n');
    g(['add', 'x.txt']);
    g(['commit', '-m', 'x']);

    writeFakeGh(fakeBin, `
      const args = process.argv.slice(2);
      if (args[0] === 'pr' && args[1] === 'list' && args.includes('open')) {
        process.stdout.write(JSON.stringify([{ number: 88, headRefOid: 'deadbeef' }]));
        process.exit(0);
      }
      if (args[0] === 'api') {
        process.stderr.write('gh: Internal Server Error (HTTP 500)\\n');
        process.exit(1);
      }
      process.exit(1);
    `);

    const normalRes = runGuard(repo, fakeBin, ['--json']);
    assert.equal(normalRes.status, 3);
    const normalVerdict = JSON.parse(normalRes.stdout);
    assert.equal(normalVerdict.checks.providerOk, false);
    assert.equal(normalVerdict.checks.openPrCount, 1);

    // Even with --force, already-detected open PR #88 must still refuse
    const forceRes = runGuard(repo, fakeBin, ['--json', '--force']);
    assert.equal(forceRes.status, 3);
    const forceVerdict = JSON.parse(forceRes.stdout);
    assert.equal(forceVerdict.allow, false);
    assert.equal(forceVerdict.checks.openPrCount, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI executes via symlink path (matching ~/.claude/skills symlink layout)', () => {
  const { root, repo, fakeBin, stateDir, g } = makeTempRepo();
  try {
    g(['checkout', '-b', 'feat/symlink-test']);
    writeFakeGh(fakeBin, `
      const args = process.argv.slice(2);
      if (args[0] === 'pr' && args[1] === 'list') { process.stdout.write('[]'); process.exit(0); }
      if (args[0] === 'api') { process.stdout.write('[]'); process.exit(0); }
      process.exit(1);
    `);
    const linkPath = join(root, 'cleanup-guard-link.mjs');
    execFileSync('ln', ['-s', GUARD_SCRIPT, linkPath]);
    const res = spawnSync(process.execPath, [linkPath, '--json'], {
      cwd: repo,
      encoding: 'utf8',
      env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH || ''}`, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', APPROVE_EXEC_STATE_DIR: stateDir },
    });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const verdict = JSON.parse(res.stdout);
    assert.equal(verdict.allow, true);
    assert.equal(verdict.checks.mergedVia, 'ancestor');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI refuses closed-without-merge PR returned by commit pulls API', () => {
  const { root, repo, fakeBin, g } = makeTempRepo();
  try {
    g(['checkout', '-b', 'cindy/closed-not-merged']);
    writeFileSync(join(repo, 'abandoned.txt'), 'nope\n');
    g(['add', 'abandoned.txt']);
    g(['commit', '-m', 'abandoned']);
    const featureSha = g(['rev-parse', 'HEAD']);

    writeFakeGh(fakeBin, `
      const args = process.argv.slice(2);
      if (args[0] === 'pr' && args[1] === 'list') { process.stdout.write('[]'); process.exit(0); }
      if (args[0] === 'api') {
        process.stdout.write(JSON.stringify([[{
          number: 77,
          state: 'closed',
          merged_at: null,
          base: { ref: 'main', repo: { full_name: 'PraiseZhu/demo-repo' } },
          head: { ref: 'docs/abandoned', sha: ${JSON.stringify(featureSha)}, repo: { full_name: 'PraiseZhu/demo-repo' } },
        }]]));
        process.exit(0);
      }
      process.exit(1);
    `);

    const res = runGuard(repo, fakeBin);
    assert.equal(res.status, 3);
    const verdict = JSON.parse(res.stdout);
    assert.equal(verdict.allow, false);
    assert.equal(verdict.checks.merged, false);
    assert.equal(verdict.checks.mergedPr, null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI checks upstream remote tracking branch for open PR even when local commit is unpushed (HTTP 422)', () => {
  const { root, repo, fakeBin, g, mainSha } = makeTempRepo();
  try {
    g(['checkout', '-b', 'cindy/tracks-renamed']);
    g(['update-ref', 'refs/remotes/origin/feat/remote-name', mainSha]);
    g(['branch', '--set-upstream-to=origin/feat/remote-name']);
    writeFileSync(join(repo, 'local2.txt'), 'unpushed\n');
    g(['add', 'local2.txt']);
    g(['commit', '-m', 'local ahead']);

    writeFakeGh(fakeBin, `
      const args = process.argv.slice(2);
      if (args[0] === 'pr' && args[1] === 'list' && args.includes('open')) {
        const headIdx = args.indexOf('--head');
        const headName = headIdx >= 0 ? args[headIdx + 1] : '';
        if (headName === 'feat/remote-name') {
          process.stdout.write(JSON.stringify([{ number: 123, headRefOid: '1111111111111111111111111111111111111111', headRefName: 'feat/remote-name' }]));
        } else {
          process.stdout.write('[]');
        }
        process.exit(0);
      }
      if (args[0] === 'api') {
        process.stdout.write(JSON.stringify({ message: 'No commit found for SHA: x', status: '422' }));
        process.stderr.write('gh: No commit found for SHA: x (HTTP 422)\\n');
        process.exit(1);
      }
      process.exit(1);
    `);

    const res = runGuard(repo, fakeBin, ['--json', '--force']);
    assert.equal(res.status, 3);
    const verdict = JSON.parse(res.stdout);
    assert.equal(verdict.allow, false);
    assert.equal(verdict.checks.openPrCount, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('findCoveringMergedPr omits headRefName when merged PR came from a fork repo', () => {
  const head = 'b'.repeat(40);
  const res = findCoveringMergedPr({
    branchPulls: [],
    commitPulls: [
      {
        number: 60,
        state: 'closed',
        merged_at: '2026-11-30T11:37:57Z',
        base: { ref: 'main', repo: { full_name: 'PraiseZhu/demo' } },
        head: { ref: 'develop', sha: head, repo: { full_name: 'contributor/demo' } },
      },
    ],
    githubRepo: 'PraiseZhu/demo',
    baseBranch: 'main',
    head,
    coversHead: (sha) => sha === head,
  });
  assert.deepEqual(res, {
    number: 60,
    headRefOid: head,
    headRefName: null,
  });
});

test('CLI allows already squash-merged branch even when an unrelated downstream stacked open PR contains HEAD', () => {
  const { root, repo, fakeBin, g } = makeTempRepo();
  try {
    g(['checkout', '-b', 'cindy/base-merged']);
    writeFileSync(join(repo, 'a.txt'), 'a\n');
    g(['add', 'a.txt']);
    g(['commit', '-m', 'base feature']);
    const featureSha = g(['rev-parse', 'HEAD']);

    writeFakeGh(fakeBin, `
      const args = process.argv.slice(2);
      if (args[0] === 'pr' && args[1] === 'list') { process.stdout.write('[]'); process.exit(0); }
      if (args[0] === 'api') {
        process.stdout.write(JSON.stringify([[
          {
            number: 45,
            state: 'closed',
            merged_at: '2026-11-30T11:37:57Z',
            base: { ref: 'main', repo: { full_name: 'PraiseZhu/demo-repo' } },
            head: { ref: 'docs/base-feature', sha: ${JSON.stringify(featureSha)}, repo: { full_name: 'PraiseZhu/demo-repo' } },
          },
          {
            number: 61,
            state: 'open',
            merged_at: null,
            base: { ref: 'main', repo: { full_name: 'PraiseZhu/demo-repo' } },
            head: { ref: 'feat/downstream-stack', sha: '${'f'.repeat(40)}', repo: { full_name: 'PraiseZhu/demo-repo' } },
          },
        ]]));
        process.exit(0);
      }
      process.exit(1);
    `);

    const res = runGuard(repo, fakeBin);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const verdict = JSON.parse(res.stdout);
    assert.equal(verdict.allow, true);
    assert.equal(verdict.checks.mergedVia, 'pr');
    assert.equal(verdict.checks.openPrCount, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('SKILL.md Phase 4 only adds renamed remote branch when MERGED_PR_HEAD == V_HEAD and blocks long-lived branches', () => {
  const skillMd = execFileSync('cat', [join(HERE, '..', 'SKILL.md')], { encoding: 'utf8' });
  const match = skillMd.match(/if \[\[ "\$KEEP_REMOTE" != "true" \]\]; then\n  REMOTE_CANDIDATES[\s\S]*?^fi/m);
  assert.ok(match, 'Phase 4 remote candidate block must exist in SKILL.md');
  const snippet = match[0];

  const evalCandidates = (env) => {
    const script = `
set -euo pipefail
KEEP_REMOTE="false"
DELETED_BRANCH="$T_DELETED_BRANCH"
MERGED_PR_BRANCH="$T_MERGED_PR_BRANCH"
MERGED_PR_HEAD="$T_MERGED_PR_HEAD"
V_HEAD="$T_V_HEAD"
BASE_BRANCH="main"
REMOTE_CANDIDATES=("$DELETED_BRANCH")
${snippet.split('\n').slice(2).join('\n').split('  REMOTE_FOUND="false"')[0]}
printf '%s\\n' "\${REMOTE_CANDIDATES[@]}"
`;
    return execFileSync('bash', ['-c', script], { encoding: 'utf8', env: { ...process.env, ...env } })
      .trim()
      .split('\n')
      .filter(Boolean);
  };

  // Exact HEAD match on feature PR branch -> included
  assert.deepEqual(
    evalCandidates({
      T_DELETED_BRANCH: 'cindy/proud-archimedes',
      T_MERGED_PR_BRANCH: 'docs/merge-review-tiers',
      T_MERGED_PR_HEAD: 'a'.repeat(40),
      T_V_HEAD: 'a'.repeat(40),
    }),
    ['cindy/proud-archimedes', 'docs/merge-review-tiers'],
  );

  // Ancestor-only match (HEAD != MERGED_PR_HEAD) -> MUST NOT include PR branch
  assert.deepEqual(
    evalCandidates({
      T_DELETED_BRANCH: 'cindy/feature-inner',
      T_MERGED_PR_BRANCH: 'docs/combined-pr',
      T_MERGED_PR_HEAD: 'b'.repeat(40),
      T_V_HEAD: 'a'.repeat(40),
    }),
    ['cindy/feature-inner'],
  );

  // Long-lived shared branches -> MUST NEVER be included even if HEAD matches
  for (const shared of ['main', 'master', 'develop', 'dev', 'release/1.2', 'integration/stage-1', 'hotfix/urgent']) {
    assert.deepEqual(
      evalCandidates({
        T_DELETED_BRANCH: 'cindy/shared-test',
        T_MERGED_PR_BRANCH: shared,
        T_MERGED_PR_HEAD: 'a'.repeat(40),
        T_V_HEAD: 'a'.repeat(40),
      }),
      ['cindy/shared-test'],
      `long-lived branch ${shared} must not be added to REMOTE_CANDIDATES`,
    );
  }
});

test('#192 SC1 cleanup-guard 对 PraiseZhu、xindong 每次 gh 调用带 PraiseSweepingMonk 令牌，makecindy/cindy 回退个人并留 1 行', () => {
  for (const [remoteUrl, expectedToken] of [
    ['git@github.com:PraiseZhu/demo-repo.git', 'sweep-praisezhu-token'],
    ['git@github.com:xindong/mivo-canvas-plugin.git', 'sweep-xindong-token'],
  ]) {
    const { root, repo, fakeBin, g } = makeTempRepo(remoteUrl);
    try {
      const logFile = join(root, 'gh-calls.jsonl');
      g(['checkout', '-b', 'cindy/check-app']);
      writeFileSync(join(repo, 'unmerged.txt'), 'x\n');
      g(['add', 'unmerged.txt']);
      g(['commit', '-m', 'ahead']);
      writeFakeGh(fakeBin, `
        const fs = require('node:fs');
        fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({
          args: process.argv.slice(2),
          app: process.env.GH_APP ?? null,
          token: process.env.GH_TOKEN ?? null,
          githubToken: process.env.GITHUB_TOKEN ?? null,
        }) + '\\n');
        process.stdout.write('[]');
        process.exit(0);
      `);
      const res = runGuard(repo, fakeBin, ['--json'], { GH_TOKEN: 'personal', GITHUB_TOKEN: 'personal2' });
      assert.equal(res.status, 3, res.stderr || res.stdout);
      const calls = readFileSync(logFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      assert.equal(calls.length, 3);
      for (const call of calls) {
        assert.equal(call.app, GH_APP);
        assert.equal(call.token, expectedToken);
        assert.equal(call.githubToken, null);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  const { root, repo, fakeBin, g } = makeTempRepo('git@github.com:makecindy/cindy.git');
  try {
    const logFile = join(root, 'gh-calls.jsonl');
    g(['checkout', '-b', 'cindy/check-fallback']);
    writeFileSync(join(repo, 'unmerged.txt'), 'x\n');
    g(['add', 'unmerged.txt']);
    g(['commit', '-m', 'ahead']);
    writeFakeGh(fakeBin, `
      const fs = require('node:fs');
      fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({
        args: process.argv.slice(2),
        app: process.env.GH_APP ?? null,
        token: process.env.GH_TOKEN ?? null,
        githubToken: process.env.GITHUB_TOKEN ?? null,
      }) + '\\n');
      process.stdout.write('[]');
      process.exit(0);
    `);
    const res = runGuard(repo, fakeBin, ['--json'], { GH_TOKEN: 'personal', GITHUB_TOKEN: 'personal2' });
    assert.equal(res.status, 3, res.stderr || res.stdout);
    const calls = readFileSync(logFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(calls.length, 3);
    for (const call of calls) {
      assert.equal(call.app, null);
      assert.equal(call.token, null);
      assert.equal(call.githubToken, null);
    }
    const fallbackLines = res.stderr.trim().split('\n').filter((line) => line.includes('personal_fallback'));
    assert.deepEqual(fallbackLines, ['personal_fallback: makecindy']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  const env = ghEnvForCleanup('PraiseZhu/demo-repo', {
    env: { GITHUB_TOKEN: 'personal' },
    getToken: (owner, opts) => {
      assert.equal(owner, 'PraiseZhu');
      assert.equal(opts.app, 'PraiseSweepingMonk');
      assert.deepEqual(opts.permissions, CLEANUP_PERMISSIONS);
      return 'unit-sweep-token';
    },
  });
  assert.equal(env.GH_APP, 'PraiseSweepingMonk');
  assert.equal(env.GH_TOKEN, 'unit-sweep-token');
  assert.equal(env.GITHUB_TOKEN, undefined);
});

for (const scenario of ['base', 'multiple', 'ordinary', 'different-tree', 'foreign-parent']) {
  test(`squash 后本地合入基线：${scenario}`, () => {
    const { root, repo, fakeBin, g } = makeTempRepo();
    try {
      g(['checkout', '-b', 'topic']);
      writeFileSync(join(repo, 'feature'), 'feature\n');
      g(['add', 'feature']);
      g(['commit', '-m', 'feature']);
      const prHead = g(['rev-parse', 'HEAD']);
      g(['checkout', 'main']);
      g(['merge', '--squash', 'topic']);
      g(['commit', '-m', 'squashed']);
      g(['update-ref', 'refs/remotes/origin/main', 'HEAD']);
      if (scenario === 'foreign-parent') {
        g(['checkout', '-b', 'other']);
        g(['commit', '--allow-empty', '-m', 'outside main']);
      }
      g(['checkout', 'topic']);
      if (scenario === 'ordinary') g(['commit', '--allow-empty', '-m', 'local']);
      if (scenario === 'different-tree') {
        g(['merge', '--no-commit', 'main']);
        writeFileSync(join(repo, 'feature'), 'local resolution\n');
        g(['commit', '-am', 'changed merge']);
      } else {
        g(['merge', '--no-edit', scenario === 'foreign-parent' ? 'other' : 'main']);
      }
      if (scenario === 'multiple') {
        g(['checkout', 'main']);
        g(['commit', '--allow-empty', '-m', 'next']);
        g(['update-ref', 'refs/remotes/origin/main', 'HEAD']);
        g(['checkout', 'topic']);
        g(['merge', '--no-edit', 'main']);
      }
      writeFakeGh(fakeBin, `
        const merged = [{number: 42, headRefOid: '${prHead}', baseRefName: 'main'}];
        console.log(JSON.stringify(process.argv.includes('merged') ? merged : []));
      `);
      const result = runGuard(repo, fakeBin);
      const verdict = JSON.parse(result.stdout);
      const allow = scenario === 'base' || scenario === 'multiple';
      assert.equal(verdict.allow, allow, result.stdout);
      assert.equal(verdict.checks.mergedVia, allow ? 'pr-base-merge' : null);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}
