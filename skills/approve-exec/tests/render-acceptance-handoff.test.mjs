// render-acceptance-handoff.mjs：总 issue 交接评论（PraiseZhu/approve-exec#79 SC4）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CLOSEOUT_STEPS,
  HANDOFF_SECTIONS,
  LOCAL_PATH_RE,
  handoffFirstLine,
  postHandoff,
  preflightHandoff,
  renderAcceptanceHandoff,
  rootScs,
  validateResult,
} from '../scripts/render-acceptance-handoff.mjs';
import { write } from '../scripts/charter.mjs';
import { closeoutProblems as acceptCloseoutProblems } from '../../build-accept/scripts/accept.mjs';

const ROOT_BODY = [
  '## 整体验收',
  '',
  '<!-- 整体验收也用 SC<n> 编号 -->',
  '- [ ] SC1 真实运行里 owner 不找 lead。验证：github-live',
  '- [x] **SC2** 交接后 BUILD 才开轮。验证：github-live',
  '- [ ] SC3 两仓测试全绿。验证：static',
].join('\n');
const SCS = rootScs(ROOT_BODY);
const LEDGER = { root: { ref: 'acme/app#10' }, run_id: '12345678-aaaa-4bbb-8ccc-1234567890ab' };
const CHECK = {
  rows: [
    { ref: 'acme/app#11', state: 'archived', pr: 5, lane: 'personal', accepted_head: 'a'.repeat(40), current_head: 'a'.repeat(40), merged: true, head_moved: false, pushed_after_ready: false },
    { ref: 'acme/app#12', state: 'archived', pr: 6, lane: 'gated-handoff', accepted_head: 'b'.repeat(40), current_head: 'd'.repeat(40), merged: false, head_moved: true, pushed_after_ready: true },
    { ref: 'acme/app#13', state: 'closed', pr: null },
  ],
};
const RESULT = {
  conclusion: 'lead 判总 issue 通过：2 个子 PR 都已 Ready、CI 全绿。',
  sc: [
    { id: 'SC1', result: '人工手测', evidence: '亲见 2 个 owner 会话没给 lead 发消息', hint: '仍标人工手测' },
    { id: 'SC2', result: '人工手测', evidence: '交接评论先于 BUILD 第 1 轮' },
    { id: 'SC3', result: '通过', evidence: '集成预览里 node scripts/run-tests.mjs → all pass', hint: '合并后在 main 上重跑' },
  ],
  focus: ['#12 合并前盯梢又推了提交', 'cleanup 附近两个 PR 都动过'],
  not_verified: ['SC1 的跨机运行'],
  post_launch: ['三台 git pull 后 selfcheck --live'],
  scope: ['所有 PR 只碰 scripts/ 与 tests/：是'],
};

test('#79 SC4 rootScs 读总 issue 的 SC 行（含已勾、加粗），HTML 注释里的不算', () => {
  assert.deepEqual(SCS.map((s) => s.id), ['SC1', 'SC2', 'SC3']);
});

test('#79 SC4 交接正文首行固定、七节齐全且顺序固定；子 PR 表有 lead 通过时的 head、当前 head、车道、Ready 后是否还有人推送', () => {
  const body = renderAcceptanceHandoff({ ledger: LEDGER, check: CHECK, result: RESULT, scs: SCS, n: 2, now: '2026-10-30T08:00:00.000Z' });
  const lines = body.split('\n');
  assert.equal(lines[0], '[批准执行] 交接验收 · 第 2 次');
  assert.equal(handoffFirstLine(1), '[批准执行] 交接验收 · 第 1 次');
  assert.equal(lines[1], '总 issue：acme/app#10 · lead 验收：2026-10-30T16:00:00+08:00 · 台账 12345678-aaaa-4bbb-8ccc-1234567890ab');
  const headings = lines.filter((l) => l.startsWith('## ')).map((l) => l.slice(3));
  assert.deepEqual(headings, [...HANDOFF_SECTIONS]);
  assert.ok(lines.includes('| 子 issue | PR | lead 通过时的 head | 当前 head | 车道 | Ready 后还会有人推送吗 |'));
  assert.ok(lines.includes(`| acme/app#11 | #5（已合并） | ${'a'.repeat(40)} | ${'a'.repeat(40)} | personal | 否 |`));
  assert.ok(lines.includes(`| acme/app#12 | #6 | ${'b'.repeat(40)} | ${'d'.repeat(40)}（之后有新提交） | gated-handoff | 会（盯梢按审查意见推） |`));
  assert.ok(lines.includes('| acme/app#13 | — | — | — | — | 计划时已关闭 |'));
  assert.ok(body.includes('#6 在 lead 通过之后又有提交'));
  assert.ok(lines.includes('| SC3 | 通过 | 集成预览里 node scripts/run-tests.mjs → all pass | 合并后在 main 上重跑 |'));
  assert.ok(lines.includes('| SC2 | 人工手测 | 交接评论先于 BUILD 第 1 轮 | — |'));
  assert.ok(lines.includes('| SC | lead 结果 | lead 证据 | 给验收机的提示 |')); // 2026-10-30 既有交接格式。
  const focus = body.split('## 请重点查')[1].split('\n## ')[0];
  assert.deepEqual(focus.split('\n').filter((l) => /^\d+\. /.test(l)), ['1. #12 合并前盯梢又推了提交', '2. cleanup 附近两个 PR 都动过']);
  assert.doesNotMatch(body, LOCAL_PATH_RE);
});

