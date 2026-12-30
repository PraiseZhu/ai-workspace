// 做法 C：用 three.js + 系统 Chrome 无头模式逐帧渲染一个镜头。
//
// 流程：语法检查场景 → 起只听 127.0.0.1 的静态服务 → 开无头 Chrome（临时目录在片子 tmp/ 下）
// → 等 window.__vs.ready → 逐帧调 window.__vs.frame(i) 并截图 → 帧校验 → 编 ProRes 中间片
// → 往 orders.jsonl 记来路 → 关浏览器、关服务。
import { spawnSync } from 'node:child_process';
import { createReadStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, linkSync, unlinkSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { basename, extname, join, relative, resolve, sep } from 'node:path';
import { inflateSync } from 'node:zlib';
import { installVsBootstrap } from '../render/bootstrap.mjs';
import { buildShotContract } from './contract.mjs';
import { findShot, LEGACY_MIGRATION_MARKER, readFilm, readShots, sha256File, toPosixRel } from './film.mjs';
import { EXIT_CODES, SKILL_ROOT, VsError } from './paths.mjs';
import {
  appendRenderRecord,
  normalizeChromeVersion,
  readThreeVersion,
  sceneSourceSha256,
} from './render-record.mjs';
import { withStorageReservationAsync } from './storage-preflight.mjs';

export const DEFAULT_CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
export const READY_TIMEOUT_MS = 30000;
export const SCENE_ENTRY = 'scene.js';
export const SCENE_CODE_EXTS = Object.freeze(['.js', '.mjs', '.json', '.glsl', '.vert', '.frag', '.wgsl']);
export const BLACK_MAX_CHANNEL = 4;

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.glsl': 'text/plain; charset=utf-8',
  '.vert': 'text/plain; charset=utf-8',
  '.frag': 'text/plain; charset=utf-8',
  '.wgsl': 'text/plain; charset=utf-8',
};

// ---------- 依赖与工具位置 ----------

export function skillNodeModules(skillRoot = SKILL_ROOT) {
  return join(skillRoot, 'node_modules');
}

export function resolveThreeDir(skillRoot = SKILL_ROOT) {
  const dir = join(skillNodeModules(skillRoot), 'three');
  if (!existsSync(join(dir, 'build', 'three.module.js'))) {
    throw new VsError(
      EXIT_CODES.ERROR,
      'MISSING_DEPS',
      `技能目录缺少 three（${dir}）；请在 ${skillRoot} 运行 npm ci`,
    );
  }
  return dir;
}

export async function loadPuppeteer() {
  try {
    const mod = await import('puppeteer-core');
    return mod.default ?? mod;
  } catch (error) {
    throw new VsError(
      EXIT_CODES.ERROR,
      'MISSING_DEPS',
      `加载 puppeteer-core 失败：${error.message}；请在 ${SKILL_ROOT} 运行 npm ci`,
    );
  }
}

export function resolveChromePath(env = process.env) {
  const fromEnv = env.VIDEO_STUDIO_CHROME && env.VIDEO_STUDIO_CHROME.trim();
  const chromePath = fromEnv || DEFAULT_CHROME_PATH;
  if (!existsSync(chromePath)) {
    throw new VsError(
      EXIT_CODES.ERROR,
      'MISSING_CHROME',
      `找不到 Chrome：${chromePath}（可用环境变量 VIDEO_STUDIO_CHROME 指定）`,
    );
  }
  return chromePath;
}

function toolPath(env, key, fallback) {
  const raw = env[key] && env[key].trim();
  return raw || fallback;
}

export function resolveReadyTimeoutMs(env = process.env) {
  const raw = env.VIDEO_STUDIO_READY_TIMEOUT_MS;
  if (raw === undefined || raw === '') return READY_TIMEOUT_MS;
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num <= 0) {
    throw new VsError(EXIT_CODES.ERROR, 'BAD_TIMEOUT', `VIDEO_STUDIO_READY_TIMEOUT_MS 必须是正整数，收到：${raw}`);
  }
  return num;
}

// ---------- 镜头与参数 ----------

export function parseResolution(raw) {
  const text = String(raw ?? '').trim();
  const match = text.match(/^(\d+)\s*[x×]\s*(\d+)$/i);
  if (!match) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'BAD_RESOLUTION', `film.json 的 resolution 不是「宽x高」：${text}`);
  }
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (width <= 0 || height <= 0) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'BAD_RESOLUTION', `film.json 的 resolution 必须为正：${text}`);
  }
  return { width, height };
}

