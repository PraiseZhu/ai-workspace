// shell/gh-body-guard.sh 的 gh 流程检查（_gh_flow_guard_check，PraiseZhu/ai-workspace#176）。
// Every case runs in a fresh sandbox: HOME points at a fake home and PATH starts with a fake `gh` that answers the
// read-only queries (`pr view`, `issue view`, `api user`) from fixture files and records every other call, so the
// real gh (and GitHub) is never called. The gate scripts in the fake home forward to this checkout's scripts/gates.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { appReadPermissions } from '../skills/approve-exec/scripts/lib/app-token.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const toPosix = (p) => p.replaceAll('\\', '/');
const GUARD_SCRIPT = toPosix(join(REPO_ROOT, 'shell', 'gh-body-guard.sh'));
const POSIX_SH = ['', 'bin', 'sh'].join('/');
const ISSUE_REF = 'PraiseZhu/demo-app#12';
const ISSUE_BODY = readFileSync(join(REPO_ROOT, 'templates', 'task', 'examples', 'task-issue-example.md'), 'utf8')
  .replaceAll('example-org/demo-app', 'PraiseZhu/demo-app');
const PR_BODY = readFileSync(join(REPO_ROOT, 'templates', 'task', 'examples', 'pr-body-example.md'), 'utf8')
  .replaceAll('example-org/demo-app#12', ISSUE_REF);
const SC1_ROW = PR_BODY.split('\n').find((line) => line.startsWith('| SC1 '));
const OWNER_CHARTER = {
  schema: 'approve-exec/charter@1',
  mode: 'lead',
  merge: { auto_request: true, bases: ['main'] },
  conflict: { same_file: 'serial' },
  prereview: 'feature',
  early_start: true,
  max_parallel: 4,
  manual_test: '用户',
  user_words: '批准执行',
  lead_session: 'local:m3max@PraiseZhu/demo-app#10',
  acceptor_session: 'local:build',
  authorization: { entries: [], admin: false, changeCI: false },
};
const OWNER_COMMENTS = [
  {
    id: 1,
    user: { login: 'praisebuild[bot]' },
    body: `批准执行章程：2026-12-27\n\n<!-- approve-exec:charter v1 ${JSON.stringify(OWNER_CHARTER)} -->`,
  },
];
const issueBodyForRepo = (targetRepo) => (
  targetRepo ? ISSUE_BODY.replace('· 对应 1 个 PR', `· PR 在 ${targetRepo} · 对应 1 个 PR`) : ISSUE_BODY
);

function hasShell(shellBin) {
  const res = spawnSync(shellBin, ['-c', 'exit 0'], { encoding: 'utf8' });
  return !res.error && res.status === 0;
}

function getShellsToTest() {
  const shells = ['bash'];
  if (hasShell('zsh')) {
    shells.push('zsh');
  } else if (process.platform === 'darwin') {
    throw new Error('zsh must be available on darwin to test shell/gh-body-guard.sh');
  }
  return shells;
}

const shq = (s) => `'${String(s).replaceAll("'", "'\\''")}'`;

const GREEN_PR = {
  number: 34,
  body: PR_BODY,
  createdAt: '2026-12-12T00:00:00Z',
  author: { login: 'PraiseZhu' },
  mergeStateStatus: 'CLEAN',
  statusCheckRollup: [
    { __typename: 'CheckRun', name: 'personal-ci', status: 'COMPLETED', conclusion: 'SUCCESS' },
    { __typename: 'CheckRun', name: 'optional', status: 'COMPLETED', conclusion: 'SKIPPED' },
    { __typename: 'StatusContext', context: 'local-review', state: 'SUCCESS' },
  ],
};

