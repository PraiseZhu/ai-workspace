#!/usr/bin/env node
// 把本 session 负责的 PR 分成两路：Mivo PR 整理成 praise-merge/request@1 请求交合并伙伴，其他仓 PR 放进 direct 由本会话自己合。
// 只读 GitHub（本机 gh），不写任何东西。
// 用法：node build-request.mjs --input <输入.json>；输出 { request, direct, returned }，没有 Mivo PR 时 request 为 null，依赖成环时非 0 退出。
import { exceptionBasis } from '../../../scripts/gates/authorization.mjs'
import { livePull, pullQuery } from './review-packets.mjs'
import { isMain } from '../../approve-exec/scripts/lib/common.mjs'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { getInstallationToken, INSTALLATION_OWNERS } from '../../approve-exec/scripts/lib/app-token.mjs'
import { ghEnvFor, personalGhEnv } from '../../approve-exec/scripts/lib/github.mjs'

export const SCHEMA = 'praise-merge/request@1'
export const AUTHOR = 'PraiseZhu'
export const GH_APP = 'Praise Merge'
// makecindy/cindy 无合并权限，始终退回
export const NO_PERMISSION_REPOS = new Set(['makecindy/cindy'])
// 这些仓不走运行章程自动合并
export const EXCLUDED = new Set([...NO_PERMISSION_REPOS, 'xindong/mivo-canvas', 'xindong/xdmaker'])
// 合并伙伴只合 Mivo，其他仓由会话自己合
export const MIVO = 'xindong/mivo-canvas-plugin'
const MIVO_REPOS = new Set([MIVO, 'xindong/cindy-mivo-plugin'])
// praise-qa[bot] 开的 Mivo PR 伙伴也接单；其他仓只认 PraiseZhu
const MIVO_AUTHORS = [AUTHOR, 'praise-qa[bot]']

const NOTIFY_RE = /^[0-9a-f]{64}::[\w-]+$/
const SHA40_RE = /^[0-9a-f]{40}$/i
const CALLER_IDENTITY_FIELD_RE = /\b(?:mergeStateStatus|mergeable|viewer[A-Za-z0-9_]*)\b/i
const ME_RE = /(?:^|[\s:@=])@me(?:$|[\s,])/i
const FIELD_FLAGS = new Set(['--json', '--jq', '-q', '--template'])
const FIELD_VALUE_FLAGS = new Set(['-f', '-F', '--field', '--raw-field'])

const hasInstalledOwner = (owner) => INSTALLATION_OWNERS.some((item) => item.toLowerCase() === String(owner ?? '').toLowerCase())

function resolveAppToken(owner, options) {
  if (!hasInstalledOwner(owner)) {
    const error = new Error(`${options.app} App 没有 owner ${owner} 的安装`)
    error.code = 'MISSING_INSTALLATION'
    throw error
  }
  return getInstallationToken(owner, options)
}

