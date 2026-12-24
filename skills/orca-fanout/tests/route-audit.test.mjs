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
  checkMissingRouteFallback,
  formatAuditReport,
  loadRouteCatalog,
  parseUserOverride,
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
            message: 'Playstation 本机无 praise-handtest 路由，按 orca-model-routing-detail.md 第 6 条显式选用候选型号。',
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
        message: 'Playstation 本机无 praise-handtest 路由，按第 6 条显式传型号。',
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
        message: '无 praise-handtest 路由，按第 6 条显式传候选型号。',
      },
      expect: /已有路由/,
    },
    {
      name: '派发说明没写原因',
      args: {
        device: PC_DEVICE_ID,
        title: 'no-reason',
        agent_kind: 'claude-code',
        model: 'deepseek/deepseek-flash:discount',
        message: '帮我跑一下 Windows 导出测试。',
      },
      expect: /派发说明未写明/,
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
