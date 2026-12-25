import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { deliveryOutcome } from '../../../tools/outcomes/delivery.mjs'

const minute = 60000
const source = { sourceId: 's', complete: true, pinned: false, takenOver: false,
  active: false, protected: false, newQuestion: false, readback: 'open' }
const ask = (requestId, at = 0) => ({ requestId, sourceId: 's', postId: 'p', arrivedAt: at * minute })
const answer = (requestId, seq = 1) => ({ requestId, seq, type: 'final', mainVisible: true,
  substantive: true, body: '已核实结果为 ' + requestId, answerId: 'part-' + requestId })
const check = (receipts, options = {}) => deliveryOutcome({
  requests: [ask('a')], sources: [source], now: 15 * minute, receipts, ...options
})

test('SC1 文档合成快照只确认 a，旧链接不触发补发', () => {
  const doc = readFileSync(new URL('../../../tools/outcomes/delivery-adapter.md', import.meta.url), 'utf8')
  const snapshot = JSON.parse(doc.split('```json\n')[1].split('```')[0])
  const before = structuredClone(snapshot)
  const result = deliveryOutcome(snapshot)
  assert.deepEqual(result.gaps, [{ requestId: 'b', status: 'pending' }])
  assert.equal(result.sources[0].archive, 'hold')
  assert.equal(result.batches[0].delivered, false)
  assert.deepEqual(snapshot, before)
  const legacy = { postId: 'p' }
  const options = { requests: snapshot.requests }
  assert.deepEqual(check([legacy], options).gaps.map(g => g.status), ['unknown', 'unknown'])
  assert.deepEqual(check([legacy, answer('a')], options).gaps, [{ requestId: 'b', status: 'unknown' }])
  assert.equal(check([answer('a'), { ...answer('b'), answerId: 'part-a' }], options).gaps.length, 2)
  assert.equal(check([answer('a'), answer('b')], options).sources[0].archive, 'candidate')
})

test('SC2 失败撤销 ready，重放及乱序不能覆盖复核结果', () => {
  const ready = { requestId: 'a', seq: 1, type: 'ready' }
  const failure = { ...ready, seq: 2, type: 'blocked' }
  const retry = { ...ready, seq: 3 }
  assert.equal(check([ready]).gaps[0].status, 'ready')
  assert.equal(check([ready, failure, retry]).gaps[0].status, 'blocked')
  const final = answer('a', 4)
  assert.deepEqual(check([final, retry, failure, ready, final]).gaps, [])
  for (const pair of [[ready, answer('a')], [answer('a'), ready]]) {
    assert.equal(check([...pair, pair[0]]).gaps[0].status, 'unknown')
  }
})

test('SC3 到达顺序、静默边界、首问上限和跨批追问', () => {
  const requests = [0, 14, 28, 42, 56, 60, 75].map(n => ask(String(n), n)).reverse()
  const receipts = requests.slice(1).map(r => answer(r.requestId))
  const result = check(receipts, { requests, now: 90 * minute })
  assert.deepEqual(result.batches.map(b => [b.closesAt / minute, b.requestIds.length, b.delivered]),
    [[60, 5, true], [75, 1, true], [90, 1, false]])
  assert.equal(result.sources[0].archive, 'hold')
  assert.equal(check([answer('a')], { now: 15 * minute - 1 }).sources[0].archive, 'hold')
})

test('SC3 回执在途、未知、无正文或未复核均不能放行', () => {
  for (const patch of [{ body: ' ' }, { body: 'https://example.org/p' }, { body: null },
    { mainVisible: false }, { substantive: false }, { type: 'queued' }, { type: 'sending' },
    { type: 'unknown' }, { type: 'unrecognized' }]) {
    const event = { ...answer('a'), ...patch }
    const result = check([event, event])
    assert.equal(result.gaps.length, 1)
    assert.equal(result.sources[0].archive, 'hold')
  }
})

test('SC4 每个保护项都需明确解除，回读才确认归档', () => {
  const archive = patch => check([answer('a')], { sources: [{ ...source, ...patch }] }).sources[0].archive
  for (const key of ['active', 'takenOver', 'pinned', 'protected', 'newQuestion']) {
    for (const value of [true, undefined, null]) assert.equal(archive({ [key]: value, completed: true }), 'hold')
  }
  assert.equal(archive({ complete: false }), 'hold')
  assert.equal(archive({ readback: undefined }), 'hold')
  assert.equal(archive({ success: true, changed: 0 }), 'candidate')
  assert.equal(archive({ readback: 'archived' }), 'archived')
  assert.equal(check([answer('a')], { sources: [] }).sources[0].archive, 'hold')
  assert.throws(() => check([], { requests: [ask('a'), ask('a')] }), /duplicate/)
  assert.throws(() => check([answer('b')]), /Unmatched/)
})

test('SC1 清单遗漏旧帖或新回执缺请求编号时不能给出归档候选', () => {
  for (const receipt of [{ postId: 'missing' }, { postId: 'p', seq: 2, type: 'blocked' }]) {
    assert.throws(() => check([answer('a'), receipt]), /Unmatched/)
  }
})
