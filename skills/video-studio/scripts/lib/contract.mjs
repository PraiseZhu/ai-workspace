import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { inflateSync } from 'node:zlib';
import {
  findShot,
  LEGACY_MIGRATION_MARKER,
  readLegacyMigration,
  readFilm,
  readJsonFile,
  readShots,
  sha256Buffer,
  sha256Json,
} from './film.mjs';
import { openingCharacters } from './approvals.mjs';
import { EXIT_CODES, VsError, resolveSeriesBiblePath } from './paths.mjs';

export function loadBible(filmDir, film, { biblePath, env = process.env, configPath, requireBible = false } = {}) {
  const dir = resolve(filmDir);
  if (biblePath) {
    const abs = resolve(biblePath);
    return { path: abs, data: readJsonFile(abs, '设定卡 bible.json') };
  }
  const localBible = join(dir, 'bible.json');
  if (existsSync(localBible)) {
    return { path: localBible, data: readJsonFile(localBible, '设定卡 bible.json') };
  }
  if (film?.series) {
    let seriesBiblePath = null;
    try {
      seriesBiblePath = resolveSeriesBiblePath(film.series, { env, configPath });
    } catch (error) {
      if (requireBible) throw error;
      return null;
    }
    if (existsSync(seriesBiblePath)) {
      return { path: seriesBiblePath, data: readJsonFile(seriesBiblePath, '系列设定卡 bible.json') };
    }
  }
  if (requireBible) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'REF_NOT_IN_BIBLE',
      '找不到设定卡 bible.json，无法校验参考图白名单',
    );
  }
  return null;
}

function collectShaEntries(list, targetSet) {
  if (!Array.isArray(list)) return;
  for (const entry of list) {
    if (typeof entry === 'string' && /^[0-9a-f]{64}$/i.test(entry.trim())) {
      targetSet.add(entry.trim().toLowerCase());
    } else if (entry && typeof entry === 'object') {
      for (const field of ['sha256', 'ref_sha256', 'hash']) {
        if (typeof entry[field] === 'string' && /^[0-9a-f]{64}$/i.test(entry[field].trim())) {
          targetSet.add(entry[field].trim().toLowerCase());
        }
      }
      collectShaEntries(entry.approved_refs, targetSet);
      collectShaEntries(entry.refs, targetSet);
      collectShaEntries(entry.crops, targetSet);
    }
  }
}

export function extractBibleRefShas(bible) {
  const shas = new Set();
  if (!bible || typeof bible !== 'object') return shas;
  collectShaEntries(bible.approved_refs, shas);
  collectShaEntries(bible.refs, shas);
  collectShaEntries(bible.style_refs, shas);
  if (Array.isArray(bible.characters)) {
    collectShaEntries(bible.characters, shas);
  } else if (bible.characters && typeof bible.characters === 'object') {
    collectShaEntries(Object.values(bible.characters), shas);
  }
  return shas;
}

function normalizeContractItem(raw, fallbackId, defaultKind = 'must', defaultDetector = 'vision') {
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text) return null;
    return {
      id: fallbackId,
      kind: defaultKind,
      detector: defaultDetector,
      text,
      question:
        defaultKind === 'never'
          ? `画面是否存在以下禁止项：${text}？`
          : `画面是否满足以下要求：${text}？`,
    };
  }
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || fallbackId).trim();
  const kind = raw.kind === 'never' ? 'never' : 'must';
  const detector = raw.detector === 'program' ? 'program' : 'vision';
  const text = String(raw.text || raw.rule || raw.question || id).trim();
  const question = String(
    raw.question ||
      (kind === 'never' ? `画面是否存在以下禁止项：${text}？` : `画面是否满足以下要求：${text}？`),
  ).trim();
  return { id, kind, detector, text, question };
}

function addItemsFromSource(list, prefix, defaultKind, defaultDetector, itemMap) {
  if (!Array.isArray(list)) return;
  list.forEach((raw, idx) => {
    const item = normalizeContractItem(raw, `${prefix}.${idx + 1}`, defaultKind, defaultDetector);
    if (item) {
      itemMap.set(item.id, item);
    }
  });
}

// 只在设定层展开并列禁止项。先保留全部自定义编号，避免拆项覆盖另一条原规则。
function expandSettingBans(itemMap, shotItems = new Map(), mustKeep = []) {
  const ids = new Set([...itemMap.keys(), ...shotItems.keys()]);
  const items = [...itemMap.values()];
  itemMap.clear();
  for (const item of items) {
    if (item.kind !== 'never' || !item.text.includes('、')) {
      itemMap.set(item.id, item);
      continue;
    }
    const parts = item.text.replace(/。$/, '').split('、')
      .map(part => part.trim().replace(/^禁止[：:]?\s*/, ''));
    if (parts.some(part => !part)) {
      itemMap.set(item.id, item);
      continue;
    }
    parts.forEach((text, index) => {
      let id = `${item.id}.${index + 1}`;
      while (ids.has(id)) id += '.part';
      ids.add(id);
      const part = normalizeContractItem(text, id, 'never', item.detector);
      if (text.includes('额外伙伴') && mustKeep.length) {
        part.question = `本镜必保项原文为「${mustKeep.join('；')}」。仅限其中明确要求保留的角色和伙伴，除此之外，画面是否存在以下禁止项：${text}？未写明伙伴时不豁免，其他镜头的伙伴、新个体或重复出现均算额外伙伴。`;
      }
      itemMap.set(id, { ...part, source: item.id });
    });
  }
}

const SHA256_RE = /^[a-f0-9]{64}$/i;
const SAFE_CHAR_ID_RE = /^[A-Za-z0-9._-]+$/;

// 正式验片和「像本人」考卷共用同一句对照图规则：考试测的就是正式验片能力。
export const CHARACTER_REF_RULE =
  '包内 ref-<角色id>-<序号>.png 是已登记的角色对照图（不印编号），只作对照，不是条目，不用抄编号、不用作答，也不算缺陷。判断目标角色是否像本人时，对照该角色的对照图与角色设定逐项核对五官、脸型与年龄感。';

function normalizeRelPosix(p) {
  return String(p ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/\/+/g, '/');
}

