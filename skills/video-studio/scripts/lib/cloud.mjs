// 云端归档：关卡 3 签名批准后，把交付包经 Cindy google-drive 插件传到云端硬盘，
// 读回 md5 后用 `cloud record` 比对写入 acceptance/cloud.jsonl（只追加）。
// 本模块不连任何外部服务：上传和读回由导演或 BUILD 用插件完成，这里只列清单、算本机 md5、比对和记账。
import { createHash } from 'node:crypto';
import { closeSync, constants as fsConstants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, writeSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { verifyGate } from './approvals.mjs';
import { checkEgress, globMatch, readFilm, sha256File, toPosixRel } from './film.mjs';
import { EXIT_CODES, VsError } from './paths.mjs';

export const CLOUD_SERVICE = 'google-drive';
export const CLOUD_RECORDS_REL = 'acceptance/cloud.jsonl';
const DEFAULT_DELIVERY_PATTERNS = Object.freeze(['edit/delivery*', 'delivery/**']);
const MD5_RE = /^[0-9a-f]{32}$/i;

export function md5File(filePath) {
  return createHash('md5').update(readFileSync(filePath)).digest('hex');
}

export function cloudTargetFolder(codename) {
  return `VideoStudio/片子/${codename}/交付/`;
}

// 交付包 = 默认模式（edit/delivery*、delivery/**）加上片子外传白名单里「发往 google-drive 且要关卡 3」的规则。
// 默认模式总在里面：film.json 没签名，改写它只能扩大交付包，不能把交付文件挪出终验和云端核对的范围。
// 母版、剪辑表和过程文件不上传。
export function deliveryPatterns(film) {
  const rules = Array.isArray(film?.egress_allowlist) ? film.egress_allowlist : [];
  const patterns = rules
    .filter(
      (r) =>
        r &&
        typeof r.pattern === 'string' &&
        Array.isArray(r.services) &&
        r.services.includes(CLOUD_SERVICE) &&
        r.requires_gate === 'g3',
    )
    .map((r) => r.pattern);
  return [...new Set([...DEFAULT_DELIVERY_PATTERNS, ...patterns])];
}

function lstatOrNull(p) {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
}

// 只在会进交付包的位置拦软链：edit/ 下不匹配白名单的中间文件（如预览软链）不管。
function walkFiles(rootDir, filmDir, patterns, { recursive }) {
  const out = [];
  const st = lstatOrNull(rootDir);
  if (!st) return out;
  const relRoot = toPosixRel(filmDir, rootDir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'DELIVERY_UNSAFE', `交付目录不能是软链或普通文件：${relRoot}`);
  }
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue; // .gitignore、.DS_Store、合成时的隐藏临时文件
    const abs = join(rootDir, entry.name);
    const rel = toPosixRel(filmDir, abs);
    const inPackage = patterns.some((p) => globMatch(p, rel) || globMatch(p, `${rel}/_`));
    if (entry.isSymbolicLink()) {
      if (inPackage) throw new VsError(EXIT_CODES.CHECK_FAILED, 'DELIVERY_UNSAFE', `交付包里不能有软链：${rel}`);
      continue;
    }
    if (entry.isDirectory()) {
      if (recursive) out.push(...walkFiles(abs, filmDir, patterns, { recursive }));
      continue;
    }
    if (entry.isFile()) out.push(abs);
  }
  return out;
}

// 片子里要写入的目录：每一段都不能是软链（防止 BUILD 被诱导写到片子目录外）。
export function ensureRealDir(filmDir, relDir, { create = true } = {}) {
  let cur = resolve(filmDir);
  for (const part of relDir.split('/').filter(Boolean)) {
    cur = join(cur, part);
    const st = lstatOrNull(cur);
    if (!st) {
      if (!create) return null;
      mkdirSync(cur);
      continue;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'SYMLINK_FORBIDDEN', `${toPosixRel(filmDir, cur)} 必须是真实目录，不能是软链或文件`);
    }
  }
  return cur;
}

export function listDeliveryPackage(filmDir, { film = null } = {}) {
  const dir = resolve(filmDir);
  const doc = film || readFilm(dir);
  const patterns = deliveryPatterns(doc);
  const candidates = [
    ...walkFiles(join(dir, 'edit'), dir, patterns, { recursive: false }),
    ...walkFiles(join(dir, 'delivery'), dir, patterns, { recursive: true }),
  ];
  const files = candidates
    .map((abs) => ({ abs, path: toPosixRel(dir, abs) }))
    .filter((f) => patterns.some((p) => globMatch(p, f.path)))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { patterns, files };
}

export function readCloudRecords(filmDir) {
  return readRecords(filmDir, CLOUD_RECORDS_REL, 'CLOUD_RECORDS_CORRUPT');
}

const LOCAL_RECORDS_REL = 'acceptance/local.jsonl';

