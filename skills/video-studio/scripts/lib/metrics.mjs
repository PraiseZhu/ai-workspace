import { quarantinedOrders } from './quarantine.mjs';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { readOrders } from './audit.mjs';
import { readFilm, readShots } from './film.mjs';
import { resolveOptionalLibraryDir, resolveRequiredLibraryDir } from './plan.mjs';
import { listShotQcReports } from './repair.mjs';

function countNonEmptyLines(filePath) {
  if (!filePath || !existsSync(filePath)) return 0;
  return readFileSync(filePath, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0).length;
}

const NON_USER_GATES = new Set(['egress', 'scope']);
const REQUEST_GATE_RE = /^([a-z0-9]+)-v\d+\.json$/i;

function countGateRequestTouches(dirPath) {
  if (!dirPath || !existsSync(dirPath)) {
    return { gateCards: 0, budgetCards: 0, skippedRequests: 0 };
  }
  let gateCards = 0;
  let budgetCards = 0;
  let skippedRequests = 0;
  for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    let doc = null;
    try {
      doc = JSON.parse(readFileSync(join(dirPath, entry.name), 'utf8'));
    } catch {
      // 读不通或旧格式按原口径计
      gateCards += 1;
      continue;
    }
    const rawGate = typeof doc?.gate === 'string' && doc.gate.trim()
      ? doc.gate.trim().toLowerCase()
      : (REQUEST_GATE_RE.exec(entry.name)?.[1] || '').toLowerCase();
    // 明确标不需要用户的请求（如默认上限内的 g1）不计入用户打扰
    if (doc?.needs_user === false) {
      skippedRequests += 1;
      continue;
    }
    // 不发给用户的关卡（egress/scope）除非显式标 needs_user: true，否则不计
    if (NON_USER_GATES.has(rawGate) && doc?.needs_user !== true) {
      skippedRequests += 1;
      continue;
    }
    // 加预算单列，不计入 SC8 的 3 次拍板
    if (rawGate === 'budget') {
      budgetCards += 1;
      continue;
    }
    // 其余（g0/g2/g3、超上限的 g1，以及缺 needs_user 的旧请求）按原口径计入
    gateCards += 1;
  }
  return { gateCards, budgetCards, skippedRequests };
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
    ? resolveRequiredLibraryDir({ libDir, env, configPath })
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

  const { gateCards, budgetCards, skippedRequests } = countGateRequestTouches(
    join(dir, 'approvals', 'requests'),
  );
  const exceptionMessages =
    countNonEmptyLines(join(dir, 'exceptions.jsonl')) +
    countNonEmptyLines(join(dir, 'escalations.jsonl'));
  const userTouches = gateCards + exceptionMessages;

  const result = {
    ok: true,
    film_dir: dir,
    quarantined: quarantinedOrders(orders),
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
    budget_touches: budgetCards,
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
      budget_cards: budgetCards,
      skipped_requests: skippedRequests,
      exception_messages: exceptionMessages,
      escapes_file: escapesPath && existsSync(escapesPath) ? escapesPath : null,
    },
    computed_at: new Date().toISOString(),
  };

  if (write && resolvedLib) {
    const metricsFile = join(resolvedLib, 'data', 'metrics.jsonl');
    mkdirSync(dirname(metricsFile), { recursive: true });
    const previous = env.VIDEO_STUDIO_LIBRARY_MIGRATION?.trim() && existsSync(metricsFile)
      ? readFileSync(metricsFile) : null;
    const separator = previous?.length && previous.at(-1) !== 10 ? '\n' : '';
    appendFileSync(metricsFile, separator + JSON.stringify(result) + '\n', 'utf8');
    result.written_to = metricsFile;
  }

  return result;
}
