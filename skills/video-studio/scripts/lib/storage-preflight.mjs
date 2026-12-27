// 工作卷空间预算、共享容量池探测与原子预留（PraiseZhu/ai-workspace#752，SC1 & SC2）。
//
// 核心约束：
// 1. 写入前按实际工作卷及共享容量池（如 APFS 容器）取较小余量，扣除其他未落盘预留与保底。
// 2. 估算缺失、读盘失败、卷漂移、重试与阶段扩量一律不得绕过检查。
// 3. 两个任务单独可放、合计不够时由原子锁串行裁决，只能放行一个；已运行任务不受影响。
// 4. 异常退出须确认写入者已停止才释放预留；无法确认时保留预留，不误释放。
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmdirSync,
  unlinkSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  statfsSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { EXIT_CODES, VsError, expandHome, loadLocalValues, resolveStateDir } from './paths.mjs';

export const GB = 1e9;
export const DEFAULT_MIN_FREE_GB = 10;
export const RESERVATION_SCHEMA = 1;
export const ESTIMATE_COMPONENTS = Object.freeze([
  'media_bytes',
  'parallel_frames_bytes',
  'encode_bytes',
  'volume_pack_bytes',
  'verify_restore_bytes',
  'other_bytes',
]);

const LOCK_TIMEOUT_MS = 5000;
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  Atomics.wait(SLEEP_BUF, 0, 0, ms);
}

function lstatOrNull(p) {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
}

function parseFiniteNonNeg(val, label) {
  if (val === undefined || val === null || val === '') return null;
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'INVALID_STORAGE_POLICY',
      `${label} 必须是非负有限数字，收到：${String(val)}`,
      { field: label, value: val },
    );
  }
  return num;
}

function parseFinitePos(val, label, code = 'STORAGE_ESTIMATE_MISSING') {
  if (val === undefined || val === null || val === '' || typeof val === 'boolean') {
    return null;
  }
  const num = Number(val);
  if (!Number.isFinite(num) || num <= 0) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      code,
      `${label} 必须是正的有限数字，收到：${String(val)}`,
      { field: label, value: val },
    );
  }
  return num;
}

function readJsonOrFile(raw, env, label, code = 'INVALID_STORAGE_POLICY') {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  const text = String(raw).trim();
  if (!text) return null;
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('顶层必须是 JSON 对象');
      }
      return parsed;
    } catch (err) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, code, `${label} JSON 解析失败：${err.message}`);
    }
  }
  const abs = resolve(expandHome(text, env));
  const st = lstatOrNull(abs);
  if (!st || st.isSymbolicLink() || !st.isFile()) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, code, `${label} 文件不存在或不是普通文件：${abs}`, { path: abs });
  }
  try {
    const parsed = JSON.parse(readFileSync(abs, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('顶层必须是 JSON 对象');
    }
    return parsed;
  } catch (err) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, code, `${label} 文件解析失败（${abs}）：${err.message}`, { path: abs });
  }
}

function mergePolicyLayer(merged, layer, source) {
  if (!layer || typeof layer !== 'object' || Array.isArray(layer)) return merged;
  const next = {
    ...merged,
    ...layer,
    volumes: { ...(merged.volumes || {}), ...(layer.volumes || {}) },
    source,
  };
  const hasBytes = layer.min_free_bytes !== undefined && layer.min_free_bytes !== null && layer.min_free_bytes !== '';
  const hasGb = layer.min_free_gb !== undefined && layer.min_free_gb !== null && layer.min_free_gb !== '';
  if (hasGb && !hasBytes) {
    next.min_free_bytes = null;
  } else if (hasBytes && !hasGb) {
    next.min_free_gb = null;
  }
  return next;
}

export function resolveStoragePolicy(
  filmDir,
  { env = process.env, configPath, policyPath, policy, minFreeGb, minFreeBytes } = {},
) {
  let merged = {
    min_free_gb: DEFAULT_MIN_FREE_GB,
    min_free_bytes: null,
    require_explicit_estimate: false,
    volumes: {},
    source: 'default',
  };

  // 1. 本机配置 local-values.json 的 storage 段（可选）
  try {
    const lv = loadLocalValues({ env, configPath, required: false });
    if (lv?.storage && typeof lv.storage === 'object' && !Array.isArray(lv.storage)) {
      merged = mergePolicyLayer(merged, lv.storage, 'local-values');
    }
  } catch (err) {
    // 无效本机配置在显式要求时才会阻断；此处若本机配置损坏直接上抛，不静默忽略
    if (err instanceof VsError && err.ruleCode === 'INVALID_LOCAL_CONFIG') throw err;
  }

  // 2. 片子目录内 storage-policy.json（可选，拒绝软链）
  if (filmDir) {
    const candidate = join(resolve(filmDir), 'storage-policy.json');
    const st = lstatOrNull(candidate);
    if (st) {
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new VsError(
          EXIT_CODES.RULE_REJECTED,
          'SYMLINK_FORBIDDEN',
          `storage-policy.json 必须是普通文件，不能是软链：${candidate}`,
        );
      }
      const filmPolicy = readJsonOrFile(candidate, env, '片子存储策略');
      merged = mergePolicyLayer(merged, filmPolicy, 'film-policy');
    }
  }

  // 3. 环境变量覆盖
  if (env.VIDEO_STUDIO_STORAGE_POLICY) {
    const envPolicy = readJsonOrFile(env.VIDEO_STUDIO_STORAGE_POLICY, env, 'VIDEO_STUDIO_STORAGE_POLICY');
    merged = mergePolicyLayer(merged, envPolicy, 'env-policy');
  }
  if (env.VIDEO_STUDIO_STORAGE_MIN_FREE_GB !== undefined && env.VIDEO_STUDIO_STORAGE_MIN_FREE_GB !== '') {
    merged.min_free_gb = parseFiniteNonNeg(env.VIDEO_STUDIO_STORAGE_MIN_FREE_GB, 'VIDEO_STUDIO_STORAGE_MIN_FREE_GB');
    merged.min_free_bytes = null;
    merged.source = 'env-min-free-gb';
  }

  // 4. 显式策略文件与对象
  if (policyPath) {
    const filePolicy = readJsonOrFile(policyPath, env, '--storage-policy');
    merged = mergePolicyLayer(merged, filePolicy, 'cli-policy-file');
  }
  if (policy && typeof policy === 'object') {
    merged = mergePolicyLayer(merged, policy, 'explicit-policy');
  }

  // 5. 显式命令行保底参数
  if (minFreeGb !== undefined && minFreeGb !== null && minFreeGb !== '') {
    merged.min_free_gb = parseFiniteNonNeg(minFreeGb, 'min_free_gb');
    merged.min_free_bytes = null;
    merged.source = 'cli-min-free-gb';
  }
  if (minFreeBytes !== undefined && minFreeBytes !== null && minFreeBytes !== '') {
    merged.min_free_bytes = parseFiniteNonNeg(minFreeBytes, 'min_free_bytes');
    merged.source = 'cli-min-free-bytes';
  }

  const normalizedMinFreeBytes =
    merged.min_free_bytes !== null && merged.min_free_bytes !== undefined
      ? Math.round(parseFiniteNonNeg(merged.min_free_bytes, 'min_free_bytes'))
      : Math.round(parseFiniteNonNeg(merged.min_free_gb ?? DEFAULT_MIN_FREE_GB, 'min_free_gb') * GB);

  return {
    min_free_bytes: normalizedMinFreeBytes,
    min_free_gb: Number((normalizedMinFreeBytes / GB).toFixed(3)),
    require_explicit_estimate: Boolean(merged.require_explicit_estimate),
    volumes: merged.volumes && typeof merged.volumes === 'object' ? merged.volumes : {},
    source: merged.source,
  };
}

