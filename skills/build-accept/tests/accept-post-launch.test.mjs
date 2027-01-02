import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  apply,
  CLOSEOUT_STEPS,
  confirmManual,
  inspect,
  parseVerdictResults,
  waiveManual,
} from '../scripts/accept.mjs';
import { scan } from '../scripts/scan.mjs';

const acceptScript = fileURLToPath(new URL('../scripts/accept.mjs', import.meta.url));
const root = 'xindong/example#10';
const rootPath = 'repos/xindong/example/issues/10';
const childPath = 'repos/xindong/example/issues/11';
const pullPath = 'repos/xindong/example/pulls/12';
const prRef = 'xindong/example#12';
const url = 'https://api.github.com/repos/xindong/example';
const unlinkedSearchPath = `search/issues?q=${encodeURIComponent('is:issue is:open org:xindong in:body "总 issue" 10')}&per_page=100&page=1`;
const now = '2026-12-14T10:00:00Z';
const head = 'c'.repeat(40);
const lead = `${'f'.repeat(64)}::lead-218`;
const acceptor = `${'e'.repeat(64)}::build-1`;
const user = { login: 'PraiseZhu' };
const bot = { login: 'praisebuild[bot]' };
const OK_NOTE = '审查：通过；e2e：通过';

const comment = (id, body, author = user, createdAt = now) => ({
  id,
  body,
  created_at: createdAt,
  user: author,
  html_url: `https://github.com/xindong/example/issues/10#issuecomment-${id}`,
});

const event = (id, payload) => comment(id, [
  `批准执行 ${payload.type} ${payload.ref}`,
  '',
  `<!-- approve-exec:event v1 ${JSON.stringify({ at: now, id: String(id).padStart(16, '0'), ...payload })} -->`,
].join('\n'));

const verdictPass = (id, sha = head, note = OK_NOTE) => event(id, {
  type: 'verdict_pass', ref: 'xindong/example#11', pr: 12, head: sha, note,
});

const charter = (id, extra = {}) => comment(id, `批准执行章程：2026-12-14\n\n<!-- approve-exec:charter v1 ${JSON.stringify({
  merge: { auto_request: true, bases: ['main'] },
  conflict: { same_file: 'serial' },
  prereview: 'feature',
  early_start: false,
  max_parallel: 4,
  manual_test: '用户',
  user_words: '批准执行 10',
  lead_session: lead,
  ...extra,
})} -->`);

const step = (target) => ({ target, source: 'schedule_list / gh pr view', checked_at: now });
function fullCloseout(targetPr = prRef) {
  const entry = Object.fromEntries(Object.keys(CLOSEOUT_STEPS).map((key) => [key, step(`${key} 目标`)]));
  entry.schedules_deleted = { ...step('本 run 定时任务'), status: 'not_needed' };
  return { residual_schedules: 0, prs: { [targetPr]: entry } };
}