test('#94 SC3 评论发布后生成 BUILD 消息，重试复用原链接，旧章程保持原流程', t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'retry-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const root = 'acme/app#10';
  const path = 'repos/acme/app/issues/10';
  const url = 'https://github.com/acme/app/issues/10#issuecomment-1002';
  const acceptor = `${'b'.repeat(64)}::build-1`;
  const leadSession = `${'a'.repeat(64)}::lead-1`;
  const now = '2026-12-04T08:00:00Z';
  const cleanup = '已核查 M3 MAX / M4 PRO，本 run 无残留自动化（0 条）';
  const comments = [];
  const makeEventComment = (id, payload) => ({
    id,
    user: { login: 'praisebuild[bot]' },
    html_url: `https://github.com/acme/app/issues/${payload.ref.split('#')[1]}#issuecomment-${id}`,
    body: `批准执行 ${payload.type}\n\n<!-- approve-exec:event v1 ${JSON.stringify({ at: now, id: String(id).padStart(16, '0'), ...payload })} -->`,
  });
  const childComments = {
    'repos/acme/app/issues/11/comments?per_page=100&page=1': [
      makeEventComment(101, { type: 'verdict_pass', ref: 'acme/app#11', pr: 5, head: 'a'.repeat(40), note: '审查：通过；e2e：通过' }),
    ],
    'repos/acme/app/issues/12/comments?per_page=100&page=1': [
      makeEventComment(102, { type: 'verdict_pass', ref: 'acme/app#12', pr: 6, head: 'd'.repeat(40), note: '审查：通过；e2e：通过' }),
    ],
  };
  const pulls = {
    'repos/acme/app/pulls/5': { state: 'closed', merged_at: now, head: { sha: 'a'.repeat(40) } },
    'repos/acme/app/pulls/6': { state: 'closed', merged_at: now, head: { sha: 'd'.repeat(40) } },
  };
  const gh = (args) => {
    if (args[1] === `${path}/comments?per_page=100&page=1`) return comments;
    if (args[1] === path) return { body: ROOT_BODY };
    if (Object.hasOwn(childComments, args[1])) return childComments[args[1]];
    if (Object.hasOwn(pulls, args[1])) return pulls[args[1]];
    assert.deepEqual(args.slice(0, 4), ['api', '-X', 'POST', `${path}/comments`]);
    const comment = { id: 1001 + comments.length, user: { login: 'praisebuild[bot]' }, body: args[5].slice('body='.length), html_url: url };
    comments.push(comment);
    return comment;
  };
  const raw = {
    merge: { auto_request: true, bases: ['main'] }, conflict: { same_file: 'serial' }, prereview: 'feature',
    early_start: false, max_parallel: 4, manual_test: '用户', user_words: '批准执行 acme/app#10', lead_session: leadSession,
  };
  const step = (target) => ({ status: 'done', target, source: 'git / schedule_list', checked_at: now });
  const prCloseout = () => ({
    deploy: step('已部署'),
    first_run: step('首轮通过'),
    schedules_deleted: { status: 'not_needed', target: '无本 run 定时任务', source: 'schedule_list', checked_at: now },
    worktree_cleaned: step('工作树已清'),
    archived: step('会话已归档'),
  });
  const fullResult = {
    ...RESULT,
    automation_cleanup: cleanup,
    closeout: {
      residual_schedules: 0,
      prs: { 'acme/app#5': prCloseout(), 'acme/app#6': prCloseout() },
    },
  };
  const check = { rows: [CHECK.rows[0], { ...CHECK.rows[1], merged: true }, CHECK.rows[2]] };
  const input = { stateDir, gh, rootRef: root, round: 2, check, result: fullResult, now };
  write({ gh, rootRef: root, raw });
  assert.deepEqual(postHandoff(input), { ok: true, root });
  assert.equal(comments.length, 1);
  write({ gh, rootRef: root, raw: { ...raw, acceptor_session: acceptor } });
  assert.throws(() => postHandoff({ ...input, result: { ...fullResult, sc: [] } }), /缺总 issue 的 SC1/);
  assert.throws(() => postHandoff({ ...input, check: CHECK }), /还有子 PR 未合入/);
  assert.equal(comments.length, 2);
  assert.deepEqual(postHandoff(input), {
    ok: true, root, comment_url: url, target_session_id: acceptor,
    message: `[批准执行] 交接验收 · 第 2 次 ${root}\n${url}\n自动化删除清单：${cleanup}`,
  });
  assert.equal(comments[2].body.split('\n')[0], '[批准执行] 交接验收 · 第 2 次');
  assert.throws(() => postHandoff(input), /重复/);
  assert.equal(postHandoff({ ...input, now: '2026-12-04T08:31:00Z' }).comment_url, url);
  assert.equal(comments.length, 3);
});

