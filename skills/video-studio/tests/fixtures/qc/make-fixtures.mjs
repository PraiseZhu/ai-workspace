import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { runFfmpegCommand } from '../../../scripts/lib/frames.mjs';

function ensureParent(filePath) {
  mkdirSync(dirname(resolve(filePath)), { recursive: true });
  return resolve(filePath);
}

let cachedHasFfmpeg = null;

export function hasFfmpegTools() {
  if (cachedHasFfmpeg !== null) return cachedHasFfmpeg;
  const f1 = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' });
  const f2 = spawnSync('ffprobe', ['-version'], { encoding: 'utf8' });
  cachedHasFfmpeg = !f1.error && f1.status === 0 && !f2.error && f2.status === 0;
  return cachedHasFfmpeg;
}

/**
 * Only skip ffmpeg-dependent tests when running in GitHub Actions and ffmpeg/ffprobe are absent.
 * Outside CI, missing ffmpeg/ffprobe still fails loudly.
 */
export function skipIfCiMissingFfmpeg(t) {
  if (process.env.GITHUB_ACTIONS === 'true' && !hasFfmpegTools()) {
    t.skip('CI 未装 ffmpeg');
    return true;
  }
  return false;
}

/**
 * Generates a synthetic smooth-motion clip (default 120 frames, 24fps, 320x180)
 * using ffmpeg -f lavfi. Optional defects can be injected cleanly:
 * - flashFrame: single white flash frame at this index
 * - replaceFrame: { at, withFrame } replaces frame `at` with frame `withFrame`
 * - audioDelaySec: prepends silence before the 440Hz tone
 * - audioFreqHz: frequency of embedded audio tone (default 440, set null for no audio)
 * - frames: exact frame count (default 120)
 * - shortEvents: array of { start, end, color, x, y, w, h }
 */
export function generateSmoothClip(
  outPath,
  {
    frames = 120,
    fps = 24,
    width = 320,
    height = 180,
    flashFrame = null,
    replaceFrame = null,
    audioDelaySec = 0,
    audioFreqHz = 440,
    shortEvents = [],
  } = {},
) {
  const abs = ensureParent(outPath);
  const durationSec = (frames / fps).toFixed(6);

  const xExpr = replaceFrame
    ? `10+2*if(eq(n-1,${replaceFrame.at}),${replaceFrame.withFrame},n-1)`
    : '10+2*(n-1)';

  const args = [
    '-v',
    'error',
    '-xerror',
    '-y',
    '-f',
    'lavfi',
    '-i',
    `color=c=#404448:s=${width}x${height}:r=${fps}:d=${durationSec}`,
    '-f',
    'lavfi',
    '-i',
    `color=c=#e8ecf0:s=60x60:r=${fps}:d=${durationSec}`,
  ];

  const filters = [`[0:v][1:v]overlay=x='${xExpr}':y=60:shortest=1[v0]`];
  let curV = 'v0';
  let stepIdx = 1;

  for (const ev of shortEvents) {
    const nextV = `v${stepIdx++}`;
    const c = ev.color || '#ff1010';
    const x = ev.x ?? 20;
    const y = ev.y ?? 10;
    const w = ev.w ?? 80;
    const h = ev.h ?? 40;
    filters.push(
      `[${curV}]drawbox=x=${x}:y=${y}:w=${w}:h=${h}:color=${c}:t=fill:enable='between(n,${ev.start},${ev.end})'[${nextV}]`,
    );
    curV = nextV;
  }

  if (flashFrame !== null && flashFrame !== undefined) {
    const nextV = `v${stepIdx++}`;
    filters.push(
      `[${curV}]drawbox=x=0:y=0:w=iw:h=ih:color=white:t=fill:enable='eq(n,${flashFrame})'[${nextV}]`,
    );
    curV = nextV;
  }

  filters.push(`[${curV}]trim=start_frame=0:end_frame=${frames},setpts=N/(${fps}*TB)[vout]`);

  let mapAudio = null;
  if (audioFreqHz !== null && audioFreqHz !== undefined) {
    if (audioDelaySec > 0) {
      const toneDur = Math.max(0.2, frames / fps - audioDelaySec);
      args.push(
        '-f',
        'lavfi',
        '-i',
        `anullsrc=r=48000:cl=mono:d=${audioDelaySec.toFixed(6)}`,
        '-f',
        'lavfi',
        '-i',
        `sine=f=${audioFreqHz}:r=48000:d=${toneDur.toFixed(6)}`,
      );
      filters.push('[2:a][3:a]concat=n=2:v=0:a=1[aout]');
      mapAudio = '[aout]';
    } else {
      args.push(
        '-f',
        'lavfi',
        '-i',
        `sine=f=${audioFreqHz}:r=48000:d=${durationSec}`,
      );
      mapAudio = '2:a';
    }
  }

  args.push('-filter_complex', filters.join(';'), '-map', '[vout]');
  if (mapAudio) {
    args.push('-map', mapAudio, '-c:a', 'aac', '-b:a', '128k');
  }
  args.push(
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-preset',
    'ultrafast',
    '-crf',
    '14',
    '-frames:v',
    String(frames),
    abs,
  );

  runFfmpegCommand('ffmpeg', args);
  return abs;
}

/**
 * Generates an animation-on-2s (一拍二) clip where each drawing holds for 2 frames.
 * Optional `spikeFrame` teleports the box far away for 1 single frame without changing mean luma.
 */
