import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  checkLead,
  classifyLateOriginals,
  computeDue,
  DEADLINE_TABLE,
  indexOrders,
  budgetUsage,
  ruleById,
  SUPERSEDE_POLICY,
} from '../scripts/lib/reconcile-rules.mjs';
import { collectFilmSnapshot } from '../scripts/vs-reconcile.mjs';
import { FIXTURES_DIR, SKILL_ROOT } from './fixtures/helpers.mjs';

const RECONCILE = join(SKILL_ROOT, 'scripts', 'vs-reconcile.mjs');
const FIX = join(FIXTURES_DIR, 'reconcile');
const REPLAY = join(FIX, 'snapshot-replay.json');
const AT = '2026-12-16T12:00:00.000Z';
const OPTS = { at: AT, directorDevice: 'dev-local', buildSession: 'sess-build' };

function runCli(args) {
  return spawnSync(process.execPath, [RECONCILE, ...args], { encoding: 'utf8', env: { ...process.env } });
}

function replaySnapshot() {
  return JSON.parse(readFileSync(REPLAY, 'utf8'));
}

function dueByKey(result) {
  return new Map(result.due.map((a) => [a.key, a]));
}

function film(overrides = {}) {
  return {
    codename: 'unit',
    status: 'active',
    director_session: 'sess-director',
    shots: [],
    orders: [],
    qc: [],
    approvals: { requests: [], decisions: [] },
    master: null,
    acceptance: { requests: [], results: [] },
    disk_free_gb: 500,
    ...overrides,
  };
}

// ---------------------------------------------------------------- SC1：回放同输入同输出
test('SC1 回放夹具：同一份输入跑两遍，输出逐字节相同，且等于存档的期望输出', () => {
  const args = ['--replay', REPLAY, '--at', AT, '--director-device', 'dev-local', '--build-session', 'sess-build'];
  const first = runCli(args);
  const second = runCli(args);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(second.status, 0, second.stderr);
  assert.ok(first.stdout.length > 0);
  assert.equal(first.stdout, second.stdout);
  assert.equal(first.stdout, readFileSync(join(FIX, 'expected-due.json'), 'utf8'));
});

test('SC1 动作列表按 key 排序、不重复，每条动作都带 target 与 target_device', () => {
  const result = computeDue(replaySnapshot(), OPTS);
  const keys = result.due.map((a) => a.key);
  assert.deepEqual(keys, [...keys].sort());
  assert.equal(new Set(keys).size, keys.length);
  for (const a of result.due) {
    for (const field of ['key', 'film', 'rule', 'action', 'role', 'target', 'target_device', 'reason']) {
      assert.ok(Object.prototype.hasOwnProperty.call(a, field), `${a.key} 缺 ${field}`);
    }
  }
  // 只算 active 的片子
  assert.deepEqual(result.films, ['fixture-3shots', 'fixture-done']);
  assert.ok(!keys.some((k) => k.startsWith('fixture-draft|')));
});

test('SC1 vs-reconcile 不改快照对象（纯计算）', () => {
  const snap = replaySnapshot();
  const before = JSON.stringify(snap);
  computeDue(snap, OPTS);
  assert.equal(JSON.stringify(snap), before);
});

// ---------------------------------------------------------------- 期限表
test('期限表共 14 行：上一版 12 行删 2 行（Colab、渲染心跳）、加 2 行、再加排队超时和没登记的会话（#338）', () => {
  assert.equal(DEADLINE_TABLE.length, 14);
  const ids = DEADLINE_TABLE.map((r) => r.id);
  assert.equal(new Set(ids).size, 14);
  assert.ok(!ids.some((id) => /colab|render_heartbeat/.test(id)));
  for (const rule of DEADLINE_TABLE) {
    assert.ok(['owner', 'producer', 'director', 'build'].includes(rule.role), rule.id);
    assert.ok(Number.isFinite(rule.deadline_sec) && rule.deadline_sec >= 0, rule.id);
    assert.ok(rule.action && rule.action_zh && rule.wait, rule.id);
  }
});

test('SC4 关卡 0 裁定卡 24 小时没回复 → 导演，经 BUILD 提醒 1 次', () => {
  const rule = ruleById('g0_ruling_pending');
  assert.equal(rule.role, 'director');
  assert.equal(rule.deadline_sec, 24 * 3600);
  assert.equal(rule.once, true);
  assert.match(rule.action_zh, /BUILD/);

  const req = (created) => film({ approvals: { requests: [{ gate: 'g0', version: 1, created_at: created }], decisions: [] } });
  const at = '2026-12-16T12:00:00.000Z';
  const fresh = computeDue({ films: [req('2026-12-15T12:00:01.000Z')] }, { ...OPTS, at });
  assert.equal(fresh.due.length, 0, '不足 24 小时不提醒');
  const due = computeDue({ films: [req('2026-12-15T12:00:00.000Z')] }, { ...OPTS, at });
  assert.equal(due.due.length, 1);
  const [a] = due.due;
  assert.equal(a.rule, 'g0_ruling_pending');
  assert.equal(a.role, 'director');
  assert.equal(a.target, 'sess-director');
  assert.equal(a.once, true);
  assert.equal(a.upper_role, 'build');

  const answered = film({
    approvals: {
      requests: [{ gate: 'g0', version: 1, created_at: '2026-12-10T00:00:00.000Z' }],
      decisions: [{ gate: 'g0', version: 1, decision: 'change', budget: null }],
    },
  });
  assert.equal(computeDue({ films: [answered] }, OPTS).due.length, 0, '有裁定（不论过没过）就不再催');
});

