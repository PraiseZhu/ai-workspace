// event.mjs：v3 协议事件的唯一写通道（PraiseZhu/approve-exec#104 SC1–SC4，#107 的 prereview 类型）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EVENT_TYPES, toEventId, emit, list, parseEvents, reviewDelivery } from '../scripts/event.mjs';
import { selectChildEvents } from '../scripts/lib/reconcile-rules.mjs';
import { ghAuthors } from '../scripts/lib/github.mjs';
import { activeDispatch, batchStatus, claim, release, unarchivedSessions } from '../scripts/batch.mjs';
import { REPO, LOGIN, commentsKey, ghFrom, parentFixture } from './fixtures/issues/build.mjs';

const A = `${REPO}#11`;
const HEAD = 'a'.repeat(40);
const NOW = '2026-11-14T02:00:00.000Z';
const note476 = [
  '时序和并发|src/sync/status.ts:12|旧回调校验版本后才写入',
  '失败后的收尾|src/sync/status.ts:20|异常路径会释放占位',
  '测试没测到东西|tests/status.test.ts:8|移除版本检查后旧结果覆盖新结果',
  '边界形态|src/sync/status.ts:4|空列表返回空状态',
].join('\n');
function eventFixture() {
  const fixture = parentFixture();
  fixture[`api repos/${REPO}/pulls/5`] = { head: { sha: HEAD } };
  fixture[`pr checks 5 --repo ${REPO} --json name,bucket`] = [{ name: 'unit', bucket: 'pass' }];
  return fixture;
}
const ARGS = {
  waiting: { what: '等决定', until: '2026-11-21T10:00:00+08:00', evidence: 'reminder-11' },
  upstream_review: { head: HEAD, note: '不用改' },
  upstream_retry: { head: HEAD, note: toEventId({ type: 'upstream_review', ref: A, head: HEAD, note: '不用改' }) },
  upstream_ack: { session:'s11', head: HEAD, note: toEventId({ type: 'upstream_retry', ref: A, head: HEAD,
    note: toEventId({ type: 'upstream_review', ref: A, head: HEAD, note: '不用改' }) }) },
  self_check: { pr: 5, head: HEAD, note: note476 },
  ask_lead: { note: '选哪个方案？' },
  dispatch: { session: 's11', title: '同步状态丨1114' },
  ready_for_verdict: { pr: 5, head: HEAD },
  verdict_pass: { pr: 5, head: HEAD, note: '全部通过' },
  verdict_revise: { pr: 5, head: HEAD, note: 'SC2 没达成' },
  ready: { pr: 5, head: HEAD },
  blocked: { note: '缺权限' },
  withdraw: { session: 's11', note: '会话已删除' },
  archived: { session: 's11' },
  prereview: { pr: 5, head: HEAD, note: '2 轮，修了 3 条' },
  merge_requested: { pr: 5, head: HEAD },
};

test('每种类型各发一次，parse 全部读回，字段与写入一致', () => {
  const fixture = eventFixture();
  const gh = ghFrom(fixture);
  assert.deepEqual(Object.keys(ARGS).sort(), [...EVENT_TYPES].sort());
  for (const type of EVENT_TYPES) {
    const res = emit({ gh, type, itemRef: A, now: NOW, ...ARGS[type] });
    assert.equal(res.duplicate, false, type);
  }
  const { events, skipped } = list({ gh, itemRef: A });
  assert.equal(skipped, 0);
  assert.deepEqual(events.map((e) => e.type), EVENT_TYPES);
  const pass = events.find((e) => e.type === 'verdict_pass');
  assert.equal(pass.pr, 5);
  assert.equal(pass.head, HEAD);
  assert.equal(pass.note, '全部通过');
  assert.equal(pass.at, NOW);
  assert.equal(events.find((e) => e.type === 'dispatch').session, 's11');
});

test('#1063 同一版本要改后可再通过，每轮连续通过只发一次', () => {
  const gh = ghFrom(eventFixture());
  const send = (type, head = HEAD) => emit({ gh, type, itemRef: A, now: NOW, ...ARGS[type], head });
  assert.equal(send('verdict_pass').duplicate, false);
  assert.equal(send('verdict_pass').duplicate, true);
  send('verdict_revise', 'b'.repeat(40));
  assert.equal(send('verdict_pass').duplicate, true);
  assert.equal(send('verdict_revise').duplicate, false);
  assert.equal(send('verdict_pass').duplicate, false);
  assert.equal(send('verdict_pass').duplicate, true);
  assert.deepEqual(list({ gh, itemRef: A }).events.map(e => e.type),
    ['verdict_pass', 'verdict_revise', 'verdict_revise', 'verdict_pass']);
});

test('请示与答复往返，答复必须对应同一 issue 的请示', () => {
  const gh = ghFrom(parentFixture());
  const request = emit({ gh, itemRef: A, type: 'ask_lead', note: '选哪个方案？', now: NOW });
  assert.throws(() => emit({ gh, itemRef: A, type: 'ask_lead', note: '选 A', resolves: '0'.repeat(16), now: NOW }), /没有可答复的请示/);
  const reply = emit({ gh, itemRef: A, type: 'ask_lead', note: '选 A', resolves: request.id, now: NOW });
  assert.notEqual(request.id, reply.id);
  assert.equal(list({ gh, itemRef: A }).events.at(-1).resolves, request.id);
});

