// 归档区分（交付包 vs 工程素材）、逐项外传授权核验、独立回读与安全隔离恢复、脱离工作目录的恢复索引（PraiseZhu/ai-workspace#752，SC3 & SC5）。
//
// 核心约束：
// 1. 交付包签名（g3）不扩大到源图、镜头、母版或剪辑工程；逐项核对原签名、允许服务、目标和权限，不借打包外传。
// 2. 优先复用既有合规远端对象；上传结果不明先查原对象，不盲重传。
// 3. 清单、文件名、大小、云端占位文件和自填回执均不足以证明可恢复；必须经授权通道独立读回实际内容、完整校验分卷并在隔离目录安全解包核对。
// 4. 恢复索引落在工作目录外（stateDir/recovery-indexes/），回收本地工作副本后仍可独立读取并恢复。
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  realpathSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { verifyGate } from './approvals.mjs';
import {
  CLOUD_SERVICE,
  cloudTargetFolder,
  ensureRealDir,
  latestCloudRecordByFile,
  listDeliveryPackage,
  md5File,
  readCloudRecords,
} from './cloud.mjs';
import { checkEgress, filmBinding, readFilm, readJsonFile, sha256Buffer, sha256File, toPosixRel } from './film.mjs';
import { EXIT_CODES, VsError, resolveStateDir } from './paths.mjs';
import { withStorageLock, withStorageReservationSync } from './storage-preflight.mjs';

export const ARCHIVE_SCHEMA = 1;
export const RECOVERY_INDEX_SCHEMA = 1;
export const ARCHIVE_KINDS = Object.freeze(['delivery', 'project']);
export const PLACEHOLDER_EXT_RE = /\.(icloud|gdoc|gsheet|gslides|gdrive|gdraw|gform|gmap|glink|tmp\.download)$/i;

const SHA256_RE = /^[0-9a-f]{64}$/i;
const MD5_RE = /^[0-9a-f]{32}$/i;

export function projectArchiveTargetFolder(codename) {
  return `VideoStudio/片子/${codename}/工程/`;
}

export function md5Buffer(buf) {
  return createHash('md5').update(buf).digest('hex');
}

function lstatOrNull(p) {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
}

export function isCloudPlaceholder(relPath, remoteMeta = null) {
  const name = basename(String(relPath || ''));
  if (!name) return false;
  if (PLACEHOLDER_EXT_RE.test(name)) return true;
  if (name.startsWith('.') && name.endsWith('.icloud')) return true;
  if (remoteMeta && (remoteMeta.placeholder === true || remoteMeta.stub === true || remoteMeta.cloud_only === true)) {
    return true;
  }
  return false;
}

export function validateSafeRelPath(rawPath, label = '相对路径') {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'UNSAFE_ARCHIVE_ENTRY', `${label}不能为空`);
  }
  if (rawPath.includes('\0') || rawPath.includes('\\') || /^[A-Za-z]:/.test(rawPath)) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'UNSAFE_ARCHIVE_ENTRY', `${label}包含非法字符或盘符：${rawPath}`, {
      path: rawPath,
    });
  }
  const trimmed = rawPath.replace(/^\.\//, '');
  if (isAbsolute(trimmed) || trimmed.startsWith('/')) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'UNSAFE_ARCHIVE_ENTRY', `${label}不能是绝对路径：${rawPath}`, {
      path: rawPath,
    });
  }
  const parts = trimmed.split('/').filter((p) => p.length > 0);
  if (parts.length === 0 || parts.some((p) => p === '.' || p === '..')) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'UNSAFE_ARCHIVE_ENTRY', `${label}存在路径穿越：${rawPath}`, {
      path: rawPath,
    });
  }
  const clean = parts.join('/');
  if (normalize(clean).replace(/\\/g, '/') !== clean) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'UNSAFE_ARCHIVE_ENTRY', `${label}未归一化：${rawPath}`, {
      path: rawPath,
    });
  }
  return clean;
}

export function classifyAssetCategory(relPath) {
  const p = String(relPath || '').toLowerCase();
  if (p.startsWith('edit/delivery') || p.startsWith('delivery/')) return 'delivery';
  if (p.startsWith('edit/master')) return 'master';
  if (p.startsWith('edit/')) return 'edit_project';
  if (p.startsWith('shots/')) return 'shot';
  if (p.startsWith('renders/')) return 'render';
  if (p.startsWith('characters/') || p.startsWith('refs/')) return 'source_image';
  if (p.startsWith('audio/')) return 'audio';
  return 'other';
}

function walkProjectFiles(filmDir) {
  const roots = ['characters', 'refs', 'shots', 'renders', 'audio', 'edit', 'delivery', 'prompts'];
  const out = [];
  function walk(absDir) {
    const st = lstatOrNull(absDir);
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return;
    for (const entry of readdirSync(absDir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const abs = join(absDir, entry.name);
      const rel = toPosixRel(filmDir, abs);
      if (entry.isSymbolicLink()) {
        out.push({ abs, path: rel, isSymlink: true, nlink: 1, size: 0 });
        continue;
      }
      if (entry.isDirectory()) {
        walk(abs);
        continue;
      }
      if (entry.isFile()) {
        const fst = lstatSync(abs);
        out.push({ abs, path: rel, isSymlink: false, nlink: fst.nlink, size: fst.size });
      }
    }
  }
  for (const r of roots) {
    const abs = join(filmDir, r);
    if (existsSync(abs)) walk(abs);
  }
  out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return out;
}

// ---------- 纯 Node 安全 TAR 打包与解包（无外部进程依赖，严格拒绝穿越、链接与覆盖） ----------

function writeOctal(buf, offset, length, value) {
  const str = Math.max(0, Math.floor(value)).toString(8).padStart(length - 1, '0');
  buf.write(str.slice(-(length - 1)), offset, length - 1, 'ascii');
  buf[offset + length - 1] = 0;
}

function makeTarHeader(relPath, size, typeFlag = '0') {
  const pathBytes = Buffer.from(relPath, 'utf8');
  if (pathBytes.length > 100) {
    // 拆为 prefix (<=155) + name (<=100)
    const idx = relPath.lastIndexOf('/');
    if (idx <= 0) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'UNSAFE_ARCHIVE_ENTRY', `分卷成员路径过长（>100）：${relPath}`);
    }
    const prefix = relPath.slice(0, idx);
    const name = relPath.slice(idx + 1);
    if (Buffer.byteLength(prefix) > 155 || Buffer.byteLength(name) > 100) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'UNSAFE_ARCHIVE_ENTRY', `分卷成员路径超出 USTAR 长度上限：${relPath}`);
    }
  }
  const hdr = Buffer.alloc(512, 0);
  if (pathBytes.length <= 100) {
    hdr.write(relPath, 0, 100, 'utf8');
  } else {
    const idx = relPath.lastIndexOf('/');
    const prefix = relPath.slice(0, idx);
    const name = relPath.slice(idx + 1);
    hdr.write(name, 0, 100, 'utf8');
    hdr.write(prefix, 345, 155, 'utf8');
  }
  writeOctal(hdr, 100, 8, 0o644);
  writeOctal(hdr, 108, 8, 0);
  writeOctal(hdr, 116, 8, 0);
  writeOctal(hdr, 124, 12, size);
  writeOctal(hdr, 136, 12, Math.floor(Date.now() / 1000));
  hdr.fill(0x20, 148, 156); // checksum 占位
  hdr[156] = typeFlag.charCodeAt(0);
  hdr.write('ustar\0', 257, 6, 'ascii');
  hdr.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += hdr[i];
  const chk = sum.toString(8).padStart(6, '0');
  hdr.write(chk, 148, 6, 'ascii');
  hdr[154] = 0;
  hdr[155] = 0x20;
  return hdr;
}

export function createTarBuffer(entries) {
  const chunks = [];
  const seen = new Set();
  for (const item of entries) {
    const cleanPath = validateSafeRelPath(item.path, '分卷成员路径');
    if (seen.has(cleanPath)) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'OVERWRITE_COLLISION', `分卷内存在重复路径：${cleanPath}`);
    }
    seen.add(cleanPath);
    const data = Buffer.isBuffer(item.content) ? item.content : Buffer.from(item.content);
    chunks.push(makeTarHeader(cleanPath, data.length, item.typeFlag || '0'));
    chunks.push(data);
    const rem = data.length % 512;
    if (rem !== 0) chunks.push(Buffer.alloc(512 - rem, 0));
  }
  chunks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(chunks);
}

export function createSplitVolumeBuffers(entries, { partSizeBytes = 0 } = {}) {
  const tarBuf = createTarBuffer(entries);
  const parts = [];
  if (!partSizeBytes || partSizeBytes <= 0 || tarBuf.length <= partSizeBytes) {
    parts.push({
      part_index: 1,
      part_total: 1,
      buffer: tarBuf,
      size: tarBuf.length,
      sha256: sha256Buffer(tarBuf),
      md5: md5Buffer(tarBuf),
    });
    return { tar_sha256: sha256Buffer(tarBuf), parts };
  }
  const total = Math.ceil(tarBuf.length / partSizeBytes);
  for (let i = 0; i < total; i += 1) {
    const slice = tarBuf.subarray(i * partSizeBytes, Math.min(tarBuf.length, (i + 1) * partSizeBytes));
    parts.push({
      part_index: i + 1,
      part_total: total,
      buffer: slice,
      size: slice.length,
      sha256: sha256Buffer(slice),
      md5: md5Buffer(slice),
    });
  }
  return { tar_sha256: sha256Buffer(tarBuf), parts };
}

function readCString(buf, start, len) {
  const slice = buf.subarray(start, start + len);
  const zero = slice.indexOf(0);
  return slice.subarray(0, zero === -1 ? len : zero).toString('utf8');
}

function parseTarOctal(buf, start, len) {
  const raw = readCString(buf, start, len).trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/.test(raw)) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'UNSAFE_ARCHIVE_ENTRY', `TAR 头八进制数值非法：${raw}`);
  }
  return parseInt(raw, 8);
}

