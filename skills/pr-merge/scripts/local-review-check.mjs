import { hasCompletedReport, verifySource, workerAddress } from './local-review-check-source.mjs'
import { assertIndependent, digestRoute, seat } from '../../approve-exec/scripts/lib/seat-check.mjs'
import { interruptibleExec, sweepTemporary } from '../../approve-exec/scripts/verify-pr.mjs'
import { isMain } from '../../approve-exec/scripts/lib/common.mjs'
import { setTimeout as delay } from 'node:timers/promises'
import { execFileSync } from 'node:child_process'
import { basename, join } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { livePull, pullQuery, reviewBinding, computeReviewRoute, HANDTEST_ROUTE, TEST_ROUTE } from './review-packets.mjs'
import { sign } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { appDefinition, getInstallationToken, INSTALLATION_OWNERS } from '../../approve-exec/scripts/lib/app-token.mjs'
import { ghEnvFor, personalGhEnv } from '../../approve-exec/scripts/lib/github.mjs'
import { isRegressionIssue, MANUAL_LAYERS, sectionText, splitSections, toScList } from '../../approve-exec/scripts/lib/issue.mjs'

export const GH_APP = 'PraiseWatch'
const APP_ID = 5356740
const WATCH_PREFIX = appDefinition(GH_APP)?.envPrefix ?? 'EXAMPLE_APP_WATCH'
const APP_ID_ENV = `${WATCH_PREFIX}_APP_ID`
const APP_KEY_ENV = `${WATCH_PREFIX}_APP_KEY`
const CHECK_NAME = 'local-review'
const SHA = /^[0-9a-f]{40}$/
const PAGE_SIZE = 100
const REVIEWED_TIERS = new Set(['single', 'full'])
const TIER_LABELS = new Set(['审查:免审', '审查:单审', '审查:单审+e2e'])

function parseArgs([action, ...args]) {
  const allowed = action === 'read'
    ? ['repo', 'pr']
    : ['repo', 'pr', 'head', 'tier', 'reviewer', 'tester', 'ce-ack', 'upstream', 'author-digest', 'reviewer-digest', 'tester-digest', 'user-override-quote', 'user-override-at', 'user-override-role']
  if (!['read', 'write'].includes(action)) throw new Error('用法：read|write --repo <owner/repo> --pr <号>')
  const options = {}
  const extraAuthors = []
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index].slice(2)
    // 第一份仍绑定派工报告、决定审查阶梯。追加回执只能参与冲突核对。
    if (args[index] === '--author-digest' && key in options && args[index + 1]) {
      extraAuthors.push(args[index + 1])
      continue
    }
    if (!args[index].startsWith('--') || !allowed.includes(key) || key in options || !args[index + 1]) {
      throw new Error('参数无效；write 另需 --head <sha> --tier <single|full> 和 --reviewer <worker id>')
    }
    options[key] = args[index + 1]
  }
  if (!/^[a-z\d][a-z\d-]*\/[a-z\d_.-]+$/i.test(options.repo ?? '') ||
      ['/.', '/..'].some((suffix) => options.repo.endsWith(suffix)) ||
      !/^[1-9]\d*$/.test(options.pr ?? '')) {
    throw new Error('要 --repo <owner/repo> 和 --pr <号>')
  }
  if (action === 'write' && (!SHA.test(options.head ?? '') || !REVIEWED_TIERS.has(options.tier))) {
    throw new Error('write 要 --head <40 位 sha> 和 --tier <single|full>')
  }
  const userOverride = action === 'write'
    ? parseUserOverride({
      quote: options['user-override-quote'],
      at: options['user-override-at'],
      role: options['user-override-role'],
      tier: options.tier,
      hasTester: Boolean(options.tester),
    })
    : null
  const upstream = options.upstream?.split(',') ?? null
  if (upstream && !upstream.every(sha => SHA.test(sha))) throw new Error('上游版本必须为逗号分隔的完整提交')
  return { action, ...options, userOverride, upstream, extraAuthors }
}

const hasInstalledOwner = (owner) => INSTALLATION_OWNERS.some((item) => item.toLowerCase() === String(owner ?? '').toLowerCase())

function resolveAppToken(owner, options) {
  if (!hasInstalledOwner(owner)) {
    const error = new Error(`${options.app} App 没有 owner ${owner} 的安装`)
    error.code = 'MISSING_INSTALLATION'
    throw error
  }
  return getInstallationToken(owner, options)
}

function repoFromApiPath(path) {
  const match = /^\/?repos\/([\w.-]+\/[\w.-]+)(?:\/|$|\?)/.exec(String(path ?? ''))
  return match ? match[1] : ''
}

export function createGhGet({ exec = execFileSync, env = process.env, getToken } = {}) {
  const envCache = new Map()
  return (path, { paginate = false } = {}) => {
    const number = /\/pulls\/(\d+)$/.exec(path)?.[1]
    const args = ['api', '--hostname', 'github.com', number ? 'graphql' : path]
    if (paginate) args.push('--paginate', '--slurp')
    const repo = repoFromApiPath(path)
    if (number) args.push('-f', 'query=' + pullQuery(repo, number))
    const owner = repo.split('/')[0]
    let childEnv
    if (!owner) {
      process.stderr.write('personal_fallback: unknown_owner\n')
      childEnv = personalGhEnv(env)
    } else {
      const key = `${owner.toLowerCase()}\0${repo.toLowerCase()}`
      if (!envCache.has(key)) {
        envCache.set(key, ghEnvFor(owner, { app: GH_APP, repository: repo, env, getToken: getToken ?? resolveAppToken }))
      }
      childEnv = envCache.get(key)
    }
    try {
      const response = JSON.parse(exec('gh', args, {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000, env: childEnv,
      }))
      return number ? livePull(response) : response
    } catch {
      throw new Error('gh api 读取 PR 或检查失败；请核对 GitHub 登录与仓库读取权限')
    }
  }
}

const ghGet = createGhGet()

const RETRY_DELAYS = [100, 200]
const TRANSIENT_CODES = new Set(['UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN'])

async function github(fetcher, method, path, token, body) {
  const request = {
    method,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'Content-Type': 'application/json',
      // runChecks blocks the event loop past GitHub's idle timeout.
      Connection: 'close',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'error',
  }
  const label = `GitHub API ${method} ${path}`
  for (let attempt = 0; ; attempt++) {
    if (attempt) await delay(RETRY_DELAYS[attempt - 1])
    const canRetry = attempt < RETRY_DELAYS.length
    let response
    try {
      response = await fetcher(`https://api.github.com${path}`, { ...request, signal: AbortSignal.timeout(30_000) })
      if (response.ok) return await response.json()
    } catch (error) {
      const code = error?.cause?.code ?? error?.code
      if (canRetry && TRANSIENT_CODES.has(code)) continue
      if (response && error instanceof SyntaxError) throw new Error(`${label} 未返回有效 JSON`)
      const reason = /^[A-Z][A-Z0-9_]{1,48}$/.test(code) ? code : error?.name === 'TimeoutError' ? 'TimeoutError' : '网络异常'
      throw new Error(`${label} 请求失败或超时：${reason}`)
    }
    await response.body?.cancel().catch(() => {})
    if (canRetry && (method === 'GET' || path === '/graphql') && [502, 503, 504].includes(response.status)) continue
    throw new Error(`${label} 返回 HTTP ${response.status}`)
  }
}

