import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createTempEnv, FIXTURES_DIR, writeSyntheticPng } from './fixtures/helpers.mjs';
import { createTestSigningEnv, grantSignedBudget } from './fixtures/approvals/signing-helpers.mjs';
import { signGate } from './fixtures/accept/make-film.mjs';
import { sha256Buffer, sha256File } from '../scripts/lib/film.mjs';
import {
  listOrders,
  appendOrderRecord,
} from '../scripts/lib/orders.mjs';
import {
  computeDue,
  SUPERSEDE_POLICY,
} from '../scripts/lib/reconcile-rules.mjs';

const SKILL_ROOT = fileURLToPath(new URL('..', import.meta.url));
const VS_BIN = join(SKILL_ROOT, 'scripts', 'vs.mjs');
const TICK_SCRIPT = join(SKILL_ROOT, 'scripts', 'vs-tick.py');

const OPTS = {
  at: '2026-12-31T06:11:56.042Z',
  directorDevice: 'dev-local',
  buildSession: 'sess-build',
};

function makeFilmSnapshot(overrides = {}) {
  return {
    codename: 'unit-ua',
    status: 'active',
    director_session: 'sess-director',
    workers: [
      { role: 'art', model_group: 'video-art', managed_by: 'model-group', session_id: 'sess-exec', worker_id: null },
    ],
    shots: [{ id: 'S01', owner: 'sess-exec' }],
    orders: [],
    qc: [],
    approvals: { requests: [], decisions: [] },
    master: null,
    acceptance: { requests: [], results: [] },
    disk_free_gb: 200,
    ...overrides,
  };
}

function makeSignedFilmFixture(t) {
  const tmp = createTempEnv('vs-ua-');
  t.after(tmp.cleanup);
  const signing = createTestSigningEnv(tmp.root, tmp.env);
  const dir = join(tmp.root, 'film');
  cpSync(join(FIXTURES_DIR, 'film-sample'), dir, { recursive: true });
  writeFileSync(join(dir, 'orders.jsonl'), '');

  const ref = 'characters/ai/sheet.png';
  const filmPath = join(dir, 'film.json');
  const film = JSON.parse(readFileSync(filmPath, 'utf8'));
  film.required_chain = ['keyframe'];
  film.egress_allowlist = [
    { pattern: 'characters/ai/**', services: ['mivo', 'mj-web'], requires_gate: 'g0' },
  ];
  writeFileSync(filmPath, JSON.stringify(film));
  mkdirSync(join(dir, ref, '..'), { recursive: true });
  writeSyntheticPng(join(dir, ref), 320, 180, ref);
  const refSha = sha256File(join(dir, ref));
  const biblePath = join(dir, 'bible.json');
  writeFileSync(biblePath, JSON.stringify({ ...JSON.parse(readFileSync(biblePath, 'utf8')), approved_refs: [refSha] }));

  const cast = join(dir, 'cast/v8-production');
  mkdirSync(cast, { recursive: true });
  const snapshot = Buffer.from(JSON.stringify({
    kit: { id: 'test-kit', model: 'midjourney', version: '9', channels: ['mj-web-9'] },
  }));
  const id = sha256Buffer(snapshot);
  writeFileSync(join(cast, 'current'), id);
  writeFileSync(join(cast, `${id}.json`), snapshot);

  signGate(signing, dir, 'egress', ['film.json']);
  grantSignedBudget(dir, signing, { gate: 'g0', videoModel: 'minimax-h3' });

  const run = (expectedStatus, ...args) => {
    const res = signing.runVs([...args, '--film', dir, '--json']);
    assert.equal(res.status, expectedStatus, `${args.join(' ')}\nstdout=${res.stdout}\nstderr=${res.stderr}`);
    return JSON.parse(res.stdout);
  };

  run(0, 'intent', 'add', '--id', 'auth', '--quote', '本片按签批准许主控推进', '--message', 'test-1',
    '--at', '2026-12-26T00:00:00.000Z');
  run(0, 'standing', 'record', '--intent', 'auth', '--at', '2026-12-26T00:01:00.000Z');
  return { dir, ref, run, signing };
}

