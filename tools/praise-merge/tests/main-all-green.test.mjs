// #32：Mivo 目标分支当前提交上的全部检查都绿才合或追分支；有一项失败或还在跑就暂停车道，转全绿的那一轮就恢复
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runTick } from '../src/tick.mjs'
import { isBuildNotifyEvent } from '../scripts/cindy-tick.mjs'
import { isMainResume } from '../src/group-notice.mjs'
import { makeMivoEnv, makeMivoWorld, makeIntegrationWorld, seedMivoItem, greenBranchChecks, MIVO, MIVO_MAIN, MIVO_HEAD, MIVO_INT, MIVO_INT_SHA } from './helpers/fake-mivo.mjs'

import { createFakeGitHub, HEAD, REPO } from './helpers/fake-github.mjs'
import { createClient } from '../src/github.mjs'
import { WAKE_TYPES } from '../src/events.mjs'
import { toCheckVerdict } from '../src/lanes/mivo.mjs'

const tick = (env) => runTick({ ...env, now: Date.now() })
const item = (env, n = 1) => env.store.loadQueue().items.find((it) => it.number === n)
const lane = (env) => env.store.loadLanes()[MIVO]
const directMerges = (env) => env.fake.calls.filter((c) => /\/pulls\/\d+\/merge$/.test(c.path))
const types = (events) => events.map((e) => e.type)
const run = (id, name, status = 'completed', conclusion = status === 'completed' ? 'success' : null) => ({ id, name, status, conclusion })
const CODEQL = 'Analyze (javascript-typescript)'

// main 当前提交上的 check run：默认的全绿集合再加几项
const withMainChecks = (world, ...extra) => {
  world.branchChecks[MIVO_MAIN] = [...greenBranchChecks(), ...extra]
  return world
}
const noQueue = () => makeMivoWorld({ mergeQueue: null })
const behind = () => {
  const world = makeMivoWorld({ mergeQueue: null, behindBy: 3 })
  world.prs[1].gql.mergeStateStatus = 'BEHIND'
  return world
}

async function pausedEnv(world) {
  const env = await makeMivoEnv({ world })
  seedMivoItem(env.store)
  const { events } = await tick(env)
  return { env, events }
}

function assertPaused({ env, events }, reason) {
  assert.deepEqual(env.fake.writes(), [])
  assert.equal(item(env).status, 'queued')
  assert.match(lane(env).paused, reason)
  assert.ok(events.some((e) => e.type === 'lane_paused' && reason.test(e.reason)), '发 lane_paused，原因和车道状态一致')
  assert.equal(lane(env).frozen, undefined)
}

// SC1

for (const [name, makeWorld] of [['没开队列（直接合并）', noQueue], ['BEHIND 且落后（update-branch）', behind], ['开着合并队列（入队）', () => makeMivoWorld()]]) {
  test(`#32 SC1 main 的 ci.yml 成功但 CodeQL 最新一次失败：车道暂停，不合并、不追分支、不入队（${name}）`, async () => {
    const result = await pausedEnv(withMainChecks(makeWorld(), run(910, CODEQL, 'completed', 'failure')))
    assertPaused(result, /^main_checks_not_green: aaaaaaaa Analyze \(javascript-typescript\)=failure$/)
  })
}

test('#32 SC1 失败的排在未完成的前面，超过 10 项只列 10 项并写总数', async () => {
  const pending = Array.from({ length: 11 }, (_, i) => run(950 + i, `job ${String(i).padStart(2, '0')}`, 'queued'))
  const result = await pausedEnv(withMainChecks(noQueue(), ...pending, run(990, 'zz CodeQL', 'completed', 'cancelled')))
  assertPaused(result, /^main_checks_not_green: aaaaaaaa zz CodeQL=cancelled, job 00=queued, .*job 08=queued 等 12 项$/)
})

// SC2

test('#32 SC2 同名检查先失败、重跑后最新一次（id 最大）成功：算绿，照常合并', async () => {
  // 接口返回顺序和 id 顺序相反：按 id 取最新，不按返回顺序
  const env = await makeMivoEnv({ world: withMainChecks(noQueue(), run(920, CODEQL), run(910, CODEQL, 'completed', 'failure')) })
  seedMivoItem(env.store)
  await tick(env)
  assert.deepEqual(directMerges(env).map((c) => c.body), [{ sha: MIVO_HEAD, merge_method: 'squash' }])
  assert.equal(item(env).status, 'merged')
  assert.equal(lane(env)?.paused, undefined)
})

