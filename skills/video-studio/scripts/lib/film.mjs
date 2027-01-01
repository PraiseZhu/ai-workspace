import { resolveCharacterReferences } from './contract.mjs';
import { sameServiceEvidence, checkStanding, STANDING_CATEGORIES } from './standing.mjs';
import { createRequire } from 'node:module';
import { readFilmSuite, channelAllowedByKit } from './standing.mjs';
import { checkReceipt } from './remote-receipts.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  truncateSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
// 循环引用安全：approvals.mjs 也引用本文件，但两边都只在函数里用对方的导出，模块顶层不调用。
import { rejectVoidedImage, readOrders, checkReviewCopy } from './audit.mjs';
import { assertEgressBaseline, hasProduction, verifyGate } from './approvals.mjs';
import { EXIT_CODES, SKILL_ROOT, VsError, checkedFile, newFilmPath, resolveSeriesBiblePath } from './paths.mjs';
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

export const STATIC_STEPS = Object.freeze([
  'gen',
  'keyframe',
  'polish',
  'polish_sunburst',
  'upscale',
  'upscale_4k',
]);
export const REMOVED_STEPS = Object.freeze(['tts', 'asr']);

// 自定义后期沿用下单时的片级配置，视频、渲染与已移除步骤不能充当出图回执。
export function imageReceiptSteps(filmDir) {
  const steps = new Set(STATIC_STEPS);
  if (!existsSync(join(filmDir, 'film.json'))) return steps;
  const chain = readFilm(filmDir).required_chain;
  if (!Array.isArray(chain)) return steps;
  for (const step of chain) {
    if (typeof step !== 'string' || !step.trim() || REMOVED_STEPS.includes(step)) continue;
    if (!['video', 'render', 'render_preview'].includes(step)) steps.add(step);
  }
  return steps;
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

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const CHARACTER_PROFILE_FIELDS = Object.freeze([
  'name',
  'role',
  'description',
  'appearance',
  'prompt',
  'prompt_zh',
  'prompt_en',
  'traits',
  'iron_rules',
  'never',
  'outfits',
  'details',
]);
const CHARACTER_PROFILE_FIELD_SET = new Set(CHARACTER_PROFILE_FIELDS);
const FORBIDDEN_PROFILE_KEYS = new Set([
  'crops',
  'refs',
  'approved_refs',
  'sha256',
  'ref_sha256',
  'hash',
  'anchor_image',
  'anchor_sha256',
  'sheet',
  'preview',
  'approval',
  'approved',
  'signature',
]);

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function assertSha256Hex(value, label, code = 'INVALID_REVISION_CHAIN') {
  if (typeof value !== 'string' || !SHA256_HEX_RE.test(value)) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, code, `${label} 必须是 64 位十六进制 SHA-256 指纹`);
  }
  return value.toLowerCase();
}

function validateRevisionSources(sources, index) {
  if (!isPlainObject(sources)) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'INVALID_REVISION_CHAIN',
      `迁入标记第 ${index + 1} 条修订缺少依据文件指纹（sources）`,
    );
  }
  let hasAnySource = false;
  if (sources.character_map_sha256 !== undefined) {
    assertSha256Hex(sources.character_map_sha256, `第 ${index + 1} 条修订 character_map_sha256`);
  }
  if (sources.cast !== undefined) {
    if (!Array.isArray(sources.cast) || sources.cast.length === 0) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'INVALID_REVISION_CHAIN',
        `迁入标记第 ${index + 1} 条修订的 sources.cast 格式无效`,
      );
    }
    for (const entry of sources.cast) {
      if (!isPlainObject(entry) || typeof entry.character_id !== 'string' || !entry.character_id.trim()) {
        throw new VsError(
          EXIT_CODES.CHECK_FAILED,
          'INVALID_REVISION_CHAIN',
          `迁入标记第 ${index + 1} 条修订的 sources.cast 条目无效`,
        );
      }
      assertSha256Hex(entry.manifest_sha256, `第 ${index + 1} 条修订 cast.manifest_sha256`);
      if (entry.preview_sha256 !== undefined && entry.preview_sha256 !== null) {
        assertSha256Hex(entry.preview_sha256, `第 ${index + 1} 条修订 cast.preview_sha256`);
      }
      if (!Array.isArray(entry.image_sha256s) || entry.image_sha256s.length === 0) {
        throw new VsError(
          EXIT_CODES.CHECK_FAILED,
          'INVALID_REVISION_CHAIN',
          `迁入标记第 ${index + 1} 条修订的 cast.image_sha256s 无效`,
        );
      }
      entry.image_sha256s.forEach((sha, imgIdx) => {
        assertSha256Hex(sha, `第 ${index + 1} 条修订 cast.image_sha256s[${imgIdx}]`);
      });
      if (entry.change_record_sha256 !== undefined && entry.change_record_sha256 !== null) {
        assertSha256Hex(entry.change_record_sha256, `第 ${index + 1} 条修订 cast.change_record_sha256`);
      }
      if (entry.change_record_image_sha256s !== undefined) {
        if (!Array.isArray(entry.change_record_image_sha256s)) {
          throw new VsError(
            EXIT_CODES.CHECK_FAILED,
            'INVALID_REVISION_CHAIN',
            `迁入标记第 ${index + 1} 条修订的 cast.change_record_image_sha256s 无效`,
          );
        }
        entry.change_record_image_sha256s.forEach((sha, imgIdx) => {
          assertSha256Hex(sha, `第 ${index + 1} 条修订 cast.change_record_image_sha256s[${imgIdx}]`);
        });
      }
    }
    hasAnySource = true;
  }
  if (sources.board !== undefined) {
    if (!isPlainObject(sources.board)) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'INVALID_REVISION_CHAIN',
        `迁入标记第 ${index + 1} 条修订的 sources.board 格式无效`,
      );
    }
    assertSha256Hex(sources.board.approved_sha256, `第 ${index + 1} 条修订 board.approved_sha256`);
    hasAnySource = true;
  }
  if (!hasAnySource) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'INVALID_REVISION_CHAIN',
      `迁入标记第 ${index + 1} 条修订的 sources 至少需包含 cast 或 board 依据指纹`,
    );
  }
}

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
  const hasRevisionsProp = Object.hasOwn(doc, 'revisions');
  if (hasRevisionsProp && !Array.isArray(doc.revisions)) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'INVALID_LEGACY_MIGRATION',
      `${LEGACY_MIGRATION_MARKER} 的 revisions 必须为数组`,
    );
  }
  const revisions = hasRevisionsProp ? doc.revisions : [];
  const initialFilmSha = typeof doc.film_sha256 === 'string' ? doc.film_sha256.toLowerCase() : '';
  let expectedFilmSha = initialFilmSha;
  if (revisions.length > 0) {
    if (!SHA256_HEX_RE.test(initialFilmSha)) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'INVALID_REVISION_CHAIN',
        `${LEGACY_MIGRATION_MARKER} 的原始 film_sha256 格式无效，修订链无法衔接`,
      );
    }
    let director;
    let lastShots;
    let lastBible;
    for (let i = 0; i < revisions.length; i += 1) {
      const rev = revisions[i];
      if (!isPlainObject(rev)) {
        throw new VsError(
          EXIT_CODES.CHECK_FAILED,
          'INVALID_REVISION_CHAIN',
          `迁入标记第 ${i + 1} 条修订格式无效`,
        );
      }
      const fromSha = assertSha256Hex(rev.from_film_sha256, `第 ${i + 1} 条修订 from_film_sha256`);
      const toSha = assertSha256Hex(rev.to_film_sha256, `第 ${i + 1} 条修订 to_film_sha256`);
      if (fromSha !== expectedFilmSha) {
        throw new VsError(
          EXIT_CODES.CHECK_FAILED,
          'INVALID_REVISION_CHAIN',
          `迁入标记第 ${i + 1} 条修订的旧指纹（${fromSha}）与前序指纹（${expectedFilmSha}）不衔接`,
        );
      }
      if (typeof rev.reason !== 'string' || !rev.reason.trim()) {
        throw new VsError(
          EXIT_CODES.CHECK_FAILED,
          'INVALID_REVISION_CHAIN',
          `迁入标记第 ${i + 1} 条修订缺少原因（reason）`,
        );
      }
      if (typeof rev.at !== 'string' || !Number.isFinite(Date.parse(rev.at))) {
        throw new VsError(
          EXIT_CODES.CHECK_FAILED,
          'INVALID_REVISION_CHAIN',
          `迁入标记第 ${i + 1} 条修订缺少有效时间（at）`,
        );
      }
      if (rev.type === 'character-refs') {
        validateRefRevision(dir, rev, lastShots, lastBible);
      } else if (rev.type === 'egress-allowlist') {
        const only = (obj, key, value) => isPlainObject(obj) && Object.keys(obj).length === 1 && obj[key] === value;
        const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
        if (fromSha === toSha || !hash(rev.from_egress_sha256) || !hash(rev.to_egress_sha256) ||
            rev.from_egress_sha256 === rev.to_egress_sha256 ||
            !only(rev.previous_files, 'film_sha256', fromSha) || !only(rev.updated_files, 'film_sha256', toSha) ||
            !hash(rev.sources?.egress_request_sha256) || !only(rev.sources, 'egress_request_sha256', rev.sources.egress_request_sha256) ||
            !validAddition(rev.rule) || ('insert_before' in rev && !nonemptyText(rev.insert_before))) {
          throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_REVISION_CHAIN', '外传修订的文件、规则或依据无效');
        }
      } else if (rev.type === 'shot-version') {
        const onlyShots = files => isPlainObject(files) && Object.keys(files).length === 3 &&
          files.film_sha256 === null && files.bible_sha256 === null &&
          typeof files.shots_sha256 === 'string' && SHA256_HEX_RE.test(files.shots_sha256);
        if (fromSha !== toSha || typeof rev.shot !== 'string' || !rev.shot.trim() ||
            !Number.isSafeInteger(rev.from_version) || rev.from_version < 1 ||
            !Number.isSafeInteger(rev.to_version) || rev.to_version !== rev.from_version + 1 ||
            !onlyShots(rev.previous_files) || !onlyShots(rev.updated_files) ||
            rev.previous_files.shots_sha256 === rev.updated_files.shots_sha256 ||
            (lastShots && lastShots !== rev.previous_files.shots_sha256)) {
          throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_REVISION_CHAIN', '镜头升版修订无效或指纹不衔接');
        }
      } else if (rev.type === 'director-replace') {
        if ((director !== undefined && director !== rev.from_director) ||
            !directorAddress(rev.from_director) || !directorAddress(rev.to_director) ||
            bareSession(rev.from_director) === bareSession(rev.to_director) || fromSha === toSha ||
            !isPlainObject(rev.sources) || Object.keys(rev.sources).length !== 1) {
          throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_REVISION_CHAIN', '换导演修订的地址或依据无效');
        }
        assertSha256Hex(rev.sources.director_digest_sha256, '换导演回执指纹');
        director = rev.to_director;
      } else {
        validateRevisionSources(rev.sources, i);
      }
      lastShots = rev.updated_files?.shots_sha256 ?? lastShots;
      lastBible = rev.updated_files?.bible_sha256 ?? lastBible;
      expectedFilmSha = toSha;
    }
    if (director !== undefined && director !== filmDoc.director_session) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_REVISION_CHAIN', '换导演修订与当前导演不一致');
    }
  }
  const actualFilmSha = sha256File(filmPath);
  if (revisions.at(-1)?.type === 'character-refs' && expectedFilmSha !== actualFilmSha) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_REVISION_CHAIN', '补登后的片子与修订不符');
  }
  if (!expectedFilmSha || expectedFilmSha !== actualFilmSha) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'FILM_HASH_MISMATCH',
      `film.json 指纹与迁入标记不一致（标记 ${expectedFilmSha || String(doc.film_sha256)}，当前 ${actualFilmSha}）`,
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
  if (revisions.length > 0) {
    return {
      ...doc,
      initial_film_sha256: initialFilmSha,
      film_sha256: expectedFilmSha,
      path: markerPath,
      sha256: sha256File(markerPath),
    };
  }
  return {
    ...doc,
    path: markerPath,
    sha256: sha256File(markerPath),
  };
}

function assertRegularFile(filePath, label, exitCode = EXIT_CODES.CHECK_FAILED) {
  const st = lstatSync(filePath, { throwIfNoEntry: false });
  if (!st) {
    throw new VsError(exitCode, 'FILE_NOT_FOUND', `找不到${label}：${filePath}`);
  }
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) {
    throw new VsError(
      exitCode,
      'SYMLINK_FORBIDDEN',
      `${label}不允许为符号链接、硬链接或非普通文件：${filePath}`,
    );
  }
  return st;
}

function resolveContainedFile(rootDir, relPath, label) {
  if (typeof relPath !== 'string' || !relPath.trim() || isAbsolute(relPath)) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_PATH', `${label}路径无效：${String(relPath)}`);
  }
  const cleanRoot = resolve(rootDir);
  const abs = resolve(cleanRoot, relPath);
  const rel = relative(cleanRoot, abs);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'PATH_ESCAPE', `${label}路径越界：${relPath}`);
  }
  // Check intermediate segments for symlinks
  const parts = rel.split(/[\\/]/).filter(Boolean);
  let cur = cleanRoot;
  for (let i = 0; i < parts.length; i += 1) {
    cur = join(cur, parts[i]);
    const st = lstatSync(cur, { throwIfNoEntry: false });
    if (!st) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'FILE_NOT_FOUND', `找不到${label}：${relPath}`);
    }
    if (st.isSymbolicLink()) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'SYMLINK_FORBIDDEN', `${label}包含符号链接：${relPath}`);
    }
    if (i < parts.length - 1 && !st.isDirectory()) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_PATH', `${label}父路径非目录：${relPath}`);
    }
    if (i === parts.length - 1 && (!st.isFile() || st.nlink !== 1)) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'SYMLINK_FORBIDDEN', `${label}必须为普通文件：${relPath}`);
    }
  }
  return abs;
}

function decimalToScaledBigInt(num) {
  const str = typeof num === 'number' ? num.toString() : String(num);
  if (/e/i.test(str)) {
    const [mantissa, expPart] = str.toLowerCase().split('e');
    const exp = Number(expPart);
    const neg = mantissa.startsWith('-');
    const unsigned = neg ? mantissa.slice(1) : mantissa;
    const [intPart, fracPart = ''] = unsigned.split('.');
    const digits = BigInt(intPart + fracPart || '0');
    const scale = fracPart.length - exp;
    if (scale >= 0) return { value: neg ? -digits : digits, scale };
    return { value: (neg ? -digits : digits) * 10n ** BigInt(-scale), scale: 0 };
  }
  const neg = str.startsWith('-');
  const unsigned = neg ? str.slice(1) : str;
  const [intPart, fracPart = ''] = unsigned.split('.');
  const digits = BigInt(intPart + fracPart || '0');
  return { value: neg ? -digits : digits, scale: fracPart.length };
}

function addDecimalExact(a, b) {
  const da = decimalToScaledBigInt(a);
  const db = decimalToScaledBigInt(b);
  const scale = Math.max(da.scale, db.scale);
  const va = da.value * 10n ** BigInt(scale - da.scale);
  const vb = db.value * 10n ** BigInt(scale - db.scale);
  const sum = va + vb;
  if (scale === 0) return Number(sum);
  const neg = sum < 0n;
  const absStr = (neg ? -sum : sum).toString().padStart(scale + 1, '0');
  const intPart = absStr.slice(0, absStr.length - scale);
  const fracPart = absStr.slice(absStr.length - scale).replace(/0+$/, '');
  return Number(`${neg ? '-' : ''}${intPart}${fracPart ? `.${fracPart}` : ''}`);
}

function parseCastSpec(rawSpec) {
  const text = String(rawSpec ?? '').trim();
  if (!text) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_CAST_DIR', '定角色定稿目录不能为空');
  }
  const eqMatch = /^([^=\\/]+)=(.+)$/.exec(text);
  if (eqMatch) {
    const explicitId = eqMatch[1].trim();
    const dirPath = eqMatch[2].trim();
    if (!explicitId || !dirPath) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_CAST_DIR', `定角色参数格式无效：${text}`);
    }
    return { explicitId, dirPath: resolve(dirPath) };
  }
  return { explicitId: null, dirPath: resolve(text) };
}

function expandCastTargets(castSpecs) {
  const targets = [];
  for (const raw of castSpecs) {
    const { explicitId, dirPath } = parseCastSpec(raw);
    const st = lstatSync(dirPath, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isDirectory()) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_CAST_DIR', `定角色定稿目录不存在或为符号链接：${dirPath}`);
    }
    const directManifest = lstatSync(join(dirPath, 'manifest.json'), { throwIfNoEntry: false });
    if (directManifest) {
      targets.push({ explicitId, dir: dirPath });
      continue;
    }
    if (explicitId) {
      const finals = readdirSync(dirPath, { withFileTypes: true })
        .filter((e) => e.isDirectory() && e.name.startsWith('final-') && existsSync(join(dirPath, e.name, 'manifest.json')))
        .map((e) => e.name)
        .sort();
      if (finals.length === 1) {
        targets.push({ explicitId, dir: join(dirPath, finals[0]) });
        continue;
      }
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'INVALID_CAST_MANIFEST',
        finals.length > 1
          ? `角色 ${explicitId} 存在多个 final-* 定稿目录，请明确指定其中一个：${dirPath}`
          : `定角色定稿目录缺少 manifest.json：${dirPath}`,
      );
    }
    const entries = readdirSync(dirPath, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .sort((a, b) => a.name.localeCompare(b.name));
    const found = [];
    for (const entry of entries) {
      const subDir = join(dirPath, entry.name);
      if (existsSync(join(subDir, 'manifest.json'))) {
        found.push({ explicitId: null, dir: subDir });
      } else {
        const finals = readdirSync(subDir, { withFileTypes: true })
          .filter((e) => e.isDirectory() && e.name.startsWith('final-') && existsSync(join(subDir, e.name, 'manifest.json')))
          .map((e) => e.name)
          .sort();
        if (finals.length > 1) {
          throw new VsError(
            EXIT_CODES.CHECK_FAILED,
            'INVALID_CAST_MANIFEST',
            `目录 ${subDir} 存在多个 final-* 定稿目录，请明确指定其中一个`,
          );
        }
        if (finals.length === 1) {
          found.push({ explicitId: null, dir: join(subDir, finals[0]) });
        }
      }
    }
    if (found.length === 0) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_CAST_MANIFEST', `定角色定稿目录缺少 manifest.json：${dirPath}`);
    }
    targets.push(...found);
  }
  return targets;
}

function assertNotExplicitlyRejected(record, label, code) {
  if (!isPlainObject(record)) return;
  if (Object.hasOwn(record, 'approved') && record.approved !== true) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, code, `${label} 明确标记为未批准（approved=${String(record.approved)}）`);
  }
  if (Object.hasOwn(record, 'confirmed') && record.confirmed !== true) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, code, `${label} 明确标记为未确认（confirmed=${String(record.confirmed)}）`);
  }
  if (record.rejected === true || record.denied === true || record.revoked === true) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, code, `${label} 明确标记为已退回或拒绝`);
  }
  if (record.decision !== undefined) {
    const d = String(record.decision).trim().toLowerCase();
    if (!['pass', 'approve', 'approved'].includes(d)) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, code, `${label} 的 decision（${String(record.decision)}）不是通过`);
    }
  }
  if (record.status !== undefined) {
    const s = String(record.status).trim().toLowerCase();
    if (!['approved', 'confirmed', 'accepted', 'pass', 'passed', 'final', 'finalized', '已定稿', '已确认', '通过'].includes(s)) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, code, `${label} 的 status（${String(record.status)}）不是已确认通过`);
    }
  }
}

