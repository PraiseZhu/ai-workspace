// PraiseZhu/ai-workspace#321：同机 lead 合入通知剥离本机设备前缀、先补关 issue 再直发、去重与失败重试、跨机透传与未登记边界
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { createInterface } from 'node:readline'
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { lookupNotifyTarget, normalizeNotifySession, toMergeDedupKey, toMergeNotifyMessage } from '../src/merge-notify.mjs'
import { resolveSelfDeviceId, toAppConfig, toSelfDevice } from '../src/policy.mjs'
import { dispatchMergeNotifications } from '../scripts/cindy-tick.mjs'
import { makePrivateKey, makeTempDir } from './helpers/fake-github.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const SELF_DEV = 'a'.repeat(64)
const OTHER_DEV = 'b'.repeat(64)
const PARTNER_SESSION = 'partner-session-1'
const LOCAL_LEAD = 'lead-local-1'
const REMOTE_LEAD = `${OTHER_DEV}::lead-remote-1`
const REPO = 'owner/demo-repo'
const T0 = Date.UTC(2026, 11, 17, 1, 0, 0)
const MIN = 60_000

function writeReqFile(stateDir, name, data, mtimeMs) {
  const dir = join(stateDir, 'requests')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, name)
  writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data))
  const t = new Date(mtimeMs)
  utimesSync(file, t, t)
}

function makeConfigDir({ self_device, keyPath } = {}) {
  const dir = makeTempDir()
  const key = keyPath || join(dir, 'key.pem')
  if (!keyPath) writeFileSync(key, makePrivateKey())
  writeFileSync(join(dir, 'app.json'), JSON.stringify({
    app_id: 5642127,
    key_path: key,
    installations: { owner: 12345 },
    shadow: false,
    ...(self_device !== undefined ? { self_device } : {}),
  }))
  writeFileSync(join(dir, 'policy.json'), JSON.stringify({
    repos: {
      [REPO]: { lane: 'personal', required_checks: 'all', merge_method: 'squash' },
    },
  }))
  return dir
}

function runCindyTick({ events = [], stateDir = makeTempDir(), configDir, extraEnv = {}, failTargets = new Set(), onDispatch = null } = {}) {
  return new Promise((resolve, reject) => {
    const env = {
      ...process.env,
      CINDY_SCRIPT_PROTOCOL: '1',
      PRAISE_MERGE_STATE: stateDir,
      PRAISE_MERGE_PARTNER_SESSION: PARTNER_SESSION,
      PRAISE_MERGE_TICK_CMD: JSON.stringify([process.execPath, '-e', `console.log(JSON.stringify(${JSON.stringify({ shadow: false, events })}))`]),
      ...(configDir ? { PRAISE_MERGE_CONFIG: configDir } : {}),
      ...extraEnv,
    }
    const child = spawn(process.execPath, [join(root, 'scripts', 'cindy-tick.mjs')], { env, stdio: ['pipe', 'pipe', 'pipe'] })
    const dispatches = []
    let complete = null
    let stderr = ''
    child.stderr.on('data', (d) => { stderr += d })
    const rl = createInterface({ input: child.stdout })
    rl.on('line', (line) => {
      if (!line.trim()) return
      const frame = JSON.parse(line)
      if (frame.type === 'call' && frame.method === 'sessions.dispatch') {
        dispatches.push(frame.params)
        onDispatch?.(frame.params)
        const target = frame.params.target_session_id
        if (failTargets.has(target)) {
          child.stdin.write(`${JSON.stringify({ protocol: 'cindy-script/1', type: 'call_result', id: frame.id, ok: false, error: { code: 'DISPATCH_FAIL', message: 'simulated dispatch failure' } })}\n`)
        } else {
          child.stdin.write(`${JSON.stringify({ protocol: 'cindy-script/1', type: 'call_result', id: frame.id, ok: true, result: { target_session_id: target } })}\n`)
        }
      } else if (frame.type === 'complete') {
        complete = JSON.parse(frame.resultText)
        child.stdin.end()
      }
    })
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, dispatches, complete, stderr, stateDir }))
    child.stdin.write(`${JSON.stringify({ protocol: 'cindy-script/1', type: 'start', context: { targetSessionId: PARTNER_SESSION } })}\n`)
  })
}

