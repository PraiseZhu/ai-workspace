import { remoteAction, requireLocalLedger } from './remote-orders.mjs';
import { probeMedia as inspectClip } from './frames.mjs';
import { appendFileSync, realpathSync, statSync, mkdirSync, rmdirSync, existsSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  VALID_LINEAGE_SOURCES,
  appendOrderRecord,
  buildLineageIndex,
  readOrders,
  traceLineage,
} from './audit.mjs';
import { verifyGate, hasProduction, assertScopeCovered, SUPPORTED_APPROVAL_VIDEO_MODELS } from './approvals.mjs';
import { assertOrderBudgetAndModel, computeBudgetBalance } from './budget.mjs';
import { buildShotContract, extractBibleRefShas, loadBible } from './contract.mjs';
import {
  parseAspectRatio,
  readFilm,
  readPauses,
  readImageDimensions,
  readJsonFile,
  readShots,
  sha256File,
  toPosixRel,
} from './film.mjs';
import { countPassthroughFrames, runFfmpegCommand } from './frames.mjs';
import { EXIT_CODES, VsError } from './paths.mjs';

export { VALID_LINEAGE_SOURCES, appendOrderRecord, readOrders };

export const BASE_VALID_STEPS = Object.freeze([
  'gen',
  'keyframe',
  'polish',
  'polish_sunburst',
  'upscale',
  'upscale_4k',
  'video',
  'render',
]);

export const REMOVED_STEPS = Object.freeze(['tts', 'asr']);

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
  { ledger = 'mivo', est = 0, estVideos = 0, estVideoSec = 0 } = {},
  { env = process.env, configPath } = {},
) {
  const name = String(ledger || '').trim();
  if (name !== 'mivo') {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'BAD_LEDGER',
      `仅支持 mivo 账本，不支持：${name}`,
    );
  }
  const estimate = {
    images: parseEstimate(est, '--est'),
    videos: parseEstimate(estVideos, '--est-videos'),
    video_sec: parseEstimate(estVideoSec, '--est-sec'),
  };
  if (Object.values(estimate).some(value => value > 0)) requireRunning(filmDir);
  const balance = computeBudgetBalance(filmDir, { env, configPath });
  const summary = {
    ledger: name,
    approved: balance.approved,
    used: balance.used,
    remaining: balance.remaining,
    est: estimate,
  };
  if (balance.reconciliation_errors.length > 0) {
    const first = balance.reconciliation_errors[0];
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'REPLICA_MISMATCH',
      `批准副本对账失败（${first.file || 'approvals'}：${first.reason}），余额按 0 计：${first.message}`,
      { ...summary, reconciliation_errors: balance.reconciliation_errors },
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

export function validateOrderGate(filmDir, params, opts = {}) {
  const dir = resolve(filmDir);
  const film = readFilm(dir);
  const orders = readOrders(dir);

  const step = String(params.step || '').trim();
  requireRunning(dir);
  requireLocalLedger(film, orders);
  const modern = hasProduction(dir, opts);
  if (step === 'video' && (modern || params.segment || params.resolution)) {
    if (String(params.resolution ?? '480p').toLowerCase() !== '480p')
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'DRAFT_ONLY', '草稿只允许 480P');
  }
  if (modern) {
    if (!['mivo', 'local', 'local-render'].includes(String(params.service || 'mivo').trim().toLowerCase()))
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'EGRESS_DENIED', '禁止向新服务下单');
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
  assertOrderBudgetAndModel(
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
  const rawRefs = Array.isArray(params.refs) ? params.refs.filter(Boolean) : [];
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

    // 5. Latest QC must be pass (INPUT_NOT_PASSED); candidate-stage face_closeup pass requires final double-QC first.
    const latestQc = findLatestKeyframeQcReport(dir, params.shot, inputSha);
    if (!latestQc || latestQc.data?.result !== 'pass' || latestQc.data?.final_review_required === true) {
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
  }

  // Dedupe check (when not superseding a timed-out order)
  const dedupeKey = `${params.shot}|${version}|${step}|${inputSha || ''}`;
  assertRepairStrategy(orders, params);
  const replaced = String(params.supersedes ?? '').trim();
  if (modern && replaced) {
    const original = orders.find(o => o.type === 'order' && o.order_id === replaced);
    if (!original || original.shot !== params.shot || original.step !== step ||
        orders.some(o => o.type === 'order' && o.supersedes === replaced))
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'INVALID_SUPERSEDES', '原单不存在、镜头或步骤不符，或原单已有补单');
    const collected = orders.some(o => o.order_id === replaced && (o.type === 'collect' || o.source === 'collect'));
    if (collected && !params.defect?.trim())
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'MISSING_DEFECT', '已收取的订单返修须注明缺陷');
  }
  if (!replaced) {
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
  const scopeCoverage = assertScopeCovered(dir, { env: opts.env, configPath: opts.configPath, pubPath: opts.pubPath });

  return {
    draft: step === 'video' && Boolean(modern || params.segment || params.resolution),
    inputSha,
    refShas,
    dedupeKey,
    version,
    durationSec: effectiveDurationSec,
    expectMin,
    scopeCoveredBy: scopeCoverage.by,
  };
}

