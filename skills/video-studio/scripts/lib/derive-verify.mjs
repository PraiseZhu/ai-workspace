import { spawnSync } from 'node:child_process';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import dgram from 'node:dgram';
import dns from 'node:dns';
import fs, {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { EXIT_CODES, VsError } from './paths.mjs';

const SHA256_RE = /^[0-9a-f]{64}$/i;
const WINDOWS_ABS_RE = /^[A-Za-z]:[\\/]/;
const ALLOWED_SCRIPT_EXTS = new Set(['.mjs', '.js', '.cjs']);
const ALLOWED_STILL_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const DEFAULT_TIMEOUT_MS = 120_000;

const VERIFIED_PROOFS = new WeakSet();

function readPngDimensions(buf) {
  if (buf.length < 24) return null;
  if (
    buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47 ||
    buf[4] !== 0x0d || buf[5] !== 0x0a || buf[6] !== 0x1a || buf[7] !== 0x0a
  ) {
    return null;
  }
  if (buf.toString('ascii', 12, 16) !== 'IHDR') return null;
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  return width > 0 && height > 0 ? { width, height } : null;
}

function readJpegDimensions(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 4 <= buf.length) {
    while (offset < buf.length && buf[offset] === 0xff) offset += 1;
    if (offset >= buf.length) break;
    const marker = buf[offset++];
    if (marker === 0xd9 || marker === 0xda) break;
    if (offset + 2 > buf.length) break;
    const segLen = buf.readUInt16BE(offset);
    if (segLen < 2 || offset + segLen > buf.length) break;
    if (
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    ) {
      if (offset + 7 > buf.length) break;
      const height = buf.readUInt16BE(offset + 3);
      const width = buf.readUInt16BE(offset + 5);
      return width > 0 && height > 0 ? { width, height } : null;
    }
    offset += segLen;
  }
  return null;
}

function readWebpDimensions(buf) {
  if (buf.length < 30) return null;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') return null;
  const chunk = buf.toString('ascii', 12, 16);
  if (chunk === 'VP8X') {
    const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
    const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (chunk === 'VP8 ' && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
    const width = buf.readUInt16LE(26) & 0x3fff;
    const height = buf.readUInt16LE(28) & 0x3fff;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (chunk === 'VP8L' && buf[20] === 0x2f) {
    const bits = buf.readUInt32LE(21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >> 14) & 0x3fff) + 1;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  return null;
}

function assertStaticStillImage(absPath, relPath, label) {
  const ext = extname(relPath).toLowerCase();
  if (!ALLOWED_STILL_EXTS.has(ext)) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'DERIVE_NOT_STILL_IMAGE',
      `${label} 必须为静帧图片（${[...ALLOWED_STILL_EXTS].join('/')}）：${relPath}`,
    );
  }
  const buf = readFileSync(absPath);
  const dims =
    ext === '.png'
      ? readPngDimensions(buf)
      : ext === '.webp'
        ? readWebpDimensions(buf)
        : readJpegDimensions(buf);
  if (!dims) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'DERIVE_NOT_STILL_IMAGE',
      `${label} 不是合法的静帧图片内容（与扩展名 ${ext} 不符）：${relPath}`,
    );
  }
}

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function sha256FileLocal(filePath) {
  return sha256Buffer(readFileSync(filePath));
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isInsideDir(parentReal, childReal) {
  const rel = relative(parentReal, childReal).replace(/\\/g, '/');
  return Boolean(rel && rel !== '.' && rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel));
}

function isSameOrInsideDir(parentReal, childReal) {
  if (parentReal === childReal) return true;
  return isInsideDir(parentReal, childReal);
}

function toPosixRel(rootDir, absPath) {
  return relative(resolve(rootDir), resolve(absPath)).replace(/\\/g, '/');
}

function normalizeRelPath(rawPath, label) {
  if (typeof rawPath !== 'string') {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'BAD_DERIVE_SPEC', `${label} 必须为非空相对路径字符串`);
  }
  const trimmed = rawPath.trim();
  if (!trimmed || /[\x00-\x1f]/.test(trimmed)) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'BAD_DERIVE_SPEC', `${label} 路径无效`);
  }
  if (isAbsolute(trimmed) || WINDOWS_ABS_RE.test(trimmed) || trimmed.startsWith('~')) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'BAD_DERIVE_SPEC', `${label} 必须为片内相对路径：${trimmed}`);
  }
  const posix = trimmed.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\.\//, '');
  const parts = posix.split('/');
  if (!parts.length || parts.some((p) => !p || p === '.' || p === '..')) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'BAD_DERIVE_SPEC', `${label} 不允许空段、. 或 ..：${trimmed}`);
  }
  return parts.join('/');
}

function hasSymlinkSegment(rootDir, relPath) {
  const parts = String(relPath ?? '').split('/').filter(Boolean);
  if (!parts.length || parts.some((p) => p === '.' || p === '..')) return true;
  let cur = resolve(rootDir);
  for (const part of parts) {
    cur = join(cur, part);
    let st;
    try {
      st = lstatSync(cur, { throwIfNoEntry: false });
    } catch {
      return true;
    }
    if (!st || st.isSymbolicLink()) return true;
  }
  return false;
}