function findNearestExistingDir(targetPath) {
  let cur = resolve(targetPath);
  while (true) {
    if (existsSync(cur)) {
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) {
        // 解析真实路径以核查实际写入卷，调用方若有防越界需求由上层再验
        return realpathSync(cur);
      }
      return st.isDirectory() ? cur : dirname(cur);
    }
    const parent = dirname(cur);
    if (parent === cur) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'STORAGE_PROBE_FAILED',
        `找不到可探测的父目录：${targetPath}`,
        { target: targetPath },
      );
    }
    cur = parent;
  }
}

const MOUNT_INFO_CACHE = new Map();

function detectMountAndPool(dir) {
  let dev = null;
  try {
    dev = statSync(dir).dev;
  } catch (err) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'STORAGE_PROBE_FAILED',
      `读取目标卷设备号失败（${dir}）：${err.message}`,
      { target: dir },
    );
  }
  const cached = MOUNT_INFO_CACHE.get(dev);
  if (cached) return cached;

  let filesystem = null;
  let mountPoint = null;
  let poolId = `dev:${dev}`;
  const volumeId = `dev:${dev}`;

  if (process.platform === 'darwin' || process.platform === 'linux') {
    const res = spawnSync('df', ['-Pk', dir], { encoding: 'utf8', timeout: 3000 });
    if (res.error || res.status !== 0 || !res.stdout) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'STORAGE_PROBE_FAILED',
        `无法通过 df 确认目标卷与共享容量池标识（${dir}）：${res.error?.message || `exit=${res.status}`}`,
        { target: dir },
      );
    }
    const lines = res.stdout.trim().split(/\r?\n/);
    const line = lines.length >= 2 ? lines[lines.length - 1] : '';
    // Filesystem 1024-blocks Used Available Capacity Mounted on
    const m = line.match(/^(\S+)\s+\d+\s+\d+\s+\d+\s+\S+\s+(.+)$/);
    if (!m) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'STORAGE_PROBE_FAILED',
        `无法解析目标卷挂载与容量池信息（${dir}）`,
        { target: dir },
      );
    }
    filesystem = m[1];
    mountPoint = m[2].trim();
    const apfsMatch = filesystem.match(/^\/dev\/(disk\d+)s\d+$/);
    poolId = apfsMatch ? `apfs:${apfsMatch[1]}` : `${filesystem}@${dev}`;
  }
  const info = {
    dev,
    filesystem,
    mount_point: mountPoint,
    volume_id: filesystem ? `${filesystem}@${dev}` : volumeId,
    pool_id: poolId,
  };
  MOUNT_INFO_CACHE.set(dev, info);
  return info;
}

function selectProbeFixtureEntry(fixture, resolvedTarget) {
  if (!fixture || typeof fixture !== 'object') return null;
  if (Array.isArray(fixture.volumes)) {
    // 按路径前缀最长匹配（同时兼容 macOS /var 与 /private/var 真实路径），支持同次运行验证“低空间卷拦截 → 换大空间卷继续”
    const norm = resolvedTarget.replace(/\\/g, '/');
    let normReal = norm;
    try {
      if (existsSync(resolvedTarget)) normReal = realpathSync(resolvedTarget).replace(/\\/g, '/');
    } catch {
      // keep norm
    }
    const sorted = [...fixture.volumes].sort(
      (a, b) => String(b.path_prefix || '').length - String(a.path_prefix || '').length,
    );
    for (const item of sorted) {
      const prefixAbs = item.path_prefix ? resolve(String(item.path_prefix)) : '';
      const prefix = prefixAbs.replace(/\\/g, '/');
      let prefixReal = prefix;
      try {
        if (prefixAbs && existsSync(prefixAbs)) prefixReal = realpathSync(prefixAbs).replace(/\\/g, '/');
      } catch {
        // keep prefix
      }
      if (
        !prefix ||
        norm === prefix ||
        norm.startsWith(`${prefix}/`) ||
        normReal === prefixReal ||
        normReal.startsWith(`${prefixReal}/`)
      ) {
        return item;
      }
    }
    if (fixture.default) return fixture.default;
    return null;
  }
  return fixture;
}

function normalizeProbeResult(raw, resolvedTarget) {
  if (!raw || typeof raw !== 'object' || raw.fail === true) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'STORAGE_PROBE_FAILED',
      raw?.error || `读盘失败，无法确认工作卷可用空间：${resolvedTarget}`,
      { target: resolvedTarget, reason: raw?.reason || 'PROBE_ERROR' },
    );
  }
  const volumeFreeBytes =
    raw.volume_free_bytes !== undefined
      ? Number(raw.volume_free_bytes)
      : raw.free_bytes !== undefined
        ? Number(raw.free_bytes)
        : raw.free_gb !== undefined
          ? Math.round(Number(raw.free_gb) * GB)
          : NaN;
  const poolFreeBytes =
    raw.pool_free_bytes !== undefined
      ? Number(raw.pool_free_bytes)
      : raw.pool_free_gb !== undefined
        ? Math.round(Number(raw.pool_free_gb) * GB)
        : volumeFreeBytes;
  const quotaRemainingBytes =
    raw.quota_remaining_bytes !== undefined && raw.quota_remaining_bytes !== null
      ? Number(raw.quota_remaining_bytes)
      : raw.quota_remaining_gb !== undefined && raw.quota_remaining_gb !== null
        ? Math.round(Number(raw.quota_remaining_gb) * GB)
        : null;

  if (!Number.isFinite(volumeFreeBytes) || volumeFreeBytes < 0 || !Number.isFinite(poolFreeBytes) || poolFreeBytes < 0) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'STORAGE_PROBE_FAILED',
      `读盘返回无效容量读数（volume=${volumeFreeBytes}, pool=${poolFreeBytes}）`,
      { target: resolvedTarget, volume_free_bytes: volumeFreeBytes, pool_free_bytes: poolFreeBytes },
    );
  }
  if (quotaRemainingBytes !== null && (!Number.isFinite(quotaRemainingBytes) || quotaRemainingBytes < 0)) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'STORAGE_PROBE_FAILED',
      `卷配额读数无效：${quotaRemainingBytes}`,
      { target: resolvedTarget, quota_remaining_bytes: quotaRemainingBytes },
    );
  }

  const effectiveVolumeFree =
    quotaRemainingBytes !== null ? Math.min(volumeFreeBytes, quotaRemainingBytes) : volumeFreeBytes;
  const effectiveFree = Math.min(effectiveVolumeFree, poolFreeBytes);
  const volumeId = String(raw.volume_id || '').trim();
  const poolId = String(raw.pool_id || volumeId || '').trim();
  if (!volumeId || !poolId) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'STORAGE_PROBE_FAILED',
      `读盘缺少工作卷标识或共享容量池标识：${resolvedTarget}`,
      { target: resolvedTarget },
    );
  }

  return {
    target_path: resolvedTarget,
    volume_id: volumeId,
    pool_id: poolId,
    mount_point: raw.mount_point || null,
    filesystem: raw.filesystem || null,
    dev: raw.dev ?? null,
    volume_free_bytes: Math.floor(effectiveVolumeFree),
    pool_free_bytes: Math.floor(poolFreeBytes),
    quota_remaining_bytes: quotaRemainingBytes !== null ? Math.floor(quotaRemainingBytes) : null,
    effective_free_bytes: Math.floor(effectiveFree),
    probed_at: new Date().toISOString(),
  };
}

