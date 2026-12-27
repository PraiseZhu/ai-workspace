import { test } from 'node:test';
import assert from 'node:assert/strict';
import { specialtyCandidates } from '../scripts/lib/specialty.mjs';
import { combineExperience, toExperience } from '../scripts/lib/experience-candidate.mjs';

const head = 'a'.repeat(40);
const fact = {
  module: 'dispatch', head, observation: 'confirmed', kind: 'engineering', state: 'active',
  cause: 'b'.repeat(40), source: 'verification', event: 31,
  trigger: 1, impact: 2, correction: 3, counterexample: 4, boundary: 5,
  detail: 'PRIVATE_EXAMPLE',
};
const input = {
  repo: 'PraiseZhu/ai-workspace', version: 1, workflow: 'task', verdict: 'pass',
  author: 'PraiseZhu', scope: ['skills/approve-exec/scripts/batch.mjs'], issue: 11, head,
  acceptance: { head, type: 'build_pass', ref: 7, note: 'PRIVATE_EXAMPLE' },
};
const extract = (facts, overrides = {}) => specialtyCandidates({ ...input, facts, ...overrides }, 'workspace');

test('#743 SC1/2 仅收同版已验收事件，同词不同根因分开，不存原文', () => {
  const results = extract([fact, { ...fact, cause: 'c'.repeat(40) }], { notes: ['取消', '取消'] });
  assert.equal(results.length, 2);
  assert.notEqual(results[0].fingerprint, results[1].fingerprint);
  assert.doesNotMatch(JSON.stringify(results), /PRIVATE_EXAMPLE|取消|batch\.mjs|PraiseZhu/);
  assert.deepEqual(results[0].evidence, {
    id: results[0].evidence.id, issue: 11, head, version: 1, event: 31,
    source: 'verification', category: 'engineering', acceptance: { type: 'build_pass', ref: 7 },
    trigger: 1, impact: 2, correction: 3, counterexample: 4, boundary: 5,
  });
  for (const notes of [['未出现取消问题'], ['假如取消失败'], ['取消失败'], ['无关']])
    assert.deepEqual(extract(undefined, { notes }), []);
  for (const change of [{ verdict: 'pending' }, { acceptance: null }, { head: 'd'.repeat(40) },
    { author: 'other' }, { issue: 0 }, { acceptance: { head, type: 'proposal', ref: 7 } }])
    assert.deepEqual(extract([fact], change), []);
  for (const change of [{ observation: 'hypothesis' }, { observation: 'absent' }, { module: 'other' },
    { event: null }, { impact: 'PRIVATE_EXAMPLE' }, { head: 'd'.repeat(40) }, { cause: '' },
    { state: 'expired' }, { state: 'withdrawn' }, { state: 'superseded' }, { state: 'deleted' },
    { state: 'rejected' }, { kind: 'technical' }, { source: 'agent' }])
    assert.deepEqual(extract([{ ...fact, ...change }]), []);
});

test('#743 SC3/4 分类只引用匹配的来源，独立复现优先补测试，旧记录不能冒充验收', () => {
  const kinds = ['engineering', 'environment', 'product', 'technical'];
  const sources = ['verification', 'incident', 'product-rule', 'decision'];
  const candidates = extract(kinds.map((kind, i) => ({ ...fact, kind, source: sources[i] })));
  assert.deepEqual(candidates.map(c => c.evidence.category), kinds);
  assert.equal(new Set(candidates.map(c => c.fingerprint)).size, 4);
  const entry = toExperience(candidates[0], '2026-01-01');
  assert.equal(entry.attribution, 'agent');
  assert.equal(combineExperience({ ...entry, events: undefined }, entry), null);
  const [retry] = extract([fact], { acceptance: { ...input.acceptance, ref: 8 } });
  assert.deepEqual(combineExperience(entry, toExperience(retry, '2026-01-01')), entry);
  const [stable] = extract([{ ...fact, event: 32, reproducible: true }]);
  assert.equal(stable.fingerprint, entry.fingerprint);
  const merged = combineExperience(entry, toExperience(stable, '2026-01-02'));
  assert.equal(merged.occurrences, 2);
  assert.match(merged.proposal, /回归测试/);
  assert.equal(merged.status, 'open');
});

test('#821 首次归属、待审和终态冲突保持不变', () => {
  const [candidate] = extract([fact]);
  assert.equal(candidate.fingerprint, 'experience-e173d349049ab96ba04f44e72793f7eac1d318ab93ac13ad');
  const original = toExperience(candidate, '2026-01-01');
  const retry = { ...original, events: [8, 9, 10, 11, 12].map(ref =>
    ({ ...candidate.evidence, acceptance: { type: 'build_pass', ref } })) };
  assert.deepEqual(combineExperience(original, retry), original);
  assert.equal(original.tier, 'proposal');
  retry.events[4].impact++;
  assert.equal(combineExperience(original, retry), null);
  const closed = { ...original, status: 'rejected' };
  assert.deepEqual(combineExperience(closed, original), closed);
  assert.equal(combineExperience(closed, { ...original, status: 'accepted' }), null);
});