export function generateOnTwosClip(
  outPath,
  {
    frames = 120,
    fps = 24,
    width = 320,
    height = 180,
    spikeFrame = null,
  } = {},
) {
  const abs = ensureParent(outPath);
  const durationSec = (frames / fps).toFixed(6);
  const xExpr =
    spikeFrame !== null && spikeFrame !== undefined
      ? `if(eq(n-1,${spikeFrame}),250,10+4*floor((n-1)/2))`
      : '10+4*floor((n-1)/2)';
  const yExpr =
    spikeFrame !== null && spikeFrame !== undefined
      ? `if(eq(n-1,${spikeFrame}),110,55)`
      : '55';

  runFfmpegCommand('ffmpeg', [
    '-v',
    'error',
    '-xerror',
    '-y',
    '-f',
    'lavfi',
    '-i',
    `color=c=#485262:s=${width}x${height}:r=${fps}:d=${durationSec}`,
    '-f',
    'lavfi',
    '-i',
    `color=c=#e07030:s=60x60:r=${fps}:d=${durationSec}`,
    '-filter_complex',
    `[0:v][1:v]overlay=x='${xExpr}':y='${yExpr}':shortest=1,trim=start_frame=0:end_frame=${frames},setpts=N/(${fps}*TB)[vout]`,
    '-map',
    '[vout]',
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-preset',
    'ultrafast',
    '-crf',
    '14',
    '-frames:v',
    String(frames),
    abs,
  ]);
  return abs;
}

/**
 * Generates a VFR clip with uneven timestamps and exactly `frames` (default 360) raw frames,
 * whose total span (~15.12s at ~23.81 avg fps) would be padded to 362+ frames if decoded
 * without `-fps_mode passthrough`.
 */
export function generateUnevenTimestampsClip(
  outPath,
  { frames = 360, width = 160, height = 90 } = {},
) {
  const abs = ensureParent(outPath);
  // Frame timestamps in ms: floor(N/2)*84 + mod(N,2)*36 -> alternating 36ms / 48ms intervals.
  // For 360 frames: total span = 180 * 0.084s = 15.12s (CFR 24fps would emit ~362-363 frames).
  runFfmpegCommand('ffmpeg', [
    '-v',
    'error',
    '-xerror',
    '-y',
    '-f',
    'lavfi',
    '-i',
    `color=c=#505868:s=${width}x${height}:r=24:d=16`,
    '-f',
    'lavfi',
    '-i',
    `color=c=#d08040:s=24x24:r=24:d=16`,
    '-filter_complex',
    `[0:v][1:v]overlay=x='10+mod(n,120)':y=30:shortest=1,trim=start_frame=0:end_frame=${frames},settb=1/1000,setpts='floor(N/2)*84+mod(N,2)*36'[vout]`,
    '-map',
    '[vout]',
    '-fps_mode',
    'passthrough',
    '-enc_time_base',
    '1/1000',
    '-c:v',
    'libx264',
    '-bf',
    '0',
    '-pix_fmt',
    'yuv420p',
    '-preset',
    'ultrafast',
    '-crf',
    '18',
    '-video_track_timescale',
    '1000',
    abs,
  ]);
  return abs;
}

/**
 * Generates a pure sine-wave WAV audio track via ffmpeg -f lavfi.
 */
export function generateAudioTrack(outPath, { freqHz = 1000, durationSec = 10 } = {}) {
  const abs = ensureParent(outPath);
  runFfmpegCommand('ffmpeg', [
    '-v',
    'error',
    '-xerror',
    '-y',
    '-f',
    'lavfi',
    '-i',
    `sine=f=${freqHz}:r=48000:d=${durationSec}`,
    '-c:a',
    'pcm_s16le',
    abs,
  ]);
  return abs;
}

/**
 * Encodes an 8-bit grayscale Buffer (width * height bytes) into a lossless PNG via ffmpeg.
 */
export function writeGrayPng(outPath, width, height, grayBuffer) {
  const abs = ensureParent(outPath);
  const res = spawnSync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-xerror',
      '-y',
      '-f',
      'rawvideo',
      '-pix_fmt',
      'gray',
      '-s',
      `${width}x${height}`,
      '-i',
      '-',
      '-frames:v',
      '1',
      abs,
    ],
    {
      input: Buffer.from(grayBuffer),
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  if (res.error || res.status !== 0) {
    throw new Error(
      `writeGrayPng failed: ${res.error?.message || res.stderr?.toString('utf8') || res.status}`,
    );
  }
  return abs;
}

// 灰度图案无色度抽样误差。首尾窗口之间用反色构图隔开。
export function makeEndpointClip(dir, delay = 0) {
  const videoPath = ensureParent(resolve(dir, 'ends-' + delay + '.mkv'));
  const reference = resolve(dir, 'start.png');
  const last = resolve(dir, 'end.png');
  const other = resolve(dir, 'other.png');
  const pattern = 'drawbox=x=0:y=0:w=80:h=90:color=white:t=fill';
  const source = 'color=black:s=160x90:r=24:d=1';
  for (const [path, filter] of [[reference, pattern], [last, pattern + ',vflip,hflip'], [other, 'null']]) {
    runFfmpegCommand('ffmpeg', ['-v','error','-y','-f','lavfi','-i',source,'-vf',filter,'-frames:v','1',path]);
  }
  runFfmpegCommand('ffmpeg', ['-v','error','-y','-f','lavfi','-i',source,
    '-vf', pattern + ":enable='eq(n," + delay + ")',drawbox=x=80:y=0:w=80:h=90:color=white:t=fill:enable='eq(n,21)'",
    '-c:v','ffv1',videoPath]);
  return { videoPath, reference, last, other };
}
