import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
const TEST_HANDOFF_REPOS = new Set(['maintainer-d/handoff-a', 'maintainer-e/handoff-b']);
import {
  REQUIRED_ACCEPTANCE_OPTIONS,
  REQUIRED_GROUP_OPTIONS,
  alignSingleSelectOptions,
  computeGroup,
  decidePriority,
  extractLatestBuildVerdict,
  formatLinkedPrs,
  isAssignedToOthers,
  isBuildAuthor,
  isWatchdogStatusIssue,
  parseBuildVerdictLine,
  parsePriorityFromBody,
  selectStale60Issues,
  shouldCheckStale60,
} from '../scripts/lib/board-fields.mjs';
import {
  DELETED_REPOS,
  FAILURE_ALERT_THRESHOLD,
  FAILURE_STATE_FILE_NAME,
  TRIAGE_APP,
  createPersonalBoardClient,
  createTriageClient,
  DEFAULT_STATE_DIR,
  dispatchViaProtocol,
  formatCindyResultText,
  formatFailureAlertMessage,
  isDeletedRepo,
  isDeliveredReceipt,
  parseCliArgs,
  readBoard,
  recordSyncOutcomeAndAlert,
  resolveBoardWriteMode,
  runBoardSync,
  syncBoard,
} from '../scripts/board-sync.mjs';

const BOARD_SYNC_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'board-sync.mjs');

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'board-sync-test-'));
}

function makeFakeBoardClient(options = {}) {
  const {
    boardItems = [],
    authorSearchItems = [],
    xindongSearchItems = null,
    externalPrivateSearchItems = [],
    handoffSearchItems = [],
    stale60SearchItems = [],
    stale60ExternalPrivateItems = [],
    batchResourceMap = {},
    issueByUrl = {},
    archivedLookup = {},
    acceptanceOptions = [
      { id: 'acc-running', name: '验收中', description: '验收会话正在跑', color: 'YELLOW' },
      { id: 'acc-fix', name: '要修', description: '没通过，修正子 issue 已开，修正 PR 还没开始', color: 'RED' },
      { id: 'acc-fixing', name: '修正中', description: '修正 PR 在做或等合并，合并后自动再验', color: 'ORANGE' },
      { id: 'acc-pass', name: '通过', description: '验收通过', color: 'GREEN' },
    ],
    groupOptions = [
      { id: 'grp-praise', name: 'Praise Issue', description: '', color: 'GREEN' },
      { id: 'grp-handoff', name: 'Grok Bot Handoff', description: '', color: 'GREEN' },
    ],
  } = options;
  const mutations = [];
  let nextOptId = 1;
  const projectFields = [
    {
      id: 'F_KIND',
      name: 'Kind',
      options: [
        { id: 'kind-root', name: '总issue', description: '', color: 'GRAY' },
        { id: 'kind-child', name: '子issue', description: '', color: 'GRAY' },
      ],
    },
    {
      id: 'F_STATUS',
      name: 'Status',
      options: [
        { id: 'st-todo', name: 'Todo', description: '', color: 'GREEN' },
        { id: 'st-prog', name: 'In Progress', description: '', color: 'YELLOW' },
        { id: 'st-done', name: 'Done', description: '', color: 'PURPLE' },
      ],
    },
    { id: 'F_GROUP', name: '分组', options: groupOptions.map((o) => ({ ...o })) },
    { id: 'F_PRS', name: '关联 PR' },
    {
      id: 'F_PRIO',
      name: '优先级',
      options: [
        { id: 'prio-0', name: 'P0', description: '', color: 'GRAY' },
        { id: 'prio-1', name: 'P1', description: '', color: 'GRAY' },
        { id: 'prio-2', name: 'P2', description: '', color: 'GRAY' },
        { id: 'prio-3', name: 'P3', description: '', color: 'GRAY' },
      ],
    },
    { id: 'F_ACC', name: '验收', options: acceptanceOptions.map((o) => ({ ...o })) },
    { id: 'F_VERD', name: '裁决' },
  ];

  const itemsState = new Map(boardItems.map((it) => [it.content.url, structuredClone(it)]));

  const client = {
    mutations,
    itemsState,
    gh(args) {
      mutations.push({ type: 'gh', args });
      if (args[0] === 'project' && args[1] === 'item-edit') {
        const itemId = args[args.indexOf('--id') + 1];
        const fieldId = args[args.indexOf('--field-id') + 1];
        const optIdx = args.indexOf('--single-select-option-id');
        const textIdx = args.indexOf('--text');
        const clearIdx = args.indexOf('--clear');
        const node = [...itemsState.values()].find((n) => n.id === itemId);
        if (node) {
          const field = projectFields.find((f) => f.id === fieldId);
          if (optIdx !== -1 && field) {
            const optionId = args[optIdx + 1];
            const opt = field.options.find((o) => o.id === optionId);
            if (field.name === 'Kind') node.kind = { name: opt.name };
            if (field.name === 'Status') node.status = { name: opt.name };
            if (field.name === '分组') node.group = { optionId: opt.id, name: opt.name };
            if (field.name === '优先级') node.priority = { name: opt.name };
            if (field.name === '验收') node.acceptance = { name: opt.name };
          } else if (textIdx !== -1 && field) {
            const val = args[textIdx + 1];
            if (field.name === '关联 PR') node.prs = { text: val };
            if (field.name === '裁决') node.verdict = { text: val };
          } else if (clearIdx !== -1 && field) {
            if (field.name === '关联 PR') node.prs = { text: '' };
            if (field.name === '裁决') node.verdict = { text: '' };
          }
        }
        return '';
      }
      if (args[0] === 'project' && args[1] === 'item-archive') {
        const id = args[args.indexOf('--id') + 1];
        if (!args.includes('--undo')) {
          for (const [u, n] of itemsState) {
            if (n.id === id) itemsState.delete(u);
          }
        }
        return '';
      }
      return '';
    },
    ghJson(args) {
      if (args[0] === 'project' && args[1] === 'item-add') {
        mutations.push({ type: 'ghJson', args });
        const url = args[args.indexOf('--url') + 1];
        const newId = `PVTI_NEW_${itemsState.size + 1}`;
        const node = {
          id: newId,
          content: {
            url,
            title: '',
            state: 'OPEN',
            createdAt: '2026-12-10T00:00:00Z',
            updatedAt: '2026-12-11T00:00:00Z',
            author: { login: 'PraiseZhu' },
            assignees: { nodes: [] },
            labels: { nodes: [] },
          },
          kind: null,
          status: null,
          group: null,
          prs: null,
          priority: null,
          acceptance: null,
          verdict: null,
        };
        itemsState.set(url, node);
        archivedLookup[url] = { ...node, isArchived: false, project: { id: 'PROJ_1' } };
        return { id: newId };
      }
      if (args[0] === 'api' && args[3] === 'search/issues') {
        const qArg = args.find((a) => a.startsWith('q=')) ?? '';
        const q = qArg.slice(2);
        if (q.includes('label:handoff') || q.includes('repo:maintainer-d/') || q.includes('repo:maintainer-e/')) {
          return { total_count: handoffSearchItems.length, items: handoffSearchItems, incomplete_results: false };
        }
        if (q.includes('is:private')) {
          const list = q.includes('updated:<=') ? stale60ExternalPrivateItems : externalPrivateSearchItems;
          return { total_count: list.length, items: list, incomplete_results: false };
        }
        if (q.includes('updated:<=')) return { total_count: stale60SearchItems.length, items: stale60SearchItems, incomplete_results: false };
        if (q.includes('org:xindong') && Array.isArray(xindongSearchItems)) {
          return { total_count: xindongSearchItems.length, items: xindongSearchItems, incomplete_results: false };
        }
        return { total_count: authorSearchItems.length, items: authorSearchItems, incomplete_results: false };
      }
      if (args[0] === 'api' && args[1]?.startsWith('repos/')) {
        const match = args[1].match(/^repos\/([^/]+)\/([^/]+)\/issues\/(\d+)$/);
        if (match) {
          const url = `https://github.com/${match[1]}/${match[2]}/issues/${match[3]}`;
          if (issueByUrl[url]) return issueByUrl[url];
        }
        throw new Error(`未 mock 的 REST 路径: ${args[1]}`);
      }
      throw new Error(`未 mock 的 ghJson: ${JSON.stringify(args)}`);
    },
    graphql(query, vars = {}) {
      if (query.includes('projectV2(number:$n)')) {
        return { user: { projectV2: { id: 'PROJ_1', fields: { nodes: projectFields } } } };
      }
      if (query.includes('items(first:100')) {
        return {
          node: {
            items: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [...itemsState.values()],
            },
          },
        };
      }
      if (query.includes('includeArchived:true')) {
        const url = `https://github.com/${vars.o}/${vars.r}/issues/${vars.n}`;
        const found = archivedLookup[url] ?? null;
        return { repository: { issue: { projectItems: { nodes: found ? [found] : [] } } } };
      }
      if (query.includes('resource(url:')) {
        const data = {};
        const reItem = /(i\d+):resource\(url:"([^"]+)"\)/g;
        let m;
        while ((m = reItem.exec(query)) !== null) {
          data[m[1]] = batchResourceMap[m[2]] ?? {
            closedByPullRequestsReferences: { nodes: [] },
            timelineItems: { nodes: [] },
            comments: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: [] },
          };
        }
        const reParent = /(p\d+):resource\(url:"([^"]+)"\)/g;
        while ((m = reParent.exec(query)) !== null) {
          const raw = issueByUrl[m[2]];
          if (!raw) {
            data[m[1]] = null;
          } else {
            const parentUrl = raw.parent_issue_url
              ? raw.parent_issue_url.replace('https://api.github.com/repos/', 'https://github.com/')
              : null;
            data[m[1]] = {
              url: raw.html_url ?? m[2],
              state: raw.state ? String(raw.state).toUpperCase() : undefined,
              title: raw.title ?? '',
              body: raw.body ?? '',
              updatedAt: raw.updated_at ?? null,
              author: raw.user?.login ? { login: raw.user.login } : null,
              assignees: { nodes: (raw.assignees ?? []).map((u) => ({ login: u?.login })).filter((u) => u.login) },
              parent: parentUrl ? { url: parentUrl } : null,
            };
          }
        }
        return data;
      }
      throw new Error(`未 mock 的 graphql: ${query.slice(0, 120)}`);
    },
    graphqlInput(query, variables) {
      mutations.push({ type: 'graphqlInput', query, variables });
      const field = projectFields.find((f) => f.id === variables.f);
      const updated = variables.o.map((o) => ({
        id: o.id ?? `new-opt-${nextOptId++}`,
        name: o.name,
        color: o.color,
        description: o.description,
      }));
      if (field) field.options = updated;
      return { updateProjectV2Field: { projectV2Field: { options: updated } } };
    },
  };

  return client;
}

test('SC1: parsePriorityFromBody 与 decidePriority 覆盖 P0-P3、缺行默认 P2 与保留用户手动修改', () => {
  assert.equal(parsePriorityFromBody('> 总 issue\n\n优先级：P0（线上故障）\n\n## 目标'), 'P0');
  assert.equal(parsePriorityFromBody('优先级：P1（依据：本周落地）'), 'P1');
  assert.equal(parsePriorityFromBody('**优先级**: p2 (排期)'), 'P2');
  assert.equal(parsePriorityFromBody('优先级：P3'), 'P3');
  assert.equal(parsePriorityFromBody('正文没有优先级行\n- 提到「优先级：P0」不该误判'), null);
  assert.equal(parsePriorityFromBody('```md\n优先级：P0\n```\n正文无优先级'), null);
  assert.equal(parsePriorityFromBody('优先级：P9'), null);

  // 看板为空：正文写了 P1 → 写 P1
  assert.deepEqual(
    decidePriority({ body: '优先级：P1（本周）', currentBoardValue: null, lastScriptValue: null }),
    { desired: 'P1', shouldWrite: true, value: 'P1', nextRecorded: 'P1', reason: 'from-body' },
  );

  // 看板为空：正文缺行 → 写 P2
  assert.deepEqual(
    decidePriority({ body: '没有优先级声明', currentBoardValue: null, lastScriptValue: null }),
    { desired: 'P2', shouldWrite: true, value: 'P2', nextRecorded: 'P2', reason: 'default-p2' },
  );

  // 看板当前值和脚本上次写的值不同（用户手动改过）→ 不覆盖
  assert.deepEqual(
    decidePriority({ body: '优先级：P2', currentBoardValue: 'P0', lastScriptValue: 'P2' }),
    { desired: 'P2', shouldWrite: false, value: 'P0', nextRecorded: 'P2', reason: 'manual-preserved' },
  );

  // 首次接管时看板已有值、状态文件无记录 → 不覆盖既有手动值
  assert.deepEqual(
    decidePriority({ body: '没有优先级行', currentBoardValue: 'P1', lastScriptValue: null }),
    { desired: 'P2', shouldWrite: false, value: 'P1', nextRecorded: null, reason: 'manual-preserved' },
  );

  // 看板当前值等于脚本上次写的值、正文改成了 P1 → 跟随正文更新到 P1
  assert.deepEqual(
    decidePriority({ body: '优先级：P1（升级）', currentBoardValue: 'P2', lastScriptValue: 'P2' }),
    { desired: 'P1', shouldWrite: true, value: 'P1', nextRecorded: 'P1', reason: 'body-updated' },
  );
});

test('SC2: parseBuildVerdictLine、extractLatestBuildVerdict 与 alignSingleSelectOptions', () => {
  assert.deepEqual(parseBuildVerdictLine('[BUILD] 总 issue 验收 · 第 2 次：待人工手测\n正文'), {
    round: 2,
    result: '待人工手测',
    acceptance: '待手测',
  });
  assert.deepEqual(parseBuildVerdictLine('[BUILD] 总 issue 验收 · 第 1 次：通过'), {
    round: 1,
    result: '通过',
    acceptance: '通过',
  });
  assert.deepEqual(parseBuildVerdictLine('[BUILD] 总 issue 验收 · 第 3 次：不通过'), {
    round: 3,
    result: '不通过',
    acceptance: '要修',
  });
  assert.equal(parseBuildVerdictLine('普通评论'), null);

  // 作者校验：REST praisebuild[bot] 和 GraphQL Bot/praisebuild 均通过，非 BUILD 账号拒绝
  assert.equal(isBuildAuthor({ user: { login: 'praisebuild[bot]' } }), true);
  assert.equal(isBuildAuthor({ author: { __typename: 'Bot', login: 'praisebuild' } }), true);
  assert.equal(isBuildAuthor({ author: { __typename: 'User', login: 'praisebuild' } }), false);
  assert.equal(isBuildAuthor({ author: { __typename: 'User', login: 'PraiseZhu' } }), false);

  const verdict = extractLatestBuildVerdict([
    {
      author: { __typename: 'Bot', login: 'praisebuild' },
      createdAt: '2026-12-10T10:00:00Z',
      body: '[BUILD] 总 issue 验收 · 第 1 次：不通过\n缺测试',
    },
    {
      // UTC 16:30 对应 Asia/Shanghai 次日 2026-12-12
      author: { __typename: 'Bot', login: 'praisebuild' },
      createdAt: '2026-12-11T16:30:00Z',
      body: '[BUILD] 总 issue 验收 · 第 2 次：待人工手测\n请确认画面',
    },
    {
      // 非 BUILD 账号伪造的第 3 次评论必须被忽略
      author: { __typename: 'User', login: 'PraiseZhu' },
      createdAt: '2026-12-12T01:00:00Z',
      body: '[BUILD] 总 issue 验收 · 第 3 次：通过',
    },
  ]);
  assert.deepEqual(verdict, {
    round: 2,
    result: '待人工手测',
    acceptance: '待手测',
    verdictText: '第 2 次：待人工手测（2026-12-12）',
    date: '2026-12-12',
  });

  // #218：识别「待上线后核」首行并映射到看板新选项「待上线后核」
  assert.deepEqual(parseBuildVerdictLine('[BUILD] 总 issue 验收 · 第 2 次：待上线后核\n- SC1 上线后核'), {
    round: 2,
    result: '待上线后核',
    acceptance: '待上线后核',
  });
  assert.deepEqual(
    extractLatestBuildVerdict([
      {
        author: { __typename: 'Bot', login: 'praisebuild' },
        createdAt: '2026-12-14T04:00:00Z',
        body: '[BUILD] 总 issue 验收 · 第 2 次：待上线后核\n- SC1 上线后核（核对时间：2026-12-16）：观察期',
      },
    ]),
    {
      round: 2,
      result: '待上线后核',
      acceptance: '待上线后核',
      verdictText: '第 2 次：待上线后核（2026-12-14）',
      date: '2026-12-14',
    },
  );

  // 选项对齐：「验收」缺「待手测」「待上线后核」时补上，且已有选项 id、颜色、顺序不变
  const existing = [
    { id: '42d65c92', name: '验收中', description: '验收会话正在跑', color: 'YELLOW' },
    { id: '79b5e344', name: '要修', description: '没通过', color: 'RED' },
    { id: '68281409', name: '修正中', description: '修正 PR 在做', color: 'ORANGE' },
    { id: '41baa243', name: '通过', description: '验收通过', color: 'GREEN' },
  ];
  const aligned = alignSingleSelectOptions(existing, REQUIRED_ACCEPTANCE_OPTIONS);
  assert.equal(aligned.changed, true);
  assert.deepEqual(aligned.added, ['待手测', '待上线后核']);
  assert.equal(aligned.options.length, 6);
  assert.deepEqual(aligned.options.slice(0, 4), existing);
  assert.equal(aligned.options[4].name, '待手测');
  assert.equal('id' in aligned.options[4], false);
  assert.equal(aligned.options[5].name, '待上线后核');
  assert.equal('id' in aligned.options[5], false);

  // 已有「待手测」「待上线后核」时幂等无变更
  const alignedAgain = alignSingleSelectOptions(
    [
      ...existing,
      { id: 'new-manual', name: '待手测', description: '待人工手测', color: 'BLUE' },
      { id: 'new-post-launch', name: '待上线后核', description: '只剩 BUILD 上线后自核项，不进用户手测汇总', color: 'YELLOW' },
    ],
    REQUIRED_ACCEPTANCE_OPTIONS,
  );
  assert.equal(alignedAgain.changed, false);
  assert.deepEqual(alignedAgain.added, []);
});

test('SC3: formatLinkedPrs 格式化四种状态、跨仓前缀与去重排序', () => {
  const issueUrl = 'https://github.com/PraiseZhu/ai-workspace/issues/143';
  const prs = [
    { number: 149, state: 'OPEN', isDraft: true, url: 'https://github.com/PraiseZhu/ai-workspace/pull/149', repository: { nameWithOwner: 'PraiseZhu/ai-workspace' } },
    { number: 142, state: 'MERGED', isDraft: false, url: 'https://github.com/PraiseZhu/ai-workspace/pull/142', repository: { nameWithOwner: 'PraiseZhu/ai-workspace' } },
    { number: 145, state: 'OPEN', isDraft: false, url: 'https://github.com/PraiseZhu/ai-workspace/pull/145', repository: { nameWithOwner: 'PraiseZhu/ai-workspace' } },
    { number: 140, state: 'CLOSED', isDraft: false, url: 'https://github.com/PraiseZhu/ai-workspace/pull/140', repository: { nameWithOwner: 'PraiseZhu/ai-workspace' } },
    // 重复条目应去重
    { number: 142, state: 'MERGED', isDraft: false, url: 'https://github.com/PraiseZhu/ai-workspace/pull/142', repository: { nameWithOwner: 'PraiseZhu/ai-workspace' } },
    // 跨仓 PR 带 owner/repo 前缀
    { number: 168, state: 'OPEN', isDraft: false, url: 'https://github.com/PraiseZhu/Review-PR/pull/168', repository: { nameWithOwner: 'PraiseZhu/Review-PR' } },
  ];
  assert.equal(
    formatLinkedPrs(issueUrl, prs),
    '#140🔴 #142🟣 #145🟢 #149⚪ PraiseZhu/Review-PR#168🟢',
  );
  assert.equal(formatLinkedPrs(issueUrl, []), '');
});

test('SC4: 分组「交给别人」与看门狗状态类 issue 识别', () => {
  assert.equal(isAssignedToOthers([]), false);
  assert.equal(isAssignedToOthers(['PraiseZhu']), false);
  assert.equal(isAssignedToOthers(['praisezhu', 'alice']), false);
  assert.equal(isAssignedToOthers(['alice']), true);
  assert.equal(isAssignedToOthers([{ login: 'alice' }, { login: 'bob' }]), true);

  assert.equal(computeGroup({ repo: 'PraiseZhu/ai-workspace', assignees: ['alice'] }), '交给别人');
  assert.equal(computeGroup({ repo: 'PraiseZhu/ai-workspace', assignees: [] }), 'Praise Issue');
  assert.equal(computeGroup({ repo: 'PraiseZhu/ai-workspace', assignees: ['PraiseZhu'] }), 'Praise Issue');
  assert.equal(computeGroup({ repo: 'maintainer-d/handoff-a', assignees: ['maintainer-d'], handoffRepos: TEST_HANDOFF_REPOS }), 'Grok Bot Handoff');

  // 看门狗状态类 issue：真实两例均命中，正文后续行提及不误判
  assert.equal(
    isWatchdogStatusIssue('这个 issue 由 `.github/workflows/review-watchdog.yml` 自动维护,记录 Mini 前置审查心跳看门狗的状态。'),
    true,
  );
  assert.equal(
    isWatchdogStatusIssue('这个 issue 由 `.github/workflows/other-watchdog.yml` 自动维护。\n第二行'),
    true,
  );
  assert.equal(
    isWatchdogStatusIssue('普通任务\n这个 issue 由 `.github/workflows/review-watchdog.yml` 自动维护'),
    false,
  );
  assert.equal(isWatchdogStatusIssue(''), false);

  // 分组选项对齐包含「交给别人」且不破坏已有 id
  const alignedGroups = alignSingleSelectOptions(
    [
      { id: '27e9ecd3', name: 'Praise Issue', description: '', color: 'GREEN' },
      { id: '0a4aaa73', name: 'Grok Bot Handoff', description: '', color: 'GREEN' },
    ],
    REQUIRED_GROUP_OPTIONS,
  );
  assert.equal(alignedGroups.changed, true);
  assert.deepEqual(alignedGroups.added, ['交给别人']);
  assert.equal(alignedGroups.options[0].id, '27e9ecd3');
  assert.equal(alignedGroups.options[1].id, '0a4aaa73');
});

test('SC5: 每周一第一轮列出 60 天没动静的总 issue 和独立 issue，同一条 60 天内只列一次', () => {
  // 2026-12-14 是周一（Asia/Shanghai 08:00）
  const mon1 = Date.parse('2026-12-14T00:00:00Z');
  // 2026-12-15 是周二
  const tue = Date.parse('2026-12-15T00:00:00Z');
  // 下周一 2026-12-21
  const mon2 = Date.parse('2026-12-21T00:00:00Z');
  // 63 天后的周一 2027-02-15
  const monLater = Date.parse('2027-02-15T00:00:00Z');

  const candidates = [
    {
      url: 'https://github.com/PraiseZhu/ai-workspace/issues/10',
      title: '[总] 很老的总 issue',
      state: 'OPEN',
      parent: null,
      body: '普通正文',
      updatedAt: '2026-09-01T00:00:00Z',
    },
    {
      url: 'https://github.com/PraiseZhu/ai-workspace/issues/11',
      title: '很老的独立 issue',
      state: 'OPEN',
      parent: null,
      body: '普通正文',
      updatedAt: '2026-10-01T00:00:00Z',
    },
    {
      // 子 issue 不列
      url: 'https://github.com/PraiseZhu/ai-workspace/issues/12',
      title: '[子1/2] 很老的子 issue',
      state: 'OPEN',
      parent: 'https://github.com/PraiseZhu/ai-workspace/issues/10',
      body: '普通正文',
      updatedAt: '2026-09-01T00:00:00Z',
    },
    {
      // 不足 60 天不列
      url: 'https://github.com/PraiseZhu/ai-workspace/issues/13',
      title: '最近更新过的 issue',
      state: 'OPEN',
      parent: null,
      body: '普通正文',
      updatedAt: '2026-11-20T00:00:00Z',
    },
    {
      // 看门狗状态类不列
      url: 'https://github.com/xindong/cindy-mivo-plugin/issues/79',
      title: '审查前置看门狗状态',
      state: 'OPEN',
      parent: null,
      body: '这个 issue 由 `.github/workflows/review-watchdog.yml` 自动维护',
      updatedAt: '2026-09-01T00:00:00Z',
    },
  ];

  // 周二不查
  assert.equal(shouldCheckStale60({ now: tue, state: null }).shouldRun, false);
  const tueRes = selectStale60Issues(candidates, { now: tue, state: null });
  assert.equal(tueRes.checked, false);
  assert.deepEqual(tueRes.items, []);

  // 周一第一轮：列出 #10 和 #11
  const res1 = selectStale60Issues(candidates, { now: mon1, state: null });
  assert.equal(res1.checked, true);
  assert.deepEqual(
    res1.items.map((x) => x.ref),
    ['PraiseZhu/ai-workspace/issues/10', 'PraiseZhu/ai-workspace/issues/11'],
  );

  // 同一个周一第二轮：跳过
  const res1b = selectStale60Issues(candidates, { now: mon1 + 8 * 60 * 1000, state: res1.nextState });
  assert.equal(res1b.checked, false);
  assert.deepEqual(res1b.items, []);

  // 下周一（7 天后）：#10/#11 在 60 天去重窗口内不再列
  const res2 = selectStale60Issues(candidates, { now: mon2, state: res1.nextState });
  assert.equal(res2.checked, true);
  assert.deepEqual(res2.items, []);

  // 超过 60 天后的周一（63 天后）：#10/#11 冷却到期重新列出，#13 此时也满 60 天被一起列出
  const res3 = selectStale60Issues(candidates, { now: monLater, state: res2.nextState });
  assert.equal(res3.checked, true);
  assert.deepEqual(
    res3.items.map((x) => x.ref),
    [
      'PraiseZhu/ai-workspace/issues/10',
      'PraiseZhu/ai-workspace/issues/11',
      'PraiseZhu/ai-workspace/issues/13',
    ],
  );
});