test('同一事件发两次：第二次不产生新评论，duplicate 为真；同一版本不同内容的要改算两条', () => {
  const fixture = eventFixture();
  const gh = ghFrom(fixture);
  emit({ gh, type: 'verdict_pass', itemRef: A, pr: 5, head: HEAD, now: NOW });
  const again = emit({ gh, type: 'verdict_pass', itemRef: A, pr: 5, head: HEAD, now: NOW });
  assert.equal(again.duplicate, true);
  assert.equal(fixture[commentsKey(11)].length, 1);
  emit({ gh, type: 'verdict_revise', itemRef: A, pr: 5, head: HEAD, note: '第一条', now: NOW });
  emit({ gh, type: 'verdict_revise', itemRef: A, pr: 5, head: HEAD, note: '第二条', now: NOW });
  assert.equal(fixture[commentsKey(11)].length, 3);
});

test('要带 PR 和版本的类型缺了就拒绝；类型不认识也拒绝', () => {
  const gh = ghFrom(parentFixture());
  for (const type of ['ready_for_verdict', 'verdict_pass', 'verdict_revise', 'ready', 'prereview', 'merge_requested']) {
    assert.throws(() => emit({ gh, type, itemRef: A, pr: 5 }), /--head/, type);
    assert.throws(() => emit({ gh, type, itemRef: A, head: HEAD }), /--pr/, type);
  }
  assert.throws(() => emit({ gh, type: 'done', itemRef: A }), /--type 只能是/);
  assert.throws(() => emit({ gh, type: 'withdraw', itemRef: A, session: 's' }), /撤回原因/);
});

test('改版前两种手写验收评论不算 v3 事件；别人账号发的带标记评论不采信；坏标记计入 skipped', () => {
  const mark = (payload) => `x\n\n<!-- approve-exec:event v1 ${JSON.stringify(payload)} -->`;
  const comments = [
    { id: 1, user: { login: LOGIN }, body: `批准执行验收：通过（PR #2141，head ${HEAD}，2026-11-11 lead）。` },
    { id: 2, user: { login: LOGIN }, body: `批准执行通过 xindong/mivo-canvas-plugin#2215 PR #2224（head ${HEAD}）` },
    { id: 3, user: { login: 'someone-else' }, body: mark({ type: 'verdict_pass', ref: A, pr: 5, head: HEAD, id: 'x' }) },
    { id: 4, user: { login: LOGIN }, body: 'x\n\n<!-- approve-exec:event v1 {"type": -->' },
    { id: 5, user: { login: LOGIN }, body: mark({ type: 'nope', ref: A }) },
  ];
  const { events, skipped } = parseEvents(comments, LOGIN);
  assert.equal(events.length, 0);
  assert.equal(skipped, 1, '类型不认识的标记计入 skipped（JSON 截断的那条正则就匹配不上）');
});

