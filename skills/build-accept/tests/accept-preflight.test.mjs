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

  // Directly exercise runAcceptPreflight with an in-memory spy gh to verify zero write calls
  calls.length = 0;
  const directOut = runAcceptPreflight({
    gh,
    issueRef: ROOT,
    now: NOW,
    syncReportPath,
    repoDirs: [`PraiseZhu/ai-workspace=${repoDir}`],
    discoverRepos: false,
    resultPath,
    homeDir: root,
  });
  assert.equal(directOut.ready, true);
  assert.ok(calls.length > 0, 'spy gh must record real runAcceptPreflight calls');
  assert.ok(calls.every((args) => args[0] === 'api' && !args.includes('-X') && !args.includes('-f') && !args.includes('--input')));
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

test('回归 P1-1/P1-3：过期同步报告（含本机 main 落后）、缺失 timestamp、dryRun、Windows dirty-skipped 与残缺报告均 fail-closed', (t) => {
  const { root, repoDir, head: oldMainHead } = makeTempGitRepo(t);
  const mergedPrHead = 'f'.repeat(40);
  const { gh } = makeFixture({
    head: mergedPrHead,
    prMergedAt: '2026-12-18T09:00:00Z',
  });

  // 1) Stale sync report (timestamp earlier than PR merged_at) + local main still at oldMainHead
  const staleReport = writeSyncReport(root, {
    timestamp: '2026-12-18T07:00:00Z',
    head: oldMainHead,
  });
  const staleOut = runAcceptPreflight({
    gh,
    issueRef: ROOT,
    now: '2026-12-18T09:10:00Z',
    syncReportPath: staleReport,
    repoDirs: [`PraiseZhu/ai-workspace=${repoDir}`],
    discoverRepos: false,
    homeDir: root,
  });
  assert.equal(staleOut.ready, false);
  assert.equal(staleOut.fleet_sync.ok, false);
  assert.equal(staleOut.fleet_sync.stale, true);
  assert.equal(staleOut.fleet_sync.commit_alignment.aligned, false);

  // 2) dryRun=true + Windows dirty-skipped
  const dryReport = writeSyncReport(root, {
    timestamp: '2026-12-18T09:05:00Z',
    dryRun: true,
    git: {
      m3max: { ffUpdated: ['Project ClaudeHome'], cleanUpToDate: 5, dirtySkipped: [], branchSkipped: [], errors: [] },
      'praise-playstation': { 'ai-workspace': { action: 'dirty-skipped', head: mergedPrHead } },
    },
  });
  const dryOut = runAcceptPreflight({
    gh,
    issueRef: ROOT,
    now: '2026-12-18T09:10:00Z',
    syncReportPath: dryReport,
    repoDirs: [`PraiseZhu/ai-workspace=${repoDir}`],
    discoverRepos: false,
    homeDir: root,
  });
  assert.equal(dryOut.ready, false);
  assert.equal(dryOut.fleet_sync.ok, false);
  assert.ok(dryOut.fleet_sync.issues.some((m) => m.includes('dryRun')));
  assert.ok(dryOut.fleet_sync.issues.some((m) => m.includes('dirty-skipped')));

  // 3) Bare incomplete {"status":"OK"} report (missing timestamp/onlineDevices/selfcheck/git)
  const bareReport = join(root, 'bare-sync.json');
  writeFileSync(bareReport, JSON.stringify({ status: 'OK' }));
  const bareOut = runAcceptPreflight({
    gh,
    issueRef: ROOT,
    now: '2026-12-18T09:10:00Z',
    syncReportPath: bareReport,
    repoDirs: [`PraiseZhu/ai-workspace=${repoDir}`],
    discoverRepos: false,
    homeDir: root,
  });
  assert.equal(bareOut.ready, false);
  assert.equal(bareOut.fleet_sync.ok, false);
  assert.equal(bareOut.fleet_sync.commit_alignment.aligned, false);
  assert.ok(bareOut.fleet_sync.issues.some((m) => m.includes('timestamp')));

  // 4) Corrupt JSON sync report -> invalid / degraded / fail-closed
  const corruptReport = join(root, 'corrupt-sync.json');
  writeFileSync(corruptReport, '{not-json');
  const corruptOut = runAcceptPreflight({
    gh,
    issueRef: ROOT,
    now: '2026-12-18T09:10:00Z',
    syncReportPath: corruptReport,
    repoDirs: [`PraiseZhu/ai-workspace=${repoDir}`],
    discoverRepos: false,
    homeDir: root,
  });
  assert.equal(corruptOut.ready, false);
  assert.equal(corruptOut.fleet_sync.status, 'invalid');
  assert.equal(corruptOut.fleet_sync.degraded, true);
});