function iterateCharacterEntries(rawChars) {
  if (Array.isArray(rawChars)) {
    return rawChars
      .filter((char) => char && typeof char === 'object')
      .map((char, index) => ({ index, mapKey: null, char }));
  }
  if (rawChars && typeof rawChars === 'object') {
    return Object.entries(rawChars)
      .filter(([, char]) => char && typeof char === 'object')
      .map(([mapKey, char], index) => ({ index, mapKey, char }));
  }
  return [];
}

function buildCharacterCatalog(film, bible) {
  const entries = [];
  const byId = new Map();
  const byName = new Map();

  const registerName = (name, entry) => {
    if (!name) return;
    const list = byName.get(name) || [];
    if (!list.includes(entry)) list.push(entry);
    byName.set(name, list);
  };

  const appendRawRefs = (entry, char) => {
    for (const refs of [char.refs, char.approved_refs]) {
      if (!Array.isArray(refs)) continue;
      for (const ref of refs) {
        if (!ref || typeof ref !== 'object') continue;
        const file = ref.file ?? ref.path;
        if (typeof file !== 'string' || !file.trim()) continue;
        const rawSha = ref.sha256 ?? ref.ref_sha256 ?? ref.hash;
        if (rawSha === undefined || rawSha === null) continue;
        entry.rawRefs.push({ file: file.trim(), sha256: String(rawSha).trim(), region: ref.region });
      }
    }
  };

  const allRaw = [];
  for (const rawChars of [bible?.characters, film?.characters]) {
    for (const item of iterateCharacterEntries(rawChars)) {
      allRaw.push(item);
    }
  }

  // 两阶段合并：先建所有带显式 id 的角色，再把无 id 的同名条目合并到唯一同名角色，避免先读设定卡时把名字占成独立 id。
  const nameOnly = [];
  for (const { mapKey, char } of allRaw) {
    const rawId = typeof char.id === 'string' && char.id.trim()
      ? char.id.trim()
      : (typeof mapKey === 'string' && mapKey.trim() ? mapKey.trim() : '');
    const rawName = typeof char.name === 'string' && char.name.trim() ? char.name.trim() : '';
    if (!rawId && !rawName) continue;
    if (!rawId) {
      nameOnly.push({ rawName, char });
      continue;
    }
    let entry = byId.get(rawId);
    if (!entry) {
      entry = {
        id: rawId,
        name: rawName || rawId,
        explicitName: Boolean(rawName),
        rawRefs: [],
      };
      entries.push(entry);
      byId.set(rawId, entry);
    } else if (rawName && !entry.explicitName) {
      entry.name = rawName;
      entry.explicitName = true;
    }
    if (rawName) registerName(rawName, entry);
    appendRawRefs(entry, char);
  }

  for (const { rawName, char } of nameOnly) {
    const matches = byName.get(rawName) || [];
    if (matches.length === 1) {
      appendRawRefs(matches[0], char);
      continue;
    }
    if (matches.length > 1) {
      // 多个显式 id 共用同一角色名，保留歧义，不擅自归并。
      continue;
    }
    let entry = byId.get(rawName);
    if (!entry) {
      entry = {
        id: rawName,
        name: rawName,
        explicitName: true,
        rawRefs: [],
      };
      entries.push(entry);
      byId.set(rawName, entry);
      registerName(rawName, entry);
    }
    appendRawRefs(entry, char);
  }

  return { entries, byId, byName };
}

function lookupCharacterInCatalog(catalog, query) {
  const raw = typeof query === 'string'
    ? query.trim()
    : (query && typeof query === 'object' ? String(query.id ?? query.name ?? '').trim() : '');
  if (!raw) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'MISSING_CHARACTER', '目标角色不能为空');
  }
  const byIdHit = catalog.byId.get(raw);
  if (byIdHit) return byIdHit;
  const nameHits = catalog.byName.get(raw) || [];
  if (nameHits.length === 1) return nameHits[0];
  if (nameHits.length > 1) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'AMBIGUOUS_CHARACTER',
      `角色名不唯一，请改用角色 id：${raw}`,
      { character: raw, candidates: nameHits.map((e) => e.id) },
    );
  }
  throw new VsError(
    EXIT_CODES.RULE_REJECTED,
    'UNKNOWN_CHARACTER',
    `片子设定卡与 film.json 中找不到角色：${raw}`,
    { character: raw },
  );
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_COLOR_CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const PNG_NON_TEXT_SAFE_CHUNKS = new Set([
  'IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'cHRM', 'gAMA', 'iCCP', 'sBIT', 'sRGB', 'bKGD', 'hIST', 'pHYs', 'sPLT', 'tIME',
]);
const LEAK_KEYWORD_RE = /^(?:source|file|filename|filepath|path|origin|src|exam[_-]?item|has[_-]?defect)$/i;
const LEAK_TEXT_RE = /\b(?:has_defect|exam_item|g0_reference|ruling_drift|character_drift)\b|(?:^|[\s"'=:\0])(?:refs|g0-pack|shots|characters|board|qc|cast|review|assets\/exam)\/[^\s"'<>\0]+|(?:\/Users\/|\/home\/|\/private\/|\/tmp\/|[A-Za-z]:\\)|[^\s"'<>\\/]+\/[^\s"'<>]+\.(?:png|jpe?g|webp|gif|bmp|tiff?)\b/i;

function checkMetadataLeak(chunkType, keyword, text, rawFile, relPosix, excludedFileSet) {
  const combined = `${keyword}\n${text}`;
  const lowerRel = relPosix.toLowerCase();
  const lowerCombined = combined.toLowerCase();
  if (
    LEAK_KEYWORD_RE.test(keyword) ||
    (lowerRel && lowerCombined.includes(lowerRel)) ||
    LEAK_TEXT_RE.test(text) ||
    [...excludedFileSet].some((f) => f && lowerCombined.includes(f.toLowerCase()))
  ) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'CHARACTER_REF_METADATA_LEAK',
      `角色参考图包含可能泄露来源路径或考题信息的元数据（${chunkType}${keyword ? `:${keyword}` : ''}），请先清理图片元数据并重新登记：${rawFile}`,
      { file: rawFile, chunk: chunkType, keyword },
    );
  }
}

