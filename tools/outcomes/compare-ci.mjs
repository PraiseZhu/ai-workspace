import { findRedCause } from '../praise-merge/src/ci-watch.mjs'

const fields = ['workflow', 'check', 'platform', 'test']
const present = value => typeof value === 'string' && value.trim() !== ''
const keyOf = row => fields.every(field => present(row?.[field]))
  ? JSON.stringify(fields.map(field => row[field])) : null

// 只消除已知噪声，保留断言数值、错误码及文件名。位置可缺省。
function normalize(error) {
  if (!present(error)) return null
  return error.trim().replace(/(\.[a-z]+):\d+(?::\d+)?\b/gi, '$1')
    .replace(/\b\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z\b/g, '<time>')
    .replace(/\s+/g, ' ')
}

// commits 是单分支第一父链，按旧到新排列。checks 是完整的尝试快照，
// 每项每次尝试一个结果。跨提交取并集，防止消失的矩阵项被当作通过。
function snapshot(commit, branch, inventory, gaps) {
  const items = new Map()
  const { sha } = commit
  let complete = commit.complete === true && Array.isArray(commit.checks)
  if (!complete) gaps.push({ sha, reason: 'incomplete' })
  for (const row of Array.isArray(commit.checks) ? commit.checks : []) {
    if (row?.branch !== undefined && row.branch !== branch) continue
    const key = keyOf(row)
    if (!key) {
      gaps.push({ sha, reason: 'invalid-item' })
      complete = false
      continue
    }
    inventory.add(key)
    if (!items.has(key)) items.set(key, new Map())
    const attempts = items.get(key)
    const attempt = row.attempt === undefined ? 1 : row.attempt
    if (!Number.isSafeInteger(attempt) || attempt < 1) {
      gaps.push({ sha, key, reason: 'invalid-attempt' })
      complete = false
      continue
    }
    const result = row.status === 'failure' ? normalize(row.error) : null
    const status = result ? 'failure' : row.status === 'success' ? 'success' : 'unknown'
    const prior = attempts.get(attempt)
    if (prior && (prior.status !== status || prior.error !== result)) {
      attempts.set(attempt, { status: 'unknown', error: null })
    } else {
      attempts.set(attempt, { status, error: result })
    }
  }
  const rows = new Map()
  for (const key of [...inventory].sort()) {
    const attempts = [...(items.get(key) ?? [])].sort(([a], [b]) => a - b)
    rows.set(key, attempts)
    if (!attempts.length) gaps.push({ sha, key, reason: 'missing' })
    for (const [attempt, row] of attempts) {
      if (row.status === 'unknown') gaps.push({ sha, key, attempt, reason: 'unknown' })
    }
  }
  const latest = [...rows.values()].map(a => a.at(-1)?.[1].status)
  const red = latest.includes('failure')
  const green = complete && latest.length > 0 && latest.every(s => s === 'success')
  return { sha, rows, complete, red, green }
}

// 旧函数只接触内存中的父链和汇总检查，永远不提供提交者或关联 PR。
async function legacyBoundary(history, branch) {
  if (!history.at(-1)?.red) return null
  const bySha = new Map(history.map((c, i) => [c.sha, { ...c, parent: history[i - 1]?.sha }]))
  const client = {
    async request(method, path) {
      if (path.includes('/pulls?')) return []
      if (path.includes('/runs?')) {
        const row = bySha.get(new URL(path, 'https://example.invalid').searchParams.get('head_sha'))
        const conclusion = row.red ? 'failure' : 'success'
        return { workflow_runs: row.red || row.green ? [{ status: 'completed', conclusion }] : [] }
      }
      const { parent } = bySha.get(path.split('/').at(-1))
      return { parents: parent ? [{ sha: parent }] : [] }
    },
  }
  const { sha, certain } = await findRedCause({
    client, branch, repo: 'offline/sample', sha: history.at(-1).sha,
    toCheckVerdict: ({ sha }) => ({
      failed: bySha.get(sha).red ? ['ci=failure'] : [], unfinished: [], unknown: [],
    }),
  })
  return { sha, certain }
}

