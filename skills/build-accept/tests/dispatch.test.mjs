import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import {
  DEDUPE_WINDOW_MS,
  DEFAULT_READ_CONCURRENCY,
  DISPATCH_USAGE,
  EXCLUSION_POLICY,
  MAX_READ_CONCURRENCY,
  planReadFailures,
  STANDING_AUTHORIZATION_TEXT,
  createCachedGhFactory,
  defaultGhFactory,
  formatDispatchMessage,
  formatDispatchSummary,
  formatNeedsFormatMessage,
  formatNeedsFormatReason,
  formatNeedsUiMockupMessage,
  formatNeedsUiMockupReason,
  isCacheableGhRead,
  markDispatched,
  markNeedsFormat,
  markNeedsUiMockup,
  planDispatch,
  readDispatchState,
  resolveReadConcurrency,
  runDispatch,
  runDispatchAsync,
  runDispatchCli,
  selectCandidates,
  sortCandidates,
  stateFilePath,
} from '../scripts/dispatch.mjs';
import { ghAuthors } from '../../approve-exec/scripts/lib/github.mjs';
import { BUILD_DISPATCH_FOOTER } from '../../approve-exec/scripts/lib/build-dispatch-footer.mjs';
import {
  checkBuildPendingAcceptValve,
  checkGithubRateLimitValve,
  checkMachineHeadroomValve,
  checkPraiseCloudSessionsValve,
  checkRepoMergeQueueValve,
} from '../scripts/lib/valves.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SKILL_MD_PATH = join(HERE, '..', 'SKILL.md');
const README_MD_PATH = join(HERE, '..', 'README.md');
const DISPATCH_RUN_PY = join(HERE, '..', 'scripts', 'dispatch-run.py');

function makeTempDir(prefix = 'dispatch-test-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeBoardItem(overrides = {}) {
  return {
    itemId: 'PVTI_1',
    url: 'https://github.com/PraiseZhu/ai-workspace/issues/500',
    title: '[总] 示例功能',
    state: 'OPEN',
    createdAt: '2026-12-10T08:00:00Z',
    updatedAt: '2026-12-11T08:00:00Z',
    author: 'PraiseZhu',
    assignees: [],
    labels: ['总issue'],
    kind: '总issue',
    status: 'Todo',
    group: 'grp-praise',
    groupName: 'Praise Issue',
    prs: '',
    priority: 'P1',
    acceptance: null,
    verdict: '',
    ...overrides,
  };
}

function allGlobalValvesOpen() {
  return [
    checkPraiseCloudSessionsValve({ ok: true, count: 10 }),
    checkMachineHeadroomValve({
      ok: true,
      m3max: { ok: true, freeMemPercent: 30, load1m: 5 },
      m4pro: { ok: true, freeMemPercent: 70 },
    }),
    checkBuildPendingAcceptValve({ ok: true, count: 1 }),
    checkGithubRateLimitValve({ ok: true, limit: 5000, remaining: 4500 }),
  ];
}

test('SC1: 候选条件逐条生效，每个排除条件均有对应反例', () => {
  const now = Date.parse('2026-12-11T12:00:00Z');
  const items = [
    // 正例 1：总 issue，PraiseZhu 仓，无指派人，P1
    makeBoardItem({
      url: 'https://github.com/PraiseZhu/ai-workspace/issues/101',
      title: '[总] 合法总 issue',
      priority: 'P1',
    }),
    // 正例 2：独立 issue，xindong/cindy-mivo-plugin，指派含 PraiseZhu，P2
    makeBoardItem({
      url: 'https://github.com/xindong/cindy-mivo-plugin/issues/102',
      title: '独立小需求',
      kind: null,
      labels: [],
      assignees: ['PraiseZhu', 'teammate'],
      priority: 'P2',
    }),
    // 正例 3：超过 24 小时的历史派单记录可重新入选
    makeBoardItem({
      url: 'https://github.com/PraiseZhu/vigil/issues/103',
      title: '[总] 25 小时前派过但未建章程',
      priority: 'P0',
    }),
    // 反例 1：非本人建
    makeBoardItem({
      url: 'https://github.com/PraiseZhu/ai-workspace/issues/201',
      author: 'other-user',
    }),
    // 反例 2：已关闭
    makeBoardItem({
      url: 'https://github.com/PraiseZhu/ai-workspace/issues/202',
      state: 'CLOSED',
    }),
    // 反例 3：子 issue
    makeBoardItem({
      url: 'https://github.com/PraiseZhu/ai-workspace/issues/203',
      title: '[子1/2] 子任务',
      kind: '子issue',
      labels: ['子issue'],
    }),
    // 反例 4a：非法优先级 P4
    makeBoardItem({
      url: 'https://github.com/PraiseZhu/ai-workspace/issues/204',
      priority: 'P4',
    }),
    // 反例 4b：优先级为空
    makeBoardItem({
      url: 'https://github.com/PraiseZhu/ai-workspace/issues/205',
      priority: null,
    }),
    // 反例 5：挂有 hold 标签
    makeBoardItem({
      url: 'https://github.com/PraiseZhu/ai-workspace/issues/206',
      labels: ['总issue', 'hold'],
    }),
    // 反例 6：指派给他人且不含 PraiseZhu
    makeBoardItem({
      url: 'https://github.com/PraiseZhu/ai-workspace/issues/207',
      assignees: ['teammate'],
    }),
    // 反例 7：已有批准执行章程
    makeBoardItem({
      url: 'https://github.com/PraiseZhu/ai-workspace/issues/208',
    }),
    // 反例 8a：batch.mjs status 含 invalid 项
    makeBoardItem({
      url: 'https://github.com/PraiseZhu/ai-workspace/issues/209',
    }),
    // 反例 8b：batch.mjs status 抛错（如总 issue 无子 issue）
    makeBoardItem({
      url: 'https://github.com/PraiseZhu/ai-workspace/issues/210',
    }),
    // 反例 9a：排除仓 xindong/mivo-canvas-plugin
    makeBoardItem({
      url: 'https://github.com/xindong/mivo-canvas-plugin/issues/211',
    }),
    // 反例 9b：排除仓 makecindy/cindy
    makeBoardItem({
      url: 'https://github.com/makecindy/cindy/issues/212',
    }),
    // 反例 9c：非 PraiseZhu/xindong 组织仓
    makeBoardItem({
      url: 'https://github.com/other-org/repo/issues/213',
    }),
    // 反例 10：24 小时内已派单
    makeBoardItem({
      url: 'https://github.com/PraiseZhu/ai-workspace/issues/214',
    }),
  ];

  const { candidates, excluded, activeRoots } = selectCandidates(items, {
    now,
    dispatchedCache: {
      'PraiseZhu/ai-workspace#214': now - 2 * 3600_000,
      'PraiseZhu/vigil#103': now - (DEDUPE_WINDOW_MS + 60_000),
    },
    readCharter: (ref) => ({
      ok: true,
      root: ref,
      charter: ref === 'PraiseZhu/ai-workspace#208' ? { schema: 'approve-exec/charter@1' } : null,
    }),
    readBatchStatus: (ref) => {
      if (ref === 'PraiseZhu/ai-workspace#209') {
        return { ok: true, items: [{ ref: 'PraiseZhu/ai-workspace#999', state: 'invalid', reason: '缺少验收标准' }] };
      }
      if (ref === 'PraiseZhu/ai-workspace#210') {
        throw new Error('总 issue 没有挂子 issue');
      }
      return { ok: true, items: [{ ref, state: 'dispatchable' }] };
    },
  });

  assert.deepEqual(
    candidates.map((c) => c.ref),
    ['PraiseZhu/ai-workspace#101', 'xindong/cindy-mivo-plugin#102', 'PraiseZhu/vigil#103'],
  );
  assert.deepEqual(activeRoots.map((r) => r.ref), ['PraiseZhu/ai-workspace#208']);

  const reasonByRef = Object.fromEntries(excluded.map((e) => [e.ref, e.reason]));
  assert.equal(reasonByRef['PraiseZhu/ai-workspace#201'], 'not_owner_author');
  assert.equal(reasonByRef['PraiseZhu/ai-workspace#202'], 'not_open');
  assert.equal(reasonByRef['PraiseZhu/ai-workspace#203'], 'child_issue');
  assert.equal(reasonByRef['PraiseZhu/ai-workspace#204'], 'priority_excluded');
  assert.equal(reasonByRef['PraiseZhu/ai-workspace#205'], 'priority_excluded');
  assert.equal(reasonByRef['PraiseZhu/ai-workspace#206'], 'hold_label');
  assert.equal(reasonByRef['PraiseZhu/ai-workspace#207'], 'assigned_to_others');
  assert.equal(reasonByRef['PraiseZhu/ai-workspace#208'], 'has_charter');
  assert.equal(reasonByRef['PraiseZhu/ai-workspace#209'], 'batch_status_invalid');
  assert.equal(reasonByRef['PraiseZhu/ai-workspace#210'], 'batch_status_failed');
  assert.equal(reasonByRef['xindong/mivo-canvas-plugin#211'], 'repo_excluded');
  assert.equal(reasonByRef['makecindy/cindy#212'], 'repo_excluded');
  assert.equal(reasonByRef['other-org/repo#213'], 'repo_excluded');
  assert.equal(reasonByRef['PraiseZhu/ai-workspace#214'], 'recently_dispatched');
});

test('SC2: 阀门全开、候选 5 个时同轮输出全部 5 条批准执行，常设授权原话逐字一致', () => {
  const skillDoc = readFileSync(SKILL_MD_PATH, 'utf8');
  assert.ok(
    skillDoc.includes(`> ${STANDING_AUTHORIZATION_TEXT}`),
    'STANDING_AUTHORIZATION_TEXT 必须与 skills/build-accept/SKILL.md 的常设授权原话逐字一致',
  );

  const candidates = [1, 2, 3, 4, 5].map((i) => ({
    ref: `PraiseZhu/repo-${i}#${i}`,
    repo: `PraiseZhu/repo-${i}`,
    title: `[总] 任务 ${i}`,
    priority: 'P1',
    createdAt: `2026-12-10T0${i}:00:00Z`,
    scopesByRepo: { [`praisezhu/repo-${i}`]: [`src/mod-${i}.mjs`] },
    dependencies: [],
  }));
  const repoValves = Object.fromEntries(
    candidates.map((c) => [c.repo.toLowerCase(), checkRepoMergeQueueValve({ ok: true, repo: c.repo, openNonDraftToMainCount: 2 })]),
  );

  const plan = planDispatch({
    candidates,
    activeRoots: [],
    globalValves: allGlobalValvesOpen(),
    repoValves,
  });

  assert.equal(plan.toDispatch.length, 5);
  assert.equal(plan.queued.length, 0);
  for (const item of plan.toDispatch) {
    assert.equal(item.target, 'BUILD');
    assert.equal(item.message, formatDispatchMessage(item.ref));
    const [firstLine, secondLine, ...rest] = item.message.split('\n');
    assert.equal(firstLine, `批准执行 ${item.ref}`);
    assert.equal(secondLine, STANDING_AUTHORIZATION_TEXT);
    assert.equal(rest.length, 0);
  }
});

