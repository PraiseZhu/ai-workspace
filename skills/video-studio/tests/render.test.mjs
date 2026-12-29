// 做法 C 渲染（子 6）测试。
// 不需要浏览器的用例总会跑；要用浏览器的用例在缺 node_modules、缺 Chrome 或缺 ffmpeg 时跳过并写明原因
// （CI 不装依赖，那里只跑前一类）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join, resolve } from 'node:path';
import { deflateSync } from 'node:zlib';
import { CLOCK_APIS, installVsBootstrap } from '../scripts/render/bootstrap.mjs';
import {
  DEFAULT_CHROME_PATH,
  READY_TIMEOUT_MS,
  assertNoSceneSymlinks,
  buildIndexHtml,
  buildLaunchOptions,
  buildProResArgs,
  checkSceneSyntax,
  decodePng,
  findProcessesUsing,
  frameFileName,
  parseFramesArg,
  publishRenderFile,
  renderTmpPaths,
  resolveRenderPlan,
  resolveServedFile,
  startStaticServer,
  validateFrames,
} from '../scripts/lib/render.mjs';
import {
  appendRenderRecord,
  buildRenderRecord,
  normalizeChromeVersion,
  sceneSourceSha256,
} from '../scripts/lib/render-record.mjs';
import { sha256File } from '../scripts/lib/film.mjs';
import { readOrders } from '../scripts/lib/orders.mjs';
import { FIXTURES_DIR, SKILL_ROOT, createTempEnv, runVs } from './fixtures/helpers.mjs';

const RENDER_FILM = join(FIXTURES_DIR, 'render', 'film');

// ---------- 环境探测（决定浏览器用例是否跳过） ----------

const HAS_DEPS =
  existsSync(join(SKILL_ROOT, 'node_modules', 'three', 'package.json')) &&
  existsSync(join(SKILL_ROOT, 'node_modules', 'puppeteer-core', 'package.json'));
const CHROME_PATH = (process.env.VIDEO_STUDIO_CHROME || '').trim() || DEFAULT_CHROME_PATH;
const HAS_CHROME = existsSync(CHROME_PATH);
const toolOk = (bin) => {
  const res = spawnSync(bin, ['-version'], { encoding: 'utf8' });
  return !res.error && res.status === 0;
};
const HAS_FFMPEG =
  toolOk((process.env.VIDEO_STUDIO_FFMPEG || '').trim() || 'ffmpeg') &&
  toolOk((process.env.VIDEO_STUDIO_FFPROBE || '').trim() || 'ffprobe');

const BROWSER_SKIP = !HAS_DEPS
  ? '跳过：技能目录缺 node_modules（在 skills/video-studio 运行 npm ci 后再跑）'
  : !HAS_CHROME
    ? `跳过：找不到 Chrome（${CHROME_PATH}，可用 VIDEO_STUDIO_CHROME 指定）`
    : false;
const ENCODE_SKIP = BROWSER_SKIP || (!HAS_FFMPEG ? '跳过：找不到 ffmpeg / ffprobe' : false);

function copyRenderFilm(tmp) {
  const filmDir = join(tmp.root, 'film');
  cpSync(RENDER_FILM, filmDir, { recursive: true });
  return filmDir;
}

function parseJsonOut(res) {
  try {
    return JSON.parse(res.stdout);
  } catch (error) {
    throw new Error(`输出不是 JSON（exit=${res.status}）：${res.stdout}\n${res.stderr}\n${error.message}`);
  }
}

// ---------- 测试用 PNG 编码 ----------

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

// 生成 RGB PNG；每行轮流用 5 种过滤类型，顺带检验解码器的反过滤。
function encodeRgbPng(width, height, pixel) {
  const stride = width * 3;
  const rows = [];
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y += 1) {
    const line = Buffer.alloc(stride);
    for (let x = 0; x < width; x += 1) {
      const [r, g, b] = pixel(x, y);
      line[x * 3] = r;
      line[x * 3 + 1] = g;
      line[x * 3 + 2] = b;
    }
    const filter = y % 5;
    const out = Buffer.alloc(stride + 1);
    out[0] = filter;
    for (let i = 0; i < stride; i += 1) {
      const a = i >= 3 ? line[i - 3] : 0;
      const bb = prev[i];
      const c = i >= 3 ? prev[i - 3] : 0;
      let pred = 0;
      if (filter === 1) pred = a;
      else if (filter === 2) pred = bb;
      else if (filter === 3) pred = (a + bb) >> 1;
      else if (filter === 4) {
        const p = a + bb - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - bb);
        const pc = Math.abs(p - c);
        pred = pa <= pb && pa <= pc ? a : pb <= pc ? bb : c;
      }
      out[i + 1] = (line[i] - pred) & 0xff;
    }
    rows.push(out);
    prev = line;
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.concat(rows))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const gradient = (x, y) => [(x * 7) & 0xff, (y * 13) & 0xff, ((x + y) * 3) & 0xff];

