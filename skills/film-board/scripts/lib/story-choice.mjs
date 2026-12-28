import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { renameSync, unlinkSync } from 'node:fs';
import { required } from './timing.mjs';

export function validateLocks({ facts, lines }) {
  assert(Array.isArray(facts) && Array.isArray(lines), '缺锁定事实或对白清单');
  const seen = new Set();
  for (const { id, value } of facts) {
    required(id, '缺事实编号');
    required(value, '缺锁定内容');
    assert(!seen.has(id), '事实编号重复');
    seen.add(id);
  }
  for (const { id, speaker, text } of lines) {
    required(id, '缺对白镜号');
    required(speaker, '缺说话人');
    required(text, '缺锁定台词');
  }
}

// 用渲染器的绝对切点和均分规则定位每张图，不从动作描述推断画面。
export function storyMap({ selection, shots, storyChoice }, frames, dialogue) {
  if (selection.locks === undefined && storyChoice === undefined) return;
  assert(selection.locks && storyChoice, '选定的约束和取舍须配套');
  validateLocks(selection.locks);
  const { fps, events, changes } = storyChoice;
  assert([24, 25].includes(fps), '分镜帧率须为 24 或 25');
  assert(Array.isArray(events) && Array.isArray(changes), '缺事实位置或改编清单');
  const remaining = dialogue.slice();
  for (const { id, speaker, text } of selection.locks.lines) {
    const at = remaining.findIndex(row => row.id === id && row.speaker === speaker && row.text === text);
    assert(at >= 0, id + ' 锁定台词已变');
    remaining.splice(at, 1);
  }
  let elapsed = 0;
  const timeline = shots.map(({ id, scene, seconds }, i) => {
    const start = Math.round(elapsed * 25);
    elapsed += seconds;
    const end = Math.round(elapsed * 25);
    const images = frames[i].images;
    const cut = j => Math.round((start + Math.floor(j * (end - start) / images.length)) * fps / 25);
    const cues = images.map(({ sha256 }, j) => {
      assert(cut(j) < cut(j + 1), id + ' 关键帧过短');
      return { start: cut(j), end: cut(j + 1), sha256 };
    });
    return { id, scene, start: cut(0), end: cut(images.length), cues };
  });
  function locate({ shot, image }) {
    const row = timeline.find(s => s.id === shot);
    assert(row && Number.isSafeInteger(image) && row.cues[image], '取舍未指向有效镜头和图');
    return row.cues[image];
  }
  // 锁定事实按发生次序给出，允许同一张图承载多个事实。
  const facts = selection.locks.facts;
  assert.deepEqual(events.map(({ id, value }) => ({ id, value })), facts, '锁定事实已变');
  let last = 0;
  for (const event of events) {
    const cue = locate(event);
    assert(cue.start >= last, event.id + ' 因果顺序已变');
    last = cue.start;
  }
  for (const change of changes) {
    const cue = locate(change);
    assert(facts.some(f => f.id === change.fact), '缺原要求引用');
    required(change.before, '缺原案');
    required(change.reason, '缺取舍依据');
    required(change.loss, '缺代价');
    const index = timeline.findIndex(s => s.id === change.shot);
    assert.equal(change.action, shots[index].action, '改法未写入剧本');
    if (change.originalImage !== undefined) {
      assert(/^[a-f0-9]{64}$/.test(change.originalImage) && cue.sha256 !== change.originalImage,
        '对应分镜图未变');
    }
  }
  return { fps, timeline };
}

// 复用现有画面与混音，只在新片指定 24 fps 时调整输出采样。
export function conformPreview(folder, map) {
  if (!map) return;
  const movie = join(folder, 'preview.mp4');
  if (map.fps === 24) {
    const source = join(folder, 'source.mp4');
    renameSync(movie, source);
    execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-xerror', '-i', source,
      '-vf', 'fps=24', '-c:v', 'libx264', '-preset', 'veryfast', '-c:a', 'copy', movie]);
    unlinkSync(source);
  }
  const streams = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries',
    'stream=codec_type,nb_frames,avg_frame_rate,duration', '-of', 'json', movie])).streams;
  const video = streams.find(s => s.codec_type === 'video');
  const audio = streams.find(s => s.codec_type === 'audio');
  assert.equal(video?.avg_frame_rate, map.fps + '/1');
  assert.equal(Number(video.nb_frames), map.timeline.at(-1).end);
  assert(Math.abs(Number(audio?.duration) - video.nb_frames / map.fps) < 0.1, '混音与画面不同步');
}
