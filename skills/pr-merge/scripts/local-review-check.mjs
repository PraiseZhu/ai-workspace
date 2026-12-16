import { execFileSync } from 'node:child_process'
import { sign } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { appDefinition, getInstallationToken, INSTALLATION_OWNERS } from '../../approve-exec/scripts/lib/app-token.mjs'
import { ghEnvFor, personalGhEnv } from '../../approve-exec/scripts/lib/github.mjs'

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
const FINDING_LEVELS = ['P0', 'P1', 'P2']

function parseArgs([action, ...args]) {
  const allowed = action === 'read' ? ['repo', 'pr'] : ['repo', 'pr', 'head', 'tier']
  if (!['read', 'write'].includes(action)) throw new Error('用法：read|write --repo <owner/repo> --pr <号>')
  const options = {}
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index].slice(2)
    if (!args[index].startsWith('--') || !allowed.includes(key) || key in options || !args[index + 1]) {
      throw new Error('参数无效；write 另需 --head <sha> --tier <single|full>，从 stdin 读取证据 JSON')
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
  return { action, ...options }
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
    const args = ['api', '--hostname', 'github.com', path]
    if (paginate) args.push('--paginate', '--slurp')
    const repo = repoFromApiPath(path)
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
      return JSON.parse(exec('gh', args, {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000, env: childEnv,
      }))
    } catch {
      throw new Error('gh api 读取 PR 或检查失败；请核对 GitHub 登录与仓库读取权限')
    }
  }
}

const ghGet = createGhGet()

async function github(fetcher, method, path, token, body) {
  let response
  try {
    response = await fetcher(`https://api.github.com${path}`, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'Content-Type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    })
  } catch {
    throw new Error(`GitHub API ${method} ${path} 请求失败或超时`)
  }
  if (!response.ok) throw new Error(`GitHub API ${method} ${path} 返回 HTTP ${response.status}`)
  try {
    return await response.json()
  } catch {
    throw new Error(`GitHub API ${method} ${path} 未返回有效 JSON`)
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
    permissions: { checks: 'write', pull_requests: 'read' },
  })
  if (typeof token?.token !== 'string' || !token.token.trim()) throw new Error('GitHub API 未返回安装令牌')
  return token.token
}

async function prHead(get, pullPath) {
  const head = (await get(pullPath))?.head?.sha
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

function resultBody(tier, head, readEvidence) {
  let evidence
  try {
    evidence = JSON.parse(readEvidence())
  } catch {
    throw new Error('stdin 必须提供有效的审查证据 JSON')
  }
  const { review, e2e, findings } = evidence ?? {}
  const hasConclusion = (result) => ['success', 'failure'].includes(result?.conclusion)
  if (!hasConclusion(review) || typeof review.model !== 'string' || !review.model.trim()) {
    throw new Error('缺少单审模型或结论（success|failure）')
  }
  if (!FINDING_LEVELS.every((level) => Number.isSafeInteger(findings?.[level]) && findings[level] >= 0)) {
    throw new Error('findings 要包含 P0、P1、P2 的非负整数条数')
  }
  if (tier === 'full' && (!hasConclusion(e2e) || !Array.isArray(e2e.commands) || !e2e.commands.length ||
      !e2e.commands.every((entry) => typeof entry?.command === 'string' && entry.command.trim() &&
        Number.isSafeInteger(entry.exitCode) && entry.exitCode >= 0))) {
    throw new Error('单审 + e2e 档要提供 e2e 结论与实际命令、退出码')
  }
  const passed = review.conclusion === 'success' && FINDING_LEVELS.every((level) => findings[level] === 0) &&
    (tier === 'single' || (e2e.conclusion === 'success' && e2e.commands.every(({ exitCode }) => exitCode === 0)))
  const summary = [
    `head: ${head}`,
    `单审: ${review.model} / ${review.conclusion}`,
    tier === 'single' ? 'e2e: 不要求' : `e2e: ${e2e.conclusion}\n${e2e.commands.map(({ command, exitCode }) => `- ${command} → exit ${exitCode}`).join('\n')}`,
    FINDING_LEVELS.map((level) => `${level}: ${findings[level]}`).join(' / '),
  ].join('\n')
  return {
    status: 'completed',
    conclusion: passed ? 'success' : 'failure',
    external_id: `tier=${tier}`,
    output: { title: passed ? `本地审查通过：${tier === 'single' ? '单审' : '单审 + e2e'}` : '本地审查不通过', summary },
  }
}

export async function main(argv = process.argv.slice(2), {
  get, fetcher = globalThis.fetch, env = process.env, readEvidence = () => readFileSync(0, 'utf8'),
} = {}) {
  const { action, repo, pr, head, tier } = parseArgs(argv)
  const repoPath = `/repos/${repo}`
  const pullPath = `${repoPath}/pulls/${pr}`
  if (action === 'read') {
    const readGet = get ?? (env === process.env ? ghGet : createGhGet({ env }))
    const current = await prHead(readGet, pullPath)
    const latest = await latestCheck(readGet, repoPath, current)
    if (!latest) return { tier: null }
    const result = { tier: latest.tier, status: latest.check.status, conclusion: latest.check.conclusion ?? null, head: current }
    if (result.tier !== 'full') {
      const reason = await staleReason(readGet, `${repoPath}/issues/${pr}`, latest.check)
      if (reason) return { ...result, tier: 'full', conclusion: null, stale: true, reason }
    }
    return result
  }

  const token = await appToken(fetcher, env, repo)
  const getWithApp = (path) => github(fetcher, 'GET', path, token)
  const assertHead = async () => {
    const current = await prHead(getWithApp, pullPath)
    if (current !== head) throw new Error(`拒绝写入：审查 head ${head}，PR 当前 head ${current}`)
  }
  await assertHead()
  const body = resultBody(tier, head, readEvidence)
  const latest = await latestCheck(getWithApp, repoPath, head)
  if (latest?.tier !== tier) throw new Error(`拒绝写入：审查档位 ${tier}，当前检查档位 ${latest?.tier ?? '无'}`)
  await assertHead()
  await github(fetcher, 'PATCH', `${repoPath}/check-runs/${latest.check.id}`, token, body)
  return { tier, status: body.status, conclusion: body.conclusion, head }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.stdout.write(JSON.stringify(await main()) + '\n')
  } catch (error) {
    process.stderr.write(`local-review-check: ${error.message}\n`)
    process.exitCode = 2
  }
}
