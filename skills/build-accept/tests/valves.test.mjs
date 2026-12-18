import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  M3_MAX_DEVICE_ID,
  M4_PRO_DEVICE_ID,
  VALVE_THRESHOLDS,
  checkBuildPendingAcceptValve,
  checkCodeOverlapValve,
  checkGithubRateLimitValve,
  checkMachineHeadroomValve,
  checkOpusQuotaValve,
  checkPraiseCloudSessionsValve,
  checkRepoMergeQueueValve,
  collectBuildPendingAccept,
  collectGithubRateLimit,
  collectMachineHeadroom,
  collectPraiseCloudSessions,
  collectRepoMergeQueue,
  computeOpusPoolRemaining,
  parseMacHeadroomOutput,
  parsePraiseCloudClaudeSessions,
  scopesOverlap,
  selectExecutionMachine,
} from '../scripts/lib/valves.mjs';

test('SC3: 阀门① 同一仓等着进 main 的非草稿 PR 5 开、6 关，采集排除草稿且出错 fail-closed', () => {
  assert.equal(VALVE_THRESHOLDS.repoMergeQueue.maxOpenNonDraftPrs, 5);

  const open5 = checkRepoMergeQueueValve({ ok: true, repo: 'xindong/cindy-mivo-plugin', openNonDraftToMainCount: 5 });
  assert.equal(open5.open, true);
  assert.equal(open5.scope, 'repo');

  const closed6 = checkRepoMergeQueueValve({ ok: true, repo: 'xindong/cindy-mivo-plugin', openNonDraftToMainCount: 6 });
  assert.equal(closed6.open, false);
  assert.equal(closed6.unknown, false);
  assert.match(closed6.reason, /6/);

  const ghMock = (args) => {
    assert.equal(args[1], 'repos/xindong/cindy-mivo-plugin/pulls?state=open&base=main&per_page=100&page=1');
    return [
      { number: 1, draft: false, user: { login: 'PraiseZhu' } },
      { number: 2, draft: true },
      { number: 3, draft: false, user: { login: 'PraiseZhu' } },
    ];
  };
  const snap = collectRepoMergeQueue(ghMock, 'xindong/cindy-mivo-plugin');
  assert.equal(snap.ok, true);
  assert.equal(snap.openNonDraftToMainCount, 2);

  const errSnap = collectRepoMergeQueue(() => { throw new Error('network boom'); }, 'xindong/cindy-mivo-plugin');
  assert.equal(errSnap.ok, false);
  const unknownVerdict = checkRepoMergeQueueValve(errSnap);
  assert.equal(unknownVerdict.open, false);
  assert.equal(unknownVerdict.unknown, true);
  assert.match(unknownVerdict.reason, /^repo_merge_queue_unknown/);
});

test('issue #344: 合并口只统计允许作者的非草稿 PR', () => {
  const gh = () => [
    { number: 1, draft: false, user: { login: 'PraiseZhu' } },
    { number: 2, draft: false, user: { login: 'teammate' } },
    { number: 3, draft: true, user: { login: 'PraiseZhu' } },
  ];
  const snap = collectRepoMergeQueue(gh, 'PraiseZhu/ai-workspace', {
    allowedAuthors: new Set(['PraiseZhu']),
  });
  assert.equal(snap.openNonDraftToMainCount, 1);
  assert.deepEqual(snap.prNumbers, [1]);
});

test('SC3: 阀门② praise-cloud Claude 会话 35 开、36 关，ps 解析按会话去重并排除 earlyoom', () => {
  assert.equal(VALVE_THRESHOLDS.praiseCloudSessions.maxSessions, 35);

  assert.equal(checkPraiseCloudSessionsValve({ ok: true, count: 35 }).open, true);
  const closed36 = checkPraiseCloudSessionsValve({ ok: true, count: 36 });
  assert.equal(closed36.open, false);
  assert.equal(closed36.unknown, false);
  assert.match(closed36.reason, /36/);

  const psOut = [
    '  PID USER     COMMAND',
    '  100 earlyoom /usr/bin/earlyoom --prefer (claude|node)',
    '  200 root     /home/cindy/.config/CindyGlobal/claude-code/2.1.341/claude --resume=root-ignored',
    '  301 cindy    /home/cindy/.config/CindyGlobal/claude-code/2.1.341/claude --model=claude-opus-5-5 --resume=sess-aaa',
    '  302 cindy    /home/cindy/.config/CindyGlobal/claude-code/2.1.341/claude --model=claude-opus-5-5 --resume=sess-aaa',
    '  303 cindy    /home/cindy/.config/CindyGlobal/claude-code/2.1.341/claude --session-id sess-bbb',
    '  304 cindy    /home/cindy/.config/CindyGlobal/claude-code/2.1.341/claude --print',
    '  305 cindy    grep claude-code',
  ].join('\n');
  const parsed = parsePraiseCloudClaudeSessions(psOut);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.count, 3);
  assert.deepEqual(parsed.sessions, ['pid:304', 'session:sess-aaa', 'session:sess-bbb']);

  const collected = collectPraiseCloudSessions({ exec: () => psOut });
  assert.equal(collected.ok, true);
  assert.equal(collected.count, 3);

  const failed = collectPraiseCloudSessions({ exec: () => { throw new Error('ssh refused'); } });
  const unknown = checkPraiseCloudSessionsValve(failed);
  assert.equal(unknown.open, false);
  assert.equal(unknown.unknown, true);
  assert.match(unknown.reason, /^praise_cloud_sessions_unknown/);
});

test('阀门③ Opus 订阅额度：加权计算、20% 边界、未启用不挡与采集失败 fail-closed', () => {
  const now = Date.parse('2026-12-11T12:00:00Z');
  const futureReset = Math.floor((now + 3600_000) / 1000);
  const pastReset = Math.floor((now - 60_000) / 1000);

  // Ultra(20x) 剩 46%，Max(5x) 剩 25% → (20*46 + 5*25)/25 = 41.8% ≥ 20%
  const pool = computeOpusPoolRemaining([
    {
      providerId: 'anthropic',
      status: 'connected',
      plan: { tier: 'max_20x' },
      windows: [
        { id: 'five_hour', usedPercent: 20, resetsAt: futureReset },
        { id: 'seven_day', usedPercent: 54, resetsAt: futureReset },
        { id: 'weekly:Fable', usedPercent: 99, resetsAt: futureReset },
      ],
    },
    {
      providerId: 'anthropic',
      status: 'connected',
      plan: { tier: 'max_5x' },
      windows: [
        { id: 'five_hour', usedPercent: 67, resetsAt: futureReset },
        { id: 'seven_day', usedPercent: 75, resetsAt: futureReset },
      ],
    },
  ], now);
  assert.equal(pool.ok, true);
  assert.equal(pool.remainingPercent, 41.8);

  // 窗口已过 resetsAt → 按已重置（0% used，100% remaining）计
  const resetPool = computeOpusPoolRemaining([
    {
      providerId: 'anthropic',
      status: 'connected',
      plan: { tier: 'max_20x' },
      windows: [{ id: 'five_hour', usedPercent: 95, resetsAt: pastReset }],
    },
  ], now);
  assert.equal(resetPool.ok, true);
  assert.equal(resetPool.remainingPercent, 100);

  assert.equal(checkOpusQuotaValve({ ok: true, remainingPercent: 20 }).open, true);
  assert.equal(checkOpusQuotaValve({ ok: true, remainingPercent: 19.9 }).open, false);

  const disabled = checkOpusQuotaValve({ enabled: false, reason: '无 usage.read' });
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.open, true);
  assert.match(disabled.reason, /opus_quota 未启用/);

  const unknown = checkOpusQuotaValve({ ok: false, error: 'rpc timeout' });
  assert.equal(unknown.open, false);
  assert.equal(unknown.unknown, true);
  assert.match(unknown.reason, /^opus_quota_unknown/);
});

