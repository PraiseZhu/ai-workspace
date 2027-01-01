import { appendFileSync, existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { assertScopeCovered, computeShotFingerprints } from './approvals.mjs';
import {
  VALID_LINEAGE_SOURCES,
  effectiveOrders,
  ordersFilePath,
  readOrderHistory,
  rejectVoidedImage,
} from './audit.mjs';
import { buildShotContract } from './contract.mjs';
import { findShot, readFilm, readShots, sha256File } from './film.mjs';
import { runFfmpegCommand } from './frames.mjs';
import { withOrderLock } from './orders.mjs';
import { EXIT_CODES, VsError } from './paths.mjs';
import { frameReference, hasLastReference } from './qc-program.mjs';

export const FRAME_REUSE_TYPE = 'frame_reuse';
export const FRAME_REUSE_SCHEMA = 1;

const SHA256_RE = /^[0-9a-f]{64}$/;
const VALID_ENDPOINTS = new Set(['first', 'last']);
const VIDEO_ONLY_STEPS = new Set(['video', 'trim']);

// 手工导入的 step 可以只是 import，扩展名也不能证明文件是静帧。
function isStillImage(file) {
  const { stdout } = runFfmpegCommand('ffprobe', [
    '-v', 'error', '-read_intervals', '%+#2', '-count_frames',
    '-show_entries', 'format=format_name:stream=codec_name,nb_read_frames', '-of', 'json', file,
  ]);
  const { format, streams } = JSON.parse(stdout);
  return /^(png_pipe|jpeg_pipe|webp_pipe|gif|image2)$/.test(format?.format_name)
    && streams?.length === 1 && ['png', 'mjpeg', 'webp', 'gif'].includes(streams[0].codec_name)
    && Number(streams[0].nb_read_frames) === 1;
}

function normalizeSha(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

export function isValidFrameReuseRecord(row) {
  if (!row || typeof row !== 'object') return false;
  if (row.type !== FRAME_REUSE_TYPE) return false;
  if (typeof row.shot !== 'string' || !row.shot.trim()) return false;
  if (!SHA256_RE.test(normalizeSha(row.sha256))) return false;
  if (!VALID_ENDPOINTS.has(row.endpoint)) return false;
  if (typeof row.reason !== 'string' || !row.reason.trim()) return false;
  if (!SHA256_RE.test(normalizeSha(row.contract_sha256))) return false;
  if (!SHA256_RE.test(normalizeSha(row.shot_fingerprint))) return false;
  if (
    row.reference_sha256 !== undefined &&
    row.reference_sha256 !== null &&
    !SHA256_RE.test(normalizeSha(row.reference_sha256))
  ) {
    return false;
  }
  return true;
}

// 取同一镜头、同一文件指纹最新一条复用登记；若最新一条结构非法，不回退到更早记录。
export function findLatestFrameReuse(orders, shotId, sha256) {
  const cleanShot = typeof shotId === 'string' ? shotId.trim() : '';
  const cleanSha = normalizeSha(sha256);
  if (!cleanShot || !SHA256_RE.test(cleanSha) || !Array.isArray(orders)) return null;
  for (let i = orders.length - 1; i >= 0; i -= 1) {
    const row = orders[i];
    if (row?.type !== FRAME_REUSE_TYPE) continue;
    if (typeof row.shot !== 'string' || row.shot.trim() !== cleanShot) continue;
    if (normalizeSha(row.sha256) !== cleanSha) continue;
    return isValidFrameReuseRecord(row) ? row : null;
  }
  return null;
}

function resolveFilmImagePath(filmDir, rawImage) {
  const dir = resolve(filmDir);
  const cleaned = String(rawImage ?? '').trim();
  if (!cleaned) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_IMAGE', '需要提供片内原图路径（--image）');
  }
  const absImage = isAbsolute(cleaned)
    ? resolve(cleaned)
    : existsSync(resolve(dir, cleaned))
      ? resolve(dir, cleaned)
      : resolve(cleaned);
  const lexRel = relative(dir, absImage);
  if (isAbsolute(lexRel) || lexRel === '' || lexRel === '..' || lexRel.startsWith(`..${sep}`)) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'IMAGE_OUTSIDE_FILM', `复用原图必须位于片子目录内：${cleaned}`);
  }
  try {
    lstatSync(absImage);
  } catch {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'FILE_NOT_FOUND', `找不到原图文件：${cleaned}`);
  }
  let rootReal;
  let imgReal;
  try {
    rootReal = realpathSync(dir);
    imgReal = realpathSync(absImage);
  } catch {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'FILE_NOT_FOUND', `找不到原图文件：${cleaned}`);
  }
  const realRel = relative(rootReal, imgReal);
  if (
    isAbsolute(realRel) ||
    realRel === '' ||
    realRel === '..' ||
    realRel.startsWith(`..${sep}`) ||
    !statSync(imgReal).isFile()
  ) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'IMAGE_OUTSIDE_FILM', `复用原图必须位于片子目录内且为普通文件：${cleaned}`);
  }
  const relPath = realRel.split(sep).join('/');
  const lexPosix = lexRel.split(sep).join('/');
  for (const rel of [lexPosix, relPath]) {
    if (/^(edit|delivery)(\/|$)/i.test(rel)) {
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'RAW_CLIP_ONLY', `复用原图不能位于母版或交付目录：${rel}`);
    }
  }
  return { absImage: imgReal, relPath, sha256: sha256File(imgReal) };
}

