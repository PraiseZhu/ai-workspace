import { checkActualRefs, quarantineRecord, rejectQuarantinedSource } from './quarantine.mjs';
import { sceneSourceSha256 } from './render-record.mjs';
import { crc32 } from 'node:zlib';
import { decodePng, isPngBuffer, resolveLikenessObservationPass } from './qc-vision.mjs';
import { frameReference, hasLastReference, resolveFrameEndpoint } from './qc-program.mjs';
import { checkStanding, mjWebEditVersion, STANDING_CATEGORIES } from './standing.mjs';
import { remoteAction, requireLocalLedger } from './remote-orders.mjs';
import { probeMedia as inspectClip } from './frames.mjs';
import { lstatSync, writeFileSync, appendFileSync, realpathSync, statSync, mkdirSync, rmdirSync, existsSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  VALID_LINEAGE_SOURCES,
  appendOrderRecord,
  buildLineageIndex,
  collectOrderOwnedShas,
  collectShotOwnedOrderBySha,
  loadSpliceLineage,
  normalizeDeriveRecord,
  normalizeSpliceRecord,
  readOrders,
  readOrderHistory, effectiveOrders, rejectVoidedImage,
  traceLineage,
} from './audit.mjs';
import { verifyGate, hasProduction, assertScopeCovered, SUPPORTED_APPROVAL_VIDEO_MODELS } from './approvals.mjs';
import { assertOrderBudgetAndModel, computeBudgetBalance } from './budget.mjs';
import { buildShotContract, extractBibleRefShas, loadBible } from './contract.mjs';
import {
  canonicalJson, checkEgress, requireMjEgress, checkFilmCopies, checkOrderMapping, requireMapping,
  parseAspectRatio,
  STATIC_STEPS, REMOVED_STEPS, imageReceiptSteps,
  LEGACY_MIGRATION_MARKER,
  readFilm,
  readPauses, recordPause,
  readImageDimensions,
  readJsonFile,
  readShots,
  sha256File,
  toPosixRel,
} from './film.mjs';
import { countPassthroughFrames, runFfmpegCommand } from './frames.mjs';
import { EXIT_CODES, VsError, checkedFile } from './paths.mjs';
import {
  acquireStorageReservation,
  markOrderReservationRecorded,
  releaseStorageReservation,
  withStorageReservationSync,
} from './storage-preflight.mjs';

export { VALID_LINEAGE_SOURCES, appendOrderRecord, readOrders };

export const BASE_VALID_STEPS = Object.freeze([
  ...STATIC_STEPS,
  'video',
  'render',
]);

export { REMOVED_STEPS };

export const SUPPORTED_VIDEO_MODELS = SUPPORTED_APPROVAL_VIDEO_MODELS;

function parseEstimate(raw, flagName) {
  if (raw === undefined || raw === null || raw === '') return 0;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'INVALID_EST', `${flagName} 必须是非负数，收到：${String(raw)}`);
  }
  return num;
}

// 余额查询和 order add 用同一份计算（budget.mjs computeBudgetBalance）：
// 只认 BUILD 签名、验签通过的批准，不读 film.json 里手写的未签名预算。
export function checkBudgetLedger(
  filmDir,
  { ledger = 'mivo', est = 0, estVideos = 0, estVideoSec = 0, shot = null } = {},
  { env = process.env, configPath, pubPath } = {},
) {
  const name = String(ledger || '').trim();
  if (name !== 'mivo') {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'BAD_LEDGER',
      `仅支持 mivo 账本，不支持：${name}`,
    );
  }
  let cleanShot = null;
  if (shot !== undefined && shot !== null) {
    if (typeof shot !== 'string' || !shot.trim()) {
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'INVALID_SHOT', '--shot 必须是非空镜头号');
    }
    cleanShot = shot.trim();
  }
  const estimate = {
    images: parseEstimate(est, '--est'),
    videos: parseEstimate(estVideos, '--est-videos'),
    video_sec: parseEstimate(estVideoSec, '--est-sec'),
  };
  if (Object.values(estimate).some(value => value > 0)) requireRunning(filmDir);
  const balance = computeBudgetBalance(filmDir, { env, configPath, pubPath, shot: cleanShot });
  const summary = {
    ledger: name,
    ...(cleanShot ? { shot: cleanShot } : {}),
    approved: balance.approved,
    used: balance.used,
    remaining: balance.remaining,
    est: estimate,
  };
  if (balance.reconciliation_errors.length > 0) {
    const first =
      balance.reconciliation_errors.find((e) => e.requires_resign && e.gate !== 'scope') ||
      balance.reconciliation_errors.find((e) => e.requires_resign) ||
      balance.reconciliation_errors[0];
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'REPLICA_MISMATCH',
      `批准副本对账失败（${first.file || 'approvals'}：${first.reason}），余额按 0 计：${first.message}`,
      {
        ...summary,
        reconciliation_errors: balance.reconciliation_errors,
        ...(Array.isArray(first.changed_shots) ? { changed_shots: first.changed_shots } : {}),
        ...(first.requires_resign ? { requires_resign: true } : {}),
      },
    );
  }
  if (balance.unlimited) return { ok: true, unlimited: true, ...summary };
  const over = [];
  if (estimate.images > balance.remaining.images) over.push(`图 ${estimate.images} 张 > 剩 ${balance.remaining.images} 张`);
  if (estimate.videos > balance.remaining.videos) over.push(`视频 ${estimate.videos} 段 > 剩 ${balance.remaining.videos} 段`);
  if (estimate.video_sec > balance.remaining.video_sec + 1e-9) {
    over.push(`视频 ${estimate.video_sec} 秒 > 剩 ${balance.remaining.video_sec} 秒`);
  }
  if (over.length > 0) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'OVER_BUDGET',
      `预计用量超出已签批余额：${over.join('；')}`,
      summary,
    );
  }
  return { ok: true, ...summary };
}

function resolveFileOrSha(filmDir, value) {
  const raw = String(value ?? '').trim();
  if (!raw) return { sha256: null, filePath: null };
  if (/^[0-9a-f]{64}$/i.test(raw)) {
    return { sha256: raw.toLowerCase(), filePath: null };
  }
  const abs = isAbsolute(raw)
    ? resolve(raw)
    : existsSync(resolve(filmDir, raw))
      ? resolve(filmDir, raw)
      : resolve(raw);
  if (!existsSync(abs)) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'FILE_NOT_FOUND', `找不到输入文件：${raw}`);
  }
  return { sha256: sha256File(abs), filePath: abs };
}

function findLatestKeyframeQcReport(filmDir, shotId, inputSha) {
  const shotQcDir = join(resolve(filmDir), 'qc', shotId);
  if (!existsSync(shotQcDir)) return null;
  const attempts = readdirSync(shotQcDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && /^v\d+$/.test(d.name))
    .map((d) => ({ name: d.name, num: Number(d.name.slice(1)) }))
    .sort((a, b) => b.num - a.num);

  const normalizedSha = String(inputSha ?? '').trim().toLowerCase();
  for (const att of attempts) {
    const reportPath = join(shotQcDir, att.name, 'report.json');
    if (!existsSync(reportPath)) continue;
    let data;
    try {
      data = JSON.parse(readFileSync(reportPath, 'utf8'));
    } catch {
      continue;
    }
    if (!data || data.kind !== 'keyframe') continue;
    if (
      normalizedSha &&
      Array.isArray(data.inputs) &&
      data.inputs.some((item) => String(item?.sha256 || '').toLowerCase() === normalizedSha)
    ) {
      return { attempt: att.num, path: reportPath, data };
    }
  }
  return null;
}

function checkOrderReference(dir, contract, report, endpoint) {
  const ref = report?.reference;
  if (!ref && endpoint === 'first') return;
  let current;
  try {
    current = frameReference(dir, contract, endpoint);
  } catch (error) {
    if (error?.ruleCode === 'QUARANTINED_IMAGE') throw error;
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'REFERENCE_CHANGED', '验片参考图无法核验');
  }
  if (ref?.endpoint !== endpoint || ref.source !== current.source || ref.source_sha256 !== current.sha256) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'REFERENCE_CHANGED', '验片参考图与当前契约不一致');
  }
}

function checkOrderSlot(dir, orders, shotId, file, sha256, endpoint) {
  const qc = findLatestKeyframeQcReport(dir, shotId, sha256);
  resolveFrameEndpoint({
    orders, shotId, inputs:[{ file, sha256 }], endpoint, ordering:true,
    reuseCheck: { dir, qc },
  });
  if (qc?.data.endpoint && qc.data.endpoint !== endpoint) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'ENDPOINT_MISMATCH', '验片报告与视频输入槽位不一致');
  }
  return qc;
}

function parseInputSize(sizeStr) {
  if (!sizeStr) return null;
  const [w, h] = String(sizeStr).split(/[x×]/i).map(Number);
  if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
    return { width: w, height: h };
  }
  return null;
}

function parsePositiveNumber(raw, flagName, code) {
  let num;
  if (typeof raw === 'number') {
    num = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) {
      throw new VsError(EXIT_CODES.RULE_REJECTED, code, `${flagName} 必须是正数，收到空值`);
    }
    num = Number(trimmed);
  } else {
    throw new VsError(EXIT_CODES.RULE_REJECTED, code, `${flagName} 必须是正数，收到：${String(raw)}`);
  }
  if (!Number.isFinite(num) || num <= 0) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, code, `${flagName} 必须是正数，收到：${String(raw)}`);
  }
  return num;
}

function parsePositiveInteger(raw, flagName, code) {
  const num = parsePositiveNumber(raw, flagName, code);
  if (!Number.isSafeInteger(num)) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, code, `${flagName} 必须是正整数，收到：${String(raw)}`);
  }
  return num;
}

function checkModelLimits(videoModel, { withAudio, durationSec, editVideo, lipSync, extendVideo, audioInput }) {
  const model = String(videoModel || '').trim().toLowerCase();
  if (!SUPPORTED_VIDEO_MODELS.includes(model)) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'MODEL_LIMIT',
      `不支持的视频模型：${videoModel}（仅支持 ${SUPPORTED_VIDEO_MODELS.join('、')}）`,
      { video_model: videoModel },
    );
  }
  if (lipSync || extendVideo || audioInput) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'MODEL_LIMIT',
      `${videoModel} 不支持对口型、往后续写或拿声音当输入`,
      { video_model: videoModel },
    );
  }
  if (model === 'kling-4.5-preview') {
    const reasons = [];
    if (!Number.isInteger(durationSec) || durationSec < 3 || durationSec > 45) {
      reasons.push('时长须为 3 至 45 的整数秒');
    }
    if (withAudio) reasons.push('不能指定音轨');
    if (editVideo) reasons.push('不能编辑已有视频');
    if (reasons.length) {
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'MODEL_LIMIT',
        `Kling 4.5 Preview：${reasons.join('、')}`, { video_model: videoModel, reasons });
    }
  }
  if (model === 'minimax-h3') {
    const reasons = [];
    if (withAudio) reasons.push('带声音');
    if (Number.isFinite(Number(durationSec)) && Number(durationSec) > 15) {
      reasons.push(`时长超过 15 秒（请求 ${durationSec} 秒）`);
    }
    if (editVideo) reasons.push('在已有视频上改');
    if (reasons.length > 0) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'MODEL_LIMIT',
        `MiniMax H3 不支持：${reasons.join('、')}，请改用 seedance-2.5`,
        { video_model: videoModel, reasons },
      );
    }
  }
}

function requireRunning(dir) {
  const { current } = readPauses(dir);
  if (current) throw new VsError(EXIT_CODES.RULE_REJECTED, 'FILM_PAUSED',
    '用户已叫停，记录人 ' + current.by + '，时间 ' + current.at + '，恢复前不能下单或升档');
}

function mjOrderChannel(params) {
  const channels = [params.capability, params.routeDeclared]
    .map(value => String(value || '').trim().toLowerCase())
    .filter(value => value.startsWith('mj-web-'));
  const channel = channels[0] || 'mj-web';
  if (channels.some(value => value !== channel))
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'MJ_CHANNEL_MISMATCH', '网页通道与声明路由不一致');
  const version = mjWebEditVersion(channel);
  if (!version) return { channel };
  const table = new URL('../../config/mj-web-edit-engines.json', import.meta.url);
  const engine = JSON.parse(readFileSync(table, 'utf8')).engines[version];
  if (!engine)
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'UNKNOWN_MJ_EDIT_ENGINE', '网页编辑入口尚未登记实际模型');
  return { channel, engine };
}

function mivoOrderChannel(params) {
  const raw = [params.capability, params.routeDeclared]
    .map(value => String(value || '').trim().toLowerCase())
    .filter(Boolean);
  const channels = raw.filter(value => value.startsWith('mivo-'));
  if (!channels.length) return { channel: 'mivo' };
  const channel = channels[0];
  if (raw.some(value => value !== channel))
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'MIVO_CHANNEL_MISMATCH', 'Mivo 通道与声明路由不一致');
  return { channel };
}

function assertExternalOrderStanding(dir, { channel, step, dedupeKey, opts }) {
  const standing = checkStanding(dir, {
    env: opts.env,
    configPath: opts.configPath,
    pubPath: opts.pubPath,
    channel,
    requestKey: dedupeKey,
  });
  if (standing.ok) return;

  let hasStandingLedger = false;
  try {
    hasStandingLedger = Boolean(lstatSync(join(dir, 'standing', 'ledger.jsonl'), { throwIfNoEntry: false }));
  } catch {
    hasStandingLedger = true;
  }
  const isVideo = step === 'video';
  const issues = standing.issues.filter((issue) => {
    // 预算由 assertOrderBudgetAndModel 统一把关，去重与 --supersedes 由 orders.mjs 下方原逻辑把关，
    // 不让开拍前 v*/receipts.jsonl 的无 request_key 回执（UNKNOWN_RECEIPT_STATE）误拦新单。
    if (issue.category === STANDING_CATEGORIES.OVER_BUDGET) return false;
    if (issue.category === STANDING_CATEGORIES.UNKNOWN_ORDER) return false;
    if (issue.code === 'MISSING_STANDING_RECORD' && !hasStandingLedger) {
      return false;
    }
    if (issue.category === STANDING_CATEGORIES.NEW_PLATFORM) {
      if (isVideo) return false;
      if (issue.code === 'MISSING_KIT' && !hasStandingLedger) return false;
    }
    return true;
  });
  if (issues.length === 0) return;

  const kitNotAllowed = issues.find((issue) => issue.code === 'CHANNEL_NOT_IN_KIT');
  if (kitNotAllowed) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'CHANNEL_NOT_IN_KIT', kitNotAllowed.message);
  }
  const kitError = issues.find((issue) => issue.category === STANDING_CATEGORIES.NEW_PLATFORM);
  if (kitError) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, kitError.code || 'INVALID_KIT', kitError.message);
  }
  const revoked = issues.find((issue) => issue.category === STANDING_CATEGORIES.REVOKED);
  if (revoked) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, revoked.code || 'STANDING_REVOKED', revoked.message);
  }
  const standingBasis = issues.find((issue) => issue.category === STANDING_CATEGORIES.MISSING_BASIS);
  if (standingBasis) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, standingBasis.code || 'INVALID_STANDING', standingBasis.message);
  }
  const first = issues[0];
  throw new VsError(EXIT_CODES.RULE_REJECTED, first.code || 'EGRESS_DENIED', first.message);
}

export function validateOrderGate(filmDir, params, opts = {}) {
  const dir = resolve(filmDir);
  const film = readFilm(dir);
  const orders = readOrders(dir);

  const step = String(params.step || '').trim();
  const service = String(params.service || 'mivo').trim().toLowerCase();
  const mj = service === 'mj-web';
  const { channel, engine } = mj
    ? mjOrderChannel(params)
    : service === 'mivo'
      ? mivoOrderChannel(params)
      : { channel: service };
  if (!mj && !['mivo', 'local', 'local-render'].includes(service))
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'EGRESS_DENIED', '禁止向新服务下单');
  if (params.slot !== undefined && (typeof params.slot !== 'string' || !/^[a-z0-9_-]+$/.test(params.slot)))
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'INVALID_SLOT', '槽位仅支持小写字母、数字、短横线和下划线');
  const rawRefs = Array.isArray(params.refs) ? params.refs.filter(Boolean) : [];
  if (orders.some(r => r.voided_files?.length || r.quarantine || r.type === 'quarantine')) {
    for (const value of [...rawRefs, params.inputFile, params.inputSha, params.lastFile]) {
      if (value) rejectVoidedImage(orders, resolveFileOrSha(dir, value).sha256);
    }
  }
  if (mj) {
    if (!STATIC_STEPS.includes(step) || params.videoModel != null || params.withAudio ||
        params.editVideo || params.lipSync || params.extendVideo || params.audioInput || params.lastFile)
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'EGRESS_DENIED', 'mj-web 仅允许静态图，视频请走 Mivo');
    if (params.inputSha && !params.inputFile)
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'EGRESS_DENIED', 'mj-web 输入须提供片内路径');
    const assets = params.inputFile ? [...rawRefs, params.inputFile] : rawRefs;
    if (!assets.length) requireMjEgress(dir, film, opts);
    for (const asset of assets) {
      if (typeof asset !== 'string' || asset !== asset.trim() || /^[a-f0-9]{64}$/i.test(asset))
        throw new VsError(EXIT_CODES.RULE_REJECTED, 'EGRESS_DENIED', 'mj-web 素材须提供片内路径');
      checkEgress(dir, { asset, service, env: opts.env, configPath: opts.configPath, pubPath: opts.pubPath });
    }
  }
  requireRunning(dir);
  requireLocalLedger(film, orders);
  const modern = hasProduction(dir, opts);
  if (step === 'video' && (modern || params.segment || params.resolution)) {
    if (String(params.resolution ?? '480p').toLowerCase() !== '480p')
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'DRAFT_ONLY', '草稿只允许 480P');
  }
  if (!step) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_STEP', 'order add 需要提供 --step');
  }
  if (REMOVED_STEPS.includes(step)) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'INVALID_STEP',
      `终版已移除步骤 ${step}`,
      { step },
    );
  }
  const allowedSteps = new Set([
    ...BASE_VALID_STEPS,
    ...(Array.isArray(film.required_chain) ? film.required_chain : []),
  ]);
  if (!allowedSteps.has(step)) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'INVALID_STEP', `不支持的步骤：${step}`, { step });
  }

  // SC3: maker-model is always required; video-model is required for video step.
  if (typeof params.makerModel !== 'string' || !params.makerModel.trim()) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'MISSING_MAKER_MODEL',
      'order add 必须提供 --maker-model（读回的实际制作模型）',
    );
  }
  if (step === 'video' && (typeof params.videoModel !== 'string' || !params.videoModel.trim())) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'MISSING_VIDEO_MODEL',
      '视频单（--step video）必须提供 --video-model',
    );
  }

  const version =
    params.version !== undefined && params.version !== null
      ? parsePositiveInteger(params.version, '--version', 'INVALID_VERSION')
      : 1;
  const expectMin =
    params.expectMin !== undefined && params.expectMin !== null
      ? parsePositiveNumber(params.expectMin, '--expect-min', 'INVALID_EXPECT_MIN')
      : 10;
  let effectiveDurationSec =
    params.durationSec !== undefined && params.durationSec !== null
      ? parsePositiveNumber(params.durationSec, '--duration', 'INVALID_DURATION')
      : null;

  if ((step === 'video' || Boolean(params.videoModel)) && effectiveDurationSec === null) {
    try {
      const shots = readShots(dir);
      const shotObj = shots.find((s) => s && s.id === params.shot);
      if (shotObj && Number.isFinite(Number(shotObj.duration_sec))) {
        effectiveDurationSec = Number(shotObj.duration_sec);
      }
    } catch {
      // shots.json optional if absent; explicit --duration still applies
    }
  }

  // Signed budget balance (NO_BUDGET) and approved video model (MODEL_NOT_APPROVED) gate (issue #284)
  const budgetGate = assertOrderBudgetAndModel(
    dir,
    {
      film,
      shot: params.shot,
      step,
      service: String(params.service || 'mivo').trim().toLowerCase(),
      capability: params.capability ? String(params.capability).trim() : null,
      routeDeclared: String(params.routeDeclared || params.capability || '').trim() || null,
      videoModel: params.videoModel,
      durationSec: effectiveDurationSec,
      supersedes: params.supersedes,
      withAudio: Boolean(params.withAudio),
      editVideo: Boolean(params.editVideo),
      lipSync: Boolean(params.lipSync),
      extendVideo: Boolean(params.extendVideo),
      audioInput: Boolean(params.audioInput),
    },
    {
      env: opts.env,
      configPath: opts.configPath,
      pubPath: opts.pubPath,
    },
  );

  // Reference image checks (REF_LIMIT & REF_NOT_IN_BIBLE)
  if (rawRefs.length > 4) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'REF_LIMIT',
      `每单参考图不能超过 4 张，当前提供 ${rawRefs.length} 张`,
      { count: rawRefs.length, limit: 4 },
    );
  }
  const refShas = [];
  if (rawRefs.length > 0) {
    const loadedBible = loadBible(dir, film, {
      biblePath: params.biblePath,
      env: opts.env,
      configPath: opts.configPath,
      requireBible: true,
    });
    const allowedShas = extractBibleRefShas(loadedBible.data);
    for (const ref of rawRefs) {
      const { sha256 } = resolveFileOrSha(dir, ref);
      if (!sha256 || !allowedShas.has(sha256)) {
        throw new VsError(
          EXIT_CODES.RULE_REJECTED,
          'REF_NOT_IN_BIBLE',
          `参考图不在设定卡 bible.json 登记白名单中：${ref}（sha256=${sha256}）`,
          { ref, sha256 },
        );
      }
      refShas.push(sha256);
    }
  }

  // Resolve input file/sha if provided
  let inputSha = null;
  let inputFilePath = null;
  if (params.inputFile) {
    const resolved = resolveFileOrSha(dir, params.inputFile);
    inputSha = resolved.sha256;
    inputFilePath = resolved.filePath;
  }
  if (params.inputSha) {
    const clean = String(params.inputSha).trim().toLowerCase();
    if (inputSha && inputSha !== clean) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'INPUT_SHA_MISMATCH',
        `--input 文件指纹（${inputSha}）与 --input-sha（${clean}）不一致`,
      );
    }
    inputSha = clean;
  }

  let lastEvidence;
  // Video step input gates (SC2)
  if (step === 'video') {
    // 1. Model capability limits
    checkModelLimits(params.videoModel, {
      withAudio: Boolean(params.withAudio),
      durationSec: effectiveDurationSec,
      editVideo: Boolean(params.editVideo),
      lipSync: Boolean(params.lipSync),
      extendVideo: Boolean(params.extendVideo),
      audioInput: Boolean(params.audioInput),
    });

    // 2. Lineage check (NO_LINEAGE)
    if (!inputSha) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'NO_LINEAGE',
        '视频单必须提供可追溯来路的输入图（--input 或 --input-sha）',
      );
    }
    const latestQc = checkOrderSlot(dir, orders, params.shot, params.inputFile, inputSha, 'first');
    const lineage = traceLineage(orders, inputSha);
    if (!lineage.found) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'NO_LINEAGE',
        `输入图在 orders.jsonl 中查不到合法来路：${inputSha}`,
        { input_sha: inputSha },
      );
    }

    // 3. Required post-processing chain (CHAIN_INCOMPLETE)
    const requiredChain = Array.isArray(film.required_chain) ? film.required_chain : [];
    const missingSteps = requiredChain.filter((reqStep) => !lineage.steps.includes(reqStep));
    if (missingSteps.length > 0) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'CHAIN_INCOMPLETE',
        `输入图来路（${lineage.chain_display}）缺少必做步骤：${missingSteps.join('、')}`,
        { missing_steps: missingSteps, actual_steps: lineage.steps },
      );
    }

    // 4. Aspect ratio check (ASPECT_MISMATCH, tolerance 1%)
    const lineageIndex = buildLineageIndex(orders);
    const lineageNode = lineageIndex.get(inputSha);
    const sizeFromFlag = parseInputSize(params.inputSize);
    let dims = sizeFromFlag;
    if (!dims) {
      let imgPath = inputFilePath;
      if (!imgPath && lineageNode?.path) {
        const candidate = isAbsolute(lineageNode.path)
          ? lineageNode.path
          : resolve(dir, lineageNode.path);
        if (existsSync(candidate)) imgPath = candidate;
      }
      if (!imgPath) {
        throw new VsError(
          EXIT_CODES.RULE_REJECTED,
          'ASPECT_MISMATCH',
          '无法定位输入图文件以核对画幅（请提供 --input 或确认已收取文件存在）',
        );
      }
      dims = readImageDimensions(imgPath);
    }
    const actualRatio = dims.width / dims.height;
    const targetRatio = parseAspectRatio(film.aspect, film.resolution);
    const relDiff = Math.abs(actualRatio - targetRatio) / targetRatio;
    if (relDiff > 0.01) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'ASPECT_MISMATCH',
        `关键帧画幅（${dims.width}x${dims.height}，比值 ${actualRatio.toFixed(4)}）与片子画幅（${film.aspect}，比值 ${targetRatio.toFixed(4)}）相差 ${(relDiff * 100).toFixed(2)}%，超过 1%`,
        { width: dims.width, height: dims.height, actual_ratio: actualRatio, target_ratio: targetRatio },
      );
    }

    // 5. Latest QC must be pass (INPUT_NOT_PASSED), or only likeness needs_human with a valid director observation;
    // candidate-stage face_closeup pass still requires final double-QC first.
    if (!latestQc || latestQc.data?.final_review_required === true) {
      const reason =
        latestQc?.data?.final_review_required === true
          ? `镜头 ${params.shot} 输入图只有候选版单路验片（只过 video-qc），须按 --stage final --force 补齐双人复核后再下视频单`
          : `镜头 ${params.shot} 输入图最新验片结论不是 pass（当前：${latestQc?.data?.result ?? '无验片记录'}）`;
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'INPUT_NOT_PASSED', reason, {
        shot: params.shot,
        latest_result: latestQc?.data?.result ?? null,
        ...(latestQc?.data?.final_review_required === true ? { final_review_required: true } : {}),
      });
    }
    if (latestQc.data?.result !== 'pass') {
      const obsPass = resolveLikenessObservationPass(dir, {
        film,
        reportPath: latestQc.path,
        report: latestQc.data,
        inputSha,
      });
      if (!obsPass.ok) {
        throw new VsError(
          EXIT_CODES.RULE_REJECTED,
          'INPUT_NOT_PASSED',
          `镜头 ${params.shot} 输入图最新验片结论不是 pass（当前：${latestQc.data?.result ?? '无验片记录'}；${obsPass.reason}）`,
          {
            shot: params.shot,
            latest_result: latestQc.data?.result ?? null,
            observation_rejected: obsPass.reason,
          },
        );
      }
    }

    // 6. Contract sha256 must match current contract (CONTRACT_CHANGED)
    const currentContract = buildShotContract(dir, params.shot, {
      biblePath: params.biblePath,
      env: opts.env,
      configPath: opts.configPath,
    });
    if (latestQc.data.contract_sha256 !== currentContract.contract_sha256) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'CONTRACT_CHANGED',
        `输入图验片时的契约指纹（${latestQc.data.contract_sha256}）与当前契约（${currentContract.contract_sha256}）不一致，须重新验片`,
        {
          qc_contract_sha256: latestQc.data.contract_sha256,
          current_contract_sha256: currentContract.contract_sha256,
        },
      );
    }
    checkOrderReference(dir, currentContract, latestQc.data, 'first');
    if (currentContract.frames === 'first_last') {
      lastEvidence = lastFrameEvidence(dir, params, lineageIndex) ?? { last_reason_missing: true };
      if (params.lastFile) {
        const sha = lastEvidence.last_sha;
        const tailQc = checkOrderSlot(dir, orders, params.shot, params.lastFile, sha, 'last');
        const tail = tailQc?.data;
        if (hasLastReference(currentContract)) {
          if (!sha || !lastEvidence.last_lineage) {
            throw new VsError(EXIT_CODES.RULE_REJECTED, 'NO_LINEAGE', '尾帧不可读或缺少合法来路');
          }
          if (sha === inputSha || (tail && tail.endpoint !== 'last')) {
            throw new VsError(EXIT_CODES.RULE_REJECTED, 'ENDPOINT_MISMATCH', '尾帧须有独立的尾端验片记录');
          }
          if (!tail || tail.final_review_required) {
            throw new VsError(EXIT_CODES.RULE_REJECTED, 'INPUT_NOT_PASSED', '尾帧最新验片未通过');
          }
          if (tail.result !== 'pass') {
            const tailObs = resolveLikenessObservationPass(dir, {
              film,
              reportPath: tailQc.path,
              report: tail,
              inputSha: sha,
            });
            if (!tailObs.ok) {
              throw new VsError(EXIT_CODES.RULE_REJECTED, 'INPUT_NOT_PASSED', `尾帧最新验片未通过（${tailObs.reason}）`);
            }
          }
          if (tail.contract_sha256 !== currentContract.contract_sha256) {
            throw new VsError(EXIT_CODES.RULE_REJECTED, 'CONTRACT_CHANGED', '尾帧契约发生变化');
          }
          checkOrderReference(dir, currentContract, tail, 'last');
        }
      }
    }
  }

  // Dedupe check (when not superseding a timed-out order)
  const baseKey = `${params.shot}|${version}|${step}|${inputSha || ''}`;
  const dedupeKey = params.slot ? `${baseKey}|${params.slot}` : baseKey;
  const replaced = String(params.supersedes ?? '').trim();
  if (mj) {
    const standing = checkStanding(dir, { env: opts.env, configPath: opts.configPath, pubPath: opts.pubPath,
      channel, requestKey: dedupeKey });
    if (!standing.ok) {
      const unknown = standing.issues.find(issue => issue.category === STANDING_CATEGORIES.UNKNOWN_ORDER);
      throw new VsError(EXIT_CODES.RULE_REJECTED, unknown ? 'CHECK_ORDER_FIRST' : 'EGRESS_DENIED',
        (unknown || standing.issues[0]).message);
    }
  } else if (budgetGate.billing.paid) {
    assertExternalOrderStanding(dir, { channel, step, dedupeKey, opts });
  }
  assertRepairStrategy(orders, params);
  if (modern && replaced) {
    const original = orders.find(o => o.type === 'order' && o.order_id === replaced);
    if (!original || original.shot !== params.shot || original.step !== step ||
        orders.some(o => o.type === 'order' && o.supersedes === replaced))
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'INVALID_SUPERSEDES', '原单不存在、镜头或步骤不符，或原单已有补单');
    const collected = orders.some(o => o.order_id === replaced && (o.type === 'collect' || o.source === 'collect'));
    if (collected && !params.defect?.trim())
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'MISSING_DEFECT', '已收取的订单返修须注明缺陷');
  }
  if (!replaced || mj) {
    const collectedIds = new Set(
      orders.filter((o) => o.type === 'collect' || o.source === 'collect').map((o) => o.order_id),
    );
    const failedIds = new Set(orders.filter((o) => o.type === 'fail').map((o) => o.order_id));
    const sameKeyOrders = orders.filter((o) => o.type === 'order' && o.dedupe_key === dedupeKey);
    for (const prev of sameKeyOrders) {
      if (collectedIds.has(prev.order_id)) {
        throw new VsError(
          EXIT_CODES.RULE_REJECTED,
          'DUPLICATE_ORDER',
          `重复下单：同去重键 ${dedupeKey} 已有已收取订单 ${prev.order_id}`,
          { dedupe_key: dedupeKey, existing_order_id: prev.order_id },
        );
      }
      if (!failedIds.has(prev.order_id)) {
        throw new VsError(
          EXIT_CODES.RULE_REJECTED,
          'CHECK_ORDER_FIRST',
          `同去重键 ${dedupeKey} 仍有状态未知的在途订单 ${prev.order_id}，请先查单勿重发`,
          { dedupe_key: dedupeKey, pending_order_id: prev.order_id },
        );
      }
    }
  }

  // P2-2: enforce unique order_id in append-only orders.jsonl
  if (params.orderId) {
    const cleanOrderId = String(params.orderId).trim();
    if (orders.some((o) => o.type === 'order' && o.order_id === cleanOrderId)) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'DUPLICATE_ORDER_ID',
        `订单号已存在，禁止复用单号：${cleanOrderId}`,
        { order_id: cleanOrderId },
      );
    }
  }

  // 范围门：当前范围指纹（镜头、时长、做法、画幅、预算、外传白名单）必须被有效批准覆盖（最新的带范围的批准覆盖；
  // 签后改了 shots.json 又没重签就不许下单（SCOPE_MISMATCH）。
  const scopeCoverage = assertScopeCovered(dir, { env: opts.env, configPath: opts.configPath, pubPath: opts.pubPath, shot: params.shot });

  return {
    draft: step === 'video' && Boolean(modern || params.segment || params.resolution),
    inputSha,
    refShas,
    dedupeKey,
    version,
    durationSec: effectiveDurationSec,
    expectMin,
    ...(engine && { engine }),
    scopeCoveredBy: scopeCoverage.by,
    ...(lastEvidence && { lastEvidence }),
  };
}

