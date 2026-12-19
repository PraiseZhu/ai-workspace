import { test } from 'node:test'
import assert from 'node:assert/strict'
import personal from '../src/lanes/personal.mjs'
import { runTick } from '../src/tick.mjs'
import { makeMivoEnv, makeMivoWorld, seedMivoItem, MIVO, MIVO_HEAD } from './helpers/fake-mivo.mjs'

function fixture(repo, ref = 'feature/topic') {
  const source = { full_name: repo, node_id: 'R1', default_branch: 'trunk' }
  return { base: { ref: 'main', repo: source }, head: { ref, sha: MIVO_HEAD, repo: { ...source } } }
}
const expected = { repositoryId: 'R1', refUpdates: [{ name: 'refs/heads/feature/topic', beforeOid: MIVO_HEAD, afterOid: '0'.repeat(40) }] }

for (const [name, options, outcome] of [
  ['同仓', {}, 'deleted'],
  ...['main', 'master', 'release/1', 'integration/a', 'trunk'].map(ref => [ref, { ref }, 'skipped']),
  ['fork', { fork: true }, 'skipped'],
  ['保护规则', { protected: true }, 'retained'],
  ['已推进', { sha: 'e'.repeat(40) }, 'retained'],
  ['已删除', { error: 404 }, 'already_deleted'],
  ['平台清理', { error: 422 }, 'already_deleted'],
  ['无权限', { error: 403 }, 'unconfirmed'],
  ['校验后有新提交', { error: 409 }, 'unconfirmed'],
]) {
  test('个人仓合并后清理：' + name, async () => {
    const repo = 'owner/repo'
    const pr = { state: 'open', ...fixture(repo, options.ref) }
    if (options.fork) pr.head.repo.full_name = 'other/repo'
    const writes = []
    const client = {
      async request(method, path) {
        if (method === 'PUT') return { merged: true, sha: 'base' }
        assert.equal(path, '/repos/owner/repo/branches/feature%2Ftopic')
        return { name: pr.head.ref, protected: options.protected ?? false, commit: { sha: options.sha ?? MIVO_HEAD } }
      },
      async graphql(query, { input }) {
        writes.push(input)
        if (options.error) throw Object.assign(new Error('rejected'), { status: options.error })
        return { updateRefs: {} }
      },
    }
    const laneState = {}
    const result = await personal.process({ item: { repo, number: 1, seenHeads: [] }, repoPolicy: {}, laneState, client, facts: { pr: () => pr }, gates: [] })
    assert.equal(result.status, 'merged')
    assert.equal(laneState.pendingBaseCheck.sha, 'base')
    assert.equal(result.events[0].cleanup, outcome)
    assert.deepEqual(writes, ['skipped', 'retained'].includes(outcome) ? [] : [expected])
  })
}

test('Mivo 直接合并后用锁定的 head 删除，仍然核对父提交', async () => {
  const world = makeMivoWorld({ mergeQueue: null })
  Object.assign(world.prs[1].rest, fixture(MIVO))
  const env = await makeMivoEnv({ world })
  seedMivoItem(env.store)
  const { request, graphql } = env.client
  const writes = []
  env.client.request = async (method, path, ...rest) => path.endsWith('/branches/feature%2Ftopic')
    ? { name: 'feature/topic', protected: false, commit: { sha: MIVO_HEAD } }
    : request(method, path, ...rest)
  env.client.graphql = async (query, vars) => {
    if (!query.includes('updateRefs')) return graphql(query, vars)
    writes.push(vars.input)
    return { updateRefs: {} }
  }
  await runTick({ ...env, now: Date.now() })
  assert.equal(env.store.loadQueue().items[0].status, 'merged')
  assert.deepEqual(writes, [expected])
  assert.ok(env.fake.calls.some(c => c.path.endsWith('/commits/' + 'f'.repeat(40))))
})