async function appToken(fetcher, env, repo) {
  const prefix = appDefinition(GH_APP)?.envPrefix ?? 'EXAMPLE_APP_WATCH'
  const idEnv = `${prefix}_APP_ID`
  const keyEnv = `${prefix}_APP_KEY`
  const isPlaceholder = !prefix || /<[^>]+>/.test(prefix) || prefix.startsWith('EXAMPLE_APP_')
  for (const name of [idEnv, keyEnv]) {
    if (!env[name]?.trim()) {
      if (isPlaceholder) {
        throw new Error('未配置 PraiseWatch 凭证键名前缀（请在本机 ~/.config/ai-workspace/local-values.json 的 secret_names.github_app_prefix_praisewatch 中设置）')
      }
      throw new Error(`缺少环境变量 ${name}`)
    }
  }
  if (env[idEnv] !== String(APP_ID)) throw new Error(`${idEnv} 必须是 PraiseWatch App ID ${APP_ID}`)
  const now = Math.floor(Date.now() / 1000)
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const payload = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ iat: now - 60, exp: now + 540, iss: APP_ID })}`
  let jwt
  try {
    jwt = `${payload}.${sign('RSA-SHA256', Buffer.from(payload), env[keyEnv]).toString('base64url')}`
  } catch {
    throw new Error(`${keyEnv} 无法签发 GitHub App JWT`)
  }
  const installation = await github(fetcher, 'GET', `/repos/${repo}/installation`, jwt)
  if (!Number.isSafeInteger(installation?.id) || installation.id <= 0) {
    throw new Error('GitHub API 未返回有效的 PraiseWatch 安装编号')
  }
  const token = await github(fetcher, 'POST', `/app/installations/${installation.id}/access_tokens`, jwt, {
    repositories: [repo.split('/')[1]],
    permissions: { checks: 'write', issues: 'read', pull_requests: 'read' },
  })
  if (typeof token?.token !== 'string' || !token.token.trim()) throw new Error('GitHub API 未返回安装令牌')
  return token.token
}

const marker = 'review-evidence: '

function changedPaths(repoDir, before, after) {
  const git = (...args) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  git('merge-base', '--is-ancestor', before, after)
  return git('diff', '--no-renames', '--name-only', '-z', before, after).split('\0').filter(Boolean)
}

function readEvidence(result, summary, pull, repo, pr, compare) {
  const lines = String(summary ?? '').split('\n').filter(line => line.startsWith(marker))
  if (!lines.length) return result
  const target = { ref: pull.base?.ref, sha: pull.base?.sha }
  const info = { ...result, target, mergedSha: pull.merged === true ? pull.merge_commit_sha : null }
  const stale = (reason, affected = null) => ({ ...info, conclusion: null, stale: true, refresh: 'base', reason, affected })
  let record
  try { record = JSON.parse(lines[0].slice(marker.length)) } catch { return stale('受测记录损坏') }
  if (lines.length !== 1 || record?.version !== 1 || record.repo !== repo || record.pr !== Number(pr) || record.head !== result.head ||
      record.tested?.sha !== result.head || record.tested.kind !== 'head' ||
      !SHA.test(record.base?.sha) || !record.base.ref || !SHA.test(target.sha)) return stale('受测版本缺失或不符')
  info.evidence = record
  if (result.status !== 'completed' || result.conclusion !== 'success') return { ...info, conclusion: null }
  if (record.base.ref !== target.ref) return stale('目标分支已变化')
  if (record.base.sha === target.sha) return info
  let paths
  try { paths = compare(record.base.sha, target.sha) } catch { return stale('基线变化，影响未知') }
  // 仅复用未触及本次审查路径的独立说明。
  if (!Array.isArray(paths) || typeof record.notesTouched !== 'boolean') return stale('基线变化，影响未知')
  const affected = paths.filter(path => !/^docs\/notes\/[\w.-]+\.md$/.test(path) || record.notesTouched)
  return affected.length ? stale('基线变化，重验关联项和原必测项', affected) : { ...info, unrelated: paths }
}

function prHead(pull) {
  const head = pull?.head?.sha
  if (!SHA.test(head ?? '')) throw new Error('GitHub API 未返回有效的 PR head')
  return head
}

async function latestCheck(get, repoPath, head) {
  let latest
  for (let page = 1; ; page += 1) {
    const list = await get(`${repoPath}/commits/${head}/check-runs?check_name=${CHECK_NAME}&filter=all&per_page=${PAGE_SIZE}&page=${page}`)
    if (!Array.isArray(list?.check_runs)) throw new Error('GitHub API 未返回有效的检查列表')
    for (const check of list.check_runs) {
      if (check?.name !== CHECK_NAME || check.app?.id !== APP_ID || check.head_sha !== head) continue
      if (!Number.isSafeInteger(check.id) || check.id <= 0) throw new Error('PraiseWatch 检查编号无效')
      if (!latest || check.id > latest.id) latest = check
    }
    if (list.check_runs.length < PAGE_SIZE) break
  }
  if (!latest) return null
  const tier = /^tier=(none|single|full)$/.exec(latest.external_id ?? '')?.[1]
  if (!tier || typeof latest.status !== 'string') throw new Error('最新 PraiseWatch local-review 的档位或状态无效')
  return { check: latest, tier }
}

async function staleReason(get, issuePath, check) {
  const checkTime = Date.parse(check.started_at ?? check.completed_at)
  if (!Number.isFinite(checkTime)) return '无法核对检查时间'

  let pages
  try {
    pages = await get(`${issuePath}/events?per_page=${PAGE_SIZE}`, { paginate: true })
  } catch {
    return '无法完整读取档位标签事件'
  }
  if (!Array.isArray(pages) || !pages.length || !pages.every(Array.isArray)) {
    return '无法完整读取档位标签事件'
  }
  let uncertainTime = false
  for (const page of pages) {
    for (const entry of page) {
      if (typeof entry?.event !== 'string') return '无法完整读取档位标签事件'
      if (entry.event !== 'labeled' && entry.event !== 'unlabeled') continue
      if (typeof entry.label?.name !== 'string') return '无法完整读取档位标签事件'
      if (!TIER_LABELS.has(entry.label.name)) continue
      const eventTime = Date.parse(entry.created_at)
      if (eventTime > checkTime) return '档位标签在检查之后有变化'
      if (!Number.isFinite(eventTime) || eventTime === checkTime) uncertainTime = true
    }
  }
  return uncertainTime ? '无法核对档位标签与检查的先后顺序' : null
}

const TEST_ROUTES = [TEST_ROUTE, HANDTEST_ROUTE]
const REVIEW_LADDERS = [
  ['praise-review-light', 'praise-review', 'praise-review-deep'],
  ['praise-review-light-agy', 'praise-review-agy', 'praise-review-deep-agy'],
]
const MISSING_ROUTE_LINE_RE = /^跨机缺路由：([A-Za-z0-9\u4e00-\u9fa5._-]+(?: [A-Za-z0-9\u4e00-\u9fa5._-]+)*)\s+无\s+((?:praise|video)-[a-z0-9-]+)$/
const HEX64_RE = /^[a-f0-9]{64}$/i

function allowedReviewRoutes(expectedRoute) {
  for (const ladder of REVIEW_LADDERS) {
    const idx = ladder.indexOf(expectedRoute)
    if (idx !== -1) return ladder.slice(idx)
  }
  return expectedRoute ? [expectedRoute] : []
}

const OVERRIDE_ROLES = new Set(['reviewer', 'tester', 'both'])

function parseUserOverride({ quote, at, role, tier, hasTester = false } = {}) {
  const q = String(quote ?? '').trim()
  const t = String(at ?? '').trim()
  const r = role === undefined ? '' : String(role).trim()
  if (!q && !t) {
    if (quote !== undefined || at !== undefined || role !== undefined) {
      throw new Error('用户点名型号例外必须同时提供非空的用户原话（--user-override-quote）和时间（--user-override-at），缺一不可')
    }
    return null
  }
  if (!q || !t) {
    throw new Error('用户点名型号例外必须同时提供用户原话（--user-override-quote）和时间（--user-override-at），缺一不可')
  }
  if (!/\d{4}[-/]\d{1,2}[-/]\d{1,2}/.test(t) || Number.isNaN(Date.parse(t))) {
    throw new Error(`用户点名型号例外的时间格式无效（需合法的日期时间，如 2026-12-23T10:30:00+08:00），当前：${t}`)
  }
  if (r && !OVERRIDE_ROLES.has(r)) {
    throw new Error(`--user-override-role 只能是 reviewer / tester / both，当前：${r}`)
  }
  if (tier === 'full' && hasTester) {
    if (!r) {
      throw new Error('full 档同时有审查员与测试员时，用户点名例外必须传 --user-override-role <reviewer|tester|both> 明确豁免哪一侧')
    }
    return { quote: q, at: t, role: r }
  }
  if (r === 'tester') {
    throw new Error('当前无测试员，--user-override-role 不能为 tester')
  }
  return { quote: q, at: t, role: r || 'reviewer' }
}

function cindyDirs() {
  const root = process.platform === 'darwin' ? join(homedir(), 'Library/Application Support')
    : process.platform === 'win32' ? process.env.APPDATA : process.env.XDG_CONFIG_HOME || join(homedir(), '.config')
  return ['CindyGlobal', 'Cindy'].map(name => join(root, name)).filter(existsSync)
}

function extractWorkerDispatches(rawContent) {
  let obj
  try { obj = JSON.parse(String(rawContent ?? '')) } catch { return [] }
  if (!obj || typeof obj !== 'object') return []
  const rawName = String(obj.mcpToolName || obj.toolName || obj.name || '')
  let input = obj.input ?? obj.arguments ?? {}
  if (typeof input === 'string') {
    try { input = JSON.parse(input) } catch { input = {} }
  }
  let tool = rawName.split(/(?:__|:)/).at(-1) ?? ''
  if (tool === 'run_tool' && typeof input?.name === 'string') {
    tool = input.name
    input = input.arguments ?? {}
    if (typeof input === 'string') {
      try { input = JSON.parse(input) } catch { input = {} }
    }
  }
  const toItem = (w) => ({
    role: String(w?.role ?? '').trim(),
    label: String(w?.label ?? '').trim(),
    model_group: String(w?.model_group ?? '').trim(),
    effort: w?.effort,
    agent: String(w?.agent ?? '').trim(),
    provider: String(w?.provider_id ?? '').trim(),
    model: String(w?.model ?? '').trim(),
    target_device: String(w?.execution_device_id ?? '').trim(),
    message: String(w?.initial_task ?? w?.task ?? w?.message ?? ''),
  })
  if (tool === 'create_worker') return [toItem(input)]
  if (tool === 'create_workers' && Array.isArray(input?.workers)) return input.workers.map(toItem)
  return []
}

function readToolResultText(db, sessionId, toolUseId, msgCols) {
  if (!toolUseId || !msgCols.has('tool_use_id')) return null
  const row = db.prepare(`SELECT content FROM messages
    WHERE session_id=? AND role='tool_result' AND tool_use_id=? LIMIT 1`).get(sessionId, toolUseId)
  return row ? String(row.content ?? '') : null
}

function parseToolResultPayload(resText) {
  if (!resText) return null
  const trimmed = String(resText).trim()
  if (!trimmed || trimmed.startsWith('<tool_use_error>')) return { failed: true }
  let obj
  try { obj = JSON.parse(trimmed) } catch { return null }
  if (Array.isArray(obj)) {
    const textPart = obj.find((p) => p && typeof p.text === 'string')
    return textPart ? parseToolResultPayload(textPart.text) : null
  }
  if (!obj || typeof obj !== 'object') return null
  if (obj.ok === false || obj.is_error === true || obj.isError === true) return { failed: true }
  if (obj.type === 'tool_result_compacted') return { compacted: true }
  if (typeof obj.content === 'string' && !('results' in obj) && !('worker_id' in obj)) {
    return parseToolResultPayload(obj.content)
  }
  return obj
}

function entryMatchesWorker(entry, worker) {
  if (!entry || typeof entry !== 'object') return false
  const ids = [entry.worker_id, entry.workerId, entry.id].filter(Boolean).map(String)
  if (worker.id && ids.includes(String(worker.id))) return true
  const sids = [entry.worker_session_id, entry.session_id, entry.sessionId, entry.remote_session_id].filter(Boolean).map(String)
  if (worker.session_id && sids.includes(String(worker.session_id))) return true
  if (worker.remote_session_id && sids.includes(String(worker.remote_session_id))) return true
  return false
}

function pickBatchItem(items, resultEntry, resultIndex, resultCount, workerLabel) {
  const byLabel = (lbl) => {
    const clean = String(lbl ?? '').trim().toLowerCase()
    if (!clean) return null
    const hits = items.filter((it) => it.label && it.label.toLowerCase() === clean)
    return hits.length === 1 ? hits[0] : null
  }
  if (resultCount === items.length && resultIndex >= 0 && resultIndex < items.length) {
    const item = items[resultIndex]
    const resLabel = String(resultEntry?.label ?? '').trim().toLowerCase()
    if (!resLabel || !item.label || resLabel === item.label.toLowerCase()) return item
  }
  return byLabel(resultEntry?.label) ?? byLabel(workerLabel)
}

function findWorkerBatchState(db, worker) {
  let binding = null
  const closedOtherBatches = new Set()
  const rows = db.prepare(`SELECT content FROM messages
    WHERE session_id=? AND role='tool_result' AND content LIKE '%creation_batches%'
    ORDER BY created_at DESC, rowid DESC`).all(worker.lead_session_id)
  for (const row of rows) {
    const payload = parseToolResultPayload(row.content)
    const batches = Array.isArray(payload?.creation_batches) ? payload.creation_batches : []
    for (const batch of batches) {
      const batchId = typeof batch?.batch_id === 'string' ? batch.batch_id.trim() : ''
      if (!batchId || !Array.isArray(batch.results)) continue
      const idx = batch.results.findIndex((r) => entryMatchesWorker(r, worker))
      if (idx !== -1) {
        if (!binding) {
          binding = { batchId, resultEntry: batch.results[idx], resultIndex: idx, resultCount: batch.results.length }
        }
      } else if (batch.status === 'completed') {
        closedOtherBatches.add(batchId)
      }
    }
  }
  return { binding, closedOtherBatches }
}

function findWorkerDispatch(db, worker, role) {
  const msgCols = new Set(db.prepare('PRAGMA table_info(messages)').all().map((c) => c.name))
  if (!msgCols.has('session_id') || !msgCols.has('role') || !msgCols.has('content')) return null
  const toolUseIdExpr = msgCols.has('tool_use_id') ? 'tool_use_id' : 'NULL AS tool_use_id'
  const createdExpr = msgCols.has('created_at') ? 'created_at' : '0 AS created_at'
  const { binding: batchBinding, closedOtherBatches } = findWorkerBatchState(db, worker)
  const rows = db.prepare(`SELECT content, ${toolUseIdExpr}, ${createdExpr} FROM messages
    WHERE session_id=? AND role='tool_use' AND content LIKE '%create_worker%'
    ORDER BY created_at DESC, rowid DESC`).all(worker.lead_session_id)

  const fallbacks = []
  for (const row of rows) {
    const items = extractWorkerDispatches(row.content)
    if (!items.length) continue
    const resText = readToolResultText(db, worker.lead_session_id, row.tool_use_id, msgCols)
    const payload = parseToolResultPayload(resText)
    if (payload?.failed) continue
    const delta = (worker.created_at && row.created_at) ? Number(worker.created_at) - Number(row.created_at) : Infinity
    const isAfter = delta < 0

    // 1) 优先按回执里的 worker 编号、会话编号或 list_workers 终态 batch_id 精确定位，不再要求角色名与宿主归一化后的 role 一致
    if (Array.isArray(payload?.results)) {
      const idx = payload.results.findIndex((r) => entryMatchesWorker(r, worker))
      if (idx !== -1) {
        // 编号命中该批但无法精确对到具体某一项时直接拒绝，绝不拿同批另一项顶替
        return pickBatchItem(items, payload.results[idx], idx, payload.results.length, worker.label)
      }
      const batchId = typeof payload.batch_id === 'string' ? payload.batch_id.trim() : ''
      if (batchId && batchBinding && batchId === batchBinding.batchId) {
        return pickBatchItem(items, batchBinding.resultEntry, batchBinding.resultIndex, batchBinding.resultCount, worker.label)
      }
      if (batchId && closedOtherBatches.has(batchId)) continue
      // 异步分批创建且无 list_workers 终态记录时，与压缩回执同分（40），排除晚于创建的派工并按时间邻近度优先当前派工
      const wLabel = String(worker.label ?? '').trim().toLowerCase()
      const pendingIdxs = payload.results
        .map((r, i) => ({ r, i }))
        .filter(({ r }) => ['creating', 'pending'].includes(String(r?.status ?? '').toLowerCase()))
      if (!isAfter && wLabel && pendingIdxs.length > 0) {
        const labelMatches = pendingIdxs.filter(({ r }) => String(r?.label ?? '').trim().toLowerCase() === wLabel)
        if (labelMatches.length === 1) {
          const { r, i } = labelMatches[0]
          const picked = pickBatchItem(items, r, i, payload.results.length, worker.label)
          if (picked) {
            fallbacks.push({ item: picked, score: 40, delta, created_at: Number(row.created_at) || 0 })
          }
        }
      }
      continue
    }
    if (payload && !payload.compacted) {
      if (entryMatchesWorker(payload, worker)) {
        return items.length === 1 ? items[0] : pickBatchItem(items, payload, -1, 0, worker.label)
      }
      if (payload.worker_id || payload.workerId || payload.worker_session_id || payload.session_id) continue
    }
    const rawIdHit = Boolean(resText && !payload?.compacted && (
      (worker.id && resText.includes(String(worker.id)))
      || (worker.session_id && resText.includes(String(worker.session_id)))
    ))
    if (rawIdHit) {
      if (items.length === 1) return items[0]
      return pickBatchItem(items, null, -1, 0, worker.label)
    }

    // 2) 回执被压缩或缺失时的降级：排除明确晚于 Worker 创建的派工，多成员批次仅认大小写不敏感的唯一标签命中，不猜测
    if (isAfter) continue
    const wLabel = String(worker.label ?? '').trim().toLowerCase()
    const labelHits = wLabel ? items.filter((it) => it.label && it.label.toLowerCase() === wLabel) : []
    if (labelHits.length === 1) {
      fallbacks.push({ item: labelHits[0], score: 40, delta, created_at: Number(row.created_at) || 0 })
    } else if (items.length === 1 && (!wLabel || !items[0].label)) {
      const score = items[0].role === role ? 10 : 5
      fallbacks.push({ item: items[0], score, delta, created_at: Number(row.created_at) || 0 })
    }
  }
  if (!fallbacks.length) return null
  fallbacks.sort((a, b) => (b.score - a.score) || (a.delta - b.delta) || (b.created_at - a.created_at))
  return fallbacks[0].item
}

function findMissingRouteException(message, expectedRoutes) {
  for (const rawLine of String(message ?? '').split(/\r?\n/)) {
    const m = MISSING_ROUTE_LINE_RE.exec(rawLine.trim())
    if (!m || HEX64_RE.test(m[1])) continue
    const routeId = m[2].toLowerCase()
    if (expectedRoutes.includes(routeId)) return { device: m[1], routeId }
  }
  return null
}

function configuredFallback(item, expectedRoutes, authors) {
  const { routes } = JSON.parse(readFileSync(new URL('../../../sync/model-groups.routes.json', import.meta.url), 'utf8'))
  for (const id of expectedRoutes) {
    const candidates = routes.find(r => r.id === id)?.candidates ?? []
    const match = candidates.find(c => c.tier === 'fallback' && c.agentKind === item.agent &&
      c.providerId === item.provider && c.model === item.model && c.effort && c.effort === item.effort)
    if (!match) continue
    const primary = candidates.filter(c => c.tier !== 'fallback')
    if (primary.length && primary.every(c => {
      const main = seat({ harness: c.agentKind, model: c.model })
      return authors.some(a => a.model === main.model || a.harness === main.harness)
    })) return { mode: 'configured_fallback', route: id, candidate: match }
  }
}

export function verifyWorkerRoute({ db, worker, role, authors = [], expectedRoutes, exactRoutes = expectedRoutes, userOverride }) {
  const roleLabel = role === 'reviewer' ? '审查员' : '测试员'
  const expectedText = expectedRoutes.join(' 或 ')
  const item = findWorkerDispatch(db, worker, role)
  if (!item) {
    throw new Error(`未找到${roleLabel}的宿主派工记录，必须传 model_group: ${expectedText}`)
  }
  if (item.model_group) {
    if (!expectedRoutes.includes(item.model_group)) {
      throw new Error(`${roleLabel}走了错误路由 ${item.model_group}，应传 model_group: ${expectedText}`)
    }
    return { mode: 'model_group', route: item.model_group }
  }
  if (userOverride) {
    return { mode: 'user_override', override: userOverride, model: item.model, agent: item.agent, provider: item.provider }
  }
  const target = String(item.target_device || worker.execution_device_id || '').trim()
  const isRemote = (Boolean(target) && target.toLowerCase() !== 'local') || Boolean(worker.remote_session_id)
  const fallback = findMissingRouteException(item.message, exactRoutes)
  if (isRemote && fallback) {
    return { mode: 'remote_missing_route', route: fallback.routeId, targetDevice: fallback.device }
  }
  if (role === 'reviewer' && authors.length) {
    const configured = configuredFallback(item, expectedRoutes, authors)
    if (configured) return configured
  }
  const actualDesc = item.model ? `直接指定型号 ${item.model}` : '未传 model_group'
  const copyHint = exactRoutes.map((r) => `跨机缺路由：<目标机> 无 ${r}`).join(' 或 ')
  if (isRemote) {
    throw new Error(`${roleLabel}未走智能路由（${actualDesc}），必须传 model_group: ${expectedText}；若目标电脑无该路由，须在派工消息单独一行写明「${copyHint}」`)
  }
  const hasLine = String(item.message ?? '').split(/\r?\n/).some((line) => MISSING_ROUTE_LINE_RE.test(line.trim()))
  const localNote = hasLine ? '（本机派工不适用跨机缺路由例外）' : ''
  throw new Error(`${roleLabel}未走智能路由（${actualDesc}）${localNote}，必须传 model_group: ${expectedText}`)
}

function workerReport(db, id, role, head, receipts, routeContext) {
  const workerCols = new Set(db.prepare('PRAGMA table_info(orca_workers)').all().map((c) => c.name))
  const extraSelect = [
    workerCols.has('remote_session_id') ? 'w.remote_session_id' : 'NULL AS remote_session_id',
    workerCols.has('label') ? 'w.label' : 'NULL AS label',
    workerCols.has('execution_device_id') ? 'w.execution_device_id' : 'NULL AS execution_device_id',
    workerCols.has('created_at') ? 'w.created_at' : 'NULL AS created_at',
  ].join(', ')
  const worker = db.prepare(`SELECT w.id, w.role, w.status, w.session_id, ${extraSelect}, t.lead_session_id
    FROM orca_workers w JOIN orca_teams t ON t.id=w.team_id
    JOIN sessions lead ON lead.id=t.lead_session_id WHERE w.id=?`).get(id)
  if (!worker) return null
  const { session_id: local, remote_session_id: remote, lead_session_id: lead } = worker
  if (worker.role !== role || !['done', 'idle'].includes(worker.status) || !local || !lead || local === lead || remote === lead) {
    throw new Error(`${role} 身份不独立、角色错误或尚未完成`)
  }
  const latest = db.prepare(`SELECT rowid AS position, content FROM messages WHERE session_id=? AND role='assistant'
    AND rewind_at IS NULL ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(local)
  let report
  let position = latest?.position
  if (latest) {
    if (!db.prepare('SELECT 1 FROM sessions WHERE id=?').get(local)) throw new Error('缺本机子会话')
    if (worker.status === 'idle' && !hasCompletedReport(db, local, parseToolResultPayload)) {
      throw new Error(role + ' 缺少可核实的交卷成功回执')
    }
    report = latest.content
  } else if (remote) {
    // 只信宿主标记的自动桥接，不采信主会话手写的 worker 编号。
    const bridge = db.prepare(`SELECT rowid AS position, json_extract(agent_meta,'$.origin.displayText') AS text FROM messages
      WHERE session_id=? AND role='user' AND rewind_at IS NULL AND json_valid(agent_meta)
      AND json_extract(agent_meta,'$.origin.kind')='orca' AND json_extract(agent_meta,'$.origin.autoBridge')=1
      AND json_extract(agent_meta,'$.origin.senderSessionId') IN (?,?)
      ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(lead, local, remote)
    position = bridge?.position
    report = bridge?.text
    if (/^\[[^\r\n]+: worker 异常终止\]/.test(report ?? '')) throw new Error('远端 Worker 异常终止，不能采信桥接回报')
    if (report && !/^\[[^\r\n]+: worker 已完成，系统自动回传结果\]\r?\n\r?\n/.test(report)) {
      throw new Error('远端 Worker 桥接缺少完成头，不能采信回报')
    }
    report = report?.replace(/^\[[^\r\n]+: worker 已完成，系统自动回传结果\]\r?\n\r?\n/, '')
  }
  const lines = String(report ?? '').trim().split(/\r?\n/).map(line => line.trim())
  const lastLine = lines.at(-1) ?? ''
  const receipt = /^local-review (reviewer|tester) ([a-f0-9]{40}) success P0=0 P1=0 P2=0$/.exec(lastLine)
  if (!receipt || receipt[1] !== role || head !== receipt[2]) {
    throw new Error(`${role} 缺当前 head 的独立通过回报或存在 P0–P2`)
  }
  const bindings = lines.filter(line => line.startsWith('review-binding '))
  if (bindings.length !== 1 || bindings[0] !== 'review-binding ' + reviewBinding(receipts.repo, receipts.pr, head, receipts['author-digest'])) {
    throw new Error(role + ' 回报与派工作者、PR 或当前 head 不匹配')
  }
  if (role === 'reviewer') {
    const reviewer = digestRoute(receipts['reviewer-digest'], '审查员', workerAddress(worker))
    routeContext.authors.forEach((author, index) => {
      try {
        assertIndependent(author, reviewer)
      } catch (error) {
        if (routeContext.authors.length === 1) throw error
        throw new Error(`作者 #${index + 1}：${error.message}`, { cause: error })
      }
    })
  }
  const expectedRoutes = role === 'reviewer'
    ? allowedReviewRoutes(routeContext.expectedReviewRoute)
    : TEST_ROUTES
  const exactRoutes = role === 'reviewer' ? [routeContext.expectedReviewRoute] : TEST_ROUTES
  const overrideForRole = routeContext.userOverride
    && (routeContext.userOverride.role === 'both' || routeContext.userOverride.role === role)
    ? routeContext.userOverride
    : null
  const route = verifyWorkerRoute({
    db,
    worker,
    role,
    expectedRoutes,
    exactRoutes,
    authors: routeContext.authors,
    userOverride: overrideForRole,
  })
  if (role === 'tester') {
    const line = lines.at(-2)
    let assertion
    if (line?.startsWith('assert ')) {
      try { assertion = JSON.parse(line.slice(7)) } catch { /* 与缺失断言统一拒绝 */ }
    }
    if (!assertion || !['case', 'expected', 'actual'].every(key =>
      typeof assertion[key] === 'string' && assertion[key].trim()) || assertion.expected !== assertion.actual) {
      throw new Error('tester 缺少通过的实测断言')
    }
  }
  const checkedRoute = { ...route, route: route.route ?? exactRoutes[0] }
  // 直接派工还要绑定实际执行的候选，防止派工后切回同组其他型号或强度。
  if (route.mode === 'configured_fallback') {
    const { agentKind, providerId, model, effort } = route.candidate
    const digest = JSON.parse(receipts['reviewer-digest'])
    const actual = digest.current_route
    if (actual.harness !== agentKind || actual.model !== model ||
        (actual.provider_id ?? providerId) !== providerId || (actual.effort ?? effort) !== effort) {
      throw new Error('兜底候选与审查员回执不符')
    }
    digest.current_route = { ...actual, provider_id: providerId, effort }
    receipts = { ...receipts, 'reviewer-digest': JSON.stringify(digest) }
  }
  const authors = [receipts['author-digest'], ...receipts.extraAuthors]
  const raws = role === 'reviewer' ? authors : authors.slice(0, 1)
  const verified = raws.map(raw => verifySource(db, worker,
    { ...receipts, authors, 'author-digest': raw }, checkedRoute, position, parseToolResultPayload))
  if (role === 'reviewer') routeContext.origins = verified.map(entry => entry.origin)
  const source = JSON.stringify(verified)
  return { sessions: [local, remote].filter(Boolean), route, source, lead }
}