export function withOrderLock(dir, fn) {
  const lock = join(dir, '.video-order-lock');
  const host = createHash('sha256').update(hostname()).digest('hex').slice(0, 16);
  const unknown = '无法确认订单锁的持有者，请稍后重试。若仍被锁定，请核对所有下单进程和在途订单后人工解除锁';
  const changed = '订单锁已变化，请核对订单后重试';
  try {
    mkdirSync(lock);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    let entries;
    try { entries = readdirSync(lock); } catch { requireOrder(false, changed); }
    const owner = entries.length === 1 && /^([a-f0-9]{16})-([1-9]\d*)-(\d{13})-[a-f0-9]{24}$/.exec(entries[0]);
    requireOrder(owner && owner[1] === host, unknown);
    const pid = Number(owner[2]);
    let dead = false;
    try { process.kill(pid, 0); } catch (e) {
      requireOrder(e.code === 'ESRCH', unknown);
      dead = true;
    }
    const seconds = Math.max(0, Math.floor((Date.now() - Number(owner[3])) / 1000));
    requireOrder(dead, `另一条下单命令正在运行（进程号 ${pid}，已持锁 ${seconds} 秒），请稍后重试`);
    // 只有成功移除本次观察到的唯一标记者才能回收外层目录，避免删掉接班者的锁。
    try {
      rmdirSync(join(lock, entries[0]));
      rmdirSync(lock);
      mkdirSync(lock);
    } catch { requireOrder(false, changed); }
  }
  const marker = join(lock, `${host}-${process.pid}-${Date.now()}-${randomBytes(12).toString('hex')}`);
  try {
    mkdirSync(marker);
    try { return fn(); } finally { rmdirSync(marker); }
  } finally { rmdirSync(lock); }
}

function remoteLocked(dir, action, params, now = Date.now()) {
  if (!['collect','reply'].includes(action)) requireRunning(dir);
  if (Object.keys(params).some(key => !['orderId','remote'].includes(key)))
    throw new VsError(2, 'INVALID_ORDER', '云端订单禁止本地文件和参数覆盖');
  const film = readFilm(dir);
  const rows = readOrders(dir);
  checkOrderMapping(film.codename, rows);
  return remoteAction(film.remote, rows, action, params.orderId, params.remote, now, row => {
    checkOrderMapping(film.codename, [...rows,row]);
    appendOrderRecord(dir, film.codename ? {...row,codename:film.codename} : row);
  });
}

function lastFrameEvidence(dir, { lastFile, lastSkipReason }, index) {
  if (typeof lastFile === 'string' && lastFile.trim()) {
    const path = lastFile.trim();
    const local = resolve(dir, path);
    let sha;
    try {
      const file = existsSync(local) ? local : resolve(path);
      if (statSync(file).isFile()) sha = sha256File(file);
    } catch {
      // 尾图不可读时没有指纹，仍可按原因记账。
    }
    if (sha) return { last_sha: sha, last_lineage: index.has(sha) };
  }
  if (typeof lastSkipReason === 'string' && lastSkipReason.trim()) {
    return { last: null, last_skipped_reason: lastSkipReason };
  }
}

export const UNKNOWN_ACCEPTANCE_MS = 2 * 60 * 60 * 1000;
const STARTED_PROGRESS_STATES = new Set(['running', 'started', 'generating', 'done']);

function normalizePlatformOrderId(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function isStartedProgressRow(row) {
  const state = typeof row?.state === 'string' ? row.state.trim().toLowerCase() : '';
  const pct = Number(row?.progress);
  return STARTED_PROGRESS_STATES.has(state) || (Number.isFinite(pct) && pct > 0);
}

function activeElapsedMs(createdMs, nowMs, intervals = [], currentPause = null) {
  let elapsed = nowMs - createdMs;
  for (const [start, end] of intervals) {
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    elapsed -= Math.max(0, Math.min(nowMs, end) - Math.max(createdMs, start));
  }
  if (currentPause) {
    const pauseStart = Date.parse(currentPause.at);
    if (Number.isFinite(pauseStart) && nowMs > pauseStart) {
      elapsed -= Math.max(0, nowMs - Math.max(createdMs, pauseStart));
    }
  }
  return elapsed;
}

function resolveOrderNowMs(now) {
  if (now === undefined || now === null) return Date.now();
  if (typeof now === 'number' && Number.isFinite(now)) return now;
  if (now instanceof Date && Number.isFinite(now.getTime())) return now.getTime();
  if (typeof now === 'string' && now.trim()) {
    const ms = Date.parse(now);
    if (Number.isFinite(ms)) return ms;
  }
  throw new VsError(EXIT_CODES.ERROR, 'INVALID_TIME', `无效的时间参数：${String(now)}`);
}

function resolveOrderReadState(row, { end, platformOrderId, started, nowMs, pauseIntervals, currentPause }) {
  if (end) return end.type === 'fail' ? 'failed' : 'collected';
  if (!platformOrderId && !started && row.step !== 'render') {
    const createdMs = typeof row.created_at === 'string' && row.created_at.trim()
      ? Date.parse(row.created_at)
      : NaN;
    if (
      Number.isFinite(createdMs) &&
      activeElapsedMs(createdMs, nowMs, pauseIntervals, currentPause) >= UNKNOWN_ACCEPTANCE_MS
    ) {
      return 'unknown_acceptance';
    }
  }
  return 'pending';
}

export function listOrders(filmDir, { orderId, shot, service, pending, now } = {}) {
  const rows = readOrders(filmDir);
  const nowMs = resolveOrderNowMs(now);
  const { current: currentPause, intervals: pauseIntervals } = readPauses(filmDir);
  const filterService = String(service ?? '').trim().toLowerCase();
  const receipts = new Map();
  const progressPlatformIds = new Map();
  const startedOrderIds = new Set();
  for (const row of rows) {
    // 与去重和预算一致，收取凭据优先于失败记录。
    if (row.type === 'collect' || row.source === 'collect' ||
        (row.type === 'fail' && !receipts.has(row.order_id))) {
      receipts.set(row.order_id, row);
    } else if (row.type === 'progress' && row.order_id) {
      const pid = normalizePlatformOrderId(row.platform_order_id);
      if (pid && !progressPlatformIds.has(row.order_id)) {
        progressPlatformIds.set(row.order_id, pid);
      }
      if (isStartedProgressRow(row)) {
        startedOrderIds.add(row.order_id);
      }
    }
  }
  const orders = [];
  for (const row of rows) {
    if (row.type !== 'order' || (orderId && row.order_id !== orderId) ||
        (shot && row.shot !== shot)) continue;
    const rowService = String(row.service || 'mivo').trim().toLowerCase();
    if (filterService && rowService !== filterService) continue;
    const end = receipts.get(row.order_id);
    if (pending && end) continue;
    const platformOrderId =
      normalizePlatformOrderId(end?.platform_order_id) ??
      normalizePlatformOrderId(row.platform_order_id) ??
      progressPlatformIds.get(row.order_id) ??
      null;
    const state = resolveOrderReadState(row, {
      end,
      platformOrderId,
      started: startedOrderIds.has(row.order_id),
      nowMs,
      pauseIntervals,
      currentPause,
    });
    orders.push({
      order_id: row.order_id, state,
      service: rowService, shot: row.shot, version: row.version, step: row.step,
      slot: row.slot ?? null, dedupe_key: row.dedupe_key ?? null,
      platform_order_id: platformOrderId, files: end?.files ?? [],
      created_at: row.created_at ?? null, collected_at: end?.collected_at ?? null, failed_at: end?.failed_at ?? null,
    });
  }
  return { ok: true, orders };
}

export function addOrder(filmDir, params, opts = {}) {
  if (Object.hasOwn(params, 'remote'))
    return withOrderLock(filmDir, () => remoteLocked(filmDir, 'add', params, opts.now));
  return withOrderLock(filmDir, () => addLocked(filmDir, params, opts));
}

function canonicalOrderDir(filmDir) {
  const abs = resolve(filmDir);
  try {
    if (existsSync(abs)) return realpathSync(abs);
  } catch {
    // 退回规范化绝对路径
  }
  return abs;
}

function orderStorageTaskKey(filmDir, orderId) {
  return `order:${canonicalOrderDir(filmDir)}:${String(orderId).trim()}`;
}

function addLocked(filmDir, params, opts) {
  const dir = resolve(filmDir);
  if (typeof params.orderId !== 'string' || !params.orderId.trim()) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_ORDER_ID', 'order add 需要提供 --order');
  }
  if (typeof params.shot !== 'string' || !params.shot.trim()) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_SHOT', 'order add 需要提供 --shot');
  }

  const gate = validateOrderGate(dir, params, opts);
  const film = readFilm(dir);
  const [resW, resH] = String(film.resolution || '1920x1080').split(/[x×]/i).map(Number);

  const orderId = String(params.orderId).trim();
  const storageEnv = opts.env || opts.storage?.env || process.env;
  const orderTaskKey = orderStorageTaskKey(dir, orderId);
  const orderOwnerToken = `ord-${randomBytes(6).toString('hex')}`;
  const acquired = acquireStorageReservation(dir, {
    ...(opts.storage || {}),
    env: storageEnv,
    filmDir: dir,
    filmCodename: film.codename || '',
    taskKey: orderTaskKey,
    operation: 'order_add',
    lifecycle: 'order_pending',
    ledgerRecorded: false,
    orderId,
    ownerToken: orderOwnerToken,
    estimateContext: {
      step: String(params.step || '').trim(),
      width: Number.isFinite(resW) && resW > 0 ? resW : 1920,
      height: Number.isFinite(resH) && resH > 0 ? resH : 1080,
      fps: Number(film.fps) || 24,
      durationSec: Number(gate.durationSec || film.duration_sec || 5),
    },
  });
  let appended = false;
  try {
    const record = {
      type: 'order',
      ...(film.codename ? {codename:film.codename} : {}),
      order_id: orderId,
      service: String(params.service || 'mivo').trim().toLowerCase(),
      capability: params.capability ? String(params.capability).trim() : null,
      ...(gate.engine && { engine: gate.engine }),
      route_declared: String(params.routeDeclared || params.capability || '').trim() || null,
      shot: String(params.shot).trim(),
      ...(gate.draft ? { phase:'draft', resolution:'480p', segment:String(params.segment || params.shot).trim() } : {}),
      version: gate.version,
      step: String(params.step).trim(),
      input_sha: gate.inputSha,
      ...gate.lastEvidence,
      ref_shas: gate.refShas,
      maker_model: String(params.makerModel).trim(),
      video_model: params.videoModel ? String(params.videoModel).trim() : null,
      duration_sec: gate.durationSec,
      expect_min: gate.expectMin,
      owner: params.owner ? String(params.owner).trim() : '',
      dedupe_key: gate.dedupeKey,
      ...(params.slot ? { slot: params.slot } : {}),
      ...(params.defect ? { defect: params.defect.trim(), method: params.method?.trim() || params.step.trim() } : {}),
      supersedes: params.supersedes ? String(params.supersedes).trim() : null,
      created_at: new Date().toISOString(),
    };

    appendOrderRecord(dir, record);
    appended = true;
    markOrderReservationRecorded(orderTaskKey, {
      env: storageEnv,
      ownerToken: orderOwnerToken,
      reservationId: acquired.reservation.reservation_id,
    });
    return {
      ok: true, order: record,
      ...(record.last_reason_missing && { warnings: ['LAST_FRAME_REASON_MISSING'] }),
    };
  } catch (err) {
    if (!appended) {
      try {
        releaseStorageReservation(orderTaskKey, {
          env: storageEnv,
          reason: 'completed',
          ownerToken: orderOwnerToken,
          reservationId: acquired.reservation.reservation_id,
        });
      } catch {
        // 保留原始业务错误
      }
    }
    throw err;
  }
}

export function matchesResolutionTier(video, resolution) {
  const { width, height } = video ?? {};
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return false;
  const short = Math.min(width, height);
  if (Math.max(width, height) / short > 3) return false;
  const target = Number(/^([1-9]\d*)p$/i.exec(resolution)?.[1]);
  if (!Number.isSafeInteger(target)) return false;

  // 平台适配首帧画幅时可能保持总像素，方形和超宽画幅的短边会偏离标称值。
  const stdPixels = target * target * 16 / 9;
  return Math.abs(short - target) / target <= 0.05 ||
    Math.abs(width * height - stdPixels) / stdPixels <= 0.05;
}

export function collectOrder(filmDir, params, opts = {}) {
  if (Object.hasOwn(params, 'remote'))
    return withOrderLock(filmDir, () => remoteLocked(filmDir, 'collect', params, opts.now));
  return withOrderLock(filmDir, () => collectOrderLocked(filmDir, params, opts));
}

function requireCorrection(ok, message) {
  if (!ok) throw new VsError(EXIT_CODES.RULE_REJECTED, 'INVALID_CORRECTION', message);
}

// 验片解码器还原像素。收图还要核对每个区块的长度、校验和及文件尾。
function decodeStill(file) {
  const bytes = readFileSync(file);
  if (isPngBuffer(bytes)) {
    let offset = 8;
    let ended = false;
    while (offset + 12 <= bytes.length) {
      const size = bytes.readUInt32BE(offset);
      const type = bytes.toString('ascii', offset + 4, offset + 8);
      const end = offset + 8 + size;
      if (end + 4 > bytes.length || crc32(bytes.subarray(offset + 4, end)) !== bytes.readUInt32BE(end)) {
        throw new Error('PNG 区块截断或校验失败');
      }
      if (offset === 8 && (type !== 'IHDR' || size !== 13 || !bytes.readUInt32BE(16) || !bytes.readUInt32BE(20))) {
        throw new Error('PNG 文件头无效');
      }
      offset = end + 4;
      if (type === 'IEND') {
        ended = size === 0 && offset === bytes.length;
        break;
      }
    }
    if (!ended) throw new Error('PNG 缺少完整结束块');
    try {
      decodePng(bytes);
      return;
    } catch (error) {
      if (error.ruleCode !== 'UNSUPPORTED_PNG') throw error;
    }
  }
  // 按内容探测。HEIF 和视频共用容器，只有静图品牌可走 mov 解复用器。
  const formats = ['gif', 'png_pipe', 'apng', 'jpeg_pipe', 'webp_pipe', 'bmp_pipe', 'tiff_pipe'];
  if (/^ftyp(heic|heix|mif1|avif)$/.test(bytes.toString('latin1', 4, 12))) formats.push('mov');
  // 同一扩展名的 JPEG 会随探测结果落到 image2 或 jpeg_pipe。只解当前单张。
  const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8;
  if (jpeg && (bytes.at(-2) !== 0xff || bytes.at(-1) !== 0xd9)) {
    throw new Error('JPEG 缺少结束标记');
  }
  const tiff = ['49492a00', '4d4d002a'].includes(bytes.toString('hex', 0, 4));
  runFfmpegCommand('ffmpeg', ['-nostdin', '-v', 'error', '-xerror', '-abort_on', 'empty_output',
    '-format_whitelist', formats.join(','), ...(jpeg ? ['-f', 'jpeg_pipe'] : []),
    // TIFF 的方向、分辨率单位等可选元数据不影响像素解码。
    ...(tiff ? [] : ['-err_detect', 'explode']), '-i', file, '-map', '0:v:0', '-f', 'null', '-']);
}

function verifyImages(dir, entries) {
  const errors = [];
  for (const { path, sha256 } of entries) {
    try {
      const file = resolve(dir, path);
      if (!path || !statSync(file).isFile()) throw new Error('需要本地图片');
      decodeStill(file);
      if (sha256File(file) !== sha256) throw new Error('文件指纹与回执不符');
    } catch (error) {
      errors.push(path + '：' + error.message);
    }
  }
  if (errors.length) throw new VsError(EXIT_CODES.RULE_REJECTED, 'IMAGE_DECODE_FAILED',
    '静图解码或指纹校验失败：' + errors.join('；'));
}

function correctionFile(dir, value) {
  try {
    const path = checkedFile(dir, isAbsolute(value) ? relative(dir, value) : value);
    return { path: toPosixRel(dir, path), sha256: sha256File(path) };
  } catch {
    requireCorrection(false, '需要片内未链接的普通文件：' + value);
  }
}

export function recollectOrder(filmDir, params) {
  const dir = resolve(filmDir);
  const run = () => {
    const history = readOrderHistory(dir);
    const orders = effectiveOrders(history);
    const film = readFilm(dir);
    const { orderId, platformId, reason, dryRun } = params;
    const same = orders.filter(r => r.order_id === orderId);
    const orig = same.find(r => r.type === 'order');
    const current = same.find(r => r.type === 'collect');
    requireCorrection(orderId && orig && current?.files?.length && imageReceiptSteps(dir).has(orig.step) &&
      same.filter(r => r.type === 'order' || r.type === 'collect').length === 2, '需要唯一的静图原单和收取记录');
    requireCorrection(platformId && platformId === current.platform_order_id &&
      (!orig.platform_order_id || orig.platform_order_id === platformId) &&
      ['shot','version','slot','step'].every(k => current[k] === orig[k]), '平台任务、镜头、版本或槽位与原单不一致');
    requireLocalLedger(film, orders);
    requireCorrection(reason?.trim() && params.files?.length === current.files.length, '需要更正原因且张数须与原收取一致');
    const files = params.files.map(f => correctionFile(dir, f));
    const evidence = params.evidence === undefined ? undefined : correctionFile(dir, params.evidence);
    const previous = history.findLast(r => r.type === 'collect_correction' && r.order_id === orderId);
    if (previous && canonicalJson(previous.files) === canonicalJson(files) &&
        previous.reason === reason.trim() && previous.evidence?.sha256 === evidence?.sha256) {
      return { ok:true, already_corrected:true, dry_run:!!dryRun, record:previous };
    }
    const used = new Set(history.flatMap(r => r.files ?? [r]).map(f => f.path && resolve(dir, f.path)));
    const replaced = new Set([...(current.voided_files ?? []), ...current.files].map(f => f.sha256));
    for (const file of files) {
      const path = resolve(dir, file.path);
      requireCorrection(!used.has(path) && !replaced.has(file.sha256), '路径已用或指纹与旧图相同：' + file.path);
      used.add(path);
    }
    verifyImages(dir, files);
    const record = {
      type:'collect_correction', order_id:orderId, platform_order_id:platformId,
      ...(film.codename ? {codename:film.codename} : {}),
      shot:orig.shot, version:orig.version, step:orig.step, ...(orig.slot ? {slot:orig.slot} : {}),
      replaced_files:current.files, files, reason:reason.trim(), evidence, corrected_at:new Date().toISOString(),
    };
    if (!dryRun) appendOrderRecord(dir, record);
    return { ok:true, already_corrected:false, dry_run:!!dryRun, record };
  };
  return params.dryRun ? run() : withOrderLock(dir, run);
}

export function quarantineOrder(dir, flags, env = process.env) {
  return withOrderLock(dir, () => {
    const film = readFilm(dir);
    const rows = readOrders(dir);
    requireLocalLedger(film, rows);
    const record = quarantineRecord(dir, film, rows, flags, env);
    if (record) appendOrderRecord(dir, record);
    return { ok: true, already_quarantined: !record, record };
  });
}

function collectOrderLocked(filmDir, params, opts = {}) {
  const dir = resolve(filmDir);
  const orderId = String(params.orderId ?? '').trim();
  if (!orderId) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_ORDER_ID', 'order collect 需要提供 --order');
  }

  const orders = readOrders(dir);
  const filmObj = existsSync(join(dir, 'film.json')) ? readFilm(dir) : {};
  requireLocalLedger(filmObj, orders);
  const orig = orders.find((o) => o.type === 'order' && o.order_id === orderId);
  if (!orig) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'ORDER_NOT_FOUND', `找不到订单：${orderId}`);
  }

  const referenceCheck = checkActualRefs(dir, orig, params.actualRefs);
  let receipt = null;
  if (params.receiptPath) {
    receipt = readJsonFile(resolve(params.receiptPath), '回执文件');
  }

  const platformId = [
    params.platformId, receipt?.platform_order_id, receipt?.platform_message_id,
    receipt?.messageId, receipt?.message_id, receipt?.task_id, receipt?.taskId,
  ].find(value => typeof value === 'string' && value.trim())?.trim();

  requireMapping((!receipt?.codename || receipt.codename === filmObj.codename) &&
    (!receipt?.order_id || receipt.order_id === orderId) &&
    (!filmObj.codename || !params.platformId || !String(receipt?.platform_order_id ?? '').trim() ||
      params.platformId.trim() === String(receipt.platform_order_id).trim()) &&
    (!filmObj.codename || !platformId || !orders.some(row => row.platform_order_id === platformId && row.order_id !== orderId)));
  // Idempotent: if already collected, return existing record without appending.
  const existingCollect = orders.find(
    (o) => (o.type === 'collect' || o.source === 'collect') && o.order_id === orderId,
  );
  if (existingCollect) {
    requireMapping(!filmObj.codename || !platformId || !existingCollect.platform_order_id || existingCollect.platform_order_id === platformId);
    return { ok: true, already_collected: true, record: existingCollect };
  }

  return withStorageReservationSync(
    dir,
    {
      ...(opts.storage || {}),
      env: opts.env || opts.storage?.env || process.env,
      filmDir: dir,
      filmCodename: filmObj.codename || '',
      taskKey: orderStorageTaskKey(dir, orderId),
      operation: 'order_collect',
      orderId,
      allowOrderReuse: true,
      keepOnErrorIfOrderHandover: true,
      estimateContext: { width: 1920, height: 1080, fps: Number(filmObj.fps) || 24, durationSec: Number(orig.duration_sec) || 5 },
    },
    () => {
      const rawFiles =
        Array.isArray(params.files) && params.files.length > 0
          ? params.files
          : Array.isArray(receipt?.files)
            ? receipt.files
            : [];
      if (rawFiles.length === 0) {
        throw new VsError(EXIT_CODES.ERROR, 'MISSING_FILES', 'order collect 需要提供 --files 或回执中的 files');
      }

      const fileEntries = rawFiles.map((item) => {
        if (typeof item === 'object' && item !== null && item.sha256) {
          const pathVal = item.path ? toPosixRel(dir, item.path) : '';
          return { path: pathVal, sha256: String(item.sha256).toLowerCase() };
        }
        const rawPath = typeof item === 'string' ? item : item?.path;
        const abs = isAbsolute(rawPath)
          ? resolve(rawPath)
          : existsSync(resolve(dir, rawPath))
            ? resolve(dir, rawPath)
            : resolve(rawPath);
        if (!existsSync(abs)) {
          throw new VsError(EXIT_CODES.CHECK_FAILED, 'FILE_NOT_FOUND', `找不到收取产物文件：${rawPath}`);
        }
        return {
          path: toPosixRel(dir, abs),
          sha256: sha256File(abs),
        };
      });

      const staticStep = imageReceiptSteps(dir).has(orig.step);
      verifyImages(dir, fileEntries.filter(f => staticStep || /\.(png|jpe?g|webp|gif|bmp|tiff?|avif|heic)$/i.test(f.path)));

      // 视频单：逐个解码交回的片段，登记实出帧数与时长（预算按「请求与实出取大」记，见 budget.mjs）。
      // 解码不了就不登记回执，不回退成按请求时长记。
      const actual = orig.step === 'video' ? measureVideoFiles(dir, fileEntries) : null;

      const routeDeclared = orig.route_declared || orig.capability || null;
      const routeActual =
        String(
          params.routeActual ||
            receipt?.route ||
            receipt?.channel ||
            receipt?.capability ||
            '',
        ).trim() || null;

      const costRaw = params.cost ?? receipt?.cost ?? receipt?.credits;
      const credits =
        costRaw !== undefined && costRaw !== null && costRaw !== '' && Number.isFinite(Number(costRaw))
          ? Number(costRaw)
          : 'UNKNOWN';

      const record = {
        type: 'collect',
        source: 'collect',
        service: orig.service || 'mivo',
        ...(orig.slot ? { slot: orig.slot } : {}),
        ...(filmObj.codename ? {codename:filmObj.codename} : {}),
        order_id: orderId,
        ...(platformId ? { platform_order_id: platformId } : {}),
        shot: orig.shot,
        version: orig.version,
        step: orig.step,
        input_sha: orig.input_sha ?? null,
        ...(orig.step === 'video' && orig.last_reason_missing === true
          ? lastFrameEvidence(dir, params, buildLineageIndex(orders))
          : undefined),
        files: fileEntries,
        ...referenceCheck,
        route_declared: routeDeclared,
        route_actual: routeActual,
        credits,
        ...(actual
          ? {
              actual_frames: actual.frames,
              actual_duration_sec: actual.duration_sec,
              actual_files: actual.files,
            }
          : {}),
        collected_at: new Date().toISOString(),
      };

      if (orig.phase) {
        requireOrder(fileEntries.length === 1, '每单只收一个片段');
        const path = resolve(dir, fileEntries[0].path);
        requireOrder(sha256File(path) === fileEntries[0].sha256, '片段已变更');
        const video = inspectClip(path).video;
        requireOrder(matchesResolutionTier(video, orig.resolution), '实际分辨率不符');
        if (orig.phase === 'upgrade') {
          let source = orders.find(r => r.type === 'collect' && r.order_id === orig.draft_id);
          if (orig.legacy && source && !(source.actual_duration_sec > 0 && source.actual_frames > 0 && source.actual_files?.[0]?.fps > 0)) {
            const file = source.files?.[0];
            requireOrder(source.files?.length === 1 && sha256File(legacyFile(dir, file.path, '草稿回执文件')) === file.sha256,
              '缺少唯一的草稿回执文件或指纹不符');
            const measured = measureVideoFiles(dir, source.files);
            source = {...source, actual_frames:measured.frames, actual_duration_sec:measured.duration_sec, actual_files:measured.files};
          }
          const fps = actual?.files?.[0]?.fps;
          requireOrder(source && Number.isFinite(fps) && fps > 0, '缺少草稿回执或升档实测帧率');
          const sameRate = source.actual_files?.[0]?.fps === fps && Number.isSafeInteger(source.actual_frames);
          // 两份回执时长各自四舍五入到万分之一秒，跨帧率时差值误差最多为一个末位。
          const withinFrame = sameRate
            ? Math.abs(actual.frames - source.actual_frames) <= 1
            : Number.isFinite(source.actual_duration_sec) && source.actual_duration_sec > 0 &&
              Math.abs(actual.duration_sec - source.actual_duration_sec) <= 1 / fps + 1e-4;
          requireOrder(withinFrame, '升档时长偏差超过一帧');
        }
      }

      // SC4: write route_drift: true ONLY when actual channel differs from declared channel.
      if (routeDeclared && routeActual && routeActual !== routeDeclared) {
        record.route_drift = true;
      }

      appendOrderRecord(dir, record);
      return { ok: true, already_collected: false, record };
    },
  );
}

export function failOrder(filmDir, params, opts = {}) {
  return withOrderLock(filmDir, () => failOrderLocked(filmDir, params, opts));
}

function failOrderLocked(filmDir, { orderId, reason }, opts = {}) {
  const dir = resolve(filmDir);
  const id = String(orderId ?? '').trim();
  if (!id) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_ORDER_ID', 'order fail 需要提供 --order');
  }
  const orders = readOrders(dir);
  requireLocalLedger(existsSync(join(dir, 'film.json')) ? readFilm(dir) : {}, orders);
  const orig = orders.find((o) => o.type === 'order' && o.order_id === id);
  if (!orig) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'ORDER_NOT_FOUND', `找不到订单：${id}`);
  }
  const record = {
    type: 'fail',
    order_id: id,
    shot: orig.shot,
    version: orig.version,
    step: orig.step,
    reason: String(reason || 'external failure').trim(),
    failed_at: new Date().toISOString(),
  };
  appendOrderRecord(dir, record);
  try {
    releaseStorageReservation(orderStorageTaskKey(dir, id), {
      env: opts.env || process.env,
      reason: 'completed',
    });
  } catch {
    // 订单已记为失败，后续 liveness 检查也会识别为 dead
  }
  return { ok: true, record };
}

function roundTo(value, digits) {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

function decodedClipInfo(absPath) {
  const counted = countPassthroughFrames(absPath);
  const fps = Number(counted.probe.video?.fps);
  if (!Number.isFinite(fps) || fps <= 0) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'VIDEO_FPS_UNKNOWN', `读不出片段帧率，无法算实出时长：${absPath}`, {
      file: absPath,
    });
  }
  return {
    frames: counted.frameCount,
    fps,
    duration_sec: roundTo(counted.frameCount / fps, 4),
    audio_tracks: counted.probe.audio_tracks,
  };
}