// ---------- 配置与规范化单元测试 ----------

test('#321 normalizeNotifySession：本机前缀剥离为 local，异机保留 remote，裸 id 为 local，空值/坏格式返回 null', () => {
  assert.deepEqual(normalizeNotifySession(`${SELF_DEV}::${LOCAL_LEAD}`, SELF_DEV), { mode: 'local', target: LOCAL_LEAD })
  assert.deepEqual(normalizeNotifySession(`  ${SELF_DEV}::${LOCAL_LEAD}  `, SELF_DEV), { mode: 'local', target: LOCAL_LEAD })
  assert.deepEqual(normalizeNotifySession(REMOTE_LEAD, SELF_DEV), { mode: 'remote', target: REMOTE_LEAD })
  assert.deepEqual(normalizeNotifySession(LOCAL_LEAD, SELF_DEV), { mode: 'local', target: LOCAL_LEAD })
  assert.deepEqual(normalizeNotifySession(`${SELF_DEV}::${LOCAL_LEAD}`, null), { mode: 'remote', target: `${SELF_DEV}::${LOCAL_LEAD}` })
  assert.equal(normalizeNotifySession(`${SELF_DEV}::`, SELF_DEV), null)
  assert.equal(normalizeNotifySession('   ', SELF_DEV), null)
  assert.equal(normalizeNotifySession(null, SELF_DEV), null)
})

test('#321 resolveSelfDeviceId：环境变量 > app.json.self_device > local-values.json 设备表；无配置返回 null', () => {
  const dir = makeTempDir()
  const cfgDir = makeConfigDir({ self_device: 'app-device-id' })
  const lvFile = join(dir, 'local-values.json')
  writeFileSync(lvFile, JSON.stringify({
    device_ids: { 'm4-pro': 'lv-m4-device', m3max: 'lv-m3-device', placeholder: '<device-id:placeholder>' },
  }))

  assert.equal(
    resolveSelfDeviceId({ env: { PRAISE_MERGE_SELF_DEVICE: 'env-device-id' }, configDir: cfgDir, localValuesPath: lvFile, host: 'M4-PRO.local' }),
    'env-device-id',
  )
  assert.equal(
    resolveSelfDeviceId({ env: {}, configDir: cfgDir, localValuesPath: lvFile, host: 'M4-PRO.local' }),
    'app-device-id',
  )
  const noSelfCfg = makeConfigDir()
  assert.equal(
    resolveSelfDeviceId({ env: {}, configDir: noSelfCfg, localValuesPath: lvFile, host: 'M4-PRO.local' }),
    'lv-m4-device',
  )
  assert.equal(
    resolveSelfDeviceId({ env: {}, configDir: noSelfCfg, localValuesPath: lvFile, host: 'M3-MAX.local' }),
    'lv-m3-device',
    '忽略连字符匹配紧凑主机名',
  )
  assert.equal(
    resolveSelfDeviceId({ env: { FLEET_SELF_ID: 'm3max' }, configDir: noSelfCfg, localValuesPath: lvFile, host: 'unknown-host' }),
    'lv-m3-device',
  )
  assert.equal(
    resolveSelfDeviceId({ env: {}, configDir: noSelfCfg, localValuesPath: lvFile, host: 'placeholder.local' }),
    null,
    '占位符不被当作有效设备号',
  )
  assert.equal(
    resolveSelfDeviceId({ env: {}, configDir: noSelfCfg, localValuesPath: join(dir, 'missing.json'), host: 'M4-PRO.local' }),
    null,
  )
})