export function parseAndExtractSafeTar(rawBuffer, destDir) {
  let buf = rawBuffer;
  if (!Buffer.isBuffer(buf)) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'UNSAFE_ARCHIVE_ENTRY', '分卷数据必须是 Buffer');
  }
  // 支持 gzip 压缩 tar
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    try {
      buf = gunzipSync(buf);
    } catch (err) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'UNSAFE_ARCHIVE_ENTRY', `分卷 gzip 解压失败：${err.message}`);
    }
  }
  if (buf.length < 512 || buf.length % 512 !== 0) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'UNSAFE_ARCHIVE_ENTRY', `分卷长度异常（${buf.length} 字节，不是 512 块对齐）`);
  }

  const destRoot = resolve(destDir);
  mkdirSync(destRoot, { recursive: true, mode: 0o700 });
  const extracted = [];
  const seen = new Set();
  let offset = 0;

  while (offset + 512 <= buf.length) {
    const hdr = buf.subarray(offset, offset + 512);
    offset += 512;
    let allZero = true;
    for (let i = 0; i < 512; i += 1) {
      if (hdr[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const storedChecksum = parseTarOctal(hdr, 148, 8);
    let calcChecksum = 0;
    for (let i = 0; i < 512; i += 1) {
      calcChecksum += i >= 148 && i < 156 ? 0x20 : hdr[i];
    }
    if (storedChecksum !== calcChecksum) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'UNSAFE_ARCHIVE_ENTRY', 'TAR 头校验和不匹配，分卷可能损坏');
    }

    const name = readCString(hdr, 0, 100);
    const prefix = readCString(hdr, 345, 155);
    const fullPath = prefix ? `${prefix}/${name}` : name;
    const typeFlag = String.fromCharCode(hdr[156] || 48);
    const size = parseTarOctal(hdr, 124, 12);

    // 严格拒绝软链（2）、硬链（1）、设备/管道（3,4,6）及未知扩展类型
    if (typeFlag === '1' || typeFlag === '2') {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'UNSAFE_ARCHIVE_ENTRY',
        `分卷内禁止软硬链接条目：${fullPath}（type=${typeFlag}）`,
        { path: fullPath, type: typeFlag },
      );
    }
    if (typeFlag !== '0' && typeFlag !== '\0' && typeFlag !== '5') {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'UNSAFE_ARCHIVE_ENTRY',
        `分卷内包含不支持的条目类型：${fullPath}（type=${typeFlag}）`,
        { path: fullPath, type: typeFlag },
      );
    }

    const cleanRel = validateSafeRelPath(fullPath.replace(/\/+$/, ''), '分卷成员路径');
    if (typeFlag === '5') {
      // 目录条目：确保无越界
      ensureRealDir(destRoot, cleanRel, { create: true });
      continue;
    }

    if (seen.has(cleanRel)) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'OVERWRITE_COLLISION',
        `分卷内存在重复覆盖路径：${cleanRel}`,
        { path: cleanRel },
      );
    }
    seen.add(cleanRel);

    if (offset + size > buf.length) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'UNSAFE_ARCHIVE_ENTRY',
        `分卷内容被截断（${cleanRel} 需要 ${size} 字节）`,
        { path: cleanRel, size },
      );
    }
    const content = buf.subarray(offset, offset + size);
    const padded = Math.ceil(size / 512) * 512;
    offset += padded;

    const parentRel = dirname(cleanRel);
    const parentAbs = parentRel === '.' ? destRoot : ensureRealDir(destRoot, parentRel, { create: true });
    const targetAbs = join(parentAbs, basename(cleanRel));
    if (existsSync(targetAbs)) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'OVERWRITE_COLLISION',
        `隔离恢复目录已存在同名文件，拒绝覆盖：${cleanRel}`,
        { path: cleanRel },
      );
    }
    const fd = openSync(
      targetAbs,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW || 0),
      0o644,
    );
    try {
      if (content.length > 0) writeSync(fd, content);
    } finally {
      closeSync(fd);
    }
    extracted.push({
      path: cleanRel,
      abs: targetAbs,
      size: content.length,
      sha256: sha256Buffer(content),
      md5: md5Buffer(content),
    });
  }
  return extracted;
}

// ---------- 归档规划（区分交付包与工程素材 + 逐项核对授权 + 复用合规远端 + 识别状态不明上传） ----------

export function planArchive(
  filmDir,
  {
    kind = 'delivery',
    env = process.env,
    configPath,
    existingRemoteObjects = [],
    unknownUploads = [],
  } = {},
) {
  if (!ARCHIVE_KINDS.includes(kind)) {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_ARCHIVE_KIND', `归档类型只能是 delivery 或 project，收到：${kind}`);
  }
  const dir = resolve(filmDir);
  const film = readFilm(dir);
  const targetFolder = kind === 'delivery' ? cloudTargetFolder(film.codename) : projectArchiveTargetFolder(film.codename);

  // 检查关卡 3 签名是否声明只留本机
  let g3 = null;
  let g3Error = null;
  try {
    g3 = verifyGate(dir, 'g3', { env, configPath, checkScope: true });
  } catch (err) {
    g3Error = err;
  }

  const localOnly = Boolean(g3 && g3.payload?.archive === 'local');
  const cloudRecords = latestCloudRecordByFile(readCloudRecords(dir));
  const remotePool = new Map();
  for (const rec of cloudRecords.values()) {
    if (rec?.sha256 && rec?.drive_id && rec?.service === CLOUD_SERVICE) {
      remotePool.set(String(rec.sha256).toLowerCase(), {
        object_id: rec.drive_id,
        md5: String(rec.md5_readback || rec.md5 || '').toLowerCase(),
        sha256: String(rec.sha256).toLowerCase(),
        size: Number(rec.size),
        target_folder: rec.target_folder || cloudTargetFolder(film.codename),
        version: rec.version || '1',
        permissions_ok: true,
        trashed: false,
      });
    }
  }
  for (const obj of existingRemoteObjects || []) {
    if (!obj || typeof obj !== 'object') continue;
    const sha = String(obj.sha256 || '').toLowerCase();
    if (!SHA256_RE.test(sha)) continue;
    if (obj.service && obj.service !== CLOUD_SERVICE) continue;
    if (obj.trashed === true || obj.permissions_ok === false || obj.readable === false) continue;
    if (obj.target_folder && obj.target_folder !== targetFolder) continue;
    remotePool.set(sha, {
      object_id: String(obj.object_id || obj.drive_id || ''),
      md5: String(obj.md5 || '').toLowerCase(),
      sha256: sha,
      size: Number(obj.size),
      target_folder: obj.target_folder || targetFolder,
      version: String(obj.version || '1'),
      permissions_ok: obj.permissions_ok !== false,
      trashed: false,
    });
  }

  const unknownMap = new Map();
  for (const u of unknownUploads || []) {
    if (u && typeof u.path === 'string') unknownMap.set(u.path, u);
  }

  const eligible = [];
  const retainedLocal = [];

  if (kind === 'delivery') {
    const { files } = listDeliveryPackage(dir, { film });
    for (const f of files) {
      if (classifyAssetCategory(f.path) !== 'delivery') {
        retainedLocal.push({
          path: f.path,
          category: classifyAssetCategory(f.path),
          reason_code: 'PROJECT_ARCHIVE_NOT_AUTHORIZED',
          reason: `交片签名 g3 不扩大到非交付文件（${f.path}），保留本地`,
        });
        continue;
      }
      const st = lstatSync(f.abs);
      if (st.nlink > 1) {
        retainedLocal.push({
          path: f.path,
          category: 'delivery',
          reason_code: 'HARDLINK_FORBIDDEN',
          reason: '交付文件为硬链接，拒绝上云',
        });
        continue;
      }
      if (localOnly) {
        retainedLocal.push({
          path: f.path,
          category: 'delivery',
          reason_code: 'LOCAL_ONLY_ARCHIVE',
          reason: '关卡 3 已签只留本机（archive=local），不上传云端',
        });
        continue;
      }
      let egress;
      try {
        egress = checkEgress(dir, { asset: f.path, service: CLOUD_SERVICE, env, configPath });
        if (egress.gate_approval?.gate !== 'g3') {
          throw new VsError(EXIT_CODES.RULE_REJECTED, 'EGRESS_DENIED', '交付包上云必须验关卡 g3');
        }
      } catch (err) {
        retainedLocal.push({
          path: f.path,
          category: 'delivery',
          reason_code: err?.ruleCode || 'EGRESS_DENIED',
          reason: err?.message || '缺少关卡 3 外传授权',
        });
        continue;
      }
      const sha256 = sha256File(f.abs);
      const md5 = md5File(f.abs);
      const reusable = remotePool.get(sha256);
      const unknown = unknownMap.get(f.path);
      let action = 'upload';
      if (reusable && reusable.object_id && reusable.size === st.size && reusable.md5 === md5 && reusable.target_folder === targetFolder) {
        action = 'reuse_existing';
      } else if (unknown) {
        action = 'query_existing_first';
      }
      eligible.push({
        path: f.path,
        category: 'delivery',
        size: st.size,
        sha256,
        md5,
        action,
        reused_remote: action === 'reuse_existing' ? reusable : null,
        unknown_upload: action === 'query_existing_first' ? unknown : null,
        authorization: {
          service: CLOUD_SERVICE,
          gate: egress.gate_approval?.gate || 'g3',
          gate_version: egress.gate_approval?.version || g3?.version || null,
          target_folder: targetFolder,
        },
      });
    }
  } else {
    // 工程素材清单：逐项核对原签名、允许服务、目标和权限；交片签名（g3）不扩大到源图、镜头、母版或工程！
    // 只排除真正的交付包路径（edit/delivery*、delivery/**），不让改写 film.json 把母版/工程混进交付集而逃过检查。
    const allFiles = walkProjectFiles(dir).filter((f) => classifyAssetCategory(f.path) !== 'delivery');

    for (const f of allFiles) {
      const category = classifyAssetCategory(f.path);
      if (f.isSymlink) {
        retainedLocal.push({ path: f.path, category, reason_code: 'SYMLINK_FORBIDDEN', reason: '软链文件不得打包或上传' });
        continue;
      }
      if (f.nlink > 1) {
        retainedLocal.push({ path: f.path, category, reason_code: 'HARDLINK_FORBIDDEN', reason: '硬链接文件不得打包或上传' });
        continue;
      }
      if (isCloudPlaceholder(f.path)) {
        retainedLocal.push({ path: f.path, category, reason_code: 'PLACEHOLDER_FILE', reason: '云端占位文件不可作为本地归档源' });
        continue;
      }
      if (localOnly) {
        retainedLocal.push({
          path: f.path,
          category,
          reason_code: 'LOCAL_ONLY_ARCHIVE',
          reason: '关卡 3 已签只留本机（archive=local），工程素材保留本地',
        });
        continue;
      }
      if (/^refs\/photos\//i.test(f.path)) {
        retainedLocal.push({
          path: f.path,
          category,
          reason_code: 'PHOTOS_FORBIDDEN',
          reason: '真人照片（refs/photos/**）硬编码禁止发往 google-drive，保留本地',
        });
        continue;
      }

      let projectAuth;
      try {
        projectAuth = verifyProjectAssetEgress(dir, film, f.path, { env, configPath });
      } catch (err) {
        retainedLocal.push({
          path: f.path,
          category,
          reason_code: err?.ruleCode || 'EGRESS_DENIED',
          reason: err?.message || '未在 google-drive 外传白名单或缺少逐件专项外传签名授权',
        });
        continue;
      }

      if (g3Error) {
        retainedLocal.push({
          path: f.path,
          category,
          reason_code: 'G3_INVALID',
          reason: `关卡 3 签名校验未通过（${g3Error.message}），无法确认是否只留本机，工程素材保留本地`,
        });
        continue;
      }

      const sha256 = sha256File(f.abs);
      const md5 = md5File(f.abs);
      const reusable = remotePool.get(sha256);
      const unknown = unknownMap.get(f.path);
      let action = 'upload';
      if (reusable && reusable.object_id && reusable.size === f.size && reusable.md5 === md5 && reusable.target_folder === targetFolder) {
        action = 'reuse_existing';
      } else if (unknown) {
        action = 'query_existing_first';
      }

      eligible.push({
        path: f.path,
        category,
        size: f.size,
        sha256,
        md5,
        action,
        reused_remote: action === 'reuse_existing' ? reusable : null,
        unknown_upload: action === 'query_existing_first' ? unknown : null,
        authorization: {
          service: CLOUD_SERVICE,
          gate: projectAuth.gate,
          gate_version: projectAuth.gate_version,
          rule_pattern: projectAuth.rule_pattern,
          target_folder: targetFolder,
        },
      });
    }
  }

  return {
    ok: !g3Error,
    archive_kind: kind,
    film_revision: filmBinding(dir).revision,
    codename: film.codename,
    service: CLOUD_SERVICE,
    target_folder: targetFolder,
    archive_mode: localOnly ? 'local' : 'cloud',
    g3_version: g3?.version || null,
    g3_error: g3Error ? g3Error.message : null,
    eligible,
    retained_local: retainedLocal,
    reusable_count: eligible.filter((e) => e.action === 'reuse_existing').length,
    query_first_count: eligible.filter((e) => e.action === 'query_existing_first').length,
    upload_count: eligible.filter((e) => e.action === 'upload').length,
    gap_count: retainedLocal.length,
  };
}