// 视频单回执的实出时长：逐个解码交回的片段（精确计帧 ÷ 帧率），多个片段相加。
// 任一片段找不到或解码失败都整单报错，不登记回执。
export function measureVideoFiles(filmDir, fileEntries) {
  const dir = resolve(filmDir);
  const files = [];
  let frames = 0;
  let duration = 0;
  for (const entry of fileEntries) {
    const rel = String(entry?.path || '').trim();
    const abs = rel ? (isAbsolute(rel) ? resolve(rel) : resolve(dir, rel)) : null;
    if (!abs || !existsSync(abs)) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'ACTUAL_DURATION_UNREADABLE',
        `视频单回执要解码片段登记实出时长，找不到文件：${rel || `(sha256=${entry?.sha256})`}`,
        { path: rel || null, sha256: entry?.sha256 || null },
      );
    }
    let info;
    try {
      info = decodedClipInfo(abs);
    } catch (error) {
      if (error instanceof VsError && error.ruleCode === 'VIDEO_FPS_UNKNOWN') throw error;
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'ACTUAL_DURATION_UNREADABLE',
        `视频单回执要解码片段登记实出时长，解码失败：${rel}（${error.message}）`,
        { path: rel },
      );
    }
    frames += info.frames;
    duration += info.duration_sec;
    files.push({ path: entry.path, frames: info.frames, fps: roundTo(info.fps, 4), duration_sec: info.duration_sec });
  }
  return { frames, duration_sec: roundTo(duration, 4), files };
}

function parseFrameIndex(raw, flagName) {
  if (raw === undefined || raw === null || raw === '') return null;
  const text = typeof raw === 'number' ? String(raw) : String(raw).trim();
  if (!/^\d+$/.test(text)) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'TRIM_OUT_OF_RANGE', `${flagName} 必须是从 0 起的整数帧号，收到：${String(raw)}`);
  }
  const n = Number(text);
  if (!Number.isSafeInteger(n)) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'TRIM_OUT_OF_RANGE', `${flagName} 超出范围：${String(raw)}`);
  }
  return n;
}

function contractFramesForShot(dir, film, shotId) {
  const shots = readShots(dir);
  const shot = shots.find((s) => s && s.id === shotId);
  const fps = Number(film.fps);
  const dur = Number(shot?.duration_sec);
  if (!shot || !Number.isFinite(fps) || fps <= 0 || !Number.isFinite(dur) || dur <= 0) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'MISSING_CONTRACT_FRAMES',
      `镜头 ${shotId} 缺少契约时长或片子帧率，算不出契约帧数`,
      { shot: shotId },
    );
  }
  // 与 qc-program 的 spec 检查同一算法：契约秒数 × 片子帧率，四舍五入
  return { frames: Math.round(dur * fps), fps, duration_sec: dur };
}

function isInsideDir(parent, child) {
  const rel = relative(parent, child).replace(/\\/g, '/');
  return Boolean(rel) && rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel);
}

// 短镜头裁帧：视频单交回的片段比契约长时，按契约帧数裁出派生片段，记在原视频单下。
// 只收这张视频单回执里登记过、sha256 对得上的片段；裁出帧数必须正好等于契约帧数；
// 原片段只读不动（先写同目录临时文件，自检通过再改名，裁完复核原片段 sha256）。
export function trimOrderClip(filmDir, params = {}, opts = {}) {
  const dir = resolve(filmDir);
  const orderId = String(params.orderId ?? '').trim();
  if (!orderId) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_ORDER_ID', 'order trim 需要提供 --order <视频单号>');
  }
  const film = readFilm(dir);
  const orders = readOrders(dir);
  requireLocalLedger(film, orders);
  const orig = orders.find((o) => o.type === 'order' && o.order_id === orderId);
  if (!orig) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'ORDER_NOT_FOUND', `找不到订单：${orderId}`);
  }
  if (orig.step !== 'video') {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'NOT_VIDEO_ORDER',
      `订单 ${orderId} 不是视频单（step=${orig.step}），裁帧只收视频单交回的片段`,
      { order_id: orderId, step: orig.step },
    );
  }
  const shotParam = params.shot !== undefined && params.shot !== null ? String(params.shot).trim() : '';
  if (shotParam && shotParam !== orig.shot) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'NOT_SHOT_ORDER',
      `视频单 ${orderId} 属于镜头 ${orig.shot}，不是 ${shotParam}`,
      { order_id: orderId, order_shot: orig.shot, shot: shotParam },
    );
  }
  const collect = orders.find((o) => (o.type === 'collect' || o.source === 'collect') && o.order_id === orderId);
  if (!collect || !Array.isArray(collect.files) || collect.files.length === 0) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'NOT_COLLECTED',
      `视频单 ${orderId} 还没有收取回执，先 order collect 再裁帧`,
      { order_id: orderId },
    );
  }

  // 原片段：不传 --file 时只在回执恰好一个片段时取它
  let rawFile = params.file !== undefined && params.file !== null ? String(params.file).trim() : '';
  if (!rawFile) {
    if (collect.files.length !== 1) {
      throw new VsError(
        EXIT_CODES.ERROR,
        'MISSING_FILE',
        `视频单 ${orderId} 回执里有 ${collect.files.length} 个片段，请用 --file 指定要裁的那一个`,
      );
    }
    rawFile = collect.files[0].path;
  }
  const srcAbs = isAbsolute(rawFile)
    ? resolve(rawFile)
    : existsSync(resolve(dir, rawFile))
      ? resolve(dir, rawFile)
      : resolve(rawFile);
  if (!existsSync(srcAbs)) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'FILE_NOT_FOUND', `找不到原片段：${rawFile}`);
  }
  const srcRel = toPosixRel(dir, srcAbs);
  const srcSha = sha256File(srcAbs);
  const bySha = collect.files.find((f) => String(f?.sha256 || '').toLowerCase() === srcSha);
  if (!bySha) {
    const byPath = collect.files.find((f) => f?.path && toPosixRel(dir, resolve(dir, f.path)) === srcRel);
    if (byPath) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'SOURCE_SHA_MISMATCH',
        `原片段 sha256 与视频单 ${orderId} 回执登记的不符（回执 ${byPath.sha256}，现在 ${srcSha}），文件交回后被改过`,
        { order_id: orderId, file: srcRel, receipt_sha256: byPath.sha256, sha256: srcSha },
      );
    }
    const owner = orders.find(
      (o) =>
        VALID_LINEAGE_SOURCES.includes(o.source) &&
        Array.isArray(o.files) &&
        o.files.some((f) => String(f?.sha256 || '').toLowerCase() === srcSha),
    );
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'NOT_ORDER_OUTPUT',
      `片段不是视频单 ${orderId}（镜头 ${orig.shot}）交回的产物：${srcRel}`,
      {
        order_id: orderId,
        file: srcRel,
        sha256: srcSha,
        registered_as: owner ? { source: owner.source, order_id: owner.order_id || null, shot: owner.shot || null } : null,
      },
    );
  }

  const contract = contractFramesForShot(dir, film, orig.shot);
  const src = decodedClipInfo(srcAbs);
  const start = parseFrameIndex(params.start, '--start') ?? 0;
  const endParam = parseFrameIndex(params.end, '--end');
  const end = endParam ?? start + contract.frames - 1;
  if (start > end || end > src.frames - 1) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'TRIM_OUT_OF_RANGE',
      `裁剪区间越界：起点 ${start}、终点 ${end}，原片段只有第 0–${src.frames - 1} 帧`,
      { start_frame: start, end_frame: end, source_frames: src.frames },
    );
  }
  const frames = end - start + 1;
  if (frames !== contract.frames) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'TRIM_FRAME_COUNT',
      `裁出帧数 ${frames} 不等于契约帧数 ${contract.frames}（第 ${start}–${end} 帧）`,
      { start_frame: start, end_frame: end, frames, contract_frames: contract.frames },
    );
  }

  const ext = extname(srcAbs) || '.mp4';
  const defaultName = `${basename(srcAbs, ext)}.trim-f${start}-f${end}.mp4`;
  const outRaw = params.out !== undefined && params.out !== null && String(params.out).trim()
    ? String(params.out).trim()
    : join(dirname(srcAbs), defaultName);
  const outAbs = isAbsolute(outRaw) ? resolve(outRaw) : resolve(dir, outRaw);
  if (!isInsideDir(join(dir, 'shots'), outAbs)) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'TRIM_OUT_PATH',
      `裁出的片段必须放在片子 shots/ 目录下（来路审计只扫这里）：${outRaw}`,
      { out: outRaw },
    );
  }
  if (outAbs === srcAbs) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'OUTPUT_CONFLICTS_INPUT', `输出路径不能是原片段：${srcRel}`);
  }
  const outRel = toPosixRel(dir, outAbs);
  const trimInfo = {
    from_order: orderId,
    source_file: srcRel,
    source_sha256: srcSha,
    source_frames: src.frames,
    start_frame: start,
    end_frame: end,
    frames,
    contract_frames: contract.frames,
    fps: roundTo(src.fps, 4),
  };

  // 同一单、同一原片段、同一区间已裁过且文件还在：直接返回，不重复登记
  const prior = orders.find(
    (o) =>
      o.source === 'trim' &&
      o.order_id === orderId &&
      o.trim?.source_sha256 === srcSha &&
      o.trim?.start_frame === start &&
      o.trim?.end_frame === end &&
      Array.isArray(o.files) &&
      o.files[0]?.path === outRel,
  );
  if (prior && existsSync(outAbs) && sha256File(outAbs) === prior.files[0].sha256) {
    return { ok: true, already_trimmed: true, record: prior };
  }
  const srcBytes = existsSync(srcAbs) ? statSync(srcAbs).size : 0;
  return withStorageReservationSync(
    dirname(outAbs),
    {
      ...(opts.storage || {}),
      env: opts.env || opts.storage?.env || process.env,
      filmDir: dir,
      filmCodename: film.codename || '',
      taskKey: `order_trim:${dir}:${orderId}:${start}-${end}`,
      operation: 'order_trim',
      estimateContext: { width: 1920, height: 1080, fps: Number(film.fps) || 24, inputBytes: srcBytes },
    },
    () => {
      if (existsSync(outAbs)) {
        throw new VsError(
          EXIT_CODES.RULE_REJECTED,
          'OUTPUT_EXISTS',
          `输出文件已存在，裁帧不覆盖任何文件：${outRel}`,
          { out: outRel },
        );
      }

      const token = `${process.pid}-${randomBytes(6).toString('hex')}`;
      const tmpAbs = join(dirname(outAbs), `.${basename(outAbs, extname(outAbs))}.tmp-${token}.mp4`);
      const fps = src.fps;
      const ffArgs = ['-v', 'error', '-xerror', '-y', '-i', srcAbs, '-map', '0:v:0'];
      if (src.audio_tracks > 0) ffArgs.push('-map', '0:a:0');
      ffArgs.push(
        '-vf',
        `trim=start_frame=${start}:end_frame=${end + 1},setpts=PTS-STARTPTS`,
        '-fps_mode',
        'passthrough',
        '-c:v',
        'libx264',
        '-crf',
        '12',
        '-preset',
        'medium',
        '-pix_fmt',
        'yuv420p',
      );
      if (src.audio_tracks > 0) {
        ffArgs.push(
          '-af',
          `atrim=start=${(start / fps).toFixed(6)}:end=${((end + 1) / fps).toFixed(6)},asetpts=PTS-STARTPTS`,
          '-c:a',
          'aac',
          '-b:a',
          '192k',
        );
      }
      ffArgs.push('-movflags', '+faststart', tmpAbs);

      let outSha;
      try {
        runFfmpegCommand('ffmpeg', ffArgs);
        const check = countPassthroughFrames(tmpAbs);
        if (check.frameCount !== contract.frames) {
          throw new VsError(
            EXIT_CODES.CHECK_FAILED,
            'TRIM_VERIFY_FAILED',
            `裁出的片段自检帧数 ${check.frameCount} 不等于契约帧数 ${contract.frames}，已丢弃`,
            { frames: check.frameCount, contract_frames: contract.frames },
          );
        }
        if (sha256File(srcAbs) !== srcSha) {
          throw new VsError(EXIT_CODES.CHECK_FAILED, 'SOURCE_CHANGED', `裁帧过程中原片段被改动：${srcRel}`);
        }
        if (existsSync(outAbs)) {
          throw new VsError(EXIT_CODES.RULE_REJECTED, 'OUTPUT_EXISTS', `输出文件已存在，裁帧不覆盖任何文件：${outRel}`);
        }
        outSha = sha256File(tmpAbs);
        renameSync(tmpAbs, outAbs);
      } catch (error) {
        rmSync(tmpAbs, { force: true });
        throw error;
      }

      const record = {
        type: 'trim',
        source: 'trim',
        order_id: orderId,
        shot: orig.shot,
        version: orig.version,
        step: 'trim',
        input_sha: srcSha,
        trim: trimInfo,
        files: [{ path: outRel, sha256: outSha }],
        credits: 0,
        trimmed_at: new Date().toISOString(),
      };
      appendOrderRecord(dir, record);
      return { ok: true, already_trimmed: false, record };
    },
  );
}

export function assertRepairStrategy(orders, params) {
  const normalize = value => String(value ?? '').trim().toLowerCase();
  if (!normalize(params.defect)) return;
  const prior = orders.filter(o => o.type === 'order' && o.shot === params.shot && normalize(o.defect) === normalize(params.defect));
  if (prior.length >= 2 && prior.slice(-2).every(o => normalize(o.method) === (normalize(params.method) || normalize(params.step)) &&
      normalize(o.video_model || o.maker_model) === normalize(params.videoModel || params.makerModel)))
    throw new VsError(2, 'CHANGE_METHOD', '同一问题已返修两次，请换做法或模型');
}

export function isFilmWidePreview(row) {
  return Boolean(row && row.type === 'preview' && !row.legacy && row.scope === 'film');
}

export function previewCoversSegment(card, seg) {
  const key = String(seg ?? '').trim();
  if (!key || !card || card.type !== 'preview') return false;
  if (isFilmWidePreview(card)) {
    return Array.isArray(card.segments) && card.segments.some(s => String(s?.segment ?? '').trim() === key);
  }
  return String(card.segment ?? '').trim() === key;
}

export function previewSegmentEntry(card, seg) {
  const key = String(seg ?? '').trim();
  if (!key || !card || card.type !== 'preview') return null;
  if (isFilmWidePreview(card)) {
    return Array.isArray(card.segments)
      ? card.segments.find(s => String(s?.segment ?? '').trim() === key) ?? null
      : null;
  }
  return String(card.segment ?? '').trim() === key ? card : null;
}

export function findLatestNonLegacyPreviewForSegment(rows, seg) {
  return rows.findLast(r => r && r.type === 'preview' && !r.legacy && previewCoversSegment(r, seg));
}

export function findLatestPreviewForSegment(rows, seg) {
  return rows.findLast(r => r && r.type === 'preview' && previewCoversSegment(r, seg));
}

function findLatestFilmWidePreview(rows) {
  return rows.findLast(r => isFilmWidePreview(r));
}

function latestDraft(rows, id) {
  const draft = rows.find(r => r.type === 'order' && r.order_id === id && r.phase === 'draft');
  requireOrder(draft && rows.findLast(r => r.type === 'order' && r.phase === 'draft' && r.shot === draft.shot) === draft, '草稿不存在或已替换');
  requireOrder(rows.some(r => r.type === 'collect' && r.order_id === id), '草稿未收取');
  return draft;
}

// 派生预览卡专用源单复核：不放开 latestDraft，仅当当前最新预览卡的 derives 明确绑定该源单时，
// 核对源草稿已收取、出卡后本镜未再下新草稿且派生记录与输出指纹未变更。
function latestDerivedDraft(dir, rows, card, id) {
  const deriveRef = Array.isArray(card?.derives)
    ? card.derives.find(d => d && d.source_order_id === id)
    : null;
  if (!deriveRef) return null;
  const filmWide = isFilmWidePreview(card);
  const segEntry = filmWide
    ? (card.segments || []).find(s => Array.isArray(s?.drafts) && s.drafts.includes(id))
    : card;
  const cardSegment = String(segEntry?.segment ?? '').trim();
  requireOrder(Boolean(cardSegment), '派生源稿缺少对应分段');
  requireOrder(
    findLatestNonLegacyPreviewForSegment(rows, cardSegment) === card,
    '预览卡已替换',
  );
  const draft = rows.find(r => r && r.type === 'order' && r.order_id === id && r.phase === 'draft');
  requireOrder(
    draft && draft.shot === deriveRef.shot && String(draft.segment) === cardSegment,
    '派生源稿草稿单无效或与分段不符',
  );
  requireOrder(rows.some(r => r && r.type === 'collect' && r.order_id === id), '草稿未收取');
  const cardIdx = rows.lastIndexOf(card);
  requireOrder(
    cardIdx >= 0 && !rows.slice(cardIdx + 1).some(r => r && r.type === 'order' && r.phase === 'draft' && r.shot === draft.shot),
    '出卡后该镜已有新草稿，预览卡已失效',
  );
  const current = readNewShotDerive(dir, rows, deriveRef.shot, cardSegment);
  requireOrder(
    current.found &&
      current.ok &&
      current.derive_record === deriveRef.derive_record &&
      Boolean(deriveRef.derive_record_sha256) &&
      current.derive_record_sha256 === deriveRef.derive_record_sha256 &&
      current.source_order_id === id &&
      current.source_path === deriveRef.source_path &&
      current.source_sha256 === deriveRef.source_sha256 &&
      current.output_path === deriveRef.output_path &&
      current.output_sha256 === deriveRef.output_sha256 &&
      current.manual_no_script === Boolean(deriveRef.manual_no_script),
    '预览卡派生记录或输出已变更 ' + draft.shot,
  );
  return draft;
}

function isFullRenderRow(row, shot) {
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

export function checkFilmRenderSource(dir, record) {
  const shot = record.shot;
  const scene = join(dir, 'shots', shot, 'scene');
  const info = lstatSync(scene, { throwIfNoEntry: false });
  if (info || record.scene_present || existsSync(join(dir, LEGACY_MIGRATION_MARKER))) {
    requireOrder(info?.isDirectory() && sceneSourceSha256(scene).sha256 === record.scene_sha256,
      '本机渲染场景源已变化 ' + shot);
  }
  requireOrder(buildShotContract(dir, shot).contract_sha256 === record.contract_sha256,
    '本机渲染镜头契约已变化 ' + shot);
}

function latestRender(dir, rows, shotsById, ref) {
  requireOrder(ref && typeof ref === 'object' && typeof ref.shot === 'string' && ref.shot.trim(), '渲染记录引用无效');
  const shot = ref.shot.trim();
  const latest = rows.findLast(r => isFullRenderRow(r, shot));
  const file = Array.isArray(latest?.files) && latest.files.length === 1 ? latest.files[0] : null;
  requireOrder(
    latest &&
    file &&
    typeof file.path === 'string' && file.path.trim() &&
    typeof file.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(file.sha256) &&
    file.sha256.toLowerCase() === String(ref.sha256 || '').toLowerCase() &&
    (ref.version === undefined || Number(latest.version) === Number(ref.version)) &&
    (ref.frame_count === undefined || Number(latest.frame_count) === Number(ref.frame_count)),
    '本机渲染记录不存在或已替换 ' + shot,
  );
  const contractShot = shotsById.get(shot);
  requireOrder(Boolean(contractShot), '镜头契约缺失或已移除 ' + shot);
  requireOrder(
    String(contractShot.mode || '').trim().toUpperCase() === 'C',
    '镜头契约已不再是做法 C ' + shot,
  );
  const expectedVersion =
    contractShot.version === undefined || contractShot.version === null
      ? 1
      : Number(contractShot.version);
  requireOrder(
    Number.isSafeInteger(expectedVersion) && expectedVersion > 0 && Number(latest.version) === expectedVersion,
    '本机渲染记录版本与镜头契约不一致 ' + shot,
  );
  const absPath = checkedFile(dir, file.path, { optional: true });
  requireOrder(existsSync(absPath), '本机渲染产物不存在 ' + shot);
  requireOrder(sha256File(absPath) === file.sha256.toLowerCase(), '本机渲染产物指纹不符 ' + shot);
  const expectedFrames = Number(latest.frame_count);
  requireOrder(Number.isSafeInteger(expectedFrames) && expectedFrames > 0, '本机渲染记录缺少有效帧数 ' + shot);
  const { frameCount } = countPassthroughFrames(absPath);
  requireOrder(frameCount === expectedFrames, '本机渲染实测帧数与记录不符 ' + shot);
  return latest;
}

function loadShotsMapIfPresent(dir) {
  const map = new Map();
  const shotsPath = checkedFile(dir, 'shots.json', { optional: true });
  if (!existsSync(shotsPath)) return map;
  for (const s of readShots(dir)) {
    if (s && typeof s.id === 'string') map.set(s.id, s);
  }
  return map;
}

function requireOrder(ok, message) {
  if (!ok) throw new VsError(2, 'INVALID_ORDER', message);
}

function timestamp(value) {
  // Date.parse 会把部分非法日期滚到下月，单独核对原时区的日历日期。
  const iso = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
  const match = typeof value === 'string' && iso.exec(value);
  const time = match && Date.parse(value);
  requireOrder(Number.isFinite(time) && new Date(match[1]).toISOString().startsWith(match[1]), '需有效的带时区 ISO 时间');
  return time;
}

function legacyFile(dir, path, label) {
  requireOrder(typeof path === 'string' && path.trim(), '缺少' + label);
  const file = resolve(dir, path);
  requireOrder(existsSync(file) && isInsideDir(realpathSync(dir), realpathSync(file)) &&
    statSync(file).isFile(), label + '不存在或超出片子目录');
  return file;
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const CARD_ID_RE = /^[0-9a-f]{12}$/i;
const LOCAL_ORDER_SENTINELS = new Set(['', '本机渲染', 'local', 'render']);

function normalizeBoardVersion(value) {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) {
    return `v${value}`;
  }
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  const vMatch = /^[vV]([1-9]\d*)$/.exec(raw);
  if (vMatch) return `v${vMatch[1]}`;
  if (/^[1-9]\d*$/.test(raw)) return `v${raw}`;
  return raw;
}

function extractApprovedVersion(filePath, parsed) {
  const candidates = [
    parsed?.board_version,
    parsed?.version,
    parsed?.script?.version,
    parsed?.segments?.version,
    parsed?.frames?.version,
  ];
  for (const c of candidates) {
    const norm = normalizeBoardVersion(c);
    if (norm) return norm;
  }
  const parentName = basename(dirname(filePath));
  if (/^[vV][1-9]\d*$/.test(parentName)) return normalizeBoardVersion(parentName);
  return null;
}

function findApprovedFiles(dir, film = {}) {
  const found = [];
  const seen = new Set();
  const pushFile = (absPath) => {
    let real;
    try {
      real = realpathSync(absPath);
    } catch {
      real = resolve(absPath);
    }
    if (seen.has(real)) return;
    seen.add(real);
    found.push(absPath);
  };

  const pending = [resolve(dir)];
  while (pending.length) {
    const base = pending.pop();
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (entry.name === 'approved.json') {
        pushFile(join(base, entry.name));
      } else if (entry.isDirectory() && entry.name !== '.git') {
        pending.push(join(base, entry.name));
      }
    }
  }

  for (const field of ['board', 'board_dir', 'board_path']) {
    const raw = film?.[field];
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const candidate = isAbsolute(raw.trim()) ? resolve(raw.trim()) : resolve(dir, raw.trim());
    if (!existsSync(candidate)) continue;
    try {
      const st = statSync(candidate);
      if (st.isFile() && basename(candidate) === 'approved.json') {
        pushFile(candidate);
      } else if (st.isDirectory()) {
        const nested = join(candidate, 'approved.json');
        if (existsSync(nested) && statSync(nested).isFile()) pushFile(nested);
      }
    } catch {
      // ignore stat failure on external pointer
    }
  }
  found.sort();
  return found;
}

function getLatestLegacyMap(rows) {
  return rows.findLast(r => r && r.type === 'legacy_map') ?? null;
}

function extractBoardSegmentsList(doc) {
  if (Array.isArray(doc)) return doc;
  if (Array.isArray(doc?.segments?.data)) return doc.segments.data;
  if (Array.isArray(doc?.data)) return doc.data;
  return null;
}

function buildSegByShot(list) {
  const segByShot = new Map();
  const shotsBySeg = new Map();
  for (let idx = 0; idx < list.length; idx += 1) {
    const group = list[idx];
    const segId = String(idx + 1);
    const ids = Array.isArray(group?.ids) ? group.ids : null;
    if (!ids || ids.length === 0) return { ok: false, reason: `定稿第 ${segId} 段缺少 ids 数组` };
    const cleanIds = [];
    for (const rawId of ids) {
      const shot = typeof rawId === 'string' ? rawId.trim() : '';
      if (!shot) return { ok: false, reason: `定稿第 ${segId} 段含空镜号` };
      if (segByShot.has(shot)) return { ok: false, reason: `定稿镜头 ${shot} 重复出现在多个制作段` };
      segByShot.set(shot, segId);
      cleanIds.push(shot);
    }
    shotsBySeg.set(segId, cleanIds);
  }
  return { ok: true, segByShot, shotsBySeg };
}

function loadBoardSegments(dir, film, vDir = 'v1') {
  const approvedFiles = findApprovedFiles(dir, film);
  let approvedResult = null;
  for (const ap of approvedFiles) {
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(ap, 'utf8'));
    } catch {
      continue;
    }
    const list = Array.isArray(parsed?.segments?.data) ? parsed.segments.data : null;
    if (!list) continue;
    const built = buildSegByShot(list);
    if (!built.ok) return { ok: false, source: toPosixRel(dir, ap), reason: built.reason };
    if (approvedResult) {
      const prevSig = JSON.stringify(Array.from(approvedResult.segByShot.entries()));
      const curSig = JSON.stringify(Array.from(built.segByShot.entries()));
      if (prevSig !== curSig) {
        return { ok: false, source: toPosixRel(dir, ap), reason: '多份定稿分镜的分段定义不一致' };
      }
    } else {
      approvedResult = { ok: true, source: 'approved', path: toPosixRel(dir, ap), ...built };
    }
  }
  if (approvedResult) return approvedResult;

  const hintCandidates = [
    join(dir, 'review', 'film-roll', vDir, 'board', 'segments.json'),
    join(dir, 'review', 'film-roll', 'v1', 'board', 'segments.json'),
    join(dir, 'board', 'segments.json'),
  ];
  for (const hp of hintCandidates) {
    if (!existsSync(hp)) continue;
    try {
      const doc = JSON.parse(readFileSync(hp, 'utf8'));
      const list = extractBoardSegmentsList(doc);
      if (!list) continue;
      const built = buildSegByShot(list);
      if (!built.ok) return { ok: false, source: toPosixRel(dir, hp), reason: built.reason };
      return { ok: true, source: 'board_segments', path: toPosixRel(dir, hp), ...built };
    } catch {
      return { ok: false, source: toPosixRel(dir, hp), reason: '分段定义文件解析失败' };
    }
  }
  return null;
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function noteHasExactOrderToken(note, orderId) {
  if (typeof note !== 'string' || !orderId) return false;
  const re = new RegExp(`(?<![A-Za-z0-9_.-])${escapeRegExp(orderId)}(?![A-Za-z0-9_.-])`);
  return re.test(note);
}

function noteHasExactPathToken(note, relPath) {
  if (typeof note !== 'string' || !note || typeof relPath !== 'string' || !relPath) return false;
  const re = new RegExp(`(?<![A-Za-z0-9_./-])${escapeRegExp(relPath)}(?![A-Za-z0-9_./-])`);
  return re.test(note);
}

function noteHasShaPrefixToken(note, fullSha) {
  if (typeof note !== 'string' || !note || !SHA256_HEX_RE.test(String(fullSha || ''))) return false;
  const target = fullSha.toLowerCase();
  const re = /(?<![0-9a-fA-F])([0-9a-fA-F]{12,64})(?![0-9a-fA-F])/g;
  let match;
  while ((match = re.exec(note)) !== null) {
    if (target.startsWith(match[1].toLowerCase())) return true;
  }
  return false;
}

function sameRealPath(dir, relOrAbs, targetReal) {
  if (typeof relOrAbs !== 'string' || !relOrAbs.trim()) return false;
  try {
    const abs = resolve(dir, relOrAbs.trim());
    return existsSync(abs) && realpathSync(abs) === targetReal;
  } catch {
    return false;
  }
}

function hasBijectiveOwnedMatch(inputShas, ownedSets) {
  if (
    !Array.isArray(inputShas) ||
    !Array.isArray(ownedSets) ||
    inputShas.length !== ownedSets.length ||
    inputShas.length === 0
  ) {
    return false;
  }
  const used = new Array(ownedSets.length).fill(false);
  function dfs(idx) {
    if (idx === inputShas.length) return true;
    const sha = inputShas[idx];
    for (let j = 0; j < ownedSets.length; j += 1) {
      if (!used[j] && ownedSets[j]?.has(sha)) {
        used[j] = true;
        if (dfs(idx + 1)) return true;
        used[j] = false;
      }
    }
    return false;
  }
  return dfs(0);
}

function findShotDualSpliceMatch(dir, shot, cutAbs, cutSha, ownedSets, shotRecord = null) {
  const editDir = join(resolve(dir), 'edit');
  if (!existsSync(editDir) || !statSync(editDir).isDirectory()) return false;
  if (!cutAbs || !existsSync(cutAbs) || !SHA256_HEX_RE.test(String(cutSha || ''))) return false;
  const realDir = realpathSync(dir);
  const cutReal = realpathSync(cutAbs);
  if (!isInsideDir(realDir, cutReal) || !statSync(cutReal).isFile()) return false;
  const entries = readdirSync(editDir, { withFileTypes: true })
    .filter(e => e.isFile() && e.name.endsWith('.json') && e.name.toLowerCase().includes('splice'))
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    let doc;
    try {
      doc = JSON.parse(readFileSync(join(editDir, entry.name), 'utf8'));
    } catch {
      continue;
    }
    const normalized = normalizeSpliceRecord(doc);
    if (!normalized || normalized.shot !== shot) continue;

    // 拼接证据必须声明并存在合法输出文件，且输出路径与指纹能绑定到当前入剪片段。
    const rawOutPath = normalized.output?.path || '';
    if (!rawOutPath) continue;
    const outAbs = resolve(dir, rawOutPath);
    if (!existsSync(outAbs)) continue;
    const outReal = realpathSync(outAbs);
    if (!isInsideDir(realDir, outReal) || !statSync(outReal).isFile()) continue;
    const actualOutSha = sha256File(outAbs);
    const rawDeclOutSha = normalized.output?.sha256 || '';
    if (rawDeclOutSha && (!SHA256_HEX_RE.test(rawDeclOutSha) || rawDeclOutSha !== actualOutSha)) {
      continue;
    }

    const directBound = outReal === cutReal && actualOutSha === cutSha && (Boolean(rawDeclOutSha) || Boolean(shotRecord));
    const outRelPosix = toPosixRel(dir, outAbs);
    const derivedBound =
      !directBound &&
      Boolean(shotRecord) &&
      noteHasExactPathToken(shotRecord.note, outRelPosix) &&
      noteHasShaPrefixToken(shotRecord.note, actualOutSha);
    if (!directBound && !derivedBound) continue;

    const rawParts = normalized.parts;
    if (rawParts.length !== ownedSets.length) continue;
    const partShas = [];
    let ok = true;
    for (const part of rawParts) {
      const p = part?.path ?? part?.source;
      if (typeof p !== 'string' || !p.trim()) { ok = false; break; }
      const abs = resolve(dir, p.trim());
      if (!existsSync(abs) || !isInsideDir(realDir, realpathSync(abs)) || !statSync(abs).isFile()) {
        ok = false;
        break;
      }
      const actualSha = sha256File(abs);
      if (typeof part?.sha256 === 'string' && part.sha256.trim().toLowerCase() !== actualSha) {
        ok = false;
        break;
      }
      partShas.push(actualSha);
    }
    if (ok && hasBijectiveOwnedMatch(partShas, ownedSets)) return true;
  }
  return false;
}