export function probeVolume(
  targetPath,
  { env = process.env, probeFn, expectedVolumeId, expectedPoolId, expectedDev } = {},
) {
  if (!targetPath || !String(targetPath).trim()) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'STORAGE_PROBE_FAILED', '缺少待探测的工作卷路径');
  }
  const resolvedTarget = resolve(String(targetPath));
  let result;

  if (typeof probeFn === 'function') {
    let raw;
    try {
      raw = probeFn(resolvedTarget);
    } catch (err) {
      if (err instanceof VsError) throw err;
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'STORAGE_PROBE_FAILED',
        `工作卷探测失败（${resolvedTarget}）：${err.message}`,
        { target: resolvedTarget },
      );
    }
    result = normalizeProbeResult(raw, resolvedTarget);
  } else if (env.VIDEO_STUDIO_STORAGE_PROBE) {
    const fixture = readJsonOrFile(
      env.VIDEO_STUDIO_STORAGE_PROBE,
      env,
      'VIDEO_STUDIO_STORAGE_PROBE',
      'STORAGE_PROBE_FAILED',
    );
    const matched = selectProbeFixtureEntry(fixture, resolvedTarget);
    if (!matched) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'STORAGE_PROBE_FAILED',
        `探针配置未覆盖目标路径：${resolvedTarget}`,
        { target: resolvedTarget },
      );
    }
    result = normalizeProbeResult(matched, resolvedTarget);
  } else {
    const existingDir = findNearestExistingDir(resolvedTarget);
    let st;
    try {
      st = statfsSync(existingDir);
    } catch (err) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'STORAGE_PROBE_FAILED',
        `statfs 读取磁盘可用空间失败（${existingDir}）：${err.message}`,
        { target: existingDir },
      );
    }
    const bavail = Number(st?.bavail);
    const bsize = Number(st?.bsize);
    if (!Number.isFinite(bavail) || !Number.isFinite(bsize) || bavail < 0 || bsize <= 0) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'STORAGE_PROBE_FAILED',
        `statfs 返回异常块数或块大小（bavail=${bavail}, bsize=${bsize}）`,
        { target: existingDir },
      );
    }
    const freeBytes = Math.floor(bavail * bsize);
    const info = detectMountAndPool(existingDir);
    result = normalizeProbeResult(
      {
        volume_id: info.volume_id,
        pool_id: info.pool_id,
        mount_point: info.mount_point,
        filesystem: info.filesystem,
        dev: info.dev,
        volume_free_bytes: freeBytes,
        pool_free_bytes: freeBytes,
      },
      existingDir,
    );
  }

  if (expectedVolumeId && result.volume_id !== expectedVolumeId) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'STORAGE_VOLUME_DRIFT',
      `目标工作卷发生漂移：预期 ${expectedVolumeId}，实际 ${result.volume_id}`,
      { expected_volume_id: expectedVolumeId, actual_volume_id: result.volume_id, volume: result },
    );
  }
  if (expectedPoolId && result.pool_id !== expectedPoolId) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'STORAGE_VOLUME_DRIFT',
      `目标共享容量池发生漂移：预期 ${expectedPoolId}，实际 ${result.pool_id}`,
      { expected_pool_id: expectedPoolId, actual_pool_id: result.pool_id, volume: result },
    );
  }
  if (expectedDev !== undefined && expectedDev !== null && result.dev !== null && result.dev !== expectedDev) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'STORAGE_VOLUME_DRIFT',
      `目标设备号发生漂移：预期 ${expectedDev}，实际 ${result.dev}`,
      { expected_dev: expectedDev, actual_dev: result.dev, volume: result },
    );
  }

  return result;
}

export function normalizePeakEstimate({ estimatedBytes, estimatedGb, breakdown, requireExplicit = false } = {}) {
  const cleanBreakdown = {
    media_bytes: 0,
    parallel_frames_bytes: 0,
    encode_bytes: 0,
    volume_pack_bytes: 0,
    verify_restore_bytes: 0,
    other_bytes: 0,
  };

  let hasBreakdown = false;
  if (breakdown !== undefined && breakdown !== null) {
    if (typeof breakdown !== 'object' || Array.isArray(breakdown)) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'STORAGE_ESTIMATE_MISSING',
        '峰值估算 breakdown 必须是对象',
      );
    }
    for (const key of ESTIMATE_COMPONENTS) {
      if (breakdown[key] !== undefined && breakdown[key] !== null) {
        const val = Number(breakdown[key]);
        if (!Number.isFinite(val) || val < 0) {
          throw new VsError(
            EXIT_CODES.CHECK_FAILED,
            'STORAGE_ESTIMATE_MISSING',
            `峰值估算项 ${key} 必须是非负有限数字，收到：${String(breakdown[key])}`,
            { field: key, value: breakdown[key] },
          );
        }
        cleanBreakdown[key] = Math.round(val);
        hasBreakdown = true;
      }
    }
  }

  const explicitBytes = parseFinitePos(estimatedBytes, 'estimated_bytes', 'STORAGE_ESTIMATE_MISSING');
  const explicitGb = parseFinitePos(estimatedGb, 'estimated_gb', 'STORAGE_ESTIMATE_MISSING');

  let totalBytes = null;
  if (hasBreakdown) {
    const sum = ESTIMATE_COMPONENTS.reduce((acc, k) => acc + cleanBreakdown[k], 0);
    if (sum <= 0) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'STORAGE_ESTIMATE_MISSING',
        '峰值估算各项合计必须大于 0 字节',
        { breakdown: cleanBreakdown },
      );
    }
    totalBytes = sum;
  } else if (explicitBytes !== null) {
    totalBytes = Math.round(explicitBytes);
    cleanBreakdown.other_bytes = totalBytes;
  } else if (explicitGb !== null) {
    totalBytes = Math.round(explicitGb * GB);
    cleanBreakdown.other_bytes = totalBytes;
  } else {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'STORAGE_ESTIMATE_MISSING',
      requireExplicit
        ? '缺少显式峰值写入估算（需要 --est-bytes / --est-gb 或 breakdown）'
        : '缺少有效的峰值写入估算，拒绝绕过空间预检',
    );
  }

  return {
    estimated_bytes: totalBytes,
    estimated_gb: Number((totalBytes / GB).toFixed(4)),
    breakdown: cleanBreakdown,
  };
}

