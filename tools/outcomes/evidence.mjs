// Only plain, decoded JSON snapshots enter the replay. Never echo rejected data.
function check(ok) {
  if (!ok) throw new TypeError('Invalid evidence snapshot')
}

const integer = n => Number.isSafeInteger(n) && n >= 0
const id = n => integer(n) && n > 0 && n <= 999999
const oneOf = (...values) => value => values.includes(value)
const list = valid => rows => Array.isArray(rows) &&
  Object.getPrototypeOf(rows) === Array.prototype &&
  Reflect.ownKeys(rows).length === rows.length + 1 &&
  Array.from({ length: rows.length }, (_, i) => Object.getOwnPropertyDescriptor(rows, i))
    .every(d => d?.enumerable && 'value' in d && valid(d.value))

function shape(fields) {
  return row => row !== null && typeof row === 'object' &&
    Object.getPrototypeOf(row) === Object.prototype &&
    Reflect.ownKeys(row).length === Object.keys(fields).length &&
    Object.entries(fields).every(([key, validate]) => {
      const d = Object.getOwnPropertyDescriptor(row, key)
      return d?.enumerable && 'value' in d && validate(d.value)
    })
}

const owners = { delivery: 'delivery', execution: 'executor', creative: 'creator' }
const expected = oneOf('delivered', 'preserved', 'square', 'unknown')
const context = { requestId: id, seq: integer, goalVersion: id, constraintVersion: id, expected }
const decision = shape({
  ...context, kind: oneOf('requirement', 'preference', 'userCorrection', 'exploration')
})
const event = shape({
  ...context, linkId: id, faultId: id, goal: oneOf(...Object.keys(owners)),
  actual: oneOf('delivered', 'preserved', 'square', 'missing', 'failed', 'unknown'),
  evidence: oneOf('receipt', 'final', 'trace', 'repeat', 'abandon', 'silence'),
  risk: oneOf('low', 'medium', 'high')
})
const health = { complete: v => typeof v === 'boolean', heartbeat: integer }
const snapshot = shape({
  version: oneOf(1), now: integer, ttl: integer, checkpoint: integer,
  inventory: shape({ ...health, ids: list(id) }),
  sources: list(shape({
    ...health, source: oneOf('ledger', 'observer', 'executor'), events: list(event)
  })),
  decisions: list(decision)
})

function timeline(decisions) {
  const accepted = []
  let previous
  for (const d of decisions.sort((a, b) => a.seq - b.seq)) {
    check(previous !== d.seq)
    previous = d.seq
    const last = accepted.at(-1)
    if (last && d.kind !== 'userCorrection' &&
        (last.kind === 'preference' || last.kind === 'userCorrection')) continue
    accepted.push(d)
  }
  return accepted
}

const signals = new Set(['repeat', 'abandon', 'silence'])

function classify(e, rules) {
  if (e.proofs.every(p => signals.has(p.evidence)) ||
      e.expected === 'unknown' || e.actual === 'unknown') return 'unknown'
  const active = rules.findLast(d => d.seq <= e.seq)
  if (!active || active.goalVersion !== e.goalVersion ||
      active.constraintVersion !== e.constraintVersion || active.expected !== e.expected) return 'unknown'
  if (active.kind === 'exploration') return 'exploration'
  if (e.expected !== e.actual) return 'deviation'
  return rules.some(d => d.seq > e.seq && d.kind === 'userCorrection' &&
    d.expected !== e.expected) ? 'changedMind' : 'matched'
}

function replay(requestId, reports, decisions, listed, incidents) {
  const rules = timeline(decisions)
  const gaps = new Set()
  if (!listed) gaps.add('unlisted')
  if (!reports.length) gaps.add('missing')
  const events = []
  const open = new Map()
  const seen = new Set()
  const successes = new Set()
  reports.sort((a, b) => a.seq - b.seq || a.source.localeCompare(b.source) ||
    a.evidence.localeCompare(b.evidence))
  for (const report of reports) {
    const { source, evidence, ...fact } = report
    const last = events.at(-1)
    if (last?.seq === fact.seq) {
      check(Object.keys(fact).every(k => last[k] === fact[k]))
      if (last.proofs.some(p => p.source === source && p.evidence === evidence)) {
        gaps.add('duplicate')
        continue
      }
      last.proofs.push({ source, evidence })
    } else {
      events.push({ ...fact, proofs: [{ source, evidence }] })
    }
  }
  for (const e of events) {
    e.classification = classify(e, rules)
    const key = [e.goal, e.faultId, e.goalVersion, e.constraintVersion, e.expected].join('-')
    const final = e.proofs.some(p => p.evidence === 'final')
    if (e.expected === e.actual && e.actual !== 'unknown' &&
        e.proofs.some(p => !signals.has(p.evidence))) {
      if (final) successes.delete(key)
      else successes.add(key)
    }
    if (e.classification === 'unknown') gaps.add('unknown')
    if (e.classification === 'deviation') {
      if (!open.has(key)) {
        const incident = {
          incidentId: [requestId, key, e.seq].join('-'), requestId, owner: owners[e.goal],
          events: [], recovered: false, recurrence: seen.has(key)
        }
        seen.add(key)
        open.set(key, incident)
        incidents.push(incident)
      }
      open.get(key).events.push(e)
    } else if (['matched', 'changedMind'].includes(e.classification)) {
      if (!final) continue
      const incident = open.get(key)
      if (incident) {
        incident.events.push(e)
        incident.recovered = true
        open.delete(key)
      }
    }
  }
  if (successes.size) gaps.add('missingFinal')
  return { requestId, decisions: rules, events, gaps: [...gaps] }
}

export function eventsV1(input) {
  try {
    check(snapshot(input))
    const { inventory, sources, decisions, now, ttl, checkpoint } = input
    check(checkpoint <= now && new Set(sources.map(s => s.source)).size === sources.length)
    const complete = sources.length > 0 && [inventory, ...sources].every(s =>
      s.complete && s.heartbeat <= now && now - s.heartbeat <= ttl)
    const ids = new Set(inventory.ids)
    const reports = sources.flatMap(s => s.events.map(e => ({ ...e, source: s.source })))
    for (const row of [...reports, ...decisions]) {
      check(row.seq <= now)
      ids.add(row.requestId)
    }
    const incidents = []
    const requests = [...ids].sort((a, b) => a - b).map(n => {
      const belongs = row => row.requestId === n
      return replay(n, reports.filter(belongs), decisions.filter(belongs),
        inventory.ids.includes(n), incidents)
    })
    return {
      version: 1, status: complete ? 'complete' : 'unknown',
      checkpoint: complete ? now : checkpoint, requests, incidents,
      failureCount: complete && !requests.some(r => r.gaps.some(g => g !== 'duplicate'))
        ? incidents.length : null
    }
  } catch {
    throw new TypeError('Invalid evidence snapshot')
  }
}
