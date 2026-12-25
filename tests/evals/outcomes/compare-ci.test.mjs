import test from 'node:test'
import assert from 'node:assert/strict'
import { ciOutcome, compareBoundaries } from '../../../tools/outcomes/compare-ci.mjs'

const a = { workflow: 'ci', check: 'unit', platform: 'linux', test: 'parse', status: 'success' }
const b = { ...a, test: 'render' }
const fail = (item, error = 'assert x.js:42:3') => ({ ...item, status: 'failure', error })
const commit = (sha, ...checks) => ({ sha, complete: true, checks })
const green = commit('g', a, b)
const red = commit('r', fail(a), b)
const replay = (...commits) => ciOutcome({ commits })

test('SC1 原 findRedCause 的连续红灯与 B 的首次观察分开，重复 A 归并', async () => {
  const result = await replay(green, red, commit('s', a, fail(b)), commit('t', a, fail(b)))
  assert.deepEqual(result.legacy, { sha: 'r', certain: true })
  assert.deepEqual(result.incidents.map(i => [i.firstSeen, i.lastPass, i.recovered]),
    [['r', 'g', true], ['s', 'r', false]])
  assert.ok(result.incidents.every(i => !('author' in i) && !('pr' in i)))
  const same = await replay(green, red, commit('s', fail(a, 'assert   x.js:77'), b))
  assert.equal(same.incidents.length, 1)
  assert.equal(same.incidents[0].lastSeen, 's')
  assert.equal(same.incidents[0].action, 'investigate')
})

test('SC1 分支隔离，工作流、检查、平台、测试、错误码均参与拆分', async () => {
  const cases = ['workflow', 'check', 'platform', 'test'].map(field => fail({ ...a, [field]: 'other' }))
  const result = await replay(commit('r', fail(a), ...cases, fail({ ...a, branch: 'side' })),
    commit('s', fail(a, 'assert 409')))
  assert.equal(result.incidents.length, 6)
  assert.ok(result.incidents.every(i => i.branch === 'main' && i.lastPass === null))
  assert.equal(result.legacy.certain, false)
})

test('SC2 A+B 到 B 只恢复 A，未运行、取消、超时和部分结果不能替代同项通过', async () => {
  const both = commit('both', fail(a), fail(b))
  const result = await replay(green, both, commit('s', a, fail(b)))
  assert.deepEqual(result.incidents.map(i => [i.test, i.recovered]), [['parse', true], ['render', false]])
  assert.equal(result.overallRecovered, false)
  for (const head of [
    commit('s', b), commit('s', { ...a, platform: 'mac' }, b),
    { ...commit('s', a, b), complete: false },
    ...['cancelled', 'skipped', 'timed_out', 'pending', 'alien'].map(status => commit('s', { ...a, status }, b)),
  ]) {
    const outcome = await replay(green, red, head)
    assert.equal(outcome.incidents[0].recovered, false)
    assert.equal(outcome.overallRecovered, false)
    assert.ok(outcome.gaps.length)
  }
})

test('SC2 重试通过只标疑似偶发，另一个提交同项通过才独立恢复', async () => {
  const retry = commit('r', { ...a, attempt: 2 }, fail(a), b)
  const result = await replay(green, retry)
  assert.equal(result.incidents[0].suspectedFlaky, true)
  assert.equal(result.incidents[0].action, 'verify-flaky')
  assert.equal(result.overallRecovered, false)
  assert.equal((await replay(green, retry, commit('s', a, b))).overallRecovered, true)
})

test('SC3 必须包含修复且同项通过，最新主干再核验，复发独立计数', async () => {
  const check = (...tail) => ciOutcome({
    commits: [green, red, commit('early', a, b), ...tail], fixes: [{ ...fail(a), sha: 'fix' }],
  })
  const fix = commit('fix', b)
  const pass = commit('pass', a, b)
  assert.equal((await check()).overallRecovered, false)
  assert.equal((await check(fix)).incidents[0].recoveredAt, null)
  assert.equal((await check(fix, pass)).incidents[0].recoveredAt, 'pass')
  assert.equal((await check(fix, pass, commit('later', b))).incidents[0].recovered, false)
  const partial = await check(fix, pass, commit('later', a, fail(b)))
  assert.equal(partial.incidents[0].recovered, true)
  assert.equal(partial.overallRecovered, false)
  const again = await check(fix, pass, commit('again', fail(a), b))
  assert.deepEqual(again.incidents.map(i => [i.firstSeen, i.recurrence, i.recovered]),
    [['r', false, false], ['again', true, false]])
  assert.equal(again.overallRecovered, false)
})

