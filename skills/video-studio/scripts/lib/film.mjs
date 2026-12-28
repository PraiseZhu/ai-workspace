import { checkReceipt } from './remote-receipts.mjs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
// 循环引用安全：approvals.mjs 也引用本文件，但两边都只在函数里用对方的导出，模块顶层不调用。
import { hasProduction, verifyGate } from './approvals.mjs';
import { EXIT_CODES, SKILL_ROOT, VsError, newFilmPath } from './paths.mjs';
import { withStorageReservationSync } from './storage-preflight.mjs';

export const VALID_MODES = Object.freeze(['A', 'C']);
export const VALID_STATUSES = Object.freeze(['draft', 'active', 'delivered', 'closed']);

export const DEFAULT_EGRESS_ALLOWLIST = Object.freeze([
  { pattern: 'refs/photos/**', services: ['mivo'] },
  // AI 生成的设定图、关键帧、静帧发 Mivo 做下一步（真人照片只在 refs/photos/ 下，规则见 checkEgress）
  { pattern: 'characters/**', services: ['mivo'] },
  { pattern: 'shots/**', services: ['mivo'] },
  { pattern: 'renders/**', services: ['mivo'] },
  { pattern: 'edit/delivery*', services: ['google-drive'], requires_gate: 'g3' },
  { pattern: 'delivery/**', services: ['google-drive'], requires_gate: 'g3' },
  { pattern: 'series/**', services: ['google-drive'], requires_gate: 'g0' },
]);

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

export function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

export function sha256File(filePath) {
  return sha256Buffer(readFileSync(filePath));
}

export function sha256Json(value) {
  return sha256Buffer(Buffer.from(canonicalJson(value), 'utf8'));
}

export function readJsonFile(filePath, label = 'JSON 文件') {
  if (!existsSync(filePath)) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'FILE_NOT_FOUND', `找不到${label}：${filePath}`);
  }
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch (error) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'INVALID_JSON',
      `${label}不是合法 JSON（${filePath}）：${error.message}`,
    );
  }
}

export function writeJsonFile(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

export function readFilm(filmDir) {
  const dir = resolve(filmDir);
  return readJsonFile(join(dir, 'film.json'), 'film.json');
}

// 暂停独立于签批材料。快照只带时间区间，不泄露用户原话。
export function readPauses(dir) {
  let text;
  try {
    text = readFileSync(join(dir, 'pauses.jsonl'), 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    text = '';
  }
  let current = null;
  let preproductionResumed = false;
  const intervals = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const row = JSON.parse(line);
    const time = Date.parse(row.at);
    if (!Number.isFinite(time) || !['pause', 'resume'].includes(row.action) ||
        ![row.by, row.quote].every(v => typeof v === 'string' && v.trim())) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_PAUSE', '暂停记录损坏，请核对后再继续');
    }
    if (row.scope !== undefined) {
      if (row.action !== 'resume' || row.scope !== 'preproduction' || !current || preproductionResumed) {
        throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_PAUSE', '开拍前恢复记录无效，请核对后再继续');
      }
      preproductionResumed = true;
      continue;
    }
    preproductionResumed = false;
    if (row.action === 'pause') current ??= row;
    else if (current) {
      intervals.push([Date.parse(current.at), time]);
      current = null;
    }
  }
  return { current, intervals, preproduction_resumed: preproductionResumed };
}

export function recordPause(dir, action, { by, quote, scope }, now = Date.now()) {
  if (!['pause', 'resume'].includes(action) ||
      ![dir, by, quote].every(v => typeof v === 'string' && v.trim())) {
    throw new VsError(EXIT_CODES.ERROR, 'BAD_PAUSE', '需要 --film 片子目录 --by 记录人 --quote 用户原话');
  }
  readFilm(dir);
  if (scope !== undefined && (action !== 'resume' || scope !== 'preproduction')) {
    throw new VsError(EXIT_CODES.ERROR, 'BAD_PAUSE', '仅 resume 支持 --scope preproduction');
  }
  const { current, preproduction_resumed: limited } = readPauses(dir);
  if (limited && scope) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'PAUSE_STATE', '已恢复开拍前静态出图');
  }
  if (action === 'pause' ? current && !limited : !current) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'PAUSE_STATE', current ? '已经暂停' : '当前未暂停');
  }
  const at = new Date(now).toISOString();
  appendFileSync(join(dir, 'pauses.jsonl'), JSON.stringify({ action, at, by, quote, scope }) + '\n', { mode: 0o600 });
  return { ok: true, action, at, by, ...(scope && { scope }) };
}

export function readShots(filmDir) {
  const dir = resolve(filmDir);
  const parsed = readJsonFile(join(dir, 'shots.json'), 'shots.json');
  if (Array.isArray(parsed)) return parsed;
  if (parsed && Array.isArray(parsed.shots)) return parsed.shots;
  throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_SHOTS', 'shots.json 缺少 shots 数组');
}

export function findShot(shots, shotId) {
  const shot = shots.find((item) => item && item.id === shotId);
  if (!shot) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'SHOT_NOT_FOUND', `找不到镜头：${shotId}`);
  }
  return shot;
}

export function toPosixRel(baseDir, targetPath) {
  const base = resolve(baseDir);
  const abs = isAbsolute(targetPath) ? resolve(targetPath) : resolve(base, targetPath);
  const rel = relative(base, abs);
  return rel.replace(/\\/g, '/').replace(/^\.\//, '');
}

export function globMatch(pattern, target) {
  const normPattern = String(pattern).replace(/\\/g, '/').replace(/^\.\//, '');
  const normTarget = String(target).replace(/\\/g, '/').replace(/^\.\//, '');
  let regexStr = '^';
  for (let i = 0; i < normPattern.length; i += 1) {
    const ch = normPattern[i];
    if (ch === '*') {
      if (normPattern[i + 1] === '*') {
        if (normPattern[i + 2] === '/') {
          regexStr += '(?:.*/)?';
          i += 2;
        } else {
          regexStr += '.*';
          i += 1;
        }
      } else {
        regexStr += '[^/]*';
      }
    } else if (ch === '?') {
      regexStr += '[^/]';
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      regexStr += `\\${ch}`;
    } else {
      regexStr += ch;
    }
  }
  regexStr += '$';
  return new RegExp(regexStr).test(normTarget);
}

export function parseAspectRatio(aspect, resolution) {
  if (typeof aspect === 'string' && aspect.includes(':')) {
    const [w, h] = aspect.split(':').map(Number);
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
      return w / h;
    }
  }
  if (typeof resolution === 'string' && /[x×]/i.test(resolution)) {
    const [w, h] = resolution.split(/[x×]/i).map(Number);
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
      return w / h;
    }
  }
  throw new VsError(
    EXIT_CODES.CHECK_FAILED,
    'INVALID_ASPECT',
    `无法解析片子画幅：aspect=${aspect}, resolution=${resolution}`,
  );
}

function readPngSize(buf) {
  if (buf.length < 24) return null;
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  return null;
}

function readJpegSize(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 8 < buf.length) {
    if (buf[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < buf.length && buf[offset] === 0xff) offset += 1;
    if (offset >= buf.length) break;
    const marker = buf[offset++];
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > buf.length) break;
    const segLen = buf.readUInt16BE(offset);
    if (segLen < 2 || offset + segLen > buf.length) break;
    const isSof =
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc;
    if (isSof && offset + 7 <= buf.length) {
      const height = buf.readUInt16BE(offset + 3);
      const width = buf.readUInt16BE(offset + 5);
      return { width, height };
    }
    offset += segLen;
  }
  return null;
}