test('派发、撤回、归档经事件通道写出后，旧解析照常认：status 判 in_progress、撤回后可重派、待归档能数出来', () => {
  const fixture = eventFixture();
  const gh = ghFrom(fixture);
  claim({ gh, itemRef: A, session: 's11', title: '同步状态丨1114', now: NOW });
  const body = fixture[commentsKey(11)][0].body;
  assert.match(body, /^批准执行派发：2026-11-14 acme\/app#11 → 会话 s11（同步状态丨1114）/);
  assert.match(body, /approve-exec:event v1/);
  assert.equal(activeDispatch(fixture[commentsKey(11)], A, LOGIN).session, 's11');
  assert.equal(batchStatus({ gh, issueRef: `${REPO}#10` }).items.find((i) => i.ref === A).state, 'in_progress');
  release({ gh, itemRef: A, reason: '会话已删除', now: NOW });
  assert.equal(activeDispatch(fixture[commentsKey(11)], A, LOGIN), null);
  assert.deepEqual(unarchivedSessions(fixture[commentsKey(11)], A, LOGIN), ['s11']);
  // 旧的手写派发评论（没有标记）仍被认出
  const old = parentFixture({ extra: { [commentsKey(11)]: [{ id: 1, user: { login: LOGIN }, body: `批准执行派发：2026-11-07 ${A} → 会话 old1（t丨1107）` }] } });
  assert.equal(batchStatus({ gh: ghFrom(old), issueRef: `${REPO}#10` }).items.find((i) => i.ref === A).state, 'in_progress');
});

test('#112 dispatch 可选 route 原样往返；拒绝坏字段且兼容无 route 的旧事件', () => {
  const route = { agent: 'codex', model: 'gpt-6.1-sol', kind: '逻辑', route_index: 1 };
  const fixture = parentFixture(); const gh = ghFrom(fixture);
  emit({ gh, type: 'dispatch', itemRef: A, session: 's-route', route, now: NOW });
  assert.deepEqual(list({ gh, itemRef: A }).events.at(-1).route, route);
  for (const broken of [{ ...route, route_index: -1 }, { ...route, route_index: 0.5 }, { ...route, model: '' }, { ...route, kind: '后端' }, { ...route, provider_id: 'secret' }]) {
    assert.throws(() => emit({ gh, type: 'dispatch', itemRef: A, session: 'bad', route: broken, now: NOW }), /dispatch route/);
  }
  emit({ gh, type: 'dispatch', itemRef: A, session: 'old-route', now: NOW });
  assert.equal(list({ gh, itemRef: A }).events.at(-1).route, undefined);
});

test('#295 SC1/SC2：公开仓派发/撤回/归档事件不写会话 UUID，且本机映射与 Cindy 库均能还原并去重', () => {
  const dir = mkdtempSync(join(tmpdir(), 'event-295-'));
  const storePath = join(dir, 'session-refs.json');
  const dbPath = join(dir, 'cindy-test.db');
  const uuid1 = '11111111-2222-4333-8444-555555555555';
  const uuid2 = '66666666-7777-4888-9999-aaaaaaaaaaaa';
  const pubRepo = 'PraiseZhu/ai-workspace';
  const pubItem = `${pubRepo}#301`;
  const pubKey = `api repos/${pubRepo}/issues/301/comments?per_page=100&page=1`;
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, created_at INTEGER, orca_role TEXT);
    CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, created_at INTEGER);
  `);
  db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?)').run(uuid1, 'active', 1000, null);
  db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?)').run('m1', uuid1, 'user', `批准执行开工：${pubItem}「同步状态」`, 1000);
  db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?)').run(uuid2, 'active', 2000, null);
  db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?)').run('m2', uuid2, 'user', `批准执行开工：${pubItem}「同步状态重派」`, 2000);
  db.close();

  const prevStore = process.env.APPROVE_EXEC_SESSION_REF_STORE;
  const prevDb = process.env.APPROVE_EXEC_CINDY_DB;
  process.env.APPROVE_EXEC_SESSION_REF_STORE = storePath;
  process.env.APPROVE_EXEC_CINDY_DB = dbPath;
  try {
    const fixture = { 'api user': { login: LOGIN }, [pubKey]: [] };
    const gh = ghFrom(fixture);

    const d1 = emit({ gh, type: 'dispatch', itemRef: pubItem, session: uuid1, title: '同步状态丨1217', now: NOW });
    assert.equal(d1.duplicate, false);
    const d1Dup = emit({ gh, type: 'dispatch', itemRef: pubItem, session: uuid1, title: '同步状态丨1217', now: NOW });
    assert.equal(d1Dup.duplicate, true);
    emit({ gh, type: 'withdraw', itemRef: pubItem, session: uuid1, note: '会话已删除', now: NOW });
    emit({ gh, type: 'dispatch', itemRef: pubItem, session: uuid2, title: '同步状态重派丨1217', now: NOW });
    emit({ gh, type: 'archived', itemRef: pubItem, session: uuid1, now: NOW });

    const hex64 = /[0-9a-f]{64}/i;
    const uuidRe = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
    for (const comment of fixture[pubKey]) {
      assert.equal(hex64.test(comment.body), false, `公开仓评论不应含 64 位十六进制：${comment.body}`);
      assert.equal(uuidRe.test(comment.body), false, `公开仓评论不应含 UUID：${comment.body}`);
    }
    assert.match(fixture[pubKey][0].body, /^批准执行派发：2026-11-14 PraiseZhu\/ai-workspace#301 → 本地会话 #1（同步状态丨1217）/);
    assert.match(fixture[pubKey][2].body, /^批准执行派发：2026-11-14 PraiseZhu\/ai-workspace#301 → 本地会话 #2（同步状态重派丨1217）/);
    assert.match(fixture[pubKey][3].body, /^批准执行归档：2026-11-14 PraiseZhu\/ai-workspace#301 本地会话 #1/);

    // 经本机映射读回真实 UUID
    const parsedViaStore = list({ gh, itemRef: pubItem }).events;
    assert.equal(parsedViaStore[0].session, uuid1);
    assert.equal(parsedViaStore[2].session, uuid2);
    assert.equal(parsedViaStore[3].session, uuid1);

    // 关闭映射文件后，经 Cindy SQLite 会话库仍按槽位顺序还原真实 UUID
    process.env.APPROVE_EXEC_SESSION_REF_STORE = '';
    const parsedViaDb = list({ gh, itemRef: pubItem }).events;
    assert.equal(parsedViaDb[0].session, uuid1);
    assert.equal(parsedViaDb[2].session, uuid2);
    assert.equal(parsedViaDb[3].session, uuid1);
  } finally {
    if (prevStore === undefined) delete process.env.APPROVE_EXEC_SESSION_REF_STORE;
    else process.env.APPROVE_EXEC_SESSION_REF_STORE = prevStore;
    if (prevDb === undefined) delete process.env.APPROVE_EXEC_CINDY_DB;
    else process.env.APPROVE_EXEC_CINDY_DB = prevDb;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#295 审查回归(P2-4)：重派且本机映射缺失时，allocateChildSlot 不得复用已被历史事件占用的 local:1 槽位', () => {
  const dir = mkdtempSync(join(tmpdir(), 'event-295-slot-'));
  const storePath = join(dir, 'session-refs.json');
  const dbPath = join(dir, 'cindy-test.db');
  const uuid2 = '77777777-8888-4999-8aaa-bbbbbbbbbbbb';
  const pubRepo = 'PraiseZhu/ai-workspace';
  const pubItem = `${pubRepo}#302`;
  const pubKey = `api repos/${pubRepo}/issues/302/comments?per_page=100&page=1`;
  // 模拟旧会话 uuid1 已从 Cindy DB 删掉，新会话 uuid2 在 DB 排第 0 位（dbIdx=0）
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, created_at INTEGER, orca_role TEXT);
    CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, created_at INTEGER);
  `);
  db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?)').run(uuid2, 'active', 2000, null);
  db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?)').run('m2', uuid2, 'user', `批准执行开工：${pubItem}「重派」`, 2000);
  db.close();

  const prevStore = process.env.APPROVE_EXEC_SESSION_REF_STORE;
  const prevDb = process.env.APPROVE_EXEC_CINDY_DB;
  process.env.APPROVE_EXEC_SESSION_REF_STORE = storePath;
  process.env.APPROVE_EXEC_CINDY_DB = dbPath;
  try {
    // 评论区已有旧会话的 local:1 派发 + 撤回 + 归档记录，但本机映射文件为空
    const fixture = {
      'api user': { login: LOGIN },
      [pubKey]: [
        {
          id: 1,
          user: { login: LOGIN },
          body: `批准执行派发：2026-12-16 ${pubItem} → 本地会话 #1（旧丨1216）\n\n<!-- approve-exec:event v1 ${JSON.stringify({ type: 'dispatch', ref: pubItem, pr: null, head: null, session: 'local:1', at: NOW, id: '1111111111111111' })} -->`,
        },
        {
          id: 2,
          user: { login: LOGIN },
          body: `批准执行撤回：2026-12-16 ${pubItem}：会话已删除\n\n<!-- approve-exec:event v1 ${JSON.stringify({ type: 'withdraw', ref: pubItem, pr: null, head: null, session: 'local:1', at: NOW, id: '2222222222222222', note: '会话已删除' })} -->`,
        },
        {
          id: 3,
          user: { login: LOGIN },
          body: `批准执行归档：2026-12-16 ${pubItem} 本地会话 #1\n\n<!-- approve-exec:event v1 ${JSON.stringify({ type: 'archived', ref: pubItem, pr: null, head: null, session: 'local:1', at: NOW, id: '3333333333333333' })} -->`,
        },
      ],
    };
    const gh = ghFrom(fixture);
    const res = emit({ gh, type: 'dispatch', itemRef: pubItem, session: uuid2, title: '重派丨1217', now: NOW });
    assert.equal(res.duplicate, false);
    assert.match(fixture[pubKey].at(-1).body, /本地会话 #2/);
    assert.match(fixture[pubKey].at(-1).body, /"session":"local:2"/);
    assert.deepEqual(unarchivedSessions(fixture[pubKey], pubItem, LOGIN), [uuid2]);
  } finally {
    if (prevStore === undefined) delete process.env.APPROVE_EXEC_SESSION_REF_STORE;
    else process.env.APPROVE_EXEC_SESSION_REF_STORE = prevStore;
    if (prevDb === undefined) delete process.env.APPROVE_EXEC_CINDY_DB;
    else process.env.APPROVE_EXEC_CINDY_DB = prevDb;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#476 自查拒绝空话、缺类、重复类、缺定位和旧提交', () => {
  const gh = ghFrom(eventFixture());
  const send = (note, head = HEAD) => emit({ gh, itemRef: A, type: 'self_check', pr: 5, head, note });
  for (const bad of ['已检查', note476.replace('空列表返回空状态', '已检查'), note476.split('\n').slice(1).join('\n'),
    note476.replace('边界形态', '时序和并发'), note476.replace(':12', '')]) assert.throws(() => send(bad), /四行/);
  assert.throws(() => send(note476, 'b'.repeat(40)), /head/);
  assert.equal(list({ gh, itemRef: A }).events.length, 0);
});

