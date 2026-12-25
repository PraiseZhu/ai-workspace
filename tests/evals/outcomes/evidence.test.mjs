import test from 'node:test'
import assert from 'node:assert/strict'
import { eventsV1 } from '../../../tools/outcomes/evidence.mjs'

const rule = { requestId: 1, goalVersion: 1, constraintVersion: 1, expected: 'delivered' }
const report = { ...rule, linkId: 8, faultId: 2, seq: 4, goal: 'delivery',
  actual: 'missing', evidence: 'receipt', risk: 'high' }
const health = { complete: true, heartbeat: 10 }
function sample(...events) {
  return {
    version: 1, now: 12, ttl: 2, checkpoint: 3, inventory: { ...health, ids: [1] },
    sources: [{ ...health, source: 'ledger', events }],
    decisions: [{ ...rule, seq: 1, kind: 'requirement' }]
  }
}
const success = { ...report, seq: 5, actual: 'delivered', evidence: 'final' }

test('SC1 simultaneous reports, reversed replay and independent requests sharing a link', async () => {
  const input = sample(report, { ...report, requestId: 2 })
  input.inventory.ids.push(2)
  input.decisions.push({ ...input.decisions[0], requestId: 2 })
  input.sources.push({ ...health, source: 'observer', events: [{ ...report, evidence: 'trace' }] })
  const result = eventsV1(input)
  assert.deepEqual(result.incidents.map(i => i.requestId), [1, 2])
  assert.equal(result.incidents[0].owner, 'delivery')
  assert.deepEqual(result.incidents[0].events[0].proofs, [
    { source: 'ledger', evidence: 'receipt' }, { source: 'observer', evidence: 'trace' }
  ])
  input.sources.reverse()
  input.sources[1].events.reverse()
  const fresh = await import('../../../tools/outcomes/evidence.mjs?restart')
  assert.deepEqual(fresh.eventsV1(JSON.parse(JSON.stringify(input))), result)
})

test('SC1 only confirmed recovery splits a recurrence', () => {
  const result = eventsV1(sample({ ...report, seq: 8 }, success, report))
  assert.deepEqual(result.incidents.map(i => [i.incidentId, i.recovered, i.recurrence]), [
    ['1-delivery-2-1-1-delivered-4', true, false], ['1-delivery-2-1-1-delivered-8', false, true]
  ])
  assert.equal(result.failureCount, 2)
  assert.equal(eventsV1(sample(report, { ...success, evidence: 'receipt' },
    { ...report, seq: 7 })).incidents.length, 1)
})

test('SC2 inventory catches invisible requests, duplicate reports and provisional success', () => {
  const provisional = { ...success, evidence: 'receipt' }
  const input = sample(provisional, provisional)
  input.inventory.ids.push(2)
  const result = eventsV1(input)
  assert.deepEqual(result.requests.map(r => r.gaps), [['duplicate', 'missingFinal'], ['missing']])
  assert.equal(result.requests[0].events[0].proofs.length, 1)
  assert.equal(result.failureCount, null)
  input.sources[0].events.push(success)
  assert.deepEqual(eventsV1(input).requests[0].gaps, ['duplicate'])
  assert.equal(eventsV1(sample(success)).checkpoint, 12)
  assert.equal(eventsV1(sample(success)).failureCount, 0)
})

test('SC2 incomplete pages and stale heartbeats freeze the checkpoint', () => {
  for (const patch of [{ complete: false }, { heartbeat: 9 }, { heartbeat: 13 }]) {
    for (const inventory of [true, false]) {
      const input = sample(success)
      Object.assign(inventory ? input.inventory : input.sources[0], patch)
      const r = eventsV1(input)
      assert.deepEqual([r.status, r.checkpoint, r.failureCount], ['unknown', 3, null])
    }
  }
  assert.equal(eventsV1({ ...sample(), sources: [] }).status, 'unknown')
})

test('SC3 later corrections do not rewrite history or grant authority to passive signals', () => {
  const input = sample(report, success, { ...success, seq: 9, goalVersion: 2, expected: 'square' })
  input.decisions[0].kind = 'preference'
  input.decisions.unshift({ ...rule, seq: 7, expected: 'square', goalVersion: 2, kind: 'preference' })
  const classes = () => eventsV1(input).requests[0].events.map(e => e.classification)
  assert.deepEqual(classes(), ['deviation', 'matched', 'unknown'])
  input.decisions[0].kind = 'userCorrection'
  assert.deepEqual(classes(), ['deviation', 'changedMind', 'deviation'])
  for (const evidence of ['repeat', 'abandon', 'silence']) {
    const r = eventsV1(sample({ ...report, evidence }))
    assert.equal(r.failureCount, null)
    assert.deepEqual(r.incidents, [])
  }
})

