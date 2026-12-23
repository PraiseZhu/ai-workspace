import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import {
  apply,
  history,
  inspect,
  parseAcceptCliArgs,
  parseVerdictResults,
  readAcceptanceCheckboxes,
  verifyWaiveCheckboxes,
  waiveManual,
} from '../scripts/accept.mjs';

const acceptScript = fileURLToPath(new URL('../scripts/accept.mjs', import.meta.url));
const root = 'xindong/example#10';
const rootPath = 'repos/xindong/example/issues/10';
const childPath = 'repos/xindong/example/issues/11';
const pullPath = 'repos/xindong/example/pulls/12';
const unlinkedSearchPath = `search/issues?q=${encodeURIComponent('is:issue is:open org:xindong in:body "总 issue" 10')}&per_page=100&page=1`;
const url = 'https://api.github.com/repos/xindong/example';
const now = '2026-12-11T08:00:00Z';
const device = 'a'.repeat(64);
const address = `${'b'.repeat(64)}::build-123`;
const bot = { login: 'praisebuild[bot]' };
const merged = {
  state: 'closed',
  merged_at: now,
  head: { sha: 'c'.repeat(40) },
  html_url: 'https://github.com/xindong/example/pull/12',
};

const note = (id, body, created_at = now, author = bot) => ({
  id,
  body,
  created_at,
  user: author,
  html_url: `https://github.com/xindong/example/issues/10#issuecomment-${id}`,
});

const user = { login: 'PraiseZhu' };
const childVerdict = {
  id: 901,
  body: `批准执行通过 xindong/example#11 PR #12\n\n<!-- approve-exec:event v1 ${JSON.stringify({
    type: 'verdict_pass', ref: 'xindong/example#11', pr: 12, head: 'c'.repeat(40), at: now, id: '0123456789abcdef', note: '审查：通过；e2e：通过',
  })} -->`,
  created_at: now,
  user,
  html_url: 'https://github.com/xindong/example/issues/11#issuecomment-901',
};
const step = (target) => ({ target, source: 'fixture', checked_at: now });
const withCloseout = (input) => ({
  ...input,
  closeout_schema: 1,
  closeout: {
    residual_schedules: 0,
    prs: {
      'xindong/example#12': {
        deploy: step('部署'),
        first_run: step('首轮证据'),
        schedules_deleted: { status: 'not_needed', target: '本 run 定时任务', source: 'schedule_list', checked_at: now },
        worktree_cleaned: step('工作树'),
        archived: step('会话归档'),
      },
    },
  },
});

const writes = (calls) => calls.filter(([method]) => method !== 'GET');

function makeFixture({
  bodyLines = [
    '## 整体验收',
    '- [ ] SC1 读取结果无报错。验证：unit',
    '- [ ] SC2 在 Mac 真机打开画布并拖动无卡顿（证据：看画面）。验证：cindy-mac',
    '- [ ] SC3 在 Windows 真机确认弹窗样式（证据：看画面）。验证：cindy-windows',
    '- [ ] SC4 自动化构建检查全绿。验证：static',
    '## 子 issue',
    '- [ ] xindong/example#11',
    '',
  ],
  comments = [],
  childState = 'closed',
  pr = merged,
} = {}) {
  const calls = [];
  const issue = {
    title: '[总] 画布体验升级',
    state: 'open',
    body: bodyLines.join('\r\n'),
  };
  const child = { number: 11, state: childState, body: '', repository_url: url };
  const timeline = [{
    event: 'cross-referenced',
    source: { issue: { body: '任务 issue：xindong/example#11', pull_request: { url: `${url}/pulls/12` } } },
  }];
  const searchResponse = { items: [], total_count: 0, incomplete_results: false };
  const responses = {
    [rootPath]: issue,
    [`${rootPath}/sub_issues?per_page=100`]: [child],
    [`${rootPath}/comments?per_page=100&page=1`]: comments,
    [`${childPath}/comments?per_page=100&page=1`]: [childVerdict],
    [`${childPath}/timeline?per_page=100&page=1`]: timeline,
    [pullPath]: pr,
    [unlinkedSearchPath]: searchResponse,
  };
  const gh = ([command, path]) => {
    assert.equal(command, 'api');
    assert.ok(Object.hasOwn(responses, path), `unexpected path: ${path}`);
    calls.push(['GET', path]);
    return structuredClone(responses[path]);
  };
  const writer = () => (method, path, data) => {
    calls.push([method, path, data]);
    if (method === 'POST') {
      assert.equal(path, `${rootPath}/comments`);
      const comment = note((comments.at(-1)?.id ?? 0) + 1, data.body);
      comments.push(comment);
      return comment;
    }
    assert.equal(method, 'PATCH');
    assert.equal(path, rootPath);
    Object.assign(issue, data);
    return issue;
  };
  const toCliJson = () => ({
    [`api ${rootPath}`]: issue,
    [`api ${rootPath}/sub_issues?per_page=100`]: [child],
    [`api ${rootPath}/comments?per_page=100&page=1`]: comments,
    [`api ${childPath}/comments?per_page=100&page=1`]: [childVerdict],
    [`api ${childPath}/timeline?per_page=100&page=1`]: timeline,
    [`api ${pullPath}`]: pr,
    [`api ${unlinkedSearchPath}`]: searchResponse,
  });
  return { calls, comments, issue, gh, writer, toCliJson };
}