function checkBinaryMetadataLeak(chunkType, buf, rawFile, relPosix, excludedFileSet) {
  if (!buf || buf.length === 0) return;
  const candidates = [buf.toString('utf8'), buf.toString('latin1'), buf.toString('utf16le')];
  if (buf.length >= 2) {
    const swapped = Buffer.alloc(buf.length - (buf.length % 2));
    for (let i = 0; i < swapped.length; i += 2) {
      swapped[i] = buf[i + 1];
      swapped[i + 1] = buf[i];
    }
    candidates.push(swapped.toString('utf16le'));
  }
  for (const text of candidates) {
    checkMetadataLeak(chunkType, '', text, rawFile, relPosix, excludedFileSet);
  }
}

function validatePngRefBytes(bytes, rawFile, relPosix, excludedFileSet) {
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  let interlace = 0;
  let seenIhdr = false;
  let seenIend = false;
  const idats = [];

  while (pos + 12 <= bytes.length) {
    const len = bytes.readUInt32BE(pos);
    const type = bytes.toString('ascii', pos + 4, pos + 8);
    const dataStart = pos + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > bytes.length) {
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'CHARACTER_REF_INVALID_IMAGE', `角色参考图 PNG 块截断损坏：${rawFile}`, { file: rawFile });
    }
    const data = bytes.subarray(dataStart, dataEnd);
    if (!seenIhdr) {
      if (type !== 'IHDR' || len !== 13) {
        throw new VsError(EXIT_CODES.RULE_REJECTED, 'CHARACTER_REF_INVALID_IMAGE', `角色参考图 PNG 缺少有效 IHDR：${rawFile}`, { file: rawFile });
      }
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      const compression = data[10];
      const filter = data[11];
      interlace = data[12];
      if (
        width <= 0 ||
        height <= 0 ||
        !(colorType in PNG_COLOR_CHANNELS) ||
        ![1, 2, 4, 8, 16].includes(bitDepth) ||
        compression !== 0 ||
        filter !== 0 ||
        (interlace !== 0 && interlace !== 1)
      ) {
        throw new VsError(EXIT_CODES.RULE_REJECTED, 'CHARACTER_REF_INVALID_IMAGE', `角色参考图 PNG 参数无效：${rawFile}`, { file: rawFile });
      }
      seenIhdr = true;
    } else if (type === 'IDAT') {
      idats.push(data);
    } else if (type === 'tEXt') {
      const nul = data.indexOf(0);
      const keyword = nul >= 0 ? data.toString('latin1', 0, nul) : '';
      const text = nul >= 0 ? data.toString('utf8', nul + 1) : data.toString('utf8');
      checkMetadataLeak(type, keyword, text, rawFile, relPosix, excludedFileSet);
    } else if (type === 'zTXt') {
      const nul = data.indexOf(0);
      if (nul < 0 || nul + 2 > data.length) {
        throw new VsError(EXIT_CODES.RULE_REJECTED, 'CHARACTER_REF_INVALID_IMAGE', `角色参考图 PNG zTXt 块损坏：${rawFile}`, { file: rawFile });
      }
      const keyword = data.toString('latin1', 0, nul);
      let text;
      try {
        text = inflateSync(data.subarray(nul + 2)).toString('utf8');
      } catch {
        throw new VsError(EXIT_CODES.RULE_REJECTED, 'CHARACTER_REF_INVALID_IMAGE', `角色参考图 PNG zTXt 解压失败：${rawFile}`, { file: rawFile });
      }
      checkMetadataLeak(type, keyword, text, rawFile, relPosix, excludedFileSet);
    } else if (type === 'iTXt') {
      const nul1 = data.indexOf(0);
      if (nul1 < 0 || nul1 + 3 > data.length) {
        throw new VsError(EXIT_CODES.RULE_REJECTED, 'CHARACTER_REF_INVALID_IMAGE', `角色参考图 PNG iTXt 块损坏：${rawFile}`, { file: rawFile });
      }
      const keyword = data.toString('latin1', 0, nul1);
      const compFlag = data[nul1 + 1];
      const nul2 = data.indexOf(0, nul1 + 3);
      const nul3 = nul2 >= 0 ? data.indexOf(0, nul2 + 1) : -1;
      if (nul3 < 0) {
        throw new VsError(EXIT_CODES.RULE_REJECTED, 'CHARACTER_REF_INVALID_IMAGE', `角色参考图 PNG iTXt 块损坏：${rawFile}`, { file: rawFile });
      }
      const payload = data.subarray(nul3 + 1);
      let text;
      try {
        text = (compFlag === 1 ? inflateSync(payload) : payload).toString('utf8');
      } catch {
        throw new VsError(EXIT_CODES.RULE_REJECTED, 'CHARACTER_REF_INVALID_IMAGE', `角色参考图 PNG iTXt 解压失败：${rawFile}`, { file: rawFile });
      }
      checkMetadataLeak(type, keyword, text, rawFile, relPosix, excludedFileSet);
    } else if (type === 'IEND') {
      seenIend = true;
      break;
    } else if (!PNG_NON_TEXT_SAFE_CHUNKS.has(type)) {
      // eXIf 及任何非像素/非配色辅助块均做原始字节与 UTF-16 文本扫描，拦截隐藏来源路径或考题信息。
      checkBinaryMetadataLeak(type, data, rawFile, relPosix, excludedFileSet);
    }
    pos = dataEnd + 4;
  }

  if (!seenIhdr || !seenIend || idats.length === 0) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'CHARACTER_REF_INVALID_IMAGE', `角色参考图 PNG 结构不完整：${rawFile}`, { file: rawFile });
  }
  let rawPixels;
  try {
    rawPixels = inflateSync(Buffer.concat(idats));
  } catch {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'CHARACTER_REF_INVALID_IMAGE', `角色参考图 PNG 像素数据解码失败：${rawFile}`, { file: rawFile });
  }
  if (interlace === 0) {
    const channels = PNG_COLOR_CHANNELS[colorType];
    const rowBytes = Math.ceil((width * channels * bitDepth) / 8);
    const stride = 1 + rowBytes;
    const expectedLen = height * stride;
    if (rawPixels.length !== expectedLen) {
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'CHARACTER_REF_INVALID_IMAGE', `角色参考图 PNG 像素尺寸不符：${rawFile}`, { file: rawFile });
    }
    for (let y = 0; y < height; y += 1) {
      if (rawPixels[y * stride] > 4) {
        throw new VsError(EXIT_CODES.RULE_REJECTED, 'CHARACTER_REF_INVALID_IMAGE', `角色参考图 PNG 滤镜类型无效：${rawFile}`, { file: rawFile });
      }
    }
  } else {
    decodeStaticImageWithFfmpeg(bytes, '.png', rawFile);
  }
}

