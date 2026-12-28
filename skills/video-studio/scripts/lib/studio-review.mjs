import { handoff, invalidate, locateDeviation } from './director-shot.mjs';

// 由实际入剪顺序和音轨生成复核范围。外部只能提供观察结果，不能另传更短的待查清单。
export function reviewInput(pilot, rows, usage, evidence) {
  const { fps, track } = pilot;
  // 有人物选择底稿的片子先核首看原话，再进入带答案的逐窗复核。
  if (pilot.choice && usage === 'delivery') {
    const first = evidence?.first;
    const original = { revision: pilot.choice.director.intent.revision, version: pilot.choice.version,
      picture: evidence?.digest, mix: evidence?.mix };
    const view = blindView(pilot.choice, original, first?.seenAnswer);
    const outcome = compareChoice(view, first);
    if (outcome === '误读' || outcome === '未证实') throw new Error('首看' + outcome + '，请定位首处偏差');
  }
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

// 首看包只取原件，连 qc 交接里的目标和核对题也要等复述后再打开。
export function blindView(pkg, original, seenAnswer) {
  if (seenAnswer !== false) throw new Error('需要未看过答案的首看者');
  const source = handoff(pkg, 'qc', { original }).original;
  return { original: source, questions: ['发生了什么？', '你什么时候改变了预期？', '依据是什么？'] };
}

// 主控保存原话后按实际所见归类。情绪含义没有唯一答案。
export function compareChoice(view, record) {
  if (!['version', 'picture', 'mix'].every(k => record?.original?.[k] === view.original[k]) ||
      typeof record.words !== 'string' || !record.words.trim()) throw new Error('缺同版首看复述');
  if (record.contact === true || record.beforeSuccess === false) return '误读';
  if (record.contact !== false || record.beforeSuccess !== true || record.withdrew !== true) return '未证实';
  return record.openMeaning ? '允许歧义' : '核心成立';
}

export function firstRepair(observation) {
  const result = locateDeviation(observation);
  if (result.action === 'repair_seam' && observation.spliceFailed === false &&
      observation.soundWrong === true) return { ...result, action: 'repair_mix' };
  return result;
}

// 保留原锚点依赖传播。裁剪和变速只改变入剪区段，无需重做源镜头。
export function recheck(previous, next) {
  const checks = new Set(invalidate(previous, next));
  const old = new Map(previous.map(s => [s.id, s]));
  for (const shot of next) {
    const before = old.get(shot.id);
    if (['cut', 'end', 'source', 'speed', 'fps', 'sourceFps'].some(k => before?.[k] !== shot[k]))
      checks.add('picture:' + shot.id);
  }
  const affected = s => ['mix', 'picture', 'lip'].some(kind => checks.has(kind + ':' + s.id));
  next.slice(1).forEach((right, i) => {
    const left = next[i];
    if (affected(left) || affected(right)) checks.add('seam:' + left.id + '→' + right.id);
  });
  for (const shot of [...previous, ...next]) {
    const before = old.get(shot.id);
    const current = next.find(s => s.id === shot.id);
    if (!current || !before || affected(shot) ||
        ['sha256','start','expected_events','intentional','props','must_keep'].some(k =>
          JSON.stringify(before[k]) !== JSON.stringify(current[k]))) {
      if (!shot.props && !shot.must_keep) continue;
      checks.add('picture:' + shot.id);
      checks.add('mix:' + shot.id);
      for (const subject of [...(shot.props ?? []), ...(shot.must_keep ?? [])].map(s => s.subject).filter(Boolean)) {
        for (const other of next) {
          if ([...(other.props ?? []), ...(other.must_keep ?? [])].some(s => s.subject === subject))
            checks.add('state:' + other.id + ':' + subject);
        }
      }
    }
  }
  for (const [i,right] of next.entries()) {
    if (i && (affected(right) || affected(next[i-1]))) checks.add('seam:' + next[i-1].id + '→' + right.id);
  }
  checks.add('final');
  return [...checks];
}

const stated = v => typeof v === 'string' && v.trim().length > 0;

// 只允许中性引用进入首听包。导演判读单独提供，不能改写已经收下的原话。
export function firstListen({ usage, version, picture, mix, edit }, { start, end }) {
  return { original:{ usage, version, picture, mix, edit }, start, end,
    questions:['谁在说话？','你听出了什么？','哪个瞬间让你有这种感觉？'] };
}

export function judgeLine(view, line, record, comparison) {
  const { start, end } = view;
  const point = { start, end, line:line.id };
  if (!Object.entries(view.original).every(([k,v]) => v != null && record?.original?.[k] === v) ||
      record.seenAnswer !== false || record.listened !== true || record.speed !== 1 ||
      record.start !== start || record.end !== end || !Number.isSafeInteger(record.frame) ||
      record.frame < start || record.frame >= end ||
      ![record.listener,record.speaker,record.words,record.attitude,record.accent].every(stated))
    return { ...point, status:'waiting' };
  const evidence = { frame:record.frame, words:record.words, accent:record.accent, attitude:record.attitude };
  if (!stated(comparison?.basis) || !stated(line.intent)) return { ...point, evidence, status:'waiting' };
  const result = { ...point, evidence, basis:comparison.basis };
  if (record.words !== line.text) return { ...result, status:'fail', action:'check_dialogue' };
  if (comparison.matches === true && record.speaker === line.speaker)
    return { ...result, status:'pass', ambiguity:comparison.ambiguity === true };
  if (comparison.matches !== false || !stated(comparison.soloEvidence) ||
      !stated(comparison.alternativeEvidence) || typeof comparison.soloMatches !== 'boolean')
    return { ...result, status:'waiting' };
  return { ...result, status:'fail', action:comparison.soloMatches ? 'repair_mix' : 'repair_line',
    solo:comparison.soloEvidence, alternative:comparison.alternativeEvidence };
}