test('#476 自动检查失败或未完成时两种审测登记都不写评论', () => {
  const fixture = eventFixture();
  for (const type of ['prereview', 'verdict_pass']) {
    for (const bucket of ['fail', 'pending', 'cancel']) {
      fixture[`pr checks 5 --repo ${REPO} --json name,bucket`] = [{ name: 'unit', bucket }];
      assert.throws(() => emit({ gh: ghFrom(fixture), type, itemRef: A, pr: 5, head: HEAD, note: '审查：通过；e2e：通过' }), /CI/);
    }
  }
  assert.equal(fixture[commentsKey(11)].length, 0);
});

test('#476 登记前或检查期间换提交，两种审测登记均不写评论', () => {
  for (const type of ['prereview', 'verdict_pass']) {
    for (const before of [true, false]) {
      const fixture = eventFixture();
      const run = ghFrom(fixture);
      const changeHead = () => { fixture[`api repos/${REPO}/pulls/5`].head.sha = 'b'.repeat(40); };
      if (before) changeHead();
      let queries = 0;
      const gh = (args) => {
        if (args[0] === 'pr' && args[1] === 'checks') {
          queries++;
          changeHead();
        }
        return run(args);
      };
      gh.__login = run.__login;
      assert.throws(() => emit({ gh, type, itemRef: A, pr: 5, head: HEAD, note: '审查：通过；e2e：通过' }),
        before ? /^Error: PR head 已变/ : /检查期间 PR head 已变/);
      assert.equal(queries, before ? 0 : 1);
      assert.equal(fixture[commentsKey(11)].length, 0);
    }
  }
});