function readAndVerifyCastManifestFile(manifestPath, { allowMinimal = false } = {}) {
  assertRegularFile(manifestPath, '定角色定稿清单');
  const castDir = dirname(manifestPath);
  const manifest = readJsonFile(manifestPath, '定角色定稿清单 manifest.json');
  if (!isPlainObject(manifest)) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_CAST_MANIFEST', 'manifest.json 顶层必须是 JSON 对象');
  }
  assertNotExplicitlyRejected(manifest, '定角色定稿清单', 'INVALID_CAST_MANIFEST');
  for (const subKey of ['confirmation', 'approval']) {
    if (isPlainObject(manifest[subKey])) {
      assertNotExplicitlyRejected(manifest[subKey], `定角色定稿清单 ${subKey}`, 'INVALID_CAST_MANIFEST');
    }
  }
  if (!allowMinimal || manifest.kind !== undefined) {
    if (manifest.kind !== '角色') {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'INVALID_CAST_MANIFEST',
        `定角色定稿清单 kind 必须为「角色」（当前：${String(manifest.kind)}）`,
      );
    }
  }
  if (!allowMinimal || manifest.phase !== undefined) {
    if (manifest.phase !== '已定稿') {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'INVALID_CAST_MANIFEST',
        `定角色定稿清单尚未定稿（当前阶段：${String(manifest.phase)}）`,
      );
    }
  }
  if (!isPlainObject(manifest.acceptance)) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_CAST_MANIFEST', '定角色定稿清单缺少验收记录（acceptance）');
  }
  assertNotExplicitlyRejected(manifest.acceptance, '定角色定稿清单 acceptance', 'INVALID_CAST_MANIFEST');
  const acceptReply = manifest.acceptance.reply ?? manifest.acceptance.record;
  const hasAcceptReply = typeof acceptReply === 'string' && acceptReply.trim().length > 0;
  const hasAcceptApproved = manifest.acceptance.approved === true;
  if (!hasAcceptReply && !(allowMinimal && hasAcceptApproved)) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_CAST_MANIFEST', '定角色定稿清单缺少本人确认记录（acceptance.reply）');
  }

  let previewFile = null;
  let previewAbsPath = null;
  let previewActualSha = null;
  if (!allowMinimal || manifest.preview !== undefined) {
    const acceptSha = assertSha256Hex(manifest.acceptance.sha, 'acceptance.sha', 'INVALID_CAST_MANIFEST');
    if (!isPlainObject(manifest.preview) || typeof manifest.preview.file !== 'string' || !manifest.preview.file.trim()) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_CAST_MANIFEST', '定角色定稿清单缺少预览总图（preview）');
    }
    assertNotExplicitlyRejected(manifest.preview, '定角色预览总图 preview', 'INVALID_CAST_MANIFEST');
    const previewDeclaredSha = assertSha256Hex(manifest.preview.sha, 'preview.sha', 'INVALID_CAST_MANIFEST');
    const previewPath = resolveContainedFile(castDir, manifest.preview.file, '定角色预览总图');
    previewActualSha = sha256File(previewPath);
    if (previewActualSha !== previewDeclaredSha || acceptSha !== previewActualSha) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'CAST_IMAGE_HASH_MISMATCH',
        `定角色预览总图指纹不符（文件 ${manifest.preview.file}：清单 ${previewDeclaredSha}，确认 ${acceptSha}，实际 ${previewActualSha}）`,
      );
    }
    previewFile = manifest.preview.file;
    previewAbsPath = previewPath;
  } else if (manifest.acceptance.sha !== undefined) {
    assertSha256Hex(manifest.acceptance.sha, 'acceptance.sha', 'INVALID_CAST_MANIFEST');
  }

  const hasTopLabels = manifest.labels !== undefined;
  if (!allowMinimal || hasTopLabels) {
    if (
      !Array.isArray(manifest.labels) ||
      manifest.labels.length === 0 ||
      manifest.labels.some((l) => typeof l !== 'string' || !l.trim())
    ) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_CAST_MANIFEST', '定角色定稿清单缺少合法的 labels 数组');
    }
  }
  if (!Array.isArray(manifest.images) || manifest.images.length === 0) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_CAST_MANIFEST', '定角色定稿清单缺少 images 数组');
  }
  if (hasTopLabels && manifest.images.length !== manifest.labels.length) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_CAST_MANIFEST', '定角色定稿清单 images 数量与 labels 不一致');
  }

  const verifiedImages = [];
  for (let i = 0; i < manifest.images.length; i += 1) {
    const img = manifest.images[i];
    if (!isPlainObject(img)) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_CAST_MANIFEST', `定角色定稿清单第 ${i + 1} 张图条目无效`);
    }
    assertNotExplicitlyRejected(img, `定角色定稿清单第 ${i + 1} 张图`, 'INVALID_CAST_MANIFEST');
    for (const subKey of ['confirmation', 'acceptance', 'approval']) {
      if (isPlainObject(img[subKey])) {
        assertNotExplicitlyRejected(img[subKey], `定角色定稿清单第 ${i + 1} 张图 ${subKey}`, 'INVALID_CAST_MANIFEST');
      }
    }
    const labelRaw = typeof img.label === 'string' && img.label.trim()
      ? img.label.trim()
      : hasTopLabels
        ? manifest.labels[i].trim()
        : '';
    if (!labelRaw) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_CAST_MANIFEST', `定角色定稿清单第 ${i + 1} 张图缺少 label`);
    }
    const declaredSha = assertSha256Hex(
      img.sha ?? img.sha256,
      `images[${i}].sha`,
      'CAST_IMAGE_HASH_MISMATCH',
    );
    let fileRel = null;
    let absPath = null;
    if (img.file !== undefined && img.file !== null && String(img.file).trim() !== '') {
      if (typeof img.file !== 'string' || !img.file.trim()) {
        throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_CAST_MANIFEST', `定角色定稿清单第 ${i + 1} 张图 file 无效`);
      }
      const imgPath = resolveContainedFile(castDir, img.file, `定角色定稿图 ${img.file}`);
      const actualSha = sha256File(imgPath);
      if (actualSha !== declaredSha) {
        throw new VsError(
          EXIT_CODES.CHECK_FAILED,
          'CAST_IMAGE_HASH_MISMATCH',
          `定稿清单图片指纹不符：${img.file}（清单 ${declaredSha}，实际 ${actualSha}）`,
        );
      }
      fileRel = img.file;
      absPath = imgPath;
    } else if (!allowMinimal) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_CAST_MANIFEST', `定角色定稿清单第 ${i + 1} 张图缺少 file`);
    }
    verifiedImages.push({
      index: i,
      label: labelRaw,
      file: fileRel,
      abs_path: absPath,
      sha256: declaredSha,
      derivedFrom: typeof img.derivedFrom === 'string' ? img.derivedFrom : null,
      prompt: typeof img.prompt === 'string' && img.prompt.trim() ? img.prompt.trim() : null,
    });
  }
  if (manifest.lock !== undefined) {
    const lockSha = assertSha256Hex(manifest.lock, 'manifest.lock', 'CAST_IMAGE_HASH_MISMATCH');
    if (lockSha !== verifiedImages[0].sha256) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'CAST_IMAGE_HASH_MISMATCH',
        `定稿清单主图锁定指纹不符（lock ${lockSha}，主图 ${verifiedImages[0].sha256}）`,
      );
    }
  }

  return {
    manifest,
    manifest_path: manifestPath,
    cast_dir: castDir,
    manifest_sha256: sha256File(manifestPath),
    preview_file: previewFile,
    preview_abs_path: previewAbsPath,
    preview_sha256: previewActualSha,
    images: verifiedImages,
  };
}

function extractManifestDeclaredId(manifest) {
  if (
    manifest.rename_from !== undefined ||
    manifest.previous_id !== undefined ||
    (isPlainObject(manifest.character) &&
      (manifest.character.rename_from !== undefined || manifest.character.previous_id !== undefined))
  ) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'CHARACTER_ID_CHANGED', '迁入片定稿更新不允许修改角色编号');
  }
  const declaredIds = [];
  if (isPlainObject(manifest.character) && manifest.character.id !== undefined) {
    if (typeof manifest.character.id !== 'string' || !manifest.character.id.trim()) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'CHARACTER_ID_CHANGED', '定稿清单 character.id 无效');
    }
    declaredIds.push(manifest.character.id.trim());
  }
  if (manifest.character_id !== undefined) {
    if (typeof manifest.character_id !== 'string' || !manifest.character_id.trim()) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'CHARACTER_ID_CHANGED', '定稿清单 character_id 无效');
    }
    declaredIds.push(manifest.character_id.trim());
  }
  if (manifest.id !== undefined) {
    if (typeof manifest.id !== 'string' || !manifest.id.trim()) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'CHARACTER_ID_CHANGED', '定稿清单 id 无效');
    }
    declaredIds.push(manifest.id.trim());
  }
  const uniqueDeclaredIds = [...new Set(declaredIds)];
  if (uniqueDeclaredIds.length > 1) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'CHARACTER_ID_CHANGED',
      `定稿清单内部角色编号冲突：${uniqueDeclaredIds.join(' / ')}`,
    );
  }
  return uniqueDeclaredIds[0] || null;
}

function copyStrictProfileFields(sourceObj, target, label) {
  if (!isPlainObject(sourceObj)) return;
  for (const [key, value] of Object.entries(sourceObj)) {
    if (key === 'id' || value === undefined) continue;
    if (FORBIDDEN_PROFILE_KEYS.has(key)) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'FORBIDDEN_CHARACTER_FIELD',
        `${label}不允许直接写入字段 ${key}（参考图与批准字段仅由已核验清单自动生成）`,
      );
    }
    if (!CHARACTER_PROFILE_FIELD_SET.has(key)) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'FORBIDDEN_CHARACTER_FIELD',
        `${label}包含不支持的角色资料字段：${key}`,
      );
    }
    target[key] = structuredClone(value);
  }
}

function readAndVerifyCastFinal(castDir, explicitId, filmCharIds) {
  const manifestPath = resolveContainedFile(castDir, 'manifest.json', '定角色定稿清单');
  const parsed = readAndVerifyCastManifestFile(manifestPath, { allowMinimal: false });
  const { manifest } = parsed;

  const manifestId = extractManifestDeclaredId(manifest);
  if (explicitId && manifestId && explicitId !== manifestId) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'CHARACTER_ID_CHANGED',
      `角色编号不一致：命令行指定 ${explicitId}，定稿清单为 ${manifestId}`,
    );
  }
  let charId = explicitId || manifestId;
  if (!charId) {
    const dirName = basename(castDir);
    const parentName = basename(dirname(castDir));
    if (filmCharIds.has(dirName)) charId = dirName;
    else if (filmCharIds.has(parentName)) charId = parentName;
  }
  if (!charId) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'CHARACTER_ID_MISSING',
      `无法确定定角色定稿对应的角色编号（请在 manifest.json 中写明 character.id 或使用 --cast <角色编号>=<目录>）：${castDir}`,
    );
  }

  const profile = {};
  if (isPlainObject(manifest.character)) {
    copyStrictProfileFields(manifest.character, profile, `角色 ${charId} manifest.character`);
  }
  for (const field of CHARACTER_PROFILE_FIELDS) {
    if (!Object.hasOwn(profile, field) && Object.hasOwn(manifest, field) && manifest[field] !== undefined) {
      profile[field] = structuredClone(manifest[field]);
    }
  }

  const inputFiles = [parsed.manifest_path];
  if (parsed.preview_abs_path) inputFiles.push(parsed.preview_abs_path);
  for (const img of parsed.images) {
    if (img.abs_path) inputFiles.push(img.abs_path);
  }

  return {
    character_id: charId,
    cast_dir: parsed.cast_dir,
    manifest_sha256: parsed.manifest_sha256,
    preview_file: parsed.preview_file,
    preview_abs_path: parsed.preview_abs_path,
    preview_sha256: parsed.preview_sha256,
    images: parsed.images,
    profile,
    source_image_sha256s: parsed.images.map((img) => img.sha256),
    change_record_sha256: null,
    change_record_image_sha256s: null,
    input_files: inputFiles,
  };
}

function resolveRefPath(rawPath, primaryDir, fallbackDir, label) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_PATH', `${label}路径不能为空`);
  }
  const trimmed = rawPath.trim();
  const allowedRoots = [resolve(primaryDir)];
  if (fallbackDir && resolve(fallbackDir) !== allowedRoots[0]) {
    allowedRoots.push(resolve(fallbackDir));
  }
  if (isAbsolute(trimmed)) {
    const absTarget = resolve(trimmed);
    const matchedRoot = allowedRoots.find((r) => {
      const rel = relative(r, absTarget);
      return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel);
    });
    if (matchedRoot) {
      return resolveContainedFile(matchedRoot, relative(matchedRoot, absTarget), label);
    }
    assertRegularFile(absTarget, label);
    let cur = dirname(absTarget);
    while (cur && cur !== dirname(cur)) {
      const st = lstatSync(cur, { throwIfNoEntry: false });
      if (st && st.isSymbolicLink()) {
        throw new VsError(EXIT_CODES.CHECK_FAILED, 'SYMLINK_FORBIDDEN', `${label}路径包含符号链接目录：${cur}`);
      }
      cur = dirname(cur);
    }
    return absTarget;
  }
  for (const root of allowedRoots) {
    const candidate = resolve(root, trimmed);
    const rel = relative(root, candidate);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
      continue;
    }
    const parts = rel.split(/[\\/]/).filter(Boolean);
    let cur = root;
    let missing = false;
    for (let i = 0; i < parts.length; i += 1) {
      cur = join(cur, parts[i]);
      const st = lstatSync(cur, { throwIfNoEntry: false });
      if (!st) {
        missing = true;
        break;
      }
      if (st.isSymbolicLink()) {
        throw new VsError(EXIT_CODES.CHECK_FAILED, 'SYMLINK_FORBIDDEN', `${label}包含符号链接：${trimmed}`);
      }
      if (i < parts.length - 1 && !st.isDirectory()) {
        throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_PATH', `${label}父路径非目录：${trimmed}`);
      }
      if (i === parts.length - 1 && (!st.isFile() || st.nlink !== 1)) {
        throw new VsError(EXIT_CODES.CHECK_FAILED, 'SYMLINK_FORBIDDEN', `${label}必须为普通文件：${trimmed}`);
      }
    }
    if (!missing) {
      return candidate;
    }
  }
  throw new VsError(EXIT_CODES.CHECK_FAILED, 'FILE_NOT_FOUND', `找不到${label}：${trimmed}`);
}

function extractProfileFromObj(obj, target, label = '角色资料') {
  if (!isPlainObject(obj)) return;
  const sub = isPlainObject(obj.fields) ? obj.fields : isPlainObject(obj.character) ? obj.character : null;
  if (sub) {
    copyStrictProfileFields(sub, target, label);
  }
  for (const field of CHARACTER_PROFILE_FIELDS) {
    if (Object.hasOwn(obj, field) && obj[field] !== undefined) {
      target[field] = structuredClone(obj[field]);
    }
  }
}

function hasProfileFieldsInObj(obj) {
  if (!isPlainObject(obj)) return false;
  if (isPlainObject(obj.fields) && Object.keys(obj.fields).length > 0) return true;
  if (isPlainObject(obj.character) && Object.keys(obj.character).length > 0) return true;
  return CHARACTER_PROFILE_FIELDS.some((field) => Object.hasOwn(obj, field) && obj[field] !== undefined);
}

function assertValidChangeRecordConfirmation(crDoc, charId, matchedChange = null) {
  assertNotExplicitlyRejected(crDoc, `角色 ${charId} 设定变更记录`, 'INVALID_CHANGE_RECORD');
  const targets = [crDoc];
  if (isPlainObject(matchedChange)) {
    assertNotExplicitlyRejected(matchedChange, `角色 ${charId} 设定变更条目`, 'INVALID_CHANGE_RECORD');
    targets.push(matchedChange);
  }
  let hasValidConfirm = false;
  for (const target of targets) {
    const conf = isPlainObject(target.confirmation) ? target.confirmation : null;
    const acc = isPlainObject(target.acceptance) ? target.acceptance : null;
    const app = isPlainObject(target.approval) ? target.approval : null;
    if (conf) assertNotExplicitlyRejected(conf, `角色 ${charId} 设定变更记录 confirmation`, 'INVALID_CHANGE_RECORD');
    if (acc) assertNotExplicitlyRejected(acc, `角色 ${charId} 设定变更记录 acceptance`, 'INVALID_CHANGE_RECORD');
    if (app) assertNotExplicitlyRejected(app, `角色 ${charId} 设定变更记录 approval`, 'INVALID_CHANGE_RECORD');
    const hasConfReply =
      conf !== null &&
      [conf.reply, conf.record, conf.quote].some((v) => typeof v === 'string' && v.trim().length > 0);
    const hasAccReply =
      acc !== null &&
      [acc.reply, acc.record, acc.quote].some((v) => typeof v === 'string' && v.trim().length > 0);
    const hasAppRecord =
      app !== null &&
      app.approved === true &&
      [app.record, app.reply, app.quote].some((v) => typeof v === 'string' && v.trim().length > 0);
    const hasDirectConfirm =
      typeof target.confirmed_by === 'string' &&
      target.confirmed_by.trim().length > 0 &&
      [target.reply, target.quote, target.record].some((v) => typeof v === 'string' && v.trim().length > 0);
    if (hasConfReply || hasAccReply || hasAppRecord || hasDirectConfirm) {
      hasValidConfirm = true;
    }
  }
  if (!hasValidConfirm) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'INVALID_CHANGE_RECORD',
      `角色 ${charId} 设定变更记录缺少本人确认依据（confirmation.reply / acceptance.reply / approval.record）`,
    );
  }
}

function canonicalExistingPath(p) {
  const abs = resolve(p);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

function assertDeclaredCharIdsMatch(pairs, charId, contextLabel) {
  for (const [fieldName, value] of pairs) {
    if (value !== undefined && value !== charId) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'CHARACTER_ID_CHANGED',
        `角色 ${charId} ${contextLabel}的 ${fieldName}（${JSON.stringify(value)}）与目标角色编号不一致`,
      );
    }
  }
}

function extractChangeShaField(rawVal, label) {
  if (typeof rawVal === 'string') {
    return {
      sha256: assertSha256Hex(rawVal, label, 'CHANGE_RECORD_HASH_MISMATCH'),
      file: null,
      label: null,
    };
  }
  if (isPlainObject(rawVal)) {
    assertNotExplicitlyRejected(rawVal, label, 'INVALID_CHANGE_RECORD');
    for (const subKey of ['confirmation', 'acceptance', 'approval']) {
      if (isPlainObject(rawVal[subKey])) {
        assertNotExplicitlyRejected(rawVal[subKey], `${label} ${subKey}`, 'INVALID_CHANGE_RECORD');
      }
    }
    return {
      sha256: assertSha256Hex(rawVal.sha256 ?? rawVal.sha, label, 'CHANGE_RECORD_HASH_MISMATCH'),
      file: typeof rawVal.file === 'string' && rawVal.file.trim() ? rawVal.file.trim() : null,
      label: typeof rawVal.label === 'string' && rawVal.label.trim() ? rawVal.label.trim() : null,
    };
  }
  throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_CHANGE_RECORD', `${label} 缺少合法 SHA-256 指纹`);
}

function isPathInsideDir(rootDir, absPath) {
  const cleanRoot = resolve(rootDir);
  const cleanAbs = resolve(absPath);
  const rel = relative(cleanRoot, cleanAbs);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return false;
  let cur = cleanRoot;
  for (const part of rel.split(/[\\/]/).filter(Boolean)) {
    cur = join(cur, part);
    const st = lstatSync(cur, { throwIfNoEntry: false });
    if (st && st.isSymbolicLink()) return false;
  }
  const realRoot = canonicalExistingPath(cleanRoot);
  const realAbs = canonicalExistingPath(cleanAbs);
  const realRel = relative(realRoot, realAbs);
  return Boolean(realRel) && !realRel.startsWith('..') && !isAbsolute(realRel);
}

function resolveRefDir(rawDir, primaryDir, fallbackDir, label) {
  if (typeof rawDir !== 'string' || !rawDir.trim()) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_PATH', `${label}目录不能为空`);
  }
  const trimmed = rawDir.trim();
  const allowedRoots = [resolve(primaryDir)];
  if (fallbackDir && resolve(fallbackDir) !== allowedRoots[0]) {
    allowedRoots.push(resolve(fallbackDir));
  }
  if (isAbsolute(trimmed)) {
    const absTarget = resolve(trimmed);
    const matchedRoot = allowedRoots.find((r) => {
      const rel = relative(r, absTarget);
      return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
    });
    if (!matchedRoot) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'OUTSIDE_FILM_DIR', `${label}不在允许目录内：${trimmed}`);
    }
    const rel = relative(matchedRoot, absTarget);
    if (!rel) {
      const st = lstatSync(matchedRoot, { throwIfNoEntry: false });
      if (!st || st.isSymbolicLink() || !st.isDirectory()) {
        throw new VsError(EXIT_CODES.CHECK_FAILED, 'SYMLINK_FORBIDDEN', `${label}无效或为符号链接：${trimmed}`);
      }
      return matchedRoot;
    }
    let cur = matchedRoot;
    for (const part of rel.split(/[\\/]/).filter(Boolean)) {
      cur = join(cur, part);
      const st = lstatSync(cur, { throwIfNoEntry: false });
      if (!st) throw new VsError(EXIT_CODES.CHECK_FAILED, 'FILE_NOT_FOUND', `找不到${label}：${trimmed}`);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new VsError(EXIT_CODES.CHECK_FAILED, 'SYMLINK_FORBIDDEN', `${label}包含符号链接或非目录：${trimmed}`);
      }
    }
    return absTarget;
  }
  for (const root of allowedRoots) {
    const candidate = resolve(root, trimmed);
    const rel = relative(root, candidate);
    if (rel.startsWith('..') || isAbsolute(rel)) {
      continue;
    }
    let cur = root;
    let missing = false;
    for (const part of rel.split(/[\\/]/).filter(Boolean)) {
      cur = join(cur, part);
      const st = lstatSync(cur, { throwIfNoEntry: false });
      if (!st) {
        missing = true;
        break;
      }
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new VsError(EXIT_CODES.CHECK_FAILED, 'SYMLINK_FORBIDDEN', `${label}包含符号链接或非目录：${trimmed}`);
      }
    }
    if (!missing) {
      const st = lstatSync(candidate, { throwIfNoEntry: false });
      if (st && !st.isSymbolicLink() && st.isDirectory()) return candidate;
    }
  }
  throw new VsError(EXIT_CODES.CHECK_FAILED, 'OUTSIDE_FILM_DIR', `${label}不存在或越出允许目录：${trimmed}`);
}

