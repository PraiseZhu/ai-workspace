import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { inspect, inspectPr } from '../scripts/accept.mjs';
import { collectBuildPendingAccept, isPreMergeEligible } from '../scripts/lib/valves.mjs';
import { scan } from '../scripts/scan.mjs';

const DEVICE_BUILD = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const BUILD_ADDR = `${DEVICE_BUILD}::00000000-0000-4000-8000-000000000001`;
const LEAD_ADDR = `${DEVICE_BUILD}::lead-161`;
const NOW = '2026-12-12T12:00:00Z';
const HEAD = 'a'.repeat(40);

function mkCharter(extra = {}) {
  return {
    schema: 'approve-exec/charter@1',
    merge: { auto_request: true, bases: ['main'] },
    conflict: { same_file: 'serial' },
    prereview: 'feature',
    early_start: false,
    max_parallel: 4,
    manual_test: '用户',
    user_words: '批准执行',
    lead_session: LEAD_ADDR,
    acceptor_session: BUILD_ADDR,
    ...extra,
  };
}

function mkInspectPrGh({ repo, prBase = 'main', prBody = null, prAuthor = 'PraiseZhu', charter }) {
  const rootNum = 100;
  const childNum = 101;
  const prNum = 201;
  const childRef = `${repo}#${childNum}`;
  const body = prBody ?? `任务 issue：${childRef}`;
  const responses = {
    [`repos/${repo}/issues/${rootNum}`]: { number: rootNum, state: 'open', title: '[总] 对齐测试', body: '## 整体验收\n- [ ] SC1 ok。验证：unit\n' },
    [`repos/${repo}/issues/${rootNum}/sub_issues?per_page=100`]: [
      { number: childNum, state: 'open', title: '[子1/1] 子项', body: '## 验收标准\n- [ ] SC1 ok。验证：unit\n', repository_url: `https://api.github.com/repos/${repo}` },
    ],
    [`repos/${repo}/issues/${rootNum}/comments?per_page=100&page=1`]: charter
      ? [{ id: 1, user: { login: 'PraiseZhu' }, body: `批准执行章程：2026-12-12\n\n<!-- approve-exec:charter v1 ${JSON.stringify(charter)} -->` }]
      : [],
    [`repos/${repo}/issues/${childNum}/comments?per_page=100&page=1`]: [],
    [`repos/${repo}/pulls/${prNum}`]: {
      number: prNum,
      state: 'open',
      draft: false,
      merged_at: null,
      user: { login: prAuthor },
      base: { ref: prBase },
      head: { sha: HEAD, ref: 'feat/test' },
      body,
      mergeable: true,
      mergeable_state: 'clean',
      labels: [],
      html_url: `https://github.com/${repo}/pull/${prNum}`,
    },
    [`repos/${repo}/branches/${prBase}/protection/required_status_checks`]: { contexts: [] },
    [`repos/${repo}/commits/${HEAD}/check-runs?per_page=100&page=1`]: { total_count: 0, check_runs: [] },
    [`repos/${repo}/commits/${HEAD}/check-runs?check_name=local-review&filter=all&per_page=100&page=1`]: { total_count: 0, check_runs: [] },
    [`repos/${repo}/commits/${HEAD}/status`]: { state: 'success', total_count: 0, statuses: [] },
    [`repos/${repo}/issues/${prNum}/events?per_page=100&page=1`]: [],
    [`repos/${repo}/activity?ref=refs%2Fheads%2Ffeat%2Ftest&per_page=100`]: [{ after: HEAD, timestamp: NOW }],
  };
  return (args) => {
    assert.equal(args[0], 'api');
    const path = args[1];
    assert.ok(Object.hasOwn(responses, path), `unexpected GET ${path}`);
    return structuredClone(responses[path]);
  };
}

