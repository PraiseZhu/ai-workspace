import { join, resolve } from 'node:path';
import {
  extractFilmApprovedVideoModel,
  listAllApprovalFiles,
  listAllApprovalFilesInDir,
  loadVerificationPublicKey,
  safeLstat,
  verifyApprovalFile,
} from './approvals.mjs';
import { readOrders } from './audit.mjs';
import { readFilm, readShots } from './film.mjs';
import { EXIT_CODES, VsError, resolveVideoApprovalsDir } from './paths.mjs';

export { extractFilmApprovedVideoModel };

const SEC_EPSILON = 1e-9;
export const LOCAL_FREE_RENDER_SERVICES = Object.freeze(['local', 'local-render']);
const LOCAL_CAPABILITY_OR_ROUTE_RE = /^local(?:\.[a-z0-9._-]+)?$/i;
const VIDEO_ROUTE_TOKEN_RE = /(?:^|[._-])video(?:$|[._-])/i;

function isLocalFreeCapabilityOrRoute(value) {
  const clean = String(value ?? '').trim();
  if (!clean) return true;
  return LOCAL_CAPABILITY_OR_ROUTE_RE.test(clean);
}

export function loadShotsMap(filmDir) {
  const map = new Map();
  try {
    const shots = readShots(resolve(filmDir));
    if (Array.isArray(shots)) {
      for (const s of shots) {
        if (s && typeof s.id === 'string' && s.id.trim()) {
          map.set(s.id.trim(), s);
        }
      }
    }
  } catch {
    // shots.json absent or unreadable: fail-closed (no shot qualifies as mode C)
  }
  return map;
}

// Single source of truth for deciding whether an order/record is an exempt local free mode-C render
// vs a paid image/video order. Used identically by order gating and budget usage accounting.
export function classifyOrderBilling(orderSpec, { shotsById = null } = {}) {
  const step = String(orderSpec?.step || '').trim();
  if (!step) {
    return { paid: false, kind: 'unknown', reasons: [] };
  }
  if (step === 'video') {
    return { paid: true, kind: 'video', reasons: ['step=video'] };
  }
  if (step !== 'render') {
    return { paid: true, kind: 'image', reasons: [`step=${step}`] };
  }

  // step === 'render': exempt ONLY when truly local, zero-cost, non-superseding, non-video, on a mode-C shot.
  const service = String(orderSpec?.service ?? '').trim().toLowerCase();
  const capability = String(orderSpec?.capability ?? '').trim();
  const route = String(orderSpec?.routeDeclared ?? orderSpec?.route_declared ?? '').trim();
  const videoModel = String(orderSpec?.videoModel ?? orderSpec?.video_model ?? '').trim();
  const supersedes = String(orderSpec?.supersedes ?? '').trim();
  const shot = String(orderSpec?.shot ?? '').trim();
  const credits = Number(orderSpec?.credits ?? orderSpec?.cost ?? 0);
  const hasVideoFlags = Boolean(
    orderSpec?.withAudio ||
      orderSpec?.editVideo ||
      orderSpec?.lipSync ||
      orderSpec?.extendVideo ||
      orderSpec?.audioInput,
  );

  const reasons = [];
  if (!LOCAL_FREE_RENDER_SERVICES.includes(service)) {
    reasons.push(`service=${service || '(未指定)'}`);
  }
  if (!isLocalFreeCapabilityOrRoute(capability)) {
    reasons.push(`capability=${capability}`);
  }
  if (!isLocalFreeCapabilityOrRoute(route)) {
    reasons.push(`route=${route}`);
  }
  if (videoModel) {
    reasons.push(`video_model=${videoModel}`);
  }
  if (supersedes) {
    reasons.push(`supersedes=${supersedes}`);
  }
  if (Number.isFinite(credits) && credits > 0) {
    reasons.push(`credits=${credits}`);
  }
  if (hasVideoFlags) {
    reasons.push('video_flags');
  }

  const shotObj = shotsById && shot ? shotsById.get(shot) : null;
  const shotMode = shotObj ? String(shotObj.mode || '').trim().toUpperCase() : '';
  if (shotMode !== 'C') {
    reasons.push(`shot_mode=${shotMode || 'unknown'}`);
  }

  if (reasons.length === 0) {
    return { paid: false, kind: 'local_render', reasons: [] };
  }

  const isVideoLike =
    Boolean(videoModel) ||
    hasVideoFlags ||
    VIDEO_ROUTE_TOKEN_RE.test(capability) ||
    VIDEO_ROUTE_TOKEN_RE.test(route);

  return {
    paid: true,
    kind: isVideoLike ? 'video' : 'image',
    reasons,
  };
}

