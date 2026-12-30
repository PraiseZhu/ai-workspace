import { legacySegmentDrafts, loadSingleDraftDeriveContext, readNewShotDerive } from './orders.mjs';
import { sceneSourceSha256 } from './render-record.mjs';
import { buildShotContract } from './contract.mjs';
import { buildCandidate } from './candidate-cut.mjs';
import { checkedFile } from './assets.mjs';
import { readOrders, appendOrderRecord } from './audit.mjs';
import { randomBytes } from 'node:crypto';
import { constants, copyFileSync, existsSync, readdirSync, linkSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { LEGACY_MIGRATION_MARKER, readFilm, readJsonFile, readShots, sha256File, toPosixRel } from './film.mjs';
import { countPassthroughFrames, probeMedia, runFfmpegCommand } from './frames.mjs';
import { EXIT_CODES, VsError } from './paths.mjs';
import { computeRgbStatsFromBuffer, loadThresholds, ssimGray } from './qc-program.mjs';
import { withStorageReservationAsync, withStorageReservationSync } from './storage-preflight.mjs';

export const ASSEMBLE_CHECK_FILE = 'assemble-check.json';

// 一次解码，只保留硬切两侧的母版帧。相邻的一帧镜头共享同一帧。
function recordSeams(master, cuts, shots, width, height, limits, source) {
  if (!cuts.length) return;
  const frames = [...new Set(cuts.flatMap(c => [c.frame - 1, c.frame]))];
  const w = 160;
  const h = Math.max(2, 2 * Math.round(height * w / width / 2));
  const bytes = w * h * 3;
  const samples = new Map();
  try {
    const select = cuts.map(c => `between(n,${c.frame - 1},${c.frame})`).join('+');
    const { stdout } = runFfmpegCommand('ffmpeg', [
      '-v', 'error', '-xerror', '-i', master, '-vf', `select='${select}',scale=${w}:${h}`,
      '-fps_mode', 'passthrough', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-',
    ], { encoding: null });
    if (stdout.length !== bytes * frames.length) throw new Error('剪辑点抽帧数量不符');
    frames.forEach((frame, i) => {
      const rgb = stdout.subarray(i * bytes, (i + 1) * bytes);
      const pixels = new Uint8Array(w * h);
      for (let j = 0; j < pixels.length; j++) {
        const k = j * 3;
        pixels[j] = Math.round(0.299 * rgb[k] + 0.587 * rgb[k + 1] + 0.114 * rgb[k + 2]);
      }
      samples.set(frame, { width: w, height: h, pixels, ...computeRgbStatsFromBuffer(rgb) });
    });
  } catch (err) {
    // 接缝只记证据，抽帧失败不能阻断已通过自检的母版。
    for (const cut of cuts) cut.seam = { status: 'unavailable', reason: err.ruleCode || err.message, within: null };
  }
  for (const cut of cuts) {
    const prev = shots.get(cut.from_shot);
    const next = shots.get(cut.to_shot);
    const sameScene = Boolean(prev?.scene && prev.scene === next?.scene);
    const sameType = Boolean(prev?.shot_type && prev.shot_type === next?.shot_type);
    const useStructure = sameScene && sameType;
    cut.seam = { ...cut.seam, same_scene: sameScene, same_shot_type: sameType,
      rule: useStructure ? 'ssim_and_color' : 'color', source, thresholds: limits };
    if (cut.seam.status === 'unavailable') continue;
    const a = samples.get(cut.frame - 1);
    const b = samples.get(cut.frame);
    const ssim = ssimGray(a, b);
    const luma = Math.abs(b.avg_luma - a.avg_luma) / Math.max(a.avg_luma, 1e-6);
    const warmth = Math.abs(b.warmth_rb - a.warmth_rb);
    Object.assign(cut.seam, {
      ssim, luma_rel_diff: luma, warmth_diff: warmth,
      within: (!useStructure || ssim >= limits.ssim_min) &&
        luma <= limits.luma_rel_tolerance && warmth <= limits.warmth_rb_abs_tolerance,
    });
  }
}

function resolveCanonicalPath(p) {
  const abs = resolve(p);
  if (existsSync(abs)) {
    try {
      return realpathSync(abs);
    } catch {
      return abs;
    }
  }
  const trailing = [];
  let cur = abs;
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) return abs;
    trailing.unshift(basename(cur));
    cur = parent;
  }
  try {
    return join(realpathSync(cur), ...trailing);
  } catch {
    return abs;
  }
}

