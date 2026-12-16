import { existsSync, mkdirSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { readFilm, readJsonFile, readShots } from './film.mjs';
import { countPassthroughFrames, probeMedia, runFfmpegCommand } from './frames.mjs';
import { EXIT_CODES, VsError } from './paths.mjs';
import { loadThresholds } from './qc-program.mjs';

function parseResolution(resStr) {
  const m = String(resStr || '').trim().match(/^(\d+)x(\d+)$/i);
  if (!m) {
    throw new VsError(
      EXIT_CODES.ERROR,
      'INVALID_RESOLUTION',
      `无效分辨率格式：${resStr}（应为 宽x高，例如 1920x1080）`,
      { resolution: resStr },
    );
  }
  const width = Number(m[1]);
  const height = Number(m[2]);
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 2 || height < 2) {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_RESOLUTION', `分辨率尺寸无效：${resStr}`);
  }
  return { width, height };
}

function resolveRelativePath(baseDir, p) {
  if (!p || typeof p !== 'string') return null;
  const trimmed = p.trim();
  if (!trimmed) return null;
  return isAbsolute(trimmed) ? resolve(trimmed) : resolve(baseDir, trimmed);
}

export function extractTransitionWindows(masterPath, cutPoints, fps, transitionsDir, { windowSec = 0.5 } = {}) {
  const absMaster = resolve(masterPath);
  const absOut = resolve(transitionsDir);
  mkdirSync(absOut, { recursive: true });
  const halfFrames = Math.max(1, Math.round(fps * windowSec));
  const windows = [];

  for (let i = 0; i < cutPoints.length; i += 1) {
    const cut = cutPoints[i];
    const startFrame = Math.max(0, cut.frame - halfFrames);
    const endFrame = cut.frame + halfFrames - 1;
    const cutDir = join(absOut, `cut-${String(i + 1).padStart(2, '0')}-${cut.from_shot}-to-${cut.to_shot}`);
    mkdirSync(cutDir, { recursive: true });

    runFfmpegCommand('ffmpeg', [
      '-v',
      'error',
      '-xerror',
      '-y',
      '-i',
      absMaster,
      '-fps_mode',
      'passthrough',
      '-vf',
      `select='between(n\\,${startFrame}\\,${endFrame})'`,
      '-vsync',
      '0',
      join(cutDir, 'frame-%04d.png'),
    ]);

    windows.push({
      index: i + 1,
      from_shot: cut.from_shot,
      to_shot: cut.to_shot,
      cut_frame: cut.frame,
      range_frames: [startFrame, endFrame],
      dir: cutDir,
    });
  }

  return windows;
}