export function parseFramesArg(raw, frameCount) {
  if (raw === undefined || raw === null || raw === false) return null;
  const text = Array.isArray(raw) ? raw.join(',') : String(raw);
  const parts = text.split(',').map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) {
    throw new VsError(EXIT_CODES.ERROR, 'BAD_FRAMES', '--frames 需要逗号分隔的帧号，例如 0,48,96');
  }
  const seen = new Set();
  const out = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) {
      throw new VsError(EXIT_CODES.ERROR, 'BAD_FRAMES', `--frames 里的帧号必须是非负整数：${part}`);
    }
    const n = Number(part);
    if (n >= frameCount) {
      throw new VsError(
        EXIT_CODES.ERROR,
        'BAD_FRAMES',
        `--frames 帧号 ${n} 超出范围（本镜共 ${frameCount} 帧，帧号 0–${frameCount - 1}）`,
      );
    }
    if (!seen.has(n)) {
      seen.add(n);
      out.push(n);
    }
  }
  return out.sort((a, b) => a - b);
}

export function resolveRenderPlan(filmDir, shotId, { frames } = {}) {
  const dir = resolve(filmDir);
  if (!shotId || !String(shotId).trim()) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_SHOT', 'render 需要提供 --shot <镜头号>');
  }
  const film = readFilm(dir);
  const shot = findShot(readShots(dir), String(shotId).trim());
  if (shot.mode !== 'C') {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'NOT_CODE_SHOT',
      `镜头 ${shot.id} 的 mode 是 ${shot.mode}，只有 mode 为 C 的镜头走代码渲染`,
    );
  }
  const fps = Number(film.fps);
  if (!Number.isFinite(fps) || fps <= 0) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'BAD_FPS', `film.json 的 fps 必须为正数：${film.fps}`);
  }
  const duration = Number(shot.duration_sec);
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'BAD_DURATION', `镜头 ${shot.id} 的 duration_sec 必须为正数`);
  }
  const frameCount = Math.round(duration * fps);
  if (frameCount < 1) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'BAD_DURATION', `镜头 ${shot.id} 时长不足 1 帧`);
  }
  const { width, height } = parseResolution(film.resolution);
  const version = Number.isSafeInteger(Number(shot.version)) && Number(shot.version) > 0 ? Number(shot.version) : 1;
  const sceneDir = join(dir, 'shots', shot.id, 'scene');
  if (!existsSync(join(sceneDir, SCENE_ENTRY))) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'MISSING_SCENE',
      `找不到场景入口：${toPosixRel(dir, join(sceneDir, SCENE_ENTRY))}`,
    );
  }
  const previewFrames = parseFramesArg(frames, frameCount);
  const indices = previewFrames ?? Array.from({ length: frameCount }, (_, i) => i);
  return {
    filmDir: dir,
    shot: shot.id,
    version,
    fps,
    width,
    height,
    frameCount,
    preview: previewFrames !== null,
    indices,
    sceneDir,
  };
}

// 渲染全程只写片子 tmp/ 下（Chrome 用户目录、Chrome 临时目录、截图）。
// Chrome 用户目录和临时目录按本次运行区分（runId），同一镜头并发渲染时互不删除、互不误杀。
export function renderTmpPaths(filmDir, shotId, runId = `${process.pid}-${randomBytes(4).toString('hex')}`) {
  const root = join(resolve(filmDir), 'tmp', 'render', shotId);
  return {
    root,
    runId,
    chromeProfile: join(root, `chrome-profile-${runId}`),
    chromeTmp: join(root, `chrome-tmp-${runId}`),
    frames: join(root, 'frames'),
    preview: join(root, 'preview'),
    encode: join(root, 'encode'),
  };
}

export function frameFileName(i) {
  return `frame-${String(i).padStart(4, '0')}.png`;
}

export function buildLaunchOptions({ chromePath, paths, width, height, env = process.env }) {
  return {
    executablePath: chromePath,
    headless: true,
    pipe: true,
    userDataDir: paths.chromeProfile,
    env: {
      ...env,
      TMPDIR: paths.chromeTmp,
      TMP: paths.chromeTmp,
      TEMP: paths.chromeTmp,
    },
    defaultViewport: { width, height, deviceScaleFactor: 1 },
    args: [
      `--window-size=${width},${height}`,
      '--force-device-scale-factor=1',
      '--hide-scrollbars',
      '--mute-audio',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--disable-dev-shm-usage',
      '--disable-crash-reporter',
      `--crash-dumps-dir=${join(paths.chromeTmp, 'crash')}`,
      `--disk-cache-dir=${join(paths.chromeTmp, 'cache')}`,
      // 用软件渲染（SwiftShader），同一台机器每次出的像素一样
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
      '--ignore-gpu-blocklist',
    ],
  };
}

// ---------- 场景语法检查 ----------

function listSceneFiles(sceneDir) {
  const out = [];
  function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push(full);
    }
  }
  walk(sceneDir);
  return out;
}