// ---------- 接口引导脚本（bootstrap） ----------

function fakeGlobal() {
  let perfNow = 1000;
  return {
    performance: { now: () => (perfNow += 16) },
    Date,
    Math: { random: () => 0.5 },
  };
}

test('SC2 引导脚本：画帧时读 Date.now、performance.now、new Date()、Date() 都被记下', async () => {
  const g = fakeGlobal();
  const vs = installVsBootstrap({ width: 4, height: 2, fps: 10, frames: 3, shot: 'X' }, g);
  assert.equal(g.__vs, vs);
  assert.equal(vs.ready, false);
  assert.deepEqual([vs.width, vs.height, vs.fps, vs.frames, vs.shot], [4, 2, 10, 3, 'X']);

  vs.frame = () => {
    g.Date.now();
    g.performance.now();
    new g.Date(); // eslint-disable-line no-new
    g.Date();
  };
  const res = await vs._runFrame(2);
  assert.deepEqual(
    res.clockReads.map((r) => r.api),
    ['Date.now', 'performance.now', 'new Date()', 'Date()'],
  );
  assert.ok(res.clockReads.every((r) => r.frame === 2));
  assert.deepEqual([...CLOCK_APIS].sort(), ['Date()', 'Date.now', 'new Date()', 'performance.now'].sort());
});

test('SC2 引导脚本：只按帧号算时间的场景不报；画帧以外读时钟不算；固定日期不算', async () => {
  const g = fakeGlobal();
  const vs = installVsBootstrap({ fps: 24 }, g);
  g.Date.now(); // 准备阶段读时钟不算
  g.performance.now();
  vs.frame = async (i) => {
    const t = i / vs.fps;
    const fixed = new g.Date(0);
    assert.ok(fixed instanceof g.Date);
    assert.equal(fixed.getTime(), 0);
    assert.equal(typeof g.Date.UTC(2020, 0, 1), 'number');
    await Promise.resolve(t);
  };
  for (const i of [0, 1, 2]) {
    const res = await vs._runFrame(i);
    assert.deepEqual(res.clockReads, []);
  }
  g.Date.now(); // 画帧以后读也不算
  vs.frame = () => {};
  assert.deepEqual((await vs._runFrame(3)).clockReads, []);
});

test('引导脚本：Math.random 换成固定种子，两次装出来的序列一样', () => {
  const a = fakeGlobal();
  const b = fakeGlobal();
  installVsBootstrap({ seed: 7 }, a);
  installVsBootstrap({ seed: 7 }, b);
  const sa = Array.from({ length: 5 }, () => a.Math.random());
  const sb = Array.from({ length: 5 }, () => b.Math.random());
  assert.deepEqual(sa, sb);
  assert.ok(sa.every((v) => v >= 0 && v < 1));
  assert.notEqual(new Set(sa).size, 1);
});

test('引导脚本：frame 没设成函数时画帧报错', async () => {
  const g = fakeGlobal();
  const vs = installVsBootstrap({}, g);
  await assert.rejects(() => vs._runFrame(0), /window\.__vs\.frame 不是函数/);
});

// ---------- 参数、启动参数、临时目录 ----------

