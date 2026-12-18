import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { LOCAL_PATH_RE } from '../../approve-exec/scripts/render-acceptance-handoff.mjs';
import { CLOSEOUT_STEPS, inspect } from '../scripts/accept.mjs';
import { ACCEPT_PREFLIGHT_SCHEMA, runAcceptPreflight } from '../scripts/accept-preflight.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/accept-preflight.mjs', import.meta.url));
const NOW = '2026-12-18T08:00:00Z';
const ROOT = 'PraiseZhu/ai-workspace#100';
const ROOT_PATH = 'repos/PraiseZhu/ai-workspace/issues/100';
const CHILD_PATH = 'repos/PraiseZhu/ai-workspace/issues/101';
const PULL_PATH = 'repos/PraiseZhu/ai-workspace/pulls/102';
const PR_REF = 'PraiseZhu/ai-workspace#102';
const REPO_API_URL = 'https://api.github.com/repos/PraiseZhu/ai-workspace';
const UNLINKED_SEARCH = `search/issues?q=${encodeURIComponent('is:issue is:open user:PraiseZhu in:body "总 issue" 100')}&per_page=100&page=1`;
const OK_NOTE = '审查：通过；e2e：通过';
const USER = { login: 'PraiseZhu' };

function gitNoSign(dir, args) {
  const res = spawnSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_COUNT: '3',
      GIT_CONFIG_KEY_0: 'commit.gpgsign',
      GIT_CONFIG_VALUE_0: 'false',
      GIT_CONFIG_KEY_1: 'user.name',
      GIT_CONFIG_VALUE_1: 'Test User',
      GIT_CONFIG_KEY_2: 'user.email',
      GIT_CONFIG_VALUE_2: 'test@example.invalid',
    },
  });
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout.trim();
}