test('SC4 验片报告无效后 30 分钟没有新报告 → 导演换候选重验；有新报告就不提醒', () => {
  const rule = ruleById('qc_report_invalid');
  assert.equal(rule.role, 'director');
  assert.equal(rule.deadline_sec, 30 * 60);
  assert.equal(rule.action, 'requeue_qc');
  assert.match(rule.action_zh, /换候选重验/);

  const invalid = { shot: 'S01', attempt: 2, kind: 'video', result: 'invalid', valid: false, invalid_reason: 'CANARY_MISSED', at: '2026-12-16T11:30:00.000Z' };
  const due = computeDue({ films: [film({ qc: [invalid] })] }, OPTS);
  assert.deepEqual(due.due.map((a) => a.key), ['unit|qc_report_invalid|S01@v2']);
  assert.equal(due.due[0].action, 'requeue_qc');

  const human = { ...invalid, result: 'needs_human', invalid_streak: 2 };
  assert.equal(computeDue({ films: [film({ qc: [human] })] }, OPTS).due.length, 0);
  const notYet = computeDue({ films: [film({ qc: [{ ...invalid, at: '2026-12-16T11:30:01.000Z' }] })] }, OPTS);
  assert.equal(notYet.due.length, 0);

  const renewed = film({ qc: [invalid, { shot: 'S01', attempt: 3, kind: 'video', result: 'fail', valid: true, at: '2026-12-16T11:45:00.000Z' }] });
  assert.equal(computeDue({ films: [renewed] }, OPTS).due.filter((a) => a.rule === 'qc_report_invalid').length, 0);
});

// ---------------------------------------------------------------- SC3：排队超时与补单
test('SC3 已接单但排队超过 30 分钟 → 导演查同一单和素材库，动作带补单约束', () => {
  const rule = ruleById('queue_timeout');
  assert.equal(rule.deadline_sec, 30 * 60);
  assert.equal(rule.role, 'director');
  assert.equal(rule.action, 'check_same_order_and_library');
  assert.equal(rule.action_zh, '导演查同一单和素材库');

  const order = { type: 'order', order_id: 'ord-a', shot: 'S01', step: 'video', duration_sec: 5, owner: 'sess-exec', created_at: '2026-12-16T11:30:00.000Z' };
  const due = computeDue({ films: [film({ orders: [order] })] }, OPTS);
  const q = due.due.find((a) => a.rule === 'queue_timeout');
  assert.ok(q, '30 分钟整到期');
  assert.equal(q.target, 'sess-director');
  assert.equal(q.details.order_id, 'ord-a');
  assert.deepEqual(q.details.supersede, SUPERSEDE_POLICY);
  assert.equal(q.details.supersede.requires_approved_budget, true);
  assert.equal(q.details.supersede.record_field, 'supersedes');
  assert.equal(q.details.supersede.late_original, 'store_separately');

  const early = computeDue({ films: [film({ orders: [{ ...order, created_at: '2026-12-16T11:30:01.000Z' }] })] }, OPTS);
  assert.equal(early.due.filter((a) => a.rule === 'queue_timeout').length, 0, '不足 30 分钟不算排队超时');

  const started = computeDue({
    films: [film({ orders: [order, { type: 'progress', order_id: 'ord-a', state: 'running', progress: 10, at: '2026-12-16T11:40:00.000Z' }] })],
  }, OPTS);
  assert.equal(started.due.filter((a) => a.rule === 'queue_timeout').length, 0, '已开始生成的单不算排队');

  const local = computeDue({ films: [film({ orders: [{ ...order, step: 'render' }] })] }, OPTS);
  assert.equal(local.due.filter((a) => a.rule === 'queue_timeout').length, 0, '本机渲染不是外部排队');

  const custom = computeDue({ films: [film({ orders: [{ ...order, created_at: '2026-12-16T11:50:00.000Z' }] })] }, { ...OPTS, queueTimeoutSec: 600 });
  assert.equal(custom.due.filter((a) => a.rule === 'queue_timeout').length, 1, '期限可调（试跑后调）');
});

test('SC3 补单动用已批件数：补单计入已用件数；记了 supersedes 的原单不再催收取和排队', () => {
  const orders = [
    { type: 'order', order_id: 'ord-a', shot: 'S01', step: 'video', duration_sec: 5, owner: 'sess-exec', created_at: '2026-12-16T09:00:00.000Z' },
    { type: 'order', order_id: 'ord-b', shot: 'S01', step: 'video', duration_sec: 5, owner: 'sess-exec', supersedes: 'ord-a', created_at: '2026-12-16T11:55:00.000Z' },
  ];
  const decisions = [{ gate: 'g2', version: 1, decision: 'pass', budget: { images: 0, videos: 2, video_sec: 10 } }];
  const due = computeDue({ films: [film({ orders, approvals: { requests: [], decisions } })] }, OPTS);
  const keys = due.due.map((a) => a.key);
  assert.ok(!keys.some((k) => k.includes('|ord-a')), `原单已被取代，不再催：${keys.join(', ')}`);
  const budget = due.due.find((a) => a.key === 'unit|budget_80|videos@2');
  assert.ok(budget, '补单占用已批件数：2 段都算已用');
  assert.equal(budget.details.used, 2);
});

