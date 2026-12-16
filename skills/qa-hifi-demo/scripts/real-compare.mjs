#!/usr/bin/env node
// real-compare.mjs — 真机截图和确认稿三层比对，生成「确认稿 | 真机」对照页。
//
// 用法：node real-compare.mjs --manifest <清单.json> --out <PR 演示目录>
// 产物：<out>/real/index.html、<out>/real/result.json、<out>/real/img/<状态>.{mock,real}.png
// 退出码：0 没有判不过的状态（可能有「请人看」）；1 有状态判不过；2 清单或输入有错，不生成任何产物。
//
// 三层：
//   ① 部件有无：读真机截图时一并存下的界面结构 JSON，只认中心点落在裁剪区域内的部件；
//   ② 位置偏差：部件中心换算到确认稿坐标后和清单写的位置比，超出容差判不过；
//   ③ 相似度：裁剪区域和确认稿帧用 lib/png-compare.mjs 的 comparePngs 比，低于阈值标「请人看」，不判不过。
//
// 绝不能发生：超出裁剪区域的真机画面写进对照页或结果文件。所以本工具只把裁剪后的像素写盘，
// 结果里只出现清单点名的部件名，不抄界面结构 JSON 里的其他字段，也不写输入文件的路径。
// 格式说明见 ../references/real-compare.md。

import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { comparePngs } from './lib/png-compare.mjs';

export const TOOL = 'qa-hifi-demo/real-compare';
export const DEFAULT_SIMILARITY_THRESHOLD = 0.9;
export const DEFAULT_PIXEL_THRESHOLD = 0.1;
const KEY_RE = /^[A-Za-z0-9_-]{1,64}$/;
const ASPECT_TOLERANCE = 0.02;

// ─────────────────────────── PNG 读写（零依赖） ───────────────────────────
// CI 不给技能装 npm 依赖，pngjs 不一定在；这里只实现截图会用到的子集：非隔行、8/16 位，
// 灰度、灰度+透明、RGB、RGBA、调色板（1/2/4/8 位）。

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

export function decodePng(buffer) {
  if (buffer.length < 8 || !buffer.subarray(0, 8).equals(PNG_SIG)) throw new Error('不是 PNG 文件');
  let off = 8;
  let ihdr = null;
  let palette = null;
  let trns = null;
  const idat = [];
  while (off + 8 <= buffer.length) {
    const len = buffer.readUInt32BE(off);
    const type = buffer.toString('latin1', off + 4, off + 8);
    const data = buffer.subarray(off + 8, off + 8 + len);
    off += 12 + len;
    if (type === 'IHDR') {
      ihdr = {
        width: data.readUInt32BE(0),
        height: data.readUInt32BE(4),
        depth: data[8],
        colorType: data[9],
        interlace: data[12],
      };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  if (!ihdr) throw new Error('PNG 缺 IHDR');
  const { width, height, depth, colorType, interlace } = ihdr;
  if (interlace) throw new Error('不支持隔行 PNG');
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  if (!channels) throw new Error(`不支持的 PNG 颜色类型 ${colorType}`);
  if (colorType === 3 ? ![1, 2, 4, 8].includes(depth) : ![8, 16].includes(depth))
    throw new Error(`不支持的 PNG 位深 ${depth}（颜色类型 ${colorType}）`);
  if (colorType === 3 && !palette) throw new Error('调色板 PNG 缺 PLTE');
  const bitsPerPixel = channels * depth;
  const stride = Math.ceil((width * bitsPerPixel) / 8);
  const bpp = Math.max(1, bitsPerPixel >> 3);
  const raw = inflateSync(Buffer.concat(idat));
  if (raw.length < (stride + 1) * height) throw new Error('PNG 像素数据不完整');
  const lines = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const cur = lines.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? lines.subarray((y - 1) * stride, y * stride) : null;
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev ? prev[i] : 0;
      const c = prev && i >= bpp ? prev[i - bpp] : 0;
      let v = src[i];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) v += paeth(a, b, c);
      else if (filter !== 0) throw new Error(`PNG 行过滤类型非法 ${filter}`);
      cur[i] = v & 0xff;
    }
  }
  const data = Buffer.alloc(width * height * 4);
  const sample = (row, idx) => (depth === 16 ? row[idx * 2] : row[idx]); // 16 位取高字节
  for (let y = 0; y < height; y++) {
    const row = lines.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      if (colorType === 3) {
        const bit = x * depth;
        const idx = (row[bit >> 3] >> (8 - depth - (bit & 7))) & ((1 << depth) - 1);
        data[o] = palette[idx * 3] ?? 0;
        data[o + 1] = palette[idx * 3 + 1] ?? 0;
        data[o + 2] = palette[idx * 3 + 2] ?? 0;
        data[o + 3] = trns && idx < trns.length ? trns[idx] : 255;
      } else if (colorType === 0 || colorType === 4) {
        const g = sample(row, x * channels);
        data[o] = g; data[o + 1] = g; data[o + 2] = g;
        data[o + 3] = colorType === 4 ? sample(row, x * channels + 1) : 255;
      } else {
        data[o] = sample(row, x * channels);
        data[o + 1] = sample(row, x * channels + 1);
        data[o + 2] = sample(row, x * channels + 2);
        data[o + 3] = colorType === 6 ? sample(row, x * channels + 3) : 255;
      }
    }
  }
  return { width, height, data };
}

