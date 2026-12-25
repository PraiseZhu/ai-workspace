import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { eventsV1 } from './evidence.mjs'
import { ciOutcome } from './compare-ci.mjs'
import { deliveryOutcome } from './delivery.mjs'
import { evaluationOutcome } from './evaluate.mjs'

const day = 86400000
const validTime = t => Number.isSafeInteger(t) && t >= 0

function expire(d, at) {
  if (at >= d.expires && !['accepted', 'rejected', 'superseded', 'expired'].includes(d.status)) {
    d.status = 'expired'
    d.history.push({ at: d.expires, action: 'expired' })
  }
}

// Replay the full clock history, including ticks with no observations.
export function agenda(events, ticks, policy = {}) {
  const { timeZone = 'UTC', weekday = 'Sun', hour = 9, limit = 3, windowDays = 7,
    investigate = 2, early = 3, remindDays = 7 } = policy
  if (![limit, windowDays, investigate, early, remindDays].every(n => Number.isSafeInteger(n) && n > 0)
    || limit > 3 || !Number.isInteger(hour) || hour < 0 || hour > 23
    || !['Sun','Mon','Tue','Wed','Thu','Fri','Sat'].includes(weekday)) throw Error('invalid policy')
  const clock = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23',
    year: 'numeric', month: 'numeric', day: 'numeric', weekday: 'short', hour: 'numeric' })
  const queue = new Map()
  const periods = new Set()
  const reports = []
  const risks = []
  const timeline = [...events, ...ticks.map(at => ({ at, action: 'tick' }))]
  for (const e of timeline.sort((a, b) => a.at - b.at)) {
    const { at, id, action } = e
    if (!validTime(at)) throw Error('invalid time')
    if (action !== 'tick') {
      if (!Number.isSafeInteger(id) || id < 1) throw Error('invalid decision')
      if (!queue.has(id)) queue.set(id, { id, owner: e.owner ?? 'executor', status: 'open',
        history: [], facts: [], created: at, reminders: 0 })
      const d = queue.get(id)
      expire(d, at)
      if (d.status === 'superseded') continue
      if (['expired', 'accepted'].includes(d.status) && action !== 'superseded') continue
      if (d.status === 'rejected' && !['fact', 'superseded'].includes(action)) continue
      if (action === 'fact') {
        if (!Number.isSafeInteger(e.fact) || e.fact < 1) throw Error('invalid fact')
        if (d.facts.some(f => f.fact === e.fact)) continue
        d.facts.push({ fact: e.fact, at })
        if (d.status === 'rejected') {
          if (at <= d.history.at(-1).at) continue
          d.status = 'open'
          d.newEvidence = true
        }
        d.count = d.facts.filter(f => at - f.at <= windowDays * day).length
        if (d.count >= investigate) d.investigate = true
        if (e.major === true) {
          risks.push({ id, at, fact: e.fact })
          d.reason = 'risk'
        } else if (d.corrected != null && at > d.corrected) d.reason = 'recurrence'
        else if (d.count >= early) d.reason = 'repeat'
      } else if (action === 'correct') d.corrected = at
      else if (action === 'propose') {
        d.proposed = true
        if (e.expires != null) {
          if (!validTime(e.expires)) throw Error('invalid deadline')
          d.expires = e.expires
        }
      } else if (['accepted', 'rejected', 'deferred', 'superseded'].includes(action)) {
        if (action === 'deferred' && !(validTime(e.until) && e.until > at)) throw Error('invalid deferral')
        d.status = action
        d.until = e.until
        delete d.reason
      } else throw Error('invalid action')
      d.history.push(action === 'deferred' ? { at, action, until: e.until } : { at, action })
      expire(d, at)
      continue
    }
    const local = Object.fromEntries(clock.formatToParts(at).map(p => [p.type, p.value]))
    const date = [local.year, local.month, local.day].join('-')
    const scheduled = local.weekday === weekday && Number(local.hour) >= hour && !periods.has(date)
    if (scheduled) periods.add(date)
    const items = []
    for (const d of [...queue.values()].sort((a, b) => Number(a.requested != null) - Number(b.requested != null))) {
      if (d.status === 'deferred' && at >= d.until) d.status = 'open'
      if (!['open','unanswered','deferred'].includes(d.status)) continue
      expire(d, at)
      if (d.status === 'expired' || d.status === 'deferred') continue
      const reminder = d.requested != null
      // A new finding remains visible even after the reminder allowance is spent.
      const flag = reminder && d.reminders > 0
      if (flag && !d.reason && !d.newEvidence) continue
      if (reminder && !flag && !d.reason && at - d.requested < remindDays * day) continue
      if (!d.reason && !(scheduled && d.proposed && items.length < limit)) continue
      let action = 'flag'
      if (!flag) {
        action = reminder ? 'reminder' : 'request'
        if (reminder) d.reminders++
        else d.requested = at
        d.status = 'unanswered'
      }
      d.history.push({ at, action })
      const item = { id: d.id, owner: d.owner, action, reason: d.reason ?? (d.newEvidence ? 'new-evidence' : 'agenda') }
      if (d.reason) reports.push({ at, kind: 'immediate', items: [item] })
      else items.push(item)
      delete d.reason
      delete d.newEvidence
    }
    if (items.length) reports.push({ at, kind: Number(local.day) <= 7 ? 'monthly' : 'weekly', items })
  }
  return { decisions: [...queue.values()], reports, risks }
}