// 场景目录里不许有符号链接：链接可能指到目录外，而且语法检查和场景指纹都不跟随链接，
// 放进来就会出现「浏览器执行了、指纹却没算进去」的代码。
export function assertNoSceneSymlinks(sceneDir) {
  const found = [];
  function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) found.push(relative(sceneDir, full).split(sep).join('/'));
      else if (entry.isDirectory()) walk(full);
    }
  }
  if (lstatSync(sceneDir).isSymbolicLink()) found.push('.');
  else walk(sceneDir);
  if (found.length > 0) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'SCENE_SYMLINK',
      `场景目录里不许有符号链接，请改成真实文件：${found.join('、')}`,
      { symlinks: found },
    );
  }
  return { ok: true };
}

// 页面按 ES 模块（严格模式）加载场景，所以按模块语法检查，例如 04 这种旧八进制写法会在这里报出来。
export function checkSceneSyntax(sceneDir, { nodePath = process.execPath } = {}) {
  const problems = [];
  for (const file of listSceneFiles(sceneDir)) {
    const ext = extname(file).toLowerCase();
    if (ext !== '.js' && ext !== '.mjs') continue;
    const res = spawnSync(nodePath, ['--input-type=module', '--check'], {
      input: readFileSync(file),
      encoding: 'utf8',
    });
    if (res.error) {
      throw new VsError(EXIT_CODES.ERROR, 'SYNTAX_CHECK_ERROR', `语法检查进程启动失败：${res.error.message}`);
    }
    if (res.status !== 0) {
      const rel = relative(sceneDir, file).split(sep).join('/');
      const detail = String(res.stderr || '')
        .split('\n')
        .filter((line) => line.trim() && !/^\s+at /.test(line) && !/^Node\.js v/.test(line))
        .slice(0, 4)
        .map((line) => line.replace('[stdin]', rel))
        .join('\n');
      problems.push({ file: rel, message: detail || `退出码 ${res.status}` });
    }
  }
  if (problems.length > 0) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'SCENE_SYNTAX',
      `场景代码没过严格模式语法检查：\n${problems.map((p) => `${p.file}: ${p.message}`).join('\n')}`,
      { problems },
    );
  }
  return { ok: true };
}

// ---------- 本机静态服务 ----------

export function buildIndexHtml() {
  const importMap = {
    imports: {
      three: '/three/build/three.module.js',
      'three/addons/': '/three/examples/jsm/',
    },
  };
  return [
    '<!doctype html>',
    '<html lang="zh"><head><meta charset="utf-8"><link rel="icon" href="data:,">',
    '<style>html,body{margin:0;padding:0;overflow:hidden;background:#000}canvas{display:block}</style>',
    `<script type="importmap">${JSON.stringify(importMap)}</script>`,
    '</head><body>',
    `<script type="module" src="/scene/${SCENE_ENTRY}"></script>`,
    '</body></html>',
    '',
  ].join('\n');
}

function safeJoin(base, relPath) {
  const target = resolve(base, relPath);
  if (target !== base && !target.startsWith(base + sep)) return null;
  return target;
}

// 只认两类路径：/three/**（技能目录的 three，只给 .js）和 /scene/**（场景目录，只给代码类文件）。
// 图片、视频、HDR 一律 404：场景只能用代码生成画面，参考图只看不当贴图。
export function resolveServedFile(urlPath, { sceneDir, threeDir }) {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(urlPath, 'http://127.0.0.1').pathname);
  } catch {
    return null;
  }
  if (pathname.includes('\0')) return null;
  if (pathname === '/' || pathname === '/index.html') return { kind: 'index' };
  let base;
  let rel;
  let allowed;
  if (pathname.startsWith('/three/')) {
    base = resolve(threeDir);
    rel = pathname.slice('/three/'.length);
    allowed = ['.js'];
  } else if (pathname.startsWith('/scene/')) {
    base = resolve(sceneDir);
    rel = pathname.slice('/scene/'.length);
    allowed = SCENE_CODE_EXTS;
  } else {
    return null;
  }
  const target = safeJoin(base, rel);
  if (!target) return null;
  const ext = extname(target).toLowerCase();
  if (!allowed.includes(ext)) return null;
  if (!existsSync(target) || !statSync(target).isFile()) return null;
  // 按真实路径再查一遍：经符号链接指到目录外的文件一律不给
  let realTarget;
  let realBase;
  try {
    realTarget = realpathSync(target);
    realBase = realpathSync(base);
  } catch {
    return null;
  }
  if (!realTarget.startsWith(realBase + sep)) return null;
  return { kind: 'file', path: realTarget, contentType: CONTENT_TYPES[ext] || 'application/octet-stream' };
}

