import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { renderAcceptanceHandoff } from '../../approve-exec/scripts/render-acceptance-handoff.mjs';
import { apply, CLOSEOUT_STEPS, inspect, inspectPr, RESUBMIT_INSTRUCTION } from '../scripts/accept.mjs';

const root = 'xindong/example#10';
const rootPath = 'repos/xindong/example/issues/10';
const childPath = 'repos/xindong/example/issues/11';
const pullPath = 'repos/xindong/example/pulls/12';
const prRef = 'xindong/example#12';
const url = 'https://api.github.com/repos/xindong/example';
const unlinkedSearchPath = `search/issues?q=${encodeURIComponent('is:issue is:open org:xindong in:body "总 issue" 10')}&per_page=100&page=1`;
const now = '2026-12-13T00:00:00Z';
const head = 'c'.repeat(40);
const other = 'd'.repeat(40);
const lead = 'f'.repeat(64) + '::lead-1';
const user = { login: 'PraiseZhu' };
const bot = { login: 'praisebuild[bot]' };
const OK_NOTE = '审查：通过；e2e：通过';

const comment = (id, body, author = user) => ({
  id, body, created_at: now, user: author, html_url: `https://github.com/xindong/example/issues/10#issuecomment-${id}`,
});
const event = (id, payload) => comment(id, [
  `批准执行 ${payload.type} ${payload.ref}`,
  '',
  `<!-- approve-exec:event v1 ${JSON.stringify({ at: now, id: String(id).padStart(16, '0'), ...payload })} -->`,
].join('\n'));
const verdictPass = (id, sha = head, note = OK_NOTE) => event(id, {
  type: 'verdict_pass', ref: 'xindong/example#11', pr: 12, head: sha, note,
});
const dispatch = (id, session) => event(id, { type: 'dispatch', ref: 'xindong/example#11', session });
const charter = (id) => comment(id, `批准执行章程：2026-12-13\n\n<!-- approve-exec:charter v1 ${JSON.stringify({
  merge: { auto_request: true, bases: ['main'] }, conflict: { same_file: 'serial' }, prereview: 'feature',
  early_start: false, max_parallel: 4, manual_test: '用户', user_words: '批准执行 10', lead_session: lead,
})} -->`);

function github({ childComments = [verdictPass(1)], rootComments = [charter(1)] } = {}) {
  const calls = [];
  const comments = rootComments;
  const issue = {
    title: '[总] 收尾', state: 'open', body: ['## 整体验收', '- [ ] SC1 读取结果。验证：unit', '## 子 issue', '- [ ] xindong/example#11', ''].join('\n'),
  };
  const responses = {
    [rootPath]: issue,
    [`${rootPath}/sub_issues?per_page=100`]: [{ number: 11, state: 'closed', body: '', repository_url: url }],
    [`${rootPath}/comments?per_page=100&page=1`]: comments,
    [`${childPath}/comments?per_page=100&page=1`]: childComments,
    [`${childPath}/timeline?per_page=100&page=1`]: [{
      event: 'cross-referenced',
      source: { issue: { body: '任务 issue：xindong/example#11', pull_request: { url: `${url}/pulls/12` } } },
    }],
    [pullPath]: { state: 'closed', merged_at: now, head: { sha: head }, html_url: 'https://github.com/xindong/example/pull/12' },
    [unlinkedSearchPath]: { items: [], total_count: 0, incomplete_results: false },
  };
  return {
    calls, comments, issue, responses,
    gh: ([command, path]) => {
      assert.equal(command, 'api');
      assert.ok(Object.hasOwn(responses, path), path);
      calls.push(['GET', path]);
      return structuredClone(responses[path]);
    },
    writer: () => (method, path, data) => {
      calls.push([method, path, data]);
      if (method === 'POST') {
        const posted = comment((comments.at(-1)?.id ?? 0) + 1, data.body, bot);
        comments.push(posted);
        return posted;
      }
      Object.assign(issue, data);
      return issue;
    },
  };
}

const step = (target) => ({ target, source: 'schedule_list / gh pr view', checked_at: now });
function fullCloseout(overrides = {}) {
  const entry = Object.fromEntries(Object.keys(CLOSEOUT_STEPS).map((key) => [key, step(`${key} 目标`)]));
  entry.schedules_deleted = { ...step('本 run 定时任务'), items: [{ id: 'sched-1', owner: lead }] };
  return { residual_schedules: 0, prs: { [prRef]: { ...entry, ...overrides } } };
}
const resultFor = (f, extra = {}) => ({
  revision: inspect(f.gh, root).revision,
  sc: [{ id: 'SC1', result: '通过', evidence: 'node --test exit 0' }],
  closeout_schema: 1,
  closeout: fullCloseout(),
  ...extra,
});
const writes = (calls) => calls.filter(([method]) => method !== 'GET');

