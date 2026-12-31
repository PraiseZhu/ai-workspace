import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign as cryptoSign,
  verify as cryptoVerify,
} from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { readOrders } from './audit.mjs';
import { assessG1Request } from './budget.mjs';
import {
  LEGACY_MIGRATION_MARKER,
  canonicalJson,
  computeScope,
  egressRules,
  appendCharacterRef,
  insertEgressRule,
  sha256Buffer,
  readFilm,
  readJsonFile,
  readLegacyMigration,
  readShots,
  sha256File,
  sha256Json,
  toPosixRel,
  writeJsonFile,
} from './film.mjs';
import {
  EXIT_CODES,
  SKILL_ROOT,
  VsError,
  loadLocalValues,
  resolveVideoApprovalsDir,
} from './paths.mjs';

export const VALID_GATES = Object.freeze(['g0', 'g1', 'g2', 'g3', 'budget', 'egress', 'scope', 'shotmodel']);
export const VALID_DECISIONS = Object.freeze(['pass', 'change']);
export const SIGNING_DOMAIN = 'video-studio-approval-v1';
export const SUPPORTED_APPROVAL_VIDEO_MODELS = Object.freeze(['minimax-h3', 'seedance-2.5', 'kling-3', 'kling-4.5-preview']);

// 发给用户拍板的四类请求：定画风（g0）、看样（g2）、交片（g3）、加预算（budget）。必须带图片或视频。
export const USER_GATES = Object.freeze(['g0', 'g2', 'g3', 'budget']);
const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif']);
const VIDEO_EXTS = new Set(['mp4', 'mov', 'm4v', 'webm', 'mkv']);

// 按扩展名和文件头认图片、视频：改了扩展名的文本文件不算画面。
export function detectMediaKind(absPath) {
  const ext = String(absPath).split('.').pop().toLowerCase();
  const isImage = IMAGE_EXTS.has(ext);
  const isVideo = VIDEO_EXTS.has(ext);
  if (!isImage && !isVideo) return null;
  let head;
  try {
    const fd = openSync(absPath, 'r');
    try {
      head = Buffer.alloc(16);
      const n = readSync(fd, head, 0, 16, 0);
      head = head.subarray(0, n);
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
  const ascii = (from, to) => head.subarray(from, to).toString('latin1');
  if (isImage) {
    if (head.length >= 8 && head[0] === 0x89 && ascii(1, 4) === 'PNG') return 'image';
    if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'image';
    if (ascii(0, 4) === 'GIF8') return 'image';
    if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image';
    return null;
  }
  if (ascii(4, 8) === 'ftyp') return 'video';
  if (head.length >= 4 && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return 'video';
  return null;
}

export function collectRequestMedia(filmDir, files) {
  const dir = resolve(filmDir);
  const out = [];
  for (const f of files || []) {
    if (!f || typeof f.path !== 'string') continue;
    let abs;
    try {
      abs = resolveFilmSubpath(dir, f.path);
    } catch {
      continue;
    }
    const kind = detectMediaKind(abs);
    if (kind) out.push({ path: f.path, sha256: f.sha256, kind });
  }
  return out;
}

const STRICT_APPROVAL_FILENAME_RE = /^([a-z0-9]+)-v([1-9]\d*)\.json$/;
const LOOSE_APPROVAL_FILENAME_RE = /^([a-z0-9]+)(?:-v(\d+))?\.json$/i;
const SAFE_CODENAME_RE = /^[A-Za-z0-9._-]+$/;
const SAFE_ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const SHOT_FINGERPRINTS_SCHEMA = 1;

function normalizeShotId(shot) {
  if (typeof shot !== 'string') return null;
  const trimmed = shot.trim();
  return trimmed || null;
}

export function computeShotFingerprints(filmDir, { film = null } = {}) {
  const dir = resolve(filmDir);
  const shotsPath = join(dir, 'shots.json');
  const st = safeLstat(shotsPath);
  if (!st) return null;
  assertSafeExistingRegularFile(shotsPath, 'shots.json');
  let doc;
  try {
    doc = JSON.parse(readFileSync(shotsPath, 'utf8'));
  } catch (err) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_SHOTS', `shots.json 解析失败：${err.message}`);
  }
  const list = Array.isArray(doc) ? doc : doc?.shots;
  if (!Array.isArray(list)) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_SHOTS', 'shots.json 缺少合法 shots 数组');
  }
  const metaPayload = Array.isArray(doc)
    ? { __array: true }
    : Object.fromEntries(Object.entries(doc).filter(([key]) => key !== 'shots'));
  const order = [];
  const seen = new Set();
  const entries = [];
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    const id = typeof item?.id === 'string' ? item.id.trim() : '';
    if (!id) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_SHOTS', `shots.json 第 ${i + 1} 镜缺少合法 id`);
    }
    if (seen.has(id)) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'DUPLICATE_SHOT', `shots.json 镜号重复：${id}`);
    }
    seen.add(id);
    order.push(id);
    entries.push([id, sha256Json(item)]);
  }
  entries.sort((a, b) => comparePosixPath(a[0], b[0]));
  const filmDoc = film || (safeLstat(join(dir, 'film.json'))?.isFile() ? readFilm(dir) : null);
  const filmScopeSha = filmDoc
    ? sha256Json({ aspect: filmDoc.aspect, budget: filmDoc.budget || {}, ...egressRules(filmDoc) })
    : null;
  const biblePath = join(dir, 'bible.json');
  let bibleSha = null;
  if (safeLstat(biblePath)) {
    assertSafeExistingRegularFile(biblePath, 'bible.json');
    bibleSha = sha256File(biblePath);
  }
  return {
    schema: SHOT_FINGERPRINTS_SCHEMA,
    meta_sha256: sha256Json(metaPayload),
    bible_sha256: bibleSha,
    order,
    shots: Object.fromEntries(entries),
    ...(filmScopeSha ? { film_scope_sha256: filmScopeSha } : {}),
  };
}

export function hasShotFingerprints(payload) {
  const fp = payload?.shot_fingerprints;
  if (!fp || typeof fp !== 'object' || Array.isArray(fp)) return false;
  if (fp.schema !== SHOT_FINGERPRINTS_SCHEMA) return false;
  if (typeof fp.meta_sha256 !== 'string' || !SHA256_HEX_RE.test(fp.meta_sha256)) return false;
  if (fp.bible_sha256 !== null && (typeof fp.bible_sha256 !== 'string' || !SHA256_HEX_RE.test(fp.bible_sha256))) {
    return false;
  }
  if (fp.film_scope_sha256 !== undefined && (typeof fp.film_scope_sha256 !== 'string' || !SHA256_HEX_RE.test(fp.film_scope_sha256))) {
    return false;
  }
  if (!Array.isArray(fp.order) || !fp.shots || typeof fp.shots !== 'object' || Array.isArray(fp.shots)) return false;
  const keys = Object.keys(fp.shots);
  if (fp.order.length !== keys.length) return false;
  const seenOrder = new Set();
  for (const id of fp.order) {
    if (typeof id !== 'string' || !id.trim() || seenOrder.has(id) || !Object.hasOwn(fp.shots, id)) return false;
    seenOrder.add(id);
  }
  return keys.every((key) => typeof fp.shots[key] === 'string' && SHA256_HEX_RE.test(fp.shots[key]));
}

export function diffShotFingerprints(signedFp, currentFp) {
  const signedIds = Object.keys(signedFp.shots).sort(comparePosixPath);
  if (!currentFp) {
    return {
      ok: false,
      film_wide: true,
      reason: '找不到 shots.json',
      changed_shots: signedIds,
      modified_shots: [],
      added_shots: [],
      removed_shots: signedIds,
    };
  }
  if (signedFp.bible_sha256 !== currentFp.bible_sha256) {
    return {
      ok: false,
      film_wide: true,
      reason: 'bible.json 已变更',
      changed_shots: signedIds,
      modified_shots: [],
      added_shots: [],
      removed_shots: [],
    };
  }
  if (signedFp.meta_sha256 !== currentFp.meta_sha256) {
    return {
      ok: false,
      film_wide: true,
      reason: 'shots.json 顶层元信息已变更',
      changed_shots: signedIds,
      modified_shots: [],
      added_shots: [],
      removed_shots: [],
    };
  }
  const commonSigned = signedFp.order.filter((id) => Object.hasOwn(currentFp.shots, id));
  const commonCurrent = currentFp.order.filter((id) => Object.hasOwn(signedFp.shots, id));
  if (commonSigned.length !== commonCurrent.length || commonSigned.some((id, i) => id !== commonCurrent[i])) {
    return {
      ok: false,
      film_wide: true,
      reason: 'shots.json 镜头顺序已变更',
      changed_shots: signedIds,
      modified_shots: [],
      added_shots: [],
      removed_shots: [],
    };
  }
  const modified = [];
  const added = [];
  const removed = [];
  for (const id of Object.keys(currentFp.shots)) {
    if (!Object.hasOwn(signedFp.shots, id)) added.push(id);
    else if (signedFp.shots[id] !== currentFp.shots[id]) modified.push(id);
  }
  for (const id of signedIds) {
    if (!Object.hasOwn(currentFp.shots, id)) removed.push(id);
  }
  modified.sort(comparePosixPath);
  added.sort(comparePosixPath);
  removed.sort(comparePosixPath);
  const changed = [...new Set([...modified, ...added, ...removed])].sort(comparePosixPath);
  return {
    ok: changed.length === 0,
    film_wide: false,
    reason: changed.length ? `shots.json 变更镜头：${changed.join('、')}` : null,
    changed_shots: changed,
    modified_shots: modified,
    added_shots: added,
    removed_shots: removed,
  };
}

export function checkShotCoverage(filmDir, payload, { shot = null, film = null } = {}) {
  const cleanShot = normalizeShotId(shot);
  if (!hasShotFingerprints(payload)) {
    return { per_shot: false, ok: false, film_wide: false, covered: false, shot: cleanShot, changed_shots: [] };
  }
  let currentFp = null;
  try {
    currentFp = computeShotFingerprints(filmDir, { film });
  } catch (err) {
    return {
      per_shot: true,
      ok: false,
      film_wide: true,
      covered: false,
      shot: cleanShot,
      reason: err instanceof Error ? err.message : String(err),
      changed_shots: Object.keys(payload.shot_fingerprints.shots).sort(comparePosixPath),
    };
  }
  const diff = diffShotFingerprints(payload.shot_fingerprints, currentFp);
  if (diff.film_wide) {
    return { per_shot: true, ...diff, covered: false, shot: cleanShot };
  }
  if (!cleanShot) {
    return { per_shot: true, ...diff, covered: diff.changed_shots.length === 0, shot: null };
  }
  const covered =
    Object.hasOwn(payload.shot_fingerprints.shots, cleanShot) &&
    Object.hasOwn(currentFp.shots, cleanShot) &&
    !diff.changed_shots.includes(cleanShot);
  return { per_shot: true, ...diff, covered, shot: cleanShot };
}

export function safeLstat(targetPath) {
  try {
    return lstatSync(targetPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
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

function assertNoSymlinkDir(dirPath, label) {
  const st = safeLstat(dirPath);
  if (!st) return;
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'SYMLINK_FORBIDDEN',
      `${label}不允许为符号链接或非目录：${dirPath}`,
      { path: dirPath },
    );
  }
}

function assertSafeNewFileTarget(filePath, label) {
  const st = safeLstat(filePath);
  if (!st) return;
  if (st.isSymbolicLink()) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'SYMLINK_FORBIDDEN',
      `${label}目标为符号链接（含悬空链），拒绝写入：${filePath}`,
      { path: filePath },
    );
  }
  if (!st.isFile()) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'UNSAFE_WRITE_TARGET',
      `${label}目标不是普通文件，拒绝写入：${filePath}`,
      { path: filePath },
    );
  }
  if (st.nlink > 1) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'HARDLINK_FORBIDDEN',
      `${label}目标为硬链接（nlink=${st.nlink}），拒绝写入：${filePath}`,
      { path: filePath, nlink: st.nlink },
    );
  }
  throw new VsError(
    EXIT_CODES.RULE_REJECTED,
    'APPROVAL_VERSION_EXISTS',
    `${label}已存在，禁止覆盖已有记录：${filePath}`,
    { path: filePath },
  );
}

function assertSafeExistingRegularFile(filePath, label) {
  const st = safeLstat(filePath);
  if (!st) {
    throw new VsError(
      EXIT_CODES.ERROR,
      'FILE_NOT_FOUND',
      `找不到${label}：${filePath}`,
      { path: filePath },
    );
  }
  if (st.isSymbolicLink()) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'SYMLINK_FORBIDDEN',
      `${label}为符号链接，拒绝写入：${filePath}`,
      { path: filePath },
    );
  }
  if (!st.isFile()) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'UNSAFE_WRITE_TARGET',
      `${label}不是普通文件，拒绝写入：${filePath}`,
      { path: filePath },
    );
  }
  if (st.nlink > 1) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'HARDLINK_FORBIDDEN',
      `${label}为硬链接（nlink=${st.nlink}），拒绝写入：${filePath}`,
      { path: filePath, nlink: st.nlink },
    );
  }
}

function writeNewFileExclusive(filePath, content) {
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (fsConstants.O_NOFOLLOW || 0);
  const fd = openSync(filePath, flags, 0o644);
  try {
    writeSync(fd, Buffer.from(content, 'utf8'));
  } finally {
    closeSync(fd);
  }
}

function writeExistingFileNoFollow(filePath, content) {
  assertSafeExistingRegularFile(filePath, 'film.json');
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_TRUNC |
    (fsConstants.O_NOFOLLOW || 0);
  const fd = openSync(filePath, flags);
  try {
    writeSync(fd, Buffer.from(content, 'utf8'));
  } finally {
    closeSync(fd);
  }
}

function assertValidGate(gate) {
  const clean = String(gate ?? '').trim().toLowerCase();
  if (!VALID_GATES.includes(clean)) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'INVALID_GATE',
      `不支持的关卡：${gate}（支持：${VALID_GATES.join('|')}）`,
      { gate },
    );
  }
  return clean;
}

function assertSafeCodename(codename) {
  const clean = String(codename ?? '').trim();
  if (!clean || clean === '.' || clean === '..' || !SAFE_CODENAME_RE.test(clean)) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'INVALID_CODENAME',
      `片子代号包含非法路径字符：${String(codename)}`,
      { codename },
    );
  }
  return clean;
}

// Production trust root is strictly <SKILL_ROOT>/config/approval.pub.
// Never honor VIDEO_STUDIO_APPROVAL_PUB or CLI --pub overrides so an execution session
// cannot swap the verification root of trust during order add / gate verify.
export function resolveApprovalPubPath({ pubPath } = {}) {
  if (pubPath && String(pubPath).trim()) {
    return resolve(String(pubPath).trim());
  }
  return join(SKILL_ROOT, 'config', 'approval.pub');
}

function publicKeyFingerprint(publicKeyObj) {
  const der = publicKeyObj.export({ type: 'spki', format: 'der' });
  return createHash('sha256').update(der).digest('hex');
}

export function signingInput(payload) {
  return Buffer.from(`${SIGNING_DOMAIN}\n${canonicalJson(payload)}`, 'utf8');
}

export function serializeApprovalDoc(doc) {
  const ordered = {
    schema: doc.schema,
    payload: doc.payload,
    payload_sha256: doc.payload_sha256,
    signature: {
      algorithm: doc.signature.algorithm,
      key_fingerprint: doc.signature.key_fingerprint,
      value: doc.signature.value,
    },
  };
  return `${JSON.stringify(ordered, null, 2)}\n`;
}

export function resolveSigningKeyEntryName({ env = process.env, configPath } = {}) {
  let values;
  try {
    values = loadLocalValues({ env, configPath, required: true });
  } catch {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'NO_SIGNING_KEY',
      '本机配置不存在或不可读，缺少 secret_names.video_studio_approval_key',
      { reason: 'MISSING_LOCAL_CONFIG' },
    );
  }
  const entryName = values?.secret_names?.video_studio_approval_key;
  if (
    typeof entryName !== 'string' ||
    !entryName.trim() ||
    /<[^>]+>/.test(entryName) ||
    !SAFE_ENV_NAME_RE.test(entryName.trim())
  ) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'NO_SIGNING_KEY',
      '本机配置缺少有效的 secret_names.video_studio_approval_key',
      { reason: 'MISSING_SECRET_NAME' },
    );
  }
  return entryName.trim();
}

export function loadSigningPrivateKey({ env = process.env, configPath } = {}) {
  const entryName = resolveSigningKeyEntryName({ env, configPath });
  const raw = env[entryName];
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'NO_SIGNING_KEY',
      '环境变量未注入签名密钥，请通过 agent-secret run 运行',
      { reason: 'MISSING_ENV_KEY' },
    );
  }
  const normalized =
    raw.includes('\\n') && !raw.includes('\n') ? raw.replace(/\\n/g, '\n') : raw;
  let privateKey;
  try {
    privateKey = createPrivateKey({ key: normalized, format: 'pem' });
  } catch {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'NO_SIGNING_KEY',
      '环境变量中的签名密钥无法解析，必须是有效的 Ed25519 PEM 密钥',
      { reason: 'INVALID_KEY_FORMAT' },
    );
  }
  if (privateKey.asymmetricKeyType !== 'ed25519') {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'NO_SIGNING_KEY',
      `签名密钥类型必须是 ed25519（当前：${privateKey.asymmetricKeyType || 'unknown'}）`,
      { reason: 'UNSUPPORTED_KEY_TYPE' },
    );
  }
  const publicKey = createPublicKey(privateKey);
  return {
    privateKey,
    publicKey,
    keyFingerprint: publicKeyFingerprint(publicKey),
  };
}