function parsePathAndOptionalSha(value, label) {
  if (typeof value === 'string') {
    return { path: normalizeRelPath(value, label), sha256: null };
  }
  if (isPlainObject(value)) {
    const p = normalizeRelPath(value.path, label);
    let sha = null;
    if (value.sha256 !== undefined && value.sha256 !== null) {
      if (typeof value.sha256 !== 'string' || !SHA256_RE.test(value.sha256.trim())) {
        throw new VsError(EXIT_CODES.RULE_REJECTED, 'BAD_DERIVE_SPEC', `${label} 的 sha256 必须为 64 位十六进制`);
      }
      sha = value.sha256.trim().toLowerCase();
    }
    return { path: p, sha256: sha };
  }
  throw new VsError(EXIT_CODES.RULE_REJECTED, 'BAD_DERIVE_SPEC', `${label} 必须为路径字符串或含 path 的对象`);
}

function resolveRegularFileInFilm(dir, realDir, relPath, label) {
  if (hasSymlinkSegment(dir, relPath)) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'DERIVE_FILE_INVALID', `${label} 不存在或路径包含软链：${relPath}`);
  }
  const abs = resolve(dir, relPath);
  const st = lstatSync(abs, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isFile()) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'DERIVE_FILE_INVALID', `${label} 不是有效普通文件：${relPath}`);
  }
  const real = realpathSync(abs);
  if (!isInsideDir(realDir, real)) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'DERIVE_FILE_INVALID', `${label} 超出片子目录范围：${relPath}`);
  }
  return { abs, real, rel: relPath, sha256: sha256FileLocal(abs) };
}

function collectVoidedShas(rawOrders, orders) {
  const voidedByCorrection = new Set();
  for (const r of orders || []) {
    for (const f of r?.voided_files ?? []) {
      if (typeof f?.sha256 === 'string' && SHA256_RE.test(f.sha256.trim())) {
        voidedByCorrection.add(f.sha256.trim().toLowerCase());
      }
    }
  }
  const voidedByImportVoid = new Set();
  for (const r of rawOrders || []) {
    if (r?.type === 'import_void' && typeof r.sha256 === 'string' && SHA256_RE.test(r.sha256.trim())) {
      voidedByImportVoid.add(r.sha256.trim().toLowerCase());
    }
  }
  return { voidedByCorrection, voidedByImportVoid };
}

function buildSandboxEnv(sandboxRoot, sandboxWork, sandboxHome, sandboxTmp, realDir, rawDir, realSpec) {
  const env = {
    PATH: process.env.PATH || '',
    HOME: sandboxHome,
    TMPDIR: sandboxTmp,
    TEMP: sandboxTmp,
    TMP: sandboxTmp,
    VS_DERIVE_SANDBOX_ROOT: sandboxRoot,
    VS_DERIVE_SANDBOX_WORK: sandboxWork,
    VS_DERIVE_FORBIDDEN_ROOT: realDir,
    VS_DERIVE_FORBIDDEN_ROOT_RAW: rawDir,
    VS_DERIVE_FORBIDDEN_SPEC: realSpec,
    PYTHONDONTWRITEBYTECODE: '1',
    PYTHONNOUSERSITE: '1',
  };
  for (const key of ['LANG', 'LC_ALL', 'TZ']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  if (process.env.VIDEO_STUDIO_REHEARSE_OFFLINE === '1' && process.env.VIDEO_STUDIO_NETWORK_COUNTER) {
    env.VIDEO_STUDIO_REHEARSE_OFFLINE = process.env.VIDEO_STUDIO_REHEARSE_OFFLINE;
    env.VIDEO_STUDIO_NETWORK_COUNTER = process.env.VIDEO_STUDIO_NETWORK_COUNTER;
    if (process.env.NODE_OPTIONS) env.NODE_OPTIONS = process.env.NODE_OPTIONS;
  }
  return env;
}

function runSandboxScript({ ext, sandboxScriptAbs, sandboxWork, env, timeoutMs }) {
  if (!ALLOWED_SCRIPT_EXTS.has(ext)) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'BAD_DERIVE_SPEC',
      `派生脚本仅支持已落实沙盒隔离的 Node 脚本（${[...ALLOWED_SCRIPT_EXTS].join('/')}），当前：${ext}`,
    );
  }
  const selfUrl = pathToFileURL(fileURLToPath(import.meta.url)).href;
  const guardOpt = `--import ${selfUrl}?sandbox-guard`;
  const runEnv = { ...env };
  runEnv.NODE_OPTIONS = runEnv.NODE_OPTIONS ? `${runEnv.NODE_OPTIONS} ${guardOpt}` : guardOpt;

  const res = spawnSync(process.execPath, [sandboxScriptAbs, sandboxWork], {
    cwd: sandboxWork,
    env: runEnv,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 20 * 1024 * 1024,
  });

  if (res.error) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'DERIVE_REPRO_FAILED',
      `派生脚本在空目录复现执行失败：${res.error.message}`,
      { code: res.error.code || null },
    );
  }
  if (res.status !== 0) {
    const stderrSnippet = String(res.stderr || res.stdout || '').trim().slice(0, 600);
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'DERIVE_REPRO_FAILED',
      `派生脚本在空目录复现退出码 ${res.status}${stderrSnippet ? `：${stderrSnippet}` : ''}`,
      { exit_code: res.status, signal: res.signal || null },
    );
  }
}

