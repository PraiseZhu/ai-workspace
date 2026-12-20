// 运行：node --test progress.test.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  coveredCharterExclusions, createGhClient, fetchCharterRoots, fetchIssueMeta, fetchRepo, resolveBatchViewer, resolveHumanViewer, toGhEnv,
  isCharterLead, isSentBy, loadSessionsLib, NO_ROOT_NOTICE, SESSION_ISSUES_ALONE_LABEL, selectDispatched, selectPlanChanges,
  isEmptyReport, toAmbiguousLeadMessage, toCharterCandidates, toPlanChangeLines,
  buildIssueRows, formatIssueStats, isGithubTransient, mapNestedToParent, resolveIssueForPr,
  collectParentSections, isWithinCall, SESSION_ISSUES_LABEL, selectQaChain, selectQaOrigin, selectClaimRefs, selectOwnKickoffs, selectSessionIssueOps, selectStartedIssueKeys,
  selectReviewCheck, selectWaitingNotes, toClaimedParents, toFixName, toIssueStats, toMarkdown, toPrStatus,
  toSessionTaskName, toSortedRows, toTaskName, withGithubRetry,
} from './progress.mjs';

const check = (name, conclusion, isRequired = true) => ({ __typename: 'CheckRun', name, status: conclusion ? 'COMPLETED' : 'IN_PROGRESS', conclusion, isRequired });
const pr = ({ state = 'OPEN', isDraft = false, checks = [], unresolved = 0, reviewDecision = '', headRefOid = 'aaa111', reviews = [] } = {}) => ({
  state, isDraft, reviewDecision, headRefOid,
  reviews: { nodes: reviews },
  reviewThreads: { nodes: Array.from({ length: unresolved }, () => ({ isResolved: false })) },
  commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: checks } } } }] },
});

const MIVO = 'xindong/mivo-canvas-plugin';
const CINDY = 'makecindy/cindy';
const OTHER = 'PraiseZhu/vigil';

test('阶段：按 GitHub 实际状态判', () => {
  assert.equal(toPrStatus(pr({ state: 'MERGED', checks: [check('verify', 'SUCCESS')] }), MIVO).stage, '已合并');
  assert.equal(toPrStatus(pr({ checks: [check('verify', 'SUCCESS'), check('review-pr', 'SUCCESS')] }), MIVO).stage, '可合并');
  assert.equal(toPrStatus(pr({ checks: [check('verify', 'SUCCESS')] }), MIVO).stage, 'Ready 待审');
  assert.equal(toPrStatus(pr({ checks: [check('verify', 'SUCCESS'), check('review-pr', 'FAILURE')], unresolved: 2 }), MIVO).stage, '审查要改');
  assert.equal(toPrStatus(pr({ isDraft: true, checks: [check('verify', 'FAILURE')] }), MIVO).stage, 'CI 红');
  assert.equal(toPrStatus(pr({ isDraft: true, checks: [check('verify', null)] }), MIVO).stage, 'Draft');
  assert.equal(toPrStatus(pr({ state: 'CLOSED' }), MIVO).stage, '已关闭');
});

test('CI 只看必需检查；仓库没设必需检查时看全部', () => {
  const optionalRed = toPrStatus(pr({ checks: [check('verify', 'SUCCESS'), check('CodeQL', 'FAILURE', false), check('review-pr', 'SUCCESS')] }), MIVO);
  assert.equal(optionalRed.stage, '可合并');
  const noRequired = toPrStatus(pr({ checks: [check('lint', 'FAILURE', false)] }), MIVO);
  assert.equal(noRequired.stage, 'CI 红');
  assert.equal(noRequired.next, '检查没过：lint');
});

test('审查要改时写出没解决的条数', () => {
  const s = toPrStatus(pr({ checks: [check('verify', 'SUCCESS'), check('review-pr', 'FAILURE')], unresolved: 3 }), MIVO);
  assert.equal(s.review, '❌ 3 条没解决');
  assert.equal(s.next, '审查提了 3 条要改');
});

test('Mivo 老仓和新仓、Cindy 各看自己的审查检查', () => {
  const waiting = toPrStatus(pr({ checks: [check('test', 'SUCCESS')] }), CINDY);
  assert.deepEqual([waiting.stage, waiting.review, waiting.next], ['Ready 待审', '排队中', '等审查机审']);
  const greptileDone = toPrStatus(pr({ checks: [check('test', 'SUCCESS'), check('Greptile Review', 'SUCCESS')] }), CINDY);
  assert.deepEqual([greptileDone.stage, greptileDone.review], ['可合并', '✅']);
  // cindy 仓的 review-pr 不是审查机，按普通检查算
  assert.equal(toPrStatus(pr({ checks: [check('review-pr', 'FAILURE')] }), CINDY).stage, 'CI 红');
});

test('审查机没写检查（合进 integration/* 的 PR）：按审查账号的最后一份报告认结论', () => {
  const passed = { author: { login: 'PraiseZhu' }, body: '> Mivo 自动审查\n<!-- mivo-review:report head=aaa111 -->' };
  const findings = { author: { login: 'PraiseZhu' }, body: '<!-- review-pr:findings head=aaa000 digest=d1 -->' };
  const merged = (reviews) => toPrStatus(pr({ state: 'MERGED', checks: [check('verify', 'SUCCESS')], reviews }), MIVO).review;
  assert.equal(merged([findings, passed]), '✅ 报告', '先提问题、修完复审通过');
  assert.equal(merged([passed, findings]), '❌ 报告有问题');
  assert.equal(merged([]), '未审');
  assert.equal(merged([{ author: { login: 'someone' }, body: passed.body }]), '未审', '别人引用报告原文不算');
  // 审查机现在用 App 账号 praisebuild 发报告（GraphQL 里是 Bot，login 不带 [bot]）
  const bot = (body) => ({ author: { __typename: 'Bot', login: 'praisebuild' }, body });
  assert.equal(merged([bot(passed.body)]), '✅ 报告');
  assert.equal(merged([passed, bot(findings.body)]), '❌ 报告有问题', '两个账号的报告按先后取最后一份');
  assert.equal(merged([{ author: { __typename: 'User', login: 'praisebuild' }, body: passed.body }]), '未审', '同名的人类账号不算');
  // 没合的只认当前 head 的报告
  const open = toPrStatus(pr({ checks: [check('verify', 'SUCCESS')], reviews: [passed] }), MIVO);
  assert.deepEqual([open.stage, open.review], ['可合并', '✅ 报告']);
  const stale = toPrStatus(pr({ checks: [check('verify', 'SUCCESS')], reviews: [findings] }), MIVO);
  assert.deepEqual([stale.stage, stale.next], ['Ready 待审', '等审查机审']);
  // 有 review-pr 检查时以检查为准
  assert.equal(toPrStatus(pr({ state: 'MERGED', checks: [check('review-pr', 'SUCCESS')], reviews: [findings] }), MIVO).review, '✅');
});

test('新仓认当前 head 的审查检查和报告，老仓结论不变', () => {
  const report = (body) => ({ author: { __typename: 'Bot', login: 'praisebuild' }, body });
  const passed = report('<!-- mivo-review:report head=aaa111 -->');
  const failed = report('<!-- review-pr:findings head=aaa111 digest=d1 -->');
  const stale = report('<!-- mivo-review:report head=aaa000 -->');
  const status = (repo, reviews, checks = []) => toPrStatus(pr({ checks: [check('mivo-verify', 'SUCCESS'), ...checks], reviews }), repo);
  for (const repo of [MIVO, 'Xindong/Cindy-Mivo-Plugin']) {
    assert.equal(selectReviewCheck(repo), 'review-pr');
    assert.equal(status(repo, [failed, passed]).review, '✅ 报告');
    assert.equal(status(repo, [passed, failed]).review, '❌ 报告有问题');
    assert.equal(status(repo, [stale]).stage, 'Ready 待审');
    assert.equal(status(repo, [failed], [check('review-pr', 'SUCCESS')]).review, '✅');
  }
});