test('SC5 Chrome 用户目录、临时目录、截图都在片子 tmp/ 下，启动参数不碰 /tmp', () => {
  const filmDir = resolve('/srv/films/demo');
  const paths = renderTmpPaths(filmDir, 'S07');
  const filmTmp = join(filmDir, 'tmp');
  for (const [key, p] of Object.entries(paths)) {
    if (key === 'runId') continue;
    assert.ok(p.startsWith(filmTmp + '/'), `${p} 不在 ${filmTmp} 下`);
  }
  const opts = buildLaunchOptions({
    chromePath: DEFAULT_CHROME_PATH,
    paths,
    width: 640,
    height: 360,
    env: { PATH: '/usr/bin', TMPDIR: '/tmp/' },
  });
  assert.equal(opts.userDataDir, paths.chromeProfile);
  assert.equal(opts.headless, true);
  for (const key of ['TMPDIR', 'TMP', 'TEMP']) {
    assert.equal(opts.env[key], paths.chromeTmp, `${key} 应指向片子 tmp/`);
  }
  for (const arg of opts.args) {
    assert.ok(!/(^|[=\s])\/tmp(\/|$)/.test(arg), `启动参数带了 /tmp：${arg}`);
    const value = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : '';
    if (value.startsWith('/')) assert.ok(value.startsWith(filmTmp + '/'), `启动参数路径不在片子 tmp/：${arg}`);
  }
  assert.ok(opts.args.includes('--window-size=640,360'));
  assert.ok(opts.args.some((a) => a.startsWith('--crash-dumps-dir=')));
  assert.ok(opts.args.some((a) => a.startsWith('--disk-cache-dir=')));
});

test('同一镜头每次渲染用各自的 Chrome 用户目录和临时目录，并发时互不删除、互不误杀', () => {
  const a = renderTmpPaths('/srv/films/demo', 'S07');
  const b = renderTmpPaths('/srv/films/demo', 'S07');
  assert.notEqual(a.runId, b.runId);
  assert.notEqual(a.chromeProfile, b.chromeProfile);
  assert.notEqual(a.chromeTmp, b.chromeTmp);
  assert.ok(!a.chromeProfile.startsWith(b.chromeProfile) && !b.chromeProfile.startsWith(a.chromeProfile), '一个目录名不能是另一个的前缀');
  assert.equal(a.frames, b.frames);
});

test('ProRes 编码参数：从 0 号帧起、帧数固定、ProRes 422 HQ、去掉时间戳元数据', () => {
  const args = buildProResArgs({ framesDir: '/f/tmp/render/S1/frames', outPath: '/f/tmp/out.mov', fps: 24, frameCount: 120 });
  const at = (flag) => args[args.indexOf(flag) + 1];
  assert.equal(at('-framerate'), '24');
  assert.equal(at('-start_number'), '0');
  assert.equal(at('-frames:v'), '120');
  assert.equal(at('-c:v'), 'prores_ks');
  assert.equal(at('-profile:v'), '3');
  assert.equal(at('-map_metadata'), '-1');
  assert.equal(at('-i'), '/f/tmp/render/S1/frames/frame-%04d.png');
  assert.equal(args.at(-1), '/f/tmp/out.mov');
});

test('--frames 解析：去重排序，越界、非整数、空值都拒绝', () => {
  assert.equal(parseFramesArg(undefined, 10), null);
  assert.deepEqual(parseFramesArg('9,0,5,5', 10), [0, 5, 9]);
  for (const bad of ['', '1.5', '-1', '10', 'a', ',']) {
    assert.throws(() => parseFramesArg(bad, 10), (e) => e.ruleCode === 'BAD_FRAMES', `应拒绝 ${JSON.stringify(bad)}`);
  }
});