test('#161 SC2 isPreMergeEligible 与 accept.mjs 的 preMergeScope.eligible 在 4 种核心场景及边界输入上逐一相同，且阀门⑥不计入子 PR', () => {
  const cases = [
    {
      label: 'BUILD run 的 xindong/xdmaker PR',
      repo: 'xindong/xdmaker',
      pr: { base: { ref: 'main' }, body: '任务 issue：xindong/xdmaker#101', user: { login: 'PraiseZhu' } },
      charter: mkCharter(),
      expected: true,
    },
    {
      label: 'BUILD run 且章程没开 auto_request 的 PraiseZhu PR',
      repo: 'PraiseZhu/project-skills',
      pr: { base: { ref: 'main' }, body: '任务 issue：PraiseZhu/project-skills#101', user: { login: 'PraiseZhu' } },
      charter: mkCharter({ merge: { auto_request: false, bases: ['main'] } }),
      expected: true,
    },
    {
      label: 'BUILD run 且章程开了 auto_request 的 PraiseZhu PR',
      repo: 'PraiseZhu/project-skills',
      pr: { base: { ref: 'main' }, body: '任务 issue：PraiseZhu/project-skills#101', user: { login: 'PraiseZhu' } },
      charter: mkCharter({ merge: { auto_request: true, bases: ['main'] } }),
      expected: false,
    },
    {
      label: '写了「合并顺序」由伙伴自动接单的 Mivo PR',
      repo: 'xindong/cindy-mivo-plugin',
      pr: { base: { ref: 'main' }, body: '任务 issue：xindong/cindy-mivo-plugin#101\n合并顺序：无', user: { login: 'PraiseZhu' } },
      charter: mkCharter(),
      expected: false,
    },
    // 边界回归：base 不在 merge.bases 的 PraiseZhu PR、xindong/mivo-canvas、非 BUILD run 的排除仓
    {
      label: 'BUILD run 且 base 不在 merge.bases 的 PraiseZhu PR',
      repo: 'PraiseZhu/project-skills',
      pr: { base: { ref: 'release' }, body: '任务 issue：PraiseZhu/project-skills#101', user: { login: 'PraiseZhu' } },
      charter: mkCharter({ merge: { auto_request: true, bases: ['main'] } }),
      expected: true,
    },
    {
      label: 'BUILD run 的 xindong/mivo-canvas PR',
      repo: 'xindong/mivo-canvas',
      pr: { base: { ref: 'main' }, body: '任务 issue：xindong/mivo-canvas#101', user: { login: 'PraiseZhu' } },
      charter: mkCharter(),
      expected: true,
    },
    {
      label: '非 BUILD run（无 acceptor_session）的 xindong/xdmaker PR',
      repo: 'xindong/xdmaker',
      pr: { base: { ref: 'main' }, body: '任务 issue：xindong/xdmaker#101', user: { login: 'PraiseZhu' } },
      charter: (() => { const c = mkCharter(); delete c.acceptor_session; return c; })(),
      expected: false,
    },
  ];

  for (const c of cases) {
    const valveResult = isPreMergeEligible(c.repo, 201, c.pr, c.charter);
    const acceptResult = inspectPr(
      mkInspectPrGh({ repo: c.repo, prBase: c.pr.base.ref, prBody: c.pr.body, prAuthor: c.pr.user.login, charter: c.charter }),
      `${c.repo}#100`,
      `${c.repo}#201`,
    ).premerge_scope.eligible;
    assert.equal(valveResult, c.expected, `isPreMergeEligible 不符：${c.label}`);
    assert.equal(valveResult, acceptResult, `与 accept.mjs preMergeScope.eligible 不一致：${c.label}`);
  }

  // 端到端验证 collectBuildPendingAccept 传入 root.charter 后计入 xindong/xdmaker 与 auto_request=false 的 PraiseZhu PR，不计 auto_request=true 的 PraiseZhu PR
  const readyEvent = (ref, prNum) => ({
    id: 10,
    user: { login: 'PraiseZhu' },
    body: `批准执行已转正式 ${ref} PR #${prNum}\n<!-- approve-exec:event v1 {"type":"ready","ref":"${ref}","pr":${prNum},"head":"${HEAD}","at":"${NOW}"} -->`,
  });
  const fixtures = {
    'api repos/xindong/xdmaker/issues/10': { number: 10, state: 'open', title: 'xdmaker 独立项', body: '## 验收标准\n- [ ] SC1。验证：unit\n' },
    'api repos/xindong/xdmaker/issues/10/sub_issues?per_page=100': [],
    'api repos/xindong/xdmaker/issues/10/comments?per_page=100&page=1': [readyEvent('xindong/xdmaker#10', 51)],
    'api repos/xindong/xdmaker/pulls?state=open&per_page=100&page=1': [
      { number: 51, draft: false, base: { ref: 'main' }, head: { sha: HEAD }, user: { login: 'PraiseZhu' }, body: '任务 issue：xindong/xdmaker#10' },
    ],
    'api repos/xindong/xdmaker/issues/51/comments?per_page=100&page=1': [],

    'api repos/PraiseZhu/project-skills/issues/20': { number: 20, state: 'open', title: '手合 PraiseZhu 项', body: '## 验收标准\n- [ ] SC1。验证：unit\n' },
    'api repos/PraiseZhu/project-skills/issues/20/sub_issues?per_page=100': [],
    'api repos/PraiseZhu/project-skills/issues/20/comments?per_page=100&page=1': [readyEvent('PraiseZhu/project-skills#20', 61)],
    'api repos/PraiseZhu/project-skills/issues/21': { number: 21, state: 'open', title: '自合 PraiseZhu 项', body: '## 验收标准\n- [ ] SC1。验证：unit\n' },
    'api repos/PraiseZhu/project-skills/issues/21/sub_issues?per_page=100': [],
    'api repos/PraiseZhu/project-skills/issues/21/comments?per_page=100&page=1': [readyEvent('PraiseZhu/project-skills#21', 62)],
    'api repos/PraiseZhu/project-skills/pulls?state=open&per_page=100&page=1': [
      { number: 61, draft: false, base: { ref: 'main' }, head: { sha: HEAD }, user: { login: 'PraiseZhu' }, body: '任务 issue：PraiseZhu/project-skills#20' },
      { number: 62, draft: false, base: { ref: 'main' }, head: { sha: HEAD }, user: { login: 'PraiseZhu' }, body: '任务 issue：PraiseZhu/project-skills#21' },
    ],
    'api repos/PraiseZhu/project-skills/issues/61/comments?per_page=100&page=1': [],
    'api repos/PraiseZhu/project-skills/issues/62/comments?per_page=100&page=1': [],
  };
  const gh = (args) => {
    const key = args.join(' ');
    if (!(key in fixtures)) throw new Error(`unexpected gh call: ${key}`);
    return fixtures[key];
  };
  const snap = collectBuildPendingAccept({
    ghForOwner: () => gh,
    activeRoots: [
      { ref: 'xindong/xdmaker#10', charter: mkCharter() },
      { ref: 'PraiseZhu/project-skills#20', charter: mkCharter({ merge: { auto_request: false, bases: ['main'] } }) },
      { ref: 'PraiseZhu/project-skills#21', charter: mkCharter({ merge: { auto_request: true, bases: ['main'] } }) },
    ],
  });
  assert.equal(snap.ok, true);
  assert.deepEqual(snap.pendingPremergePrs, []);
  assert.equal(snap.count, 0);
});

