// missed-demand-hook.mjs 单测：在临时目录里造一份最小 Cindy 会话库，验证三项命中、空窗跳过、游标推进与回退放行。
// 库里只放虚构 ID，不含真实会话、设备或账号。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdirSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  discoverDatabase,
  PRECHECK_MARKER,
  channelOf,
  parseArgs,
  readState,
  runHook,
  sessionRef,
} from '../scripts/missed-demand-hook.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/missed-demand-hook.mjs', import.meta.url));
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');

const BOT = 'bot_test_build';
const OTHER_BOT = 'bot_test_other';
const BUILD_SESSION = 'sess-build-main';
const NOW = Date.parse('2026-12-18T06:00:00Z');
const MIN = 60_000;
const HOUR = 3_600_000;

function makeDb(dir, sessions = [], { dropTable } = {}) {
  const file = join(dir, 'cindy-testaccount.db');
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, title TEXT, status TEXT, model TEXT, pending_model_choice TEXT,
      last_activity_at INTEGER, updated_at INTEGER, archived_at INTEGER,
      active_turn_started_at INTEGER, last_turn_ended_at INTEGER);
    CREATE TABLE bot_session_links (
      id TEXT PRIMARY KEY, bot_id TEXT, session_id TEXT, role TEXT, route_key TEXT,
      created_at INTEGER, archived_at INTEGER);`);
  const insS = db.prepare(`INSERT INTO sessions (id, title, status, model, pending_model_choice, last_activity_at, updated_at,
    archived_at, active_turn_started_at, last_turn_ended_at) VALUES (?,?,?,?,?,?,?,?,?,?)`);
  const insL = db.prepare('INSERT INTO bot_session_links (id, bot_id, session_id, role, route_key, created_at) VALUES (?,?,?,?,?,?)');
  const all = [
    { id: BUILD_SESSION, role: 'canonical', route: 'canonical', last: NOW - MIN },
    ...sessions,
  ];
  for (const s of all) {
    insS.run(s.id, s.title ?? '测试会话', s.status ?? 'active', s.model ?? 'deepseek/flash', s.pending ?? null,
      s.last, s.last, s.archivedAt ?? null, s.started ?? null, s.ended ?? null);
    insL.run(`l-${s.id}`, s.bot ?? BOT, s.id, s.role, s.route ?? null, 1);
  }
  if (dropTable) db.exec(`DROP TABLE ${dropTable}`);
  db.close();
  return file;
}

function opts(dir, db, extra = {}) {
  return {
    ...parseArgs([], {}),
    db,
    state: join(dir, 'state', 'missed-demand-hook.json'),
    buildSessionId: BUILD_SESSION,
    now: String(NOW),
    ...extra,
  };
}

function withDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'missed-demand-hook-'));
  try { return fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('SC1 三项均为空 → exit 2，输出 CINDY_PRECHECK_OK，不写游标', () => withDir((dir) => {
  const db = makeDb(dir, [
    // 只有主会话近期活动、routine 自动化近期活动、别的伙伴的线程、闲置不足 6 小时的群、已切 Neon 的飞书渠道、已归档的旧群
    { id: 'r1', role: 'routine', route: 'routine:x', last: NOW - 5 * MIN },
    { id: 'o1', role: 'thread', route: 'dm-thread:a:b', last: NOW - 5 * MIN, bot: OTHER_BOT },
    { id: 'g1', role: 'group', route: 'group:g:access:owner:1:thread:t', last: NOW - 3 * HOUR },
    { id: 'c1', role: 'channel', route: 'im:feishu:app:g:chat', last: NOW - 30 * HOUR, model: 'gemini-4-neon' },
    { id: 'c2', role: 'channel', route: 'im:wechat:acct', last: NOW - 30 * HOUR, model: 'claude-opus', pending: '{"model":"gemini-4-neon"}' },
    { id: 'c3', role: 'channel', route: 'im:x:official:acct', last: NOW - 30 * HOUR, model: 'claude-opus' },
    { id: 'g2', role: 'group', route: 'group:g:access:owner:2', last: NOW - 30 * HOUR, status: 'archived' },
  ]);
  const before = readFileSync(db);
  const o = opts(dir, db);
  const r = runHook(o);
  assert.equal(r.exitCode, 2, JSON.stringify(r));
  assert.equal(r.marker, true);
  assert.equal(r.summary.wake, false);
  assert.deepEqual(r.summary.counts, { threads: 0, idleGroups: 0, channelModel: 0 });
  assert.equal(existsSync(o.state), false, '空窗不写游标');
  assert.deepEqual(readFileSync(db), before, '不改库');
}));

test('SC1 近期非 canonical 线程会话 → exit 0，摘要脱敏（无会话 ID、无标题），游标推进后同一活动不再唤醒', () => withDir((dir) => {
  const db = makeDb(dir, [
    { id: 'thread-secret-id', title: '机密标题', role: 'channel', route: 'im:slack:ws:c:t:th', last: NOW - 20 * MIN, model: 'gemini-4-neon' },
  ]);
  const o = opts(dir, db, { channels: ['feishu', 'wechat'] });
  const r = runHook(o);
  assert.equal(r.exitCode, 0);
  assert.equal(r.marker, true);
  assert.deepEqual(r.summary.reasons, ['recent_thread_activity']);
  assert.equal(r.summary.threads[0].channel, 'slack');
  assert.equal(r.summary.threads[0].ref, sessionRef('thread-secret-id'));
  const text = JSON.stringify(r.summary);
  assert.ok(!text.includes('thread-secret-id') && !text.includes('机密标题'), text);
  const st = readState(o.state);
  assert.equal(st.threadWatermarkMs, NOW - 20 * MIN);

  // 下一轮（1 小时后，活动距今 80 分钟，仍在 130 分钟回看窗内）：只靠游标挡住，同一条活动不再唤醒
  const r2 = runHook({ ...o, now: String(NOW + HOUR) });
  assert.equal(r2.exitCode, 2, JSON.stringify(r2.summary));
  // 对照：没有游标时同一时刻会唤醒，证明上面是游标在起作用
  const fresh = runHook({ ...o, state: join(dir, 'state', 'fresh.json'), now: String(NOW + HOUR) });
  assert.equal(fresh.exitCode, 0, JSON.stringify(fresh.summary));
}));

test('SC1 游标之后有新活动 → 再次唤醒并把游标推到新活动', () => withDir((dir) => {
  const first = makeDb(mkdtempSync(join(dir, 'a-')), [
    { id: 't1', role: 'thread', route: 'dm-thread:a:b', last: NOW - 20 * MIN },
  ]);
  const o = opts(dir, first);
  assert.equal(runHook(o).exitCode, 0);
  const second = makeDb(mkdtempSync(join(dir, 'b-')), [
    { id: 't1', role: 'thread', route: 'dm-thread:a:b', last: NOW + 30 * MIN },
  ]);
  const r = runHook({ ...o, db: second, now: String(NOW + HOUR) });
  assert.equal(r.exitCode, 0, JSON.stringify(r.summary));
  assert.equal(readState(o.state).threadWatermarkMs, NOW + 30 * MIN);
}));

test('SC1 闲置超 6 小时的群会话 → exit 0；运行中或已归档的不算', () => withDir((dir) => {
  const db = makeDb(dir, [
    { id: 'g-idle', role: 'group', route: 'group:g:access:owner:3:thread:t', last: NOW - 7 * HOUR },
    { id: 'g-running', role: 'group', route: 'group:g:access:owner:4', last: NOW - 8 * HOUR, started: NOW - 8 * HOUR, ended: NOW - 9 * HOUR },
    { id: 'g-arch', role: 'group', route: 'group:g:access:owner:5', last: NOW - 9 * HOUR, status: 'archived' },
  ]);
  const r = runHook(opts(dir, db));
  assert.equal(r.exitCode, 0);
  assert.deepEqual(r.summary.reasons, ['idle_group_sessions']);
  assert.equal(r.summary.idleGroups.length, 1);
  assert.equal(r.summary.idleGroups[0].ref, sessionRef('g-idle'));
  assert.equal(r.summary.idleGroups[0].idleHours, 7);
}));

test('SC1 飞书/微信渠道会话没切目标模型 → exit 0；24 小时内同一会话只唤醒一次', () => withDir((dir) => {
  const db = makeDb(dir, [
    { id: 'ch-wx', role: 'channel', route: 'im:wechat:acct', last: NOW - 30 * HOUR, model: 'claude-opus-5-5' },
  ]);
  const o = opts(dir, db);
  const r = runHook(o);
  assert.equal(r.exitCode, 0);
  assert.deepEqual(r.summary.reasons, ['channel_model_not_switched']);
  assert.deepEqual(r.summary.channelModel.map((c) => [c.channel, c.model]), [['wechat', 'claude-opus-5-5']]);
  assert.equal(runHook({ ...o, now: String(NOW + 2 * HOUR) }).exitCode, 2);
  assert.equal(runHook({ ...o, now: String(NOW + 25 * HOUR) }).exitCode, 0, '超过 24 小时再提醒');
}));

test('SC1 库缺失、库损坏、表结构缺失、游标损坏、BUILD 主会话不在本机 → 回退放行 exit 0，不输出 CINDY_PRECHECK_OK', () => withDir((dir) => {
  const cases = [];
  cases.push(['db_missing', opts(dir, join(dir, 'nope', 'cindy-x.db'))]);

  const corrupt = join(dir, 'cindy-corrupt.db');
  writeFileSync(corrupt, 'this is not a sqlite database at all, just garbage bytes '.repeat(200));
  cases.push(['db_unreadable', opts(dir, corrupt)]);

  const noLinks = makeDb(mkdtempSync(join(dir, 'schema-')), [], { dropTable: 'bot_session_links' });
  cases.push(['schema_missing', opts(dir, noLinks)]);

  const okDb = makeDb(mkdtempSync(join(dir, 'ok-')), []);
  const badState = join(dir, 'bad-state.json');
  writeFileSync(badState, '{not json');
  cases.push(['state_corrupt', opts(dir, okDb, { state: badState })]);
  const badShape = join(dir, 'bad-shape.json');
  writeFileSync(badShape, JSON.stringify({ schemaVersion: 1, threadWatermarkMs: 'x', channelNotified: {} }));
  cases.push(['state_corrupt', opts(dir, okDb, { state: badShape })]);

  cases.push(['build_session_not_local', opts(dir, okDb, { buildSessionId: 'sess-elsewhere' })]);
  cases.push(['config_missing', opts(dir, okDb, { buildSessionId: null })]);

  for (const [reason, o] of cases) {
    const env = { AI_WORKSPACE_LOCAL_VALUES: join(dir, 'missing-local-values.json') };
    const r = runHook(o, { env });
    assert.equal(r.exitCode, 0, `${reason}: ${JSON.stringify(r)}`);
    assert.notEqual(r.exitCode, 2);
    assert.equal(r.marker, false, reason);
    assert.equal(r.summary.fallback, true);
    assert.equal(r.summary.reason, reason, JSON.stringify(r.summary));
  }
  assert.equal(readFileSync(badState, 'utf8'), '{not json', '损坏的游标原样保留，不被覆盖');
}));

test('CLI：空窗 exit 2 末行 CINDY_PRECHECK_OK；命中 exit 0；库缺失 exit 0 且无标记；未知参数 exit 1', () => withDir((dir) => {
  const run = (args, env = {}) => spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    timeout: 20_000,
    env: { ...process.env, AI_WORKSPACE_LOCAL_VALUES: join(dir, 'none.json'), CINDY_DB_PATH: '', ...env },
  });
  const quiet = makeDb(mkdtempSync(join(dir, 'q-')), []);
  const base = ['--state', join(dir, 's.json'), '--build-session', BUILD_SESSION, '--now', String(NOW)];
  const r1 = run(['--db', quiet, ...base]);
  assert.equal(r1.status, 2, r1.stderr);
  const lines1 = r1.stdout.trim().split('\n');
  assert.equal(lines1.at(-1), PRECHECK_MARKER);
  assert.equal(JSON.parse(lines1[0]).wake, false);
  assert.ok(!/ExperimentalWarning/.test(r1.stderr), r1.stderr);

  const hit = makeDb(mkdtempSync(join(dir, 'h-')), [
    { id: 'g-idle', role: 'group', route: 'group:g:access:owner:3', last: NOW - 10 * HOUR },
  ]);
  const r2 = run(['--db', hit, ...base]);
  assert.equal(r2.status, 0, r2.stderr);
  assert.equal(r2.stdout.trim().split('\n').at(-1), PRECHECK_MARKER);

  const r3 = run(['--db', join(dir, 'missing.db'), ...base]);
  assert.equal(r3.status, 0);
  assert.ok(!r3.stdout.includes(PRECHECK_MARKER));
  assert.equal(JSON.parse(r3.stdout.trim()).reason, 'db_missing');
  assert.match(r3.stderr, /回退放行/);

  const r4 = run(['--bogus']);
  assert.equal(r4.status, 1);
}));

test('活跃 WAL 库（宿主正开着写）也能只读读到最新已提交数据，不改主库文件', () => withDir((dir) => {
  const file = makeDb(dir, []);
  const writer = new DatabaseSync(file);
  try {
    writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;');
    writer.prepare(`INSERT INTO sessions (id, status, model, last_activity_at, updated_at) VALUES ('w1','active','m',?,?)`).run(NOW - 10 * MIN, NOW - 10 * MIN);
    writer.prepare(`INSERT INTO bot_session_links (id, bot_id, session_id, role, route_key, created_at) VALUES ('lw1',?,'w1','group','group:g:access:owner:9',1)`).run(BOT);
    assert.ok(existsSync(`${file}-wal`));
    const before = readFileSync(file);
    const r = runHook(opts(dir, file));
    assert.equal(r.exitCode, 0, JSON.stringify(r));
    assert.deepEqual(r.summary.reasons, ['recent_thread_activity']);
    assert.deepEqual(readFileSync(file), before);
  } finally {
    writer.close();
  }
}));

test('工具函数：渠道识别', () => {
  assert.equal(channelOf('im:feishu:app:g:c', 'channel'), 'feishu');
  assert.equal(channelOf('im:wechat:a', 'channel'), 'wechat');
  assert.equal(channelOf('group:x:access:owner:1', 'group'), 'cindy-group');
  assert.equal(channelOf('dm-thread:a:b', 'thread'), 'dm-thread');
  assert.equal(channelOf(null, 'thread'), 'thread');
});

test('收件和派工忽略空库，两个非空库仍拒绝', async () => {
  const { discoverCindyDbFile } = await import('../../video-studio/scripts/lib/dispatch.mjs');
  withDir(dir => {
    const data = join(dir, 'CindyGlobal');
    mkdirSync(data);
    const db = join(data, 'cindy-real.db');
    const empty = join(data, 'cindy-empty.db');
    writeFileSync(db, 'fixture');
    writeFileSync(empty, '');
    const discover = [
      () => discoverDatabase({ appDataDir: dir, env: {} }),
      () => discoverCindyDbFile({ cindyDataDir: data, env: {} }),
    ];
    for (const fn of discover) assert.equal(fn(), db);
    writeFileSync(empty, 'second');
    for (const fn of discover) assert.throws(fn, /多个|2 个/);
  });
});