export function readLocalRecord(filmDir) {
  const record = readRecords(filmDir, LOCAL_RECORDS_REL, 'LOCAL_RECORDS_CORRUPT').at(-1);
  if (record === undefined) return null;
  if (record?.schema !== 1 || record.type !== 'local' || !Number.isSafeInteger(record.version) ||
      record.version < 1 || !Array.isArray(record.files) || !record.files.length) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'LOCAL_RECORDS_CORRUPT', '本机归档记录格式错误');
  }
  const files = new Map();
  for (const entry of record.files) {
    if (typeof entry?.path !== 'string' || !entry.path.trim() || typeof entry.md5 !== 'string' || !MD5_RE.test(entry.md5)) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'LOCAL_RECORDS_CORRUPT', '本机归档文件路径或 md5 无效');
    }
    if (files.has(entry.path)) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'LOCAL_RECORDS_CORRUPT', `本机归档路径重复：${entry.path}`);
    }
    files.set(entry.path, entry.md5.toLowerCase());
  }
  return { version: record.version, files };
}

function readRecords(filmDir, rel, code) {
  // 父目录 acceptance/ 是软链时 lstat 末级文件查不出来，先逐段确认是真实目录（不存在就当没有记录）。
  if (ensureRealDir(filmDir, dirname(rel), { create: false }) === null) return [];
  const p = join(resolve(filmDir), rel);
  const st = lstatOrNull(p);
  if (!st) return [];
  if ((rel === LOCAL_RECORDS_REL && st.nlink > 1) || st.isSymbolicLink() || !st.isFile()) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, code, `${rel} 必须是普通文件，不能是软链`);
  }
  const out = [];
  const lines = readFileSync(p, 'utf8').split(/\r?\n/);
  lines.forEach((line, idx) => {
    if (!line.trim()) return;
    try {
      out.push(JSON.parse(line));
    } catch {
      throw new VsError(EXIT_CODES.CHECK_FAILED, code, `${rel} 第 ${idx + 1} 行不是合法 JSON`);
    }
  });
  return out;
}

export function latestCloudRecordByFile(records) {
  const map = new Map();
  for (const rec of records) {
    if (rec && rec.type === 'cloud' && typeof rec.file === 'string') map.set(rec.file, rec);
  }
  return map;
}

function assertDeliveryEgress(filmDir, relPath, { env, configPath }) {
  // 和 egress check 同一套：交付包发往云端硬盘必须有验签通过的关卡 3 批准，否则 exit 3 EGRESS_DENIED。
  const egress = checkEgress(filmDir, { asset: relPath, service: CLOUD_SERVICE, env, configPath });
  // 再断言实际验的就是关卡 3：任何规则把门槛降到别的关卡都不能放行云端归档。
  if (egress.gate_approval?.gate !== 'g3') {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'EGRESS_DENIED',
      `交付文件 ${relPath} 发往云端硬盘必须验关卡 g3，实际验的是 ${egress.gate_approval?.gate || '无'}`,
      { asset: relPath, service: CLOUD_SERVICE, missing_gate: 'g3', reason: 'GATE_NOT_G3' },
    );
  }
  return egress;
}

export function cloudPlan(filmDir, { env = process.env, configPath } = {}) {
  const dir = resolve(filmDir);
  const film = readFilm(dir);
  const { patterns, files } = listDeliveryPackage(dir, { film });
  if (files.length === 0) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'DELIVERY_EMPTY', `交付包为空（按外传白名单 ${patterns.join('、')} 没找到文件）`);
  }
  const recorded = latestCloudRecordByFile(readCloudRecords(dir));
  const items = files.map((f) => {
    const egress = assertDeliveryEgress(dir, f.path, { env, configPath });
    const md5 = md5File(f.abs);
    const rec = recorded.get(f.path);
    return {
      path: f.path,
      size: lstatSync(f.abs).size,
      md5,
      sha256: sha256File(f.abs),
      gate: egress.gate_approval,
      recorded: Boolean(rec && String(rec.md5_readback).toLowerCase() === md5),
      drive_id: rec?.drive_id || null,
    };
  });
  return {
    ok: true,
    codename: film.codename,
    service: CLOUD_SERVICE,
    target_folder: cloudTargetFolder(film.codename),
    files: items,
    pending: items.filter((i) => !i.recorded).map((i) => i.path),
  };
}

