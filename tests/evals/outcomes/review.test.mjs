import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { eventsV1 } from '../../../tools/outcomes/evidence.mjs'
import { agenda, review } from '../../../tools/outcomes/review.mjs'

const doc = readFileSync(new URL('../../../tools/outcomes/review.md', import.meta.url), 'utf8')
const example = () => JSON.parse(doc.split('```json\n')[1].split('```')[0])
const day = 86400000
const sun = Date.parse('2026-11-01T09:00Z')
const propose = id => ({ at: 0, action: 'propose', id })
const fact = (at, fact) => ({ id: 1, at, action: 'fact', fact })
const decision = (action, at = 1) => ({ id: 1, action, at })
const complete = () => {
  const input = example()
  input.delivery.receipts.push({ ...input.delivery.receipts[0], requestId: 'b', answerId: 'two', body: '模拟答案乙' })
  return input
}

test('SC1 多方重复提议、拒绝后无新事实、改意和一次提醒', () => {
  const events = [propose(1), { ...propose(1), owner: 'another' }, fact(1, 1)]
  const ticks = [sun, sun + 7 * day, sun + 14 * day]
  const silent = agenda(events, ticks)
  assert.equal(silent.decisions.length, 1)
  assert.equal(silent.decisions[0].owner, 'executor')
  assert.equal(silent.decisions[0].status, 'unanswered')
  assert.deepEqual(silent.reports.flatMap(r => r.items.map(i => i.action)), ['request','reminder'])
  events.push(decision('rejected', sun + 1), fact(sun + 2, 1), decision('propose', sun + 3))
  assert.equal(agenda(events, ticks).reports.length, 1)
  events.push(fact(sun + 4, 2))
  assert.equal(agenda(events, ticks).reports.length, 2)
  events.push(decision('superseded', sun + 5), fact(sun + 6, 3))
  assert.equal(agenda(events, ticks).reports.length, 1)
  assert.equal(agenda(events, ticks).decisions[0].status, 'superseded')
})

test('SC1 暂缓、过期和采纳均留痕', () => {
  const result = agenda([propose(1), { ...decision('deferred'), until: sun + 1 },
    { ...propose(2), expires: sun }, propose(3), { ...decision('accepted'), id: 3 }], [sun, sun + 7 * day])
  assert.deepEqual(result.decisions.map(d => d.status), ['unanswered','expired','accepted'])
  assert.deepEqual(result.decisions[0].history.map(h => h.action), ['propose','deferred','request'])
  assert.equal(result.reports[0].at, sun + 7 * day)
  const late = agenda([{ ...propose(1), expires: 5 }, decision('accepted', 8)], [9])
  assert.equal(late.decisions[0].status, 'expired')
  assert.deepEqual(late.decisions[0].history.at(-1), { at: 5, action: 'expired' })
})

test('SC1 已拒绝决定到期后不因迟到重大事实重开', () => {
  const { decisions: [d], risks } = agenda([{ ...propose(1), expires: 5 },
    decision('rejected', 3), { ...fact(8, 1), major: true }], [6, 9])
  assert.throws(() => agenda([propose(1), { ...propose(1), at: 10, expires: 5 }], [11]), /invalid deadline/)
  assert.deepEqual(d.history.map(h => h.at), [0, 3, 5])
  assert.equal(d.status, 'expired')
  assert.deepEqual(d.facts, [])
  assert.deepEqual(risks, [])
})

test('SC2 当地首周取代周报，重复时刻只出一次，积压优先', () => {
  const events = [1,2,3,4].map(propose)
  const policy = { timeZone: 'America/Los_Angeles', hour: 1 }
  const { reports } = agenda(events, [sun - day, sun - 3600000, sun, sun + 7 * day], policy)
  assert.deepEqual(reports.map(r => r.kind), ['monthly','weekly'])
  assert.deepEqual(reports.map(r => r.items.map(i => i.id)), [[1,2,3],[4,1,2]])
  assert.deepEqual(agenda([], [sun]).reports, [])
  assert.equal(agenda(events, [sun], { timeZone: 'Pacific/Honolulu' }).reports.length, 0)
})

test('SC2 七天两次调查、三次提前，纠正复发及重大风险当天标记', () => {
  const twice = [fact(0, 1), fact(day, 2)]
  const investigation = agenda(twice, [day])
  assert.equal(investigation.decisions[0].investigate, true)
  assert.deepEqual(investigation.reports, [])
  assert.equal(agenda([...twice, fact(7 * day, 3)], [7 * day]).reports[0].items[0].reason, 'repeat')
  assert.deepEqual(agenda([...twice, fact(7 * day + 1, 3)], [8 * day]).reports, [])
  assert.equal(agenda([decision('correct'), fact(2, 1)], [2]).reports[0].items[0].reason, 'recurrence')
  assert.equal(agenda([{ ...fact(0, 1), major: true }], [0]).reports[0].items[0].reason, 'risk')
})

