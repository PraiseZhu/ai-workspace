#!/usr/bin/env node
// 生成合并前单审和 e2e 两份 Orca 派工包正文（pr-merge 第 4 步）。只读 GitHub（本机 gh），不写任何东西。
// 用法：node review-packets.mjs --repo <owner/repo> --pr <号> [--issue <owner/repo#号>] [--prev-head <上轮 sha>]
//        [--prev-findings <文件>] [--settled <文件>] [--repo-dir <目标仓绝对路径>] [--known-env <文件>]
// 输出 { head, issue, review, e2e, review_tier, review_route, test_route, e2e_mode, review_risk }。head 现取自 GitHub，不接受手填。
import { delivery, localKnowledge } from '../../approve-exec/scripts/lib/knowledge-delivery.mjs';
import { createHash } from 'node:crypto'
import { reviewSuffix, digestRoute } from '../../approve-exec/scripts/lib/seat-check.mjs'
import { isMain } from '../../approve-exec/scripts/lib/common.mjs'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { getInstallationToken, INSTALLATION_OWNERS } from '../../approve-exec/scripts/lib/app-token.mjs'
import { ghEnvFor, personalGhEnv, readPrFileEntries } from '../../approve-exec/scripts/lib/github.mjs'
import { classifyReviewRisk } from './review-risk.mjs'

export const GH_APP = 'Praise Merge'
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
  return (args) => {
    let childEnv
    if (isCallerIdentityGhArgs(args)) {
      // mergeStateStatus、mergeable、viewer 等按调用者身份算结果的字段必须保留个人身份
      childEnv = personalGhEnv(env)
    } else {
      const repo = repoFromGhArgs(args)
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
    return exec('gh', args, { encoding: 'utf8', env: childEnv, maxBuffer: 64 * 1024 * 1024 })
  }
}

const runGh = createGhRunner()
const SHA = /^[0-9a-f]{40}$/

// 固定口径：用户 2026-11-13 定「只报本 PR 引入」；2026-11-16 复盘加「命令加 timeout」
const SCOPE_RULE = '只报本 PR 引入、或让行为比 base（origin/<默认分支>）更差的 P0–P2。每条发现都核对 base 版是否同样触发：同样触发的列为「既有问题」，不算 P 级，并附 base 对照结果。P3 不报。每个 P0–P2 写触发条件、错误行为、实际影响、证据（文件:行）；证实不了的单列「待核实」。'
const RUN_RULE = '每条测试和脚本命令都加 timeout 300；超时就停掉自己启动的进程，把这一项记为「本机未跑成」并写原因，接着做下一项。验证命令只写一行 pass/fail（命令、结果、日志路径），失败附一行最相关错误；完整输出写进仓内 _tmp/ 的日志文件。'
// 只在私有派工包和完成回报中传递，避免同一提交在不同作者或 PR 间复用。
export function reviewBinding(repo, pr, head, raw) {
  const { harness, model } = digestRoute(raw, '作者')
  const fields = [repo.toLowerCase(), Number(pr), head, JSON.parse(raw).session_id, harness, model]
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex')
}

const reportRule = (role, head) =>
  `\nWorker 回报要求：先写完整报告。仅在检查通过且没有 P0–P2 时，将下面一行单独放在最后，末行后不得追加文字。失败或未完成时写明原因，不写成功行。\nlocal-review ${role} ${head} success P0=0 P1=0 P2=0`