function withReferenceFile(bytes, ext, run) {
  const dir = mkdtempSync(join(tmpdir(), 'vs-ref-decode-'));
  try {
    const tmpFile = join(dir, `ref${ext}`);
    writeFileSync(tmpFile, bytes);
    return run(tmpFile);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function decodeStaticImageWithFfmpeg(bytes, ext, rawFile) {
  withReferenceFile(bytes, ext, tmpFile => {
    const res = spawnSync(
      'ffmpeg',
      ['-nostdin', '-v', 'error', '-xerror', '-i', tmpFile, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'],
      { stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 },
    );
    if (res.error || res.signal || res.status !== 0 || !Buffer.isBuffer(res.stdout) || res.stdout.length === 0) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'CHARACTER_REF_INVALID_IMAGE',
        `角色参考图像素解码失败或文件已截断：${rawFile}`,
        { file: rawFile },
      );
    }
  });
}

function validateRefImageBytes(bytes, rawFile, relPosix, excludedFileSet) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 12) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'CHARACTER_REF_INVALID_IMAGE', `角色参考图不是有效的静态图片：${rawFile}`, { file: rawFile });
  }
  if (bytes.subarray(0, 8).equals(PNG_SIG)) {
    validatePngRefBytes(bytes, rawFile, relPosix, excludedFileSet);
    return;
  }
  const header = bytes.toString('latin1', 0, 12);
  let ext = null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    ext = '.jpg';
    // 扫描 JPEG 的 COM 与 APP1–APP15 元数据段
    let pos = 2;
    while (pos + 2 <= bytes.length) {
      if (bytes[pos] !== 0xff) break;
      while (pos < bytes.length && bytes[pos] === 0xff) pos += 1;
      if (pos >= bytes.length) break;
      const marker = bytes[pos++];
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (pos + 2 > bytes.length) break;
      const segLen = bytes.readUInt16BE(pos);
      if (segLen < 2 || pos + segLen > bytes.length) break;
      const seg = bytes.subarray(pos + 2, pos + segLen);
      if (marker === 0xfe || (marker >= 0xe1 && marker <= 0xef)) {
        checkBinaryMetadataLeak(marker === 0xfe ? 'JPEG_COM' : `JPEG_APP${marker - 0xe0}`, seg, rawFile, relPosix, excludedFileSet);
      }
      pos += segLen;
    }
  } else if (/^RIFF[\s\S]{4}WEBP/.test(header)) {
    ext = '.webp';
    let pos = 12;
    while (pos + 8 <= bytes.length) {
      const fourcc = bytes.toString('ascii', pos, pos + 4);
      const len = bytes.readUInt32LE(pos + 4);
      const end = pos + 8 + len;
      if (end > bytes.length) break;
      if (fourcc === 'EXIF' || fourcc === 'XMP ') {
        checkBinaryMetadataLeak(`WEBP_${fourcc.trim()}`, bytes.subarray(pos + 8, end), rawFile, relPosix, excludedFileSet);
      }
      pos = end + (len % 2);
    }
  } else if (/^GIF8[79]a/.test(header)) {
    ext = '.gif';
    checkBinaryMetadataLeak('GIF', bytes, rawFile, relPosix, excludedFileSet);
  } else if (header.startsWith('BM')) {
    ext = '.bmp';
    const pixelOffset = bytes.length >= 14 ? Math.min(bytes.length, bytes.readUInt32LE(10)) : 0;
    const headEnd = Math.min(bytes.length, Math.max(4096, pixelOffset));
    checkBinaryMetadataLeak('BMP', bytes.subarray(0, headEnd), rawFile, relPosix, excludedFileSet);
    if (bytes.length > headEnd) {
      checkBinaryMetadataLeak('BMP_TAIL', bytes.subarray(Math.max(headEnd, bytes.length - 4096)), rawFile, relPosix, excludedFileSet);
    }
  } else if (/^(?:II\x2a\x00|MM\x00\x2a)/.test(header)) {
    ext = '.tif';
    checkBinaryMetadataLeak('TIFF', bytes, rawFile, relPosix, excludedFileSet);
  } else {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'CHARACTER_REF_INVALID_IMAGE', `角色参考图不是可解码的静态图片：${rawFile}`, { file: rawFile });
  }
  // 非 PNG 静态图统一对已校验字节做完整像素解码，截断或损坏文件直接拒出。
  decodeStaticImageWithFfmpeg(bytes, ext, rawFile);
}

function prepareCharacterRef(ref) {
  const {bytes,region} = ref;
  const invalid = () => new VsError(EXIT_CODES.RULE_REJECTED, 'INVALID_CHARACTER_REGION',
    '人物框须为图内整数像素区域，宽高大于零');
  if (!region || Array.isArray(region) || Object.keys(region).length !== 4) throw invalid();
  const {x,y,w,h} = region;
  if (![x,y,w,h].every(Number.isSafeInteger) || x < 0 || y < 0 || w <= 0 || h <= 0) throw invalid();
  // 普通 PNG 从已校验的 IHDR 判断边界，出包时由验片模块直接裁已验指纹的字节。
  if (bytes.subarray(0,8).equals(PNG_SIG)) {
    if (x + w > bytes.readUInt32BE(16) || y + h > bytes.readUInt32BE(20)) throw invalid();
    if (bytes[28] === 0 && (bytes[24] >= 8 || bytes[25] === 3)) return ref;
  }
  // ffmpeg 会自动挪动越界起点，越界时将输出尺寸置零，让解码器拒绝该框。
  const filter = `format=rgba,crop='if(gte(iw,${x+w}),${w},0)':'if(gte(ih,${y+h}),${h},0)':${x}:${y}:exact=1`;
  // TIFF 解码需要可定位的输入。使用刚刚核验过的字节，不重新打开原文件。
  const result = withReferenceFile(bytes, '.img', tmpFile => spawnSync('ffmpeg', [
    '-nostdin','-v','error','-xerror','-noautorotate','-i',tmpFile,'-frames:v','1',
    '-map_metadata','-1','-vf',filter,'-c:v','png','-f','image2pipe','pipe:1',
  ], {maxBuffer:256*1024*1024}));
  const png = result.stdout;
  if (result.status !== 0 || !png || png.length < 24 ||
      png.readUInt32BE(16) !== w || png.readUInt32BE(20) !== h) throw invalid();
  return {...ref, cropped:png};
}