test('镜头计划：帧数 = 时长 × fps，尺寸取 film.json；非 C 镜头和找不到的镜头拒绝', () => {
  const plan = resolveRenderPlan(RENDER_FILM, 'R01');
  assert.equal(plan.frameCount, 10);
  assert.deepEqual([plan.width, plan.height, plan.fps, plan.version], [320, 180, 10, 1]);
  assert.equal(plan.preview, false);
  assert.deepEqual(plan.indices, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.deepEqual(resolveRenderPlan(RENDER_FILM, 'R01', { frames: '0,9' }).indices, [0, 9]);
  assert.throws(() => resolveRenderPlan(RENDER_FILM, 'A01'), (e) => e.ruleCode === 'NOT_CODE_SHOT' && e.exitCode === 3);
  assert.throws(() => resolveRenderPlan(RENDER_FILM, 'NOPE'), (e) => e.ruleCode === 'SHOT_NOT_FOUND');
});

// ---------- 场景语法检查 ----------

test('场景语法检查：严格模式下的 08 写法报 SCENE_SYNTAX，正常场景通过', () => {
  assert.deepEqual(checkSceneSyntax(join(RENDER_FILM, 'shots', 'R01', 'scene')), { ok: true });
  assert.throws(
    () => checkSceneSyntax(join(RENDER_FILM, 'shots', 'R05', 'scene')),
    (e) => e.ruleCode === 'SCENE_SYNTAX' && e.exitCode === 2 && /scene\.js/.test(e.message) && /strict mode/.test(e.message),
  );
});

test('render 命令：坏写法场景在开浏览器前就退出码 2、报 SCENE_SYNTAX（不需要依赖）', () => {
  const tmp = createTempEnv('vs-render-syntax-');
  try {
    const filmDir = copyRenderFilm(tmp);
    const res = runVs(['render', '--film', filmDir, '--shot', 'R05', '--json'], tmp.env);
    assert.equal(res.status, 2, res.stderr);
    assert.equal(parseJsonOut(res).code, 'SCENE_SYNTAX');
    assert.equal(existsSync(join(filmDir, 'orders.jsonl')), false);
    const resA = runVs(['render', '--film', filmDir, '--shot', 'A01'], tmp.env);
    assert.equal(resA.status, 3);
    assert.match(resA.stderr, /NOT_CODE_SHOT/);
  } finally {
    tmp.cleanup();
  }
});

// ---------- 本机静态服务 ----------

test('静态服务：只给 three 的 .js 和场景代码文件，挡住越界路径和图片', () => {
  const sceneDir = join(RENDER_FILM, 'shots', 'R01', 'scene');
  const threeDir = join(RENDER_FILM, 'shots', 'R01'); // 随便一个目录，只看路由判断
  const ctx = { sceneDir, threeDir };
  assert.deepEqual(resolveServedFile('/', ctx), { kind: 'index' });
  assert.equal(resolveServedFile('/scene/scene.js', ctx).path, join(sceneDir, 'scene.js'));
  assert.equal(resolveServedFile('/scene/dots.js?x=1', ctx).path, join(sceneDir, 'dots.js'));
  for (const bad of [
    '/scene/../../../film.json',
    '/scene/%2e%2e/%2e%2e/%2e%2e/film.json',
    '/scene/missing.js',
    '/scene/ref.png',
    '/three/scene/scene.js.png',
    '/film.json',
    '/etc/passwd',
    '/scene/%00.js',
  ]) {
    assert.equal(resolveServedFile(bad, ctx), null, bad);
  }
  const html = buildIndexHtml();
  assert.match(html, /"three":"\/three\/build\/three\.module\.js"/);
  assert.match(html, /"three\/addons\/":"\/three\/examples\/jsm\/"/);
  assert.match(html, /<script type="module" src="\/scene\/scene\.js"><\/script>/);
});

function httpGet(port, path) {
  return new Promise((resolveReq, rejectReq) => {
    const req = request({ host: '127.0.0.1', port, path, method: 'GET', agent: false }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d) => (body += d));
      res.on('end', () => resolveReq({ status: res.statusCode, body, type: res.headers['content-type'] }));
    });
    req.on('error', rejectReq);
    req.end();
  });
}

test('静态服务：只听 127.0.0.1，关掉后端口不再接受连接', async () => {
  const sceneDir = join(RENDER_FILM, 'shots', 'R01', 'scene');
  const srv = await startStaticServer({ sceneDir, threeDir: sceneDir });
  try {
    assert.equal(srv.host, '127.0.0.1');
    const index = await httpGet(srv.port, '/');
    assert.equal(index.status, 200);
    assert.match(index.type, /text\/html/);
    const js = await httpGet(srv.port, '/scene/scene.js');
    assert.equal(js.status, 200);
    assert.match(js.type, /javascript/);
    assert.equal(js.body, readFileSync(join(sceneDir, 'scene.js'), 'utf8'));
    assert.equal((await httpGet(srv.port, '/scene/../../../film.json')).status, 404);
  } finally {
    await srv.close();
  }
  await assert.rejects(() => httpGet(srv.port, '/'), /ECONNREFUSED/);
});