test('#32 SC2 同名检查最新一次（id 最大）失败、旧的一次成功：暂停', async () => {
  const result = await pausedEnv(withMainChecks(noQueue(), run(920, CODEQL, 'completed', 'failure'), run(910, CODEQL)))
  assertPaused(result, /^main_checks_not_green: aaaaaaaa Analyze \(javascript-typescript\)=failure$/)
})

// 同名检查可能来自不同 App（例如 CodeQL 默认配置和自己写的工作流）：按 App 分开取最新一次，别的 App 的成功盖不掉这个 App 的失败
const crossApp = () => [{ ...run(910, CODEQL, 'completed', 'failure'), app: { id: 101 } }, { ...run(920, CODEQL), app: { id: 202 } }]

test('#32 SC2 同名检查来自两个 App：一个失败（id 小）、另一个成功（id 大）：暂停不合', async () => {
  const result = await pausedEnv(withMainChecks(noQueue(), ...crossApp()))
  assertPaused(result, /^main_checks_not_green: aaaaaaaa Analyze \(javascript-typescript\)=failure$/)
  assert.equal(directMerges(result.env).length, 0)
})

test('#32 SC2 同一个 App 的同名检查重跑：仍按 id 取最新一次，重跑成功照常合', async () => {
  const env = await makeMivoEnv({ world: withMainChecks(noQueue(), { ...run(920, CODEQL), app: { id: 101 } }, { ...run(910, CODEQL, 'completed', 'failure'), app: { id: 101 } }) })
  seedMivoItem(env.store)
  await tick(env)
  assert.equal(item(env).status, 'merged')
})

for (const status of ['in_progress', 'queued']) {
  test(`#32 SC2 有检查还是 ${status}：暂停`, async () => {
    const result = await pausedEnv(withMainChecks(noQueue(), run(910, CODEQL, status)))
    assertPaused(result, new RegExp(`^main_checks_not_green: aaaaaaaa Analyze \\(javascript-typescript\\)=${status}$`))
  })
}

// SC3

for (const [name, statuses, reason] of [
  ['有一条 failure', [{ id: 1, context: 'ci/legacy', state: 'failure' }, { id: 2, context: 'deploy/preview', state: 'success' }], /^main_checks_not_green: aaaaaaaa ci\/legacy=failure$/],
  ['有一条还是 pending', [{ id: 1, context: 'ci/legacy', state: 'pending' }], /^main_checks_not_green: aaaaaaaa ci\/legacy=pending$/],
  ['有一条 error', [{ id: 1, context: 'ci/legacy', state: 'error' }], /^main_checks_not_green: aaaaaaaa ci\/legacy=error$/],
]) {
  test(`#32 SC3 commit status 合并状态不是 success：暂停（${name}）`, async () => {
    const world = noQueue()
    world.statuses[MIVO_MAIN] = statuses
    assertPaused(await pausedEnv(world), reason)
  })
}

test('#32 SC3 commit status 先失败后成功（合并状态 success）：不因此暂停，照常合并', async () => {
  const world = noQueue()
  world.statuses[MIVO_MAIN] = [{ id: 1, context: 'ci/legacy', state: 'failure' }, { id: 2, context: 'ci/legacy', state: 'success' }]
  const env = await makeMivoEnv({ world })
  seedMivoItem(env.store)
  await tick(env)
  assert.equal(item(env).status, 'merged')
})

test('#32 SC3 没有 commit status 条目（GitHub 这时给的合并状态是 pending）：不因此暂停，照常合并', async () => {
  const env = await makeMivoEnv({ world: noQueue() })
  seedMivoItem(env.store)
  await tick(env)
  const status = await env.client.request('GET', `/repos/${MIVO}/commits/${MIVO_MAIN}/status`)
  assert.deepEqual([status.state, status.total_count], ['pending', 0])
  assert.equal(item(env).status, 'merged')
  assert.equal(lane(env)?.paused, undefined)
})

// SC4