test('SC3 原单晚到另存：和补单同路径或同指纹 → 立即叫导演另存；不撞也提醒一次「不当同一张」', () => {
  const base = [
    { type: 'order', order_id: 'ord-a', shot: 'S01', step: 'video', created_at: '2026-12-16T08:00:00.000Z' },
    { type: 'order', order_id: 'ord-b', shot: 'S01', step: 'video', supersedes: 'ord-a', created_at: '2026-12-16T08:40:00.000Z' },
    { type: 'collect', source: 'collect', order_id: 'ord-b', shot: 'S01', step: 'video', files: [{ path: 'shots/S01/v1/clip.mp4', sha256: 'bbb' }], collected_at: '2026-12-16T08:50:00.000Z' },
  ];
  const lateSamePath = { type: 'collect', source: 'collect', order_id: 'ord-a', shot: 'S01', step: 'video', files: [{ path: 'shots/S01/v1/clip.mp4', sha256: 'aaa' }], collected_at: '2026-12-16T11:00:00.000Z' };
  const lateSameSha = { ...lateSamePath, files: [{ path: 'shots/S01/v1/late/ord-a.mp4', sha256: 'bbb' }] };
  const lateApart = { ...lateSamePath, files: [{ path: 'shots/S01/v1/late/ord-a.mp4', sha256: 'aaa' }] };

  const clash = classifyLateOriginals(indexOrders([...base, lateSamePath]));
  assert.equal(clash.length, 1);
  assert.equal(clash[0].superseded_by, 'ord-b');
  assert.deepEqual(clash[0].clashes, [{ path: 'shots/S01/v1/clip.mp4', kind: 'same_path' }]);
  assert.deepEqual(classifyLateOriginals(indexOrders([...base, lateSameSha]))[0].clashes, [{ path: 'shots/S01/v1/late/ord-a.mp4', kind: 'same_sha256' }]);
  assert.deepEqual(classifyLateOriginals(indexOrders([...base, lateApart]))[0].clashes, []);

  const dueClash = computeDue({ films: [film({ orders: [...base, lateSamePath] })] }, OPTS).due.filter((a) => a.rule === 'queue_timeout');
  assert.deepEqual(dueClash.map((a) => a.key), ['unit|queue_timeout|ord-a>late>clash']);
  assert.equal(dueClash[0].once, false, '撞了不是只提醒 1 次');
  assert.equal(dueClash[0].repeat_sec, 20 * 60, '撞了每 20 分钟再叫导演，直到另存');
  assert.equal(dueClash[0].details.policy, 'store_separately');

  const dueApart = computeDue({ films: [film({ orders: [...base, lateApart] })] }, OPTS).due.filter((a) => a.rule === 'queue_timeout');
  assert.deepEqual(dueApart.map((a) => a.key), ['unit|queue_timeout|ord-a>late']);
  assert.equal(dueApart[0].once, true);
  assert.equal(dueApart[0].repeat_sec, null);

  // 晚到的原单不是这一镜的片段：不因它要求验片（补单已验过）。
  const qcPassed = [{ shot: 'S01', attempt: 1, kind: 'video', result: 'pass', valid: true, at: '2026-12-16T09:00:00.000Z' }];
  const due = computeDue({ films: [film({ orders: [...base, lateApart], qc: qcPassed })] }, OPTS);
  assert.equal(due.due.filter((a) => a.rule === 'qc_missing').length, 0);
});

// ---------------------------------------------------------------- 其他行
test('回放夹具覆盖期限表的每条规则（除只在子 9 起用的以外）且目标正确', () => {
  const m = dueByKey(computeDue(replaySnapshot(), OPTS));
  const rulesHit = new Set([...m.values()].map((a) => a.rule));
  for (const rule of DEADLINE_TABLE) assert.ok(rulesHit.has(rule.id), `夹具没有覆盖 ${rule.id}`);

  assert.equal(m.get('fixture-3shots|image_uncollected|ord-img-1').target, 'sess-exec-a');
  assert.equal(m.get('fixture-3shots|image_uncollected|ord-img-1').target_device, 'dev-local', '只写会话号 → 导演电脑');
  const remote = m.get('fixture-3shots|media_uncollected|ord-vid-2');
  assert.equal(remote.target_device, 'dev-other');
  assert.equal(remote.upper, 'sess-director');
  assert.ok(!m.has('fixture-3shots|queue_timeout|ord-vid-2'), '已在生成（progress）的单不算排队');
  assert.equal(m.get('fixture-3shots|qc_missing|S01@2026-12-16T11:30:00.000Z').role, 'producer');
  assert.equal(m.get('fixture-3shots|acceptance_pending|delivery-v1').role, 'build');
  assert.equal(m.get('fixture-3shots|acceptance_pending|delivery-v1').target, 'sess-build');
  assert.equal(m.get('fixture-done|assemble_due|master@2026-12-16T10:00:00.000Z').target_device, 'dev-local');
  assert.ok(!m.has('fixture-3shots|gate_pending|g2-v1'), '不足 24 小时的关卡请求不催');
  assert.ok(!m.has('fixture-3shots|gate_pending|g1-v1'), '有批准的关卡不催');
});

test('视频收取 20 分钟到期，key 固定不随时间变（重敲间隔交给 tick 按 repeat_sec 处理）；出图不重敲', () => {
  const order = { type: 'order', order_id: 'ord-v', shot: 'S01', step: 'video', owner: 'sess-exec', created_at: '2026-12-16T11:40:00.000Z' };
  const at = (iso) => computeDue({ films: [film({ orders: [order] })] }, { ...OPTS, at: iso }).due.filter((a) => a.rule === 'media_uncollected');
  assert.deepEqual(at('2026-12-16T11:59:59.000Z'), []);
  for (const iso of ['2026-12-16T12:00:00.000Z', '2026-12-16T12:20:00.000Z', '2026-12-16T13:00:00.000Z']) {
    const due = at(iso);
    assert.deepEqual(due.map((a) => a.key), ['unit|media_uncollected|ord-v'], iso);
    assert.equal(due[0].repeat_sec, 1200);
  }
  const img = computeDue({ films: [film({ orders: [{ ...order, step: 'keyframe' }] })] }, OPTS).due.find((a) => a.rule === 'image_uncollected');
  assert.equal(img.repeat_sec, null);
});

