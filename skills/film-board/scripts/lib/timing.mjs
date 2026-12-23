import assert from 'node:assert/strict';

export function required(value, label) {
  assert(typeof value === 'string' && value.trim(), label);
  return value.trim();
}

export function timeScript({ shots, rates = {} }) {
  const speed = { zh: 4, en: 2.5, ...rates };
  for (const rate of Object.values(speed)) assert(Number.isFinite(rate) && rate > 0, '语速须为正数');
  assert(Array.isArray(shots) && shots.length, '缺剧本');
  const ids = new Set();
  const dialogue = [];
  const problems = [];
  for (const { id, scene, action, seconds, lines } of shots) {
    assert(required(id, '缺镜号') === id && !ids.has(id), '镜号重复或含首尾空格');
    ids.add(id);
    assert(required(scene, id + ' 缺场景') === scene, '场景含首尾空格');
    required(action, id + ' 缺动作');
    assert(Number.isFinite(seconds) && seconds >= 0.04 && seconds <= 30 &&
      Math.round(seconds * 1000) / 1000 === seconds, id + ' 镜长须为 0.04–30 秒，精确到毫秒');
    assert(Array.isArray(lines), id + ' 缺台词列表');
    let total = 0;
    const counts = { zh: 0, en: 0 };
    for (const [i, { speaker, text }] of lines.entries()) {
      required(speaker, id + ' 缺说话人');
      required(text, id + ' 缺台词');
      const zh = text.match(/\p{Script=Han}|\p{N}/gu)?.length ?? 0;
      const en = text.match(/\p{Script=Latin}+(?:['’]\p{Script=Latin}+)*/gu)?.length ?? 0;
      assert(zh + en > 0, id + ' 需要中英文台词');
      const duration = zh / speed.zh + en / speed.en;
      total += duration;
      counts.zh += zh;
      counts.en += en;
      dialogue.push({ id, line: i + 1, speaker, text, seconds: duration });
    }
    let excess = total - seconds;
    if (excess > 1e-9) {
      const add = Math.ceil(excess * 1000 - 1e-7) / 1000;
      const cuts = [];
      for (const lang of ['zh', 'en'].sort((a, b) => speed[a] - speed[b])) {
        const cut = Math.min(counts[lang], Math.ceil(excess * speed[lang] - 1e-9));
        if (cut > 0) cuts.push(cut + (lang === 'zh' ? '字' : '词'));
        excess -= cut / speed[lang];
        if (excess <= 1e-9) break;
      }
      const detail = dialogue.filter(row => row.id === id).map(row => `第${row.line}句 ${row.seconds}秒`);
      problems.push(`${id} ${detail.join('、')}，超时：删${cuts.join('和')}或加${add}秒`);
    }
  }
  if (problems.length) throw new Error(problems.join('\n'));
  return dialogue;
}