test('#32 SC4 连续多轮：暂停只叫醒一次；原因变了再发一次；全绿那一轮发 lane_resumed 并照常合并', async () => {
  const world = withMainChecks(noQueue(), run(910, CODEQL, 'completed', 'failure'))
  const env = await makeMivoEnv({ world })
  seedMivoItem(env.store)

  // CodeQL 已失败：main 真红，同一轮另发一次 main_ci_red（#48），之后同一提交不再发
  assert.deepEqual(types((await tick(env)).events), ['lane_paused', 'main_ci_red'])
  assert.deepEqual(types((await tick(env)).events), [], '原因不变：不重复发 lane_paused')
  assert.deepEqual(types((await tick(env)).events), [])

  withMainChecks(world, run(910, CODEQL, 'completed', 'failure'), run(911, 'Analyze (python)', 'in_progress'))
  const changed = (await tick(env)).events
  assert.deepEqual(types(changed), ['lane_paused'], '同一提交已报过红，原因变了只再发 lane_paused')
  assert.match(changed[0].reason, /Analyze \(javascript-typescript\)=failure, Analyze \(python\)=in_progress$/)

  // CodeQL 重跑成功：转全绿的这一轮就恢复，同一轮合并
  withMainChecks(world, run(910, CODEQL, 'completed', 'failure'), run(920, CODEQL))
  const resumed = (await tick(env)).events
  assert.deepEqual(types(resumed).slice(0, 2), ['lane_resumed', 'merged'])
  // 群播报（2026-12-10）靠这三个字段判断恢复前是不是因 main 检查没全绿暂停、是否发过告警、并区分每次恢复
  assert.match(resumed[0].reason, /^main_checks_not_green: /)
  assert.ok(Number.isFinite(Date.parse(resumed[0].since)))
  assert.equal(resumed[0].alerted, true)
  assert.equal(lane(env).paused, undefined)
  assert.equal(directMerges(env).length, 1)
  assert.equal(item(env).status, 'merged')
})

test('正常合入跑完绿色 CI（从未变红也未暂停超时）产生的 lane_resumed 不带 alerted；暂停超时后换原因再恢复不带 alerted', async () => {
  const world = noQueue()
  world.mainRuns[MIVO_MAIN] = { status: 'in_progress', conclusion: null }
  const env = await makeMivoEnv({ world })
  seedMivoItem(env.store)
  const t0 = Date.parse('2026-12-10T10:00:00.000Z')
  await runTick({ ...env, now: t0 })
  world.mainRuns[MIVO_MAIN] = { status: 'completed', conclusion: 'success' }
  const normal = await runTick({ ...env, now: t0 + 5 * 60_000 })
  const normalResumed = normal.events.find((e) => e.type === 'lane_resumed')
  assert.ok(normalResumed)
  assert.equal(normalResumed.alerted, undefined)

  // 暂停超过 30 分钟触发 lane_pause_reminder，即使期间原因变化、且从未 main_ci_red，恢复不带 alerted
  world.mainRuns[MIVO_MAIN] = { status: 'in_progress', conclusion: null }
  await runTick({ ...env, now: t0 + 10 * 60_000 })
  const reminded = await runTick({ ...env, now: t0 + 41 * 60_000 })
  assert.ok(reminded.events.some((e) => e.type === 'lane_pause_reminder'))
  world.mainRuns[MIVO_MAIN] = { status: 'completed', conclusion: 'success' }
  world.branchChecks[MIVO_MAIN] = [...greenBranchChecks(), run(999, CODEQL, 'in_progress')]
  const changed = await runTick({ ...env, now: t0 + 42 * 60_000 })
  assert.deepEqual(types(changed.events), ['lane_paused'])
  assert.equal(lane(env).pausedSince, new Date(t0 + 10 * 60_000).toISOString())
  assert.equal(lane(env).pauseReminded, true)
  assert.deepEqual(types((await runTick({ ...env, now: t0 + 73 * 60_000 })).events), [])
  world.branchChecks[MIVO_MAIN] = greenBranchChecks()
  world.mainRuns[MIVO_MAIN] = { status: 'queued', conclusion: null }
  assert.deepEqual(types((await runTick({ ...env, now: t0 + 74 * 60_000 })).events), [], '同一暂停期间回到等 CI 也不重发')
  world.mainRuns[MIVO_MAIN] = { status: 'completed', conclusion: 'success' }
  const alerted = await runTick({ ...env, now: t0 + 75 * 60_000 })
  const alertedResumed = alerted.events.find((e) => e.type === 'lane_resumed')
  assert.equal(alertedResumed.alerted, undefined)
  assert.equal(isBuildNotifyEvent(alertedResumed), false)
  assert.equal(isMainResume(alertedResumed), false)
})