test('场景目录里的符号链接：静态服务不给越界文件，渲染前报 SCENE_SYMLINK，指纹拒绝计算', () => {
  const tmp = createTempEnv('vs-render-symlink-');
  try {
    const filmDir = copyRenderFilm(tmp);
    const sceneDir = join(filmDir, 'shots', 'R01', 'scene');
    symlinkSync('../../../film.json', join(sceneDir, 'leak.json'));
    symlinkSync('../../../film.json', join(sceneDir, 'bad.js'));
    const ctx = { sceneDir, threeDir: sceneDir };
    assert.equal(resolveServedFile('/scene/leak.json', ctx), null);
    assert.equal(resolveServedFile('/scene/bad.js', ctx), null);
    assert.notEqual(resolveServedFile('/scene/scene.js', ctx), null);
    assert.throws(
      () => assertNoSceneSymlinks(sceneDir),
      (e) => e.ruleCode === 'SCENE_SYMLINK' && e.exitCode === 2 && e.details.symlinks.sort().join(',') === 'bad.js,leak.json',
    );
    assert.throws(() => sceneSourceSha256(sceneDir), (e) => e.ruleCode === 'SCENE_SYMLINK');
    const res = runVs(['render', '--film', filmDir, '--shot', 'R01', '--json'], tmp.env);
    assert.equal(res.status, 2, res.stdout + res.stderr);
    assert.equal(parseJsonOut(res).code, 'SCENE_SYMLINK');
    assert.deepEqual(assertNoSceneSymlinks(join(filmDir, 'shots', 'R02', 'scene')), { ok: true });
  } finally {
    tmp.cleanup();
  }
});

// ---------- PNG 解码与帧校验 ----------

test('PNG 解码：5 种过滤类型都能还原，全黑判得出', () => {
  const info = decodePng(encodeRgbPng(17, 11, gradient));
  assert.deepEqual([info.width, info.height, info.channels], [17, 11, 3]);
  assert.equal(info.maxRgb, Math.max(...Array.from({ length: 17 * 11 }, (_, k) => Math.max(...gradient(k % 17, Math.floor(k / 17))))));
  assert.equal(decodePng(encodeRgbPng(8, 8, () => [0, 0, 0])).maxRgb, 0);
  const broken = encodeRgbPng(8, 8, gradient);
  broken[broken.length - 20] ^= 0xff; // 改坏图像数据所在块
  assert.throws(() => decodePng(broken), /校验和|截断|解压/);
  assert.throws(() => decodePng(Buffer.from('not a png')), /不是 PNG/);
  assert.throws(() => decodePng(encodeRgbPng(8, 8, gradient).subarray(0, 40)), /截断|IEND|缺少/);
});

test('帧校验：编号连续、能解码、尺寸对、不是全黑，逐项报错', () => {
  const tmp = createTempEnv('vs-render-frames-');
  try {
    const dir = join(tmp.root, 'frames');
    mkdirSync(dir, { recursive: true });
    for (const i of [0, 1, 2]) writeFileSync(join(dir, frameFileName(i)), encodeRgbPng(16, 9, gradient));
    const ok = validateFrames(dir, { indices: [0, 1, 2], width: 16, height: 9 });
    assert.equal(ok.ok, true, JSON.stringify(ok.problems));
    assert.equal(ok.frames.length, 3);
    assert.match(ok.frames[0].sha256, /^[0-9a-f]{64}$/);

    writeFileSync(join(dir, frameFileName(1)), encodeRgbPng(16, 9, () => [0, 0, 0]));
    writeFileSync(join(dir, frameFileName(2)), encodeRgbPng(15, 9, gradient));
    writeFileSync(join(dir, frameFileName(7)), encodeRgbPng(16, 9, gradient));
    writeFileSync(join(dir, frameFileName(4)), Buffer.from('broken'));
    const bad = validateFrames(dir, { indices: [0, 1, 2, 3, 4], width: 16, height: 9 });
    assert.equal(bad.ok, false);
    const byFrame = Object.fromEntries(bad.problems.map((p) => [p.frame, p.problem]));
    assert.deepEqual(byFrame, {
      'frame-0001.png': 'ALL_BLACK',
      'frame-0002.png': 'WRONG_SIZE',
      'frame-0003.png': 'MISSING_FRAME',
      'frame-0004.png': 'UNDECODABLE',
      'frame-0007.png': 'UNEXPECTED_FRAME',
    });
  } finally {
    tmp.cleanup();
  }
});

// ---------- 渲染记录与来路 ----------

