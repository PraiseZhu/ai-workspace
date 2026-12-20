import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { generateKeyPairSync, verify } from 'node:crypto'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createGhGet, main } from './local-review-check.mjs'

const HEAD = 'a'.repeat(40)
const OTHER_HEAD = 'b'.repeat(40)
const APP_ID = 5356740
const REPO = 'Example/project'
const REPO_PATH = `/repos/${REPO}`
const PULL_PATH = `${REPO_PATH}/pulls/42`
const CHECKS_PATH = `${REPO_PATH}/commits/${HEAD}/check-runs`
const EVENTS_PATH = `${REPO_PATH}/issues/42/events?per_page=100`
const CHECK_STARTED = '2026-11-30T10:00:00Z'
const BEFORE_CHECK = '2026-11-30T09:59:59Z'
const AFTER_CHECK = '2026-11-30T10:00:01Z'
const COMMON = ['--repo', REPO, '--pr', '42']
const writeArgs = (tier = 'single') => ['write', ...COMMON, '--head', HEAD, '--tier', tier]

function run(overrides = {}) {
  return {
    id: 90, name: 'local-review', head_sha: HEAD, app: { id: APP_ID },
    external_id: 'tier=single', status: 'queued', conclusion: null, started_at: CHECK_STARTED, ...overrides,
  }
}

test('read selects newest matching app and head across check list pages', async () => {
  const pages = []
  const result = await main(['read', ...COMMON], {
    get(path) {
      if (path === PULL_PATH) return { head: { sha: HEAD } }
      if (path === EVENTS_PATH) return [[]]
      const url = new URL(path, 'https://api.github.com')
      assert.equal(url.pathname, CHECKS_PATH)
      assert.equal(url.searchParams.get('filter'), 'all')
      const page = url.searchParams.get('page')
      pages.push(page)
      const foreign = run({ id: 99, app: { id: 10 }, external_id: 'tier=none' })
      const stale = run({ id: 98, head_sha: OTHER_HEAD, external_id: 'tier=none' })
      const wrongName = run({ id: 97, name: 'test', external_id: 'tier=none' })
      return { check_runs: page === '1'
        ? [run({ id: 88, external_id: 'tier=full' }), foreign, stale, wrongName, ...Array(96).fill(foreign)]
        : [run({ id: 89, external_id: 'tier=none', status: 'completed', conclusion: 'success' })] }
    },
  })
  assert.deepEqual(pages, ['1', '2'])
  assert.deepEqual(result, { tier: 'none', status: 'completed', conclusion: 'success', head: HEAD })
})

test('read distinguishes no trusted check from malformed or inaccessible checks', async () => {
  const read = (reply) => main(['read', ...COMMON], {
    get: (path) => path === PULL_PATH ? { head: { sha: HEAD } } : reply,
  })
  assert.deepEqual(await read({ check_runs: [run({ app: { id: 18 } }), run({ head_sha: OTHER_HEAD })] }), { tier: null })
  await assert.rejects(read({ message: 'not allowed' }), /有效的检查列表/)
  await assert.rejects(read({ check_runs: [run(), run({ id: 91, external_id: 'tier=unknown' })] }), /最新 PraiseWatch/)
})

function labelEvent(event, name, createdAt) {
  return { event, label: { name }, created_at: createdAt }
}

function readWithEvents(check, fetchEvents) {
  return main(['read', ...COMMON], {
    get(path, options) {
      if (path === PULL_PATH) return { head: { sha: HEAD } }
      if (path === `${CHECKS_PATH}?check_name=local-review&filter=all&per_page=100&page=1`) {
        return { check_runs: check ? [check] : [] }
      }
      return fetchEvents(path, options)
    },
  })
}

