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
import pathModule, { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import urlModule, { fileURLToPath, pathToFileURL } from 'node:url';
import { crc32, inflateSync } from 'node:zlib';
import { EXIT_CODES, VsError } from './paths.mjs';

const SHA256_RE = /^[0-9a-f]{64}$/i;
const WINDOWS_ABS_RE = /^[A-Za-z]:[\\/]/;
const ALLOWED_SCRIPT_EXTS = new Set(['.mjs', '.js', '.cjs']);
const ALLOWED_STILL_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const DEFAULT_TIMEOUT_MS = 120_000;

const VERIFIED_PROOFS = new WeakSet();

function readPngDimensions(buf) {
  if (buf.length < 33) return null;
  if (
    buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47 ||
    buf[4] !== 0x0d || buf[5] !== 0x0a || buf[6] !== 0x1a || buf[7] !== 0x0a
  ) {
    return null;
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let sawIhdr = false;
  let sawIend = false;
  const idatChunks = [];
  while (offset + 12 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + len;
    const nextOffset = dataEnd + 4;
    if (nextOffset > buf.length) return null;
    if (crc32(buf.subarray(offset + 4, dataEnd)) !== buf.readUInt32BE(dataEnd)) return null;
    if (type === 'acTL' || (sawIhdr && type === 'IHDR')) return null;
    if (!sawIhdr) {
      if (type !== 'IHDR' || len !== 13) return null;
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      const bitDepth = buf[dataStart + 8];
      const colorType = buf[dataStart + 9];
      if (width <= 0 || height <= 0) return null;
      const depths = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
      if (!depths[colorType]?.includes(bitDepth) || buf[26] || buf[27] || buf[28] > 1) return null;
      sawIhdr = true;
    } else if (type === 'IDAT') {
      if (len > 0) idatChunks.push(buf.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      if (len !== 0 || nextOffset !== buf.length) return null;
      sawIend = true;
      offset = nextOffset;
      break;
    }
    offset = nextOffset;
  }
  if (!sawIhdr || !sawIend || offset !== buf.length || idatChunks.length === 0) return null;
  try {
    if (buf[28]) return decodeFrame(buf, 'png_pipe') ? { width, height } : null;
    const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[buf[25]];
    const stride = 1 + Math.ceil(width * channels * buf[24] / 8);
    const size = height * stride;
    if (size > 512 * 1024 * 1024) return null;
    const raw = inflateSync(Buffer.concat(idatChunks), { maxOutputLength: size });
    if (raw.length !== size) return null;
    for (let i = 0; i < size; i += stride) if (raw[i] > 4) return null;
  } catch {
    return null;
  }
  return { width, height };
}

// 只解码内存中已读的这一张图，不让解码器按文件名探测相邻文件。
function decodeFrame(buf, format) {
  const result = spawnSync('ffmpeg', [
    '-nostdin', '-v', 'error', '-xerror', '-abort_on', 'empty_output',
    '-protocol_whitelist', 'pipe', '-f', format, '-err_detect', 'explode',
    '-i', 'pipe:0', '-map', '0:v:0', '-f', 'null', '-',
  ], { input: buf, timeout: 15000 });
  return !result.error && result.status === 0 && !result.stderr.length;
}

function isStillWebp(buf) {
  if (buf.length < 20 || buf.toString('latin1', 0, 4) !== 'RIFF' ||
      buf.toString('latin1', 8, 12) !== 'WEBP' || buf.readUInt32LE(4) + 8 !== buf.length) return false;
  let frames = 0;
  for (let offset = 12; offset < buf.length;) {
    if (offset + 8 > buf.length) return false;
    const type = buf.toString('latin1', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    if (type === 'ANIM' || type === 'ANMF') return false;
    if (type === 'VP8X' && (offset !== 12 || size !== 10 || (buf[offset + 8] & 2))) return false;
    if (type === 'VP8 ' || type === 'VP8L') frames += 1;
    offset += 8 + size + (size & 1);
    if (offset > buf.length) return false;
  }
  return frames === 1 && decodeFrame(buf, 'webp_pipe');
}

// 沿来路索引收集一张图的全部祖先（含自身）。
function lineageAncestors(index, sha) {
  const seen = new Set();
  const stack = [sha];
  while (stack.length) {
    const cur = stack.pop();
    if (seen.has(cur)) continue;
    seen.add(cur);
    const entry = index.get(cur);
    if (!entry) continue;
    for (const next of [entry.input_sha, ...(entry.input_shas ?? []), ...(entry.auxiliary_input_shas ?? [])]) {
      if (typeof next === 'string' && next) stack.push(next);
    }
  }
  return seen;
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
  const valid = ext === '.png' ? readPngDimensions(buf)
    : ext === '.webp' ? isStillWebp(buf)
    : buf[0] === 0xff && buf[1] === 0xd8 && buf.at(-2) === 0xff && buf.at(-1) === 0xd9 &&
      decodeFrame(buf, 'jpeg_pipe');
  if (!valid) {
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

function buildSandboxEnv(sandboxRoot, sandboxHome, sandboxTmp) {
  const env = {
    PATH: process.env.PATH || '',
    HOME: sandboxHome,
    TMPDIR: sandboxTmp,
    TEMP: sandboxTmp,
    TMP: sandboxTmp,
    VS_DERIVE_SANDBOX_ROOT: sandboxRoot,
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

function seatbeltQuote(str) {
  return `"${String(str).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

// 按子进程会用的 PATH 找到白名单图像工具的真实路径，沙盒只准执行 Node 和这些程序。
function resolveAllowedToolPaths(pathEnv, sandboxRoot) {
  const found = [];
  for (const name of ALLOWED_CHILD_BINS) {
    for (const dir of String(pathEnv || '').split(':')) {
      if (!isAbsolute(dir)) continue;
      const candidate = join(dir, name);
      try {
        const real = realpathSync(candidate);
        if (!lstatSync(real).isFile() || isSameOrInsideDir(sandboxRoot, real)) continue;
        found.push(candidate, real);
        break;
      } catch {
        // 这个目录里没有该工具，继续找下一个。
      }
    }
  }
  return [...new Set(found)];
}

function buildDarwinSeatbeltProfile({ sandboxRoot, realDir, realSpec, netCounter, readAllows, execAllows }) {
  // 只开放运行时、动态库和明确传入的文件。路径遍历仍需要读取上级目录的元数据。
  const runtime = ['/System', '/usr/lib', '/usr/share', '/usr/bin', '/opt/homebrew/Cellar', '/opt/homebrew/etc', '/usr/local/etc',
    '/opt/homebrew/opt', '/usr/local/Cellar', '/usr/local/opt', '/usr/local/lib', '/dev'];
  const allowReads = [
    ...runtime.map(p => `(subpath ${seatbeltQuote(p)})`),
    `(subpath ${seatbeltQuote(sandboxRoot)})`,
    '(literal "/")',
    ...[process.execPath, ...readAllows.slice(1)].map(p => `(literal ${seatbeltQuote(p)})`),
  ];
  const denyReads = [`(subpath ${seatbeltQuote(realDir)})`];
  if (realSpec && !isSameOrInsideDir(realDir, realSpec)) {
    denyReads.push(`(literal ${seatbeltQuote(realSpec)})`);
  }
  const allowWrites = [
    `(subpath ${seatbeltQuote(sandboxRoot)})`,
    '(literal "/")',
    '(literal "/dev/null")',
  ];
  if (netCounter) {
    allowWrites.push(`(literal ${seatbeltQuote(netCounter)})`);
  }
  return [
    '(version 1)',
    '(allow default)',
    '(deny network*)',
    // 不准查系统服务（剪贴板、屏幕、钥匙串等），不准打开设备，不准执行 Node 与图像工具以外的程序。
    '(deny mach-lookup)',
    '(deny iokit-open)',
    '(deny process-exec*)',
    `(allow process-exec ${[process.execPath, ...execAllows].map(p => `(literal ${seatbeltQuote(p)})`).join(' ')})`,
    '(deny file-read-data)',
    `(allow file-read-data ${allowReads.join(' ')})`,
    `(deny file-read* ${denyReads.join(' ')})`,
    '(deny file-write*)',
    `(allow file-write* ${allowWrites.join(' ')})`,
  ].join('\n');
}

function runSandboxScript({ ext, sandboxRoot, sandboxScriptAbs, sandboxWork, realDir, realSpec, env, timeoutMs }) {
  if (!ALLOWED_SCRIPT_EXTS.has(ext)) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'BAD_DERIVE_SPEC',
      `派生脚本仅支持已落实沙盒隔离的 Node 脚本（${[...ALLOWED_SCRIPT_EXTS].join('/')}），当前：${ext}`,
    );
  }
  const selfFile = realpathSync(fileURLToPath(import.meta.url));
  const pathsFile = realpathSync(join(dirname(selfFile), 'paths.mjs'));
  const readAllows = [sandboxRoot, selfFile, pathsFile];
  const writeAllows = [sandboxRoot];
  const netCounter =
    env.VIDEO_STUDIO_REHEARSE_OFFLINE === '1' && env.VIDEO_STUDIO_NETWORK_COUNTER
      ? resolve(env.VIDEO_STUDIO_NETWORK_COUNTER)
      : null;
  if (netCounter) {
    const rehearseFile = join(dirname(selfFile), 'rehearse-offline.mjs');
    if (existsSync(rehearseFile)) readAllows.push(realpathSync(rehearseFile));
    writeAllows.push(netCounter);
  }

  const nodeArgs = [
    // 冻结内建原型，脚本不能改写守卫依赖的字符串、正则、集合等方法。
    '--frozen-intrinsics',
    '--disable-warning=ExperimentalWarning',
    '--permission',
    ...readAllows.map((p) => `--allow-fs-read=${p}`),
    ...writeAllows.map((p) => `--allow-fs-write=${p}`),
    ...(process.platform === 'darwin' ? ['--allow-child-process'] : []),
    '--import',
    `${pathToFileURL(selfFile).href}?sandbox-guard`,
    sandboxScriptAbs,
    sandboxWork,
  ];

  let cmd = process.execPath;
  let args = nodeArgs;
  if (process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec')) {
    const execAllows = resolveAllowedToolPaths(env.PATH, sandboxRoot);
    const profile = buildDarwinSeatbeltProfile({ sandboxRoot, realDir, realSpec, netCounter, readAllows, execAllows });
    cmd = '/usr/bin/sandbox-exec';
    args = ['-p', profile, process.execPath, ...nodeArgs];
  } else if (process.platform !== 'linux') {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'DERIVE_REPRO_FAILED', '缺少可用的派生隔离环境');
  }

  const res = spawnSync(cmd, args, {
    cwd: sandboxWork,
    env,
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
    const diagnostic = String(res.stderr || res.stdout || '').trim();
    const stderrSnippet = diagnostic.slice(Math.max(0, diagnostic.indexOf('DERIVE_SANDBOX_FORBIDDEN:'))).slice(0, 600);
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
    if (lineageAncestors(baseIndex, parentFile.sha256).has(normTargetSha)) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'DERIVE_LINEAGE_CYCLE',
        `父图 #${i + 1}（${parentFile.rel}）的来路里已经有待导入目标，不能反向派生成环`,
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

    const env = buildSandboxEnv(sandboxRoot, sandboxHome, sandboxTmp);
    runSandboxScript({
      ext: scriptExt,
      sandboxRoot,
      sandboxScriptAbs,
      sandboxWork,
      realDir,
      realSpec,
      env,
      timeoutMs,
    });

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
const ALLOWED_CHILD_BINS = new Set(['ffmpeg', 'ffprobe', 'magick', 'convert']);
const FORBIDDEN_CHILD_ARG_RE =
  /[\$`]|(?:^|[,;:=\s])(?:https?|ftp|ftps|sftp|tcp|udp|rtp|rtsp|rtmp|hls|concat|subfile|pipe|crypto|data|fd|async|cache|tee|unix|tls|srt|srtp|rist|gopher|icecast|mmsh|mmst|ipfs|ipns|md5):|(?:^|[,;\[\]\s])(?:a?movie|sendcmd|asendcmd|zmq|azmq|lut3d|haldclut|subtitles|ass)(?:@[^=\s]*)?\s*=|(?:^|[\s])@/i;
const FORBIDDEN_CHILD_FLAGS = new Set([
  '-filter_script',
  '-filter_script:v',
  '-filter_script:a',
  '-filter_complex_script',
  '-fpre',
  '-vpre',
  '-apre',
  '-spre',
  '-passlogfile',
  '-progress',
  '-sdp_file',
  '-vstats_file',
]);

function installSandboxGuard() {
  const sandboxRoot = process.env.VS_DERIVE_SANDBOX_ROOT;
  delete process.env.VS_DERIVE_SANDBOX_ROOT;
  if (!sandboxRoot) return;
  // 守卫函数在调用时按名字查全局对象和 path/url 导出。先锁住，脚本换掉它们也改不了判定。
  for (const name of ['Object', 'Array', 'String', 'Number', 'Boolean', 'Error', 'TypeError', 'Set',
    'RegExp', 'Reflect', 'Symbol', 'Function', 'JSON', 'Buffer', 'URL']) {
    Object.defineProperty(globalThis, name, { value: globalThis[name], writable: false, configurable: false });
  }
  Object.defineProperty(globalThis, 'process', { value: process, writable: false, configurable: false });
  for (const mod of [pathModule, pathModule.posix, pathModule.win32, urlModule]) Object.freeze(mod);
  lockMethod(process, 'execve', function deniedExecve() {
    throw Object.assign(new Error('DERIVE_SANDBOX_FORBIDDEN: 派生沙盒禁止调用 process.execve'), { code: 'ERR_DERIVE_SANDBOX' });
  });
  lockMethod(process, 'cwd', process.cwd.bind(process));
  const isArray = Array.isArray;
  const rawExistsSync = fs.existsSync.bind(fs);
  const rawRealpathSync = fs.realpathSync.bind(fs);
  const realSandboxRoot = rawRealpathSync(resolve(sandboxRoot));
  const cleanChildEnv = Object.freeze({
    PATH: process.env.PATH || '',
    HOME: join(realSandboxRoot, 'home'),
    TMPDIR: join(realSandboxRoot, 'tmp'),
    TEMP: join(realSandboxRoot, 'tmp'),
    TMP: join(realSandboxRoot, 'tmp'),
    ...(process.env.LANG ? { LANG: process.env.LANG } : {}),
    ...(process.env.LC_ALL ? { LC_ALL: process.env.LC_ALL } : {}),
    ...(process.env.TZ ? { TZ: process.env.TZ } : {}),
  });
  const netCounter = process.env.VIDEO_STUDIO_NETWORK_COUNTER
    ? resolve(process.env.VIDEO_STUDIO_NETWORK_COUNTER)
    : null;

  // 只放行字符串、文件描述符和真正的 file: URL。URL 只读一次并改传字符串；
  // 仿冒对象的 getter 可以在检查后换值，一律拒绝。
  const urlHref = Object.getOwnPropertyDescriptor(URL.prototype, 'href').get;
  const reflectApply = Reflect.apply;
  function toPathString(input) {
    if (typeof input === 'string') return input;
    if (input === undefined || input === null || typeof input === 'number') return null;
    let href = null;
    try {
      href = reflectApply(urlHref, input, []);
    } catch {
      href = null;
    }
    if (typeof href === 'string' && href.startsWith('file:')) return fileURLToPath(href);
    throw Object.assign(
      new Error('DERIVE_SANDBOX_FORBIDDEN: 沙盒脚本的路径参数只能是字符串或 file: URL'),
      { code: 'ERR_DERIVE_SANDBOX' },
    );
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

  // 返回检查过的值，调用方只把它传给原函数。
  function assertAllowedPath(rawInput, op) {
    const str = toPathString(rawInput);
    if (str === null) return rawInput; // fd or non-path
    if (str === '/dev/null') return str;
    const abs = resolve(str);
    if (netCounter && abs === netCounter) return str;
    if (!isSameOrInsideDir(realSandboxRoot, abs) ||
        !isSameOrInsideDir(realSandboxRoot, resolveWithNearestReal(str))) {
      throw Object.assign(
        new Error(`DERIVE_SANDBOX_FORBIDDEN: 沙盒脚本禁止通过 ${op} 访问空目录以外路径（${str}）`),
        { code: 'ERR_DERIVE_SANDBOX' },
      );
    }
    return str;
  }

  function assertAllowedChildBin(file, op) {
    if (typeof file !== 'string' || !file.trim()) {
      throw Object.assign(new Error(`DERIVE_SANDBOX_FORBIDDEN: ${op} 缺少有效命令名`), { code: 'ERR_DERIVE_SANDBOX' });
    }
    const binName = basename(file.trim()).toLowerCase().replace(/\.exe$/, '');
    if (!ALLOWED_CHILD_BINS.has(binName)) {
      throw Object.assign(
        new Error(`DERIVE_SANDBOX_FORBIDDEN: 派生沙盒仅允许调用图像工具（${[...ALLOWED_CHILD_BINS].join('/')}），禁止调用 ${file}`),
        { code: 'ERR_DERIVE_SANDBOX' },
      );
    }
    // 只收裸命令名，由 PATH 找系统里的工具；写路径可能指向沙盒里自己写的假 ffmpeg。
    if (file.includes('/') || file.includes('\\')) {
      throw Object.assign(
        new Error(`DERIVE_SANDBOX_FORBIDDEN: ${op} 只能用命令名调用图像工具，不能写路径（${file}）`),
        { code: 'ERR_DERIVE_SANDBOX' },
      );
    }
  }

  function assertAllowedChildArgs(args, cwd, op) {
    let expectPathNext = false;
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i];
      if (!arg) continue;
      if (FORBIDDEN_CHILD_FLAGS.has(arg.toLowerCase())) {
        throw Object.assign(
          new Error(`DERIVE_SANDBOX_FORBIDDEN: 派生沙盒禁止外部脚本参数 ${arg}`),
          { code: 'ERR_DERIVE_SANDBOX' },
        );
      }
      if (FORBIDDEN_CHILD_ARG_RE.test(arg)) {
        throw Object.assign(
          new Error(`DERIVE_SANDBOX_FORBIDDEN: 派生沙盒禁止通过 ${op} 使用变量展开、网络或外部文件协议（${arg}）`),
          { code: 'ERR_DERIVE_SANDBOX' },
        );
      }
      const stripped = arg.startsWith('file://')
        ? (() => { try { return fileURLToPath(arg); } catch { return arg; } })()
        : arg.startsWith('file:')
          ? arg.slice(5)
          : arg;
      const isInputFlagVal = expectPathNext;
      expectPathNext = arg === '-i';
      const looksLikePath =
        isInputFlagVal ||
        stripped.startsWith('/') ||
        stripped.startsWith('~') ||
        WINDOWS_ABS_RE.test(stripped) ||
        stripped === '..' ||
        stripped.startsWith('../') ||
        stripped.includes('/../') ||
        stripped.endsWith('/..') ||
        stripped.includes('/');
      if (looksLikePath && stripped !== '/dev/null' && stripped !== '-') {
        const candidate = resolve(cwd, stripped);
        assertAllowedPath(candidate, op);
      }
      // 协议前缀（async:、png: 等）和滤镜参数里也可能夹着路径，拆开逐段检查。
      for (const token of arg.split(/[:=,;@'"`\s[\]|<>]+/)) {
        if (!token || token === '-' || token === '/dev/null') continue;
        if (token.startsWith('~')) {
          throw Object.assign(
            new Error(`DERIVE_SANDBOX_FORBIDDEN: 派生沙盒禁止通过 ${op} 访问空目录以外路径（${token}）`),
            { code: 'ERR_DERIVE_SANDBOX' },
          );
        }
        if (token.includes('/') || token === '..') assertAllowedPath(resolve(cwd, token), op);
      }
    }
  }

  const singlePathMethods = [
    'access', 'accessSync', 'appendFile', 'appendFileSync', 'chmod', 'chmodSync',
    'chown', 'chownSync', 'createReadStream', 'createWriteStream', 'existsSync',
    'lstat', 'lstatSync', 'mkdir', 'mkdirSync', 'open', 'openSync', 'opendir', 'opendirSync',
    'readdir', 'readdirSync', 'readFile', 'readFileSync', 'readlink', 'readlinkSync',
    'realpath', 'realpathSync', 'rm', 'rmSync', 'rmdir', 'rmdirSync', 'stat', 'statSync',
    'truncate', 'truncateSync', 'unlink', 'unlinkSync', 'utimes', 'utimesSync',
    'writeFile', 'writeFileSync', 'exists', 'lchmod', 'lchmodSync', 'lchown', 'lchownSync',
    'lutimes', 'lutimesSync', 'mkdtemp', 'mkdtempSync', 'openAsBlob', 'statfs', 'statfsSync',
  ];
  const deniedFsMethods = ['glob', 'globSync', 'watch', 'watchFile', 'unwatchFile'];
  const dualPathMethods = [
    'copyFile', 'copyFileSync', 'cp', 'cpSync', 'link', 'linkSync', 'rename', 'renameSync',
    'symlink', 'symlinkSync',
  ];

  function lockMethod(target, key, fn) {
    Object.defineProperty(target, key, {
      value: fn,
      writable: false,
      configurable: false,
      enumerable: true,
    });
  }

  function wrapFsTarget(target, prefix) {
    for (const m of singlePathMethods) {
      if (typeof target[m] !== 'function') continue;
      const orig = target[m];
      lockMethod(target, m, function guardedFsSingle(p, ...rest) {
        return orig.call(this, assertAllowedPath(p, `${prefix}.${m}`), ...rest);
      });
    }
    for (const m of dualPathMethods) {
      if (typeof target[m] !== 'function') continue;
      const orig = target[m];
      lockMethod(target, m, function guardedFsDual(p1, p2, ...rest) {
        const a = assertAllowedPath(p1, `${prefix}.${m}`);
        const b = assertAllowedPath(p2, `${prefix}.${m}`);
        return orig.call(this, a, b, ...rest);
      });
    }
    for (const m of deniedFsMethods) {
      if (typeof target[m] !== 'function') continue;
      lockMethod(target, m, function deniedFs() {
        throw Object.assign(
          new Error(`DERIVE_SANDBOX_FORBIDDEN: 派生沙盒禁止调用 ${prefix}.${m}`),
          { code: 'ERR_DERIVE_SANDBOX' },
        );
      });
    }
  }

  wrapFsTarget(fs, 'fs');
  if (fs.promises) wrapFsTarget(fs.promises, 'fs.promises');

  // 只抄基本类型的子进程选项，stdio 只收字符串或基本类型数组，input 只收字符串或字节。
  // 选项对象上的 getter 只在这里求值一次，之后传给原函数的都是普通值。
  function pickSafeChildOptions(opts) {
    const out = {};
    if (!opts || typeof opts !== 'object') return out;
    for (const key of ['encoding', 'timeout', 'maxBuffer', 'killSignal', 'windowsHide', 'argv0']) {
      const value = opts[key];
      if (value !== undefined && (typeof value !== 'object' || value === null) && typeof value !== 'function') out[key] = value;
    }
    const stdio = opts.stdio;
    if (typeof stdio === 'string') out.stdio = stdio;
    else if (isArray(stdio)) {
      const copy = [];
      for (let i = 0; i < stdio.length; i += 1) {
        const value = stdio[i];
        if (value !== null && value !== undefined && typeof value !== 'string' && typeof value !== 'number') {
          throw Object.assign(new Error('DERIVE_SANDBOX_FORBIDDEN: stdio 只能是字符串或文件描述符'), { code: 'ERR_DERIVE_SANDBOX' });
        }
        copy[i] = value;
      }
      out.stdio = copy;
    }
    const input = opts.input;
    if (typeof input === 'string') out.input = input;
    else if (input instanceof Uint8Array) out.input = Uint8Array.prototype.slice.call(input);
    return out;
  }

  // 脚本可以直接 new ChildProcess().spawn() 绕开上面的包装。原型上的 spawn 只在包装函数调用期间放行。
  let spawnDepth = 0;
  const ChildProcessProto = childProcess.ChildProcess.prototype;
  const origProtoSpawn = ChildProcessProto.spawn;
  const cleanEnvPairs = Object.freeze(Object.entries(cleanChildEnv).map(([k, v]) => `${k}=${v}`));
  // 包装函数调用期间，Node 内部赋值可能触发脚本挂在原型链上的 setter 重入这里。
  // 所以这里不信任调用方，自己再查一遍命令、参数和目录，并换成干净的环境变量。
  lockMethod(ChildProcessProto, 'spawn', function guardedProtoSpawn(options) {
    if (spawnDepth <= 0) {
      throw Object.assign(
        new Error('DERIVE_SANDBOX_FORBIDDEN: 派生沙盒禁止直接调用 ChildProcess.prototype.spawn'),
        { code: 'ERR_DERIVE_SANDBOX' },
      );
    }
    if (!options || typeof options !== 'object') throw new TypeError('spawn 缺少选项');
    const file = options.file;
    const rawArgs = options.args;
    const rawCwd = options.cwd;
    const rawStdio = options.stdio;
    const detached = options.detached === true;
    const windowsHide = options.windowsHide === true;
    const argv = [];
    if (isArray(rawArgs)) {
      for (let i = 0; i < rawArgs.length; i += 1) {
        const value = rawArgs[i];
        if (typeof value !== 'string') throw new Error('DERIVE_SANDBOX_FORBIDDEN: 图像工具只接受字符串参数');
        argv[i] = value;
      }
    }
    const cwdStr = toPathString(rawCwd);
    const cwd = cwdStr ? resolve(cwdStr) : process.cwd();
    assertAllowedPath(cwd, 'ChildProcess.spawn(cwd)');
    assertAllowedChildBin(file, 'ChildProcess.spawn');
    assertAllowedChildArgs(argv.slice(1), cwd, 'ChildProcess.spawn');
    const safe = pickSafeChildOptions({ stdio: rawStdio });
    return reflectApply(origProtoSpawn, this, [{
      file,
      args: argv,
      cwd,
      envPairs: [...cleanEnvPairs],
      stdio: safe.stdio ?? 'pipe',
      detached,
      windowsHide,
    }]);
  });
  lockMethod(childProcess, 'ChildProcess', childProcess.ChildProcess);

  for (const m of ['execFile', 'execFileSync', 'spawn', 'spawnSync']) {
    if (typeof childProcess[m] !== 'function') continue;
    const orig = childProcess[m];
    lockMethod(childProcess, m, function guardedExecFile(file, args, options, ...rest) {
      const hasArgsArray = isArray(args);
      const actualArgs = [];
      if (hasArgsArray) {
        for (let i = 0; i < args.length; i += 1) {
          const value = args[i];
          if (typeof value !== 'string') throw new Error('DERIVE_SANDBOX_FORBIDDEN: 图像工具只接受字符串参数');
          actualArgs[i] = value;
        }
      }
      const actualOpts = hasArgsArray ? options : args;
      if (actualOpts && typeof actualOpts === 'object' && actualOpts.shell) {
        throw Object.assign(
          new Error(`DERIVE_SANDBOX_FORBIDDEN: 派生沙盒禁止 ${m} 启用 shell 选项`),
          { code: 'ERR_DERIVE_SANDBOX' },
        );
      }
      const rawCwd = actualOpts && typeof actualOpts === 'object' ? toPathString(actualOpts.cwd) : null;
      const cwd = rawCwd ? resolve(rawCwd) : process.cwd();
      assertAllowedPath(cwd, `child_process.${m}(cwd)`);
      assertAllowedChildBin(file, `child_process.${m}`);
      assertAllowedChildArgs(actualArgs, cwd, `child_process.${m}`);
      const safeOpts = { ...pickSafeChildOptions(actualOpts), shell: false, cwd, env: { ...cleanChildEnv } };
      const callback = (hasArgsArray ? [options, ...rest] : [args, options, ...rest]).filter((v) => typeof v === 'function').slice(0, 1);
      spawnDepth += 1;
      try {
        return orig.call(this, file, actualArgs, safeOpts, ...callback);
      } finally {
        spawnDepth -= 1;
      }
    });
  }

  for (const m of ['exec', 'execSync', 'fork']) {
    if (typeof childProcess[m] !== 'function') continue;
    lockMethod(childProcess, m, function deniedChildProcess() {
      throw Object.assign(
        new Error(`DERIVE_SANDBOX_FORBIDDEN: 派生沙盒禁止调用 child_process.${m}`),
        { code: 'ERR_DERIVE_SANDBOX' },
      );
    });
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