test('issue #344: Opus 池跳过暂停和最近鉴权失败账号', () => {
  const now = Date.parse('2026-12-18T12:00:00Z');
  const pool = computeOpusPoolRemaining([
    { providerId: 'anthropic', status: 'paused', plan: { tier: 'max_20x' }, windows: [{ id: 'five_hour', usedPercent: 0 }] },
    { providerId: 'anthropic', status: 'connected', lastAuthFailureAt: new Date(now - 60_000).toISOString(), plan: { tier: 'max_20x' }, windows: [{ id: 'five_hour', usedPercent: 0 }] },
    { providerId: 'anthropic', status: 'connected', plan: { tier: 'max_5x' }, windows: [{ id: 'five_hour', usedPercent: 50 }] },
  ], now);
  assert.equal(pool.ok, true);
  assert.equal(pool.remainingPercent, 50);
  assert.equal(pool.accounts.length, 1);
});

test('issue #344: Opus 认可 available 健康状态并跳过 signed-out 账号', () => {
  const now = Date.parse('2026-12-18T12:00:00Z');
  const pool = computeOpusPoolRemaining([
    {
      providerId: 'anthropic',
      status: 'connected',
      usageStatus: 'available',
      plan: { tier: 'max_20x' },
      windows: [{ id: 'five_hour', usedPercent: 40 }],
    },
    {
      providerId: 'anthropic',
      status: 'signed-out',
      plan: { tier: 'max_20x' },
      windows: [{ id: 'five_hour', usedPercent: 0 }],
    },
  ], now);
  assert.equal(pool.ok, true);
  assert.equal(pool.remainingPercent, 60);
  assert.equal(pool.accounts.length, 1);
});

test('issue #344: usageStatus stale 只表示缓存过期，不跳过健康账号', () => {
  const pool = computeOpusPoolRemaining([
    {
      providerId: 'anthropic',
      status: 'connected',
      usageStatus: 'stale',
      plan: { tier: 'max_20x' },
      windows: [{ id: 'five_hour', usedPercent: 40 }],
    },
  ], Date.parse('2026-12-18T12:00:00Z'));
  assert.equal(pool.ok, true);
  assert.equal(pool.remainingPercent, 60);
  assert.equal(pool.accounts.length, 1);
});

test('SC3: 阀门④ 双机内存与负载边界、分流 M4 PRO、两台都紧张关闭与导出给 #148 的选机函数', () => {
  const prevLv = process.env.AI_WORKSPACE_LOCAL_VALUES;
  const prevM3 = process.env.BUILD_ACCEPT_M3_MAX_DEVICE_ID;
  const prevM4 = process.env.BUILD_ACCEPT_M4_PRO_DEVICE_ID;
  const lvDir = mkdtempSync(join(tmpdir(), 'valves-sc3-lv-'));
  const lvPath = join(lvDir, 'local-values.json');
  const fakeM3 = 'a'.repeat(64);
  const fakeM4 = 'b'.repeat(64);
  try {
    // 缺本机配置时 device 为 null 且给出提示，不返回空串或硬编码真值
    delete process.env.BUILD_ACCEPT_M3_MAX_DEVICE_ID;
    delete process.env.BUILD_ACCEPT_M4_PRO_DEVICE_ID;
    process.env.AI_WORKSPACE_LOCAL_VALUES = join(lvDir, 'missing.json');
    const noCfg = checkMachineHeadroomValve({ ok: true, m3max: { ok: true, freeMemPercent: 50, load1m: 1 }, m4pro: { ok: true, freeMemPercent: 50 } });
    assert.equal(noCfg.device, null);
    assert.match(noCfg.reason, /缺少本机 device_ids/);

    // 写入本机配置（兼容连字符 m4-pro 别名）
    writeFileSync(lvPath, JSON.stringify({ device_ids: { m3max: fakeM3, 'm4-pro': fakeM4 } }));
    process.env.AI_WORKSPACE_LOCAL_VALUES = lvPath;

    // 边界：M3 MAX 可用内存 15% 且负载 12 → 开，选 M3 MAX
    const m3Edge = checkMachineHeadroomValve({
      ok: true,
      m3max: { ok: true, freeMemPercent: 15, load1m: 12 },
      m4pro: { ok: true, freeMemPercent: 10 },
    });
    assert.equal(m3Edge.open, true);
    assert.equal(m3Edge.device, fakeM3);
    assert.equal(m3Edge.machine, 'M3 MAX');

    // M3 MAX 内存低于 15%，M4 PRO 刚好 30% → 开，分流 M4 PRO
    const m4MemFallback = selectExecutionMachine({
      ok: true,
      m3max: { ok: true, freeMemPercent: 14.9, load1m: 6 },
      m4pro: { ok: true, freeMemPercent: 30 },
    });
    assert.equal(m4MemFallback.wait, false);
    assert.equal(m4MemFallback.device, fakeM4);
    assert.equal(m4MemFallback.machine, 'M4 PRO');

    // M3 MAX 负载高于 12，M4 PRO 30% → 开，分流 M4 PRO
    const m4LoadFallback = selectExecutionMachine({
      ok: true,
      m3max: { ok: true, freeMemPercent: 40, load1m: 12.1 },
      m4pro: { ok: true, freeMemPercent: 30 },
    });
    assert.equal(m4LoadFallback.wait, false);
    assert.equal(m4LoadFallback.device, fakeM4);
  } finally {
    if (prevLv === undefined) delete process.env.AI_WORKSPACE_LOCAL_VALUES; else process.env.AI_WORKSPACE_LOCAL_VALUES = prevLv;
    if (prevM3 === undefined) delete process.env.BUILD_ACCEPT_M3_MAX_DEVICE_ID; else process.env.BUILD_ACCEPT_M3_MAX_DEVICE_ID = prevM3;
    if (prevM4 === undefined) delete process.env.BUILD_ACCEPT_M4_PRO_DEVICE_ID; else process.env.BUILD_ACCEPT_M4_PRO_DEVICE_ID = prevM4;
  }

  // 两台都不满足 → 关，reason 含两台实测值
  const bothTight = selectExecutionMachine({
    ok: true,
    m3max: { ok: true, freeMemPercent: 14, load1m: 13 },
    m4pro: { ok: true, freeMemPercent: 29.9 },
  });
  assert.equal(bothTight.wait, true);
  assert.equal(bothTight.unknown, false);
  assert.equal(bothTight.device, null);
  assert.match(bothTight.reason, /14%/);
  assert.match(bothTight.reason, /13/);
  assert.match(bothTight.reason, /29\.9%/);

  // M3 MAX 紧张且 M4 PRO 采集失败 → fail-closed unknown
  const partialFail = checkMachineHeadroomValve({
    ok: true,
    m3max: { ok: true, freeMemPercent: 10, load1m: 5 },
    m4pro: { ok: false, error: 'ssh timeout' },
  });
  assert.equal(partialFail.open, false);
  assert.equal(partialFail.unknown, true);
  assert.match(partialFail.reason, /^machine_headroom_unknown/);

  // 解析 macOS 输出
  const parsed = parseMacHeadroomOutput('Pageouts: 10\n\nSystem-wide memory free percentage: 21%\n{ 6.19 5.40 4.86 }\n');
  assert.deepEqual(parsed, { ok: true, freeMemPercent: 21, load1m: 6.19 });
  assert.equal(parseMacHeadroomOutput('bad output').ok, false);

  // collectMachineHeadroom 在 M4 PRO 本机上只对 m3max 走 SSH
  const calls = [];
  const collected = collectMachineHeadroom({
    localHostname: 'M4-PRO.local',
    exec: (cmd, args) => {
      calls.push([cmd, args[0]]);
      return 'System-wide memory free percentage: 50%\n{ 2.50 2.00 1.80 }\n';
    },
  });
  assert.equal(collected.m3max.ok, true);
  assert.equal(collected.m4pro.ok, true);
  assert.deepEqual(calls, [['ssh', '-o'], ['sh', '-c']]);
});