test('#163 direct 章程下阀门⑥不计入合并前验收子 PR', () => {
  const direct = mkCharter({ mode: 'direct' });
  for (const repo of ['PraiseZhu/project-skills', 'xindong/cindy-mivo-plugin', 'xindong/example']) {
    assert.equal(isPreMergeEligible(repo, 201, { base: { ref: 'main' }, body: '合并顺序：无' }, direct), true, repo);
  }
});

test('#163 direct 最新 prereview 失败时阀门⑥与 accept.mjs 同步拒绝旧的通过记录', () => {
  const direct = mkCharter({ mode: 'direct' });
  const pass = (id, note, at) => ({
    id,
    user: { login: 'PraiseZhu' },
    created_at: at,
    body: `批准执行预审 PraiseZhu/project-skills#10 PR #51（head ${HEAD}）\n${note}\n<!-- approve-exec:event v1 ${JSON.stringify({
      type: 'prereview', ref: 'PraiseZhu/project-skills#10', pr: 51, head: HEAD, at, note,
    })} -->`,
  });
  const fixtures = {
    'api repos/PraiseZhu/project-skills/issues/10': { number: 10, state: 'open', title: '独立项', body: '## 验收标准\n- [ ] SC1。验证：unit\n' },
    'api repos/PraiseZhu/project-skills/issues/10/sub_issues?per_page=100': [],
    'api repos/PraiseZhu/project-skills/issues/10/comments?per_page=100&page=1': [
      pass(1, '审查通过；e2e 通过', '2026-12-12T12:00:00Z'),
      pass(2, '审查失败；e2e 失败', '2026-12-12T12:05:00Z'),
    ],
    'api repos/PraiseZhu/project-skills/pulls?state=open&per_page=100&page=1': [
      { number: 51, draft: false, base: { ref: 'main' }, head: { sha: HEAD }, user: { login: 'PraiseZhu' }, body: '任务 issue：PraiseZhu/project-skills#10' },
    ],
    'api repos/PraiseZhu/project-skills/issues/51/comments?per_page=100&page=1': [],
  };
  const gh = (args) => {
    const key = args.join(' ');
    assert.ok(Object.hasOwn(fixtures, key), `unexpected GET ${key}`);
    return structuredClone(fixtures[key]);
  };
  gh.__login = 'PraiseZhu';
  const snap = collectBuildPendingAccept({
    ghForOwner: () => gh,
    activeRoots: [{ ref: 'PraiseZhu/project-skills#10', charter: direct }],
  });
  assert.equal(snap.ok, true);
  assert.deepEqual(snap.pendingPremergePrs, []);
  assert.equal(snap.count, 0);
});

