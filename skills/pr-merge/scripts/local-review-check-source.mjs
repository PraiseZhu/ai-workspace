// 登记只信派工会话在完成回报之后向宿主读回的记录，命令行摘要只用来交叉核对。
import { readFileSync } from 'node:fs'
import { assertIndependent, digestRoute, seat, verifyCandidate } from '../../approve-exec/scripts/lib/seat-check.mjs'

function objectValue(value) {
  if (typeof value !== 'string') return value
  try { return JSON.parse(value) } catch { return null }
}

// 只匹配宿主的 helper 工具，不把恰好提到 get_task_digest 的其他命令当作读取。
function digestTarget(raw) {
  const call = objectValue(raw)
  const tool = call?.mcpToolName || call?.toolName || call?.name
  if (!/^(?:mcp__cindy_helper__|mcp_cindy_helper_|(?:mcp:)?cindy_helper:)(?:call|run)_tool$/.test(tool)) return null
  const input = objectValue(call.input ?? call.arguments)
  if (input?.name !== 'get_task_digest') return null
  const id = objectValue(input.args ?? input.arguments)?.session_id
  return typeof id === 'string' ? id : null
}

// idle 可能只是回收进程。只认最新一次真实交卷，失败时不回退到旧的成功记录。
const SEND_TO_LEAD = /^(?:mcp__orca_worker_bridge__|mcp_orca_worker_bridge_|(?:mcp:)?orca_worker_bridge:)send_to_lead$/

export function hasCompletedReport(db, session, parseResult) {
  const hasId = db.prepare('PRAGMA table_info(messages)').all().some(col => col.name === 'tool_use_id')
  const calls = db.prepare(`SELECT content, rowid AS position, ${hasId ? 'tool_use_id' : 'NULL'} AS id
    FROM messages WHERE session_id=? AND role='tool_use' AND rewind_at IS NULL
      AND content LIKE '%send_to_lead%' ORDER BY created_at DESC, rowid DESC`)
  for (const row of calls.iterate(session)) {
    const call = objectValue(row.content)
    const name = call?.mcpToolName || call?.toolName || call?.name
    if (typeof name !== 'string' || !SEND_TO_LEAD.test(name)) continue
    if (objectValue(call.input ?? call.arguments)?.outcome !== 'done') return false
    if (!hasId) return true
    if (!row.id) return false
    const result = db.prepare(`SELECT content FROM messages WHERE session_id=? AND role='tool_result'
      AND rewind_at IS NULL AND tool_use_id=? AND rowid>? ORDER BY rowid DESC LIMIT 1`)
      .get(session, row.id, row.position)
    return parseResult(result?.content)?.ok === true
  }
  return false
}

// 新库用执行设备限定远端地址。旧记录没有设备信息时只能核对裸会话号。
export function workerAddress(worker) {
  const remote = worker.remote_session_id
  if (!remote) return worker.session_id
  const device = worker.execution_device_id?.trim()
  return device && device !== 'local' ? device + '::' + remote : remote
}

function *digestHistory(db, lead, id, after, parseResult) {
  const rows = db.prepare(`SELECT u.content AS request, r.content AS response, r.created_at AS time, u.rowid AS position
    FROM messages u LEFT JOIN messages r ON r.session_id=u.session_id AND r.role='tool_result'
      AND r.tool_use_id=u.tool_use_id AND r.rewind_at IS NULL AND r.rowid>u.rowid
    WHERE u.session_id=? AND u.role='tool_use' AND u.rewind_at IS NULL
      AND u.rowid>? AND u.content LIKE '%get_task_digest%' ORDER BY u.rowid DESC, r.rowid DESC`)
  for (const row of rows.iterate(lead, after)) {
    if (digestTarget(row.request) !== id) continue
    yield { result: parseResult(row.response), time: row.time, position: row.position }
  }
}

function latestDigest(db, lead, id, after, parseResult) {
  const [entry] = digestHistory(db, lead, id, after, parseResult)
  const result = entry?.result
  if (result?.ok === true && result.session_id === id && result.current_route?.provider_id) return entry
  throw new Error('请在回报后用 get_task_digest 重新读取实际作者、审查员和测试员，缺少可核实的宿主回执')
}

function linkedTo(result, ref) {
  return String(result.pr_status).split(';').some(line => line.trim().split(/\s+/)[1]?.toLowerCase() === ref.toLowerCase())
}

function exactRoute(a, b, fourth = 'effort') {
  return ['harness', 'model', 'provider_id', fourth].every(key =>
    typeof a?.[key] === 'string' && a[key].trim() && a[key] === b?.[key])
}