export function isVerifiedDeriveProof(proof, { dir, targetPath, targetSha } = {}) {
  if (!proof || typeof proof !== 'object' || !VERIFIED_PROOFS.has(proof)) return false;
  if (!dir || !targetPath || !targetSha) return false;
  let realDir;
  try {
    realDir = realpathSync(resolve(dir));
  } catch {
    return false;
  }
  return (
    proof._filmDirReal === realDir &&
    proof.target === targetPath &&
    proof.output_sha256 === String(targetSha).trim().toLowerCase()
  );
}

function normalizeDeriveSpec(raw) {
  if (!isPlainObject(raw)) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'BAD_DERIVE_SPEC', '派生说明顶层必须为 JSON 对象');
  }
  const hasCanonical =
    Object.hasOwn(raw, 'script') || Object.hasOwn(raw, 'parents') || Object.hasOwn(raw, 'outputs');
  const hasManifest = Object.hasOwn(raw, 'reproduce_script') || Object.hasOwn(raw, 'candidates');
  if (hasCanonical && hasManifest) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'BAD_DERIVE_SPEC',
      '派生说明不得混用 script/parents/outputs 与 reproduce_script/candidates 两种格式',
    );
  }
  if (!hasCanonical && hasManifest) {
    if (!Array.isArray(raw.candidates) || raw.candidates.length === 0) {
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'BAD_DERIVE_SPEC', '派生清单的 candidates 必须为非空数组');
    }
    const parentMap = new Map();
    const parents = [];
    const outputs = [];
    for (let i = 0; i < raw.candidates.length; i += 1) {
      const c = raw.candidates[i];
      if (!isPlainObject(c)) {
        throw new VsError(EXIT_CODES.RULE_REJECTED, 'BAD_DERIVE_SPEC', `candidates[${i}] 必须为对象`);
      }
      const srcPath = normalizeRelPath(c.source, `candidates[${i}].source`);
      let srcSha = null;
      if (c.source_sha256 !== undefined && c.source_sha256 !== null) {
        if (typeof c.source_sha256 !== 'string' || !SHA256_RE.test(c.source_sha256.trim())) {
          throw new VsError(
            EXIT_CODES.RULE_REJECTED,
            'BAD_DERIVE_SPEC',
            `candidates[${i}].source_sha256 必须为 64 位十六进制`,
          );
        }
        srcSha = c.source_sha256.trim().toLowerCase();
      }
      if (!parentMap.has(srcPath)) {
        const entry = srcSha ? { path: srcPath, sha256: srcSha } : srcPath;
        parentMap.set(srcPath, { sha256: srcSha, index: parents.length });
        parents.push(entry);
      } else {
        const existing = parentMap.get(srcPath);
        if (srcSha && existing.sha256 && srcSha !== existing.sha256) {
          throw new VsError(
            EXIT_CODES.RULE_REJECTED,
            'BAD_DERIVE_SPEC',
            `candidates 中同一父图 ${srcPath} 的 source_sha256 不一致`,
          );
        }
        if (srcSha && !existing.sha256) {
          existing.sha256 = srcSha;
          parents[existing.index] = { path: srcPath, sha256: srcSha };
        }
      }
      outputs.push({
        target: c.target_import_path,
        output: c.file,
        parents: [srcPath],
        ...(c.shot !== undefined ? { shot: c.shot } : {}),
        ...(c.sha256 !== undefined ? { sha256: c.sha256 } : {}),
      });
    }
    return { script: raw.reproduce_script, parents, outputs };
  }
  return raw;
}