export function loadVerificationPublicKey({ env = process.env, pubPath } = {}) {
  const target = resolveApprovalPubPath({ env, pubPath });
  const st = safeLstat(target);
  if (!st) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'NOT_APPROVED',
      '未通过批准校验（MISSING_PUBLIC_KEY）：签名公钥 config/approval.pub 不存在，按未批准处理',
      { reason: 'MISSING_PUBLIC_KEY', pub_path: target },
    );
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'NOT_APPROVED',
      '未通过批准校验（INVALID_PUBLIC_KEY）：签名公钥不允许为符号链接或非普通文件',
      { reason: 'INVALID_PUBLIC_KEY', pub_path: target },
    );
  }
  let publicKey;
  try {
    publicKey = createPublicKey({ key: readFileSync(target, 'utf8'), format: 'pem' });
  } catch {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'NOT_APPROVED',
      '未通过批准校验（INVALID_PUBLIC_KEY）：签名公钥格式无效',
      { reason: 'INVALID_PUBLIC_KEY', pub_path: target },
    );
  }
  if (publicKey.asymmetricKeyType !== 'ed25519') {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'NOT_APPROVED',
      '未通过批准校验（INVALID_PUBLIC_KEY）：签名公钥不是 Ed25519 密钥',
      { reason: 'INVALID_PUBLIC_KEY', pub_path: target },
    );
  }
  return {
    publicKey,
    keyFingerprint: publicKeyFingerprint(publicKey),
    pubPath: target,
  };
}

function isInsideDir(baseDir, targetPath) {
  const rel = relative(baseDir, targetPath);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

function resolveFilmSubpath(filmDir, relOrAbs, { allowRoot = false } = {}) {
  const baseReal = existsSync(filmDir) ? realpathSync(filmDir) : resolve(filmDir);
  const candidate = isAbsolute(relOrAbs) ? resolve(relOrAbs) : resolve(filmDir, relOrAbs);
  if (allowRoot && candidate === resolve(filmDir)) {
    return candidate;
  }
  if (!isInsideDir(resolve(filmDir), candidate)) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'PATH_OUTSIDE_FILM',
      `文件路径超出片子目录范围：${relOrAbs}`,
      { path: relOrAbs },
    );
  }
  if (existsSync(candidate)) {
    const stat = lstatSync(candidate);
    if (stat.isSymbolicLink()) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'SYMLINK_FORBIDDEN',
        `批准覆盖清单不允许符号链接：${relOrAbs}`,
        { path: relOrAbs },
      );
    }
    const targetReal = realpathSync(candidate);
    if (!isInsideDir(baseReal, targetReal) && !(allowRoot && targetReal === baseReal)) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'PATH_OUTSIDE_FILM',
        `文件真实路径超出片子目录范围：${relOrAbs}`,
        { path: relOrAbs },
      );
    }
  }
  return candidate;
}

function comparePosixPath(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function walkPackFiles(filmDir, absPackDir) {
  const out = [];
  const visit = (cur) => {
    const entries = readdirSync(cur, { withFileTypes: true }).sort((a, b) =>
      comparePosixPath(a.name, b.name),
    );
    for (const entry of entries) {
      const full = join(cur, entry.name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        throw new VsError(
          EXIT_CODES.CHECK_FAILED,
          'SYMLINK_FORBIDDEN',
          `预览包内不允许符号链接：${toPosixRel(filmDir, full)}`,
        );
      }
      if (st.isDirectory()) {
        visit(full);
      } else if (st.isFile()) {
        out.push({
          path: toPosixRel(filmDir, full),
          sha256: sha256File(full),
        });
      }
    }
  };
  visit(absPackDir);
  out.sort((a, b) => comparePosixPath(a.path, b.path));
  return out;
}

export function collectCoveredFiles(filmDir, { packDir = null, files = [] } = {}) {
  const dir = resolve(filmDir);
  const byPath = new Map();
  let packDirRel = null;

  if (packDir) {
    const absPack = resolveFilmSubpath(dir, packDir);
    if (!existsSync(absPack) || !lstatSync(absPack).isDirectory()) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'PACK_NOT_FOUND',
        `预览包目录不存在：${packDir}`,
        { pack_dir: packDir },
      );
    }
    packDirRel = toPosixRel(dir, absPack);
    for (const item of walkPackFiles(dir, absPack)) {
      byPath.set(item.path, item.sha256);
    }
  }

  for (const rawFile of files) {
    if (!rawFile) continue;
    const abs = resolveFilmSubpath(dir, rawFile);
    if (!existsSync(abs) || !lstatSync(abs).isFile()) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'FILE_NOT_FOUND',
        `找不到请求覆盖的文件：${rawFile}`,
        { file: rawFile },
      );
    }
    const rel = toPosixRel(dir, abs);
    byPath.set(rel, sha256File(abs));
  }

  const sorted = Array.from(byPath.entries())
    .sort((a, b) => comparePosixPath(a[0], b[0]))
    .map(([path, sha256]) => ({ path, sha256 }));

  return {
    packDirRel,
    files: sorted,
    manifestSha256: sha256Json(sorted),
  };
}

function parseNonNegativeInt(raw, label) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num < 0) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'INVALID_BUDGET',
      `${label} 必须是非负整数，收到：${String(raw)}`,
    );
  }
  return num;
}

function parseNonNegativeNumber(raw, label) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'INVALID_BUDGET',
      `${label} 必须是非负数，收到：${String(raw)}`,
    );
  }
  return num;
}

export function normalizeBudgetSpec(raw, gate) {
  if (!raw || typeof raw !== 'object') return null;
  const pre = raw.pre_tasks;
  if (pre !== undefined && (gate !== 'budget' || !Number.isSafeInteger(pre) || pre <= 0)) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'INVALID_PRE_TASKS', '仅 budget 关卡可加开拍前次数，且须为正整数');
  }
  const hasAny =
    pre !== undefined ||
    raw.images !== undefined ||
    raw.videos !== undefined ||
    raw.video_sec !== undefined ||
    raw.videoSec !== undefined;
  if (!hasAny) return null;
  const images = parseNonNegativeInt(raw.images ?? 0, 'images') ?? 0;
  const videos = parseNonNegativeInt(raw.videos ?? 0, 'videos') ?? 0;
  const video_sec = parseNonNegativeNumber(raw.video_sec ?? raw.videoSec ?? 0, 'video_sec') ?? 0;
  return { images, videos, video_sec, ...(pre === undefined ? {} : { pre_tasks: pre }) };
}

function normalizeVideoModel(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const clean = String(raw).trim().toLowerCase();
  if (!SUPPORTED_APPROVAL_VIDEO_MODELS.includes(clean)) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'INVALID_VIDEO_MODEL',
      `不支持的视频模型：${raw}（支持：${SUPPORTED_APPROVAL_VIDEO_MODELS.join('、')}）`,
      { video_model: raw },
    );
  }
  return clean;
}

export function listGateFilesInDir(dirPath, gate, { includeLoose = false } = {}) {
  const dirStat = safeLstat(dirPath);
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return [];
  const targetGate = gate.toLowerCase();
  const entries = readdirSync(dirPath, { withFileTypes: true });
  const matched = [];
  for (const entry of entries) {
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;
    const strictMatch = STRICT_APPROVAL_FILENAME_RE.exec(entry.name);
    if (strictMatch) {
      if (strictMatch[1] !== targetGate) continue;
      matched.push({
        name: entry.name,
        path: join(dirPath, entry.name),
        gate: targetGate,
        version: Number(strictMatch[2]),
        strict: true,
        isSymlink: entry.isSymbolicLink(),
      });
      continue;
    }
    if (includeLoose) {
      const looseMatch = LOOSE_APPROVAL_FILENAME_RE.exec(entry.name);
      if (!looseMatch || looseMatch[1].toLowerCase() !== targetGate) continue;
      const version = looseMatch[2] ? Number(looseMatch[2]) : 0;
      matched.push({
        name: entry.name,
        path: join(dirPath, entry.name),
        gate: targetGate,
        version,
        strict: false,
        isSymlink: entry.isSymbolicLink(),
      });
    }
  }
  matched.sort((a, b) => a.version - b.version || comparePosixPath(a.name, b.name));
  return matched;
}

export function listAllApprovalFilesInDir(dirPath, { includeLoose = false } = {}) {
  const dirStat = safeLstat(dirPath);
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return [];
  const entries = readdirSync(dirPath, { withFileTypes: true });
  const out = [];
  for (const entry of entries) {
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;
    const strictMatch = STRICT_APPROVAL_FILENAME_RE.exec(entry.name);
    if (strictMatch) {
      const gate = strictMatch[1];
      if (!VALID_GATES.includes(gate)) continue;
      out.push({
        name: entry.name,
        path: join(dirPath, entry.name),
        gate,
        version: Number(strictMatch[2]),
        strict: true,
        isSymlink: entry.isSymbolicLink(),
      });
      continue;
    }
    if (includeLoose) {
      const looseMatch = LOOSE_APPROVAL_FILENAME_RE.exec(entry.name);
      if (!looseMatch) continue;
      const gate = looseMatch[1].toLowerCase();
      if (!VALID_GATES.includes(gate)) continue;
      out.push({
        name: entry.name,
        path: join(dirPath, entry.name),
        gate,
        version: looseMatch[2] ? Number(looseMatch[2]) : 0,
        strict: false,
        isSymlink: entry.isSymbolicLink(),
      });
    }
  }
  out.sort((a, b) => comparePosixPath(a.gate, b.gate) || a.version - b.version || comparePosixPath(a.name, b.name));
  return out;
}

export function listAllApprovalFiles(filmDir) {
  return listAllApprovalFilesInDir(join(resolve(filmDir), 'approvals'));
}

function nextGateVersion(filmDir, gate) {
  const dir = resolve(filmDir);
  const reqs = listGateFilesInDir(join(dir, 'approvals', 'requests'), gate, { includeLoose: true });
  const apps = listGateFilesInDir(join(dir, 'approvals'), gate, { includeLoose: true });
  let maxVer = 0;
  for (const item of [...reqs, ...apps]) {
    if (item.version > maxVer) maxVer = item.version;
  }
  return maxVer + 1;
}

function modelFields(dir, gate, shot, model, fallbacks, budget) {
  if (gate === 'shotmodel') {
    if (!model || budget || fallbacks != null || !shot || !readShots(dir).some((s) => s.id === shot)) {
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'INVALID_SHOT_MODEL', '单镜头批准只接受已有镜头和一个视频模型');
    }
    return { shot };
  }
  if (shot != null || (fallbacks != null && gate !== 'g1')) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'INVALID_GATE', '--shot 仅用于 shotmodel，备用名单仅用于 g1');
  }
  if (gate !== 'g1') return {};
  if (!Array.isArray(fallbacks) || fallbacks.some((m) => typeof m !== 'string' || !m.trim()) ||
      (fallbacks.length && !model)) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'INVALID_VIDEO_MODEL', '备用模型须与主模型一起申请');
  }
  return { fallback_models: [...new Set(fallbacks.map(normalizeVideoModel))].filter((m) => m !== model) };
}

// 旧批准不含 production，继续用原签名域验签。新片从模板的空 approved_model 开始。
function lockedDraft(film, migration = null) {
  return {
    style: film.style,
    characters: film.characters,
    egress: egressRules(film),
    ...(migration
      ? {
          legacy_migrate: true,
          film_sha256: migration.film_sha256,
          marker_sha256: migration.sha256,
        }
      : {}),
  };
}

// 以外部签名副本为准。退回不会取消新片模式，也不撤销之前已经通过的开拍批准。
function openingHistory(dir, { env, configPath, pubPath, strict = false, shot = null } = {}) {
  const state = { modern: false, active: null };
  const local = listGateFilesInDir(join(dir, 'approvals'), 'g0', { includeLoose: true });
  let root;
  try {
    root = resolveVideoApprovalsDir({ env, configPath });
  } catch (err) {
    if (!['MISSING_LOCAL_CONFIG', 'MISSING_LOCAL_KEY'].includes(err.ruleCode)) throw err;
    // 旧片离线验片没有签字目录；不能把未签名文件当作开拍授权。
    if (!local.length || (!strict && local.every(f => !f.isSymlink && !readJsonFile(f.path, '开拍批准').signature))) return state;
    throw err;
  }
  const replica = join(root, assertSafeCodename(readFilm(dir).codename));
  assertNoSymlinkDir(root, '批准副本根目录');
  assertNoSymlinkDir(replica, '批准副本片子目录');
  const files = listGateFilesInDir(replica, 'g0', { includeLoose: true });
  if (!files.length && !strict && local.every(f => !f.isSymlink && !readJsonFile(f.path, '开拍批准').signature)) return state;
  if (files.length !== local.length || files.some((f, i) => !f.strict || f.isSymlink || f.name !== local[i].name))
    throw new VsError(2, 'REPLICA_MISMATCH', '开拍批准与外部副本版本不一致');
  for (const file of local.reverse()) {
    const options = { gate: 'g0', env, configPath, pubPath, allowOlderVersion: true, shot };
    const signed = verifyApprovalFile(dir, file.path, { ...options, allowNonPass: true, checkCoveredFiles: false });
    if (!signed.payload.production) continue;
    state.modern = true;
    // 从新到旧遍历，保留最初开拍时的参考图，补图重签不能改写旧镜头契约。
    if (signed.decision === 'pass') state.firstCharacters = signed.payload.production.characters;
    // 保留更早的已签开拍记录，用于区分首次开拍和剪辑后重签。
    if (strict && !state.previousOpening && state.active && signed.decision === 'pass' && signed.payload.production.legacy_migrate &&
        signed.payload.production.marker_sha256 === state.active.payload.production.marker_sha256 &&
        signed.version < state.active.version && Date.parse(signed.payload.signed_at) < Date.parse(state.active.payload.signed_at))
      state.previousOpening = signed;
    if (state.active && !state.priorPass && signed.decision === 'pass') state.priorPass = signed;
    if (!state.active && signed.decision === 'pass')
      state.active = strict ? verifyApprovalFile(dir, file.path, options) : signed;
  }
  return state;
}

export function openingCharacters(dir, {env, configPath, pubPath} = {}) {
  if (!listGateFilesInDir(join(dir, 'approvals'), 'g0').length) return undefined;
  return openingHistory(dir, {env, configPath, pubPath}).firstCharacters;
}

const filmBytesHash = obj => sha256Buffer(Buffer.from(JSON.stringify(obj, null, 2) + '\n'));
const changedOpening = () => notApproved('FINGERPRINT_MISMATCH', '外传增补与原开拍批准不一致', { gate: 'g0' });

function requireOpening(condition) {
  if (!condition) throw changedOpening();
}

function shotMismatchError(gate, approvalFile, shot, changedShots, extra = {}) {
  const list = Array.isArray(changedShots) ? changedShots : [];
  const cleanShot = normalizeShotId(shot);
  if (cleanShot) {
    const message = list.includes(cleanShot)
      ? `镜头 ${cleanShot} 契约已变更，须重签（shots.json 变更镜头：${list.join('、')}）`
      : `镜头 ${cleanShot} 未被签名批准覆盖，须重签${list.length ? `（shots.json 变更镜头：${list.join('、')}）` : ''}`;
    return notApproved('FINGERPRINT_MISMATCH', message, {
      gate,
      approval_file: approvalFile,
      shot: cleanShot,
      changed_shots: list,
      requires_resign: true,
      ...extra,
    });
  }
  const suffix = list.length ? `（变更镜头：${list.join('、')}，须重签）` : '';
  return notApproved('FINGERPRINT_MISMATCH', `签名覆盖的文件指纹不一致：shots.json${suffix}`, {
    gate,
    approval_file: approvalFile,
    changed_shots: list,
    requires_resign: true,
    ...extra,
  });
}

// 从指定标记指纹前缀向后回溯，只允许给定类型的修订。
function revisionsAfterMarkerHash(dir, migration, targetMarkerSha, types) {
  const marker = readJsonFile(join(dir, LEGACY_MIGRATION_MARKER), '迁入标记');
  requireOpening(filmBytesHash(marker) === migration.sha256);
  const revisions = marker.revisions ?? [];
  let start = revisions.length;
  while (start >= 0) {
    const prefix = { ...marker, revisions: revisions.slice(0, start) };
    if (filmBytesHash(prefix) === targetMarkerSha) break;
    if (!start) {
      delete prefix.revisions;
      requireOpening(filmBytesHash(prefix) === targetMarkerSha);
      break;
    }
    requireOpening(types.includes(revisions[--start].type));
  }
  return { marker, prefix: revisions.slice(0, start), additions: revisions.slice(start) };
}