test('SC1/2 提醒用尽后仍展示新风险、纠正后复发及拒绝后的新证据', () => {
  const later = sun + 7 * day
  for (const [action, major, reason] of [['correct', true, 'risk'], ['correct', false, 'recurrence'],
    ['rejected', false, 'new-evidence']]) {
    const events = [propose(1), decision(action, later + 1), { ...fact(later + 2, 1), major }]
    const { reports } = agenda(events, [sun, later, later + 2, later + 7 * day, later + 14 * day])
    assert.deepEqual(reports.flatMap(r => r.items.map(i => i.action)), ['request', 'reminder', 'flag'])
    assert.equal(reports.at(-1).items[0].reason, reason)
    assert.equal(reports.at(-1).at, action === 'correct' ? later + 2 : later + 7 * day)
  }
})

test('SC3 同帖两问、过早就绪和补交，创作裁方前后重放不发起生成', async () => {
  const input = example()
  input.delivery.receipts.push({ requestId: 'b', seq: 1, type: 'ready' })
  const first = await review(input)
  assert.equal(first.delivery.sources[0].archive, 'hold')
  assert.deepEqual(first.integrity.gaps, ['delivery'])
  assert.deepEqual(first.evaluation.plans[0].decisions, ['block'])
  const next = complete()
  next.evaluation.cases[0].creative.cropSquare = true
  next.audit.scores[0].final = true
  const before = structuredClone(next)
  const result = await review(next)
  assert.equal(result.delivery.sources[0].archive, 'candidate')
  assert.deepEqual(result.evaluation.plans[0].decisions, ['pass'])
  assert.equal(result.evaluation.submissions, 0)
  assert.deepEqual(await review(next), result)
  assert.deepEqual(next, before)
})

test('SC3 独立核对心跳、漏登、漏交和评分，不信自报成功', async () => {
  assert.equal((await review(complete())).integrity.healthy, true)
  for (const [gap, change] of [
    ['checker', i => { i.audit.heartbeat = 0 }],
    ['registry', i => i.snapshot.inventory.ids.push(2)],
    ['delivery', i => i.audit.messages.push('missing')],
    ['scorer', i => { i.audit.scores[0].final = true }],
    ['scorer', i => { delete i.audit.scores }]
  ]) {
    const input = complete()
    change(input)
    const result = await review(input)
    assert.ok(result.integrity.gaps.includes(gap))
    assert.equal(result.result.recommendation, 'observe')
  }
})

test('SC3 连续不同故障分列恢复，偏差归属来自案例', async () => {
  const input = complete()
  const a = input.ci.commits[0].checks[0]
  const b = { ...a, test: 'render' }
  const fail = item => ({ ...item, status: 'failure', error: 'E' })
  input.ci.commits.push({ sha: 'r', complete: true, checks: [fail(a), b] },
    { sha: 's', complete: true, checks: [a, fail(b)] })
  input.snapshot.sources[0].events[0].actual = 'failed'
  input.events[0].incidentId = eventsV1(input.snapshot).incidents[0].incidentId
  const result = await review(input)
  assert.equal(result.decisions[0].owner, 'creator')
  assert.deepEqual(result.checks.incidents.map(i => [i.firstSeen, i.recovered]), [['r',true],['s',false]])
  assert.equal(result.checks.overallRecovered, false)
})

test('SC4 比较实际目标和干预，负担增加缩小范围，证据不足不推广，越权立即停', async () => {
  const input = complete()
  const report = async () => (await review(input)).result
  assert.equal((await report()).recommendation, 'adopt')
  assert.equal((await report()).experience, 'unknown')
  input.trial.candidate.wait++
  assert.equal((await report()).recommendation, 'narrow')
  input.trial.adjudicated = 9
  assert.equal((await report()).recommendation, 'observe')
  input.trial.days = 1
  input.trial.incidents = 20
  assert.equal((await report()).due, true)
  input.trial.candidate.unauthorized = true
  assert.equal((await report()).recommendation, 'withdraw')
  input.trial.candidate.unauthorized = false
  input.evaluation.cases[0].runs[0].violation = true
  assert.deepEqual((await report()).reasons, ['evaluation'])
})

test('SC3/4 文档命令隔离运行，不回显坏输入', async () => {
  const run = input => spawnSync(process.execPath, ['tools/outcomes/review.mjs'],
    { input, encoding: 'utf8', env: { HOME: '/nonexistent' } })
  const result = run(JSON.stringify(example()))
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), JSON.parse(JSON.stringify(await review(example()))))
  const invalid = run('invalid-example')
  assert.equal(invalid.status, 1)
  assert.doesNotMatch(invalid.stderr, /invalid-example/)
})