export async function startStaticServer({ sceneDir, threeDir, host = '127.0.0.1' }) {
  const indexHtml = buildIndexHtml();
  const server = createServer((req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405).end();
      return;
    }
    const hit = resolveServedFile(req.url || '/', { sceneDir, threeDir });
    if (!hit) {
      res.writeHead(404).end();
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    if (hit.kind === 'index') {
      res.writeHead(200, { 'Content-Type': CONTENT_TYPES['.html'] });
      res.end(req.method === 'HEAD' ? undefined : indexHtml);
      return;
    }
    res.writeHead(200, { 'Content-Type': hit.contentType });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    createReadStream(hit.path).pipe(res);
  });
  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, host, () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });
  const { port, address } = server.address();
  let closed = false;
  return {
    server,
    host: address,
    port,
    url: `http://${host}:${port}/`,
    async close() {
      if (closed) return;
      closed = true;
      server.closeAllConnections?.();
      await new Promise((r) => server.close(() => r()));
    },
  };
}

// ---------- PNG 解码与帧校验 ----------

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CHANNELS = { 0: 1, 2: 3, 4: 2, 6: 4 };

let crcTable = null;
function crc32(buf) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

// 解码 8 位、非隔行的灰度 / 灰度+透明 / RGB / RGBA PNG（Chrome 截图就是这种）。
// 返回宽高与 RGB 通道最大值（判断是不是全黑用）。任何结构或校验和错误都抛错。
export function decodePng(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIG)) {
    throw new Error('不是 PNG 文件（文件头不对）');
  }
  let offset = 8;
  let ihdr = null;
  const idat = [];
  let sawEnd = false;
  while (offset + 8 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.toString('latin1', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > buf.length) throw new Error(`PNG 块 ${type} 被截断`);
    const crc = buf.readUInt32BE(dataEnd);
    if (crc32(buf.subarray(offset + 4, dataEnd)) !== crc) throw new Error(`PNG 块 ${type} 校验和不对`);
    const data = buf.subarray(dataStart, dataEnd);
    if (type === 'IHDR') {
      ihdr = {
        width: data.readUInt32BE(0),
        height: data.readUInt32BE(4),
        bitDepth: data[8],
        colorType: data[9],
        interlace: data[12],
      };
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      sawEnd = true;
      break;
    }
    offset = dataEnd + 4;
  }
  if (!ihdr) throw new Error('PNG 缺少 IHDR');
  if (!sawEnd) throw new Error('PNG 缺少 IEND（文件不完整）');
  if (idat.length === 0) throw new Error('PNG 缺少图像数据');
  const channels = CHANNELS[ihdr.colorType];
  if (ihdr.bitDepth !== 8 || !channels || ihdr.interlace !== 0) {
    throw new Error(
      `不支持的 PNG 格式（位深 ${ihdr.bitDepth}、颜色类型 ${ihdr.colorType}、隔行 ${ihdr.interlace}）`,
    );
  }
  const { width, height } = ihdr;
  const stride = width * channels;
  let raw;
  try {
    raw = inflateSync(Buffer.concat(idat));
  } catch (error) {
    throw new Error(`PNG 图像数据解压失败：${error.message}`);
  }
  if (raw.length !== height * (stride + 1)) {
    throw new Error(`PNG 图像数据长度不对（应为 ${height * (stride + 1)}，实为 ${raw.length}）`);
  }
  const prev = Buffer.alloc(stride);
  const line = Buffer.alloc(stride);
  const colorChannels = channels >= 3 ? 3 : 1;
  let maxRgb = 0;
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart];
    for (let x = 0; x < stride; x += 1) {
      const v = raw[rowStart + 1 + x];
      const a = x >= channels ? line[x - channels] : 0;
      const b = prev[x];
      const c = x >= channels ? prev[x - channels] : 0;
      let out;
      switch (filter) {
        case 0: out = v; break;
        case 1: out = v + a; break;
        case 2: out = v + b; break;
        case 3: out = v + ((a + b) >> 1); break;
        case 4: out = v + paeth(a, b, c); break;
        default: throw new Error(`PNG 第 ${y} 行的过滤类型无效：${filter}`);
      }
      line[x] = out & 0xff;
    }
    for (let x = 0; x < stride; x += channels) {
      for (let k = 0; k < colorChannels; k += 1) {
        if (line[x + k] > maxRgb) maxRgb = line[x + k];
      }
    }
    line.copy(prev);
  }
  return { width, height, channels, maxRgb };
}

