import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { readOrders } from './audit.mjs';
import { readFilm, readShots } from './film.mjs';
import { expandHome, resolveVideoLibraryDir } from './paths.mjs';
import { resolveOptionalLibraryDir } from './plan.mjs';
import { listShotQcReports } from './repair.mjs';

function countNonEmptyLines(filePath) {
  if (!filePath || !existsSync(filePath)) return 0;
  return readFileSync(filePath, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0).length;
}

function countJsonFiles(dirPath) {
  if (!dirPath || !existsSync(dirPath)) return 0;
  return readdirSync(dirPath, { withFileTypes: true }).filter(
    (entry) => entry.isFile() && entry.name.endsWith('.json'),
  ).length;
}

function computeCreditsPerSec(orders, durationSec) {
  const billable = orders.filter(
    (rec) =>
      (rec.type === 'collect' || rec.source === 'collect') &&
      String(rec.service || 'mivo').trim().toLowerCase() === 'mivo',
  );

  if (billable.length === 0) {
    return { value: null, reason: 'UNKNOWN' };
  }

  let totalCredits = 0;
  for (const rec of billable) {
    if (typeof rec.credits !== 'number' || !Number.isFinite(rec.credits) || rec.credits < 0) {
      return { value: null, reason: 'UNKNOWN' };
    }
    totalCredits += rec.credits;
  }

  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    return { value: null, reason: 'UNKNOWN' };
  }

  return Number((totalCredits / durationSec).toFixed(4));
}

function computeOrderCounts(orders) {
  let images = 0;
  let videos = 0;
  let videoSec = 0;
  let generationAttempts = 0;

  for (const rec of orders) {
    if (rec.type === 'order') {
      const step = String(rec.step || '').trim();
      if (step === 'gen' || step === 'keyframe') {
        images += 1;
        generationAttempts += 1;
      } else if (step === 'video') {
        videos += 1;
        generationAttempts += 1;
        const dur = Number(rec.duration_sec);
        if (Number.isFinite(dur) && dur > 0) videoSec += dur;
      } else if (
        step === 'polish' ||
        step === 'polish_sunburst' ||
        step === 'upscale' ||
        step === 'upscale_4k'
      ) {
        images += 1;
      }
    } else if (rec.source === 'render' || rec.source === 'import') {
      generationAttempts += 1;
      if (rec.step === 'video' || rec.step === 'render') {
        videos += 1;
        const dur = Number(rec.duration_sec);
        if (Number.isFinite(dur) && dur > 0) videoSec += dur;
      } else {
        images += 1;
      }
    }
  }

  return {
    images,
    videos,
    video_sec: Number(videoSec.toFixed(2)),
    generation_attempts: generationAttempts,
  };
}

export function computeMetrics(
  filmDir,
  { libDir, write = false, env = process.env, configPath } = {},
) {
  const dir = resolve(filmDir);
  const film = readFilm(dir);
  const shots = readShots(dir);
  const orders = readOrders(dir);
  const resolvedLib = write
    ? libDir && String(libDir).trim()
      ? resolve(expandHome(String(libDir).trim(), env))
      : resolveVideoLibraryDir({ env, configPath })
    : resolveOptionalLibraryDir({ libDir, env, configPath });

  const shotCount = shots.length;
  let keyframeFirstPass = 0;
  let videoFirstPass = 0;
  let totalQcReports = 0;

  for (const shot of shots) {
    const reports = listShotQcReports(dir, shot.id);
    totalQcReports += reports.length;

    const kfReports = reports.filter((r) => r.data?.kind === 'keyframe');
    if (kfReports.length > 0 && kfReports[0].data?.result === 'pass') {
      keyframeFirstPass += 1;
    }

    const vidReports = reports.filter((r) => r.data?.kind === 'video');
    if (vidReports.length > 0 && vidReports[0].data?.result === 'pass') {
      videoFirstPass += 1;
    }
  }

  const orderCounts = computeOrderCounts(orders);
  const totalAttempts =
    orderCounts.generation_attempts > 0 ? orderCounts.generation_attempts : totalQcReports;

  const firstPassRateKeyframe =
    shotCount > 0 ? Number((keyframeFirstPass / shotCount).toFixed(4)) : 0;
  const firstPassRateVideo = shotCount > 0 ? Number((videoFirstPass / shotCount).toFixed(4)) : 0;
  const attemptsPerShot = shotCount > 0 ? Number((totalAttempts / shotCount).toFixed(4)) : 0;

  const durationSec = Number(film.duration_sec) || 0;
  const creditsPerSec = computeCreditsPerSec(orders, durationSec);

  const escapesPath = resolvedLib ? join(resolvedLib, 'data', 'escapes.jsonl') : null;
  const escapes = countNonEmptyLines(escapesPath);

  const gateCards = countJsonFiles(join(dir, 'approvals', 'requests'));
  const exceptionMessages =
    countNonEmptyLines(join(dir, 'exceptions.jsonl')) +
    countNonEmptyLines(join(dir, 'escalations.jsonl'));
  const userTouches = gateCards + exceptionMessages;

  const result = {
    ok: true,
    film_dir: dir,
    codename: film.codename || '',
    series: film.series || '',
    shot_count: shotCount,
    duration_sec: durationSec,
    first_pass_rate_keyframe: firstPassRateKeyframe,
    first_pass_rate_video: firstPassRateVideo,
    attempts_per_shot: attemptsPerShot,
    credits_per_sec: creditsPerSec,
    escapes,
    user_touches: userTouches,
    counts: {
      images: orderCounts.images,
      videos: orderCounts.videos,
      video_sec: orderCounts.video_sec,
    },
    breakdown: {
      keyframe_first_pass_shots: keyframeFirstPass,
      video_first_pass_shots: videoFirstPass,
      total_attempts: totalAttempts,
      gate_cards: gateCards,
      exception_messages: exceptionMessages,
      escapes_file: escapesPath && existsSync(escapesPath) ? escapesPath : null,
    },
    computed_at: new Date().toISOString(),
  };

  if (write && resolvedLib) {
    const metricsFile = join(resolvedLib, 'data', 'metrics.jsonl');
    mkdirSync(dirname(metricsFile), { recursive: true });
    appendFileSync(metricsFile, `${JSON.stringify(result)}\n`, 'utf8');
    result.written_to = metricsFile;
  }

  return result;
}