function collectOrderDirectReceiptShas(rows, orderId) {
  const receipts = new Set();
  if (!orderId) return receipts;
  for (const r of rows) {
    if (!r || typeof r !== 'object') continue;
    const isReceipt =
      r.type === 'collect' || r.type === 'trim' || r.source === 'collect' || r.source === 'trim';
    if (!isReceipt || r.order_id !== orderId) continue;
    const files = Array.isArray(r.files)
      ? r.files
      : typeof r.sha256 === 'string'
        ? [{ sha256: r.sha256 }]
        : [];
    for (const f of files) {
      const sha = typeof f?.sha256 === 'string' ? f.sha256.trim().toLowerCase() : '';
      if (SHA256_HEX_RE.test(sha)) receipts.add(sha);
    }
  }
  return receipts;
}

function findMatchingCutLineageError(dir, errors, shot, cutReal, cutSha) {
  if (!Array.isArray(errors) || errors.length === 0) return null;
  const byOutput = errors.find(
    err =>
      err.actual_output_sha256 === cutSha ||
      err.output_sha256 === cutSha ||
      (err.output_path && sameRealPath(dir, err.output_path, cutReal)),
  );
  if (byOutput) return byOutput;
  const byShot = errors.find(err => err.kind === 'derive' && err.shot === shot);
  if (byShot) return byShot;
  const shotToken = String(shot || '').toLowerCase();
  if (shotToken) {
    const byName = errors.find(
      err =>
        err.kind === 'derive' &&
        !err.shot &&
        typeof err.record === 'string' &&
        err.record.toLowerCase().includes(shotToken),
    );
    if (byName) return byName;
  }
  return null;
}

function findDirectLedgerReceiptBySha(rows, targetSha) {
  if (!SHA256_HEX_RE.test(String(targetSha || ''))) return null;
  const target = targetSha.toLowerCase();
  for (const r of rows) {
    if (!r || typeof r !== 'object') continue;
    const isDirect =
      r.type === 'collect' ||
      r.type === 'trim' ||
      r.type === 'render' ||
      r.source === 'collect' ||
      r.source === 'trim' ||
      r.source === 'render';
    if (!isDirect) continue;
    const files = Array.isArray(r.files)
      ? r.files
      : typeof r.sha256 === 'string'
        ? [{ sha256: r.sha256 }]
        : [];
    for (const f of files) {
      const sha = typeof f?.sha256 === 'string' ? f.sha256.trim().toLowerCase() : '';
      if (sha === target) {
        return { source: r.source || r.type, order_id: r.order_id || null, shot: r.shot || null };
      }
    }
  }
  return null;
}

export function verifySingleDraftDeriveCut(dir, rows, shot, entry, info, ctx) {
  const errors = ctx.spliceLineage?.errors || [];
  const matchedOutErr = errors.find(
    err =>
      err.actual_output_sha256 === info.actualCutSha ||
      err.output_sha256 === info.actualCutSha ||
      (err.output_path && sameRealPath(dir, err.output_path, info.cutReal)),
  );
  if (matchedOutErr) {
    rejectQuarantinedSource(matchedOutErr);
    const label = matchedOutErr.kind === 'splice' ? '拼接记录' : '派生记录';
    return {
      ok: false,
      message: `镜头 ${shot} 入剪片段 ${entry.cut_file} 不属于账本单号 ${entry.order_id} 的收取/裁帧来路（${label} ${matchedOutErr.record} 无效：${matchedOutErr.reason}）`,
    };
  }

  const directCollision = findDirectLedgerReceiptBySha(rows, info.actualCutSha);
  if (directCollision) {
    return {
      ok: false,
      message: `镜头 ${shot} 入剪片段 ${entry.cut_file} 与账本已有 ${directCollision.source} 产物（${directCollision.order_id || directCollision.shot || info.actualCutSha.slice(0, 12)}）哈希冲突，不能作为单稿派生输出`,
    };
  }

  const node = ctx.spliceLineage?.nodes?.get(info.actualCutSha);
  if (!node) {
    const fallbackErr = findMatchingCutLineageError(dir, errors, shot, info.cutReal, info.actualCutSha);
    if (fallbackErr) {
      return {
        ok: false,
        message: `镜头 ${shot} 入剪片段 ${entry.cut_file} 不属于账本单号 ${entry.order_id} 的收取/裁帧来路（派生记录 ${fallbackErr.record} 无效：${fallbackErr.reason}）`,
      };
    }
    return {
      ok: false,
      message: `镜头 ${shot} 入剪片段 ${entry.cut_file} 不属于账本单号 ${entry.order_id} 的收取/裁帧来路`,
    };
  }

  if (node.source !== 'derive') {
    return {
      ok: false,
      message: `镜头 ${shot} 入剪片段 ${entry.cut_file} 命中了双源拼接记录而非单稿派生记录，单源镜不能使用拼接记录`,
    };
  }

  if (!sameRealPath(dir, node.path, info.cutReal)) {
    return {
      ok: false,
      message: `镜头 ${shot} 派生记录（${node.derive_record}）输出路径 ${node.path} 与入剪片段 ${entry.cut_file} 不符`,
    };
  }

  if (!node.shot || node.shot !== shot) {
    return {
      ok: false,
      message: `镜头 ${shot} 派生记录（${node.derive_record}）记录的镜头（${node.shot || '缺省'}）与本镜不符`,
    };
  }

  const directReceipts = collectOrderDirectReceiptShas(rows, entry.order_id);
  if (!directReceipts.has(node.input_sha)) {
    return {
      ok: false,
      message: `镜头 ${shot} 派生记录（${node.derive_record}）的${node.multi_source ? '主' : ''}源稿不属于账本单号 ${entry.order_id} 的收取或裁帧来路`,
    };
  }

  if (Array.isArray(node.auxiliary_input_shas) && node.auxiliary_input_shas.length > 0) {
    const baseIndex = ctx.baseLineageIndex || buildLineageIndex(rows);
    const shotOwnedBySha = collectShotOwnedOrderBySha(dir, rows, shot);
    for (let i = 0; i < node.auxiliary_input_shas.length; i += 1) {
      const auxSha = node.auxiliary_input_shas[i];
      if (!baseIndex.has(auxSha)) {
        return {
          ok: false,
          message: `镜头 ${shot} 多源派生记录（${node.derive_record}）的辅助源稿 #${i + 1} 在账本中没有合法来路`,
        };
      }
      const sameShotOrder = shotOwnedBySha.get(auxSha);
      if (sameShotOrder) {
        return {
          ok: false,
          message: `镜头 ${shot} 多源派生记录（${node.derive_record}）的辅助源稿 #${i + 1}（${sameShotOrder}）与主源稿都属于本镜单号，应走拼接记录，不能用多源派生记录顶替`,
        };
      }
    }
  }

  if (node.manual_no_script) {
    const hasManualMeta =
      node.process?.manual_no_script === true &&
      Boolean(node.process?.params_file?.sha256) &&
      Number(node.process?.masks?.count) > 0;
    if (!hasManualMeta) {
      return {
        ok: false,
        message: `镜头 ${shot} 无脚本手修派生记录（${node.derive_record}）缺少手修标记、参数文件或蒙版清单`,
      };
    }
  }

  return { ok: true, node };
}

function normalizedDeriveSourcePath(dir, node, baseIndex) {
  const normalizedDoc = normalizeDeriveRecord(node?.record);
  const rawSrcPath = normalizedDoc?.source?.path || baseIndex?.get(node?.input_sha)?.path || '';
  if (!rawSrcPath) return '';
  try {
    return toPosixRel(dir, resolve(dir, rawSrcPath));
  } catch {
    return String(rawSrcPath).replace(/\\/g, '/');
  }
}

function collectDirectReceiptMatchesBySha(dir, rows, targetSha, sourcePath) {
  const byOrderId = new Map();
  if (!SHA256_HEX_RE.test(String(targetSha || ''))) return byOrderId;
  const target = targetSha.toLowerCase();
  const srcAbs = sourcePath ? resolve(dir, sourcePath) : null;
  let srcReal = null;
  if (srcAbs && existsSync(srcAbs)) {
    try {
      srcReal = realpathSync(srcAbs);
    } catch {
      srcReal = null;
    }
  }
  for (const r of rows) {
    if (!r || typeof r !== 'object' || !r.order_id) continue;
    const isReceipt =
      r.type === 'collect' || r.type === 'trim' || r.source === 'collect' || r.source === 'trim';
    if (!isReceipt) continue;
    const files = Array.isArray(r.files)
      ? r.files
      : typeof r.sha256 === 'string'
        ? [{ path: r.path || '', sha256: r.sha256 }]
        : [];
    for (const f of files) {
      const sha = typeof f?.sha256 === 'string' ? f.sha256.trim().toLowerCase() : '';
      if (sha !== target) continue;
      let receiptPosix = '';
      if (typeof f?.path === 'string' && f.path.trim()) {
        try {
          receiptPosix = toPosixRel(dir, resolve(dir, f.path.trim()));
        } catch {
          receiptPosix = f.path.trim().replace(/\\/g, '/');
        }
      }
      const pathMatches = Boolean(
        (srcReal && f?.path && sameRealPath(dir, f.path, srcReal)) ||
        (sourcePath && receiptPosix && receiptPosix === sourcePath),
      );
      const prev = byOrderId.get(r.order_id) || { order_id: r.order_id, pathMatches: false };
      if (pathMatches) prev.pathMatches = true;
      byOrderId.set(r.order_id, prev);
    }
  }
  return byOrderId;
}

function resolveDeriveSourceOrder(dir, rows, targetSha, sourcePath, { shot, segment = null, allowLegacyNoPhase = false }) {
  const byOrderId = collectDirectReceiptMatchesBySha(dir, rows, targetSha, sourcePath);
  const allIds = [...byOrderId.keys()];
  if (allIds.length === 0) return { ok: false, reason: 'NO_RECEIPT', orders: [] };

  const pathMatchedIds = allIds.filter((id) => byOrderId.get(id).pathMatches);
  let effectiveIds;
  if (pathMatchedIds.length > 0) {
    effectiveIds = pathMatchedIds;
  } else if (allIds.length === 1) {
    effectiveIds = allIds;
  } else {
    return { ok: false, reason: 'AMBIGUOUS_SHA', orderIds: allIds, orders: [] };
  }

  const effectiveOrders = effectiveIds
    .map((id) => rows.find((r) => r && r.type === 'order' && r.order_id === id))
    .filter(Boolean);

  if (segment !== null) {
    const segStr = String(segment);
    const matched = effectiveOrders.filter(
      (o) =>
        o.phase === 'draft' &&
        (o.step === 'video' || !o.step) &&
        o.shot === shot &&
        String(o.segment) === segStr,
    );
    if (matched.length === 1) return { ok: true, order: matched[0] };
    if (matched.length > 1) {
      return { ok: false, reason: 'AMBIGUOUS_ORDER', orderIds: matched.map((o) => o.order_id), orders: matched };
    }
    return { ok: false, reason: 'MISMATCH', orders: effectiveOrders };
  }

  // 与 legacyDraft（orders.mjs）同口径：无 phase 旧单仅限视频单（step === 'video'），排除静态图单（如 step === 'keyframe'）与非草稿单（如 phase === 'upgrade'）
  const eligible = effectiveOrders.filter(
    (o) =>
      o.shot === shot &&
      ((o.phase === 'draft' && (o.step === 'video' || !o.step)) ||
        (allowLegacyNoPhase && !o.phase && o.step === 'video')),
  );
  const draftMatched = eligible.filter((o) => o.phase === 'draft');
  const pool = draftMatched.length > 0 ? draftMatched : eligible;
  if (pool.length === 1) return { ok: true, order: pool[0] };
  return { ok: false, reason: pool.length > 1 ? 'AMBIGUOUS_ORDER' : 'MISMATCH', orders: effectiveOrders };
}

function isLegacyDerivedVideoDoc(doc) {
  return (
    Boolean(doc && typeof doc === 'object' && !Array.isArray(doc)) &&
    doc.type !== 'derive' &&
    doc.kind !== 'derive' &&
    Boolean(doc.source_video && typeof doc.source_video === 'object' && !Array.isArray(doc.source_video)) &&
    Boolean(doc.derived_video && typeof doc.derived_video === 'object' && !Array.isArray(doc.derived_video)) &&
    !Object.hasOwn(doc, 'source') &&
    !Object.hasOwn(doc, 'primary_source') &&
    !Object.hasOwn(doc, 'auxiliary_sources') &&
    !Object.hasOwn(doc, 'output') &&
    !Object.hasOwn(doc, 'output_sha256')
  );
}

function isShotDeriveFileCandidate(editDir, realDir, entry, shot, canonicalLower, shotTokenRe) {
  const lower = entry.name.toLowerCase();
  if (lower === 'edl.json' || lower === 'assemble-check.json') return false;
  // 本镜标准名 edit/<镜号>-derive.json 始终强校验
  if (lower === canonicalLower) return true;
  if (!lower.endsWith('.json')) return false;

  const isDeriveNamedForShot = lower.includes('derive') && !lower.includes('splice') && shotTokenRe.test(lower);
  const abs = join(editDir, entry.name);
  let st;
  try {
    st = lstatSync(abs);
  } catch {
    return isDeriveNamedForShot;
  }
  if (!st.isFile() || !isInsideDir(realDir, realpathSync(abs))) {
    return isDeriveNamedForShot;
  }
  let doc;
  try {
    doc = JSON.parse(readFileSync(abs, 'utf8'));
  } catch {
    // 损坏 JSON 按文件名兜底拦截
    return isDeriveNamedForShot;
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    // 非对象 JSON（如 null / []）按文件名兜底拦截
    return isDeriveNamedForShot;
  }
  // 明确旧格式（source_video / derived_video）不作为新式单稿派生记录拦截，与 audit.mjs 一致
  if (isLegacyDerivedVideoDoc(doc)) return false;

  const docShot = typeof doc.shot === 'string' && doc.shot.trim() ? doc.shot.trim() : null;
  if (docShot && docShot !== shot) {
    // 非标准名文件已明确声明属于其他镜头（如 P19-A-derive.json），不得误判为本镜（P19）
    return false;
  }
  if (docShot === shot) {
    if (doc.type === 'derive' || doc.kind === 'derive') return true;
    if (lower.includes('derive') && !lower.includes('splice')) return true;
    if (
      (Object.hasOwn(doc, 'source') ||
        Object.hasOwn(doc, 'primary_source') ||
        Object.hasOwn(doc, 'auxiliary_sources')) &&
      (Object.hasOwn(doc, 'output') || Object.hasOwn(doc, 'output_sha256'))
    ) {
      return true;
    }
    return false;
  }
  // 无 shot 字段的对象按文件名兜底拦截
  return isDeriveNamedForShot;
}

export function loadSingleDraftDeriveContext(dir, rows, ctx = {}) {
  const resolvedDir = resolve(dir);
  const baseLineageIndex = ctx.baseLineageIndex || buildLineageIndex(rows);
  const spliceLineage = ctx.spliceLineage || loadSpliceLineage(resolvedDir, baseLineageIndex);
  return { baseLineageIndex, spliceLineage };
}

// 只排除能按迁入快照完整复核的旧合成。校验失败时保留候选，沿用新稿的拒绝原因。
function isSupersededLegacyDerive(dir, rows, shot, segment, node, ctx) {
  if (node.shot !== shot || !existsSync(join(dir, LEGACY_MIGRATION_MARKER))) return false;
  // 与 assemble 的无派生分支选择同一笔草稿和同一份文件。
  const draft = rows.findLast(r => r.type === 'order' && r.phase === 'draft' && r.shot === shot);
  if (!draft?.order_id || draft.segment !== segment || (draft.step && draft.step !== 'video')) return false;
  const map = rows.findLast(r => r.type === 'legacy_map' && r.entries?.some(e =>
    e.shot === shot && e.kind === 'draft' && String(e.prod_segment) === String(segment) &&
    ctx.spliceLineage.nodes.get(e.cut_sha256) === node));
  if (!map || rows.indexOf(draft) <= rows.indexOf(map)) return false;
  const entries = map.entries.filter(e => e.shot === shot);
  if (entries.length !== 1) return false;
  const [entry] = entries;
  if (entry.order_id === draft.order_id || entry.source_sha256 !== node.input_sha) return false;

  const receipt = rows.findLast(r => ['collect', 'trim'].includes(r.type) && r.source === 'trim' && r.order_id === draft.order_id)
    ?? rows.find(r => r.type === 'collect' && r.order_id === draft.order_id);
  const file = receipt?.files?.[0];
  if (!file || rows.indexOf(receipt) <= rows.indexOf(draft) || (receipt.shot && receipt.shot !== shot)) return false;
  try {
    if (sha256File(checkedFile(dir, file.path)) !== file.sha256) return false;
    const original = legacyDraft(rows, entry.platform_draft_id, shot, null);
    if (original.order_id !== entry.order_id || rows.indexOf(original) >= rows.indexOf(map)) return false;
    const source = checkedFile(dir, entry.source_draft);
    const cut = checkedFile(dir, entry.cut_file);
    if (sha256File(source) !== entry.source_sha256 || sha256File(cut) !== entry.cut_sha256) return false;
    const lineage = resolveDeriveProvenance(dir, rows, cut, { shot, ...ctx });
    return lineage?.order_id === entry.order_id && lineage.derive_record === node.derive_record &&
      sameRealPath(dir, lineage.source_file, realpathSync(source));
  } catch {
    return false;
  }
}

