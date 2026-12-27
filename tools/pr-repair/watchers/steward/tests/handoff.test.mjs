import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, cpSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { atomicJson } from '../bin/state.mjs';
import { claimOrders, makeOrder, writeOrder, readReceipt, markDelivered } from '../bin/outbox.mjs';
import { applyAck } from '../bin/steward-ack.mjs';
import { decideCoverage } from '../bin/coverage-rules.mjs';
import { verify } from '../deploy.mjs';

const pr = 'demo/tool#1';
const head = 'a'.repeat(40);
function setup(t) {
  const stateDir = mkdtempSync(join(tmpdir(), 'steward-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  return { stateDir, excludeRepos: [] };
}
test('legacy unknown, duplicate acknowledgement and rollback retain original receipt and new orders', async t => {
  const profile = setup(t);
  const { stateDir } = profile;
  const old = makeOrder({ type: 'nudge', pr, head, reason: 'old' });
  atomicJson(join(stateDir, 'outbox/orders', old.id + '.json'), old);
  const next = await writeOrder(stateDir, makeOrder({ type: 'nudge', pr, head, reason: 'new', dedupeKey: 'new' }));
  const claimed = await claimOrders(profile);
  assert.deepEqual(claimed.orders.map(x => x.id), [next.id]);
  assert.deepEqual(claimed.unresolved, [{ id: old.id, status: 'delivery_unknown' }]);
  assert.equal((await claimOrders(profile)).orders.length, 0);
  for (const orderId of [old.id, next.id]) {
    const first = await applyAck({ stateDir, orderId, result: 'delivered' });
    assert.deepEqual(await applyAck({ stateDir, orderId, result: 'failed' }), first);
    assert.deepEqual(readReceipt(stateDir, orderId), first);
  }
  assert.deepEqual(await claimOrders(profile), { orders: [], unresolved: [] });
});
test('missing receipt only escalates, no second business action', async t => {
  const profile = setup(t);
  const order = await writeOrder(profile.stateDir, makeOrder({ type: 'ensure_follower', pr, head,
    payload: { dedupeKey: 'ensure' }, reason: 'test' }));
  const sent = await markDelivered(profile.stateDir, order.id);
  for (const minutes of [11, 31]) {
    const now = new Date(Date.parse(order.created_at) + minutes * 60000);
    const actions = decideCoverage({ fact: { pr, head, classification: '要修' }, orders: [sent], now });
    assert.deepEqual(actions.map(x => x.type), minutes === 11 ? [] : ['notify_human']);
    const result = await claimOrders(profile, now);
    assert.equal(result.orders.length, 0);
    assert.equal(result.unresolved[0].status, minutes === 11 ? 'awaiting_receipt' : 'receipt_timeout');
  }
});
test('staged files, version, policy and receipts checked without installing', async t => {
  const { stateDir: root } = setup(t);
  const dest = join(root, 'watchers/steward/bin');
  cpSync(new URL('../bin/', import.meta.url), dest, { recursive: true });
  const file = join(root, 'profile.json');
  atomicJson(file, { authors: ['alice'], repos: ['demo/tool'], stateDir: '.',
    github: { mode: 'app', appId: 1, installationId: 2, privateKeyFile: 'unused' },
    policies: { 'demo/tool': { reviewTiers: { none: [], single: [] } } } });
  writeFileSync(join(root, 'VERSION'), head);
  assert.equal(verify(root, head, file).reviewPolicies, 1);
  assert.throws(() => verify(root, 'b'.repeat(40), file), /版本/);
  writeFileSync(join(dest, 'protocol.py'), 'bad');
  assert.throws(() => verify(root, head, file), /protocol.py/);
});