function hasImportVoidForSha(history, shotId, sha256) {
  return history.some(
    (row) =>
      row?.type === 'import_void' &&
      normalizeSha(row.sha256) === sha256 &&
      (!shotId || String(row.shot ?? '').trim() === shotId),
  );
}

export function verifyFrameReuseContract(
  reuse,
  { filmDir, film, shot, shotId, contract, endpoint, ref, env = process.env, configPath, pubPath } = {},
) {
  if (!reuse || !isValidFrameReuseRecord(reuse)) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'REUSE_CONTRACT_CHANGED', '静帧复用登记缺少有效契约指纹');
  }
  if (!filmDir || !shotId) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'REUSE_CONTRACT_CHANGED', '缺少片子目录或镜号，无法核验复用登记契约指纹');
  }
  const dir = resolve(filmDir);
  const currentContract = contract || buildShotContract(dir, shotId, { env, configPath });
  const currentContractSha = currentContract?.contract_sha256 || null;
  const shotFps = computeShotFingerprints(dir, { film });
  const currentShotFp = shotFps?.shots?.[shotId] ?? null;

  if (
    !currentContractSha ||
    !currentShotFp ||
    normalizeSha(reuse.contract_sha256) !== currentContractSha ||
    normalizeSha(reuse.shot_fingerprint) !== currentShotFp
  ) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'REUSE_CONTRACT_CHANGED',
      `静帧复用登记绑定的契约指纹已过期（请按现行已签契约重新登记复用）`,
      {
        shot: shotId,
        endpoint: endpoint || reuse.endpoint,
        sha256: normalizeSha(reuse.sha256),
        reuse_contract_sha256: normalizeSha(reuse.contract_sha256),
        current_contract_sha256: currentContractSha,
        reuse_shot_fingerprint: normalizeSha(reuse.shot_fingerprint),
        current_shot_fingerprint: currentShotFp,
      },
    );
  }

  const coverage = assertScopeCovered(dir, { env, configPath, pubPath, shot: shotId });
  if (reuse.reference_sha256 && ref !== undefined && (!ref || normalizeSha(reuse.reference_sha256) !== normalizeSha(ref.sha256))) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'REUSE_CONTRACT_CHANGED',
      '静帧复用登记绑定的目标端点参考图已变化（请按现行已签契约重新登记复用）',
      {
        shot: shotId,
        endpoint: endpoint || reuse.endpoint,
        sha256: normalizeSha(reuse.sha256),
        reuse_reference_sha256: normalizeSha(reuse.reference_sha256),
        current_reference_sha256: ref ? normalizeSha(ref.sha256) : null,
      },
    );
  }

  return { ok: true, coverage, contract_sha256: currentContractSha, shot_fingerprint: currentShotFp };
}