test('视频派发回读，检查退出码 1 和 8 保留失败与等待详情', () => {
  const gh = ghFrom(eventFixture());
  const route = { agent: 'codex', model: 'gpt-test', kind: '视频', route_index: 0 };
  emit({ gh, type: 'dispatch', itemRef: A, session: 'film', route, now: NOW });
  assert.deepEqual(list({ gh, itemRef: A }).events.at(-1).route, route);
  for (const [status, bucket, error] of [[1, 'fail', /unit=fail/], [8, 'pending', /在跑.*unit/], [1, 'pass', /读取 CI 失败/]]) {
    const checks = () => ({ status, stdout: JSON.stringify([{ name: 'unit', bucket }]) });
    assert.throws(() => emit({ gh, checks, type: 'verdict_pass', itemRef: A, pr: 5, head: HEAD, now: NOW }), error);
  }
});

test('#566 要改记录按任务首行定位跨仓下游 PR', () => {
  const fixture = eventFixture();
  fixture[`api repos/${REPO}/issues/11`]={body:'> 子 issue · PR 在 acme/other'};
  fixture['api repos/acme/other/pulls/9']={head:{sha:HEAD},body:'任务 issue：'+A};
  const gh=ghFrom(fixture);
  emit({gh,type:'upstream_review',itemRef:A,head:'f'.repeat(40),pr:9,note:'要改：同步接口',now:NOW});
  assert.equal(list({gh,itemRef:A}).events.at(-1).downstream,HEAD);
});

test('#583 复判通知仅重试当前裁决，重复请求只生成一条记录', () => {
  const gh = ghFrom(eventFixture());
  const args = { gh, itemRef: A, now: NOW, head: HEAD };
  const decision = emit({ ...args, type: 'upstream_review', note: '不用改' });
  const retry = { ...args, type: 'upstream_retry', note: decision.id };
  assert.throws(() => emit({ ...retry, head: 'b'.repeat(40) }), /最新复判/);
  assert.throws(() => emit({ ...retry, note: '0'.repeat(16) }), /最新复判/);
  const first = emit(retry);
  assert.equal(first.duplicate, false);
  const again = emit(retry);
  assert.equal(again.duplicate, true);
  assert.equal(again.id, first.id);
  const second = emit({ ...retry, note: first.id });
  assert.notEqual(second.id, first.id);
  assert.equal(emit({ ...retry, note: first.id }).duplicate, true);
  emit({ ...retry, type: 'upstream_ack', note: second.id });
  assert.throws(() => emit({ ...retry, note: second.id }), /已收到/);
  assert.deepEqual(list({ gh, itemRef: A }).events.map(e => e.type), ['upstream_review', 'upstream_retry', 'upstream_retry', 'upstream_ack']);
});