const PROJECT_ARCHIVE_GATES = new Set(['egress', 'archive', 'project-archive']);

function matchAllowlistGlob(pattern, relPath) {
  if (!pattern || typeof pattern !== 'string') return false;
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '__GLOBSTAR_SLASH__')
    .replace(/\*\*/g, '__GLOBSTAR__')
    .replace(/\*/g, '[^/]*')
    .replace(/__GLOBSTAR_SLASH__/g, '(?:.*/)?')
    .replace(/__GLOBSTAR__/g, '.*');
  return new RegExp(`^${escaped}$`).test(relPath);
}

function verifyProjectAssetEgress(dir, film, relPath, { env = process.env, configPath } = {}) {
  // 1. 先走既有 checkEgress 守住生产模式、无软链路径、真人照片硬禁令、白名单及母版 g3 约束
  checkEgress(dir, { asset: relPath, service: CLOUD_SERVICE, env, configPath });

  // 2. 匹配明确发往 google-drive 且绑定专项外传关卡（egress/archive/project-archive）的规则
  const allowlist = Array.isArray(film.egress_allowlist) ? film.egress_allowlist : [];
  const matchingCloudRules = allowlist.filter((rule) => {
    if (!rule || !matchAllowlistGlob(rule.pattern, relPath)) return false;
    const svcs = Array.isArray(rule.services) ? rule.services.map((s) => String(s).trim().toLowerCase()) : [];
    return svcs.includes(CLOUD_SERVICE);
  });
  const dedicatedRule = matchingCloudRules.find(
    (rule) => typeof rule.requires_gate === 'string' && PROJECT_ARCHIVE_GATES.has(rule.requires_gate),
  );
  if (!dedicatedRule) {
    const seenGate = matchingCloudRules[0]?.requires_gate || '无专项关卡';
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'PROJECT_ARCHIVE_NOT_AUTHORIZED',
      `工程素材 ${relPath} 缺少专项 google-drive 外传规则（当前：${seenGate}），须配置并逐件签批 egress/archive 授权`,
    );
  }

  // 3. 逐件核对专项签名是否实际覆盖该文件与当前摘要（通配规则不得放行未逐件签批的新文件）
  const approval = verifyGate(dir, dedicatedRule.requires_gate, { env, configPath, checkScope: true });
  const coveredFiles = Array.isArray(approval?.payload?.files) ? approval.payload.files : [];
  const coveredEntry = coveredFiles.find((item) => item && item.path === relPath);
  if (!coveredEntry || !SHA256_RE.test(String(coveredEntry.sha256 || '').toLowerCase())) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'PROJECT_ARCHIVE_NOT_AUTHORIZED',
      `工程素材 ${relPath} 未包含在专项签名 ${dedicatedRule.requires_gate}（v${approval?.version || '?'}）的逐件覆盖清单中，禁止借通配规则外传`,
    );
  }
  const localAbs = join(dir, relPath);
  const st = lstatOrNull(localAbs);
  if (st && st.isFile() && !st.isSymbolicLink()) {
    const actualSha = sha256File(localAbs);
    if (actualSha !== String(coveredEntry.sha256).toLowerCase()) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'PROJECT_ARCHIVE_NOT_AUTHORIZED',
        `工程素材 ${relPath} 当前内容与专项签名 ${dedicatedRule.requires_gate} 摘要不符，须重新逐件签批`,
      );
    }
  }
  return {
    gate: dedicatedRule.requires_gate,
    gate_version: approval?.version || null,
    rule_pattern: dedicatedRule.pattern,
    covered_sha256: String(coveredEntry.sha256).toLowerCase(),
  };
}

// ---------- 独立回读通道适配器 ----------

function insideDirectory(root, file) {
  const rel = relative(root, file);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}