export function registerFrameReuse(
  filmDir,
  { shot, image, endpoint, reason } = {},
  { env = process.env, configPath, pubPath } = {},
) {
  if (!filmDir || !String(filmDir).trim()) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_FILM', 'frame reuse 需要提供 --film <目录>');
  }
  const cleanShot = String(shot ?? '').trim();
  if (!cleanShot) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_SHOT', 'frame reuse 需要提供 --shot <镜号>');
  }
  const cleanEndpoint = String(endpoint ?? '').trim();
  if (!VALID_ENDPOINTS.has(cleanEndpoint)) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_ENDPOINT', '只有静帧可用 --endpoint first|last');
  }
  const cleanReason = String(reason ?? '').trim();
  if (!cleanReason) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_REASON', 'frame reuse 需要提供非空 --reason <依据>');
  }

  const dir = resolve(filmDir);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'FILE_NOT_FOUND', `找不到片子目录：${filmDir}`);
  }

  return withOrderLock(dir, () => {
    const film = readFilm(dir);
    const shots = readShots(dir);
    const shotObj = findShot(shots, cleanShot);

    const dual = hasLastReference(shotObj);
    if (cleanEndpoint === 'last' && !dual) {
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'NO_LAST_REFERENCE', '镜头未配置尾帧参考', {
        shot: cleanShot,
        endpoint: cleanEndpoint,
      });
    }
    const ref = frameReference(dir, shotObj, cleanEndpoint, { optional: !dual });
    const { absImage, relPath, sha256 } = resolveFilmImagePath(dir, image);

    const coverage = assertScopeCovered(dir, { env, configPath, pubPath, shot: cleanShot });
    const contract = buildShotContract(dir, cleanShot, { env, configPath });
    const shotFps = computeShotFingerprints(dir, { film });
    const shotFingerprint = shotFps?.shots?.[cleanShot];
    if (!shotFingerprint) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_SHOTS', `无法计算镜头 ${cleanShot} 的指纹`);
    }

    const history = readOrderHistory(dir);
    const orders = effectiveOrders(history);
    rejectVoidedImage(orders, sha256);

    const byId = new Map(orders.filter((r) => r?.type === 'order').map((r) => [r.order_id, r]));
    const sameShotRows = [];
    const otherShots = new Set();
    let hasNonVideoSource = false;

    for (const row of orders) {
      if (!VALID_LINEAGE_SOURCES.includes(row?.source)) continue;
      for (const file of row.files ?? [row]) {
        if (normalizeSha(file?.sha256) !== sha256) continue;
        const order = row.order_id && byId.get(row.order_id);
        const step = String(row.step || order?.step || row.source || '').trim();
        if (!VIDEO_ONLY_STEPS.has(step)) hasNonVideoSource = true;

        const rowShots = new Set();
        for (const entry of [order, row, file]) {
          if (typeof entry?.shot === 'string' && entry.shot.trim()) {
            rowShots.add(entry.shot.trim());
          }
        }
        let belongsOther = false;
        for (const s of rowShots) {
          if (s !== cleanShot) {
            otherShots.add(s);
            belongsOther = true;
          }
        }
        if (!belongsOther && rowShots.has(cleanShot)) {
          sameShotRows.push(row);
        }
      }
    }

    if (otherShots.size > 0) {
      const sortedOthers = Array.from(otherShots).sort();
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'CROSS_SHOT_REUSE',
        `禁止跨镜头复用静帧：原图在账本中属于其他镜头（${sortedOthers.join('、')}）`,
        { shot: cleanShot, sha256, other_shots: sortedOthers },
      );
    }

    if (sameShotRows.length === 0) {
      if (hasImportVoidForSha(history, cleanShot, sha256)) {
        throw new VsError(EXIT_CODES.RULE_REJECTED, 'VOIDED_IMAGE', `该图片已被作废，不能登记复用：${sha256}`, {
          shot: cleanShot,
          sha256,
        });
      }
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'NO_LINEAGE',
        `该原图在镜头 ${cleanShot} 的账本中没有合法来路，不能登记复用：${sha256}`,
        { shot: cleanShot, sha256 },
      );
    }

    if (!hasNonVideoSource || !isStillImage(absImage)) {
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'NOT_KEYFRAME', '只有静帧原图可以登记端点复用，视频片段不可登记', {
        shot: cleanShot,
        sha256,
      });
    }

    const latest = findLatestFrameReuse(orders, cleanShot, sha256);
    const refSha = ref?.sha256 ?? null;
    if (
      latest &&
      latest.endpoint === cleanEndpoint &&
      normalizeSha(latest.contract_sha256) === contract.contract_sha256 &&
      normalizeSha(latest.shot_fingerprint) === shotFingerprint &&
      (normalizeSha(latest.reference_sha256) || null) === refSha
    ) {
      return { ok: true, already_registered: true, record: latest };
    }

    const record = {
      type: FRAME_REUSE_TYPE,
      schema: FRAME_REUSE_SCHEMA,
      shot: cleanShot,
      path: relPath,
      sha256,
      endpoint: cleanEndpoint,
      reason: cleanReason,
      contract_sha256: contract.contract_sha256,
      shot_fingerprint: shotFingerprint,
      ...(ref
        ? {
            reference: {
              endpoint: ref.endpoint,
              source: ref.source,
              sha256: ref.sha256,
              ...(ref.approved_file
                ? { approved_file: ref.approved_file, approved_sha256: ref.approved_sha256 }
                : {}),
            },
            reference_sha256: ref.sha256,
          }
        : {}),
      approval: {
        gate: coverage.by.gate,
        version: coverage.by.version,
        approval_file: coverage.by.approval_file,
        scope_sha256: coverage.scope_sha256,
      },
      registered_at: new Date().toISOString(),
    };

    const ledgerPath = ordersFilePath(dir);
    const existing = existsSync(ledgerPath) ? readFileSync(ledgerPath, 'utf8') : '';
    const separator = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
    appendFileSync(ledgerPath, `${separator}${JSON.stringify(record)}\n`, 'utf8');

    return { ok: true, already_registered: false, record };
  });
}