test('#321 toSelfDevice 与 toAppConfig：合法值解析、缺省为 null、非法值严格模式抛错', () => {
  assert.equal(toSelfDevice(undefined), null)
  assert.equal(toSelfDevice(null), null)
  assert.equal(toSelfDevice(` ${SELF_DEV} `), SELF_DEV)
  assert.throws(() => toSelfDevice(''), /app\.json\.self_device/)
  assert.throws(() => toSelfDevice(123), /app\.json\.self_device/)
  const base = { app_id: 1, key_path: '/tmp/k.pem', installations: { owner: 2 } }
  assert.equal(toAppConfig(base).selfDevice, null)
  assert.equal(toAppConfig({ ...base, self_device: SELF_DEV }).selfDevice, SELF_DEV)
  assert.equal(toAppConfig({ ...base, self_device: '' }, { strictNotify: false }).selfDevice, null)
})

test('#321 lookupNotifyTarget：mtime 降序取最新，最新无 notify_session 不回退旧文件，忽略损坏 JSON', () => {
  const stateDir = makeTempDir()
  writeReqFile(stateDir, '1.json', { notify_session: `${SELF_DEV}::old`, prs: [{ repo: REPO.toUpperCase(), number: 10 }, { repo: REPO, number: 11 }] }, T0)
  writeReqFile(stateDir, '2.json', { prs: [{ repo: REPO, number: 11 }] }, T0 + MIN)
  writeReqFile(stateDir, '3.json', { notify_session: `${SELF_DEV}::new`, prs: [{ repo: REPO, number: 10 }] }, T0 + 2 * MIN)
  writeReqFile(stateDir, '4-bad.json', '{not json', T0 + 3 * MIN)

  assert.deepEqual(lookupNotifyTarget({ stateDir, repo: REPO, number: 10, selfDeviceId: SELF_DEV }), { mode: 'local', target: 'new' })
  assert.equal(lookupNotifyTarget({ stateDir, repo: REPO, number: 11, selfDeviceId: SELF_DEV }), null)
  assert.equal(lookupNotifyTarget({ stateDir, repo: REPO, number: 12, selfDeviceId: SELF_DEV }), null)
})

// ---------- SC1：同机目标剥前缀直发与「先补关 issue、再发通知」顺序 ----------