function readWebpSize(buf) {
  if (buf.length < 30) return null;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') {
    return null;
  }
  const chunk = buf.toString('ascii', 12, 16);
  if (chunk === 'VP8X' && buf.length >= 30) {
    const width = 1 + buf.readUIntLE(24, 3);
    const height = 1 + buf.readUIntLE(27, 3);
    return { width, height };
  }
  if (chunk === 'VP8 ' && buf.length >= 30) {
    const width = buf.readUInt16LE(26) & 0x3fff;
    const height = buf.readUInt16LE(28) & 0x3fff;
    return { width, height };
  }
  if (chunk === 'VP8L' && buf.length >= 25) {
    const bits = buf.readUInt32LE(21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >> 14) & 0x3fff) + 1;
    return { width, height };
  }
  return null;
}

export function readImageDimensions(filePath) {
  if (!existsSync(filePath)) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'FILE_NOT_FOUND', `找不到图片文件：${filePath}`);
  }
  const buf = readFileSync(filePath);
  const parsed = readPngSize(buf) || readJpegSize(buf) || readWebpSize(buf);
  if (parsed && parsed.width > 0 && parsed.height > 0) {
    return parsed;
  }
  const probe = spawnSync(
    'ffprobe',
    ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'json', filePath],
    { encoding: 'utf8' },
  );
  if (probe.status === 0) {
    try {
      const data = JSON.parse(probe.stdout);
      const stream = data?.streams?.[0];
      if (stream?.width > 0 && stream?.height > 0) {
        return { width: Number(stream.width), height: Number(stream.height) };
      }
    } catch {
      // fall through to error
    }
  }
  throw new VsError(EXIT_CODES.CHECK_FAILED, 'UNREADABLE_IMAGE', `无法读取图片尺寸：${filePath}`);
}

function slugifyCodename(input) {
  const cleaned = String(input ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'untitled-film';
}

const TEMPLATE_DIR = join(SKILL_ROOT, 'templates', 'film');

function ensureDirWithGitignore(projectDir, relDir) {
  const absDir = join(projectDir, relDir);
  if (!existsSync(absDir)) {
    mkdirSync(absDir, { recursive: true });
  }
  const tplGitignore = existsSync(join(TEMPLATE_DIR, relDir, 'gitignore.template'))
    ? join(TEMPLATE_DIR, relDir, 'gitignore.template')
    : join(TEMPLATE_DIR, relDir, '.gitignore');
  const destGitignore = join(absDir, '.gitignore');
  if (existsSync(tplGitignore) && !existsSync(destGitignore)) {
    copyFileSync(tplGitignore, destGitignore);
  }
}

export function initFilm({
  projectDir,
  title,
  codename,
  series = '',
  durationSec = 10,
  aspect = '16:9',
  fps = 24,
  resolution = '1920x1080',
  storage = null,
}) {
  let dir = resolve(projectDir);
  if (!existsSync(dir) || !statSync(dir).isDirectory() || !existsSync(join(dir, '.git'))) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'NOT_A_PROJECT',
      `目录不存在或不是 git 项目：${dir}`,
    );
  }
  if (existsSync(join(dir, 'film.json'))) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'ALREADY_FILM', `目录已是片子项目（已存在 film.json）：${dir}`);
  }
  if (!title || !String(title).trim()) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_TITLE', 'init 需要提供 --title');
  }

  const target = newFilmPath(dir, codename);
  const [resW, resH] = String(resolution || '1920x1080').split(/[x×]/i).map(Number);
  return withStorageReservationSync(
    target,
    {
      ...(storage || {}),
      filmDir: target,
      filmCodename: codename ? String(codename).trim() : slugifyCodename(basename(target)),
      taskKey: `init:${target}`,
      operation: 'init',
      estimateContext: {
        width: Number.isFinite(resW) && resW > 0 ? resW : 1920,
        height: Number.isFinite(resH) && resH > 0 ? resH : 1080,
        fps: Number(fps) || 24,
        durationSec: Number(durationSec) || 10,
      },
    },
    () => {
      if (target !== dir) {
        mkdirSync(target);
        dir = target;
      }
      const filmTpl = readJsonFile(join(TEMPLATE_DIR, 'film.json'), '模板 film.json');
      const shotsTpl = readJsonFile(join(TEMPLATE_DIR, 'shots.json'), '模板 shots.json');
      const edlTpl = readJsonFile(join(TEMPLATE_DIR, 'edit', 'edl.json'), '模板 edl.json');

      const film = {
        ...filmTpl,
        title: String(title).trim(),
        codename: codename ? String(codename).trim() : slugifyCodename(basename(dir)),
        series: String(series || '').trim(),
        duration_sec: Number(durationSec),
        aspect: String(aspect),
        fps: Number(fps),
        resolution: String(resolution),
      };

      const dirs = [
        'approvals',
        'approvals/requests',
        'prompts',
        'refs',
        'refs/photos',
        'characters',
        'shots',
        'renders',
        'audio',
        'edit',
        'qc',
        'review',
        'acceptance',
        'tmp',
      ];
      for (const d of dirs) {
        ensureDirWithGitignore(dir, d);
      }

      writeJsonFile(join(dir, 'film.json'), film);
      if (!existsSync(join(dir, 'shots.json'))) {
        writeJsonFile(join(dir, 'shots.json'), shotsTpl);
      }
      if (!existsSync(join(dir, 'edit', 'edl.json'))) {
        writeJsonFile(join(dir, 'edit', 'edl.json'), {
          ...edlTpl,
          fps: film.fps,
          resolution: film.resolution,
        });
      }
      if (!existsSync(join(dir, 'orders.jsonl'))) {
        writeFileSync(join(dir, 'orders.jsonl'), '', 'utf8');
      }
      const rootGitignore = join(dir, '.gitignore');
      const rootTplGitignore = existsSync(join(TEMPLATE_DIR, 'gitignore.template'))
        ? join(TEMPLATE_DIR, 'gitignore.template')
        : join(TEMPLATE_DIR, '.gitignore');
      if (!existsSync(rootGitignore) && existsSync(rootTplGitignore)) {
        copyFileSync(rootTplGitignore, rootGitignore);
      }

      return { ok: true, film_dir: dir, film };
    },
  );
}

