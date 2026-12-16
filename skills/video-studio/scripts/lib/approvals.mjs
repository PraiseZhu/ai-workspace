import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign as cryptoSign,
  verify as cryptoVerify,
} from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { readOrders } from './audit.mjs';
import {
  canonicalJson,
  computeScope,
  readFilm,
  readJsonFile,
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
  expandHome,
  loadLocalValues,
  resolveVideoApprovalsDir,
} from './paths.mjs';

export const VALID_GATES = Object.freeze(['g0', 'g1', 'g2', 'g3', 'budget', 'egress', 'scope']);
export const VALID_DECISIONS = Object.freeze(['pass', 'change']);
export const SIGNING_DOMAIN = 'video-studio-approval-v1';
export const SUPPORTED_APPROVAL_VIDEO_MODELS = Object.freeze(['minimax-h3', 'seedance-2.5']);

const APPROVAL_FILENAME_RE = /^([a-z0-9]+)(?:-v(\d+))?\.json$/i;
const SAFE_CODENAME_RE = /^[A-Za-z0-9._-]+$/;
const SAFE_ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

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

export function resolveApprovalPubPath({ env = process.env, pubPath } = {}) {
  if (pubPath && String(pubPath).trim()) {
    return resolve(expandHome(String(pubPath).trim(), env));
  }
  if (env.VIDEO_STUDIO_APPROVAL_PUB && env.VIDEO_STUDIO_APPROVAL_PUB.trim()) {
    return resolve(expandHome(env.VIDEO_STUDIO_APPROVAL_PUB.trim(), env));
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
  if (!existsSync(target)) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'NOT_APPROVED',
      '未通过批准校验（MISSING_PUBLIC_KEY）：签名公钥 config/approval.pub 不存在，按未批准处理',
      { reason: 'MISSING_PUBLIC_KEY', pub_path: target },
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

export function normalizeBudgetSpec(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const hasAny =
    raw.images !== undefined ||
    raw.videos !== undefined ||
    raw.video_sec !== undefined ||
    raw.videoSec !== undefined;
  if (!hasAny) return null;
  const images = parseNonNegativeInt(raw.images ?? 0, 'images') ?? 0;
  const videos = parseNonNegativeInt(raw.videos ?? 0, 'videos') ?? 0;
  const video_sec = parseNonNegativeNumber(raw.video_sec ?? raw.videoSec ?? 0, 'video_sec') ?? 0;
  return { images, videos, video_sec };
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

export function listGateFilesInDir(dirPath, gate) {
  if (!existsSync(dirPath)) return [];
  const targetGate = gate.toLowerCase();
  const entries = readdirSync(dirPath, { withFileTypes: true });
  const matched = [];
  for (const entry of entries) {
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;
    const m = APPROVAL_FILENAME_RE.exec(entry.name);
    if (!m) continue;
    if (m[1].toLowerCase() !== targetGate) continue;
    const version = m[2] ? Number(m[2]) : 0;
    matched.push({
      name: entry.name,
      path: join(dirPath, entry.name),
      gate: targetGate,
      version,
    });
  }
  matched.sort((a, b) => a.version - b.version || comparePosixPath(a.name, b.name));
  return matched;
}

export function listAllApprovalFiles(filmDir) {
  const approvalsDir = join(resolve(filmDir), 'approvals');
  if (!existsSync(approvalsDir)) return [];
  const entries = readdirSync(approvalsDir, { withFileTypes: true });
  const out = [];
  for (const entry of entries) {
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;
    const m = APPROVAL_FILENAME_RE.exec(entry.name);
    if (!m) continue;
    const gate = m[1].toLowerCase();
    if (!VALID_GATES.includes(gate)) continue;
    const version = m[2] ? Number(m[2]) : 0;
    out.push({
      name: entry.name,
      path: join(approvalsDir, entry.name),
      gate,
      version,
    });
  }
  out.sort((a, b) => comparePosixPath(a.gate, b.gate) || a.version - b.version || comparePosixPath(a.name, b.name));
  return out;
}

function nextGateVersion(filmDir, gate) {
  const dir = resolve(filmDir);
  const reqs = listGateFilesInDir(join(dir, 'approvals', 'requests'), gate);
  const apps = listGateFilesInDir(join(dir, 'approvals'), gate);
  let maxVer = 0;
  for (const item of [...reqs, ...apps]) {
    if (item.version > maxVer) maxVer = item.version;
  }
  return maxVer + 1;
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
    note = '',
  } = {},
) {
  const dir = resolve(filmDir);
  const cleanGate = assertValidGate(gate);
  const film = readFilm(dir);
  const codename = assertSafeCodename(film.codename);

  let animaticRel = null;
  const effectiveExtraFiles = [...files];
  if (animatic && String(animatic).trim()) {
    const absAnimatic = resolveFilmSubpath(dir, String(animatic).trim());
    animaticRel = toPosixRel(dir, absAnimatic);
    if (existsSync(absAnimatic) && lstatSync(absAnimatic).isFile()) {
      effectiveExtraFiles.push(animaticRel);
    }
  }

  const covered = collectCoveredFiles(dir, { packDir, files: effectiveExtraFiles });
  const normalizedBudget = normalizeBudgetSpec(budget);
  const normalizedVideoModel = normalizeVideoModel(videoModel);

  let scopeSha = null;
  if (existsSync(join(dir, 'shots.json'))) {
    scopeSha = computeScope(dir).scope_sha256;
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
    pack_dir: covered.packDirRel,
    files: covered.files,
    manifest_sha256: covered.manifestSha256,
    ...(normalizedBudget ? { budget: normalizedBudget } : {}),
    ...(normalizedVideoModel ? { video_model: normalizedVideoModel } : {}),
    ...(cleanSamples.length > 0 ? { samples: cleanSamples } : {}),
    ...(animaticRel ? { animatic: animaticRel } : {}),
    ...(note && String(note).trim() ? { note: String(note).trim() } : {}),
    created_at: new Date().toISOString(),
  };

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
    request,
  };
}

function verifyFilesMatchDisk(filmDir, files, packDirRel) {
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
    if (actualSha !== item.sha256.toLowerCase()) {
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
    budget = null,
    videoModel = null,
  } = {},
  { env = process.env, configPath } = {},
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

  // Ensure approvals replica directory is configured before writing anything.
  const replicaRoot = resolveVideoApprovalsDir({ env, configPath });

  // Verify request files haven't drifted since gate request.
  const requestFiles = Array.isArray(request.files) ? request.files : [];
  const freshness = verifyFilesMatchDisk(dir, requestFiles, request.pack_dir || null);
  if (!freshness.ok) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'STALE_REQUEST',
      `请求文件已过期：${freshness.detail}`,
      { request_file: toPosixRel(dir, absReq) },
    );
  }

  const baseBudget = request.budget && typeof request.budget === 'object' ? request.budget : null;
  const combinedBudgetInput = budget
    ? { ...(baseBudget || {}), ...budget }
    : baseBudget;
  const mergedBudget = normalizeBudgetSpec(combinedBudgetInput);
  const mergedVideoModel = normalizeVideoModel(videoModel) ?? normalizeVideoModel(request.video_model);
  const version = Number.isSafeInteger(Number(request.version)) && Number(request.version) > 0
    ? Number(request.version)
    : nextGateVersion(dir, cleanGate);

  const payload = {
    gate: cleanGate,
    version,
    film_codename: codename,
    request_file: toPosixRel(dir, absReq),
    request_sha256: sha256File(absReq),
    decision: cleanDecision,
    words: cleanWords,
    scope_sha256: request.scope_sha256 ?? null,
    pack_dir: request.pack_dir ?? null,
    files: requestFiles,
    manifest_sha256: request.manifest_sha256 ?? sha256Json(requestFiles),
    ...(mergedBudget ? { budget: mergedBudget } : {}),
    ...(mergedVideoModel ? { video_model: mergedVideoModel } : {}),
    signed_at: new Date().toISOString(),
  };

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

  const filename = `${cleanGate}-v${version}.json`;
  const filmApprovalsDir = join(dir, 'approvals');
  const replicaFilmDir = join(replicaRoot, codename);
  if (existsSync(filmApprovalsDir) && lstatSync(filmApprovalsDir).isSymbolicLink()) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'SYMLINK_FORBIDDEN', '片子 approvals 目录不允许为符号链接');
  }
  if (existsSync(replicaRoot) && lstatSync(replicaRoot).isSymbolicLink()) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'SYMLINK_FORBIDDEN', '批准副本根目录不允许为符号链接');
  }
  if (existsSync(replicaFilmDir) && lstatSync(replicaFilmDir).isSymbolicLink()) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'SYMLINK_FORBIDDEN', '批准副本片子目录不允许为符号链接');
  }
  mkdirSync(filmApprovalsDir, { recursive: true });
  mkdirSync(replicaFilmDir, { recursive: true });

  const filmApprovalPath = join(filmApprovalsDir, filename);
  const replicaApprovalPath = join(replicaFilmDir, filename);

  writeFileSync(filmApprovalPath, serialized, 'utf8');
  writeFileSync(replicaApprovalPath, serialized, 'utf8');

  // If signing passes with an explicit video_model and film.json itself is not locked in payload.files,
  // persist film.json.video.approved_model so film.json reflects the signed decision.
  let filmModelUpdated = false;
  if (
    cleanDecision === 'pass' &&
    mergedVideoModel &&
    !requestFiles.some((f) => f.path === 'film.json')
  ) {
    const updatedFilm = {
      ...film,
      video:
        film.video && typeof film.video === 'object'
          ? { ...film.video, approved_model: mergedVideoModel }
          : { approved_model: mergedVideoModel, default_model: 'minimax-h3', fallback_model: 'seedance-2.5' },
    };
    writeJsonFile(join(dir, 'film.json'), updatedFilm);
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

  // 2. Approval directory and file must exist inside <filmDir>/approvals and must not be symlinks (P1-3).
  if (!existsSync(filmApprovalsDir)) {
    throw notApproved('APPROVAL_FILE_MISSING', `找不到片子 approvals 目录：${relApproval}`, {
      gate: expectedGate,
      approval_file: relApproval,
    });
  }
  const approvalsDirStat = lstatSync(filmApprovalsDir);
  if (approvalsDirStat.isSymbolicLink() || !approvalsDirStat.isDirectory()) {
    throw notApproved('REPLICA_MISMATCH', '片子 approvals 目录不允许为符号链接或非目录', {
      gate: expectedGate,
      approval_file: relApproval,
    });
  }
  if (!existsSync(absApproval)) {
    throw notApproved('APPROVAL_FILE_MISSING', `找不到批准文件：${relApproval}`, {
      gate: expectedGate,
      approval_file: relApproval,
    });
  }
  const approvalStat = lstatSync(absApproval);
  if (approvalStat.isSymbolicLink() || !approvalStat.isFile()) {
    throw notApproved('REPLICA_MISMATCH', `批准文件不允许为符号链接或非普通文件：${relApproval}`, {
      gate: expectedGate,
      approval_file: relApproval,
    });
  }
  const approvalsDirReal = realpathSync(filmApprovalsDir);
  const approvalReal = realpathSync(absApproval);
  if (!isInsideDir(approvalsDirReal, approvalReal)) {
    throw notApproved(
      'REPLICA_MISMATCH',
      `批准文件必须位于片子 approvals/ 目录内，禁止指向外部路径或副本：${relApproval}`,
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

  // 8. Check decision, gate, and film codename.
  const payload = doc.payload;
  const effectiveGate = expectedGate || String(payload.gate || '').toLowerCase();
  if (expectedGate && String(payload.gate || '').toLowerCase() !== expectedGate) {
    throw notApproved(
      'APPROVAL_MISMATCH',
      `批准文件关卡（${payload.gate}）与期望关卡（${expectedGate}）不一致`,
      { gate: expectedGate, approval_file: relApproval },
    );
  }
  if (payload.film_codename !== codename) {
    throw notApproved(
      'APPROVAL_MISMATCH',
      `批准文件片子代号（${payload.film_codename}）与当前片子（${codename}）不一致`,
      { gate: effectiveGate, approval_file: relApproval },
    );
  }
  if (payload.decision !== 'pass') {
    throw notApproved(
      'DECISION_NOT_PASS',
      `批准决定为 ${String(payload.decision)}，未放行`,
      { gate: effectiveGate, approval_file: relApproval, decision: payload.decision },
    );
  }

  // 9. Replica check: film's approval file must be byte-identical to an independent
  //    non-symlink replica in <video_approvals>/<codename>/<filename>, with no rollback to older versions (P1-1, P1-3).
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
  if (!existsSync(replicaRoot) || lstatSync(replicaRoot).isSymbolicLink() || !lstatSync(replicaRoot).isDirectory()) {
    throw notApproved(
      'REPLICA_MISMATCH',
      '批准副本根目录不存在或为符号链接，无法核对批准副本',
      { gate: effectiveGate, approval_file: relApproval },
    );
  }
  const replicaFilmDir = join(replicaRoot, codename);
  if (!existsSync(replicaFilmDir) || lstatSync(replicaFilmDir).isSymbolicLink() || !lstatSync(replicaFilmDir).isDirectory()) {
    throw notApproved(
      'REPLICA_MISMATCH',
      `批准副本目录缺少片子目录或为符号链接：${codename}/`,
      { gate: effectiveGate, approval_file: relApproval },
    );
  }
  const filename = absApproval.split(/[\\/]/).pop();
  const replicaPath = join(replicaFilmDir, filename);
  if (!existsSync(replicaPath)) {
    throw notApproved(
      'REPLICA_MISMATCH',
      `批准副本目录缺少对应副本：${codename}/${filename}`,
      { gate: effectiveGate, approval_file: relApproval, replica_file: `${codename}/${filename}` },
    );
  }
  const replicaStat = lstatSync(replicaPath);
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
  if (effectiveGate !== 'budget') {
    const replicaGateFiles = listGateFilesInDir(replicaFilmDir, effectiveGate);
    const currentVersion = Number(payload.version) || 0;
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

  // 10. Covered file fingerprints and preview pack check.
  if (payload.manifest_sha256 && sha256Json(Array.isArray(payload.files) ? payload.files : []) !== payload.manifest_sha256) {
    throw notApproved('FINGERPRINT_MISMATCH', '批准文件 manifest_sha256 与 files 列表不匹配', {
      gate: effectiveGate,
      approval_file: relApproval,
    });
  }
  const filesCheck = verifyFilesMatchDisk(dir, payload.files || [], payload.pack_dir || null);
  if (!filesCheck.ok) {
    throw notApproved('FINGERPRINT_MISMATCH', filesCheck.detail, {
      gate: effectiveGate,
      approval_file: relApproval,
    });
  }

  // 11. Scope fingerprint check when requested or for scope gate.
  if ((checkScope || effectiveGate === 'scope') && payload.scope_sha256) {
    const currentScope = computeScope(dir).scope_sha256;
    if (currentScope !== payload.scope_sha256) {
      throw notApproved(
        'SCOPE_MISMATCH',
        `片子范围指纹已变化（批准 ${payload.scope_sha256}，当前 ${currentScope}）`,
        { gate: effectiveGate, approval_file: relApproval },
      );
    }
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
    payload,
  };
}

export function verifyGate(
  filmDir,
  gate,
  { file = null, env = process.env, configPath, pubPath, checkScope = false } = {},
) {
  const dir = resolve(filmDir);
  const cleanGate = assertValidGate(gate);

  // Check public key existence before approval file lookup so missing approval.pub always yields MISSING_PUBLIC_KEY.
  loadVerificationPublicKey({ env, pubPath });

  let targetPath;
  if (file) {
    targetPath = isAbsolute(file) ? resolve(file) : resolve(dir, file);
  } else {
    const files = listGateFilesInDir(join(dir, 'approvals'), cleanGate);
    if (files.length === 0) {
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
  if (Array.isArray(requestData?.files)) {
    for (const item of requestData.files) {
      if (!item?.path) continue;
      const abs = resolve(dir, item.path);
      if (!existsSync(abs) || !lstatSync(abs).isFile()) {
        missingPackFiles.push(item.path);
      } else if (item.sha256 && sha256File(abs) !== String(item.sha256).toLowerCase()) {
        changedPackFiles.push(item.path);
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
      const qcResult =
        reportInfo && reportInfo.data && typeof reportInfo.data.result === 'string'
          ? reportInfo.data.result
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
