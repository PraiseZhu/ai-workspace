import test from 'node:test';
import assert from 'node:assert/strict';
import { reviewCheck } from '../bin/stages/review-check.mjs';

const repo = 'demo/tool';
const head = 'a'.repeat(40);
function fixture() {
  const profile = { github: { mode: 'app', appId: 7 }, policies: {
    [repo]: { reviewTiers: { none: [{ match: /^docs/ }], single: [] } },
  } };
  const writes = [];
  const checks = [{ id: 1, app: { id: 7 }, name: 'local-review', head_sha: 'b'.repeat(40),
    external_id: 'tier=full', conclusion: 'success' }];
  const client = {
    listOpenPulls: () => [{ number: 1 }, { number: 2 }],
    getReviewPull: (_, number) => ({ number, state: 'open', head: { sha: head },
      base: { sha: 'c'.repeat(40), ref: 'main' }, labels: [], changed_files: 1 }),
    listPullFiles: (_, n) => [{ filename: n === 1 ? 'docs/a' : 'src/b' }],
    listLocalReviewChecks: () => checks,
    createLocalReviewCheck(name, body) {
      writes.push([name, body]);
      const result = { ...body, id: 2, app: { id: 7 } };
      checks.push(result);
      return result;
    },
  };
  return { profile, client, writes, checks, log() {}, dryRun: false };
}
test('shared head uses highest tier exactly once, previous success belongs to another head', async () => {
  const ctx = fixture();
  assert.deepEqual(await reviewCheck(ctx), []);
  assert.deepEqual(await reviewCheck(ctx), []);
  assert.equal(ctx.writes.length, 1);
  const [[name, body]] = ctx.writes;
  assert.equal(name, repo);
  assert.equal(body.name, 'local-review');
  assert.equal(body.head_sha, head);
  assert.equal(body.external_id, 'tier=full');
  assert.equal(body.status, 'queued');
});
test('failure invalidates lower tier success and records the error', async () => {
  const ctx = fixture();
  Object.assign(ctx.checks[0], { head_sha: head, external_id: 'tier=none' });
  ctx.client.createLocalReviewCheck = () => { throw Error('offline'); };
  ctx.client.updateLocalReviewCheck = (_, id, body) => ({ id, ...Object.assign(ctx.checks[0], body) });
  assert.match((await reviewCheck(ctx))[0], /offline.*已撤销/);
  assert.equal(ctx.checks[0].conclusion, 'action_required');
});
test('head changed before publication, no stale write', async () => {
  const ctx = fixture();
  const read = ctx.client.getReviewPull;
  let reads = 0;
  ctx.client.getReviewPull = (...args) => {
    const pr = read(...args);
    if (++reads > 2) pr.head.sha = 'd'.repeat(40);
    return pr;
  };
  assert.match((await reviewCheck(ctx))[0], /变化/);
  assert.equal(ctx.writes.length, 0);
});
