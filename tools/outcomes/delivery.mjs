const minute = 60_000
const id = value => typeof value === 'string' && value.trim().length > 0
const time = value => Number.isSafeInteger(value) && value >= 0

function index(rows, key) {
  const result = new Map()
  for (const row of rows) {
    if (!id(row[key]) || result.has(row[key])) throw new Error(`Invalid or duplicate ${key}`)
    result.set(row[key], row)
  }
  return result
}

function verified(event) {
  return event.type === 'final' && event.mainVisible === true && event.substantive === true &&
    id(event.answerId) && id(event.body) && /[\p{L}\p{N}]/u.test(event.body.replace(/https?:\/\/\S+/gi, ''))
}

function evidence(requests, receipts) {
  const events = new Map()
  const knownPosts = new Set([...requests.values()].map(row => row.postId))
  const legacy = new Set()
  const owners = new Map()
  for (const event of receipts) {
    if (Object.keys(event).length === 1 && id(event.postId) && knownPosts.has(event.postId)) {
      legacy.add(event.postId)
      continue
    }
    const { requestId, seq } = event
    const request = requests.get(requestId)
    if (!request || !time(seq) || !seq || (event.postId != null && event.postId !== request.postId)) {
      throw new Error('Unmatched receipt or invalid sequence')
    }
    if (!events.has(requestId)) events.set(requestId, new Map())
    const history = events.get(requestId)
    // Concurrent writes at one version cannot be resolved by arrival order.
    const signature = JSON.stringify([event.type, event.answerId, event.body, event.mainVisible, event.substantive])
    const prior = history.get(seq)
    history.set(seq, prior && prior.signature !== signature ? { type: 'unknown', seq } : { ...event, signature })
    if (verified(event)) {
      if (!owners.has(event.answerId)) owners.set(event.answerId, new Set())
      owners.get(event.answerId).add(requestId)
    }
  }

  return ({ requestId, postId }) => {
    let status = legacy.has(postId) ? 'unknown' : 'pending'
    const history = [...(events.get(requestId)?.values() ?? [])]
    for (const event of history.sort((a, b) => a.seq - b.seq)) {
      if (verified(event) && owners.get(event.answerId).size === 1) status = 'delivered'
      else if (event.type === 'blocked') status = 'blocked'
      else if (event.type === 'ready') {
        if (status === 'pending') status = 'ready'
      } else if (event.type === 'queued' || event.type === 'sending') status = event.type
      else status = 'unknown'
    }
    return { requestId, status }
  }
}

function batchesFor(ordered, now) {
  const batches = []
  for (const request of ordered) {
    const { arrivedAt, requestId } = request
    let batch = batches.at(-1)
    if (!batch || arrivedAt >= batch.closesAt) {
      batch = { startsAt: arrivedAt, requestIds: [], delivered: true }
      batches.push(batch)
    }
    batch.requestIds.push(requestId)
    batch.closesAt = Math.min(arrivedAt + 15 * minute, batch.startsAt + 60 * minute)
    batch.delivered = batch.delivered && request.status === 'delivered'
  }
  for (const batch of batches) batch.delivered &&= now >= batch.closesAt
  return batches
}

function archiveFor(source, rows, closed) {
  if (!source || source.complete !== true || !rows.length ||
      ['pinned', 'takenOver', 'active', 'protected', 'newQuestion'].some(key => source[key] !== false) ||
      !rows.every(row => closed.has(row.requestId) && row.status === 'delivered')) return 'hold'
  if (source.readback === 'archived') return 'archived'
  return source.readback === 'open' ? 'candidate' : 'hold'
}

export function deliveryOutcome({ now, requests, receipts, sources = [] }) {
  if (!time(now)) throw new Error('Invalid snapshot time')
  const inventory = index(requests, 'requestId')
  const states = index(sources, 'sourceId')
  const select = evidence(inventory, receipts)
  const grouped = new Map(sources.map(source => [source.sourceId, []]))
  const ordered = [...inventory.values()].sort((a, b) => a.arrivedAt - b.arrivedAt)
  const rows = ordered.map(request => {
    const { sourceId, postId, arrivedAt } = request
    if (!id(sourceId) || !id(postId) || !time(arrivedAt) || arrivedAt > now) throw new Error('Invalid request')
    const row = select(request)
    if (!grouped.has(sourceId)) grouped.set(sourceId, [])
    grouped.get(sourceId).push(row)
    return { ...row, arrivedAt }
  })
  const batches = batchesFor(rows, now)
  const closed = new Set(batches.filter(batch => batch.delivered).flatMap(batch => batch.requestIds))
  return {
    batches,
    gaps: rows.filter(row => row.status !== 'delivered').map(({ requestId, status }) => ({ requestId, status })),
    sources: [...grouped].map(([sourceId, items]) => ({
      sourceId, archive: archiveFor(states.get(sourceId), items, closed)
    }))
  }
}