// 从原签名锁定的标记前缀向后重放，不能只信修订里自报的首尾指纹。
function additionsSinceOpening(dir, migration, production, ...types) {
  const { marker, additions } = revisionsAfterMarkerHash(dir, migration, production.marker_sha256, types);
  return { marker, additions };
}

function replayEgressRules(dir, original, revisions) {
  let film = original;
  for (const rev of revisions) {
    requireOpening(rev.type === 'egress-allowlist');
    requireOpening(rev.from_film_sha256 === filmBytesHash(film) &&
      rev.from_egress_sha256 === sha256Json(egressRules(film)));
    film = insertEgressRule(dir, film, rev.rule, rev.insert_before);
    requireOpening(rev.to_film_sha256 === filmBytesHash(film) &&
      rev.to_egress_sha256 === sha256Json(egressRules(film)));
  }
  return film;
}

function replayAdditions(dir, original, migration, production) {
  const { additions } = additionsSinceOpening(dir, migration, production, 'egress-allowlist');
  requireOpening(filmBytesHash(replayEgressRules(dir, original, additions)) === migration.film_sha256);
}

// 外传签批只覆盖补登前的修订前缀。按当时的片子和标记核对，不能用现有白名单代替签批。
function refBaseline(dir, original, migration, opening, options) {
  const prod = opening.payload.production;
  const { marker, additions } = additionsSinceOpening(dir, migration, prod, 'egress-allowlist', 'character-refs');
  const first = additions.findIndex(rev => rev.type === 'character-refs');
  requireOpening(first >= 0);
  const refs = additions.slice(first);
  requireOpening(refs.every(rev => rev.type === 'character-refs'));
  const prefix = marker.revisions.slice(0, -additions.length);
  if (!first) return { film:original, refs, prefix };

  const film = replayEgressRules(dir, original, additions.slice(0, first));
  const markerHash = filmBytesHash({ ...marker, revisions:marker.revisions.slice(0, -refs.length) });
  const binding = egressBinding(opening, film, filmBytesHash(film), markerHash);
  const signed = latestEgress(dir, options);
  requireOpening(signed.scope_sha256 === computeScope(dir, film).scope_sha256);
  checkSignedAddition(dir, opening, binding, signed);
  return { film, refs, prefix };
}

// 新片的范围指纹只含部分镜头字段。补框时另核对开拍签名锁定的完整材料。
function regionMaterials(dir) {
  return ['bible.json','shots.json'].map(name => {
    const path = join(dir,name);
    if (!lstatSync(path,{throwIfNoEntry:false})) return null;
    assertSafeExistingRegularFile(path,name);
    return sha256File(path);
  });
}

// 从上一张签过的开拍批准恢复原片，任何一处无法证明都保留用户确认。
function onlyCharacterRefs(dir, film, request, options, requestPath = null) {
  try {
    const {active, priorPass} = openingHistory(dir, options);
    let opening = active;
    let payload = opening?.payload;
    // 状态查询在签发后仍按同一申请的原基线重放。仅凭请求内自报的版本不能回退基线。
    if (requestPath && payload?.request_file === toPosixRel(dir, requestPath)) {
      if (payload.request_sha256 !== sha256File(requestPath)) return false;
      opening = priorPass;
      payload = opening?.payload;
    }
    if (!payload || !request.production || request.video_model !== payload.video_model ||
        sha256Json(request.fallback_models ?? []) !== sha256Json(payload.fallback_models ?? []) ||
        request.budget || request.animatic || request.samples) return false;
    const prod = payload.production;
    const migration = readLegacyMigration(dir);
    const original = {...film, ...(migration ? prod.egress : {}), characters:prod.characters};
    if (!!migration !== !!prod.legacy_migrate || filmBytesHash(original) !== openingFilmHash(payload) ||
        sha256Json(request.production) !== sha256Json(lockedDraft(film,migration)) ||
        filmBytesHash(film) !== sha256File(join(dir,'film.json'))) return false;
    let replay = original;
    if (migration) {
      if (computeScope(dir, original).scope_sha256 !== payload.scope_sha256) return false;
      const { film:base, refs:additions, prefix } = refBaseline(dir, original, migration, opening, options);
      replay = base;
      // 只信开拍签名覆盖的材料或其锁定的修订前缀。不能让首条补登自证原始指纹。
      for (const name of ['bible', 'shots']) {
        const key = name + '_sha256';
        const signed = payload.files.find(item => item.path === name + '.json')?.sha256;
        const baseline = signed ?? prefix.findLast(rev => rev.updated_files?.[key])?.updated_files[key];
        if (!baseline || baseline !== additions[0].previous_files[key]) return false;
      }
      for (const rev of additions) {
        if (rev.from_film_sha256 !== filmBytesHash(replay) ||
            ['bible','shots'].some(n => rev.updated_files[n+'_sha256'] !== sha256File(join(dir,n+'.json')))) return false;
        replay = appendCharacterRef(dir,replay,rev.sources.character,rev.ref);
      }
    } else {
      if (request.scope_sha256 !== payload.scope_sha256) return false;
      let changedRegion = false;
      let appended = false;
      for (const [index,c] of prod.characters.entries()) {
        const current = film.characters[index].refs ?? [];
        const signed = c.refs ?? [];
        for (const [i,ref] of current.entries()) {
          if (i < signed.length) {
            if (sha256Json(ref) === sha256Json(signed[i])) continue;
            if (changedRegion || !ref.region || ref.file !== signed[i].file || ref.sha256 !== signed[i].sha256) return false;
            // 只从已签条目重建，末尾完整 film 指纹比较会拒绝说明、来源及其他角色的变化。
            replay = appendCharacterRef(dir,replay,c.id,{...signed[i],region:ref.region});
            changedRegion = true;
          } else {
            replay = appendCharacterRef(dir,replay,c.id,ref);
            appended = true;
          }
        }
      }
      if (changedRegion) {
        if (appended) return false;
        const baseline = payload.region_materials ?? ['bible.json','shots.json'].map(name =>
          payload.files.find(f => f.path === name)?.sha256);
        if (baseline.includes(undefined) || sha256Json(baseline) !== sha256Json(regionMaterials(dir))) return false;
      }
    }
    if (replay === original || filmBytesHash(replay) !== filmBytesHash(film)) return false;
    if (migration && request.scope_sha256 !== computeScope(dir, replay).scope_sha256) return false;
    const materials = list => list.filter(f => !['film.json',LEGACY_MIGRATION_MARKER].includes(f.path));
    return sha256Json(materials(request.files)) === sha256Json(materials(payload.files)) &&
      verifyFilesMatchDisk(dir,request.files,request.pack_dir).ok;
  } catch {
    return false;
  }
}

const refReason = '仅补登角色参考图，由 BUILD 核对定稿来源后签发开拍批准';

function openingFilmHash(payload) {
  return payload.production.film_sha256 ?? payload.opening_film_sha256 ??
    payload.files.find(f => f.path === 'film.json')?.sha256;
}

// 旧版开拍卡可以继续按原签名验签，但缺少原件指纹时不能证明只改了外传规则。
export function assertEgressBaseline(dir, options) {
  const { active } = openingHistory(dir, options);
  if (active && !openingFilmHash(active.payload)) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'DRAFT_CHANGED',
      '原开拍批准未绑定 film.json，无法核对增补范围，请先确认完整开拍材料');
  }
}

// g3 签发可合法回写主模型。先验签和副本，再仅还原签批时的 approved_model。
// 不通过 verifyGate(g3) 查范围，避免沿范围承接链递归回到 g0。
function filmAtApproval(dir, film, opening, options, signedAt = opening.signed_at) {
  if (!opening.opening_film_sha256) return film;
  const local = listGateFilesInDir(join(dir, 'approvals'), 'g3', { includeLoose:true });
  const replica = join(resolveVideoApprovalsDir(options), assertSafeCodename(film.codename));
  const copies = listGateFilesInDir(replica, 'g3', { includeLoose:true });
  requireOpening(local.length === copies.length && local.every((f,i) => f.name === copies[i].name));
  let latest;
  let model = opening.video_model;
  for (const file of local.reverse()) {
    const {payload} = verifyApprovalFile(dir, file.path, {
      ...options, gate:'g3', allowOlderVersion:true, allowNonPass:true, checkCoveredFiles:false, scopeCoverage:false,
    });
    if (Date.parse(payload.signed_at) <= Date.parse(opening.signed_at)) break;
    if (payload.decision !== 'pass' || !payload.video_model || payload.files.some(f => f.path === 'film.json')) continue;
    if (!latest) {
      requireOpening(payload.manifest_sha256 === sha256Json(payload.files) &&
        verifyFilesMatchDisk(dir, payload.files, payload.pack_dir).ok);
      latest = payload.video_model;
    }
    if (Date.parse(payload.signed_at) <= Date.parse(signedAt)) {
      model = payload.video_model;
      break;
    }
  }
  requireOpening(film.video?.approved_model === (latest ?? opening.video_model));
  if (model === film.video.approved_model) return film;
  return { ...film, video: { ...film.video, approved_model: model } };
}

function openingMatchesDisk(dir, film, payload, options) {
  const disk = sha256File(join(dir, 'film.json'));
  if (!payload.opening_film_sha256) return openingFilmHash(payload) === disk;
  return disk === filmBytesHash(film) &&
    filmBytesHash(filmAtApproval(dir, film, payload, options)) === payload.opening_film_sha256;
}

function revisionBinding(dir, opening, options) {
  const { payload } = opening;
  const prod = payload.production;
  const film = readFilm(dir);
  const migration = readLegacyMigration(dir, { required: !!prod.legacy_migrate });
  const original = { ...film, ...prod.egress };
  const filmHash = sha256File(join(dir, 'film.json'));
  requireOpening(!!migration === !!prod.legacy_migrate && filmHash === filmBytesHash(film) &&
    sha256Json(lockedDraft(original)) === sha256Json({style:prod.style, characters:prod.characters, egress:prod.egress}));
  const photos = film.egress_allowlist.filter(r => r.pattern === 'refs/photos/**');
  // 部分迁入旧片从未允许真人照片外传。保持零授权，不能补造授权或删除原有规则。
  const noPhotoGrant = migration && photos.length === 0 &&
    !prod.egress.egress_allowlist.some(r => r.pattern === 'refs/photos/**');
  requireOpening(noPhotoGrant || (photos.length === 1 && canonicalJson(photos[0].services) === '["mivo"]'));
  const base = openingFilmHash(payload);
  requireOpening(base && filmBytesHash(filmAtApproval(dir, original, payload, options)) === base);
  if (payload.scope_sha256) requireOpening(computeScope(dir, original).scope_sha256 === payload.scope_sha256);
  if (migration) {
    replayAdditions(dir, original, migration, prod);
    for (const name of ['shots', 'bible']) {
      const key = name + '_sha256';
      const last = migration.revisions?.findLast(rev => rev.updated_files?.[key]);
      if (last) requireOpening(sha256File(join(dir, name + '.json')) === last.updated_files[key]);
    }
  } else {
    // 新片没有迁入标记。原规则必须保持顺序、内容不变，新增项逐条过同一入口。
    let cursor = 0;
    let replay = original;
    for (const rule of film.egress_allowlist) {
      const next = original.egress_allowlist[cursor];
      if (next && canonicalJson(rule) === canonicalJson(next)) cursor++;
      else replay = insertEgressRule(dir, replay, rule, next?.pattern);
    }
    requireOpening(cursor === original.egress_allowlist.length && filmBytesHash(replay) === filmHash);
  }
  requireOpening(sha256Json(payload.files) === payload.manifest_sha256 &&
    verifyFilesMatchDisk(dir, payload.files, payload.pack_dir, item =>
      (item.path === 'film.json' && item.sha256 === base) ||
      (item.path === LEGACY_MIGRATION_MARKER && item.sha256 === prod.marker_sha256)).ok);
  return egressBinding(opening, film, filmHash, migration?.sha256);
}

function egressBinding({payload, approval_file}, film, filmHash, markerHash) {
  return { opening_file: approval_file, opening_payload_sha256: sha256Json(payload),
    from_egress_sha256: sha256Json(payload.production.egress), to_egress_sha256: sha256Json(egressRules(film)),
    film_sha256: filmHash, ...(markerHash ? {marker_sha256:markerHash} : {}) };
}

function requestBinding(dir, gate, options) {
  if (gate !== 'egress') return null;
  const {active} = openingHistory(dir, options);
  if (!active) return null;
  try { return revisionBinding(dir, active, options); }
  catch (err) { throw new VsError(EXIT_CODES.RULE_REJECTED, 'DRAFT_CHANGED', err.message); }
}

function latestEgress(dir, options) {
  const latest = listGateFilesInDir(join(dir, 'approvals'), 'egress').at(-1);
  requireOpening(latest);
  return verifyApprovalFile(dir, latest.path, { ...options, gate:'egress', checkCoveredFiles:false, scopeCoverage:false }).payload;
}

function checkSignedAddition(dir, opening, binding, signed, acceptRevision = null) {
  requireOpening(signed.decision === 'pass' && Date.parse(signed.signed_at) > Date.parse(opening.payload.signed_at) &&
    signed.egress_sha256 === binding.to_egress_sha256 && canonicalJson(signed.egress_revision) === canonicalJson(binding) &&
    signed.manifest_sha256 === sha256Json(signed.files) && verifyFilesMatchDisk(dir, signed.files, signed.pack_dir, acceptRevision).ok);
}

// 只检查签名、副本和磁盘，不从外传批准递归查找旧签批承接链。
function verifyAddition(dir, opening, options, signed = null) {
  try {
    const binding = revisionBinding(dir, opening, options);
    signed ??= latestEgress(dir, options);
    if (signed.egress_revision?.film_sha256 !== binding.film_sha256 && opening.payload.opening_film_sha256) {
      const previous = filmAtApproval(dir, readFilm(dir), opening.payload, options, signed.signed_at);
      binding.film_sha256 = filmBytesHash(previous);
    }
    checkSignedAddition(dir, opening, binding, signed);
    return binding;
  } catch { throw changedOpening(); }
}

function verifyMigrationShotChain(dir, migration) {
  for (const name of ['shots', 'bible']) {
    const key = name + '_sha256';
    const last = migration.revisions?.findLast(rev => rev.updated_files?.[key]);
    if (last) requireOpening(sha256File(join(dir, name + '.json')) === last.updated_files[key]);
  }
}