export function isPaidStep(stepOrOrder, opts = {}) {
  if (stepOrOrder && typeof stepOrOrder === 'object') {
    return classifyOrderBilling(stepOrOrder, opts).paid;
  }
  const clean = String(stepOrOrder || '').trim();
  return Boolean(clean) && clean !== 'render';
}

export function isVideoStep(step) {
  return String(step || '').trim() === 'video';
}

// Reconcile approvals authoritatively from the replica directory <video_approvals>/<codename>/.
// Any version present in the replica that is missing on the film side, tampered, or fails verification
// produces a reconciliation error and blocks paid ordering (no silent fallback to older approvals).
export function collectVerifiedApprovals(filmDir, { env = process.env, configPath, pubPath } = {}) {
  const dir = resolve(filmDir);
  const verified = [];
  const rejected = [];
  const reconciliationErrors = [];

  try {
    loadVerificationPublicKey({ env, pubPath });
  } catch (err) {
    rejected.push({
      gate: null,
      file: null,
      reason: err instanceof VsError ? err.details?.reason || err.ruleCode : 'INTERNAL_ERROR',
      message: err instanceof Error ? err.message : String(err),
    });
    return { verified, rejected, reconciliation_errors: reconciliationErrors };
  }

  const film = readFilm(dir);
  const codename = String(film.codename ?? '').trim();

  let replicaRoot;
  try {
    replicaRoot = resolveVideoApprovalsDir({ env, configPath });
  } catch (err) {
    rejected.push({
      gate: null,
      file: null,
      reason: 'REPLICA_MISMATCH',
      message: err instanceof Error ? err.message : String(err),
    });
    return { verified, rejected, reconciliation_errors: reconciliationErrors };
  }

  const replicaRootStat = safeLstat(replicaRoot);
  if (!replicaRootStat) {
    // Replica root does not exist yet: no approvals have been signed.
    for (const item of listAllApprovalFiles(dir)) {
      rejected.push({
        gate: item.gate,
        file: item.name,
        reason: 'REPLICA_MISMATCH',
        message: `批准副本根目录不存在：${item.name}`,
      });
    }
    return { verified, rejected, reconciliation_errors: reconciliationErrors };
  }
  if (replicaRootStat.isSymbolicLink() || !replicaRootStat.isDirectory()) {
    const errRec = {
      gate: null,
      file: null,
      reason: 'REPLICA_MISMATCH',
      message: '批准副本根目录不允许为符号链接或非目录',
    };
    rejected.push(errRec);
    reconciliationErrors.push(errRec);
    return { verified, rejected, reconciliation_errors: reconciliationErrors };
  }

  const replicaFilmDir = join(replicaRoot, codename);
  const replicaFilmStat = safeLstat(replicaFilmDir);
  if (!replicaFilmStat) {
    // No signed approvals exist for this film yet; record any unverified film files as rejected (not rollback).
    for (const item of listAllApprovalFiles(dir)) {
      rejected.push({
        gate: item.gate,
        file: item.name,
        reason: 'REPLICA_MISMATCH',
        message: `批准副本目录缺少片子目录：${codename}/${item.name}`,
      });
    }
    return { verified, rejected, reconciliation_errors: reconciliationErrors };
  }
  if (replicaFilmStat.isSymbolicLink() || !replicaFilmStat.isDirectory()) {
    const errRec = {
      gate: null,
      file: `${codename}/`,
      reason: 'REPLICA_MISMATCH',
      message: `批准副本片子目录不允许为符号链接或非目录：${codename}/`,
    };
    rejected.push(errRec);
    reconciliationErrors.push(errRec);
    return { verified, rejected, reconciliation_errors: reconciliationErrors };
  }

  const replicaItems = listAllApprovalFilesInDir(replicaFilmDir, { includeLoose: true });
  const maxVersionByGate = new Map();
  const seenReplicaKey = new Map();
  const replicaNames = new Set();

  for (const item of replicaItems) {
    replicaNames.add(item.name);
    if (item.version > (maxVersionByGate.get(item.gate) || 0)) {
      maxVersionByGate.set(item.gate, item.version);
    }
    const key = `${item.gate}#${item.version}`;
    if (seenReplicaKey.has(key)) {
      const dupErr = {
        gate: item.gate,
        file: item.name,
        reason: 'APPROVAL_MISMATCH',
        message: `批准副本目录存在重复版本文件：${seenReplicaKey.get(key)} 与 ${item.name}`,
      };
      rejected.push(dupErr);
      reconciliationErrors.push(dupErr);
    } else {
      seenReplicaKey.set(key, item.name);
    }
  }

  const seenVerifiedKeys = new Set();

  for (const item of replicaItems) {
    if (!item.strict || item.isSymlink || item.version <= 0) {
      const badErr = {
        gate: item.gate,
        file: item.name,
        reason: item.isSymlink ? 'REPLICA_MISMATCH' : 'APPROVAL_MISMATCH',
        message: `批准副本文件非法（符号链接或文件名不符合 <gate>-v<version>.json）：${codename}/${item.name}`,
      };
      rejected.push(badErr);
      reconciliationErrors.push(badErr);
      continue;
    }

    const filmApprovalPath = join(dir, 'approvals', item.name);
    const isLatestForGate = item.version === maxVersionByGate.get(item.gate);

    // Step 1: Verify presence on film side, link isolation, byte-equality with replica, and Ed25519 signature.
    let baseRes;
    try {
      baseRes = verifyApprovalFile(dir, filmApprovalPath, {
        gate: item.gate,
        env,
        configPath,
        pubPath,
        checkScope: false,
        allowOlderVersion: true,
        allowNonPass: true,
        checkCoveredFiles: false,
      });
    } catch (err) {
      const rec = {
        gate: item.gate,
        file: item.name,
        reason: err instanceof VsError ? err.details?.reason || err.ruleCode : 'INTERNAL_ERROR',
        message: err instanceof Error ? err.message : String(err),
      };
      rejected.push(rec);
      reconciliationErrors.push(rec);
      continue;
    }

    // Intact signed 'change' decision contributes no budget/model and is not a rollback/tamper.
    if (baseRes.decision !== 'pass') {
      rejected.push({
        gate: item.gate,
        file: item.name,
        reason: 'DECISION_NOT_PASS',
        message: `批准决定为 ${String(baseRes.decision)}，未放行`,
      });
      continue;
    }

    // Budget approvals accumulate across versions; other gates use only their latest version.
    const isActive = item.gate === 'budget' || isLatestForGate;
    if (!isActive) {
      continue;
    }

    // Step 2: Active pass approvals must also pass covered file / preview pack fingerprint verification.
    let fullRes;
    try {
      fullRes = verifyApprovalFile(dir, filmApprovalPath, {
        gate: item.gate,
        env,
        configPath,
        pubPath,
        checkScope: false,
        allowOlderVersion: true,
        allowNonPass: false,
        checkCoveredFiles: true,
      });
    } catch (err) {
      const rec = {
        gate: item.gate,
        file: item.name,
        reason: err instanceof VsError ? err.details?.reason || err.ruleCode : 'INTERNAL_ERROR',
        message: err instanceof Error ? err.message : String(err),
      };
      rejected.push(rec);
      reconciliationErrors.push(rec);
      continue;
    }

    const dedupeKey = `${fullRes.gate}#${fullRes.version}`;
    if (!seenVerifiedKeys.has(dedupeKey)) {
      seenVerifiedKeys.add(dedupeKey);
      verified.push(fullRes);
    }
  }

  // Record any stray film-side approval files absent from replica as rejected (never trusted).
  for (const item of listAllApprovalFiles(dir)) {
    if (!replicaNames.has(item.name)) {
      rejected.push({
        gate: item.gate,
        file: item.name,
        reason: 'REPLICA_MISMATCH',
        message: `批准副本目录缺少对应副本：${codename}/${item.name}`,
      });
    }
  }

  return { verified, rejected, reconciliation_errors: reconciliationErrors };
}