function readVerifiedFilmRef(filmDir, rawFile, rawSha, excludedFileSet = new Set()) {
  if (!SHA256_RE.test(rawSha)) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'CHARACTER_REF_SHA_MISMATCH',
      `角色参考图 sha256 格式无效：${rawFile}`,
      { file: rawFile },
    );
  }
  const expectedSha = rawSha.toLowerCase();
  if (isAbsolute(rawFile)) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'CHARACTER_REF_OUTSIDE',
      `角色参考图必须为片内相对路径：${rawFile}`,
      { file: rawFile },
    );
  }
  const dir = resolve(filmDir);
  const abs = resolve(dir, rawFile);
  const rel = relative(dir, abs);
  if (!rel || rel === '.' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'CHARACTER_REF_OUTSIDE',
      `角色参考图必须在片子目录内：${rawFile}`,
      { file: rawFile },
    );
  }
  let cur = dir;
  for (const segment of rel.split(sep)) {
    cur = join(cur, segment);
    let st;
    try {
      st = lstatSync(cur);
    } catch (error) {
      if (error?.code === 'ENOENT') {
        throw new VsError(
          EXIT_CODES.RULE_REJECTED,
          'CHARACTER_REF_MISSING',
          `找不到已登记的角色参考图：${rawFile}`,
          { file: rawFile },
        );
      }
      throw error;
    }
    if (st.isSymbolicLink()) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'CHARACTER_REF_SYMLINK',
        `角色参考图路径不能包含软链：${rawFile}`,
        { file: rawFile },
      );
    }
  }
  let fd;
  let bytes;
  try {
    fd = openSync(abs, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'CHARACTER_REF_INVALID',
        `角色参考图必须是普通文件：${rawFile}`,
        { file: rawFile },
      );
    }
    bytes = readFileSync(fd);
  } catch (error) {
    if (error instanceof VsError) throw error;
    if (error?.code === 'ELOOP') {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'CHARACTER_REF_SYMLINK',
        `角色参考图路径不能包含软链：${rawFile}`,
        { file: rawFile },
      );
    }
    if (error?.code === 'ENOENT') {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'CHARACTER_REF_MISSING',
        `找不到已登记的角色参考图：${rawFile}`,
        { file: rawFile },
      );
    }
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  const realDir = realpathSync(dir);
  const realAbs = realpathSync(abs);
  const realRel = relative(realDir, realAbs);
  if (!realRel || realRel === '..' || realRel.startsWith(`..${sep}`) || isAbsolute(realRel)) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'CHARACTER_REF_OUTSIDE',
      `角色参考图真实路径不在片子目录内：${rawFile}`,
      { file: rawFile },
    );
  }
  const actualSha = sha256Buffer(bytes);
  if (actualSha !== expectedSha) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'CHARACTER_REF_SHA_MISMATCH',
      `角色参考图指纹与登记不符：${rawFile}`,
      { file: rawFile, expected_sha256: expectedSha, actual_sha256: actualSha },
    );
  }
  const relPosix = normalizeRelPosix(rel);
  validateRefImageBytes(bytes, rawFile, relPosix, excludedFileSet);
  return {
    file: relPosix,
    abs,
    sha256: actualSha,
    bytes,
  };
}