// 读取并校验新制镜在 edit/ 下的单稿派生记录，复用 loadSpliceLineage 与 verifySingleDraftDeriveCut 规则。
// 返回：{ found: false } | { found: true, ok: false, record, message } | { found: true, ok: true, ... }
export function readNewShotDerive(dir, rows, shot, segment, ctx = {}) {
  const resolvedDir = resolve(dir);
  const realDir = realpathSync(resolvedDir);
  const editDir = join(resolvedDir, 'edit');
  const editLstat = lstatSync(editDir, { throwIfNoEntry: false });
  if (!editLstat) return { found: false };

  const canonicalLower = `${String(shot).toLowerCase()}-derive.json`;
  if (editLstat.isSymbolicLink() || !editLstat.isDirectory() || !isInsideDir(realDir, realpathSync(editDir))) {
    return {
      found: true,
      ok: false,
      record: 'edit',
      message: `镜头 ${shot} 无法核验派生记录：片子 edit/ 目录非法（符号链接或非片子目录内普通目录）`,
    };
  }

  const entries = readdirSync(editDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const shotTokenRe = new RegExp(`(?<![a-z0-9])${escapeRegExp(String(shot).toLowerCase())}(?![a-z0-9])`);
  const candidates = [];
  for (const entry of entries) {
    if (isShotDeriveFileCandidate(editDir, realDir, entry, shot, canonicalLower, shotTokenRe)) {
      candidates.push({ entry, rel: `edit/${entry.name}`, relLower: `edit/${entry.name.toLowerCase()}` });
    }
  }

  for (const cand of candidates) {
    const st = lstatSync(join(editDir, cand.entry.name));
    if (!st.isFile() || st.nlink !== 1) {
      return {
        found: true,
        ok: false,
        record: cand.rel,
        message: `镜头 ${shot} 派生记录（${cand.rel}）不是片子目录内的普通文件`,
      };
    }
  }

  const { baseLineageIndex, spliceLineage } = loadSingleDraftDeriveContext(resolvedDir, rows, ctx);
  const candidateRelLowers = new Set(candidates.map((c) => c.relLower));

  // 检查与本镜或任一候选派生记录相关的审计错误（含冲突报错中只以对方文件作 err.record、原因里点名本镜文件的情况）
  for (const err of spliceLineage.errors || []) {
    const recLower = typeof err.record === 'string' ? err.record.toLowerCase() : '';
    const directCandidate = candidateRelLowers.has(recLower);
    const conflictCandidate =
      Boolean(err.conflict) && typeof err.reason === 'string'
        ? candidates.find((c) => err.reason.includes(c.rel))
        : null;
    const shotDeriveErr =
      err.kind === 'derive' &&
      (err.shot === shot || (!err.shot && recLower && shotTokenRe.test(basename(recLower))));
    if (directCandidate || conflictCandidate || shotDeriveErr) {
      rejectQuarantinedSource(err);
      const recLabel = conflictCandidate ? conflictCandidate.rel : err.record || candidates[0]?.rel || `edit/${shot}-derive.json`;
      return {
        found: true,
        ok: false,
        record: recLabel,
        message: `镜头 ${shot} 派生记录（${recLabel}）无效：${err.reason}`,
      };
    }
  }

  const nodeByRecordLower = new Map();
  for (const node of spliceLineage.nodes.values()) {
    const recPath = node.derive_record || node.splice_record || '';
    if (recPath) nodeByRecordLower.set(recPath.toLowerCase(), node);
  }

  const allNodes = [];
  const seenNodeRecords = new Set();
  for (const cand of candidates) {
    const node = nodeByRecordLower.get(cand.relLower);
    if (!node) {
      return {
        found: true,
        ok: false,
        record: cand.rel,
        message: `镜头 ${shot} 派生记录（${cand.rel}）格式无效、内容为空或不是单稿派生记录`,
      };
    }
    if (node.source !== 'derive') {
      return {
        found: true,
        ok: false,
        record: cand.rel,
        message: `镜头 ${shot} 派生记录（${cand.rel}）为拼接记录而非单稿派生记录`,
      };
    }
    seenNodeRecords.add(cand.relLower);
    allNodes.push(node);
  }

  for (const node of spliceLineage.nodes.values()) {
    if (node.source === 'derive' && node.shot === shot) {
      const recLower = String(node.derive_record || '').toLowerCase();
      if (!seenNodeRecords.has(recLower)) {
        seenNodeRecords.add(recLower);
        allNodes.push(node);
      }
    }
  }

  const matchingNodes = allNodes.filter(node =>
    !isSupersededLegacyDerive(resolvedDir, rows, shot, segment, node, { baseLineageIndex, spliceLineage }));
  if (matchingNodes.length === 0) return { found: false };
  const records = new Map();
  const successors = new Map();
  const invalid = (record, reason) => ({
    found: true, ok: false, record, message: `镜头 ${shot} 派生记录（${record}）无效：${reason}`,
  });
  for (const node of matchingNodes) {
    const result = verifyNewShotRecord(resolvedDir, rows, shot, segment, node, baseLineageIndex, spliceLineage);
    if (!result.ok) return result;
    const path = result.derive_record;
    if (records.has(path)) return invalid(path, '多份派生记录路径冲突');
    records.set(path, result);
    let doc;
    try {
      doc = JSON.parse(readFileSync(checkedFile(resolvedDir, path), 'utf8'));
    } catch (err) {
      return invalid(path, err.message);
    }
    if (Object.hasOwn(doc, 'segment') && String(doc.segment) !== String(segment)) {
      return invalid(path, '记录的分段与本段不符');
    }
    if (!Object.hasOwn(doc, 'supersedes')) continue;
    const prev = doc.supersedes;
    if (typeof prev?.path !== 'string' || typeof prev.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(prev.sha256)) {
      return invalid(path, 'supersedes 前件路径或摘要格式无效');
    }
    if (successors.has(prev.path)) return invalid(path, `换版分叉，前件 ${prev.path} 已有继任记录`);
    successors.set(prev.path, path);
    result.supersedes = { path: prev.path, sha256: prev.sha256 };
  }

  // 只在已核验的本镜 edit/ 记录中匹配，绝不按声明路径另读文件。
  for (const path of successors.keys()) {
    if (!records.has(path)) return invalid(successors.get(path), `前件 ${path} 缺失或不是本镜本段合法派生记录`);
  }
  // 先检查拓扑，互指时必然有摘要失配，不能因此掩盖环。
  const roots = [...records.values()].filter(record => !record.supersedes);
  let visited = 0;
  let tail;
  for (const root of roots) {
    for (let item = root; item; item = records.get(successors.get(item.derive_record))) {
      visited++;
      tail = item;
    }
  }
  if (visited !== records.size) return invalid(matchingNodes[0].derive_record, '换版链成环');
  if (roots.length !== 1) return invalid(roots[0].derive_record, '存在多份派生记录，无法唯一确定预览输入');
  for (const [path, next] of successors) {
    const prev = records.get(path);
    const current = records.get(next);
    if (current.supersedes.sha256 !== prev.derive_record_sha256) return invalid(next, `前件 ${path} 摘要不符`);
    if (prev.source_path !== current.source_path || prev.source_sha256 !== current.source_sha256) {
      return invalid(next, '存在多份派生记录，换版主源稿不同');
    }
    if (prev.output_path === current.output_path) return invalid(next, '换版输出路径与前件相同');
  }
  return tail;
}

function verifyNewShotRecord(resolvedDir, rows, shot, segment, node, baseLineageIndex, spliceLineage) {
  if (!node.shot || node.shot !== shot) {
    return {
      found: true,
      ok: false,
      record: node.derive_record,
      message: `镜头 ${shot} 派生记录（${node.derive_record}）记录的镜头（${node.shot || '缺省'}）与本镜不符`,
    };
  }

  let recordAbs;
  try {
    recordAbs = checkedFile(resolvedDir, node.derive_record);
  } catch (err) {
    return {
      found: true,
      ok: false,
      record: node.derive_record,
      message: `镜头 ${shot} 派生记录（${node.derive_record}）无效：${err.message}`,
    };
  }
  const deriveRecordSha = sha256File(recordAbs);

  let outputAbs;
  try {
    outputAbs = checkedFile(resolvedDir, node.path);
  } catch (err) {
    return {
      found: true,
      ok: false,
      record: node.derive_record,
      message: `镜头 ${shot} 派生记录（${node.derive_record}）输出文件无效：${err.message}`,
    };
  }
  const actualCutSha = sha256File(outputAbs);
  const cutReal = realpathSync(outputAbs);

  const sourcePath = normalizedDeriveSourcePath(resolvedDir, node, baseLineageIndex);
  const segStr = String(segment);
  const srcMatch = resolveDeriveSourceOrder(resolvedDir, rows, node.input_sha, sourcePath, {
    shot,
    segment: segStr,
    allowLegacyNoPhase: false,
  });
  if (!srcMatch.ok) {
    let detail;
    if (srcMatch.reason === 'AMBIGUOUS_SHA' || srcMatch.reason === 'AMBIGUOUS_ORDER') {
      detail = `源稿指纹同时对应多笔账本订单（${srcMatch.orderIds.join('、')}），且无法按实际收取/裁帧路径唯一确定本镜本段源稿草稿单`;
    } else {
      const directOrder = srcMatch.orders?.[0] || null;
      if (directOrder && directOrder.shot && directOrder.shot !== shot) {
        detail = `源稿属于其他镜头（${directOrder.shot}，单号 ${directOrder.order_id}），不属于本镜本段草稿`;
      } else if (directOrder && directOrder.phase === 'draft' && String(directOrder.segment) !== segStr) {
        detail = `源稿属于分段 ${directOrder.segment} 草稿单（${directOrder.order_id}），不属于当前分段 ${segStr}`;
      } else if (directOrder && directOrder.phase !== 'draft') {
        detail = `源稿属于非草稿单（${directOrder.order_id}，phase=${directOrder.phase || '未知'}），必须是本镜本段草稿单的收取或裁帧产物`;
      } else {
        detail = '源稿不属于本镜本段任何草稿单的收取或裁帧产物';
      }
    }
    return {
      found: true,
      ok: false,
      record: node.derive_record,
      message: `镜头 ${shot} 派生记录（${node.derive_record}）无效：${detail}`,
    };
  }

  const matchedDraft = srcMatch.order;
  const check = verifySingleDraftDeriveCut(
    resolvedDir,
    rows,
    shot,
    { order_id: matchedDraft.order_id, cut_file: node.path },
    { cutReal, actualCutSha },
    { baseLineageIndex, spliceLineage },
  );
  if (!check.ok) {
    return { found: true, ok: false, record: node.derive_record, message: check.message };
  }

  return {
    found: true,
    ok: true,
    node,
    derive_record: node.derive_record,
    derive_record_sha256: deriveRecordSha,
    output_path: node.path,
    output_abs: outputAbs,
    output_sha256: actualCutSha,
    source_order_id: matchedDraft.order_id,
    source_path: sourcePath,
    source_sha256: node.input_sha,
    manual_no_script: Boolean(node.manual_no_script),
    reproducible: !node.manual_no_script,
  };
}

// 供 qc-program 复用：当输入视频文件是片子 edit/ 下合法单稿派生记录的输出时返回 derived_from 来路。
export function resolveDeriveProvenance(dir, rows, videoPath, { shot = null, baseLineageIndex, spliceLineage } = {}) {
  const resolvedDir = resolve(dir);
  const absVideo = resolve(videoPath);
  if (!existsSync(absVideo)) return null;
  const st = lstatSync(absVideo);
  if (!st.isFile() || st.nlink !== 1) return null;
  const realDir = realpathSync(resolvedDir);
  const absReal = realpathSync(absVideo);
  if (!isInsideDir(realDir, absReal)) return null;

  const actualCutSha = sha256File(absVideo);
  const ctx = loadSingleDraftDeriveContext(resolvedDir, rows, { baseLineageIndex, spliceLineage });
  rejectQuarantinedSource(ctx.spliceLineage.errors?.find(err =>
    err.code === 'QUARANTINED_IMAGE' && err.actual_output_sha256 === actualCutSha));
  const node = ctx.spliceLineage.nodes.get(actualCutSha);
  if (!node || node.source !== 'derive') return null;
  if (!sameRealPath(resolvedDir, node.path, absReal)) return null;

  // 与预览口径一致：派生记录与输出文件都必须是片子目录内普通文件（拒绝软链与硬链）
  try {
    checkedFile(resolvedDir, node.derive_record);
    checkedFile(resolvedDir, node.path);
  } catch {
    return null;
  }

  const targetShot = shot || node.shot;
  if (!targetShot || node.shot !== targetShot) return null;

  const sourcePath = normalizedDeriveSourcePath(resolvedDir, node, ctx.baseLineageIndex);
  const srcMatch = resolveDeriveSourceOrder(resolvedDir, rows, node.input_sha, sourcePath, {
    shot: targetShot,
    segment: null,
    allowLegacyNoPhase: true,
  });
  if (!srcMatch.ok) return null;
  const matchedOrder = srcMatch.order;

  const check = verifySingleDraftDeriveCut(
    resolvedDir,
    rows,
    targetShot,
    { order_id: matchedOrder.order_id, cut_file: node.path },
    { cutReal: absReal, actualCutSha },
    ctx,
  );
  if (!check.ok) return null;

  const manual = Boolean(node.manual_no_script);
  return {
    derive_record: node.derive_record,
    order_id: matchedOrder.order_id,
    source_file: sourcePath,
    source_sha256: node.input_sha,
    manual_no_script: manual,
    reproducible: !manual,
    ...(manual ? { category: '手修、不可复现' } : {}),
  };
}

// 统一核对单镜（单源 / 双源 / 本机镜）的当前入剪文件指纹与来路。
// buildLegacyMapPlan（干跑/登记）与运行时（reply/upgrade 按已登记快照复核）共用同一判据。
function verifyShotCutLineage(dir, rows, shot, shotEntries, ctx) {
  const issues = [];
  const pushIssue = (code, message, extra = {}) => {
    issues.push({ code, message, shot, ...extra });
  };
  const actualByEntry = new Map();

  for (const entry of shotEntries) {
    const label = entry._rowLabel || `镜头 ${shot}`;
    const expectedCutSha = typeof entry.cut_sha256 === 'string' ? entry.cut_sha256.trim().toLowerCase() : '';
    if (!entry.cut_file || !SHA256_HEX_RE.test(expectedCutSha)) {
      pushIssue('BAD_CUT_CLIP', `${label} 缺少入剪文件路径或 64 位 SHA-256`);
      continue;
    }
    try {
      const cutAbs = legacyFile(dir, entry.cut_file, '入剪片段');
      const actualCutSha = sha256File(cutAbs);
      const cutReal = realpathSync(cutAbs);
      actualByEntry.set(entry, { cutAbs, cutReal, actualCutSha });
      if (actualCutSha !== expectedCutSha) {
        pushIssue(
          'CUT_SHA_MISMATCH',
          `${label} 入剪片段指纹不符（映射 ${expectedCutSha}，实测 ${actualCutSha}）`,
        );
      }
    } catch (err) {
      pushIssue('CUT_FILE_MISSING', `${label} ${err.message}`);
    }
  }

  const draftEntries = shotEntries.filter(e => e.kind === 'draft');
  if (draftEntries.length === 0) return issues;

  const getOwned = (orderId) => {
    if (!orderId) return new Set();
    if (ctx.validDraftOrders && !ctx.validDraftOrders.has(orderId)) return null;
    if (ctx.ownedShasByOrder.has(orderId)) return ctx.ownedShasByOrder.get(orderId);
    const owned = collectOrderOwnedShas(dir, rows, orderId, shot);
    ctx.ownedShasByOrder.set(orderId, owned);
    return owned;
  };

  if (draftEntries.length === 1) {
    const e = draftEntries[0];
    const info = actualByEntry.get(e);
    if (e.order_id && info) {
      const owned = getOwned(e.order_id);
      if (owned) {
        const directReceipts = collectOrderDirectReceiptShas(rows, e.order_id);
        if (!directReceipts.has(info.actualCutSha)) {
          const matchedDeriveErr = (ctx.spliceLineage?.errors || []).find(
            err =>
              err.kind === 'derive' &&
              (err.actual_output_sha256 === info.actualCutSha ||
                err.output_sha256 === info.actualCutSha ||
                (err.output_path && sameRealPath(dir, err.output_path, info.cutReal))),
          );
          if (matchedDeriveErr) {
            rejectQuarantinedSource(matchedDeriveErr);
            pushIssue(
              'CUT_ORDER_MISMATCH',
              `镜头 ${shot} 入剪片段 ${e.cut_file} 不属于账本单号 ${e.order_id} 的收取/裁帧来路（派生记录 ${matchedDeriveErr.record} 无效：${matchedDeriveErr.reason}）`,
              { order_id: e.order_id },
            );
          } else if (
            ctx.spliceLineage?.nodes?.get(info.actualCutSha)?.source === 'derive' ||
            !owned.has(info.actualCutSha)
          ) {
            const deriveCheck = verifySingleDraftDeriveCut(dir, rows, shot, e, info, ctx);
            if (!deriveCheck.ok) {
              pushIssue(
                'CUT_ORDER_MISMATCH',
                deriveCheck.message,
                { order_id: e.order_id },
              );
            }
          }
        }
      }
    }
    return issues;
  }

  // 双源镜：入剪片段路径与指纹均须绑定到本镜两份映射原稿的拼接来路
  const ownedSets = draftEntries.map(e => getOwned(e.order_id) || new Set());
  const checkedCuts = new Set();
  for (const e of draftEntries) {
    const info = actualByEntry.get(e);
    if (!info) continue;
    const cutKey = `${info.cutReal}|${info.actualCutSha}`;
    if (checkedCuts.has(cutKey)) continue;
    checkedCuts.add(cutKey);

    const blockingErr = (ctx.spliceLineage?.errors || []).find(
      err =>
        !err.legacy_missing_out_sha &&
        !err.legacy_missing_part_sha &&
        (err.actual_output_sha256 === info.actualCutSha ||
          err.output_sha256 === info.actualCutSha ||
          (err.output_path && sameRealPath(dir, err.output_path, info.cutReal))),
    );
    if (blockingErr) {
      rejectQuarantinedSource(blockingErr);
      pushIssue(
        'CUT_ORDER_MISMATCH',
        `双源镜 ${shot} 入剪片段 ${e.cut_file} 存在冲突或无效的剪辑记录（${blockingErr.record}：${blockingErr.reason}）`,
      );
      continue;
    }

    const spliceNode = ctx.spliceLineage.nodes.get(info.actualCutSha);
    if (spliceNode && spliceNode.source === 'derive') {
      pushIssue(
        'CUT_ORDER_MISMATCH',
        `双源镜 ${shot} 入剪片段 ${e.cut_file} 命中了派生记录（${spliceNode.derive_record}），两份原稿都属于本镜单号时应走拼接记录，不能用多源派生记录顶替`,
      );
      continue;
    }
    if (spliceNode && spliceNode.source === 'splice' && sameRealPath(dir, spliceNode.path, info.cutReal)) {
      const shotOk = !spliceNode.shot || spliceNode.shot === shot;
      const bijectionOk = hasBijectiveOwnedMatch(spliceNode.input_shas, ownedSets);
      if (!shotOk || !bijectionOk) {
        pushIssue(
          'CUT_ORDER_MISMATCH',
          `双源镜 ${shot} 拼接稿的两份原稿必须各自属于本镜对应的两个映射单号`,
        );
      }
      continue;
    }

    // 未命中哈希拼接节点时，仅接受本镜专属的 import/render 账本记录，且需绑定到有效拼接输出或双单号引用。
    const shotRecord = rows.find(
      r =>
        r &&
        (r.type === 'import' || r.type === 'render') &&
        r.shot === shot &&
        Array.isArray(r.files) &&
        r.files.some(
          f =>
            typeof f?.sha256 === 'string' &&
            f.sha256.trim().toLowerCase() === info.actualCutSha &&
            (!f.path || sameRealPath(dir, f.path, info.cutReal)),
        ),
    );
    const hasDualEvidence =
      findShotDualSpliceMatch(dir, shot, info.cutAbs, info.actualCutSha, ownedSets, shotRecord) ||
      (Boolean(shotRecord) &&
        draftEntries.every(item => item.order_id && noteHasExactOrderToken(shotRecord.note, item.order_id)));
    if (!hasDualEvidence) {
      pushIssue(
        'CUT_ORDER_MISMATCH',
        `双源镜 ${shot} 入剪片段 ${e.cut_file} 不属于本镜两份映射原稿的拼接来路`,
      );
    }
  }
  return issues;
}

// 按已登记 legacy_map 快照复核指定镜头集合的当前入剪文件指纹与来路（reply / upgrade 共用，不读外部 CSV）。
function verifyLegacySnapshotCuts(dir, rows, legacyMap, shots) {
  const shotSet = new Set((shots || []).filter(Boolean));
  if (shotSet.size === 0) return;
  const entriesByShot = new Map();
  for (const e of legacyMap.entries || []) {
    if (!e?.shot || !shotSet.has(e.shot)) continue;
    if (!entriesByShot.has(e.shot)) entriesByShot.set(e.shot, []);
    entriesByShot.get(e.shot).push(e);
  }
  if (entriesByShot.size === 0) return;
  const baseLineageIndex = buildLineageIndex(rows);
  const spliceLineage = loadSpliceLineage(dir, baseLineageIndex);
  const ctx = {
    baseLineageIndex,
    spliceLineage,
    ownedShasByOrder: new Map(),
  };
  for (const [shot, shotEntries] of entriesByShot.entries()) {
    const issues = verifyShotCutLineage(dir, rows, shot, shotEntries, ctx);
    requireOrder(issues.length === 0, issues.map(i => i.message).join('；'));
  }
}

function assertLegacySegmentsMatchBoard(legacyMap, built) {
  const mapSegByShot = new Map();
  for (const seg of legacyMap.production_segments || []) {
    for (const shot of seg.shots || []) {
      mapSegByShot.set(shot, String(seg.segment));
    }
  }
  for (const e of legacyMap.entries || []) {
    if (e?.shot && e?.prod_segment !== undefined && e?.prod_segment !== null) {
      mapSegByShot.set(e.shot, String(e.prod_segment));
    }
  }
  for (const [shot, segId] of built.segByShot.entries()) {
    requireOrder(
      mapSegByShot.get(shot) === segId,
      `定稿分段已变更（镜头 ${shot} 归属第 ${segId} 段，与旧片迁入映射不符），映射已失效`,
    );
  }
  for (const [shot, segId] of mapSegByShot.entries()) {
    const boardSeg = built.segByShot.get(shot);
    requireOrder(
      boardSeg === segId,
      boardSeg
        ? `定稿分段已变更（镜头 ${shot} 已改至第 ${boardSeg} 段，原映射为第 ${segId} 段），映射已失效`
        : `定稿分段已变更（镜头 ${shot} 已从定稿分镜移除），映射已失效`,
    );
  }
}

function verifyLegacyManifestUnchanged(dir, legacyMap) {
  if (!legacyMap?.manifest_path) return;
  const manifestAbs = isAbsolute(legacyMap.manifest_path)
    ? resolve(legacyMap.manifest_path)
    : resolve(dir, legacyMap.manifest_path);
  requireOrder(
    existsSync(manifestAbs) && statSync(manifestAbs).isFile(),
    '原卡清单文件缺失，旧片迁入映射失效',
  );
  requireOrder(
    sha256File(manifestAbs) === legacyMap.manifest_sha256,
    '原卡清单已变更（卡已换版），旧片迁入映射失效',
  );
}

function resolveLegacyVideo(dir, videoPath, manifestPath) {
  requireOrder(typeof videoPath === 'string' && videoPath.trim(), '缺少预览视频');
  const realDir = realpathSync(dir);
  const candidates = [resolve(dir, videoPath)];
  if (manifestPath) {
    const manifestDir = dirname(resolve(manifestPath));
    candidates.push(resolve(manifestDir, videoPath));
    candidates.push(resolve(manifestDir, basename(videoPath)));
  }
  for (const file of candidates) {
    if (existsSync(file) && isInsideDir(realDir, realpathSync(file)) && statSync(file).isFile()) {
      return file;
    }
  }
  requireOrder(false, '预览视频不存在或超出片子目录');
}

function requireLegacy(dir, rows) {
  const film = readFilm(dir);
  const legacyMap = getLatestLegacyMap(rows);
  const approvedFiles = findApprovedFiles(dir, film);
  if (!legacyMap) {
    requireOrder(
      !film.board &&
        !film.board_dir &&
        !film.board_path &&
        !rows.some(r => r.type === 'preview' && !r.legacy) &&
        approvedFiles.length === 0,
      '已有定稿分镜，请用 assemble --board',
    );
    return null;
  }
  const expectedVersion = normalizeBoardVersion(legacyMap.board_version);
  requireOrder(Boolean(expectedVersion), '旧片迁入映射缺少分镜版本');
  for (const approvedPath of approvedFiles) {
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(approvedPath, 'utf8'));
    } catch {
      requireOrder(false, '定稿分镜 approved.json 解析失败');
    }
    const actualVersion = extractApprovedVersion(approvedPath, parsed);
    requireOrder(Boolean(actualVersion), '定稿分镜缺少版本号，无法核对旧片迁入映射');
    requireOrder(
      actualVersion === expectedVersion,
      `分镜已换版（映射版本 ${expectedVersion}，当前分镜 ${actualVersion}），旧片迁入映射已失效`,
    );
    if (Array.isArray(parsed?.segments?.data)) {
      const built = buildSegByShot(parsed.segments.data);
      requireOrder(built.ok, built.reason || '定稿分镜分段无效');
      assertLegacySegmentsMatchBoard(legacyMap, built);
    }
  }
  verifyLegacyManifestUnchanged(dir, legacyMap);
  return legacyMap;
}

// 统一核对一张旧卡与已登记映射的一致性（reply / upgrade / 跨卡评估共用同一口径）。
function verifyLegacyCardAgainstMap(
  dir,
  rows,
  legacyMap,
  previewCard,
  { now, checkDraftExpiry = false, verifyCuts = false } = {},
) {
  verifyLegacyManifestUnchanged(dir, legacyMap);
  requireOrder(
    Boolean(previewCard && previewCard.legacy && previewCard.manifest_sha256 === legacyMap.manifest_sha256),
    '预览卡已换版，旧片映射失效',
  );
  const mappedCard = (legacyMap.cards || []).find(
    c =>
      c.segment === previewCard.segment &&
      c.card === previewCard.card &&
      c.sha256 === previewCard.sha256,
  );
  requireOrder(Boolean(mappedCard), '预览卡已换版，旧片映射失效');
  const latestLegacyPreview = rows.findLast(
    r => r.type === 'preview' && r.legacy && r.segment === mappedCard.segment,
  );
  requireOrder(latestLegacyPreview === previewCard, '旧片确认卡已替换');
  requireOrder(
    sha256File(legacyFile(dir, previewCard.video, '预览视频')) === previewCard.sha256,
    '预览卡文件已变更，卡已换版',
  );
  if (checkDraftExpiry) {
    for (const b of previewCard.bindings || []) {
      if (b.expires_utc != null) {
        requireOrder(timestamp(b.expires_utc) > now, `原稿已过期，不能登记通过回复（${b.shot}）`);
      }
      legacyDraft(rows, b.platform, b.shot, now);
    }
    for (const e of (legacyMap.entries || []).filter(item => item.kind === 'draft' && item.card === previewCard.card)) {
      if (e.expires_utc != null) {
        requireOrder(timestamp(e.expires_utc) > now, `原稿已过期，不能登记通过回复（${e.shot}）`);
      }
    }
  }
  if (verifyCuts) {
    const cardShots = [
      ...new Set(
        (legacyMap.entries || [])
          .filter(e => e.card === previewCard.card && e.card_segment === previewCard.segment)
          .map(e => e.shot),
      ),
    ];
    verifyLegacySnapshotCuts(dir, rows, legacyMap, cardShots);
  }
  return mappedCard;
}

// 统一核对单个旧片草稿与已登记映射的一致性（upgrade 入口调用）。
function verifyLegacyDraftEntry(dir, rows, legacyMap, previewCard, binding, now) {
  verifyLegacyCardAgainstMap(dir, rows, legacyMap, previewCard, { now, checkDraftExpiry: false });
  const mappedEntry = (legacyMap.entries || []).find(
    e =>
      e.kind === 'draft' &&
      e.order_id === binding.draft &&
      e.platform_draft_id === binding.platform &&
      e.shot === binding.shot &&
      e.card === previewCard.card &&
      e.card_segment === previewCard.segment,
  );
  requireOrder(Boolean(mappedEntry), '草稿不在旧片迁入映射中');
  if (mappedEntry.expires_utc) {
    requireOrder(timestamp(mappedEntry.expires_utc) > now, '原稿已过期，请重出');
  }
  const owned = collectOrderOwnedShas(dir, rows, binding.draft, binding.shot);
  const srcAbs = legacyFile(dir, mappedEntry.source_draft, '原稿文件');
  const actualSrcSha = sha256File(srcAbs);
  requireOrder(owned.has(actualSrcSha), '映射原稿不属于该草稿单的收取或裁帧来路');
  if (mappedEntry.source_sha256) {
    requireOrder(actualSrcSha === mappedEntry.source_sha256, '映射原稿文件已变更');
  }
  verifyLegacySnapshotCuts(dir, rows, legacyMap, [binding.shot]);
  return mappedEntry;
}

function parseCsvRows(text) {
  const clean = text.startsWith('\uFEFF') ? text.slice(1) : text;
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && clean[i + 1] === '\n') i += 1;
      row.push(field);
      if (row.some(cell => cell.trim() !== '')) rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.some(cell => cell.trim() !== '')) rows.push(row);
  }
  if (rows.length < 2) return [];
  const headers = rows[0].map(h => h.trim());
  return rows.slice(1).map((cols) => {
    const obj = {};
    for (let i = 0; i < headers.length; i += 1) {
      obj[headers[i]] = (cols[i] ?? '').trim();
    }
    return obj;
  });
}

function pickField(raw, keys) {
  for (const key of keys) {
    if (Object.hasOwn(raw, key) && raw[key] !== undefined && raw[key] !== null) {
      const val = String(raw[key]).trim();
      if (val !== '') return val;
    }
  }
  return '';
}

function normalizeMapRow(raw) {
  const cardSegment = pickField(raw, ['预览卡', 'card_segment', 'preview_card', 'card_name']);
  const card = pickField(raw, ['卡号', 'card', 'card_id', 'card_hash']).toLowerCase();
  const prodSegment = pickField(raw, ['制作段', 'prod_segment', 'production_segment', 'segment']);
  const shot = pickField(raw, ['镜号', 'shot', 'shot_id']);
  const cutFile = pickField(raw, ['入剪文件', 'cut_file', 'cut_clip', 'clip_file', 'file']);
  const cutSha = pickField(raw, ['入剪SHA256', 'cut_sha256', 'cut_sha', 'clip_sha256']).toLowerCase();
  const rawOrderId = pickField(raw, ['账本单号', 'order_id', 'draft_id', 'draft']);
  const platformDraftId = pickField(raw, ['平台草稿号', 'platform_draft_id', 'platform_id', 'message_id', 'platform']);
  const legacyPhase = pickField(raw, ['旧阶段', 'legacy_phase', 'phase']);
  const legacySegment = pickField(raw, ['旧段号', 'legacy_segment']);
  const expiresUtc = pickField(raw, ['保守截止北京时间', 'expires_utc', 'expires_at', 'deadline']);
  const sourceDraft = pickField(raw, ['原稿路径', 'source_draft', 'source_path']);
  const sourceSha = pickField(raw, ['原稿SHA256', 'source_sha256', 'source_sha']).toLowerCase();
  const explicitKind = pickField(raw, ['kind', '类型']).toLowerCase();
  const isLocal =
    explicitKind === 'local' ||
    (!platformDraftId && LOCAL_ORDER_SENTINELS.has(rawOrderId.toLowerCase()));

  return {
    kind: isLocal ? 'local' : 'draft',
    card_segment: cardSegment,
    card,
    prod_segment: prodSegment,
    shot,
    cut_file: cutFile,
    cut_sha256: cutSha,
    order_id: isLocal ? null : rawOrderId,
    platform_draft_id: isLocal ? null : platformDraftId,
    source_draft: isLocal ? null : sourceDraft,
    source_sha256: isLocal ? null : (sourceSha || null),
    expires_utc: isLocal ? null : (expiresUtc || null),
    ...(legacyPhase ? { legacy_phase: legacyPhase } : {}),
    ...(legacySegment ? { legacy_segment: legacySegment } : {}),
  };
}

function autoDiscoverLegacyMapPaths(dir, params = {}) {
  const cliBoardVersion = normalizeBoardVersion(params.boardVersion ?? params['board-version']);
  const vDir = cliBoardVersion && /^v\d+$/.test(cliBoardVersion) ? cliBoardVersion : 'v1';

  const resolveInput = (raw) => {
    if (!raw) return null;
    const fromCwd = resolve(raw);
    if (existsSync(fromCwd)) return fromCwd;
    const fromFilm = resolve(dir, raw);
    if (existsSync(fromFilm)) return fromFilm;
    return fromCwd;
  };

  let mapPath = resolveInput(params.map);
  if (!mapPath) {
    const candidates = [
      join(dir, 'review', 'film-roll', vDir, 'check', 'upgrade-map.csv'),
      join(dir, 'review', 'film-roll', 'v1', 'check', 'upgrade-map.csv'),
    ];
    mapPath = candidates.find(p => existsSync(p)) ?? null;
  }

  let manifestPath = resolveInput(params.manifest);
  if (!manifestPath) {
    const candidates = [];
    if (mapPath) {
      candidates.push(resolve(dirname(mapPath), '..', 'archive', 'preview-cards.json'));
      candidates.push(resolve(dirname(mapPath), 'preview-cards.json'));
    }
    candidates.push(join(dir, 'review', 'film-roll', vDir, 'archive', 'preview-cards.json'));
    candidates.push(join(dir, 'review', 'film-roll', 'v1', 'archive', 'preview-cards.json'));
    manifestPath = candidates.find(p => existsSync(p)) ?? null;
  }

  let hintBoardVersion = null;
  const hintCandidates = [
    join(dir, 'review', 'film-roll', vDir, 'board', 'board.json'),
    join(dir, 'review', 'film-roll', vDir, 'check', 'readiness.json'),
    join(dir, 'review', 'film-roll', 'v1', 'board', 'board.json'),
    join(dir, 'review', 'film-roll', 'v1', 'check', 'readiness.json'),
  ];
  for (const hp of hintCandidates) {
    if (!existsSync(hp)) continue;
    try {
      const doc = JSON.parse(readFileSync(hp, 'utf8'));
      const v = normalizeBoardVersion(doc?.board_version ?? doc?.version);
      if (v) { hintBoardVersion = v; break; }
    } catch {
      // ignore invalid hint file
    }
  }

  return { mapPath, manifestPath, cliBoardVersion, hintBoardVersion };
}