export function computeBudgetUsage(orders, { shotsById = null } = {}) {
  const failedIds = new Set(orders.filter((o) => o.type === 'fail').map((o) => o.order_id));
  const collectedIds = new Set(
    orders.filter((o) => o.type === 'collect' || o.source === 'collect').map((o) => o.order_id),
  );

  let images = 0;
  let videos = 0;
  let videoSec = 0;

  for (const rec of orders) {
    // PR #301 render records have type === 'render', source === 'render', credits === 0; never counted here.
    if (rec.type !== 'order') continue;
    // Explicitly failed orders that were never collected do not hold budget.
    if (failedIds.has(rec.order_id) && !collectedIds.has(rec.order_id)) continue;

    const billing = classifyOrderBilling(rec, { shotsById });
    if (!billing.paid) continue;

    if (billing.kind === 'video') {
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

export function sumApprovedBudget(verifiedApprovals) {
  const approved = { images: 0, videos: 0, video_sec: 0 };
  const seenKeys = new Set();
  for (const item of verifiedApprovals) {
    const gateKey = String(item?.gate || item?.payload?.gate || '').trim().toLowerCase();
    const verKey = Number(item?.version ?? item?.payload?.version);
    if (!gateKey || !Number.isSafeInteger(verKey) || verKey <= 0) continue;
    const dedupeKey = `${gateKey}#${verKey}`;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);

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
  return approved;
}

export function computeBudgetBalance(filmDir, { env = process.env, configPath, pubPath } = {}) {
  const dir = resolve(filmDir);
  const orders = readOrders(dir);
  const shotsById = loadShotsMap(dir);
  const { verified, rejected, reconciliation_errors } = collectVerifiedApprovals(dir, {
    env,
    configPath,
    pubPath,
  });

  const approved =
    reconciliation_errors.length > 0
      ? { images: 0, videos: 0, video_sec: 0 }
      : sumApprovedBudget(verified);

  const used = computeBudgetUsage(orders, { shotsById });
  const remaining = {
    images: approved.images - used.images,
    videos: approved.videos - used.videos,
    video_sec: Number((approved.video_sec - used.video_sec).toFixed(6)),
  };

  return {
    approved,
    used,
    remaining,
    verified_approvals: reconciliation_errors.length > 0 ? [] : verified,
    rejected_approvals: rejected,
    reconciliation_errors,
  };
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
  {
    film = null,
    shot = null,
    step,
    service = 'mivo',
    capability = null,
    routeDeclared = null,
    videoModel = null,
    durationSec = null,
    supersedes = null,
    withAudio = false,
    editVideo = false,
    lipSync = false,
    extendVideo = false,
    audioInput = false,
  } = {},
  { env = process.env, configPath, pubPath } = {},
) {
  const dir = resolve(filmDir);
  const shotsById = loadShotsMap(dir);
  const billing = classifyOrderBilling(
    {
      shot,
      step,
      service,
      capability,
      routeDeclared,
      videoModel,
      supersedes,
      withAudio,
      editVideo,
      lipSync,
      extendVideo,
      audioInput,
    },
    { shotsById },
  );

  if (!billing.paid) {
    return { skipped: true, billing };
  }

  const filmDoc = film || readFilm(dir);
  const balance = computeBudgetBalance(dir, { env, configPath, pubPath });
  const summary = {
    approved: balance.approved,
    used: balance.used,
    remaining: balance.remaining,
  };

  if (balance.reconciliation_errors.length > 0) {
    const first = balance.reconciliation_errors[0];
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'REPLICA_MISMATCH',
      `批准副本对账失败（${first.file || 'approvals'}：${first.reason}），禁止回滚或使用异常批准下单：${first.message}`,
      {
        step,
        reconciliation_errors: balance.reconciliation_errors,
        ...summary,
      },
    );
  }

  if (billing.kind === 'video') {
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

    if (step === 'render') {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'INVALID_RENDER_ORDER',
        `--step render 仅允许本地免费做法 C 渲染（不满足：${billing.reasons.join('、')}），视频付费单必须使用 --step video`,
        { step, reasons: billing.reasons, ...summary },
      );
    }

    return { balance: summary, approved_model: signedModel, billing };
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

  if (step === 'render') {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'INVALID_RENDER_ORDER',
      `--step render 仅允许本地免费做法 C 渲染（不满足：${billing.reasons.join('、')}），付费单请改用对应付费步骤`,
      { step, reasons: billing.reasons, ...summary },
    );
  }

  return { balance: summary, billing };
}