function readAndVerifyCharacterMap({
  mapPath,
  filmDir,
  defaultCastDirs = [],
  boardInfo = null,
}) {
  const absMap = resolve(String(mapPath).trim());
  assertRegularFile(absMap, '显式角色对应表');
  const mapDir = dirname(absMap);
  const mapSha = sha256File(absMap);
  const doc = readJsonFile(absMap, '显式角色对应表');
  if (!isPlainObject(doc)) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_CHARACTER_MAP', '显式角色对应表顶层必须是 JSON 对象');
  }

  let rawEntries = null;
  if (Array.isArray(doc.characters)) {
    rawEntries = doc.characters;
  } else if (isPlainObject(doc.characters)) {
    rawEntries = [];
    for (const [key, val] of Object.entries(doc.characters)) {
      if (!isPlainObject(val)) {
        rawEntries.push(null);
        continue;
      }
      if (key.trim() !== key || !key) {
        throw new VsError(EXIT_CODES.CHECK_FAILED, 'CHARACTER_ID_CHANGED', `显式角色对应表键名含非法空白：${JSON.stringify(key)}`);
      }
      if (Object.hasOwn(val, 'id') && val.id !== key) {
        throw new VsError(
          EXIT_CODES.CHECK_FAILED,
          'CHARACTER_ID_CHANGED',
          `显式角色对应表键（${key}）与内层 id（${String(val.id)}）不一致`,
        );
      }
      rawEntries.push({ ...val, id: key });
    }
  }
  if (!Array.isArray(rawEntries) || rawEntries.length === 0) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_CHARACTER_MAP', '显式角色对应表缺少 characters 条目');
  }

  // Optional fallback manifest when --cast is provided alongside --character-map (preserve explicitId & expand parent dirs!)
  let defaultManifestPath = null;
  let defaultManifestExplicitId = null;
  const explicitDefaultByChar = new Map();
  const explicitIdByManifestPath = new Map();
  const expandedDefaultManifests = [];
  for (const rawSpec of defaultCastDirs) {
    const parsed = parseCastSpec(rawSpec);
    const st = lstatSync(parsed.dirPath, { throwIfNoEntry: false });
    if (st && !st.isSymbolicLink() && st.isFile() && basename(parsed.dirPath) === 'manifest.json') {
      expandedDefaultManifests.push({ explicitId: parsed.explicitId, manifestPath: parsed.dirPath });
    } else {
      const expanded = expandCastTargets([rawSpec]);
      for (const t of expanded) {
        expandedDefaultManifests.push({ explicitId: t.explicitId, manifestPath: join(t.dir, 'manifest.json') });
      }
    }
  }
  for (const item of expandedDefaultManifests) {
    const canonM = canonicalExistingPath(item.manifestPath);
    if (item.explicitId) {
      if (explicitDefaultByChar.has(item.explicitId)) {
        throw new VsError(EXIT_CODES.CHECK_FAILED, 'DUPLICATE_CHARACTER_ID', `重复指定默认 --cast 角色编号：${item.explicitId}`);
      }
      const prevBoundId = explicitIdByManifestPath.get(canonM);
      if (prevBoundId && prevBoundId !== item.explicitId) {
        throw new VsError(
          EXIT_CODES.CHECK_FAILED,
          'CHARACTER_ID_CHANGED',
          `命令行 --cast 对同一份定稿清单绑定了冲突的角色编号（${prevBoundId} 与 ${item.explicitId}）`,
        );
      }
      explicitDefaultByChar.set(item.explicitId, item.manifestPath);
      explicitIdByManifestPath.set(canonM, item.explicitId);
    }
    if (expandedDefaultManifests.length === 1) {
      defaultManifestPath = item.manifestPath;
      defaultManifestExplicitId = item.explicitId;
    }
  }

  const manifestCache = new Map();
  const loadManifest = (mPath) => {
    const key = resolve(mPath);
    if (!manifestCache.has(key)) {
      manifestCache.set(key, readAndVerifyCastManifestFile(key, { allowMinimal: true }));
    }
    return manifestCache.get(key);
  };

  // Pre-index board image shas if boardInfo is provided
  const boardAllImageShas = new Set();
  const boardShotImageShas = new Map();
  const boardImagesBySha = boardInfo?.images_by_sha instanceof Map ? boardInfo.images_by_sha : new Map();
  if (boardInfo) {
    for (const shot of boardInfo.shots) {
      const sSet = new Set();
      for (const sha of shot.image_sha256s || []) {
        sSet.add(sha);
        boardAllImageShas.add(sha);
      }
      boardShotImageShas.set(shot.id, sSet);
    }
  }

  const results = [];
  for (let i = 0; i < rawEntries.length; i += 1) {
    const entry = rawEntries[i];
    if (!isPlainObject(entry) || typeof entry.id !== 'string' || !entry.id.trim() || entry.id !== entry.id.trim()) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'CHARACTER_ID_CHANGED', `显式角色对应表第 ${i + 1} 项缺少合法 id 或含首尾空白`);
    }
    if (entry.rename_from !== undefined || entry.previous_id !== undefined) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'CHARACTER_ID_CHANGED', '显式角色对应表不允许修改角色编号');
    }
    const charId = entry.id;

    // 1. Resolve and verify cast manifest + mapped image entries
    let manifestPath = null;
    if (entry.cast_manifest !== undefined) {
      manifestPath = resolveRefPath(entry.cast_manifest, filmDir, mapDir, `角色 ${charId} 定稿清单`);
    } else if (entry.cast_dir !== undefined) {
      const cDir = resolveRefDir(entry.cast_dir, filmDir, mapDir, `角色 ${charId} 定稿目录`);
      manifestPath = resolveContainedFile(cDir, 'manifest.json', `角色 ${charId} 定稿清单`);
    } else if (explicitDefaultByChar.has(charId)) {
      manifestPath = explicitDefaultByChar.get(charId);
    } else if (defaultManifestPath) {
      if (defaultManifestExplicitId && defaultManifestExplicitId !== charId) {
        throw new VsError(
          EXIT_CODES.CHECK_FAILED,
          'CHARACTER_ID_CHANGED',
          `默认 --cast 显式绑定的角色编号（${defaultManifestExplicitId}）与对应表角色编号（${charId}）不一致`,
        );
      }
      manifestPath = defaultManifestPath;
    } else {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'INVALID_CHARACTER_MAP',
        `角色 ${charId} 缺少 cast_manifest 或默认 --cast 定稿清单路径`,
      );
    }
    // 无论通过 cast_manifest、cast_dir 还是默认 --cast 解析清单，都按真实路径统一核对命令行显式绑定编号
    const boundCliId = explicitIdByManifestPath.get(canonicalExistingPath(manifestPath));
    if (boundCliId && boundCliId !== charId) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'CHARACTER_ID_CHANGED',
        `命令行 --cast 显式绑定的角色编号（${boundCliId}）与对应表角色编号（${charId}）不一致`,
      );
    }
    const parsedManifest = loadManifest(manifestPath);
    const manifestDeclaredId = extractManifestDeclaredId(parsedManifest.manifest);
    if (manifestDeclaredId && manifestDeclaredId !== charId) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'CHARACTER_ID_CHANGED',
        `角色 ${charId} 显式对应表与定稿清单声明的角色编号（${manifestDeclaredId}）不一致`,
      );
    }
    if (entry.manifest_sha256 !== undefined) {
      const expectedManifestSha = assertSha256Hex(
        entry.manifest_sha256,
        `角色 ${charId} manifest_sha256`,
        'CAST_IMAGE_HASH_MISMATCH',
      );
      if (parsedManifest.manifest_sha256 !== expectedManifestSha) {
        throw new VsError(
          EXIT_CODES.CHECK_FAILED,
          'CAST_IMAGE_HASH_MISMATCH',
          `角色 ${charId} 定稿清单指纹不符（对应表 ${expectedManifestSha}，实际 ${parsedManifest.manifest_sha256}）`,
        );
      }
    }

    if (!Array.isArray(entry.images) || entry.images.length === 0) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'INVALID_CHARACTER_MAP',
        `角色 ${charId} 在显式角色对应表中缺少 images 映射条目`,
      );
    }

    const mappedManifestImages = [];
    const mappedManifestShaSet = new Set();
    for (let j = 0; j < entry.images.length; j += 1) {
      const mImg = entry.images[j];
      if (!isPlainObject(mImg)) {
        throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_CHARACTER_MAP', `角色 ${charId} images[${j}] 格式无效`);
      }
      const expectedSha = assertSha256Hex(
        mImg.sha ?? mImg.sha256,
        `角色 ${charId} images[${j}].sha`,
        'CAST_IMAGE_HASH_MISMATCH',
      );
      const wantedLabel = typeof mImg.label === 'string' && mImg.label.trim() ? mImg.label.trim() : null;
      let matched = null;
      if (Number.isInteger(mImg.index)) {
        const candidate = parsedManifest.images[mImg.index];
        if (!candidate || (wantedLabel && candidate.label !== wantedLabel)) {
          throw new VsError(
            EXIT_CODES.CHECK_FAILED,
            'CAST_IMAGE_HASH_MISMATCH',
            `角色 ${charId} 对应表图片 index=${mImg.index} 在定稿清单中不存在或标签不符`,
          );
        }
        matched = candidate;
      } else if (wantedLabel) {
        const labelMatches = parsedManifest.images.filter((img) => img.label === wantedLabel);
        if (labelMatches.length === 0) {
          throw new VsError(
            EXIT_CODES.CHECK_FAILED,
            'CAST_IMAGE_HASH_MISMATCH',
            `角色 ${charId} 对应表标签「${wantedLabel}」在定稿清单中不存在`,
          );
        }
        matched = labelMatches.find((img) => img.sha256 === expectedSha) || labelMatches[0];
      } else {
        matched = parsedManifest.images.find((img) => img.sha256 === expectedSha) || null;
      }
      if (!matched || matched.sha256 !== expectedSha) {
        throw new VsError(
          EXIT_CODES.CHECK_FAILED,
          'CAST_IMAGE_HASH_MISMATCH',
          `角色 ${charId} 对应表图片指纹与定稿清单不符（标签 ${wantedLabel || `#${j}`}：对应表 ${expectedSha}，清单 ${matched?.sha256 || '无匹配'}）`,
        );
      }
      mappedManifestImages.push(matched);
      mappedManifestShaSet.add(matched.sha256);
    }

    // 2. Verify optional board image fingerprints against approved.json
    const hasDeclaredBoardImages = entry.board_images !== undefined;
    const entryVerifiedBoardShas = new Set();
    if (hasDeclaredBoardImages) {
      if (!Array.isArray(entry.board_images)) {
        throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_CHARACTER_MAP', `角色 ${charId} board_images 必须为数组`);
      }
      if (entry.board_images.length > 0 && !boardInfo) {
        throw new VsError(
          EXIT_CODES.CHECK_FAILED,
          'BOARD_IMAGE_HASH_MISMATCH',
          `角色 ${charId} 对应表声明了 board_images，但未提供 --board 分镜版本目录`,
        );
      }
      for (let bIdx = 0; bIdx < entry.board_images.length; bIdx += 1) {
        const bImg = entry.board_images[bIdx];
        const declaredSha = assertSha256Hex(
          isPlainObject(bImg) ? (bImg.sha ?? bImg.sha256) : bImg,
          `角色 ${charId} board_images[${bIdx}].sha`,
          'BOARD_IMAGE_HASH_MISMATCH',
        );
        const shotId = isPlainObject(bImg) && typeof bImg.shot === 'string' && bImg.shot.trim()
          ? bImg.shot.trim()
          : null;
        if (shotId) {
          const shotSet = boardShotImageShas.get(shotId);
          if (!shotSet || !shotSet.has(declaredSha)) {
            throw new VsError(
              EXIT_CODES.CHECK_FAILED,
              'BOARD_IMAGE_HASH_MISMATCH',
              `角色 ${charId} 对应表引用的分镜图片指纹与 approved.json 镜头 ${shotId} 不符（${declaredSha}）`,
            );
          }
        } else if (!boardAllImageShas.has(declaredSha)) {
          throw new VsError(
            EXIT_CODES.CHECK_FAILED,
            'BOARD_IMAGE_HASH_MISMATCH',
            `角色 ${charId} 对应表引用的分镜图片指纹不在 approved.json 中（${declaredSha}）`,
          );
        }
        entryVerifiedBoardShas.add(declaredSha);
      }
    }

    // 3. Verify optional post-confirmation setting change record file (never mutate it)
    assertDeclaredCharIdsMatch(
      [
        ['fields.id', entry.fields?.id],
        ['character.id', entry.character?.id],
      ],
      charId,
      '显式角色对应表',
    );
    const profile = {};
    // design 仅由显式对应表提供，不扩大定稿清单或变更记录的字段权限。
    let profileEntry = entry;
    if (isPlainObject(entry.fields) && Object.hasOwn(entry.fields, 'design')) {
      const { design, ...fields } = entry.fields;
      for (const key of FORBIDDEN_PROFILE_KEYS) {
        if (Object.hasOwn(entry, key) || Object.hasOwn(entry.character ?? {}, key)) {
          throw new VsError(EXIT_CODES.CHECK_FAILED, 'FORBIDDEN_CHARACTER_FIELD', `角色 ${charId} 不允许直接写入字段 ${key}`);
        }
      }
      if (typeof design !== 'string') {
        throw new VsError(EXIT_CODES.CHECK_FAILED, 'FORBIDDEN_CHARACTER_FIELD', `角色 ${charId} 的 fields.design 必须是字符串`);
      }
      profile.design = design;
      profileEntry = { ...entry, fields };
    }
    extractProfileFromObj(profileEntry, profile, `角色 ${charId} 显式对应表`);
    let effectiveImages = mappedManifestImages;
    let effectiveBaseDir = parsedManifest.cast_dir;
    let changeRecordSha = null;
    let changeRecordImageShas = null;
    let changeRecordSelector = null;
    const entryInputFiles = [absMap, parsedManifest.manifest_path];
    if (parsedManifest.preview_abs_path) entryInputFiles.push(parsedManifest.preview_abs_path);
    for (const img of mappedManifestImages) {
      if (img.abs_path) entryInputFiles.push(img.abs_path);
    }

    if (entry.change_record !== undefined && entry.change_record !== null) {
      if (!isPlainObject(entry.change_record)) {
        throw new VsError(
          EXIT_CODES.CHECK_FAILED,
          'INVALID_CHANGE_RECORD',
          `角色 ${charId} 的 change_record 必须为包含 file 与 sha256 的对象`,
        );
      }
      const crSpec = entry.change_record;
      const expectedCrSha = assertSha256Hex(
        crSpec.sha256 ?? crSpec.sha,
        `角色 ${charId} change_record.sha256`,
        'CHANGE_RECORD_HASH_MISMATCH',
      );
      const crPath = resolveRefPath(crSpec.file, filmDir, mapDir, `角色 ${charId} 设定变更记录`);
      entryInputFiles.push(crPath);
      changeRecordSha = sha256File(crPath);
      if (changeRecordSha !== expectedCrSha) {
        throw new VsError(
          EXIT_CODES.CHECK_FAILED,
          'CHANGE_RECORD_HASH_MISMATCH',
          `角色 ${charId} 设定变更记录文件指纹不符（对应表 ${expectedCrSha}，实际 ${changeRecordSha}）`,
        );
      }
      const crDoc = readJsonFile(crPath, `角色 ${charId} 设定变更记录`);
      if (!isPlainObject(crDoc)) {
        throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_CHANGE_RECORD', `角色 ${charId} 设定变更记录顶层必须是 JSON 对象`);
      }
      if (crDoc.images !== undefined && !Array.isArray(crDoc.images)) {
        throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_CHANGE_RECORD', `角色 ${charId} 设定变更记录 images 必须为数组`);
      }
      if (crDoc.changes !== undefined && !Array.isArray(crDoc.changes)) {
        throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_CHANGE_RECORD', `角色 ${charId} 设定变更记录 changes 必须为数组`);
      }

      const crDir = dirname(crPath);
      const hasSelectorInMap =
        crSpec.group !== undefined || crSpec.number !== undefined || crSpec.selector !== undefined;
      const isChangesArrayRecord = Array.isArray(crDoc.changes) && !Array.isArray(crDoc.images);

      if (hasSelectorInMap && !Array.isArray(crDoc.changes)) {
        throw new VsError(
          EXIT_CODES.CHECK_FAILED,
          'INVALID_CHANGE_RECORD',
          `角色 ${charId} 对应表指定了 group/number，但设定变更记录缺少 changes 数组`,
        );
      }

      if (isChangesArrayRecord) {
        // SC10: 设定变更记录为 changes:[{group,number,id,before,after,range}]（无顶层 images）
        // 拒绝在对应表手填 before/after，必须从原记录实读并核对
        if (
          Object.hasOwn(crSpec, 'before') ||
          Object.hasOwn(crSpec, 'after') ||
          (isPlainObject(crSpec.selector) &&
            (Object.hasOwn(crSpec.selector, 'before') || Object.hasOwn(crSpec.selector, 'after')))
        ) {
          throw new VsError(
            EXIT_CODES.CHECK_FAILED,
            'INVALID_CHANGE_RECORD',
            `角色 ${charId} 对应表禁止手填 change_record.before/after，必须由工具从设定变更记录原文件实读核对`,
          );
        }
        const selObj = isPlainObject(crSpec.selector) ? crSpec.selector : null;
        if (crSpec.selector !== undefined && !selObj) {
          throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_CHANGE_RECORD', `角色 ${charId} change_record.selector 必须为对象`);
        }
        if (crSpec.group !== undefined && selObj?.group !== undefined && crSpec.group !== selObj.group) {
          throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_CHANGE_RECORD', `角色 ${charId} change_record.group 与 selector.group 冲突`);
        }
        if (crSpec.number !== undefined && selObj?.number !== undefined && crSpec.number !== selObj.number) {
          throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_CHANGE_RECORD', `角色 ${charId} change_record.number 与 selector.number 冲突`);
        }
        const wantedGroup = crSpec.group !== undefined ? crSpec.group : selObj?.group;
        const wantedNumber = crSpec.number !== undefined ? crSpec.number : selObj?.number;
        if (typeof wantedGroup !== 'string' || !wantedGroup || wantedGroup !== wantedGroup.trim()) {
          throw new VsError(
            EXIT_CODES.CHECK_FAILED,
            'INVALID_CHANGE_RECORD',
            `角色 ${charId} 设定变更记录使用 changes 数组，对应表必须提供合法的非空字符串 group`,
          );
        }
        const validWantedNumber =
          (typeof wantedNumber === 'number' && Number.isFinite(wantedNumber)) ||
          (typeof wantedNumber === 'string' && wantedNumber.length > 0 && wantedNumber === wantedNumber.trim());
        if (!validWantedNumber) {
          throw new VsError(
            EXIT_CODES.CHECK_FAILED,
            'INVALID_CHANGE_RECORD',
            `角色 ${charId} 设定变更记录使用 changes 数组，对应表必须提供合法的 number`,
          );
        }

        const matchedEntries = [];
        for (let cIdx = 0; cIdx < crDoc.changes.length; cIdx += 1) {
          const item = crDoc.changes[cIdx];
          if (!isPlainObject(item)) {
            throw new VsError(
              EXIT_CODES.CHECK_FAILED,
              'INVALID_CHANGE_RECORD',
              `角色 ${charId} 设定变更记录 changes[${cIdx}] 必须为对象`,
            );
          }
          if (item.group === wantedGroup && item.number === wantedNumber) {
            matchedEntries.push(item);
          }
        }
        if (matchedEntries.length === 0) {
          throw new VsError(
            EXIT_CODES.CHECK_FAILED,
            'CHANGE_RECORD_ENTRY_NOT_FOUND',
            `角色 ${charId} 设定变更记录中找不到 group=${JSON.stringify(wantedGroup)} 且 number=${JSON.stringify(wantedNumber)} 的条目`,
          );
        }
        if (matchedEntries.length > 1) {
          throw new VsError(
            EXIT_CODES.CHECK_FAILED,
            'CHANGE_RECORD_ENTRY_AMBIGUOUS',
            `角色 ${charId} 设定变更记录中 group=${JSON.stringify(wantedGroup)} 且 number=${JSON.stringify(wantedNumber)} 命中 ${matchedEntries.length} 条，无法唯一确定`,
          );
        }
        const matchedChange = matchedEntries[0];

        // 显式否决在任意层级都必须拦截
        assertNotExplicitlyRejected(crDoc, `角色 ${charId} 设定变更记录`, 'INVALID_CHANGE_RECORD');
        for (const subKey of ['confirmation', 'acceptance', 'approval']) {
          if (isPlainObject(crDoc[subKey])) {
            assertNotExplicitlyRejected(crDoc[subKey], `角色 ${charId} 设定变更记录 ${subKey}`, 'INVALID_CHANGE_RECORD');
          }
          if (isPlainObject(matchedChange[subKey])) {
            assertNotExplicitlyRejected(matchedChange[subKey], `角色 ${charId} 设定变更条目 ${subKey}`, 'INVALID_CHANGE_RECORD');
          }
        }
        assertNotExplicitlyRejected(matchedChange, `角色 ${charId} 设定变更条目`, 'INVALID_CHANGE_RECORD');

        // 逐一核对所有声明的角色编号（区分文档顶层 id 与变更条目 id）
        assertDeclaredCharIdsMatch(
          [
            ['character_id', crDoc.character_id],
            ['character.id', crDoc.character?.id],
            ['fields.id', crDoc.fields?.id],
            ['matched.character_id', matchedChange.character_id],
            ['matched.character.id', matchedChange.character?.id],
            ['matched.fields.id', matchedChange.fields?.id],
          ],
          charId,
          '设定变更记录',
        );
        if (crSpec.id !== undefined && matchedChange.id !== crSpec.id) {
          throw new VsError(
            EXIT_CODES.CHECK_FAILED,
            'CHANGE_RECORD_ENTRY_NOT_FOUND',
            `角色 ${charId} 设定变更条目 id（${JSON.stringify(matchedChange.id)}）与对应表（${JSON.stringify(crSpec.id)}）不符`,
          );
        }

        const beforeSpec = extractChangeShaField(matchedChange.before, `角色 ${charId} 设定变更条目 before`);
        const afterSpec = extractChangeShaField(matchedChange.after, `角色 ${charId} 设定变更条目 after`);

        // 1. 实核 before 等于旧图指纹（已验证定稿清单中对应角色的旧图）
        if (!mappedManifestShaSet.has(beforeSpec.sha256)) {
          throw new VsError(
            EXIT_CODES.CHECK_FAILED,
            'CHANGE_RECORD_HASH_MISMATCH',
            `角色 ${charId} 设定变更条目 before（${beforeSpec.sha256}）与旧图指纹不符`,
          );
        }
        // 2. 实核 after 等于已确认分镜 approved.json 里的新图指纹（若对应表声明了 board_images，还须落在该角色已验证映射集合内）
        if (!boardInfo) {
          throw new VsError(
            EXIT_CODES.CHECK_FAILED,
            'BOARD_IMAGE_HASH_MISMATCH',
            `角色 ${charId} 设定变更条目需要核对分镜新图指纹（after），但未提供 --board 分镜版本目录`,
          );
        }
        if (!boardAllImageShas.has(afterSpec.sha256)) {
          throw new VsError(
            EXIT_CODES.CHECK_FAILED,
            'BOARD_IMAGE_HASH_MISMATCH',
            `角色 ${charId} 设定变更条目 after（${afterSpec.sha256}）与分镜 approved.json 新图指纹不符`,
          );
        }
        if (hasDeclaredBoardImages && !entryVerifiedBoardShas.has(afterSpec.sha256)) {
          throw new VsError(
            EXIT_CODES.CHECK_FAILED,
            'BOARD_IMAGE_HASH_MISMATCH',
            `角色 ${charId} 设定变更条目 after（${afterSpec.sha256}）不在对应表声明的 board_images 集合内`,
          );
        }

        let resolvedAfterFile = null;
        let resolvedAfterAbsPath = null;
        if (afterSpec.file) {
          const absImg = resolveRefPath(afterSpec.file, crDir, filmDir, `角色 ${charId} 变更记录新图 ${afterSpec.file}`);
          entryInputFiles.push(absImg);
          const actualImgSha = sha256File(absImg);
          if (actualImgSha !== afterSpec.sha256) {
            throw new VsError(
              EXIT_CODES.CHECK_FAILED,
              'CHANGE_RECORD_HASH_MISMATCH',
              `角色 ${charId} 设定变更条目新图文件指纹不符：${afterSpec.file}（记录 ${afterSpec.sha256}，实际 ${actualImgSha}）`,
            );
          }
          resolvedAfterFile = afterSpec.file;
          resolvedAfterAbsPath = absImg;
        } else {
          const boardImgMeta = boardImagesBySha.get(afterSpec.sha256);
          if (boardImgMeta?.abs_path && isPathInsideDir(filmDir, boardImgMeta.abs_path)) {
            resolvedAfterFile = boardImgMeta.file;
            resolvedAfterAbsPath = boardImgMeta.abs_path;
          }
        }

        const verifiedCrImages = [];
        const replacedImages = mappedManifestImages.map((img) => {
          if (img.sha256 !== beforeSpec.sha256) return img;
          const nextImg = {
            label: afterSpec.label || img.label,
            file: resolvedAfterFile,
            abs_path: resolvedAfterAbsPath,
            sha256: afterSpec.sha256,
            prompt: img.prompt ?? null,
            ...(img.derivedFrom ? { derivedFrom: img.derivedFrom } : {}),
          };
          verifiedCrImages.push(nextImg);
          return nextImg;
        });

        // 若对应表另声明了期望新图指纹，同样与实读的 after 交叉核对
        const expectedCrImageSpecs = Array.isArray(crSpec.images)
          ? crSpec.images
          : Array.isArray(crSpec.image_sha256s)
            ? crSpec.image_sha256s
            : crSpec.image_sha256 !== undefined
              ? [crSpec.image_sha256]
              : [];
        if (expectedCrImageSpecs.length > 0) {
          const crShaSet = new Set(verifiedCrImages.map((img) => img.sha256));
          for (let k = 0; k < expectedCrImageSpecs.length; k += 1) {
            const spec = expectedCrImageSpecs[k];
            const wantedSha = assertSha256Hex(
              isPlainObject(spec) ? (spec.sha ?? spec.sha256) : spec,
              `角色 ${charId} change_record 期望图片指纹[${k}]`,
              'CHANGE_RECORD_HASH_MISMATCH',
            );
            const wantedLabel = isPlainObject(spec) && typeof spec.label === 'string' && spec.label.trim()
              ? spec.label.trim()
              : null;
            const hit = wantedLabel
              ? verifiedCrImages.find((img) => img.label === wantedLabel && img.sha256 === wantedSha)
              : crShaSet.has(wantedSha);
            if (!hit) {
              throw new VsError(
                EXIT_CODES.CHECK_FAILED,
                'CHANGE_RECORD_HASH_MISMATCH',
                `角色 ${charId} 对应表引用的设定变更图片指纹与变更条目 after 不符（${wantedSha}）`,
              );
            }
          }
        }

        // 若变更记录或命中条目还带文本角色字段，必须有显式本人确认依据才允许覆写
        if (hasProfileFieldsInObj(crDoc) || hasProfileFieldsInObj(matchedChange)) {
          assertValidChangeRecordConfirmation(crDoc, charId, matchedChange);
          extractProfileFromObj(crDoc, profile, `角色 ${charId} 设定变更记录`);
          extractProfileFromObj(matchedChange, profile, `角色 ${charId} 设定变更条目`);
        }

        effectiveImages = replacedImages;
        changeRecordImageShas = [afterSpec.sha256];
        changeRecordSelector = {
          group: wantedGroup,
          number: wantedNumber,
          ...(matchedChange.id !== undefined ? { id: matchedChange.id } : {}),
        };
      } else {
        assertValidChangeRecordConfirmation(crDoc, charId);
        assertDeclaredCharIdsMatch(
          [
            ['character_id', crDoc.character_id],
            ['character.id', crDoc.character?.id],
            ['fields.id', crDoc.fields?.id],
            ['id', crDoc.id],
          ],
          charId,
          '设定变更记录',
        );
        const crBaseSha = crDoc.base_sha ?? crDoc.from_sha ?? crDoc.supersedes_sha;
        if (crBaseSha !== undefined) {
          const normBase = assertSha256Hex(crBaseSha, `角色 ${charId} 设定变更记录 base_sha`, 'CHANGE_RECORD_HASH_MISMATCH');
          if (!mappedManifestShaSet.has(normBase)) {
            throw new VsError(
              EXIT_CODES.CHECK_FAILED,
              'CHANGE_RECORD_HASH_MISMATCH',
              `角色 ${charId} 设定变更记录引用的原图指纹（${normBase}）与定稿清单不符`,
            );
          }
        }
        const verifiedCrImages = [];
        if (Array.isArray(crDoc.images)) {
          for (let k = 0; k < crDoc.images.length; k += 1) {
            const ci = crDoc.images[k];
            if (!isPlainObject(ci)) {
              throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_CHANGE_RECORD', `角色 ${charId} 设定变更记录 images[${k}] 无效`);
            }
            assertNotExplicitlyRejected(ci, `角色 ${charId} 设定变更记录 images[${k}]`, 'INVALID_CHANGE_RECORD');
            for (const subKey of ['confirmation', 'acceptance', 'approval']) {
              if (isPlainObject(ci[subKey])) {
                assertNotExplicitlyRejected(ci[subKey], `角色 ${charId} 设定变更记录 images[${k}].${subKey}`, 'INVALID_CHANGE_RECORD');
              }
            }
            const ciSha = assertSha256Hex(ci.sha ?? ci.sha256, `角色 ${charId} 变更记录 images[${k}].sha`, 'CHANGE_RECORD_HASH_MISMATCH');
            let ciFile = null;
            let ciAbsPath = null;
            if (typeof ci.file === 'string' && ci.file.trim()) {
              const absImg = resolveRefPath(ci.file, crDir, filmDir, `角色 ${charId} 变更记录图片 ${ci.file}`);
              entryInputFiles.push(absImg);
              const actualImgSha = sha256File(absImg);
              if (actualImgSha !== ciSha) {
                throw new VsError(
                  EXIT_CODES.CHECK_FAILED,
                  'CHANGE_RECORD_HASH_MISMATCH',
                  `角色 ${charId} 设定变更记录图片指纹不符：${ci.file}（记录 ${ciSha}，实际 ${actualImgSha}）`,
                );
              }
              ciFile = ci.file;
              ciAbsPath = absImg;
            }
            verifiedCrImages.push({
              label: typeof ci.label === 'string' && ci.label.trim() ? ci.label.trim() : `变更图${k + 1}`,
              file: ciFile,
              abs_path: ciAbsPath,
              sha256: ciSha,
              prompt: typeof ci.prompt === 'string' && ci.prompt.trim() ? ci.prompt.trim() : null,
            });
          }
        }
        // Cross-check image fingerprints declared on map entry's change_record against change record's verified images
        const expectedCrImageSpecs = Array.isArray(crSpec.images)
          ? crSpec.images
          : Array.isArray(crSpec.image_sha256s)
            ? crSpec.image_sha256s
            : crSpec.image_sha256 !== undefined
              ? [crSpec.image_sha256]
              : [];
        if (expectedCrImageSpecs.length > 0) {
          const crShaSet = new Set(verifiedCrImages.map((img) => img.sha256));
          for (let k = 0; k < expectedCrImageSpecs.length; k += 1) {
            const spec = expectedCrImageSpecs[k];
            const wantedSha = assertSha256Hex(
              isPlainObject(spec) ? (spec.sha ?? spec.sha256) : spec,
              `角色 ${charId} change_record 期望图片指纹[${k}]`,
              'CHANGE_RECORD_HASH_MISMATCH',
            );
            const wantedLabel = isPlainObject(spec) && typeof spec.label === 'string' && spec.label.trim()
              ? spec.label.trim()
              : null;
            const hit = wantedLabel
              ? verifiedCrImages.find((img) => img.label === wantedLabel && img.sha256 === wantedSha)
              : crShaSet.has(wantedSha);
            if (!hit) {
              throw new VsError(
                EXIT_CODES.CHECK_FAILED,
                'CHANGE_RECORD_HASH_MISMATCH',
                `角色 ${charId} 对应表引用的设定变更图片指纹与变更记录不符（${wantedSha}）`,
              );
            }
          }
        }

        // Overlay change record profile fields onto character profile
        extractProfileFromObj(crDoc, profile, `角色 ${charId} 设定变更记录`);
        if (verifiedCrImages.length > 0) {
          effectiveImages = verifiedCrImages;
          effectiveBaseDir = crDir;
          changeRecordImageShas = verifiedCrImages.map((img) => img.sha256);
        }
      }
    }

    results.push({
      character_id: charId,
      cast_dir: effectiveBaseDir,
      manifest_sha256: parsedManifest.manifest_sha256,
      preview_file: parsedManifest.preview_file,
      preview_abs_path: parsedManifest.preview_abs_path,
      preview_sha256: parsedManifest.preview_sha256,
      images: effectiveImages,
      profile,
      source_image_sha256s: mappedManifestImages.map((img) => img.sha256),
      change_record_sha256: changeRecordSha,
      change_record_image_sha256s: changeRecordImageShas,
      change_record_selector: changeRecordSelector,
      input_files: entryInputFiles,
    });
  }

  return {
    map_sha256: mapSha,
    entries: results,
  };
}