test('#161 SC3 scan：BUILD 开出的独立 issue（含开着与 Closes 自动关闭）进候选；无章程/无 acceptor_session/未交接/PR未合/已验收均不进；[总] issue 行为不变', () => {
  const repo = 'PraiseZhu/project-skills';
  const repoUrl = `https://api.github.com/repos/${repo}`;
  const buildCharterComment = (id) => ({
    id,
    user: { login: 'praisebuild[bot]' },
    created_at: '2026-12-11T10:00:00Z',
    body: `批准执行章程：2026-12-11\n\n<!-- approve-exec:charter v1 ${JSON.stringify(mkCharter())} -->`,
  });
  const nonBuildCharterComment = (id) => {
    const c = mkCharter();
    delete c.acceptor_session;
    return {
      id,
      user: { login: 'PraiseZhu' },
      created_at: '2026-12-11T10:00:00Z',
      body: `批准执行章程：2026-12-11\n\n<!-- approve-exec:charter v1 ${JSON.stringify(c)} -->`,
    };
  };
  const handoffComment = (id, createdAt = '2026-12-11T12:00:00Z') => ({
    id,
    user: { login: 'praisebuild[bot]' },
    created_at: createdAt,
    body: '[批准执行] 交接验收 · 第 1 次\n\n已合入 PR',
  });
  const mkBody = (checked = false) => `> 独立 issue · 执行类型 逻辑\n\n## 验收标准\n- [${checked ? 'x' : ' '}] SC1 完成。验证：unit\n`;

  const issues = new Map([
    // #201：开着的 BUILD 独立 issue，PR 已合并，有交接，未验收 → 进候选
    [201, {
      item: { number: 201, title: '开着的 BUILD 独立 issue', user: { login: 'PraiseZhu' }, state: 'open', comments: 2, body: mkBody(false), repository_url: repoUrl, sub_issues_summary: { total: 0, completed: 0 } },
      subIssues: [],
      comments: [buildCharterComment(1), handoffComment(2)],
      pr: { number: 301, state: 'closed', merged_at: '2026-12-11T11:50:00Z', head: { sha: HEAD }, html_url: `https://github.com/${repo}/pull/301`, body: `任务 issue：${repo}#201` },
    }],
    // #202：被 Closes 自动关闭且 lead 已全勾 SC [x]、有交接、无 BUILD 验收的 BUILD 独立 issue → 进候选（P1 回归：不得因全勾 SC 漏扫）
    [202, {
      item: { number: 202, title: 'Closes 自动关闭且全勾 SC 的 BUILD 独立 issue', user: { login: 'PraiseZhu' }, state: 'closed', state_reason: 'completed', comments: 2, body: mkBody(true), repository_url: repoUrl, sub_issues_summary: { total: 0, completed: 0 } },
      subIssues: [],
      comments: [buildCharterComment(1), handoffComment(2)],
      pr: { number: 302, state: 'closed', merged_at: '2026-12-11T11:50:00Z', head: { sha: HEAD }, html_url: `https://github.com/${repo}/pull/302`, body: `任务 issue：${repo}#202\nCloses ${repo}#202` },
    }],
    // #203：没有章程的普通 issue → 不进候选
    [203, {
      item: { number: 203, title: '无章程普通 issue', user: { login: 'PraiseZhu' }, state: 'open', comments: 1, body: mkBody(false), repository_url: repoUrl, sub_issues_summary: { total: 0, completed: 0 } },
      subIssues: [],
      comments: [handoffComment(2)],
      pr: { number: 303, state: 'closed', merged_at: '2026-12-11T11:50:00Z', head: { sha: HEAD }, html_url: `https://github.com/${repo}/pull/303`, body: `任务 issue：${repo}#203` },
    }],
    // #204：有章程但无 acceptor_session（非 BUILD） → 不进候选
    [204, {
      item: { number: 204, title: '非 BUILD 章程独立 issue', user: { login: 'PraiseZhu' }, state: 'open', comments: 2, body: mkBody(false), repository_url: repoUrl, sub_issues_summary: { total: 0, completed: 0 } },
      subIssues: [],
      comments: [nonBuildCharterComment(1), handoffComment(2)],
      pr: { number: 304, state: 'closed', merged_at: '2026-12-11T11:50:00Z', head: { sha: HEAD }, html_url: `https://github.com/${repo}/pull/304`, body: `任务 issue：${repo}#204` },
    }],
    // #205：BUILD 独立 issue 但关联 PR 仍开着（未合并）→ 不进候选
    [205, {
      item: { number: 205, title: 'PR 未合并的 BUILD 独立 issue', user: { login: 'PraiseZhu' }, state: 'open', comments: 2, body: mkBody(false), repository_url: repoUrl, sub_issues_summary: { total: 0, completed: 0 } },
      subIssues: [],
      comments: [buildCharterComment(1), handoffComment(2)],
      pr: { number: 305, state: 'open', merged_at: null, head: { sha: HEAD }, html_url: `https://github.com/${repo}/pull/305`, body: `任务 issue：${repo}#205` },
    }],
    // #206：BUILD 独立 issue 但没有交接评论 → 不进候选
    [206, {
      item: { number: 206, title: '未交接的 BUILD 独立 issue', user: { login: 'PraiseZhu' }, state: 'open', comments: 1, body: mkBody(false), repository_url: repoUrl, sub_issues_summary: { total: 0, completed: 0 } },
      subIssues: [],
      comments: [buildCharterComment(1)],
      pr: { number: 306, state: 'closed', merged_at: '2026-12-11T11:50:00Z', head: { sha: HEAD }, html_url: `https://github.com/${repo}/pull/306`, body: `任务 issue：${repo}#206` },
    }],
    // #207：已由 praisebuild[bot] 通过验收的关闭独立 issue → 不进候选，且不发起多余 readRoot
    [207, {
      item: { number: 207, title: '已通过验收的关闭独立 issue', user: { login: 'PraiseZhu' }, state: 'closed', state_reason: 'completed', comments: 3, body: mkBody(true), repository_url: repoUrl, sub_issues_summary: { total: 0, completed: 0 } },
      subIssues: [],
      comments: [
        buildCharterComment(1),
        handoffComment(2),
        { id: 3, user: { login: 'praisebuild[bot]' }, created_at: '2026-12-11T13:00:00Z', body: '[BUILD] 总 issue 验收 · 第 1 次：通过\n- SC1 通过：ok\n\n<!-- build-accept v1 ' + '0'.repeat(64) + ' ' + '1'.repeat(64) + ' -->' },
      ],
      pr: { number: 307, state: 'closed', merged_at: '2026-12-11T11:50:00Z', head: { sha: HEAD }, html_url: `https://github.com/${repo}/pull/307`, body: `任务 issue：${repo}#207` },
    }],
    // #208：历史手工验收（受信任作者在交接之后发 [BUILD] 验收 · 第 1 次：通过）的已关闭独立 issue → 不进候选，且不发起多余 readRoot
    [208, {
      item: { number: 208, title: '历史手工通过已关闭独立 issue', user: { login: 'PraiseZhu' }, state: 'closed', state_reason: 'completed', comments: 3, body: mkBody(true), repository_url: repoUrl, sub_issues_summary: { total: 0, completed: 0 } },
      subIssues: [],
      comments: [
        buildCharterComment(1),
        handoffComment(2),
        { id: 3, user: { login: 'PraiseZhu' }, created_at: '2026-12-11T13:00:00Z', body: '[BUILD] 验收 · 第 1 次：通过' },
      ],
      pr: { number: 308, state: 'closed', merged_at: '2026-12-11T11:50:00Z', head: { sha: HEAD }, html_url: `https://github.com/${repo}/pull/308`, body: `任务 issue：${repo}#208` },
    }],
    // #209：原有 [总] issue 行为不变（全关子项、未验收）→ 进候选
    [209, {
      item: { number: 209, title: '[总] 现有总 issue 行为不变', user: { login: 'PraiseZhu' }, state: 'open', comments: 0, body: '## 整体验收\n- [ ] SC1 ok。验证：unit\n', repository_url: repoUrl, sub_issues_summary: { total: 1, completed: 1 } },
      subIssues: [{ number: 210, state: 'closed', body: '', repository_url: repoUrl }],
      // #178 起 [总] issue 只在有比最新验收更新的交接时提醒。
      comments: [handoffComment(2)],
      pr: null,
    }],
  ]);

  const calledPaths = [];
  const searchQueries = [];
  const clientFor = (owner) => {
    assert.equal(owner, 'PraiseZhu');
    return ([method, path]) => {
      assert.equal(method, 'api');
      calledPaths.push(path);
      if (path.startsWith('search/issues?')) {
        const q = decodeURIComponent(path);
        searchQueries.push(q);
        const list = [...issues.values()];
        const filtered = q.includes('in:comments')
          ? list.filter((e) => !/^\[总\]/.test(e.item.title) && e.comments.some((c) => c.body.includes('[批准执行] 交接验收'))).map((e) => e.item)
          : list.filter((e) => e.item.state === 'open').map((e) => e.item);
        return { items: structuredClone(filtered), total_count: filtered.length, incomplete_results: false };
      }
      const prMatch = /^repos\/PraiseZhu\/project-skills\/pulls\/(\d+)$/.exec(path);
      if (prMatch) {
        const entry = [...issues.values()].find((e) => e.pr?.number === Number(prMatch[1]));
        assert.ok(entry, `unexpected PR ${path}`);
        return structuredClone(entry.pr);
      }
      const timelineMatch = /^repos\/PraiseZhu\/project-skills\/issues\/(\d+)\/timeline\?/.exec(path);
      if (timelineMatch) {
        const entry = issues.get(Number(timelineMatch[1]));
        if (!entry?.pr) return [];
        return [{
          event: 'cross-referenced',
          source: { issue: { body: entry.pr.body, pull_request: { url: `https://api.github.com/repos/${repo}/pulls/${entry.pr.number}` } } },
        }];
      }
      const numMatch = /^repos\/PraiseZhu\/project-skills\/issues\/(\d+)/.exec(path);
      assert.ok(numMatch, `unexpected path ${path}`);
      const entry = issues.get(Number(numMatch[1]));
      if (path.endsWith('/sub_issues?per_page=100')) return structuredClone(entry.subIssues);
      if (path.includes('/comments?')) return structuredClone(entry.comments);
      return structuredClone(entry.item);
    };
  };

  const result = scan(clientFor, { now: Date.parse(NOW), owners: ['PraiseZhu'] });
  assert.deepEqual(result, [
    { root: `${repo}#209`, message: `[BUILD] 存量扫描待验收 ${repo}#209` },
    { root: `${repo}#201`, message: `[BUILD] 存量扫描待验收 ${repo}#201` },
    { root: `${repo}#202`, message: `[BUILD] 存量扫描待验收 ${repo}#202` },
  ]);
  // P2-2 回归：独立 issue 搜索带 -label:总issue 与 in:comments，且已通过的闭单 #207/#208 不发起多余 readRoot / sub_issues
  assert.ok(searchQueries.some((q) => q.includes('-label:总issue') && q.includes('in:comments "[批准执行] 交接验收"')));
  assert.equal(calledPaths.some((p) => p === `repos/${repo}/issues/207` || p === `repos/${repo}/issues/207/sub_issues?per_page=100`), false);
  assert.equal(calledPaths.some((p) => p === `repos/${repo}/issues/208` || p === `repos/${repo}/issues/208/sub_issues?per_page=100`), false);

  // 独立 issue revision 去重：待人工手测且 > 24h 但 revision 未变时跳过，与 accept.mjs 的 inspect().revision 完全一致
  const openStandalone = structuredClone(issues.get(201));
  const revGh = ([, path]) => {
    if (path.startsWith('search/issues?')) return { items: [], total_count: 0, incomplete_results: false };
    if (path === `repos/${repo}/issues/201`) return structuredClone(openStandalone.item);
    if (path === `repos/${repo}/issues/201/sub_issues?per_page=100`) return [];
    if (path === `repos/${repo}/issues/201/comments?per_page=100&page=1`) return structuredClone(openStandalone.comments);
    if (path === `repos/${repo}/issues/201/timeline?per_page=100&page=1`) {
      return [{ event: 'cross-referenced', source: { issue: { body: openStandalone.pr.body, pull_request: { url: `https://api.github.com/repos/${repo}/pulls/301` } } } }];
    }
    if (path === `repos/${repo}/pulls/301`) return structuredClone(openStandalone.pr);
    throw new Error(`unexpected ${path}`);
  };
  const rev = inspect(revGh, `${repo}#201`).revision;
  openStandalone.comments.push({
    id: 3,
    user: { login: 'praisebuild[bot]' },
    created_at: '2026-12-10T00:00:00Z',
    body: `[BUILD] 总 issue 验收 · 第 1 次：待人工手测\n- SC1 人工手测：等手测\n\n<!-- build-accept v1 ${rev} ${'c'.repeat(64)} -->`,
  });
  const deduped = scan(() => ([, path]) => {
    if (path.startsWith('search/issues?')) {
      const q = decodeURIComponent(path);
      return q.includes('in:comments')
        ? { items: [structuredClone(openStandalone.item)], total_count: 1, incomplete_results: false }
        : { items: [], total_count: 0, incomplete_results: false };
    }
    return revGh(['api', path]);
  }, { now: Date.parse(NOW), owners: ['PraiseZhu'] });
  assert.deepEqual(deduped, []);

  // P2-1a 回归：存在历史已验收闭单（#207）时，全部真正待检查的 [总] issue 失败仍须抛错，不得被历史闭单吞掉告警
  assert.throws(
    () => scan(() => ([, path]) => {
      if (path.startsWith('search/issues?')) {
        const q = decodeURIComponent(path);
        if (q.includes('in:comments')) {
          return { items: [structuredClone(issues.get(207).item)], total_count: 1, incomplete_results: false };
        }
        return {
          items: [
            { number: 501, title: '[总] 失败总单 A', user: { login: 'PraiseZhu' }, state: 'open', repository_url: repoUrl, sub_issues_summary: { total: 1, completed: 1 } },
            { number: 502, title: '[总] 失败总单 B', user: { login: 'PraiseZhu' }, state: 'open', repository_url: repoUrl, sub_issues_summary: { total: 1, completed: 1 } },
          ],
          total_count: 2,
          incomplete_results: false,
        };
      }
      if (path === `repos/${repo}/issues/207/comments?per_page=100&page=1`) return structuredClone(issues.get(207).comments);
      throw new Error(`HTTP 503 on ${path}`);
    }, { now: Date.parse(NOW), owners: ['PraiseZhu'] }),
    /全部 2 个待检查总 issue 读取失败/,
  );

  // P2-1b / P2-2 回归：空闲态存在带评论的普通 open 非 [总] issue 时，不得对其发起任何单条读取（更不会因它失败而崩溃）
  const idleEmpty = scan(() => ([, path]) => {
    if (path.startsWith('search/issues?')) {
      const q = decodeURIComponent(path);
      if (q.includes('in:comments')) return { items: [], total_count: 0, incomplete_results: false };
      return {
        items: [
          { number: 976, title: '看门狗状态 issue', user: { login: 'PraiseZhu' }, state: 'open', comments: 50, body: '普通状态', repository_url: repoUrl, sub_issues_summary: { total: 0, completed: 0 } },
        ],
        total_count: 1,
        incomplete_results: false,
      };
    }
    throw new Error(`不应发起单条读取: ${path}`);
  }, { now: Date.parse(NOW), owners: ['PraiseZhu'] });
  assert.deepEqual(idleEmpty, []);
});

test('#161 SC4 approve-exec SKILL.md 与 build-accept README.md 写明新字段及存量扫描覆盖独立 issue', () => {
  const approveSkill = readFileSync(new URL('../../approve-exec/SKILL.md', import.meta.url), 'utf8');
  assert.match(approveSkill, /lead_session/);
  assert.match(approveSkill, /pr-merge/);
  assert.match(approveSkill, /xindong/);
  assert.match(approveSkill, /Mivo/);

  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const scanIdx = readme.indexOf('## 扫描存量');
  const boardIdx = readme.indexOf('## 看板同步', scanIdx);
  assert.ok(scanIdx >= 0 && boardIdx > scanIdx);
  const scanSection = readme.slice(scanIdx, boardIdx);
  assert.match(scanSection, /独立 issue/);
  assert.match(scanSection, /acceptor_session/);
});