function withOrderLock(dir, fn) {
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
  return remoteAction(film.remote, readOrders(dir), action, params.orderId, params.remote, now,
    row => appendOrderRecord(dir, row));
}

export function addOrder(filmDir, params, opts = {}) {
  if (Object.hasOwn(params, 'remote'))
    return withOrderLock(filmDir, () => remoteLocked(filmDir, 'add', params, opts.now));
  return withOrderLock(filmDir, () => addLocked(filmDir, params, opts));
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

  const record = {
    type: 'order',
    order_id: String(params.orderId).trim(),
    service: String(params.service || 'mivo').trim().toLowerCase(),
    capability: params.capability ? String(params.capability).trim() : null,
    route_declared: String(params.routeDeclared || params.capability || '').trim() || null,
    shot: String(params.shot).trim(),
    ...(gate.draft ? { phase:'draft', resolution:'480p', segment:String(params.segment || params.shot).trim() } : {}),
    version: gate.version,
    step: String(params.step).trim(),
    input_sha: gate.inputSha,
    ref_shas: gate.refShas,
    maker_model: String(params.makerModel).trim(),
    video_model: params.videoModel ? String(params.videoModel).trim() : null,
    duration_sec: gate.durationSec,
    expect_min: gate.expectMin,
    owner: params.owner ? String(params.owner).trim() : '',
    dedupe_key: gate.dedupeKey,
    ...(params.defect ? { defect: params.defect.trim(), method: params.method?.trim() || params.step.trim() } : {}),
    supersedes: params.supersedes ? String(params.supersedes).trim() : null,
    created_at: new Date().toISOString(),
  };

  appendOrderRecord(dir, record);
  return { ok: true, order: record };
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
  return withOrderLock(filmDir, () => collectOrderLocked(filmDir, params));
}

function collectOrderLocked(filmDir, params) {
  const dir = resolve(filmDir);
  const orderId = String(params.orderId ?? '').trim();
  if (!orderId) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_ORDER_ID', 'order collect 需要提供 --order');
  }

  const orders = readOrders(dir);
  requireLocalLedger(existsSync(join(dir, 'film.json')) ? readFilm(dir) : {}, orders);
  const orig = orders.find((o) => o.type === 'order' && o.order_id === orderId);
  if (!orig) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'ORDER_NOT_FOUND', `找不到订单：${orderId}`);
  }

  // Idempotent: if already collected, return existing record without appending.
  const existingCollect = orders.find(
    (o) => (o.type === 'collect' || o.source === 'collect') && o.order_id === orderId,
  );
  if (existingCollect) {
    return { ok: true, already_collected: true, record: existingCollect };
  }

  let receipt = null;
  if (params.receiptPath) {
    receipt = readJsonFile(resolve(params.receiptPath), '回执文件');
  }

  const platformId = [
    params.platformId, receipt?.platform_order_id, receipt?.platform_message_id,
    receipt?.messageId, receipt?.message_id, receipt?.task_id, receipt?.taskId,
  ].find(value => typeof value === 'string' && value.trim())?.trim();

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
    order_id: orderId,
    ...(platformId ? { platform_order_id: platformId } : {}),
    shot: orig.shot,
    version: orig.version,
    step: orig.step,
    input_sha: orig.input_sha ?? null,
    files: fileEntries,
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
}

export function failOrder(filmDir, params) {
  return withOrderLock(filmDir, () => failOrderLocked(filmDir, params));
}

