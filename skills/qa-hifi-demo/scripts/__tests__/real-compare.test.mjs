// real-compare.test.mjs — 真机截图和确认稿三层比对（PraiseZhu/ai-workspace#247）。
//
// 夹具 fixtures/real-compare/：确认稿帧 48x40；真机整屏 64x40，左边 16px 是红色「侧栏」
// （代表 Cindy 侧栏、任务标题、账号这些不能外发的画面），裁剪区域是右边 48x40 的插件区。
// 结构 JSON 里故意放了侧栏部件和带隐私文字的字段，用来证明它们不会进对照页和结果文件。

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  decodePng,
  encodePng,
  runRealCompare,
  similarityBand,
  TOOL,
} from '../real-compare.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const FIX = join(HERE, 'fixtures', 'real-compare');
const CLI = resolve(HERE, '..', 'real-compare.mjs');
const SIDEBAR = [200, 30, 30];
const PRIVATE_STRINGS = ['private-account@example.invalid', 'PRIVATE TASK TITLE', 'sidebar-account', 'task-title', '侧栏里同名'];

function tmp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'real-compare-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runCli(args) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
}

function listFiles(dir) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...listFiles(p));
    else out.push(p);
  }
  return out;
}

function hasColor(img, [r, g, b]) {
  for (let i = 0; i < img.data.length; i += 4) {
    if (img.data[i] === r && img.data[i + 1] === g && img.data[i + 2] === b) return true;
  }
  return false;
}

/** 复制夹具到临时目录，按需改清单（SC4 用）。 */
function fixtureCopy(t, mutate) {
  const dir = tmp(t);
  const fix = join(dir, 'fix');
  cpSync(FIX, fix, { recursive: true });
  const manifestPath = join(fix, 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  mutate?.(manifest);
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  return { manifestPath, out: join(dir, 'out') };
}

// ── SC1：三层比对主函数 ──

test('SC1 三个状态：全过 / 少部件判不过并写出名字 / 偏 5px 判不过并写出偏差', (t) => {
  const out = tmp(t);
  const r = runRealCompare({ manifestPath: join(FIX, 'manifest.json'), outDir: out });
  assert.equal(r.code, 1, '有判不过的状态，退出码 1');
  const result = JSON.parse(readFileSync(join(out, 'real', 'result.json'), 'utf8'));
  assert.equal(result.tool, TOOL);
  assert.deepEqual(result.summary, { total: 3, pass: 1, fail: 2, review: 0 });
  assert.equal(result.ok, false);
  const byKey = Object.fromEntries(result.states.map((s) => [s.key, s]));

  // ① 部件齐、位置偏 1px、相似度高 → 三层都过
  const good = byKey['all-good'];
  assert.equal(good.status, 'pass');
  assert.equal(good.layers.presence.status, 'pass');
  assert.deepEqual(good.layers.presence.missing, []);
  assert.equal(good.layers.position.status, 'pass');
  const tab = good.layers.position.items.find((i) => i.part === 'tab-canvas');
  assert.deepEqual({ dx: tab.dx, dy: tab.dy, offset: tab.offset, tolerance: tab.tolerance }, { dx: 1, dy: 0, offset: 1, tolerance: 2 });
  assert.equal(good.layers.similarity.status, 'pass');
  assert.ok(good.layers.similarity.score >= 0.9, `相似度 ${good.layers.similarity.score}`);

  // ② 少一个「应出现」部件 → 第 1 层判不过并写出部件名；侧栏里的同名部件不算数
  const missing = byKey['missing-filter'];
  assert.equal(missing.status, 'fail');
  assert.equal(missing.layers.presence.status, 'fail');
  assert.deepEqual(missing.layers.presence.missing, ['filter']);
  assert.equal(missing.layers.position.status, 'pass');

  // ③ 位置偏 5px、容差 2px → 第 2 层判不过并写出偏差值
  const shifted = byKey['tab-shifted'];
  assert.equal(shifted.status, 'fail');
  assert.equal(shifted.layers.presence.status, 'pass');
  assert.equal(shifted.layers.position.status, 'fail');
  const st = shifted.layers.position.items.find((i) => i.part === 'tab-canvas');
  assert.equal(st.status, 'fail');
  assert.equal(st.offset, 5);
  assert.equal(st.dx, 5);
  assert.equal(st.tolerance, 2);

  // 逐状态逐层都有结果和数值
  for (const s of result.states) {
    for (const layer of ['presence', 'position', 'similarity']) assert.ok(['pass', 'fail', 'review'].includes(s.layers[layer].status), `${s.key}.${layer}`);
    assert.equal(typeof s.layers.similarity.score, 'number');
    assert.equal(typeof s.layers.similarity.threshold, 'number');
  }
});

test('SC1 命令行：判不过时退出码 1，输出摘要', (t) => {
  const out = tmp(t);
  const r = runCli(['--manifest', join(FIX, 'manifest.json'), '--out', out]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).summary, { total: 3, pass: 1, fail: 2, review: 0 });
});