test('#583 复判签收不区分仓名大小写，重试后只接受最新通知 id', () => {
  // GitHub API 路径不区分仓名大小写，夹具按小写键模拟。
  const raw = ghFrom(eventFixture());
  const gh = (args, ...rest) => raw(args.map(arg => typeof arg === 'string'
    ? arg.replace(/(^|\/)repos\/[^/]+\/[^/?#]+/i, m => m.toLowerCase()) : arg), ...rest);
  Object.assign(gh, raw);
  const args = { gh, now: NOW, head: HEAD };
  const decision = emit({ ...args, itemRef: A, type: 'upstream_review', note: '不用改' });
  const upper = A.toUpperCase();
  assert.notEqual(upper, A);
  const first = emit({ ...args, itemRef: upper, type: 'upstream_retry', note: decision.id });
  assert.equal(first.duplicate, false);
  assert.throws(() => emit({ ...args, itemRef: A, type: 'upstream_ack', note: decision.id }), /最近一次通知/);
  // 换大小写重放同一重试只认作重复，不报错也不生成新投递。
  const replay = emit({ ...args, itemRef: A, type: 'upstream_retry', note: decision.id });
  assert.equal(replay.duplicate, true);
  assert.equal(replay.id, first.id);
  const ack = emit({ ...args, itemRef: A.replace(/^./, ch => ch.toUpperCase()), type: 'upstream_ack', note: first.id });
  assert.equal(ack.duplicate, false);
  const ackAgain = emit({ ...args, itemRef: upper, type: 'upstream_ack', note: first.id });
  assert.equal(ackAgain.duplicate, true);
  assert.equal(ackAgain.id, ack.id);
  assert.throws(() => emit({ ...args, itemRef: A, type: 'upstream_retry', note: first.id }), /已收到/);
  // 对账和合并检查的读端同样看得到签收，并认定已收到。
  const comments = () => gh(['api', `repos/${REPO}/issues/11/comments?per_page=100&page=1`]);
  const events = selectChildEvents(comments(), A, ghAuthors(gh));
  assert.deepEqual(events.map(e => e.type), ['upstream_review', 'upstream_retry', 'upstream_ack']);
  assert.equal(reviewDelivery(events, events[0]).received, true);
  // 主控用另一种大小写登记的新复判，读端也不丢。
  emit({ ...args, itemRef: upper, head: 'c'.repeat(40), type: 'upstream_review', note: '不用改' });
  assert.equal(selectChildEvents(comments(), A, ghAuthors(gh)).at(-1)?.head, 'c'.repeat(40));
});

test('复判逐条签收，只有原会话同步并复测的当前提交能登记完工，重放不再写入', () => {
  const f = eventFixture(), gh = ghFrom(f);
  const base = 'b'.repeat(40);
  const pull = f[`api repos/${REPO}/pulls/5`] = {
    state:'open', body:'任务 issue：'+A, head:{sha:HEAD,ref:'feature'}, base:{ref:'main',sha:base}
  };
  const compare = f[`api repos/${REPO}/compare/${base}...${HEAD}`] = {status:'behind',behind_by:1};
  const send = (type, args) => emit({gh,itemRef:A,now:NOW,type,...args});
  send('dispatch',{session:'original',note:'预开工',drafts:[]});
  assert.throws(()=>send('upstream_review',{head:HEAD,note:'不用改'}),/依据/);
  const decision = send('upstream_review',{head:HEAD,note:'不用改：接口保持一致'});
  send('upstream_review',{head:base,note:'不用改：未影响本单验收项'});
  const ack = {head:HEAD,note:decision.id,session:'original'};
  const done = {...ack,pr:5,doneHead:HEAD};
  assert.throws(()=>send('upstream_ack',done),/先签收/);
  assert.throws(()=>send('upstream_ack',{...ack,session:'other'}),/原执行会话/);
  send('upstream_ack',ack);
  const status = () => {
    const {events} = list({gh,itemRef:A});
    return reviewDelivery(events,events.find(e=>e.id===decision.id));
  };
  assert.equal(status().received,true);
  assert.equal(status().completed,undefined);
  assert.throws(()=>send('upstream_ack',done),/同步目标分支/);
  Object.assign(compare,{status:'ahead',behind_by:0});
  const ci = f[`pr checks 5 --repo ${REPO} --json name,bucket`][0];
  ci.bucket='pending';
  assert.throws(()=>send('upstream_ack',done),/复测未通过/);
  ci.bucket='pass';
  assert.equal(send('upstream_ack',done).duplicate,false);
  assert.equal(send('upstream_ack',done).duplicate,true);
  assert.equal(status().completed.done_head,HEAD);
  assert.equal(status().completed.tested_base,base);
  assert.match(status().completed.checks,/全部 1 项检查/);
  assert.equal(status().completed.session,null);
  pull.head.sha=base;
  assert.throws(()=>send('upstream_ack',done),/下游 PR/);
  send('withdraw',{session:'original',note:'手动撤回'});
  assert.throws(()=>send('upstream_ack',ack),/原执行会话/);
});

test('跨仓完工只查声明的下游仓，任务仓同号 PR 的绿灯不能替代目标仓',()=>{
  const fixture = eventFixture();
  const gh = ghFrom(fixture);
  const other = 'acme/other';
  fixture[`api repos/${REPO}/issues/11`]={body:'> 子 issue · PR 在 '+other};
  const base = 'd'.repeat(40);
  fixture[`api repos/${other}/pulls/5`]={state:'open',head:{sha:HEAD,ref:'work'},base:{ref:'main',sha:base},body:'任务 issue：'+A};
  fixture[`api repos/${other}/compare/${base}...${HEAD}`]={status:'ahead',behind_by:0};
  const checks=fixture[`pr checks 5 --repo ${other} --json name,bucket`]=[{name:'test',bucket:'fail'}];
  const args={gh,itemRef:A,now:NOW};
  emit({...args,type:'dispatch',session:'original',note:'预开工'});
  const {id}=emit({...args,type:'upstream_review',head:base,note:'不用改：契约一致'});
  const receipt={...args,type:'upstream_ack',head:base,note:id,session:'original'};
  emit(receipt);
  const complete=()=>emit({...receipt,pr:5,doneHead:HEAD});
  assert.throws(complete,/复测未通过/);
  checks[0].bucket='pass';
  assert.equal(complete().duplicate,false);
  assert.equal(list({gh,itemRef:A}).events.at(-1).pr_repo,other);
});

test('#852 blocked 只保留明确的类型，省略或误填仍以 0 退出并可读回', t => {
  const dir = mkdtempSync(join(tmpdir(), 'blocked-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fixture = join(dir, 'issue.json');
  const script = fileURLToPath(new URL('../scripts/event.mjs', import.meta.url));
  for (const blocker of ['tech', 'need-user', undefined, 'other']) {
    writeFileSync(fixture, JSON.stringify(eventFixture()));
    const run = (...args) => {
      const result = spawnSync(process.execPath, [script, ...args, '--item', A, '--gh-fixture', fixture], { encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      return result;
    };
    const result = run('emit', '--type', 'blocked', '--note', '预检失败', ...(blocker ? ['--blocker', blocker] : []));
    if (blocker === 'other') assert.match(result.stderr, /未注明/);
    const [event] = JSON.parse(run('list').stdout).events;
    assert.equal(event.note, '预检失败');
    assert.equal(event.blocker, blocker === 'other' ? undefined : blocker);
  }
});

// d8dcf901 在固定时间、提交和说明下的登记结果。只允许在原调用前增加一次任务正文读取。
const baseline869 = {
  self_check: ['自查', '77d8fa7de5dff604'],
  prereview: ['预审', 'c3dc76ea9fb480a8'],
  verdict_pass: ['通过', '3e342bc9bd053b6a'],
};

// 夹具本身不区分身份。只在 CLI 进程里记录两个工厂收到的路由选项和实际调用。
const trace869 = `
  import { registerHooks } from 'node:module';
  globalThis.traceRunner = (run, options) => Object.assign(args => {
    console.error(JSON.stringify([options, ...args]));
    return run(args);
  }, run);
  registerHooks({ resolve(spec, context, next) {
    const name = spec === './lib/github.mjs' ? 'ghRunner'
      : spec === './lib/pr-checks.mjs' ? 'ghChecksRunner' : null;
    if (!name || !context.parentURL?.endsWith('/event.mjs')) return next(spec, context);
    const source = JSON.stringify(next(spec, context).url);
    const wrapper = 'export * from ' + source + '; import {' + name + ' as factory} from ' + source +
      '; export const ' + name + ' = (file, opts) => globalThis.traceRunner(factory(file, opts), opts);';
    return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(wrapper) };
  } });
`;

function runEvent869(t, fixture, type) {
  const dir = mkdtempSync(join(tmpdir(), 'event-869-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'gh.json');
  writeFileSync(file, JSON.stringify(fixture));
  const script = fileURLToPath(new URL('../scripts/event.mjs', import.meta.url));
  const res = spawnSync(process.execPath, [
    '--import', 'data:text/javascript,' + encodeURIComponent(trace869),
    script, 'emit', '--type', type, '--item', A,
    '--pr', '5', '--head', HEAD, '--note', ARGS[type].note, '--now', NOW, '--gh-fixture', file],
  { encoding: 'utf8' });
  return { ...res, comments: JSON.parse(readFileSync(file, 'utf8'))[commentsKey(11)] };
}

test('#869 三种登记按首行核对 PR，未声明时仅多一次任务仓读取', t => {
  for (const [type, [label, id]] of Object.entries(baseline869)) {
    for (const repo of ['makecindy/cindy', REPO]) {
      const fixture = eventFixture();
      const issue = `repos/${REPO}/issues/11`;
      const external = repo !== REPO;
      fixture[`api ${issue}`].body = external
        ? `> 独立 issue · PR 在 ${repo}` : '普通任务\n> PR 在 makecindy/cindy';
      fixture[`api repos/${repo}/pulls/5`] = { head: { sha: HEAD } };
      fixture[`pr checks 5 --repo ${repo} --json name,bucket`] = [{ name: 'unit', bucket: 'pass' }];
      const note = ARGS[type].note;
      const event = { type, ref: A, pr: 5, head: HEAD, session: null, at: NOW, id, note };
      const body = `批准执行${label} ${A} PR #5（head ${HEAD}）\n\n${note}\n\n<!-- approve-exec:event v1 ${JSON.stringify(event)} -->`;
      const expected = { ok: true, duplicate: false, ref: A, type, id,
        comment_url: `https://github.com/${REPO}/issues/11/comments#issuecomment-1001` };
      const cli = runEvent869(t, fixture, type);
      assert.equal(cli.status, 0, cli.stderr);
      assert.deepEqual(JSON.parse(cli.stdout), expected);
      assert.deepEqual(cli.comments.map(c => c.body), [body]);

      const calls = cli.stderr.trim().split(/\r?\n/).map(line => JSON.parse(line));
      const task = {};
      const pull = [external ? { owner: 'acme', externalPullReads: true } : task, 'api', `repos/${repo}/pulls/5`];
      const ci = ['acme', 'pr', 'checks', '5', '--repo', repo, '--json', 'name,bucket'];
      assert.deepEqual(calls, [
        [task, 'api', issue], pull,
        ...(type === 'self_check' && !external ? [] : [ci, pull]),
        [task, 'api', `${issue}/comments?per_page=100&page=1`],
        [task, 'api', `repos/${REPO}`],
        [task, 'api', '-X', 'POST', `${issue}/comments`, '-f', `body=${body}`],
      ]);
    }
  }
});

test('#869 上游 head 错误、检查失败或未完成均以 2 退出且不写事件，即使任务仓同号 PR 全绿', t => {
  for (const type of ['prereview', 'verdict_pass']) {
    for (const bucket of ['fail', 'pending', 'pass']) {
      const fixture = eventFixture();
      fixture[`api repos/${REPO}/issues/11`].body = '> PR 在 makecindy/cindy';
      fixture['api repos/makecindy/cindy/pulls/5'] = { head: { sha: bucket === 'pass' ? 'b'.repeat(40) : HEAD } };
      fixture['pr checks 5 --repo makecindy/cindy --json name,bucket'] = [{ name: 'unit', bucket }];
      const cli = runEvent869(t, fixture, type);
      assert.equal(cli.status, 2);
      assert.match(cli.stderr, bucket === 'pass' ? /head/ : /CI/);
      assert.deepEqual(cli.comments, []);
    }
  }
});

test('#879 等待必须有事由、凭据和未来七天内的带时区时间，拒绝时不写评论', t => {
  const dir = mkdtempSync(join(tmpdir(), 'waiting-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fixture = join(dir, 'issue.json');
  writeFileSync(fixture, JSON.stringify(eventFixture()));
  const script = fileURLToPath(new URL('../scripts/event.mjs', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [script, ...args, '--item', A, '--gh-fixture', fixture], { encoding: 'utf8' });
  const register = fields => run('emit', '--type', 'waiting', '--now', NOW,
    ...Object.entries(fields).flatMap(([k, v]) => v == null ? [] : ['--' + k, v]));
  const read = () => JSON.parse(run('list').stdout).events;
  for (const bad of [{ what: null }, { until: null }, { evidence: null }, { what: ' ' },
    { until: NOW }, { until: '2026-11-13T01:00Z' }, { until: '2026-11-15T02:00' },
    { until: '2026-11-21T02:00:01Z' }]) {
    assert.notEqual(register({ ...ARGS.waiting, ...bad }).status, 0);
  }
  assert.deepEqual(read(), []);
  for (const until of [ARGS.waiting.until, ARGS.waiting.until, '2026-11-16T10:00Z']) {
    const result = register({ ...ARGS.waiting, until });
    assert.equal(result.status, 0, result.stderr);
  }
  assert.deepEqual(read().map(({ what, until, evidence }) => ({ what, until, evidence })),
    [ARGS.waiting, { ...ARGS.waiting, until: '2026-11-16T10:00Z' }]);
  const external = {repo:REPO,base:'main',fix:8,replacement:9,checks:['unit'],owner:'dispatch'};
  const fields = {...ARGS.waiting,pr:'5',head:HEAD,external:JSON.stringify(external)};
  for (const bad of [{head:null},{pr:null},{external:'{}'},{external:JSON.stringify({...external,checks:[]})}]) {
    assert.notEqual(register({...fields,...bad}).status,0);
  }
  for (let i=0;i<2;i++) assert.equal(register(fields).status,0);
  assert.deepEqual(read().map(e=>e.external).filter(Boolean),[external]);
});

test('#997 只答复同单未答的卡住，重复、跨单和未知 id 不写评论', t => {
  const dir = mkdtempSync(join(tmpdir(), 'reply-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fixture = join(dir, 'issue.json');
  writeFileSync(fixture, JSON.stringify(eventFixture()));
  const script = fileURLToPath(new URL('../scripts/event.mjs', import.meta.url));
  const run = (item, type, note, ...args) => spawnSync(process.execPath,
    [script, 'emit', '--gh-fixture', fixture, '--item', item, '--type', type, '--note', note, ...args], { encoding: 'utf8' });
  function posted(result) {
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).id;
  }
  const id = posted(run(A, 'blocked', '测试超时', '--blocker', 'tech'));
  const other = posted(run(REPO + '#12', 'blocked', '等待结论'));
  const reply = (target, note = '跑对照测试') => run(A, 'ask_lead', note, '--resolves', target);
  posted(reply(id));
  const before = readFileSync(fixture, 'utf8');
  const comments = JSON.parse(before)[commentsKey(11)];
  assert.match(comments.at(-1).body.split('\n')[0], /卡住已答/);
  for (const result of [reply(id), reply(id, '另一结论'), reply(other), reply('0'.repeat(16))]) {
    assert.ok(result.status > 0, result.stderr);
    assert.equal(readFileSync(fixture, 'utf8'), before);
  }
  const question = posted(run(A, 'ask_lead', '选哪组？'));
  posted(reply(question));
  assert.match(JSON.parse(readFileSync(fixture, 'utf8'))[commentsKey(11)].at(-1).body, /^批准执行请示已答/);
});