function failOrderLocked(filmDir, { orderId, reason }) {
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
export function trimOrderClip(filmDir, params = {}) {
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
}

export function assertRepairStrategy(orders, params) {
  const normalize = value => String(value ?? '').trim().toLowerCase();
  if (!normalize(params.defect)) return;
  const prior = orders.filter(o => o.type === 'order' && o.shot === params.shot && normalize(o.defect) === normalize(params.defect));
  if (prior.length >= 2 && prior.slice(-2).every(o => normalize(o.method) === (normalize(params.method) || normalize(params.step)) &&
      normalize(o.video_model || o.maker_model) === normalize(params.videoModel || params.makerModel)))
    throw new VsError(2, 'CHANGE_METHOD', '同一问题已返修两次，请换做法或模型');
}

function latestDraft(rows, id) {
  const draft = rows.find(r => r.type === 'order' && r.order_id === id && r.phase === 'draft');
  requireOrder(draft && rows.findLast(r => r.type === 'order' && r.phase === 'draft' && r.shot === draft.shot) === draft, '草稿不存在或已替换');
  requireOrder(rows.some(r => r.type === 'collect' && r.order_id === id), '草稿未收取');
  return draft;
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

function requireLegacy(dir, rows) {
  const film = readFilm(dir);
  requireOrder(!film.board && !film.board_dir && !film.board_path &&
    !rows.some(r => r.type === 'preview' && !r.legacy), '已有定稿分镜，请用 assemble --board');
  const pending = [dir];
  while (pending.length) {
    const base = pending.pop();
    for (const entry of readdirSync(base, {withFileTypes:true})) {
      requireOrder(entry.name !== 'approved.json', '已有定稿分镜，请用 assemble --board');
      if (entry.isDirectory() && entry.name !== '.git') pending.push(join(base, entry.name));
    }
  }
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
  const age = now - timestamp(source.created_at);
  requireOrder(age >= 0 && age < 14 * 86400000, '草稿过期或时间异常，请重出');
  return source;
}

function registerLegacy(dir, rows, manifest, sha, now) {
  requireLegacy(dir, rows);
  requireOrder(typeof manifest === 'string' && existsSync(manifest), '需要 --manifest 清单');
  const bytes = readFileSync(manifest);
  requireOrder(createHash('sha256').update(bytes).digest('hex') === sha, '清单指纹不符');
  let data;
  try { data = JSON.parse(bytes); } catch { requireOrder(false, '清单不是合法 JSON'); }
  requireOrder(Array.isArray(data?.cards) && data.cards.length, '缺少预览卡');
  const seen = new Set();
  const segments = new Set();
  const cards = new Set(rows.filter(r => r.type === 'preview').map(r => r.card));
  const previews = data.cards.map(({segment, shots, items, video, sha256, created_at}) => {
    requireOrder(typeof segment === 'string' && segment.trim() && !segments.has(segment), '段号缺失或重复');
    segments.add(segment);
    requireOrder(sha256File(legacyFile(dir, video, '预览视频')) === sha256, '视频指纹不符');
    const card = sha256.slice(0, 12);
    requireOrder(!cards.has(card), '卡号重复');
    cards.add(card);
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
        legacyFile(dir, source_draft, '草稿文件');
        if (expires_utc != null) requireOrder(timestamp(expires_utc) > now, '草稿过期');
        return {shot, draft:source.order_id, platform:message_id, source_draft, expires_utc};
      });
    });
    return {type:'preview', legacy:true, card, segment, shots, video, sha256, created_at,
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

function checkReply(rows, card, reply) {
  const replies = rows.filter(r => r.type === 'reply');
  const sameMessage = replies.filter(r => r.message_id === reply.message_id);
  requireOrder(!replies.some(r => r.card === card.card) &&
    !sameMessage.some(r => r.segment === card.segment), '重复回复');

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

export function draftAction(dir, action, params, now = Date.now(), opts = {}) {
  const { draft, order, reply, manifest, 'manifest-sha':sha } = params;
  if (['upgrade','reply'].includes(action) && Object.hasOwn(params, 'remote'))
    return withOrderLock(dir, () => remoteLocked(dir, action, {orderId:order, remote:params.remote}, now));
  return withOrderLock(dir, () => {
    if (action === 'upgrade') requireRunning(dir);
    const rows = readOrders(dir);
    requireLocalLedger(existsSync(join(dir, 'film.json')) ? readFilm(dir) : {}, rows);
    const save = row => {
      const saved = {...row, created_at:new Date(now).toISOString()};
      appendOrderRecord(dir, saved);
      return saved;
    };
    if (action === 'legacy-preview') return registerLegacy(dir, rows, manifest, sha, now);
    if (action === 'reply') {
      const card = rows.findLast(r => r.type === 'preview' && r.segment === reply?.segment);
      requireOrder(card && reply?.role === 'user' && [reply.message_id, reply.card, reply.segment].every(
        value => typeof value === 'string' && value.trim()) && reply.card === card.card, '无对应确认卡');
      checkReply(rows, card, reply);
      if (card.legacy) {
        requireLegacy(dir, rows);
        requireOrder(typeof reply.text === 'string' && reply.text.includes(card.card), '本人回复原文缺少卡号');
      }
      const shots = card.legacy ? card.shots : card.drafts.map(id => latestDraft(rows,id).shot);
      const redo = reply.redo ?? [];
      requireOrder(Array.isArray(redo) && (reply.decision === '通过' ? !redo.length :
        reply.decision === '要改' && redo.length && redo.every(id => shots.includes(id))), '需明确通过或点名本段镜头');
      return save({type:'reply', card:card.card, segment:card.segment, drafts:card.drafts,
        ...(card.legacy ? {text:reply.text} : {}), decision:reply.decision, message_id:reply.message_id, redo,
        ...(reply.sent_at !== undefined ? {sent_at:reply.sent_at} : {})});
    }
    const preview = rows.findLast(r => r.type === 'preview' && r.legacy && r.drafts.includes(draft));
    const binding = preview?.bindings.find(b => b.draft === draft);
    if (preview) {
      requireLegacy(dir, rows);
      requireOrder(binding && (!binding.expires_utc || timestamp(binding.expires_utc) > now), '草稿过期或缺少映射');
    }
    const source = binding ? legacyDraft(rows, binding.platform, binding.shot, now) : latestDraft(rows, draft);
    requireOrder(source.order_id === draft, '草稿映射已变化');
    const age = (now - Date.parse(source.created_at)) / 86400000;
    requireOrder(age >= 0 && age < 14, '草稿过期或时间异常，请重出');
    const failed = new Set(rows.filter(r => r.type === 'fail').map(r => r.order_id));
    // 超时记失败后仍可能收到迟到回执，已收取的升档不能重复付费。
    const collected = new Set(rows.filter(r => r.type === 'collect' || r.source === 'collect').map(r => r.order_id));
    const upgrades = rows.filter(r => r.type === 'order' && r.phase === 'upgrade' &&
      (!failed.has(r.order_id) || collected.has(r.order_id)));
    requireOrder(!upgrades.some(r => r.draft_id === draft || (binding && r.platform_draft_id === binding.platform)), '已升档，勿重复提交');
    if (action === 'remind') {
      if (age < 10 || rows.some(r => r.type === 'reminder' && r.draft_id === draft)) return null;
      return save({type:'reminder',draft_id:draft, message:'草稿即将过期，请在第 14 天前确认'});
    }
    requireOrder(action === 'upgrade' && typeof order === 'string' && order.trim() && !rows.some(r => r.order_id === order.trim()), '升档单号缺失或重复');
    const segment = preview?.segment ?? source.segment;
    const card = rows.findLast(r => r.type === 'preview' && r.segment === segment);
    requireOrder(!preview || preview === card, '旧片确认卡已替换');
    requireOrder(card?.drafts.includes(draft) && rows.some(r => r.type === 'reply' && r.card === card.card &&
      r.segment === segment && r.decision === '通过'), '当前草稿尚无用户通过记录');
    if (binding) checkLegacySlots(dir, upgrades, source, binding.platform, opts);
    else for (const id of card.drafts) latestDraft(rows,id);
    assertScopeCovered(dir, opts);
    assertOrderBudgetAndModel(dir, {
      step:'video', shot:source.shot, service:source.service, capability:source.capability,
      routeDeclared:source.route_declared, videoModel:source.video_model, durationSec:source.duration_sec,
    }, opts);
    const fields = ['service', 'capability', 'route_declared', 'shot', 'segment', 'version', 'step',
      'input_sha', 'ref_shas', 'maker_model', 'video_model', 'duration_sec', 'expect_min', 'owner'];
    const inherited = Object.fromEntries(fields.filter(key => Object.hasOwn(source, key)).map(key => [key, source[key]]));
    const record = save({type:'order', ...inherited, order_id:order.trim(), phase:'upgrade', resolution:'1080p',
      ...(binding ? {legacy:true, segment, platform_draft_id:binding.platform} : {}),
      draft_id:draft, dedupe_key:'upgrade|' + draft, supersedes:null, card:card.card});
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
  });
}