test('预审回归：valid:false 的「通过」报告不算通过，不触发合成、不吞掉探活', () => {
  const qc = [{ shot: 'S01', attempt: 1, kind: 'video', result: 'pass', valid: false, invalid_reason: 'CANARY_MISSED', at: '2026-12-16T11:00:00.000Z' }];
  const orders = [{ type: 'order', order_id: 'ord-o', shot: 'S01', step: 'keyframe', owner: 'sess-exec', created_at: '2026-12-16T04:00:00.000Z' },
    { type: 'collect', source: 'collect', order_id: 'ord-o', shot: 'S01', step: 'keyframe', files: [], collected_at: '2026-12-16T04:05:00.000Z' }];
  const due = computeDue({ films: [film({ shots: [{ id: 'S01', owner: 'sess-exec' }], qc, orders })] }, OPTS);
  const rules = due.due.map((a) => a.rule).sort();
  assert.deepEqual(rules, ['owner_idle', 'qc_report_invalid']);
});

test('lead 退回回归：已批件数与 budget.mjs 同口径——其他关卡只看最新版，最新版是 change 或不带预算就不回退算旧版', () => {
  const orders = [1, 2, 3, 4].map((n) => ({ type: 'order', order_id: `ord-${n}`, shot: 'S01', step: 'keyframe', created_at: '2026-12-16T11:59:00.000Z' }));
  const decide = (decisions) => budgetUsage(film({ orders, approvals: { requests: [], decisions } }));
  // g1 v1 批 10 张，v2 改批 5 张 → 只算 v2：已批 5，已用 4（80%）应提醒
  const v2Pass = [
    { gate: 'g1', version: 1, decision: 'pass', budget: { images: 10, videos: 0, video_sec: 0 } },
    { gate: 'g1', version: 2, decision: 'pass', budget: { images: 5, videos: 0, video_sec: 0 } },
  ];
  assert.equal(decide(v2Pass).approved.images, 5);
  const due = computeDue({ films: [film({ orders, approvals: { requests: [], decisions: v2Pass } })] }, OPTS);
  assert.ok(due.due.some((a) => a.key === 'unit|budget_80|images@5'));
  // 最新版是 change 或不带预算：不计入，也不回退算 v1
  assert.equal(decide([v2Pass[0], { gate: 'g1', version: 2, decision: 'change', budget: { images: 5 } }]).approved.images, 0);
  assert.equal(decide([v2Pass[0], { gate: 'g1', version: 2, decision: 'pass', budget: null }]).approved.images, 0);
  // budget 关卡各版累加，加上 g2 最新版
  const sum = decide([
    { gate: 'budget', version: 1, decision: 'pass', budget: { images: 2 } },
    { gate: 'budget', version: 2, decision: 'pass', budget: { images: 3 } },
    { gate: 'budget', version: 3, decision: 'change', budget: { images: 100 } },
    { gate: 'g2', version: 1, decision: 'pass', budget: { images: 7 } },
  ]);
  assert.equal(sum.approved.images, 12);
  // 同一 budget 版本出现两次只计一次
  assert.equal(decide([
    { gate: 'budget', version: 1, decision: 'pass', budget: { images: 2 } },
    { gate: 'budget', version: 1, decision: 'pass', budget: { images: 2 } },
  ]).approved.images, 2);
});

test('lead 退回回归（复现原数据）：g1-v1 pass 10 + g1-v2 change + budget-v1 pass 5、已用 4 张 → 已批 5，发 budget_80', () => {
  const orders = [1, 2, 3, 4].map((n) => ({ type: 'order', order_id: `ord-${n}`, shot: 'S01', step: 'keyframe', created_at: '2026-12-16T11:59:00.000Z' }));
  const decisions = [
    { gate: 'g1', version: 1, decision: 'pass', budget: { images: 10, videos: 0, video_sec: 0 } },
    { gate: 'g1', version: 2, decision: 'change', budget: null },
    { gate: 'budget', version: 1, decision: 'pass', budget: { images: 5, videos: 0, video_sec: 0 } },
  ];
  const f = film({ orders, approvals: { requests: [], decisions } });
  assert.equal(budgetUsage(f).approved.images, 5);
  const due = computeDue({ films: [f] }, OPTS);
  assert.ok(due.due.some((a) => a.key === 'unit|budget_80|images@5'), due.due.map((a) => a.key).join(', '));
});

test('预审回归：预览渲染（render_preview / preview:true）不是片段，不催验片', () => {
  const orders = [
    { type: 'render', source: 'render', shot: 'S01', step: 'render_preview', preview: true, files: [], rendered_at: '2026-12-16T11:30:00.000Z' },
    { type: 'render', source: 'render', shot: 'S02', step: 'render', preview: true, files: [], rendered_at: '2026-12-16T11:30:00.000Z' },
  ];
  assert.equal(computeDue({ films: [film({ orders })] }, OPTS).due.filter((a) => a.rule === 'qc_missing').length, 0);
  const real = [{ type: 'render', source: 'render', shot: 'S01', step: 'render', files: [], rendered_at: '2026-12-16T11:30:00.000Z' }];
  assert.equal(computeDue({ films: [film({ orders: real })] }, OPTS).due.filter((a) => a.rule === 'qc_missing').length, 1);
});