const SKILL_RULE = '开工先读 ~/AI-Agent/Claude/capabilities/source/skills/claude-active/review-pr/SKILL.md，按它的审查流程和分级审当前 head；只审查、只把结论回给 lead：不发评论、不 Approve、不合并、不代修、不 resolve 讨论（这个 skill 默认审过就合并，这里必须关掉）。'
const DONT_RULE = '不在主检出跑 git clean / reset --hard / stash / checkout -- .，不切主检出分支；不删未入库文件；只写自己建的工作树和仓内 _tmp/；kill 只针对自己启动的进程；不改代码、不推送、不在 GitHub 发评论或 review、不改 PR 状态。最后确认自己建的工作树已移除、主检出干净。'
// PraiseZhu/ai-workspace#368：代测退出 Cindy 会打断这台电脑上所有会话，Escape 会触发 Cindy「停止当前任务」。
export const CINDY_RULE = '操控 Cindy 时不退出、不重启 Cindy（含 Cmd+Q、关主窗口、用 kill 或 AppleScript 退出 Cindy），不在 Cindy 窗口按 Escape；被测程序在 Cindy 里时，超时只关插件页面或结束插件自己起的进程；要重启 Cindy 才能测的项停手报派单方，由派单方取得用户当次授权（写明次数上限）后再做。' +
  '仅当验收需要且已获准操控桌面时，按 global-rules/testing-standard.md 第五节执行。无界面测试不操作桌面。' +
  '先用 list_machines 确认 idleSeconds >= 1800 且不是用户所在电脑，同屏单发，限时 15 分钟。禁止代点系统授权、绕过拒绝或发起计费生成。' +
  '目标会话查询 cindy_computer.list_tools，核对 status、check_permissions(prompt=false)，用 list_windows 和 get_window_state 锁定应用进程 pid 与窗口 window_id。' +
  '仅同窗低风险固定步骤可选 run_steps（1–8 步，带 observe），不支持时安全单步，跨窗、分支或中途验收须拆分。' +
  'ok、unknown、unverified_steps 均不能证明生效。先回读目标窗口，逐项核对预期结果，复用有效动作读回，截图或窗口变化使引用失效时取新树。必验项无法证实不得报成功或盲重试。'

// Skills live in PraiseZhu/ai-workspace since PraiseZhu/ai-workspace#242: every workbench PR runs its own graybox.
const WORKBENCH_KINDS = {
  'praisezhu/ai-workspace': 'ai-workspace',
}

function workbenchGrayboxStep(repo, number, base) {
  const kind = WORKBENCH_KINDS[String(repo).toLowerCase()]
  if (!kind) return null
  const prWorktree = `.worktrees/test/e2e-${number}`
  const baseFlag = base && base !== 'main' ? ` --base "origin/${base}"` : ''
  return {
    cmd: `(cd ${prWorktree} && timeout 300 node "$HOME/.agents/skills/pr-merge/scripts/run-graybox.mjs" scripts/e2e/workbench-graybox.mjs --repo-dir . --kind ${kind}${baseFlag} --json)`,
    note: `在 PR 工作树（${prWorktree}）内跑 PR 自己的灰盒脚本。启动器缺失或隔离失败时停止并报告，禁止回退到直接运行灰盒脚本。执行命令`,
  }
}

// REST base.sha 和 GraphQL baseRefOid 都可能停在旧快照。一次取 PR 与分支当前指向。
export function pullQuery(repo, number) {
  const [owner, name] = repo.split('/')
  return `query { repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}) {
    pullRequest(number:${Number(number)}) {
      headRefOid baseRefName baseRef { name target { oid } }
      body changedFiles merged mergeCommit { oid } state author { login }
    }
  } }`
}

export function livePull(response) {
  const pr = response?.data?.repository?.pullRequest
  if (response?.errors?.length || !SHA.test(pr?.headRefOid ?? '')) throw new Error('GitHub API 未返回有效的 PR head 或目标信息')
  const ref = pr.baseRefName
  const sha = pr.baseRef?.name === ref ? pr.baseRef?.target?.oid : null
  return {
    head: { sha: pr.headRefOid }, base: { ref, sha }, body: pr.body, changed_files: pr.changedFiles,
    merged: pr.merged, merge_commit_sha: pr.mergeCommit?.oid, state: pr.state?.toLowerCase(), login: pr.author?.login,
  }
}