test('升级前的车道状态只有 pauseReminded（发过暂停超时提醒），恢复前换了提交，恢复时不带 alerted', async () => {
  const world = noQueue()
  world.mainRuns[MIVO_MAIN] = { status: 'in_progress', conclusion: null }
  const env = await makeMivoEnv({ world })
  seedMivoItem(env.store)
  const t0 = Date.parse('2026-12-10T10:00:00.000Z')
  env.store.saveLanes({ [MIVO]: { paused: 'main_ci_not_success: bbbbbbbb queued/null', pausedSince: new Date(t0 - 50 * 60_000).toISOString(), pauseReminded: true, pauseAlerted: true } })
  const changed = await runTick({ ...env, now: t0 })
  assert.deepEqual(types(changed.events), ['lane_paused'], '提交变了')
  assert.equal(lane(env).pauseReminded, undefined)
  world.mainRuns[MIVO_MAIN] = { status: 'completed', conclusion: 'success' }
  const resumed = (await runTick({ ...env, now: t0 + 60_000 })).events.find((e) => e.type === 'lane_resumed')
  assert.equal(resumed.alerted, undefined)
})

test('#32 SC4 ci.yml 还在跑时原因保持 main_ci_not_success；ci.yml 成功后才看全部检查', async () => {
  const world = withMainChecks(noQueue(), run(910, CODEQL, 'in_progress'))
  world.mainRuns[MIVO_MAIN] = { status: 'in_progress', conclusion: null }
  const env = await makeMivoEnv({ world })
  seedMivoItem(env.store)
  await tick(env)
  assert.match(lane(env).paused, /^main_ci_not_success: aaaaaaaa in_progress\/null$/)
  world.mainRuns[MIVO_MAIN] = { status: 'completed', conclusion: 'success' }
  const { events } = await tick(env)
  assert.deepEqual(types(events), ['lane_paused'])
  assert.match(lane(env).paused, /^main_checks_not_green: aaaaaaaa Analyze \(javascript-typescript\)=in_progress$/)
})

// SC5

test('#32 SC5 读 check run 失败（502）：按不满足处理，暂停不合并', async () => {
  const world = noQueue()
  world.checkRunsFail[MIVO_MAIN] = 502
  assertPaused(await pausedEnv(world), /^main_checks_not_green: aaaaaaaa 检查读取失败（GET \/repos\/xindong\/mivo-canvas-plugin\/commits\/a{40}\/check-runs\?per_page=100&page=1 -> 502 fake: check run 读失败）$/)
})

const manyGreen = (n) => Array.from({ length: n }, (_, i) => run(2000 + i, `job ${i}`))

test('#32 SC5 check run 分页读不完（GitHub 只给第 1 页）：按不满足处理，暂停不合并', async () => {
  const world = noQueue()
  world.branchChecks[MIVO_MAIN] = manyGreen(150)
  world.checkRunPageLimit = 1
  assertPaused(await pausedEnv(world), /^main_checks_not_green: aaaaaaaa check run 读不全：共 150 个，只读到 100 个$/)
})

test('#32 SC5 check run 超过一页：读完全部分页，第 2 页上的失败也算', async () => {
  const world = noQueue()
  world.branchChecks[MIVO_MAIN] = [...manyGreen(149), run(9999, CODEQL, 'completed', 'failure')]
  assertPaused(await pausedEnv(world), /^main_checks_not_green: aaaaaaaa Analyze \(javascript-typescript\)=failure$/)
})

test('#32 SC5 check run 超过一页且全绿：照常合并', async () => {
  const world = noQueue()
  world.branchChecks[MIVO_MAIN] = manyGreen(150)
  const env = await makeMivoEnv({ world })
  seedMivoItem(env.store)
  await tick(env)
  assert.equal(item(env).status, 'merged')
})

test('#32 main 提交上一个 check run 都没有：不算全绿，暂停', async () => {
  const world = noQueue()
  world.branchChecks[MIVO_MAIN] = []
  assertPaused(await pausedEnv(world), /^main_checks_not_green: aaaaaaaa no_check_runs: 还没有任何 push 触发的 check run$/)
})

// SC6