test('SC4 渲染记录：来源 render、积分 0、带场景源码 sha256、Chrome 与 three 版本；audit 认得渲染产物', () => {
  const tmp = createTempEnv('vs-render-record-');
  try {
    const filmDir = copyRenderFilm(tmp);
    const mov = join(filmDir, 'shots', 'R01', 'v1', 'R01-render.mov');
    mkdirSync(join(filmDir, 'shots', 'R01', 'v1'), { recursive: true });
    writeFileSync(mov, Buffer.from('synthetic prores bytes'));

    // 登记前：渲染产物来路不明（场景源码目录 scene/ 不算产物）
    const before = runVs(['audit', '--film', filmDir, '--json'], tmp.env);
    assert.equal(before.status, 2);
    assert.deepEqual(parseJsonOut(before).untraced.map((u) => u.path), ['shots/R01/v1/R01-render.mov']);

    const scene = sceneSourceSha256(join(filmDir, 'shots', 'R01', 'scene'));
    assert.equal(scene.files, 2);
    const record = appendRenderRecord(filmDir, {
      shot: 'R01',
      version: 1,
      files: [mov],
      sceneSha256: scene.sha256,
      chromeVersion: normalizeChromeVersion('HeadlessChrome/159.0.8154.59'),
      threeVersion: '0.187.0',
      frameCount: 10,
      width: 320,
      height: 180,
      fps: 10,
    });
    const lines = readOrders(filmDir);
    assert.equal(lines.length, 1);
    assert.deepEqual(lines[0], record);
    assert.equal(record.type, 'render');
    assert.equal(record.source, 'render');
    assert.equal(record.step, 'render');
    assert.equal(record.credits, 0);
    assert.equal(record.scene_sha256, scene.sha256);
    assert.match(record.scene_sha256, /^[0-9a-f]{64}$/);
    assert.equal(record.chrome_version, '159.0.8154.59');
    assert.equal(record.three_version, '0.187.0');
    assert.deepEqual(record.files.map((f) => f.path), ['shots/R01/v1/R01-render.mov']);

    const after = runVs(['audit', '--film', filmDir], tmp.env);
    assert.equal(after.status, 0, after.stdout + after.stderr);
    assert.match(after.stdout, /AUDIT_OK traced=1 untraced=0/);
    const trace = runVs(['audit', '--film', filmDir, '--sha', mov], tmp.env);
    assert.equal(trace.status, 0);
    assert.equal(trace.stdout.trim(), 'render');

    // 改场景源码，指纹跟着变
    writeFileSync(join(filmDir, 'shots', 'R01', 'scene', 'dots.js'), '// changed\n', { flag: 'a' });
    assert.notEqual(sceneSourceSha256(join(filmDir, 'shots', 'R01', 'scene')).sha256, scene.sha256);
  } finally {
    tmp.cleanup();
  }
});

test('预览渲染记成 step render_preview，全片记成 render', () => {
  const tmp = createTempEnv('vs-render-record-step-');
  try {
    const filmDir = copyRenderFilm(tmp);
    const file = join(filmDir, 'shots', 'R01', 'scene', 'scene.js');
    const base = { shot: 'R01', files: [file], sceneSha256: 'a'.repeat(64), chromeVersion: '1', threeVersion: '0.187.0' };
    assert.equal(buildRenderRecord(filmDir, { ...base, preview: true }).step, 'render_preview');
    assert.equal(buildRenderRecord(filmDir, { ...base, preview: false }).step, 'render');
    assert.equal(buildRenderRecord(filmDir, { ...base, preview: true }).source, 'render');
  } finally {
    tmp.cleanup();
  }
});

test('渲染记录缺 Chrome 版本、three 版本或场景指纹时拒绝写入', () => {
  const tmp = createTempEnv('vs-render-record-bad-');
  try {
    const filmDir = copyRenderFilm(tmp);
    const file = join(filmDir, 'shots', 'R01', 'scene', 'scene.js');
    const base = { shot: 'R01', files: [file], sceneSha256: 'a'.repeat(64), chromeVersion: '1', threeVersion: '0.187.0' };
    for (const key of ['sceneSha256', 'chromeVersion', 'threeVersion']) {
      assert.throws(
        () => appendRenderRecord(filmDir, { ...base, [key]: '' }),
        (e) => e.ruleCode === 'INCOMPLETE_RENDER_RECORD',
      );
    }
    assert.equal(existsSync(join(filmDir, 'orders.jsonl')), false);
  } finally {
    tmp.cleanup();
  }
});