function createSandbox(t, { gates = true, pr = GREEN_PR, login = 'PraiseZhu', targetRepo = null, buildOwner = true } = {}) {
  const sandbox = mkdtempSync(join(tmpdir(), 'gh-flow-guard-test-'));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));
  const fakeHome = join(sandbox, 'home');
  const bin = join(sandbox, 'bin');
  const work = join(sandbox, 'work');
  for (const d of [fakeHome, bin, work]) mkdirSync(d, { recursive: true });
  assert.notEqual(resolve(fakeHome), resolve(homedir()), 'fake HOME must never equal the real HOME');

  if (gates) {
    const gateDir = join(fakeHome, 'AI-Agent', 'Claude', 'capabilities', 'source', 'scripts');
    mkdirSync(gateDir, { recursive: true });
    for (const name of ['check-pr-body.sh', 'check-pr-issue.sh']) {
      const target = toPosix(join(REPO_ROOT, 'scripts', 'gates', name));
      writeFileSync(join(gateDir, name), `exec bash ${shq(target)} "$@"\n`, { mode: 0o755 });
    }
  }
  const stateDir = join(fakeHome, '.claude', 'state', 'approve-exec');
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(stateDir, 'token-praisebuild-praisezhu.json'),
    JSON.stringify({
      schemaVersion: 2,
      app: 'PraiseBuild',
      owner: 'PraiseZhu',
      entries: [
        {
          permissions: appReadPermissions('PraiseBuild'),
          token: 'fake-praisebuild-read-token',
          expiresAt: Date.now() + 3600_000,
        },
      ],
    }),
    { mode: 0o600 },
  );
  const log = join(sandbox, 'gh-calls.log');
  const queries = join(sandbox, 'gh-queries.log');
  const prJson = join(sandbox, 'pr.json');
  const issueJson = join(sandbox, 'issue.json');
  const userJson = join(sandbox, 'user.json');
  const ownerCommentsJson = join(sandbox, 'owner-comments.json');
  writeFileSync(prJson, JSON.stringify(pr));
  writeFileSync(issueJson, JSON.stringify({ state: 'OPEN', body: issueBodyForRepo(targetRepo) }));
  writeFileSync(userJson, JSON.stringify({ login }));
  writeFileSync(ownerCommentsJson, JSON.stringify(buildOwner ? OWNER_COMMENTS : []));
  writeFileSync(
    join(bin, 'gh'),
    [
      `#!${POSIX_SH}`,
      'case "$1 $2" in',
      // Like real gh, a flag word that swallowed its value ("-R o/r" as one argument) is an unknown flag.
      `  'pr view') printf '%s\\n' "$*" >> "$FAKE_GH_QUERIES"; for a in "$@"; do case "$a" in -*' '*) echo "unknown shorthand flag in $a" >&2; exit 1 ;; esac; done; cat "$FAKE_PR_JSON"; exit 0 ;;`,
      `  'issue view') printf '%s\\n' "$*" >> "$FAKE_GH_QUERIES"; cat "$FAKE_ISSUE_JSON"; if [ "$7" = body ]; then exit "\${FAKE_TARGET_EXIT:-0}"; fi; exit 0 ;;`,
      `  'api user') printf '%s\\n' "$*" >> "$FAKE_GH_QUERIES"; cat "$FAKE_USER_JSON"; exit 0 ;;`,
      `  'api repos/PraiseZhu/demo-app/issues/12') printf '%s\\n' "$*" >> "$FAKE_GH_QUERIES"; jq '. + {number: 12, state: (.state | ascii_downcase)}' "$FAKE_ISSUE_JSON"; exit 0 ;;`,
      `  'api repos/PraiseZhu/demo-app/issues/12/sub_issues?per_page=100') printf '%s\\n' "$*" >> "$FAKE_GH_QUERIES"; printf '%s\\n' '[]'; exit 0 ;;`,
      `  'api repos/PraiseZhu/demo-app/issues/10') printf '%s\\n' "$*" >> "$FAKE_GH_QUERIES"; printf '%s\\n' '{"number":10,"state":"open","body":"> 总 issue\\n"}'; exit 0 ;;`,
      `  'api repos/PraiseZhu/demo-app/issues/10/sub_issues?per_page=100') printf '%s\\n' "$*" >> "$FAKE_GH_QUERIES"; printf '%s\\n' '[{"number":12,"repository_url":"https://api.github.com/repos/PraiseZhu/demo-app","state":"open","body":""}]'; exit 0 ;;`,
      `  'api repos/PraiseZhu/demo-app/issues/10/comments?per_page=100&page=1') printf '%s\\n' "$*" >> "$FAKE_GH_QUERIES"; cat "$FAKE_OWNER_COMMENTS_JSON"; exit 0 ;;`,
      `  'api graphql') exit 1 ;;`,
      'esac',
      `for a in "$@"; do printf '%s\\n' "$a"; done >> "$FAKE_GH_LOG"`,
      `printf '%s\\n' '<end>' >> "$FAKE_GH_LOG"`,
      'exit "${FAKE_GH_EXIT:-0}"',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  writeFileSync(join(work, 'body.md'), PR_BODY);
  writeFileSync(join(work, 'no-issue.md'), PR_BODY.replace(`任务 issue：${ISSUE_REF}\n`, ''));
  writeFileSync(join(work, 'not-open.md'), PR_BODY.replace(/## 验收对照[\s\S]*?(?=## 未执行的验证)/, ''));
  return { sandbox, fakeHome, bin, work, log, queries, prJson, issueJson, userJson, ownerCommentsJson };
}

function run(shellBin, ctx, scriptBody, extraEnv = {}) {
  const env = {
    PATH: `${ctx.bin}${delimiter}${process.env.PATH || ''}`,
    HOME: ctx.fakeHome,
    GIT_CONFIG_NOSYSTEM: '1',
    FAKE_GH_LOG: ctx.log,
    FAKE_GH_QUERIES: ctx.queries,
    FAKE_PR_JSON: ctx.prJson,
    FAKE_ISSUE_JSON: ctx.issueJson,
    FAKE_USER_JSON: ctx.userJson,
    FAKE_OWNER_COMMENTS_JSON: ctx.ownerCommentsJson,
    ...extraEnv,
  };
  const script = `. "${GUARD_SCRIPT}"\n${scriptBody}`;
  const args = shellBin === 'zsh' ? ['-f', '-c', script] : ['--noprofile', '--norc', '-c', script];
  return spawnSync(shellBin, args, { cwd: ctx.work, env, encoding: 'utf8', timeout: 30000 });
}

const ghLine = (args) => `gh ${args.map(shq).join(' ')}`;
const calls = (ctx) => (existsSync(ctx.log) ? readFileSync(ctx.log, 'utf8') : '');

function expectBlocked(shellBin, ctx, args, why, extraEnv = {}) {
  const res = run(shellBin, ctx, ghLine(args), extraEnv);
  assert.equal(res.status, 1, `must be refused: ${args.join(' ')} stdout=${res.stdout} stderr=${res.stderr}`);
  assert.match(res.stderr, /\[GhFlowGuard\]/, `stderr must explain: ${res.stderr}`);
  if (why) assert.match(res.stderr, why);
  assert.equal(calls(ctx), '', `real gh must not run: ${args.join(' ')}`);
  return res;
}

function expectPassed(shellBin, ctx, args, extraEnv = {}) {
  const res = run(shellBin, ctx, ghLine(args), extraEnv);
  assert.equal(res.status, 0, `must pass: ${args.join(' ')} stderr=${res.stderr}`);
  assert.equal(res.stdout, '', 'gate output must not leak into stdout');
  assert.equal(calls(ctx), `${args.join('\n')}\n<end>\n`, 'arguments reach gh unchanged');
  return res;
}

const R = ['-R', 'PraiseZhu/demo-app'];

for (const shellBin of getShellsToTest()) {
  test(`[${shellBin}] SC1: gh pr create without a 任务 issue line is refused`, (t) => {
    expectBlocked(shellBin, createSandbox(t), ['pr', 'create', ...R, '--title', 't', '--body-file', 'no-issue.md'], /缺「任务 issue：owner\/repo#号」/);
  });

  test(`[${shellBin}] SC1: gh pr create whose body fails the open check is refused`, (t) => {
    const res = expectBlocked(shellBin, createSandbox(t), ['pr', 'create', ...R, '--title', 't', '-F', 'not-open.md'], /没过 check-pr-body\.sh --stage open/);
    assert.match(res.stderr, /验收对照/, 'the gate reason is shown');
  });

  test(`[${shellBin}] SC1: gh pr create must use --body-file in an owned repo`, (t) => {
    expectBlocked(shellBin, createSandbox(t), ['pr', 'create', ...R, '--title', 't', '--body', '任务 issue：x'], /必须用 --body-file/);
    expectBlocked(shellBin, createSandbox(t), ['pr', 'create', ...R, '--fill'], /必须用 --body-file/);
  });

  test(`[${shellBin}] SC1: a Mivo repo PR without --draft is refused`, (t) => {
    for (const repo of ['xindong/cindy-mivo-plugin', 'Xindong/Mivo-Canvas-Plugin']) {
      expectBlocked(shellBin, createSandbox(t, { targetRepo: repo }), ['pr', 'create', '-R', repo, '--body-file', 'body.md'], /必须先开 Draft/);
      expectPassed(shellBin, createSandbox(t, { targetRepo: repo }), ['pr', 'create', '-R', repo, '-d', '--body-file', 'body.md']);
      expectPassed(shellBin, createSandbox(t, { targetRepo: repo }), ['pr', 'create', '-R', repo, '--draft', '--body-file', 'body.md']);
    }
  });

  test(`[${shellBin}] SC2: gh pr create without BUILD ownership proof is refused`, (t) => {
    const res = expectBlocked(
      shellBin,
      createSandbox(t, { buildOwner: false }),
      ['pr', 'create', ...R, '--draft', '--title', 't', '--body-file', 'body.md'],
      /BUILD 归属 PraiseZhu\/demo-app#12 拦截，请接管/,
    );
    assert.doesNotMatch(res.stderr, /无法核实任务归属/, 'the fixture must return empty comments instead of failing the gh lookup');
  });

  test(`[${shellBin}] SC1: ordinary bases remain restricted to main or integration/issue-<n>`, (t) => {
    for (const base of [['--base', 'dev'], ['-B', 'integration/issue-x'], ['--base=integration/stage-1'], ['-Brelease']]) {
      expectBlocked(shellBin, createSandbox(t), ['pr', 'create', ...R, ...base, '--body-file', 'body.md'], /不合规/);
    }
    for (const base of [['--base', 'main'], ['-B', 'integration/issue-174'], ['--base=main']]) {
      expectPassed(shellBin, createSandbox(t), ['pr', 'create', ...R, ...base, '--body-file', 'body.md']);
    }
  });

  test(`[${shellBin}] SC10: only the exact release line declared on the linked issue is allowed`, (t) => {
    const create = ['pr', 'create', ...R, '--draft', '-F', 'body.md'];
    const issue = (header, targetRepo = null) => {
      const ctx = createSandbox(t, { targetRepo });
      writeFileSync(ctx.issueJson, JSON.stringify({ state: 'OPEN', body: issueBodyForRepo(targetRepo).replace('PR 指向 main', header) }));
      return ctx;
    };
    const base = 'release/0.10';
    for (const flags of [['--base', base], ['-B' + base], ['--base=' + base]]) {
      const ctx = issue('PR 指向 ' + base);
      expectPassed(shellBin, ctx, [...create, ...flags]);
      assert.match(readFileSync(ctx.queries, 'utf8'), /issue view 12 -R PraiseZhu\/demo-app --json body/);
    }
    expectPassed(shellBin, issue('PR 指向 `release/0.10`'), [...create, '-B', base]);
    for (const header of ['', 'PR 指向 main', 'PR 指向 release/0.100', 'PR 指向 release/0.10-hotfix',
      'PR 指向 release/0x10', 'PR 指向 main，PR 指向 release/0.10', '说明\nPR 指向 release/0.10']) {
      expectBlocked(shellBin, issue(header), [...create, '--base', base], /首行/);
    }
    expectBlocked(shellBin, issue('PR 指向 ' + base), [...create, '--base', base], /读不到/, { FAKE_TARGET_EXIT: '1' });
    expectBlocked(shellBin, issue('PR 指向 ' + base, 'xindong/cindy-mivo-plugin'), ['pr', 'create', '-R', 'xindong/cindy-mivo-plugin',
      '--base', base, '-F', 'body.md'], /必须先开 Draft/);
    expectBlocked(shellBin, issue('PR 指向 ' + base), ['pr', 'create', ...R, '--base', base, '-F', 'not-open.md'], /没过 check-pr-body/);
  });

  test(`[${shellBin}] SC1: gh pr ready with evidence that only says 已自测通过 is refused`, (t) => {
    const vague = { ...GREEN_PR, body: PR_BODY.replace(SC1_ROW, SC1_ROW.replace(/\| 通过 \| .* \|$/, '| 通过 | 已自测通过 |')) };
    assert.notEqual(vague.body, PR_BODY);
    const res = expectBlocked(shellBin, createSandbox(t, { pr: vague }), ['pr', 'ready', '34', ...R], /没过 check-pr-body\.sh --stage ready/);
    assert.match(res.stderr, /已自测通过/);
    const noIssue = { ...GREEN_PR, body: PR_BODY.replace(`任务 issue：${ISSUE_REF}\n`, '') };
    expectBlocked(shellBin, createSandbox(t, { pr: noIssue }), ['pr', 'ready', '34', ...R], /缺「任务 issue/);
    expectPassed(shellBin, createSandbox(t, { pr: vague }), ['pr', 'ready', '34', ...R, '--undo']);
  });

  test(`[${shellBin}] SC1: gh pr merge with an unfinished or failed check, or a blocked state, is refused`, (t) => {
    const cases = [
      [{ __typename: 'CheckRun', name: 'personal-ci', status: 'COMPLETED', conclusion: 'FAILURE' }, /personal-ci（FAILURE）/],
      // Real gh (2.89) reports an unfinished CheckRun with conclusion "" (empty string), not null.
      [{ __typename: 'CheckRun', name: 'personal-ci', status: 'IN_PROGRESS', conclusion: '' }, /personal-ci（IN_PROGRESS）/],
      [{ __typename: 'CheckRun', name: 'local-review', status: 'QUEUED', conclusion: '' }, /local-review（QUEUED）/],
      [{ __typename: 'CheckRun', name: 'personal-ci', status: 'COMPLETED', conclusion: 'CANCELLED' }, /CANCELLED/],
      [{ __typename: 'StatusContext', context: 'local-review', state: 'PENDING' }, /local-review（PENDING）/],
    ];
    for (const [check, why] of cases) {
      const pr = { ...GREEN_PR, statusCheckRollup: [...GREEN_PR.statusCheckRollup, check] };
      expectBlocked(shellBin, createSandbox(t, { pr }), ['pr', 'merge', '34', ...R, '--squash'], why);
    }
    for (const state of ['BLOCKED', 'UNSTABLE', 'DIRTY', 'BEHIND']) {
      expectBlocked(shellBin, createSandbox(t, { pr: { ...GREEN_PR, mergeStateStatus: state } }), ['pr', 'merge', '34', ...R], new RegExp(state));
    }
  });

  test(`[${shellBin}] SC1: gh pr merge --admin rejects self-approved exceptions`, (t) => {
    const blocked = { ...GREEN_PR, mergeStateStatus: 'BLOCKED' };
    expectBlocked(shellBin, createSandbox(t, { pr: blocked }), ['pr', 'merge', '34', ...R, '--admin', '--squash'], /当次授权/);
    expectBlocked(shellBin, createSandbox(t, { pr: blocked }), ['pr', 'merge', '34', ...R, '--admin', '--squash'], /当次授权/, { GH_MERGE_ADMIN_OK: '1', GH_BODY_GUARD_OVERRIDE: '1' });
    const red = { ...blocked, statusCheckRollup: [{ name: 'personal-ci', status: 'COMPLETED', conclusion: 'FAILURE' }] };
    expectBlocked(shellBin, createSandbox(t, { pr: red }), ['pr', 'merge', '34', ...R, '--admin'], /当次授权/, { GH_MERGE_ADMIN_OK: '1' });
  });

  test(`[${shellBin}] SC1: approving someone else's PR is refused`, (t) => {
    expectBlocked(shellBin, createSandbox(t, { login: 'someone-else' }), ['pr', 'review', '34', ...R, '--approve'], /PR 作者是 PraiseZhu，当前登录是 someone-else/);
    expectBlocked(shellBin, createSandbox(t, { login: 'someone-else' }), ['pr', 'review', '-a', '34', ...R], /不批准别人的 PR/);
    expectPassed(shellBin, createSandbox(t, { login: 'praisezhu' }), ['pr', 'review', '34', ...R, '--approve']);
    const comment = createSandbox(t, { login: 'someone-else' });
    expectPassed(shellBin, comment, ['pr', 'review', '34', ...R, '--comment', '-b', 'looks fine']);
    assert.equal(existsSync(comment.queries), false, 'a non-approve review is not looked up');
  });

  test(`[${shellBin}] SC1: third-party repos pass through untouched`, (t) => {
    for (const args of [
      ['pr', 'create', '-R', 'someone/else', '--title', 't', '--body', 'x'],
      ['pr', 'merge', '9', '--repo', 'someone/else', '--admin'],
      ['pr', 'ready', 'https://github.com/someone/else/pull/9'],
      ['pr', 'review', '9', '--repo=someone/else', '--approve'],
    ]) {
      const ctx = createSandbox(t, { login: 'someone-else', pr: { ...GREEN_PR, mergeStateStatus: 'BLOCKED' } });
      expectPassed(shellBin, ctx, args);
      assert.equal(existsSync(ctx.queries), false, `no lookups for a third-party repo: ${args.join(' ')}`);
    }
  });

  test(`[${shellBin}] SC1: fully compliant calls pass and gh receives the original arguments`, (t) => {
    for (const args of [
      ['pr', 'create', ...R, '--draft', '--title', '标题 带空格', '--body-file', 'body.md'],
      ['pr', 'create', '--repo=PraiseZhu/demo-app', '-B', 'main', '-F', 'body.md', '--label', 'x'],
      ['pr', 'ready', '34', ...R],
      ['pr', 'ready', 'https://github.com/PraiseZhu/demo-app/pull/34'],
      ['pr', 'merge', '34', ...R, '--squash', '--delete-branch'],
      ['pr', 'review', '34', ...R, '--approve', '--body', 'ok'],
    ]) {
      expectPassed(shellBin, createSandbox(t), args);
    }
    const ctx = createSandbox(t);
    const res = run(shellBin, ctx, ghLine(['pr', 'merge', '34', ...R]), { FAKE_GH_EXIT: '4' });
    assert.equal(res.status, 4, 'gh exit code is passed through');
  });

  test(`[${shellBin}] SC1: GH_BODY_GUARD_OVERRIDE=1 cannot waive checks`, (t) => {
    const ctx = createSandbox(t, { gates: false });
    const res = run(
      shellBin,
      ctx,
      `GH_BODY_GUARD_OVERRIDE=1 ${ghLine(['pr', 'create', ...R, '--body', 'x'])}\necho "first=$?"\n${ghLine(['pr', 'create', ...R, '--body', 'x'])}\necho "second=$?"`,
    );
    assert.match(res.stdout, /^first=1$/m);
    assert.match(res.stdout, /^second=1$/m);
    assert.equal(calls(ctx), '');
  });

  test(`[${shellBin}] SC1: missing gate scripts refuse create and ready`, (t) => {
    expectBlocked(shellBin, createSandbox(t, { gates: false }), ['pr', 'create', ...R, '--body-file', 'body.md'], /门禁脚本缺失，先同步规则仓/);
    expectBlocked(shellBin, createSandbox(t, { gates: false }), ['pr', 'ready', '34', ...R], /门禁脚本缺失，先同步规则仓/);
  });

  test(`[${shellBin}] the target repo comes from git remote origin, and an unknown repo passes with a note`, (t) => {
    const ctx = createSandbox(t);
    for (const cmd of [['init', '-q'], ['remote', 'add', 'origin', 'git@github.com:PraiseZhu/demo-app.git']]) {
      const g = spawnSync('git', cmd, { cwd: ctx.work, encoding: 'utf8', env: { ...process.env, HOME: ctx.fakeHome, GIT_CONFIG_NOSYSTEM: '1' } });
      assert.equal(g.status, 0, g.stderr);
    }
    expectBlocked(shellBin, ctx, ['pr', 'create', '--title', 't', '--body', 'x'], /必须用 --body-file/);
    expectBlocked(shellBin, createSandbox(t), ['pr', 'create', '--body', 'x'], /必须用 --body-file/, { GH_REPO: 'github.com/PraiseZhu/demo-app' });

    const unknown = createSandbox(t);
    const res = expectPassed(shellBin, unknown, ['pr', 'create', '--title', 't', '--body', 'x']);
    assert.match(res.stderr, /gh 流程检查跳过：无法判断目标仓/);
  });

  test(`[${shellBin}] help, --disable-auto, ready --undo and non-approve reviews are not gated`, (t) => {
    const queued = { ...GREEN_PR, mergeStateStatus: 'BLOCKED', statusCheckRollup: [{ name: 'ci', status: 'QUEUED', conclusion: '' }] };
    for (const args of [
      ['pr', 'create', ...R, '--help'],
      ['pr', 'create', '-h'],
      ['pr', 'ready', '--help'],
      ['pr', 'merge', '--help'],
      ['pr', 'review', '--approve', '--help'],
      ['pr', 'merge', '34', ...R, '--disable-auto'],
    ]) {
      const ctx = createSandbox(t, { gates: false, pr: queued });
      expectPassed(shellBin, ctx, args, { GH_REPO: 'PraiseZhu/demo-app' });
      assert.equal(existsSync(ctx.queries), false, `no lookups: ${args.join(' ')}`);
    }
  });

  // High-risk review of PR #181 (裁决事件 dd8a0449b76d1299): four ways the check picked the wrong repo or skipped a command.
  test(`[${shellBin}] a PR link decides the repo over -R, like gh itself`, (t) => {
    const link = 'https://github.com/PraiseZhu/demo-app/pull/34';
    expectBlocked(shellBin, createSandbox(t), ['pr', 'merge', link, '-R', 'thirdparty/repo', '--admin'], /当次授权/);

    const ready = createSandbox(t);
    expectPassed(shellBin, ready, ['pr', 'ready', link, '-R', 'PraiseZhu/other-repo']);
    const lookups = readFileSync(ready.queries, 'utf8').split('\n');
    assert.equal(lookups[0], `pr view ${link} --json body,number`, '-R is not passed along with a PR link');
    assert.ok(lookups.includes('pr view 34 -R PraiseZhu/demo-app --json body,createdAt'), `ready gate checks the linked PR: ${lookups}`);

    const third = createSandbox(t, { pr: { ...GREEN_PR, mergeStateStatus: 'BLOCKED' } });
    expectPassed(shellBin, third, ['pr', 'merge', 'https://github.com/someone/else/pull/9', '-R', 'PraiseZhu/demo-app', '--admin']);
    assert.equal(existsSync(third.queries), false, 'a third-party link is not gated even with -R PraiseZhu/...');
  });

  test(`[${shellBin}] gh pr new is checked like gh pr create`, (t) => {
    expectBlocked(shellBin, createSandbox(t), ['pr', 'new', ...R, '--title', 't', '--body', 'x'], /必须用 --body-file/);
    expectBlocked(shellBin, createSandbox(t), ['pr', 'new', ...R, '--body-file', 'no-issue.md'], /缺「任务 issue：owner\/repo#号」/);
    expectBlocked(shellBin, createSandbox(t, { targetRepo: 'xindong/cindy-mivo-plugin' }), ['pr', 'new', '-R', 'xindong/cindy-mivo-plugin', '-F', 'body.md'], /必须先开 Draft/);
    expectPassed(shellBin, createSandbox(t), ['pr', 'new', ...R, '--draft', '--body-file', 'body.md']);
    const empty = run(shellBin, createSandbox(t), ghLine(['pr', 'new', ...R, '--body', '']));
    assert.equal(empty.status, 1);
    assert.match(empty.stderr, /\[GhBodyGuard\].*空串/, 'the empty-body check covers the alias too');
  });

  test(`[${shellBin}] only an http(s) link counts as a PR link, not a branch name containing /pull/`, (t) => {
    for (const branch of ['fix/pull/123', 'feat/a/pull/123']) {
      expectBlocked(shellBin, createSandbox(t), ['pr', 'merge', branch, '--admin'], /当次授权/, { GH_REPO: 'PraiseZhu/demo-app' });
      const ctx = createSandbox(t);
      expectPassed(shellBin, ctx, ['pr', 'merge', branch, ...R]);
      assert.equal(readFileSync(ctx.queries, 'utf8'), `pr view ${branch} -R PraiseZhu/demo-app --json mergeStateStatus,statusCheckRollup\n`);
    }
  });

  test(`[${shellBin}] the PR lookup passes -R and the repo as separate arguments whatever the caller's IFS`, (t) => {
    for (const args of [
      ['pr', 'merge', '34', ...R, '--squash'],
      ['pr', 'ready', '34', ...R],
      ['pr', 'review', '34', ...R, '--approve'],
    ]) {
      const ctx = createSandbox(t);
      const res = run(shellBin, ctx, `IFS='\n'\n${ghLine(args)}`);
      assert.equal(res.status, 0, `${args.join(' ')} under IFS=newline: ${res.stderr}`);
      assert.equal(calls(ctx), `${args.join('\n')}\n<end>\n`);
    }
  });

  test(`[${shellBin}] bundled short flags and boolean values are parsed the way gh does`, (t) => {
    const mivo = ['-R', 'xindong/cindy-mivo-plugin'];
    for (const args of [
      ['pr', 'create', ...mivo, '-dt', '标题', '-F', 'body.md'],
      ['pr', 'create', ...mivo, '-dF', 'body.md', '-t', '标题'],
      ['pr', 'create', ...mivo, '-dFbody.md'],
      ['pr', 'create', ...mivo, '--draft=1', '-F=body.md'],
      ['pr', 'create', '-Rxindong/cindy-mivo-plugin', '-d=true', '--body-file=body.md'],
      ['pr', 'merge', '-sb', 'msg', '34', ...R],
      ['pr', 'merge', '-sdt', 'subject', '34', ...R],
    ]) {
      expectPassed(shellBin, createSandbox(t, args[1] === 'create' ? { targetRepo: 'xindong/cindy-mivo-plugin' } : {}), args);
    }
    for (const [args, why, login] of [
      [['pr', 'create', ...mivo, '--draft=false', '-F', 'body.md'], /必须先开 Draft/],
      [['pr', 'create', ...mivo, '-at', 'x', '-F', 'body.md'], /必须先开 Draft/],
      [['pr', 'review', '-ab', 'lgtm', '34', ...R], /不批准别人的 PR/, 'someone-else'],
      [['pr', 'review', '-a=true', '34', ...R], /不批准别人的 PR/, 'someone-else'],
      [['pr', 'review', '--approve=1', '34', ...R], /不批准别人的 PR/, 'someone-else'],
      [['pr', 'merge', '--admin=1', '34', ...R], /当次授权/],
    ]) {
      expectBlocked(shellBin, createSandbox(t, { login: login || 'PraiseZhu', ...(args[1] === 'create' ? { targetRepo: 'xindong/cindy-mivo-plugin' } : {}) }), args, why);
    }
    const sel = createSandbox(t);
    expectPassed(shellBin, sel, ['pr', 'merge', '-sb', 'msg', '34', ...R]);
    assert.match(readFileSync(sel.queries, 'utf8'), /^pr view 34 -R PraiseZhu\/demo-app /, 'the -b value is not taken as the PR');
  });

  test(`[${shellBin}] an unreadable gh pr view answer is reported as such, not as a body problem`, (t) => {
    const garbage = createSandbox(t);
    writeFileSync(garbage.prJson, 'NOT_JSON_GARBAGE');
    expectBlocked(shellBin, garbage, ['pr', 'ready', '34', ...R], /读不懂 gh pr view 的输出/);
    const brokenJq = createSandbox(t);
    writeFileSync(join(brokenJq.bin, 'jq'), `#!${POSIX_SH}\nexit 5\n`, { mode: 0o755 });
    expectBlocked(shellBin, brokenJq, ['pr', 'ready', '34', ...R], /读不懂 gh pr view 的输出/);
  });

  test(`[${shellBin}] other gh commands are not affected`, (t) => {
    for (const args of [
      ['pr', 'view', '34', ...R],
      ['pr', 'list', ...R],
      ['pr', 'edit', '34', ...R, '--title', 'x'],
      ['issue', 'create', ...R, '--title', 't', '--body', 'x'],
      ['api', 'repos/PraiseZhu/demo-app/pulls/34/merge', '-X', 'PUT'],
    ]) {
      const ctx = createSandbox(t, { gates: false });
      const res = run(shellBin, ctx, ghLine(args));
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stderr, '');
      if (args[1] === 'view') {
        // The fake gh answers `pr view` itself and logs it as a query: exactly one call, the user's own.
        assert.equal(readFileSync(ctx.queries, 'utf8'), `${args.join(' ')}\n`);
      } else {
        assert.equal(calls(ctx), `${args.join('\n')}\n<end>\n`);
      }
    }
  });
}

for (const shellBin of getShellsToTest()) {
  test('发布分支无原件时自填正文和章程不能放行 ' + shellBin, t => {
    const ctx = createSandbox(t);
    const scripts = join(ctx.fakeHome, '.claude/skills/approve-exec/scripts');
    mkdirSync(scripts, { recursive: true });
    const entry = { action: 'local-gate', repo: R[1], target: 'release/sample' };
    const charter = { merge: { auto_request: false, bases: [] }, conflict: { same_file: 'serial' },
      prereview: 'all', early_start: false, max_parallel: 1, user_words: '确认', manual_test: '自动',
      lead_session: 'a'.repeat(64) + '::demo', authorization: { entries: [entry] } };
    const [repo, number] = ISSUE_REF.split('#');
    const issue = 'api repos/' + repo + '/issues/' + number;
    const fixture = join(ctx.work, 'fixture.json');
    const body = ISSUE_BODY.replace('（PR 指向 main）', '');
    writeFileSync(ctx.issueJson, JSON.stringify({ state: 'OPEN', body }));
    writeFileSync(fixture, JSON.stringify({ 'api user': { login: 'test' }, [issue]: { body },
      ['api repos/PraiseZhu/demo-app/issues/10/comments?per_page=100&page=1']: [{ user: 'test', body: '<!-- approve-exec:charter v1 ' + JSON.stringify(charter) + ' -->' }] }));
    const module = toPosix(join(REPO_ROOT, 'skills/approve-exec/scripts/charter.mjs'));
    writeFileSync(join(scripts, 'charter.mjs'), 'import {main} from ' + JSON.stringify(module) +
      ';process.exit(main([...process.argv.slice(2),"--gh-fixture",' + JSON.stringify(fixture) + ']));');
    const args = ['pr', 'create', ...R, '--body-file', 'body.md', '--base', entry.target];
    const env = { GH_RELEASE_EVIDENCE: JSON.stringify({ weakenTests: false, skipReview: false,
      failedCheck: false, overBudget: false, irreversibleDelete: false, forceMain: false,
      outsideMessage: false, falsePositive: true, issuePassed: true, bodyPassed: true, documented: true }) };
    expectBlocked(shellBin, ctx, args, /首行/, env);
    writeFileSync(join(ctx.work, 'body.md'), PR_BODY + '\n授权单放行 ' + entry.target + '\n');
    expectBlocked(shellBin, ctx, args, /首行/, { GH_RELEASE_EVIDENCE: '{}' });
    expectBlocked(shellBin, ctx, args, /首行/, env);
  });
}
