// 云端归档：关卡 3 签名批准后，把交付包经 Cindy google-drive 插件传到云端硬盘，
// 读回 md5 后用 `cloud record` 比对写入 acceptance/cloud.jsonl（只追加）。
// 本模块不连任何外部服务：上传和读回由导演或 BUILD 用插件完成，这里只列清单、算本机 md5、比对和记账。
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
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

// 交付包 = 片子外传白名单里「发往 google-drive 且要关卡 3」的规则能匹配到的文件
// （模板默认 edit/delivery* 与 delivery/**）。母版、剪辑表和过程文件不上传。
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
  return patterns.length > 0 ? patterns : [...DEFAULT_DELIVERY_PATTERNS];
}

function walkFiles(rootDir, filmDir, { recursive }) {
  const out = [];
  const st = existsSync(rootDir) ? lstatSync(rootDir) : null;
  if (!st) return out;
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'DELIVERY_UNSAFE', `交付目录不能是软链或普通文件：${toPosixRel(filmDir, rootDir)}`);
  }
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue; // .gitignore、.DS_Store、合成时的隐藏临时文件
    const abs = join(rootDir, entry.name);
    if (entry.isSymbolicLink()) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'DELIVERY_UNSAFE', `交付包里不能有软链：${toPosixRel(filmDir, abs)}`);
    }
    if (entry.isDirectory()) {
      if (recursive) out.push(...walkFiles(abs, filmDir, { recursive }));
      continue;
    }
    if (entry.isFile()) out.push(abs);
  }
  return out;
}

export function listDeliveryPackage(filmDir, { film = null } = {}) {
  const dir = resolve(filmDir);
  const doc = film || readFilm(dir);
  const patterns = deliveryPatterns(doc);
  const candidates = [
    ...walkFiles(join(dir, 'edit'), dir, { recursive: false }),
    ...walkFiles(join(dir, 'delivery'), dir, { recursive: true }),
  ];
  const files = candidates
    .map((abs) => ({ abs, path: toPosixRel(dir, abs) }))
    .filter((f) => patterns.some((p) => globMatch(p, f.path)))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { patterns, files };
}

export function readCloudRecords(filmDir) {
  const p = join(resolve(filmDir), CLOUD_RECORDS_REL);
  if (!existsSync(p)) return [];
  const out = [];
  const lines = readFileSync(p, 'utf8').split(/\r?\n/);
  lines.forEach((line, idx) => {
    if (!line.trim()) return;
    try {
      out.push(JSON.parse(line));
    } catch {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'CLOUD_RECORDS_CORRUPT', `${CLOUD_RECORDS_REL} 第 ${idx + 1} 行不是合法 JSON`);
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
  return checkEgress(filmDir, { asset: relPath, service: CLOUD_SERVICE, env, configPath });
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
  const target = join(dir, CLOUD_RECORDS_REL);
  mkdirSync(join(dir, 'acceptance'), { recursive: true });
  if (existsSync(target) && lstatSync(target).isSymbolicLink()) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'SYMLINK_FORBIDDEN', `${CLOUD_RECORDS_REL} 不能是软链`);
  }
  appendFileSync(target, `${JSON.stringify(record)}\n`, 'utf8');
  return { ok: true, record };
}