function makeParentFixture({
  scLines = [
    '- [ ] SC1 单测全绿。验证：unit',
    '- [ ] SC2 改 cron 满 24 小时查限额日志。验证：github-live',
    '- [ ] SC3 看下一个总 issue 交接耗时。验证：cindy-mac',
  ],
  rootComments = [charter(1)],
} = {}) {
  const calls = [];
  const comments = [...rootComments];
  const issue = {
    number: 10,
    title: '[总] 上线后核验收测试',
    state: 'open',
    body: ['## 整体验收', ...scLines, '## 子 issue', '- [x] xindong/example#11', ''].join('\n'),
  };
  const responses = {
    [rootPath]: issue,
    [`${rootPath}/sub_issues?per_page=100`]: [{ number: 11, state: 'closed', body: '', repository_url: url }],
    [`${rootPath}/comments?per_page=100&page=1`]: comments,
    [`${childPath}/comments?per_page=100&page=1`]: [verdictPass(1)],
    [`${childPath}/timeline?per_page=100&page=1`]: [{
      event: 'cross-referenced',
      source: { issue: { body: '任务 issue：xindong/example#11', pull_request: { url: `${url}/pulls/12` } } },
    }],
    [pullPath]: { state: 'closed', merged_at: now, head: { sha: head }, html_url: 'https://github.com/xindong/example/pull/12' },
    [unlinkedSearchPath]: { items: [], total_count: 0, incomplete_results: false },
  };
  return {
    calls,
    comments,
    issue,
    responses,
    gh: ([command, path]) => {
      assert.equal(command, 'api');
      assert.ok(Object.hasOwn(responses, path), `unexpected path: ${path}`);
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

const writes = (calls) => calls.filter(([method]) => method !== 'GET');

test('#218 SC1：上线后核缺少 check_at 或 check_how（或时间格式非法）时 CLI 非 0 退出、写明缺字段、不写评论', () => {
  const dir = mkdtempSync(join(tmpdir(), 'accept-post-launch-sc1-'));
  try {
    const f = makeParentFixture();
    const rev = inspect(f.gh, root).revision;
    const fixtureObj = Object.fromEntries(Object.entries(f.responses).map(([p, v]) => [`api ${p}`, v]));
    const fixturePath = join(dir, 'gh.json');
    writeFileSync(fixturePath, JSON.stringify(fixtureObj));

    const runCli = (sc) => {
      const inputPath = join(dir, 'result.json');
      writeFileSync(inputPath, JSON.stringify({
        revision: rev,
        sc,
        closeout_schema: 1,
        closeout: fullCloseout(),
      }));
      return spawnSync(
        process.execPath,
        [acceptScript, root, '--apply', inputPath, '--gh-fixture', fixturePath],
        { encoding: 'utf8' },
      );
    };

    const cases = [
      {
        label: '缺 rehearse_how',
        row: { id: 'SC2', result: '上线后核', check_at: '2026-12-16', check_how: '读日志', evidence: '等观察期' },
        pattern: /SC2.*rehearse_how/,
      },
      {
        label: '缺 check_at',
        row: { id: 'SC2', result: '上线后核', rehearse_how: '用测试单重放一次交接', check_how: '读 due-log.jsonl', evidence: '等 24 小时后自核' },
        pattern: /SC2.*check_at/,
      },
      {
        label: '缺 check_how',
        row: { id: 'SC2', result: '上线后核', rehearse_how: '用测试单重放一次交接', check_at: '2026-12-16', evidence: '等 24 小时后自核' },
        pattern: /SC2.*check_how/,
      },
      {
        label: '同时缺 check_at 和 check_how',
        row: { id: 'SC2', result: '上线后核', rehearse_how: '用测试单重放一次交接', evidence: '等 24 小时后自核' },
        pattern: /SC2.*check_at.*check_how/,
      },
      {
        label: '空白 check_at',
        row: { id: 'SC2', result: '上线后核', rehearse_how: '用测试单重放一次交接', check_at: '   ', check_how: '读日志', evidence: '等观察期' },
        pattern: /SC2.*check_at/,
      },
      {
        label: '非法 ISO 日期（不存在的 2 月 30 日）',
        row: { id: 'SC2', result: '上线后核', rehearse_how: '用测试单重放一次交接', check_at: '2026-02-30', check_how: '读日志', evidence: '等观察期' },
        pattern: /SC2.*check_at.*ISO/,
      },
      {
        label: '非 ISO 文本时间',
        row: { id: 'SC2', result: '上线后核', rehearse_how: '用测试单重放一次交接', check_at: '明天上午', check_how: '读日志', evidence: '等观察期' },
        pattern: /SC2.*check_at.*ISO/,
      },
    ];

    for (const { label, row, pattern } of cases) {
      const res = runCli([
        { id: 'SC1', result: '通过', evidence: 'node --test exit 0' },
        row,
        { id: 'SC3', result: '上线后核', rehearse_how: '用测试单重放一次交接', check_at: '2026-12-18T10:00:00+08:00', check_how: '查下一个总 issue 报告', evidence: '等下次交接' },
      ]);
      assert.notEqual(res.status, 0, `${label} 必须非 0 退出`);
      assert.match(res.stderr, pattern, `${label} 报错应写明缺失或非法字段`);
      const after = JSON.parse(readFileSync(fixturePath, 'utf8'));
      assert.equal(after[`api ${rootPath}/comments?per_page=100&page=1`].length, 1, `${label} 不得写评论`);
    }

    // paid 与「证据：看画面」项不能用「上线后核」绕过人工手测校验
    const guarded = makeParentFixture({
      scLines: [
        '- [ ] SC1 付费接口。验证：paid',
        '- [ ] SC2 真机画面确认（证据：看画面）。验证：cindy-mac',
      ],
    });
    const guardedRev = inspect(guarded.gh, root).revision;
    assert.throws(
      () => apply(guarded.gh, root, {
        revision: guardedRev,
        sc: [
          { id: 'SC1', result: '上线后核', rehearse_how: '用测试单重放一次交接', check_at: '2026-12-20', check_how: '查账单', evidence: '尝试绕过 paid' },
          { id: 'SC2', result: '人工手测', evidence: '等看画面' },
        ],
        closeout_schema: 1,
        closeout: fullCloseout(),
      }, guarded.writer),
      /paid.*只能填人工手测或不通过/,
    );
    assert.throws(
      () => apply(guarded.gh, root, {
        revision: guardedRev,
        sc: [
          { id: 'SC1', result: '人工手测', evidence: '等付费实测' },
          { id: 'SC2', result: '上线后核', rehearse_how: '用测试单重放一次交接', check_at: '2026-12-20', check_how: '看日志', evidence: '尝试绕过看画面' },
        ],
        closeout_schema: 1,
        closeout: fullCloseout(),
      }, guarded.writer),
      /证据：看画面.*只能填人工手测或不通过/,
    );
    assert.deepEqual(writes(guarded.calls), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#370 SC2：七天整可写入，七天一小时拒绝写入', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(now) });
  const f = makeParentFixture();
  const input = {
    revision: inspect(f.gh, root).revision, closeout_schema: 1, closeout: fullCloseout(),
    sc: [
      { id: 'SC1', result: '通过', evidence: '单测通过' },
      { id: 'SC2', result: '上线后核', check_at: '2026-12-21T19:00:00+08:00', check_how: '查报告', rehearse_how: '重放交接', evidence: '待核' },
      { id: 'SC3', result: '通过', evidence_kind: 'auto', evidence_source: '测试报告', evidence: '自动检查通过' },
    ],
  };
  assert.throws(() => apply(f.gh, root, input, f.writer), /SC2.*check_at.*7 天/);
  assert.equal(f.comments.length, 1);
  input.sc[1].check_at = '2026-12-21T18:00:00+08:00';
  assert.equal(apply(f.gh, root, input, f.writer).result, '待上线后核');
});

test('#218 SC2：其余全通过、2 项上线后核时首行为「待上线后核」，issue 保持打开，输出 lead_cleanup 且评论写出两条核对时间', () => {
  const f = makeParentFixture();
  const rev = inspect(f.gh, root).revision;
  const input = {
    revision: rev,
    sc: [
      { id: 'SC1', result: '通过', evidence: 'node --test exit 0' },
      { id: 'SC2', result: '上线后核', rehearse_how: '用测试单重放一次交接', check_at: '2026-12-16', check_how: '读两台 due-log.jsonl 24h rate_limit', evidence: '改 cron 满 24 小时后 BUILD 自核' },
      { id: 'SC3', result: '上线后核', rehearse_how: '用测试单重放一次交接', check_at: '2026-12-18T10:00:00+08:00', check_how: '看下一个总 issue 的运行报告', evidence: '等下一个总 issue 交接后 BUILD 自核' },
    ],
    closeout_schema: 1,
    closeout: fullCloseout(),
  };

  const out = apply(f.gh, root, input, f.writer);
  assert.equal(out.number, 1);
  assert.equal(out.result, '待上线后核');
  assert.equal(out.state, 'open');
  assert.equal(out.action, '等待上线后核');
  assert.equal(out.post_launch.length, 2);
  assert.deepEqual(out.lead_cleanup, {
    lead_session: lead,
    unpin_first: true,
    archive_after_unpin: true,
  });

  // issue 保持打开，已通过项打勾，上线后核项未打勾
  assert.equal(f.issue.state, 'open');
  assert.match(f.issue.body, /- \[x\] SC1/);
  assert.match(f.issue.body, /- \[ \] SC2/);
  assert.match(f.issue.body, /- \[ \] SC3/);

  // 评论首行与两条核对时间
  const posted = f.comments.at(-1).body;
  assert.equal(posted.split('\n')[0], '[BUILD] 总 issue 验收 · 第 1 次：待上线后核');
  assert.ok(posted.includes('2026-12-16'), '评论应写出 SC2 核对时间');
  assert.ok(posted.includes('2026-12-18T10:00:00+08:00'), '评论应写出 SC3 核对时间');
  assert.ok(posted.includes('读两台 due-log.jsonl 24h rate_limit'));
  assert.ok(posted.includes('看下一个总 issue 的运行报告'));
  assert.match(posted, /SC3 上线后核（核对时间：2026-12-18T10:00:00\+08:00；核对方式：看下一个总 issue 的运行报告；没有样本时：用测试单重放一次交接）/);

  // parseVerdictResults 正确识别上线后核项
  const parsed = parseVerdictResults(posted);
  assert.deepEqual([...parsed.passed], ['SC1']);
  assert.deepEqual([...parsed.postLaunch], ['SC2', 'SC3']);
  assert.deepEqual([...parsed.manual], []);
  assert.deepEqual([...parsed.failed], []);

  // inspect 能读到最新结论为待上线后核，不计入 failure_count
  const info = inspect(f.gh, root);
  assert.equal(info.latest_verdict, '待上线后核');
  assert.equal(info.acceptance_count, 1);
  assert.equal(info.failure_count, 0);

  // 原样重跑保持幂等，不重复发评论，仍输出 lead_cleanup
  const commentCountBeforeRetry = f.comments.length;
  const retried = apply(f.gh, root, input, f.writer);
  assert.equal(f.comments.length, commentCountBeforeRetry);
  assert.equal(retried.number, 1);
  assert.equal(retried.result, '待上线后核');
  assert.equal(retried.state, 'open');
  assert.deepEqual(retried.lead_cleanup, {
    lead_session: lead,
    unpin_first: true,
    archive_after_unpin: true,
  });
});

test('#218 SC3：只要有 1 项「人工手测」或「不通过」，首行仍为「待人工手测」或「不通过」且不输出 lead_cleanup', () => {
  // 1) 1 项人工手测 + 1 项上线后核 + 1 项通过 -> 待人工手测，无 lead_cleanup
  const fManual = makeParentFixture({
    scLines: [
      '- [ ] SC1 单测。验证：unit',
      '- [ ] SC2 真机画面（证据：看画面）。验证：cindy-mac',
      '- [ ] SC3 上线观察。验证：github-live',
    ],
  });
  const revManual = inspect(fManual.gh, root).revision;
  const outManual = apply(fManual.gh, root, {
    revision: revManual,
    sc: [
      { id: 'SC1', result: '通过', evidence: 'ok' },
      { id: 'SC2', result: '人工手测', evidence: '需用户真机看画面' },
      { id: 'SC3', result: '上线后核', rehearse_how: '用测试单重放一次交接', check_at: '2026-12-20', check_how: '读日志', evidence: '24h 后 BUILD 核' },
    ],
    closeout_schema: 1,
    closeout: fullCloseout(),
  }, fManual.writer);
  assert.equal(outManual.result, '待人工手测');
  assert.equal(outManual.state, 'open');
  assert.equal('lead_cleanup' in outManual, false, '待人工手测绝不能输出 lead_cleanup');
  assert.equal(fManual.comments.at(-1).body.split('\n')[0], '[BUILD] 总 issue 验收 · 第 1 次：待人工手测');

  // 该轮含「上线后核」项时，--manual-confirmed 和 --waive-manual 都不能跳过上线后核直接关单
  assert.throws(() => confirmManual(fManual.gh, root, fManual.writer), /仍有上线后核项（SC3）/);
  assert.throws(() => waiveManual(fManual.gh, root, { writer: fManual.writer }), /仍有上线后核项：SC3/);
  assert.equal(fManual.issue.state, 'open');

  // 2) 1 项不通过 + 1 项上线后核 + 1 项通过 -> 不通过，无 lead_cleanup
  const fFailed = makeParentFixture();
  const revFailed = inspect(fFailed.gh, root).revision;
  const outFailed = apply(fFailed.gh, root, {
    revision: revFailed,
    sc: [
      { id: 'SC1', result: '不通过', problem: '单测断言失败', evidence: 'exit 1' },
      { id: 'SC2', result: '上线后核', rehearse_how: '用测试单重放一次交接', check_at: '2026-12-20', check_how: '读日志', evidence: '观察期' },
      { id: 'SC3', result: '通过', evidence_kind: 'auto', evidence_source: 'sync report', evidence: 'pass' },
    ],
    closeout_schema: 1,
    closeout: fullCloseout(),
  }, fFailed.writer);
  assert.equal(outFailed.result, '不通过');
  assert.equal(outFailed.state, 'open');
  assert.equal('lead_cleanup' in outFailed, false, '不通过绝不能输出 lead_cleanup');
  assert.equal(fFailed.comments.at(-1).body.split('\n')[0], '[BUILD] 总 issue 验收 · 第 1 次：不通过');

  // 3) 不通过 + 人工手测 + 上线后核同时存在 -> 不通过优先，无 lead_cleanup
  const fAll = makeParentFixture({
    scLines: [
      '- [ ] SC1 单测。验证：unit',
      '- [ ] SC2 真机画面（证据：看画面）。验证：cindy-mac',
      '- [ ] SC3 上线观察。验证：github-live',
    ],
  });
  const revAll = inspect(fAll.gh, root).revision;
  const outAll = apply(fAll.gh, root, {
    revision: revAll,
    sc: [
      { id: 'SC1', result: '不通过', problem: '失败', evidence: 'exit 1' },
      { id: 'SC2', result: '人工手测', evidence: '看画面' },
      { id: 'SC3', result: '上线后核', rehearse_how: '用测试单重放一次交接', check_at: '2026-12-20', check_how: '读日志', evidence: '观察期' },
    ],
    closeout_schema: 1,
    closeout: fullCloseout(),
  }, fAll.writer);
  assert.equal(outAll.result, '不通过');
  assert.equal('lead_cleanup' in outAll, false);
});

test('#218 SC5：从「待上线后核」重新提交全通过时关闭 issue 并输出 lead_cleanup；--manual-confirmed 拒绝待上线后核', () => {
  const f = makeParentFixture();
  const rev = inspect(f.gh, root).revision;

  // 第 1 次：待上线后核
  const first = apply(f.gh, root, {
    revision: rev,
    sc: [
      { id: 'SC1', result: '通过', evidence: 'node --test exit 0' },
      { id: 'SC2', result: '上线后核', rehearse_how: '用测试单重放一次交接', check_at: '2026-12-16', check_how: '读 rate_limit', evidence: '等 24h' },
      { id: 'SC3', result: '上线后核', rehearse_how: '用测试单重放一次交接', check_at: '2026-12-18', check_how: '读下一个总 issue 报告', evidence: '等下次交接' },
    ],
    closeout_schema: 1,
    closeout: fullCloseout(),
  }, f.writer);
  assert.equal(first.result, '待上线后核');
  assert.equal(first.state, 'open');

  // 待上线后核不能用 --manual-confirmed 或 --waive-manual 直接关单
  assert.throws(() => confirmManual(f.gh, root, f.writer), /没有当前的待人工手测验收评论/);
  assert.throws(() => waiveManual(f.gh, root, { writer: f.writer }), /没有当前的待人工手测验收评论/);
  assert.equal(f.issue.state, 'open');

  // 第 2 次：全部通过 -> 关闭 issue 并输出 lead_cleanup
  const rev2 = inspect(f.gh, root).revision;
  assert.equal(rev2, rev, '仅勾选正文复选框不应改变 revision');
  const second = apply(f.gh, root, {
    revision: rev2,
    sc: [
      { id: 'SC1', result: '通过', evidence: 'node --test exit 0' },
      { id: 'SC2', result: '通过', evidence: '24h due-log rate_limit 最低 72%' },
      { id: 'SC3', result: '通过', evidence_kind: 'auto', evidence_source: '下一个总 issue 运行报告', evidence: '零人工催促完成交接' },
    ],
    closeout_schema: 1,
    closeout: fullCloseout(),
  }, f.writer);
  assert.equal(second.number, 2);
  assert.equal(second.result, '通过');
  assert.equal(second.state, 'closed');
  assert.equal(f.issue.state, 'closed');
  assert.equal(f.issue.state_reason, 'completed');
  assert.match(f.issue.body, /- \[x\] SC1/);
  assert.match(f.issue.body, /- \[x\] SC2/);
  assert.match(f.issue.body, /- \[x\] SC3/);
  assert.equal(f.comments.at(-1).body.split('\n')[0], '[BUILD] 总 issue 验收 · 第 2 次：通过');
  assert.deepEqual(second.lead_cleanup, {
    lead_session: lead,
    unpin_first: true,
    archive_after_unpin: true,
  });
});

test('#218 独立 issue：closed 独立 issue「待上线后核」中断重试可重开，且 scan.mjs 在 revision 不变时去重', t => checkStandalone(t,'xindong/example'));
test('#448 跨仓独立 issue 只在上线后核到期时提醒一次', t => checkStandalone(t,'upstream/project'));

function checkStandalone(t,repo) {
  const dir = mkdtempSync(join(tmpdir(), 'direct-accept-'));
  const config = join(dir,'local-values.json');
  const previous = process.env.AI_WORKSPACE_LOCAL_VALUES;
  t.after(() => {
    if (previous === undefined) delete process.env.AI_WORKSPACE_LOCAL_VALUES;
    else process.env.AI_WORKSPACE_LOCAL_VALUES = previous;
    rmSync(dir,{recursive:true,force:true});
  });
  const standaloneRef = 'xindong/example#50';
  const standalonePath = 'repos/xindong/example/issues/50';
  const pr51Path = `repos/${repo}/pulls/51`;
  const pr51Ref = `${repo}#51`;
  const standaloneUnlinked = `search/issues?q=${encodeURIComponent('is:issue is:open org:xindong in:body "总 issue" 50')}&per_page=100&page=1`;
  const prereview = event(2, { type: 'prereview', ref: standaloneRef, pr: 51, head, note: OK_NOTE });
  const handoffComment = comment(3, '[批准执行] 交接验收 · 第 1 次\n\n已完成', user, '2026-12-10T00:00:00Z');
  const standaloneCharter = charter(1, { acceptor_session: acceptor, mode: 'direct' });

  const comments = [standaloneCharter, prereview, handoffComment];
  const issue = {
    number: 50,
    title: '独立 issue 上线后核',
    state: 'closed',
    state_reason: 'completed',
    user,
    repository_url: url,
    body: [
      '> 独立 issue · 执行类型 逻辑',
      '## 验收标准',
      '- [ ] SC1 单测。验证：unit',
      '- [ ] SC2 上线观察 24 小时。验证：github-live',
      '',
    ].join('\n'),
  };
  const responses = {
    [standalonePath]: issue,
    [`${standalonePath}/sub_issues?per_page=100`]: [],
    [`${standalonePath}/comments?per_page=100&page=1`]: comments,
    [`${standalonePath}/timeline?per_page=100&page=1`]: [{
      event: 'cross-referenced',
      source: { issue: { body: `任务 issue：${standaloneRef}`, pull_request: { url: `https://api.github.com/repos/${repo}/pulls/51` } } },
    }],
    [pr51Path]: { state: 'closed', merged_at: now, head: { sha: head }, html_url: `https://github.com/${repo}/pull/51` },
    [standaloneUnlinked]: { items: [], total_count: 0, incomplete_results: false },
  };
  const gh = ([, path]) => structuredClone(responses[path]);

  // 模拟 POST 评论成功但 PATCH 重开失败的中断
  let failPatchOnce = true;
  const writer = () => (method, path, data) => {
    if (method === 'POST') {
      const posted = comment((comments.at(-1)?.id ?? 0) + 1, data.body, bot, '2026-12-10T01:00:00Z');
      comments.push(posted);
      return posted;
    }
    if (failPatchOnce) {
      failPatchOnce = false;
      throw new Error('simulated 503');
    }
    Object.assign(issue, data);
    return issue;
  };

  if (repo !== 'xindong/example') {
    const undeclared = inspect(gh, standaloneRef);
    assert.deepEqual(undeclared.prs, []);
    assert.equal(undeclared.ready, false);
    issue.body = issue.body.replace('逻辑', '逻辑 · 对应 1 个 PR（PR 在 upstream/project，指向 main）');
  }
  const report = inspect(gh, standaloneRef);
  assert.equal(report.ready, true);
  assert.deepEqual(report.prs.map(pr => pr.ref), [pr51Ref]);
  const rev = report.revision;
  const input = {
    revision: rev,
    sc: [
      { id: 'SC1', result: '通过', evidence: 'ok' },
      { id: 'SC2', result: '上线后核', rehearse_how: '用测试单重放一次交接', check_at: '2026-12-20', check_how: '读日志', evidence: '等 24h' },
    ],
    closeout_schema: 1,
    closeout: fullCloseout(pr51Ref),
  };

  assert.throws(() => apply(gh, standaloneRef, input, writer), /simulated 503/);
  assert.equal(issue.state, 'closed');
  const countBeforeRetry = comments.length;

  // 原样重试：复用已有评论，重开 issue 并返回 lead_cleanup
  const recovered = apply(gh, standaloneRef, input, writer);
  assert.equal(comments.length, countBeforeRetry, '重试不得重复发评论');
  assert.equal(recovered.result, '待上线后核');
  assert.equal(recovered.state, 'open');
  assert.equal(issue.state, 'open');
  assert.deepEqual(recovered.lead_cleanup, {
    lead_session: lead,
    unpin_first: true,
    archive_after_unpin: true,
  });

  // 独立 issue 未到期静默，到期后即使 revision 未变也要提醒。
  const scanClient = () => ([, path]) => {
    if (path.startsWith('search/issues?')) {
      const isStandaloneSearch = decodeURIComponent(path).includes('交接验收');
      return { items: isStandaloneSearch ? [structuredClone(issue)] : [], total_count: isStandaloneSearch ? 1 : 0 };
    }
    return gh(['api', path]);
  };
  const opts = { owners: ['xindong'], reminders: new Map() };
  assert.deepEqual(scan(scanClient, { ...opts, now: Date.parse(now) }), []);
  comments.at(-1).created_at = '2026-12-19T23:00:00Z';
  const due = { ...opts, now: Date.parse('2026-12-20') };
  const [reminder] = scan(scanClient, due);
  assert.equal(reminder.target_session_id, acceptor);
  assert.match(reminder.message, /SC2.*用测试单重放一次交接/);
  assert.deepEqual(scan(scanClient, due), []);
  input.sc[1] = { id: 'SC2', result: '通过', evidence: '已核实首轮收件' };
  assert.equal(apply(gh, standaloneRef, input, writer).state, 'closed');
}

test('#218 文档同步：build-accept 与 approve-exec 说明均覆盖「上线后核」「待上线后核」与当场归档 lead', () => {
  const buildSkill = readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8');
  const buildReadme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const approveSkill = readFileSync(new URL('../../approve-exec/SKILL.md', import.meta.url), 'utf8');

  for (const must of ['上线后核', '待上线后核', 'check_at', 'check_how', 'lead_cleanup']) {
    assert.ok(buildSkill.includes(must), `build-accept SKILL.md 缺少 ${must}`);
    assert.ok(buildReadme.includes(must), `build-accept README.md 缺少 ${must}`);
  }
  for (const must of ['待上线后核', '归档 lead', '新建 lead']) {
    assert.ok(approveSkill.includes(must), `approve-exec SKILL.md 缺少 ${must}`);
  }
});

test('#370 只读预检与写入共用无样本步骤、七天上限', async (t) => {
  const { validateResultPrecheck } = await import('../scripts/accept-preflight.mjs');
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(now) });
  const sc = [{ id: 'SC1', layer: 'github-live', text: '核对上线记录' }];
  const row = { id: 'SC1', result: '上线后核', check_at: '2026-12-21T10:00:00Z', check_how: '查记录', evidence: '等待观察' };
  const check = () => validateResultPrecheck({
    revision: 'test', closeout_schema: 1, closeout: fullCloseout(), sc: [row],
  }, { inspectData: { revision: 'test', sc }, merged: [] });
  assert.match(check().problems.join(), /SC1.*rehearse_how/);
  row.rehearse_how = '重放事件';
  assert.deepEqual(check().problems, []);
  row.check_at = '2026-12-21T11:00:00Z';
  assert.match(check().problems.join(), /SC1.*check_at.*7 天/);
});

test('原终验入口区分待核、缺证、无实际运行和真实首轮', async t => {
  const pending = { result: '上线后核', evidence: '等待下轮', check_at: '2026-12-16',
    check_how: '核对首轮输出', rehearse_how: '用样例重放' };
  for (const [name, text, row, expected] of [
    ['待核', '首轮运行', pending, '待上线后核'],
    ['缺时间', '首轮运行', { ...pending, check_at: '' }, /check_at/],
    ['空证据', '首轮运行', { evidence: ' ' }, /缺结论或证据/],
    ['零输入', '首轮运行', { evidence: '输入零条' }, /输入|运行/],
    ['离线', '首轮运行', { evidence: '设备离线' }, /离线|运行/],
    ['设备缺来源', '设备', { evidence: '已完成', evidence_kind: 'auto' }, /evidence_source/],
    ['缺演练', '等待真实使用。演练步骤：重放样例。', { evidence: '完成' }, /演练/],
    ['真实首轮', '首轮运行', { evidence: '已处理 2 条真实输入，输出 2 条', evidence_source: '首轮报告' }, '通过'],
  ]) await t.test(name, () => {
    const layer = text === '设备' ? 'cindy-mac' : 'github-live';
    const f = makeParentFixture({ scLines: ['- [ ] SC1 ' + text + '。验证：' + layer] });
    const revision = inspect(f.gh, root).revision;
    const closeout = fullCloseout();
    if (name === '真实首轮') {
      Object.assign(closeout.prs[prRef].deploy, { environment: 'service', status: 'done', loaded: true,
        expected_version: head, actual_version: head, enabled: true });
      Object.assign(closeout.prs[prRef].first_run, { environment: 'service', version: head, actor: 'executor',
        mode: 'direct_run', outcome: 'passed', status: 'done', online: true, input_count: 2, output_count: 2, passed: true });
    }
    const run = () => apply(f.gh, root, {
      revision, sc: [{ id: 'SC1', result: '通过', ...row }],
      closeout_schema: 1, closeout,
    }, f.writer);
    if (expected instanceof RegExp) {
      assert.throws(run, expected);
      assert.deepEqual(writes(f.calls), []);
    } else {
      assert.equal(run().result, expected);
      assert.equal(f.issue.state, expected === '通过' ? 'closed' : 'open');
    }
  });
});

test('有通过文字也不能把零输入或离线首轮记作真实效果', () => {
  for (const change of [{ input_count: 0 }, { online: false }, { version: 'old' }, { mode: 'cited', source_actor: 'lead' }]) {
    const f = makeParentFixture({ scLines: ['- [ ] SC1 核对任务是否已处理。验证：github-live'] });
    const closeout = fullCloseout();
    Object.assign(closeout.prs[prRef].deploy, { environment: 'service', status: 'done', loaded: true,
      expected_version: head, actual_version: head, enabled: true });
    Object.assign(closeout.prs[prRef].first_run, { environment: 'service', version: head, actor: 'executor',
      mode: 'direct_run', outcome: 'passed', status: 'done', online: true, input_count: 2, output_count: 2, passed: true, ...change });
    assert.throws(() => apply(f.gh, root, {
      revision: inspect(f.gh, root).revision, sc: [{ id: 'SC1', result: '通过', evidence: '已完成' }],
      closeout_schema: 1, closeout,
    }, f.writer), /运行效果待核/);
    assert.deepEqual(writes(f.calls), []);
  }
});

test('设备有来源也须核对当前环境的首轮结果', () => {
  const f = makeParentFixture({ scLines: ['- [ ] SC1 首轮运行。验证：cindy-mac'] });
  const closeout = fullCloseout();
  Object.assign(closeout.prs[prRef].first_run, { online: false, input_count: 0 });
  assert.throws(() => apply(f.gh, root, { revision: inspect(f.gh, root).revision,
    sc: [{ id: 'SC1', result: '通过', evidence: '完成', evidence_kind: 'auto', evidence_source: '首轮记录' }],
    closeout_schema: 1, closeout }, f.writer), /运行效果待核/);
  assert.deepEqual(writes(f.calls), []);
});

test('指定 PR 优先按验收项完整引用匹配，证据不能改指另一个编号', async () => {
  const { applicableRuns } = await import('../scripts/accept.mjs');
  const a = { pr: 'demo/app#1', environment: 'mac' };
  const b = { pr: 'demo/app#10', environment: 'windows' };
  const row = { text: '首轮运行 DEMO/App#10', evidence: 'demo/app#1', layer: 'github-live' };
  assert.deepEqual(applicableRuns([a, b], row), [b]);
  assert.deepEqual(applicableRuns([a, b], { ...row, layer: 'cindy-mac' }), []);
});

test('引用总单不会排除当前 PR，旧回执里的零输入与离线不可冒报成功', async () => {
  const { applicableRuns } = await import('../scripts/accept.mjs');
  const r = { pr: prRef, environment: 'mac' };
  assert.deepEqual(applicableRuns([r], { text: '核对 ' + root, evidence: '参考 demo/app#123', layer: 'cindy-mac' }), [r]);
  for (const layer of ['cindy-mac', 'github-live']) {
    for (const evidence of ['已完成，真实输入 0 条', '已完成，但设备离线', '对照 ' + root + ' 已完成']) {
      const f = makeParentFixture({ scLines: ['- [ ] SC1 核对任务。验证：' + layer] });
      const closeout = fullCloseout();
      if (evidence.startsWith('对照')) Object.assign(closeout.prs[prRef].first_run, { online: false });
      assert.throws(() => apply(f.gh, root, { revision: inspect(f.gh, root).revision,
        sc: [{ id: 'SC1', result: '通过', evidence, evidence_kind: 'auto', evidence_source: '报告' }],
        closeout_schema: 1, closeout }, f.writer), /运行/);
      assert.deepEqual(writes(f.calls), []);
    }
  }
});

test('#1151 到期无样本只允许按上一轮同项结论关单，首轮运行仍待核', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'accept-expired-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fixture = join(dir, 'gh.json');
  const result = join(dir, 'result.json');
  const pending = { id: 'SC1', result: '上线后核', check_at: '2026-12-15T10:00:00+08:00',
    check_how: '查运行记录', rehearse_how: '观察自然样本', evidence: '等待自然样本' };
  const pass = { id: 'SC1', result: '通过', evidence: '沿用已有结论', expired_unverified: ['通知', '交接'] };
  function run(row, prior = pending) {
    const f = makeParentFixture({ scLines: ['- [ ] SC1 首轮运行效果。验证：github-live'] });
    const input = { revision: inspect(f.gh, root).revision, closeout_schema: 1, closeout: fullCloseout() };
    if (prior) apply(f.gh, root, { ...input, sc: [prior] }, f.writer);
    writeFileSync(fixture, JSON.stringify(Object.fromEntries(Object.entries(f.responses).map(([p, v]) => ['api ' + p, v]))));
    writeFileSync(result, JSON.stringify({ ...input, sc: [row] }));
    return spawnSync(process.execPath, [acceptScript, root, '--apply', result, '--gh-fixture', fixture], { encoding: 'utf8' });
  }
  const ok = run(pass);
  assert.equal(ok.status, 0, ok.stderr);
  const after = JSON.parse(readFileSync(fixture, 'utf8'));
  assert.equal(after['api ' + rootPath].state, 'closed');
  assert.match(after[`api ${rootPath}/comments?per_page=100&page=1`].at(-1).body,
    /^- SC1 通过.*到期未取证：通知、交接.*上线后核不演练，到期无样本按已有结论关单/m);
  const [record] = JSON.parse(ok.stdout).runtime;
  assert.equal(record.pr, prRef);
  assert.equal(record.effect, false);
  assert.match(record.status, /待核/);

  const retry = spawnSync(process.execPath, [acceptScript, root, '--apply', result, '--gh-fixture', fixture], { encoding: 'utf8' });
  assert.equal(retry.status, 0, retry.stderr);
  assert.deepEqual(JSON.parse(readFileSync(fixture, 'utf8')), after);

  const future = new Date(Date.now() + 3600000).toISOString();
  for (const [row, prior] of [[pass, null], [pass, { ...pending, check_at: future }],
    [{ ...pass, expired_unverified: [] }], [{ ...pass, expired_unverified: ['通知', ' '] }],
    [{ ...pending, expired_unverified: ['通知'] }], [{ ...pass, expired_unverified: undefined }]]) {
    const failed = run(row, prior);
    assert.equal(failed.status, 2, failed.stderr);
    assert.match(failed.stderr, row.expired_unverified ? /expired_unverified/ : /首轮运行效果待核/);
    assert.equal(JSON.parse(readFileSync(fixture, 'utf8'))['api ' + rootPath].state, 'open');
  }
});

test('#1151 分批到期只沿用上轮已核准的原行，普通通过行不能新增未取证项', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(now) });
  const f = makeParentFixture({ scLines: [
    '- [ ] SC1 首轮运行通知。验证：github-live',
    '- [ ] SC2 首轮运行交接。验证：github-live',
    '- [ ] SC3 文档核对。验证：unit',
  ] });
  const input = { revision: inspect(f.gh, root).revision, closeout_schema: 1, closeout: fullCloseout() };
  const pending = { id: 'SC1', result: '上线后核', check_at: '2026-12-15', check_how: '查记录',
    rehearse_how: '观察自然样本', evidence: '等待样本' };
  const later = { ...pending, id: 'SC2', check_at: '2026-12-16' };
  const pass = { id: 'SC1', result: '通过', evidence: '沿用已有结论', expired_unverified: ['通知'] };
  const last = { ...pass, id: 'SC2', expired_unverified: ['交接'] };
  const docs = { id: 'SC3', result: '通过', evidence: '文档已核对' };
  const submit = (...sc) => apply(f.gh, root, { ...input, sc }, f.writer);
  assert.equal(submit(pending, later, docs).state, 'open');
  t.mock.timers.tick(86400000);
  assert.equal(submit(pass, later, docs).state, 'open');
  assert.throws(() => submit(pass, last, docs), /SC2 expired_unverified/);
  t.mock.timers.tick(86400000);
  assert.throws(() => submit({ ...pass, expired_unverified: ['别项'] }, last, docs), /SC1 expired_unverified/);
  assert.throws(() => submit(pass, last, { ...docs, expired_unverified: ['文档'] }), /SC3 expired_unverified/);
  const out = submit(pass, last, docs);
  assert.equal(out.state, 'closed');
  assert.equal(out.runtime[0].effect, false);
  assert.match(f.comments.at(-1).body, /SC1 通过.*到期未取证：通知.*\n- SC2 通过.*到期未取证：交接/);
});
