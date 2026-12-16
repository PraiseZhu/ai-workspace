import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { EXIT_CODES, VsError } from './paths.mjs';

const DEFAULT_MAX_BUFFER = 512 * 1024 * 1024;

export function runFfmpegCommand(
  bin,
  args,
  { encoding = 'utf8', maxBuffer = DEFAULT_MAX_BUFFER, cwd } = {},
) {
  const res = spawnSync(bin, args, {
    encoding,
    maxBuffer,
    ...(cwd ? { cwd } : {}),
  });
  if (res.error) {
    throw new VsError(
      EXIT_CODES.ERROR,
      'FFMPEG_EXEC_FAILED',
      `执行 ${bin} 失败：${res.error.message}`,
      { bin, args },
    );
  }
  if (res.signal) {
    throw new VsError(
      EXIT_CODES.ERROR,
      'FFMPEG_SIGNALED',
      `${bin} 被信号中断：${res.signal}`,
      { bin, signal: res.signal },
    );
  }
  if (res.status !== 0) {
    const stderrText = Buffer.isBuffer(res.stderr)
      ? res.stderr.toString('utf8')
      : String(res.stderr || '');
    const tail = stderrText.trim().slice(-500);
    throw new VsError(
      EXIT_CODES.ERROR,
      'FFMPEG_NONZERO',
      `${bin} 退出码 ${res.status}${tail ? `：${tail}` : ''}`,
      { bin, status: res.status, stderr: tail },
    );
  }
  return res;
}

export function parseRational(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value;
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed === '0/0' || trimmed === 'N/A') return null;
  if (trimmed.includes('/')) {
    const [numStr, denStr] = trimmed.split('/');
    const num = Number(numStr);
    const den = Number(denStr);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0 && num > 0) {
      return num / den;
    }
    return null;
  }
  const n = Number(trimmed);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function extractRotation(stream) {
  const sideData = Array.isArray(stream?.side_data_list) ? stream.side_data_list : [];
  for (const item of sideData) {
    if (item && typeof item.rotation === 'number' && Number.isFinite(item.rotation)) {
      return item.rotation;
    }
  }
  return 0;
}

export function probeMedia(filePath) {
  const abs = resolve(filePath);
  if (!existsSync(abs)) {
    throw new VsError(EXIT_CODES.ERROR, 'FILE_NOT_FOUND', `找不到媒体文件：${abs}`, { file: abs });
  }
  const res = runFfmpegCommand('ffprobe', [
    '-v',
    'error',
    '-show_entries',
    'stream=index,codec_type,codec_name,width,height,r_frame_rate,avg_frame_rate,nb_frames,duration,pix_fmt,sample_rate,channels:stream_side_data=rotation',
    '-show_entries',
    'format=duration,format_name,size',
    '-of',
    'json',
    abs,
  ]);
  let parsed;
  try {
    parsed = JSON.parse(res.stdout);
  } catch (error) {
    throw new VsError(
      EXIT_CODES.ERROR,
      'FFPROBE_PARSE_ERROR',
      `ffprobe 输出不是有效 JSON：${error.message}`,
      { file: abs },
    );
  }
  const streams = Array.isArray(parsed?.streams) ? parsed.streams : [];
  const videoStream = streams.find((s) => s.codec_type === 'video') || null;
  const audioStreams = streams.filter((s) => s.codec_type === 'audio');
  const formatDuration = Number(parsed?.format?.duration);
  const durationSec = Number.isFinite(formatDuration) ? formatDuration : null;

  let video = null;
  if (videoStream) {
    const rotation = extractRotation(videoStream);
    const rotated = Math.abs(rotation) === 90 || Math.abs(rotation) === 270;
    const width = Number(videoStream.width) || 0;
    const height = Number(videoStream.height) || 0;
    const displayWidth = rotated ? height : width;
    const displayHeight = rotated ? width : height;
    const fps =
      parseRational(videoStream.avg_frame_rate) ||
      parseRational(videoStream.r_frame_rate) ||
      null;
    const nbFramesRaw = Number(videoStream.nb_frames);
    const streamDurRaw = Number(videoStream.duration);
    video = {
      index: videoStream.index,
      codec_name: videoStream.codec_name || null,
      pix_fmt: videoStream.pix_fmt || null,
      width,
      height,
      display_width: displayWidth,
      display_height: displayHeight,
      rotation,
      r_frame_rate: videoStream.r_frame_rate || null,
      avg_frame_rate: videoStream.avg_frame_rate || null,
      fps,
      nb_frames: Number.isFinite(nbFramesRaw) && nbFramesRaw > 0 ? nbFramesRaw : null,
      duration_sec: Number.isFinite(streamDurRaw) ? streamDurRaw : durationSec,
    };
  }

  return {
    file: abs,
    format_name: parsed?.format?.format_name || null,
    size_bytes: Number.isFinite(Number(parsed?.format?.size)) ? Number(parsed.format.size) : null,
    duration_sec: durationSec,
    video,
    audio_streams: audioStreams.map((a) => ({
      index: a.index,
      codec_name: a.codec_name || null,
      sample_rate: Number.isFinite(Number(a.sample_rate)) ? Number(a.sample_rate) : null,
      channels: Number.isFinite(Number(a.channels)) ? Number(a.channels) : null,
      duration_sec: Number.isFinite(Number(a.duration)) ? Number(a.duration) : durationSec,
    })),
    audio_tracks: audioStreams.length,
  };
}