// 为真实命令入口计算确定的默认峰值估算（素材 + 并行帧 + 编码 + 分卷 + 校验恢复）。
export function estimateOperationPeak({
  operation,
  width = 1920,
  height = 1080,
  fps = 24,
  durationSec = 10,
  frameCount = null,
  shotCount = 1,
  inputBytes = 0,
  step = null,
  preview = false,
} = {}) {
  const w = Number(width);
  const h = Number(height);
  const f = Number(fps);
  const dur = Number(durationSec);
  const shots = Math.max(1, Number(shotCount) || 1);
  if (!Number.isFinite(w) || w <= 0 || !Number.isFinite(h) || h <= 0 || !Number.isFinite(f) || f <= 0) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'STORAGE_ESTIMATE_MISSING',
      `片子分辨率或帧率无效，无法估算写入峰值（width=${width}, height=${height}, fps=${fps}）`,
    );
  }
  const pixels = w * h;
  const rawFrameBytes = Math.max(256 * 1024, Math.round(pixels * 1.5)); // PNG/临时帧保守估算
  const frames = Number.isFinite(Number(frameCount)) && Number(frameCount) > 0
    ? Number(frameCount)
    : Math.max(1, Math.round(Math.max(1, Number.isFinite(dur) && dur > 0 ? dur : 5) * f));

  const op = String(operation || '').trim().toLowerCase();
  if (op === 'init' || op === 'adopt') {
    const media = Math.max(64 * 1024 * 1024, shots * 32 * 1024 * 1024);
    return normalizePeakEstimate({
      breakdown: {
        media_bytes: media,
        parallel_frames_bytes: Math.round(media * 0.25),
        encode_bytes: Math.round(media * 0.5),
        volume_pack_bytes: Math.round(media * 0.25),
        verify_restore_bytes: Math.round(media * 0.25),
      },
    });
  }
  if (op === 'render') {
    const parallelFrames = rawFrameBytes * frames;
    const encode = preview ? Math.round(parallelFrames * 0.1) : Math.max(32 * 1024 * 1024, Math.round(frames * 1.2 * 1024 * 1024));
    const verify = Math.round(encode * 0.25);
    return normalizePeakEstimate({
      breakdown: {
        media_bytes: Math.max(1024 * 1024, Math.round(inputBytes || 0)),
        parallel_frames_bytes: parallelFrames,
        encode_bytes: encode,
        volume_pack_bytes: 0,
        verify_restore_bytes: verify,
      },
    });
  }
  if (op === 'assemble' || op === 'preview') {
    const base = Math.max(64 * 1024 * 1024, Math.round(inputBytes || 0) * 2, Math.round(frames * 1.5 * 1024 * 1024));
    return normalizePeakEstimate({
      breakdown: {
        media_bytes: Math.round(base * 0.25),
        parallel_frames_bytes: Math.round(rawFrameBytes * Math.min(frames, 48)),
        encode_bytes: base,
        volume_pack_bytes: Math.round(base * 0.5),
        verify_restore_bytes: Math.round(base * 0.5),
      },
    });
  }
  if (op === 'order_add' || op === 'order_upgrade') {
    const isVideo = String(step || '').toLowerCase() === 'video' || op === 'order_upgrade';
    const media = isVideo
      ? Math.max(128 * 1024 * 1024, Math.round(Math.max(1, dur || 5) * 25 * 1024 * 1024))
      : Math.max(16 * 1024 * 1024, Math.round(rawFrameBytes * 4));
    return normalizePeakEstimate({
      breakdown: {
        media_bytes: media,
        parallel_frames_bytes: isVideo ? Math.round(media * 0.2) : 0,
        encode_bytes: isVideo ? Math.round(media * 0.5) : Math.round(media * 0.1),
        volume_pack_bytes: Math.round(media * 0.2),
        verify_restore_bytes: Math.round(media * 0.2),
      },
    });
  }
  if (op === 'order_collect' || op === 'order_trim') {
    const media = Math.max(16 * 1024 * 1024, Math.round((inputBytes || 0) * 1.5));
    return normalizePeakEstimate({
      breakdown: {
        media_bytes: media,
        parallel_frames_bytes: 0,
        encode_bytes: op === 'order_trim' ? media : Math.round(media * 0.1),
        volume_pack_bytes: 0,
        verify_restore_bytes: Math.round(media * 0.25),
      },
    });
  }
  if (op === 'archive' || op === 'restore') {
    const base = Math.max(32 * 1024 * 1024, Math.round(inputBytes || 0));
    return normalizePeakEstimate({
      breakdown: {
        media_bytes: 0,
        parallel_frames_bytes: 0,
        encode_bytes: 0,
        volume_pack_bytes: base,
        verify_restore_bytes: base,
      },
    });
  }
  throw new VsError(
    EXIT_CODES.CHECK_FAILED,
    'STORAGE_ESTIMATE_MISSING',
    `未知写入动作 ${operation} 且未提供峰值估算`,
  );
}

// ---------- 原子预留台账 ----------

function reservationsRoot(env = process.env) {
  const base = join(resolveStateDir({ env }), 'storage-reservations');
  mkdirSync(base, { recursive: true, mode: 0o700 });
  return base;
}

function reservationFileName(taskKey) {
  const hash = createHash('sha256').update(String(taskKey)).digest('hex').slice(0, 32);
  return `res-${hash}.json`;
}

const VALID_LIFECYCLES = new Set(['process', 'order_pending', 'manual_hold']);

function checkPidLiveness(pidRaw) {
  const pid = Number(pidRaw);
  if (!Number.isSafeInteger(pid) || pid <= 0) return 'unknown';
  try {
    process.kill(pid, 0);
    return 'alive';
  } catch (err) {
    if (err?.code === 'ESRCH') return 'dead';
    if (err?.code === 'EPERM') return 'alive';
    return 'unknown';
  }
}