test('回归 P1-4：与 accept.mjs 口径一致（看画面无前缀必拦、普通 SC 文本含 paid 不误拦、已关未验收 standalone 独立 issue 判就绪）', (t) => {
  const { root, repoDir, head } = makeTempGitRepo(t);
  const syncReportPath = writeSyncReport(root, { head, timestamp: '2026-12-18T08:05:00Z' });
  const { gh } = makeFixture({
    head,
    rootScLines: [
      '- [ ] SC1 弹窗对齐（看画面）。验证：cindy-mac',
      '- [ ] SC2 普通单测。验证：unit（mock paid 回调）',
    ],
  });
  const insp = inspect(gh, ROOT);

  // SC1 has 看画面 (without 证据： prefix) -> must reject 通过; SC2 mentions paid in parens -> must allow 通过
  const checkOut = runAcceptPreflight({
    gh,
    issueRef: ROOT,
    now: '2026-12-18T08:10:00Z',
    syncReportPath,
    repoDirs: [`PraiseZhu/ai-workspace=${repoDir}`],
    discoverRepos: false,
    resultData: {
      revision: insp.revision,
      closeout_schema: 1,
      closeout: makeCloseout(PR_REF, 'local:m3max@PraiseZhu/ai-workspace#100'),
      sc: [
        { id: 'SC1', result: '通过', evidence_kind: 'auto', evidence_source: 'cli', evidence: 'ok' },
        { id: 'SC2', result: '通过', evidence: 'node --test exit 0' },
      ],
    },
    homeDir: root,
  });
  assert.equal(checkOut.accept_check.result_validation.ok, false);
  assert.ok(checkOut.accept_check.result_validation.problems.some((m) => m.includes('SC1') && m.includes('看画面')));
  assert.ok(!checkOut.accept_check.result_validation.problems.some((m) => m.includes('SC2')), 'must not falsely reject SC2');

  // Closed unaccepted standalone (direct) issue -> accept.mjs inspect.ready === true, so accept-preflight must also return ready === true
  const standaloneRef = 'PraiseZhu/ai-workspace#300';
  const standalonePath = 'repos/PraiseZhu/ai-workspace/issues/300';
  const standalonePrRef = 'PraiseZhu/ai-workspace#301';
  const standaloneUnlinked = `search/issues?q=${encodeURIComponent('is:issue is:open user:PraiseZhu in:body "总 issue" 300')}&per_page=100&page=1`;
  const standaloneCloseout = makeCloseout(standalonePrRef, 'local:m3max@PraiseZhu/ai-workspace#300');
  const standaloneResponses = {
    [`api ${standalonePath}`]: {
      title: '独立任务自动关闭',
      state: 'closed',
      state_reason: 'completed',
      body: ['## 验收标准', '- [ ] SC1 单测通过。验证：unit', ''].join('\n'),
    },
    [`api ${standalonePath}/sub_issues?per_page=100`]: [],
    [`api ${standalonePath}/comments?per_page=100&page=1`]: [
      {
        id: 1,
        created_at: NOW,
        user: USER,
        html_url: 'https://github.com/PraiseZhu/ai-workspace/issues/300#issuecomment-1',
        body: `批准执行章程：2026-12-18\n\n<!-- approve-exec:charter v1 ${JSON.stringify({
          mode: 'direct',
          merge: { auto_request: true, bases: ['main'] },
          conflict: { same_file: 'serial' },
          prereview: 'feature',
          early_start: false,
          max_parallel: 1,
          manual_test: '用户',
          user_words: '批准执行 300',
          lead_session: 'local:m3max@PraiseZhu/ai-workspace#300',
          acceptor_session: 'local:build',
        })} -->`,
      },
      {
        id: 2,
        created_at: NOW,
        user: USER,
        html_url: 'https://github.com/PraiseZhu/ai-workspace/issues/300#issuecomment-2',
        body: `批准执行 prereview\n\n<!-- approve-exec:event v1 ${JSON.stringify({
          type: 'prereview', ref: standaloneRef, pr: 301, head, note: OK_NOTE, at: NOW, id: '0000000000000002',
        })} -->`,
      },
      makeHandoffComment(3, standaloneCloseout),
    ],
    [`api ${standalonePath}/timeline?per_page=100&page=1`]: [{
      event: 'cross-referenced',
      source: { issue: { body: `任务 issue：${standaloneRef}`, pull_request: { url: `${REPO_API_URL}/pulls/301` } } },
    }],
    'api repos/PraiseZhu/ai-workspace/pulls/301': {
      state: 'closed',
      merged_at: NOW,
      head: { sha: head },
      html_url: 'https://github.com/PraiseZhu/ai-workspace/pull/301',
    },
    [`api ${standaloneUnlinked}`]: { items: [], total_count: 0, incomplete_results: false },
  };
  const standaloneGh = (args) => {
    const key = args.join(' ');
    assert.ok(Object.hasOwn(standaloneResponses, key), `unexpected gh call: ${key}`);
    return structuredClone(standaloneResponses[key]);
  };

  const previous = process.env.AI_WORKSPACE_LOCAL_VALUES;
  const config = join(root, 'build-values.json');
  writeFileSync(config, JSON.stringify({
    device_ids: { 'm4-pro': 'b'.repeat(64) },
    session_ids: { build: 'build-session' },
  }));
  process.env.AI_WORKSPACE_LOCAL_VALUES = config;
  t.after(()=>{
    if (previous === undefined) delete process.env.AI_WORKSPACE_LOCAL_VALUES;
    else process.env.AI_WORKSPACE_LOCAL_VALUES=previous;
  });
  const standaloneOut = runAcceptPreflight({
    gh: standaloneGh,
    issueRef: standaloneRef,
    now: '2026-12-18T08:10:00Z',
    syncReportPath,
    repoDirs: [`PraiseZhu/ai-workspace=${repoDir}`],
    discoverRepos: false,
    homeDir: root,
  });
  assert.equal(standaloneOut.issue_status.standalone, true);
  assert.equal(standaloneOut.accept_check.inspect_ready, true);
  assert.equal(standaloneOut.ready, true, standaloneOut.issues.join('\n'));
});

