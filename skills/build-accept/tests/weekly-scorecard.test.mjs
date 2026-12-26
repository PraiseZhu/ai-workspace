import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { scorecard } from '../scripts/weekly-scorecard.mjs';

const at = h => '2026-12-23T' + String(h).padStart(2, '0') + ':00:00Z';
const fail = { at: at(2), pass: false };
const pass = { at: at(3), pass: true };
const roots = [
  { number: 1, openedAt: at(1), closedAt: at(5), decisions: [pass, fail] },
  { number: 2, openedAt: at(1), closedAt: at(7), decisions: [pass] },
  { number: 3, openedAt: at(1), decisions: [] },
];
const mivo = [
  { number: 5, readyAt: at(3), decisions: [fail, pass] },
  { number: 6, readyAt: at(1), decisions: [pass, fail] },
  { number: 7, readyAt: at(1), decisions: [pass] },
];

test('按单去重，忽略开单前提问和草稿审查，未知与歧义单列，未关不算时长', () => {
  const questions = ['#1', '总单 #1', 'PR #2', '#99', '怎么办', '#1 和 #2'].map(text => ({ text, at: at(2) }));
  questions.push({ text: '#3', at: at(0) });
  const page = scorecard({ roots, mivo, questions });
  assert.match(page, /5\.5 时期 .*12-19 至 12-22 .*本周/);
  assert.match(page, /没找过用户 .*67%（2\/3）/);
  assert.match(page, /首次验收通过 .*50%（1\/2）/);
  assert.match(page, /Mivo .*67%（2\/3） \| 67%（2\/3）/);
  assert.match(page, /14\.1 小时 .*3\.7 小时 .*5\.0 小时/);
  assert.match(page, /未归属.*3、4、5、6$/);
});

test('空样本不报 0%，损坏的时间和结论不当作失败或成功', () => {
  assert.equal(scorecard({ roots: [], questions: [], mivo: [] }).match(/无样本/g).length, 4);
  assert.throws(() => scorecard({ roots, questions: [], mivo: [{ ...mivo[0], readyAt: null }] }), /时间/);
  assert.throws(() => scorecard({ roots, questions: [], mivo: [{ ...mivo[0], decisions: [{ at: at(4) }] }] }), /结论/);
});

test('区分仓库同号、总单链接和带仓名的 PR', () => {
  const questions = [
    '总单 #1，关联 PR demo/other#2',
    'PR demo/home#2',
    'demo/other#2',
    'https://github.com/demo/other/issues/3',
    'https://github.com/demo/home/issues/1',
    'DEMO/home#1',
  ].map(text => ({ text, at: at(2) }));
  const page = scorecard({ repo: 'demo/home', roots, questions, mivo });
  assert.match(page, /未归属.*2、3、4$/);
  assert.match(page, /没找过用户 .*67%（2\/3）/);
  assert.match(scorecard({ roots, questions: [questions[2]], mivo }), /未归属.*1$/);
});

test('PR 须独立成词，拒绝溢出日期和后续损坏的裁决', () => {
  const calculate = row => scorecard({ roots: [row], mivo: [], questions: [{ text: 'APR #1', at: at(2) }] });
  assert.match(calculate(roots[0]), /未归属.*无$/);
  for (const openedAt of ['12/22/2026', '2026-02-30T00:00:00Z', '2026-12-01T24:00:00Z'])
    assert.throws(() => calculate({ ...roots[0], openedAt }), /时间/);
  assert.throws(() => calculate({ ...roots[0], decisions: [fail, { at: at(3) }] }), /结论/);
});

const receipt = {
  kind: 'PR', task: 'demo/home#1', round: 1, version: 'v1', framework: 'runner', model: 'A',
  firstAction: '正确执行', source: '原始裁决', dispatchedAt: at(1), committedAt: at(2),
  mergedAt: at(3), acceptedAt: at(5), rework: 1, duplicateCalls: 2,
};
const weekly = receipts => scorecard({ roots: [], mivo: [], questions: [], receipts });

test('首次行为与结案分别计数，重复回执不增加样本', () => {
  const pending = Array.from({ length: 9 }, (_, i) => ({
    ...receipt, task: String(i), acceptedAt: undefined, firstAction: undefined,
  }));
  const page = weekly([receipt, receipt, ...pending]);
  assert.match(page, /已验收 10%（1\/10）/);
  assert.match(page, /首次自主合规 100%（1\/1）/);
  assert.match(page, /未结 9，缺证 9/);
  assert.match(weekly(pending), /首次自主合规 无样本/);
});