function checkWorkers(receipts, dirs, routeContext) {
  const { reviewer, tester, head } = receipts
  const required = tester ? { reviewer, tester } : { reviewer }
  const seen = new Map()
  let parent
  const routes = new Map()
  for (const dir of dirs) {
    for (const file of readdirSync(dir, { withFileTypes: true })) {
      if (!file.isFile() || !/^cindy-.+\.db$/.test(file.name)) continue
      const db = new DatabaseSync(join(dir, file.name), { readOnly: true, timeout: 0 })
      try {
        db.exec('BEGIN')
        // 未初始化的同名空库没有记录。非空库缺表或读取失败仍报错。
        if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' LIMIT 1").get()) continue
        for (const [role, id] of Object.entries(required)) {
          const found = workerReport(db, id, role, head, receipts, routeContext)
          if (!found) continue
          const { sessions, route, source, lead } = found
          if (parent && parent !== lead) throw new Error('审测派工会话不一致')
          parent = lead
          if (routeContext.sources.has(role) && routeContext.sources.get(role) !== source) {
            throw new Error('审测来源已变化，请重新核对')
          }
          routeContext.sources.set(role, source)
          // 升级迁移后两库可保留同一条记录，每份都要通过核验。
          for (const [other, ids] of seen) {
            if (role === other ? ids.join(':') !== sessions.join(':') : sessions.some(s => ids.includes(s))) {
              throw new Error('审测记录冲突或子会话不独立')
            }
          }
          seen.set(role, sessions)
          routes.set(role, route)
        }
      } finally {
        db.close()
      }
    }
  }
  for (const role of Object.keys(required)) {
    if (!seen.has(role)) throw new Error(`未找到 ${role} 的独立完成记录`)
  }
  return Object.fromEntries(routes)
}