test('SC3: 阀门①只挡超限的那一个仓，同轮其他仓照常派单；同轮重叠候选高优先开、低优等待', () => {
  const plan = planDispatch({
    candidates: [
      {
        ref: 'xindong/cindy-mivo-plugin#301',
        repo: 'xindong/cindy-mivo-plugin',
        title: '[总] Mivo 堵住',
        priority: 'P0',
        createdAt: '2026-12-10T01:00:00Z',
        scopesByRepo: { 'xindong/cindy-mivo-plugin': ['src/a.ts'] },
        dependencies: [],
      },
      {
        ref: 'PraiseZhu/ai-workspace#302',
        repo: 'PraiseZhu/ai-workspace',
        title: '[总] Skills 高优',
        priority: 'P1',
        createdAt: '2026-12-10T02:00:00Z',
        scopesByRepo: { 'praisezhu/ai-workspace': ['skills/foo/a.mjs'] },
        dependencies: [],
      },
      {
        ref: 'PraiseZhu/ai-workspace#303',
        repo: 'PraiseZhu/ai-workspace',
        title: '[总] Skills 同文件低优',
        priority: 'P2',
        createdAt: '2026-12-10T01:00:00Z',
        scopesByRepo: { 'praisezhu/ai-workspace': ['skills/foo/a.mjs'] },
        dependencies: [],
      },
    ],
    activeRoots: [],
    globalValves: allGlobalValvesOpen(),
    repoValves: {
      'xindong/cindy-mivo-plugin': checkRepoMergeQueueValve({ ok: true, repo: 'xindong/cindy-mivo-plugin', openNonDraftToMainCount: 6 }),
      'praisezhu/ai-workspace': checkRepoMergeQueueValve({ ok: true, repo: 'PraiseZhu/ai-workspace', openNonDraftToMainCount: 5 }),
    },
  });

  assert.deepEqual(plan.toDispatch.map((d) => d.ref), ['PraiseZhu/ai-workspace#302', 'PraiseZhu/ai-workspace#303']);
  assert.deepEqual(plan.queued.map((q) => q.ref), ['xindong/cindy-mivo-plugin#301']);
  assert.equal(plan.queued[0].blockedBy[0].valve, 'repo_merge_queue');
  assert.deepEqual(plan.sameFileConflicts, [{
    candidate: 'PraiseZhu/ai-workspace#303',
    withIssue: 'PraiseZhu/ai-workspace#302',
    file: 'skills/foo/a.mjs',
  }]);
  assert.match(plan.toDispatch[1].message, /与 PraiseZhu\/ai-workspace#302 同改 skills\/foo\/a\.mjs：后合的一方先同步 main 再推/);
  assert.match(formatDispatchSummary({ ...plan, needs_format: [], needs_ui_mockup: [] }), /同文件并行提醒 1 条/);
});

test('issue #344: 被仓库合并口阻断的同文件候选不计入派单冲突输出', () => {
  const plan = planDispatch({
    candidates: [{
      ref: 'PraiseZhu/ai-workspace#721',
      repo: 'PraiseZhu/ai-workspace',
      title: '被合并口挡住但同文件',
      priority: 'P1',
      createdAt: '2026-12-10T02:00:00Z',
      scopesByRepo: { 'praisezhu/ai-workspace': ['skills/foo/a.mjs'] },
      dependencies: [],
    }],
    activeRoots: [{
      ref: 'PraiseZhu/ai-workspace#720',
      repo: 'PraiseZhu/ai-workspace',
      scopesByRepo: { 'praisezhu/ai-workspace': ['skills/foo/a.mjs'] },
    }],
    globalValves: [
      { id: 'praise_cloud_sessions', enabled: true, open: true, reason: 'ok' },
      { id: 'machine_headroom', enabled: true, open: true, reason: 'ok' },
      { id: 'build_pending_accept', enabled: true, open: true, reason: 'ok' },
      { id: 'github_rate_limit', enabled: true, open: true, reason: 'ok' },
    ],
    repoValves: {
      'praisezhu/ai-workspace': checkRepoMergeQueueValve({
        ok: true,
        repo: 'PraiseZhu/ai-workspace',
        openNonDraftToMainCount: 6,
      }),
    },
  });
  assert.deepEqual(plan.toDispatch, []);
  assert.deepEqual(plan.queued.map((item) => item.ref), ['PraiseZhu/ai-workspace#721']);
  assert.deepEqual(plan.sameFileConflicts, []);

  const acceptOnly = planDispatch({
    candidates: [{
      ref: 'PraiseZhu/ai-workspace#723',
      repo: 'PraiseZhu/ai-workspace',
      title: '验收态同文件',
      priority: 'P1',
      createdAt: '2026-12-10T02:00:00Z',
      scopesByRepo: { 'praisezhu/ai-workspace': ['skills/foo/a.mjs'] },
      dependencies: [],
    }],
    activeRoots: [{
      ref: 'PraiseZhu/ai-workspace#722',
      repo: 'PraiseZhu/ai-workspace',
      scopesByRepo: { 'praisezhu/ai-workspace': ['skills/foo/a.mjs'] },
      workStatus: { childCount: 1, openChildCount: 0, openPrCount: 0, mergedPrCount: 0 },
    }],
    globalValves: [
      { id: 'praise_cloud_sessions', enabled: true, open: true, reason: 'ok' },
      { id: 'machine_headroom', enabled: true, open: true, reason: 'ok' },
      { id: 'build_pending_accept', enabled: true, open: true, reason: 'ok' },
      { id: 'github_rate_limit', enabled: true, open: true, reason: 'ok' },
    ],
    repoValves: {
      'praisezhu/ai-workspace': checkRepoMergeQueueValve({ ok: true, repo: 'PraiseZhu/ai-workspace', openNonDraftToMainCount: 0 }),
    },
  });
  assert.deepEqual(acceptOnly.sameFileConflicts, []);
  assert.deepEqual(acceptOnly.toDispatch.map((item) => item.ref), ['PraiseZhu/ai-workspace#723']);
});

test('SC4: 有阀门关闭时按 P0→P1→P2、同档被依赖优先、创建时间早优先排队，且不给在推进总 issue 或 lead 发消息', () => {
  const ordered = sortCandidates([
    { ref: 'PraiseZhu/r#401', priority: 'P2', createdAt: '2026-12-01T00:00:00Z', dependencies: [] },
    { ref: 'PraiseZhu/r#402', priority: 'P1', createdAt: '2026-12-02T00:00:00Z', dependencies: ['PraiseZhu/r#403'] },
    { ref: 'PraiseZhu/r#403', priority: 'P1', createdAt: '2026-12-09T00:00:00Z', dependencies: [] },
    { ref: 'PraiseZhu/r#404', priority: 'P1', createdAt: '2026-12-03T00:00:00Z', dependencies: [] },
    { ref: 'PraiseZhu/r#405', priority: 'P0', createdAt: '2026-12-10T00:00:00Z', dependencies: [] },
  ]);
  // P0 (#405) → P1 被依赖的 (#403) → P1 较早的 (#402) → P1 较晚的 (#404) → P2 (#401)
  assert.deepEqual(
    ordered.map((c) => c.ref),
    ['PraiseZhu/r#405', 'PraiseZhu/r#403', 'PraiseZhu/r#402', 'PraiseZhu/r#404', 'PraiseZhu/r#401'],
  );

  const closedValves = [
    checkPraiseCloudSessionsValve({ ok: true, count: 36 }),
    checkMachineHeadroomValve({ ok: true, m3max: { ok: true, freeMemPercent: 30, load1m: 4 }, m4pro: { ok: true, freeMemPercent: 60 } }),
    checkBuildPendingAcceptValve({ ok: true, count: 2 }),
    checkGithubRateLimitValve({ ok: true, limit: 5000, remaining: 4000 }),
  ];

  const plan = planDispatch({
    candidates: [
      { ref: 'PraiseZhu/r#401', repo: 'PraiseZhu/r', title: '[总] P2', priority: 'P2', createdAt: '2026-12-01T00:00:00Z', dependencies: [] },
      { ref: 'PraiseZhu/r#402', repo: 'PraiseZhu/r', title: '[总] P1 依赖 403', priority: 'P1', createdAt: '2026-12-02T00:00:00Z', dependencies: ['PraiseZhu/r#403'] },
      { ref: 'PraiseZhu/r#403', repo: 'PraiseZhu/r', title: '[总] P1 被依赖', priority: 'P1', createdAt: '2026-12-09T00:00:00Z', dependencies: [] },
      { ref: 'PraiseZhu/r#405', repo: 'PraiseZhu/r', title: '[总] P0', priority: 'P0', createdAt: '2026-12-10T00:00:00Z', dependencies: [] },
      // 误传入的已在推进总 issue 也必须被过滤，绝不发消息
      { ref: 'PraiseZhu/r#999', repo: 'PraiseZhu/r', title: '[总] 已在跑', priority: 'P0', createdAt: '2026-11-01T00:00:00Z', dependencies: [] },
    ],
    activeRoots: [{ ref: 'PraiseZhu/r#999', repo: 'PraiseZhu/r', leadSession: 'dev::lead-999' }],
    globalValves: closedValves,
  });

  assert.equal(plan.toDispatch.length, 0);
  assert.deepEqual(
    plan.queued.map((q) => q.ref),
    ['PraiseZhu/r#405', 'PraiseZhu/r#403', 'PraiseZhu/r#402', 'PraiseZhu/r#401'],
  );
  assert.ok(!plan.queued.some((q) => q.ref === 'PraiseZhu/r#999'));
  assert.equal(plan.valves.closed[0].id, 'praise_cloud_sessions');
  assert.match(formatDispatchSummary(plan), /praise_cloud_sessions/);
});

test('SC5: 已启用阀门采集失败阻断并报 <阀门>_unknown；未启用阀门不阻断且写明未启用', () => {
  const candidate = {
    ref: 'PraiseZhu/r#501',
    repo: 'PraiseZhu/r',
    title: '[总] 候选',
    priority: 'P1',
    createdAt: '2026-12-10T00:00:00Z',
    scopesByRepo: { 'praisezhu/r': ['src/a.mjs'] },
    dependencies: [],
  };

  // 1) 未启用会话阀门，其余全开 → 照常派单，摘要写明未启用
  const withDisabled = planDispatch({
    candidates: [candidate],
    globalValves: [
      checkPraiseCloudSessionsValve({ enabled: false, reason: '未配置' }),
      checkMachineHeadroomValve({ ok: true, m3max: { ok: true, freeMemPercent: 50, load1m: 3 }, m4pro: { ok: true, freeMemPercent: 70 } }),
      checkBuildPendingAcceptValve({ ok: true, count: 0 }),
      checkGithubRateLimitValve({ ok: true, limit: 5000, remaining: 4900 }),
    ],
    repoValves: {
      'praisezhu/r': checkRepoMergeQueueValve({ ok: true, repo: 'PraiseZhu/r', openNonDraftToMainCount: 1 }),
    },
  });
  assert.equal(withDisabled.toDispatch.length, 1);
  assert.equal(withDisabled.valves.disabled.length, 1);
  assert.match(formatDispatchSummary(withDisabled), /praise_cloud_sessions 未启用/);

  // 2) 已启用 praise_cloud_sessions 采集失败 → 阻断并写 praise_cloud_sessions_unknown
  const withUnknown = planDispatch({
    candidates: [candidate],
    globalValves: [
      checkPraiseCloudSessionsValve({ ok: false, error: 'ssh unreachable' }),
      checkMachineHeadroomValve({ ok: true, m3max: { ok: true, freeMemPercent: 50, load1m: 3 }, m4pro: { ok: true, freeMemPercent: 70 } }),
      checkBuildPendingAcceptValve({ ok: true, count: 0 }),
      checkGithubRateLimitValve({ ok: true, limit: 5000, remaining: 4900 }),
    ],
  });
  assert.equal(withUnknown.toDispatch.length, 0);
  assert.equal(withUnknown.queued.length, 1);
  assert.match(withUnknown.queued[0].blockedBy[0].reason, /^praise_cloud_sessions_unknown/);
});

test('状态文件读写、24 小时去重与 --dry-run 不写盘', () => {
  const dir = makeTempDir();
  try {
    const file = stateFilePath(dir);
    const t0 = Date.parse('2026-12-11T00:00:00Z');
    assert.deepEqual(readDispatchState(file), { ok: true, dispatched: {}, needs_format: {}, needs_ui_mockup: {} });

    markDispatched(file, ['PraiseZhu/ai-workspace#1'], { now: t0 });
    assert.equal(existsSync(file), true);
    const loaded1 = readDispatchState(file);
    assert.equal(loaded1.ok, true);
    assert.equal(loaded1.dispatched['PraiseZhu/ai-workspace#1'], t0);

    // 25 小时后写新项应清理过期项
    const t1 = t0 + 25 * 3600_000;
    markDispatched(file, ['PraiseZhu/ai-workspace#2'], { now: t1 });
    const loaded2 = readDispatchState(file);
    assert.equal(loaded2.dispatched['PraiseZhu/ai-workspace#1'], undefined);
    assert.equal(loaded2.dispatched['PraiseZhu/ai-workspace#2'], t1);

    // 损坏的状态文件报错（不静默吞错）
    writeFileSync(file, '{bad json', 'utf8');
    assert.equal(readDispatchState(file).ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runDispatch 端到端 --dry-run 不落盘、输出完整阀门与候选', () => {
  const dir = makeTempDir();
  try {
    let repoName = 'ai-workspace';
    let visibility;
    let boardAuthor = "PraiseZhu";
    const fakeBoardClient = {
      graphql: (query) => {
        if (query.includes('projectV2')) {
          return {
            user: {
              projectV2: {
                id: 'PVT_1',
                fields: { nodes: [] },
              },
            },
          };
        }
        return {
          node: {
            items: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                {
                  id: 'PVTI_1',
                  content: {
                    url: 'https://github.com/PraiseZhu/' + repoName + '/issues/601',
                    title: '独立小改',
                    state: 'OPEN',
                    createdAt: '2026-12-10T01:00:00Z',
                    updatedAt: '2026-12-11T01:00:00Z',
                    author: { login: boardAuthor },
                    assignees: { nodes: [] },
                    labels: { nodes: [] },
                  },
                  kind: null,
                  status: { name: 'Todo' },
                  group: { optionId: 'g1', name: 'Praise Issue' },
                  prs: { text: '' },
                  priority: { name: 'P1' },
                  acceptance: null,
                  verdict: { text: '' },
                },
              ],
            },
          },
        };
      },
    };

    const childBody = [
      '> 独立 issue · 执行类型 逻辑',
      '## 目标\n目标',
      '## 范围\n- `skills/demo/a.mjs`：新增',
      '## 不做\n- 无',
      '## 依赖\n无',
      '## 验收标准\n- [ ] SC1 通过。验证：unit',
    ].join('\n\n');
    const ghFixtures = {
      'api user': { login: 'PraiseZhu' },
      'api repos/PraiseZhu/ai-workspace/issues/601': {
        number: 601,
        state: 'open',
        title: '独立小改',
        body: childBody,
        html_url: 'https://github.com/PraiseZhu/ai-workspace/issues/601',
      },
      'api repos/PraiseZhu/ai-workspace/issues/601/sub_issues?per_page=100': [],
      'api repos/PraiseZhu/ai-workspace/issues/601/comments?per_page=100&page=1': [],
      'api repos/PraiseZhu/ai-workspace/issues/602/comments?per_page=100&page=1': [],
      'api repos/PraiseZhu/ai-workspace/pulls?state=open&per_page=100&page=1': [],
      'api repos/PraiseZhu/ai-workspace/pulls?state=open&per_page=100': [],
    };
    let depError = null;
    let overrideIssue = null;
    const fakeGh = (args) => {
      if (args[1] === 'repos/PraiseZhu/example/issues/888' && depError) throw depError;
      if (args[1] === 'repos/PraiseZhu/video-test') {
        if (visibility instanceof Error) throw visibility;
        return visibility;
      }
      const key = args.join(' ').replace('PraiseZhu/video-test', 'PraiseZhu/ai-workspace');
      if (overrideIssue && key.endsWith('/issues/601')) {
        return { ...ghFixtures[key], body: overrideIssue.parent };
      }
      if (overrideIssue?.child && key.includes('/sub_issues?')) {
        return [{
          repository_url: `repos/PraiseZhu/${repoName}`,
          number: 602,
          state: 'open',
          title: '子单',
          body: overrideIssue.child,
        }];
      }
      if (key in ghFixtures) return ghFixtures[key];
      throw new Error(`unexpected gh: ${key}`);
    };

    const dispatch = () => runDispatch({
      dryRun: true,
      stateDir: dir,
      boardClient: fakeBoardClient,
      ghForOwner: () => fakeGh,
      collectors: {
        repoMergeQueue: (repo) => ({ ok: true, repo, openNonDraftToMainCount: 1 }),
        praiseCloudSessions: () => ({ ok: true, count: 6 }),
        machineHeadroom: () => ({ ok: true, m3max: { ok: true, freeMemPercent: 50, load1m: 3 }, m4pro: { ok: true, freeMemPercent: 80 } }),
        buildPendingAccept: () => ({ ok: true, count: 0, pendingHandoffs: [], pendingPremergePrs: [] }),
        githubRateLimit: () => ({ ok: true, core: { limit: 5000, remaining: 4900 } }),
      },
    });

    const report = dispatch();
    const root = Object.values(ghFixtures).find(row => row.body === childBody);
    root.created_at = '2030-01-01T00:00:00Z';
    root.body += '\n## 真实环境\n不涉及：仅离线测试';
    assert.equal(dispatch().toDispatch.length, 1);
    boardAuthor = 'other';
    const comments = ghFixtures['api repos/PraiseZhu/ai-workspace/issues/601/comments?per_page=100&page=1'];
    assert.equal(dispatch().toDispatch.length, 0);
    comments.push({id:17, user:{login:'PraiseZhu'}, created_at:'2026-12-12T01:00:00Z',
      body:'批准执行 PraiseZhu/ai-workspace#601'});
    assert.match(dispatch().toDispatch[0].message, /仅按本人在根单的明确授权/);
    comments.pop();
    boardAuthor = 'PraiseZhu';
    const clean = root.body;
    const valid = '\n## 授权单\n{"entries":[]}';
    for (const bad of ['\n## 授权单\n{', valid + valid, '\n## 授权单\n{"entries":[],"admin":"yes"}']) {
      root.body = clean + bad;
      const blocked = dispatch();
      assert.equal(blocked.toDispatch.length, 0);
      assert.match(blocked.needs_format[0].message, /^补格式 .*#601[\s\S]*授权单/);
    }
    root.body = clean + valid;
    assert.equal(dispatch().toDispatch.length, 1);
    // 模拟读到错误的总单或子单视频声明（单轮复用同一读取结果，不再依赖二次重读）。
    const video = '> 总 issue · 执行类型 视频';
    const child = '> 子 issue · 执行类型 视频';
    const validChildBody = `${child}\n\n${clean.replace(/^>[^\n]*\n\n/, '')}`;
    root.body = video + '\n' + video;
    assert.match(dispatch().needs_format[0].message, /视频任务存在多个声明/);
    root.body = clean;
    for (const [parent, sub] of [[video, video], ['> 总 issue', child], [video + '\n' + video, child]]) {
      overrideIssue = { parent: `${parent}\n## 授权单\n{"entries":[]}`, child: sub };
      const invalid = dispatch();
      assert.equal(invalid.toDispatch.length, 0);
      assert.equal(invalid.excluded[0].reason, 'invalid_video');
      assert.match(invalid.needs_format[0].message, /^补格式 .*#601[\s\S]*视频/);
    }
    const videoDispatch = () => {
      overrideIssue = {
        parent: `${video}\n\n${clean.replace(/^>[^\n]*\n\n/, '')}\n## 授权单\n{"entries":[]}`,
        child: validChildBody,
      };
      return dispatch();
    };
    const publicRepo = videoDispatch();
    assert.equal(publicRepo.toDispatch.length, 0);
    assert.equal(publicRepo.excluded[0].reason, 'public_video');
    assert.match(publicRepo.readFailures.alerts[0].message, /公开仓/);
    const state = publicRepo.readFailures.failures;
    Object.values(state)[0].notified = true;
    assert.deepEqual(planReadFailures(publicRepo.excluded, state).alerts, []);

    repoName = 'video-test';
    const saved = join(dir, 'dispatch-read-failures.json');
    for (const [round, result] of [new Error('HTTP 502'), {}, { private: null }].entries()) {
      visibility = result;
      const blocked = videoDispatch();
      assert.equal(blocked.toDispatch.length, 0);
      assert.equal(blocked.excluded[0].reason, 'visibility_failed');
      assert.equal(blocked.readFailures.alerts.length, Number(round === 2));
      writeFileSync(saved, JSON.stringify(blocked.readFailures.failures));
    }
    visibility = { private: false };
    assert.match(videoDispatch().readFailures.alerts[0].message, /公开仓/);
    visibility = { private: true };
    assert.equal(videoDispatch().toDispatch.length, 1);
    repoName = 'ai-workspace';
    const depParentBody = `> 总 issue · 执行类型 逻辑\n\n${clean.replace(/^>[^\n]*\n\n/, '').replace('## 依赖\n无', '## 依赖\n等 PraiseZhu/example#888 合入后再开工')}\n## 授权单\n{"entries":[]}`;
    const depChildBody = `> 子 issue · 执行类型 逻辑\n\n${clean.replace(/^>[^\n]*\n\n/, '')}`;
    for (let round = 1; round <= 3; round++) {
      overrideIssue = { parent: depParentBody, child: depChildBody };
      depError = round === 3 ? new Error('unexpected gh: api repos/PraiseZhu/example/issues/888') : new Error('HTTP 502');
      const unavailable = dispatch();
      assert.equal(unavailable.toDispatch.length, 0);
      assert.equal(unavailable.queued.length, 1);
      assert.match(unavailable.summaryText, round === 3 ? /888/ : /HTTP 502/);
      assert.equal(unavailable.readFailures.alerts.length, Number(round === 3));
      writeFileSync(saved, JSON.stringify(unavailable.readFailures.failures));
    }
    overrideIssue = null;
    depError = null;
    assert.equal(report.dryRun, true);
    assert.equal(report.toDispatch.length, 1);
    assert.equal(report.toDispatch[0].ref, 'PraiseZhu/ai-workspace#601');
    assert.equal(existsSync(stateFilePath(dir)), false, '--dry-run 不得写状态文件');
    assert.doesNotMatch(JSON.stringify(report.valves), /opus_quota/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dispatch-run.py: 不读取订阅额度 并按条调用 sessions.dispatch 写 24h 去重状态', () => {
  const dir = makeTempDir('dispatch-run-py-');
  try {
    const pyScript = `
import importlib.util, json, sys
from pathlib import Path

spec = importlib.util.spec_from_file_location("dispatch_run", ${JSON.stringify(DISPATCH_RUN_PY)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

calls = []
class FakeClient:
    def call(self, method, params):
        calls.append((method, params))
        if method == "host.capabilities":
            return {"granted": ["sessions.dispatch", "usage.read"]}
        if method == "sessions.dispatch":
            return {"ok": True, "wake_kind": "queued"}
        raise AssertionError(f"unexpected {method}")

seen_cmd = []
class FakeProc:
    returncode = 0
    stderr = ""
    stdout = json.dumps({
        "candidates": [{"ref": "PraiseZhu/ai-workspace#700"}],
        "toDispatch": [{"ref": "PraiseZhu/ai-workspace#700", "message": "批准执行 PraiseZhu/ai-workspace#700\\n授权"}],
        "queued": [],
        "valves": {"closed": [], "disabled": []},
        "summaryText": "ok",
    })

def fake_runner(cmd, **kwargs):
    seen_cmd.extend(cmd)
    return FakeProc()

sdir = Path(${JSON.stringify(dir)})
res = mod.run_once(client=FakeClient(), dry_run=False, target_session_id="build-sess", state_dir_path=sdir, runner=fake_runner)
print(json.dumps({"res": res, "calls": calls, "cmd": seen_cmd}, ensure_ascii=False))
`;
    const out = execFileSync('python3', ['-B', '-c', pyScript], {
      encoding: 'utf8',
      env: { ...process.env, HOME: dir },
    });
    const parsed = JSON.parse(out);
    assert.deepEqual(parsed.res.dispatched, ['PraiseZhu/ai-workspace#700']);
    assert.equal(parsed.res.failed.length, 0);
    assert.ok(!parsed.cmd.includes('--opus-quota-json'));
    assert.deepEqual(parsed.calls.map(([method]) => method), ['host.capabilities', 'sessions.dispatch']);
    assert.ok(parsed.calls.some(([m, p]) => m === 'sessions.dispatch' && p.target_session_id === 'build-sess'));
    const saved = readDispatchState(stateFilePath(dir));
    assert.equal(saved.ok, true);
    assert.ok(saved.dispatched['PraiseZhu/ai-workspace#700'] > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('预审回归(P1-2/P1-3/P1-4/P2-3): xindong 作者过滤、章程/仓库卡 fail-closed 与 dispatch-run 严格回执校验', () => {
  // P1-2: defaultGhFactory 对组织仓 xindong 仍保留 PraiseZhu 作为可信评论作者
  const ghByOwner = defaultGhFactory('PraiseZhu');
  const xindongGh = ghByOwner('xindong');
  assert.equal(xindongGh.owner, 'xindong');
  assert.equal(xindongGh.__login, 'PraiseZhu');
  const authors = ghAuthors(xindongGh);
  assert.equal(authors.has('praisezhu'), true);
  assert.equal(authors.has('praisebuild[bot]'), true);

  // P1-4: 读章程失败或仓库卡损坏时，阀门⑤/⑥一律 fail-closed，不静默放行
  const dir = makeTempDir('dispatch-p14-');
  try {
    const fakeBoardClient = {
      graphql: (query) => {
        if (query.includes('projectV2')) {
          return { user: { projectV2: { id: 'PVT_1', fields: { nodes: [] } } } };
        }
        return {
          node: {
            items: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                {
                  id: 'PVTI_CAND',
                  content: {
                    url: 'https://github.com/PraiseZhu/ai-workspace/issues/801',
                    title: '候选独立项',
                    state: 'OPEN',
                    createdAt: '2026-12-10T01:00:00Z',
                    updatedAt: '2026-12-11T01:00:00Z',
                    author: { login: 'PraiseZhu' },
                    assignees: { nodes: [] },
                    labels: { nodes: [] },
                  },
                  kind: null,
                  status: { name: 'Todo' },
                  group: { optionId: 'g1', name: 'Praise Issue' },
                  prs: { text: '' },
                  priority: { name: 'P1' },
                  acceptance: null,
                  verdict: { text: '' },
                },
                {
                  id: 'PVTI_ACTIVE_ERR',
                  content: {
                    url: 'https://github.com/PraiseZhu/ai-workspace/issues/802',
                    title: '[总] 正在推进但读章程报错',
                    state: 'OPEN',
                    createdAt: '2026-12-09T01:00:00Z',
                    updatedAt: '2026-12-11T01:00:00Z',
                    author: { login: 'PraiseZhu' },
                    assignees: { nodes: [] },
                    labels: { nodes: ['总issue'] },
                  },
                  kind: '总issue',
                  status: { name: 'In Progress' },
                  group: { optionId: 'g1', name: 'Praise Issue' },
                  prs: { text: '' },
                  priority: null,
                  acceptance: null,
                  verdict: { text: '' },
                },
              ],
            },
          },
        };
      },
    };
    const childBody = [
      '> 独立 issue · 执行类型 逻辑',
      '## 目标\n目标',
      '## 范围\n- `skills/demo/a.mjs`：新增',
      '## 不做\n- 无',
      '## 依赖\n无',
      '## 验收标准\n- [ ] SC1 通过。验证：unit',
    ].join('\n\n');
    const makeFakeGh = (fail802) => (args) => {
      const key = args.join(' ');
      if (key === 'api repos/PraiseZhu/ai-workspace/issues/802/comments?per_page=100&page=1') {
        if (fail802) throw new Error('simulated 502');
        return [];
      }
      if (key === 'api repos/PraiseZhu/ai-workspace/issues/801') {
        return { number: 801, state: 'open', title: '候选独立项', body: childBody, html_url: 'https://github.com/PraiseZhu/ai-workspace/issues/801' };
      }
      if (key === 'api repos/PraiseZhu/ai-workspace/issues/801/sub_issues?per_page=100') return [];
      if (key === 'api repos/PraiseZhu/ai-workspace/issues/801/comments?per_page=100&page=1') return [];
      if (key === 'api repos/PraiseZhu/ai-workspace/pulls?state=open&per_page=100&page=1') return [];
      if (key === 'api repos/PraiseZhu/ai-workspace/pulls?state=open&per_page=100') return [];
      throw new Error(`unexpected gh: ${key}`);
    };

    // 1) 补充扫描总 issue 读章程失败 → 阀门⑥ build_pending_accept_unknown 阻断派单
    const charterErrReport = runDispatch({
      dryRun: true,
      stateDir: dir,
      boardClient: fakeBoardClient,
      ghForOwner: () => makeFakeGh(true),
      collectors: {
        repoMergeQueue: (repo) => ({ ok: true, repo, openNonDraftToMainCount: 0 }),
        praiseCloudSessions: () => ({ ok: true, count: 2 }),
        machineHeadroom: () => ({ ok: true, m3max: { ok: true, freeMemPercent: 60, load1m: 2 }, m4pro: { ok: true, freeMemPercent: 80 } }),
        githubRateLimit: () => ({ ok: true, core: { limit: 5000, remaining: 4900 } }),
      },
    });
    assert.equal(charterErrReport.toDispatch.length, 0);
    assert.ok(charterErrReport.valves.closed.some((v) => v.id === 'build_pending_accept' && v.reason.startsWith('build_pending_accept_unknown')));

    // 2) 仓库卡损坏抛错 → 阀门⑤ code_overlap_unknown 阻断该仓候选
    const cardErrReport = runDispatch({
      dryRun: true,
      stateDir: dir,
      boardClient: fakeBoardClient,
      ghForOwner: () => makeFakeGh(false),
      collectors: {
        readRepoCard: () => { throw new Error('corrupted repo card json'); },
        repoMergeQueue: (repo) => ({ ok: true, repo, openNonDraftToMainCount: 0 }),
        praiseCloudSessions: () => ({ ok: true, count: 2 }),
        machineHeadroom: () => ({ ok: true, m3max: { ok: true, freeMemPercent: 60, load1m: 2 }, m4pro: { ok: true, freeMemPercent: 80 } }),
        buildPendingAccept: () => ({ ok: true, count: 0, pendingHandoffs: [], pendingPremergePrs: [] }),
        githubRateLimit: () => ({ ok: true, core: { limit: 5000, remaining: 4900 } }),
      },
    });
    assert.equal(cardErrReport.toDispatch.length, 0);
    assert.equal(cardErrReport.queued.length, 1);
    assert.match(cardErrReport.queued[0].blockedBy[0].reason, /^code_overlap_unknown/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // P1-3 & P2-3: dispatch-run.py 在 host.capabilities 报错、granted 为空、或 sessions.dispatch 返回非 dict 时 fail-closed
  const pyDir = makeTempDir('dispatch-run-p13-');
  try {
    const pyScript = `
import importlib.util, json
from pathlib import Path

spec = importlib.util.spec_from_file_location("dispatch_run", ${JSON.stringify(DISPATCH_RUN_PY)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

sdir = Path(${JSON.stringify(pyDir)})

class CapErrClient:
    def call(self, method, params):
        raise RuntimeError("rpc down")

err1 = None
try:
    mod.run_once(client=CapErrClient(), dry_run=False, state_dir_path=sdir)
except Exception as e:
    err1 = str(e)

class EmptyCapClient:
    def call(self, method, params):
        return {"granted": []}

err2 = None
try:
    mod.run_once(client=EmptyCapClient(), dry_run=False, state_dir_path=sdir)
except Exception as e:
    err2 = str(e)

class NonDictReceiptClient:
    def call(self, method, params):
        if method == "host.capabilities":
            return {"granted": ["sessions.dispatch"]}
        if method == "sessions.dispatch":
            return None
        raise AssertionError(method)

class FakeProc:
    returncode = 0
    stderr = ""
    stdout = json.dumps({
        "candidates": [{"ref": "PraiseZhu/ai-workspace#701"}],
        "toDispatch": [{"ref": "PraiseZhu/ai-workspace#701", "message": "批准执行 PraiseZhu/ai-workspace#701\\n授权"}],
        "queued": [],
        "valves": {"closed": [], "disabled": []},
        "summaryText": "ok",
    })

res3 = mod.run_once(client=NonDictReceiptClient(), dry_run=False, target_session_id="build-sess", state_dir_path=sdir, runner=lambda *a, **k: FakeProc())
print(json.dumps({"err1": err1, "err2": err2, "res3": res3}, ensure_ascii=False))
`;
    const out = execFileSync('python3', ['-B', '-c', pyScript], {
      encoding: 'utf8',
      env: { ...process.env, HOME: pyDir },
    });
    const parsed = JSON.parse(out);
    assert.match(parsed.err1, /rpc down/);
    assert.match(parsed.err2, /sessions\.dispatch/);
    assert.deepEqual(parsed.res3.dispatched, []);
    assert.equal(parsed.res3.failed.length, 1);
    assert.equal(existsSync(stateFilePath(pyDir)), false, '非 dict 回执不得写入 24h 去重状态');
  } finally {
    rmSync(pyDir, { recursive: true, force: true });
  }
});

test('正式档审查回归(P2-1): dispatch.mjs 与 dispatch-run.py 对损坏/null/非法时间戳状态文件统一 fail-closed 且兼容合法 ISO at', () => {
  const dir = makeTempDir('dispatch-p21-');
  try {
    const path = stateFilePath(dir);
    const badPayloads = [
      '[]',
      '{"dispatched": null}',
      '{"dispatched": "bad"}',
      '{"dispatched": {"a/b#1": true}}',
      '{"dispatched": {"a/b#1": 0}}',
      '{"dispatched": {"a/b#1": -100}}',
      '{"dispatched": {"a/b#1": {"ts": null, "at": "2026-12-11T00:00:00Z"}}}',
      '{"dispatched": {"a/b#1": {"ts": true}}}',
      '{"dispatched": {"a/b#1": {"at": "not-a-date"}}}',
      '{"dispatched": {"a/b#1": {}}}',
    ];
    for (const raw of badPayloads) {
      writeFileSync(path, raw, 'utf8');
      const res = readDispatchState(path);
      assert.equal(res.ok, false, `dispatch.mjs 应拒绝损坏状态：${raw}`);
    }

    // 兼容仅有合法 ISO at 的条目
    const isoOnly = JSON.stringify({ dispatched: { 'PraiseZhu/ai-workspace#900': { at: '2026-12-11T00:00:00Z' } } });
    writeFileSync(path, isoOnly, 'utf8');
    const okRes = readDispatchState(path);
    assert.equal(okRes.ok, true);
    assert.equal(okRes.dispatched['PraiseZhu/ai-workspace#900'], Date.parse('2026-12-11T00:00:00Z'));

    // dispatch-run.py 同样对全部坏样本（含 NaN/bool/null）抛 DispatchRunError 且不覆写原文件，并保留合法 ISO at 条目
    const pyScript = `
import importlib.util, json
from pathlib import Path

spec = importlib.util.spec_from_file_location("dispatch_run", ${JSON.stringify(DISPATCH_RUN_PY)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

sdir = Path(${JSON.stringify(dir)})
sf = sdir / mod.STATE_FILE_NAME
bad_payloads = ${JSON.stringify([...badPayloads, '{"dispatched": {"a/b#1": {"ts": NaN}}}'])}
rejected = []
preserved = []
for raw in bad_payloads:
    sf.write_text(raw, encoding="utf-8")
    try:
        mod.mark_dispatched_refs(["PraiseZhu/ai-workspace#999"], state_dir_path=sdir, now_ms=1796990000000)
        rejected.append(False)
    except mod.DispatchRunError:
        rejected.append(True)
    preserved.append(sf.read_text(encoding="utf-8") == raw)

# 合法 ISO-only at 在 24h 窗口内应被保留并补全 ts
sf.write_text(json.dumps({"dispatched": {"PraiseZhu/ai-workspace#900": {"at": "2026-12-11T00:00:00Z"}}}), encoding="utf-8")
now_ms = int(mod._parse_iso_ms("2026-12-11T01:00:00Z"))
mod.mark_dispatched_refs(["PraiseZhu/ai-workspace#901"], state_dir_path=sdir, now_ms=now_ms)
after = json.loads(sf.read_text(encoding="utf-8"))
print(json.dumps({"rejected": rejected, "preserved": preserved, "after": after}, ensure_ascii=False))
`;
    const out = execFileSync('python3', ['-B', '-c', pyScript], {
      encoding: 'utf8',
      env: { ...process.env, HOME: dir },
    });
    const parsed = JSON.parse(out);
    assert.ok(parsed.rejected.every(Boolean), 'dispatch-run.py 必须对所有损坏样本抛 DispatchRunError');
    assert.ok(parsed.preserved.every(Boolean), 'dispatch-run.py 报错时不得覆写原状态文件');
    assert.equal(parsed.after.dispatched['PraiseZhu/ai-workspace#900'].ts, Date.parse('2026-12-11T00:00:00Z'));
    assert.ok(parsed.after.dispatched['PraiseZhu/ai-workspace#901'].ts > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('正式档审查回归(P2-4): 候选范围与外部依赖提取排除已关闭子 issue，避免误阻断派发', () => {
  const dir = makeTempDir('dispatch-p24-');
  try {
    const fakeBoardClient = {
      graphql: (query) => {
        if (query.includes('projectV2')) {
          return { user: { projectV2: { id: 'PVT_1', fields: { nodes: [] } } } };
        }
        return {
          node: {
            items: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                {
                  id: 'PVTI_CAND',
                  content: {
                    url: 'https://github.com/PraiseZhu/ai-workspace/issues/910',
                    title: '[总] 含已关闭子项的候选',
                    state: 'OPEN',
                    createdAt: '2026-12-10T01:00:00Z',
                    updatedAt: '2026-12-11T01:00:00Z',
                    author: { login: 'PraiseZhu' },
                    assignees: { nodes: [] },
                    labels: { nodes: [{ name: '总issue' }] },
                  },
                  kind: { name: '总issue' },
                  status: { name: 'Todo' },
                  group: { optionId: 'g1', name: 'Praise Issue' },
                  prs: { text: '' },
                  priority: { name: 'P1' },
                  acceptance: null,
                  verdict: { text: '' },
                },
                {
                  id: 'PVTI_ACTIVE',
                  content: {
                    url: 'https://github.com/PraiseZhu/ai-workspace/issues/920',
                    title: '[总] 正在推进占用热点文件',
                    state: 'OPEN',
                    createdAt: '2026-12-09T01:00:00Z',
                    updatedAt: '2026-12-11T01:00:00Z',
                    author: { login: 'PraiseZhu' },
                    assignees: { nodes: [] },
                    labels: { nodes: [{ name: '总issue' }] },
                  },
                  kind: { name: '总issue' },
                  status: { name: 'In Progress' },
                  group: { optionId: 'g1', name: 'Praise Issue' },
                  prs: { text: '' },
                  priority: { name: 'P1' },
                  acceptance: null,
                  verdict: { text: '' },
                },
              ],
            },
          },
        };
      },
    };
    const closedChildBody = [
      '> 属于总 issue PraiseZhu/ai-workspace#910 · 执行类型 逻辑',
      '## 目标\n旧子项',
      '## 范围\n- `skills/approve-exec/SKILL.md`：已关闭子项曾碰热点文件',
      '## 不做\n- 无',
      '## 依赖\n等 PraiseZhu/ai-workspace#999 合入后再开工',
      '## 验收标准\n- [x] SC1 完成。验证：unit',
    ].join('\n\n');
    const openChildBody = [
      '> 属于总 issue PraiseZhu/ai-workspace#910 · 执行类型 逻辑',
      '## 目标\n新子项',
      '## 范围\n- `skills/demo-isolated/a.mjs`：不冲突',
      '## 不做\n- 无',
      '## 依赖\n无',
      '## 验收标准\n- [ ] SC1 通过。验证：unit',
    ].join('\n\n');
    const activeChildBody = [
      '> 属于总 issue PraiseZhu/ai-workspace#920 · 执行类型 逻辑',
      '## 目标\n活跃子项',
      '## 范围\n- `skills/approve-exec/SKILL.md`：正在改热点文件',
      '## 不做\n- 无',
      '## 依赖\n无',
      '## 验收标准\n- [ ] SC1 通过。验证：unit',
    ].join('\n\n');
    const activeCharterPayload = {
      schema: 'approve-exec/charter@1',
      lead_session: `${'a'.repeat(64)}::sess-920`,
      merge: { auto_request: true, bases: ['main'] },
      conflict: { same_file: 'serial' },
      prereview: 'feature',
      early_start: false,
      max_parallel: 4,
      manual_test: '用户',
      user_words: '批准执行',
    };
    const activeCharterComment = {
      id: 1,
      user: { login: 'PraiseZhu' },
      body: `批准执行运行章程\n<!-- approve-exec:charter v1 ${JSON.stringify(activeCharterPayload)} -->`,
    };
    const fixtures = {
      'api repos/PraiseZhu/ai-workspace/issues/910': { number: 910, state: 'open', title: '[总] 含已关闭子项的候选', body: '## 目标\nx\n## 并行与合并顺序\n串行' },
      'api repos/PraiseZhu/ai-workspace/issues/910/sub_issues?per_page=100': [
        { number: 911, state: 'closed', body: closedChildBody, repository_url: 'https://api.github.com/repos/PraiseZhu/ai-workspace' },
        { number: 912, state: 'open', body: openChildBody, repository_url: 'https://api.github.com/repos/PraiseZhu/ai-workspace' },
      ],
      'api repos/PraiseZhu/ai-workspace/issues/910/comments?per_page=100&page=1': [],
      'api repos/PraiseZhu/ai-workspace/issues/911/comments?per_page=100&page=1': [],
      'api repos/PraiseZhu/ai-workspace/issues/912/comments?per_page=100&page=1': [],
      'api repos/PraiseZhu/ai-workspace/issues/920': { number: 920, state: 'open', title: '[总] 正在推进占用热点文件', body: '## 目标\nx' },
      'api repos/PraiseZhu/ai-workspace/issues/920/sub_issues?per_page=100': [
        { number: 921, state: 'open', body: activeChildBody, repository_url: 'https://api.github.com/repos/PraiseZhu/ai-workspace' },
      ],
      'api repos/PraiseZhu/ai-workspace/issues/920/comments?per_page=100&page=1': [activeCharterComment],
      'api repos/PraiseZhu/ai-workspace/pulls?state=open&per_page=100&page=1': [],
      'api repos/PraiseZhu/ai-workspace/pulls?state=open&per_page=100': [],
      // 外部依赖 #999 是开着的，如果错误包含已关闭子 issue #911 就会在这里触发阻断
      'api repos/PraiseZhu/ai-workspace/issues/999': { number: 999, state: 'open', title: '外部未关依赖', body: '' },
    };
    const fakeGh = (args) => {
      const key = args.join(' ');
      if (!(key in fixtures)) throw new Error(`unexpected gh: ${key}`);
      return fixtures[key];
    };
    const report = runDispatch({
      dryRun: true,
      stateDir: dir,
      boardClient: fakeBoardClient,
      ghForOwner: () => fakeGh,
      collectors: {
        readRepoCard: () => ({ hot_files: [{ path: 'skills/approve-exec/SKILL.md', why: '热点文件' }] }),
        repoMergeQueue: (repo) => ({ ok: true, repo, openNonDraftToMainCount: 0 }),
        praiseCloudSessions: () => ({ ok: true, count: 2 }),
        machineHeadroom: () => ({ ok: true, m3max: { ok: true, freeMemPercent: 60, load1m: 2 }, m4pro: { ok: true, freeMemPercent: 80 } }),
        buildPendingAccept: () => ({ ok: true, count: 0, pendingHandoffs: [], pendingPremergePrs: [] }),
        githubRateLimit: () => ({ ok: true, core: { limit: 5000, remaining: 4900 } }),
      },
    });
    assert.deepEqual(report.activeRoots, ['PraiseZhu/ai-workspace#920']);
    assert.deepEqual(report.candidates[0].dependencies, []);
    assert.deepEqual(report.toDispatch.map((d) => d.ref), ['PraiseZhu/ai-workspace#910']);
    assert.equal(report.queued.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#157 SC1: 仅因 batch.mjs status 存在 invalid 项被排除的 issue 进入 needs_format，dispatch-run.py 拼装并发送补格式消息', () => {
  const standaloneReason = 'xindong/cindy-mivo-plugin#134 没按 task-issue-child.md 写：缺「## 目标」段。先补齐 issue（「开 issue」）再批准执行';
  const childReason1 = 'PraiseZhu/ai-workspace#161 「范围」这一行没有反引号包住的文件路径或 glob';
  const childReason2 = '缺少验收标准';
  const items = [
    makeBoardItem({
      url: 'https://github.com/xindong/cindy-mivo-plugin/issues/134',
      title: '方向键微移撤销异常',
      kind: null,
      labels: [],
      priority: 'P2',
    }),
    makeBoardItem({
      url: 'https://github.com/PraiseZhu/ai-workspace/issues/160',
      title: '[总] 含多个格式错误子 issue 的总项',
      priority: 'P1',
    }),
  ];

  const { candidates, excluded, needs_format } = selectCandidates(items, {
    now: Date.parse('2026-12-11T12:00:00Z'),
    readCharter: (ref) => ({ ok: true, root: ref, charter: null }),
    readBatchStatus: (ref) => {
      if (ref === 'xindong/cindy-mivo-plugin#134') {
        return { ok: true, items: [{ ref, state: 'invalid', reason: standaloneReason }] };
      }
      return {
        ok: true,
        items: [
          { ref: 'PraiseZhu/ai-workspace#161', state: 'invalid', reason: childReason1 },
          { ref: 'PraiseZhu/ai-workspace#162', state: 'invalid', reason: childReason2 },
        ],
      };
    },
  });

  assert.equal(candidates.length, 0);
  assert.equal(excluded.length, 2);
  assert.ok(excluded.every((e) => e.reason === 'batch_status_invalid'));
  assert.equal(needs_format.length, 2);

  // 独立 issue：原 reason 已含 ref 时不重复拼接前缀
  const nf1 = needs_format[0];
  assert.equal(nf1.ref, 'xindong/cindy-mivo-plugin#134');
  assert.equal(nf1.target, 'BUILD');
  assert.equal(nf1.reason, standaloneReason);
  assert.equal(nf1.message, `补格式 xindong/cindy-mivo-plugin#134\n${standaloneReason}`);
  assert.equal(formatNeedsFormatReason([{ ref: nf1.ref, reason: standaloneReason }]), standaloneReason);
  assert.equal(formatNeedsFormatMessage(nf1.ref, nf1.reason), nf1.message);

  // 总 issue 多条 invalid 子项：逐行保留原因原文，未自带 ref 的补上子 issue 引用
  const nf2 = needs_format[1];
  assert.equal(nf2.ref, 'PraiseZhu/ai-workspace#160');
  assert.equal(nf2.reason, `${childReason1}\nPraiseZhu/ai-workspace#162: ${childReason2}`);
  assert.equal(nf2.message, `补格式 PraiseZhu/ai-workspace#160\n${childReason1}\nPraiseZhu/ai-workspace#162: ${childReason2}`);

  // 摘要文本包含待补格式条数
  const summary = formatDispatchSummary({
    candidates: [],
    toDispatch: [],
    queued: [],
    needs_format,
    valves: { closed: [], disabled: [] },
  });
  assert.match(summary, /待补格式 2 条/);

  // dispatch-run.py 拼装消息并逐条调用 sessions.dispatch，成功落盘 needs_format、失败不落盘、dry-run 不发送
  const dir = makeTempDir('dispatch-nf-sc1-');
  try {
    const pyScript = `
import importlib.util, json
from pathlib import Path

spec = importlib.util.spec_from_file_location("dispatch_run", ${JSON.stringify(DISPATCH_RUN_PY)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

sdir = Path(${JSON.stringify(dir)})

# 直接单测消息拼装：只给 ref + reason（不预传 message）
ref_a, msg_a = mod.format_needs_format_message({
    "ref": "xindong/cindy-mivo-plugin#134",
    "reason": ${JSON.stringify(standaloneReason)},
})
# 只给 ref + reasons 数组
ref_b, msg_b = mod.format_needs_format_message({
    "ref": "PraiseZhu/ai-workspace#160",
    "reasons": [
        {"ref": "PraiseZhu/ai-workspace#161", "reason": ${JSON.stringify(childReason1)}},
        {"ref": "PraiseZhu/ai-workspace#162", "reason": ${JSON.stringify(childReason2)}},
    ],
})

calls = []
class FakeClient:
    def call(self, method, params):
        calls.append((method, params))
        if method == "host.capabilities":
            return {"granted": ["sessions.dispatch"]}
        if method == "sessions.dispatch":
            if "PraiseZhu/ai-workspace#160" in params["message"]:
                return {"ok": False, "error": "temporary_failure"}
            return {"ok": True, "wake_kind": "queued"}
        raise AssertionError(method)

class FakeProc:
    returncode = 0
    stderr = ""
    stdout = json.dumps({
        "candidates": [],
        "toDispatch": [],
        "queued": [],
        "needs_format": [
            {"ref": "xindong/cindy-mivo-plugin#134", "reason": ${JSON.stringify(standaloneReason)}},
            {"ref": "PraiseZhu/ai-workspace#160", "reason": ${JSON.stringify(`${childReason1}\nPraiseZhu/ai-workspace#162: ${childReason2}`)}},
        ],
        "valves": {"closed": [], "disabled": []},
        "summaryText": "待补格式 2 条",
    }, ensure_ascii=False)

dry_res = mod.run_once(client=FakeClient(), dry_run=True, target_session_id="build-sess", state_dir_path=sdir, runner=lambda *a, **k: FakeProc())
dry_calls = list(calls)
calls.clear()

live_res = mod.run_once(client=FakeClient(), dry_run=False, target_session_id="build-sess", state_dir_path=sdir, runner=lambda *a, **k: FakeProc())
state_raw = json.loads((sdir / mod.STATE_FILE_NAME).read_text(encoding="utf-8"))
print(json.dumps({
    "ref_a": ref_a, "msg_a": msg_a,
    "ref_b": ref_b, "msg_b": msg_b,
    "dry_res": dry_res, "dry_calls": dry_calls,
    "live_res": live_res, "calls": calls, "state": state_raw,
}, ensure_ascii=False))
`;
    const out = execFileSync('python3', ['-B', '-c', pyScript], {
      encoding: 'utf8',
      env: { ...process.env, HOME: dir },
    });
    const parsed = JSON.parse(out);
    assert.equal(parsed.ref_a, 'xindong/cindy-mivo-plugin#134');
    assert.equal(parsed.msg_a, `补格式 xindong/cindy-mivo-plugin#134\n${standaloneReason}`);
    assert.equal(parsed.ref_b, 'PraiseZhu/ai-workspace#160');
    assert.equal(parsed.msg_b, `补格式 PraiseZhu/ai-workspace#160\n${childReason1}\nPraiseZhu/ai-workspace#162: ${childReason2}`);

    // dry-run 不发消息、不写状态
    assert.equal(parsed.dry_calls.filter(([m]) => m === 'sessions.dispatch').length, 0);
    assert.deepEqual(parsed.dry_res.needs_format, []);

    // 正式跑：1 条成功落盘 needs_format（不进 dispatched），1 条失败不落盘
    const dispatchCalls = parsed.calls.filter(([m]) => m === 'sessions.dispatch');
    assert.equal(dispatchCalls.length, 2);
    assert.equal(dispatchCalls[0][1].target_session_id, 'build-sess');
    assert.equal(dispatchCalls[0][1].message, `补格式 xindong/cindy-mivo-plugin#134\n${standaloneReason}`);
    assert.deepEqual(parsed.live_res.needs_format, ['xindong/cindy-mivo-plugin#134']);
    assert.equal(parsed.live_res.failed.length, 1);
    assert.equal(parsed.live_res.failed[0].ref, 'PraiseZhu/ai-workspace#160');
    assert.equal(parsed.live_res.failed[0].kind, 'needs_format');
    assert.ok(parsed.state.needs_format['xindong/cindy-mivo-plugin#134'].ts > 0);
    assert.equal(parsed.state.needs_format['PraiseZhu/ai-workspace#160'], undefined);
    assert.deepEqual(parsed.state.dispatched, {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#157 SC2: 同一 issue 24 小时内只发一次补格式，超过 24 小时可再发，且与派单去重互不阻塞', () => {
  const dir = makeTempDir('dispatch-nf-sc2-');
  try {
    const file = stateFilePath(dir);
    const t0 = Date.parse('2026-12-11T00:00:00Z');
    const ref = 'xindong/cindy-mivo-plugin#134';
    const otherRef = 'PraiseZhu/ai-workspace#888';

    // 写入补格式与派单记录，两者在同一状态文件里互相保留
    markNeedsFormat(file, [ref], { now: t0 });
    markDispatched(file, [otherRef], { now: t0 + 1000 });
    const loaded = readDispatchState(file);
    assert.equal(loaded.ok, true);
    assert.equal(loaded.needs_format[ref], t0);
    assert.equal(loaded.dispatched[otherRef], t0 + 1000);

    const item = makeBoardItem({
      url: 'https://github.com/xindong/cindy-mivo-plugin/issues/134',
      title: '方向键微移撤销异常',
      kind: null,
      labels: [],
      priority: 'P2',
    });

    // 1) 12 小时后仍 invalid → 24h 内不再列进 needs_format
    const within24h = selectCandidates([item], {
      now: t0 + 12 * 3600_000,
      dispatchedCache: loaded.dispatched,
      needsFormatCache: loaded.needs_format,
      readCharter: (r) => ({ ok: true, root: r, charter: null }),
      readBatchStatus: (r) => ({ ok: true, items: [{ ref: r, state: 'invalid', reason: '缺「## 目标」段' }] }),
    });
    assert.equal(within24h.needs_format.length, 0);
    assert.equal(within24h.excluded[0].reason, 'batch_status_invalid');

    // 2) 10 分钟后 BUILD 已补好格式 → 虽然在 needs_format 状态里，但不影响正常入选候选
    const afterFixed = selectCandidates([item], {
      now: t0 + 10 * 60_000,
      dispatchedCache: loaded.dispatched,
      needsFormatCache: loaded.needs_format,
      readCharter: (r) => ({ ok: true, root: r, charter: null }),
      readBatchStatus: (r) => ({ ok: true, items: [{ ref: r, state: 'dispatchable' }] }),
    });
    assert.deepEqual(afterFixed.candidates.map((c) => c.ref), [ref]);
    assert.equal(afterFixed.needs_format.length, 0);

    // 3) 24 小时后（24h + 1ms）仍不合格 → 可再发一次补格式
    const after24h = selectCandidates([item], {
      now: t0 + DEDUPE_WINDOW_MS + 1,
      dispatchedCache: loaded.dispatched,
      needsFormatCache: loaded.needs_format,
      readCharter: (r) => ({ ok: true, root: r, charter: null }),
      readBatchStatus: (r) => ({ ok: true, items: [{ ref: r, state: 'invalid', reason: '缺「## 目标」段' }] }),
    });
    assert.deepEqual(after24h.needs_format.map((n) => n.ref), [ref]);

    // 4) 超过 24h 写入新记录时清理过期 needs_format，且 dispatch-run.py 与 dispatch.mjs 对损坏 needs_format 均 fail-closed
    markNeedsFormat(file, ['PraiseZhu/ai-workspace#199'], { now: t0 + 25 * 3600_000 });
    const pruned = readDispatchState(file);
    assert.equal(pruned.ok, true);
    assert.equal(pruned.needs_format[ref], undefined);
    assert.equal(pruned.needs_format['PraiseZhu/ai-workspace#199'], t0 + 25 * 3600_000);
    assert.equal(pruned.dispatched[otherRef], undefined);

    const badNfPayloads = [
      '{"dispatched": {}, "needs_format": null}',
      '{"dispatched": {}, "needs_format": []}',
      '{"dispatched": {}, "needs_format": {"a/b#1": {"ts": 0}}}',
      '{"dispatched": {}, "needs_format": {"a/b#1": {"at": "bad"}}}',
    ];
    for (const raw of badNfPayloads) {
      writeFileSync(file, raw, 'utf8');
      assert.equal(readDispatchState(file).ok, false, `dispatch.mjs 应拒绝损坏 needs_format：${raw}`);
    }

    const pyScript = `
import importlib.util, json
from pathlib import Path

spec = importlib.util.spec_from_file_location("dispatch_run", ${JSON.stringify(DISPATCH_RUN_PY)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

sdir = Path(${JSON.stringify(dir)})
sf = sdir / mod.STATE_FILE_NAME
bad = ${JSON.stringify(badNfPayloads)}
rejected = []
for raw in bad:
    sf.write_text(raw, encoding="utf-8")
    try:
        mod.mark_needs_format_refs(["a/b#2"], state_dir_path=sdir, now_ms=1796990000000)
        rejected.append(False)
    except mod.DispatchRunError:
        rejected.append(True)

# 互不覆盖验证：先写 dispatched 再写 needs_format，两者均保留
sf.unlink()
t0 = 1796990000000
mod.mark_dispatched_refs(["PraiseZhu/ai-workspace#10"], state_dir_path=sdir, now_ms=t0)
mod.mark_needs_format_refs(["xindong/cindy-mivo-plugin#134"], state_dir_path=sdir, now_ms=t0 + 1000)
after = json.loads(sf.read_text(encoding="utf-8"))
print(json.dumps({"rejected": rejected, "after": after}, ensure_ascii=False))
`;
    const out = execFileSync('python3', ['-B', '-c', pyScript], {
      encoding: 'utf8',
      env: { ...process.env, HOME: dir },
    });
    const pyRes = JSON.parse(out);
    assert.ok(pyRes.rejected.every(Boolean));
    assert.equal(pyRes.after.dispatched['PraiseZhu/ai-workspace#10'].ts, 1796990000000);
    assert.equal(pyRes.after.needs_format['xindong/cindy-mivo-plugin#134'].ts, 1796990001000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#157 SC3: 优先级不符要补格式，hold、指派他人、仓库不在范围、已有章程、24h 已派、batch.mjs status 报错都不发补格式', () => {
  const now = Date.parse('2026-12-11T12:00:00Z');
  const items = [
    makeBoardItem({ url: 'https://github.com/PraiseZhu/ai-workspace/issues/301', priority: 'P4' }),
    makeBoardItem({ url: 'https://github.com/PraiseZhu/ai-workspace/issues/302', priority: null }),
    makeBoardItem({ url: 'https://github.com/PraiseZhu/ai-workspace/issues/303', labels: ['总issue', 'hold'] }),
    makeBoardItem({ url: 'https://github.com/PraiseZhu/ai-workspace/issues/304', assignees: ['teammate'] }),
    makeBoardItem({ url: 'https://github.com/xindong/mivo-canvas-plugin/issues/305' }),
    makeBoardItem({ url: 'https://github.com/makecindy/cindy/issues/306' }),
    makeBoardItem({ url: 'https://github.com/other-org/repo/issues/307' }),
    makeBoardItem({ url: 'https://github.com/PraiseZhu/ai-workspace/issues/308' }), // 已有章程
    makeBoardItem({ url: 'https://github.com/PraiseZhu/ai-workspace/issues/309' }), // 24h 内已派
    makeBoardItem({ url: 'https://github.com/PraiseZhu/ai-workspace/issues/310' }), // batch.mjs status 抛错（网络/gh）
    makeBoardItem({ url: 'https://github.com/PraiseZhu/ai-workspace/issues/311' }), // batch.mjs status 返回 ok: false
    makeBoardItem({ url: 'https://github.com/PraiseZhu/ai-workspace/issues/312' }), // batch.mjs status 缺少 items
    makeBoardItem({ url: 'https://github.com/PraiseZhu/ai-workspace/issues/313', author: 'other-user' }),
    makeBoardItem({ url: 'https://github.com/PraiseZhu/ai-workspace/issues/314', state: 'CLOSED' }),
    makeBoardItem({ url: 'https://github.com/PraiseZhu/ai-workspace/issues/315', title: '[子1/2] 子项', kind: '子issue', labels: ['子issue'] }),
    makeBoardItem({ url: 'https://github.com/PraiseZhu/ai-workspace/issues/316' }), // readCharter 报错
    makeBoardItem({ url: 'https://github.com/PraiseZhu/ai-workspace/issues/317' }), // 子项全部 done
  ];

  const { candidates, excluded, needs_format } = selectCandidates(items, {
    now,
    dispatchedCache: { 'PraiseZhu/ai-workspace#309': now - 3600_000 },
    readCharter: (ref) => {
      if (ref === 'PraiseZhu/ai-workspace#308') return { ok: true, root: ref, charter: { schema: 'approve-exec/charter@1' } };
      if (ref === 'PraiseZhu/ai-workspace#316') throw new Error('gh 502');
      return { ok: true, root: ref, charter: null };
    },
    readBatchStatus: (ref) => {
      if (ref === 'PraiseZhu/ai-workspace#310') throw new Error('network timeout');
      if (ref === 'PraiseZhu/ai-workspace#311') return { ok: false, error: 'gh api failed', items: [{ ref, state: 'invalid', reason: '不应触发' }] };
      if (ref === 'PraiseZhu/ai-workspace#312') return { ok: true };
      if (ref === 'PraiseZhu/ai-workspace#317') return { ok: true, items: [{ ref, state: 'done' }] };
      // 即使前面排除的项不小心走到这里，也故意返回 invalid 以证明它们被前置排除拦截
      return { ok: true, items: [{ ref, state: 'invalid', reason: '不应到达这里' }] };
    },
  });

  assert.equal(candidates.length, 0);
  assert.deepEqual(needs_format.map(row => row.ref), ['PraiseZhu/ai-workspace#301', 'PraiseZhu/ai-workspace#302']);
  for (const row of needs_format) assert.match(row.message, /^补格式 .*\n.*优先级/);
  assert.equal(excluded.length, items.length);
});

test('#157 SC4: SKILL.md 写明 BUILD 收到「补格式」消息后的全部步骤，README.md 同步说明', () => {
  const skill = readFileSync(SKILL_MD_PATH, 'utf8');
  const readme = readFileSync(README_MD_PATH, 'utf8');

  const requiredSkillPhrases = [
    '## 看板派单来的补格式',
    '补格式 <owner/repo#号>',
    '先存档原文',
    'templates/task-issue-child.md',
    '只补格式，不改问题本身',
    '当前 `main` 核对',
    '变更记录',
    '待定问题',
    '不自己编',
    'batch.mjs status --issue',
    '不再是 invalid',
    '已经修好',
    '关闭 issue，不再补格式',
  ];
  for (const phrase of requiredSkillPhrases) {
    assert.ok(skill.includes(phrase), `skills/build-accept/SKILL.md 缺少「${phrase}」`);
  }

  const requiredReadmePhrases = [
    'needs_format',
    '补格式 <owner/repo#号>',
    '24 小时内只列一次',
    'dispatch-state.json',
  ];
  for (const phrase of requiredReadmePhrases) {
    assert.ok(readme.includes(phrase), `skills/build-accept/README.md 缺少「${phrase}」`);
  }
});

test('#191 SC2: 看板派单一轮里，个人客户端只记录到看板读取，其余读取仍经 App', () => {
  const dir = makeTempDir('dispatch-sc2-191-');
  try {
    const boardCalls = [];
    const appCalls = [];
    const candidateUrl = 'https://github.com/PraiseZhu/ai-workspace/issues/950';
    const depRef = 'PraiseZhu/ai-workspace#951';
    const activeUrl = 'https://github.com/PraiseZhu/ai-workspace/issues/952';

    const fakeBoardClient = {
      gh(args) {
        boardCalls.push({ method: 'gh', args });
        throw new Error(`看板派单个人客户端不应调 gh: ${JSON.stringify(args)}`);
      },
      ghJson(args) {
        boardCalls.push({ method: 'ghJson', args });
        throw new Error(`看板派单个人客户端不应调 ghJson: ${JSON.stringify(args)}`);
      },
      graphqlInput(query, variables) {
        boardCalls.push({ method: 'graphqlInput', query, variables });
        throw new Error(`看板派单个人客户端不应写看板: ${query}`);
      },
      graphql(query, vars = {}) {
        boardCalls.push({ method: 'graphql', query, vars });
        if (query.includes('projectV2(number:$n)')) {
          return { user: { projectV2: { id: 'PROJ_SC2', updatedAt: '2026-12-13T00:00:00Z', fields: { nodes: [] } } } };
        }
        if (query.includes('items(first:100')) {
          return {
            node: {
              items: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  {
                    id: 'PVTI_950',
                    content: {
                      url: candidateUrl,
                      title: '可派单独立 issue',
                      state: 'OPEN',
                      createdAt: '2026-12-10T00:00:00Z',
                      updatedAt: '2026-12-11T00:00:00Z',
                      author: { login: 'PraiseZhu' },
                      assignees: { nodes: [] },
                      labels: { nodes: [] },
                    },
                    kind: null,
                    status: { name: 'Todo' },
                    group: { optionId: 'g1', name: 'Praise Issue' },
                    prs: { text: '' },
                    priority: { name: 'P1' },
                    acceptance: null,
                    verdict: { text: '' },
                  },
                  {
                    id: 'PVTI_952',
                    content: {
                      url: activeUrl,
                      title: '[总] 已在推进的总 issue',
                      state: 'OPEN',
                      createdAt: '2026-12-09T00:00:00Z',
                      updatedAt: '2026-12-11T00:00:00Z',
                      author: { login: 'PraiseZhu' },
                      assignees: { nodes: [] },
                      labels: { nodes: [{ name: '总issue' }] },
                    },
                    kind: { name: '总issue' },
                    status: { name: 'In Progress' },
                    group: { optionId: 'g1', name: 'Praise Issue' },
                    prs: { text: '' },
                    priority: { name: 'P1' },
                    acceptance: null,
                    verdict: { text: '' },
                  },
                ],
              },
            },
          };
        }
        throw new Error(`未 mock 的看板 graphql: ${query}`);
      },
    };

    const standaloneBody = [
      '> 独立 issue · 执行类型 逻辑',
      '',
      '## 目标',
      '完成测试任务',
      '',
      '## 范围（可改）',
      '- `skills/build-accept/scripts/board-sync.mjs`：测试改动',
      '',
      '## 不做',
      '- 无',
      '',
      '## 依赖',
      `等 ${depRef} 合进 main 再开工`,
      '',
      '## 验收标准',
      '- [ ] SC1 通过。验证：unit',
    ].join('\n');

    const activeBody = [
      '> 总 issue',
      '',
      '## 目标',
      '已推进总 issue',
      '',
      '## 范围（可改）',
      '- `skills/other/scripts/unrelated.mjs`',
    ].join('\n');

    const makeAppGh = (targetOwner) => {
      const gh = (args) => {
        appCalls.push({ owner: targetOwner, args });
        const path = args[1] ?? '';
        if (path === 'repos/PraiseZhu/ai-workspace/issues/950') {
          return { number: 950, state: 'open', title: '可派单独立 issue', body: standaloneBody, user: { login: 'PraiseZhu' } };
        }
        if (path === 'repos/PraiseZhu/ai-workspace/issues/951') {
          return { number: 951, state: 'closed', title: '已完成依赖', body: '', user: { login: 'PraiseZhu' } };
        }
        if (path === 'repos/PraiseZhu/ai-workspace/issues/952') {
          return { number: 952, state: 'open', title: '[总] 已在推进的总 issue', body: activeBody, user: { login: 'PraiseZhu' } };
        }
        if (path.endsWith('/sub_issues?per_page=100')) return [];
        if (path.startsWith('repos/PraiseZhu/ai-workspace/issues/952/comments')) {
          return [{
            id: 101,
            user: { login: 'praisebuild[bot]' },
            body: '<!-- approve-exec:charter:v1 {"schema":"approve-exec-charter/v1","root":"PraiseZhu/ai-workspace#952","lead_session":"lead-952","acceptor_session":"build-1"} -->',
          }];
        }
        if (path.includes('/comments')) return [];
        if (path.startsWith('repos/PraiseZhu/ai-workspace/pulls?state=open')) return [];
        if (path === 'rate_limit') {
          return { resources: { core: { limit: 5950, remaining: 5800 }, graphql: { limit: 5000, remaining: 4900 } } };
        }
        throw new Error(`未 mock 的 App 调用: ${JSON.stringify(args)}`);
      };
      gh.owner = targetOwner;
      gh.__login = 'PraiseZhu';
      return gh;
    };

    const report = runDispatch({
      dryRun: true,
      stateDir: dir,
      boardClient: fakeBoardClient,
      ghForOwner: makeAppGh,
      collectors: {
        readRepoCard: () => null,
        praiseCloudSessions: () => ({ ok: true, count: 1 }),
        machineHeadroom: () => ({ ok: true, m3max: { ok: true, freeMemPercent: 60, load1m: 1 }, m4pro: { ok: true, freeMemPercent: 80 } }),
      },
    });

    assert.deepEqual(report.toDispatch.map((d) => d.ref), ['PraiseZhu/ai-workspace#950']);
    assert.ok(boardCalls.length >= 2, '应通过个人看板客户端读取项目元信息与条目');
    assert.ok(
      boardCalls.every((c) => c.method === 'graphql' && /projectV2/i.test(c.query) && !/^\s*mutation\b/i.test(c.query)),
      `个人客户端只应记录看板只读 GraphQL 调用，实际：${JSON.stringify(boardCalls)}`,
    );
    assert.ok(appCalls.length > 0, '非看板读取应全部经 App 客户端');
    assert.ok(appCalls.some((c) => c.args[1] === 'repos/PraiseZhu/ai-workspace/issues/950'), '候选 issue 读取应走 App');
    assert.ok(appCalls.some((c) => c.args[1] === 'repos/PraiseZhu/ai-workspace/issues/951'), '依赖 issue 读取应走 App');
    assert.ok(appCalls.some((c) => c.args[1]?.includes('/comments')), '章程/交接评论读取应走 App');
    assert.ok(appCalls.some((c) => c.args[1]?.startsWith('repos/PraiseZhu/ai-workspace/pulls?')), '合并口队列读取应走 App');
    assert.ok(appCalls.some((c) => c.args[1] === 'rate_limit'), 'GitHub 额度读取应走 App');

    // 静态核对 dispatch.mjs 默认使用 createPersonalBoardClient 并写明 Projects v2 原因
    const dispatchSrc = readFileSync(join(HERE, '..', 'scripts', 'dispatch.mjs'), 'utf8');
    assert.match(dispatchSrc, /createPersonalBoardClient\(\)/);
    assert.match(dispatchSrc, /Projects v2/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#209 SC4 及端到端: 读子 issue 或关联 PR 失败时仍按占用处理，子 issue 全关无开着 PR 时放行热点文件候选', () => {
  const dir = makeTempDir('dispatch-209-');
  try {
    const charterPayload = {
      schema: 'approve-exec/charter@1',
      lead_session: `${'a'.repeat(64)}::sess-174`,
      merge: { auto_request: true, bases: ['main'] },
      conflict: { same_file: 'serial' },
      prereview: 'feature',
      early_start: false,
      max_parallel: 4,
      manual_test: '用户',
      user_words: '批准执行',
    };
    const charterComment = {
      id: 1,
      user: { login: 'PraiseZhu' },
      body: `批准执行运行章程\n<!-- approve-exec:charter v1 ${JSON.stringify(charterPayload)} -->`,
    };
    const candBody = [
      '> 独立 issue · 执行类型 逻辑',
      '## 目标\n碰热点文件的候选',
      '## 范围\n- `skills/approve-exec/SKILL.md`：更新',
      '## 不做\n- 无',
      '## 依赖\n无',
      '## 验收标准\n- [ ] SC1 通过。验证：unit',
    ].join('\n\n');
    const closedChildBody = [
      '> 属于总 issue PraiseZhu/ai-workspace#174 · 执行类型 逻辑',
      '## 目标\n已完成子项',
      '## 范围\n- `skills/approve-exec/SKILL.md`：已合入',
      '## 不做\n- 无',
      '## 依赖\n无',
      '## 验收标准\n- [x] SC1 通过。验证：unit',
    ].join('\n\n');

    const makeBoard = (activeUrl, activeTitle) => ({
      graphql: (query) => {
        if (query.includes('projectV2')) {
          return { user: { projectV2: { id: 'PVT_1', fields: { nodes: [] } } } };
        }
        return {
          node: {
            items: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                {
                  id: 'PVTI_CAND',
                  content: {
                    url: 'https://github.com/PraiseZhu/ai-workspace/issues/187',
                    title: '候选：碰热点文件',
                    state: 'OPEN',
                    createdAt: '2026-12-13T01:00:00Z',
                    updatedAt: '2026-12-13T01:00:00Z',
                    author: { login: 'PraiseZhu' },
                    assignees: { nodes: [] },
                    labels: { nodes: [] },
                  },
                  kind: null,
                  status: { name: 'Todo' },
                  group: { optionId: 'g1', name: 'Praise Issue' },
                  prs: { text: '' },
                  priority: { name: 'P1' },
                  acceptance: null,
                  verdict: { text: '' },
                },
                {
                  id: 'PVTI_ACTIVE',
                  content: {
                    url: activeUrl,
                    title: activeTitle,
                    state: 'OPEN',
                    createdAt: '2026-12-10T01:00:00Z',
                    updatedAt: '2026-12-12T01:00:00Z',
                    author: { login: 'PraiseZhu' },
                    assignees: { nodes: [] },
                    labels: { nodes: [] },
                  },
                  kind: null,
                  status: { name: 'In Progress' },
                  group: { optionId: 'g1', name: 'Praise Issue' },
                  prs: { text: '' },
                  priority: { name: 'P1' },
                  acceptance: null,
                  verdict: { text: '' },
                },
              ],
            },
          },
        };
      },
    });

    const commonCollectors = {
      readRepoCard: () => ({ hot_files: [{ path: 'skills/approve-exec/SKILL.md', why: '热点文件' }] }),
      repoMergeQueue: (repo) => ({ ok: true, repo, openNonDraftToMainCount: 0 }),
      praiseCloudSessions: () => ({ ok: true, count: 2 }),
      machineHeadroom: () => ({ ok: true, m3max: { ok: true, freeMemPercent: 60, load1m: 2 }, m4pro: { ok: true, freeMemPercent: 80 } }),
      buildPendingAccept: () => ({ ok: true, count: 0, pendingHandoffs: [], pendingPremergePrs: [] }),
      githubRateLimit: () => ({ ok: true, core: { limit: 5000, remaining: 4900 } }),
    };

    const runWithMode = (mode) => {
      const gh = (args) => {
        const key = args.join(' ');
        if (key === 'api repos/PraiseZhu/ai-workspace/issues/187') {
          return { number: 187, state: 'open', title: '候选：碰热点文件', body: candBody };
        }
        if (key === 'api repos/PraiseZhu/ai-workspace/issues/187/sub_issues?per_page=100') return [];
        if (key === 'api repos/PraiseZhu/ai-workspace/issues/187/comments?per_page=100&page=1') return [];
        if (key === 'api repos/PraiseZhu/ai-workspace/issues/174') {
          return { number: 174, state: 'open', title: '[总] 只剩统计的总 issue', body: '## 目标\nx' };
        }
        if (key === 'api repos/PraiseZhu/ai-workspace/issues/174/comments?per_page=100&page=1') return [charterComment];
        if (key === 'api repos/PraiseZhu/ai-workspace/issues/174/sub_issues?per_page=100') {
          if (mode === 'sub_issues_error') throw new Error('simulated sub_issues 502');
          return [
            { number: 175, state: 'closed', body: closedChildBody, repository_url: 'https://api.github.com/repos/PraiseZhu/ai-workspace' },
          ];
        }
        if (key === 'api repos/PraiseZhu/ai-workspace/issues/174/timeline?per_page=100&page=1') {
          return [];
        }
        if (key === 'api repos/PraiseZhu/ai-workspace/issues/175/timeline?per_page=100&page=1') {
          if (mode === 'pr_timeline_error') throw new Error('simulated timeline 503');
          return [
            {
              event: 'cross-referenced',
              source: {
                issue: {
                  body: '任务 issue：PraiseZhu/ai-workspace#175',
                  pull_request: { url: 'https://api.github.com/repos/PraiseZhu/ai-workspace/pulls/301' },
                },
              },
            },
          ];
        }
        if (key === 'api repos/PraiseZhu/ai-workspace/pulls/301') {
          if (mode === 'pr_fetch_error') throw new Error('simulated pr 500');
          if (mode === 'open_pr') {
            return { number: 301, state: 'open', merged_at: null, head: { sha: 'a'.repeat(40) }, html_url: 'https://github.com/PraiseZhu/ai-workspace/pull/301' };
          }
          return { number: 301, state: 'closed', merged_at: '2026-12-12T00:00:00Z', head: { sha: 'a'.repeat(40) }, html_url: 'https://github.com/PraiseZhu/ai-workspace/pull/301' };
        }
        if (key === 'api repos/PraiseZhu/ai-workspace/pulls/301/files?per_page=100&page=1') {
          return [{ filename: 'skills/approve-exec/SKILL.md' }];
        }
        if (key.startsWith('api repos/PraiseZhu/ai-workspace/pulls?state=open')) return [];
        throw new Error(`unexpected gh: ${key}`);
      };
      gh.__login = 'PraiseZhu';
      return runDispatch({
        dryRun: true,
        stateDir: dir,
        boardClient: makeBoard('https://github.com/PraiseZhu/ai-workspace/issues/174', '[总] 只剩统计的总 issue'),
        ghForOwner: () => gh,
        collectors: commonCollectors,
      });
    };

    // SC4a: 读 sub_issues 抛错 → fail-closed 记 code_overlap_unknown，绝不放行
    const subErr = runWithMode('sub_issues_error');
    assert.equal(subErr.toDispatch.length, 0);
    assert.equal(subErr.queued.length, 1);
    assert.match(subErr.queued[0].blockedBy[0].reason, /^code_overlap_unknown/);

    // SC4b: 读关联 PR 时间线抛错 → 按仍在推进处理，提醒热点文件
    const tlErr = runWithMode('pr_timeline_error');
    assert.equal(tlErr.toDispatch.length, 1);
    assert.equal(tlErr.queued.length, 0);
    assert.match(tlErr.toDispatch[0].message, /热点文件/);

    // SC4c: 读关联 PR 详情抛错 → 按仍在推进处理，提醒热点文件
    const prErr = runWithMode('pr_fetch_error');
    assert.equal(prErr.toDispatch.length, 1);
    assert.equal(prErr.queued.length, 0);
    assert.match(prErr.toDispatch[0].message, /热点文件/);

    // 关联 PR 仍开着且改动文件含热点文件 → 照旧提醒（非 unknown）
    const openPr = runWithMode('open_pr');
    assert.equal(openPr.toDispatch.length, 1);
    assert.equal(openPr.queued.length, 0);
    assert.equal(openPr.valves.byCandidate['PraiseZhu/ai-workspace#187'].unknown, false);
    assert.match(openPr.toDispatch[0].message, /热点文件/);

    // 子 issue 全关且关联 PR 已合并无开着 PR → 放行，并在 candidate valve metrics 列出 #174
    const acceptOnly = runWithMode('all_merged');
    assert.deepEqual(acceptOnly.toDispatch.map((d) => d.ref), ['PraiseZhu/ai-workspace#187']);
    assert.equal(acceptOnly.queued.length, 0);
    assert.deepEqual(
      acceptOnly.valves.byCandidate['PraiseZhu/ai-workspace#187'].metrics.skippedAcceptOnly.map((s) => s.ref),
      ['PraiseZhu/ai-workspace#174'],
    );

    // 独立 issue 端到端：已有已合并 PR 且无开着 PR → 跳过范围重叠和热点文件；尚无 PR 或读 timeline 失败 → 仍提醒
    const standaloneBody = [
      '> 独立 issue · 执行类型 逻辑',
      '## 目标\n独立项',
      '## 范围\n- `skills/approve-exec/SKILL.md`：同范围',
      '## 不做\n- 无',
      '## 依赖\n无',
      '## 验收标准\n- [ ] SC1 通过。验证：unit',
    ].join('\n\n');
    const runStandalone = (stMode) => {
      const gh = (args) => {
        const key = args.join(' ');
        if (key === 'api repos/PraiseZhu/ai-workspace/issues/187') {
          return { number: 187, state: 'open', title: '候选：碰热点文件', body: candBody };
        }
        if (key === 'api repos/PraiseZhu/ai-workspace/issues/187/sub_issues?per_page=100') return [];
        if (key === 'api repos/PraiseZhu/ai-workspace/issues/187/comments?per_page=100&page=1') return [];
        if (key === 'api repos/PraiseZhu/ai-workspace/issues/205') {
          return { number: 205, state: 'open', title: '独立在推进项', body: standaloneBody };
        }
        if (key === 'api repos/PraiseZhu/ai-workspace/issues/205/sub_issues?per_page=100') return [];
        if (key === 'api repos/PraiseZhu/ai-workspace/issues/205/comments?per_page=100&page=1') return [charterComment];
        if (key === 'api repos/PraiseZhu/ai-workspace/issues/205/timeline?per_page=100&page=1') {
          if (stMode === 'timeline_error') throw new Error('simulated standalone timeline 502');
          if (stMode === 'no_pr') return [];
          return [
            {
              event: 'cross-referenced',
              source: {
                issue: {
                  body: '任务 issue：PraiseZhu/ai-workspace#205',
                  pull_request: { url: 'https://api.github.com/repos/PraiseZhu/ai-workspace/pulls/305' },
                },
              },
            },
          ];
        }
        if (key === 'api repos/PraiseZhu/ai-workspace/pulls/305') {
          return { number: 305, state: 'closed', merged_at: '2026-12-13T00:00:00Z', head: { sha: 'b'.repeat(40) }, html_url: 'https://github.com/PraiseZhu/ai-workspace/pull/305' };
        }
        if (key.startsWith('api repos/PraiseZhu/ai-workspace/pulls?state=open')) return [];
        throw new Error(`unexpected gh: ${key}`);
      };
      gh.__login = 'PraiseZhu';
      return runDispatch({
        dryRun: true,
        stateDir: dir,
        boardClient: makeBoard('https://github.com/PraiseZhu/ai-workspace/issues/205', '独立在推进项'),
        ghForOwner: () => gh,
        collectors: commonCollectors,
      });
    };

    const stMerged = runStandalone('merged');
    assert.deepEqual(stMerged.toDispatch.map((d) => d.ref), ['PraiseZhu/ai-workspace#187']);
    assert.deepEqual(
      stMerged.valves.byCandidate['PraiseZhu/ai-workspace#187'].metrics.skippedAcceptOnly.map((s) => s.ref),
      ['PraiseZhu/ai-workspace#205'],
    );
    const stNoPr = runStandalone('no_pr');
    assert.equal(stNoPr.toDispatch.length, 1);
    assert.equal(stNoPr.queued.length, 0);
    assert.match(stNoPr.toDispatch[0].message, /热点文件/);
    const stErr = runStandalone('timeline_error');
    assert.equal(stErr.toDispatch.length, 1);
    assert.equal(stErr.queued.length, 0);
    assert.match(stErr.toDispatch[0].message, /热点文件/);

    // GraphQL 批量路径（gh.__supportsGraphql = true）：正常返回全合并时放行，GraphQL 抛错或 errors 非空时仍按占用处理
    const runGraphql = (gqlMode) => {
      const gh = (args) => {
        const key = args.join(' ');
        if (key === 'api repos/PraiseZhu/ai-workspace/issues/187') {
          return { number: 187, state: 'open', title: '候选：碰热点文件', body: candBody };
        }
        if (key === 'api repos/PraiseZhu/ai-workspace/issues/187/sub_issues?per_page=100') return [];
        if (key === 'api repos/PraiseZhu/ai-workspace/issues/187/comments?per_page=100&page=1') return [];
        if (key === 'api repos/PraiseZhu/ai-workspace/issues/174') {
          return { number: 174, state: 'open', title: '[总] 只剩统计的总 issue', body: '## 目标\nx' };
        }
        if (key === 'api repos/PraiseZhu/ai-workspace/issues/174/comments?per_page=100&page=1') return [charterComment];
        if (key === 'api repos/PraiseZhu/ai-workspace/issues/174/sub_issues?per_page=100') {
          return [
            { number: 175, state: 'closed', body: closedChildBody, repository_url: 'https://api.github.com/repos/PraiseZhu/ai-workspace' },
          ];
        }
        if (args[0] === 'api' && args[1] === 'graphql') {
          if (gqlMode === 'error') throw new Error('simulated graphql 502');
          if (gqlMode === 'gql_errors') return { errors: [{ message: 'partial error' }], data: null };
          return {
            data: {
              repository: {
                issue: {
                  timelineItems: { pageInfo: { hasNextPage: false }, nodes: [] },
                  subIssues: {
                    pageInfo: { hasNextPage: false },
                    nodes: [
                      {
                        number: 175,
                        repository: { nameWithOwner: 'PraiseZhu/ai-workspace' },
                        timelineItems: {
                          pageInfo: { hasNextPage: false },
                          nodes: [
                            {
                              source: {
                                __typename: 'PullRequest',
                                number: 301,
                                state: gqlMode === 'open_pr' ? 'OPEN' : 'MERGED',
                                merged: gqlMode !== 'open_pr',
                                headRefOid: 'a'.repeat(40),
                                url: 'https://github.com/PraiseZhu/ai-workspace/pull/301',
                                body: '任务 issue：PraiseZhu/ai-workspace#175',
                                repository: { nameWithOwner: 'PraiseZhu/ai-workspace' },
                              },
                            },
                          ],
                        },
                      },
                    ],
                  },
                },
              },
            },
          };
        }
        if (key === 'api repos/PraiseZhu/ai-workspace/pulls/301/files?per_page=100&page=1') {
          return [{ filename: 'skills/approve-exec/SKILL.md' }];
        }
        if (key.startsWith('api repos/PraiseZhu/ai-workspace/pulls?state=open')) return [];
        throw new Error(`unexpected gh: ${key}`);
      };
      gh.__login = 'PraiseZhu';
      gh.__supportsGraphql = true;
      return runDispatch({
        dryRun: true,
        stateDir: dir,
        boardClient: makeBoard('https://github.com/PraiseZhu/ai-workspace/issues/174', '[总] 只剩统计的总 issue'),
        ghForOwner: () => gh,
        collectors: commonCollectors,
      });
    };

    const gqlOk = runGraphql('merged');
    assert.deepEqual(gqlOk.toDispatch.map((d) => d.ref), ['PraiseZhu/ai-workspace#187']);
    const gqlOpen = runGraphql('open_pr');
    assert.equal(gqlOpen.toDispatch.length, 1);
    assert.equal(gqlOpen.valves.byCandidate['PraiseZhu/ai-workspace#187'].unknown, false);
    assert.match(gqlOpen.toDispatch[0].message, /热点文件/);
    const gqlErr = runGraphql('error');
    assert.equal(gqlErr.toDispatch.length, 1);
    assert.match(gqlErr.toDispatch[0].message, /热点文件/);
    const gqlErrorsField = runGraphql('gql_errors');
    assert.equal(gqlErrorsField.toDispatch.length, 1);
    assert.match(gqlErrorsField.toDispatch[0].message, /热点文件/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#326 SC1/SC3/SC4 端到端: 跨仓在推总 issue 按开着 PR 改动文件核对热点文件，读取失败 提醒自查，无热点候选不拉 PR 文件', () => {
  const dir = makeTempDir('dispatch-hot-file-326-');
  try {
    const charterPayload = {
      schema: 'approve-exec/charter@1',
      lead_session: `${'a'.repeat(64)}::sess-255`,
      merge: { auto_request: true, bases: ['main'] },
      conflict: { same_file: 'serial' },
      prereview: 'feature',
      early_start: false,
      max_parallel: 4,
      manual_test: '用户',
      user_words: '批准执行',
    };
    const charterComment = {
      id: 1,
      user: { login: 'PraiseZhu' },
      body: `批准执行章程\n<!-- approve-exec:charter v1 ${JSON.stringify(charterPayload)} -->`,
    };
    const childBody = [
      '> 属于总 issue PraiseZhu/project-skills#255 · 执行类型 逻辑',
      '## 目标\n视频工坊试片',
      '## 范围\n- `skills/video-studio/**`：试片脚本',
      '## 不做\n- 无',
      '## 依赖\n无',
      '## 验收标准\n- [ ] SC1 通过。验证：unit',
    ].join('\n\n');
    const makeCandBody = (scope) => [
      '> 独立 issue · 执行类型 逻辑',
      '## 目标\n候选改动',
      `## 范围\n- \`${scope}\`：改动`,
      '## 不做\n- 无',
      '## 依赖\n无',
      '## 验收标准\n- [ ] SC1 通过。验证：unit',
    ].join('\n\n');

    let author = 'PraiseZhu';
    const boardClient = {
      graphql: (query) => {
        if (query.includes('projectV2')) return { user: { projectV2: { id: 'PVT_1', fields: { nodes: [] } } } };
        return {
          node: {
            items: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                {
                  id: 'PVTI_CAND',
                  content: {
                    url: 'https://github.com/PraiseZhu/ai-workspace/issues/314',
                    title: '候选：改 approve-exec 文档',
                    state: 'OPEN',
                    createdAt: '2026-12-17T01:00:00Z',
                    updatedAt: '2026-12-17T01:00:00Z',
                    author: { login: author },
                    assignees: { nodes: [] },
                    labels: { nodes: [] },
                  },
                  kind: null,
                  status: { name: 'Todo' },
                  group: { optionId: 'g1', name: 'Praise Issue' },
                  prs: { text: '' },
                  priority: { name: 'P2' },
                  acceptance: null,
                  verdict: { text: '' },
                },
                {
                  id: 'PVTI_ACTIVE',
                  content: {
                    url: 'https://github.com/PraiseZhu/project-skills/issues/255',
                    title: '[总] 视频工坊终版',
                    state: 'OPEN',
                    createdAt: '2026-12-10T01:00:00Z',
                    updatedAt: '2026-12-17T00:00:00Z',
                    author: { login: 'PraiseZhu' },
                    assignees: { nodes: [] },
                    labels: { nodes: [] },
                  },
                  kind: null,
                  status: { name: 'In Progress' },
                  group: { optionId: 'g1', name: 'Praise Issue' },
                  prs: { text: '' },
                  priority: { name: 'P1' },
                  acceptance: null,
                  verdict: { text: '' },
                },
              ],
            },
          },
        };
      },
    };
    const collectors = {
      readRepoCard: (repo) => (repo.toLowerCase() === 'praisezhu/ai-workspace'
        ? { hot_files: [{ path: 'skills/approve-exec/SKILL.md', why: '热点文件' }] }
        : null),
      repoMergeQueue: (repo) => ({ ok: true, repo, openNonDraftToMainCount: 0 }),
      praiseCloudSessions: () => ({ ok: true, count: 2 }),
      machineHeadroom: () => ({ ok: true, m3max: { ok: true, freeMemPercent: 60, load1m: 2 }, m4pro: { ok: true, freeMemPercent: 80 } }),
      buildPendingAccept: () => ({ ok: true, count: 0, pendingHandoffs: [], pendingPremergePrs: [] }),
      githubRateLimit: () => ({ ok: true, core: { limit: 5000, remaining: 4900 } }),
    };

    const runScenario = ({
      candScope = 'skills/approve-exec/SKILL.md',
      prFilesMode = 'unrelated',
      childState = 'open',
      childBodyText = childBody,
    } = {}) => {
      let prFilesCalls = 0;
      const gh = (args) => {
        const key = args.join(' ');
        if (key === 'api repos/PraiseZhu/ai-workspace/issues/314') {
          return { number: 314, state: 'open', title: '候选', body: makeCandBody(candScope) };
        }
        if (key === 'api repos/PraiseZhu/ai-workspace/issues/314/sub_issues?per_page=100') return [];
        if (key === 'api repos/PraiseZhu/ai-workspace/issues/314/comments?per_page=100&page=1') {
          return [{ id: 1, user: { login: 'PraiseZhu' }, created_at: '2026-12-18T00:00:00Z',
            body: '批准执行 PraiseZhu/ai-workspace#314' }];
        }
        if (key === 'api repos/PraiseZhu/project-skills/issues/255') {
          return { number: 255, state: 'open', title: '[总] 视频工坊终版', body: '## 目标\nx' };
        }
        if (key === 'api repos/PraiseZhu/project-skills/issues/255/comments?per_page=100&page=1') return [charterComment];
        if (key === 'api repos/PraiseZhu/project-skills/issues/255/sub_issues?per_page=100') {
          return [{ number: 291, state: childState, body: childBodyText, repository_url: 'https://api.github.com/repos/PraiseZhu/ai-workspace' }];
        }
        if (key === 'api repos/PraiseZhu/project-skills/issues/255/timeline?per_page=100&page=1') return [];
        if (key === 'api repos/PraiseZhu/ai-workspace/issues/291/timeline?per_page=100&page=1') {
          return [{
            event: 'cross-referenced',
            source: {
              issue: {
                body: '任务 issue：PraiseZhu/ai-workspace#291',
                pull_request: { url: 'https://api.github.com/repos/PraiseZhu/ai-workspace/pulls/325' },
              },
            },
          }];
        }
        if (key === 'api repos/PraiseZhu/ai-workspace/pulls/325') {
          return { number: 325, state: 'open', merged_at: null, head: { sha: 'c'.repeat(40) }, html_url: 'https://github.com/PraiseZhu/ai-workspace/pull/325' };
        }
        if (key === 'api repos/PraiseZhu/ai-workspace/pulls/325/files?per_page=100&page=1') {
          prFilesCalls += 1;
          if (prFilesMode === 'error') throw new Error('simulated pr files 503');
          if (prFilesMode === 'hot') return [{ filename: 'skills/video-studio/SKILL.md' }, { filename: 'skills/approve-exec/SKILL.md' }];
          if (prFilesMode === 'renamed') return [{ filename: 'skills/approve-exec/SKILL-new.md', previous_filename: 'skills/approve-exec/SKILL.md', status: 'renamed' }];
          return [{ filename: 'skills/video-studio/SKILL.md' }];
        }
        if (key.startsWith('api repos/PraiseZhu/ai-workspace/pulls?state=open')) return [];
        if (key.startsWith('api repos/PraiseZhu/project-skills/pulls?state=open')) return [];
        throw new Error(`unexpected gh: ${key}`);
      };
      gh.__login = 'PraiseZhu';
      const report = runDispatch({ dryRun: true, stateDir: dir, boardClient, ghForOwner: () => gh, collectors });
      return { report, prFilesCalls };
    };

    // SC1: 开着 PR #325 只改 video-studio → 放行 #314
    const unrelated = runScenario({ prFilesMode: 'unrelated' });
    assert.deepEqual(unrelated.report.toDispatch.map((d) => d.ref), ['PraiseZhu/ai-workspace#314']);
    assert.equal(unrelated.prFilesCalls, 1);

    // SC3: 开着 PR #325 改到热点文件 → 提醒并命中 (c)
    const hot = runScenario({ prFilesMode: 'hot' });
    assert.equal(hot.report.toDispatch.length, 1);
    assert.equal(hot.report.valves.byCandidate['PraiseZhu/ai-workspace#314'].unknown, false);
    assert.match(hot.report.toDispatch[0].message, /热点文件/);
    assert.match(hot.report.toDispatch[0].message, /\(c\)/);

    author = 'other';
    for (const [prFilesMode, pattern] of [['hot', /热点文件.*\(c\)/], ['error', /读取失败，开工前自查/]]) {
      const { message } = runScenario({ prFilesMode }).report.toDispatch[0];
      assert.match(message, /仅按本人在根单的明确授权/);
      assert.ok(!message.includes(STANDING_AUTHORIZATION_TEXT));
      assert.match(message, pattern);
    }
    author = 'PraiseZhu';

    // 重命名热点文件（previous_filename）→ 同样命中 (c)
    const renamed = runScenario({ prFilesMode: 'renamed' });
    assert.equal(renamed.report.toDispatch.length, 1);
    assert.match(renamed.report.toDispatch[0].message, /\(c\)/);

    // SC4: 拉取 PR #325 改动文件失败 → 提醒自查
    const err = runScenario({ prFilesMode: 'error' });
    assert.equal(err.report.toDispatch.length, 1);
    assert.equal(err.report.valves.byCandidate['PraiseZhu/ai-workspace#314'].unknown, false);
    assert.match(err.report.toDispatch[0].message, /读取失败，开工前自查/);

    // 审查 P2 回归：跨仓子 issue 已关闭（scopesByRepo 为空）但 PR #325 仍开着
    const closedChildErr = runScenario({ childState: 'closed', prFilesMode: 'error' });
    assert.equal(closedChildErr.report.toDispatch.length, 1);
    assert.equal(closedChildErr.report.valves.byCandidate['PraiseZhu/ai-workspace#314'].unknown, false);
    assert.match(closedChildErr.report.toDispatch[0].message, /读取失败，开工前自查/);

    const closedChildUnrelated = runScenario({ childState: 'closed', prFilesMode: 'unrelated' });
    assert.deepEqual(closedChildUnrelated.report.toDispatch.map((d) => d.ref), ['PraiseZhu/ai-workspace#314']);

    // 审查 P2 回归：跨仓开着的子 issue 缺少「范围」段且 PR #325 文件读取失败 → 仍 提醒自查
    const noScopeChildErr = runScenario({
      childState: 'open',
      childBodyText: '> 属于总 issue PraiseZhu/project-skills#255\n\n## 目标\n无范围子项',
      prFilesMode: 'error',
    });
    assert.equal(noScopeChildErr.report.toDispatch.length, 1);
    assert.equal(noScopeChildErr.report.valves.byCandidate['PraiseZhu/ai-workspace#314'].unknown, false);
    assert.match(noScopeChildErr.report.toDispatch[0].message, /读取失败，开工前自查/);

    // 候选不碰热点文件 → 不拉取 PR 改动文件，直接放行
    const noHot = runScenario({ candScope: 'skills/other/a.mjs' });
    assert.deepEqual(noHot.report.toDispatch.map((d) => d.ref), ['PraiseZhu/ai-workspace#314']);
    assert.equal(noHot.prFilesCalls, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#229 SC1/SC2: 缺界面稿发 1 条补界面稿并 24h 去重（同状态文件），等确认 v2 不发消息，dispatch-run.py 与 SKILL.md 同步', () => {
  const dir = makeTempDir('dispatch-ui-confirm-');
  try {
    const file = stateFilePath(dir);
    const t0 = Date.now() - 60_000;
    const missingRef = 'xindong/cindy-mivo-plugin#301';
    const waitingRef = 'xindong/cindy-mivo-plugin#302';
    const parentRef = 'PraiseZhu/ai-workspace#310';

    const items = [
      makeBoardItem({
        url: 'https://github.com/xindong/cindy-mivo-plugin/issues/301',
        title: '交互弹窗改版',
        kind: null,
        labels: [],
        priority: 'P1',
      }),
      makeBoardItem({
        url: 'https://github.com/xindong/cindy-mivo-plugin/issues/302',
        title: '已有 v2 稿等确认',
        kind: null,
        labels: [],
        priority: 'P1',
      }),
      makeBoardItem({
        url: 'https://github.com/PraiseZhu/ai-workspace/issues/310',
        title: '[总] 含缺稿子 issue 的总任务',
        priority: 'P2',
      }),
    ];

    const readBatchStatus = (ref) => {
      if (ref === missingRef) {
        return { ok: true, items: [{ ref, state: 'needs_ui_confirm', reason: '缺界面稿' }] };
      }
      if (ref === waitingRef) {
        return { ok: true, items: [{ ref, state: 'needs_ui_confirm', reason: '等确认 v2' }] };
      }
      return {
        ok: true,
        items: [
          { ref: 'PraiseZhu/ai-workspace#311', state: 'needs_ui_confirm', reason: '缺界面稿' },
          { ref: 'PraiseZhu/ai-workspace#312', state: 'needs_ui_confirm', reason: '等确认 v1' },
        ],
      };
    };

    const first = selectCandidates(items, {
      now: t0,
      readCharter: (ref) => ({ ok: true, root: ref, charter: null }),
      readBatchStatus,
    });
    assert.equal(first.candidates.length, 0);
    assert.equal(first.needs_format.length, 0);
    assert.deepEqual(first.excluded.map((e) => [e.ref, e.reason]), [
      [missingRef, 'needs_ui_confirm'],
      [waitingRef, 'needs_ui_confirm'],
      [parentRef, 'needs_ui_confirm'],
    ]);
    // 只有缺界面稿的 2 条进 needs_ui_mockup，等确认 v2 不发消息
    assert.deepEqual(first.needs_ui_mockup.map((n) => n.ref), [missingRef, parentRef]);
    assert.equal(first.needs_ui_mockup[0].target, 'BUILD');
    assert.equal(first.needs_ui_mockup[0].message, `补界面稿 ${missingRef}\n${missingRef}: 缺界面稿\n派界面执行会话出稿时须附尾注：${BUILD_DISPATCH_FOOTER}`);
    assert.equal(first.needs_ui_mockup[1].message, `补界面稿 ${parentRef}\nPraiseZhu/ai-workspace#311: 缺界面稿\n派界面执行会话出稿时须附尾注：${BUILD_DISPATCH_FOOTER}`);
    assert.equal(formatNeedsUiMockupReason([{ ref: missingRef, reason: '缺界面稿' }]), `${missingRef}: 缺界面稿`);
    assert.equal(formatNeedsUiMockupMessage(missingRef, `${missingRef}: 缺界面稿`), first.needs_ui_mockup[0].message);

    const summary = formatDispatchSummary({
      candidates: [],
      toDispatch: [],
      queued: [],
      needs_format: [],
      needs_ui_mockup: first.needs_ui_mockup,
      valves: { closed: [], disabled: [] },
    });
    assert.match(summary, /待补界面稿 2 条/);

    // 写同一个 dispatch-state.json：与 dispatched、needs_format 互不覆盖
    markNeedsFormat(file, ['PraiseZhu/ai-workspace#901'], { now: t0 });
    markDispatched(file, ['PraiseZhu/ai-workspace#902'], { now: t0 + 1000 });
    markNeedsUiMockup(file, [missingRef], { now: t0 + 2000 });
    const loaded = readDispatchState(file);
    assert.equal(loaded.ok, true);
    assert.equal(loaded.needs_format['PraiseZhu/ai-workspace#901'], t0);
    assert.equal(loaded.dispatched['PraiseZhu/ai-workspace#902'], t0 + 1000);
    assert.equal(loaded.needs_ui_mockup[missingRef], t0 + 2000);

    // 24 小时内再跑不重发
    const within24h = selectCandidates([items[0]], {
      now: t0 + 12 * 3600_000,
      dispatchedCache: loaded.dispatched,
      needsFormatCache: loaded.needs_format,
      needsUiMockupCache: loaded.needs_ui_mockup,
      readCharter: (ref) => ({ ok: true, root: ref, charter: null }),
      readBatchStatus,
    });
    assert.equal(within24h.needs_ui_mockup.length, 0);
    assert.equal(within24h.excluded[0].reason, 'needs_ui_confirm');
    assert.match(within24h.excluded[0].detail, /24 小时内已通知补界面稿/);

    // 超过 24 小时可再发
    const after24h = selectCandidates([items[0]], {
      now: t0 + 2000 + DEDUPE_WINDOW_MS + 1,
      dispatchedCache: loaded.dispatched,
      needsFormatCache: loaded.needs_format,
      needsUiMockupCache: loaded.needs_ui_mockup,
      readCharter: (ref) => ({ ok: true, root: ref, charter: null }),
      readBatchStatus,
    });
    assert.deepEqual(after24h.needs_ui_mockup.map((n) => n.ref), [missingRef]);

    // 确认后变为 dispatchable → 即使在 needs_ui_mockup 24h 状态里也能正常入选
    const confirmed = selectCandidates([items[0]], {
      now: t0 + 10 * 60_000,
      dispatchedCache: loaded.dispatched,
      needsFormatCache: loaded.needs_format,
      needsUiMockupCache: loaded.needs_ui_mockup,
      readCharter: (ref) => ({ ok: true, root: ref, charter: null }),
      readBatchStatus: (ref) => ({ ok: true, items: [{ ref, state: 'dispatchable' }] }),
    });
    assert.deepEqual(confirmed.candidates.map((c) => c.ref), [missingRef]);
    assert.equal(confirmed.needs_ui_mockup.length, 0);

    // dispatch-run.py 发送「补界面稿」并落盘 needs_ui_mockup，保留已有 needs_format / dispatched
    const pyScript = `
import importlib.util, json
from pathlib import Path

spec = importlib.util.spec_from_file_location("dispatch_run", ${JSON.stringify(DISPATCH_RUN_PY)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

sdir = Path(${JSON.stringify(dir)})
calls = []
class FakeClient:
    def call(self, method, params):
        calls.append((method, params))
        if method == "host.capabilities":
            return {"granted": ["sessions.dispatch"]}
        if method == "sessions.dispatch":
            return {"ok": True}
        raise AssertionError(method)

class FakeProc:
    def __init__(self, stdout):
        self.returncode = 0
        self.stdout = json.dumps(stdout, ensure_ascii=False)
        self.stderr = ""

fake_report = {
    "candidates": [],
    "toDispatch": [],
    "needs_format": [],
    "needs_ui_mockup": [
        {
            "ref": ${JSON.stringify(parentRef)},
            "reason": "PraiseZhu/ai-workspace#311: 缺界面稿",
        },
    ],
    "queued": [],
    "valves": {"closed": [], "disabled": []},
    "summaryText": "待补界面稿 1 条",
}

res = mod.run_once(
    client=FakeClient(),
    dry_run=False,
    target_session_id="build-session",
    state_dir_path=sdir,
    runner=lambda *a, **kw: FakeProc(fake_report),
)
state = json.loads((sdir / mod.STATE_FILE_NAME).read_text(encoding="utf-8"))
print(json.dumps({"res": res, "calls": calls, "state": state}, ensure_ascii=False))
`;
    const pyOut = execFileSync('python3', ['-c', pyScript], { encoding: 'utf8' });
    const parsed = JSON.parse(pyOut);
    assert.deepEqual(parsed.res.needs_ui_mockup, [parentRef]);
    const dispatchCalls = parsed.calls.filter(([m]) => m === 'sessions.dispatch');
    assert.equal(dispatchCalls.length, 1);
    assert.equal(dispatchCalls[0][1].message, `补界面稿 ${parentRef}\nPraiseZhu/ai-workspace#311: 缺界面稿`);
    assert.ok(parsed.state.needs_ui_mockup[parentRef].ts > 0);
    assert.ok(parsed.state.needs_format['PraiseZhu/ai-workspace#901'].ts > 0, '写 needs_ui_mockup 时须保留 needs_format');

    // 损坏的 needs_ui_mockup 字段 fail-closed
    writeFileSync(file, '{"dispatched": {}, "needs_format": {}, "needs_ui_mockup": null}', 'utf8');
    assert.equal(readDispatchState(file).ok, false);

    // SKILL.md 同步写明补界面稿和开 lead / 直派前补记决策表
    const skill = readFileSync(SKILL_MD_PATH, 'utf8');
    for (const phrase of [
      '## 看板派单来的补界面稿',
      '补界面稿 <owner/repo#号>',
      'BUILD 自己出稿，或派一个界面执行会话出稿',
      '存进演示站',
      '写「界面稿」段',
      '确认界面稿 v<N>（评论链接）',
      '等你确认的界面稿',
      'BUILD 在补稿',
    ]) {
      assert.ok(skill.includes(phrase), `skills/build-accept/SKILL.md 缺少「${phrase}」`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#242 SC1: P3 独立 issue 与总 issue 进候选且排在 P0–P2 之后；P0–P2 结果不变；挂 hold、指派他人的 P3 仍排除', () => {
  const now = Date.parse('2026-12-15T15:00:00Z');
  const items = [
    // P3 总 issue（创建时间最早，用于证明排序仍按 P0→P1→P2→P3，P3 排最后）
    makeBoardItem({
      url: 'https://github.com/PraiseZhu/ai-workspace/issues/401',
      title: '[总] P3 总任务',
      priority: 'P3',
      createdAt: '2026-12-01T00:00:00Z',
    }),
    // P3 独立 issue
    makeBoardItem({
      url: 'https://github.com/xindong/cindy-mivo-plugin/issues/402',
      title: 'P3 独立任务',
      kind: null,
      labels: [],
      priority: 'P3',
      createdAt: '2026-12-02T00:00:00Z',
    }),
    // P0–P2 保持不变
    makeBoardItem({
      url: 'https://github.com/PraiseZhu/ai-workspace/issues/403',
      title: '[总] P2 总任务',
      priority: 'P2',
      createdAt: '2026-12-05T00:00:00Z',
    }),
    makeBoardItem({
      url: 'https://github.com/PraiseZhu/ai-workspace/issues/404',
      title: '[总] P1 总任务',
      priority: 'P1',
      createdAt: '2026-12-06T00:00:00Z',
    }),
    makeBoardItem({
      url: 'https://github.com/PraiseZhu/ai-workspace/issues/405',
      title: '[总] P0 总任务',
      priority: 'P0',
      createdAt: '2026-12-07T00:00:00Z',
    }),
    // 挂 hold 的 P3 仍排除
    makeBoardItem({
      url: 'https://github.com/PraiseZhu/ai-workspace/issues/406',
      title: '[总] 挂 hold 的 P3',
      priority: 'P3',
      labels: ['总issue', 'hold'],
    }),
    // 指派给他人的 P3 仍排除
    makeBoardItem({
      url: 'https://github.com/PraiseZhu/ai-workspace/issues/407',
      title: '指派给别人的 P3',
      kind: null,
      labels: [],
      priority: 'P3',
      assignees: ['teammate'],
    }),
    // 非用户本人建的 P3 仍排除
    makeBoardItem({
      url: 'https://github.com/PraiseZhu/ai-workspace/issues/409',
      title: '他人建的 P3',
      kind: null,
      labels: [],
      priority: 'P3',
      author: 'other-user',
    }),
    // 不在授权仓范围内的 P3 仍排除
    makeBoardItem({
      url: 'https://github.com/xindong/mivo-canvas-plugin/issues/410',
      title: '旧仓 P3',
      kind: null,
      labels: [],
      priority: 'P3',
    }),
    // 未填优先级仍按 priority_excluded 排除，说明写 P0–P3
    makeBoardItem({
      url: 'https://github.com/PraiseZhu/ai-workspace/issues/408',
      title: '空优先级任务',
      kind: null,
      labels: [],
      priority: null,
    }),
  ];

  const { candidates, excluded } = selectCandidates(items, {
    now,
    readCharter: (ref) => ({ ok: true, root: ref, charter: null }),
    readBatchStatus: (ref) => ({ ok: true, items: [{ ref, state: 'dispatchable' }] }),
  });

  assert.deepEqual(
    candidates.map((c) => c.ref),
    [
      'PraiseZhu/ai-workspace#401',
      'xindong/cindy-mivo-plugin#402',
      'PraiseZhu/ai-workspace#403',
      'PraiseZhu/ai-workspace#404',
      'PraiseZhu/ai-workspace#405',
    ],
  );

  const excludedByRef = Object.fromEntries(excluded.map((e) => [e.ref, e]));
  assert.equal(excludedByRef['PraiseZhu/ai-workspace#406']?.reason, 'hold_label');
  assert.equal(excludedByRef['PraiseZhu/ai-workspace#407']?.reason, 'assigned_to_others');
  assert.equal(excludedByRef['PraiseZhu/ai-workspace#409']?.reason, 'not_owner_author');
  assert.equal(excludedByRef['xindong/mivo-canvas-plugin#410']?.reason, 'repo_excluded');
  assert.equal(excludedByRef['PraiseZhu/ai-workspace#408']?.reason, 'priority_excluded');
  assert.match(excludedByRef['PraiseZhu/ai-workspace#408']?.detail ?? '', /P0–P3/);
  assert.doesNotMatch(excludedByRef['PraiseZhu/ai-workspace#408']?.detail ?? '', /P0–P2/);

  // 排序：P0 → P1 → P2 → P3（P3 同档按创建时间早优先，且排在所有 P0–P2 之后）
  const ordered = sortCandidates(candidates);
  assert.deepEqual(
    ordered.map((c) => c.ref),
    [
      'PraiseZhu/ai-workspace#405',
      'PraiseZhu/ai-workspace#404',
      'PraiseZhu/ai-workspace#403',
      'PraiseZhu/ai-workspace#401',
      'xindong/cindy-mivo-plugin#402',
    ],
  );

  // 阀门全开时同轮按 P0→P1→P2→P3 顺序输出，派单消息附 2026-12-15 追加句
  const repoValves = {
    'praisezhu/ai-workspace': checkRepoMergeQueueValve({ ok: true, repo: 'PraiseZhu/ai-workspace', openNonDraftToMainCount: 0 }),
    'xindong/cindy-mivo-plugin': checkRepoMergeQueueValve({ ok: true, repo: 'xindong/cindy-mivo-plugin', openNonDraftToMainCount: 0 }),
  };
  const openPlan = planDispatch({
    candidates,
    activeRoots: [],
    globalValves: allGlobalValvesOpen(),
    repoValves,
  });
  assert.deepEqual(
    openPlan.toDispatch.map((d) => d.ref),
    [
      'PraiseZhu/ai-workspace#405',
      'PraiseZhu/ai-workspace#404',
      'PraiseZhu/ai-workspace#403',
      'PraiseZhu/ai-workspace#401',
      'xindong/cindy-mivo-plugin#402',
    ],
  );
  assert.ok(openPlan.toDispatch[3].message.includes('（2026-12-15 用户追加：P3 以后也自动开工）'));
});

test('#240 SC7：dispatch-run.py 缺 local-values.json 时拒绝缺 BUILD 会话 ID', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-run-sc7-'));
  try {
    const pyScript = [
      'import importlib.util, sys',
      'spec = importlib.util.spec_from_file_location("dispatch_run", sys.argv[1])',
      'mod = importlib.util.module_from_spec(spec)',
      'spec.loader.exec_module(mod)',
      'calls = []',
      'class FakeClient:',
      '    def call(self, method, params=None):',
      '        calls.append((method, params))',
      '        if method == "host.capabilities": return {"granted": ["usage.read", "sessions.dispatch"]}',
      '        return {"ok": True}',
      'c = FakeClient()',
      'try:',
      '    mod.run_once(client=c, dry_run=False, target_session_id="")',
      '    raise SystemExit("expected DispatchRunError")',
      'except mod.DispatchRunError as e:',
      '    assert "local-values.json" in str(e), str(e)',
      'print("SC7_DISPATCH_OK")',
    ].join('\n');
    const dispatchRunPy = fileURLToPath(new URL('../scripts/dispatch-run.py', import.meta.url));
    const proc = spawnSync('python3', ['-c', pyScript, dispatchRunPy], {
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: dir,
        AI_WORKSPACE_LOCAL_VALUES: join(dir, 'missing.json'),
        BUILD_ACCEPT_TARGET_SESSION_ID: '',
        BUILD_ACCEPT_OPUS_DEVICE_ID: '',
      },
    });
    assert.equal(proc.status, 0, proc.stderr + proc.stdout);
    assert.match(proc.stdout, /SC7_DISPATCH_OK/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('首行声明父单的候选即使看板无父子关系也不单独派发', () => {
  const item = makeBoardItem({ title: '待开发', labels: [], kind: null });
  const result = selectCandidates([item], {
    owner: 'PraiseZhu',
    readCharter: () => ({ ok: true, charter: null }),
    readBatchStatus: () => ({ ok: true, declared_parent: 'demo/root#1', items: [{ state: 'dispatchable' }] }),
  });
  assert.equal(result.candidates.length, 0);
  assert.equal(result.excluded[0].reason, 'child_issue');
});

import { startRequest } from '../scripts/start.mjs';
import { decideAuthorization } from '../../approve-exec/scripts/charter.mjs';

test('#522 SC1 缺授权单的开工章程没有额外权限', () => {
  const acceptor = `${'b'.repeat(64)}::build`;
  const request = startRequest({
    root: 'PraiseZhu/example#1', device: 'local', acceptor, userWords: '普通开工',
    childCount: 0, gh: () => ({ number: 1, title: '派单', body: '> 独立 issue · 执行类型 逻辑' }),
  });
  const charter = JSON.parse(request.message.split('\n')[1].slice('章程：'.length));
  assert.equal(charter.mode, 'direct');
  assert.equal(charter.authorization, undefined);
  for (const action of ['admin-merge', 'change-ci', 'local-gate']) {
    assert.equal(decideAuthorization(charter.authorization, { action, repo: 'PraiseZhu/example', target: 'main',
      evidence: { weakenTests: false, skipReview: false, failedCheck: false, overBudget: false,
        irreversibleDelete: false, forceMain: false, outsideMessage: false, falsePositive: true,
        issuePassed: true, bodyPassed: true, documented: true, stoppedService: true, onlyBlocker: true,
        othersPassed: true, personal: true, requiredPreserved: true, before: 1, after: 1 } }), null);
  }
});

test('#522 SC2 优先级补格式去重不影响修好后开工', () => {
  const item = makeBoardItem({ priority: null });
  const options = { readCharter: () => ({ charter: null }), readBatchStatus: () => ({ items: [{ state: 'dispatchable' }] }) };
  const [notice] = selectCandidates([item], options).needs_format;
  const cached = { ...options, needsFormatCache: { [notice.ref]: Date.now() } };
  assert.equal(selectCandidates([item], cached).needs_format.length, 0);
  assert.equal(selectCandidates([{ ...item, priority: 'P1' }], cached).candidates.length, 1);
});

test('#522 SC3 章程、状态连续失败第三轮提醒，投递失败重试，成功后只发一次，恢复清零', () => {
  const item = makeBoardItem();
  let previous = {};
  for (let round = 1; round <= 6; round++) {
    const result = selectCandidates([item], {
      readCharter: () => round === 1 ? { ok: false } : { charter: null },
      readBatchStatus: () => round < 6 ? { ok: false } : { items: [{ state: 'dispatchable' }] },
    });
    assert.equal(result.candidates.length, Number(round === 6));
    const plan = planReadFailures(result.excluded, previous);
    assert.equal(plan.alerts.length, Number(round === 3 || round === 4));
    previous = plan.failures;
    if (round === 4) previous[plan.alerts[0].ref.toLowerCase()].notified = true;
  }
  assert.deepEqual(previous, {});
});

test('#522 SC5 每个排除原因必须有处理方式', () => {
  const source = readFileSync(new URL('../scripts/dispatch.mjs', import.meta.url), 'utf8');
  const reasons = [...source.matchAll(/excluded\.push\(\{([\s\S]*?)\}\);/g)].map(match => {
    const key = match[1].match(/reason:\s*['"]([^'"]+)['"]/);
    assert.ok(key, match[1]);
    return key[1];
  });
  assert.deepEqual(new Set(reasons), new Set(Object.keys(EXCLUSION_POLICY)));
  for (const policy of Object.values(EXCLUSION_POLICY)) assert.ok(['skip', 'notify', 'retry'].includes(policy));
  assert.throws(() => planReadFailures([{ reason: 'unknown' }]), /未归类/);
});

test('#522 SC3 宿主只返回目标和唤醒方式时也保存通知结果，明确失败则保留重试', () => {
  const dir = makeTempDir();
  try {
    const code = `
import importlib.util, json, sys
from pathlib import Path
from types import SimpleNamespace
spec = importlib.util.spec_from_file_location("dispatch_run", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
folder = Path(sys.argv[2])
ref = "demo/repo#1"
def runner(*args, **kwargs):
    plan = {"failures": {ref: {"count": 3, "notified": False}},
            "alerts": [{"ref": ref, "message": "test"}]}
    return SimpleNamespace(returncode=0, stdout=json.dumps({"readFailures": plan}))
class Client:
    def call(self, method, params):
        if method == "host.capabilities":
            return {"granted": ["sessions.dispatch"]}
        assert method == "sessions.dispatch" and params["target_session_id"] == "build"
        return receipt
for receipt, expected in [
    ({"target_session_id": "build", "wake_kind": "queued"}, True),
    ({"target_session_id": "build", "wake_kind": "resumed"}, True),
    ({"ok": True}, True),
    ({"ok": False, "target_session_id": "build", "wake_kind": "queued"}, False),
    ({}, False), (None, False),
]:
    result = mod.run_once(client=Client(), target_session_id="build", state_dir_path=folder, runner=runner)
    state = json.loads((folder / "dispatch-read-failures.json").read_text())
    assert state[ref]["notified"] is expected, (receipt, result)
    assert result["read_alerts"] == ([ref] if expected else [])
    assert bool(result["failed"]) != expected
`;
    execFileSync('python3', ['-B', '-c', code, DISPATCH_RUN_PY, dir], { env: { ...process.env, HOME: dir } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#566 已有 PR 或执行方时同根只接管一次，不进派发队列', () => {
  const item = makeBoardItem();
  for (const state of ['needs_owner', 'in_progress']) {
    const result = selectCandidates([item, item], {
      readCharter: () => ({ charter: null }),
      readBatchStatus: () => ({ items: [{ state }] }),
    });
    assert.equal(result.candidates.length, 0);
    assert.equal(result.takeovers.length, 1);
  }
});

test('#566 组织仓网页 PR 分开扫描，单项失败不漏扫，跨仓暂停不接管', async () => {
  const { scanOwnerPrs } = await import('../scripts/dispatch.mjs');
  const queue = new Map();
  const pr = (number, body='') => ({number,body,user:{login:'PraiseZhu'},repository_url:'https://api.github.com/repos/xindong/example'});
  const readers = owner => ([, path]) => {
    if (path.startsWith('search/')) return {items:owner==='xindong'?[pr(1,'任务 issue：PraiseZhu/app#1'),pr(2),pr(3,'任务 issue：PraiseZhu/app#3')]:[]};
    if (owner==='PraiseZhu' && path.endsWith('issues/3')) return {labels:[{name:'hold'}],user:{login:'PraiseZhu'}};
    throw Error('暂时读不到');
  };
  scanOwnerPrs(readers,'PraiseZhu',{},Date.now(),queue);
  assert.deepEqual([...queue.keys()],['xindong/example#2']);
});

test('兄弟单实际撞文件时不派单，24 小时内只发一次补格式',async()=>{
  const {batchStatus}=await import('../../approve-exec/scripts/batch.mjs');
  const {parentFixture,ghFrom,REPO,childBody}=await import('../../approve-exec/tests/fixtures/issues/build.mjs');
  const f=parentFixture();
  const rows=f[`api repos/${REPO}/issues/10/sub_issues?per_page=100`];
  rows.length=2;
  for (const row of rows) {
    row.body=childBody({scope:['- `shared.js`：入口']})+'\n## 真实环境\n不涉及：本地\n';
    row.created_at='2030-01-01';
  }
  const repo='PraiseZhu/ai-workspace';
  const fixture=JSON.parse(JSON.stringify(f).replaceAll(REPO,repo));
  const ref=repo+'#10';
  const item=makeBoardItem({url:'https://github.com/'+repo+'/issues/10',title:'[总] 共享文件',priority:'P2'});
  const start=Date.parse('2030-01-02');
  const run=(now,needsFormatCache={})=>selectCandidates([item],{
    now,needsFormatCache,readCharter:()=>({ok:true,root:ref,charter:null}),
    readBatchStatus:issueRef=>batchStatus({gh:ghFrom(fixture),issueRef}),
  });
  const first=run(start);
  assert.equal(first.candidates.length,0);
  assert.equal(first.excluded[0].reason,'batch_status_invalid');
  assert.equal(first.needs_format.length,1);
  assert.match(first.needs_format[0].message,/^补格式 .*#10[\s\S]*shared\.js/);
  const sent={[ref]:start};
  assert.equal(run(start+86400000-1,sent).needs_format.length,0);
  assert.equal(run(start+86400000+1,sent).needs_format.length,1);
});

test('#644 重叠时派发并提示合并顺序，硬依赖仍排队', () => {
  const repo = 'PraiseZhu/ai-workspace';
  const file = 'skills/approve-exec/SKILL.md';
  const candidate = { repo, ref: repo + '#2', scopes: [file], priority: 'P1' };
  const plan = planDispatch({
    candidates: [candidate, { ...candidate, ref: repo + '#3', dependencies: [repo + '#1'] }],
    activeRoots: [{ repo, ref: repo + '#1', scopes: ['skills/approve-exec/**'], openPrFiles: [file] }],
    openIssueRefs: new Set([repo + '#1']),
    repoCardsByRepo: { [repo]: { hot_files: [{ path: file, why: '共享执行入口' }] } },
    globalValves: allGlobalValvesOpen(),
    repoValves: { [repo.toLowerCase()]: checkRepoMergeQueueValve({ ok: true, repo, openNonDraftToMainCount: 0 }) },
  });
  assert.deepEqual(plan.toDispatch.map(d => d.ref), [candidate.ref]);
  assert.equal(plan.queued[0].blockedBy[0].valve, 'dependency');
  for (const text of [plan.toDispatch[0].message, formatDispatchSummary({ ...plan, candidates: [candidate] })]) {
    for (const part of [repo + '#1', file, '(a)', '共享执行入口', '范围重叠', '后合的一方先同步 main 再推']) {
      assert.ok(text.includes(part), text);
    }
    assert.doesNotMatch(text, /code_overlap/);
  }
});

test('#644 立即交接只附加提醒，不转发旧授权', async () => {
  const { handoff } = await import('../scripts/lib/board-handoff.mjs');
  const ref = 'PraiseZhu/example#7';
  const comments = [{ user: { login: 'PraiseZhu' }, body: '批准执行 ' + ref, created_at: '2026-01-02' }];
  const gh = args => {
    if (args[1] !== '-X') return [...comments];
    const comment = { id: 2, user: { login: 'PraiseBuild[bot]' }, body: args.at(-1).slice(5), created_at: new Date().toISOString() };
    comments.push(comment);
    return comment;
  };
  gh.__login = 'PraiseZhu';
  const reminder = '与 PraiseZhu/example#8 同改 a.js：后合的一方先同步 main 再推';
  const result = handoff(ref, {
    ghForOwner: () => gh,
    sync: () => ({ ref, title: '[总] 样本', state: 'OPEN', author: 'other', body: '', labels: [], assignees: [], createdAt: '2026-01-01' }),
    charter: () => ({ ok: true, charter: null }),
    plan: () => ({ toDispatch: [{ ref, target: 'BUILD', message: STANDING_AUTHORIZATION_TEXT, reminders: [reminder] }] }),
  });
  assert.equal(result.message, `批准执行 ${ref}。仅按本人在根单的明确授权办理，先核实最新正文及归属。\n${reminder}`);
});

test('#675 SC10：真实选择器按补件动作和正文版本过滤，正文变更可再次派发', () => {
  for (const [state, list, cache] of [['invalid','needs_format','needsFormatCache'], ['needs_ui_confirm','needs_ui_mockup','needsUiMockupCache']]) {
    const select = (body, history = {}) => selectCandidates([
      { ...makeBoardItem({ url:'https://github.com/PraiseZhu/ai-workspace/issues/160', title:'补件', priority:'P1' }), body },
    ], {
      readCharter: () => ({ok:true, charter:null}),
      readBatchStatus: ref => ({ok:true, items:[{ref, state, reason:'缺界面稿'}]}),
      [cache]:history,
    })[list];
    const [first] = select('正文一');
    assert.match(first.bodyVersion, /^[a-f0-9]{64}$/);
    const history = { [first.ref + '|' + first.bodyVersion]:Date.now() };
    assert.equal(select('正文一', history).length, 0);
    assert.notEqual(select('正文二', history)[0].bodyVersion, first.bodyVersion);
  }
});

test('#706 SC1：看板优先级为空时按正文优先级兜底参与派单，看板有值以看板为准，正文也无则要求补格式', () => {
  const baseOpts = {
    readCharter: () => ({ ok: true, charter: null }),
    readBatchStatus: (ref) => ({ ok: true, items: [{ ref, state: 'dispatchable' }] }),
  };

  // 1) 看板优先级为空 + 正文含「优先级：P2（…）」-> 按 P2 进候选，不发补格式
  const fallbackRes = selectCandidates(
    [{
      ...makeBoardItem({ url: 'https://github.com/PraiseZhu/ai-workspace/issues/7061', priority: null }),
      body: '> 独立 issue\n\n优先级：P2（依据：边角小修）\n',
    }],
    baseOpts,
  );
  assert.equal(fallbackRes.candidates.length, 1);
  assert.equal(fallbackRes.candidates[0].priority, 'P2');
  assert.equal(fallbackRes.needs_format.length, 0);
  assert.equal(fallbackRes.excluded.length, 0);

  // 2) 看板 item.body 缺失时通过 readBody 拉正文兜底
  let readBodyCalls = 0;
  const viaReadBody = selectCandidates(
    [makeBoardItem({ url: 'https://github.com/PraiseZhu/ai-workspace/issues/7062', priority: '' })],
    {
      ...baseOpts,
      readBody: () => {
        readBodyCalls += 1;
        return '优先级：P1（依据：重要）';
      },
    },
  );
  assert.equal(readBodyCalls, 1);
  assert.equal(viaReadBody.candidates.length, 1);
  assert.equal(viaReadBody.candidates[0].priority, 'P1');
  assert.equal(viaReadBody.needs_format.length, 0);

  // 3) 看板优先级非空时以看板为准（不让正文覆盖用户手改值）
  const boardWins = selectCandidates(
    [{
      ...makeBoardItem({ url: 'https://github.com/PraiseZhu/ai-workspace/issues/7063', priority: 'P0' }),
      body: '优先级：P3（依据：旧正文）',
    }],
    baseOpts,
  );
  assert.equal(boardWins.candidates.length, 1);
  assert.equal(boardWins.candidates[0].priority, 'P0');

  // 4) 看板为空且正文也无优先级 -> 照旧排除并要求补格式
  const missingBoth = selectCandidates(
    [{
      ...makeBoardItem({ url: 'https://github.com/PraiseZhu/ai-workspace/issues/7064', priority: null }),
      body: '> 独立 issue\n\n```\n优先级：P1\n```\n',
    }],
    baseOpts,
  );
  assert.equal(missingBoth.candidates.length, 0);
  assert.equal(missingBoth.needs_format.length, 1);
  assert.equal(missingBoth.excluded[0].reason, 'priority_excluded');
});

test('#706 SC2：dispatch.mjs --help / -h 只打印用法并退出 0，不读看板、不写状态、不发消息', () => {
  const DISPATCH_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'dispatch.mjs');
  for (const flag of ['--help', '-h']) {
    let dispatchCalls = 0;
    let markCalls = 0;
    let out = '';
    const code = runDispatchCli([flag], {
      stdout: { write: (s) => { out += s; } },
      runDispatch: () => { dispatchCalls += 1; return {}; },
      markDispatched: () => { markCalls += 1; return { dispatched: {} }; },
      markNeedsFormat: () => { markCalls += 1; return { needs_format: {} }; },
      markNeedsUiMockup: () => { markCalls += 1; return { needs_ui_mockup: {} }; },
    });
    assert.equal(code, 0);
    assert.equal(out, DISPATCH_USAGE);
    assert.equal(dispatchCalls, 0);
    assert.equal(markCalls, 0);
  }

  const fakeBin = mkdtempSync(join(tmpdir(), 'dispatch-help-bin-'));
  const stateDir = mkdtempSync(join(tmpdir(), 'dispatch-help-state-'));
  const callLog = join(fakeBin, 'calls.log');
  try {
    const fakeGh = join(fakeBin, 'gh');
    writeFileSync(fakeGh, `#!/bin/sh\necho "gh $*" >> "${callLog}"\nexit 99\n`, 'utf8');
    chmodSync(fakeGh, 0o755);
    for (const flag of ['--help', '-h']) {
      const res = spawnSync(process.execPath, [DISPATCH_SCRIPT, flag], {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
          BUILD_ACCEPT_STATE_DIR: stateDir,
        },
      });
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stderr, '');
      assert.ok(res.stdout.includes('用法：'), res.stdout);
      assert.ok(res.stdout.includes('--help'), res.stdout);
      assert.equal(existsSync(callLog), false, `${flag} 不得调用 gh`);
      assert.deepEqual(readdirSync(stateDir), [], `${flag} 不得写状态文件`);
    }
  } finally {
    rmSync(fakeBin, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('#706 审查回归(P1)：dispatch.mjs 通过管道输出超过 64 KiB 的 JSON 报告时自然退出不截断', () => {
  const DISPATCH_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'dispatch.mjs');
  const stateDir = mkdtempSync(join(tmpdir(), 'dispatch-large-pipe-'));
  try {
    const refs = Array.from({ length: 2500 }, (_, i) => `PraiseZhu/ai-workspace#${10000 + i}`);
    const res = spawnSync(process.execPath, [DISPATCH_SCRIPT, '--mark-dispatched', refs.join(','), '--state-dir', stateDir], {
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024,
    });
    assert.equal(res.status, 0, res.stderr);
    assert.ok(Buffer.byteLength(res.stdout, 'utf8') > 65536, '测试输出必须大于 64 KiB 才能验证管道排空');
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.marked.length, 2500);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('#776 SC2：同一轮里 3 处要读同一 issue 的评论/正文/子单时，模拟 gh 只被调用 1 次，且写操作与 rate_limit 不缓存', () => {
  assert.equal(isCacheableGhRead(['api', 'repos/PraiseZhu/ai-workspace/issues/776/comments?per_page=100&page=1']), true);
  assert.equal(isCacheableGhRead(['api', 'graphql', '-f', 'query=query{viewer{login}}']), true);
  assert.equal(isCacheableGhRead(['api', 'graphql', '-f', 'query=mutation{addComment{id}}']), false);
  assert.equal(isCacheableGhRead(['api', '-X', 'POST', 'repos/PraiseZhu/ai-workspace/issues/776/comments', '-f', 'body=hi']), false);
  assert.equal(isCacheableGhRead(['api', 'rate_limit']), false);

  // 直接验证 createCachedGhFactory 对 3 次同评论读取只穿透 1 次且返回副本防串改
  let rawHits = 0;
  const cachedFactory = createCachedGhFactory(() => {
    const fn = (args) => {
      rawHits += 1;
      if (args[1] === 'rate_limit') return { resources: { core: { limit: 5000, remaining: 4999 - rawHits } } };
      return [{ id: 1, body: 'hello' }];
    };
    fn.owner = 'PraiseZhu';
    fn.__login = 'PraiseZhu';
    return fn;
  });
  const cachedGh = cachedFactory('PraiseZhu');
  const r1 = cachedGh(['api', 'repos/PraiseZhu/ai-workspace/issues/10/comments?per_page=100&page=1']);
  r1.push({ id: 999, body: 'mutated' });
  const r2 = cachedGh(['api', 'repos/praisezhu/ai-workspace/issues/10/comments?per_page=100&page=1']);
  const r3 = cachedGh(['api', 'repos/PraiseZhu/ai-workspace/issues/10/comments?per_page=100&page=1']);
  assert.equal(rawHits, 1, '同评论 3 次读取只应调用底层 gh 1 次');
  assert.equal(r2.length, 1, '缓存返回副本不应被上一次调用方的原地修改污染');
  assert.equal(r3.length, 1);
  cachedGh(['api', 'rate_limit']);
  cachedGh(['api', 'rate_limit']);
  assert.equal(rawHits, 3, 'rate_limit 每次都应穿透读取最新额度');

  // 端到端验证 runDispatch 内 3 处读取同一 issue #701 的评论（readCharter + scanOwnerPrs/owned + collectBuildPendingAccept）
  const dir = makeTempDir('dispatch-dedup-776-');
  try {
    const charterBody = '批准执行章程：2026-12-26\n\n<!-- approve-exec:charter v1 {"schema":"approve-exec/charter@1","merge":{"auto_request":true,"bases":["main"]},"conflict":{"same_file":"serial"},"prereview":"feature","early_start":true,"max_parallel":4,"manual_test":"用户","user_words":"批准执行","lead_session":"local:m3max@PraiseZhu/ai-workspace#701","acceptor_session":"local:build","mode":"direct","authorization":{"entries":[],"admin":false,"changeCI":false}} -->';
    const rootBody = [
      '> 独立 issue · 执行类型 逻辑',
      '优先级：P1（依据：测试）',
      '## 目标\n目标',
      '## 范围\n- `skills/demo/x.mjs`：改',
      '## 不做\n- 无',
      '## 依赖\n无',
      '## 验收标准\n- [ ] SC1 通过。验证：unit',
    ].join('\n\n');

    const boardClient = {
      graphql(query) {
        if (query.includes('projectV2')) {
          return {
            user: {
              projectV2: {
                id: 'PVT_dedup',
                updatedAt: '2026-12-26T00:00:00Z',
                fields: { nodes: [] },
              },
            },
          };
        }
        return {
          node: {
            items: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [{
                id: 'PVTI_701',
                status: { name: 'In Progress' },
                priority: { name: 'P1' },
                kind: null,
                group: { optionId: 'g1', name: 'Praise Issue' },
                prs: { text: '' },
                acceptance: null,
                verdict: { text: '' },
                content: {
                  url: 'https://github.com/PraiseZhu/ai-workspace/issues/701',
                  title: '正在推进的独立单',
                  body: rootBody,
                  state: 'OPEN',
                  createdAt: '2026-12-26T01:00:00Z',
                  updatedAt: '2026-12-26T01:05:00Z',
                  author: { login: 'PraiseZhu' },
                  labels: { nodes: [] },
                  assignees: { nodes: [] },
                },
              }],
            },
          },
        };
      },
    };

    const callCounts = new Map();
    const fakeGh = (args) => {
      const key = args.join(' ');
      callCounts.set(key, (callCounts.get(key) ?? 0) + 1);
      if (key === 'api repos/PraiseZhu/ai-workspace/issues/701/comments?per_page=100&page=1') {
        return [{ id: 101, user: { login: 'PraiseZhu' }, body: charterBody, created_at: '2026-12-26T01:05:00Z' }];
      }
      if (key === 'api repos/PraiseZhu/ai-workspace/issues/701') {
        return {
          number: 701,
          state: 'open',
          title: '正在推进的独立单',
          body: rootBody,
          user: { login: 'PraiseZhu' },
          labels: [],
          assignees: [],
        };
      }
      if (key === 'api repos/PraiseZhu/ai-workspace/issues/701/sub_issues?per_page=100') return [];
      if (key === 'api repos/PraiseZhu/ai-workspace/issues/701/timeline?per_page=100&page=1') return [];
      if (key.startsWith('api search/issues?')) {
        if (key.includes('user%3APraiseZhu')) {
          return {
            total_count: 1,
            incomplete_results: false,
            items: [{
              number: 901,
              repository_url: 'https://api.github.com/repos/PraiseZhu/ai-workspace',
              user: { login: 'PraiseZhu' },
              labels: [],
              assignees: [],
              body: '任务 issue：PraiseZhu/ai-workspace#701',
            }],
          };
        }
        return { total_count: 0, incomplete_results: false, items: [] };
      }
      if (key === 'api rate_limit') return { resources: { core: { limit: 5000, remaining: 4800 } } };
      throw new Error(`unexpected gh: ${key}`);
    };
    fakeGh.owner = 'PraiseZhu';
    fakeGh.__login = 'PraiseZhu';

    const report = runDispatch({
      dryRun: true,
      stateDir: dir,
      boardClient,
      ghForOwner: () => fakeGh,
      collectors: {
        praiseCloudSessions: () => ({ ok: true, count: 2 }),
        machineHeadroom: () => ({ ok: true, m3max: { ok: true, freeMemPercent: 50, load1m: 2 }, m4pro: { ok: true, freeMemPercent: 80 } }),
        // 故意不 mock buildPendingAccept，让真实 collectBuildPendingAccept 也走 ghByOwner 读取 #701 评论（第 3 处）
      },
    });

    assert.deepEqual(report.activeRoots, ['PraiseZhu/ai-workspace#701']);
    assert.equal(
      callCounts.get('api repos/PraiseZhu/ai-workspace/issues/701/comments?per_page=100&page=1'),
      1,
      'readCharter + scanOwnerPrs(owned) + collectBuildPendingAccept 3 处读同一 issue 评论时，底层 gh 只应被调用 1 次',
    );
    assert.equal(
      callCounts.get('api repos/PraiseZhu/ai-workspace/issues/701'),
      1,
      '同一轮多处读同一 issue 正文时，底层 gh 只应被调用 1 次',
    );
    assert.equal(
      callCounts.get('api repos/PraiseZhu/ai-workspace/issues/701/sub_issues?per_page=100'),
      1,
      '同一轮多处读同一 issue 子单时，底层 gh 只应被调用 1 次',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#776 SC2：开有界并发预取（乱序完成）时，输出的 toDispatch、queued、excluded 与串行完全一致，且预取失败自动回退', async () => {
  assert.equal(resolveReadConcurrency(undefined), DEFAULT_READ_CONCURRENCY);
  assert.equal(resolveReadConcurrency('1'), 1);
  assert.equal(resolveReadConcurrency('99'), MAX_READ_CONCURRENCY);
  assert.equal(resolveReadConcurrency('bad'), DEFAULT_READ_CONCURRENCY);

  const dir = makeTempDir('dispatch-concurrency-776-');
  try {
    const charterBody = '批准执行章程：2026-12-26\n\n<!-- approve-exec:charter v1 {"schema":"approve-exec/charter@1","merge":{"auto_request":true,"bases":["main"]},"conflict":{"same_file":"serial"},"prereview":"feature","early_start":true,"max_parallel":4,"manual_test":"用户","user_words":"批准执行","lead_session":"local:m3max@PraiseZhu/ai-workspace#801","acceptor_session":"local:build","mode":"direct","authorization":{"entries":[],"admin":false,"changeCI":false}} -->';
    const makeBody = (scope, dep = '无') => [
      '> 独立 issue · 执行类型 逻辑',
      '## 目标\n目标',
      `## 范围\n- \`${scope}\`：改`,
      '## 不做\n- 无',
      `## 依赖\n${dep}`,
      '## 验收标准\n- [ ] SC1 通过。验证：unit',
      '## 真实环境\n不涉及：离线单测',
      '## 授权单\n{"entries":[]}',
    ].join('\n\n');

    const charterBody808 = '批准执行章程：2026-12-26\n\n<!-- approve-exec:charter v1 {"schema":"approve-exec/charter@1","merge":{"auto_request":true,"bases":["main"]},"conflict":{"same_file":"serial"},"prereview":"feature","early_start":true,"max_parallel":4,"manual_test":"用户","user_words":"批准执行","lead_session":"local:m3max@PraiseZhu/ai-workspace#808","acceptor_session":"local:build","mode":"direct","authorization":{"entries":[],"admin":false,"changeCI":false}} -->';
    const issues = {
      801: { title: '在推根单', priority: 'P1', status: 'In Progress', createdAt: '2026-12-20T01:00:00Z', body: makeBody('skills/a.mjs'), comments: [{ id: 1, user: { login: 'PraiseZhu' }, body: charterBody }], state: 'OPEN' },
      802: { title: '候选 P0 可派', priority: 'P0', status: 'Todo', createdAt: '2026-12-21T01:00:00Z', body: makeBody('skills/b.mjs'), comments: [], state: 'OPEN' },
      803: { title: '候选 P1 可派', priority: 'P1', status: 'Todo', createdAt: '2026-12-22T01:00:00Z', body: makeBody('skills/c.mjs'), comments: [], state: 'OPEN' },
      804: { title: '候选 P1 依赖排队', priority: 'P1', status: 'Todo', createdAt: '2026-12-23T01:00:00Z', body: makeBody('skills/d.mjs', '等 PraiseZhu/ai-workspace#801 合入后再开工'), comments: [], state: 'OPEN' },
      805: { title: '候选 P2 依赖排队', priority: 'P2', status: 'Todo', createdAt: '2026-12-24T01:00:00Z', body: makeBody('skills/e.mjs', '等 PraiseZhu/ai-workspace#801 合入后再开工'), comments: [], state: 'OPEN' },
      806: { title: '无优先级排除', priority: null, status: 'Todo', createdAt: '2026-12-25T01:00:00Z', body: makeBody('skills/f.mjs'), comments: [], state: 'OPEN' },
      807: { title: '挂 hold 排除', priority: 'P1', status: 'Todo', createdAt: '2026-12-26T01:00:00Z', body: makeBody('skills/g.mjs'), comments: [], state: 'OPEN', labels: ['hold'] },
      808: { title: '已有章程待回退补读', priority: 'P1', status: 'Todo', createdAt: '2026-12-22T12:00:00Z', body: makeBody('skills/h.mjs'), comments: [{ id: 8081, user: { login: 'PraiseZhu' }, body: charterBody808 }], state: 'OPEN' },
    };

    const boardClient = {
      graphql(query) {
        if (query.includes('projectV2')) {
          return { user: { projectV2: { id: 'PVT_c', updatedAt: '2026-12-26T00:00:00Z', fields: { nodes: [] } } } };
        }
        return {
          node: {
            items: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: Object.entries(issues).map(([num, cfg]) => ({
                id: `PVTI_${num}`,
                status: { name: cfg.status },
                priority: cfg.priority ? { name: cfg.priority } : null,
                kind: null,
                group: { optionId: 'g1', name: 'Praise Issue' },
                prs: { text: '' },
                acceptance: null,
                verdict: { text: '' },
                content: {
                  url: `https://github.com/PraiseZhu/ai-workspace/issues/${num}`,
                  title: cfg.title,
                  body: cfg.body,
                  state: cfg.state,
                  createdAt: cfg.createdAt,
                  updatedAt: cfg.createdAt,
                  author: { login: 'PraiseZhu' },
                  labels: { nodes: (cfg.labels ?? []).map((name) => ({ name })) },
                  assignees: { nodes: [] },
                },
              })),
            },
          },
        };
      },
    };

    const respond = (args) => {
      const key = args.join(' ');
      const mComment = /^api repos\/PraiseZhu\/ai-workspace\/issues\/(\d+)\/comments\?per_page=100&page=1$/.exec(key);
      if (mComment) return issues[Number(mComment[1])].comments;
      const mSub = /^api repos\/PraiseZhu\/ai-workspace\/issues\/(\d+)\/sub_issues\?per_page=100$/.exec(key);
      if (mSub) return [];
      const mTimeline = /^api repos\/PraiseZhu\/ai-workspace\/issues\/(\d+)\/timeline\?per_page=100&page=1$/.exec(key);
      if (mTimeline) return [];
      const mIssue = /^api repos\/PraiseZhu\/ai-workspace\/issues\/(\d+)$/.exec(key);
      if (mIssue) {
        const num = Number(mIssue[1]);
        const cfg = issues[num];
        return { number: num, state: 'open', title: cfg.title, body: cfg.body, user: { login: 'PraiseZhu' }, labels: [], assignees: [] };
      }
      if (key.startsWith('api repos/PraiseZhu/ai-workspace/pulls?')) return [];
      if (key.startsWith('api search/issues?')) return { total_count: 0, incomplete_results: false, items: [] };
      if (key === 'api rate_limit') return { resources: { core: { limit: 5000, remaining: 4900 } } };
      throw new Error(`unexpected gh: ${key}`);
    };

    const sharedCollectors = {
      repoMergeQueue: (repo) => ({ ok: true, repo, openNonDraftToMainCount: 0 }),
      praiseCloudSessions: () => ({ ok: true, count: 2 }),
      machineHeadroom: () => ({ ok: true, m3max: { ok: true, freeMemPercent: 50, load1m: 2 }, m4pro: { ok: true, freeMemPercent: 80 } }),
      buildPendingAccept: () => ({ ok: true, count: 0, pendingHandoffs: [], pendingPremergePrs: [] }),
      githubRateLimit: () => ({ ok: true, core: { limit: 5000, remaining: 4900 } }),
    };

    const fixedNow = Date.parse('2026-12-26T12:00:00Z');

    // 1) 串行基线（concurrency = 1）
    const serialGh = (args) => respond(args);
    serialGh.owner = 'PraiseZhu';
    serialGh.__login = 'PraiseZhu';
    const serial = await runDispatchAsync({
      dryRun: true,
      now: fixedNow,
      stateDir: dir,
      boardClient,
      ghForOwner: () => serialGh,
      concurrency: 1,
      collectors: sharedCollectors,
    });

    // 2) 有界并发（concurrency = 4，故意让靠后的 issue 更早完成，验证结果顺序与串行一致；
    //    且对带真实章程评论的 #808 预取抛可重试 HTTP 502，验证仅该条评论回退到同步 gh 补读且读出章程，空数组会直接误派导致断言失败）
    let inFlight = 0;
    let maxInFlight = 0;
    let syncComment808Hits = 0;
    const asyncGh = async (args) => {
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      try {
        const numMatch = /issues\/(\d+)/.exec(String(args[1] ?? ''));
        const num = numMatch ? Number(numMatch[1]) : 805;
        // 编号越靠前延迟越长，强制乱序返回
        const delayMs = Math.max(2, (809 - num) * 6);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        if (String(args[1]).includes('issues/808/comments')) {
          throw new Error('gh: HTTP 502 Bad Gateway');
        }
        return respond(args);
      } finally {
        inFlight -= 1;
      }
    };
    const fallbackSyncGh = (args) => {
      if (String(args[1] ?? '').includes('issues/808/comments')) {
        syncComment808Hits += 1;
      }
      return respond(args);
    };
    fallbackSyncGh.owner = 'PraiseZhu';
    fallbackSyncGh.__login = 'PraiseZhu';

    const concurrent = await runDispatchAsync({
      dryRun: true,
      now: fixedNow,
      stateDir: dir,
      boardClient,
      ghForOwner: () => fallbackSyncGh,
      ghAsyncForOwner: () => asyncGh,
      concurrency: 4,
      collectors: sharedCollectors,
    });

    assert.ok(maxInFlight > 1, `期望发生真实并发，实际 maxInFlight=${maxInFlight}`);
    assert.ok(maxInFlight <= 4, `并发不得超过上限 4，实际 maxInFlight=${maxInFlight}`);
    assert.equal(syncComment808Hits, 1, '预取遇 HTTP 502 的 #808 评论应精确回退到同步 gh 补读 1 次');
    assert.deepEqual(concurrent.toDispatch, serial.toDispatch);
    assert.deepEqual(concurrent.queued, serial.queued);
    assert.deepEqual(concurrent.excluded, serial.excluded);
    assert.deepEqual(concurrent.sameFileConflicts, serial.sameFileConflicts);
    assert.deepEqual(concurrent.activeRoots, serial.activeRoots);
    assert.equal(concurrent.toDispatch.map((x) => x.ref).join(','), 'PraiseZhu/ai-workspace#802,PraiseZhu/ai-workspace#803');
    assert.equal(concurrent.queued.map((x) => x.ref).join(','), 'PraiseZhu/ai-workspace#804,PraiseZhu/ai-workspace#805');
    assert.ok(
      concurrent.excluded.some((x) => x.ref === 'PraiseZhu/ai-workspace#808' && x.reason === 'has_charter'),
      '#808 经同步补读后必须识别为已有章程并记为 has_charter（若误缓存空数组则会误进 toDispatch）',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#776 SC2：预取遇 HTTP 429 与 GraphQL 失败绝不重试或跨波次重发，派单结果与串行一致', async () => {
  const dir = makeTempDir('dispatch-429-parity-776-');
  try {
    const charterBody = '批准执行章程：2026-12-26\n\n<!-- approve-exec:charter v1 {"schema":"approve-exec/charter@1","merge":{"auto_request":true,"bases":["main"]},"conflict":{"same_file":"serial"},"prereview":"feature","early_start":true,"max_parallel":4,"manual_test":"用户","user_words":"批准执行","lead_session":"local:m3max@PraiseZhu/ai-workspace#801","acceptor_session":"local:build","mode":"direct","authorization":{"entries":[],"admin":false,"changeCI":false}} -->';
    const makeBody = (scope) => [
      '> 独立 issue · 执行类型 逻辑',
      '## 目标\n目标',
      `## 范围\n- \`${scope}\`：改`,
      '## 不做\n- 无',
      '## 依赖\n无',
      '## 验收标准\n- [ ] SC1 通过。验证：unit',
      '## 真实环境\n不涉及：离线单测',
      '## 授权单\n{"entries":[]}',
    ].join('\n\n');

    const issues = {
      801: { title: '在推根单', priority: 'P1', status: 'In Progress', createdAt: '2026-12-20T01:00:00Z', body: makeBody('skills/a.mjs'), comments: [{ id: 1, user: { login: 'PraiseZhu' }, body: charterBody }], state: 'OPEN' },
      802: { title: '候选 P0 可派', priority: 'P0', status: 'Todo', createdAt: '2026-12-21T01:00:00Z', body: makeBody('skills/b.mjs'), comments: [], state: 'OPEN' },
      803: { title: '候选 P1 遇 429', priority: 'P1', status: 'Todo', createdAt: '2026-12-22T01:00:00Z', body: makeBody('skills/c.mjs'), comments: [], state: 'OPEN' },
    };

    const boardClient = {
      graphql(query) {
        if (query.includes('projectV2')) {
          return { user: { projectV2: { id: 'PVT_429', updatedAt: '2026-12-26T00:00:00Z', fields: { nodes: [] } } } };
        }
        return {
          node: {
            items: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: Object.entries(issues).map(([num, cfg]) => ({
                id: `PVTI_${num}`,
                status: { name: cfg.status },
                priority: { name: cfg.priority },
                kind: null,
                group: { optionId: 'g1', name: 'Praise Issue' },
                prs: { text: '' },
                acceptance: null,
                verdict: { text: '' },
                content: {
                  url: `https://github.com/PraiseZhu/ai-workspace/issues/${num}`,
                  title: cfg.title,
                  body: cfg.body,
                  state: cfg.state,
                  createdAt: cfg.createdAt,
                  updatedAt: cfg.createdAt,
                  author: { login: 'PraiseZhu' },
                  labels: { nodes: [] },
                  assignees: { nodes: [] },
                },
              })),
            },
          },
        };
      },
    };

    const sharedCollectors = {
      repoMergeQueue: (repo) => ({ ok: true, repo, openNonDraftToMainCount: 0 }),
      praiseCloudSessions: () => ({ ok: true, count: 2 }),
      machineHeadroom: () => ({ ok: true, m3max: { ok: true, freeMemPercent: 50, load1m: 2 }, m4pro: { ok: true, freeMemPercent: 80 } }),
      buildPendingAccept: () => ({ ok: true, count: 0, pendingHandoffs: [], pendingPremergePrs: [] }),
      githubRateLimit: () => ({ ok: true, core: { limit: 5000, remaining: 4900 } }),
    };

    const fixedNow = Date.parse('2026-12-26T12:00:00Z');

    const makeStatefulResponder = () => {
      let comment803Calls = 0;
      let graphqlCalls = 0;
      const respond = (args) => {
        const key = args.join(' ');
        if (args[0] === 'api' && args[1] === 'graphql') {
          graphqlCalls += 1;
          throw new Error('gh: HTTP 429 Too Many Requests');
        }
        if (key === 'api repos/PraiseZhu/ai-workspace/issues/803/comments?per_page=100&page=1') {
          comment803Calls += 1;
          // 第一次 429，如果被错误重试则第二次返回 []（将改变派单结果）
          if (comment803Calls === 1) throw new Error('gh: HTTP 429 Too Many Requests');
          return [];
        }
        const mComment = /^api repos\/PraiseZhu\/ai-workspace\/issues\/(\d+)\/comments\?per_page=100&page=1$/.exec(key);
        if (mComment) return issues[Number(mComment[1])].comments;
        const mSub = /^api repos\/PraiseZhu\/ai-workspace\/issues\/(\d+)\/sub_issues\?per_page=100$/.exec(key);
        if (mSub) return [];
        const mTimeline = /^api repos\/PraiseZhu\/ai-workspace\/issues\/(\d+)\/timeline\?per_page=100&page=1$/.exec(key);
        if (mTimeline) return [];
        const mIssue = /^api repos\/PraiseZhu\/ai-workspace\/issues\/(\d+)$/.exec(key);
        if (mIssue) {
          const num = Number(mIssue[1]);
          const cfg = issues[num];
          return { number: num, state: 'open', title: cfg.title, body: cfg.body, user: { login: 'PraiseZhu' }, labels: [], assignees: [] };
        }
        if (key.startsWith('api repos/PraiseZhu/ai-workspace/pulls?')) return [];
        if (key.startsWith('api search/issues?')) return { total_count: 0, incomplete_results: false, items: [] };
        if (key === 'api rate_limit') return { resources: { core: { limit: 5000, remaining: 4900 } } };
        throw new Error(`unexpected gh: ${key}`);
      };
      return {
        respond,
        counts: () => ({ comment803Calls, graphqlCalls }),
      };
    };

    // 1) 串行基线（模拟 base：429 不重试，#803 记 charter_check_failed，GraphQL 只调 1 次）
    const serialEnv = makeStatefulResponder();
    const serialGh = (args) => serialEnv.respond(args);
    serialGh.owner = 'PraiseZhu';
    serialGh.__login = 'PraiseZhu';
    serialGh.__supportsGraphql = true;
    const serial = await runDispatchAsync({
      dryRun: true,
      now: fixedNow,
      stateDir: dir,
      boardClient,
      ghForOwner: () => serialGh,
      concurrency: 1,
      collectors: sharedCollectors,
    });

    // 2) 有界并发（预取遇 429 必须缓存错误并透传，绝不在波次间或同步阶段重试）
    const concEnv = makeStatefulResponder();
    let sync803Calls = 0;
    let syncGraphqlCalls = 0;
    const concAsyncGh = async (args) => {
      await new Promise((resolve) => setTimeout(resolve, 2));
      return concEnv.respond(args);
    };
    const concSyncGh = (args) => {
      if (String(args[1] ?? '').includes('issues/803/comments')) sync803Calls += 1;
      if (args[0] === 'api' && args[1] === 'graphql') syncGraphqlCalls += 1;
      return concEnv.respond(args);
    };
    concSyncGh.owner = 'PraiseZhu';
    concSyncGh.__login = 'PraiseZhu';
    concSyncGh.__supportsGraphql = true;
    const concurrent = await runDispatchAsync({
      dryRun: true,
      now: fixedNow,
      stateDir: dir,
      boardClient,
      ghForOwner: () => concSyncGh,
      ghAsyncForOwner: () => concAsyncGh,
      concurrency: 4,
      collectors: sharedCollectors,
    });

    assert.equal(serialEnv.counts().comment803Calls, 1);
    assert.equal(concEnv.counts().comment803Calls, 1, 'HTTP 429 评论读取绝不能在预取失败后二次重发');
    assert.equal(sync803Calls, 0, '预取已遇 HTTP 429 的评论不得再回退同步重发');
    assert.equal(serialEnv.counts().graphqlCalls, 1);
    assert.equal(concEnv.counts().graphqlCalls, 1, '持续 HTTP 429 的 GraphQL 关联 PR 查询只能调 1 次，不得跨波次或回退重发');
    assert.equal(syncGraphqlCalls, 0, '预取已遇 HTTP 429 的 GraphQL 不得回退同步重发');
    assert.deepEqual(concurrent.toDispatch, serial.toDispatch);
    assert.deepEqual(concurrent.queued, serial.queued);
    assert.deepEqual(concurrent.excluded, serial.excluded);
    assert.equal(concurrent.toDispatch.length, 0, '429 触发 charter_check_failed 后应与 base 一致阻断本轮派单');
    assert.ok(
      concurrent.excluded.some((x) => x.ref === 'PraiseZhu/ai-workspace#803' && x.reason === 'charter_check_failed'),
      '#803 必须按原逻辑记为 charter_check_failed',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#776 复审回归(P2)：hold 且无章程的在推进单不投机预取正文/子单，不消耗共享重试预算导致有效候选漏派', async () => {
  const dir = makeTempDir('dispatch-hold-budget-776-');
  try {
    const makeBody = (scope) => [
      '> 独立 issue · 执行类型 逻辑',
      '## 目标\n目标',
      `## 范围\n- \`${scope}\`：改`,
      '## 不做\n- 无',
      '## 依赖\n无',
      '## 验收标准\n- [ ] SC1 通过。验证：unit',
      '## 真实环境\n不涉及：离线单测',
      '## 授权单\n{"entries":[]}',
    ].join('\n\n');

    // 三张挂 hold 且无章程的 In Progress 单 + 一张有效 Todo 候选 #904（首读 comments 遇瞬态 HTTP 502，二次成功）
    const issues = {
      901: { title: '挂 hold 在推进 1', priority: 'P1', status: 'In Progress', createdAt: '2026-12-20T01:00:00Z', body: makeBody('skills/h1.mjs'), comments: [], labels: ['hold'], state: 'OPEN' },
      902: { title: '挂 hold 在推进 2', priority: 'P1', status: 'In Progress', createdAt: '2026-12-20T02:00:00Z', body: makeBody('skills/h2.mjs'), comments: [], labels: ['hold'], state: 'OPEN' },
      903: { title: '挂 hold 在推进 3', priority: 'P1', status: 'In Progress', createdAt: '2026-12-20T03:00:00Z', body: makeBody('skills/h3.mjs'), comments: [], labels: ['hold'], state: 'OPEN' },
      904: { title: '有效候选 P1', priority: 'P1', status: 'Todo', createdAt: '2026-12-21T01:00:00Z', body: makeBody('skills/ok.mjs'), comments: [], labels: [], state: 'OPEN' },
    };

    const boardClient = {
      graphql(query) {
        if (query.includes('projectV2')) {
          return { user: { projectV2: { id: 'PVT_hold', updatedAt: '2026-12-26T00:00:00Z', fields: { nodes: [] } } } };
        }
        return {
          node: {
            items: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: Object.entries(issues).map(([num, cfg]) => ({
                id: `PVTI_${num}`,
                status: { name: cfg.status },
                priority: { name: cfg.priority },
                kind: null,
                group: { optionId: 'g1', name: 'Praise Issue' },
                prs: { text: '' },
                acceptance: null,
                verdict: { text: '' },
                content: {
                  url: `https://github.com/PraiseZhu/ai-workspace/issues/${num}`,
                  title: cfg.title,
                  body: cfg.body,
                  state: cfg.state,
                  createdAt: cfg.createdAt,
                  updatedAt: cfg.createdAt,
                  author: { login: 'PraiseZhu' },
                  labels: { nodes: cfg.labels.map((name) => ({ name })) },
                  assignees: { nodes: [] },
                },
              })),
            },
          },
        };
      },
    };

    const sharedCollectors = {
      repoMergeQueue: (repo) => ({ ok: true, repo, openNonDraftToMainCount: 0 }),
      praiseCloudSessions: () => ({ ok: true, count: 2 }),
      machineHeadroom: () => ({ ok: true, m3max: { ok: true, freeMemPercent: 50, load1m: 2 }, m4pro: { ok: true, freeMemPercent: 80 } }),
      buildPendingAccept: () => ({ ok: true, count: 0, pendingHandoffs: [], pendingPremergePrs: [] }),
      githubRateLimit: () => ({ ok: true, core: { limit: 5000, remaining: 4900 } }),
    };

    const fixedNow = Date.parse('2026-12-26T12:00:00Z');
    let speculativeHoldBodyOrSubCalls = 0;
    let candidate904CommentCalls = 0;

    const respond = (args, { isAsync = false } = {}) => {
      const key = args.join(' ');
      if (/^api repos\/PraiseZhu\/ai-workspace\/issues\/90[123](?:\/sub_issues\?per_page=100)?$/.test(key)) {
        speculativeHoldBodyOrSubCalls += 1;
        // 若被错误投机预取，返回 502 消耗重试预算
        throw new Error('gh: HTTP 502 Bad Gateway');
      }
      if (key === 'api repos/PraiseZhu/ai-workspace/issues/904/comments?per_page=100&page=1') {
        candidate904CommentCalls += 1;
        if (isAsync && candidate904CommentCalls === 1) {
          throw new Error('gh: HTTP 502 Bad Gateway');
        }
        return [];
      }
      const mComment = /^api repos\/PraiseZhu\/ai-workspace\/issues\/(\d+)\/comments\?per_page=100&page=1$/.exec(key);
      if (mComment) return issues[Number(mComment[1])].comments;
      const mSub = /^api repos\/PraiseZhu\/ai-workspace\/issues\/(\d+)\/sub_issues\?per_page=100$/.exec(key);
      if (mSub) return [];
      const mIssue = /^api repos\/PraiseZhu\/ai-workspace\/issues\/(\d+)$/.exec(key);
      if (mIssue) {
        const num = Number(mIssue[1]);
        const cfg = issues[num];
        return { number: num, state: 'open', title: cfg.title, body: cfg.body, user: { login: 'PraiseZhu' }, labels: [], assignees: [] };
      }
      if (key.startsWith('api repos/PraiseZhu/ai-workspace/pulls?')) return [];
      if (key.startsWith('api search/issues?')) return { total_count: 0, incomplete_results: false, items: [] };
      if (key === 'api rate_limit') return { resources: { core: { limit: 5000, remaining: 4900 } } };
      throw new Error(`unexpected gh: ${key}`);
    };

    const concAsyncGh = async (args) => {
      // 让 901/902/903 比 904 更早跑，确保如果投机预取它们会先耗尽共享重试预算
      const delay = String(args[1] ?? '').includes('issues/904') ? 20 : 2;
      await new Promise((resolve) => setTimeout(resolve, delay));
      return respond(args, { isAsync: true });
    };
    const concSyncGh = (args) => respond(args, { isAsync: false });
    concSyncGh.owner = 'PraiseZhu';
    concSyncGh.__login = 'PraiseZhu';

    const report = await runDispatchAsync({
      dryRun: true,
      now: fixedNow,
      stateDir: dir,
      boardClient,
      ghForOwner: () => concSyncGh,
      ghAsyncForOwner: () => concAsyncGh,
      concurrency: 4,
      collectors: sharedCollectors,
    });

    assert.equal(speculativeHoldBodyOrSubCalls, 0, 'hold 且无章程的在推进单绝不能被投机预取正文或子单');
    assert.equal(candidate904CommentCalls, 2, '有效候选 #904 首读 502 应正常回退补读成功');
    assert.deepEqual(report.toDispatch.map((x) => x.ref), ['PraiseZhu/ai-workspace#904']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#776 复审回归(P2-1a/P2-2)：真实默认异步工厂下，普通评论提及 approve-exec:charter 不算合法章程，不耗重试预算且候选 502 可重试派出', async () => {
  const dir = makeTempDir('dispatch-fake-charter-budget-776-');
  try {
    const makeBody = (scope) => [
      '> 独立 issue · 执行类型 逻辑',
      '## 目标\n目标',
      `## 范围\n- \`${scope}\`：改`,
      '## 不做\n- 无',
      '## 依赖\n无',
      '## 验收标准\n- [ ] SC1 通过。验证：unit',
      '## 真实环境\n不涉及：离线单测',
      '## 授权单\n{"entries":[]}',
    ].join('\n\n');

    const nonCharterComments = [
      { id: 1, user: { login: 'stranger' }, body: '这里讨论 approve-exec:charter 格式，不是合法章程' },
      { id: 2, user: { login: 'PraiseZhu' }, body: '普通备注提到 approve-exec:charter 但无合法章程块' },
    ];
    const issues = {
      901: { title: '挂 hold 伪章程 1', priority: 'P1', status: 'In Progress', createdAt: '2026-12-20T01:00:00Z', body: makeBody('skills/h1.mjs'), comments: nonCharterComments, labels: ['hold'], state: 'OPEN' },
      902: { title: '挂 hold 伪章程 2', priority: 'P1', status: 'In Progress', createdAt: '2026-12-20T02:00:00Z', body: makeBody('skills/h2.mjs'), comments: nonCharterComments, labels: ['hold'], state: 'OPEN' },
      903: { title: '挂 hold 伪章程 3', priority: 'P1', status: 'In Progress', createdAt: '2026-12-20T03:00:00Z', body: makeBody('skills/h3.mjs'), comments: nonCharterComments, labels: ['hold'], state: 'OPEN' },
      904: { title: '有效候选 P1', priority: 'P1', status: 'Todo', createdAt: '2026-12-21T01:00:00Z', body: makeBody('skills/ok.mjs'), comments: [], labels: [], state: 'OPEN' },
    };

    const boardClient = {
      graphql(query) {
        if (query.includes('projectV2')) {
          return { user: { projectV2: { id: 'PVT_fake_charter', updatedAt: '2026-12-26T00:00:00Z', fields: { nodes: [] } } } };
        }
        return {
          node: {
            items: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: Object.entries(issues).map(([num, cfg]) => ({
                id: `PVTI_${num}`,
                status: { name: cfg.status },
                priority: { name: cfg.priority },
                kind: null,
                group: { optionId: 'g1', name: 'Praise Issue' },
                prs: { text: '' },
                acceptance: null,
                verdict: { text: '' },
                content: {
                  url: `https://github.com/PraiseZhu/ai-workspace/issues/${num}`,
                  title: cfg.title,
                  body: cfg.body,
                  state: cfg.state,
                  createdAt: cfg.createdAt,
                  updatedAt: cfg.createdAt,
                  author: { login: 'PraiseZhu' },
                  labels: { nodes: cfg.labels.map((name) => ({ name })) },
                  assignees: { nodes: [] },
                },
              })),
            },
          },
        };
      },
    };

    const sharedCollectors = {
      repoMergeQueue: (repo) => ({ ok: true, repo, openNonDraftToMainCount: 0 }),
      praiseCloudSessions: () => ({ ok: true, count: 2 }),
      machineHeadroom: () => ({ ok: true, m3max: { ok: true, freeMemPercent: 50, load1m: 2 }, m4pro: { ok: true, freeMemPercent: 80 } }),
      buildPendingAccept: () => ({ ok: true, count: 0, pendingHandoffs: [], pendingPremergePrs: [] }),
      githubRateLimit: () => ({ ok: true, core: { limit: 5000, remaining: 4900 } }),
    };

    let extraHoldBodyOrSubCalls = 0;
    let async904BodyCalls = 0;
    let sync904BodyCalls = 0;

    const respondSyncPayload = (args) => {
      const key = args.join(' ');
      if (/^api repos\/PraiseZhu\/ai-workspace\/issues\/90[123](?:\/sub_issues\?per_page=100)?$/.test(key)) {
        extraHoldBodyOrSubCalls += 1;
        const err = new Error('Command failed: gh');
        err.stderr = 'gh: Bad Gateway (HTTP 502)';
        throw err;
      }
      const mComment = /^api repos\/PraiseZhu\/ai-workspace\/issues\/(\d+)\/comments\?per_page=100&page=1$/.exec(key);
      if (mComment) return issues[Number(mComment[1])].comments;
      const mSub = /^api repos\/PraiseZhu\/ai-workspace\/issues\/(\d+)\/sub_issues\?per_page=100$/.exec(key);
      if (mSub) return [];
      const mIssue = /^api repos\/PraiseZhu\/ai-workspace\/issues\/(\d+)$/.exec(key);
      if (mIssue) {
        const num = Number(mIssue[1]);
        const cfg = issues[num];
        return { number: num, state: 'open', title: cfg.title, body: cfg.body, user: { login: 'PraiseZhu' }, labels: [], assignees: [] };
      }
      if (key.startsWith('api repos/PraiseZhu/ai-workspace/pulls?')) return [];
      if (key.startsWith('api search/issues?')) return { total_count: 0, incomplete_results: false, items: [] };
      if (key === 'api rate_limit') return { resources: { core: { limit: 5000, remaining: 4900 } } };
      throw new Error(`unexpected gh: ${key}`);
    };

    // 经默认异步工厂的 execFileImpl 边界模拟 gh 子进程：保留真实 defaultAsyncGhFactory 重试与预算循环
    const execFileImpl = (_bin, args, _opts, cb) => {
      const key = args.join(' ');
      setTimeout(() => {
        if (key === 'api repos/PraiseZhu/ai-workspace/issues/904') {
          async904BodyCalls += 1;
          if (async904BodyCalls === 1) {
            const err = new Error('Command failed: gh');
            err.stderr = 'gh: Bad Gateway (HTTP 502)';
            cb(err, '', err.stderr);
            return;
          }
        }
        try {
          const data = respondSyncPayload(args);
          cb(null, JSON.stringify(data), '');
        } catch (err) {
          cb(err, '', err.stderr ?? err.message);
        }
      }, 1);
    };

    const syncGh = (args) => {
      if (args.join(' ') === 'api repos/PraiseZhu/ai-workspace/issues/904') {
        sync904BodyCalls += 1;
      }
      return respondSyncPayload(args);
    };
    syncGh.owner = 'PraiseZhu';
    syncGh.__login = 'PraiseZhu';

    const report = await runDispatchAsync({
      dryRun: true,
      now: Date.parse('2026-12-26T12:00:00Z'),
      stateDir: dir,
      boardClient,
      ghForOwner: () => syncGh,
      ghAsyncOptions: { execFileImpl, envForOwner: () => ({}) },
      retry: { delaysMs: [0, 0] },
      concurrency: 4,
      collectors: sharedCollectors,
    });

    assert.equal(extraHoldBodyOrSubCalls, 0, '仅普通评论提及 approve-exec:charter 的 hold 单不得被预取正文或子单');
    assert.equal(async904BodyCalls, 2, '真实默认异步工厂应对 #904 首次 502 在内部重试 1 次后成功（共调用 gh 2 次）');
    assert.equal(sync904BodyCalls, 0, '异步重试成功后命中缓存，同步消费点不再重复请求 #904 正文');
    assert.deepEqual(report.toDispatch.map((x) => x.ref), ['PraiseZhu/ai-workspace#904']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#776 复审回归(P2-1b/P2-2)：开放 PR 所指已关闭任务不预取评论，且真实默认异步工厂遇 HTTP 429 仅请求 1 次不重试', async () => {
  const dir = makeTempDir('dispatch-closed-pr-task-776-');
  try {
    const makeBody = (scope) => [
      '> 独立 issue · 执行类型 逻辑',
      '## 目标\n目标',
      `## 范围\n- \`${scope}\`：改`,
      '## 不做\n- 无',
      '## 依赖\n无',
      '## 验收标准\n- [ ] SC1 通过。验证：unit',
      '## 真实环境\n不涉及：离线单测',
      '## 授权单\n{"entries":[]}',
    ].join('\n\n');

    const issues = {
      904: { title: '有效候选 P1', priority: 'P1', status: 'Todo', createdAt: '2026-12-21T01:00:00Z', body: makeBody('skills/ok.mjs'), comments: [], labels: [], state: 'OPEN' },
      905: { title: '遇 429 候选 P2', priority: 'P2', status: 'Todo', createdAt: '2026-12-22T01:00:00Z', body: makeBody('skills/rl.mjs'), comments: [], labels: [], state: 'OPEN' },
    };
    const closedPrTasks = [911, 912, 913];

    const boardClient = {
      graphql(query) {
        if (query.includes('projectV2')) {
          return { user: { projectV2: { id: 'PVT_closed_pr', updatedAt: '2026-12-26T00:00:00Z', fields: { nodes: [] } } } };
        }
        return {
          node: {
            items: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: Object.entries(issues).map(([num, cfg]) => ({
                id: `PVTI_${num}`,
                status: { name: cfg.status },
                priority: { name: cfg.priority },
                kind: null,
                group: { optionId: 'g1', name: 'Praise Issue' },
                prs: { text: '' },
                acceptance: null,
                verdict: { text: '' },
                content: {
                  url: `https://github.com/PraiseZhu/ai-workspace/issues/${num}`,
                  title: cfg.title,
                  body: cfg.body,
                  state: cfg.state,
                  createdAt: cfg.createdAt,
                  updatedAt: cfg.createdAt,
                  author: { login: 'PraiseZhu' },
                  labels: { nodes: [] },
                  assignees: { nodes: [] },
                },
              })),
            },
          },
        };
      },
    };

    const sharedCollectors = {
      repoMergeQueue: (repo) => ({ ok: true, repo, openNonDraftToMainCount: 0 }),
      praiseCloudSessions: () => ({ ok: true, count: 2 }),
      machineHeadroom: () => ({ ok: true, m3max: { ok: true, freeMemPercent: 50, load1m: 2 }, m4pro: { ok: true, freeMemPercent: 80 } }),
      buildPendingAccept: () => ({ ok: true, count: 0, pendingHandoffs: [], pendingPremergePrs: [] }),
      githubRateLimit: () => ({ ok: true, core: { limit: 5000, remaining: 4900 } }),
    };

    let closedTaskCommentCalls = 0;
    let async905CommentCalls = 0;
    let sync905CommentCalls = 0;
    let pullsListCalls = 0;

    const respondPayload = (args) => {
      const key = args.join(' ');
      if (/^api repos\/PraiseZhu\/ai-workspace\/issues\/91[123]\/comments\?per_page=100&page=1$/.test(key)) {
        closedTaskCommentCalls += 1;
        const err = new Error('Command failed: gh');
        err.stderr = 'gh: Bad Gateway (HTTP 502)';
        throw err;
      }
      if (key === 'api repos/PraiseZhu/ai-workspace/issues/905/comments?per_page=100&page=1') {
        const err = new Error('Command failed: gh');
        err.stderr = 'gh: API rate limit exceeded (HTTP 429)';
        throw err;
      }
      const mClosed = /^api repos\/PraiseZhu\/ai-workspace\/issues\/(91[123])$/.exec(key);
      if (mClosed) {
        return {
          number: Number(mClosed[1]),
          state: 'closed',
          title: `已关闭任务 #${mClosed[1]}`,
          body: makeBody('skills/closed.mjs'),
          user: { login: 'PraiseZhu' },
          labels: [],
          assignees: [],
        };
      }
      const mComment = /^api repos\/PraiseZhu\/ai-workspace\/issues\/(\d+)\/comments\?per_page=100&page=1$/.exec(key);
      if (mComment) return issues[Number(mComment[1])]?.comments ?? [];
      const mSub = /^api repos\/PraiseZhu\/ai-workspace\/issues\/(\d+)\/sub_issues\?per_page=100$/.exec(key);
      if (mSub) return [];
      const mIssue = /^api repos\/PraiseZhu\/ai-workspace\/issues\/(\d+)$/.exec(key);
      if (mIssue) {
        const num = Number(mIssue[1]);
        const cfg = issues[num];
        return { number: num, state: 'open', title: cfg.title, body: cfg.body, user: { login: 'PraiseZhu' }, labels: [], assignees: [] };
      }
      if (key.startsWith('api repos/PraiseZhu/ai-workspace/pulls?')) {
        pullsListCalls += 1;
        return [];
      }
      if (key.startsWith('api search/issues?')) {
        if (key.includes('user%3APraiseZhu')) {
          return {
            total_count: closedPrTasks.length,
            incomplete_results: false,
            items: closedPrTasks.map((taskNum, idx) => ({
              number: 701 + idx,
              repository_url: 'https://api.github.com/repos/PraiseZhu/ai-workspace',
              user: { login: 'PraiseZhu' },
              labels: [],
              assignees: [],
              body: `任务 issue：PraiseZhu/ai-workspace#${taskNum}\n`,
            })),
          };
        }
        return { total_count: 0, incomplete_results: false, items: [] };
      }
      if (key === 'api rate_limit') return { resources: { core: { limit: 5000, remaining: 4900 } } };
      throw new Error(`unexpected gh: ${key}`);
    };

    const execFileImpl = (_bin, args, _opts, cb) => {
      const key = args.join(' ');
      setTimeout(() => {
        if (key === 'api repos/PraiseZhu/ai-workspace/issues/905/comments?per_page=100&page=1') {
          async905CommentCalls += 1;
        }
        try {
          const data = respondPayload(args);
          cb(null, JSON.stringify(data), '');
        } catch (err) {
          cb(err, '', err.stderr ?? err.message);
        }
      }, 1);
    };

    const syncGh = (args) => {
      const key = args.join(' ');
      if (key === 'api repos/PraiseZhu/ai-workspace/issues/905/comments?per_page=100&page=1') {
        sync905CommentCalls += 1;
      }
      return respondPayload(args);
    };
    syncGh.owner = 'PraiseZhu';
    syncGh.__login = 'PraiseZhu';

    const report = await runDispatchAsync({
      dryRun: true,
      now: Date.parse('2026-12-26T12:00:00Z'),
      stateDir: dir,
      boardClient,
      ghForOwner: () => syncGh,
      ghAsyncOptions: { execFileImpl, envForOwner: () => ({}) },
      retry: { delaysMs: [0, 0] },
      concurrency: 4,
      collectors: sharedCollectors,
    });

    assert.equal(closedTaskCommentCalls, 0, '开放 PR 所指任务已关闭时，绝不得预取其评论消耗重试预算');
    assert.equal(async905CommentCalls, 1, '真实默认异步工厂遇 HTTP 429 只能请求 1 次，绝不重试');
    assert.equal(sync905CommentCalls, 0, '预取已遇 HTTP 429 的错误必须写入缓存透传，同步消费点不得重发');
    assert.ok(
      report.excluded.some((x) => x.ref === 'PraiseZhu/ai-workspace#905' && x.reason === 'charter_check_failed'),
      '#905 遇 429 应按原逻辑记为 charter_check_failed',
    );
    assert.equal(report.toDispatch.length, 0, '429 触发 charter_check_failed 阻断本轮派单与 base 一致');
    assert.ok(pullsListCalls >= 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#776 复审回归(P2-1b)：开放 PR 所指已关闭任务零评论请求且不消耗共享重试预算，有效候选正常派出', async () => {
  const dir = makeTempDir('dispatch-closed-pr-retry-ok-776-');
  try {
    const makeBody = (scope) => [
      '> 独立 issue · 执行类型 逻辑',
      '## 目标\n目标',
      `## 范围\n- \`${scope}\`：改`,
      '## 不做\n- 无',
      '## 依赖\n无',
      '## 验收标准\n- [ ] SC1 通过。验证：unit',
      '## 真实环境\n不涉及：离线单测',
      '## 授权单\n{"entries":[]}',
    ].join('\n\n');

    const issues = {
      904: { title: '有效候选 P1', priority: 'P1', status: 'Todo', createdAt: '2026-12-21T01:00:00Z', body: makeBody('skills/ok.mjs'), comments: [], labels: [], state: 'OPEN' },
    };
    const closedPrTasks = [911, 912, 913];

    const boardClient = {
      graphql(query) {
        if (query.includes('projectV2')) {
          return { user: { projectV2: { id: 'PVT_closed_pr_ok', updatedAt: '2026-12-26T00:00:00Z', fields: { nodes: [] } } } };
        }
        return {
          node: {
            items: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: Object.entries(issues).map(([num, cfg]) => ({
                id: `PVTI_${num}`,
                status: { name: cfg.status },
                priority: { name: cfg.priority },
                kind: null,
                group: { optionId: 'g1', name: 'Praise Issue' },
                prs: { text: '' },
                acceptance: null,
                verdict: { text: '' },
                content: {
                  url: `https://github.com/PraiseZhu/ai-workspace/issues/${num}`,
                  title: cfg.title,
                  body: cfg.body,
                  state: cfg.state,
                  createdAt: cfg.createdAt,
                  updatedAt: cfg.createdAt,
                  author: { login: 'PraiseZhu' },
                  labels: { nodes: [] },
                  assignees: { nodes: [] },
                },
              })),
            },
          },
        };
      },
    };

    const sharedCollectors = {
      repoMergeQueue: (repo) => ({ ok: true, repo, openNonDraftToMainCount: 0 }),
      praiseCloudSessions: () => ({ ok: true, count: 2 }),
      machineHeadroom: () => ({ ok: true, m3max: { ok: true, freeMemPercent: 50, load1m: 2 }, m4pro: { ok: true, freeMemPercent: 80 } }),
      buildPendingAccept: () => ({ ok: true, count: 0, pendingHandoffs: [], pendingPremergePrs: [] }),
      githubRateLimit: () => ({ ok: true, core: { limit: 5000, remaining: 4900 } }),
    };

    let closedTaskCommentCalls = 0;
    const retryBudget = { retriesUsed: 0, waitUsedMs: 0, maxRetries: 6, maxWaitMs: 30_000 };

    const respondPayload = (args) => {
      const key = args.join(' ');
      if (/^api repos\/PraiseZhu\/ai-workspace\/issues\/91[123]\/comments\?per_page=100&page=1$/.test(key)) {
        closedTaskCommentCalls += 1;
        const err = new Error('Command failed: gh');
        err.stderr = 'gh: Bad Gateway (HTTP 502)';
        throw err;
      }
      const mClosed = /^api repos\/PraiseZhu\/ai-workspace\/issues\/(91[123])$/.exec(key);
      if (mClosed) {
        return {
          number: Number(mClosed[1]),
          state: 'closed',
          title: `已关闭任务 #${mClosed[1]}`,
          body: makeBody('skills/closed.mjs'),
          user: { login: 'PraiseZhu' },
          labels: [],
          assignees: [],
        };
      }
      const mComment = /^api repos\/PraiseZhu\/ai-workspace\/issues\/(\d+)\/comments\?per_page=100&page=1$/.exec(key);
      if (mComment) return issues[Number(mComment[1])]?.comments ?? [];
      const mSub = /^api repos\/PraiseZhu\/ai-workspace\/issues\/(\d+)\/sub_issues\?per_page=100$/.exec(key);
      if (mSub) return [];
      const mIssue = /^api repos\/PraiseZhu\/ai-workspace\/issues\/(\d+)$/.exec(key);
      if (mIssue) {
        const num = Number(mIssue[1]);
        const cfg = issues[num];
        return { number: num, state: 'open', title: cfg.title, body: cfg.body, user: { login: 'PraiseZhu' }, labels: [], assignees: [] };
      }
      if (key.startsWith('api repos/PraiseZhu/ai-workspace/pulls?')) return [];
      if (key.startsWith('api search/issues?')) {
        if (key.includes('user%3APraiseZhu')) {
          return {
            total_count: closedPrTasks.length,
            incomplete_results: false,
            items: closedPrTasks.map((taskNum, idx) => ({
              number: 701 + idx,
              repository_url: 'https://api.github.com/repos/PraiseZhu/ai-workspace',
              user: { login: 'PraiseZhu' },
              labels: [],
              assignees: [],
              body: `任务 issue：PraiseZhu/ai-workspace#${taskNum}\n`,
            })),
          };
        }
        return { total_count: 0, incomplete_results: false, items: [] };
      }
      if (key === 'api rate_limit') return { resources: { core: { limit: 5000, remaining: 4900 } } };
      throw new Error(`unexpected gh: ${key}`);
    };

    const execFileImpl = (_bin, args, _opts, cb) => {
      setTimeout(() => {
        try {
          const data = respondPayload(args);
          cb(null, JSON.stringify(data), '');
        } catch (err) {
          cb(err, '', err.stderr ?? err.message);
        }
      }, 1);
    };

    const syncGh = (args) => respondPayload(args);
    syncGh.owner = 'PraiseZhu';
    syncGh.__login = 'PraiseZhu';

    const report = await runDispatchAsync({
      dryRun: true,
      now: Date.parse('2026-12-26T12:00:00Z'),
      stateDir: dir,
      boardClient,
      ghForOwner: () => syncGh,
      ghAsyncOptions: { execFileImpl, envForOwner: () => ({}) },
      retry: { delaysMs: [0, 0], budget: retryBudget },
      concurrency: 4,
      collectors: sharedCollectors,
    });

    assert.equal(closedTaskCommentCalls, 0, '开放 PR 所指已关闭任务绝不能预取评论');
    assert.equal(retryBudget.retriesUsed, 0, '三张已关闭任务不得消耗共享重试预算，保留全部重试余量给后续消费点');
    assert.deepEqual(report.toDispatch.map((x) => x.ref), ['PraiseZhu/ai-workspace#904']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('看板只返回撤销状态，不产生高影响授权', async () => {
  const { checkDispatchAuthorization } = await import('../scripts/dispatch.mjs');
  for (const revoked of [true, false]) {
    const sheet = { revoked, admin: true, entries: [{ action: 'admin-merge', repo: 'example/app', target: 'example/app#6' }] };
    assert.deepEqual(checkDispatchAuthorization('## 授权单\n' + JSON.stringify(sheet)), { revoked });
  }
});

test('SC7 独立单或任一子单的 PR 仓不在授权内时整单排除', () => {
  for (const repo of ['makecindy/cindy','xindong/mivo-canvas-plugin','other-org/demo',null]) {
    for (const root of [true,false]) {
      const body = '> 独立 issue · 对应 1 个 PR（' + (repo ? 'PR 在 '+repo : 'PR 指向 main') + '）';
      const item = root ? makeBoardItem() : makeBoardItem({title:'独立任务', kind:null, labels:[], body});
      const result = selectCandidates([item], {
        readCharter: () => ({ok:true, charter:null}),
        readBatchStatus: ref => ({ok:true, items:[{ref:root?'PraiseZhu/ai-workspace#501':ref,
          state:'dispatchable', ...(root && repo ? {pr_repo:repo} : {})}]}),
      });
      assert.equal(result.candidates.length, repo ? 0 : 1);
      if (repo) assert.equal(result.excluded[0].reason, 'repo_excluded');
    }
  }
});

test('试点未选中时等价，无法核实时仅暂停命中项目，旧阀门优先', () => {
  const candidates = [1, 2].map(i => ({ ref: 'demo/app#' + i, repo: 'demo/app',
    title: '示例', priority: 'P1', createdAt: '2026-10-01', dependencies: [], scopes: ['src/' + i] }));
  const original = planDispatch({ candidates });
  assert.equal(original.toDispatch.length, 2);
  assert.deepEqual(planDispatch({ candidates, readPilot: () => null }), original);
  const readPilot = ({ root }) => root.endsWith('#1') ? {} : null;
  const plan = planDispatch({ candidates, readPilot });
  assert.deepEqual(plan.toDispatch.map(c => c.ref), ['demo/app#2']);
  assert.equal(plan.queued[0].blockedBy[0].valve, 'pilot');
  let calls = 0;
  const closed = planDispatch({ candidates, readPilot: () => { calls++; },
    globalValves: [{ id: 'closed', open: false }] });
  assert.equal(calls, 0);
  assert.equal(closed.toDispatch.length, 0);
});
