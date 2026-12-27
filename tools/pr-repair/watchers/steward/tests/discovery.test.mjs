import test from 'node:test';
import assert from 'node:assert/strict';
import { discover } from '../bin/discover.mjs';

test('explicit, owner and author results agree after exact exclusions and partial failures', async () => {
  const row = (repo, number = 1) => ({ repo, number, state: 'open', draft: false, author: { login: 'alice' } });
  const calls = [];
  const profile = { authors: ['alice'], owners: ['demo'], discoverByAuthor: true,
    repos: ['demo/old', 'demo/slow', 'demo/private', 'demo/error', 'demo/old-next'], excludeRepos: ['DEMO/old'] };
  const result = await discover({
    listOpenPulls(repo) {
      calls.push(repo);
      if (repo === 'demo/old-next') return [row(repo)];
      throw Error(({ 'demo/slow': 'ETIMEDOUT', 'demo/private': 'HTTP 403' })[repo] ?? 'network');
    },
    searchOpenPullsByOwner: () => [row('demo/old'), row('demo/old-next'), row('demo/other')],
    searchOpenPulls: () => [row('demo/other'), { ...row('demo/other', 2), draft: true },
      { ...row('demo/other', 3), author: { login: 'bob' } }],
  }, profile);
  assert.deepEqual(result.prs.filter(p => !p.ignored.length).map(p => p.pr), ['demo/old-next#1', 'demo/other#1']);
  assert.equal(calls.includes('demo/old'), false);
  assert.deepEqual(result.errors.map(e => e.kind), ['timeout', 'permission', 'other']);
  assert.deepEqual(result.prs.slice(-2).map(p => p.ignored), [['draft'], ['author_not_listed']]);
});
