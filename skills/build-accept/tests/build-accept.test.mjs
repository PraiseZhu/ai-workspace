import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { hashObject } from '../../approve-exec/scripts/lib/common.mjs';
import { renderAcceptanceHandoff } from '../../approve-exec/scripts/render-acceptance-handoff.mjs';
import { AGY_RULE_HINT, BUILD_DISPATCH_FOOTER } from '../../approve-exec/scripts/lib/build-dispatch-footer.mjs';
import { apply, appWriter, auditMergedPrs, confirmManual, inspect, inspectPr, waiveManual } from '../scripts/accept.mjs';
import { checkPr } from '../../approve-exec/scripts/check-pr.mjs';
import { scan } from '../scripts/scan.mjs';
import { installBindings, startReceiptArgs } from '../../approve-exec/tests/lead-fixture.mjs';
import { startRequest } from '../scripts/start.mjs';

const root = 'xindong/example#10';
const rootPath = 'repos/xindong/example/issues/10';
const childPath = 'repos/xindong/example/issues/11';
const pullPath = 'repos/xindong/example/pulls/12';
const unlinkedSearchPath = `search/issues?q=${encodeURIComponent('is:issue is:open org:xindong in:body "总 issue" 10')}&per_page=100&page=1`;
const url = 'https://api.github.com/repos/xindong/example';
const device = 'a'.repeat(64);
const address = `${'b'.repeat(64)}::build-123`;
const words = '批准执行 10，等我手测';
const now = '2026-12-05T00:00:00Z';
const title = '[总] 试跑';
const bot = { login: 'praisebuild[bot]' };
const user = { login: 'PraiseZhu' };
const note = (id, body, created_at = now, author = bot) => ({
  id, body, created_at, user: author, html_url: `https://github.com/xindong/example/issues/10#issuecomment-${id}`,
});
const merged = {
  state: 'closed', merged_at: now, head: { sha: 'c'.repeat(40) }, html_url: 'https://github.com/xindong/example/pull/12',
};
const renderHandoff = () => renderAcceptanceHandoff({
  ledger: { root: { ref: root }, run_id: 'run-1' }, check: { rows: [] },
  result: { conclusion: '已完成', sc: [{ id: 'SC1', result: '通过', evidence: '证据' }] },
  scs: [{ id: 'SC1' }], now, n: 1,
});
const eventComment = (event, id = 901, ref = 'xindong/example#11') => ({
  id,
  body: `批准执行通过 ${ref}\n\n<!-- approve-exec:event v1 ${JSON.stringify({
    ref, at: now, id: '0123456789abcdef', ...event,
  })} -->`,
  created_at: now,
  user,
  html_url: `https://github.com/xindong/example/issues/11#issuecomment-${id}`,
});
const passEvent = (head = 'c'.repeat(40)) => eventComment({
  type: 'verdict_pass', pr: 12, head, note: '审查：通过；e2e：通过',
});
// 子 PR 收尾清单（schema 1）：每个已合并子 PR 五步齐全，定时任务本 run 没有
const closeoutStep = (target) => ({ target, source: 'fixture', checked_at: now });
const closeoutFor = (prRefs = ['xindong/example#12']) => ({
  residual_schedules: 0,
  prs: Object.fromEntries(prRefs.map((prRef) => [prRef, {
    deploy: closeoutStep('部署'),
    first_run: closeoutStep('首轮证据'),
    schedules_deleted: { status: 'not_needed', target: '本 run 定时任务', source: 'schedule_list', checked_at: now },
    worktree_cleaned: closeoutStep('工作树'),
    archived: closeoutStep('会话归档'),
  }])),
});
const withCloseout = (input, prRefs) => ({ ...input, closeout_schema: 1, closeout: closeoutFor(prRefs) });

function github({
  layer = 'github-live', comments = [], childState = 'closed', pr = merged, reference,
  searchItems = [], incompleteSearch = false, childComments = [passEvent()],
} = {}) {
  const calls = [];
  const owners = [];
  const issue = {
    title, state: 'open', body: [
      '## 整体验收',
      '- [ ] SC1 读取结果。验证：unit',
      `- [ ] SC2 操作结果。验证：${layer}`,
      '## 子 issue',
      '- [ ] xindong/example#11',
      '',
    ].join('\r\n'),
  };
  const child = { number: 11, state: childState, body: '> 子 issue · 执行类型 逻辑', repository_url: url };
  const pull = {
    event: 'cross-referenced',
    source: { issue: { body: reference ?? '任务 issue：xindong/example#11', pull_request: { url: `${url}/pulls/12` } } },
  };
  const timeline = [pull];
  const searchResponse = { items: searchItems, total_count: searchItems.length, incomplete_results: incompleteSearch };
  const responses = {
    [rootPath]: issue,
    [`${rootPath}/sub_issues?per_page=100`]: [child],
    [`${rootPath}/comments?per_page=100&page=1`]: comments,
    [`${childPath}/comments?per_page=100&page=1`]: childComments,
    [`${childPath}/timeline?per_page=100&page=1`]: timeline,
    [pullPath]: pr,
    [unlinkedSearchPath]: searchResponse,
  };
  return {
    calls, owners, comments, issue, child, pr, timeline, searchItems, searchResponse,
    gh: ([command, path]) => {
      assert.equal(command, 'api');
      assert.ok(Object.hasOwn(responses, path), path);
      calls.push(['GET', path]);
      return structuredClone(responses[path]);
    },
    writer: (owner) => {
      owners.push(owner);
      return (method, path, data) => {
        calls.push([method, path, data]);
        if (method === 'POST') {
          assert.equal(path, `${rootPath}/comments`);
          const comment = note((comments.at(-1)?.id ?? 0) + 1, data.body);
          comments.push(comment);
          return comment;
        }
        assert.equal(path, rootPath);
        assert.equal(method, 'PATCH');
        Object.assign(issue, data);
        return issue;
      };
    },
  };
}

const pass = (id) => ({ id, result: '通过', evidence: '本机命令 exit 0' });
const fail = (id) => ({ id, result: '不通过', problem: '缺少结果', evidence: '复跑 exit 1' });
const needsUser = (id) => ({ id, result: '人工手测', evidence: '在 macOS 上操作' });
const judgment = (gh, sc) => withCloseout({ revision: inspect(gh, root).revision, sc });
const writes = (calls) => calls.filter(([method]) => method !== 'GET');

test('授权单入口拒绝损坏和重复段，保留合法授权', () => {
  const valid = '\n## 授权单\n{"entries":[]}';
  const request = extra => {
    const f = github();
    f.issue.body += extra;
    return startRequest({ root, device, acceptor: address, userWords: words, gh: f.gh, now });
  };
  assert.match(request(valid).message, /"authorization":/);
  for (const bad of ['\n## 授权单\n{', '\n## 授权单\n{}', valid + valid])
    assert.throws(() => request(bad), /授权单/);
});