// 帧校验：编号连续（目录里正好是期望的那些帧）、每张能解码、尺寸对、不是全黑。
export function validateFrames(framesDir, { indices, width, height }) {
  const problems = [];
  const expected = new Set(indices.map(frameFileName));
  const present = existsSync(framesDir)
    ? readdirSync(framesDir).filter((name) => name.endsWith('.png'))
    : [];
  for (const name of present) {
    if (!expected.has(name)) problems.push({ frame: name, problem: 'UNEXPECTED_FRAME' });
  }
  const frames = [];
  for (const i of indices) {
    const name = frameFileName(i);
    const file = join(framesDir, name);
    if (!existsSync(file)) {
      problems.push({ frame: name, problem: 'MISSING_FRAME' });
      continue;
    }
    let info;
    try {
      info = decodePng(readFileSync(file));
    } catch (error) {
      problems.push({ frame: name, problem: 'UNDECODABLE', message: error.message });
      continue;
    }
    if (info.width !== width || info.height !== height) {
      problems.push({ frame: name, problem: 'WRONG_SIZE', message: `${info.width}x${info.height}，应为 ${width}x${height}` });
      continue;
    }
    if (info.maxRgb <= BLACK_MAX_CHANNEL) {
      problems.push({ frame: name, problem: 'ALL_BLACK' });
      continue;
    }
    frames.push({ index: i, path: file, sha256: sha256File(file) });
  }
  return { ok: problems.length === 0, problems, frames };
}

// ---------- ProRes 中间片 ----------

export function buildProResArgs({ framesDir, outPath, fps, frameCount }) {
  return [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-framerate', String(fps),
    '-start_number', '0',
    '-i', join(framesDir, 'frame-%04d.png'),
    '-frames:v', String(frameCount),
    '-an',
    '-c:v', 'prores_ks', '-profile:v', '3', '-vendor', 'apl0', '-pix_fmt', 'yuv422p10le',
    '-map_metadata', '-1', '-fflags', '+bitexact', '-flags:v', '+bitexact',
    outPath,
  ];
}