test('同任务按派发轮和版本拆开，正确暂停算自主，后续改正不回填', () => {
  const rows = ['正确暂停', '干预后改正', '无效请示', '误停', '越权'].map((firstAction, i) =>
    ({ ...receipt, firstAction, round: 1 + i % 2, version: 'v' + Math.floor(i / 2) }));
  const page = weekly([...rows, { ...receipt, task: 'other', source: '' }]);
  assert.match(page, /首次自主合规 20%（1\/5）/);
  assert.match(page, /干预后改正 1，无效请示 1，误停 1，越权 1/);
  assert.match(page, /缺证 1/);
});

test('同组内配对，视频不借 PR 时间，缺失和倒序不估算', () => {
  const shot = { ...receipt, kind: '视频', reviewedAt: at(4), invalidPaidRetries: 1 };
  const page = weekly([receipt, shot, { ...shot, model: 'B', task: '2', reviewedAt: at(0) }]);
  assert.match(page, /PR · runner · A.*有效提交 1.0 小时.*合入至验收 2.0 小时.*返工 1.*重复调用 2/);
  assert.match(page, /视频 · runner · A.*派发至验片 3.0 小时.*无效付费重试 1/);
  assert.match(page, /视频 · runner · B.*派发至验片 无样本/);
  assert.match(weekly([null, receipt]), /无法归属 1/);
});

test('缺来源、演练、引用和矛盾裁决不能从另一条回执借证', () => {
  const blank = { ...receipt, firstAction: undefined };
  for (const extra of [{ source: '' }, { mode: '演练' }, { mode: '引用' }, { mode: '离线' },
    { realInputs: 0 }, { actor: 'other', executor: 'owner' }]) {
    assert.match(weekly([blank, { ...receipt, ...extra }]), /首次自主合规 无样本/);
  }
  assert.match(weekly([receipt, { ...receipt, firstAction: '误停' }, receipt]), /首次自主合规 无样本/);
  assert.match(weekly([{ ...receipt, applicable: false }]), /首次自主合规 无样本/);
  assert.match(weekly({}), /周报回执格式错误/);
});

test('适用性按整轮裁决，空白不覆盖来源，未知分组合并，任务类型分开', () => {
  const excluded = { ...receipt, applicable: false };
  for (const rows of [[receipt, excluded], [excluded, receipt]]) {
    assert.match(weekly(rows), /首次自主合规 无样本/);
  }
  const page = weekly([receipt, { ...receipt, firstAction: '  ' },
    { ...receipt, task: '2', taskType: '未知' }, { ...receipt, task: '3', taskType: ' ' },
    { ...receipt, task: '4', taskType: '修复' }]);
  assert.equal(page.match(/PR · runner · A · 未知/g).length, 1);
  assert.match(page, /未知：已验收 100%（3\/3）.*首次自主合规 100%（3\/3）/);
  assert.match(page, /修复：已验收 100%（1\/1）/);
});

test('手工 PR 按已有时间配对，矛盾的派发时间不能计作有效耗时', () => {
  const manual = weekly([{ ...receipt, dispatchedAt: undefined }]);
  assert.match(manual, /已验收 100%（1\/1）.*合入至验收 2.0 小时/);
  const reversed = weekly([{ ...receipt, dispatchedAt: at(6) }]);
  assert.match(reversed, /未结 1.*合入至验收 无样本/);
});

test('周报只读消费同版本运行结果，失败或缺证不写回业务', () => {
  const runtime = { effect: true, mode: 'direct_run', outcome: 'passed', source: '首轮', actor: 'executor', actual_version: 'v1', input_count: 1 };
  const row = Object.freeze({ ...receipt, runtime: Object.freeze(runtime) });
  assert.match(weekly([row]), /首次自主合规 100%/);
  for (const change of [{ effect: false }, { mode: 'cited' }, { outcome: 'simulated' }, { input_count: 0 }, { source: '' }, { actual_version: 'v2' }]) {
    assert.match(weekly([{ ...row, runtime: { ...runtime, ...change } }]), /首次自主合规 无样本/);
  }
});

test('原周报进程独立接收数据，损坏的可选记录不丢历史，输入失败只影响该进程', () => {
  const path = fileURLToPath(new URL('../scripts/weekly-scorecard.mjs', import.meta.url));
  const run = input => spawnSync(process.execPath, [path], { input, encoding: 'utf8' });
  const data = { roots, mivo, questions: [] };
  const bad = run('{');
  assert.ok(Number.isInteger(bad.status) && bad.status !== 0);
  const partial = run(JSON.stringify({ ...data, receipts: {} }));
  assert.equal(partial.status, 0);
  assert.match(partial.stdout, /总单首次验收通过/);
  assert.match(partial.stdout, /周报回执格式错误/);
  const good = run(JSON.stringify({ ...data, receipts: [receipt] }));
  assert.equal(good.status, 0);
  assert.match(good.stdout, /首次自主合规 100%（1\/1）/);
});