test('SC1 账本读回：下单满 2 小时无平台单号读回 unknown_acceptance，有平台单号或未满 2 小时保持 pending', (t) => {
  const tmp = createTempEnv('vs-ua-list-');
  t.after(tmp.cleanup);
  const dir = join(tmp.root, 'film');
  mkdirSync(dir, { recursive: true });

  const nowIso = '2026-12-31T06:11:56.042Z';
  const rows = [
    { type: 'order', order_id: 'ord-no-pid-2h', service: 'mj-web', shot: 'S01', version: 1, step: 'keyframe', slot: 'last', dedupe_key: 'S01|1|keyframe||last', created_at: '2026-12-31T04:11:56.042Z' },
    { type: 'order', order_id: 'ord-blank-pid-3h', service: 'mivo', shot: 'S02', version: 1, step: 'video', dedupe_key: 'S02|1|video|', platform_order_id: '   ', created_at: '2026-12-31T03:11:56.042Z' },
    { type: 'order', order_id: 'ord-under-2h', service: 'mj-web', shot: 'S03', version: 1, step: 'keyframe', dedupe_key: 'S03|1|keyframe|', created_at: '2026-12-31T04:11:57.042Z' },
    { type: 'order', order_id: 'ord-with-pid-4h', service: 'mivo', shot: 'S04', version: 1, step: 'video', dedupe_key: 'S04|1|video|', platform_order_id: 'plat-ok-1', created_at: '2026-12-31T02:11:56.042Z' },
    { type: 'order', order_id: 'ord-prog-pid-4h', service: 'mivo', shot: 'S05', version: 1, step: 'video', dedupe_key: 'S05|1|video|', created_at: '2026-12-31T02:11:56.042Z' },
    { type: 'progress', order_id: 'ord-prog-pid-4h', state: 'queued', platform_order_id: 'plat-prog-2', at: '2026-12-31T02:12:00.000Z' },
    { type: 'order', order_id: 'ord-collected-5h', service: 'mj-web', shot: 'S06', version: 1, step: 'keyframe', dedupe_key: 'S06|1|keyframe|', created_at: '2026-12-31T01:11:56.042Z' },
    { type: 'collect', source: 'collect', order_id: 'ord-collected-5h', shot: 'S06', step: 'keyframe', files: [{ path: 'shots/S06/v1/first.png', sha256: '1111' }], collected_at: '2026-12-31T01:30:00.000Z' },
    { type: 'order', order_id: 'ord-failed-5h', service: 'mj-web', shot: 'S07', version: 1, step: 'keyframe', dedupe_key: 'S07|1|keyframe|', created_at: '2026-12-31T01:11:56.042Z' },
    { type: 'fail', order_id: 'ord-failed-5h', reason: 'cancelled', failed_at: '2026-12-31T01:40:00.000Z' },
    { type: 'order', order_id: 'ord-bad-ts', service: 'mj-web', shot: 'S08', version: 1, step: 'keyframe', dedupe_key: 'S08|1|keyframe|', created_at: 'not-a-timestamp' },
    { type: 'order', order_id: 'ord-render-5h', service: 'mivo', shot: 'S09', version: 1, step: 'render', dedupe_key: 'S09|1|render|', created_at: '2026-12-31T01:11:56.042Z' },
  ];
  for (const row of rows) appendOrderRecord(dir, row);
  const ledgerBefore = readFileSync(join(dir, 'orders.jsonl'), 'utf8');

  const all = listOrders(dir, { now: nowIso }).orders;
  const byId = new Map(all.map((o) => [o.order_id, o]));

  assert.equal(byId.get('ord-no-pid-2h').state, 'unknown_acceptance');
  assert.equal(byId.get('ord-no-pid-2h').platform_order_id, null);
  assert.equal(byId.get('ord-blank-pid-3h').state, 'unknown_acceptance');
  assert.equal(byId.get('ord-blank-pid-3h').platform_order_id, null);
  assert.equal(byId.get('ord-under-2h').state, 'pending');
  assert.equal(byId.get('ord-with-pid-4h').state, 'pending');
  assert.equal(byId.get('ord-with-pid-4h').platform_order_id, 'plat-ok-1');
  assert.equal(byId.get('ord-prog-pid-4h').state, 'pending');
  assert.equal(byId.get('ord-prog-pid-4h').platform_order_id, 'plat-prog-2');
  assert.equal(byId.get('ord-collected-5h').state, 'collected');
  assert.equal(byId.get('ord-failed-5h').state, 'failed');
  assert.equal(byId.get('ord-bad-ts').state, 'pending');
  assert.equal(byId.get('ord-render-5h').state, 'pending');

  // --pending 仍包含 unknown_acceptance，且 listOrders 不改写原账本
  const pendingOnly = listOrders(dir, { pending: true, now: nowIso }).orders;
  const pendingIds = new Set(pendingOnly.map((o) => o.order_id));
  assert.ok(pendingIds.has('ord-no-pid-2h'));
  assert.ok(pendingIds.has('ord-blank-pid-3h'));
  assert.ok(pendingIds.has('ord-with-pid-4h'));
  assert.ok(!pendingIds.has('ord-collected-5h'));
  assert.ok(!pendingIds.has('ord-failed-5h'));
  assert.equal(readFileSync(join(dir, 'orders.jsonl'), 'utf8'), ledgerBefore);

  // 非法时间参数明确报错
  assert.throws(() => listOrders(dir, { now: 'invalid-date' }), /INVALID_TIME|无效的时间参数/);

  // 真实 CLI 路径（vs.mjs order list --pending --json）按系统当前时间读回 unknown_acceptance
  const cliDir = join(tmp.root, 'film-cli');
  mkdirSync(cliDir, { recursive: true });
  const threeHoursAgo = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
  appendOrderRecord(cliDir, {
    type: 'order', order_id: 'cli-ua-1', service: 'mj-web', shot: 'S01', version: 1,
    step: 'keyframe', dedupe_key: 'S01|1|keyframe|', created_at: threeHoursAgo,
  });
  appendOrderRecord(cliDir, {
    type: 'order', order_id: 'cli-ok-1', service: 'mj-web', shot: 'S02', version: 1,
    step: 'keyframe', dedupe_key: 'S02|1|keyframe|', platform_order_id: 'plat-cli-1', created_at: threeHoursAgo,
  });
  const cli = spawnSync(process.execPath, [VS_BIN, 'order', 'list', '--film', cliDir, '--pending', '--json'], {
    encoding: 'utf8',
    env: { ...process.env },
  });
  assert.equal(cli.status, 0, cli.stderr);
  const cliOrders = new Map(JSON.parse(cli.stdout).orders.map((o) => [o.order_id, o]));
  assert.equal(cliOrders.get('cli-ua-1').state, 'unknown_acceptance');
  assert.equal(cliOrders.get('cli-ok-1').state, 'pending');
});