test('#32 SC6 集成分支头上有检查失败：合进它的 PR 留在队列，原因带分支名；不暂停车道，同一轮 main 的 PR 照常合', async () => {
  const world = makeIntegrationWorld()
  world.branchChecks[MIVO_INT_SHA] = [...greenBranchChecks(), run(910, CODEQL, 'completed', 'failure')]
  world.checks = [...world.checks, { id: 99, name: 'review-pr', status: 'completed', conclusion: 'success', app: { id: 15368 } }]
  const env = await makeMivoEnv({ world })
  seedMivoItem(env.store, 1, { base: MIVO_INT })
  seedMivoItem(env.store, 2)
  const { events } = await tick(env)
  assert.equal(item(env, 1).status, 'queued')
  assert.equal(item(env, 1).reason, `base_checks_not_green: ${MIVO_INT} 99999999 Analyze (javascript-typescript)=failure`)
  assert.deepEqual(directMerges(env).map((c) => c.path), [`/repos/${MIVO}/pulls/2/merge`])
  assert.equal(lane(env).paused, undefined)
  assert.ok(!events.some((e) => e.type === 'lane_paused'))
})

for (const [name, patch, reason] of [
  ['有检查还在跑', (w) => { w.branchChecks[MIVO_INT_SHA] = [...greenBranchChecks(), run(910, CODEQL, 'in_progress')] }, `${CODEQL}=in_progress`],
  ['commit status 失败', (w) => { w.statuses[MIVO_INT_SHA] = [{ id: 1, context: 'ci/legacy', state: 'failure' }] }, 'ci/legacy=failure'],
  ['读 check run 失败', (w) => { w.checkRunsFail[MIVO_INT_SHA] = 502 }, '检查读取失败（'],
  ['同名检查来自两个 App、失败的那个 id 小', (w) => { w.branchChecks[MIVO_INT_SHA] = [...greenBranchChecks(), ...crossApp()] }, `${CODEQL}=failure`],
]) {
  test(`#32 SC6 集成分支用同一条规则：${name}就不合，原因带分支名`, async () => {
    const world = makeIntegrationWorld()
    patch(world)
    const env = await makeMivoEnv({ world })
    seedMivoItem(env.store, 1, { base: MIVO_INT })
    await tick(env)
    assert.deepEqual(env.fake.writes(), [])
    assert.ok(item(env).reason.startsWith(`base_checks_not_green: ${MIVO_INT} 99999999 ${reason}`), item(env).reason)
  })
}

test('main 报红后换提交再等超过 30 分钟，恢复只报群和 BUILD 各一次', async () => {
  const world = withMainChecks(noQueue(), run(910, CODEQL, 'completed', 'failure'))
  const env = await makeMivoEnv({ world })
  seedMivoItem(env.store)
  const t = Date.parse('2026-12-10T10:00:00Z')
  const eventsAt = async (minute) => (await runTick({ ...env, now: t + minute * 60_000 })).events
  assert.ok((await eventsAt(0)).some((e) => e.type === 'main_ci_red'))
  world.mainSha = 'b'.repeat(40)
  world.mainRuns[world.mainSha] = { status: 'queued', conclusion: null }
  await eventsAt(1)
  assert.ok((await eventsAt(32)).some((e) => e.type === 'lane_pause_reminder'))
  world.mainRuns[world.mainSha] = { status: 'completed', conclusion: 'success' }
  world.workflowRuns[world.mainSha] = world.workflowRuns[MIVO_MAIN]
  world.branchChecks[world.mainSha] = greenBranchChecks()
  const events = [...await eventsAt(33), ...await eventsAt(34)]
  assert.equal(events.filter(isMainResume).length, 1)
  assert.equal(events.filter(isBuildNotifyEvent).length, 1)
})

function busyCommit(count = 1011) {
  const app = { id: 15368, slug: 'github-actions' }
  const runs = []
  const checks = []
  const suites = []
  function add(event, status = 'completed', conclusion = 'success', writer = app) {
    const id = suites.length + 1
    if (event) runs.push({ id, check_suite_id: id, event, name: 'Push on main' })
    suites.push({ databaseId: id, app: writer, workflowRun: event ? { event } : null, checkRuns: { totalCount: 1 } })
    checks.push({ ...run(id, 'job-' + id, status, conclusion), app: writer, check_suite: { id } })
  }
  for (let i = 0; i < count; i++) add(['schedule', 'workflow_run', 'issues', 'workflow_dispatch'][i % 4], 'completed', 'failure')
  for (const event of ['push', 'push', 'push', 'dynamic', 'dynamic']) add(event)
  const repo = { workflows: { [HEAD]: runs }, checks: { [HEAD]: checks }, suites: { [HEAD]: suites } }
  const fake = createFakeGitHub({ repos: { [REPO]: repo } })
  const client = createClient({ getToken: async () => 'fake', fetchImpl: fake.fetchImpl })
  return { repo, add, fake, client, runs, checks, suites, verdict: () => toCheckVerdict({ client, repo: REPO, sha: HEAD, retryDelayMs: 0 }) }
}

