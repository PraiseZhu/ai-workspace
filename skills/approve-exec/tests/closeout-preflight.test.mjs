import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CLOSEOUT_PREFLIGHT_SCHEMA,
  createReadOnlyGh,
  inspectFleetSync,
  runCloseoutPreflight,
} from '../scripts/closeout-preflight.mjs';
import { closeoutProblems } from '../scripts/lib/closeout.mjs';
import { LOCAL_PATH_RE, renderAcceptanceHandoff, rootScs, validateResult } from '../scripts/render-acceptance-handoff.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/closeout-preflight.mjs', import.meta.url));
const NOW = '2026-12-18T08:30:00Z';
const MERGED_AT = '2026-12-18T08:00:00Z';
const USER = { login: 'PraiseZhu' };
const OK_NOTE = '审查：通过；e2e：通过';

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

function makeTempGitRepo(t, name = 'repo') {
  const root = mkdtempSync(join(tmpdir(), `closeout-preflight-${name}-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repoDir = join(root, name);
  mkdirSync(repoDir, { recursive: true });
  gitNoSign(repoDir, ['init', '-b', 'main']);
  writeFileSync(join(repoDir, 'README.md'), `# ${name}\n`);
  gitNoSign(repoDir, ['add', 'README.md']);
  gitNoSign(repoDir, ['commit', '-m', 'init']);
  const head = gitNoSign(repoDir, ['rev-parse', 'HEAD']);
  return { root, repoDir, head };
}

function makeEventComment(id, payload, repo) {
  const num = payload.ref.split('#')[1];
  return {
    id,
    created_at: payload.at ?? MERGED_AT,
    user: USER,
    html_url: `https://github.com/${repo}/issues/${num}#issuecomment-${id}`,
    body: `批准执行 ${payload.type}\n\n<!-- approve-exec:event v1 ${JSON.stringify({
      at: MERGED_AT,
      id: String(id).padStart(16, '0'),
      ...payload,
    })} -->`,
  };
}

function buildRunFixture({
  rootRepo = 'PraiseZhu/ai-workspace',
  rootNum = 200,
  leadSession = 'local:m3max@PraiseZhu/ai-workspace#200',
  children = [],
  rootBody = [
    '## 整体验收',
    '- [ ] SC1 全部子 PR 合入且单测全绿。验证：unit',
    '- [ ] SC2 真机只读干跑通过。验证：cindy-mac，证据：自动（CLI）',
  ].join('\n'),
} = {}) {
  const rootRef = `${rootRepo}#${rootNum}`;
  const rootPath = `repos/${rootRepo}/issues/${rootNum}`;
  const charterComment = {
    id: 1,
    created_at: '2026-12-18T07:00:00Z',
    user: USER,
    html_url: `https://github.com/${rootRepo}/issues/${rootNum}#issuecomment-1`,
    body: `批准执行章程：2026-12-18\n\n<!-- approve-exec:charter v1 ${JSON.stringify({
      merge: { auto_request: true, bases: ['main'] },
      conflict: { same_file: 'serial' },
      prereview: 'feature',
      early_start: false,
      max_parallel: 4,
      manual_test: '用户',
      user_words: `批准执行 ${rootNum}`,
      lead_session: leadSession,
      acceptor_session: 'local:build',
    })} -->`,
  };

  const responses = {
    [`api ${rootPath}`]: {
      number: rootNum,
      title: '[总] 收工预检夹具',
      state: 'open',
      user: USER,
      created_at: '2026-12-18T07:00:00Z',
      closed_at: null,
      body: rootBody,
    },
    [`api ${rootPath}/comments?per_page=100&page=1`]: [charterComment],
    [`api ${rootPath}/sub_issues?per_page=100`]: children.map((c) => ({
      number: c.number,
      title: c.title ?? `子项 ${c.number}`,
      state: c.closed === false ? 'open' : 'closed',
      state_reason: c.stateReason ?? (c.closed === false ? null : 'completed'),
      user: USER,
      created_at: '2026-12-18T07:05:00Z',
      closed_at: c.closed === false ? null : MERGED_AT,
      body: c.body ?? '## 依赖\n无',
      repository_url: `https://api.github.com/repos/${c.repo}`,
    })),
  };

  let cid = 100;
  for (const c of children) {
    const childRef = `${c.repo}#${c.number}`;
    const childPath = `repos/${c.repo}/issues/${c.number}`;
    const cComments = [];
    if (c.session !== null) {
      cComments.push(makeEventComment(++cid, {
        type: 'dispatch', ref: childRef, session: c.session ?? `local:${c.number}`, at: '2026-12-18T07:10:00Z',
      }, c.repo));
    }
    if (c.prNumber) {
      if (c.verdictPass !== false) {
        cComments.push(makeEventComment(++cid, {
          type: 'verdict_pass',
          ref: childRef,
          pr: c.prNumber,
          head: c.verdictHead ?? c.head,
          note: c.verdictNote ?? OK_NOTE,
          at: '2026-12-18T07:50:00Z',
        }, c.repo));
      }
      if (c.archived !== false) {
        cComments.push(makeEventComment(++cid, {
          type: 'archived', ref: childRef, session: c.session ?? `local:${c.number}`, at: '2026-12-18T08:10:00Z',
        }, c.repo));
      }
    }
    responses[`api ${childPath}/comments?per_page=100&page=1`] = cComments;
    responses[`api ${childPath}/timeline?per_page=100&page=1`] = c.prNumber
      ? [{
          event: 'cross-referenced',
          source: {
            issue: {
              number: c.prNumber,
              state: c.merged === false ? 'open' : 'closed',
              repository_url: `https://api.github.com/repos/${c.repo}`,
              body: `任务 issue：${childRef}`,
              pull_request: { merged_at: c.merged === false ? null : MERGED_AT },
            },
          },
        }]
      : [];

    if (c.prNumber) {
      const prPath = `repos/${c.repo}/pulls/${c.prNumber}`;
      const branchRef = c.branch ?? `feat/child-${c.number}`;
      responses[`api ${prPath}`] = {
        number: c.prNumber,
        title: `PR #${c.prNumber}`,
        state: c.merged === false ? 'open' : 'closed',
        draft: c.draft === true,
        base: { ref: 'main', repo: { full_name: c.repo, default_branch: 'main' } },
        head: { ref: branchRef, sha: c.head, repo: { full_name: c.repo } },
        user: USER,
        body: `任务 issue：${childRef}`,
        created_at: '2026-12-18T07:20:00Z',
        closed_at: c.merged === false ? null : MERGED_AT,
        merged_at: c.merged === false ? null : MERGED_AT,
        merged_by: c.merged === false ? null : USER,
      };
      responses[`api repos/${c.repo}/branches/${encodeURIComponent(branchRef)}`] = null;
      responses[`api repos/${c.repo}/issues/${c.prNumber}/timeline?per_page=100&page=1`] = [
        { event: 'ready_for_review', created_at: '2026-12-18T07:40:00Z', actor: USER },
        ...(c.merged === false ? [] : [{ event: 'merged', created_at: MERGED_AT, actor: USER }]),
      ];
      responses[`api ${prPath}/commits?per_page=100&page=1`] = [
        { sha: c.head, parents: [{ sha: '0'.repeat(40) }], commit: { committer: { date: '2026-12-18T07:30:00Z' }, message: 'feat' } },
      ];
      responses[`api ${prPath}/reviews?per_page=100&page=1`] = [];
    }
  }

  const gh = Object.assign((args) => {
    const key = args.join(' ');
    assert.ok(Object.hasOwn(responses, key), `unexpected gh call: ${key}`);
    return structuredClone(responses[key]);
  }, { owner: 'PraiseZhu', __login: 'PraiseZhu' });

  return { rootRef, rootBody, responses, gh };
}

function writeSyncReport(dir, head, overrides = {}) {
  const reportPath = join(dir, 'last_sync_report.json');
  writeFileSync(reportPath, `${JSON.stringify({
    status: 'OK',
    timestamp: NOW,
    onlineDevices: ['m1-max', 'm2-air', 'm3max', 'm4-pro', 'praise-playstation'],
    offlineDevices: [],
    alerts: [],
    git: {
      m3max: { ffUpdated: ['Project ClaudeHome'], cleanUpToDate: 4, dirtySkipped: [], branchSkipped: [], errors: [] },
      'praise-playstation': { 'ai-workspace': { action: 'bundle-synced', head } },
    },
    selfcheck: {
      'm1-max': { status: 'pass' },
      'm2-air': { status: 'pass' },
      m3max: { status: 'pass' },
      'm4-pro': { status: 'pass' },
      'praise-playstation': { status: 'pass' },
    },
    ...overrides,
  }, null, 2)}\n`);
  return reportPath;
}

test('SC2 零残留通过路径（单仓）：汇总会话/PR、零残留 worktree/分支、同步 OK、产出可渲染交接骨架 JSON（exit 0）', (t) => {
  const { root, repoDir, head } = makeTempGitRepo(t, 'ai-workspace');
  const { rootRef, rootBody, responses, gh } = buildRunFixture({
    children: [{ repo: 'PraiseZhu/ai-workspace', number: 201, prNumber: 211, head }],
  });
  const fixturePath = join(root, 'gh-fixture.json');
  writeFileSync(fixturePath, JSON.stringify(responses));
  const syncReportPath = writeSyncReport(root, head);

  const cli = spawnSync(process.execPath, [
    SCRIPT,
    '--root', rootRef,
    '--gh-fixture', fixturePath,
    '--sync-report', syncReportPath,
    '--repo-dir', `PraiseZhu/ai-workspace=${repoDir}`,
    '--no-repo-discovery',
    '--now', NOW,
  ], { encoding: 'utf8' });

  assert.equal(cli.status, 0, cli.stderr || cli.stdout);
  const out = JSON.parse(cli.stdout);
  assert.equal(out.schema, CLOSEOUT_PREFLIGHT_SCHEMA);
  assert.equal(out.ok, true);
  assert.equal(out.ready_for_closeout, true);
  assert.equal(out.read_only, true);
  assert.deepEqual(out.blockers, []);
  assert.equal(out.run_summary.all_done, true);
  assert.equal(out.run_summary.cross_repo, false);
  assert.equal(out.run_summary.merged_prs, 1);
  assert.equal(out.local_git.ok, true);
  assert.equal(out.local_git.residual_worktree_count, 0);
  assert.equal(out.local_git.residual_branch_count, 0);
  assert.equal(out.fleet_sync.ok, true);
  assert.ok(out.summary_lines.length >= 4 && out.summary_lines.length <= 10);

  // Verify handoff_skeleton is structurally valid for render-acceptance-handoff.mjs
  const scs = rootScs(rootBody);
  assert.deepEqual(validateResult({ result: out.handoff_skeleton.result, scs }), []);
  const rendered = renderAcceptanceHandoff({
    ledger: out.handoff_skeleton.ledger,
    check: out.handoff_skeleton.check,
    result: out.handoff_skeleton.result,
    scs,
    n: out.handoff_skeleton.round,
    now: NOW,
  });
  assert.doesNotMatch(rendered, LOCAL_PATH_RE);
  assert.equal(gitNoSign(repoDir, ['status', '--porcelain']), '');
});

test('SC2 跨仓子 issue 汇总：同时汇总两仓子 PR、会话与两仓本地 git 检测及交接骨架', (t) => {
  const repoA = makeTempGitRepo(t, 'ai-workspace');
  const repoB = makeTempGitRepo(t, 'vigil');
  const { rootRef, gh } = buildRunFixture({
    children: [
      { repo: 'PraiseZhu/ai-workspace', number: 201, prNumber: 211, head: repoA.head, session: 'local:1' },
      { repo: 'PraiseZhu/vigil', number: 538, prNumber: 540, head: repoB.head, session: 'local:2' },
    ],
  });
  const syncReportPath = writeSyncReport(repoA.root, repoA.head);

  const out = runCloseoutPreflight({
    gh,
    rootRef,
    now: NOW,
    syncReportPath,
    repoDirs: [
      `PraiseZhu/ai-workspace=${repoA.repoDir}`,
      `PraiseZhu/vigil=${repoB.repoDir}`,
    ],
    discoverRepos: false,
    homeDir: repoA.root,
  });

  assert.equal(out.ready_for_closeout, true);
  assert.equal(out.run_summary.cross_repo, true);
  assert.deepEqual(out.run_summary.repos, ['PraiseZhu/ai-workspace', 'PraiseZhu/vigil']);
  assert.equal(out.run_summary.prs.length, 2);
  assert.equal(out.local_git.repos.length, 2);
  assert.equal(out.local_git.ok, true);
  assert.ok(out.handoff_skeleton.result.closeout.prs['PraiseZhu/ai-workspace#211']);
  assert.ok(out.handoff_skeleton.result.closeout.prs['PraiseZhu/vigil#540']);
});

test('SC2 脏工作树与干净工作树识别：准确区分 dirty/clean、不执行任何删除写操作', (t) => {
  const { root, repoDir, head } = makeTempGitRepo(t, 'ai-workspace');
  const cleanWt = join(root, 'wt-clean');
  const dirtyWt = join(root, 'wt-dirty');
  gitNoSign(repoDir, ['worktree', 'add', '-b', 'cindy/clean-branch', cleanWt, 'HEAD']);
  gitNoSign(repoDir, ['worktree', 'add', '-b', 'cindy/dirty-branch', dirtyWt, 'HEAD']);
  writeFileSync(join(dirtyWt, 'README.md'), '# dirty edit\n');
  writeFileSync(join(dirtyWt, 'new-file.txt'), 'untracked\n');

  const { rootRef, gh } = buildRunFixture({
    children: [{ repo: 'PraiseZhu/ai-workspace', number: 201, prNumber: 211, head }],
  });
  const syncReportPath = writeSyncReport(root, head);

  const out = runCloseoutPreflight({
    gh,
    rootRef,
    now: NOW,
    syncReportPath,
    repoDirs: [`PraiseZhu/ai-workspace=${repoDir}`],
    discoverRepos: false,
    homeDir: root,
  });

  assert.equal(out.ready_for_closeout, false);
  assert.equal(out.local_git.ok, false);
  assert.equal(out.local_git.residual_worktree_count, 2);
  assert.equal(out.local_git.dirty_worktree_count, 1);
  assert.equal(out.local_git.residual_branch_count, 2);

  const repoReport = out.local_git.repos[0];
  const dirtyEntry = repoReport.linked_worktrees.find((w) => w.branch === 'cindy/dirty-branch');
  const cleanEntry = repoReport.linked_worktrees.find((w) => w.branch === 'cindy/clean-branch');
  assert.equal(dirtyEntry.dirty, true);
  assert.equal(dirtyEntry.modified_count, 1);
  assert.equal(dirtyEntry.untracked_count, 1);
  assert.equal(cleanEntry.dirty, false);
  assert.match(out.handoff_skeleton.result.closeout.prs['PraiseZhu/ai-workspace#211'].worktree_cleaned.target, /待清理/);

  // Strictly read-only: both worktrees and dirty files must still exist
  assert.equal(existsSync(cleanWt), true);
  assert.equal(existsSync(dirtyWt), true);
  assert.equal(existsSync(join(dirtyWt, 'new-file.txt')), true);
});

test('SC2 缺报告/缺仓库目录/只读护栏/GitHub 报错 fail-closed', (t) => {
  const { root, head } = makeTempGitRepo(t, 'ai-workspace');
  const { rootRef, gh } = buildRunFixture({
    children: [{ repo: 'PraiseZhu/ai-workspace', number: 201, prNumber: 211, head }],
  });

  // Read-only guard rejects write calls
  const roGh = createReadOnlyGh(gh);
  assert.throws(() => roGh(['api', '-X', 'POST', 'repos/PraiseZhu/ai-workspace/issues/200/comments']), /拒绝执行非只读/);

  const out = runCloseoutPreflight({
    gh,
    rootRef,
    now: NOW,
    syncReportPath: join(root, 'missing-report.json'),
    repoDirs: [`PraiseZhu/ai-workspace=${join(root, 'missing-repo')}`],
    discoverRepos: false,
    homeDir: root,
  });

  assert.equal(out.ok, true);
  assert.equal(out.ready_for_closeout, false);
  assert.equal(out.fleet_sync.status, 'missing');
  assert.equal(out.fleet_sync.degraded, true);
  assert.deepEqual(out.local_git.missing_repos, ['PraiseZhu/ai-workspace']);
  assert.ok(out.blockers.length >= 2);

  // Fatal GitHub error via CLI -> exit 2 + valid JSON
  const emptyFixture = join(root, 'empty.json');
  writeFileSync(emptyFixture, '{}');
  const cli = spawnSync(process.execPath, [
    SCRIPT, '--root', rootRef, '--gh-fixture', emptyFixture, '--no-repo-discovery',
  ], { encoding: 'utf8' });
  assert.equal(cli.status, 2);
  const errOut = JSON.parse(cli.stdout);
  assert.equal(errOut.ok, false);
  assert.equal(errOut.ready_for_closeout, false);
  assert.ok(errOut.error);
});

test('SC2 脱敏输出校验：绝不泄露真实 64 位设备 ID、UUID 会话 ID、邮箱、私有主机名、IP、同事账号或本机绝对路径', (t) => {
  const { root, repoDir, head } = makeTempGitRepo(t, 'ai-workspace');
  const fakeDevice = 'cd'.repeat(32);
  const fakeLeadUuid = '87654321-bbbb-4ccc-8ddd-abcdef123456';
  const fakeChildUuid = '11223344-dddd-4eee-8fff-fedcba654321';
  const fakeEmail = 'private.user@corp-secret.example';
  const fakeHost = 'cloud-node.internal';
  const fakeIp = '192.168.50.99';
  const fakeColleague = 'teammate_hidden_id';
  const lvPath = join(root, 'local-values.json');
  writeFileSync(lvPath, JSON.stringify({
    device_ids: { 'lab-mac': fakeDevice },
    people: { 'maintainer-f': fakeColleague },
  }));

  const prevLv = process.env.AI_WORKSPACE_LOCAL_VALUES;
  process.env.AI_WORKSPACE_LOCAL_VALUES = lvPath;
  t.after(() => {
    if (prevLv === undefined) delete process.env.AI_WORKSPACE_LOCAL_VALUES;
    else process.env.AI_WORKSPACE_LOCAL_VALUES = prevLv;
  });

  const { rootRef, gh } = buildRunFixture({
    leadSession: `${fakeDevice}::${fakeLeadUuid}`,
    children: [{
      repo: 'PraiseZhu/ai-workspace',
      number: 201,
      prNumber: 211,
      head,
      session: `${fakeDevice}::${fakeChildUuid}`,
    }],
  });
  const syncReportPath = writeSyncReport(root, head, {
    status: 'ATTENTION',
    alerts: [`${fakeHost} ${fakeIp} ${fakeEmail} ${fakeColleague} /Users/privateuser/secret`],
  });

  const out = runCloseoutPreflight({
    gh,
    rootRef,
    now: NOW,
    syncReportPath,
    repoDirs: [`PraiseZhu/ai-workspace=${repoDir}`],
    discoverRepos: false,
    homeDir: root,
  });

  const serialized = JSON.stringify(out);
  assert.ok(!serialized.includes(fakeDevice), 'must not leak 64-hex device ID');
  assert.ok(!serialized.includes(fakeLeadUuid), 'must not leak lead UUID');
  assert.ok(!serialized.includes(fakeChildUuid), 'must not leak child UUID');
  assert.ok(!serialized.includes(fakeEmail), 'must not leak email');
  assert.ok(!serialized.includes(fakeHost), 'must not leak private hostname');
  assert.ok(!serialized.includes(fakeIp), 'must not leak private IP');
  assert.ok(!serialized.includes(fakeColleague), 'must not leak colleague account');
  assert.ok(!serialized.includes('/Users/privateuser'), 'must not leak local home path');
  assert.doesNotMatch(JSON.stringify(out.handoff_skeleton), LOCAL_PATH_RE);
});

test('回归 P1-2：已关闭、已合并但尚未归档的子项在 handoff_skeleton 中不标 state=closed，交接表正常展示 PR 号与 head', (t) => {
  const { root, repoDir, head } = makeTempGitRepo(t, 'ai-workspace');
  const { rootRef, rootBody, gh } = buildRunFixture({
    children: [{
      repo: 'PraiseZhu/ai-workspace',
      number: 201,
      prNumber: 211,
      head,
      archived: false,
    }],
  });
  const syncReportPath = writeSyncReport(root, head);

  const out = runCloseoutPreflight({
    gh,
    rootRef,
    now: NOW,
    syncReportPath,
    repoDirs: [`PraiseZhu/ai-workspace=${repoDir}`],
    discoverRepos: false,
    homeDir: root,
  });

  assert.equal(out.handoff_skeleton.check.rows.length, 1);
  assert.equal(out.handoff_skeleton.check.rows[0].state, 'merged');
  assert.notEqual(out.handoff_skeleton.check.rows[0].state, 'closed');

  const rendered = renderAcceptanceHandoff({
    ledger: out.handoff_skeleton.ledger,
    check: out.handoff_skeleton.check,
    result: out.handoff_skeleton.result,
    scs: rootScs(rootBody),
    n: out.handoff_skeleton.round,
    now: NOW,
  });
  assert.match(rendered, /#211（已合并）/);
  assert.ok(!rendered.includes('计划时已关闭'), 'must not erase merged PR row as 计划时已关闭');
});

test('回归 P1-3/P2-1：跨仓非主仓 dirtySkipped、过期/损坏报告、已关闭无合并 PR 子项均显式阻断且 blockers 非空', (t) => {
  const repoA = makeTempGitRepo(t, 'ai-workspace');
  const repoB = makeTempGitRepo(t, 'vigil');

  // 1) Cross-repo: non-primary repo (Project Vigil) dirtySkipped in sync report -> fail-closed
  const { rootRef: crossRoot, gh: crossGh } = buildRunFixture({
    children: [
      { repo: 'PraiseZhu/ai-workspace', number: 201, prNumber: 211, head: repoA.head, session: 'local:1' },
      { repo: 'PraiseZhu/vigil', number: 538, prNumber: 540, head: repoB.head, session: 'local:2' },
    ],
  });
  const dirtyCrossSync = writeSyncReport(repoA.root, repoA.head, {
    git: {
      m3max: { ffUpdated: ['Project ClaudeHome'], cleanUpToDate: 4, dirtySkipped: ['Project Vigil'], branchSkipped: [], errors: [] },
      'praise-playstation': { 'ai-workspace': { action: 'bundle-synced', head: repoA.head } },
    },
  });
  const crossOut = runCloseoutPreflight({
    gh: crossGh,
    rootRef: crossRoot,
    now: NOW,
    syncReportPath: dirtyCrossSync,
    repoDirs: [
      `PraiseZhu/ai-workspace=${repoA.repoDir}`,
      `PraiseZhu/vigil=${repoB.repoDir}`,
    ],
    discoverRepos: false,
    homeDir: repoA.root,
  });
  assert.equal(crossOut.ready_for_closeout, false);
  assert.equal(crossOut.fleet_sync.ok, false);
  assert.ok(crossOut.blockers.some((b) => b.includes('Project Vigil')));

  // 2) Child closed as completed WITHOUT any merged PR -> ready_for_closeout=false AND explicit blocker (never 0 blockers)
  const { rootRef: noPrRoot, gh: noPrGh } = buildRunFixture({
    children: [
      { repo: 'PraiseZhu/ai-workspace', number: 205, prNumber: null, closed: true, stateReason: 'completed' },
    ],
  });
  const okSync = writeSyncReport(repoA.root, repoA.head);
  const noPrOut = runCloseoutPreflight({
    gh: noPrGh,
    rootRef: noPrRoot,
    now: NOW,
    syncReportPath: okSync,
    repoDirs: [`PraiseZhu/ai-workspace=${repoA.repoDir}`],
    discoverRepos: false,
    homeDir: repoA.root,
  });
  assert.equal(noPrOut.ready_for_closeout, false);
  assert.ok(noPrOut.blockers.length > 0, 'blockers must explain why ready_for_closeout is false');
  assert.ok(noPrOut.blockers.some((b) => b.includes('已关闭但无已合并 PR') && b.includes('PraiseZhu/ai-workspace#205')));
});

test('回归 P1-5：CLI stderr 经 local-values 脱敏，拦截 owner_ids 与大小写变体', (t) => {
  const { root } = makeTempGitRepo(t, 'ai-workspace');
  const fakeOwnerId = 'owner_closeout_secret';
  const lvPath = join(root, 'local-values.json');
  writeFileSync(lvPath, JSON.stringify({ owner_ids: { main: fakeOwnerId } }));

  const cli = spawnSync(process.execPath, [
    SCRIPT,
    '--root', `bad/${fakeOwnerId.toUpperCase()}`,
  ], {
    encoding: 'utf8',
    env: { ...process.env, AI_WORKSPACE_LOCAL_VALUES: lvPath },
  });
  assert.equal(cli.status, 2);
  assert.ok(!cli.stdout.toLowerCase().includes(fakeOwnerId.toLowerCase()));
  assert.ok(!cli.stderr.toLowerCase().includes(fakeOwnerId.toLowerCase()));
});

test('回归正式档 1 P1 + 4 P2：乱序合并按 merged_at 选最新、squash merge_commit_sha 对齐、多派发按身份判归档、骨架占位 status=pending 不可绕过门禁、脏主检出不污染 dirty_worktree_count', (t) => {
  // 1) Out-of-order mergedPrs: earlier PR #202 appears AFTER later PR #201 in array -> must pick PR #201 (newer merged_at)
  const { root, repoDir, head: mainHead } = makeTempGitRepo(t, 'ai-workspace');
  const olderSha = '1'.repeat(40);
  const newerSha = '2'.repeat(40);
  const syncReportOld = writeSyncReport(root, olderSha, { timestamp: '2026-12-18T10:00:00Z' });
  const fleetRes = inspectFleetSync({
    syncReportPath: syncReportOld,
    repos: ['PraiseZhu/ai-workspace'],
    mergedPrs: [
      { repo: 'PraiseZhu/ai-workspace', number: 201, head: newerSha, merge_commit_sha: newerSha, merged_at: '2026-12-18T09:30:00Z' },
      { repo: 'PraiseZhu/ai-workspace', number: 202, head: olderSha, merge_commit_sha: olderSha, merged_at: '2026-12-18T08:00:00Z' },
    ],
    repoDirMap: new Map(),
    homeDir: root,
  });
  assert.equal(fleetRes.ok, false);
  assert.equal(fleetRes.commit_alignment.expected, newerSha);
  assert.equal(fleetRes.commit_alignment.aligned, false);

  // 2) Squash-merge: pr.head differs from mainHead, but pr.merge_commit_sha === mainHead -> must align!
  const featureHead = '3'.repeat(40);
  const { rootRef, responses, gh } = buildRunFixture({
    children: [{
      repo: 'PraiseZhu/ai-workspace',
      number: 201,
      prNumber: 211,
      head: featureHead,
      archived: false,
    }],
  });
  responses['api repos/PraiseZhu/ai-workspace/pulls/211'].merge_commit_sha = mainHead;
  // 3) Multi-dispatch: local:1 dispatched earlier, local:2 dispatched later, only local:2 archived -> local:1 still unarchived!
  const childCommentsKey = 'api repos/PraiseZhu/ai-workspace/issues/201/comments?per_page=100&page=1';
  responses[childCommentsKey].unshift(
    makeEventComment(90, { type: 'dispatch', ref: 'PraiseZhu/ai-workspace#201', session: 'local:1', at: '2026-12-18T07:05:00Z' }, 'PraiseZhu/ai-workspace'),
  );
  responses[childCommentsKey].push(
    makeEventComment(199, { type: 'archived', ref: 'PraiseZhu/ai-workspace#201', session: 'local:201', at: '2026-12-18T08:15:00Z' }, 'PraiseZhu/ai-workspace'),
  );

  // 4) Dirty main checkout with 0 linked worktrees -> residual_worktree_count=0, dirty_worktree_count=0, dirty_main_count=1
  writeFileSync(join(repoDir, 'README.md'), '# dirty main\n');
  const syncReportSquash = writeSyncReport(root, mainHead, { timestamp: '2026-12-18T09:00:00Z' });
  const out = runCloseoutPreflight({
    gh,
    rootRef,
    now: '2026-12-18T09:10:00Z',
    syncReportPath: syncReportSquash,
    repoDirs: [`PraiseZhu/ai-workspace=${repoDir}`],
    discoverRepos: false,
    homeDir: root,
  });

  // Squash merge_commit_sha aligned!
  assert.equal(out.fleet_sync.ok, true, out.fleet_sync.issues.join('\n'));
  assert.equal(out.fleet_sync.commit_alignment.aligned, true);
  assert.equal(out.run_summary.prs[0].merge_commit_sha, mainHead);

  // Multi-dispatch session tracking: local:1 is still unarchived!
  assert.equal(out.run_summary.sessions.children.length, 2);
  assert.equal(out.run_summary.sessions.unarchived_count, 1);
  assert.equal(out.run_summary.children[0].archived, false);

  // Handoff skeleton unfinished steps use status=pending and are rejected by closeoutProblems()
  const skelPr = out.handoff_skeleton.result.closeout.prs['PraiseZhu/ai-workspace#211'];
  assert.equal(skelPr.first_run.status, 'pending');
  assert.equal(skelPr.schedules_deleted.status, 'pending');
  assert.equal(skelPr.archived.status, 'pending');
  const gateProblems = closeoutProblems(
    out.handoff_skeleton.result.closeout,
    [{ ref: 'PraiseZhu/ai-workspace#211', item: 'PraiseZhu/ai-workspace#201' }],
    { sessions: new Set(), prs: new Set(['praisezhu/ai-workspace#211']) },
  );
  assert.ok(gateProblems.length >= 3, 'pending skeleton steps must be rejected by closeoutProblems');

  // Dirty main checkout does not contradict residual_worktree_count=0
  assert.equal(out.local_git.residual_worktree_count, 0);
  assert.equal(out.local_git.dirty_worktree_count, 0);
  assert.equal(out.local_git.dirty_main_count, 1);
  assert.equal(out.local_git.ok, false);
});

test('#396 SC2：closeout-preflight 严格只读核对已合并子 PR 远端 head 分支，残留带末端提交号并使 ready_for_closeout=false', (t) => {
  const { root, repoDir, head } = makeTempGitRepo(t, 'ai-workspace-remote-branch');
  const syncPath = writeSyncReport(root, head);
  const branchA = 'feat/issue-396-a';
  const branchB = 'feat/issue-396-b';
  const movedTip = '9'.repeat(40);
  const { rootRef, responses } = buildRunFixture({
    children: [
      { repo: 'PraiseZhu/ai-workspace', number: 201, prNumber: 211, head },
      { repo: 'PraiseZhu/ai-workspace', number: 202, prNumber: 212, head },
    ],
  });
  responses['api repos/PraiseZhu/ai-workspace/pulls/211'] = {
    ...responses['api repos/PraiseZhu/ai-workspace/pulls/211'],
    base: { ref: 'main', repo: { full_name: 'PraiseZhu/ai-workspace', default_branch: 'main' } },
    head: { ref: branchA, sha: head, repo: { full_name: 'PraiseZhu/ai-workspace' } },
  };
  responses['api repos/PraiseZhu/ai-workspace/pulls/212'] = {
    ...responses['api repos/PraiseZhu/ai-workspace/pulls/212'],
    base: { ref: 'main', repo: { full_name: 'PraiseZhu/ai-workspace', default_branch: 'main' } },
    head: { ref: branchB, sha: head, repo: { full_name: 'PraiseZhu/ai-workspace' } },
  };

  // 场景 1：两条远端分支仍存在（一条末端等于合并 head，一条末端已移动）→ ready_for_closeout=false，且零写请求
  const calls = [];
  const ghWithResidual = (args) => {
    calls.push(args.join(' '));
    const key = args.join(' ');
    if (key === `api repos/PraiseZhu/ai-workspace/branches/${encodeURIComponent(branchA)}`) {
      return { name: branchA, protected: false, commit: { sha: head } };
    }
    if (key === `api repos/PraiseZhu/ai-workspace/branches/${encodeURIComponent(branchB)}`) {
      return { name: branchB, protected: false, commit: { sha: movedTip } };
    }
    if (!Object.hasOwn(responses, key)) throw new Error(`unexpected gh call: ${key}`);
    return structuredClone(responses[key]);
  };
  ghWithResidual.__login = 'PraiseZhu';

  const resResidual = runCloseoutPreflight({
    gh: ghWithResidual,
    rootRef,
    now: NOW,
    syncReportPath: syncPath,
    repoDirs: [`PraiseZhu/ai-workspace=${repoDir}`],
    discoverRepos: false,
    homeDir: root,
  });

  assert.equal(resResidual.read_only, true);
  assert.equal(resResidual.ready_for_closeout, false);
  assert.equal(resResidual.remote_branches.ok, false);
  assert.equal(resResidual.remote_branches.residual_count, 2);
  assert.equal(resResidual.remote_branches.residuals[0].branch, branchA);
  assert.equal(resResidual.remote_branches.residuals[0].tip_sha, head);
  assert.equal(resResidual.remote_branches.residuals[0].matches_merged_head, true);
  assert.equal(resResidual.remote_branches.residuals[1].branch, branchB);
  assert.equal(resResidual.remote_branches.residuals[1].tip_sha, movedTip);
  assert.equal(resResidual.remote_branches.residuals[1].matches_merged_head, false);
  assert.ok(resResidual.blockers.some((b) => b.includes(branchA) && b.includes(head.slice(0, 10))));
  assert.ok(resResidual.blockers.some((b) => b.includes(branchB) && b.includes(movedTip.slice(0, 10))));
  assert.equal(calls.some((c) => /\b(POST|PATCH|PUT|DELETE)\b|-X\b|--method\b/i.test(c)), false, '只读预检不得发任何写请求');

  // 场景 2：两条远端分支都返回 404（平台已删）→ remote_branches.ok=true 且 ready_for_closeout=true
  const ghAllDeleted = (args) => {
    const key = args.join(' ');
    if (key.startsWith('api repos/PraiseZhu/ai-workspace/branches/')) {
      const err = new Error('gh: Branch not found (HTTP 404)');
      err.status = 404;
      throw err;
    }
    if (!Object.hasOwn(responses, key)) throw new Error(`unexpected gh call: ${key}`);
    return structuredClone(responses[key]);
  };
  ghAllDeleted.__login = 'PraiseZhu';

  const resClean = runCloseoutPreflight({
    gh: ghAllDeleted,
    rootRef,
    now: NOW,
    syncReportPath: syncPath,
    repoDirs: [`PraiseZhu/ai-workspace=${repoDir}`],
    discoverRepos: false,
    homeDir: root,
  });
  assert.equal(resClean.remote_branches.ok, true);
  assert.equal(resClean.remote_branches.residual_count, 0);
  assert.equal(resClean.ready_for_closeout, true, resClean.blockers.join('\n'));

  // 场景 3（回归 P2-1）：PR 详情缺失 head.ref 或读取失败时 fail-closed，不得误报 ok=true / ready_for_closeout=true
  const noHeadRefResponses = structuredClone(responses);
  noHeadRefResponses['api repos/PraiseZhu/ai-workspace/pulls/211'] = {
    ...noHeadRefResponses['api repos/PraiseZhu/ai-workspace/pulls/211'],
    head: { sha: head },
  };
  const ghNoHeadRef = (args) => {
    const key = args.join(' ');
    if (key.startsWith('api repos/PraiseZhu/ai-workspace/branches/')) return null;
    if (!Object.hasOwn(noHeadRefResponses, key)) throw new Error(`unexpected gh call: ${key}`);
    return structuredClone(noHeadRefResponses[key]);
  };
  ghNoHeadRef.__login = 'PraiseZhu';
  const resNoHeadRef = runCloseoutPreflight({
    gh: ghNoHeadRef,
    rootRef,
    now: NOW,
    syncReportPath: syncPath,
    repoDirs: [`PraiseZhu/ai-workspace=${repoDir}`],
    discoverRepos: false,
    homeDir: root,
  });
  assert.equal(resNoHeadRef.remote_branches.ok, false);
  assert.equal(resNoHeadRef.ready_for_closeout, false);
  assert.ok(resNoHeadRef.blockers.some((b) => b.includes('远端分支未核实') && b.includes('head.ref')));

  let pullDetailCalls = 0;
  const ghDetailFail = (args) => {
    const key = args.join(' ');
    if (key === 'api repos/PraiseZhu/ai-workspace/pulls/211') {
      pullDetailCalls += 1;
      // 第一次由 readFacts 读取 PR 概要，后续由 runCloseoutPreflight 补读详情时模拟失败
      if (pullDetailCalls > 1) throw new Error('HTTP 500 Internal Server Error');
    }
    if (key.startsWith('api repos/PraiseZhu/ai-workspace/branches/')) return null;
    if (!Object.hasOwn(responses, key)) throw new Error(`unexpected gh call: ${key}`);
    return structuredClone(responses[key]);
  };
  ghDetailFail.__login = 'PraiseZhu';
  const resDetailFail = runCloseoutPreflight({
    gh: ghDetailFail,
    rootRef,
    now: NOW,
    syncReportPath: syncPath,
    repoDirs: [`PraiseZhu/ai-workspace=${repoDir}`],
    discoverRepos: false,
    homeDir: root,
  });
  // 注意 createReadOnlyGh 会 memoize 同一 GET 请求，因此另测 inspectRemoteBranches 直接收到详情失败错误
  assert.equal(resDetailFail.read_only, true);
  const directErrRes = runCloseoutPreflight({
    gh: Object.assign((args) => {
      const key = args.join(' ');
      if (key === 'api repos/PraiseZhu/ai-workspace/pulls/211') {
        const cloned = structuredClone(responses[key]);
        delete cloned.head.ref;
        return cloned;
      }
      if (key.startsWith('api repos/PraiseZhu/ai-workspace/branches/')) return null;
      return structuredClone(responses[key]);
    }, { __login: 'PraiseZhu' }),
    rootRef,
    now: NOW,
    syncReportPath: syncPath,
    repoDirs: [`PraiseZhu/ai-workspace=${repoDir}`],
    discoverRepos: false,
    homeDir: root,
  });
  assert.equal(directErrRes.remote_branches.ok, false);
  assert.equal(directErrRes.ready_for_closeout, false);
});

test('#724 关单前复核：closeout-preflight 输出交付主体并核对 --evidence 与 --originals 实跑范围', (t) => {
  const { root, repoDir, head } = makeTempGitRepo(t);
  const syncPath = writeSyncReport(root, head);
  const { rootRef, gh } = buildRunFixture({
    children: [{
      repo: 'PraiseZhu/ai-workspace',
      number: 201,
      prNumber: 211,
      head,
    }],
  });

  const execRec = {
    id: 'cp-exec-42',
    task: 'PraiseZhu/ai-workspace#201',
    sc_id: 'SC1',
    version: head,
    actor: 'executor',
    method: 'unit',
    at: NOW,
    scope: { total: 42, executed: 42, passed: 42 },
    record_ref: 'https://github.com/PraiseZhu/ai-workspace/runs/8101',
    outcome: 'passed',
  };
  const sc2Rec = {
    id: 'cp-exec-sc2',
    task: 'PraiseZhu/ai-workspace#201',
    sc_id: 'SC2',
    version: head,
    actor: 'executor',
    method: 'real-device-auto',
    at: NOW,
    scope: { total: 1, executed: 1, passed: 1 },
    record_ref: 'https://github.com/PraiseZhu/ai-workspace/runs/8102',
    outcome: 'passed',
  };
  const originalsData = {
    [execRec.record_ref]: execRec,
    [sc2Rec.record_ref]: sc2Rec,
  };

  const badRes = runCloseoutPreflight({
    gh,
    rootRef,
    now: NOW,
    syncReportPath: syncPath,
    repoDirs: [`PraiseZhu/ai-workspace=${repoDir}`],
    discoverRepos: false,
    homeDir: root,
    evidenceData: {
      verification_schema: 1,
      sc: [
        { id: 'SC1', result: '通过', evidence: 'lead 全部亲测', claim_mode: 'direct_run', evidence_records: [execRec] },
        { id: 'SC2', result: '通过', evidence: '引用执行者自动实测', claim_mode: 'cited', source_actor: 'executor', evidence_records: [sc2Rec] },
      ],
    },
    originalsData,
  });
  assert.equal(badRes.delivery_verification.delivered_prs.length, 1);
  assert.equal(badRes.delivery_verification.delivered_prs[0].evidence_actor, 'lead');
  assert.equal(badRes.delivery_verification.scope_check.checked, true);
  assert.equal(badRes.delivery_verification.scope_check.ok, false);
  assert.equal(badRes.ready_for_closeout, false);
  assert.ok(badRes.blockers.some((b) => b.includes('交付与实跑范围核查不通过')));

  const okRes = runCloseoutPreflight({
    gh,
    rootRef,
    now: NOW,
    syncReportPath: syncPath,
    repoDirs: [`PraiseZhu/ai-workspace=${repoDir}`],
    discoverRepos: false,
    homeDir: root,
    evidenceData: {
      verification_schema: 1,
      sc: [
        { id: 'SC1', result: '通过', evidence: '引用执行者 42/42 原件', claim_mode: 'cited', source_actor: 'executor', evidence_records: [execRec] },
        { id: 'SC2', result: '通过', evidence: '引用执行者自动实测', claim_mode: 'cited', source_actor: 'executor', evidence_records: [sc2Rec] },
      ],
    },
    originalsData,
  });
  assert.equal(okRes.delivery_verification.scope_check.checked, true);
  assert.equal(okRes.delivery_verification.scope_check.ok, true, okRes.delivery_verification.scope_check.problems.join('\n'));
  assert.equal(okRes.delivery_verification.scope_check.by_actor.executor.direct_executed, 43);
  assert.equal(okRes.delivery_verification.scope_check.by_actor.lead.direct_executed, 0);
  assert.equal(okRes.ready_for_closeout, true, okRes.blockers.join('\n'));

  // 独立单审回归 P2-8：显式传空对象 {} 或重复 SC1 覆盖且漏 SC2 时，必须拦截（ready_for_closeout=false）
  const emptyEvidenceRes = runCloseoutPreflight({
    gh,
    rootRef,
    now: NOW,
    syncReportPath: syncPath,
    repoDirs: [`PraiseZhu/ai-workspace=${repoDir}`],
    discoverRepos: false,
    homeDir: root,
    evidenceData: {},
    originalsData,
  });
  assert.equal(emptyEvidenceRes.delivery_verification.scope_check.checked, true);
  assert.equal(emptyEvidenceRes.delivery_verification.scope_check.ok, false);
  assert.equal(emptyEvidenceRes.ready_for_closeout, false);

  const dupAndMissingRes = runCloseoutPreflight({
    gh,
    rootRef,
    now: NOW,
    syncReportPath: syncPath,
    repoDirs: [`PraiseZhu/ai-workspace=${repoDir}`],
    discoverRepos: false,
    homeDir: root,
    evidenceData: {
      sc: [
        { id: 'SC1', result: '通过', claim_mode: 'direct_run' },
        { id: 'SC1', result: '人工手测' },
      ],
    },
    originalsData,
  });
  assert.equal(dupAndMissingRes.delivery_verification.scope_check.checked, true);
  assert.equal(dupAndMissingRes.delivery_verification.scope_check.ok, false);
  assert.equal(dupAndMissingRes.ready_for_closeout, false);
  assert.ok(dupAndMissingRes.delivery_verification.scope_check.problems.some((m) => m.includes('重复结果行')));
  assert.ok(dupAndMissingRes.delivery_verification.scope_check.problems.some((m) => m.includes('SC2')));

  // R2-6 P2: 缺 result 或带尾空格的 '通过 ' 均不得绕过原件核验得到 scope_check.ok=true
  for (const badSc of [
    [{ id: 'SC1' }, { id: 'SC2' }],
    [
      { id: 'SC1', result: '通过 ', claim_mode: 'direct_run' },
      { id: 'SC2', result: '通过 ', claim_mode: 'direct_run' },
    ],
  ]) {
    const badResultRes = runCloseoutPreflight({
      gh,
      rootRef,
      now: NOW,
      syncReportPath: syncPath,
      repoDirs: [`PraiseZhu/ai-workspace=${repoDir}`],
      discoverRepos: false,
      homeDir: root,
      evidenceData: { sc: badSc },
      originalsData: [],
    });
    assert.equal(badResultRes.delivery_verification.scope_check.checked, true);
    assert.equal(badResultRes.delivery_verification.scope_check.ok, false);
    assert.equal(badResultRes.ready_for_closeout, false);
  }
});

test('SC1 压缩合并后只计算本 PR 的提交，其他检出不挡收尾', async t => {
  const { inspectLocalRepo } = await import('../scripts/closeout-preflight.mjs');
  const { repoDir, root, head: base } = makeTempGitRepo(t);
  const git = (...args) => gitNoSign(repoDir, args);
  git('branch', 'baseline');
  git('switch', '-c', 'feature');
  for (const name of ['early', 'old', 'final']) {
    writeFileSync(join(repoDir, 'README.md'), name);
    git('commit', '-am', name);
  }
  const head = git('rev-parse', 'HEAD');
  git('switch', 'main');
  git('merge', '--squash', 'feature');
  git('commit', '-m', 'squashed');
  git('branch', '-D', 'feature');
  const helpers = ['helper-a', 'helper-b'];
  const dirs = ['approve-exec-verify-a/wt', 'local-review-b/head'].map(p => join(root, p));
  for (const name of helpers) git('branch', name, head + '~2');
  for (const dir of dirs) git('worktree', 'add', '--detach', dir, head + '~');
  git('worktree', 'add', '--detach', join(root, 'other'), base);
  const inspect = () => inspectLocalRepo('demo/app', repoDir, { mergedHeads: [head] });
  const result = inspect();
  assert.equal(result.ok, false);
  assert.deepEqual(result.residual_branches.filter(b => b.this_run).map(b => b.name), helpers);
  assert.equal(result.linked_worktrees.filter(w => w.this_run).length, 2);
  assert.deepEqual(result.other_branches.map(b => b.name), ['baseline']);
  assert.equal(result.other_worktrees.length, 1);
  for (const dir of dirs) git('worktree', 'remove', dir);
  git('branch', '-D', ...helpers);
  assert.equal(inspect().ok, true);
});

test('预检使用各 PR 的真实基线，不受 main 落后或普通合并影响', async t => {
  const { inspectLocalRepos } = await import('../scripts/closeout-preflight.mjs');
  const { repoDir } = makeTempGitRepo(t);
  const git = (...args) => gitNoSign(repoDir, args);
  git('switch', '-c', 'topic');
  const commit = msg => {
    git('commit', '--allow-empty', '-m', msg);
    return git('rev-parse', 'HEAD');
  };
  const base = commit('upstream');
  git('branch', 'baseline');
  commit('early');
  git('branch', 'helper');
  const head = commit('latest');
  git('switch', 'main');
  const repo = 'demo/app';
  const inspect = (metadata = { base_sha: base }) => inspectLocalRepos([repo], {
    repoDirMap: new Map([[repo, { repo, dir: repoDir }]]),
    mergedPrs: [{ repo, head, ...metadata }],
  }).repos[0];
  for (const merged of [false, true]) {
    if (merged) {
      git('switch', '--detach', base);
      git('merge', '--no-ff', 'topic', '-m', 'merged');
      const merge_commit_sha = git('rev-parse', 'HEAD');
      assert.deepEqual(inspect({ merge_commit_sha }).residual_branches.map(b => b.name), ['helper', 'topic']);
      git('switch', 'main');
      git('merge', '--ff-only', merge_commit_sha);
      assert.deepEqual(inspect({ merge_commit_sha }).residual_branches.map(b => b.name), ['helper', 'topic']);
    }
    assert.deepEqual(inspect().residual_branches.map(b => b.name), ['helper', 'topic']);
    assert.deepEqual(inspect().other_branches.map(b => b.name), ['baseline']);
  }
});

test('无附加检出和分支时不要求本地保留压缩前的 PR head', async t => {
  const { inspectLocalRepos } = await import('../scripts/closeout-preflight.mjs');
  const { repoDir, head } = makeTempGitRepo(t);
  const repo = 'demo/app';
  const inspect = () => inspectLocalRepos([repo], {
    repoDirMap: new Map([[repo, { repo, dir: repoDir }]]),
    mergedPrs: [{ repo, head: 'a'.repeat(40), base_sha: head }],
  }).repos[0];
  assert.equal(inspect().ok, true);
  gitNoSign(repoDir, ['branch', 'candidate']);
  assert.equal(inspect().ok, false);
});