export function cloudRecord(filmDir, { file, driveId, md5, size } = {}, { env = process.env, configPath } = {}) {
  const dir = resolve(filmDir);
  if (!file || !String(file).trim()) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_FILE', 'cloud record 需要 --file <交付文件>');
  }
  const cleanDriveId = String(driveId ?? '').trim();
  if (!cleanDriveId || cleanDriveId === 'true') {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_DRIVE_ID', 'cloud record 需要 --drive-id <云端文件 id>');
  }
  const readback = String(md5 ?? '').trim().toLowerCase();
  if (!MD5_RE.test(readback)) {
    throw new VsError(EXIT_CODES.ERROR, 'BAD_MD5', `--md5 必须是 32 位十六进制（drive get 读回的 md5Checksum），收到：${String(md5)}`);
  }
  const film = readFilm(dir);
  const rel = toPosixRel(dir, file);
  const { files } = listDeliveryPackage(dir, { film });
  const entry = files.find((f) => f.path === rel);
  if (!entry) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'NOT_IN_DELIVERY', `${rel} 不在交付包里（cloud plan 列出的文件才归档）`, { file: rel });
  }
  assertDeliveryEgress(dir, rel, { env, configPath });

  const localMd5 = md5File(entry.abs);
  const localSize = lstatSync(entry.abs).size;
  const details = { file: rel, drive_id: cleanDriveId, md5_local: localMd5, md5_readback: readback, size_local: localSize };
  if (localMd5 !== readback) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'CLOUD_MISMATCH', `云端读回的 md5（${readback}）和本机（${localMd5}）不一致：${rel}`, details);
  }
  if (size !== undefined && size !== null && size !== '' && Number(size) !== localSize) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'CLOUD_MISMATCH', `云端读回的大小（${size}）和本机（${localSize}）不一致：${rel}`, { ...details, size_readback: Number(size) });
  }

  const record = {
    schema: 1,
    type: 'cloud',
    service: CLOUD_SERVICE,
    file: rel,
    size: localSize,
    md5: localMd5,
    sha256: sha256File(entry.abs),
    drive_id: cleanDriveId,
    md5_readback: readback,
    target_folder: cloudTargetFolder(film.codename),
    recorded_at: new Date().toISOString(),
  };
  appendRecord(dir, CLOUD_RECORDS_REL, record);
  return { ok: true, record };
}

// 一次写入整个交付包，避免混用不同版本的清单或只记到一半。
export function recordLocal(filmDir, { env = process.env, configPath } = {}) {
  const dir = resolve(filmDir);
  const g3 = verifyGate(dir, 'g3', { env, configPath, checkScope: true });
  if (g3.payload.archive !== 'local') {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'LOCAL_NOT_APPROVED', '关卡 3 未签只留本机');
  }
  const covered = new Set(g3.payload.files.map((f) => f.path));
  const { files } = listDeliveryPackage(dir);
  if (!files.length) throw new VsError(EXIT_CODES.CHECK_FAILED, 'DELIVERY_EMPTY', '交付包为空');
  const entries = files.map(({ path, abs }) => {
    if (!covered.has(path)) throw new VsError(EXIT_CODES.RULE_REJECTED, 'NOT_COVERED', `关卡 3 未覆盖 ${path}`);
    if (lstatSync(abs).nlink > 1) throw new VsError(EXIT_CODES.RULE_REJECTED, 'HARDLINK_FORBIDDEN', `交付文件不能是硬链接：${path}`);
    return { path, md5: md5File(abs) };
  });
  const record = { schema: 1, type: 'local', version: g3.version, files: entries, recorded_at: new Date().toISOString() };
  appendRecord(dir, LOCAL_RECORDS_REL, record);
  return { ok: true, ...record };
}

function appendRecord(dir, rel, record) {
  const target = join(ensureRealDir(dir, dirname(rel)), rel.split('/').at(-1));
  let fd;
  try {
    // O_NOFOLLOW：记录文件是软链（含悬空软链）时直接失败，不跟着写到片子目录外。
    fd = openSync(target, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | (fsConstants.O_NOFOLLOW || 0), 0o644);
  } catch (err) {
    if (err?.code === 'ELOOP' || err?.code === 'EMLINK') {
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'SYMLINK_FORBIDDEN', `${rel} 不能是软链`);
    }
    throw err;
  }
  try {
    // 硬链接 O_NOFOLLOW 拦不住：打开后看真实文件，不是普通文件或链接数大于 1 就不写（和 approvals.mjs 同口径）。
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink > 1) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'HARDLINK_FORBIDDEN',
        `${rel} 必须是普通文件且不能是硬链接（nlink=${st.nlink}），拒绝写入`,
        { path: rel, nlink: st.nlink },
      );
    }
    writeSync(fd, `${JSON.stringify(record)}\n`);
  } finally {
    closeSync(fd);
  }
}

// 每个产物单独核收，失败只影响引用它的镜组。恢复时仍按当前时钟重验。
export function studioReference(order, { owner, version, usage, sha256, now, receiver }, checkReceipt) {
  const scope = order?.scope;
  if (!scope || scope.owner !== owner || scope.version !== version || scope.usage !== usage ||
      scope.connection !== receiver.connection || scope.instance !== receiver.instance ||
      scope.capability !== receiver.capability || scope.items?.length !== 1 ||
      scope.items[0].sha256 !== sha256) throw new Error(usage + ' 云端授权范围不符');
  const result = checkReceipt({ orderId: order.orderId, scope, receipts: order.receipts, now });
  if (result.ok !== true || result.usage !== usage || result.refs?.length !== 1) {
    throw new Error(usage + ' 逐件云端验存失败 ' + result.blocked.join('，'));
  }
  return { ref: result.refs[0].ref, bytes: scope.items[0].bytes, sha256 };
}