function isInsideAnyFilmDir(filePath) {
  let cur = dirname(resolve(filePath));
  while (true) {
    const fj = lstatOrNull(join(cur, 'film.json'));
    if (fj && !fj.isSymbolicLink() && fj.isFile()) return true;
    const parent = dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
}

const MAX_REMOTE_STATE_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_REMOTE_STATE_FUTURE_MS = 5 * 60 * 1000;

export function checkRemoteTimestampFresh(ts, label) {
  if (ts === undefined || ts === null || String(ts).trim() === '') {
    return {
      ok: false,
      code: 'REMOTE_STATE_STALE',
      reason: `${label} 缺少远端状态时间（checked_at/fetched_at），无法确认快照新鲜度，请重新在线回读`,
    };
  }
  const ms = Date.parse(String(ts));
  if (!Number.isFinite(ms)) {
    return { ok: false, code: 'REMOTE_STATE_STALE', reason: `${label} 远端快照时间戳无效：${String(ts)}` };
  }
  const age = Date.now() - ms;
  if (age > MAX_REMOTE_STATE_AGE_MS || age < -MAX_REMOTE_STATE_FUTURE_MS) {
    return { ok: false, code: 'REMOTE_STATE_STALE', reason: `${label} 远端状态快照已过期或时间异常（checked_at=${String(ts)}），请重新在线回读` };
  }
  return { ok: true };
}

export function createReadbackChannel({ readbackDir, filmDir, remoteState, remoteStatePath, networkAvailable = true } = {}) {
  function readCurrentState() {
    const state = remoteState || (remoteStatePath ? readJsonFile(resolve(remoteStatePath), '远端状态快照') : null);
    const stateMap = new Map();
    if (state && typeof state === 'object') {
      const objs = Array.isArray(state.objects)
        ? state.objects
        : state.objects && typeof state.objects === 'object'
          ? Object.entries(state.objects).map(([id, v]) => ({ object_id: id, ...v }))
          : [];
      for (const o of objs) {
        if (o && typeof o.object_id === 'string') stateMap.set(o.object_id, o);
      }
    }
    const effectiveNetwork =
      networkAvailable === true && Boolean(state && typeof state === 'object' && state.network_available === true);
    const stateCheckedAt = state?.checked_at ?? state?.fetched_at ?? null;
    return { stateMap, effectiveNetwork, stateCheckedAt };
  }

  return {
    statRemote(objectId) {
      const { stateMap, effectiveNetwork, stateCheckedAt } = readCurrentState();
      if (!effectiveNetwork) {
        throw new VsError(EXIT_CODES.CHECK_FAILED, 'NETWORK_UNAVAILABLE', `网络不可用或远端快照未声明在线（network_available !== true），无法核对远端对象：${objectId}`);
      }
      if (stateCheckedAt !== null && stateCheckedAt !== undefined && String(stateCheckedAt).trim() !== '') {
        const stateFresh = checkRemoteTimestampFresh(stateCheckedAt, `远端状态快照(${objectId})`);
        if (!stateFresh.ok) {
          throw new VsError(EXIT_CODES.CHECK_FAILED, stateFresh.code, stateFresh.reason);
        }
      }
      const meta = stateMap.get(objectId) || null;
      if (!meta) return { exists: false, readable: false, permissions_ok: false, trashed: null, service: null };
      const effectiveCheckedAt = meta.checked_at ?? meta.fetched_at ?? stateCheckedAt ?? null;
      const objFresh = checkRemoteTimestampFresh(effectiveCheckedAt, `远端对象(${objectId})`);
      if (!objFresh.ok) {
        throw new VsError(EXIT_CODES.CHECK_FAILED, objFresh.code, objFresh.reason);
      }
      return {
        exists: meta.exists === true,
        readable: meta.readable === true,
        trashed: meta.trashed === false ? false : meta.trashed === true ? true : null,
        permissions_ok: meta.permissions_ok === true,
        service: typeof meta.service === 'string' && meta.service.trim() ? meta.service.trim() : null,
        target_folder: meta.target_folder || null,
        version: meta.version !== undefined && meta.version !== null ? String(meta.version).trim() : null,
        size: meta.size !== undefined && meta.size !== null ? Number(meta.size) : null,
        md5: meta.md5 ? String(meta.md5).toLowerCase() : null,
        sha256: meta.sha256 ? String(meta.sha256).toLowerCase() : null,
        checked_at: effectiveCheckedAt,
        placeholder: meta.placeholder === true,
        stub: meta.stub === true,
        cloud_only: meta.cloud_only === true,
        local_file: meta.local_file || null,
      };
    },
    readRemoteBytes(objectId) {
      const { stateMap, effectiveNetwork, stateCheckedAt } = readCurrentState();
      if (!effectiveNetwork) {
        throw new VsError(EXIT_CODES.CHECK_FAILED, 'NETWORK_UNAVAILABLE', `网络不可用或远端快照未声明在线（network_available !== true），无法回读远端对象：${objectId}`);
      }
      if (stateCheckedAt !== null && stateCheckedAt !== undefined && String(stateCheckedAt).trim() !== '') {
        const stateFresh = checkRemoteTimestampFresh(stateCheckedAt, `远端状态快照(${objectId})`);
        if (!stateFresh.ok) {
          throw new VsError(EXIT_CODES.CHECK_FAILED, stateFresh.code, stateFresh.reason);
        }
      }
      const meta = stateMap.get(objectId);
      if (!meta || meta.exists !== true || meta.readable !== true || meta.permissions_ok !== true || meta.trashed !== false) {
        throw new VsError(EXIT_CODES.CHECK_FAILED, 'REMOTE_UNREADABLE', `远端对象不可读、权限不明或已入回收站：${objectId}`);
      }
      const effectiveCheckedAt = meta.checked_at ?? meta.fetched_at ?? stateCheckedAt ?? null;
      const objFresh = checkRemoteTimestampFresh(effectiveCheckedAt, `远端对象(${objectId})`);
      if (!objFresh.ok) {
        throw new VsError(EXIT_CODES.CHECK_FAILED, objFresh.code, objFresh.reason);
      }
      // 远端清单不能自行指定本机原件作为下载结果。只读显式指定的独立目录。
      if (readbackDir) {
        const root = realpathSync(readbackDir);
        const id = String(objectId);
        if (!id || basename(id) !== id || id === '.' || id === '..') {
          throw new VsError(EXIT_CODES.CHECK_FAILED, 'UNSAFE_REMOTE_ID', '远端对象标识非法');
        }
        const path = resolve(root, meta?.local_file || id);
        const st = lstatOrNull(path);
        if (st) {
          const real = realpathSync(path);
          if (!st.isFile() || st.nlink !== 1 || !insideDirectory(root, real) ||
              (filmDir && insideDirectory(existsSync(filmDir) ? realpathSync(filmDir) : resolve(filmDir), real)) ||
              isInsideAnyFilmDir(real)) {
            throw new VsError(EXIT_CODES.CHECK_FAILED, 'UNSAFE_READBACK', '回读文件须独立于工作目录且不能是链接');
          }
          const fd = openSync(real, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
          try {
            const current = fstatSync(fd);
            if (current.dev !== st.dev || current.ino !== st.ino || current.nlink !== 1) {
              throw new VsError(EXIT_CODES.CHECK_FAILED, 'READBACK_CHANGED', '回读文件已被替换');
            }
            return readFileSync(fd);
          } finally {
            closeSync(fd);
          }
        }
      }
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'REMOTE_READBACK_MISSING',
        `缺少远端对象的独立回读实体文件：${objectId}（不能仅凭清单或自填回执放行）`,
        { object_id: objectId },
      );
    },
  };
}

function validateRemoteMeta(meta, expected, label) {
  if (!meta || meta.exists !== true) {
    return { ok: false, code: 'REMOTE_MISSING', reason: `${label} 远端对象不存在或存在性未证实（${expected.object_id}）` };
  }
  if (meta.placeholder || meta.stub || meta.cloud_only) {
    return { ok: false, code: 'PLACEHOLDER_REMOTE', reason: `${label} 远端为占位对象，不可视为实体归档` };
  }
  if (meta.trashed === true) {
    return { ok: false, code: 'REMOTE_TRASHED', reason: `${label} 远端对象位于回收站（trashed=true）` };
  }
  if (meta.trashed !== false) {
    return { ok: false, code: 'REMOTE_STATE_UNKNOWN', reason: `${label} 远端非回收站状态未证实（缺少 trashed=false）` };
  }
  if (meta.readable !== true || meta.permissions_ok !== true) {
    return { ok: false, code: 'REMOTE_UNREADABLE', reason: `${label} 远端对象不可读或权限未证实` };
  }
  if (meta.service !== CLOUD_SERVICE) {
    return { ok: false, code: 'REMOTE_SERVICE_MISMATCH', reason: `${label} 远端服务缺失或不符（${meta.service || '缺失'}）` };
  }
  if (expected.target_folder && meta.target_folder !== expected.target_folder) {
    return {
      ok: false,
      code: 'REMOTE_TARGET_MISMATCH',
      reason: `${label} 远端目录不符：预期 ${expected.target_folder}，实际 ${meta.target_folder}`,
    };
  }
  const expVersion = String(expected.version ?? '').trim();
  const actVersion = String(meta.version ?? '').trim();
  if (!expVersion || !actVersion) {
    return {
      ok: false,
      code: 'MISSING_REMOTE_VERSION',
      reason: `${label} 缺少远端版本号（预期=${expVersion || '缺失'}，实际=${actVersion || '缺失'}）`,
    };
  }
  if (actVersion !== expVersion) {
    return {
      ok: false,
      code: 'REMOTE_VERSION_MISMATCH',
      reason: `${label} 远端版本已变更：预期 ${expVersion}，实际 ${actVersion}`,
    };
  }
  if (expected.size !== undefined && expected.size !== null) {
    if (meta.size === null || meta.size === undefined || !Number.isFinite(Number(meta.size)) || Number(meta.size) !== Number(expected.size)) {
      return {
        ok: false,
        code: 'REMOTE_META_MISMATCH',
        reason: `${label} 远端元数据长度缺失或不符：预期 ${expected.size}，实际 ${meta.size ?? '缺失'}`,
      };
    }
  }
  if (expected.md5) {
    const expMd5 = String(expected.md5).toLowerCase();
    if (!meta.md5 || String(meta.md5).toLowerCase() !== expMd5) {
      return {
        ok: false,
        code: 'REMOTE_META_MISMATCH',
        reason: `${label} 远端元数据 md5 缺失或不符：预期 ${expMd5}，实际 ${meta.md5 || '缺失'}`,
      };
    }
  }
  const fresh = checkRemoteTimestampFresh(meta.checked_at, label);
  if (!fresh.ok) {
    return fresh;
  }
  return { ok: true };
}

// ---------- 清单校验、独立回读与安全隔离恢复 ----------

function safeCodenameSlug(codename) {
  const s = String(codename || '').trim();
  if (!s || !/^[A-Za-z0-9._-]+$/.test(s) || s === '.' || s === '..') {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_CODENAME', `片子代号不合法：${codename}`);
  }
  return s;
}

export function recoveryIndexDir(codename, { env = process.env } = {}) {
  const base = join(resolveStateDir({ env }), 'recovery-indexes', safeCodenameSlug(codename));
  mkdirSync(base, { recursive: true, mode: 0o700 });
  return base;
}

function writeSafeJsonFile(absPath, obj) {
  const parent = dirname(absPath);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const existing = lstatOrNull(absPath);
  if (existing && (existing.isSymbolicLink() || !existing.isFile() || existing.nlink > 1)) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'SYMLINK_FORBIDDEN', `目标索引文件为软链或硬链接，拒绝写入：${absPath}`);
  }
  const tmp = `${absPath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  const fd = openSync(tmp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW || 0), 0o600);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink > 1) {
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'HARDLINK_FORBIDDEN', '临时索引文件异常');
    }
    writeSync(fd, `${JSON.stringify(obj, null, 2)}\n`);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, absPath);
  return absPath;
}

export function verifyArchiveManifest(
  filmDir,
  {
    manifest,
    manifestPath,
    channel,
    readbackDir,
    remoteState,
    remoteStatePath,
    networkAvailable = true,
    requireAcceptPass = true,
    writeIndex = true,
    storage = null,
    env = process.env,
    configPath,
  } = {},
) {
  const dir = resolve(filmDir);
  const film = readFilm(dir);
  const loadedManifest = manifest || (manifestPath ? readJsonFile(resolve(manifestPath), '归档清单') : null);
  if (!loadedManifest || typeof loadedManifest !== 'object') {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_MANIFEST', '需要提供归档清单（--manifest）');
  }
  const activeChannel =
    channel || createReadbackChannel({ filmDir: dir, readbackDir, remoteState, remoteStatePath, networkAvailable });

  const codename = String(loadedManifest.codename || '').trim();
  const projectVersion = String(loadedManifest.project_version || '').trim();
  const archiveKind = String(loadedManifest.archive_kind || '').trim();
  const targetFolder = String(loadedManifest.target_folder || '').trim();
  const manifestId = String(loadedManifest.manifest_id || '').trim() || `arc-${randomBytes(4).toString('hex')}`;
  if (basename(manifestId) !== manifestId || manifestId.includes('\\') || manifestId.includes('\0')) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'UNSAFE_MANIFEST_ID', '归档清单标识不能包含路径');
  }

  const binding = filmBinding(dir);
  const failures = [];
  if (loadedManifest.film_revision !== undefined && loadedManifest.film_revision !== binding.revision) {
    failures.push({scope:'manifest', code:'FILM_REVISION_MISMATCH', reason:'制作记录、镜头或设定卡版本与归档不符'});
  }
  const verifiedEntries = [];
  const verifiedVolumes = [];

  if (codename !== film.codename) {
    failures.push({ scope: 'manifest', code: 'CODENAME_MISMATCH', reason: `清单代号（${codename}）与片子（${film.codename}）不符` });
  }
  if (!projectVersion) {
    failures.push({ scope: 'manifest', code: 'MISSING_PROJECT_VERSION', reason: '清单缺少 project_version 绑定' });
  }
  if (!ARCHIVE_KINDS.includes(archiveKind)) {
    failures.push({ scope: 'manifest', code: 'INVALID_ARCHIVE_KIND', reason: `清单 archive_kind 无效：${archiveKind}` });
  }

  const deliveryFolder = cloudTargetFolder(film.codename);
  const projectFolder = projectArchiveTargetFolder(film.codename);
  if (targetFolder !== (archiveKind === 'delivery' ? deliveryFolder : projectFolder)) {
    failures.push({ scope: 'manifest', code: 'REMOTE_TARGET_MISMATCH', reason: '归档目录与片子代号、归档类型不符' });
  }

  // 核对授权与本机只留约束（g3 archive=local 不得按云端恢复通过）
  let g3 = null;
  try {
    g3 = verifyGate(dir, 'g3', { env, configPath, checkScope: true });
    if (g3.payload?.archive === 'local') {
      failures.push({
        scope: 'authorization',
        code: 'LOCAL_ONLY_ARCHIVE',
        reason: '关卡 3 已签只留本机（archive=local），禁止按云端归档核验或回收本地副本',
      });
    }
  } catch (err) {
    failures.push({
      scope: 'authorization',
      code: err?.ruleCode || 'G3_NOT_APPROVED',
      reason: `关卡 3 验签未通过：${err?.message || '缺失'}`,
    });
  }

  if (g3 && projectVersion !== `g3-v${g3.version}`) {
    failures.push({ scope: 'manifest', code: 'PROJECT_VERSION_MISMATCH', reason: '归档清单与当前关卡 3 签名版本不符' });
  }

  // 核对终验是否已通过（由 accept-<N>.json 提供统一核验结果）
  let acceptSummary = null;
  if (requireAcceptPass) {
    acceptSummary = readLatestAcceptResult(dir);
    if (!acceptSummary || acceptSummary.verdict !== 'pass') {
      failures.push({
        scope: 'acceptance',
        code: 'ACCEPT_NOT_PASSED',
        reason: acceptSummary
          ? `最新交片终验未通过（verdict=${acceptSummary.verdict}，文件=${acceptSummary.file}），保留本地副本`
          : '尚未有通过的交片终验记录（acceptance/accept-<N>.json），保留本地副本',
      });
    }
  }

  const entries = Array.isArray(loadedManifest.entries) ? loadedManifest.entries : [];
  if (entries.length === 0) {
    failures.push({ scope: 'manifest', code: 'EMPTY_MANIFEST', reason: '归档清单 entries 为空' });
  }

  // 校验分卷完整性与安全隔离解包（按临时卷预检并持有预留，避免隔离解包撑爆临时盘）
  const volumes = Array.isArray(loadedManifest.volumes) ? loadedManifest.volumes : [];
  const restoredByPath = new Map();
  const verifyPeakBytes = Math.max(
    1024 * 1024,
    entries.reduce((sum, e) => sum + (Number(e?.size) || 0), 0) * 2 +
      volumes.reduce((sum, v) => sum + (Number(v?.size) || 0), 0) * 2,
  );

  withStorageReservationSync(
    tmpdir(),
    {
      ...(storage || {}),
      env,
      filmDir: dir,
      filmCodename: film.codename,
      taskKey: `archive-verify:${film.codename}:${manifestId}`,
      operation: 'archive_verify',
      estimatedBytes: verifyPeakBytes,
    },
    () => {
  const isolatedRoot = mkdtempSync(join(tmpdir(), 'vs-archive-verify-'));

  try {
    // 1. 按 volume_id 分组校验分卷（缺卷、错序、摘要不符、不安全解包均阻断）
    const volumesById = new Map();
    for (const v of volumes) {
      if (!v || typeof v.volume_id !== 'string') {
        failures.push({ scope: 'volume', code: 'BAD_VOLUME_META', reason: '分卷条目缺少 volume_id' });
        continue;
      }
      if (!volumesById.has(v.volume_id)) volumesById.set(v.volume_id, []);
      volumesById.get(v.volume_id).push(v);
    }

    for (const [volumeId, parts] of volumesById.entries()) {
      const expectedTotal = Number(parts[0]?.part_total || parts.length);
      if (!Number.isSafeInteger(expectedTotal) || expectedTotal < 1) {
        failures.push({ scope: `volume:${volumeId}`, code: 'VOLUME_INCOMPLETE', reason: `分卷 ${volumeId} 的 part_total 无效` });
        continue;
      }
      const partMap = new Map();
      let partFailed = false;
      for (const p of parts) {
        const idx = Number(p.part_index);
        if (!Number.isSafeInteger(idx) || idx < 1 || idx > expectedTotal || partMap.has(idx)) {
          failures.push({ scope: `volume:${volumeId}`, code: 'VOLUME_INCOMPLETE', reason: `分卷 ${volumeId} 分片编号异常或重复（${idx}）` });
          partFailed = true;
          continue;
        }
        partMap.set(idx, p);
      }
      for (let i = 1; i <= expectedTotal; i += 1) {
        if (!partMap.has(i)) {
          failures.push({
            scope: `volume:${volumeId}`,
            code: 'VOLUME_INCOMPLETE',
            reason: `分卷 ${volumeId} 缺少第 ${i}/${expectedTotal} 卷`,
          });
          partFailed = true;
        }
      }
      if (partFailed) continue;

      const partBuffers = [];
      let readOk = true;
      for (let i = 1; i <= expectedTotal; i += 1) {
        const part = partMap.get(i);
        try {
          if ((part.target_folder || targetFolder) !== targetFolder) {
            throw new VsError(EXIT_CODES.CHECK_FAILED, 'REMOTE_TARGET_MISMATCH', '分卷目录与清单归档目录不符');
          }
          const meta = activeChannel.statRemote(part.object_id);
          const metaCheck = validateRemoteMeta(
            meta,
            {
              object_id: part.object_id,
              target_folder: part.target_folder || targetFolder,
              version: part.version,
              size: Number(part.size),
              md5: part.md5,
            },
            `分卷 ${volumeId}#${i}`,
          );
          if (!metaCheck.ok) {
            failures.push({ scope: `volume:${volumeId}#${i}`, code: metaCheck.code, reason: metaCheck.reason });
            readOk = false;
            continue;
          }
          const bytes = activeChannel.readRemoteBytes(part.object_id);
          const actualSha = sha256Buffer(bytes);
          const actualMd5 = md5Buffer(bytes);
          if (
            bytes.length !== Number(part.size) ||
            actualSha !== String(part.sha256 || '').toLowerCase() ||
            (part.md5 && actualMd5 !== String(part.md5).toLowerCase()) ||
            (meta.md5 && meta.md5 !== actualMd5) ||
            (meta.size !== null && meta.size !== bytes.length)
          ) {
            failures.push({
              scope: `volume:${volumeId}#${i}`,
              code: 'DIGEST_MISMATCH',
              reason: `分卷 ${volumeId}#${i} 回读内容与清单不一致（size=${bytes.length}/${part.size}, sha256=${actualSha.slice(0, 12)}/${String(part.sha256 || '').slice(0, 12)}）`,
            });
            readOk = false;
            continue;
          }
          partBuffers.push(bytes);
          verifiedVolumes.push({
            volume_id: volumeId,
            part_index: i,
            part_total: expectedTotal,
            object_id: part.object_id,
            target_folder: part.target_folder || targetFolder,
            version: String(part.version).trim(),
            size: bytes.length,
            sha256: actualSha,
            md5: actualMd5,
          });
        } catch (err) {
          failures.push({
            scope: `volume:${volumeId}#${i}`,
            code: err?.ruleCode || 'REMOTE_READBACK_FAILED',
            reason: err?.message || `分卷 ${volumeId}#${i} 回读失败`,
          });
          readOk = false;
        }
      }
      if (!readOk) continue;

      const fullVolumeBuf = Buffer.concat(partBuffers);
      const extractDir = join(isolatedRoot, `vol-${volumeId.replace(/[^A-Za-z0-9_-]/g, '_')}`);
      let extracted;
      try {
        extracted = parseAndExtractSafeTar(fullVolumeBuf, extractDir);
      } catch (err) {
        failures.push({
          scope: `volume:${volumeId}`,
          code: err?.ruleCode || 'UNSAFE_ARCHIVE_ENTRY',
          reason: err?.message || `分卷 ${volumeId} 安全解包失败`,
        });
        continue;
      }

      // 核对分卷内声明的成员清单（不缺件、不篡改）
      const declaredMembers = partMap.get(1).members;
      if (!Array.isArray(declaredMembers) || !declaredMembers.length ||
          parts.some(part => part.members !== undefined && JSON.stringify(part.members) !== JSON.stringify(declaredMembers))) {
        failures.push({ scope: `volume:${volumeId}`, code: 'MISSING_VOLUME_MEMBERS', reason: '分卷成员清单缺失或不一致' });
        continue;
      }
      const declaredVolumeEntries = new Map();
      for (const entry of entries) {
        const packaging = entry?.packaging || (entry?.remote?.volume_id ? 'volume_member' : 'single_file');
        if (packaging !== 'volume_member') continue;
        try {
          const ep = validateSafeRelPath(entry?.path, '归档条目路径');
          declaredVolumeEntries.set(ep, entry);
        } catch {
          // 条目路径错误将在下方 entries 校验统一记入 failures
        }
      }
      const extractedMap = new Map(extracted.map((e) => [e.path, e]));
      for (const m of declaredMembers) {
        let mPath;
        try {
          mPath = validateSafeRelPath(m.path, '分卷成员路径');
        } catch (err) {
          failures.push({ scope: `volume:${volumeId}`, code: err.ruleCode, reason: err.message });
          continue;
        }
        if (/^refs\/photos\//i.test(mPath)) {
          failures.push({ scope: `volume:${volumeId}`, code: 'PHOTOS_FORBIDDEN', reason: `分卷 ${volumeId} 禁止夹带真人照片：${mPath}` });
          continue;
        }
        const matchedEntry = declaredVolumeEntries.get(mPath);
        if (!matchedEntry || matchedEntry.remote?.volume_id !== volumeId) {
          failures.push({
            scope: `volume:${volumeId}`,
            code: 'UNDECLARED_VOLUME_MEMBER',
            reason: `分卷 ${volumeId} 成员 ${mPath} 未在清单 entries 中声明或归属分卷不符，拒绝夹带未授权文件`,
          });
          continue;
        }
        const hit = extractedMap.get(mPath);
        if (!hit) {
          failures.push({
            scope: `volume:${volumeId}`,
            code: 'VOLUME_MEMBER_MISSING',
            reason: `分卷 ${volumeId} 解包后缺少声明成员：${mPath}`,
          });
          continue;
        }
        if (
          hit.size !== Number(m.size) ||
          hit.sha256 !== String(m.sha256 || '').toLowerCase() ||
          (m.md5 && hit.md5 !== String(m.md5).toLowerCase())
        ) {
          failures.push({
            scope: `volume:${volumeId}`,
            code: 'DIGEST_MISMATCH',
            reason: `分卷 ${volumeId} 成员 ${mPath} 内容校验不符`,
          });
          continue;
        }
        restoredByPath.set(mPath, { ...hit, volume_id: volumeId });
      }
      // 不允许分卷中存在未声明的多余成员静默注入
      const declaredSet = new Set(declaredMembers.map((m) => m.path));
      for (const hit of extracted) {
        if (!declaredSet.has(hit.path)) {
          failures.push({
            scope: `volume:${volumeId}`,
            code: 'UNDECLARED_VOLUME_MEMBER',
            reason: `分卷 ${volumeId} 包含清单未声明的成员：${hit.path}`,
          });
        }
      }
    }

    // 2. 逐条核对清单 entries（外传授权 + 独立回读 + 内容摘要 + 隔离恢复）
    const seenPaths = new Set();
    for (const entry of entries) {
      let relPath;
      try {
        relPath = validateSafeRelPath(entry?.path, '归档条目路径');
      } catch (err) {
        failures.push({ scope: 'entry', code: err.ruleCode, reason: err.message });
        continue;
      }
      if (seenPaths.has(relPath)) {
        failures.push({ scope: relPath, code: 'DUPLICATE_ENTRY', reason: `清单包含重复路径：${relPath}` });
        continue;
      }
      seenPaths.add(relPath);

      if (isCloudPlaceholder(relPath, entry.remote)) {
        failures.push({ scope: relPath, code: 'PLACEHOLDER_FILE', reason: `占位文件不能作为有效归档：${relPath}` });
        continue;
      }
      if (/^refs\/photos\//i.test(relPath)) {
        failures.push({ scope: relPath, code: 'PHOTOS_FORBIDDEN', reason: `真人照片禁止上云：${relPath}` });
        continue;
      }

      const expectedFolder = classifyAssetCategory(relPath) === 'delivery' ? deliveryFolder : projectFolder;
      if ((entry.remote?.target_folder || targetFolder) !== expectedFolder ||
          (entry.packaging === 'volume_member' && expectedFolder !== targetFolder)) {
        failures.push({ scope: relPath, code: 'REMOTE_TARGET_MISMATCH', reason: '素材与所属归档目录不符' });
        continue;
      }

      // 逐项复核外传授权边界（不借打包外传，不扩大 g3 或其他非专项关卡到工程素材；工程素材逐件核对专项签名与摘要）
      try {
        const cat = classifyAssetCategory(relPath);
        if (cat === 'delivery') {
          const egress = checkEgress(dir, { asset: relPath, service: CLOUD_SERVICE, env, configPath });
          if (egress.gate_approval?.gate !== 'g3') {
            throw new VsError(EXIT_CODES.RULE_REJECTED, 'EGRESS_DENIED', `交付文件 ${relPath} 必须验关卡 g3`);
          }
        } else {
          verifyProjectAssetEgress(dir, film, relPath, { env, configPath });
        }
      } catch (err) {
        failures.push({
          scope: relPath,
          code: err?.ruleCode || 'EGRESS_DENIED',
          reason: err?.message || `文件 ${relPath} 缺少 google-drive 外传授权`,
        });
        continue;
      }

      const expectedSize = Number(entry.size);
      const expectedSha = String(entry.sha256 || '').toLowerCase();
      const expectedMd5 = String(entry.md5 || '').toLowerCase();
      if (!Number.isSafeInteger(expectedSize) || expectedSize < 0 || !SHA256_RE.test(expectedSha) || !MD5_RE.test(expectedMd5)) {
        failures.push({ scope: relPath, code: 'BAD_ENTRY_DIGEST', reason: `清单条目 ${relPath} 缺少有效 size/sha256/md5` });
        continue;
      }

      const packaging = entry.packaging || (entry.remote?.volume_id ? 'volume_member' : 'single_file');
      if (packaging === 'volume_member') {
        const volId = entry.remote?.volume_id;
        const restored = restoredByPath.get(relPath);
        if (!restored || restored.volume_id !== volId) {
          failures.push({
            scope: relPath,
            code: 'VOLUME_MEMBER_MISSING',
            reason: `未能从分卷 ${volId || '(空)'} 安全恢复条目：${relPath}`,
          });
          continue;
        }
        if (restored.size !== expectedSize || restored.sha256 !== expectedSha || restored.md5 !== expectedMd5) {
          failures.push({
            scope: relPath,
            code: 'DIGEST_MISMATCH',
            reason: `分卷恢复文件 ${relPath} 与清单摘要不一致`,
          });
          continue;
        }
        const volVer = String(entry.remote?.version ?? '').trim();
        if (!volVer) {
          failures.push({ scope: relPath, code: 'MISSING_REMOTE_VERSION', reason: `分卷成员 ${relPath} 缺少真实非空远端版本` });
          continue;
        }
        verifiedEntries.push({
          path: relPath,
          category: entry.category || classifyAssetCategory(relPath),
          size: expectedSize,
          sha256: expectedSha,
          md5: expectedMd5,
          packaging: 'volume_member',
          remote: {
            service: CLOUD_SERVICE,
            volume_id: volId,
            object_id: entry.remote?.object_id || null,
            target_folder: entry.remote?.target_folder || targetFolder,
            version: volVer,
          },
        });
      } else {
        const objectId = String(entry.remote?.object_id || '').trim();
        if (!objectId) {
          failures.push({ scope: relPath, code: 'MISSING_REMOTE_ID', reason: `条目 ${relPath} 缺少远端 object_id` });
          continue;
        }
        try {
          const meta = activeChannel.statRemote(objectId);
          const metaCheck = validateRemoteMeta(
            meta,
            {
              object_id: objectId,
              target_folder: entry.remote?.target_folder || targetFolder,
              version: entry.remote?.version,
              size: expectedSize,
              md5: expectedMd5,
            },
            relPath,
          );
          if (!metaCheck.ok) {
            failures.push({ scope: relPath, code: metaCheck.code, reason: metaCheck.reason });
            continue;
          }
          const bytes = activeChannel.readRemoteBytes(objectId);
          const actualSha = sha256Buffer(bytes);
          const actualMd5 = md5Buffer(bytes);
          if (
            bytes.length !== expectedSize ||
            actualSha !== expectedSha ||
            actualMd5 !== expectedMd5 ||
            (meta.md5 && meta.md5 !== actualMd5) ||
            (meta.size !== null && meta.size !== bytes.length)
          ) {
            failures.push({
              scope: relPath,
              code: 'DIGEST_MISMATCH',
              reason: `条目 ${relPath} 独立回读内容与清单不符（size=${bytes.length}/${expectedSize}, md5=${actualMd5}/${expectedMd5}）`,
            });
            continue;
          }
          // 隔离落盘验证
          const singleDestRoot = join(isolatedRoot, 'single');
          mkdirSync(singleDestRoot, { recursive: true, mode: 0o700 });
          const parentRel = dirname(relPath);
          const parentAbs = parentRel === '.' ? singleDestRoot : ensureRealDir(singleDestRoot, parentRel, { create: true });
          const outAbs = join(parentAbs, basename(relPath));
          writeFileSync(outAbs, bytes, { flag: 'wx' });
          restoredByPath.set(relPath, { path: relPath, abs: outAbs, size: bytes.length, sha256: actualSha, md5: actualMd5 });

          verifiedEntries.push({
            path: relPath,
            category: entry.category || classifyAssetCategory(relPath),
            size: expectedSize,
            sha256: expectedSha,
            md5: expectedMd5,
            packaging: 'single_file',
            remote: {
              service: CLOUD_SERVICE,
              object_id: objectId,
              target_folder: entry.remote?.target_folder || targetFolder,
              version: String(entry.remote.version).trim(),
            },
          });
        } catch (err) {
          failures.push({
            scope: relPath,
            code: err?.ruleCode || 'REMOTE_READBACK_FAILED',
            reason: err?.message || `条目 ${relPath} 回读失败`,
          });
        }
      }
    }

    // 3. 若本机文件仍在，复核本机文件与清单摘要一致（避免过期清单）
    for (const ve of verifiedEntries) {
      const localAbs = join(dir, ve.path);
      const st = lstatOrNull(localAbs);
      if (st && st.isFile() && !st.isSymbolicLink()) {
        const localSha = sha256File(localAbs);
        if (st.size !== ve.size || localSha !== ve.sha256) {
          failures.push({
            scope: ve.path,
            code: 'LOCAL_DRIFT_FROM_MANIFEST',
            reason: `本机文件 ${ve.path} 在归档后已变化（local=${localSha.slice(0, 12)}, manifest=${ve.sha256.slice(0, 12)}），保留本地副本`,
          });
        }
      }
    }

    // 4. 隔离恢复阶段即核对工程引用完整性（若归档含 edit/edl.json，所引音轨/片段必须在已验证归档集内，避免回收后才发现缺件）
    const isolatedEdl = restoredByPath.get('edit/edl.json');
    if (isolatedEdl && existsSync(isolatedEdl.abs)) {
      let edl;
      try {
        edl = readJsonFile(isolatedEdl.abs, '隔离恢复剪辑表');
      } catch (err) {
        failures.push({ scope: 'edit/edl.json', code: 'PROJECT_REF_MISSING', reason: `归档内 edit/edl.json 无法解析：${err.message}` });
        edl = null;
      }
      if (edl) {
        const refs = [];
        if (typeof edl.audio_track === 'string' && edl.audio_track.trim()) refs.push(edl.audio_track.trim());
        for (const c of Array.isArray(edl.clips) ? edl.clips : []) {
          if (typeof c?.file === 'string' && c.file.trim()) refs.push(c.file.trim());
        }
        const verifiedSet = new Set(verifiedEntries.map((ve) => ve.path));
        for (const r of refs) {
          const clean = r.replace(/^\.\//, '');
          if (!verifiedSet.has(clean)) {
            failures.push({
              scope: 'edit/edl.json',
              code: 'PROJECT_REF_MISSING',
              reason: `归档内 edit/edl.json 引用的素材未包含在本次已验证归档清单中：${clean}`,
            });
          }
        }
      }
    }
  } finally {
    rmSync(isolatedRoot, { recursive: true, force: true });
  }
    },
  );

  if (filmBinding(dir).revision !== binding.revision) {
    failures.push({scope:'manifest', code:'FILM_REVISION_MISMATCH', reason:'归档回读期间影片版本变化，保留本地副本'});
  }
  const allOk = failures.length === 0 && verifiedEntries.length > 0 && verifiedEntries.length === entries.length;
  const verifiedAt = new Date().toISOString();
  const recoveryIndex = {
    schema: RECOVERY_INDEX_SCHEMA,
    manifest_id: manifestId,
    source_root: realpathSync(dir),
    film_revision: binding.revision,
    codename: film.codename,
    project_version: projectVersion,
    archive_kind: archiveKind,
    remote_service: CLOUD_SERVICE,
    target_folder: targetFolder,
    g3_version: g3?.version || null,
    accept_record: acceptSummary
      ? { file: acceptSummary.file, round: acceptSummary.round, verdict: acceptSummary.verdict, decided_at: acceptSummary.decided_at }
      : null,
    restore_verified: allOk,
    verified_at: verifiedAt,
    entries: verifiedEntries,
    volumes: verifiedVolumes,
    retained_local: Array.isArray(loadedManifest.retained_local) ? loadedManifest.retained_local : [],
    failures,
  };

  let detachedIndexPath = null;
  if (allOk && writeIndex) {
    const idxDir = recoveryIndexDir(film.codename, { env });
    if (insideDirectory(realpathSync(dir), realpathSync(idxDir))) {
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'UNSAFE_INDEX_ROOT', '恢复索引必须位于工作目录外');
    }
    const targetIdxFile = join(idxDir, `${manifestId}.json`);
    const receipts = join(idxDir, 'verified');
    const targetReceiptFile = join(receipts, `${manifestId}.json`);
    const newDigest = sha256Buffer(Buffer.from(JSON.stringify(recoveryIndex)));
    detachedIndexPath = withStorageLock(join(idxDir, '.index-lock'), () => {
      if (lstatOrNull(targetIdxFile) || lstatOrNull(targetReceiptFile)) {
        const existingReceipt = lstatOrNull(targetReceiptFile)?.isFile() ? readJsonFile(targetReceiptFile, '既有独立核验回执') : null;
        if (!existingReceipt || existingReceipt.digest !== newDigest) {
          throw new VsError(
            EXIT_CODES.RULE_REJECTED,
            'MANIFEST_ID_CONFLICT',
            `恢复索引 ${manifestId} 已存在且内容不同，拒绝覆盖历史恢复索引（请使用新的 manifest_id）`,
            { manifest_id: manifestId },
          );
        }
      }
      const written = writeSafeJsonFile(targetIdxFile, recoveryIndex);
      // 回收只采信本次独立核验登记的索引，不能仅凭输入中的 restore_verified。
      writeSafeJsonFile(targetReceiptFile, {
        root: realpathSync(dir),
        digest: newDigest,
      });
      return written;
    });
  }

  return {
    ok: allOk,
    code: allOk ? 'ARCHIVE_VERIFIED' : failures[0]?.code || 'ARCHIVE_VERIFY_FAILED',
    manifest_id: manifestId,
    codename: film.codename,
    archive_kind: archiveKind,
    restore_verified: allOk,
    verified_count: verifiedEntries.length,
    verified_volume_count: verifiedVolumes.length,
    failure_count: failures.length,
    failures,
    detached_index_path: detachedIndexPath,
    recovery_index: recoveryIndex,
  };
}