test('#321 SC1 同机登记：先调用 closeLinkedIssues 再以裸 sessionId 直发 sessions.dispatch，伙伴消息写明已补关和已通知', async () => {
  const stateDir = makeTempDir()
  writeReqFile(stateDir, '1-notify.json', {
    schema: 'praise-merge/notify@1',
    notify_session: `${SELF_DEV}::${LOCAL_LEAD}`,
    prs: [{ repo: REPO, number: 42 }],
  }, T0)

  const order = []
  const fakeChannel = {
    async call(method, params) {
      order.push(`dispatch:${method}:${params.target_session_id}:${params.message}`)
      return { target_session_id: params.target_session_id }
    },
  }
  const ev = { type: 'merged', repo: REPO, pr: 42, head: '1'.repeat(40), mergeSha: '2'.repeat(40) }
  const res = await dispatchMergeNotifications({
    channel: fakeChannel,
    stateDir,
    events: [ev],
    partnerEvents: [ev],
    selfDeviceId: SELF_DEV,
    closeIssuesImpl: async ({ repo, pr }) => {
      order.push(`close:${repo}#${pr}`)
      return { repo, pr, closed: [`${repo}#100`], already_closed: [], failed: [] }
    },
  })

  assert.deepEqual(order, [
    `close:${REPO}#42`,
    `dispatch:sessions.dispatch:${LOCAL_LEAD}:${toMergeNotifyMessage(REPO, 42)}`,
  ])
  assert.equal(res.notified, 1)
  assert.deepEqual(res.errors, [])
  assert.equal(res.notes.length, 1)
  assert.match(res.notes[0], /已补关 issue owner\/demo-repo#100/)
  assert.match(res.notes[0], new RegExp(`已由脚本直发通知本机 lead 会话（${LOCAL_LEAD}），伙伴无需重复发送`))
})

test('#321 SC1 cindy-tick 子进程端到端：通过真实 HTTP 桩按顺序先补关 issue 再以裸 sessionId 直发，唤醒伙伴不重复发', async () => {
  const stateDir = makeTempDir()
  writeReqFile(stateDir, '1-notify.json', {
    schema: 'praise-merge/notify@1',
    notify_session: `${SELF_DEV}::${LOCAL_LEAD}`,
    prs: [{ repo: REPO, number: 55 }],
  }, T0)

  const timeline = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    if (req.url.endsWith('/access_tokens')) {
      res.writeHead(201, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ token: 'fake-inst-token', expires_at: new Date(Date.now() + 3600_000).toISOString() }))
      return
    }
    if (req.url === '/graphql') {
      timeline.push('graphql:query')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              merged: true,
              closingIssuesReferences: {
                nodes: [{ number: 501, state: 'OPEN', repository: { nameWithOwner: REPO } }],
              },
            },
          },
        },
      }))
      return
    }
    if (req.method === 'POST' && req.url === `/repos/${REPO}/issues/501/comments`) {
      timeline.push('issue:comment')
      res.writeHead(201, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: 1 }))
      return
    }
    if (req.method === 'PATCH' && req.url === `/repos/${REPO}/issues/501`) {
      timeline.push('issue:close')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ state: 'closed' }))
      return
    }
    res.writeHead(404)
    res.end(JSON.stringify({ message: `unexpected ${req.method} ${req.url}` }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const apiBase = `http://127.0.0.1:${server.address().port}`
  const configDir = makeConfigDir({ self_device: SELF_DEV })

  try {
    const ev = { type: 'merged', repo: REPO, pr: 55, head: 'a'.repeat(40), mergeSha: 'b'.repeat(40) }
    const res = await runCindyTick({
      events: [ev],
      stateDir,
      configDir,
      extraEnv: { PRAISE_MERGE_GITHUB_API: apiBase },
      onDispatch: (params) => timeline.push(`dispatch:${params.target_session_id}`),
    })
    assert.equal(res.code, 0, res.stderr)
    assert.deepEqual(timeline, [
      'graphql:query',
      'issue:comment',
      'issue:close',
      `dispatch:${LOCAL_LEAD}`,
      `dispatch:${PARTNER_SESSION}`,
    ])
    const leadCalls = res.dispatches.filter((d) => d.target_session_id === LOCAL_LEAD)
    const partnerCalls = res.dispatches.filter((d) => d.target_session_id === PARTNER_SESSION)
    assert.equal(leadCalls.length, 1)
    assert.equal(leadCalls[0].message, `praise-merge 已合并 ${REPO}#55`)
    assert.ok(!leadCalls[0].target_session_id.includes('::'), '本机目标不含设备前缀')
    assert.equal(partnerCalls.length, 1)
    assert.match(partnerCalls[0].message, /已补关 issue owner\/demo-repo#501/)
    assert.match(partnerCalls[0].message, /已由脚本直发通知本机 lead 会话（lead-local-1），伙伴无需重复发送/)
    assert.equal(res.complete.mergeNotified, 1)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

// ---------- SC2：去重与失败重试 ----------

test('#321 SC2 去重与失败重试：同 (repo, pr, mergeSha/head) 不重发；首轮 dispatch 失败落盘，下轮空事件自动补发并清空 pending', async () => {
  const stateDir = makeTempDir()
  writeReqFile(stateDir, '1-notify.json', {
    schema: 'praise-merge/notify@1',
    notify_session: `${SELF_DEV}::${LOCAL_LEAD}`,
    prs: [{ repo: REPO, number: 70 }],
  }, T0)
  const closeCmd = JSON.stringify([
    process.execPath, '-e',
    'const [repo, pr] = process.argv.slice(1); console.log(JSON.stringify({ repo, pr: Number(pr), closed: [], already_closed: [repo + "#700"], failed: [] }))',
  ])
  const extraEnv = { PRAISE_MERGE_SELF_DEVICE: SELF_DEV, PRAISE_MERGE_CLOSE_ISSUES_CMD: closeCmd }
  const ev = { type: 'merged', repo: REPO, pr: 70, head: 'c'.repeat(40), mergeSha: 'd'.repeat(40) }

  // 第 1 轮：本机 lead dispatch 失败 -> 写入 pending-merge-notify.json，伙伴照常唤醒，退出码为 0
  const r1 = await runCindyTick({ events: [ev], stateDir, extraEnv, failTargets: new Set([LOCAL_LEAD]) })
  assert.equal(r1.code, 0, r1.stderr)
  assert.equal(r1.dispatches.filter((d) => d.target_session_id === LOCAL_LEAD).length, 1)
  assert.equal(r1.dispatches.filter((d) => d.target_session_id === PARTNER_SESSION).length, 1)
  assert.equal(r1.complete.mergeNotifyErrors?.length, 1)
  assert.equal(existsSync(join(stateDir, 'pending-merge-notify.json')), true)
  assert.match(r1.dispatches.find((d) => d.target_session_id === PARTNER_SESSION).message, /已加入待重试队列下轮补发，伙伴无需重复发送/)

  // 第 2 轮：本轮无新事件 -> 自动补发成功，清空 pending-merge-notify.json，写入 merge-notify-sent.json，不重复唤醒伙伴
  const r2 = await runCindyTick({ events: [], stateDir, extraEnv })
  assert.equal(r2.code, 0, r2.stderr)
  const r2Lead = r2.dispatches.filter((d) => d.target_session_id === LOCAL_LEAD)
  assert.equal(r2Lead.length, 1)
  assert.equal(r2Lead[0].message, `praise-merge 已合并 ${REPO}#70`)
  assert.equal(r2.dispatches.filter((d) => d.target_session_id === PARTNER_SESSION).length, 0)
  assert.equal(existsSync(join(stateDir, 'pending-merge-notify.json')), false)
  assert.equal(existsSync(join(stateDir, 'merge-notify-sent.json')), true)
  assert.ok(JSON.parse(readFileSync(join(stateDir, 'merge-notify-sent.json'), 'utf8')).includes(toMergeDedupKey(ev)))
  assert.equal(r2.complete.mergeNotified, 1)

  // 第 3 轮：同一 (repo, pr, mergeSha/head) 再次出现 -> 去重，不再发送给 lead
  const r3 = await runCindyTick({ events: [ev], stateDir, extraEnv })
  assert.equal(r3.code, 0, r3.stderr)
  assert.equal(r3.dispatches.filter((d) => d.target_session_id === LOCAL_LEAD).length, 0)
  assert.equal(r3.complete.mergeNotified, undefined)
  assert.match(r3.dispatches.find((d) => d.target_session_id === PARTNER_SESSION).message, /此前已由脚本完成补关检查并直发通知本机 lead 会话（lead-local-1），伙伴无需重复发送/)
})

test('#321 SC2 伙伴唤醒失败但本机 lead 已发成功：下轮重派伙伴时不重复直发 lead 且仍告知伙伴无需重复发送', async () => {
  const stateDir = makeTempDir()
  writeReqFile(stateDir, '1-notify.json', {
    notify_session: `${SELF_DEV}::${LOCAL_LEAD}`,
    prs: [{ repo: REPO, number: 71 }],
  }, T0)
  const closeCmd = JSON.stringify([
    process.execPath, '-e',
    'const [repo, pr] = process.argv.slice(1); console.log(JSON.stringify({ repo, pr: Number(pr), closed: [], already_closed: [], failed: [] }))',
  ])
  const extraEnv = { PRAISE_MERGE_SELF_DEVICE: SELF_DEV, PRAISE_MERGE_CLOSE_ISSUES_CMD: closeCmd }
  const ev = { type: 'merged', repo: REPO, pr: 71, head: 'e'.repeat(40), mergeSha: 'f'.repeat(40) }

  // 第 1 轮：lead 直发成功，伙伴唤醒失败
  const r1 = await runCindyTick({ events: [ev], stateDir, extraEnv, failTargets: new Set([PARTNER_SESSION]) })
  assert.equal(r1.code, 1)
  assert.equal(r1.dispatches.filter((d) => d.target_session_id === LOCAL_LEAD).length, 1)

  // 第 2 轮：伙伴恢复，不再给 lead 重复发，且伙伴收到无需重复发送的说明
  const r2 = await runCindyTick({ events: [], stateDir, extraEnv })
  assert.equal(r2.code, 0, r2.stderr)
  assert.equal(r2.dispatches.filter((d) => d.target_session_id === LOCAL_LEAD).length, 0)
  const partnerMsg = r2.dispatches.find((d) => d.target_session_id === PARTNER_SESSION)?.message ?? ''
  assert.match(partnerMsg, /此前已由脚本完成补关检查并直发通知本机 lead 会话（lead-local-1），伙伴无需重复发送/)
})

// ---------- SC3：跨机透传伙伴 & 未登记 / 被无地址请求覆盖不发送 ----------

test('#321 SC3 跨机目标不调本机 sessions.dispatch，保留前缀写入伙伴消息；未登记与无地址覆盖不发送', async () => {
  const stateDir = makeTempDir()
  // PR 80：异机 lead
  writeReqFile(stateDir, '1-remote.json', {
    schema: 'praise-merge/notify@1',
    notify_session: REMOTE_LEAD,
    prs: [{ repo: REPO, number: 80 }],
  }, T0)
  // PR 81：旧登记带本机地址，但新请求不含 notify_session -> 不应回退旧登记
  writeReqFile(stateDir, '2-old-local.json', {
    schema: 'praise-merge/notify@1',
    notify_session: `${SELF_DEV}::${LOCAL_LEAD}`,
    prs: [{ repo: REPO, number: 81 }],
  }, T0 + MIN)
  writeReqFile(stateDir, '3-clear-81.json', {
    prs: [{ repo: REPO, number: 81 }],
  }, T0 + 2 * MIN)

  const closeMarker = join(makeTempDir(), 'close-called')
  const closeCmd = JSON.stringify([
    process.execPath, '-e',
    `require('fs').writeFileSync(${JSON.stringify(closeMarker)}, '1'); console.log(JSON.stringify({ closed: [], already_closed: [], failed: [] }))`,
  ])
  const events = [
    { type: 'merged', repo: REPO, pr: 80, head: '1'.repeat(40) },
    { type: 'merged', repo: REPO, pr: 81, head: '2'.repeat(40) },
    { type: 'merged', repo: REPO, pr: 82, head: '3'.repeat(40) }, // 完全未登记
  ]
  const res = await runCindyTick({
    events,
    stateDir,
    extraEnv: { PRAISE_MERGE_SELF_DEVICE: SELF_DEV, PRAISE_MERGE_CLOSE_ISSUES_CMD: closeCmd },
  })
  assert.equal(res.code, 0, res.stderr)
  // 只叫醒伙伴 1 次，不向任何 lead 调 sessions.dispatch
  assert.equal(res.dispatches.length, 1)
  assert.equal(res.dispatches[0].target_session_id, PARTNER_SESSION)
  assert.equal(existsSync(closeMarker), false, '非本机目标不触发本机直发路径的 closeLinkedIssues')
  assert.equal(res.complete.mergeNotified, undefined)

  const partnerMsg = res.dispatches[0].message
  assert.match(partnerMsg, new RegExp(`合入通知（${REPO}#80）：跨机 lead 会话，请先补关关联 issue 再用 send_to_session 通知 ${REMOTE_LEAD}`))
  assert.ok(!partnerMsg.includes(`${REPO}#81）：`), '被无地址请求覆盖的 PR 不产出通知指令')
  assert.ok(!partnerMsg.includes(`${REPO}#82）：`), '未登记 PR 不产出通知指令')
})

// ---------- 审查回归：runTick 双 merged 事件归并、重试跳过重复补关与上限/TTL、env.HOME 与 FLEET_SELF_ID ----------

test('#321 回归：runTick 单次合入产出的双 merged 事件（车道事件 + setStatus 无 sha 事件）只补关 1 次、直发 1 次、保留首次补关摘要', async () => {
  const stateDir = makeTempDir()
  writeReqFile(stateDir, '1-notify.json', {
    schema: 'praise-merge/notify@1',
    notify_session: `${SELF_DEV}::${LOCAL_LEAD}`,
    prs: [{ repo: REPO, number: 91 }],
  }, T0)

  const laneEv = { type: 'merged', repo: REPO, pr: 91, head: '1'.repeat(40), mergeSha: '2'.repeat(40) }
  const statusEv = { type: 'merged', repo: REPO, pr: 91, reason: `merged ${'2'.repeat(40)}` }

  let closeCount = 0
  const dispatched = []
  const fakeChannel = {
    async call(_method, params) {
      dispatched.push(params)
      return { target_session_id: params.target_session_id }
    },
  }

  const res = await dispatchMergeNotifications({
    channel: fakeChannel,
    stateDir,
    events: [laneEv, statusEv],
    partnerEvents: [laneEv],
    selfDeviceId: SELF_DEV,
    closeIssuesImpl: async ({ repo, pr }) => {
      closeCount += 1
      return closeCount === 1
        ? { repo, pr, closed: [`${repo}#910`], already_closed: [], failed: [] }
        : { repo, pr, closed: [], already_closed: [`${repo}#910`], failed: [] }
    },
  })

  assert.equal(closeCount, 1, '双 merged 事件只补关 1 次')
  assert.equal(dispatched.length, 1, '双 merged 事件只直发 1 次')
  assert.equal(res.notified, 1)
  assert.match(res.notes[0], /已补关 issue owner\/demo-repo#910/, '保留首次补关摘要不被覆盖')

  // 下轮即使再来一条无 sha 的伴生 merged 事件，也命中跨轮去重不再重发
  const r2 = await dispatchMergeNotifications({
    channel: fakeChannel,
    stateDir,
    events: [statusEv],
    partnerEvents: [statusEv],
    selfDeviceId: SELF_DEV,
    closeIssuesImpl: async () => {
      closeCount += 1
      return { closed: [], already_closed: [], failed: [] }
    },
  })
  assert.equal(closeCount, 1)
  assert.equal(dispatched.length, 1)
  assert.equal(r2.notified, 0)

  // 失败场景下双 merged 事件落盘 pending-merge-notify.json 也只有 1 条
  const failState = makeTempDir()
  writeReqFile(failState, '1-notify.json', { notify_session: `${SELF_DEV}::${LOCAL_LEAD}`, prs: [{ repo: REPO, number: 92 }] }, T0)
  const failLane = { type: 'merged', repo: REPO, pr: 92, head: '3'.repeat(40), mergeSha: '4'.repeat(40) }
  const failStatus = { type: 'merged', repo: REPO, pr: 92, reason: 'merged 4444' }
  const failChannel = { async call() { throw new Error('boom') } }
  await dispatchMergeNotifications({
    channel: failChannel,
    stateDir: failState,
    events: [failLane, failStatus],
    partnerEvents: [failLane],
    selfDeviceId: SELF_DEV,
    closeIssuesImpl: async () => ({ closed: [], already_closed: [], failed: [] }),
  })
  const pending = JSON.parse(readFileSync(join(failState, 'pending-merge-notify.json'), 'utf8'))
  assert.equal(pending.length, 1)
  assert.equal(pending[0].mergeSha, '4'.repeat(40))
  assert.equal(pending[0].issuesClosed, true)
  assert.equal(pending[0].attempts, 1)
})

test('#321 回归：重试跳过已成功的 closeLinkedIssues，且达到重试上限或 TTL 后停止重试并移出 pending', async () => {
  const stateDir = makeTempDir()
  writeReqFile(stateDir, '1-notify.json', {
    notify_session: `${SELF_DEV}::${LOCAL_LEAD}`,
    prs: [{ repo: REPO, number: 93 }],
  }, T0)
  const ev = { type: 'merged', repo: REPO, pr: 93, head: '5'.repeat(40), mergeSha: '6'.repeat(40) }
  let closeCalls = 0
  let dispatchCalls = 0
  const failingChannel = {
    async call() {
      dispatchCalls += 1
      throw new Error('ARCHIVED')
    },
  }
  const closeOk = async () => {
    closeCalls += 1
    return { closed: [`${REPO}#930`], already_closed: [], failed: [] }
  }

  // 第 1 次失败：调用 close 1 次，attempts=1，落盘 issuesClosed=true
  await dispatchMergeNotifications({ channel: failingChannel, stateDir, events: [ev], partnerEvents: [ev], selfDeviceId: SELF_DEV, closeIssuesImpl: closeOk, now: T0, maxAttempts: 3, retryTtlMs: 10 * MIN })
  assert.equal(closeCalls, 1)
  assert.equal(dispatchCalls, 1)
  assert.equal(existsSync(join(stateDir, 'pending-merge-notify.json')), true)

  // 第 2 次重试失败：跳过 closeLinkedIssues，attempts=2
  await dispatchMergeNotifications({ channel: failingChannel, stateDir, events: [], selfDeviceId: SELF_DEV, closeIssuesImpl: closeOk, now: T0 + MIN, maxAttempts: 3, retryTtlMs: 10 * MIN })
  assert.equal(closeCalls, 1, '首轮补关已成功，重试不再重复调 closeLinkedIssues')
  assert.equal(dispatchCalls, 2)
  assert.equal(existsSync(join(stateDir, 'pending-merge-notify.json')), true)

  // 第 3 次重试失败：达到 maxAttempts=3，移出 pending 不再无限重放
  const r3 = await dispatchMergeNotifications({ channel: failingChannel, stateDir, events: [], selfDeviceId: SELF_DEV, closeIssuesImpl: closeOk, now: T0 + 2 * MIN, maxAttempts: 3, retryTtlMs: 10 * MIN })
  assert.equal(closeCalls, 1)
  assert.equal(dispatchCalls, 3)
  assert.equal(r3.dropped, 1)
  assert.equal(existsSync(join(stateDir, 'pending-merge-notify.json')), false, '达重试上限后清空 pending')

  // TTL 过期场景
  const ttlState = makeTempDir()
  writeReqFile(ttlState, '1-notify.json', { notify_session: `${SELF_DEV}::${LOCAL_LEAD}`, prs: [{ repo: REPO, number: 94 }] }, T0)
  const ev94 = { type: 'merged', repo: REPO, pr: 94, head: '7'.repeat(40), mergeSha: '8'.repeat(40) }
  await dispatchMergeNotifications({ channel: failingChannel, stateDir: ttlState, events: [ev94], selfDeviceId: SELF_DEV, closeIssuesImpl: closeOk, now: T0, maxAttempts: 10, retryTtlMs: 5 * MIN })
  const before = dispatchCalls
  const rExpired = await dispatchMergeNotifications({ channel: failingChannel, stateDir: ttlState, events: [], selfDeviceId: SELF_DEV, closeIssuesImpl: closeOk, now: T0 + 6 * MIN, maxAttempts: 10, retryTtlMs: 5 * MIN })
  assert.equal(dispatchCalls, before, '超过 TTL 后不再调用 sessions.dispatch')
  assert.equal(rExpired.dropped, 1)
  assert.equal(existsSync(join(ttlState, 'pending-merge-notify.json')), false)
})

test('#321 回归：resolveSelfDeviceId 遵循 env.HOME，且显式 FLEET_SELF_ID 大小写不敏感、缺失时不误退回本机 host', () => {
  const fakeHome = makeTempDir()
  const cfgDir = makeConfigDir()
  const lvDir = join(fakeHome, '.config', 'ai-workspace')
  mkdirSync(lvDir, { recursive: true })
  writeFileSync(join(lvDir, 'local-values.json'), JSON.stringify({
    device_ids: { 'm4-pro': 'home-m4-id', m3max: 'home-m3-id' },
  }))

  assert.equal(
    resolveSelfDeviceId({ env: { HOME: fakeHome }, configDir: cfgDir, host: 'M4-PRO.local' }),
    'home-m4-id',
  )
  assert.equal(
    resolveSelfDeviceId({ env: { HOME: fakeHome, FLEET_SELF_ID: 'M3-MAX' }, configDir: cfgDir, host: 'M4-PRO.local' }),
    'home-m3-id',
  )
  assert.equal(
    resolveSelfDeviceId({ env: { HOME: fakeHome, FLEET_SELF_ID: 'unknown-device' }, configDir: cfgDir, host: 'M4-PRO.local' }),
    null,
    '显式 FLEET_SELF_ID 不在设备表时不误退回 host',
  )
})