test('经软链路径调用命令行（如 ~/.claude/skills 下）也照常执行，不静默退出 0', (t) => {
  const dir = tmp(t);
  const link = join(dir, 'skill-link');
  symlinkSync(resolve(HERE, '..', '..'), link, 'dir');
  const out = join(dir, 'out');
  const r = spawnSync(process.execPath, [join(link, 'scripts', 'real-compare.mjs'), '--manifest', join(FIX, 'manifest.json'), '--out', out], { encoding: 'utf8' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.ok(existsSync(join(out, 'real', 'index.html')));
});

test('确认稿是 2 倍图时，位置按比例换算到确认稿坐标、相似度先缩放再比', (t) => {
  const dir = tmp(t);
  const mock = decodePng(readFileSync(join(FIX, 'mock.png')));
  // 把 48x40 的确认稿放大成 96x80（最近邻），模拟 2 倍清晰度的确认稿
  const big = { width: 96, height: 80, data: Buffer.alloc(96 * 80 * 4) };
  for (let y = 0; y < 80; y++) for (let x = 0; x < 96; x++) mock.data.copy(big.data, (y * 96 + x) * 4, ((y >> 1) * 48 + (x >> 1)) * 4, ((y >> 1) * 48 + (x >> 1)) * 4 + 4);
  writeFileSync(join(dir, 'mock2x.png'), encodePng(big));
  cpSync(join(FIX, 'real-ok.png'), join(dir, 'real.png'));
  cpSync(join(FIX, 'structure-ok.json'), join(dir, 'structure.json'));
  writeFileSync(join(dir, 'm.json'), JSON.stringify({
    states: [{
      key: 'dpr2', mock: 'mock2x.png', real: 'real.png', structure: 'structure.json',
      crop: { x: 16, y: 0, width: 48, height: 40 }, expect: ['tab-canvas'],
      positions: [{ part: 'tab-canvas', x: 20, y: 14, tolerance: 4 }],
    }],
  }));
  const r = runRealCompare({ manifestPath: join(dir, 'm.json'), outDir: join(dir, 'out') });
  assert.equal(r.code, 0, JSON.stringify(r.problems));
  const s = r.result.states[0];
  assert.deepEqual(s.scale, { x: 2, y: 2 });
  assert.deepEqual(s.layers.position.items[0].actual, { x: 22, y: 14 }, '真机偏 1px，换到 2 倍确认稿上是 2px');
  assert.equal(s.layers.position.items[0].offset, 2);
  assert.equal(s.layers.similarity.status, 'pass');
});

// ── SC2：相似度分档 ──

test('SC2 相似度分档：不低于阈值算过，低于阈值是「请人看」而不是判不过', () => {
  assert.equal(similarityBand(0.95, 0.9), 'pass');
  assert.equal(similarityBand(0.9, 0.9), 'pass');
  assert.equal(similarityBand(0.89, 0.9), 'review');
  assert.equal(similarityBand(0, 0.9), 'review');
});

test('SC2 部件和位置都对、画面差很多 → 标「请人看」、不判不过，对照页该行高亮', (t) => {
  const out = tmp(t);
  const r = runRealCompare({ manifestPath: join(FIX, 'manifest-review.json'), outDir: out });
  assert.equal(r.code, 0, '请人看不算判不过');
  const result = JSON.parse(readFileSync(join(out, 'real', 'result.json'), 'utf8'));
  assert.deepEqual(result.summary, { total: 2, pass: 1, fail: 0, review: 1 });
  const dark = result.states.find((s) => s.key === 'dark-theme');
  assert.equal(dark.status, 'review');
  assert.equal(dark.layers.similarity.status, 'review');
  assert.ok(dark.layers.similarity.score < dark.layers.similarity.threshold);
  assert.equal(dark.layers.presence.status, 'pass');
  assert.equal(dark.layers.position.status, 'pass');
  const html = readFileSync(join(out, 'real', 'index.html'), 'utf8');
  assert.match(html, /<section class="state st-review" data-state="dark-theme" data-status="review">/);
  assert.match(html, /<section class="state st-pass" data-state="all-good" data-status="pass">/);
  assert.match(html, /\.state\.st-review \{[^}]*border:2px solid var\(--warn\)/, '请人看的行有高亮样式');
});

// ── SC3：对照页只用裁剪后的区域图 ──

test('SC3 对照页每个状态并排两张图加三层结果；real/ 里只有裁剪后的图，不含侧栏和隐私文字', (t) => {
  const out = tmp(t);
  runRealCompare({ manifestPath: join(FIX, 'manifest.json'), outDir: out });
  const realDir = join(out, 'real');
  const html = readFileSync(join(realDir, 'index.html'), 'utf8');
  const sections = html.split('<section ').slice(1);
  assert.equal(sections.length, 3);
  for (const sec of sections) {
    const imgs = [...sec.matchAll(/<img src="([^"]+)"/g)].map((m) => m[1]);
    assert.equal(imgs.length, 2, '每个状态两张图');
    assert.match(imgs[0], /^img\/[\w-]+\.mock\.png$/);
    assert.match(imgs[1], /^img\/[\w-]+\.real\.png$/);
    assert.match(sec, /<figcaption>确认稿<\/figcaption>[\s\S]*<figcaption>真机/);
    for (const name of ['① 部件有无', '② 位置偏差', '③ 相似度']) assert.ok(sec.includes(name), name);
  }
  // 页面只引用 real/ 里的相对路径，没有外链
  assert.doesNotMatch(html, /(src|href)="(https?:|\/\/|\/|\.\.)/);

  // real/ 里只有 index.html、result.json 和 img/ 下的图；真机图尺寸等于裁剪区域、不含侧栏颜色
  const files = listFiles(realDir).map((f) => relative(realDir, f).split('\\').join('/')).sort();
  const keys = ['all-good', 'missing-filter', 'tab-shifted'];
  assert.deepEqual(files, ['index.html', 'result.json', ...keys.flatMap((k) => [`img/${k}.mock.png`, `img/${k}.real.png`])].sort());
  for (const k of keys) {
    const img = decodePng(readFileSync(join(realDir, 'img', `${k}.real.png`)));
    assert.deepEqual([img.width, img.height], [48, 40], `${k} 真机图就是裁剪区域大小`);
    assert.equal(hasColor(img, SIDEBAR), false, `${k} 真机图里不能有侧栏画面`);
  }
  // 结构 JSON 里的侧栏部件名和隐私文字不进页面、不进结果文件；也不写输入文件路径
  const resultText = readFileSync(join(realDir, 'result.json'), 'utf8');
  for (const s of PRIVATE_STRINGS) {
    assert.ok(!html.includes(s), `页面不能出现「${s}」`);
    assert.ok(!resultText.includes(s), `结果文件不能出现「${s}」`);
  }
  for (const s of ['real-ok.png', 'structure-ok.json', FIX]) assert.ok(!resultText.includes(s), `结果文件不写输入路径 ${s}`);
});

test('SC3 浏览器打开对照页：图都加载出来、真机图是裁剪尺寸、请人看的行高亮、不请求 real/ 以外的东西', async (t) => {
  const { launchChromium } = await import('../lib/resolve-playwright.mjs');
  let browser;
  try {
    ({ browser } = await launchChromium(HERE, { headless: true }));
  } catch (err) {
    t.skip(`本机没有可用的 Playwright/Chromium：${String(err.message).slice(0, 120)}`);
    return;
  }
  const { createSafeStaticServer } = await import('../lib/safe-server.mjs');
  const out = tmp(t);
  runRealCompare({ manifestPath: join(FIX, 'manifest-review.json'), outDir: out });
  const server = createSafeStaticServer(join(out, 'real'));
  try {
    const base = await server.listen();
    const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
    const requests = [];
    page.on('request', (req) => requests.push(req.url()));
    await page.goto(base + 'index.html', { waitUntil: 'load' });
    const rows = await page.$$eval('section.state', (secs) => secs.map((s) => ({
      key: s.dataset.state,
      status: s.dataset.status,
      border: getComputedStyle(s).borderTopWidth,
      imgs: [...s.querySelectorAll('img')].map((i) => ({ src: i.getAttribute('src'), w: i.naturalWidth, h: i.naturalHeight, complete: i.complete })),
      layers: s.querySelectorAll('table.layers tr').length,
      left: s.querySelectorAll('img')[0].getBoundingClientRect().left,
      right: s.querySelectorAll('img')[1].getBoundingClientRect().left,
    })));
    assert.equal(rows.length, 2);
    for (const r of rows) {
      assert.equal(r.imgs.length, 2);
      for (const i of r.imgs) assert.ok(i.complete && i.w > 0, `${r.key} 图 ${i.src} 没加载出来`);
      assert.deepEqual([r.imgs[1].w, r.imgs[1].h], [48, 40], `${r.key} 真机图是裁剪尺寸`);
      assert.equal(r.layers, 3, '三层结果各一行');
      assert.ok(r.right > r.left, '确认稿在左、真机在右并排');
    }
    const review = rows.find((r) => r.key === 'dark-theme');
    assert.equal(review.status, 'review');
    assert.equal(review.border, '2px', '请人看的行加粗边框高亮');
    assert.equal(rows.find((r) => r.key === 'all-good').border, '1px');
    for (const u of requests) assert.ok(u.startsWith(base), `请求了 real/ 以外的地址：${u}`);
    if (process.env.REAL_COMPARE_SCREENSHOT) await page.screenshot({ path: process.env.REAL_COMPARE_SCREENSHOT, fullPage: true });
  } finally {
    // 先关浏览器断开长连接，再关服务；反过来 server.close 会等浏览器的 keep-alive 连接而挂住
    await browser.close();
    await server.close();
  }
});

// ── SC4：清单校验 ──

function expectInputError(t, mutate, needle, prepare) {
  const { manifestPath, out } = fixtureCopy(t, mutate);
  prepare?.(manifestPath);
  const r = runCli(['--manifest', manifestPath, '--out', out]);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  const body = JSON.parse(r.stdout);
  assert.equal(body.ok, false);
  assert.ok(body.problems.some((p) => p.includes(needle)), `问题清单里要写明「${needle}」：${body.problems.join(' | ')}`);
  assert.equal(existsSync(join(out, 'real')), false, '出错时不生成页面');
  return body.problems;
}

test('SC4 缺裁剪区域 → 退出码 2，写明哪个状态缺 crop，不生成页面', (t) => {
  expectInputError(t, (m) => { delete m.states[1].crop; }, '状态「missing-filter」缺裁剪区域 crop');
});

test('SC4 图片不存在 → 退出码 2，写明哪张图', (t) => {
  expectInputError(t, (m) => { m.states[2].real = 'no-such-shot.png'; }, '状态「tab-shifted」的真机截图不存在：no-such-shot.png');
  expectInputError(t, (m) => { m.states[0].mock = 'no-such-mock.png'; }, '状态「all-good」的确认稿帧图不存在：no-such-mock.png');
});

test('SC4 状态重复 → 退出码 2，写明重复的状态名', (t) => {
  expectInputError(t, (m) => { m.states[2].key = 'all-good'; }, '状态重复：「all-good」');
});

test('清单其他错误同样退出码 2：裁剪区域超出截图、宽高比对不上、结构文件缺失、像素门槛越界', (t) => {
  expectInputError(t, (m) => { m.states[0].crop = { x: 32, y: 0, width: 48, height: 40 }; }, 'crop 超出真机截图');
  expectInputError(t, (m) => { m.states[0].crop = { x: 16, y: 0, width: 48, height: 20 }; }, '宽高比不一致');
  expectInputError(t, (m) => { delete m.states[0].structure; }, '界面结构没写路径');
  expectInputError(t, (m) => { m.states = []; }, 'states 必须是非空数组');
  expectInputError(t, (m) => { m.states[2].pixelThreshold = 5; }, '状态「tab-shifted」的 pixelThreshold 必须是 0 到 1 之间的数');
  expectInputError(t, (m) => { m.states[0].pixelThreshold = 'abc'; }, '状态「all-good」的 pixelThreshold 必须是 0 到 1 之间的数');
});

test('输出目录 real/ 已有别的东西时不覆盖；本工具上次的产物会整个换掉', (t) => {
  const out = tmp(t);
  mkdirSync(join(out, 'real'));
  writeFileSync(join(out, 'real', 'keep.txt'), 'x');
  const r = runRealCompare({ manifestPath: join(FIX, 'manifest.json'), outDir: out });
  assert.equal(r.code, 2);
  assert.ok(r.problems[0].includes('不是本工具生成的'));
  assert.ok(existsSync(join(out, 'real', 'keep.txt')));

  const out2 = tmp(t);
  runRealCompare({ manifestPath: join(FIX, 'manifest.json'), outDir: out2 });
  writeFileSync(join(out2, 'real', 'img', 'stale-full-screen.png'), 'x');
  runRealCompare({ manifestPath: join(FIX, 'manifest-review.json'), outDir: out2 });
  assert.equal(existsSync(join(out2, 'real', 'img', 'stale-full-screen.png')), false, '旧产物不残留');
});

test('输出位置不对时退出码 2、输出 problems、不写任何产物：real/ 是文件、断链软链、指向外部的软链，--out 是文件', (t) => {
  const manifest = join(FIX, 'manifest.json');
  const cli = (out) => {
    const r = runCli(['--manifest', manifest, '--out', out]);
    assert.equal(r.status, 2, r.stdout + r.stderr);
    const body = JSON.parse(r.stdout);
    assert.equal(body.ok, false);
    return body.problems.join(' | ');
  };

  const fileOut = tmp(t);
  writeFileSync(join(fileOut, 'real'), 'not a dir');
  assert.match(cli(fileOut), /real\/ 已存在但不是目录/);
  assert.equal(readFileSync(join(fileOut, 'real'), 'utf8'), 'not a dir');

  const brokenOut = tmp(t);
  const missingTarget = join(tmp(t), 'gone');
  symlinkSync(missingTarget, join(brokenOut, 'real'), 'dir');
  assert.match(cli(brokenOut), /real\/ 是软链/);
  assert.equal(existsSync(missingTarget), false, '不能顺着断链把目标建出来');

  const linkOut = tmp(t);
  const outside = tmp(t);
  symlinkSync(outside, join(linkOut, 'real'), 'dir');
  assert.match(cli(linkOut), /real\/ 是软链/);
  assert.deepEqual(readdirSync(outside), [], '不能写穿到 --out 外面');

  const parent = tmp(t);
  const outFile = join(parent, 'out-is-file');
  writeFileSync(outFile, 'x');
  assert.match(cli(outFile), /--out 不是目录/);
  assert.equal(readFileSync(outFile, 'utf8'), 'x');
});

test('PNG 读写往返一致', () => {
  const img = { width: 3, height: 2, data: Buffer.from([...Array(24).keys()].map((i) => (i * 37) & 0xff)) };
  const back = decodePng(encodePng(img));
  assert.deepEqual([back.width, back.height], [3, 2]);
  assert.ok(back.data.equals(img.data));
});