function sameFilePath(a, b) {
  if (!a || !b) return false;
  if (resolveCanonicalPath(a) === resolveCanonicalPath(b)) return true;
  if (existsSync(a) && existsSync(b)) {
    try {
      const sa = statSync(a);
      const sb = statSync(b);
      if (sa.dev === sb.dev && sa.ino === sb.ino) return true;
    } catch {
      // fall through
    }
  }
  return false;
}

function makeTempOutputPath(targetPath) {
  const dir = dirname(targetPath);
  const ext = extname(targetPath);
  const stem = basename(targetPath, ext) || 'output';
  const token = `${process.pid}-${randomBytes(6).toString('hex')}`;
  return join(dir, `.${stem}.tmp-${token}${ext}`);
}

function sanitizeDirSegment(raw, fallback = 'shot') {
  const cleaned = String(raw ?? '')
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned || fallback;
}

function isStrictlyInsideDir(parentRealDir, childPath) {
  const rel = relative(parentRealDir, resolveCanonicalPath(childPath)).replace(/\\/g, '/');
  return Boolean(rel && rel !== '.' && rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel));
}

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
  const realOut = realpathSync(absOut);
  const halfFrames = Math.max(1, Math.round(fps * windowSec));
  const windows = [];

  for (let i = 0; i < cutPoints.length; i += 1) {
    const cut = cutPoints[i];
    const startFrame = Math.max(0, cut.frame - halfFrames);
    const endFrame = cut.frame + halfFrames - 1;
    const fromSlug = sanitizeDirSegment(cut.from_shot, 'from');
    const toSlug = sanitizeDirSegment(cut.to_shot, 'to');
    const dirName = `cut-${String(i + 1).padStart(2, '0')}-${fromSlug}-to-${toSlug}`;
    const cutDir = resolve(absOut, dirName);

    if (!isStrictlyInsideDir(realOut, cutDir)) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'TRANSITION_DIR_ESCAPE',
        `交接窗口输出目录越界：${cutDir}`,
        { transitions_dir: absOut, cut_dir: cutDir, from_shot: cut.from_shot, to_shot: cut.to_shot },
      );
    }

    mkdirSync(cutDir, { recursive: true });
    if (!isStrictlyInsideDir(realOut, cutDir)) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'TRANSITION_DIR_ESCAPE',
        `交接窗口输出目录经软链越界：${cutDir}`,
        { transitions_dir: absOut, cut_dir: cutDir, from_shot: cut.from_shot, to_shot: cut.to_shot },
      );
    }

    // Run ffmpeg with cwd=cutDir and pass only the filename template so '%' in directory
    // paths is never interpreted as an image2 printf format specifier.
    runFfmpegCommand(
      'ffmpeg',
      [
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
        'frame-%04d.png',
      ],
      { cwd: cutDir },
    );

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

function inferFilmDirFromEdl(edlPath) {
  const candidates = [dirname(edlPath), dirname(dirname(edlPath))];
  for (const dir of candidates) {
    const fj = join(dir, 'film.json');
    try {
      const st = lstatSync(fj);
      if (!st.isSymbolicLink() && st.isFile()) return dir;
    } catch {
      // ignore missing
    }
  }
  return null;
}