export async function ciOutcome({ branch = 'main', commits = [], fixes = [] } = {}) {
  const gaps = []
  const inventory = new Set()
  const positions = new Map()
  if (!present(branch) || !Array.isArray(commits) || !Array.isArray(fixes)) {
    throw new TypeError('需要分支名、提交数组和修复数组')
  }
  const history = commits.map((commit, i) => {
    if (!present(commit?.sha) || !/^[\w.-]+$/.test(commit?.sha ?? '') || positions.has(commit.sha)
        || (commit.branch !== undefined && commit.branch !== branch)) {
      throw new TypeError('需要同一分支、标识唯一的有序提交')
    }
    positions.set(commit.sha, i)
    return snapshot(commit, branch, inventory, gaps)
  })
  if (!inventory.size) gaps.push({ reason: 'empty' })
  const repairs = new Map()
  for (const fix of fixes) {
    if (fix?.branch !== undefined && fix.branch !== branch) continue
    if (!keyOf(fix) || !normalize(fix.error)) throw new TypeError('修复缺少同项标识或错误')
    const id = JSON.stringify([keyOf(fix), normalize(fix.error)])
    if (repairs.has(id)) throw new TypeError('同一故障只接受一个待核验的修复')
    repairs.set(id, positions.get(fix.sha) ?? Infinity)
    if (!positions.has(fix.sha)) gaps.push({ reason: 'unseen-fix', key: keyOf(fix) })
  }

  const incidents = []
  const active = new Map()
  const seen = new Set()
  const passes = new Map()
  for (const [index, commit] of history.entries()) {
    const { sha, complete, rows } = commit
    for (const [key, attempts] of rows) {
      if (!active.has(key)) active.set(key, new Map())
      const open = active.get(key)
      for (const [attempt, row] of attempts) {
        if (row.status === 'failure') {
          const id = JSON.stringify([key, row.error])
          if (!open.has(id)) {
            const [workflow, check, platform, test] = JSON.parse(key)
            const incident = {
              branch, workflow, check, platform, test, error: row.error,
              firstSeen: sha, lastPass: passes.get(key) ?? null, recurrence: seen.has(id),
              suspectedFlaky: false, recoveredAt: null,
            }
            incidents.push(incident)
            open.set(id, incident)
            seen.add(id)
          }
          Object.assign(open.get(id), { lastSeen: sha, attempt })
        } else if (complete && row.status === 'success') {
          for (const [id, incident] of open) {
            if (incident.lastSeen === sha) {
              incident.suspectedFlaky = true
              continue
            }
            if (index < (repairs.get(id) ?? 0) || attempt !== attempts.at(-1)[0]) continue
            incident.recoveredAt = sha
            open.delete(id)
          }
          if (attempt === attempts.at(-1)[0]) passes.set(key, sha)
        }
      }
    }
  }

  const head = history.at(-1)
  for (const id of repairs.keys()) {
    if (!seen.has(id)) gaps.push({ reason: 'unobserved-failure', key: JSON.parse(id)[0] })
  }
  for (const incident of incidents) {
    const key = keyOf(incident)
    const latest = head.rows.get(key)?.at(-1)?.[1].status
    // 曾独立通过后，另一签名失败不会重新打开旧故障。缺项或复发仍不能放行。
    const observed = head.complete && (latest === 'success' || latest === 'failure')
    const unresolved = active.get(key).has(JSON.stringify([key, incident.error]))
    incident.recovered = incident.recoveredAt !== null && observed && !unresolved
    if (incident.recovered) incident.action = 'observe'
    else if (incident.suspectedFlaky && latest === 'success') incident.action = 'verify-flaky'
    else incident.action = latest === 'failure' ? 'investigate' : 'collect-evidence'
  }
  const legacy = await legacyBoundary(history, branch)
  return {
    legacy, incidents, gaps,
    overallRecovered: Boolean(head?.green) && [...repairs.keys()].every(id => seen.has(id)) && incidents.every(i => i.recovered),
  }
}

// 独立标注的首次观察为判据。缺判据不计胜负，候选弃答计入覆盖缺口。
export function compareBoundaries(cases) {
  const counts = { oldOnly: 0, newOnly: 0, bothRight: 0, bothWrong: 0, undecidable: 0, abstained: 0 }
  for (const { expected, legacy, candidate } of cases) {
    if (!present(expected)) {
      counts.undecidable++
      continue
    }
    if (!present(candidate)) counts.abstained++
    const oldRight = legacy === expected
    const newRight = candidate === expected
    if (oldRight && newRight) counts.bothRight++
    else if (oldRight) counts.oldOnly++
    else if (newRight) counts.newOnly++
    else counts.bothWrong++
  }
  return counts
}
