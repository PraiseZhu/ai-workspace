import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { execFileSync, spawnSync } from 'node:child_process'
import { generateKeyPairSync, verify } from 'node:crypto'
import { mkdirSync, rmSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { main as makePackets, reviewBinding } from './review-packets.mjs'
import { verifyRoutedCandidate } from './local-review-check-source.mjs'
import { createGhGet, main } from './local-review-check.mjs'

const HEAD = 'a'.repeat(40)
const OTHER_HEAD = 'b'.repeat(40)
const APP_ID = 5356740
const REPO = 'PraiseZhu/ai-workspace'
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
const PC_DEVICE_ID = 'd'.repeat(64)
writeFileSync(testLvPath, JSON.stringify({
  secret_names: { github_app_prefix_praisewatch: 'TEST_WATCH' },
}))
process.env.AI_WORKSPACE_LOCAL_VALUES = testLvPath

const testKeys = generateKeyPairSync('rsa', { modulusLength: 2048 })
const env = {
  AI_WORKSPACE_LOCAL_VALUES: testLvPath,
  TEST_WATCH_APP_ID: String(APP_ID),
  TEST_WATCH_APP_KEY: testKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }),
}
const PASS = { review: { model: 'reviewer-model', conclusion: 'success' }, findings: { P0: 0, P1: 0, P2: 0 } }
const E2E = { conclusion: 'success', commands: [{ command: 'node --test', exitCode: 0 }] }