export function assembleFilm({
  filmDir,
  edlPath,
  audioTrack,
  masterOut,
  deliveryOut,
  masterOnly = false,
  overwrite = false,
  transitionsDir,
  thresholdsPath,
  env = process.env,
  configPath,
  storage = null,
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

  const inferredFilmDir = resolvedFilmDir || inferFilmDirFromEdl(resolvedEdlPath);
  const edl = readJsonFile(resolvedEdlPath, '剪辑表 edl.json');
  const baseDir = resolvedFilmDir || dirname(resolvedEdlPath);
  const film = inferredFilmDir && existsSync(join(inferredFilmDir, 'film.json'))
    ? readFilm(inferredFilmDir)
    : null;
  const shots = inferredFilmDir && existsSync(join(inferredFilmDir, 'shots.json'))
    ? readShots(inferredFilmDir)
    : [];
  const shotMap = new Map(shots.map((s) => [s.id, s]));

  const { thresholds, source } = loadThresholds({ thresholdsPath, env, configPath });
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
  const checkOutPath = join(dirname(resolvedMasterOut), ASSEMBLE_CHECK_FILE);

  // Guard 1: output paths must never collide with any input (clip, audio track, EDL) or each other
  const inputTargets = [
    { role: 'audio_track', path: resolvedAudioPath },
    { role: 'edl', path: resolvedEdlPath },
    ...preparedClips
      .filter((c) => c.type !== 'black' && c.file)
      .map((c) => ({ role: `clip:${c.shot}`, path: c.file })),
  ];
  for (const inp of inputTargets) {
    if (sameFilePath(resolvedMasterOut, inp.path)) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'OUTPUT_CONFLICTS_INPUT',
        `母版输出路径与输入文件（${inp.role}）相同，拒绝覆盖输入：${resolvedMasterOut}`,
        { target: 'master', output: resolvedMasterOut, input_role: inp.role, input: inp.path },
      );
    }
    if (resolvedDeliveryOut && sameFilePath(resolvedDeliveryOut, inp.path)) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'OUTPUT_CONFLICTS_INPUT',
        `交付版输出路径与输入文件（${inp.role}）相同，拒绝覆盖输入：${resolvedDeliveryOut}`,
        { target: 'delivery', output: resolvedDeliveryOut, input_role: inp.role, input: inp.path },
      );
    }
    if (sameFilePath(checkOutPath, inp.path)) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'OUTPUT_CONFLICTS_INPUT',
        `拼片检查文件路径与输入文件（${inp.role}）相同，拒绝覆盖输入：${checkOutPath}`,
        { target: 'assemble_check', output: checkOutPath, input_role: inp.role, input: inp.path },
      );
    }
  }
  if (resolvedDeliveryOut && sameFilePath(resolvedDeliveryOut, resolvedMasterOut)) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'OUTPUT_CONFLICTS_INPUT',
      `交付版输出路径不能与母版输出路径相同：${resolvedDeliveryOut}`,
      { target: 'delivery', output: resolvedDeliveryOut, input_role: 'master', input: resolvedMasterOut },
    );
  }
  if (existsSync(checkOutPath)) {
    const checkSt = lstatSync(checkOutPath);
    if (checkSt.isSymbolicLink() || !checkSt.isFile()) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'SYMLINK_FORBIDDEN',
        `拼片检查输出路径不能是软链或目录：${checkOutPath}`,
        { target: 'assemble_check', path: checkOutPath },
      );
    }
  }

  // Guard 2: refuse to overwrite existing master/delivery unless --overwrite is explicitly set
  if (!overwrite) {
    if (existsSync(resolvedMasterOut)) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'OUTPUT_EXISTS',
        `母版输出文件已存在，为防误覆盖默认拒绝；确认覆盖请加 --overwrite：${resolvedMasterOut}`,
        { target: 'master', path: resolvedMasterOut },
      );
    }
    if (resolvedDeliveryOut && existsSync(resolvedDeliveryOut)) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'OUTPUT_EXISTS',
        `交付版输出文件已存在，为防误覆盖默认拒绝；确认覆盖请加 --overwrite：${resolvedDeliveryOut}`,
        { target: 'delivery', path: resolvedDeliveryOut },
      );
    }
  }

  const inputBytes = inputTargets.reduce((sum, inp) => {
    try {
      return sum + (existsSync(inp.path) ? statSync(inp.path).size : 0);
    } catch {
      return sum;
    }
  }, 0);

  const resolvedTransitionsDir = transitionsDir ? resolve(transitionsDir) : null;
  const runWithTransitions = () => {
    if (
      resolvedTransitionsDir &&
      preparedClips.length > 1 &&
      resolvedTransitionsDir !== dirname(resolvedMasterOut) &&
      (!resolvedDeliveryOut || resolvedTransitionsDir !== dirname(resolvedDeliveryOut))
    ) {
      const cutFrames = Math.max(2, (preparedClips.length - 1) * 4);
      return withStorageReservationSync(
        resolvedTransitionsDir,
        {
          ...(storage || {}),
          env,
          filmDir: inferredFilmDir || resolvedTransitionsDir,
          filmCodename: film?.codename || '',
          taskKey: `assemble-transitions:${resolvedTransitionsDir}`,
          operation: 'render',
          estimateContext: {
            width: outW,
            height: outH,
            fps,
            frameCount: cutFrames,
            preview: true,
          },
        },
        () => assembleFilmBody(),
      );
    }
    return assembleFilmBody();
  };

  const runAssembleBody = () => {
    if (resolvedDeliveryOut && dirname(resolvedDeliveryOut) !== dirname(resolvedMasterOut)) {
      return withStorageReservationSync(
        dirname(resolvedDeliveryOut),
        {
          ...(storage || {}),
          env,
          filmDir: inferredFilmDir || dirname(resolvedDeliveryOut),
          filmCodename: film?.codename || '',
          taskKey: `assemble-delivery:${resolvedDeliveryOut}`,
          operation: 'assemble',
          estimateContext: {
            width: outW,
            height: outH,
            fps,
            frameCount: totalExpectedFrames,
            inputBytes,
          },
        },
        runWithTransitions,
      );
    }
    return runWithTransitions();
  };

  return withStorageReservationSync(
    dirname(resolvedMasterOut),
    {
      ...(storage || {}),
      env,
      filmDir: inferredFilmDir || dirname(resolvedMasterOut),
      filmCodename: film?.codename || '',
      taskKey: `assemble:${resolvedMasterOut}`,
      operation: 'assemble',
      estimateContext: {
        width: outW,
        height: outH,
        fps,
        frameCount: totalExpectedFrames,
        inputBytes,
      },
    },
    runAssembleBody,
  );

  function assembleFilmBody() {
  mkdirSync(dirname(resolvedMasterOut), { recursive: true });
  if (resolvedDeliveryOut) {
    mkdirSync(dirname(resolvedDeliveryOut), { recursive: true });
  }

  const tmpMasterPath = makeTempOutputPath(resolvedMasterOut);
  const tmpDeliveryPath = resolvedDeliveryOut ? makeTempOutputPath(resolvedDeliveryOut) : null;
  const tmpCheckPath = makeTempOutputPath(checkOutPath);
  let masterCommitted = false;
  let deliveryCommitted = false;
  let checkCommitted = false;

  let masterCount;
  let masterProbe;
  let masterSha256 = null;
  let deliverySha256 = null;
  let deliveryInfo = null;
  let transitionWindows = [];
  let assembleCheck = null;

  try {
    // Build FFmpeg command:
    // - All clip audio tracks are explicitly ignored (concat a=0; only the single music track is mapped).
    // - Each clip is trimmed to exact expected_frames and normalized to uniform resolution + constant fps.
    // - Always write to a same-directory temp file first and atomically replace only after all checks pass.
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
      tmpMasterPath,
    );

    runFfmpegCommand('ffmpeg', ffmpegArgs);

    // Verify temp master output specs without running frame-by-frame QC on master
    masterCount = countPassthroughFrames(tmpMasterPath);
    masterProbe = masterCount.probe;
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

    if (resolvedDeliveryOut) {
      runFfmpegCommand('ffmpeg', [
        '-v',
        'error',
        '-xerror',
        '-y',
        '-i',
        tmpMasterPath,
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
        tmpDeliveryPath,
      ]);
      const deliveryProbe = probeMedia(tmpDeliveryPath);
      if (deliveryProbe.audio_tracks !== 1) {
        throw new VsError(
          EXIT_CODES.CHECK_FAILED,
          'DELIVERY_AUDIO_TRACKS',
          `交付版音轨数必须为 1，实际为 ${deliveryProbe.audio_tracks}`,
          { delivery: resolvedDeliveryOut, audio_tracks: deliveryProbe.audio_tracks },
        );
      }
      deliverySha256 = sha256File(tmpDeliveryPath);
      deliveryInfo = {
        path: resolvedDeliveryOut,
        sha256: deliverySha256,
        codec: deliveryProbe.video?.codec_name || null,
        audio_tracks: deliveryProbe.audio_tracks,
        audio_codec: deliveryProbe.audio_streams[0]?.codec_name || null,
        duration_sec: deliveryProbe.duration_sec,
      };
    }

    if (transitionsDir && cutPoints.length > 0) {
      transitionWindows = extractTransitionWindows(
        tmpMasterPath,
        cutPoints,
        fps,
        transitionsDir,
      );
    }

    recordSeams(tmpMasterPath, cutPoints, shotMap, outW, outH, thresholds.seams, source);
    masterSha256 = sha256File(tmpMasterPath);
    assembleCheck = {
      schema: 1,
      type: 'assemble_check',
      pass: true,
      auto_pass: true,
      edl: toPosixRel(baseDir, resolvedEdlPath),
      fps,
      resolution: `${outW}x${outH}`,
      total_frames: totalExpectedFrames,
      total_duration_sec: Number(totalDurationSec.toFixed(4)),
      master: {
        path: toPosixRel(baseDir, resolvedMasterOut),
        sha256: masterSha256,
        codec: masterProbe.video?.codec_name || null,
        pix_fmt: masterProbe.video?.pix_fmt || null,
        frames: masterCount.frameCount,
        expected_frames: totalExpectedFrames,
        audio_tracks: masterProbe.audio_tracks,
        audio_codec: masterProbe.audio_streams[0]?.codec_name || null,
        duration_sec: masterProbe.duration_sec,
      },
      delivery: deliveryInfo
        ? {
            path: toPosixRel(baseDir, resolvedDeliveryOut),
            sha256: deliverySha256,
            codec: deliveryInfo.codec,
            audio_tracks: deliveryInfo.audio_tracks,
            audio_codec: deliveryInfo.audio_codec,
            duration_sec: deliveryInfo.duration_sec,
          }
        : null,
      clips_count: preparedClips.length,
      cut_points: cutPoints,
      transition_windows: transitionWindows.map((w) => ({
        index: w.index,
        from_shot: w.from_shot,
        to_shot: w.to_shot,
        cut_frame: w.cut_frame,
        range_frames: w.range_frames,
        dir: toPosixRel(baseDir, w.dir),
      })),
      speed_warnings: speedWarnings,
      checks: {
        clips_frame_count: true,
        master_frame_count: true,
        master_audio_tracks: true,
        delivery_audio_tracks: resolvedDeliveryOut ? true : null,
      },
      checked_at: new Date().toISOString(),
    };
    writeFileSync(tmpCheckPath, `${JSON.stringify(assembleCheck, null, 2)}\n`, 'utf8');

    renameSync(tmpMasterPath, resolvedMasterOut);
    masterCommitted = true;
    if (resolvedDeliveryOut) {
      renameSync(tmpDeliveryPath, resolvedDeliveryOut);
      deliveryCommitted = true;
    }
    renameSync(tmpCheckPath, checkOutPath);
    checkCommitted = true;
  } catch (err) {
    if (!masterCommitted) {
      rmSync(tmpMasterPath, { force: true });
    }
    if (tmpDeliveryPath && !deliveryCommitted) {
      rmSync(tmpDeliveryPath, { force: true });
    }
    if (!checkCommitted) {
      rmSync(tmpCheckPath, { force: true });
    }
    throw err;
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
      sha256: masterSha256,
      codec: masterProbe.video?.codec_name || null,
      pix_fmt: masterProbe.video?.pix_fmt || null,
      frames: masterCount.frameCount,
      audio_tracks: masterProbe.audio_tracks,
      audio_codec: masterProbe.audio_streams[0]?.codec_name || null,
      duration_sec: masterProbe.duration_sec,
    },
    delivery: deliveryInfo,
    transition_windows: transitionWindows,
    check_file: checkOutPath,
    assemble_check: assembleCheck,
  };
  }
}