function trySafeFilmFileSha(filmDir, relPosix) {
  if (!relPosix || isAbsolute(relPosix)) return null;
  const dir = resolve(filmDir);
  const abs = resolve(dir, relPosix);
  const rel = relative(dir, abs);
  if (!rel || rel === '.' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  let cur = dir;
  for (const segment of rel.split(sep)) {
    cur = join(cur, segment);
    try {
      if (lstatSync(cur).isSymbolicLink()) return null;
    } catch {
      return null;
    }
  }
  let fd;
  try {
    fd = openSync(abs, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    if (!fstatSync(fd).isFile()) return null;
    return sha256Buffer(readFileSync(fd));
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function resolveFilmCharacter(filmDir, characterQuery, opts = {}) {
  const dir = resolve(filmDir);
  const film = opts.film ?? readFilm(dir);
  const bible = opts.bible !== undefined ? opts.bible : (loadBible(dir, film, opts)?.data || null);
  const catalog = buildCharacterCatalog(film, bible);
  const entry = lookupCharacterInCatalog(catalog, characterQuery);
  return { id: entry.id, name: entry.name };
}

// 两阶段批量解析角色对照图：先校验全部目标角色的登记图并汇总全局剔除指纹（含片内同源文件的等字节副本），再统一过滤每个角色。
export function resolveCharacterReferencesBatch(
  filmDir,
  characterQueries,
  {
    film: filmOpt,
    bible: bibleOpt,
    biblePath,
    env = process.env,
    configPath,
    excludeShas = [],
    excludeFiles = [],
  } = {},
) {
  const dir = resolve(filmDir);
  const film = filmOpt ?? readFilm(dir);
  const bible = bibleOpt !== undefined
    ? bibleOpt
    : (loadBible(dir, film, { biblePath, env, configPath })?.data || null);
  const catalog = buildCharacterCatalog(film, bible);

  const excludedShaSet = new Set(
    [...excludeShas]
      .filter((s) => typeof s === 'string' && SHA256_RE.test(s.trim()))
      .map((s) => s.trim().toLowerCase()),
  );
  const excludedFileSet = new Set(
    [...excludeFiles]
      .filter((f) => typeof f === 'string' && f.trim())
      .map((f) => normalizeRelPosix(f)),
  );
  // 若来源路径在片内指向普通文件，先将其真实字节指纹纳入全局剔除集，拦住跨角色异名等字节副本。
  for (const relFile of excludedFileSet) {
    const sha = trySafeFilmFileSha(dir, relFile);
    if (sha) excludedShaSet.add(sha);
  }

  const orderedEntries = [];
  const seenIds = new Set();
  for (const query of characterQueries || []) {
    const entry = lookupCharacterInCatalog(catalog, query);
    if (seenIds.has(entry.id)) continue;
    seenIds.add(entry.id);
    orderedEntries.push(entry);
  }

  // 第一阶段：校验每个目标角色的全部登记图，若某图命中来源路径则将其 sha256 加入全局剔除集。
  const verifiedByEntry = new Map();
  for (const entry of orderedEntries) {
    const verified = entry.rawRefs.map(({file,sha256,region}) => {
      const ref = readVerifiedFilmRef(dir, file, sha256, excludedFileSet);
      return region === undefined ? ref : {...ref, region};
    });
    for (const ref of verified) {
      if (excludedFileSet.has(ref.file)) {
        excludedShaSet.add(ref.sha256);
      }
    }
    verifiedByEntry.set(entry.id, verified);
  }

  // 第二阶段：使用全局剔除集统一过滤每个角色并按 sha256 去重。
  return orderedEntries.map((entry) => {
    const verified = verifiedByEntry.get(entry.id) || [];
    const uniqueAllShas = new Set(verified.map((r) => r.sha256));
    const kept = [];
    const seenShas = new Set();
    // 同图也在设定卡登记时，优先使用 film.json 中已签的人物框，保留原排序。
    const framed = new Map(verified.filter(r => r.region !== undefined).map(r => [r.sha256,r]));
    for (const ref of verified) {
      if (excludedShaSet.has(ref.sha256) || excludedFileSet.has(ref.file)) continue;
      if (seenShas.has(ref.sha256)) continue;
      seenShas.add(ref.sha256);
      const target = framed.get(ref.sha256);
      kept.push(target ? prepareCharacterRef(target) : ref);
    }
    return {
      character: { id: entry.id, name: entry.name },
      refs: kept,
      total_registered: uniqueAllShas.size,
      excluded_count: uniqueAllShas.size - kept.length,
    };
  });
}

// 按角色 id 或名字从设定卡与 film.json 的 refs、approved_refs 取片内普通文件，校验 sha256 并按需剔除指定 sha256 与来源文件。
export function resolveCharacterReferences(filmDir, characterQuery, opts = {}) {
  return resolveCharacterReferencesBatch(filmDir, [characterQuery], opts)[0];
}

export function characterRefPackFilename(charId, index) {
  const raw = String(charId ?? '').trim();
  const safeId = raw && SAFE_CHAR_ID_RE.test(raw) && raw !== '.' && raw !== '..' && !raw.includes('..')
    ? raw
    : `${raw.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'char'}-${createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 8)}`;
  return `ref-${safeId}-${String(index).padStart(2, '0')}.png`;
}

// 考卷与正式验片共用同一套对照图复制函数：只有答案键记录原图和裁图的对应关系。
export function writeCharacterReferenceFiles(packDir, resolvedEntries = [], cropPng) {
  const packEntries = [];
  const keyEntries = [];
  const byCharacterId = new Map();
  const allFiles = [];

  for (const entry of resolvedEntries) {
    const { character, refs } = entry;
    const files = [];
    const keyFiles = [];
    for (const [idx, ref] of (refs || []).entries()) {
      const packFile = characterRefPackFilename(character.id, idx + 1);
      const bytes = ref.region ? (ref.cropped ?? cropPng(ref.bytes,ref.region)) : ref.bytes;
      const dest = join(packDir, packFile);
      const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);
      const fd = openSync(dest, flags, 0o644);
      try {
        writeFileSync(fd, bytes);
      } catch (error) {
        rmSync(dest, { force: true });
        throw error;
      } finally {
        closeSync(fd);
      }
      files.push(packFile);
      keyFiles.push({ file: packFile, source: ref.file, sha256: ref.sha256,
        ...(ref.region ? {region:ref.region, crop_sha256:sha256Buffer(bytes)} : {}) });
    }
    packEntries.push({ character: { id: character.id, name: character.name }, files });
    keyEntries.push({ character: { id: character.id, name: character.name }, files: keyFiles });
    byCharacterId.set(character.id, files);
    allFiles.push(...files);
  }

  return { packEntries, keyEntries, byCharacterId, allFiles };
}

export function formatFaceCloseupQuestion(refFiles = []) {
  if (!Array.isArray(refFiles) || refFiles.length === 0) {
    return FACE_CLOSEUP_ITEM.question;
  }
  return `主角脸部特写的五官、脸型与年龄感是否与设定卡及包内对照图（${refFiles.join('、')}）逐条一致？`;
}

function collectCharacterDesignEntries(film, bible) {
  const characters = new Map();
  for (const [source, list] of [['bible', bible?.characters], ['film.char', film?.characters]]) {
    if (!Array.isArray(list)) continue;
    for (const [index, char] of list.entries()) {
      const key = char.id || char.name || source + index;
      const entry = characters.get(key) ?? { refs: new Set() };
      entry.name ||= char.name;
      if (!entry.design && typeof char.design === 'string' && char.design.trim()) {
        entry.design = char.design.trim();
        entry.id = source + '.' + key + '.design';
      }
      for (const refs of [char.refs, char.approved_refs]) {
        if (!Array.isArray(refs)) continue;
        for (const ref of refs) {
          const file = ref?.file ?? ref?.path;
          if (typeof file === 'string' && file.trim() && /^[a-f0-9]{64}$/i.test(ref.sha256)) {
            entry.refs.add(file + '（SHA-256 ' + ref.sha256 + '）');
          }
        }
      }
      characters.set(key, entry);
    }
  }
  return characters;
}

// 迁入片常在两份文件中重复同一角色。设定卡优先，片子补足缺失的描述和参考图。
function addCharacterDesigns(film, bible, itemMap) {
  const characters = collectCharacterDesignEntries(film, bible);
  for (const [key, { name, id, design, refs }] of characters) {
    if (!design) continue;
    const text = (name || key) + '：' + design + (refs.size ? '。参考图：' + [...refs].join('、') : '');
    itemMap.set(id, normalizeContractItem(text, id));
  }
}

// 把包内对照图文件名同步到角色外形条目和 face.closeup 题面，避免在考题包或验片包中写出片外路径或被剔除的参考图路径。
export function rewriteDesignItemsForPack(items, film, bible, packRefFilesByCharId, allPackRefFiles = []) {
  if (!packRefFilesByCharId) return items;
  const catalog = buildCharacterCatalog(film, bible);
  const designs = collectCharacterDesignEntries(film, bible);
  const designByItemId = new Map();
  for (const [key, entry] of designs) {
    if (!entry.design || !entry.id) continue;
    let canonicalId = key;
    try {
      canonicalId = lookupCharacterInCatalog(catalog, key).id;
    } catch {
      // 无法映射到目录时保留原 key
    }
    designByItemId.set(entry.id, { key, canonicalId, name: entry.name, design: entry.design });
  }
  return items.map((item) => {
    if (!item) return item;
    if (item.id === FACE_CLOSEUP_ITEM.id) {
      return { ...item, question: formatFaceCloseupQuestion(allPackRefFiles) };
    }
    const meta = designByItemId.get(item.id);
    if (!meta) return item;
    const packFiles = packRefFilesByCharId.get(meta.canonicalId) || packRefFilesByCharId.get(meta.key) || [];
    const text = (meta.name || meta.key) + '：' + meta.design + (packFiles.length ? '。参考图：' + packFiles.join('、') : '');
    return normalizeContractItem(text, item.id);
  });
}

// 角色设定条目：来自设定卡（bible.json）和片子级画风、角色铁律，和具体镜头无关。
// 正式验片（buildShotContract → qc pack）和「像本人」考卷（exam pack）都调这一个函数，两边条目逐条相同。
function addCharacterSettingItems(film, bible, itemMap) {
  // 1. Series bible rules / traits
  if (bible) {
    addItemsFromSource(bible.items, 'bible.item', 'must', 'vision', itemMap);
    addItemsFromSource(bible.rules, 'bible.rule', 'must', 'vision', itemMap);
    addItemsFromSource(bible.traits, 'bible.trait', 'must', 'vision', itemMap);
    addItemsFromSource(bible.never, 'bible.never', 'never', 'vision', itemMap);
    if (Array.isArray(bible.characters)) {
      bible.characters.forEach((char, cIdx) => {
        const prefix = `bible.${char.id || `char${cIdx + 1}`}`;
        addItemsFromSource(char.traits, prefix, 'must', 'vision', itemMap);
        addItemsFromSource(char.iron_rules, `${prefix}.rule`, 'must', 'vision', itemMap);
        addItemsFromSource(char.never, `${prefix}.never`, 'never', 'vision', itemMap);
      });
    }
  }

  // 2. Film iron rules
  const ironRules = Array.isArray(film?.style?.iron_rules) ? film.style.iron_rules : [];
  addItemsFromSource(ironRules, 'film.iron_rule', 'must', 'vision', itemMap);
  addItemsFromSource(film?.style?.must, 'film.must', 'must', 'vision', itemMap);
  addItemsFromSource(film?.style?.never, 'film.never', 'never', 'vision', itemMap);

  if (Array.isArray(film?.characters)) {
    film.characters.forEach((char, cIdx) => {
      const prefix = `film.char.${char.id || char.name || cIdx + 1}`;
      addItemsFromSource(char.iron_rules, prefix, 'must', 'vision', itemMap);
    });
  }
  addCharacterDesigns(film, bible, itemMap);
  return ironRules;
}

// 脸部特写镜头多出的一条：五官、脸型与年龄感对照设定卡。
export const FACE_CLOSEUP_ITEM = Object.freeze({
  id: 'face.closeup',
  kind: 'must',
  detector: 'vision',
  text: '主角脸部特写须与设定卡一致并通过双人复核',
  question: '主角脸部特写的五官、脸型与年龄感是否与设定卡逐条一致？',
});

// 「像本人」考卷用的角色设定条目：与这部片子脸部特写镜头的正式验片同源、同顺序（看图类条目 + face.closeup）。
export function buildCharacterSettingItems(filmDir, opts = {}) {
  const dir = resolve(filmDir);
  const film = readFilm(dir);
  const loadedBible = loadBible(dir, film, opts);
  const bible = loadedBible?.data || null;
  const itemMap = new Map();
  addCharacterSettingItems(film, bible, itemMap);
  expandSettingBans(itemMap);
  itemMap.set(FACE_CLOSEUP_ITEM.id, { ...FACE_CLOSEUP_ITEM });
  return {
    film,
    bible,
    bible_path: loadedBible?.path || null,
    bible_sha256: bible ? sha256Json(bible) : null,
    items: Array.from(itemMap.values()).filter((item) => item.detector === 'vision'),
  };
}

export const SHOT_INTENT_ITEM = Symbol.for('video-studio.shot-intent-item');

function extractIntentionalText(raw) {
  if (typeof raw === 'string') return raw.trim();
  if (!raw || typeof raw !== 'object') return '';
  if (typeof raw.text === 'string' && raw.text.trim()) return raw.text.trim();
  if (typeof raw.reason === 'string' && raw.reason.trim()) return raw.reason.trim();
  return '';
}

function addShotIntentItems(shot, itemMap, { strictIntentIds = false } = {}) {
  const added = [];
  const pushIntentItem = (id, text) => {
    if (itemMap.has(id)) {
      if (strictIntentIds) {
        throw new VsError(
          EXIT_CODES.CHECK_FAILED,
          'CONTRACT_ID_CONFLICT',
          `镜头 ${shot.id} 的分镜意图条目编号 ${id} 与已有契约规则冲突，请调整自定义规则 id`,
          { shot: shot.id, id },
        );
      }
      return;
    }
    const item = {
      id,
      kind: 'must',
      detector: 'vision',
      text,
      question: `画面是否满足以下要求：${text}？`,
    };
    Object.defineProperty(item, SHOT_INTENT_ITEM, { value: true });
    added.push(item);
  };
  if (Array.isArray(shot.intentional)) {
    let seq = 0;
    for (const raw of shot.intentional) {
      const text = extractIntentionalText(raw);
      if (!text) continue;
      seq += 1;
      pushIntentItem(`shot.${shot.id}.intentional.${seq}`, text);
    }
  }
  const mode = String(shot.mode || '').trim().toUpperCase();
  if (mode === 'C' && typeof shot.camera === 'string') {
    const cameraText = shot.camera.trim();
    if (cameraText) {
      pushIntentItem(`shot.${shot.id}.camera`, cameraText);
    }
  }
  return added;
}

// 补登图供验片对照，不能使已有渲染、验片和返修记录失效。只替换用于生成
// 契约条目的 refs；角色文字、设定卡和镜头仍读取当前内容，出包仍使用完整登记。
function contractFilm(dir, film, opts) {
  if (!Array.isArray(film.characters) || !film.characters.some(c => c.refs?.length)) return film;
  const path = join(dir, LEGACY_MIGRATION_MARKER);
  const marker = lstatSync(path, {throwIfNoEntry:false});
  let initial;
  if (marker) {
    // 演练副本会写入模拟角色。没有补登修订时不引入新的整片指纹依赖。
    if (!marker.isFile() || marker.nlink !== 1) return film;
    const { revisions } = readJsonFile(path, LEGACY_MIGRATION_MARKER);
    if (!Array.isArray(revisions) || !revisions.some(rev => rev?.type === 'character-refs')) return film;
    const migration = readLegacyMigration(dir, {film, required:true});
    initial = migration.revisions.find(rev => rev.type === 'character-refs').previous_film.characters;
  } else {
    initial = openingCharacters(dir, opts);
  }
  if (!Array.isArray(initial)) return film;
  const withoutRegion = ({region, ...ref}) => ref;
  const byId = new Map(initial.map(c => [c.id, c]));
  const characters = film.characters.map(c => {
    const original = c.id && byId.get(c.id);
    const refs = original?.refs ?? [];
    // 只忽略末尾补登。删除、改写或重排原图仍需反映在契约中。
    if (!original || !Array.isArray(c.refs) || !Array.isArray(refs) || c.refs.length <= refs.length ||
        sha256Json(c.refs.slice(0,refs.length).map(withoutRegion)) !== sha256Json(refs.map(withoutRegion))) return c;
    return {...c, refs};
  });
  return {...film, characters};
}

export function buildShotContract(filmDir, shotId, opts = {}) {
  const dir = resolve(filmDir);
  const film = readFilm(dir);
  const shots = readShots(dir);
  const shot = findShot(shots, shotId);
  const loadedBible = loadBible(dir, film, opts);
  const bible = loadedBible?.data || null;

  const itemMap = new Map();

  // 1–2. 角色设定条目（设定卡 + 片子级铁律）
  const ironRules = addCharacterSettingItems(contractFilm(dir, film, opts), bible, itemMap);

  // 3. Shot-level rules & derived detectors
  const shotItems = new Map();
  addItemsFromSource(shot.must_keep, `shot.${shot.id}.must`, 'must', 'vision', shotItems);
  // 必保项可能只写名字。引用原文供验片核对，不按称呼猜测谁是伙伴。
  const mustKeep = [...shotItems.values()].filter(item => item.kind === 'must').map(item => item.text);
  addItemsFromSource(shot.never, `shot.${shot.id}.never`, 'never', 'vision', shotItems);
  expandSettingBans(itemMap, shotItems, mustKeep);
  for (const [id, item] of shotItems) itemMap.set(id, item);

  if (shot.hands_visible) {
    itemMap.set('hands.count', {
      id: 'hands.count',
      kind: 'never',
      detector: 'vision',
      text: '不得出现多余、缺失或畸形手指',
      question: '逐只数手指，写出位置和根数；是否存在多余、缺失或畸形手指？',
    });
  }

  if (shot.face_closeup) {
    itemMap.set(FACE_CLOSEUP_ITEM.id, { ...FACE_CLOSEUP_ITEM });
  }

  const props = Array.isArray(shot.props) ? shot.props : [];
  if (props.length > 0) {
    const propsText = props
      .map((p) => (typeof p === 'string' ? p : `${p.name || ''}${p.detail ? `(${p.detail})` : ''}`))
      .filter(Boolean)
      .join('、');
    itemMap.set('props.continuity', {
      id: 'props.continuity',
      kind: 'must',
      detector: 'vision',
      text: `服饰与道具保持连续：${propsText}`,
      question: `画面中的服饰与道具是否与契约列表一致（${propsText}）？`,
    });
  }

  if (shot.targets && (shot.targets.hero_image || shot.targets.avg_luma !== null || shot.targets.warmth_rb !== null)) {
    itemMap.set('ref_stats', {
      id: 'ref_stats',
      kind: 'must',
      detector: 'program',
      text: '平均亮度与冷暖 R/B 比在参考帧容差范围内',
      question: '画面平均亮度与冷暖 R/B 比是否落在参考帧容差内？',
    });
  }

  const requiredChain = Array.isArray(film.required_chain) ? film.required_chain : [];
  if (requiredChain.length > 0) {
    itemMap.set('chain.required', {
      id: 'chain.required',
      kind: 'must',
      detector: 'program',
      text: `必做后期链路完整：${requiredChain.join(' → ')}`,
      question: `输入关键帧是否已完成必做后期链路（${requiredChain.join(' → ')}）？`,
    });
  }

  // Ensure every contract has at least one baseline item if all lists were empty
  if (itemMap.size === 0) {
    itemMap.set('shot.baseline', {
      id: 'shot.baseline',
      kind: 'must',
      detector: 'program',
      text: `镜头 ${shot.id} 规格与片子设定一致`,
      question: `镜头 ${shot.id} 的画幅、帧率与时长是否符合 film.json 与 shots.json？`,
    });
  }

  // 本单上线前已写入的验片记录、契约指纹与返修计次按既有条目集合核验；
  // 新增的分镜意图（intentional、做法 C camera）仅用于新出验片包出题，不使旧记录失效或重置返修计次。
  const fingerprintItems = Array.from(itemMap.values());
  const intentItems = addShotIntentItems(shot, itemMap, { strictIntentIds: opts.strictIntentIds === true });
  const items = [...fingerprintItems, ...intentItems];
  const durationSec = Number(shot.duration_sec || 0);
  const actionBySec =
    typeof shot.action_by_sec === 'number' && Number.isFinite(shot.action_by_sec)
      ? shot.action_by_sec
      : Number((durationSec * 1.25).toFixed(2));

  const payload = {
    schema: 1,
    shot: shot.id,
    mode: shot.mode,
    frames: shot.frames || 'first_last',
    duration_sec: durationSec,
    action_by_sec: actionBySec,
    props,
    targets: shot.targets || null,
    iron_rules: ironRules,
    required_chain: requiredChain,
    bible_sha256: bible ? sha256Json(bible) : null,
    items,
  };

  if (shot.mode === 'C' || Array.isArray(shot.expected_events)) {
    payload.expected_events = Array.isArray(shot.expected_events) ? shot.expected_events : [];
  }

  const contractSha256 = sha256Json({ ...payload, items: fingerprintItems });
  return {
    ...payload,
    contract_sha256: contractSha256,
  };
}