export function probeVideoTimestamps(filePath) {
  const abs = resolve(filePath);
  const res = runFfmpegCommand('ffprobe', [
    '-v',
    'error',
    '-select_streams',
    'v:0',
    '-show_entries',
    'packet=pts_time,dts_time',
    '-of',
    'json',
    abs,
  ]);
  let parsed;
  try {
    parsed = JSON.parse(res.stdout);
  } catch (error) {
    throw new VsError(
      EXIT_CODES.ERROR,
      'FFPROBE_PARSE_ERROR',
      `ffprobe packet 时间戳解析失败：${error.message}`,
      { file: abs },
    );
  }
  const packets = Array.isArray(parsed?.packets) ? parsed.packets : [];
  const times = [];
  for (const pkt of packets) {
    const t = Number(pkt?.pts_time ?? pkt?.dts_time);
    if (Number.isFinite(t)) {
      times.push(t);
    }
  }
  times.sort((a, b) => a - b);
  return times;
}

function evenRound(val) {
  return Math.max(2, Math.round(val / 2) * 2);
}

function resolveScaledHeight(byteLen, width, displayWidth, displayHeight, rawWidth, rawHeight) {
  const candidates = [];
  const pushCandidate = (h) => {
    const evenH = Math.max(2, Math.round(h / 2) * 2);
    if (Number.isFinite(evenH) && evenH >= 2 && !candidates.includes(evenH)) {
      candidates.push(evenH);
    }
  };
  if (displayWidth > 0 && displayHeight > 0) {
    const exact = (width * displayHeight) / displayWidth;
    pushCandidate(evenRound(exact));
    pushCandidate(Math.floor(exact / 2) * 2);
    pushCandidate(Math.ceil(exact / 2) * 2);
  }
  if (rawWidth > 0 && rawHeight > 0) {
    const exactRaw = (width * rawHeight) / rawWidth;
    pushCandidate(evenRound(exactRaw));
    const exactSwap = (width * rawWidth) / rawHeight;
    pushCandidate(evenRound(exactSwap));
  }
  for (const h of candidates) {
    const frameBytes = width * h * 3;
    if (frameBytes > 0 && byteLen % frameBytes === 0) {
      return h;
    }
  }
  return null;
}

export function decodeFramesRgb(filePath, { width = 160 } = {}) {
  const abs = resolve(filePath);
  const probe = probeMedia(abs);
  if (!probe.video || probe.video.width <= 0 || probe.video.height <= 0) {
    throw new VsError(EXIT_CODES.ERROR, 'NO_VIDEO_STREAM', `文件不含有效视频流：${abs}`, { file: abs });
  }
  const targetWidth = Math.max(2, Math.round(Number(width) / 2) * 2);
  const res = runFfmpegCommand(
    'ffmpeg',
    [
      '-v',
      'error',
      '-xerror',
      '-i',
      abs,
      '-fps_mode',
      'passthrough',
      '-vf',
      `scale=${targetWidth}:-2`,
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgb24',
      '-',
    ],
    { encoding: null },
  );
  const buffer = Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(res.stdout || '');
  if (buffer.length === 0) {
    throw new VsError(EXIT_CODES.ERROR, 'DECODE_EMPTY', `解码输出为空：${abs}`, { file: abs });
  }
  const height = resolveScaledHeight(
    buffer.length,
    targetWidth,
    probe.video.display_width,
    probe.video.display_height,
    probe.video.width,
    probe.video.height,
  );
  if (!height) {
    throw new VsError(
      EXIT_CODES.ERROR,
      'DECODE_SIZE_MISMATCH',
      `无法按 rgb24 宽度 ${targetWidth} 对齐解码字节数（bytes=${buffer.length}）：${abs}`,
      { file: abs, width: targetWidth, bytes: buffer.length },
    );
  }
  const pixelsPerFrame = targetWidth * height;
  const frameBytes = pixelsPerFrame * 3;
  const frameCount = buffer.length / frameBytes;

  const packetTimes = probeVideoTimestamps(abs);
  const fps = probe.video.fps || (probe.duration_sec && frameCount > 0 ? frameCount / probe.duration_sec : 24);
  let timestampsSec;
  let timestampsSource = 'packet';
  if (packetTimes.length === frameCount) {
    timestampsSec = packetTimes;
  } else {
    timestampsSource = 'estimated';
    timestampsSec = Array.from({ length: frameCount }, (_, i) => Number((i / fps).toFixed(6)));
  }

  return {
    file: abs,
    width: targetWidth,
    height,
    frameCount,
    pixelsPerFrame,
    frameBytes,
    buffer: new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength),
    timestamps_sec: timestampsSec,
    timestamps_source: timestampsSource,
    fps,
    probe,
  };
}