test('SC3: 阀门⑤ 范围重叠、仓库卡 hot_files 重叠与未关闭依赖均阻断', () => {
  assert.equal(scopesOverlap('skills/build-accept/scripts/dispatch.mjs', 'skills/build-accept/scripts/*.mjs'), true);
  assert.equal(scopesOverlap('skills/build-accept/**', 'skills/build-accept/tests/valves.test.mjs'), true);
  assert.equal(scopesOverlap('skills/build-accept/scripts/dispatch.mjs', 'skills/approve-exec/scripts/batch.mjs'), false);
  assert.equal(scopesOverlap('tests/gh-body-guard.test.mjs', 'tests/**/__tests__/**/*'), false);
  assert.equal(scopesOverlap('tests/sub/__tests__/helper.mjs', 'tests/**/__tests__/**/*'), true);

  const repoCard = {
    hot_files: [{ path: 'skills/approve-exec/SKILL.md', why: '热点文件' }],
  };

  // 1) 同一个具体文件允许并记录冲突提示数据
  const overlapScope = checkCodeOverlapValve({
    candidate: {
      ref: 'PraiseZhu/ai-workspace#200',
      repo: 'PraiseZhu/ai-workspace',
      scopes: ['skills/build-accept/README.md'],
      dependencies: [],
    },
    activeRoots: [
      {
        ref: 'PraiseZhu/ai-workspace#143',
        repo: 'PraiseZhu/ai-workspace',
        scopes: ['skills/build-accept/README.md'],
      },
    ],
    repoCardsByRepo: { 'PraiseZhu/ai-workspace': repoCard },
  });
  assert.equal(overlapScope.open, true);
  assert.deepEqual(overlapScope.metrics.sameFiles[0].file, 'skills/build-accept/README.md');

  // 2) 触碰仓库卡 hot_files 时：同仓在推进总 issue 处于不同技能目录且无改到该热点文件的开着 PR → 开；同技能目录 → 等（#326）
  const hotDifferentDir = checkCodeOverlapValve({
    candidate: {
      ref: 'PraiseZhu/ai-workspace#201',
      repo: 'PraiseZhu/ai-workspace',
      scopes: ['skills/approve-exec/SKILL.md'],
      dependencies: [],
    },
    activeRoots: [
      {
        ref: 'PraiseZhu/ai-workspace#143',
        repo: 'PraiseZhu/ai-workspace',
        scopes: ['skills/build-accept/scripts/board-sync.mjs'],
        openPrFiles: ['skills/build-accept/scripts/board-sync.mjs'],
      },
    ],
    repoCardsByRepo: { 'PraiseZhu/ai-workspace': repoCard },
  });
  assert.equal(hotDifferentDir.open, true);

  const overlapHot = checkCodeOverlapValve({
    candidate: {
      ref: 'PraiseZhu/ai-workspace#201',
      repo: 'PraiseZhu/ai-workspace',
      scopes: ['skills/approve-exec/SKILL.md'],
      dependencies: [],
    },
    activeRoots: [
      {
        ref: 'PraiseZhu/ai-workspace#143',
        repo: 'PraiseZhu/ai-workspace',
        scopes: ['skills/approve-exec/scripts/batch.mjs'],
      },
    ],
    repoCardsByRepo: { 'PraiseZhu/ai-workspace': repoCard },
  });
  assert.equal(overlapHot.open, false);
  assert.match(overlapHot.reason, /热点文件/);
  assert.match(overlapHot.reason, /\(b\)/);

  // 3) 仓库当前没有在推进的总 issue，触碰 hot_files 不死锁 → 开
  const hotNoActive = checkCodeOverlapValve({
    candidate: {
      ref: 'PraiseZhu/ai-workspace#201',
      repo: 'PraiseZhu/ai-workspace',
      scopes: ['skills/approve-exec/SKILL.md'],
      dependencies: [],
    },
    activeRoots: [],
    repoCardsByRepo: { 'PraiseZhu/ai-workspace': repoCard },
  });
  assert.equal(hotNoActive.open, true);

  // 4) 候选写的外部依赖 issue 没关 → 等
  const openDep = checkCodeOverlapValve({
    candidate: {
      ref: 'PraiseZhu/ai-workspace#202',
      repo: 'PraiseZhu/ai-workspace',
      scopes: ['skills/other/a.mjs'],
      dependencies: ['PraiseZhu/ai-workspace#199'],
    },
    activeRoots: [],
    openIssueRefs: new Set(['PraiseZhu/ai-workspace#199']),
  });
  assert.equal(openDep.open, false);
  assert.equal(openDep.id, 'dependency');
  assert.match(openDep.reason, /依赖 issue 未关闭/);

  // 5) 依赖已关闭且无重叠 → 开
  const clean = checkCodeOverlapValve({
    candidate: {
      ref: 'PraiseZhu/ai-workspace#202',
      repo: 'PraiseZhu/ai-workspace',
      scopes: ['skills/other/a.mjs'],
      dependencies: ['PraiseZhu/ai-workspace#199'],
    },
    activeRoots: [],
    openIssueRefs: new Set(),
  });
  assert.equal(clean.open, true);

  // issue #344：通配范围只有在关联 PR 改动到具体命中文件时才阻断
  const wildcardOpen = checkCodeOverlapValve({
    candidate: { ref: 'PraiseZhu/ai-workspace#203', repo: 'PraiseZhu/ai-workspace', scopes: ['a/**/*.test.mjs'], dependencies: [] },
    activeRoots: [{ ref: 'PraiseZhu/ai-workspace#204', repo: 'PraiseZhu/ai-workspace', scopes: ['a/x.test.mjs'], openPrFiles: ['a/y.test.mjs'] }],
  });
  assert.equal(wildcardOpen.open, true);
  const wildcardBlocked = checkCodeOverlapValve({
    candidate: { ref: 'PraiseZhu/ai-workspace#203', repo: 'PraiseZhu/ai-workspace', scopes: ['a/**/*.test.mjs'], dependencies: [] },
    activeRoots: [{ ref: 'PraiseZhu/ai-workspace#204', repo: 'PraiseZhu/ai-workspace', scopes: ['a/x.test.mjs'], openPrFiles: ['a/x.test.mjs'] }],
  });
  assert.equal(wildcardBlocked.open, false);
  assert.equal(wildcardBlocked.metrics.overlaps[0].changedFile, 'a/x.test.mjs');

  const wildcardLookupFailed = checkCodeOverlapValve({
    candidate: { ref: 'PraiseZhu/ai-workspace#205', repo: 'PraiseZhu/ai-workspace', scopes: ['a/**/*.test.mjs'], dependencies: [] },
    activeRoots: [{
      ref: 'PraiseZhu/ai-workspace#206',
      repo: 'PraiseZhu/ai-workspace',
      scopes: ['a/x.test.mjs'],
      openPrFilesLookupFailed: true,
      openPrFilesLookupError: 'simulated 502',
    }],
  });
  assert.equal(wildcardLookupFailed.open, false);
  assert.equal(wildcardLookupFailed.unknown, true);
  assert.match(wildcardLookupFailed.reason, /改动文件读取失败/);
});