const verifier = fileURLToPath(new URL('../../approve-exec/scripts/verify-pr.mjs', import.meta.url))
const TASK_ISSUE_RE = /任务 issue[：:]\s*([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+)/i
const EVENT_MARK_RE = /<!-- approve-exec:event v1 (\{.*?\}) -->/s
const CE_ACK_TYPES = new Set(['blocked', 'prereview'])
const TRUSTED_CE_AUTHORS = new Set(['praisezhu', 'praisebuild[bot]'])

function parseIssueRef(ref) {
  const match = /^([^/]+\/[^#]+)#(\d+)$/.exec(String(ref ?? ''))
  return match ? { repo: match[1], number: Number(match[2]) } : null
}

async function regressionForIssue(get, repo, pr, body) {
  const ref = TASK_ISSUE_RE.exec(String(body ?? ''))?.[1]
  const parsed = parseIssueRef(ref)
  if (!parsed || parsed.repo.toLowerCase() !== repo.toLowerCase()) return false
  const issue = await get(`/repos/${parsed.repo}/issues/${parsed.number}`)
  if (!issue || typeof issue !== 'object') throw new Error('任务 issue 响应无效，无法判定（回归）标记')
  const sections = splitSections(issue.body ?? '')
  let sc = []
  let manual = []
  try {
    ({ sc, manual } = toScList(sectionText(sections, '验收标准') ?? '', `${parsed.repo}#${parsed.number}`))
  } catch {
    sc = []
  }
  return isRegressionIssue({
    title: issue.title,
    sc,
    manual,
  })
}

async function readCeAck(get, issueRef, id, head, pr) {
  const parsed = parseIssueRef(issueRef)
  if (!parsed) throw new Error('--ce-ack 需要 PR 正文中的任务 issue 引用')
  for (let page = 1; page <= 50; page += 1) {
    const comments = await get(`/repos/${parsed.repo}/issues/${parsed.number}/comments?per_page=100&page=${page}`)
    if (!Array.isArray(comments)) throw new Error('无法完整读取任务 issue 事件评论，不能核对 --ce-ack')
    for (const comment of comments) {
      const match = EVENT_MARK_RE.exec(String(comment?.body ?? ''))
      if (!match) continue
      let event
      try { event = JSON.parse(match[1]) } catch { continue }
      const author = String(comment?.user?.login ?? '').toLowerCase()
      const note = typeof event?.note === 'string' ? event.note.trim() : ''
      if (TRUSTED_CE_AUTHORS.has(author) && CE_ACK_TYPES.has(event?.type) && event.ref === issueRef
        && event.pr === Number(pr) && event.id === id && event.head === head
        && /(?:反证|error|出错|超时)/i.test(note) && /(?:判定|lead|direct)/i.test(note)) {
        return { id, head, note: event.note.trim(), url: comment.html_url ?? null }
      }
    }
    if (comments.length < 100) break
  }
  throw new Error(`未找到与当前 head ${head} 匹配的 --ce-ack 事件 ${id}`)
}

export async function runChecks({ head, repo, pr, tester, regression = false, ceAck = null }, base, repoDir, verifyScript) {
  // 子进程不继承写检查用的 App 凭据和调用方的 Git 工作树设置。
  const env = Object.fromEntries(['PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'APPDATA', 'TMPDIR', 'TEMP', 'TMP']
    .filter(k => process.env[k]).map(k => [k, process.env[k]]))
  const options = { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 600_000, maxBuffer: 8 << 20 }
  const git = (...args) => execFileSync('git', args, { ...options, cwd: repoDir }).trim()
  sweepTemporary(repoDir, 'review', tmpdir(), env)
  const parent = mkdtempSync(join(tmpdir(), 'local-review-'))
  const cwd = join(parent, 'head')
  const commands = []
  async function run(script, args, launcher = []) {
    let result
    let exitCode = 0
    try {
      const out = await interruptibleExec(process.execPath, [...launcher, script, ...args], { ...options, cwd })
      if (out.interrupted) throw Object.assign(new Error('验证中断'), { interrupted: out.interrupted })
      if (out.error || out.status !== 0) throw out
      result = JSON.parse(out.stdout)
    } catch (error) {
      if (error.interrupted) throw error
      exitCode = error.status ?? '未知或输出无效'
      try { result = JSON.parse(String(error.stdout ?? '')) } catch {
        throw new Error(`${basename(script)} 验证失败（exit ${exitCode}）`)
      }
      if (result?.counterexample?.status !== 'error') throw new Error(`${basename(script)} 验证失败（exit ${exitCode}）`)
    }
    if (result?.ok !== true && result?.counterexample?.status !== 'error') throw new Error(`${basename(script)} 结果未通过`)
    commands.push(`${basename(script)} → exit ${exitCode}`)
    return result
  }
  let added = false
  const cleanup = () => {
    if (added) git('worktree', 'remove', '--force', cwd)
    rmSync(parent, { recursive: true, force: true })
  }
  try {
    git('worktree', 'add', '--detach', cwd, head)
    added = true
    if (git('-C', cwd, 'rev-parse', 'HEAD') !== head || git('-C', cwd, 'status', '--porcelain')) {
      throw new Error('临时检出与目标提交不符或不干净')
    }
    const verifyArgs = ['--repo', repo, '--pr', pr, '--head', head, '--base', base, '--repo-dir', cwd]
    if (regression) verifyArgs.push('--regression')
    const result = await run(verifyScript, verifyArgs)
    const counterexample = result.counterexample?.status
    if (counterexample === 'error') {
      if (!ceAck) throw new Error(`反证执行出错：${result.counterexample.detail ?? '未知原因'}。请由 lead（direct 模式为执行会话）用 event.mjs emit --type blocked --item <任务 issue> --pr ${pr} --head ${head} --note "反证环境错误，lead 判定重跑" 登记，再带 --ce-ack <事件 id> 重跑`)
      commands.push(`反证 error：${result.counterexample.detail ?? '未知原因'}；事件 ${ceAck.url ?? ceAck.id}`)
    }
    if (regression && counterexample === 'not_red') commands.push('反证 not_red：回归豁免')
    if (result.repo !== repo || result.pr !== Number(pr) || result.head !== head || result.base !== base ||
        result.has_card !== true || !Array.isArray(result.items) || !result.items.length ||
        !result.items.every(i => i?.ok === true && (i.mode === 'ci' ? i.status === 'success' : i.mode === 'local' && i.exit_code === 0)) ||
        !['red_then_green', 'not_applicable'].includes(counterexample) &&
        !(regression && counterexample === 'not_red') && counterexample !== 'error') {
      throw new Error('白名单验证或反证缺失、未通过或提交不匹配')
    }
    if (tester && repo.toLowerCase() === 'praisezhu/ai-workspace') {
      const gray = await run('scripts/e2e/workbench-graybox.mjs', ['--repo-dir', cwd, '--kind', 'ai-workspace', '--base', base, '--json'],
        [fileURLToPath(new URL('./run-graybox.mjs', import.meta.url))])
      if (gray.ok !== true || gray.summary?.fail !== 0 || !Number.isSafeInteger(gray.summary.pass) || gray.summary.pass <= 0) throw new Error('灰盒结果无效')
    }
    return commands
  } finally {
    cleanup()
  }
}

async function readPrFilesWithApp(get, pullPath, expectedCount = null) {
  const entries = []
  let rawCount = 0
  for (let page = 1; page <= 30; page += 1) {
    const list = await get(`${pullPath}/files?per_page=${PAGE_SIZE}&page=${page}`)
    if (!Array.isArray(list)) throw new Error('GitHub API 未返回有效的 PR 文件列表')
    rawCount += list.length
    for (const entry of list) {
      if (typeof entry?.filename !== 'string' || !entry.filename.trim()) throw new Error('PR 文件名缺失，无法核对审查风险')
      const record = { filename: entry.filename, additions: entry.additions, deletions: entry.deletions, changes: entry.changes }
      entries.push(record)
      if (entry.previous_filename) entries.push({ ...record, filename: entry.previous_filename })
    }
    if (list.length < PAGE_SIZE) {
      if (typeof expectedCount === 'number' && rawCount < expectedCount) {
        throw new Error(`PR 文件列表不完整（已读 ${rawCount}/${expectedCount}），无法完整核对审查风险与路由`)
      }
      return entries
    }
  }
  throw new Error('PR 改动文件超过 3000 个（分页未读完），无法完整核对审查风险与路由')
}

async function hasGreenCiWithApp(get, repoPath, head) {
  const runs = []
  for (let page = 1; page <= 30; page += 1) {
    const raw = await get(`${repoPath}/commits/${head}/check-runs?per_page=${PAGE_SIZE}&page=${page}`)
    if (!Array.isArray(raw?.check_runs)) return false
    runs.push(...raw.check_runs)
    if (raw.check_runs.length < PAGE_SIZE) break
  }
  const ciRuns = runs.filter((run) => run?.app?.id !== APP_ID && String(run?.name ?? '').toLowerCase() !== CHECK_NAME)
  return ciRuns.length > 0
    && ciRuns.some((run) => run?.status === 'completed' && run.conclusion === 'success')
    && ciRuns.every((run) => run?.status === 'completed' && ['success', 'skipped', 'neutral'].includes(run.conclusion))
}

function formatRouteLine(label, route) {
  if (!route) return null
  if (route.mode === 'configured_fallback') {
    const { agentKind, providerId, model, effort } = route.candidate
    return `${label}：路由兜底候选（主力与作者撞车） ${route.route}（${agentKind} / ${providerId} / ${model} / ${effort}）`
  }
  if (route.mode === 'remote_missing_route') {
    return `${label}：跨机缺路由（${route.targetDevice} 无 ${route.route}）`
  }
  if (route.mode === 'user_override') {
    return `${label}：用户点名例外（时间 ${route.override.at}｜原话：${route.override.quote}）`
  }
  return `${label}：${route.route}`
}

export async function main(argv = process.argv.slice(2), {
  get, fetcher = globalThis.fetch, env = process.env, dbDirs = cindyDirs(), repoDir = process.cwd(), verifyScript = verifier,
  lightRouteConfigured, compare = (a, b) => changedPaths(repoDir, a, b),
} = {}) {
  const args = parseArgs(argv)
  const { action, repo, pr, head, tier, reviewer, tester, userOverride } = args
  const ceAck = args['ce-ack']
  const repoPath = `/repos/${repo}`
  const pullPath = `${repoPath}/pulls/${pr}`
  if (action === 'read') {
    const readGet = get ?? (env === process.env ? ghGet : createGhGet({ env }))
    const pull = await readGet(pullPath)
    const current = prHead(pull)
    const latest = await latestCheck(readGet, repoPath, current)
    if (!latest) return { tier: null }
    const result = { tier: latest.tier, status: latest.check.status, conclusion: latest.check.conclusion ?? null, head: current }
    if (result.tier !== 'full') {
      const reason = await staleReason(readGet, `${repoPath}/issues/${pr}`, latest.check)
      if (reason) return { ...result, tier: 'full', conclusion: null, stale: true, reason }
    }
    return readEvidence(result, latest.check.output?.summary, pull, repo, pr, compare)
  }

  const token = await appToken(fetcher, env, repo)
  const getWithApp = (path) => github(fetcher, 'GET', path, token)
  const assertHead = async () => {
    const pull = livePull(await github(fetcher, 'POST', '/graphql', token, { query: pullQuery(repo, pr) }))
    const current = pull?.head?.sha
    if (current !== head) throw new Error(`拒绝写入：审查 head ${head}，PR 当前 head ${current}`)
    if (!SHA.test(pull.base?.sha) || !pull.base.ref) throw new Error('缺 PR 基线')
    return { base: pull.base.sha, pull }
  }
  const { base, pull } = await assertHead()
  const regression = await regressionForIssue(getWithApp, repo, pr, pull.body)
  const taskRef = TASK_ISSUE_RE.exec(String(pull.body ?? ''))?.[1] ?? null
  const ack = ceAck ? await readCeAck(getWithApp, taskRef, ceAck, head, pr) : null
  const latest = await latestCheck(getWithApp, repoPath, head)
  if (latest?.tier !== tier) throw new Error(`拒绝写入：审查档位 ${tier}，当前检查档位 ${latest?.tier ?? '无'}`)
  if (!reviewer || (tier === 'single' && tester)) throw new Error('需指定 --reviewer，只有 full 可传 --tester')
  const author = digestRoute(args['author-digest'], '作者')
  const files = await readPrFilesWithApp(getWithApp, pullPath, pull.changed_files)
  const routeInfo = computeReviewRoute({ author, files, lightRouteConfigured })
  if (tier === 'full' && !tester) {
    const greenCi = routeInfo.review_tier === 'light' && await hasGreenCiWithApp(getWithApp, repoPath, head)
    if (!greenCi) {
      throw new Error('full 缺独立 --tester')
    }
  }
  const authors = [author, ...args.extraAuthors.map((raw, i) => digestRoute(raw, `作者 #${i + 2}`))]
  const routeContext = { authors, sources: new Map(), expectedReviewRoute: routeInfo.review_route, userOverride }
  checkWorkers(args, dbDirs, routeContext)
  const commands = await runChecks({ ...args, regression, ceAck: ack }, base, repoDir, verifyScript)
  const workerRoutes = checkWorkers(args, dbDirs, routeContext)
  const final = await latestCheck(getWithApp, repoPath, head)
  const last = await assertHead()
  if (final?.check.id !== latest.check.id || final.tier !== tier || last.base !== base || last.pull.base.ref !== pull.base.ref) {
    throw new Error('检查、档位或基线已变化')
  }
  const evidence = { version: 1, repo, pr: Number(pr), head, base: { ref: pull.base.ref, sha: base },
    tested: { kind: 'head', sha: head }, upstream: args.upstream, notesTouched: files.some(f => f.filename.startsWith('docs/notes/')) }
  const routeLines = [
    formatRouteLine('审查路由', workerRoutes.reviewer),
    formatRouteLine('测试路由', workerRoutes.tester),
  ].filter(Boolean)
  const body = {
    status: 'completed', conclusion: 'success', external_id: 'tier=' + tier,
    output: { title: '本地审查通过：' + tier, summary: [
      marker + JSON.stringify(evidence), 'head: ' + head, '单审: success', tester ? 'e2e: success' : 'e2e: 无需独立测试',
      ...routeContext.origins.map((origin, index) => `作者 #${index + 1}：${origin}`),
      ...routeLines, ...commands, 'P0: 0 / P1: 0 / P2: 0',
    ].join('\n') },
  }
  await github(fetcher, 'PATCH', `${repoPath}/check-runs/${latest.check.id}`, token, body)
  return { tier, status: body.status, conclusion: body.conclusion, head }
}

if (isMain(import.meta.url)) {
  try {
    process.stdout.write(JSON.stringify(await main()) + '\n')
  } catch (error) {
    let next
    try {
      const { repo, pr } = parseArgs(process.argv.slice(2))
      next = `gh pr view ${pr} --repo ${repo} --json headRefOid,statusCheckRollup`
    } catch {
      // Invalid arguments must never be copied into shell commands.
      next = 'gh pr list --json number,headRefOid'
    }
    process.stderr.write(`local-review-check: ${String(error.message).replace(/[\r\n\u0085\u2028\u2029]/g, ' ')}\n下一步：${next}\n`)
    process.exitCode = error.interrupted ?? 2
  }
}