export function countPassthroughFrames(filePath) {
  const abs = resolve(filePath);
  const probe = probeMedia(abs);
  if (!probe.video) {
    throw new VsError(EXIT_CODES.ERROR, 'NO_VIDEO_STREAM', `文件不含有效视频流：${abs}`, { file: abs });
  }
  const res = runFfmpegCommand(
    'ffmpeg',
    [
      '-v',
      'error',
      '-xerror',
      '-i',
      abs,
      '-fps_mode',
      'passthrough',
      '-map',
      '0:v:0',
      '-vf',
      'scale=16:16',
      '-f',
      'rawvideo',
      '-pix_fmt',
      'gray',
      '-',
    ],
    { encoding: null },
  );
  const buffer = Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(res.stdout || '');
  const frameBytes = 16 * 16;
  if (buffer.length === 0 || buffer.length % frameBytes !== 0) {
    throw new VsError(
      EXIT_CODES.ERROR,
      'DECODE_SIZE_MISMATCH',
      `精确计帧解码异常（bytes=${buffer.length}）：${abs}`,
      { file: abs, bytes: buffer.length },
    );
  }
  return {
    frameCount: buffer.length / frameBytes,
    probe,
  };
}

export function decodeImageGrayFloat(filePath, { targetWidth = 2048 } = {}) {
  const abs = resolve(filePath);
  const probe = probeMedia(abs);
  if (!probe.video || probe.video.display_width <= 0 || probe.video.display_height <= 0) {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_IMAGE', `无法读取图片尺寸：${abs}`, { file: abs });
  }
  const srcW = probe.video.display_width;
  const srcH = probe.video.display_height;
  const needScale = Boolean(targetWidth && srcW !== targetWidth);
  const outW = needScale ? targetWidth : srcW;
  const outH = needScale ? Math.max(1, Math.round((srcH * targetWidth) / srcW)) : srcH;
  const vf = needScale
    ? `format=gray16le,scale=${outW}:${outH}:flags=lanczos`
    : 'format=gray16le';

  const res = runFfmpegCommand(
    'ffmpeg',
    [
      '-v',
      'error',
      '-xerror',
      '-i',
      abs,
      '-frames:v',
      '1',
      '-vf',
      vf,
      '-f',
      'rawvideo',
      '-pix_fmt',
      'gray16le',
      '-',
    ],
    { encoding: null },
  );
  const buffer = Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(res.stdout || '');
  const expectedBytes = outW * outH * 2;
  if (buffer.length !== expectedBytes) {
    throw new VsError(
      EXIT_CODES.ERROR,
      'IMAGE_DECODE_MISMATCH',
      `图片灰度解码字节数不符（期望 ${expectedBytes}，实际 ${buffer.length}）：${abs}`,
      { file: abs, expectedBytes, actualBytes: buffer.length },
    );
  }
  const count = outW * outH;
  const data = new Float64Array(count);
  for (let i = 0; i < count; i += 1) {
    data[i] = buffer.readUInt16LE(i * 2) / 257.0;
  }
  return {
    file: abs,
    width: outW,
    height: outH,
    source_width: srcW,
    source_height: srcH,
    data,
    probe,
  };
}