// ---------- 真浏览器用例 ----------

test('SC1 10 帧夹具渲两遍逐帧 sha256 相同，ProRes 中间片解码出 10 帧且尺寸对，audit 通过', { skip: ENCODE_SKIP }, () => {
  const tmp = createTempEnv('vs-render-sc1-');
  try {
    const filmDir = copyRenderFilm(tmp);
    const runs = [];
    for (let pass = 0; pass < 2; pass += 1) {
      const res = runVs(['render', '--film', filmDir, '--shot', 'R01', '--json'], tmp.env);
      assert.equal(res.status, 0, res.stdout + res.stderr);
      const out = parseJsonOut(res);
      assert.equal(out.frames.length, 10);
      assert.deepEqual(out.frames.map((f) => f.index), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
      assert.deepEqual(out.probe, { codec: 'prores', width: 320, height: 180, frames: 10 });
      assert.deepEqual(out.outputs, ['shots/R01/v1/R01-render.mov']);
      assert.equal(out.record.source, 'render');
      assert.equal(out.record.credits, 0);
      assert.match(out.chrome_version, /^\d+\.\d+/);
      assert.equal(out.three_version, '0.187.0');
      assert.deepEqual(findProcessesUsing(out.user_data_dir), []);
      for (const f of out.frames) {
        const info = decodePng(readFileSync(join(filmDir, f.path)));
        assert.deepEqual([info.width, info.height], [320, 180]);
      }
      runs.push(out.frames.map((f) => f.sha256));
    }
    assert.deepEqual(runs[0], runs[1], '两遍逐帧 sha256 应相同');
    assert.equal(new Set(runs[0]).size, 10, '方块在转，10 帧应各不相同');
    const orders = readOrders(filmDir).filter((r) => r.source === 'render');
    assert.equal(orders.length, 2);
    const audit = runVs(['audit', '--film', filmDir], tmp.env);
    assert.equal(audit.status, 0, audit.stdout);
  } finally {
    tmp.cleanup();
  }
});

test('--frames 只出预览帧：PNG 放到 shots/<镜>/v1/preview/，不编中间片，记一行 preview 渲染', { skip: BROWSER_SKIP }, () => {
  const tmp = createTempEnv('vs-render-preview-');
  try {
    const filmDir = copyRenderFilm(tmp);
    const res = runVs(['render', '--film', filmDir, '--shot', 'R01', '--frames', '0,5,9', '--json'], tmp.env);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const out = parseJsonOut(res);
    assert.equal(out.preview, true);
    assert.deepEqual(out.outputs, ['shots/R01/v1/preview/frame-0000.png', 'shots/R01/v1/preview/frame-0005.png', 'shots/R01/v1/preview/frame-0009.png']);
    assert.equal(out.probe, null);
    assert.equal(existsSync(join(filmDir, 'shots', 'R01', 'v1', 'R01-render.mov')), false);
    const rec = readOrders(filmDir);
    assert.equal(rec.length, 1);
    assert.equal(rec[0].preview, true);
    assert.equal(rec[0].step, 'render_preview');
    assert.deepEqual(rec[0].frames, [0, 5, 9]);
    assert.equal(runVs(['audit', '--film', filmDir], tmp.env).status, 0);
    // 只出了预览，status 不能把这个镜头当成已出片待验
    const status = runVs(['status', '--film', filmDir, '--json'], tmp.env);
    assert.equal(status.status, 0, status.stderr);
    const r01 = parseJsonOut(status).shots.find((x) => x.id === 'R01');
    assert.notEqual(r01.stage, 'pending_qc');
  } finally {
    tmp.cleanup();
  }
});

for (const [shot, api] of [['R02', 'Date.now'], ['R04', 'performance.now']]) {
  test(`SC2 场景在 frame(i) 里读 ${api}：退出码 2、报 CLOCK_USED，浏览器和服务都关掉`, { skip: BROWSER_SKIP }, async () => {
    const tmp = createTempEnv('vs-render-clock-');
    try {
      const filmDir = copyRenderFilm(tmp);
      const res = runVs(['render', '--film', filmDir, '--shot', shot, '--json'], tmp.env);
      assert.equal(res.status, 2, res.stdout + res.stderr);
      const out = parseJsonOut(res);
      assert.equal(out.code, 'CLOCK_USED');
      assert.deepEqual(out.apis, [api]);
      assert.equal(out.frame, 0);
      assert.deepEqual(findProcessesUsing(out.user_data_dir), []);
      await assert.rejects(() => httpGet(out.port, '/'), /ECONNREFUSED/);
      assert.equal(existsSync(join(filmDir, 'orders.jsonl')), false, '失败的渲染不记来路');
    } finally {
      tmp.cleanup();
    }
  });
}

test('SC3 场景不给 ready：超时退出码 2、报 READY_TIMEOUT，本次 Chrome 进程和服务端口都已关闭', { skip: BROWSER_SKIP }, async () => {
  const tmp = createTempEnv('vs-render-ready-');
  try {
    const filmDir = copyRenderFilm(tmp);
    // 默认等 30 秒（READY_TIMEOUT_MS）；测试缩短到 2 秒，30 秒的真实时长在 M4 PRO 上另行实测
    assert.equal(READY_TIMEOUT_MS, 30000);
    const env = { ...tmp.env, VIDEO_STUDIO_READY_TIMEOUT_MS: '2000' };
    const started = Date.now();
    const res = runVs(['render', '--film', filmDir, '--shot', 'R03', '--json'], env);
    const elapsed = Date.now() - started;
    assert.equal(res.status, 2, res.stdout + res.stderr);
    const out = parseJsonOut(res);
    assert.equal(out.code, 'READY_TIMEOUT');
    assert.equal(out.timeout_ms, 2000);
    assert.ok(elapsed >= 2000, `应至少等满超时，实际 ${elapsed}ms`);
    assert.ok(out.user_data_dir.startsWith(join(filmDir, 'tmp') + '/'));
    assert.deepEqual(findProcessesUsing(out.user_data_dir), []);
    const pgrep = spawnSync('pgrep', ['-f', out.user_data_dir], { encoding: 'utf8' });
    assert.equal(pgrep.status, 1, `pgrep 还能查到本次 Chrome：${pgrep.stdout}`);
    await assert.rejects(() => httpGet(out.port, '/'), /ECONNREFUSED/);
    assert.equal(existsSync(out.user_data_dir), false, '本次 Chrome 用户目录应已清掉');
  } finally {
    tmp.cleanup();
  }
});

test('SC3 场景加载后主线程卡死：仍在超时内退出码 2、报 READY_TIMEOUT，Chrome 和端口都关掉', { skip: BROWSER_SKIP }, async () => {
  const tmp = createTempEnv('vs-render-hang-');
  try {
    const filmDir = copyRenderFilm(tmp);
    const env = { ...tmp.env, VIDEO_STUDIO_READY_TIMEOUT_MS: '2000' };
    const started = Date.now();
    const res = runVs(['render', '--film', filmDir, '--shot', 'R06', '--json'], env);
    const elapsed = Date.now() - started;
    assert.equal(res.status, 2, res.stdout + res.stderr);
    const out = parseJsonOut(res);
    assert.equal(out.code, 'READY_TIMEOUT');
    assert.ok(elapsed < 2000 + 15000, `卡死场景应在超时后很快退出，实际 ${elapsed}ms`);
    assert.deepEqual(findProcessesUsing(out.user_data_dir), []);
    await assert.rejects(() => httpGet(out.port, '/'), /ECONNREFUSED/);
  } finally {
    tmp.cleanup();
  }
});

test('SC4 同版渲染遇到不同指纹退出码 2，保留原件，相同内容可复用', t => {
  const tmp = createTempEnv('vs-render-publish-');
  t.after(tmp.cleanup);
  const dest = join(tmp.root, 'R01-render.mov');
  const staged = join(tmp.root, 'new.mov');
  writeFileSync(staged, 'original');
  publishRenderFile(staged, dest);
  const before = sha256File(dest);
  writeFileSync(staged, 'changed');
  assert.throws(() => publishRenderFile(staged, dest),
    e => e.exitCode === 2 && e.ruleCode === 'RENDER_CONFLICT');
  assert.equal(sha256File(dest), before);
  writeFileSync(staged, 'original');
  publishRenderFile(staged, dest);
  assert.equal(sha256File(dest), before);
});