test('没有审查机的仓：不写「等审查机审」，CI 绿且没有没解决的讨论就可合并', () => {
  const clean = toPrStatus(pr({ checks: [check('test', 'SUCCESS')] }), OTHER);
  assert.deepEqual([clean.stage, clean.review, clean.next], ['可合并', '无审查机', '等合并']);
  assert.equal(toPrStatus(pr({ checks: [] }), OTHER).stage, '可合并');
  const running = toPrStatus(pr({ checks: [check('test', null)] }), OTHER);
  assert.deepEqual([running.stage, running.review, running.next], ['Ready 待审', '无审查机', '检查在跑']);
  const threads = toPrStatus(pr({ checks: [check('test', 'SUCCESS')], unresolved: 2 }), OTHER);
  assert.deepEqual([threads.stage, threads.review, threads.next], ['审查要改', '❌ 2 条没解决', '有 2 条讨论没解决']);
  const asked = toPrStatus(pr({ checks: [check('test', 'SUCCESS')], reviewDecision: 'CHANGES_REQUESTED' }), OTHER);
  assert.deepEqual([asked.stage, asked.review, asked.next], ['审查要改', '❌ 要求修改', '评审要求修改']);
  assert.equal(toPrStatus(pr({ state: 'MERGED', checks: [check('test', 'SUCCESS')] }), OTHER).review, '无审查机');
  // 别的仓里叫 review-pr 的检查也不算审查机
  assert.equal(toPrStatus(pr({ checks: [check('test', 'SUCCESS'), check('review-pr', null)] }), OTHER).next, '检查在跑');
});

test('取名：去标签、括号和提交前缀，取冒号前一段', () => {
  assert.equal(toTaskName('[子4/13] 整理旧图：迁移记录、先演练'), '整理旧图');
  assert.equal(toTaskName('fix(generation): 改图改用作品库原图'), '改图改用作品库原图');
  assert.equal(toTaskName('[子2/13] 打开画布时引导配 Key（挡住画布，没有「稍后」）'), '打开画布时引导配 Key');
  assert.equal(toSessionTaskName('#1804-整理旧图丨1105'), '整理旧图');
  assert.equal(toSessionTaskName('MivoPlugin-[回归] 改图（#15丨 1103'), '', '旧标题带项目前缀，改用 issue 标题');
  assert.equal(toSessionTaskName('lead-画布丢失彻底修复丨1208'), '', 'lead- 前缀标题不被当成执行会话任务名');
  assert.equal(toSessionTaskName('lead-试跑丨1208'), '', 'lead- 前缀短标题也不被当成执行会话任务名');
});

test('修正 issue 人话名：省略仓名，留下号和验收项', () => {
  assert.equal(toFixName('[子1/1] 修正：xindong/mivo-canvas-plugin#1632 SC6'), '修正 #1632 SC6');
  assert.equal(toFixName('[子1/1] 修正：#1360 SC6'), '修正 #1360 SC6');
  assert.equal(toFixName('[子] 去掉回退开关'), '去掉回退开关');
});

test('排序：已合并按合并时间在最上，其余越接近完成越靠上', () => {
  const rows = toSortedRows([
    { stage: '未开工', issue: { number: 9 } },
    { stage: 'Draft', createdAt: '2026-11-05T00:00:00Z' },
    { stage: '已合并', mergedAt: '2026-11-05T00:00:00Z', pr: { number: 2 } },
    { stage: '可合并', createdAt: '2026-11-01T00:00:00Z' },
    { stage: '已合并', mergedAt: '2026-11-03T00:00:00Z', pr: { number: 1 } },
  ]);
  assert.deepEqual(rows.map((r) => r.pr?.number ?? r.stage), [1, 2, '可合并', 'Draft', '未开工']);
});

