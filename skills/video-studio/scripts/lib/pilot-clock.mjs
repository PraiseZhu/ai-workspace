const minute = 60_000;
const checkpoints = [
  [30, 'check', '核对分镜和原声'],
  [120, 'pilot', '提交带声试片或说明阻断'],
  [240, 'animatic', '报告动态样片'],
  [480, 'candidate', '报告候选全片'],
  [720, 'production', '报告制作样片'],
  [1440, 'delivery', '报告交付进展'],
];

export function pilotClock({ startedAt, now, pauses = [], events = [] }, digest, previewAt, previewMedia) {
  const inRange = t => Number.isSafeInteger(t) && t >= startedAt && t <= now;
  if (!Number.isSafeInteger(startedAt) || startedAt < 0 || !inRange(now)) throw new Error('任务时钟无效');
  let pausedMs = 0;
  let paused = false;
  let previous = startedAt;
  for (const { start, end } of pauses) {
    if (paused || !inRange(start) || start < previous || !inRange(end ?? now) || start > (end ?? now)) {
      throw new Error('暂停区间越界或重叠');
    }
    paused = end == null;
    previous = end ?? now;
    pausedMs += previous - start;
  }

  // 收到相同成果的重试、心跳、旧版、未来及未核验的记录都不推进时钟。
  const seen = new Set();
  const first = new Map();
  let last = startedAt;
  if (previewAt != null) {
    if (!inRange(previewAt)) throw new Error('试片交付时间越界');
    seen.add(previewMedia);
    first.set('pilot', previewAt);
    last = previewAt;
  }
  const ordered = events.filter(e => inRange(e?.at)).sort((a, b) => a.at - b.at);
  for (const e of ordered) {
    if (e.digest !== digest || e.verified !== true ||
        typeof e.artifact !== 'string' || !/^[a-f0-9]{64}$/.test(e.artifact) ||
        seen.has(e.artifact) || e.stage === 'pilot' || !checkpoints.some(([, key]) => key === e.stage)) continue;
    seen.add(e.artifact);
    if (!first.has(e.stage)) first.set(e.stage, e.at);
    last = Math.max(last, e.at);
  }

  const elapsedMs = now - startedAt;
  const reports = checkpoints.map(([minutes, stage, action]) => {
    const due = startedAt + minutes * minute;
    const at = first.get(stage);
    let status = 'pending';
    if (at != null) status = at <= due ? 'done' : 'late';
    else if (now >= due) status = stage === 'pilot' ? 'blocked' : 'due';
    return { stage, action, due, status, at: at ?? null };
  });
  const idleMs = now - last;
  const outstanding = reports.find(r => r.at === null);
  const next = idleMs >= 30 * minute && outstanding
    ? (paused ? '确认暂停原因和恢复条件' : outstanding.action) : null;
  return { elapsedMs, workMs: elapsedMs - pausedMs, pausedMs, paused, idleMs, next, reports };
}