// 分段预览按已定分镜顺序拼接：视频镜取当前草稿回执，做法 C 本机渲染镜取当前版本最新有效 render 记录。
function isFullRenderRecord(row, shot) {
  return Boolean(
    row &&
    row.type === 'render' &&
    row.shot === shot &&
    !row.preview &&
    row.step !== 'render_preview' &&
    (row.step === undefined || row.step === 'render') &&
    (row.source === undefined || row.source === 'render'),
  );
}

export async function previewSegment(dir, board, segment, { storage = null } = {}) {
  return withStorageReservationAsync(
    dir,
    {
      ...(storage || {}),
      env: storage?.env || process.env,
      filmDir: dir,
      taskKey: `preview:${resolve(dir)}:${segment}`,
      operation: 'preview',
      estimateContext: { width: 1920, height: 1080, fps: 24, durationSec: 15 },
    },
    () => previewSegmentBody(dir, board, segment),
  );
}

async function previewSegmentBody(dir, board, segment) {
  const { run: checkBoard } = await import('../../../film-board/scripts/lib/flow.mjs');
  checkedFile(dir, 'orders.jsonl');
  checkedFile(board, 'approved.json');
  checkedFile(board, 'pick.json');
  checkedFile(board, 'board/board.json');
  for (const name of readdirSync(join(board, 'board'))) checkedFile(board, 'board/' + name);
  try { checkBoard('check', board); }
  catch { throw new VsError(2, 'INVALID_BOARD', '请核对分镜及批准记录'); }
  function requirePreview(ok, message) {
    if (!ok) throw new VsError(2, 'INVALID_PREVIEW', message);
  }
  const approved = readJsonFile(join(board, 'approved.json'));
  const groups = approved.segments.data;
  requirePreview(/^[1-9]\d*$/.test(segment), '分段编号无效');
  const shotsById = new Map();
  const shotsPath = checkedFile(dir, 'shots.json', { optional: true });
  if (existsSync(shotsPath)) {
    for (const item of readShots(dir)) {
      if (item && typeof item.id === 'string') shotsById.set(item.id, item);
    }
  }
  // 离线合成板只收录选中段。板内下标仅用于取镜头，草稿、派生和回执仍使用原片段号。
  const synthetic = process.env.VIDEO_STUDIO_REHEARSE_OFFLINE === '1' &&
    resolve(dir) === resolve('film') && resolve(board) === resolve('v1') &&
    groups.length === 1 && groups[0].scene === `rehearsal-${segment}`;
  const group = synthetic ? groups[0] : groups[Number(segment) - 1];
  requirePreview(group, '分段编号无效');
  if (synthetic) {
    requirePreview(group.ids.every(id => shotsById.has(id) &&
      String(shotsById.get(id).segment || '1') === segment), '合成分镜与镜头所属分段不符');
  }
  const rows = readOrders(dir);
  const images = [];
  const migrated = existsSync(join(dir, LEGACY_MIGRATION_MARKER));
  const map = migrated && rows.findLast(r => r.type === 'legacy_map');
  const mapped = map && group.ids.some(id => shotsById.get(id)?.mode !== 'C')
    ? legacySegmentDrafts(dir, rows, segment) : [];
  const drafts = [];
  const renders = [];
  const derives = [];
  const inputs = [];
  const filters = [];
  let deriveCtx = null;
  let filmCache;
  let size;
  for (const shot of group.ids) {
    const contractShot = shotsById.get(shot);
    const isModeC = String(contractShot?.mode || '').trim().toUpperCase() === 'C';
    let path;
    let videoInfo;
    if (isModeC) {
      const expectedVersion =
        contractShot.version === undefined || contractShot.version === null
          ? 1
          : Number(contractShot.version);
      requirePreview(
        Number.isSafeInteger(expectedVersion) && expectedVersion > 0,
        '镜头契约版本无效 ' + shot,
      );
      const latestRender = rows.findLast(r => isFullRenderRecord(r, shot));
      requirePreview(Boolean(latestRender), '缺少本机渲染记录 ' + shot);
      const recVersion = Number(latestRender.version);
      requirePreview(
        Number.isSafeInteger(recVersion) && recVersion === expectedVersion,
        `本机渲染记录版本与镜头契约不一致 ${shot}（记录 v${latestRender.version}，契约 v${expectedVersion}）`,
      );
      const scene = join(dir, 'shots', shot, 'scene');
      if (migrated || existsSync(scene) || latestRender.scene_present) {
        requirePreview(existsSync(scene) && !lstatSync(scene).isSymbolicLink() &&
          sceneSourceSha256(scene).sha256 === latestRender.scene_sha256, '本机渲染场景源已变化 ' + shot);
      }
      requirePreview(buildShotContract(dir, shot).contract_sha256 === latestRender.contract_sha256,
        '本机渲染镜头契约已变化 ' + shot);
      const file = Array.isArray(latestRender.files) && latestRender.files.length === 1
        ? latestRender.files[0]
        : null;
      requirePreview(
        Boolean(file && typeof file.path === 'string' && file.path.trim() &&
          typeof file.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(file.sha256)),
        '本机渲染记录缺少有效产物 ' + shot,
      );
      path = checkedFile(dir, file.path, { optional: true });
      requirePreview(existsSync(path), '本机渲染产物不存在 ' + shot);
      const expectedSha = file.sha256.toLowerCase();
      requirePreview(sha256File(path) === expectedSha, '本机渲染产物指纹不符 ' + shot);
      const expectedFrames = Number(latestRender.frame_count);
      requirePreview(
        Number.isSafeInteger(expectedFrames) && expectedFrames > 0,
        '本机渲染记录缺少有效帧数 ' + shot,
      );
      const { frameCount, probe } = countPassthroughFrames(path);
      requirePreview(
        frameCount === expectedFrames,
        `本机渲染实测帧数与记录不符 ${shot}（实测 ${frameCount}，记录 ${expectedFrames}）`,
      );
      videoInfo = probe?.video;
      requirePreview(videoInfo?.display_width && videoInfo.display_height, '本机渲染产物缺视频轨 ' + shot);
      renders.push({
        shot,
        version: expectedVersion,
        path: file.path,
        sha256: expectedSha,
        frame_count: expectedFrames,
        ...(typeof latestRender.rendered_at === 'string' ? { rendered_at: latestRender.rendered_at } : {}),
      });
    } else if (mapped.some(e => e.shot === shot)) {
      const sources = mapped.filter(e => e.shot === shot);
      const cut = sources[0];
      requirePreview(sources.every(e => e.cut_sha256 === cut.cut_sha256), '映射入剪片段不唯一 ' + shot);
      path = checkedFile(dir, cut.cut_file);
      requirePreview(sha256File(path) === cut.cut_sha256, '映射入剪片段已变更 ' + shot);
      drafts.push(...sources.map(e => e.order_id));
    } else {
      deriveCtx ??= loadSingleDraftDeriveContext(dir, rows);
      const derived = readNewShotDerive(dir, rows, shot, segment, deriveCtx);
      if (derived.found) {
        requirePreview(derived.ok, derived.message);
        if (filmCache === undefined) {
          const filmPath = checkedFile(dir, 'film.json', { optional: true });
          filmCache = existsSync(filmPath) ? readFilm(dir) : null;
        }
        const fps = Number(filmCache?.fps);
        const dur = Number(contractShot?.duration_sec);
        const expectedFrames =
          Number.isFinite(fps) && fps > 0 && Number.isFinite(dur) && dur > 0
            ? Math.round(dur * fps)
            : null;
        requirePreview(
          Number.isSafeInteger(expectedFrames) && expectedFrames > 0,
          '镜头缺少契约时长或片子帧率，无法校验派生输出帧数 ' + shot,
        );
        for (const key of ['expected_frames', 'contract_frames']) {
          if (contractShot?.[key] !== undefined && contractShot?.[key] !== null) {
            const declared = Number(contractShot[key]);
            requirePreview(
              Number.isSafeInteger(declared) && declared === expectedFrames,
              `镜头 ${shot} 契约字段 ${key}（${contractShot[key]}）与时长×帧率（${expectedFrames}）矛盾`,
            );
          }
        }
        path = derived.output_abs;
        const { frameCount, probe } = countPassthroughFrames(path);
        requirePreview(
          frameCount === expectedFrames,
          `派生输出实测帧数与契约不符 ${shot}（实测 ${frameCount}，契约 ${expectedFrames}）`,
        );
        videoInfo = probe?.video;
        requirePreview(videoInfo?.display_width && videoInfo.display_height, '派生输出缺视频轨 ' + shot);
        drafts.push(derived.source_order_id);
        derives.push({
          shot,
          derive_record: derived.derive_record,
          derive_record_sha256: derived.derive_record_sha256,
          source_order_id: derived.source_order_id,
          source_path: derived.source_path,
          source_sha256: derived.source_sha256,
          output_path: derived.output_path,
          output_sha256: derived.output_sha256,
          frame_count: expectedFrames,
          manual_no_script: derived.manual_no_script,
          reproducible: derived.reproducible,
          ...(derived.manual_no_script ? { category: '手修、不可复现' } : {}),
        });
      } else {
        const draft = rows.findLast(r => r.type === 'order' && r.phase === 'draft' && r.shot === shot);
        requirePreview(draft && draft.segment === segment, '缺少本段草稿 ' + shot);
        const receipt = rows.findLast(r => ['collect', 'trim'].includes(r.type) && r.source === 'trim' && r.order_id === draft.order_id)
          ?? rows.find(r => r.type === 'collect' && r.order_id === draft.order_id);
        const file = receipt?.files?.[0];
        path = checkedFile(dir, file?.path);
        requirePreview(sha256File(path) === file.sha256, '草稿未收取或已变更');
        drafts.push(draft.order_id);
      }
    }
    if (!size) {
      const video = videoInfo ?? probeMedia(path).video;
      requirePreview(video?.display_width && video.display_height, '草稿缺视频轨');
      size = [video.display_width, video.display_height].map(n => Math.ceil(n / 2) * 2);
    }
    inputs.push('-i', path);
    const index = filters.length;
    // 按显示比例（含像素宽高比）缩放，转为方形像素后再补边。
    const [w, h] = size;
    const width = `max(2,round(min(${w},${h}*dar)/2)*2)`;
    const height = `max(2,round(min(${h},${w}/dar)/2)*2)`;
    filters.push(`[${index}:v:0]setpts=PTS-STARTPTS,scale='${width}':'${height}',setsar=1,` +
      `pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:black,format=yuv420p[v${index}]`);
    const frame = approved.frames.data.find(f => f.id === shot);
    images.push(...frame.images);
  }
  requirePreview(filters.length > 0, '分段缺少镜头');
  const card = randomBytes(16).toString('hex');
  const video = checkedFile(dir, 'preview-' + card + '.mp4', { optional: true });
  const concat = filters.map((_, i) => '[v' + i + ']').join('') + 'concat=n=' + filters.length + ':v=1:a=0[out]';
  // 编码和复制都可能先写出半个文件再失败。只把校验过的文件发布到片子目录。
  const staging = mkdtempSync(join(dir, '.preview-'));
  const created = [];
  try {
    const stagedVideo = join(staging, basename(video));
    runFfmpegCommand('ffmpeg', ['-v','error','-n',...inputs,'-filter_complex',[...filters,concat].join(';'),
      '-map','[out]','-c:v','libx264','-pix_fmt','yuv420p',stagedVideo]);
    const preview = {type:'preview', card, segment, drafts,
      ...(mapped.length ? {legacy_map_sha256:map.map_sha256} : {}),
      ...(renders.length ? { renders } : {}),
      ...(derives.length ? { derives } : {}),
      video:basename(video), sha256:sha256File(stagedVideo),
      images:images.map((image, index) => {
        const source = checkedFile(join(board, 'board'), image.file);
        const file = 'preview-' + card + '-' + index + extname(image.file);
        const target = join(staging, file);
        copyFileSync(source, target, constants.COPYFILE_EXCL);
        requirePreview(sha256File(target) === image.sha256, '分镜已变更');
        return { file, sha256: image.sha256 };
      })};
    for (const name of [preview.video, ...preview.images.map(image => image.file)]) {
      const target = checkedFile(dir, name, { optional: true });
      // 同一文件系统内排他创建，遇到同名旧文件时不覆盖也不回滚它。
      linkSync(join(staging, name), target);
      created.push(target);
    }
    rmSync(staging, { recursive: true });
    preview.created_at = new Date().toISOString();
    appendOrderRecord(dir, preview);
    return preview;
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    for (const path of created) rmSync(path, { force: true });
    throw error;
  }
}