// 冷暖口径：契约 targets.warmth_rb 和 qc-program 都按「比值」mean(R) / mean(B)。
// 拆解清单常见的是「差值」R − B（0–255 量级）。两种口径不能互相比。
export const WARMTH_UNITS = Object.freeze(['ratio', 'diff']);
// 真实画面的 R/B 比值落在 (0, 4] 里；负数或大于 4 只能是差值。
export const WARMTH_RATIO_MAX = 4;

function explicitWarmthUnit(value) {
  const v = String(value ?? '').trim().toLowerCase();
  if (['ratio', 'r/b', 'rb_ratio'].includes(v)) return 'ratio';
  if (['diff', 'r-b', 'r−b', 'rb_diff', 'difference'].includes(v)) return 'diff';
  return null;
}

// 一个冷暖数值属于哪种口径：显式写了单位按单位；没写时负数或大于 WARMTH_RATIO_MAX 判差值，其余按比值。
function hasDeclaredUnit(declaredUnit) {
  return declaredUnit !== null && declaredUnit !== undefined && String(declaredUnit).trim() !== '';
}

function assertKnownWarmthUnit(declaredUnit, where) {
  if (hasDeclaredUnit(declaredUnit) && !explicitWarmthUnit(declaredUnit)) {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_WARMTH_UNIT', `${where} 的 warmth_rb_unit 只能是 ratio|diff：${declaredUnit}`);
  }
}

// 写了认不出的单位（例如 kelvin、拼错的 dif）返回 'unknown'，不按数值猜成比值。
export function warmthUnitOf(value, declaredUnit = null) {
  const explicit = explicitWarmthUnit(declaredUnit);
  if (explicit) return explicit;
  if (hasDeclaredUnit(declaredUnit)) return 'unknown';
  const n = Number(value);
  if (value === null || value === undefined || value === '' || !Number.isFinite(n)) return null;
  return n < 0 || n > WARMTH_RATIO_MAX ? 'diff' : 'ratio';
}

// 拆解清单整份用同一种口径：显式写了 warmth_rb_unit 按它；否则只要有一镜的值只能是差值，整份按差值。
export function detectAssetListWarmthUnit(rawList, sourceShots) {
  if (!Array.isArray(rawList)) assertKnownWarmthUnit(rawList?.warmth_rb_unit, '拆解清单');
  const declared = !Array.isArray(rawList) ? explicitWarmthUnit(rawList?.warmth_rb_unit) : null;
  if (declared) return declared;
  const values = sourceShots
    .map((item) => item?.warmth_rb ?? item?.targets?.warmth_rb ?? null)
    .filter((v) => v !== null && v !== undefined && v !== '');
  if (values.length === 0) return null;
  return values.some((v) => warmthUnitOf(v) === 'diff') ? 'diff' : 'ratio';
}

function normalizeAdoptedShot(raw, index, prevEndSec, { warmthUnit = null } = {}) {
  const id = String(raw.id || `S${String(index + 1).padStart(2, '0')}`);
  const startSec = Number.isFinite(Number(raw.start_sec)) ? Number(raw.start_sec) : prevEndSec;
  const durationSec = Number.isFinite(Number(raw.duration_sec))
    ? Number(raw.duration_sec)
    : Number.isFinite(Number(raw.end_sec))
      ? Number((Number(raw.end_sec) - startSec).toFixed(3))
      : 4;
  const endSec = Number.isFinite(Number(raw.end_sec))
    ? Number(raw.end_sec)
    : Number((startSec + durationSec).toFixed(3));
  const mode = raw.mode && VALID_MODES.includes(raw.mode) ? raw.mode : 'A';

  const shot = {
    id,
    act: raw.act ?? 1,
    scene: raw.scene || `SC${String(raw.act ?? 1).padStart(2, '0')}`,
    start_sec: startSec,
    end_sec: endSec,
    duration_sec: durationSec,
    title: raw.title || id,
    shot_type: raw.shot_type || 'medium',
    camera: raw.camera || 'static',
    mode,
    frames: raw.frames || 'first_last',
    hands_visible: Boolean(raw.hands_visible ?? false),
    face_closeup: Boolean(raw.face_closeup ?? false),
    camera_move: Boolean(raw.camera_move ?? false),
    version: Number(raw.version ?? 1),
    owner: raw.owner || '',
    props: Array.isArray(raw.props) ? raw.props : [],
    must_keep: Array.isArray(raw.must_keep) ? raw.must_keep : [],
    intentional: Array.isArray(raw.intentional) ? raw.intentional : [],
    targets: {
      hero_image: raw.hero_image ?? raw.targets?.hero_image ?? '',
      ...(raw.targets?.last_image ? { last_image: raw.targets.last_image } : {}),
      avg_luma: raw.avg_luma ?? raw.targets?.avg_luma ?? null,
      warmth_rb: null,
      palette: Array.isArray(raw.palette)
        ? raw.palette
        : Array.isArray(raw.targets?.palette)
          ? raw.targets.palette
          : [],
    },
  };
  // 冷暖：比值口径才写进 targets.warmth_rb；差值口径另存 warmth_r_minus_b，不冒充比值。
  const rawWarmth = raw.warmth_rb ?? raw.targets?.warmth_rb ?? null;
  assertKnownWarmthUnit(raw.warmth_rb_unit ?? raw.targets?.warmth_rb_unit, `镜头 ${id}`);
  const shotUnit = explicitWarmthUnit(raw.warmth_rb_unit ?? raw.targets?.warmth_rb_unit) || warmthUnit || warmthUnitOf(rawWarmth);
  if (rawWarmth !== null && rawWarmth !== undefined && rawWarmth !== '') {
    if (shotUnit === 'diff') {
      shot.targets.warmth_r_minus_b = Number(rawWarmth);
    } else {
      shot.targets.warmth_rb = rawWarmth;
    }
  }
  if (Array.isArray(raw.sub_images)) {
    shot.sub_images = raw.sub_images;
  }
  if (mode === 'C' || Array.isArray(raw.expected_events)) {
    shot.expected_events = Array.isArray(raw.expected_events) ? raw.expected_events : [];
  }
  return shot;
}

