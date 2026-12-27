import { assessEvidence } from './director-evidence.mjs';
import { appendFileSync, mkdirSync, readFileSync, rmdirSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { dirname, join, resolve } from 'node:path';
import { readOrders } from './audit.mjs';
import { findShot, readFilm, readShots } from './film.mjs';
import { EXIT_CODES, VsError } from './paths.mjs';
import { readRecipes, resolveRequiredLibraryDir } from './plan.mjs';
import { extractDefectLabel, listShotQcReports } from './repair.mjs';

export function recipesFilePath(libDir) {
  return join(resolve(libDir), 'data', 'recipes.jsonl');
}

function inferShotOrderSummary(orders, shotId) {
  const shotOrders = orders.filter((o) => o.shot === shotId);

  let imageModel = null;
  let videoModel = null;
  let images = 0;
  let videos = 0;
  let videoSec = 0;
  let keyframeAttempts = 0;
  let videoAttempts = 0;
  let renderAttempts = 0;

  let hasBillableCollect = false;
  let hasUnknownCredits = false;
  let knownCreditsSum = 0;
  let hasFreeRenderOrImport = false;

  for (const rec of shotOrders) {
    if (rec.type === 'order') {
      const step = String(rec.step || '').trim();
      if (step === 'gen' || step === 'keyframe') {
        if (rec.maker_model) imageModel = rec.maker_model;
        images += 1;
        keyframeAttempts += 1;
      } else if (step === 'video') {
        if (rec.video_model) videoModel = rec.video_model;
        videos += 1;
        videoAttempts += 1;
        const dur = Number(rec.duration_sec);
        if (Number.isFinite(dur) && dur > 0) videoSec += dur;
      } else if (step === 'polish' || step === 'polish_sunburst' || step === 'upscale' || step === 'upscale_4k') {
        images += 1;
      }
    } else if (rec.type === 'collect' || rec.source === 'collect') {
      hasBillableCollect = true;
      if (typeof rec.credits === 'number' && Number.isFinite(rec.credits) && rec.credits >= 0) {
        knownCreditsSum += rec.credits;
      } else {
        hasUnknownCredits = true;
      }
    } else if (rec.source === 'render' || rec.source === 'import') {
      hasFreeRenderOrImport = true;
      if (rec.step === 'video' || rec.step === 'render') {
        videos += 1;
        renderAttempts += 1;
        const dur = Number(rec.duration_sec);
        if (Number.isFinite(dur) && dur > 0) videoSec += dur;
      } else {
        images += 1;
        keyframeAttempts += 1;
      }
    }
  }

  let credits;
  if (hasBillableCollect) {
    credits = hasUnknownCredits ? { value: null, reason: 'UNKNOWN' } : Number(knownCreditsSum.toFixed(4));
  } else if (hasFreeRenderOrImport) {
    credits = 0;
  } else {
    credits = { value: null, reason: 'UNKNOWN' };
  }

  return {
    image_model: imageModel,
    video_model: videoModel,
    counts: {
      images,
      videos,
      video_sec: Number(videoSec.toFixed(2)),
    },
    keyframe_attempts: keyframeAttempts,
    video_attempts: videoAttempts,
    render_attempts: renderAttempts,
    credits,
  };
}

function parseOptionalBoolean(raw) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw === 'boolean') return raw;
  const norm = String(raw).trim().toLowerCase();
  if (['true', '1', 'yes', 'y'].includes(norm)) return true;
  if (['false', '0', 'no', 'n'].includes(norm)) return false;
  throw new VsError(EXIT_CODES.ERROR, 'INVALID_BOOLEAN', `布尔参数值不合法：${String(raw)}`);
}