test('#876 SC1 1016 次运行，只取 3 次 push 和 2 次 dynamic 的检查', async () => {
  const busy = busyCommit()
  busy.checks.splice(0, 360)
  for (const suite of busy.suites.slice(0, 360)) suite.checkRuns.totalCount = 0
  const v = await busy.verdict()
  assert.equal(v.readError, null)
  assert.deepEqual([v.failed, v.unfinished, v.unknown, v.empty], [[], [], [], false])
  assert.equal(v.greenNames.size, 5)
  assert.deepEqual(busy.fake.calls.filter((c) => c.query.event).map((c) => c.query.event), ['push', 'dynamic'])
  assert.deepEqual(busy.fake.writes(), [])
})

test('#876 SC2 检查与套件均超过千条，工作流不足千条，末页 push 仍全绿', async () => {
  const busy = busyCommit(997)
  // 一个工作流可以生成多个检查；另有空套件。
  busy.runs.splice(0, 6)
  for (const suite of busy.suites.slice(0, 6)) {
    suite.workflowRun = null
    suite.checkRuns.totalCount = 0
  }
  for (const check of busy.checks.slice(0, 6)) check.check_suite.id = 7
  busy.suites[6].checkRuns.totalCount = 7
  const v = await busy.verdict()
  assert.equal(v.readError, null)
  assert.equal(v.greenNames.size, 5)
  assert.deepEqual([v.failed, v.unfinished, v.unknown], [[], [], []])
})

for (const [kind, args] of [
  ['failed', ['push', 'completed', 'failure']],
  ['unfinished', ['push', 'in_progress', null]],
  ['unknown', [null]],
  ['failed', [null, 'completed', 'failure', { id: 7, slug: 'external' }]],
]) {
  test(`#876 SC3 ${args[0] ?? args[3]?.slug ?? '来源不明'} 的 ${kind} 不漏判`, async () => {
    const busy = busyCommit()
    busy.add(...args)
    const v = await busy.verdict()
    assert.equal(v.readError, null)
    assert.equal(v[kind].length, 1)
    assert.match(v[kind][0], /^job-1017=/)
  })
}

for (const event of ['push', 'dynamic']) {
  test(`#876 SC3 ${event} 自身超过千条，读不全时仍暂停`, async () => {
    const busy = busyCommit(0)
    for (let i = 0; i < 1000; i++) busy.add(event)
    assert.match((await busy.verdict()).readError, /workflow run 读不全/)
  })
}

test('#876 非推送 dynamic 的失败不算，第三方检查列表读不全仍报错', async () => {
  const busy = busyCommit()
  busy.add('dynamic', 'completed', 'failure')
  busy.runs.at(-1).name = 'Scheduled scan'
  const v = await busy.verdict()
  assert.equal(v.readError, null)
  assert.deepEqual(v.failed, [])
  busy.add(null, 'completed', 'failure', { id: 7, slug: 'external' })
  busy.checks.pop()
  assert.match((await busy.verdict()).readError, /检查缺失/)
})

test('#876 末页缺少套件时不允许拿部分结果判绿', async () => {
  const busy = busyCommit()
  const request = busy.client.request
  busy.client.request = async (method, path, body) => {
    const result = await request(method, path, body)
    if (path === '/graphql') result.data.repository.object.checkSuites.totalCount++
    return result
  }
  assert.match((await busy.verdict()).readError, /check suite 读不全/)
})

test('#876 SC5 大提交判定记录实际读取次数，含状态查询和分页，不触发写入', async () => {
  const busy = busyCommit()
  const verdict = await busy.verdict()
  const rest = busy.fake.calls.filter((c) => c.method === 'GET').length
  const graphql = busy.fake.calls.filter((c) => c.path === '/graphql').length
  assert.equal(graphql, 11)
  assert.equal(rest, 10)
  assert.deepEqual(verdict.events, [{ type: 'push_checks_read', repo: REPO, sha: HEAD.slice(0, 8), rest, graphql }])
  assert.deepEqual(busy.fake.writes(), [])
})