export function readPr({ repo, pr }, { gh = runGh } = {}) {
  const raw = JSON.parse(gh(['api', `repos/${repo}/pulls/${pr}`]))
  const head = raw?.head?.sha
  if (!SHA.test(head ?? '')) throw new Error(`读不到 ${repo}#${pr} 的 head（实际：${head}）`)
  const issue = (raw.body ?? '').match(/任务 issue[:：]\s*([\w.-]+\/[\w.-]+#\d+)/)?.[1] ?? null
  return { head, login: raw.user?.login, base: raw?.base?.ref ?? 'main', title: raw.title ?? '', body: raw.body ?? '', issue, url: raw.html_url }
}

export function readPrFiles({ repo, pr }, { gh = runGh } = {}) {
  const entries = readPrFileEntries((args) => JSON.parse(gh(args)), repo, pr)
  return entries.flatMap((entry) => {
    if (typeof entry?.filename !== 'string' || !entry.filename.trim()) throw new Error('PR 文件名缺失，无法核对审查风险')
    const record = { filename: entry.filename, additions: entry?.additions, deletions: entry?.deletions, changes: entry?.changes }
    return entry?.previous_filename ? [record, { ...record, filename: entry.previous_filename }] : [record]
  })
}

function hasConfiguredLightRoute(id) {
  try {
    const explicit = process.env.CINDY_MODEL_GROUPS_FILE
    const files = explicit
      ? [explicit]
      : [
          join(homedir(), 'Library', 'Application Support', 'CindyGlobal', 'owners'),
          join(homedir(), 'Library', 'Application Support', 'Cindy', 'owners'),
          join(homedir(), '.config', 'CindyGlobal', 'owners'),
          join(homedir(), '.config', 'Cindy', 'owners'),
        ].flatMap((ownersRoot) => {
          if (!existsSync(ownersRoot)) return []
          return readdirSync(ownersRoot, { withFileTypes: true })
            .filter((entry) => entry.isDirectory())
            .map((entry) => join(ownersRoot, entry.name, 'model-groups.json'))
        })
    return files.some((file) => {
      try {
        const config = JSON.parse(readFileSync(file, 'utf8'))
        const routes = Array.isArray(config) ? config : config?.routes
        return Array.isArray(routes) && routes.some((route) => route?.id === id)
      } catch {
        return false
      }
    })
  } catch {
    return false
  }
}

function hasGreenCi(gh, repo, head) {
  try {
    const runs = []
    for (let page = 1; page <= 30; page += 1) {
      const raw = JSON.parse(gh(['api', `repos/${repo}/commits/${head}/check-runs?per_page=100&page=${page}`]))
      if (!Array.isArray(raw?.check_runs)) return false
      runs.push(...raw.check_runs)
      if (raw.check_runs.length < 100) break
    }
    const ciRuns = runs.filter((run) => run?.app?.id !== 5356740 && String(run?.name ?? '').toLowerCase() !== 'local-review')
    return ciRuns.length > 0
      && ciRuns.some((run) => run?.status === 'completed' && run.conclusion === 'success')
      && ciRuns.every((run) => run?.status === 'completed' && ['success', 'skipped', 'neutral'].includes(run.conclusion))
  } catch {
    return false
  }
}

const section = (title, text) => (text && text.trim() ? `\n${title}：\n${text.trim()}\n` : '')

export const TEST_ROUTE = 'praise-e2e'
export const HANDTEST_ROUTE = 'praise-handtest'

export function computeReviewRoute({ author, files = [], lightRouteConfigured } = {}) {
  const risk = classifyReviewRisk(files)
  const suffix = reviewSuffix(author)
  const configuredLight = typeof lightRouteConfigured === 'boolean'
    ? lightRouteConfigured
    : hasConfiguredLightRoute('praise-review-light' + suffix)
  const reviewRoute = risk.tier === 'light' && !configuredLight ? 'praise-review' + suffix : risk.route + suffix
  const reviewRouteNote = risk.tier === 'light' && !configuredLight
    ? `${risk.route}${suffix} 未配置，已显式回退到 ${reviewRoute}`
    : undefined
  return {
    risk,
    review_tier: risk.tier,
    review_route: reviewRoute,
    ...(reviewRouteNote ? { review_route_note: reviewRouteNote } : {}),
    test_route: TEST_ROUTE,
  }
}

// 上轮记录和本轮补充逐项合并，空清单不能覆盖未结项。
export function reconcileFindings({ repo, number, prevHead, prevFindings, settled }, head) {
  const groups = new Map()
  const legacy = [new Set(), new Set()]
  const inherited = new Set()
  const text = value => typeof value === 'string' && value.trim()
  for (const [index, raw] of [prevFindings, settled].entries()) {
    if (!raw) continue
    if (typeof raw === 'string' && !/^\s*(?:\{|\[\s*(?:\{|\]))/.test(raw)) {
      for (const line of raw.split('\n')) if (line.trim()) legacy[index].add(line.trim())
      continue
    }
    const data = typeof raw === 'string' ? JSON.parse(raw) : raw
    if (!Array.isArray(data) && (data.version !== 1 || data.repo !== repo || data.number !== number ||
        ![prevHead, head].includes(data.head) || !SHA.test(data.head))) throw new Error('复审记录来源或版本不符')
    for (const item of Array.isArray(data) ? data : data.items) {
      if (!text(item.id)) throw new Error('发现缺稳定编号')
      if (!groups.has(item.id)) groups.set(item.id, [])
      if (index === 0 && data.version === 1 && data.head === prevHead) inherited.add(item)
      groups.get(item.id).push(item)
    }
  }
  for (const line of legacy[0]) legacy[1].delete(line)
  const items = []
  for (const [id, rows] of groups) {
    const decisions = rows.filter(r => ['已修', '既有未加重', '范围外'].includes(r.status))
    const decision = decisions.at(-1)
    const complete = r => [r.trigger, r.evidence, r.impact, r.baseline].every(text)
    const conflict = rows.some(r => !complete(r) || r.invalidated || !SHA.test(r.head) ||
      ![head, prevHead].includes(r.head) || r.evidence !== rows[0].evidence ||
      r.trigger !== rows[0].trigger || r.impact !== rows[0].impact || r.baseline !== rows[0].baseline)
    const valid = decision && decisions.every(r => r.status === decision.status && text(r.reason) &&
      (r.status !== '已修' || text(r.retest)) &&
      (inherited.has(r) && r !== decision || r.validThrough === head ||
       (r.validThrough == null && (r.head === head || inherited.has(r) && r.head === prevHead))))
    // 新裁决须明确指向上轮的依据，同版出现相反意见仍待证。
    const closed = valid && !conflict && rows.every(r => decisions.includes(r) ||
      (r.head === prevHead && prevHead !== head && decision.resolves === r.evidence))
    const uncertain = conflict || decision || rows.some(r => r.status !== '未结')
    const status = closed ? decision.status : (uncertain ? '待证' : '未结')
    const origin = { id, status, head, sourceHead: rows[0].sourceHead ?? rows[0].head }
    if (closed) {
      items.push({ ...decision, ...origin, decisionHead: decision.decisionHead ?? decision.head })
    } else {
      // 失效标记只属于原裁决。历史存为快照，不能阻止下一轮凭新复测结案。
      const { trigger, evidence, impact, baseline } = rows[0]
      const snapshots = rows.flatMap(({ observations = [], ...row }) => [...observations, row])
      const observations = [...new Set(snapshots.map(r => JSON.stringify(r)))].map(s => JSON.parse(s))
      items.push({ ...origin, trigger, evidence, impact, baseline, observations })
    }
  }
  const record = { version: 1, repo, number, head, items }
  return { record, pending: [...legacy[0]].join('\n'), excluded: [...legacy[1]].join('\n') }
}

export function buildPackets(opts, pr) {
  const { repo, number, issue, prevHead, repoDir, knownEnv, files = [], hasCi = false } = opts
  const { risk, review_route: reviewRoute, review_route_note: reviewRouteNote, test_route: testRoute } = computeReviewRoute({
    author: opts.author,
    files,
    lightRouteConfigured: opts.lightRouteConfigured,
  })
  const id = `PR #${number}（${repo}）`
  const where = repoDir ? `当前工作目录就是 ${repo} 主检出（${repoDir}）。` : `当前工作目录就是 ${repo} 主检出。`
  const round = prevHead ? `复审：本轮取代你针对 ${prevHead.slice(0, 8)} 的结论，${prevHead.slice(0, 8)}..${pr.head.slice(0, 8)} 之间的改动是本轮重点。` : `首轮：完整审查 origin/${pr.base}...${pr.head}。`
  const head = `head ${pr.head}`
  const { record, pending, excluded } = reconcileFindings(opts, pr.head)
  const common = [
    `Intent：合并前的独立检查。PR：${pr.url}${issue ? `；任务 issue：${issue}（按它的范围、不做和验收标准 SC 对照）` : ''}。PR 标题：${pr.title}`,
    section('上轮问题（逐条核实是否真修好）', pending),
    section('lead 已裁定不修、本轮不要再报', excluded),
    section('逐项裁决（只追未结、待证、回归和受影响项）', record.items.map(r => JSON.stringify(r)).join('\n')),
    prevHead ? '\n每项保留稳定编号、触发输入、依据、影响、旧版对照和版本。已修附复测，既有未加重与范围外附理由。无新依据不重复打回。' : '',
    section('已知环境失败（main 上同样存在，不算本 PR 问题）', knownEnv),
  ].join('')
  const reviewRouteLine = `\n派工路由：派单时只传 model_group="${reviewRoute}"，禁止写死 model / agent / provider_id / effort。`
  const e2eRouteLine = `\n派工路由：派单时只传 model_group="${testRoute}"（真机手测传 "${HANDTEST_ROUTE}"），禁止写死 model / agent / provider_id / effort。` +
    '成功行前一行写 assert 后接单行 JSON，case、expected、actual 分别填实测用例、预期和实测结果（非空字符串），不符或未实测禁止报成功。'
  const review = [
    `单审 ${id}，${head}。${round}`,
    common,
    `\nDecisions：${SKILL_RULE}${SCOPE_RULE}`,
    `\nTask：git fetch origin pull/${number}/head，确认 head 匹配；在 .worktrees/review-pr/pr-${number} 建 detached 审查树，审完移除。${where}读 diff，对照任务 issue 和 PR 正文的验收对照，必要时跑定向测试或写最小复现；新测试撤掉修复是否会失败。交付：结论（通过 / 要改）、P0–P2、既有问题、待核实。${RUN_RULE}日志放仓内 _tmp/review-${number}/。`,
    `\nBoundaries：${DONT_RULE}`,
    reviewRouteLine,
  ].join('')
  const graybox = workbenchGrayboxStep(repo, number, pr.base)
  const e2e = graybox
    ? [
        `e2e ${id}，${head}。${round}`,
        common,
        `\nDecisions：先跑工作台灰盒确定性脚本（原样贴 JSON 和退出码，不做判断）；其余 SC 演示若需对照，在 PR head 和 origin/${pr.base} 上各跑一次，只有 PR 上失败、main 上通过的才算 PR 问题。只报本 PR 引入的 P0–P2（P2 含误导性测试、SC 没达成、声称的验证实际没做）。`,
        `\nTask：git fetch origin pull/${number}/head；${where}在 .worktrees/test/e2e-${number}（PR head）和 .worktrees/test/e2e-${number}-main（origin/${pr.base}）各建 detached 树，测完都移除。${graybox.note}：\`${graybox.cmd}\`，原样贴 JSON 和退出码，不做判断；并在真实入口上演示每条 SC 和上轮修复的场景。交付：灰盒脚本原样 JSON 输出与退出码、每条 SC 的实测结论、演示结果、PR 独有失败清单、P0–P2。${RUN_RULE}日志放仓内 _tmp/e2e-${number}/。`,
        `\nBoundaries：${DONT_RULE}不跑会对外发消息或推送的入口。${CINDY_RULE}`,
        e2eRouteLine,
      ].join('')
    : [
        `e2e ${id}，${head}。${round}`,
        common,
        `\nDecisions：同一套测试在 PR head 和 origin/${pr.base} 上各跑一次，只有 PR 上失败、main 上通过的才算 PR 问题。只报本 PR 引入的 P0–P2（P2 含误导性测试、SC 没达成、声称的验证实际没做）。`,
        `\nTask：git fetch origin pull/${number}/head；${where}在 .worktrees/test/e2e-${number}（PR head）和 .worktrees/test/e2e-${number}-main（origin/${pr.base}）各建 detached 树，测完都移除。跑受影响的测试，并在真实入口上演示每条 SC 和上轮修复的场景。交付：每条 SC 的实测结论、演示结果、PR 独有失败清单、P0–P2。${RUN_RULE}日志放仓内 _tmp/e2e-${number}/。`,
        `\nBoundaries：${DONT_RULE}不跑会对外发消息或推送的入口。${CINDY_RULE}`,
        e2eRouteLine,
      ].join('')
  const references = role => {
    if (prevHead || !opts.knowledge) return ''
    const packet = delivery({ knowledge: opts.knowledge, setting: opts.specialty, repo, role,
      author: pr.login, ref: issue, pr: number, head: pr.head, changed: files.map(f => f.filename) })
    return packet ? '\n\n' + packet.text : ''
  }
  const e2eMode = risk.tier === 'light' && hasCi ? 'ci-sufficient' : 'required'
  return {
    head: pr.head,
    findings: record,
    issue,
    registration: '完成后由派工会话用 get_task_digest 分别重读关联本 PR 的作者、审查员和测试员。强审来源不足时排队，不得用轻量备用登记。',
    review: review + references('reviewer') + reportRule('reviewer', pr.head),
    e2e: e2e + references('tester') + reportRule('tester', pr.head),
    review_tier: risk.tier,
    review_route: reviewRoute,
    ...(reviewRouteNote ? { review_route_note: reviewRouteNote } : {}),
    test_route: testRoute,
    e2e_mode: e2eMode,
    review_risk: { classes: risk.classes, files: risk.files },
  }
}

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i += 2) {
    if (!argv[i].startsWith('--')) throw new Error(`参数写法不对：${argv[i]}`)
    out[argv[i].slice(2)] = argv[i + 1]
  }
  return out
}

export function main(argv = process.argv.slice(2), { gh = runGh, read = (f) => readFileSync(f, 'utf8') } = {}) {
  const a = parseArgs(argv)
  if (!/^[\w.-]+\/[\w.-]+$/.test(a.repo ?? '') || !/^\d+$/.test(a.pr ?? '')) throw new Error('要 --repo <owner/repo> 和 --pr <号>')
  if (a['prev-head'] && !SHA.test(a['prev-head'])) throw new Error(`--prev-head 要 40 位 sha（实际：${a['prev-head']}）`)
  const pr = readPr({ repo: a.repo, pr: a.pr }, { gh })
  const files = readPrFiles({ repo: a.repo, pr: a.pr }, { gh })
  const risk = classifyReviewRisk(files)
  const hasCi = risk.tier === 'light' ? hasGreenCi(gh, a.repo, pr.head) : false
  const opt = (k) => (a[k] ? read(a[k]) : '')
  const packets = buildPackets({ knowledge: localKnowledge(a.knowledge), specialty: process.env.APPROVE_EXEC_SPECIALTY, author: digestRoute(a['author-digest'], '作者'), repo: a.repo, number: Number(a.pr), issue: a.issue ?? pr.issue, prevHead: a['prev-head'], prevFindings: opt('prev-findings'), settled: opt('settled'), repoDir: a['repo-dir'], knownEnv: opt('known-env'), files, hasCi }, pr)
  const binding = reviewBinding(a.repo, a.pr, pr.head, a['author-digest'])
  const instruction = '\n完整报告中另起一行原样写入以下绑定值（在断言和成功行之前）：\nreview-binding ' + binding
  for (const field of ['review', 'e2e']) packets[field] = packets[field].replace('\nWorker 回报要求', instruction + '\nWorker 回报要求')
  return packets
}

if (isMain(import.meta.url)) {
  try { process.stdout.write(JSON.stringify(main(), null, 2) + '\n') } catch (e) { process.stderr.write(`review-packets: ${e.message}\n`); process.exitCode = 2 }
}