function parseCreditsOption(raw) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw === 'object' && raw !== null && raw.value === null) {
    return { value: null, reason: String(raw.reason || 'UNKNOWN') };
  }
  const str = String(raw).trim();
  if (/^unknown$/i.test(str)) {
    return { value: null, reason: 'UNKNOWN' };
  }
  const num = Number(str);
  if (!Number.isFinite(num) || num < 0) {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_CREDITS', `积分必须为非负数字或 UNKNOWN，收到：${str}`);
  }
  return num;
}

function parseNonNegNumber(raw, fieldName) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_NUMBER', `${fieldName} 必须为非负数字，收到：${String(raw)}`);
  }
  return num;
}

function parseDefectsList(raw) {
  if (raw === undefined || raw === null) return undefined;
  const items = Array.isArray(raw) ? raw : [raw];
  const out = [];
  for (const item of items) {
    for (const part of String(item).split(',')) {
      const trimmed = part.trim();
      if (trimmed && !out.includes(trimmed)) out.push(trimmed);
    }
  }
  return out;
}

export function recordRecipe(
  filmDir,
  {
    shot: shotId,
    libDir,
    series,
    shotType,
    mode,
    imageModel,
    videoModel,
    attempts,
    firstPass,
    outcome,
    images,
    videos,
    videoSec,
    credits,
    defects,
    env = process.env,
    configPath,
  } = {},
) {
  if (!filmDir || !String(filmDir).trim()) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_FILM', 'learn record 需要提供 --film <目录>');
  }
  if (!shotId || !String(shotId).trim()) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_SHOT', 'learn record 需要提供 --shot <镜头号>');
  }

  const dir = resolve(filmDir);
  const film = readFilm(dir);
  const shots = readShots(dir);
  const shot = findShot(shots, String(shotId).trim());
  const orders = readOrders(dir);
  const reports = listShotQcReports(dir, shot.id);
  const orderSummary = inferShotOrderSummary(orders, shot.id);

  const resolvedLib = resolveRequiredLibraryDir({ libDir, env, configPath });

  const resolvedMode = String(mode || shot.mode || 'A').trim().toUpperCase();
  if (resolvedMode !== 'A' && resolvedMode !== 'C') {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'BAD_MODE',
      `配方记录仅允许做法 A 或 C，收到：${resolvedMode}`,
    );
  }

  const reportDefects = [];
  for (const rep of reports) {
    const list = Array.isArray(rep.data?.defects) ? rep.data.defects : [];
    for (const entry of list) {
      const label = extractDefectLabel(entry);
      if (label && !reportDefects.includes(label)) {
        reportDefects.push(label);
      }
    }
  }

  const latestReport = reports.length > 0 ? reports[reports.length - 1] : null;
  const resolvedOutcome = String(
    outcome || (latestReport?.data?.result === 'pass' ? 'pass' : latestReport?.data?.result || 'unknown'),
  ).trim();

  const kfReports = reports.filter((r) => r.data?.kind === 'keyframe');
  const vidReports = reports.filter((r) => r.data?.kind === 'video');
  const otherReports = reports.filter(
    (r) => r.data?.kind !== 'keyframe' && r.data?.kind !== 'video',
  );
  const anyNonPassReport = reports.some((r) => r.data?.result && r.data.result !== 'pass');

  let resolvedAttempts;
  if (attempts !== undefined && attempts !== null && attempts !== '') {
    const n = Number(attempts);
    if (!Number.isInteger(n) || n < 1) {
      throw new VsError(EXIT_CODES.ERROR, 'INVALID_ATTEMPTS', `--attempts 必须为正整数，收到：${String(attempts)}`);
    }
    resolvedAttempts = n;
  } else if (reports.length > 0) {
    // Count attempts per stage (keyframe vs video) so a normal Mode A shot passing
    // both keyframe v1 and video v1 on the first try is recorded as 1 attempt (first_pass: true).
    resolvedAttempts = Math.max(kfReports.length, vidReports.length, otherReports.length, 1);
  } else {
    resolvedAttempts = Math.max(
      orderSummary.keyframe_attempts,
      orderSummary.video_attempts,
      orderSummary.render_attempts,
      1,
    );
  }

  const explicitFirstPass = parseOptionalBoolean(firstPass);
  const resolvedFirstPass =
    explicitFirstPass !== undefined
      ? explicitFirstPass
      : resolvedAttempts === 1 &&
        resolvedOutcome === 'pass' &&
        !anyNonPassReport &&
        reportDefects.length === 0;

  const explicitImages = parseNonNegNumber(images, '--images');
  const explicitVideos = parseNonNegNumber(videos, '--videos');
  const explicitVideoSec = parseNonNegNumber(videoSec, '--video-sec');
  const explicitCredits = parseCreditsOption(credits);
  const explicitDefects = parseDefectsList(defects);

  // 保留原声明。只有与本镜、阶段和结果一致的独立报告能进入证据链。
  const type = String(shotType || shot.shot_type || '').trim();
  const evidence = reports.map(({ data }) => {
    const facts = data?.evidence;
    if (!facts || data.shot !== shot.id || data.kind !== facts.stage ||
        data.result !== facts.report?.result) return null;
    return { ...facts, mode: resolvedMode, shot_type: type };
  }).filter(Boolean);
  const assessment = assessEvidence(evidence.length ? evidence : [{}]);
  const assessed = [...assessment.eligible, ...assessment.failed];
  const source = assessed.length === 1 ? assessed[0] : null;
  const record = {
    schema: 1,
    series: String(series || film.series || '').trim(),
    film: String(film.codename || '').trim(),
    shot: shot.id,
    shot_type: type,
    mode: resolvedMode,
    image_model:
      imageModel !== undefined && imageModel !== ''
        ? String(imageModel).trim()
        : orderSummary.image_model,
    video_model:
      videoModel !== undefined && videoModel !== ''
        ? String(videoModel).trim()
        : orderSummary.video_model ||
          (resolvedMode === 'C'
            ? 'three.js'
            : film?.video?.approved_model || film?.video?.default_model || null),
    attempts: resolvedAttempts,
    declaration: { first_pass: resolvedFirstPass, outcome: resolvedOutcome },
    evidence,
    excluded_by_reason: assessment.excluded_by_reason,
    verified: Boolean(source),
    first_pass: source?.first_pass ?? false,
    outcome: source?.outcome ?? 'unknown',
    counts: {
      images: explicitImages !== undefined ? explicitImages : orderSummary.counts.images,
      videos: explicitVideos !== undefined ? explicitVideos : orderSummary.counts.videos,
      video_sec: explicitVideoSec !== undefined ? explicitVideoSec : orderSummary.counts.video_sec,
    },
    credits: explicitCredits !== undefined ? explicitCredits : orderSummary.credits,
    defects: explicitDefects !== undefined ? explicitDefects : reportDefects,
    recorded_at: new Date().toISOString(),
  };

  const targetFile = recipesFilePath(resolvedLib);
  if (env.VIDEO_STUDIO_LIBRARY_MIGRATION?.trim()) {
    // 迁移期间重试同一条学习结果时复用原时间。不同结果仍保留历史。
    const lock = targetFile + '.lock';
    mkdirSync(lock);
    try {
      const previous = readRecipes(resolvedLib).find(row =>
        isDeepStrictEqual({ ...row, recorded_at: record.recorded_at }, record));
      if (previous) return { ok: true, file: targetFile, record: previous };
      const bytes = readFileSync(targetFile);
      const separator = bytes.length && bytes.at(-1) !== 10 ? '\n' : '';
      appendFileSync(targetFile, separator + JSON.stringify(record) + '\n');
      return { ok: true, file: targetFile, record };
    } finally {
      rmdirSync(lock);
    }
  }
  mkdirSync(dirname(targetFile), { recursive: true });
  appendFileSync(targetFile, `${JSON.stringify(record)}\n`, 'utf8');

  return {
    ok: true,
    file: targetFile,
    record,
  };
}