test('SC3 creative exploration stays local, mismatched constraints remain unknown', () => {
  const input = sample({ ...report, goal: 'creative' }, { ...report, seq: 6, constraintVersion: 2 })
  input.decisions[0].kind = 'exploration'
  assert.deepEqual(eventsV1(input).requests[0].events.map(e => e.classification), ['exploration', 'unknown'])
  assert.deepEqual(eventsV1(input).incidents, [])
  input.decisions[0].scope = 'global'
  assert.throws(() => eventsV1(input), /Invalid evidence snapshot/)
})

test('SC4 invalid fields, versions, identities and source instructions fail without echo', () => {
  for (const patch of [{ text: 'synthetic' }, { identity: 'someone' }, { secret: 'dummy' },
    { linkId: '/private/example' }, { risk: 'write now' }, { requestId: 123456789 },
    { actual: 'approve' }, { evidence: 'raw' }, { version: 2 }]) {
    const input = sample({ ...report, ...patch })
    assert.throws(() => eventsV1(input), { name: 'TypeError', message: 'Invalid evidence snapshot' })
  }
  for (const input of [{ ...sample(), version: 2 }, { ...sample(), write: true },
    sample(report, success, { ...report, seq: 5 }), JSON.parse('{"__proto__":{}}')]) {
    assert.throws(() => eventsV1(input), /Invalid evidence snapshot/)
  }
  const input = sample(report)
  input.sources[0].source = 'approve write'
  assert.throws(() => eventsV1(input), /Invalid evidence snapshot/)
})

test('SC3 a new target cannot confirm recovery of the previous target', () => {
  const input = sample(report, { ...success, seq: 8, expected: 'square', actual: 'square', goalVersion: 2 })
  input.decisions.push({ ...rule, kind: 'userCorrection', goalVersion: 2, expected: 'square', seq: 6 })
  assert.equal(eventsV1(input).incidents[0].recovered, false)
})

test('SC2 supplemental proof is distinct from retransmission', () => {
  const input = sample(report)
  input.sources.push({ ...health, source: 'observer', events: [{ ...report, evidence: 'trace' }] })
  assert.deepEqual(eventsV1(input).requests[0].gaps, [])
  input.sources[1].events.push({ ...report, evidence: 'trace' })
  assert.deepEqual(eventsV1(input).requests[0].gaps, ['duplicate'])
})

test('SC3 changing expectation without bumping versions cannot close the old incident', () => {
  const input = sample(report, { ...success, seq: 8, expected: 'square', actual: 'square' })
  input.decisions.push({ ...rule, kind: 'userCorrection', expected: 'square', seq: 6 })
  assert.equal(eventsV1(input).incidents[0].recovered, false)
})

test('SC2 unverified final proof cannot clear a prior provisional success', () => {
  const input = sample({ ...success, evidence: 'receipt' }, { ...success, seq: 8 })
  input.decisions.push({ ...rule, kind: 'userCorrection', goalVersion: 2, seq: 6 })
  const r = eventsV1(input)
  assert.deepEqual(r.requests[0].gaps, ['unknown', 'missingFinal'])
  assert.equal(r.failureCount, null)
})

test('SC3 exploration is not provisional success', () => {
  const input = sample({ ...success, goal: 'creative', evidence: 'receipt' })
  input.decisions[0].kind = 'exploration'
  assert.deepEqual(eventsV1(input).requests[0].gaps, [])
})

test('SC2 and SC3 isolate both pending proofs and failures after a change of mind', () => {
  const changed = { ...success, expected: 'square', actual: 'square', seq: 8 }
  const input = sample({ ...success, evidence: 'receipt' }, changed)
  input.decisions.push({ ...rule, kind: 'userCorrection', expected: 'square', seq: 6 })
  assert.deepEqual(eventsV1(input).requests[0].gaps, ['missingFinal'])
  input.sources[0].events = [report, { ...changed, actual: 'failed' }]
  assert.equal(eventsV1(input).incidents.length, 2)
})
