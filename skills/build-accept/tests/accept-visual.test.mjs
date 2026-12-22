import assert from 'node:assert/strict';
import test from 'node:test';
import { papers } from '../scripts/visual-judge.mjs';
import { acceptanceEvidence } from '../scripts/accept.mjs';
import { dispatchDrills, validateResultPrecheck } from '../scripts/accept-preflight.mjs';

const item = { id: 'SC1', text: '看画面', layer: 'cindy-mac' };
const revision = 'version';
const now = '2027-01-01T16:30:00Z';
const digest = (session_id, harness, model) => ({ ok: true, session_id, current_route: { harness, model } });

test('代看接入预检和验收，自己看、三层失败、失效答卷都不能放行', () => {
  const image = 'https://example.org/screen';
  const visual = {
    author: digest('writer', 'codex', 'gpt-test'), images: [image],
    judges: [digest('first', 'cc', 'claude-opus-5-6'), digest('second', 'pi', 'meta/muse-ember')],
  };
  const [paper] = papers({ ...visual, id: item.id, revision });
  for (const d of visual.judges) d.answer = { ticket: paper.ticket, checks: [{ image, readable: true, match: true }] };
  const row = { id: item.id, result: '通过', evidence: '逐项一致', compare: 'review', evidence_kind: 'visual', visual };
  const check = text => validateResultPrecheck({ revision, sc: [row], closeout_schema: 1,
    closeout: { residual_schedules: 0, prs: {} } }, { inspectData: { revision, sc: [{ ...item, text }] }, merged: [], whitelist: [] });
  assert.deepEqual(acceptanceEvidence(item, row, revision, now).images, [image]);
  assert.deepEqual(check('看画面').problems, []);
  assert.match(check('我自己看').problems.join(), /我自己看/);
  assert.throws(() => acceptanceEvidence(item, { ...row, compare: 'fail' }, revision, now), /三层/);
  assert.throws(() => acceptanceEvidence(item, row, 'changed', now), /没验/);
  assert.deepEqual(acceptanceEvidence({ ...item, text: '我自己看' }, { result: '人工手测' }), {});
  delete visual.judges[1].answer;
  assert.match(check('证据：自动').problems.join(), /没验/);
});

test('派单缺步骤报错，当天演练必须留观察方法，授权按章程逐项匹配', () => {
  const body = '## 验收标准\n- [ ] SC1 要等真实使用。验证：unit。';
  assert.throws(() => dispatchDrills(body), /SC1.*演练步骤/);
  const steps = '发送样例并核对计数';
  const text = body + '演练步骤：' + steps;
  assert.deepEqual(dispatchDrills(text), [{ id: 'SC1', steps }]);
  const drill = { date: '2027-01-02', passed: true, steps, record: '计数增加一次', observe: '核对下一条，数量异常通知' };
  const check = (edit, sheet) => acceptanceEvidence({ ...item, text }, { result: '通过', drill: { ...drill, ...edit } }, revision, now, sheet);
  assert.equal(check().drill.observe, drill.observe);
  for (const edit of [{ date: '2027-01-01' }, { observe: '' }, { steps: '其他' }, { passed: false }, { record: '' }]) {
    assert.throws(() => check(edit), /当天/);
  }
  const entry = { action: 'local-gate', repo: 'example/project', target: 'example' };
  const request = { ...entry, evidence: { weakenTests: false, skipReview: false, failedCheck: false,
    overBudget: false, irreversibleDelete: false, forceMain: false, outsideMessage: false,
    falsePositive: true, issuePassed: true, bodyPassed: true, documented: true } };
  assert.throws(() => check({ request }), /授权单/);
  assert.match(check({ request }, { entries: [entry] }).drill.basis, /第1条/);
});
