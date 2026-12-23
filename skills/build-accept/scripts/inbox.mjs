// 只处理宿主提供的来源。消息正文中的身份声明不可信。
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const videoKinds = new Map([
  ['video-scope', '改范围签字'], ['video-final', '成片终验'], ['video-incident', '事故或卡住'],
]);

export function execution(text) {
  const compact = text.replace(/\s/g, '');
  return /逐镜|逐帧判|判读|验片争议|争议.{0,8}验片|答卷|原卷|封卷|开卷|原席|单张子单|子单验收|验收子单|批准执行待验收|待你看|逐格核|镜头验收/.test(compact);
}

export function classify({ source, text = '', production = false }) {
  if (!['session', 'worker'].includes(source)) return 'keep';
  const title = text.trimStart().split('\n', 1)[0];
  if (/^\[批准执行\] (交接验收|改总 issue 范围|需要用户点名|事故或卡住)(\s|$)|^\[巡检\]|^巡检/.test(title)) return 'build';
  if (/^(批准执行\s|派单|请派出|视频开工|\[派单\])/.test(title)) return 'dispatch';
  if (execution(text)) return 'forward';
  if (/^\[视频\] (改范围签字|成片终验|事故或卡住)(\s|$)/.test(title)) return 'build';
  return production || /^\[视频\]/.test(title) ? 'forward' : 'build';
}

export function plan(queue, now = Date.now()) {
  const pending = queue.filter(row => !row.consuming);
  const busy = pending.length >= 3 || pending.some(row =>
    Number.isFinite(row.at) && now - row.at >= 900_000);
  const rows = pending.map(row => ({
    id: row.id, source: row.source, category: classify(row), at: row.at,
  }));
  const actions = [];
  for (const row of rows) {
    // 不等积压才转发。单条误投也要在本轮处理。
    if (row.category === 'forward') actions.push({ id: row.id, op: 'forward' });
  }
  if (busy) {
    // 从后往前提，保留派单间的相对次序。用户输入之前不插队。
    const start = rows.findLastIndex(r => r.category === 'keep') + 1;
    const tail = rows.slice(start);
    if (tail.some((r, i) => r.category === 'dispatch' && tail.slice(0, i).some(p => p.category !== 'dispatch'))) {
      for (const row of tail.reverse()) {
        if (row.category === 'dispatch') actions.push({ id: row.id, op: 'move', position: start });
      }
    }
  }
  return { busy, rows, actions };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const input = JSON.parse(readFileSync(0, 'utf8'));
  console.log(JSON.stringify(Array.isArray(input) ? plan(input) : { category: classify(input) }));
}