test('SC3: 阀门⑥只统计总 issue 交接，5 开、6 关', () => {
  assert.equal(VALVE_THRESHOLDS.buildPendingAccept.maxPending, 5);
  assert.equal(checkBuildPendingAcceptValve({ ok: true, count: 5 }).open, true);
  const closed6 = checkBuildPendingAcceptValve({ ok: true, count: 6 });
  assert.equal(closed6.open, false);
  assert.match(closed6.reason, /6/);

  const headSha = 'a'.repeat(40);
  const fixtures = {
    'api user': { login: 'PraiseZhu' },
    'api repos/PraiseZhu/ai-workspace/issues/10/comments?per_page=100&page=1': [
      { id: 1, user: { login: 'PraiseZhu' }, body: '[批准执行] 交接验收 · 第 1 次\n详情' },
    ],
    'api repos/PraiseZhu/ai-workspace/issues/11/comments?per_page=100&page=1': [
      { id: 1, user: { login: 'PraiseZhu' }, body: '[批准执行] 交接验收 · 第 1 次\n详情' },
      { id: 2, user: { login: 'praisebuild[bot]' }, body: '[BUILD] 总 issue 验收 · 第 1 次：通过' },
    ],
    'api repos/xindong/cindy-mivo-plugin/issues/20': {
      number: 20,
      state: 'open',
      title: '[总] 示例',
      body: '## 目标\nx',
    },
    'api repos/xindong/cindy-mivo-plugin/issues/20/sub_issues?per_page=100': [
      { number: 21, state: 'open', body: '', repository_url: 'https://api.github.com/repos/xindong/cindy-mivo-plugin' },
    ],
    'api repos/xindong/cindy-mivo-plugin/issues/20/comments?per_page=100&page=1': [],
    'api repos/xindong/cindy-mivo-plugin/pulls?state=open&per_page=100&page=1': [
      {
        number: 55,
        draft: false,
        base: { ref: 'integration/issue-20' },
        head: { sha: headSha },
        user: { login: 'PraiseZhu' },
        body: '任务 issue：xindong/cindy-mivo-plugin#21\n合并顺序：无',
      },
      {
        number: 56,
        draft: true,
        base: { ref: 'integration/issue-20' },
        head: { sha: headSha },
        user: { login: 'PraiseZhu' },
        body: '任务 issue：xindong/cindy-mivo-plugin#21',
      },
    ],
    'api repos/xindong/cindy-mivo-plugin/issues/55/comments?per_page=100&page=1': [],
    'api repos/xindong/cindy-mivo-plugin/issues/21/comments?per_page=100&page=1': [
      {
        id: 9,
        user: { login: 'PraiseZhu' },
        body: `批准执行已转正式 xindong/cindy-mivo-plugin#21 PR #55\n<!-- approve-exec:event v1 {"type":"ready","ref":"xindong/cindy-mivo-plugin#21","pr":55,"head":"${headSha}"} -->`,
      },
    ],
  };
  const gh = (args) => {
    const key = args.join(' ');
    if (!(key in fixtures)) throw new Error(`unexpected gh call: ${key}`);
    return fixtures[key];
  };
  const snap = collectBuildPendingAccept({
    ghForOwner: () => gh,
    activeRoots: [
      {
        ref: 'xindong/cindy-mivo-plugin#20',
        charter: { acceptor_session: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb::00000000-0000-4000-8000-000000000001' },
      },
    ],
    openRootRefs: ['PraiseZhu/ai-workspace#10', 'PraiseZhu/ai-workspace#11'],
  });
  assert.equal(snap.ok, true);
  assert.deepEqual(snap.pendingHandoffs, ['PraiseZhu/ai-workspace#10']);
  assert.deepEqual(snap.pendingPremergePrs, []);
  assert.equal(snap.count, 1);
});

test('SC3: GitHub 剩余额度低于 20% 关、等于或高于 20% 开', () => {
  assert.equal(checkGithubRateLimitValve({ ok: true, limit: 5000, remaining: 1000 }).open, true);
  assert.equal(checkGithubRateLimitValve({ ok: true, limit: 5000, remaining: 999 }).open, false);

  // core 和 graphql 同时存在时取更低的一方
  const lowGraphql = checkGithubRateLimitValve({
    ok: true,
    core: { limit: 5000, remaining: 4000 },
    graphql: { limit: 5000, remaining: 900 },
  });
  assert.equal(lowGraphql.open, false);
  assert.equal(lowGraphql.metrics.remainingPercent, 18);

  const snap = collectGithubRateLimit(() => ({
    resources: {
      core: { limit: 5000, remaining: 4500, reset: 1796999999 },
      graphql: { limit: 5000, remaining: 4900, reset: 1796999999 },
    },
  }));
  assert.equal(snap.ok, true);
  assert.equal(checkGithubRateLimitValve(snap).open, true);
});

test('SC5: 全部已启用阀门在采集失败时一律按关处理并输出 <阀门>_unknown，未启用阀门不挡且标未启用', () => {
  const unknownCases = [
    ['repo_merge_queue', checkRepoMergeQueueValve({ ok: false, repo: 'PraiseZhu/ai-workspace', error: 'e' })],
    ['praise_cloud_sessions', checkPraiseCloudSessionsValve({ ok: false, error: 'e' })],
    ['opus_quota', checkOpusQuotaValve({ ok: false, error: 'e' })],
    ['machine_headroom', checkMachineHeadroomValve({ ok: false, error: 'e' })],
    ['code_overlap', checkCodeOverlapValve({ candidate: { ref: 'PraiseZhu/ai-workspace#1', repo: 'PraiseZhu/ai-workspace' }, depLookupFailed: true, depLookupError: 'e' })],
    ['build_pending_accept', checkBuildPendingAcceptValve({ ok: false, error: 'e' })],
    ['github_rate_limit', checkGithubRateLimitValve({ ok: false, error: 'e' })],
  ];
  for (const [id, verdict] of unknownCases) {
    assert.equal(verdict.open, false, `${id} 采集失败必须关`);
    assert.equal(verdict.unknown, true, `${id} 采集失败必须标记 unknown`);
    assert.ok(verdict.reason.startsWith(`${id}_unknown`), `${id} 原因须以 ${id}_unknown 开头，实际：${verdict.reason}`);
  }

  const disabledCases = [
    ['repo_merge_queue', checkRepoMergeQueueValve({ enabled: false, reason: '暂不启用' })],
    ['praise_cloud_sessions', checkPraiseCloudSessionsValve({ enabled: false, reason: '暂不启用' })],
    ['opus_quota', checkOpusQuotaValve({ enabled: false, reason: '无 usage.read' })],
    ['machine_headroom', checkMachineHeadroomValve({ enabled: false, reason: '暂不启用' })],
    ['code_overlap', checkCodeOverlapValve({ candidate: { ref: 'a/b#1', repo: 'a/b' }, enabled: false, disabledReason: '暂不启用' })],
    ['build_pending_accept', checkBuildPendingAcceptValve({ enabled: false, reason: '暂不启用' })],
    ['github_rate_limit', checkGithubRateLimitValve({ enabled: false, reason: '暂不启用' })],
  ];
  for (const [id, verdict] of disabledCases) {
    assert.equal(verdict.enabled, false, `${id} 应标未启用`);
    assert.equal(verdict.open, true, `${id} 未启用不应挡派单`);
    assert.match(verdict.reason, new RegExp(`${id} 未启用`));
  }
});

test('预审回归(P1-1/P2-1/P2-2): 阀门⑥不再计入中文合并前验收评论，scopesOverlap matchGlob 与空 ps 输出 fail-closed', () => {
  // P2-1: 含中间通配符且 /** 结尾的 glob 与具体文件重叠
  assert.equal(scopesOverlap('skills/*/scripts/**', 'skills/foo/scripts/a.mjs'), true);
  assert.equal(scopesOverlap('**/__tests__/**', 'skills/foo/__tests__/a.mjs'), true);
  assert.equal(scopesOverlap('tests/gh-body-guard.test.mjs', 'tests/**/__tests__/**/*'), false);

  // P2-2: 空输出或无表头/进程行的 ps stdout 必须 fail-closed
  assert.equal(parsePraiseCloudClaudeSessions('').ok, false);
  assert.equal(parsePraiseCloudClaudeSessions('Welcome to Ubuntu\n').ok, false);
  assert.equal(parsePraiseCloudClaudeSessions('PID USER COMMAND\n').ok, true);
  assert.equal(parsePraiseCloudClaudeSessions('PID USER COMMAND\n').count, 0);

  // P1-1: PR 评论中的 [批准执行] 合并前验收请求 / [BUILD] 合并前验收通过/不通过 正则与抵消逻辑
  const headSha = 'b'.repeat(40);
  const fixtures = {
    'api repos/xindong/cindy-mivo-plugin/issues/30': {
      number: 30,
      state: 'open',
      title: '[总] 预审回归',
      body: '## 目标\nx',
    },
    'api repos/xindong/cindy-mivo-plugin/issues/30/sub_issues?per_page=100': [
      { number: 31, state: 'open', body: '', repository_url: 'https://api.github.com/repos/xindong/cindy-mivo-plugin' },
      { number: 32, state: 'open', body: '', repository_url: 'https://api.github.com/repos/xindong/cindy-mivo-plugin' },
      { number: 33, state: 'open', body: '', repository_url: 'https://api.github.com/repos/xindong/cindy-mivo-plugin' },
    ],
    'api repos/xindong/cindy-mivo-plugin/issues/30/comments?per_page=100&page=1': [],
    'api repos/xindong/cindy-mivo-plugin/pulls?state=open&per_page=100&page=1': [
      // #71: 仅发了合并前验收请求（无 ready 事件）→ 须计入待验收
      {
        number: 71,
        draft: false,
        base: { ref: 'integration/issue-30' },
        head: { sha: headSha },
        user: { login: 'PraiseZhu' },
        body: '任务 issue：xindong/cindy-mivo-plugin#31',
      },
      // #72: 发了请求且 BUILD 已回复「通过」（哪怕子 issue 有 ready 事件且无 merge_requested）→ 不再计入待验收
      {
        number: 72,
        draft: false,
        base: { ref: 'integration/issue-30' },
        head: { sha: headSha },
        user: { login: 'PraiseZhu' },
        body: '任务 issue：xindong/cindy-mivo-plugin#32',
      },
      // #73: 发了请求且 BUILD 已回复「不通过」→ 不再计入待验收
      {
        number: 73,
        draft: false,
        base: { ref: 'integration/issue-30' },
        head: { sha: headSha },
        user: { login: 'PraiseZhu' },
        body: '任务 issue：xindong/cindy-mivo-plugin#33',
      },
    ],
    'api repos/xindong/cindy-mivo-plugin/issues/71/comments?per_page=100&page=1': [
      { id: 10, user: { login: 'PraiseZhu' }, body: '[批准执行] 合并前验收请求 xindong/cindy-mivo-plugin#71\n详情' },
    ],
    'api repos/xindong/cindy-mivo-plugin/issues/72/comments?per_page=100&page=1': [
      { id: 10, user: { login: 'PraiseZhu' }, body: '[批准执行] 合并前验收请求 xindong/cindy-mivo-plugin#72' },
      { id: 11, user: { login: 'praisebuild[bot]' }, body: '[BUILD] 合并前验收通过 xindong/cindy-mivo-plugin#72' },
    ],
    'api repos/xindong/cindy-mivo-plugin/issues/73/comments?per_page=100&page=1': [
      { id: 10, user: { login: 'PraiseZhu' }, body: '[批准执行] 合并前验收请求 xindong/cindy-mivo-plugin#73' },
      { id: 12, user: { login: 'praisebuild[bot]' }, body: '[BUILD] 合并前验收不通过 xindong/cindy-mivo-plugin#73' },
    ],
    'api repos/xindong/cindy-mivo-plugin/issues/31/comments?per_page=100&page=1': [],
    'api repos/xindong/cindy-mivo-plugin/issues/32/comments?per_page=100&page=1': [
      {
        id: 5,
        user: { login: 'PraiseZhu' },
        body: `批准执行已转正式 xindong/cindy-mivo-plugin#32 PR #72\n<!-- approve-exec:event v1 {"type":"ready","ref":"xindong/cindy-mivo-plugin#32","pr":72,"head":"${headSha}"} -->`,
      },
    ],
    'api repos/xindong/cindy-mivo-plugin/issues/33/comments?per_page=100&page=1': [],
  };
  const gh = (args) => {
    const key = args.join(' ');
    if (!(key in fixtures)) throw new Error(`unexpected gh call: ${key}`);
    return fixtures[key];
  };
  const snap = collectBuildPendingAccept({
    ghForOwner: () => gh,
    activeRoots: [
      {
        ref: 'xindong/cindy-mivo-plugin#30',
        charter: { acceptor_session: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb::00000000-0000-4000-8000-000000000001' },
      },
    ],
  });
  assert.equal(snap.ok, true);
  assert.deepEqual(snap.pendingPremergePrs, []);
  assert.deepEqual(snap.pendingHandoffs, []);
  assert.equal(snap.count, 0);
});

test('正式档审查回归(P2-2): scopesOverlap 保留尾斜杠目录语义并支持段级 * / ** 交集判定', () => {
  // 尾斜杠目录归一化为 dir/**，与各类通配模式均能正确判重叠
  assert.equal(scopesOverlap('skills/build-accept/scripts/', 'skills/build-accept/**/*.mjs'), true);
  assert.equal(scopesOverlap('skills/build-accept/scripts/', 'skills/*/scripts/*.mjs'), true);
  assert.equal(scopesOverlap('skills/build-accept/scripts/', '**/*.ts'), true);
  assert.equal(scopesOverlap('skills/build-accept/scripts/', 'skills/build-accept/scripts'), true);

  // 两 glob 段级单段通配 * 交集判定
  assert.equal(scopesOverlap('skills/*/README.md', 'skills/build-accept/*.md'), true);
  assert.equal(scopesOverlap('skills/*/scripts/*-run.py', 'skills/build-accept/scripts/dispatch-*.py'), true);

  // 真正不相交的路径/glob 仍返回 false
  assert.equal(scopesOverlap('skills/build-accept/scripts/', 'skills/build-accept/README.md'), false);
  assert.equal(scopesOverlap('skills/build-accept/scripts/', 'skills/approve-exec/scripts/batch.mjs'), false);
  assert.equal(scopesOverlap('skills/*/README.md', 'skills/build-accept/*.mjs'), false);
  assert.equal(scopesOverlap('skills/build-accept/*.mjs', 'skills/build-accept/*.md'), false);
  assert.equal(scopesOverlap('tests/gh-body-guard.test.mjs', 'tests/**/__tests__/**/*'), false);
});

test('正式档审查回归(P2-3): 阀门⑥不再计入旧合并前验收评论，并保留 scopesOverlap 语义', () => {
  const head1 = '1'.repeat(40);
  const head2 = '2'.repeat(40);
  const fixtures = {
    'api repos/xindong/cindy-mivo-plugin/issues/40': {
      number: 40,
      state: 'open',
      title: '[总] P2-3 回归',
      body: '## 目标\nx',
    },
    'api repos/xindong/cindy-mivo-plugin/issues/40/sub_issues?per_page=100': [
      { number: 41, state: 'open', body: '', repository_url: 'https://api.github.com/repos/xindong/cindy-mivo-plugin' },
      { number: 42, state: 'open', body: '', repository_url: 'https://api.github.com/repos/xindong/cindy-mivo-plugin' },
      { number: 43, state: 'open', body: '', repository_url: 'https://api.github.com/repos/xindong/cindy-mivo-plugin' },
      { number: 44, state: 'open', body: '', repository_url: 'https://api.github.com/repos/xindong/cindy-mivo-plugin' },
    ],
    'api repos/xindong/cindy-mivo-plugin/issues/40/comments?per_page=100&page=1': [],
    'api repos/xindong/cindy-mivo-plugin/pulls?state=open&per_page=100&page=1': [
      // #81: 旧 head1 曾被带 SHA 驳回，新 head2 走子 issue ready 事件 → 须计入待验
      { number: 81, draft: false, base: { ref: 'integration/issue-40' }, head: { sha: head2 }, user: { login: 'PraiseZhu' }, body: '任务 issue：xindong/cindy-mivo-plugin#41' },
      // #82: 旧 head1 被无 SHA 评论驳回（t=01:00），新 head2 的 ready 事件更晚（t=02:00）→ 须计入待验
      { number: 82, draft: false, base: { ref: 'integration/issue-40' }, head: { sha: head2 }, user: { login: 'PraiseZhu' }, body: '任务 issue：xindong/cindy-mivo-plugin#42' },
      // #83: 同 head2 先 ready 后 verdict_revise → 已被退回，不得计入待验
      { number: 83, draft: false, base: { ref: 'integration/issue-40' }, head: { sha: head2 }, user: { login: 'PraiseZhu' }, body: '任务 issue：xindong/cindy-mivo-plugin#43' },
      // #84: 非可信作者发合并前验收请求且无子 issue 事件 → 忽略，不得计入待验
      { number: 84, draft: false, base: { ref: 'integration/issue-40' }, head: { sha: head2 }, user: { login: 'PraiseZhu' }, body: '任务 issue：xindong/cindy-mivo-plugin#44' },
    ],
    'api repos/xindong/cindy-mivo-plugin/issues/81/comments?per_page=100&page=1': [
      { id: 10, user: { login: 'PraiseZhu' }, created_at: '2026-12-11T01:00:00Z', body: `[批准执行] 合并前验收请求 xindong/cindy-mivo-plugin#81 head ${head1}` },
      { id: 11, user: { login: 'praisebuild[bot]' }, created_at: '2026-12-11T01:05:00Z', body: `[BUILD] 合并前验收不通过 xindong/cindy-mivo-plugin#81 head ${head1}` },
    ],
    'api repos/xindong/cindy-mivo-plugin/issues/41/comments?per_page=100&page=1': [
      { id: 20, user: { login: 'PraiseZhu' }, created_at: '2026-12-11T02:00:00Z', body: `批准执行已转正式 xindong/cindy-mivo-plugin#41 PR #81\n<!-- approve-exec:event v1 {"type":"ready","ref":"xindong/cindy-mivo-plugin#41","pr":81,"head":"${head2}","at":"2026-12-11T02:00:00Z"} -->` },
    ],
    'api repos/xindong/cindy-mivo-plugin/issues/82/comments?per_page=100&page=1': [
      { id: 10, user: { login: 'PraiseZhu' }, created_at: '2026-12-11T01:00:00Z', body: '[批准执行] 合并前验收请求 xindong/cindy-mivo-plugin#82' },
      { id: 11, user: { login: 'praisebuild[bot]' }, created_at: '2026-12-11T01:05:00Z', body: '[BUILD] 合并前验收不通过 xindong/cindy-mivo-plugin#82' },
    ],
    'api repos/xindong/cindy-mivo-plugin/issues/42/comments?per_page=100&page=1': [
      { id: 21, user: { login: 'PraiseZhu' }, created_at: '2026-12-11T02:00:00Z', body: `批准执行已转正式 xindong/cindy-mivo-plugin#42 PR #82\n<!-- approve-exec:event v1 {"type":"ready","ref":"xindong/cindy-mivo-plugin#42","pr":82,"head":"${head2}","at":"2026-12-11T02:00:00Z"} -->` },
    ],
    'api repos/xindong/cindy-mivo-plugin/issues/83/comments?per_page=100&page=1': [],
    'api repos/xindong/cindy-mivo-plugin/issues/43/comments?per_page=100&page=1': [
      { id: 30, user: { login: 'PraiseZhu' }, created_at: '2026-12-11T02:00:00Z', body: `批准执行已转正式 xindong/cindy-mivo-plugin#43 PR #83\n<!-- approve-exec:event v1 {"type":"ready","ref":"xindong/cindy-mivo-plugin#43","pr":83,"head":"${head2}","at":"2026-12-11T02:00:00Z"} -->` },
      { id: 31, user: { login: 'PraiseZhu' }, created_at: '2026-12-11T02:10:00Z', body: `批准执行要改 xindong/cindy-mivo-plugin#43 PR #83\n<!-- approve-exec:event v1 {"type":"verdict_revise","ref":"xindong/cindy-mivo-plugin#43","pr":83,"head":"${head2}","at":"2026-12-11T02:10:00Z"} -->` },
    ],
    'api repos/xindong/cindy-mivo-plugin/issues/84/comments?per_page=100&page=1': [
      { id: 40, user: { login: 'random-outsider' }, created_at: '2026-12-11T02:00:00Z', body: `[批准执行] 合并前验收请求 xindong/cindy-mivo-plugin#84 head ${head2}` },
    ],
    'api repos/xindong/cindy-mivo-plugin/issues/44/comments?per_page=100&page=1': [],
  };
  const gh = (args) => {
    const key = args.join(' ');
    if (!(key in fixtures)) throw new Error(`unexpected gh call: ${key}`);
    return fixtures[key];
  };
  gh.__login = 'PraiseZhu';
  const snap = collectBuildPendingAccept({
    ghForOwner: () => gh,
    activeRoots: [
      {
        ref: 'xindong/cindy-mivo-plugin#40',
        charter: { acceptor_session: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb::00000000-0000-4000-8000-000000000001' },
      },
    ],
  });
  assert.equal(snap.ok, true);
  assert.deepEqual(snap.pendingPremergePrs, []);
  assert.deepEqual(snap.pendingHandoffs, []);
  assert.equal(snap.count, 0);
});

test('#209 SC1/SC2/SC3/SC5: 只剩验收或统计的总 issue 与独立 issue 跳过代码重叠与热点文件，其余照旧阻断', () => {
  const repoCard = {
    hot_files: [{ path: 'skills/approve-exec/SKILL.md', why: '热点文件' }],
  };
  const hotCandidate = {
    ref: 'PraiseZhu/ai-workspace#187',
    repo: 'PraiseZhu/ai-workspace',
    scopes: ['skills/approve-exec/SKILL.md'],
    dependencies: [],
  };

  // SC1: 有子 issue 且全关、无开着关联 PR → 触碰热点文件也放行，metrics 列出被跳过的总 issue 与依据
  const sc1 = checkCodeOverlapValve({
    candidate: hotCandidate,
    activeRoots: [
      {
        ref: 'PraiseZhu/ai-workspace#174',
        repo: 'PraiseZhu/ai-workspace',
        scopes: [],
        workStatus: { childCount: 6, openChildCount: 0, openPrCount: 0, mergedPrCount: 6, lookupFailed: false },
      },
      {
        ref: 'PraiseZhu/ai-workspace#190',
        repo: 'PraiseZhu/ai-workspace',
        scopes: [],
        workStatus: { childCount: 9, openChildCount: 0, openPrCount: 0, mergedPrCount: 9, lookupFailed: false },
      },
    ],
    repoCardsByRepo: { 'PraiseZhu/ai-workspace': repoCard },
  });
  assert.equal(sc1.open, true);
  assert.deepEqual(
    sc1.metrics.skippedAcceptOnly.map((item) => item.ref),
    ['PraiseZhu/ai-workspace#174', 'PraiseZhu/ai-workspace#190'],
  );
  for (const skipped of sc1.metrics.skippedAcceptOnly) {
    assert.ok(typeof skipped.reason === 'string' && skipped.reason.length > 0, '被跳过的总 issue 须带依据');
  }

  // SC2a: 还有 1 个开着的子 issue 且范围在热点文件同技能目录 → 不跳过、照旧关，原因含热点文件与命中规则
  const sc2OpenChild = checkCodeOverlapValve({
    candidate: hotCandidate,
    activeRoots: [
      {
        ref: 'PraiseZhu/ai-workspace#174',
        repo: 'PraiseZhu/ai-workspace',
        scopes: ['skills/approve-exec/scripts/batch.mjs'],
        workStatus: { childCount: 6, openChildCount: 1, openPrCount: null, mergedPrCount: null, lookupFailed: false },
      },
    ],
    repoCardsByRepo: { 'PraiseZhu/ai-workspace': repoCard },
  });
  assert.equal(sc2OpenChild.open, false);
  assert.equal(sc2OpenChild.unknown, false);
  assert.match(sc2OpenChild.reason, /PraiseZhu\/ai-workspace#174/);
  assert.match(sc2OpenChild.reason, /热点文件/);
  assert.match(sc2OpenChild.reason, /\(b\)/);

  // SC2b: 子 issue 全关但还有 1 个开着的关联 PR 改到热点文件 → 不跳过、照旧关，原因含热点文件与命中规则
  const sc2OpenPr = checkCodeOverlapValve({
    candidate: hotCandidate,
    activeRoots: [
      {
        ref: 'PraiseZhu/ai-workspace#190',
        repo: 'PraiseZhu/ai-workspace',
        scopes: [],
        openPrFiles: ['skills/approve-exec/SKILL.md'],
        workStatus: { childCount: 9, openChildCount: 0, openPrCount: 1, mergedPrCount: 8, lookupFailed: false },
      },
    ],
    repoCardsByRepo: { 'PraiseZhu/ai-workspace': repoCard },
  });
  assert.equal(sc2OpenPr.open, false);
  assert.equal(sc2OpenPr.unknown, false);
  assert.match(sc2OpenPr.reason, /PraiseZhu\/ai-workspace#190/);
  assert.match(sc2OpenPr.reason, /热点文件/);
  assert.match(sc2OpenPr.reason, /\(c\)/);

  // SC3a: 独立 issue 已有已合并关联 PR 且无开着关联 PR → 不算占用（放行热点文件）
  const sc3Merged = checkCodeOverlapValve({
    candidate: hotCandidate,
    activeRoots: [
      {
        ref: 'PraiseZhu/ai-workspace#209',
        repo: 'PraiseZhu/ai-workspace',
        scopes: ['skills/build-accept/scripts/dispatch.mjs'],
        workStatus: { childCount: 0, openChildCount: 0, openPrCount: 0, mergedPrCount: 1, lookupFailed: false },
      },
    ],
    repoCardsByRepo: { 'PraiseZhu/ai-workspace': repoCard },
  });
  assert.equal(sc3Merged.open, true);
  assert.equal(sc3Merged.metrics.skippedAcceptOnly.length, 1);
  assert.equal(sc3Merged.metrics.skippedAcceptOnly[0].ref, 'PraiseZhu/ai-workspace#209');
  assert.match(sc3Merged.metrics.skippedAcceptOnly[0].reason, /已合并关联 PR/);

  // SC3b: 独立 issue 还没有任何 PR 且范围在热点文件同技能目录 → 照旧算占用
  const sc3NoPr = checkCodeOverlapValve({
    candidate: hotCandidate,
    activeRoots: [
      {
        ref: 'PraiseZhu/ai-workspace#209',
        repo: 'PraiseZhu/ai-workspace',
        scopes: ['skills/approve-exec/scripts/batch.mjs'],
        workStatus: { childCount: 0, openChildCount: 0, openPrCount: 0, mergedPrCount: 0, lookupFailed: false },
      },
    ],
    repoCardsByRepo: { 'PraiseZhu/ai-workspace': repoCard },
  });
  assert.equal(sc3NoPr.open, false);
  assert.match(sc3NoPr.reason, /热点文件/);

  // SC3c: 独立 issue 有开着的 PR 改到热点文件（即使此前已有已合并 PR）→ 照旧算占用
  const sc3OpenPr = checkCodeOverlapValve({
    candidate: hotCandidate,
    activeRoots: [
      {
        ref: 'PraiseZhu/ai-workspace#209',
        repo: 'PraiseZhu/ai-workspace',
        scopes: ['skills/build-accept/scripts/dispatch.mjs'],
        openPrFiles: ['skills/approve-exec/SKILL.md'],
        workStatus: { childCount: 0, openChildCount: 0, openPrCount: 1, mergedPrCount: 1, lookupFailed: false },
      },
    ],
    repoCardsByRepo: { 'PraiseZhu/ai-workspace': repoCard },
  });
  assert.equal(sc3OpenPr.open, false);
  assert.match(sc3OpenPr.reason, /热点文件/);

  // SC5: 范围重叠那一支同样适用 — 只剩验收的独立 issue 正文范围与候选重叠时不挡；还在推进的照旧挡
  const scopeCandidate = {
    ref: 'PraiseZhu/ai-workspace#210',
    repo: 'PraiseZhu/ai-workspace',
    scopes: ['skills/build-accept/scripts/dispatch.mjs'],
    dependencies: [],
  };
  const sc5AcceptOnly = checkCodeOverlapValve({
    candidate: scopeCandidate,
    activeRoots: [
      {
        ref: 'PraiseZhu/ai-workspace#209',
        repo: 'PraiseZhu/ai-workspace',
        scopes: ['skills/build-accept/scripts/dispatch.mjs'],
        workStatus: { childCount: 0, openChildCount: 0, openPrCount: 0, mergedPrCount: 1, lookupFailed: false },
      },
    ],
    repoCardsByRepo: { 'PraiseZhu/ai-workspace': repoCard },
  });
  assert.equal(sc5AcceptOnly.open, true);
  assert.deepEqual(sc5AcceptOnly.metrics.skippedAcceptOnly.map((item) => item.ref), ['PraiseZhu/ai-workspace#209']);

  const sc5Active = checkCodeOverlapValve({
    candidate: scopeCandidate,
    activeRoots: [
      {
        ref: 'PraiseZhu/ai-workspace#209',
        repo: 'PraiseZhu/ai-workspace',
        scopes: ['skills/build-accept/scripts/dispatch.mjs'],
        workStatus: { childCount: 0, openChildCount: 0, openPrCount: 1, mergedPrCount: 0, lookupFailed: false },
      },
    ],
    repoCardsByRepo: { 'PraiseZhu/ai-workspace': repoCard },
  });
  assert.equal(sc5Active.open, true);

  // lookupFailed=true 时绝不能跳过，fail-closed 记 unknown 且关
  const failedLookup = checkCodeOverlapValve({
    candidate: hotCandidate,
    activeRoots: [
      {
        ref: 'PraiseZhu/ai-workspace#174',
        repo: 'PraiseZhu/ai-workspace',
        scopes: [],
        workStatus: { childCount: 6, openChildCount: 0, openPrCount: null, mergedPrCount: null, lookupFailed: true, lookupError: 'simulated 502' },
      },
    ],
    repoCardsByRepo: { 'PraiseZhu/ai-workspace': repoCard },
  });
  assert.equal(failedLookup.open, false);
  assert.equal(failedLookup.unknown, true);
  assert.match(failedLookup.reason, /^code_overlap_unknown/);
  assert.match(failedLookup.reason, /热点文件/);
});

test('#326 SC1-SC4: 热点文件只在在推总 issue 命中 (a)(b)(c) 任一条时挡，读取 PR 文件失败 fail-closed 记 unknown', () => {
  const repoCard = {
    hot_files: [
      { path: 'skills/approve-exec/SKILL.md', why: '热点文件' },
      { path: 'sync/model-groups.routes.json', why: '顶层目录热点文件' },
      { path: 'skills/glob-demo/*.md', why: 'glob 热点文件' },
      { path: 'README.md', why: '根目录热点文件' },
    ],
  };
  const candidate = {
    ref: 'PraiseZhu/ai-workspace#314',
    repo: 'PraiseZhu/ai-workspace',
    scopes: ['skills/approve-exec/SKILL.md'],
    dependencies: [],
  };

  // SC1: 不相干技能目录且开着的 PR 只改不相干文件 → 放行
  const sc1 = checkCodeOverlapValve({
    candidate,
    activeRoots: [
      {
        ref: 'PraiseZhu/project-skills#255',
        repo: 'PraiseZhu/project-skills',
        scopesByRepo: { 'PraiseZhu/ai-workspace': ['skills/video-studio/**'] },
        openPrFilesByRepo: { 'PraiseZhu/ai-workspace': ['skills/video-studio/SKILL.md'] },
      },
    ],
    repoCardsByRepo: { 'PraiseZhu/ai-workspace': repoCard },
  });
  assert.equal(sc1.open, true);
  assert.equal(sc1.unknown, false);

  // SC2: 开着的子 issue 范围同属 skills/approve-exec → 关，原因含热点文件与 (b)
  const sc2 = checkCodeOverlapValve({
    candidate,
    activeRoots: [
      {
        ref: 'PraiseZhu/project-skills#255',
        repo: 'PraiseZhu/project-skills',
        scopesByRepo: { 'PraiseZhu/ai-workspace': ['skills/approve-exec/scripts/batch.mjs'] },
        openPrFilesByRepo: { 'PraiseZhu/ai-workspace': ['skills/video-studio/SKILL.md'] },
      },
    ],
    repoCardsByRepo: { 'PraiseZhu/ai-workspace': repoCard },
  });
  assert.equal(sc2.open, false);
  assert.equal(sc2.unknown, false);
  assert.match(sc2.reason, /热点文件/);
  assert.match(sc2.reason, /\(b\)/);
  assert.match(sc2.reason, /skills\/approve-exec/);

  // (b) 前缀相似的不同技能目录不误伤
  const prefixDiff = checkCodeOverlapValve({
    candidate,
    activeRoots: [
      {
        ref: 'PraiseZhu/ai-workspace#256',
        repo: 'PraiseZhu/ai-workspace',
        scopes: ['skills/approve-exec-extra/a.mjs'],
      },
    ],
    repoCardsByRepo: { 'PraiseZhu/ai-workspace': repoCard },
  });
  assert.equal(prefixDiff.open, true);

  // (b) 非 skills 热点文件按顶层目录判定：sync/ 同目录挡，scripts/ 不挡
  const syncCand = {
    ref: 'PraiseZhu/ai-workspace#315',
    repo: 'PraiseZhu/ai-workspace',
    scopes: ['sync/model-groups.routes.json'],
    dependencies: [],
  };
  const syncSameTop = checkCodeOverlapValve({
    candidate: syncCand,
    activeRoots: [{ ref: 'PraiseZhu/ai-workspace#257', repo: 'PraiseZhu/ai-workspace', scopes: ['sync/sync-fleet.mjs'] }],
    repoCardsByRepo: { 'PraiseZhu/ai-workspace': repoCard },
  });
  assert.equal(syncSameTop.open, false);
  assert.match(syncSameTop.reason, /\(b\)/);
  assert.match(syncSameTop.reason, /sync/);

  const syncDiffTop = checkCodeOverlapValve({
    candidate: syncCand,
    activeRoots: [{ ref: 'PraiseZhu/ai-workspace#257', repo: 'PraiseZhu/ai-workspace', scopes: ['scripts/sync.mjs'] }],
    repoCardsByRepo: { 'PraiseZhu/ai-workspace': repoCard },
  });
  assert.equal(syncDiffTop.open, true);

  // 根目录热点文件（无父目录）不会因 (b) 误挡子目录改动
  const rootHotDiff = checkCodeOverlapValve({
    candidate: { ref: 'PraiseZhu/ai-workspace#318', repo: 'PraiseZhu/ai-workspace', scopes: ['README.md'], dependencies: [] },
    activeRoots: [{ ref: 'PraiseZhu/ai-workspace#258', repo: 'PraiseZhu/ai-workspace', scopes: ['skills/video-studio/a.mjs'] }],
    repoCardsByRepo: { 'PraiseZhu/ai-workspace': repoCard },
  });
  assert.equal(rootHotDiff.open, true);

  // (a) glob 热点文件：候选与在推范围各自不重叠，但都与热点文件 glob 重叠 → 命中 (a)
  const globRuleA = checkCodeOverlapValve({
    candidate: { ref: 'PraiseZhu/ai-workspace#319', repo: 'PraiseZhu/ai-workspace', scopes: ['skills/glob-demo/A.md'], dependencies: [] },
    activeRoots: [{ ref: 'PraiseZhu/ai-workspace#259', repo: 'PraiseZhu/ai-workspace', scopes: ['skills/glob-demo/B.md'] }],
    repoCardsByRepo: { 'PraiseZhu/ai-workspace': repoCard },
  });
  assert.equal(globRuleA.open, false);
  assert.match(globRuleA.reason, /热点文件/);
  assert.match(globRuleA.reason, /\(a\)/);

  // SC3: 范围不相干，但开着的 PR 改动文件含热点文件 → 关，命中 (c)
  const sc3 = checkCodeOverlapValve({
    candidate,
    activeRoots: [
      {
        ref: 'PraiseZhu/project-skills#255',
        repo: 'PraiseZhu/project-skills',
        scopesByRepo: { 'PraiseZhu/ai-workspace': ['skills/video-studio/**'] },
        openPrFilesByRepo: { 'PraiseZhu/ai-workspace': ['skills/video-studio/SKILL.md', 'skills/approve-exec/SKILL.md'] },
      },
    ],
    repoCardsByRepo: { 'PraiseZhu/ai-workspace': repoCard },
  });
  assert.equal(sc3.open, false);
  assert.equal(sc3.unknown, false);
  assert.match(sc3.reason, /热点文件/);
  assert.match(sc3.reason, /\(c\)/);

  // (c) 跨仓总 issue 已无同仓开着子 issue 范围，但仍有同仓开着 PR 改到热点文件 → 关，命中 (c)
  const sc3CrossRepoPrOnly = checkCodeOverlapValve({
    candidate,
    activeRoots: [
      {
        ref: 'PraiseZhu/project-skills#255',
        repo: 'PraiseZhu/project-skills',
        scopesByRepo: {},
        openPrFilesByRepo: { 'PraiseZhu/ai-workspace': ['skills/approve-exec/SKILL.md'] },
      },
    ],
    repoCardsByRepo: { 'PraiseZhu/ai-workspace': repoCard },
  });
  assert.equal(sc3CrossRepoPrOnly.open, false);
  assert.match(sc3CrossRepoPrOnly.reason, /\(c\)/);

  // SC4: 在推总 issue 关联 PR 改动文件读取失败 → 记 unknown 并关，绝不放行
  const sc4 = checkCodeOverlapValve({
    candidate,
    activeRoots: [
      {
        ref: 'PraiseZhu/project-skills#255',
        repo: 'PraiseZhu/project-skills',
        scopesByRepo: { 'PraiseZhu/ai-workspace': ['skills/video-studio/**'] },
        openPrFilesLookupFailed: true,
        openPrFilesLookupError: 'simulated 502',
      },
    ],
    repoCardsByRepo: { 'PraiseZhu/ai-workspace': repoCard },
  });
  assert.equal(sc4.open, false);
  assert.equal(sc4.unknown, true);
  assert.match(sc4.reason, /^code_overlap_unknown/);
  assert.match(sc4.reason, /热点文件/);

  // SC4 跨仓回归：子 issue 已关或无范围（scopesByRepo 为空），但 childRepos 含目标仓且 PR 文件读取失败 → 仍须记 unknown 并关
  const sc4CrossRepoEmptyScope = checkCodeOverlapValve({
    candidate,
    activeRoots: [
      {
        ref: 'PraiseZhu/project-skills#255',
        repo: 'PraiseZhu/project-skills',
        scopesByRepo: {},
        childRepos: ['PraiseZhu/ai-workspace'],
        openPrFilesLookupFailed: true,
        openPrFilesLookupError: 'simulated 503',
      },
    ],
    repoCardsByRepo: { 'PraiseZhu/ai-workspace': repoCard },
  });
  assert.equal(sc4CrossRepoEmptyScope.open, false);
  assert.equal(sc4CrossRepoEmptyScope.unknown, true);
  assert.match(sc4CrossRepoEmptyScope.reason, /^code_overlap_unknown/);
  assert.match(sc4CrossRepoEmptyScope.reason, /热点文件/);

  // 同上场景若读取成功且未改热点文件 → 正常放行
  const sc4CrossRepoEmptyScopeOk = checkCodeOverlapValve({
    candidate,
    activeRoots: [
      {
        ref: 'PraiseZhu/project-skills#255',
        repo: 'PraiseZhu/project-skills',
        scopesByRepo: {},
        childRepos: ['PraiseZhu/ai-workspace'],
        openPrFilesByRepo: { 'PraiseZhu/ai-workspace': ['skills/video-studio/SKILL.md'] },
      },
    ],
    repoCardsByRepo: { 'PraiseZhu/ai-workspace': repoCard },
  });
  assert.equal(sc4CrossRepoEmptyScopeOk.open, true);
});