function verifyPostOpeningEgress(dir, opening, signed, options = {}, signedApprovalFile = null) {
  if (!hasShotFingerprints(signed) || !hasShotFingerprints(opening.payload)) {
    return verifyAddition(dir, opening, options, signed);
  }
  const cleanShot = normalizeShotId(options.shot);
  let allChangedShots = [];
  let openingCov;
  let signedCov;
  let filmHash;
  let migration;
  try {
    const { payload: openingPayload } = opening;
    const prod = openingPayload.production;
    const film = readFilm(dir);
    migration = readLegacyMigration(dir, { film, required: !!prod.legacy_migrate });
    const original = { ...film, ...prod.egress };
    filmHash = sha256File(join(dir, 'film.json'));
    requireOpening(!!migration === !!prod.legacy_migrate && filmHash === filmBytesHash(film) &&
      sha256Json(lockedDraft(original)) === sha256Json({ style: prod.style, characters: prod.characters, egress: prod.egress }));
    const photos = film.egress_allowlist.filter(r => r.pattern === 'refs/photos/**');
    const noPhotoGrant = migration && photos.length === 0 &&
      !prod.egress.egress_allowlist.some(r => r.pattern === 'refs/photos/**');
    requireOpening(noPhotoGrant || (photos.length === 1 && canonicalJson(photos[0].services) === '["mivo"]'));
    const base = openingFilmHash(openingPayload);
    requireOpening(base && filmBytesHash(filmAtApproval(dir, original, openingPayload, options)) === base);
    requireOpening(signed.decision === 'pass' && Date.parse(signed.signed_at) > Date.parse(openingPayload.signed_at) &&
      signed.egress_sha256 === sha256Json(egressRules(film)) &&
      signed.manifest_sha256 === sha256Json(signed.files) &&
      openingPayload.manifest_sha256 === sha256Json(openingPayload.files));
    if (signed.shot_fingerprints.film_scope_sha256) {
      const currentFilmScope = sha256Json({ aspect: film.aspect, budget: film.budget || {}, ...egressRules(film) });
      requireOpening(currentFilmScope === signed.shot_fingerprints.film_scope_sha256);
    }
    let expectedFilmSha = filmHash;
    if (signed.egress_revision?.film_sha256 !== filmHash && openingPayload.opening_film_sha256) {
      expectedFilmSha = filmBytesHash(filmAtApproval(dir, film, openingPayload, options, signed.signed_at));
    }
    const rev = signed.egress_revision;
    requireOpening(rev &&
      rev.opening_file === opening.approval_file &&
      rev.opening_payload_sha256 === sha256Json(openingPayload) &&
      rev.from_egress_sha256 === sha256Json(prod.egress) &&
      rev.to_egress_sha256 === sha256Json(egressRules(film)) &&
      rev.film_sha256 === expectedFilmSha);

    openingCov = checkShotCoverage(dir, openingPayload, { shot: cleanShot, film });
    signedCov = checkShotCoverage(dir, signed, { shot: cleanShot, film });
    requireOpening(!openingCov.film_wide && !signedCov.film_wide);

    if (migration) {
      requireOpening(typeof rev.marker_sha256 === 'string' && SHA256_HEX_RE.test(rev.marker_sha256));
      const afterEgress = revisionsAfterMarkerHash(dir, migration, rev.marker_sha256, ['shot-version']);
      const afterOpening = revisionsAfterMarkerHash(dir, migration, prod.marker_sha256, ['egress-allowlist', 'shot-version']);
      const egressRevs = afterOpening.additions.filter(r => r.type === 'egress-allowlist');
      requireOpening(filmBytesHash(replayEgressRules(dir, original, egressRevs)) === migration.film_sha256);
      verifyMigrationShotChain(dir, migration);
      const bumpedAfterOpening = new Set(afterOpening.additions.filter(r => r.type === 'shot-version').map(r => r.shot));
      const bumpedAfterEgress = new Set(afterEgress.additions.map(r => r.shot));
      requireOpening(openingCov.changed_shots.every(id => bumpedAfterOpening.has(id)));
      requireOpening(signedCov.changed_shots.every(id => bumpedAfterEgress.has(id)));
      allChangedShots = [...new Set([
        ...openingCov.changed_shots,
        ...signedCov.changed_shots,
        ...bumpedAfterOpening,
        ...bumpedAfterEgress,
      ])].sort(comparePosixPath);
    } else {
      requireOpening(!rev.marker_sha256);
      let cursor = 0;
      let replay = original;
      for (const rule of film.egress_allowlist) {
        const next = original.egress_allowlist[cursor];
        if (next && canonicalJson(rule) === canonicalJson(next)) cursor++;
        else replay = insertEgressRule(dir, replay, rule, next?.pattern);
      }
      requireOpening(cursor === original.egress_allowlist.length && filmBytesHash(replay) === filmHash);
      allChangedShots = [...new Set([...openingCov.changed_shots, ...signedCov.changed_shots])].sort(comparePosixPath);
    }

    const allowShotFile = allChangedShots.length > 0;
    requireOpening(verifyFilesMatchDisk(dir, openingPayload.files, openingPayload.pack_dir, item =>
      (item.path === 'film.json' && item.sha256 === base) ||
      (item.path === LEGACY_MIGRATION_MARKER && item.sha256 === prod.marker_sha256) ||
      (allowShotFile && item.path === 'shots.json')).ok);
    requireOpening(verifyFilesMatchDisk(dir, signed.files, signed.pack_dir, item =>
      allowShotFile && item.path === 'shots.json').ok);
  } catch (err) {
    if (err instanceof VsError && err.details?.requires_resign) throw err;
    throw changedOpening();
  }

  if (allChangedShots.length > 0) {
    if (!cleanShot || !openingCov.covered || !signedCov.covered || allChangedShots.includes(cleanShot)) {
      throw shotMismatchError('egress', signedApprovalFile, cleanShot, allChangedShots);
    }
  }
  return {
    film_sha256: filmHash,
    marker_sha256: migration?.sha256 ?? null,
    shots_sha256: existsSync(join(dir, 'shots.json')) ? sha256File(join(dir, 'shots.json')) : null,
    changed_shots: allChangedShots,
  };
}

function verifyOpeningMigrationDrift(dir, active, migration, options = {}) {
  const { payload } = active;
  const prod = payload.production;
  // 先判断迁入标记自开拍起是否只有外传增补；若是则沿用原路径（兼容旧格式无每镜指纹的批准）。
  let egressOnly = false;
  try {
    additionsSinceOpening(dir, migration, prod, 'egress-allowlist');
    egressOnly = true;
  } catch {
    egressOnly = false;
  }
  if (egressOnly) {
    return verifyAddition(dir, active, options);
  }
  if (!hasShotFingerprints(payload)) {
    throw changedOpening();
  }

  const cleanShot = normalizeShotId(options.shot);
  let allChangedShots = [];
  let shotCov;
  let film;
  let filmHash;
  let egressRevs = [];
  try {
    film = readFilm(dir);
    filmHash = sha256File(join(dir, 'film.json'));
    requireOpening(filmHash === filmBytesHash(film));
    const { additions } = revisionsAfterMarkerHash(dir, migration, prod.marker_sha256, ['egress-allowlist', 'shot-version']);
    const shotVersionRevs = additions.filter(r => r.type === 'shot-version');
    egressRevs = additions.filter(r => r.type === 'egress-allowlist');
    requireOpening(shotVersionRevs.length > 0 && shotVersionRevs.every(r => r.from_film_sha256 === r.to_film_sha256));
    verifyMigrationShotChain(dir, migration);
    shotCov = checkShotCoverage(dir, payload, { shot: cleanShot, film });
    requireOpening(!shotCov.film_wide);
    const bumpedShots = new Set(shotVersionRevs.map(r => r.shot));
    requireOpening(shotCov.changed_shots.every(id => bumpedShots.has(id)));
    allChangedShots = [...new Set([...shotCov.changed_shots, ...bumpedShots])].sort(comparePosixPath);
    if (egressRevs.length === 0) {
      requireOpening(migration.film_sha256 === prod.film_sha256 &&
        filmHash === prod.film_sha256 &&
        sha256Json(lockedDraft(film)) === sha256Json({ style: prod.style, characters: prod.characters, egress: prod.egress }));
    }
  } catch (err) {
    if (err instanceof VsError && err.details?.requires_resign) throw err;
    throw changedOpening();
  }

  if (egressRevs.length > 0) {
    const signed = latestEgress(dir, options);
    const egressRes = verifyPostOpeningEgress(dir, active, signed, options, null);
    if (Array.isArray(egressRes.changed_shots)) {
      allChangedShots = [...new Set([...allChangedShots, ...egressRes.changed_shots])].sort(comparePosixPath);
    }
  }

  if (!cleanShot || !shotCov.covered || allChangedShots.includes(cleanShot)) {
    throw shotMismatchError('g0', active.approval_file, cleanShot, allChangedShots);
  }
  return {
    film_sha256: migration.film_sha256,
    marker_sha256: migration.sha256,
    shots_sha256: sha256File(join(dir, 'shots.json')),
    changed_shots: allChangedShots,
  };
}

function legacyDualQcFromActive(dir, active, options) {
  if (!active?.payload?.production?.legacy_migrate) return false;
  let migration;
  try {
    migration = readLegacyMigration(dir, { required: true });
  } catch (err) {
    throw notApproved('FINGERPRINT_MISMATCH', `迁入标记校验失败：${err.message}`, { gate: 'g0' });
  }
  if (active.payload.production.marker_sha256 && migration.sha256 !== active.payload.production.marker_sha256) {
    verifyOpeningMigrationDrift(dir, active, migration, options);
  }
  return true;
}

export function hasLegacyDualQc(dir, options) {
  return legacyDualQcFromActive(dir, openingHistory(dir, options).active, options);
}

export function hasProduction(dir, options) {
  const active = openingHistory(dir, options).active;
  if (!active) return false;
  if (options?.preserveLegacyDualQc && legacyDualQcFromActive(dir, active, options)) {
    return false;
  }
  return true;
}

function productionGate(dir, film, gate, options) {
  const history = openingHistory(dir, options);
  const modern = history.modern ||
    (film.status === 'draft' && film.video?.approved_model === null && !listAllApprovalFiles(dir).length);
  if (modern && !['g0', 'g3'].includes(gate) && !(gate === 'egress' && history.active))
    throw new VsError(2, 'LEAD_DECISION', '只签开拍和成片，中间决定请用 scope --decision 记录');
  return modern;
}

export function leadDecision(dir, { decision, actor, basis, env, pubPath, configPath }) {
  const { active: start } = openingHistory(dir, { env, pubPath, configPath, strict: true });
  if (!start || !['scope', 'shotmodel', 'repair', 'image'].includes(decision) ||
      ![actor, basis].every(x => typeof x === 'string' && x.trim()))
    throw new VsError(2, 'INVALID_DECISION', '需要有效开拍批准、决定类型、主控和依据');
  const row = { decision, actor, basis, at: new Date().toISOString(), start: sha256Json(start.payload),
    scope_sha256: computeScope(dir).scope_sha256 };
  const { path, separator } = readDecisions(dir);
  appendFileSync(path, separator + JSON.stringify(row) + '\n', {
    flag: fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | fsConstants.O_NOFOLLOW,
  });
  return row;
}

function readDecisions(dir) {
  const path = join(dir, 'lead-decisions.jsonl');
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return { path, rows: [], separator: '' };
  if (!stat.isFile() || stat.nlink !== 1)
    throw new VsError(2, 'INVALID_DECISIONS', 'lead-decisions.jsonl 不能是链接或特殊文件');
  const raw = readFileSync(path, 'utf8');
  const rows = [];
  for (const [index, line] of raw.split('\n').entries()) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch {}
    if (typeof row?.decision !== 'string' || typeof row.actor !== 'string' || typeof row.basis !== 'string')
      throw new VsError(2, 'INVALID_DECISIONS', 'lead-decisions.jsonl 第 ' + (index + 1) + ' 行损坏');
    rows.push(row);
  }
  return { path, rows, separator: raw && !raw.endsWith('\n') ? '\n' : '' };
}

function coversScope(dir, start, scope) {
  const row = readDecisions(dir).rows.findLast(d => d.decision === 'scope');
  return row?.start === start && row.scope_sha256 === scope && row.actor?.trim() && row.basis?.trim() && Number.isFinite(Date.parse(row.at));
}

export function createGateRequest(
  filmDir,
  {
    gate,
    packDir = null,
    files = [],
    samples = [],
    animatic = null,
    budget = null,
    videoModel = null,
    shot = null,
    fallbackModels = null,
    note = '',
    env, configPath, pubPath,
  } = {},
) {
  const dir = resolve(filmDir);
  const cleanGate = assertValidGate(gate);
  const film = readFilm(dir);
  const codename = assertSafeCodename(film.codename);

  const binding = requestBinding(dir, cleanGate, {env, configPath, pubPath});
  const migration = readLegacyMigration(dir, { film });
  const isLegacyOpening = Boolean(migration) && cleanGate === 'g0';

  let animaticRel = null;
  const effectiveExtraFiles = [...files];
  if (isLegacyOpening) {
    effectiveExtraFiles.push('film.json', LEGACY_MIGRATION_MARKER);
  }
  if (animatic && String(animatic).trim()) {
    const absAnimatic = resolveFilmSubpath(dir, String(animatic).trim());
    animaticRel = toPosixRel(dir, absAnimatic);
    if (existsSync(absAnimatic) && lstatSync(absAnimatic).isFile()) {
      effectiveExtraFiles.push(animaticRel);
    }
  }

  const covered = collectCoveredFiles(dir, { packDir, files: effectiveExtraFiles });
  const normalizedBudget = normalizeBudgetSpec(budget, cleanGate);
  const modern = productionGate(dir, film, cleanGate, { env, configPath, pubPath });
  const opening = cleanGate === 'g0' && (modern || isLegacyOpening || !!videoModel);
  let requestedModel;
  if (isLegacyOpening) {
    const explicitFilmModel = extractFilmApprovedVideoModel(film);
    requestedModel = videoModel || explicitFilmModel;
    if (!requestedModel) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'MISSING_VIDEO_MODEL',
        '迁入片 g0 请求必须显式写明已批视频模型（--video-model 或 film.json.video.approved_model）',
      );
    }
  } else {
    requestedModel = videoModel || (opening ? film.video?.default_model || 'minimax-h3' : null);
  }
  const normalizedVideoModel = normalizeVideoModel(requestedModel);
  if (opening) fallbackModels ??= film.video?.fallback_models ?? [];
  const models = modelFields(dir, opening ? 'g1' : cleanGate, shot, normalizedVideoModel,
    cleanGate === 'g1' ? fallbackModels ?? film.video?.fallback_models ?? [] : fallbackModels, normalizedBudget);
  if (cleanGate === 'egress') {
    covered.files = covered.files.filter((f) => f.path !== 'film.json');
    covered.manifestSha256 = sha256Json(covered.files);
  }

  // 发给用户的卡必须带画面：没有图片或视频就不写请求。
  const media = collectRequestMedia(dir, covered.files);
  if (USER_GATES.includes(cleanGate) && media.length === 0) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'NO_MEDIA',
      `${cleanGate} 请求要发给用户拍板，必须带图片或视频（--file 或 --pack 里的 png/jpg/webp/gif/mp4/mov/webm）；用户看不到画面没法决定`,
      { gate: cleanGate, files: covered.files.map((f) => f.path) },
    );
  }
  let userCheck = null;
  if (USER_GATES.includes(cleanGate)) {
    userCheck = { needs_user: true, reasons: ['用户拍板关卡：发带画面的卡'] };
  } else if (cleanGate === 'g1') {
    const assessed = assessG1Request(dir, { budget: normalizedBudget, videoModel: normalizedVideoModel, fallbackModels: models.fallback_models });
    userCheck = { needs_user: assessed.needs_user, reasons: assessed.reasons, default_limits: assessed.limits };
  }

  // Finding 6: reject locking film.json in manifest when it already carries a conflicting video.approved_model.
  if (cleanGate !== 'shotmodel' && normalizedVideoModel && covered.files.some((f) => f.path === 'film.json')) {
    const existingFilmModel = extractFilmApprovedVideoModel(film);
    if (existingFilmModel && existingFilmModel !== normalizedVideoModel) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'FILM_MODEL_CONFLICT',
        `film.json 已列入签名清单且其 video.approved_model（${existingFilmModel}）与请求的 video_model（${normalizedVideoModel}）不一致，请先同步 film.json 或将 film.json 移出签名清单后再发起请求`,
        { film_model: existingFilmModel, requested_video_model: normalizedVideoModel },
      );
    }
  }

  let scopeSha = null;
  if (cleanGate !== 'shotmodel' && existsSync(join(dir, 'shots.json'))) {
    scopeSha = computeScope(dir).scope_sha256;
  }
  let shotFingerprints = null;
  if ((opening || (cleanGate === 'egress' && binding)) && existsSync(join(dir, 'shots.json'))) {
    shotFingerprints = computeShotFingerprints(dir, { film });
  }

  const cleanSamples = Array.isArray(samples)
    ? samples
        .map((s) => (typeof s === 'string' ? s.trim() : s))
        .filter((s) => (typeof s === 'string' ? Boolean(s) : Boolean(s && s.shot)))
    : [];

  const version = nextGateVersion(dir, cleanGate);
  const request = {
    schema: 1,
    gate: cleanGate,
    version,
    film_codename: codename,
    scope_sha256: scopeSha,
    ...(shotFingerprints ? { shot_fingerprints: shotFingerprints } : {}),
    ...models,
    ...(opening ? { production: lockedDraft(film, isLegacyOpening ? migration : null) } : {}),
    ...(binding ? { egress_revision: binding } : {}),
    ...(cleanGate === 'egress' ? { egress_sha256: sha256Json(egressRules(film)) } : {}),
    pack_dir: covered.packDirRel,
    files: covered.files,
    manifest_sha256: covered.manifestSha256,
    media,
    ...(userCheck
      ? {
          needs_user: userCheck.needs_user,
          needs_user_reasons: userCheck.reasons,
          ...(userCheck.default_limits ? { default_limits: userCheck.default_limits } : {}),
        }
      : {}),
    ...(normalizedBudget ? { budget: normalizedBudget } : {}),
    ...(normalizedVideoModel ? { video_model: normalizedVideoModel } : {}),
    ...(cleanSamples.length > 0 ? { samples: cleanSamples } : {}),
    ...(animaticRel ? { animatic: animaticRel } : {}),
    ...(note && String(note).trim() ? { note: String(note).trim() } : {}),
    created_at: new Date().toISOString(),
  };

  if (cleanGate === 'g0' && onlyCharacterRefs(dir,film,request,{env,configPath,pubPath})) {
    userCheck.needs_user = request.needs_user = false;
    userCheck.reasons = request.needs_user_reasons = [refReason];
  }
  const reqDir = join(dir, 'approvals', 'requests');
  mkdirSync(reqDir, { recursive: true });
  const reqPath = join(reqDir, `${cleanGate}-v${version}.json`);
  writeJsonFile(reqPath, request);

  return {
    ok: true,
    gate: cleanGate,
    version,
    request_file: toPosixRel(dir, reqPath),
    request_path: reqPath,
    request_sha256: sha256File(reqPath),
    manifest_sha256: covered.manifestSha256,
    scope_sha256: scopeSha,
    files_count: covered.files.length,
    media_count: media.length,
    ...(userCheck ? { needs_user: userCheck.needs_user, needs_user_reasons: userCheck.reasons } : {}),
    request,
  };
}