function fakeGithub({ repo = REPO, head, checks = [run()], heads = [HEAD, HEAD], patchStatus = 200, pullBody = '', issue = null, comments = [], files = [{ filename: 'src/app.mjs', additions: 5, deletions: 1, changes: 6 }], changedFiles = undefined, filesHandler = null } = {}) {
  const repoPath = '/repos/' + repo
  const pullPath = repoPath + '/pulls/42'
  let headReads = 0
  const writes = []
  return {
    writes,
    fetcher(url, options) {
      const parsedUrl = new URL(url)
      const { pathname, origin } = parsedUrl
      assert.equal(origin, 'https://api.github.com')
      assert.equal(options.redirect, 'error')
      const auth = options.headers.Authorization
      const { method } = options
      const body = options.body === undefined ? undefined : JSON.parse(options.body)
      if (pathname === `${repoPath}/installation` || pathname === '/app/installations/20/access_tokens') {
        const [header, payload, signature] = auth.slice('Bearer '.length).split('.')
        assert.equal(JSON.parse(Buffer.from(payload, 'base64url')).iss, APP_ID)
        assert.ok(verify('RSA-SHA256', Buffer.from(`${header}.${payload}`), testKeys.publicKey, Buffer.from(signature, 'base64url')))
        if (pathname.endsWith('/installation')) {
          assert.equal(method, 'GET')
          return Response.json({ id: 20 })
        }
        assert.equal(method, 'POST')
        assert.deepEqual(body, { repositories: [repo.split('/')[1]], permissions: { checks: 'write', issues: 'read', pull_requests: 'read' } })
        return Response.json({ token: 'fixture-installation-token' }, { status: 201 })
      }
      assert.equal(auth, 'Bearer fixture-installation-token')
      if (pathname === '/graphql') {
        assert.equal(method, 'POST')
        assert.match(body.query, /baseRef \{ name target \{ oid/)
        assert.match(body.query, /pullRequest\(number:42\)/)
        return Response.json({ data: { repository: { pullRequest: {
          headRefOid: heads[headReads++], baseRefOid: 'd'.repeat(40),
          baseRefName: 'main', baseRef: { name: 'main', target: { oid: OTHER_HEAD } },
          body: pullBody, changedFiles,
        } } } })
      }
      if (pathname === `${pullPath}/files`) {
        assert.equal(method, 'GET')
        const page = Number(parsedUrl.searchParams.get('page') || 1)
        return Response.json(filesHandler ? filesHandler(page) : files)
      }
      if (pathname === `${repoPath}/issues/393`) {
        assert.equal(method, 'GET')
        return Response.json({ title: issue?.title ?? '普通任务', body: issue?.body ?? '' })
      }
      if (pathname === `${repoPath}/issues/393/comments`) {
        assert.equal(method, 'GET')
        return Response.json(comments)
      }
      if (pathname === repoPath + '/commits/' + head + '/check-runs' && method === 'GET') return Response.json({ check_runs: checks })
      assert.equal(method, 'PATCH')
      assert.equal(headReads, 2)
      writes.push({ pathname, body })
      return Response.json({}, { status: patchStatus })
    },
  }
}

function fixture(t, {
  completions = [], actorPhase,
  digestTool = { toolName: 'mcp__cindy_helper__call_tool' },
  repo = REPO, authorId = 'author', remoteId = 'remote', packetReports,
  exit = 0, grayExit = 0, remote = false, mutate = '', legacyCopy = false, report = 'single', verifyCounterexample = 'red_then_green',
  reviewerDispatch = { role: 'reviewer', label: 'rev-42', model_group: 'praise-review-agy', initial_task: '审查' },
  testerDispatch = { role: 'tester', label: 'e2e-42', model_group: 'praise-e2e', initial_task: '测试' },
  batchDispatch = null,
  extraAuthors = [], previousAuthor, authorRoute, authorTitle = '#42-fixture', afterDigest = null, actualReview = {}, actualTest = {}, actualAuthor = {}, assertion = 'assert {"case":"empty input","expected":"400","actual":"400"}',
  reviewerPmr = null,
  testerPmr = null,
  reviewerExecDevice = null,
  testerExecDevice = null,
  reviewerLabel = 'rev-42',
  testerLabel = 'e2e-42',
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'check-write-'))
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim()
  git('init', '-q')
  mkdirSync(join(dir, 'scripts/e2e'), { recursive: true })
  writeFileSync(join(dir, 'scripts/e2e/workbench-graybox.mjs'), `
    import { execFileSync } from 'node:child_process'
    if (process.platform === 'darwin') execFileSync('claude', ['doctor'])
    console.log(JSON.stringify({ok:true,summary:{pass:1, fail:0}}))
    process.exitCode = ${grayExit}
  `)
  git('add', 'scripts')
  git('-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture')
  const head = git('rev-parse', 'HEAD')
  const verifyScript = join(dir, 'verify-pr.mjs')
  writeFileSync(verifyScript, `
    import { execFileSync } from 'node:child_process'
    const arg = k => process.argv[process.argv.indexOf('--' + k) + 1]
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding:'utf8' }).trim()
    const counterexample = '${verifyCounterexample}'
    const isError = counterexample === 'error'
    if (head !== arg('head') || execFileSync('git', ['status','--porcelain']).length || process.env.TEST_WATCH_APP_KEY || (counterexample === 'not_red' && !process.argv.includes('--regression'))) process.exit(9)
    console.log(JSON.stringify({ok:!isError,repo:arg('repo'),pr:Number(arg('pr')),head,base:arg('base'),
      has_card:true,items:[{ok:true,mode:'local',exit_code:0}],counterexample:{status:counterexample,detail:'模拟反证环境超时'}}))
    process.exitCode = isError ? 2 : ${exit}
  `)
  // 同一应用目录内可能存在未初始化的空库。
  writeFileSync(join(dir, 'cindy-empty.db'), '')
  const file = join(dir, 'cindy-test.db')
  const db = new DatabaseSync(file)
  db.exec(`CREATE TABLE orca_workers(id,team_id,role,label,status,session_id,remote_session_id,execution_device_id,created_at);
    CREATE TABLE orca_teams(id,lead_session_id);
    CREATE TABLE sessions(id);
    CREATE TABLE messages(session_id,role,content,agent_meta,created_at,rewind_at${batchDispatch ? ',tool_use_id' : ''});
    INSERT INTO sessions VALUES ('lead'),('review'),('test');
    INSERT INTO orca_teams VALUES (1,'lead');`)
  db.prepare("INSERT INTO orca_workers VALUES ('r',1,'reviewer',?,'done','review',NULL,?,1)").run(reviewerLabel, reviewerExecDevice)
  db.prepare("INSERT INTO orca_workers VALUES ('t',1,'tester',?,'done','test',NULL,?,1)").run(testerLabel, testerExecDevice)
  if (batchDispatch) {
    db.prepare("INSERT INTO messages VALUES ('lead','tool_use',?,NULL,1,NULL,'tu-batch')").run(JSON.stringify({
      toolName: 'mcp__cindy_orca__create_workers',
      input: { workers: batchDispatch.workers },
    }))
    if (batchDispatch.result !== undefined) {
      db.prepare("INSERT INTO messages VALUES ('lead','tool_result',?,NULL,2,NULL,'tu-batch')").run(
        typeof batchDispatch.result === 'string' ? batchDispatch.result : JSON.stringify(batchDispatch.result),
      )
    }
  } else {
    if (reviewerDispatch) {
      db.prepare("INSERT INTO messages VALUES ('lead','tool_use',?,NULL,1,NULL)").run(JSON.stringify({
        toolName: 'mcp__cindy_orca__create_worker',
        input: reviewerDispatch,
      }))
    }
    if (testerDispatch) {
      db.prepare("INSERT INTO messages VALUES ('lead','tool_use',?,NULL,1,NULL)").run(JSON.stringify({
        toolName: 'mcp__cindy_orca__create_worker',
        input: testerDispatch,
      }))
    }
  }
  const insertMsg = (sid, role, content, meta) => {
    if (batchDispatch || completions.length) {
      db.prepare('INSERT INTO messages VALUES (?,?,?,?,1,NULL,NULL)').run(sid, role, content, meta)
    } else {
      db.prepare('INSERT INTO messages VALUES (?,?,?,?,1,NULL)').run(sid, role, content, meta)
    }
  }
  const authorDigest = JSON.stringify({
    ok: true, session_id: authorId, current_route: authorRoute ?? { harness: 'codex', model: 'gpt-6.3-astra' },
  })
  const reports = packetReports?.(head, authorDigest)
  const binding = 'review-binding ' + reviewBinding(repo, 42, head, authorDigest)
  if (completions.length) {
    if (!batchDispatch) db.exec('ALTER TABLE messages ADD COLUMN tool_use_id')
    const add = db.prepare('INSERT INTO messages VALUES (?,?,?,NULL,1,?,?)')
    for (const [index, { toolName = 'mcp:orca_worker_bridge:send_to_lead', outcome = 'done',
      result = { ok: true }, session = 'review', rewind = null }] of completions.entries()) {
      const id = 'completion-' + index
      add.run(session, 'tool_use', JSON.stringify({ toolName, input: { outcome } }), null, id)
      if (result !== null) add.run(session, 'tool_result', JSON.stringify(result), rewind, id)
    }
  }
  insertMsg(
    'test',
    'assistant',
    reports?.tester ?? `${binding}\n${assertion}\nlocal-review tester ${head} success P0=0 P1=0 P2=0`,
    testerPmr ? JSON.stringify({ pluginModelRoute: testerPmr }) : null,
  )
  const receipt = reports?.reviewer ?? binding + '\nlocal-review reviewer ' + head + ' success P0=0 P1=0 P2=0'
  const reviewReport = report === 'long' ? '完整报告\n结论如下\n' + receipt : report === 'trailing' ? receipt + '\n结论后多出的文字' : report === 'summary' ? '宿主摘要，未保留结论' : receipt
  const bridgeHeader = report === 'abnormal' ? '[review: worker 异常终止]\n\n' : '[review: worker 已完成，系统自动回传结果]\n\n'
  if (remote) {
    db.exec("UPDATE orca_workers SET remote_session_id='remote' WHERE id='r'; DELETE FROM sessions WHERE id='review'")
    insertMsg('lead', 'user', '', JSON.stringify({
      origin: { kind: 'orca', autoBridge: true, senderSessionId: 'review', displayText: bridgeHeader + reviewReport },
    }))
  } else {
    insertMsg(
      'review',
      'assistant',
      reviewReport,
      reviewerPmr ? JSON.stringify({ pluginModelRoute: reviewerPmr }) : null,
    )
  }
  if (mutate) db.exec(mutate)
  if (!batchDispatch && !completions.length) db.exec('ALTER TABLE messages ADD COLUMN tool_use_id')
  db.exec("ALTER TABLE sessions ADD COLUMN agent_kind DEFAULT 'cc'; ALTER TABLE sessions ADD COLUMN model DEFAULT 'claude-opus-5-5'")
  db.exec("INSERT INTO sessions(id) VALUES ('author')")
  const routes = JSON.parse(readFileSync(new URL('../../../sync/model-groups.routes.json', import.meta.url))).routes
  const digest = (session_id, group, changes, callId = session_id) => {
    const first = routes.find(r => r.id === group).candidates[0]
    const current_route = { harness: first.agentKind, provider_id: first.providerId, model: first.model,
      effort: first.effort, model_group: { id: group }, ...changes }
    db.prepare('UPDATE sessions SET agent_kind=?, model=? WHERE id=?').run(current_route.harness, current_route.model, session_id)
    const add = db.prepare("INSERT INTO messages VALUES ('lead',?,?,NULL,200,NULL,?)")
    add.run('tool_use', JSON.stringify({ ...digestTool,
      input: { name: 'get_task_digest', args: { session_id } } }), callId)
    add.run('tool_result', JSON.stringify({ ok: true, session_id, current_route, phase: session_id === authorId ? 'running' : actorPhase, title: session_id === authorId ? authorTitle : 'worker', pr_status: 'PR ' + repo.split('/')[1] + '#42 draft' }), callId)
  }
  if (previousAuthor) digest(authorId, 'praise-write-ui', previousAuthor, 'previous')
  digest(authorId, 'praise-write-logic', actualAuthor)
  for (const { session_id, current_route, observed } of extraAuthors) {
    if (session_id === authorId) continue
    digest(session_id, 'praise-write-ui', observed ?? current_route)
  }
  digest(remote ? remoteId : 'review', reviewerDispatch?.model_group ?? 'praise-review-agy', actualReview)
  digest('test', testerDispatch?.initial_task?.includes('praise-handtest') ? 'praise-handtest' : 'praise-e2e', actualTest)
  // 回执新鲜度按消息行号判断。旧引擎的请求和结果都早于审测报告。
  if (previousAuthor) db.exec(`
    UPDATE messages SET rowid=rowid+100;
    UPDATE messages SET rowid=CASE role WHEN 'tool_use' THEN 1 ELSE 2 END, created_at=0
      WHERE tool_use_id='previous';
  `)
  if (afterDigest) db.exec(afterDigest)
  db.close()
  const before = readFileSync(file)
  const copy = join(dir, 'cindy-copy.db')
  writeFileSync(copy, before)
  if (legacyCopy) {
    const legacy = new DatabaseSync(copy)
    legacy.exec('ALTER TABLE orca_workers DROP COLUMN remote_session_id; DELETE FROM orca_workers')
    legacy.close()
  }
  const trees = git('worktree', 'list', '--porcelain')
  t.after(() => {
    assert.deepEqual(readFileSync(file), before)
    assert.equal(git('worktree', 'list', '--porcelain'), trees)
  })
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return { head, options: { env, repoDir: dir, dbDirs: [dir], verifyScript } }
}

function writer(t, settings = {}) {
  const { head, options } = fixture(t, settings)
  const { tier = 'single', checks = [run({ external_id: 'tier=' + tier })], heads, patchStatus } = settings
  const ackComments = settings.ceAck ? [{ user: { login: 'PraiseZhu' }, html_url: 'https://github.com/PraiseZhu/ai-workspace/issues/393#issuecomment-1', body: `批准执行卡住 PraiseZhu/ai-workspace#393\n\n<!-- approve-exec:event v1 ${JSON.stringify({ id: settings.ceAck, type: 'blocked', ref: 'PraiseZhu/ai-workspace#393', pr: 42, head, note: '反证环境超时，lead 判定等待重跑' })} -->` }] : (settings.comments ?? [])
  const api = fakeGithub({
    repo: settings.repo,
    checks: checks.map(c => ({ ...c, head_sha: head })),
    heads: heads?.map(h => h === HEAD ? head : h) ?? [head, head],
    patchStatus,
    head,
    pullBody: settings.pullBody ?? '',
    issue: settings.issue,
    comments: ackComments,
    ...(settings.files ? { files: settings.files } : {}),
    ...(settings.changedFiles !== undefined ? { changedFiles: settings.changedFiles } : {}),
    ...(settings.filesHandler ? { filesHandler: settings.filesHandler } : {}),
  })
  const args = ['write', '--repo', settings.repo ?? REPO, '--pr', '42', '--head', head, '--tier', tier, '--reviewer', 'r']
  args.push('--author-digest', JSON.stringify({ ok: true, session_id: settings.authorId ?? 'author',
    current_route: settings.authorRoute ?? { harness: 'codex', model: 'gpt-6.3-astra' } }),
  '--reviewer-digest', JSON.stringify({ ok: true, session_id: settings.remote ? settings.remoteId ?? 'remote' : 'review',
    current_route: settings.route ?? { harness: 'acp', model: 'gemini-4-neon' } }))
  for (const { session_id, current_route } of settings.extraAuthors ?? []) {
    args.push('--author-digest', JSON.stringify({ ok: true, session_id, current_route }))
  }
  if (tier === 'full' && settings.omitTester !== true) args.push('--tester', 't')
  if (settings.upstream) args.push('--upstream', settings.upstream)
  if (settings.ceAck) args.push('--ce-ack', settings.ceAck)
  if (settings.overrideQuote !== undefined) args.push('--user-override-quote', settings.overrideQuote)
  if (settings.overrideAt !== undefined) args.push('--user-override-at', settings.overrideAt)
  if (settings.overrideRole !== undefined) args.push('--user-override-role', settings.overrideRole)
  return { ...api, head, invoke: (fetcher = api.fetcher) => main(args, { ...options, fetcher, readEvidence: () => JSON.stringify({ ...PASS, e2e: E2E }) }) }
}

test('write 跑检后复查遇到瞬态错误会重试，所有请求关闭连接且只写回一次', async t => {
  for (const fault of ['UND_ERR_SOCKET', 'ECONNRESET', 'ETIMEDOUT', 502, 503, 504]) {
    const api = writer(t)
    const connections = []
    let reads = 0
    const result = await api.invoke((url, options) => {
      connections.push(new Headers(options.headers).get('connection'))
      if (new URL(url).pathname.endsWith('/check-runs') && ++reads === 2) {
        if (typeof fault === 'number') return new Response(null, { status: fault })
        throw new TypeError('fetch failed', { cause: { code: fault } })
      }
      return api.fetcher(url, options)
    })
    assert.equal(result.conclusion, 'success')
    assert.equal(reads, 3)
    assert.ok(connections.every(value => value === 'close'))
    assert.equal(api.writes.length, 1)
  }
})

test('write 只更新最新检查，同机与远端自动桥接均核实提交且清理检出', async t => {
  for (const remote of [false, true]) {
    const api = writer(t, { remote, checks: [run(), run({ id: 91 })] })
    assert.equal((await api.invoke()).conclusion, 'success')
    assert.equal(api.writes.length, 1)
    assert.equal(api.writes[0].pathname, REPO_PATH + '/check-runs/91')
    assert.equal(api.writes[0].body.external_id, 'tier=single')
    assert.match(api.writes[0].body.output.summary, /verify-pr.mjs → exit 0/)
  }
})

test('Worker 完整报告后末行结论通过，结论后再有文字拒绝', async t => {
  for (const remote of [false, true]) {
    const good = writer(t, { remote, report: 'long', actualReview: {
      source_kind: 'device', provider_device_id: 'fixture', model_group: null,
    } })
    assert.equal((await good.invoke()).conclusion, 'success')
    const bad = writer(t, { remote, report: 'trailing' })
    await assert.rejects(bad.invoke(), /reviewer/)
    assert.deepEqual(bad.writes, [])
  }
})

test('远端自动桥接只剩摘要且丢失末行结论时拒绝写回', async t => {
  const api = writer(t, { remote: true, report: 'summary' })
  await assert.rejects(api.invoke(), /reviewer/)
  assert.deepEqual(api.writes, [])
})

test('远端自动桥接异常终止头即使带结论也拒绝写回', async t => {
  const api = writer(t, { remote: true, report: 'abnormal' })
  await assert.rejects(api.invoke(), /异常终止/)
  assert.deepEqual(api.writes, [])
})

test('#552 缺列旧库不影响新库登记，只有旧库且无记录时拒绝', async t => {
  const mixed = writer(t, { legacyCopy: true })
  assert.equal((await mixed.invoke()).conclusion, 'success')
  assert.equal(mixed.writes.length, 1)

  const legacy = writer(t, { mutate: 'ALTER TABLE orca_workers DROP COLUMN remote_session_id; DELETE FROM orca_workers' })
  await assert.rejects(legacy.invoke(), /未找到 reviewer 的独立完成记录/)
  assert.deepEqual(legacy.writes, [])
})

test('#552 旧库有本地记录时仍核验完成状态', async t => {
  const api = writer(t, { mutate: "ALTER TABLE orca_workers DROP COLUMN remote_session_id; UPDATE orca_workers SET status='running'" })
  await assert.rejects(api.invoke(), /尚未完成/)
  assert.deepEqual(api.writes, [])
})

test('#552 缺列旧库与未完成的新库记录共存时拒绝登记', async t => {
  const api = writer(t, { legacyCopy: true, mutate: "UPDATE orca_workers SET status='running'" })
  await assert.rejects(api.invoke(), /尚未完成/)
  assert.deepEqual(api.writes, [])
})

test('write 拒绝无记录、自审、旧提交、未完成、错误角色、未消除问题及错误桥接', async t => {
  for (const mutate of [
    'DELETE FROM orca_workers',
    "UPDATE orca_workers SET session_id='lead'",
    "UPDATE orca_workers SET status='running'",
    "UPDATE orca_workers SET role='tester'",
    "UPDATE messages SET content='local-review reviewer deadbee success P0=0 P1=0 P2=0'",
    ...['P0','P1','P2'].map(p => `UPDATE messages SET content=replace(content,'${p}=0','${p}=1')`),
    "INSERT INTO messages VALUES ('review','assistant','failure',NULL,2,NULL)",
  ]) {
    const api = writer(t, { mutate })
    await assert.rejects(api.invoke(), /reviewer/)
    assert.deepEqual(api.writes, [])
  }
  for (const mutate of [
    "UPDATE messages SET agent_meta=replace(agent_meta,'\"review\"','\"other\"')",
    "INSERT INTO messages VALUES ('review','assistant','failure',NULL,2,NULL)",
  ]) {
    const api = writer(t, { remote: true, mutate })
    await assert.rejects(api.invoke(), /reviewer|子会话/)
    assert.deepEqual(api.writes, [])
  }
})

test('回归标记由任务 issue 判定并自动传给 verify-pr，普通 not_red 仍拒绝', async t => {
  const issue = { title: '回归任务（回归）', body: '## 验收标准\n- [ ] SC1 复现问题（回归）。验证：unit' }
  const allowed = writer(t, { verifyCounterexample: 'not_red', pullBody: '任务 issue：PraiseZhu/ai-workspace#393', issue })
  assert.equal((await allowed.invoke()).conclusion, 'success')
  assert.match(allowed.writes[0].body.output.summary, /回归豁免/)
  const blocked = writer(t, { verifyCounterexample: 'not_red' })
  await assert.rejects(blocked.invoke(), /verify-pr/)
  assert.deepEqual(blocked.writes, [])
})

test('反证 error 需要匹配当前 head 的 ce-ack 事件才能写回', async t => {
  const pullBody = '任务 issue：PraiseZhu/ai-workspace#393'
  const issue = { title: '普通任务', body: '## 验收标准\n- [ ] SC1 复现。验证：unit' }
  const blocked = writer(t, { verifyCounterexample: 'error', pullBody, issue })
  await assert.rejects(blocked.invoke(), /反证执行出错.*--ce-ack/)
  assert.deepEqual(blocked.writes, [])
  const allowed = writer(t, { verifyCounterexample: 'error', pullBody, issue, ceAck: '0123456789abcdef' })
  const result = await allowed.invoke()
  assert.equal(result.conclusion, 'success')
  assert.match(allowed.writes[0].body.output.summary, /事件 https:\/\/github.com\/PraiseZhu\/ai-workspace\/issues\/393#issuecomment-1/)
})

function prepareGrayboxTools(t) {
  if (process.platform === 'darwin') {
    const bin = mkdtempSync(join(tmpdir(), 'graybox-tools-'))
    const previous = process.env.PATH
    t.after(() => { process.env.PATH = previous; rmSync(bin, { recursive: true, force: true }) })
    writeFileSync(join(bin, 'security'), '#!/bin/sh\nexit 9\n', { mode: 0o700 })
    writeFileSync(join(bin, 'claude'), `#!/bin/sh
echo 'add-generic-password -U -a "fixture" -s "Claude Code-doctor-probe" -X "70726f6265"' | security -i
`, { mode: 0o700 })
    process.env.PATH = `${bin}:${previous}`
  }
}

test('full 要独立 tester 和真实灰盒退出码，忽略旧口供', async t => {
  prepareGrayboxTools(t)
  const tester = writer(t, { tier: 'full', mutate: "UPDATE orca_workers SET status='idle' WHERE id='t'",
    completions: [{ session: 'test' }], actorPhase: 'finished' })
  assert.equal((await tester.invoke()).conclusion, 'success')
  const good = writer(t, { tier: 'full' })
  assert.equal((await good.invoke()).conclusion, 'success')
  assert.match(good.writes[0].body.output.summary, /workbench-graybox.mjs → exit 0/)
  for (const settings of [{ exit: 7 }, { grayExit: 3 }, { mutate: "DELETE FROM orca_workers WHERE id='t'" }]) {
    const api = writer(t, { tier: 'full', ...settings })
    await assert.rejects(api.invoke(), /exit [73]|tester/)
    assert.deepEqual(api.writes, [])
  }
})

test('write rejects a moved head at either check, missing run, retier and PATCH refusal', async t => {
  for (const heads of [[OTHER_HEAD], [HEAD, OTHER_HEAD]]) {
    const api = writer(t, { heads })
    await assert.rejects(api.invoke(), error => error.message.includes(api.head) && error.message.includes(OTHER_HEAD))
    assert.deepEqual(api.writes, [])
  }
  for (const checks of [[], [run(), run({ id: 91, external_id: 'tier=full' })]]) {
    const api = writer(t, { checks })
    await assert.rejects(api.invoke(), /当前检查档位/)
    assert.deepEqual(api.writes, [])
  }
  const api = writer(t, { patchStatus: 403 })
  await assert.rejects(api.invoke(), /PATCH .* 返回 HTTP 403/)
  assert.equal(api.writes.length, 1)
})

test('CLI 4xx 立即失败，瞬态错误最多三次，失败保留原因并退出 2', () => {
  const script = fileURLToPath(new URL('./local-review-check.mjs', import.meta.url))
  const mock = `globalThis.fetch = async () => {
    console.error('attempt')
    const fault = process.env.FAULT
    if (Number(fault)) return new Response(null, { status: Number(fault) })
    throw new TypeError('fetch failed', { cause: { code: fault } })
  }`
  for (const fault of [401, 403, 404, 422, 503, 'UND_ERR_SOCKET']) {
    const child = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(mock), script, ...writeArgs()], {
      env: { ...env, FAULT: String(fault) }, encoding: 'utf8', timeout: 10_000,
    })
    assert.equal(child.status, 2)
    assert.match(child.stderr, /^下一步：gh pr view \d+ --repo [\w./-]+ --json headRefOid,statusCheckRollup$/m)
    assert.equal(child.stdout, '')
    assert.equal(child.stderr.match(/^attempt$/gm)?.length, fault < 500 ? 1 : 3)
    assert.match(child.stderr, new RegExp(typeof fault === 'number' ? 'HTTP ' + fault : fault))
  }
})