// ---------- 读取最新交片终验记录（accept 与 reclaim 共用同一份核验结果） ----------

const ACCEPT_RECORD_RE = /^accept-([1-9]\d*)\.json$/;

export function readLatestAcceptResult(filmDir) {
  const dir = resolve(filmDir);
  const accDir = ensureRealDir(dir, 'acceptance', { create: false });
  if (!accDir) return null;
  // 先按轮次号选出最高轮次，再严格校验该文件合法性（最高轮次异常不得静默回退到旧轮次 pass）
  let best = null;
  for (const name of readdirSync(accDir)) {
    const m = ACCEPT_RECORD_RE.exec(name);
    if (!m) continue;
    const round = Number(m[1]);
    if (!best || round > best.round) {
      best = { round, name, abs: join(accDir, name), file: `acceptance/${name}` };
    }
  }
  if (!best) return null;
  const st = lstatOrNull(best.abs);
  if (!st || st.isSymbolicLink() || !st.isFile() || st.nlink > 1) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'ACCEPT_RECORD_CORRUPT',
      `最新终验记录不是独立普通文件（拒绝回退旧轮次）：${best.file}`,
    );
  }
  let data;
  try {
    data = JSON.parse(readFileSync(best.abs, 'utf8'));
  } catch {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'ACCEPT_RECORD_CORRUPT', `终验记录损坏：${best.file}`);
  }
  return {
    ...data,
    round: best.round,
    file: best.file,
    abs: best.abs,
  };
}