test('#876 回溯大提交时套件查询也服从 #53 的请求中止信号', async () => {
  const busy = busyCommit()
  const controller = new AbortController()
  let observed
  const github = createClient({
    getToken: async () => 'fake',
    fetchImpl(url, init) {
      if (new URL(url).pathname !== '/graphql') return busy.fake.fetchImpl(url, init)
      observed = init.signal
      controller.abort(new Error('回溯限时已到'))
      init.signal?.throwIfAborted()
      throw new Error('未收到回溯限时')
    },
  })
  // ci-watch 的 withSignal 只包装 request，graphql 自身闭包中的 request 不带限时。
  const client = { ...github, request: (method, path, body) => github.request(method, path, body, { signal: controller.signal }) }
  const verdict = await toCheckVerdict({ client, repo: REPO, sha: HEAD })
  assert.equal(observed, controller.signal)
  assert.match(verdict.readError, /回溯限时已到/)
})

test('#876 GraphQL 即使返回了完整数据，附带错误也不能放行', async () => {
  const busy = busyCommit()
  const request = busy.client.request
  busy.client.request = async (method, path, body) => {
    const result = await request(method, path, body)
    if (path === '/graphql') result.errors = [{ message: 'partial response' }]
    return result
  }
  assert.match((await busy.verdict()).readError, /check suite 查询返回错误/)
})

function movingChecks({ rounds = 1, status = 'completed', conclusion = 'success', stale = false } = {}) {
  const busy = busyCommit(0)
  while (busy.checks.length < 110) busy.add('push')
  const pages = []
  busy.repo.beforePage = (path, { page }) => {
    if (!path.endsWith('/check-runs')) return
    pages.push(Number(page))
    if (page !== '2' || rounds <= 0) return
    rounds--
    const total = busy.checks.length
    busy.checks.unshift({ ...busy.checks[0], id: total + 1, name: 'new-' + total, status, conclusion })
    if (stale) return total
  }
  return { ...busy, pages }
}

for (const [expected, options] of [
  ['green', {}],
  ['failed', { conclusion: 'failure' }],
  ['unfinished', { status: 'in_progress', conclusion: null }],
  ['failed', { stale: true, conclusion: 'failure' }],
]) {
  test(`#895 检查跨页新增，重读后 ${expected}，旧总数 ${!!options.stale}`, async () => {
    const busy = movingChecks(options)
    const v = await busy.verdict()
    assert.equal(v.readError, null)
    assert.deepEqual(busy.pages, [1, 2, 1, 2])
    assert.equal(v.greenNames.size, expected === 'green' ? 111 : 110)
    assert.deepEqual(v.unknown, [])
    if (expected !== 'green') assert.match(v[expected][0], /^new-110=/)
    assert.deepEqual(v.events, [{ type: 'check_list_retried', repo: REPO, sha: HEAD.slice(0, 8), list: 'check run', retries: 1 }])
  })
}

test('#895 持续重复只重读两次，读不全不重读', async () => {
  const busy = movingChecks({ rounds: 3 })
  const v = await busy.verdict()
  assert.match(v.readError, /分页重复.*重读 2 次/)
  assert.deepEqual(busy.pages, [1, 2, 1, 2, 1, 2])
  assert.deepEqual(v.events, [])
  const short = movingChecks({ rounds: 0 })
  const record = short.repo.beforePage
  short.repo.beforePage = (...args) => { record(...args); return 111 }
  assert.match((await short.verdict()).readError, /读不全/)
  assert.deepEqual(short.pages, [1, 2])
})

for (const scoped of [false, true]) {
  test(`#895 工作流跨页新增失败的 push，重读只记日志，按事件查询 ${scoped}`, async () => {
    const busy = busyCommit(scoped ? 1011 : 0)
    for (let i = 0; i < 107; i++) busy.add('push')
    busy.add('push', 'completed', 'failure')
    const inserted = busy.runs.pop()
    const pages = []
    busy.repo.beforePage = (path, { page, event }) => {
      if (path !== '/actions/runs' || event !== (scoped ? 'push' : undefined)) return
      pages.push(Number(page))
      if (pages.length === 2) busy.runs.unshift(inserted)
    }
    const v = await busy.verdict()
    assert.equal(v.readError, null)
    assert.deepEqual(pages, [1, 2, 1, 2])
    assert.equal(v.failed.length, 1)
    assert.ok(v.failed[0].startsWith('job-' + inserted.id + '='))
    const retries = v.events.filter((e) => e.type === 'check_list_retried')
    assert.equal(retries.length, 1)
    assert.equal(retries[0].retries, 1)
    assert.equal(WAKE_TYPES.has(retries[0].type), false)
  })
}