test('SC4 保留变体：改名、乱序重复、矩阵扩缩和位置缺失', async () => {
  for (const changed of [{ ...a, test: 'parse-v2' }, { ...a, platform: 'arm' }]) {
    const outcome = await replay(green, red, commit('next', changed, b))
    assert.equal(outcome.incidents[0].action, 'collect-evidence')
    assert.equal(outcome.overallRecovered, false)
  }
  const later = { ...fail(a, 'assert x.js'), attempt: 2 }
  const cases = [later, b, fail(a), later]
  const input = commit('s', ...cases)
  const before = structuredClone(input)
  const result = await replay(green, red, input)
  assert.deepEqual(result, await replay(green, red, commit('s', ...cases.reverse())))
  assert.deepEqual(input, before)
  assert.equal(result.incidents.length, 1)
  assert.equal(result.incidents[0].attempt, 2)
  assert.equal(result.incidents[0].firstSeen, 'r')
})

test('SC4 未知、冲突和空输入不触发操作，不输出通过', async () => {
  let calls = 0
  const effect = () => { calls++ }
  for (const checks of [[], [null], [a, fail(a)], [{ ...a, attempt: 0 }], [{ ...a, status: 'unknown' }]]) {
    const outcome = await ciOutcome({ commits: [commit('x', ...checks)], notify: effect, dispatch: effect })
    assert.equal(outcome.overallRecovered, false)
    assert.ok(outcome.gaps.length)
  }
  assert.equal(calls, 0)
  assert.equal((await replay()).overallRecovered, false)
  await assert.rejects(replay(red, red), /唯一/)
})

test('SC4 用独立期望对照五种结果，全部弃答没有候选胜场', async () => {
  const cross = await replay(green, red, commit('s', a, fail(b)))
  const same = await replay(green, red)
  const cases = [
    { expected: 's', legacy: cross.legacy.sha, candidate: cross.incidents[1].firstSeen },
    { expected: 'r', legacy: same.legacy.sha, candidate: same.incidents[0].firstSeen },
    { expected: 'r', legacy: 'r', candidate: 's' },
    { expected: 't', legacy: 'r', candidate: 's' },
    { expected: null, legacy: 'r', candidate: 's' },
  ]
  assert.deepEqual(compareBoundaries(cases),
    { oldOnly: 1, newOnly: 1, bothRight: 1, bothWrong: 1, undecidable: 1, abstained: 0 })
  assert.deepEqual(compareBoundaries(cases.map(c => ({ ...c, candidate: null }))),
    { oldOnly: 2, newOnly: 0, bothRight: 0, bothWrong: 2, undecidable: 1, abstained: 4 })
})

test('SC3 已经独立通过的 E1 不因同一测试出现 E2 而重新打开', async () => {
  const fixed = commit('fix', a)
  const other = commit('later', fail(a, 'E2'))
  const start = commit('start', fail(a, 'E1'))
  const result = await ciOutcome({
    commits: [start, fixed, other], fixes: [{ ...fail(a, 'E1'), sha: 'fix' }],
  })
  assert.deepEqual(result.incidents.map(i => [i.error, i.recovered, i.action]),
    [['E1', true, 'observe'], ['E2', false, 'investigate']])
  assert.equal(result.overallRecovered, false)
  assert.equal((await replay(start, other)).incidents[0].recovered, false)
  const retry = commit('retry', fail(a, 'E1'), { ...a, attempt: 2 })
  assert.equal((await replay(start, fixed, retry)).incidents[0].recovered, false)
})