test('#79 SC4 validateResult：缺 SC、多 SC、有「未通过」、缺证据、结论为空都报出来；合格时为空', () => {
  assert.deepEqual(validateResult({ result: RESULT, scs: SCS }), []);
  const p = (over) => validateResult({ result: { ...RESULT, ...over }, scs: SCS }).join('；');
  assert.match(p({ sc: RESULT.sc.slice(1) }), /缺总 issue 的 SC1/);
  assert.match(p({ sc: [...RESULT.sc, { id: 'SC9', result: '通过', evidence: 'x' }] }), /总 issue 没有 SC9/);
  assert.match(p({ sc: RESULT.sc.map((r) => (r.id === 'SC3' ? { ...r, result: '未通过' } : r)) }), /SC3 未通过：总 issue 没验过就补子 issue，不交接/);
  assert.match(p({ sc: RESULT.sc.map((r) => (r.id === 'SC3' ? { ...r, evidence: ' ' } : r)) }), /SC3 缺 evidence/);
  assert.match(p({ conclusion: '' }), /缺 conclusion/);
  assert.match(p({ focus: 'x' }), /focus 必须是字符串数组/);
});

test('#79 SC4 本机绝对路径识别：独立出现的 /Users/、/home/、/tmp/、/private/、C:\\ 与 C:/；仓内相对路径和 URL 里的路径不算（review-pr82）', () => {
  for (const s of ['/Users/x/a', '在 /home/u/b 里', '/tmp/x', '/private/var/y', 'C:\\work', 'C:/work/repo', '（/tmp/a）', '`/Users/x`']) assert.match(s, LOCAL_PATH_RE, s);
  for (const s of ['scripts/internal-check.mjs', 'https://github.com/acme/app/pull/5', 'https://x.com/tmp/a', 'https://a.b/home/c', '.worktrees/approve-exec-preview-1', 'SC1:/x']) {
    assert.doesNotMatch(s, LOCAL_PATH_RE, s);
  }
});

// #252 SC2/SC3/SC4：交接前只读自检、GitHub 读取失败 fail-closed、退回后重交。
const SCRIPT_PATH = fileURLToPath(new URL('../scripts/render-acceptance-handoff.mjs', import.meta.url));
const NOW_252 = '2026-12-16T04:00:00Z';
const LEAD_252 = `${'a'.repeat(64)}::lead-252`;
const BUILD_252 = `${'b'.repeat(64)}::build-252`;
const HEAD_252 = 'e'.repeat(40);
const OTHER_HEAD_252 = 'f'.repeat(40);

function makeEventComment252(id, payload) {
  const [repo, num] = payload.ref.split('#');
  return {
    id,
    user: { login: 'praisebuild[bot]' },
    html_url: `https://github.com/${repo}/issues/${num}#issuecomment-${id}`,
    body: `批准执行 ${payload.type}\n\n<!-- approve-exec:event v1 ${JSON.stringify({ at: NOW_252, id: String(id).padStart(16, '0'), ...payload })} -->`,
  };
}

function makeStep252(target) {
  return { status: 'done', target, source: 'git / schedule_list', checked_at: NOW_252 };
}

function makeCloseout252(prRef = 'acme/app#5', overrides = {}) {
  const entry = Object.fromEntries(Object.keys(CLOSEOUT_STEPS).map((k) => [k, makeStep252(`${k} 完成`)]));
  entry.schedules_deleted = { ...makeStep252('本 run 定时任务'), items: [{ id: 'sched-1', owner: LEAD_252 }] };
  return {
    residual_schedules: 0,
    prs: { [prRef]: { ...entry, ...overrides } },
  };
}