test('表格：PR 号和 issue 号都带链接，没挂 issue 的写「临时」', () => {
  const md = toMarkdown({
    leadTitle: 'Mivo-媒体库重构', roots: [{ repo: 'o/r', number: 1687 }], nowMs: Date.parse('2026-11-06T06:20:00Z'),
    rows: [
      { pr: { repo: 'o/r', number: 1711, url: 'https://github.com/o/r/pull/1711' }, issue: { repo: 'o/r', number: 1671 }, name: '改图', stage: '已合并', ci: '✅', review: '✅', next: '—', mergedAt: '2026-11-04T14:07:30Z' },
      { pr: { repo: 'o/r', number: 1740 }, issue: null, name: '修测试', stage: 'Draft', ci: '⏳ 在跑', review: '—', next: '还在写', updatedAt: '2026-11-06T06:17:00Z' },
    ],
  });
  assert.match(md, /总 issue \[#1687\]\(https:\/\/github\.com\/o\/r\/issues\/1687\)/);
  assert.match(md, /\| 1 \| \[#1711\]\(https:\/\/github\.com\/o\/r\/pull\/1711\) \| \[#1671\]\(https:\/\/github\.com\/o\/r\/issues\/1671\) \| 改图 \| ✅ 已合并 .* 11-04 22:07 合并 \|/);
  assert.match(md, /\| 2 \| \[#1740\]\(https:\/\/github\.com\/o\/r\/pull\/1740\) \| 临时 \| 修测试 \| Draft .* 3 分钟前 \|/);
  assert.match(md, /共 2 项，已合并 1 项，进行中 1 项，未开工 0 项。/);
});

const repo = 'o/r';
const sub = (number, state, title, nested = []) => ({ repo, number, title, state, nested, closedBy: [] });
const prRow = (number, issue, stage = '已合并') => ({
  pr: { repo, number, url: `https://github.com/o/r/pull/${number}` },
  issue, name: `任务${number}`, stage, ci: '✅', review: '✅', next: '—',
  mergedAt: stage === '已合并' ? '2026-11-04T14:07:30Z' : undefined,
});

test('没 PR 的开着子 issue 写未开工，关着的写已关闭（无 PR）', () => {
  const rows = buildIssueRows({
    subIssues: [sub(1617, 'OPEN', '[子] 去掉回退开关'), sub(999, 'CLOSED', '[子] 关了没开过 PR')],
    prRowsBySubKey: new Map(),
  });
  assert.deepEqual(rows.map((r) => [r.issue.number, r.pr, r.stage, r.next]), [
    [1617, null, '未开工', '还没开 PR'],
    [999, null, '已关闭（无 PR）', '关了没开 PR'],
  ]);
});

test('修正 issue 的 PR 归到所属子 issue；同一子 issue 可挂多个 PR', () => {
  const subs = [
    sub(1360, 'OPEN', '[子7/12] 大画布', [{ repo, number: 1869, title: '修正 SC6', state: 'OPEN', closedBy: [{ repo, number: 1875 }] }]),
    sub(1893, 'CLOSED', '[子] 空生图格改色块'),
  ];
  const parentByNested = mapNestedToParent(subs);
  const subIssueKeys = new Set(['o/r#1360', 'o/r#1893']);
  assert.equal(resolveIssueForPr({
    taskIssue: { repo, number: 1869 }, closingIssues: [], parentByNested, subIssueKeys,
  }), 'o/r#1360');
  assert.equal(resolveIssueForPr({
    taskIssue: { repo, number: 1893 }, closingIssues: [], parentByNested, subIssueKeys,
  }), 'o/r#1893');
  const prRowsBySubKey = new Map([
    ['o/r#1360', [prRow(1577, { repo, number: 1360 }), prRow(1875, { repo, number: 1360 }, 'Draft')]],
    ['o/r#1893', [prRow(1898, { repo, number: 1893 })]],
  ]);
  const rows = buildIssueRows({ subIssues: subs, prRowsBySubKey });
  assert.deepEqual(rows.filter((r) => r.issue.number === 1360 && r.pr).map((r) => r.pr.number), [1577, 1875]);
  assert.equal(rows.find((r) => r.pr?.number === 1898).issue.number, 1893);
});

test('不属于子 issue 的会话 PR 仍留在表里', () => {
  const rows = buildIssueRows({
    subIssues: [sub(1617, 'OPEN', '去掉回退开关')],
    prRowsBySubKey: new Map(),
    extraRows: [prRow(1740, null, 'Draft')],
  });
  assert.equal(rows.find((r) => r.pr?.number === 1740).issue, null);
  assert.equal(rows.find((r) => r.issue?.number === 1617).stage, '未开工');
});

test('汇总按子 issue 计数，不按表格行数', () => {
  const subs = [
    sub(1, 'CLOSED', '已完成'),
    sub(2, 'OPEN', '有 PR'),
    sub(3, 'OPEN', '没 PR'),
    sub(4, 'CLOSED', '关了没 PR'),
  ];
  const rows = buildIssueRows({
    subIssues: subs,
    prRowsBySubKey: new Map([
      ['o/r#1', [prRow(10, { repo, number: 1 }), prRow(11, { repo, number: 1 })]],
      ['o/r#2', [prRow(12, { repo, number: 2 }, 'Draft')]],
    ]),
    extraRows: [prRow(99, null, 'Draft')],
  });
  const stats = toIssueStats({ repo, number: 1353 }, subs, rows);
  assert.deepEqual(stats, {
    repo, number: 1353, total: 4, closed: 2, open: 2, openWithPr: 1, awaitingFix: 0, openWithoutPr: 1, prCount: 3, prMerged: 2,
  });
  const md = toMarkdown({
    leadTitle: '画布性能', roots: [{ repo, number: 1353 }], rows, nowMs: Date.parse('2026-11-06T06:20:00Z'), issueStats: [stats],
  });
  assert.match(md, /总 issue #1353：子 issue 共 4 个，已关闭 2 个，开着 2 个（有 PR 在推 1 个，已合并但验收没过、等修正 0 个，没 PR 1 个）；PR 共 3 个，已合并 2 个。/);
  assert.match(md, /\| — \| \[#3\]\(https:\/\/github\.com\/o\/r\/issues\/3\) \| 没 PR \| 未开工 /);
  assert.match(md, /已关闭（无 PR）/);
  assert.match(md, /\[#99\]\(https:\/\/github\.com\/o\/r\/pull\/99\) \| 临时 /);
  assert.equal(formatIssueStats(stats), '总 issue #1353：子 issue 共 4 个，已关闭 2 个，开着 2 个（有 PR 在推 1 个，已合并但验收没过、等修正 0 个，没 PR 1 个）；PR 共 3 个，已合并 2 个。');
});

test('有 PR 在推只算开着的 PR；已合并后还开着的子 issue 算等修正', () => {
  const subs = [
    sub(1360, 'OPEN', '大画布'),
    sub(1632, 'OPEN', '单写者租约', [{ repo, number: 1936, title: '[子1/1] 修正：#1632 SC6', state: 'OPEN' }]),
    sub(1617, 'OPEN', '去掉回退开关'),
  ];
  const rows = buildIssueRows({
    subIssues: subs,
    prRowsBySubKey: new Map([
      ['o/r#1360', [prRow(1875, { repo, number: 1360 }, 'Ready 待审')]],
      ['o/r#1632', [prRow(1897, { repo, number: 1632 })]],
    ]),
  });
  const stats = toIssueStats({ repo, number: 1353 }, subs, rows);
  assert.deepEqual([stats.openWithPr, stats.awaitingFix, stats.openWithoutPr], [1, 1, 1]);
});

test('开着且没 PR 的修正 issue 单独占一行，挂在所属子 issue 下', () => {
  const nested = { repo, number: 1936, title: '[子1/1] 修正：xindong/mivo-canvas-plugin#1632 SC6', state: 'OPEN', closedBy: [] };
  const rows = buildIssueRows({
    subIssues: [sub(1632, 'OPEN', '单写者租约', [nested])],
    prRowsBySubKey: new Map([['o/r#1632', [prRow(1897, { repo, number: 1632 })]]]),
  });
  const fix = rows.find((r) => r.fixIssue?.number === 1936);
  assert.equal(fix.issue.number, 1632);
  assert.equal(fix.pr, null);
  assert.equal(fix.stage, '未开工');
  assert.equal(fix.name, '修正 #1632 SC6');
  assert.equal(fix.next, '验收没过，修正 [#1936](https://github.com/o/r/issues/1936) 还没开 PR');
  const md = toMarkdown({
    leadTitle: '画布性能', roots: [{ repo, number: 1353 }], rows, nowMs: Date.parse('2026-11-06T06:20:00Z'),
    issueStats: [toIssueStats({ repo, number: 1353 }, [sub(1632, 'OPEN', '单写者租约', [nested])], rows)],
  });
  assert.match(md, /\| — \| \[#1632\]\(https:\/\/github\.com\/o\/r\/issues\/1632\) \| 修正 #1632 SC6 \| 未开工 \| — \| — \| 验收没过，修正 \[#1936\]\(https:\/\/github\.com\/o\/r\/issues\/1936\) 还没开 PR \|/);
});

test('GitHub 5xx 和超时才重试一次，4xx 不重试', () => {
  assert.equal(isGithubTransient({ stderr: 'HTTP 504: Gateway Timeout', message: 'Command failed' }), true);
  assert.equal(isGithubTransient({ killed: true, signal: 'SIGTERM' }), true);
  assert.equal(isGithubTransient({ stderr: 'HTTP 404: Not Found', message: 'Command failed' }), false);
  let n = 0;
  const waits = [];
  const ok = withGithubRetry(() => {
    n += 1;
    if (n === 1) { const e = new Error('fail'); e.stderr = 'gh: HTTP 504'; throw e; }
    return 'ok';
  }, { wait: (ms) => waits.push(ms) });
  assert.equal(ok, 'ok');
  assert.deepEqual([n, waits], [2, [3000]]);
  n = 0;
  assert.throws(() => withGithubRetry(() => {
    n += 1;
    const e = new Error('fail'); e.stderr = 'HTTP 403: Forbidden'; throw e;
  }, { wait: () => { throw new Error('不该等'); } }), /fail/);
  assert.equal(n, 1);
});

const keysOf = (refs) => refs.map((r) => `${r.repo}#${r.number}`).sort();

test('领取凭据只认批准执行入口和开工消息首行，聊天里提到的不算', () => {
  const refs = selectClaimRefs({
    userTexts: [
      '批准执行 xindong/mivo-canvas-plugin#1687',
      '/approve-exec --dry-run https://github.com/PraiseZhu/vigil/issues/12',
      '批准执行续跑唤醒（issue-watch）。总 issue xindong/mivo-canvas-plugin#1326',
      '你为何去管 aj 的 xindong/mivo-canvas-plugin#1668',
    ],
    kickoffTexts: [
      '批准执行开工：xindong/mivo-canvas-plugin#1886「引导卡」',
      '# 开工包：xindong/mivo-canvas-plugin#1693「出图结果」',
      '帮我看下 xindong/mivo-canvas-plugin#1670',
    ],
  });
  assert.deepEqual(keysOf(refs), [
    'PraiseZhu/vigil#12', 'xindong/mivo-canvas-plugin#1687', 'xindong/mivo-canvas-plugin#1693', 'xindong/mivo-canvas-plugin#1886',
  ].sort());
});

const T0 = Date.parse('2026-11-06T10:00:00Z');
const at = (min) => T0 + min * 60_000;
const iso = (min) => new Date(at(min)).toISOString();

const has = (refs, key) => keysOf(refs).includes(key);
const closedBy = (login, min) => [{ createdAt: iso(min), actor: { login } }];

test('候选：只收执行后输出里能定到确切仓和号的痕迹，并记下调用时间窗', () => {
  const ops = selectSessionIssueOps([
    { command: `N=$(gh api repos/xindong/mivo-canvas-plugin/issues -f title="$T" -F body=@b.md --jq .number) && echo "issue=$N"`, output: 'issue=1886\n1687\n', from: at(0), to: at(1) },
    { command: 'gh issue create -R PraiseZhu/vigil --title x --body y', output: 'https://github.com/PraiseZhu/vigil/issues/40\n', from: at(2), to: at(3) },
    { command: 'gh api repos/o/a/issues -f title=one --jq .number; gh api repos/o/b/issues -f title=two --jq .number', output: '31\n32\n', from: at(4), to: at(5) },
    { command: 'gh api repos/o/a/issues -f title=one --jq .number; gh api repos/o/b/issues -f title=two --jq .number; echo 7', output: '31\n32\n7\n', from: at(4), to: at(5) },
    { command: 'gh api -X PATCH repos/o/r/issues/54 -f state=closed --jq .number', output: '54', from: at(6), to: at(7) },
    { command: '(gh issue close 41 -R o/r)', output: '✓ Closed issue o/r#41 (a)\n', from: at(6), to: at(7) },
    { command: 'gh issue close https://github.com/o/other/issues/54', output: '✓ Closed issue o/other#54 (任务)\n', from: at(6), to: at(7) },
    { command: 'gh issue close 44 -R o/r', output: '! Issue o/r#44 (旧) is already closed\n', from: at(6), to: at(7) },
    { command: 'gh issue view 50 -R o/r --json body', output: '{"body":"Closed issue o/r#42 (任务已完成)"}', from: at(8), to: at(9) },
    { command: 'gh api -X PATCH repos/o/r/issues/47 -f state=closed; gh api repos/o/r/issues/48', output: '{"number":47,"state":"closed"}\n{"number":48,"state":"closed"}', from: at(8), to: at(9) },
    { command: 'gh api -X PATCH repos/o/c/issues/55 \\\n  -f state=closed --jq .number', output: '55\n', from: at(10), to: at(11) },
    { command: 'gh api repos/o/c/issues \\\n  -f title=one --jq .number', output: '56\n', from: at(10), to: at(11) },
  ], 'o/default');
  assert.deepEqual(keysOf(ops.created), ['PraiseZhu/vigil#40', 'o/a#31', 'o/b#32', 'o/c#56', 'xindong/mivo-canvas-plugin#1886'].sort(), '跨仓按先后一一对上，不两两组合；对不上个数的不收；反斜杠续行照认');
  assert.deepEqual(keysOf(ops.closed), ['o/c#55', 'o/other#54', 'o/r#41', 'o/r#47', 'o/r#54'].sort(), 'already closed、view 正文、同一调用里只查了一下的 #48 都不收；反斜杠续行照认');
  assert.deepEqual(ops.created.find((r) => r.repo === 'o/b').windows, [{ from: at(4), to: at(5) }]);
});

test('真假以 GitHub 记录为准：新建看作者和建立时间，关闭看关闭事件的操作人和时间', () => {
  const W = [{ from: at(0), to: at(1) }];
  const c = (repo, number) => ({ repo, number, windows: W });
  const out = toClaimedParents({
    created: [c('o/a', 31), c('o/a', 32), c('o/b', 31), c('o/b', 32), c('o/r', 60)],
    closed: [c('o/r', 47), c('o/r', 48), c('o/r', 54), c('o/r', 55), c('o/r', 56)],
    meta: new Map([
      ['o/a#31', { title: 'one', state: 'OPEN', createdAt: iso(0.5), author: { login: 'me' } }],
      ['o/a#32', { title: '别处的旧 issue', state: 'OPEN', createdAt: '2026-01-01T00:00:00Z', author: { login: 'me' } }],
      ['o/b#31', null],
      ['o/b#32', { title: 'two', state: 'OPEN', createdAt: iso(0.6), author: { login: 'me' } }],
      ['o/r#60', { title: '输出里顺带出现的旧 issue', state: 'OPEN', createdAt: '2026-09-01T00:00:00Z', author: { login: 'me' } }],
      ['o/r#47', { title: '本会话关的', state: 'CLOSED', closedEvents: closedBy('me', 0.5) }],
      ['o/r#48', { title: '同一次调用里只是查了一下，别人刚关的', state: 'CLOSED', closedEvents: closedBy('other', 0.4) }],
      ['o/r#54', { title: 'gh api --jq 关的', state: 'CLOSED', closedEvents: closedBy('me', 0.7) }],
      ['o/r#55', { title: '调用前 1 分钟就关了', state: 'CLOSED', closedEvents: closedBy('me', -1) }],
      ['o/r#56', { title: '关过又重开了', state: 'OPEN', closedEvents: closedBy('me', 0.5) }],
    ]),
    viewer: 'me',
  });
  assert.deepEqual(keysOf(out.sessionIssues), ['o/a#31', 'o/b#32', 'o/r#47', 'o/r#54']);
});

test('GitHub 时间要落在调用时间窗里才算本会话做的', () => {
  assert.equal(isWithinCall(iso(1), [{ from: at(0), to: at(2) }]), true);
  assert.equal(isWithinCall(iso(3.5), [{ from: at(0), to: at(2) }]), true, '结果返回后放 2 分钟');
  assert.equal(isWithinCall(iso(-60), [{ from: at(0), to: at(2) }]), false);
  assert.equal(isWithinCall(iso(-1), [{ from: at(0), to: at(2) }]), false, '调用开始前只放 30 秒');
  assert.equal(isWithinCall(iso(20), [{ from: at(0), to: null }]), true, '没有结果时按 30 分钟算');
  assert.equal(isWithinCall(undefined, [{ from: at(0), to: at(2) }]), false);
});

test('领了的总 issue：凭据指向子 issue 时只列这个子 issue，不领它的总 issue；别人建的、时间对不上的不算；新建的 [总] 算领了', () => {
  const R = 'xindong/mivo-canvas-plugin';
  const win = [{ from: at(0), to: at(1) }];
  const meta = new Map([
    [`${R}#1687`.toLowerCase(), { title: '[总] 媒体库重构', state: 'OPEN', createdAt: '2026-11-03T00:00:00Z', author: { login: 'PraiseZhu' }, parent: null }],
    [`${R}#1886`.toLowerCase(), { title: '[子15/15] 引导卡', state: 'CLOSED', createdAt: '2026-11-06T00:00:00Z', author: { login: 'PraiseZhu' }, parent: { number: 1687, title: '[总] 媒体库重构', repository: { nameWithOwner: R } } }],
    [`${R}#1900`.toLowerCase(), { title: '[总] 新开的', state: 'OPEN', createdAt: iso(0.5), author: { login: 'PraiseZhu' }, parent: null }],
    [`${R}#1901`.toLowerCase(), { title: '单独的修复', state: 'OPEN', createdAt: iso(0.5), author: { login: 'PraiseZhu' }, parent: null }],
    [`${R}#1902`.toLowerCase(), { title: 'maintainer-d 建的', state: 'OPEN', createdAt: iso(0.5), author: { login: 'maintainer-d' }, parent: null }],
    [`${R}#1903`.toLowerCase(), { title: '本会话关掉的 maintainer-d 的 issue', state: 'CLOSED', closedEvents: [{ createdAt: iso(0.5), actor: { login: 'PraiseZhu' } }], author: { login: 'maintainer-d' }, parent: null }],
    [`${R}#1904`.toLowerCase(), { title: '说要关但没关', state: 'OPEN', author: { login: 'PraiseZhu' }, parent: null }],
  ]);
  const ref = (n) => ({ repo: R, number: n, windows: win });
  const out = toClaimedParents({
    ledgerRoots: [],
    claimRefs: [{ repo: R, number: 1886 }],
    created: [ref(1900), ref(1901), ref(1902)],
    closed: [ref(1903), ref(1904)],
    meta,
    viewer: 'praisezhu',
  });
  assert.deepEqual(keysOf(out.parents), [`${R}#1900`], '只做过子 issue #1886，不把总 issue #1687 整个算成领了（2026-11-07 复盘）');
  assert.deepEqual(keysOf(out.sessionIssues), [`${R}#1886`, `${R}#1901`, `${R}#1903`]);
});

test('台账根节点是子 issue（单个子 issue 入口）：只列它，不展开所属的总 issue', () => {
  const R = 'xindong/mivo-canvas-plugin';
  const meta = new Map([
    [`${R}#1309`.toLowerCase(), { title: '[子3/5] 冷启动导入图', state: 'CLOSED', parent: { number: 1306, title: '[总] 储存压缩', repository: { nameWithOwner: R } } }],
    [`${R}#1460`.toLowerCase(), { title: '[总] 作品库读写效率', state: 'OPEN', parent: null }],
  ]);
  const out = toClaimedParents({ ledgerRoots: [{ repo: R, number: 1309 }, { repo: R, number: 1460 }], claimRefs: [], meta, viewer: 'praisezhu' });
  assert.deepEqual(keysOf(out.parents), [`${R}#1460`]);
  assert.deepEqual(keysOf(out.sessionIssues), [`${R}#1309`]);
});

test('旧台账停在 needs_lead / blocked_user：「卡在哪」写等谁，原因过长截断；有 PR 和没 PR 的行都覆盖', () => {
  const R = 'o/r';
  const notes = selectWaitingNotes([
    { ref: `${R}#11`, state: 'needs_lead', blocked: { reason: '要把一个测试文件加进范围' } },
    { ref: `${R}#12`, state: 'blocked_user', blocked: { reason: 'x'.repeat(60) } },
    { ref: `${R}#13`, state: 'dispatched' },
  ]);
  assert.equal(notes.get('o/r#11'), '等 lead 裁决：要把一个测试文件加进范围');
  assert.equal(notes.get('o/r#12'), `等用户：${'x'.repeat(40)}…`);
  assert.equal(notes.has('o/r#13'), false);
  const rows = buildIssueRows({
    subIssues: [sub(11, 'OPEN', '读图'), sub(12, 'OPEN', '写图')],
    prRowsBySubKey: new Map([['o/r#12', [prRow(5, { repo: R, number: 5 })]]]),
    startedKeys: new Set(['o/r#11']),
    waitingNotes: notes,
  });
  assert.equal(rows.find((r) => r.issue.number === 11).next, notes.get('o/r#11'), '没 PR：不再只写「会话已开工，还没开 PR」');
  assert.equal(rows.find((r) => r.issue.number === 12).next, notes.get('o/r#12'));
  const closed = buildIssueRows({ subIssues: [sub(11, 'CLOSED', '读图')], prRowsBySubKey: new Map(), waitingNotes: notes });
  assert.equal(closed[0].next.startsWith('等'), false, '台账没跟上、issue 已关：不写等谁');
});

test('另列的会话 issue 段：同样的表头，带说明行，不进标题的总 issue 列表', () => {
  const R = 'o/r';
  const md = toMarkdown({
    leadTitle: '媒体库',
    nowMs: Date.parse('2026-11-07T05:00:00Z'),
    sections: [
      { root: { repo: R, number: 1687 }, rows: [prRow(10, { repo: R, number: 1 })], stats: { repo: R, number: 1687, total: 1, closed: 1, open: 0, openWithPr: 0, awaitingFix: 0, openWithoutPr: 0, prCount: 1, prMerged: 1 } },
      { root: null, rows: buildIssueRows({ subIssues: [sub(1901, 'OPEN', '单独的修复')], prRowsBySubKey: new Map() }), stats: null, label: SESSION_ISSUES_LABEL },
    ],
  });
  assert.match(md, /^\*\*进展｜媒体库 · 总 issue \[#1687\]\(https:\/\/github\.com\/o\/r\/issues\/1687\)\*\*\n/);
  assert.equal(md.includes(SESSION_ISSUES_LABEL), true);
  assert.equal(md.split('| # | PR | 子 issue |').length - 1, 2);
  assert.match(md, /\| — \| \[#1901\]\(https:\/\/github\.com\/o\/r\/issues\/1901\) \| 单独的修复 \| 未开工 /);
});

test('已派出执行会话、还没开 PR 的子 issue 写「会话已开工，还没开 PR」；会话归档了、只收到跟进消息的不算', () => {
  const R = 'xindong/mivo-canvas-plugin';
  const own = selectOwnKickoffs([
    { text: '# 开工包：xindong/mivo-canvas-plugin#1693「出图结果」', status: 'active', sender: 'lead-a' },
    { text: '批准执行开工：xindong/mivo-canvas-plugin#1694「对话出图」', status: 'archived', sender: 'lead-a' },
    { text: '批准执行开工：xindong/mivo-canvas-plugin#1695「别人派的」', status: 'active', sender: 'lead-b' },
    { text: '帮我看下 xindong/mivo-canvas-plugin#1695', status: 'active', sender: 'lead-a' },
  ], 'lead-a');
  assert.equal(own.length, 3);
  assert.deepEqual(keysOf(selectClaimRefs({ kickoffTexts: own.map((k) => k.text) })), [`${R}#1693`, `${R}#1694`]);
  const started = selectStartedIssueKeys({
    kickoffs: own,
    ledgerItems: [
      { ref: `${R}#1696`, session_id: 's1', state: 'dispatched' },
      { ref: `${R}#1697`, session_id: 's2', state: 'archived' },
      { ref: `${R}#1698`, session_id: 's3', state: 'dispatched', checkpoint: { pr: 10 } },
      { ref: `${R}#1699`, session_id: 's4', state: 'dispatched' },
      { ref: `${R}#1700`, session_id: 's5', state: 'dispatched' },
    ],
    sessionStatus: new Map([['s1', 'active'], ['s2', 'active'], ['s3', 'active'], ['s4', 'archived']]),
  });
  assert.deepEqual([...started].sort(), [`${R}#1693`, `${R}#1696`].map((k) => k.toLowerCase()));
  const rows = buildIssueRows({
    subIssues: [sub(1693, 'OPEN', '出图结果'), sub(1694, 'OPEN', '对话出图'), sub(1699, 'CLOSED', '收尾')].map((s) => ({ ...s, repo: R })),
    prRowsBySubKey: new Map(),
    startedKeys: started,
  });
  const next = (n) => rows.find((r) => r.issue.number === n);
  assert.equal(next(1693).stage, '未开工');
  assert.equal(next(1693).next, '会话已开工，还没开 PR');
  assert.equal(next(1694).next, '还没开 PR');
  assert.equal(next(1699).next, '关了没开 PR');
});

test('另列段跨仓时，每个仓按「任务 issue」行搜到的 PR 都能对上', () => {
  const ghPr = (number, repoName, body) => ({
    ...pr({ checks: [check('verify', 'SUCCESS')] }), number, title: `PR ${number}`, url: `https://github.com/${repoName}/pull/${number}`,
    body, author: { login: 'me' }, createdAt: '2026-11-06T00:00:00Z', updatedAt: '2026-11-06T00:00:00Z', closingIssuesReferences: { nodes: [] },
  });
  const loose = (repoName, number) => ({ repo: repoName, number, title: `单独 ${number}`, state: 'OPEN', closedBy: [], nested: [] });
  const fetched = new Map([
    ['o/a', { viewer: 'me', prs: new Map([[11, ghPr(11, 'o/a', '任务 issue：o/a#1')]]), issues: new Map() }],
    ['o/b', { viewer: 'me', prs: new Map([[22, ghPr(22, 'o/b', '任务 issue：o/b#2')]]), issues: new Map() }],
  ]);
  const { sections } = collectParentSections({
    parents: [{ repo: 'o/a', number: null, sessionIssues: true, subIssues: [loose('o/a', 1), loose('o/b', 2)] }],
    sessionPrs: new Map(), fetched, viewer: 'me', startedKeys: new Set(),
  });
  const byIssue = (n) => sections[0].rows.find((r) => r.issue.number === n);
  assert.equal(byIssue(1).pr?.number, 11);
  assert.equal(byIssue(2).pr?.number, 22);
  assert.equal(sections[0].label, SESSION_ISSUES_ALONE_LABEL);
});

test('toGhEnv：本脚本的 gh 调用去掉 sweeper-gh，其余 PATH 和环境变量原样保留', () => {
  const env = toGhEnv({ PATH: '/h/.local/share/sweeper-gh/bin:/usr/bin::/opt/gh', GH_HOST: 'github.com' }, '/h/.local/share/sweeper-gh/bin');
  assert.equal(env.PATH, '/usr/bin:/opt/gh');
  assert.equal(env.GH_HOST, 'github.com');
  assert.equal(toGhEnv({}, '/x').PATH, '');
});

test('合并后 QA 修正 PR：认出原 PR 号，连 QA 修正的 QA 修正一起收', () => {
  assert.equal(selectQaOrigin({ title: 'fix(ops): 竞态 (QA #2406)', body: '' }), 2406);
  assert.equal(selectQaOrigin({ title: 'fix: 别的', body: '前言\nQA: #2330\n正文' }), 2330);
  assert.equal(selectQaOrigin({ title: 'fix: 普通 PR', body: '任务 issue：o/a#1' }), null);
  const chain = selectQaChain([10], [{ number: 30, origin: 20 }, { number: 20, origin: 10 }, { number: 40, origin: 99 }]);
  assert.deepEqual([...chain].sort(), [[20, 10], [30, 20]]);
});

test('QA 修正 PR 排在原 PR 所在的子 issue 下面，作者不是本人也列', () => {
  const ghPr = (number, title, body, login) => ({
    ...pr({ state: 'MERGED', checks: [check('verify', 'SUCCESS')] }), number, title, url: `https://github.com/o/a/pull/${number}`,
    body, author: { login }, createdAt: '2026-11-15T00:00:00Z', updatedAt: '2026-11-15T00:00:00Z', mergedAt: '2026-11-15T12:00:00Z',
    closingIssuesReferences: { nodes: [] },
  });
  const fetched = new Map([['o/a', { viewer: 'me', issues: new Map(), prs: new Map([
    [11, ghPr(11, 'chore: 锁', '任务 issue：o/a#1', 'me')],
    [12, ghPr(12, 'fix(ops): 竞态 (QA #11)', 'QA: #11', 'app/praise-qa')],
  ]) }]]);
  const { sections } = collectParentSections({
    parents: [{ repo: 'o/a', number: null, sessionIssues: true, subIssues: [{ repo: 'o/a', number: 1, title: '复盘改动', state: 'CLOSED', closedBy: [], nested: [] }] }],
    sessionPrs: new Map(), fetched, viewer: 'me', startedKeys: new Set(), qaOrigins: new Map([['o/a#12', 11]]),
  });
  const prs = sections[0].rows.filter((r) => r.issue?.number === 1).map((r) => r.pr?.number);
  assert.deepEqual(prs.sort(), [11, 12]);
  assert.match(sections[0].rows.find((r) => r.pr?.number === 12).name, /^QA 修 #11：/);
});

test('会话查询脚本按给定位置加载，加载后 PATH 还原；找不到时报出期望位置', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pr-progress-lib-'));
  const fake = join(dir, 'dispatched-sessions.mjs');
  writeFileSync(fake, [
    "process.env.PATH = `/fake/sweeper-gh/bin:${process.env.PATH ?? ''}`;",
    'export const isRunning = () => false;',
    "export const selectNewestDb = () => 'fake.db';",
    'export const sessionPrRefs = () => [];',
    'export const sql = () => [];',
    'export const toTitlePr = () => null;',
  ].join('\n'));
  const before = process.env.PATH;
  try {
    const lib = await loadSessionsLib(fake);
    assert.equal(lib.selectNewestDb(), 'fake.db');
    assert.equal(process.env.PATH, before);
    const missing = join(dir, 'nope.mjs');
    await assert.rejects(loadSessionsLib(missing), (err) => err.message.includes(missing) && err.message.includes('PR_PROGRESS_SESSIONS_LIB'));
  } finally {
    process.env.PATH = before;
    rmSync(dir, { recursive: true, force: true });
  }
});

const DEVICE = 'a'.repeat(64);
const charterComment = (id, login, sessionId, extra = {}) => ({
  id,
  user: { login },
  body: `运行章程\n<!-- approve-exec:charter v1 ${JSON.stringify({
    schema: 'approve-exec/charter@1', merge: { auto_request: true, bases: ['main'] }, conflict: { same_file: 'serial' },
    prereview: 'feature', early_start: false, max_parallel: 2, manual_test: '用户自己测', user_words: '批准执行', lead_session: `${DEVICE}::${sessionId}`, ...extra,
  })} -->`,
});

test('运行章程：本人发的最新一条合法章程指向本会话才算领了；lead 换人后旧 lead 不算', () => {
  const comments = [charterComment(1, 'me', 'old-lead'), { id: 2, user: { login: 'me' }, body: '普通评论' }, charterComment(3, 'me', 'new-lead')];
  assert.equal(isCharterLead(comments, 'me', 'new-lead'), true);
  assert.equal(isCharterLead(comments, 'me', 'old-lead'), false);
  // 别人发的章程不算；坏掉的章程不采信，仍以上一条合法的为准
  assert.equal(isCharterLead([...comments, charterComment(4, 'someone', 'intruder')], 'me', 'intruder'), false);
  assert.equal(isCharterLead([...comments, charterComment(5, 'me', 'broken', { max_parallel: 99 })], 'me', 'new-lead'), true);
  // 会话 id 要整段对上，只是结尾相同不算
  assert.equal(isCharterLead(comments, 'me', 'lead'), false);
  assert.equal(isCharterLead([], 'me', 'new-lead'), false);
});

test('派出的会话只算首条消息由本会话发出的；只收到过跟进消息的不算，旧台账登记的算', () => {
  const children = [{ id: 'exec-1' }, { id: 'other-lead' }, { id: 'exec-remote' }, { id: 'ledger-owner' }];
  const firstMessages = [
    { id: 'exec-1', sender: 'lead-a', text: '批准执行开工：o/r#1' },
    { id: 'other-lead', sender: null, text: '详细调研下多画布方案' },
    { id: 'exec-remote', sender: `${DEVICE}::lead-a`, text: '批准执行开工：o/r#2' },
    { id: 'ledger-owner', sender: 'lead-old', text: '# 开工包：o/r#3' },
  ];
  assert.deepEqual(selectDispatched(children, firstMessages, 'lead-a').map((c) => c.id), ['exec-1', 'exec-remote']);
  assert.deepEqual(selectDispatched(children, firstMessages, 'lead-a', new Set(['ledger-owner'])).map((c) => c.id), ['exec-1', 'exec-remote', 'ledger-owner']);
  assert.equal(isSentBy('x-lead-a', 'lead-a'), false);
  assert.equal(isSentBy(null, 'lead-a'), false);
  assert.equal(isSentBy('lead-a', ''), false);
});

test('认不出当前会话：提示列出候选，并要求用 get_current_session_id 取本会话 id', () => {
  const msg = toAmbiguousLeadMessage([{ id: 's1', title: '多画布丨1124' }, { id: 's2', title: '多画布存储丨1124' }]);
  assert.match(msg, /有 2 个（s1（多画布丨1124）、s2（多画布存储丨1124））/);
  assert.match(msg, /get_current_session_id/);
  assert.match(msg, /--session <会话 id>/);
  assert.match(toAmbiguousLeadMessage([]), /有 0 个（无）/);
});

test('计划变化：读总 issue「变更记录」里开工后的记录，「首次创建」不算', () => {
  const body = [
    '## 决策', '', '| 日期 | 决策 | 谁定 | 依据 |', '|---|---|---|---|', '| 2026-11-20 | 方案 A | 用户 | 本会话 |', '',
    '## 变更记录', '', '| 日期 | 变化 | 原因 |', '|---|---|---|',
    '| 2026-11-20 | 首次创建 | — |',
    '| 2026-11-22 | 加子 issue #2688（阶段 1 第 2 次同步 main） | 用户选定 |',
    '| 2026-11-21 | 加子 issue #2652；标题编号改成 N/12 | 第一次同步 PR 需要任务 issue |',
    '| 2026-11-23 | 范围补入 `a \\| b` 两个文件 | 审查提的 P1 |',
    '', '## 附录', '| 2026-11-30 | 不属于变更记录 | — |',
  ].join('\n');
  assert.deepEqual(selectPlanChanges(body), [
    { date: '2026-11-21', change: '加子 issue #2652；标题编号改成 N/12', reason: '第一次同步 PR 需要任务 issue' },
    { date: '2026-11-22', change: '加子 issue #2688（阶段 1 第 2 次同步 main）', reason: '用户选定' },
    { date: '2026-11-23', change: '范围补入 `a \\| b` 两个文件', reason: '审查提的 P1' },
  ]);
  assert.equal(selectPlanChanges('## 目标\n\n只有目标'), null);
  assert.deepEqual(selectPlanChanges('## 变更记录\n\n| 日期 | 变化 | 原因 |\n|---|---|---|\n| 2026-11-20 | 首次创建 | — |'), []);
});

test('计划变化排在表格后面：最多列最近 5 条，超过 80 字截断；没有这一节时写明读不到', () => {
  const root = { repo, number: 7 };
  const plan = Array.from({ length: 7 }, (_, i) => ({ date: `2026-11-1${i}`, change: `变化 ${i}`, reason: '' }));
  const lines = toPlanChangeLines(plan, root);
  assert.equal(lines[0], '计划变化（总 issue #7）：开工后「变更记录」记了 7 条，最近 5 条：');
  assert.deepEqual(lines.slice(1), ['- 11-12 变化 2', '- 11-13 变化 3', '- 11-14 变化 4', '- 11-15 变化 5', '- 11-16 变化 6']);
  assert.equal(toPlanChangeLines([{ date: '2026-11-21', change: '长'.repeat(81), reason: '' }], root)[1], `- 11-21 ${'长'.repeat(80)}…`);
  assert.deepEqual(toPlanChangeLines([], root), ['计划变化（总 issue #7）：开工后「变更记录」里没有新记录。']);
  assert.deepEqual(toPlanChangeLines(null, root), ['计划变化（总 issue #7）：总 issue 正文没有「变更记录」一节，读不到。']);
  assert.deepEqual(toPlanChangeLines(undefined, root), []);

  const stats = { repo, number: 7, total: 1, closed: 1, open: 0, openWithPr: 0, awaitingFix: 0, openWithoutPr: 0, prCount: 1, prMerged: 1 };
  const nowMs = Date.parse('2026-11-26T05:00:00Z');
  const single = toMarkdown({ leadTitle: '任务', roots: [root], rows: [prRow(10, { repo, number: 1 })], nowMs, issueStats: [stats], planChanges: plan.slice(0, 1) });
  assert.match(single, /\| 时间 \|\n(\|.*\n)+\n计划变化（总 issue #7）：开工后「变更记录」记了 1 条：\n- 11-10 变化 0$/);
  // 多个总 issue：每段的计划变化跟在自己的表后面；另列段没有计划变化
  const multi = toMarkdown({
    leadTitle: '任务',
    nowMs,
    sections: [
      { root, rows: [prRow(10, { repo, number: 1 })], stats, planChanges: [] },
      { root: { repo, number: 8 }, rows: [prRow(11, { repo, number: 2 })], stats: { ...stats, number: 8 }, planChanges: null },
      { root: null, rows: [prRow(12, { repo, number: 3 })], stats: null, label: SESSION_ISSUES_LABEL },
    ],
  });
  const at = (text) => multi.indexOf(text);
  assert.equal(at('计划变化（总 issue #7）：开工后「变更记录」里没有新记录。') < at('总 issue #8：'), true);
  assert.equal(at('总 issue #8：') < at('计划变化（总 issue #8）：总 issue 正文没有「变更记录」一节，读不到。'), true);
  assert.equal(multi.split('计划变化（').length - 1, 2);
});

test('一个总 issue 也没认出：表格前写明没认出，另列段不说「不属于上面的总 issue」', () => {
  const loose = { repo, number: 1901, title: '单独的修复', state: 'OPEN', closedBy: [], nested: [] };
  const looseParent = { repo, number: null, sessionIssues: true, subIssues: [loose] };
  const args = { sessionPrs: new Map(), fetched: new Map(), viewer: 'me', startedKeys: new Set() };
  const alone = collectParentSections({ parents: [looseParent], ...args });
  assert.equal(alone.sections[0].label, SESSION_ISSUES_ALONE_LABEL);
  const nowMs = Date.parse('2026-11-26T05:00:00Z');
  const md = toMarkdown({ leadTitle: '多画布存储', nowMs, sections: alone.sections, notice: NO_ROOT_NOTICE });
  assert.equal(md.includes(NO_ROOT_NOTICE), true);
  assert.equal(md.indexOf(NO_ROOT_NOTICE) < md.indexOf('| # | PR |'), true);
  assert.equal(md.includes('不属于上面的总 issue'), false);
  assert.match(NO_ROOT_NOTICE, /--issue owner\/repo#n/);
  // 上面有总 issue 的段时，另列段照旧说明它不属于上面的总 issue，总 issue 段带上计划变化
  const mixed = collectParentSections({ parents: [{ repo, number: 5, title: '[总] 任务', state: 'OPEN', subIssues: [], planChanges: [] }, looseParent], ...args });
  assert.deepEqual(mixed.sections[0].planChanges, []);
  assert.equal(mixed.sections[1].label, SESSION_ISSUES_LABEL);
  // 没有段的兜底表也带这句说明
  const fallback = toMarkdown({ leadTitle: '临时', rows: [prRow(10, null)], nowMs, notice: NO_ROOT_NOTICE });
  assert.equal(fallback.indexOf(NO_ROOT_NOTICE) > 0 && fallback.indexOf(NO_ROOT_NOTICE) < fallback.indexOf('| # | PR |'), true);
});

test('运行章程搜索部分失败时报错，不当成没搜到', () => {
  const node = { number: 7, repository: { nameWithOwner: 'o/r' } };
  assert.deepEqual(toCharterCandidates({ viewer: { login: 'me' }, search: { nodes: [node] } }), [node]);
  assert.deepEqual(toCharterCandidates({ viewer: { login: 'me' }, search: { nodes: [] } }), []);
  assert.throws(() => toCharterCandidates({ viewer: { login: 'me' } }), /运行章程搜索没有返回完整结果/);
  assert.throws(() => toCharterCandidates({ viewer: { login: 'me' }, search: null }), /GitHub 查询失败/);
  assert.throws(() => toCharterCandidates({ search: { nodes: [] } }), /GitHub 查询失败/);
  assert.throws(() => toCharterCandidates({}), /GitHub 查询失败/);
});

test('认出了总 issue、还没有子 issue：照常出表，不说成没认出', () => {
  const root = { repo, number: 38 };
  const stats = { repo, number: 38, total: 0, closed: 0, open: 0, openWithPr: 0, awaitingFix: 0, openWithoutPr: 0, prCount: 0, prMerged: 0 };
  const report = { leadTitle: '任务', roots: [root], rows: [], nowMs: Date.parse('2026-11-26T05:00:00Z'), issueStats: [stats], planChanges: [] };
  assert.equal(isEmptyReport(report), false);
  const md = toMarkdown(report);
  assert.match(md, /总 issue \[#38\]/);
  assert.match(md, /子 issue 共 0 个/);
  assert.equal(md.includes('没认出'), false);
  assert.equal(isEmptyReport({ leadTitle: '临时', roots: [], rows: [] }), true);
  assert.equal(isEmptyReport({ leadTitle: '临时', roots: [], rows: [prRow(10, null)] }), false);
});

test('#192 SC1 progress 的 GraphQL 与章程评论读取走 PraiseBuild，makecindy/cindy 回退个人并留 1 行 personal_fallback', () => {
  const seen = [];
  const getToken = (owner, opts) => {
    if (owner === 'makecindy') {
      const err = new Error(`没有 owner ${owner} 的安装`);
      err.code = 'MISSING_INSTALLATION';
      throw err;
    }
    return `${opts.app}-${owner}-token`;
  };
  const exec = (bin, args, opts) => {
    seen.push({ bin, args, env: opts.env });
    if (args[1] === 'graphql') return JSON.stringify({ data: { viewer: { login: 'praisebuild[bot]' } } });
    return JSON.stringify({ id: 1, user: { login: 'praisebuild[bot]' }, body: '<!-- approve-exec:charter v1 {} -->' }) + '\n';
  };
  const client = createGhClient({
    exec,
    env: { PATH: `${process.env.HOME}/.local/share/sweeper-gh/bin:/usr/bin`, GH_TOKEN: 'personal', GITHUB_TOKEN: 'personal2' },
    getToken,
  });

  client.gql('query { viewer { login } }', { owner: 'PraiseZhu', repo: 'PraiseZhu/ai-workspace' });
  client.fetchCharterComments('xindong/mivo-canvas-plugin', 190);
  assert.equal(seen[0].env.GH_APP, 'PraiseBuild');
  assert.equal(seen[0].env.GH_TOKEN, 'PraiseBuild-PraiseZhu-token');
  assert.equal(seen[0].env.GITHUB_TOKEN, undefined);
  assert.equal(seen[0].env.PATH, '/usr/bin');
  assert.equal(seen[1].env.GH_APP, 'PraiseBuild');
  assert.equal(seen[1].env.GH_TOKEN, 'PraiseBuild-xindong-token');

  let stderrText = '';
  const origWrite = process.stderr.write;
  process.stderr.write = (chunk) => { stderrText += String(chunk); return true; };
  try {
    client.gql('query { viewer { login } }', { owner: 'makecindy', repo: 'makecindy/cindy' });
    client.fetchCharterComments('makecindy/cindy', 9);
  } finally {
    process.stderr.write = origWrite;
  }
  assert.equal(seen[2].env.GH_TOKEN, undefined);
  assert.equal(seen[2].env.GH_APP, undefined);
  assert.equal(seen[3].env.GH_TOKEN, undefined);
  assert.equal(seen[3].env.GH_APP, undefined);
  const fallbackLines = stderrText.trim().split('\n').filter((line) => line.includes('personal_fallback'));
  assert.deepEqual(fallbackLines, ['personal_fallback: makecindy']);

  assert.equal(resolveHumanViewer('praisebuild[bot]', {}), 'praisezhu');
  assert.equal(resolveHumanViewer('PraiseBuild', {}), 'praisezhu');
  assert.equal(resolveHumanViewer('PraiseZhu', {}), 'praisezhu');
});

test('#192 预审回归：fetchCharterRoots 仅排除已授权仓、不漏 xindong/xdmaker 与 makecindy/cindy，且真实个人 viewer 透传给后续过滤', () => {
  const leadId = 'lead-99';
  const charterBody = `<!-- approve-exec:charter v1 ${JSON.stringify({
    schema: 'approve-exec/charter@1',
    merge: { auto_request: true, bases: ['main'] },
    conflict: { same_file: 'serial' },
    prereview: 'feature',
    early_start: false,
    max_parallel: 4,
    manual_test: '用户',
    user_words: '推进',
    lead_session: `${'a'.repeat(64)}::${leadId}`,
  })} -->`;
  const calls = [];
  const getToken = (owner, opts) => {
    if (owner === 'makecindy' || (owner === 'xindong' && opts.repository === 'xindong/xdmaker')) {
      const err = new Error(`没有 owner ${owner} 的安装`);
      err.code = 'MISSING_INSTALLATION';
      throw err;
    }
    return `${opts.app}-${owner}-token`;
  };
  const exec = (bin, args, opts) => {
    calls.push({ bin, args, env: opts.env });
    if (args[1] === 'graphql') {
      const q = args[3];
      if (q.includes('-user:PraiseZhu')) {
        assert.ok(q.includes('-repo:xindong/mivo-canvas-plugin'));
        assert.ok(q.includes('-repo:xindong/cindy-mivo-plugin'));
        assert.equal(q.includes('-user:xindong'), false);
        return JSON.stringify({
          data: {
            viewer: { login: 'AltHuman' },
            search: {
              nodes: [
                { number: 9, repository: { nameWithOwner: 'makecindy/cindy' } },
                { number: 1, repository: { nameWithOwner: 'xindong/xdmaker' } },
              ],
            },
          },
        });
      }
      if (q.includes('user:PraiseZhu')) return JSON.stringify({ data: { search: { nodes: [] } } });
      if (q.includes('user:xindong')) return JSON.stringify({ data: { search: { nodes: [{ number: 166, repository: { nameWithOwner: 'xindong/cindy-mivo-plugin' } }] } } });
      if (q.includes('repository(owner: "makecindy"')) {
        assert.ok(q.includes('viewer { login }'));
        return JSON.stringify({ data: { viewer: { login: 'AltHuman' }, repository: { m9: { number: 9, title: 'c', state: 'OPEN', createdAt: '2026-12-13T00:00:00Z', author: { login: 'AltHuman' }, parent: null, timelineItems: { nodes: [] } } } } });
      }
      if (q.includes('repository(owner: "PraiseZhu"')) {
        assert.equal(q.includes('viewer'), false);
        return JSON.stringify({ data: { repository: { p1: null } } });
      }
    }
    if (args[2].startsWith('repos/xindong/cindy-mivo-plugin/issues/166/comments')) {
      return `${JSON.stringify({ id: 1, user: { login: 'praisebuild[bot]' }, body: charterBody })}\n`;
    }
    if (args[2].startsWith('repos/makecindy/cindy/issues/9/comments')) {
      return `${JSON.stringify({ id: 2, user: { login: 'AltHuman' }, body: charterBody })}\n`;
    }
    if (args[2].startsWith('repos/xindong/xdmaker/issues/1/comments')) {
      return `${JSON.stringify({ id: 3, user: { login: 'AltHuman' }, body: charterBody })}\n`;
    }
    throw new Error(`unexpected ${args.join(' ')}`);
  };
  assert.deepEqual(coveredCharterExclusions(), [
    '-user:PraiseZhu',
    '-repo:xindong/mivo-canvas-plugin',
    '-repo:xindong/cindy-mivo-plugin',
  ]);
  const gh = createGhClient({ exec, env: { PATH: process.env.PATH, GH_TOKEN: 'personal' }, getToken });
  let stderrText = '';
  const origWrite = process.stderr.write;
  process.stderr.write = (chunk) => { stderrText += String(chunk); return true; };
  let roots;
  let meta;
  let repoRes;
  try {
    roots = fetchCharterRoots(leadId, { gh, env: {} });
    meta = fetchIssueMeta('makecindy/cindy', [9], { gh, env: {} });
    repoRes = fetchRepo('PraiseZhu/ai-workspace', [1], [], { gh, env: {} });
  } finally {
    process.stderr.write = origWrite;
  }
  assert.deepEqual(roots, [
    { repo: 'xindong/cindy-mivo-plugin', number: 166 },
    { repo: 'makecindy/cindy', number: 9 },
    { repo: 'xindong/xdmaker', number: 1 },
  ]);
  assert.equal(meta.viewer, 'althuman');
  assert.equal(repoRes.viewer, 'althuman');
  const appSearchCalls = calls.filter((c) => c.args[1] === 'graphql' && c.env.GH_APP === 'PraiseBuild');
  assert.equal(appSearchCalls.length, 3);
  for (const call of appSearchCalls) assert.equal(call.args[3].includes('viewer'), false);
  const fallbackLines = stderrText.trim().split('\n').filter((line) => line.includes('personal_fallback'));
  assert.ok(fallbackLines.includes('personal_fallback: makecindy'));
  assert.equal(fallbackLines.filter((line) => line === 'personal_fallback: makecindy').length, 1);
});

test('#192 预审回归：--issue 跳过章程搜索时，App 仓与个人回退仓按任意顺序查询都能拿到真实个人 viewer', () => {
  const win = [{ from: Date.parse('2026-12-13T00:00:00Z'), to: Date.parse('2026-12-13T00:01:00Z') }];
  const getToken = (owner, opts) => {
    if (owner === 'makecindy') {
      const err = new Error(`没有 owner ${owner} 的安装`);
      err.code = 'MISSING_INSTALLATION';
      throw err;
    }
    return `${opts.app}-${owner}-token`;
  };
  const makeExec = () => (bin, args) => {
    const q = args[3];
    if (q.includes('repository(owner: "makecindy"')) {
      return JSON.stringify({ data: { viewer: { login: 'AltHuman' }, repository: { m9: { number: 9, title: 'cindy-issue', state: 'OPEN', createdAt: '2026-12-13T00:00:30Z', author: { login: 'AltHuman' }, parent: null, timelineItems: { nodes: [] } } } } });
    }
    return JSON.stringify({ data: { repository: { m9: { number: 9, title: 'app-issue', state: 'OPEN', createdAt: '2026-12-13T00:00:30Z', author: { login: 'AltHuman' }, parent: null, timelineItems: { nodes: [] } } } } });
  };
  for (const order of [
    ['PraiseZhu/ai-workspace', 'makecindy/cindy'],
    ['makecindy/cindy', 'PraiseZhu/ai-workspace'],
  ]) {
    const gh = createGhClient({ exec: makeExec(), env: { PATH: process.env.PATH }, getToken });
    const origWrite = process.stderr.write;
    process.stderr.write = () => true;
    const meta = new Map();
    const viewers = [];
    try {
      for (const r of order) {
        const res = fetchIssueMeta(r, [9], { gh, env: {} });
        if (res.viewer) viewers.push(res.viewer);
        for (const [n, m] of res.issues) meta.set(`${r.toLowerCase()}#${n}`, m);
      }
    } finally {
      process.stderr.write = origWrite;
    }
    const viewer = resolveBatchViewer(viewers, { gh, env: {} });
    assert.equal(viewer, 'althuman', `order=${order.join(',')}`);
    const claimed = toClaimedParents({
      created: order.map((r) => ({ repo: r, number: 9, windows: win })),
      meta,
      viewer,
    });
    assert.equal(claimed.sessionIssues.length, 2, `order=${order.join(',')}`);
  }
});

test('跨仓进度从查询到链接保留子单、修正单和 PR 各自的仓库', async () => {
  const { fetchParentTrees } = await import('./progress.mjs');
  const node = (nameWithOwner) => ({ number: 7, state: 'CLOSED', title: '修复', repository: { nameWithOwner } });
  const child = { ...node('a/child'), closedByPullRequestsReferences: { nodes: [null, node('b/code')] },
    subIssues: { nodes: [{ ...node('a/fix'), closedByPullRequestsReferences: { nodes: [node('b/fix')] } }] } };
  const parents = fetchParentTrees('a/root', [1], {
    isPersonal: () => false,
    gql(query) {
      assert.equal(query.match(/repository\s*\{\s*nameWithOwner/g)?.length, 4);
      return { data: { repository: { t1: { ...node('a/root'), subIssues: { nodes: [null, {}, child] } } } } };
    },
  });
  const sub = parents[0].subIssues[0];
  assert.equal(sub.nested[0].repo, 'a/fix');
  assert.equal(sub.nested[0].closedBy[0].repo, 'b/fix');
  const fetched = new Map([['b/code', { prs: new Map([[7, {
    number: 7, state: 'MERGED', title: '已取到的修复', url: 'https://github.com/b/code/pull/7',
  }]]) }]]);
  const { sections } = collectParentSections({ parents, sessionPrs: new Map(), fetched, startedKeys: new Set(), waitingNotes: new Map() });
  const md = toMarkdown({ leadTitle: '跨仓', sections, nowMs: 0 });
  assert.ok(md.includes('已取到的修复'), md);
  assert.ok(md.includes('https://github.com/a/child/issues/7'), md);
  assert.ok(md.includes('https://github.com/b/code/pull/7'), md);
});