export function assembleFilm({
  filmDir,
  edlPath,
  audioTrack,
  masterOut,
  deliveryOut,
  masterOnly = false,
  transitionsDir,
  thresholdsPath,
  env = process.env,
  configPath,
} = {}) {
  const resolvedFilmDir = filmDir ? resolve(filmDir) : null;
  const resolvedEdlPath = edlPath
    ? resolve(edlPath)
    : resolvedFilmDir
      ? join(resolvedFilmDir, 'edit', 'edl.json')
      : null;

  if (!resolvedEdlPath) {
    throw new VsError(
      EXIT_CODES.ERROR,
      'MISSING_EDL',
      'assemble 需要提供 --film <目录> 或 --edl <剪辑表.json>',
    );
  }
  if (!existsSync(resolvedEdlPath)) {
    throw new VsError(EXIT_CODES.ERROR, 'EDL_NOT_FOUND', `找不到剪辑表：${resolvedEdlPath}`, {
      edl: resolvedEdlPath,
    });
  }

  const edl = readJsonFile(resolvedEdlPath, '剪辑表 edl.json');
  const baseDir = resolvedFilmDir || dirname(resolvedEdlPath);
  const film = resolvedFilmDir && existsSync(join(resolvedFilmDir, 'film.json'))
    ? readFilm(resolvedFilmDir)
    : null;
  const shots = resolvedFilmDir && existsSync(join(resolvedFilmDir, 'shots.json'))
    ? readShots(resolvedFilmDir)
    : [];
  const shotMap = new Map(shots.map((s) => [s.id, s]));

  const { thresholds } = loadThresholds({ thresholdsPath, env, configPath });
  const maxExtraFrames = thresholds?.spec?.max_extra_frames ?? 1;
  const maxMissingFrames = thresholds?.spec?.max_missing_frames ?? 0;

  const fps = Number(edl.fps || film?.fps || 24);
  if (!Number.isFinite(fps) || fps <= 0) {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_FPS', `剪辑表帧率无效：${edl.fps}`);
  }
  const resolutionStr = edl.resolution || film?.resolution || '1920x1080';
  const { width: outW, height: outH } = parseResolution(resolutionStr);

  if (!Array.isArray(edl.clips) || edl.clips.length === 0) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'EMPTY_EDL', '剪辑表 clips 为空，无法合成');
  }

  const rawAudioPath = audioTrack || edl.audio_track;
  const resolvedAudioPath = resolveRelativePath(baseDir, rawAudioPath);
  if (!resolvedAudioPath || !existsSync(resolvedAudioPath)) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'MISSING_AUDIO_TRACK',
      `母版必须使用片子配乐轨，找不到配乐文件：${resolvedAudioPath || '(未配置 audio_track)'}`,
      { audio_track: rawAudioPath || null },
    );
  }
  const audioProbe = probeMedia(resolvedAudioPath);
  if (audioProbe.audio_tracks < 1) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'INVALID_AUDIO_TRACK',
      `配乐文件不含有效音轨：${resolvedAudioPath}`,
      { audio_track: resolvedAudioPath },
    );
  }

  // Validate every clip against contract frame count BEFORE assembling
  const preparedClips = [];
  const speedWarnings = [];
  let totalExpectedFrames = 0;
  const cutPoints = [];

  for (let i = 0; i < edl.clips.length; i += 1) {
    const clip = edl.clips[i];
    if (!clip || typeof clip !== 'object') {
      throw new VsError(EXIT_CODES.ERROR, 'INVALID_CLIP', `clips[${i}] 必须是对象`);
    }
    const shotId = clip.shot || `CLIP_${String(i + 1).padStart(2, '0')}`;
    const shotDef = clip.shot ? shotMap.get(clip.shot) : null;

    let expectedFrames = null;
    if (Number.isInteger(clip.expected_frames) && clip.expected_frames > 0) {
      expectedFrames = clip.expected_frames;
    } else if (Number.isInteger(clip.contract_frames) && clip.contract_frames > 0) {
      expectedFrames = clip.contract_frames;
    } else if (Number.isFinite(Number(clip.duration_sec)) && Number(clip.duration_sec) > 0) {
      expectedFrames = Math.round(Number(clip.duration_sec) * fps);
    } else if (shotDef && Number.isFinite(Number(shotDef.duration_sec)) && Number(shotDef.duration_sec) > 0) {
      expectedFrames = Math.round(Number(shotDef.duration_sec) * fps);
    }

    if (expectedFrames === null || expectedFrames <= 0) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'MISSING_CONTRACT_FRAMES',
        `片段 ${shotId} 缺少契约帧数或时长（expected_frames / duration_sec / shots.json）`,
        { shot: shotId, index: i },
      );
    }

    const speed = clip.speed !== undefined ? Number(clip.speed) : 1.0;
    if (!Number.isFinite(speed) || speed <= 0) {
      throw new VsError(EXIT_CODES.ERROR, 'INVALID_SPEED', `片段 ${shotId} 变速倍率无效：${clip.speed}`);
    }
    if (speed < 0.8 || speed > 1.25) {
      speedWarnings.push({
        shot: shotId,
        speed,
        defect: '节奏变速',
        allowed_range: [0.8, 1.25],
      });
    }

    if (i > 0) {
      cutPoints.push({
        frame: totalExpectedFrames,
        from_shot: preparedClips[i - 1].shot,
        to_shot: shotId,
      });
    }

    if (clip.type === 'black') {
      preparedClips.push({
        index: i,
        shot: shotId,
        type: 'black',
        file: null,
        expected_frames: expectedFrames,
        actual_frames: expectedFrames,
        trimmed: false,
        discarded_audio_tracks: 0,
        speed,
      });
      totalExpectedFrames += expectedFrames;
      continue;
    }

    const clipFile = resolveRelativePath(baseDir, clip.file);
    if (!clipFile || !existsSync(clipFile)) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'CLIP_NOT_FOUND',
        `找不到镜头 ${shotId} 的片段文件：${clipFile || '(未填写 file)'}`,
        { shot: shotId, file: clip.file || null },
      );
    }

    const counted = countPassthroughFrames(clipFile);
    const actualFrames = counted.frameCount;
    const delta = actualFrames - expectedFrames;

    if (delta > maxExtraFrames || delta < -maxMissingFrames) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'SPEC_FRAME_COUNT',
        `镜头 ${shotId} 帧数不符契约规格：实际 ${actualFrames} 帧，契约 ${expectedFrames} 帧（允许最多多 ${maxExtraFrames} 帧、少 ${maxMissingFrames} 帧）`,
        {
          shot: shotId,
          file: clipFile,
          actual_frames: actualFrames,
          expected_frames: expectedFrames,
          max_extra_frames: maxExtraFrames,
          max_missing_frames: maxMissingFrames,
        },
      );
    }

    preparedClips.push({
      index: i,
      shot: shotId,
      type: 'video',
      file: clipFile,
      expected_frames: expectedFrames,
      actual_frames: actualFrames,
      trimmed: delta > 0,
      trimmed_frames: delta > 0 ? delta : 0,
      discarded_audio_tracks: counted.probe.audio_tracks,
      speed,
    });
    totalExpectedFrames += expectedFrames;
  }

  const totalDurationSec = totalExpectedFrames / fps;

  const resolvedMasterOut = masterOut
    ? resolve(masterOut)
    : join(resolvedFilmDir || dirname(resolvedEdlPath), resolvedFilmDir ? 'edit' : '', 'master.mov');
  const resolvedDeliveryOut = masterOnly
    ? null
    : deliveryOut
      ? resolve(deliveryOut)
      : join(dirname(resolvedMasterOut), 'delivery.mp4');

  mkdirSync(dirname(resolvedMasterOut), { recursive: true });
  if (resolvedDeliveryOut) {
    mkdirSync(dirname(resolvedDeliveryOut), { recursive: true });
  }

  // Build FFmpeg command:
  // - All clip audio tracks are explicitly ignored (concat a=0; only the single music track is mapped).
  // - Each clip is trimmed to exact expected_frames and normalized to uniform resolution + constant fps.
  const ffmpegArgs = ['-v', 'error', '-xerror', '-y'];
  const filterParts = [];
  const concatInputs = [];

  for (let i = 0; i < preparedClips.length; i += 1) {
    const clip = preparedClips[i];
    if (clip.type === 'black') {
      const dur = (clip.expected_frames / fps).toFixed(6);
      ffmpegArgs.push('-f', 'lavfi', '-i', `color=c=black:s=${outW}x${outH}:r=${fps}:d=${dur}`);
    } else {
      ffmpegArgs.push('-i', clip.file);
    }
    const vLabel = `v${i}`;
    filterParts.push(
      `[${i}:v:0]trim=start_frame=0:end_frame=${clip.expected_frames},setpts=N/(${fps}*TB),scale=${outW}:${outH}:force_original_aspect_ratio=decrease,pad=${outW}:${outH}:(ow-iw)/2:(oh-ih)/2:black,setsar=1[${vLabel}]`,
    );
    concatInputs.push(`[${vLabel}]`);
  }

  const audioInputIdx = preparedClips.length;
  ffmpegArgs.push('-i', resolvedAudioPath);

  filterParts.push(`${concatInputs.join('')}concat=n=${preparedClips.length}:v=1:a=0[vout]`);
  filterParts.push(
    `[${audioInputIdx}:a:0]atrim=start=0:duration=${totalDurationSec.toFixed(6)},asetpts=PTS-STARTPTS[aout]`,
  );

  ffmpegArgs.push(
    '-filter_complex',
    filterParts.join(';'),
    '-map',
    '[vout]',
    '-map',
    '[aout]',
    '-r',
    String(fps),
    '-c:v',
    'prores_ks',
    '-profile:v',
    '3',
    '-pix_fmt',
    'yuv422p10le',
    '-c:a',
    'pcm_s16le',
    '-movflags',
    '+faststart',
    resolvedMasterOut,
  );

  runFfmpegCommand('ffmpeg', ffmpegArgs);

  // Verify master output specs without running frame-by-frame QC on master
  const masterCount = countPassthroughFrames(resolvedMasterOut);
  const masterProbe = masterCount.probe;
  if (masterProbe.audio_tracks !== 1) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'MASTER_AUDIO_TRACKS',
      `母版音轨数必须为 1，实际为 ${masterProbe.audio_tracks}`,
      { master: resolvedMasterOut, audio_tracks: masterProbe.audio_tracks },
    );
  }
  if (masterCount.frameCount !== totalExpectedFrames) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'MASTER_FRAME_COUNT',
      `母版总帧数与契约不符：实际 ${masterCount.frameCount}，期望 ${totalExpectedFrames}`,
      {
        master: resolvedMasterOut,
        actual_frames: masterCount.frameCount,
        expected_frames: totalExpectedFrames,
      },
    );
  }

  let deliveryInfo = null;
  if (resolvedDeliveryOut) {
    runFfmpegCommand('ffmpeg', [
      '-v',
      'error',
      '-xerror',
      '-y',
      '-i',
      resolvedMasterOut,
      '-map',
      '0:v:0',
      '-map',
      '0:a:0',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-crf',
      '18',
      '-preset',
      'medium',
      '-c:a',
      'aac',
      '-b:a',
      '192k',
      '-movflags',
      '+faststart',
      resolvedDeliveryOut,
    ]);
    const deliveryProbe = probeMedia(resolvedDeliveryOut);
    if (deliveryProbe.audio_tracks !== 1) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'DELIVERY_AUDIO_TRACKS',
        `交付版音轨数必须为 1，实际为 ${deliveryProbe.audio_tracks}`,
        { delivery: resolvedDeliveryOut, audio_tracks: deliveryProbe.audio_tracks },
      );
    }
    deliveryInfo = {
      path: resolvedDeliveryOut,
      codec: deliveryProbe.video?.codec_name || null,
      audio_tracks: deliveryProbe.audio_tracks,
      audio_codec: deliveryProbe.audio_streams[0]?.codec_name || null,
      duration_sec: deliveryProbe.duration_sec,
    };
  }

  let transitionWindows = [];
  if (transitionsDir && cutPoints.length > 0) {
    transitionWindows = extractTransitionWindows(
      resolvedMasterOut,
      cutPoints,
      fps,
      transitionsDir,
    );
  }

  return {
    ok: true,
    edl: resolvedEdlPath,
    fps,
    resolution: `${outW}x${outH}`,
    audio_track: resolvedAudioPath,
    total_frames: totalExpectedFrames,
    total_duration_sec: Number(totalDurationSec.toFixed(4)),
    frame_qc_skipped: true,
    frame_qc_reason: 'raw_clip_only_rule',
    clips: preparedClips,
    cut_points: cutPoints,
    speed_warnings: speedWarnings,
    master: {
      path: resolvedMasterOut,
      codec: masterProbe.video?.codec_name || null,
      pix_fmt: masterProbe.video?.pix_fmt || null,
      frames: masterCount.frameCount,
      audio_tracks: masterProbe.audio_tracks,
      audio_codec: masterProbe.audio_streams[0]?.codec_name || null,
      duration_sec: masterProbe.duration_sec,
    },
    delivery: deliveryInfo,
    transition_windows: transitionWindows,
  };
}