test('read marks reduced tiers stale for later label additions or removals on any page', async () => {
  const earlier = labelEvent('labeled', '审查:免审', BEFORE_CHECK)
  for (const [tier, later, timestamps] of [
    ['none', labelEvent('labeled', '审查:单审+e2e', AFTER_CHECK), { completed_at: '2026-11-30T10:01:00Z' }],
    ['single', labelEvent('unlabeled', '审查:单审', AFTER_CHECK), { started_at: null, completed_at: CHECK_STARTED }],
  ]) {
    const check = run({ external_id: `tier=${tier}`, status: 'completed', conclusion: 'success', ...timestamps })
    const requests = []
    const result = await readWithEvents(check, (path, options) => {
      requests.push([path, options])
      return [[earlier], [later]]
    })
    assert.deepEqual(result, { tier: 'full', status: 'completed', conclusion: null, head: HEAD,
      stale: true, reason: '档位标签在检查之后有变化' })
    assert.deepEqual(requests, [[EVENTS_PATH, { paginate: true }]])
  }
})

test('read falls back to full without success if event requests fail or return incomplete pages', async () => {
  const check = run({ external_id: 'tier=none', status: 'completed', conclusion: 'success' })
  for (const fetchEvents of [
    () => { throw new Error('HTTP 500') },
    () => [[], { message: 'page unavailable' }],
  ]) {
    assert.deepEqual(await readWithEvents(check, fetchEvents), {
      tier: 'full', status: 'completed', conclusion: null, head: HEAD, stale: true, reason: '无法完整读取档位标签事件',
    })
  }
})

test('read preserves fresh reduced-tier output and ignores unrelated events', async () => {
  for (const tier of ['none', 'single']) {
    const check = run({ external_id: `tier=${tier}`, status: 'completed', conclusion: 'success' })
    const events = [[
      labelEvent('unlabeled', '审查:单审+e2e', BEFORE_CHECK),
      labelEvent('labeled', 'documentation', AFTER_CHECK),
      { event: 'renamed', created_at: AFTER_CHECK },
    ]]
    assert.deepEqual(await readWithEvents(check, () => events), {
      tier, status: 'completed', conclusion: 'success', head: HEAD,
    })
  }
})

test('read marks reduced tiers stale for tier label changes by any actor', async () => {
  for (const action of ['labeled', 'unlabeled']) {
    for (const login of ['PraiseZhu', 'someone-else', 'praisewatch[bot]']) {
      const event = { ...labelEvent(action, '审查:单审+e2e', AFTER_CHECK), actor: { login } }
      const result = await readWithEvents(run(), () => [[event]])
      assert.equal(result.stale, true, `${action} by ${login}: expected stale true, got ${result.stale}`)
      assert.equal(result.tier, 'full', `${action} by ${login}: expected tier full, got ${result.tier}`)
    }
  }
})

test('read preserves full and missing results without fetching events', async () => {
  const unexpected = () => assert.fail('should not read label events')
  assert.deepEqual(await readWithEvents(run({ external_id: 'tier=full' }), unexpected), {
    tier: 'full', status: 'queued', conclusion: null, head: HEAD,
  })
  assert.deepEqual(await readWithEvents(null, unexpected), { tier: null })
})

test('read fails closed if timestamps cannot establish the order of a tier label change', async () => {
  for (const [startedAt, eventAt] of [[null, BEFORE_CHECK], [CHECK_STARTED, null], [CHECK_STARTED, CHECK_STARTED]]) {
    const result = await readWithEvents(run({ started_at: startedAt }), () => [[labelEvent('labeled', '审查:免审', eventAt)]])
    assert.equal(result.stale, true)
    assert.equal(result.tier, 'full')
    assert.equal(result.conclusion, null)
    assert.match(result.reason, /无法核对/)
  }
})

const testLvDir = mkdtempSync(join(tmpdir(), 'local-review-check-lv-'))
const testLvPath = join(testLvDir, 'local-values.json')
writeFileSync(testLvPath, JSON.stringify({ secret_names: { github_app_prefix_praisewatch: 'TEST_WATCH' } }))
process.env.AI_WORKSPACE_LOCAL_VALUES = testLvPath

