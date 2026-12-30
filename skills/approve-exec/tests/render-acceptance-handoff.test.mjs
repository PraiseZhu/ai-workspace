// render-acceptance-handoff.mjs：总 issue 交接评论（PraiseZhu/approve-exec#79 SC4）。
import { installBindings, bindings } from './lead-fixture.mjs';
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
  cleanupMergedRemoteBranches,
  cleanupRemoteBranchesForRoot,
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
  const old = process.env.APPROVE_EXEC_SPECIALTY;
  t.after(() => { if (old === undefined) delete process.env.APPROVE_EXEC_SPECIALTY; else process.env.APPROVE_EXEC_SPECIALTY = old; });
  process.env.APPROVE_EXEC_SPECIALTY = 'workspace';
  comments[2].body += '\n任务索引 ' + 'a'.repeat(64);
  assert.throws(() => postHandoff({ ...input, now: '2026-12-04T09:02:00Z' }), /交接索引已变化/);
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
const buildConfig = { device_ids: bindings, session_ids: { build: 'build-252' } };
installBindings(undefined, buildConfig.session_ids);
const BUILD_252 = bindings['m4-pro'] + '::build-252';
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

function runPostCli(fixture, payload, { root = 'acme/app#10', round = '1', stateDir, localValues, nodeArgs = [], extraArgs = [] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'handoff-252-'));
  try {
    const fixturePath = join(dir, 'gh.json');
    const config = join(dir, 'routing.json');
    writeFileSync(config, JSON.stringify(localValues ?? buildConfig));
    const jsonPath = join(dir, 'handoff.json');
    writeFileSync(fixturePath, JSON.stringify(fixture));
    writeFileSync(jsonPath, JSON.stringify(payload));
    const res = spawnSync(
      process.execPath,
      [...nodeArgs, SCRIPT_PATH, 'post', '--root', root, '--round', String(round), '--json', jsonPath, '--gh-fixture', fixturePath, ...extraArgs],
      { encoding: 'utf8', env: { ...process.env, AI_WORKSPACE_LOCAL_VALUES: config, APPROVE_EXEC_STATE_DIR: stateDir ?? dir } },
    );
    return { ...res, fixtureAfter: JSON.parse(readFileSync(fixturePath, 'utf8')) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('#252 SC2：render-acceptance-handoff.mjs post 只读自检拦下各类缺项，全齐时照常发布', () => {
  // 0) 全齐（lead 与 direct 两种模式）照常发布，均发给章程 acceptor_session（BUILD）
  for (const mode of ['lead', 'direct']) {
    const { fixture, payload, root } = makeFixture252({ mode });
    const res = runPostCli(fixture, payload, { root, round: 1 });
    assert.equal(res.status, 0, `${mode}: ${res.stderr}`);
    const out = JSON.parse(res.stdout);
    assert.equal(out.ok, true);
    assert.equal(out.target_session_id, BUILD_252);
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

test('#396 SC3：post 只删安全可删的残留远端分支并回查不存在，模型填「平台已删」与实查不符时以实查为准并标出，不可删分支照样列出且不删', (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), 'handoff-remote-branch-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const root = 'acme/app#10';
  const head1 = '1'.repeat(40);
  const head2 = '2'.repeat(40);
  const movedTip = '9'.repeat(40);
  const branchDeletable = 'feat/deletable-a';
  const branchMoved = 'feat/moved-b';
  const branchAlreadyGone = 'feat/already-gone-c';

  const branchStore = new Map([
    [branchDeletable, { name: branchDeletable, protected: false, commit: { sha: head1 } }],
    [branchMoved, { name: branchMoved, protected: false, commit: { sha: movedTip } }],
  ]);
  const deleteCalls = [];
  const postedComments = [];

  const charterObj = {
    schema: 'approve-exec/charter@1',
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
  const rootComments = [{
    id: 1,
    user: { login: 'praisebuild[bot]' },
    html_url: 'https://github.com/acme/app/issues/10#issuecomment-1',
    body: `批准执行章程：2026-12-20\n\n<!-- approve-exec:charter v1 ${JSON.stringify(charterObj)} -->`,
  }];
  const childEvents = {
    11: [makeEventComment252(11, { type: 'verdict_pass', ref: 'acme/app#11', pr: 51, head: head1, note: '审查：通过；e2e：通过' })],
    12: [makeEventComment252(12, { type: 'verdict_pass', ref: 'acme/app#12', pr: 52, head: head2, note: '审查：通过；e2e：通过' })],
    13: [makeEventComment252(13, { type: 'verdict_pass', ref: 'acme/app#13', pr: 53, head: head1, note: '审查：通过；e2e：通过' })],
  };
  const pulls = {
    51: { state: 'closed', merged_at: NOW_252, head: { ref: branchDeletable, sha: head1, repo: { full_name: 'acme/app' } }, base: { ref: 'main', repo: { full_name: 'acme/app', default_branch: 'main' } } },
    52: { state: 'closed', merged_at: NOW_252, head: { ref: branchMoved, sha: head2, repo: { full_name: 'acme/app' } }, base: { ref: 'main', repo: { full_name: 'acme/app', default_branch: 'main' } } },
    53: { state: 'closed', merged_at: NOW_252, head: { ref: branchAlreadyGone, sha: head1, repo: { full_name: 'acme/app' } }, base: { ref: 'main', repo: { full_name: 'acme/app', default_branch: 'main' } } },
  };

  const gh = (args) => {
    const key = args.join(' ');
    if (key === 'api repos/acme/app/issues/10') return { body: ROOT_BODY, state: 'open' };
    if (key === 'api repos/acme/app/issues/10/comments?per_page=100&page=1') return rootComments;
    if (key === 'api repos/acme/app/issues/10/sub_issues?per_page=100') {
      return [11, 12, 13].map((num) => ({ number: num, repository_url: 'https://api.github.com/repos/acme/app' }));
    }
    if (key === 'api repos/acme/app/issues/90') return { body: ROOT_BODY, state: 'open' };
    if (key === 'api repos/acme/app/issues/90/comments?per_page=100&page=1') return rootComments;
    if (key === 'api repos/acme/app/issues/90/sub_issues?per_page=100') return [];
    const childMatch = /^api repos\/acme\/app\/issues\/(\d+)\/comments\?per_page=100&page=1$/.exec(key);
    if (childMatch) return childEvents[Number(childMatch[1])];
    const prMatch = /^api repos\/acme\/app\/pulls\/(\d+)$/.exec(key);
    if (prMatch) return pulls[Number(prMatch[1])];
    const brMatch = /^api repos\/acme\/app\/branches\/(.+)$/.exec(key);
    if (brMatch) {
      const name = decodeURIComponent(brMatch[1]);
      if (!branchStore.has(name)) {
        const err = new Error('gh: Branch not found (HTTP 404)');
        err.status = 404;
        throw err;
      }
      return branchStore.get(name);
    }
    if (key.startsWith('api repos/acme/app/pulls?state=open&')) return [];
    const delMatch = /^api -X DELETE repos\/acme\/app\/git\/refs\/heads\/(.+)$/.exec(key);
    if (delMatch) {
      const name = delMatch[1].split('/').map(decodeURIComponent).join('/');
      deleteCalls.push(name);
      branchStore.delete(name);
      return {};
    }
    if (args[0] === 'api' && args[1] === '-X' && args[2] === 'POST' && args[3] === 'repos/acme/app/issues/10/comments') {
      const body = args[5].slice('body='.length);
      const comment = { id: 900, user: { login: 'praisebuild[bot]' }, body, html_url: 'https://github.com/acme/app/issues/10#issuecomment-900' };
      postedComments.push(comment);
      rootComments.push(comment);
      return comment;
    }
    throw new Error(`unexpected gh call: ${key}`);
  };
  gh.__login = 'praisebuild[bot]';

  const makeEntry = (target) => ({
    deploy: makeStep252('已部署'),
    first_run: makeStep252('首轮通过'),
    schedules_deleted: { ...makeStep252('无定时任务'), status: 'not_needed' },
    worktree_cleaned: makeStep252(target),
    archived: makeStep252('已归档'),
  });
  const check = {
    rows: [
      { ref: 'acme/app#11', state: 'archived', pr: 51, lane: 'personal', accepted_head: head1, current_head: head1, merged: true, head_moved: false, pushed_after_ready: false },
      { ref: 'acme/app#12', state: 'archived', pr: 52, lane: 'personal', accepted_head: head2, current_head: head2, merged: true, head_moved: false, pushed_after_ready: false },
      { ref: 'acme/app#13', state: 'archived', pr: 53, lane: 'personal', accepted_head: head1, current_head: head1, merged: true, head_moved: false, pushed_after_ready: false },
    ],
  };
  const result = {
    ...RESULT,
    automation_cleanup: '已核查 M3 MAX / M4 PRO，本 run 无残留自动化（0 条）',
    closeout: {
      residual_schedules: 0,
      prs: {
        'acme/app#51': makeEntry('工作树已清；远端分支平台已删'),
        'acme/app#52': makeEntry('工作树已清；远端分支平台已删'),
        'acme/app#53': makeEntry('工作树已清；远端分支平台已删'),
      },
    },
  };

  // R2-P1-2 回归：把 #10 的有效 check/result 误传给无该子项的根 issue #90 时，post 在任何删除与发评前拒绝
  assert.throws(
    () => postHandoff({ gh, rootRef: 'acme/app#90', round: 1, check, result, now: NOW_252, stateDir }),
    /不属于 acme\/app#90 的子 issue/,
  );
  assert.deepEqual(deleteCalls, [], '根 issue 错配时 post 绝不能触发任何删除');
  assert.equal(postedComments.length, 0, '根 issue 错配时 post 绝不能发评论');
  assert.equal(branchStore.has(branchDeletable), true);

  const out = postHandoff({ gh, rootRef: root, round: 1, check, result, now: NOW_252, stateDir });
  assert.equal(out.ok, true);
  assert.deepEqual(deleteCalls, [branchDeletable], '只删末端等于合并 head 且安全可删的分支');
  assert.equal(branchStore.has(branchDeletable), false, '可删分支删除后回查不存在');
  assert.equal(branchStore.has(branchMoved), true, '末端已移动的分支绝不能删');

  const body = postedComments[0].body;
  assert.match(body, new RegExp(`远端分支 ${branchDeletable}：交接前实查残留.*脚本已删除并回查不存在（原填写与实查不符，以实查为准）`));
  assert.match(body, new RegExp(`远端分支 ${branchMoved}：仍残留（末端 ${movedTip.slice(0, 10)}，未删：末端提交号.*）（原填写与实查不符，以实查为准）`));
  assert.match(body, new RegExp(`远端分支 ${branchAlreadyGone}：平台已删（脚本实查不存在）`));
  assert.doesNotMatch(body, new RegExp(`${branchAlreadyGone}[^\\n]*原填写与实查不符`));
});

test('#396 SC3：绝不能删除未合并/末端不符/默认/受保护/保留名/被开着 PR 当作 head 或 base 的远端分支；独立清理入口不发评论', () => {
  const head = 'a'.repeat(40);
  const other = 'b'.repeat(40);
  const cases = [
    { name: 'unmerged', branch: 'feat/unmerged', mergedAt: null, tip: head, protected: false, defaultBranch: 'main', openHead: [], openBase: [] },
    { name: 'tip-mismatch', branch: 'feat/tip-moved', mergedAt: NOW_252, tip: other, protected: false, defaultBranch: 'main', openHead: [], openBase: [] },
    { name: 'default-branch', branch: 'trunk', mergedAt: NOW_252, tip: head, protected: false, defaultBranch: 'trunk', openHead: [], openBase: [] },
    { name: 'protected-branch', branch: 'feat/protected', mergedAt: NOW_252, tip: head, protected: true, defaultBranch: 'main', openHead: [], openBase: [] },
    { name: 'main', branch: 'main', mergedAt: NOW_252, tip: head, protected: false, defaultBranch: 'trunk', openHead: [], openBase: [] },
    { name: 'master', branch: 'master', mergedAt: NOW_252, tip: head, protected: false, defaultBranch: 'main', openHead: [], openBase: [] },
    { name: 'release', branch: 'release/v1', mergedAt: NOW_252, tip: head, protected: false, defaultBranch: 'main', openHead: [], openBase: [] },
    { name: 'integration', branch: 'integration/issue-99', mergedAt: NOW_252, tip: head, protected: false, defaultBranch: 'main', openHead: [], openBase: [] },
    { name: 'open-head', branch: 'feat/open-head', mergedAt: NOW_252, tip: head, protected: false, defaultBranch: 'main', openHead: [{ number: 701 }], openBase: [] },
    { name: 'open-base', branch: 'feat/open-base', mergedAt: NOW_252, tip: head, protected: false, defaultBranch: 'main', openHead: [], openBase: [{ number: 702 }] },
  ];

  for (const c of cases) {
    const writes = [];
    const gh = (args) => {
      const key = args.join(' ');
      if (args.includes('-X')) {
        writes.push(key);
        return {};
      }
      if (key === `api repos/acme/app/branches/${encodeURIComponent(c.branch)}`) {
        return { name: c.branch, protected: c.protected, commit: { sha: c.tip } };
      }
      if (key.includes('state=open&head=')) return c.openHead;
      if (key.includes('state=open&base=')) return c.openBase;
      throw new Error(`unexpected call for ${c.name}: ${key}`);
    };
    const res = cleanupMergedRemoteBranches({
      gh,
      merged: [{
        item: 'acme/app#11',
        ref: 'acme/app#60',
        head,
        pull: {
          state: 'closed',
          merged_at: c.mergedAt,
          head: { ref: c.branch, sha: head, repo: { full_name: 'acme/app' } },
          base: { ref: 'main', repo: { full_name: 'acme/app', default_branch: c.defaultBranch } },
        },
      }],
    });
    assert.equal(writes.length, 0, `${c.name} 绝不能触发任何写/删操作`);
    assert.equal(res.length, 1);
    assert.equal(res[0].status, 'retained', `${c.name} 应保留不删`);
    assert.equal(res[0].deleted, false);
    assert.equal(res[0].exists_after, true);
  }

  // 独立清理入口 cleanupRemoteBranchesForRoot 只删属于根 issue 的可删分支、绝不发评论，传错 --json 立即拒绝且零删除
  const branchStore = new Map([
    ['feat/clean-me', { name: 'feat/clean-me', protected: false, commit: { sha: head } }],
    ['feat/other', { name: 'feat/other', protected: false, commit: { sha: head } }],
  ]);
  const writeCalls = [];
  const standaloneGh = (args) => {
    const key = args.join(' ');
    if (key === 'api repos/acme/app/issues/10') {
      return { number: 10, title: '[总] 根任务', state: 'open', body: ROOT_BODY, user: { login: 'praisebuild[bot]' } };
    }
    if (key === 'api repos/acme/app/issues/10/comments?per_page=100&page=1') return [];
    if (key === 'api repos/acme/app/issues/10/sub_issues?per_page=100') {
      return [{ number: 11, title: '子项 11', state: 'closed', body: '## 依赖\n无', repository_url: 'https://api.github.com/repos/acme/app', user: { login: 'praisebuild[bot]' } }];
    }
    if (key === 'api repos/acme/app/issues/11/comments?per_page=100&page=1') return [];
    if (key === 'api repos/acme/app/issues/11/timeline?per_page=100&page=1') {
      return [{
        event: 'cross-referenced',
        source: {
          issue: {
            number: 61,
            state: 'closed',
            repository_url: 'https://api.github.com/repos/acme/app',
            body: '任务 issue：acme/app#11',
            pull_request: { merged_at: NOW_252 },
          },
        },
      }];
    }
    if (key === 'api repos/acme/app/issues/61/timeline?per_page=100&page=1') return [{ event: 'merged', created_at: NOW_252 }];
    if (key === 'api repos/acme/app/pulls/61/commits?per_page=100&page=1') return [{ sha: head, commit: { committer: { date: NOW_252 } } }];
    if (key === 'api repos/acme/app/pulls/61/reviews?per_page=100&page=1') return [];
    if (key === 'api repos/acme/app/pulls/61') {
      return {
        number: 61,
        state: 'closed',
        merged_at: NOW_252,
        user: { login: 'praisebuild[bot]' },
        body: '任务 issue：acme/app#11',
        head: { ref: 'feat/clean-me', sha: head, repo: { full_name: 'acme/app' } },
        base: { ref: 'main', repo: { full_name: 'acme/app', default_branch: 'main' } },
      };
    }
    if (key === `api repos/acme/app/branches/${encodeURIComponent('feat/clean-me')}`) {
      if (!branchStore.has('feat/clean-me')) {
        const err = new Error('Branch not found (HTTP 404)');
        err.status = 404;
        throw err;
      }
      return branchStore.get('feat/clean-me');
    }
    if (key.startsWith('api repos/acme/app/pulls?state=open&')) return [];
    if (key === 'api -X DELETE repos/acme/app/git/refs/heads/feat/clean-me') {
      writeCalls.push(key);
      branchStore.delete('feat/clean-me');
      return {};
    }
    throw new Error(`unexpected standalone call: ${key}`);
  };
  standaloneGh.__login = 'praisebuild[bot]';

  // P1-2 回归：传错其他任务/仓的 check.rows 时，在任何删除前拒绝
  assert.throws(
    () => cleanupRemoteBranchesForRoot({
      gh: standaloneGh,
      rootRef: 'acme/app#10',
      check: { rows: [{ ref: 'other/app#60', pr: 61, merged: true }] },
    }),
    /不属于 acme\/app#10 的已合并子 PR/,
  );
  assert.deepEqual(writeCalls, [], '越界 check.rows 绝不能触发任何删除');
  assert.equal(branchStore.has('feat/other'), true);

  const standaloneOut = cleanupRemoteBranchesForRoot({
    gh: standaloneGh,
    rootRef: 'acme/app#10',
    check: { rows: [{ ref: 'acme/app#11', pr: 61, merged: true }] },
  });
  assert.equal(standaloneOut.ok, true);
  assert.equal(standaloneOut.deleted_count, 1);
  assert.equal(standaloneOut.branches[0].verified_absent, true);
  assert.deepEqual(writeCalls, ['api -X DELETE repos/acme/app/git/refs/heads/feat/clean-me']);
});

test('#396 回归 P2-2：实查平台已删时，「远端分支无残留」「远端分支 0 残留」不误标矛盾，肯定「远端分支仍残留」才标矛盾', async () => {
  const { applyRemoteBranchFactsToCloseout } = await import('../scripts/render-acceptance-handoff.mjs');
  const makeResult = (target) => ({
    closeout: {
      residual_schedules: 0,
      prs: {
        'acme/app#51': {
          worktree_cleaned: makeStep252(target),
        },
      },
    },
  });
  const deletedFact = [{
    pr: 'acme/app#51',
    branch: 'feat/gone',
    status: 'already_deleted',
    exists_before: false,
    exists_after: false,
    tip_sha: null,
    deleted: false,
    reason: '平台已删（远端不存在）',
  }];
  for (const cleanClaim of ['工作树已清；远端分支无残留', '工作树已清；远端分支 0 残留', '工作树已清；远端分支没有残留', '工作树已清；远端分支平台已删']) {
    const out = applyRemoteBranchFactsToCloseout(makeResult(cleanClaim), deletedFact);
    assert.equal(out.closeout.prs['acme/app#51'].worktree_cleaned.remote_branch.mismatch, false, `${cleanClaim} 不应误标矛盾`);
    assert.doesNotMatch(out.closeout.prs['acme/app#51'].worktree_cleaned.target, /原填写与实查不符/);
  }
  const wrongClaim = applyRemoteBranchFactsToCloseout(makeResult('工作树已清；远端分支仍残留'), deletedFact);
  assert.equal(wrongClaim.closeout.prs['acme/app#51'].worktree_cleaned.remote_branch.mismatch, true);
  assert.match(wrongClaim.closeout.prs['acme/app#51'].worktree_cleaned.target, /原填写与实查不符，以实查为准/);
});

test('#675 SC3：独立单交接验收发给章程 acceptor_session（BUILD），不依赖也不改投 independent_lead', () => {
  for (const localValues of [buildConfig, { ...buildConfig, session_ids: { ...buildConfig.session_ids, independent_lead: 'c'.repeat(64) + '::solo' } }]) {
    const { fixture, payload, root } = makeFixture252({ mode: 'direct' });
    const result = runPostCli(fixture, payload, { root, round: 1, localValues });
    assert.equal(result.status, 0, result.stderr);
    const out = JSON.parse(result.stdout);
    assert.equal(out.ok, true);
    assert.equal(out.target_session_id, BUILD_252);
  }
});

test('#675 SC3：未解析、错址和缺失验收人均不交接', () => {
  for (const value of ['local:build', 'c'.repeat(64) + '::old', undefined]) {
    const { fixture, payload, root } = makeFixture252({ mode: 'direct' });
    const comment = fixture['api repos/acme/app/issues/10/comments?per_page=100&page=1'][0];
    comment.body = comment.body.replace(/\{.*\}/, raw => JSON.stringify({ ...JSON.parse(raw), acceptor_session: value }));
    const r = runPostCli(fixture, payload, { root, localValues: value === 'local:build' ? {} : buildConfig });
    assert.equal(r.status, 2, r.stdout);
    assert.match(r.stderr, /BUILD/);
  }
});

test('收尾摘要与隐藏标记都不泄露首轮原件，缺主体不认定效果', () => {
  const deploy = { status: 'done', loaded: true, enabled: true, environment: 'service',
    expected_version: '1.0', actual_version: '1.0', source: '部署报告', checked_at: '2026-10-30T08:00:00Z' };
  const first_run = { status: 'done', version: '1.0', environment: 'service', mode: 'direct_run', outcome: 'passed',
    online: true, input_count: 3, output_count: 2, passed: true, source: '运行报告',
    actor: 'private-operator', output: 'private-payload', checked_at: '2026-10-30T08:01:00Z' };
  const closeout = { residual_schedules: 0, prs: { 'acme/app#5': { deploy, first_run } } };
  const render = () => renderAcceptanceHandoff({ ledger: LEDGER, check: CHECK, result: { ...RESULT, closeout },
    scs: SCS, n: 1, now: '2026-10-30T08:02:00Z' });
  const body = render();
  // 失败报告也不能把未脱敏的整份交接原文打印出来。
  assert.equal(/private-|效果已核实/.test(body), false, '缺主体时不得泄露原件或声称效果已核实');
  assert.match(body, /已加载，运行待核.*输入 3，输出 2/);
  assert.equal(first_run.actor, 'private-operator');
  first_run.actor = 'executor';
  assert.match(render(), /效果已核实.*执行者 executor/);
  Object.assign(first_run, { mode: 'cited', actor: 'lead', source_actor: 'executor' });
  assert.match(render(), /运行待核.*执行者 executor（引用）/);
  assert.doesNotMatch(render(), /效果已核实/);
});

test('缺首轮时回退信息仍只传布尔值', () => {
  const closeout = { residual_schedules: 0, prs: { 'acme/app#5': { deploy: { rollback: 'private-command' } } } };
  const body = renderAcceptanceHandoff({ ledger: LEDGER, check: CHECK, result: { ...RESULT, closeout },
    scs: SCS, n: 1, now: '2026-10-30T08:02:00Z' });
  assert.equal(body.includes('private-command'), false, '缺首轮时不得输出回退指令');
  assert.match(body, /"rollback":false/);
});

test('#724 来源不变：交接保留实际执行主体、拦截 Lead 冒充亲测与过期提交、收尾步骤校验来源边界', () => {
  const headV1 = 'a'.repeat(40);
  const headV2 = 'b'.repeat(40);
  const scs = [{ id: 'SC1', text: 'SC1 单元测试通过。验证：unit' }];
  const execRec = {
    id: 'exec-42',
    task: 'acme/app#11',
    sc_id: 'SC1',
    version: headV1,
    actor: 'executor',
    method: 'unit',
    at: '2026-12-26T00:00:00Z',
    scope: { total: 42, executed: 42, passed: 42 },
    record_ref: 'https://github.com/acme/app/runs/501',
    outcome: 'passed',
  };
  const originals = { [execRec.record_ref]: execRec };

  const fakeLeadProblems = validateResult({
    result: {
      conclusion: 'ok',
      verification_schema: 1,
      sc: [{ id: 'SC1', result: '通过', evidence: 'lead 全部亲测', claim_mode: 'direct_run', evidence_records: [execRec] }],
    },
    scs,
    rootRef: 'acme/app#10',
    mergedPrs: [{ item: 'acme/app#11', ref: 'acme/app#12', head: headV1 }],
    originals,
    claimant: 'lead',
  });
  assert.ok(fakeLeadProblems.some((p) => p.includes('禁止把他人测试写为亲测')));

  const staleProblems = validateResult({
    result: {
      conclusion: 'ok',
      verification_schema: 1,
      sc: [{ id: 'SC1', result: '通过', evidence: '沿用旧提交', claim_mode: 'cited', source_actor: 'executor', evidence_records: [execRec] }],
    },
    scs,
    rootRef: 'acme/app#10',
    mergedPrs: [{ item: 'acme/app#11', ref: 'acme/app#12', head: headV2 }],
    originals,
    claimant: 'lead',
  });
  assert.ok(staleProblems.some((p) => p.includes('已过期')));

  const validResult = {
    conclusion: '全部通过',
    verification_schema: 1,
    sc: [{ id: 'SC1', result: '通过', evidence: '复核执行者 42/42 原件', claim_mode: 'cited', source_actor: 'executor', evidence_records: [execRec] }],
  };
  const okProblems = validateResult({
    result: validResult,
    scs,
    rootRef: 'acme/app#10',
    mergedPrs: [{ item: 'acme/app#11', ref: 'acme/app#12', head: headV1 }],
    originals,
    claimant: 'lead',
  });
  assert.deepEqual(okProblems, []);
  const body = renderAcceptanceHandoff({
    ledger: { root: { ref: 'acme/app#10' }, run_id: 'r-724' },
    check: { rows: [{ ref: 'acme/app#11', pr: 12, merged: true, accepted_head: headV1, current_head: headV1, lane: 'personal', head_moved: false, pushed_after_ready: false }] },
    result: validResult,
    scs,
    n: 1,
    now: '2026-12-26T00:00:00Z',
  });
  assert.match(body, /\[引用执行者实测 42\/42\]/);
  assert.match(body, /<!-- approve-exec:verification v1 /);
  assert.equal(LOCAL_PATH_RE.test(body), false);

  const badCloseout = acceptCloseoutProblems(
    {
      residual_schedules: 0,
      prs: {
        'acme/app#12': {
          deploy: { status: 'done', target: 'ok', source: 'ci', checked_at: '2026-12-26T00:00:00Z', mode: 'waived' },
          first_run: { status: 'done', target: 'ok', source: 'ci', checked_at: '2026-12-26T00:00:00Z', outcome: 'failed' },
          schedules_deleted: { status: 'not_needed', target: '0', source: 'schedule_list', checked_at: '2026-12-26T00:00:00Z' },
          worktree_cleaned: { status: 'done', target: 'ok', source: 'git', checked_at: '2026-12-26T00:00:00Z', mode: 'cited' },
          archived: { status: 'done', target: 'ok', source: 'events', checked_at: '2026-12-26T00:00:00Z' },
        },
      },
    },
    [{ ref: 'acme/app#12' }],
    { sessions: new Set(), prs: new Set(['acme/app#12']) },
  );
  assert.ok(badCloseout.some((m) => m.includes('不得标为已完成或改写为实测')));
  assert.ok(badCloseout.some((m) => m.includes('实际结果为 failed')));
  assert.ok(badCloseout.some((m) => m.includes('mode=cited 必须注明合法 source_actor')));

  // 独立单审回归 P1-5：paid 层加 independent_actor:'lead' 仍不得绕过本人独立验证拦截
  const leadRec = {
    ...execRec,
    id: 'vr-lead-paid',
    actor: 'lead',
    record_ref: 'https://github.com/acme/app/runs/9102',
  };
  const paidBypassProblems = validateResult({
    result: {
      conclusion: 'ok',
      sc: [{
        id: 'SC1',
        result: '通过',
        evidence: 'Lead 亲测',
        claim_mode: 'direct_run',
        independent_actor: 'lead',
        evidence_records: [leadRec],
      }],
    },
    scs: [{ id: 'SC1', text: '须本人独立复验。验证：paid' }],
    rootRef: 'acme/app#10',
    mergedPrs: [{ item: 'acme/app#11', ref: 'acme/app#12', head: headV1 }],
    originals: [leadRec],
    claimant: 'lead',
  });
  assert.ok(paidBypassProblems.some((m) => m.includes('本人独立验证')));
});

test('#745 重放交接只展示基准和差异指纹，不传原件与内部路径', () => {
  const result = { baseline: { source: 'a'.repeat(64), version: 'b'.repeat(64) },
    source: 'c'.repeat(64), version: 'd'.repeat(64), affected: ['private'] };
  const row = { item: 'private#1', head: 'f'.repeat(40), result, record: { facts: ['private'] } };
  const render = () => renderAcceptanceHandoff({ ledger: LEDGER, check: CHECK, result: RESULT,
    scs: SCS, n: 2, knowledge: [row], now: '2026-10-30T08:00:00.000Z' });
  const body = render();
  assert.match(body, /任务索引 [a-f0-9]{64} 基准 a{64}\/b{64} 当前 c{64}\/d{64} 受影响 1 候选依据 [a-f0-9]{64}/);
  assert.doesNotMatch(body, /private/);
  assert.equal(render(), body);
  row.record.facts = [];
  assert.notEqual(render(), body);
});

test('#869 post 用任务仓身份配置外仓 PR 只读查询，交接写回根任务', () => {
  const { fixture, payload, root } = makeFixture252({ closeout: makeCloseout252('makecindy/cindy#5') });
  payload.check.rows[0].pr_repo = 'makecindy/cindy';
  fixture['api repos/makecindy/cindy/pulls/5'] = fixture['api repos/acme/app/pulls/5'];
  delete fixture['api repos/acme/app/pulls/5'];
  // 文件夹具不做身份选择，另在 CLI 创建读取器时检查传入的选项。
  const preload = `
    import { registerHooks } from 'node:module';
    globalThis.checkedRead = (gh, opts, args) => {
      const upstream = args[1] === 'repos/makecindy/cindy/pulls/5';
      if (upstream ? !(opts?.externalPullReads && opts.owner === 'acme') : opts?.externalPullReads)
        throw Error('任务仓与外仓读取器混用');
      return gh(args);
    };
    registerHooks({ resolve(spec, context, next) {
      if (spec !== './lib/github.mjs' || !context.parentURL.endsWith('/render-acceptance-handoff.mjs'))
        return next(spec, context);
      const source = JSON.stringify(next(spec, context).url);
      const wrapper = 'export * from ' + source + '; import {ghRunner as run} from ' + source +
        '; export function ghRunner(file, opts) { const gh = run(file, opts); return Object.assign(args => globalThis.checkedRead(gh, opts, args), gh); }';
      return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(wrapper) };
    } });
  `;
  fixture['api repos/acme/app/issues/10/sub_issues?per_page=100'] = [{ number: 11 }];
  for (const source of ['makecindy/cindy', 'acme/fork']) {
    const pull = fixture['api repos/makecindy/cindy/pulls/5'];
    pull.head = { sha: HEAD_252, ref: 'fix/topic', repo: { full_name: source } };
    pull.base = { ref: 'main', repo: { full_name: 'makecindy/cindy', default_branch: 'main' } };
    const res = runPostCli(fixture, payload, { root, nodeArgs: ['--import', 'data:text/javascript,' + encodeURIComponent(preload)] });
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.match(out.message, /acme\/app\/issues\/10.*#issuecomment-/);
    assert.equal(out.remote_branches[0].status, 'external_repo');
    assert.equal(out.remote_branches[0].deleted, false);
    const posted = res.fixtureAfter['api repos/acme/app/issues/10/comments?per_page=100&page=1'].at(-1);
    assert.match(posted.body, /远端分支 fix\/topic：.*未删/);
  }
});

test('多环境首轮分行显示，公开标记能读回，空数组与旧格式一致', async () => {
  const { handoffCloseout } = await import('../../build-accept/scripts/accept.mjs');
  const closeout = makeCloseout252('acme/app#5');
  const entry = closeout.prs['acme/app#5'];
  const version = 'a'.repeat(40);
  Object.assign(entry.deploy, { environment: 'mac', expected_version: version, actual_version: version, enabled: true, loaded: true });
  Object.assign(entry.first_run, { environment: 'mac', version, actor: 'executor', mode: 'direct_run',
    online: true, outcome: 'passed', input_count: 1, output_count: 0 });
  const render = () => renderAcceptanceHandoff({ ledger: LEDGER, check: CHECK, result: { ...RESULT, closeout },
    scs: SCS, n: 1, now: '2026-10-30T08:02:00Z' });
  const legacy = render();
  const win = { ...entry.first_run, environment: 'windows', input_count: 4, source: '另一份报告' };
  entry.first_run.additional = [];
  assert.equal(render(), legacy);
  entry.first_run.additional.push({ ...win, raw: 'private-payload' });
  const body = render();
  assert.doesNotMatch(body, /private-payload/);
  assert.match(body, /（mac）效果已核实.*输入 1.*\n\n- .*（windows）效果已核实.*输入 4/);
  assert.deepEqual(handoffCloseout({ comment: { body } }).closeout.prs['acme/app#5'].first_run.additional, [win]);
});