test('#895 重读两次仍重复，车道暂停且不写入', async () => {
  const checks = Array.from({ length: 110 }, (_, i) => run(i === 100 ? 100 : i + 1, 'check-' + i))
  const world = noQueue()
  world.branchChecks[MIVO_MAIN] = checks
  assertPaused(await pausedEnv(world), /分页重复.*重读 2 次/)
})

// 每隔 4 秒新增一批，首尾相距 20 秒。REST 新记录排在最前，套件按游标向后读。
function burstCommit(pushBatch, event = 'push') {
  const busy = busyCommit(234)
  busy.add('push')
  const request = busy.client.request.bind(busy.client)
  let elapsed = 0
  let added = 0
  busy.client.request = async (...args) => {
    elapsed += 2000
    if (elapsed % 4000 === 0 && added < 30) {
      for (let i = 0; i < 5; i++) {
        busy.add('workflow_run', 'in_progress', null)
        added++
      }
      const withPush = added === pushBatch * 5
      if (withPush) busy.add(event, 'completed', 'failure')
      for (const list of [busy.runs, busy.checks]) list.unshift(...list.splice(withPush ? -6 : -5))
    }
    return request(...args)
  }
  return busy
}

for (const pushBatch of [0, 1, 6]) {
  test(`#895 20 秒内分批新增 30 次非推送运行和检查，失败推送批次 ${pushBatch || "无"}`, async () => {
    const busy = burstCommit(pushBatch)
    const v = await busy.verdict()
    if (pushBatch === 6) assert.match(v.readError, /推送运行已变化/)
    else assert.equal(v.readError, null)
    assert.equal(busy.runs.length, pushBatch ? 271 : 270)
    assert.equal(busy.checks.length, busy.runs.length)
    assert.deepEqual(v.unknown, [])
    assert.equal(v.greenNames.size, 6)
    assert.equal(v.failed.length, Number(pushBatch === 1))
    assert.deepEqual(v.unfinished, [])
    assert.deepEqual(v.events, [{ type: 'push_checks_read', repo: REPO, sha: HEAD.slice(0, 8), rest: pushBatch === 1 ? 12 : 13, graphql: 3 }])
    const env = await makeMivoEnv({ world: noQueue() })
    seedMivoItem(env.store)
    const live = burstCommit(pushBatch)
    const request = env.client.request.bind(env.client)
    env.client.request = (method, path, body) => {
      if (path === '/graphql' && body.query.includes('checkSuites(')) {
        const [owner, name] = REPO.split('/')
        return live.client.request(method, path, { ...body, variables: { ...body.variables, owner, name } })
      }
      if (path.includes('/actions/runs?head_sha=') || path.includes('/check-suites/') || path.includes('/commits/' + MIVO_MAIN + '/')) {
        return live.client.request(method, path.replace(MIVO, REPO), body)
      }
      return request(method, path, body)
    }
    const { events } = await tick(env)
    if (pushBatch === 6) assertPaused({ env, events }, /推送运行已变化/)
    else if (pushBatch === 1) assertPaused({ env, events }, /job-246=failure/)
    else {
      assert.equal(events.some((e) => e.type === 'lane_paused'), false)
      assert.equal(item(env).status, 'merged')
    }
  })
}

test('#895 仅运行跨页，首次错页后按来源重读，仍识别新增失败推送', async () => {
  const busy = busyCommit(150)
  busy.checks.splice(0, 150)
  for (const suite of busy.suites.slice(0, 150)) suite.checkRuns.totalCount = 0
  busy.repo.beforePage = (path, { page, event }) => {
    if (path !== '/actions/runs' || page !== '2' || event) return
    busy.add('push', 'completed', 'failure')
    busy.runs.unshift(busy.runs.pop())
  }
  const v = await busy.verdict()
  assert.equal(v.readError, null)
  assert.deepEqual(v.failed, ['job-156=failure'])
  assert.equal(v.events.find((e) => e.type === 'check_list_retried')?.retries, 1)
})

for (const event of ['push', 'dynamic']) {
  for (const batch of [2, 3, 4, 5, 6]) {
    test(`#895 第 ${batch} 批出现失败的 ${event} 推送，不放行旧快照`, async () => {
      const busy = burstCommit(batch, event)
      const v = await busy.verdict()
      assert.equal(busy.runs.length, 271)
      assert.ok(v.failed.length || v.unknown.length || v.readError?.includes('推送运行已变化'))
    })
  }
}