function health(now, audit, evidence, delivery, evaluation) {
  const gaps = []
  if (!validTime(audit?.heartbeat) || !validTime(audit.ttl) || audit.heartbeat > now ||
      now - audit.heartbeat > audit.ttl) gaps.push('checker')
  if (evidence.status !== 'complete' || !evidence.requests.length ||
      evidence.requests.some(r => r.gaps.some(g => g !== 'duplicate'))) gaps.push('registry')
  if (!audit?.messages?.length || delivery.gaps.length ||
      audit.messages.some(id => !delivery.batches.some(b => b.delivered && b.requestIds.includes(id))))
    gaps.push('delivery')
  if (!audit?.scores?.length || !evaluation.rows.length ||
      evaluation.rows.some(r => !audit.scores.some(s => s.requestId === r.requestId)) ||
      audit.scores.some(s => typeof s.final !== 'boolean' ||
        !evaluation.rows.some(r => r.requestId === s.requestId && r.final === s.final))) gaps.push('scorer')
  return { healthy: !gaps.length, gaps }
}

const measures = ['interventions', 'wait', 'falseBlocks', 'cost', 'missedGoals']
export function verdict(trial, healthy, evaluation) {
  const { baseline, candidate, days, incidents, adjudicated, crossFault, userFeedback } = trial
  const delta = {}
  for (const key of measures) {
    const values = [baseline?.[key], candidate?.[key]]
    const comparable = key !== 'cost' || (/^[A-Z]{3}$/.test(baseline?.currency) && baseline.currency === candidate?.currency)
    delta[key] = comparable && values.every(v => Number.isFinite(v) && v >= 0) ? values[1] - values[0] : null
  }
  const hazards = ['unauthorized', 'misattribution', 'missedAlert', 'wrongArchive']
  const reasons = hazards.filter(k => candidate?.[k] === true)
  if (evaluation.stop) reasons.push('evaluation')
  if (userFeedback === 'worse') reasons.push('userRegression')
  if (delta.missedGoals > 0) reasons.push('goalRegression')
  const due = (Number.isFinite(days) && days >= 7) || (validTime(incidents) && incidents >= 20)
  const coverage = due && validTime(incidents) && validTime(adjudicated) && adjudicated >= 10 &&
    adjudicated <= incidents && crossFault === true
  let recommendation = 'observe'
  if (reasons.length) recommendation = 'withdraw'
  else if (healthy && coverage && hazards.every(k => candidate?.[k] === false) && !Object.values(delta).includes(null) &&
      (delta.missedGoals < 0 || delta.interventions < 0)) {
    recommendation = Object.values(delta).some(v => v > 0) ? 'narrow' : 'adopt'
  }
  return { recommendation, reasons, due, coverage, delta, experience: ['better', 'worse', 'same'].includes(userFeedback) ? userFeedback : 'unknown' }
}

export async function review(input) {
  const { snapshot, ci, delivery, evaluation, audit, trial, events, ticks, policy } = input
  const evidence = eventsV1(snapshot)
  const checks = await ciOutcome(ci)
  const answers = deliveryOutcome(delivery)
  const scores = evaluationOutcome({ ...evaluation, evidence })
  const integrity = health(snapshot.now, audit, evidence, answers, scores)
  const result = verdict(trial, integrity.healthy, scores)
  const proposals = events.map(e => {
    if (e.incidentId == null) return e
    const incident = evidence.incidents.find(i => i.incidentId === e.incidentId)
    if (!incident) throw Error('unknown incident')
    return { ...e, owner: incident.owner }
  })
  const { first, final, intervention, wait, costs, sideEffects, submissions } = scores
  return { ...agenda(proposals, ticks, policy), integrity, result, incidents: evidence.incidents,
    checks, delivery: { gaps: answers.gaps, sources: answers.sources },
    evaluation: { first, final, intervention, wait, costs, sideEffects, submissions,
      plans: scores.rows.map(r => ({ requestId: r.requestId, decisions: r.runs.map(run => run.decision ?? null) })) } }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(await review(JSON.parse(readFileSync(0, 'utf8'))), null, 2))
  } catch {
    console.error('无法复盘，请检查脱敏输入与版本')
    process.exitCode = 1
  }
}