// 只在旧签批已验签、验副本且文件确实变化时调用。新开拍批准本身必须逐文件匹配。
function successionProof(dir, payload, options) {
  if (payload.production) return null;
  try {
    const migration = readLegacyMigration(dir);
    if (!migration?.revisions?.length) return null;
    const { active, previousOpening } = openingHistory(dir, { ...options, strict: true });
    if (!active?.payload.production.legacy_migrate ||
        !legacyDualQcFromActive(dir, active, options) ||
        !(Date.parse(active.payload.signed_at) > Date.parse(payload.signed_at))) return null;
    // 只有开拍后签的增补需要新开拍覆盖后续全部修订。旧签批仍可承接已核准的外传规则增补。
    if (payload.egress_revision && migration.revisions.some(rev =>
      Date.parse(rev.at) >= Date.parse(active.payload.signed_at))) return null;
    return { revisions: migration.revisions, opening: active.approval_file, active, previousOpening };
  } catch {
    // 无法证明承接时，调用方仍报告原覆盖文件错误。
    return null;
  }
}

function editSuccession(dir, proof, payload, item, actualSha, options) {
  if (!proof) return null;
  const later = approval => Date.parse(approval.payload.signed_at) > Date.parse(payload.signed_at);
  const covers = approval => approval.payload.files.some(file =>
    file.path === item.path && file.sha256.toLowerCase() === actualSha);
  try {
    // 当前开拍批准已由 successionProof 严格验过。首次开拍本身不能兼作重签。
    if (proof.previousOpening && later(proof.previousOpening) && covers(proof.active)) {
      return { path: item.path, opening: proof.previousOpening.approval_file, approval: proof.opening };
    }
    const final = verifyGate(dir, 'g3', options);
    if (later(final) && covers(final))
      return { path: item.path, opening: proof.opening, approval: final.approval_file };
  } catch {
    // 后签缺失或无效时保留旧签批原来的指纹错误。
  }
  return null;
}

const revisionFields = new Map([
  ['film.json', 'film_sha256'],
  ['bible.json', 'bible_sha256'],
  ['shots.json', 'shots_sha256'],
]);

function directorFilesMatch(files, filmSha) {
  if (files == null) return true;
  return typeof files === 'object' && !Array.isArray(files) &&
    Object.entries(files).every(([field, sha]) =>
      field === 'film_sha256' ? sha === filmSha : sha === null);
}

function traceRevisions(proof, item, actualSha, signedAt) {
  const key = revisionFields.get(item.path);
  if (!proof || !key) return null;
  let expected = item.sha256.toLowerCase();
  const revisions = [];
  const signed = Date.parse(signedAt);
  for (const [index, revision] of proof.revisions.entries()) {
    if (Date.parse(revision.at) <= signed) continue;
    let before = revision.previous_files?.[key];
    let after = revision.updated_files?.[key];
    if (['director-replace', 'egress-allowlist'].includes(revision.type)) {
      // 换导演及外传增补只写 film.json。即使本签批没覆盖夹带的文件，也不能使用这条修订。
      if (!directorFilesMatch(revision.previous_files, revision.from_film_sha256) ||
          !directorFilesMatch(revision.updated_files, revision.to_film_sha256)) return null;
      if (key !== 'film_sha256') continue;
      before = revision.from_film_sha256;
      after = revision.to_film_sha256;
    }
    // 旧格式的 null 也表示这一条没有写该文件，无需前指纹。
    if (after === null && before == null) continue;
    if (before !== expected || typeof after !== 'string' || !/^[a-f0-9]{64}$/.test(after)) return null;
    if (key === 'film_sha256' &&
        (before !== revision.from_film_sha256 || after !== revision.to_film_sha256)) return null;
    revisions.push(index + 1);
    expected = after;
  }
  return expected === actualSha && revisions.length
    ? { path: item.path, revisions, opening: proof.opening }
    : null;
}

function verifyFilesMatchDisk(filmDir, files, packDirRel, acceptRevision = null) {
  const dir = resolve(filmDir);
  if (!Array.isArray(files)) {
    return { ok: false, detail: '批准文件缺少 files 清单' };
  }
  for (const item of files) {
    if (!item || typeof item.path !== 'string' || typeof item.sha256 !== 'string') {
      return { ok: false, detail: '批准文件 files 条目格式无效' };
    }
    let abs;
    try {
      abs = resolveFilmSubpath(dir, item.path);
    } catch {
      return { ok: false, detail: `文件路径越界或非法：${item.path}` };
    }
    if (!existsSync(abs) || !lstatSync(abs).isFile()) {
      return { ok: false, detail: `签名覆盖的文件已缺失：${item.path}` };
    }
    const actualSha = sha256File(abs);
    if (actualSha !== item.sha256.toLowerCase() && !acceptRevision?.(item, actualSha)) {
      return { ok: false, detail: `签名覆盖的文件指纹不一致：${item.path}` };
    }
  }

  if (packDirRel) {
    let absPack;
    try {
      absPack = resolveFilmSubpath(dir, packDirRel);
    } catch {
      return { ok: false, detail: `预览包目录越界：${packDirRel}` };
    }
    if (!existsSync(absPack) || !lstatSync(absPack).isDirectory()) {
      return { ok: false, detail: `签名覆盖的预览包目录不存在：${packDirRel}` };
    }
    let currentPackFiles;
    try {
      currentPackFiles = walkPackFiles(dir, absPack);
    } catch (err) {
      return { ok: false, detail: err.message };
    }
    const prefix = `${packDirRel.replace(/\/+$/, '')}/`;
    const recordedPackFiles = files
      .filter((f) => f.path.startsWith(prefix))
      .map((f) => ({ path: f.path, sha256: f.sha256.toLowerCase() }))
      .sort((a, b) => comparePosixPath(a.path, b.path));
    if (sha256Json(currentPackFiles) !== sha256Json(recordedPackFiles)) {
      return { ok: false, detail: `当前预览包（${packDirRel}）文件清单与签名覆盖不一致` };
    }
  }
  return { ok: true };
}

function inferFilmDirFromRequest(absRequestPath) {
  const parent = dirname(absRequestPath);
  const grandParent = dirname(parent);
  const greatGrand = dirname(grandParent);
  if (existsSync(join(greatGrand, 'film.json'))) {
    return greatGrand;
  }
  if (existsSync(join(grandParent, 'film.json'))) {
    return grandParent;
  }
  throw new VsError(
    EXIT_CODES.ERROR,
    'MISSING_FILM',
    `无法从请求路径推断片子目录，请显式传入 --film：${absRequestPath}`,
  );
}

export function signGateRequest(
  {
    requestPath,
    filmDir = null,
    decision,
    words,
    archive,
    budget = null,
    videoModel = null,
  } = {},
  { env = process.env, configPath, pubPath } = {},
) {
  // Always verify signing key availability first (SC2: exit 3 NO_SIGNING_KEY).
  const { privateKey, keyFingerprint } = loadSigningPrivateKey({ env, configPath });

  if (!requestPath || !String(requestPath).trim()) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_REQUEST', 'gate sign 需要提供 --request <请求文件>');
  }
  const cleanDecision = String(decision ?? '').trim().toLowerCase();
  if (!VALID_DECISIONS.includes(cleanDecision)) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'INVALID_DECISION',
      `--decision 必须是 pass 或 change，收到：${String(decision)}`,
    );
  }
  const cleanWords = String(words ?? '').trim();
  if (!cleanWords) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'MISSING_WORDS', 'gate sign 需要提供非空的用户原话 --words');
  }

  const absReq = resolve(String(requestPath).trim());
  const request = readJsonFile(absReq, '关卡请求文件');
  const cleanGate = assertValidGate(request.gate);
  if (archive !== undefined && (cleanGate !== 'g3' || !['cloud', 'local'].includes(archive))) {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_ARCHIVE', '只有关卡 3 可指定 --archive cloud 或 --archive local');
  }
  const dir = filmDir ? resolve(filmDir) : inferFilmDirFromRequest(absReq);
  const film = readFilm(dir);
  const codename = assertSafeCodename(film.codename);

  if (request.film_codename && request.film_codename !== codename) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'FILM_MISMATCH',
      `请求文件的片子代号（${request.film_codename}）与目标片子（${codename}）不一致`,
    );
  }

  // Ensure approvals replica directory is configured and safe before writing anything.
  const replicaRoot = resolveVideoApprovalsDir({ env, configPath });
  const filmApprovalsDir = join(dir, 'approvals');
  const replicaFilmDir = join(replicaRoot, codename);
  const filmJsonPath = join(dir, 'film.json');

  // Finding 3: reject symlink (including dangling) or hardlink on film.json and approval directories before any write.
  assertSafeExistingRegularFile(filmJsonPath, 'film.json');
  assertNoSymlinkDir(filmApprovalsDir, '片子 approvals 目录');
  assertNoSymlinkDir(replicaRoot, '批准副本根目录');
  assertNoSymlinkDir(replicaFilmDir, '批准副本片子目录');

  // Verify request files haven't drifted since gate request.
  const requestFiles = Array.isArray(request.files) ? request.files : [];
  if (cleanGate === 'egress' && request.egress_sha256 !== sha256Json(egressRules(film))) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'STALE_REQUEST', '外传规则已变或请求缺少外传指纹，请重新申请');
  }
  if (request.shot_fingerprints !== undefined) {
    if (!hasShotFingerprints(request)) {
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'STALE_REQUEST', '请求的每镜契约指纹格式无效，请重新申请');
    }
    const currentShotFp = computeShotFingerprints(dir, { film });
    if (!currentShotFp || canonicalJson(request.shot_fingerprints) !== canonicalJson(currentShotFp)) {
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'STALE_REQUEST', 'shots.json 每镜契约指纹已变化，请重新申请');
    }
  }
  const freshness = verifyFilesMatchDisk(dir, requestFiles, request.pack_dir || null);
  if (!freshness.ok) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'STALE_REQUEST',
      `请求文件已过期：${freshness.detail}`,
      { request_file: toPosixRel(dir, absReq) },
    );
  }

  // Recompute media from verified covered files for user gates: reject empty/tampered media.
  if (USER_GATES.includes(cleanGate)) {
    const recomputedMedia = collectRequestMedia(dir, requestFiles);
    if (recomputedMedia.length === 0) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'NO_MEDIA',
        `${cleanGate} 签名失败：请求覆盖的文件里没有真实图片或视频（不能签不带画面的用户卡）`,
        { gate: cleanGate, request_file: toPosixRel(dir, absReq) },
      );
    }
    const normalizeMediaList = (list) => {
      if (!Array.isArray(list)) return null;
      const out = [];
      for (const m of list) {
        if (!m || typeof m.path !== 'string' || typeof m.sha256 !== 'string' || typeof m.kind !== 'string') {
          return null;
        }
        out.push({ path: m.path, sha256: m.sha256.toLowerCase(), kind: m.kind });
      }
      out.sort((a, b) => comparePosixPath(a.path, b.path));
      return out;
    };
    const declaredMedia = normalizeMediaList(request.media);
    const actualMedia = normalizeMediaList(recomputedMedia);
    if (!declaredMedia || sha256Json(declaredMedia) !== sha256Json(actualMedia)) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'MEDIA_MISMATCH',
        `${cleanGate} 签名失败：请求里的 media 清单与实际覆盖文件不一致，请重新运行 gate request`,
        { gate: cleanGate, request_file: toPosixRel(dir, absReq) },
      );
    }
  }

  const baseBudget = request.budget && typeof request.budget === 'object' ? request.budget : null;
  const combinedBudgetInput = budget
    ? { ...(baseBudget || {}), ...budget }
    : baseBudget;
  const mergedBudget = normalizeBudgetSpec(combinedBudgetInput, cleanGate);
  const mergedVideoModel = normalizeVideoModel(videoModel) ?? normalizeVideoModel(request.video_model);

  if (cleanGate === 'shotmodel' && mergedVideoModel !== request.video_model) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'INVALID_SHOT_MODEL', '单镜头签名必须与请求的模型一致');
  }
  const binding = requestBinding(dir, cleanGate, {env, configPath, pubPath});
  const migration = readLegacyMigration(dir, { film });
  const isLegacyOpening = Boolean(migration) && cleanGate === 'g0';
  const modern = productionGate(dir, film, cleanGate, { env, configPath, pubPath });
  if (cleanGate === 'egress' && (canonicalJson(binding) !== canonicalJson(request.egress_revision ?? null) ||
      (binding && (mergedVideoModel || request.scope_sha256 !== computeScope(dir).scope_sha256)))) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'STALE_REQUEST', '开拍批准或外传申请范围已变');
  }
  const expectedDraft = lockedDraft(film, request.production?.legacy_migrate || isLegacyOpening ? migration : null);
  if (((modern || isLegacyOpening) && cleanGate === 'g0' && !request.production) ||
      (isLegacyOpening && (!request.production?.legacy_migrate ||
        !requestFiles.some((f) => f.path === 'film.json') ||
        !requestFiles.some((f) => f.path === LEGACY_MIGRATION_MARKER) ||
        !requestFiles.some((f) => f.path !== 'film.json' && f.path !== LEGACY_MIGRATION_MARKER))) ||
      (request.production && (cleanGate !== 'g0' || !mergedVideoModel || mergedVideoModel !== request.video_model ||
        sha256Json(request.production) !== sha256Json(expectedDraft))))
    throw new VsError(2, 'DRAFT_CHANGED', '开拍定稿已变动，请重新确认');
  const models = modelFields(dir, request.production ? 'g1' : cleanGate, request.shot, mergedVideoModel,
    request.fallback_models ?? (cleanGate === 'g1' ? [] : null), mergedBudget);

  // Finding 6: reject signing a pass approval that locks film.json with a conflicting video.approved_model.
  if (
    cleanDecision === 'pass' &&
    cleanGate !== 'shotmodel' && mergedVideoModel &&
    requestFiles.some((f) => f.path === 'film.json')
  ) {
    const existingFilmModel = extractFilmApprovedVideoModel(film);
    if (existingFilmModel && existingFilmModel !== mergedVideoModel) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'FILM_MODEL_CONFLICT',
        `film.json 已列入签名清单且其 video.approved_model（${existingFilmModel}）与本次签批的 video_model（${mergedVideoModel}）不一致，签出后将无法下单；请先同步 film.json 或将其移出签名清单后再重新请求与签名`,
        { film_model: existingFilmModel, video_model: mergedVideoModel },
      );
    }
  }

  // Finding 3: never trust request.version to overwrite or downgrade an existing replica/film record.
  const replicaGateFiles = listGateFilesInDir(replicaFilmDir, cleanGate, { includeLoose: true });
  const filmGateFiles = listGateFilesInDir(filmApprovalsDir, cleanGate, { includeLoose: true });
  const maxReplicaVer = replicaGateFiles.reduce((m, item) => (item.version > m ? item.version : m), 0);
  const maxFilmVer = filmGateFiles.reduce((m, item) => (item.version > m ? item.version : m), 0);
  const minAllowedVer = Math.max(maxReplicaVer, maxFilmVer) + 1;

  let version;
  if (request.version !== undefined && request.version !== null) {
    if (typeof request.version !== 'number' || !Number.isSafeInteger(request.version) || request.version <= 0) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'INVALID_VERSION',
        `请求文件的 version 必须是正整数，收到：${String(request.version)}`,
      );
    }
    version = request.version;
  } else {
    version = minAllowedVer;
  }

  const filename = `${cleanGate}-v${version}.json`;
  const filmApprovalPath = join(filmApprovalsDir, filename);
  const replicaApprovalPath = join(replicaFilmDir, filename);

  // Check target paths FIRST so symlinks (including dangling) and hardlinks produce explicit link errors,
  // and existing replica/film files are never overwritten.
  assertSafeNewFileTarget(filmApprovalPath, '片子批准文件');
  assertSafeNewFileTarget(replicaApprovalPath, '批准副本文件');

  if (version < minAllowedVer) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'APPROVAL_VERSION_EXISTS',
      `拒绝签发 ${cleanGate}-v${version}：副本或片子目录已存在同版本或更高版本记录（当前最高 v${minAllowedVer - 1}），不得覆盖或回退版本号`,
      { gate: cleanGate, requested_version: version, min_allowed_version: minAllowedVer },
    );
  }

  const payload = {
    gate: cleanGate,
    version,
    film_codename: codename,
    request_file: toPosixRel(dir, absReq),
    request_sha256: sha256File(absReq),
    decision: cleanDecision,
    ...(cleanGate === 'g3' ? { archive: archive ?? 'cloud' } : {}),
    words: cleanWords,
    scope_sha256: cleanGate === 'shotmodel' ? null : request.scope_sha256 ?? null,
    ...(request.shot_fingerprints ? { shot_fingerprints: request.shot_fingerprints } : {}),
    ...models,
    ...(request.production ? { production: request.production } : {}),
    ...(binding ? { egress_revision: binding } : {}),
    ...(cleanGate === 'egress' ? { egress_sha256: request.egress_sha256 } : {}),
    pack_dir: request.pack_dir ?? null,
    files: requestFiles,
    manifest_sha256: request.manifest_sha256 ?? sha256Json(requestFiles),
    ...(mergedBudget ? { budget: mergedBudget } : {}),
    ...(mergedVideoModel ? { video_model: mergedVideoModel } : {}),
    signed_at: new Date().toISOString(),
  };

  const updateModel = !migration && cleanDecision === 'pass' && cleanGate !== 'shotmodel' &&
    mergedVideoModel && !requestFiles.some(f => f.path === 'film.json');
  const updatedFilm = updateModel ? {
    ...film,
    video: film.video && typeof film.video === 'object'
      ? { ...film.video, approved_model: mergedVideoModel }
      : { approved_model: mergedVideoModel, default_model: 'minimax-h3', fallback_model: 'seedance-2.5' },
  } : null;
  if (request.production && !migration && cleanDecision === 'pass') {
    payload.region_materials = regionMaterials(dir);
  }
  if (request.production && updatedFilm) payload.opening_film_sha256 = filmBytesHash(updatedFilm);
  const payloadSha = sha256Json(payload);
  const signatureBytes = cryptoSign(null, signingInput(payload), privateKey);

  const doc = {
    schema: 1,
    payload,
    payload_sha256: payloadSha,
    signature: {
      algorithm: 'ed25519',
      key_fingerprint: keyFingerprint,
      value: signatureBytes.toString('base64'),
    },
  };

  const serialized = serializeApprovalDoc(doc);
  if (serialized.includes('PRIVATE KEY')) {
    throw new VsError(EXIT_CODES.ERROR, 'INTERNAL_ERROR', '签名输出安全自检失败');
  }

  mkdirSync(filmApprovalsDir, { recursive: true });
  mkdirSync(replicaFilmDir, { recursive: true });
  assertNoSymlinkDir(filmApprovalsDir, '片子 approvals 目录');
  assertNoSymlinkDir(replicaFilmDir, '批准副本片子目录');

  writeNewFileExclusive(filmApprovalPath, serialized);
  writeNewFileExclusive(replicaApprovalPath, serialized);

  // If signing passes with an explicit video_model and film.json itself is not locked in payload.files,
  // persist film.json.video.approved_model so film.json reflects the signed decision.
  let filmModelUpdated = false;
  if (updatedFilm) {
    writeExistingFileNoFollow(filmJsonPath, `${JSON.stringify(updatedFilm, null, 2)}\n`);
    filmModelUpdated = true;
  }

  return {
    ok: true,
    gate: cleanGate,
    version,
    decision: cleanDecision,
    approval_file: toPosixRel(dir, filmApprovalPath),
    approval_path: filmApprovalPath,
    replica_path: replicaApprovalPath,
    payload_sha256: payloadSha,
    manifest_sha256: payload.manifest_sha256,
    key_fingerprint: keyFingerprint,
    film_model_updated: filmModelUpdated,
  };
}