export const LEGACY_MIGRATION_MARKER = 'legacy-migration.json';
export const LEGACY_MIGRATE_DIRS = Object.freeze([
  'approvals',
  'approvals/requests',
  'prompts',
  'refs',
  'refs/photos',
  'characters',
  'shots',
  'renders',
  'audio',
  'edit',
  'qc',
  'review',
  'acceptance',
  'tmp',
  'board',
  'cast',
]);

export function readLegacyMigration(filmDir, { film = null, required = false } = {}) {
  const dir = resolve(filmDir);
  const markerPath = join(dir, LEGACY_MIGRATION_MARKER);
  const st = lstatSync(markerPath, { throwIfNoEntry: false });
  if (!st) {
    if (required) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'LEGACY_MIGRATION_MISSING',
        `缺少旧片迁入标记：${LEGACY_MIGRATION_MARKER}`,
      );
    }
    return null;
  }
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'SYMLINK_FORBIDDEN',
      `${LEGACY_MIGRATION_MARKER} 不允许为符号链接、硬链接或非普通文件`,
    );
  }
  const doc = readJsonFile(markerPath, LEGACY_MIGRATION_MARKER);
  if (!doc || doc.schema !== 1 || doc.mode !== 'legacy-migrate') {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'INVALID_LEGACY_MIGRATION',
      `${LEGACY_MIGRATION_MARKER} 格式无效`,
    );
  }
  const filmPath = join(dir, 'film.json');
  const filmStat = lstatSync(filmPath, { throwIfNoEntry: false });
  if (!filmStat || filmStat.isSymbolicLink() || !filmStat.isFile()) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'SYMLINK_FORBIDDEN',
      'film.json 不存在或为符号链接',
    );
  }
  const filmDoc = film || readFilm(dir);
  if (typeof doc.codename !== 'string' || !doc.codename.trim() || doc.codename !== filmDoc.codename) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'INVALID_LEGACY_MIGRATION',
      `${LEGACY_MIGRATION_MARKER} 的代号（${String(doc.codename)}）与 film.json（${String(filmDoc.codename)}）不一致`,
    );
  }
  const actualFilmSha = sha256File(filmPath);
  if (typeof doc.film_sha256 !== 'string' || doc.film_sha256.toLowerCase() !== actualFilmSha) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'FILM_HASH_MISMATCH',
      `film.json 指纹与迁入标记不一致（标记 ${String(doc.film_sha256)}，当前 ${actualFilmSha}）`,
    );
  }
  const rules = doc.preserve_legacy_rules;
  const requiredRules = ['legacy_slots', 'legacy_egress', 'legacy_dual_qc'];
  if (
    !rules ||
    typeof rules !== 'object' ||
    Array.isArray(rules) ||
    rules.canary_version !== false ||
    requiredRules.some((key) => rules[key] !== true)
  ) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'INVALID_LEGACY_MIGRATION',
      `${LEGACY_MIGRATION_MARKER} 不得关闭旧名额、外传或双路验片保护（preserve_legacy_rules 必须保持 legacy_slots/legacy_egress/legacy_dual_qc=true 且 canary_version=false）`,
    );
  }
  return {
    ...doc,
    path: markerPath,
    sha256: sha256File(markerPath),
  };
}