export function verifyDerivedImport(
  filmDir,
  {
    deriveSpecPath,
    targetPath,
    targetAbs,
    targetSha,
    shot,
    rawOrders,
    orders,
    baseIndex,
    checkParentReviewCopy,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  },
) {
  const dir = resolve(filmDir);
  const realDir = realpathSync(dir);
  const normTargetSha = String(targetSha ?? '').trim().toLowerCase();
  if (!SHA256_RE.test(normTargetSha)) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'BAD_DERIVE_SPEC', '待导入文件缺少合法 sha256');
  }

  // 1. Validate target location inside filmDir and not under review/
  const normTarget = normalizeRelPath(targetPath, '待导入目标路径');
  if (/^review(\/|$)/i.test(normTarget)) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'BAD_DERIVE_TARGET', `待导入目标不得位于 review/ 目录下：${normTarget}`);
  }
  if (hasSymlinkSegment(dir, normTarget)) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'BAD_DERIVE_TARGET', `待导入目标路径包含软链：${normTarget}`);
  }
  const targetStat = lstatSync(targetAbs, { throwIfNoEntry: false });
  if (!targetStat || targetStat.isSymbolicLink() || !targetStat.isFile()) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'BAD_DERIVE_TARGET', `待导入目标不是普通文件：${normTarget}`);
  }
  const realTarget = realpathSync(targetAbs);
  if (!isInsideDir(realDir, realTarget)) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'BAD_DERIVE_TARGET', `待导入目标超出片子目录范围：${normTarget}`);
  }
  assertStaticStillImage(targetAbs, normTarget, '待导入目标');

  // 2. Reject if target fingerprint is voided (either collect_correction voided_files or import_void)
  const { voidedByCorrection, voidedByImportVoid } = collectVoidedShas(rawOrders, orders);
  if (voidedByCorrection.has(normTargetSha)) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'VOIDED_IMAGE', `该图片已被收图更正作废：${normTargetSha}`);
  }
  if (voidedByImportVoid.has(normTargetSha)) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'VOIDED_IMAGE', `待导入文件的指纹已被导入作废：${normTargetSha}`);
  }

  // 3. Load and validate derive spec JSON
  if (typeof deriveSpecPath !== 'string' || !deriveSpecPath.trim()) {
    throw new VsError(EXIT_CODES.ERROR, 'BAD_DERIVE_SPEC', 'import 的 --derive 需要提供派生说明 JSON 文件路径');
  }
  const trimmedSpec = deriveSpecPath.trim();
  const absSpec = isAbsolute(trimmedSpec)
    ? resolve(trimmedSpec)
    : existsSync(resolve(dir, trimmedSpec))
      ? resolve(dir, trimmedSpec)
      : resolve(trimmedSpec);
  const specStat = lstatSync(absSpec, { throwIfNoEntry: false });
  if (!specStat || specStat.isSymbolicLink() || !specStat.isFile()) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'BAD_DERIVE_SPEC', `找不到有效的派生说明文件：${deriveSpecPath}`);
  }
  const realSpec = realpathSync(absSpec);
  const specInsideFilm = isInsideDir(realDir, realSpec);
  if (specInsideFilm && hasSymlinkSegment(dir, toPosixRel(realDir, realSpec))) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'BAD_DERIVE_SPEC', `派生说明路径包含软链：${deriveSpecPath}`);
  }
  const specSha = sha256FileLocal(absSpec);
  const specRecordPath = specInsideFilm ? toPosixRel(realDir, realSpec) : basename(absSpec);

  let rawSpec;
  try {
    rawSpec = JSON.parse(readFileSync(absSpec, 'utf8'));
  } catch (err) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'BAD_DERIVE_SPEC', `派生说明不是合法 JSON：${err.message}`);
  }
  const spec = normalizeDeriveSpec(rawSpec);

  // 4. Validate script
  const scriptDecl = parsePathAndOptionalSha(spec.script, '派生说明 script');
  const scriptExt = extname(scriptDecl.path).toLowerCase();
  if (!ALLOWED_SCRIPT_EXTS.has(scriptExt)) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'BAD_DERIVE_SPEC',
      `派生脚本仅支持 ${[...ALLOWED_SCRIPT_EXTS].join('/')}，当前：${scriptDecl.path}`,
    );
  }
  const scriptFile = resolveRegularFileInFilm(dir, realDir, scriptDecl.path, '派生脚本');
  if (scriptDecl.sha256 && scriptDecl.sha256 !== scriptFile.sha256) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'DERIVE_SCRIPT_MISMATCH',
      `派生脚本指纹与说明不符（说明 ${scriptDecl.sha256}，实测 ${scriptFile.sha256}）`,
    );
  }

  // 5. Validate parents (ALL parents placed in sandbox must have legal lineage, not voided, not review copy)
  if (!Array.isArray(spec.parents) || spec.parents.length === 0) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'BAD_DERIVE_SPEC', '派生说明的 parents 必须为非空数组');
  }
  const verifiedParents = [];
  const parentByPath = new Map();
  const seenParentReals = new Set();
  for (let i = 0; i < spec.parents.length; i += 1) {
    const parentDecl = parsePathAndOptionalSha(spec.parents[i], `父图 #${i + 1}`);
    if (/^review(\/|$)/i.test(parentDecl.path)) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'DERIVE_PARENT_REVIEW_COPY',
        `父图 #${i + 1} 不得位于 review/ 目录下：${parentDecl.path}`,
      );
    }
    const parentFile = resolveRegularFileInFilm(dir, realDir, parentDecl.path, `父图 #${i + 1}`);
    assertStaticStillImage(parentFile.abs, parentFile.rel, `父图 #${i + 1}`);
    if (parentFile.real === scriptFile.real) {
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'BAD_DERIVE_SPEC', `父图 #${i + 1} 不能与派生脚本相同：${parentDecl.path}`);
    }
    if (parentFile.real === realTarget) {
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'BAD_DERIVE_SPEC', `父图 #${i + 1} 不能与待导入目标相同：${parentDecl.path}`);
    }
    if (parentFile.sha256 === normTargetSha) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'DERIVE_SAME_AS_PARENT',
        `待导入目标与父图 #${i + 1}（${parentFile.rel}）字节完全相同，不能将原图直接当作派生自引用入账`,
      );
    }
    if (parentByPath.has(parentFile.rel) || seenParentReals.has(parentFile.real)) {
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'BAD_DERIVE_SPEC', `派生说明包含重复父图：${parentDecl.path}`);
    }
    if (parentDecl.sha256 && parentDecl.sha256 !== parentFile.sha256) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'DERIVE_PARENT_MISMATCH',
        `父图 #${i + 1} 指纹与说明不符（说明 ${parentDecl.sha256}，实测 ${parentFile.sha256}）`,
      );
    }
    if (voidedByCorrection.has(parentFile.sha256) || voidedByImportVoid.has(parentFile.sha256)) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'DERIVE_PARENT_VOIDED',
        `父图 #${i + 1}（${parentFile.rel}）指纹已作废：${parentFile.sha256}`,
      );
    }
    if (!baseIndex || !baseIndex.has(parentFile.sha256)) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'DERIVE_PARENT_NO_LINEAGE',
        `父图 #${i + 1}（${parentFile.rel}，${parentFile.sha256}）在 orders.jsonl 中没有合法来路`,
      );
    }
    if (typeof checkParentReviewCopy === 'function') {
      try {
        checkParentReviewCopy(dir, parentFile.rel, parentFile.sha256);
      } catch (err) {
        throw new VsError(
          EXIT_CODES.RULE_REJECTED,
          'DERIVE_PARENT_REVIEW_COPY',
          `父图 #${i + 1}（${parentFile.rel}）本身是审阅图副本：${err.message}`,
        );
      }
    }
    seenParentReals.add(parentFile.real);
    parentByPath.set(parentFile.rel, parentFile);
    verifiedParents.push(parentFile);
  }

  // 6. Validate outputs mapping
  if (!Array.isArray(spec.outputs) || spec.outputs.length === 0) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'BAD_DERIVE_SPEC', '派生说明的 outputs 必须为非空数组');
  }
  const seenTargets = new Set();
  let matchedOutput = null;
  for (let i = 0; i < spec.outputs.length; i += 1) {
    const item = spec.outputs[i];
    if (!isPlainObject(item)) {
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'BAD_DERIVE_SPEC', `outputs[${i}] 必须为对象`);
    }
    const itemTarget = normalizeRelPath(item.target, `outputs[${i}].target`);
    if (/^review(\/|$)/i.test(itemTarget)) {
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'BAD_DERIVE_SPEC', `outputs[${i}].target 不得位于 review/ 目录下：${itemTarget}`);
    }
    if (seenTargets.has(itemTarget)) {
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'BAD_DERIVE_SPEC', `outputs 包含重复目标路径：${itemTarget}`);
    }
    seenTargets.add(itemTarget);

    const itemOut = normalizeRelPath(item.output, `outputs[${i}].output`);
    if (itemOut === scriptFile.rel || parentByPath.has(itemOut)) {
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'BAD_DERIVE_SPEC', `outputs[${i}].output 不能与脚本或父图路径相同：${itemOut}`);
    }

    let itemShot = null;
    if (item.shot !== undefined && item.shot !== null) {
      if (typeof item.shot !== 'string' || !item.shot.trim()) {
        throw new VsError(EXIT_CODES.RULE_REJECTED, 'BAD_DERIVE_SPEC', `outputs[${i}].shot 必须为非空字符串`);
      }
      itemShot = item.shot.trim();
    }

    let itemSha = null;
    if (item.sha256 !== undefined && item.sha256 !== null) {
      if (typeof item.sha256 !== 'string' || !SHA256_RE.test(item.sha256.trim())) {
        throw new VsError(EXIT_CODES.RULE_REJECTED, 'BAD_DERIVE_SPEC', `outputs[${i}].sha256 必须为 64 位十六进制`);
      }
      itemSha = item.sha256.trim().toLowerCase();
    }

    let itemParents = null;
    if (item.parents !== undefined && item.parents !== null) {
      if (!Array.isArray(item.parents) || item.parents.length === 0) {
        throw new VsError(EXIT_CODES.RULE_REJECTED, 'BAD_DERIVE_SPEC', `outputs[${i}].parents 必须为非空数组`);
      }
      const seenItemParents = new Set();
      itemParents = [];
      for (let j = 0; j < item.parents.length; j += 1) {
        const ref = parsePathAndOptionalSha(item.parents[j], `outputs[${i}].parents[${j}]`);
        if (!parentByPath.has(ref.path)) {
          throw new VsError(
            EXIT_CODES.RULE_REJECTED,
            'BAD_DERIVE_SPEC',
            `outputs[${i}].parents[${j}]（${ref.path}）未在顶层 parents 中声明`,
          );
        }
        if (seenItemParents.has(ref.path)) {
          throw new VsError(EXIT_CODES.RULE_REJECTED, 'BAD_DERIVE_SPEC', `outputs[${i}].parents 包含重复路径：${ref.path}`);
        }
        if (ref.sha256 && ref.sha256 !== parentByPath.get(ref.path).sha256) {
          throw new VsError(EXIT_CODES.RULE_REJECTED, 'DERIVE_PARENT_MISMATCH', `outputs[${i}].parents[${j}] 指纹与实测不符`);
        }
        seenItemParents.add(ref.path);
        itemParents.push(ref.path);
      }
    }

    if (itemTarget === normTarget) {
      matchedOutput = { target: itemTarget, output: itemOut, shot: itemShot, sha256: itemSha, parents: itemParents };
    }
  }

  if (!matchedOutput) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'DERIVE_TARGET_MISMATCH',
      `派生说明的 outputs 中未声明目标路径：${normTarget}`,
    );
  }
  if (matchedOutput.shot && shot && matchedOutput.shot !== String(shot).trim()) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'DERIVE_TARGET_MISMATCH',
      `派生说明中目标 ${normTarget} 的镜头号（${matchedOutput.shot}）与 --shot（${shot}）不一致`,
    );
  }

  // 7. Create a brand new empty sandbox directory, copy ONLY script and parents, run script, compare byte-for-byte
  const sandboxRoot = realpathSync(mkdtempSync(join(tmpdir(), 'vs-derive-')));
  const sandboxWork = join(sandboxRoot, 'film');
  const sandboxHome = join(sandboxRoot, 'home');
  const sandboxTmp = join(sandboxRoot, 'tmp');
  try {
    mkdirSync(sandboxWork, { recursive: true });
    mkdirSync(sandboxHome, { recursive: true });
    mkdirSync(sandboxTmp, { recursive: true });

    const sandboxScriptAbs = join(sandboxWork, scriptFile.rel);
    mkdirSync(dirname(sandboxScriptAbs), { recursive: true });
    copyFileSync(scriptFile.abs, sandboxScriptAbs);

    for (const parent of verifiedParents) {
      const dst = join(sandboxWork, parent.rel);
      mkdirSync(dirname(dst), { recursive: true });
      copyFileSync(parent.abs, dst);
    }

    const env = buildSandboxEnv(sandboxRoot, sandboxWork, sandboxHome, sandboxTmp, realDir, dir, realSpec);
    runSandboxScript({ ext: scriptExt, sandboxScriptAbs, sandboxWork, env, timeoutMs });

    if (hasSymlinkSegment(sandboxWork, matchedOutput.output)) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'DERIVE_OUTPUT_MISSING',
        `空目录复现后未生成有效普通文件（或包含软链）：${matchedOutput.output}`,
      );
    }
    const reproAbs = join(sandboxWork, matchedOutput.output);
    const reproStat = lstatSync(reproAbs, { throwIfNoEntry: false });
    if (!reproStat || reproStat.isSymbolicLink() || !reproStat.isFile()) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'DERIVE_OUTPUT_MISSING',
        `空目录复现后未生成对应输出文件：${matchedOutput.output}`,
      );
    }
    const reproReal = realpathSync(reproAbs);
    if (!isInsideDir(sandboxWork, reproReal)) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'DERIVE_OUTPUT_INVALID',
        `复现输出超出空目录范围：${matchedOutput.output}`,
      );
    }

    const reproBuf = readFileSync(reproAbs);
    const targetBuf = readFileSync(targetAbs);
    const actualTargetSha = sha256Buffer(targetBuf);
    const reproSha = sha256Buffer(reproBuf);

    if (actualTargetSha !== normTargetSha) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'DERIVE_MISMATCH',
        `复现期间待导入文件内容发生变化（原 ${normTargetSha}，现 ${actualTargetSha}）`,
      );
    }
    if (reproBuf.length !== targetBuf.length || Buffer.compare(reproBuf, targetBuf) !== 0 || reproSha !== normTargetSha) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'DERIVE_MISMATCH',
        `空目录复现输出与待导入文件字节不一致（复现 ${reproSha}，待导入 ${normTargetSha}）`,
        { reproduced_sha256: reproSha, target_sha256: normTargetSha, output: matchedOutput.output },
      );
    }
    if (matchedOutput.sha256 && matchedOutput.sha256 !== reproSha) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'DERIVE_MISMATCH',
        `复现输出指纹与说明声明不一致（说明 ${matchedOutput.sha256}，复现 ${reproSha}）`,
      );
    }

    // Order parents so target-specific declared parents appear first while preserving all sandbox parents
    let orderedParents = verifiedParents;
    if (matchedOutput.parents) {
      const primarySet = new Set(matchedOutput.parents);
      const primaries = matchedOutput.parents.map((p) => parentByPath.get(p));
      const rest = verifiedParents.filter((p) => !primarySet.has(p.rel));
      orderedParents = [...primaries, ...rest];
    }

    const proof = Object.freeze({
      _filmDirReal: realDir,
      spec_path: specRecordPath,
      spec_sha256: specSha,
      script: Object.freeze({ path: scriptFile.rel, sha256: scriptFile.sha256 }),
      parents: Object.freeze(orderedParents.map((p) => Object.freeze({ path: p.rel, sha256: p.sha256 }))),
      target: normTarget,
      output: matchedOutput.output,
      output_sha256: reproSha,
      verified_at: new Date().toISOString(),
    });
    VERIFIED_PROOFS.add(proof);
    return proof;
  } finally {
    rmSync(sandboxRoot, { recursive: true, force: true });
  }
}