test('预审回归：补单链和二次补单都按全部后继补单查撞车', () => {
  const o = (id, extra = {}) => ({ type: 'order', order_id: id, shot: 'S01', step: 'video', created_at: '2026-12-16T08:00:00.000Z', ...extra });
  const c = (id, path, at) => ({ type: 'collect', source: 'collect', order_id: id, shot: 'S01', step: 'video', files: [{ path, sha256: id }], collected_at: at });
  const chain = [o('ord-1'), o('ord-2', { supersedes: 'ord-1' }), o('ord-3', { supersedes: 'ord-2' }),
    c('ord-3', 'shots/S01/v1/clip.mp4', '2026-12-16T09:00:00.000Z'), c('ord-1', 'shots/S01/v1/clip.mp4', '2026-12-16T11:00:00.000Z')];
  const lateChain = classifyLateOriginals(indexOrders(chain));
  assert.equal(lateChain.length, 1);
  assert.deepEqual(lateChain[0].superseded_by_all, ['ord-2', 'ord-3']);
  assert.deepEqual(lateChain[0].clashes, [{ path: 'shots/S01/v1/clip.mp4', kind: 'same_path' }]);
  assert.ok(computeDue({ films: [film({ orders: chain })] }, OPTS).due.some((a) => a.key === 'unit|queue_timeout|ord-1>late>clash'));

  const retry = [o('ord-1'), o('ord-2', { supersedes: 'ord-1' }), { type: 'fail', order_id: 'ord-2', failed_at: '2026-12-16T08:30:00.000Z' },
    o('ord-3', { supersedes: 'ord-1' }), c('ord-3', 'shots/S01/v1/clip.mp4', '2026-12-16T09:00:00.000Z'),
    c('ord-1', 'shots/S01/v1/clip.mp4', '2026-12-16T11:00:00.000Z')];
  const lateRetry = classifyLateOriginals(indexOrders(retry));
  assert.equal(lateRetry[0].superseded_by, 'ord-2');
  assert.deepEqual(lateRetry[0].superseded_by_all, ['ord-2', 'ord-3']);
  assert.equal(lateRetry[0].clashes.length, 1);
});

test('预审回归：同一时间的两份验片报告取版本号大的', () => {
  const at = '2026-12-16T11:00:00.000Z';
  const invalidThenPass = [
    { shot: 'S01', attempt: 1, kind: 'video', result: 'invalid', valid: false, at },
    { shot: 'S01', attempt: 2, kind: 'video', result: 'pass', valid: true, at },
  ];
  const due = computeDue({ films: [film({ shots: [{ id: 'S01', owner: '' }], qc: invalidThenPass })] }, OPTS).due.map((a) => a.rule);
  assert.deepEqual(due, ['assemble_due']);
  const passThenInvalid = [
    { shot: 'S01', attempt: 1, kind: 'video', result: 'pass', valid: true, at },
    { shot: 'S01', attempt: 2, kind: 'video', result: 'invalid', valid: false, at },
  ];
  const due2 = computeDue({ films: [film({ shots: [{ id: 'S01', owner: '' }], qc: passThenInvalid })] }, OPTS).due.map((a) => a.rule);
  assert.deepEqual(due2, ['qc_report_invalid']);
});

test('收取、失败后不再催；没写执行会话的单回落到导演并标 NO_OWNER_SESSION', () => {
  const order = { type: 'order', order_id: 'ord-i', shot: 'S01', step: 'keyframe', created_at: '2026-12-16T11:00:00.000Z' };
  const due = computeDue({ films: [film({ orders: [order] })] }, OPTS).due.find((a) => a.rule === 'image_uncollected');
  assert.equal(due.role, 'director');
  assert.equal(due.target, 'sess-director');
  assert.equal(due.fallback, 'NO_OWNER_SESSION');
  const collected = [order, { type: 'collect', source: 'collect', order_id: 'ord-i', shot: 'S01', step: 'keyframe', files: [], collected_at: '2026-12-16T11:05:00.000Z' }];
  assert.equal(computeDue({ films: [film({ orders: collected })] }, OPTS).due.length, 0);
  const failed = [order, { type: 'fail', order_id: 'ord-i', reason: 'x', failed_at: '2026-12-16T11:05:00.000Z' }];
  assert.equal(computeDue({ films: [film({ orders: failed })] }, OPTS).due.length, 0);
});

test('导演电脑未知时只写会话号的目标 target_device 为 null（tick 会当成不是本机）', () => {
  const due = computeDue({ films: [film({ disk_free_gb: 1 })] }, { ...OPTS, directorDevice: null });
  assert.equal(due.due.length, 1);
  assert.equal(due.due[0].target, 'sess-director');
  assert.equal(due.due[0].target_device, null);
});

// ---------------------------------------------------------------- 读片子目录
test('从片子目录采集快照：读 film.json、shots.json、orders.jsonl、qc/、approvals/、acceptance/，只读不写', () => {
  const dir = join(FIX, 'films', 'fixture-disk');
  const listing = () => readdirSync(dir, { recursive: true }).sort().map((p) => `${p}:${statSync(join(dir, p)).mtimeMs}`);
  const before = listing();
  const snap = collectFilmSnapshot(dir, { diskFreeGb: () => 321.04 });
  assert.deepEqual(listing(), before, '采集不改任何文件');
  assert.equal(snap.codename, 'fixture-disk');
  assert.equal(snap.status, 'active');
  assert.equal(snap.disk_free_gb, 321);
  assert.equal(snap.orders.length, 2);
  assert.deepEqual(snap.qc, [{ shot: 'S01', attempt: 1, kind: 'keyframe', result: 'pass', valid: true, invalid_reason: null, at: '2026-12-16T10:00:00.000Z' }]);
  assert.deepEqual(snap.approvals.requests.map((r) => `${r.gate}-v${r.version}`), ['g0-v1', 'g1-v1']);
  assert.deepEqual(snap.approvals.decisions, [{ gate: 'g1', version: 1, decision: 'pass', budget: { images: 10, videos: 2, video_sec: 10 } }]);
  assert.deepEqual(snap.acceptance, { requests: [{ name: 'delivery-v1', created_at: '2026-12-16T11:50:00.000Z' }], results: [] });
  assert.equal(snap.master, null);

  const due = computeDue({ films: [snap] }, OPTS);
  assert.deepEqual(due.due.map((a) => a.key), [
    'fixture-disk|g0_ruling_pending|g0-v1',
    'fixture-disk|image_uncollected|ord-1',
    'fixture-disk|media_uncollected|ord-2',
    'fixture-disk|queue_timeout|ord-1',
    'fixture-disk|queue_timeout|ord-2',
  ]);
});