export function migrateLegacyProject({ projectDir, check = false, storage = null }) {
  const dir = resolve(projectDir);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'NOT_A_PROJECT', `目标目录不存在：${dir}`);
  }
  const filmPath = join(dir, 'film.json');
  const filmStat = lstatSync(filmPath, { throwIfNoEntry: false });
  if (!filmStat) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'FILE_NOT_FOUND',
      `旧片迁入模式要求目标目录已有 film.json：${dir}`,
    );
  }
  if (filmStat.isSymbolicLink() || !filmStat.isFile()) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'SYMLINK_FORBIDDEN',
      `film.json 不允许为符号链接或非普通文件：${filmPath}`,
    );
  }

  const film = readFilm(dir);
  if (typeof film.codename !== 'string' || !film.codename.trim()) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'MISSING_FIELD', 'film.json 缺少合法的 codename');
  }

  const filmSha = sha256File(filmPath);
  const existingDirs = [];
  const missingDirs = [];
  for (const relDir of LEGACY_MIGRATE_DIRS) {
    const absDir = join(dir, relDir);
    const st = lstatSync(absDir, { throwIfNoEntry: false });
    if (st) {
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new VsError(
          EXIT_CODES.RULE_REJECTED,
          'SYMLINK_FORBIDDEN',
          `目录路径为符号链接或非目录：${relDir}`,
        );
      }
      existingDirs.push(relDir);
    } else {
      missingDirs.push(relDir);
    }
  }

  const markerPath = join(dir, LEGACY_MIGRATION_MARKER);
  const existingMarker = readLegacyMigration(dir, { film });
  const markerExists = Boolean(existingMarker);

  if (check) {
    return {
      ok: true,
      mode: 'legacy-migrate',
      check: true,
      film_dir: dir,
      codename: film.codename,
      film_sha256: filmSha,
      has_canary_version: Object.hasOwn(film, 'canary_version'),
      existing_dirs: existingDirs,
      missing_dirs: missingDirs,
      created_dirs: [],
      marker_file: LEGACY_MIGRATION_MARKER,
      marker_path: markerPath,
      marker_exists: markerExists,
      would_create_marker: !markerExists,
    };
  }

  // 只新增缺失目录，绝不改动已有目录（含 approvals/）与 film.json，绝不写入 canary_version。
  return withStorageReservationSync(
    dir,
    {
      ...(storage || {}),
      filmDir: dir,
      filmCodename: film.codename || '',
      taskKey: `adopt_legacy:${dir}`,
      operation: 'adopt',
      estimateContext: { width: 1920, height: 1080, fps: Number(film.fps) || 24, durationSec: Number(film.duration_sec) || 10 },
    },
    () => {
      const createdDirs = [];
      for (const relDir of missingDirs) {
        ensureDirWithGitignore(dir, relDir);
        createdDirs.push(relDir);
      }

      let markerCreated = false;
      if (!markerExists) {
        const marker = {
          schema: 1,
          mode: 'legacy-migrate',
          codename: film.codename,
          film_sha256: filmSha,
          migrated_at: new Date().toISOString(),
          created_dirs: createdDirs,
          preserve_legacy_rules: {
            canary_version: false,
            legacy_slots: true,
            legacy_egress: true,
            legacy_dual_qc: true,
          },
        };
        writeFileSync(markerPath, `${JSON.stringify(marker, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
        markerCreated = true;
      }

      return {
        ok: true,
        mode: 'legacy-migrate',
        check: false,
        film_dir: dir,
        codename: film.codename,
        film_sha256: filmSha,
        has_canary_version: Object.hasOwn(film, 'canary_version'),
        existing_dirs: existingDirs,
        missing_dirs: [],
        created_dirs: createdDirs,
        marker_file: LEGACY_MIGRATION_MARKER,
        marker_path: markerPath,
        marker_exists: true,
        marker_created: markerCreated,
        already_migrated: markerExists,
      };
    },
  );
}

export function adoptProject({
  projectDir,
  assetListPath,
  title,
  codename,
  series = '',
  aspect = '16:9',
  fps = 24,
  resolution = '1920x1080',
  warmthUnit: warmthUnitArg,
  legacyMigrate = false,
  check = false,
  storage = null,
}) {
  if (legacyMigrate) {
    return migrateLegacyProject({ projectDir, check, storage });
  }
  if (check) {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_FLAG', 'adopt 的 --check 仅配合 --legacy-migrate 使用');
  }
  const dir = resolve(projectDir);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'NOT_A_PROJECT', `目标目录不存在：${dir}`);
  }
  if (existsSync(join(dir, 'film.json'))) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'ALREADY_FILM',
      `目标项目已有 film.json，拒绝重复接管：${dir}`,
    );
  }
  if (!assetListPath) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_ASSET_LIST', 'adopt 需要提供 --asset-list');
  }
  const absAssetList = resolve(assetListPath);
  const rawList = readJsonFile(absAssetList, '分镜资产清单');
  const sourceShots = Array.isArray(rawList)
    ? rawList
    : Array.isArray(rawList?.shots)
      ? rawList.shots
      : null;
  if (!sourceShots) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_ASSET_LIST', '分镜资产清单缺少 shots 数组');
  }

  let warmthUnit = detectAssetListWarmthUnit(rawList, sourceShots);
  if (warmthUnitArg !== undefined && warmthUnitArg !== null && warmthUnitArg !== '') {
    warmthUnit = explicitWarmthUnit(warmthUnitArg);
    if (!warmthUnit) {
      throw new VsError(EXIT_CODES.ERROR, 'INVALID_WARMTH_UNIT', `--warmth-unit 只能是 ratio|diff：${warmthUnitArg}`);
    }
  }
  let cursor = 0;
  const shots = sourceShots.map((item, idx) => {
    const normalized = normalizeAdoptedShot(item, idx, cursor, { warmthUnit });
    cursor = normalized.end_sec;
    return normalized;
  });

  const totalDuration =
    shots.length > 0
      ? Number(
          shots.reduce((acc, s) => acc + (Number(s.duration_sec) || 0), 0).toFixed(3),
        )
      : 0;

  const filmTpl = readJsonFile(join(TEMPLATE_DIR, 'film.json'), '模板 film.json');
  delete filmTpl.canary_version; // 接管的在制片沿用原验片规则。
  const film = {
    ...filmTpl,
    title: title ? String(title).trim() : basename(dir),
    codename: codename ? String(codename).trim() : slugifyCodename(basename(dir)),
    series: String(series || '').trim(),
    duration_sec: totalDuration,
    aspect: String(aspect),
    fps: Number(fps),
    resolution: String(resolution),
    status: 'draft',
  };
  if (rawList && !Array.isArray(rawList) && rawList.source_video) {
    film.replicate = {
      source_video: rawList.source_video,
      asset_list: toPosixRel(dir, absAssetList),
    };
  }

  const [adoptW, adoptH] = String(resolution || '1920x1080').split(/[x×]/i).map(Number);
  return withStorageReservationSync(
    dir,
    {
      ...(storage || {}),
      filmDir: dir,
      filmCodename: film.codename || '',
      taskKey: `adopt:${dir}`,
      operation: 'adopt',
      estimateContext: {
        width: Number.isFinite(adoptW) && adoptW > 0 ? adoptW : 1920,
        height: Number.isFinite(adoptH) && adoptH > 0 ? adoptH : 1080,
        fps: Number(fps) || 24,
        durationSec: totalDuration || 10,
        shotCount: shots.length || 1,
      },
    },
    () => {
      // Only create new directories and their own .gitignore; never touch existing files or root .gitignore.
      const newDirs = [
        'approvals',
        'approvals/requests',
        'prompts',
        'shots',
        'renders',
        'edit',
        'qc',
        'review',
        'acceptance',
        'tmp',
      ];
      for (const d of newDirs) {
        ensureDirWithGitignore(dir, d);
      }

      writeJsonFile(join(dir, 'film.json'), film);
      if (!existsSync(join(dir, 'shots.json'))) {
        writeJsonFile(join(dir, 'shots.json'), { schema: 1, shots });
      }
      if (!existsSync(join(dir, 'orders.jsonl'))) {
        writeFileSync(join(dir, 'orders.jsonl'), '', 'utf8');
      }
      if (!existsSync(join(dir, 'edit', 'edl.json'))) {
        writeJsonFile(join(dir, 'edit', 'edl.json'), {
          schema: 1,
          fps: film.fps,
          resolution: film.resolution,
          audio_track: '',
          clips: [],
        });
      }

      return { ok: true, film_dir: dir, shot_count: shots.length, warmth_unit: warmthUnit, film };
    },
  );
}

export function validateFilm(filmDir) {
  const film = readFilm(filmDir);
  const shots = readShots(filmDir);
  const errors = [];

  if (film.schema !== 1) {
    errors.push({ code: 'BAD_SCHEMA', message: `film.json schema 必须为 1，当前：${film.schema}` });
  }
  for (const field of ['title', 'codename', 'aspect', 'resolution']) {
    if (typeof film[field] !== 'string' || !film[field].trim()) {
      errors.push({ code: 'MISSING_FIELD', message: `film.json 缺少字段 ${field}` });
    }
  }
  if (!Number.isFinite(Number(film.duration_sec)) || Number(film.duration_sec) < 0) {
    errors.push({ code: 'MISSING_FIELD', message: 'film.json duration_sec 无效' });
  }
  if (!Number.isFinite(Number(film.fps)) || Number(film.fps) <= 0) {
    errors.push({ code: 'MISSING_FIELD', message: 'film.json fps 无效' });
  }
  if (!VALID_STATUSES.includes(film.status)) {
    errors.push({ code: 'BAD_STATUS', message: `film.json status 无效：${film.status}` });
  }

  if (!Array.isArray(film.egress_allowlist) || film.egress_allowlist.length === 0) {
    errors.push({ code: 'BAD_EGRESS', message: 'film.json 缺少合法的 egress_allowlist' });
  } else {
    for (const rule of film.egress_allowlist) {
      if (
        !rule ||
        typeof rule.pattern !== 'string' ||
        !rule.pattern.trim() ||
        !Array.isArray(rule.services) ||
        rule.services.length === 0 ||
        rule.services.some((s) => typeof s !== 'string' || !s.trim())
      ) {
        errors.push({ code: 'BAD_EGRESS', message: `外传白名单条目格式无效：${JSON.stringify(rule)}` });
        break;
      }
      if (rule.pattern.startsWith('refs/photos') && rule.services.some((s) => s !== 'mivo')) {
        errors.push({ code: 'BAD_EGRESS', message: '真人照片白名单仅允许 mivo' });
      }
    }
  }

  const seenIds = new Set();
  for (const shot of shots) {
    if (!shot || typeof shot.id !== 'string' || !shot.id.trim()) {
      errors.push({ code: 'MISSING_FIELD', message: 'shots.json 存在缺少 id 的镜头' });
      continue;
    }
    if (seenIds.has(shot.id)) {
      errors.push({ code: 'DUPLICATE_SHOT', message: `镜头编号重复：${shot.id}` });
    }
    seenIds.add(shot.id);
    if (!VALID_MODES.includes(shot.mode)) {
      errors.push({
        code: 'BAD_MODE',
        message: `镜头 ${shot.id} 的 mode 无效（仅允许 A 或 C）：${shot.mode}`,
      });
    }
  }

  // Check shot overlap
  const timed = shots
    .filter((s) => Number.isFinite(Number(s.start_sec)) && Number.isFinite(Number(s.end_sec)))
    .map((s) => ({ id: s.id, start: Number(s.start_sec), end: Number(s.end_sec) }))
    .sort((a, b) => a.start - b.start || a.end - b.end);

  const eps = 1e-6;
  for (let i = 0; i < timed.length; i += 1) {
    if (timed[i].end < timed[i].start - eps) {
      errors.push({
        code: 'SHOT_OVERLAP',
        message: `镜头 ${timed[i].id} 的 end_sec 小于 start_sec`,
      });
    }
    if (i > 0 && timed[i].start < timed[i - 1].end - eps) {
      errors.push({
        code: 'SHOT_OVERLAP',
        message: `镜头 ${timed[i - 1].id}（end=${timed[i - 1].end}）与 ${timed[i].id}（start=${timed[i].start}）时间重叠`,
      });
    }
  }

  // Check total duration within +-1 frame
  const fps = Number(film.fps) || 24;
  const frameTolerance = 1 / fps + 1e-6;
  const sumDuration = shots.reduce((acc, s) => acc + (Number(s.duration_sec) || 0), 0);
  if (Math.abs(sumDuration - Number(film.duration_sec)) > frameTolerance) {
    errors.push({
      code: 'DURATION_MISMATCH',
      message: `镜头总时长 ${sumDuration.toFixed(3)}s 与 film.json duration_sec ${film.duration_sec}s 偏差超过 1 帧（±${(1 / fps).toFixed(4)}s）`,
    });
  }

  if (errors.length > 0) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      errors[0].code,
      errors.map((e) => `${e.code}: ${e.message}`).join('; '),
      { errors },
    );
  }
  return { ok: true, film_dir: resolve(filmDir), shot_count: shots.length, total_duration_sec: sumDuration };
}

export function egressRules(film) {
  return { egress_allowlist: film.egress_allowlist ?? [] };
}

export function computeScope(filmDir) {
  const film = readFilm(filmDir);
  const shots = readShots(filmDir);
  const payload = {
    aspect: film.aspect,
    budget: film.budget || {},
    ...egressRules(film),
    shots: shots.map((s) => ({
      id: s.id,
      duration_sec: s.duration_sec,
      mode: s.mode,
    })),
  };
  return {
    scope_sha256: sha256Json(payload),
    payload,
  };
}

// 外传要求的关卡只认 BUILD 签名、验签通过的批准（和 gate verify 同一套）；
// 文件缺失、未签名、签名不对、副本不一致或指纹变了，都按「没有批准」处理。
// 关卡 3 另核批准范围指纹（签后改 shots.json、外传白名单等都算没批）。
function verifyRequiredGate(filmDir, gate, { env, configPath }) {
  try {
    const res = verifyGate(filmDir, gate, { env, configPath, checkScope: gate === 'g3' });
    if (gate === 'g3' && res.payload.archive === 'local') {
      return { ok: false, reason: 'LOCAL_ONLY', message: '关卡 3 只批准本机归档，未批准外传' };
    }
    const covered = new Set((res.payload?.files || []).map((f) => f.path));
    return { ok: true, version: res.version, approval_file: res.approval_file, covered };
  } catch (err) {
    if (err instanceof VsError) {
      return { ok: false, reason: err.details?.reason || err.ruleCode, message: err.message };
    }
    throw err;
  }
}

function firstSymlinkComponent(filmDir, relPath) {
  const parts = String(relPath).split('/').filter((p) => p && p !== '.');
  let cur = resolve(filmDir);
  for (const part of parts) {
    if (part === '..') return null; // 片子目录外的路径不会命中白名单，下面按白名单拒绝
    cur = join(cur, part);
    let st;
    try {
      st = lstatSync(cur);
    } catch {
      return null; // 路径还不存在：没有软链可言
    }
    if (st.isSymbolicLink()) return toPosixRel(filmDir, cur);
  }
  return null;
}

// 交付包（含母版）：edit/delivery*、edit/delivery/ 子目录、delivery/**、edit/master*。传入小写路径。
function isDeliveryAsset(lowerAsset) {
  return (
    globMatch('edit/delivery*', lowerAsset) ||
    globMatch('edit/delivery*/**', lowerAsset) ||
    globMatch('delivery/**', lowerAsset) ||
    globMatch('edit/master*', lowerAsset) ||
    globMatch('edit/master*/**', lowerAsset)
  );
}

export function checkEgress(filmDir, { asset, service, env = process.env, configPath } = {}) {
  if (!asset || !String(asset).trim()) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_ASSET', 'egress check 需要提供 --asset');
  }
  if (!service || !String(service).trim()) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_SERVICE', 'egress check 需要提供 --service');
  }
  const film = readFilm(filmDir);
  const normAsset = toPosixRel(filmDir, asset);
  // 服务名不分大小写（Google-Drive 和 google-drive 是同一个服务）。
  const svc = String(service).trim().toLowerCase();
  // macOS 默认磁盘不分大小写：EDIT/Delivery.mp4 就是 edit/delivery.mp4。
  // 真人照片和交付包的判定一律按小写路径做，只会更严，不会放宽。
  const lowerAsset = normAsset.toLowerCase();

  if (!['mivo', 'google-drive'].includes(svc))
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'EGRESS_DENIED', '未开放的外部服务');
  hasProduction(filmDir, { env, configPath, strict: true });
  // 路径上任一段是软链都不放行：软链能把白名单外的文件（含真人照片）伪装成交付文件。
  const symlinkHop = firstSymlinkComponent(filmDir, normAsset);
  if (symlinkHop) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'EGRESS_DENIED',
      `素材 ${normAsset} 的路径经过软链（${symlinkHop}），不允许外传`,
      { asset: normAsset, service: svc, reason: 'SYMLINK_FORBIDDEN' },
    );
  }

  // Hard privacy rule: real photos may ONLY go to mivo.
  if (globMatch('refs/photos/**', lowerAsset) || /(^|\/)refs\/photos\//.test(lowerAsset)) {
    const rules = film.egress_allowlist?.filter(rule => rule?.pattern === 'refs/photos/**');
    if (svc !== 'mivo' || rules?.length !== 1 || rules[0].services?.length !== 1 || rules[0].services[0] !== 'mivo') {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'EGRESS_DENIED',
        `真人照片（${normAsset}）只允许发往 mivo，禁止发往 ${svc}`,
        { asset: normAsset, service: svc },
      );
    }
    return { ok: true, allowed: true, asset: normAsset, service: svc, matched_rule: 'refs/photos/**' };
  }

  const allowlist = Array.isArray(film.egress_allowlist) ? film.egress_allowlist : [];
  const matched = allowlist.find((rule) => rule && globMatch(rule.pattern, normAsset));
  const ruleServices = Array.isArray(matched?.services)
    ? matched.services.map((x) => String(x).trim().toLowerCase())
    : [];
  if (!matched || !ruleServices.includes(svc)) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'EGRESS_DENIED',
      `素材 ${normAsset} 不在发往 ${svc} 的外传白名单中`,
      { asset: normAsset, service: svc },
    );
  }

  const isDelivery = isDeliveryAsset(lowerAsset);
  // 交付包发往云端硬盘一律要关卡 3：film.json 没签名，谁都能改，它的 requires_gate 只能加严、不能把 g3 降成 g1。
  const deliveryToCloud = svc === 'google-drive' && isDelivery;
  const requiredGate = deliveryToCloud ? 'g3' : matched.requires_gate || null;

  // 模板允许未发起外传批准的片子使用内置规则。已有批准时，即使规则没写 requires_gate 也要验。
  const egress = verifyRequiredGate(filmDir, 'egress', { env, configPath });
  if (!egress.ok && egress.reason !== 'APPROVAL_FILE_MISSING') {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'EGRESS_DENIED',
      `外传批准失效：${egress.message}`, { asset: normAsset, service: svc, reason: egress.reason });
  }

  let gateApproval = null;
  if (requiredGate) {
    const verdict = verifyRequiredGate(filmDir, requiredGate, { env, configPath });
    if (!verdict.ok) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'EGRESS_DENIED',
        `素材 ${normAsset} 发往 ${svc} 需要关卡 ${requiredGate} 的签名批准，验签不通过（${verdict.reason}）：${verdict.message}`,
        { asset: normAsset, service: svc, missing_gate: requiredGate, reason: verdict.reason },
      );
    }
    // 交付包发云端：这个文件本身必须在关卡 3 的签名覆盖清单里（签后新放进来的文件不算批过）。
    if (requiredGate === 'g3' && !verdict.covered.has(normAsset)) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'EGRESS_DENIED',
        `素材 ${normAsset} 不在关卡 g3 签名覆盖的文件里（v${verdict.version}），不允许发往 ${svc}`,
        { asset: normAsset, service: svc, missing_gate: requiredGate, reason: 'NOT_COVERED' },
      );
    }
    gateApproval = { gate: requiredGate, version: verdict.version, approval_file: verdict.approval_file };
  }

  return {
    ok: true,
    allowed: true,
    asset: normAsset,
    service: svc,
    matched_rule: matched.pattern,
    required_gate: requiredGate || null,
    gate_approval: gateApproval,
  };
}

function readOrdersRaw(filmDir) {
  const p = join(resolve(filmDir), 'orders.jsonl');
  if (!existsSync(p)) return [];
  const lines = readFileSync(p, 'utf8').split(/\r?\n/).filter((l) => l.trim());
  return lines.map((line) => JSON.parse(line));
}

function listShotQcReports(filmDir, shotId) {
  const shotQcDir = join(resolve(filmDir), 'qc', shotId);
  if (!existsSync(shotQcDir)) return [];
  const dirs = readdirSync(shotQcDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && /^v\d+$/.test(d.name))
    .map((d) => ({ name: d.name, num: Number(d.name.slice(1)) }))
    .sort((a, b) => a.num - b.num);
  const reports = [];
  for (const d of dirs) {
    const rp = join(shotQcDir, d.name, 'report.json');
    if (existsSync(rp)) {
      try {
        reports.push({ attempt: d.num, path: rp, data: JSON.parse(readFileSync(rp, 'utf8')) });
      } catch {
        // ignore unreadable report in status view
      }
    }
  }
  return reports;
}

export function computeStatus(filmDir) {
  const dir = resolve(filmDir);
  const film = readFilm(dir);
  const shots = readShots(dir);
  const orders = readOrdersRaw(dir);

  const collectedIds = new Set(
    orders.filter((o) => o.type === 'collect' || o.source === 'collect').map((o) => o.order_id),
  );
  const failedIds = new Set(orders.filter((o) => o.type === 'fail').map((o) => o.order_id));

  let pendingOrdersCount = 0;
  const shotStatuses = shots.map((shot) => {
    const shotOrders = orders.filter((o) => o.shot === shot.id);
    const pending = shotOrders.filter(
      (o) => o.type === 'order' && !collectedIds.has(o.order_id) && !failedIds.has(o.order_id),
    );
    pendingOrdersCount += pending.length;

    const reports = listShotQcReports(dir, shot.id);
    const latestReport = reports.length > 0 ? reports[reports.length - 1] : null;
    const videoReports = reports.filter((r) => r.data?.kind === 'video');
    const hasVideoCollect = shotOrders.some(
      (o) =>
        (o.source === 'collect' || o.source === 'import' || o.source === 'render') &&
        (o.step === 'video' || o.step === 'render'),
    );
    const hasKeyframeCollect = shotOrders.some(
      (o) =>
        (o.source === 'collect' || o.source === 'import') &&
        (o.step === 'keyframe' || o.step === 'gen'),
    );
    const promptDir = join(dir, 'prompts', shot.id);
    const hasPrompt = existsSync(promptDir) && readdirSync(promptDir).length > 0;

    // Once video/render output is collected, stage progression depends on video QC reports (kind === 'video'),
    // never treating an earlier keyframe pass report as a video pass.
    const activeReports = hasVideoCollect ? videoReports : reports;
    const activeLatest = activeReports.length > 0 ? activeReports[activeReports.length - 1] : null;
    const activeFails = activeReports.filter((r) => r.data?.result === 'fail').length;

    let stage;
    if (
      latestReport?.data?.kind === 'video' &&
      latestReport?.data?.result === 'pass' &&
      latestReport?.data?.final_review_required !== true
    ) {
      stage = 'passed';
    } else if (activeLatest?.data?.result === 'needs_human') {
      stage = 'needs_human';
    } else if (activeFails >= 3) {
      stage = 'escalated';
    } else if (pending.length > 0) {
      const step = pending[pending.length - 1].step;
      if (step === 'video') stage = 'awaiting_video';
      else if (step === 'render') stage = 'awaiting_render';
      else if (step === 'keyframe' || step === 'gen') stage = 'awaiting_keyframe';
      else stage = 'awaiting_post';
    } else if (activeLatest?.data?.result === 'fail') {
      stage = `repairing_round_${activeFails}`;
    } else if (hasVideoCollect) {
      stage = 'pending_qc';
    } else if (hasKeyframeCollect) {
      stage = 'pending_select_or_post';
    } else if (hasPrompt) {
      stage = 'ready_to_order';
    } else {
      stage = 'pending_prompt';
    }

    return {
      id: shot.id,
      mode: shot.mode,
      stage,
      pending_orders: pending.length,
      qc_attempts: reports.length,
      latest_qc: activeLatest?.data?.result ?? null,
    };
  });

  return {
    ok: true,
    film_dir: dir,
    codename: film.codename,
    status: film.status,
    shot_count: shots.length,
    pending_orders: pendingOrdersCount,
    passed_shots: shotStatuses.filter((s) => s.stage === 'passed').length,
    shots: shotStatuses,
  };
}

// 只核对离线记录。预授权不能用作定稿签批，也不替代生产环境的 verifyGate。
export function checkStudioScope(scope, { phase, owner, version, digest, now, after, message, receiver }) {
  if (scope?.phase !== phase || scope.owner !== owner || scope.version !== version ||
      scope.digest !== digest || scope.message !== message || scope.private !== true ||
      !['connection', 'capability', 'dispatcher'].every(k => scope[k] === receiver[k]) ||
      scope.service !== 'mivo' || scope.entry !== 'official' || scope.verified !== true ||
      !Number.isSafeInteger(scope.at) || scope.at < after || scope.at > now ||
      !Number.isSafeInteger(scope.expiresAt) || scope.expiresAt <= now) {
    throw new Error(phase + ' 缺同版私有授权或授权过期');
  }
}

// 路径不能充当片号。换目录时连同制作版本、镜头和本片设定卡一起核对。
export function filmBinding(dir) {
  const film = readFilm(dir);
  const optional = name => existsSync(join(dir,name)) ? readJsonFile(join(dir,name)) : null;
  return {
    codename: film.codename,
    revision: sha256Json({film, shots:optional('shots.json'), bible:optional('bible.json')}),
  };
}

export function requireMapping(ok) {
  if (!ok) throw new VsError(EXIT_CODES.CHECK_FAILED, 'FILM_MAPPING_CONFLICT',
    '片号、制作版本、订单或外部回执归属冲突，保留原记录待核');
}

export function checkFilmCopies(copies) {
  const longest = copies.reduce((a,b) => a.orders.length >= b.orders.length ? a : b);
  const binding = filmBinding(longest.directory);
  requireMapping(typeof binding.codename === 'string' && binding.codename.trim());
  for (const copy of copies) {
    requireMapping(filmBinding(copy.directory).revision === binding.revision &&
      copy.orders.every((row,i) => canonicalJson(row) === canonicalJson(longest.orders[i])));
  }
  const {remote} = readFilm(longest.directory);
  if (remote || longest.orders.some(row => row?.type === 'remote-ledger' || row?.type === 'remote-order')) {
    const [header, ...rows] = longest.orders;
    requireMapping(remote?.mode === 'simulation' && header?.type === 'remote-ledger' && header.simulation === true &&
      ['ledger','owner','connection'].every(key => remote[key] && remote[key] === header[key]) &&
      rows.every(row => row.type === 'remote-order' && remote.orders?.some(request =>
        canonicalJson(request) === canonicalJson(row.request))));
  }
  checkOrderMapping(binding.codename, longest.orders);
  return longest;
}

export function checkOrderMapping(codename, rows) {
  const orders = new Map(), external = new Map(), collected = new Set();
  for (const row of rows) {
    const id = row?.order_id;
    requireMapping(row && (!row.codename || row.codename === codename));
    if (row.type === 'order' || row.type === 'remote-order') {
      const remote = row.type === 'remote-order';
      const prior = orders.get(id);
      requireMapping(id && (!prior || (remote && prior.type === row.type &&
        canonicalJson(prior.request) === canonicalJson(row.request) &&
        canonicalJson(prior.crew) === canonicalJson(row.crew))));
      if (remote) {
        const result = checkReceipt({orderId:id, scope:row.request?.scope, receipts:row.receipts, now:0});
        requireMapping(row.simulation === true && result.blocked.every(reason => reason.startsWith('MISSING:')));
        if (prior) {
          requireMapping(!prior.confirmation || canonicalJson(prior.confirmation) === canonicalJson(row.confirmation));
          requireMapping(prior.receipts.every(old => row.receipts.some(item => item.index === old.index &&
            item.ref === old.ref && item.expiresAt >= old.expiresAt)));
        }
      }
      orders.set(id,row);
    }
    if (row.type === 'collect') {
      const order = orders.get(id);
      // 旧片可能只保留草稿回执。它可作历史依据，不能作为回放时的原单。
      if (!order && !row.codename) continue;
      requireMapping(order?.type === 'order' && !collected.has(id) &&
        ['shot','version','step','input_sha'].every(k => row[k] == null || row[k] === order[k]));
      collected.add(id);
    }
    const keys = [codename && row.platform_order_id, row.request?.scope?.instance, row.request?.requestId];
    if (row.type === 'remote-order') keys.push(...row.receipts.map(item => item.ref));
    for (const key of keys) {
      if (!key) continue;
      requireMapping(id && (!external.has(key) || external.get(key) === id));
      external.set(key,id);
    }
  }
}
