import test from 'node:test';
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