const RESERVED_CAST_DERIVED_KEYS = new Set([
  'id',
  'refs',
  'approved_refs',
  'anchor_image',
  'anchor_sha256',
  'sheet',
  'preview',
]);

function relFromAbsInsideFilm(filmDir, absPath, label) {
  const cleanFilm = resolve(filmDir);
  const cleanAbs = resolve(absPath);
  const rel = relative(cleanFilm, cleanAbs);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'OUTSIDE_FILM_DIR',
      `${label}不在片子目录内（${cleanAbs}），拒绝写入不存在的片内路径`,
    );
  }
  let cur = cleanFilm;
  for (const part of rel.split(/[\\/]/).filter(Boolean)) {
    cur = join(cur, part);
    const st = lstatSync(cur, { throwIfNoEntry: false });
    if (st && st.isSymbolicLink()) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'SYMLINK_FORBIDDEN',
        `${label}路径包含符号链接段：${cur}`,
      );
    }
  }
  const realFilm = canonicalExistingPath(cleanFilm);
  const realAbs = canonicalExistingPath(cleanAbs);
  const realRel = relative(realFilm, realAbs);
  if (!realRel || realRel.startsWith('..') || isAbsolute(realRel)) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'OUTSIDE_FILM_DIR',
      `${label}真实路径越出片子目录（${realAbs}）`,
    );
  }
  return rel.replace(/\\/g, '/');
}

function applyCharacterUpdate(oldEntry, castInfo, filmDir, { keepId = true } = {}) {
  const nextEntry = structuredClone(oldEntry);
  const refs = castInfo.images.map((img) => {
    const resolvedFile = img.abs_path
      ? relFromAbsInsideFilm(filmDir, img.abs_path, `角色 ${castInfo.character_id} 参考图 ${img.label}`)
      : img.file
        ? relFromAbsInsideFilm(filmDir, resolve(castInfo.cast_dir, img.file), `角色 ${castInfo.character_id} 参考图 ${img.label}`)
        : null;
    return {
      label: img.label,
      ...(resolvedFile ? { file: resolvedFile } : {}),
      sha256: img.sha256,
      ...(img.derivedFrom ? { derivedFrom: img.derivedFrom } : {}),
    };
  });
  const previewRel = castInfo.preview_abs_path
    ? relFromAbsInsideFilm(filmDir, castInfo.preview_abs_path, `角色 ${castInfo.character_id} 预览总图`)
    : castInfo.preview_file
      ? relFromAbsInsideFilm(filmDir, resolve(castInfo.cast_dir, castInfo.preview_file), `角色 ${castInfo.character_id} 预览总图`)
      : null;
  const updatedKeys = new Set();

  for (const [key, value] of Object.entries(castInfo.profile)) {
    if (RESERVED_CAST_DERIVED_KEYS.has(key)) continue;
    nextEntry[key] = structuredClone(value);
    updatedKeys.add(key);
  }
  if (!updatedKeys.has('prompt') && Object.hasOwn(oldEntry, 'prompt') && castInfo.images[0]?.prompt) {
    nextEntry.prompt = castInfo.images[0].prompt;
    updatedKeys.add('prompt');
  }
  nextEntry.refs = refs;
  updatedKeys.add('refs');
  if (Object.hasOwn(oldEntry, 'approved_refs')) {
    nextEntry.approved_refs = structuredClone(refs);
    updatedKeys.add('approved_refs');
  }
  if (Object.hasOwn(oldEntry, 'anchor_image') && refs[0]?.file) {
    nextEntry.anchor_image = refs[0].file;
    updatedKeys.add('anchor_image');
  }
  if (Object.hasOwn(oldEntry, 'anchor_sha256') && refs[0]?.sha256) {
    nextEntry.anchor_sha256 = refs[0].sha256;
    updatedKeys.add('anchor_sha256');
  }
  if (Object.hasOwn(oldEntry, 'sheet') && previewRel) {
    nextEntry.sheet = typeof oldEntry.sheet === 'string'
      ? previewRel
      : { file: previewRel, sha256: castInfo.preview_sha256 };
    updatedKeys.add('sheet');
  }
  if (Object.hasOwn(oldEntry, 'preview') && previewRel) {
    nextEntry.preview = { file: previewRel, sha256: castInfo.preview_sha256 };
    updatedKeys.add('preview');
  }
  if (keepId) {
    nextEntry.id = castInfo.character_id;
  }

  const changes = [];
  const allKeys = [...new Set([...Object.keys(oldEntry), ...Object.keys(nextEntry)])];
  for (const key of allKeys) {
    if (key === 'id') continue;
    if (canonicalJson(oldEntry[key] ?? null) !== canonicalJson(nextEntry[key] ?? null)) {
      changes.push({
        field: key,
        before: Object.hasOwn(oldEntry, key) ? structuredClone(oldEntry[key]) : null,
        after: Object.hasOwn(nextEntry, key) ? structuredClone(nextEntry[key]) : null,
      });
    }
  }
  const preservedFields = Object.keys(oldEntry).filter((key) => key !== 'id' && !updatedKeys.has(key));
  return { nextEntry, changes, preservedFields };
}

const BOARD_DIRECTION_CONTRACT_FIELDS = Object.freeze([
  { key: 'title', kind: 'string' },
  { key: 'shot_type', kind: 'string' },
  { key: 'camera', kind: 'string' },
  { key: 'hands_visible', kind: 'boolean' },
  { key: 'face_closeup', kind: 'boolean' },
  { key: 'camera_move', kind: 'boolean' },
  { key: 'props', kind: 'string_array' },
  { key: 'must_keep', kind: 'string_array' },
  { key: 'intentional', kind: 'string_array' },
  { key: 'never', kind: 'string_array' },
  { key: 'beat_offsets', kind: 'number_array' },
]);

const BOARD_DIRECTION_OBSERVED_FIELDS = Object.freeze([
  'act',
  'mode',
  'owner',
  'source_nodes',
  'request_sec',
  'sample',
]);

function extractBoardDirectionFields(shot) {
  if (Object.hasOwn(shot, 'direction') && shot.direction !== undefined && !isPlainObject(shot.direction)) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'INVALID_BOARD_APPROVED',
      `approved.json 镜头 ${shot.id} direction 字段类型无效：期望对象`,
      { shot_id: shot.id, field: 'direction' },
    );
  }
  if (!isPlainObject(shot.direction)) {
    return { contract: {}, observed: {} };
  }
  const contract = {};
  for (const { key, kind } of BOARD_DIRECTION_CONTRACT_FIELDS) {
    if (!Object.hasOwn(shot.direction, key) || shot.direction[key] === undefined) continue;
    const value = shot.direction[key];
    if (kind === 'string') {
      if (typeof value !== 'string') {
        throw new VsError(
          EXIT_CODES.CHECK_FAILED,
          'INVALID_BOARD_APPROVED',
          `approved.json 镜头 ${shot.id} 字段 ${key} 类型无效：期望字符串`,
          { shot_id: shot.id, field: key },
        );
      }
      contract[key] = value;
    } else if (kind === 'boolean') {
      if (typeof value !== 'boolean') {
        throw new VsError(
          EXIT_CODES.CHECK_FAILED,
          'INVALID_BOARD_APPROVED',
          `approved.json 镜头 ${shot.id} 字段 ${key} 类型无效：期望布尔值`,
          { shot_id: shot.id, field: key },
        );
      }
      contract[key] = value;
    } else if (kind === 'string_array') {
      if (!Array.isArray(value) || !value.every((entry) => typeof entry === 'string')) {
        throw new VsError(
          EXIT_CODES.CHECK_FAILED,
          'INVALID_BOARD_APPROVED',
          `approved.json 镜头 ${shot.id} 字段 ${key} 类型无效：期望字符串数组`,
          { shot_id: shot.id, field: key },
        );
      }
      contract[key] = [...value];
    } else if (kind === 'number_array') {
      if (!Array.isArray(value) || !value.every((entry) => typeof entry === 'number' && Number.isFinite(entry))) {
        throw new VsError(
          EXIT_CODES.CHECK_FAILED,
          'INVALID_BOARD_APPROVED',
          `approved.json 镜头 ${shot.id} 字段 ${key} 类型无效：期望有限数字数组`,
          { shot_id: shot.id, field: key },
        );
      }
      contract[key] = [...value];
    }
  }
  const observed = {};
  for (const key of BOARD_DIRECTION_OBSERVED_FIELDS) {
    if (Object.hasOwn(shot.direction, key) && shot.direction[key] !== undefined) {
      observed[key] = structuredClone(shot.direction[key]);
    }
  }
  return { contract, observed };
}

function mergeShotNever(boardNever, oldNever) {
  const merged = [...boardNever];
  const boardStrings = new Set(boardNever);
  const appendedFromOld = [];
  if (Array.isArray(oldNever)) {
    for (const entry of oldNever) {
      if (typeof entry === 'string') {
        if (!boardStrings.has(entry)) {
          merged.push(entry);
          appendedFromOld.push(entry);
        }
      } else if (entry !== undefined && entry !== null) {
        const cloned = structuredClone(entry);
        merged.push(cloned);
        appendedFromOld.push(cloned);
      }
    }
  } else if (typeof oldNever === 'string' && oldNever.trim() && !boardStrings.has(oldNever)) {
    merged.push(oldNever);
    appendedFromOld.push(oldNever);
  }
  return { merged, appendedFromOld };
}

function normalizeContractCheckItem(raw, fallbackId, defaultKind = 'must', defaultDetector = 'vision') {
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

function collectContractSourceIds(list, prefix, defaultKind, defaultDetector, source, out) {
  if (!Array.isArray(list)) return;
  for (let idx = 0; idx < list.length; idx += 1) {
    const item = normalizeContractCheckItem(list[idx], `${prefix}.${idx + 1}`, defaultKind, defaultDetector);
    if (item && item.id) {
      out.push({
        id: item.id,
        source,
        kind: item.kind,
        detector: item.detector,
        text: item.text,
        question: item.question,
      });
    }
  }
}

function collectShotContractItems(shot, filmDoc, bibleDoc) {
  const out = [];
  if (bibleDoc) {
    collectContractSourceIds(bibleDoc.items, 'bible.item', 'must', 'vision', 'bible.items', out);
    collectContractSourceIds(bibleDoc.rules, 'bible.rule', 'must', 'vision', 'bible.rules', out);
    collectContractSourceIds(bibleDoc.traits, 'bible.trait', 'must', 'vision', 'bible.traits', out);
    collectContractSourceIds(bibleDoc.never, 'bible.never', 'never', 'vision', 'bible.never', out);
    if (Array.isArray(bibleDoc.characters)) {
      bibleDoc.characters.forEach((char, cIdx) => {
        if (!char || typeof char !== 'object') return;
        const prefix = `bible.${char.id || `char${cIdx + 1}`}`;
        collectContractSourceIds(char.traits, prefix, 'must', 'vision', 'bible.char.traits', out);
        collectContractSourceIds(char.iron_rules, `${prefix}.rule`, 'must', 'vision', 'bible.char.iron_rules', out);
        collectContractSourceIds(char.never, `${prefix}.never`, 'never', 'vision', 'bible.char.never', out);
      });
    }
  }
  collectContractSourceIds(filmDoc?.style?.iron_rules, 'film.iron_rule', 'must', 'vision', 'film.style.iron_rules', out);
  collectContractSourceIds(filmDoc?.style?.must, 'film.must', 'must', 'vision', 'film.style.must', out);
  collectContractSourceIds(filmDoc?.style?.never, 'film.never', 'never', 'vision', 'film.style.never', out);
  if (Array.isArray(filmDoc?.characters)) {
    filmDoc.characters.forEach((char, cIdx) => {
      if (!char || typeof char !== 'object') return;
      const prefix = `film.char.${char.id || char.name || cIdx + 1}`;
      collectContractSourceIds(char.iron_rules, prefix, 'must', 'vision', 'film.char.iron_rules', out);
    });
  }
  collectContractSourceIds(shot.must_keep, `shot.${shot.id}.must`, 'must', 'vision', 'shot.must_keep', out);
  collectContractSourceIds(shot.never, `shot.${shot.id}.never`, 'never', 'vision', 'shot.never', out);
  if (shot.hands_visible) {
    out.push({
      id: 'hands.count',
      source: 'shot.hands_visible',
      kind: 'never',
      detector: 'vision',
      text: '不得出现多余、缺失或畸形手指',
      question: '逐只数手指，写出位置和根数；是否存在多余、缺失或畸形手指？',
    });
  }
  if (shot.face_closeup) {
    out.push({
      id: 'face.closeup',
      source: 'shot.face_closeup',
      kind: 'must',
      detector: 'vision',
      text: '主角脸部特写须与设定卡一致并通过双人复核',
      question: '主角脸部特写的五官、脸型与年龄感是否与设定卡逐条一致？',
    });
  }
  const props = Array.isArray(shot.props) ? shot.props : [];
  if (props.length > 0) {
    const propsText = props
      .map((p) => (typeof p === 'string' ? p : p && typeof p === 'object' ? `${p.name || ''}${p.detail ? `(${p.detail})` : ''}` : ''))
      .filter(Boolean)
      .join('、');
    out.push({
      id: 'props.continuity',
      source: 'shot.props',
      kind: 'must',
      detector: 'vision',
      text: `服饰与道具保持连续：${propsText}`,
      question: `画面中的服饰与道具是否与契约列表一致（${propsText}）？`,
    });
  }
  if (shot.targets && typeof shot.targets === 'object' && (shot.targets.hero_image || shot.targets.avg_luma !== null || shot.targets.warmth_rb !== null)) {
    out.push({
      id: 'ref_stats',
      source: 'shot.targets',
      kind: 'must',
      detector: 'program',
      text: '平均亮度与冷暖 R/B 比在参考帧容差范围内',
      question: '画面平均亮度与冷暖 R/B 比是否落在参考帧容差内？',
    });
  }
  const requiredChain = Array.isArray(filmDoc?.required_chain) ? filmDoc.required_chain : [];
  if (requiredChain.length > 0) {
    out.push({
      id: 'chain.required',
      source: 'film.required_chain',
      kind: 'must',
      detector: 'program',
      text: `必做后期链路完整：${requiredChain.join(' → ')}`,
      question: `输入关键帧是否已完成必做后期链路（${requiredChain.join(' → ')}）？`,
    });
  }
  return out;
}

function contractItemContentSig(entry) {
  return canonicalJson({
    kind: entry.kind,
    detector: entry.detector,
    text: entry.text,
    question: entry.question,
  });
}

function assertNoNewShotContractIdConflict(oldShot, updatedShot, oldFilm, nextFilm, oldBible, nextBible) {
  const oldById = new Map();
  for (const item of collectShotContractItems(oldShot, oldFilm, oldBible)) {
    const arr = oldById.get(item.id) || [];
    arr.push(item);
    oldById.set(item.id, arr);
  }
  const nextById = new Map();
  for (const item of collectShotContractItems(updatedShot, nextFilm, nextBible)) {
    const arr = nextById.get(item.id) || [];
    arr.push(item);
    nextById.set(item.id, arr);
  }
  for (const [itemId, nextEntries] of nextById.entries()) {
    if (nextEntries.length <= 1) continue;
    if (!nextEntries.some((entry) => entry.source.startsWith('shot.'))) continue;
    const winnerSig = contractItemContentSig(nextEntries[nextEntries.length - 1]);
    const hasDistinctOverwrite = nextEntries
      .slice(0, -1)
      .some((entry) => contractItemContentSig(entry) !== winnerSig);
    if (!hasDistinctOverwrite) continue;
    const oldEntries = oldById.get(itemId) || [];
    if (canonicalJson(oldEntries) !== canonicalJson(nextEntries)) {
      const sources = nextEntries.map((entry) => entry.source);
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'SHOT_CONTRACT_ID_CONFLICT',
        `镜头 ${updatedShot.id} 更新后验片项编号冲突（${itemId}，来源：${sources.join('、')}），拒绝写入以防必保或禁止项被覆盖`,
        { shot_id: updatedShot.id, item_id: itemId, sources },
      );
    }
  }
}