function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

/** RGBA 8 位、无过滤、deflate 压缩。 */
export function encodePng({ width, height, data }) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) data.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  return Buffer.concat([PNG_SIG, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

/** comparePngs 只用 `new PNG({width,height})` 建差异图；给它一个最小替身。 */
class MiniPng {
  constructor({ width, height }) {
    this.width = width;
    this.height = height;
    this.data = Buffer.alloc(width * height * 4);
  }
}

export function cropImage(img, { x, y, width, height }) {
  const data = Buffer.alloc(width * height * 4);
  for (let row = 0; row < height; row++) {
    const start = ((y + row) * img.width + x) * 4;
    img.data.copy(data, row * width * 4, start, start + width * 4);
  }
  return { width, height, data };
}

/** 双线性缩放到目标尺寸（真机截图和确认稿清晰度不同时用）。 */
export function resizeImage(img, width, height) {
  if (img.width === width && img.height === height) return img;
  const data = Buffer.alloc(width * height * 4);
  const sx = img.width / width;
  const sy = img.height / height;
  for (let y = 0; y < height; y++) {
    const fy = Math.min(img.height - 1, Math.max(0, (y + 0.5) * sy - 0.5));
    const y0 = Math.floor(fy);
    const y1 = Math.min(img.height - 1, y0 + 1);
    const wy = fy - y0;
    for (let x = 0; x < width; x++) {
      const fx = Math.min(img.width - 1, Math.max(0, (x + 0.5) * sx - 0.5));
      const x0 = Math.floor(fx);
      const x1 = Math.min(img.width - 1, x0 + 1);
      const wx = fx - x0;
      for (let c = 0; c < 4; c++) {
        const p = (yy, xx) => img.data[(yy * img.width + xx) * 4 + c];
        const top = p(y0, x0) * (1 - wx) + p(y0, x1) * wx;
        const bottom = p(y1, x0) * (1 - wx) + p(y1, x1) * wx;
        data[(y * width + x) * 4 + c] = Math.round(top * (1 - wy) + bottom * wy);
      }
    }
  }
  return { width, height, data };
}

// ─────────────────────────── 清单校验 ───────────────────────────

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isInt = (v) => Number.isInteger(v);

function checkRect(rect, label, problems) {
  if (!isObj(rect)) {
    problems.push(`${label} 缺失或不是对象（要写 {x, y, width, height}）`);
    return false;
  }
  for (const f of ['x', 'y', 'width', 'height']) {
    if (!isInt(rect[f])) {
      problems.push(`${label}.${f} 必须是整数像素`);
      return false;
    }
  }
  if (rect.x < 0 || rect.y < 0 || rect.width <= 0 || rect.height <= 0) {
    problems.push(`${label} 的 x/y 不能为负，width/height 必须大于 0`);
    return false;
  }
  return true;
}

function within(rect, img) {
  return rect.x + rect.width <= img.width && rect.y + rect.height <= img.height;
}

function loadImage(base, rel, label, problems) {
  if (typeof rel !== 'string' || !rel) {
    problems.push(`${label}没写路径`);
    return null;
  }
  const file = isAbsolute(rel) ? rel : resolve(base, rel);
  if (!existsSync(file) || !statSync(file).isFile()) {
    problems.push(`${label}不存在：${rel}`);
    return null;
  }
  try {
    return decodePng(readFileSync(file));
  } catch (err) {
    problems.push(`${label}读不了：${rel}（${err.message}）`);
    return null;
  }
}

function loadStructure(base, rel, label, problems) {
  if (typeof rel !== 'string' || !rel) {
    problems.push(`${label}没写路径（部件有无和位置两层要读它）`);
    return null;
  }
  const file = isAbsolute(rel) ? rel : resolve(base, rel);
  if (!existsSync(file)) {
    problems.push(`${label}不存在：${rel}`);
    return null;
  }
  let json;
  try {
    json = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    problems.push(`${label}不是合法 JSON：${rel}（${err.message}）`);
    return null;
  }
  if (!isObj(json) || !Array.isArray(json.parts)) {
    problems.push(`${label}要有 parts 数组：${rel}`);
    return null;
  }
  const parts = [];
  for (const [i, p] of json.parts.entries()) {
    if (!isObj(p) || typeof p.name !== 'string' || !['x', 'y', 'width', 'height'].every((f) => isNum(p[f]))) {
      problems.push(`${label}的 parts[${i}] 要有 name 和数值 x/y/width/height`);
      return null;
    }
    // 只留比对要用的字段：结构 JSON 里可能有界面文字、账号名，一律不往下传
    parts.push({ name: p.name, x: p.x, y: p.y, width: p.width, height: p.height });
  }
  return parts;
}

function checkNames(list, label, problems) {
  if (list === undefined) return [];
  if (!Array.isArray(list) || list.some((n) => typeof n !== 'string' || !n)) {
    problems.push(`${label}必须是部件名（非空字符串）数组`);
    return [];
  }
  return list;
}

/**
 * 读并校验清单。有任何问题就返回 problems（调用方退出码 2、不写产物）。
 * 返回的 states 已载入图片和结构，供 compareState 使用。
 */
export function loadManifest(manifestPath) {
  const problems = [];
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    return { problems: [`清单读不了：${err.message}`] };
  }
  if (!isObj(manifest)) return { problems: ['清单必须是 JSON 对象'] };
  const base = dirname(resolve(manifestPath));
  const defaults = {
    similarityThreshold: manifest.similarityThreshold ?? DEFAULT_SIMILARITY_THRESHOLD,
    pixelThreshold: manifest.pixelThreshold ?? DEFAULT_PIXEL_THRESHOLD,
  };
  for (const [f, v] of Object.entries(defaults)) {
    if (!isNum(v) || v < 0 || v > 1) problems.push(`清单 ${f} 必须是 0 到 1 之间的数`);
  }
  if (manifest.title !== undefined && typeof manifest.title !== 'string') problems.push('清单 title 必须是字符串');
  if (!Array.isArray(manifest.states) || manifest.states.length === 0) {
    problems.push('清单 states 必须是非空数组');
    return { problems };
  }
  const seen = new Set();
  const states = [];
  for (const [i, s] of manifest.states.entries()) {
    if (!isObj(s)) {
      problems.push(`states[${i}] 必须是对象`);
      continue;
    }
    const key = s.key;
    const tag = typeof key === 'string' && key ? `状态「${key}」` : `states[${i}]`;
    if (typeof key !== 'string' || !KEY_RE.test(key)) {
      problems.push(`${tag}的 key 只能用字母、数字、- 和 _（1-64 个字符）`);
      continue;
    }
    if (seen.has(key)) {
      problems.push(`状态重复：「${key}」出现了不止一次`);
      continue;
    }
    seen.add(key);
    if (s.label !== undefined && typeof s.label !== 'string') problems.push(`${tag}的 label 必须是字符串`);
    const before = problems.length;
    if (s.crop === undefined) problems.push(`${tag}缺裁剪区域 crop`);
    else checkRect(s.crop, `${tag}的 crop`, problems);
    if (s.mockCrop !== undefined) checkRect(s.mockCrop, `${tag}的 mockCrop`, problems);
    const mock = loadImage(base, s.mock, `${tag}的确认稿帧图`, problems);
    const real = loadImage(base, s.real, `${tag}的真机截图`, problems);
    const parts = loadStructure(base, s.structure, `${tag}的界面结构`, problems);
    const expect = checkNames(s.expect, `${tag}的 expect`, problems);
    const absent = checkNames(s.absent, `${tag}的 absent`, problems);
    const both = expect.filter((n) => absent.includes(n));
    if (both.length) problems.push(`${tag}的部件 ${both.join('、')} 同时写在 expect 和 absent 里`);
    const positions = s.positions ?? [];
    if (!Array.isArray(positions)) problems.push(`${tag}的 positions 必须是数组`);
    else {
      for (const [j, p] of positions.entries()) {
        if (!isObj(p) || typeof p.part !== 'string' || !p.part || !isNum(p.x) || !isNum(p.y) || !isNum(p.tolerance) || p.tolerance < 0)
          problems.push(`${tag}的 positions[${j}] 要写 part、x、y 和不小于 0 的 tolerance`);
      }
    }
    const structureScale = s.structureScale ?? manifest.structureScale ?? 1;
    if (!isNum(structureScale) || structureScale <= 0) problems.push(`${tag}的 structureScale 必须是正数`);
    const similarityThreshold = s.similarityThreshold ?? defaults.similarityThreshold;
    if (!isNum(similarityThreshold) || similarityThreshold < 0 || similarityThreshold > 1)
      problems.push(`${tag}的 similarityThreshold 必须是 0 到 1 之间的数`);
    const pixelThreshold = s.pixelThreshold ?? defaults.pixelThreshold;
    if (!isNum(pixelThreshold) || pixelThreshold < 0 || pixelThreshold > 1)
      problems.push(`${tag}的 pixelThreshold 必须是 0 到 1 之间的数`);
    const mask = s.mask ?? [];
    if (!Array.isArray(mask) || mask.some((m) => !Array.isArray(m) || m.length !== 4 || !m.every(isNum)))
      problems.push(`${tag}的 mask 必须是 [x, y, width, height] 数组的列表（确认稿坐标）`);
    if (problems.length > before) continue;
    if (!within(s.crop, real)) {
      problems.push(`${tag}的 crop 超出真机截图（截图 ${real.width}x${real.height}）`);
      continue;
    }
    const mockRect = s.mockCrop ?? { x: 0, y: 0, width: mock.width, height: mock.height };
    if (!within(mockRect, mock)) {
      problems.push(`${tag}的 mockCrop 超出确认稿帧图（帧图 ${mock.width}x${mock.height}）`);
      continue;
    }
    const aspectMock = mockRect.width / mockRect.height;
    const aspectCrop = s.crop.width / s.crop.height;
    if (Math.abs(aspectMock / aspectCrop - 1) > ASPECT_TOLERANCE) {
      problems.push(`${tag}的确认稿区域（${mockRect.width}x${mockRect.height}）和裁剪区域（${s.crop.width}x${s.crop.height}）宽高比不一致，裁的不是同一块`);
      continue;
    }
    states.push({
      key,
      label: s.label ?? key,
      crop: s.crop,
      mock: cropImage(mock, mockRect),
      realCrop: cropImage(real, s.crop),
      parts,
      structureScale,
      expect,
      absent,
      positions,
      similarityThreshold,
      pixelThreshold,
      mask,
    });
  }
  return { problems, manifest, states };
}

// ─────────────────────────── 三层比对 ───────────────────────────

/** 相似度分档：不低于阈值算过，低于阈值标「请人看」（不直接判不过）。 */
export function similarityBand(score, threshold) {
  return score >= threshold ? 'pass' : 'review';
}

const round = (v, d = 2) => Math.round(v * 10 ** d) / 10 ** d;

export function compareState(st) {
  const { crop, mock } = st;
  const scale = { x: mock.width / crop.width, y: mock.height / crop.height };
  // 结构坐标 × structureScale = 截图像素；只认中心点落在裁剪区域内的部件
  const inCrop = st.parts
    .map((p) => {
      const cx = (p.x + p.width / 2) * st.structureScale;
      const cy = (p.y + p.height / 2) * st.structureScale;
      return { name: p.name, cx, cy };
    })
    .filter((p) => p.cx >= crop.x && p.cx < crop.x + crop.width && p.cy >= crop.y && p.cy < crop.y + crop.height);
  const found = (name) => inCrop.find((p) => p.name === name);

  const missing = st.expect.filter((n) => !found(n));
  const unexpected = st.absent.filter((n) => found(n));
  const presence = {
    status: missing.length || unexpected.length ? 'fail' : 'pass',
    expect: st.expect,
    absent: st.absent,
    missing,
    unexpected,
  };

  const items = st.positions.map((p) => {
    const hit = found(p.part);
    if (!hit) return { part: p.part, expected: { x: p.x, y: p.y }, actual: null, dx: null, dy: null, offset: null, tolerance: p.tolerance, status: 'fail', reason: '部件不在裁剪区域内' };
    const actual = { x: round((hit.cx - crop.x) * scale.x), y: round((hit.cy - crop.y) * scale.y) };
    const dx = round(actual.x - p.x);
    const dy = round(actual.y - p.y);
    const offset = round(Math.max(Math.abs(dx), Math.abs(dy)));
    return { part: p.part, expected: { x: p.x, y: p.y }, actual, dx, dy, offset, tolerance: p.tolerance, status: offset > p.tolerance ? 'fail' : 'pass' };
  });
  const position = { status: items.some((i) => i.status === 'fail') ? 'fail' : 'pass', items };

  const realScaled = resizeImage(st.realCrop, mock.width, mock.height);
  const compared = comparePngs({
    PNG: MiniPng,
    pixelmatch: null,
    baseline: mock,
    actual: realScaled,
    masks: st.mask,
    threshold: st.pixelThreshold,
  });
  if (compared.status !== 'OK') return { error: `状态「${st.key}」相似度比对失败：${compared.detail}` };
  const score = compared.total ? 1 - compared.bad / compared.total : 0;
  const similarity = {
    status: similarityBand(score, st.similarityThreshold),
    score: round(score, 4),
    threshold: st.similarityThreshold,
    differentPixels: compared.bad,
    comparedPixels: compared.total,
    engine: 'comparePngs',
  };

  const status = presence.status === 'fail' || position.status === 'fail' ? 'fail' : similarity.status === 'review' ? 'review' : 'pass';
  return {
    key: st.key,
    label: st.label,
    status,
    crop: st.crop,
    scale: { x: round(scale.x, 4), y: round(scale.y, 4) },
    images: { mock: `img/${st.key}.mock.png`, real: `img/${st.key}.real.png` },
    layers: { presence, position, similarity },
  };
}

// ─────────────────────────── 对照页 ───────────────────────────

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const STATUS_TEXT = { pass: '通过', fail: '判不过', review: '请人看' };

function layerHtml(state) {
  const { presence, position, similarity } = state.layers;
  const pres = presence.status === 'pass'
    ? `应出现 ${presence.expect.length} 个都在${presence.absent.length ? `，不应出现 ${presence.absent.length} 个都没有` : ''}`
    : [presence.missing.length ? `缺：${presence.missing.map(esc).join('、')}` : '', presence.unexpected.length ? `不该有却有：${presence.unexpected.map(esc).join('、')}` : ''].filter(Boolean).join('；');
  const pos = position.items.length === 0
    ? '没写位置断言'
    : position.items.map((i) => (i.actual
      ? `${esc(i.part)} 偏差 ${i.offset}px（dx ${i.dx}，dy ${i.dy}；容差 ${i.tolerance}px）${i.status === 'fail' ? ' ✗' : ' ✓'}`
      : `${esc(i.part)} ${esc(i.reason)} ✗`)).join('<br>');
  const sim = `${(similarity.score * 100).toFixed(2)}%（阈值 ${(similarity.threshold * 100).toFixed(2)}%）`;
  const row = (name, layer, body) => `<tr class="lv-${layer.status}"><th>${name}</th><td><span class="tag tag-${layer.status}">${STATUS_TEXT[layer.status]}</span> ${body}</td></tr>`;
  return `<table class="layers">${row('① 部件有无', presence, pres)}${row('② 位置偏差', position, pos)}${row('③ 相似度', similarity, sim)}</table>`;
}

export function renderHtml(result) {
  const { summary } = result;
  const rows = result.states.map((s) => `
  <section class="state st-${s.status}" data-state="${esc(s.key)}" data-status="${s.status}">
    <h2>${esc(s.label)} <span class="tag tag-${s.status}">${STATUS_TEXT[s.status]}</span></h2>
    <div class="pair">
      <figure><figcaption>确认稿</figcaption><img src="${esc(s.images.mock)}" alt="确认稿：${esc(s.label)}"></figure>
      <figure><figcaption>真机（裁剪区域 ${s.crop.width}×${s.crop.height}）</figcaption><img src="${esc(s.images.real)}" alt="真机：${esc(s.label)}"></figure>
    </div>
    ${layerHtml(s)}
  </section>`).join('');
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(result.title)}</title>
<style>
  :root { --qa-bg:#f4f5f7; --qa-panel:#fff; --qa-ink:#1c1e21; --qa-sub:#6b7280; --qa-line:#e5e7eb; --qa-acc:#2563eb; --ok:#15803d; --bad:#b91c1c; --warn:#b45309; --warn-bg:#fff7e6; }
  @media (prefers-color-scheme: dark) { :root { --qa-bg:#111318; --qa-panel:#1b1e25; --qa-ink:#e8eaed; --qa-sub:#9aa0a6; --qa-line:#2c313a; --qa-acc:#5b8def; --ok:#4ade80; --bad:#f87171; --warn:#fbbf24; --warn-bg:#2a2414; } }
  body { margin:0; background:var(--qa-bg); color:var(--qa-ink); font:14px/1.5 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif; }
  header { padding:12px 16px; border-bottom:1px solid var(--qa-line); background:var(--qa-panel); }
  h1 { font-size:15px; font-weight:600; margin:0; }
  .qa-summary { margin:6px 0 0; color:var(--qa-sub); font-size:12px; }
  .qa-summary b { color:var(--qa-ink); }
  main { padding:16px; display:grid; gap:16px; max-width:1200px; margin:0 auto; }
  .state { background:var(--qa-panel); border:1px solid var(--qa-line); border-radius:12px; padding:12px 16px; }
  .state.st-review { background:var(--warn-bg); border:2px solid var(--warn); }
  .state.st-fail { border:2px solid var(--bad); }
  h2 { font-size:14px; margin:0 0 8px; }
  .pair { display:grid; grid-template-columns:1fr 1fr; gap:12px; }
  figure { margin:0; }
  figcaption { font-size:12px; color:var(--qa-sub); margin-bottom:4px; }
  .pair img { max-width:100%; border:1px solid var(--qa-line); border-radius:6px; image-rendering:auto; background:repeating-conic-gradient(#ddd 0% 25%, #fff 0% 50%) 0 0/12px 12px; }
  .layers { margin-top:10px; border-collapse:collapse; width:100%; font-size:13px; }
  .layers th { text-align:left; white-space:nowrap; font-weight:500; color:var(--qa-sub); padding:4px 12px 4px 0; vertical-align:top; width:7em; }
  .layers td { padding:4px 0; }
  .tag { display:inline-block; font-size:12px; padding:0 8px; border-radius:999px; color:#fff; }
  .tag-pass { background:var(--ok); } .tag-fail { background:var(--bad); } .tag-review { background:var(--warn); }
  @media (max-width:600px) { .pair { grid-template-columns:1fr; } }
</style>
</head>
<body>
<header>
  <h1>${esc(result.title)}</h1>
  <p class="qa-summary">共 <b>${summary.total}</b> 个状态：通过 <b>${summary.pass}</b>，判不过 <b>${summary.fail}</b>，请人看 <b>${summary.review}</b>。只比约定的裁剪区域，图里不含裁剪区域以外的画面。</p>
</header>
<main>${rows}
</main>
</body>
</html>
`;
}

// ─────────────────────────── 主流程 ───────────────────────────

/**
 * 写产物前检查输出位置。返回 null 表示可以写，否则返回问题文案（调用方退出码 2、不写任何东西）。
 * real/ 用 lstat 看本身：软链（指向哪里、断没断都一样）、普通文件一律拒，免得写穿 --out 或崩溃。
 */
function prepareOutDir(outDir, realDir) {
  try {
    if (!statSync(outDir).isDirectory()) return `--out 不是目录：${outDir}`;
  } catch (err) {
    if (err.code !== 'ENOENT') return `--out 读不了（${err.code}）：${outDir}`;
  }
  let st;
  try {
    st = lstatSync(realDir);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    return `输出目录 real/ 读不了（${err.code}）：${realDir}`;
  }
  if (st.isSymbolicLink()) return `输出目录 real/ 是软链，不往里写：${realDir}`;
  if (!st.isDirectory()) return `输出目录 real/ 已存在但不是目录：${realDir}`;
  const names = readdirSync(realDir);
  if (names.length === 0) return null;
  const resultFile = join(realDir, 'result.json');
  try {
    if (JSON.parse(readFileSync(resultFile, 'utf8')).tool === TOOL) {
      rmSync(realDir, { recursive: true, force: true });
      return null;
    }
  } catch {}
  return `输出目录 real/ 已存在且不是本工具生成的，不覆盖：${realDir}`;
}

/**
 * 主函数。返回 { code, problems, result }。
 * code 2：清单或输入有错，不写任何产物；1：有状态判不过；0：没有判不过（可能有「请人看」）。
 */
export function runRealCompare({ manifestPath, outDir }) {
  const loaded = loadManifest(manifestPath);
  if (loaded.problems.length) return { code: 2, problems: loaded.problems };
  const states = [];
  const problems = [];
  for (const st of loaded.states) {
    const r = compareState(st);
    if (r.error) problems.push(r.error);
    else states.push({ ...r, _mock: st.mock, _real: st.realCrop });
  }
  if (problems.length) return { code: 2, problems };
  const realDir = join(outDir, 'real');
  const dirProblem = prepareOutDir(outDir, realDir);
  if (dirProblem) return { code: 2, problems: [dirProblem] };

  const summary = {
    total: states.length,
    pass: states.filter((s) => s.status === 'pass').length,
    fail: states.filter((s) => s.status === 'fail').length,
    review: states.filter((s) => s.status === 'review').length,
  };
  const result = {
    tool: TOOL,
    version: 1,
    title: loaded.manifest.title ?? '确认稿 | 真机 对照',
    ok: summary.fail === 0,
    summary,
    states: states.map(({ _mock, _real, ...rest }) => rest),
  };
  mkdirSync(join(realDir, 'img'), { recursive: true });
  for (const s of states) {
    writeFileSync(join(realDir, s.images.mock), encodePng(s._mock));
    writeFileSync(join(realDir, s.images.real), encodePng(s._real));
  }
  writeFileSync(join(realDir, 'result.json'), JSON.stringify(result, null, 2) + '\n');
  writeFileSync(join(realDir, 'index.html'), renderHtml(result));
  return { code: summary.fail ? 1 : 0, problems: [], result };
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--manifest' || a === '--out') {
      out[a.slice(2)] = argv[i + 1];
      i++;
    } else if (a === '--help' || a === '-h') out.help = true;
    else out.unknown = a;
  }
  return out;
}

const USAGE = '用法：node real-compare.mjs --manifest <清单.json> --out <PR 演示目录>（产物写到 <out>/real/）';

// 经软链调用（如 ~/.claude/skills/...）时 argv[1] 是软链路径、import.meta.url 是真实路径，两边都解析成真实路径再比
const realOrSelf = (p) => { try { return realpathSync(p); } catch { return resolve(p); } };
if (process.argv[1] && realOrSelf(process.argv[1]) === realOrSelf(fileURLToPath(import.meta.url))) {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(USAGE);
    process.exit(0);
  }
  if (args.unknown || !args.manifest || !args.out) {
    console.log(JSON.stringify({ ok: false, problems: [args.unknown ? `不认识的参数：${args.unknown}` : '缺 --manifest 或 --out', USAGE] }, null, 2));
    process.exit(2);
  }
  const r = runRealCompare({ manifestPath: resolve(args.manifest), outDir: resolve(args.out) });
  if (r.code === 2) console.log(JSON.stringify({ ok: false, problems: r.problems }, null, 2));
  else console.log(JSON.stringify({ ok: r.result.ok, summary: r.result.summary, page: 'real/index.html', result: 'real/result.json' }, null, 2));
  process.exit(r.code);
}