test('SC1-SC5 端到端 syncBoard：四栏写入、手动优先级保护、看门狗归档、交给别人分组、周一 60 天清单与 --dry-run 不落盘', () => {
  const dir = makeTempDir();
  try {
    const rootUrl = 'https://github.com/PraiseZhu/ai-workspace/issues/143';
    const childUrl = 'https://github.com/PraiseZhu/ai-workspace/issues/144';
    const assignedOutUrl = 'https://github.com/PraiseZhu/ai-workspace/issues/200';
    const watchdogUrl = 'https://github.com/xindong/mivo-canvas-plugin/issues/976';
    const staleOldUrl = 'https://github.com/PraiseZhu/ai-workspace/issues/10';
    const mon1 = Date.parse('2026-12-14T00:08:00Z'); // 周一 Asia/Shanghai 08:08

    const boardItems = [
      {
        id: 'PVTI_ROOT',
        content: { url: rootUrl, title: '[总] 看板变派单入口', state: 'OPEN', createdAt: '2026-12-11T00:00:00Z', updatedAt: '2026-12-11T00:00:00Z', author: { login: 'PraiseZhu' }, assignees: { nodes: [] }, labels: { nodes: [{ name: '总issue' }] } },
        kind: { name: '总issue' },
        status: { name: 'Todo' },
        group: { optionId: 'grp-praise', name: 'Praise Issue' },
        prs: { text: '' },
        priority: null,
        acceptance: null,
        verdict: { text: '' },
      },
      {
        id: 'PVTI_CHILD',
        content: { url: childUrl, title: '[子1/6] 看板同步脚本入库', state: 'OPEN', createdAt: '2026-12-11T00:00:00Z', updatedAt: '2026-12-11T00:00:00Z', author: { login: 'PraiseZhu' }, assignees: { nodes: [] }, labels: { nodes: [{ name: '子issue' }] } },
        kind: { name: '子issue' },
        status: { name: 'Todo' },
        group: { optionId: 'grp-praise', name: 'Praise Issue' },
        prs: { text: '' },
        priority: null,
        acceptance: null,
        verdict: { text: '' },
      },
      {
        id: 'PVTI_ASSIGNED',
        content: { url: assignedOutUrl, title: '交给同事的 issue', state: 'OPEN', createdAt: '2026-12-11T00:00:00Z', updatedAt: '2026-12-11T00:00:00Z', author: { login: 'PraiseZhu' }, assignees: { nodes: [{ login: 'colleague' }] }, labels: { nodes: [] } },
        kind: null,
        status: { name: 'Todo' },
        group: { optionId: 'grp-praise', name: 'Praise Issue' },
        prs: { text: '' },
        priority: null,
        acceptance: null,
        verdict: { text: '' },
      },
      {
        id: 'PVTI_WATCHDOG',
        content: { url: watchdogUrl, title: '审查前置看门狗状态', state: 'OPEN', createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-12-11T00:00:00Z', author: { login: 'PraiseZhu' }, assignees: { nodes: [] }, labels: { nodes: [] } },
        kind: null,
        status: { name: 'Todo' },
        group: { optionId: 'grp-praise', name: 'Praise Issue' },
        prs: { text: '' },
        priority: { name: 'P3' },
        acceptance: null,
        verdict: { text: '' },
      },
    ];

    const authorSearchItems = [
      {
        html_url: rootUrl,
        state: 'open',
        title: '[总] 看板变派单入口',
        body: '优先级：P1（本周落地）\n## 目标',
        parent_issue_url: null,
        assignees: [],
        updated_at: '2026-12-11T00:00:00Z',
        user: { login: 'PraiseZhu' },
      },
      {
        html_url: childUrl,
        state: 'open',
        title: '[子1/6] 看板同步脚本入库',
        body: '没有写优先级行',
        parent_issue_url: 'https://api.github.com/repos/PraiseZhu/ai-workspace/issues/143',
        assignees: [],
        updated_at: '2026-12-11T00:00:00Z',
        user: { login: 'PraiseZhu' },
      },
      {
        html_url: assignedOutUrl,
        state: 'open',
        title: '交给同事的 issue',
        body: '优先级：P3',
        parent_issue_url: null,
        assignees: [{ login: 'colleague' }],
        updated_at: '2026-12-11T00:00:00Z',
        user: { login: 'PraiseZhu' },
      },
      {
        html_url: watchdogUrl,
        state: 'open',
        title: '审查前置看门狗状态',
        body: '这个 issue 由 `.github/workflows/review-watchdog.yml` 自动维护,记录状态。',
        parent_issue_url: null,
        assignees: [],
        updated_at: '2026-12-11T00:00:00Z',
        user: { login: 'PraiseZhu' },
      },
    ];

    const stale60SearchItems = [
      {
        html_url: staleOldUrl,
        state: 'open',
        title: '60 天没动静的独立 issue',
        body: '普通正文',
        parent_issue_url: null,
        assignees: [],
        updated_at: '2026-09-01T00:00:00Z',
        user: { login: 'PraiseZhu' },
      },
    ];

    const batchResourceMap = {
      [rootUrl]: {
        closedByPullRequestsReferences: { nodes: [] },
        timelineItems: { nodes: [] },
        comments: {
          pageInfo: { hasPreviousPage: false, startCursor: null },
          nodes: [
            {
              createdAt: '2026-12-11T02:00:00Z',
              author: { __typename: 'Bot', login: 'praisebuild' },
              body: '[BUILD] 总 issue 验收 · 第 2 次：待人工手测\n请确认',
            },
          ],
        },
      },
      [childUrl]: {
        closedByPullRequestsReferences: {
          nodes: [
            {
              number: 149,
              state: 'OPEN',
              isDraft: true,
              url: 'https://github.com/PraiseZhu/ai-workspace/pull/149',
              repository: { nameWithOwner: 'PraiseZhu/ai-workspace' },
            },
          ],
        },
        timelineItems: { nodes: [] },
        comments: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: [] },
      },
      [assignedOutUrl]: {
        closedByPullRequestsReferences: { nodes: [] },
        timelineItems: { nodes: [] },
        comments: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: [] },
      },
    };

    // 1. --dry-run：输出全部计划变化，但不做任何写操作、不写状态文件
    const dryClient = makeFakeBoardClient({
      boardItems,
      authorSearchItems,
      stale60SearchItems,
      batchResourceMap,
    });
    const dryReport = syncBoard({ client: dryClient, dryRun: true, now: mon1, stateDir: dir });
    assert.equal(dryReport.dryRun, true);
    assert.deepEqual(dryReport.errors, []);
    assert.equal(dryClient.mutations.length, 0);
    assert.equal(existsSync(join(dir, 'board-sync-state.json')), false);
    assert.equal(existsSync(join(dir, 'pending.json')), false);
    assert.equal(dryReport.groupsUpdated, true);
    assert.equal(dryReport.acceptanceOptionsUpdated, true);
    assert.ok(dryReport.prioritySet.includes('PraiseZhu/ai-workspace/issues/143: 空 -> P1'));
    assert.ok(dryReport.prioritySet.includes('PraiseZhu/ai-workspace/issues/144: 空 -> P2'));
    assert.ok(dryReport.prsSet.includes('PraiseZhu/ai-workspace/issues/143 -> #149⚪'));
    assert.ok(dryReport.prsSet.includes('PraiseZhu/ai-workspace/issues/144 -> #149⚪'));
    assert.ok(dryReport.acceptanceSet.includes('PraiseZhu/ai-workspace/issues/143: 空 -> 待手测'));
    assert.ok(dryReport.verdictSet.includes('PraiseZhu/ai-workspace/issues/143 -> 第 2 次：待人工手测（2026-12-11）'));
    assert.ok(dryReport.groupSet.includes('PraiseZhu/ai-workspace/issues/200 -> 交给别人'));
    assert.ok(dryReport.watchdogExcluded.includes('xindong/mivo-canvas-plugin/issues/976'));
    assert.ok(dryReport.archived.includes('xindong/mivo-canvas-plugin/issues/976'));
    assert.equal(dryReport.stale60Checked, true);
    assert.deepEqual(dryReport.stale60.map((s) => s.ref), ['PraiseZhu/ai-workspace/issues/10']);

    // 2. 真实写入第一轮
    const liveClient = makeFakeBoardClient({
      boardItems,
      authorSearchItems,
      stale60SearchItems,
      batchResourceMap,
    });
    const r1 = syncBoard({ client: liveClient, dryRun: false, now: mon1, stateDir: dir });
    assert.deepEqual(r1.errors, []);
    assert.ok(liveClient.mutations.length > 0);
    assert.equal(liveClient.itemsState.get(rootUrl).priority.name, 'P1');
    assert.equal(liveClient.itemsState.get(childUrl).priority.name, 'P2');
    assert.equal(liveClient.itemsState.get(rootUrl).prs.text, '#149⚪');
    assert.equal(liveClient.itemsState.get(rootUrl).acceptance.name, '待手测');
    assert.equal(liveClient.itemsState.get(rootUrl).verdict.text, '第 2 次：待人工手测（2026-12-11）');
    assert.equal(liveClient.itemsState.get(assignedOutUrl).group.name, '交给别人');
    assert.equal(liveClient.itemsState.has(watchdogUrl), false);
    assert.ok(formatCindyResultText(r1).includes('60 天没动静 1 条'));

    // 校验状态文件记住脚本写过的优先级
    const savedState = JSON.parse(readFileSync(join(dir, 'board-sync-state.json'), 'utf8'));
    assert.equal(savedState.priorities[rootUrl], 'P1');
    assert.equal(savedState.priorities[childUrl], 'P2');

    // 3. 模拟用户手动把 #143 优先级改成了 P0，再跑第二轮（同周一 8 分钟后）
    liveClient.itemsState.get(rootUrl).priority = { name: 'P0' };
    liveClient.mutations.length = 0;
    const r2 = syncBoard({ client: liveClient, dryRun: false, now: mon1 + 8 * 60 * 1000, stateDir: dir });
    assert.deepEqual(r2.errors, []);
    assert.equal(liveClient.mutations.length, 0);
    assert.equal(liveClient.itemsState.get(rootUrl).priority.name, 'P0');
    assert.equal(r2.prioritySet.length, 0);
    assert.equal(r2.prioritySkippedManual.length, 1);
    assert.equal(r2.stale60Checked, false);
    assert.deepEqual(r2.stale60, []);

    // 4. 校验 readBoard 导出包含 #146 需要的字段
    const boardSnapshot = readBoard(liveClient);
    const rootItem = boardSnapshot.items.get(rootUrl);
    assert.equal(rootItem.priority, 'P0');
    assert.equal(rootItem.acceptance, '待手测');
    assert.equal(rootItem.verdict, '第 2 次：待人工手测（2026-12-11）');
    assert.deepEqual(rootItem.labels, ['总issue']);
    assert.equal(rootItem.createdAt, '2026-12-11T00:00:00Z');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('损坏或结构非法的状态文件报错、跳过优先级与 stale60 写入且不覆盖原文件', () => {
  const dir = makeTempDir();
  try {
    const issueUrl = 'https://github.com/PraiseZhu/ai-workspace/issues/300';
    const mon1 = Date.parse('2026-12-14T00:08:00Z');
    const makeFixtures = () => ({
      boardItems: [{
        id: 'PVTI_300',
        content: { url: issueUrl, title: '新建独立 issue', state: 'OPEN', createdAt: '2026-12-11T00:00:00Z', updatedAt: '2026-12-11T00:00:00Z', author: { login: 'PraiseZhu' }, assignees: { nodes: [] }, labels: { nodes: [] } },
        kind: null,
        status: { name: 'Todo' },
        group: { optionId: 'grp-praise', name: 'Praise Issue' },
        prs: { text: '' },
        priority: null,
        acceptance: null,
        verdict: { text: '' },
      }],
      authorSearchItems: [{
        html_url: issueUrl,
        state: 'open',
        title: '新建独立 issue',
        body: '优先级：P1',
        parent_issue_url: null,
        assignees: [],
        updated_at: '2026-12-11T00:00:00Z',
        user: { login: 'PraiseZhu' },
      }],
      stale60SearchItems: [{
        html_url: 'https://github.com/PraiseZhu/ai-workspace/issues/10',
        state: 'open',
        title: '老 issue',
        body: '',
        parent_issue_url: null,
        assignees: [],
        updated_at: '2026-09-01T00:00:00Z',
        user: { login: 'PraiseZhu' },
      }],
    });

    const brokenPath = join(dir, 'board-sync-state.json');
    for (const badContent of ['{broken json', '[]', '{"priorities":"bad"}', '{"stale60":{"notified":[]}}']) {
      writeFileSync(brokenPath, badContent);
      const client = makeFakeBoardClient(makeFixtures());
      const report = syncBoard({ client, dryRun: false, now: mon1, stateDir: dir });
      assert.ok(report.errors.length > 0, `期望报错: ${badContent}`);
      assert.equal(report.prioritySet.length, 0);
      assert.equal(client.itemsState.get(issueUrl).priority, null);
      assert.equal(report.stale60Checked, false);
      assert.equal(readFileSync(brokenPath, 'utf8'), badContent);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('预审 P2-1：子 issue 所在批次 GraphQL 失败时，不覆盖或清空父 issue 既有关联 PR', () => {
  const dir = makeTempDir();
  try {
    const rootUrl = 'https://github.com/PraiseZhu/ai-workspace/issues/400';
    // 造 26 条活跃条目，使父 issue 在第 1 批（0..24），其子 issue 落在第 2 批（25）
    const boardItems = [];
    const authorSearchItems = [];
    boardItems.push({
      id: 'PVTI_ROOT_400',
      content: { url: rootUrl, title: '[总] 跨批次总 issue', state: 'OPEN', createdAt: '2026-12-11T00:00:00Z', updatedAt: '2026-12-11T00:00:00Z', author: { login: 'PraiseZhu' }, assignees: { nodes: [] }, labels: { nodes: [] } },
      kind: { name: '总issue' },
      status: { name: 'In Progress' },
      group: { optionId: 'grp-praise', name: 'Praise Issue' },
      prs: { text: '#401🟣' },
      priority: { name: 'P2' },
      acceptance: null,
      verdict: { text: '' },
    });
    authorSearchItems.push({
      html_url: rootUrl,
      state: 'open',
      title: '[总] 跨批次总 issue',
      body: '',
      parent_issue_url: null,
      assignees: [],
      updated_at: '2026-12-11T00:00:00Z',
      user: { login: 'PraiseZhu' },
    });
    for (let i = 1; i <= 24; i++) {
      const u = `https://github.com/PraiseZhu/ai-workspace/issues/${410 + i}`;
      boardItems.push({
        id: `PVTI_FILL_${i}`,
        content: { url: u, title: `占位 ${i}`, state: 'OPEN', createdAt: '2026-12-11T00:00:00Z', updatedAt: '2026-12-11T00:00:00Z', author: { login: 'PraiseZhu' }, assignees: { nodes: [] }, labels: { nodes: [] } },
        kind: null,
        status: { name: 'Todo' },
        group: { optionId: 'grp-praise', name: 'Praise Issue' },
        prs: { text: '' },
        priority: { name: 'P2' },
        acceptance: null,
        verdict: { text: '' },
      });
      authorSearchItems.push({
        html_url: u,
        state: 'open',
        title: `占位 ${i}`,
        body: '',
        parent_issue_url: null,
        assignees: [],
        updated_at: '2026-12-11T00:00:00Z',
        user: { login: 'PraiseZhu' },
      });
    }
    const childUrl = 'https://github.com/PraiseZhu/ai-workspace/issues/499';
    boardItems.push({
      id: 'PVTI_CHILD_499',
      content: { url: childUrl, title: '[子1/1] 落在第二批的子 issue', state: 'OPEN', createdAt: '2026-12-11T00:00:00Z', updatedAt: '2026-12-11T00:00:00Z', author: { login: 'PraiseZhu' }, assignees: { nodes: [] }, labels: { nodes: [] } },
      kind: { name: '子issue' },
      status: { name: 'Todo' },
      group: { optionId: 'grp-praise', name: 'Praise Issue' },
      prs: { text: '#401🟣' },
      priority: { name: 'P2' },
      acceptance: null,
      verdict: { text: '' },
    });
    authorSearchItems.push({
      html_url: childUrl,
      state: 'open',
      title: '[子1/1] 落在第二批的子 issue',
      body: '',
      parent_issue_url: 'https://api.github.com/repos/PraiseZhu/ai-workspace/issues/400',
      assignees: [],
      updated_at: '2026-12-11T00:00:00Z',
      user: { login: 'PraiseZhu' },
    });

    const baseClient = makeFakeBoardClient({ boardItems, authorSearchItems });
    let batchCount = 0;
    const origGraphql = baseClient.graphql;
    baseClient.graphql = (query, vars) => {
      if (query.includes('resource(url:')) {
        batchCount += 1;
        if (batchCount === 2) throw new Error('模拟第二批 GraphQL 超时');
      }
      return origGraphql(query, vars);
    };

    const report = syncBoard({ client: baseClient, dryRun: false, stateDir: dir });
    assert.ok(report.errors.some((e) => e.includes('模拟第二批 GraphQL 超时')));
    assert.equal(baseClient.itemsState.get(rootUrl).prs.text, '#401🟣');
    assert.equal(report.prsSet.some((s) => s.includes('/400')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('预审 P2-2：周一遇到前置错误时不提前落盘 stale60，下一轮无错运行正常输出清单', () => {
  const dir = makeTempDir();
  try {
    const mon1 = Date.parse('2026-12-14T00:08:00Z');
    const staleOldUrl = 'https://github.com/PraiseZhu/ai-workspace/issues/10';
    const stale60SearchItems = [{
      html_url: staleOldUrl,
      state: 'open',
      title: '60 天没动静的总 issue',
      body: '',
      parent_issue_url: null,
      assignees: [],
      updated_at: '2026-09-01T00:00:00Z',
      user: { login: 'PraiseZhu' },
    }];

    // 第一轮：handled.json 损坏触发前置错误（且不覆盖 pending.json）
    const pendingPath = join(dir, 'pending.json');
    const handledPath = join(dir, 'handled.json');
    writeFileSync(pendingPath, '{"schemaVersion":1,"items":[{"keep":"old"}]}');
    writeFileSync(handledPath, '{broken handled');
    const c1 = makeFakeBoardClient({ stale60SearchItems });
    const r1 = syncBoard({ client: c1, dryRun: false, now: mon1, stateDir: dir });
    assert.ok(r1.errors.some((e) => e.includes('handled.json')));
    assert.equal(r1.stale60Checked, false);
    assert.deepEqual(r1.stale60, []);
    assert.equal(readFileSync(pendingPath, 'utf8'), '{"schemaVersion":1,"items":[{"keep":"old"}]}');
    const stateAfterR1 = JSON.parse(readFileSync(join(dir, 'board-sync-state.json'), 'utf8'));
    assert.equal(stateAfterR1.stale60.lastRunDate, null);

    // 8 分钟后修复 handled.json 再跑，周一第一轮正常输出 60 天清单
    writeFileSync(handledPath, '{"schemaVersion":1,"items":[]}');
    const c2 = makeFakeBoardClient({ stale60SearchItems });
    const r2 = syncBoard({ client: c2, dryRun: false, now: mon1 + 8 * 60 * 1000, stateDir: dir });
    assert.deepEqual(r2.errors, []);
    assert.equal(r2.stale60Checked, true);
    assert.deepEqual(r2.stale60.map((s) => s.ref), ['PraiseZhu/ai-workspace/issues/10']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('边界回归：超 100 条评论回溯、incomplete_results 抛错、readBoard 空项目报错、非活动子 issue 归档例外与看门狗不享例外', () => {
  const dir = makeTempDir();
  try {
    // 1. readBoard 找不到项目抛明确错误
    assert.throws(
      () => readBoard({ graphql: () => ({ user: { projectV2: null } }) }),
      /未找到用户 PraiseZhu 的项目 #1/,
    );

    // 2. searchIssuesAllPages 遇到 incomplete_results: true 抛错
    const incompleteClient = makeFakeBoardClient();
    const origGhJson = incompleteClient.ghJson;
    incompleteClient.ghJson = (args) => {
      if (args[3] === 'search/issues') return { items: [], incomplete_results: true };
      return origGhJson(args);
    };
    assert.throws(() => syncBoard({ client: incompleteClient, dryRun: true, stateDir: dir }), /结果不完整/);

    // 3. 超过 100 条评论回溯找到 BUILD 验收评论 + 非活动子 issue 归档例外（正常子 issue 留着，看门狗子 issue 仍归档）
    const rootUrl = 'https://github.com/PraiseZhu/ai-workspace/issues/500';
    const oldNormalChildUrl = 'https://github.com/PraiseZhu/ai-workspace/issues/501';
    const oldWatchdogChildUrl = 'https://github.com/PraiseZhu/ai-workspace/issues/502';
    const client = makeFakeBoardClient({
      boardItems: [
        {
          id: 'PVTI_500',
          content: { url: rootUrl, title: '[总] 评论很多的 issue', state: 'OPEN', createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-12-11T00:00:00Z', author: { login: 'PraiseZhu' }, assignees: { nodes: [] }, labels: { nodes: [] } },
          kind: { name: '总issue' },
          status: { name: 'In Progress' },
          group: { optionId: 'grp-praise', name: 'Praise Issue' },
          prs: { text: '' },
          priority: { name: 'P1' },
          acceptance: null,
          verdict: { text: '' },
        },
        {
          id: 'PVTI_501',
          content: { url: oldNormalChildUrl, title: '[子1/2] 30 天没动静的正常子 issue', state: 'CLOSED', createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-02T00:00:00Z', author: { login: 'PraiseZhu' }, assignees: { nodes: [] }, labels: { nodes: [] } },
          kind: { name: '子issue' },
          status: { name: 'Done' },
          group: { optionId: 'grp-praise', name: 'Praise Issue' },
          prs: { text: '' },
          priority: { name: 'P2' },
          acceptance: null,
          verdict: { text: '' },
        },
        {
          id: 'PVTI_502',
          content: { url: oldWatchdogChildUrl, title: '误挂成子 issue 的看门狗', state: 'OPEN', createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-02T00:00:00Z', author: { login: 'PraiseZhu' }, assignees: { nodes: [] }, labels: { nodes: [] } },
          kind: { name: '子issue' },
          status: { name: 'Todo' },
          group: { optionId: 'grp-praise', name: 'Praise Issue' },
          prs: { text: '' },
          priority: { name: 'P2' },
          acceptance: null,
          verdict: { text: '' },
        },
      ],
      authorSearchItems: [{
        html_url: rootUrl,
        state: 'open',
        title: '[总] 评论很多的 issue',
        body: '优先级：P1',
        parent_issue_url: null,
        assignees: [],
        updated_at: '2026-12-11T00:00:00Z',
        user: { login: 'PraiseZhu' },
      }],
      issueByUrl: {
        [oldNormalChildUrl]: {
          state: 'closed',
          title: '[子1/2] 30 天没动静的正常子 issue',
          body: '普通正文',
          parent_issue_url: 'https://api.github.com/repos/PraiseZhu/ai-workspace/issues/500',
          assignees: [],
          updated_at: '2026-10-02T00:00:00Z',
          user: { login: 'PraiseZhu' },
        },
        [oldWatchdogChildUrl]: {
          state: 'open',
          title: '误挂成子 issue 的看门狗',
          body: '这个 issue 由 `.github/workflows/review-watchdog.yml` 自动维护',
          parent_issue_url: 'https://api.github.com/repos/PraiseZhu/ai-workspace/issues/500',
          assignees: [],
          updated_at: '2026-10-02T00:00:00Z',
          user: { login: 'PraiseZhu' },
        },
      },
      batchResourceMap: {
        [rootUrl]: {
          closedByPullRequestsReferences: { nodes: [] },
          timelineItems: { nodes: [] },
          comments: {
            pageInfo: { hasPreviousPage: true, startCursor: 'CUR_PAGE_1' },
            nodes: [{ createdAt: '2026-12-11T05:00:00Z', author: { __typename: 'User', login: 'PraiseZhu' }, body: '后续讨论' }],
          },
        },
      },
    });
    const origGql = client.graphql;
    client.graphql = (query, vars = {}) => {
      if (query.includes('comments(last:100,before:$before)')) {
        assert.equal(vars.before, 'CUR_PAGE_1');
        return {
          repository: {
            issue: {
              comments: {
                pageInfo: { hasPreviousPage: false, startCursor: null },
                nodes: [{
                  createdAt: '2026-12-10T02:00:00Z',
                  author: { __typename: 'Bot', login: 'praisebuild' },
                  body: '[BUILD] 总 issue 验收 · 第 1 次：通过\n全部达标',
                }],
              },
            },
          },
        };
      }
      return origGql(query, vars);
    };

    const report = syncBoard({ client, dryRun: false, stateDir: dir });
    assert.deepEqual(report.errors, []);
    assert.equal(client.itemsState.get(rootUrl).acceptance.name, '通过');
    assert.equal(client.itemsState.get(rootUrl).verdict.text, '第 1 次：通过（2026-12-10）');
    // 正常非活动子 issue 因父 issue 还开着而保留；看门狗子 issue 仍被归档
    assert.equal(client.itemsState.has(oldNormalChildUrl), true);
    assert.equal(client.itemsState.has(oldWatchdogChildUrl), false);
    assert.deepEqual(report.archived, ['PraiseZhu/ai-workspace/issues/502']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function isBoardOnlyCall(entry) {
  if (entry.method === 'gh' || entry.method === 'ghJson') {
    return Array.isArray(entry.args) && entry.args[0] === 'project';
  }
  if (entry.method === 'graphql' || entry.method === 'graphqlInput') {
    return /projectV2/i.test(String(entry.query ?? ''));
  }
  return false;
}

function makeSplitFakeClients(options = {}) {
  const base = makeFakeBoardClient(options);
  let projectUpdatedAt = options.projectUpdatedAt ?? '2026-12-13T01:00:00Z';
  let bumpSeq = 0;
  const bumpProjectUpdatedAt = () => {
    bumpSeq += 1;
    projectUpdatedAt = new Date(Date.parse('2026-12-13T01:00:00Z') + bumpSeq * 5000).toISOString();
  };

  const boardCalls = [];
  const triageCalls = [];
  const earlierCommentsByUrl = options.earlierCommentsByUrl ?? {};

  const boardClient = {
    identity: 'personal',
    calls: boardCalls,
    mutations: base.mutations,
    itemsState: base.itemsState,
    getProjectUpdatedAt: () => projectUpdatedAt,
    setProjectUpdatedAt: (iso) => { projectUpdatedAt = iso; },
    gh(args) {
      boardCalls.push({ method: 'gh', args });
      const res = base.gh(args);
      bumpProjectUpdatedAt();
      return res;
    },
    ghJson(args) {
      boardCalls.push({ method: 'ghJson', args });
      const res = base.ghJson(args);
      if (args[0] === 'project' && args[1] === 'item-add') bumpProjectUpdatedAt();
      return res;
    },
    graphql(query, vars = {}) {
      boardCalls.push({ method: 'graphql', query, vars });
      if (query.includes('projectV2(number:$n)')) {
        const res = base.graphql(query, vars);
        res.user.projectV2.updatedAt = projectUpdatedAt;
        return res;
      }
      return base.graphql(query, vars);
    },
    graphqlInput(query, variables = {}) {
      boardCalls.push({ method: 'graphqlInput', query, variables });
      const res = base.graphqlInput(query, variables);
      bumpProjectUpdatedAt();
      return res;
    },
  };

  const triageClient = {
    identity: 'app',
    app: TRIAGE_APP,
    calls: triageCalls,
    gh(args, callOptions = {}) {
      triageCalls.push({ method: 'gh', args, app: TRIAGE_APP, callOptions });
      return base.gh(args);
    },
    ghJson(args, callOptions = {}) {
      triageCalls.push({ method: 'ghJson', args, app: TRIAGE_APP, callOptions });
      return base.ghJson(args);
    },
    graphql(query, vars = {}, callOptions = {}) {
      triageCalls.push({ method: 'graphql', query, vars, app: TRIAGE_APP, callOptions });
      if (query.includes('comments(last:100,before:$before)')) {
        const url = `https://github.com/${vars.o}/${vars.r}/issues/${vars.n}`;
        return {
          repository: {
            issue: {
              comments: earlierCommentsByUrl[url] ?? { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: [] },
            },
          },
        };
      }
      return base.graphql(query, vars);
    },
  };

  return { boardClient, triageClient, base };
}

test('#191 SC1: 看板同步中所有非看板读取经 PraiseTriage，个人客户端仅记录看板调用', () => {
  const dir = makeTempDir();
  try {
    const mon1 = Date.parse('2026-12-14T00:08:00Z');
    const rootUrl = 'https://github.com/PraiseZhu/ai-workspace/issues/600';
    const childUrl = 'https://github.com/PraiseZhu/ai-workspace/issues/601';
    const xindongUrl = 'https://github.com/xindong/cindy-mivo-plugin/issues/602';
    const newUrl = 'https://github.com/PraiseZhu/ai-workspace/issues/603';
    const inactiveChildUrl = 'https://github.com/PraiseZhu/ai-workspace/issues/604';
    const obsoleteUrl = 'https://github.com/PraiseZhu/ai-workspace/issues/605';

    const fixtures = {
      boardItems: [
        {
          id: 'PVTI_600',
          content: { url: rootUrl, title: '[总] 身份拆分', state: 'OPEN', createdAt: '2026-12-10T00:00:00Z', updatedAt: '2026-12-12T00:00:00Z', author: { login: 'PraiseZhu' }, assignees: { nodes: [] }, labels: { nodes: [{ name: '总issue' }] } },
          kind: { name: '总issue' },
          status: { name: 'Todo' },
          group: { optionId: 'grp-praise', name: 'Praise Issue' },
          prs: { text: '' },
          priority: null,
          acceptance: null,
          verdict: { text: '' },
        },
        {
          id: 'PVTI_604',
          content: { url: inactiveChildUrl, title: '[子] 老子项', state: 'OPEN', createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-02T00:00:00Z', author: { login: 'PraiseZhu' }, assignees: { nodes: [] }, labels: { nodes: [] } },
          kind: { name: '子issue' },
          status: { name: 'Todo' },
          group: { optionId: 'grp-praise', name: 'Praise Issue' },
          prs: { text: '' },
          priority: { name: 'P2' },
          acceptance: null,
          verdict: { text: '' },
        },
        {
          id: 'PVTI_605',
          content: { url: obsoleteUrl, title: '旧条目', state: 'CLOSED', createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-02T00:00:00Z', author: { login: 'PraiseZhu' }, assignees: { nodes: [] }, labels: { nodes: [] } },
          kind: null,
          status: { name: 'Done' },
          group: { optionId: 'grp-praise', name: 'Praise Issue' },
          prs: { text: '' },
          priority: { name: 'P2' },
          acceptance: null,
          verdict: { text: '' },
        },
      ],
      authorSearchItems: [
        { html_url: rootUrl, state: 'open', title: '[总] 身份拆分', body: '优先级：P1', parent_issue_url: null, assignees: [], updated_at: '2026-12-12T00:00:00Z', user: { login: 'PraiseZhu' } },
        { html_url: childUrl, state: 'open', title: '[子1/2] 子项', body: '优先级：P2', parent_issue_url: 'https://api.github.com/repos/PraiseZhu/ai-workspace/issues/600', assignees: [], updated_at: '2026-12-12T00:00:00Z', user: { login: 'PraiseZhu' } },
        { html_url: xindongUrl, state: 'open', title: 'Mivo 仓任务', body: '优先级：P1', parent_issue_url: null, assignees: [], updated_at: '2026-12-12T00:00:00Z', user: { login: 'PraiseZhu' } },
        { html_url: newUrl, state: 'open', title: '新加入任务', body: '优先级：P2', parent_issue_url: null, assignees: [], updated_at: '2026-12-12T00:00:00Z', user: { login: 'PraiseZhu' } },
      ],
      issueByUrl: {
        [inactiveChildUrl]: {
          state: 'open',
          title: '[子] 老子项',
          body: '正文',
          parent_issue_url: 'https://api.github.com/repos/PraiseZhu/ai-workspace/issues/600',
          assignees: [],
          updated_at: '2026-10-02T00:00:00Z',
          user: { login: 'PraiseZhu' },
        },
      },
      batchResourceMap: {
        [rootUrl]: {
          closedByPullRequestsReferences: { nodes: [] },
          timelineItems: { nodes: [] },
          comments: {
            pageInfo: { hasPreviousPage: true, startCursor: 'CUR_SC1' },
            nodes: [{ createdAt: '2026-12-12T00:00:00Z', author: { __typename: 'User', login: 'PraiseZhu' }, body: '普通讨论' }],
          },
        },
      },
      earlierCommentsByUrl: {
        [rootUrl]: {
          pageInfo: { hasPreviousPage: false, startCursor: null },
          nodes: [{ createdAt: '2026-12-11T00:00:00Z', author: { __typename: 'Bot', login: 'praisebuild' }, body: '[BUILD] 总 issue 验收 · 第 1 次：通过' }],
        },
      },
      stale60SearchItems: [{
        html_url: 'https://github.com/PraiseZhu/ai-workspace/issues/10',
        state: 'open',
        title: '60 天没动静',
        body: '',
        parent_issue_url: null,
        assignees: [],
        updated_at: '2026-09-01T00:00:00Z',
        user: { login: 'PraiseZhu' },
      }],
    };

    // 1) 注入两个假客户端：验证调用归属严格分离
    const { boardClient, triageClient } = makeSplitFakeClients(fixtures);
    const report = syncBoard({ boardClient, triageClient, dryRun: false, now: mon1, stateDir: dir });
    assert.deepEqual(report.errors, []);

    assert.ok(triageClient.calls.length > 0);
    assert.ok(triageClient.calls.every((c) => c.app === 'praisetriage'));
    assert.ok(triageClient.calls.some((c) => c.method === 'ghJson' && c.args[3] === 'search/issues'), 'search/issues 应经 PraiseTriage');
    assert.ok(triageClient.calls.some((c) => c.method === 'ghJson' && /^repos\/[^/]+\/[^/]+\/issues\/\d+$/.test(c.args[1] ?? '')), 'repos/*/issues/* 读取应经 PraiseTriage');
    assert.ok(triageClient.calls.some((c) => c.method === 'graphql' && c.query.includes('resource(url:')), '关联 PR 批量查询应经 PraiseTriage');
    assert.ok(triageClient.calls.some((c) => c.method === 'graphql' && c.query.includes('comments(last:100,before:$before)')), '评论分页应经 PraiseTriage');
    assert.ok(triageClient.calls.every((c) => !isBoardOnlyCall(c)), 'PraiseTriage 客户端不应收到任何看板调用');

    assert.ok(boardClient.calls.length > 0);
    assert.ok(
      boardClient.calls.every((c) => isBoardOnlyCall(c)),
      `个人客户端只应收到看板调用，实际出现非看板调用：${JSON.stringify(boardClient.calls.filter((c) => !isBoardOnlyCall(c)))}`,
    );

    // 2) 真实 createTriageClient + createPersonalBoardClient：校验传入 exec 的 env（GH_APP=praisetriage vs personal）与多 owner 路由
    const dir2 = makeTempDir();
    try {
      const backing = makeSplitFakeClients(fixtures);
      const tokenCalls = [];
      const triageExecCalls = [];
      const boardExecCalls = [];
      const fallbackOwners = [];

      const realTriage = createTriageClient({
        owner: 'PraiseZhu',
        getToken: (targetOwner, opts) => {
          tokenCalls.push({ owner: targetOwner, app: opts.app, write: opts.write });
          return `tok-${opts.app}-${targetOwner}`;
        },
        onPersonalFallback: (fallbackOwner) => fallbackOwners.push(fallbackOwner),
        exec: (_cmd, args, opts) => {
          triageExecCalls.push({ args, ghApp: opts.env?.GH_APP, ghToken: opts.env?.GH_TOKEN });
          if (args[0] === 'api' && args[1] === 'graphql') {
            const q = args.find((a) => a.startsWith('query=')).slice(6);
            const vars = {};
            for (let i = 0; i < args.length; i++) {
              if (args[i] === '-F' && args[i + 1]) {
                const eq = args[i + 1].indexOf('=');
                vars[args[i + 1].slice(0, eq)] = args[i + 1].slice(eq + 1);
              }
            }
            return JSON.stringify({ data: backing.triageClient.graphql(q, vars) });
          }
          return JSON.stringify(backing.triageClient.ghJson(args));
        },
      });

      const realBoard = createPersonalBoardClient((_cmd, args, opts) => {
        boardExecCalls.push({ args, ghApp: opts.env?.GH_APP, ghToken: opts.env?.GH_TOKEN });
        if (args[0] === 'api' && args[1] === 'graphql' && args.includes('--input')) {
          const parsed = JSON.parse(opts.input);
          return JSON.stringify({ data: backing.boardClient.graphqlInput(parsed.query, parsed.variables) });
        }
        if (args[0] === 'api' && args[1] === 'graphql') {
          const q = args.find((a) => a.startsWith('query=')).slice(6);
          const vars = {};
          for (let i = 0; i < args.length; i++) {
            if (args[i] === '-F' && args[i + 1]) {
              const eq = args[i + 1].indexOf('=');
              vars[args[i + 1].slice(0, eq)] = args[i + 1].slice(eq + 1);
            }
          }
          return JSON.stringify({ data: backing.boardClient.graphql(q, vars) });
        }
        if (args[0] === 'project' && args[1] === 'item-add') {
          return JSON.stringify(backing.boardClient.ghJson(args));
        }
        return backing.boardClient.gh(args);
      });

      const rReal = syncBoard({ boardClient: realBoard, triageClient: realTriage, dryRun: false, now: mon1, stateDir: dir2, handoffRepos: TEST_HANDOFF_REPOS });
      assert.deepEqual(rReal.errors, []);

      assert.ok(tokenCalls.length > 0);
      assert.ok(tokenCalls.every((t) => t.app === 'praisetriage' && t.write === false));
      assert.ok(tokenCalls.some((t) => t.owner === 'PraiseZhu'), '应为 PraiseZhu 签发 PraiseTriage 令牌');
      assert.ok(tokenCalls.some((t) => t.owner === 'xindong'), '应为 xindong 签发 PraiseTriage 令牌');

      const isUninstalledFallbackSearch = (c) => {
        if (c.args[3] !== 'search/issues') return false;
        const q = c.args.find((a) => a.startsWith('q=')) ?? '';
        return q.includes('repo:maintainer-d/') || q.includes('is:private');
      };
      const fallbackCalls = triageExecCalls.filter(isUninstalledFallbackSearch);
      const appScopedCalls = triageExecCalls.filter((c) => !isUninstalledFallbackSearch(c));
      assert.equal(appScopedCalls.length + fallbackCalls.length, triageExecCalls.length);
      assert.ok(appScopedCalls.length > 0);
      assert.ok(
        appScopedCalls.every((c) => c.ghApp === 'praisetriage' && c.ghToken?.startsWith('tok-praisetriage-')),
        '所有已装 App owner 的非看板读取都必须携带 PraiseTriage 令牌',
      );
      // 外部未安装 App 的私有仓（交接仓与外部私有仓作者搜索）显式走 personal_fallback，其余全部走 App
      assert.ok(fallbackCalls.length >= 2);
      assert.ok(fallbackCalls.every((c) => c.ghApp === undefined && c.ghToken === undefined));
      assert.ok(fallbackOwners.some((o) => /maintainer-d/.test(o)));
      assert.ok(fallbackOwners.includes('external-private'));

      assert.ok(boardExecCalls.length > 0);
      assert.ok(boardExecCalls.every((c) => c.ghToken === undefined && c.ghApp === undefined), '个人看板客户端必须剥离 App/GH_TOKEN');
      assert.ok(
        boardExecCalls.every((c) => c.args[0] === 'project' || (c.args[0] === 'api' && c.args[1] === 'graphql')),
        '个人看板客户端不应执行任何非看板 REST/CLI 调用',
      );
    } finally {
      rmSync(dir2, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#191 SC3: App 令牌取不到时非 0 退出、stderr 写明 owner、看板写入 0 次且个人客户端无非看板调用', () => {
  const dir = makeTempDir();
  try {
    // 1) PraiseZhu 令牌获取抛错：直接失败且带 owner，看板 0 调用 0 写入，无个人回退
    const { boardClient } = makeSplitFakeClients();
    const fallbackOwners = [];
    const failingTriage = createTriageClient({
      owner: 'PraiseZhu',
      getToken: () => { throw new Error('agent-secret unavailable'); },
      onPersonalFallback: (o) => fallbackOwners.push(o),
      exec: () => { throw new Error('令牌失败时不应执行 gh'); },
    });
    assert.throws(
      () => syncBoard({ boardClient, triageClient: failingTriage, dryRun: false, stateDir: dir }),
      (err) => err.name === 'AppTokenError' && /PraiseZhu/.test(err.message),
    );
    assert.equal(boardClient.calls.length, 0);
    assert.equal(boardClient.mutations.length, 0);
    assert.deepEqual(fallbackOwners, []);

    // 2) PraiseZhu 成功但 xindong 令牌失败：同样在看板写入前中止并写明 xindong
    const { boardClient: board2 } = makeSplitFakeClients();
    const fallback2 = [];
    const failingXindong = createTriageClient({
      owner: 'PraiseZhu',
      getToken: (targetOwner) => {
        if (targetOwner === 'xindong') throw new Error('mint failed');
        return 'tok-praisezhu';
      },
      onPersonalFallback: (o) => fallback2.push(o),
      exec: (_cmd, args) => {
        if (args[3] === 'search/issues') return JSON.stringify({ total_count: 0, items: [], incomplete_results: false });
        throw new Error(`unexpected exec: ${JSON.stringify(args)}`);
      },
    });
    assert.throws(
      () => syncBoard({ boardClient: board2, triageClient: failingXindong, dryRun: false, stateDir: dir }),
      (err) => err.name === 'AppTokenError' && /xindong/.test(err.message),
    );
    assert.equal(board2.calls.length, 0);
    assert.equal(board2.mutations.length, 0);
    assert.deepEqual(fallback2, []);

    // 3) CLI 真实子进程：屏蔽 agent-secret 与 ssh 令签发失败 → 非 0 退出且 stderr 含 PraiseZhu
    const fakeBin = makeTempDir();
    const emptyCache = makeTempDir();
    try {
      const fakeAgentSecret = join(fakeBin, 'agent-secret');
      const fakeSsh = join(fakeBin, 'ssh');
      writeFileSync(fakeAgentSecret, '#!/bin/sh\nexit 2\n');
      writeFileSync(fakeSsh, '#!/bin/sh\necho "ssh disabled in test" >&2\nexit 255\n');
      chmodSync(fakeAgentSecret, 0o755);
      chmodSync(fakeSsh, 0o755);

      const cli = spawnSync(process.execPath, [BOARD_SYNC_SCRIPT, '--dry-run'], {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
          APPROVE_EXEC_STATE_DIR: emptyCache,
          TASK_DASHBOARD_STATE_DIR: dir,
        },
      });
      assert.notEqual(cli.status, 0, 'App 令牌取不到时 CLI 必须非 0 退出');
      assert.match(cli.stderr, /PraiseZhu/, `stderr 必须写明 owner，实际：${cli.stderr}`);
    } finally {
      rmSync(fakeBin, { recursive: true, force: true });
      rmSync(emptyCache, { recursive: true, force: true });
    }

    // 4) 绝不能发生的事：App 读取失败（如批量 GraphQL / getInfo 报错）时整轮不写看板、不归档、不改状态
    const keepUrl = 'https://github.com/PraiseZhu/ai-workspace/issues/610';
    const obsoleteUrl = 'https://github.com/PraiseZhu/ai-workspace/issues/611';
    const { boardClient: bc3, triageClient: tc3 } = makeSplitFakeClients({
      boardItems: [
        {
          id: 'PVTI_610',
          content: { url: keepUrl, title: '需更新状态的 issue', state: 'OPEN', createdAt: '2026-12-10T00:00:00Z', updatedAt: '2026-12-12T00:00:00Z', author: { login: 'PraiseZhu' }, assignees: { nodes: [] }, labels: { nodes: [] } },
          kind: null,
          status: null,
          group: { optionId: 'grp-praise', name: 'Praise Issue' },
          prs: { text: '' },
          priority: null,
          acceptance: null,
          verdict: { text: '' },
        },
        {
          id: 'PVTI_611',
          content: { url: obsoleteUrl, title: '本会被归档的旧条目', state: 'CLOSED', createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-02T00:00:00Z', author: { login: 'PraiseZhu' }, assignees: { nodes: [] }, labels: { nodes: [] } },
          kind: null,
          status: { name: 'Done' },
          group: { optionId: 'grp-praise', name: 'Praise Issue' },
          prs: { text: '' },
          priority: { name: 'P2' },
          acceptance: null,
          verdict: { text: '' },
        },
      ],
      authorSearchItems: [
        { html_url: keepUrl, state: 'open', title: '需更新状态的 issue', body: '优先级：P1', parent_issue_url: null, assignees: [], updated_at: '2026-12-12T00:00:00Z', user: { login: 'PraiseZhu' } },
      ],
    });
    const origGql = tc3.graphql;
    tc3.graphql = (q, vars, opts) => {
      if (q.includes('resource(url:')) throw new Error('模拟 PraiseTriage GraphQL 502');
      return origGql(q, vars, opts);
    };
    const rIncomplete = syncBoard({ boardClient: bc3, triageClient: tc3, dryRun: false, stateDir: dir });
    assert.ok(rIncomplete.errors.some((e) => e.includes('模拟 PraiseTriage GraphQL 502')));
    assert.equal(bc3.mutations.length, 0, '读不全时绝不能写入看板');
    assert.deepEqual(rIncomplete.archived, [], '读不全时绝不能归档任何条目');
    assert.deepEqual(rIncomplete.statusSet, [], '读不全时绝不能修改状态');
    assert.equal(bc3.itemsState.has(obsoleteUrl), true, '原有看板条目必须保持未归档');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#191 SC4: 相同夹具输入下，拆分后看板写入调用序列（含跨 owner 顺序）与冻结基线完全一致', () => {
  const dirSplit = makeTempDir();
  try {
    const now = Date.parse('2026-12-13T04:00:00Z');
    const rootUrl = 'https://github.com/PraiseZhu/ai-workspace/issues/700';
    const newUrl = 'https://github.com/PraiseZhu/ai-workspace/issues/701';
    const unarchiveUrl = 'https://github.com/PraiseZhu/ai-workspace/issues/702';
    const archiveUrl = 'https://github.com/PraiseZhu/ai-workspace/issues/703';
    const xindongUrl = 'https://github.com/xindong/cindy-mivo-plugin/issues/704';

    // 模拟真实安装隔离：PraiseZhu 搜索只返回 PraiseZhu 仓，xindong 搜索只返回 xindong 仓，
    // 且 xindong#704 的 updated_at 晚于 PraiseZhu 条目（旧版单次搜索时 xindong#704 排在最前）。
    const { boardClient, triageClient } = makeSplitFakeClients({
      boardItems: [
        {
          id: 'PVTI_700',
          content: { url: rootUrl, title: '[总] 序列一致性测试', state: 'OPEN', createdAt: '2026-12-10T00:00:00Z', updatedAt: '2026-12-12T00:00:00Z', author: { login: 'PraiseZhu' }, assignees: { nodes: [] }, labels: { nodes: [{ name: '总issue' }] } },
          kind: null,
          status: null,
          group: null,
          prs: { text: '' },
          priority: null,
          acceptance: null,
          verdict: { text: '' },
        },
        {
          id: 'PVTI_703',
          content: { url: archiveUrl, title: '过期归档条目', state: 'CLOSED', createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-02T00:00:00Z', author: { login: 'PraiseZhu' }, assignees: { nodes: [] }, labels: { nodes: [] } },
          kind: null,
          status: { name: 'Done' },
          group: { optionId: 'grp-praise', name: 'Praise Issue' },
          prs: { text: '' },
          priority: { name: 'P2' },
          acceptance: null,
          verdict: { text: '' },
        },
      ],
      authorSearchItems: [
        { html_url: unarchiveUrl, state: 'open', title: '重新活跃的归档条目', body: '优先级：P2', parent_issue_url: null, assignees: [], updated_at: '2026-12-12T02:00:00Z', user: { login: 'PraiseZhu' } },
        { html_url: newUrl, state: 'open', title: '[子1/2] 新增条目', body: '优先级：P1', parent_issue_url: 'https://api.github.com/repos/PraiseZhu/ai-workspace/issues/700', assignees: [{ login: 'teammate' }], updated_at: '2026-12-12T01:00:00Z', user: { login: 'PraiseZhu' } },
        { html_url: rootUrl, state: 'open', title: '[总] 序列一致性测试', body: '优先级：P0', parent_issue_url: null, assignees: [], updated_at: '2026-12-12T00:00:00Z', user: { login: 'PraiseZhu' } },
      ],
      xindongSearchItems: [
        { html_url: xindongUrl, state: 'open', title: 'Mivo 跨仓任务', body: '优先级：P1', parent_issue_url: null, assignees: [], updated_at: '2026-12-12T04:00:00Z', user: { login: 'PraiseZhu' } },
      ],
      archivedLookup: {
        [unarchiveUrl]: {
          id: 'PVTI_ARCHIVED_702',
          isArchived: true,
          project: { id: 'PROJ_1' },
          kind: null,
          status: { name: 'Done' },
          group: { optionId: 'grp-praise', name: 'Praise Issue' },
          prs: { text: '' },
          priority: null,
          acceptance: null,
          verdict: { text: '' },
        },
      },
      batchResourceMap: {
        [rootUrl]: {
          closedByPullRequestsReferences: {
            nodes: [{ number: 710, state: 'OPEN', isDraft: false, url: 'https://github.com/PraiseZhu/ai-workspace/pull/710', repository: { nameWithOwner: 'PraiseZhu/ai-workspace' } }],
          },
          timelineItems: { nodes: [] },
          comments: {
            pageInfo: { hasPreviousPage: false, startCursor: null },
            nodes: [{ createdAt: '2026-12-12T03:00:00Z', author: { __typename: 'Bot', login: 'praisebuild' }, body: '[BUILD] 总 issue 验收 · 第 1 次：待人工手测' }],
          },
        },
      },
    });

    const rSplit = syncBoard({ boardClient, triageClient, dryRun: false, now, stateDir: dirSplit });
    assert.deepEqual(rSplit.errors, []);

    // 冻结的改前基线写入序列（直接对齐 origin/main board-sync.mjs 单客户端逻辑：
    // 先加入 xindong#704 → 放回 #702 → 加入 #701 → Kind → 对齐分组/验收选项 → 分组 → 优先级 → 关联 PR → 验收/裁决 → Status → 归档 #703）
    const actualSummary = boardClient.mutations.map((m) => (
      m.type === 'graphqlInput'
        ? { type: 'graphqlInput', fieldId: m.variables.f, addedNames: m.variables.o.filter((o) => !o.id).map((o) => o.name) }
        : { type: m.type, args: m.args }
    ));
    const EXPECTED_BASELINE_MUTATIONS = [
      { type: 'ghJson', args: ['project', 'item-add', '1', '--owner', 'PraiseZhu', '--url', xindongUrl, '--format', 'json'] },
      { type: 'gh', args: ['project', 'item-archive', '1', '--owner', 'PraiseZhu', '--id', 'PVTI_ARCHIVED_702', '--undo'] },
      { type: 'ghJson', args: ['project', 'item-add', '1', '--owner', 'PraiseZhu', '--url', newUrl, '--format', 'json'] },
      { type: 'gh', args: ['project', 'item-edit', '--project-id', 'PROJ_1', '--id', 'PVTI_NEW_4', '--field-id', 'F_KIND', '--single-select-option-id', 'kind-child'] },
      { type: 'gh', args: ['project', 'item-edit', '--project-id', 'PROJ_1', '--id', 'PVTI_700', '--field-id', 'F_KIND', '--single-select-option-id', 'kind-root'] },
      { type: 'graphqlInput', fieldId: 'F_GROUP', addedNames: ['交给别人'] },
      { type: 'graphqlInput', fieldId: 'F_ACC', addedNames: ['待手测', '待上线后核'] },
      { type: 'gh', args: ['project', 'item-edit', '--project-id', 'PROJ_1', '--id', 'PVTI_NEW_3', '--field-id', 'F_GROUP', '--single-select-option-id', 'grp-praise'] },
      { type: 'gh', args: ['project', 'item-edit', '--project-id', 'PROJ_1', '--id', 'PVTI_NEW_4', '--field-id', 'F_GROUP', '--single-select-option-id', 'new-opt-1'] },
      { type: 'gh', args: ['project', 'item-edit', '--project-id', 'PROJ_1', '--id', 'PVTI_700', '--field-id', 'F_GROUP', '--single-select-option-id', 'grp-praise'] },
      { type: 'gh', args: ['project', 'item-edit', '--project-id', 'PROJ_1', '--id', 'PVTI_NEW_3', '--field-id', 'F_PRIO', '--single-select-option-id', 'prio-1'] },
      { type: 'gh', args: ['project', 'item-edit', '--project-id', 'PROJ_1', '--id', 'PVTI_ARCHIVED_702', '--field-id', 'F_PRIO', '--single-select-option-id', 'prio-2'] },
      { type: 'gh', args: ['project', 'item-edit', '--project-id', 'PROJ_1', '--id', 'PVTI_NEW_4', '--field-id', 'F_PRIO', '--single-select-option-id', 'prio-1'] },
      { type: 'gh', args: ['project', 'item-edit', '--project-id', 'PROJ_1', '--id', 'PVTI_700', '--field-id', 'F_PRIO', '--single-select-option-id', 'prio-0'] },
      { type: 'gh', args: ['project', 'item-edit', '--project-id', 'PROJ_1', '--id', 'PVTI_700', '--field-id', 'F_PRS', '--text', '#710🟢'] },
      { type: 'gh', args: ['project', 'item-edit', '--project-id', 'PROJ_1', '--id', 'PVTI_700', '--field-id', 'F_ACC', '--single-select-option-id', 'new-opt-2'] },
      { type: 'gh', args: ['project', 'item-edit', '--project-id', 'PROJ_1', '--id', 'PVTI_700', '--field-id', 'F_VERD', '--text', '第 1 次：待人工手测（2026-12-12）'] },
      { type: 'gh', args: ['project', 'item-edit', '--project-id', 'PROJ_1', '--id', 'PVTI_NEW_3', '--field-id', 'F_STATUS', '--single-select-option-id', 'st-todo'] },
      { type: 'gh', args: ['project', 'item-edit', '--project-id', 'PROJ_1', '--id', 'PVTI_ARCHIVED_702', '--field-id', 'F_STATUS', '--single-select-option-id', 'st-todo'] },
      { type: 'gh', args: ['project', 'item-edit', '--project-id', 'PROJ_1', '--id', 'PVTI_NEW_4', '--field-id', 'F_STATUS', '--single-select-option-id', 'st-todo'] },
      { type: 'gh', args: ['project', 'item-edit', '--project-id', 'PROJ_1', '--id', 'PVTI_700', '--field-id', 'F_STATUS', '--single-select-option-id', 'st-prog'] },
      { type: 'gh', args: ['project', 'item-archive', '1', '--owner', 'PraiseZhu', '--id', 'PVTI_703'] },
    ];
    assert.deepEqual(actualSummary, EXPECTED_BASELINE_MUTATIONS, '写入看板的调用序列与顺序必须与冻结基线完全一致');
  } finally {
    rmSync(dirSplit, { recursive: true, force: true });
  }
});

test('#191 SC5: 无变化的一轮个人调用 <= 1 次且写入 0 次；issue/PR/看板/日期任一变化即全量同步', () => {
  const dir = makeTempDir();
  try {
    const t1 = Date.parse('2026-12-13T04:00:00Z');
    const issueUrl = 'https://github.com/PraiseZhu/ai-workspace/issues/800';
    const authorSearchItems = [{
      html_url: issueUrl,
      state: 'open',
      title: '无变化短路测试',
      body: '优先级：P1',
      parent_issue_url: null,
      assignees: [],
      updated_at: '2026-12-12T10:00:00Z',
      user: { login: 'PraiseZhu' },
    }];
    const linkedPrNode = {
      number: 810,
      state: 'OPEN',
      isDraft: false,
      url: 'https://github.com/PraiseZhu/ai-workspace/pull/810',
      repository: { nameWithOwner: 'PraiseZhu/ai-workspace' },
    };

    const backing = makeSplitFakeClients({
      projectUpdatedAt: '2026-12-13T01:00:00Z',
      boardItems: [{
        id: 'PVTI_800',
        content: { url: issueUrl, title: '无变化短路测试', state: 'OPEN', createdAt: '2026-12-10T00:00:00Z', updatedAt: '2026-12-12T10:00:00Z', author: { login: 'PraiseZhu' }, assignees: { nodes: [] }, labels: { nodes: [] } },
        kind: null,
        status: { name: 'Todo' },
        group: { optionId: 'grp-praise', name: 'Praise Issue' },
        prs: { text: '' },
        priority: null,
        acceptance: null,
        verdict: { text: '' },
      }],
      authorSearchItems,
      batchResourceMap: {
        [issueUrl]: {
          closedByPullRequestsReferences: { nodes: [linkedPrNode] },
          timelineItems: { nodes: [] },
          comments: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: [] },
        },
      },
    });

    // 用真实 createTriageClient + createPersonalBoardClient 统计「全链路实际个人调用次数」
    const personalExecCalls = [];
    const realTriage = createTriageClient({
      owner: 'PraiseZhu',
      getToken: (targetOwner, opts) => `tok-${opts.app}-${targetOwner}`,
      onPersonalFallback: () => {},
      exec: (_cmd, args, opts) => {
        if (!opts.env?.GH_TOKEN) personalExecCalls.push({ source: 'triage-fallback', args });
        if (args[0] === 'api' && args[1] === 'graphql') {
          const q = args.find((a) => a.startsWith('query=')).slice(6);
          return JSON.stringify({ data: backing.triageClient.graphql(q) });
        }
        return JSON.stringify(backing.triageClient.ghJson(args));
      },
    });
    const realBoard = createPersonalBoardClient((_cmd, args, opts) => {
      personalExecCalls.push({ source: 'board', args });
      if (args[0] === 'api' && args[1] === 'graphql' && args.includes('--input')) {
        const parsed = JSON.parse(opts.input);
        return JSON.stringify({ data: backing.boardClient.graphqlInput(parsed.query, parsed.variables) });
      }
      if (args[0] === 'api' && args[1] === 'graphql') {
        const q = args.find((a) => a.startsWith('query=')).slice(6);
        const vars = {};
        for (let i = 0; i < args.length; i++) {
          if (args[i] === '-F' && args[i + 1]) {
            const eq = args[i + 1].indexOf('=');
            vars[args[i + 1].slice(0, eq)] = args[i + 1].slice(eq + 1);
          }
        }
        return JSON.stringify({ data: backing.boardClient.graphql(q, vars) });
      }
      return backing.boardClient.gh(args);
    });

    // 第 1 轮（纯 App 已装仓范围，无未装交接仓与外部私仓搜索）：全量同步并写入优先级与 PR，写后校验通过并落盘 lastSync
    const r1 = syncBoard({
      boardClient: realBoard,
      triageClient: realTriage,
      handoffRepos: new Set(),
      searchUninstalledPrivate: false,
      dryRun: false,
      now: t1,
      stateDir: dir,
    });
    assert.deepEqual(r1.errors, []);
    assert.equal(r1.skippedNoChange, false);
    assert.ok(backing.boardClient.mutations.length > 0);
    const saved = JSON.parse(readFileSync(join(dir, 'board-sync-state.json'), 'utf8'));
    assert.equal(saved.lastSync.projectUpdatedAt, backing.boardClient.getProjectUpdatedAt());

    // 第 2 轮（8 分钟后，issue/PR/看板均未变）：短路，全链路实际个人调用合计 == 1（仅 readBoardMeta），写入 0 次
    backing.boardClient.calls.length = 0;
    backing.boardClient.mutations.length = 0;
    personalExecCalls.length = 0;
    const r2 = syncBoard({
      boardClient: realBoard,
      triageClient: realTriage,
      handoffRepos: new Set(),
      searchUninstalledPrivate: false,
      dryRun: false,
      now: t1 + 8 * 60 * 1000,
      stateDir: dir,
    });
    assert.deepEqual(r2.errors, []);
    assert.equal(r2.skippedNoChange, true);
    assert.equal(r2.kept, r1.kept);
    assert.equal(personalExecCalls.length, 1, `无变化一轮全链路个人调用应为 1 次，实际 ${personalExecCalls.length}`);
    assert.equal(backing.boardClient.calls.length, 1);
    assert.equal(backing.boardClient.mutations.length, 0);
    assert.equal(backing.boardClient.calls.some((c) => c.query?.includes('items(first:100')), false);
    assert.match(formatCindyResultText(r2), /无变化跳过看板读取/);

    // 第 3 轮（仅关联 PR 从 OPEN 变成 CLOSED，issue updated_at 与看板 updatedAt 均未变）：必须检出并全量同步（预审 P2-4）
    linkedPrNode.state = 'CLOSED';
    backing.boardClient.calls.length = 0;
    backing.boardClient.mutations.length = 0;
    const r3 = syncBoard({
      boardClient: realBoard,
      triageClient: realTriage,
      handoffRepos: new Set(),
      searchUninstalledPrivate: false,
      dryRun: false,
      now: t1 + 16 * 60 * 1000,
      stateDir: dir,
    });
    assert.deepEqual(r3.errors, []);
    assert.equal(r3.skippedNoChange, false, '关联 PR 状态变化时不得误跳过');
    assert.equal(backing.boardClient.itemsState.get(issueUrl).prs.text, '#810🔴');

    // 第 4 轮（任一 issue updated_at 变化，正文优先级从 P1 改为 P0）：照常全量同步
    authorSearchItems[0].updated_at = '2026-12-13T04:20:00Z';
    authorSearchItems[0].body = '优先级：P0';
    backing.boardClient.calls.length = 0;
    backing.boardClient.mutations.length = 0;
    const r4 = syncBoard({
      boardClient: realBoard,
      triageClient: realTriage,
      handoffRepos: new Set(),
      searchUninstalledPrivate: false,
      dryRun: false,
      now: t1 + 24 * 60 * 1000,
      stateDir: dir,
    });
    assert.deepEqual(r4.errors, []);
    assert.equal(r4.skippedNoChange, false);
    assert.ok(r4.prioritySet.includes('PraiseZhu/ai-workspace/issues/800: P1 -> P0'));

    // 第 5 轮（issue/PR 未变，但看板 projectV2.updatedAt 变化）：照常全量同步
    backing.boardClient.setProjectUpdatedAt('2026-12-13T04:30:00Z');
    backing.boardClient.calls.length = 0;
    backing.boardClient.mutations.length = 0;
    const r5 = syncBoard({
      boardClient: realBoard,
      triageClient: realTriage,
      handoffRepos: new Set(),
      searchUninstalledPrivate: false,
      dryRun: false,
      now: t1 + 32 * 60 * 1000,
      stateDir: dir,
    });
    assert.deepEqual(r5.errors, []);
    assert.equal(r5.skippedNoChange, false);
    assert.ok(backing.boardClient.calls.some((c) => c.query?.includes('items(first:100')));

    // 第 6 轮（跨 UTC 日期导致 30 天 since 窗口变化）：照常全量同步
    backing.boardClient.calls.length = 0;
    backing.boardClient.mutations.length = 0;
    const r6 = syncBoard({
      boardClient: realBoard,
      triageClient: realTriage,
      handoffRepos: new Set(),
      searchUninstalledPrivate: false,
      dryRun: false,
      now: t1 + 24 * 60 * 60 * 1000,
      stateDir: dir,
    });
    assert.deepEqual(r6.errors, []);
    assert.equal(r6.skippedNoChange, false);
    assert.ok(backing.boardClient.calls.some((c) => c.query?.includes('items(first:100')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#191 预审回归(P1-1/P1-2/P1-3/P2-5): 周一 stale60 前置、私仓本人任务保护、GraphQL 空资源拦写、写后并发改动不误缓存、千条截断与空令牌拒回退', () => {
  const dir = makeTempDir();
  try {
    // 1) P1-1: 周一首轮 stale60 搜索失败时（incomplete_results），在首次看板写入前中止，0 次看板写入、0 归档、不写 pending.json
    const mon1 = Date.parse('2026-12-14T00:08:00Z');
    const keepUrl = 'https://github.com/PraiseZhu/ai-workspace/issues/850';
    const obsoleteUrl = 'https://github.com/PraiseZhu/ai-workspace/issues/851';
    const p11 = makeSplitFakeClients({
      boardItems: [
        {
          id: 'PVTI_850',
          content: { url: keepUrl, title: '需要写字段的 issue', state: 'OPEN', createdAt: '2026-12-10T00:00:00Z', updatedAt: '2026-12-12T00:00:00Z', author: { login: 'PraiseZhu' }, assignees: { nodes: [] }, labels: { nodes: [] } },
          kind: null,
          status: null,
          group: null,
          prs: { text: '' },
          priority: null,
          acceptance: null,
          verdict: { text: '' },
        },
        {
          id: 'PVTI_851',
          content: { url: obsoleteUrl, title: '旧条目', state: 'CLOSED', createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-02T00:00:00Z', author: { login: 'PraiseZhu' }, assignees: { nodes: [] }, labels: { nodes: [] } },
          kind: null,
          status: { name: 'Done' },
          group: { optionId: 'grp-praise', name: 'Praise Issue' },
          prs: { text: '' },
          priority: { name: 'P2' },
          acceptance: null,
          verdict: { text: '' },
        },
      ],
      authorSearchItems: [{
        html_url: keepUrl,
        state: 'open',
        title: '需要写字段的 issue',
        body: '优先级：P1',
        parent_issue_url: null,
        assignees: [],
        updated_at: '2026-12-12T00:00:00Z',
        user: { login: 'PraiseZhu' },
      }],
    });
    const origP11GhJson = p11.triageClient.ghJson;
    p11.triageClient.ghJson = (args, opts) => {
      const q = (args.find((a) => a.startsWith('q=')) ?? '').slice(2);
      if (args[3] === 'search/issues' && q.includes('updated:<=')) {
        return { items: [], incomplete_results: true };
      }
      return origP11GhJson(args, opts);
    };
    const rP11 = syncBoard({ boardClient: p11.boardClient, triageClient: p11.triageClient, dryRun: false, now: mon1, stateDir: join(dir, 'p11') });
    assert.ok(rP11.errors.some((e) => e.includes('60 天没动静扫描失败')));
    assert.equal(p11.boardClient.mutations.length, 0, '周一 stale60 失败时必须在写入前中止，0 次看板写入');
    assert.equal(p11.boardClient.itemsState.has(obsoleteUrl), true);
    assert.equal(existsSync(join(dir, 'p11', 'pending.json')), false);

    // 2) P1-2: 外部私有交接仓中本人建的无 handoff 标签 issue 不被误归档，外部未装 App 私有仓已上看板的本人 open issue 也不被误归档
    const handoffNoLabelUrl = 'https://github.com/maintainer-d/handoff-a/issues/555';
    const otherPrivateUrl = 'https://github.com/externalorg/private-repo/issues/77';
    const p12 = makeSplitFakeClients({
      boardItems: [
        {
          id: 'PVTI_555',
          content: { url: handoffNoLabelUrl, title: '交接仓本人无标签 issue', state: 'OPEN', createdAt: '2026-12-10T00:00:00Z', updatedAt: '2026-12-12T00:00:00Z', author: { login: 'PraiseZhu' }, assignees: { nodes: [] }, labels: { nodes: [] } },
          kind: null,
          status: { name: 'Todo' },
          group: { optionId: 'grp-handoff', name: 'Grok Bot Handoff' },
          prs: { text: '' },
          priority: { name: 'P2' },
          acceptance: null,
          verdict: { text: '' },
        },
        {
          id: 'PVTI_77',
          content: { url: otherPrivateUrl, title: '外部私仓本人 issue', state: 'OPEN', createdAt: '2026-12-10T00:00:00Z', updatedAt: '2026-12-12T00:00:00Z', author: { login: 'PraiseZhu' }, assignees: { nodes: [] }, labels: { nodes: [] } },
          kind: null,
          status: { name: 'Todo' },
          group: { optionId: 'grp-praise', name: 'Praise Issue' },
          prs: { text: '' },
          priority: { name: 'P2' },
          acceptance: null,
          verdict: { text: '' },
        },
      ],
      handoffSearchItems: [{
        html_url: handoffNoLabelUrl,
        state: 'open',
        title: '交接仓本人无标签 issue',
        body: '优先级：P2',
        parent_issue_url: null,
        assignees: [],
        labels: [],
        updated_at: '2026-12-12T00:00:00Z',
        user: { login: 'PraiseZhu' },
      }],
      externalPrivateSearchItems: [{
        html_url: otherPrivateUrl,
        state: 'open',
        title: '外部私仓本人 issue',
        body: '优先级：P2',
        parent_issue_url: null,
        assignees: [],
        labels: [],
        updated_at: '2026-12-12T00:00:00Z',
        user: { login: 'PraiseZhu' },
      }],
      issueByUrl: {
        [otherPrivateUrl]: {
          state: 'open',
          title: '外部私仓本人 issue',
          body: '优先级：P2',
          parent_issue_url: null,
          assignees: [],
          updated_at: '2026-12-12T00:00:00Z',
          user: { login: 'PraiseZhu' },
        },
      },
    });
    const rP12 = syncBoard({
      boardClient: p12.boardClient,
      triageClient: p12.triageClient,
      handoffRepos: TEST_HANDOFF_REPOS,
      dryRun: false,
      now: Date.parse('2026-12-13T04:00:00Z'),
      stateDir: join(dir, 'p12'),
    });
    assert.deepEqual(rP12.errors, []);
    assert.deepEqual(rP12.archived, [], '私仓本人未关闭条目不得因 App 搜索不可见而误归档');
    assert.equal(p12.boardClient.itemsState.has(handoffNoLabelUrl), true);
    assert.equal(p12.boardClient.itemsState.has(otherPrivateUrl), true);

    // 3) P1-3: GraphQL 返回 data.i0=null（无 errors）时视为读不全，整轮 0 写入、不清空既有 PR、不归档
    const prRootUrl = 'https://github.com/PraiseZhu/ai-workspace/issues/860';
    const prOldUrl = 'https://github.com/PraiseZhu/ai-workspace/issues/861';
    const p13 = makeSplitFakeClients({
      boardItems: [
        {
          id: 'PVTI_860',
          content: { url: prRootUrl, title: '带 PR 的 issue', state: 'OPEN', createdAt: '2026-12-10T00:00:00Z', updatedAt: '2026-12-12T00:00:00Z', author: { login: 'PraiseZhu' }, assignees: { nodes: [] }, labels: { nodes: [] } },
          kind: null,
          status: { name: 'In Progress' },
          group: { optionId: 'grp-praise', name: 'Praise Issue' },
          prs: { text: '#862🟢' },
          priority: { name: 'P1' },
          acceptance: null,
          verdict: { text: '' },
        },
        {
          id: 'PVTI_861',
          content: { url: prOldUrl, title: '旧条目', state: 'CLOSED', createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-02T00:00:00Z', author: { login: 'PraiseZhu' }, assignees: { nodes: [] }, labels: { nodes: [] } },
          kind: null,
          status: { name: 'Done' },
          group: { optionId: 'grp-praise', name: 'Praise Issue' },
          prs: { text: '' },
          priority: { name: 'P2' },
          acceptance: null,
          verdict: { text: '' },
        },
      ],
      authorSearchItems: [{
        html_url: prRootUrl,
        state: 'open',
        title: '带 PR 的 issue',
        body: '优先级：P1',
        parent_issue_url: null,
        assignees: [],
        updated_at: '2026-12-12T00:00:00Z',
        user: { login: 'PraiseZhu' },
      }],
    });
    const origP13Gql = p13.triageClient.graphql;
    p13.triageClient.graphql = (q, vars, opts) => {
      if (q.includes('resource(url:')) return { i0: null };
      return origP13Gql(q, vars, opts);
    };
    const rP13 = syncBoard({ boardClient: p13.boardClient, triageClient: p13.triageClient, dryRun: false, stateDir: join(dir, 'p13') });
    assert.ok(rP13.errors.some((e) => e.includes('缺失资源')));
    assert.equal(p13.boardClient.mutations.length, 0);
    assert.equal(p13.boardClient.itemsState.get(prRootUrl).prs.text, '#862🟢');
    assert.equal(p13.boardClient.itemsState.has(prOldUrl), true);

    // 4) P2-5: 写入期间若发生外部并发改动（写后重读快照与预期状态不一致），不得把外部改动后的 updatedAt 记入缓存
    const raceUrl = 'https://github.com/PraiseZhu/ai-workspace/issues/870';
    const p25 = makeSplitFakeClients({
      projectUpdatedAt: '2026-12-13T01:00:00Z',
      boardItems: [{
        id: 'PVTI_870',
        content: { url: raceUrl, title: '并发改状态测试', state: 'OPEN', createdAt: '2026-12-10T00:00:00Z', updatedAt: '2026-12-12T00:00:00Z', author: { login: 'PraiseZhu' }, assignees: { nodes: [] }, labels: { nodes: [] } },
        kind: null,
        status: null,
        group: { optionId: 'grp-praise', name: 'Praise Issue' },
        prs: { text: '' },
        priority: null,
        acceptance: null,
        verdict: { text: '' },
      }],
      authorSearchItems: [{
        html_url: raceUrl,
        state: 'open',
        title: '并发改状态测试',
        body: '优先级：P1',
        parent_issue_url: null,
        assignees: [],
        updated_at: '2026-12-12T00:00:00Z',
        user: { login: 'PraiseZhu' },
      }],
    });
    let injectedRace = false;
    const origP25Gql = p25.boardClient.graphql;
    p25.boardClient.graphql = (q, vars) => {
      // 在写入结束后、核验快照前模拟外部把状态改成了 Done 并推进 projectV2.updatedAt
      if (!injectedRace && p25.boardClient.mutations.length > 0 && q.includes('projectV2(number:$n)')) {
        injectedRace = true;
        p25.boardClient.itemsState.get(raceUrl).status = { name: 'Done' };
        p25.boardClient.setProjectUpdatedAt('2026-12-13T01:55:00Z');
      }
      return origP25Gql(q, vars);
    };
    const p25Dir = join(dir, 'p25');
    const rP25a = syncBoard({
      boardClient: p25.boardClient,
      triageClient: p25.triageClient,
      handoffRepos: new Set(),
      dryRun: false,
      now: Date.parse('2026-12-13T04:00:00Z'),
      stateDir: p25Dir,
    });
    assert.deepEqual(rP25a.errors, []);
    const stateAfterRace = JSON.parse(readFileSync(join(p25Dir, 'board-sync-state.json'), 'utf8'));
    assert.equal(stateAfterRace.lastSync, null, '写后快照与预期不一致时不得缓存 lastSync');
    // 下一轮不能跳过，必须把被误改成 Done 的开着 issue 拉回 Todo
    const rP25b = syncBoard({
      boardClient: p25.boardClient,
      triageClient: p25.triageClient,
      handoffRepos: new Set(),
      dryRun: false,
      now: Date.parse('2026-12-13T04:08:00Z'),
      stateDir: p25Dir,
    });
    assert.equal(rP25b.skippedNoChange, false);
    assert.equal(p25.boardClient.itemsState.get(raceUrl).status.name, 'Todo');

    // 5) 附加边界：search/issues 满 10 页且 total_count > 1000 时报结果不完整；getToken 返回 null 时抛 AppTokenError 不回退个人
    const nullTokenClient = createTriageClient({
      owner: 'PraiseZhu',
      getToken: () => null,
      exec: () => { throw new Error('不应执行 gh'); },
    });
    assert.throws(
      () => nullTokenClient.ghJson(['api', 'repos/PraiseZhu/ai-workspace/issues/1']),
      (err) => err.name === 'AppTokenError' && /PraiseZhu/.test(err.message),
    );

    const overflowClient = makeSplitFakeClients();
    overflowClient.triageClient.ghJson = (args) => {
      if (args[3] === 'search/issues') {
        const page = Number((args.find((a) => a.startsWith('page=')) ?? 'page=1').slice(5));
        const items = Array.from({ length: 100 }, (_, idx) => ({
          html_url: `https://github.com/PraiseZhu/ai-workspace/issues/${(page - 1) * 100 + idx + 1}`,
          state: 'open',
          title: 't',
          body: '',
          updated_at: '2026-12-12T00:00:00Z',
          user: { login: 'PraiseZhu' },
        }));
        return { total_count: 1001, incomplete_results: false, items };
      }
      throw new Error(`unexpected ${JSON.stringify(args)}`);
    };
    assert.throws(
      () => syncBoard({ boardClient: overflowClient.boardClient, triageClient: overflowClient.triageClient, dryRun: false, stateDir: join(dir, 'ov') }),
      /超 1000 条上限不完整/,
    );
    assert.equal(overflowClient.boardClient.calls.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#191 预审第 2 轮回归: 搜索去重数校验、GraphQL 内层空数组/回溯空评论、外部私仓子项与非子项恢复同步、写后字段选项并发删检测与默认交接仓个人调用明细', () => {
  const dir = makeTempDir();
  try {
    // 1) R2 P1-1: total_count=2 仅返回 1 条，以及 total_count=101 第 2 页重复第 1 页导致去重后 100 条 → 均判搜索不全，0 看板调用
    const dupPageClient = makeSplitFakeClients();
    dupPageClient.triageClient.ghJson = (args) => {
      if (args[3] === 'search/issues') {
        const page = Number((args.find((a) => a.startsWith('page=')) ?? 'page=1').slice(5));
        if (page === 1) {
          return {
            total_count: 101,
            incomplete_results: false,
            items: Array.from({ length: 100 }, (_, idx) => ({
              html_url: `https://github.com/PraiseZhu/ai-workspace/issues/${idx + 1}`,
              state: 'open',
              title: 't',
              body: '',
              updated_at: '2026-12-12T00:00:00Z',
              user: { login: 'PraiseZhu' },
            })),
          };
        }
        return {
          total_count: 101,
          incomplete_results: false,
          items: [{
            html_url: 'https://github.com/PraiseZhu/ai-workspace/issues/1',
            state: 'open',
            title: 'dup',
            body: '',
            updated_at: '2026-12-12T00:00:00Z',
            user: { login: 'PraiseZhu' },
          }],
        };
      }
      throw new Error(`unexpected ${JSON.stringify(args)}`);
    };
    assert.throws(
      () => syncBoard({ boardClient: dupPageClient.boardClient, triageClient: dupPageClient.triageClient, dryRun: false, stateDir: join(dir, 'dup') }),
      /去重条目数不足/,
    );
    assert.equal(dupPageClient.boardClient.calls.length, 0);

    const shortPageClient = makeSplitFakeClients();
    shortPageClient.triageClient.ghJson = (args) => {
      if (args[3] === 'search/issues') {
        return {
          total_count: 2,
          incomplete_results: false,
          items: [{ html_url: 'https://github.com/PraiseZhu/ai-workspace/issues/1', state: 'open', title: 'only-one', body: '', updated_at: '2026-12-12T00:00:00Z', user: { login: 'PraiseZhu' } }],
        };
      }
      throw new Error(`unexpected ${JSON.stringify(args)}`);
    };
    assert.throws(
      () => syncBoard({ boardClient: shortPageClient.boardClient, triageClient: shortPageClient.triageClient, dryRun: false, stateDir: join(dir, 'short') }),
      /去重条目数不足/,
    );
    assert.equal(shortPageClient.boardClient.calls.length, 0);

    // 2) R2 P1-2: closedByPullRequestsReferences.nodes=null 以及评论回溯返回 comments=null → 均视为读不全，0 写入、不清空 PR、不归档
    const uNullNodes = 'https://github.com/PraiseZhu/ai-workspace/issues/901';
    const uObs = 'https://github.com/PraiseZhu/ai-workspace/issues/902';
    const nullNodes = makeSplitFakeClients({
      boardItems: [
        {
          id: 'PVTI_901',
          content: { url: uNullNodes, title: '内层 nodes null', state: 'OPEN', createdAt: '2026-12-10T00:00:00Z', updatedAt: '2026-12-12T00:00:00Z', author: { login: 'PraiseZhu' }, assignees: { nodes: [] }, labels: { nodes: [] } },
          kind: null,
          status: { name: 'In Progress' },
          group: { optionId: 'grp-praise', name: 'Praise Issue' },
          prs: { text: '#905🟢' },
          priority: { name: 'P1' },
          acceptance: null,
          verdict: { text: '' },
        },
        {
          id: 'PVTI_902',
          content: { url: uObs, title: '旧条目', state: 'CLOSED', createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-02T00:00:00Z', author: { login: 'PraiseZhu' }, assignees: { nodes: [] }, labels: { nodes: [] } },
          kind: null,
          status: { name: 'Done' },
          group: { optionId: 'grp-praise', name: 'Praise Issue' },
          prs: { text: '' },
          priority: { name: 'P2' },
          acceptance: null,
          verdict: { text: '' },
        },
      ],
      authorSearchItems: [{ html_url: uNullNodes, state: 'open', title: '内层 nodes null', body: '优先级：P1', parent_issue_url: null, assignees: [], updated_at: '2026-12-12T00:00:00Z', user: { login: 'PraiseZhu' } }],
    });
    const origNnGql = nullNodes.triageClient.graphql;
    nullNodes.triageClient.graphql = (q, vars, opts) => {
      if (q.includes('resource(url:')) {
        return {
          i0: {
            closedByPullRequestsReferences: { nodes: null },
            timelineItems: { nodes: [] },
            comments: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: [] },
          },
        };
      }
      return origNnGql(q, vars, opts);
    };
    const rNn = syncBoard({ boardClient: nullNodes.boardClient, triageClient: nullNodes.triageClient, dryRun: false, stateDir: join(dir, 'nn') });
    assert.ok(rNn.errors.some((e) => e.includes('缺失资源、连接数组或含空节点')));
    assert.equal(nullNodes.boardClient.mutations.length, 0);
    assert.equal(nullNodes.boardClient.itemsState.get(uNullNodes).prs.text, '#905🟢');
    assert.equal(nullNodes.boardClient.itemsState.has(uObs), true);

    const nullPrev = makeSplitFakeClients({
      boardItems: [{
        id: 'PVTI_901',
        content: { url: uNullNodes, title: '回溯空评论', state: 'OPEN', createdAt: '2026-12-10T00:00:00Z', updatedAt: '2026-12-12T00:00:00Z', author: { login: 'PraiseZhu' }, assignees: { nodes: [] }, labels: { nodes: [] } },
        kind: null,
        status: null,
        group: { optionId: 'grp-praise', name: 'Praise Issue' },
        prs: { text: '#905🟢' },
        priority: null,
        acceptance: null,
        verdict: { text: '' },
      }],
      authorSearchItems: [{ html_url: uNullNodes, state: 'open', title: '回溯空评论', body: '优先级：P1', parent_issue_url: null, assignees: [], updated_at: '2026-12-12T00:00:00Z', user: { login: 'PraiseZhu' } }],
      batchResourceMap: {
        [uNullNodes]: {
          closedByPullRequestsReferences: { nodes: [] },
          timelineItems: { nodes: [] },
          comments: { pageInfo: { hasPreviousPage: true, startCursor: 'CUR_NULL' }, nodes: [] },
        },
      },
    });
    const origNpGql = nullPrev.triageClient.graphql;
    nullPrev.triageClient.graphql = (q, vars, opts) => {
      if (q.includes('comments(last:100,before:$before)')) {
        return { repository: { issue: { comments: null } } };
      }
      return origNpGql(q, vars, opts);
    };
    const rNp = syncBoard({ boardClient: nullPrev.boardClient, triageClient: nullPrev.triageClient, dryRun: false, stateDir: join(dir, 'np') });
    assert.ok(rNp.errors.some((e) => e.includes('缺少有效节点或分页字段')));
    assert.equal(nullPrev.boardClient.mutations.length, 0);

    // 3) R2 P1-3: 外部未装 App 私有仓（非交接仓）的本人子 issue 与本人独立 issue 已在看板上时：
    // 子 issue 走 allowUninstalledPersonal 不再 404 阻塞整轮；独立 issue 恢复进 keep 且照常同步优先级（prioritySet 非空）
    const extRootUrl = 'https://github.com/externalorg/private-repo/issues/70';
    const extChildUrl = 'https://github.com/externalorg/private-repo/issues/71';
    const extSoloUrl = 'https://github.com/externalorg/private-repo/issues/72';
    const extBacking = makeSplitFakeClients({
      boardItems: [
        {
          id: 'PVTI_EXT_70',
          content: { url: extRootUrl, title: '[总] 外部私仓总项', state: 'OPEN', createdAt: '2026-12-10T00:00:00Z', updatedAt: '2026-12-12T00:00:00Z', author: { login: 'PraiseZhu' }, assignees: { nodes: [] }, labels: { nodes: [] } },
          kind: { name: '总issue' },
          status: { name: 'Todo' },
          group: { optionId: 'grp-praise', name: 'Praise Issue' },
          prs: { text: '' },
          priority: { name: 'P2' },
          acceptance: null,
          verdict: { text: '' },
        },
        {
          id: 'PVTI_EXT_71',
          content: { url: extChildUrl, title: '[子1/1] 外部私仓子项', state: 'OPEN', createdAt: '2026-12-10T00:00:00Z', updatedAt: '2026-12-12T00:00:00Z', author: { login: 'PraiseZhu' }, assignees: { nodes: [] }, labels: { nodes: [] } },
          kind: { name: '子issue' },
          status: { name: 'Todo' },
          group: { optionId: 'grp-praise', name: 'Praise Issue' },
          prs: { text: '' },
          priority: null,
          acceptance: null,
          verdict: { text: '' },
        },
        {
          id: 'PVTI_EXT_72',
          content: { url: extSoloUrl, title: '外部私仓独立项', state: 'OPEN', createdAt: '2026-12-10T00:00:00Z', updatedAt: '2026-12-12T00:00:00Z', author: { login: 'PraiseZhu' }, assignees: { nodes: [] }, labels: { nodes: [] } },
          kind: null,
          status: { name: 'Todo' },
          group: { optionId: 'grp-praise', name: 'Praise Issue' },
          prs: { text: '' },
          priority: null,
          acceptance: null,
          verdict: { text: '' },
        },
      ],
      externalPrivateSearchItems: [
        { html_url: extRootUrl, state: 'open', title: '[总] 外部私仓总项', body: '优先级：P2', parent_issue_url: null, assignees: [], updated_at: '2026-12-12T00:00:00Z', user: { login: 'PraiseZhu' } },
        { html_url: extChildUrl, state: 'open', title: '[子1/1] 外部私仓子项', body: '优先级：P1', parent_issue_url: 'https://api.github.com/repos/externalorg/private-repo/issues/70', assignees: [], updated_at: '2026-12-12T00:00:00Z', user: { login: 'PraiseZhu' } },
        { html_url: extSoloUrl, state: 'open', title: '外部私仓独立项', body: '优先级：P1', parent_issue_url: null, assignees: [], updated_at: '2026-12-12T00:00:00Z', user: { login: 'PraiseZhu' } },
      ],
      issueByUrl: {
        [extRootUrl]: { state: 'open', title: '[总] 外部私仓总项', body: '优先级：P2', parent_issue_url: null, assignees: [], updated_at: '2026-12-12T00:00:00Z', user: { login: 'PraiseZhu' } },
        [extChildUrl]: { state: 'open', title: '[子1/1] 外部私仓子项', body: '优先级：P1', parent_issue_url: 'https://api.github.com/repos/externalorg/private-repo/issues/70', assignees: [], updated_at: '2026-12-12T00:00:00Z', user: { login: 'PraiseZhu' } },
        [extSoloUrl]: { state: 'open', title: '外部私仓独立项', body: '优先级：P1', parent_issue_url: null, assignees: [], updated_at: '2026-12-12T00:00:00Z', user: { login: 'PraiseZhu' } },
      },
    });
    const extTriage = createTriageClient({
      owner: 'PraiseZhu',
      getToken: (tOwner, opts) => `tok-${opts.app}-${tOwner}`,
      onPersonalFallback: () => {},
      exec: (_cmd, args, opts) => {
        // 模拟 externalorg/private-repo 只有个人身份可读，App 令牌访问报 404
        if (opts.env?.GH_TOKEN && args.some((a) => String(a).includes('externalorg/private-repo'))) {
          throw new Error('gh: Not Found (HTTP 404)');
        }
        if (args[0] === 'api' && args[1] === 'graphql') {
          const q = args.find((a) => a.startsWith('query=')).slice(6);
          return JSON.stringify({ data: extBacking.triageClient.graphql(q) });
        }
        return JSON.stringify(extBacking.triageClient.ghJson(args));
      },
    });
    const rExt = syncBoard({
      boardClient: extBacking.boardClient,
      triageClient: extTriage,
      handoffRepos: new Set(),
      dryRun: false,
      now: Date.parse('2026-12-13T04:00:00Z'),
      stateDir: join(dir, 'ext'),
    });
    assert.deepEqual(rExt.errors, []);
    assert.deepEqual(rExt.archived, []);
    assert.ok(rExt.prioritySet.includes('externalorg/private-repo/issues/72: 空 -> P1'), '外部私仓本人条目应恢复同步优先级');
    assert.ok(rExt.prioritySet.includes('externalorg/private-repo/issues/71: 空 -> P1'), '外部私仓本人子条目也应恢复同步优先级');

    // 4) R2 P2-5: 写后重读时若外部删掉了「验收」中的「待手测」选项并推进项目时间，核验必须失败、清 lastSync，下一轮全量补回
    const optUrl = 'https://github.com/PraiseZhu/ai-workspace/issues/910';
    const optClient = makeSplitFakeClients({
      projectUpdatedAt: '2026-12-13T01:00:00Z',
      boardItems: [{
        id: 'PVTI_910',
        content: { url: optUrl, title: '字段选项并发校验', state: 'OPEN', createdAt: '2026-12-10T00:00:00Z', updatedAt: '2026-12-12T00:00:00Z', author: { login: 'PraiseZhu' }, assignees: { nodes: [] }, labels: { nodes: [] } },
        kind: null,
        status: { name: 'Todo' },
        group: { optionId: 'grp-praise', name: 'Praise Issue' },
        prs: { text: '' },
        priority: { name: 'P2' },
        acceptance: null,
        verdict: { text: '' },
      }],
      authorSearchItems: [{ html_url: optUrl, state: 'open', title: '字段选项并发校验', body: '优先级：P2', parent_issue_url: null, assignees: [], updated_at: '2026-12-12T00:00:00Z', user: { login: 'PraiseZhu' } }],
    });
    let deletedManualOpt = false;
    const origOptGql = optClient.boardClient.graphql;
    optClient.boardClient.graphql = (q, vars) => {
      const res = origOptGql(q, vars);
      if (!deletedManualOpt && optClient.boardClient.mutations.length > 0 && q.includes('projectV2(number:$n)')) {
        deletedManualOpt = true;
        const accField = res.user.projectV2.fields.nodes.find((f) => f.name === '验收');
        accField.options = accField.options.filter((o) => o.name !== '待手测');
        optClient.boardClient.setProjectUpdatedAt('2026-12-13T02:00:00Z');
        res.user.projectV2.updatedAt = '2026-12-13T02:00:00Z';
      }
      return res;
    };
    const optDir = join(dir, 'opt');
    const rOpt1 = syncBoard({
      boardClient: optClient.boardClient,
      triageClient: optClient.triageClient,
      handoffRepos: new Set(),
      dryRun: false,
      now: Date.parse('2026-12-13T04:00:00Z'),
      stateDir: optDir,
    });
    assert.deepEqual(rOpt1.errors, []);
    assert.equal(JSON.parse(readFileSync(join(optDir, 'board-sync-state.json'), 'utf8')).lastSync, null, '字段选项被外部删改后不得缓存 lastSync');
    const rOpt2 = syncBoard({
      boardClient: optClient.boardClient,
      triageClient: optClient.triageClient,
      handoffRepos: new Set(),
      dryRun: false,
      now: Date.parse('2026-12-13T04:08:00Z'),
      stateDir: optDir,
    });
    assert.equal(rOpt2.skippedNoChange, false);
    assert.equal(rOpt2.acceptanceOptionsUpdated, true);

    // 5) R2 P2-6: 默认含未装 App 交接仓与外部私仓配置下，按实际命令分类核对无变化轮次的个人调用构成：
    // 看板 GraphQL 1 次 + 未装私有仓 search/issues 2 次（交接仓 + 外部私仓），0 次个人 core REST，0 次写入
    const defBacking = makeSplitFakeClients({ projectUpdatedAt: '2026-12-13T01:00:00Z' });
    const defPersonalCalls = [];
    const defTriage = createTriageClient({
      owner: 'PraiseZhu',
      getToken: (tOwner, opts) => `tok-${opts.app}-${tOwner}`,
      onPersonalFallback: () => {},
      exec: (_cmd, args, opts) => {
        if (!opts.env?.GH_TOKEN) {
          const kind = args[0] === 'api' && args[3] === 'search/issues'
            ? 'search'
            : (args[0] === 'api' && args[1] === 'graphql' ? 'graphql' : 'rest-or-project');
          defPersonalCalls.push({ kind, args });
        }
        if (args[0] === 'api' && args[1] === 'graphql') {
          const q = args.find((a) => a.startsWith('query=')).slice(6);
          return JSON.stringify({ data: defBacking.triageClient.graphql(q) });
        }
        return JSON.stringify(defBacking.triageClient.ghJson(args));
      },
    });
    const defBoard = createPersonalBoardClient((_cmd, args, opts) => {
      defPersonalCalls.push({ kind: args[0] === 'api' && args[1] === 'graphql' ? 'graphql' : 'rest-or-project', args });
      if (args[0] === 'api' && args[1] === 'graphql' && args.includes('--input')) {
        const parsed = JSON.parse(opts.input);
        return JSON.stringify({ data: defBacking.boardClient.graphqlInput(parsed.query, parsed.variables) });
      }
      if (args[0] === 'api' && args[1] === 'graphql') {
        const q = args.find((a) => a.startsWith('query=')).slice(6);
        return JSON.stringify({ data: defBacking.boardClient.graphql(q) });
      }
      return defBacking.boardClient.gh(args);
    });
    const defDir = join(dir, 'def');
    syncBoard({ boardClient: defBoard, triageClient: defTriage, dryRun: false, now: Date.parse('2026-12-13T04:00:00Z'), stateDir: defDir, handoffRepos: TEST_HANDOFF_REPOS });
    defPersonalCalls.length = 0;
    defBacking.boardClient.mutations.length = 0;
    const rDef2 = syncBoard({ boardClient: defBoard, triageClient: defTriage, dryRun: false, now: Date.parse('2026-12-13T04:08:00Z'), stateDir: defDir, handoffRepos: TEST_HANDOFF_REPOS });
    assert.equal(rDef2.skippedNoChange, true);
    assert.equal(defBacking.boardClient.mutations.length, 0);
    assert.equal(defPersonalCalls.filter((c) => c.kind === 'graphql').length, 1);
    assert.equal(defPersonalCalls.filter((c) => c.kind === 'search').length, 2);
    assert.equal(defPersonalCalls.filter((c) => c.kind === 'rest-or-project').length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#191 预审第3轮回归：交接仓旧子项个人读取、非交接私仓双轮恢复与禁用短路、分页总数漂移、GraphQL 空节点与分页布尔校验', () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-sync-r3-'));
  const mkBoardNode = ({ id, url, title, state = 'OPEN', updatedAt = '2026-12-12T00:00:00Z', author = 'PraiseZhu', kind = '独立issue', status = 'Todo', prs = '', priority = 'P1' }) => ({
    id,
    content: { url, title, state, createdAt: '2026-12-01T00:00:00Z', updatedAt, author: { login: author }, assignees: { nodes: [] }, labels: { nodes: [] } },
    kind: kind ? { name: kind } : null,
    status: status ? { name: status } : null,
    group: { optionId: 'grp-praise', name: 'Praise Issue' },
    prs: { text: prs },
    priority: priority ? { name: priority } : null,
    acceptance: null,
    verdict: { text: '' },
  });
  try {
    // 1) R3 P1-1: 未装 App 的交接仓（maintainer-d/handoff-a）本人旧子项不在 30 天搜索内 → 必须走 personal_fallback，不能带 App token 触发 404
    const handoffParent = 'https://github.com/maintainer-d/handoff-a/issues/70';
    const handoffOldChild = 'https://github.com/maintainer-d/handoff-a/issues/77';
    const handoffBoard = makeSplitFakeClients({
      boardItems: [
        mkBoardNode({ id: 'IT_HP', url: handoffParent, title: '[总] 交接总 issue', kind: '总issue', updatedAt: '2026-12-12T00:00:00Z' }),
        mkBoardNode({ id: 'IT_HC', url: handoffOldChild, title: '[子1/1] 交接旧子项', kind: '子issue', updatedAt: '2026-10-01T00:00:00Z' }),
      ],
    }).boardClient;
    const seenTokens = [];
    const fallbacks = [];
    const handoffTriage = createTriageClient({
      owner: 'PraiseZhu',
      env: {},
      getToken: (tOwner, opts) => `tok-${opts.app}-${tOwner}`,
      onPersonalFallback: (o) => fallbacks.push(o),
      exec: (_cmd, args, opts) => {
        const hasAppToken = Boolean(opts.env?.GH_TOKEN);
        seenTokens.push({ args, hasAppToken });
        if (args[0] === 'api' && args[3] === 'search/issues') {
          const q = args.find((a) => a.startsWith('q=')).slice(2);
          if (q.includes('maintainer-d/handoff-a')) {
            if (hasAppToken) throw new Error('HTTP 422: App cannot read private handoff repo');
            return JSON.stringify({
              total_count: 1,
              incomplete_results: false,
              items: [{
                html_url: handoffParent,
                title: '[总] 交接总 issue',
                state: 'open',
                created_at: '2026-12-01T00:00:00Z',
                updated_at: '2026-12-12T00:00:00Z',
                body: '优先级：P1',
                parent_issue_url: null,
                user: { login: 'PraiseZhu' },
                labels: [{ name: 'handoff' }],
                assignees: [],
              }],
            });
          }
          return JSON.stringify({ total_count: 0, incomplete_results: false, items: [] });
        }
        if (args[0] === 'api' && args[1] === 'repos/maintainer-d/handoff-a/issues/77') {
          if (hasAppToken) throw new Error('HTTP 404: App cannot read private handoff repo issue');
          return JSON.stringify({
            html_url: handoffOldChild,
            title: '[子1/1] 交接旧子项',
            state: 'open',
            created_at: '2026-10-01T00:00:00Z',
            updated_at: '2026-10-01T00:00:00Z',
            body: '优先级：P1',
            parent_issue_url: 'https://api.github.com/repos/maintainer-d/handoff-a/issues/70',
            user: { login: 'PraiseZhu' },
            labels: [],
            assignees: [],
          });
        }
        if (args[0] === 'api' && args[1] === 'graphql') {
          if (hasAppToken) throw new Error('HTTP 404: App cannot query private handoff graphql');
          return JSON.stringify({
            data: {
              i0: {
                closedByPullRequestsReferences: { nodes: [] },
                timelineItems: { nodes: [] },
                comments: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: [] },
              },
            },
          });
        }
        throw new Error(`unexpected call: ${args.join(' ')}`);
      },
    });
    const rHandoffChild = syncBoard({
      boardClient: handoffBoard,
      triageClient: handoffTriage,
      dryRun: false,
      now: Date.parse('2026-12-13T04:00:00Z'),
      stateDir: join(dir, 'handoff-old-child'),
      handoffRepos: ['maintainer-d/handoff-a'],
    });
    assert.deepEqual(rHandoffChild.errors, []);
    assert.deepEqual(rHandoffChild.archived, [], '交接仓本人旧子项应保留而非 404 或误归档');
    const childRestCall = seenTokens.find((c) => c.args[1] === 'repos/maintainer-d/handoff-a/issues/77');
    assert.ok(childRestCall && childRestCall.hasAppToken === false, '未装 App 的交接仓旧子项 REST 必须走个人身份');
    assert.ok(fallbacks.includes('maintainer-d'));

    // 2) R3 P1-2: 非交接私仓 ① 原为子issue但已解除父关系的活跃 open 条目不误归档 ② 看板顺序 [子, 父] 时先恢复父再保留过期子
    const extUnparented = 'https://github.com/externalorg/private-repo/issues/77';
    const extParent = 'https://github.com/externalorg/private-repo/issues/80';
    const extStaleChild = 'https://github.com/externalorg/private-repo/issues/81';
    const r3p12 = makeSplitFakeClients({
      authorSearchItems: [],
      externalPrivateSearchItems: [
        {
          html_url: extUnparented,
          title: '外部已解除父关系条目',
          state: 'open',
          created_at: '2026-12-01T00:00:00Z',
          updated_at: '2026-12-12T00:00:00Z',
          body: '优先级：P0\n独立推进，已不再隶属原总 issue',
          parent_issue_url: null,
          user: { login: 'PraiseZhu' },
          labels: [],
          assignees: [],
        },
        {
          html_url: extParent,
          title: '[总] 外部活跃父项',
          state: 'open',
          created_at: '2026-12-01T00:00:00Z',
          updated_at: '2026-12-12T00:00:00Z',
          body: '优先级：P1',
          parent_issue_url: null,
          user: { login: 'PraiseZhu' },
          labels: [],
          assignees: [],
        },
      ],
      boardItems: [
        // 原标子issue但已解除父关系
        mkBoardNode({ id: 'IT_EXT_UNP', url: extUnparented, title: '外部已解除父关系条目', kind: '子issue', updatedAt: '2026-12-12T00:00:00Z', priority: null }),
        // 故意把过期子项排在活跃父项前面：[子, 父]
        mkBoardNode({ id: 'IT_EXT_CH', url: extStaleChild, title: '[子1/1] 外部过期子项', kind: '子issue', updatedAt: '2026-10-01T00:00:00Z' }),
        mkBoardNode({ id: 'IT_EXT_PAR', url: extParent, title: '[总] 外部活跃父项', kind: '总issue', updatedAt: '2026-12-12T00:00:00Z' }),
      ],
      issueByUrl: {
        [extUnparented]: {
          html_url: extUnparented,
          title: '外部已解除父关系条目',
          state: 'open',
          created_at: '2026-12-01T00:00:00Z',
          updated_at: '2026-12-12T00:00:00Z',
          body: '优先级：P0\n独立推进，已不再隶属原总 issue',
          parent_issue_url: null,
          user: { login: 'PraiseZhu' },
          labels: [],
          assignees: [],
        },
        [extStaleChild]: {
          html_url: extStaleChild,
          title: '[子1/1] 外部过期子项',
          state: 'open',
          created_at: '2026-10-01T00:00:00Z',
          updated_at: '2026-10-01T00:00:00Z',
          body: '优先级：P1',
          parent_issue_url: 'https://api.github.com/repos/externalorg/private-repo/issues/80',
          user: { login: 'PraiseZhu' },
          labels: [],
          assignees: [],
        },
        [extParent]: {
          html_url: extParent,
          title: '[总] 外部活跃父项',
          state: 'open',
          created_at: '2026-12-01T00:00:00Z',
          updated_at: '2026-12-12T00:00:00Z',
          body: '优先级：P1',
          parent_issue_url: null,
          user: { login: 'PraiseZhu' },
          labels: [],
          assignees: [],
        },
      },
    });
    const rExtOrder = syncBoard({
      boardClient: r3p12.boardClient,
      triageClient: r3p12.triageClient,
      dryRun: false,
      now: Date.parse('2026-12-13T04:00:00Z'),
      stateDir: join(dir, 'ext-order'),
      handoffRepos: [],
    });
    assert.deepEqual(rExtOrder.errors, []);
    assert.deepEqual(rExtOrder.archived, [], '[子,父] 顺序与已解除父关系的外部私仓条目都不应被误归档');
    assert.ok(rExtOrder.prioritySet.includes('externalorg/private-repo/issues/77: 空 -> P0'), '已解除父关系的条目应恢复进 keep 并同步优先级');
    assert.equal(r3p12.boardClient.itemsState.has(extStaleChild), true, '[子,父] 顺序下过期子项仍留在看板');

    // 3) R3 P1-3: 分页期间 total_count 从 101 漂移到 100（第 2 页空）→ 必须报总数漂移错误，0 看板调用
    let driftBoardCalls = 0;
    const driftTriage = {
      identity: 'app',
      app: 'praisetriage',
      isInstalled: (o) => ['praisezhu', 'xindong'].includes(String(o).toLowerCase()),
      ghJson(args) {
        if (args[3] === 'search/issues') {
          const page = Number(args.find((a) => a.startsWith('page=')).slice(5));
          if (page === 1) {
            return {
              total_count: 101,
              incomplete_results: false,
              items: Array.from({ length: 100 }, (_, i) => ({
                html_url: `https://github.com/PraiseZhu/ai-workspace/issues/${i + 1}`,
                title: `Item ${i + 1}`,
                state: 'open',
                updated_at: '2026-12-12T00:00:00Z',
                body: '',
                user: { login: 'PraiseZhu' },
                labels: [],
              })),
            };
          }
          return { total_count: 100, incomplete_results: false, items: [] };
        }
        throw new Error(`unexpected ${args.join(' ')}`);
      },
      graphql() {
        throw new Error('should not query graphql on search drift');
      },
    };
    const driftBoard = {
      graphql() {
        driftBoardCalls++;
        throw new Error('should not call boardClient');
      },
      graphqlInput() {
        driftBoardCalls++;
        throw new Error('should not call boardClient');
      },
      gh() {
        driftBoardCalls++;
        throw new Error('should not call boardClient');
      },
    };
    assert.throws(
      () => syncBoard({
        boardClient: driftBoard,
        triageClient: driftTriage,
        dryRun: false,
        now: Date.parse('2026-12-13T04:00:00Z'),
        stateDir: join(dir, 'drift'),
        handoffRepos: [],
      }),
      /漂移/,
    );
    assert.equal(driftBoardCalls, 0);

    // 4) R3 P1-4: timelineItems.nodes=[null]、comments.pageInfo={}、回溯 comments.pageInfo={} 均视为读不全且 0 写入；合法非 PR source={} 正常通过
    const uGood = 'https://github.com/PraiseZhu/ai-workspace/issues/501';
    const uBad = 'https://github.com/PraiseZhu/ai-workspace/issues/502';
    const uStale = 'https://github.com/PraiseZhu/ai-workspace/issues/503';
    for (const badKind of ['timelineNullNode', 'missingHasPreviousPage', 'earlierMissingHasPreviousPage']) {
      const fBad = makeSplitFakeClients({
        authorSearchItems: [{
          html_url: uBad,
          title: '待查 PR 条目',
          state: 'open',
          created_at: '2026-12-10T00:00:00Z',
          updated_at: '2026-12-12T00:00:00Z',
          body: '优先级：P1',
          parent_issue_url: null,
          user: { login: 'PraiseZhu' },
          labels: [],
          assignees: [],
        }],
        boardItems: [
          mkBoardNode({ id: 'IT_BAD', url: uBad, title: '待查 PR 条目', prs: '#999🟢', priority: 'P1' }),
          mkBoardNode({ id: 'IT_STALE', url: uStale, title: '本该归档但读不全时不得动', state: 'CLOSED', updatedAt: '2026-10-01T00:00:00Z', status: 'Done' }),
        ],
      });
      const origGql = fBad.triageClient.graphql;
      fBad.triageClient.graphql = (q, vars, opts) => {
        if (q.includes('i0:resource')) {
          if (badKind === 'timelineNullNode') {
            return {
              i0: {
                closedByPullRequestsReferences: { nodes: [] },
                timelineItems: { nodes: [null] },
                comments: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: [] },
              },
            };
          }
          if (badKind === 'missingHasPreviousPage') {
            return {
              i0: {
                closedByPullRequestsReferences: { nodes: [] },
                timelineItems: { nodes: [] },
                comments: { pageInfo: {}, nodes: [] },
              },
            };
          }
          return {
            i0: {
              closedByPullRequestsReferences: { nodes: [] },
              timelineItems: { nodes: [] },
              comments: { pageInfo: { hasPreviousPage: true, startCursor: 'CUR_E1' }, nodes: [] },
            },
          };
        }
        if (q.includes('comments(last:100,before:$before)')) {
          return {
            repository: {
              issue: {
                comments: { pageInfo: {}, nodes: [] },
              },
            },
          };
        }
        return origGql(q, vars, opts);
      };
      const rBad = syncBoard({
        boardClient: fBad.boardClient,
        triageClient: fBad.triageClient,
        dryRun: false,
        now: Date.parse('2026-12-13T04:00:00Z'),
        stateDir: join(dir, `bad-${badKind}`),
        handoffRepos: [],
      });
      assert.ok(rBad.errors.length > 0, `${badKind} 应记录错误`);
      assert.equal(fBad.boardClient.mutations.length, 0, `${badKind} 不得执行任何看板写入`);
      assert.deepEqual(rBad.archived, [], `${badKind} 不得归档条目`);
      assert.deepEqual(rBad.prsSet, [], `${badKind} 不得清空原 PR 字段`);
      assert.equal(fBad.boardClient.itemsState.get(uBad).prs.text, '#999🟢', `${badKind} 应保留原 PR 字段`);
    }

    // 确认合法的非 PR CrossReferencedEvent（{ source: {} }）不会被误拒
    const fGoodNonPr = makeSplitFakeClients({
      authorSearchItems: [{
        html_url: uGood,
        title: '引用其他 Issue 的条目',
        state: 'open',
        created_at: '2026-12-10T00:00:00Z',
        updated_at: '2026-12-12T00:00:00Z',
        body: '优先级：P1',
        parent_issue_url: null,
        user: { login: 'PraiseZhu' },
        labels: [],
        assignees: [],
      }],
      boardItems: [],
    });
    const origGoodGql = fGoodNonPr.triageClient.graphql;
    fGoodNonPr.triageClient.graphql = (q, vars, opts) => {
      if (q.includes('i0:resource')) {
        return {
          i0: {
            closedByPullRequestsReferences: { nodes: [] },
            timelineItems: { nodes: [{ source: {} }] },
            comments: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: [] },
          },
        };
      }
      return origGoodGql(q, vars, opts);
    };
    const rGoodNonPr = syncBoard({
      boardClient: fGoodNonPr.boardClient,
      triageClient: fGoodNonPr.triageClient,
      dryRun: false,
      now: Date.parse('2026-12-13T04:00:00Z'),
      stateDir: join(dir, 'good-non-pr'),
      handoffRepos: [],
    });
    assert.deepEqual(rGoodNonPr.errors, [], '合法非 PR CrossReferencedEvent ({ source: {} }) 不应判读不全');

    // 5) R3 P2-5: 外部私仓活跃条目纳入外部私仓搜索指纹后，正文 P1->P0 且看板 updatedAt 不变时次轮必须同步到位，无变化时正常短路
    const extLiveUrl = 'https://github.com/externalorg/private-repo/issues/99';
    let extBody = '优先级：P1';
    let extUpdatedAt = '2026-12-12T00:00:00Z';
    const extCacheDir = join(dir, 'ext-no-shortcircuit');
    const extClients = makeSplitFakeClients({
      authorSearchItems: [],
      boardItems: [
        mkBoardNode({ id: 'IT_EXT_99', url: extLiveUrl, title: '外部私仓优先级跟踪', updatedAt: extUpdatedAt, priority: null }),
      ],
      projectUpdatedAt: '2026-12-13T03:00:00Z',
    });
    const origExtGhJson = extClients.triageClient.ghJson;
    extClients.triageClient.ghJson = (args, opts) => {
      if (args[3] === 'search/issues') {
        const q = args.find((a) => a.startsWith('q=')).slice(2);
        if (q.includes('is:private')) {
          return {
            total_count: 1,
            incomplete_results: false,
            items: [{
              html_url: extLiveUrl,
              title: '外部私仓优先级跟踪',
              state: 'open',
              created_at: '2026-12-01T00:00:00Z',
              updated_at: extUpdatedAt,
              body: extBody,
              parent_issue_url: null,
              user: { login: 'PraiseZhu' },
              labels: [],
              assignees: [],
            }],
          };
        }
      }
      return origExtGhJson(args, opts);
    };
    const rExt1 = syncBoard({
      boardClient: extClients.boardClient,
      triageClient: extClients.triageClient,
      dryRun: false,
      now: Date.parse('2026-12-13T04:00:00Z'),
      stateDir: extCacheDir,
      handoffRepos: [],
    });
    assert.deepEqual(rExt1.errors, []);
    assert.equal(extClients.boardClient.itemsState.get(extLiveUrl).priority?.name, 'P1', '首轮应写入 P1');
    // 8 分钟后正文改为 P0，issue updatedAt 推进，但 projectV2.updatedAt 保持不变
    extBody = '优先级：P0';
    extUpdatedAt = '2026-12-13T04:05:00Z';
    const rExt2 = syncBoard({
      boardClient: extClients.boardClient,
      triageClient: extClients.triageClient,
      dryRun: false,
      now: Date.parse('2026-12-13T04:08:00Z'),
      stateDir: extCacheDir,
      handoffRepos: [],
    });
    assert.deepEqual(rExt2.errors, []);
    assert.equal(rExt2.skippedNoChange, false, '外部私仓条目 updatedAt 变化时不得短路');
    assert.equal(extClients.boardClient.itemsState.get(extLiveUrl).priority?.name, 'P0', '次轮应立刻同步 P1 -> P0');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#191 预审第4轮回归：外部私仓三级父子链无序保活、归档后重新活跃放回与新建发现、搜索缺 total_count/state 与 REST 缺 state 拒写', () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-sync-r4-'));
  const mkBoardNode = ({ id, url, title, state = 'OPEN', updatedAt = '2026-12-12T00:00:00Z', author = 'PraiseZhu', kind = '独立issue', status = 'Todo', prs = '', priority = 'P1' }) => ({
    id,
    content: { url, title, state, createdAt: '2026-12-01T00:00:00Z', updatedAt, author: { login: author }, assignees: { nodes: [] }, labels: { nodes: [] } },
    kind: kind ? { name: kind } : null,
    status: status ? { name: status } : null,
    group: { optionId: 'grp-praise', name: 'Praise Issue' },
    prs: { text: prs },
    priority: priority ? { name: priority } : null,
    acceptance: null,
    verdict: { text: '' },
  });
  try {
    // 1) R4 P1-1: 未装 App 非交接私仓三级关系 #72 -> #71 -> #70（前两项活跃 open，#70 超 30 天）在 [72,71,70] 与 [71,72,70] 两种看板顺序下都不误归档 #70
    const u70 = 'https://github.com/externalorg/private-repo/issues/70';
    const u71 = 'https://github.com/externalorg/private-repo/issues/71';
    const u72 = 'https://github.com/externalorg/private-repo/issues/72';
    for (const order of [[u72, u71, u70], [u71, u72, u70]]) {
      const nodeByUrl = {
        [u70]: mkBoardNode({ id: 'IT_70', url: u70, title: '[总] 根项', kind: '总issue', updatedAt: '2026-10-01T00:00:00Z' }),
        [u71]: mkBoardNode({ id: 'IT_71', url: u71, title: '[子1/1] 中间项', kind: '子issue', updatedAt: '2026-12-12T00:00:00Z' }),
        [u72]: mkBoardNode({ id: 'IT_72', url: u72, title: '[子1/1] 叶子项', kind: '子issue', updatedAt: '2026-12-12T00:00:00Z' }),
      };
      const chainBacking = makeSplitFakeClients({
        boardItems: order.map((u) => nodeByUrl[u]),
        externalPrivateSearchItems: [
          {
            html_url: u72,
            title: '[子1/1] 叶子项',
            state: 'open',
            created_at: '2026-12-01T00:00:00Z',
            updated_at: '2026-12-12T00:00:00Z',
            body: '优先级：P1',
            parent_issue_url: 'https://api.github.com/repos/externalorg/private-repo/issues/71',
            user: { login: 'PraiseZhu' },
            labels: [],
            assignees: [],
          },
          {
            html_url: u71,
            title: '[子1/1] 中间项',
            state: 'open',
            created_at: '2026-12-01T00:00:00Z',
            updated_at: '2026-12-12T00:00:00Z',
            body: '优先级：P1',
            parent_issue_url: 'https://api.github.com/repos/externalorg/private-repo/issues/70',
            user: { login: 'PraiseZhu' },
            labels: [],
            assignees: [],
          },
        ],
        issueByUrl: {
          [u70]: {
            html_url: u70,
            title: '[总] 根项',
            state: 'open',
            created_at: '2026-10-01T00:00:00Z',
            updated_at: '2026-10-01T00:00:00Z',
            body: '优先级：P1',
            parent_issue_url: null,
            user: { login: 'PraiseZhu' },
            labels: [],
            assignees: [],
          },
        },
      });
      // 用真实 createTriageClient 模拟 externalorg/private-repo 只有个人身份可读（App 报 404）
      const chainTriage = createTriageClient({
        owner: 'PraiseZhu',
        env: {},
        getToken: (tOwner, opts) => `tok-${opts.app}-${tOwner}`,
        onPersonalFallback: () => {},
        exec: (_cmd, args, opts) => {
          const hasAppToken = Boolean(opts.env?.GH_TOKEN);
          if (hasAppToken && args.some((a) => String(a).includes('externalorg/private-repo'))) {
            throw new Error('gh: Not Found (HTTP 404)');
          }
          if (args[0] === 'api' && args[1] === 'graphql') {
            const q = args.find((a) => a.startsWith('query=')).slice(6);
            return JSON.stringify({ data: chainBacking.triageClient.graphql(q) });
          }
          return JSON.stringify(chainBacking.triageClient.ghJson(args));
        },
      });
      const rChain = syncBoard({
        boardClient: chainBacking.boardClient,
        triageClient: chainTriage,
        dryRun: false,
        now: Date.parse('2026-12-13T04:00:00Z'),
        stateDir: join(dir, `chain-${order[0].slice(-2)}`),
        handoffRepos: [],
      });
      assert.deepEqual(rChain.errors, []);
      assert.deepEqual(rChain.archived, [], `三级父子链顺序 ${order.map((u) => u.slice(-2)).join(',')} 不应误归档 #70`);
      assert.equal(rChain.kept, 3);
    }

    // 2) R4 P2-2: 非交接外部私仓已归档条目重新活跃 → 自动 unarchive 放回；新建条目 → 自动 added 上看板
    const uReopen = 'https://github.com/externalorg/private-repo/issues/77';
    const uBrandNew = 'https://github.com/externalorg/private-repo/issues/88';
    const reopenBacking = makeSplitFakeClients({
      boardItems: [],
      archivedLookup: {
        [uReopen]: {
          ...mkBoardNode({ id: 'PVTI_ARCH_77', url: uReopen, title: '归档后复活的外部私仓任务', updatedAt: '2026-12-12T00:00:00Z' }),
          isArchived: true,
          project: { id: 'PROJ_1' },
        },
      },
      externalPrivateSearchItems: [
        {
          html_url: uReopen,
          title: '归档后复活的外部私仓任务',
          state: 'open',
          created_at: '2026-10-01T00:00:00Z',
          updated_at: '2026-12-12T00:00:00Z',
          body: '优先级：P1',
          parent_issue_url: null,
          user: { login: 'PraiseZhu' },
          labels: [],
          assignees: [],
        },
        {
          html_url: uBrandNew,
          title: '新建的外部私仓任务',
          state: 'open',
          created_at: '2026-12-12T00:00:00Z',
          updated_at: '2026-12-12T00:00:00Z',
          body: '优先级：P0',
          parent_issue_url: null,
          user: { login: 'PraiseZhu' },
          labels: [],
          assignees: [],
        },
      ],
    });
    const rReopen = syncBoard({
      boardClient: reopenBacking.boardClient,
      triageClient: reopenBacking.triageClient,
      dryRun: false,
      now: Date.parse('2026-12-13T04:00:00Z'),
      stateDir: join(dir, 'ext-reopen'),
      handoffRepos: [],
    });
    assert.deepEqual(rReopen.errors, []);
    assert.ok(rReopen.unarchived.includes('externalorg/private-repo/issues/77'), '外部私仓归档条目有新动静应自动放回');
    assert.ok(rReopen.added.includes('externalorg/private-repo/issues/88'), '外部私仓新建本人任务应自动加入看板');

    // 3) R4 P2-3: search/issues 缺 total_count 或条目缺 state → 直接抛错、0 看板调用、0 归档；REST 详情缺 state → readIncomplete 且 0 看板写入
    const uLive = 'https://github.com/PraiseZhu/ai-workspace/issues/601';
    for (const badSearchPayload of [
      { items: [], incomplete_results: false },
      { total_count: 1, items: [{ html_url: uLive }], incomplete_results: false },
    ]) {
      let boardCalled = 0;
      const badSearchTriage = {
        identity: 'app',
        app: 'praisetriage',
        isInstalled: (o) => ['praisezhu', 'xindong'].includes(String(o).toLowerCase()),
        ghJson(args) {
          if (args[3] === 'search/issues') return badSearchPayload;
          throw new Error(`unexpected ${args.join(' ')}`);
        },
        graphql() {
          throw new Error('should not query graphql');
        },
      };
      const badSearchBoard = {
        graphql() { boardCalled++; throw new Error('should not touch board'); },
        graphqlInput() { boardCalled++; throw new Error('should not touch board'); },
        gh() { boardCalled++; throw new Error('should not touch board'); },
      };
      assert.throws(() => syncBoard({
        boardClient: badSearchBoard,
        triageClient: badSearchTriage,
        dryRun: false,
        now: Date.parse('2026-12-13T04:00:00Z'),
        stateDir: join(dir, 'bad-search'),
        handoffRepos: [],
      }));
      assert.equal(boardCalled, 0, '搜索响应缺 total_count/state 时不得触碰看板');
    }

    // REST 详情缺少 state 时记 readIncomplete 且 0 看板写入
    const uChildNoStateParent = 'https://github.com/PraiseZhu/ai-workspace/issues/602';
    const uParentNoState = 'https://github.com/PraiseZhu/ai-workspace/issues/600';
    const badRest = makeSplitFakeClients({
      boardItems: [
        mkBoardNode({ id: 'IT_602', url: uChildNoStateParent, title: '[子1/1] 查父缺 state', kind: '子issue' }),
        mkBoardNode({ id: 'IT_609', url: 'https://github.com/PraiseZhu/ai-workspace/issues/609', title: '不该被归档', state: 'CLOSED', updatedAt: '2026-10-01T00:00:00Z', status: 'Done' }),
      ],
      authorSearchItems: [{
        html_url: uChildNoStateParent,
        title: '[子1/1] 查父缺 state',
        state: 'open',
        created_at: '2026-12-10T00:00:00Z',
        updated_at: '2026-12-12T00:00:00Z',
        body: '优先级：P1',
        parent_issue_url: 'https://api.github.com/repos/PraiseZhu/ai-workspace/issues/600',
        user: { login: 'PraiseZhu' },
        labels: [],
        assignees: [],
      }],
      issueByUrl: {
        [uParentNoState]: { html_url: uParentNoState, title: '缺 state 的父项' },
      },
    });
    const rBadRest = syncBoard({
      boardClient: badRest.boardClient,
      triageClient: badRest.triageClient,
      dryRun: false,
      now: Date.parse('2026-12-13T04:00:00Z'),
      stateDir: join(dir, 'bad-rest-state'),
      handoffRepos: [],
    });
    assert.ok(rBadRest.errors.some((e) => e.includes('缺少有效 state')));
    assert.equal(badRest.boardClient.mutations.length, 0);
    assert.deepEqual(rBadRest.archived, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#191 预审第5轮回归：窗口外外部私仓父项批量预拉(0 个人 core REST)、公开外仓旧子项优先走 App、非交接外部私仓 PR 单变不跳过且入 pending', () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-sync-r5-'));
  const mkBoardNode = ({ id, url, title, state = 'OPEN', updatedAt = '2026-12-12T00:00:00Z', author = 'PraiseZhu', kind = '独立issue', status = 'Todo', prs = '', priority = 'P1' }) => ({
    id,
    content: { url, title, state, createdAt: '2026-12-01T00:00:00Z', updatedAt, author: { login: author }, assignees: { nodes: [] }, labels: { nodes: [] } },
    kind: kind ? { name: kind } : null,
    status: status ? { name: status } : null,
    group: { optionId: 'grp-praise', name: 'Praise Issue' },
    prs: { text: prs },
    priority: priority ? { name: priority } : null,
    acceptance: null,
    verdict: { text: '' },
  });
  try {
    // 1) R5 P2-1(a): 非交接外部私仓两个活跃子项 #71/#81 的父项 #70/#80 超 30 天（不在搜索结果中）
    //    两轮真实 createTriageClient + 假 exec：第 2 轮无变化短路，按实际命令分类个人 core REST 必须为 0，且两个父项合并为 1 次批量 GraphQL
    const p70 = 'https://github.com/externalorg/private-repo/issues/70';
    const c71 = 'https://github.com/externalorg/private-repo/issues/71';
    const p80 = 'https://github.com/externalorg/private-repo/issues/80';
    const c81 = 'https://github.com/externalorg/private-repo/issues/81';
    const twoParentBacking = makeSplitFakeClients({
      projectUpdatedAt: '2026-12-13T01:00:00Z',
      boardItems: [
        mkBoardNode({ id: 'IT_70', url: p70, title: '[总] 窗口外父 70', kind: '总issue', updatedAt: '2026-10-01T00:00:00Z' }),
        mkBoardNode({ id: 'IT_71', url: c71, title: '[子1/1] 活跃子 71', kind: '子issue', updatedAt: '2026-12-12T00:00:00Z' }),
        mkBoardNode({ id: 'IT_80', url: p80, title: '[总] 窗口外父 80', kind: '总issue', updatedAt: '2026-10-01T00:00:00Z' }),
        mkBoardNode({ id: 'IT_81', url: c81, title: '[子1/1] 活跃子 81', kind: '子issue', updatedAt: '2026-12-12T00:00:00Z' }),
      ],
      externalPrivateSearchItems: [
        {
          html_url: c71,
          title: '[子1/1] 活跃子 71',
          state: 'open',
          created_at: '2026-12-01T00:00:00Z',
          updated_at: '2026-12-12T00:00:00Z',
          body: '优先级：P1',
          parent_issue_url: 'https://api.github.com/repos/externalorg/private-repo/issues/70',
          user: { login: 'PraiseZhu' },
          labels: [],
          assignees: [],
        },
        {
          html_url: c81,
          title: '[子1/1] 活跃子 81',
          state: 'open',
          created_at: '2026-12-01T00:00:00Z',
          updated_at: '2026-12-12T00:00:00Z',
          body: '优先级：P1',
          parent_issue_url: 'https://api.github.com/repos/externalorg/private-repo/issues/80',
          user: { login: 'PraiseZhu' },
          labels: [],
          assignees: [],
        },
      ],
      issueByUrl: {
        [p70]: { html_url: p70, title: '[总] 窗口外父 70', state: 'open', updated_at: '2026-10-01T00:00:00Z', body: '优先级：P1', parent_issue_url: null, user: { login: 'PraiseZhu' }, assignees: [] },
        [p80]: { html_url: p80, title: '[总] 窗口外父 80', state: 'open', updated_at: '2026-10-01T00:00:00Z', body: '优先级：P1', parent_issue_url: null, user: { login: 'PraiseZhu' }, assignees: [] },
      },
    });
    const personalLog = [];
    const twoParentTriage = createTriageClient({
      owner: 'PraiseZhu',
      env: {},
      getToken: (tOwner, opts) => `tok-${opts.app}-${tOwner}`,
      onPersonalFallback: () => {},
      exec: (_cmd, args, opts) => {
        if (!opts.env?.GH_TOKEN) {
          const kind = args[0] === 'api' && args[3] === 'search/issues'
            ? 'search'
            : (args[0] === 'api' && args[1] === 'graphql' ? 'graphql' : 'core-rest');
          personalLog.push({ kind, args });
        }
        if (args[0] === 'api' && args[1] === 'graphql') {
          const q = args.find((a) => a.startsWith('query=')).slice(6);
          return JSON.stringify({ data: twoParentBacking.triageClient.graphql(q) });
        }
        return JSON.stringify(twoParentBacking.triageClient.ghJson(args));
      },
    });
    const twoParentBoard = createPersonalBoardClient((_cmd, args, opts) => {
      personalLog.push({ kind: args[0] === 'api' && args[1] === 'graphql' ? 'board-graphql' : 'core-rest', args });
      if (args[0] === 'api' && args[1] === 'graphql' && args.includes('--input')) {
        const parsed = JSON.parse(opts.input);
        return JSON.stringify({ data: twoParentBacking.boardClient.graphqlInput(parsed.query, parsed.variables) });
      }
      if (args[0] === 'api' && args[1] === 'graphql') {
        const q = args.find((a) => a.startsWith('query=')).slice(6);
        return JSON.stringify({ data: twoParentBacking.boardClient.graphql(q) });
      }
      return twoParentBacking.boardClient.gh(args);
    });
    const twoParentDir = join(dir, 'two-parents');
    const rTp1 = syncBoard({
      boardClient: twoParentBoard,
      triageClient: twoParentTriage,
      dryRun: false,
      now: Date.parse('2026-12-13T04:00:00Z'),
      stateDir: twoParentDir,
    });
    assert.deepEqual(rTp1.errors, []);
    assert.deepEqual(rTp1.archived, []);
    assert.equal(rTp1.kept, 4);
    personalLog.length = 0;
    twoParentBacking.boardClient.mutations.length = 0;
    const rTp2 = syncBoard({
      boardClient: twoParentBoard,
      triageClient: twoParentTriage,
      dryRun: false,
      now: Date.parse('2026-12-13T04:08:00Z'),
      stateDir: twoParentDir,
    });
    assert.deepEqual(rTp2.errors, []);
    assert.equal(rTp2.skippedNoChange, true);
    assert.equal(twoParentBacking.boardClient.mutations.length, 0);
    assert.equal(personalLog.filter((c) => c.kind === 'core-rest').length, 0, '窗口外两个外部私仓父项必须批量 GraphQL 预拉，个人 core REST 应为 0');
    const parentBatchCalls = personalLog.filter((c) => c.kind === 'graphql' && c.args.some((a) => a.includes('p0:resource') && a.includes('p1:resource')));
    assert.equal(parentBatchCalls.length, 1, '两个窗口外外部私仓父项应合并为 1 次 GraphQL 批量查询');

    // 2) R5 P2-1(b): 公开外仓 outside/public 的旧子项 #101（父 #100 活跃）→ 优先走 PraiseTriage App，不耗个人 REST
    const pubParent = 'https://github.com/outside/public/issues/100';
    const pubOldChild = 'https://github.com/outside/public/issues/101';
    const pubBacking = makeSplitFakeClients({
      boardItems: [
        mkBoardNode({ id: 'IT_PUB_P', url: pubParent, title: '[总] 公开外仓父项', kind: '总issue', updatedAt: '2026-12-12T00:00:00Z' }),
        mkBoardNode({ id: 'IT_PUB_C', url: pubOldChild, title: '[子1/1] 公开外仓旧子项', kind: '子issue', updatedAt: '2026-10-01T00:00:00Z' }),
      ],
      authorSearchItems: [{
        html_url: pubParent,
        title: '[总] 公开外仓父项',
        state: 'open',
        created_at: '2026-12-01T00:00:00Z',
        updated_at: '2026-12-12T00:00:00Z',
        body: '优先级：P1',
        parent_issue_url: null,
        user: { login: 'PraiseZhu' },
        labels: [],
        assignees: [],
      }],
      issueByUrl: {
        [pubOldChild]: {
          html_url: pubOldChild,
          title: '[子1/1] 公开外仓旧子项',
          state: 'open',
          created_at: '2026-10-01T00:00:00Z',
          updated_at: '2026-10-01T00:00:00Z',
          body: '优先级：P1',
          parent_issue_url: 'https://api.github.com/repos/outside/public/issues/100',
          user: { login: 'PraiseZhu' },
          labels: [],
          assignees: [],
        },
      },
    });
    const pubRestCalls = [];
    const pubTriage = createTriageClient({
      owner: 'PraiseZhu',
      env: {},
      getToken: (tOwner, opts) => `tok-${opts.app}-${tOwner}`,
      onPersonalFallback: () => {},
      exec: (_cmd, args, opts) => {
        if (args[1] === 'repos/outside/public/issues/101') {
          pubRestCalls.push({ hasAppToken: Boolean(opts.env?.GH_TOKEN), ghApp: opts.env?.GH_APP });
        }
        if (args[0] === 'api' && args[1] === 'graphql') {
          const q = args.find((a) => a.startsWith('query=')).slice(6);
          return JSON.stringify({ data: pubBacking.triageClient.graphql(q) });
        }
        return JSON.stringify(pubBacking.triageClient.ghJson(args));
      },
    });
    const rPub = syncBoard({
      boardClient: pubBacking.boardClient,
      triageClient: pubTriage,
      dryRun: false,
      now: Date.parse('2026-12-13T04:00:00Z'),
      stateDir: join(dir, 'pub-old-child'),
      handoffRepos: [],
      searchUninstalledPrivate: false,
    });
    assert.deepEqual(rPub.errors, []);
    assert.deepEqual(rPub.archived, []);
    assert.equal(pubRestCalls.length, 1);
    assert.equal(pubRestCalls[0].hasAppToken, true, '公开外仓旧子项应优先走 PraiseTriage App');
    assert.equal(pubRestCalls[0].ghApp, 'praisetriage');

    // 3) R5 P2-2: 非交接外部私仓 externalorg/private-repo#77 仅关联 PR #710 从 OPEN 变 CLOSED（issue/project 时间不变）
    //    第 2 轮绝不跳过，看板 PR 栏更新为 #710🔴，且 pending.json 记录待处理条目
    const extPrIssue = 'https://github.com/externalorg/private-repo/issues/77';
    const extPrNode = {
      number: 710,
      state: 'OPEN',
      isDraft: false,
      url: 'https://github.com/externalorg/private-repo/pull/710',
      repository: { nameWithOwner: 'externalorg/private-repo' },
    };
    const extPrBacking = makeSplitFakeClients({
      projectUpdatedAt: '2026-12-13T01:00:00Z',
      boardItems: [
        mkBoardNode({ id: 'IT_EXT_77', url: extPrIssue, title: '外部私仓 PR 关闭感知', updatedAt: '2026-12-12T00:00:00Z', prs: '', priority: 'P1' }),
      ],
      externalPrivateSearchItems: [{
        html_url: extPrIssue,
        title: '外部私仓 PR 关闭感知',
        state: 'open',
        created_at: '2026-12-01T00:00:00Z',
        updated_at: '2026-12-12T00:00:00Z',
        body: '优先级：P1',
        parent_issue_url: null,
        user: { login: 'PraiseZhu' },
        labels: [],
        assignees: [],
      }],
      batchResourceMap: {
        [extPrIssue]: {
          closedByPullRequestsReferences: { nodes: [extPrNode] },
          timelineItems: { nodes: [] },
          comments: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: [] },
        },
      },
    });
    const extPrDir = join(dir, 'ext-pr-closed');
    const rPr1 = syncBoard({
      boardClient: extPrBacking.boardClient,
      triageClient: extPrBacking.triageClient,
      dryRun: false,
      now: Date.parse('2026-12-13T04:00:00Z'),
      stateDir: extPrDir,
      handoffRepos: [],
    });
    assert.deepEqual(rPr1.errors, []);
    assert.equal(extPrBacking.boardClient.itemsState.get(extPrIssue).prs.text, '#710🟢');
    // 仅关联 PR 关了没合，issue updated_at 与 projectV2.updatedAt 均不变
    extPrNode.state = 'CLOSED';
    const rPr2 = syncBoard({
      boardClient: extPrBacking.boardClient,
      triageClient: extPrBacking.triageClient,
      dryRun: false,
      now: Date.parse('2026-12-13T04:08:00Z'),
      stateDir: extPrDir,
      handoffRepos: [],
    });
    assert.deepEqual(rPr2.errors, []);
    assert.equal(rPr2.skippedNoChange, false, '非交接外部私仓关联 PR 状态变化时不得跳过');
    assert.equal(extPrBacking.boardClient.itemsState.get(extPrIssue).prs.text, '#710🔴');
    assert.ok(rPr2.prClosedPending.some((s) => s.includes('externalorg/private-repo/issues/77')));
    const pending = JSON.parse(readFileSync(join(extPrDir, 'pending.json'), 'utf8'));
    assert.ok(
      pending.items.some((it) => it.issue === extPrIssue && it.closedPrs?.includes(extPrNode.url)),
      'pending.json 必须记录外部私仓关闭未合 PR',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#191 预审第6轮回归：外仓旧子项 502/缺state 绝不回退个人且 0 写入、仅明确 404 补查；父项批量预拉缺必需字段或 URL 不匹配拒写', () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-sync-r6-'));
  const mkBoardNode = ({ id, url, title, state = 'OPEN', updatedAt = '2026-12-12T00:00:00Z', author = 'PraiseZhu', kind = '独立issue', status = 'Todo', prs = '', priority = 'P1' }) => ({
    id,
    content: { url, title, state, createdAt: '2026-12-01T00:00:00Z', updatedAt, author: { login: author }, assignees: { nodes: [] }, labels: { nodes: [] } },
    kind: kind ? { name: kind } : null,
    status: status ? { name: status } : null,
    group: { optionId: 'grp-praise', name: 'Praise Issue' },
    prs: { text: prs },
    priority: priority ? { name: priority } : null,
    acceptance: null,
    verdict: { text: '' },
  });
  try {
    // 1) R6 P1: outside/public#101 旧子项在 App 遇到 HTTP 502 或返回 {} 缺 state 时，绝不回退个人重读、0 看板写入、不写 pending.json
    const pubParent = 'https://github.com/outside/public/issues/100';
    const pubOldChild = 'https://github.com/outside/public/issues/101';
    for (const errMode of ['http502', 'missingState']) {
      const subDir = join(dir, `pub-${errMode}`);
      const backing = makeSplitFakeClients({
        boardItems: [
          mkBoardNode({ id: 'IT_PUB_P', url: pubParent, title: '[总] 公开外仓父项', kind: '总issue', updatedAt: '2026-12-12T00:00:00Z', priority: null }),
          mkBoardNode({ id: 'IT_PUB_C', url: pubOldChild, title: '[子1/1] 公开外仓旧子项', kind: '子issue', updatedAt: '2026-10-01T00:00:00Z' }),
        ],
        authorSearchItems: [{
          html_url: pubParent,
          title: '[总] 公开外仓父项',
          state: 'open',
          created_at: '2026-12-01T00:00:00Z',
          updated_at: '2026-12-12T00:00:00Z',
          body: '优先级：P0',
          parent_issue_url: null,
          user: { login: 'PraiseZhu' },
          labels: [],
          assignees: [],
        }],
      });
      let personalRetryCount = 0;
      const triage = createTriageClient({
        owner: 'PraiseZhu',
        env: {},
        getToken: (tOwner, opts) => `tok-${opts.app}-${tOwner}`,
        onPersonalFallback: () => {},
        exec: (_cmd, args, opts) => {
          const hasAppToken = Boolean(opts.env?.GH_TOKEN);
          if (args[1] === 'repos/outside/public/issues/101') {
            if (!hasAppToken) {
              personalRetryCount++;
              // 故意模拟个人读取能成功，验证不会因回退个人而掩盖错误
              return JSON.stringify({
                html_url: pubOldChild,
                title: '[子1/1] 公开外仓旧子项',
                state: 'open',
                updated_at: '2026-10-01T00:00:00Z',
                body: '优先级：P1',
                parent_issue_url: null,
                user: { login: 'PraiseZhu' },
                assignees: [],
              });
            }
            if (errMode === 'http502') throw new Error('gh: Bad Gateway (HTTP 502)');
            return JSON.stringify({});
          }
          if (args[0] === 'api' && args[1] === 'graphql') {
            const q = args.find((a) => a.startsWith('query=')).slice(6);
            return JSON.stringify({ data: backing.triageClient.graphql(q) });
          }
          return JSON.stringify(backing.triageClient.ghJson(args));
        },
      });
      const r = syncBoard({
        boardClient: backing.boardClient,
        triageClient: triage,
        dryRun: false,
        now: Date.parse('2026-12-13T04:00:00Z'),
        stateDir: subDir,
        handoffRepos: [],
        searchUninstalledPrivate: false,
      });
      assert.ok(r.errors.length > 0, `${errMode} 必须报错走 readIncomplete`);
      assert.equal(personalRetryCount, 0, `${errMode} 绝不允许回退个人重读`);
      assert.equal(backing.boardClient.mutations.length, 0, `${errMode} 必须 0 看板写入`);
      assert.deepEqual(r.archived, [], `${errMode} 不得归档`);
      assert.equal(existsSync(join(subDir, 'pending.json')), false, `${errMode} 不得写入 pending.json`);
    }

    // 对照：未识别的跨仓私有旧子项在 App 明确报 HTTP 404 时，允许个人补查一次并正常保留
    const crossParent = 'https://github.com/PraiseZhu/ai-workspace/issues/950';
    const crossPrivateChild = 'https://github.com/otherpriv/secret-repo/issues/101';
    const crossBacking = makeSplitFakeClients({
      boardItems: [
        mkBoardNode({ id: 'IT_XP', url: crossParent, title: '[总] 跨仓父项', kind: '总issue', updatedAt: '2026-12-12T00:00:00Z' }),
        mkBoardNode({ id: 'IT_XC', url: crossPrivateChild, title: '[子1/1] 跨仓私有旧子项', kind: '子issue', updatedAt: '2026-10-01T00:00:00Z' }),
      ],
      authorSearchItems: [{
        html_url: crossParent,
        title: '[总] 跨仓父项',
        state: 'open',
        created_at: '2026-12-01T00:00:00Z',
        updated_at: '2026-12-12T00:00:00Z',
        body: '优先级：P1',
        parent_issue_url: null,
        user: { login: 'PraiseZhu' },
        labels: [],
        assignees: [],
      }],
    });
    let crossPersonalRetry = 0;
    const crossTriage = createTriageClient({
      owner: 'PraiseZhu',
      env: {},
      getToken: (tOwner, opts) => `tok-${opts.app}-${tOwner}`,
      onPersonalFallback: () => {},
      exec: (_cmd, args, opts) => {
        const hasAppToken = Boolean(opts.env?.GH_TOKEN);
        if (args[1] === 'repos/otherpriv/secret-repo/issues/101') {
          if (hasAppToken) throw new Error('gh: Not Found (HTTP 404)');
          crossPersonalRetry++;
          return JSON.stringify({
            html_url: crossPrivateChild,
            title: '[子1/1] 跨仓私有旧子项',
            state: 'open',
            updated_at: '2026-10-01T00:00:00Z',
            body: '优先级：P1',
            parent_issue_url: 'https://api.github.com/repos/PraiseZhu/ai-workspace/issues/950',
            user: { login: 'PraiseZhu' },
            assignees: [],
          });
        }
        if (args[0] === 'api' && args[1] === 'graphql') {
          const q = args.find((a) => a.startsWith('query=')).slice(6);
          return JSON.stringify({ data: crossBacking.triageClient.graphql(q) });
        }
        return JSON.stringify(crossBacking.triageClient.ghJson(args));
      },
    });
    const rCross = syncBoard({
      boardClient: crossBacking.boardClient,
      triageClient: crossTriage,
      dryRun: false,
      now: Date.parse('2026-12-13T04:00:00Z'),
      stateDir: join(dir, 'cross-404'),
      handoffRepos: [],
      searchUninstalledPrivate: false,
    });
    assert.deepEqual(rCross.errors, []);
    assert.deepEqual(rCross.archived, []);
    assert.equal(crossPersonalRetry, 1, '明确 HTTP 404 的未装外仓私仓旧子项应个人补查一次并保留');

    // 2) R6 P2: 窗口外父项预拉返回残缺对象 p0:{state:'OPEN'} 或 URL 不匹配 → 视为读不全、0 看板写入、0 归档
    const extParent70 = 'https://github.com/externalorg/private-repo/issues/70';
    const extChild71 = 'https://github.com/externalorg/private-repo/issues/71';
    const extOld102 = 'https://github.com/PraiseZhu/ai-workspace/issues/102';
    for (const [label, badNode] of [
      ['partialOnlyState', { state: 'OPEN' }],
      ['urlMismatch', {
        url: 'https://github.com/externalorg/private-repo/issues/999',
        state: 'OPEN',
        title: '错位父项',
        body: '',
        updatedAt: '2026-10-01T00:00:00Z',
        author: null,
        assignees: { nodes: [] },
        parent: null,
      }],
    ]) {
      const p2Backing = makeSplitFakeClients({
        boardItems: [
          mkBoardNode({ id: 'IT_70', url: extParent70, title: '[总] 窗口外父 70', kind: '总issue', updatedAt: '2026-10-01T00:00:00Z', priority: null }),
          mkBoardNode({ id: 'IT_71', url: extChild71, title: '[子1/1] 活跃子 71', kind: '子issue', updatedAt: '2026-12-12T00:00:00Z' }),
          mkBoardNode({ id: 'IT_102', url: extOld102, title: '读不全时不得归档', state: 'CLOSED', updatedAt: '2026-10-01T00:00:00Z', status: 'Done' }),
        ],
        externalPrivateSearchItems: [{
          html_url: extChild71,
          title: '[子1/1] 活跃子 71',
          state: 'open',
          created_at: '2026-12-01T00:00:00Z',
          updated_at: '2026-12-12T00:00:00Z',
          body: '优先级：P1',
          parent_issue_url: 'https://api.github.com/repos/externalorg/private-repo/issues/70',
          user: { login: 'PraiseZhu' },
          labels: [],
          assignees: [],
        }],
      });
      const origGql = p2Backing.triageClient.graphql;
      p2Backing.triageClient.graphql = (q, vars, opts) => {
        if (q.includes('p0:resource')) return { p0: badNode };
        return origGql(q, vars, opts);
      };
      const rP2 = syncBoard({
        boardClient: p2Backing.boardClient,
        triageClient: p2Backing.triageClient,
        dryRun: false,
        now: Date.parse('2026-12-13T04:00:00Z'),
        stateDir: join(dir, `prefetch-${label}`),
        handoffRepos: [],
      });
      assert.ok(rP2.errors.length > 0, `${label} 应判读不全`);
      assert.equal(p2Backing.boardClient.mutations.length, 0, `${label} 必须 0 看板写入`);
      assert.deepEqual(rP2.archived, [], `${label} 不得归档 #102`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#215: only M4 PRO writes the board and the default (synced) state dir; elsewhere it is a dry run', () => {
  for (const host of ['M4-PRO', 'M4-PRO.local', 'm4-pro', 'm4pro']) {
    assert.deepEqual(resolveBoardWriteMode({ host, stateDir: DEFAULT_STATE_DIR }), { dryRun: false, readOnlyReason: null }, host);
  }
  for (const host of ['M1-MAX', 'M1-MAX.local', 'm3max', 'Playstation', '', null]) {
    const mode = resolveBoardWriteMode({ host, stateDir: DEFAULT_STATE_DIR });
    assert.equal(mode.dryRun, true, String(host));
    assert.match(mode.readOnlyReason, /不是 M4 PRO/);
  }
  // Trailing slash or relative spelling of the default dir is still the synced dir.
  assert.equal(resolveBoardWriteMode({ host: 'M1-MAX', stateDir: `${DEFAULT_STATE_DIR}/` }).dryRun, true);
  // A custom state dir is the caller's own copy: writable on any host.
  assert.deepEqual(resolveBoardWriteMode({ host: 'M1-MAX', stateDir: '/tmp/my-board-state' }), { dryRun: false, readOnlyReason: null });
  // An explicit --dry-run stays read-only everywhere, without a host note.
  assert.deepEqual(resolveBoardWriteMode({ dryRun: true, host: 'M4-PRO', stateDir: DEFAULT_STATE_DIR }), { dryRun: true, readOnlyReason: null });
});

test('#239 SC1: Status 识别批准执行章程、已合并关联 PR、BUILD 验收结论；无迹象保 Todo、已关闭 Done、已 In Progress 不降回、子 issue 不继承父章程', () => {
  const dir = makeTempDir();
  try {
    const now = Date.parse('2026-12-15T16:00:00Z');
    const validCharterBody = (mode = 'direct') => `批准执行章程：2026-12-15\n\n<!-- approve-exec:charter v1 ${JSON.stringify({
      schema: 'approve-exec/charter@1',
      merge: { auto_request: true, bases: ['main'] },
      conflict: { same_file: 'serial' },
      prereview: 'feature',
      early_start: false,
      max_parallel: 4,
      manual_test: '用户',
      user_words: '按批准执行开工',
      lead_session: `${'a'.repeat(64)}::session-1`,
      acceptor_session: `${'b'.repeat(64)}::build-1`,
      mode,
    })} -->`;

    const mkBoardNode = ({ id, url, title, state = 'OPEN', status = 'Todo', acceptance = null, kind = null }) => ({
      id,
      content: {
        url,
        title,
        state,
        createdAt: '2026-12-14T00:00:00Z',
        updatedAt: '2026-12-15T10:00:00Z',
        author: { login: 'PraiseZhu' },
        assignees: { nodes: [] },
        labels: { nodes: [] },
      },
      kind: kind ? { name: kind } : null,
      status: status ? { name: status } : null,
      group: { optionId: 'grp-praise', name: 'Praise Issue' },
      prs: { text: '' },
      priority: { name: 'P2' },
      acceptance: acceptance ? { name: acceptance } : null,
      verdict: { text: '' },
    });

    const mkSearchItem = ({ url, title, state = 'open', parentUrl = null }) => ({
      html_url: url,
      state,
      title,
      body: '优先级：P2',
      parent_issue_url: parentUrl ? parentUrl.replace('https://github.com/', 'https://api.github.com/repos/') : null,
      assignees: [],
      updated_at: '2026-12-15T10:00:00Z',
      user: { login: 'PraiseZhu' },
    });

    const uCharterBot = 'https://github.com/PraiseZhu/ai-workspace/issues/236';
    const uCharterUser = 'https://github.com/PraiseZhu/ai-workspace/issues/2361';
    const uCharterEarlier = 'https://github.com/PraiseZhu/ai-workspace/issues/2362';
    const uCharterFake = 'https://github.com/PraiseZhu/ai-workspace/issues/2363';
    const uMergedTimeline = 'https://github.com/PraiseZhu/praise-merge/issues/82';
    const uMergedClosing = 'https://github.com/PraiseZhu/praise-merge/issues/820';
    const uMentionedMergedPr = 'https://github.com/PraiseZhu/ai-workspace/issues/2382';
    const uClosedPrOnly = 'https://github.com/PraiseZhu/praise-merge/issues/821';
    const uAccBoard = 'https://github.com/PraiseZhu/ai-workspace/issues/2364';
    const uAccComment = 'https://github.com/PraiseZhu/ai-workspace/issues/2365';
    const uNoneTodo = 'https://github.com/PraiseZhu/ai-workspace/issues/2366';
    const uKeepInProgress = 'https://github.com/PraiseZhu/ai-workspace/issues/2367';
    const uParentWithCharter = 'https://github.com/PraiseZhu/ai-workspace/issues/237';
    const uChildNoSign = 'https://github.com/PraiseZhu/ai-workspace/issues/238';
    const uParentWithClosedChild = 'https://github.com/PraiseZhu/ai-workspace/issues/2370';
    const uChildClosed = 'https://github.com/PraiseZhu/ai-workspace/issues/2380';
    const uParentNoCharter = 'https://github.com/PraiseZhu/ai-workspace/issues/2371';
    const uChildOwnCharter = 'https://github.com/PraiseZhu/ai-workspace/issues/2381';

    const emptyRes = () => ({
      closedByPullRequestsReferences: { nodes: [] },
      timelineItems: { nodes: [] },
      comments: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: [] },
    });

    const boardItems = [
      mkBoardNode({ id: 'PVTI_236', url: uCharterBot, title: '独立 issue（praisebuild 章程）', status: 'Todo' }),
      mkBoardNode({ id: 'PVTI_2361', url: uCharterUser, title: '独立 issue（本人章程）', status: 'Todo' }),
      mkBoardNode({ id: 'PVTI_2362', url: uCharterEarlier, title: '独立 issue（上一页章程）', status: 'Todo' }),
      mkBoardNode({ id: 'PVTI_2363', url: uCharterFake, title: '独立 issue（非授权/损坏章程）', status: 'Todo' }),
      mkBoardNode({ id: 'PVTI_82', url: uMergedTimeline, title: 'PR 已合并等上线后核（timeline）', status: 'Todo' }),
      mkBoardNode({ id: 'PVTI_820', url: uMergedClosing, title: 'PR 已合并（closing）', status: 'Todo' }),
      mkBoardNode({ id: 'PVTI_2382', url: uMentionedMergedPr, title: '仅被已合并 PR 顺带提及', status: 'Todo' }),
      mkBoardNode({ id: 'PVTI_821', url: uClosedPrOnly, title: '仅关了未合 PR', status: 'Todo' }),
      mkBoardNode({ id: 'PVTI_2364', url: uAccBoard, title: '验收列已有待上线后核', status: 'Todo', acceptance: '待上线后核' }),
      mkBoardNode({ id: 'PVTI_2365', url: uAccComment, title: 'BUILD 验收评论待手测', status: 'Todo' }),
      mkBoardNode({ id: 'PVTI_2366', url: uNoneTodo, title: '纯未开工 issue', status: 'Todo' }),
      mkBoardNode({ id: 'PVTI_2367', url: uKeepInProgress, title: '手动 In Progress 无迹象', status: 'In Progress' }),
      mkBoardNode({ id: 'PVTI_237', url: uParentWithCharter, title: '[总] 已有章程总 issue', status: 'Todo', kind: '总issue' }),
      mkBoardNode({ id: 'PVTI_238', url: uChildNoSign, title: '[子1/1] 未派出子 issue', status: 'Todo', kind: '子issue' }),
      mkBoardNode({ id: 'PVTI_2370', url: uParentWithClosedChild, title: '[总] 含已关闭子 issue 总项', status: 'Todo', kind: '总issue' }),
      mkBoardNode({ id: 'PVTI_2380', url: uChildClosed, title: '[子1/1] 已关闭子 issue', state: 'CLOSED', status: 'Todo', kind: '子issue' }),
      mkBoardNode({ id: 'PVTI_2371', url: uParentNoCharter, title: '[总] 仅子有章程总 issue', status: 'Todo', kind: '总issue' }),
      mkBoardNode({ id: 'PVTI_2381', url: uChildOwnCharter, title: '[子1/1] 自己有章程的子 issue', status: 'Todo', kind: '子issue' }),
    ];

    const authorSearchItems = [
      mkSearchItem({ url: uCharterBot, title: '独立 issue（praisebuild 章程）' }),
      mkSearchItem({ url: uCharterUser, title: '独立 issue（本人章程）' }),
      mkSearchItem({ url: uCharterEarlier, title: '独立 issue（上一页章程）' }),
      mkSearchItem({ url: uCharterFake, title: '独立 issue（非授权/损坏章程）' }),
      mkSearchItem({ url: uMergedTimeline, title: 'PR 已合并等上线后核（timeline）' }),
      mkSearchItem({ url: uMergedClosing, title: 'PR 已合并（closing）' }),
      mkSearchItem({ url: uMentionedMergedPr, title: '仅被已合并 PR 顺带提及' }),
      mkSearchItem({ url: uClosedPrOnly, title: '仅关了未合 PR' }),
      mkSearchItem({ url: uAccBoard, title: '验收列已有待上线后核' }),
      mkSearchItem({ url: uAccComment, title: 'BUILD 验收评论待手测' }),
      mkSearchItem({ url: uNoneTodo, title: '纯未开工 issue' }),
      mkSearchItem({ url: uKeepInProgress, title: '手动 In Progress 无迹象' }),
      mkSearchItem({ url: uParentWithCharter, title: '[总] 已有章程总 issue' }),
      mkSearchItem({ url: uChildNoSign, title: '[子1/1] 未派出子 issue', parentUrl: uParentWithCharter }),
      mkSearchItem({ url: uParentWithClosedChild, title: '[总] 含已关闭子 issue 总项' }),
      mkSearchItem({ url: uChildClosed, title: '[子1/1] 已关闭子 issue', state: 'closed', parentUrl: uParentWithClosedChild }),
      mkSearchItem({ url: uParentNoCharter, title: '[总] 仅子有章程总 issue' }),
      mkSearchItem({ url: uChildOwnCharter, title: '[子1/1] 自己有章程的子 issue', parentUrl: uParentNoCharter }),
    ];

    const batchResourceMap = {
      [uCharterBot]: {
        closedByPullRequestsReferences: { nodes: [] },
        timelineItems: { nodes: [] },
        comments: {
          pageInfo: { hasPreviousPage: false, startCursor: null },
          nodes: [{
            createdAt: '2026-12-15T10:00:00Z',
            author: { __typename: 'Bot', login: 'praisebuild' },
            body: validCharterBody('direct'),
          }],
        },
      },
      [uCharterUser]: {
        closedByPullRequestsReferences: { nodes: [] },
        timelineItems: { nodes: [] },
        comments: {
          pageInfo: { hasPreviousPage: false, startCursor: null },
          nodes: [{
            createdAt: '2026-12-15T10:00:00Z',
            author: { __typename: 'User', login: 'PraiseZhu' },
            body: validCharterBody('lead'),
          }],
        },
      },
      [uCharterEarlier]: {
        closedByPullRequestsReferences: { nodes: [] },
        timelineItems: { nodes: [] },
        comments: {
          pageInfo: { hasPreviousPage: true, startCursor: 'CUR_CHARTER_1' },
          nodes: [{
            createdAt: '2026-12-15T11:00:00Z',
            author: { __typename: 'User', login: 'PraiseZhu' },
            body: '后续讨论',
          }],
        },
      },
      [uCharterFake]: {
        closedByPullRequestsReferences: { nodes: [] },
        timelineItems: { nodes: [] },
        comments: {
          pageInfo: { hasPreviousPage: false, startCursor: null },
          nodes: [
            {
              createdAt: '2026-12-15T10:00:00Z',
              author: { __typename: 'User', login: 'stranger' },
              body: validCharterBody('direct'),
            },
            {
              createdAt: '2026-12-15T10:05:00Z',
              author: { __typename: 'User', login: 'praisebuild' },
              body: validCharterBody('direct'),
            },
            {
              createdAt: '2026-12-15T10:10:00Z',
              author: { __typename: 'Bot', login: 'praisebuild' },
              body: '<!-- approve-exec:charter v1 {"schema":"broken"} -->',
            },
          ],
        },
      },
      [uMergedTimeline]: {
        closedByPullRequestsReferences: { nodes: [] },
        timelineItems: {
          nodes: [{
            source: {
              number: 83,
              state: 'MERGED',
              isDraft: false,
              url: 'https://github.com/PraiseZhu/praise-merge/pull/83',
              body: '任务 issue：PraiseZhu/praise-merge#82\n\n## 改了什么\n告警去重',
              repository: { nameWithOwner: 'PraiseZhu/praise-merge' },
            },
          }],
        },
        comments: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: [] },
      },
      [uMergedClosing]: {
        closedByPullRequestsReferences: {
          nodes: [{
            number: 830,
            state: 'MERGED',
            isDraft: false,
            url: 'https://github.com/PraiseZhu/praise-merge/pull/830',
            repository: { nameWithOwner: 'PraiseZhu/praise-merge' },
          }],
        },
        timelineItems: { nodes: [] },
        comments: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: [] },
      },
      [uMentionedMergedPr]: {
        closedByPullRequestsReferences: { nodes: [] },
        timelineItems: {
          nodes: [
            {
              source: {
                number: 235,
                state: 'MERGED',
                isDraft: false,
                url: 'https://github.com/PraiseZhu/ai-workspace/pull/235',
                body: '任务 issue：PraiseZhu/ai-workspace#234\n\n## 范围对照\n- 明确不包含：PraiseZhu/ai-workspace#2382',
                repository: { nameWithOwner: 'PraiseZhu/ai-workspace' },
              },
            },
            {
              source: {
                number: 99,
                state: 'MERGED',
                isDraft: false,
                url: 'https://github.com/PraiseZhu/other-repo/pull/99',
                body: 'Closes #2382\n<!--\n任务 issue：PraiseZhu/ai-workspace#2382\n-->',
                repository: { nameWithOwner: 'PraiseZhu/other-repo' },
              },
            },
          ],
        },
        comments: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: [] },
      },
      [uClosedPrOnly]: {
        closedByPullRequestsReferences: { nodes: [] },
        timelineItems: {
          nodes: [{
            source: {
              number: 831,
              state: 'CLOSED',
              isDraft: false,
              url: 'https://github.com/PraiseZhu/praise-merge/pull/831',
              body: '任务 issue：PraiseZhu/praise-merge#821',
              repository: { nameWithOwner: 'PraiseZhu/praise-merge' },
            },
          }],
        },
        comments: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: [] },
      },
      [uAccBoard]: emptyRes(),
      [uAccComment]: {
        closedByPullRequestsReferences: { nodes: [] },
        timelineItems: { nodes: [] },
        comments: {
          pageInfo: { hasPreviousPage: false, startCursor: null },
          nodes: [{
            createdAt: '2026-12-15T10:00:00Z',
            author: { __typename: 'Bot', login: 'praisebuild' },
            body: '[BUILD] 总 issue 验收 · 第 1 次：待人工手测\n请确认',
          }],
        },
      },
      [uNoneTodo]: emptyRes(),
      [uKeepInProgress]: emptyRes(),
      [uParentWithCharter]: {
        closedByPullRequestsReferences: { nodes: [] },
        timelineItems: { nodes: [] },
        comments: {
          pageInfo: { hasPreviousPage: false, startCursor: null },
          nodes: [{
            createdAt: '2026-12-15T10:00:00Z',
            author: { __typename: 'Bot', login: 'praisebuild' },
            body: validCharterBody('lead'),
          }],
        },
      },
      [uChildNoSign]: emptyRes(),
      [uParentWithClosedChild]: emptyRes(),
      [uChildClosed]: emptyRes(),
      [uParentNoCharter]: emptyRes(),
      [uChildOwnCharter]: {
        closedByPullRequestsReferences: { nodes: [] },
        timelineItems: { nodes: [] },
        comments: {
          pageInfo: { hasPreviousPage: false, startCursor: null },
          nodes: [{
            createdAt: '2026-12-15T10:00:00Z',
            author: { __typename: 'Bot', login: 'praisebuild' },
            body: validCharterBody('direct'),
          }],
        },
      },
    };

    const { boardClient, triageClient } = makeSplitFakeClients({
      boardItems,
      authorSearchItems,
      batchResourceMap,
      earlierCommentsByUrl: {
        [uCharterEarlier]: {
          pageInfo: { hasPreviousPage: false, startCursor: null },
          nodes: [{
            createdAt: '2026-12-14T10:00:00Z',
            author: { __typename: 'Bot', login: 'praisebuild' },
            body: validCharterBody('direct'),
          }],
        },
      },
    });

    const report = syncBoard({ boardClient, triageClient, dryRun: false, now, stateDir: dir, handoffRepos: [] });
    assert.deepEqual(report.errors, []);

    const statusOf = (u) => boardClient.itemsState.get(u)?.status?.name;
    assert.equal(statusOf(uCharterBot), 'In Progress', '有 praisebuild 章程的独立 issue 应推到 In Progress');
    assert.equal(statusOf(uCharterUser), 'In Progress', '有本人章程的独立 issue 应推到 In Progress');
    assert.equal(statusOf(uCharterEarlier), 'In Progress', '上一页评论有章程的 issue 应推到 In Progress');
    assert.equal(statusOf(uCharterFake), 'Todo', '非授权作者或非法章程不得推到 In Progress');
    assert.equal(statusOf(uMergedTimeline), 'In Progress', 'timeline 声明任务 issue 的已合并 PR 应推到 In Progress');
    assert.equal(statusOf(uMergedClosing), 'In Progress', 'closing 关联已合并 PR 应推到 In Progress');
    assert.equal(statusOf(uMentionedMergedPr), 'Todo', '仅被已合并 PR 顺带提及或跨仓同号 Closes 的 issue 应保持 Todo');
    assert.equal(statusOf(uClosedPrOnly), 'Todo', '只有关了未合 PR 应保持 Todo');
    assert.equal(statusOf(uAccBoard), 'In Progress', '「验收」列已有「待上线后核」应推到 In Progress');
    assert.equal(statusOf(uAccComment), 'In Progress', 'BUILD 验收评论「待手测」应推到 In Progress');
    assert.equal(statusOf(uNoneTodo), 'Todo', '无任何推进迹象应保持 Todo');
    assert.equal(statusOf(uKeepInProgress), 'In Progress', '已是 In Progress 的不降回 Todo');
    assert.equal(statusOf(uParentWithCharter), 'In Progress', '有章程的总 issue（无已关闭子 issue）应推到 In Progress');
    assert.equal(statusOf(uChildNoSign), 'Todo', '子 issue 不因父 issue 有章程就推到 In Progress');
    assert.equal(statusOf(uParentWithClosedChild), 'In Progress', '含已关闭子 issue 的父 issue 应推到 In Progress');
    assert.equal(statusOf(uChildClosed), 'Done', '已关闭 issue 照旧推到 Done');
    assert.equal(statusOf(uChildOwnCharter), 'In Progress', '子 issue 自己有章程时应推到 In Progress');
    assert.equal(statusOf(uParentNoCharter), 'In Progress', '子 issue 推进中时父 issue 应推到 In Progress');

    // 验证指纹：原本 Todo 的 issue 后续新增章程（即使 updated_at 未变），下一轮不被短路并推到 In Progress
    batchResourceMap[uNoneTodo].comments.nodes.push({
      createdAt: '2026-12-15T12:00:00Z',
      author: { __typename: 'Bot', login: 'praisebuild' },
      body: validCharterBody('direct'),
    });
    const report2 = syncBoard({ boardClient, triageClient, dryRun: false, now: now + 8 * 60 * 1000, stateDir: dir, handoffRepos: [] });
    assert.deepEqual(report2.errors, []);
    assert.equal(report2.skippedNoChange, false, '新增章程必须使指纹变化，不能跳过同步');
    assert.equal(statusOf(uNoneTodo), 'In Progress', '新增章程后应推进到 In Progress');

    // 验证指纹：已合并 timeline PR 事后补写「任务 issue」声明（PR 状态/号和 issue updated_at 均未变），下一轮不被短路并推到 In Progress
    batchResourceMap[uMentionedMergedPr].timelineItems.nodes[0].source.body =
      '任务 issue：PraiseZhu/ai-workspace#2382\n\n## 改了什么\n补齐归属声明';
    const report3 = syncBoard({ boardClient, triageClient, dryRun: false, now: now + 16 * 60 * 1000, stateDir: dir, handoffRepos: [] });
    assert.deepEqual(report3.errors, []);
    assert.equal(report3.skippedNoChange, false, '已合并 timeline PR 补声明任务归属必须使指纹变化，不能跳过同步');
    assert.equal(statusOf(uMentionedMergedPr), 'In Progress', '已合并 timeline PR 补声明任务归属后应推进到 In Progress');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#544 SC1: 父单在三个已删旧仓里不发起读取，当作已关闭且照常写看板（大小写不敏感，开着的单不误归档）', () => {
  assert.deepEqual([...DELETED_REPOS], [
    'PraiseZhu/project-skills',
    'PraiseZhu/lethe',
    'PraiseZhu/praise-merge',
  ]);
  assert.equal(isDeletedRepo('praisezhu/PROJECT-SKILLS'), true);
  assert.equal(isDeletedRepo('PRAISEZHU', 'Lethe'), true);
  assert.equal(isDeletedRepo('PraiseZhu', 'praise-merge'), true);
  assert.equal(isDeletedRepo('PraiseZhu/ai-workspace'), false);

  const dir = makeTempDir();
  try {
    const now = Date.parse('2026-12-24T03:00:00Z');
    const uClosed1 = 'https://github.com/PraiseZhu/ai-workspace/issues/83';
    const uClosed2 = 'https://github.com/PraiseZhu/ai-workspace/issues/154';
    const uClosed3 = 'https://github.com/PraiseZhu/ai-workspace/issues/210';
    const uOpenChild = 'https://github.com/PraiseZhu/ai-workspace/issues/540';
    const uNewOpen = 'https://github.com/PraiseZhu/ai-workspace/issues/542';

    const emptyRes = () => ({
      closedByPullRequestsReferences: { nodes: [] },
      timelineItems: { nodes: [] },
      comments: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: [] },
    });

    const requestedUrls = [];
    const { boardClient, triageClient } = makeSplitFakeClients({
      boardItems: [
        {
          id: 'PVTI_540',
          content: {
            url: uOpenChild,
            title: '仍开着的旧子单',
            state: 'OPEN',
            createdAt: '2026-12-20T00:00:00Z',
            updatedAt: '2026-12-24T02:00:00Z',
            author: { login: 'PraiseZhu' },
            assignees: { nodes: [] },
            labels: { nodes: [] },
          },
          kind: { name: '子issue' },
          status: { name: 'Todo' },
          group: { optionId: 'grp-praise', name: 'Praise Issue' },
          prs: { text: '' },
          priority: { name: 'P2' },
          acceptance: null,
          verdict: { text: '' },
        },
      ],
      authorSearchItems: [
        {
          html_url: uClosed1,
          state: 'closed',
          title: '老单1',
          body: '优先级：P2',
          parent_issue_url: 'https://api.github.com/repos/PraiseZhu/project-skills/issues/92',
          assignees: [],
          updated_at: '2026-12-20T00:00:00Z',
          user: { login: 'PraiseZhu' },
        },
        {
          html_url: uClosed2,
          state: 'closed',
          title: '老单2（大小写不同）',
          body: '优先级：P2',
          parent_issue_url: 'https://api.github.com/repos/praisezhu/LETHE/issues/12',
          assignees: [],
          updated_at: '2026-12-20T00:00:00Z',
          user: { login: 'PraiseZhu' },
        },
        {
          html_url: uClosed3,
          state: 'closed',
          title: '老单3（大小写不同）',
          body: '优先级：P2',
          parent_issue_url: 'https://api.github.com/repos/PRAISEZHU/Praise-Merge/issues/38',
          assignees: [],
          updated_at: '2026-12-20T00:00:00Z',
          user: { login: 'PraiseZhu' },
        },
        {
          html_url: uOpenChild,
          state: 'open',
          title: '仍开着的旧子单',
          body: '优先级：P2',
          parent_issue_url: 'https://api.github.com/repos/praisezhu/Project-Skills/issues/190',
          assignees: [],
          updated_at: '2026-12-24T02:00:00Z',
          user: { login: 'PraiseZhu' },
        },
        {
          html_url: uNewOpen,
          state: 'open',
          title: '新单 #542',
          body: '优先级：P1',
          parent_issue_url: null,
          assignees: [],
          updated_at: '2026-12-24T02:40:00Z',
          user: { login: 'PraiseZhu' },
        },
      ],
      batchResourceMap: {
        [uOpenChild]: emptyRes(),
        [uNewOpen]: emptyRes(),
      },
    });

    const origGhJson = triageClient.ghJson.bind(triageClient);
    triageClient.ghJson = (args, opts) => {
      if (args[0] === 'api' && typeof args[1] === 'string' && args[1].startsWith('repos/')) {
        requestedUrls.push(args[1]);
        if (/repos\/praisezhu\/(project-skills|lethe|praise-merge)\//i.test(args[1])) {
          throw new Error(`不应读取已删仓父单：${args[1]}`);
        }
      }
      return origGhJson(args, opts);
    };

    const report = syncBoard({
      boardClient,
      triageClient,
      dryRun: false,
      now,
      stateDir: dir,
      handoffRepos: [],
    });

    assert.deepEqual(report.errors, [], '已删仓父单不得引起错误或读不全');
    assert.deepEqual(requestedUrls, [], '不得向三个已删仓发起任何 REST 读取');
    assert.ok(report.added.includes('PraiseZhu/ai-workspace/issues/542'), '本轮应照常将新单写入看板');
    assert.deepEqual(report.archived, [], '开着的旧子单不得被误归档');
    assert.ok(boardClient.itemsState.has(uOpenChild), '开着的旧子单必须留在看板上');
    assert.ok(boardClient.itemsState.has(uNewOpen), '新单 #542 必须出现在看板上');
    assert.equal(boardClient.itemsState.has(uClosed1), false, '已删仓父单当作已关闭，已关闭老单不上看板');
    assert.equal(boardClient.itemsState.has(uClosed2), false, '大小写不同同样当作已关闭');
    assert.equal(boardClient.itemsState.has(uClosed3), false, '大小写不同同样当作已关闭');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#544 SC2: 父单在名单以外的仓返回 404 时，仍记为读不全，整轮不写看板、不归档', () => {
  const dir = makeTempDir();
  try {
    const now = Date.parse('2026-12-24T03:00:00Z');
    const uClosedWithUnknownParent = 'https://github.com/PraiseZhu/ai-workspace/issues/300';
    const uNewOpen = 'https://github.com/PraiseZhu/ai-workspace/issues/542';
    const uOldArchivedCandidate = 'https://github.com/PraiseZhu/ai-workspace/issues/10';

    const { boardClient, triageClient } = makeSplitFakeClients({
      boardItems: [
        {
          id: 'PVTI_OLD',
          content: {
            url: uOldArchivedCandidate,
            title: '30 天前已关闭条目',
            state: 'CLOSED',
            createdAt: '2026-10-01T00:00:00Z',
            updatedAt: '2026-10-02T00:00:00Z',
            author: { login: 'PraiseZhu' },
            assignees: { nodes: [] },
            labels: { nodes: [] },
          },
          kind: null,
          status: { name: 'Done' },
          group: { optionId: 'grp-praise', name: 'Praise Issue' },
          prs: { text: '' },
          priority: { name: 'P2' },
          acceptance: null,
          verdict: { text: '' },
        },
      ],
      authorSearchItems: [
        {
          html_url: uClosedWithUnknownParent,
          state: 'closed',
          title: '父单在名单外仓的旧单',
          body: '优先级：P2',
          parent_issue_url: 'https://api.github.com/repos/PraiseZhu/not-in-deleted-list/issues/1',
          assignees: [],
          updated_at: '2026-12-20T00:00:00Z',
          user: { login: 'PraiseZhu' },
        },
        {
          html_url: uNewOpen,
          state: 'open',
          title: '新单 #542',
          body: '优先级：P1',
          parent_issue_url: null,
          assignees: [],
          updated_at: '2026-12-24T02:40:00Z',
          user: { login: 'PraiseZhu' },
        },
      ],
    });

    const origGhJson = triageClient.ghJson.bind(triageClient);
    triageClient.ghJson = (args, opts) => {
      if (args[0] === 'api' && args[1] === 'repos/PraiseZhu/not-in-deleted-list/issues/1') {
        throw new Error('Command failed: gh api repos/PraiseZhu/not-in-deleted-list/issues/1\ngh: Not Found (HTTP 404)');
      }
      return origGhJson(args, opts);
    };

    const report = syncBoard({
      boardClient,
      triageClient,
      dryRun: false,
      now,
      stateDir: dir,
      handoffRepos: [],
    });

    assert.ok(report.errors.length >= 1, '名单外仓的 404 必须记入 errors');
    assert.match(report.errors[0], /HTTP 404/);
    assert.deepEqual(report.added, [], '读不全时整轮不得新增看板条目');
    assert.deepEqual(report.archived, [], '读不全时整轮不得归档任何条目');
    assert.equal(boardClient.mutations.length, 0, '读不全时看板写操作必须为 0');
    assert.ok(boardClient.itemsState.has(uOldArchivedCandidate), '原看板条目必须保留未归档');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#544 SC3: 连续失败 1 轮不提醒、第 2 轮提醒 1 次、第 3 轮不再提醒；成功后清零再失败 2 轮重提醒；脚本抛错计入；无回执下一轮重试', async () => {
  assert.equal(FAILURE_ALERT_THRESHOLD, 2);
  const dir = makeTempDir();
  try {
    const t0 = Date.parse('2026-12-24T02:40:00Z'); // 10:40:00 Asia/Shanghai
    const sent = [];
    const dispatchOk = async (message, callId) => {
      sent.push({ message, callId });
      return { ok: true, wake_kind: 'queued' };
    };

    // 第 1 轮失败（syncBoard 返回 errors）：不提醒
    const r1 = await runBoardSync({
      syncFn: () => ({ errors: ['PraiseZhu/ai-workspace/issues/83: HTTP 404'], active: 1, kept: 0 }),
      stateDir: dir,
      dryRun: false,
      now: t0,
      targetSessionId: 'build-session',
      dispatch: dispatchOk,
    });
    assert.equal(r1.ok, false);
    assert.equal(r1.failureState.consecutiveFailures, 1);
    assert.equal(r1.failureState.alertedAt, null);
    assert.equal(sent.length, 0, '连续失败第 1 轮不得提醒');

    // 第 2 轮失败（不同错误信息）：提醒 1 次，消息写明开始时间、连续轮数和第一条错误
    const r2 = await runBoardSync({
      syncFn: () => ({ errors: ['second round error'], active: 1, kept: 0 }),
      stateDir: dir,
      dryRun: false,
      now: t0 + 10 * 60 * 1000,
      targetSessionId: 'build-session',
      dispatch: dispatchOk,
    });
    assert.equal(r2.ok, false);
    assert.equal(r2.failureState.consecutiveFailures, 2);
    assert.equal(r2.alert.sent, true);
    assert.ok(r2.failureState.alertedAt, '拿到送达回执后应记录 alertedAt');
    assert.equal(sent.length, 1, '连续失败第 2 轮必须提醒 1 次');
    assert.match(sent[0].message, /2026-12-24 10:40:00 \(Asia\/Shanghai\)/);
    assert.match(sent[0].message, /连续失败[：:]?\s*2\s*轮/);
    assert.match(sent[0].message, /PraiseZhu\/ai-workspace\/issues\/83: HTTP 404/);

    // 第 3 轮继续失败：同一次故障不再重复提醒
    const r3 = await runBoardSync({
      syncFn: () => ({ errors: ['third round error'], active: 1, kept: 0 }),
      stateDir: dir,
      dryRun: false,
      now: t0 + 20 * 60 * 1000,
      targetSessionId: 'build-session',
      dispatch: dispatchOk,
    });
    assert.equal(r3.ok, false);
    assert.equal(r3.failureState.consecutiveFailures, 3);
    assert.equal(r3.alert.sent, false);
    assert.equal(r3.alert.skippedReason, 'already_alerted');
    assert.equal(sent.length, 1, '第 3 轮起同一次故障不得再提醒');

    // 第 4 轮成功：清零计数与已提醒状态
    const r4 = await runBoardSync({
      syncFn: () => ({ errors: [], active: 10, kept: 5 }),
      stateDir: dir,
      dryRun: false,
      now: t0 + 30 * 60 * 1000,
      targetSessionId: 'build-session',
      dispatch: dispatchOk,
    });
    assert.equal(r4.ok, true);
    assert.equal(r4.failureState.consecutiveFailures, 0);
    assert.equal(r4.failureState.alertedAt, null);
    const savedClean = JSON.parse(readFileSync(join(dir, FAILURE_STATE_FILE_NAME), 'utf8'));
    assert.equal(savedClean.consecutiveFailures, 0);
    assert.equal(savedClean.firstFailedAt, null);
    assert.equal(savedClean.alertedAt, null);

    // 第 5、6 轮脚本抛错退出（AppTokenError / 异常）：同样计入，第 2 轮重新提醒
    const r5 = await runBoardSync({
      syncFn: () => { throw new Error('PraiseTriage token expired'); },
      stateDir: dir,
      dryRun: false,
      now: t0 + 40 * 60 * 1000,
      targetSessionId: 'build-session',
      dispatch: dispatchOk,
    });
    assert.equal(r5.ok, false);
    assert.equal(r5.threw, true);
    assert.equal(r5.failureState.consecutiveFailures, 1);
    assert.equal(sent.length, 1, '清零后再次第 1 轮抛错不提醒');

    const r6 = await runBoardSync({
      syncFn: () => { throw new Error('second throw'); },
      stateDir: dir,
      dryRun: false,
      now: t0 + 50 * 60 * 1000,
      targetSessionId: 'build-session',
      dispatch: dispatchOk,
    });
    assert.equal(r6.ok, false);
    assert.equal(r6.threw, true);
    assert.equal(r6.failureState.consecutiveFailures, 2);
    assert.equal(r6.alert.sent, true);
    assert.equal(sent.length, 2, '清零后再连续失败 2 轮必须重新提醒');
    assert.match(sent[1].message, /2026-12-24 11:20:00 \(Asia\/Shanghai\)/);
    assert.match(sent[1].message, /PraiseTriage token expired/);

    // 没拿到送达回执：不算已提醒，下一轮重试，且不影响同步结果
    const retryDir = makeTempDir();
    try {
      const retryCalls = [];
      let mode = 'false_receipt';
      const dispatchFlaky = async (message, callId) => {
        retryCalls.push({ message, callId, mode });
        if (mode === 'false_receipt') return { ok: false, errorCode: 'HOST_NOT_READY' };
        if (mode === 'empty_receipt') return {};
        if (mode === 'throw') throw new Error('transport closed');
        return { target_session_id: 'build-session', wake_kind: 'queued' };
      };

      await runBoardSync({
        syncFn: () => ({ errors: ['first failure msg'], active: 0, kept: 0 }),
        stateDir: retryDir,
        dryRun: false,
        now: t0,
        targetSessionId: 'build-session',
        dispatch: dispatchFlaky,
      });

      const f2 = await runBoardSync({
        syncFn: () => ({ errors: ['second failure msg'], active: 0, kept: 0 }),
        stateDir: retryDir,
        dryRun: false,
        now: t0 + 10 * 60 * 1000,
        targetSessionId: 'build-session',
        dispatch: dispatchFlaky,
      });
      assert.equal(f2.ok, false);
      assert.equal(f2.alert.sent, false, 'ok: false 回执不得算已提醒');
      assert.equal(f2.failureState.alertedAt, null);

      mode = 'empty_receipt';
      const f3 = await runBoardSync({
        syncFn: () => ({ errors: ['third failure msg'], active: 0, kept: 0 }),
        stateDir: retryDir,
        dryRun: false,
        now: t0 + 20 * 60 * 1000,
        targetSessionId: 'build-session',
        dispatch: dispatchFlaky,
      });
      assert.equal(f3.alert.sent, false, '空回执不得算已提醒');
      assert.equal(f3.failureState.alertedAt, null);

      mode = 'throw';
      const f4 = await runBoardSync({
        syncFn: () => ({ errors: ['fourth failure msg'], active: 0, kept: 0 }),
        stateDir: retryDir,
        dryRun: false,
        now: t0 + 30 * 60 * 1000,
        targetSessionId: 'build-session',
        dispatch: dispatchFlaky,
      });
      assert.equal(f4.alert.sent, false, '派发抛错不得算已提醒');
      assert.equal(f4.failureState.alertedAt, null);

      mode = 'deliver';
      const f5 = await runBoardSync({
        syncFn: () => ({ errors: ['fifth failure msg'], active: 0, kept: 0 }),
        stateDir: retryDir,
        dryRun: false,
        now: t0 + 40 * 60 * 1000,
        targetSessionId: 'build-session',
        dispatch: dispatchFlaky,
      });
      assert.equal(f5.alert.sent, true, '拿到送达回执后应标记已提醒');
      assert.ok(f5.failureState.alertedAt);
      assert.equal(retryCalls.length, 4);
      assert.match(retryCalls[3].message, /连续失败[：:]?\s*5\s*轮/);
      assert.match(retryCalls[3].message, /first failure msg/);

      // 已提醒后第 6 轮不再重试
      const f6 = await runBoardSync({
        syncFn: () => ({ errors: ['sixth failure msg'], active: 0, kept: 0 }),
        stateDir: retryDir,
        dryRun: false,
        now: t0 + 50 * 60 * 1000,
        targetSessionId: 'build-session',
        dispatch: dispatchFlaky,
      });
      assert.equal(f6.alert.skippedReason, 'already_alerted');
      assert.equal(retryCalls.length, 4);

      // dryRun 不写状态也不发提醒
      const dryDir = makeTempDir();
      try {
        let dryDispatches = 0;
        const d1 = await recordSyncOutcomeAndAlert({
          ok: false,
          firstError: 'err',
          stateDir: dryDir,
          dryRun: true,
          now: t0,
          threshold: 1,
          dispatch: async () => { dryDispatches += 1; return { ok: true }; },
        });
        assert.equal(d1.alert.skippedReason, 'dry_run');
        assert.equal(dryDispatches, 0);
        assert.equal(existsSync(join(dryDir, FAILURE_STATE_FILE_NAME)), false);
      } finally {
        rmSync(dryDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(retryDir, { recursive: true, force: true });
    }

    // 坏掉的连续失败状态文件不影响成功同步，并自动清零修复
    writeFileSync(join(dir, FAILURE_STATE_FILE_NAME), '{corrupted-json');
    const rHeal = await runBoardSync({
      syncFn: () => ({ errors: [], active: 1, kept: 1 }),
      stateDir: dir,
      dryRun: false,
      now: t0 + 60 * 60 * 1000,
      targetSessionId: 'build-session',
      dispatch: dispatchOk,
    });
    assert.equal(rHeal.ok, true);
    assert.equal(JSON.parse(readFileSync(join(dir, FAILURE_STATE_FILE_NAME), 'utf8')).consecutiveFailures, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#544 SC3 CLI --cindy-script: 协议收发、参数解析与脚本报错退出连续 2 轮发 sessions.dispatch', async () => {
  // 单元测试 parseCliArgs、isDeliveredReceipt、dispatchViaProtocol 与 formatFailureAlertMessage
  const parsed = parseCliArgs(['--dry-run', '--cindy-script', '--target-session', 'dev::sess', '--state-dir', '/tmp/x', '--now', '2026-12-24T02:40:00Z']);
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.cindyScript, true);
  assert.equal(parsed.targetSessionId, 'dev::sess');
  assert.equal(parsed.stateDir, '/tmp/x');
  assert.equal(parsed.nowMs, Date.parse('2026-12-24T02:40:00Z'));
  assert.throws(() => parseCliArgs(['--unknown-flag']), /未知参数/);

  assert.equal(isDeliveredReceipt({ ok: true }), true);
  assert.equal(isDeliveredReceipt({ ok: false }), false);
  assert.equal(isDeliveredReceipt({}), false);
  assert.equal(isDeliveredReceipt({ target_session_id: 's1', wake_kind: 'queued' }, 's1'), true);
  assert.equal(isDeliveredReceipt({ target_session_id: 's2', wake_kind: 'queued' }, 's1'), false);

  const written = [];
  const replies = [
    JSON.stringify({ protocol: 'cindy-script/1', type: 'call_result', id: 'c1', ok: true, result: { ok: true, wake_kind: 'queued' } }),
  ];
  let idx = 0;
  const fakeInput = { next: async () => (idx < replies.length ? { done: false, value: replies[idx++] } : { done: true, value: undefined }) };
  const receipt = await dispatchViaProtocol({
    targetSessionId: 'build-sess',
    message: formatFailureAlertMessage({ firstFailedAt: '2026-12-24T02:40:00Z', consecutiveFailures: 2, firstError: 'boom' }),
    callId: 'c1',
    input: fakeInput,
    write: (frame) => written.push(frame),
  });
  assert.equal(receipt.ok, true);
  assert.equal(written.length, 1);
  assert.equal(written[0].method, 'sessions.dispatch');
  assert.equal(written[0].params.target_session_id, 'build-sess');

  // 真实子进程 --cindy-script：通过假 agent-secret 触发 AppTokenError 抛错退出，验证第 1 轮不发、第 2 轮发、第 3 轮不再发
  const stateDir = makeTempDir();
  const fakeBin = makeTempDir();
  const emptyCache = makeTempDir();
  try {
    const fakeAgentSecret = join(fakeBin, 'agent-secret');
    const fakeSsh = join(fakeBin, 'ssh');
    writeFileSync(fakeAgentSecret, '#!/bin/sh\nexit 2\n');
    writeFileSync(fakeSsh, '#!/bin/sh\necho "ssh disabled in test" >&2\nexit 255\n');
    chmodSync(fakeAgentSecret, 0o755);
    chmodSync(fakeSsh, 0o755);

    const runCli = (nowIso, stdinLines) => spawnSync(
      process.execPath,
      [BOARD_SYNC_SCRIPT, '--cindy-script', '--state-dir', stateDir, '--target-session', 'dev::build', '--now', nowIso],
      {
        encoding: 'utf8',
        input: `${stdinLines.join('\n')}\n`,
        env: {
          ...process.env,
          PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
          APPROVE_EXEC_STATE_DIR: emptyCache,
        },
      },
    );

    const startLine = JSON.stringify({ protocol: 'cindy-script/1', type: 'start', context: {} });

    // 第 1 轮脚本抛错退出：退出码非 0，不发 sessions.dispatch
    const c1 = runCli('2026-12-24T02:40:00Z', [startLine]);
    assert.notEqual(c1.status, 0);
    assert.equal(c1.stdout.trim(), '', '第 1 轮失败不得发 sessions.dispatch');
    assert.equal(JSON.parse(readFileSync(join(stateDir, FAILURE_STATE_FILE_NAME), 'utf8')).consecutiveFailures, 1);

    // 第 2 轮脚本抛错退出且宿主返回失败回执：发出 sessions.dispatch，但状态不标记 alertedAt
    const failReply = JSON.stringify({
      protocol: 'cindy-script/1',
      type: 'call_result',
      id: 'board-sync-failure-alert',
      ok: true,
      result: { ok: false, errorCode: 'HOST_NOT_READY' },
    });
    const c2 = runCli('2026-12-24T02:50:00Z', [startLine, failReply]);
    assert.notEqual(c2.status, 0);
    const frame2 = JSON.parse(c2.stdout.trim());
    assert.equal(frame2.method, 'sessions.dispatch');
    assert.equal(frame2.params.target_session_id, 'dev::build');
    assert.match(frame2.params.message, /2026-12-24 10:40:00 \(Asia\/Shanghai\)/);
    assert.match(frame2.params.message, /连续失败[：:]?\s*2\s*轮/);
    assert.equal(JSON.parse(readFileSync(join(stateDir, FAILURE_STATE_FILE_NAME), 'utf8')).alertedAt, null, '失败回执不得标记已提醒');

    // 第 3 轮脚本抛错退出且宿主返回成功回执：重试成功，标记 alertedAt
    const okReply = JSON.stringify({
      protocol: 'cindy-script/1',
      type: 'call_result',
      id: 'board-sync-failure-alert',
      ok: true,
      result: { ok: true, wake_kind: 'queued' },
    });
    const c3 = runCli('2026-12-24T03:00:00Z', [startLine, okReply]);
    assert.notEqual(c3.status, 0);
    const frame3 = JSON.parse(c3.stdout.trim());
    assert.equal(frame3.method, 'sessions.dispatch');
    assert.match(frame3.params.message, /连续失败[：:]?\s*3\s*轮/);
    assert.ok(JSON.parse(readFileSync(join(stateDir, FAILURE_STATE_FILE_NAME), 'utf8')).alertedAt);

    // 第 4 轮继续抛错：已提醒，不再发 sessions.dispatch
    const c4 = runCli('2026-12-24T03:10:00Z', [startLine]);
    assert.notEqual(c4.status, 0);
    assert.equal(c4.stdout.trim(), '', '已提醒后不得重复发 sessions.dispatch');
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(fakeBin, { recursive: true, force: true });
    rmSync(emptyCache, { recursive: true, force: true });
  }
});