const testKeys = generateKeyPairSync('rsa', { modulusLength: 2048 })
const env = {
  AI_WORKSPACE_LOCAL_VALUES: testLvPath,
  TEST_WATCH_APP_ID: String(APP_ID),
  TEST_WATCH_APP_KEY: testKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }),
}
const PASS = { review: { model: 'reviewer-model', conclusion: 'success' }, findings: { P0: 0, P1: 0, P2: 0 } }
const E2E = { conclusion: 'success', commands: [{ command: 'node --test', exitCode: 0 }] }

function fakeGithub({ checks = [run()], heads = [HEAD, HEAD], patchStatus = 200 } = {}) {
  let headReads = 0
  const writes = []
  return {
    writes,
    fetcher(url, options) {
      const { pathname, origin } = new URL(url)
      assert.equal(origin, 'https://api.github.com')
      assert.equal(options.redirect, 'error')
      const auth = options.headers.Authorization
      const { method } = options
      const body = options.body === undefined ? undefined : JSON.parse(options.body)
      if (pathname === `${REPO_PATH}/installation` || pathname === '/app/installations/20/access_tokens') {
        const [header, payload, signature] = auth.slice('Bearer '.length).split('.')
        assert.equal(JSON.parse(Buffer.from(payload, 'base64url')).iss, APP_ID)
        assert.ok(verify('RSA-SHA256', Buffer.from(`${header}.${payload}`), testKeys.publicKey, Buffer.from(signature, 'base64url')))
        if (pathname.endsWith('/installation')) {
          assert.equal(method, 'GET')
          return Response.json({ id: 20 })
        }
        assert.equal(method, 'POST')
        assert.deepEqual(body, { repositories: ['project'], permissions: { checks: 'write', pull_requests: 'read' } })
        return Response.json({ token: 'fixture-installation-token' }, { status: 201 })
      }
      assert.equal(auth, 'Bearer fixture-installation-token')
      if (pathname === PULL_PATH) {
        assert.equal(method, 'GET')
        return Response.json({ head: { sha: heads[headReads++] } })
      }
      if (pathname === CHECKS_PATH && method === 'GET') return Response.json({ check_runs: checks })
      assert.equal(method, 'PATCH')
      assert.equal(headReads, 2)
      writes.push({ pathname, body })
      return Response.json({}, { status: patchStatus })
    },
  }
}

const write = (api, tier, evidence = PASS) =>
  main(writeArgs(tier), { env, fetcher: api.fetcher, readEvidence: () => JSON.stringify(evidence) })

test('write updates only the latest PraiseWatch run and preserves the single tier', async () => {
  const api = fakeGithub({ checks: [run(), run({ id: 89 }), run({ id: 91, app: { id: 10 } })] })
  assert.deepEqual(await write(api, 'single'), { tier: 'single', status: 'completed', conclusion: 'success', head: HEAD })
  assert.deepEqual(api.writes, [{
    pathname: `${REPO_PATH}/check-runs/90`,
    body: {
      status: 'completed', conclusion: 'success', external_id: 'tier=single',
      output: {
        title: '本地审查通过：单审',
        summary: `head: ${HEAD}\n单审: reviewer-model / success\ne2e: 不要求\nP0: 0 / P1: 0 / P2: 0`,
      },
    },
  }])
})

test('single evidence remains compatible without e2e while full records its commands', async () => {
  const single = fakeGithub({ checks: [run()] })
  await write(single, 'single', PASS)
  assert.match(single.writes[0].body.output.summary, /e2e: 不要求/)

  const full = fakeGithub({ checks: [run({ external_id: 'tier=full' })] })
  await write(full, 'full', { ...PASS, e2e: E2E })
  assert.match(full.writes[0].body.output.summary, /e2e: success\n- node --test → exit 0/)
})

test('write rejects a moved head at either head check and reports both heads', async () => {
  for (const heads of [[OTHER_HEAD], [HEAD, OTHER_HEAD]]) {
    const api = fakeGithub({ heads })
    await assert.rejects(write(api, 'single'), (error) => error.message.includes(HEAD) && error.message.includes(OTHER_HEAD))
    assert.deepEqual(api.writes, [])
  }
})

