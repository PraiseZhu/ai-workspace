import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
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
import { FIXTURES_DIR, SKILL_ROOT, VS_BIN } from './fixtures/helpers.mjs';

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
test('期限表共 15 行：上一版 12 行删 2 行（Colab、渲染心跳）、加 2 行、再加排队超时、没登记的会话（#338）和本版下一步到期（#907）', () => {
  assert.equal(DEADLINE_TABLE.length, 15);
  const ids = DEADLINE_TABLE.map((r) => r.id);
  assert.equal(new Set(ids).size, 15);
  assert.ok(ids.includes('next_step_due'));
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

  const order = { type: 'order', order_id: 'ord-a', platform_order_id: 'mock-ord-a', shot: 'S01', step: 'video', duration_sec: 5, owner: 'sess-exec', created_at: '2026-12-16T11:30:00.000Z' };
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
test('回放夹具覆盖期限表的每条规则（除只在子 9 起用和 #907 新增的以外）且目标正确', () => {
  const m = dueByKey(computeDue(replaySnapshot(), OPTS));
  const rulesHit = new Set([...m.values()].map((a) => a.rule));
  for (const rule of DEADLINE_TABLE) {
    if (rule.id === 'next_step_due') continue; // 旧回放快照不含 next_steps（保持旧快照输出逐字不变），由专用用例覆盖
    assert.ok(rulesHit.has(rule.id), `夹具没有覆盖 ${rule.id}`);
  }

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
  const f = film({ orders: [{ type: 'order', order_id: 'o', platform_order_id: 'mock-o', step: 'video', owner: 'maker',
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
  const limited = [ { action: 'pause', by: 'test', quote: 'stop', at: AT },
    { action: 'resume', scope: 'preproduction', by: 'test', quote: 'resume', at: AT } ];
  writeFileSync(join(a, 'pauses.jsonl'), JSON.stringify(limited[0]));
  writeFileSync(join(b, 'pauses.jsonl'), limited.map(row => JSON.stringify(row)).join('\n'));
  for (const films of [[a, b], [b, a]]) {
    assert.equal(collectSnapshot({ films }).films[0].preproduction_resumed, false);
  }
  writeFileSync(join(a,'orders.jsonl'), JSON.stringify({...order, shot:'other'}));
  const conflict = collectSnapshot({films:[a,b]});
  assert.deepEqual(conflict.films, []);
  assert.equal(conflict.warnings[0].code, 'FILM_MAPPING_CONFLICT');
  assert.deepEqual(conflict.warnings[0].directories, [a,b]);
});

// ---------------------------------------------------------------- #907：next_step_due
test('#907 SC2 next_step_due：active 无订单且过 due_at 输出 1 条叫醒 owner，未到期/已 done/非 active 为 0 条，同输入含 --at 输出逐字相同', (t) => {
  const openStep = {
    version: 'v2',
    step: 'wait_start',
    owner: 'dev-local::sess-director',
    due_at: '2026-12-16T12:00:00.000Z',
    receipts: ['card-101', 'msg-102'],
    status: 'open',
    recorded_at: '2026-12-16T11:00:00.000Z',
  };

  // 到期（at === due_at）：无订单 active 片子输出 1 条，owner 为导演时 role=director、upper_role=build
  const due = computeDue({ films: [film({ next_steps: [openStep] })] }, OPTS);
  const nextDue = due.due.filter((a) => a.rule === 'next_step_due');
  assert.equal(nextDue.length, 1);
  const [act] = nextDue;
  assert.equal(act.key, 'unit|next_step_due|v2/wait_start@dev-local::sess-director');
  assert.equal(act.role, 'director');
  assert.equal(act.target, 'sess-director');
  assert.equal(act.target_device, 'dev-local');
  assert.equal(act.upper_role, 'build');
  assert.equal(act.upper, 'sess-build');
  assert.equal(act.due_at, '2026-12-16T12:00:00.000Z');
  assert.deepEqual(act.details, {
    version: 'v2',
    step: 'wait_start',
    receipts: ['card-101', 'msg-102'],
    due_at: '2026-12-16T12:00:00.000Z',
  });
  assert.match(act.reason, /v2/);
  assert.match(act.reason, /wait_start/);
  assert.match(act.reason, /card-101/);
  assert.match(act.reason, /msg-102/);
  assert.match(act.reason, /先查回执.*不重发/);

  // owner 为非导演会话时 role=owner、upper_role=director
  const workerDue = computeDue(
    { films: [film({ next_steps: [{ ...openStep, owner: 'dev-local::sess-worker' }] })] },
    OPTS,
  ).due.filter((a) => a.rule === 'next_step_due');
  assert.equal(workerDue.length, 1);
  assert.equal(workerDue[0].role, 'owner');
  assert.equal(workerDue[0].target, 'sess-worker');
  assert.equal(workerDue[0].upper_role, 'director');
  assert.equal(workerDue[0].upper, 'sess-director');

  // 未到期：0 条
  assert.equal(
    computeDue({ films: [film({ next_steps: [openStep] })] }, { ...OPTS, at: '2026-12-16T11:59:59.000Z' }).due.length,
    0,
  );

  // 已 done：0 条
  const doneRows = [openStep, { ...openStep, status: 'done', recorded_at: '2026-12-16T11:30:00.000Z' }];
  assert.equal(computeDue({ films: [film({ next_steps: doneRows })] }, OPTS).due.length, 0);

  // 片子非 active（draft / delivered / closed）或已暂停：0 条
  for (const status of ['draft', 'delivered', 'closed']) {
    assert.equal(computeDue({ films: [film({ status, next_steps: [openStep] })] }, OPTS).due.length, 0, status);
  }
  assert.equal(computeDue({ films: [film({ paused: true, next_steps: [openStep] })] }, OPTS).due.length, 0);

  // 真实片子目录经 vs.mjs next set 登记后，vs-reconcile.mjs 只读跑：到期前 0 条、到期后 1 条、同输入跑两次逐字相同且不改目录文件
  const dir = mkdtempSync(join(tmpdir(), 'vs-next-reconcile-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    join(dir, 'film.json'),
    JSON.stringify({ codename: 'pre-roll', status: 'active', director_session: 'dev-local::sess-lead' }, null, 2) + '\n',
  );
  const setRes = spawnSync(
    process.execPath,
    [
      VS_BIN, 'next', 'set',
      '--film', dir,
      '--version', 'v3',
      '--step', 'confirm_cards',
      '--owner', 'dev-local::sess-lead',
      '--due-at', '2026-12-16T12:00:00Z',
      '--receipt', 'card-907',
      '--at', '2026-12-16T11:00:00Z',
    ],
    { encoding: 'utf8' },
  );
  assert.equal(setRes.status, 0, setRes.stderr);

  const hashDir = () => readdirSync(dir).sort().map((name) => `${name}:${createHash('sha256').update(readFileSync(join(dir, name))).digest('hex')}`);
  const hashesBefore = hashDir();

  const beforeRun = runCli(['--film', dir, '--at', '2026-12-16T11:59:59Z', '--director-device', 'dev-local', '--build-session', 'sess-build']);
  assert.equal(beforeRun.status, 0, beforeRun.stderr);
  assert.equal(JSON.parse(beforeRun.stdout).due.filter((a) => a.rule === 'next_step_due').length, 0);

  const afterArgs = ['--film', dir, '--at', '2026-12-16T12:00:01Z', '--director-device', 'dev-local', '--build-session', 'sess-build'];
  const after1 = runCli(afterArgs);
  const after2 = runCli(afterArgs);
  assert.equal(after1.status, 0, after1.stderr);
  assert.equal(after2.status, 0, after2.stderr);
  assert.equal(after1.stdout, after2.stdout, '同输入含 --at 两次输出逐字相同');
  const parsedAfter = JSON.parse(after1.stdout);
  const afterNext = parsedAfter.due.filter((a) => a.rule === 'next_step_due');
  assert.equal(afterNext.length, 1);
  assert.equal(afterNext[0].target, 'sess-lead');
  assert.equal(afterNext[0].role, 'director');
  assert.deepEqual(afterNext[0].details.receipts, ['card-907']);
  assert.deepEqual(hashDir(), hashesBefore, 'vs-reconcile.mjs 只读不改片子目录');

  // 损坏的 next.jsonl 判失败（退出码 1），不输出半截结果
  writeFileSync(join(dir, 'next.jsonl'), '{"version":"v3"\n');
  const bad = runCli(afterArgs);
  assert.equal(bad.status, 1);
  assert.equal(bad.stdout, '');
  assert.match(bad.stderr, /BAD_JSON/);
});

test('#907 SC3 owner 已归档按现有升级只上报一次且 24h 内不重复；同动作 key 已叫醒不重复叫醒；done 后不再叫醒', (t) => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'vs-next-tick-'));
  t.after(() => rmSync(tmpRoot, { recursive: true, force: true }));
  const filmDir = join(tmpRoot, 'film');
  const stateArchivedLead = join(tmpRoot, 'state-archived-lead');
  const stateArchivedWorker = join(tmpRoot, 'state-archived-worker');
  const stateActive = join(tmpRoot, 'state-active');
  cpSync(join(FIX, 'films', 'fixture-disk'), filmDir, { recursive: true });
  // 清空旧片订单/关卡，只保留无订单的 active 片子
  writeFileSync(join(filmDir, 'film.json'), JSON.stringify({ codename: 'wake-film', status: 'active', director_session: 'dev-local::sess-lead' }) + '\n');
  writeFileSync(join(filmDir, 'orders.jsonl'), '');
  rmSync(join(filmDir, 'approvals'), { recursive: true, force: true });
  rmSync(join(filmDir, 'acceptance'), { recursive: true, force: true });
  rmSync(join(filmDir, 'qc'), { recursive: true, force: true });
  rmSync(join(filmDir, 'shots.json'), { force: true });

  const setOk = spawnSync(
    process.execPath,
    [
      VS_BIN, 'next', 'set',
      '--film', filmDir,
      '--version', 'v4',
      '--step', 'await_roll',
      '--owner', 'dev-local::sess-lead',
      '--due-at', '2026-12-16T12:00:00Z',
      '--receipt', 'card-keep-1',
      '--at', '2026-12-16T11:30:00Z',
    ],
    { encoding: 'utf8' },
  );
  assert.equal(setOk.status, 0, setOk.stderr);

  const python = process.platform === 'win32' ? 'python' : 'python3';
  const pyScript = `
import importlib.util, json, os, sys
from pathlib import Path

skill_root = Path(sys.argv[1])
film_dir = sys.argv[2]
state_lead = Path(sys.argv[3])
state_worker = Path(sys.argv[4])
state_active = Path(sys.argv[5])

spec = importlib.util.spec_from_file_location("vs_tick", skill_root / "scripts" / "vs-tick.py")
vs_tick = importlib.util.module_from_spec(spec)
spec.loader.exec_module(vs_tick)

T0 = 1_797_422_400.0  # 2026-12-16T12:00:00Z

class FakeClient:
    def __init__(self, errors=None):
        self.calls = []
        self.errors = errors or {}
    def call(self, method, params):
        self.calls.append((method, params))
        target = params.get("target_session_id")
        if target in self.errors:
            raise vs_tick.RpcError(self.errors[target], "fake")
        return {"ok": True, "target_session_id": target or "sess-new-fixer"}

base_env = {
    **os.environ,
    "VIDEO_STUDIO_SELF_DEVICE": "dev-local",
    "VIDEO_STUDIO_DIRECTOR_DEVICE": "dev-local",
    "VIDEO_STUDIO_FIXER_SESSION": "dev-local::sess-fixer",
    "VIDEO_STUDIO_BUILD_SESSION": "",
    "VIDEO_STUDIO_FILMS_ROOT": "",
}
def run_real_reconcile(at_iso, env):
    import subprocess
    res = subprocess.run(
        ["node", str(skill_root / "scripts" / "vs-reconcile.mjs"),
         "--film", film_dir, "--at", at_iso,
         "--director-device", "dev-local", "--build-session", "dev-local::sess-build"],
        capture_output=True, text=True, check=True, env=env,
    )
    return json.loads(res.stdout)

# 1) owner(主控) 已归档：首轮尝试叫醒失败后立即经修复员上报 BUILD 1 次；24h 内多轮不重复上报
c1 = FakeClient(errors={"sess-lead": "ARCHIVED"})
for delta in (0, 300, 1800, 3600, 23 * 3600):
    vs_tick.run_once(client=c1, reconcile=run_real_reconcile, mode="ring", now=T0 + delta, directory=state_lead, env=base_env)
lead_dispatches = [(p.get("target_session_id"), p.get("message", "")) for m, p in c1.calls if m == "sessions.dispatch"]

# 2) owner(非导演执行会话) 已归档：立即上报给导演 1 次；24h 内不重复上报
c2 = FakeClient(errors={"sess-worker": "ARCHIVED"})
def worker_reconcile(at_iso, env):
    data = run_real_reconcile(at_iso, env)
    for a in data["due"]:
        a["role"] = "owner"
        a["target"] = "sess-worker"
        a["upper_role"] = "director"
        a["upper"] = "sess-lead"
    return data
for delta in (0, 300, 1800, 12 * 3600):
    vs_tick.run_once(client=c2, reconcile=worker_reconcile, mode="ring", now=T0 + delta, directory=state_worker, env=base_env)
worker_dispatches = [(p.get("target_session_id"), p.get("message", "")) for m, p in c2.calls if m == "sessions.dispatch"]

# 3) owner 正常在线：首轮叫醒 1 次（带 receipts 且要求先查回执不重发）；同 key 在 5m/15m 不重复叫醒；20m 疏通、40m 上报
c3 = FakeClient()
for delta in (0, 300, 900):
    vs_tick.run_once(client=c3, reconcile=run_real_reconcile, mode="ring", now=T0 + delta, directory=state_active, env=base_env)
active_before_escalate = [(p.get("target_session_id"), p.get("message", "")) for m, p in c3.calls if m == "sessions.dispatch"]
vs_tick.run_once(client=c3, reconcile=run_real_reconcile, mode="ring", now=T0 + 21 * 60, directory=state_active, env=base_env)
vs_tick.run_once(client=c3, reconcile=run_real_reconcile, mode="ring", now=T0 + 41 * 60, directory=state_active, env=base_env)
active_after_escalate = [(p.get("target_session_id"), p.get("message", "")) for m, p in c3.calls if m == "sessions.dispatch"]

# 4) next done 之后再跑对账：0 到期、0 投递
import subprocess
subprocess.run(
    ["node", str(skill_root / "scripts" / "vs.mjs"), "next", "done",
     "--film", film_dir, "--version", "v4", "--step", "await_roll"],
    check=True, capture_output=True, text=True,
)
before_done_count = len(c3.calls)
s_done = vs_tick.run_once(client=c3, reconcile=run_real_reconcile, mode="ring", now=T0 + 46 * 60, directory=state_active, env=base_env)

print(json.dumps({
    "lead_dispatches": lead_dispatches,
    "worker_dispatches": worker_dispatches,
    "active_before_escalate": active_before_escalate,
    "active_after_escalate": active_after_escalate,
    "after_done_new_calls": len(c3.calls) - before_done_count,
    "after_done_due": s_done["due"],
}, ensure_ascii=False))
`;

  const pyRes = spawnSync(
    python,
    ['-c', pyScript, SKILL_ROOT, filmDir, stateArchivedLead, stateArchivedWorker, stateActive],
    { encoding: 'utf8' },
  );
  assert.equal(pyRes.status, 0, pyRes.stderr);
  const out = JSON.parse(pyRes.stdout);

  // 1) 主控归档：仅尝试叫醒 sess-lead（失败）+ 经修复员 sess-fixer 上报 BUILD 1 次，24h 内无重复
  assert.deepEqual(out.lead_dispatches.map(([target]) => target), ['sess-lead', 'sess-fixer']);
  assert.match(out.lead_dispatches[1][1], /视频对账：上报 dev-local::sess-build/);
  assert.match(out.lead_dispatches[1][1], /ARCHIVED/);
  assert.match(out.lead_dispatches[1][1], /card-keep-1/);

  // 2) 非导演 owner 归档：尝试叫醒 sess-worker（失败）+ 上报给导演 sess-lead 1 次，24h 内无重复
  assert.deepEqual(out.worker_dispatches.map(([target]) => target), ['sess-worker', 'sess-lead']);
  assert.match(out.worker_dispatches[1][1], /ARCHIVED/);

  // 3) 正常在线：同动作 key 在 0/5/15 分钟只叫醒 1 次，正文带 version/step/receipts 且要求不重发；20/40m 沿用现有疏通和上报
  assert.equal(out.active_before_escalate.length, 1);
  assert.equal(out.active_before_escalate[0][0], 'sess-lead');
  assert.match(out.active_before_escalate[0][1], /v4/);
  assert.match(out.active_before_escalate[0][1], /await_roll/);
  assert.match(out.active_before_escalate[0][1], /card-keep-1/);
  assert.match(out.active_before_escalate[0][1], /先查回执.*不重发/);
  assert.deepEqual(out.active_after_escalate.map(([target]) => target), ['sess-lead', 'sess-fixer', 'sess-fixer']);
  assert.match(out.active_after_escalate[1][1], /视频对账：疏通/);
  assert.match(out.active_after_escalate[2][1], /视频对账：上报/);

  // 4) next done 之后对账不再叫醒
  assert.equal(out.after_done_due, 0);
  assert.equal(out.after_done_new_calls, 0);
});

test('#907 预审回归：旧片目录别名不中断整轮对账、同片副本按前缀取最长 next 台账、换人后新 owner 收到首次叫醒', async (t) => {
  const { collectSnapshot } = await import('../scripts/vs-reconcile.mjs');
  const root = mkdtempSync(join(tmpdir(), 'vs-next-reg-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // 1) 目录软链传入的无 next.jsonl 旧片不影响整轮对账；软链 next.jsonl 本身仍被拒
  const realA = join(root, 'real-a');
  const realB = join(root, 'real-b');
  const aliasA = join(root, 'alias-a');
  cpSync(join(FIX, 'films', 'fixture-disk'), realA, { recursive: true });
  cpSync(join(FIX, 'films', 'fixture-disk'), realB, { recursive: true });
  writeFileSync(
    join(realB, 'film.json'),
    JSON.stringify({ ...JSON.parse(readFileSync(join(realB, 'film.json'), 'utf8')), codename: 'fixture-disk-b' }, null, 2) + '\n',
  );
  symlinkSync(realA, aliasA);

  const realRun = runCli(['--film', realA, '--film', realB, '--at', AT, '--director-device', 'dev-local', '--build-session', 'sess-build']);
  const aliasRun = runCli(['--film', aliasA, '--film', realB, '--at', AT, '--director-device', 'dev-local', '--build-session', 'sess-build']);
  assert.equal(realRun.status, 0, realRun.stderr);
  assert.equal(aliasRun.status, 0, aliasRun.stderr);
  assert.deepEqual(JSON.parse(aliasRun.stdout).due, JSON.parse(realRun.stdout).due);

  const outsideNext = join(root, 'outside.jsonl');
  writeFileSync(outsideNext, '');
  symlinkSync(outsideNext, join(realA, 'next.jsonl'));
  const badLink = runCli(['--film', realA, '--at', AT, '--director-device', 'dev-local']);
  assert.equal(badLink.status, 1);
  assert.match(badLink.stderr, /INVALID_ASSET/);
  rmSync(join(realA, 'next.jsonl'));

  // 2) 同片副本无订单时，按共同前缀独立选取最长 next 台账，顺序无关；分叉报 FILM_MAPPING_CONFLICT
  const copyA = join(root, 'copy-a');
  const copyB = join(root, 'copy-b');
  for (const dir of [copyA, copyB]) {
    cpSync(join(FIX, 'films', 'fixture-disk'), dir, { recursive: true });
    writeFileSync(join(dir, 'film.json'), JSON.stringify({ codename: 'twin', status: 'active', director_session: 'dev-local::sess-lead' }) + '\n');
    writeFileSync(join(dir, 'orders.jsonl'), '');
    rmSync(join(dir, 'approvals'), { recursive: true, force: true });
    rmSync(join(dir, 'acceptance'), { recursive: true, force: true });
    rmSync(join(dir, 'qc'), { recursive: true, force: true });
    rmSync(join(dir, 'shots.json'), { force: true });
  }
  const openRow = {
    version: 'v1', step: 'wait_start', owner: 'dev-local::sess-lead',
    due_at: '2026-12-16T12:00:00.000Z', receipts: ['c1'], status: 'open', recorded_at: '2026-12-16T11:00:00.000Z',
  };
  const doneRow = { ...openRow, status: 'done', recorded_at: '2026-12-16T11:30:00.000Z' };

  // 仅 B 有过期步骤：[A,B] 与 [B,A] 均输出 1 条 next_step_due
  writeFileSync(join(copyB, 'next.jsonl'), `${JSON.stringify(openRow)}\n`);
  for (const pair of [[copyA, copyB], [copyB, copyA]]) {
    const snap = collectSnapshot({ films: pair, diskFreeGb: () => 500 });
    assert.equal(snap.films.length, 1);
    assert.equal(computeDue(snap, OPTS).due.filter((a) => a.rule === 'next_step_due').length, 1);
  }
  // A 有 open，B 在相同行后追加 done：[A,B] 与 [B,A] 均输出 0 条
  writeFileSync(join(copyA, 'next.jsonl'), `${JSON.stringify(openRow)}\n`);
  writeFileSync(join(copyB, 'next.jsonl'), `${JSON.stringify(openRow)}\n${JSON.stringify(doneRow)}\n`);
  for (const pair of [[copyA, copyB], [copyB, copyA]]) {
    const snap = collectSnapshot({ films: pair, diskFreeGb: () => 500 });
    assert.equal(snap.films.length, 1);
    assert.equal(computeDue(snap, OPTS).due.filter((a) => a.rule === 'next_step_due').length, 0);
  }
  // A 与 B 分叉：两种顺序都报 FILM_MAPPING_CONFLICT 且不输出片子
  writeFileSync(join(copyB, 'next.jsonl'), `${JSON.stringify({ ...openRow, step: 'diverged' })}\n`);
  for (const pair of [[copyA, copyB], [copyB, copyA]]) {
    const snap = collectSnapshot({ films: pair, diskFreeGb: () => 500 });
    assert.equal(snap.films.length, 0);
    assert.equal(snap.warnings[0].code, 'FILM_MAPPING_CONFLICT');
  }

  // 3) 已到期步骤改派新 owner 后，新 owner 立即收到首次叫醒，且对同一新 owner 后续去重
  const reassignDir = join(root, 'reassign-film');
  const stateDir = join(root, 'state-reassign');
  cpSync(copyA, reassignDir, { recursive: true });
  rmSync(join(reassignDir, 'next.jsonl'), { force: true });
  assert.equal(
    spawnSync(process.execPath, [
      VS_BIN, 'next', 'set', '--film', reassignDir, '--version', 'v5', '--step', 'handoff',
      '--owner', 'dev-local::sess-a', '--due-at', '2026-12-16T12:00:00Z', '--receipt', 'rcpt-1',
    ], { encoding: 'utf8' }).status,
    0,
  );

  const python = process.platform === 'win32' ? 'python' : 'python3';
  const pyReassign = `
import importlib.util, json, os, subprocess, sys
from pathlib import Path

skill_root, film_dir, state_dir = Path(sys.argv[1]), sys.argv[2], Path(sys.argv[3])
spec = importlib.util.spec_from_file_location("vs_tick", skill_root / "scripts" / "vs-tick.py")
vs_tick = importlib.util.module_from_spec(spec)
spec.loader.exec_module(vs_tick)

T0 = 1_797_422_400.0
class FakeClient:
    def __init__(self):
        self.calls = []
    def call(self, method, params):
        self.calls.append((method, params))
        return {"ok": True, "target_session_id": params.get("target_session_id") or "sess-fixer"}

env = {**os.environ, "VIDEO_STUDIO_SELF_DEVICE": "dev-local", "VIDEO_STUDIO_DIRECTOR_DEVICE": "dev-local", "VIDEO_STUDIO_BUILD_SESSION": ""}
def rec(at_iso, _env):
    r = subprocess.run(
        ["node", str(skill_root / "scripts" / "vs-reconcile.mjs"), "--film", film_dir, "--at", at_iso,
         "--director-device", "dev-local", "--build-session", "dev-local::sess-build"],
        capture_output=True, text=True, check=True, env=env,
    )
    return json.loads(r.stdout)

c = FakeClient()
# 12:00 叫醒 A
vs_tick.run_once(client=c, reconcile=rec, mode="ring", now=T0, directory=state_dir, env=env)
# 12:02 改派给 B
subprocess.run(
    ["node", str(skill_root / "scripts" / "vs.mjs"), "next", "set", "--film", film_dir,
     "--version", "v5", "--step", "handoff", "--owner", "dev-local::sess-b",
     "--due-at", "2026-12-16T12:00:00Z", "--receipt", "rcpt-1"],
    check=True, capture_output=True, text=True,
)
# 12:05 立即叫醒新 owner B；12:10 对 B 去重不重复叫醒
vs_tick.run_once(client=c, reconcile=rec, mode="ring", now=T0 + 300, directory=state_dir, env=env)
vs_tick.run_once(client=c, reconcile=rec, mode="ring", now=T0 + 600, directory=state_dir, env=env)
print(json.dumps([p.get("target_session_id") for m, p in c.calls if m == "sessions.dispatch"]))
`;
  const pyOut = spawnSync(python, ['-c', pyReassign, SKILL_ROOT, reassignDir, stateDir], { encoding: 'utf8' });
  assert.equal(pyOut.status, 0, pyOut.stderr);
  assert.deepEqual(JSON.parse(pyOut.stdout), ['sess-a', 'sess-b']);
});

test('#926 SC1 仅恢复开拍前只叫醒到期的下一步，完全暂停和旧快照不叫醒', () => {
  const source = replaySnapshot().films.find(f => f.codename === 'fixture-3shots');
  const step = { version: 'v1', step: 'await_roll', owner: 'dev-local::owner', due_at: AT, status: 'open' };
  const f = { ...source, next_steps: [step] };
  const due = (at) => computeDue({ films: [f] }, { ...OPTS, at }).due;
  const after = '2026-12-16T12:00:01Z';
  const rules = due(after).map(a => a.rule);
  for (const rule of ['media_uncollected', 'qc_report_invalid', 'budget_80']) assert.ok(rules.includes(rule), rule);
  f.paused = true;
  assert.deepEqual(due(after), []);
  for (const value of [false, null, 'true', 1]) {
    f.preproduction_resumed = value;
    assert.deepEqual(due(after), []);
  }
  f.preproduction_resumed = true;
  assert.deepEqual(due('2026-12-16T11:59:59Z'), []);
  assert.deepEqual(due(after).map(a => [a.rule, a.target]), [['next_step_due', 'owner']]);
  f.status = 'closed';
  assert.deepEqual(due(after), []);
});

test('#926 SC2 暂停目录仅恢复开拍前后，现场对账与快照回放一致且只读', t => {
  const root = mkdtempSync(join(tmpdir(), 'vs-resume-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = mkdtempSync(join(root, 'film-'));
  const owner = 'dev-local::sess-lead';
  writeFileSync(join(dir, 'film.json'), JSON.stringify(film({ director_session: owner })));
  const vs = (...args) => {
    const r = spawnSync(process.execPath, [VS_BIN, ...args, '--film', dir], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  const read = (...args) => {
    const r = runCli([...args, '--at', '2026-12-16T12:00:01Z', '--director-device', 'dev-local']);
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  const hashes = () => readdirSync(dir, { recursive: true }).sort().map(name =>
    [name, createHash('sha256').update(readFileSync(join(dir, name))).digest('hex')]);
  vs('pause', '--by', 'tester', '--quote', '暂停');
  vs('next', 'set', '--version', 'v1', '--step', 'await_roll', '--owner', owner,
    '--due-at', AT, '--at', '2026-12-16T11:00:00Z');
  const paused = hashes();
  assert.deepEqual(read('--film', dir).due, []);
  assert.deepEqual(hashes(), paused);
  vs('resume', '--scope', 'preproduction', '--by', 'tester', '--quote', '只恢复开拍前');
  const before = hashes();
  const snap = read('--film', dir, '--dump-snapshot');
  assert.equal(snap.films[0].paused, true);
  assert.equal(snap.films[0].preproduction_resumed, true);
  const path = join(root, 'snapshot.json');
  writeFileSync(path, JSON.stringify(snap));
  const live = read('--film', dir);
  assert.deepEqual(live.due.map(a => [a.rule, a.target, a.role]), [['next_step_due', 'sess-lead', 'director']]);
  assert.deepEqual(read('--replay', path), live);
  assert.deepEqual(hashes(), before);
});

// ---------------------------------------------------------------- #980：收图后返修不报原单晚到，撞车与时间缺失照旧
test('#980 SC1 收图后返修不报晚到；同路径或同指纹撞车照旧 20 分钟重提；晚于/等于或时间缺失照旧报晚到；补单链各按直接补单判断', () => {
  const mkOrder = (id, createdAt, extra = {}) => {
    const row = { type: 'order', order_id: id, shot: 'P19', step: 'keyframe', ...extra };
    if (createdAt !== undefined) row.created_at = createdAt;
    return row;
  };
  const mkCollect = (id, collectedAt, path, sha256) => {
    const row = {
      type: 'collect',
      source: 'collect',
      order_id: id,
      shot: 'P19',
      step: 'keyframe',
      files: [{ path, sha256 }],
    };
    if (collectedAt !== undefined) row.collected_at = collectedAt;
    return row;
  };
  const lateActions = (orders) => computeDue({ films: [film({ orders })] }, OPTS).due.filter((a) => a.rule === 'queue_timeout');

  // 1) 收图后返修且不撞车（对应 P19 v7 02:11:26Z 收图，v8 02:34:46Z 才下单返修）：标为 rework_after_collect，不生成晚到提醒
  const reworkClean = [
    mkOrder('ord-v7', '2026-12-16T02:05:00.000Z'),
    mkCollect('ord-v7', '2026-12-16T02:11:26.000Z', 'shots/P19/v7/frame.png', 'sha-v7'),
    mkOrder('ord-v8', '2026-12-16T02:34:46.000Z', { supersedes: 'ord-v7' }),
    mkCollect('ord-v8', '2026-12-16T02:40:00.000Z', 'shots/P19/v8/frame.png', 'sha-v8'),
  ];
  assert.deepEqual(lateActions(reworkClean), []);
  const reworkClassified = classifyLateOriginals(indexOrders(reworkClean));
  assert.equal(reworkClassified.length, 1);
  assert.equal(reworkClassified[0].classification, 'rework_after_collect');
  assert.deepEqual(reworkClassified[0].clashes, []);

  // 合法闰日同样正常判为收图后返修
  const reworkLeapDay = [
    mkOrder('ord-leap-a', '2024-02-29T02:05:00Z'),
    mkCollect('ord-leap-a', '2024-02-29T02:11:26Z', 'shots/P19/leap-a.png', 'sha-la'),
    mkOrder('ord-leap-b', '2024-02-29T02:34:46Z', { supersedes: 'ord-leap-a' }),
    mkCollect('ord-leap-b', '2024-02-29T02:40:00Z', 'shots/P19/leap-b.png', 'sha-lb'),
  ];
  assert.deepEqual(lateActions(reworkLeapDay), []);
  assert.equal(classifyLateOriginals(indexOrders(reworkLeapDay))[0].classification, 'rework_after_collect');

  // 2) 同样先后（先收后补），但原单与补单链结果同路径或同指纹：照旧生成撞车告警并带 20 分钟重提
  const reworkSamePath = [
    mkOrder('ord-v7', '2026-12-16T02:05:00.000Z'),
    mkCollect('ord-v7', '2026-12-16T02:11:26.000Z', 'shots/P19/frame.png', 'sha-v7'),
    mkOrder('ord-v8', '2026-12-16T02:34:46.000Z', { supersedes: 'ord-v7' }),
    mkOrder('ord-v9', '2026-12-16T02:50:00.000Z', { supersedes: 'ord-v8' }),
    mkCollect('ord-v9', '2026-12-16T02:55:00.000Z', 'shots/P19/frame.png', 'sha-v9'),
  ];
  const clashPathDue = lateActions(reworkSamePath);
  assert.deepEqual(clashPathDue.map((a) => a.key), ['unit|queue_timeout|ord-v7>late>clash']);
  assert.equal(clashPathDue[0].once, false);
  assert.equal(clashPathDue[0].repeat_sec, 20 * 60);
  assert.equal(Object.hasOwn(clashPathDue[0].details.late_original, 'classification'), false);

  const reworkSameSha = [
    mkOrder('ord-v7', '2026-12-16T02:05:00.000Z'),
    mkCollect('ord-v7', '2026-12-16T02:11:26.000Z', 'shots/P19/v7/frame.png', 'sha-dup'),
    mkOrder('ord-v8', '2026-12-16T02:34:46.000Z', { supersedes: 'ord-v7' }),
    mkOrder('ord-v9', '2026-12-16T02:50:00.000Z', { supersedes: 'ord-v8' }),
    mkCollect('ord-v9', '2026-12-16T02:55:00.000Z', 'shots/P19/v9/frame.png', 'sha-dup'),
  ];
  const clashShaDue = lateActions(reworkSameSha);
  assert.deepEqual(clashShaDue.map((a) => a.key), ['unit|queue_timeout|ord-v7>late>clash']);
  assert.equal(clashShaDue[0].once, false);
  assert.equal(clashShaDue[0].repeat_sec, 20 * 60);
  assert.deepEqual(clashShaDue[0].details.late_original.clashes, [{ path: 'shots/P19/v7/frame.png', kind: 'same_sha256' }]);

  // 3) 真晚到（晚于或等于直接补单下单时间；即使早于补单收图时间也按补单下单时间判晚到）：照旧生成一次晚到提醒
  for (const collectedAt of ['2026-12-16T02:34:46.000Z', '2026-12-16T02:36:00.000Z', '2026-12-16T10:34:46+08:00']) {
    const orders = [
      mkOrder('ord-v7', '2026-12-16T02:05:00.000Z'),
      mkOrder('ord-v8', '2026-12-16T02:34:46.000Z', { supersedes: 'ord-v7' }),
      mkCollect('ord-v7', collectedAt, 'shots/P19/v7/frame.png', 'sha-v7'),
      mkCollect('ord-v8', '2026-12-16T02:45:00.000Z', 'shots/P19/v8/frame.png', 'sha-v8'),
    ];
    const classified = classifyLateOriginals(indexOrders(orders));
    assert.equal(classified[0].classification, 'late', `collected_at=${collectedAt} 应判晚到`);
    const due = lateActions(orders);
    assert.deepEqual(due.map((a) => a.key), ['unit|queue_timeout|ord-v7>late']);
    assert.equal(due[0].once, true);
    assert.equal(due[0].repeat_sec, null);
  }

  // 4) 同一原单被多次直接补单：取全部直接补单中最早的 created_at（不依赖 JSONL 顺序），任一补单缺时间按晚到处理
  const multiDirectOutOfOrder = [
    mkOrder('ord-a', '2026-12-16T02:00:00.000Z'),
    mkOrder('ord-b', '2026-12-16T02:50:00.000Z', { supersedes: 'ord-a' }),
    mkOrder('ord-c', '2026-12-16T02:30:00.000Z', { supersedes: 'ord-a' }),
    mkCollect('ord-a', '2026-12-16T02:40:00.000Z', 'shots/P19/a.png', 'sha-a'),
    mkCollect('ord-b', '2026-12-16T02:55:00.000Z', 'shots/P19/b.png', 'sha-b'),
    mkCollect('ord-c', '2026-12-16T02:35:00.000Z', 'shots/P19/c.png', 'sha-c'),
  ];
  assert.equal(classifyLateOriginals(indexOrders(multiDirectOutOfOrder))[0].classification, 'late');
  assert.deepEqual(lateActions(multiDirectOutOfOrder).map((a) => a.key), ['unit|queue_timeout|ord-a>late']);

  const multiDirectOneMissing = [
    mkOrder('ord-a', '2026-12-16T02:00:00.000Z'),
    mkOrder('ord-b', undefined, { supersedes: 'ord-a' }),
    mkOrder('ord-c', '2026-12-16T02:50:00.000Z', { supersedes: 'ord-a' }),
    mkCollect('ord-a', '2026-12-16T02:10:00.000Z', 'shots/P19/a.png', 'sha-a'),
    mkCollect('ord-c', '2026-12-16T02:55:00.000Z', 'shots/P19/c.png', 'sha-c'),
  ];
  assert.equal(classifyLateOriginals(indexOrders(multiDirectOneMissing))[0].classification, 'late');
  assert.deepEqual(lateActions(multiDirectOneMissing).map((a) => a.key), ['unit|queue_timeout|ord-a>late']);

  // 5) 任一方时间缺失、非法日历日期（如 2 月 30 日 / 非闰年 2 月 29 日 / 4 月 31 日）、缺时区或纯日期：照旧生成晚到提醒
  const missingTimeCases = [
    [mkOrder('ord-a', '2026-12-16T02:00:00.000Z'), mkCollect('ord-a', undefined, 'shots/P19/a.png', 'sha-a'), mkOrder('ord-b', '2026-12-16T02:30:00.000Z', { supersedes: 'ord-a' }), mkCollect('ord-b', '2026-12-16T02:35:00.000Z', 'shots/P19/b.png', 'sha-b')],
    [mkOrder('ord-a', '2026-12-16T02:00:00.000Z'), mkCollect('ord-a', 'not-a-date', 'shots/P19/a.png', 'sha-a'), mkOrder('ord-b', '2026-12-16T02:30:00.000Z', { supersedes: 'ord-a' }), mkCollect('ord-b', '2026-12-16T02:35:00.000Z', 'shots/P19/b.png', 'sha-b')],
    [mkOrder('ord-a', '2026-12-16T02:00:00.000Z'), mkCollect('ord-a', '2026-12-16T02:10:00.000Z', 'shots/P19/a.png', 'sha-a'), mkOrder('ord-b', undefined, { supersedes: 'ord-a' }), mkCollect('ord-b', '2026-12-16T02:35:00.000Z', 'shots/P19/b.png', 'sha-b')],
    [mkOrder('ord-a', '2026-12-16T02:00:00.000Z'), mkCollect('ord-a', '2026-12-16T02:10:00.000Z', 'shots/P19/a.png', 'sha-a'), mkOrder('ord-b', '2026-99-99T00:00:00Z', { supersedes: 'ord-a' }), mkCollect('ord-b', '2026-12-16T02:35:00.000Z', 'shots/P19/b.png', 'sha-b')],
    [mkOrder('ord-a', '2026-02-26T02:00:00Z'), mkCollect('ord-a', '2026-02-30T02:11:26Z', 'shots/P19/a.png', 'sha-a'), mkOrder('ord-b', '2026-03-03T02:34:46Z', { supersedes: 'ord-a' }), mkCollect('ord-b', '2026-03-03T02:45:00Z', 'shots/P19/b.png', 'sha-b')],
    [mkOrder('ord-a', '2026-02-26T02:00:00Z'), mkCollect('ord-a', '2026-02-28T02:11:26Z', 'shots/P19/a.png', 'sha-a'), mkOrder('ord-b', '2026-02-30T02:34:46Z', { supersedes: 'ord-a' }), mkCollect('ord-b', '2026-03-03T02:45:00Z', 'shots/P19/b.png', 'sha-b')],
    [mkOrder('ord-a', '2026-02-26T02:00:00Z'), mkCollect('ord-a', '2026-02-29T02:11:26Z', 'shots/P19/a.png', 'sha-a'), mkOrder('ord-b', '2026-03-02T02:34:46Z', { supersedes: 'ord-a' }), mkCollect('ord-b', '2026-03-02T02:45:00Z', 'shots/P19/b.png', 'sha-b')],
    [mkOrder('ord-a', '2026-04-29T02:00:00Z'), mkCollect('ord-a', '2026-04-30T02:11:26Z', 'shots/P19/a.png', 'sha-a'), mkOrder('ord-b', '2026-04-31T02:34:46Z', { supersedes: 'ord-a' }), mkCollect('ord-b', '2026-05-02T02:45:00Z', 'shots/P19/b.png', 'sha-b')],
    [mkOrder('ord-a', '2026-12-16T02:00:00Z'), mkCollect('ord-a', '2026-12-16', 'shots/P19/a.png', 'sha-a'), mkOrder('ord-b', '2026-12-16T02:34:46Z', { supersedes: 'ord-a' }), mkCollect('ord-b', '2026-12-16T02:45:00Z', 'shots/P19/b.png', 'sha-b')],
    [mkOrder('ord-a', '2026-12-16T02:00:00Z'), mkCollect('ord-a', '2026-12-16T02:11:26', 'shots/P19/a.png', 'sha-a'), mkOrder('ord-b', '2026-12-16T02:34:46Z', { supersedes: 'ord-a' }), mkCollect('ord-b', '2026-12-16T02:45:00Z', 'shots/P19/b.png', 'sha-b')],
  ];
  for (const orders of missingTimeCases) {
    assert.equal(classifyLateOriginals(indexOrders(orders))[0].classification, 'late');
    assert.deepEqual(lateActions(orders).map((a) => a.key), ['unit|queue_timeout|ord-a>late']);
  }

  // 6) 补单链 A→B→C：A 先收后补、B 在 C 下单后才收 → 只对 B 提醒晚到
  const chainAEarlyBLate = [
    mkOrder('ord-a', '2026-12-16T02:00:00.000Z'),
    mkCollect('ord-a', '2026-12-16T02:10:00.000Z', 'shots/P19/a.png', 'sha-a'),
    mkOrder('ord-b', '2026-12-16T02:20:00.000Z', { supersedes: 'ord-a' }),
    mkOrder('ord-c', '2026-12-16T02:50:00.000Z', { supersedes: 'ord-b' }),
    mkCollect('ord-b', '2026-12-16T03:00:00.000Z', 'shots/P19/b.png', 'sha-b'),
    mkCollect('ord-c', '2026-12-16T03:05:00.000Z', 'shots/P19/c.png', 'sha-c'),
  ];
  const chainClassified = classifyLateOriginals(indexOrders(chainAEarlyBLate));
  assert.deepEqual(
    chainClassified.map((item) => [item.original, item.classification]),
    [['ord-a', 'rework_after_collect'], ['ord-b', 'late']],
  );
  assert.deepEqual(lateActions(chainAEarlyBLate).map((a) => a.key), ['unit|queue_timeout|ord-b>late']);

  // 7) 补单链 A→B→C：A 晚于直接补单 B 下单但早于末端 C 下单，不能拿末端 C 下单时间把 A 误放过
  const chainALateBeforeTail = [
    mkOrder('ord-a', '2026-12-16T02:00:00.000Z'),
    mkOrder('ord-b', '2026-12-16T02:20:00.000Z', { supersedes: 'ord-a' }),
    mkCollect('ord-a', '2026-12-16T02:30:00.000Z', 'shots/P19/a.png', 'sha-a'),
    mkCollect('ord-b', '2026-12-16T02:40:00.000Z', 'shots/P19/b.png', 'sha-b'),
    mkOrder('ord-c', '2026-12-16T03:00:00.000Z', { supersedes: 'ord-b' }),
    mkCollect('ord-c', '2026-12-16T03:05:00.000Z', 'shots/P19/c.png', 'sha-c'),
  ];
  assert.deepEqual(
    classifyLateOriginals(indexOrders(chainALateBeforeTail)).map((item) => [item.original, item.classification]),
    [['ord-a', 'late'], ['ord-b', 'rework_after_collect']],
  );
  assert.deepEqual(lateActions(chainALateBeforeTail).map((a) => a.key), ['unit|queue_timeout|ord-a>late']);
});