test('write PATCH 遇到断连重试相同内容，HTTP 503 不重试', async t => {
  const api = writer(t)
  const bodies = []
  await api.invoke((url, options) => {
    if (options.method === 'PATCH') {
      bodies.push(options.body)
      if (bodies.length === 1) throw Object.assign(new Error(), { code: 'ECONNRESET' })
    }
    return api.fetcher(url, options)
  })
  assert.equal(bodies.length, 2)
  assert.equal(bodies[0], bodies[1])
  const unavailable = writer(t, { patchStatus: 503 })
  await assert.rejects(unavailable.invoke(), /PATCH .* 返回 HTTP 503/)
  assert.equal(unavailable.writes.length, 1)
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
    assert.match(child.stderr, /^下一步：gh pr view \d+ --repo [\w./-]+ --json headRefOid,statusCheckRollup$/m)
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
    if (apiPath === 'graphql') return JSON.stringify({ data: { repository: { pullRequest: { headRefOid: HEAD } } } })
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

test('#421: invalid local review arguments give a safe lookup command', () => {
  const script = fileURLToPath(new URL('./local-review-check.mjs', import.meta.url))
  const child = spawnSync(process.execPath, [script, 'read', '--repo', 'invalid'], { encoding: 'utf8' })
  assert.equal(child.status, 2)
  assert.match(child.stderr, /^下一步：gh pr list --json number,headRefOid$/m)
})

test('登记前拦下同模型、同 harness 和缺型号的回执，不写检查', async t => {
  for (const [route, error] of [
    [{ harness: 'pi', model: 'gpt-6.3-astra' }, /model 相同.*Antigravity/],
    [{ harness: 'codex', model: 'gpt-5' }, /harness 相同.*Antigravity/],
    [{ harness: 'acp' }, /get_task_digest/],
  ]) {
    const api = writer(t, { route })
    await assert.rejects(api.invoke(), error)
    assert.equal(api.writes.length, 0)
  }
})

test('#523 SC1：审查员或测试员直接写死型号或缺少宿主派工记录时拒绝并指明规定路由；按路由派的能登记', async t => {
  // 审查员直接写死 Neon → 拒绝，提示应传 praise-review-agy
  const badRev = writer(t, {
    reviewerDispatch: { role: 'reviewer', label: 'rev-42', agent: 'acp', model: 'gemini-4-neon', initial_task: '直接写 Neon' },
  })
  await assert.rejects(badRev.invoke(), /审查员未走智能路由.*praise-review-agy/)
  assert.equal(badRev.writes.length, 0)

  // 查不到宿主派工记录 → 按没走路由处理，拒绝
  const missingRec = writer(t, { reviewerDispatch: null, reviewerPmr: null })
  await assert.rejects(missingRec.invoke(), /未找到审查员的宿主派工记录.*praise-review-agy/)
  assert.equal(missingRec.writes.length, 0)

  // 测试员直接写死 DeepSeek → 拒绝，提示应传 praise-e2e 或 praise-handtest
  const badTest = writer(t, {
    tier: 'full',
    testerDispatch: { role: 'tester', label: 'e2e-42', agent: 'pi', model: 'deepseek/deepseek-flash:discount', initial_task: '直接写 DeepSeek' },
  })
  await assert.rejects(badTest.invoke(), /测试员未走智能路由.*praise-e2e 或 praise-handtest/)
  assert.equal(badTest.writes.length, 0)

  // 按规定路由派出 → 登记成功并把路由写入检查摘要
  const good = writer(t)
  assert.equal((await good.invoke()).conclusion, 'success')
  assert.match(good.writes[0].body.output.summary, /审查路由：praise-review-agy/)
})

test('#523 SC2：走了路由但传错档或未避开同框架被拒绝；同侧升档允许，实际降档拒绝', async t => {
  // 1) 高风险 PR 要求 praise-review-deep-agy，传了日常审 praise-review-agy → 拒绝
  const wrongTier = writer(t, {
    files: [{ filename: 'skills/pr-merge/scripts/local-review-check.mjs', additions: 10, deletions: 2, changes: 12 }],
    reviewerDispatch: { role: 'reviewer', label: 'rev-42', model_group: 'praise-review-agy', initial_task: '日常审' },
  })
  await assert.rejects(wrongTier.invoke(), /走了错误路由 praise-review-agy.*praise-review-deep-agy/)
  assert.equal(wrongTier.writes.length, 0)

  // 2) Codex 作者该避开同框架走 praise-review-agy，却传了 praise-review（即使回退到 Pi 使 assertIndependent 放行）→ 拒绝
  const wrongSide = writer(t, {
    route: { harness: 'pi', model: 'deepseek/deepseek-v4.1-flash' },
    reviewerDispatch: { role: 'reviewer', label: 'rev-42', model_group: 'praise-review', initial_task: '没避开同框架' },
  })
  await assert.rejects(wrongSide.invoke(), /走了错误路由 praise-review.*praise-review-agy/)
  assert.equal(wrongSide.writes.length, 0)

  // 3) 普通 PR 同侧升档到 praise-review-deep-agy → 允许登记
  const upgraded = writer(t, {
    reviewerDispatch: { role: 'reviewer', label: 'rev-42', model_group: 'praise-review-deep-agy', initial_task: '升档深审' },
  })
  assert.equal((await upgraded.invoke()).conclusion, 'success')

  // 4) 路由从 Neon 自动切换到已配置的 DeepSeek → 允许登记
  const autoSwitched = writer(t, {
    actualReview: { harness: 'pi', model: 'deepseek/deepseek-v4.1-flash', effort: 'max', provider_id: 'xd' },
    route: { harness: 'pi', model: 'deepseek/deepseek-v4.1-flash' },
    reviewerDispatch: { role: 'reviewer', label: 'rev-42', model_group: 'praise-review-agy', initial_task: '正常路由' },
    reviewerPmr: {
      pluginName: 'Review AGY',
      outcome: 'routed',
      source: 'model-group',
      modelName: 'DeepSeek V4.1 Flash · Pi',
      reason: 'gemini-4-neon → 当前来源暂不可用，发前自动切换',
    },
  })
  assert.equal((await autoSwitched.invoke()).conclusion, 'success')
})

function switchedAuthor() {
  const route = { harness: 'pi', model: 'deepseek/deepseek-v4.1-flash', effort: 'max', provider_id: 'xd' }
  const previousAuthor = { harness: 'acp', model: 'gemini-4-neon', provider_id: 'fixture', effort: 'xhigh' }
  const authorRoute = { harness: 'codex', model: 'gpt-6.3-astra', provider_id: 'fixture', effort: 'medium' }
  return { route, actualReview: route, authorRoute, actualAuthor: authorRoute, previousAuthor,
    reviewerDispatch: { role: 'reviewer', label: 'rev-42', initial_task: '审查',
      agent: route.harness, model: route.model, provider_id: route.provider_id, effort: route.effort },
    extraAuthors: [{ session_id: 'author', current_route: previousAuthor }] }
}

test('#1149 同会话旧作者查历史，当前作者查交卷后最新回执', async t => {
  const api = writer(t, switchedAuthor())
  assert.equal((await api.invoke()).conclusion, 'success')
  const summary = api.writes[0].body.output.summary
  assert.match(summary, /作者 #1.*最新回执/)
  assert.match(summary, /作者 #2.*历史回执.*0/)
})

test('#1149 只认宿主当前 PR 的成功记录，旧路由四项必须完全一致', async t => {
  const settings = switchedAuthor()
  for (const patch of [
    { previousAuthor: null },
    { afterDigest: "UPDATE messages SET content=replace(content,'#42','#420') WHERE tool_use_id='previous'" },
    { afterDigest: "UPDATE messages SET content=json_set(content,'$.ok',0) WHERE tool_use_id='previous' AND role='tool_result'" },
    ...Object.keys(settings.previousAuthor).map(key => ({
      previousAuthor: { ...settings.previousAuthor, [key]: 'other' },
    })),
  ]) {
    const api = writer(t, { ...settings, ...patch })
    await assert.rejects(api.invoke(), /宿主实际来源不符/)
    assert.deepEqual(api.writes, [])
  }
})

test('#1149 不得漏传当前作者或退回交卷前的旧回执', async t => {
  const settings = switchedAuthor()
  for (const [patch, reason] of [
    [{ actualAuthor: { ...settings.authorRoute, effort: 'high' } }, /缺少当前引擎/],
    [{ afterDigest: "DELETE FROM messages WHERE tool_use_id='author'" }, /宿主回执/],
    [{ afterDigest: "UPDATE messages SET rowid=CASE role WHEN 'tool_use' THEN 3 ELSE 4 END, created_at=0 WHERE tool_use_id='author'" }, /宿主回执/],
    [{ afterDigest: "UPDATE messages SET content='{}' WHERE tool_use_id='author' AND role='tool_result'" }, /宿主回执/],
  ]) {
    const api = writer(t, { ...settings, ...patch })
    await assert.rejects(api.invoke(), reason)
    assert.deepEqual(api.writes, [])
  }
})

test('#1149 最新宿主回执自带的换引擎记录可核对旧作者', async t => {
  const from = { harness: 'acp', model: 'gemini-4-neon', provider_id: 'fixture', provider_device_id: 'local' }
  const settings = { ...switchedAuthor(), previousAuthor: null,
    afterDigest: `UPDATE messages SET content=json_set(content,'$.last_route_change.from',json('${JSON.stringify(from)}'))
      WHERE tool_use_id='author' AND role='tool_result'` }
  const withRoute = current_route => writer(t, { ...settings, extraAuthors: [{ session_id: 'author', current_route }] })
  for (const supplied of [from, { ...from, effort: 'xhigh' }]) {
    const api = withRoute(supplied)
    assert.equal((await api.invoke()).conclusion, 'success')
    assert.match(api.writes[0].body.output.summary, /作者 #2.*换引擎记录.*未提供档位/)
  }
  for (const key of Object.keys(from)) {
    const api = withRoute({ ...from, [key]: 'other' })
    await assert.rejects(api.invoke(), /宿主实际来源不符|未走智能路由|真实模型/)
    assert.deepEqual(api.writes, [])
  }
})

test('#1149 独立性冲突点名同会话的旧作者', async t => {
  for (const [patch, reason] of [
    [{ harness: 'pi' }, /作者.*2.*harness 相同/],
    [{ model: 'deepseek/deepseek-v4.1-flash' }, /作者.*2.*model 相同/],
  ]) {
    const settings = switchedAuthor()
    Object.assign(settings.previousAuthor, patch)
    const api = writer(t, settings)
    await assert.rejects(api.invoke(), reason)
    assert.deepEqual(api.writes, [])
  }
})

test('#1139 主力与追加作者撞车时才认四项完全一致的直接兜底派工', async t => {
  const route = { harness: 'pi', model: 'deepseek/deepseek-v4.1-flash', effort: 'max', provider_id: 'xd' }
  const neon = { session_id: 'other', current_route: { harness: 'acp', model: 'gemini-4-neon' } }
  const reviewerDispatch = { role: 'reviewer', label: 'rev-42', initial_task: '审查',
    agent: route.harness, model: route.model, provider_id: route.provider_id, effort: route.effort }
  prepareGrayboxTools(t)
  const settings = { tier: 'full', route, actualReview: route, reviewerDispatch, extraAuthors: [neon] }
  const api = writer(t, settings)
  assert.equal((await api.invoke()).conclusion, 'success')
  assert.match(api.writes[0].body.output.summary,
    /路由兜底候选（主力与作者撞车）.*praise-review-agy.*pi.*xd.*deepseek\/deepseek-v4\.1-flash.*max/)
  for (const patch of [{ agent: 'acp' }, { model: 'unknown' }, { provider_id: 'other' }, { effort: 'high' }, { effort: undefined }]) {
    const bad = writer(t, { ...settings, reviewerDispatch: { ...reviewerDispatch, ...patch } })
    await assert.rejects(bad.invoke(), /未走智能路由/)
    assert.deepEqual(bad.writes, [])
  }
  const available = writer(t, { ...settings, extraAuthors: [] })
  await assert.rejects(available.invoke(), /未走智能路由/)
  const forged = writer(t, { ...settings, extraAuthors: [{ ...neon, observed: { harness: 'codex', model: 'gpt-other' } }] })
  await assert.rejects(forged.invoke(), /与宿主实际来源不符/)
  const switched = writer(t, { ...settings, actualReview: { ...route, effort: 'high' } })
  await assert.rejects(switched.invoke(), /与宿主实际来源不符/)
})

test('#1139 对每位作者独立核对，指出冲突作者序号', async t => {
  for (const [current_route, error] of [
    [{ harness: 'codex', model: 'gemini-4-neon' }, /作者.*2.*model 相同/],
    [{ harness: 'acp', model: 'other' }, /作者.*2.*harness 相同/],
  ]) {
    const api = writer(t, { extraAuthors: [{ session_id: 'other', current_route }] })
    await assert.rejects(api.invoke(), error)
    assert.deepEqual(api.writes, [])
  }
})

test('#664 深审兜底能写回，同模型或同运行工具仍拒绝写回', async t => {
  const route = { harness: 'pi', model: 'deepseek/deepseek-v4.1-flash', effort: 'max', provider_id: 'xd' }
  const settings = { route, actualReview: route,
    reviewerDispatch: { role: 'reviewer', label: 'rev-42', model_group: 'praise-review-deep-agy', initial_task: '深审' } }
  assert.equal((await writer(t, settings).invoke()).conclusion, 'success')
  for (const [authorRoute, error] of [
    [{ harness: 'acp', model: route.model }, /model 相同/],
    [{ harness: 'pi', model: 'gpt-6.3-astra' }, /harness 相同/],
  ]) {
    const api = writer(t, { ...settings, authorRoute, actualAuthor: authorRoute })
    await assert.rejects(api.invoke(), error)
    assert.deepEqual(api.writes, [])
  }
})

test('#523 SC4：带用户原话和时间的点名例外能登记并写入摘要，缺任一项或时间无效被拒绝', async t => {
  const directRev = { role: 'reviewer', label: 'rev-42', agent: 'acp', model: 'gemini-4-carbon', initial_task: '用户点名 Carbon' }
  // 缺时间 → 拒绝
  const missingAt = writer(t, { reviewerDispatch: directRev, overrideQuote: '这次用 Carbon 审' })
  await assert.rejects(missingAt.invoke(), /缺一不可/)
  assert.equal(missingAt.writes.length, 0)

  // 缺原话 → 拒绝
  const missingQuote = writer(t, { reviewerDispatch: directRev, overrideAt: '2026-12-23T10:30:00+08:00' })
  await assert.rejects(missingQuote.invoke(), /缺一不可/)
  assert.equal(missingQuote.writes.length, 0)

  // 时间格式非法 → 拒绝
  const badAt = writer(t, { reviewerDispatch: directRev, overrideQuote: '这次用 Carbon 审', overrideAt: '刚刚' })
  await assert.rejects(badAt.invoke(), /合法的日期时间/)
  assert.equal(badAt.writes.length, 0)

  // 同时带用户原话和时间 → 登记成功并把原话与时间写进证据摘要
  const mismatch = writer(t, {
    reviewerDispatch: directRev, overrideQuote: '这次直接用 Carbon 审一下', overrideAt: '2026-12-23T10:30:00+08:00',
  })
  await assert.rejects(mismatch.invoke(), /点名派工不符/)
  assert.deepEqual(mismatch.writes, [])
  const ok = writer(t, {
    reviewerDispatch: { ...directRev, model: 'gemini-4-neon', initial_task: '用户点名 Neon' },
    actualReview: { model: 'gemini-4-neon', model_group: null },
    route: { harness: directRev.agent, model: 'gemini-4-neon' },
    overrideQuote: '这次直接用 Neon 审一下',
    overrideAt: '2026-12-23T10:30:00+08:00',
  })
  assert.equal((await ok.invoke()).conclusion, 'success')
  assert.match(ok.writes[0].body.output.summary, /用户点名例外（时间 2026-12-23T10:30:00\+08:00｜原话：这次直接用 Neon 审一下）/)
})

test('#523 SC8：跨电脑派工带固定一行且路由 id 正确时能登记；缺行、写错路由、本机派工或自然语言绕法均拒绝并给出应写原文', async t => {
  // 跨电脑派工且单独成行写明「跨机缺路由：PC 无 praise-handtest」（路由在规定路由内）→ 成功
  const allowed = writer(t, {
    tier: 'full',
    testerExecDevice: PC_DEVICE_ID,
    testerDispatch: {
      role: 'tester',
      label: 'e2e-42',
      execution_device_id: PC_DEVICE_ID,
      agent: 'claude-code',
      model: 'deepseek/deepseek-flash:discount',
      initial_task: '跨机缺路由：PC 无 praise-handtest\n执行 Windows 真机手测。',
    },
  })
  if (process.platform === 'darwin') {
    const bin = mkdtempSync(join(tmpdir(), 'graybox-sc8-'))
    const prev = process.env.PATH
    t.after(() => { process.env.PATH = prev; rmSync(bin, { recursive: true, force: true }) })
    writeFileSync(join(bin, 'security'), '#!/bin/sh\nexit 9\n', { mode: 0o700 })
    writeFileSync(join(bin, 'claude'), '#!/bin/sh\necho \'add-generic-password -U -a "fixture" -s "Claude Code-doctor-probe" -X "70726f6265"\' | security -i\n', { mode: 0o700 })
    process.env.PATH = `${bin}:${prev}`
  }
  assert.equal((await allowed.invoke()).conclusion, 'success')
  assert.match(allowed.writes[0].body.output.summary, /测试路由：跨机缺路由（PC 无 praise-handtest）/)

  // 真实宿主字段别名（task / message）与含空格的目标机显示名（如 M2 AIR）同样通过；审查员跨机固定行须精确匹配本次 review_route（不接受升档路由 id）
  const viaTaskField = writer(t, {
    tier: 'single',
    reviewerExecDevice: PC_DEVICE_ID,
    reviewerDispatch: {
      role: 'reviewer',
      label: 'rev-42',
      execution_device_id: PC_DEVICE_ID,
      agent: 'acp',
      model: 'gemini-4-neon',
      task: '跨机缺路由：M2 AIR 无 praise-review-agy\n审 PR',
    },
  })
  assert.equal((await viaTaskField.invoke()).conclusion, 'success')
  assert.match(viaTaskField.writes[0].body.output.summary, /审查路由：跨机缺路由（M2 AIR 无 praise-review-agy）/)

  const revWrongUpgrade = writer(t, {
    tier: 'single',
    reviewerExecDevice: PC_DEVICE_ID,
    reviewerDispatch: {
      role: 'reviewer',
      label: 'rev-42',
      execution_device_id: PC_DEVICE_ID,
      agent: 'acp',
      model: 'gemini-4-neon',
      message: '跨机缺路由：PC 无 praise-review-deep-agy\n审 PR',
    },
  })
  await assert.rejects(revWrongUpgrade.invoke(), /跨机缺路由：<目标机> 无 praise-review-agy/)
  assert.equal(revWrongUpgrade.writes.length, 0)

  // 缺固定行、写错路由 id、非单独成行、64 位设备号、自然语言绕法、或本机派工 → 一律拒绝
  for (const [desc, testerDispatch, testerExecDevice, expectMsg] of [
    ['派发说明没写固定行', { role: 'tester', label: 'e2e-42', execution_device_id: PC_DEVICE_ID, agent: 'claude-code', model: 'deepseek/deepseek-flash:discount', initial_task: '直接跑 Windows 测试' }, PC_DEVICE_ID, /跨机缺路由：<目标机> 无 praise-e2e 或 跨机缺路由：<目标机> 无 praise-handtest/],
    ['固定行路由 id 不在本次规定路由内', { role: 'tester', label: 'e2e-42', execution_device_id: PC_DEVICE_ID, agent: 'claude-code', model: 'deepseek/deepseek-flash:discount', initial_task: '跨机缺路由：PC 无 praise-review' }, PC_DEVICE_ID, /跨机缺路由：<目标机> 无 praise-e2e 或 跨机缺路由：<目标机> 无 praise-handtest/],
    ['本机派工即使写了固定行也拒绝', { role: 'tester', label: 'e2e-42', agent: 'claude-code', model: 'deepseek/deepseek-flash:discount', initial_task: '跨机缺路由：PC 无 praise-handtest' }, null, /本机派工不适用跨机缺路由例外/],
    ['非单独成行', { role: 'tester', label: 'e2e-42', execution_device_id: PC_DEVICE_ID, agent: 'claude-code', model: 'deepseek/deepseek-flash:discount', initial_task: '说明：跨机缺路由：PC 无 praise-handtest' }, PC_DEVICE_ID, /跨机缺路由：<目标机> 无 praise-handtest/],
    ['禁止写 64 位设备号', { role: 'tester', label: 'e2e-42', execution_device_id: PC_DEVICE_ID, agent: 'claude-code', model: 'deepseek/deepseek-flash:discount', initial_task: `跨机缺路由：${PC_DEVICE_ID} 无 praise-handtest` }, PC_DEVICE_ID, /跨机缺路由：<目标机> 无 praise-handtest/],
    ['自然语言绕法：只写做法词', { role: 'tester', label: 'e2e-42', execution_device_id: PC_DEVICE_ID, agent: 'claude-code', model: 'deepseek/deepseek-flash:discount', initial_task: '按 praise-handtest 路由显式传候选型号。' }, PC_DEVICE_ID, /跨机缺路由：<目标机> 无 praise-handtest/],
    ['自然语言绕法：无需 model_group', { role: 'tester', label: 'e2e-42', execution_device_id: PC_DEVICE_ID, agent: 'claude-code', model: 'deepseek/deepseek-flash:discount', initial_task: '直接传 deepseek-flash，无需 model_group' }, PC_DEVICE_ID, /跨机缺路由：<目标机> 无 praise-handtest/],
    ['自然语言绕法：没有 model_group', { role: 'tester', label: 'e2e-42', execution_device_id: PC_DEVICE_ID, agent: 'claude-code', model: 'deepseek/deepseek-flash:discount', initial_task: '直接传 deepseek-flash，没有 model_group' }, PC_DEVICE_ID, /跨机缺路由：<目标机> 无 praise-handtest/],
    ['自然语言绕法：无路由问题', { role: 'tester', label: 'e2e-42', execution_device_id: PC_DEVICE_ID, agent: 'claude-code', model: 'deepseek/deepseek-flash:discount', initial_task: '无路由问题，按 praise-handtest 传候选' }, PC_DEVICE_ID, /跨机缺路由：<目标机> 无 praise-handtest/],
  ]) {
    const bad = writer(t, { tier: 'full', testerDispatch, testerExecDevice })
    await assert.rejects(bad.invoke(), expectMsg, desc)
    assert.equal(bad.writes.length, 0, desc)
  }
})

// 真实场景（如 PR #535/#536）：宿主 orca_workers.role 已是 reviewer/tester（保留既有 worker.role !== role 校验），
// 但原始 tool_use 派工参数里的 role 写成中文或英文全称、标签大小写不同或后续改名，按回执编号仍能定位并登记。
test('#523 实测回归：宿主 worker.role 为 reviewer/tester、原始派工参数 role 为中文或英文全称且标签大小写或改名不同时，按回执编号精确定位仍能登记', async t => {
  if (process.platform === 'darwin') {
    const bin = mkdtempSync(join(tmpdir(), 'graybox-role-'))
    const prev = process.env.PATH
    t.after(() => { process.env.PATH = prev; rmSync(bin, { recursive: true, force: true }) })
    writeFileSync(join(bin, 'security'), '#!/bin/sh\nexit 9\n', { mode: 0o700 })
    writeFileSync(join(bin, 'claude'), '#!/bin/sh\necho \'add-generic-password -U -a "fixture" -s "Claude Code-doctor-probe" -X "70726f6265"\' | security -i\n', { mode: 0o700 })
    process.env.PATH = `${bin}:${prev}`
  }

  for (const [revRole, testRole] of [
    ['独立审查员', '端到端测试员'],
    ['PR Reviewer', 'E2E Tester'],
  ]) {
    const ok = writer(t, {
      tier: 'full',
      reviewerLabel: '511-neon-review',
      testerLabel: '511-e2e-renamed',
      batchDispatch: {
        workers: [
          { role: revRole, label: '511-Neon-review', model_group: 'praise-review-agy', initial_task: '审查' },
          { role: testRole, label: '511-e2e-orig', model_group: 'praise-e2e', initial_task: '测试' },
        ],
        result: {
          ok: true,
          results: [
            { worker_id: 'r', worker_session_id: 'review', label: '511-Neon-review', role: 'reviewer' },
            { worker_id: 't', worker_session_id: 'test', label: '511-e2e-orig', role: 'tester' },
          ],
        },
      },
    })
    assert.equal((await ok.invoke()).conclusion, 'success', `${revRole} / ${testRole}`)
    assert.match(ok.writes[0].body.output.summary, /审查路由：praise-review-agy/)
    assert.match(ok.writes[0].body.output.summary, /测试路由：praise-e2e/)
  }
})

test('#523 实测回归：同批 create_workers 一个走路由、一个写死型号时，写死的仍被拒绝且不拿同批另一项顶替', async t => {
  // 1) 同批回执按顺序定位到第 2 项（写死型号）→ 拒绝，不能拿第 1 项的路由顶替
  const mixed = writer(t, {
    tier: 'full',
    batchDispatch: {
      workers: [
        { role: 'PR Reviewer', label: 'rev-42', model_group: 'praise-review-agy', initial_task: '审查' },
        { role: 'E2E Tester', label: 'e2e-42', agent: 'pi', model: 'deepseek/deepseek-flash:discount', initial_task: '写死型号' },
      ],
      result: {
        ok: true,
        results: [
          { worker_id: 'r', worker_session_id: 'review', label: 'rev-42', role: 'reviewer' },
          { worker_id: 't', worker_session_id: 'test', label: 'e2e-42', role: 'tester' },
        ],
      },
    },
  })
  await assert.rejects(mixed.invoke(), /测试员未走智能路由.*praise-e2e 或 praise-handtest/)
  assert.equal(mixed.writes.length, 0)

  // 2) 回执缺失/被压缩且同批成员标签对不上时 → 拒绝（绝不拿同批另一项的路由顶替）
  const ambiguous = writer(t, {
    tier: 'full',
    testerLabel: 'renamed-after-compaction',
    batchDispatch: {
      workers: [
        { role: 'PR Reviewer', label: 'rev-42', model_group: 'praise-review-agy', initial_task: '审查' },
        { role: 'E2E Tester', label: 'e2e-42', model_group: 'praise-e2e', initial_task: '测试' },
      ],
      result: { type: 'tool_result_compacted', version: 1 },
    },
  })
  await assert.rejects(ambiguous.invoke(), /未找到测试员的宿主派工记录/)
  assert.equal(ambiguous.writes.length, 0)

  // 3) 异步分批创建（create_workers 返回 status=in_progress，第 2 项仍在 creating、尚无 worker_id）时，按 creating 项的唯一标签精确定位：走路由的通过、写死型号的仍拒绝
  if (process.platform === 'darwin') {
    const bin = mkdtempSync(join(tmpdir(), 'graybox-async-'))
    const prev = process.env.PATH
    t.after(() => { process.env.PATH = prev; rmSync(bin, { recursive: true, force: true }) })
    writeFileSync(join(bin, 'security'), '#!/bin/sh\nexit 9\n', { mode: 0o700 })
    writeFileSync(join(bin, 'claude'), '#!/bin/sh\necho \'add-generic-password -U -a "fixture" -s "Claude Code-doctor-probe" -X "70726f6265"\' | security -i\n', { mode: 0o700 })
    process.env.PATH = `${bin}:${prev}`
  }
  const asyncOk = writer(t, {
    tier: 'full',
    batchDispatch: {
      workers: [
        { role: 'reviewer', label: 'rev-42', model_group: 'praise-review-agy', initial_task: '审查' },
        { role: 'tester', label: 'e2e-42', model_group: 'praise-e2e', initial_task: '测试' },
      ],
      result: {
        ok: true,
        status: 'in_progress',
        results: [
          { worker_id: 'r', worker_session_id: 'review', label: 'rev-42', status: 'created' },
          { label: 'e2e-42', role: 'tester', status: 'creating', initial_task_state: 'pending' },
        ],
      },
    },
  })
  assert.equal((await asyncOk.invoke()).conclusion, 'success')
  assert.match(asyncOk.writes[0].body.output.summary, /测试路由：praise-e2e/)

  const asyncBad = writer(t, {
    tier: 'full',
    batchDispatch: {
      workers: [
        { role: 'reviewer', label: 'rev-42', model_group: 'praise-review-agy', initial_task: '审查' },
        { role: 'tester', label: 'e2e-42', agent: 'pi', model: 'deepseek/deepseek-flash:discount', initial_task: '写死型号' },
      ],
      result: {
        ok: true,
        status: 'in_progress',
        results: [
          { worker_id: 'r', worker_session_id: 'review', label: 'rev-42', status: 'created' },
          { label: 'e2e-42', role: 'tester', status: 'creating', initial_task_state: 'pending' },
        ],
      },
    },
  })
  await assert.rejects(asyncBad.invoke(), /测试员未走智能路由.*praise-e2e 或 praise-handtest/)
  assert.equal(asyncBad.writes.length, 0)
})

test('#523 复审回归：点名例外按角色隔离、旧异步批次不抢占同名复用标签、30 页截断文件列表拒绝免测', async t => {
  if (process.platform === 'darwin') {
    const bin = mkdtempSync(join(tmpdir(), 'graybox-r538g-'))
    const prev = process.env.PATH
    t.after(() => { process.env.PATH = prev; rmSync(bin, { recursive: true, force: true }) })
    writeFileSync(join(bin, 'security'), '#!/bin/sh\nexit 9\n', { mode: 0o700 })
    writeFileSync(join(bin, 'claude'), '#!/bin/sh\necho \'add-generic-password -U -a "fixture" -s "Claude Code-doctor-probe" -X "70726f6265"\' | security -i\n', { mode: 0o700 })
    process.env.PATH = `${bin}:${prev}`
  }

  // 1) P1：full 同时有审查员和测试员时，用户只点名审查员不能顺带豁免直派测试员；缺 --user-override-role 也拒绝
  const directRev = { role: 'reviewer', label: 'rev-42', agent: 'acp', model: 'gemini-4-neon', initial_task: '用户只点名审查' }
  const directTest = { role: 'tester', label: 'e2e-42', agent: 'pi', model: 'deepseek/deepseek-flash:discount', initial_task: '未获点名直派' }
  const missingRole = writer(t, {
    tier: 'full',
    reviewerDispatch: directRev,
    testerDispatch: directTest,
    overrideQuote: '本次只点名 Neon 审查，测试必须走规定路由',
    overrideAt: '2026-12-23T10:30:00+08:00',
  })
  await assert.rejects(missingRole.invoke(), /--user-override-role/)
  assert.equal(missingRole.writes.length, 0)

  const reviewerOnlyOverride = writer(t, {
    tier: 'full',
    reviewerDispatch: directRev,
    testerDispatch: directTest,
    overrideQuote: '本次只点名 Neon 审查，测试必须走规定路由',
    overrideAt: '2026-12-23T10:30:00+08:00',
    overrideRole: 'reviewer',
  })
  await assert.rejects(reviewerOnlyOverride.invoke(), /测试员未走智能路由.*praise-e2e 或 praise-handtest/)
  assert.equal(reviewerOnlyOverride.writes.length, 0)

  const reviewerOverrideRoutedTester = writer(t, {
    tier: 'full',
    reviewerDispatch: directRev,
    overrideQuote: '本次只点名 Neon 审查，测试必须走规定路由',
    overrideAt: '2026-12-23T10:30:00+08:00',
    overrideRole: 'reviewer',
  })
  assert.equal((await reviewerOverrideRoutedTester.invoke()).conclusion, 'success')
  assert.match(reviewerOverrideRoutedTester.writes[0].body.output.summary, /审查路由：用户点名例外/)
  assert.match(reviewerOverrideRoutedTester.writes[0].body.output.summary, /测试路由：praise-e2e/)

  // 2) P2-1：旧异步 creating 批次不能覆盖后续同名复用的压缩派工（正向不误拒、反向不误放行）
  const reuseLegit = writer(t, {
    tier: 'single',
    batchDispatch: {
      workers: [
        { role: 'reviewer', label: 'rev-42', agent: 'acp', model: 'gemini-4-neon', initial_task: '旧批直派' },
        { role: 'tester', label: 'other', model_group: 'praise-e2e', initial_task: '旧批测试' },
      ],
      result: {
        ok: true,
        batch_id: 'old-batch',
        status: 'in_progress',
        results: [
          { label: 'rev-42', role: 'reviewer', status: 'creating' },
          { worker_id: 'old-t', worker_session_id: 'old-ts', label: 'other', status: 'created' },
        ],
      },
    },
    mutate: `UPDATE orca_workers SET created_at=100 WHERE id='r';
      INSERT INTO messages VALUES ('lead','tool_use','${JSON.stringify({ toolName: 'mcp__cindy_orca__create_worker', input: { role: 'reviewer', label: 'rev-42', model_group: 'praise-review-agy', initial_task: '新批走路由' } })}',NULL,100,NULL,'tu-new');
      INSERT INTO messages VALUES ('lead','tool_result','{"type":"tool_result_compacted","version":1}',NULL,101,NULL,'tu-new');`,
  })
  assert.equal((await reuseLegit.invoke()).conclusion, 'success')
  assert.match(reuseLegit.writes[0].body.output.summary, /审查路由：praise-review-agy/)

  const reuseSpoof = writer(t, {
    tier: 'single',
    batchDispatch: {
      workers: [
        { role: 'reviewer', label: 'rev-42', model_group: 'praise-review-agy', initial_task: '旧批走路由' },
        { role: 'tester', label: 'other', model_group: 'praise-e2e', initial_task: '旧批测试' },
      ],
      result: {
        ok: true,
        batch_id: 'old-batch',
        status: 'in_progress',
        results: [
          { label: 'rev-42', role: 'reviewer', status: 'creating' },
          { worker_id: 'old-t', worker_session_id: 'old-ts', label: 'other', status: 'created' },
        ],
      },
    },
    mutate: `UPDATE orca_workers SET created_at=100 WHERE id='r';
      INSERT INTO messages VALUES ('lead','tool_use','${JSON.stringify({ toolName: 'mcp__cindy_orca__create_worker', input: { role: 'reviewer', label: 'rev-42', agent: 'acp', model: 'gemini-4-neon', initial_task: '新批写死型号' } })}',NULL,100,NULL,'tu-new');
      INSERT INTO messages VALUES ('lead','tool_result','{"type":"tool_result_compacted","version":1}',NULL,101,NULL,'tu-new');`,
  })
  await assert.rejects(reuseSpoof.invoke(), /审查员未走智能路由/)
  assert.equal(reuseSpoof.writes.length, 0)

  // 2b) 反向时序：明确晚于 Worker 创建（t=101 > created_at=100）的同名派工不得抢占已创建的 Worker（双向：既不误拒合规，也不误放行直派）
  const futureNoReject = writer(t, {
    tier: 'single',
    batchDispatch: {
      workers: [
        { role: 'reviewer', label: 'rev-42', model_group: 'praise-review-agy', initial_task: '先发合规' },
        { role: 'tester', label: 'other', model_group: 'praise-e2e', initial_task: '先发测试' },
      ],
      result: {
        ok: true,
        batch_id: 'early-batch',
        status: 'in_progress',
        results: [
          { label: 'rev-42', role: 'reviewer', status: 'creating' },
          { worker_id: 'early-t', worker_session_id: 'early-ts', label: 'other', status: 'created' },
        ],
      },
    },
    mutate: `UPDATE orca_workers SET created_at=100 WHERE id='r';
      INSERT INTO messages VALUES ('lead','tool_use','${JSON.stringify({ toolName: 'mcp__cindy_orca__create_worker', input: { role: 'reviewer', label: 'rev-42', agent: 'acp', model: 'gemini-4-neon', initial_task: '后发直派' } })}',NULL,101,NULL,'tu-late');
      INSERT INTO messages VALUES ('lead','tool_result','{"type":"tool_result_compacted","version":1}',NULL,102,NULL,'tu-late');`,
  })
  assert.equal((await futureNoReject.invoke()).conclusion, 'success')
  assert.match(futureNoReject.writes[0].body.output.summary, /审查路由：praise-review-agy/)

  const futureNoBypass = writer(t, {
    tier: 'single',
    batchDispatch: {
      workers: [
        { role: 'reviewer', label: 'rev-42', agent: 'acp', model: 'gemini-4-neon', initial_task: '先发直派' },
        { role: 'tester', label: 'other', model_group: 'praise-e2e', initial_task: '先发测试' },
      ],
      result: {
        ok: true,
        batch_id: 'early-bad',
        status: 'in_progress',
        results: [
          { label: 'rev-42', role: 'reviewer', status: 'creating' },
          { worker_id: 'early-t', worker_session_id: 'early-ts', label: 'other', status: 'created' },
        ],
      },
    },
    mutate: `UPDATE orca_workers SET created_at=100 WHERE id='r';
      INSERT INTO messages VALUES ('lead','tool_use','${JSON.stringify({ toolName: 'mcp__cindy_orca__create_worker', input: { role: 'reviewer', label: 'rev-42', model_group: 'praise-review-agy', initial_task: '后发合规' } })}',NULL,101,NULL,'tu-late');
      INSERT INTO messages VALUES ('lead','tool_result','{"type":"tool_result_compacted","version":1}',NULL,102,NULL,'tu-late');`,
  })
  await assert.rejects(futureNoBypass.invoke(), /审查员未走智能路由/)
  assert.equal(futureNoBypass.writes.length, 0)

  // 2c) list_workers 终态 creation_batches 绑定：命中本 worker 的 batch_id 优先于更近新批；不含本 worker 的 completed 旧批被跳过
  const batchBoundBad = writer(t, {
    tier: 'single',
    batchDispatch: {
      workers: [
        { role: 'reviewer', label: 'rev-42', agent: 'acp', model: 'gemini-4-neon', initial_task: '旧批直派' },
        { role: 'tester', label: 'other', model_group: 'praise-e2e', initial_task: '旧批测试' },
      ],
      result: {
        ok: true,
        batch_id: 'bound-bad',
        status: 'in_progress',
        results: [
          { label: 'rev-42', role: 'reviewer', status: 'creating' },
          { worker_id: 'old-t', worker_session_id: 'old-ts', label: 'other', status: 'created' },
        ],
      },
    },
    mutate: `UPDATE orca_workers SET created_at=100 WHERE id='r';
      INSERT INTO messages VALUES ('lead','tool_use','${JSON.stringify({ toolName: 'mcp__cindy_orca__create_worker', input: { role: 'reviewer', label: 'rev-42', model_group: 'praise-review-agy', initial_task: '新批合规' } })}',NULL,99,NULL,'tu-near');
      INSERT INTO messages VALUES ('lead','tool_result','{"type":"tool_result_compacted","version":1}',NULL,100,NULL,'tu-near');
      INSERT INTO messages VALUES ('lead','tool_result','${JSON.stringify({ ok: true, creation_batches: [{ batch_id: 'bound-bad', status: 'completed', results: [{ worker_id: 'r', worker_session_id: 'rs', label: 'rev-42', status: 'created' }, { worker_id: 'old-t', worker_session_id: 'old-ts', label: 'other', status: 'created' }] }] })}',NULL,101,NULL,'tu-lw');`,
  })
  await assert.rejects(batchBoundBad.invoke(), /审查员未走智能路由/)
  assert.equal(batchBoundBad.writes.length, 0)

  const batchClosedSkipped = writer(t, {
    tier: 'single',
    batchDispatch: {
      workers: [
        { role: 'reviewer', label: 'rev-42', agent: 'acp', model: 'gemini-4-neon', initial_task: '已完成旧批直派' },
        { role: 'tester', label: 'other', model_group: 'praise-e2e', initial_task: '已完成旧批测试' },
      ],
      result: {
        ok: true,
        batch_id: 'other-done',
        status: 'in_progress',
        results: [
          { label: 'rev-42', role: 'reviewer', status: 'creating' },
          { worker_id: 'old-t', worker_session_id: 'old-ts', label: 'other', status: 'created' },
        ],
      },
    },
    mutate: `UPDATE orca_workers SET created_at=100 WHERE id='r';
      UPDATE messages SET created_at=90 WHERE tool_use_id='tu-batch' AND role='tool_use';
      UPDATE messages SET created_at=91 WHERE tool_use_id='tu-batch' AND role='tool_result';
      INSERT INTO messages VALUES ('lead','tool_use','${JSON.stringify({ toolName: 'mcp__cindy_orca__create_worker', input: { role: 'reviewer', label: 'rev-42', model_group: 'praise-review-agy', initial_task: '当前批合规' } })}',NULL,50,NULL,'tu-cur');
      INSERT INTO messages VALUES ('lead','tool_result','{"type":"tool_result_compacted","version":1}',NULL,51,NULL,'tu-cur');
      INSERT INTO messages VALUES ('lead','tool_result','${JSON.stringify({ ok: true, creation_batches: [{ batch_id: 'other-done', status: 'completed', results: [{ worker_id: 'someone-else', worker_session_id: 'se', label: 'rev-42', status: 'created' }] }] })}',NULL,101,NULL,'tu-lw2');`,
  })
  assert.equal((await batchClosedSkipped.invoke()).conclusion, 'success')
  assert.match(batchClosedSkipped.writes[0].body.output.summary, /审查路由：praise-review-agy/)

  // 3) P2-2：超过 30 页（3000 文件）被截断的 PR 文件列表必须拒绝，不能按轻审免测试写成功
  const truncated = writer(t, {
    tier: 'full',
    omitTester: true,
    changedFiles: 3001,
    checks: [
      run({ external_id: 'tier=full' }),
      { id: 91, name: 'personal-ci', head_sha: HEAD, app: { id: 1 }, status: 'completed', conclusion: 'success' },
    ],
    filesHandler: (page) => Array.from({ length: 100 }, (_, i) => ({
      filename: `docs/page-${page}-${i}.md`, additions: 1, deletions: 0, changes: 1,
    })),
  })
  await assert.rejects(truncated.invoke(), /超过 3000 个|文件列表不完整/)
  assert.equal(truncated.writes.length, 0)
})

test('#604 拒绝假摘要、旧回执、缺来源、切模、低强度和无效测试断言，不写入成功', async t => {
  for (const [settings, message] of [
    [{ afterDigest: "UPDATE messages SET content=replace(content,'review-binding ','review-binding wrong') WHERE session_id='review'" }, /派工作者/],
    [{ actualReview: { model_group: null } }, /派工路由/],
    [{ actualReview: { effort: 'medium' } }, /强审.*排队/],
    [{ actualReview: { provider_id: 'unavailable' } }, /强审.*排队/],
    [{ actualReview: { model_group: { id: 'praise-review-light-agy' } } }, /派工路由/],
    [{ authorTitle: 'lead-fixture' }, /多单主控/],
    [{ actualAuthor: { model_group: { id: 'praise-decide' } } }, /多单主控/],
    [{ actualAuthor: { model: 'gpt-other' } }, /与宿主实际来源不符/],
    [{ afterDigest: "UPDATE sessions SET model='changed' WHERE id='author'" }, /切模/],
    [{ afterDigest: "UPDATE sessions SET model='changed' WHERE id='review'" }, /切模/],
    [{ afterDigest: "UPDATE messages SET rewind_at=1 WHERE tool_use_id='review'" }, /宿主回执/],
    [{ afterDigest: "UPDATE messages SET content=replace(content,'#42','#420') WHERE tool_use_id='author'" }, /关联当前 PR/],
    [{ afterDigest: "UPDATE messages SET content=replace(content,substr(content,instr(content,'reviewer ')+9,40),'deadbee') WHERE session_id='review'" }, /当前 head/],
    [{ tier: 'full', actualTest: { provider_id: 'fake' } }, /测试员实际来源/],
    [{ tier: 'full', assertion: '' }, /实测断言/],
    [{ tier: 'full', assertion: 'assert {"case":"empty input","expected":"400","actual":"200"}' }, /实测断言/],
  ]) {
    const api = writer(t, settings)
    await assert.rejects(api.invoke(), message)
    assert.deepEqual(api.writes, [])
  }
})

test('#604 不同引擎的宿主读取格式兼容，无关文本不能冒充或遮挡真实回执', async t => {
  for (const name of ['mcp_cindy_helper_call_tool', 'cindy_helper:call_tool', 'mcp__cindy_helper__run_tool']) {
    const api = writer(t, { afterDigest: `
      UPDATE messages SET content=replace(replace(replace(content,
        'mcp__cindy_helper__call_tool','${name}'), '"input":','"arguments":'), '"args":','"arguments":')
        WHERE role='tool_use' AND content LIKE '%get_task_digest%';
      INSERT INTO messages VALUES ('lead','tool_use','get_task_digest',NULL,201,NULL,'other');
      INSERT INTO messages VALUES ('lead','tool_use','{"toolName":"shell","input":"get_task_digest"}',NULL,202,NULL,'other2');
    ` })
    assert.equal((await api.invoke()).conclusion, 'success')
  }
})

test('#604 四引擎宿主工具名按真实字段登记，非 helper 不得冒充', async t => {
  const legacy = 'mcp__cindy_helper__call_tool'
  const current = 'mcp:cindy_helper:call_tool'
  for (const [engine, digestTool] of [
    ['Codex / Pi', { toolName: current }],
    ['ACP call', { mcpToolName: current, toolName: legacy }],
    ['ACP run', { mcpToolName: 'mcp:cindy_helper:run_tool' }],
    ['CC', { toolName: legacy }],
  ]) {
    await t.test(engine, async t => {
      const api = writer(t, { digestTool })
      assert.equal((await api.invoke()).conclusion, 'success')
      assert.equal(api.writes.length, 1)
    })
  }
  for (const toolName of ['Bash', 'exec', 'shell', 'other:call_tool', 'mcp:other:call_tool', 'mcp:cindy_helper:call_tool_extra']) {
    const api = writer(t, { digestTool: { toolName } })
    await assert.rejects(api.invoke(), /宿主回执/)
    assert.deepEqual(api.writes, [])
  }
  const forged = writer(t, { digestTool: { mcpToolName: 'mcp:other:call_tool', toolName: legacy } })
  await assert.rejects(forged.invoke(), /宿主回执/)
  assert.deepEqual(forged.writes, [])
})

test('#604 跨机地址按宿主设备匹配请求、回执和登记摘要，旧库仍可用裸号', async t => {
  const target = { remote: true, reviewerExecDevice: 'east', remoteId: 'east::remote' }
  assert.equal((await writer(t, target).invoke()).conclusion, 'success')
  const legacy = writer(t, { remote: true, mutate: 'ALTER TABLE orca_workers DROP COLUMN execution_device_id' })
  assert.equal((await legacy.invoke()).conclusion, 'success')
  for (const mismatch of [
    { remoteId: 'west::remote' },
    { remoteId: 'remote' },
    ...['tool_use', 'tool_result'].map(role => ({
      afterDigest: `UPDATE messages SET content=replace(content,'east::remote','west::remote') WHERE role='${role}'`,
    })),
  ]) {
    const api = writer(t, { ...target, ...mismatch })
    await assert.rejects(api.invoke(), /回执/)
    assert.deepEqual(api.writes, [])
  }
})

test('#604 跨机作者可用完整地址，不能用设备前缀冒充独立审测会话', async t => {
  const ok = writer(t, { authorId: 'north::author' })
  assert.equal((await ok.invoke()).conclusion, 'success')
  for (const authorId of ['east::remote', 'north::review', 'remote']) {
    const api = writer(t, { remote: true, reviewerExecDevice: 'east', remoteId: 'east::remote', authorId })
    await assert.rejects(api.invoke(), /作者本人/)
    assert.deepEqual(api.writes, [])
  }
})

test('#604 Mivo 派工包中的两份绑定、实测断言及成功行可直接用于完整登记', async t => {
  const repo = 'xindong/cindy-mivo-plugin'
  const api = writer(t, { repo, tier: 'full', packetReports(head, author) {
    const gh = ([, path]) => {
      if (path === `repos/${repo}/pulls/42`) return JSON.stringify({ head: { sha: head } })
      assert.ok(path.startsWith(`repos/${repo}/pulls/42/files?`))
      return '[{"filename":"src/app.mjs"}]'
    }
    const packet = makePackets(['--repo', repo, '--pr', '42', '--author-digest', author], { gh })
    const report = (text, assertion = '') => {
      const binding = text.split('\n').find(line => line.startsWith('review-binding '))
      assert.ok(binding)
      return binding + '\n' + assertion + text.split('\n').at(-1)
    }
    assert.match(packet.e2e, /assert .*case、expected、actual/)
    return {
      reviewer: report(packet.review),
      tester: report(packet.e2e, 'assert {"case":"invalid input","expected":"400","actual":"400"}\n'),
    }
  } })
  assert.equal((await api.invoke()).conclusion, 'success')
  assert.equal(api.writes[0].pathname, '/repos/' + repo + '/check-runs/90')
})

test('#604 断言格式损坏按缺失实测结果拒绝，不泄露解析异常', async t => {
  const api = writer(t, { tier: 'full', assertion: 'assert {' })
  await assert.rejects(api.invoke(), /^Error: tester 缺少通过的实测断言$/)
  assert.deepEqual(api.writes, [])
})

test('#604 #664 点名强审也不能借用开发路由里的 Carbon 或轻审候选', () => {
  const config = JSON.parse(readFileSync(new URL('../../../sync/model-groups.routes.json', import.meta.url)))
  const group = 'praise-review-agy'
  const [primary, fallback] = config.routes.find(r => r.id === group).candidates
  const carbon = { ...primary, model: 'gemini-4-carbon' }
  config.routes.push({ id: 'praise-write-fixture', candidates: [carbon] })
  const verify = ({ agentKind, providerId, model, effort }) => {
    const actual = { harness: agentKind, provider_id: providerId, model, effort }
    verifyRoutedCandidate(actual, { mode: 'user_override', route: group, agent: agentKind, model }, config)
  }
  verify(primary)
  verify(fallback)
  assert.throws(() => verify(carbon), /强审来源/)
  for (const providerId of ['unknown', 'other', '<unresolved>', 'video']) {
    assert.throws(() => verify({ ...primary, providerId }), /强审来源/)
  }
  assert.throws(() => verify({ ...primary, effort: 'medium' }), /强审来源/)
  assert.throws(() => verify({ ...carbon, effort: 'xhigh' }), /不支持所报强度/)
  assert.throws(() => verify(config.routes.find(r => r.id === 'praise-review-light-agy').candidates
    .find(c => c.model.includes('minimax'))), /强审来源/)
})

const idleReview = "UPDATE orca_workers SET status='idle' WHERE id='r'"

test('#604 idle 仅凭最新成功交卷或远端完成桥接恢复登记，仍核对报告和阶段', async t => {
  for (const toolName of ['mcp__orca_worker_bridge__send_to_lead', 'mcp:orca_worker_bridge:send_to_lead']) {
    const api = writer(t, { mutate: idleReview, completions: [{ outcome: 'failed' }, { toolName }], actorPhase: 'finished' })
    assert.equal((await api.invoke()).conclusion, 'success')
  }
  for (const actorPhase of ['idle', 'completed']) {
    const api = writer(t, { mutate: idleReview, remote: true, actorPhase })
    assert.equal((await api.invoke()).conclusion, 'success')
  }

})

test('#604 idle 无完成凭据、伪工具、最新结论失败或调用失败均不得登记', async t => {
  for (const completions of [
    [], [{ session: 'test' }], [{ toolName: 'other:send_to_lead' }],
    [{}, { outcome: 'failed' }], [{}, { outcome: 'blocked' }], [{}, { result: null }],
    [{ result: { ok: true, isError: true } }], [{ result: { ok: false } }], [{ result: { ok: true, is_error: true } }],
    [{ result: { ok: false, content: '{"ok":true}' } }], [{ rewind: 1 }],
  ]) {
    const api = writer(t, { mutate: idleReview, completions, actorPhase: 'finished' })
    await assert.rejects(api.invoke(), /尚未完成|交卷/)
    assert.deepEqual(api.writes, [])
  }
  for (const report of ['abnormal', 'summary']) {
    const api = writer(t, { mutate: idleReview, remote: true, report, actorPhase: 'finished' })
    await assert.rejects(api.invoke(), /异常终止|当前 head/)
    assert.deepEqual(api.writes, [])
  }
})

test('#604 回执阶段不合格或宿主未完成时，交卷成功也不能写回', async t => {
  for (const status of ['running', 'working', 'starting', 'error', 'failed', 'blocked']) {
    const api = writer(t, { mutate: `UPDATE orca_workers SET status='${status}' WHERE id='r'`,
      completions: [{}], actorPhase: 'finished' })
    await assert.rejects(api.invoke(), /尚未完成/)
    assert.deepEqual(api.writes, [])
  }
  for (const actorPhase of ['running', 'provisioning', 'waiting-permission', 'waiting-answer', 'errored', null]) {
    const api = writer(t, { mutate: idleReview, completions: [{}], actorPhase })
    await assert.rejects(api.invoke(), /回执阶段/)
    assert.deepEqual(api.writes, [])
  }
  const stale = writer(t, { actorPhase: 'running' })
  await assert.rejects(stale.invoke(), /回执阶段/)
  assert.deepEqual(stale.writes, [])
})

test('登记期间换目标或换基线不写成功', async t => {
  for (const base of [{ ref: 'main', sha: HEAD }, { ref: 'integration/sample', sha: OTHER_HEAD }]) {
    const api = writer(t)
    let reads = 0
    await assert.rejects(api.invoke(async (url, opts) => {
      const response = await api.fetcher(url, opts)
      if (new URL(url).pathname !== '/graphql' || ++reads !== 2) return response
      const payload = await response.json()
      const pr = payload.data.repository.pullRequest
      pr.baseRefName = base.ref
      pr.baseRef = { name: base.ref, target: { oid: base.sha } }
      return Response.json(payload)
    }), /基线已变化/)
    assert.equal(api.writes.length, 0)
  }
})

test('登记后按实际受测对象复核，换接口只列相关路径，缺证不推断', async t => {
  const api = writer(t, { upstream: OTHER_HEAD })
  await api.invoke()
  const output = api.writes[0].body.output
  const head = api.head
  const next = 'c'.repeat(40)
  let compares = 0
  async function read({ ref = 'main', sha = OTHER_HEAD, paths, summary = output.summary, merged = false, current = head } = {}) {
    let calls = 0
    const result = await main(['read', ...COMMON], {
      get: createGhGet({ getToken: () => 'fixture', exec(bin, args) {
        calls++
        if (args[3] === 'graphql') {
          assert.match(args.at(-1), /baseRef \{ name target \{ oid/)
          return JSON.stringify({ data: { repository: { pullRequest: {
            headRefOid: current, baseRefOid: OTHER_HEAD, baseRefName: ref,
            baseRef: { name: ref, target: { oid: sha } }, merged, mergeCommit: { oid: next },
          } } } })
        }
        return JSON.stringify({ check_runs: [run({ head_sha: head, external_id: 'tier=full', status: 'completed', conclusion: 'success', output: { summary } })] })
      } }),
      compare(a, b) {
        compares++
        assert.deepEqual([a, b], [OTHER_HEAD, next])
        if (!paths) throw Error('missing')
        return paths
      },
    })
    assert.equal(calls, 2)
    return result
  }
  const original = await read()
  assert.equal(original.conclusion, 'success')
  assert.deepEqual(original.evidence.tested, { kind: 'head', sha: head })
  assert.deepEqual(original.evidence.upstream, [OTHER_HEAD])
  assert.equal(original.mergedSha, null)
  assert.equal((await read({ merged: true })).mergedSha, next)
  assert.equal((await read({ current: next })).tier, null)
  assert.equal((await read({ ref: 'integration/sample' })).conclusion, null)
  assert.equal((await read({ sha: null })).conclusion, null)
  assert.equal(compares, 0)
  assert.equal((await read({ sha: next, paths: ['docs/notes/intro.md'] })).conclusion, 'success')
  const changed = await read({ sha: next, paths: ['src/api.ts', 'docs/notes/intro.md'] })
  assert.equal(changed.conclusion, null)
  assert.deepEqual(changed.affected, ['src/api.ts'])
  assert.equal((await read({ sha: next })).affected, null)
  assert.equal(compares, 3)
  assert.equal((await read({ summary: 'review-evidence: {' })).conclusion, null)
  assert.equal((await read({ summary: 'legacy' })).evidence, undefined)
})

test('SC3 启动清理过期审查检出，保留新、脏及其他前缀检出，SIGTERM 清理本次检出', async t => {
  const { existsSync, utimesSync } = await import('node:fs')
  const root = mkdtempSync(join(tmpdir(), 'review-sweep-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
  git('init', '-q')
  git('-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'fixture')
  const head = git('rev-parse', 'HEAD')
  const paths = ['local-review-old/head', 'local-review-new/head', 'local-review-dirty/head',
    'approve-exec-verify-other/wt'].map(p => join(root, p))
  for (const path of paths) git('worktree', 'add', '--detach', path, head)
  writeFileSync(join(paths[2], 'keep'), 'dirty')
  for (const path of paths.filter(p => p !== paths[1])) utimesSync(path, 1, 1)
  const verifier = join(root, 'term.mjs')
  writeFileSync(verifier, `import {writeFileSync} from 'node:fs'
    writeFileSync(${JSON.stringify(join(root, 'sent'))}, process.cwd())
    process.kill(process.ppid, 'SIGTERM')
    setTimeout(() => {}, 12000)`)
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { runChecks } from '${new URL('./local-review-check.mjs', import.meta.url)}'
    try { await runChecks({ head: '${head}', repo: 'demo/app', pr: '1' }, '${head}', process.cwd(), ${JSON.stringify(verifier)}) }
    catch (e) { process.exit(e.interrupted ?? 5) }
  `], { cwd: root, env: { ...process.env, TMPDIR: root, TEMP: root, TMP: root }, encoding: 'utf8', timeout: 8000 })
  assert.equal(child.status, 143, child.stderr)
  assert.deepEqual(paths.map(existsSync), [false, true, true, true])
  const current = readFileSync(join(root, 'sent'), 'utf8')
  assert.equal(existsSync(current), false)
  assert.ok(!git('worktree', 'list').includes(current))
})