function authorEvidence(db, lead, latest, ref, raw, authors, parseResult) {
  const { session_id: id, current_route: current } = latest.result
  const same = authors.map(value => JSON.parse(value)).filter(item => item.session_id === id)
  const supplied = JSON.parse(raw).current_route
  if (same.length < 2 || exactRoute(supplied, current)) return { writer: current, origin: '最新回执' }
  if (!same.some(item => exactRoute(item.current_route, current))) throw new Error('缺少当前引擎的最新作者回执')
  for (const { result, position, time } of digestHistory(db, lead, id, 0, parseResult)) {
    if (result?.ok !== true || result.session_id !== id || !linkedTo(result, ref)) continue
    if (position < latest.position && exactRoute(supplied, result.current_route)) {
      return { writer: result.current_route, origin: '历史回执 ' + time }
    }
    // 宿主的切换端点带供应设备，不带档位。只登记端点能证明的字段。
    const from = result.last_route_change?.from
    if (exactRoute(supplied, from, 'provider_device_id') && (!('effort' in from) || exactRoute(supplied, from))) {
      return { writer: from, origin: 'effort' in from ? '换引擎记录' : '换引擎记录（宿主未提供档位）', endpoint: true }
    }
  }
  throw new Error('会话回执与宿主实际来源不符，找不到旧作者的宿主记录')
}

export function verifySource(db, worker, receipts, route, after, parseResult) {
  const { lead_session_id: lead, session_id: local, remote_session_id: remote, role } = worker
  const authorId = JSON.parse(receipts['author-digest']).session_id
  // 本地代理会话和远端执行会话都不能作为作者，地址前缀不能改变身份。
  if ([local, remote].includes(authorId.split('::').at(-1))) throw new Error('审测会话不能是作者本人')
  const parent = db.prepare('SELECT agent_kind AS harness, model FROM sessions WHERE id=?').get(lead)
  const controller = seat(parent, '派工主控')
  const latest = latestDigest(db, lead, authorId, after, parseResult)
  const author = latest.result
  if (/^lead-/i.test(String(author.title ?? '').trim()) || author.current_route.model_group?.id === 'praise-decide') {
    throw new Error('多单主控不能代替实际作者，请读取写代码的执行会话')
  }
  const ref = receipts.repo.split('/')[1] + '#' + receipts.pr
  if (!linkedTo(author, ref)) {
    throw new Error('实际作者回执未关联当前 PR')
  }
  const actorId = workerAddress(worker)
  const actor = latestDigest(db, lead, actorId, after, parseResult).result
  if ('phase' in actor && !['finished', 'idle', 'completed'].includes(actor.phase)) {
    throw new Error(role + ' 回执阶段未完成')
  }
  const actual = actor.current_route
  const { writer, origin, endpoint } = authorEvidence(db, lead, latest, ref, receipts['author-digest'], receipts.authors, parseResult)
  for (const [key, result] of [['author', { session_id: authorId, current_route: writer }], [role, actor]]) {
    const raw = receipts[key + '-digest']
    if (key === 'tester' && !raw) continue
    const claimed = digestRoute(raw, key, result.session_id)
    const observed = seat(result.current_route)
    const supplied = JSON.parse(raw).current_route
    if (key === 'author' && endpoint) continue // 上面已逐项核对宿主端点
    if (claimed.model !== observed.model || claimed.harness !== observed.harness ||
        ['provider_id', 'effort'].some(field => field in supplied && supplied[field] !== result.current_route[field])) {
      throw new Error('会话回执与宿主实际来源不符，切模后请重新核对')
    }
  }
  if (role === 'reviewer') assertIndependent(writer, actual)
  for (const [id, observed] of [[authorId, author.current_route], [actorId, actual]]) {
    const localSeat = db.prepare('SELECT agent_kind AS harness, model FROM sessions WHERE id=?').get(id)
    // 远端会话只有派工方读回的宿主记录，没有本地会话行。
    if (!localSeat && (id === authorId || remote)) continue
    const current = seat(localSeat, role)
    const result = seat(observed, role)
    if (current.harness !== result.harness || current.model !== result.model) {
      throw new Error('宿主会话已切模，请重新核对实际来源')
    }
  }
  const group = route.route
  // 远端模型来源的回读可能不附组名；仍需派工记录和实际候选双重匹配。
  const remoteProvider = actual.source_kind === 'device' && actual.model_group == null && actual.provider_device_id
  if (route.mode === 'model_group' && !remoteProvider && (actual.model_group?.id ?? actual.model_group) !== group) {
    throw new Error('实际来源与宿主派工路由不符')
  }
  const config = JSON.parse(readFileSync(new URL('../../../sync/model-groups.routes.json', import.meta.url), 'utf8'))
  verifyRoutedCandidate(actual, route, config)
  return { origin, identity: [lead, controller, authorId, writer.harness, writer.model, writer.provider_id, writer.effort, writer.provider_device_id,
    actorId, actual.harness, actual.model, actual.provider_id, actual.effort, group] }
}

export function verifyRoutedCandidate(actual, route, { routes, modelEfforts }) {
  const group = route.route
  if (!modelEfforts[actual.model]?.includes(actual.effort)) throw new Error('实际型号不支持所报强度，需排队等待合格来源')
  if (route.mode === 'user_override') {
    if (route.model !== actual.model || (route.agent && seat({ harness: route.agent, model: route.model }).harness !== seat(actual).harness) ||
        (route.provider && route.provider !== actual.provider_id)) throw new Error('实际来源与点名派工不符')
    // 点名审查允许选择已知来源支持的其他型号。测试员仍须匹配具体候选。
    const candidates = routes.filter(r => r.id.startsWith('praise-')).flatMap(r => r.candidates)
    verifyCandidate(actual, group, [{ id: group, candidates }], { namedReview: true })
  } else {
    verifyCandidate(actual, group, routes)
  }
}