test('回归 P1-5：CLI stderr 经 local-values 脱敏、拦截 owner_ids/大小写变体/file:/// 路径，且保留 https URL', (t) => {
  const { root, repoDir, head } = makeTempGitRepo(t);
  const fakeOwnerId = 'owner_secret_98765';
  const fakeColleague = 'MixedCaseColleague';
  const lvPath = join(root, 'local-values.json');
  writeFileSync(lvPath, JSON.stringify({
    owner_ids: { primary: fakeOwnerId },
    people: { 'maintainer-c': fakeColleague },
  }));

  // Trigger CLI error containing local-values secrets -> BOTH stdout and stderr must redact
  const cli = spawnSync(process.execPath, [
    SCRIPT,
    '--issue', `invalid/${fakeColleague}/${fakeOwnerId}`,
  ], {
    encoding: 'utf8',
    env: { ...process.env, AI_WORKSPACE_LOCAL_VALUES: lvPath },
  });
  assert.equal(cli.status, 2);
  assert.ok(!cli.stdout.includes(fakeOwnerId), 'stdout must redact owner_ids');
  assert.ok(!cli.stderr.includes(fakeOwnerId), 'stderr must redact owner_ids');
  assert.ok(!cli.stderr.includes(fakeColleague), 'stderr must redact people handle');

  // Verify case-insensitive redaction, file:/// path redaction, and https URL preservation
  const prevLv = process.env.AI_WORKSPACE_LOCAL_VALUES;
  process.env.AI_WORKSPACE_LOCAL_VALUES = lvPath;
  t.after(() => {
    if (prevLv === undefined) delete process.env.AI_WORKSPACE_LOCAL_VALUES;
    else process.env.AI_WORKSPACE_LOCAL_VALUES = prevLv;
  });

  const { gh } = makeFixture({ head });
  const syncReportPath = writeSyncReport(root, {
    status: 'ATTENTION',
    alerts: [
      `owner=${fakeOwnerId.toUpperCase()} who=${fakeColleague.toLowerCase()} uri=file:///Users/alice/secret.txt loc=path:/Users/bob/key.pem url=https://example.com/tmp/public-doc`,
    ],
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
  assert.ok(!serialized.toLowerCase().includes(fakeOwnerId.toLowerCase()));
  assert.ok(!serialized.toLowerCase().includes(fakeColleague.toLowerCase()));
  assert.ok(!serialized.includes('/Users/alice'));
  assert.ok(!serialized.includes('/Users/bob'));
  assert.ok(serialized.includes('https://example.com/tmp/public-doc'), 'must preserve public https URLs');
});

test('回归正式档 P2：validateResultPrecheck 校验 audit_overrides（非法类型/缺字段/无对应不通过项/重复均拦下，合法放行）', (t) => {
  const { root, repoDir, head } = makeTempGitRepo(t);
  const syncReportPath = writeSyncReport(root, { head, timestamp: '2026-12-18T08:05:00Z' });
  const wrongHead = 'e'.repeat(40);
  const { gh } = makeFixture({ head, verdictHead: wrongHead });
  const insp = inspect(gh, ROOT);

  const baseResult = {
    revision: insp.revision,
    closeout_schema: 1,
    closeout: makeCloseout(PR_REF, 'local:m3max@PraiseZhu/ai-workspace#100'),
    sc: [
      { id: 'SC1', result: '通过', evidence: 'node --test exit 0' },
      { id: 'SC2', result: '通过', evidence_kind: 'auto', evidence_source: 'CLI', evidence: 'exit 0' },
    ],
  };

  // Invalid audit_overrides: missing reason/evidence, orphan PR, duplicate PR
  const badOut = runAcceptPreflight({
    gh,
    issueRef: ROOT,
    now: '2026-12-18T08:10:00Z',
    syncReportPath,
    repoDirs: [`PraiseZhu/ai-workspace=${repoDir}`],
    discoverRepos: false,
    resultData: {
      ...baseResult,
      audit_overrides: [
        { pr: PR_REF, reason: '', evidence: 'ok' },
        { pr: PR_REF, reason: 'dup', evidence: 'dup-ev' },
        { pr: 'PraiseZhu/ai-workspace#999', reason: 'orphan', evidence: 'none' },
      ],
    },
    homeDir: root,
  });
  assert.equal(badOut.accept_check.result_validation.ok, false);
  assert.ok(badOut.accept_check.result_validation.problems.some((m) => m.includes('缺非空 reason')));
  assert.ok(badOut.accept_check.result_validation.problems.some((m) => m.includes('重复')));
  assert.ok(badOut.accept_check.result_validation.problems.some((m) => m.includes('没有对应的子 PR 核查不通过项')));

  // Valid audit_overrides matching PR_REF -> result_validation passes
  const okOut = runAcceptPreflight({
    gh,
    issueRef: ROOT,
    now: '2026-12-18T08:10:00Z',
    syncReportPath,
    repoDirs: [`PraiseZhu/ai-workspace=${repoDir}`],
    discoverRepos: false,
    resultData: {
      ...baseResult,
      audit_overrides: [
        { pr: PR_REF, reason: '合并后重跑核实', evidence: 'CI green' },
      ],
    },
    homeDir: root,
  });
  assert.equal(okOut.accept_check.result_validation.ok, true, okOut.accept_check.result_validation.problems.join('\n'));
});

test('#724 SC4：accept-preflight 只读核验原件（--originals），拒绝虚假亲测、允许合法引用且零写操作与全脱敏', (t) => {
  const { root, repoDir, head } = makeTempGitRepo(t);
  const { responses, gh } = makeFixture({ head });
  const syncReportPath = writeSyncReport(root, { head, timestamp: '2026-12-18T08:05:00Z' });
  const inspected = inspect(gh, ROOT);
  const execRec = {
    id: 'orig-exec-42',
    task: 'PraiseZhu/ai-workspace#101',
    sc_id: 'SC1',
    version: head,
    actor: 'executor',
    method: 'unit',
    at: NOW,
    scope: { total: 42, executed: 42, passed: 42, failed: 0, timed_out: 0, cancelled: 0, skipped: 0, unverified: 0 },
    record_ref: 'https://github.com/PraiseZhu/ai-workspace/runs/9001',
    outcome: 'passed',
  };
  const buildPartialRec = {
    id: 'orig-build-4',
    task: ROOT,
    sc_id: 'SC1',
    version: head,
    actor: 'build',
    method: 'unit',
    at: NOW,
    scope: { total: 42, executed: 4, passed: 4, failed: 0, timed_out: 38, cancelled: 0, skipped: 0, unverified: 38 },
    record_ref: 'https://github.com/PraiseZhu/ai-workspace/runs/9002',
    outcome: 'timed_out',
  };
  const sc2AutoRec = {
    id: 'orig-sc2-auto',
    task: ROOT,
    sc_id: 'SC2',
    version: head,
    actor: 'executor',
    method: 'real-device-auto',
    at: NOW,
    scope: { total: 1, executed: 1, passed: 1, failed: 0, timed_out: 0, cancelled: 0, skipped: 0, unverified: 0 },
    record_ref: 'https://github.com/PraiseZhu/ai-workspace/runs/9003',
    outcome: 'passed',
  };

  const originalsPath = join(root, 'originals.json');
  writeFileSync(originalsPath, JSON.stringify({
    [execRec.record_ref]: execRec,
    [buildPartialRec.record_ref]: buildPartialRec,
    [sc2AutoRec.record_ref]: sc2AutoRec,
  }));

  const fixturePath = join(root, 'gh-fixture.json');
  writeFileSync(fixturePath, JSON.stringify(responses));

  const fakeResultPath = join(root, 'result-fake.json');
  writeFileSync(fakeResultPath, JSON.stringify({
    revision: inspected.revision,
    closeout_schema: 1,
    verification_schema: 1,
    closeout: makeCloseout(PR_REF, 'local:m3max@PraiseZhu/ai-workspace#100'),
    sc: [
      {
        id: 'SC1',
        result: '通过',
        evidence: 'BUILD 完整独立复验全部 42 项通过',
        claim_mode: 'direct_run',
        independent_complete: true,
        evidence_records: [execRec, buildPartialRec],
      },
      {
        id: 'SC2',
        result: '通过',
        evidence: 'CLI exit 0',
        evidence_kind: 'auto',
        evidence_source: 'preflight-cli',
        claim_mode: 'cited',
        source_actor: 'executor',
        evidence_records: [sc2AutoRec],
      },
    ],
  }));

  const fakeRun = spawnSync(process.execPath, [
    SCRIPT,
    '--issue', ROOT,
    '--gh-fixture', fixturePath,
    '--sync-report', syncReportPath,
    '--repo-dir', `PraiseZhu/ai-workspace=${repoDir}`,
    '--no-repo-discovery',
    '--result', fakeResultPath,
    '--originals', originalsPath,
    '--now', '2026-12-18T08:10:00Z',
  ], { encoding: 'utf8', env: { ...process.env, HOME: root } });
  assert.equal(fakeRun.status, 1, fakeRun.stderr);
  const fakePayload = JSON.parse(fakeRun.stdout);
  assert.equal(fakePayload.read_only, true);
  assert.equal(fakePayload.ready, false);
  assert.equal(fakePayload.accept_check.result_validation.ok, false);
  assert.ok(fakePayload.accept_check.result_validation.problems.some((m) => m.includes('BUILD 完整独立复验')));
  assert.doesNotMatch(fakeRun.stdout, LOCAL_PATH_RE);

  const citedResultPath = join(root, 'result-cited.json');
  writeFileSync(citedResultPath, JSON.stringify({
    revision: inspected.revision,
    closeout_schema: 1,
    verification_schema: 1,
    closeout: makeCloseout(PR_REF, 'local:m3max@PraiseZhu/ai-workspace#100'),
    sc: [
      {
        id: 'SC1',
        result: '通过',
        evidence: '核对执行者 42/42 原件，BUILD 抽跑 4/42 后超时未核 38',
        claim_mode: 'cited',
        source_actor: 'executor',
        evidence_records: [execRec, buildPartialRec],
      },
      {
        id: 'SC2',
        result: '通过',
        evidence: '引用执行者自动实测原件',
        evidence_kind: 'auto',
        evidence_source: 'preflight-cli',
        claim_mode: 'cited',
        source_actor: 'executor',
        evidence_records: [sc2AutoRec],
      },
    ],
  }));

  const citedRun = spawnSync(process.execPath, [
    SCRIPT,
    '--issue', ROOT,
    '--gh-fixture', fixturePath,
    '--sync-report', syncReportPath,
    '--repo-dir', `PraiseZhu/ai-workspace=${repoDir}`,
    '--no-repo-discovery',
    '--result', citedResultPath,
    '--originals', originalsPath,
    '--now', '2026-12-18T08:10:00Z',
  ], { encoding: 'utf8', env: { ...process.env, HOME: root } });
  assert.equal(citedRun.status, 0, `${citedRun.stdout}\n${citedRun.stderr}`);
  const citedPayload = JSON.parse(citedRun.stdout);
  assert.equal(citedPayload.read_only, true);
  assert.equal(citedPayload.ready, true);
  assert.equal(citedPayload.accept_check.result_validation.ok, true);
  const byActor = citedPayload.accept_check.result_validation.verification.by_actor;
  assert.equal(byActor.executor.direct_executed, 43);
  assert.equal(byActor.build.direct_executed, 4);
  assert.equal(byActor.build.unverified, 38);
  assert.equal(byActor.build.complete, false);
  assert.doesNotMatch(citedRun.stdout, LOCAL_PATH_RE);
});