function makeTempGitRepo(t) {
  const root = mkdtempSync(join(tmpdir(), 'accept-preflight-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repoDir = join(root, 'repo');
  mkdirSync(repoDir, { recursive: true });
  gitNoSign(repoDir, ['init', '-b', 'main']);
  writeFileSync(join(repoDir, 'README.md'), '# fixture\n');
  gitNoSign(repoDir, ['add', 'README.md']);
  gitNoSign(repoDir, ['commit', '-m', 'init']);
  const head = gitNoSign(repoDir, ['rev-parse', 'HEAD']);
  return { root, repoDir, head };
}

function makeCloseout(prRef, leadSession, overrides = {}) {
  const step = (target) => ({ status: 'done', target, source: 'preflight-test', checked_at: NOW });
  const entry = Object.fromEntries(Object.keys(CLOSEOUT_STEPS).map((k) => [k, step(`${k}-ok`)]));
  entry.schedules_deleted = { status: 'not_needed', target: '0 条残留', source: 'schedule_list', checked_at: NOW };
  return {
    residual_schedules: 0,
    prs: { [prRef]: { ...entry, ...overrides } },
  };
}

function makeHandoffComment(id, closeout, { includeSchema = true, extraBody = '' } = {}) {
  const mark = includeSchema
    ? `\n\n<!-- approve-exec:closeout v1 ${JSON.stringify({ closeout_schema: 1, closeout })} -->`
    : '';
  return {
    id,
    created_at: NOW,
    user: USER,
    html_url: `https://github.com/PraiseZhu/ai-workspace/issues/100#issuecomment-${id}`,
    body: `[批准执行] 交接验收 · 第 1 次\n总 issue：${ROOT}${extraBody ? `\n${extraBody}` : ''}${mark}`,
  };
}

function makeFixture({
  head,
  leadSession = 'local:m3max@PraiseZhu/ai-workspace#100',
  rootState = 'open',
  childState = 'closed',
  prState = 'closed',
  prMergedAt = NOW,
  verdictHead = head,
  verdictNote = OK_NOTE,
  includeHandoff = true,
  includeSchema = true,
  closeoutOverrides = {},
  residualSchedules = 0,
  unlinkedItems = [],
  extraHandoffText = '',
  rootScLines = [
    '- [ ] SC1 单测通过。验证：unit',
    '- [ ] SC2 真机自动干跑通过。验证：cindy-mac，证据：自动（CLI 退出码）',
  ],
} = {}) {
  const charterComment = {
    id: 1,
    created_at: NOW,
    user: USER,
    html_url: 'https://github.com/PraiseZhu/ai-workspace/issues/100#issuecomment-1',
    body: `批准执行章程：2026-12-18\n\n<!-- approve-exec:charter v1 ${JSON.stringify({
      merge: { auto_request: true, bases: ['main'] },
      conflict: { same_file: 'serial' },
      prereview: 'feature',
      early_start: false,
      max_parallel: 4,
      manual_test: '用户',
      user_words: '批准执行 100',
      lead_session: leadSession,
      acceptor_session: 'local:build',
    })} -->`,
  };
  const closeout = { ...makeCloseout(PR_REF, leadSession, closeoutOverrides), residual_schedules: residualSchedules };
  const rootComments = [charterComment];
  if (includeHandoff) {
    rootComments.push(makeHandoffComment(2, closeout, { includeSchema, extraBody: extraHandoffText }));
  }

  const childComments = [
    {
      id: 11,
      created_at: NOW,
      user: USER,
      html_url: 'https://github.com/PraiseZhu/ai-workspace/issues/101#issuecomment-11',
      body: `批准执行 dispatch\n\n<!-- approve-exec:event v1 ${JSON.stringify({
        type: 'dispatch', ref: 'PraiseZhu/ai-workspace#101', session: 'local:1', at: NOW, id: '0000000000000011',
      })} -->`,
    },
    {
      id: 12,
      created_at: NOW,
      user: USER,
      html_url: 'https://github.com/PraiseZhu/ai-workspace/issues/101#issuecomment-12',
      body: `批准执行 verdict_pass\n\n<!-- approve-exec:event v1 ${JSON.stringify({
        type: 'verdict_pass', ref: 'PraiseZhu/ai-workspace#101', pr: 102, head: verdictHead, note: verdictNote, at: NOW, id: '0000000000000012',
      })} -->`,
    },
  ];

  const responses = {
    [`api ${ROOT_PATH}`]: {
      title: '[总] 预检测试',
      state: rootState,
      body: ['## 整体验收', ...rootScLines, '## 子 issue', '- [x] PraiseZhu/ai-workspace#101', ''].join('\n'),
    },
    [`api ${ROOT_PATH}/sub_issues?per_page=100`]: [
      { number: 101, state: childState, body: '', repository_url: REPO_API_URL },
    ],
    [`api ${ROOT_PATH}/comments?per_page=100&page=1`]: rootComments,
    [`api ${CHILD_PATH}/comments?per_page=100&page=1`]: childComments,
    [`api ${CHILD_PATH}/timeline?per_page=100&page=1`]: [{
      event: 'cross-referenced',
      source: { issue: { body: '任务 issue：PraiseZhu/ai-workspace#101', pull_request: { url: `${REPO_API_URL}/pulls/102` } } },
    }],
    [`api ${PULL_PATH}`]: {
      state: prState,
      merged_at: prMergedAt,
      head: { sha: head },
      html_url: 'https://github.com/PraiseZhu/ai-workspace/pull/102',
    },
    [`api ${UNLINKED_SEARCH}`]: { items: unlinkedItems, total_count: unlinkedItems.length, incomplete_results: false },
  };

  const calls = [];
  const gh = (args) => {
    calls.push(args);
    const key = args.join(' ');
    assert.ok(Object.hasOwn(responses, key), `unexpected gh call: ${key}`);
    return structuredClone(responses[key]);
  };
  return { responses, gh, calls };
}

function writeSyncReport(dir, overrides = {}) {
  const reportPath = join(dir, 'last_sync_report.json');
  const base = {
    status: 'OK',
    timestamp: NOW,
    onlineDevices: ['m1-max', 'm2-air', 'm3max', 'm4-pro', 'praise-playstation'],
    offlineDevices: [],
    alerts: [],
    git: {
      m3max: { ffUpdated: ['Project ClaudeHome'], cleanUpToDate: 5, dirtySkipped: [], branchSkipped: [], errors: [] },
      'm4-pro': { ffUpdated: ['Project ClaudeHome'], cleanUpToDate: 5, dirtySkipped: [], branchSkipped: [], errors: [] },
      'praise-playstation': { 'ai-workspace': { action: 'bundle-synced', head: overrides.head ?? 'a'.repeat(40) } },
    },
    selfcheck: {
      'm1-max': { status: 'pass' },
      'm2-air': { status: 'pass' },
      m3max: { status: 'pass' },
      'm4-pro': { status: 'pass' },
      'praise-playstation': { status: 'pass' },
    },
    ...overrides,
  };
  delete base.head;
  writeFileSync(reportPath, `${JSON.stringify(base, null, 2)}\n`);
  return reportPath;
}

test('SC1 全绿就绪：子 PR 已合、五机同步提交号对齐、零残留 worktree/分支、accept 结构与 result.json 均通过（exit 0，严格只读）', (t) => {
  const { root, repoDir, head } = makeTempGitRepo(t);
  const { responses, gh, calls } = makeFixture({ head });
  const fixturePath = join(root, 'gh-fixture.json');
  writeFileSync(fixturePath, JSON.stringify(responses));
  const syncReportPath = writeSyncReport(root, { head });

  const insp = inspect(gh, ROOT);
  const resultPath = join(root, 'result.json');
  writeFileSync(resultPath, JSON.stringify({
    revision: insp.revision,
    closeout_schema: 1,
    closeout: makeCloseout(PR_REF, 'local:m3max@PraiseZhu/ai-workspace#100'),
    sc: [
      { id: 'SC1', result: '通过', evidence: 'node --test exit 0' },
      { id: 'SC2', result: '通过', evidence_kind: 'auto', evidence_source: 'CLI', evidence: 'exit 0' },
    ],
  }));

  const cli = spawnSync(process.execPath, [
    SCRIPT,
    '--issue', ROOT,
    '--gh-fixture', fixturePath,
    '--sync-report', syncReportPath,
    '--repo-dir', `PraiseZhu/ai-workspace=${repoDir}`,
    '--no-repo-discovery',
    '--result', resultPath,
    '--now', NOW,
  ], { encoding: 'utf8' });

  assert.equal(cli.status, 0, cli.stderr || cli.stdout);
  const out = JSON.parse(cli.stdout);
  assert.equal(out.schema, ACCEPT_PREFLIGHT_SCHEMA);
  assert.equal(out.ok, true);
  assert.equal(out.ready, true);
  assert.equal(out.read_only, true);
  assert.deepEqual(out.issues, []);
  assert.equal(out.fleet_sync.ok, true);
  assert.equal(out.fleet_sync.commit_alignment.aligned, true);
  assert.equal(out.local_git.ok, true);
  assert.equal(out.local_git.residual_worktree_count, 0);
  assert.equal(out.local_git.residual_branch_count, 0);
  assert.equal(out.accept_check.ok, true);
  assert.equal(out.accept_check.result_validation.ok, true);
  assert.equal(out.issue_status.revision, insp.revision);
  assert.match(out.issue_status.revision, /^[0-9a-f]{64}$/);
  assert.ok(out.summary_lines.length >= 4 && out.summary_lines.length <= 10);
  assert.equal(gitNoSign(repoDir, ['status', '--porcelain']), '');
  assert.ok(calls.every((args) => args[0] === 'api' && !args.includes('-X')));
});

test('SC1 缺同步提交号不对齐 + 有残留脏工作树与未清分支：全部显式告警、ready=false、严格不删任何文件', (t) => {
  const { root, repoDir, head } = makeTempGitRepo(t);
  const wtDir = join(root, 'wt-dirty');
  gitNoSign(repoDir, ['worktree', 'add', '-b', 'cindy/test-residual', wtDir, 'HEAD']);
  writeFileSync(join(wtDir, 'README.md'), '# modified\n');
  writeFileSync(join(wtDir, 'untracked.txt'), 'keep me\n');

  const { gh } = makeFixture({ head });
  const staleSha = '0'.repeat(40);
  const syncReportPath = writeSyncReport(root, {
    status: 'ATTENTION',
    offlineDevices: ['m2-air'],
    alerts: ['m2-air 离线'],
    head: staleSha,
  });

  const out = runAcceptPreflight({
    gh,
    issueRef: ROOT,
    now: NOW,
    syncReportPath,
    repoDirs: [`PraiseZhu/ai-workspace=${repoDir}`],
    discoverRepos: false,
    homeDir: root,
  });

  assert.equal(out.ok, true);
  assert.equal(out.ready, false);
  assert.equal(out.fleet_sync.ok, false);
  assert.equal(out.fleet_sync.commit_alignment.aligned, false);
  assert.equal(out.fleet_sync.commit_alignment.mismatched_devices.length, 1);
  assert.equal(out.local_git.ok, false);
  assert.equal(out.local_git.residual_worktree_count, 1);
  assert.equal(out.local_git.dirty_worktree_count, 1);
  assert.equal(out.local_git.residual_branch_count, 1);
  assert.ok(out.issues.some((m) => m.includes('提交号未对齐')));
  assert.ok(out.issues.some((m) => m.includes('残留 1 个工作树')));
  assert.ok(out.summary_lines.length <= 10);

  // Strictly read-only: dirty worktree and files must remain completely untouched
  assert.equal(existsSync(wtDir), true);
  assert.equal(existsSync(join(wtDir, 'untracked.txt')), true);
  assert.match(gitNoSign(wtDir, ['status', '--porcelain']), /untracked\.txt/);
});

test('SC1 缺失同步报告降级提示 & 目标仓路径不存在：绝不静默返回全部通过', (t) => {
  const { root, head } = makeTempGitRepo(t);
  const { gh } = makeFixture({ head });
  const missingReport = join(root, 'no-such-report.json');
  const missingRepo = join(root, 'no-such-repo');

  const out = runAcceptPreflight({
    gh,
    issueRef: ROOT,
    now: NOW,
    syncReportPath: missingReport,
    repoDirs: [`PraiseZhu/ai-workspace=${missingRepo}`],
    discoverRepos: false,
    homeDir: root,
  });

  assert.equal(out.ok, true);
  assert.equal(out.ready, false);
  assert.equal(out.fleet_sync.status, 'missing');
  assert.equal(out.fleet_sync.degraded, true);
  assert.equal(out.fleet_sync.ok, false);
  assert.ok(out.fleet_sync.error);
  assert.ok(out.warnings.some((w) => w.includes('同步报告降级提示')));
  assert.equal(out.local_git.ok, false);
  assert.deepEqual(out.local_git.missing_repos, ['PraiseZhu/ai-workspace']);
  assert.ok(out.issues.some((i) => i.includes('本地路径不存在')));
});

test('SC1 accept.mjs 结构前置校验：拦截缺失交接/旧格式 closeout/残留定时任务/PR 审测 head 失配与非法 result.json', (t) => {
  const { root, repoDir, head } = makeTempGitRepo(t);
  const syncReportPath = writeSyncReport(root, { head });
  const wrongHead = 'e'.repeat(40);
  const { gh } = makeFixture({
    head,
    verdictHead: wrongHead,
    residualSchedules: 2,
    rootScLines: [
      '- [ ] SC1 付费操作。验证：paid',
      '- [ ] SC2 真机自动检查。验证：cindy-mac，证据：自动（CLI）',
    ],
  });

  const out = runAcceptPreflight({
    gh,
    issueRef: ROOT,
    now: NOW,
    syncReportPath,
    repoDirs: [`PraiseZhu/ai-workspace=${repoDir}`],
    discoverRepos: false,
    resultData: {
      revision: 'wrong-revision',
      closeout_schema: 1,
      closeout: { residual_schedules: 1, prs: {} },
      sc: [
        { id: 'SC1', result: '通过', evidence: 'should reject paid' },
        { id: 'SC2', result: '通过', evidence: 'missing auto evidence_source' },
      ],
    },
    homeDir: root,
  });

  assert.equal(out.ready, false);
  assert.equal(out.accept_check.ok, false);
  assert.ok(out.accept_check.closeout_problems.some((m) => m.includes('residual_schedules > 0')));
  assert.equal(out.accept_check.merged_pr_audit.length, 1);
  assert.equal(out.accept_check.result_validation.ok, false);
  assert.ok(out.accept_check.result_validation.problems.some((m) => m.includes('revision 不匹配')));
  assert.ok(out.accept_check.result_validation.problems.some((m) => m.includes('paid')));
  assert.ok(out.accept_check.result_validation.problems.some((m) => m.includes('evidence_kind: "auto"')));
});

test('SC1 GitHub 接口报错 fail-closed：输出合法错误 JSON 且退出码 2', (t) => {
  const { root } = makeTempGitRepo(t);
  const badFixture = join(root, 'empty-fixture.json');
  writeFileSync(badFixture, '{}');

  const cli = spawnSync(process.execPath, [
    SCRIPT,
    '--issue', ROOT,
    '--gh-fixture', badFixture,
    '--no-repo-discovery',
  ], { encoding: 'utf8' });

  assert.equal(cli.status, 2);
  const out = JSON.parse(cli.stdout);
  assert.equal(out.ok, false);
  assert.equal(out.ready, false);
  assert.equal(out.read_only, true);
  assert.ok(typeof out.error === 'string' && out.error.length > 0);
});

test('SC1 脱敏输出校验：绝不泄露 64 位设备 ID、UUID 会话 ID、邮箱、私有主机名、IP、同事账号或本机绝对路径', (t) => {
  const { root, repoDir, head } = makeTempGitRepo(t);
  const fakeDevice = 'ab'.repeat(32);
  const fakeUuid = '12345678-aaaa-4bbb-8ccc-1234567890ef';
  const fakeEmail = 'person.secret@corp-private.example';
  const fakeHost = 'secret-box.tail999.ts.net';
  const fakeIp = '100.88.12.34';
  const fakeColleague = 'colleague_secret_handle';
  const fakeLvPath = join(root, 'local-values.json');
  writeFileSync(fakeLvPath, JSON.stringify({
    device_ids: { 'test-box': fakeDevice },
    people: { 'maintainer-c': fakeColleague },
  }));

  const prevLv = process.env.AI_WORKSPACE_LOCAL_VALUES;
  process.env.AI_WORKSPACE_LOCAL_VALUES = fakeLvPath;
  t.after(() => {
    if (prevLv === undefined) delete process.env.AI_WORKSPACE_LOCAL_VALUES;
    else process.env.AI_WORKSPACE_LOCAL_VALUES = prevLv;
  });

  const { gh } = makeFixture({
    head,
    leadSession: `${fakeDevice}::${fakeUuid}`,
  });
  const syncReportPath = writeSyncReport(root, {
    status: 'ATTENTION',
    alerts: [`主机 ${fakeHost} (${fakeIp}) 联系 ${fakeEmail} 由 ${fakeColleague} 排查 /Users/secretuser/private/key`],
    head,
  });

  const out = runAcceptPreflight({
    gh,
    issueRef: ROOT,
    now: NOW,
    syncReportPath,
    repoDirs: [`PraiseZhu/ai-workspace=${repoDir}`],
    discoverRepos: false,
    homeDir: root,
  });

  const serialized = JSON.stringify(out);
  assert.ok(!serialized.includes(fakeDevice), 'must not leak 64-hex device ID');
  assert.ok(!serialized.includes(fakeUuid), 'must not leak UUID session ID');
  assert.ok(!serialized.includes(fakeEmail), 'must not leak email');
  assert.ok(!serialized.includes(fakeHost), 'must not leak private ts.net hostname');
  assert.ok(!serialized.includes(fakeIp), 'must not leak private IP');
  assert.ok(!serialized.includes(fakeColleague), 'must not leak colleague account from local-values');
  assert.ok(!serialized.includes('/Users/secretuser'), 'must not leak raw /Users/<name> path');
  assert.doesNotMatch(out.summary, LOCAL_PATH_RE);
});
