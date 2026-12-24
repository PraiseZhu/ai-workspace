import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  allowedReviewRoutes,
  auditDispatches,
  buildRemoteAuditShellCommand,
  checkMissingRouteFallback,
  deviceHasRoute,
  formatAuditReport,
  hasMissingRouteReason,
  loadRouteCatalog,
  parseUserOverride,
  runRemoteAudit,
} from '../scripts/route-audit.mjs';
import { dailyRouteAudit } from '../../build-accept/scripts/context-watch.mjs';

const CLI = fileURLToPath(new URL('../scripts/route-audit.mjs', import.meta.url));
const PC_DEVICE_ID = 'a'.repeat(64);
const M3_DEVICE_ID = 'b'.repeat(64);
const SG_DEVICE_ID = 'c'.repeat(64);

function makeLocalValues(dir) {
  const path = join(dir, 'local-values.json');
  writeFileSync(path, JSON.stringify({
    device_ids: {
      'praise-playstation': PC_DEVICE_ID,
      m3max: M3_DEVICE_ID,
      'sg-cindy': SG_DEVICE_ID,
    },
  }));
  return path;
}

function makeDb(dir, name = 'cindy-test.db', rows = []) {
  const file = join(dir, name);
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE sessions(id TEXT PRIMARY KEY);
    CREATE TABLE messages(session_id TEXT, role TEXT, content TEXT, tool_use_id TEXT, agent_meta TEXT, created_at INTEGER, rewind_at INTEGER);
    INSERT INTO sessions VALUES ('lead-1');
  `);
  const ins = db.prepare('INSERT INTO messages VALUES (?,?,?,?,?,?,NULL)');
  for (const r of rows) {
    ins.run(
      r.session_id ?? 'lead-1',
      r.role ?? 'tool_use',
      typeof r.content === 'string' ? r.content : JSON.stringify(r.content),
      r.tool_use_id ?? null,
      r.agent_meta ? JSON.stringify(r.agent_meta) : null,
      r.created_at,
    );
  }
  db.close();
  return file;
}

test('#523 SC5：自查列出直接写死型号的审查员/测试员与新建会话，没有漏网时默认输出为空', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'route-audit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lv = makeLocalValues(dir);
  const now = Date.parse('2026-12-24T08:00:00Z');
  const recent = now - 3600 * 1000;
  const old = now - 48 * 3600 * 1000;

  // 1) 全走路由 + 给已有会话发消息 + 超过 24 小时的旧记录 → 0 漏网，默认文本输出为空
  const cleanDir = join(dir, 'clean');
  mkdtempSync(join(dir, 'clean-'));
  const cDir = mkdtempSync(join(dir, 'c-'));
  makeDb(cDir, 'cindy-clean.db', [
    {
      tool_use_id: 'call-1',
      created_at: recent,
      content: {
        toolName: 'mcp__cindy_orca__create_workers',
        input: {
          workers: [
            { role: 'reviewer', label: 'rev-1', model_group: 'praise-review', initial_task: '审 PR' },
            { role: 'tester', label: 'e2e-1', model_group: 'praise-e2e', initial_task: '测 PR' },
          ],
        },
      },
    },
    {
      tool_use_id: 'call-2',
      created_at: recent,
      content: {
        toolName: 'mcp__cindy_helper__call_tool',
        input: { name: 'send_to_session', args: { target_session_id: 'existing-sess', message: '续跑' } },
      },
    },
    {
      tool_use_id: 'call-3',
      created_at: recent,
      content: {
        toolName: 'mcp:cindy_helper:call_tool',
        input: { name: 'send_to_session', args: {} },
      },
    },
    {
      tool_use_id: 'call-old',
      created_at: old,
      content: {
        toolName: 'mcp:cindy_orca:create_worker',
        input: { role: 'reviewer', label: 'old-leak', agent: 'acp', model: 'gemini-4-neon', initial_task: '旧记录' },
      },
    },
  ]);

  const cleanCli = spawnSync(process.execPath, [
    CLI, '--db-dir', cDir, '--local-values', lv, '--now', String(now),
  ], { encoding: 'utf8' });
  assert.equal(cleanCli.status, 0, cleanCli.stderr);
  assert.equal(cleanCli.stdout, '', '没有漏网时输出必须为空');

  // 2) 出现直接写死 Neon / Carbon / DeepSeek 的派工 → 列出并脱敏
  const leakDir = mkdtempSync(join(dir, 'l-'));
  makeDb(leakDir, 'cindy-leak.db', [
    {
      tool_use_id: 'l-1',
      created_at: recent,
      content: {
        toolName: 'mcp:cindy_orca:create_worker',
        input: { role: 'reviewer', label: 'rev-neon', agent: 'acp', model: 'gemini-4-neon', initial_task: '直接写 Neon' },
      },
    },
    {
      tool_use_id: 'l-2',
      created_at: recent,
      content: {
        toolName: 'mcp__cindy_orca__create_workers',
        input: {
          workers: [
            { role: 'reviewer', label: 'rev-carbon', agent: 'acp', model: 'gemini-4-carbon', initial_task: '直接写 Carbon' },
            { role: 'tester', label: 'e2e-ds', agent: 'pi', model: 'deepseek/deepseek-flash:discount', initial_task: '直接写 DeepSeek' },
          ],
        },
      },
    },
    {
      tool_use_id: 'l-3',
      created_at: recent,
      content: {
        toolName: 'mcp__cindy_helper__call_tool',
        input: { name: 'send_to_session', args: { title: '手派审查', agent_kind: 'acp', model: 'gemini-4-carbon', message: '直接派' } },
      },
    },
  ]);

  const leakJson = spawnSync(process.execPath, [
    CLI, '--db-dir', leakDir, '--local-values', lv, '--now', String(now), '--json',
  ], { encoding: 'utf8' });
  assert.equal(leakJson.status, 0, leakJson.stderr);
  const parsed = JSON.parse(leakJson.stdout);
  assert.equal(parsed.summary.leak_count, 4);
  assert.equal(parsed.summary.by_bucket['reviewer | gemini-4-neon | acp'], 1);
  assert.equal(parsed.summary.by_bucket['reviewer | gemini-4-carbon | acp'], 1);
  assert.equal(parsed.summary.by_bucket['tester | deepseek/deepseek-flash:discount | pi'], 1);
  assert.equal(parsed.summary.by_bucket['session | gemini-4-carbon | acp'], 1);

  const leakText = spawnSync(process.execPath, [
    CLI, '--db-dir', leakDir, '--local-values', lv, '--now', String(now),
  ], { encoding: 'utf8' });
  assert.equal(leakText.status, 0);
  assert.match(leakText.stdout, /发现 4 条未走智能路由/);
  assert.doesNotMatch(leakText.stdout, new RegExp(PC_DEVICE_ID));
  void cleanDir;
});

test('#523 SC8：第 2 种允许派法（目标机缺路由+候选内型号+写明原因）单列不算漏网；缺任一样判为漏网', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'route-audit-sc8-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lv = makeLocalValues(dir);
  const catalog = loadRouteCatalog({ localValuesPath: lv });
  const now = Date.parse('2026-12-24T08:00:00Z');
  const recent = now - 1000;

  // 仅包含合法第 2 种回退 → leaks 为空、allowed_fallbacks 单独列出、默认文本输出为空
  const okDir = mkdtempSync(join(dir, 'ok-'));
  makeDb(okDir, 'cindy-ok.db', [
    {
      tool_use_id: 'win-ok',
      created_at: recent,
      content: {
        toolName: 'mcp__cindy_helper__call_tool',
        input: {
          name: 'send_to_session',
          args: {
            device: PC_DEVICE_ID,
            title: 'SC5 Windows 真机手测',
            agent_kind: 'claude-code',
            model: 'deepseek/deepseek-flash:discount',
            message: '跨机缺路由：PC 无 praise-handtest\n执行 Windows 真机手测。',
          },
        },
      },
    },
  ]);

  const okRes = auditDispatches({ dbDirs: [okDir], hours: 24, now, catalog });
  assert.equal(okRes.leaks.length, 0);
  assert.equal(okRes.allowed_fallbacks.length, 1);
  assert.equal(okRes.allowed_fallbacks[0].fallback_route, 'praise-handtest');
  assert.equal(okRes.allowed_fallbacks[0].target_device, 'PC');
  assert.equal(formatAuditReport(okRes), '', '只有允许回退、无漏网时默认输出为空');
  assert.match(formatAuditReport(okRes, { showAllowed: true }), /允许回退（不算漏网，共 1 条）/);

  // 三样缺任一样 → 全都拒绝（计入漏网）
  const cases = [
    {
      name: '型号不在候选里',
      args: {
        device: PC_DEVICE_ID,
        title: 'bad-model',
        agent_kind: 'acp',
        model: 'gemini-4-carbon',
        message: '跨机缺路由：PC 无 praise-handtest',
      },
      expect: /不在路由/,
    },
    {
      name: '目标电脑本身就有该路由（M3 MAX 或 SG-Cindy 有 praise-handtest）',
      args: {
        device: SG_DEVICE_ID,
        title: 'has-route',
        agent_kind: 'claude-code',
        model: 'deepseek/deepseek-flash:discount',
        message: '跨机缺路由：sg-cindy 无 praise-handtest',
      },
      expect: /已有路由/,
    },
    {
      name: '派发说明缺少固定说明行（且提示直接给出应写原文）',
      args: {
        device: PC_DEVICE_ID,
        title: 'no-reason',
        agent_kind: 'claude-code',
        model: 'deepseek/deepseek-flash:discount',
        message: '帮我跑一下 Windows 导出测试。',
      },
      expect: /派发说明缺少固定行「跨机缺路由：PC 无 praise-handtest」/,
    },
  ];
  for (const c of cases) {
    const check = checkMissingRouteFallback({
      targetDevice: c.args.device,
      model: c.args.model,
      harness: c.args.agent_kind,
      message: c.args.message,
    }, ['praise-handtest'], catalog);
    assert.equal(check.ok, false, c.name);
    assert.match(check.missing.join('；'), c.expect, c.name);
  }

  const badDir = mkdtempSync(join(dir, 'bad-'));
  makeDb(badDir, 'cindy-bad.db', cases.map((c, idx) => ({
    tool_use_id: `bad-${idx}`,
    created_at: recent - idx,
    content: {
      toolName: 'mcp__cindy_helper__call_tool',
      input: { name: 'send_to_session', args: c.args },
    },
  })));
  const badRes = auditDispatches({ dbDirs: [badDir], hours: 24, now, catalog });
  assert.equal(badRes.allowed_fallbacks.length, 0);
  assert.equal(badRes.leaks.length, 3);
});

test('#523 查不到宿主库时退出码 2（不静默放行），--help 退出 0', (t) => {
  const emptyDir = mkdtempSync(join(tmpdir(), 'route-audit-empty-'));
  t.after(() => rmSync(emptyDir, { recursive: true, force: true }));
  const missing = spawnSync(process.execPath, [CLI, '--db-dir', emptyDir], { encoding: 'utf8' });
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /未找到可读取的宿主会话库/);

  const help = spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /用法：/);
});

test('#523 纯规则辅助：审查路由同侧只升不降，用户点名例外缺任一项拒绝', () => {
  assert.deepEqual(allowedReviewRoutes('praise-review-deep'), ['praise-review-deep']);
  assert.deepEqual(allowedReviewRoutes('praise-review-deep-agy'), ['praise-review-deep-agy']);
  assert.deepEqual(allowedReviewRoutes('praise-review'), ['praise-review', 'praise-review-deep']);
  assert.deepEqual(allowedReviewRoutes('praise-review-agy'), ['praise-review-agy', 'praise-review-deep-agy']);
  assert.deepEqual(allowedReviewRoutes('praise-review-light'), ['praise-review-light', 'praise-review', 'praise-review-deep']);

  assert.equal(parseUserOverride({}), null);
  assert.deepEqual(
    parseUserOverride({ quote: '这次用 Carbon 审', at: '2026-12-23T10:30:00+08:00' }),
    { quote: '这次用 Carbon 审', at: '2026-12-23T10:30:00+08:00' },
  );
  assert.throws(() => parseUserOverride({ quote: '这次用 Carbon 审' }), /缺一不可/);
  assert.throws(() => parseUserOverride({ at: '2026-12-23T10:30:00+08:00' }), /缺一不可/);
  assert.throws(() => parseUserOverride({ quote: 'x', at: '昨天' }), /合法的日期时间/);
});

test('#523 context-watch 每日路由自查：运行中不插话，同天去重，无漏网静默，有漏网输出提醒', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cw-audit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stateFile = join(dir, 'context-watch.state');
  const day1 = Date.parse('2026-12-24T02:00:00Z');
  const day1Later = Date.parse('2026-12-24T06:00:00Z');
  const day2 = Date.parse('2026-12-25T02:00:00Z');
  let calls = 0;

  assert.equal(dailyRouteAudit(stateFile, { running: true, now: day1, runAudit: () => { calls++; return 'leak'; } }), '');
  assert.equal(calls, 0);

  const first = dailyRouteAudit(stateFile, { running: false, now: day1, runAudit: () => { calls++; return '[路由自查] 发现 1 条'; } });
  assert.match(first, /\[巡检\] 每日路由自查（2026-12-24）/);
  assert.equal(calls, 1);

  assert.equal(dailyRouteAudit(stateFile, { running: false, now: day1Later, runAudit: () => { calls++; return 'dup'; } }), '');
  assert.equal(calls, 1);

  assert.equal(dailyRouteAudit(stateFile, { running: false, now: day2, runAudit: () => { calls++; return ''; } }), '');
  assert.equal(calls, 2);
});

test('#523 回归：未定义 praise-*/video-* 路由记为漏网、deviceHasRoute 区分视频路由、跨机回退拒绝纯方法词', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'route-audit-reg-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lv = makeLocalValues(dir);
  const catalog = loadRouteCatalog({ localValuesPath: lv });
  const now = Date.parse('2026-12-24T08:00:00Z');

  // 1) 未定义路由（含拼写错误）不得计入 routed，必须进入 leaks
  makeDb(dir, 'cindy-typo.db', [
    {
      tool_use_id: 'typo-1',
      created_at: now - 1000,
      content: {
        toolName: 'mcp__cindy_orca__create_worker',
        input: { role: 'reviewer', label: 'typo', model_group: 'praise-reveiw-typo', initial_task: '审' },
      },
    },
    {
      tool_use_id: 'typo-2',
      created_at: now - 2000,
      content: {
        toolName: 'mcp__cindy_orca__create_worker',
        input: { role: 'reviewer', label: 'madeup', model_group: 'video-made-up', initial_task: '审' },
      },
    },
  ]);
  const res = auditDispatches({ dbDirs: [dir], hours: 24, now, catalog });
  assert.equal(res.routed, 0);
  assert.equal(res.leaks.length, 2);
  assert.match(res.leaks[0].reason, /传入未定义路由/);

  // 2) deviceHasRoute 按 video-routes.json 区分主路由与视频路由（m3max 无 video-make，m4-pro 有）
  assert.equal(deviceHasRoute(catalog, 'm3max', 'praise-handtest'), true);
  assert.equal(deviceHasRoute(catalog, 'm3max', 'video-make'), false);
  assert.equal(deviceHasRoute(catalog, 'm4-pro', 'video-make'), true);
  assert.equal(deviceHasRoute(catalog, 'praise-playstation', 'praise-handtest'), false);

  // 3) 仅认单独成行的「跨机缺路由：<目标机别名> 无 <路由 id>」；三轮出现过的自然语言绕法全部拒绝
  for (const badMsg of [
    '按 praise-handtest 路由显式传候选型号。',
    '按 praise-handtest 路由回退。',
    '跨机使用 praise-handtest 候选型号。',
    '直接传 deepseek-flash，无需 model_group',
    '无问题，按 praise-handtest 传候选',
    '直接传 deepseek-flash，没有 model_group',
    '没有走 praise-handtest，直接传候选',
    '没有写 praise-handtest 说明，直接传候选',
    '无路由问题，按 praise-handtest 传候选',
    'Playstation 本机无 praise-handtest 路由，按第 6 条显式传候选型号。',
    '说明：跨机缺路由：PC 无 praise-handtest',
    `跨机缺路由：${PC_DEVICE_ID} 无 praise-handtest`,
    '跨机缺路由：m4-pro 无 praise-handtest',
    '跨机缺路由：PC 无 praise-e2e',
  ]) {
    assert.equal(hasMissingRouteReason(badMsg, 'praise-handtest', { catalog, targetDevice: PC_DEVICE_ID }), false, badMsg);
    const fb = checkMissingRouteFallback({
      targetDevice: PC_DEVICE_ID,
      model: 'deepseek/deepseek-flash:discount',
      harness: 'claude-code',
      message: badMsg,
    }, ['praise-handtest'], catalog);
    assert.equal(fb.ok, false, badMsg);
    assert.match(fb.missing.join('；'), /派发说明缺少固定行「跨机缺路由：PC 无 praise-handtest」/, badMsg);
  }
});

test('#523 回归：远端 SSH 自动查找 node（非登录环境可用），缺 node 明确报错且不与无漏网混淆', () => {
  const cmd = buildRemoteAuditShellCommand('m3max', 24);
  assert.match(cmd, /command -v node/);
  assert.match(cmd, /\/opt\/homebrew\/bin\/node/);
  assert.match(cmd, /zsh -lc/);
  assert.match(cmd, /REMOTE_NODE_MISSING/);

  // 正常路径：exec 收到的是完整探查命令而不是裸 node
  let seenArgs = null;
  const ok = runRemoteAudit('m3max', 24, (bin, args) => {
    assert.equal(bin, 'ssh');
    seenArgs = args;
    return JSON.stringify({
      ok: true, hours: 24, scanned: 10, routed: 10, leaks: [], allowed_fallbacks: [],
      summary: { scanned: 10, routed: 10, leak_count: 0, allowed_fallback_count: 0, by_bucket: {} },
    });
  });
  assert.equal(ok.ok, true);
  assert.equal(seenArgs.includes('node'), false, '不得直接传裸 node 给非登录 ssh');

  // 缺 node 时抛明确错误，不返回空或 0 漏网
  assert.throws(() => runRemoteAudit('m3max', 24, () => {
    const err = new Error('exit 127');
    err.status = 127;
    err.stderr = 'REMOTE_NODE_MISSING: 远端主机缺少 node';
    throw err;
  }), /远端主机 m3max 缺少 node/);
});

test('#523 回归：远端巡检失败当天可重试且不每半小时重复提醒 BUILD，恢复后记完成并报新增漏网', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cw-retry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stateFile = join(dir, 'context-watch.state');
  const t1 = Date.parse('2026-12-24T01:00:00Z');
  const t2 = Date.parse('2026-12-24T01:30:00Z');
  const t3 = Date.parse('2026-12-24T02:00:00Z');
  const t4 = Date.parse('2026-12-24T02:30:00Z');
  let calls = 0;

  // 第 1 次：本机查出漏网（记已查）+ 远端缺 node 失败 → 提醒 1 次，不标记完成
  const r1 = dailyRouteAudit(stateFile, {
    running: false,
    now: t1,
    runAudit: ({ completedHosts }) => {
      calls += 1;
      assert.deepEqual(completedHosts, []);
      return {
        complete: false,
        completedHosts: ['local:m4-pro'],
        sections: [
          { key: 'local:m4-pro', text: '[路由自查] 本机发现 1 条漏网（共扫描 188 条）' },
          { key: 'remote-error:m3max:missing-node', text: '远端主机（m3max）路由自查未完成：缺少 node' },
        ],
      };
    },
  });
  assert.match(r1, /本机发现 1 条漏网/);
  assert.match(r1, /缺少 node/);
  assert.equal(calls, 1);

  // 第 2 次（30 分钟后）：本机已在 completedHosts 中不再重复提醒（即便文本略有漂移也不重报），远端仍失败去重静默
  const r2 = dailyRouteAudit(stateFile, {
    running: false,
    now: t2,
    runAudit: ({ completedHosts }) => {
      calls += 1;
      assert.deepEqual(completedHosts, ['local:m4-pro']);
      return {
        complete: false,
        completedHosts: ['local:m4-pro'],
        sections: [
          { key: 'local:m4-pro', text: '[路由自查] 本机发现 1 条漏网（共扫描 189 条）' },
          { key: 'remote-error:m3max:missing-node', text: '远端主机（m3max）路由自查未完成：缺少 node' },
        ],
      };
    },
  });
  assert.equal(r2, '', '本机已报过且远端同类失败同天不每半小时重复提醒 BUILD');
  assert.equal(calls, 2, '远端未成功时当天必须继续重试');

  // 第 3 次：远端恢复并查出漏网 → 只报远端新增漏网，并标记当天完成
  const r3 = dailyRouteAudit(stateFile, {
    running: false,
    now: t3,
    runAudit: ({ completedHosts }) => {
      calls += 1;
      assert.deepEqual(completedHosts, ['local:m4-pro']);
      return {
        complete: true,
        completedHosts: ['local:m4-pro', 'remote:m3max'],
        sections: [{ key: 'remote:m3max', text: '[路由自查] 近 24 小时发现 2 条未走智能路由的派工' }],
      };
    },
  });
  assert.match(r3, /发现 2 条未走智能路由/);
  assert.doesNotMatch(r3, /本机发现 1 条漏网/);
  assert.equal(calls, 3);

  // 第 4 次：当天已完成 → 不再重跑
  const r4 = dailyRouteAudit(stateFile, {
    running: false,
    now: t4,
    runAudit: () => { calls += 1; return { complete: true, sections: [] }; },
  });
  assert.equal(r4, '');
  assert.equal(calls, 3);
});

test('#523 复审回归：跨机缺路由固定说明行精确匹配目标机别名与路由 id，三轮绕法全部拒绝', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'route-line-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const catalog = loadRouteCatalog({ localValuesPath: makeLocalValues(dir) });

  // 合法固定行（主别名 PC 或对应设备键 praise-playstation，单独成行）→ 通过
  assert.equal(hasMissingRouteReason('跨机缺路由：PC 无 praise-handtest', 'praise-handtest', { catalog, targetDevice: PC_DEVICE_ID }), true);
  assert.equal(hasMissingRouteReason('任务说明\n跨机缺路由：praise-playstation 无 praise-handtest\n执行测试', 'praise-handtest', { catalog, targetDevice: PC_DEVICE_ID }), true);

  // 三轮出现过的自然语言绕法、写错目标机、写错路由、未单独成行 → 全部拒绝
  for (const bad of [
    '按 praise-handtest 路由显式传候选型号。',
    '直接传 deepseek-flash，无需 model_group',
    '无问题，按 praise-handtest 传候选',
    '直接传 deepseek-flash，没有 model_group',
    '没有走 praise-handtest，直接传候选',
    '没有写 praise-handtest 说明，直接传候选',
    '无路由问题，按 praise-handtest 传候选',
    'Windows 本机无 praise-handtest 路由，按规则传候选',
    '跨机缺路由：m4-pro 无 praise-handtest',
    '跨机缺路由：PC 无 praise-e2e',
    '附注 跨机缺路由：PC 无 praise-handtest',
  ]) {
    assert.equal(hasMissingRouteReason(bad, 'praise-handtest', { catalog, targetDevice: PC_DEVICE_ID }), false, bad);
  }
});