test('SC1 受理未知状态不放宽重复下单检查：同去重键报 CHECK_ORDER_FIRST，复用单号报 DUPLICATE_ORDER_ID', (t) => {
  const { dir, ref, run } = makeSignedFilmFixture(t);
  const added = run(0, 'order', 'add', '--service', 'mj-web', '--shot', 'S06',
    '--maker-model', 'mj-9', '--order', 'ord-ua-dup', '--step', 'keyframe', '--slot', 'last', '--refs', ref);
  assert.equal(added.ok, true);

  // 把原单时间回拨到 3 小时前，模拟真实落盘后 2 小时仍无平台单号
  const ledgerPath = join(dir, 'orders.jsonl');
  const threeHoursAgo = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
  const rows = readFileSync(ledgerPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  rows[0].created_at = threeHoursAgo;
  writeFileSync(ledgerPath, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);

  const listed = run(0, 'order', 'list', '--service', 'mj-web', '--pending').orders;
  assert.equal(listed.length, 1);
  assert.equal(listed[0].order_id, 'ord-ua-dup');
  assert.equal(listed[0].state, 'unknown_acceptance');

  // 同一去重键换新单号再下：仍被 CHECK_ORDER_FIRST 拒绝（exit 3）
  const dupKey = run(3, 'order', 'add', '--service', 'mj-web', '--shot', 'S06',
    '--maker-model', 'mj-9', '--order', 'ord-ua-dup-2', '--step', 'keyframe', '--slot', 'last', '--refs', ref);
  assert.equal(dupKey.code, 'CHECK_ORDER_FIRST');

  // 复用同一单号（换槽位避开去重键）：仍被 standing/重复检查拒绝（exit 3），不写新行
  const beforeLines = readFileSync(ledgerPath, 'utf8').trim().split('\n').length;
  const dupId = run(3, 'order', 'add', '--service', 'mj-web', '--shot', 'S06',
    '--maker-model', 'mj-9', '--order', 'ord-ua-dup', '--step', 'keyframe', '--slot', 'first', '--refs', ref);
  assert.ok(['CHECK_ORDER_FIRST', 'DUPLICATE_ORDER_ID'].includes(dupId.code), dupId.code);
  assert.equal(readFileSync(ledgerPath, 'utf8').trim().split('\n').length, beforeLines);
});

test('SC2 对账计算：受理未知单只出一条一次性提醒（含「受理未知」、不含「已接单」），有平台单号排队超时仍按原措辞', () => {
  const at = '2027-01-01T12:06:00.000Z';
  const orders = [
    // 31 小时 54 分钟无平台单号（贴近真实历史样本形态）
    {
      type: 'order', order_id: 'ord-hist-img', service: 'mj-web', shot: 'S01', step: 'keyframe',
      slot: 'last', owner: 'sess-exec', created_at: '2026-12-31T04:11:56.042Z',
    },
    // 恰好满 2 小时且 platform_order_id 为纯空白的视频单
    {
      type: 'order', order_id: 'ord-hist-vid', service: 'mivo', shot: 'S02', step: 'video',
      duration_sec: 5, owner: 'sess-exec', platform_order_id: '  ', created_at: '2027-01-01T10:06:00.000Z',
    },
    // 有平台单号且排队超时 3 小时（未开始生成）
    {
      type: 'order', order_id: 'ord-accepted-vid', service: 'mivo', shot: 'S03', step: 'video',
      duration_sec: 5, owner: 'sess-exec', platform_order_id: 'plat-accepted-1', created_at: '2027-01-01T09:06:00.000Z',
    },
    // 通过 progress 带平台单号但仍排队 3 小时
    {
      type: 'order', order_id: 'ord-prog-accepted', service: 'mivo', shot: 'S04', step: 'video',
      duration_sec: 5, owner: 'sess-exec', created_at: '2027-01-01T09:06:00.000Z',
    },
    {
      type: 'progress', order_id: 'ord-prog-accepted', state: 'queued', platform_order_id: 'plat-prog-queued',
      at: '2027-01-01T09:07:00.000Z',
    },
  ];

  const due = computeDue({ films: [makeFilmSnapshot({ orders })] }, { ...OPTS, at }).due;

  const forOrder = (oid) => due.filter((a) => a.subject === oid || a.details?.order_id === oid);

  // 1) 无平台单号历史图单：原 queue_timeout 改为 1 条一次性受理未知提醒（含「受理未知」、不含「已接单」或「排队」），不压掉收取与外部无结果提醒
  const imgActions = forOrder('ord-hist-img');
  const imgQueues = imgActions.filter((a) => a.rule === 'queue_timeout');
  assert.equal(imgQueues.length, 1, `queue_timeout 应只出 1 条受理未知提醒，实际：${imgQueues.map((a) => a.key).join(', ')}`);
  const [imgA] = imgQueues;
  assert.equal(imgA.rule, 'queue_timeout');
  assert.equal(imgA.key, 'unit-ua|unknown_acceptance|ord-hist-img');
  assert.equal(imgA.subject, 'ord-hist-img');
  assert.equal(imgA.role, 'director');
  assert.equal(imgA.target, 'sess-director');
  assert.equal(imgA.once, true);
  assert.equal(imgA.repeat_sec, null);
  assert.equal(imgA.action, 'check_order');
  assert.match(imgA.reason, /受理未知/);
  assert.doesNotMatch(imgA.reason, /已接单/);
  assert.doesNotMatch(imgA.reason, /排队/);
  assert.equal(imgA.details.state, 'unknown_acceptance');
  assert.equal(imgA.details.no_reorder, true);
  assert.equal(imgA.details.supersede, undefined);
  assert.ok(imgActions.every((a) => !/已接单/.test(a.reason)), '无平台单号图单的任何提醒都不应写「已接单」');

  // 2) 纯空白 platform_order_id 满 2 小时视频单：同样只把排队提醒改为一次性受理未知提醒
  const vidActions = forOrder('ord-hist-vid');
  const vidQueues = vidActions.filter((a) => a.rule === 'queue_timeout');
  assert.equal(vidQueues.length, 1, `queue_timeout 应只出 1 条受理未知提醒，实际：${vidQueues.map((a) => a.key).join(', ')}`);
  assert.equal(vidQueues[0].once, true);
  assert.equal(vidQueues[0].key, 'unit-ua|unknown_acceptance|ord-hist-vid');
  assert.match(vidQueues[0].reason, /受理未知/);
  assert.doesNotMatch(vidQueues[0].reason, /已接单/);
  assert.ok(vidActions.every((a) => !/已接单/.test(a.reason)), '无平台单号视频单的任何提醒都不应写「已接单」');

  // 3) 有平台单号且排队超时：保持原有 queue_timeout 措辞（含「已接单、排队」）、非一次性、带补单约束
  const accActions = forOrder('ord-accepted-vid');
  const accQueue = accActions.find((a) => a.rule === 'queue_timeout');
  assert.ok(accQueue, '有平台单号排队超时应保留 queue_timeout');
  assert.equal(accQueue.key, 'unit-ua|queue_timeout|ord-accepted-vid');
  assert.equal(accQueue.once, false);
  assert.match(accQueue.reason, /已接单、排队/);
  assert.deepEqual(accQueue.details.supersede, SUPERSEDE_POLICY);
  assert.ok(accActions.some((a) => a.rule === 'media_uncollected'));
  assert.ok(accActions.some((a) => a.rule === 'external_stale'));

  // 4) progress 带平台单号但未开始：同样保留原排队超时提醒，不误判受理未知
  const progQueue = forOrder('ord-prog-accepted').find((a) => a.rule === 'queue_timeout');
  assert.ok(progQueue);
  assert.equal(progQueue.once, false);
  assert.match(progQueue.reason, /已接单、排队/);

  // 5) 暂停区间扣除后有效耗时不足 2 小时：不标受理未知
  const pausedFilm = makeFilmSnapshot({
    orders: [{
      type: 'order', order_id: 'ord-paused', service: 'mj-web', shot: 'S01', step: 'keyframe',
      owner: 'sess-exec', created_at: '2027-01-01T09:06:00.000Z',
    }],
    intervals: [[Date.parse('2027-01-01T09:30:00.000Z'), Date.parse('2027-01-01T11:30:00.000Z')]],
  });
  const pausedDue = computeDue({ films: [pausedFilm] }, { ...OPTS, at }).due;
  assert.ok(!pausedDue.some((a) => a.details?.state === 'unknown_acceptance'), '扣除暂停后仅 1 小时，不应标受理未知');
});

test('SC2 收取提醒反例：超过 2 小时未收取的无平台单号单仍出收取提醒与外部无结果提醒（图、视频各一例），排队提醒改为受理未知且不含已接单', () => {
  const at = '2027-01-01T12:06:00.000Z';
  const orders = [
    // 图单：下单超 2 小时未收取、无平台单号
    {
      type: 'order', order_id: 'ord-uncollected-img-3h', service: 'mj-web', shot: 'S01', step: 'keyframe',
      slot: 'first', owner: 'sess-exec', created_at: '2027-01-01T09:06:00.000Z',
    },
    // 视频单：下单超 2 小时未收取、无平台单号
    {
      type: 'order', order_id: 'ord-uncollected-vid-3h', service: 'mivo', shot: 'S02', step: 'video',
      duration_sec: 5, owner: 'sess-exec', created_at: '2027-01-01T09:06:00.000Z',
    },
  ];
  const due = computeDue({ films: [makeFilmSnapshot({ orders })] }, { ...OPTS, at }).due;
  const forOrder = (oid) => due.filter((a) => a.subject === oid || a.details?.order_id === oid);

  // 图单：image_uncollected + external_stale 照旧发；queue_timeout 改为一次性受理未知（不含「已接单」）
  const imgActions = forOrder('ord-uncollected-img-3h');
  const imgCollect = imgActions.find((a) => a.rule === 'image_uncollected');
  const imgStale = imgActions.find((a) => a.rule === 'external_stale');
  const imgQueues = imgActions.filter((a) => a.rule === 'queue_timeout');
  assert.ok(imgCollect, '超过 2 小时未收取的图单仍必须触发 image_uncollected 收取提醒');
  assert.equal(imgCollect.target, 'sess-exec');
  assert.equal(imgCollect.once, false);
  assert.ok(imgStale, '超过 2 小时未收取的图单仍必须触发 external_stale 外部无结果提醒');
  assert.equal(imgStale.target, 'sess-director');
  assert.equal(imgQueues.length, 1);
  assert.equal(imgQueues[0].key, 'unit-ua|unknown_acceptance|ord-uncollected-img-3h');
  assert.equal(imgQueues[0].once, true);
  assert.match(imgQueues[0].reason, /受理未知/);
  assert.doesNotMatch(imgQueues[0].reason, /已接单/);
  assert.ok(imgActions.every((a) => !/已接单/.test(a.reason)));

  // 视频单：media_uncollected + external_stale 照旧发；queue_timeout 改为一次性受理未知（不含「已接单」）
  const vidActions = forOrder('ord-uncollected-vid-3h');
  const vidCollect = vidActions.find((a) => a.rule === 'media_uncollected');
  const vidStale = vidActions.find((a) => a.rule === 'external_stale');
  const vidQueues = vidActions.filter((a) => a.rule === 'queue_timeout');
  assert.ok(vidCollect, '超过 2 小时未收取的视频单仍必须触发 media_uncollected 收取提醒');
  assert.equal(vidCollect.target, 'sess-exec');
  assert.equal(vidCollect.once, false);
  assert.ok(vidStale, '超过 2 小时未收取的视频单仍必须触发 external_stale 外部无结果提醒');
  assert.equal(vidStale.target, 'sess-director');
  assert.equal(vidQueues.length, 1);
  assert.equal(vidQueues[0].key, 'unit-ua|unknown_acceptance|ord-uncollected-vid-3h');
  assert.equal(vidQueues[0].once, true);
  assert.match(vidQueues[0].reason, /受理未知/);
  assert.doesNotMatch(vidQueues[0].reason, /已接单/);
  assert.ok(vidActions.every((a) => !/已接单/.test(a.reason)));
});

test('SC2 真实 vs-tick.py 连续 25 轮（首轮 + 之后 24 轮，跨越 48 小时）对账：受理未知只发 1 次不重复不升级，且无已接单文案', (t) => {
  const tmp = createTempEnv('vs-ua-tick-');
  t.after(tmp.cleanup);

  const filmsRoot = join(tmp.root, 'films');
  const filmDir = join(filmsRoot, 'demo-ua');
  const stateDir = join(tmp.root, 'state');
  mkdirSync(filmDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  writeFileSync(join(filmDir, 'film.json'), JSON.stringify({
    codename: 'demo-ua',
    status: 'active',
    director_session: 'sess-director',
  }));
  writeFileSync(join(filmDir, 'shots.json'), JSON.stringify({
    shots: [{ id: 'S01', owner: 'sess-exec' }],
  }));
  writeFileSync(join(filmDir, 'workers.jsonl'), `${JSON.stringify({
    role: 'art', model_group: 'video-art', managed_by: 'model-group', session_id: 'sess-exec', worker_id: null,
  })}\n`);
  // 一张下单于 2026-12-31T04:11:56.042Z、没有平台单号的历史订单
  writeFileSync(join(filmDir, 'orders.jsonl'), `${JSON.stringify({
    type: 'order',
    order_id: 'ord-ua-hist',
    service: 'mj-web',
    shot: 'S01',
    version: 1,
    step: 'keyframe',
    slot: 'last',
    owner: 'sess-exec',
    created_at: '2026-12-31T04:11:56.042Z',
  })}\n`);

  const pyCode = `
import importlib.util, json, sys
from pathlib import Path

spec = importlib.util.spec_from_file_location("vs_tick", sys.argv[1])
vs_tick = importlib.util.module_from_spec(spec)
spec.loader.exec_module(vs_tick)

class FakeClient:
    def __init__(self):
        self.dispatches = []
    def call(self, method, params):
        if method == "sessions.dispatch":
            self.dispatches.append(params)
            return {"ok": True, "session_id": params.get("target_session_id", "fixer-1")}
        return {"ok": True}

client = FakeClient()
env = {
    "PATH": sys.argv[4],
    "VIDEO_STUDIO_TICK_MODE": "ring",
    "VIDEO_STUDIO_SELF_DEVICE": "dev-local",
    "VIDEO_STUDIO_DIRECTOR_DEVICE": "dev-local",
    "VIDEO_STUDIO_FILMS_ROOT": sys.argv[2],
    "VIDEO_STUDIO_STATE_DIR": sys.argv[3],
}
# 起始时间：下单后 3 小时（2026-12-31T07:11:56Z），之后跑 24 轮（每轮间隔 2 小时，总跨度 48 小时 > 24h 去重窗）
base_ts = 1798701116.0
rounds = []
for i in range(25):
    before = len(client.dispatches)
    summary = vs_tick.run_once(
        client=client,
        mode="ring",
        now=base_ts + i * 7200.0,
        directory=Path(sys.argv[3]),
        env=env,
    )
    order_dispatches = [
        d for d in client.dispatches[before:]
        if "ord-ua-hist" in d.get("message", "") and d.get("title") != "对账会话状态检查"
    ]
    ua_dispatches = [d for d in order_dispatches if "受理未知" in d.get("message", "")]
    accepted_dispatches = [d for d in order_dispatches if "已接单" in d.get("message", "")]
    rounds.append({
        "round": i + 1,
        "due": summary["due"],
        "fresh": summary["fresh"],
        "rung": summary["rung"],
        "unstuck": summary["unstuck"],
        "reported": summary["reported"],
        "ua_dispatches": ua_dispatches,
        "accepted_dispatches": accepted_dispatches,
    })

log_path = Path(sys.argv[3]) / "due-log.jsonl"
log_rows = [json.loads(line) for line in log_path.read_text(encoding="utf-8").splitlines() if line.strip()]
ua_log_rows = [r for r in log_rows if r.get("key") == "demo-ua|unknown_acceptance|ord-ua-hist"]
queue_log_rows = [r for r in log_rows if r.get("key") == "demo-ua|queue_timeout|ord-ua-hist"]
collect_log_rows = [r for r in log_rows if r.get("key") == "demo-ua|image_uncollected|ord-ua-hist"]
stale_log_rows = [r for r in log_rows if r.get("key") == "demo-ua|external_stale|ord-ua-hist"]
print(json.dumps({
    "total_ua_dispatches": sum(len(r["ua_dispatches"]) for r in rounds),
    "total_accepted_dispatches": sum(len(r["accepted_dispatches"]) for r in rounds),
    "ua_log_rows": ua_log_rows,
    "queue_log_rows": queue_log_rows,
    "collect_log_count": len(collect_log_rows),
    "stale_log_count": len(stale_log_rows),
    "rounds": rounds,
}, ensure_ascii=False))
`;

  const py = spawnSync('python3', ['-c', pyCode, TICK_SCRIPT, filmsRoot, stateDir, process.env.PATH || ''], {
    encoding: 'utf8',
    env: { ...process.env },
  });
  assert.equal(py.status, 0, `python3 失败：${py.stderr}`);
  const out = JSON.parse(py.stdout);

  assert.equal(out.total_ua_dispatches, 1, `25 轮（跨 48 小时）内受理未知提醒应只发 1 次，实际：${out.total_ua_dispatches}`);
  assert.equal(out.total_accepted_dispatches, 0, `25 轮内不应出现含「已接单」的提醒，实际：${out.total_accepted_dispatches}`);
  assert.equal(out.ua_log_rows.length, 1, `due-log.jsonl 中受理未知键应只有 1 条记录，实际：${out.ua_log_rows.length}`);
  assert.equal(out.ua_log_rows[0].key, 'demo-ua|unknown_acceptance|ord-ua-hist');
  assert.equal(out.ua_log_rows[0].level, 0);
  assert.equal(out.ua_log_rows[0].outcome, 'rung');
  assert.equal(out.queue_log_rows.length, 0, '满 2 小时后不应再触发普通 queue_timeout');
  assert.ok(out.collect_log_count >= 1, 'image_uncollected 收取提醒应照旧触发');
  assert.ok(out.stale_log_count >= 1, 'external_stale 外部无结果提醒应照旧触发');

  assert.equal(out.rounds[0].ua_dispatches.length, 1);
  const msg = out.rounds[0].ua_dispatches[0].message;
  assert.match(msg, /受理未知/);
  assert.doesNotMatch(msg, /已接单/);

  for (let i = 1; i < out.rounds.length; i += 1) {
    const r = out.rounds[i];
    assert.equal(r.ua_dispatches.length, 0, `第 ${r.round} 轮不应重复发受理未知提醒`);
  }
});

test('SC2 同一批 30、45、60 分钟夹具去掉平台单号后不再提示已接单', () => {
  const root = join(FIXTURES_DIR, 'reconcile');
  const replay = JSON.parse(readFileSync(join(root, 'snapshot-replay.json'), 'utf8'));
  const disk = readFileSync(join(root, 'films/fixture-disk/orders.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const orders = [...disk, replay.films[0].orders.find(o => o.order_id === 'ord-vid-1')];
  const due = rows => computeDue({ films: [makeFilmSnapshot({ orders: rows })] },
    { ...OPTS, at: '2026-12-16T12:00:00.000Z' }).due;
  const withId = due(orders);
  const withoutId = due(orders.map(({ platform_order_id, ...row }) => row));
  for (const { order_id } of orders) {
    assert.ok(withId.some(a => a.subject === order_id && /已接单/.test(a.reason)));
    const actions = withoutId.filter(a => a.subject === order_id);
    assert.ok(actions.some(a => a.rule.endsWith('_uncollected')));
    assert.ok(actions.every(a => a.rule !== 'queue_timeout' && !/已接单/.test(a.reason)));
  }
});

test('SC2 无平台单号满 45 分钟仍提醒收取，不报已接单，排队期限长于两小时时继续等', () => {
  const order = {
    type: 'order', order_id: 'ord-wait', shot: 'S01', step: 'keyframe',
    owner: 'sess-exec', created_at: '2026-12-31T04:00:00.000Z',
  };
  const dueAt = (minutes, queueTimeoutSec = 1800) => computeDue({
    films: [makeFilmSnapshot({ orders: [order] })],
  }, { ...OPTS, at: new Date(Date.parse(order.created_at) + minutes * 60000).toISOString(), queueTimeoutSec })
    .due.filter(a => a.subject === order.order_id);
  const early = dueAt(45);
  assert.ok(early.some(a => a.rule === 'image_uncollected'));
  for (const action of early) assert.doesNotMatch(action.reason, /已接单/);
  assert.ok(!early.some(a => a.rule === 'queue_timeout'));
  const waiting = dueAt(120, 10800);
  assert.ok(waiting.some(a => a.rule === 'external_stale'));
  assert.ok(!waiting.some(a => a.rule === 'queue_timeout'));
  const queue = dueAt(180, 10800).filter(a => a.rule === 'queue_timeout');
  assert.equal(queue.length, 1);
  assert.equal(queue[0].details.state, 'unknown_acceptance');
  assert.equal(queue[0].once, true);
});

test('SC2 跨越 2 小时边界：从 45 分钟起全程不报已接单，满 2 小时后受理未知只发 1 次且后续 24 轮不重复', (t) => {
  const tmp = createTempEnv('vs-ua-cross-');
  t.after(tmp.cleanup);

  const filmsRoot = join(tmp.root, 'films');
  const filmDir = join(filmsRoot, 'demo-cross');
  const stateDir = join(tmp.root, 'state');
  mkdirSync(filmDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  writeFileSync(join(filmDir, 'film.json'), JSON.stringify({
    codename: 'demo-cross',
    status: 'active',
    director_session: 'sess-director',
  }));
  writeFileSync(join(filmDir, 'shots.json'), JSON.stringify({
    shots: [{ id: 'S01', owner: 'sess-exec' }],
  }));
  writeFileSync(join(filmDir, 'workers.jsonl'), `${JSON.stringify({
    role: 'art', model_group: 'video-art', managed_by: 'model-group', session_id: 'sess-exec', worker_id: null,
  })}\n`);
  writeFileSync(join(filmDir, 'orders.jsonl'), `${JSON.stringify({
    type: 'order',
    order_id: 'ord-cross-1',
    service: 'mj-web',
    shot: 'S01',
    version: 1,
    step: 'keyframe',
    owner: 'sess-exec',
    created_at: '2026-12-31T04:00:00.000Z',
  })}\n`);

  const pyCode = `
import importlib.util, json, sys
from pathlib import Path

spec = importlib.util.spec_from_file_location("vs_tick", sys.argv[1])
vs_tick = importlib.util.module_from_spec(spec)
spec.loader.exec_module(vs_tick)

class FakeClient:
    def __init__(self):
        self.dispatches = []
    def call(self, method, params):
        if method == "sessions.dispatch":
            self.dispatches.append(params)
            return {"ok": True, "session_id": params.get("target_session_id", "fixer-1")}
        return {"ok": True}

client = FakeClient()
env = {
    "PATH": sys.argv[4],
    "VIDEO_STUDIO_TICK_MODE": "ring",
    "VIDEO_STUDIO_SELF_DEVICE": "dev-local",
    "VIDEO_STUDIO_DIRECTOR_DEVICE": "dev-local",
    "VIDEO_STUDIO_FILMS_ROOT": sys.argv[2],
    "VIDEO_STUDIO_STATE_DIR": sys.argv[3],
}
# 2026-12-31T04:00:00Z 的 Unix 时间戳
t0 = 1798689600.0
ua_msgs = []
accepted_msgs = []
for i, minutes in enumerate([45] + [120 + n * 120 for n in range(25)]):
    before = len(client.dispatches)
    vs_tick.run_once(client=client, mode="ring", now=t0 + minutes * 60, directory=Path(sys.argv[3]), env=env)
    for d in client.dispatches[before:]:
        msg = d.get("message", "")
        if "ord-cross-1" in msg and d.get("title") != "对账会话状态检查":
            if "受理未知" in msg:
                ua_msgs.append({"minutes": minutes, "message": msg})
            if "已接单" in msg:
                accepted_msgs.append({"minutes": minutes, "message": msg})

print(json.dumps({
    "all_ua_dispatches": ua_msgs,
    "all_accepted_dispatches": accepted_msgs,
}, ensure_ascii=False))
`;

  const py = spawnSync('python3', ['-c', pyCode, TICK_SCRIPT, filmsRoot, stateDir, process.env.PATH || ''], {
    encoding: 'utf8',
    env: { ...process.env },
  });
  assert.equal(py.status, 0, `python3 失败：${py.stderr}`);
  const out = JSON.parse(py.stdout);

  assert.equal(out.all_ua_dispatches.length, 1, `满 2 小时后 25 轮内受理未知提醒应只发 1 次，实际：${out.all_ua_dispatches.length}`);
  assert.equal(out.all_accepted_dispatches.length, 0, `含 45 分钟在内全程不应发含「已接单」的提醒，实际：${out.all_accepted_dispatches.length}`);
  assert.equal(out.all_ua_dispatches[0].minutes, 120);
  assert.match(out.all_ua_dispatches[0].message, /受理未知/);
  assert.doesNotMatch(out.all_ua_dispatches[0].message, /已接单/);
});

test('预审回归 P2-1：已开工（progress started）与暂停恢复（pauses.jsonl）下账本读回与对账状态完全一致', (t) => {
  const tmp = createTempEnv('vs-ua-align-');
  t.after(tmp.cleanup);
  const dir = join(tmp.root, 'film');
  mkdirSync(dir, { recursive: true });

  const orders = [
    // 下单 3 小时无平台单号，但已进入 running
    { type: 'order', order_id: 'ord-running', service: 'mj-web', shot: 'S01', version: 1, step: 'keyframe', owner: 'sess-exec', created_at: '2027-01-01T09:00:00.000Z' },
    { type: 'progress', order_id: 'ord-running', state: 'running', progress: 20, at: '2027-01-01T09:05:00.000Z' },
    // 下单 3 小时无平台单号，无 progress，但片子暂停了 2 小时（有效耗时仅 1 小时）
    { type: 'order', order_id: 'ord-paused-gap', service: 'mj-web', shot: 'S02', version: 1, step: 'keyframe', owner: 'sess-exec', created_at: '2027-01-01T09:00:00.000Z' },
  ];
  for (const row of orders) appendOrderRecord(dir, row);
  writeFileSync(join(dir, 'pauses.jsonl'), [
    JSON.stringify({ action: 'pause', at: '2027-01-01T09:30:00.000Z', by: 'user', quote: '暂停两小时' }),
    JSON.stringify({ action: 'resume', at: '2027-01-01T11:30:00.000Z', by: 'user', quote: '恢复制作' }),
  ].join('\n') + '\n');

  const intervals = [[Date.parse('2027-01-01T09:30:00.000Z'), Date.parse('2027-01-01T11:30:00.000Z')]];

  // T = 12:00Z（墙钟 3 小时，扣暂停后有效耗时 1 小时）：两单均非 unknown_acceptance
  const at12 = '2027-01-01T12:00:00.000Z';
  const listed12 = new Map(listOrders(dir, { now: at12 }).orders.map((o) => [o.order_id, o]));
  assert.equal(listed12.get('ord-running').state, 'pending', '已开工订单在账本中不标 unknown_acceptance');
  assert.equal(listed12.get('ord-paused-gap').state, 'pending', '扣除暂停后不足 2 小时，账本中不标 unknown_acceptance');

  const due12 = computeDue({ films: [makeFilmSnapshot({ orders, intervals })] }, { ...OPTS, at: at12 }).due;
  assert.ok(!due12.some((a) => a.details?.state === 'unknown_acceptance'), '12:00Z 时对账同样不产生 unknown_acceptance');

  // T = 13:00Z（墙钟 4 小时，扣暂停后有效耗时 2 小时）：ord-running 仍 pending，ord-paused-gap 同步进入 unknown_acceptance
  const at13 = '2027-01-01T13:00:00.000Z';
  const listed13 = new Map(listOrders(dir, { now: at13 }).orders.map((o) => [o.order_id, o]));
  assert.equal(listed13.get('ord-running').state, 'pending');
  assert.equal(listed13.get('ord-paused-gap').state, 'unknown_acceptance');

  const due13 = computeDue({ films: [makeFilmSnapshot({ orders, intervals })] }, { ...OPTS, at: at13 }).due;
  const gapActions = due13.filter((a) => a.subject === 'ord-paused-gap' || a.details?.order_id === 'ord-paused-gap');
  const gapQueues = gapActions.filter((a) => a.rule === 'queue_timeout');
  assert.equal(gapQueues.length, 1);
  assert.equal(gapQueues[0].key, 'unit-ua|unknown_acceptance|ord-paused-gap');
  assert.equal(gapQueues[0].once, true);
  assert.match(gapQueues[0].reason, /受理未知/);
  assert.doesNotMatch(gapQueues[0].reason, /已接单/);
  assert.ok(gapActions.some((a) => a.rule === 'image_uncollected'), '收取提醒照旧保留');
  assert.ok(gapActions.some((a) => a.rule === 'external_stale'), '外部无结果提醒照旧保留');
});

test('预审回归 P2-2：合法单号 a 与 a>unknown_acceptance 正反序均不撞键、各自保留提醒', () => {
  const at = '2027-01-01T12:00:00.000Z';
  const ordA = {
    type: 'order', order_id: 'a', service: 'mj-web', shot: 'S01', step: 'keyframe',
    owner: 'sess-exec', created_at: '2027-01-01T09:00:00.000Z',
  };
  const ordSuffix = {
    type: 'order', order_id: 'a>unknown_acceptance', service: 'mivo', shot: 'S02', step: 'video',
    duration_sec: 5, owner: 'sess-exec', platform_order_id: 'plat-suffix-1', created_at: '2027-01-01T09:00:00.000Z',
  };

  for (const pair of [[ordA, ordSuffix], [ordSuffix, ordA]]) {
    const due = computeDue({ films: [makeFilmSnapshot({ orders: pair })] }, { ...OPTS, at }).due;
    const ua = due.find((a) => a.key === 'unit-ua|unknown_acceptance|a');
    const q = due.find((a) => a.key === 'unit-ua|queue_timeout|a>unknown_acceptance');
    assert.ok(ua, '无平台单号单 a 的受理未知提醒不能被吞掉');
    assert.equal(ua.once, true);
    assert.match(ua.reason, /受理未知/);
    assert.ok(q, '有平台单号单 a>unknown_acceptance 的排队超时提醒不能被吞掉');
    assert.equal(q.once, false);
    assert.match(q.reason, /已接单、排队/);
  }
});