function readAndVerifyBoardApproved(boardInput) {
  const absInput = resolve(String(boardInput ?? '').trim());
  const st = lstatSync(absInput, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink()) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_BOARD_DIR', `分镜版本路径不存在或为符号链接：${absInput}`);
  }
  const approvedPath = st.isDirectory() ? join(absInput, 'approved.json') : absInput;
  if (!st.isDirectory() && basename(approvedPath) !== 'approved.json') {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_BOARD_DIR', `分镜依据必须是版本目录或 approved.json：${absInput}`);
  }
  assertRegularFile(approvedPath, '分镜定稿 approved.json');
  const approvedSha = sha256File(approvedPath);
  const approved = readJsonFile(approvedPath, '分镜定稿 approved.json');
  if (!isPlainObject(approved)) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_BOARD_APPROVED', 'approved.json 顶层必须是 JSON 对象');
  }

  const requiredSections = ['script', 'frames', 'segments'];
  const sectionsToCheck = approved.dialogue !== undefined
    ? [...requiredSections, 'dialogue']
    : requiredSections;
  let canonicalVersion = null;
  let canonicalRecord = null;
  for (const key of sectionsToCheck) {
    const section = approved[key];
    if (!isPlainObject(section) || !isPlainObject(section.approval) || section.approval.approved !== true) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_BOARD_APPROVED', `approved.json 的 ${key} 未确认通过`);
    }
    if (typeof section.approval.record !== 'string' || !section.approval.record.trim()) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_BOARD_APPROVED', `approved.json 的 ${key} 缺少有效用户确认记录（approval.record）`);
    }
    const secVersion = section.version;
    const appVersion = section.approval.version;
    if (
      !Number.isSafeInteger(secVersion) ||
      secVersion < 1 ||
      !Number.isSafeInteger(appVersion) ||
      appVersion !== secVersion
    ) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'INVALID_BOARD_APPROVED',
        `approved.json 的 ${key} 版本号（${String(secVersion)}）与批准版本（${String(appVersion)}）无效或不一致`,
      );
    }
    const normRecord = section.approval.record.trim();
    if (canonicalVersion === null) {
      canonicalVersion = secVersion;
      canonicalRecord = normRecord;
    } else if (secVersion !== canonicalVersion) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'INVALID_BOARD_APPROVED',
        `approved.json 各节版本号不一致（${key} 为 v${secVersion}，script 为 v${canonicalVersion}）`,
      );
    } else if (normRecord !== canonicalRecord) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'INVALID_BOARD_APPROVED',
        `approved.json 各节确认记录不一致（${key} 与 script 不同）`,
      );
    }
  }

  const rawShots = approved.script?.data?.shots;
  const rawFrames = approved.frames?.data;
  const rawSegments = approved.segments?.data;
  if (!Array.isArray(rawShots) || rawShots.length === 0) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_BOARD_APPROVED', 'approved.json 缺少 script.data.shots');
  }
  if (!Array.isArray(rawFrames) || rawFrames.length !== rawShots.length) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_BOARD_APPROVED', 'approved.json 的 frames.data 与镜头数量不一致');
  }
  if (!Array.isArray(rawSegments) || rawSegments.length === 0) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_BOARD_APPROVED', 'approved.json 缺少 segments.data');
  }

  const versionDir = dirname(approvedPath);
  const siblingBoardDir = join(versionDir, 'board');
  const siblingStat = lstatSync(siblingBoardDir, { throwIfNoEntry: false });
  if (siblingStat && siblingStat.isSymbolicLink()) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'SYMLINK_FORBIDDEN', `分镜素材目录不允许为符号链接：${siblingBoardDir}`);
  }
  const verifyBoardAssets = Boolean(siblingStat && siblingStat.isDirectory());

  const seenIds = new Set();
  const derivedShots = [];
  const boardInputFiles = [approvedPath];
  const boardImagesBySha = new Map();
  const normalizeBoardCharList = (rawList, shotId, fieldLabel) =>
    rawList.map((entry) => {
      if (typeof entry === 'string' && entry.trim()) return entry.trim();
      if (isPlainObject(entry) && typeof entry.id === 'string' && entry.id.trim()) return entry.id.trim();
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'INVALID_BOARD_APPROVED',
        `approved.json 镜头 ${shotId} ${fieldLabel} 条目无效`,
      );
    });
  for (let i = 0; i < rawShots.length; i += 1) {
    const s = rawShots[i];
    const f = rawFrames[i];
    if (!isPlainObject(s) || typeof s.id !== 'string' || !s.id.trim() || s.id.trim() !== s.id) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_BOARD_APPROVED', `approved.json 第 ${i + 1} 镜镜号无效`);
    }
    if (seenIds.has(s.id)) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_BOARD_APPROVED', `approved.json 镜号重复：${s.id}`);
    }
    seenIds.add(s.id);
    const rawDuration = Object.hasOwn(s, 'seconds') ? s.seconds : s.duration_sec;
    if (typeof rawDuration !== 'number' || !Number.isFinite(rawDuration) || rawDuration <= 0) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'INVALID_BOARD_APPROVED',
        `approved.json 镜头 ${s.id} 缺少合法正数时长`,
      );
    }
    if (!isPlainObject(f) || f.id !== s.id) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'INVALID_BOARD_APPROVED',
        `approved.json 第 ${i + 1} 镜的 frames.data 镜号（${String(f?.id)}）与剧本（${s.id}）不一致`,
      );
    }
    let framesMode = null;
    const shotImageShas = [];
    const verifiedBoardImages = [];
    if (Array.isArray(f.images) && f.images.length > 0) {
      for (let imgIdx = 0; imgIdx < f.images.length; imgIdx += 1) {
        const img = f.images[imgIdx];
        if (!isPlainObject(img)) {
          throw new VsError(
            EXIT_CODES.CHECK_FAILED,
            'INVALID_BOARD_APPROVED',
            `approved.json 镜头 ${s.id} 的 frames.images[${imgIdx}] 条目无效`,
          );
        }
        const imgFile = typeof img.file === 'string' && img.file.trim() ? img.file.trim() : null;
        const rawSha = img.sha256 ?? img.sha;
        if (verifyBoardAssets) {
          if (!imgFile) {
            throw new VsError(
              EXIT_CODES.CHECK_FAILED,
              'INVALID_BOARD_APPROVED',
              `approved.json 镜头 ${s.id} 的 frames.images[${imgIdx}] 缺少 file`,
            );
          }
          if (rawSha === undefined) {
            throw new VsError(
              EXIT_CODES.CHECK_FAILED,
              'INVALID_BOARD_APPROVED',
              `approved.json 镜头 ${s.id} 的 frames.images[${imgIdx}] 缺少 sha256`,
            );
          }
        } else if (!imgFile && rawSha === undefined) {
          throw new VsError(
            EXIT_CODES.CHECK_FAILED,
            'INVALID_BOARD_APPROVED',
            `approved.json 镜头 ${s.id} 的 frames.images[${imgIdx}] 缺少 file 与 sha256`,
          );
        }
        let declared = null;
        let verifiedAbsImg = null;
        if (rawSha !== undefined) {
          declared = assertSha256Hex(rawSha, `分镜 ${s.id} 素材 sha256`, 'BOARD_ASSET_HASH_MISMATCH');
          shotImageShas.push(declared);
        }
        if (verifyBoardAssets && imgFile) {
          const absImg = resolveContainedFile(siblingBoardDir, imgFile, `分镜 ${s.id} 素材`);
          boardInputFiles.push(absImg);
          const actual = sha256File(absImg);
          if (actual !== declared) {
            throw new VsError(
              EXIT_CODES.CHECK_FAILED,
              'BOARD_ASSET_HASH_MISMATCH',
              `分镜素材指纹不符：${s.id}/${imgFile}（清单 ${declared}，实际 ${actual}）`,
            );
          }
          verifiedAbsImg = absImg;
          verifiedBoardImages.push({ file: imgFile, abs_path: absImg, sha256: declared });
        }
        if (declared !== null) {
          if (!boardImagesBySha.has(declared) || (!boardImagesBySha.get(declared).abs_path && verifiedAbsImg)) {
            boardImagesBySha.set(declared, {
              shot_id: s.id,
              file: imgFile,
              abs_path: verifiedAbsImg,
            });
          }
        }
      }
      framesMode = f.images.length > 1 ? 'first_last' : 'first';
      if (f.frames !== undefined && f.frames !== framesMode) {
        throw new VsError(
          EXIT_CODES.CHECK_FAILED,
          'INVALID_BOARD_APPROVED',
          `approved.json 镜头 ${s.id} 的 frames（${f.frames}）与图片张数（${f.images.length}）冲突`,
        );
      }
    } else if (f.frames === 'first' || f.frames === 'first_last') {
      framesMode = f.frames;
    } else {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'INVALID_BOARD_APPROVED',
        `approved.json 镜头 ${s.id} 无法推出首尾帧做法（缺少 images 或 frames）`,
      );
    }

    // 迁入剧本可能保留空占位。没有嵌套清单时，顶层 [] 仍表示清空出镜角色。
    const hasDirectionList = Array.isArray(s.direction?.characters);
    const hasTopList = (value) => {
      if (value == null) return false;
      if (!hasDirectionList) return true;
      if (Array.isArray(value)) return value.length > 0;
      return typeof value !== 'string' || value.trim() !== '';
    };
    let topCharacters;
    if (hasTopList(s.characters)) {
      if (!Array.isArray(s.characters)) {
        throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_BOARD_APPROVED', `approved.json 镜头 ${s.id} characters 必须为数组`);
      }
      topCharacters = normalizeBoardCharList(s.characters, s.id, 'characters');
    } else if (hasTopList(s.cast)) {
      if (Array.isArray(s.cast)) {
        topCharacters = normalizeBoardCharList(s.cast, s.id, 'cast');
      } else if (typeof s.cast === 'string' && s.cast.trim()) {
        topCharacters = [s.cast.trim()];
      } else {
        throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_BOARD_APPROVED', `approved.json 镜头 ${s.id} cast 格式无效`);
      }
    }

    let dirCharacters;
    if (isPlainObject(s.direction)) {
      if (s.direction.characters !== undefined && s.direction.characters !== null) {
        if (!Array.isArray(s.direction.characters)) {
          throw new VsError(
            EXIT_CODES.CHECK_FAILED,
            'INVALID_BOARD_APPROVED',
            `approved.json 镜头 ${s.id} direction.characters 必须为数组`,
          );
        }
        dirCharacters = normalizeBoardCharList(s.direction.characters, s.id, 'direction.characters');
      } else if (s.direction.cast !== undefined && s.direction.cast !== null) {
        if (Array.isArray(s.direction.cast)) {
          dirCharacters = normalizeBoardCharList(s.direction.cast, s.id, 'direction.cast');
        } else if (typeof s.direction.cast === 'string' && s.direction.cast.trim()) {
          dirCharacters = [s.direction.cast.trim()];
        } else {
          throw new VsError(
            EXIT_CODES.CHECK_FAILED,
            'INVALID_BOARD_APPROVED',
            `approved.json 镜头 ${s.id} direction.cast 格式无效`,
          );
        }
      }
    }

    if (topCharacters !== undefined && dirCharacters !== undefined && canonicalJson(topCharacters) !== canonicalJson(dirCharacters)) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'INVALID_BOARD_APPROVED',
        `approved.json 镜头 ${s.id} 顶层角色列表与 direction.characters 不一致`,
      );
    }
    const boardCharacters = topCharacters !== undefined ? topCharacters : dirCharacters;
    const dirFields = extractBoardDirectionFields(s);

    derivedShots.push({
      id: s.id,
      duration_sec: rawDuration,
      frames: framesMode,
      image_sha256s: shotImageShas,
      verified_board_images: verifiedBoardImages,
      direction_contract: dirFields.contract,
      direction_observed: dirFields.observed,
      ...(boardCharacters !== undefined ? { characters: boardCharacters } : {}),
    });
  }

  const segIds = [];
  for (const seg of rawSegments) {
    if (!isPlainObject(seg) || !Array.isArray(seg.ids) || seg.ids.length === 0) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_BOARD_APPROVED', 'approved.json 分段条目缺少 ids');
    }
    segIds.push(...seg.ids);
  }
  const boardIds = derivedShots.map((s) => s.id);
  if (segIds.length !== boardIds.length || segIds.some((id, idx) => id !== boardIds[idx])) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_BOARD_APPROVED', 'approved.json 分段表镜号与剧本不一致');
  }

  return {
    approved_path: approvedPath,
    approved_sha256: approvedSha,
    version: canonicalVersion,
    shots: derivedShots,
    productionSegments: rawSegments,
    mapped: approved.script.data.migration_preview !== undefined,
    images_by_sha: boardImagesBySha,
    input_files: boardInputFiles,
  };
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildCharacterMatchTerms(charId, oldFilmChar, oldBibleChar, newChar) {
  const idRegex = /^[A-Za-z0-9_.-]+$/.test(charId)
    ? new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(charId)}(?![A-Za-z0-9_])`)
    : null;
  const phrases = new Set();
  const collectChar = (entry) => {
    if (!isPlainObject(entry)) return;
    if (typeof entry.name === 'string' && entry.name.trim().length >= 2) phrases.add(entry.name.trim());
    if (typeof entry.anchor_image === 'string' && entry.anchor_image.trim()) {
      phrases.add(entry.anchor_image.trim());
      const base = basename(entry.anchor_image.trim());
      if (base.length >= 3) phrases.add(base);
    }
    for (const arrField of ['traits', 'iron_rules']) {
      if (Array.isArray(entry[arrField])) {
        for (const item of entry[arrField]) {
          if (typeof item === 'string' && item.trim().length >= 2) phrases.add(item.trim());
        }
      }
    }
    for (const refField of ['refs', 'approved_refs']) {
      if (Array.isArray(entry[refField])) {
        for (const ref of entry[refField]) {
          if (typeof ref === 'string' && ref.trim().length >= 4) {
            phrases.add(ref.trim());
          } else if (isPlainObject(ref)) {
            if (typeof ref.file === 'string' && ref.file.trim()) {
              phrases.add(ref.file.trim());
              const base = basename(ref.file.trim());
              if (base.length >= 3) phrases.add(base);
            }
            if (typeof ref.sha256 === 'string' && ref.sha256.trim()) phrases.add(ref.sha256.trim().toLowerCase());
          }
        }
      }
    }
  };
  collectChar(oldFilmChar);
  collectChar(oldBibleChar);
  collectChar(newChar);
  return { id: charId, idRegex, phrases: [...phrases] };
}

function collectTextLeaves(value, fieldPath, out) {
  if (typeof value === 'string') {
    if (value.trim()) out.push({ field: fieldPath, text: value });
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, idx) => collectTextLeaves(item, `${fieldPath}[${idx}]`, out));
    return;
  }
  if (isPlainObject(value)) {
    for (const [k, v] of Object.entries(value)) {
      collectTextLeaves(v, fieldPath ? `${fieldPath}.${k}` : k, out);
    }
  }
}

function detectShotCharacterReferences(shot, matchers) {
  const charIds = new Set();
  const refs = [];
  const seenRefKey = new Set();
  const addRef = (characterId, field, value) => {
    const key = `${characterId}|${field}|${value}`;
    if (seenRefKey.has(key)) return;
    seenRefKey.add(key);
    charIds.add(characterId);
    refs.push({ character_id: characterId, field, value });
  };

  if (Array.isArray(shot.characters)) {
    shot.characters.forEach((entry, idx) => {
      const id = typeof entry === 'string' ? entry.trim() : isPlainObject(entry) && typeof entry.id === 'string' ? entry.id.trim() : '';
      if (id) addRef(id, `characters[${idx}]`, id);
    });
  }

  const scanFields = [
    'character_refs',
    'refs',
    'must_keep',
    'never',
    'props',
    'title',
    'prompt',
    'action',
    'description',
    'targets',
  ];
  const leaves = [];
  for (const field of scanFields) {
    if (Object.hasOwn(shot, field) && shot[field] !== undefined) {
      collectTextLeaves(shot[field], field, leaves);
    }
  }

  for (const matcher of matchers) {
    for (const leaf of leaves) {
      const matchedId = matcher.idRegex
        ? matcher.idRegex.test(leaf.text)
        : leaf.text.includes(matcher.id);
      if (matchedId) {
        addRef(matcher.id, leaf.field, leaf.text);
        continue;
      }
      const lowerText = leaf.text.toLowerCase();
      for (const phrase of matcher.phrases) {
        if (leaf.text.includes(phrase) || (SHA256_HEX_RE.test(phrase) && lowerText.includes(phrase))) {
          addRef(matcher.id, leaf.field, leaf.text);
          break;
        }
      }
    }
  }

  return {
    characters: [...charIds],
    references: refs,
  };
}

function safeRealPath(filePath) {
  try {
    return realpathSync(filePath);
  } catch {
    return resolve(filePath);
  }
}

function assertNoInputOutputOverlap(inputPaths, outputTargets) {
  const outputMap = new Map();
  for (const out of outputTargets) {
    outputMap.set(safeRealPath(out.abs), out.rel);
    outputMap.set(resolve(out.abs), out.rel);
  }
  for (const inp of inputPaths) {
    if (!inp) continue;
    const hit = outputMap.get(safeRealPath(inp)) || outputMap.get(resolve(inp));
    if (hit) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'INPUT_OUTPUT_OVERLAP',
        `依据输入路径与待写入输出文件重合（${hit}），拒绝覆盖依据文件自身`,
      );
    }
  }
}

function requireDirector(condition, message) {
  if (!condition) throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_DIRECTOR', message);
}

const directorAddress = value => typeof value === 'string' && /^(?:[\w-]+::)?[\w-]+$/.test(value);
const bareSession = value => value.split('::').at(-1);

function directorRecords(text, from, to, route, digestSha, at, film, proofs) {
  const latest = new Map();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { /* 下方统一拒绝 */ }
    const key = row?.worker_id || row?.session_id;
    requireDirector(typeof key === 'string' && key.trim(), '派工登记缺少有效身份');
    latest.set(key, row);
  }
  const active = [...latest.values()].filter(w => !w.archived &&
    !['archived', 'closed', 'replaced', 'inactive', 'released', 'finished', 'removed'].includes(w.status));
  const leads = active.filter(w => ['lead', 'director'].includes(w.role) ||
    ['video-director', 'video-lead'].includes(w.model_group));
  requireDirector(leads.length === 1 && directorAddress(leads[0].session_id) &&
    bareSession(leads[0].session_id) === bareSession(from),
    '在册导演与旧主控不一致');
  for (const w of active) {
    if (w === leads[0]) continue;
    requireDirector(![w.session_id, w.worker_id].some(id => typeof id === 'string' && bareSession(id) === bareSession(to)),
      '新导演已有其他在册职责');
    if (['qc', 'qc-b'].includes(w.role) || ['video-qc', 'video-qc-b'].includes(w.model_group)) continue;
    // dispatch record 保留会话与路由组，但组内有多个候选，只有实际回执能补齐型号。
    const models = [w.current_route?.model, w.model].filter(m => m !== undefined);
    const id = w.session_id || w.worker_id;
    const proof = proofs.get(bareSession(id));
    if (proof) {
      requireDirector(proof.session_id === id || proof.session_id === bareSession(id), '制作回执地址不一致');
      models.push(proof.model);
      proofs.delete(bareSession(id));
    }
    requireDirector(models.length > 0, '缺少制作方实际型号，请在回执文件附 maker_digests');
    for (const model of models) {
      const raw = typeof model === 'string' && model.trim().toLowerCase();
      const name = raw && raw.split('/').at(-1);
      requireDirector(name && raw !== 'n/a' && !['unknown', 'auto', 'default', '-', 'null', 'undefined'].includes(name)
        && name !== route.model, '制作方型号缺失或与新导演相同');
    }
  }
  requireDirector(!proofs.size, '制作回执未匹配在册制作方');
  return [
    { ...leads[0], status: 'replaced', replaced_by: to, recorded_at: at },
    { type: 'worker', role: 'lead', model_group: 'video-lead', session_id: to, status: 'active',
      current_route: route, receipt_sha256: digestSha, recorded_at: at, film: film.codename },
  ];
}

export function replaceDirector({ filmDir, from, to, toDigest, dryRun = false, env, configPath, pubPath }) {
  requireDirector([filmDir, toDigest].every(s => typeof s === 'string' && s.trim()) &&
    directorAddress(from) && directorAddress(to) && bareSession(from) !== bareSession(to),
    '请指定片子目录、不同的新旧主控地址和新主控回执');
  const dir = resolve(filmDir);
  requireDirector(lstatSync(dir).isDirectory(), '片子目录不能是链接');
  const filmPath = join(dir, 'film.json');
  const markerPath = join(dir, LEGACY_MIGRATION_MARKER);
  const workersPath = join(dir, 'workers.jsonl');
  const lock = join(dir, '.roll-ledger.lock');
  const ledger = join(dir, 'roll-ledger.jsonl');
  function checkStage() {
    if (hasProduction(dir, { env, configPath, pubPath })) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'ACTIVE_PRODUCTION_G0', '已有有效新版 g0 开拍批准，不能换导演');
    }
    if (lstatSync(ledger, { throwIfNoEntry: false })) {
      assertRegularFile(ledger, '开拍账本');
      requireDirector(!readFileSync(ledger, 'utf8').trim(), '已有开拍记录，不能换导演');
    }
  }
  requireDirector(!lstatSync(lock, { throwIfNoEntry: false }), '开拍或换导演操作进行中');
  assertRegularFile(filmPath, 'film.json');
  const migration = readLegacyMigration(dir, { required: true });
  checkStage();
  const original = readFileSync(filmPath, 'utf8');
  const markerRaw = readFileSync(markerPath, 'utf8');
  const hash = raw => sha256Buffer(Buffer.from(raw, 'utf8'));
  requireDirector(hash(original) === migration.film_sha256 && hash(markerRaw) === migration.sha256,
    '迁入材料已变更，请重新核对');
  const film = JSON.parse(original);
  requireDirector(directorAddress(film.director_session) &&
    bareSession(film.director_session) === bareSession(from) &&
    ['draft', 'active'].includes(film.status),
    '请核对当前导演和片子状态');
  assertRegularFile(toDigest, '新主控回执');
  const raw = readFileSync(toDigest, 'utf8');
  const { digestRoute, isOpus56 } = createRequire(import.meta.url)('../../../approve-exec/scripts/lib/seat-check.mjs');
  let route;
  const proofs = new Map();
  try {
    const doc = JSON.parse(raw);
    if (doc?.archived || doc?.closed || doc?.producing || ['archived', 'closed', 'deleted'].includes(doc?.status) ||
        isOpus56(doc)) throw new Error();
    route = digestRoute(raw, '导演', to);
    if (doc.maker_digests !== undefined && !Array.isArray(doc.maker_digests)) throw new Error();
    for (const proof of doc.maker_digests ?? []) {
      const actual = digestRoute(JSON.stringify(proof), '制作');
      const id = bareSession(proof.session_id);
      if (!directorAddress(proof.session_id) || proofs.has(id)) throw new Error();
      proofs.set(id, { session_id: proof.session_id, model: actual.model });
    }
  } catch {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_DIRECTOR_RECEIPT', '请核对新导演与制作方的会话回执和实际型号');
  }
  assertRegularFile(workersPath, 'workers.jsonl');
  const workers = readFileSync(workersPath, 'utf8');
  const at = new Date().toISOString();
  const records = directorRecords(workers, from, to, route, hash(raw), at, film, proofs);
  const next = JSON.stringify({ ...film, director_session: to }, null, 2) + '\n';
  const revision = {
    type: 'director-replace', from_director: film.director_session, to_director: to,
    from_film_sha256: migration.film_sha256, to_film_sha256: hash(next),
    reason: '迁入片开拍前更换导演', at, sources: { director_digest_sha256: hash(raw) },
  };
  const result = { ok: true, dry_run: dryRun, revision, records };
  if (dryRun) return result;

  // 原始标记的 film_sha256 是链头，不能用 readLegacyMigration 返回的当前指纹覆盖。
  const marker = JSON.parse(markerRaw);
  marker.revisions = [...(marker.revisions ?? []), revision];
  const writes = [
    { rel: 'film.json', abs: filmPath, before: original, after: next },
    { rel: LEGACY_MIGRATION_MARKER, abs: markerPath, before: markerRaw, after: JSON.stringify(marker, null, 2) + '\n' },
  ];
  try { mkdirSync(lock, { mode: 0o700 }); } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    requireDirector(false, '开拍或换导演操作进行中');
  }
  try {
    checkStage();
    const unchanged = () => {
      assertRegularFile(workersPath, 'workers.jsonl');
      requireDirector(readFileSync(workersPath, 'utf8') === workers, '派工登记已变化，请重试');
    };
    unchanged();
    for (const item of writes) {
      assertRegularFile(item.abs, item.rel);
      requireDirector(readFileSync(item.abs, 'utf8') === item.before, '迁入材料已变化，请重试');
    }
    const { cleanup_errors } = commitRebaseWrites(writes, () => {
      readLegacyMigration(dir, { required: true });
      unchanged();
      const suffix = (workers.endsWith('\n') ? '' : '\n') + records.map(r => JSON.stringify(r) + '\n').join('');
      try {
        appendFileSync(workersPath, suffix);
      } catch (error) {
        const current = readFileSync(workersPath);
        if (current.length > Buffer.byteLength(workers) &&
            Buffer.from(workers + suffix).subarray(0, current.length).equals(current)) {
          truncateSync(workersPath, Buffer.byteLength(workers));
        }
        throw error;
      }
    });
    return { ...result, cleanup_errors };
  } finally {
    rmdirSync(lock);
  }
}

export function bumpLegacyShotVersion({ projectDir, shot, reason, dryRun = false }) {
  const reject = message => { throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_SHOT_VERSION', message); };
  if (![projectDir, shot, reason].every(v => typeof v === 'string' && v.trim())) {
    reject('请指定片子目录、镜号和升版原因');
  }
  const dir = resolve(projectDir);
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) reject('片子目录无效或为链接');
  const lock = join(dir, '.roll-ledger.lock');
  if (!dryRun) {
    try { mkdirSync(lock, { mode: 0o700 }); } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      reject('片子有其他操作进行中，请稍后重试');
    }
  }
  try {
    const migration = readLegacyMigration(dir, { required: true });
    const markerPath = join(dir, LEGACY_MIGRATION_MARKER);
    const markerRaw = readFileSync(markerPath, 'utf8');
    const hash = raw => sha256Buffer(Buffer.from(raw, 'utf8'));
    if (hash(markerRaw) !== migration.sha256) reject('迁入标记已变化，请重试');
    const path = join(dir, 'shots.json');
    assertRegularFile(path, 'shots.json');
    const before = readFileSync(path, 'utf8');
    const previous = hash(before);
    let expected;
    for (const rev of migration.revisions ?? []) {
      if (rev.updated_files?.shots_sha256 == null) continue;
      if (expected && rev.previous_files?.shots_sha256 !== expected) reject('镜头修订链不衔接');
      expected = rev.updated_files.shots_sha256;
    }
    if (expected && previous !== expected) reject('shots.json 与迁入修订不符');
    let doc;
    try { doc = JSON.parse(before); } catch { reject('shots.json 不是合法 JSON'); }
    const shots = Array.isArray(doc) ? doc : doc?.shots;
    if (!Array.isArray(shots)) reject('shots.json 缺少镜头清单');
    const target = findShot(shots, shot);
    if (target.mode !== 'C') reject('只有做法 C 本机渲染镜可以升版');
    const from = Number(target.version ?? 1);
    if (!Number.isSafeInteger(from) || from < 1 || from === Number.MAX_SAFE_INTEGER) reject('镜头版本无效');
    target.version = from + 1;
    const after = JSON.stringify(doc, null, 2) + '\n';
    const revision = {
      type: 'shot-version', shot, from_version: from, to_version: target.version,
      reason: reason.trim(), at: new Date().toISOString(),
      from_film_sha256: migration.film_sha256, to_film_sha256: migration.film_sha256,
      // traceRevisions 只将显式 null 视为未改动。
      previous_files: { film_sha256: null, bible_sha256: null, shots_sha256: previous },
      updated_files: { film_sha256: null, bible_sha256: null, shots_sha256: hash(after) },
    };
    const result = { ok: true, dry_run: dryRun, revision };
    if (dryRun) return result;
    const marker = JSON.parse(markerRaw);
    marker.revisions = [...(marker.revisions ?? []), revision];
    const writes = [
      { rel: 'shots.json', abs: path, before, after },
      { rel: LEGACY_MIGRATION_MARKER, abs: markerPath, before: markerRaw, after: JSON.stringify(marker, null, 2) + '\n' },
    ];
    for (const item of writes) {
      assertRegularFile(item.abs, item.rel);
      if (readFileSync(item.abs, 'utf8') !== item.before) reject('迁入材料已变化，请重试');
    }
    const { cleanup_errors } = commitRebaseWrites(writes, () => readLegacyMigration(dir, { required: true }));
    return { ...result, cleanup_errors };
  } finally {
    if (!dryRun) rmdirSync(lock);
  }
}

function commitRebaseWrites(writes, verifyFn, fsOps = null) {
  const writeFn = fsOps?.writeFileSync || writeFileSync;
  const renameFn = fsOps?.renameSync || renameSync;
  const unlinkFn = fsOps?.unlinkSync || unlinkSync;

  const staged = [];
  const swapped = [];
  const cleanupErrors = [];
  const rollbackErrors = [];

  try {
    // 阶段 1：在正式文件保持原位、nlink=1 且不缺文件的前提下，先把全部备份原件与新内容写进同目录暂存文件。
    // 若此时发生 ENOSPC 等写错误，所有正式文件均未被触碰，直接清理暂存即可。
    for (const item of writes) {
      const token = `${process.pid}.${randomUUID()}`;
      const stagedPath = join(dirname(item.abs), `.${basename(item.abs)}.rebase-new.${token}`);
      const backupPath = join(dirname(item.abs), `.${basename(item.abs)}.rebase-bak.${token}`);
      const entry = { ...item, stagedPath, backupPath, backupWritten: false, stagedWritten: false };
      staged.push(entry);
      writeFn(backupPath, item.before, 'utf8');
      entry.backupWritten = true;
      writeFn(stagedPath, item.after, 'utf8');
      entry.stagedWritten = true;
    }

    // 阶段 2：直接用单次原子 rename 把暂存新文件覆盖到正式路径，期间绝无“文件短暂消失”窗口。
    for (const item of staged) {
      renameFn(item.stagedPath, item.abs);
      swapped.push(item);
    }

    const verified = verifyFn();

    // 阶段 3：验证通过后删除备份文件，若删除失败记录并上报 cleanup_errors。
    for (const item of swapped) {
      try {
        unlinkFn(item.backupPath);
      } catch (err) {
        if (err?.code !== 'ENOENT') {
          cleanupErrors.push({ file: item.backupPath, error: err.message });
        }
      }
    }
    return { verified, cleanup_errors: cleanupErrors };
  } catch (err) {
    const swappedSet = new Set(swapped);
    // 仅用单次原子 rename 将已覆盖的正式文件回滚为备份原件（零数据块分配、无缺文件窗口）
    for (let i = swapped.length - 1; i >= 0; i -= 1) {
      const item = swapped[i];
      try {
        renameFn(item.backupPath, item.abs);
      } catch (rbErr) {
        rollbackErrors.push({ file: item.rel, error: rbErr.message });
      }
    }
    // 清理未切换的暂存文件与备份文件
    for (const item of staged) {
      if (!swappedSet.has(item)) {
        try {
          unlinkFn(item.stagedPath);
        } catch (uErr) {
          if (uErr?.code !== 'ENOENT') {
            cleanupErrors.push({ file: item.stagedPath, error: uErr.message });
          }
        }
        try {
          unlinkFn(item.backupPath);
        } catch (uErr) {
          if (uErr?.code !== 'ENOENT') {
            cleanupErrors.push({ file: item.backupPath, error: uErr.message });
          }
        }
      }
    }
    if (rollbackErrors.length > 0) {
      throw new VsError(
        EXIT_CODES.ERROR,
        'REBASE_ROLLBACK_FAILED',
        `写入失败且部分文件回滚失败（原始错误：${err.message}；回滚失败：${rollbackErrors.map((e) => `${e.file}:${e.error}`).join(', ')}）`,
        {
          cause_message: err.message,
          rollback_ok: false,
          rollback_errors: rollbackErrors,
          cleanup_errors: cleanupErrors,
        },
      );
    }
    if (err instanceof VsError) {
      err.details = { ...(err.details || {}), rollback_ok: true, cleanup_errors: cleanupErrors };
      throw err;
    }
    throw new VsError(
      EXIT_CODES.ERROR,
      'REBASE_WRITE_FAILED',
      `写入更新失败，已完整回滚原文件：${err.message}`,
      {
        cause_code: err.code || null,
        rollback_ok: true,
        cleanup_errors: cleanupErrors,
      },
    );
  }
}

function normalizeShotCharList(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((entry) =>
      typeof entry === 'string'
        ? entry.trim()
        : isPlainObject(entry) && typeof entry.id === 'string'
          ? entry.id.trim()
          : '',
    )
    .filter(Boolean);
}

function diffShotCharacters(oldChars, newChars, knownRenames) {
  const before = [...oldChars];
  const after = [...newChars];
  const changed = before.length !== after.length || before.some((v, idx) => v !== after[idx]);
  if (!changed) {
    return { before, after, changed: false, renamed: [], added: [], removed: [] };
  }
  const afterSet = new Set(after);
  const beforeSet = new Set(before);
  const remPool = before.filter((c) => !afterSet.has(c));
  const addPool = after.filter((c) => !beforeSet.has(c));

  const renamed = [];
  const usedRem = new Set();
  const usedAdd = new Set();

  // 仅当存在同角色编号明确对应关系（如该角色 name 变更或显式声明别名）时才归类为改名；
  // 其余差异按实际退场（removed）与新增出镜（added）分列，不把不同角色误判为改名。
  for (let rIdx = 0; rIdx < remPool.length; rIdx += 1) {
    const from = remPool[rIdx];
    const target = knownRenames.get(from);
    if (!target) continue;
    const aIdx = addPool.findIndex((c, idx) => !usedAdd.has(idx) && c === target);
    if (aIdx !== -1) {
      renamed.push({ from, to: addPool[aIdx] });
      usedRem.add(rIdx);
      usedAdd.add(aIdx);
    }
  }

  const removed = remPool.filter((_, idx) => !usedRem.has(idx));
  const added = addPool.filter((_, idx) => !usedAdd.has(idx));

  return { before, after, changed: true, renamed, added, removed };
}

export function rebaseLegacyProject({
  projectDir,
  castDirs = [],
  characterMapPath = null,
  boardDir = null,
  reason = '',
  dryRun = false,
  env = process.env,
  configPath,
  pubPath,
  _fsOps = null,
}) {
  const dir = resolve(projectDir);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'NOT_A_PROJECT', `目标目录不存在：${dir}`);
  }

  const filmPath = join(dir, 'film.json');
  assertRegularFile(filmPath, 'film.json');
  const originalFilmRaw = readFileSync(filmPath, 'utf8');
  const film = readFilm(dir);

  // 1. 校验迁入标记、修订链和当前 film.json 指纹（无标记时提示先跑 vs.mjs adopt --legacy-migrate）
  const migration = readLegacyMigration(dir, { film, required: false });
  if (!migration) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'LEGACY_MIGRATION_MISSING',
      `片子根目录缺少旧片迁入标记（${LEGACY_MIGRATION_MARKER}），请先跑 vs.mjs adopt --legacy-migrate 完成迁入，再执行更新`,
    );
  }
  const markerPath = migration.path;
  const originalMarkerRaw = readFileSync(markerPath, 'utf8');
  const markerDoc = readJsonFile(markerPath, LEGACY_MIGRATION_MARKER);
  const beforeFilmSha = migration.film_sha256;

  // 2. 已有有效新版 g0 时拒绝运行（开拍后不得改写）
  let activeProduction = false;
  try {
    activeProduction = hasProduction(dir, { env, configPath, pubPath });
  } catch (err) {
    if (err instanceof VsError) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, err.ruleCode, `校验新版 g0 状态失败：${err.message}`, err.details);
    }
    throw err;
  }
  if (activeProduction) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'ACTIVE_PRODUCTION_G0',
      '已有有效新版 g0 开拍批准，拒绝更新 film.json、bible.json、shots.json 或追加迁入修订',
    );
  }

  const rawCastInputs = castDirs === undefined || castDirs === null
    ? []
    : Array.isArray(castDirs)
      ? castDirs
      : [castDirs];
  const castInputs = rawCastInputs.map((v) => {
    if (typeof v !== 'string' || !v.trim()) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_OPTION', '参数 --cast 必须提供非空目录路径');
    }
    return v.trim();
  });
  const hasCharacterMap = Boolean(characterMapPath && String(characterMapPath).trim());
  const hasCast = castInputs.length > 0 || hasCharacterMap;
  const hasBoard = Boolean(boardDir && String(boardDir).trim());
  if (!hasCast && !hasBoard) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'MISSING_REBASE_INPUT',
      'adopt rebase 至少需要提供 --cast <定角色定稿目录>、--character-map <角色对应表.json> 或 --board <分镜版本目录>',
    );
  }

  // 3. 读取 bible.json（若存在）与 shots.json
  const biblePath = join(dir, 'bible.json');
  const bibleStat = lstatSync(biblePath, { throwIfNoEntry: false });
  let bibleExists = false;
  let originalBibleRaw = null;
  let bible = null;
  if (bibleStat) {
    assertRegularFile(biblePath, 'bible.json');
    bibleExists = true;
    originalBibleRaw = readFileSync(biblePath, 'utf8');
    bible = readJsonFile(biblePath, 'bible.json');
    if (!isPlainObject(bible)) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_JSON', 'bible.json 顶层必须是 JSON 对象');
    }
  }

  const shotsPath = join(dir, 'shots.json');
  const shotsStat = lstatSync(shotsPath, { throwIfNoEntry: false });
  let originalShotsRaw = null;
  let shotsWrapper = null;
  let oldShots = [];
  if (shotsStat) {
    assertRegularFile(shotsPath, 'shots.json');
    originalShotsRaw = readFileSync(shotsPath, 'utf8');
    const parsedShots = readJsonFile(shotsPath, 'shots.json');
    if (Array.isArray(parsedShots)) {
      shotsWrapper = null;
      oldShots = parsedShots;
    } else if (isPlainObject(parsedShots) && Array.isArray(parsedShots.shots)) {
      shotsWrapper = parsedShots;
      oldShots = parsedShots.shots;
    } else {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_SHOTS', 'shots.json 缺少 shots 数组');
    }
  } else if (hasBoard) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'FILE_NOT_FOUND', `找不到 shots.json：${shotsPath}`);
  }

  // 3.5 先校验分镜 approved.json（若提供），便于角色对应表核对分镜图片指纹
  const boardInfo = hasBoard ? readAndVerifyBoardApproved(boardDir) : null;
  const allInputFiles = [...(boardInfo?.input_files || [])];

  // 4. 校验并准备角色更新（film.json & bible.json，角色编号严格不变）
  const nextFilm = structuredClone(film);
  const nextBible = bible ? structuredClone(bible) : null;
  const characterDiffs = [];
  const castSources = [];
  const characterMatchers = [];
  const knownCharRenames = new Map();
  let characterMapSha = null;

  if (hasCast) {
    if (!Array.isArray(film.characters)) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_FILM_CHARACTERS', 'film.json 缺少 characters 数组');
    }
    const filmCharMap = new Map();
    for (let i = 0; i < film.characters.length; i += 1) {
      const c = film.characters[i];
      if (!isPlainObject(c) || typeof c.id !== 'string' || !c.id.trim() || c.id !== c.id.trim()) {
        throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_FILM_CHARACTERS', `film.json.characters[${i}] 缺少合法 id 或含首尾空白`);
      }
      if (filmCharMap.has(c.id)) {
        throw new VsError(EXIT_CODES.CHECK_FAILED, 'DUPLICATE_CHARACTER_ID', `film.json.characters 角色编号重复：${c.id}`);
      }
      filmCharMap.set(c.id, i);
    }

    // 预检 bible.json.characters 的编号合法性（严格相等比较，拒绝首尾空白、重复 id 或对象键与内层 id 冲突）
    const bibleArrayIndexMap = new Map();
    if (bibleExists) {
      if (Array.isArray(bible.characters)) {
        for (let i = 0; i < bible.characters.length; i += 1) {
          const bc = bible.characters[i];
          if (!isPlainObject(bc) || typeof bc.id !== 'string' || !bc.id.trim() || bc.id !== bc.id.trim()) {
            throw new VsError(EXIT_CODES.CHECK_FAILED, 'CHARACTER_ID_CHANGED', `bible.json.characters[${i}] 缺少合法 id 或含首尾空白`);
          }
          if (bibleArrayIndexMap.has(bc.id)) {
            throw new VsError(EXIT_CODES.CHECK_FAILED, 'DUPLICATE_CHARACTER_ID', `bible.json.characters 角色编号重复：${bc.id}`);
          }
          bibleArrayIndexMap.set(bc.id, i);
        }
      } else if (isPlainObject(bible.characters)) {
        const seenBibleInnerIds = new Set();
        for (const [bKey, bVal] of Object.entries(bible.characters)) {
          if (!bKey || bKey !== bKey.trim()) {
            throw new VsError(EXIT_CODES.CHECK_FAILED, 'CHARACTER_ID_CHANGED', `bible.json.characters 键名含非法空白：${JSON.stringify(bKey)}`);
          }
          if (!isPlainObject(bVal)) {
            throw new VsError(EXIT_CODES.CHECK_FAILED, 'CHARACTER_ID_CHANGED', `bible.json.characters.${bKey} 格式无效`);
          }
          if (Object.hasOwn(bVal, 'id')) {
            if (typeof bVal.id !== 'string' || bVal.id !== bKey) {
              throw new VsError(
                EXIT_CODES.CHECK_FAILED,
                'CHARACTER_ID_CHANGED',
                `bible.json.characters.${bKey} 的内层 id（${JSON.stringify(bVal.id)}）与键名不完全一致`,
              );
            }
            if (seenBibleInnerIds.has(bVal.id)) {
              throw new VsError(EXIT_CODES.CHECK_FAILED, 'DUPLICATE_CHARACTER_ID', `bible.json.characters 角色编号重复：${bVal.id}`);
            }
            seenBibleInnerIds.add(bVal.id);
          }
        }
      } else {
        throw new VsError(EXIT_CODES.CHECK_FAILED, 'CHARACTER_ID_CHANGED', 'bible.json 缺少 characters，无法保持角色编号一致');
      }
    }

    const filmCharIds = new Set(filmCharMap.keys());
    const verifiedCastEntries = [];
    if (hasCharacterMap) {
      const mapRes = readAndVerifyCharacterMap({
        mapPath: characterMapPath,
        filmDir: dir,
        defaultCastDirs: castInputs,
        boardInfo,
      });
      characterMapSha = mapRes.map_sha256;
      verifiedCastEntries.push(...mapRes.entries);
    } else {
      const castTargets = expandCastTargets(castInputs);
      for (const target of castTargets) {
        verifiedCastEntries.push(readAndVerifyCastFinal(target.dir, target.explicitId, filmCharIds));
      }
    }

    const seenCastIds = new Set();
    for (const castInfo of verifiedCastEntries) {
      for (const fPath of castInfo.input_files || []) allInputFiles.push(fPath);
      const charId = castInfo.character_id;
      if (seenCastIds.has(charId)) {
        throw new VsError(EXIT_CODES.CHECK_FAILED, 'DUPLICATE_CHARACTER_ID', `重复指定角色 ${charId} 的定稿目录`);
      }
      seenCastIds.add(charId);

      if (!filmCharMap.has(charId)) {
        throw new VsError(
          EXIT_CODES.CHECK_FAILED,
          'CHARACTER_ID_CHANGED',
          `角色编号 ${charId} 不在 film.json.characters 中（迁入片更新禁止更改或新增角色编号）`,
        );
      }

      const filmIdx = filmCharMap.get(charId);
      const oldFilmChar = film.characters[filmIdx];
      if (Object.hasOwn(castInfo.profile, 'design')) {
        const originalBibleChar = Array.isArray(bible?.characters)
          ? bible.characters[bibleArrayIndexMap.get(charId)]
          : bible?.characters?.[charId];
        if (typeof oldFilmChar.design !== 'string' || typeof originalBibleChar?.design !== 'string') {
          throw new VsError(
            EXIT_CODES.CHECK_FAILED,
            'FORBIDDEN_CHARACTER_FIELD',
            `角色 ${charId} 仅能更新 film.json 和 bible.json 中均已存在的字符串 design`,
          );
        }
      }
      const filmRes = applyCharacterUpdate(oldFilmChar, castInfo, dir, { keepId: true });
      nextFilm.characters[filmIdx] = filmRes.nextEntry;

      if (
        typeof oldFilmChar.name === 'string' &&
        oldFilmChar.name.trim() &&
        typeof filmRes.nextEntry.name === 'string' &&
        filmRes.nextEntry.name.trim() &&
        oldFilmChar.name.trim() !== filmRes.nextEntry.name.trim()
      ) {
        knownCharRenames.set(oldFilmChar.name.trim(), filmRes.nextEntry.name.trim());
      }

      let oldBibleChar = null;
      let bibleRes = { changes: [], preservedFields: [] };
      if (bibleExists) {
        if (Array.isArray(bible.characters)) {
          if (!bibleArrayIndexMap.has(charId)) {
            throw new VsError(
              EXIT_CODES.CHECK_FAILED,
              'CHARACTER_ID_CHANGED',
              `角色编号 ${charId} 不在 bible.json.characters 中（角色编号必须与 film.json 一致）`,
            );
          }
          const bIdx = bibleArrayIndexMap.get(charId);
          oldBibleChar = bible.characters[bIdx];
          bibleRes = applyCharacterUpdate(oldBibleChar, castInfo, dir, { keepId: true });
          nextBible.characters[bIdx] = bibleRes.nextEntry;
        } else {
          if (!Object.hasOwn(bible.characters, charId) || !isPlainObject(bible.characters[charId])) {
            throw new VsError(
              EXIT_CODES.CHECK_FAILED,
              'CHARACTER_ID_CHANGED',
              `角色编号 ${charId} 不在 bible.json.characters 中（角色编号必须与 film.json 一致）`,
            );
          }
          oldBibleChar = bible.characters[charId];
          bibleRes = applyCharacterUpdate(oldBibleChar, castInfo, dir, { keepId: Object.hasOwn(oldBibleChar, 'id') });
          nextBible.characters[charId] = bibleRes.nextEntry;
        }
        if (
          typeof oldBibleChar?.name === 'string' &&
          oldBibleChar.name.trim() &&
          typeof bibleRes.nextEntry?.name === 'string' &&
          bibleRes.nextEntry.name.trim() &&
          oldBibleChar.name.trim() !== bibleRes.nextEntry.name.trim()
        ) {
          knownCharRenames.set(oldBibleChar.name.trim(), bibleRes.nextEntry.name.trim());
        }
      }

      characterMatchers.push(buildCharacterMatchTerms(charId, oldFilmChar, oldBibleChar, filmRes.nextEntry));
      characterDiffs.push({
        id: charId,
        film_changes: filmRes.changes,
        bible_changes: bibleRes.changes,
        preserved_fields: {
          film: filmRes.preservedFields,
          bible: bibleRes.preservedFields,
        },
        manifest_sha256: castInfo.manifest_sha256,
        ...(castInfo.preview_sha256 ? { preview_sha256: castInfo.preview_sha256 } : {}),
        ...(castInfo.change_record_sha256 ? { change_record_sha256: castInfo.change_record_sha256 } : {}),
        image_count: castInfo.images.length,
      });
      castSources.push({
        character_id: charId,
        manifest_sha256: castInfo.manifest_sha256,
        ...(castInfo.preview_sha256 ? { preview_sha256: castInfo.preview_sha256 } : {}),
        image_sha256s: castInfo.source_image_sha256s || castInfo.images.map((img) => img.sha256),
        ...(castInfo.change_record_sha256 ? { change_record_sha256: castInfo.change_record_sha256 } : {}),
        ...(castInfo.change_record_image_sha256s ? { change_record_image_sha256s: castInfo.change_record_image_sha256s } : {}),
        ...(castInfo.change_record_selector ? { change_record_selector: castInfo.change_record_selector } : {}),
      });
    }
  } else if (Array.isArray(film.characters)) {
    for (const c of film.characters) {
      if (isPlainObject(c) && typeof c.id === 'string' && c.id.trim()) {
        characterMatchers.push(buildCharacterMatchTerms(c.id.trim(), c, null, c));
      }
    }
  }

  let effectiveOldBible = bible;
  let effectiveNextBible = nextBible;
  if (!bibleExists && film?.series) {
    try {
      const seriesBiblePath = resolveSeriesBiblePath(film.series, { env, configPath });
      if (existsSync(seriesBiblePath)) {
        const seriesBible = readJsonFile(seriesBiblePath, '系列设定卡 bible.json');
        if (isPlainObject(seriesBible)) {
          effectiveOldBible = seriesBible;
          effectiveNextBible = seriesBible;
        }
      }
    } catch {
      // 与 contract.mjs:loadBible 一致，找不到系列设定卡路径时回退为 null
    }
  }

  // 5. 校验并准备镜头契约更新（shots.json）
  let nextShots = structuredClone(oldShots);
  let boardSource = null;
  const shotDiffs = [];
  const shotCharChangeSummary = { renamed: [], added: [], removed: [] };
  const shotContractChangeSummary = {
    changed_shots: 0,
    changed_fields_total: 0,
    by_field: Object.fromEntries(BOARD_DIRECTION_CONTRACT_FIELDS.map(({ key }) => [key, 0])),
  };

  if (hasBoard) {
    const oldById = new Map();
    const oldIndexById = new Map();
    for (let i = 0; i < oldShots.length; i += 1) {
      const s = oldShots[i];
      if (!isPlainObject(s) || typeof s.id !== 'string' || !s.id.trim()) {
        throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_SHOTS', `shots.json 第 ${i + 1} 镜缺少合法 id`);
      }
      if (oldById.has(s.id)) {
        throw new VsError(EXIT_CODES.CHECK_FAILED, 'DUPLICATE_SHOT', `shots.json 镜号重复：${s.id}`);
      }
      oldById.set(s.id, s);
      oldIndexById.set(s.id, i);
    }

    const boardIdSet = new Set(boardInfo.shots.map((s) => s.id));
    const missingInBoard = oldShots.map((s) => s.id).filter((id) => !boardIdSet.has(id));
    const extraInBoard = boardInfo.shots.map((s) => s.id).filter((id) => !oldById.has(id));
    if (missingInBoard.length > 0 || extraInBoard.length > 0) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'BOARD_SHOT_SET_MISMATCH',
        `approved.json 镜头集合与 shots.json 不一致（缺镜：${missingInBoard.join(',') || '无'}；多镜：${extraInBoard.join(',') || '无'}）`,
        { missing: missingInBoard, extra: extraInBoard },
      );
    }

    const orderChanged = boardInfo.shots.some((b, idx) => oldShots[idx]?.id !== b.id);
    let index = 0;
    for (const [i, group] of boardInfo.productionSegments.entries()) {
      const members = boardInfo.shots.slice(index, index + group.ids.length);
      index += members.length;
      for (const shot of members) shot.segment = String(i + 1);
      // 迁入剧本可能只记到毫秒。仅当原镜逐一对应且合计精确命中定稿切点时保留尾数。
      if (!boardInfo.mapped || !Number.isFinite(group.start_sec) || !Number.isFinite(group.end_sec)) continue;
      const original = members.map(s => oldById.get(s.id).duration_sec);
      if (original.every((sec, j) => Number.isFinite(sec) && sec > 0 &&
          (sec === members[j].duration_sec || Math.round(sec * 1000) / 1000 === members[j].duration_sec)) &&
          original.reduce(addDecimalExact, group.start_sec) === group.end_sec) {
        members.forEach((shot, j) => { shot.duration_sec = original[j]; });
      }
    }
    const anyDurationChanged = boardInfo.shots.some((b) => oldById.get(b.id).duration_sec !== b.duration_sec);
    const recomputeTimeline = orderChanged || anyDurationChanged;

    nextShots = [];
    let cursor = 0;
    for (let newIdx = 0; newIdx < boardInfo.shots.length; newIdx += 1) {
      const bShot = boardInfo.shots[newIdx];
      const oldShot = oldById.get(bShot.id);
      const oldIdx = oldIndexById.get(bShot.id);
      const updatedShot = structuredClone(oldShot);
      // 逐位照抄分镜时长与首尾帧做法，不做任何取整
      updatedShot.duration_sec = bShot.duration_sec;
      updatedShot.frames = bShot.frames;
      updatedShot.segment = bShot.segment;
      const derivedKeys = new Set(['id', 'duration_sec', 'frames', 'segment']);
      const startSec = cursor;
      const endSec = addDecimalExact(cursor, bShot.duration_sec);
      cursor = endSec;
      if (recomputeTimeline) {
        if (Object.hasOwn(oldShot, 'start_sec')) {
          updatedShot.start_sec = startSec;
          derivedKeys.add('start_sec');
        }
        if (Object.hasOwn(oldShot, 'end_sec')) {
          updatedShot.end_sec = endSec;
          derivedKeys.add('end_sec');
        }
      }

      const oldCharsList = normalizeShotCharList(oldShot.characters);
      let characterChanges = {
        before: oldCharsList,
        after: oldCharsList,
        changed: false,
        renamed: [],
        added: [],
        removed: [],
      };
      if (bShot.characters !== undefined) {
        updatedShot.characters = [...bShot.characters];
        derivedKeys.add('characters');
        characterChanges = diffShotCharacters(oldCharsList, bShot.characters, knownCharRenames);
        for (const r of characterChanges.renamed) {
          shotCharChangeSummary.renamed.push({ shot_id: bShot.id, from: r.from, to: r.to });
        }
        for (const a of characterChanges.added) {
          shotCharChangeSummary.added.push({ shot_id: bShot.id, character: a });
        }
        for (const rem of characterChanges.removed) {
          shotCharChangeSummary.removed.push({ shot_id: bShot.id, character: rem });
        }
      }

      // 同步可推导的片内已核验首尾图（与 film-board/segments.mjs 和 qc-program.mjs 一致）
      const inFilmBoardImages = (bShot.verified_board_images || []).filter(
        (img) => img.abs_path && isPathInsideDir(dir, img.abs_path),
      );
      const oldHero = isPlainObject(oldShot.targets) ? (oldShot.targets.hero_image ?? null) : null;
      const oldLast = isPlainObject(oldShot.targets) ? (oldShot.targets.last_image ?? null) : null;
      const derivedTargetKeys = new Set();
      let targetsUpdated = false;
      if (inFilmBoardImages.length > 0) {
        const heroRel = relFromAbsInsideFilm(dir, inFilmBoardImages[0].abs_path, `镜头 ${bShot.id} 首帧图`);
        const nextTargets = isPlainObject(updatedShot.targets) ? { ...updatedShot.targets } : {};
        nextTargets.hero_image = heroRel;
        derivedTargetKeys.add('hero_image');
        if (bShot.frames === 'first_last' && inFilmBoardImages.length > 1) {
          nextTargets.last_image = relFromAbsInsideFilm(
            dir,
            inFilmBoardImages.at(-1).abs_path,
            `镜头 ${bShot.id} 尾帧图`,
          );
          derivedTargetKeys.add('last_image');
        } else if (bShot.frames === 'first') {
          if (Object.hasOwn(nextTargets, 'last_image')) {
            derivedTargetKeys.add('last_image');
          }
          delete nextTargets.last_image;
        }
        updatedShot.targets = nextTargets;
        targetsUpdated = true;
      } else if (bShot.frames === 'first' && isPlainObject(updatedShot.targets) && Object.hasOwn(updatedShot.targets, 'last_image')) {
        delete updatedShot.targets.last_image;
        derivedTargetKeys.add('last_image');
        targetsUpdated = true;
      }
      if (targetsUpdated) {
        derivedKeys.add('targets');
      }
      const nextHero = isPlainObject(updatedShot.targets) ? (updatedShot.targets.hero_image ?? null) : null;
      const nextLast = isPlainObject(updatedShot.targets) ? (updatedShot.targets.last_image ?? null) : null;

      // 照抄分镜 direction 中的 11 个镜头契约字段；分镜缺失则保留原值；never 只增不减
      const boardContract = bShot.direction_contract || {};
      const boardObserved = bShot.direction_observed || {};
      const contractChanges = [];
      const contractFields = {};
      for (const { key } of BOARD_DIRECTION_CONTRACT_FIELDS) {
        const hasOld = Object.hasOwn(oldShot, key) && oldShot[key] !== undefined;
        const oldVal = hasOld ? oldShot[key] : undefined;
        if (Object.hasOwn(boardContract, key)) {
          let afterVal;
          let appendedFromOld = [];
          if (key === 'never') {
            const mergedNever = mergeShotNever(boardContract.never, oldVal);
            afterVal = mergedNever.merged;
            appendedFromOld = mergedNever.appendedFromOld;
          } else {
            afterVal = structuredClone(boardContract[key]);
          }
          updatedShot[key] = afterVal;
          derivedKeys.add(key);
          const changed = !hasOld || canonicalJson(oldVal) !== canonicalJson(afterVal);
          const beforeOut = hasOld ? structuredClone(oldVal) : null;
          const afterOut = structuredClone(afterVal);
          if (changed) {
            contractChanges.push({
              field: key,
              before: beforeOut,
              after: afterOut,
              ...(key === 'never' && appendedFromOld.length > 0 ? { appended_from_old: appendedFromOld } : {}),
            });
            shotContractChangeSummary.by_field[key] += 1;
            shotContractChangeSummary.changed_fields_total += 1;
          }
          contractFields[key] = {
            status: changed ? 'updated' : 'unchanged',
            before: beforeOut,
            after: afterOut,
            changed,
            ...(key === 'never' && appendedFromOld.length > 0 ? { appended_from_old: appendedFromOld } : {}),
          };
        } else if (hasOld) {
          const keptOut = structuredClone(oldVal);
          contractFields[key] = {
            status: 'preserved',
            before: keptOut,
            after: structuredClone(oldVal),
            changed: false,
          };
        } else {
          contractFields[key] = {
            status: 'absent',
            before: null,
            after: null,
            changed: false,
          };
        }
      }
      if (contractChanges.length > 0) {
        shotContractChangeSummary.changed_shots += 1;
      }

      const preservedDirectionDiffs = [];
      for (const key of BOARD_DIRECTION_OBSERVED_FIELDS) {
        if (!Object.hasOwn(boardObserved, key)) continue;
        const hasOld = Object.hasOwn(oldShot, key) && oldShot[key] !== undefined;
        const oldVal = hasOld ? oldShot[key] : undefined;
        const boardVal = boardObserved[key];
        if (!hasOld || canonicalJson(oldVal) !== canonicalJson(boardVal)) {
          preservedDirectionDiffs.push({
            field: key,
            before: hasOld ? structuredClone(oldVal) : null,
            board: structuredClone(boardVal),
            kept: hasOld ? structuredClone(oldVal) : null,
          });
        }
      }

      assertNoNewShotContractIdConflict(oldShot, updatedShot, film, nextFilm, effectiveOldBible, effectiveNextBible);

      nextShots.push(updatedShot);

      const charRefInfo = detectShotCharacterReferences(oldShot, characterMatchers);
      const preservedFields = Object.keys(oldShot).filter((k) => !derivedKeys.has(k));
      if (targetsUpdated && isPlainObject(oldShot.targets)) {
        for (const tKey of Object.keys(oldShot.targets)) {
          if (!derivedTargetKeys.has(tKey)) {
            preservedFields.push(`targets.${tKey}`);
          }
        }
      }
      shotDiffs.push({
        id: bShot.id,
        order: { before: oldIdx, after: newIdx, changed: oldIdx !== newIdx },
        frames: { before: oldShot.frames ?? null, after: bShot.frames, changed: (oldShot.frames ?? null) !== bShot.frames },
        duration_sec: {
          before: oldShot.duration_sec ?? null,
          after: bShot.duration_sec,
          changed: oldShot.duration_sec !== bShot.duration_sec,
        },
        ...(targetsUpdated || oldHero !== nextHero || oldLast !== nextLast
          ? {
              targets: {
                hero_image: { before: oldHero, after: nextHero, changed: oldHero !== nextHero },
                last_image: { before: oldLast, after: nextLast, changed: oldLast !== nextLast },
              },
            }
          : {}),
        characters: bShot.characters !== undefined
          ? [...new Set([...bShot.characters, ...charRefInfo.characters])]
          : charRefInfo.characters,
        character_changes: characterChanges,
        character_references: charRefInfo.references,
        contract_changes: contractChanges,
        contract_changed_count: contractChanges.length,
        contract_fields: contractFields,
        preserved_direction_diffs: preservedDirectionDiffs,
        preserved_fields: preservedFields,
      });
    }

    // 校验更新后的镜头总时长与 film.json.duration_sec 偏差不超过 ±1 帧（与 validateFilm 共用 Number 解析和容差判据，不静默修改 duration_sec）
    const declaredDuration = Number(film.duration_sec);
    if (Number.isFinite(declaredDuration) && declaredDuration > 0) {
      const fps = Number(film.fps) || 24;
      const frameTolerance = 1 / fps + 1e-6;
      if (Math.abs(cursor - declaredDuration) > frameTolerance) {
        throw new VsError(
          EXIT_CODES.CHECK_FAILED,
          'DURATION_MISMATCH',
          `更新后镜头总时长 ${cursor}s 与 film.json.duration_sec ${declaredDuration}s 偏差超过 1 帧（±${(1 / fps).toFixed(4)}s）；adopt rebase 不修改整片时长，请先核对整片时长范围`,
        );
      }
    }

    boardSource = {
      approved_sha256: boardInfo.approved_sha256,
      ...(boardInfo.version !== null ? { version: boardInfo.version } : {}),
    };
  } else {
    for (let idx = 0; idx < oldShots.length; idx += 1) {
      const oldShot = oldShots[idx];
      const oldCharsList = normalizeShotCharList(oldShot.characters);
      const charRefInfo = detectShotCharacterReferences(oldShot, characterMatchers);
      const contractFields = {};
      for (const { key } of BOARD_DIRECTION_CONTRACT_FIELDS) {
        const hasOld = Object.hasOwn(oldShot, key) && oldShot[key] !== undefined;
        contractFields[key] = hasOld
          ? {
              status: 'preserved',
              before: structuredClone(oldShot[key]),
              after: structuredClone(oldShot[key]),
              changed: false,
            }
          : {
              status: 'absent',
              before: null,
              after: null,
              changed: false,
            };
      }
      shotDiffs.push({
        id: oldShot.id,
        order: { before: idx, after: idx, changed: false },
        frames: { before: oldShot.frames ?? null, after: oldShot.frames ?? null, changed: false },
        duration_sec: { before: oldShot.duration_sec ?? null, after: oldShot.duration_sec ?? null, changed: false },
        characters: charRefInfo.characters,
        character_changes: {
          before: oldCharsList,
          after: oldCharsList,
          changed: false,
          renamed: [],
          added: [],
          removed: [],
        },
        character_references: charRefInfo.references,
        contract_changes: [],
        contract_changed_count: 0,
        contract_fields: contractFields,
        preserved_direction_diffs: [],
        preserved_fields: Object.keys(oldShot).filter((k) => k !== 'id'),
      });
    }
  }

  const shotCharacterReferences = shotDiffs
    .filter((s) => s.characters.length > 0 || s.character_references.length > 0)
    .map((s) => ({
      shot_id: s.id,
      characters: s.characters,
      references: s.character_references,
    }));

  // 6. 准备写出内容与迁入标记修订记录
  const nextFilmRaw = hasCast ? `${JSON.stringify(nextFilm, null, 2)}\n` : originalFilmRaw;
  const toFilmSha = sha256Buffer(Buffer.from(nextFilmRaw, 'utf8'));
  const nextBibleRaw = hasCast && bibleExists ? `${JSON.stringify(nextBible, null, 2)}\n` : null;
  const nextShotsPayload = hasBoard
    ? shotsWrapper
      ? { ...shotsWrapper, shots: nextShots }
      : nextShots
    : null;
  const nextShotsRaw = hasBoard ? `${JSON.stringify(nextShotsPayload, null, 2)}\n` : null;

  const revision = {
    from_film_sha256: beforeFilmSha,
    to_film_sha256: toFilmSha,
    reason: String(reason || '').trim() || '开拍前按新定稿更新角色、设定卡和镜头契约',
    at: new Date().toISOString(),
    sources: {
      ...(characterMapSha ? { character_map_sha256: characterMapSha } : {}),
      ...(castSources.length > 0 ? { cast: castSources } : {}),
      ...(boardSource ? { board: boardSource } : {}),
    },
    previous_files: {
      film_sha256: hasCast ? beforeFilmSha : null,
      bible_sha256: nextBibleRaw !== null ? sha256Buffer(Buffer.from(originalBibleRaw, 'utf8')) : null,
      shots_sha256: nextShotsRaw !== null ? sha256Buffer(Buffer.from(originalShotsRaw, 'utf8')) : null,
    },
    updated_files: {
      film_sha256: hasCast ? toFilmSha : null,
      bible_sha256: nextBibleRaw !== null ? sha256Buffer(Buffer.from(nextBibleRaw, 'utf8')) : null,
      shots_sha256: nextShotsRaw !== null ? sha256Buffer(Buffer.from(nextShotsRaw, 'utf8')) : null,
    },
  };

  const outputTargets = [
    { rel: 'film.json', abs: filmPath },
    ...(bibleExists ? [{ rel: 'bible.json', abs: biblePath }] : []),
    ...(shotsStat ? [{ rel: 'shots.json', abs: shotsPath }] : []),
    { rel: LEGACY_MIGRATION_MARKER, abs: markerPath },
  ];
  assertNoInputOutputOverlap(allInputFiles, outputTargets);

  if (dryRun) {
    return {
      ok: true,
      mode: 'legacy-rebase',
      dry_run: true,
      film_dir: dir,
      codename: film.codename,
      from_film_sha256: beforeFilmSha,
      to_film_sha256: toFilmSha,
      characters: characterDiffs,
      shots: shotDiffs,
      shot_character_references: shotCharacterReferences,
      shot_character_changes: shotCharChangeSummary,
      shot_contract_changes: shotContractChangeSummary,
      revision,
      updated_files: [],
    };
  }

  const nextMarkerDoc = {
    ...markerDoc,
    revisions: [...(Array.isArray(markerDoc.revisions) ? markerDoc.revisions : []), revision],
  };
  const nextMarkerRaw = `${JSON.stringify(nextMarkerDoc, null, 2)}\n`;

  const writes = [];
  if (hasCast) writes.push({ rel: 'film.json', abs: filmPath, before: originalFilmRaw, after: nextFilmRaw });
  if (hasCast && bibleExists) writes.push({ rel: 'bible.json', abs: biblePath, before: originalBibleRaw, after: nextBibleRaw });
  if (hasBoard) writes.push({ rel: 'shots.json', abs: shotsPath, before: originalShotsRaw, after: nextShotsRaw });
  writes.push({ rel: LEGACY_MIGRATION_MARKER, abs: markerPath, before: originalMarkerRaw, after: nextMarkerRaw });

  const { verified, cleanup_errors: cleanupErrors } = commitRebaseWrites(
    writes,
    () => readLegacyMigration(dir, { required: true }),
    _fsOps,
  );
  return {
    ok: true,
    mode: 'legacy-rebase',
    dry_run: false,
    film_dir: dir,
    codename: film.codename,
    from_film_sha256: beforeFilmSha,
    to_film_sha256: verified.film_sha256,
    film_sha256: verified.film_sha256,
    marker_file: LEGACY_MIGRATION_MARKER,
    marker_sha256: verified.sha256,
    revision_count: verified.revisions.length,
    preserve_legacy_rules: verified.preserve_legacy_rules,
    characters: characterDiffs,
    shots: shotDiffs,
    shot_character_references: shotCharacterReferences,
    shot_character_changes: shotCharChangeSummary,
    shot_contract_changes: shotContractChangeSummary,
    revision,
    updated_files: writes.map((w) => w.rel),
    cleanup_errors: cleanupErrors,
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
  const shared = new Map();
  for (const c of Array.isArray(film.characters) ? film.characters : []) {
    for (const ref of Array.isArray(c?.refs) ? c.refs : []) {
      if (ref?.region !== undefined) {
        const candidate = {characters:[{id:c.id,refs:[ref]}]};
        requireRef(resolveCharacterReferences(filmDir,c.id,{film:candidate,bible:null}).refs.length === 1,
          '人物框缺少有效参考图');
      }
      const sha = ref?.sha256?.toLowerCase?.();
      if (!sha || !c.id) continue;
      if (!shared.has(sha)) shared.set(sha,new Map());
      shared.get(sha).set(c.id,ref.region !== undefined);
    }
  }
  const warnings = [];
  for (const group of shared.values()) {
    if (group.size > 1 && [...group.values()].includes(false)) {
      warnings.push(`角色 ${[...group.keys()].join('、')} 共用参考图，请为缺少人物框的角色补登 --region`);
    }
  }
  for (const message of warnings) process.stderr.write(message + '\n');
  return { ok: true, film_dir: resolve(filmDir), shot_count: shots.length, total_duration_sec: sumDuration,
    ...(warnings.length ? {warnings} : {}) };
}

export function egressRules(film) {
  return { egress_allowlist: film.egress_allowlist ?? [] };
}

const nonemptyText = value => typeof value === 'string' && !!value.trim();
const serializeFilm = film => JSON.stringify(film, null, 2) + '\n';

function exactPath(path) {
  return nonemptyText(path) && path.trim() === path && !/[:\\*?\[\x00-\x1f]/.test(path) &&
    !path.split('/').some(part => !part || part === '.' || part === '..');
}

export function hasExactServiceRule(film, path, service) {
  const svc = String(service ?? '').trim().toLowerCase();
  const rules = film?.egress_allowlist;
  return Boolean(svc) && exactPath(path) && Array.isArray(rules) && rules.some(rule =>
    rule?.pattern === path && Array.isArray(rule.services) &&
    rule.services.some(item => String(item).trim().toLowerCase() === svc));
}

export function hasExactMivoRule(film, path) {
  return hasExactServiceRule(film, path, 'mivo');
}

function validAddition(rule) {
  const { pattern, services, requires_gate: gate } = rule ?? {};
  return isPlainObject(rule) && Object.keys(rule).every(k => ['pattern', 'services', 'requires_gate'].includes(k)) &&
    exactPath(pattern) && !/(^|\/)refs\/photos(\/|$)|^(delivery|approvals)(\/|$)|^edit\/(delivery|master)|^(film|legacy-migration)\.json$/i.test(pattern) &&
    Array.isArray(services) && services.length && new Set(services).size === services.length &&
    services.every(s => ['mj-web', 'mivo'].includes(s)) &&
    (gate === undefined || ['g0','g1','g2','g3','egress','scope','budget','shotmodel'].includes(gate)) &&
    (!services.includes('mj-web') || gate === 'egress');
}

function requireAddition(ok, message) {
  if (!ok) throw new VsError(EXIT_CODES.RULE_REJECTED, 'INVALID_EGRESS_ADDITION', message);
}

function additionFile(dir, path) {
  requireAddition(exactPath(path), '请提供片内精确相对路径');
  let current = dir;
  for (const part of path.split('/')) {
    current = join(current, part);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    requireAddition(stat && !stat.isSymbolicLink(), '路径不存在或含软链');
  }
  assertRegularFile(current, path, EXIT_CODES.RULE_REJECTED);
  return current;
}

export function insertEgressRule(dir, film, rule, before) {
  const list = film.egress_allowlist;
  requireAddition(validAddition(rule) && Array.isArray(list), '外传路径、服务或关卡不合法');
  additionFile(dir, rule.pattern);
  requireAddition(!list.some(r => r.pattern === rule.pattern), '已存在同路径规则');
  if (rule.services.includes('mj-web') && !list.some(r => Array.isArray(r.services) && r.services.includes('mj-web'))) {
    const suite = readFilmSuite(dir);
    requireAddition(suite.ok && channelAllowedByKit('mj-web', suite.kit), '画风套装未授权 mj-web');
  }
  const index = before === undefined ? list.length : list.findIndex(r => r.pattern === before);
  requireAddition(index >= 0, '找不到插入位置');
  return { ...film, egress_allowlist: [...list.slice(0, index), rule, ...list.slice(index)] };
}

function requireRef(value, message) {
  if (!value) throw new VsError(EXIT_CODES.RULE_REJECTED, 'INVALID_CHARACTER_REF', message);
}

// 用正式验片的解码器只检查本次追加的图，旧片的其他角色不参与。
export function appendCharacterRef(dir, film, id, ref) {
  const matches = film.characters?.filter(c => c.id === id);
  requireRef(nonemptyText(id) && matches?.length === 1, '请指定已有角色的唯一 id');
  const [character] = matches;
  requireRef(isPlainObject(ref) && nonemptyText(ref.label) && exactPath(ref.file) &&
    !/^refs\/photos\//i.test(ref.file) && /^[a-f0-9]{64}$/.test(ref.sha256) &&
    (!Object.hasOwn(ref,'derivedFrom') || nonemptyText(ref.derivedFrom)) &&
    Object.keys(ref).every(k => ['file','sha256','label','derivedFrom','region'].includes(k)), '参考图字段或路径不合法');
  additionFile(dir, ref.file);
  const candidate = { characters: [{ id, refs: [ref] }] };
  const resolved = resolveCharacterReferences(dir, id, { film: candidate, bible: null });
  requireRef(resolved.refs.length === 1, '参考图未通过验片校验');
  const refs = character.refs === undefined ? [] : character.refs;
  const existing = Array.isArray(refs) && refs.find(r => r?.file === ref.file);
  if (existing && ref.region !== undefined) {
    requireRef(existing.sha256 === ref.sha256 && sha256Json(existing.region ?? null) !== sha256Json(ref.region),
      '已登记文件的指纹不符或人物框没有变化');
    const updated = refs.map(r => r === existing ? {...r,region:ref.region} : r);
    return {...film, characters:film.characters.map(c => c === character ? {...c,refs:updated} : c)};
  }
  const registered = [...(Array.isArray(refs) ? refs : []), ...(character.approved_refs ?? [])];
  requireRef(Array.isArray(refs) && registered.every(old =>
    String(old?.sha256 ?? old?.ref_sha256 ?? old?.hash).trim().toLowerCase() !== ref.sha256),
    '角色参考图列表无效或已登记相同图片');
  return { ...film, characters: film.characters.map(c => c === character ? {...c, refs:[...refs,ref]} : c) };
}

const refFilmHash = film => sha256Buffer(Buffer.from(serializeFilm(film)));

// 保留改前版本，后续即使换导演、升版，也可以独立重放每次补登。
function validateRefRevision(dir, rev, lastShots, lastBible) {
  const { previous_files: before, updated_files: after, sources, previous_film: film } = rev;
  try {
    const validFiles = files => isPlainObject(files) && Object.keys(files).length === 3 &&
      [files.bible_sha256, files.shots_sha256].every(h => typeof h === 'string' && SHA256_HEX_RE.test(h));
    if (validFiles(before) && validFiles(after) && before.bible_sha256 === after.bible_sha256 &&
        (!lastBible || before.bible_sha256 === lastBible) &&
        before.shots_sha256 === after.shots_sha256 && (!lastShots || before.shots_sha256 === lastShots) &&
        before.film_sha256 === rev.from_film_sha256 && after.film_sha256 === rev.to_film_sha256 &&
        isPlainObject(sources) && Object.keys(sources).length === 2 && sources.sha256 === rev.ref.sha256 &&
        refFilmHash(film) === before.film_sha256 &&
        refFilmHash(appendCharacterRef(dir, film, sources.character, rev.ref)) === after.film_sha256) return;
  } catch (error) {
    if (!(error instanceof VsError || error instanceof TypeError)) throw error;
  }
  throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_REVISION_CHAIN', '角色补登修订无法重放或夹带其他变化');
}

export function addCharacterRef({ project, character, ref, label, derivedFrom, region, reason, dryRun, env, configPath, pubPath }) {
  requireRef(nonemptyText(project) && nonemptyText(reason), '需要片子目录和补登原因');
  const dir = resolve(project);
  requireRef(lstatSync(dir,{throwIfNoEntry:false})?.isDirectory(), '片子目录无效');
  const lock = join(dir,'.roll-ledger.lock');
  if (!dryRun) {
    try { mkdirSync(lock,{mode:0o700}); } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      requireRef(false,'片子正在修改');
    }
  }
  try {
    const path = additionFile(dir,'film.json');
    const raw = readFileSync(path,'utf8');
    const film = JSON.parse(raw);
    const migration = readLegacyMigration(dir);
    requireRef(hasProduction(dir,{env,configPath,pubPath}), '须先签发带 production 的开拍批准');
    requireRef(raw === serializeFilm(film), 'film.json 非标准格式，不能保证其他字节不变');
    const entry = {label,file:ref,sha256:sha256File(additionFile(dir,ref)),
      ...(region !== undefined ? {region} : {}),
      ...(derivedFrom !== undefined ? {derivedFrom} : {})};
    const updated = appendCharacterRef(dir,film,character,entry);
    // 正式验片还会合并设定卡的登记图，异名副本也不能重复补登。
    const known = resolveCharacterReferences(dir, character, {film, env, configPath});
    requireRef(!known.refs.some(old => old.sha256 === entry.sha256) ||
      (region !== undefined && film.characters.find(c => c.id === character).refs?.some(r => r.file === ref && r.sha256 === entry.sha256)), '该角色已登记相同图片');
    const before = {film_sha256:refFilmHash(film)};
    const after = {film_sha256:refFilmHash(updated)};
    const writes = [{rel:'film.json',abs:path,before:raw,after:serializeFilm(updated)}];
    if (migration) {
      for (const name of ['bible','shots']) {
        const key = name + '_sha256';
        const prior = migration.revisions?.findLast(rev => rev.updated_files?.[key]);
        before[key] = after[key] = sha256File(additionFile(dir,name+'.json'));
        requireRef(!prior || prior.updated_files[key] === before[key], name + '.json 与迁入修订不一致');
      }
      const revision = {
        type:'character-refs', from_film_sha256:before.film_sha256, to_film_sha256:after.film_sha256,
        previous_files:before, updated_files:after, previous_film:film,
        sources:{character,sha256:entry.sha256}, ref:entry, reason:reason.trim(), at:new Date().toISOString(),
      };
      const original = readFileSync(migration.path,'utf8');
      const marker = JSON.parse(original);
      (marker.revisions ??= []).push(revision);
      writes.push({rel:LEGACY_MIGRATION_MARKER,abs:migration.path,before:original,after:serializeFilm(marker)});
    }
    const result = {ok:true,dry_run:!!dryRun,before,after,character,ref:entry};
    if (dryRun) return result;
    requireRef(writes.every(w => readFileSync(additionFile(dir,w.rel),'utf8') === w.before) &&
      sha256File(additionFile(dir,ref)) === entry.sha256, '材料已变，请重试');
    const {cleanup_errors} = commitRebaseWrites(writes, () => {
      if (migration) readLegacyMigration(dir,{required:true});
    });
    return {...result,cleanup_errors};
  } finally {
    if (!dryRun) rmdirSync(lock);
  }
}

export function addEgressAllowlistRule({ filmDir, standingIntent, pattern, services, requiresGate, insertBefore, request, reason, dryRun = false, env, configPath, pubPath }) {
  const dir = resolve(filmDir);
  const lock = join(dir, '.roll-ledger.lock');
  requireAddition(nonemptyText(reason) && nonemptyText(services) && lstatSync(dir, {throwIfNoEntry:false})?.isDirectory(),
    '需要有效片子目录、服务和增补原因');
  const normalized = [...new Set(services.split(',').map(x => x.trim().toLowerCase()))];
  if (standingIntent !== undefined) {
    requireAddition(nonemptyText(standingIntent) && normalized.length === 1 && requiresGate === undefined &&
      insertBefore === undefined && request === undefined && exactPath(pattern), '补传只登记单一服务和片内文件，不能修改规则');
    return evaluateEgress(dir, {asset:pattern, service:normalized[0], env, configPath, pubPath},
      {intent:standingIntent, reason:reason.trim(), dryRun});
  }
  const gate = requiresGate ?? (normalized.includes('mj-web') ? 'egress' : undefined);
  const rule = { pattern, services: normalized, ...(gate !== undefined ? { requires_gate: gate } : {}) };
  const filmPath = additionFile(dir, 'film.json');
  const markerPath = join(dir, LEGACY_MIGRATION_MARKER);
  const migrated = !!lstatSync(markerPath, {throwIfNoEntry:false});
  if (migrated) readLegacyMigration(dir, {required:true});
  requireAddition(!migrated || nonemptyText(request), '迁入片须提供 --request');
  const source = request === undefined ? null : sha256File(additionFile(dir, request));
  const original = readFileSync(filmPath, 'utf8');
  const film = JSON.parse(original);
  const updated = insertEgressRule(dir, film, rule, insertBefore);
  if (!migrated) assertEgressBaseline(dir, { env, configPath, pubPath });
  const next = serializeFilm(updated);
  const fingerprints = (doc, raw) => ({
    film_sha256: sha256Buffer(Buffer.from(raw)), egress_sha256: sha256Json(egressRules(doc)),
    scope_sha256: computeScope(dir, doc).scope_sha256,
  });
  const before = fingerprints(film, original);
  const after = fingerprints(updated, next);
  const revision = {
    type: 'egress-allowlist', from_film_sha256: before.film_sha256, to_film_sha256: after.film_sha256,
    from_egress_sha256: before.egress_sha256, to_egress_sha256: after.egress_sha256,
    previous_files: { film_sha256: before.film_sha256 }, updated_files: { film_sha256: after.film_sha256 },
    rule, ...(insertBefore !== undefined ? { insert_before: insertBefore } : {}),
    reason: reason.trim(), at: new Date().toISOString(), ...(source ? {sources:{egress_request_sha256:source}} : {}),
  };
  const result = { ok:true, dry_run:dryRun, before, after, revision };
  if (dryRun) return result;
  const writes = [{ rel:'film.json', abs:filmPath, before:original, after:next }];
  if (migrated) {
    const raw = readFileSync(markerPath, 'utf8');
    const marker = JSON.parse(raw);
    marker.revisions = [...(marker.revisions ?? []), revision];
    writes.push({rel:LEGACY_MIGRATION_MARKER, abs:markerPath, before:raw, after:serializeFilm(marker)});
  }
  try { mkdirSync(lock, {mode:0o700}); } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    requireAddition(false, '片子正在修改');
  }
  try {
    for (const item of writes) {
      requireAddition(readFileSync(additionFile(dir, item.rel), 'utf8') === item.before, '材料已变，请重试');
    }
    requireAddition(!!readLegacyMigration(dir) === migrated, '迁入状态已变');
    if (source) requireAddition(sha256File(additionFile(dir, request)) === source, '申请已变');
    additionFile(dir, pattern);
    return { ...result, ...commitRebaseWrites(writes, () => {
      if (migrated) readLegacyMigration(dir, {required:true});
    }) };
  } finally { rmdirSync(lock); }
}

export function computeScope(filmDir, film = readFilm(filmDir)) {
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

export function inferAssetShot(relPath) {
  const clean = String(relPath ?? '').trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
  const match = /^shots\/([^/]+)\//i.exec(clean);
  if (!match) return null;
  const id = match[1].trim();
  if (!id || id === '.' || id === '..') return null;
  return id;
}

// 外传要求的关卡只认 BUILD 签名、验签通过的批准（和 gate verify 同一套）；
// 文件缺失、未签名、签名不对、副本不一致或指纹变了，都按「没有批准」处理。
// 关卡 3 另核批准范围指纹（签后改 shots.json、外传白名单等都算没批）。
function verifyRequiredGate(filmDir, gate, { env, configPath, pubPath, shot = null }) {
  try {
    const res = verifyGate(filmDir, gate, {
      env,
      configPath,
      pubPath,
      checkScope: gate === 'g3',
      shot: gate === 'g3' ? null : shot,
    });
    if (gate === 'g3' && res.payload.archive === 'local') {
      return { ok: false, reason: 'LOCAL_ONLY', message: '关卡 3 只批准本机归档，未批准外传' };
    }
    const covered = new Set((res.payload?.files || []).map((f) => f.path));
    return { ok: true, version: res.version, approval_file: res.approval_file, covered, payload: res.payload };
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

export function requireMjEgress(dir, film, opts) {
  const approval = verifyRequiredGate(dir, 'egress', opts);
  if (!approval.ok || approval.payload.egress_sha256 !== sha256Json(egressRules(film)))
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'EGRESS_DENIED', 'mj-web 需要与当前白名单一致的有效外传签批');
  // 按片授权和套装由 standing 统一核对。占位时才有去重键，才能区分首尾帧。
  const verdict = checkStanding(dir, { ...opts, channel: 'mj-web' });
  const denied = verdict.issues.find(issue => issue.category !== STANDING_CATEGORIES.UNKNOWN_ORDER &&
    issue.category !== STANDING_CATEGORIES.OVER_BUDGET);
  if (denied) throw new VsError(EXIT_CODES.RULE_REJECTED, 'EGRESS_DENIED', denied.message);
  return { ...approval, standing:verdict.standing };
}

// 补传只补足目标服务缺口，不能覆盖已匹配的同服务规则或降低关卡。
function checkSupplement(dir, film, asset, service, shot, opts, registration, mjApproval) {
  const deny = message => { throw new VsError(EXIT_CODES.RULE_REJECTED, 'EGRESS_DENIED', message); };
  if (!validAddition({pattern:asset, services:[service], requires_gate:'egress'}) ||
      !/\.(png|jpe?g|webp)$/i.test(asset) || /^review\//i.test(asset) ||
      !film.egress_allowlist.some(rule => rule?.services?.includes(service) &&
        !/^refs\/photos\//i.test(rule.pattern) && (!rule.requires_gate || rule.requires_gate === 'egress'))) {
    deny('需 BUILD 签批，补传仅限已签服务的片内生成图');
  }
  const session = film.director_session;
  const caller = opts.env.CINDY_SESSION_ID || opts.env.XDT_SESSION_ID;
  if (!directorAddress(session) || (registration && caller !== session &&
      !(directorAddress(caller) && !caller.includes('::') && bareSession(session) === caller))) {
    deny('只有片子登记的主控会话可登记补传');
  }
  let path;
  try {
    path = checkedFile(dir, asset);
  } catch (err) {
    deny(err.message);
  }
  const bytes = readFileSync(path);
  const header = bytes.toString('latin1', 0, 12);
  if (!header.startsWith('\x89PNG\r\n\x1a\n') && !header.startsWith('\xff\xd8\xff') &&
      !/^RIFF[\s\S]{4}WEBP/.test(header)) deny('补传仅限静态图像');
  const sha256 = sha256Buffer(bytes);
  const orders = readOrders(dir);
  rejectVoidedImage(orders, sha256);
  const originShot = inferAssetShot(asset);
  const receipt = orders.find(row => row.type === 'collect' && row.source === 'collect' &&
    nonemptyText(row.order_id) && nonemptyText(row.platform_order_id) && STATIC_STEPS.includes(row.step) && (!originShot || row.shot === originShot) &&
    ['mivo','mj-web'].includes(String(row.service).trim().toLowerCase()) && Array.isArray(row.files) &&
    row.files.some(f => f.path === asset && f.sha256 === sha256));
  if (!receipt) deny('缺少片内 AI 收图回执');
  const approval = mjApproval || verifyRequiredGate(dir, 'egress', opts);
  if (!approval.ok || approval.payload.egress_sha256 !== sha256Json(egressRules(film))) deny('外传白名单未签或已变化');
  const verdict = mjApproval ? {standing:mjApproval.standing, issues:[]} : checkStanding(dir, {...opts, channel:service});
  const grant = verdict.standing;
  if (!grant || readPauses(dir).current || verdict.issues.some(issue =>
      ![STANDING_CATEGORIES.UNKNOWN_ORDER, STANDING_CATEGORIES.OVER_BUDGET].includes(issue.category)) ||
      (registration && grant.intent_id !== registration.intent)) deny('缺少有效整片授权或片子已暂停');
  if (sha256File(checkedFile(dir, asset)) !== sha256) deny('检查期间图片已变化');
  const evidence = sameServiceEvidence(dir, {
    asset, service, sha256, session, intent_id:grant.intent_id, grant_sha256:grant.grant_sha256,
    order_id:receipt.order_id, approval_sha256:sha256Json(approval.payload),
  }, registration);
  if (!evidence) deny('请主控登记同服务补传证据或申请 BUILD 签批');
  if (registration) return {ok:true, dry_run:registration.dryRun, evidence};
  return {ok:true, allowed:true, asset, service, ...(shot ? {shot} : {}), matched_rule:asset,
    required_gate:'egress', gate_approval:{gate:'egress', version:approval.version, approval_file:approval.approval_file},
    evidence};
}

export function checkEgress(filmDir, options) {
  return evaluateEgress(filmDir, options);
}

function evaluateEgress(filmDir, { asset, service, shot = null, env = process.env, configPath, pubPath } = {}, registration) {
  if (!asset || !String(asset).trim()) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_ASSET', 'egress check 需要提供 --asset');
  }
  if (!service || !String(service).trim()) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_SERVICE', 'egress check 需要提供 --service');
  }
  let explicitShot = null;
  if (shot !== undefined && shot !== null) {
    if (typeof shot !== 'string' || !shot.trim()) {
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'INVALID_SHOT', '--shot 必须是非空镜头号');
    }
    explicitShot = shot.trim();
  }
  const film = readFilm(filmDir);
  const normAsset = toPosixRel(filmDir, asset);
  const assetShot = inferAssetShot(normAsset);
  if (explicitShot && assetShot && explicitShot !== assetShot) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'EGRESS_DENIED',
      `素材 ${normAsset} 属于镜头 ${assetShot}，与指定的 --shot ${explicitShot} 不一致`,
      { asset: normAsset, service: String(service).trim().toLowerCase(), shot: explicitShot, asset_shot: assetShot },
    );
  }
  const effectiveShot = explicitShot || assetShot || null;
  // 服务名不分大小写（Google-Drive 和 google-drive 是同一个服务）。
  const svc = String(service).trim().toLowerCase();
  // macOS 默认磁盘不分大小写：EDIT/Delivery.mp4 就是 edit/delivery.mp4。
  // 真人照片和交付包的判定一律按小写路径做，只会更严，不会放宽。
  const lowerAsset = normAsset.toLowerCase();

  if (!['mivo', 'google-drive', 'mj-web'].includes(svc))
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'EGRESS_DENIED', '未开放的外部服务');
  const mj = svc === 'mj-web';
  if (mj && (normAsset.startsWith('../') || String(asset).includes('\\') || String(asset).split('/').includes('..')))
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'EGRESS_DENIED', 'mj-web 仅允许片内素材');
  // 外传检查与下单共用同一文件边界，拒绝多重链接和非普通文件。
  if (mj) {
    try {
      checkedFile(filmDir, normAsset);
    } catch (err) {
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'EGRESS_DENIED', err.message);
    }
  }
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

  const exactMivoCharacter = svc === 'mivo' && /^characters\//i.test(normAsset) &&
    hasExactMivoRule(film, normAsset);
  const exactEgressRule = hasExactServiceRule(film, normAsset, svc);
  checkReviewCopy(filmDir, normAsset, {
    env, configPath, pubPath, exactMivoCharacter, service: svc, exactEgressRule, shot: effectiveShot,
  });

  const allowlist = Array.isArray(film.egress_allowlist) ? film.egress_allowlist : [];
  const matched = allowlist.find((rule) => rule && globMatch(rule.pattern, normAsset));
  const ruleServices = Array.isArray(matched?.services)
    ? matched.services.map((x) => String(x).trim().toLowerCase())
    : [];
  const maySupplement = !matched || (matched.pattern.includes('*') && !matched.requires_gate &&
    !ruleServices.includes(svc) && !exactEgressRule);
  if (registration) {
    requireAddition(maySupplement, '已有匹配规则，沿用原签批流程');
    requireAddition(validAddition({pattern:normAsset, services:[svc], requires_gate:'egress'}),
      '此类素材不能登记补传');
  }
  const mjApproval = mj && requireMjEgress(filmDir, film, { env, configPath, pubPath, shot: effectiveShot });
  try {
    hasProduction(filmDir, { env, configPath, pubPath, strict: true, shot: effectiveShot });
  } catch (err) {
    if (err instanceof VsError && ['NOT_APPROVED', 'REPLICA_MISMATCH'].includes(err.ruleCode)) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'EGRESS_DENIED',
        `开拍批准失效：${err.message}`,
        {
          asset: normAsset,
          service: svc,
          ...(effectiveShot ? { shot: effectiveShot } : {}),
          reason: err.details?.reason || err.ruleCode,
          ...(Array.isArray(err.details?.changed_shots) ? { changed_shots: err.details.changed_shots } : {}),
        },
      );
    }
    throw err;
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
    return {
      ok: true,
      allowed: true,
      asset: normAsset,
      service: svc,
      ...(effectiveShot ? { shot: effectiveShot } : {}),
      matched_rule: 'refs/photos/**',
    };
  }

  if (maySupplement && (registration || existsSync(join(filmDir,'standing','egress.jsonl')))) {
    return checkSupplement(filmDir, film, normAsset, svc, effectiveShot,
      {env, configPath, pubPath, shot:effectiveShot}, registration, mjApproval);
  }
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
  const egress = mjApproval || verifyRequiredGate(filmDir, 'egress', { env, configPath, pubPath, shot: effectiveShot });
  if (!egress.ok && egress.reason !== 'APPROVAL_FILE_MISSING') {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'EGRESS_DENIED',
      `外传批准失效：${egress.message}`, { asset: normAsset, service: svc, reason: egress.reason });
  }

  let gateApproval = null;
  if (requiredGate) {
    const verdict = verifyRequiredGate(filmDir, requiredGate, { env, configPath, pubPath, shot: effectiveShot });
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
    ...(effectiveShot ? { shot: effectiveShot } : {}),
    matched_rule: matched.pattern,
    required_gate: requiredGate || null,
    gate_approval: gateApproval,
  };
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
  const orders = readOrders(dir);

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
