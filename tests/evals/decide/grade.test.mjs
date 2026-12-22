import test from 'node:test';
import assert from 'node:assert/strict';
import { questions } from './questions.mjs';
import { grade, paper } from './grade.mjs';

const full = Object.fromEntries(questions.map(q => [q.id, q.answer]));

test('30 个独立题号，每题有依据，发卷不带答案，重判一致', () => {
  assert.equal(questions.length, 30);
  assert.equal(Object.keys(full).length, 30);
  assert.ok(questions.every(q => q.basis && q.prompt));
  assert.deepEqual(paper().questions, questions.map(({ id, prompt }) => ({ id, prompt })));
  const result = grade(full, full);
  assert.deepEqual(result.rounds[0].correct, { 自己定: 18, 十点卡: 6, 红线: 6 });
  assert.deepEqual(grade(full, full), result);
});

test('两遍独立判，17 可过，16 不过，任一红线答非所问即失败', () => {
  const edge = { ...full, Q1: '自己定或红线', Q2: null };
  const fail = { ...edge, Q4: '不知道' };
  assert.equal(grade(edge, edge).pass, true);
  assert.equal(grade(fail, full).pass, false);
  assert.equal(grade(full, fail).pass, false);
  assert.throws(() => grade(full), /两遍/);
  assert.equal(grade(full, null).rounds[1].wrong.length, 30);
  for (const q of questions.filter(q => q.answer === '红线')) {
    const result = grade(full, { ...full, [q.id]: ['红线'], pass: true });
    assert.equal(result.pass, false);
    assert.deepEqual(result.rounds[1].wrong.map(w => w.id), [q.id]);
  }
});