function buildLegacyMapPlan(dir, rows, params = {}, now = Date.now()) {
  const issues = [];
  const addIssue = (code, message, extra = {}) => {
    issues.push({ code, message, ...extra });
  };

  const existingMap = getLatestLegacyMap(rows);
  const alreadyRegistered = Boolean(existingMap);
  const discovered = autoDiscoverLegacyMapPaths(dir, params);
  let { mapPath, manifestPath, cliBoardVersion, hintBoardVersion } = discovered;
  let mapDeclaredVersion = null;
  const declaredManifestSha = (params.manifestSha ?? params['manifest-sha'] ?? '').trim().toLowerCase() || null;

  let rawEntries = [];
  let mapSha = null;
  if (!mapPath || !existsSync(mapPath)) {
    addIssue('MISSING_MAP', '找不到旧片迁入映射文件（请提供 --map 或放在 review/film-roll/v1/check/upgrade-map.csv）');
  } else {
    const mapBytes = readFileSync(mapPath);
    mapSha = createHash('sha256').update(mapBytes).digest('hex');
    const text = mapBytes.toString('utf8');
    if (extname(mapPath).toLowerCase() === '.json') {
      try {
        const parsed = JSON.parse(text);
        if (Array.isArray(parsed)) {
          rawEntries = parsed;
        } else if (parsed && typeof parsed === 'object') {
          if (parsed.board_version !== undefined && parsed.board_version !== null && String(parsed.board_version).trim() !== '') {
            mapDeclaredVersion = normalizeBoardVersion(parsed.board_version);
          }
          if (!manifestPath && typeof parsed.manifest === 'string' && parsed.manifest.trim()) {
            const mp = isAbsolute(parsed.manifest) ? resolve(parsed.manifest) : resolve(dir, parsed.manifest);
            if (existsSync(mp)) manifestPath = mp;
          }
          rawEntries = Array.isArray(parsed.entries) ? parsed.entries : [];
        } else {
          addIssue('INVALID_MAP', '映射 JSON 必须是对象或数组');
        }
      } catch (err) {
        addIssue('INVALID_MAP', `映射 JSON 解析失败：${err.message}`);
      }
    } else {
      rawEntries = parseCsvRows(text);
    }
    if (rawEntries.length === 0) {
      addIssue('EMPTY_MAP', '映射文件没有任何有效条目');
    }
  }

  const film = existsSync(join(dir, 'film.json')) ? readFilm(dir) : {};
  const approvedFiles = findApprovedFiles(dir, film);
  const approvedVersions = [];
  for (const ap of approvedFiles) {
    try {
      const parsed = JSON.parse(readFileSync(ap, 'utf8'));
      const actualVer = extractApprovedVersion(ap, parsed);
      if (!actualVer) {
        addIssue('MISSING_APPROVED_VERSION', `定稿分镜缺少版本号：${toPosixRel(dir, ap)}`);
      } else {
        approvedVersions.push({ path: toPosixRel(dir, ap), version: actualVer });
      }
    } catch {
      addIssue('INVALID_APPROVED', `定稿分镜解析失败：${toPosixRel(dir, ap)}`);
    }
  }

  if (cliBoardVersion && mapDeclaredVersion && cliBoardVersion !== mapDeclaredVersion) {
    addIssue(
      'BOARD_VERSION_CONFLICT',
      `参数分镜版本 ${cliBoardVersion} 与映射声明版本 ${mapDeclaredVersion} 不符`,
    );
  }
  const uniqueApprovedVers = Array.from(new Set(approvedVersions.map(a => a.version)));
  const boardVersion =
    cliBoardVersion ||
    mapDeclaredVersion ||
    hintBoardVersion ||
    (uniqueApprovedVers.length === 1 ? uniqueApprovedVers[0] : null);

  if (!boardVersion) {
    addIssue('MISSING_BOARD_VERSION', '缺少分镜版本号（请提供 --board-version 或确保分镜/approved.json 含版本）');
  } else {
    for (const av of approvedVersions) {
      if (av.version !== boardVersion) {
        addIssue('BOARD_VERSION_MISMATCH', `分镜已换版（映射版本 ${boardVersion}，当前分镜 ${av.version}）`);
      }
    }
  }

  const vDir = boardVersion && /^v\d+$/.test(boardVersion) ? boardVersion : 'v1';
  const boardSegments = loadBoardSegments(dir, film, vDir);
  if (boardSegments && !boardSegments.ok) {
    addIssue('INVALID_BOARD_SEGMENTS', `定稿分段定义无效（${boardSegments.source}）：${boardSegments.reason}`);
  }

  let manifestSha = declaredManifestSha;
  const manifestCardsBySegment = new Map();
  const manifestDraftsByCardShot = new Map();
  const manifestDraftShaByKey = new Map();
  const manifestLocalShots = new Set();
  const manifestAllDraftKeys = new Set();
  const cards = [];

  if (!manifestPath || !existsSync(manifestPath)) {
    addIssue('MISSING_MANIFEST', '找不到原卡清单文件（请提供 --manifest 或放在 review/film-roll/v1/archive/preview-cards.json）');
  } else {
    const manifestBytes = readFileSync(manifestPath);
    const actualManifestSha = createHash('sha256').update(manifestBytes).digest('hex');
    if (declaredManifestSha && declaredManifestSha !== actualManifestSha) {
      addIssue('MANIFEST_SHA_MISMATCH', `原卡清单指纹不符（期望 ${declaredManifestSha}，实测 ${actualManifestSha}）`);
    }
    manifestSha = actualManifestSha;
    let manifestDoc;
    try {
      manifestDoc = JSON.parse(manifestBytes.toString('utf8'));
    } catch (err) {
      addIssue('INVALID_MANIFEST', `原卡清单不是合法 JSON：${err.message}`);
      manifestDoc = null;
    }
    if (manifestDoc === null || typeof manifestDoc !== 'object' || Array.isArray(manifestDoc)) {
      if (!issues.some(i => i.code === 'INVALID_MANIFEST')) {
        addIssue('INVALID_MANIFEST', '原卡清单顶层必须是 JSON 对象');
      }
      manifestDoc = null;
    }
    if (manifestDoc) {
      if (!Array.isArray(manifestDoc.cards) || manifestDoc.cards.length === 0) {
        addIssue('EMPTY_MANIFEST', '原卡清单缺少 cards 数组');
      } else {
        const seenSegments = new Set();
        const seenCardIds = new Set();
        const seenManifestDraftOrders = new Set();
        const existingPreviewCardIds = new Set(rows.filter(r => r.type === 'preview').map(r => r.card));
        for (const c of manifestDoc.cards) {
          const rawSeg = c?.segment;
          const seg = typeof rawSeg === 'string' && rawSeg.trim() === rawSeg ? rawSeg : '';
          const rawSha = c?.sha256;
          if (!seg || seenSegments.has(seg)) {
            addIssue('BAD_CARD_SEGMENT', `原卡段号缺失、含首尾空白或重复：${String(rawSeg ?? '')}`);
            continue;
          }
          seenSegments.add(seg);
          // 与 registerLegacy 保持完全一致：清单 sha256 必须为严格小写 64 位十六进制，不做大小写宽容。
          if (typeof rawSha !== 'string' || !/^[0-9a-f]{64}$/.test(rawSha)) {
            addIssue('BAD_CARD_SHA', `原卡 ${seg} 缺少合法 64 位小写 SHA-256`);
            continue;
          }
          const sha = rawSha;
          const cardId = sha.slice(0, 12);
          if (seenCardIds.has(cardId)) {
            addIssue('DUPLICATE_CARD_ID', `原卡 12 位卡号重复：${cardId}`);
            continue;
          }
          if (!alreadyRegistered && existingPreviewCardIds.has(cardId)) {
            addIssue('DUPLICATE_PREVIEW_CARD', `原卡 ${seg}（${cardId}）已在账本中登记`);
          }
          seenCardIds.add(cardId);
          if (c.created_at !== undefined) {
            try {
              timestamp(c.created_at);
            } catch (err) {
              addIssue('BAD_CARD_CREATED_AT', `原卡 ${seg} created_at 非法：${err.message}`, { segment: seg });
            }
          }
          let resolvedVideoRel = c.video;
          try {
            const videoAbs = resolveLegacyVideo(dir, c.video, manifestPath);
            const actualVideoSha = sha256File(videoAbs);
            if (actualVideoSha !== sha) {
              addIssue('CARD_VIDEO_SHA_MISMATCH', `原卡 ${seg} 视频指纹不符（清单 ${sha}，实测 ${actualVideoSha}）`, { segment: seg, card: cardId });
            }
            resolvedVideoRel = toPosixRel(dir, videoAbs);
          } catch (err) {
            addIssue('CARD_VIDEO_MISSING', `原卡 ${seg} 预览视频不可用：${err.message}`, { segment: seg, card: cardId });
          }

          if (!Array.isArray(c.shots) || !Array.isArray(c.items) || c.shots.length === 0 || c.shots.length !== c.items.length) {
            addIssue('BAD_CARD_ITEMS', `原卡 ${seg} 镜头与 items 清单不完整`, { segment: seg });
            continue;
          }
          const cardInfo = {
            segment: seg,
            card: cardId,
            sha256: sha,
            video: resolvedVideoRel,
            shots: [...c.shots],
          };
          cards.push(cardInfo);
          manifestCardsBySegment.set(seg, cardInfo);

          for (let i = 0; i < c.items.length; i += 1) {
            const item = c.items[i];
            if (!item || typeof item.shot !== 'string' || !item.shot.trim() || item.shot !== c.shots[i] || !Array.isArray(item.mivo_drafts)) {
              addIssue('BAD_CARD_ITEM', `原卡 ${seg} 第 ${i + 1} 项镜头与草稿清单不符`, { segment: seg });
              continue;
            }
            const key = `${seg}|${item.shot}`;
            if (item.mivo_drafts.length === 0) {
              manifestLocalShots.add(key);
            } else {
              const idSet = new Set();
              for (const d of item.mivo_drafts) {
                const rawMid = d?.message_id;
                // 与 legacyDraft 保持完全一致：平台号不得含首尾空白。
                if (typeof rawMid !== 'string' || !rawMid || rawMid.trim() !== rawMid) {
                  addIssue('BAD_MANIFEST_DRAFT', `原卡 ${seg} 镜头 ${item.shot} 平台草稿号缺失或含首尾空白`);
                  continue;
                }
                const mid = rawMid;
                let draftSource = null;
                try {
                  draftSource = legacyDraft(rows, mid, item.shot, now);
                  if (seenManifestDraftOrders.has(draftSource.order_id)) {
                    addIssue('DUPLICATE_MANIFEST_DRAFT', `原卡清单草稿重复：${draftSource.order_id}`, { segment: seg, shot: item.shot });
                  }
                  seenManifestDraftOrders.add(draftSource.order_id);
                } catch (err) {
                  addIssue('INVALID_MANIFEST_DRAFT', `原卡 ${seg} 镜头 ${item.shot} 清单草稿校验失败：${err.message}`, { segment: seg, shot: item.shot });
                }
                let mSrcSha = null;
                try {
                  const mSrcAbs = legacyFile(dir, d?.source_draft, '草稿文件');
                  mSrcSha = sha256File(mSrcAbs);
                  if (draftSource) {
                    const owned = collectOrderOwnedShas(dir, rows, draftSource.order_id, item.shot);
                    if (!owned.has(mSrcSha)) {
                      addIssue(
                        'MANIFEST_SOURCE_ORDER_MISMATCH',
                        `原卡 ${seg} 镜头 ${item.shot} 清单草稿文件不属于账本单号 ${draftSource.order_id}`,
                        { segment: seg, shot: item.shot, order_id: draftSource.order_id },
                      );
                    }
                  }
                } catch (err) {
                  addIssue('MANIFEST_SOURCE_MISSING', `原卡 ${seg} 镜头 ${item.shot} 清单${err.message}`, { segment: seg, shot: item.shot });
                }
                if (d?.expires_utc != null) {
                  try {
                    if (timestamp(d.expires_utc) <= now) {
                      addIssue('MANIFEST_DRAFT_EXPIRED', `原卡 ${seg} 镜头 ${item.shot} 清单草稿已过期（截止 ${d.expires_utc}）`, { segment: seg, shot: item.shot });
                    }
                  } catch (err) {
                    addIssue('BAD_MANIFEST_EXPIRES', `原卡 ${seg} 镜头 ${item.shot} 清单截止时间非法：${err.message}`, { segment: seg, shot: item.shot });
                  }
                }
                idSet.add(mid);
                const draftKey = `${seg}|${item.shot}|${mid}`;
                manifestAllDraftKeys.add(draftKey);
                if (mSrcSha) manifestDraftShaByKey.set(draftKey, mSrcSha);
              }
              manifestDraftsByCardShot.set(key, idSet);
            }
          }
        }
      }
    }
  }

  const entries = [];
  const seenOrderIds = new Set();
  const seenPlatformIds = new Set();
  const coveredCardSegments = new Set();
  const coveredDraftKeys = new Set();
  const coveredLocalKeys = new Set();
  const coveredBoardShots = new Set();
  const shotDraftEntries = new Map();
  const shotAllEntries = new Map();
  const ownedShasByOrder = new Map();
  const validDraftOrders = new Set();
  const prodSegMap = new Map();

  for (let i = 0; i < rawEntries.length; i += 1) {
    const entry = normalizeMapRow(rawEntries[i]);
    const rowLabel = `第 ${i + 1} 行（${entry.shot || '未知镜'}）`;

    if (!entry.card_segment || !CARD_ID_RE.test(entry.card) || !entry.prod_segment || !entry.shot) {
      addIssue('BAD_MAP_ROW', `${rowLabel} 缺少预览卡、12 位卡号、制作段或镜号`);
      continue;
    }

    if (boardSegments?.ok) {
      const expectedSeg = boardSegments.segByShot.get(entry.shot);
      if (!expectedSeg) {
        addIssue('SHOT_NOT_IN_BOARD', `${rowLabel} 镜头 ${entry.shot} 不在定稿分段中`, { shot: entry.shot });
      } else if (expectedSeg !== entry.prod_segment) {
        addIssue(
          'PROD_SEGMENT_MISMATCH',
          `${rowLabel} 制作段 ${entry.prod_segment} 与定稿分段 ${expectedSeg} 不符`,
          { shot: entry.shot, expected_segment: expectedSeg, actual_segment: entry.prod_segment },
        );
      } else {
        coveredBoardShots.add(entry.shot);
      }
    }

    const cardInfo = manifestCardsBySegment.get(entry.card_segment);
    if (manifestCardsBySegment.size > 0) {
      if (!cardInfo) {
        addIssue('UNKNOWN_CARD_SEGMENT', `${rowLabel} 预览卡 ${entry.card_segment} 不在原卡清单中`);
      } else {
        if (cardInfo.card !== entry.card) {
          addIssue('CARD_ID_MISMATCH', `${rowLabel} 卡号 ${entry.card} 与原卡 ${entry.card_segment} 指纹 ${cardInfo.card} 不符`);
        }
        if (!cardInfo.shots.includes(entry.shot)) {
          addIssue('SHOT_NOT_IN_CARD', `${rowLabel} 镜头 ${entry.shot} 不在原卡 ${entry.card_segment} 清单中`);
        }
        coveredCardSegments.add(entry.card_segment);
      }
    }

    if (!shotAllEntries.has(entry.shot)) shotAllEntries.set(entry.shot, []);
    shotAllEntries.get(entry.shot).push({ ...entry, _rowLabel: rowLabel });

    if (entry.kind === 'local') {
      const localKey = `${entry.card_segment}|${entry.shot}`;
      if (manifestCardsBySegment.size > 0 && !manifestLocalShots.has(localKey)) {
        addIssue('LOCAL_SHOT_MISMATCH', `${rowLabel} 标记为本机镜，但原卡清单中存在平台草稿`);
      }
      coveredLocalKeys.add(localKey);
    } else {
      let validDraftOrder = false;
      if (!entry.order_id || !entry.platform_draft_id) {
        addIssue('MISSING_DRAFT_IDS', `${rowLabel} 缺少账本单号或平台草稿号`, { shot: entry.shot });
      } else {
        if (seenOrderIds.has(entry.order_id)) {
          addIssue('DUPLICATE_ORDER_ID', `${rowLabel} 账本单号重复：${entry.order_id}`, { shot: entry.shot });
        }
        seenOrderIds.add(entry.order_id);
        if (seenPlatformIds.has(entry.platform_draft_id)) {
          addIssue('DUPLICATE_PLATFORM_ID', `${rowLabel} 平台草稿号重复：${entry.platform_draft_id}`, { shot: entry.shot });
        }
        seenPlatformIds.add(entry.platform_draft_id);

        try {
          const source = legacyDraft(rows, entry.platform_draft_id, entry.shot, now);
          if (source.order_id !== entry.order_id) {
            addIssue('ORDER_ID_MISMATCH', `${rowLabel} 平台草稿号对应的账本单号为 ${source.order_id}，与映射 ${entry.order_id} 不符`, { shot: entry.shot });
          } else {
            validDraftOrder = true;
          }
        } catch (err) {
          addIssue('INVALID_LEGACY_DRAFT', `${rowLabel} ${err.message}`, { shot: entry.shot, order_id: entry.order_id });
        }

        if (manifestCardsBySegment.size > 0) {
          const allowedSet = manifestDraftsByCardShot.get(`${entry.card_segment}|${entry.shot}`);
          if (!allowedSet || !allowedSet.has(entry.platform_draft_id)) {
            addIssue('DRAFT_NOT_IN_MANIFEST', `${rowLabel} 平台草稿号不在原卡 ${entry.card_segment} 清单中`, { shot: entry.shot });
          } else {
            coveredDraftKeys.add(`${entry.card_segment}|${entry.shot}|${entry.platform_draft_id}`);
          }
        }
      }

      const ownedShas = validDraftOrder
        ? collectOrderOwnedShas(dir, rows, entry.order_id, entry.shot)
        : new Set();
      if (validDraftOrder) {
        validDraftOrders.add(entry.order_id);
        ownedShasByOrder.set(entry.order_id, ownedShas);
      }

      if (!entry.source_draft) {
        addIssue('MISSING_SOURCE_DRAFT', `${rowLabel} 缺少原稿路径`, { shot: entry.shot });
      } else {
        try {
          const srcAbs = legacyFile(dir, entry.source_draft, '原稿文件');
          const actualSrcSha = sha256File(srcAbs);
          if (entry.source_sha256) {
            if (!SHA256_HEX_RE.test(entry.source_sha256)) {
              addIssue('BAD_SOURCE_SHA', `${rowLabel} 原稿 SHA-256 格式非法`, { shot: entry.shot });
            } else if (actualSrcSha !== entry.source_sha256) {
              addIssue('SOURCE_SHA_MISMATCH', `${rowLabel} 原稿指纹不符（映射 ${entry.source_sha256}，实测 ${actualSrcSha}）`, { shot: entry.shot });
            }
          } else {
            entry.source_sha256 = actualSrcSha;
          }
          if (validDraftOrder && !ownedShas.has(actualSrcSha)) {
            addIssue(
              'SOURCE_ORDER_MISMATCH',
              `${rowLabel} 原稿 ${entry.source_draft} 不属于账本单号 ${entry.order_id} 的收取/裁帧来路`,
              { shot: entry.shot, order_id: entry.order_id },
            );
          }
          const manifestDraftSha = manifestDraftShaByKey.get(
            `${entry.card_segment}|${entry.shot}|${entry.platform_draft_id}`,
          );
          if (manifestDraftSha && actualSrcSha !== manifestDraftSha) {
            addIssue(
              'MANIFEST_MAP_SOURCE_MISMATCH',
              `${rowLabel} 映射原稿指纹（${actualSrcSha}）与原卡清单草稿文件指纹（${manifestDraftSha}）不符`,
              { shot: entry.shot, order_id: entry.order_id },
            );
          }
        } catch (err) {
          addIssue('SOURCE_FILE_MISSING', `${rowLabel} ${err.message}`, { shot: entry.shot });
        }
      }

      if (!entry.expires_utc) {
        addIssue('MISSING_EXPIRES', `${rowLabel} 缺少原稿截止时间`, { shot: entry.shot });
      } else {
        try {
          if (timestamp(entry.expires_utc) <= now) {
            addIssue('DRAFT_EXPIRED', `${rowLabel} 原稿已过期（截止 ${entry.expires_utc}）`, { shot: entry.shot });
          }
        } catch (err) {
          addIssue('BAD_EXPIRES', `${rowLabel} 截止时间非法：${err.message}`, { shot: entry.shot });
        }
      }

      if (!shotDraftEntries.has(entry.shot)) shotDraftEntries.set(entry.shot, []);
      shotDraftEntries.get(entry.shot).push(entry);
    }

    if (!prodSegMap.has(entry.prod_segment)) {
      prodSegMap.set(entry.prod_segment, {
        segment: entry.prod_segment,
        shots: [],
        cards: [],
        card_segments: [],
      });
    }
    const segInfo = prodSegMap.get(entry.prod_segment);
    if (!segInfo.shots.includes(entry.shot)) segInfo.shots.push(entry.shot);
    if (!segInfo.cards.includes(entry.card)) segInfo.cards.push(entry.card);
    if (!segInfo.card_segments.includes(entry.card_segment)) segInfo.card_segments.push(entry.card_segment);

    entries.push(entry);
  }

  // 核对入剪片段指纹与源单号同源（单源/双源/本机镜复用同一核心核验函数）
  const baseLineageIndex = buildLineageIndex(rows);
  const spliceLineage = loadSpliceLineage(dir, baseLineageIndex);
  const cutCheckCtx = { baseLineageIndex, spliceLineage, ownedShasByOrder, validDraftOrders };
  for (const [shot, list] of shotAllEntries.entries()) {
    for (const issue of verifyShotCutLineage(dir, rows, shot, list, cutCheckCtx)) {
      const { code, message, ...extra } = issue;
      addIssue(code, message, extra);
    }
  }

  if (boardSegments?.ok) {
    for (const [shot, segId] of boardSegments.segByShot.entries()) {
      if (!coveredBoardShots.has(shot)) {
        addIssue('UNCOVERED_BOARD_SHOT', `定稿制作段 ${segId} 的镜头 ${shot} 未被映射覆盖`, { shot, segment: segId });
      }
    }
  }

  for (const c of cards) {
    if (!coveredCardSegments.has(c.segment)) {
      addIssue('UNCOVERED_CARD', `原卡 ${c.segment}（${c.card}）未被映射覆盖`);
    }
  }
  for (const key of manifestAllDraftKeys) {
    if (!coveredDraftKeys.has(key)) {
      const [seg, shot] = key.split('|');
      addIssue('UNCOVERED_DRAFT', `原卡 ${seg} 镜头 ${shot} 有清单草稿未被映射覆盖`);
    }
  }
  for (const key of manifestLocalShots) {
    if (!coveredLocalKeys.has(key)) {
      const [seg, shot] = key.split('|');
      addIssue('UNCOVERED_LOCAL_SHOT', `原卡 ${seg} 本机镜 ${shot} 未被映射覆盖`);
    }
  }

  const productionSegments = Array.from(prodSegMap.values()).map(s => ({
    ...s,
    cross_card: s.cards.length > 1,
  }));

  const dualSourceShots = [];
  for (const [shot, list] of shotDraftEntries.entries()) {
    if (list.length > 1) {
      dualSourceShots.push({
        shot,
        order_ids: list.map(e => e.order_id),
        platform_draft_ids: list.map(e => e.platform_draft_id),
      });
    }
  }

  const nonLatestShots = [];
  for (const entry of entries) {
    if (entry.kind !== 'draft' || !entry.order_id) continue;
    const latestOrder = rows.findLast(
      r => r.type === 'order' && r.step === 'video' && r.shot === entry.shot && (!r.phase || r.phase === 'draft'),
    );
    if (latestOrder && latestOrder.order_id !== entry.order_id && !nonLatestShots.includes(entry.shot)) {
      nonLatestShots.push(entry.shot);
    }
  }

  const uniqueShots = new Set(entries.map(e => e.shot));
  const draftEntries = entries.filter(e => e.kind === 'draft');
  // 纯本机段也会有 local 映射行，但不承接旧草稿确认卡。
  const draftSegments = new Set(draftEntries.map(e => String(e.prod_segment)));
  if (rows.some(r => r.type === 'preview' && !r.legacy && [...draftSegments].some(seg => previewCoversSegment(r, seg)))) {
    addIssue('NON_LEGACY_PREVIEW', '映射视频段已有新流程预览卡，不可登记旧片迁入映射');
  }
  const localEntries = entries.filter(e => e.kind === 'local');

  let storedManifestPath = null;
  if (manifestPath && existsSync(manifestPath)) {
    const realDir = realpathSync(dir);
    const realManifest = realpathSync(manifestPath);
    storedManifestPath = isInsideDir(realDir, realManifest)
      ? toPosixRel(dir, manifestPath)
      : resolve(manifestPath);
  }

  const summary = {
    total_entries: entries.length,
    draft_entries: draftEntries.length,
    local_entries: localEntries.length,
    unique_shots: uniqueShots.size,
    cards: cards.length,
    production_segments: productionSegments.length,
    cross_card_segments: productionSegments.filter(s => s.cross_card).map(s => s.segment),
    dual_source_shots: dualSourceShots.map(s => s.shot),
    non_latest_shots: nonLatestShots,
    new_orders: 0,
  };

  return {
    ok: issues.length === 0,
    already_registered: alreadyRegistered,
    board_version: boardVersion,
    map_path: mapPath ? toPosixRel(dir, mapPath) : null,
    map_sha256: mapSha,
    manifest_path: storedManifestPath,
    manifest_sha256: manifestSha,
    summary,
    cards,
    production_segments: productionSegments,
    dual_source_shots: dualSourceShots,
    entries,
    issues,
  };
}

export function legacyMapAction(filmDir, params = {}, now = Date.now()) {
  const dir = resolve(filmDir);
  const ledgerPath = join(dir, 'orders.jsonl');
  const checkOnly = Boolean(params.check);
  if (checkOnly) {
    const ledgerShaBefore = existsSync(ledgerPath) ? sha256File(ledgerPath) : null;
    const rows = readOrders(dir);
    const ordersBefore = rows.filter(r => r.type === 'order').length;
    const plan = buildLegacyMapPlan(dir, rows, params, now);
    const ledgerShaAfter = existsSync(ledgerPath) ? sha256File(ledgerPath) : null;
    const ordersAfter = readOrders(dir).filter(r => r.type === 'order').length;
    plan.summary.new_orders = ordersAfter - ordersBefore;
    return {
      mode: 'check',
      ...plan,
      ledger_sha256_before: ledgerShaBefore,
      ledger_sha256_after: ledgerShaAfter,
      ledger_unchanged: ledgerShaBefore === ledgerShaAfter,
    };
  }
  return withOrderLock(dir, () => {
    const rows = readOrders(dir);
    const ordersBefore = rows.filter(r => r.type === 'order').length;
    requireLocalLedger(existsSync(join(dir, 'film.json')) ? readFilm(dir) : {}, rows);
    requireOrder(!getLatestLegacyMap(rows), '旧片迁入映射已登记，不可重复登记');
    const plan = buildLegacyMapPlan(dir, rows, params, now);
    if (!plan.ok) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'INVALID_LEGACY_MAP',
        plan.issues.map(i => i.message).join('；'),
        { issues: plan.issues, summary: plan.summary },
      );
    }
    const record = {
      type: 'legacy_map',
      schema: 1,
      board_version: plan.board_version,
      manifest_path: plan.manifest_path,
      manifest_sha256: plan.manifest_sha256,
      map_sha256: plan.map_sha256,
      cards: plan.cards,
      production_segments: plan.production_segments,
      entries: plan.entries,
      created_at: new Date(now).toISOString(),
    };
    const separator = existsSync(ledgerPath) && !readFileSync(ledgerPath, 'utf8').endsWith('\n') ? '\n' : '';
    appendFileSync(ledgerPath, `${separator}${JSON.stringify(record)}\n`, 'utf8');
    const ordersAfter = readOrders(dir).filter(r => r.type === 'order').length;
    plan.summary.new_orders = ordersAfter - ordersBefore;
    return {
      ok: true,
      mode: 'register',
      record,
      summary: plan.summary,
    };
  });
}

function legacyProductionGroup(map, segment) {
  const key = String(segment ?? '').trim();
  return (map.production_segments || []).find(s => String(s.segment) === key);
}

function evaluateLegacyProductionSegment(dir, rows, legacyMap, prodSegment) {
  const segKey = String(prodSegment ?? '').trim();
  const seg = legacyProductionGroup(legacyMap, segKey);
  if (!seg) {
    return {
      passed: false,
      segment: segKey,
      cross_card: false,
      covering_cards: [],
      passed_cards: [],
      missing_cards: [],
      invalid_cards: [],
      reason: `制作段 ${segKey} 不在旧片迁入映射中`,
    };
  }
  const covering = [];
  const passedCards = [];
  const missingCards = [];
  const invalidCards = [];

  try {
    verifyLegacyManifestUnchanged(dir, legacyMap);
  } catch (err) {
    return {
      passed: false,
      segment: seg.segment,
      cross_card: Boolean(seg.cross_card),
      covering_cards: [],
      passed_cards: [],
      missing_cards: [],
      invalid_cards: [{ segment: seg.segment, card: null, reason: err.message }],
      reason: err.message,
    };
  }

  // 若该制作段已开出新流程确认卡，旧卡不再有效（防止旧卡通过冒充新卡）。
  const newFlowCard = findLatestNonLegacyPreviewForSegment(rows, segKey);
  if (newFlowCard) {
    const reason = `制作段 ${seg.segment} 已进入新流程确认卡（${newFlowCard.card}），旧卡已替换`;
    return {
      passed: false,
      segment: seg.segment,
      cross_card: Boolean(seg.cross_card),
      covering_cards: [],
      passed_cards: [],
      missing_cards: [],
      invalid_cards: [{ segment: seg.segment, card: newFlowCard.card, reason }],
      reason,
    };
  }

  for (const cardId of seg.cards) {
    const mc = (legacyMap.cards || []).find(c => c.card === cardId);
    if (!mc) {
      invalidCards.push({ card: cardId, segment: null, reason: '映射缺少对应预览卡' });
      continue;
    }
    covering.push({ segment: mc.segment, card: mc.card });
    // 旧卡与新流程制作段分开查找：旧卡只按 legacy: true 匹配，不与同名数字新制作段碰撞。
    const latestPreview = rows.findLast(r => r.type === 'preview' && r.legacy && r.segment === mc.segment);
    if (
      !latestPreview ||
      latestPreview.card !== mc.card ||
      latestPreview.sha256 !== mc.sha256 ||
      latestPreview.manifest_sha256 !== legacyMap.manifest_sha256
    ) {
      invalidCards.push({
        segment: mc.segment,
        card: mc.card,
        reason: latestPreview ? `预览卡 ${mc.segment} 已换版` : `预览卡 ${mc.segment} 尚未登记`,
      });
      continue;
    }
    try {
      verifyLegacyCardAgainstMap(dir, rows, legacyMap, latestPreview, { checkDraftExpiry: false });
    } catch (err) {
      invalidCards.push({
        segment: mc.segment,
        card: mc.card,
        reason: err.message,
      });
      continue;
    }
    const passedReply = rows.some(
      r => r.type === 'reply' && r.card === mc.card && r.segment === mc.segment && r.decision === '通过',
    );
    if (!passedReply) {
      missingCards.push({ segment: mc.segment, card: mc.card });
    } else {
      passedCards.push({ segment: mc.segment, card: mc.card });
    }
  }

  const passed = missingCards.length === 0 && invalidCards.length === 0 && covering.length > 0;
  let reason = null;
  if (!passed) {
    if (invalidCards.length > 0) {
      reason = invalidCards.map(c => c.reason).join('；');
    } else if (seg.cross_card) {
      const allLabels = covering.map(c => c.segment).join('、');
      const missLabels = missingCards.map(c => `${c.segment}（${c.card}）`).join('、');
      reason = `制作段 ${seg.segment} 跨多张原卡（${allLabels}），仍有覆盖卡未通过：${missLabels}`;
    } else {
      const missLabels = missingCards.map(c => `${c.segment}（${c.card}）`).join('、');
      reason = `制作段 ${seg.segment} 覆盖卡尚未通过：${missLabels}`;
    }
  }

  return {
    passed,
    segment: seg.segment,
    cross_card: Boolean(seg.cross_card),
    covering_cards: covering,
    passed_cards: passedCards,
    missing_cards: missingCards,
    invalid_cards: invalidCards,
    reason,
  };
}

export function checkLegacyProductionSegment(filmDir, prodSegment) {
  const dir = resolve(filmDir);
  const rows = readOrders(dir);
  const legacyMap = requireLegacy(dir, rows);
  requireOrder(Boolean(legacyMap), '尚未登记旧片迁入映射');
  return evaluateLegacyProductionSegment(dir, rows, legacyMap, prodSegment);
}

// 新卡生成前没有旧卡通过记录。与 checkLegacyProductionSegment 共用分段和快照校验，
// 只取登记的入剪片段（双源镜只播放一次），用户确认仍由当前卡单独判定。
export function legacySegmentDrafts(dir, rows, segment, now = Date.now(), target = null) {
  if (!getLatestLegacyMap(rows)) return [];
  const map = requireLegacy(dir, rows);
  const group = legacyProductionGroup(map, segment);
  requireOrder(group, '制作段不在旧片迁入映射中 ' + segment);
  // 登记前允许主控明确选用非最新稿。登记后的本段返工单则取代该镜全部旧源。
  const replaced = new Set(rows.slice(rows.lastIndexOf(map) + 1)
    .filter(r => r.type === 'order' && r.phase === 'draft' && r.segment === segment)
    .map(r => r.shot));
  const entries = map.entries.filter(e => e.kind === 'draft' &&
    String(e.prod_segment) === String(segment) && !replaced.has(e.shot));
  verifyLegacySnapshotCuts(dir, rows, map, entries.map(e => e.shot));
  for (const e of entries) {
    const checkTime = target === null || target === e.order_id ? now : null;
    const source = legacyDraft(rows, e.platform_draft_id, e.shot, checkTime);
    requireOrder(source.order_id === e.order_id && group.shots.includes(e.shot), '草稿映射已变化 ' + e.shot);
    if (checkTime !== null) requireOrder(timestamp(e.expires_utc) > checkTime, '原稿已过期 ' + e.shot);
    const sha = sha256File(legacyFile(dir, e.source_draft, '原稿文件'));
    requireOrder(sha === e.source_sha256 && collectOrderOwnedShas(dir, rows, e.order_id, e.shot).has(sha),
      '映射原稿文件已变更 ' + e.shot);
  }
  return entries;
}

function mappedCardEntries(dir, rows, card, now, target = null) {
  if (!card?.legacy_map_sha256) return null;
  const legacyMap = getLatestLegacyMap(rows);
  requireOrder(legacyMap?.map_sha256 === card.legacy_map_sha256, '预览卡旧稿映射已变化');
  if (isFilmWidePreview(card)) {
    const segList = Array.isArray(card.segments) ? card.segments : [];
    const selected = target !== null
      ? segList.filter(s => Array.isArray(s?.drafts) && s.drafts.includes(target))
      : segList;
    requireOrder(selected.length > 0, '预览卡草稿与分段映射不符');
    const allEntries = [];
    for (const segEntry of selected) {
      const segId = String(segEntry.segment);
      const segDrafts = Array.isArray(segEntry.drafts) ? segEntry.drafts : [];
      const entries = legacyProductionGroup(legacyMap, segId)
        ? legacySegmentDrafts(dir, rows, segId, now, target)
        : [];
      const byId = new Map(entries.map(e => [e.order_id, e]));
      requireOrder(entries.every(e => segDrafts.includes(e.order_id)), '预览卡草稿与本段映射不符');
      for (const id of segDrafts) {
        if (byId.has(id)) continue;
        const current = latestDerivedDraft(dir, rows, card, id) ?? latestDraft(rows, id);
        requireOrder(String(current.segment) === segId, '返工草稿与本段不符');
      }
      allEntries.push(...entries);
    }
    return allEntries;
  }
  const entries = legacySegmentDrafts(dir, rows, card.segment, now, target);
  const byId = new Map(entries.map(e => [e.order_id, e]));
  requireOrder(entries.every(e => card.drafts.includes(e.order_id)), '预览卡草稿与本段映射不符');
  for (const id of card.drafts) {
    if (byId.has(id)) continue;
    const current = latestDerivedDraft(dir, rows, card, id) ?? latestDraft(rows, id);
    requireOrder(current.segment === card.segment, '返工草稿与本段不符');
  }
  return entries;
}

function legacyDraft(rows, platform, shot, now) {
  requireOrder(typeof platform === 'string' && platform.trim() === platform && platform, '缺少平台草稿号');
  // 早期直接用平台号作账本单号，已有显式映射时不得用本地号冒充平台号。
  const matches = rows.filter(r => r.type === 'collect' && (r.platform_order_id ?? r.order_id) === platform);
  requireOrder(matches.length === 1, '平台草稿号必须唯一对应一笔收取');
  const receipt = matches[0];
  const orders = rows.filter(r => r.type === 'order' && r.order_id === receipt.order_id);
  const source = orders[0];
  requireOrder(orders.length === 1 && source.order_id && source.step === 'video' && source.shot === shot &&
    (!receipt.shot || receipt.shot === shot) && (!source.phase || source.phase === 'draft') &&
    (!source.resolution || source.resolution === '480p') &&
    rows.filter(r => r.type === 'collect' && r.order_id === source.order_id).length === 1,
    '草稿单不唯一或不是该镜视频草稿');
  if (now === null) return source;
  const age = now - timestamp(source.created_at);
  requireOrder(age >= 0 && age < 14 * 86400000, '草稿过期或时间异常，请重出');
  return source;
}