function notApproved(reason, message, extra = {}) {
  return new VsError(
    EXIT_CODES.CHECK_FAILED,
    'NOT_APPROVED',
    `未通过批准校验（${reason}）：${message}`,
    { reason, ...extra },
  );
}

export function verifyApprovalFile(
  filmDir,
  approvalPath,
  {
    gate = null,
    env = process.env,
    configPath,
    pubPath,
    checkScope = false,
    allowOlderVersion = false,
    allowNonPass = false,
    checkCoveredFiles = true,
    // 只给 findScopeCoverage 内部用：逐份验各关卡批准时不再做范围核对（含 scope 关卡），
    // 否则验 scope 关卡 → 范围核对 → 再验 scope 关卡，无限递归。范围由 findScopeCoverage 自己比。
    scopeCoverage = true,
    shot = null,
  } = {},
) {
  const dir = resolve(filmDir);
  const expectedGate = gate ? assertValidGate(gate) : null;

  // 1. Public key must exist and be a valid Ed25519 key.
  const { publicKey, keyFingerprint } = loadVerificationPublicKey({ env, pubPath });

  const film = readFilm(dir);
  const codename = assertSafeCodename(film.codename);
  const filmApprovalsDir = join(dir, 'approvals');
  const absApproval = resolve(approvalPath);
  const relApproval = toPosixRel(dir, absApproval);

  // 2. Approval directory and file must be a direct non-symlink, non-hardlink child of <filmDir>/approvals/
  //    with a strict canonical filename <gate>-v<version>.json (Findings 2 & 5).
  const approvalsDirStat = safeLstat(filmApprovalsDir);
  if (!approvalsDirStat) {
    throw notApproved('APPROVAL_FILE_MISSING', `找不到片子 approvals 目录：${relApproval}`, {
      gate: expectedGate,
      approval_file: relApproval,
    });
  }
  if (approvalsDirStat.isSymbolicLink() || !approvalsDirStat.isDirectory()) {
    throw notApproved('REPLICA_MISMATCH', '片子 approvals 目录不允许为符号链接或非目录', {
      gate: expectedGate,
      approval_file: relApproval,
    });
  }
  const approvalStat = safeLstat(absApproval);
  if (!approvalStat) {
    throw notApproved('APPROVAL_FILE_MISSING', `找不到批准文件：${relApproval}`, {
      gate: expectedGate,
      approval_file: relApproval,
    });
  }
  if (approvalStat.isSymbolicLink() || !approvalStat.isFile()) {
    throw notApproved('REPLICA_MISMATCH', `批准文件不允许为符号链接或非普通文件：${relApproval}`, {
      gate: expectedGate,
      approval_file: relApproval,
    });
  }
  if (approvalStat.nlink > 1) {
    throw notApproved('REPLICA_MISMATCH', `批准文件不允许为硬链接（nlink=${approvalStat.nlink}）：${relApproval}`, {
      gate: expectedGate,
      approval_file: relApproval,
    });
  }
  const approvalsDirReal = realpathSync(filmApprovalsDir);
  const approvalReal = realpathSync(absApproval);
  if (dirname(absApproval) !== resolve(filmApprovalsDir) || dirname(approvalReal) !== approvalsDirReal) {
    throw notApproved(
      'REPLICA_MISMATCH',
      `批准文件必须直接位于片子 approvals/ 顶层目录，禁止子目录或外部路径：${relApproval}`,
      { gate: expectedGate, approval_file: relApproval },
    );
  }
  const filename = basename(absApproval);
  const filenameMatch = STRICT_APPROVAL_FILENAME_RE.exec(filename);
  if (!filenameMatch || !VALID_GATES.includes(filenameMatch[1])) {
    throw notApproved(
      'APPROVAL_MISMATCH',
      `批准文件名不符合 <gate>-v<version>.json 规范：${filename}`,
      { gate: expectedGate, approval_file: relApproval },
    );
  }

  // 3. Read raw bytes and parse JSON (syntax corruption => APPROVAL_TAMPERED).
  const rawBytes = readFileSync(absApproval);
  let doc;
  try {
    doc = JSON.parse(rawBytes.toString('utf8'));
  } catch {
    throw notApproved('APPROVAL_TAMPERED', `批准文件已被改动，JSON 解析失败：${relApproval}`, {
      gate: expectedGate,
      approval_file: relApproval,
    });
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw notApproved('APPROVAL_TAMPERED', `批准文件结构无效：${relApproval}`, {
      gate: expectedGate,
      approval_file: relApproval,
    });
  }

  // 4. Signature field must be present.
  const sigObj = doc.signature;
  if (!sigObj || typeof sigObj !== 'object' || typeof sigObj.value !== 'string' || !sigObj.value.trim()) {
    throw notApproved('MISSING_SIGNATURE', `批准文件缺少 BUILD 签名：${relApproval}`, {
      gate: expectedGate,
      approval_file: relApproval,
    });
  }

  // 5. Schema, payload, and payload_sha256 integrity (catches 1-byte modification inside payload or schema).
  if (doc.schema !== 1) {
    throw notApproved('APPROVAL_TAMPERED', `批准文件 schema 异常或被改动：${relApproval}`, {
      gate: expectedGate,
      approval_file: relApproval,
    });
  }
  if (!doc.payload || typeof doc.payload !== 'object' || Array.isArray(doc.payload)) {
    throw notApproved('APPROVAL_TAMPERED', `批准文件缺少 payload：${relApproval}`, {
      gate: expectedGate,
      approval_file: relApproval,
    });
  }
  const actualPayloadSha = sha256Json(doc.payload);
  if (typeof doc.payload_sha256 !== 'string' || doc.payload_sha256 !== actualPayloadSha) {
    throw notApproved('APPROVAL_TAMPERED', `批准文件内容被改动（payload_sha256 不一致）：${relApproval}`, {
      gate: expectedGate,
      approval_file: relApproval,
    });
  }

  // 6. Verify Ed25519 signature over canonical payload.
  if (sigObj.algorithm !== 'ed25519') {
    throw notApproved('INVALID_SIGNATURE', `不支持的签名算法：${String(sigObj.algorithm)}`, {
      gate: expectedGate,
      approval_file: relApproval,
    });
  }
  if (typeof sigObj.key_fingerprint !== 'string' || sigObj.key_fingerprint !== keyFingerprint) {
    throw notApproved('INVALID_SIGNATURE', '签名公钥指纹缺失或与 config/approval.pub 不一致', {
      gate: expectedGate,
      approval_file: relApproval,
    });
  }
  const sigValue = sigObj.value.trim();
  if (!/^[A-Za-z0-9+/]+=*$/.test(sigValue)) {
    throw notApproved('INVALID_SIGNATURE', '签名编码格式无效', {
      gate: expectedGate,
      approval_file: relApproval,
    });
  }
  const sigBuf = Buffer.from(sigValue, 'base64');
  let sigValid = false;
  try {
    sigValid = cryptoVerify(null, signingInput(doc.payload), publicKey, sigBuf);
  } catch {
    sigValid = false;
  }
  if (!sigValid) {
    throw notApproved('INVALID_SIGNATURE', `Ed25519 签名验证失败：${relApproval}`, {
      gate: expectedGate,
      approval_file: relApproval,
    });
  }

  // 7. Exact serialized byte integrity (catches 1-byte tamper in formatting or extra unsigned fields).
  const canonicalBytes = Buffer.from(serializeApprovalDoc(doc), 'utf8');
  if (Buffer.compare(rawBytes, canonicalBytes) !== 0) {
    throw notApproved('APPROVAL_TAMPERED', `批准文件存在未签名的字节改动：${relApproval}`, {
      gate: expectedGate,
      approval_file: relApproval,
    });
  }

  // 8. Check decision, gate, version, filename match, and film codename.
  const payload = doc.payload;
  const payloadGate = String(payload.gate || '').trim().toLowerCase();
  const effectiveGate = expectedGate || payloadGate;
  if (!VALID_GATES.includes(payloadGate)) {
    throw notApproved(
      'APPROVAL_MISMATCH',
      `批准文件关卡无效：${String(payload.gate)}`,
      { gate: expectedGate, approval_file: relApproval },
    );
  }
  if (expectedGate && payloadGate !== expectedGate) {
    throw notApproved(
      'APPROVAL_MISMATCH',
      `批准文件关卡（${payload.gate}）与期望关卡（${expectedGate}）不一致`,
      { gate: expectedGate, approval_file: relApproval },
    );
  }
  if (typeof payload.version !== 'number' || !Number.isSafeInteger(payload.version) || payload.version <= 0) {
    throw notApproved(
      'APPROVAL_MISMATCH',
      `批准文件版本号无效：${String(payload.version)}`,
      { gate: effectiveGate, approval_file: relApproval },
    );
  }
  const expectedFilename = `${effectiveGate}-v${payload.version}.json`;
  if (filename !== expectedFilename) {
    throw notApproved(
      'APPROVAL_MISMATCH',
      `批准文件名（${filename}）与内容声明的 ${expectedFilename} 不一致`,
      { gate: effectiveGate, approval_file: relApproval, expected_filename: expectedFilename },
    );
  }
  if (payload.film_codename !== codename) {
    throw notApproved(
      'APPROVAL_MISMATCH',
      `批准文件片子代号（${payload.film_codename}）与当前片子（${codename}）不一致`,
      { gate: effectiveGate, approval_file: relApproval },
    );
  }
  if (!allowNonPass && payload.decision !== 'pass') {
    throw notApproved(
      'DECISION_NOT_PASS',
      `批准决定为 ${String(payload.decision)}，未放行`,
      { gate: effectiveGate, approval_file: relApproval, decision: payload.decision },
    );
  }

  // 9. Replica check: film's approval file must be byte-identical to an independent
  //    non-symlink replica in <video_approvals>/<codename>/<filename>, with no rollback to older versions
  //    (applies to ALL gates including budget unless allowOlderVersion is explicitly requested for historical reconciliation).
  let replicaRoot;
  try {
    replicaRoot = resolveVideoApprovalsDir({ env, configPath });
  } catch {
    throw notApproved(
      'REPLICA_MISMATCH',
      '未配置批准副本目录 paths.video_approvals，无法核对批准副本',
      { gate: effectiveGate, approval_file: relApproval },
    );
  }
  const replicaRootStat = safeLstat(replicaRoot);
  if (!replicaRootStat || replicaRootStat.isSymbolicLink() || !replicaRootStat.isDirectory()) {
    throw notApproved(
      'REPLICA_MISMATCH',
      '批准副本根目录不存在或为符号链接，无法核对批准副本',
      { gate: effectiveGate, approval_file: relApproval },
    );
  }
  const replicaFilmDir = join(replicaRoot, codename);
  const replicaFilmStat = safeLstat(replicaFilmDir);
  if (!replicaFilmStat || replicaFilmStat.isSymbolicLink() || !replicaFilmStat.isDirectory()) {
    throw notApproved(
      'REPLICA_MISMATCH',
      `批准副本目录缺少片子目录或为符号链接：${codename}/`,
      { gate: effectiveGate, approval_file: relApproval },
    );
  }
  const replicaPath = join(replicaFilmDir, filename);
  const replicaStat = safeLstat(replicaPath);
  if (!replicaStat) {
    throw notApproved(
      'REPLICA_MISMATCH',
      `批准副本目录缺少对应副本：${codename}/${filename}`,
      { gate: effectiveGate, approval_file: relApproval, replica_file: `${codename}/${filename}` },
    );
  }
  if (replicaStat.isSymbolicLink() || !replicaStat.isFile()) {
    throw notApproved(
      'REPLICA_MISMATCH',
      `批准副本不允许为符号链接或非普通文件：${codename}/${filename}`,
      { gate: effectiveGate, approval_file: relApproval, replica_file: `${codename}/${filename}` },
    );
  }
  const replicaReal = realpathSync(replicaPath);
  if (
    approvalReal === replicaReal ||
    (approvalStat.dev === replicaStat.dev && approvalStat.ino === replicaStat.ino && approvalStat.ino !== 0)
  ) {
    throw notApproved(
      'REPLICA_MISMATCH',
      `片子批准文件与批准副本指向同一底层文件，违反副本独立性：${codename}/${filename}`,
      { gate: effectiveGate, approval_file: relApproval, replica_file: `${codename}/${filename}` },
    );
  }
  const replicaBytes = readFileSync(replicaPath);
  if (Buffer.compare(rawBytes, replicaBytes) !== 0) {
    throw notApproved(
      'REPLICA_MISMATCH',
      `片子批准文件与批准副本目录 ${codename}/${filename} 字节不一致`,
      { gate: effectiveGate, approval_file: relApproval, replica_file: `${codename}/${filename}` },
    );
  }
  if (!allowOlderVersion) {
    const replicaGateFiles = listGateFilesInDir(replicaFilmDir, effectiveGate, { includeLoose: true });
    const currentVersion = payload.version;
    const higherReplica = replicaGateFiles.find((item) => item.version > currentVersion);
    if (higherReplica) {
      throw notApproved(
        'REPLICA_MISMATCH',
        `批准副本目录存在更新版本的关卡记录（${codename}/${higherReplica.name}），禁止回滚到 v${currentVersion}`,
        {
          gate: effectiveGate,
          approval_file: relApproval,
          replica_file: `${codename}/${higherReplica.name}`,
          latest_replica_version: higherReplica.version,
        },
      );
    }
  }

  // 签名和副本已核实。即使范围或文件变化，终验仍按签下的方式独立核对归档。
  const localArchive = effectiveGate === 'g3' && payload.archive === 'local'
    ? { archive: 'local', version: payload.version }
    : {};

  // 10. Covered file fingerprints and preview pack check.
  const cleanShot = normalizeShotId(shot);
  const succession = [];
  let changedShots = null;
  if (checkCoveredFiles) {
    if (payload.manifest_sha256 && sha256Json(Array.isArray(payload.files) ? payload.files : []) !== payload.manifest_sha256) {
      throw notApproved('FINGERPRINT_MISMATCH', '批准文件 manifest_sha256 与 files 列表不匹配', {
        ...localArchive,
        gate: effectiveGate,
        approval_file: relApproval,
      });
    }
    let carried = null;
    let supersededEgressByNewerOpening = false;
    if (payload.production) {
      let expectedMigration = null;
      if (payload.production.legacy_migrate) {
        if (
          !Array.isArray(payload.files) ||
          !payload.files.some((f) => f?.path === 'film.json') ||
          !payload.files.some((f) => f?.path === LEGACY_MIGRATION_MARKER)
        ) {
          throw notApproved('FINGERPRINT_MISMATCH', '迁入片开拍批准未覆盖 film.json 或迁入标记指纹', { gate: effectiveGate });
        }
        try {
          expectedMigration = readLegacyMigration(dir, { film, required: true });
        } catch (err) {
          throw notApproved('FINGERPRINT_MISMATCH', `迁入标记校验失败：${err.message}`, { gate: effectiveGate });
        }
      }
      if (sha256Json(payload.production) !== sha256Json(lockedDraft(film, expectedMigration))) {
        const { active } = openingHistory(dir, { env, configPath, pubPath });
        requireOpening(active?.payload_sha256 === doc.payload_sha256);
        if (expectedMigration) {
          carried = verifyOpeningMigrationDrift(dir, active, expectedMigration, { env, configPath, pubPath, shot: cleanShot });
        } else if (hasShotFingerprints(payload)) {
          const signed = latestEgress(dir, { env, configPath, pubPath });
          carried = hasShotFingerprints(signed)
            ? verifyPostOpeningEgress(dir, active, signed, { env, configPath, pubPath, shot: cleanShot })
            : verifyAddition(dir, active, { env, configPath, pubPath });
        } else {
          carried = verifyAddition(dir, active, { env, configPath, pubPath });
        }
        if (Array.isArray(carried?.changed_shots)) changedShots = carried.changed_shots;
      } else if (payload.opening_film_sha256) {
        requireOpening(openingMatchesDisk(dir, film, payload, { env, configPath, pubPath }));
      }
    }
    if (effectiveGate === 'egress' && payload.egress_revision) {
      const { active } = openingHistory(dir, { env, configPath, pubPath });
      requireOpening(active);
      if (active.payload_sha256 === payload.egress_revision.opening_payload_sha256) {
        carried = verifyPostOpeningEgress(dir, active, payload, { env, configPath, pubPath, shot: cleanShot }, relApproval);
        if (Array.isArray(carried?.changed_shots)) changedShots = carried.changed_shots;
      } else {
        supersededEgressByNewerOpening = true;
        let activeStrict;
        try {
          activeStrict = verifyApprovalFile(dir, join(dir, active.approval_file), {
            gate: 'g0',
            env,
            configPath,
            pubPath,
            allowOlderVersion: true,
            shot: cleanShot,
          });
        } catch (err) {
          if (err instanceof VsError && err.details?.requires_resign) throw err;
          throw changedOpening();
        }
        requireOpening(Date.parse(activeStrict.payload.signed_at) > Date.parse(payload.signed_at));
        if (Array.isArray(activeStrict.changed_shots)) changedShots = activeStrict.changed_shots;
      }
    }
    if (effectiveGate === 'egress' && payload.egress_sha256 === undefined) {
      const { active } = openingHistory(dir, { env, configPath, pubPath });
      if (active) requireOpening(sha256Json(active.payload.production.egress) === sha256Json(egressRules(film)));
    }
    if (effectiveGate === 'egress' && payload.egress_sha256 !== undefined &&
        payload.egress_sha256 !== sha256Json(egressRules(readFilm(dir)))) {
      throw notApproved('FINGERPRINT_MISMATCH', '外传规则已变化，请重新批准', { gate: effectiveGate });
    }
    let proof;
    const filesCheck = verifyFilesMatchDisk(dir, payload.files || [], payload.pack_dir || null, (item, actualSha) => {
      if (carried && ((item.path === 'film.json' && actualSha === carried.film_sha256) ||
          (item.path === LEGACY_MIGRATION_MARKER && actualSha === carried.marker_sha256) ||
          (item.path === 'shots.json' && carried.shots_sha256 && actualSha === carried.shots_sha256))) return true;
      if (!carried && !supersededEgressByNewerOpening && item.path === 'shots.json' &&
          hasShotFingerprints(payload) && (payload.production || payload.egress_revision)) {
        // 迁入片仍须走迁入修订链，禁止手改 shots.json 绕过。
        if (!readLegacyMigration(dir, { film })) {
          const cov = checkShotCoverage(dir, payload, { shot: cleanShot, film });
          if (cov.film_wide || cov.changed_shots.length === 0) return false;
          if (!cleanShot || !cov.covered) {
            throw shotMismatchError(effectiveGate, relApproval, cleanShot, cov.changed_shots, localArchive);
          }
          changedShots = cov.changed_shots;
          return true;
        }
      }
      if (payload.egress_revision && !['shots.json', 'bible.json'].includes(item.path)) return false;
      const edit = item.path === 'edit/edl.json' && ['g1', 'scope'].includes(effectiveGate);
      if (!edit && !revisionFields.has(item.path)) return false;
      if (proof === undefined) proof = successionProof(dir, payload, { env, configPath, pubPath, shot: cleanShot });
      // 与终验同样核对 g3 范围。查找范围批准的内层遍历不再递归。
      const source = edit
        ? editSuccession(dir, proof, payload, item, actualSha, { env, configPath, pubPath, checkScope: scopeCoverage })
        : traceRevisions(proof, item, actualSha, payload.signed_at);
      if (!source) return false;
      succession.push(source);
      return true;
    });
    if (!filesCheck.ok) {
      throw notApproved('FINGERPRINT_MISMATCH', filesCheck.detail, {
        ...localArchive,
        gate: effectiveGate,
        approval_file: relApproval,
      });
    }
    if (hasShotFingerprints(payload) && (payload.production || payload.egress_revision)) {
      if (changedShots === null && !supersededEgressByNewerOpening) {
        const cov = checkShotCoverage(dir, payload, { shot: cleanShot, film });
        changedShots = cov.changed_shots;
        if (cov.film_wide) {
          throw notApproved('FINGERPRINT_MISMATCH', `签批契约指纹校验失败：${cov.reason}`, {
            ...localArchive,
            gate: effectiveGate,
            approval_file: relApproval,
            changed_shots: cov.changed_shots,
          });
        }
        if (cleanShot && !cov.covered) {
          const shotsLockedInFiles = Array.isArray(payload.files) && payload.files.some((f) => f?.path === 'shots.json');
          const currentScopeSha = existsSync(join(dir, 'shots.json')) ? computeScope(dir, film).scope_sha256 : null;
          const hasLeadScopeCover = !shotsLockedInFiles && !payload.production?.legacy_migrate &&
            payload.production && currentScopeSha && currentScopeSha !== payload.scope_sha256 &&
            coversScope(dir, sha256Json(payload), currentScopeSha);
          if (!hasLeadScopeCover) {
            throw shotMismatchError(effectiveGate, relApproval, cleanShot, cov.changed_shots, localArchive);
          }
        }
      } else if (changedShots === null) {
        changedShots = [];
      }
    }
  }

  // 11. Scope fingerprint check when requested or for scope gate.
  // 当前范围指纹要被有效批准覆盖：各关卡最新一版里按签名时间最新的那份带范围批准，验签通过且签的就是当前指纹
  // （例如关卡 1 签名后外传关卡合法重签改了范围）。见 findScopeCoverage。没覆盖就拒绝（SCOPE_MISMATCH）。
  let scopeCoveredBy = null;
  const scopeRequested = scopeCoverage && (checkScope || effectiveGate === 'scope');
  if (scopeRequested && (payload.scope_sha256 || existsSync(join(dir, 'shots.json')))) {
    const currentScope = computeScope(dir).scope_sha256;
    const coverage = findScopeCoverage(dir, { env, configPath, pubPath, currentScope, shot: effectiveGate === 'g3' ? null : cleanShot });
    if (!coverage.covered) {
      throw notApproved(
        'SCOPE_MISMATCH',
        `片子范围指纹已变化（本批准 ${payload.scope_sha256 || '无'}，当前 ${currentScope}）：${coverage.why}`,
        {
          ...localArchive,
          gate: effectiveGate,
          approval_file: relApproval,
          current_scope_sha256: currentScope,
          checked: coverage.checked,
          ...(Array.isArray(coverage.changed_shots) ? { changed_shots: coverage.changed_shots } : {}),
          ...(coverage.requires_resign ? { requires_resign: true } : {}),
        },
      );
    }
    scopeCoveredBy = coverage.by;
  }

  return {
    ok: true,
    gate: effectiveGate,
    version: payload.version,
    approval_file: relApproval,
    replica_file: `${codename}/${filename}`,
    payload_sha256: doc.payload_sha256,
    manifest_sha256: payload.manifest_sha256,
    key_fingerprint: keyFingerprint,
    decision: payload.decision,
    ...(changedShots !== null ? { changed_shots: changedShots } : {}),
    ...(succession.length ? { succession } : {}),
    ...(scopeCoveredBy ? { scope_covered_by: scopeCoveredBy } : {}),
    payload,
  };
}