export function readDetachedRecoveryIndex(indexPath) {
  const abs = resolve(indexPath);
  const st = lstatOrNull(abs);
  if (!st || st.isSymbolicLink() || !st.isFile() || st.nlink > 1) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'RECOVERY_INDEX_INVALID', `恢复索引不存在或不是普通文件：${abs}`);
  }
  const doc = readJsonFile(abs, '恢复索引');
  if (doc?.schema !== RECOVERY_INDEX_SCHEMA || !doc.codename || !Array.isArray(doc.entries)) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'RECOVERY_INDEX_INVALID', `恢复索引格式无效：${abs}`);
  }
  return { abs, data: doc };
}

// ---------- 从脱离工作目录的恢复索引恢复样本并核对内容与工程引用（SC3, SC5） ----------

const OS_SYSTEM_SYMLINK_PREFIXES = new Set(['/tmp', '/var', '/etc']);

function assertSafeRestoreTargetDir(targetDir, sourceRoot) {
  const dest = resolve(targetDir);
  // 逐级检查目标路径及其已存在祖先，拒绝软链目标或路径中含用户软链段
  let cur = dest;
  while (true) {
    const st = lstatOrNull(cur);
    if (st) {
      if (st.isSymbolicLink() && !OS_SYSTEM_SYMLINK_PREFIXES.has(cur)) {
        throw new VsError(
          EXIT_CODES.RULE_REJECTED,
          'SYMLINK_FORBIDDEN',
          `恢复目标路径或其上级目录包含软链接，拒绝跟随：${cur}`,
          { target_dir: dest, symlink_component: cur },
        );
      }
      if (cur === dest && !st.isDirectory()) {
        throw new VsError(EXIT_CODES.RULE_REJECTED, 'UNSAFE_RESTORE_TARGET', `恢复目标已存在且不是目录：${dest}`);
      }
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  const sourceReal = sourceRoot && existsSync(sourceRoot) ? realpathSync(sourceRoot) : sourceRoot ? resolve(sourceRoot) : null;
  let nearestExisting = dest;
  while (!existsSync(nearestExisting)) {
    const parent = dirname(nearestExisting);
    if (parent === nearestExisting) break;
    nearestExisting = parent;
  }
  if (existsSync(nearestExisting)) {
    const nearestReal = realpathSync(nearestExisting);
    if ((sourceReal && insideDirectory(sourceReal, nearestReal)) || isInsideAnyFilmDir(join(nearestReal, '__probe__'))) {
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'UNSAFE_RESTORE_TARGET', `恢复目标不能位于原工作目录或片子目录内：${dest}`);
    }
  }
  return dest;
}

export function restoreFromRecoveryIndex({
  indexPath,
  index,
  targetDir,
  channel,
  readbackDir,
  remoteState,
  remoteStatePath,
  networkAvailable = true,
  storage = null,
  env = process.env,
} = {}) {
  const loaded = index || readDetachedRecoveryIndex(indexPath).data;
  if (!loaded || loaded.restore_verified !== true) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'RECOVERY_INDEX_UNVERIFIED',
      '恢复索引未通过恢复校验（restore_verified !== true），拒绝执行恢复',
    );
  }
  if (!Array.isArray(loaded.entries) || !loaded.entries.length || loaded.failures?.length) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'RECOVERY_INDEX_INCOMPLETE', '缺少逐项通过的恢复清单');
  }
  if (!loaded.source_root || !isAbsolute(loaded.source_root)) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'UNSAFE_READBACK', '恢复索引缺少原工作目录，无法验证回读独立性');
  }
  if (loaded.manifest_id && loaded.codename) {
    const receiptPath = join(recoveryIndexDir(loaded.codename, { env }), 'verified', `${loaded.manifest_id}.json`);
    const rst = lstatOrNull(receiptPath);
    if (rst && rst.isFile() && !rst.isSymbolicLink()) {
      const receipt = readJsonFile(receiptPath, '独立核验回执');
      const actualDigest = sha256Buffer(Buffer.from(JSON.stringify(loaded)));
      if (receipt?.root !== loaded.source_root || receipt?.digest !== actualDigest) {
        throw new VsError(
          EXIT_CODES.RULE_REJECTED,
          'RECOVERY_INDEX_TAMPERED',
          '恢复索引与独立核验回执不符（source_root 或内容被篡改），拒绝执行恢复',
        );
      }
    }
  }
  const dest = assertSafeRestoreTargetDir(targetDir, loaded.source_root);
  const entriesTotal = (loaded.entries || []).reduce((sum, e) => sum + (Number(e?.size) || 0), 0);
  const volumesTotal = (loaded.volumes || []).reduce((sum, v) => sum + (Number(v?.size) || 0), 0);
  const destPeakBytes = Math.max(1024 * 1024, entriesTotal * 2);
  const tmpPeakBytes = Math.max(1024 * 1024, volumesTotal * 2 + entriesTotal);

  const runRestore = () => {
    mkdirSync(dest, { recursive: true, mode: 0o755 });
    const destSt = lstatOrNull(dest);
    if (!destSt || destSt.isSymbolicLink() || !destSt.isDirectory()) {
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'SYMLINK_FORBIDDEN', `恢复目标必须是真实普通目录：${dest}`);
    }
    const destReal = realpathSync(dest);
    const sourceReal = existsSync(loaded.source_root) ? realpathSync(loaded.source_root) : resolve(loaded.source_root);
    if (insideDirectory(sourceReal, destReal) || isInsideAnyFilmDir(join(destReal, '__probe__'))) {
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'UNSAFE_RESTORE_TARGET', `恢复目标不能位于原工作目录或片子目录内：${dest}`);
    }

    const activeChannel =
      channel || createReadbackChannel({ filmDir: loaded.source_root, readbackDir, remoteState, remoteStatePath, networkAvailable });

    const restoredFiles = [];
    const remoteBefore = new Map();
    const remoteAfter = new Map();

    // 先解包分卷到隔离目录再核对写入
    const volumeStaging = mkdtempSync(join(tmpdir(), 'vs-restore-vol-'));
    const volumeExtracted = new Map();
    try {
      const byVol = new Map();
      for (const v of loaded.volumes || []) {
        if (!byVol.has(v.volume_id)) byVol.set(v.volume_id, []);
        byVol.get(v.volume_id).push(v);
      }
      for (const [volId, parts] of byVol.entries()) {
        parts.sort((a, b) => a.part_index - b.part_index);
        const total = parts[0].part_total;
        if (parts.length !== total) {
          throw new VsError(EXIT_CODES.CHECK_FAILED, 'VOLUME_INCOMPLETE', `恢复索引分卷 ${volId} 缺卷`);
        }
        const bufs = [];
        for (const p of parts) {
          const meta = activeChannel.statRemote(p.object_id);
          const chk = validateRemoteMeta(meta, p, `分卷 ${volId}#${p.part_index}`);
          if (!chk.ok) throw new VsError(EXIT_CODES.CHECK_FAILED, chk.code, chk.reason);
          remoteBefore.set(p.object_id, { version: meta.version, md5: meta.md5, trashed: meta.trashed });
          const bytes = activeChannel.readRemoteBytes(p.object_id);
          if (bytes.length !== p.size || sha256Buffer(bytes) !== p.sha256) {
            throw new VsError(EXIT_CODES.CHECK_FAILED, 'DIGEST_MISMATCH', `分卷 ${volId}#${p.part_index} 摘要不符`);
          }
          bufs.push(bytes);
          const afterMeta = activeChannel.statRemote(p.object_id);
          remoteAfter.set(p.object_id, { version: afterMeta.version, md5: afterMeta.md5, trashed: afterMeta.trashed });
        }
        const items = parseAndExtractSafeTar(Buffer.concat(bufs), join(volumeStaging, volId.replace(/[^A-Za-z0-9_-]/g, '_')));
        for (const it of items) volumeExtracted.set(it.path, { ...it, volume_id: volId });
      }

      for (const entry of loaded.entries) {
        const relPath = validateSafeRelPath(entry.path, '恢复条目路径');
        const parentRel = dirname(relPath);
        const parentAbs = parentRel === '.' ? destReal : ensureRealDir(destReal, parentRel, { create: true });
        const outAbs = join(parentAbs, basename(relPath));
        if (existsSync(outAbs)) {
          throw new VsError(EXIT_CODES.CHECK_FAILED, 'OVERWRITE_COLLISION', `恢复目标已存在文件，拒绝覆盖：${relPath}`);
        }

        let bytes;
        if (entry.packaging === 'volume_member') {
          const hit = volumeExtracted.get(relPath);
          if (!hit || hit.volume_id !== entry.remote?.volume_id) {
            throw new VsError(EXIT_CODES.CHECK_FAILED, 'VOLUME_MEMBER_MISSING', `分卷恢复缺件：${relPath}`);
          }
          bytes = readFileSync(hit.abs);
        } else {
          const oid = entry.remote?.object_id;
          const meta = activeChannel.statRemote(oid);
          const chk = validateRemoteMeta(meta, { ...entry.remote, size: entry.size, md5: entry.md5 }, relPath);
          if (!chk.ok) throw new VsError(EXIT_CODES.CHECK_FAILED, chk.code, chk.reason);
          remoteBefore.set(oid, { version: meta.version, md5: meta.md5, trashed: meta.trashed });
          bytes = activeChannel.readRemoteBytes(oid);
          const afterMeta = activeChannel.statRemote(oid);
          remoteAfter.set(oid, { version: afterMeta.version, md5: afterMeta.md5, trashed: afterMeta.trashed });
        }

        const actualSha = sha256Buffer(bytes);
        const actualMd5 = md5Buffer(bytes);
        if (bytes.length !== entry.size || actualSha !== entry.sha256 || actualMd5 !== entry.md5) {
          throw new VsError(EXIT_CODES.CHECK_FAILED, 'DIGEST_MISMATCH', `恢复文件 ${relPath} 校验失败`);
        }
        const fd = openSync(outAbs, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW || 0), 0o644);
        try {
          if (bytes.length > 0) writeSync(fd, bytes);
        } finally {
          closeSync(fd);
        }
        if (!insideDirectory(destReal, realpathSync(outAbs))) {
          throw new VsError(EXIT_CODES.RULE_REJECTED, 'SYMLINK_FORBIDDEN', `恢复文件落点越界：${relPath}`);
        }
        restoredFiles.push({ path: relPath, size: bytes.length, sha256: actualSha, md5: actualMd5 });
      }
    } finally {
      rmSync(volumeStaging, { recursive: true, force: true });
    }

    // 核对恢复后的工程引用（若包含 edit/edl.json）
    const referenceChecks = [];
    const restoredSet = new Set(restoredFiles.map((f) => f.path));
    const edlAbs = join(destReal, 'edit', 'edl.json');
    if (existsSync(edlAbs)) {
      const edl = readJsonFile(edlAbs, '恢复的剪辑表');
      const refs = [];
      if (typeof edl.audio_track === 'string' && edl.audio_track.trim()) refs.push(edl.audio_track.trim());
      for (const c of Array.isArray(edl.clips) ? edl.clips : []) {
        if (typeof c?.file === 'string' && c.file.trim()) refs.push(c.file.trim());
      }
      for (const r of refs) {
        const clean = r.replace(/^\.\//, '');
        const present = restoredSet.has(clean) || existsSync(join(destReal, clean));
        referenceChecks.push({ ref: clean, ok: present });
      }
    }

    // 核对远端未被修改
    let remoteUnchanged = true;
    for (const [oid, before] of remoteBefore.entries()) {
      const after = remoteAfter.get(oid);
      if (!after || before.version !== after.version || before.md5 !== after.md5 || before.trashed !== after.trashed) {
        remoteUnchanged = false;
      }
    }

    const missingRefs = referenceChecks.filter((r) => !r.ok);
    const ok = missingRefs.length === 0 && remoteUnchanged;
    return {
      ok,
      code: ok ? 'RESTORE_VERIFIED' : !remoteUnchanged ? 'REMOTE_MUTATED' : 'PROJECT_REF_MISSING',
      manifest_id: loaded.manifest_id,
      codename: loaded.codename,
      target_dir: destReal,
      restored_count: restoredFiles.length,
      restored_logical_bytes: restoredFiles.reduce((acc, f) => acc + f.size, 0),
      restored_files: restoredFiles,
      reference_checks: referenceChecks,
      remote_unchanged: remoteUnchanged,
    };
  };

  const runWithTmpReservation = () =>
    (loaded.volumes || []).length > 0
      ? withStorageReservationSync(
          tmpdir(),
          {
            ...(storage || {}),
            env,
            filmDir: loaded.source_root,
            filmCodename: loaded.codename || '',
            taskKey: `restore-tmp:${loaded.codename}:${loaded.manifest_id || 'idx'}`,
            operation: 'archive_restore_tmp',
            estimatedBytes: tmpPeakBytes,
          },
          runRestore,
        )
      : runRestore();

  return withStorageReservationSync(
    dest,
    {
      ...(storage || {}),
      env,
      filmDir: loaded.source_root,
      filmCodename: loaded.codename || '',
      taskKey: `restore-dest:${loaded.codename}:${loaded.manifest_id || 'idx'}:${dest}`,
      operation: 'archive_restore',
      estimatedBytes: destPeakBytes,
    },
    runWithTmpReservation,
  );
}