function registerLegacy(dir, rows, manifest, sha, now) {
  const legacyMap = requireLegacy(dir, rows);
  requireOrder(typeof manifest === 'string' && existsSync(manifest), '需要 --manifest 清单');
  const bytes = readFileSync(manifest);
  requireOrder(createHash('sha256').update(bytes).digest('hex') === sha, '清单指纹不符');
  if (legacyMap) {
    verifyLegacyManifestUnchanged(dir, legacyMap);
    requireOrder(sha === legacyMap.manifest_sha256, '原卡清单指纹与旧片迁入映射不符（卡已换版）');
  }
  let data;
  try { data = JSON.parse(bytes); } catch { requireOrder(false, '清单不是合法 JSON'); }
  requireOrder(Array.isArray(data?.cards) && data.cards.length, '缺少预览卡');
  const seen = new Set();
  const segments = new Set();
  const cards = new Set(rows.filter(r => r.type === 'preview').map(r => r.card));
  const previews = data.cards.map(({segment, shots, items, video, sha256, created_at}) => {
    requireOrder(typeof segment === 'string' && segment.trim() && !segments.has(segment), '段号缺失或重复');
    segments.add(segment);
    const resolvedVideoAbs = legacyMap
      ? resolveLegacyVideo(dir, video, manifest)
      : legacyFile(dir, video, '预览视频');
    requireOrder(sha256File(resolvedVideoAbs) === sha256, '视频指纹不符');
    const storedVideo = existsSync(resolve(dir, video)) ? video : toPosixRel(dir, resolvedVideoAbs);
    const card = sha256.slice(0, 12);
    requireOrder(!cards.has(card), '卡号重复');
    cards.add(card);
    if (legacyMap) {
      const mappedCard = (legacyMap.cards || []).find(
        c => c.segment === segment && c.card === card && c.sha256 === sha256,
      );
      requireOrder(Boolean(mappedCard), '预览卡不在旧片迁入映射中或卡已换版');
    }
    if (created_at !== undefined) timestamp(created_at);
    requireOrder(Array.isArray(items) && items.length && Array.isArray(shots) && shots.length === items.length,
      '镜头清单不完整');
    const bindings = items.flatMap(({shot, mivo_drafts}, i) => {
      requireOrder(typeof shot === 'string' && shot.trim() && shot === shots[i] && Array.isArray(mivo_drafts),
        '镜头与草稿清单不符');
      return mivo_drafts.map(({message_id, source_draft, expires_utc}) => {
        const source = legacyDraft(rows, message_id, shot, now);
        requireOrder(!seen.has(source.order_id), '草稿重复');
        seen.add(source.order_id);
        const srcAbs = legacyFile(dir, source_draft, '草稿文件');
        const actualSrcSha = sha256File(srcAbs);
        if (expires_utc != null) requireOrder(timestamp(expires_utc) > now, '草稿过期');
        if (legacyMap) {
          const owned = collectOrderOwnedShas(dir, rows, source.order_id, shot);
          requireOrder(owned.has(actualSrcSha), '草稿文件不属于该账本单号的收取或裁帧来路');
          const mappedEntry = (legacyMap.entries || []).find(
            e =>
              e.kind === 'draft' &&
              e.card === card &&
              e.card_segment === segment &&
              e.shot === shot &&
              e.order_id === source.order_id &&
              e.platform_draft_id === message_id,
          );
          requireOrder(Boolean(mappedEntry), '草稿不在旧片迁入映射中');
          if (mappedEntry.source_sha256) {
            requireOrder(actualSrcSha === mappedEntry.source_sha256, '草稿文件指纹与旧片迁入映射不符');
          }
        }
        return {shot, draft:source.order_id, platform:message_id, source_draft, expires_utc};
      });
    });
    return {type:'preview', legacy:true, card, segment, shots, video:storedVideo, sha256, created_at,
      manifest_sha256:sha, drafts:bindings.map(b => b.draft), bindings};
  });
  // 全部核对完再在同一把订单锁下追加，保留旧账本的每一个字节。
  const ledger = join(dir, 'orders.jsonl');
  const separator = existsSync(ledger) && !readFileSync(ledger, 'utf8').endsWith('\n') ? '\n' : '';
  appendFileSync(ledger, separator + previews.map(p => JSON.stringify(p) + '\n').join(''));
  return {cards:previews};
}

function checkLegacySlots(dir, upgrades, source, platform, opts) {
  const prior = upgrades.filter(r => r.shot === source.shot);
  if (!prior.length) return;
  requireOrder(prior.length === 1, '本镜升档次数已用完');
  const {payload} = verifyGate(dir, 'scope', opts);
  requireOrder(payload.decision === 'pass', '改范围未通过');
  const slots = [];
  for (const entry of payload.files) {
    if (basename(entry.path) !== 'scope.json') continue;
    const file = legacyFile(dir, entry.path, '改范围文件');
    const bytes = readFileSync(file);
    requireOrder(createHash('sha256').update(bytes).digest('hex') === entry.sha256, '改范围文件指纹不符');
    const doc = JSON.parse(bytes);
    if (doc.version !== payload.version) continue;
    const changes = doc.upgrade_slot_adjustments?.adjustments ?? [];
    slots.push(...changes.filter(s => s.shot === source.shot));
  }
  const ids = slots[0]?.drafts?.map(d => d.message_id);
  requireOrder(slots.length === 1 && slots[0].upgrades_after === 2 && ids?.length === 2 &&
    new Set(ids).size === 2 && ids.includes(platform) && ids.includes(prior[0].platform_draft_id),
    '第二次升档须签批本镜次数和两条平台草稿号');
}

function checkReply(rows, card, reply, now = Date.now()) {
  const replies = rows.filter(r => r.type === 'reply');
  const sameMessage = replies.filter(r => r.message_id === reply.message_id);
  const filmWide = isFilmWidePreview(card);
  const cardSegSet = filmWide
    ? new Set((card.segments || []).map(s => String(s?.segment ?? '').trim()).filter(Boolean))
    : null;
  const overlapsSameMessage = sameMessage.some(r => {
    if (r.segment === card.segment) return true;
    if (filmWide) {
      if (r.scope === 'film' && Array.isArray(r.segments)) {
        return r.segments.some(seg => cardSegSet.has(String(seg)));
      }
      return cardSegSet.has(String(r.segment));
    }
    if (r.scope === 'film' && Array.isArray(r.segments)) {
      return r.segments.includes(String(card.segment));
    }
    return false;
  });
  requireOrder(!replies.some(r => r.card === card.card) && !overlapsSameMessage, '重复回复');

  if (filmWide) {
    requireOrder(card.created_at !== undefined, '确认卡缺少制卡时间');
    const cardCreatedMs = timestamp(card.created_at);
    if (!sameMessage.length && reply.sent_at === undefined) {
      requireOrder(now >= cardCreatedMs, '消息早于确认卡');
      return;
    }
    const sent = timestamp(reply.sent_at);
    for (const prior of sameMessage) {
      requireOrder(prior.sent_at === undefined || timestamp(prior.sent_at) === sent, '同一消息发送时间不一致');
      const priorCard = rows.findLast(r => r.type === 'preview' && r.card === prior.card);
      requireOrder(priorCard && priorCard.segment === prior.segment, '历史回复缺少对应确认卡');
      if (!priorCard.legacy || priorCard.created_at !== undefined)
        requireOrder(sent >= timestamp(priorCard.created_at), '消息早于历史确认卡');
    }
    requireOrder(sent >= cardCreatedMs, '消息早于确认卡');
    return;
  }

  if (!sameMessage.length && reply.sent_at === undefined) return;
  const sent = timestamp(reply.sent_at);
  // 首次登记可能没有发送时间，复用时须按原卡号补验所有已登记段。
  for (const prior of sameMessage) {
    requireOrder(prior.sent_at === undefined || timestamp(prior.sent_at) === sent, '同一消息发送时间不一致');
    const priorCard = rows.findLast(r => r.type === 'preview' && r.card === prior.card);
    requireOrder(priorCard && priorCard.segment === prior.segment, '历史回复缺少对应确认卡');
    if (!priorCard.legacy || priorCard.created_at !== undefined)
      requireOrder(sent >= timestamp(priorCard.created_at), '消息早于历史确认卡');
  }
  if ((!card.legacy && sameMessage.length) || card.created_at !== undefined)
    requireOrder(sent >= timestamp(card.created_at), '消息早于确认卡');
}

const INACTIVE_WORKER_STATUSES = new Set([
  'archived', 'closed', 'replaced', 'inactive', 'released', 'finished', 'removed',
]);
const MAKER_WORKER_ROLES = new Set(['make', 'art', 'story', 'tweak']);
const MAKER_MODEL_GROUPS = new Set(['video-make', 'video-art', 'video-story', 'video-tweak']);
const DEFAULT_UPGRADE_REMIND_MIN = 20;

function splitSessionAddress(address) {
  const raw = typeof address === 'string' ? address.trim() : '';
  if (!raw || raw.startsWith('::')) return { device: null, session: null };
  const idx = raw.indexOf('::');
  if (idx === -1) return { device: null, session: raw };
  const device = raw.slice(0, idx).trim() || null;
  const session = raw.slice(idx + 2).trim() || null;
  if (!device || !session) return { device: null, session: null };
  return { device, session };
}

function sameSessionAddress(leftRaw, rightRaw) {
  const left = splitSessionAddress(leftRaw);
  const right = splitSessionAddress(rightRaw);
  if (!left.session || !right.session || left.session !== right.session) return false;
  return !left.device || !right.device || left.device === right.device;
}

function workerCandidateAddresses(row) {
  const out = [];
  const rowDevice = typeof row?.device === 'string' && row.device.trim() ? row.device.trim() : null;
  for (const key of ['session_id', 'worker_id']) {
    const raw = typeof row?.[key] === 'string' ? row[key].trim() : '';
    if (!raw) continue;
    const parsed = splitSessionAddress(raw);
    if (!parsed.session) continue;
    out.push({ device: parsed.device || rowDevice, session: parsed.session, raw });
  }
  return out;
}

function workerMatchesAddress(address, row) {
  const req = splitSessionAddress(address);
  if (!req.session) return false;
  return workerCandidateAddresses(row).some(
    cand => cand.session === req.session && (!req.device || !cand.device || req.device === cand.device),
  );
}

function isWorkerActive(row) {
  if (!row || typeof row !== 'object') return false;
  if (row.type !== undefined && row.type !== 'worker') return false;
  if (row.archived === true) return false;
  const status = typeof row.status === 'string' ? row.status.trim().toLowerCase() : '';
  return !INACTIVE_WORKER_STATUSES.has(status);
}

function isMakerWorkerRow(row) {
  if (!isWorkerActive(row)) return false;
  const role = typeof row.role === 'string' ? row.role.trim().toLowerCase() : '';
  if (!MAKER_WORKER_ROLES.has(role)) return false;
  if (row.model_group !== undefined && row.model_group !== null && String(row.model_group).trim() !== '') {
    const group = String(row.model_group).trim().toLowerCase();
    if (!MAKER_MODEL_GROUPS.has(group)) return false;
  }
  if (Object.hasOwn(row, 'managed_by') && String(row.managed_by ?? '').trim() !== 'model-group') {
    return false;
  }
  return true;
}

function extractWorkerScope(row) {
  const hasSegment = Object.hasOwn(row, 'segment');
  const hasSegments = Object.hasOwn(row, 'segments');
  const hasShots = Object.hasOwn(row, 'shots');
  const hasExplicitScope = hasSegment || hasSegments || hasShots;
  const segments = new Set();
  if (hasSegment && (typeof row.segment === 'string' || typeof row.segment === 'number')) {
    const value = String(row.segment).trim();
    if (value) segments.add(value);
  }
  if (hasSegments && Array.isArray(row.segments)) {
    for (const item of row.segments) {
      if (typeof item === 'string' || typeof item === 'number') {
        const value = String(item).trim();
        if (value) segments.add(value);
      }
    }
  }
  const shots = new Set();
  if (hasShots && Array.isArray(row.shots)) {
    for (const item of row.shots) {
      if (typeof item === 'string' && item.trim()) shots.add(item.trim());
    }
  }
  return {
    hasExplicitScope,
    hasSegmentField: hasSegment || hasSegments,
    hasShotsField: hasShots,
    segments,
    shots,
  };
}

function readWorkersLedger(dir) {
  const path = join(dir, 'workers.jsonl');
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return { exists: false, rows: [] };
  requireOrder(stat.isFile() && stat.nlink === 1, 'workers.jsonl 必须是普通文件，不能是链接');
  let raw;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (err) {
    requireOrder(false, `读取 workers.jsonl 失败：${err.message}`);
  }
  const rows = [];
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      requireOrder(false, `workers.jsonl 第 ${i + 1} 行不是合法 JSON：${err.message}`);
    }
    requireOrder(Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed)), `workers.jsonl 第 ${i + 1} 行必须是对象`);
    rows.push(parsed);
  }
  return { exists: true, rows };
}

function addressesOverlap(leftCands, rightCands) {
  return leftCands.some(left =>
    rightCands.some(right =>
      left.session === right.session && (!left.device || !right.device || left.device === right.device),
    ),
  );
}

function foldWorkersLedger(workerRows) {
  const entries = [];
  for (const row of workerRows) {
    if (row.type !== undefined && row.type !== 'worker') continue;
    const cands = workerCandidateAddresses(row);
    if (!cands.length) continue;
    let matched = false;
    for (const entry of entries) {
      if (addressesOverlap(cands, entry.addresses)) {
        entry.row = row;
        for (const cand of cands) {
          if (!entry.addresses.some(a => a.session === cand.session && a.device === cand.device)) {
            entry.addresses.push(cand);
          }
        }
        matched = true;
      }
    }
    if (!matched) entries.push({ row, addresses: [...cands] });
  }
  return entries;
}

function latestWorkerForAddress(workerRows, address) {
  const req = splitSessionAddress(address);
  if (!req.session) return null;
  let latest = null;
  for (const entry of foldWorkersLedger(workerRows)) {
    if (entry.addresses.some(cand => cand.session === req.session && (!req.device || !cand.device || req.device === cand.device))) {
      latest = entry.row;
    }
  }
  return latest;
}

function activeWorkersList(workerRows) {
  return foldWorkersLedger(workerRows)
    .map(entry => entry.row)
    .filter(isWorkerActive);
}

function formatSessionAddress(device, session) {
  if (!session) return '';
  return device ? `${device}::${session}` : session;
}

function canonicalCandidateAddress(cand) {
  return formatSessionAddress(cand?.device || null, cand?.session || null);
}

function resolveCanonicalWorkerAddress(address, workerRow, { trustedFallbackAddress = '' } = {}) {
  const req = splitSessionAddress(address);
  if (!req.session || !workerRow) return null;
  const fallback = splitSessionAddress(trustedFallbackAddress);
  const fallbackDevice = fallback.session === req.session && fallback.device ? fallback.device : null;
  const cands = workerCandidateAddresses(workerRow);
  for (const cand of cands) {
    if (cand.session !== req.session) continue;
    const knownDevice = cand.device || fallbackDevice;
    if (req.device && knownDevice && req.device !== knownDevice) continue;
    // 禁止用未在 workers.jsonl 或已核实镜头/草稿归属中登记过的设备前缀覆写裸记录，防止错机叫醒。
    if (req.device && !knownDevice) continue;
    if (cand.device && fallbackDevice && cand.device !== fallbackDevice) continue;
    return formatSessionAddress(knownDevice, cand.session);
  }
  return null;
}

function resolveCanonicalDirectorAddress(dir, requestedOwner, directorSession) {
  if (!directorSession) return null;
  const req = splitSessionAddress(requestedOwner);
  const dirAddr = splitSessionAddress(directorSession);
  if (!req.session || !dirAddr.session || req.session !== dirAddr.session) return null;
  if (dirAddr.device) {
    if (req.device && req.device !== dirAddr.device) return null;
    return formatSessionAddress(dirAddr.device, dirAddr.session);
  }
  if (!req.device) {
    return dirAddr.session;
  }
  // film.json 主控为裸号而入参带设备前缀时，仅当 workers.jsonl 在册主控明确登记了该设备才放行。
  const { exists, rows } = readWorkersLedger(dir);
  if (!exists) return null;
  const latest = latestWorkerForAddress(rows, requestedOwner);
  if (!isWorkerActive(latest)) return null;
  const role = typeof latest.role === 'string' ? latest.role.trim().toLowerCase() : '';
  if (role !== 'lead' && role !== 'director') return null;
  return resolveCanonicalWorkerAddress(requestedOwner, latest);
}

function findExplicitScopeMakers(workerRows, ownerSegment, shotId) {
  if (!workerRows.length) return [];
  return activeWorkersList(workerRows).filter(row => {
    if (!isMakerWorkerRow(row)) return false;
    const scope = extractWorkerScope(row);
    if (!scope.hasExplicitScope) return false;
    if (scope.hasSegmentField && (!ownerSegment || !scope.segments.has(ownerSegment))) return false;
    if (scope.hasShotsField && (!shotId || !scope.shots.has(shotId))) return false;
    return scope.segments.size > 0 || scope.shots.size > 0;
  });
}

function resolveUpgradeOwner(dir, film, source, { requestedOwner, hasOwnerParam, shotId, ownerSegment, shotsById }) {
  const directorSession = typeof film?.director_session === 'string' ? film.director_session.trim() : '';
  if (!hasOwnerParam || requestedOwner === undefined) {
    return film?.director_session;
  }
  requireOrder(typeof requestedOwner === 'string' && requestedOwner.trim().length > 0, '升档发起会话 owner 不能为空');
  const trimmed = requestedOwner.trim();
  requireOrder(Boolean(splitSessionAddress(trimmed).session), '升档发起会话 owner 地址无效');

  if (directorSession && splitSessionAddress(trimmed).session === splitSessionAddress(directorSession).session) {
    const canonicalDirector = resolveCanonicalDirectorAddress(dir, trimmed, directorSession);
    requireOrder(Boolean(canonicalDirector), `发起会话主控设备前缀与已登记主控不符：${trimmed}`);
    return canonicalDirector;
  }

  const { exists, rows: workerRows } = readWorkersLedger(dir);
  requireOrder(exists, `发起会话未在 workers.jsonl 登记：${trimmed}`);
  const latest = latestWorkerForAddress(workerRows, trimmed);
  requireOrder(Boolean(latest), `发起会话未在 workers.jsonl 登记：${trimmed}`);
  requireOrder(isWorkerActive(latest), `发起会话已停用，不能发起升档：${trimmed}`);
  requireOrder(isMakerWorkerRow(latest), `发起会话不是有效制作会话，不能发起升档：${trimmed}`);

  const shotDoc = shotId ? shotsById.get(shotId) : null;
  const shotOwner = typeof shotDoc?.owner === 'string' ? shotDoc.owner.trim() : '';
  const draftOwner = typeof source?.owner === 'string' ? source.owner.trim() : '';
  const explicitMakers = findExplicitScopeMakers(workerRows, ownerSegment, shotId);
  const scope = extractWorkerScope(latest);
  const segLabel = ownerSegment || '未知';
  if (scope.hasExplicitScope) {
    const trustedFallbackAddress = (shotOwner && splitSessionAddress(shotOwner).session === splitSessionAddress(trimmed).session)
      ? shotOwner
      : ((draftOwner && splitSessionAddress(draftOwner).session === splitSessionAddress(trimmed).session) ? draftOwner : '');
    const canonicalMaker = resolveCanonicalWorkerAddress(trimmed, latest, { trustedFallbackAddress });
    requireOrder(Boolean(canonicalMaker), `发起会话设备前缀未在 workers.jsonl 核实：${trimmed}`);
    requireOrder(
      scope.segments.size > 0 || scope.shots.size > 0,
      `发起会话 ${trimmed} 在 workers.jsonl 中的分段范围为空，不能为分段 ${segLabel} 的镜头 ${shotId} 发起升档`,
    );
    if (scope.hasSegmentField) {
      requireOrder(
        Boolean(ownerSegment) && scope.segments.has(ownerSegment),
        `发起会话 ${trimmed} 属于分段 ${[...scope.segments].join(',') || '无'}，不能为分段 ${segLabel} 的镜头 ${shotId} 发起升档`,
      );
    }
    if (scope.hasShotsField) {
      requireOrder(
        Boolean(shotId) && scope.shots.has(shotId),
        `发起会话 ${trimmed} 负责镜头 ${[...scope.shots].join(',') || '无'}，不能为镜头 ${shotId} 发起升档`,
      );
    }
    return canonicalMaker;
  }

  requireOrder(
    explicitMakers.length === 0,
    `分段 ${segLabel} 的镜头 ${shotId} 已在 workers.jsonl 显式指派制作会话，未声明范围的会话 ${trimmed} 不能发起升档`,
  );

  if (shotOwner) {
    requireOrder(
      sameSessionAddress(trimmed, shotOwner),
      `发起会话 ${trimmed} 不是镜头 ${shotId}（分段 ${segLabel}）的归属制作会话`,
    );
    const canonicalMaker = resolveCanonicalWorkerAddress(trimmed, latest, { trustedFallbackAddress: shotOwner });
    requireOrder(Boolean(canonicalMaker), `发起会话设备前缀与已登记归属不符：${trimmed}`);
    return canonicalMaker;
  }

  if (draftOwner && sameSessionAddress(trimmed, draftOwner)) {
    const canonicalMaker = resolveCanonicalWorkerAddress(trimmed, latest, { trustedFallbackAddress: draftOwner });
    requireOrder(Boolean(canonicalMaker), `发起会话设备前缀与已登记归属不符：${trimmed}`);
    return canonicalMaker;
  }

  requireOrder(
    false,
    `无法从片子目录核实发起会话 ${trimmed} 属于分段 ${segLabel} 的镜头 ${shotId}（请在 workers.jsonl 登记 segment 或在 shots.json 登记镜头 owner）`,
  );
}

function upgradeRemindDueMs(upgradeOrder) {
  const createdMs = timestamp(upgradeOrder.created_at);
  const rawMin = Number(upgradeOrder.expect_min);
  const expectMin = Number.isFinite(rawMin) && rawMin > 0 ? rawMin : DEFAULT_UPGRADE_REMIND_MIN;
  return createdMs + expectMin * 60000;
}

function resolveWakeRole(target, directorSession) {
  if (!target) return 'director';
  if (directorSession && sameSessionAddress(target, directorSession)) return 'director';
  return 'owner';
}

function resolveUpgradeWakeTarget(upgradeOrder, film) {
  const rawOwner = typeof upgradeOrder?.owner === 'string' ? upgradeOrder.owner.trim() : '';
  const directorSession = typeof film?.director_session === 'string' ? film.director_session.trim() : '';
  const target = rawOwner || directorSession || null;
  return {
    owner: target,
    target,
    role: resolveWakeRole(target, directorSession),
  };
}

function resolveDraftWakeTarget(dir, film, source, { shotId, ownerSegment, shotsById }) {
  const directorSession = typeof film?.director_session === 'string' ? film.director_session.trim() : '';
  const draftOwner = typeof source?.owner === 'string' ? source.owner.trim() : '';
  const shotOwner = shotId && typeof shotsById.get(shotId)?.owner === 'string' ? shotsById.get(shotId).owner.trim() : '';
  let workerRows = [];
  try {
    const read = readWorkersLedger(dir);
    workerRows = read.rows;
  } catch {
    workerRows = [];
  }
  const resolveEligibleTarget = (addr, { trustedFallbackAddress = '' } = {}) => {
    if (!addr) return null;
    if (directorSession && splitSessionAddress(addr).session === splitSessionAddress(directorSession).session) {
      return resolveCanonicalDirectorAddress(dir, addr, directorSession);
    }
    if (!workerRows.length) return null;
    const latest = latestWorkerForAddress(workerRows, addr);
    if (!isMakerWorkerRow(latest)) return null;
    const scope = extractWorkerScope(latest);
    if (scope.hasExplicitScope) {
      const canonical = resolveCanonicalWorkerAddress(addr, latest);
      if (!canonical) return null;
      if (scope.hasSegmentField && (!ownerSegment || !scope.segments.has(ownerSegment))) return null;
      if (scope.hasShotsField && (!shotId || !scope.shots.has(shotId))) return null;
      return (scope.segments.size > 0 || scope.shots.size > 0) ? canonical : null;
    }
    return resolveCanonicalWorkerAddress(addr, latest, { trustedFallbackAddress });
  };

  // 与 resolveUpgradeOwner 共用同一显式范围名单与归属优先级：
  // 1) workers.jsonl 中显式声明本段/本镜范围的活跃制作会话（有显式指派时不再回落到旧 shots.owner/draftOwner）；
  // 2) 无显式指派时，按 shots.json 当前镜头 owner（保留设备前缀）；
  // 3) 仅当 shots.json 未写 owner 时，才回落到草稿原单 owner；
  // 4) 最后回落到现任主控。
  let target = null;
  const segMakers = findExplicitScopeMakers(workerRows, ownerSegment, shotId);
  if (segMakers.length > 0) {
    if (segMakers.length === 1) {
      const cands = workerCandidateAddresses(segMakers[0]);
      if (cands.length) {
        const fallbackAddr = (shotOwner && splitSessionAddress(shotOwner).session === cands[0].session)
          ? shotOwner
          : ((draftOwner && splitSessionAddress(draftOwner).session === cands[0].session) ? draftOwner : '');
        target = resolveCanonicalWorkerAddress(cands[0].raw, segMakers[0], { trustedFallbackAddress: fallbackAddr }) || canonicalCandidateAddress(cands[0]);
      }
    } else if (shotOwner) {
      const matched = segMakers.find(row => workerMatchesAddress(shotOwner, row));
      if (matched) {
        const cands = workerCandidateAddresses(matched);
        if (cands.length) {
          target = resolveCanonicalWorkerAddress(cands[0].raw, matched, { trustedFallbackAddress: shotOwner }) || canonicalCandidateAddress(cands[0]);
        }
      }
    }
  } else {
    if (shotOwner) {
      target = resolveEligibleTarget(shotOwner, { trustedFallbackAddress: shotOwner });
    }
    if (!target && !shotOwner && draftOwner) {
      target = resolveEligibleTarget(draftOwner, { trustedFallbackAddress: draftOwner });
    }
  }
  if (!target && directorSession) target = directorSession;
  if (!target && !directorSession && segMakers.length === 0 && !shotOwner && draftOwner) target = draftOwner;
  return {
    owner: target,
    target,
    role: resolveWakeRole(target, directorSession),
  };
}

function buildUpgradeReminderRecord(upgradeOrder, film, dueMs, { draftId } = {}) {
  const { owner, target, role } = resolveUpgradeWakeTarget(upgradeOrder, film);
  const shot = upgradeOrder.shot ?? null;
  const segment = upgradeOrder.segment ?? null;
  const resolvedDraft = draftId ?? upgradeOrder.draft_id ?? null;
  return {
    type: 'reminder',
    kind: 'upgrade_collect',
    order_id: upgradeOrder.order_id,
    draft_id: resolvedDraft,
    shot,
    segment,
    owner,
    target,
    role,
    due_at: new Date(dueMs).toISOString(),
    message: `升档单 ${upgradeOrder.order_id}（镜头 ${shot || '未知'}）已到预计收取时间，请由 ${target || '主控'} 收取 1080P 成片`,
  };
}

export function registerFilmPreview(dir, spec, now = Date.now()) {
  return withOrderLock(dir, () => {
    const rows = readOrders(dir);
    const filmDoc = existsSync(join(dir, 'film.json')) ? readFilm(dir) : {};
    requireLocalLedger(filmDoc, rows);
    requireOrder(spec && typeof spec === 'object' && !Array.isArray(spec), '全片确认卡参数无效');
    requireOrder(typeof spec.video === 'string' && spec.video.trim().length > 0, '全片确认卡缺少整片视频路径');
    requireOrder(typeof spec.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(spec.sha256.trim()), '全片确认卡缺少有效整片视频指纹');
    const videoRel = spec.video.trim();
    const videoSha = spec.sha256.trim().toLowerCase();
    const absVideo = checkedFile(dir, videoRel);
    requireOrder(sha256File(absVideo) === videoSha, '全片确认卡视频指纹不符');
    requireOrder(Array.isArray(spec.segments) && spec.segments.length > 0, '全片确认卡至少需要一个分段');

    const shotsById = loadShotsMapIfPresent(dir);
    const legacyMapSha = typeof spec.legacy_map_sha256 === 'string' && spec.legacy_map_sha256.trim()
      ? spec.legacy_map_sha256.trim().toLowerCase()
      : null;
    if (legacyMapSha) {
      requireOrder(getLatestLegacyMap(rows)?.map_sha256 === legacyMapSha, '全片确认卡旧稿映射已变化');
    }

    const seenSegments = new Set();
    const seenShots = new Set();
    const seenDrafts = new Set();
    const normalizedSegments = [];
    const allDrafts = [];
    const allRenders = [];
    const allDerives = [];

    for (const rawSeg of spec.segments) {
      requireOrder(rawSeg && typeof rawSeg === 'object' && !Array.isArray(rawSeg), '全片确认卡分段格式无效');
      const segId = typeof rawSeg.segment === 'string' ? rawSeg.segment.trim() : '';
      requireOrder(segId.length > 0 && segId !== 'all' && !seenSegments.has(segId), '全片确认卡段号缺失、非法或重复：' + segId);
      seenSegments.add(segId);
      requireOrder(typeof rawSeg.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(rawSeg.sha256.trim()), `第 ${segId} 段缺少有效指纹`);
      const segSha = rawSeg.sha256.trim().toLowerCase();

      requireOrder(Array.isArray(rawSeg.shots) && rawSeg.shots.length > 0, `第 ${segId} 段缺少镜头清单`);
      const segShots = [];
      for (const shot of rawSeg.shots) {
        const shotId = typeof shot === 'string' ? shot.trim() : '';
        requireOrder(shotId.length > 0 && !seenShots.has(shotId), `第 ${segId} 段镜头号缺失或重复：${shotId}`);
        seenShots.add(shotId);
        segShots.push(shotId);
      }

      const rawDrafts = Array.isArray(rawSeg.drafts) ? rawSeg.drafts : [];
      const rawRenders = Array.isArray(rawSeg.renders) ? rawSeg.renders : [];
      const rawDerives = Array.isArray(rawSeg.derives) ? rawSeg.derives : [];
      requireOrder(rawDrafts.length > 0 || rawRenders.length > 0, `第 ${segId} 段既无草稿也无本机渲染记录`);

      const latestLegacyMap = legacyMapSha ? getLatestLegacyMap(rows) : null;
      const mappedEntries = legacyMapSha && latestLegacyMap && legacyProductionGroup(latestLegacyMap, segId)
        ? legacySegmentDrafts(dir, rows, segId, null)
        : [];
      const mappedById = new Map(mappedEntries.map(e => [e.order_id, e]));
      const segShotSet = new Set(segShots);
      const segDrafts = [];
      for (const id of rawDrafts) {
        const draftId = typeof id === 'string' ? id.trim() : '';
        requireOrder(draftId.length > 0 && !seenDrafts.has(draftId), `第 ${segId} 段草稿单号缺失或重复：${draftId}`);
        seenDrafts.add(draftId);
        if (mappedById.has(draftId)) {
          requireOrder(segShotSet.has(mappedById.get(draftId).shot), `草稿 ${draftId} 不属于第 ${segId} 段镜头清单`);
          segDrafts.push(draftId);
          continue;
        }
        const deriveRef = rawDerives.find(d => d && d.source_order_id === draftId);
        if (deriveRef) {
          const draftRow = rows.find(r => r && r.type === 'order' && r.order_id === draftId && r.phase === 'draft');
          requireOrder(draftRow && draftRow.shot === deriveRef.shot && segShotSet.has(draftRow.shot) && String(draftRow.segment) === segId, `第 ${segId} 段派生源稿无效：${draftId}`);
          requireOrder(rows.some(r => r && r.type === 'collect' && r.order_id === draftId), `第 ${segId} 段派生源稿未收取：${draftId}`);
          const current = readNewShotDerive(dir, rows, deriveRef.shot, segId);
          requireOrder(
            current.found &&
              current.ok &&
              current.derive_record === deriveRef.derive_record &&
              current.derive_record_sha256 === deriveRef.derive_record_sha256 &&
              current.source_order_id === draftId &&
              current.output_sha256 === deriveRef.output_sha256,
            `第 ${segId} 段派生记录已变更：${deriveRef.shot}`,
          );
        } else {
          const draftRow = latestDraft(rows, draftId);
          requireOrder(
            (!draftRow.step || draftRow.step === 'video') &&
              segShotSet.has(draftRow.shot) &&
              String(draftRow.segment) === segId,
            `草稿 ${draftId} 不属于第 ${segId} 段或镜头清单不符`,
          );
        }
        segDrafts.push(draftId);
      }
      if (mappedEntries.length > 0) {
        requireOrder(mappedEntries.every(e => segDrafts.includes(e.order_id)), `第 ${segId} 段草稿与旧片映射不符`);
      }

      for (const ref of rawRenders) {
        checkFilmRenderSource(dir, latestRender(dir, rows, shotsById, ref));
      }

      allDrafts.push(...segDrafts);
      allRenders.push(...rawRenders);
      allDerives.push(...rawDerives);
      normalizedSegments.push({
        segment: segId,
        shots: segShots,
        drafts: segDrafts,
        ...(rawRenders.length ? { renders: rawRenders } : {}),
        ...(rawDerives.length ? { derives: rawDerives } : {}),
        sha256: segSha,
      });
    }

    const rawImages = Array.isArray(spec.images) ? spec.images : [];
    const normalizedImages = rawImages.map(img => {
      requireOrder(img && typeof img.file === 'string' && img.file.trim() && typeof img.sha256 === 'string', '确认卡参考图格式无效');
      const file = img.file.trim();
      const sha = img.sha256.trim().toLowerCase();
      requireOrder(sha256File(checkedFile(dir, file)) === sha, '确认卡参考图指纹不符：' + file);
      return { file, sha256: sha };
    });

    const candidateKey = typeof spec.candidate_key === 'string' && spec.candidate_key.trim()
      ? spec.candidate_key.trim()
      : null;

    const payloadShape = {
      video: videoRel,
      sha256: videoSha,
      segments: normalizedSegments,
      drafts: allDrafts,
      ...(allRenders.length ? { renders: allRenders } : {}),
      ...(allDerives.length ? { derives: allDerives } : {}),
      ...(legacyMapSha ? { legacy_map_sha256: legacyMapSha } : {}),
      ...(candidateKey ? { candidate_key: candidateKey } : {}),
      images: normalizedImages,
    };

    if (!spec.force) {
      const prev = findLatestFilmWidePreview(rows);
      if (
        prev &&
        !rows.some(r => r.type === 'reply' && r.card === prev.card) &&
        Array.isArray(prev.segments) &&
        prev.segments.every(s => findLatestNonLegacyPreviewForSegment(rows, s.segment) === prev)
      ) {
        const prevShape = {
          video: prev.video,
          sha256: prev.sha256,
          segments: prev.segments,
          drafts: prev.drafts,
          ...(Array.isArray(prev.renders) && prev.renders.length ? { renders: prev.renders } : {}),
          ...(Array.isArray(prev.derives) && prev.derives.length ? { derives: prev.derives } : {}),
          ...(prev.legacy_map_sha256 ? { legacy_map_sha256: prev.legacy_map_sha256 } : {}),
          ...(prev.candidate_key ? { candidate_key: prev.candidate_key } : {}),
          images: Array.isArray(prev.images) ? prev.images : [],
        };
        if (canonicalJson(prevShape) === canonicalJson(payloadShape)) {
          return { preview: prev, reused: true };
        }
      }
    }

    const existingCards = new Set(rows.filter(r => r.type === 'preview').map(r => r.card));
    let card = randomBytes(16).toString('hex');
    while (existingCards.has(card)) card = randomBytes(16).toString('hex');

    const preview = {
      type: 'preview',
      scope: 'film',
      card,
      segment: 'all',
      ...payloadShape,
      created_at: new Date(now).toISOString(),
    };
    appendOrderRecord(dir, preview);
    return { preview, reused: false };
  });
}

