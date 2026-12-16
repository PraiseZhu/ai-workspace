// PraiseZhu/ai-workspace#260 SC5：源码搬进 ai-workspace 后，每日自检只在 VERSION 之后有提交改了合并伙伴运行文件时报落后
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { findUndeployedCommits, isRuntimeFile, toDailyProblems, toLagError, SOURCE_REPO } from '../scripts/daily-check.mjs'
import { createClient } from '../src/github.mjs'

const sha = (c) => c.repeat(40)
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

// 假 GitHub：main 是一条直线历史（旧到新），每个提交带它改的文件
function fakeMain(history) {
  const calls = []
  const index = new Map(history.map((c, i) => [c.sha, i]))
  const fetchImpl = async (url) => {
    const { pathname, searchParams } = new URL(url)
    calls.push(`${pathname}${searchParams.size ? `?${searchParams}` : ''}`)
    const base = `/repos/${SOURCE_REPO}`
    if (pathname === `${base}/commits`) {
      assert.equal(searchParams.get('sha'), 'main')
      const prefix = `${searchParams.get('path')}/`
      return json(200, history.filter((c) => c.files.some((f) => f.startsWith(prefix))).reverse().map((c) => ({ sha: c.sha })))
    }
    const cmp = pathname.match(/\/compare\/([0-9a-f]+)\.\.\.([0-9a-f]+)$/)
    if (cmp) {
      if (!index.has(cmp[1]) || !index.has(cmp[2])) return json(404, { message: 'Not Found' })
      const d = index.get(cmp[2]) - index.get(cmp[1])
      return json(200, { status: d === 0 ? 'identical' : d < 0 ? 'behind' : 'ahead' })
    }
    const one = pathname.match(/\/commits\/([0-9a-f]+)$/)
    if (one && index.has(one[1])) return json(200, { sha: one[1], files: history[index.get(one[1])].files.map((filename) => ({ filename })) })
    return json(404, { message: 'Not Found' })
  }
  return { request: createClient({ getToken: async () => 't', fetchImpl, shadow: true }).request, calls }
}

const daily = (lag, version) => toDailyProblems({ doctorResults: [{ name: 'config', ok: true }], version, lag, queue: { items: [] } })

test('SC5 运行文件只算 tools/praise-merge 下的 bin、src、scripts 和 package.json', () => {
  for (const p of ['tools/praise-merge/src/tick.mjs', 'tools/praise-merge/src/lanes/mivo.mjs', 'tools/praise-merge/bin/praise-merge', 'tools/praise-merge/scripts/doctor.mjs', 'tools/praise-merge/package.json']) assert.equal(isRuntimeFile(p), true, p)
  for (const p of ['tools/praise-merge/tests/tick.test.mjs', 'tools/praise-merge/docs/operations.md', 'tools/praise-merge/README.md', 'tools/praise-merge/config/app.example.json', 'skills/pr-merge/SKILL.md', 'src/tick.mjs', undefined]) assert.equal(isRuntimeFile(p), false, String(p))
})

test('SC5 本仓只有和合并伙伴无关的新提交时输出 ok（问题清单为空）', async () => {
  const history = [
    { sha: sha('1'), files: ['tools/praise-merge/src/tick.mjs'] },
    { sha: sha('2'), files: ['tools/praise-merge/scripts/deploy.sh'] }, // 部署的版本
    { sha: sha('3'), files: ['skills/pr-merge/SKILL.md'] },
    { sha: sha('4'), files: ['tools/praise-merge/tests/tick.test.mjs', 'tools/praise-merge/docs/operations.md'] },
    { sha: sha('5'), files: ['sync/sync-fleet.mjs', 'README.md'] },
  ]
  const { request } = fakeMain(history)
  const commits = await findUndeployedCommits({ request, version: sha('2') })
  assert.deepEqual(commits, [])
  assert.deepEqual(daily({ commits }, sha('2')), [])
})

test('SC5 改了 tools/praise-merge/src 且没部署时报落后，写明要在本仓重新部署', async () => {
  const history = [
    { sha: sha('1'), files: ['tools/praise-merge/src/tick.mjs'] }, // 部署的版本
    { sha: sha('2'), files: ['skills/pr-merge/SKILL.md'] },
    { sha: sha('3'), files: ['tools/praise-merge/src/lanes/mivo.mjs', 'tools/praise-merge/tests/mivo-lane.test.mjs'] },
    { sha: sha('4'), files: ['tools/praise-merge/docs/operations.md'] },
  ]
  const { request } = fakeMain(history)
  const commits = await findUndeployedCommits({ request, version: sha('1') })
  assert.deepEqual(commits, [sha('3')])
  const problems = daily({ commits }, sha('1'))
  assert.equal(problems.length, 1)
  assert.match(problems[0], /^运行目录落后：VERSION 1111111 之后 main 上有 1 个提交改了合并伙伴运行文件（最新 3333333），需要在本仓执行 tools\/praise-merge\/scripts\/deploy\.sh --apply$/)
})

test('SC5 部署后（VERSION 等于最新运行改动或在它之后）不再报落后，也不逐个读更早的提交', async () => {
  const history = [
    { sha: sha('1'), files: ['tools/praise-merge/src/a.mjs'] },
    { sha: sha('2'), files: ['tools/praise-merge/src/b.mjs'] },
    { sha: sha('3'), files: ['README.md'] }, // 部署的版本
  ]
  const { request, calls } = fakeMain(history)
  assert.deepEqual(await findUndeployedCommits({ request, version: sha('3') }), [])
  assert.equal(calls.filter((c) => /\/commits\/[0-9a-f]{40}$/.test(c)).length, 0, '已包含的提交不用读文件清单')
})

test('SC5 VERSION 不是本仓提交（还没接管）时说不清是否落后，报出来而不是当成 ok', async () => {
  const { request } = fakeMain([{ sha: sha('1'), files: ['tools/praise-merge/src/a.mjs'] }])
  let caught
  await assert.rejects(findUndeployedCommits({ request, version: sha('f') }), (err) => { caught = err; return err.status === 404 })
  assert.match(toLagError(caught), /^VERSION 不是 PraiseZhu\/ai-workspace 的提交，需要在本仓执行/)
  const problems = daily({ error: toLagError(caught) }, sha('f'))
  assert.equal(problems.length, 1)
  assert.match(problems[0], /^说不清运行目录是否落后：VERSION fffffff，VERSION 不是 PraiseZhu\/ai-workspace 的提交/)
})

test('SC5 读不到本仓（如 App 没有本仓权限，提交列表报 404）时报读失败和原始错误，不说成 VERSION 不对', async () => {
  const fetchImpl = async () => json(404, { message: 'Not Found' })
  const { request } = { request: createClient({ getToken: async () => 't', fetchImpl, shadow: true }).request }
  let caught
  await assert.rejects(findUndeployedCommits({ request, version: sha('1') }), (err) => { caught = err; return err.status === 404 })
  const text = toLagError(caught)
  assert.match(text, /^读 PraiseZhu\/ai-workspace 失败：GET \/repos\/PraiseZhu\/ai-workspace\/commits\?sha=main&path=tools\/praise-merge&per_page=100 -> 404 Not Found$/)
  assert.doesNotMatch(text, /VERSION 不是/)
  assert.match(daily({ error: text }, sha('1'))[0], /^说不清运行目录是否落后：VERSION 1111111，读 PraiseZhu\/ai-workspace 失败/)
})