function checkOrderSettled(filmDir, orderId, creatorPid, ledgerRecorded) {
  if (!filmDir || !orderId) return 'unknown';
  const ordersPath = join(resolve(filmDir), 'orders.jsonl');
  const st = lstatOrNull(ordersPath);
  if (!st) {
    // 订单已入账后若目录改名/卸载导致账本暂不可见，不得误判为 dead（保守返回 unknown 保留预留）；
    // 仅在尚未入账且创建进程已确认退出时才判定 dead。
    if (ledgerRecorded === true) return 'unknown';
    return checkPidLiveness(creatorPid);
  }
  if (st.isSymbolicLink() || !st.isFile()) return 'unknown';
  try {
    let sawOrder = false;
    for (const line of readFileSync(ordersPath, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      const row = JSON.parse(line);
      if (row?.order_id !== orderId) continue;
      if (row.type === 'collect' || row.source === 'collect' || row.type === 'fail') return 'dead';
      if (row.type === 'order') sawOrder = true;
    }
    if (sawOrder) return 'alive';
    if (ledgerRecorded === true) return 'unknown';
    // orders.jsonl 尚未追加本单（可能仍在 addOrder 执行窗口中）：确认创建进程是否已退出
    return checkPidLiveness(creatorPid);
  } catch {
    return 'unknown';
  }
}

export function defaultIsWriterAlive(reservation) {
  const lc = reservation?.lifecycle;
  if (!VALID_LIFECYCLES.has(lc)) {
    // 兼容锁持有人文件（仅含 { pid, at }）与缺生命周期的异常预留：仅在明显为 lock owner（无 schema）时查 pid
    if (reservation && !('schema' in reservation) && reservation.pid !== undefined) {
      return checkPidLiveness(reservation.pid);
    }
    return 'unknown';
  }
  if (lc === 'order_pending') {
    return checkOrderSettled(reservation.film_dir, reservation.order_id, reservation.pid, reservation.ledger_recorded === true);
  }
  if (lc === 'manual_hold') {
    return 'alive';
  }
  return checkPidLiveness(reservation.pid);
}

// 先写持有人再原子发布非空目录。只移除观察到的唯一持有人文件，
// 另一等待者即使同时判定旧进程已退出，也不能递归删除新进程的锁。
export function withStorageLock(lockDir, fn, { waitMs = LOCK_TIMEOUT_MS, busyCode = 'STORAGE_LOCK_BUSY' } = {}) {
  const pending = mkdtempSync(join(dirname(lockDir), 'pending-'));
  const owner = 'owner-' + randomBytes(12).toString('hex') + '.json';
  const deadline = Date.now() + waitMs;
  try {
    writeFileSync(join(pending, owner), JSON.stringify({ pid: process.pid, at: Date.now() }));
    while (true) {
      try {
        if (lstatOrNull(lockDir)?.isDirectory()) {
          const files = readdirSync(lockDir);
          if (files.length === 1 && /^owner(?:-[a-f0-9]{24})?\.json$/.test(files[0])) {
            const file = join(lockDir, files[0]);
            if (lstatOrNull(file)?.isFile() && defaultIsWriterAlive(JSON.parse(readFileSync(file, 'utf8'))) === 'dead') {
              unlinkSync(file);
            }
          }
        }
        renameSync(pending, lockDir);
        break;
      } catch (err) {
        if (!['EEXIST', 'ENOTEMPTY', 'ENOENT'].includes(err.code)) throw err;
        if (Date.now() >= deadline) {
          throw new VsError(EXIT_CODES.RULE_REJECTED, busyCode, '工作卷预留或回收锁正在使用，请稍后重试');
        }
        sleepSync(20);
      }
    }
  } catch (err) {
    rmSync(pending, { recursive: true, force: true });
    throw err;
  }
  try {
    return fn();
  } finally {
    unlinkSync(join(lockDir, owner));
    try { rmdirSync(lockDir); } catch (err) {
      if (!['ENOTEMPTY', 'EEXIST', 'ENOENT'].includes(err.code)) throw err;
    }
  }
}

export function withReservationLock(env, fn) {
  const root = reservationsRoot(env);
  return withStorageLock(join(root, '.lock'), () => fn(root));
}

export function listStorageReservationsUnlocked(root, { volumeId, poolId, isWriterAliveFn = defaultIsWriterAlive } = {}) {
  const all = readAllReservations(root);
  const items = all
    .map(({ doc }) => ({
      ...doc,
      writer_status: isWriterAliveFn(doc),
    }))
    .filter((r) => (!volumeId || r.volume_id === volumeId) && (!poolId || r.pool_id === poolId));
  return { ok: true, count: items.length, reservations: items };
}

export function listStorageReservationsWithoutCallbacks(root, priorByTaskKey = new Map()) {
  const all = readAllReservations(root);
  return all.map(({ doc }) => {
    const prior = priorByTaskKey.get(doc.task_key);
    const status =
      prior && prior.reservation_id === doc.reservation_id && prior.updated_at === doc.updated_at
        ? prior.writer_status
        : 'unknown';
    return { ...doc, writer_status: status };
  });
}

function readAllReservations(root) {
  const out = [];
  if (!existsSync(root)) return out;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.name === '.lock' || entry.name.startsWith('pending-') || entry.name.includes('.tmp-')) continue;
    if (!entry.name.startsWith('res-') || !entry.name.endsWith('.json')) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'STORAGE_RESERVATION_CORRUPT',
        `预留目录存在异常条目，无法确认在途占用：${entry.name}`,
        { file: entry.name },
      );
    }
    const abs = join(root, entry.name);
    const st = lstatOrNull(abs);
    if (!st || st.isSymbolicLink() || !st.isFile() || st.nlink > 1) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'STORAGE_RESERVATION_CORRUPT',
        `预留记录不是普通独立文件，无法确认在途占用：${entry.name}`,
        { file: entry.name },
      );
    }
    let doc;
    try {
      doc = JSON.parse(readFileSync(abs, 'utf8'));
    } catch {
      // 损坏的预留文件不能静默吞掉导致超发：抛错暂停新写入
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'STORAGE_RESERVATION_CORRUPT',
        `预留记录损坏，无法确认在途占用：${entry.name}`,
        { file: entry.name },
      );
    }
    const estBytes = doc?.estimated_bytes;
    const flushedBytes = doc?.flushed_bytes;
    const remBytes = doc?.remaining_reserved_bytes;
    const valid =
      doc &&
      typeof doc === 'object' &&
      !Array.isArray(doc) &&
      doc.schema === RESERVATION_SCHEMA &&
      typeof doc.task_key === 'string' &&
      doc.task_key.trim().length > 0 &&
      typeof doc.volume_id === 'string' &&
      doc.volume_id.trim().length > 0 &&
      typeof doc.pool_id === 'string' &&
      doc.pool_id.trim().length > 0 &&
      typeof estBytes === 'number' &&
      Number.isFinite(estBytes) &&
      estBytes >= 0 &&
      typeof flushedBytes === 'number' &&
      Number.isFinite(flushedBytes) &&
      flushedBytes >= 0 &&
      flushedBytes <= estBytes &&
      typeof remBytes === 'number' &&
      Number.isFinite(remBytes) &&
      remBytes === Math.max(0, estBytes - flushedBytes) &&
      doc.status === 'active' &&
      VALID_LIFECYCLES.has(doc.lifecycle) &&
      (doc.lifecycle !== 'order_pending' ||
        (typeof doc.order_id === 'string' && doc.order_id.trim().length > 0 &&
         typeof doc.film_dir === 'string' && doc.film_dir.trim().length > 0 &&
         typeof doc.ledger_recorded === 'boolean')) &&
      (doc.lifecycle !== 'process' || (Number.isSafeInteger(Number(doc.pid)) && Number(doc.pid) > 0));
    if (!valid) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'STORAGE_RESERVATION_CORRUPT',
        `预留记录缺少必需字段或格式无效，无法确认在途占用：${entry.name}`,
        { file: entry.name },
      );
    }
    out.push({ abs, doc });
  }
  return out;
}