// ============================================================================
// Sandbox Guard Preload (only active when loaded with ?sandbox-guard in child)
// ============================================================================
function installSandboxGuard() {
  const sandboxRoot = process.env.VS_DERIVE_SANDBOX_ROOT;
  if (!sandboxRoot) return;
  const rawExistsSync = fs.existsSync.bind(fs);
  const rawRealpathSync = fs.realpathSync.bind(fs);
  const realSandboxRoot = rawRealpathSync(resolve(sandboxRoot));
  const forbiddenRoots = [
    process.env.VS_DERIVE_FORBIDDEN_ROOT,
    process.env.VS_DERIVE_FORBIDDEN_ROOT_RAW,
    process.env.VS_DERIVE_FORBIDDEN_SPEC,
  ].filter(Boolean);
  const netCounter = process.env.VIDEO_STUDIO_NETWORK_COUNTER
    ? resolve(process.env.VIDEO_STUDIO_NETWORK_COUNTER)
    : null;

  function toPathString(input) {
    if (typeof input === 'string') return input;
    if (Buffer.isBuffer(input)) return input.toString('utf8');
    if (input instanceof URL && input.protocol === 'file:') return fileURLToPath(input);
    return null;
  }

  function resolveWithNearestReal(rawPath) {
    const abs = resolve(rawPath);
    let cur = abs;
    const tail = [];
    while (true) {
      if (rawExistsSync(cur)) {
        try {
          return join(rawRealpathSync(cur), ...tail.reverse());
        } catch {
          return abs;
        }
      }
      const parent = dirname(cur);
      if (parent === cur) return abs;
      tail.push(basename(cur));
      cur = parent;
    }
  }

  function assertAllowedPath(rawInput, op) {
    const str = toPathString(rawInput);
    if (str === null) return; // fd or non-path
    if (str === '/dev/null') return;
    const abs = resolve(str);
    if (netCounter && abs === netCounter) return;
    const real = resolveWithNearestReal(str);
    for (const bad of forbiddenRoots) {
      if (isSameOrInsideDir(bad, abs) || isSameOrInsideDir(bad, real)) {
        throw Object.assign(
          new Error(`DERIVE_SANDBOX_FORBIDDEN: 沙盒脚本禁止通过 ${op} 访问片子目录或说明文件（${str}）`),
          { code: 'ERR_DERIVE_SANDBOX' },
        );
      }
    }
    if (!isSameOrInsideDir(realSandboxRoot, real) && !isSameOrInsideDir(realSandboxRoot, abs)) {
      throw Object.assign(
        new Error(`DERIVE_SANDBOX_FORBIDDEN: 沙盒脚本禁止通过 ${op} 访问空目录以外路径（${str}）`),
        { code: 'ERR_DERIVE_SANDBOX' },
      );
    }
  }

  function assertAllowedChildArg(arg, cwd, op) {
    if (typeof arg !== 'string' || !arg) return;
    for (const bad of forbiddenRoots) {
      if (arg.includes(bad)) {
        throw Object.assign(
          new Error(`DERIVE_SANDBOX_FORBIDDEN: 沙盒脚本禁止通过 ${op} 引用沙盒外路径`),
          { code: 'ERR_DERIVE_SANDBOX' },
        );
      }
    }
    const stripped = arg.startsWith('file://')
      ? (() => { try { return fileURLToPath(arg); } catch { return arg; } })()
      : arg.startsWith('file:')
        ? arg.slice(5)
        : arg;
    const looksLikePath =
      stripped.startsWith('/') ||
      stripped.startsWith('~') ||
      WINDOWS_ABS_RE.test(stripped) ||
      stripped === '..' ||
      stripped.startsWith('../') ||
      stripped.includes('/../') ||
      stripped.endsWith('/..');
    if (looksLikePath && stripped !== '/dev/null') {
      const candidate = resolve(cwd, stripped);
      assertAllowedPath(candidate, op);
    }
  }

  const singlePathMethods = [
    'access', 'accessSync', 'appendFile', 'appendFileSync', 'chmod', 'chmodSync',
    'chown', 'chownSync', 'createReadStream', 'createWriteStream', 'existsSync',
    'lstat', 'lstatSync', 'mkdir', 'mkdirSync', 'open', 'openSync', 'opendir', 'opendirSync',
    'readdir', 'readdirSync', 'readFile', 'readFileSync', 'readlink', 'readlinkSync',
    'realpath', 'realpathSync', 'rm', 'rmSync', 'rmdir', 'rmdirSync', 'stat', 'statSync',
    'truncate', 'truncateSync', 'unlink', 'unlinkSync', 'utimes', 'utimesSync',
    'writeFile', 'writeFileSync',
  ];
  const dualPathMethods = [
    'copyFile', 'copyFileSync', 'cp', 'cpSync', 'link', 'linkSync', 'rename', 'renameSync',
    'symlink', 'symlinkSync',
  ];

  function wrapFsTarget(target, prefix) {
    for (const m of singlePathMethods) {
      if (typeof target[m] !== 'function') continue;
      const orig = target[m];
      target[m] = function guardedFsSingle(p, ...rest) {
        assertAllowedPath(p, `${prefix}.${m}`);
        return orig.call(this, p, ...rest);
      };
    }
    for (const m of dualPathMethods) {
      if (typeof target[m] !== 'function') continue;
      const orig = target[m];
      target[m] = function guardedFsDual(p1, p2, ...rest) {
        assertAllowedPath(p1, `${prefix}.${m}`);
        assertAllowedPath(p2, `${prefix}.${m}`);
        return orig.call(this, p1, p2, ...rest);
      };
    }
  }

  wrapFsTarget(fs, 'fs');
  if (fs.promises) wrapFsTarget(fs.promises, 'fs.promises');

  for (const m of ['execFile', 'execFileSync', 'spawn', 'spawnSync']) {
    if (typeof childProcess[m] !== 'function') continue;
    const orig = childProcess[m];
    childProcess[m] = function guardedExecFile(file, args, options, ...rest) {
      const hasArgsArray = Array.isArray(args);
      const actualArgs = hasArgsArray ? args : [];
      const actualOpts = hasArgsArray ? options : args;
      const cwd = actualOpts && typeof actualOpts === 'object' && actualOpts.cwd
        ? resolve(toPathString(actualOpts.cwd) || process.cwd())
        : process.cwd();
      assertAllowedPath(cwd, `child_process.${m}(cwd)`);
      if (typeof file === 'string') {
        for (const bad of forbiddenRoots) {
          if (file.includes(bad)) {
            throw Object.assign(new Error(`DERIVE_SANDBOX_FORBIDDEN: 禁止执行片子目录内文件`), { code: 'ERR_DERIVE_SANDBOX' });
          }
        }
      }
      for (const a of actualArgs) {
        assertAllowedChildArg(a, cwd, `child_process.${m}`);
      }
      return orig.call(this, file, args, options, ...rest);
    };
  }

  for (const m of ['exec', 'execSync']) {
    if (typeof childProcess[m] !== 'function') continue;
    const orig = childProcess[m];
    childProcess[m] = function guardedExec(command, options, ...rest) {
      const cwd = options && typeof options === 'object' && options.cwd
        ? resolve(toPathString(options.cwd) || process.cwd())
        : process.cwd();
      assertAllowedPath(cwd, `child_process.${m}(cwd)`);
      if (typeof command === 'string') {
        for (const bad of forbiddenRoots) {
          if (command.includes(bad)) {
            throw Object.assign(new Error(`DERIVE_SANDBOX_FORBIDDEN: 禁止在命令中引用片子目录`), { code: 'ERR_DERIVE_SANDBOX' });
          }
        }
        for (const token of command.split(/[\s<>|;&()=]+/)) {
          const clean = token.replace(/^['"]|['"]$/g, '');
          if (clean.startsWith('/') && !/^\/(usr|bin|sbin|opt|dev\/null)/.test(clean)) {
            assertAllowedChildArg(clean, cwd, `child_process.${m}`);
          } else if (clean === '..' || clean.startsWith('../') || clean.includes('/../')) {
            assertAllowedChildArg(clean, cwd, `child_process.${m}`);
          }
        }
      }
      return orig.call(this, command, options, ...rest);
    };
  }

  if (typeof childProcess.fork === 'function') {
    const origFork = childProcess.fork;
    childProcess.fork = function guardedFork(modulePath, args, options, ...rest) {
      assertAllowedPath(modulePath, 'child_process.fork');
      const hasArgsArray = Array.isArray(args);
      const actualArgs = hasArgsArray ? args : [];
      const actualOpts = hasArgsArray ? options : args;
      const cwd = actualOpts && typeof actualOpts === 'object' && actualOpts.cwd
        ? resolve(toPathString(actualOpts.cwd) || process.cwd())
        : process.cwd();
      assertAllowedPath(cwd, 'child_process.fork(cwd)');
      for (const a of actualArgs) assertAllowedChildArg(a, cwd, 'child_process.fork');
      return origFork.call(this, modulePath, args, options, ...rest);
    };
  }

  if (process.env.VIDEO_STUDIO_REHEARSE_OFFLINE !== '1') {
    const denyNet = () => {
      throw Object.assign(new Error('DERIVE_SANDBOX_FORBIDDEN: 派生复现沙盒禁止联网'), { code: 'ERR_DERIVE_SANDBOX' });
    };
    net.Socket.prototype.connect = denyNet;
    dgram.Socket.prototype.send = denyNet;
    dgram.Socket.prototype.connect = denyNet;
    globalThis.fetch = denyNet;
    for (const api of [dns, dns.promises, dns.Resolver.prototype, dns.promises.Resolver.prototype]) {
      for (const key of Object.getOwnPropertyNames(api)) {
        if (/^(lookup|resolve|reverse)/.test(key) && typeof api[key] === 'function') {
          api[key] = denyNet;
        }
      }
    }
  }

  syncBuiltinESMExports();
}

if (new URL(import.meta.url).search === '?sandbox-guard') {
  installSandboxGuard();
}
