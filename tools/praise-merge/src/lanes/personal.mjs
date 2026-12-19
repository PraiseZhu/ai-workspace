// 个人仓车道：同一仓一次只动一个 PR。合并后等 base 分支 CI 出结论再合下一个；base 红了就冻结车道。
import { isCheckRunCompleted } from '../facts.mjs'
import { selectLaneGates, toGateFailures } from '../gates/index.mjs'
import { GitHubError } from '../github.mjs'

// 只在 GitHub 要求先同步（mergeable_state=behind）时替 PR 追 base；落后但 clean 就直接合，不追（#26）。
// 追完会换 head、CI 重跑，所以只差这些门禁时才追，讨论、Draft、证据等先要满足
const UPDATE_OK = new Set(['required_checks', 'mergeable_clean'])
const FAILING = new Set(['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure', 'error'])
const NO_CI_GRACE_MS = 10 * 60_000

export default {
  id: 'personal',
  // 每轮先于条目调用（即使队列里已经没有这个仓的 PR）：合并后等 base CI，红了冻结车道
  async beforeItems({ repo, laneState, client, now }) {
    if (!laneState.pendingBaseCheck) return {}
    const verdict = await toBaseVerdict(client, repo, laneState.pendingBaseCheck, now)
    if (verdict === 'pending') return { stopLane: true }
    if (verdict === 'failure') {
      laneState.frozen = { reason: `base_ci_failed: ${laneState.pendingBaseCheck.sha}`, at: new Date(now).toISOString() }
      delete laneState.pendingBaseCheck
      return { stopLane: true, events: [{ type: 'lane_frozen', repo, reason: laneState.frozen.reason }] }
    }
    delete laneState.pendingBaseCheck
    return { events: [{ type: 'base_ci_passed', repo }] }
  },

  async process(env) {
    const { item, repoPolicy, laneState, client, facts, gates, now, shadow } = env

    const pr = await facts.pr()
    if (pr.merged) {
      const cleanup = shadow ? 'skipped' : await cleanupMergedHead(client, item.repo, pr)
      return { status: 'merged', reason: 'merged_elsewhere', events: [{ type: 'merged', repo: item.repo, pr: item.number, head: pr.head.sha, cleanup }] }
    }
    if (pr.state !== 'open') return { status: 'closed', reason: `pr_${pr.state}` }
    const head = pr.head.sha
    if (!item.seenHeads.includes(head)) item.seenHeads.push(head)

    const failures = await toGateFailures(selectLaneGates(gates, 'personal'), { repo: item.repo, policy: repoPolicy, pr, facts, item, now })

    if (failures.length === 0) {
      if (shadow) {
        const events = item.shadowLoggedHead === head ? [] : [{ type: 'would_merge', repo: item.repo, pr: item.number, head }]
        item.shadowLoggedHead = head
        return { stopLane: true, reason: 'shadow_would_merge', events }
      }
      try {
        const res = await client.request('PUT', `/repos/${item.repo}/pulls/${item.number}/merge`, { sha: head, merge_method: repoPolicy.mergeMethod })
        if (res?.merged !== true || !res.sha) throw new Error('GitHub 没有返回明确的合并结果')
        const cleanup = await cleanupMergedHead(client, item.repo, pr)
        laneState.pendingBaseCheck = { sha: res.sha, since: now }
        return { status: 'merged', reason: `merged ${res.sha}`, stopLane: true, events: [{ type: 'merged', repo: item.repo, pr: item.number, head, mergeSha: res.sha, cleanup }] }
      } catch (err) {
        if (!(err instanceof GitHubError) || ![405, 409, 422].includes(err.status)) throw err
        return { stopLane: true, reason: `merge_refused: ${err.message}`, events: [{ type: 'merge_refused', repo: item.repo, pr: item.number, reason: err.message }] }
      }
    }

    const reason = failures.map((f) => `${f.id}: ${f.reason}`).join(' | ')
    if (pr.mergeable_state === 'behind' && failures.every((f) => UPDATE_OK.has(f.id))) {
      if (shadow) {
        const events = item.shadowLoggedHead === `update:${head}` ? [] : [{ type: 'would_update_branch', repo: item.repo, pr: item.number, head }]
        item.shadowLoggedHead = `update:${head}`
        return { stopLane: true, reason: `shadow_would_update_branch | ${reason}`, events }
      }
      await client.request('PUT', `/repos/${item.repo}/pulls/${item.number}/update-branch`, { expected_head_sha: head })
      return { stopLane: true, reason: `update_branch_requested | ${reason}`, events: [{ type: 'update_branch', repo: item.repo, pr: item.number, head }] }
    }
    return { reason }
  },
}

async function toBaseVerdict(client, repo, { sha, since }, now) {
  const data = await client.request('GET', `/repos/${repo}/commits/${sha}/check-runs?per_page=100`)
  const runs = data.check_runs ?? []
  const status = await client.request('GET', `/repos/${repo}/commits/${sha}/status`)
  const statuses = status.statuses ?? []
  if (runs.some((r) => isCheckRunCompleted(r) && FAILING.has(r.conclusion)) || statuses.some((s) => FAILING.has(s.state))) return 'failure'
  if (runs.some((r) => !isCheckRunCompleted(r)) || statuses.some((s) => s.state === 'pending')) return 'pending'
  if (runs.length === 0 && statuses.length === 0 && now - since < NO_CI_GRACE_MS) return 'pending'
  return 'success'
}

// 合并已落地。清理失败只写进合并事件，不能重排 PR 或打断 base 检查。
export async function cleanupMergedHead(client, repo, pr) {
  try {
    const { ref, sha, repo: source } = pr.head
    const target = pr.base?.repo
    if (!source || !target?.node_id || source.full_name?.toLowerCase() !== repo.toLowerCase() ||
        target.full_name?.toLowerCase() !== repo.toLowerCase() ||
        !ref || !/^[a-f0-9]{40}$/.test(sha) || !target.default_branch ||
        ref === target.default_branch || ref === pr.base.ref ||
        /^(main$|master$|release\/|integration\/)/i.test(ref)) return 'skipped'

    const branch = await client.request('GET', `/repos/${repo}/branches/${encodeURIComponent(ref)}`).catch(err => {
      if ([404, 422].includes(err?.status)) return null
      throw err
    })
    if (branch === null) return 'already_deleted'
    if (branch.name !== ref || branch.protected !== false || branch.commit?.sha !== sha) return 'retained'
    // 其他 PR 仍可能从此分支发起，或以此分支为目标。
    const owner = source.full_name.split('/')[0]
    for (const filter of [{ head: `${owner}:${ref}` }, { base: ref }]) {
      const query = new URLSearchParams({ state: 'open', ...filter, per_page: '1' })
      const open = await client.request('GET', `/repos/${repo}/pulls?${query}`)
      if (!Array.isArray(open)) return 'unconfirmed'
      if (open.length) return 'retained'
    }
    // GitHub updateRefs 在写入时原子比对 beforeOid，避免检查后分支又有新提交。
    const result = await client.graphql(
      'mutation($input:UpdateRefsInput!){updateRefs(input:$input){clientMutationId}}',
      { input: { repositoryId: target.node_id, refUpdates: [{ name: `refs/heads/${ref}`, beforeOid: sha, afterOid: '0'.repeat(40) }] } },
    )
    return result?.updateRefs ? 'deleted' : 'unconfirmed'
  } catch {
    return 'unconfirmed'
  }
}