function makeFixture252(opts = {}) {
  const {
    mode = 'lead',
    root = 'acme/app#10',
    child = 'acme/app#11',
    pr = 5,
    head = HEAD_252,
    childEvents = null,
    extraRootComments = [],
  } = opts;
  const [repo, rootNum] = root.split('#');
  const [, childNum] = child.split('#');
  const prRef = `${repo}#${pr}`;
  const resolvedCloseout = Object.hasOwn(opts, 'closeout') ? opts.closeout : makeCloseout252(prRef);
  const automationCleanup = Object.hasOwn(opts, 'automationCleanup')
    ? opts.automationCleanup
    : '已核查 M3 MAX / M4 PRO，本 run 无残留自动化（0 条）';
  const charterObj = {
    schema: 'approve-exec/charter@1',
    ...(mode === 'direct' ? { mode: 'direct' } : {}),
    merge: { auto_request: true, bases: ['main'] },
    conflict: { same_file: 'serial' },
    prereview: 'feature',
    early_start: false,
    max_parallel: 4,
    manual_test: '用户',
    user_words: `批准执行 ${root}`,
    lead_session: LEAD_252,
    acceptor_session: BUILD_252,
  };
  const charterComment = {
    id: 1,
    user: { login: 'praisebuild[bot]' },
    html_url: `https://github.com/${repo}/issues/${rootNum}#issuecomment-1`,
    body: `批准执行章程：2026-12-16\n\n<!-- approve-exec:charter v1 ${JSON.stringify(charterObj)} -->`,
  };
  const defaultEvents = mode === 'direct'
    ? [makeEventComment252(2, { type: 'prereview', ref: root, pr, head, note: '审查：通过；e2e：通过' })]
    : [makeEventComment252(2, { type: 'verdict_pass', ref: child, pr, head, note: '审查：通过；e2e：通过' })];
  const resolvedEvents = childEvents ?? defaultEvents;
  const fixture = {
    'api user': { login: 'praisebuild[bot]' },
    [`api repos/${repo}/issues/${rootNum}`]: { body: ROOT_BODY, state: 'open' },
    [`api repos/${repo}/issues/${rootNum}/comments?per_page=100&page=1`]: [
      charterComment,
      ...(mode === 'direct' ? resolvedEvents : []),
      ...extraRootComments,
    ],
    [`api repos/${repo}/pulls/${pr}`]: { state: 'closed', merged_at: NOW_252, head: { sha: head } },
  };
  if (mode !== 'direct') {
    fixture[`api repos/${repo}/issues/${childNum}/comments?per_page=100&page=1`] = resolvedEvents;
  }
  const itemRef = mode === 'direct' ? root : child;
  const payload = {
    check: {
      rows: [
        { ref: itemRef, state: 'archived', pr, lane: mode, accepted_head: head, current_head: head, merged: true, head_moved: false, pushed_after_ready: false },
      ],
    },
    result: {
      ...RESULT,
      ...(automationCleanup !== undefined ? { automation_cleanup: automationCleanup } : {}),
      ...(resolvedCloseout !== undefined ? { closeout: resolvedCloseout } : {}),
    },
  };
  return { fixture, payload, root, prRef };
}