test('CLI 读片子根目录；坏的 orders.jsonl 判失败（退出码 1），不输出半截结果', () => {
  const ok = runCli(['--films-root', join(FIX, 'films'), '--at', AT, '--director-device', 'dev-local']);
  assert.equal(ok.status, 0, ok.stderr);
  const parsed = JSON.parse(ok.stdout);
  assert.deepEqual(parsed.films, ['fixture-disk']);
  assert.ok(parsed.due.some((a) => a.key === 'fixture-disk|g0_ruling_pending|g0-v1'));

  const missing = runCli(['--at', AT]);
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout, '');
  assert.match(missing.stderr, /NO_FILMS_ROOT/);

  const bad = runCli(['--replay', join(FIX, 'does-not-exist.json'), '--at', AT]);
  assert.equal(bad.status, 1);
  assert.equal(bad.stdout, '');

  const tmp = mkdtempSync(join(tmpdir(), 'vs-reconcile-'));
  try {
    cpSync(join(FIX, 'films', 'fixture-disk'), join(tmp, 'broken'), { recursive: true });
    writeFileSync(join(tmp, 'broken', 'orders.jsonl'), '{"type":"order","order_id":"x"\n');
    const broken = runCli(['--films-root', tmp, '--at', AT, '--director-device', 'dev-local']);
    assert.equal(broken.status, 1);
    assert.equal(broken.stdout, '');
    assert.match(broken.stderr, /BAD_JSON/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

import { filmWatch, sessionDecision } from '../scripts/lib/reconcile-rules.mjs';

test('导演、制作、验片只查已登记会话，原片订单只列未收，关卡等待不续跑', () => {
  const film = { status: 'active', codename: 'sample', directory: 'films/sample', director_session: 'dir',
    shots: [{ id: 'one', owner: 'make' }],
    workers: ['make', 'qc'].map(role => ({ role, session_id: role, managed_by: 'studio', model_group: 'video-' + role })),
    orders: ['taken', 'pending', 'failed'].map(order_id => ({ type: 'order', order_id, owner: 'make', step: 'video' })) };
  film.orders.push({ type: 'collect', order_id: 'taken' }, { type: 'fail', order_id: 'failed' });
  const jobs = filmWatch(film, 'here', 'build');
  assert.deepEqual(jobs.map(j => j.address), ['dir', 'make', 'qc']);
  assert.match(jobs[1].context, /films\/sample.*pending.*先查.*不重新下单/);
  assert.doesNotMatch(jobs[1].context, /taken|failed/);
  const job = { ...jobs[1], session: 'make' };
  const d = { ok: true, session_id: 'make', queued_count: 0, queue_paused: false };
  assert.equal(sessionDecision({ ...d, phase: 'idle' }, job), 'rest');
  assert.equal(sessionDecision({ ...d, phase: 'errored' }, job, { attempts: 2 }), 'replace');
  assert.equal(sessionDecision({ ...d, phase: 'running' }, job), 'busy');
  assert.deepEqual(filmWatch({ ...film, approvals: { requests: [{ gate: 'pass', version: 1 }] } }), []);
});

test('混用本机地址与裸会话号仍识别制作，尚无片段不催验片', () => {
  const film = { status: 'active', codename: 'sample', director_session: 'dir',
    shots: [{ id: 'one', owner: 'make' }],
    workers: ['make', 'qc'].map(role => ({ role, session_id: 'here::' + role, managed_by: 'studio', model_group: 'video-' + role })) };
  assert.deepEqual(filmWatch(film, 'here', 'build').map(j => j.expected), [false, true, false]);
});

test('只查最新在岗登记，草稿和被替代单不催验片，待主控复核只叫主控', () => {
  const qc = { role: 'qc', worker_id: 'qc', session_id: 'old', model_group: 'video-qc', managed_by: 'studio' };
  const film = { status: 'active', codename: 'film', director_session: 'lead',
    workers: [qc, { ...qc, session_id: 'new' }, { ...qc, worker_id: 'other' }, { worker_id: 'other', archived: true }],
    shots: [{ id: 's', owner: 'make' }],
    orders: [{ type: 'order', order_id: 'old', step: 'video' },
      { type: 'order', order_id: 'draft', shot: 's', step: 'video', phase: 'draft', supersedes: 'old' },
      { type: 'collect', order_id: 'draft', step: 'video', shot: 's', at: '2026-12-01T00:00:00Z' },
      { type: 'preview', segment: 's', card: 'a', drafts: ['draft'] }] };
  assert.deepEqual(filmWatch(film).map(j => [j.role, j.expected]), [['lead', false]]);
  film.orders.push({ type: 'reply', segment: 's', card: 'a' });
  const jobs = filmWatch(film);
  assert.deepEqual(jobs.map(j => j.address), ['lead', 'new']);
  assert.equal(jobs[0].role, 'lead');
  assert.doesNotMatch(jobs[0].context, /old/);
  assert.equal(jobs[1].expected, false);
  film.qc = [{ shot: 's', result: 'pending', awaiting_routes: ['video-lead'], at: '2026-12-01T01:00:00Z' }];
  assert.deepEqual(filmWatch(film).map(j => j.expected), [true, false]);
});

test('4010 和普通用量描述不按鉴权或欠费处理', () => {
  const job = { session: 's' };
  const digest = { ok: true, phase: 'errored', session_id: 's', queued_count: 0, queue_paused: false };
  assert.equal(sessionDecision({ ...digest, error: 'usage balance 4010' }, job), 'resume');
  assert.equal(sessionDecision({ ...digest, error: 'HTTP 401' }, job), 'report');
});

test('单段确认只暂停该段，其他段继续制作和验片，旧回复不能解锁新卡', () => {
  const film = { status: 'active', director_session: 'lead',
    shots: [{ id: 's1', owner: 'm1' }, { id: 's2', owner: 'm2' }],
    workers: ['m1', 'm2', 'qc'].map(session_id => ({ session_id, managed_by: 'studio',
      role: session_id === 'qc' ? 'qc' : 'make', model_group: 'video-' + session_id })),
    orders: [{ type: 'order', order_id: 'd1', step: 'video', phase: 'draft', shot: 's1' },
      { type: 'collect', order_id: 'd1', shot: 's1', step: 'video' },
      { type: 'preview', segment: '1', card: 'new', drafts: ['d1'] },
      { type: 'reply', segment: '1', card: 'old' },
      { type: 'render', shot: 's2', step: 'video', at: '2026-12-01T00:00:00Z' }] };
  const jobs = () => filmWatch(film).map(j => [j.address, j.expected]);
  assert.deepEqual(jobs(), [['lead', false], ['m2', true], ['qc', false]]);
  film.shots.push({ id: 's3' });
  assert.deepEqual(jobs(), [['lead', true], ['m2', true], ['qc', false]]);
  film.shots.pop();
  film.orders.push({ type: 'reply', segment: '1', card: 'new' });
  assert.deepEqual(jobs(), [['lead', false], ['m1', true], ['m2', true], ['qc', false]]);
});

test('一轮结束仍可续跑，先核实身份、等待、活动与队列状态', () => {
  const job = { session: 'owner', expected: true };
  const decide = (extra, state) => sessionDecision({
    ok: true, session_id: job.session, phase: 'finished', queued_count: 0, ...extra,
  }, job, state);
  for (const phase of ['idle', 'finished', 'completed']) {
    assert.equal(decide({ phase }), 'resume');
    assert.equal(decide({ phase, queue_paused: null }), 'resume');
    assert.equal(decide({ phase }, { idleSent: true }), 'rest');
  }
  assert.equal(decide({ session_id: 'other', concluded: true }), 'missing');
  for (const key of ['archived', 'closed', 'concluded', 'pending_question', 'waiting_user']) {
    assert.equal(decide({ [key]: true, running: true }), 'rest');
  }
  assert.equal(decide({ phase: 'unknown', tool_in_flight: true }), 'busy');
  assert.equal(decide({ phase: 'unknown', queued_count: 1 }), 'missing');
  for (const extra of [{ queued_count: 1 }, { queue_paused: true }, { queue_block: true }, { running: true }]) {
    assert.equal(decide(extra), 'busy');
  }
  for (const extra of [{ queued_count: null }, { queued_count: undefined }, { queue_paused: 0 }]) {
    assert.equal(decide(extra), 'missing');
  }
});

test('未分派片段先由主控出包，盲审只催待审报告点名的路线', () => {
  const film = { status: 'active', director_session: 'dir', shots: [{ id: 's' }],
    workers: ['qc', 'qc-b'].map(role => ({ role, session_id: role, managed_by: 'studio', model_group: 'video-' + role })),
    orders: [{ type: 'render', shot: 's', step: 'video', at: AT }], qc: [] };
  const expected = () => filmWatch(film).map(j => [j.address, j.expected]);
  assert.deepEqual(expected(), [['dir', true], ['qc', false], ['qc-b', false]]);
  film.qc.push({ shot: 's', kind: 'video', result: 'pending', awaiting_routes: ['video-qc'], at: AT });
  assert.deepEqual(expected(), [['dir', false], ['qc', true], ['qc-b', false]]);
  film.qc[0].awaiting_routes = ['video-qc-b'];
  assert.deepEqual(expected(), [['dir', false], ['qc', false], ['qc-b', true]]);
});

test('大于 64 KiB 的监视 JSON 经管道完整输出', () => {
  const dir = mkdtempSync(join(tmpdir(), 'watch-'));
  try {
    const file = join(dir, 'replay.json');
    const snapshot = replaySnapshot();
    snapshot.films = [{ status: 'active', codename: 'large', director_session: 'dir',
      shots: Array.from({ length: 5000 }, (_, i) => ({ id: 'shot-' + i })) }];
    writeFileSync(file, JSON.stringify(snapshot));
    const result = spawnSync(process.execPath, [RECONCILE, '--replay', file, '--at', AT,
      '--director-device', 'here', '--build-session', 'build'], {
      encoding: 'utf8', env: { ...process.env, VIDEO_STUDIO_TICK_MODE: 'ring' },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(Buffer.byteLength(result.stdout) > 65536);
    assert.equal(JSON.parse(result.stdout).watch[0].progress.at(-1)[0], 'shot-4999');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('只有台账当前受管的视频路由可派工，镜头归属本身不授权', () => {
  const worker = { session_id: 'make', role: 'make', managed_by: 'studio', model_group: 'video-make' };
  const watch = workers => filmWatch({ status: 'active', director_session: 'dir', workers,
    shots: [{ id: 'one', owner: 'make' }] }).map(j => [j.address, j.dispatched]);
  assert.deepEqual(watch([worker]), [['dir', false], ['make', true]]);
  assert.deepEqual(watch([]), [['dir', false]]);
  for (const change of [{ archived: true }, { status: 'released' }, { managed_by: null }, { model_group: 'other' }]) {
    assert.deepEqual(watch([worker, { ...worker, ...change }]), [['dir', false]]);
  }
});

test('缺明确派单时只允许续跑，切换与换人改为上报一次', () => {
  const digest = { ok: true, session_id: 'worker', queued_count: 0 };
  for (const [phase, action] of [['usage-limit', 'switch'], ['errored', 'replace']]) {
    const error = { ...digest, phase, suggested_route: true };
    const state = { attempts: 2 };
    const base = { session: 'worker', expected: true };
    assert.equal(sessionDecision(error, { ...base, dispatched: true }, state), action);
    for (const job of [base, { ...base, dispatched: false }, { ...base, dispatched: 'true' }]) {
      assert.equal(sessionDecision({ ...digest, phase: 'idle' }, job), 'resume');
      assert.equal(sessionDecision(error, job, state), 'report');
      assert.equal(sessionDecision(error, job, { ...state, reported: true }), 'hold');
    }
  }
});

test('暂停排除到期动作和巡检，恢复时扣除两小时，保留暂停前的排队时间', () => {
  const at = Date.parse(AT);
  const f = film({ orders: [{ type: 'order', order_id: 'o', step: 'video', owner: 'maker',
    created_at: new Date(at - 130 * 60000).toISOString() }] });
  const due = () => computeDue({ films: [f] }, OPTS).due;
  assert.ok(due().some(a => a.rule === 'queue_timeout'));
  f.paused = true;
  assert.deepEqual(due(), []);
  assert.deepEqual(filmWatch(f, 'dev-local', 'build'), []);
  f.paused = false;
  f.intervals = [[at - 120 * 60000, at]];
  assert.ok(filmWatch(f, 'dev-local', 'build').length);
  assert.ok(!due().some(a => a.rule === 'queue_timeout'));
  const later = new Date(at + 20 * 60000).toISOString();
  const queue = computeDue({ films: [f] }, { ...OPTS, at: later }).due.find(a => a.rule === 'queue_timeout');
  assert.equal(queue.due_at, later);
});

test('#691 回归：checkLead 拒绝 Opus 5.6 及别名候选，合法独立主控照常选用', () => {
  const makers = [{ id: 'M', online: true, producing: true, current_route: { harness: 'acp', model: 'gemini-4-neon' } }];
  const astraLead = { id: 'lead-astra', online: true, producing: false, current_route: { harness: 'codex', model: 'gpt-6.3-astra' } };

  for (const alias of ['claude-opus-5-6', 'claude-opus-5.6', 'opus56', 'anthropic/claude-opus-5-6', 'claude-5.6-opus']) {
    const opusLead = { id: 'lead-56', online: true, producing: false, current_route: { harness: 'cc', model: alias } };
    assert.deepEqual(
      checkLead({ candidates: [opusLead], makers, complete: true }),
      { action: 'request' },
      `仅 Opus 5.6 (${alias}) 候选时不得返回 use`,
    );
    assert.deepEqual(
      checkLead({ candidates: [opusLead, astraLead], makers, complete: true }),
      { action: 'use', id: 'lead-astra' },
      `混入 Opus 5.6 (${alias}) 时应跳过并选用合法 Astra 主控`,
    );
  }

  assert.deepEqual(checkLead({ candidates: [astraLead], makers, complete: true }), { action: 'use', id: 'lead-astra' });
});

test('迁入副本按片号保留最长账本，暂停不派发，分叉两侧留待核', async t => {
  const { collectSnapshot } = await import('../scripts/vs-reconcile.mjs');
  const a = mkdtempSync(join(tmpdir(), 'film-a-'));
  const b = mkdtempSync(join(tmpdir(), 'film-b-'));
  const order = { type:'order', order_id:'old', shot:'s', step:'video', version:1 };
  for (const dir of [a,b]) {
    t.after(() => rmSync(dir, {recursive:true, force:true}));
    writeFileSync(join(dir,'film.json'), JSON.stringify({codename:'same',status:'active'}));
    writeFileSync(join(dir,'orders.jsonl'), JSON.stringify(order));
  }
  const rows = [order, {type:'collect', order_id:'old', platform_order_id:'late'}];
  writeFileSync(join(b,'orders.jsonl'), rows.map(r => JSON.stringify(r)).join('\n'));
  writeFileSync(join(b,'pauses.jsonl'), JSON.stringify({action:'pause',by:'test',quote:'stop',at:AT}));
  for (const films of [[a,b],[b,a]]) {
    const snapshot = collectSnapshot({films});
    assert.equal(snapshot.films.length, 1);
    assert.deepEqual(snapshot.films[0].orders, rows);
    assert.equal(snapshot.films[0].paused, true);
    assert.deepEqual(computeDue(snapshot, OPTS).due, []);
  }
  writeFileSync(join(a,'orders.jsonl'), JSON.stringify({...order, shot:'other'}));
  const conflict = collectSnapshot({films:[a,b]});
  assert.deepEqual(conflict.films, []);
  assert.equal(conflict.warnings[0].code, 'FILM_MAPPING_CONFLICT');
  assert.deepEqual(conflict.warnings[0].directories, [a,b]);
});
