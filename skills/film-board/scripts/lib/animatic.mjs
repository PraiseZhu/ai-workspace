import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

function probe(file) {
  const data = execFileSync('ffprobe', ['-v', 'error', '-protocol_whitelist', 'file',
    '-show_entries', 'stream=codec_type,duration', '-of', 'json', file], { stdio: 'pipe' });
  return JSON.parse(data).streams;
}

export function render(folder, shots, frames) {
  const inputs = [];
  const filters = [];
  const videos = [];
  const sounds = [];
  let index = 0;
  let elapsed = 0;
  for (const [i, { id, seconds }] of shots.entries()) {
    const { images, audio } = frames[i];
    const voice = join(folder, audio.file);
    let duration;
    try {
      duration = Number(probe(voice).find(s => s.codec_type === 'audio')?.duration);
    } catch { throw new Error(id + ' 配音不可读'); }
    assert(duration > 0 && duration <= seconds + 1e-6, id + ' 配音无效或超时');
    inputs.push('-protocol_whitelist', 'file', '-i', voice);
    filters.push(`[${index++}:a:0]aresample=48000,aformat=channel_layouts=stereo,apad,atrim=duration=${seconds},asetpts=PTS-STARTPTS[a${i}]`);
    sounds.push(`[a${i}]`);
    // 用绝对切点取整，逐镜四舍五入会累积漂移。
    const start = Math.round(elapsed * 25);
    elapsed += seconds;
    const length = Math.round(elapsed * 25) - start;
    assert(length >= images.length, id + ' 镜长不足以显示所有分镜图');
    for (const [j, image] of images.entries()) {
      const n = Math.floor((j + 1) * length / images.length) - Math.floor(j * length / images.length);
      inputs.push('-protocol_whitelist', 'file', '-f', 'image2', '-pattern_type', 'none',
        '-loop', '1', '-framerate', '25', '-i', join(folder, image.file));
      const label = `[v${index}]`;
      filters.push(`[${index++}:v:0]trim=end_frame=${n},setpts=PTS-STARTPTS,scale=854:480:force_original_aspect_ratio=decrease,pad=854:480:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p${label}`);
      videos.push(label);
    }
  }
  filters.push(`${videos.join('')}concat=n=${videos.length}:v=1:a=0[v]`,
    `${sounds.join('')}concat=n=${sounds.length}:v=0:a=1[a]`);
  const file = join(folder, 'preview.mp4');
  execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-xerror', ...inputs,
    '-filter_complex', filters.join(';'), '-map', '[v]', '-map', '[a]',
    '-c:v', 'libx264', '-preset', 'veryfast', '-c:a', 'aac', '-movflags', '+faststart', file],
  { stdio: 'pipe' });
  const streams = probe(file);
  for (const kind of ['video', 'audio']) {
    const actual = Number(streams.find(s => s.codec_type === kind)?.duration);
    assert(Math.abs(actual - elapsed) <= 0.1, kind + ' 时长与分段表不符');
  }
}