test('SC1 schema 1 缺 closeout、缺某一步来源、残留定时任务或删了白名单外的任务时拒绝关闭并列出缺哪步', () => {
  const f = github();
  assert.throws(() => apply(f.gh, root, resultFor(f, { closeout: undefined }), f.writer), /收尾清单不全[\s\S]*缺 closeout/);
  const noSource = fullCloseout({ first_run: { target: '首轮 run', checked_at: now } });
  assert.throws(() => apply(f.gh, root, resultFor(f, { closeout: noSource }), f.writer), /xindong\/example#12 的「首轮证据」缺来源 source/);
  const noArchive = fullCloseout();
  delete noArchive.prs[prRef].archived;
  assert.throws(() => apply(f.gh, root, resultFor(f, { closeout: noArchive }), f.writer), /缺「归档」/);
  const residual = { ...fullCloseout(), residual_schedules: 2 };
  assert.throws(() => apply(f.gh, root, resultFor(f, { closeout: residual }), f.writer), /还有 2 个本 run 定时任务没删/);
  const stranger = fullCloseout({
    schedules_deleted: { ...step('本 run 定时任务'), items: [{ id: 'sched-9', owner: 'someone-else' }] },
  });
  assert.throws(() => apply(f.gh, root, resultFor(f, { closeout: stranger }), f.writer), /sched-9 的 owner someone-else 不在本 run 的会话和 PR 白名单里/);
  assert.deepEqual(writes(f.calls), []);
  assert.equal(f.issue.state, 'open');
});

test('SC1 收尾清单齐全时关闭；派发过的执行会话和本 PR 都算白名单；关闭后重跑不重复发评论', () => {
  const f = github({ childComments: [dispatch(1, 'owner-1'), verdictPass(2)] });
  const closeout = fullCloseout({
    schedules_deleted: {
      ...step('本 run 定时任务'),
      items: [
        { id: 'sched-1', owner: lead }, { id: 'sched-2', owner: 'owner-1' }, { id: 'sched-3', owner: prRef },
        { id: 'sched-4', owner: 'lead-1' },
      ],
    },
  });
  const input = resultFor(f, { closeout });
  const out = apply(f.gh, root, input, f.writer);
  assert.equal(out.state, 'closed');
  assert.equal(out.result, '通过');
  assert.equal(f.issue.state, 'closed');
  assert.equal(f.comments.filter((c) => c.user === bot).length, 1);
  const before = writes(f.calls).length;
  assert.equal(apply(f.gh, root, input, f.writer).state, 'closed');
  assert.equal(f.comments.filter((c) => c.user === bot).length, 1);
  assert.equal(writes(f.calls).length, before);
});

test('SC2 合并 head 与 lead 最新判定的 head 不同记为不通过项', () => {
  const f = github({ childComments: [verdictPass(1, other)] });
  const out = apply(f.gh, root, resultFor(f), f.writer);
  assert.equal(out.result, '不通过');
  assert.equal(out.state, 'open');
  const body = f.comments.at(-1).body;
  assert.match(body, /^\[BUILD\] 总 issue 验收 · 第 1 次：不通过/);
  assert.match(body, new RegExp(`- 子 PR 核查 不通过：.*合并 head ${head} 不等于 xindong/example#11 最新 verdict_pass 的 PR #12 head ${other}`));
  assert.equal(f.issue.state, 'open');
});

test('SC2 合并 head 上没有审查与 e2e 通过的记录，或根本没有判定记录，都记为不通过项', () => {
  const noE2e = github({ childComments: [verdictPass(1, head, '审查：通过')] });
  assert.equal(apply(noE2e.gh, root, resultFor(noE2e), noE2e.writer).result, '不通过');
  assert.match(noE2e.comments.at(-1).body, /合并 head c{40} 上没有审查与 e2e 通过的记录/);
  const failedE2e = github({ childComments: [verdictPass(1, head, '审查：通过；e2e：不通过')] });
  assert.equal(apply(failedE2e.gh, root, resultFor(failedE2e), failedE2e.writer).result, '不通过');
  const none = github({ childComments: [] });
  assert.equal(apply(none.gh, root, resultFor(none), none.writer).result, '不通过');
  assert.match(none.comments.at(-1).body, /xindong\/example#11 没有 verdict_pass 记录/);
  // 反证：同一份结果在判定 head、审查和 e2e 都对得上时通过。
  const good = github();
  assert.equal(apply(good.gh, root, resultFor(good), good.writer).result, '通过');
});

test('SC2 备注任一片段给出失败结论，或只有「要改」事件写了两句，都不算审查与 e2e 通过记录', () => {
  for (const note of [
    '审查：通过；e2e：通过；结论：失败', '审查：通过；e2e：通过；CI 失败', '审查：通过，e2e：通过，有 1 条 P2 未通过',
    'review: pass; e2e: pass; build failed', '审查：通过；e2e：通过；撤掉审查也失败', '审查：通过；e2e：通过；换回后 e2e 失败',
  ]) {
    const f = github({ childComments: [verdictPass(1, head, note)] });
    const out = apply(f.gh, root, resultFor(f), f.writer);
    assert.equal(out.result, '不通过', note);
    assert.equal(out.state, 'open', note);
    assert.match(f.comments.at(-1).body, /合并 head c{40} 上没有审查与 e2e 通过的记录/, note);
  }
  const reviseOnly = github({
    childComments: [
      verdictPass(1, head, 'CI 4/4 全绿'),
      event(2, { type: 'verdict_revise', ref: 'xindong/example#11', pr: 12, head, note: OK_NOTE }),
    ],
  });
  assert.equal(apply(reviseOnly.gh, root, resultFor(reviseOnly), reviseOnly.writer).result, '不通过');
  // 明确标了「反证」「反例」的片段不是失败结论，照常判通过；#174 子 PR 的真实备注也判通过。
  for (const note of [
    '审查：通过；e2e：通过；反证：撤掉修复就失败',
    '审查：通过（6.3 Astra，无 P0–P2）；e2e：通过；CI 4/4 全绿；本版相对 1901dcd 只改 1 个测试名和 1 行注释',
    'lead 补记：审查：通过（6.3 Astra 增量复审无 P0–P2）；e2e：通过（npm test 596/596、回放、反证）',
    '审查：通过；e2e：通过（反证（判定恒放行）新测试 2 条失败）',
    '审查：通过；e2e：通过；5 条反例全部判失败',
  ]) {
    const f = github({ childComments: [verdictPass(1, head, note)] });
    assert.equal(apply(f.gh, root, resultFor(f), f.writer).result, '通过', note);
  }
});

test('SC3 旧格式结果给迁移提示，不写评论、不关闭、不增加不通过次数', () => {
  const f = github({ childComments: [verdictPass(1, other)] });
  const { closeout_schema: _schema, closeout: _closeout, ...legacy } = resultFor(f);
  const out = apply(f.gh, root, legacy, f.writer);
  assert.equal(out.migration_required, true);
  assert.match(out.message, /closeout_schema: 1/);
  assert.deepEqual(writes(f.calls), []);
  assert.equal(f.issue.state, 'open');
  assert.equal(inspect(f.gh, root).failure_count, 0);
  assert.throws(() => apply(f.gh, root, { ...legacy, closeout_schema: 2 }, f.writer), /不认识的 closeout_schema/);
});

test('SC1/SC3 CLI：缺步骤退出码 2 并列出缺哪步，旧格式退出码 3 且只读', () => {
  const dir = mkdtempSync(join(tmpdir(), 'accept-closeout-'));
  try {
    const f = github();
    const fixture = Object.fromEntries(Object.entries(f.responses).map(([path, value]) => [`api ${path}`, value]));
    const fixturePath = join(dir, 'gh.json');
    writeFileSync(fixturePath, JSON.stringify(fixture));
    const script = fileURLToPath(new URL('../scripts/accept.mjs', import.meta.url));
    const run = (input) => {
      const inputPath = join(dir, 'result.json');
      writeFileSync(inputPath, JSON.stringify(input));
      return spawnSync(process.execPath, [script, root, '--apply', inputPath, '--gh-fixture', fixturePath], { encoding: 'utf8' });
    };
    const base = resultFor(f);
    const missing = fullCloseout();
    delete missing.prs[prRef].worktree_cleaned;
    const bad = run({ ...base, closeout: missing });
    assert.equal(bad.status, 2, bad.stdout);
    assert.match(bad.stderr, /缺「清工作树」/);
    const { closeout_schema: _schema, closeout: _closeout, ...legacy } = base;
    const old = run(legacy);
    assert.equal(old.status, 3, old.stderr);
    assert.equal(JSON.parse(old.stdout).migration_required, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('交接单输出收尾清单块，inspect 读出 schema 1；旧交接给迁移提示', () => {
  const closeout = fullCloseout();
  const body = renderAcceptanceHandoff({
    ledger: { root: { ref: root }, run_id: '—' },
    check: { rows: [] },
    result: { conclusion: '已完成', sc: [{ id: 'SC1', result: '通过', evidence: '证据' }], closeout },
    scs: [{ id: 'SC1' }],
    now,
    n: 1,
  });
  assert.match(body, /## 收尾清单\n\n\| 子 PR \| 部署 \| 首轮证据 \| 删定时任务 \| 清工作树 \| 归档 \|/);
  assert.match(body, /本 run 残留定时任务：0 个/);
  const withCloseout = github({ rootComments: [charter(1), comment(2, body)] });
  assert.deepEqual(inspect(withCloseout.gh, root).closeout, { schema: 1, closeout });
  const legacyBody = renderAcceptanceHandoff({
    ledger: { root: { ref: root }, run_id: '—' },
    check: { rows: [] },
    result: { conclusion: '已完成', sc: [{ id: 'SC1', result: '通过', evidence: '证据' }] },
    scs: [{ id: 'SC1' }],
    now,
    n: 1,
  });
  assert.match(legacyBody, /## 收尾清单\n\n- lead 待填/);
  const legacy = github({ rootComments: [charter(1), comment(2, legacyBody)] });
  assert.match(inspect(legacy.gh, root).closeout.migration, /closeout_schema: 1/);
});

test('#238 SC2 apply 端到端：新 Mivo 仓子 PR 认审查机放行 + e2e，自动放行与未放行均判不通过', () => {
  const mivoRepo = 'xindong/cindy-mivo-plugin';
  const mivoRoot = `${mivoRepo}#20`;
  const mivoChild = `${mivoRepo}#21`;
  const mivoPrRef = `${mivoRepo}#22`;
  const mivoUrl = `https://api.github.com/repos/${mivoRepo}`;
  const mivoUnlinked = `search/issues?q=${encodeURIComponent('is:issue is:open org:xindong in:body "总 issue" 20')}&per_page=100&page=1`;

  function mivoGithub({ childComments, labels, checkRuns, issueEvents = null }) {
    const comments = [charter(1)];
    const issue = {
      title: '[总] 新仓收尾', state: 'open',
      body: ['## 整体验收', '- [ ] SC1 读取结果。验证：unit', '## 子 issue', `- [ ] ${mivoChild}`, ''].join('\n'),
    };
    const defaultEvents = (labels ?? []).some((l) => l.name === 'mivo-review:merge-ready')
      ? [
          { id: 1, event: 'labeled', label: { name: 'mivo-review:merge-ready' }, created_at: '2026-12-12T23:55:00Z' },
          { id: 2, event: 'merged', created_at: now },
        ]
      : [{ id: 2, event: 'merged', created_at: now }];
    const responses = {
      [`repos/${mivoRepo}/issues/20`]: issue,
      [`repos/${mivoRepo}/issues/20/sub_issues?per_page=100`]: [{ number: 21, state: 'closed', body: '', repository_url: mivoUrl }],
      [`repos/${mivoRepo}/issues/20/comments?per_page=100&page=1`]: comments,
      [`repos/${mivoRepo}/issues/21/comments?per_page=100&page=1`]: childComments,
      [`repos/${mivoRepo}/issues/21/timeline?per_page=100&page=1`]: [{
        event: 'cross-referenced',
        source: { issue: { body: `任务 issue：${mivoChild}`, pull_request: { url: `${mivoUrl}/pulls/22` } } },
      }],
      [`repos/${mivoRepo}/pulls/22`]: {
        state: 'closed', merged_at: now, head: { sha: head }, base: { ref: 'main' }, labels,
        html_url: `https://github.com/${mivoRepo}/pull/22`,
      },
      [`repos/${mivoRepo}/commits/${head}/check-runs?per_page=100&page=1`]: {
        total_count: checkRuns.length, check_runs: checkRuns,
      },
      ...(issueEvents !== false ? { [`repos/${mivoRepo}/issues/22/events?per_page=100&page=1`]: issueEvents ?? defaultEvents } : {}),
      [mivoUnlinked]: { items: [], total_count: 0, incomplete_results: false },
    };
    const gh = ([cmd, path]) => {
      assert.equal(cmd, 'api');
      assert.ok(Object.hasOwn(responses, path), `unexpected path: ${path}`);
      return structuredClone(responses[path]);
    };
    const writer = () => (method, _path, data) => {
      if (method === 'POST') {
        const posted = comment((comments.at(-1)?.id ?? 0) + 1, data.body, bot);
        comments.push(posted);
        return posted;
      }
      Object.assign(issue, data);
      return issue;
    };
    const closeoutEntry = Object.fromEntries(Object.keys(CLOSEOUT_STEPS).map((k) => [k, step(`${k} 目标`)]));
    closeoutEntry.schedules_deleted = { ...step('本 run 定时任务'), items: [{ id: 'sched-1', owner: lead }] };
    const input = {
      revision: inspect(gh, mivoRoot).revision,
      sc: [{ id: 'SC1', result: '通过', evidence: 'node --test exit 0' }],
      closeout_schema: 1,
      closeout: { residual_schedules: 0, prs: { [mivoPrRef]: closeoutEntry } },
    };
    return { gh, writer, input, comments };
  }

  const mivoEvent = (id, payload) => event(id, { ref: mivoChild, pr: 22, head, ...payload });
  const okRun = { id: 1, name: 'review-pr', head_sha: head, status: 'completed', conclusion: 'success', output: { title: '审查通过(standard)' } };
  const autoPassRun = { id: 2, name: 'review-pr', head_sha: head, status: 'completed', conclusion: 'success', output: { title: '受保护路径:作者为维护者,自动放行' } };

  // 1) 审查机放行（合并时带标、合并后被机器人摘标，当前 labels 为空）+ 仅 e2e 通过 → apply 通过并关闭总 issue
  const okCase = mivoGithub({
    childComments: [mivoEvent(1, { type: 'verdict_pass', note: '' }), mivoEvent(2, { type: 'prereview', note: 'e2e：通过（w1）' })],
    labels: [],
    checkRuns: [okRun],
    issueEvents: [
      { id: 1, event: 'labeled', label: { name: 'mivo-review:merge-ready' }, created_at: '2026-12-12T23:55:00Z' },
      { id: 2, event: 'merged', created_at: now },
      { id: 3, event: 'unlabeled', label: { name: 'mivo-review:merge-ready' }, created_at: '2026-12-13T00:00:40Z' },
    ],
  });
  const okOut = apply(okCase.gh, mivoRoot, okCase.input, okCase.writer);
  assert.equal(okOut.result, '通过');
  assert.equal(okOut.state, 'closed');

  // 2) 自动放行且缺本地审查 → apply 不通过
  const autoCase = mivoGithub({
    childComments: [mivoEvent(1, { type: 'verdict_pass', note: '' }), mivoEvent(2, { type: 'prereview', note: '审查：放行（审查机）；e2e：通过（w1）' })],
    labels: [{ name: 'mivo-review:merge-ready' }],
    checkRuns: [autoPassRun],
  });
  const autoOut = apply(autoCase.gh, mivoRoot, autoCase.input, autoCase.writer);
  assert.equal(autoOut.result, '不通过');
  assert.match(autoCase.comments.at(-1).body, /自动放行/);

  // 3) 合并时缺 mivo-review:merge-ready 标签 → apply 不通过
  const noLabelCase = mivoGithub({
    childComments: [mivoEvent(1, { type: 'verdict_pass', note: '' }), mivoEvent(2, { type: 'prereview', note: '审查：放行（审查机）；e2e：通过（w1）' })],
    labels: [],
    checkRuns: [okRun],
  });
  const noLabelOut = apply(noLabelCase.gh, mivoRoot, noLabelCase.input, noLabelCase.writer);
  assert.equal(noLabelOut.result, '不通过');
  assert.match(noLabelCase.comments.at(-1).body, /mivo-review:merge-ready/);

  // 4) 读不到 PR 事件列表 → fail-closed 不通过
  const errEventsCase = mivoGithub({
    childComments: [mivoEvent(1, { type: 'verdict_pass', note: '' }), mivoEvent(2, { type: 'prereview', note: '审查：放行（审查机）；e2e：通过（w1）' })],
    labels: [{ name: 'mivo-review:merge-ready' }],
    checkRuns: [okRun],
    issueEvents: false,
  });
  const errEventsOut = apply(errEventsCase.gh, mivoRoot, errEventsCase.input, errEventsCase.writer);
  assert.equal(errEventsOut.result, '不通过');
  assert.match(errEventsCase.comments.at(-1).body, /读不到 PR #22 的事件列表/);
});

test('#252 SC5：accept.mjs 退回输出（退出码 2 缺收尾项、退出码 3 旧格式）与 build-accept SKILL.md 第 2、4 步均含退回重交说明', () => {
  const dir = mkdtempSync(join(tmpdir(), 'accept-resubmit-252-'));
  try {
    const f = github();
    const fixture = Object.fromEntries(Object.entries(f.responses).map(([path, value]) => [`api ${path}`, value]));
    const fixturePath = join(dir, 'gh.json');
    writeFileSync(fixturePath, JSON.stringify(fixture));
    const script = fileURLToPath(new URL('../scripts/accept.mjs', import.meta.url));
    const run = (input) => {
      const inputPath = join(dir, 'result.json');
      writeFileSync(inputPath, JSON.stringify(input));
      return spawnSync(process.execPath, [script, root, '--apply', inputPath, '--gh-fixture', fixturePath], { encoding: 'utf8' });
    };

    const base = resultFor(f);
    // 退出码 2：缺收尾项
    const missingCloseout = fullCloseout();
    delete missingCloseout.prs[prRef].worktree_cleaned;
    const exit2 = run({ ...base, closeout: missingCloseout });
    assert.equal(exit2.status, 2, exit2.stdout);
    assert.ok(exit2.stderr.includes(RESUBMIT_INSTRUCTION), `退出码 2 stderr 应含重交说明：${exit2.stderr}`);

    // 退出码 3：旧格式缺 closeout_schema
    const { closeout_schema: _s, closeout: _c, ...legacy } = base;
    const exit3 = run(legacy);
    assert.equal(exit3.status, 3, exit3.stderr);
    const parsed3 = JSON.parse(exit3.stdout);
    assert.equal(parsed3.migration_required, true);
    assert.ok(parsed3.message.includes(RESUBMIT_INSTRUCTION), `退出码 3 message 应含重交说明：${parsed3.message}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // build-accept SKILL.md 验收总 issue 第 2、4 步都写明退回时把重交说明原样带给 lead
  const skill = readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8');
  const acceptStart = skill.indexOf('## 验收总 issue');
  const scanStart = skill.indexOf('## 扫描存量', acceptStart);
  assert.ok(acceptStart >= 0 && scanStart > acceptStart, 'build-accept SKILL.md 缺少「验收总 issue」段');
  const acceptSection = skill.slice(acceptStart, scanStart);
  const step2 = acceptSection.split('\n').find((line) => line.startsWith('2. **回查本 run 自动化残留'));
  const step4 = acceptSection.split('\n').find((line) => line.startsWith('4. **收尾清单与子 PR 事后核查'));
  assert.ok(step2 && step2.includes(RESUBMIT_INSTRUCTION), 'build-accept SKILL.md 验收第 2 步必须含退回重交说明');
  assert.ok(step4 && step4.includes(RESUBMIT_INSTRUCTION), 'build-accept SKILL.md 验收第 4 步必须含退回重交说明');
});

test('#295 SC2：accept.mjs 读新写法与旧写法章程均能识别 BUILD 并输出正确的 lead_cleanup', () => {
  const dir = mkdtempSync(join(tmpdir(), 'accept-295-'));
  const m3Dev = '1'.repeat(64);
  const m4Dev = '2'.repeat(64);
  const leadUuid = '11111111-2222-4333-8444-555555555555';
  const buildUuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const expectedLeadAddr = `${m3Dev}::${leadUuid}`;
  const localValuesPath = join(dir, 'local-values.json');
  const dbPath = join(dir, 'cindy-test.db');
  writeFileSync(localValuesPath, JSON.stringify({
    device_ids: { m3max: m3Dev, 'm4-pro': m4Dev },
    session_ids: { build: buildUuid },
  }));
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, created_at INTEGER, orca_role TEXT);
    CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, created_at INTEGER);
  `);
  db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?)').run(leadUuid, 'active', 1000, null);
  db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?)').run('m1', leadUuid, 'user', '批准执行 PraiseZhu/ai-workspace#295\n章程：{}', 1000);
  db.close();

  const prevVals = process.env.AI_WORKSPACE_LOCAL_VALUES;
  const prevStore = process.env.APPROVE_EXEC_SESSION_REF_STORE;
  const prevDb = process.env.APPROVE_EXEC_CINDY_DB;
  const prevSsh = process.env.APPROVE_EXEC_DISABLE_REMOTE_SSH;
  process.env.AI_WORKSPACE_LOCAL_VALUES = localValuesPath;
  process.env.APPROVE_EXEC_SESSION_REF_STORE = '';
  process.env.APPROVE_EXEC_CINDY_DB = dbPath;
  process.env.APPROVE_EXEC_DISABLE_REMOTE_SSH = '1';
  try {
    const pubRoot = 'PraiseZhu/ai-workspace#295';
    const pubRootPath = 'repos/PraiseZhu/ai-workspace/issues/295';
    const pubPrRef = 'PraiseZhu/ai-workspace#296';
    const pubPullPath = 'repos/PraiseZhu/ai-workspace/pulls/296';
    const pubUrl = 'https://api.github.com/repos/PraiseZhu/ai-workspace';
    const buildPubFixture = (charterPayload) => {
      const comments = [
        {
          id: 1,
          created_at: now,
          user: bot,
          html_url: `https://github.com/PraiseZhu/ai-workspace/issues/295#issuecomment-1`,
          body: `批准执行章程：2026-12-17\n\n<!-- approve-exec:charter v1 ${JSON.stringify(charterPayload)} -->`,
        },
        {
          id: 2,
          created_at: now,
          user,
          html_url: `https://github.com/PraiseZhu/ai-workspace/issues/295#issuecomment-2`,
          body: `批准执行预审 ${pubRoot} PR #296（head ${head}）\n\n${OK_NOTE}\n\n<!-- approve-exec:event v1 ${JSON.stringify({
            type: 'prereview', ref: pubRoot, pr: 296, head, session: null, at: now, id: '0000000000000002', note: OK_NOTE,
          })} -->`,
        },
      ];
      const issue = {
        title: '公开仓评论去编号',
        state: 'open',
        body: ['> 独立 issue · 执行类型 逻辑', '', '## 验收标准', '- [ ] SC1 不含编号。验证：unit', ''].join('\n'),
      };
      const responses = {
        [pubRootPath]: issue,
        [`${pubRootPath}/sub_issues?per_page=100`]: [],
        [`${pubRootPath}/comments?per_page=100&page=1`]: comments,
        [`${pubRootPath}/timeline?per_page=100&page=1`]: [{
          event: 'cross-referenced',
          source: { issue: { body: `任务 issue：${pubRoot}`, pull_request: { url: `${pubUrl}/pulls/296` } } },
        }],
        [pubPullPath]: { state: 'closed', merged_at: now, head: { sha: head }, html_url: 'https://github.com/PraiseZhu/ai-workspace/pull/296' },
        [`search/issues?q=${encodeURIComponent('is:issue is:open user:PraiseZhu in:body "总 issue" 295')}&per_page=100&page=1`]: { items: [], total_count: 0, incomplete_results: false },
      };
      return {
        gh: ([command, path]) => {
          assert.equal(command, 'api');
          assert.ok(Object.hasOwn(responses, path), path);
          return structuredClone(responses[path]);
        },
        writer: () => (method, _path, data) => {
          if (method === 'POST') {
            const posted = { id: comments.length + 1, created_at: now, user: bot, body: data.body, html_url: 'https://github.com/PraiseZhu/ai-workspace/issues/295#issuecomment-9' };
            comments.push(posted);
            return posted;
          }
          Object.assign(issue, data);
          return issue;
        },
      };
    };

    const runCheck = (charterPayload) => {
      const f = buildPubFixture(charterPayload);
      const inspected = inspect(f.gh, pubRoot);
      assert.equal(inspected.standalone, true);
      assert.equal(inspected.lead.lead_session, expectedLeadAddr);
      const closeoutEntry = Object.fromEntries(Object.keys(CLOSEOUT_STEPS).map((k) => [k, step(`${k} 目标`)]));
      closeoutEntry.schedules_deleted = { ...step('无残留'), status: 'not_needed' };
      const out = apply(f.gh, pubRoot, {
        revision: inspected.revision,
        closeout_schema: 1,
        closeout: { residual_schedules: 0, prs: { [pubPrRef]: closeoutEntry } },
        sc: [{ id: 'SC1', result: '通过', evidence: 'node --test → exit 0' }],
      }, f.writer);
      assert.equal(out.state, 'closed');
      assert.deepEqual(out.lead_cleanup, {
        lead_session: expectedLeadAddr,
        unpin_first: true,
        archive_after_unpin: true,
      });
    };

    const baseCharter = {
      schema: 'approve-exec/charter@1',
      mode: 'direct',
      merge: { auto_request: true, bases: ['main'] },
      conflict: { same_file: 'serial' },
      prereview: 'feature',
      early_start: true,
      max_parallel: 4,
      manual_test: '用户',
      user_words: '批准执行',
    };
    // 新写法
    runCheck({ ...baseCharter, lead_session: `local:m3max@${pubRoot}`, acceptor_session: 'local:build' });
    // 旧写法
    runCheck({ ...baseCharter, lead_session: expectedLeadAddr, acceptor_session: `${m4Dev}::${buildUuid}` });

    // D11 缺少地址只影响投递，独立单归属及合并前验收分工保持不变。
    writeFileSync(localValuesPath, '{}');
    const missing = buildPubFixture({...baseCharter,lead_session:expectedLeadAddr,acceptor_session:'local:build'});
    assert.equal(inspect(missing.gh,pubRoot).standalone,true);
    const checked = inspectPr(args => args[1] === pubPullPath ? {state:'open',body:'',head:{}} : missing.gh(args),pubRoot,pubPrRef);
    assert.equal(checked.charter.from_build,true);
    assert.equal(checked.charter.acceptor_session,'local:build');
    assert.equal(checked.premerge_scope.eligible,false);
    assert.equal(checked.premerge_scope.kind,'direct_self_check');
  } finally {
    if (prevVals === undefined) delete process.env.AI_WORKSPACE_LOCAL_VALUES;
    else process.env.AI_WORKSPACE_LOCAL_VALUES = prevVals;
    if (prevStore === undefined) delete process.env.APPROVE_EXEC_SESSION_REF_STORE;
    else process.env.APPROVE_EXEC_SESSION_REF_STORE = prevStore;
    if (prevDb === undefined) delete process.env.APPROVE_EXEC_CINDY_DB;
    else process.env.APPROVE_EXEC_CINDY_DB = prevDb;
    if (prevSsh === undefined) delete process.env.APPROVE_EXEC_DISABLE_REMOTE_SSH;
    else process.env.APPROVE_EXEC_DISABLE_REMOTE_SSH = prevSsh;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#295 审查/e2e 回归(P1-2)：跨机 BUILD 验收公开仓多子 issue，经 SSH 还原远端 lead 与 local:1 子会话，白名单通过', () => {
  const dir = mkdtempSync(join(tmpdir(), 'accept-295-xmachine-'));
  const m3Dev = '1'.repeat(64);
  const m4Dev = '2'.repeat(64);
  const leadUuid = '11111111-2222-4333-8444-555555555555';
  const childUuid = '22222222-3333-4444-8555-666666666666';
  const buildUuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const leadAddr = `${m3Dev}::${leadUuid}`;
  const pubRoot = 'PraiseZhu/ai-workspace#410';
  const pubChild = 'PraiseZhu/ai-workspace#411';
  const pubPr = 'PraiseZhu/ai-workspace#412';

  const localValuesPath = join(dir, 'local-values.json');
  const remoteStorePath = join(dir, 'remote-session-refs.json');
  const fakeBinDir = join(dir, 'bin');
  const fakeSshPath = join(fakeBinDir, 'ssh');
  writeFileSync(localValuesPath, JSON.stringify({
    device_ids: { m3max: m3Dev, 'm4-pro': m4Dev },
    session_ids: { build: buildUuid },
  }));
  writeFileSync(remoteStorePath, JSON.stringify({
    schema: 'approve-exec/session-refs@1',
    charters: { [pubRoot.toLowerCase()]: { lead_session: leadAddr } },
    children: { [pubChild.toLowerCase()]: { 'local:1': childUuid } },
  }));
  // 假 ssh 垫片：提取传给 ssh 的最后一段远端命令并在隔离环境下执行（测试真实的 stdin REMOTE_LOOKUP_SCRIPT 与 argv 协议）
  const { mkdirSync } = createRequire(import.meta.url)('node:fs');
  mkdirSync(fakeBinDir, { recursive: true });
  writeFileSync(fakeSshPath, [
    '#!/bin/sh',
    'cmd=""',
    'for a in "$@"; do cmd="$a"; done',
    `APPROVE_EXEC_SESSION_REF_STORE='${remoteStorePath}' APPROVE_EXEC_CINDY_DB='' /bin/sh -c "$cmd"`,
  ].join('\n'));
  chmodSync(fakeSshPath, 0o755);

  const fixturePath = join(dir, 'gh.json');
  const inputPath = join(dir, 'input.json');
  const rootPath = 'repos/PraiseZhu/ai-workspace/issues/410';
  const childPath411 = 'repos/PraiseZhu/ai-workspace/issues/411';
  const pullPath412 = 'repos/PraiseZhu/ai-workspace/pulls/412';
  const pubUrl = 'https://api.github.com/repos/PraiseZhu/ai-workspace';
  const fixture = {
    [`api ${rootPath}`]: {
      title: '[总] 跨机公开仓子会话验收',
      state: 'open',
      body: ['## 整体验收', '- [ ] SC1 通过。验证：unit', '## 子 issue', `- [ ] ${pubChild}`, ''].join('\n'),
    },
    [`api ${rootPath}/sub_issues?per_page=100`]: [
      { number: 411, state: 'closed', body: '', repository_url: pubUrl },
    ],
    [`api ${rootPath}/comments?per_page=100&page=1`]: [
      {
        id: 1,
        created_at: now,
        user: bot,
        html_url: 'https://github.com/PraiseZhu/ai-workspace/issues/410#issuecomment-1',
        body: `批准执行章程：2026-12-17\n\n<!-- approve-exec:charter v1 ${JSON.stringify({
          schema: 'approve-exec/charter@1',
          merge: { auto_request: true, bases: ['main'] },
          conflict: { same_file: 'serial' },
          prereview: 'feature',
          early_start: true,
          max_parallel: 4,
          manual_test: '用户',
          user_words: '批准执行',
          lead_session: `local:m3max@${pubRoot}`,
          acceptor_session: 'local:build',
        })} -->`,
      },
    ],
    [`api ${childPath411}/comments?per_page=100&page=1`]: [
      {
        id: 10,
        created_at: now,
        user,
        html_url: 'https://github.com/PraiseZhu/ai-workspace/issues/411#issuecomment-10',
        body: `批准执行派发：2026-12-17 ${pubChild} → 本地会话 #1（子任务丨1217）\n\n<!-- approve-exec:event v1 ${JSON.stringify({
          type: 'dispatch', ref: pubChild, pr: null, head: null, session: 'local:1', at: now, id: '1000000000000001',
        })} -->`,
      },
      {
        id: 11,
        created_at: now,
        user,
        html_url: 'https://github.com/PraiseZhu/ai-workspace/issues/411#issuecomment-11',
        body: `批准执行通过 ${pubChild} PR #412（head ${head}）\n\n${OK_NOTE}\n\n<!-- approve-exec:event v1 ${JSON.stringify({
          type: 'verdict_pass', ref: pubChild, pr: 412, head, session: null, at: now, id: '1000000000000002', note: OK_NOTE,
        })} -->`,
      },
    ],
    [`api ${childPath411}/timeline?per_page=100&page=1`]: [{
      event: 'cross-referenced',
      source: { issue: { body: `任务 issue：${pubChild}`, pull_request: { url: `${pubUrl}/pulls/412` } } },
    }],
    [`api ${pullPath412}`]: {
      state: 'closed', merged_at: now, head: { sha: head }, html_url: 'https://github.com/PraiseZhu/ai-workspace/pull/412',
    },
    [`api search/issues?q=${encodeURIComponent('is:issue is:open user:PraiseZhu in:body "总 issue" 410')}&per_page=100&page=1`]: {
      items: [], total_count: 0, incomplete_results: false,
    },
  };
  writeFileSync(fixturePath, JSON.stringify(fixture));

  const script = fileURLToPath(new URL('../scripts/accept.mjs', import.meta.url));
  // 模拟在 M4 PRO（APPROVE_EXEC_SELF_DEVICE=m4Dev）上跑 accept.mjs，本机映射为空、本机无 Cindy DB
  const childEnv = {
    ...process.env,
    PATH: `${fakeBinDir}:${process.env.PATH ?? ''}`,
    AI_WORKSPACE_LOCAL_VALUES: localValuesPath,
    APPROVE_EXEC_SESSION_REF_STORE: '',
    APPROVE_EXEC_SELF_DEVICE: m4Dev,
    APPROVE_EXEC_DISABLE_REMOTE_SSH: '0',
  };
  delete childEnv.APPROVE_EXEC_CINDY_DB;
  // 让本机 HOME 指向空临时目录，确保本地没有 Cindy DB，只能靠假 ssh 远端回查
  childEnv.HOME = join(dir, 'empty-m4-home');
  mkdirSync(childEnv.HOME, { recursive: true });

  try {
    const ins = spawnSync(process.execPath, [script, pubRoot, '--gh-fixture', fixturePath], {
      encoding: 'utf8',
      env: childEnv,
    });
    assert.equal(ins.status, 0, ins.stderr);
    const report = JSON.parse(ins.stdout);
    assert.equal(report.lead.lead_session, leadAddr);

    const entry = Object.fromEntries(Object.keys(CLOSEOUT_STEPS).map((k) => [k, step(`${k} 目标`)]));
    entry.schedules_deleted = {
      ...step('删定时任务目标'),
      items: [{ id: 'sched-child-1', owner: childUuid }],
    };
    writeFileSync(inputPath, JSON.stringify({
      revision: report.revision,
      closeout_schema: 1,
      closeout: { residual_schedules: 0, prs: { [pubPr]: entry } },
      sc: [{ id: 'SC1', result: '通过', evidence: 'node --test → exit 0' }],
    }));

    const app = spawnSync(process.execPath, [script, pubRoot, '--apply', inputPath, '--gh-fixture', fixturePath], {
      encoding: 'utf8',
      env: childEnv,
    });
    assert.equal(app.status, 0, app.stderr);
    const out = JSON.parse(app.stdout);
    assert.equal(out.state, 'closed');
    assert.deepEqual(out.lead_cleanup, {
      lead_session: leadAddr,
      unpin_first: true,
      archive_after_unpin: true,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('合入、已加载、已运行、效果分开，失配与部分可用不冒报，保留回退依据', () => {
  const deploy = { ...step('应用'), status: 'done', environment: 'service', loaded: true,
    enabled: true, actual_version: head, rollback: true };
  const first = { ...step('首轮'), status: 'done', environment: 'service', version: head,
    mode: 'direct_run', outcome: 'passed', online: true, input_count: 2, output_count: 1, actor: 'executor', passed: true };
  for (const [change, status] of [
    [{}, '效果已核实'], [{ output_count: undefined }, '已运行，效果待核'],
    [{ mode: 'cited', source_actor: 'lead' }, '已加载，运行待核'], [{ environment: 'mac' }, '已加载，运行待核'],
    [{ online: false }, '已加载，运行待核'], [{ input_count: 0 }, '已加载，运行待核'],
    [{ version: other }, '已加载，运行待核'], [{ status: 'not_needed' }, '不适用'],
  ]) {
    const f = github();
    f.responses[pullPath].merge_commit_sha = head;
    const closeout = fullCloseout({ deploy, first_run: { ...first, ...change } });
    const input = resultFor(f, { closeout });
    const [r] = apply(f.gh, root, input, f.writer).runtime;
    assert.equal(r.status, status);
    assert.equal(r.merged, true);
    assert.equal(r.rollback, true);
    assert.equal(r.expected_version, head);
    assert.equal(r.effect, status === '效果已核实');
    assert.deepEqual(apply(f.gh, root, input, f.writer).runtime, [r]);
    assert.equal(f.calls.filter(([method]) => method === 'POST').length, 1);
  }
});

test('短提交必须属于合入版本，十六进制大小写不影响核对', async () => {
  const { runtimeEvidence } = await import('../../approve-exec/scripts/lib/closeout.mjs');
  for (const [version, loaded] of [[other.slice(0, 7), false], [head.slice(0, 7), true],
    [head.toUpperCase(), true], ['unknown', false]]) {
    const deploy = { ...step('版本'), loaded: true, status: 'done', expected_version: version, actual_version: version };
    assert.equal(runtimeEvidence({ deploy }, head).loaded, loaded, version);
  }
});

test('同一 PR 的真机项只认自己环境的首轮回执', () => {
  function accept(change = {}, environments = ['mac', 'windows']) {
    const f = github();
    f.responses[pullPath].merge_commit_sha = head;
    f.responses[rootPath].body = ['## 整体验收',
      ...environments.map((env, i) => `- [ ] SC${i + 1} 核对运行结果。验证：cindy-${env}`),
      '## 子 issue', '- [ ] xindong/example#11', ''].join('\n');
    const deploy = { ...step('部署'), status: 'done', environment: 'mac', loaded: true, enabled: true, actual_version: head };
    const first_run = { ...step('首轮'), status: 'done', environment: 'mac', version: head, mode: 'direct_run',
      outcome: 'passed', actor: 'executor', online: true, input_count: 1, output_count: 0 };
    if (change) first_run.additional = [{ ...first_run, environment: 'windows', ...change }];
    const sc = environments.map((env, i) => ({ id: 'SC' + (i + 1), result: '通过', evidence: env + ' 运行回执',
      evidence_kind: 'auto', evidence_source: '运行报告' }));
    const reply = apply(f.gh, root, resultFor(f, { sc, closeout: fullCloseout({ deploy, first_run }) }), f.writer);
    return { reply, body: f.calls.find(([method]) => method === 'POST')[2].body };
  }
  const { reply, body } = accept();
  assert.equal(reply.result, '通过');
  assert.deepEqual(reply.runtime.map(r => [r.environment, r.effect]), [['mac', true], ['windows', true]]);
  assert.match(body, /mac.*效果已核实\n.*windows.*效果已核实/);
  assert.equal(accept({ environment: 'linux' }, ['mac', 'linux']).reply.result, '通过');
  assert.equal(accept({ online: false }, ['mac']).reply.runtime[1].effect, false);
  assert.equal(accept(null, ['mac']).reply.runtime.length, 1);
  for (const change of [null, { version: other }, { mode: 'cited', source_actor: 'lead' }, { online: false },
    { input_count: 0 }, { source_actor: 'lead' }, { passed: false }, { environment: 'linux' }]) {
    assert.throws(() => accept(change), /SC2 首轮运行效果待核/);
  }
  assert.throws(() => accept({ outcome: 'failed' }), /failed/);
  assert.throws(() => accept({ environment: 'mac' }), /重复/);
  assert.throws(() => accept({ source: '' }), /缺来源/);
});