// 当前范围指纹是否被有效批准覆盖。
// 每个关卡（g0..g3、budget、egress、scope）取当前有效的一版：从最新一版往回看，跳过签名有效、决定是「要改」的版本，
// 第一份 pass 就是。这些有效版本里「带范围」（有 scope_sha256）的，按签名时间取最新的一份：
// 它必须验签通过（签名、副本、决定 pass、覆盖文件都对得上），并且签的正是当前指纹。
// 这样关卡 1 签名后外传关卡合法重签改了范围，外传批准是最新的、签的是当前指纹 → 覆盖；
// 而把 shots.json 或外传白名单退回到更早批准签过的样子（被后来的批准取代了）→ 不覆盖。
// 「要改」不算覆盖也不挡：后来签了「要改」，这一关仍按上一份 pass 和它的签名时间算，更早关卡的旧范围不会因此顶上来。
// 片子侧缺了副本里有的版本（删掉新批准想让旧批准顶上）、任一版签名或副本对不上、读不出签名时间，一律按不覆盖处理。
export function findScopeCoverage(filmDir, { env = process.env, configPath, pubPath, currentScope = null, shot = null } = {}) {
  const dir = resolve(filmDir);
  const cleanShot = normalizeShotId(shot);
  const scope = currentScope || computeScope(dir).scope_sha256;
  const checked = [];
  let replicaFilmDir = null;
  try {
    const film = readFilm(dir);
    replicaFilmDir = join(resolveVideoApprovalsDir({ env, configPath }), assertSafeCodename(film.codename));
  } catch {
    replicaFilmDir = null; // 下面逐份验签时会按 REPLICA_MISMATCH 判无效
  }
  const blockers = [];
  const candidates = [];
  for (const gate of VALID_GATES) {
    const files = listGateFilesInDir(join(dir, 'approvals'), gate);
    const replicaFiles = replicaFilmDir ? listGateFilesInDir(replicaFilmDir, gate, { includeLoose: true }) : [];
    const filmMax = files.length > 0 ? files[files.length - 1].version : 0;
    const replicaMax = replicaFiles.length > 0 ? replicaFiles[replicaFiles.length - 1].version : 0;
    if (replicaMax > filmMax) {
      const entry = { gate, version: replicaMax, valid: false, reason: 'REPLICA_MISMATCH' };
      checked.push(entry);
      blockers.push(entry);
      continue;
    }
    if (files.length === 0) continue;
    // 从这一关最新一版往回看：签名有效、决定是「要改」的版本不算覆盖也不挡，接着看上一版；
    // 遇到第一份 pass 就是这一关当前有效的批准，它按自己的签名时间参与比较（这一关的时间屏障），不再往回看。
    // 片子侧缺了副本里有的版本、或任一版验签不过，都按挡住处理。
    const filmByVersion = new Map(files.map((f) => [f.version, f]));
    const versions = [
      ...new Set([...filmByVersion.keys(), ...replicaFiles.filter((f) => f.strict).map((f) => f.version)]),
    ].sort((a, b) => b - a);
    for (const version of versions) {
      const file = filmByVersion.get(version);
      if (!file) {
        const entry = { gate, version, valid: false, reason: 'REPLICA_MISMATCH' };
        checked.push(entry);
        blockers.push(entry);
        break;
      }
      const relFile = toPosixRel(dir, file.path);
      const common = {
        gate,
        env,
        configPath,
        pubPath,
        checkScope: false,
        scopeCoverage: false,
        allowOlderVersion: version !== filmMax,
      };
      const reasonOf = (err) => {
        if (!(err instanceof VsError)) throw err;
        return err.details?.reason || err.ruleCode;
      };
      // 先验签名和副本（不论决定、不看覆盖文件），再按决定分流
      let base = null;
      try {
        base = verifyApprovalFile(dir, file.path, { ...common, allowNonPass: true, checkCoveredFiles: false });
      } catch (err) {
        const entry = { gate, version, valid: false, reason: reasonOf(err), approval_file: relFile };
        checked.push(entry);
        blockers.push(entry);
        break;
      }
      if (base.payload.decision !== 'pass') {
        checked.push({ gate, version, valid: false, reason: 'DECISION_NOT_PASS', approval_file: base.approval_file });
        continue;
      }
      let res = null;
      let reason = null;
      let failMessage = null;
      let failChangedShots = null;
      let failRequiresResign = false;
      try {
        res = verifyApprovalFile(dir, file.path, { ...common, allowNonPass: false, checkCoveredFiles: true, shot: cleanShot });
      } catch (err) {
        reason = reasonOf(err);
        failMessage = err instanceof Error ? err.message : String(err);
        if (err instanceof VsError && Array.isArray(err.details?.changed_shots)) {
          failChangedShots = err.details.changed_shots;
        }
        if (err instanceof VsError && err.details?.requires_resign) {
          failRequiresResign = true;
        }
      }
      const approvedScope = base.payload.scope_sha256 || null;
      const signedAt = Date.parse(base.payload.signed_at || '');
      const entry = {
        gate,
        version,
        valid: Boolean(res),
        ...(reason ? { reason } : {}),
        scope_sha256: approvedScope,
        signed_at: base.payload.signed_at || null,
        approval_file: base.approval_file,
      };
      checked.push(entry);
      // 签名和副本都已核过，只剩「签名覆盖的文件后来变了」这一种失败时，签名时间和范围仍可信，留作候选（最新的话不覆盖）
      if ((!res && reason !== 'FINGERPRINT_MISMATCH') || !Number.isFinite(signedAt)) {
        blockers.push(entry);
        break;
      }
      if (approvedScope) {
        candidates.push({
          ...entry,
          start: base.payload.production && sha256Json(base.payload),
          shot_fingerprints: base.payload.shot_fingerprints || null,
          failMessage,
          failChangedShots,
          failRequiresResign,
          signedAtMs: signedAt,
        });
      }
      break;
    }
  }
  const notCovered = (why, extra = {}) => ({ covered: false, scope_sha256: scope, by: null, why, checked, ...extra });
  if (blockers.length > 0) {
    return notCovered(`有批准记录读不出或副本里有片子侧缺的版本（${blockers.map((b) => `${b.gate}-v${b.version}`).join('、')}）`);
  }
  if (candidates.length === 0) return notCovered('没有任何带范围的批准');
  candidates.sort((a, b) => b.signedAtMs - a.signedAtMs);
  const newest = candidates[0];
  if (!newest.valid) {
    const extra = {
      ...(Array.isArray(newest.failChangedShots) ? { changed_shots: newest.failChangedShots } : {}),
      ...(newest.failRequiresResign ? { requires_resign: true } : {}),
    };
    const detail = newest.failRequiresResign && newest.failMessage ? `：${newest.failMessage}` : '';
    return notCovered(`最新的带范围批准 ${newest.gate}-v${newest.version} 验签不通过（${newest.reason}）${detail}`, extra);
  }
  let perShotScopeCovered = false;
  if (cleanShot && newest.shot_fingerprints && hasShotFingerprints({ shot_fingerprints: newest.shot_fingerprints })) {
    const film = readFilm(dir);
    const filmScopeSha = sha256Json({ aspect: film.aspect, budget: film.budget || {}, ...egressRules(film) });
    if (newest.shot_fingerprints.film_scope_sha256 === filmScopeSha) {
      const cov = checkShotCoverage(dir, { shot_fingerprints: newest.shot_fingerprints }, { shot: cleanShot, film });
      perShotScopeCovered = cov.covered;
    }
  }
  if (newest.scope_sha256 !== scope && !perShotScopeCovered && !(newest.start && coversScope(dir, newest.start, scope))) {
    return notCovered(`最新的带范围批准 ${newest.gate}-v${newest.version} 签的范围是 ${newest.scope_sha256}`);
  }
  return {
    covered: true,
    scope_sha256: scope,
    by: { gate: newest.gate, version: newest.version, approval_file: newest.approval_file },
    checked,
  };
}

// 下单和 scope --check 用：当前范围指纹必须被有效批准覆盖（规则见 findScopeCoverage），否则 SCOPE_MISMATCH（exit 2）。
export function assertScopeCovered(filmDir, { env = process.env, configPath, pubPath, shot = null } = {}) {
  const dir = resolve(filmDir);
  loadVerificationPublicKey({ env, pubPath });
  const coverage = findScopeCoverage(dir, { env, configPath, pubPath, shot });
  if (!coverage.covered) {
    throw notApproved(
      'SCOPE_MISMATCH',
      `当前范围指纹 ${coverage.scope_sha256} 没有被有效批准覆盖：${coverage.why}（签后改了 shots.json、预算或外传白名单要先重签）`,
      { current_scope_sha256: coverage.scope_sha256, checked: coverage.checked },
    );
  }
  return coverage;
}