export function decodeImageRgb(filePath, { width = 160 } = {}) {
  const abs = resolve(filePath);
  const probe = probeMedia(abs);
  if (!probe.video || probe.video.display_width <= 0 || probe.video.display_height <= 0) {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_IMAGE', `无法读取图片尺寸：${abs}`, { file: abs });
  }
  const srcW = probe.video.display_width;
  const srcH = probe.video.display_height;
  const targetWidth = width ? Math.max(2, Math.round(Number(width) / 2) * 2) : srcW;
  const vf = width ? `scale=${targetWidth}:-2` : 'format=rgb24';
  const res = runFfmpegCommand(
    'ffmpeg',
    [
      '-v',
      'error',
      '-xerror',
      '-i',
      abs,
      '-frames:v',
      '1',
      '-vf',
      vf,
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgb24',
      '-',
    ],
    { encoding: null },
  );
  const buffer = Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(res.stdout || '');
  const outH = width
    ? resolveScaledHeight(
        buffer.length,
        targetWidth,
        srcW,
        srcH,
        probe.video.width,
        probe.video.height,
      )
    : srcH;
  if (!outH || buffer.length !== targetWidth * outH * 3) {
    throw new VsError(
      EXIT_CODES.ERROR,
      'IMAGE_DECODE_MISMATCH',
      `图片 RGB 解码字节数不符（bytes=${buffer.length}）：${abs}`,
      { file: abs, width: targetWidth, bytes: buffer.length },
    );
  }
  return {
    file: abs,
    width: targetWidth,
    height: outH,
    buffer: new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength),
    probe,
  };
}

function parseFfmpegDurationSec(stderr) {
  const m = String(stderr || '').match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (!m) return null;
  const sec = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  return Number.isFinite(sec) && sec > 0 ? sec : null;
}

export function classifySilenceOnset({
  starts = [],
  ends = [],
  durationSec = null,
  startTolSec = 0.05,
  endTolSec = 0.05,
} = {}) {
  if (starts.length > 0 && starts[0] <= startTolSec) {
    if (ends.length === 0) {
      return { onset_sec: null, all_silent: true };
    }
    const firstEnd = ends[0];
    // FFmpeg 8.x flushes silencedetect at EOF and emits `silence_end: <duration>`
    // (sometimes slightly beyond container duration due to codec padding, e.g. AAC).
    if (
      typeof durationSec === 'number' &&
      Number.isFinite(durationSec) &&
      durationSec > 0 &&
      firstEnd >= durationSec - endTolSec
    ) {
      return { onset_sec: null, all_silent: true };
    }
    return { onset_sec: firstEnd, all_silent: false };
  }
  return { onset_sec: 0.0, all_silent: false };
}

export function detectAudioOnset(
  filePath,
  { silenceDb = -45, minDurationSec = 0.2, audioDurationSec = null } = {},
) {
  const abs = resolve(filePath);
  if (!existsSync(abs)) {
    throw new VsError(EXIT_CODES.ERROR, 'FILE_NOT_FOUND', `找不到媒体文件：${abs}`, { file: abs });
  }
  let resolvedDuration =
    typeof audioDurationSec === 'number' && Number.isFinite(audioDurationSec) && audioDurationSec > 0
      ? audioDurationSec
      : null;
  if (resolvedDuration === null) {
    const probe = probeMedia(abs);
    const audioDur = probe.audio_streams?.[0]?.duration_sec ?? probe.duration_sec ?? null;
    if (typeof audioDur === 'number' && Number.isFinite(audioDur) && audioDur > 0) {
      resolvedDuration = audioDur;
    }
  }
  const res = runFfmpegCommand('ffmpeg', [
    '-v',
    'info',
    '-xerror',
    '-i',
    abs,
    '-af',
    `silencedetect=n=${silenceDb}dB:d=${minDurationSec}`,
    '-f',
    'null',
    '-',
  ]);
  const stderr = String(res.stderr || '');
  if (resolvedDuration === null) {
    resolvedDuration = parseFfmpegDurationSec(stderr);
  }
  const starts = [];
  const ends = [];
  for (const m of stderr.matchAll(/silence_start:\s*([-+]?\d+(?:\.\d+)?)/g)) {
    starts.push(Number(m[1]));
  }
  for (const m of stderr.matchAll(/silence_end:\s*([-+]?\d+(?:\.\d+)?)/g)) {
    ends.push(Number(m[1]));
  }
  const classified = classifySilenceOnset({
    starts,
    ends,
    durationSec: resolvedDuration,
  });
  return {
    ...classified,
    duration_sec: resolvedDuration,
    starts,
    ends,
  };
}
