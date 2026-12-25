// 由实际入剪顺序和音轨生成复核范围。外部只能提供观察结果，不能另传更短的待查清单。
export function reviewInput(pilot, rows, usage, evidence) {
  const { fps, track } = pilot;
  const offset = rows[0].start;
  const limit = rows.at(-1).end;
  const sample = usage === 'pilot';
  const shots = [];
  const lines = [];
  const cuts = [];
  for (const row of rows) {
    const shot = pilot.shots.find(s => s.id === row.id);
    const { id, start, end, source, sha256, maker, cutFrames = [] } = row;
    const contact = shot.contact && { ...shot.contact, frame: shot.contact.frame - offset };
    shots.push({ id, start: start - offset, end: end - offset, source, post: sha256, maker,
      contact, cutFrames: cutFrames.map(f => f - offset),
      ...(sample || usage === 'delivery' ? { master: evidence?.digest } : {}) });
    for (const line of shot.lines) {
      const cue = track.lines.find(c => c.id === line.id);
      lines.push({ ...line, start: cue.start - offset, end: cue.end - offset });
    }
    for (const cut of shot.cuts ?? []) {
      // 试片首尾只有一侧画面，边界切点留给全片复核。
      if (sample && (cut.frame === offset || cut.frame === limit)) continue;
      const local = { ...cut, frame: cut.frame - offset };
      if (cut.start != null) local.start = cut.start - offset;
      if (cut.end != null) local.end = cut.end - offset;
      if (sample) {
        if (Number.isSafeInteger(cut.start)) local.start = Math.max(0, local.start);
        if (Number.isSafeInteger(cut.end)) local.end = Math.min(limit - offset, local.end);
      }
      cuts.push(local);
    }
  }
  // 原声仅提供预期台词和时码。每种用途都要独立解码其实际混音。
  return { fps, usage, track: { sha256: evidence?.mix, lines }, shots, cuts,
    reviews: evidence?.reviews, previous: evidence?.previous };
}