function setupPendingManual(extra = {}) {
  const lead = `${device}::lead-99`;
  const charter = JSON.stringify({
    schema: 'approve-exec/charter@1',
    merge: { auto_request: true, bases: ['main'] },
    conflict: { same_file: 'serial' },
    prereview: 'feature',
    early_start: false,
    max_parallel: 4,
    manual_test: '用户',
    acceptor_session: address,
    lead_session: lead,
    user_words: '批准执行 10',
  });
  const f = makeFixture({
    ...extra,
    comments: [note(1, `<!-- approve-exec:charter v1 ${charter} -->`), ...(extra.comments ?? [])],
  });
  const inspected = inspect(f.gh, root);
  const scInput = inspected.sc.map((item) => (
    item.manual
      ? { id: item.id, result: '人工手测', evidence: '需真机看画面确认' }
      : { id: item.id, result: '通过', evidence: 'node --test exit 0' }
  ));
  const applied = apply(f.gh, root, withCloseout({ revision: inspected.revision, sc: scInput }), f.writer);
  assert.equal(applied.result, '待人工手测');
  assert.equal(applied.state, 'open');
  f.calls.length = 0;
  return { f, applied, lead };
}

test('SC1 核对函数拒绝「已勾的项不在通过列表」与「没勾的项不在待手测列表」', () => {
  const scope = {
    heading: '整体验收',
    items: [
      { id: 'SC1', text: 'SC1 单测通过。验证：unit' },
      { id: 'SC2', text: 'SC2 真机确认画面。验证：cindy-mac' },
      { id: 'SC3', text: 'SC3 静态检查。验证：static' },
    ],
  };
  const verdictBody = [
    '[BUILD] 总 issue 验收 · 第 1 次：待人工手测',
    '- SC1 通过：node --test exit 0',
    '- SC2 人工手测：待真机确认',
    '- SC3 通过（自动化证据；来源：CI）：exit 0',
    '',
    '<!-- build-accept v1 aaaa bbbb -->',
  ].join('\n');

  // 正常情况通过
  const validBody = [
    '## 整体验收',
    '- [x] SC1 单测通过。验证：unit',
    '- [ ] SC2 真机确认画面。验证：cindy-mac',
    '- [x] SC3 静态检查。验证：static',
  ].join('\n');
  const ok = verifyWaiveCheckboxes(validBody, scope, verdictBody);
  assert.deepEqual(ok.passedItems.map((i) => i.id), ['SC1', 'SC3']);
  assert.deepEqual(ok.manualItems.map((i) => i.id), ['SC2']);

  // 反例 1：待手测的 SC2 被误勾了（已勾的项不在 BUILD 通过列表里）
  const badCheckedBody = validBody.replace('- [ ] SC2', '- [x] SC2');
  assert.throws(
    () => verifyWaiveCheckboxes(badCheckedBody, scope, verdictBody),
    /已勾的验收项不在 BUILD 最新验收的通过列表里：SC2/,
  );

  // 反例 2：已通过的 SC1 没勾（没勾的项不在待手测列表里）
  const badUncheckedBody = validBody.replace('- [x] SC1', '- [ ] SC1');
  assert.throws(
    () => verifyWaiveCheckboxes(badUncheckedBody, scope, verdictBody),
    /未勾的验收项不在 BUILD 最新验收的待手测列表里：SC1/,
  );

  // 反例 3：验收评论里有不通过项
  const failedVerdict = verdictBody.replace('- SC3 通过（自动化证据；来源：CI）：exit 0', '- SC3 不通过：失败');
  assert.throws(
    () => verifyWaiveCheckboxes(validBody, scope, failedVerdict),
    /仍有不通过项：SC3/,
  );

  // 反例 4：验收评论里缺少 SC3
  const missingVerdict = [
    '[BUILD] 总 issue 验收 · 第 1 次：待人工手测',
    '- SC1 通过：ok',
    '- SC2 人工手测：wait',
  ].join('\n');
  assert.throws(
    () => verifyWaiveCheckboxes(validBody, scope, missingVerdict),
    /缺少验收项：SC3/,
  );
});