export function verifyGate(
  filmDir,
  gate,
  { file = null, env = process.env, configPath, pubPath, checkScope = false, shot = null } = {},
) {
  const dir = resolve(filmDir);
  const cleanGate = assertValidGate(gate);

  // Check public key existence before approval file lookup so missing approval.pub always yields MISSING_PUBLIC_KEY.
  loadVerificationPublicKey({ env, pubPath });

  let targetPath;
  if (file) {
    targetPath = isAbsolute(file) ? resolve(file) : resolve(dir, file);
  } else {
    const film = readFilm(dir);
    const codename = assertSafeCodename(film.codename);
    const files = listGateFilesInDir(join(dir, 'approvals'), cleanGate);
    if (files.length === 0) {
      // Check whether the replica directory has records for this gate that were deleted on the film side.
      let replicaRoot = null;
      try {
        replicaRoot = resolveVideoApprovalsDir({ env, configPath });
      } catch {
        replicaRoot = null;
      }
      if (replicaRoot) {
        const replicaFilmDir = join(replicaRoot, codename);
        const replicaFiles = listGateFilesInDir(replicaFilmDir, cleanGate, { includeLoose: true });
        if (replicaFiles.length > 0) {
          const latest = replicaFiles[replicaFiles.length - 1];
          throw notApproved(
            'REPLICA_MISMATCH',
            `批准副本目录存在关卡 ${cleanGate} 的记录（${codename}/${latest.name}），但片子 approvals/ 下缺失，禁止删除回滚`,
            { gate: cleanGate, replica_file: `${codename}/${latest.name}` },
          );
        }
      }
      throw notApproved(
        'APPROVAL_FILE_MISSING',
        `片子缺少关卡 ${cleanGate} 的签名批准文件（approvals/${cleanGate}-v*.json）`,
        { gate: cleanGate },
      );
    }
    targetPath = files[files.length - 1].path;
  }

  return verifyApprovalFile(dir, targetPath, {
    gate: cleanGate,
    env,
    configPath,
    pubPath,
    checkScope,
    shot,
  });
}

function findLatestShotQcReport(filmDir, shotId, { preferKind = null } = {}) {
  const shotQcDir = join(resolve(filmDir), 'qc', shotId);
  if (!existsSync(shotQcDir)) return null;
  const attempts = readdirSync(shotQcDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && /^v\d+$/.test(d.name))
    .map((d) => ({ name: d.name, num: Number(d.name.slice(1)) }))
    .sort((a, b) => b.num - a.num);

  let fallback = null;
  for (const att of attempts) {
    const rp = join(shotQcDir, att.name, 'report.json');
    if (!existsSync(rp)) continue;
    let data = null;
    try {
      data = JSON.parse(readFileSync(rp, 'utf8'));
    } catch {
      data = null;
    }
    if (preferKind && data?.kind === preferKind) {
      return { attempt: att.num, path: rp, data };
    }
    if (!fallback && (!preferKind || !data?.kind)) {
      fallback = { attempt: att.num, path: rp, data };
    }
  }
  return fallback;
}

function collectEvidencePaths(filmDir, { shotId, sampleSpec, reportInfo, orders }) {
  const dir = resolve(filmDir);
  const seen = new Set();
  const resolvedList = [];

  const addRef = (rawPath, baseDir = dir) => {
    if (!rawPath || typeof rawPath !== 'string') return;
    const trimmed = rawPath.trim();
    if (!trimmed) return;
    let abs;
    if (isAbsolute(trimmed)) {
      abs = resolve(trimmed);
    } else if (!trimmed.includes('/') && !trimmed.includes('\\') && baseDir !== dir) {
      abs = resolve(baseDir, trimmed);
    } else {
      abs = resolve(dir, trimmed);
    }
    const rel = toPosixRel(dir, abs);
    if (!seen.has(rel)) {
      seen.add(rel);
      resolvedList.push({ rel, abs });
    }
  };

  const addEvidenceList = (list, baseDir = dir) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (typeof item === 'string') addRef(item, baseDir);
      else if (item && typeof item === 'object' && typeof item.path === 'string') {
        addRef(item.path, baseDir);
      }
    }
  };

  // Sample-declared evidence in request file
  if (sampleSpec && typeof sampleSpec === 'object') {
    addRef(sampleSpec.report, dir);
    addRef(sampleSpec.video, dir);
    addRef(sampleSpec.clip, dir);
    addEvidenceList(sampleSpec.evidence, dir);
    addEvidenceList(sampleSpec.evidence_files, dir);
    addEvidenceList(sampleSpec.files, dir);
  }

  // Report-declared evidence on disk
  if (reportInfo) {
    const reportDir = dirname(reportInfo.path);
    addRef(reportInfo.path, dir);
    const data = reportInfo.data;
    if (data && typeof data === 'object') {
      addEvidenceList(data.evidence, reportDir);
      addEvidenceList(data.evidence_files, reportDir);
      addEvidenceList(data.files, reportDir);
      addRef(data.program_report, reportDir);
      addRef(data.vision_report, reportDir);
      addRef(data.contact_sheet, reportDir);
      addRef(data.video, dir);
      addRef(data.clip, dir);
      if (Array.isArray(data.inputs)) {
        for (const inp of data.inputs) {
          if (inp && typeof inp === 'object' && typeof inp.path === 'string') {
            addRef(inp.path, dir);
          }
        }
      }
    }
  } else {
    // Missing report.json itself counts as missing evidence
    addRef(join('qc', shotId, 'v1', 'report.json'), dir);
  }

  // If only report.json was found, also include collected video files from orders.jsonl for this shot
  if (resolvedList.length <= 1 && Array.isArray(orders)) {
    for (const o of orders) {
      if (
        o.shot === shotId &&
        (o.step === 'video' || o.step === 'render') &&
        (o.source === 'collect' || o.source === 'import' || o.source === 'render') &&
        Array.isArray(o.files)
      ) {
        for (const f of o.files) {
          if (f && typeof f.path === 'string') addRef(f.path, dir);
        }
      }
    }
  }

  return resolvedList;
}

function discoverSampleSpecs(filmDir, requestData, orders) {
  const dir = resolve(filmDir);
  if (Array.isArray(requestData?.samples) && requestData.samples.length > 0) {
    return requestData.samples.map((item) =>
      typeof item === 'string' ? { shot: item } : item,
    );
  }

  const foundIds = new Set();
  const qcRoot = join(dir, 'qc');
  if (existsSync(qcRoot)) {
    for (const entry of readdirSync(qcRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const rep = findLatestShotQcReport(dir, entry.name, { preferKind: 'video' });
      if (rep && rep.data?.kind === 'video') {
        foundIds.add(entry.name);
      }
    }
  }
  for (const o of orders) {
    if (
      o.shot &&
      (o.step === 'video' || o.step === 'render') &&
      (o.source === 'collect' || o.source === 'import' || o.source === 'render')
    ) {
      foundIds.add(o.shot);
    }
  }

  let shotOrder = new Map();
  try {
    const shots = readShots(dir);
    shotOrder = new Map(shots.map((s, idx) => [s.id, idx]));
  } catch {
    // shots.json optional
  }

  return Array.from(foundIds)
    .sort((a, b) => {
      const ia = shotOrder.has(a) ? shotOrder.get(a) : Number.MAX_SAFE_INTEGER;
      const ib = shotOrder.has(b) ? shotOrder.get(b) : Number.MAX_SAFE_INTEGER;
      return ia - ib || a.localeCompare(b);
    })
    .map((shot) => ({ shot }));
}

function detectAnimatic(filmDir, requestData) {
  const dir = resolve(filmDir);
  const candidates = [];

  if (requestData?.animatic) {
    const raw =
      typeof requestData.animatic === 'string'
        ? requestData.animatic
        : requestData.animatic?.path;
    if (raw) {
      const abs = isAbsolute(raw) ? resolve(raw) : resolve(dir, raw);
      if (existsSync(abs) && lstatSync(abs).isFile()) {
        return {
          path: toPosixRel(dir, abs),
          exists: true,
          sha256: sha256File(abs),
        };
      }
      return null;
    }
  }

  if (Array.isArray(requestData?.files)) {
    for (const f of requestData.files) {
      if (f?.path && /animatic/i.test(f.path)) {
        candidates.push(resolve(dir, f.path));
      }
    }
  }

  candidates.push(
    join(dir, 'edit', 'animatic.mp4'),
    join(dir, 'edit', 'animatic.mov'),
    join(dir, 'edit', 'animatic.mkv'),
    join(dir, 'review', 'animatic.mp4'),
    join(dir, 'review', 'animatic.mov'),
  );

  const editDir = join(dir, 'edit');
  if (existsSync(editDir)) {
    for (const entry of readdirSync(editDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (entry.isFile() && /^animatic.*\.(mp4|mov|mkv)$/i.test(entry.name)) {
        candidates.push(join(editDir, entry.name));
      }
    }
  }

  for (const abs of candidates) {
    if (existsSync(abs) && lstatSync(abs).isFile()) {
      return {
        path: toPosixRel(dir, abs),
        exists: true,
        sha256: sha256File(abs),
      };
    }
  }
  return null;
}

export function computeGateStatus(
  filmDir,
  gate,
  { env = process.env, configPath, pubPath } = {},
) {
  const dir = resolve(filmDir);
  const cleanGate = assertValidGate(gate);
  const film = readFilm(dir);
  const orders = readOrders(dir);

  const reqFiles = listGateFilesInDir(join(dir, 'approvals', 'requests'), cleanGate);
  const latestReqEntry = reqFiles.length > 0 ? reqFiles[reqFiles.length - 1] : null;
  let requestData = null;
  if (latestReqEntry) {
    requestData = readJsonFile(latestReqEntry.path, '关卡请求文件');
  }

  const appFiles = listGateFilesInDir(join(dir, 'approvals'), cleanGate);
  const latestAppEntry = appFiles.length > 0 ? appFiles[appFiles.length - 1] : null;

  let approved = false;
  let verifyReason = null;
  try {
    verifyGate(dir, cleanGate, { env, configPath, pubPath });
    approved = true;
  } catch (err) {
    approved = false;
    verifyReason = err instanceof VsError ? err.details?.reason || err.ruleCode : 'INTERNAL_ERROR';
  }

  const missingPackFiles = [];
  const changedPackFiles = [];
  if (cleanGate === 'egress' && requestData?.egress_sha256 !== undefined &&
      requestData.egress_sha256 !== sha256Json(egressRules(film))) {
    changedPackFiles.push('film.json');
  }
  const coveredFilesByPath = new Map();
  if (Array.isArray(requestData?.files)) {
    for (const item of requestData.files) {
      if (!item || typeof item.path !== 'string' || !item.path) continue;
      let abs;
      try {
        abs = resolveFilmSubpath(dir, item.path);
      } catch {
        missingPackFiles.push(item.path);
        continue;
      }
      const st = safeLstat(abs);
      if (!st || st.isSymbolicLink() || !st.isFile()) {
        missingPackFiles.push(item.path);
      } else {
        const diskSha = sha256File(abs);
        const recordedSha = typeof item.sha256 === 'string' ? item.sha256.toLowerCase() : null;
        if (recordedSha && diskSha !== recordedSha) {
          changedPackFiles.push(item.path);
        }
        coveredFilesByPath.set(toPosixRel(dir, abs), {
          path: item.path,
          recordedSha,
          diskSha,
        });
      }
    }
  }

  const mediaStatus = (Array.isArray(requestData?.media) ? requestData.media : []).map((m) => {
    const rawPath = typeof m?.path === 'string' ? m.path : '';
    const declaredKind = typeof m?.kind === 'string' ? m.kind : null;
    const recordedMediaSha = typeof m?.sha256 === 'string' ? m.sha256.toLowerCase() : null;
    let abs = null;
    let relPath = null;
    if (rawPath) {
      try {
        abs = resolveFilmSubpath(dir, rawPath);
        relPath = toPosixRel(dir, abs);
      } catch {
        abs = null;
      }
    }
    const st = abs ? safeLstat(abs) : null;
    const exists = Boolean(abs && st && !st.isSymbolicLink() && st.isFile());
    const fileEntry = relPath ? coveredFilesByPath.get(relPath) : null;
    const inFiles = Boolean(fileEntry && fileEntry.path === rawPath);
    if (!exists) {
      return {
        path: rawPath,
        kind: null,
        declared_kind: declaredKind,
        sha256: null,
        recorded_sha256: recordedMediaSha,
        exists: false,
        in_files: inFiles,
        changed: true,
      };
    }
    const diskSha = sha256File(abs);
    const actualKind = detectMediaKind(abs);
    const threeWayMatch =
      Boolean(actualKind) &&
      (!declaredKind || actualKind === declaredKind) &&
      Boolean(recordedMediaSha) &&
      diskSha === recordedMediaSha &&
      inFiles &&
      Boolean(fileEntry.recordedSha) &&
      diskSha === fileEntry.recordedSha;
    return {
      path: rawPath,
      kind: actualKind,
      declared_kind: declaredKind,
      sha256: diskSha,
      recorded_sha256: recordedMediaSha,
      exists: true,
      in_files: inFiles,
      changed: !threeWayMatch,
    };
  });

  // 现算 needs_user，不透传未签名请求文件里的值。
  let needsUser = null;
  let needsUserReasons = [];
  if (requestData) {
    if (cleanGate === 'g0' && onlyCharacterRefs(dir,film,requestData,{env,configPath,pubPath},latestReqEntry.path)) {
      needsUser = false;
      needsUserReasons = [refReason];
    } else if (USER_GATES.includes(cleanGate)) {
      needsUser = true;
      needsUserReasons = ['用户拍板关卡：发带画面的卡'];
    } else if (cleanGate === 'g1') {
      try {
        if (
          requestData.budget !== undefined &&
          requestData.budget !== null &&
          (typeof requestData.budget !== 'object' || Array.isArray(requestData.budget))
        ) {
          throw new Error('budget 必须是对象');
        }
        if (
          requestData.video_model !== undefined &&
          requestData.video_model !== null &&
          typeof requestData.video_model !== 'string'
        ) {
          throw new Error('video_model 必须是字符串');
        }
        const liveBudget = normalizeBudgetSpec(requestData.budget);
        const liveVideoModel = normalizeVideoModel(requestData.video_model);
        const assessed = assessG1Request(dir, { budget: liveBudget, videoModel: liveVideoModel, fallbackModels: requestData.fallback_models });
        needsUser = assessed.needs_user;
        needsUserReasons = assessed.reasons;
      } catch (err) {
        needsUser = true;
        needsUserReasons = [`关卡 1 请求字段或片子配置非法（${err?.message || String(err)}），须由用户确认`];
      }
    }
  }

  const requestSummary = {
    file: latestReqEntry ? toPosixRel(dir, latestReqEntry.path) : null,
    version: latestReqEntry ? latestReqEntry.version : null,
    created_at: requestData?.created_at ?? null,
    pack_dir: requestData?.pack_dir ?? null,
    files_count: Array.isArray(requestData?.files) ? requestData.files.length : 0,
    missing_pack_files: missingPackFiles,
    changed_pack_files: changedPackFiles,
    media: mediaStatus,
    needs_user: needsUser,
    needs_user_reasons: needsUserReasons,
  };

  if (cleanGate === 'g2' || Array.isArray(requestData?.samples) || requestData?.animatic) {
    const sampleSpecs = discoverSampleSpecs(dir, requestData, orders);
    const samples = sampleSpecs.map((spec) => {
      const shotId = String(spec.shot);
      const reportInfo = findLatestShotQcReport(dir, shotId, { preferKind: 'video' });
      const evidenceList = collectEvidencePaths(dir, {
        shotId,
        sampleSpec: spec,
        reportInfo,
        orders,
      });
      const missingEvidence = evidenceList
        .filter((e) => !existsSync(e.abs) || !lstatSync(e.abs).isFile())
        .map((e) => e.rel);
      // 脸部特写样片只过了候选版验片（单路）不算 pass：样片要双人复核。
      const qcResult =
        reportInfo && reportInfo.data && typeof reportInfo.data.result === 'string'
          ? reportInfo.data.final_review_required === true && reportInfo.data.result === 'pass'
            ? 'candidate_pass'
            : reportInfo.data.result
          : 'missing';
      return {
        shot: shotId,
        attempt: reportInfo ? reportInfo.attempt : null,
        qc: qcResult,
        report: reportInfo ? toPosixRel(dir, reportInfo.path) : null,
        evidence_total: evidenceList.length,
        evidence_missing: missingEvidence.length,
        missing_evidence: missingEvidence,
      };
    });
    requestSummary.samples = samples;
    requestSummary.animatic = detectAnimatic(dir, requestData);
  }

  return {
    ok: true,
    film_dir: dir,
    codename: film.codename,
    gate: cleanGate,
    latest_request: latestReqEntry ? toPosixRel(dir, latestReqEntry.path) : null,
    latest_approval: latestAppEntry ? toPosixRel(dir, latestAppEntry.path) : null,
    approved,
    verify_reason: verifyReason,
    request: requestSummary,
  };
}
