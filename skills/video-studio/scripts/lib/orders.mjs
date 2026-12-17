import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import {
  VALID_LINEAGE_SOURCES,
  appendOrderRecord,
  buildLineageIndex,
  readOrders,
  traceLineage,
} from './audit.mjs';
import { assertScopeCovered } from './approvals.mjs';
import { assertOrderBudgetAndModel, computeBudgetBalance } from './budget.mjs';
import { buildShotContract, extractBibleRefShas, loadBible } from './contract.mjs';
import {
  parseAspectRatio,
  readFilm,
  readImageDimensions,
  readJsonFile,
  readShots,
  sha256File,
  toPosixRel,
} from './film.mjs';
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

export const SUPPORTED_VIDEO_MODELS = Object.freeze(['minimax-h3', 'seedance-2.5']);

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

export function validateOrderGate(filmDir, params, opts = {}) {
  const dir = resolve(filmDir);
  const film = readFilm(dir);
  const orders = readOrders(dir);

  const step = String(params.step || '').trim();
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
      service: String(params.service || 'mivo').trim(),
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
  if (!params.supersedes) {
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
    inputSha,
    refShas,
    dedupeKey,
    version,
    durationSec: effectiveDurationSec,
    expectMin,
    scopeCoveredBy: scopeCoverage.by,
  };
}

export function addOrder(filmDir, params, opts = {}) {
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
    service: String(params.service || 'mivo').trim(),
    capability: params.capability ? String(params.capability).trim() : null,
    route_declared: String(params.routeDeclared || params.capability || '').trim() || null,
    shot: String(params.shot).trim(),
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
    supersedes: params.supersedes ? String(params.supersedes).trim() : null,
    created_at: new Date().toISOString(),
  };

  appendOrderRecord(dir, record);
  return { ok: true, order: record };
}

export function collectOrder(filmDir, params) {
  const dir = resolve(filmDir);
  const orderId = String(params.orderId ?? '').trim();
  if (!orderId) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_ORDER_ID', 'order collect 需要提供 --order');
  }

  const orders = readOrders(dir);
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
    shot: orig.shot,
    version: orig.version,
    step: orig.step,
    input_sha: orig.input_sha ?? null,
    files: fileEntries,
    route_declared: routeDeclared,
    route_actual: routeActual,
    credits,
    collected_at: new Date().toISOString(),
  };

  // SC4: write route_drift: true ONLY when actual channel differs from declared channel.
  if (routeDeclared && routeActual && routeActual !== routeDeclared) {
    record.route_drift = true;
  }

  appendOrderRecord(dir, record);
  return { ok: true, already_collected: false, record };
}

export function failOrder(filmDir, { orderId, reason }) {
  const dir = resolve(filmDir);
  const id = String(orderId ?? '').trim();
  if (!id) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_ORDER_ID', 'order fail 需要提供 --order');
  }
  const orders = readOrders(dir);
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
