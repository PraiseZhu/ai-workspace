import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { REVIEWER_BOT_LOGIN } from '../bin/mivo-identity.mjs';
import {
  applyDelivered, emptyState, normalizeAuthorMap, planNudges, scanBlockedPrs,
} from '../bin/mivo-author-nudge.mjs';

const head = 'a'.repeat(40);
const blocked = { pr: 1, login: 'Writer', head, title: 'fix' };
const groupId = randomUUID();
const memberActorId = randomUUID();
const companionActorId = randomUUID();
const authorMap = normalizeAuthorMap({ groupId, authors: {
  writer: { name: 'Author', memberActorId, companionActorId, companionName: 'Helper', companionOwnerOnly: true },
} });
function plan(state, now, items = [blocked]) {
  return planNudges({ repo: 'example/project', blocked: items, authorMap, state, now });
}

test('当前版本的有效格式审查才触发，跳过本人、机器人和草稿', () => {
  const users = ['Owner', 'app[bot]', 'draft', 'Writer', 'approved', 'other', 'service'];
  const pulls = users.map((login, i) => ({
    number: i + 1, head: { sha: head }, user: { login, type: i === 6 ? 'Bot' : 'User' }, draft: i === 2,
  }));
  const review = { user: { login: REVIEWER_BOT_LOGIN }, commit_id: head,
    id: 1, state: 'CHANGES_REQUESTED', body: `<!-- review-pr:gate-review kind=format head=${head} -->` };
  const reads = [];
  const result = scanBlockedPrs({ repo: 'example/project', env: { VIGIL_GH_LOGIN: 'owner' },
    ghRead([, url]) {
      if (url.includes('state=open')) return JSON.stringify(pulls);
      const pr = Number(url.match(/pulls\/(\d+)/)[1]);
      reads.push(pr);
      if (pr === 6) return JSON.stringify([{ ...review, commit_id: 'b'.repeat(40) }]);
      return JSON.stringify([review, { ...review, id: 2, state: pr === 5 ? 'APPROVED' : 'COMMENTED' }]);
    } });
  assert.deepEqual(reads, [4, 5, 6]);
  assert.deepEqual(result.blocked.map(item => item.pr), [4]);
  assert.deepEqual(result.errors, []);
});

test('去重、两小时边界、最多两次、切回旧提交仍沿用进度', () => {
  const [first, ...duplicates] = plan(emptyState(), 0, [blocked, blocked]).nudges;
  assert.equal(first.attempt, 1);
  assert.deepEqual(duplicates, []);
  const payload = JSON.parse(first.message.split('\n').slice(3, -3).join('\n'));
  assert.equal(payload.as_teammate, true);
  assert.equal(payload.group_id, groupId);
  assert.deepEqual(payload.mention_actor_ids, [companionActorId, memberActorId]);
  const state = applyDelivered(emptyState(), [first], new Date(0).toISOString());
  assert.deepEqual(plan(state, 7199999).nudges, []);
  assert.deepEqual(plan(state, 7200000, []).nudges, []);
  const next = plan(state, 7200000).nudges;
  assert.deepEqual(next.map(item => item.attempt), [2]);
  const done = applyDelivered(state, next);
  const changed = plan(done, 9000000, [{ ...blocked, head: 'b'.repeat(40) }]).nudges;
  assert.equal(changed[0].attempt, 1);
  assert.deepEqual(plan(applyDelivered(done, changed), 99999999).nudges, []);
  assert.throws(() => plan({ ...state, nudges: { 1: { head, count: 1 } } }, 0), /记录无效/);
});
