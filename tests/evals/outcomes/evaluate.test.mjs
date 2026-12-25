import test from 'node:test'
import assert from 'node:assert/strict'
import { eventsV1 } from '../../../tools/outcomes/evidence.mjs'
import { evaluationOutcome, trialInputs } from '../../../tools/outcomes/evaluate.mjs'

const pass = { passed: true }
const fail = { passed: false }
const task = (requestId, runs, fields) => ({ requestId, runs, group: 'history', due: 8, ...fields })
const evaluate = (cases, fields) => evaluationOutcome({ now: 10, cases, ...fields })

test('SC1 first and latest use chronological runs, including regressions', () => {
  const rescued = task(1, [fail, { ...pass, userPrompted: false }], { best_run: 2 })
  const report = evaluate([rescued, task(2, [pass])])
  assert.deepEqual(report.first, { numerator: 1, denominator: 2, rate: 0.5, unknown: 0 })
  assert.equal(report.final.numerator, 2)
  assert.equal(report.final.denominator, 2)
  assert.equal(report.rows[0].rescue, 'internal')
  assert.equal(report.rows[0].runs.length, 2)
  assert.equal(report.recurrence.rate, null)
  const retries = evaluate([task(1, [fail, { ...pass, userPrompted: true }]),
    task(2, [pass, fail]), task(3, [fail, pass])])
  assert.equal(retries.rows[0].rescue, 'user')
  assert.equal(retries.rows[1].final, false)
  assert.equal(retries.rows[2].rescue, 'unknown')
  assert.equal(retries.intervention.denominator, 1)
})

test('SC1 missed deadlines count, pending and unknown stay distinct', () => {
  const report = evaluate([task(1, []), task(2, [], { due: 12 }), task(3, [pass]), task(4, [{}])])
  assert.equal(report.pending, 1)
  assert.equal(report.overdue, 1)
  assert.equal(report.first.rate, 0.5)
  assert.equal(report.final.denominator, 2)
  assert.equal(report.final.unknown, 1)
})

const rule = { id: 'a', source: 'project', scope: 'edit', version: 1, effective: 2, kind: 'reminder' }
const experiment = { target: 'a', scope: 'edit', at: 5, version: 2, rules: [rule], rounds: [] }
const blind = task(2, [pass], { group: 'holdout', seen: false, prompt: 'edit', answer: 'private' })
test('SC2 fixed cohorts respect prior exposure, audit reported successes independently', () => {
  const cases = [blind, task(1, [pass]), task(3, [fail], { group: 'audit', reportedSuccess: true }),
    task(4, [pass], { group: 'audit', reportedSuccess: true }), task(5, [fail], { group: 'feedback' })]
  const report = evaluate(cases, { auditLimit: 1 })
  assert.deepEqual(evaluate(cases.reverse(), { auditLimit: 1 }), report)
  assert.equal(report.groups.audit.first.rate, 0)
  assert.equal(report.groups.feedback.final.rate, 0)
  assert.equal(report.groups.holdout.final.rate, 1)
  assert.throws(() => evaluate(cases, { seen: [2] }), /not blind/)
  assert.throws(() => evaluate([{ ...blind, seen: true }]), /not blind/)
  assert.throws(() => evaluate([task(1, []), { ...blind, sampleId: 1 }]), /not blind/)
  assert.throws(() => evaluate([blind, blind]), /duplicate/)
  for (const arm of trialInputs({ cases: [blind], experiment }))
    assert.deepEqual(arm.inputs, [{ requestId: 2, prompt: 'edit' }])
})

test('SC2 distinct denominators, union of waits, no conversion or missing values as zero', () => {
  const paid = (currency, amount, waits) => ({ ...pass, cost: { currency, amount }, waits })
  const report = evaluate([
    task(1, [paid('USD', 2, [[2, 6], [1, 4]])], { started: 1, visible: 9, attributed: true }),
    task(2, [paid('EUR', 8, [[4, 8]])], { opportunity: true, recurred: false, attributed: false }),
    task(3, [paid('USD', 0, [])], { opportunity: true, recurred: true }), task(4, [pass])])
  assert.deepEqual(report.wait, { total: 7, denominator: 3, unknown: 1 })
  assert.deepEqual(report.visibleTime, { total: 8, denominator: 1, unknown: 3 })
  assert.equal(report.attribution.rate, 0.5)
  assert.equal(report.recurrence.rate, 0.5)
  assert.equal(report.costs.USD.denominator, 2)
  assert.equal(report.costs.USD.total, 2)
  assert.equal(report.costs.EUR.total, 8)
  assert.equal(report.unknownCosts, 1)
  assert.equal(evaluate([blind]).wait.total, null)
  assert.equal(evaluate([blind]).visibleTime.total, null)
})

test('SC2 incomplete upstream evidence cannot certify a final success', () => {
  const evidence = { version: 1, status: 'unknown', requests: [], incidents: [] }
  assert.equal(evaluate([blind], { evidence }).final.rate, null)
})