test('SC1 waiveManual 和 CLI 在勾选与 BUILD 验收不一致时退出码非 0、不写评论、不关闭', () => {
  const dir = mkdtempSync(join(tmpdir(), 'build-accept-waive-'));
  try {
    // 场景 A：把待手测的 SC2 误勾为 [x]
    {
      const { f } = setupPendingManual();
      f.issue.body = f.issue.body.replace('- [ ] SC2', '- [x] SC2');
      assert.throws(
        () => waiveManual(f.gh, root, { writer: f.writer, now }),
        /已勾的验收项不在 BUILD 最新验收的通过列表里：SC2/,
      );
      assert.deepEqual(writes(f.calls), []);
      assert.equal(f.issue.state, 'open');

      const fixturePath = join(dir, 'bad-checked.json');
      writeFileSync(fixturePath, JSON.stringify(f.toCliJson()));
      const res = spawnSync(
        process.execPath,
        [acceptScript, root, '--apply', '--waive-manual', '--gh-fixture', fixturePath],
        { encoding: 'utf8', env: { APPROVE_EXEC_STATE_DIR: acceptScript } },
      );
      assert.notEqual(res.status, 0);
      assert.equal(res.stdout, '');
      assert.match(res.stderr, /已勾的验收项不在 BUILD 最新验收的通过列表里：SC2/);
    }

    // 场景 B：把已通过的 SC1 取消勾选为 [ ]
    {
      const { f } = setupPendingManual();
      f.issue.body = f.issue.body.replace('- [x] SC1', '- [ ] SC1');
      assert.throws(
        () => waiveManual(f.gh, root, { writer: f.writer, now }),
        /未勾的验收项不在 BUILD 最新验收的待手测列表里：SC1/,
      );
      assert.deepEqual(writes(f.calls), []);
      assert.equal(f.issue.state, 'open');

      const fixturePath = join(dir, 'bad-unchecked.json');
      writeFileSync(fixturePath, JSON.stringify(f.toCliJson()));
      const res = spawnSync(
        process.execPath,
        [acceptScript, root, '--apply', '--waive-manual', '--gh-fixture', fixturePath],
        { encoding: 'utf8', env: { APPROVE_EXEC_STATE_DIR: acceptScript } },
      );
      assert.notEqual(res.status, 0);
      assert.equal(res.stdout, '');
      assert.match(res.stderr, /未勾的验收项不在 BUILD 最新验收的待手测列表里：SC1/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SC2/SC3 核对通过时只发一条评论并以 completed 关闭，正文逐字节不变且评论含必需四要素', () => {
  const { f, applied, lead } = setupPendingManual();
  const bodyBefore = f.issue.body;
  const commentCountBefore = f.comments.length;

  const out = waiveManual(f.gh, root, {
    writer: f.writer,
    decision: '旧仓停更，用户决定免做真机手测直接关闭',
    now: '2026-12-11T08:00:00Z',
  });

  // SC2：只发一条评论并以 completed 关闭，不修改正文、不传 body 字段
  const writeCalls = writes(f.calls);
  assert.deepEqual(writeCalls.map(([method]) => method), ['POST', 'PATCH']);
  assert.equal(writeCalls[0][1], `${rootPath}/comments`);
  assert.equal(writeCalls[1][1], rootPath);
  assert.deepEqual(writeCalls[1][2], { state: 'closed', state_reason: 'completed' });
  assert.equal('body' in writeCalls[1][2], false);
  assert.equal(f.issue.body, bodyBefore);
  assert.equal(f.issue.state, 'closed');
  assert.equal(f.issue.state_reason, 'completed');
  assert.equal(f.comments.length, commentCountBefore + 1);
  assert.equal(out.state, 'closed');
  assert.deepEqual(out.lead_cleanup, {
    lead_session: lead,
    unpin_first: true,
    archive_after_unpin: true,
  });

  // SC3：评论包含免测关闭、BUILD 最新验收评论链接、未验证项逐条原文、已验证项清单及用户决定
  const posted = writeCalls[0][2].body;
  assert.match(posted, /^免测关闭（2026-12-11 用户决定）/);
  assert.ok(posted.includes(applied.comment_url), '应包含 BUILD 最新验收评论链接');
  assert.ok(posted.includes('旧仓停更，用户决定免做真机手测直接关闭'), '应包含用户决定');
  assert.ok(posted.includes('- SC2 在 Mac 真机打开画布并拖动无卡顿（证据：看画面）。验证：cindy-mac'), '未验证项 SC2 须逐条原文');
  assert.ok(posted.includes('- SC3 在 Windows 真机确认弹窗样式（证据：看画面）。验证：cindy-windows'), '未验证项 SC3 须逐条原文');
  assert.ok(posted.includes('- SC1 读取结果无报错。验证：unit'), '已验证项 SC1 须列出');
  assert.ok(posted.includes('- SC4 自动化构建检查全绿。验证：static'), '已验证项 SC4 须列出');

  // 免测关闭评论不污染 history().verdicts
  const { verdicts } = history(f.comments);
  assert.equal(verdicts.length, 1);
  assert.equal(verdicts[0].result, '待人工手测');

  // 已免测关闭后重试幂等：不再写 GitHub
  f.calls.length = 0;
  const retryOut = waiveManual(f.gh, root, { writer: f.writer, now });
  assert.equal(retryOut.state, 'closed');
  assert.equal(retryOut.comment_url, out.comment_url);
  assert.deepEqual(writes(f.calls), []);
});

test('免测评论写入后若 PATCH 失败，重跑复用已有评论且只补发 PATCH 关闭', () => {
  const { f } = setupPendingManual();
  let failPatch = true;
  const flakyWriter = (owner) => {
    const inner = f.writer(owner);
    return (method, path, data) => {
      if (method === 'PATCH' && failPatch) throw new Error('模拟网络中断');
      return inner(method, path, data);
    };
  };
  assert.throws(() => waiveManual(f.gh, root, { writer: flakyWriter, now }), /模拟网络中断/);
  assert.equal(f.issue.state, 'open');
  const postedCount = f.comments.length;

  f.calls.length = 0;
  failPatch = false;
  const out = waiveManual(f.gh, root, { writer: flakyWriter, now });
  assert.equal(out.state, 'closed');
  assert.equal(f.comments.length, postedCount);
  assert.deepEqual(writes(f.calls).map(([m]) => m), ['PATCH']);
  assert.deepEqual(writes(f.calls)[0][2], { state: 'closed', state_reason: 'completed' });
});

test('全部验收项都是待手测项时，已验证项清单输出「无」且正常免测关闭', () => {
  const { f } = setupPendingManual({
    bodyLines: [
      '## 整体验收',
      '- [ ] SC1 付费接口实测。验证：paid',
      '## 子 issue',
      '- [ ] xindong/example#11',
      '',
    ],
  });
  const bodyBefore = f.issue.body;
  const out = waiveManual(f.gh, root, { writer: f.writer, now });
  assert.equal(out.state, 'closed');
  assert.equal(f.issue.body, bodyBefore);
  const posted = writes(f.calls)[0][2].body;
  assert.ok(posted.includes('未验证项（保持不打勾）：\n- SC1 付费接口实测。验证：paid'));
  assert.ok(posted.includes('已验证项（已打勾）：\n- 无'));
});

test('CLI 参数解析与互斥约束：--waive-manual 只能和 --apply 一起用，SKILL.md 文档同步', () => {
  // 合法组合
  assert.equal(parseAcceptCliArgs([root, '--apply', '--waive-manual']).mode, 'waive');
  assert.equal(parseAcceptCliArgs([root, '--waive-manual', '--apply']).mode, 'waive');
  assert.equal(parseAcceptCliArgs(['--apply', '--waive-manual', root]).mode, 'waive');
  assert.deepEqual(
    parseAcceptCliArgs([root, '--apply', '--waive-manual', '--decision', '用户决定免测']).decision,
    '用户决定免测',
  );

  // 非法组合均在 CLI 退出码 2
  for (const [args, pattern] of [
    [['--waive-manual'], /--waive-manual 只能和 --apply 一起用/],
    [['--apply=result.json', '--waive-manual'], /--waive-manual 不接受结果文件/],
    [['--apply', 'result.json', '--waive-manual'], /用法：accept\.mjs/],
    [['--apply', '--waive-manual', '--manual-confirmed'], /用法：accept\.mjs/],
    [['--apply', '--waive-manual', '--pr', 'xindong/example#12'], /用法：accept\.mjs/],
    [['--apply', '--waive-manual', '--decision', '  '], /--decision \/ --reason 需要非空说明/],
    [['--decision', '理由'], /只能和 --apply --waive-manual 一起用/],
    [['--apply', '--waive-manual', '--gh-fixture', ''], /--gh-fixture 需要非空的夹具文件路径/],
    [['--apply', '--waive-manual', '--now', 'not-a-date'], /--now 必须是合法时间/],
    [['--now', '2026-12-11T00:00:00Z'], /--now 只能和 --apply --waive-manual 一起用/],
    [['--gh-fixture', '   '], /--gh-fixture 需要非空的夹具文件路径/],
  ]) {
    const res = spawnSync(process.execPath, [acceptScript, root, ...args], {
      encoding: 'utf8',
      env: { APPROVE_EXEC_STATE_DIR: acceptScript },
    });
    assert.equal(res.status, 2, `${args.join(' ')} -> ${res.stderr}`);
    assert.equal(res.stdout, '');
    assert.match(res.stderr, pattern);
  }

  // 预审 P1 回归：evidence_source 含中文括号（...）的真机自动化证据行不能截断后续待手测 SC
  {
    const f = makeFixture({
      bodyLines: [
        '## 整体验收',
        '- [ ] SC1 单测通过。验证：unit',
        '- [ ] SC2 Windows 装配自检。验证：cindy-windows',
        '- [ ] SC3 Mac 真机画面确认（证据：看画面）。验证：cindy-mac',
        '## 子 issue',
        '- [ ] xindong/example#11',
        '',
      ],
    });
    const inspected = inspect(f.gh, root);
    const applied = apply(f.gh, root, withCloseout({
      revision: inspected.revision,
      sc: [
        { id: 'SC1', result: '通过', evidence: 'node --test exit 0' },
        {
          id: 'SC2',
          result: '通过',
          evidence_kind: 'auto',
          evidence_source: 'PR #151 local-review e2e（G6）与 M3 MAX / M4 PRO 连 PC 20/20 日志',
          evidence: '20/20 pass',
        },
        { id: 'SC3', result: '人工手测', evidence: '需真机看画面确认' },
      ],
    }), f.writer);
    assert.equal(applied.result, '待人工手测');
    f.calls.length = 0;

    const bodyBefore = f.issue.body;
    const out = waiveManual(f.gh, root, { writer: f.writer, now });
    assert.equal(out.state, 'closed');
    assert.equal(f.issue.body, bodyBefore);
    assert.deepEqual(out.passed.map((i) => i.id), ['SC1', 'SC2']);
    assert.deepEqual(out.waived.map((i) => i.id), ['SC3']);
    const posted = writes(f.calls)[0][2].body;
    assert.ok(posted.includes('- SC3 Mac 真机画面确认（证据：看画面）。验证：cindy-mac'));
    assert.ok(posted.includes('- SC2 Windows 装配自检。验证：cindy-windows'));
  }

  // 解析辅助边界：忽略代码块和 HTML 注释中的假勾选
  const parsed = readAcceptanceCheckboxes([
    '## 整体验收',
    '<!-- - [x] SC99 注释里的 -->',
    '```md',
    '- [x] SC98 代码块里的',
    '```',
    '- [x] SC1 真实通过项。验证：unit',
    '- [ ] SC2 真实手测项。验证：cindy-mac',
    '## 子 issue',
    '- [ ] SC3 不是验收段的',
  ].join('\n'));
  assert.deepEqual(parsed.items.map(({ id, checked }) => [id, checked]), [['SC1', true], ['SC2', false]]);
  const verdict = parseVerdictResults('[BUILD] 总 issue 验收 · 第 1 次：待人工手测\n- SC1 通过：ok\n- SC2 人工手测：wait\n\n<!-- build-accept v1 a b -->');
  assert.deepEqual([...verdict.passed], ['SC1']);
  assert.deepEqual([...verdict.manual], ['SC2']);

  // SKILL.md 同步包含免测关闭和手测每日汇总说明
  const skill = readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8');
  assert.ok(skill.includes('--apply --waive-manual'));
  assert.ok(skill.includes('manual-digest.mjs'));
});

test('正式单审 P1 回归：--gh-fixture 在写入模式下全离线隔离，绝不触发 appWriter 令牌签发或真实 GitHub 写入', () => {
  const dir = mkdtempSync(join(tmpdir(), 'build-accept-fixture-isolated-'));
  try {
    // 严格离线隔离环境：临时 HOME、无凭证、PATH 为空、APPROVE_EXEC_STATE_DIR 指向不可建目录的普通文件
    const isolatedEnv = {
      HOME: dir,
      PATH: '',
      APPROVE_EXEC_STATE_DIR: acceptScript,
    };

    // 1) --apply --waive-manual --gh-fixture 完整成功闭环（含幂等重跑）
    {
      const { f, applied } = setupPendingManual();
      const bodyBefore = f.issue.body;
      const commentCountBefore = f.comments.length;
      const fixturePath = join(dir, 'waive-ok.json');
      writeFileSync(fixturePath, JSON.stringify(f.toCliJson()));

      const res = spawnSync(
        process.execPath,
        [
          acceptScript,
          root,
          '--apply',
          '--waive-manual',
          '--decision',
          '离线夹具测试免测关闭',
          '--now',
          '2026-12-11T08:00:00Z',
          '--gh-fixture',
          fixturePath,
        ],
        { encoding: 'utf8', env: isolatedEnv },
      );
      assert.equal(res.status, 0, res.stderr);
      const out = JSON.parse(res.stdout);
      assert.equal(out.state, 'closed');
      assert.equal(out.verdict_url, applied.comment_url);

      const saved = JSON.parse(readFileSync(fixturePath, 'utf8'));
      const savedIssue = saved[`api ${rootPath}`];
      const savedComments = saved[`api ${rootPath}/comments?per_page=100&page=1`];
      assert.equal(savedIssue.state, 'closed');
      assert.equal(savedIssue.state_reason, 'completed');
      assert.equal(savedIssue.body, bodyBefore, '正文必须逐字节不变');
      assert.equal(savedComments.length, commentCountBefore + 1);
      const posted = savedComments.at(-1);
      assert.equal(posted.user.login, 'praisebuild[bot]');
      assert.match(posted.body, /^免测关闭（2026-12-11 用户决定）/);
      assert.ok(posted.body.includes('离线夹具测试免测关闭'));
      assert.ok(posted.body.includes(applied.comment_url));

      // 幂等重跑：仍返回 exit 0、不重复发评论
      const retry = spawnSync(
        process.execPath,
        [acceptScript, root, '--apply', '--waive-manual', '--gh-fixture', fixturePath],
        { encoding: 'utf8', env: isolatedEnv },
      );
      assert.equal(retry.status, 0, retry.stderr);
      const savedAfterRetry = JSON.parse(readFileSync(fixturePath, 'utf8'));
      assert.equal(
        savedAfterRetry[`api ${rootPath}/comments?per_page=100&page=1`].length,
        commentCountBefore + 1,
      );
    }

    // 2) --apply <result.json> --gh-fixture 与 --manual-confirmed --gh-fixture 均全离线写本地夹具
    {
      const f = makeFixture();
      const fixturePath = join(dir, 'apply-and-confirm.json');
      writeFileSync(fixturePath, JSON.stringify(f.toCliJson()));
      const inspected = inspect(f.gh, root);
      const resultPath = join(dir, 'result.json');
      writeFileSync(resultPath, JSON.stringify(withCloseout({
        revision: inspected.revision,
        sc: inspected.sc.map((item) => (
          item.manual
            ? { id: item.id, result: '人工手测', evidence: '真机待测' }
            : { id: item.id, result: '通过', evidence: 'node --test exit 0' }
        )),
      })));

      const applyRes = spawnSync(
        process.execPath,
        [acceptScript, root, '--apply', resultPath, '--gh-fixture', fixturePath],
        { encoding: 'utf8', env: isolatedEnv },
      );
      assert.equal(applyRes.status, 0, applyRes.stderr);
      const applyOut = JSON.parse(applyRes.stdout);
      assert.equal(applyOut.result, '待人工手测');
      assert.equal(applyOut.state, 'open');

      const afterApply = JSON.parse(readFileSync(fixturePath, 'utf8'));
      assert.match(afterApply[`api ${rootPath}`].body, /\[x\] SC1/);
      assert.match(afterApply[`api ${rootPath}`].body, /\[ \] SC2/);

      const confirmRes = spawnSync(
        process.execPath,
        [acceptScript, root, '--manual-confirmed', '--gh-fixture', fixturePath],
        { encoding: 'utf8', env: isolatedEnv },
      );
      assert.equal(confirmRes.status, 0, confirmRes.stderr);
      const confirmOut = JSON.parse(confirmRes.stdout);
      assert.equal(confirmOut.state, 'closed');

      const afterConfirm = JSON.parse(readFileSync(fixturePath, 'utf8'));
      assert.equal(afterConfirm[`api ${rootPath}`].state, 'closed');
      assert.equal(afterConfirm[`api ${rootPath}`].state_reason, 'completed');
      assert.match(afterConfirm[`api ${rootPath}`].body, /\[x\] SC2/);
      assert.match(afterConfirm[`api ${rootPath}`].body, /\[x\] SC3/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('手测确认和免测均保留图组汇总和后台观察', async () => {
  const { confirmManual } = await import('../scripts/accept.mjs');
  for (const waive of [true, false]) {
    const { f } = setupPendingManual();
    const comment = f.comments.at(-1);
    comment.body = comment.body.replace(/^- SC1 通过：.*$/m,
      '- SC1 通过：Opus 5.6 与 Muse 逐图通过，图组 ' + 'b'.repeat(64) + '。后台观察（仅异常通知）检查下次');
    const result = waive ? waiveManual(f.gh, root, { writer: f.writer, now }) : confirmManual(f.gh, root, f.writer);
    assert.equal(result.visual_summary, true);
    assert.deepEqual(result.background_observations, [{ id: 'SC1', observe: '检查下次' }]);
  }
});
