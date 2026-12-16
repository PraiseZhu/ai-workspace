#!/usr/bin/env node
// 每日自检（只读）：doctor 全部 pass；运行目录 VERSION 之后 main 上没有改到合并伙伴运行文件的提交；24 小时内要过期的授权。
// 源码在 PraiseZhu/ai-workspace 的 tools/praise-merge/（PraiseZhu/ai-workspace#260），本仓别的提交不算落后。
// 全部正常输出 ok、退出 0；有问题逐条列出、退出 1。用法：node scripts/daily-check.mjs [--config <dir>]
import { readFileSync, existsSync, realpathSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readConfig, AUTH_TTL_MS } from '../src/policy.mjs'
import { createStore, selectStateDir, FINAL_STATUSES } from '../src/queue.mjs'
import { createClientFactory } from '../src/cli.mjs'
import { runDoctor } from './doctor.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const DAY_MS = 24 * 60 * 60 * 1000

export const SOURCE_REPO = 'PraiseZhu/ai-workspace'
export const SOURCE_DIR = 'tools/praise-merge'
const DEPLOY_HINT = `需要在本仓执行 ${SOURCE_DIR}/scripts/deploy.sh --apply`

// 部署后会影响运行的文件：bin/、src/、scripts/ 和 package.json。测试、文档、示例配置改了不算落后。
export function isRuntimeFile(path) {
  if (!path?.startsWith(`${SOURCE_DIR}/`)) return false
  const rel = path.slice(SOURCE_DIR.length + 1)
  return /^(bin|src|scripts)\//.test(rel) || rel === 'package.json'
}

// 找 main 上 VERSION 之后、改到运行文件的提交（新的在前）。request 是 GitHub 客户端的 request。
// 只看路径在 tools/praise-merge 下的提交：先用 compare 判断它是否已包含在 VERSION 里，没包含再读它改了哪些文件。
export async function findUndeployedCommits({ request, version, limit = 100 }) {
  const commits = await request('GET', `/repos/${SOURCE_REPO}/commits?sha=main&path=${SOURCE_DIR}&per_page=${limit}`)
  const undeployed = []
  for (const commit of commits) {
    if (commit.sha === version) break
    const cmp = await request('GET', `/repos/${SOURCE_REPO}/compare/${version}...${commit.sha}`)
    if (cmp.status === 'identical' || cmp.status === 'behind') break
    const detail = await request('GET', `/repos/${SOURCE_REPO}/commits/${commit.sha}`)
    if ((detail.files ?? []).some((f) => isRuntimeFile(f.filename) || isRuntimeFile(f.previous_filename))) undeployed.push(commit.sha)
  }
  return undeployed
}

// 读 GitHub 出错时的说法：只有 compare 报 404 才说明 VERSION 不是本仓提交；别的 404（如 App 读不到本仓）原样报读失败
export function toLagError(err) {
  if (err?.status === 404 && String(err.path ?? '').includes('/compare/')) return `VERSION 不是 ${SOURCE_REPO} 的提交，${DEPLOY_HINT}`
  return `读 ${SOURCE_REPO} 失败：${err?.message ?? err}`
}

// lag：{ commits: [未部署的提交] } 或 { error: '读不到的原因' }
export function toDailyProblems({ doctorResults, version, lag, queue, now = Date.now() }) {
  const problems = doctorResults.filter((r) => !r.ok).map((r) => `doctor 未通过：${r.name} ${r.detail}`)
  if (!version) problems.push('运行目录没有 VERSION 文件，说不清跑的是哪个版本')
  else if (lag.error) problems.push(`说不清运行目录是否落后：VERSION ${version.slice(0, 7)}，${lag.error}`)
  else if (lag.commits.length) problems.push(`运行目录落后：VERSION ${version.slice(0, 7)} 之后 main 上有 ${lag.commits.length} 个提交改了合并伙伴运行文件（最新 ${lag.commits[0].slice(0, 7)}），${DEPLOY_HINT}`)
  for (const it of queue.items) {
    if (FINAL_STATUSES.has(it.status)) continue
    const expiresAt = Date.parse(it.authorizedAt) + AUTH_TTL_MS
    if (expiresAt - now <= DAY_MS) problems.push(`授权快过期：${it.id} 将在 ${new Date(expiresAt).toISOString()} 过期，当前卡在：${it.reason}`)
  }
  return problems
}

const isMain = () => process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
if (isMain()) {
  const i = process.argv.indexOf('--config')
  const configDir = i >= 0 ? process.argv[i + 1] : process.env.PRAISE_MERGE_CONFIG || join(root, 'config')
  ;(async () => {
    const doctorResults = await runDoctor({ configDir })
    const { app } = readConfig(configDir, { strictNotify: false })
    const client = createClientFactory({ ...app, shadow: true })(SOURCE_REPO)
    const versionFile = join(root, 'VERSION')
    const version = existsSync(versionFile) ? readFileSync(versionFile, 'utf8').trim() : null
    let lag = { commits: [] }
    if (version) {
      try { lag = { commits: await findUndeployedCommits({ request: client.request, version }) } }
      catch (err) { lag = { error: toLagError(err) } }
    }
    const problems = toDailyProblems({ doctorResults, version, lag, queue: createStore(selectStateDir()).loadQueue() })
    process.stdout.write(problems.length ? `${problems.map((p) => `- ${p}`).join('\n')}\n` : 'ok\n')
    process.exitCode = problems.length ? 1 : 0
  })().catch((err) => {
    process.stderr.write(`daily-check: ${err.message}\n`)
    process.exitCode = 1
  })
}
