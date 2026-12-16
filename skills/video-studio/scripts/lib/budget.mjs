import { resolve } from 'node:path';
import {
  listAllApprovalFiles,
  verifyApprovalFile,
} from './approvals.mjs';
import { readOrders } from './audit.mjs';
import { readFilm } from './film.mjs';
import { EXIT_CODES, VsError } from './paths.mjs';

const SEC_EPSILON = 1e-9;

export function isPaidStep(step) {
  const clean = String(step || '').trim();
  return Boolean(clean) && clean !== 'render';
}

export function isVideoStep(step) {
  return String(step || '').trim() === 'video';
}

export function collectVerifiedApprovals(filmDir, { env = process.env, configPath, pubPath } = {}) {
  const dir = resolve(filmDir);
  const allFiles = listAllApprovalFiles(dir);
  const byGate = new Map();
  for (const item of allFiles) {
    if (!byGate.has(item.gate)) byGate.set(item.gate, []);
    byGate.get(item.gate).push(item);
  }

  const verified = [];
  const rejected = [];

  for (const [gate, items] of byGate.entries()) {
    // Budget top-ups (budget-v1, budget-v2, ...) are cumulative;
    // all other gates (g0/g1/g2/g3/egress/scope) use only their latest version.
    const candidates = gate === 'budget' ? items : [items[items.length - 1]];
    for (const candidate of candidates) {
      try {
        const res = verifyApprovalFile(dir, candidate.path, {
          gate,
          env,
          configPath,
          pubPath,
          checkScope: false,
        });
        verified.push(res);
      } catch (err) {
        rejected.push({
          gate,
          file: candidate.name,
          reason: err instanceof VsError ? err.details?.reason || err.ruleCode : 'INTERNAL_ERROR',
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  return { verified, rejected };
}

export function computeBudgetUsage(orders) {
  const failedIds = new Set(orders.filter((o) => o.type === 'fail').map((o) => o.order_id));
  const collectedIds = new Set(
    orders.filter((o) => o.type === 'collect' || o.source === 'collect').map((o) => o.order_id),
  );

  let images = 0;
  let videos = 0;
  let videoSec = 0;

  for (const rec of orders) {
    if (rec.type !== 'order') continue;
    // Explicitly failed orders that were never collected do not hold budget.
    if (failedIds.has(rec.order_id) && !collectedIds.has(rec.order_id)) continue;
    if (!isPaidStep(rec.step)) continue;
    if (isVideoStep(rec.step)) {
      videos += 1;
      const dur = Number(rec.duration_sec);
      if (Number.isFinite(dur) && dur > 0) {
        videoSec += dur;
      }
    } else {
      images += 1;
    }
  }

  return {
    images,
    videos,
    video_sec: Number(videoSec.toFixed(6)),
  };
}

export function computeBudgetBalance(filmDir, { env = process.env, configPath, pubPath } = {}) {
  const dir = resolve(filmDir);
  const orders = readOrders(dir);
  const { verified, rejected } = collectVerifiedApprovals(dir, { env, configPath, pubPath });

  const approved = { images: 0, videos: 0, video_sec: 0 };
  for (const item of verified) {
    const b = item.payload?.budget;
    if (!b || typeof b !== 'object') continue;
    const img = Number(b.images);
    const vid = Number(b.videos);
    const sec = Number(b.video_sec);
    if (Number.isFinite(img) && img > 0) approved.images += img;
    if (Number.isFinite(vid) && vid > 0) approved.videos += vid;
    if (Number.isFinite(sec) && sec > 0) approved.video_sec += sec;
  }
  approved.video_sec = Number(approved.video_sec.toFixed(6));

  const used = computeBudgetUsage(orders);
  const remaining = {
    images: approved.images - used.images,
    videos: approved.videos - used.videos,
    video_sec: Number((approved.video_sec - used.video_sec).toFixed(6)),
  };

  return {
    approved,
    used,
    remaining,
    verified_approvals: verified,
    rejected_approvals: rejected,
  };
}

export function extractFilmApprovedVideoModel(film) {
  if (!film || film.video === undefined || film.video === null) return null;
  if (typeof film.video === 'string') {
    const clean = film.video.trim().toLowerCase();
    return clean || null;
  }
  if (typeof film.video === 'object' && typeof film.video.approved_model === 'string') {
    const clean = film.video.approved_model.trim().toLowerCase();
    return clean || null;
  }
  // Never treat default_model or fallback_model as film-level approval.
  return null;
}

export function extractSignedVideoModel(verifiedApprovals) {
  const withModel = verifiedApprovals
    .filter((item) => typeof item.payload?.video_model === 'string' && item.payload.video_model.trim())
    .sort((a, b) => {
      const ta = String(a.payload?.signed_at || '');
      const tb = String(b.payload?.signed_at || '');
      return tb.localeCompare(ta) || (Number(b.version) || 0) - (Number(a.version) || 0);
    });
  if (withModel.length === 0) return null;
  return withModel[0].payload.video_model.trim().toLowerCase();
}

export function assertOrderBudgetAndModel(
  filmDir,
  { film = null, step, videoModel = null, durationSec = null, supersedes = null } = {},
  { env = process.env, configPath, pubPath } = {},
) {
  if (!isPaidStep(step)) {
    return { skipped: true };
  }

  const dir = resolve(filmDir);
  const filmDoc = film || readFilm(dir);
  const balance = computeBudgetBalance(dir, { env, configPath, pubPath });
  const summary = {
    approved: balance.approved,
    used: balance.used,
    remaining: balance.remaining,
  };

  if (isVideoStep(step)) {
    if (balance.approved.videos <= 0 || balance.approved.video_sec <= 0) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'NO_BUDGET',
        '本片没有已签批的视频预算（需先经 BUILD 签名批准视频件数与秒数）',
        { step, ...summary },
      );
    }
    if (balance.remaining.videos < 1) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'NO_BUDGET',
        `已签批视频件数预算已用完（已批 ${balance.approved.videos} 段，已用 ${balance.used.videos} 段）`,
        { step, ...summary },
      );
    }
    if (!Number.isFinite(durationSec) || durationSec <= 0) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'NO_BUDGET',
        '视频单缺少有效时长，无法核对已签批视频秒数预算',
        { step, ...summary },
      );
    }
    if (balance.remaining.video_sec + SEC_EPSILON < durationSec) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'NO_BUDGET',
        `已签批视频秒数预算不足（剩余 ${balance.remaining.video_sec} 秒，本单需 ${durationSec} 秒）`,
        { step, requested_sec: durationSec, ...summary },
      );
    }

    const reqModel = String(videoModel || '').trim().toLowerCase();
    const filmModel = extractFilmApprovedVideoModel(filmDoc);
    const signedModel = extractSignedVideoModel(balance.verified_approvals);

    // P0-1: video model MUST come from a BUILD-signed approval; hand-editing film.json or relying on default_model (H3) never authorizes a video model.
    if (!signedModel) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'MODEL_NOT_APPROVED',
        '本片尚未经 BUILD 签名批准视频模型，手改 film.json.video 或工坊默认值（minimax-h3）均不当作本片批准',
        { requested_model: reqModel, approved_model: null, film_model: filmModel },
      );
    }
    if (filmModel && signedModel !== filmModel) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'MODEL_NOT_APPROVED',
        `film.json.video（${filmModel}）与本片签批的视频模型（${signedModel}）不一致`,
        { requested_model: reqModel, film_model: filmModel, signed_model: signedModel },
      );
    }
    if (reqModel !== signedModel) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'MODEL_NOT_APPROVED',
        `请求的视频模型（${reqModel}）与本片签批写定的模型（${signedModel}）不一致`,
        { requested_model: reqModel, approved_model: signedModel },
      );
    }

    return { balance: summary, approved_model: signedModel };
  }

  // Paid image steps (gen, keyframe, polish, polish_sunburst, upscale, upscale_4k, and supersedes re-orders)
  const label = supersedes ? `${step}（补单）` : step;
  if (balance.approved.images <= 0) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'NO_BUDGET',
      `本片没有已签批的出图预算（步骤 ${label} 需先经 BUILD 签名批准件数）`,
      { step, supersedes: supersedes || null, ...summary },
    );
  }
  if (balance.remaining.images < 1) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'NO_BUDGET',
      `已签批出图件数预算已用完（步骤 ${label}：已批 ${balance.approved.images} 张，已用 ${balance.used.images} 张）`,
      { step, supersedes: supersedes || null, ...summary },
    );
  }

  return { balance: summary };
}