// 按分镜顺序生成私有剪辑表。保留缺口的帧坐标，独立镜组不等缺片或本人回复。
export function rollingCut(timeline, clips, fps, verify) {
  const available = new Map();
  const segments = new Map();
  const blocked = [];
  const ready = [];
  let frames = 0;
  let previous;
  for (const { id, segment, start, end, dependsOn, audio } of timeline) {
    if (!/^[1-9]\d*$/.test(segment) || typeof segment !== 'string' ||
        (previous !== segment && segments.has(segment))) throw new Error('分段缺失或不连续');
    previous = segment;
    if (!segments.has(segment)) segments.set(segment, []);
    const missing = dependsOn.filter(dep => !available.has(dep));
    if (missing.length) {
      blocked.push(id + ' 等待依赖 ' + missing.join(','));
      continue;
    }
    const clip = clips?.[id];
    if (!clip) {
      ready.push(id);
      blocked.push(id + ' 缺入剪片段');
      continue;
    }
    try {
      const source = verify(clip, id);
      if (clip.audio !== audio || clip.frames !== end - start || clip.playable !== true) {
        throw new Error('缺原声、帧数错误或不能播放');
      }
      const row = { id, segment, start, end, audio, ...source };
      available.set(id, row);
      segments.get(segment).push(row);
      frames += end - start;
    } catch (error) {
      blocked.push(id + ' ' + error.message);
    }
  }
  return { segments, timeline: [...available.values()], seconds: frames / fps, ready, blocked };
}

export function assembleCandidate(dir, input, storage = {}) {
  const plan = readJsonFile(checkedFile(dir, input));
  const { width, height, fps, frames } = plan;
  if (![width, height, fps, frames].every(n => Number.isSafeInteger(n) && n > 0) || width % 2 || height % 2)
    throw new VsError(2, 'INVALID_CANDIDATE', '请核对候选尺寸、帧率和总帧数');
  return withStorageReservationSync(dir, {
    ...storage, env: storage.env || process.env, filmDir: dir, operation: 'preview',
    taskKey: 'candidate:' + resolve(dir),
    estimateContext: { width, height, fps, durationSec: frames / fps },
  }, () => buildCandidate(dir, input, plan, rollingCut));
}