function runPostCli(fixture, payload, { root = 'acme/app#10', round = '1', stateDir, extraArgs = [] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'handoff-252-'));
  try {
    const fixturePath = join(dir, 'gh.json');
    const jsonPath = join(dir, 'handoff.json');
    writeFileSync(fixturePath, JSON.stringify(fixture));
    writeFileSync(jsonPath, JSON.stringify(payload));
    const res = spawnSync(
      process.execPath,
      [SCRIPT_PATH, 'post', '--root', root, '--round', String(round), '--json', jsonPath, '--gh-fixture', fixturePath, ...extraArgs],
      { encoding: 'utf8', env: { ...process.env, APPROVE_EXEC_STATE_DIR: stateDir ?? dir } },
    );
    return { ...res, fixtureAfter: JSON.parse(readFileSync(fixturePath, 'utf8')) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('#252 SC2：render-acceptance-handoff.mjs post 只读自检拦下各类缺项，全齐时照常发布', () => {
  // 0) 全齐（lead 与 direct 两种模式）照常发布
  for (const mode of ['lead', 'direct']) {
    const { fixture, payload, root } = makeFixture252({ mode });
    const res = runPostCli(fixture, payload, { root, round: 1 });
    assert.equal(res.status, 0, `${mode}: ${res.stderr}`);
    const out = JSON.parse(res.stdout);
    assert.equal(out.ok, true);
    assert.match(out.message, /^\[批准执行\] 交接验收 · 第 1 次 acme\/app#10\nhttps:\/\/github\.com\/acme\/app\/issues\/10(?:\/comments)?#issuecomment-\d+\n自动化删除清单：/);
  }

  // 辅助断言：命中缺项时非 0、列出缺项、不发评论（不写 fixture）、不输出 message
  const assertRejected = (name, { fixture, payload, root = 'acme/app#10' }, pattern) => {
    const writes = [];
    const responses = Object.fromEntries(Object.entries(fixture).map(([k, v]) => [k.replace(/^api /, ''), v]));
    const gh = (args) => {
      if (args.includes('-X')) {
        writes.push(args);
        throw new Error('自检不通过时绝不应写 GitHub');
      }
      assert.ok(Object.hasOwn(responses, args[1]), `${name}: unexpected ${args[1]}`);
      return structuredClone(responses[args[1]]);
    };
    assert.throws(
      () => postHandoff({ gh, rootRef: root, round: 1, check: payload.check, result: payload.result, now: NOW_252 }),
      pattern,
      name,
    );
    assert.deepEqual(writes, [], `${name}: 绝不能产生写请求`);

    const cli = runPostCli(fixture, payload, { root, round: 1 });
    assert.notEqual(cli.status, 0, `${name}: CLI 应返回非 0`);
    assert.equal(cli.stdout.trim(), '', `${name}: CLI 失败时不得输出 message`);
    assert.match(cli.stderr, pattern, `${name}: stderr 应列出缺项`);
  };

  // 1) lead 模式缺 verdict_pass
  assertRejected('lead 缺 verdict_pass', makeFixture252({ mode: 'lead', childEvents: [] }), /没有 verdict_pass 记录/);

  // 2) direct 模式缺 prereview
  assertRejected('direct 缺 prereview', makeFixture252({ mode: 'direct', childEvents: [] }), /没有 prereview 记录/);

  // 3) 备注缺「审查：通过」或「e2e：通过」
  assertRejected(
    '缺 e2e 通过',
    makeFixture252({
      mode: 'lead',
      childEvents: [makeEventComment252(2, { type: 'verdict_pass', ref: 'acme/app#11', pr: 5, head: HEAD_252, note: '审查：通过' })],
    }),
    /没有审查与 e2e 通过的记录/,
  );
  assertRejected(
    '缺审查通过',
    makeFixture252({
      mode: 'direct',
      childEvents: [makeEventComment252(2, { type: 'prereview', ref: 'acme/app#10', pr: 5, head: HEAD_252, note: 'e2e：通过' })],
    }),
    /没有审查与 e2e 通过的记录/,
  );

  // 4) 合并 head 与最新 verdict_pass head 不一致
  assertRejected(
    'head 不一致',
    makeFixture252({
      mode: 'lead',
      childEvents: [makeEventComment252(2, { type: 'verdict_pass', ref: 'acme/app#11', pr: 5, head: OTHER_HEAD_252, note: '审查：通过；e2e：通过' })],
    }),
    /不等于.*最新 verdict_pass/,
  );

  // 5) result.closeout 缺失及五步逐一缺失
  assertRejected('缺 closeout', makeFixture252({ closeout: undefined }), /缺 closeout/);
  for (const [stepKey, stepLabel] of Object.entries(CLOSEOUT_STEPS)) {
    const c = makeCloseout252('acme/app#5');
    delete c.prs['acme/app#5'][stepKey];
    assertRejected(`缺步骤 ${stepKey}`, makeFixture252({ closeout: c }), new RegExp(`缺「${stepLabel}」`));
  }

  // 6) 任一步缺 target / source / checked_at
  for (const [field, pattern] of [
    ['target', /缺目标对象 target/],
    ['source', /缺来源 source/],
    ['checked_at', /缺查询时间 checked_at/],
  ]) {
    const c = makeCloseout252('acme/app#5');
    delete c.prs['acme/app#5'].deploy[field];
    assertRejected(`缺字段 ${field}`, makeFixture252({ closeout: c }), pattern);
  }

  // 7) 缺自动化删除清单（result.automation_cleanup 缺失或空白）与运行报告缺自动化删除清单
  assertRejected('缺 automation_cleanup', makeFixture252({ automationCleanup: undefined }), /缺自动化删除清单/);
  assertRejected('空白 automation_cleanup', makeFixture252({ automationCleanup: '   ' }), /缺自动化删除清单/);
  assertRejected(
    '运行报告缺自动化删除清单',
    makeFixture252({
      extraRootComments: [{
        id: 50,
        user: { login: 'praisebuild[bot]' },
        html_url: 'https://github.com/acme/app/issues/10#issuecomment-50',
        body: '批准执行运行报告：acme/app#10\n\n- 本 run 会话 ID：lead-252',
      }],
    }),
    /运行报告缺自动化删除清单/,
  );
});

test('#252 SC2：同一组收尾缺项夹具喂给 preflightHandoff 与 accept.mjs closeoutProblems 判出缺项一致', () => {
  const merged = [{ item: 'acme/app#11', ref: 'acme/app#5', head: HEAD_252 }];
  const whitelist = { sessions: new Set([LEAD_252, 'lead-252']), prs: new Set(['acme/app#5']) };

  const cases = [
    ['缺 closeout', undefined],
    ['residual_schedules > 0', { ...makeCloseout252('acme/app#5'), residual_schedules: 2 }],
    ['缺 worktree_cleaned', (() => { const c = makeCloseout252('acme/app#5'); delete c.prs['acme/app#5'].worktree_cleaned; return c; })()],
    ['缺 first_run.source', (() => { const c = makeCloseout252('acme/app#5'); delete c.prs['acme/app#5'].first_run.source; return c; })()],
    ['缺 deploy.target', (() => { const c = makeCloseout252('acme/app#5'); delete c.prs['acme/app#5'].deploy.target; return c; })()],
    ['缺 archived.checked_at', (() => { const c = makeCloseout252('acme/app#5'); c.prs['acme/app#5'].archived.checked_at = 'not-a-date'; return c; })()],
    ['白名单外任务', makeCloseout252('acme/app#5', { schedules_deleted: { ...makeStep252('定时任务'), items: [{ id: 'sched-x', owner: 'stranger-session' }] } })],
  ];

  for (const [label, closeout] of cases) {
    const expected = acceptCloseoutProblems(closeout, merged, whitelist);
    assert.ok(expected.length > 0, `${label}: accept 应判出缺项`);

    const { fixture, payload } = makeFixture252({ closeout });
    const responses = Object.fromEntries(Object.entries(fixture).map(([k, v]) => [k.replace(/^api /, ''), v]));
    const gh = (args) => structuredClone(responses[args[1]]);
    const comments = responses['repos/acme/app/issues/10/comments?per_page=100&page=1'];
    const authors = new Set(['praisezhu', 'praisebuild[bot]']);
    const charter = {
      mode: 'lead',
      lead_session: LEAD_252,
      acceptor_session: BUILD_252,
    };
    const { problems } = preflightHandoff({
      gh,
      root: { repo: 'acme/app', number: 10, ref: 'acme/app#10' },
      comments,
      authors,
      charter,
      check: payload.check,
      result: payload.result,
    });
    assert.deepEqual(problems, expected, `${label}: preflightHandoff 与 accept.mjs 判出的缺项必须一致`);
  }
});

test('#252 SC3：自检遇到 GitHub 读取失败或额度不足时退出码非 0、写明读不到的对象、不发评论', () => {
  const failureCases = [
    ['读总 issue 评论额度不足', 'repos/acme/app/issues/10/comments?per_page=100&page=1', 'HTTP 403 API rate limit exceeded', /读不到总 issue acme\/app#10 评论.*rate limit/],
    ['读总 issue 正文失败', 'repos/acme/app/issues/10', 'gh exit 1: HTTP 502 Bad Gateway', /读不到总 issue acme\/app#10.*502/],
    ['读 PR 详情失败', 'repos/acme/app/pulls/5', 'gh exit 1: API rate limit exceeded', /读不到PR acme\/app#5.*rate limit/],
    ['读子 issue 评论失败', 'repos/acme/app/issues/11/comments?per_page=100&page=1', 'gh exit 1: connection reset', /读不到子 issue acme\/app#11 评论.*connection reset/],
  ];

  for (const [label, failPath, errMsg, pattern] of failureCases) {
    const { fixture, payload, root } = makeFixture252({ mode: 'lead' });
    const responses = Object.fromEntries(Object.entries(fixture).map(([k, v]) => [k.replace(/^api /, ''), v]));
    const writes = [];
    const gh = (args) => {
      if (args.includes('-X')) {
        writes.push(args);
        throw new Error('读取失败时绝不应写 GitHub');
      }
      if (args[1] === failPath) throw new Error(errMsg);
      return structuredClone(responses[args[1]]);
    };
    assert.throws(
      () => postHandoff({ gh, rootRef: root, round: 1, check: payload.check, result: payload.result, now: NOW_252 }),
      pattern,
      label,
    );
    assert.deepEqual(writes, [], `${label}: 读取失败时绝不能发评论`);

    // CLI 夹具缺对应 key 模拟 gh 读取失败
    const brokenFixture = structuredClone(fixture);
    delete brokenFixture[`api ${failPath}`];
    const cli = runPostCli(brokenFixture, payload, { root, round: 1 });
    assert.notEqual(cli.status, 0, `${label}: CLI 应返回非 0`);
    assert.equal(cli.stdout.trim(), '', `${label}: CLI 失败时不得输出 message`);
    assert.match(cli.stderr, /读不到/, `${label}: stderr 应写明读不到的对象`);
  }
});

test('#252 SC4：退回后重交生成的消息首行是 4 种前缀之一，第二行链接指向补证评论或已更新交接评论', () => {
  const existingHandoff = {
    id: 200,
    user: { login: 'praisebuild[bot]' },
    html_url: 'https://github.com/acme/app/issues/10#issuecomment-200',
    body: '[批准执行] 交接验收 · 第 1 次\n旧交接正文',
  };
  const supplementComment = {
    id: 205,
    user: { login: 'praisebuild[bot]' },
    html_url: 'https://github.com/acme/app/issues/10#issuecomment-205',
    body: '补证：已补齐工作树清理输出与收尾清单。',
  };

  // 1) 同轮 --resubmit：PATCH 真实更新已有第 1 次交接评论（取最新一条），返回首行固定前缀 + 已更新交接评论链接
  {
    const olderHandoff = {
      id: 199,
      user: { login: 'praisebuild[bot]' },
      html_url: 'https://github.com/acme/app/issues/10#issuecomment-199',
      body: '[批准执行] 交接验收 · 第 1 次\n更早的旧交接正文',
    };
    const { fixture, payload, root } = makeFixture252({
      mode: 'lead',
      extraRootComments: [olderHandoff, existingHandoff],
    });
    const res = runPostCli(fixture, payload, { root, round: 1, extraArgs: ['--resubmit'] });
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    const lines = out.message.split('\n');
    assert.equal(lines[0], '[批准执行] 交接验收 · 第 1 次 acme/app#10');
    assert.equal(lines[1], existingHandoff.html_url);
    assert.match(lines[2], /^自动化删除清单：/);
    const afterComments = res.fixtureAfter['api repos/acme/app/issues/10/comments?per_page=100&page=1'];
    const patched = afterComments.find((c) => c.id === existingHandoff.id);
    assert.ok(patched, '应保留原评论条目');
    assert.notEqual(patched.body, existingHandoff.body, '--resubmit 必须真正 PATCH 更新已有交接评论正文');
    assert.match(patched.body, /<!-- approve-exec:closeout v1 /);
    assert.equal(afterComments.find((c) => c.id === olderHandoff.id).body, olderHandoff.body, '仅更新同轮最新交接评论');
  }

  // 2) 同轮 --resubmit + --supplement-url：PATCH 更新交接评论并让第二行链接指向补证评论
  {
    const { fixture, payload, root } = makeFixture252({
      mode: 'direct',
      extraRootComments: [existingHandoff, supplementComment],
    });
    const res = runPostCli(fixture, payload, {
      root,
      round: 1,
      extraArgs: ['--resubmit', '--supplement-url', supplementComment.html_url],
    });
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    const lines = out.message.split('\n');
    assert.equal(lines[0], '[批准执行] 交接验收 · 第 1 次 acme/app#10');
    assert.equal(lines[1], supplementComment.html_url);
    assert.equal(out.comment_url, supplementComment.html_url);
    assert.match(lines[2], /^自动化删除清单：/);
    const afterComments = res.fixtureAfter['api repos/acme/app/issues/10/comments?per_page=100&page=1'];
    assert.match(afterComments.find((c) => c.id === existingHandoff.id).body, /<!-- approve-exec:closeout v1 /);
  }

  // 3) 预审回归(P2-1)：existing.id 缺失或非法时 --resubmit 必须 fail-closed 抛错，不静默跳过 PATCH
  for (const badId of [undefined, null, 0, -1, '200']) {
    const { fixture, payload, root } = makeFixture252({
      mode: 'lead',
      extraRootComments: [{ ...existingHandoff, id: badId }],
    });
    const res = runPostCli(fixture, payload, { root, round: 1, extraArgs: ['--resubmit'] });
    assert.notEqual(res.status, 0, `badId=${String(badId)} 应失败`);
    assert.equal(res.stdout.trim(), '');
    assert.match(res.stderr, /缺少有效的评论 id/);
  }

  // 4) 预审回归(P2-2)：CLI 严格拒绝缺值/空串 --supplement-url 与带值 --resubmit，且 postHandoff 拒绝空串 supplementUrl
  {
    const { fixture, payload, root } = makeFixture252({
      mode: 'lead',
      extraRootComments: [existingHandoff],
    });
    for (const [label, extraArgs, pattern] of [
      ['--supplement-url 缺值', ['--supplement-url', '--resubmit'], /--supplement-url 需要非空的评论链接/],
      ['--supplement-url 空串', ['--supplement-url', ''], /--supplement-url 需要非空的评论链接/],
      ['--resubmit 带值', ['--resubmit', 'true'], /--resubmit 是开关参数，不接受值/],
    ]) {
      const cli = runPostCli(fixture, payload, { root, round: 1, extraArgs });
      assert.notEqual(cli.status, 0, `${label}: 应返回非 0`);
      assert.equal(cli.stdout.trim(), '', `${label}: 失败时不得输出 message`);
      assert.match(cli.stderr, pattern, label);
    }
    const responses = Object.fromEntries(Object.entries(fixture).map(([k, v]) => [k.replace(/^api /, ''), v]));
    const gh = (args) => structuredClone(responses[args[1]]);
    assert.throws(
      () => postHandoff({ gh, rootRef: root, round: 1, check: payload.check, result: payload.result, now: NOW_252, supplementUrl: '' }),
      /--supplement-url 必须指向/,
    );
  }

  // 5) 非法 --supplement-url（指向别的 issue 或不存在的评论）拒绝
  {
    const { fixture, payload, root } = makeFixture252({
      mode: 'lead',
      extraRootComments: [existingHandoff],
    });
    const badRepo = runPostCli(fixture, payload, {
      root,
      round: 1,
      extraArgs: ['--resubmit', '--supplement-url', 'https://github.com/acme/other/issues/10#issuecomment-205'],
    });
    assert.notEqual(badRepo.status, 0);
    assert.match(badRepo.stderr, /--supplement-url/);

    const missingId = runPostCli(fixture, payload, {
      root,
      round: 1,
      extraArgs: ['--resubmit', '--supplement-url', 'https://github.com/acme/app/issues/10#issuecomment-999'],
    });
    assert.notEqual(missingId.status, 0);
    assert.match(missingId.stderr, /找不到对应的补证评论/);
  }
});

test('#252 预审回归(P3-4)：新 Mivo 仓 preflightHandoff 认审查机放行 + e2e，审查机检查/事件读失败时 fail-closed', () => {
  const mivoRepo = 'xindong/cindy-mivo-plugin';
  const mivoRoot = `${mivoRepo}#20`;
  const mivoChild = `${mivoRepo}#21`;
  const mivoPrRef = `${mivoRepo}#22`;
  const okRun = { id: 1, name: 'review-pr', head_sha: HEAD_252, status: 'completed', conclusion: 'success', output: { title: '审查通过(standard)' } };
  const okEvents = [
    { id: 1, event: 'labeled', label: { name: 'mivo-review:merge-ready' }, created_at: '2026-12-16T03:55:00Z' },
    { id: 2, event: 'merged', created_at: NOW_252 },
  ];
  const { fixture, payload } = makeFixture252({
    mode: 'lead',
    root: mivoRoot,
    child: mivoChild,
    pr: 22,
    head: HEAD_252,
    childEvents: [
      makeEventComment252(2, { type: 'verdict_pass', ref: mivoChild, pr: 22, head: HEAD_252, note: '' }),
      makeEventComment252(3, { type: 'prereview', ref: mivoChild, pr: 22, head: HEAD_252, note: 'e2e：通过（w1）' }),
    ],
    closeout: makeCloseout252(mivoPrRef),
  });
  fixture[`api repos/${mivoRepo}/pulls/22`] = {
    state: 'closed', merged_at: NOW_252, head: { sha: HEAD_252 }, base: { ref: 'main' }, labels: [],
  };
  fixture[`api repos/${mivoRepo}/commits/${HEAD_252}/check-runs?per_page=100&page=1`] = {
    total_count: 1, check_runs: [okRun],
  };
  fixture[`api repos/${mivoRepo}/issues/22/events?per_page=100&page=1`] = okEvents;

  const okCli = runPostCli(fixture, payload, { root: mivoRoot, round: 1 });
  assert.equal(okCli.status, 0, okCli.stderr);
  assert.equal(JSON.parse(okCli.stdout).ok, true);

  // 审查机事件列表读失败 → fail-closed 不发评论
  const noEvents = structuredClone(fixture);
  delete noEvents[`api repos/${mivoRepo}/issues/22/events?per_page=100&page=1`];
  const badCli = runPostCli(noEvents, payload, { root: mivoRoot, round: 1 });
  assert.notEqual(badCli.status, 0);
  assert.equal(badCli.stdout.trim(), '');
  assert.match(badCli.stderr, /读不到 PR #22 的事件列表/);
});

test('#389 同轮双发、补证、重交和新轮次', t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'retry-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const url = 'https://github.com/acme/app/issues/10#issuecomment-205';
  const { fixture, payload } = makeFixture252({ mode: 'lead', extraRootComments: [
    { id: 205, html_url: url, user: { login: 'praisebuild[bot]' }, body: '补证' },
  ] });
  let current = fixture;
  function post(extraArgs, repeated, round = 1) {
    const res = runPostCli(current, payload, { stateDir, round, extraArgs });
    assert.equal(res.status, repeated ? 2 : 0, res.stderr);
    if (repeated) {
      assert.match(res.stderr, /重复/);
      assert.equal(res.stdout, '');
      assert.deepEqual(res.fixtureAfter, current);
    } else {
      assert.ok(JSON.parse(res.stdout).message);
      current = res.fixtureAfter;
    }
  }
  post([], false);
  post([], true);
  post(['--supplement-url', url], false);
  post(['--supplement-url', url], true);
  payload.result.conclusion += '，补齐新证据';
  post(['--resubmit'], false);
  post(['--resubmit'], true);
  post([], false, 2);
});