export function isCallerIdentityGhArgs(args) {
  if (!Array.isArray(args)) return false
  for (let i = 0; i < args.length; i += 1) {
    const arg = String(args[i])
    if (ME_RE.test(arg) && !/^\/?repos\//.test(arg)) return true
    if (FIELD_FLAGS.has(arg) && CALLER_IDENTITY_FIELD_RE.test(String(args[i + 1] ?? ''))) return true
    const fieldEq = /^(--json|--jq|-q|--template)=(.*)$/i.exec(arg)
    if (fieldEq && CALLER_IDENTITY_FIELD_RE.test(fieldEq[2])) return true
    if (FIELD_VALUE_FLAGS.has(arg) && /^query=/i.test(String(args[i + 1] ?? '')) && CALLER_IDENTITY_FIELD_RE.test(String(args[i + 1]))) return true
    const queryEq = /^(?:-f|-F|--field|--raw-field)=query=(.*)$/i.exec(arg)
    if (queryEq && CALLER_IDENTITY_FIELD_RE.test(queryEq[1])) return true
  }
  return false
}

function repoFromGhArgs(args) {
  for (let i = 0; i < args.length; i += 1) {
    const arg = String(args[i])
    if (arg === '--repo' || arg === '-R') return String(args[i + 1] ?? '')
    if (arg.startsWith('--repo=')) return arg.slice('--repo='.length)
    if (arg.startsWith('-R=')) return arg.slice('-R='.length)
    const match = /^\/?repos\/([\w.-]+\/[\w.-]+)(?:\/|$|\?)/.exec(arg)
    if (match) return match[1]
  }
  return ''
}

export function createGhRunner({ exec = execFileSync, env = process.env, getToken } = {}) {
  const envCache = new Map()
  return (args, queryRepo) => {
    let childEnv
    if (isCallerIdentityGhArgs(args)) {
      // mergeStateStatus、mergeable、viewer 等按调用者身份算结果的字段必须保留个人身份
      childEnv = personalGhEnv(env)
    } else {
      const repo = queryRepo ?? repoFromGhArgs(args)
      const owner = repo.split('/')[0]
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
    }
    return exec('gh', args, { encoding: 'utf8', env: childEnv })
  }
}

const runGh = createGhRunner()
const toId = (repo, number) => `${repo.toLowerCase()}#${number}`

function parseLeadVerdict(raw, label) {
  if (raw === undefined) return null
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${label} 的 lead_verdict 要是对象 {verdict, head}`)
  }
  const unknown = Object.keys(raw).filter((k) => k !== 'verdict' && k !== 'head')
  if (unknown.length) throw new Error(`${label} 的 lead_verdict 有不支持的字段：${unknown.join('、')}`)
  if (raw.verdict !== '通过' && raw.verdict !== '不通过') {
    throw new Error(`${label} 的 lead_verdict.verdict 只能是「通过」或「不通过」（当前：${raw.verdict}）`)
  }
  if (typeof raw.head !== 'string' || !SHA40_RE.test(raw.head)) {
    throw new Error(`${label} 的 lead_verdict.head 要是 40 位十六进制 SHA（当前：${raw.head}）`)
  }
  return { verdict: raw.verdict, head: raw.head.toLowerCase() }
}

export function buildRequest(input, { gh = runGh, authorizationHost, now = () => new Date() } = {}) {
  for (const field of ['session_id', 'authorization_text']) {
    if (typeof input?.[field] !== 'string' || !input[field].trim()) throw new Error(`输入缺少 ${field}`)
  }
  if (!Array.isArray(input.prs) || input.prs.length === 0) throw new Error('输入缺少 prs')
  // 合入后伙伴通知谁（批准执行的 lead 靠它派下一批）：跨电脑地址 <deviceId>::<会话 id>
  if (input.notify_session !== undefined && !NOTIFY_RE.test(String(input.notify_session))) throw new Error(`notify_session 要写成 <deviceId>::<会话 id>（当前：${input.notify_session}）`)
  const entries = input.prs.map((p) => {
    const repo = String(p.repo)
    const number = Number(p.number)
    return {
      repo,
      number,
      after: (p.after ?? []).map((a) => String(a).toLowerCase()),
      review: p.review,
      exception: p.exception,
      scope: p.scope,
      lead_verdict: parseLeadVerdict(p.lead_verdict, `${repo}#${number}`),
    }
  })
  for (const e of entries) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(e.repo) || !Number.isInteger(e.number) || e.number < 1) throw new Error(`PR 写法不对: ${e.repo}#${e.number}`)
  }
  if (hasCycle(entries)) throw new Error('after 依赖成环，整份不交')

  const returned = []
  const kept = []
  for (const e of entries) {
    const id = toId(e.repo, e.number)
    const repoLower = e.repo.toLowerCase()
    if (NO_PERMISSION_REPOS.has(repoLower)) { returned.push({ id, reason: '无合并权限' }); continue }
    if (EXCLUDED.has(repoLower)) {
      returned.push({ id, reason: NO_PERMISSION_REPOS.has(repoLower) ? '无合并权限' : '仓在排除名单里' })
      continue
    }
    const mivo = MIVO_REPOS.has(repoLower)
    let pr
    if (e.review && !mivo) {
      // 在同一份目标分支快照里核对草稿状态，缺字段时不放行受限请求。
      const query = pullQuery(e.repo, e.number).replace(/^(\s*)headRefOid\b/m, '$1headRefOid isDraft')
      const response = JSON.parse(gh(['api', 'graphql', '-f', 'query=' + query], e.repo))
      const live = livePull(response)
      pr = { ...live, head: live.head.sha, merge: live.merge_commit_sha, draft: response.data.repository.pullRequest.isDraft }
    } else {
      pr = JSON.parse(gh(['api', `repos/${e.repo}/pulls/${e.number}`, '--jq', '{login: .user.login, state: .state, merged: .merged, head: .head.sha, merge: .merge_commit_sha, base: .base.ref, body: .body, draft: .draft}']))
    }
    const authors = mivo ? MIVO_AUTHORS : [AUTHOR]
    if (!authors.includes(pr.login)) { returned.push({ id, reason: `作者不是 ${authors.join(' 或 ')}（实际 ${pr.login}）` }); continue }
    if (pr.merged) {
      returned.push({ id, reason: 'PR 已合并', ...(SHA40_RE.test(pr.merge) ? { mergedSha: pr.merge } : {}) })
      continue
    }
    if (pr.state !== 'open') { returned.push({ id, reason: `PR 已${pr.state === 'closed' ? '关闭' : pr.state}` }); continue }
    if (e.lead_verdict && e.lead_verdict.verdict !== '通过') {
      returned.push({ id, reason: 'lead 判定未通过' })
      continue
    }
    if (e.lead_verdict && String(pr.head ?? '').toLowerCase() !== e.lead_verdict.head) {
      returned.push({ id, reason: `PR head 已变化（lead 判定 ${e.lead_verdict.head}，当前 ${pr.head}），lead 授权已失效` })
      continue
    }
    // 派发快照只用于发现漂移，不能代替授权原件或给其他 PR 放行。
    if (e.scope !== undefined) {
      const tasks = String(pr.body ?? '').replace(/<!--[\s\S]*?-->/g, '').split(/\r?\n/)
        .map(line => /^任务 issue：(\S+#\d+)$/.exec(line.trim())?.[1]).filter(Boolean)
      const scope = e.scope
      if (!scope || !SHA40_RE.test(scope.head) || scope.head !== pr.head || pr.draft !== false ||
          !scope.base || scope.base !== (pr.base?.ref ?? pr.base) || tasks.length !== 1 ||
          tasks[0].toLowerCase() !== scope.task?.toLowerCase()) {
        returned.push({ id, reason: '派发时的提交、目标分支或任务已变化，重新核实范围和审测' })
        continue
      }
    }
    let basis
    if (e.exception !== undefined) {
      const { action, root, head } = e.exception ?? {}
      if (!mivo && ['no-ci', 'admin-merge'].includes(action) && head === pr.head && /^[a-f0-9]{40}$/.test(head)) {
        if (e.scope?.root === root && e.scope?.head === head) {
          basis = exceptionBasis({ ...e.exception, root, action, repo: e.repo.toLowerCase(), target: id,
            revision: head, scope: e.scope }, authorizationHost)
        }
      }
      if (!basis) { returned.push({ id, reason: '当前版本未获授权单放行，逐项点名' }); continue }
    }
    // 只引用已有证据，不作授权依据，也不写进伙伴协议。
    const record = e.review?.evidence
    const target = { ref: pr.base?.ref, sha: pr.base?.sha }
    const current = record?.version === 1 && record.pr === e.number && record.head === pr.head &&
      record.repo === e.repo && SHA40_RE.test(pr.head) && target.ref && SHA40_RE.test(target.sha) &&
      SHA40_RE.test(record.base?.sha) && record.base.ref === target.ref && e.review.target?.ref === target.ref && e.review.target.sha === target.sha &&
      record.tested?.kind === 'head' && record.tested.sha === pr.head && !e.review.stale &&
      (record.base.sha === target.sha || Array.isArray(e.review.unrelated)) &&
      e.review.status === 'completed' && e.review.conclusion === 'success'
    const reviewRef = e.review ? { target, evidence: current ? record : null } : undefined
    kept.push({ ...e, basis, id, head: pr.head, mivo, reviewRef })
  }

  // 依赖了被退回的 PR，自己也退回（可能连锁）。
  // Mivo PR 依赖本会话直接合的 PR 也退回：请求里没有那个 PR，引擎会以 after_unknown 拒收
  const returnedIds = new Set(returned.map((r) => r.id))
  for (let changed = true; changed;) {
    changed = false
    for (const e of [...kept]) {
      const dep = e.after.find((a) => returnedIds.has(a))
      const directDep = e.mivo ? e.after.find((a) => kept.some((k) => k.id === a && !k.mivo)) : undefined
      if (!dep && !directDep) continue
      kept.splice(kept.indexOf(e), 1)
      returned.push({ id: e.id, reason: dep ? `依赖的 ${dep} 被退回` : `依赖的 ${directDep} 由本会话直接合，伙伴等不到它：等它合入后再说「合并」` })
      returnedIds.add(e.id)
      changed = true
    }
  }

  const direct = kept.filter((e) => !e.mivo).map((e) => ({ repo: e.repo, number: e.number, head: e.head, ...(e.reviewRef ? { review: e.reviewRef } : {}), ...(e.basis ? { basis: e.basis } : {}), ...(e.after.length ? { after: e.after } : {}) }))
  const toPartner = kept.filter((e) => e.mivo)
  if (toPartner.length === 0) return { request: null, direct, returned }
  const request = {
    schema: SCHEMA,
    session_id: input.session_id,
    ...(input.session_title ? { session_title: input.session_title } : {}),
    ...(input.machine ? { machine: input.machine } : {}),
    ...(input.notify_session ? { notify_session: input.notify_session } : {}),
    authorized_at: now().toISOString(),
    authorization_text: input.authorization_text,
    prs: toPartner.map((e) => ({ repo: e.repo, number: e.number, head_sha_at_auth: e.head, ...(e.after.length ? { after: e.after } : {}) })),
  }
  return { request, direct, returned }
}

function hasCycle(entries) {
  const edges = new Map(entries.map((e) => [toId(e.repo, e.number), e.after]))
  const state = new Map()
  const visit = (id) => {
    if (state.get(id) === 1) return true
    if (state.get(id) === 2 || !edges.has(id)) return false
    state.set(id, 1)
    const found = edges.get(id).some(visit)
    state.set(id, 2)
    return found
  }
  return [...edges.keys()].some(visit)
}

// 比较真实路径：live 目录经 ~/.claude/skills 软链调用，argv[1] 是软链路径
if (isMain(import.meta.url)) {
  try {
    const i = process.argv.indexOf('--input')
    if (i < 0 || !process.argv[i + 1]) throw new Error('用法: node build-request.mjs --input <输入.json>')
    const result = buildRequest(JSON.parse(readFileSync(process.argv[i + 1], 'utf8')))
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  } catch (err) {
    process.stderr.write(`build-request: ${err.message}\n`)
    process.exitCode = 1
  }
}