test('write never creates a check or completes one after a retier', async () => {
  for (const checks of [[], [run(), run({ id: 91, external_id: 'tier=full' })]]) {
    const api = fakeGithub({ checks })
    await assert.rejects(write(api, 'single'), /当前检查档位/)
    assert.deepEqual(api.writes, [])
  }
})

test('write on full requires e2e evidence and records both outcomes with exit codes', async () => {
  const api = fakeGithub({ checks: [run({ external_id: 'tier=full' })] })
  await assert.rejects(write(api, 'full'), /e2e 结论/)
  await assert.rejects(write(api, 'full', { ...PASS, e2e: { ...E2E, commands: [null] } }), /e2e 结论/)
  assert.deepEqual(api.writes, [])
  const valid = fakeGithub({ checks: [run({ external_id: 'tier=full' })] })
  assert.equal((await write(valid, 'full', { ...PASS, e2e: E2E })).conclusion, 'success')
  const { body } = valid.writes[0]
  assert.equal(body.external_id, 'tier=full')
  assert.equal(body.output.title, '本地审查通过：单审 + e2e')
  assert.match(body.output.summary, /e2e: success\n- node --test → exit 0/)
})

test('write publishes failure when review, e2e, an exit code or a confirmed finding fails the gate', async () => {
  for (const [tier, evidence] of [
    ['single', { ...PASS, review: { ...PASS.review, conclusion: 'failure' } }],
    ['single', { ...PASS, findings: { P0: 0, P1: 0, P2: 1 } }],
    ['full', { ...PASS, e2e: { ...E2E, conclusion: 'failure' } }],
    ['full', { ...PASS, e2e: { ...E2E, commands: [{ command: 'node --test', exitCode: 7 }] } }],
  ]) {
    const api = fakeGithub({ checks: [run({ external_id: `tier=${tier}` })] })
    assert.equal((await write(api, tier, evidence)).conclusion, 'failure')
    assert.equal(api.writes[0].body.status, 'completed')
    assert.equal(api.writes[0].body.conclusion, 'failure')
    assert.equal(api.writes[0].body.output.title, '本地审查不通过')
  }
})

test('write propagates a rejected GitHub update without reporting success', async () => {
  const api = fakeGithub({ patchStatus: 403 })
  await assert.rejects(write(api, 'single'), /PATCH .* 返回 HTTP 403/)
  assert.equal(api.writes.length, 1)
})

test('CLI credential errors identify the variable, never echo the secret, and exit nonzero', () => {
  const script = fileURLToPath(new URL('./local-review-check.mjs', import.meta.url))
  const sentinel = 'unprintable-fixture-key-value'
  for (const [caseEnv, expected] of [
    [{ AI_WORKSPACE_LOCAL_VALUES: testLvPath, TEST_WATCH_APP_KEY: sentinel }, 'TEST_WATCH_APP_ID'],
    [{ AI_WORKSPACE_LOCAL_VALUES: testLvPath, TEST_WATCH_APP_ID: String(APP_ID) }, 'TEST_WATCH_APP_KEY'],
    [{ AI_WORKSPACE_LOCAL_VALUES: testLvPath, TEST_WATCH_APP_ID: String(APP_ID), TEST_WATCH_APP_KEY: sentinel }, 'TEST_WATCH_APP_KEY'],
    [{ AI_WORKSPACE_LOCAL_VALUES: join(testLvDir, 'missing.json') }, 'local-values\\.json'],
  ]) {
    const child = spawnSync(process.execPath, [script, ...writeArgs()], { env: caseEnv, encoding: 'utf8', timeout: 10_000 })
    assert.equal(child.status, 2)
    assert.equal(child.stdout, '')
    assert.match(child.stderr, new RegExp(expected))
    assert.ok(!child.stderr.includes(sentinel))
  }
})