export function probeVideo(filePath, { env = process.env } = {}) {
  const ffprobe = toolPath(env, 'VIDEO_STUDIO_FFPROBE', 'ffprobe');
  const res = spawnSync(
    ffprobe,
    ['-v', 'error', '-count_frames', '-select_streams', 'v:0',
      '-show_entries', 'stream=codec_name,width,height,nb_read_frames', '-of', 'json', filePath],
    { encoding: 'utf8', env },
  );
  if (res.error) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_FFPROBE', `ffprobe 启动失败：${res.error.message}`);
  }
  if (res.status !== 0) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'ENCODE_CHECK_FAILED', `ffprobe 读不了中间片：${res.stderr.trim()}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(res.stdout);
  } catch (error) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'ENCODE_CHECK_FAILED', `ffprobe 输出不是 JSON：${error.message}`);
  }
  const stream = parsed?.streams?.[0];
  if (!stream) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'ENCODE_CHECK_FAILED', '中间片里没有视频流');
  }
  return {
    codec: stream.codec_name,
    width: Number(stream.width),
    height: Number(stream.height),
    frames: Number(stream.nb_read_frames),
  };
}

export function encodeProRes({ framesDir, outPath, fps, frameCount, width, height, tmpDir, env = process.env }) {
  const ffmpeg = toolPath(env, 'VIDEO_STUDIO_FFMPEG', 'ffmpeg');
  mkdirSync(tmpDir, { recursive: true });
  const childEnv = { ...env, TMPDIR: tmpDir, TMP: tmpDir, TEMP: tmpDir };
  const res = spawnSync(ffmpeg, buildProResArgs({ framesDir, outPath, fps, frameCount }), {
    encoding: 'utf8',
    env: childEnv,
  });
  if (res.error) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_FFMPEG', `ffmpeg 启动失败：${res.error.message}`);
  }
  if (res.status !== 0) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'ENCODE_FAILED', `ffmpeg 编 ProRes 失败：${res.stderr.trim()}`);
  }
  const probe = probeVideo(outPath, { env: childEnv });
  if (probe.codec !== 'prores' || probe.width !== width || probe.height !== height || probe.frames !== frameCount) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'ENCODE_CHECK_FAILED',
      `中间片解码检查不通过：编码 ${probe.codec}、${probe.width}x${probe.height}、${probe.frames} 帧；应为 prores、${width}x${height}、${frameCount} 帧`,
      { probe },
    );
  }
  return probe;
}

// ---------- 进程清理 ----------

// 找命令行里带着本次 Chrome 用户目录的进程（主进程和子进程都会带）。
// 读不到进程表时抛错，不当成「没有残留」。
export function findProcessesUsing(marker) {
  const res = spawnSync('ps', ['-A', '-ww', '-o', 'pid=,command='], { encoding: 'utf8' });
  if (res.error || res.status !== 0) {
    throw new VsError(
      EXIT_CODES.ERROR,
      'PS_FAILED',
      `读进程表失败，没法确认本次 Chrome 已关闭：${res.error?.message || res.stderr || `退出码 ${res.status}`}`,
    );
  }
  return res.stdout
    .split('\n')
    .filter((line) => line.includes(marker))
    .map((line) => Number(line.trim().split(/\s+/, 1)[0]))
    .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function shutdownBrowser(browser, profileDir) {
  if (browser) {
    const proc = browser.process?.();
    try {
      await Promise.race([
        browser.close(),
        sleep(5000).then(() => {
          throw new Error('close timeout');
        }),
      ]);
    } catch {
      try {
        proc?.kill('SIGKILL');
      } catch {
        // 进程已经没了
      }
    }
  }
  // 兜底：最多等 5 秒，还在的带本次用户目录的进程一律强杀。
  const deadline = Date.now() + 5000;
  let left = findProcessesUsing(profileDir);
  while (left.length > 0 && Date.now() < deadline) {
    await sleep(200);
    left = findProcessesUsing(profileDir);
  }
  for (const pid of left) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // 已退出
    }
  }
  if (left.length > 0) await sleep(300);
  return findProcessesUsing(profileDir);
}

// ---------- 主流程 ----------

function describeConsole(messages) {
  return messages.slice(-10).map((m) => `[${m.type}] ${m.text}`);
}

// 页面卡死（主线程死循环）时 page.evaluate 不会自己返回，所以每次都用剩余时间截断。
function evaluateBefore(page, fn, deadline) {
  let timer;
  const timeout = new Promise((resolveTimeout) => {
    timer = setTimeout(() => resolveTimeout({ timedOut: true }), Math.max(1, deadline - Date.now()));
  });
  // 超时后这次 evaluate 会在关浏览器时迟到地失败，先接住，免得成为未处理的拒绝
  const evaluation = page.evaluate(fn).then(
    (value) => ({ value }),
    (error) => ({ error }),
  );
  return Promise.race([evaluation, timeout])
    .finally(() => clearTimeout(timer))
    .then((res) => {
      if (res.error) throw res.error;
      return res;
    });
}

function readyTimeoutError(timeoutMs, badRequests, ctxDetails, extra = '') {
  const hint = badRequests.length > 0 ? `；这些请求没拿到文件：${badRequests.slice(0, 5).join('、')}` : '';
  return new VsError(
    EXIT_CODES.CHECK_FAILED,
    'READY_TIMEOUT',
    `场景 ${Math.round(timeoutMs / 1000)} 秒内没给出 window.__vs.ready（同时要设好 window.__vs.frame）${extra}${hint}`,
    { ...ctxDetails(), bad_requests: badRequests.slice(0, 20), timeout_ms: timeoutMs },
  );
}

async function waitForReady(page, { deadline, timeoutMs, pageErrors, badRequests, ctxDetails }) {
  for (;;) {
    if (pageErrors.length > 0) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'SCENE_ERROR', `场景加载出错：${pageErrors[0]}`, {
        ...ctxDetails(),
        page_errors: pageErrors.slice(0, 5),
      });
    }
    const res = await evaluateBefore(
      page,
      () => Boolean(window.__vs && window.__vs.ready === true && typeof window.__vs.frame === 'function'),
      deadline,
    );
    if (res.timedOut) throw readyTimeoutError(timeoutMs, badRequests, ctxDetails, '（页面没有响应）');
    if (res.value) return;
    if (Date.now() >= deadline) throw readyTimeoutError(timeoutMs, badRequests, ctxDetails);
    await sleep(Math.min(100, Math.max(1, deadline - Date.now())));
  }
}

export async function renderShot(filmDir, shotId, { frames, env = process.env, storage = null, log = () => {} } = {}) {
  const plan = resolveRenderPlan(filmDir, shotId, { frames });
  // 符号链接和语法检查放在找依赖之前：没装依赖的机器也能先查出场景写法问题
  assertNoSceneSymlinks(plan.sceneDir);
  checkSceneSyntax(plan.sceneDir);
  return withStorageReservationAsync(
    plan.filmDir,
    {
      ...(storage || {}),
      env,
      filmDir: plan.filmDir,
      filmCodename: plan.film?.codename || '',
      taskKey: `render:${plan.filmDir}:${plan.shot}:v${plan.version}:${plan.preview ? 'preview' : 'full'}`,
      operation: 'render',
      estimateContext: {
        width: plan.width,
        height: plan.height,
        fps: plan.fps,
        frameCount: plan.indices.length,
        preview: plan.preview,
      },
    },
    () => renderShotBody(plan, { env, log }),
  );
}

// 同一文件系统内原子发布，竞争写入时也不会替换已存在的文件。
export function publishRenderFile(source, dest, plan) {
  try {
    linkSync(source, dest);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (!lstatSync(dest).isFile() || sha256File(source) !== sha256File(dest)) {
      const hint = plan && existsSync(join(plan.filmDir, LEGACY_MIGRATION_MARKER))
        ? `。在片子目录运行 vs.mjs adopt shot-version --project . --shot ${plan.shot} --reason "更换场景" --dry-run，核对后去掉 --dry-run 执行`
        : '';
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'RENDER_CONFLICT',
        '同版已有不同的渲染产物，请更新镜头版本后重渲：' + basename(dest) + hint);
    }
  }
  unlinkSync(source);
}

async function renderShotBody(plan, { env = process.env, log = () => {} } = {}) {
  const threeDir = resolveThreeDir();
  const threeVersion = readThreeVersion(join(threeDir, 'package.json'));
  const chromePath = resolveChromePath(env);
  const readyTimeoutMs = resolveReadyTimeoutMs(env);
  const scene = sceneSourceSha256(plan.sceneDir);
  const contractSha256 = buildShotContract(plan.filmDir, plan.shot).contract_sha256;
  const puppeteer = await loadPuppeteer();

  const paths = renderTmpPaths(plan.filmDir, plan.shot);
  // 与上层写入预留同粒度。同版复跑只保留最近一次截图，不累积整套帧。
  const shotFramesDir = join(plan.preview ? paths.preview : paths.frames, `v${plan.version}`);
  const encodeDir = join(paths.encode, `v${plan.version}`);
  rmSync(shotFramesDir, { recursive: true, force: true });
  rmSync(paths.chromeProfile, { recursive: true, force: true });
  rmSync(paths.chromeTmp, { recursive: true, force: true });
  for (const d of [shotFramesDir, paths.chromeProfile, paths.chromeTmp]) mkdirSync(d, { recursive: true });

  const server = await startStaticServer({ sceneDir: plan.sceneDir, threeDir });
  let browser = null;
  let chromeVersion = null;
  const pageErrors = [];
  const badRequests = [];
  const consoleMessages = [];
  const ctxDetails = () => ({
    shot: plan.shot,
    port: server.port,
    user_data_dir: paths.chromeProfile,
    console: describeConsole(consoleMessages),
  });
  const timings = [];
  let leftovers = [];
  let pendingError = null;
  try {
    const launchOptions = buildLaunchOptions({
      chromePath,
      paths,
      width: plan.width,
      height: plan.height,
      env,
    });
    try {
      browser = await puppeteer.launch(launchOptions);
    } catch (error) {
      throw new VsError(EXIT_CODES.ERROR, 'CHROME_LAUNCH_FAILED', `无头 Chrome 启动失败：${error.message}`, ctxDetails());
    }
    chromeVersion = normalizeChromeVersion(await browser.version());
    const page = await browser.newPage();
    await page.setViewport({ width: plan.width, height: plan.height, deviceScaleFactor: 1 });
    page.on('pageerror', (err) => pageErrors.push(err?.message || String(err)));
    page.on('console', (msg) => consoleMessages.push({ type: msg.type(), text: msg.text() }));
    page.on('requestfailed', (req) => badRequests.push(`${new URL(req.url()).pathname}（${req.failure()?.errorText || 'failed'}）`));
    page.on('response', (resp) => {
      if (resp.status() >= 400) badRequests.push(`${new URL(resp.url()).pathname}（HTTP ${resp.status()}）`);
    });
    await page.evaluateOnNewDocument(installVsBootstrap, {
      shot: plan.shot,
      width: plan.width,
      height: plan.height,
      fps: plan.fps,
      frames: plan.frameCount,
      seed: 1,
    });
    // 页面加载和等 ready 共用一个 30 秒预算
    const deadline = Date.now() + readyTimeoutMs;
    try {
      await page.goto(server.url, { waitUntil: 'load', timeout: readyTimeoutMs });
    } catch (error) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'READY_TIMEOUT', `场景页面 ${Math.round(readyTimeoutMs / 1000)} 秒内没加载完：${error.message}`, {
        ...ctxDetails(),
        timeout_ms: readyTimeoutMs,
      });
    }
    await waitForReady(page, { deadline, timeoutMs: readyTimeoutMs, pageErrors, badRequests, ctxDetails });
    log(`READY shot=${plan.shot} frames=${plan.indices.length} size=${plan.width}x${plan.height}`);

    for (const i of plan.indices) {
      const started = Date.now();
      let result;
      try {
        result = await page.evaluate((n) => window.__vs._runFrame(n), i);
      } catch (error) {
        throw new VsError(EXIT_CODES.CHECK_FAILED, 'SCENE_ERROR', `第 ${i} 帧画帧出错：${error.message}`, ctxDetails());
      }
      if (result?.clockReads?.length > 0) {
        const apis = [...new Set(result.clockReads.map((r) => r.api))];
        throw new VsError(
          EXIT_CODES.CHECK_FAILED,
          'CLOCK_USED',
          `场景在第 ${i} 帧画帧时读了真实时钟（${apis.join('、')}）；时间只能按帧号算：t = i / fps`,
          { ...ctxDetails(), frame: i, apis },
        );
      }
      if (pageErrors.length > 0) {
        throw new VsError(EXIT_CODES.CHECK_FAILED, 'SCENE_ERROR', `第 ${i} 帧画帧时页面报错：${pageErrors[0]}`, {
          ...ctxDetails(),
          page_errors: pageErrors.slice(0, 5),
        });
      }
      // 等一次合成，确保截到的是这一帧画完的样子
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => r())));
      const png = await page.screenshot({ type: 'png' });
      writeFileSync(join(shotFramesDir, frameFileName(i)), png);
      timings.push(Date.now() - started);
    }
  } catch (error) {
    pendingError = error;
    throw error;
  } finally {
    let shutdownError = null;
    try {
      leftovers = await shutdownBrowser(browser, paths.chromeProfile);
    } catch (error) {
      shutdownError = error;
    }
    await server.close();
    // 正常结束时把关浏览器的错误报出来；已经在报别的错时保留原错误
    if (shutdownError && !pendingError) throw shutdownError;
    if (shutdownError) leftovers = ['unknown'];
    if (leftovers.length === 0) {
      rmSync(paths.chromeProfile, { recursive: true, force: true });
      rmSync(paths.chromeTmp, { recursive: true, force: true });
    }
  }
  if (leftovers.length > 0) {
    throw new VsError(EXIT_CODES.ERROR, 'CHROME_NOT_CLOSED', `本次启动的 Chrome 进程没关掉：${leftovers.join(', ')}`, {
      pids: leftovers,
      user_data_dir: paths.chromeProfile,
    });
  }

  const check = validateFrames(shotFramesDir, {
    indices: plan.indices,
    width: plan.width,
    height: plan.height,
  });
  if (!check.ok) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'FRAME_CHECK_FAILED',
      `帧校验不通过：${check.problems.map((p) => `${p.frame} ${p.problem}${p.message ? `（${p.message}）` : ''}`).join('；')}`,
      { problems: check.problems },
    );
  }

  if (scene.sha256 !== sceneSourceSha256(plan.sceneDir).sha256 ||
      contractSha256 !== buildShotContract(plan.filmDir, plan.shot).contract_sha256) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'RENDER_CHANGED', '渲染期间场景或契约已变化 ' + plan.shot);
  }
  const versionDir = join(plan.filmDir, 'shots', plan.shot, `v${plan.version}`);
  const outputs = [];
  let probe = null;
  if (plan.preview) {
    const previewDir = join(versionDir, 'preview');
    mkdirSync(previewDir, { recursive: true });
    for (const f of check.frames) {
      const dest = join(previewDir, frameFileName(f.index));
      publishRenderFile(f.path, dest, plan);
      f.path = dest;
      outputs.push(dest);
    }
  } else {
    mkdirSync(encodeDir, { recursive: true });
    try {
      const tmpMov = join(encodeDir, `${plan.shot}-render.mov`);
      probe = encodeProRes({
        framesDir: shotFramesDir,
        outPath: tmpMov,
        fps: plan.fps,
        frameCount: plan.frameCount,
        width: plan.width,
        height: plan.height,
        tmpDir: encodeDir,
        env,
      });
      mkdirSync(versionDir, { recursive: true });
      const dest = join(versionDir, `${plan.shot}-render.mov`);
      publishRenderFile(tmpMov, dest, plan);
      outputs.push(dest);
    } finally {
      rmSync(encodeDir, { recursive: true, force: true });
    }
  }

  const record = appendRenderRecord(plan.filmDir, {
    shot: plan.shot,
    version: plan.version,
    files: outputs,
    sceneSha256: scene.sha256,
    contractSha256,
    chromeVersion,
    threeVersion,
    frameCount: plan.frameCount,
    frames: plan.preview ? plan.indices : null,
    preview: plan.preview,
    width: plan.width,
    height: plan.height,
    fps: plan.fps,
  });

  const meanMs = timings.length ? timings.reduce((a, b) => a + b, 0) / timings.length : 0;
  return {
    ok: true,
    shot: plan.shot,
    version: plan.version,
    preview: plan.preview,
    width: plan.width,
    height: plan.height,
    fps: plan.fps,
    frame_count: plan.frameCount,
    frames: check.frames.map((f) => ({
      index: f.index,
      path: toPosixRel(plan.filmDir, f.path),
      sha256: f.sha256,
    })),
    outputs: outputs.map((p) => toPosixRel(plan.filmDir, p)),
    probe,
    scene_sha256: scene.sha256,
    chrome_version: chromeVersion,
    three_version: threeVersion,
    port: server.port,
    user_data_dir: paths.chromeProfile,
    mean_ms_per_frame: Number(meanMs.toFixed(1)),
    record,
  };
}
