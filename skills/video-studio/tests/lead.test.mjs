import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkLead } from '../scripts/lib/reconcile-rules.mjs';

test('在制片从实际回执查独立主控，覆盖旧导演兼任制作', () => {
  const maker = { id: 'old', current_route: { model: 'a', harness: 'codex' } };
  const lead = { id: 'lead', current_route: { model: 'b', harness: 'cc' }, online: true, producing: false };
  const check = (candidates, complete = true) => checkLead({ candidates, makers: [maker], complete });
  for (const bad of [[], [maker], [{ ...lead, online: false }], [{ ...lead, producing: true }],
    [{ ...lead, current_route: { model: 'p/a', harness: 'cc' } }],
    [{ ...lead, current_route: { model: 'b', harness: 'codex' } }]]) {
    assert.equal(check(bad).action, 'request');
  }
  assert.deepEqual(check([maker, lead]), { action: 'use', id: 'lead' });
  assert.equal(check([], false).action, 'verify');
  assert.equal(check([{ ...lead, current_route: {} }]).action, 'verify');
  assert.equal(check([lead, { ...lead, id: 'another' }]).action, 'verify');
});

test('主控或制作回执缺少身份时先核实', () => {
  assert.equal(checkLead({ complete: true, candidates: [{}], makers: [{}] }).action, 'verify');
});