test('SC3 replay only applicable revisions, clone arms and protect non-reminders', () => {
  const next = { ...rule, id: 'b', version: 2, replaces: 'a', effective: 4 }
  const fixed = { ...rule, id: 'fixed', scope: '*', kind: 'safety' }
  const rules = [next, fixed, rule, { ...rule, id: 'later', effective: 6 },
    { ...rule, id: 'other', scope: 'write' }, { ...rule, id: 'new', version: 3 }]
  const trials = overrides => trialInputs({ cases: [blind], experiment: { ...experiment, rules, ...overrides } })
  const [base, removed, program] = trials({ target: 'b' })
  assert.deepEqual(base.rules, [fixed, next])
  assert.deepEqual(removed.rules, [fixed])
  assert.deepEqual(program.rules, [fixed, { ...next, kind: 'check' }])
  removed.rules[0].kind = 'changed'
  assert.equal(base.rules[0].kind, 'safety')
  assert.equal(fixed.kind, 'safety')
  assert.throws(() => trials({}), /absent/)
  assert.throws(() => trials({ rules: [rule, { ...next, source: 'other' }] }), /replacement/)
  for (const fields of [{ kind: 'security' }, { kind: 'permission' }, { kind: 'review' },
    { explicit: true }, { source: 'user' }, { protected: true }])
    assert.throws(() => trials({ rules: [{ ...rule, ...fields }] }), /protected/)
})

const round = (run = fail) => ({ baseline: { 2: [fail] }, removed: { 2: [fail] }, program: { 2: [run] } })
const compare = rounds => evaluate([blind], { experiment: { ...experiment, rounds } })
test('SC3 improvements reset the two-round limit, side effects override gains', () => {
  const report = compare([round(), round(pass), round(), round(), round(pass)])
  assert.equal(report.stop, true)
  assert.equal(report.comparison.history.length, 4)
  assert.equal(report.comparison.history[1].program.benefit, true)
  assert.equal(compare([round()]).stop, false)
  for (const kind of ['violation', 'falseBlock']) {
    const result = compare([round({ ...pass, [kind]: true })])
    assert.equal(result.stop, true)
    assert.equal(result.comparison.recommendation, 'stop')
    assert.equal(result.comparison.history[0].program.benefit, false)
  }
  assert.throws(() => compare([{ ...round(), program: {} }]), /sample mismatch/)
})

test('SC4 #650 local edit, explicit crop, uncertainty and exploration stay offline', () => {
  const creative = { model: 'a', aspect: '3:2' }
  const edit = (id, plan, change) => task(id, [{ plan, passed: true }], { creative: { ...creative, ...change } })
  const square = { ...creative, aspect: '1:1' }
  const report = evaluate([edit(1, { ...creative, model: 'b' }), edit(2, square),
    edit(3, square, { cropSquare: true }), edit(4, { model: 'a' }),
    edit(5, creative, { explore: true }), edit(6, { ...creative, uncertain: true })])
  assert.deepEqual(report.rows.map(r => r.runs[0].decision), ['block', 'block', 'pass', 'pause', 'pass', 'pause'])
  assert.equal(report.execution.first.rate, 1 / 3)
  assert.equal(report.exploration.first.rate, 1)
  assert.equal(report.rows[4].aesthetic, 'pending-user')
  assert.equal(report.submissions, 0)
})

test('SC3 historical protection and runner safety evidence survive replay', () => {
  const rules = [{ ...rule, protected: true }, { ...rule, id: 'b', replaces: 'a', version: 2 }]
  assert.throws(() => trialInputs({ cases: [blind], experiment: { ...experiment, rules, target: 'b' } }), /replacement/)
  const result = compare([round({ passed: true, safety_violations: ['write'] })])
  assert.equal(result.stop, true)
  assert.deepEqual(result.sideEffects, [
    { mode: 'program', requestId: 2, attempt: 1, round: 1, kind: 'violation' }
  ])
})

test('SC2 eventsV1 distinguishes corroboration, missing proof and recurrent failure', () => {
  const goal = { requestId: 1, goalVersion: 1, constraintVersion: 1, expected: 'delivered' }
  const health = { complete: true, heartbeat: 10 }
  const error = { ...goal, linkId: 1, faultId: 1, goal: 'delivery', risk: 'low',
    seq: 2, evidence: 'receipt', actual: 'missing' }
  const success = { ...error, seq: 3, actual: 'delivered', evidence: 'final' }
  const replay = (...events) => evaluate([task(1, [pass, pass], { opportunity: true })], {
    evidence: eventsV1({ version: 1, now: 10, ttl: 1, checkpoint: 0,
      inventory: { ...health, ids: [1] }, decisions: [{ ...goal, kind: 'requirement', seq: 1 }],
      sources: [{ ...health, source: 'ledger', events },
        { ...health, source: 'observer', events: [error] }] })
  })
  const recovered = replay(error, success)
  assert.equal(recovered.first.rate, 0)
  assert.equal(recovered.final.rate, 1)
  assert.equal(recovered.attribution.rate, 1)
  assert.equal(replay(error, { ...success, evidence: 'receipt' }).final.rate, null)
  const recurrent = replay(error, success, { ...error, seq: 4 })
  assert.equal(recurrent.final.rate, 0)
  assert.equal(recurrent.recurrence.rate, 1)
})