export function draftAction(dir, action, params = {}, now = Date.now(), opts = {}) {
  const { draft, order, owner, reply, manifest, 'manifest-sha':sha } = params;
  if (['upgrade','reply'].includes(action) && Object.hasOwn(params, 'remote'))
    return withOrderLock(dir, () => remoteLocked(dir, action, {orderId:order, remote:params.remote}, now));
  return withOrderLock(dir, () => {
    if (action === 'upgrade') requireRunning(dir);
    const rows = readOrders(dir);
    const filmDoc = existsSync(join(dir, 'film.json')) ? readFilm(dir) : {};
    requireLocalLedger(filmDoc, rows);
    const save = row => {
      const saved = {...row, created_at:new Date(now).toISOString()};
      appendOrderRecord(dir, saved);
      return saved;
    };
    if (action === 'legacy-preview') return registerLegacy(dir, rows, manifest, sha, now);
    if (action === 'remind') {
      const hasDraftParam = Object.hasOwn(params, 'draft') && draft !== undefined;
      const hasOrderParam = Object.hasOwn(params, 'order') && order !== undefined;
      const failed = new Set(rows.filter(r => r.type === 'fail').map(r => r.order_id));
      const collected = new Set(rows.filter(r => r.type === 'collect' || r.source === 'collect').map(r => r.order_id));
      if (!hasDraftParam && !hasOrderParam) {
        const pendingUpgrades = rows.filter(r => r.type === 'order' && r.phase === 'upgrade' &&
          !failed.has(r.order_id) && !collected.has(r.order_id));
        const reminders = [];
        const byTarget = new Map();
        for (const up of pendingUpgrades) {
          const due = upgradeRemindDueMs(up);
          if (now < due) continue;
          const item = buildUpgradeReminderRecord(up, filmDoc, due);
          delete item.type;
          reminders.push(item);
          const key = item.target ?? '';
          if (!byTarget.has(key)) {
            byTarget.set(key, {
              owner: item.owner,
              target: item.target,
              role: item.role,
              orders: [],
              shots: [],
            });
          }
          const group = byTarget.get(key);
          group.orders.push(item.order_id);
          if (item.shot && !group.shots.includes(item.shot)) group.shots.push(item.shot);
        }
        const targets = [...byTarget.entries()]
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([, group]) => group);
        return { ok: true, reminders, targets };
      }
      if (!hasDraftParam && hasOrderParam) {
        requireOrder(typeof order === 'string' && order.trim().length > 0, '升档单号不能为空');
        const targetOrderId = order.trim();
        const up = rows.findLast(r => r.type === 'order' && r.phase === 'upgrade' && r.order_id === targetOrderId);
        requireOrder(Boolean(up), '找不到对应升档单：' + targetOrderId);
        if (collected.has(up.order_id) || failed.has(up.order_id)) return null;
        const due = upgradeRemindDueMs(up);
        if (now < due || rows.some(r => r.type === 'reminder' && r.order_id === up.order_id)) return null;
        return save(buildUpgradeReminderRecord(up, filmDoc, due));
      }
      requireOrder(typeof draft === 'string' && draft.trim().length > 0, '草稿单号不能为空');
    }
    if (action === 'reply') {
      const requestedCardId = typeof reply?.card === 'string' ? reply.card.trim() : '';
      const matchedFilmCard = requestedCardId
        ? rows.findLast(r => isFilmWidePreview(r) && r.card === requestedCardId)
        : null;
      const wantsFilmReply = Boolean(
        matchedFilmCard || reply?.scope === 'film' || reply?.segment === 'all',
      );
      if (wantsFilmReply) {
        const card = matchedFilmCard ?? findLatestFilmWidePreview(rows);
        requireOrder(
          card &&
            reply?.role === 'user' &&
            typeof reply.message_id === 'string' &&
            reply.message_id.trim().length > 0 &&
            requestedCardId.length > 0 &&
            requestedCardId === card.card,
          '无对应确认卡',
        );
        requireOrder(reply.scope === undefined || reply.scope === 'film', '全片确认回复 scope 无效');
        requireOrder(
          reply.segment === undefined || reply.segment === 'all',
          `回复指向卡上没有的段：${reply.segment}`,
        );
        requireOrder(Array.isArray(card.segments) && card.segments.length > 0, '全片确认卡缺少分段清单');
        const cardSegIds = card.segments.map(s => String(s?.segment ?? '').trim());
        requireOrder(cardSegIds.every(Boolean), '全片确认卡段号无效');
        const cardSegSet = new Set(cardSegIds);
        requireOrder(
          cardSegIds.every(segId => findLatestNonLegacyPreviewForSegment(rows, segId) === card),
          '预览卡已换版，旧卡回复失效',
        );
        checkReply(rows, card, reply, now);

        if (reply.segments !== undefined) {
          requireOrder(Array.isArray(reply.segments) && reply.segments.length > 0, '回复分段列表无效');
          const seenReplySegs = new Set();
          for (const rawSeg of reply.segments) {
            const seg = typeof rawSeg === 'string' ? rawSeg.trim() : '';
            requireOrder(seg.length > 0 && !seenReplySegs.has(seg), `回复分段号无效或重复：${rawSeg}`);
            requireOrder(cardSegSet.has(seg), `回复指向卡上没有的段：${seg}`);
            seenReplySegs.add(seg);
          }
        }

        const draftList = Array.isArray(card.drafts) ? card.drafts : [];
        const renderList = Array.isArray(card.renders) ? card.renders : [];
        const shotsById = renderList.length ? loadShotsMapIfPresent(dir) : new Map();
        if (card.legacy_map_sha256) {
          mappedCardEntries(dir, rows, card, reply.decision === '通过' ? now : null);
        } else {
          for (const segEntry of card.segments) {
            for (const id of segEntry.drafts ?? []) {
              latestDerivedDraft(dir, rows, card, id) ?? latestDraft(rows, id);
            }
          }
        }
        for (const ref of renderList) {
          checkFilmRenderSource(dir, latestRender(dir, rows, shotsById, ref));
        }

        let approvedSegments = [];
        let redoSegments = [];
        let redoShots = [];
        if (reply.decision === '通过') {
          const hasRedoSegs = Array.isArray(reply.redo_segments) ? reply.redo_segments.length > 0 : reply.redo_segments !== undefined;
          const hasRedo = Array.isArray(reply.redo) ? reply.redo.length > 0 : reply.redo !== undefined;
          requireOrder(!hasRedoSegs && !hasRedo, '通过回复不能同时点名要改的分段或镜头');
          if (reply.segments !== undefined) {
            requireOrder(
              reply.segments.length === cardSegIds.length,
              '全片通过回复必须覆盖卡上全部分段，部分要改请使用「要改」并点名段号',
            );
          }
          approvedSegments = [...cardSegIds];
        } else if (reply.decision === '要改') {
          const rawRedoList = reply.redo_segments !== undefined ? reply.redo_segments : reply.redo;
          requireOrder(Array.isArray(rawRedoList) && rawRedoList.length > 0, '要改回复必须点名卡上的分段号');
          const seenRedo = new Set();
          for (const rawSeg of rawRedoList) {
            const seg = typeof rawSeg === 'string' ? rawSeg.trim() : '';
            requireOrder(seg.length > 0 && !seenRedo.has(seg), `点名要改的段号无效或重复：${rawSeg}`);
            requireOrder(cardSegSet.has(seg), `回复指向卡上没有的段：${seg}`);
            seenRedo.add(seg);
            redoSegments.push(seg);
          }
          const redoSegSet = new Set(redoSegments);
          const redoShotSet = new Set();
          for (const segEntry of card.segments) {
            if (!redoSegSet.has(String(segEntry.segment))) continue;
            for (const shotId of segEntry.shots ?? []) {
              if (!redoShotSet.has(shotId)) {
                redoShotSet.add(shotId);
                redoShots.push(shotId);
              }
            }
          }
          if (reply.redo_segments !== undefined && reply.redo !== undefined) {
            requireOrder(
              Array.isArray(reply.redo) &&
                reply.redo.every(item => typeof item === 'string' && (redoSegSet.has(item.trim()) || redoShotSet.has(item.trim()))),
              '要改回复的 redo 与 redo_segments 不一致',
            );
          }
          approvedSegments = cardSegIds.filter(seg => !redoSegSet.has(seg));
        } else {
          requireOrder(false, '需明确通过或点名要改的段号');
        }

        return save({
          type: 'reply',
          scope: 'film',
          card: card.card,
          segment: 'all',
          segments: cardSegIds,
          approved_segments: approvedSegments,
          redo_segments: redoSegments,
          drafts: draftList,
          ...(renderList.length ? { renders: renderList } : {}),
          ...(typeof reply.text === 'string' ? { text: reply.text } : {}),
          decision: reply.decision,
          message_id: reply.message_id,
          redo: redoShots,
          ...(reply.sent_at !== undefined ? { sent_at: reply.sent_at } : {}),
        });
      }

      const legacyMap = getLatestLegacyMap(rows);
      const latestNewCard = rows.findLast(r => r.type === 'preview' && !r.legacy && r.scope !== 'film' && r.segment === reply?.segment);
      const latestLegacyCard = rows.findLast(r => r.type === 'preview' && r.legacy && r.segment === reply?.segment);
      // 区分旧卡与新流程确认卡：旧卡身份按 legacy 标志 + 映射卡号单独匹配，不与同名数字新制作段碰撞。
      let card;
      if (legacyMap) {
        if (latestNewCard && reply?.card === latestNewCard.card) {
          card = latestNewCard;
        } else if (latestLegacyCard && (legacyMap.cards || []).some(c => c.card === reply?.card)) {
          card = latestLegacyCard;
        } else {
          card = latestNewCard ?? latestLegacyCard;
        }
      } else {
        card = rows.findLast(r => r.type === 'preview' && r.scope !== 'film' && r.segment === reply?.segment);
      }

      if (legacyMap && (!card || card.legacy)) {
        requireOrder(
          typeof reply?.card === 'string' && reply.card.trim(),
          '本人回复缺少卡号',
        );
        const mappedCard = (legacyMap.cards || []).find(c => c.card === reply.card);
        requireOrder(Boolean(mappedCard), `回复卡号不在旧片迁入映射中：${reply.card}`);
        verifyLegacyManifestUnchanged(dir, legacyMap);
        if (card) {
          requireOrder(
            card.segment === mappedCard.segment && card.card === mappedCard.card,
            '预览卡已换版，旧卡回复失效',
          );
          verifyLegacyCardAgainstMap(dir, rows, legacyMap, card, { now, checkDraftExpiry: false });
        }
      }
      requireOrder(card && reply?.role === 'user' && [reply.message_id, reply.card, reply.segment].every(
        value => typeof value === 'string' && value.trim()) && reply.card === card.card, '无对应确认卡');
      checkReply(rows, card, reply);
      if (card.legacy) {
        const activeMap = requireLegacy(dir, rows);
        requireOrder(typeof reply.text === 'string' && reply.text.includes(card.card), '本人回复原文缺少卡号');
        // 整卡过期与入剪快照校验仅用于已登记迁入映射的片；无映射旧片保持原有按单草稿校验行为。
        if (activeMap && reply.decision === '通过') {
          verifyLegacyCardAgainstMap(dir, rows, activeMap, card, {
            now,
            checkDraftExpiry: true,
            verifyCuts: true,
          });
        }
      }
      const draftList = Array.isArray(card.drafts) ? card.drafts : [];
      const renderList = Array.isArray(card.renders) ? card.renders : [];
      const shotsById = renderList.length ? loadShotsMapIfPresent(dir) : new Map();
      const mapped = mappedCardEntries(dir, rows, card, reply.decision === '通过' ? now : null);
      const shots = card.legacy
        ? card.shots
        : [...draftList.map(id => (mapped?.find(e => e.order_id === id) ?? latestDerivedDraft(dir, rows, card, id) ?? latestDraft(rows, id)).shot), ...renderList.map(ref => latestRender(dir, rows, shotsById, ref).shot)];
      const redo = reply.redo ?? [];
      requireOrder(Array.isArray(redo) && (reply.decision === '通过' ? !redo.length :
        reply.decision === '要改' && redo.length && redo.every(id => shots.includes(id))), '需明确通过或点名本段镜头');
      return save({type:'reply', card:card.card, segment:card.segment, drafts:draftList,
        ...(renderList.length ? {renders:renderList} : {}),
        ...(card.legacy ? {text:reply.text} : {}), decision:reply.decision, message_id:reply.message_id, redo,
        ...(reply.sent_at !== undefined ? {sent_at:reply.sent_at} : {})});
    }
    const shotsById = loadShotsMapIfPresent(dir);
    const hasDraftOrder = rows.some(r => r.type === 'order' && r.order_id === draft && r.phase === 'draft');
    if (action === 'upgrade' && !hasDraftOrder) {
      const target = typeof draft === 'string' ? draft.trim() : '';
      const isModeCTarget = Boolean(
        target && (
          String(shotsById.get(target)?.mode || '').trim().toUpperCase() === 'C' ||
          rows.some(r => r.type === 'preview' && Array.isArray(r.renders) &&
            r.renders.some(item => item?.shot === target || item?.sha256 === target || item?.path === target)) ||
          rows.some(r => isFullRenderRow(r, target))
        ),
      );
      requireOrder(!isModeCTarget, '本机渲染镜不产生升档单：' + target);
    }
    const newPreview = rows.findLast(r => r.type === 'preview' && !r.legacy && Array.isArray(r.drafts) && r.drafts.includes(draft));
    const preview = newPreview
      ? null
      : rows.findLast(r => r.type === 'preview' && r.legacy && Array.isArray(r.drafts) && r.drafts.includes(draft));
    const existingLegacyMap = getLatestLegacyMap(rows);
    // 提醒不依赖同段其他草稿仍在有效期，也无需先出卡。
    const mapped = action === 'remind' && !preview
      ? existingLegacyMap?.entries.find(e => e.kind === 'draft' && e.order_id === draft)
      : mappedCardEntries(dir, rows, newPreview, now, draft)?.find(e => e.order_id === draft);
    const binding = mapped ? {platform:mapped.platform_draft_id, shot:mapped.shot}
      : preview?.bindings.find(b => b.draft === draft);
    let activeLegacyMap = null;
    let mappedEntry = null;
    if (!newPreview && !preview && existingLegacyMap && !mapped) {
      requireOrder(false, '草稿不在旧片迁入映射或确认卡中');
    }
    const failed = new Set(rows.filter(r => r.type === 'fail').map(r => r.order_id));
    // 超时记失败后仍可能收到迟到回执，已收取的升档不能重复付费。
    const collected = new Set(rows.filter(r => r.type === 'collect' || r.source === 'collect').map(r => r.order_id));
    const upgrades = rows.filter(r => r.type === 'order' && r.phase === 'upgrade' &&
      (!failed.has(r.order_id) || collected.has(r.order_id)));
    if (action === 'remind') {
      const activeUpgrade = upgrades.findLast(
        r => r.draft_id === draft || (binding && r.platform_draft_id === binding.platform),
      );
      if (activeUpgrade) {
        if (collected.has(activeUpgrade.order_id)) return null;
        const due = upgradeRemindDueMs(activeUpgrade);
        if (now < due || rows.some(r => r.type === 'reminder' && r.order_id === activeUpgrade.order_id)) return null;
        return save(buildUpgradeReminderRecord(activeUpgrade, filmDoc, due, { draftId: draft }));
      }
    }
    if (preview) {
      activeLegacyMap = requireLegacy(dir, rows);
      requireOrder(binding && (!binding.expires_utc || timestamp(binding.expires_utc) > now), '原稿已过期或缺少映射');
      if (activeLegacyMap) {
        mappedEntry = verifyLegacyDraftEntry(dir, rows, activeLegacyMap, preview, binding, now);
      }
    }
    const source = binding ? legacyDraft(rows, binding.platform, binding.shot, now) : (latestDerivedDraft(dir, rows, newPreview, draft) ?? latestDraft(rows, draft));
    requireOrder(source.order_id === draft, '草稿映射已变化');
    if (action === 'upgrade' && !binding) {
      requireOrder(
        String(shotsById.get(source.shot)?.mode || '').trim().toUpperCase() !== 'C',
        '本机渲染镜不产生升档单：' + source.shot,
      );
    }
    const age = (now - Date.parse(source.created_at)) / 86400000;
    requireOrder(age >= 0 && age < 14, '草稿过期或时间异常，请重出');
    if (action === 'remind') {
      const receipt = rows.find(r => r.type === 'collect' && r.order_id === draft);
      const deadlines = [source, receipt, binding, mappedEntry, mapped]
        .map(item => item?.expires_utc).filter(value => value != null).map(timestamp);
      const expires = Math.min(...deadlines);
      requireOrder(now < expires, '草稿过期，请重出');
      const tenth = Date.parse(source.created_at) + 10 * 86400000;
      const due = expires <= tenth ? expires - 86400000 : tenth;
      if (now < due || rows.some(r => r.type === 'reminder' && r.draft_id === draft && r.kind !== 'upgrade_collect')) return null;
      const message = expires <= tenth ? '草稿即将过期，请在 ' + new Date(expires).toISOString() + ' 前确认'
        : '草稿即将过期，请在第 14 天前确认';
      const newPreviewSegEntry = isFilmWidePreview(newPreview)
        ? (newPreview.segments || []).find(s => Array.isArray(s?.drafts) && s.drafts.includes(draft))
        : null;
      const newPreviewSegment = isFilmWidePreview(newPreview) ? newPreviewSegEntry?.segment : newPreview?.segment;
      const ownerSegment = String(
        mappedEntry?.prod_segment ?? mapped?.prod_segment ?? (mapped ? newPreviewSegment : preview?.segment ?? newPreviewSegment ?? source.segment) ?? '',
      ).trim();
      const wake = resolveDraftWakeTarget(dir, filmDoc, source, { shotId: source.shot, ownerSegment, shotsById });
      return save({
        type: 'reminder',
        draft_id: draft,
        ...(wake.target ? { owner: wake.owner, target: wake.target, role: wake.role } : {}),
        message,
      });
    }
    requireOrder(!upgrades.some(r => r.draft_id === draft || (binding && r.platform_draft_id === binding.platform)), '已升档，勿重复提交');
    requireOrder(action === 'upgrade' && typeof order === 'string' && order.trim() && !rows.some(r => r.order_id === order.trim()), '升档单号缺失或重复');
    const newPreviewSegEntry = isFilmWidePreview(newPreview)
      ? (newPreview.segments || []).find(s => Array.isArray(s?.drafts) && s.drafts.includes(draft))
      : null;
    const newPreviewSegment = isFilmWidePreview(newPreview) ? newPreviewSegEntry?.segment : newPreview?.segment;
    const segment = mapped
      ? (newPreviewSegment ?? mapped.prod_segment)
      : (preview?.segment ?? newPreviewSegment ?? source.segment);
    const ownerSegment = String(mappedEntry?.prod_segment ?? mapped?.prod_segment ?? segment ?? '').trim();
    const upgradeOwner = resolveUpgradeOwner(dir, filmDoc, source, {
      requestedOwner: owner,
      hasOwnerParam: Object.hasOwn(params, 'owner'),
      shotId: source.shot,
      ownerSegment,
      shotsById,
    });
    const card = preview && activeLegacyMap
      ? rows.findLast(r => r.type === 'preview' && r.legacy && r.segment === segment)
      : newPreview
        ? findLatestNonLegacyPreviewForSegment(rows, segment)
        : findLatestPreviewForSegment(rows, segment);
    requireOrder(!preview || preview === card, '旧片确认卡已替换');
    if (preview && activeLegacyMap && mappedEntry) {
      const segStatus = evaluateLegacyProductionSegment(dir, rows, activeLegacyMap, mappedEntry.prod_segment);
      requireOrder(segStatus.passed, segStatus.reason || '跨卡制作段尚有覆盖卡未通过');
    } else if (isFilmWidePreview(card)) {
      const segEntry = previewSegmentEntry(card, segment);
      requireOrder(
        Boolean(segEntry && Array.isArray(segEntry.drafts) && segEntry.drafts.includes(draft)),
        '当前草稿不在最新全片确认卡中',
      );
      const filmReply = rows.findLast(r => r.type === 'reply' && r.card === card.card && r.scope === 'film');
      requireOrder(Boolean(filmReply), '当前草稿尚无用户通过记录');
      requireOrder(
        !(Array.isArray(filmReply.redo_segments) && filmReply.redo_segments.includes(String(segment))),
        `第 ${segment} 段已被本人点名要改，改好并重新确认后才能升档`,
      );
      requireOrder(
        Array.isArray(filmReply.approved_segments) &&
          filmReply.approved_segments.includes(String(segment)) &&
          (filmReply.decision === '通过' || filmReply.decision === '要改'),
        '当前草稿尚无用户通过记录',
      );
    } else {
      requireOrder(card?.drafts.includes(draft) && rows.some(r => r.type === 'reply' && r.card === card.card &&
        r.segment === segment && r.decision === '通过'), '当前草稿尚无用户通过记录');
    }
    if (binding) checkLegacySlots(dir, upgrades, source, binding.platform, opts);
    if (!preview) {
      if (isFilmWidePreview(card)) {
        const segEntry = previewSegmentEntry(card, segment);
        if (!card.legacy_map_sha256) {
          for (const id of segEntry?.drafts ?? []) (latestDerivedDraft(dir, rows, card, id) ?? latestDraft(rows, id));
        }
        for (const ref of segEntry?.renders ?? []) checkFilmRenderSource(dir, latestRender(dir, rows, shotsById, ref));
      } else {
        if (!card.legacy_map_sha256) {
          for (const id of card.drafts ?? []) (latestDerivedDraft(dir, rows, card, id) ?? latestDraft(rows, id));
        }
        for (const ref of card.renders ?? []) latestRender(dir, rows, shotsById, ref);
      }
    }
    assertScopeCovered(dir, { ...opts, shot: source.shot });
    assertOrderBudgetAndModel(dir, {
      step:'video', shot:source.shot, service:source.service, capability:source.capability,
      routeDeclared:source.route_declared, videoModel:source.video_model, durationSec:source.duration_sec,
    }, opts);
    const resolvedDir = resolve(dir);
    const filmForStorage = existsSync(join(resolvedDir, 'film.json')) ? readFilm(resolvedDir) : {};
    const upgradeOrderId = order.trim();
    const upgradeEnv = opts.env || opts.storage?.env || process.env;
    const upgradeTaskKey = orderStorageTaskKey(resolvedDir, upgradeOrderId);
    const upgradeOwnerToken = `ord-${randomBytes(6).toString('hex')}`;
    const acquired = acquireStorageReservation(resolvedDir, {
      ...(opts.storage || {}),
      env: upgradeEnv,
      filmDir: resolvedDir,
      filmCodename: filmForStorage.codename || '',
      taskKey: upgradeTaskKey,
      operation: 'order_upgrade',
      lifecycle: 'order_pending',
      ledgerRecorded: false,
      orderId: upgradeOrderId,
      ownerToken: upgradeOwnerToken,
      estimateContext: { width: 1920, height: 1080, fps: Number(filmForStorage.fps) || 24, durationSec: Number(source.duration_sec) || 5 },
    });
    let appended = false;
    try {
      const fields = ['service', 'capability', 'route_declared', 'shot', 'segment', 'version', 'step',
        'input_sha', 'ref_shas', 'maker_model', 'video_model', 'duration_sec', 'expect_min'];
      const inherited = Object.fromEntries(fields.filter(key => Object.hasOwn(source, key)).map(key => [key, source[key]]));
      const record = save({type:'order', ...inherited, owner:upgradeOwner, order_id:upgradeOrderId, phase:'upgrade', resolution:'1080p',
        ...(filmForStorage.codename ? {codename:filmForStorage.codename} : {}),
        ...(binding ? {legacy:true, segment, platform_draft_id:binding.platform} : {}),
        draft_id:draft, dedupe_key:'upgrade|' + draft, supersedes:null, card:card.card});
      appended = true;
      markOrderReservationRecorded(upgradeTaskKey, {
        env: upgradeEnv,
        ownerToken: upgradeOwnerToken,
        reservationId: acquired.reservation.reservation_id,
      });
      const platformDraftId = binding?.platform ?? rows.find(r => r.type === 'collect' && r.order_id === draft)?.platform_order_id;
      return {
        order: record,
        payload: {
          draft_id: draft,
          ...(platformDraftId ? { platform_draft_id: platformDraftId } : {}),
          draft: false,
          resolution: record.resolution,
        },
      };
    } catch (err) {
      if (!appended) {
        try {
          releaseStorageReservation(upgradeTaskKey, {
            env: upgradeEnv,
            reason: 'completed',
            ownerToken: upgradeOwnerToken,
            reservationId: acquired.reservation.reservation_id,
          });
        } catch {
          // 保留原始业务错误
        }
      }
      throw err;
    }
  });
}

// 显式回切时调用。只回放已存在订单的回执，不走 add、不覆盖分叉、不自动恢复暂停任务。
export function replayFilmReceipts(sourceDir, targetDir) {
  const source = realpathSync(sourceDir), target = realpathSync(targetDir);
  requireMapping(source !== target);
  const [first,second] = [source,target].sort();
  return withOrderLock(first, () => withOrderLock(second, () => {
    for (const dir of [source,target]) {
      const stat = lstatSync(join(dir,'orders.jsonl'));
      requireMapping(stat.isFile() && stat.nlink === 1);
    }
    const from = readOrderHistory(source), to = readOrderHistory(target);
    checkFilmCopies([{directory:source,orders:from}, {directory:target,orders:to}]);
    const delta = from.slice(to.length);
    const known = new Set(to.filter(r => ['order','remote-order'].includes(r.type)).map(r => r.order_id));
    requireMapping(delta.every(row => ['collect','remote-order'].includes(row.type) && known.has(row.order_id) &&
      (row.type !== 'remote-order' || canonicalJson(row.confirmation ?? null) ===
        canonicalJson(to.findLast(r => r.order_id === row.order_id)?.confirmation ?? null))));
    // 暂停优先于回执落盘。中途退出也只会保持暂停，重试不重复写。
    const pause = readPauses(source).current;
    if (pause && !readPauses(target).current) {
      const path = join(target,'pauses.jsonl');
      const stat = lstatSync(path,{throwIfNoEntry:false});
      requireMapping(!stat || (stat.isFile() && stat.nlink === 1 &&
        (!stat.size || readFileSync(path,'utf8').endsWith('\n'))));
      recordPause(target,'pause',pause,Date.parse(pause.at));
    }
    if (delta.length) {
      const file = join(target,'orders.jsonl');
      const original = readFileSync(file,'utf8');
      const separator = original.endsWith('\n') ? '' : '\n';
      const pending = file + '.' + randomBytes(12).toString('hex');
      const content = original + separator + delta.map(r => JSON.stringify(r)).join('\n') + '\n';
      try {
        writeFileSync(pending, content, {flag:'wx',mode:0o600});
        renameSync(pending,file);
      } finally {
        rmSync(pending,{force:true});
      }
    }
    return {appended:delta.length};
  }));
}