function writeReservationAtomic(root, doc) {
  const target = join(root, reservationFileName(doc.task_key));
  const tmp = `${target}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, target);
  return target;
}

function evaluateCapacity({ probe, policy, estimate, activeReservations, ownTaskKey = null }) {
  const volPolicy = policy.volumes?.[probe.volume_id] || policy.volumes?.[probe.pool_id] || null;
  let minFreeBytes = policy.min_free_bytes;
  if (volPolicy && (volPolicy.min_free_bytes !== undefined || volPolicy.min_free_gb !== undefined)) {
    minFreeBytes =
      volPolicy.min_free_bytes !== undefined
        ? Math.round(parseFiniteNonNeg(volPolicy.min_free_bytes, 'volume.min_free_bytes'))
        : Math.round(parseFiniteNonNeg(volPolicy.min_free_gb, 'volume.min_free_gb') * GB);
  }

  let effectiveVolumeFree = probe.volume_free_bytes;
  if (volPolicy && (volPolicy.quota_remaining_bytes !== undefined || volPolicy.quota_remaining_gb !== undefined)) {
    const q =
      volPolicy.quota_remaining_bytes !== undefined
        ? Math.round(parseFiniteNonNeg(volPolicy.quota_remaining_bytes, 'volume.quota_remaining_bytes'))
        : Math.round(parseFiniteNonNeg(volPolicy.quota_remaining_gb, 'volume.quota_remaining_gb') * GB);
    effectiveVolumeFree = Math.min(effectiveVolumeFree, q);
  }
  const effectivePoolFree = probe.pool_free_bytes;

  let otherVolumeReserved = 0;
  let otherPoolReserved = 0;
  const competing = [];
  for (const item of activeReservations) {
    const r = item.doc;
    if (ownTaskKey && r.task_key === ownTaskKey) continue;
    const rem = Number(r.remaining_reserved_bytes ?? r.estimated_bytes);
    if (!Number.isFinite(rem) || rem < 0) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'STORAGE_RESERVATION_CORRUPT',
        `在途预留金额无效（task=${r.task_key}）`,
        { task_key: r.task_key },
      );
    }
    if (r.volume_id === probe.volume_id) otherVolumeReserved += rem;
    if (r.pool_id === probe.pool_id) {
      otherPoolReserved += rem;
      competing.push({
        task_key: r.task_key,
        operation: r.operation,
        volume_id: r.volume_id,
        pool_id: r.pool_id,
        remaining_reserved_bytes: rem,
        pid: r.pid,
      });
    }
  }

  const availableOnVolume = effectiveVolumeFree - otherVolumeReserved;
  const availableOnPool = effectivePoolFree - otherPoolReserved;
  const effectiveAvailable = Math.min(availableOnVolume, availableOnPool);
  const constrainedBy = availableOnVolume <= availableOnPool ? 'volume' : 'pool';
  const remainingAfter = effectiveAvailable - estimate.estimated_bytes;
  const headroom = remainingAfter - minFreeBytes;
  const allowed = headroom >= 0;

  return {
    ok: allowed,
    allowed,
    code: allowed ? 'STORAGE_OK' : 'STORAGE_INSUFFICIENT',
    constrained_by: constrainedBy,
    volume: probe,
    policy: {
      min_free_bytes: minFreeBytes,
      min_free_gb: Number((minFreeBytes / GB).toFixed(3)),
      source: policy.source,
    },
    estimate,
    other_volume_reserved_bytes: otherVolumeReserved,
    other_pool_reserved_bytes: otherPoolReserved,
    effective_available_bytes: effectiveAvailable,
    remaining_after_bytes: remainingAfter,
    headroom_bytes: headroom,
    competing_reservations: competing,
  };
}

export function listStorageReservations({ env = process.env, volumeId, poolId, isWriterAliveFn = defaultIsWriterAlive } = {}) {
  const root = reservationsRoot(env);
  const all = readAllReservations(root);
  const items = all
    .map(({ doc }) => ({
      ...doc,
      writer_status: isWriterAliveFn(doc),
    }))
    .filter((r) => (!volumeId || r.volume_id === volumeId) && (!poolId || r.pool_id === poolId));
  return { ok: true, count: items.length, reservations: items };
}

export function checkStoragePreflight(
  targetPath,
  {
    env = process.env,
    configPath,
    filmDir,
    policyPath,
    policy,
    minFreeGb,
    minFreeBytes,
    estimatedBytes,
    estimatedGb,
    breakdown,
    operation,
    estimateContext,
    taskKey = null,
    probeFn,
    expectedVolumeId,
    expectedPoolId,
    expectedDev,
    isWriterAliveFn = defaultIsWriterAlive,
    throwOnReject = true,
  } = {},
) {
  const resolvedPolicy = resolveStoragePolicy(filmDir || targetPath, {
    env,
    configPath,
    policyPath,
    policy,
    minFreeGb,
    minFreeBytes,
  });

  const estimate =
    estimatedBytes !== undefined || estimatedGb !== undefined || breakdown !== undefined
      ? normalizePeakEstimate({
          estimatedBytes,
          estimatedGb,
          breakdown,
          requireExplicit: resolvedPolicy.require_explicit_estimate,
        })
      : resolvedPolicy.require_explicit_estimate
        ? normalizePeakEstimate({ requireExplicit: true })
        : estimateOperationPeak({ operation, ...(estimateContext || {}) });

  const probe = probeVolume(targetPath, {
    env,
    probeFn,
    expectedVolumeId,
    expectedPoolId,
    expectedDev,
  });

  const root = reservationsRoot(env);
  const active = readAllReservations(root).filter(({ doc }) => {
    const status = isWriterAliveFn(doc);
    // 只有明确确认已退出的写入者不占只读检查？不：未释放的预留在清理前仍计入在途，防止读查与实际预留口径不一致
    return status !== 'released';
  });

  const decision = evaluateCapacity({
    probe,
    policy: resolvedPolicy,
    estimate,
    activeReservations: active,
    ownTaskKey: taskKey,
  });

  if (!decision.allowed && throwOnReject) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'STORAGE_INSUFFICIENT',
      `目标工作卷空间不足（受 ${decision.constrained_by} 约束）：可用 ${(decision.effective_available_bytes / GB).toFixed(2)} GB，` +
        `预计峰值 ${(estimate.estimated_bytes / GB).toFixed(2)} GB，保底 ${(decision.policy.min_free_bytes / GB).toFixed(2)} GB，` +
        `缺口 ${(Math.abs(decision.headroom_bytes) / GB).toFixed(2)} GB`,
      decision,
    );
  }
  return decision;
}

export function acquireStorageReservation(
  targetPath,
  {
    taskKey,
    filmCodename = '',
    filmDir = null,
    operation = 'manual',
    env = process.env,
    configPath,
    policyPath,
    policy,
    minFreeGb,
    minFreeBytes,
    estimatedBytes,
    estimatedGb,
    breakdown,
    estimateContext,
    probeFn,
    expectedVolumeId,
    expectedPoolId,
    expectedDev,
    pid = process.pid,
    writerMarker = null,
    ownerToken = null,
    lifecycle = 'process',
    ledgerRecorded = false,
    orderId = null,
    allowOrderReuse = false,
    allowVolumeSwitch = false,
    isWriterAliveFn = defaultIsWriterAlive,
  } = {},
) {
  const cleanKey = String(taskKey ?? '').trim();
  if (!cleanKey) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_TASK_KEY', '工作卷预留需要提供 taskKey');
  }
  const pidNum = Number(pid);
  if (!Number.isSafeInteger(pidNum) || pidNum <= 0) {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_PID', `工作卷预留 pid 必须是正整数，收到：${String(pid)}`);
  }

  const resolvedPolicy = resolveStoragePolicy(filmDir || targetPath, {
    env,
    configPath,
    policyPath,
    policy,
    minFreeGb,
    minFreeBytes,
  });

  const estimate =
    estimatedBytes !== undefined || estimatedGb !== undefined || breakdown !== undefined
      ? normalizePeakEstimate({
          estimatedBytes,
          estimatedGb,
          breakdown,
          requireExplicit: resolvedPolicy.require_explicit_estimate,
        })
      : resolvedPolicy.require_explicit_estimate
        ? normalizePeakEstimate({ requireExplicit: true })
        : estimateOperationPeak({ operation, ...(estimateContext || {}) });

  return withReservationLock(env, (root) => {
    // 1. 仅回收确认已退出的陈旧预留；alive 或 unknown 一律保留（不误释放）
    const existingAll = readAllReservations(root);
    const active = [];
    let existingOwn = null;
    for (const item of existingAll) {
      if (item.doc.task_key === cleanKey) {
        existingOwn = item;
        active.push(item);
        continue;
      }
      const writerStatus = isWriterAliveFn(item.doc);
      if (writerStatus === 'dead') {
        rmSync(item.abs, { force: true });
      } else {
        active.push(item);
      }
    }

    // 1b. 同一 task_key 已有其他活跃/状态不明的写入者时，禁止并发复用或覆盖预留
    let previousOrderReservation = null;
    if (existingOwn) {
      const existingStatus = isWriterAliveFn(existingOwn.doc);
      const isOrderHandover =
        allowOrderReuse &&
        existingOwn.doc.lifecycle === 'order_pending' &&
        orderId &&
        existingOwn.doc.order_id === orderId;
      if (isOrderHandover) {
        previousOrderReservation = { ...existingOwn.doc };
      }
      const samePid = Number(existingOwn.doc.pid) === Number(pid);
      const markerConflict = Boolean(
        writerMarker && existingOwn.doc.writer_marker && existingOwn.doc.writer_marker !== writerMarker,
      );
      const tokenConflict = Boolean(
        existingOwn.doc.owner_token &&
          (!ownerToken || existingOwn.doc.owner_token !== ownerToken),
      );
      if (!isOrderHandover && existingStatus !== 'dead' && (!samePid || markerConflict || tokenConflict || existingOwn.doc.lifecycle === 'manual_hold')) {
        throw new VsError(
          EXIT_CODES.RULE_REJECTED,
          'STORAGE_TASK_CONFLICT',
          `同一任务 ${cleanKey} 已有活跃写入者（pid=${existingOwn.doc.pid}，status=${existingStatus}），禁止并发复用或覆盖预留`,
          {
            task_key: cleanKey,
            existing_pid: existingOwn.doc.pid,
            pid: Number(pid),
            writer_status: existingStatus,
          },
        );
      }
    }

    // 2. 若重试同一 task_key，核对卷是否漂移（显式换卷除外）
    const effectiveExpectedVol =
      expectedVolumeId || (!allowVolumeSwitch && existingOwn ? existingOwn.doc.volume_id : undefined);
    const effectiveExpectedPool =
      expectedPoolId || (!allowVolumeSwitch && existingOwn ? existingOwn.doc.pool_id : undefined);

    const probe = probeVolume(targetPath, {
      env,
      probeFn,
      expectedVolumeId: effectiveExpectedVol,
      expectedPoolId: effectiveExpectedPool,
      expectedDev,
    });

    // 3. 重试与阶段扩量均重查全量空间，不绕过检查；若接管在途订单预留，保留其生命周期与不低于原额度的预留上限（只扩不缩）
    const effectiveEstimate =
      previousOrderReservation && Number(previousOrderReservation.estimated_bytes || 0) > estimate.estimated_bytes
        ? {
            ...estimate,
            estimated_bytes: Number(previousOrderReservation.estimated_bytes),
            breakdown: previousOrderReservation.breakdown || estimate.breakdown,
          }
        : estimate;
    const effectiveLifecycle = previousOrderReservation ? 'order_pending' : String(lifecycle || existingOwn?.doc.lifecycle || 'process');

    const decision = evaluateCapacity({
      probe,
      policy: resolvedPolicy,
      estimate: effectiveEstimate,
      activeReservations: active,
      ownTaskKey: cleanKey,
    });

    if (!decision.allowed) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'STORAGE_INSUFFICIENT',
        `目标工作卷空间不足（受 ${decision.constrained_by} 约束）：可用 ${(decision.effective_available_bytes / GB).toFixed(2)} GB，` +
          `预计峰值 ${(effectiveEstimate.estimated_bytes / GB).toFixed(2)} GB，保底 ${(decision.policy.min_free_bytes / GB).toFixed(2)} GB，` +
          `缺口 ${(Math.abs(decision.headroom_bytes) / GB).toFixed(2)} GB`,
        decision,
      );
    }

    const now = new Date().toISOString();
    const reused = Boolean(existingOwn);
    const expanded = Boolean(existingOwn && effectiveEstimate.estimated_bytes > Number(existingOwn.doc.estimated_bytes || 0));
    const reservation = {
      schema: RESERVATION_SCHEMA,
      reservation_id: existingOwn?.doc.reservation_id || `rsv-${randomBytes(6).toString('hex')}`,
      task_key: cleanKey,
      film_codename: String(filmCodename || existingOwn?.doc.film_codename || ''),
      film_dir: filmDir ? resolve(filmDir) : resolve(targetPath),
      operation: String(operation),
      lifecycle: effectiveLifecycle,
      ...(effectiveLifecycle === 'order_pending'
        ? { ledger_recorded: Boolean(existingOwn?.doc.ledger_recorded || ledgerRecorded) }
        : {}),
      order_id: orderId || existingOwn?.doc.order_id || null,
      volume_id: probe.volume_id,
      pool_id: probe.pool_id,
      mount_point: probe.mount_point,
      dev: probe.dev,
      estimated_bytes: effectiveEstimate.estimated_bytes,
      breakdown: effectiveEstimate.breakdown,
      flushed_bytes: existingOwn?.doc.flushed_bytes || 0,
      remaining_reserved_bytes: Math.max(0, effectiveEstimate.estimated_bytes - (existingOwn?.doc.flushed_bytes || 0)),
      pid: Number(pid),
      writer_marker: writerMarker || existingOwn?.doc.writer_marker || null,
      owner_token: ownerToken || existingOwn?.doc.owner_token || null,
      created_at: existingOwn?.doc.created_at || now,
      updated_at: now,
      retry_count: existingOwn ? Number(existingOwn.doc.retry_count || 0) + 1 : 0,
      status: 'active',
    };

    const filePath = writeReservationAtomic(root, reservation);
    return {
      ok: true,
      reused,
      expanded,
      reservation,
      previous_reservation: previousOrderReservation,
      reservation_file: filePath,
      check: decision,
    };
  });
}

export function markOrderReservationRecorded(
  taskKey,
  { env = process.env, ownerToken = null, reservationId = null } = {},
) {
  const cleanKey = String(taskKey ?? '').trim();
  if (!cleanKey) return { ok: false, updated: false };
  return withReservationLock(env, (root) => {
    const abs = join(root, reservationFileName(cleanKey));
    const st = lstatOrNull(abs);
    if (!st || st.isSymbolicLink() || !st.isFile() || st.nlink > 1) {
      return { ok: false, updated: false };
    }
    const doc = JSON.parse(readFileSync(abs, 'utf8'));
    if (ownerToken && doc.owner_token && doc.owner_token !== ownerToken) {
      return { ok: false, updated: false };
    }
    if (reservationId && doc.reservation_id && doc.reservation_id !== reservationId) {
      return { ok: false, updated: false };
    }
    if (doc.lifecycle === 'order_pending' && doc.ledger_recorded !== true) {
      doc.ledger_recorded = true;
      doc.updated_at = new Date().toISOString();
      writeReservationAtomic(root, doc);
    }
    return { ok: true, updated: true, reservation: doc };
  });
}

export function releaseStorageReservation(
  taskKey,
  {
    env = process.env,
    reason = 'completed',
    pid = undefined,
    ownerToken = null,
    reservationId = null,
    isWriterAliveFn = defaultIsWriterAlive,
  } = {},
) {
  const cleanKey = String(taskKey ?? '').trim();
  if (!cleanKey) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_TASK_KEY', '释放预留需要提供 taskKey');
  }
  return withReservationLock(env, (root) => {
    const abs = join(root, reservationFileName(cleanKey));
    const st = lstatOrNull(abs);
    if (!st || !st.isFile()) {
      return { ok: true, released: false, reason: 'NOT_FOUND', task_key: cleanKey };
    }
    const doc = JSON.parse(readFileSync(abs, 'utf8'));
    if (reason !== 'completed') {
      const writerStatus = isWriterAliveFn(doc);
      if (writerStatus !== 'dead') {
        throw new VsError(
          EXIT_CODES.RULE_REJECTED,
          'WRITER_STILL_ACTIVE',
          `写入者状态为 ${writerStatus}，未确认停止前不得释放预留：${cleanKey}`,
          { task_key: cleanKey, pid: doc.pid, writer_status: writerStatus },
        );
      }
    } else {
      const tokenMatches = Boolean(ownerToken && doc.owner_token && doc.owner_token === ownerToken);
      const idMatches = Boolean(reservationId && doc.reservation_id && doc.reservation_id === reservationId);
      if (ownerToken && doc.owner_token && !tokenMatches) {
        throw new VsError(
          EXIT_CODES.RULE_REJECTED,
          'WRITER_MISMATCH',
          `预留持有人不匹配，拒绝释放其他写入者的预留：${cleanKey}`,
          { task_key: cleanKey, pid: doc.pid },
        );
      }
      if (reservationId && doc.reservation_id && !idMatches) {
        throw new VsError(
          EXIT_CODES.RULE_REJECTED,
          'WRITER_MISMATCH',
          `预留编号不匹配，拒绝释放其他写入者的预留：${cleanKey}`,
          { task_key: cleanKey, reservation_id: doc.reservation_id },
        );
      }
      if ((doc.owner_token || doc.lifecycle === 'manual_hold') && !tokenMatches && !idMatches) {
        const writerStatus = isWriterAliveFn(doc);
        if (writerStatus !== 'dead') {
          throw new VsError(
            EXIT_CODES.RULE_REJECTED,
            'WRITER_MISMATCH',
            `缺少匹配的预留持有人凭据（--owner-token 或 --reservation-id），且写入者未确认停止（status=${writerStatus}），拒绝释放：${cleanKey}`,
            { task_key: cleanKey, pid: doc.pid, writer_status: writerStatus },
          );
        }
      }
      if (!tokenMatches && !idMatches) {
        const effectivePid = pid !== undefined ? Number(pid) : process.pid;
        if (doc.pid !== undefined && Number(doc.pid) !== effectivePid) {
          const writerStatus = isWriterAliveFn(doc);
          if (writerStatus !== 'dead') {
            throw new VsError(
              EXIT_CODES.RULE_REJECTED,
              'WRITER_STILL_ACTIVE',
              `预留归属其他活跃进程（pid=${doc.pid}，status=${writerStatus}），拒绝由 pid=${effectivePid} 释放：${cleanKey}`,
              { task_key: cleanKey, pid: doc.pid, caller_pid: effectivePid, writer_status: writerStatus },
            );
          }
        }
      }
    }
    rmSync(abs, { force: true });
    return { ok: true, released: true, reason, reservation: doc };
  });
}

export function withStorageReservationSync(targetPath, opts, fn) {
  const ownerToken = opts?.ownerToken || `own-${randomBytes(6).toString('hex')}`;
  const acquired = acquireStorageReservation(targetPath, { ...opts, ownerToken });
  const releaseOpts = {
    env: opts.env,
    reason: 'completed',
    pid: acquired.reservation.pid,
    ownerToken,
    reservationId: acquired.reservation.reservation_id,
    isWriterAliveFn: opts.isWriterAliveFn,
  };
  try {
    const result = fn(acquired);
    releaseStorageReservation(acquired.reservation.task_key, releaseOpts);
    return result;
  } catch (err) {
    const keepOrderPending = Boolean(opts.keepOnErrorIfOrderHandover && acquired.previous_reservation);
    if (!opts.keepOnError && !keepOrderPending) {
      try {
        releaseStorageReservation(acquired.reservation.task_key, releaseOpts);
      } catch {
        // 保留原始业务错误
      }
    }
    throw err;
  }
}

export async function withStorageReservationAsync(targetPath, opts, fn) {
  const ownerToken = opts?.ownerToken || `own-${randomBytes(6).toString('hex')}`;
  const acquired = acquireStorageReservation(targetPath, { ...opts, ownerToken });
  const releaseOpts = {
    env: opts.env,
    reason: 'completed',
    pid: acquired.reservation.pid,
    ownerToken,
    reservationId: acquired.reservation.reservation_id,
    isWriterAliveFn: opts.isWriterAliveFn,
  };
  try {
    const result = await fn(acquired);
    releaseStorageReservation(acquired.reservation.task_key, releaseOpts);
    return result;
  } catch (err) {
    if (!opts.keepOnError) {
      try {
        releaseStorageReservation(acquired.reservation.task_key, releaseOpts);
      } catch {
        // 保留原始业务错误
      }
    }
    throw err;
  }
}

export function storageOptionsFromFlags(flags = {}, env = process.env) {
  return {
    env,
    policyPath: typeof flags['storage-policy'] === 'string' ? flags['storage-policy'] : undefined,
    minFreeGb: flags['min-free-gb'],
    minFreeBytes: flags['min-free-bytes'],
    estimatedGb: flags['est-gb'],
    estimatedBytes: flags['est-bytes'],
  };
}