test('merge instructions use the three tiers, preserve fallback, and write before strict recheck', () => {
  const skill = readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8')
  const directMerge = skill.split('## 4.')[1].split('## 5.')[0]
  assert.match(directMerge, /`none` 免审：[^\n]*不派 Worker，不写检查/)
  assert.match(directMerge, /`single` 单审：只派 reviewer/)
  assert.match(directMerge, /`full` 单审 \+ e2e：派 reviewer 和 tester/)
  assert.match(directMerge, /`tier:null` 没有检查：按原标准派 reviewer 和 tester，不写检查/)
  assert.match(directMerge, /`stale: true`[^\n]*核对失败[^\n]*单审 \+ e2e[^\n]*派 reviewer 和 tester[^\n]*合并说明[^\n]*原因/)
  assert.match(directMerge, /先读当前 head 的档位，再等检查[\s\S]*这一步只为派工/)
  assert.match(directMerge, /\n5\. [\s\S]*local-review-check\.mjs" write[\s\S]*\n6\. [^\n]*重新核对[^\n]*`CLEAN`[\s\S]*gh pr merge/)
})

test('#192 SC1/SC4 local-review-check 读取走 PraiseWatch，makecindy/cindy 回退个人并只留 1 行 personal_fallback', async () => {
  const seen = []
  const getToken = (owner, opts) => {
    if (owner === 'makecindy') {
      const err = new Error(`没有 owner ${owner} 的安装`)
      err.code = 'MISSING_INSTALLATION'
      throw err
    }
    return `${opts.app}-${owner}-token`
  }
  const exec = (bin, args, opts) => {
    seen.push({ bin, args, env: opts.env })
    const apiPath = args[3]
    if (apiPath.includes('/pulls/')) return JSON.stringify({ head: { sha: HEAD } })
    if (apiPath.includes('/check-runs')) return JSON.stringify({ check_runs: [run()] })
    if (apiPath.includes('/events')) return JSON.stringify([[]])
    throw new Error(`unexpected ${apiPath}`)
  }
  const get = createGhGet({ exec, env: { PATH: process.env.PATH, GH_TOKEN: 'personal', GITHUB_TOKEN: 'personal2' }, getToken })

  const praiseRes = await main(['read', '--repo', 'PraiseZhu/ai-workspace', '--pr', '12'], { get })
  const xindongRes = await main(['read', '--repo', 'xindong/mivo-canvas-plugin', '--pr', '34'], { get })
  assert.equal(praiseRes.tier, 'single')
  assert.equal(xindongRes.tier, 'single')
  assert.equal(seen.length, 6)
  for (const call of seen.slice(0, 3)) {
    assert.equal(call.env.GH_APP, 'PraiseWatch')
    assert.equal(call.env.GH_TOKEN, 'PraiseWatch-PraiseZhu-token')
    assert.equal(call.env.GITHUB_TOKEN, undefined)
  }
  for (const call of seen.slice(3, 6)) {
    assert.equal(call.env.GH_APP, 'PraiseWatch')
    assert.equal(call.env.GH_TOKEN, 'PraiseWatch-xindong-token')
  }

  let stderrText = ''
  const origWrite = process.stderr.write
  process.stderr.write = (chunk) => { stderrText += String(chunk); return true }
  try {
    const cindyRes = await main(['read', '--repo', 'makecindy/cindy', '--pr', '9'], { get })
    assert.equal(cindyRes.tier, 'single')
  } finally {
    process.stderr.write = origWrite
  }
  assert.equal(seen.length, 9)
  for (const call of seen.slice(6, 9)) {
    assert.equal(call.env.GH_TOKEN, undefined)
    assert.equal(call.env.GH_APP, undefined)
    assert.equal(call.env.GITHUB_TOKEN, undefined)
  }
  const fallbackLines = stderrText.trim().split('\n').filter((line) => line.includes('personal_fallback'))
  assert.deepEqual(fallbackLines, ['personal_fallback: makecindy'])
})