test('SC1 开工参数精确匹配前三行、规则提示、尾注和 lead 标题，缺任一输入时 CLI 退出 2', t => {
  installBindings(t);
  const f = github();
  assert.deepEqual(startRequest({ root, device, acceptor: address, userWords: words, gh: f.gh, now }), {
    device,
    title: 'lead-试跑丨1205',
    model_group: 'praise-decide',
    message: [
      '批准执行 xindong/example#10',
      `章程：{"merge":{"auto_request":true,"bases":["main"]},"conflict":{"same_file":"serial"},"prereview":"feature","early_start":true,"max_parallel":4,"manual_test":"用户","acceptor_session":"${address}"}`,
      '用户原话：批准执行 10，等我手测',
      AGY_RULE_HINT,
      BUILD_DISPATCH_FOOTER,
    ].join('\n'),
    pin_action: {
      pin_new_lead: true,
      verify_tool: 'get_task_digest',
      expect_pinned: true,
    },
  });
  const dir = mkdtempSync(join(tmpdir(), 'build-accept-start-'));
  try {
    const fixturePath = join(dir, 'gh.json');
    writeFileSync(fixturePath, JSON.stringify({ [`api ${rootPath}/sub_issues?per_page=100`]: [], [`api ${rootPath}`]: { title: '[总] 画布丢失彻底修复：兼容旧数据（含回滚）' } }));
    const script = fileURLToPath(new URL('../scripts/start.mjs', import.meta.url));
    const flags = [[root], ['--device', device], ['--acceptor-session', address], ['--user-words', words]];
    const call = (groups, extra = []) => spawnSync(
      process.execPath,
      [script, ...startReceiptArgs(), ...groups.flat(), '--gh-fixture', fixturePath, '--now', '2026-12-07T16:00:00Z', ...extra],
      { encoding: 'utf8' },
    );
    const ok = call(flags);
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(JSON.parse(ok.stdout).title, 'lead-画布丢失彻底修复丨1208');
    for (let i = 0; i < flags.length; i++) {
      const result = call(flags.filter((_, n) => n !== i));
      assert.equal(result.status, 2, result.stderr);
      assert.equal(result.stdout, '');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// PraiseZhu/ai-workspace#102：M3 MAX 不支持跨电脑新建带路由时，BUILD 改在本机新建
test('开工参数 --device local 时不带 device，保留标题、路由和消息；其他非法值仍退出 2', () => {
  const local = startRequest({ childCount: 0, root, device: 'local', acceptor: address, userWords: words, rootTitle: title, now });
  assert.deepEqual(Object.keys(local), ['title', 'model_group', 'message', 'pin_action']);
  assert.equal(local.title, 'lead-试跑丨1205');
  assert.equal(local.model_group, 'praise-decide');
  assert.equal(local.message, startRequest({ childCount: 0, root, device, acceptor: address, userWords: words, rootTitle: title, now }).message);
  for (const bad of ['LOCAL', 'm3max', 'a'.repeat(63)]) {
    assert.throws(() => startRequest({ childCount: 0, root, device: bad, acceptor: address, userWords: words, rootTitle: title, now }), /--device/);
  }
});

test('#124 SC1/SC3 lead 标题按 Asia/Shanghai 跨零点、提不出退出 2 并提示 --name、--name 可覆盖且文档同步', t => {
  installBindings(t);
  // Asia/Shanghai 跨零点边界：UTC 15:59:59 仍是当天，UTC 16:00:00 已是次日；跨年同理
  assert.equal(
    startRequest({ childCount: 0, root, device, acceptor: address, userWords: words, rootTitle: '[总] 画布丢失彻底修复', now: '2026-12-07T15:59:59Z' }).title,
    'lead-画布丢失彻底修复丨1207',
  );
  assert.equal(
    startRequest({ childCount: 0, root, device, acceptor: address, userWords: words, rootTitle: '[总] 画布丢失彻底修复', now: '2026-12-07T16:00:00Z' }).title,
    'lead-画布丢失彻底修复丨1208',
  );
  assert.equal(
    startRequest({ childCount: 0, root, device, acceptor: address, userWords: words, rootTitle: '【总】画布丢失彻底修复（补充）：细节', now: '2026-12-31T16:00:00Z' }).title,
    'lead-画布丢失彻底修复丨0101',
  );

  // CLI 夹具验证：提不出短名退出码 2 并提示 --name；传 --name 可覆盖标题；非法 --name 同样退出 2
  const dir = mkdtempSync(join(tmpdir(), 'build-accept-title-'));
  try {
    const script = fileURLToPath(new URL('../scripts/start.mjs', import.meta.url));
    const base = [script, ...startReceiptArgs(), root, '--device', device, '--acceptor-session', address, '--user-words', words];
    const fixturePath = join(dir, 'bad.json');
    for (const [badTitle, pattern] of [
      ['[总] refactor auth flow', /没有中文.*--name/],
      ['[总] 这是一个明显超过十四个字的总需求功能标题', /超过 14 个.*--name/],
      ['[总] 含丨的标题', /含「丨」或换行.*--name/],
      ['[总] #10 以井号开头', /以 # 开头.*--name/],
    ]) {
      writeFileSync(fixturePath, JSON.stringify({ [`api ${rootPath}/sub_issues?per_page=100`]: [], [`api ${rootPath}`]: { title: badTitle } }));
      const res = spawnSync(process.execPath, [...base, '--gh-fixture', fixturePath, '--now', '2026-12-07T16:00:00Z'], { encoding: 'utf8' });
      assert.equal(res.status, 2, `${badTitle}: ${res.stderr}`);
      assert.equal(res.stdout, '');
      assert.match(res.stderr, pattern);
    }
    // --name 覆盖（仍需查子单）
    const overridden = spawnSync(process.execPath, [...base, '--gh-fixture', fixturePath, '--name', '画布丢失修复', '--now', '2026-12-07T16:00:00Z'], { encoding: 'utf8' });
    assert.equal(overridden.status, 0, overridden.stderr);
    assert.equal(JSON.parse(overridden.stdout).title, 'lead-画布丢失修复丨1208');
    // 跨零点前 1 秒的 CLI 验证
    const beforeMidnight = spawnSync(process.execPath, [...base, '--gh-fixture', fixturePath, '--name', '画布丢失修复', '--now', '2026-12-07T15:59:59Z'], { encoding: 'utf8' });
    assert.equal(beforeMidnight.status, 0, beforeMidnight.stderr);
    assert.equal(JSON.parse(beforeMidnight.stdout).title, 'lead-画布丢失修复丨1207');
    // 非法 --name 退出码 2
    for (const badName of ['', 'english-only', '超过十四个字的中文名称会在这里被拒绝', '含丨名称', '#12-前缀']) {
      const res = spawnSync(process.execPath, [...base, '--gh-fixture', fixturePath, '--name', badName, '--now', '2026-12-07T16:00:00Z'], { encoding: 'utf8' });
      assert.equal(res.status, 2, `${badName}: ${res.stderr}`);
      assert.equal(res.stdout, '');
      assert.match(res.stderr, /--name/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // 文档同步检查（SC3）
  const skill = readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8');
  for (const must of [
    'lead-<总 issue 功能名>丨<MMDD>',
    'Asia/Shanghai',
    '--name "<不超过 14 个字的中文短名>"',
    '所有 PR 总单走 `praise-decide`',
    '走同一个 `scripts/start.mjs`，同样原样传入 `title`',
  ]) {
    assert.ok(skill.includes(must), `build-accept SKILL.md 缺少「${must}」`);
  }
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  for (const must of ['--name', 'lead-<总 issue 功能名>丨<MMDD>', '`title`']) {
    assert.ok(readme.includes(must), `build-accept README.md 缺少「${must}」`);
  }
});

test('SC2 默认只 GET，返回合并状态、验证层和现有交接及验收次数', () => {
  const handoff = renderHandoff();
  const f = github({ comments: [note(1, handoff), note(2, '[BUILD] 总 issue 验收 · 第 1 次：不通过')] });
  const result = inspect(f.gh, root);
  assert.deepEqual(writes(f.calls), []);
  assert.deepEqual(f.owners, []);
  assert.deepEqual(result.children.map(({ ref, state, prs }) => [ref, state, prs[0].ref, prs[0].merged]), [
    ['xindong/example#11', 'closed', 'xindong/example#12', true],
  ]);
  assert.deepEqual(result.sc.map(({ id, layer, manual }) => [id, layer, manual]), [
    ['SC1', 'unit', false], ['SC2', 'github-live', false],
  ]);
  assert.equal(result.acceptance_count, 1);
  assert.equal(result.failure_count, 1);
  assert.equal(result.handoffs[0].body, handoff);
  assert.equal(result.ready, true);
  const opened = github({ pr: { ...merged, state: 'open', merged_at: null } });
  assert.equal(inspect(opened.gh, root).ready, false);
});

test('SC3 CLI 拒绝空结果文件路径和同时选择两种写入模式', () => {
  const script = fileURLToPath(new URL('../scripts/accept.mjs', import.meta.url));
  for (const [args, message] of [
    [['--apply', ''], /--apply 需要非空的结果文件路径/],
    [['--apply', '  '], /--apply 需要非空的结果文件路径/],
    [['--apply=', '--manual-confirmed'], /用法：accept.mjs/],
  ]) {
    const result = spawnSync(process.execPath, [script, root, ...args], {
      encoding: 'utf8',
      // 指向现存文件，若误入 GitHub 分支则在初始化令牌目录前失败。
      env: { APPROVE_EXEC_STATE_DIR: script },
    });
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, message);
  }
});

test('同仓短引用、URL 和带冒号的关闭引用都能识别，外仓提及不影响验收', () => {
  for (const reference of [
    '任务 issue：#11', '任务 issue：https://github.com/xindong/example/issues/11',
    'Closes: #11', 'Closes https://github.com/xindong/example/issues/11',
  ]) {
    const f = github({ reference, pr: { ...merged, state: 'open', merged_at: null } });
    f.timeline.unshift({
      event: 'cross-referenced',
      source: { issue: { body: 'Closes xindong/example#11', pull_request: { url: 'https://api.github.com/repos/outside/fork/pulls/1' } } },
    });
    const out = inspect(f.gh, root);
    assert.equal(out.ready, false, reference);
    assert.deepEqual(out.children[0].prs.map(({ ref }) => ref), ['xindong/example#12']);
  }
});

test('SC3 通过时评论后勾两条 SC 并关闭，保留同一正文的其它勾选项', () => {
  const f = github();
  const input = judgment(f.gh, [pass('SC1'), pass('SC2')]);
  const out = apply(f.gh, root, input, f.writer);
  assert.equal(out.state, 'closed');
  assert.equal(f.comments[0].body.split('\n')[0], '[BUILD] 总 issue 验收 · 第 1 次：通过');
  assert.match(f.issue.body, /\[x\] SC1.*\r\n- \[x\] SC2.*\r\n## 子 issue\r\n- \[ \] xindong\/example#11/);
  assert.deepEqual(writes(f.calls).map(([method]) => method), ['POST', 'PATCH']);
  assert.equal(f.issue.state_reason, 'completed');
  assert.equal(apply(f.gh, root, input, f.writer).state, 'closed');
  assert.equal(f.comments.length, 1);
});

test('#195 SC1 每个已合并 PR 只匹配自己编号的最新判定', () => {
  const head12 = 'c'.repeat(40);
  const head13 = 'd'.repeat(40);
  const event = (pr, head, id) => ({ type: 'verdict_pass', pr, head, note: '审查：通过；e2e：通过', at: now, comment_id: id });
  const merged = [
    { item: 'xindong/example#11', ref: 'xindong/example#12', head: head12 },
    { item: 'xindong/example#11', ref: 'xindong/example#13', head: head13 },
  ];
  const events = [event(12, head12, 1), event(13, head13, 2)];
  assert.deepEqual(auditMergedPrs({ comments: [] }, merged, () => events), []);
});

test('#195 SC2 改判写入评论并通过，SC3 缺字段或未列出的 PR 拒绝写入', () => {
  const f = github({ childComments: [passEvent('d'.repeat(40))] });
  const input = {
    ...judgment(f.gh, [pass('SC1'), pass('SC2')]),
    audit_overrides: [{
      pr: 'xindong/example#12',
      reason: '历史集成分支提交已由后续 PR 原样带入 main',
      evidence: 'PR #12 的合并前验收评论',
    }],
  };
  const out = apply(f.gh, root, input, f.writer);
  assert.equal(out.state, 'closed');
  assert.match(f.comments[0].body, /xindong\/example#12/);
  assert.match(f.comments[0].body, /BUILD 改判/);
  assert.match(f.comments[0].body, /历史集成分支提交已由后续 PR 原样带入 main/);
  assert.match(f.comments[0].body, /PR #12 的合并前验收评论/);
  assert.deepEqual(writes(f.calls).map(([method]) => method), ['POST', 'PATCH']);

  for (const audit_overrides of [
    [{ pr: 'xindong/example#12', evidence: '证据' }],
    [{ pr: 'xindong/example#99', reason: '理由', evidence: '证据' }],
  ]) {
    const invalid = github({ childComments: [passEvent('d'.repeat(40))] });
    const invalidInput = { ...judgment(invalid.gh, [pass('SC1'), pass('SC2')]), audit_overrides };
    assert.throws(() => apply(invalid.gh, root, invalidInput, invalid.writer), /audit_override|audit_overrides/);
    assert.deepEqual(writes(invalid.calls), []);
  }
});

test('#195 SC4 相同改判结果重复 apply 不新增评论且保持幂等', () => {
  const f = github({ childComments: [passEvent('d'.repeat(40))] });
  const input = {
    ...judgment(f.gh, [pass('SC1'), pass('SC2')]),
    audit_overrides: [{ pr: 'xindong/example#12', reason: '理由', evidence: '证据' }],
  };
  apply(f.gh, root, input, f.writer);
  const writesAfterFirst = writes(f.calls).length;
  const out = apply(f.gh, root, input, f.writer);
  assert.equal(out.state, 'closed');
  assert.equal(f.comments.length, 1);
  assert.equal(writes(f.calls).length, writesAfterFirst);
});

test('SC3 部分不通过时只勾通过项，输出与 #92 一致的修复要求和 lead', () => {
  const lead = `${device}::lead-1`;
  const charter = JSON.stringify({
    schema: 'approve-exec/charter@1', merge: { auto_request: true, bases: ['main'] }, conflict: { same_file: 'serial' },
    prereview: 'feature', early_start: false, max_parallel: 4, manual_test: '用户',
    acceptor_session: address, lead_session: lead, user_words: words,
  });
  const f = github({ comments: [note(1, `<!-- approve-exec:charter v1 ${charter} -->`)] });
  const out = apply(f.gh, root, judgment(f.gh, [pass('SC1'), fail('SC2')]), f.writer);
  assert.equal(out.action, '送修复要求');
  assert.equal(out.message, '总 issue 修复要求 xindong/example#10 · 第 1 次\n- SC2：缺少结果；证据：复跑 exit 1');
  assert.deepEqual(out.lead, { lead_session: lead, user_words: words });
  assert.equal(f.comments[1].body.split('\n')[0], '[BUILD] 总 issue 验收 · 第 1 次：不通过');
  assert.ok(f.comments[1].body.includes(out.message));
  assert.match(f.issue.body, /\[x\] SC1.*\r\n- \[ \] SC2/);
  assert.equal(f.issue.state, 'open');
});

test('复验发现回退时取消旧勾选，并写入本轮通过的 SC', () => {
  const f = github();
  apply(f.gh, root, judgment(f.gh, [pass('SC1'), fail('SC2')]), f.writer);
  f.comments.push(note(2, renderHandoff()));
  apply(f.gh, root, judgment(f.gh, [fail('SC1'), pass('SC2')]), f.writer);
  assert.match(f.issue.body, /\[ \] SC1.*\r\n- \[x\] SC2/);
  assert.equal(f.issue.state, 'open');
});

test('SC3/SC5 人工手测待确认时保留打开状态，确认后才勾选并关闭', () => {
  const f = github({ layer: 'cindy-mac' });
  assert.throws(() => confirmManual(f.gh, root, f.writer), /没有当前的待人工手测/);
  assert.throws(() => apply(f.gh, root, judgment(f.gh, [pass('SC1'), pass('SC2')]), f.writer), /只能填人工手测/);
  assert.deepEqual(writes(f.calls), []);
  const out = apply(f.gh, root, judgment(f.gh, [pass('SC1'), needsUser('SC2')]), f.writer);
  assert.deepEqual(out.manual.map(({ id }) => id), ['SC2']);
  assert.equal(f.comments[0].body.split('\n')[0], '[BUILD] 总 issue 验收 · 第 1 次：待人工手测');
  assert.match(f.issue.body, /\[x\] SC1.*\r\n- \[ \] SC2/);
  assert.equal(f.issue.state, 'open');
  assert.equal(confirmManual(f.gh, root, f.writer).state, 'closed');
  assert.match(f.issue.body, /\[x\] SC2/);
});

test('交接评论表情变化不影响手测确认，修改交接正文会让旧依据失效', () => {
  const handoff = note(1, renderHandoff());
  const f = github({ layer: 'cindy-mac', comments: [handoff] });
  apply(f.gh, root, judgment(f.gh, [pass('SC1'), needsUser('SC2')]), f.writer);
  const body = handoff.body;
  handoff.body += '\n变更了交接证据';
  assert.throws(() => confirmManual(f.gh, root, f.writer), /验收依据已变化/);
  handoff.body = body;
  handoff.reactions = { total_count: 1, '+1': 1 };
  assert.equal(confirmManual(f.gh, root, f.writer).state, 'closed');
});

test('SC4 第三次不通过停下找用户，不输出或刊登第三段修复要求', () => {
  const f = github({ comments: [
    note(1, '[BUILD] 总 issue 验收 · 第 1 次：不通过'),
    note(2, '[BUILD] 总 issue 验收 · 第 2 次：不通过'),
  ] });
  const result = apply(f.gh, root, judgment(f.gh, [pass('SC1'), fail('SC2')]), f.writer);
  assert.equal(result.action, '停下找用户');
  assert.equal(result.message, undefined);
  assert.equal(f.comments[2].body.split('\n')[0], '[BUILD] 总 issue 验收 · 第 3 次：不通过');
  assert.doesNotMatch(f.comments[2].body, /总 issue 修复要求/);
  assert.equal(f.issue.state, 'open');
});

test('SC6 按总 issue 的 owner 获取写令牌，报出缺安装与权限并拒绝个人账号兜底', () => {
  const f = github();
  const input = judgment(f.gh, [pass('SC1'), pass('SC2')]);
  assert.throws(() => apply(f.gh, root, input, (owner) => appWriter(owner, {
    tokenFor: (actualOwner, options) => {
      assert.equal(actualOwner, 'xindong');
      assert.deepEqual(options, { write: true, permissions: { issues: 'write' } });
      throw new Error('没有安装');
    },
    exec: () => assert.fail('缺令牌不能请求 GitHub'),
  })), /xindong.*Issues 写权限.*没有安装/);
  assert.deepEqual(writes(f.calls), []);
  const write = appWriter('xindong', {
    tokenFor: () => 'fixture-token',
    exec: (program, args, options) => {
      assert.equal(program, 'gh');
      assert.deepEqual(args, ['api', '-X', 'PATCH', rootPath, '--input', '-']);
      assert.equal(options.env.GH_TOKEN, 'fixture-token');
      assert.equal(options.env.GITHUB_TOKEN, undefined);
      throw Object.assign(new Error('denied'), { stderr: 'gh: Resource not accessible by integration (HTTP 403)' });
    },
  });
  assert.throws(() => write('PATCH', rootPath, { state: 'closed' }), /xindong.*Issues 写权限/);
});

test('正文更新失败后重跑同一份判定，复用已发评论并补完关闭', () => {
  const f = github();
  const input = judgment(f.gh, [pass('SC1'), pass('SC2')]);
  assert.throws(() => apply(f.gh, root, input, (owner) => {
    const write = f.writer(owner);
    return (method, path, data) => {
      if (method === 'PATCH') throw new Error('模拟写入失败');
      return write(method, path, data);
    };
  }), /模拟写入失败/);
  assert.equal(f.issue.state, 'open');
  assert.equal(f.comments.length, 1);
  assert.equal(apply(f.gh, root, input, f.writer).state, 'closed');
  assert.equal(f.comments.length, 1);
});

test('PR 重新打开、证据失效、非 BUILD 评论都无法提前关闭总 issue', () => {
  const f = github({ pr: { ...merged }, layer: 'paid' });
  const input = judgment(f.gh, [pass('SC1'), needsUser('SC2')]);
  apply(f.gh, root, input, f.writer);
  f.pr.state = 'open';
  f.pr.merged_at = null;
  assert.throws(() => apply(f.gh, root, input, f.writer), /验收依据已变化/);
  assert.throws(() => confirmManual(f.gh, root, f.writer), /验收依据已变化/);
  const spoofed = github({ comments: [note(1, '[BUILD] 总 issue 验收 · 第 1 次：待人工手测', now, user)] });
  assert.throws(() => confirmManual(spoofed.gh, root, spoofed.writer), /没有当前的待人工手测/);
  assert.equal(f.issue.state, 'open');
});

test('SC7 只扫描开着且全关子项的总 issue，尊重 24 小时窗口、新交接及每轮上限', () => {
  const issues = Array.from({ length: 8 }, (_, idx) => ({
    number: idx + 1, title, user, state: 'open', repository_url: url,
  }));
  issues[7].user = { login: 'other' };
  const recent = '2026-12-04T23:00:00Z';
  const old = '2026-12-04T00:00:00Z';
  const verdict = '[BUILD] 总 issue 验收 · 第 1 次：不通过';
  const result = scan((owner) => ([method, path]) => {
    assert.equal(owner, 'xindong');
    assert.equal(method, 'api');
    if (path.startsWith('search/issues?')) {
      assert.match(decodeURIComponent(path), /author:PraiseZhu org:xindong is:issue is:open/);
      return { items: issues, total_count: 8 };
    }
    const number = Number(/issues\/(\d+)/.exec(path)[1]);
    assert.ok(number <= 5, '第 3 个候选找到后停止');
    if (path.endsWith('/sub_issues?per_page=100')) {
      return [{ number: 11, repository_url: url, body: '', state: number === 1 ? 'open' : 'closed' }];
    }
    if (!path.includes('/comments?')) return issues[number - 1];
    if (number === 2) return [note(10, verdict, recent)];
    if (number === 3) return [note(10, verdict, recent), note(11, renderHandoff(), now)];
    // 12-13 起扫描只认比最新验收更新的交接：#4、#5 带新交接，#2 没有新交接所以静默。
    if (number === 4) return [note(10, verdict, old), note(11, renderHandoff(), now)];
    return [note(11, renderHandoff(), now)];
  }, { now: Date.parse(now), owners: ['xindong'] });
  assert.deepEqual(result.map(({ root: ref }) => ref), ['xindong/example#3', 'xindong/example#4', 'xindong/example#5']);
  assert.equal(result[0].message, '[BUILD] 存量扫描待验收 xindong/example#3');
});

test('章程缺少 lead_session 时不通过返回 action=新建 lead，SKILL 写明 2026-12-07 决定与原样重试', () => {
  const f = github();
  const out = apply(f.gh, root, judgment(f.gh, [pass('SC1'), fail('SC2')]), f.writer);
  assert.equal(out.action, '新建 lead');
  assert.equal(out.lead, null);
  assert.equal(out.message, '总 issue 修复要求 xindong/example#10 · 第 1 次\n- SC2：缺少结果；证据：复跑 exit 1');
  const skill = readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8');
  assert.doesNotMatch(skill, /缺原话时请用户提供/);
  assert.match(skill, /2026-12-07/);
  assert.match(skill, /原样提交/);
});

test('正文首行声明属于本总 issue 但未挂上的开着 issue 算未就绪并列出，无关引用不误报', () => {
  const mk = (number, body, extra = {}) => ({
    number,
    state: 'open',
    title: `[子] #${number}`,
    body,
    repository_url: url,
    html_url: `https://github.com/xindong/example/issues/${number}`,
    ...extra,
  });
  const searchItems = [
    mk(31, '> 子 issue · 总 issue xindong/example#10 · 并行组 E · 对应 1 个 PR', { title: '[子10/10] 热修回补' }),
    mk(32, '> 修正子 issue · 总 issue https://github.com/xindong/example/issues/10 · 对应 1 个 PR'),
    mk(33, '<!-- plan:v1 -->\n> 任务总 issue：#10。同仓短引用'),
    mk(20, '> 子 issue · 总 issue xindong/example#10 · 并行组 A', {
      repository_url: 'https://api.github.com/repos/xindong/other',
      html_url: 'https://github.com/xindong/other/issues/20',
    }),
    // 噪声项：均不得计入 unlinked_children
    mk(10, '> 总 issue · 子 issue 每个对应一个 PR', { title }),
    mk(11, '> 子 issue · 总 issue xindong/example#10'),
    mk(34, '> 子 issue · 总 issue xindong/example#10', { state: 'closed' }),
    mk(35, '> 独立 issue · 对应 1 个 PR · 关联总 issue #10（不属其子任务）'),
    mk(36, '> 关联项 · 总 issue xindong/example#10（不同 owner）'),
    mk(37, '> 子 issue · 关联总 issue xindong/example#10'),
    mk(38, '## 背景\n\n这里提到 总 issue xindong/example#10'),
    mk(39, '> 子 issue · 总 issue xindong/example#10', { pull_request: { url: `${url}/pulls/39` } }),
    mk(40, '> 子 issue · 总 issue xindong/example#999'),
    mk(41, '> 总 issue：xindong/example#10', { title: '[总] 另一个总单' }),
  ];
  const f = github({ searchItems });
  const inspected = inspect(f.gh, root);
  assert.equal(inspected.ready, false);
  assert.deepEqual(inspected.unlinked_children, [
    { ref: 'xindong/example#31', state: 'open', title: '[子10/10] 热修回补', url: 'https://github.com/xindong/example/issues/31' },
    { ref: 'xindong/example#32', state: 'open', title: '[子] #32', url: 'https://github.com/xindong/example/issues/32' },
    { ref: 'xindong/example#33', state: 'open', title: '[子] #33', url: 'https://github.com/xindong/example/issues/33' },
    { ref: 'xindong/other#20', state: 'open', title: '[子] #20', url: 'https://github.com/xindong/other/issues/20' },
  ]);
  assert.throws(
    () => apply(f.gh, root, withCloseout({ revision: inspected.revision, sc: [pass('SC1'), pass('SC2')] }), f.writer),
    /总 issue 未就绪.*漏挂.*xindong\/example#31/,
  );

  // 待人工手测之后若冒出漏挂的开着子 issue，confirmManual 也拒绝关闭
  const manualCase = github({ layer: 'cindy-mac' });
  apply(manualCase.gh, root, judgment(manualCase.gh, [pass('SC1'), needsUser('SC2')]), manualCase.writer);
  manualCase.searchItems.push(mk(31, '> 子 issue · 总 issue xindong/example#10 · 并行组 E'));
  manualCase.searchResponse.total_count = 1;
  assert.throws(() => confirmManual(manualCase.gh, root, manualCase.writer), /验收依据已变化/);
  assert.equal(manualCase.issue.state, 'open');

  // 搜索未完成时报错，不静默放行
  const incomplete = github({ incompleteSearch: true });
  assert.throws(() => inspect(incomplete.gh, root), /漏挂子 issue 搜索未完成/);
});

test('存量扫描跳过上次为待人工手测或不通过且 revision 未变的总 issue，变化或通过后正常提醒', () => {
  const old = '2026-12-03T00:00:00Z';
  const rootBody = [
    '## 整体验收',
    '- [ ] SC1 读取结果。验证：unit',
    '- [ ] SC2 操作结果。验证：cindy-mac',
    '',
  ].join('\n');
  const mkState = (num, { verdictResult, mutateBody = false, mutatePrHead = false, extraHandoff = false } = {}) => {
    const issueRef = `xindong/example#${num}`;
    const childNum = num * 100 + 1;
    const prNum = num * 100 + 2;
    const issueObj = { number: num, title, user, state: 'open', body: rootBody, repository_url: url };
    const childObj = { number: childNum, state: 'closed', body: '', repository_url: url };
    const prObj = {
      state: 'closed', merged_at: old, head: { sha: String(num).repeat(40).slice(0, 40) },
      html_url: `https://github.com/xindong/example/pull/${prNum}`,
    };
    const timeline = [{
      event: 'cross-referenced',
      source: { issue: { body: `任务 issue：xindong/example#${childNum}`, pull_request: { url: `${url}/pulls/${prNum}` } } },
    }];
    const searchKey = `search/issues?q=${encodeURIComponent(`is:issue is:open org:xindong in:body "总 issue" ${num}`)}&per_page=100&page=1`;
    const comments = [];
    const baseGh = ([, path]) => {
      if (path === `repos/xindong/example/issues/${num}`) return structuredClone(issueObj);
      if (path === `repos/xindong/example/issues/${num}/sub_issues?per_page=100`) return [structuredClone(childObj)];
      if (path === `repos/xindong/example/issues/${num}/comments?per_page=100&page=1`) return structuredClone(comments);
      if (path === `repos/xindong/example/issues/${childNum}/timeline?per_page=100&page=1`) return structuredClone(timeline);
      if (path === `repos/xindong/example/pulls/${prNum}`) return structuredClone(prObj);
      if (path === searchKey) return { items: [], total_count: 0, incomplete_results: false };
      throw new Error(`unexpected ${path}`);
    };
    const rev = inspect(baseGh, issueRef).revision;
    comments.push(note(10, `[BUILD] 总 issue 验收 · 第 1 次：${verdictResult}\n\n<!-- build-accept v1 ${rev} ${'d'.repeat(64)} -->`, old));
    if (mutateBody) issueObj.body += '\n补充说明\n';
    if (mutatePrHead) prObj.head.sha = 'f'.repeat(40);
    if (extraHandoff) comments.push(note(11, renderHandoff(), now));
    return { num, issueObj, childObj, prObj, timeline, comments, childNum, prNum };
  };

  const fixtures = new Map([
    [1, mkState(1, { verdictResult: '待人工手测' })],
    [2, mkState(2, { verdictResult: '不通过' })],
    [3, mkState(3, { verdictResult: '不通过', mutateBody: true, extraHandoff: true })],
    [4, mkState(4, { verdictResult: '待人工手测', mutatePrHead: true, extraHandoff: true })],
    [5, mkState(5, { verdictResult: '通过', extraHandoff: true })],
    [6, mkState(6, { verdictResult: '待人工手测', extraHandoff: true })],
  ]);

  const makeClient = (numbers) => (owner) => ([method, path]) => {
    assert.equal(owner, 'xindong');
    assert.equal(method, 'api');
    if (path.startsWith('search/issues?')) {
      const items = numbers.map((n) => fixtures.get(n).issueObj);
      return { items, total_count: items.length };
    }
    const prMatch = /^repos\/xindong\/example\/pulls\/(\d+)$/.exec(path);
    if (prMatch) {
      const item = [...fixtures.values()].find((entry) => entry.prNum === Number(prMatch[1]));
      return structuredClone(item.prObj);
    }
    const timelineMatch = /^repos\/xindong\/example\/issues\/(\d+)\/timeline\?/.exec(path);
    if (timelineMatch) {
      const item = [...fixtures.values()].find((entry) => entry.childNum === Number(timelineMatch[1]));
      return structuredClone(item.timeline);
    }
    const num = Number(/issues\/(\d+)/.exec(path)[1]);
    const item = fixtures.get(num);
    if (path.endsWith('/sub_issues?per_page=100')) return [structuredClone(item.childObj)];
    if (path.includes('/comments?')) return structuredClone(item.comments);
    return structuredClone(item.issueObj);
  };

  const first = scan(makeClient([1, 2, 3, 4, 5]), { now: Date.parse(now), owners: ['xindong'] });
  assert.deepEqual(first.map(({ root: ref }) => ref), ['xindong/example#3', 'xindong/example#4', 'xindong/example#5']);
  const second = scan(makeClient([1, 2, 6]), { now: Date.parse(now), owners: ['xindong'] });
  assert.deepEqual(second.map(({ root: ref }) => ref), ['xindong/example#6']);
});

test('#122 SC2 inspectPr 只读收集子 PR 事实：章程、归属、lead 判定、checks、local-review、依赖与 Mivo 标记', async (t) => {
  const head = 'a'.repeat(40);
  const oldHead = 'b'.repeat(40);
  const leadAddr = `${device}::lead-9`;
  const buildCharter = JSON.stringify({
    schema: 'approve-exec/charter@1',
    merge: { auto_request: true, bases: ['main'] },
    conflict: { same_file: 'serial' },
    prereview: 'feature',
    early_start: false,
    max_parallel: 4,
    manual_test: '用户',
    user_words: words,
    lead_session: leadAddr,
    acceptor_session: address,
  });
  const mkVerdict = (sha, prNum = 12) => `批准执行通过 xindong/example#11 PR #${prNum}（head ${sha}）\n\n<!-- approve-exec:event v1 ${JSON.stringify({
    type: 'verdict_pass', ref: 'xindong/example#11', pr: prNum, head: sha, at: now, id: '1234567890abcdef',
  })} -->`;

  function prFixture({
    repo = 'xindong/example',
    charterComment = `<!-- approve-exec:charter v1 ${buildCharter} -->`,
    prBody = `任务 issue：${repo}#11\n## 验收对照\n| SC1 | 通过 | unit pass |`,
    prHead = head,
    verdictHead = head,
    labels = [],
    author = 'PraiseZhu',
    base = 'main',
    checkRuns = [
      { id: 1, name: 'ci', status: 'completed', conclusion: 'success', head_sha: head, app: { id: 15368 }, html_url: 'https://github.com/run/1' },
      {
        id: 2, name: 'local-review', status: 'completed', conclusion: 'success', head_sha: head,
        app: { id: 5356740 }, external_id: 'tier=single', started_at: '2026-12-05T00:50:00Z', completed_at: '2026-12-05T01:00:00Z',
        output: { summary: 'head: ' + head + '\n单审: opus / success\nP0: 0 / P1: 0 / P2: 0' },
        html_url: 'https://github.com/run/2',
      },
    ],
    localReviewRuns = null,
    issueEvents = [],
    pushedAt = '2026-12-05T00:30:00Z',
    commitStatus = { state: 'success', total_count: 0, statuses: [] },
    childBody = '## 依赖\n无\n## 验收标准\n- [x] SC1 行为通过。验证：unit\n- [ ] SC2 真机手测。验证：cindy-mac',
    depMerged = true,
  } = {}) {
    const calls = [];
    const lrRuns = localReviewRuns ?? checkRuns.filter((run) => run.name === 'local-review');
    const responses = {
      [`repos/${repo}/issues/10`]: { title, state: 'open', body: '## 整体验收\n- [ ] SC1 总验收。验证：unit' },
      [`repos/${repo}/issues/10/sub_issues?per_page=100`]: [{
        number: 11, state: 'open', title: '[子1/1] 改动', body: childBody,
        repository_url: `https://api.github.com/repos/${repo}`,
        html_url: `https://github.com/${repo}/issues/11`,
      }],
      [`repos/${repo}/issues/10/comments?per_page=100&page=1`]: charterComment ? [note(1, charterComment)] : [],
      [`repos/${repo}/pulls/12`]: {
        number: 12, state: 'open', draft: false, merged_at: null,
        user: { login: author }, base: { ref: base }, head: { sha: prHead, ref: 'feature' },
        mergeable: true, mergeable_state: 'clean', labels, body: prBody,
        html_url: `https://github.com/${repo}/pull/12`,
      },
      [`repos/${repo}/issues/11/comments?per_page=100&page=1`]: verdictHead ? [note(2, mkVerdict(verdictHead).replaceAll('xindong/example', repo))] : [],
      [`repos/${repo}/commits/${prHead}/check-runs?per_page=100&page=1`]: { total_count: checkRuns.length, check_runs: checkRuns },
      [`repos/${repo}/commits/${prHead}/check-runs?check_name=local-review&filter=all&per_page=100&page=1`]: { total_count: lrRuns.length, check_runs: lrRuns },
      [`repos/${repo}/commits/${prHead}/status`]: commitStatus,
      [`repos/${repo}/issues/12/events?per_page=100&page=1`]: issueEvents,
      [`repos/${repo}/activity?ref=refs%2Fheads%2Ffeature&per_page=100`]: [
        { after: prHead, timestamp: pushedAt },
      ],
      [`repos/${repo.toLowerCase()}/pulls/8`]: { merged_at: depMerged ? now : null },
    };
    const gh = (args) => {
      assert.equal(args[0], 'api');
      assert.notEqual(args[1], '-X', 'inspectPr 不得执行任何写操作');
      const path = args[1];
      assert.ok(Object.hasOwn(responses, path), `unexpected GET ${path}`);
      calls.push(path);
      return structuredClone(responses[path]);
    };
    return { gh, calls };
  }

  // 1) 完整通过态（BUILD 章程 + 当前 head 过 lead 判定 + local-review single 通过 + CI 绿 + 子 issue SC）
  const ok = prFixture();
  const res = inspectPr(ok.gh, root, 'xindong/example#12');
  assert.equal(res.charter.from_build, true);
  assert.equal(res.charter.lead_session, leadAddr);
  assert.equal(res.charter.acceptor_session, address);
  assert.equal(res.belongs_to_root, true);
  assert.equal(res.lead_verdict.matches_current_head, true);
  assert.equal(res.checks.all_completed, true);
  assert.equal(res.checks.all_green, true);
  assert.equal(res.local_review.tier, 'single');
  assert.equal(res.local_review.stale, false);
  assert.match(res.local_review.summary, /单审: opus/);
  assert.deepEqual(res.merge_blockers, []);
  assert.deepEqual(res.child.sc.map(({ id, checked, manual }) => [id, checked, manual]), [
    ['SC1', true, false],
    ['SC2', false, true],
  ]);

  // 2) head 变化后 lead_verdict.matches_current_head 为 false
  const moved = prFixture({ verdictHead: oldHead });
  assert.equal(inspectPr(moved.gh, root, 'xindong/example#12').lead_verdict.matches_current_head, false);

  // 3) local-review 档位标签在检查后变更 → stale: true 且 all_green: false
  const stale = prFixture({
    issueEvents: [{ event: 'labeled', label: { name: '审查:单审+e2e' }, created_at: '2026-12-05T02:00:00Z' }],
  });
  const staleRes = inspectPr(stale.gh, root, 'xindong/example#12');
  assert.equal(staleRes.local_review.stale, true);
  assert.match(staleRes.local_review.reason, /档位标签/);
  assert.equal(staleRes.checks.all_green, false);

  // 3b) 档位标签在 [started_at, completed_at] 窗口内变更（started_at=00:50 < event=00:55 < completed_at=01:00）→ 也判 stale: true 且 all_green: false
  const midWindowStale = prFixture({
    issueEvents: [{ event: 'labeled', label: { name: '审查:单审+e2e' }, created_at: '2026-12-05T00:55:00Z' }],
  });
  const midRes = inspectPr(midWindowStale.gh, root, 'xindong/example#12');
  assert.equal(midRes.local_review.stale, true);
  assert.match(midRes.local_review.reason, /档位标签/);
  assert.equal(midRes.checks.all_green, false);

  // 3c) filter=all 查到更新的 queued local-review 检查，即便默认 check-runs 只见旧 success → all_completed/all_green 均为 false
  const queuedNewer = prFixture({
    localReviewRuns: [
      {
        id: 2, name: 'local-review', status: 'completed', conclusion: 'success', head_sha: head,
        app: { id: 5356740 }, external_id: 'tier=single', started_at: '2026-12-05T00:50:00Z', completed_at: '2026-12-05T01:00:00Z',
        output: { summary: 'old pass' }, html_url: 'https://github.com/run/2',
      },
      {
        id: 3, name: 'local-review', status: 'queued', conclusion: null, head_sha: head,
        app: { id: 5356740 }, external_id: 'tier=full', started_at: '2026-12-05T01:05:00Z', completed_at: null,
        output: { summary: '' }, html_url: 'https://github.com/run/3',
      },
    ],
  });
  const queuedRes = inspectPr(queuedNewer.gh, root, 'xindong/example#12');
  assert.equal(queuedRes.local_review.id, 3);
  assert.equal(queuedRes.local_review.tier, 'full');
  assert.equal(queuedRes.local_review.status, 'queued');
  assert.equal(queuedRes.checks.all_completed, false);
  assert.equal(queuedRes.checks.all_green, false);

  // 4) 无 local-review、有未合入依赖、非 BUILD 章程
  const nonBuildCharter = JSON.stringify({ ...JSON.parse(buildCharter), acceptor_session: undefined });
  const blocked = prFixture({
    charterComment: `<!-- approve-exec:charter v1 ${nonBuildCharter} -->`,
    prBody: '任务 issue：xindong/example#11\n合并顺序：等 #8 合入后',
    checkRuns: [{ id: 1, name: 'ci', status: 'completed', conclusion: 'success', head_sha: head, app: { id: 15368 } }],
    depMerged: false,
  });
  const blockedRes = inspectPr(blocked.gh, root, 'xindong/example#12');
  assert.equal(blockedRes.charter.from_build, false);
  assert.equal(blockedRes.local_review, null);
  assert.equal(blockedRes.checks.all_green, true);
  assert.deepEqual(blockedRes.merge_blockers, ['PR xindong/example#8']);

  // 5) Mivo PR 无「合并顺序」但有 review:merge-ready
  const mivo = prFixture({
    repo: 'xindong/mivo-canvas-plugin',
    prBody: '任务 issue：xindong/mivo-canvas-plugin#11',
    labels: [{ name: 'review:merge-ready' }],
    checkRuns: [{ id: 1, name: 'ci', status: 'completed', conclusion: 'success', head_sha: head, app: { id: 15368 } }],
  });
  const mivoRes = inspectPr(mivo.gh, 'xindong/mivo-canvas-plugin#10', 'xindong/mivo-canvas-plugin#12');
  assert.equal(mivoRes.pr.has_merge_ready_label, true);
  assert.equal(mivoRes.pr.has_valid_merge_order, false);

  // 6) PR 不属于总 issue 的子 issue
  const outsider = prFixture({ prBody: '任务 issue：xindong/example#999' });
  const outsiderRes = inspectPr(outsider.gh, root, 'xindong/example#12');
  assert.equal(outsiderRes.belongs_to_root, false);
  assert.equal(outsiderRes.child, null);
  assert.equal(outsiderRes.lead_verdict.matches_current_head, false);

  // 7) 无任何检查时 all_green 为 false
  const emptyChecks = prFixture({ checkRuns: [], commitStatus: { state: 'pending', total_count: 0, statuses: [] } });
  assert.equal(inspectPr(emptyChecks.gh, root, 'xindong/example#12').checks.all_green, false);

  // BUILD 链路的合并前验收归 Lead，保留专仓的标签和合并条件。
  assert.deepEqual(res.premerge_scope, { eligible: false, kind: 'lead_review', reason: 'BUILD 只验最终交付' });
  assert.deepEqual(mivoRes.premerge_scope, { eligible: false, kind: 'lead_review', reason: 'BUILD 只验最终交付' });
  for (const [mivoRepo, label] of [
    ['xindong/mivo-canvas-plugin', 'review:merge-ready'],
    ['xindong/cindy-mivo-plugin', 'mivo-review:merge-ready'],
  ]) {
    const noOrder = prFixture({
      repo: mivoRepo,
      prBody: `任务 issue：${mivoRepo}#11`,
      labels: [{ name: label }],
      issueEvents: [{ event: 'labeled', label: { name: label }, actor: { login: 'praisebuild[bot]' }, created_at: '2026-12-05T01:10:00Z' }],
      checkRuns: [{ id: 1, name: 'ci', status: 'completed', conclusion: 'success', head_sha: head, app: { id: 15368 } }],
    });
    const noOrderRes = inspectPr(noOrder.gh, `${mivoRepo}#10`, `${mivoRepo}#12`);
    assert.equal(noOrderRes.pr.has_merge_ready_label, true, mivoRepo);
    const manualKind = label === 'review:merge-ready' ? 'mivo_no_order' : 'mivo_manual';
    assert.deepEqual(noOrderRes.premerge_scope, { eligible: false, kind: 'lead_review', reason: 'BUILD 只验最终交付' }, mivoRepo);

    const withOrder = {
      repo: mivoRepo,
      prBody: `任务 issue：${mivoRepo}#11\n合并顺序：无`,
      labels: [{ name: label }],
      checkRuns: [{ id: 1, name: 'ci', status: 'completed', conclusion: 'success', head_sha: head, app: { id: 15368 } }],
      issueEvents: [{ event: 'labeled', label: { name: label }, actor: { login: 'praisebuild[bot]' }, created_at: '2026-12-05T01:10:00Z' }],
    };
    const mivoWithOrder = prFixture(withOrder);
    const mivoAutoRes = inspectPr(mivoWithOrder.gh, `${mivoRepo}#10`, `${mivoRepo}#12`);
    assert.equal(mivoAutoRes.premerge_scope.eligible, false, mivoRepo);
    assert.equal(mivoAutoRes.premerge_scope.kind, 'lead_review', mivoRepo);
    const prevAuthors = process.env.MIVO_NO_ORDER_AUTHORS;
    process.env.MIVO_NO_ORDER_AUTHORS = 'maintainer-c';
    try {
    for (const overrides of [
      { author: 'praise-qa[bot]' },
      { author: 'maintainer-c' },
      { base: 'integration/s1' },
    ]) {
      const candidate = prFixture({ ...withOrder, ...overrides });
      const result = inspectPr(candidate.gh, `${mivoRepo}#10`, `${mivoRepo}#12`);
      const scope = result.premerge_scope;
      assert.equal(scope.eligible, false, `${mivoRepo} ${JSON.stringify(overrides)}`);
      assert.equal(scope.kind, 'lead_review');
    }
    } finally {
      if (prevAuthors === undefined) delete process.env.MIVO_NO_ORDER_AUTHORS;
      else process.env.MIVO_NO_ORDER_AUTHORS = prevAuthors;
    }
  }
  const newRepo = 'xindong/cindy-mivo-plugin';
  const newLabel = 'mivo-review:merge-ready';
  const inspectNewRepo = (options) => inspectPr(prFixture({ repo: newRepo, ...options }).gh, `${newRepo}#10`, `${newRepo}#12`);
  for (const [name, actor, pushedAt, reason] of [
    ['过期挂标', 'praisebuild[bot]', '2026-12-05T01:11:00Z', /挂标时间未晚于/],
    ['非 PraiseBuild 挂标', 'github-actions[bot]', '2026-12-05T00:30:00Z', /须由 praisebuild/],
    ['读不到推送时间', 'praisebuild[bot]', null, /读不到当前 head 的推送时间/],
  ]) {
    await t.test(`inspectPr：新仓${name}时 has_merge_ready_label 为 false`, () => {
      const result = inspectNewRepo({
        labels: [{ name: newLabel }],
        issueEvents: [
          { event: 'labeled', label: { name: newLabel }, actor: { login: 'praisebuild[bot]' }, created_at: '2026-12-05T01:08:00Z' },
          { event: 'unlabeled', label: { name: newLabel }, actor: { login: 'praisebuild[bot]' }, created_at: '2026-12-05T01:09:00Z' },
          { event: 'labeled', label: { name: newLabel }, actor: { login: actor }, created_at: '2026-12-05T01:10:00Z' },
        ],
        pushedAt,
      });
      assert.equal(result.pr.has_merge_ready_label, false);
      assert.match(result.pr.merge_ready_label_reason, reason);
      assert.deepEqual(result.premerge_scope, { eligible: false, kind: 'lead_review', reason: 'BUILD 只验最终交付' });
    });
  }
  await t.test('inspectPr：新仓未挂标但符合自动接单结构时仍属 mivo_auto', () => {
    const result = inspectNewRepo({ prBody: `任务 issue：${newRepo}#11\n合并顺序：无` });
    assert.equal(result.pr.has_merge_ready_label, false);
    assert.equal(result.premerge_scope.kind, 'lead_review');
    assert.equal(result.premerge_scope.eligible, false);
  });
  // #156：BUILD 开出的 run（含 acceptor_session）不再按仓排除；非 BUILD run 保留排除名单与 other_owner 校验
  for (const repo of ['xindong/mivo-canvas', 'xindong/xdmaker', 'makecindy/cindy', 'otherorg/app']) {
    const withBuild = prFixture({
      repo,
      prBody: `任务 issue：${repo}#11`,
      checkRuns: [{ id: 1, name: 'ci', status: 'completed', conclusion: 'success', head_sha: head, app: { id: 15368 } }],
    });
    const outBuild = inspectPr(withBuild.gh, `${repo}#10`, `${repo}#12`);
    assert.deepEqual(outBuild.premerge_scope, { eligible: false, kind: 'lead_review', reason: 'BUILD 只验最终交付' }, repo);

    const nonBuildCharter = JSON.stringify({
      schema: 'approve-exec/charter@1',
      merge: { auto_request: true, bases: ['main'] },
      conflict: { same_file: 'serial' },
      prereview: 'feature',
      early_start: false,
      max_parallel: 4,
      manual_test: '用户',
      user_words: words,
      lead_session: leadAddr,
    });
    const withoutBuild = prFixture({
      repo,
      charterComment: `<!-- approve-exec:charter v1 ${nonBuildCharter} -->`,
      prBody: `任务 issue：${repo}#11`,
      checkRuns: [{ id: 1, name: 'ci', status: 'completed', conclusion: 'success', head_sha: head, app: { id: 15368 } }],
    });
    const outNonBuild = inspectPr(withoutBuild.gh, `${repo}#10`, `${repo}#12`);
    assert.equal(outNonBuild.premerge_scope.eligible, false, repo);
    assert.equal(outNonBuild.premerge_scope.kind, repo === 'otherorg/app' ? 'other_owner' : 'excluded', repo);
  }
  const personal = prFixture({
    repo: 'PraiseZhu/ai-workspace',
    prBody: '任务 issue：PraiseZhu/ai-workspace#11',
    checkRuns: [{ id: 1, name: 'ci', status: 'completed', conclusion: 'success', head_sha: head, app: { id: 15368 } }],
  });
  const personalOut = inspectPr(personal.gh, 'PraiseZhu/ai-workspace#10', 'PraiseZhu/ai-workspace#12');
  assert.equal(personalOut.premerge_scope.eligible, false);
  assert.equal(personalOut.premerge_scope.kind, 'lead_review');
});

test('#122 SC2/SC3 CLI --pr 参数互斥与空值拒绝，SKILL.md 与 README.md 写清合并前验收和自动化残留回查', () => {
  const script = fileURLToPath(new URL('../scripts/accept.mjs', import.meta.url));
  for (const [args, message] of [
    [['--pr', ''], /--pr 需要非空的 PR 引用/],
    [['--pr', '  '], /--pr 需要非空的 PR 引用/],
    [['--pr', 'xindong/example#12', '--manual-confirmed'], /用法：accept\.mjs/],
    [['--pr', 'xindong/example#12', '--apply', 'x.json'], /用法：accept\.mjs/],
  ]) {
    const result = spawnSync(process.execPath, [script, root, ...args], {
      encoding: 'utf8',
      env: { APPROVE_EXEC_STATE_DIR: script },
    });
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, message);
  }
  const skill = readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8');
  for (const must of [
    '四种 BUILD 消息',
    '[批准执行] 交接验收',
    '[批准执行] 需要用户点名',
    '[批准执行] 改总 issue 范围',
    '[批准执行] 事故或卡住',
    'BUILD 只验收总 issue，不处理子 PR 合并授权',
    'accept.mjs <总 issue> --apply',
    '回查本 run 自动化残留',
    '自动化删除清单',
    'schedule_list',
    '不计入不通过次数',
    '三行开工消息末尾附上',
  ]) {
    assert.ok(skill.includes(must), `build-accept SKILL.md 缺少「${must}」`);
  }
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  assert.match(readme, /accept\.mjs 'owner\/repo#123' --pr 'owner\/repo#456'/);
  assert.match(readme, /自动化删除清单/);
});

test('#126 SC1 lead 自动置顶、换 lead 先取消旧置顶、关总 issue 输出 lead_cleanup（先取消置顶再归档）且文档同步', t => {
  installBindings(t);
  const oldLead = `${'d'.repeat(64)}::lead-old-1`;
  const projectPath = '/repos/ai-workspace';

  // startRequest 带 --project 与 --replace-lead 时输出 project_path 和 pin_action.unpin_previous_lead
  const replaced = startRequest({
    childCount: 0,
    root,
    device,
    acceptor: address,
    userWords: words,
    project: projectPath,
    replaceLead: oldLead,
    rootTitle: title,
    now,
  });
  assert.equal(replaced.project_path, projectPath);
  assert.deepEqual(replaced.pin_action, {
    unpin_previous_lead: oldLead,
    pin_new_lead: true,
    verify_tool: 'get_task_digest',
    expect_pinned: true,
  });

  // 非法 --project / --replace-lead 拒绝
  for (const badProject of ['', '   ', 'relative/project']) {
    assert.throws(
      () => startRequest({ childCount: 0, root, device, acceptor: address, userWords: words, project: badProject, rootTitle: title, now }),
      /--project/,
    );
  }
  for (const badLead of ['', 'lead-only', `${'g'.repeat(64)}::lead-1`, `${'a'.repeat(63)}::lead-1`]) {
    assert.throws(
      () => startRequest({ childCount: 0, root, device, acceptor: address, userWords: words, replaceLead: badLead, rootTitle: title, now }),
      /--replace-lead/,
    );
  }

  // CLI 透传 --project 与 --replace-lead，非法参数退出 2
  const script = fileURLToPath(new URL('../scripts/start.mjs', import.meta.url));
  const fixtureDir = mkdtempSync(join(tmpdir(), 'lead-subs-'));
  const subPath = join(fixtureDir, 'subs.json');
  writeFileSync(subPath, JSON.stringify({ [`api ${rootPath}`]: {title,body:""}, [`api ${rootPath}/sub_issues?per_page=100`]: [] }));
  const baseArgs = [script, ...startReceiptArgs(), root, '--gh-fixture', subPath, '--device', device, '--acceptor-session', address, '--user-words', words, '--name', '试跑', '--now', now];
  const cliOk = spawnSync(process.execPath, [...baseArgs, '--project', projectPath, '--replace-lead', oldLead], { encoding: 'utf8' });
  assert.equal(cliOk.status, 0, cliOk.stderr);
  const parsed = JSON.parse(cliOk.stdout);
  assert.equal(parsed.project_path, projectPath);
  assert.deepEqual(parsed.pin_action, {
    unpin_previous_lead: oldLead,
    pin_new_lead: true,
    verify_tool: 'get_task_digest',
    expect_pinned: true,
  });
  for (const extra of [['--project', 'rel/path'], ['--replace-lead', 'not-an-address']]) {
    const cliBad = spawnSync(process.execPath, [...baseArgs, ...extra], { encoding: 'utf8' });
    assert.equal(cliBad.status, 2, cliBad.stderr);
    assert.equal(cliBad.stdout, '');
  }

  rmSync(fixtureDir, { recursive: true, force: true });
  // accept.mjs --apply 通过关总 issue（含已关闭重试）输出 lead_cleanup；未通过或待人工手测时不输出 lead_cleanup
  const charterBody = `<!-- approve-exec:charter v1 ${JSON.stringify({
    schema: 'approve-exec/charter@1', merge: { auto_request: true, bases: ['main'] }, conflict: { same_file: 'serial' },
    prereview: 'feature', early_start: false, max_parallel: 4, manual_test: '用户',
    acceptor_session: address, lead_session: oldLead, user_words: words,
  })} -->`;
  const fPass = github({ comments: [note(1, charterBody)] });
  const passInput = judgment(fPass.gh, [pass('SC1'), pass('SC2')]);
  const closedOut = apply(fPass.gh, root, passInput, fPass.writer);
  assert.equal(closedOut.state, 'closed');
  assert.deepEqual(closedOut.lead_cleanup, {
    lead_session: oldLead,
    unpin_first: true,
    archive_after_unpin: true,
  });
  // 已关闭重试同样返回 lead_cleanup
  const retryClosedOut = apply(fPass.gh, root, passInput, fPass.writer);
  assert.deepEqual(retryClosedOut.lead_cleanup, {
    lead_session: oldLead,
    unpin_first: true,
    archive_after_unpin: true,
  });

  // 无章程的总 issue 关闭时 lead_cleanup 为 null
  const fNoCharter = github();
  const noCharterClosed = apply(fNoCharter.gh, root, judgment(fNoCharter.gh, [pass('SC1'), pass('SC2')]), fNoCharter.writer);
  assert.equal(noCharterClosed.state, 'closed');
  assert.equal(noCharterClosed.lead_cleanup, null);

  // 不通过时不输出 lead_cleanup
  const fFail = github({ comments: [note(1, charterBody)] });
  const failOut = apply(fFail.gh, root, judgment(fFail.gh, [pass('SC1'), fail('SC2')]), fFail.writer);
  assert.equal(failOut.state, 'open');
  assert.equal('lead_cleanup' in failOut, false);

  // 待人工手测时不输出 lead_cleanup；--manual-confirmed 关总 issue（及已关闭重试）输出 lead_cleanup
  const fManual = github({ layer: 'cindy-mac', comments: [note(1, charterBody)] });
  const manualPending = apply(fManual.gh, root, judgment(fManual.gh, [pass('SC1'), needsUser('SC2')]), fManual.writer);
  assert.equal(manualPending.state, 'open');
  assert.equal('lead_cleanup' in manualPending, false);
  const manualClosed = confirmManual(fManual.gh, root, fManual.writer);
  assert.equal(manualClosed.state, 'closed');
  assert.deepEqual(manualClosed.lead_cleanup, {
    lead_session: oldLead,
    unpin_first: true,
    archive_after_unpin: true,
  });
  const manualRetry = confirmManual(fManual.gh, root, fManual.writer);
  assert.deepEqual(manualRetry.lead_cleanup, {
    lead_session: oldLead,
    unpin_first: true,
    archive_after_unpin: true,
  });

  // 文档同步检查
  const skill = readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8');
  for (const must of [
    'pin_sessions',
    'unpin_sessions',
    'get_task_digest',
    'pinned === true',
    'pin_action',
    '--replace-lead',
    '--project',
    'lead_cleanup',
    '跳过置顶的会话',
    '不拼本机 `deviceId::`',
    '去掉 `<deviceId>::` 前缀传裸 `<sessionId>`',
  ]) {
    assert.ok(skill.includes(must), `build-accept SKILL.md 缺少「${must}」`);
  }
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  for (const must of ['--project', '--replace-lead', 'pin_action', 'lead_cleanup', 'unpin_sessions', '不拼本机 `deviceId::`']) {
    assert.ok(readme.includes(must), `build-accept README.md 缺少「${must}」`);
  }
});

test('#139 SC1 真机层（cindy-mac / cindy-windows / cindy-linux）带自动化证据可直接判通过、关闭总 issue 并标出自动化证据与来源', () => {
  for (const [layer, label] of [
    ['cindy-mac', 'M4 PRO 同步管家 state/last_sync_report.json'],
    ['cindy-windows', 'fleet-pr-test.sh run win exit 0（PC 装配空跑 JSON 无报错）'],
    ['cindy-linux', 'GitHub Actions / cindy-cloud 自动化检查日志 run #9001'],
  ]) {
    const source = label;
    const f = github({ layer });
    const inspected = inspect(f.gh, root);
    assert.equal(inspected.sc[1].layer, layer);
    assert.equal(inspected.sc[1].allow_auto_evidence, true);
    const input = judgment(f.gh, [
      pass('SC1'),
      { id: 'SC2', result: '通过', evidence_kind: 'auto', evidence_source: source, evidence: `${layer} 自动化结果全绿` },
    ]);
    const out = apply(f.gh, root, input, f.writer);
    assert.equal(out.result, '通过', layer);
    assert.equal(out.state, 'closed', layer);
    assert.equal(f.issue.state, 'closed', layer);
    assert.equal(f.issue.state_reason, 'completed', layer);
    assert.match(f.issue.body, /\[x\] SC1.*\r\n- \[x\] SC2/);
    assert.equal(f.comments.length, 1);
    assert.equal(f.comments[0].body.split('\n')[0], '[BUILD] 总 issue 验收 · 第 1 次：通过');
    assert.ok(f.comments[0].body.includes('自动化证据'), `${layer} 验收评论应标出「自动化证据」`);
    assert.ok(f.comments[0].body.includes(source), `${layer} 验收评论应包含来源原文`);
    // 同一判定重试应保持幂等
    const retry = apply(f.gh, root, input, f.writer);
    assert.equal(retry.state, 'closed');
    assert.equal(f.comments.length, 1);
  }
});

test('#139 SC2 SC 原文标明「证据：看画面」时即使带 evidence_kind=auto 也拒判通过，手测流程保持不变', () => {
  for (const [layer, line] of [
    ['cindy-mac', '- [ ] SC2 确认画布配色。验证：cindy-mac，证据：看画面'],
    ['cindy-windows', '- [ ] SC2 确认弹窗布局。验证：cindy-windows，证据: 看画面'],
    ['cindy-linux', '- [ ] SC2 确认桌面图标。验证：cindy-linux（证据：看画面）'],
  ]) {
    const f = github({ layer });
    f.issue.body = ['## 整体验收', '- [ ] SC1 读取结果。验证：unit', line, '## 子 issue', '- [ ] xindong/example#11', ''].join('\r\n');
    assert.equal(inspect(f.gh, root).sc[1].allow_auto_evidence, false, layer);
    assert.throws(
      () => apply(f.gh, root, judgment(f.gh, [
        pass('SC1'),
        { id: 'SC2', result: '通过', evidence_kind: 'auto', evidence_source: '脚本日志', evidence: '已跑完' },
      ]), f.writer),
      /证据：看画面.*只能填人工手测或不通过/,
      layer,
    );
    assert.deepEqual(writes(f.calls), [], `${layer} 报错时不应写入 GitHub`);
  }

  // cindy-mac 标明「证据：看画面」走「人工手测」→「待人工手测」→ --manual-confirmed 闭环
  const f = github({ layer: 'cindy-mac' });
  f.issue.body = [
    '## 整体验收',
    '- [ ] SC1 读取结果。验证：unit',
    '- [ ] SC2 确认画布配色。验证：cindy-mac，证据：看画面',
    '## 子 issue',
    '- [ ] xindong/example#11',
    '',
  ].join('\r\n');
  const pending = apply(f.gh, root, judgment(f.gh, [pass('SC1'), needsUser('SC2')]), f.writer);
  assert.equal(pending.result, '待人工手测');
  assert.equal(pending.action, '等待用户手测');
  assert.equal(pending.state, 'open');
  assert.equal(f.issue.state, 'open');
  const closed = confirmManual(f.gh, root, f.writer);
  assert.equal(closed.state, 'closed');
  assert.equal(f.issue.state, 'closed');
  assert.match(f.issue.body, /\[x\] SC1.*\r\n- \[x\] SC2/);
});

test('#139 SC3 paid 层无论是否带 evidence_kind 都不能直接判通过', () => {
  const f = github({ layer: 'paid' });
  assert.equal(inspect(f.gh, root).sc[1].allow_auto_evidence, false);
  assert.throws(
    () => apply(f.gh, root, judgment(f.gh, [pass('SC1'), pass('SC2')]), f.writer),
    /paid.*只能填人工手测或不通过/,
  );
  assert.throws(
    () => apply(f.gh, root, judgment(f.gh, [
      pass('SC1'),
      { id: 'SC2', result: '通过', evidence_kind: 'auto', evidence_source: '计费接口日志', evidence: '调用成功' },
    ]), f.writer),
    /paid.*只能填人工手测或不通过/,
  );
  assert.deepEqual(writes(f.calls), []);
});

test('#139 SC4 真机层填通过但缺 evidence_kind=auto 或 evidence_source 为空/空白时报错并指明两个字段名', () => {
  const badRows = [
    { id: 'SC2', result: '通过', evidence: '有结果' },
    { id: 'SC2', result: '通过', evidence_source: 'report.json', evidence: '有结果' },
    { id: 'SC2', result: '通过', evidence_kind: 'manual', evidence_source: 'report.json', evidence: '有结果' },
    { id: 'SC2', result: '通过', evidence_kind: 'auto', evidence: '有结果' },
    { id: 'SC2', result: '通过', evidence_kind: 'auto', evidence_source: '', evidence: '有结果' },
    { id: 'SC2', result: '通过', evidence_kind: 'auto', evidence_source: '   \t\n ', evidence: '有结果' },
    { id: 'SC2', result: '通过', evidence_kind: 'auto', evidence_source: 123, evidence: '有结果' },
  ];
  for (const layer of ['cindy-mac', 'cindy-windows', 'cindy-linux']) {
    for (const bad of badRows) {
      const f = github({ layer });
      assert.throws(
        () => apply(f.gh, root, judgment(f.gh, [pass('SC1'), bad]), f.writer),
        (err) => {
          assert.match(err.message, /evidence_kind/);
          assert.match(err.message, /evidence_source/);
          return true;
        },
        `${layer} ${JSON.stringify(bad)}`,
      );
      assert.deepEqual(writes(f.calls), []);
    }
  }
});

test('#139 SC5 PraiseZhu/ai-workspace#141 真实形状回放夹具：SC4(cindy-mac) 与 SC5(cindy-windows) 带自动化证据直接判通过', () => {
  const f = github({ comments: [note(1, renderHandoff())] });
  f.issue.title = '[总] 工作台测试改造：合并前后的测试全部自动化，补上同步后自检';
  f.issue.body = [
    '## 整体验收',
    '- [ ] SC1 在 main 上跑 `python3 .github/ci/check-content.py backup`：退出码 0；GitHub CI 通过。验证：static',
    '- [ ] SC2 三类配置错都有单测覆盖。验证：unit',
    '- [ ] SC3 后续工作台 PR 合并前 `local-review` 的 e2e 证据为灰盒脚本 exitCode 0。验证：github-live',
    '- [ ] SC4 全部子 PR 合入后触发五机同步：`last_sync_report.json` status 为 OK、5 台在线、B1 自检 0 问题。验证：cindy-mac、cindy-windows（同步管家自动跑，不是人工手测）',
    '- [ ] SC5 M3 MAX、M4 PRO 各连 PC 10 次成功；灰盒 G6 在 PC 空跑装配 exit 0、无 `codexConfigError`。验证：cindy-windows',
    '## 子 issue',
    '- [x] xindong/example#11',
    '',
  ].join('\r\n');

  const inspected = inspect(f.gh, root);
  assert.deepEqual(
    inspected.sc.map(({ id, layer, allow_auto_evidence }) => [id, layer, allow_auto_evidence]),
    [
      ['SC1', 'static', false],
      ['SC2', 'unit', false],
      ['SC3', 'github-live', false],
      ['SC4', 'cindy-mac', true],
      ['SC5', 'cindy-windows', true],
    ],
  );

  const sc4Source = 'M4 PRO 同步管家 state/last_sync_report.json';
  const sc5Source = 'PR #151 local-review e2e（G6）与 M3 MAX / M4 PRO 连 PC 20/20 日志';
  const out = apply(f.gh, root, judgment(f.gh, [
    pass('SC1'),
    pass('SC2'),
    pass('SC3'),
    { id: 'SC4', result: '通过', evidence_kind: 'auto', evidence_source: sc4Source, evidence: 'status OK，5 台在线，5 台自检 pass' },
    { id: 'SC5', result: '通过', evidence_kind: 'auto', evidence_source: sc5Source, evidence: '20/20 成功，G6 exit 0 无 codexConfigError' },
  ]), f.writer);

  assert.equal(out.result, '通过');
  assert.equal(out.state, 'closed');
  assert.equal('action' in out, false);
  assert.equal(f.issue.state, 'closed');
  for (const id of ['SC1', 'SC2', 'SC3', 'SC4', 'SC5']) {
    assert.match(f.issue.body, new RegExp(`\\[x\\] ${id}\\b`));
  }
  const comment = f.comments.at(-1).body;
  assert.equal(comment.split('\n')[0], '[BUILD] 总 issue 验收 · 第 1 次：通过');
  assert.ok(comment.includes(`- SC4 通过（自动化证据；来源：${sc4Source}）`));
  assert.ok(comment.includes(`- SC5 通过（自动化证据；来源：${sc5Source}）`));
});

test('#139 SC6 五份技能文档口径一致且脚本与技能文档不再写旧的一律用户确认说法', () => {
  const buildSkill = readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8');
  const buildReadme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const approveSkill = readFileSync(new URL('../../approve-exec/SKILL.md', import.meta.url), 'utf8');
  const openIssueSkill = readFileSync(new URL('../../open-issue/SKILL.md', import.meta.url), 'utf8');
  const specSkill = readFileSync(new URL('../../spec/SKILL.md', import.meta.url), 'utf8');
  const acceptSrc = readFileSync(new URL('../scripts/accept.mjs', import.meta.url), 'utf8');

  for (const must of ['evidence_kind', 'evidence_source', '证据：看画面', 'paid']) {
    assert.ok(buildReadme.includes(must), `build-accept README.md 缺少「${must}」`);
    assert.ok(buildSkill.includes(must), `build-accept SKILL.md 缺少「${must}」`);
  }
  for (const [name, text] of [
    ['approve-exec/SKILL.md', approveSkill],
    ['open-issue/SKILL.md', openIssueSkill],
    ['spec/SKILL.md', specSkill],
  ]) {
    assert.ok(text.includes('证据：看画面'), `${name} 缺少「证据：看画面」`);
    assert.ok(text.includes('paid'), `${name} 缺少「paid」`);
  }
  for (const [name, text] of [
    ['open-issue/SKILL.md', openIssueSkill],
    ['spec/SKILL.md', specSkill],
  ]) {
    assert.ok(text.includes('证据：自动（来源）'), `${name} 缺少「证据：自动（来源）」`);
  }
  const obsoleteWording = new RegExp(`${'人工'}${'验收层'}|${'需要用户手测'}${'的 SC'}`);
  for (const [name, text] of [
    ['accept.mjs', acceptSrc],
    ['build-accept/SKILL.md', buildSkill],
    ['build-accept/README.md', buildReadme],
    ['approve-exec/SKILL.md', approveSkill],
    ['open-issue/SKILL.md', openIssueSkill],
    ['spec/SKILL.md', specSkill],
  ]) {
    assert.doesNotMatch(text, obsoleteWording, `${name} 不应再出现旧说法`);
  }
});

test('#139 审查修复：真机层含「看画面」任意写法一律不许自动通过，多层含 paid 一律按 paid 拦，且 decision 哈希兼容旧版重试', () => {
  // 1) 真机层原文只要出现「看画面」（无论引号、反引号、粗体、全半角冒号、撇号夹住、验证层前后或前文含「证据：自动」），一律拒判通过
  const visualVariants = [
    ['带书名引号抄写', '- [ ] SC2 确认配色。验证：cindy-mac，「证据：看画面」'],
    ['取值加「」', '- [ ] SC2 确认配色。验证：cindy-mac，证据：「看画面」'],
    ['取值加双引号', '- [ ] SC2 确认配色。验证：cindy-mac，证据："看画面"'],
    ['取值加单引号', "- [ ] SC2 确认配色。验证：cindy-mac，证据：'看画面'"],
    ['取值加中文弯引号', '- [ ] SC2 确认配色。验证：cindy-mac，证据：“看画面”'],
    ['整段加双引号', '- [ ] SC2 确认配色。验证：cindy-mac，"证据：看画面"'],
    ['整段加『』', '- [ ] SC2 确认配色。验证：cindy-mac，『证据：看画面』'],
    ['整段加中文弯引号', '- [ ] SC2 确认配色。验证：cindy-mac，“证据：看画面”'],
    ['整段加反引号', '- [ ] SC2 确认配色。验证：cindy-mac，`证据：看画面`'],
    ['取值加粗', '- [ ] SC2 确认配色。验证：cindy-mac，证据：**看画面**'],
    ['键名加粗', '- [ ] SC2 确认配色。验证：cindy-mac，**证据**：看画面'],
    ['整段加粗', '- [ ] SC2 确认配色。验证：cindy-mac，**证据：看画面**'],
    ['半角冒号与空格', '- [ ] SC2 确认配色。验证:cindy-mac，证据 : 看画面'],
    ['写在验证层前面', '- [ ] SC2 证据：看画面，确认配色。验证：cindy-mac'],
    ['双英文撇号夹住(验证前)', "- [ ] SC2 检查 user's 样式，证据：看画面。验证：cindy-mac（见 user's guide）"],
    ['双英文撇号夹住(验证后)', "- [ ] SC2 确认配色。验证：cindy-mac（don't skip，证据：看画面，don't auto）"],
    ['前文含反引号证据：自动', '- [ ] SC2 确认配色。验证：cindy-mac（测试点：核对 `证据：自动` 按钮样式），证据：看画面'],
    ['前文含引号验证+证据：自动', '- [ ] SC2 确认「验证：cindy-mac 证据：自动」标签样式无错位。验证：cindy-mac，证据：看画面'],
    ['正文引用「证据：看画面」即使尾部写证据：自动仍保守拒判', '- [ ] SC2 上线后验证包含「证据：看画面」的用例仍需人工确认。验证：cindy-mac，证据：自动（node --test build-accept.test.mjs）'],
    ['验证层后写证据：看画面并引用证据：自动', '- [ ] SC2 核对按钮展示。验证：cindy-mac，证据：看画面（核对「证据：自动」文案样式）'],
  ];
  for (const [label, line] of visualVariants) {
    const f = github({ layer: 'cindy-mac' });
    f.issue.body = ['## 整体验收', '- [ ] SC1 读取结果。验证：unit', line, '## 子 issue', '- [ ] xindong/example#11', ''].join('\r\n');
    assert.equal(inspect(f.gh, root).sc[1].allow_auto_evidence, false, label);
    assert.throws(
      () => apply(f.gh, root, judgment(f.gh, [
        pass('SC1'),
        { id: 'SC2', result: '通过', evidence_kind: 'auto', evidence_source: 'script.sh exit 0', evidence: '通过' },
      ]), f.writer),
      /证据：看画面.*只能填人工手测或不通过/,
      label,
    );
    assert.deepEqual(writes(f.calls), [], `${label} 报错时不应写入 GitHub`);
  }

  // 2) 多层写法包含 paid（顿号、逗号、斜杠、加号、空格分隔）一律按 paid 拦，且 item.layer 与 manual 保持与 main 一致
  const multiPaidVariants = [
    ['cindy-mac、paid', 'cindy-mac', true, '- [ ] SC2 同步并触发扣费。验证：cindy-mac、paid'],
    ['cindy-windows, paid', 'cindy-windows', true, '- [ ] SC2 同步并触发扣费。验证：cindy-windows, paid'],
    ['cindy-linux / paid', 'cindy-linux', true, '- [ ] SC2 同步并触发扣费。验证：cindy-linux / paid'],
    ['cindy-mac + paid', 'cindy-mac', true, '- [ ] SC2 同步并触发扣费。验证：cindy-mac + paid'],
    ['cindy-mac paid', 'cindy-mac', true, '- [ ] SC2 同步并触发扣费。验证：cindy-mac paid'],
    ['unit、paid', 'unit', false, '- [ ] SC2 单元测试并扣费。验证：unit、paid'],
    ['paid、cindy-mac', 'paid', true, '- [ ] SC2 扣费后同步。验证：paid、cindy-mac'],
  ];
  for (const [label, expectedFirstLayer, expectedManual, line] of multiPaidVariants) {
    const f = github({ layer: expectedFirstLayer });
    f.issue.body = ['## 整体验收', '- [ ] SC1 读取结果。验证：unit', line, '## 子 issue', '- [ ] xindong/example#11', ''].join('\r\n');
    const ins = inspect(f.gh, root);
    assert.equal(ins.sc[1].layer, expectedFirstLayer, `${label} 应保留第一层`);
    assert.equal(ins.sc[1].manual, expectedManual, `${label} manual 应与 main 一致`);
    assert.equal(ins.sc[1].allow_auto_evidence, false, `${label} allow_auto_evidence 应为 false`);
    assert.throws(
      () => apply(f.gh, root, judgment(f.gh, [
        pass('SC1'),
        { id: 'SC2', result: '通过', evidence_kind: 'auto', evidence_source: 'script.sh exit 0', evidence: '通过' },
      ]), f.writer),
      /paid.*只能填人工手测或不通过/,
      label,
    );
    assert.deepEqual(writes(f.calls), [], `${label} 报错时不应写入 GitHub`);
  }

  // 2b) 对照：验证层后的路径、标识符、英文短语或括号说明里出现 paid，遇到非已知层名即停、不误拦，且 manual 与 main 一致
  const nonPaidCases = [
    ['unit + tests/paid.test.mjs', 'unit', false, false, '- [ ] SC2 校验 paid 报错。验证：unit，tests/paid.test.mjs'],
    ['unit + paid_guard.test.mjs', 'unit', false, false, '- [ ] SC2 校验 paid 报错。验证：unit，paid_guard.test.mjs'],
    ['unit + paid.test.mjs', 'unit', false, false, '- [ ] SC2 校验 paid 报错。验证：unit paid.test.mjs'],
    ['unit + paid_mode=false', 'unit', false, false, '- [ ] SC2 校验报错。验证：unit，paid_mode=false'],
    ['unit + npm run paid check', 'unit', false, false, '- [ ] SC2 校验报错。验证：unit，npm run paid check'],
    ['unit + test paid error', 'unit', false, false, '- [ ] SC2 校验报错。验证：unit test paid error'],
    ['cindy-mac + scripts/paid.sh exit 0', 'cindy-mac', true, true, '- [ ] SC2 自检通过。验证：cindy-mac，scripts/paid.sh exit 0'],
    ['cindy-mac + check paid status', 'cindy-mac', true, true, '- [ ] SC2 自检通过。验证：cindy-mac check paid status'],
    ['cindy-mac + 括号说明含 paid', 'cindy-mac', true, true, '- [ ] SC2 验证同步脚本不误报 paid 字段。验证：cindy-mac，证据：自动（检查 paid 校验单测）'],
  ];
  for (const [label, expectedLayer, expectedManual, needsAuto, line] of nonPaidCases) {
    const f = github({ layer: expectedLayer });
    f.issue.body = ['## 整体验收', '- [ ] SC1 读取结果。验证：unit', line, '## 子 issue', '- [ ] xindong/example#11', ''].join('\r\n');
    const ins = inspect(f.gh, root);
    assert.equal(ins.sc[1].layer, expectedLayer, `${label} layer`);
    assert.equal(ins.sc[1].manual, expectedManual, `${label} manual 应与 main 一致`);
    assert.equal(ins.sc[1].allow_auto_evidence, needsAuto, `${label} allow_auto_evidence`);
    const sc2Row = needsAuto
      ? { id: 'SC2', result: '通过', evidence_kind: 'auto', evidence_source: 'scripts/paid.sh exit 0', evidence: 'pass' }
      : pass('SC2');
    const out = apply(f.gh, root, judgment(f.gh, [pass('SC1'), sc2Row]), f.writer);
    assert.equal(out.result, '通过', label);
    assert.equal(out.state, 'closed', label);
  }

  // 3) 旧版 accept.mjs 写下的验收评论（decision 哈希不含 allow_auto_evidence）原样重试仍幂等，不重复评论
  const fLegacy = github();
  const inspected = inspect(fLegacy.gh, root);
  const legacyRows = [
    { id: 'SC1', text: inspected.sc[0].text, layer: 'unit', manual: false, result: '通过', evidence: '本机命令 exit 0', problem: undefined },
    { id: 'SC2', text: inspected.sc[1].text, layer: 'github-live', manual: false, result: '通过', evidence: '本机命令 exit 0', problem: undefined },
  ];
  const legacyDecision = hashObject(legacyRows);
  fLegacy.comments.push(note(1, [
    '[BUILD] 总 issue 验收 · 第 1 次：通过',
    '- SC1 通过：本机命令 exit 0',
    '- SC2 通过：本机命令 exit 0',
    '',
    `<!-- build-accept v1 ${inspected.revision} ${legacyDecision} -->`,
  ].join('\n')));
  const retryOut = apply(fLegacy.gh, root, withCloseout({ revision: inspected.revision, sc: [pass('SC1'), pass('SC2')] }), fLegacy.writer);
  assert.equal(retryOut.number, 1);
  assert.equal(retryOut.state, 'closed');
  assert.equal(fLegacy.comments.length, 1);
  assert.deepEqual(writes(fLegacy.calls).map(([method]) => method), ['PATCH']);
});

test('#141 SC2 存量扫描按总 issue 隔离读取失败，搜索失败或全部失败仍抛错', () => {
  const mkItem = (number, summary = { total: 1, completed: 1 }) => ({
    number,
    title: `[总] #${number}`,
    user,
    state: 'open',
    body: '## 整体验收\n- [ ] SC1 检查。验证：unit\n',
    repository_url: url,
    sub_issues_summary: summary,
  });

  // 1) 单个总 issue 读失败时记录跳过并继续扫描其余总 issue，stdout 数组结构不变
  const skipped = [];
  const result = scan((owner) => ([method, path]) => {
    assert.equal(owner, 'xindong');
    assert.equal(method, 'api');
    if (path.startsWith('search/issues?')) {
      return { items: [mkItem(1), mkItem(2), mkItem(3)], total_count: 3 };
    }
    if (path.includes('issues/1/')) throw new Error('gh api repos/xindong/example/issues/1/comments: HTTP 503');
    const num = Number(/issues\/(\d+)/.exec(path)[1]);
    if (path.endsWith('/sub_issues?per_page=100')) {
      return [{ number: num * 10 + 1, repository_url: url, body: '', state: 'closed' }];
    }
    if (path.includes('/comments?')) return [note(11, renderHandoff(), now)];
    return mkItem(num);
  }, { now: Date.parse(now), owners: ['xindong'], onSkip: (item) => skipped.push(item) });

  assert.deepEqual(result, [
    { root: 'xindong/example#2', message: '[BUILD] 存量扫描待验收 xindong/example#2' },
    { root: 'xindong/example#3', message: '[BUILD] 存量扫描待验收 xindong/example#3' },
  ]);
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].root, 'xindong/example#1');
  assert.match(skipped[0].reason, /HTTP 503/);

  // 2) 搜索接口本身失败时仍抛错，不静默吞掉
  assert.throws(
    () => scan(() => () => { throw new Error('search HTTP 503'); }, { now: Date.parse(now), owners: ['xindong'] }),
    /search HTTP 503/,
  );

  // 3) 即使前面有被预筛跳过的总 issue，只要全部待检查总 issue 都失败仍抛错
  const allFailSkipped = [];
  assert.throws(
    () => scan(() => ([, path]) => {
      if (path.startsWith('search/issues?')) {
        return {
          items: [
            mkItem(10, { total: 3, completed: 2 }), // 预筛跳过
            mkItem(11, { total: 2, completed: 2 }), // 待检查但失败
            mkItem(12, { total: 1, completed: 1 }), // 待检查但失败
          ],
          total_count: 3,
        };
      }
      throw new Error(`read failed: ${path}`);
    }, { now: Date.parse(now), owners: ['xindong'], onSkip: (item) => allFailSkipped.push(item) }),
    /全部 2 个待检查总 issue 读取失败/,
  );
  assert.deepEqual(allFailSkipped.map((s) => s.root), ['xindong/example#11', 'xindong/example#12']);

  // 4) 全部总 issue 都被预筛为未全关（0 条待检查）时正常返回空数组，不报错
  const empty = scan(() => ([, path]) => {
    if (path.startsWith('search/issues?')) {
      return {
        items: [mkItem(20, { total: 0, completed: 0 }), mkItem(21, { total: 4, completed: 3 })],
        total_count: 2,
      };
    }
    throw new Error(`不应发起单条读取: ${path}`);
  }, { now: Date.parse(now), owners: ['xindong'] });
  assert.deepEqual(empty, []);
});

test('#141 SC3 sub_issues_summary 预筛跳过未就绪总 issue 且结果与无预筛等价，不漏掉含漏挂子 issue 的总 issue', () => {
  // 构造 4 个总 issue：
  // #1 无子 issue；#2 仍有开着的子 issue；#3 已挂子 issue 全关（另有漏挂子 issue 留给 accept.mjs 拦截）；#4 字段缺失回退
  const defs = new Map([
    [1, { summary: { total: 0, completed: 0 }, children: [] }],
    [2, { summary: { total: 2, completed: 1 }, children: [{ number: 21, state: 'closed' }, { number: 22, state: 'open' }] }],
    [3, { summary: { total: 2, completed: 2 }, children: [{ number: 31, state: 'closed' }, { number: 32, state: 'closed' }] }],
    [4, { summary: undefined, children: [{ number: 41, state: 'closed' }] }],
  ]);

  const runWithSummaryFlag = (includeSummary) => {
    const calledPaths = [];
    const result = scan(() => ([, path]) => {
      calledPaths.push(path);
      if (path.startsWith('search/issues?')) {
        const items = [...defs.entries()].map(([num, def]) => ({
          number: num,
          title: `[总] #${num}`,
          user,
          state: 'open',
          body: '## 整体验收\n- [ ] SC1 检查。验证：unit\n',
          repository_url: url,
          ...(includeSummary && def.summary ? { sub_issues_summary: def.summary } : {}),
        }));
        return { items, total_count: items.length };
      }
      const num = Number(/issues\/(\d+)/.exec(path)[1]);
      if (path.endsWith('/sub_issues?per_page=100')) {
        return defs.get(num).children.map((c) => ({ ...c, body: '', repository_url: url }));
      }
      if (path.includes('/comments?')) return [note(11, renderHandoff(), now)];
      return { number: num, title: `[总] #${num}`, state: 'open', body: '## 整体验收\n- [ ] SC1 检查。验证：unit\n' };
    }, { now: Date.parse(now), owners: ['xindong'] });
    return { result, calledPaths };
  };

  const withPrefilter = runWithSummaryFlag(true);
  const withoutPrefilter = runWithSummaryFlag(false);

  assert.deepEqual(withPrefilter.result, withoutPrefilter.result);
  assert.deepEqual(withPrefilter.result.map((r) => r.root), ['xindong/example#3', 'xindong/example#4']);
  // #1 和 #2 经预筛直接跳过，未发起任何单条读取
  assert.equal(withPrefilter.calledPaths.some((p) => p.includes('issues/1')), false);
  assert.equal(withPrefilter.calledPaths.some((p) => p.includes('issues/2')), false);
  assert.ok(withPrefilter.calledPaths.length < withoutPrefilter.calledPaths.length);
});

test('#141 SC4 GraphQL 批量去重免重读每条子 issue 时间线，且与 REST revisionOf 完全等价（含分页与 PlanError 回退）', () => {
  const old = '2026-12-03T00:00:00Z';
  const rootBody = [
    '## 整体验收',
    '- [ ] SC1 读取结果。验证：unit',
    '- [ ] SC2 操作结果。验证：cindy-mac',
    '',
  ].join('\n');

  const mkState = (num, {
    verdictResult,
    mutateBody = false,
    mutatePrHead = false,
    extraHandoff = false,
    brokenBody = false,
    timelineHasNextPage = false,
    subIssuesHasNextPage = false,
    staleOpenChild = false,
  } = {}) => {
    const issueRef = `xindong/example#${num}`;
    const childNum = num * 100 + 1;
    const prNum = num * 100 + 2;
    const issueObj = {
      number: num,
      title,
      user,
      state: 'open',
      body: rootBody,
      repository_url: url,
      sub_issues_summary: { total: 1, completed: 1 },
    };
    const childObj = { number: childNum, state: 'closed', state_reason: 'completed', body: '', repository_url: url };
    const prObj = {
      state: 'closed',
      merged_at: old,
      head: { sha: String(num).repeat(40).slice(0, 40) },
      html_url: `https://github.com/xindong/example/pull/${prNum}`,
      body: `任务 issue：xindong/example#${childNum}`,
    };
    const timeline = [{
      event: 'cross-referenced',
      source: { issue: { body: prObj.body, pull_request: { url: `${url}/pulls/${prNum}` } } },
    }];
    const searchKey = `search/issues?q=${encodeURIComponent(`is:issue is:open org:xindong in:body "总 issue" ${num}`)}&per_page=100&page=1`;
    const comments = [];
    const baseGh = ([, path]) => {
      if (path === `repos/xindong/example/issues/${num}`) return structuredClone(issueObj);
      if (path === `repos/xindong/example/issues/${num}/sub_issues?per_page=100`) return [structuredClone(childObj)];
      if (path === `repos/xindong/example/issues/${num}/comments?per_page=100&page=1`) return structuredClone(comments);
      if (path === `repos/xindong/example/issues/${childNum}/timeline?per_page=100&page=1`) return structuredClone(timeline);
      if (path === `repos/xindong/example/pulls/${prNum}`) return structuredClone(prObj);
      if (path === searchKey) return { items: [], total_count: 0, incomplete_results: false };
      throw new Error(`unexpected ${path}`);
    };
    const rev = inspect(baseGh, issueRef).revision;
    comments.push(note(10, `[BUILD] 总 issue 验收 · 第 1 次：${verdictResult}\n\n<!-- build-accept v1 ${rev} ${'d'.repeat(64)} -->`, old));
    if (mutateBody) issueObj.body += '\n补充说明\n';
    if (brokenBody) issueObj.body = '没有验收段落的正文';
    if (mutatePrHead) prObj.head.sha = 'f'.repeat(40);
    if (extraHandoff) comments.push(note(11, renderHandoff(), now));
    if (staleOpenChild) childObj.state = 'open';
    return {
      num, issueObj, childObj, prObj, timeline, comments, childNum, prNum,
      timelineHasNextPage, subIssuesHasNextPage,
    };
  };

  const fixtures = new Map([
    [1, mkState(1, { verdictResult: '待人工手测' })],
    [2, mkState(2, { verdictResult: '不通过' })],
    [3, mkState(3, { verdictResult: '不通过', mutateBody: true, extraHandoff: true })],
    [4, mkState(4, { verdictResult: '待人工手测', mutatePrHead: true, extraHandoff: true })],
    [5, mkState(5, { verdictResult: '待人工手测', extraHandoff: true })],
    [6, mkState(6, { verdictResult: '待人工手测', brokenBody: true, extraHandoff: true })],
    [7, mkState(7, { verdictResult: '待人工手测', timelineHasNextPage: true })],
    [8, mkState(8, { verdictResult: '待人工手测', subIssuesHasNextPage: true })],
    [9, mkState(9, { verdictResult: '待人工手测', staleOpenChild: true })],
  ]);

  const makeClient = (numbers, { graphql = false } = {}) => {
    const stats = { graphql: 0, timeline: 0, pulls: 0 };
    const clientFor = () => {
      const gh = (args) => {
        const [method, path] = args;
        assert.equal(method, 'api');
        if (path === 'graphql') {
          stats.graphql += 1;
          const numArg = args.find((a) => a.startsWith('number='));
          const num = Number(numArg.slice('number='.length));
          const item = fixtures.get(num);
          return {
            data: {
              repository: {
                issue: {
                  state: item.issueObj.state.toUpperCase(),
                  body: item.issueObj.body,
                  subIssues: {
                    pageInfo: { hasNextPage: item.subIssuesHasNextPage },
                    nodes: [{
                      number: item.childNum,
                      state: item.childObj.state.toUpperCase(),
                      stateReason: item.childObj.state_reason.toUpperCase(),
                      repository: { nameWithOwner: 'xindong/example' },
                      timelineItems: {
                        pageInfo: { hasNextPage: item.timelineHasNextPage },
                        nodes: [{
                          source: {
                            __typename: 'PullRequest',
                            number: item.prNum,
                            state: item.prObj.merged_at ? 'MERGED' : item.prObj.state.toUpperCase(),
                            merged: Boolean(item.prObj.merged_at),
                            headRefOid: item.prObj.head.sha,
                            url: item.prObj.html_url,
                            body: item.prObj.body,
                            repository: { nameWithOwner: 'xindong/example' },
                          },
                        }],
                      },
                    }],
                  },
                },
              },
            },
          };
        }
        if (path.startsWith('search/issues?')) {
          const items = numbers.map((n) => fixtures.get(n).issueObj);
          return { items, total_count: items.length };
        }
        const prMatch = /^repos\/xindong\/example\/pulls\/(\d+)$/.exec(path);
        if (prMatch) {
          stats.pulls += 1;
          const item = [...fixtures.values()].find((entry) => entry.prNum === Number(prMatch[1]));
          return structuredClone(item.prObj);
        }
        const timelineMatch = /^repos\/xindong\/example\/issues\/(\d+)\/timeline\?/.exec(path);
        if (timelineMatch) {
          stats.timeline += 1;
          const item = [...fixtures.values()].find((entry) => entry.childNum === Number(timelineMatch[1]));
          return structuredClone(item.timeline);
        }
        const num = Number(/issues\/(\d+)/.exec(path)[1]);
        const item = fixtures.get(num);
        if (path.endsWith('/sub_issues?per_page=100')) return [structuredClone(item.childObj)];
        if (path.includes('/comments?')) return structuredClone(item.comments);
        return structuredClone(item.issueObj);
      };
      if (graphql) gh.__supportsGraphql = true;
      return gh;
    };
    return { clientFor, stats };
  };

  // 常规批次：GraphQL 与 REST 结论完全一致，且 GraphQL 零次调用 /timeline 和 /pulls
  const gqlBatch1 = makeClient([1, 2, 3, 4, 5], { graphql: true });
  const restBatch1 = makeClient([1, 2, 3, 4, 5], { graphql: false });
  const gqlRes1 = scan(gqlBatch1.clientFor, { now: Date.parse(now), owners: ['xindong'] });
  const restRes1 = scan(restBatch1.clientFor, { now: Date.parse(now), owners: ['xindong'] });
  assert.deepEqual(gqlRes1, restRes1);
  assert.deepEqual(gqlRes1.map((r) => r.root), ['xindong/example#3', 'xindong/example#4', 'xindong/example#5']);
  // #178 起扫描只认比最新验收更新的交接，不再按 revision 去重：GraphQL、时间线和 PR 一次都不读。
  assert.equal(gqlBatch1.stats.graphql, 0);
  assert.equal(gqlBatch1.stats.timeline, 0);
  assert.equal(gqlBatch1.stats.pulls, 0);
  assert.equal(restBatch1.stats.timeline, 0);

  // PlanError(#6)、时间线分页回退(#7)、subIssues 分页回退(#8)、陈旧搜索索引含未关子 issue(#9) 与 REST 完全一致
  const gqlBatch2 = makeClient([6, 7, 8, 9], { graphql: true });
  const restBatch2 = makeClient([6, 7, 8, 9], { graphql: false });
  const gqlRes2 = scan(gqlBatch2.clientFor, { now: Date.parse(now), owners: ['xindong'] });
  const restRes2 = scan(restBatch2.clientFor, { now: Date.parse(now), owners: ['xindong'] });
  assert.deepEqual(gqlRes2, restRes2);
  assert.deepEqual(gqlRes2.map((r) => r.root), ['xindong/example#6']);
  assert.equal(gqlBatch2.stats.timeline, 0); // #178 起不再按 revision 去重，不读时间线
});

test('#156 SC4/SC6 inspectPr 支持独立 issue 根、BUILD 开出的 run 不按仓排除，且 SKILL.md 新增「lead 请 BUILD 决策」一节', () => {
  const head = 'c'.repeat(40);
  const leadAddr = `${device}::lead-156`;
  const mkCharter = (extra = {}) => JSON.stringify({
    schema: 'approve-exec/charter@1',
    merge: { auto_request: true, bases: ['main'] },
    conflict: { same_file: 'serial' },
    prereview: 'feature',
    early_start: false,
    max_parallel: 4,
    manual_test: '用户',
    user_words: words,
    lead_session: leadAddr,
    acceptor_session: address,
    ...extra,
  });

  function standalonePrGh({
    repo = 'makecindy/cindy',
    issueTitle = '独立 issue：修个小问题',
    isPrRoot = false,
    charterExtra = {},
    prBody = `任务 issue：${repo}#156\n## 验收对照\n| SC1 | 通过 | unit |`,
    prBase = 'main',
    labels = [],
    directCheck = false,
  } = {}) {
    const verdict = `批准执行通过 ${repo}#156 PR #157（head ${head}）\n\n<!-- approve-exec:event v1 ${JSON.stringify({
      type: 'verdict_pass', ref: `${repo}#156`, pr: 157, head, at: now, id: '1561561561561561',
    })} -->`;
    const responses = {
      [`repos/${repo}/issues/156`]: {
        title: issueTitle,
        state: 'open',
        ...(isPrRoot ? { pull_request: {} } : {}),
        body: '## 依赖\n无\n## 验收标准\n- [x] SC1 独立 issue 行为通过。验证：unit',
        html_url: `https://github.com/${repo}/issues/156`,
      },
      [`repos/${repo}/issues/156/sub_issues?per_page=100`]: [],
      [`repos/${repo}/issues/156/comments?per_page=100&page=1`]: [
        note(1, `<!-- approve-exec:charter v1 ${mkCharter(charterExtra)} -->`),
        note(2, directCheck
          ? `批准执行预审 ${repo}#156 PR #157（head ${head}）\n\n<!-- approve-exec:event v1 ${JSON.stringify({ type: 'prereview', ref: `${repo}#156`, pr: 157, head, at: now, note: '审查通过；e2e 通过', id: '1561561561561562' })} -->`
          : verdict),
      ],
      [`repos/${repo}/pulls/157`]: {
        number: 157,
        state: 'open',
        draft: false,
        merged_at: null,
        user: { login: 'PraiseZhu' },
        base: { ref: prBase },
        head: { sha: head, ref: 'feature-156' },
        mergeable: true,
        mergeable_state: 'clean',
        labels,
        body: prBody,
        html_url: `https://github.com/${repo}/pull/157`,
      },
      [`repos/${repo}/commits/${head}/check-runs?per_page=100&page=1`]: {
        total_count: 1,
        check_runs: [{ id: 1, name: 'ci', status: 'completed', conclusion: 'success', head_sha: head, app: { id: 15368 } }],
      },
      [`repos/${repo}/commits/${head}/check-runs?check_name=local-review&filter=all&per_page=100&page=1`]: {
        total_count: 0,
        check_runs: [],
      },
      [`repos/${repo}/commits/${head}/status`]: { state: 'success', total_count: 0, statuses: [] },
      [`repos/${repo}/issues/157/events?per_page=100&page=1`]: [],
      [`repos/${repo}/activity?ref=refs%2Fheads%2Ffeature-156&per_page=100`]: [{ after: head, timestamp: '2026-12-05T00:30:00Z' }],
    };
    return (args) => {
      assert.equal(args[0], 'api');
      assert.notEqual(args[1], '-X', 'inspectPr 不得执行任何写操作');
      const path = args[1];
      assert.ok(Object.hasOwn(responses, path), `unexpected GET ${path}`);
      return structuredClone(responses[path]);
    };
  }

  const direct = inspectPr(
    standalonePrGh({ repo: 'PraiseZhu/ai-workspace', charterExtra: { mode: 'direct' }, directCheck: true }),
    'PraiseZhu/ai-workspace#156', 'PraiseZhu/ai-workspace#157',
  );
  assert.equal(direct.lead_verdict.matches_current_head, true);
  assert.equal(direct.self_check.present, true);
  assert.equal(direct.self_check.head, head);

  // 1) BUILD 开出的独立 issue：不按仓排除，belongs_to_root=true，premerge_scope.eligible=false，且复用根评论解析裁决与 SC
  for (const repo of ['xindong/example', 'xindong/mivo-canvas', 'xindong/xdmaker', 'makecindy/cindy', 'otherorg/app', 'xindong/cindy-mivo-plugin']) {
    const out = inspectPr(standalonePrGh({ repo }), `${repo}#156`, `${repo}#157`);
    assert.equal(out.charter.from_build, true, repo);
    assert.equal(out.belongs_to_root, true, repo);
    assert.equal(out.premerge_scope.eligible, false, repo);
    assert.equal(out.lead_verdict.matches_current_head, true, repo);
    assert.equal(out.child?.ref, `${repo}#156`, repo);
    assert.equal(out.child?.sc.length, 1, repo);
  }

  // 2) PraiseZhu 仓独立 issue：章程不允许自动合并（auto_request=false 或 base 不在 merge.bases）时也进 BUILD 合并前验收
  const pzManual = inspectPr(
    standalonePrGh({ repo: 'PraiseZhu/ai-workspace', charterExtra: { merge: { auto_request: false, bases: ['main'] } } }),
    'PraiseZhu/ai-workspace#156',
    'PraiseZhu/ai-workspace#157',
  );
  assert.equal(pzManual.belongs_to_root, true);
  assert.equal(pzManual.premerge_scope.eligible, false);

  const pzOtherBase = inspectPr(
    standalonePrGh({ repo: 'PraiseZhu/ai-workspace', prBase: 'release' }),
    'PraiseZhu/ai-workspace#156',
    'PraiseZhu/ai-workspace#157',
  );
  assert.equal(pzOtherBase.belongs_to_root, true);
  assert.equal(pzOtherBase.premerge_scope.eligible, false);

  // 3) 独立 issue PR 正文填了别的任务 issue → belongs_to_root=false；[总] 无子 issue 也不被当成独立 issue；PR 当根拒绝
  const wrongTask = inspectPr(
    standalonePrGh({ repo: 'makecindy/cindy', prBody: '任务 issue：makecindy/cindy#999' }),
    'makecindy/cindy#156',
    'makecindy/cindy#157',
  );
  assert.equal(wrongTask.belongs_to_root, false);

  const emptyParent = inspectPr(
    standalonePrGh({ repo: 'makecindy/cindy', issueTitle: '[总] 还没挂子 issue 的总单' }),
    'makecindy/cindy#156',
    'makecindy/cindy#157',
  );
  assert.equal(emptyParent.belongs_to_root, false);

  assert.throws(
    () => inspectPr(standalonePrGh({ repo: 'makecindy/cindy', isPrRoot: true }), 'makecindy/cindy#156', 'makecindy/cindy#157'),
    /不是 issue/,
  );

  // 4) SC6：BUILD 只处理四种固定消息，敏感操作仍转给用户。
  const skill = readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8');
  const docs = `${skill}\n${readFileSync(new URL('../README.md', import.meta.url), 'utf8')}`;
  for (const must of [
    '[批准执行] 交接验收',
    '[批准执行] 需要用户点名',
    '[批准执行] 改总 issue 范围',
    '[批准执行] 事故或卡住',
    'admin 合并、跳过门禁、改 CI',
    '登录、建令牌、付费',
  ]) {
    assert.ok(docs.includes(must), `BUILD 协议缺少「${must}」`);
  }
  assert.equal(docs.includes('[批准执行] 请 BUILD 决策'), false);
});

test('#156 SC4b accept.mjs 验收模式接受 BUILD 开出的独立 issue：收集事实、--apply 关闭并输出 lead_cleanup', async (t) => {
  const repo = 'PraiseZhu/ai-workspace';
  const ref = `${repo}#154`;
  const prHead = 'd'.repeat(40);
  const prRef = `${repo}#155`;
  const leadAddr = `${device}::lead-154`;
  const mkCharter = (extra = {}) => JSON.stringify({
    schema: 'approve-exec/charter@1',
    merge: { auto_request: true, bases: ['main'] },
    conflict: { same_file: 'serial' },
    prereview: 'feature',
    early_start: false,
    max_parallel: 4,
    manual_test: '用户',
    user_words: words,
    lead_session: leadAddr,
    acceptor_session: address,
    ...extra,
  });

  function standaloneAcceptFixture({
    issueState = 'open',
    issueReason = null,
    issueTitle = '对账覆盖有运行章程的独立 issue',
    issueBody = '> 独立 issue · 执行类型 逻辑\n\n## 验收标准\n- [ ] SC1 对账覆盖独立 issue。验证：unit\n- [ ] SC2 全绿。验证：static\n',
    charter = mkCharter(),
    prState = 'closed',
    prMerged = true,
    unlinkedItems = [],
  } = {}) {
    const issue = {
      number: 154,
      title: issueTitle,
      state: issueState,
      ...(issueReason !== null ? { state_reason: issueReason } : {}),
      body: issueBody,
      html_url: `https://github.com/${repo}/issues/154`,
    };
    const comments = [
      ...(charter ? [note(1, `批准执行章程：2026-12-11\n\n<!-- approve-exec:charter v1 ${charter} -->`)] : []),
      note(2, '[批准执行] 交接验收 · 第 1 次\n\n已合入 PR #155'),
      eventComment({ type: 'verdict_pass', pr: 155, head: prHead, note: '审查：通过；e2e：通过' }, 3, ref),
    ];
    const timeline = [{
      event: 'cross-referenced',
      source: {
        issue: {
          body: `任务 issue：${ref}\nCloses ${ref}`,
          pull_request: { url: `https://api.github.com/repos/${repo}/pulls/155` },
        },
      },
    }];
    const pr = {
      number: 155,
      state: prState,
      merged_at: prMerged ? now : null,
      head: { sha: prHead },
      html_url: `https://github.com/${repo}/pull/155`,
    };
    const searchPath = `search/issues?q=${encodeURIComponent('is:issue is:open user:PraiseZhu in:body "总 issue" 154')}&per_page=100&page=1`;
    const writes = [];
    const gh = (args) => {
      assert.equal(args[0], 'api');
      const path = args[1];
      if (path === `repos/${repo}/issues/154`) return structuredClone(issue);
      if (path === `repos/${repo}/issues/154/sub_issues?per_page=100`) return [];
      if (path === `repos/${repo}/issues/154/comments?per_page=100&page=1`) return structuredClone(comments);
      if (path === `repos/${repo}/issues/154/timeline?per_page=100&page=1`) return structuredClone(timeline);
      if (path === `repos/${repo}/pulls/155`) return structuredClone(pr);
      if (path === searchPath) return { total_count: unlinkedItems.length, incomplete_results: false, items: structuredClone(unlinkedItems) };
      throw new Error(`unexpected GET ${path}`);
    };
    const writer = (owner) => {
      assert.equal(owner, 'PraiseZhu');
      return (method, path, payload) => {
        writes.push({ method, path, payload: structuredClone(payload) });
        if (method === 'POST' && path === `repos/${repo}/issues/154/comments`) {
          const id = comments.length + 10;
          const created = { id, user: { login: 'praisebuild[bot]' }, body: payload.body, html_url: `https://github.com/${repo}/issues/154#issuecomment-${id}` };
          comments.push(created);
          return created;
        }
        if (method === 'PATCH' && path === `repos/${repo}/issues/154`) {
          if (payload.body !== undefined) issue.body = payload.body;
          if (payload.state !== undefined) issue.state = payload.state;
          if (payload.state_reason !== undefined) issue.state_reason = payload.state_reason;
          return structuredClone(issue);
        }
        throw new Error(`unexpected WRITE ${method} ${path}`);
      };
    };
    return { gh, writer, writes, issue, comments };
  }

  // 1) 开着的 BUILD 独立 issue + PR 已合入：inspect 输出 standalone/ready/revision/prs/sc；apply 通过后关闭并输出 lead_cleanup
  const openCase = standaloneAcceptFixture();
  const facts = inspect(openCase.gh, ref);
  assert.equal(facts.root, ref);
  assert.equal(facts.standalone, true);
  assert.equal(facts.ready, true);
  assert.match(facts.revision, /^[0-9a-f]{64}$/);
  assert.deepEqual(facts.children, []);
  assert.deepEqual(facts.unlinked_children, []);
  assert.equal(facts.prs.length, 1);
  assert.equal(facts.prs[0].ref, `${repo}#155`);
  assert.equal(facts.prs[0].merged, true);
  assert.equal(facts.sc.length, 2);
  assert.equal(facts.lead?.lead_session, leadAddr);

  const applied = apply(openCase.gh, ref, withCloseout({
    revision: facts.revision,
    sc: [
      { id: 'SC1', result: '通过', evidence: 'unit pass' },
      { id: 'SC2', result: '通过', evidence: 'CI green' },
    ],
  }, [prRef]), openCase.writer);
  assert.equal(applied.result, '通过');
  assert.equal(applied.state, 'closed');
  assert.deepEqual(applied.lead_cleanup, {
    lead_session: leadAddr,
    unpin_first: true,
    archive_after_unpin: true,
  });
  assert.equal(openCase.issue.state, 'closed');
  assert.equal(openCase.issue.state_reason, 'completed');
  assert.match(openCase.issue.body, /- \[x\] SC1/);
  assert.match(openCase.issue.body, /- \[x\] SC2/);

  // 幂等重试：已关闭后用同 revision 同结论重试不重复写入，仍返回 lead_cleanup
  const writeCountAfterPass = openCase.writes.length;
  const retried = apply(openCase.gh, ref, withCloseout({
    revision: facts.revision,
    sc: [
      { id: 'SC1', result: '通过', evidence: 'unit pass' },
      { id: 'SC2', result: '通过', evidence: 'CI green' },
    ],
  }, [prRef]), openCase.writer);
  assert.equal(retried.state, 'closed');
  assert.equal(retried.lead_cleanup.lead_session, leadAddr);
  assert.equal(openCase.writes.length, writeCountAfterPass);

  // 2) PR 带 Closes #154 导致 GitHub 先自动关闭的独立 issue（尚无 BUILD 通过评论）：同样可验收并输出 lead_cleanup
  const autoClosed = standaloneAcceptFixture({ issueState: 'closed', issueReason: 'completed' });
  const autoFacts = inspect(autoClosed.gh, ref);
  assert.equal(autoFacts.ready, true);
  const autoApplied = apply(autoClosed.gh, ref, withCloseout({
    revision: autoFacts.revision,
    sc: [
      { id: 'SC1', result: '通过', evidence: 'unit pass' },
      { id: 'SC2', result: '通过', evidence: 'CI green' },
    ],
  }, [prRef]), autoClosed.writer);
  assert.equal(autoApplied.state, 'closed');
  assert.equal(autoApplied.lead_cleanup.lead_session, leadAddr);
  assert.match(autoClosed.issue.body, /- \[x\] SC1/);

  // 自动关闭后若 BUILD 判不通过：写评论并重新打开 issue
  const autoFailed = standaloneAcceptFixture({ issueState: 'closed', issueReason: 'completed' });
  const failFacts = inspect(autoFailed.gh, ref);
  const failApplied = apply(autoFailed.gh, ref, withCloseout({
    revision: failFacts.revision,
    sc: [
      { id: 'SC1', result: '不通过', problem: '缺反证', evidence: '日志显示未跑' },
      { id: 'SC2', result: '通过', evidence: 'CI green' },
    ],
  }, [prRef]), autoFailed.writer);
  assert.equal(failApplied.result, '不通过');
  assert.equal(failApplied.state, 'open');
  assert.equal(autoFailed.issue.state, 'open');

  // 3) 关联 PR 仍开着：ready=false，apply 拒绝
  const openPr = standaloneAcceptFixture({ prState: 'open', prMerged: false });
  const openPrFacts = inspect(openPr.gh, ref);
  assert.equal(openPrFacts.ready, false);
  assert.throws(
    () => apply(openPr.gh, ref, withCloseout({
      revision: openPrFacts.revision,
      sc: [
        { id: 'SC1', result: '通过', evidence: 'unit' },
        { id: 'SC2', result: '通过', evidence: 'ci' },
      ],
    }, []), openPr.writer),
    /未就绪/,
  );

  // 4) 非 BUILD 开出的独立 issue（无章程或无 acceptor_session）以及子 issue 仍报「需要是 [总] issue」
  const noCharter = standaloneAcceptFixture({ charter: null });
  assert.throws(() => inspect(noCharter.gh, ref), /需要是 \[总\] issue/);

  const nonBuildCharter = JSON.stringify({
    schema: 'approve-exec/charter@1',
    merge: { auto_request: true, bases: ['main'] },
    conflict: { same_file: 'serial' },
    prereview: 'feature',
    early_start: false,
    max_parallel: 4,
    manual_test: '用户',
    user_words: words,
    lead_session: leadAddr,
  });
  const nonBuild = standaloneAcceptFixture({ charter: nonBuildCharter });
  assert.throws(() => inspect(nonBuild.gh, ref), /需要是 \[总\] issue/);

  const childIssue = standaloneAcceptFixture({
    issueBody: '> 总 issue：PraiseZhu/ai-workspace#10\n\n## 验收标准\n- [ ] SC1。验证：unit\n',
  });
  assert.throws(() => inspect(childIssue.gh, ref), /需要是 \[总\] issue/);

  // 5) 预审回归(P1-1)：独立 issue 经 confirmManual 或 waiveManual 结案关闭后，inspect 报 ready:false 且重跑 apply 拒绝（不重开、不取消已勾 SC）
  const manualBody = '> 独立 issue · 执行类型 逻辑\n\n## 验收标准\n- [ ] SC1 自动化单测。验证：unit\n- [ ] SC2 真机看画面手测。验证：cindy-mac（证据：看画面）\n';
  for (const mode of ['confirmManual', 'waiveManual']) {
    const f = standaloneAcceptFixture({ issueState: 'closed', issueReason: 'completed', issueBody: manualBody });
    const f1 = inspect(f.gh, ref);
    assert.equal(f1.ready, true, mode);
    const manualInput = withCloseout({
      revision: f1.revision,
      sc: [
        { id: 'SC1', result: '通过', evidence: 'unit pass' },
        { id: 'SC2', result: '人工手测', evidence: '待真机看画面' },
      ],
    }, [prRef]);
    const pending = apply(f.gh, ref, manualInput, f.writer);
    assert.equal(pending.result, '待人工手测', mode);
    assert.equal(pending.state, 'open', mode);
    assert.equal(f.issue.state, 'open', mode);

    const closed = mode === 'confirmManual'
      ? confirmManual(f.gh, ref, f.writer)
      : waiveManual(f.gh, ref, { writer: f.writer, decision: '用户决定免测关闭', now });
    assert.equal(closed.state, 'closed', mode);
    assert.equal(closed.lead_cleanup.lead_session, leadAddr, mode);
    const bodyAfterClose = f.issue.body;

    // 结案后 inspect 必须返回 ready: false，重跑 apply（同输入或新输入）必须拒绝且不改动状态/正文
    const afterFacts = inspect(f.gh, ref);
    assert.equal(afterFacts.ready, false, mode);
    assert.throws(() => apply(f.gh, ref, manualInput, f.writer), /未就绪/, mode);
    assert.equal(f.issue.state, 'closed', mode);
    assert.equal(f.issue.body, bodyAfterClose, mode);

    // confirmManual / waiveManual 自身重试仍保持幂等
    const closedRetry = mode === 'confirmManual'
      ? confirmManual(f.gh, ref, f.writer)
      : waiveManual(f.gh, ref, { writer: f.writer, decision: '用户决定免测关闭', now });
    assert.equal(closedRetry.state, 'closed', mode);
  }

  // 6) 预审回归(P2-1)：自动关闭的独立 issue 在 POST 评论成功、PATCH 勾 SC 前中断后，重试 apply 补齐 PATCH 勾选全部 SC 且不重复发评论
  const interrupted = standaloneAcceptFixture({ issueState: 'closed', issueReason: 'completed' });
  const intFacts = inspect(interrupted.gh, ref);
  const passInput = withCloseout({
    revision: intFacts.revision,
    sc: [
      { id: 'SC1', result: '通过', evidence: 'unit pass' },
      { id: 'SC2', result: '通过', evidence: 'CI green' },
    ],
  }, [prRef]);
  let failPatchOnce = true;
  const flakyWriter = (owner) => {
    const baseWrite = interrupted.writer(owner);
    return (method, path, payload) => {
      if (method === 'PATCH' && failPatchOnce) {
        failPatchOnce = false;
        throw new Error('simulated 502 on PATCH');
      }
      return baseWrite(method, path, payload);
    };
  };
  assert.throws(() => apply(interrupted.gh, ref, passInput, flakyWriter), /simulated 502/);
  assert.match(interrupted.issue.body, /- \[ \] SC1/);
  const commentsBeforeRetry = interrupted.comments.length;

  const recovered = apply(interrupted.gh, ref, passInput, interrupted.writer);
  assert.equal(recovered.state, 'closed');
  assert.equal(recovered.lead_cleanup.lead_session, leadAddr);
  assert.equal(interrupted.comments.length, commentsBeforeRetry, '重试不得重复发评论');
  assert.match(interrupted.issue.body, /- \[x\] SC1/);
  assert.match(interrupted.issue.body, /- \[x\] SC2/);

  // 7) 预审回归(P2-3)：BUILD 独立 issue 首轮不通过后挂上修复子 issue，第 2 轮验收正常收集根 PR 与修复子 issue 并关单
  const repairIssue = {
    number: 159,
    title: '修复：补齐反证',
    state: 'closed',
    state_reason: 'completed',
    repository_url: `https://api.github.com/repos/${repo}`,
    body: `> 总 issue：${ref}\n\n## 验收标准\n- [x] SC1 修复。验证：unit`,
  };
  const repairTimeline = [{
    event: 'cross-referenced',
    source: {
      issue: {
        body: `任务 issue：${repo}#159\nCloses ${repo}#159`,
        pull_request: { url: `https://api.github.com/repos/${repo}/pulls/160` },
      },
    },
  }];
  const repairPr = {
    number: 160,
    state: 'closed',
    merged_at: now,
    head: { sha: 'e'.repeat(40) },
    html_url: `https://github.com/${repo}/pull/160`,
  };
  const round2 = standaloneAcceptFixture({ issueState: 'open' });
  const round2Gh = (args) => {
    const path = args[1];
    if (path === `repos/${repo}/issues/154/sub_issues?per_page=100`) return [structuredClone(repairIssue)];
    if (path === `repos/${repo}/issues/159/timeline?per_page=100&page=1`) return structuredClone(repairTimeline);
    if (path === `repos/${repo}/pulls/160`) return structuredClone(repairPr);
    if (path === `repos/${repo}/issues/159/comments?per_page=100&page=1`) {
      return [eventComment({ type: 'verdict_pass', pr: 160, head: 'e'.repeat(40), note: '审查：通过；e2e：通过' }, 5, `${repo}#159`)];
    }
    if (path.startsWith('search/issues?q=')) return { total_count: 0, incomplete_results: false, items: [] };
    return round2.gh(args);
  };
  const r2Facts = inspect(round2Gh, ref);
  assert.equal(r2Facts.ready, true);
  assert.equal(r2Facts.standalone, undefined);
  assert.equal(r2Facts.prs.length, 1);
  assert.equal(r2Facts.children.length, 1);
  assert.equal(r2Facts.children[0].ref, `${repo}#159`);
  const r2Applied = apply(round2Gh, ref, withCloseout({
    revision: r2Facts.revision,
    sc: [
      { id: 'SC1', result: '通过', evidence: 'round 2 unit pass' },
      { id: 'SC2', result: '通过', evidence: 'round 2 CI green' },
    ],
  }, [prRef, `${repo}#160`]), round2.writer);
  assert.equal(r2Applied.state, 'closed');
  assert.equal(r2Applied.lead_cleanup.lead_session, leadAddr);

  // 8) 合并前单审回归(P2-1)：自动关闭的独立 issue 在「不通过」「待人工手测」时 POST 后 readIssue 或 PATCH 失败，原样重试可补完；待人工手测中断后直接 confirmManual 也能补勾 SC
  await t.test('合并前单审回归(P2-1)：closed 独立 issue 不通过/待人工手测中断重试与 confirmManual 补勾 SC', () => {
    for (const injectAt of ['patch', 'readIssue']) {
      // 8a) 「不通过」中断恢复
      const failCase = standaloneAcceptFixture({ issueState: 'closed', issueReason: 'completed' });
      const failFacts = inspect(failCase.gh, ref);
      const failInput = withCloseout({
        revision: failFacts.revision,
        sc: [
          { id: 'SC1', result: '通过', evidence: 'unit pass' },
          { id: 'SC2', result: '不通过', evidence: 'missing check', problem: '补齐静态检查' },
        ],
      }, [prRef]);
      let failOnce = true;
      let issueReads = 0;
      const ghForFail = (args) => {
        if (injectAt === 'readIssue' && args[1] === `repos/${repo}/issues/154`) {
          issueReads += 1;
          if (issueReads === 2 && failOnce) {
            failOnce = false;
            throw new Error('simulated 503 on readIssue');
          }
        }
        return failCase.gh(args);
      };
      const writerForFail = (owner) => {
        const baseWrite = failCase.writer(owner);
        return (method, path, payload) => {
          if (injectAt === 'patch' && method === 'PATCH' && failOnce) {
            failOnce = false;
            throw new Error('simulated 502 on PATCH');
          }
          return baseWrite(method, path, payload);
        };
      };
      assert.throws(() => apply(ghForFail, ref, failInput, writerForFail), /simulated 50[23]/, `不通过 ${injectAt}`);
      assert.equal(failCase.issue.state, 'closed', `不通过 ${injectAt} 中断后仍为 closed`);
      assert.match(failCase.issue.body, /- \[ \] SC1/, `不通过 ${injectAt} 中断后未勾 SC1`);
      const failCommentsBeforeRetry = failCase.comments.length;

      const failRecovered = apply(failCase.gh, ref, failInput, failCase.writer);
      assert.equal(failRecovered.result, '不通过', `不通过 ${injectAt}`);
      assert.equal(failRecovered.state, 'open', `不通过 ${injectAt} 重试应重开`);
      assert.equal(failRecovered.action, '送修复要求', `不通过 ${injectAt} 重试应带修复动作`);
      assert.match(failRecovered.message, /SC2：补齐静态检查/, `不通过 ${injectAt} 重试应返回修复要求`);
      assert.equal(failRecovered.lead?.lead_session, leadAddr, `不通过 ${injectAt}`);
      assert.equal(failCase.comments.length, failCommentsBeforeRetry, `不通过 ${injectAt} 重试不得重复发评论`);
      assert.equal(failCase.issue.state, 'open', `不通过 ${injectAt}`);
      assert.match(failCase.issue.body, /- \[x\] SC1/, `不通过 ${injectAt}`);
      assert.match(failCase.issue.body, /- \[ \] SC2/, `不通过 ${injectAt}`);

      // 再次重试幂等（不再写入）
      const failWritesAfterRecover = failCase.writes.length;
      const failIdempotent = apply(failCase.gh, ref, failInput, failCase.writer);
      assert.equal(failIdempotent.state, 'open', `不通过 ${injectAt} 再次重试`);
      assert.equal(failCase.writes.length, failWritesAfterRecover, `不通过 ${injectAt} 再次重试不应再写入`);

      // 8b) 「待人工手测」中断恢复
      const manualCase = standaloneAcceptFixture({ issueState: 'closed', issueReason: 'completed', issueBody: manualBody });
      const manualFacts = inspect(manualCase.gh, ref);
      const manualInput = withCloseout({
        revision: manualFacts.revision,
        sc: [
          { id: 'SC1', result: '通过', evidence: 'unit pass' },
          { id: 'SC2', result: '人工手测', evidence: '待真机看画面' },
        ],
      }, [prRef]);
      let manualFailOnce = true;
      let manualReads = 0;
      const ghForManual = (args) => {
        if (injectAt === 'readIssue' && args[1] === `repos/${repo}/issues/154`) {
          manualReads += 1;
          if (manualReads === 2 && manualFailOnce) {
            manualFailOnce = false;
            throw new Error('simulated 503 on readIssue');
          }
        }
        return manualCase.gh(args);
      };
      const writerForManual = (owner) => {
        const baseWrite = manualCase.writer(owner);
        return (method, path, payload) => {
          if (injectAt === 'patch' && method === 'PATCH' && manualFailOnce) {
            manualFailOnce = false;
            throw new Error('simulated 502 on PATCH');
          }
          return baseWrite(method, path, payload);
        };
      };
      assert.throws(() => apply(ghForManual, ref, manualInput, writerForManual), /simulated 50[23]/, `待人工手测 ${injectAt}`);
      assert.equal(manualCase.issue.state, 'closed', `待人工手测 ${injectAt}`);
      assert.match(manualCase.issue.body, /- \[ \] SC1/, `待人工手测 ${injectAt}`);
      const manualCommentsBeforeRetry = manualCase.comments.length;

      const manualRecovered = apply(manualCase.gh, ref, manualInput, manualCase.writer);
      assert.equal(manualRecovered.result, '待人工手测', `待人工手测 ${injectAt}`);
      assert.equal(manualRecovered.state, 'open', `待人工手测 ${injectAt} 重试应重开`);
      assert.equal(manualRecovered.action, '等待用户手测', `待人工手测 ${injectAt}`);
      assert.equal(manualCase.comments.length, manualCommentsBeforeRetry, `待人工手测 ${injectAt} 重试不得重复发评论`);
      assert.equal(manualCase.issue.state, 'open', `待人工手测 ${injectAt}`);
      assert.match(manualCase.issue.body, /- \[x\] SC1/, `待人工手测 ${injectAt}`);
      assert.match(manualCase.issue.body, /- \[ \] SC2/, `待人工手测 ${injectAt}`);
    }

    // 8c) 「待人工手测」在 closed 独立 issue 上中断后直接调用 confirmManual：补勾全部 SC 并保持 closed，后续重试幂等且 apply 拒绝
    const directConfirm = standaloneAcceptFixture({ issueState: 'closed', issueReason: 'completed', issueBody: manualBody });
    const dcFacts = inspect(directConfirm.gh, ref);
    const dcInput = withCloseout({
      revision: dcFacts.revision,
      sc: [
        { id: 'SC1', result: '通过', evidence: 'unit pass' },
        { id: 'SC2', result: '人工手测', evidence: '待真机看画面' },
      ],
    }, [prRef]);
    let dcFailOnce = true;
    const dcFlakyWriter = (owner) => {
      const baseWrite = directConfirm.writer(owner);
      return (method, path, payload) => {
        if (method === 'PATCH' && dcFailOnce) {
          dcFailOnce = false;
          throw new Error('simulated 502 on PATCH');
        }
        return baseWrite(method, path, payload);
      };
    };
    assert.throws(() => apply(directConfirm.gh, ref, dcInput, dcFlakyWriter), /simulated 502/);
    assert.equal(directConfirm.issue.state, 'closed');
    assert.match(directConfirm.issue.body, /- \[ \] SC1/);
    assert.match(directConfirm.issue.body, /- \[ \] SC2/);

    const dcConfirmed = confirmManual(directConfirm.gh, ref, directConfirm.writer);
    assert.equal(dcConfirmed.state, 'closed');
    assert.equal(dcConfirmed.lead_cleanup.lead_session, leadAddr);
    assert.match(directConfirm.issue.body, /- \[x\] SC1/);
    assert.match(directConfirm.issue.body, /- \[x\] SC2/);

    const dcWritesAfterConfirm = directConfirm.writes.length;
    const dcRetry = confirmManual(directConfirm.gh, ref, directConfirm.writer);
    assert.equal(dcRetry.state, 'closed');
    assert.equal(directConfirm.writes.length, dcWritesAfterConfirm, 'confirmManual 补勾后重试应幂等无额外写入');
    assert.throws(() => apply(directConfirm.gh, ref, dcInput, directConfirm.writer), /未就绪/);
  });

  // 9) 合并前单审回归(P2-2)：独立 issue 同样执行漏挂子 issue 检查，存在开着的漏挂修复子 issue 时 ready=false 且 apply 拒绝并报出漏挂项
  await t.test('合并前单审回归(P2-2)：独立 issue 执行漏挂子 issue 检查并拒绝未就绪 apply', () => {
    const unlinkedRepair = {
      number: 161,
      state: 'open',
      title: '修复：第 1 轮不通过后的修复项',
      repository_url: `https://api.github.com/repos/${repo}`,
      html_url: `https://github.com/${repo}/issues/161`,
      body: `> 总 issue：${ref}\n\n## 验收标准\n- [ ] SC1 修复。验证：unit\n`,
    };
    const unlinkedCase = standaloneAcceptFixture({ issueState: 'open', unlinkedItems: [unlinkedRepair] });
    const unlinkedFacts = inspect(unlinkedCase.gh, ref);
    assert.equal(unlinkedFacts.ready, false);
    assert.equal(unlinkedFacts.unlinked_children.length, 1);
    assert.equal(unlinkedFacts.unlinked_children[0].ref, `${repo}#161`);
    assert.throws(
      () => apply(unlinkedCase.gh, ref, withCloseout({
        revision: unlinkedFacts.revision,
        sc: [
          { id: 'SC1', result: '通过', evidence: 'unit pass' },
          { id: 'SC2', result: '通过', evidence: 'CI green' },
        ],
      }, [prRef]), unlinkedCase.writer),
      /发现漏挂的开着子 issue：PraiseZhu\/ai-workspace#161/,
    );
    assert.equal(unlinkedCase.writes.length, 0, '存在漏挂子 issue 时 apply 不得写入 GitHub');
  });
});

test('#229 SC5 accept.mjs 输出里样式或交互档子 issue 带 ui_mockup，不涉及档不带且 revision 不变', () => {
  const repo = 'PraiseZhu/ai-workspace';
  const rootRef = `${repo}#227`;
  const styleChildBody = [
    '## 界面与交互预期',
    '样式',
    '',
    '## 界面稿',
    '当前版本：v1 · https://demo.example.invalid/#/PraiseZhu/ai-workspace/issue-228/v1',
    '请确认：',
    '- 配色对比度',
  ].join('\n');
  const interactionChildBody = [
    '## 界面与交互预期',
    '交互',
    '',
    '## 界面稿',
    '当前版本：v2 · https://demo.example.invalid/#/PraiseZhu/ai-workspace/issue-229/v2',
    '请确认：',
    '- 弹窗打开和关闭流程',
  ].join('\n');
  const noneChildBody = [
    '## 界面与交互预期',
    '不涉及：纯逻辑脚本',
  ].join('\n');

  const rootIssue = {
    number: 227,
    state: 'open',
    title: '[总] 界面稿确认机制',
    body: '## 整体验收\n- [ ] SC1 单测通过。验证：unit\n',
    repository_url: `https://api.github.com/repos/${repo}`,
    html_url: `https://github.com/${repo}/issues/227`,
  };
  const subIssues = [
    {
      number: 228,
      state: 'closed',
      state_reason: 'completed',
      title: '[子1/3] 样式档子 issue',
      body: styleChildBody,
      repository_url: `https://api.github.com/repos/${repo}`,
    },
    {
      number: 229,
      state: 'closed',
      state_reason: 'completed',
      title: '[子2/3] 交互档子 issue',
      body: interactionChildBody,
      repository_url: `https://api.github.com/repos/${repo}`,
    },
    {
      number: 230,
      state: 'closed',
      state_reason: 'completed',
      title: '[子3/3] 不涉及档子 issue',
      body: noneChildBody,
      repository_url: `https://api.github.com/repos/${repo}`,
    },
  ];
  const prFor = (num, childNum) => ({
    number: num,
    state: 'closed',
    merged: true,
    head: { sha: 'a'.repeat(40) },
    html_url: `https://github.com/${repo}/pull/${num}`,
    body: `任务 issue：${repo}#${childNum}`,
  });

  const fixture = {
    [`api repos/${repo}/issues/227`]: rootIssue,
    [`api repos/${repo}/issues/227/sub_issues?per_page=100`]: subIssues,
    [`api repos/${repo}/issues/227/comments?per_page=100&page=1`]: [],
    [`api repos/${repo}/issues/228/timeline?per_page=100&page=1`]: [
      { event: 'cross-referenced', source: { issue: { number: 301, pull_request: { url: `https://api.github.com/repos/${repo}/pulls/301` }, repository_url: `https://api.github.com/repos/${repo}`, body: `任务 issue：${repo}#228` } } },
    ],
    [`api repos/${repo}/issues/229/timeline?per_page=100&page=1`]: [
      { event: 'cross-referenced', source: { issue: { number: 302, pull_request: { url: `https://api.github.com/repos/${repo}/pulls/302` }, repository_url: `https://api.github.com/repos/${repo}`, body: `任务 issue：${repo}#229` } } },
    ],
    [`api repos/${repo}/issues/230/timeline?per_page=100&page=1`]: [
      { event: 'cross-referenced', source: { issue: { number: 303, pull_request: { url: `https://api.github.com/repos/${repo}/pulls/303` }, repository_url: `https://api.github.com/repos/${repo}`, body: `任务 issue：${repo}#230` } } },
    ],
    [`api repos/${repo}/pulls/301`]: prFor(301, 228),
    [`api repos/${repo}/pulls/302`]: prFor(302, 229),
    [`api repos/${repo}/pulls/303`]: prFor(303, 230),
    [`api repos/${repo}/issues/228/comments?per_page=100&page=1`]: [
      {
        id: 11,
        user: { login: 'PraiseZhu' },
        body: '确认 v1',
        html_url: `https://github.com/${repo}/issues/228#issuecomment-11`,
      },
    ],
    [`api repos/${repo}/issues/229/comments?per_page=100&page=1`]: [
      {
        id: 21,
        user: { login: 'PraiseZhu' },
        body: '确认 v1',
        html_url: `https://github.com/${repo}/issues/229#issuecomment-21`,
      },
      {
        id: 22,
        user: { login: 'PraiseZhu' },
        body: '确认 v2\n由 BUILD 代贴：用户 2026-12-15 10:00 在 Cindy 说「可以」',
        html_url: `https://github.com/${repo}/issues/229#issuecomment-22`,
      },
    ],
  };

  const makeGh = (overrideSubIssues = subIssues) => {
    const subIssuesKey = `api repos/${repo}/issues/227/sub_issues?per_page=100`;
    return (args) => {
      const key = args.join(' ');
      if (key.startsWith('api search/issues?')) return { items: [], total_count: 0, incomplete_results: false };
      if (key === subIssuesKey) return overrideSubIssues;
      if (Object.hasOwn(fixture, key)) return fixture[key];
      throw new Error(`unexpected gh: ${key}`);
    };
  };

  const inspected = inspect(makeGh(), rootRef);
  const byRef = new Map(inspected.children.map((c) => [c.ref, c]));

  assert.deepEqual(byRef.get(`${repo}#228`).ui_mockup, {
    version: 1,
    url: 'https://demo.example.invalid/#/PraiseZhu/ai-workspace/issue-228/v1',
    confirm_comment: `https://github.com/${repo}/issues/228#issuecomment-11`,
  });
  assert.deepEqual(byRef.get(`${repo}#229`).ui_mockup, {
    version: 2,
    url: 'https://demo.example.invalid/#/PraiseZhu/ai-workspace/issue-229/v2',
    confirm_comment: `https://github.com/${repo}/issues/229#issuecomment-22`,
  });
  assert.equal(Object.hasOwn(byRef.get(`${repo}#230`), 'ui_mockup'), false, '不涉及档子 issue 不带 ui_mockup');

  // 同一组子 issue 在去掉界面稿段/改为不涉及档前后，revision 必须完全一致（确保 ui_mockup 未混入 computeRevision 载荷）
  assert.match(inspected.revision, /^[0-9a-f]{16,}$/);
  const inspectedAllNone = inspect(
    makeGh(subIssues.map((s) => ({ ...s, body: noneChildBody }))),
    rootRef,
  );
  assert.equal(inspectedAllNone.children.some((c) => Object.hasOwn(c, 'ui_mockup')), false);
  assert.equal(inspected.revision, inspectedAllNone.revision, '带 ui_mockup 与全部不涉及档的 revision 必须一致');

  const inspectedNoMockupSection = inspect(
    makeGh([
      { ...subIssues[0], body: '## 界面与交互预期\n样式\n' },
      { ...subIssues[1], body: '## 界面与交互预期\n交互\n' },
      subIssues[2],
    ]),
    rootRef,
  );
  assert.deepEqual(
    inspectedNoMockupSection.children.find((c) => c.ref === `${repo}#228`).ui_mockup,
    { version: null, url: null, confirm_comment: null },
  );
  assert.equal(inspected.revision, inspectedNoMockupSection.revision, '同一组样式/交互档有无界面稿段时 revision 必须一致');
});

test('#233 SC3：check-pr --stage merge 与 accept.mjs auditMergedPrs 对同一组事件夹具给出完全一致结论', () => {
  const repo = 'xindong/example';
  const item = `${repo}#11`;
  const pr = 12;
  const currentHead = 'a'.repeat(40);
  const oldHead = 'b'.repeat(40);
  const cases = [
    { name: '只有无备注 verdict_pass', expected: false, events: [{ type: 'verdict_pass', pr, head: currentHead, note: '' }] },
    { name: 'verdict_pass + 仅审查 prereview', expected: false, events: [{ type: 'verdict_pass', pr, head: currentHead, note: '' }, { type: 'prereview', pr, head: currentHead, note: '审查：通过（w1）' }] },
    { name: 'verdict_pass + 仅 e2e prereview', expected: false, events: [{ type: 'verdict_pass', pr, head: currentHead, note: '' }, { type: 'prereview', pr, head: currentHead, note: 'e2e：通过（w2）' }] },
    { name: '审查与 e2e 分散在两条事件', expected: false, events: [{ type: 'verdict_pass', pr, head: currentHead, note: '审查：通过' }, { type: 'prereview', pr, head: currentHead, note: 'e2e：通过' }] },
    { name: '备注含 e2e：不通过', expected: false, events: [{ type: 'verdict_pass', pr, head: currentHead, note: '' }, { type: 'prereview', pr, head: currentHead, note: '审查：通过；e2e：不通过' }] },
    { name: '备注含未豁免失败词', expected: false, events: [{ type: 'verdict_pass', pr, head: currentHead, note: '' }, { type: 'prereview', pr, head: currentHead, note: '审查：通过；e2e：通过；冒烟失败' }] },
    { name: '通过记录仅在旧 head', expected: false, events: [{ type: 'verdict_pass', pr, head: currentHead, note: '' }, { type: 'prereview', pr, head: oldHead, note: '审查：通过；e2e：通过' }] },
    { name: '通过记录挂在 verdict_revise', expected: false, events: [{ type: 'verdict_pass', pr, head: currentHead, note: '' }, { type: 'verdict_revise', pr, head: currentHead, note: '审查：通过；e2e：通过' }] },
    { name: 'verdict_pass + 完整 prereview', expected: true, events: [{ type: 'verdict_pass', pr, head: currentHead, note: '' }, { type: 'prereview', pr, head: currentHead, note: '审查：通过（w1）；e2e：通过（w2）' }] },
    { name: 'verdict_pass 自身含两项通过', expected: true, events: [{ type: 'verdict_pass', pr, head: currentHead, note: 'review: passed; e2e: success' }] },
    { name: '含反证失败词仍放行', expected: true, events: [{ type: 'verdict_pass', pr, head: currentHead, note: '' }, { type: 'prereview', pr, head: currentHead, note: '审查：通过（w1）；e2e：通过（反证：撤掉修复就失败）' }] },
  ];

  for (const tc of cases) {
    const comments = tc.events.map((e, i) => ({
      id: 10 + i,
      user: { login: 'PraiseZhu' },
      created_at: `2026-12-15T01:0${i}:00Z`,
      body: `批准执行事件\n\n<!-- approve-exec:event v1 ${JSON.stringify({ ref: item, at: `2026-12-15T01:0${i}:00Z`, id: `id${i}`, ...e })} -->`,
    }));
    const gh = (args) => {
      const key = args.join(' ');
      if (key === 'api user --jq .login') return 'PraiseZhu';
      if (key === `api repos/${repo}/pulls/${pr}`) return { head: { sha: currentHead }, state: 'open', draft: false, merged: false, body: '' };
      if (key === `api repos/${repo}/issues/11`) return { body: '> 独立 issue' };
      if (key.startsWith(`api repos/${repo}/issues/11/comments`)) return comments;
      throw new Error(`unexpected gh call: ${key}`);
    };
    const mergeOk = checkPr({ gh, checks: () => [{ name: 'unit', bucket: 'pass' }], ref: item, pr, stage: 'merge' }).ok;
    const auditOk = auditMergedPrs(
      { comments: [] },
      [{ item, ref: `${repo}#${pr}`, head: currentHead }],
      () => tc.events.map((e, i) => ({ ref: item, at: `2026-12-15T01:0${i}:00Z`, comment_id: 10 + i, ...e })),
    ).length === 0;
    assert.equal(mergeOk, tc.expected, `${tc.name}: check-pr --stage merge 结论不符`);
    assert.equal(auditOk, tc.expected, `${tc.name}: accept.mjs auditMergedPrs 结论不符`);
    assert.equal(mergeOk, auditOk, `${tc.name}: 两端结论不一致`);
  }
});

test('#238 SC2：accept.mjs 事后核查与 check-pr --stage merge 对新 Mivo 仓四种情况结论完全一致', () => {
  const newMivo = 'xindong/cindy-mivo-plugin';
  const oldMivo = 'xindong/mivo-canvas-plugin';
  const nonMivo = 'xindong/example';
  const currentHead = 'a'.repeat(40);
  const pr = 225;
  const okRun = { id: 100, name: 'review-pr', head_sha: currentHead, status: 'completed', conclusion: 'success', output: { title: '审查通过(standard)' } };
  const autoPassRun = { id: 101, name: 'review-pr', head_sha: currentHead, status: 'completed', conclusion: 'success', output: { title: '受保护路径:作者为维护者,自动放行' } };
  const failedRun = { id: 102, name: 'review-pr', head_sha: currentHead, status: 'completed', conclusion: 'failure', output: { title: '有 P1 问题' } };
  const mergeReady = [{ name: 'mivo-review:merge-ready' }];

  const cases = [
    {
      name: '新 Mivo 仓：审查机放行 + 仅 e2e 通过记录（无本地审查记录）→ 通过',
      repo: newMivo, labels: mergeReady, checkRuns: [okRun],
      events: [{ type: 'verdict_pass', pr, head: currentHead, note: '' }, { type: 'prereview', pr, head: currentHead, note: 'e2e：通过（worker-e2e-1）' }],
      expected: true,
    },
    {
      name: '新 Mivo 仓：审查机放行 + 约定写法「审查：放行（审查机，...）；e2e：通过」→ 通过',
      repo: newMivo, labels: mergeReady, checkRuns: [okRun],
      events: [{ type: 'verdict_pass', pr, head: currentHead, note: '' }, { type: 'prereview', pr, head: currentHead, note: '审查：放行（审查机，https://github.com/xindong/cindy-mivo-plugin/runs/100）；e2e：通过（worker-e2e-1）' }],
      expected: true,
    },
    {
      name: '新 Mivo 仓：review-pr 标题含自动放行 + 仅 e2e → 拦下并提示缺本地审查',
      repo: newMivo, labels: mergeReady, checkRuns: [autoPassRun],
      events: [{ type: 'verdict_pass', pr, head: currentHead, note: '' }, { type: 'prereview', pr, head: currentHead, note: 'e2e：通过（worker-e2e-1）' }],
      expected: false,
      matchDetail: /自动放行.*本地/,
    },
    {
      name: '新 Mivo 仓：review-pr 标题含自动放行 + 审查：放行（非本地审查）→ 拦下并提示缺本地审查',
      repo: newMivo, labels: mergeReady, checkRuns: [autoPassRun],
      events: [{ type: 'verdict_pass', pr, head: currentHead, note: '' }, { type: 'prereview', pr, head: currentHead, note: '审查：放行（审查机，https://example.com）；e2e：通过（worker-e2e-1）' }],
      expected: false,
      matchDetail: /自动放行.*本地/,
    },
    {
      name: '新 Mivo 仓：review-pr 标题含自动放行 + 本地审查通过 + e2e 通过 → 通过',
      repo: newMivo, labels: mergeReady, checkRuns: [autoPassRun],
      events: [{ type: 'verdict_pass', pr, head: currentHead, note: '' }, { type: 'prereview', pr, head: currentHead, note: '审查：通过（worker-review-1）；e2e：通过（worker-e2e-1）' }],
      expected: true,
    },
    {
      name: '新 Mivo 仓：review-pr 检查失败 + 审查：放行 → 拦下',
      repo: newMivo, labels: mergeReady, checkRuns: [failedRun],
      events: [{ type: 'verdict_pass', pr, head: currentHead, note: '' }, { type: 'prereview', pr, head: currentHead, note: '审查：放行（审查机）；e2e：通过（w1）' }],
      expected: false,
    },
    {
      name: '新 Mivo 仓：缺 mivo-review:merge-ready 标签 + 审查：放行 → 拦下',
      repo: newMivo, labels: [], checkRuns: [okRun],
      events: [{ type: 'verdict_pass', pr, head: currentHead, note: '' }, { type: 'prereview', pr, head: currentHead, note: '审查：放行（审查机）；e2e：通过（w1）' }],
      expected: false,
      matchDetail: /mivo-review:merge-ready/,
    },
    {
      name: '新 Mivo 仓：加急 admin 合并例外（无审查机放行，本地审查通过 + e2e 通过）→ 通过',
      repo: newMivo, labels: [], checkRuns: [],
      events: [{ type: 'verdict_pass', pr, head: currentHead, note: '' }, { type: 'prereview', pr, head: currentHead, note: '审查：通过（w1）；e2e：通过（w2）' }],
      expected: true,
    },
    {
      name: '老 Mivo 仓：仅 e2e 通过记录仍拦下（与改前一致）',
      repo: oldMivo, labels: mergeReady, checkRuns: [okRun],
      events: [{ type: 'verdict_pass', pr, head: currentHead, note: '' }, { type: 'prereview', pr, head: currentHead, note: 'e2e：通过（w1）' }],
      expected: false,
    },
    {
      name: '非 Mivo 仓：仅 e2e 通过记录仍拦下（与改前一致）',
      repo: nonMivo, labels: mergeReady, checkRuns: [okRun],
      events: [{ type: 'verdict_pass', pr, head: currentHead, note: '' }, { type: 'prereview', pr, head: currentHead, note: 'e2e：通过（w1）' }],
      expected: false,
    },
  ];

  for (const tc of cases) {
    const item = `${tc.repo}#11`;
    const comments = tc.events.map((e, i) => ({
      id: 10 + i,
      user: { login: 'PraiseZhu' },
      created_at: `2026-12-15T01:0${i}:00Z`,
      body: `批准执行事件\n\n<!-- approve-exec:event v1 ${JSON.stringify({ ref: item, at: `2026-12-15T01:0${i}:00Z`, id: `m238_${i}`, ...e })} -->`,
    }));
    const mergeGh = (args) => {
      const key = args.join(' ');
      if (key === 'api user --jq .login') return 'PraiseZhu';
      if (key === `api repos/${tc.repo}/pulls/${pr}`) {
        return { head: { sha: currentHead }, base: { ref: 'main' }, state: 'open', draft: false, merged: false, labels: tc.labels, body: '' };
      }
      if (key === `api repos/${tc.repo}/issues/11`) return { body: '> 独立 issue' };
      if (key.startsWith(`api repos/${tc.repo}/issues/11/comments`)) return comments;
      if (key === `api repos/${tc.repo}/commits/${currentHead}/check-runs?per_page=100&page=1`) {
        return { total_count: tc.checkRuns.length, check_runs: tc.checkRuns };
      }
      throw new Error(`unexpected merge gh call: ${key}`);
    };
    const hasMergeReady = tc.labels.some((l) => l.name === 'mivo-review:merge-ready');
    const prEvents = hasMergeReady
      ? [
          { id: 1, event: 'labeled', label: { name: 'mivo-review:merge-ready' }, actor: { login: 'praisebuild[bot]' }, created_at: '2026-12-15T01:05:00Z' },
          { id: 2, event: 'merged', actor: { login: 'praise-merge[bot]' }, created_at: '2026-12-15T01:10:00Z' },
          { id: 3, event: 'unlabeled', label: { name: 'mivo-review:merge-ready' }, actor: { login: 'praisebuild[bot]' }, created_at: '2026-12-15T01:10:45Z' },
        ]
      : [{ id: 2, event: 'merged', actor: { login: 'praise-merge[bot]' }, created_at: '2026-12-15T01:10:00Z' }];
    const auditGh = (args) => {
      const key = args.join(' ');
      if (key === `api repos/${tc.repo}/pulls/${pr}`) {
        return { head: { sha: currentHead }, base: { ref: 'main' }, state: 'closed', draft: false, merged: true, merged_at: '2026-12-15T01:10:00Z', labels: [], body: '' };
      }
      if (key === `api repos/${tc.repo}/commits/${currentHead}/check-runs?per_page=100&page=1`) {
        return { total_count: tc.checkRuns.length, check_runs: tc.checkRuns };
      }
      if (key === `api repos/${tc.repo}/issues/${pr}/events?per_page=100&page=1`) {
        return prEvents;
      }
      throw new Error(`unexpected audit gh call: ${key}`);
    };
    const mergeRes = checkPr({ gh: mergeGh, checks: () => [{ name: 'unit', bucket: 'pass' }], ref: item, pr, stage: 'merge' });
    const auditProblems = auditMergedPrs(
      { comments: [] },
      [{ item, ref: `${tc.repo}#${pr}`, head: currentHead }],
      () => tc.events.map((e, i) => ({ ref: item, at: `2026-12-15T01:0${i}:00Z`, comment_id: 10 + i, ...e })),
      auditGh,
    );
    const auditOk = auditProblems.length === 0;
    assert.equal(mergeRes.ok, tc.expected, `${tc.name}: check-pr --stage merge 结论不符`);
    assert.equal(auditOk, tc.expected, `${tc.name}: accept.mjs auditMergedPrs 结论不符`);
    assert.equal(mergeRes.ok, auditOk, `${tc.name}: 两端结论不一致`);
    if (tc.matchDetail) {
      assert.match(mergeRes.checks.find((c) => c.name === 'review_e2e_record').detail, tc.matchDetail, `${tc.name}: check-pr 提示不符`);
      assert.match(auditProblems[0].evidence, tc.matchDetail, `${tc.name}: accept.mjs 提示不符`);
      assert.equal(auditProblems[0].problem.includes(auditProblems[0].evidence), false, `${tc.name}: problem 不应重复拼接 evidence`);
    }
  }
});

test('#238 事后核查合并时刻标签状态：合并后摘标通过、合并时无标拦、读取失败/分页不全拦', () => {
  const repo = 'xindong/cindy-mivo-plugin';
  const item = `${repo}#190`;
  const pr = 197;
  const head = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const okRun = { id: 49100000301, name: 'review-pr', head_sha: head, status: 'completed', conclusion: 'success', output: { title: '审查通过(standard)' } };
  const passEvents = [
    { ref: item, type: 'verdict_pass', pr, head, note: '', at: '2026-12-14T07:22:00Z', comment_id: 1 },
    { ref: item, type: 'prereview', pr, head, note: '审查：放行（审查机，https://github.com/xindong/cindy-mivo-plugin/runs/49100000301）；e2e：通过（w1）', at: '2026-12-14T07:21:00Z', comment_id: 2 },
  ];

  const runAudit = (eventsHandler, pullLabels = []) => auditMergedPrs(
    { comments: [] },
    [{ item, ref: `${repo}#${pr}`, head }],
    () => passEvents,
    (args) => {
      const key = args.join(' ');
      if (key === `api repos/${repo}/pulls/${pr}`) {
        return { head: { sha: head }, base: { ref: 'main' }, state: 'closed', merged: true, merged_at: '2026-12-14T07:24:37Z', labels: pullLabels };
      }
      if (key === `api repos/${repo}/commits/${head}/check-runs?per_page=100&page=1`) {
        return { total_count: 1, check_runs: [okRun] };
      }
      if (key.startsWith(`api repos/${repo}/issues/${pr}/events?`)) {
        return eventsHandler(key);
      }
      throw new Error(`unexpected gh call: ${key}`);
    },
  );

  // 1) 合并时带标签、合并后 31 秒被 praisebuild[bot] 摘掉（当前 labels 已无该标签）→ 通过
  const unlabeledAfterMerge = runAudit(() => [
    { id: 10000000001, event: 'labeled', label: { name: 'mivo-review:merge-ready' }, actor: { login: 'praisebuild[bot]' }, created_at: '2026-12-14T07:20:50Z' },
    { id: 10000000002, event: 'merged', actor: { login: 'praise-merge[bot]' }, created_at: '2026-12-14T07:24:37Z' },
    { id: 10000000003, event: 'unlabeled', label: { name: 'mivo-review:merge-ready' }, actor: { login: 'praisebuild[bot]' }, created_at: '2026-12-14T07:25:08Z' },
  ], [{ name: 'canvas' }]);
  assert.deepEqual(unlabeledAfterMerge, []);

  // 2) 合并时就没有标签（从未挂标 / 合并前被摘 / 合并后才补标）→ 仍拦
  const neverLabeled = runAudit(() => [
    { id: 1, event: 'labeled', label: { name: 'canvas' }, created_at: '2026-12-14T07:00:00Z' },
    { id: 2, event: 'merged', created_at: '2026-12-14T07:24:37Z' },
  ]);
  assert.equal(neverLabeled.length, 1);
  assert.match(neverLabeled[0].evidence, /mivo-review:merge-ready/);

  const unlabeledBeforeMerge = runAudit(() => [
    { id: 1, event: 'labeled', label: { name: 'mivo-review:merge-ready' }, created_at: '2026-12-14T07:10:00Z' },
    { id: 2, event: 'unlabeled', label: { name: 'mivo-review:merge-ready' }, created_at: '2026-12-14T07:20:00Z' },
    { id: 3, event: 'merged', created_at: '2026-12-14T07:24:37Z' },
  ]);
  assert.equal(unlabeledBeforeMerge.length, 1);
  assert.match(unlabeledBeforeMerge[0].evidence, /mivo-review:merge-ready/);

  const labeledAfterMergeOnly = runAudit(() => [
    { id: 1, event: 'merged', created_at: '2026-12-14T07:24:37Z' },
    { id: 2, event: 'labeled', label: { name: 'mivo-review:merge-ready' }, created_at: '2026-12-14T07:25:00Z' },
  ], [{ name: 'mivo-review:merge-ready' }]);
  assert.equal(labeledAfterMergeOnly.length, 1);
  assert.match(labeledAfterMergeOnly[0].evidence, /mivo-review:merge-ready/);

  // 3) 读取失败 / 第 2 页读取失败（分页不全） / 缺 merged 事件 → fail-closed 仍拦
  const readFailed = runAudit(() => { throw new Error('HTTP 503'); });
  assert.equal(readFailed.length, 1);
  assert.match(readFailed[0].evidence, /读不到 PR #197 的事件列表/);

  const filler = Array.from({ length: 100 }, (_, i) => ({
    id: i + 1, event: 'labeled', label: { name: 'canvas' }, created_at: '2026-12-14T06:00:00Z',
  }));
  const page2Failed = runAudit((key) => {
    if (key.endsWith('&page=1')) return filler;
    throw new Error('page 2 failed');
  });
  assert.equal(page2Failed.length, 1);
  assert.match(page2Failed[0].evidence, /读不到 PR #197 的事件列表/);

  const tooManyPages = runAudit(() => filler);
  assert.equal(tooManyPages.length, 1);
  assert.match(tooManyPages[0].evidence, /无法完整核对/);

  const missingMergedEvent = runAudit(() => [
    { id: 1, event: 'labeled', label: { name: 'mivo-review:merge-ready' }, created_at: '2026-12-14T07:20:50Z' },
  ]);
  assert.equal(missingMergedEvent.length, 1);
  assert.match(missingMergedEvent[0].evidence, /缺少 merged 事件/);
});

test('#393 SC7：accept 合并后核查读取合并 head 上的 local-review 检查', () => {
  const repo = 'PraiseZhu/ai-workspace';
  const pr = 394;
  const head = 'a'.repeat(40);
  const mergedAt = '2026-12-20T10:00:00Z';
  const merged = [{ item: `${repo}#393`, ref: `${repo}#${pr}`, head, pull: { merged_at: mergedAt } }];
  const gh = (args) => {
    const path = args.join(' ');
    if (path === `api repos/${repo}/commits/${head}/check-runs?per_page=100&page=1`) {
      return { total_count: 1, check_runs: [{ id: 7, name: 'local-review', app: { id: 5356740 }, head_sha: head, status: 'completed', conclusion: 'success', external_id: 'tier=single', html_url: 'https://github.com/PraiseZhu/ai-workspace/runs/7' }] };
    }
    if (path === `api repos/${repo}/issues/${pr}/events?per_page=100&page=1`) {
      return [
        { event: 'labeled', label: { name: '审查:单审' }, created_at: '2026-12-20T09:59:00Z' },
        { event: 'merged', created_at: mergedAt },
      ];
    }
    throw new Error(`unexpected ${path}`);
  };
  const result = auditMergedPrs({ comments: [] }, merged, () => [{ type: 'verdict_pass', pr, head }], gh);
  assert.deepEqual(result, []);
});

test('#393 SC3：BUILD 工作台真实写法回放不因证据文字格式被拦', () => {
  const f = github({ layer: 'cindy-mac' });
  const inspected = inspect(f.gh, root);
  const out = apply(f.gh, root, judgment(f.gh, [
    pass('SC1'),
    { id: 'SC2', result: '通过', evidence_kind: 'auto', evidence_source: 'BUILD 在工作站复跑（工作台仓 main a01699c）', evidence: 'exit 0' },
  ]), f.writer);
  assert.equal(out.state, 'closed');
  assert.equal(inspected.sc[1].layer, 'cindy-mac');
});

import { resolveRequestedPermissions } from '../../approve-exec/scripts/lib/app-token.mjs';
import { finalVideo } from '../scripts/accept.mjs';
import { createHash as hashVideo } from 'node:crypto';
test('终验过才送，用户通过后上传私有附件并下载验算', t => {
  const dir = mkdtempSync(join(tmpdir(),'film-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const file = join(dir,'demo.mp4');
  writeFileSync(file,'sample');
  const sha256 = hashVideo('sha256').update('sample').digest('hex');
  const input = {repo:'sample/demo',file,sha256,tag:'demo',verdict:{role:'BUILD',result:'pass',sha256}};
  assert.throws(() => finalVideo({...input,verdict:null}));
  const privateRepo = () => 'PRIVATE';
  assert(finalVideo(input, privateRepo).send);
  for (const repo of ['../..', './foo', 'foo/..', 'foo/.', '../foo'])
    assert.throws(() => finalVideo({...input, repo}, assert.fail), /私有仓/);
  assert.throws(() => finalVideo(input, () => 'PUBLIC'), /私有仓/);
  writeFileSync(file, 'changed');
  assert.throws(() => finalVideo(input, privateRepo), /原片已变更/);
  writeFileSync(file, 'sample');
  input.delivery = {ok:true,sha256};
  assert.throws(() => finalVideo(input, privateRepo),/用户确认/);
  input.reply = {role:'user',message_id:'demo',decision:'通过',sha256};
  const gh = ([cmd,action]) => cmd === 'repo' ? 'PRIVATE' : action === 'view' ? '{"assets":[]}' : 'sample';
  assert(finalVideo(input,gh).close);
  const f = github();
  const header = '> 总 issue · 执行类型 视频\n';
  f.issue.body = header + f.issue.body;
  const video = { ...input, repo: root.split('#')[0] };
  const calls = [];
  const client = args => {
    if (!['repo', 'release'].includes(args[0])) return f.gh(args);
    calls.push(args[1]);
    return gh(args);
  };
  const submit = () => apply(client, root, { ...judgment(f.gh, [pass('SC1'), pass('SC2')]), video }, f.writer);
  f.issue.body = header + f.issue.body;
  assert.throws(submit, /多个声明/);
  assert.deepEqual(writes(f.calls), []);
  f.issue.body = f.issue.body.slice(header.length);
  const limited = args => {
    if (args[1] === 'upload') return resolveRequestedPermissions('PraiseBuild', { write: true, permissions: { contents: 'write' } });
    return gh(args);
  };
  const pending = apply(f.gh, root, { ...judgment(f.gh, [pass('SC1'), pass('SC2')]), video }, f.writer, limited);
  assert.deepEqual(pending.upload_required, { repo: video.repo, tag: 'demo', asset: 'demo.mp4', sha256 });
  assert.equal(pending.close, false);
  assert.deepEqual(writes(f.calls), []);
  const uploaded = args => args[0] === 'release' && args[1] === 'view' ? { assets: [{ name: 'demo.mp4' }] } : limited(args);
  assert.equal(finalVideo(video, uploaded).close, true);
  const out = submit();
  assert.equal(out.state, 'closed');
  assert.deepEqual(calls, ['view', 'view', 'upload', 'download']);
  assert.deepEqual(out.archive, { tag: 'demo', asset: 'demo.mp4', sha256 });
  assert.ok(writes(f.calls)[0][2].body.includes('tag=demo asset=demo.mp4 SHA256=' + sha256));
  const publicRepo = args => args[0] === 'repo' ? 'PUBLIC' : gh(args);
  assert.throws(() => finalVideo(input,publicRepo),/只允许私有仓/);
  assert.throws(() => finalVideo({...input,tag:undefined},gh),/只允许私有仓/);
  assert.throws(() => finalVideo({...input,delivery:{ok:'false',sha256}},gh),/等待成片/);
  const bad = join(dir,'-bad.mp4');
  writeFileSync(bad,'sample');
  assert.throws(() => finalVideo({...input,file:bad},gh),/安全的附件名/);
  assert.throws(() => finalVideo(input,args=>args[1]==='download'?'other':gh(args)),/校验/);
});

test('视频终验缺收尾或验收失败时不访问发布附件', () => {
  const f = github();
  f.issue.body = '> 总 issue · 执行类型 视频\n' + f.issue.body;
  const video = {repo:'xindong/example'};
  assert(apply(f.gh,root,{video},f.writer).migration_required);
  const input = {...judgment(f.gh,[pass('SC1'),fail('SC2')]),video};
  assert.equal(apply(f.gh,root,input,f.writer).state,'open');
});

test('#521 总单统一走主控路由', () => {
  const skill = readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8');
  const step = skill.match(/^3\. 向 `scripts\/start\.mjs`[^]*?(?=^4\. )/m)?.[0] ?? '';
  assert.match(step, /praise-decide.*Opus 5\.5 high（合并池）→ PC Neon xhigh → 谷歌订阅 Opus 5\.5 high/);
  assert.doesNotMatch(step, /get_subscription_usage|30%|--opus-|--gpt-/);
});

test('#675 SC6：仓内非测试脚本文件不含 independent_lead 与「独立单主控」', () => {
  const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
  const pattern = ['independent' + '_lead', '独立单' + '主控', '转送' + '派单'].join('|');
  const res = spawnSync(
    'git',
    ['grep', '-n', '-E', pattern, '--', ':!*.md', ':!*test*', ':!*Test*'],
    { cwd: repoRoot, encoding: 'utf8' },
  );
  assert.equal(res.error, undefined, `git grep 执行失败：${res.error?.message}`);
  assert.equal(res.stderr, '', `git grep stderr 非空：${res.stderr}`);
  assert.equal(res.status, 1, `仓内非测试脚本文件仍有残留（exit=${res.status}）：\n${res.stdout}`);
  assert.equal(res.stdout, '');
});

test('#724 归属与真实运行回归：SKILL.md 区分验收/引用/豁免/实测，--originals 拒绝主体错位', () => {
  const skill = readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8');
  for (const must of ['区分验收、引用、豁免和实测', 'direct_run', 'cited', 'waived', 'unverified', '--originals', '追加记录']) {
    assert.ok(skill.includes(must), `build-accept SKILL.md 缺少「${must}」`);
  }
  const f = github();
  const inspected = inspect(f.gh, root);
  const rev = inspected.revision;
  const execHead = inspected.children[0].prs[0].head;
  const execRec = {
    id: 'exec-run-1',
    task: 'xindong/example#11',
    sc_id: 'SC1',
    version: execHead,
    actor: 'executor',
    method: 'unit',
    at: '2026-12-26T00:00:00Z',
    scope: { total: 42, executed: 42, passed: 42 },
    record_ref: 'https://github.com/xindong/example/runs/72401',
    outcome: 'passed',
  };
  const sc2Rec = {
    ...execRec,
    id: 'exec-run-2',
    sc_id: 'SC2',
    record_ref: 'https://github.com/xindong/example/runs/72402',
    scope: { total: 2, executed: 2, passed: 2 },
  };
  const originals = { [execRec.record_ref]: execRec, [sc2Rec.record_ref]: sc2Rec };
  assert.throws(
    () => apply(f.gh, root, {
      ...judgment(f.gh, [
        { id: 'SC1', result: '通过', evidence: 'ok', claim_mode: 'direct_run', evidence_records: [{ ...execRec, actor: 'build' }] },
        { id: 'SC2', result: '通过', evidence: 'ok', claim_mode: 'cited', source_actor: 'executor', evidence_records: [sc2Rec] },
      ]),
      revision: rev,
      verification_schema: 1,
    }, f.writer, f.gh, { originals }),
    /主体错位/,
  );
  const ok = apply(f.gh, root, {
    ...judgment(f.gh, [
      { id: 'SC1', result: '通过', evidence: '引用执行者实测', claim_mode: 'cited', source_actor: 'executor', evidence_records: [execRec] },
      { id: 'SC2', result: '通过', evidence: '引用执行者实测', claim_mode: 'cited', source_actor: 'executor', evidence_records: [sc2Rec] },
    ]),
    revision: rev,
    verification_schema: 1,
  }, f.writer, f.gh, { originals });
  assert.equal(ok.result, '通过');
  assert.equal(ok.verification.by_actor.executor.direct_passed, 44);
  assert.equal(ok.verification.by_actor.build.direct_executed, 0);
});

test('#745 合法引用沿用执行者，原件与验收均核实后幂等落待审台账', async t => {
  const { recordKnowledge, BUILD_LOGIN } = await import('../scripts/accept.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'learn-'));
  const old = { ...process.env };
  t.after(() => {
    for (const key of ['APPROVE_EXEC_SPECIALTY', 'APPROVE_EXEC_EVOLUTION_DIR']) {
      if (old[key] === undefined) delete process.env[key];
      else process.env[key] = old[key];
    }
    rmSync(dir, { recursive: true, force: true });
  });
  process.env.APPROVE_EXEC_SPECIALTY = 'workspace';
  process.env.APPROVE_EXEC_EVOLUTION_DIR = dir;
  const head = 'f'.repeat(40), path = 'skills/approve-exec/scripts/batch.mjs', repo = 'PraiseZhu/ai-workspace';
  const item = repo + '#11', actor = 'executor', reference = 'https://github.com/' + repo + '/runs/31';
  const fact = { module: 'dispatch', head, observation: 'confirmed', kind: 'engineering', state: 'active',
    cause: 'b'.repeat(40), source: 'verification', event: 31, trigger: 1, impact: 2, correction: 3,
    counterexample: 4, boundary: 5 };
  const row = { item, repo, issue: 11, pr: 12, head, author: 'PraiseZhu', paths: [path], scope: [path],
    record: { knowledge: { roles: { acceptance: { specialty: true } } },
      facts: [{ sc: 'SC1', actor, reference, path, fact }] } };
  const proof = { sc_id: 'SC1', result: '通过', claimant: 'build', actual_actor: actor, claim_mode: 'cited',
    cited_from: actor, original_verified: true, records: [{ id: 'proof', actor, version: head, record_ref: reference,
      task: item, outcome: 'passed', scope: { executed: 1 } }] };
  const receipt = { id: 123, login: BUILD_LOGIN, state: 'closed', result: '通过' };
  const run = (changes = {}, receiptChanges = {}, originals = { [reference]: { facts: [{ path, fact }] } }) =>
    recordKnowledge([row], { ok: true, sc_results: [{ ...proof, ...changes }] }, { ...receipt, ...receiptChanges }, originals);
  for (const change of [{ result: '人工手测' }, { actual_actor: 'build' }, { claim_mode: 'waived' }, { original_verified: false },
    { cited_from: 'lead' }, { records: [] }]) assert.equal(run(change).status, '待核');
  assert.equal(run({}, { login: 'other' }).status, '待核');
  assert.equal(run({}, { state: 'open' }).status, '待核');
  assert.equal(run({}, {}, {}).status, '待核');
  const original = { id: 'proof', record_ref: reference, facts: [{ path, fact }] };
  assert.equal(run({}, {}, { proof: { id: 'proof' }, [reference]: { ...original, id: 'other' } }).status, '待核');
  const scoped = { ...proof.records[0], version: repo + '#12@' + head };
  assert.equal(run({ records: [scoped] }, {}, [original]).recorded, 1);
  assert.equal(run({ records: [{ ...scoped, version: repo + '#13@' + head }] }).status, '待核');
  assert.equal(run({}, {}, { proof: original }).recorded, 0);
  assert.equal(run({}, {}, new Map([[reference, original]])).recorded, 0);
  assert.equal(run({}, {}, () => original).recorded, 0);
  assert.equal(run().recorded, 0);
  const ledger = readFileSync(join(dir, 'ledger.json'), 'utf8');
  assert.match(ledger, /proposal/);
  assert.doesNotMatch(ledger, /batch\.mjs|PraiseZhu|https:/);
});

test('#745 候选以实测原件定位，申报可省略编号，同一原件事实漂移不得覆盖', async () => {
  const { knowledgeOriginals } = await import('../scripts/accept.mjs');
  const { evaluateVerificationBundle } = await import('../scripts/lib/verification.mjs');
  const task = 'acme/app#11', head = 'a'.repeat(40), ref = 'https://github.com/acme/app/runs/1';
  const claim = { task, sc_id: 'SC1', version: head, actor: 'executor', method: 'unit',
    at: '2026-12-26T00:00:00Z', scope: { total: 1, executed: 1, passed: 1 }, record_ref: ref, outcome: 'passed' };
  const original = { ...claim, id: 'original', task: task.toUpperCase(), facts: [{ path: 'a.js' }] };
  const reader = knowledgeOriginals({ originals: [original] });
  const bundle = evaluateVerificationBundle({
    rootRef: 'acme/app#10', revision: 'b'.repeat(64),
    mergedPrs: [{ item: task, ref: 'acme/app#12', head }], scItems: [{ id: 'SC1', text: 'test' }],
    rows: [{ id: 'SC1', result: '通过', claim_mode: 'cited', source_actor: 'executor', evidence_records: [claim] }],
    claimant: 'build', readOriginal: reader.capture, requireOriginal: true,
  });
  assert.equal(bundle.ok, true, JSON.stringify(bundle.problems));
  const record = bundle.sc_results[0].records[0];
  assert.equal(record.id, 'original');
  assert.deepEqual(reader.lookup(ref, record).facts, [{ path: 'a.js' }]);
  original.facts = [];
  reader.capture(ref, claim);
  assert.equal(reader.lookup(ref, record), null);
});

test('#745 人工确认与免测关闭不得跳过受信记录核验', t => {
  const saved = process.env.APPROVE_EXEC_SPECIALTY;
  t.after(() => { if (saved === undefined) delete process.env.APPROVE_EXEC_SPECIALTY; else process.env.APPROVE_EXEC_SPECIALTY = saved; });
  process.env.APPROVE_EXEC_SPECIALTY = 'workspace';
  const f = github({ layer: 'cindy-mac' });
  const input = judgment(f.gh, [pass('SC1'), needsUser('SC2')]);
  apply(f.gh, root, input, f.writer);
  const before = writes(f.calls).length;
  const options = { writer: f.writer, knowledgeFile: 'invalid.json', manualInput: input };
  assert.throws(() => confirmManual(f.gh, root, f.writer, options), /任务知识/);
  assert.throws(() => waiveManual(f.gh, root, options), /任务知识/);
  assert.equal(f.issue.state, 'open');
  assert.equal(writes(f.calls).length, before);
});

test('#745 手测确认只学习同轮已通过的实测项，重试保留原回执', async t => {
  const { delivery } = await import('../../approve-exec/scripts/lib/knowledge-delivery.mjs');
  const { createRefresh, mergedKnowledge, knowledgeLines } = await import('../../approve-exec/scripts/lib/knowledge-refresh.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'manual-index-'));
  const saved = process.env.APPROVE_EXEC_SPECIALTY;
  t.after(() => {
    if (saved === undefined) delete process.env.APPROVE_EXEC_SPECIALTY;
    else process.env.APPROVE_EXEC_SPECIALTY = saved;
    rmSync(dir, { recursive: true, force: true });
  });
  const repo = 'PraiseZhu/ai-workspace', ref = repo + '#11', target = repo + '#10';
  const setting = process.env.APPROVE_EXEC_SPECIALTY = 'workspace';
  const path = 'skills/approve-exec/scripts/batch.mjs', author = user.login, head = merged.head.sha;
  const upstream = 'd'.repeat(40), entries = [{ filename: path, status: 'modified' }];
  const f = github({ layer: 'cindy-mac', pr: { ...merged, user, base: { sha: upstream }, changed_files: 1 } });
  f.issue.body = f.issue.body.replace('读取结果。', '要等真实使用。演练步骤：读取结果。');
  const clock = t.mock.method(Date, 'now', () => Date.parse(now));
  const gh = ([cmd, url]) => {
    if (url.endsWith('/issues/11')) return { user, body: '## 范围\n- `' + path + '`：入口' };
    if (url.includes('/files?')) return entries;
    const key = url.startsWith('search/') ? unlinkedSearchPath : url.replace(repo, 'xindong/example');
    return JSON.parse(JSON.stringify(f.gh([cmd, key])).replaceAll('xindong/example', repo));
  };
  const writer = owner => (method, url, body) => f.writer(owner)(method, url.replace(repo, 'xindong/example'), body);
  const knowledge = { repo, ref, author, newTask: true, roles: { executor: { specialty: true }, acceptance: { specialty: true } } };
  const baseline = delivery({ repo, ref, knowledge, role: 'executor', scope: [path], author, setting });
  const fact = { module: 'dispatch', head, observation: 'confirmed', kind: 'engineering', state: 'active',
    cause: 'b'.repeat(40), source: 'verification', event: 31, trigger: 1, impact: 2, correction: 3, counterexample: 4, boundary: 5 };
  const reference = 'https://github.com/' + repo + '/runs/31';
  const claim = { task: ref, sc_id: 'SC1', version: head, actor: 'executor', method: 'unit', at: now,
    scope: { total: 1, executed: 1, passed: 1 }, record_ref: reference, outcome: 'passed' };
  const record = { opening: knowledge, knowledge, baseline, pr: 12,
    release: { head, reviewed: head, merged: upstream, installed: upstream, source: baseline.source, status: 'active', expires: '2099-01-01' },
    facts: [{ sc: 'SC1', reference, actor: 'executor', path, fact }] };
  const version = createRefresh()({ record, repo, ref, author, role: 'acceptance', setting, pr: 12, scope: [path], entries, head, upstream });
  record.confirmed = { acceptance: version.version };
  const knowledgeFile = join(dir, 'manifest.json');
  writeFileSync(knowledgeFile, JSON.stringify({ tasks: { [ref]: record } }));
  const lines = knowledgeLines(mergedKnowledge(gh, [{ item: ref, ref: repo + '#12', head }], knowledgeFile));
  f.comments.push(note(20, [renderHandoff(), ...lines].join('\n')));
  const manualInput = withCloseout({ revision: inspect(gh, target).revision, verification_schema: 1, sc: [
    { ...pass('SC1'), drill: { date: '2026-12-05', steps: '读取结果', passed: true, record: '已核', observe: '巡检' },
      claim_mode: 'cited', source_actor: 'executor', evidence_records: [claim] }, needsUser('SC2'),
  ] }, [repo + '#12']);
  const refs = new Set();
  const opts = { knowledgeFile, manualInput, originals: [{ ...claim, id: 'original', facts: [{ path, fact }] }],
    writeCandidate(entry) {
      const had = refs.has(entry.acceptance.ref);
      refs.add(entry.acceptance.ref);
      return !had;
    } };
  assert.equal(apply(gh, target, manualInput, writer, gh, opts).result, '待人工手测');
  assert.equal(refs.size, 0);
  clock.mock.mockImplementation(() => Date.parse('2026-12-06T00:00:00Z'));
  assert.throws(() => confirmManual(gh, target, writer), /终验索引/);
  assert.equal(confirmManual(gh, target, writer, opts).learning.recorded, 1);
  assert.equal(confirmManual(gh, target, writer, opts).learning.recorded, 0);
  assert.deepEqual([...refs], [21]);
});

test('取舍预览复用原请求，正文变化只影响当轮候选，旧验收失败照常抛出', t => {
  const run = (text, decisionPreview, overrides = {}) => {
    const pr = { ...merged, number: 12, user, base: { repo: { full_name: 'xindong/example' } },
      body: '任务 issue：xindong/example#11\n## 定下的决定\n- 写代码时自己定的：' + text, ...overrides };
    const f = github({ pr, comments: [note(1, renderHandoff())] });
    const fixture = {};
    const calls = [];
    const out = inspect(args => {
      calls.push(args);
      const response = f.gh(args);
      fixture[args.join(' ')] = response;
      return response;
    }, root, { decisionPreview });
    const { decision_preview, ...original } = out;
    return { original, decision_preview, calls, fixture };
  };
  const baseline = run('无', false);
  assert.equal(baseline.decision_preview, undefined);
  const empty = run('无', true);
  assert.deepEqual(empty.decision_preview.items, []);
  const chosen = run('〔save〕按版本判断', true);
  assert.equal(chosen.decision_preview.items[0].text, '按版本判断');
  assert.equal(chosen.decision_preview.items[0].verified, false);
  for (const sample of [empty, chosen, run('按时间判断', false)]) {
    assert.deepEqual(sample.original, baseline.original);
    assert.deepEqual(sample.calls, baseline.calls);
  }
  assert.equal(run('无', true, { body: {} }).decision_preview.state, 'partial');
  assert.deepEqual(run('选择', true, { user: { login: 'unknown' } }).decision_preview, empty.decision_preview);
  assert.throws(() => inspect(() => { throw Error('原读取失败'); }, root, { decisionPreview: true }), /原读取失败/);

  const dir = mkdtempSync(join(tmpdir(), 'inspect-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'fixture.json');
  const input = JSON.stringify(chosen.fixture);
  writeFileSync(path, input);
  const script = fileURLToPath(new URL('../scripts/accept.mjs', import.meta.url));
  const cli = (...args) => spawnSync(process.execPath, [script, root, '--decision-preview', '--gh-fixture', path, ...args], { encoding: 'utf8' });
  const result = cli();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).decision_preview, chosen.decision_preview);
  for (const args of [['--apply', 'missing'], ['--manual-confirmed'], ['--pr', root], ['--apply', '--waive-manual']]) {
    const fail = cli(...args);
    assert.notEqual(fail.status, 0);
    assert.match(fail.stderr, /decision-preview/);
  }
  assert.equal(readFileSync(path, 'utf8'), input);
});

test('合并核查的最新正文覆盖旧候选，提交变化或授权依据缺失则不返回', () => {
  const read = (patch, childComments) => {
    const pr = { ...merged, number: 12, user, base: { repo: { full_name: 'xindong/example' } },
      body: '任务 issue：#11\n## 定下的决定\n- 写代码时自己定的：旧稿' };
    const f = github({ pr, childComments });
    let n = 0;
    return inspect(args => {
      const response = f.gh(args);
      if (args[1] === pullPath && ++n === 2) Object.assign(response, patch);
      return response;
    }, root, { decisionPreview: true }).decision_preview.items;
  };
  assert.equal(read({ body: '任务 issue：#11\n## 定下的决定\n- 写代码时自己定的：新稿' })[0].text, '新稿');
  assert.deepEqual(read({ head: { sha: 'a'.repeat(40) } }), []);
  assert.deepEqual(read({}, []), []);
});
