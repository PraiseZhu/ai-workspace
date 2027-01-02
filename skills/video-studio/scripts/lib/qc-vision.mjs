import { createRequire } from 'node:module';
import { checkEndpointOption, endpointReference, frameReference, hasLastReference, resolveFrameEndpoint } from './qc-program.mjs';
import { doneNextStep, listNextSteps, setNextStep } from './next-step.mjs';
import {
  ROUTE_MANAGED_BY,
  buildFixedQcPrompt,
  checkCrew,
  collectReceiptPromptTexts,
  matchesPromptSummary,
  defaultVisionOutputPath,
  normalizeSessionRef,
  readWorkers,
  sha256Text,
} from './dispatch.mjs';
import { hasLegacyDualQc, hasProduction } from './approvals.mjs';
import { validateVoidRuling, evaluateHandCorrection, evaluateSameModelArbiter, loadQcPolicy } from './qc-policy.mjs';
// 看图验片包与验片报告：
// - 出包：白边印 4 位编号、整图加 2×2 放大、视频抽帧拼页、混入 1 张对照图、questions.json
// - 收报告：BAD_SCHEMA / CODE_MISMATCH / CANARY_MISSED / NOT_INDEPENDENT 一律判无效
// - 合成结论 qc/<镜头>/v<N>/report.json
// 编号与对照图答案只写进资料库 data/qc-keys/，不进片子目录和验片包。
import { randomBytes, randomInt } from 'node:crypto';
import {
  appendFileSync,
  constants,
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';
import { ASSEMBLE_CHECK_FILE } from './assemble.mjs';
import { buildLineageIndex, readOrders, traceLineage } from './audit.mjs';
import {
  CHARACTER_REF_RULE,
  SHOT_INTENT_ITEM,
  buildShotContract,
  loadBible,
  resolveCharacterReferencesBatch,
  resolveFilmCharacter,
  rewriteDesignItemsForPack,
  writeCharacterReferenceFiles,
} from './contract.mjs';
import {
  canonicalJson,
  findShot,
  readFilm,
  readJsonFile,
  readShots,
  sha256Json,
  sha256Buffer,
  sha256File,
  toPosixRel,
} from './film.mjs';
import { subjectWindows, compareSubjects } from './continuity.mjs';
import { firstListen, judgeLine } from './studio-review.mjs';
import { ensureRealDir } from './cloud.mjs';
import { decodeMix } from './accept.mjs';
import { countPassthroughFrames, decodeFramesRgb, probeMedia, runFfmpegCommand } from './frames.mjs';
import { EXIT_CODES, VsError, resolveVideoLibraryDir } from './paths.mjs';
import { resolveDefect } from './repair.mjs';
import {
  activeItems, qualifiedRoutes, normalizeSuiteName,
  collectExamExclusions,
  extractCanarySessionId,
  manifestItemPath,
  likenessSuiteForFilm,
  pausedCanaryItemIds,
  readManifest,
  readTrust,
  recordCanaryObservation,
  resolveTrustForCheck,
  suiteConfig,
} from './exam.mjs';

export const VISION_SCHEMA = 1;
export const REPORT_SCHEMA = 1;
export const VALID_PACK_KINDS = Object.freeze(['keyframe', 'video', 'transition']);
// 验片阶段：candidate 候选版只过 video-qc；final 定稿版（每镜最终入选的那一版）和 sample 样片
// 对主角脸部特写另要 video-qc-b 双人复核。没写阶段的包（含 #338 之前的旧包）按 final，不放宽。
export const QC_STAGES = Object.freeze(['candidate', 'final', 'sample']);
export const DEFAULT_QC_STAGE = 'final';

export function requiredQcRoutes(shot, stage = DEFAULT_QC_STAGE, policy = null) {
  const inPolicyDual = Boolean(policy && shot?.id && policy.dual_qc_shots.includes(shot.id));
  const dual = (Boolean(shot?.face_closeup) || inPolicyDual) && stage !== 'candidate';
  return ['video-qc', ...(dual ? ['video-qc-b'] : [])];
}
export const INVALID_REASONS = Object.freeze([
  'BAD_SCHEMA',
  'CODE_MISMATCH',
  'CANARY_MISSED',
  'NOT_INDEPENDENT',
  'VERIFIER_UNREGISTERED',
  'PROMPT_MISMATCH',
  'DUPLICATE_ROUTE_ANSWER',
]);
const seatChecks = () => createRequire(import.meta.url)('../../../approve-exec/scripts/lib/seat-check.mjs');
export const QC_ROUTES = Object.freeze(['video-qc', 'video-qc-b']);

// 版式（与 2026-12-16 人工手部考卷一致）：长边 1200、顶部白带 80、四周白边 24、放大块各取 60% 宽高。
export const LAYOUT = Object.freeze({
  long: 1200,
  band: 80,
  pad: 24,
  quad: 0.6,
  pageTile: 560,
  pageCols: 3,
  pageRows: 2,
  digitScale: 8,
});

// ---------------------------------------------------------------------------
// 纯 Node 图像：PNG 编解码、缩放、裁剪、白边编号（不依赖字体与外部程序）
// ---------------------------------------------------------------------------

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function isPngBuffer(buf) {
  return buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIG);
}

// 解 8/16 位、非隔行 PNG（灰度、RGB、调色板、带透明），透明部分按白底合成，输出 RGB。
export function decodePng(buf) {
  if (!isPngBuffer(buf)) {
    throw new VsError(EXIT_CODES.ERROR, 'NOT_PNG', '不是 PNG 文件');
  }
  let pos = 8;
  let ihdr = null;
  let palette = null;
  let trns = null;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    pos += 12 + len;
    if (type === 'IHDR') {
      ihdr = {
        width: data.readUInt32BE(0),
        height: data.readUInt32BE(4),
        depth: data[8],
        color: data[9],
        interlace: data[12],
      };
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }
  if (!ihdr) throw new VsError(EXIT_CODES.ERROR, 'BAD_PNG', 'PNG 缺少 IHDR');
  const { width, height, depth, color, interlace } = ihdr;
  if (interlace !== 0) throw new VsError(EXIT_CODES.ERROR, 'UNSUPPORTED_PNG', 'PNG 隔行扫描不支持');
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[color];
  if (!channels) throw new VsError(EXIT_CODES.ERROR, 'UNSUPPORTED_PNG', `PNG 颜色类型不支持：${color}`);
  if (!(depth === 8 || depth === 16 || (color === 3 && [1, 2, 4].includes(depth)))) {
    throw new VsError(EXIT_CODES.ERROR, 'UNSUPPORTED_PNG', `PNG 位深不支持：${depth}`);
  }
  const raw = inflateSync(Buffer.concat(idat));
  const bitsPerPixel = channels * depth;
  const bpp = Math.max(1, bitsPerPixel >> 3);
  const stride = Math.ceil((width * bitsPerPixel) / 8);
  if (raw.length < height * (stride + 1)) {
    throw new VsError(EXIT_CODES.ERROR, 'BAD_PNG', 'PNG 数据长度不足');
  }
  const cur = Buffer.alloc(stride);
  const prev = Buffer.alloc(stride);
  const out = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let i = 0; i < stride; i += 1) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      let v = line[i];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) v += paeth(a, b, c);
      else if (filter !== 0) throw new VsError(EXIT_CODES.ERROR, 'BAD_PNG', `PNG 滤波类型错误：${filter}`);
      cur[i] = v & 0xff;
    }
    for (let x = 0; x < width; x += 1) {
      let r;
      let g;
      let bl;
      let al = 255;
      if (color === 3) {
        const bitPos = x * depth;
        const byte = cur[bitPos >> 3];
        const idx = depth === 8 ? byte : (byte >> (8 - depth - (bitPos & 7))) & ((1 << depth) - 1);
        r = palette ? palette[idx * 3] : 0;
        g = palette ? palette[idx * 3 + 1] : 0;
        bl = palette ? palette[idx * 3 + 2] : 0;
        if (trns && idx < trns.length) al = trns[idx];
      } else {
        const step = depth === 16 ? 2 : 1;
        const base = x * channels * step;
        const s = (k) => cur[base + k * step];
        if (color === 0) {
          r = g = bl = s(0);
        } else if (color === 4) {
          r = g = bl = s(0);
          al = s(1);
        } else if (color === 2) {
          r = s(0);
          g = s(1);
          bl = s(2);
        } else {
          r = s(0);
          g = s(1);
          bl = s(2);
          al = s(3);
        }
      }
      const o = (y * width + x) * 3;
      if (al === 255) {
        out[o] = r;
        out[o + 1] = g;
        out[o + 2] = bl;
      } else {
        const inv = 255 - al;
        out[o] = Math.round((r * al + 255 * inv) / 255);
        out[o + 1] = Math.round((g * al + 255 * inv) / 255);
        out[o + 2] = Math.round((bl * al + 255 * inv) / 255);
      }
    }
    cur.copy(prev);
  }
  return { width, height, data: out };
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

// 只写 IHDR/IDAT/IEND，不写任何文字块，包里的图片不带元数据。
export function encodePng(img) {
  const { width, height, data } = img;
  const stride = width * 3;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0;
    Buffer.from(data.buffer, data.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    PNG_SIG,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 6 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

export function createImage(width, height, fill = 255) {
  const data = new Uint8Array(width * height * 3);
  data.fill(fill);
  return { width, height, data };
}

export function cropReferencePng(bytes, {x,y,w,h}) {
  return encodePng(cropImage(decodePng(bytes),x,y,w,h));
}

export function cropImage(img, x, y, w, h) {
  const x0 = Math.max(0, Math.min(img.width, Math.round(x)));
  const y0 = Math.max(0, Math.min(img.height, Math.round(y)));
  const cw = Math.max(1, Math.min(img.width - x0, Math.round(w)));
  const ch = Math.max(1, Math.min(img.height - y0, Math.round(h)));
  const out = createImage(cw, ch, 0);
  for (let row = 0; row < ch; row += 1) {
    const src = ((y0 + row) * img.width + x0) * 3;
    out.data.set(img.data.subarray(src, src + cw * 3), row * cw * 3);
  }
  return out;
}

// 缩小时按覆盖区域取平均，放大时双线性。
export function resizeImage(img, outW, outH) {
  const w = Math.max(1, Math.round(outW));
  const h = Math.max(1, Math.round(outH));
  if (w === img.width && h === img.height) {
    return { width: w, height: h, data: new Uint8Array(img.data) };
  }
  const out = createImage(w, h, 0);
  const sx = img.width / w;
  const sy = img.height / h;
  if (sx >= 1 && sy >= 1) {
    for (let y = 0; y < h; y += 1) {
      const y0 = Math.floor(y * sy);
      const y1 = Math.max(y0 + 1, Math.min(img.height, Math.floor((y + 1) * sy)));
      for (let x = 0; x < w; x += 1) {
        const x0 = Math.floor(x * sx);
        const x1 = Math.max(x0 + 1, Math.min(img.width, Math.floor((x + 1) * sx)));
        let r = 0;
        let g = 0;
        let b = 0;
        for (let yy = y0; yy < y1; yy += 1) {
          let p = (yy * img.width + x0) * 3;
          for (let xx = x0; xx < x1; xx += 1) {
            r += img.data[p];
            g += img.data[p + 1];
            b += img.data[p + 2];
            p += 3;
          }
        }
        const n = (y1 - y0) * (x1 - x0);
        const o = (y * w + x) * 3;
        out.data[o] = Math.round(r / n);
        out.data[o + 1] = Math.round(g / n);
        out.data[o + 2] = Math.round(b / n);
      }
    }
    return out;
  }
  for (let y = 0; y < h; y += 1) {
    const fy = Math.min(img.height - 1, Math.max(0, (y + 0.5) * sy - 0.5));
    const y0 = Math.floor(fy);
    const y1 = Math.min(img.height - 1, y0 + 1);
    const ty = fy - y0;
    for (let x = 0; x < w; x += 1) {
      const fx = Math.min(img.width - 1, Math.max(0, (x + 0.5) * sx - 0.5));
      const x0 = Math.floor(fx);
      const x1 = Math.min(img.width - 1, x0 + 1);
      const tx = fx - x0;
      const o = (y * w + x) * 3;
      for (let c = 0; c < 3; c += 1) {
        const a = img.data[(y0 * img.width + x0) * 3 + c];
        const b = img.data[(y0 * img.width + x1) * 3 + c];
        const d = img.data[(y1 * img.width + x0) * 3 + c];
        const e = img.data[(y1 * img.width + x1) * 3 + c];
        out.data[o + c] = Math.round((a * (1 - tx) + b * tx) * (1 - ty) + (d * (1 - tx) + e * tx) * ty);
      }
    }
  }
  return out;
}

export function fitLong(img, long = LAYOUT.long) {
  const s = long / Math.max(img.width, img.height);
  return resizeImage(img, img.width * s, img.height * s);
}

export function pasteImage(dst, src, x, y) {
  for (let row = 0; row < src.height; row += 1) {
    const dy = y + row;
    if (dy < 0 || dy >= dst.height) continue;
    const s = row * src.width * 3;
    const d = (dy * dst.width + x) * 3;
    dst.data.set(src.data.subarray(s, s + src.width * 3), d);
  }
}

// 5×7 点阵数字字形（行从上到下，每行 5 位）。
const DIGIT_GLYPHS = Object.freeze({
  0: [0x0e, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0e],
  1: [0x04, 0x0c, 0x04, 0x04, 0x04, 0x04, 0x0e],
  2: [0x0e, 0x11, 0x01, 0x02, 0x04, 0x08, 0x1f],
  3: [0x1f, 0x02, 0x04, 0x02, 0x01, 0x11, 0x0e],
  4: [0x02, 0x06, 0x0a, 0x12, 0x1f, 0x02, 0x02],
  5: [0x1f, 0x10, 0x1e, 0x01, 0x01, 0x11, 0x0e],
  6: [0x06, 0x08, 0x10, 0x1e, 0x11, 0x11, 0x0e],
  7: [0x1f, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],
  8: [0x0e, 0x11, 0x11, 0x0e, 0x11, 0x11, 0x0e],
  9: [0x0e, 0x11, 0x11, 0x0f, 0x01, 0x02, 0x0c],
});

export function digitMask(digit) {
  const glyph = DIGIT_GLYPHS[digit];
  if (!glyph) throw new VsError(EXIT_CODES.ERROR, 'BAD_CODE', `编号只能是数字：${digit}`);
  return glyph;
}

export function codeTextLayout(code, scale = LAYOUT.digitScale) {
  const gap = scale * 2;
  return { charW: 5 * scale, charH: 7 * scale, gap, width: code.length * 5 * scale + (code.length - 1) * gap };
}

export function drawCode(img, code, x, y, scale = LAYOUT.digitScale) {
  const { charW, gap } = codeTextLayout(code, scale);
  for (let i = 0; i < code.length; i += 1) {
    const glyph = digitMask(code[i]);
    const ox = x + i * (charW + gap);
    for (let row = 0; row < 7; row += 1) {
      for (let col = 0; col < 5; col += 1) {
        if (!((glyph[row] >> (4 - col)) & 1)) continue;
        for (let yy = 0; yy < scale; yy += 1) {
          const py = y + row * scale + yy;
          if (py < 0 || py >= img.height) continue;
          const start = (py * img.width + ox + col * scale) * 3;
          img.data.fill(0, start, start + scale * 3);
        }
      }
    }
  }
}

// 读出白带上印的编号（测试与自检用）：逐字比对点阵。
export function readCode(img, digits = 4, x = LAYOUT.pad, y = 12, scale = LAYOUT.digitScale) {
  const { charW, gap } = codeTextLayout('0'.repeat(digits), scale);
  let text = '';
  for (let i = 0; i < digits; i += 1) {
    const ox = x + i * (charW + gap);
    let best = null;
    for (const [d, glyph] of Object.entries(DIGIT_GLYPHS)) {
      let ok = true;
      for (let row = 0; row < 7 && ok; row += 1) {
        for (let col = 0; col < 5 && ok; col += 1) {
          const px = ox + col * scale + (scale >> 1);
          const py = y + row * scale + (scale >> 1);
          const dark = img.data[(py * img.width + px) * 3] < 128;
          if (dark !== Boolean((glyph[row] >> (4 - col)) & 1)) ok = false;
        }
      }
      if (ok) {
        best = d;
        break;
      }
    }
    if (best === null) return null;
    text += best;
  }
  return text;
}

// 整图外加白边：顶部白带印编号，不盖住画面。
export function frameWithCode(img, code) {
  const { pad, band } = LAYOUT;
  const out = createImage(img.width + 2 * pad, img.height + band + pad, 255);
  pasteImage(out, img, pad, band);
  drawCode(out, code, pad, 12);
  return out;
}

export function quadCrops(img, ratio = LAYOUT.quad) {
  const cw = Math.round(img.width * ratio);
  const ch = Math.round(img.height * ratio);
  return [
    cropImage(img, 0, 0, cw, ch),
    cropImage(img, img.width - cw, 0, cw, ch),
    cropImage(img, 0, img.height - ch, cw, ch),
    cropImage(img, img.width - cw, img.height - ch, cw, ch),
  ];
}

function decodeViaFfmpeg(abs) {
  const probe = probeMedia(abs);
  const w = probe.video?.display_width || probe.video?.width;
  const h = probe.video?.display_height || probe.video?.height;
  if (!w || !h) {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_IMAGE', `无法读取图片尺寸：${abs}`, { file: abs });
  }
  const res = runFfmpegCommand(
    'ffmpeg',
    ['-v', 'error', '-xerror', '-i', abs, '-frames:v', '1', '-vf', `scale=${w}:${h}`, '-f', 'rawvideo', '-pix_fmt', 'rgba', '-'],
    { encoding: null },
  );
  const buf = Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(res.stdout || '');
  if (buf.length !== w * h * 4) {
    throw new VsError(EXIT_CODES.ERROR, 'IMAGE_DECODE_MISMATCH', `图片解码字节数不符：${abs}`, {
      file: abs,
      bytes: buf.length,
    });
  }
  const out = createImage(w, h, 0);
  for (let i = 0, j = 0; i < buf.length; i += 4, j += 3) {
    const al = buf[i + 3];
    const inv = 255 - al;
    out.data[j] = Math.round((buf[i] * al + 255 * inv) / 255);
    out.data[j + 1] = Math.round((buf[i + 1] * al + 255 * inv) / 255);
    out.data[j + 2] = Math.round((buf[i + 2] * al + 255 * inv) / 255);
  }
  return out;
}

// PNG 用纯 Node 解（CI 不装 ffmpeg 也能出包）；JPEG/WebP 等交给 FFmpeg。透明底一律按白底合成。
export function loadImage(filePath, { crop } = {}) {
  const abs = resolve(filePath);
  if (!existsSync(abs)) {
    throw new VsError(EXIT_CODES.ERROR, 'FILE_NOT_FOUND', `找不到图片：${abs}`, { file: abs });
  }
  const buf = readFileSync(abs);
  let img;
  if (isPngBuffer(buf)) {
    try {
      img = decodePng(buf);
    } catch (error) {
      if (error instanceof VsError && error.ruleCode === 'UNSUPPORTED_PNG') img = decodeViaFfmpeg(abs);
      else throw error;
    }
  } else {
    img = decodeViaFfmpeg(abs);
  }
  if (crop) {
    img = cropImage(img, crop.x ?? 0, crop.y ?? 0, crop.w ?? img.width, crop.h ?? img.height);
  }
  return img;
}

export function writePng(filePath, img) {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, encodePng(img));
}

// ---------------------------------------------------------------------------
// 编号、资料库路径
// ---------------------------------------------------------------------------

export function newCodes(count, used = new Set()) {
  if (count > 8000) throw new VsError(EXIT_CODES.ERROR, 'TOO_MANY_ITEMS', '一包最多 8000 个条目');
  const codes = [];
  const seen = new Set(used);
  while (codes.length < count) {
    const c = String(randomInt(1000, 10000));
    if (seen.has(c)) continue;
    seen.add(c);
    codes.push(c);
  }
  return codes;
}

export function shuffle(list) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = randomInt(0, i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

export function newPackId() {
  return randomBytes(6).toString('hex');
}

export function filmKey(filmDir) {
  const film = readFilm(filmDir);
  const raw = String(film.codename || basename(resolve(filmDir)) || 'film');
  const key = raw.replace(/[^A-Za-z0-9._-]+/g, '_') || 'film';
  // 片名只当一层目录名用：「.」「..」会让答案写到别的目录
  if (key === '.' || key === '..') {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_ID', `片子代号不能是「${key}」`);
  }
  return key;
}

export function safeSegment(value, label) {
  const v = String(value ?? '').trim();
  if (!v || !/^[A-Za-z0-9._-]+$/.test(v) || v === '.' || v === '..') {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_ID', `${label} 只能含字母、数字、点、下划线和连字符：${v}`);
  }
  return v;
}

export function qcKeysDir(libDir) {
  return join(libDir, 'data', 'qc-keys');
}

export function shotKeyDir(libDir, filmDir, shotId, attempt) {
  return join(qcKeysDir(libDir), filmKey(filmDir), safeSegment(shotId, '镜头号'), `v${attempt}`);
}

// 真实路径：解析软链；末尾还不存在的几段接在最深的已存在目录的真实路径后面。
export function canonicalPath(p) {
  const abs = resolve(p);
  const trailing = [];
  let cur = abs;
  for (;;) {
    try {
      return join(realpathSync(cur), ...trailing);
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
    }
    const parent = dirname(cur);
    if (parent === cur) return abs;
    trailing.unshift(basename(cur));
    cur = parent;
  }
}

// child 是否在 parent 里（含相等）；按真实路径比，「..pack」这类目录名不算出界。
export function isInsidePath(child, parent) {
  const rel = relative(canonicalPath(parent), canonicalPath(child));
  if (rel === '') return true;
  if (rel === '..' || rel.startsWith(`..${sep}`)) return false;
  return !rel.startsWith(sep) && !/^[A-Za-z]:/.test(rel);
}

function isInside(child, parent) {
  return isInsidePath(child, parent);
}

// 包目录不能和资料库答案目录重叠，否则验片员能读到答案。
export function assertPackOutsideKeys(packDir, libDir) {
  const keys = qcKeysDir(libDir);
  if (isInside(packDir, keys) || isInside(keys, packDir)) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'PACK_LEAKS_KEYS', `验片包目录不能和答案目录重叠：${packDir}`);
  }
}

// ---------------------------------------------------------------------------
// 题目
// ---------------------------------------------------------------------------

// 正式验片和考卷用同一句：考试证明的做法必须就是正式验片的做法。
export const ZOOM_RULE =
  '可以自己再放大、裁剪本目录里的图来看（只读，不改动原图；临时图只放 out/zoom/，交卷前删掉）；判断只靠看图，不写程序判图。';

function formatShotIntentRule(shotIntentIds = []) {
  const scope = shotIntentIds.length > 0 ? `仅限本包 ${shotIntentIds.join('、')}` : '本包无';
  return `分镜意图条目（${scope}）明确要求的效果（例如干扰、收黑、截断）不算其他题的缺陷，也不算条目缺陷；条目没写到的变化、错字、过早缺字、多出或缺少的字照常判缺陷。`;
}

const BASE_RULES = Object.freeze([
  '只看本目录里的图，不读本目录以外的文件，不联网，不调用任何出图、修图服务，不改动图片。',
  ZOOM_RULE,
  '每张图上方白边印着 4 位编号，同一个条目的所有图编号相同；逐个条目抄下编号。',
  '每个条目独立判断，不按别的条目推测；有问题的条目数不固定，可能一个都没有。',
  '条目判不过就在 defects 里逐条写出缺陷（type 用下面的缺陷词表），pass 写 false；没有缺陷 defects 写 []、pass 写 true，两者必须一致。',
  'answers 逐题作答，除单独说明的记录题外，题目只针对本镜条目：每个条目单独按题目判断。pass 为 true 表示本镜条目都满足这道题的要求、禁止项没出现；为 false 表示有条目不满足，items 写出不满足的条目编号（至少一个），note 写依据。这一条只管 answers：items 里每个条目的缺陷照常逐个查、写进它自己的 defects，一个都不能省。',
  '不要停下来问确认。结果写成本目录 out/vision.json（自己建 out 目录）。',
]);

export function defectVocabulary() {
  return [
    'hands_count：手指根数不是 5、手指粘连或融合、多指缺指、手的结构明显不对（只因画风简化不算）',
    'character_drift：角色走样（脸型、嘴、年龄感与设定不符），错主体、主体换人、非本片角色、单侧局部配饰异常也归此类',
    'style_drift：画风跑偏，亮度、冷暖、调色与参考不一致也归此类',
    'grain：画面颗粒、噪点明显',
    'flash：白闪或黑闪',
    'jump：画面回跳、突然跳变',
    'motion_distortion：远近变形、转场破绽、手被切',
    'foreground_occlusion：前景压住角色',
    'props_continuity：服饰道具与契约不符，含柄数、缺口方向、纹样、同轴位置和屏幕伪字',
    'typography：错字、缺字、越过安全线或相邻帧闪断',
    'spatial：遮挡穿插、光向冲突、透视错误（三联画按从左到右连续三帧检查）',
    '其他问题用简短英文小写词，下划线连接',
  ];
}

// 契约里看图类条目变成题目的写法。正式验片包和「像本人」考卷的角色设定都走这里，两边逐条相同。
export function contractVisionQuestions(items = []) {
  return items
    .filter((item) => item && item.detector === 'vision')
    .map((item) => ({ source: item.id, kind: item.kind, question: item.question || item.text || item.id }));
}

// 程序检查超出容差时写进 program.json 的看图确认题，出包时变成题目（题号经 question_sources 追到 program.vision.<id>）。
// 题面按「pass 为 true 表示本镜条目满足」写；不写测出的数值、容差和程序的判断，避免给验片员倾向性提示。
export const PROGRAM_VISION_SOURCE_PREFIX = 'program.vision.';

export function programVisionQuestions(program, { referenceFile = null } = {}) {
  const list = Array.isArray(program?.vision_questions) ? program.vision_questions : [];
  const out = [];
  const seen = new Set();
  for (const vq of list) {
    const id = String(vq?.id || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    let question;
    let reference = null;
    if (id === 'ref_stats') {
      if (referenceFile) {
        reference = referenceFile;
        question = `本镜条目的整体亮度和冷暖，和参考图 ${referenceFile} 是否一致（没有明显更亮、更暗、更冷或更暖）？参考图只作对照，不是条目，不用抄编号、不用作答。`;
      } else {
        question = '本镜条目的整体亮度和冷暖，是否符合本镜契约要的光线（没有明显过亮、过暗、过冷或过暖）？';
      }
    } else {
      question = `${String(vq?.question || id).trim()}（pass 为 true 表示本镜条目在这一点上没有问题）`;
    }
    out.push({ source: `${PROGRAM_VISION_SOURCE_PREFIX}${id}`, program_question_id: id, kind: 'must', question, reference });
  }
  return out;
}

const WHITE_FLASH_RE = /白闪|white_flash/i;
const BLACK_FLASH_RE = /黑闪|black_flash/i;
const FLASH_QUESTION_RE = /白闪|黑闪|闪帧|flash|black_flash|white_flash/i;
const TRANSITION_QUESTION_RE = /转场|过场|跳变|回跳|穿插|transition|jump|motion_distortion/i;
const CHAR_STYLE_WARMTH_TEXT_RE =
  /人物|角色|主角|脸型|五官|轮廓|头身比|年龄感|走样|外套|服饰|手指数|画风|厚涂|平涂|描边|笔触|暖光|冷暖|主光源|光线|色调|亮度|painterly|flat_cel|warmth|silhouette|face_shape|likeness|character/i;

export function shotHasCharacters(shot) {
  if (!shot || typeof shot !== 'object') return false;
  if (shot.face_closeup || shot.hands_visible) return true;
  if (Array.isArray(shot.characters) && shot.characters.length > 0) return true;
  if (
    typeof shot.character_count === 'number' &&
    Number.isFinite(shot.character_count) &&
    shot.character_count > 0
  ) {
    return true;
  }
  return false;
}

export function isImagePureBlack(img, { maxAvgLuma = 12, maxPixelLuma = 16, maxNonBlackRatio = 0.01 } = {}) {
  if (!img || !img.data || !img.width || !img.height) return false;
  const pixels = img.width * img.height;
  if (pixels <= 0 || img.data.length < pixels * 3) return false;
  let lumaSum = 0;
  let nonBlack = 0;
  for (let i = 0; i < pixels * 3; i += 3) {
    const luma = 0.299 * img.data[i] + 0.587 * img.data[i + 1] + 0.114 * img.data[i + 2];
    lumaSum += luma;
    if (luma > maxPixelLuma) nonBlack += 1;
  }
  return lumaSum / pixels <= maxAvgLuma && nonBlack / pixels <= maxNonBlackRatio;
}

export function isDecodedVideoPureBlack(decoded, opts = {}) {
  if (!decoded || !decoded.buffer || !Number.isInteger(decoded.frameCount) || decoded.frameCount <= 0) {
    return false;
  }
  const { width, height, frameBytes, frameCount, buffer } = decoded;
  for (let f = 0; f < frameCount; f += 1) {
    const start = f * frameBytes;
    const sub = buffer.subarray(start, start + frameBytes);
    if (!isImagePureBlack({ width, height, data: sub }, opts)) return false;
  }
  return true;
}

export function isPureBlackNoCharacterShot({ kind = 'video', shot, inputImages = [], decodedVideo = null } = {}) {
  if (kind === 'transition') return false;
  if (String(shot?.mode || '').trim().toUpperCase() !== 'C') return false;
  if (shotHasCharacters(shot)) return false;
  if (decodedVideo) return isDecodedVideoPureBlack(decodedVideo);
  if (!Array.isArray(inputImages) || inputImages.length === 0) return false;
  return inputImages.every((img) => isImagePureBlack(img));
}

function collectShotRuleIds(shot) {
  const ids = new Set();
  const shotId = String(shot?.id || '').trim();
  const addList = (list, prefix) => {
    if (!Array.isArray(list)) return;
    list.forEach((raw, idx) => {
      if (typeof raw === 'string' && raw.trim()) {
        if (shotId) ids.add(`${prefix}.${idx + 1}`);
      } else if (raw && typeof raw === 'object') {
        const id = String(raw.id || (shotId ? `${prefix}.${idx + 1}` : '')).trim();
        if (id) ids.add(id);
      }
    });
  };
  addList(shot?.must_keep, `shot.${shotId}.must`);
  addList(shot?.never, `shot.${shotId}.never`);
  return ids;
}

function shouldDropForPureBlackTransition(q, shotRuleIds = new Set()) {
  const src = String(q?.source || '').trim();
  const qText = String(q?.question || '');
  const fullText = `${src} ${qText}`;
  if (src === 'hands.count' || src === 'face.closeup' || src === `${PROGRAM_VISION_SOURCE_PREFIX}ref_stats`) {
    return true;
  }
  if (src.startsWith('program.suspicious.')) return false;
  // 任何内容本身要求核对人物、画风或暖光/冷暖的题，在纯黑无角色过场里一律去掉
  if (CHAR_STYLE_WARMTH_TEXT_RE.test(qText)) return true;
  const isFlashOrTransition = FLASH_QUESTION_RE.test(fullText) || TRANSITION_QUESTION_RE.test(fullText);
  if (isFlashOrTransition) return false;
  // 镜头自写条目（含自定义 id 的 must_keep / never，如「不得出现字幕」）在不涉人物/画风/暖光时保留
  if (src.startsWith('shot.') || shotRuleIds.has(src)) return false;
  // 其余来自 bible / film 设定卡与片子级铁律的条目全部过滤
  return true;
}

const NON_SCOPABLE_QUESTION_SOURCES = new Set(['hands.count', 'flash', 'motion_distortion', 'seams', 'endpoints']);
const NON_SCOPABLE_FLASH_OR_TRANSITION_RE =
  /闪烁|白闪|黑闪|闪帧|flash|black_flash|white_flash|转场|过场|跳变|回跳|穿插|transition|jump|motion_distortion/i;

function isContractQuestionScopable(q, itemText = '') {
  const src = String(q?.source || '').trim();
  if (!src || NON_SCOPABLE_QUESTION_SOURCES.has(src)) return false;
  if (src.startsWith('program.')) return false;
  if (q.kind === 'record') return false;
  const fullText = `${src} ${itemText || ''} ${q?.question || ''}`;
  if (NON_SCOPABLE_FLASH_OR_TRANSITION_RE.test(fullText)) return false;
  return true;
}

// 出包只列有名称依据的对象，不按任意相邻汉字猜词。长名称优先，避免把
// “发光部件”拆成动作和材料。名单只用于生成选项，旧卷的判据保持不变。
function objectVocabulary(shot, characters) {
  const names = [...characters, ...(Array.isArray(shot?.props) ? shot.props : [])]
    .map(item => typeof item === 'string' ? item : item?.name)
    .filter(name => typeof name === 'string' && name.trim()).map(name => name.trim());
  const nouns = [
    ...visualSubjects.flat(), ...nominalHeadWord.split('|'),
    '评审', '主持人', '观众', '客人', '头身比', '设定图', '发型', '头发', '发丝', '发束', '双手', '人手', '手部', '手指', '眼睛', '耳朵',
    '服饰', '衣袖', '衣领', '衣摆', '外套', '正装', '长袍', '长衫', '和服', '玉佩', '红穗',
    '旅客', '雨伞', '长剑', '箱子', '椅子', '门窗', '门框', '沙发', '字幕', '水印', '手链',
    '纸船', '竹篮', '纸页', '杯子', '花瓶', '座椅', '窗户', '天井', '圆窗', '长桌', '电缆',
  ];
  const heads = [...new Set(nouns)].sort((a, b) => b.length - a.length).map(escapeRegExp);
  const patterns = [
    ...names.sort((a, b) => b.length - a.length).map(escapeRegExp),
    '(?:发光|金属|木质|玻璃|陶瓷|塑料)部件',
    '[一二三四五六七八九十两]+席',
    '(?:青铜|黄铜|陶瓷|木质|[红橙黄绿青蓝紫白黑灰]色?)(?:后墙|灯带|灯影|箱子|椅子|桌子|杯子|门窗|门框|木箱|灯笼|茶杯|木门|木桌|木椅|杯垫|厅堂|杯(?=$|[，、与和或是的])|厅(?=$|[，、与和或的]|沿用|不得))',
    '(?:铜铃|水晶|宝石)手链',
    "[A-Z][a-z]+(?:[ '-][A-Z][a-z]+)+",
    ...heads,
  ];
  return new RegExp(patterns.join('|'), 'gu');
}

function objectCandidates(sentence, vocabulary) {
  const terms = new Set();
  for (const match of sentence.matchAll(vocabulary)) {
    const term = match[0];
    if (isQuotedObject(term, sentence)) terms.add(term);
  }
  return [...terms];
}

export function questionChoices(prefix, original, nodes, current, files, vocabulary, signed) {
  const texts = original.split(/[。！？；\n]+/u).map(s => s.trim()).filter(Boolean);
  const sentences = [...new Set(texts)].map((text, i) => ({ id: `${prefix}S${i + 1}`, text }));
  const moments = [...new Set(nodes)].filter(node => node !== current)
    .map((node, i) => ({ id: `${prefix}M${i + 1}`, node }));
  const references = files.map((file, i) => ({ id: `${prefix}R${i + 1}`, file }));
  const objects = [];
  for (const sentence of sentences) {
    const names = objectCandidates(sentence.text, vocabulary);
    if (!signed) {
      names.forEach((text, i) => objects.push({ id: `${sentence.id}O${i + 1}`, sentence_id: sentence.id, text }));
      continue;
    }
    // 只在已绑定本刻签图的契约题上生成依据。无名称时显式选画面，不用猜词补足清单。
    for (const [index, moment] of moments.entries()) {
      const binding = { sentence_id: sentence.id, moment_id: moment.id, reference_id: references[0].id };
      const id = `${sentence.id}M${index + 1}`;
      if (!names.length) {
        objects.push({ ...binding, id: `${id}F`, kind: 'signed_frame', text: '本刻已签参考图画面' });
      } else {
        names.forEach((text, i) => objects.push({ ...binding, id: `${id}O${i + 1}`, text }));
      }
    }
  }
  return { sentences, moments, objects, references };
}

export function buildQuestions({
  packId,
  kind,
  endpoint,
  items,
  contract,
  shot,
  suspiciousItems = [],
  programQuestions = [],
  endpointFiles = [],
  seamFiles = [],
  extraRules = [],
  pureBlackNoCharacter = false,
  targetCharacters = [],
  characterReferences = [],
  packRefFilesByCharId = null,
  allPackRefFiles = [],
  momentReference = null,
  film = null,
  bible = null,
}) {
  const questions = [];
  let n = 0;
  const add = (q) => {
    n += 1;
    const entry = { id: `Q${String(n).padStart(2, '0')}`, ...q };
    questions.push(entry);
    return entry;
  };
  const nodes = shot?.source_nodes;
  const scoped = kind === 'keyframe' && ['first', 'last'].includes(endpoint)
    && Array.isArray(nodes) && nodes.length >= 2;
  const index = scoped && endpoint === 'last' ? nodes.length - 1 : 0;
  const moment = scoped
    ? `本镜${index === 0 ? '首帧' : '末帧'}，对应第 ${index + 1} 个时刻（${nodes[index]}），全部时刻：${nodes.join('、')}`
    : null;
  const momentRef = typeof momentReference === 'string' && momentReference.trim() ? momentReference.trim() : null;
  const scopeContract = Boolean(moment && momentRef);
  const shotRuleIds = pureBlackNoCharacter ? collectShotRuleIds(shot) : new Set();
  const baseContractItems = [];
  const intentContractItems = [];
  for (const item of contract?.items || []) {
    if (item && item[SHOT_INTENT_ITEM] === true) {
      intentContractItems.push(item);
    } else {
      baseContractItems.push(item);
    }
  }
  const contractItems = packRefFilesByCharId
    ? rewriteDesignItemsForPack(baseContractItems, film, bible, packRefFilesByCharId, allPackRefFiles)
    : baseContractItems;
  const contractItemById = new Map(contractItems.filter(Boolean).map((item) => [item.id, item]));
  const contractScopedIds = [];
  for (const q of contractVisionQuestions(contractItems)) {
    if (pureBlackNoCharacter && shouldDropForPureBlackTransition(q, shotRuleIds)) continue;
    const allowMomentScope = scopeContract && isContractQuestionScopable(q, contractItemById.get(q.source)?.text);
    if (allowMomentScope) {
      q.question = `${moment}。只判原文中这一刻应出现的部分，若只写其他时刻且对照本刻已签分镜参考图（${momentRef}）这一刻不该出现，可答不适用。${q.question}`;
      q.allow_not_applicable = true;
    }
    const added = add(q);
    if (allowMomentScope) contractScopedIds.push(added.id);
  }
  if (shot?.hands_visible && !pureBlackNoCharacter) {
    add({
      source: 'hands.count',
      kind: 'never',
      question: '逐个条目找出每一只看得见的手，写出位置和手指根数（含拇指）；看不清写 null 并说明原因。',
    });
  }
  for (const s of suspiciousItems) {
    add({ source: `program.suspicious.${s}`, kind: 'never', question: `条目 ${s} 有没有闪、跳、变形？` });
  }
  // 程序检查的看图确认题（program.json 的 vision_questions）：只写中性题面和对照用的参考图，不写测出的数值和程序结论
  for (const q of programQuestions) {
    if (pureBlackNoCharacter && shouldDropForPureBlackTransition(q, shotRuleIds)) continue;
    add({ source: q.source, kind: q.kind || 'must', question: q.question });
  }
  // 纯黑无角色 mode C 过场：过滤掉人物、画风、暖光题后，确保白闪、黑闪与转场三类检查均覆盖
  if (pureBlackNoCharacter) {
    const hasWhiteFlash = questions.some((q) => WHITE_FLASH_RE.test(`${q.source} ${q.question}`));
    const hasBlackFlash = questions.some((q) => BLACK_FLASH_RE.test(`${q.source} ${q.question}`));
    if (!hasWhiteFlash && !hasBlackFlash) {
      add({
        source: 'flash',
        kind: 'never',
        question: '画面是否出现异常白闪、黑闪或非预期的亮度突跳？',
      });
    } else if (!hasWhiteFlash) {
      add({
        source: 'flash',
        kind: 'never',
        question: '画面是否出现异常白闪或非预期的亮度突跳？',
      });
    } else if (!hasBlackFlash) {
      add({
        source: 'flash',
        kind: 'never',
        question: '画面是否出现异常黑闪或非预期的暗帧闪断？',
      });
    }
    const hasTransition = questions.some((q) => TRANSITION_QUESTION_RE.test(`${q.source} ${q.question}`));
    if (!hasTransition) {
      add({
        source: 'motion_distortion',
        kind: 'must',
        question: '本镜纯黑过场与转场衔接是否平滑自然，没有转场破绽或画面跳变？',
      });
    }
  }
  // 本镜分镜意图（intentional、做法 C camera）独立加入，既不被纯黑过滤误删，也不顶替既有白闪/黑闪/转场检查
  const shotIntentIds = [];
  for (const q of contractVisionQuestions(intentContractItems)) {
    if (moment) {
      q.question = `${moment}。只判原文中这一刻应出现的部分，若只写其他时刻可答不适用。${q.question}`;
      q.allow_not_applicable = true;
    }
    shotIntentIds.push(add(q).id);
  }
  for (const { cut, file } of seamFiles) {
    add({
      source: 'seams', kind: 'record', cut, file,
      question: `对照 ${file}（上镜末帧｜下镜首帧），主体位置和动作是否连续？只记录，连续填 true，不连续填 false，items 留空，note 写依据。`,
    });
  }
  if (endpointFiles.length) {
    add({
      source: 'endpoints', kind: 'record',
      question: `对照 ${endpointFiles.join('、')}（分镜图｜出片对应帧｜差异热图），构图和主体位置是否一致？只记录，一致填 true，不一致填 false，items 留空，note 按图名写依据。`,
    });
  }
  const rules = [...BASE_RULES.slice(0, -1), formatShotIntentRule(shotIntentIds), BASE_RULES.at(-1), ...extraRules];
  const scopedIds = [...contractScopedIds, ...(moment ? shotIntentIds : [])];
  if (scopeContract) {
    rules.push(`本刻已签分镜参考图（${momentRef}）只用来判这一刻该出现什么，不是待验图，不用抄编号、不用作答。`);
  }
  if (moment && scopedIds.length) {
    const refBasis = scopeContract ? `且已对照本刻已签分镜参考图（${momentRef}）` : '';
    rules.push(`仅 ${scopedIds.join('、')} 按${moment}判。原文只写其他时刻${refBasis}且此刻不该出现时，填 applicable: false、pass: true、items: []。这表示不适用，不计通过。全片角色设计题涉及本镜 target_characters 以外的人物时，不得把它强归到另一时刻，按题里的在场条件正常判断，不得虚构全片角色归属。其他情况省略 applicable，照常判断。`);
    rules.push('保留 choice_version: 1。不适用时填 basis 对象，只从本题 choices 选编号：sentence_id 选一个句子，moment_id 选其他时刻编号（仅限本镜所列的另一时刻）。意图题只填这两项。契约题另填 reference_id 选本刻参考图，object_ids 数组至少选一个属于该句的缺席对象。只选与所选句子、另一时刻和本刻参考图编号相符的选项。没有对象名称的句子须明确选择“本刻已签参考图画面”编号。note 不用引用原文。');
  }
  const vocabulary = objectVocabulary(shot, targetCharacters);
  const originals = new Map([...contractItems, ...intentContractItems].filter(Boolean).map(item => [item.id, item]));
  for (const q of questions) {
    const item = originals.get(q.source);
    const original = item?.[SHOT_INTENT_ITEM] ? item.text
      : [item?.text, item?.question].filter(Boolean).join('\n') || q.question;
    const signed = contractScopedIds.includes(q.id);
    const files = signed ? [momentRef]
      : q.source === 'endpoints' ? endpointFiles : programQuestions.filter(p => p.source === q.source && p.reference).map(p => p.reference);
    q.choices = questionChoices(`${packId}:${q.id}:`, original, Array.isArray(nodes) ? nodes : [], scoped ? nodes[index] : null, files, vocabulary, signed);
  }
  return {
    schema: VISION_SCHEMA,
    pack_id: packId,
    kind,
    rules,
    defect_types: defectVocabulary(),
    ...(targetCharacters.length ? { target_characters: targetCharacters } : {}),
    ...(characterReferences.length ? { character_references: characterReferences } : {}),
    ...(scopeContract ? { moment_reference: momentRef } : {}),
    items: items.map((it) => ({ id: it.id, files: it.files, ...(it.page ? { page: it.page } : {}) })),
    questions,
    answer_format: {
      choice_version: 1,
      schema: VISION_SCHEMA,
      pack_id: packId,
      items: [
        {
          id: items[0]?.id || 'P01',
          code: '<该条目白边上的 4 位编号>',
          hands: [{ where: '整图左下，孩子的右手', fingers: 5, note: '' }],
          defects: [{ type: 'hands_count', where: '<哪张图、什么位置>', note: '<一两句理由>' }],
          pass: true,
        },
      ],
      answers: questions.map((q) => ({ id: q.id, pass: true, items: [], note: '<依据：条目和图名>' })),
    },
  };
}

// ---------------------------------------------------------------------------
// 出包
// ---------------------------------------------------------------------------

// 一个条目：整图加 4 张放大图，5 张同一编号。
function writeImageItem(packDir, itemId, img, code) {
  const files = [];
  const tiles = [fitLong(img), ...quadCrops(img).map((q) => fitLong(q))];
  tiles.forEach((tile, t) => {
    const name = `${itemId}-${t}.png`;
    writePng(join(packDir, name), frameWithCode(tile, code));
    files.push(name);
  });
  return files;
}

function writeTiledPage(packDir, pageName, tiles) {
  const { pageCols, pageRows, pageTile } = LAYOUT;
  const framed = tiles.map(({ img, code }) => frameWithCode(fitLong(img, pageTile), code));
  const cellW = Math.max(...framed.map((f) => f.width));
  const cellH = Math.max(...framed.map((f) => f.height));
  const rows = Math.min(pageRows, Math.ceil(framed.length / pageCols));
  const page = createImage(cellW * pageCols, cellH * rows, 255);
  framed.forEach((f, i) => {
    pasteImage(page, f, (i % pageCols) * cellW, Math.floor(i / pageCols) * cellH);
  });
  writePng(join(packDir, pageName), page);
  return pageName;
}

export function shotSuite(shot, film, black) {
  if (shot.hands_visible) return 'hands';
  if (shotHasCharacters(shot)) return likenessSuiteForFilm(film);
  if (['typography', 'title_card'].includes(shot.shot_type) || shot.title_card === true) return 'typography';
  if (shot.props?.length) return 'props';
  return black ? 'typography' : 'spatial';
}

export function selectCanary(libDir, { suite, strict, modern, exclude = [] } = {}) {
  const manifest = readManifest(libDir);
  const suites = suite ? [suite] : Object.keys(manifest.suites || {});
  const candidates = [];
  let skippedPaused = 0;
  for (const name of suites) {
    const s = manifest.suites?.[name];
    if (!s) continue;
    const cfg = suiteConfig(name, s);
    if (cfg.kind !== 'vision' || !cfg.defect) continue;
    if (!suite && s.pair_version) continue;
    const defect = defectIdOf(cfg.defect);
    const items = activeItems(s);
    if (strict) {
      const entry = readTrust(libDir).suites[name];
      if ((!modern && entry?.status !== 'trusted') || !qualifiedRoutes(entry, s, items, { modern }) ||
          defect !== suiteConfig(name).defect)
        throw new VsError(2, 'CANARY_UNTRUSTED', (modern ? 'Muse 未通过专项考卷：' : '专项考卷未通过双路认证：') + name);
    }
    const pausedIds = pausedCanaryItemIds(libDir, name);
    for (const item of items) {
      if (item.split === 'holdout') continue;
      if (item.answer?.has_defect !== true) continue;
      if (pausedIds.has(item.id)) {
        skippedPaused += 1;
        continue;
      }
      if (exclude.includes(item.sha256)) continue;
      const abs = manifestItemPath(libDir, item);
      if (!existsSync(abs)) continue;
      if ((strict || s.pair_version) && sha256File(abs) !== item.sha256) continue;
      candidates.push({ suite: name, defect, item, abs });
    }
  }
  if (candidates.length === 0) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'NO_CANARY',
      `资料库考卷里没有可用的对照图（需要看图题里答案为「有问题」且未停抽、文件存在的题目${suite ? `，考卷 ${suite}` : ''}${skippedPaused > 0 ? `；另有 ${skippedPaused} 道已停抽待主控复核` : ''}）`,
    );
  }
  return candidates[randomInt(0, candidates.length)];
}

function resolveShotInputs(filmDir, shotId, kind, explicit) {
  if (explicit && explicit.length > 0) return explicit.map((p) => resolve(p));
  const orders = readOrders(filmDir);
  const stepOk = (step) => {
    const st = String(step || '');
    if (kind === 'keyframe') return ['gen', 'keyframe'].includes(st) || st.startsWith('polish') || st.startsWith('upscale');
    // render_preview 是预览 PNG，不是视频；trim 是视频单片段按契约帧数裁出的派生片段（order trim）
    return st === 'video' || st === 'render' || st === 'trim';
  };
  const collects = orders.filter(
    (o) =>
      o.shot === shotId &&
      ['collect', 'import', 'render', ...(kind === 'keyframe' ? [] : ['trim'])].includes(o.source) &&
      stepOk(o.step) &&
      Array.isArray(o.files) &&
      o.files.length > 0,
  );
  const last = collects[collects.length - 1];
  if (!last) {
    throw new VsError(
      EXIT_CODES.ERROR,
      'MISSING_INPUT',
      `镜头 ${shotId} 找不到已收取的${kind === 'keyframe' ? '关键帧' : '视频'}，请用 ${kind === 'keyframe' ? '--image' : '--video'} 指定`,
    );
  }
  return last.files.map((f) => resolve(filmDir, f.path));
}

function readProgramReport(filmDir, shotId, attempt) {
  const p = join(resolve(filmDir), 'qc', shotId, `v${attempt}`, 'program.json');
  if (!existsSync(p)) return null;
  const data = readJsonFile(p, '程序检查 program.json');
  if (data?.shot !== shotId || data.attempt !== attempt) return null;
  return { path: p, data };
}

function cameraMoveRange(shot, frameCount) {
  const cm = shot?.camera_move;
  if (!cm) return null;
  if (Array.isArray(cm?.frames) && cm.frames.length === 2) {
    return [Math.max(0, Number(cm.frames[0])), Math.min(frameCount - 1, Number(cm.frames[1]))];
  }
  return [0, frameCount - 1];
}

// 视频抽帧规则（方案 Step 7）：可疑帧全收；每 6 帧 1 帧；hands_visible 每 12 帧加 2×2 放大；有镜头运动的运动段每 4 帧 1 张。
export function selectVideoFrames({ frameCount, suspicious = [], handsVisible = false, moveRange = null }) {
  const frames = new Map();
  const mark = (f, reason) => {
    if (!Number.isInteger(f) || f < 0 || f >= frameCount) return;
    const entry = frames.get(f) || { frame: f, reasons: new Set(), zoom: false };
    entry.reasons.add(reason);
    frames.set(f, entry);
    return entry;
  };
  for (const f of suspicious) mark(Number(f), 'suspicious');
  for (let f = 0; f < frameCount; f += 6) mark(f, 'every6');
  if (handsVisible) {
    for (let f = 0; f < frameCount; f += 12) {
      const e = mark(f, 'hands12');
      if (e) e.zoom = true;
    }
  }
  if (moveRange) {
    for (let f = moveRange[0]; f <= moveRange[1]; f += 4) mark(f, 'move4');
  }
  return [...frames.values()]
    .sort((a, b) => a.frame - b.frame)
    .map((e) => ({ frame: e.frame, reasons: [...e.reasons].sort(), zoom: e.zoom }));
}

export function transitionFrames({ frameCount, fps, cuts = [], windowSec = 0.5 }) {
  const half = Math.ceil(windowSec * fps);
  const set = new Set();
  for (const c of cuts) {
    for (let f = c - half; f < c + half; f += 1) if (f >= 0 && f < frameCount) set.add(f);
  }
  return [...set].sort((a, b) => a - b).map((f) => ({ frame: f, reasons: ['transition'], zoom: false }));
}

function writeSeamImages(stageDir, dir, decoded, inputs, items) {
  const check = readAssembleCheckForMaster(dir, { inputs, items });
  const files = [];
  if (!check.valid || !Array.isArray(check.data.cut_points)) return files;
  check.data.cut_points.forEach((point, index) => {
    if (point?.seam?.same_scene !== true || !Number.isInteger(point.frame) ||
        point.frame < 1 || point.frame >= decoded.frameCount) return;
    const cut = index + 1;
    const file = `reference-cut-${cut}.png`;
    const pair = createImage(decoded.width * 2, decoded.height);
    pasteImage(pair, frameImage(decoded, point.frame - 1), 0, 0);
    pasteImage(pair, frameImage(decoded, point.frame), decoded.width, 0);
    writePng(join(stageDir, file), pair);
    files.push({ cut, file });
  });
  return files;
}

function endpointTriptych(ref, actual) {
  const { width, height } = actual;
  const heat = createImage(width, height, 0);
  for (let i = 0; i < heat.data.length; i += 3) {
    let delta = 0;
    for (let c = i; c < i + 3; c++) delta += Math.abs(actual.data[c] - ref.data[c]);
    heat.data[i] = Math.min(255, delta);
    heat.data[i + 1] = Math.max(0, Math.min(255, delta - 255));
  }
  const strip = createImage(width * 3, height);
  [ref, actual, heat].forEach((img, i) => pasteImage(strip, img, width * i, 0));
  return strip;
}

function writeEndpointImages(stageDir, dir, contract, decoded, program, input) {
  const files = [];
  if (program?.input?.sha256 !== input.sha256) return files;
  for (const side of ['first', 'last']) {
    const match = program.endpoints?.[side];
    const image = side === 'first' ? contract.targets?.hero_image
      : contract.frames === 'first_last' && contract.targets?.last_image;
    if (!image || match?.image !== image || !Number.isInteger(match.best_frame) ||
        match.best_frame < 0 || match.best_frame >= decoded.frameCount) continue;
    const path = resolve(dir, image);
    if (!existsSync(path) || sha256File(path) !== match.sha256) continue;
    const actual = frameImage(decoded, match.best_frame);
    const ref = endpointReference(path, actual.width, actual.height);
    const name = `reference-endpoint-${side}.png`;
    writePng(join(stageDir, name), endpointTriptych(ref, actual));
    files.push(name);
  }
  return files;
}

function frameImage(decoded, f) {
  const start = f * decoded.frameBytes;
  return {
    width: decoded.width,
    height: decoded.height,
    data: decoded.buffer.slice(start, start + decoded.frameBytes),
  };
}

function readOldPackId(keyPath) {
  if (!existsSync(keyPath)) return null;
  try {
    const id = JSON.parse(readFileSync(keyPath, 'utf8'))?.pack_id;
    return typeof id === 'string' && /^[A-Za-z0-9_-]+$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

// 把这一次（v<N>）的 report.json、vision-records.jsonl、vision-*.json 挪进 superseded/<旧包号>/。
function supersedeAttemptRecords(aDir, oldPackId) {
  if (!existsSync(aDir)) return null;
  const names = readdirSync(aDir).filter((n) => n === 'report.json' || n === 'vision-records.jsonl' || /^vision-\d+\.json$/.test(n));
  if (names.length === 0) return null;
  const base = join(aDir, 'superseded', oldPackId || 'unknown');
  let target = base;
  for (let i = 2; existsSync(target); i += 1) target = `${base}-${i}`;
  mkdirSync(target, { recursive: true });
  for (const n of names) renameSync(join(aDir, n), join(target, n));
  return { dir: relative(aDir, target).split(sep).join('/'), files: names.sort() };
}

function verifyReference(expected, recorded) {
  if (!recorded || ['endpoint', 'source', 'sha256', 'approved_file', 'approved_sha256']
    .some(field => recorded[field] !== expected?.[field])) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'REFERENCE_MISMATCH', '程序检查参考图指纹与当前契约不一致');
  }
}

const SIGNED_MOMENT_REF = Symbol('video-studio.signed-moment-ref');

function isSignedProgramReference(ref, side, program) {
  if (!ref || !program) return false;
  if (ref.endpoint !== side || !ref.source || !ref.sha256) return false;
  if (!ref.approved_file || !ref.approved_sha256) return false;
  if (program.endpoint !== side) return false;
  const rec = program.reference;
  if (!rec || typeof rec !== 'object') return false;
  return ['endpoint', 'source', 'sha256', 'approved_file', 'approved_sha256'].every(
    (field) => rec[field] === ref[field],
  );
}

function packBinding(dir, shot, kind, endpoint, inputs, program) {
  const dual = hasLastReference(shot);
  if (kind === 'keyframe') {
    const side = resolveFrameEndpoint({
      orders:readOrders(dir), shotId:shot.id, endpoint, inputs, dual,
      reuseCheck: { dir, shot, program },
    });
    const stats = program?.checks?.ref_stats;
    if ((dual && program && !program.endpoint) || [program, stats].some(r => r && 'endpoint' in r && r.endpoint !== side)) {
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'ENDPOINT_MISMATCH', '程序检查与盲包端点不一致');
    }
    if (program?.input && 'sha256' in program.input && inputs.some(i => i.sha256 !== program.input.sha256)) {
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'PROGRAM_INPUT_MISMATCH', '输入图与程序检查不一致');
    }
    const ref = frameReference(dir, shot, side, { optional:!dual });
    if (program && (dual || 'reference' in program)) verifyReference(ref, program.reference);
    if (stats && 'reference' in stats) verifyReference(ref, stats.reference);
    const out = { endpoint:side, ...(ref && { reference:{ endpoint:side, source:ref.source, source_sha256:ref.sha256 } }) };
    if (isSignedProgramReference(ref, side, program)) {
      Object.defineProperty(out, SIGNED_MOMENT_REF, { value: ref });
    }
    return out;
  }
  if (kind === 'video' && dual && shot.targets.hero_image) {
    const references = ['first','last'].map(side => frameReference(dir, shot, side));
    if (!program) return { references };
    references.forEach((ref, i) => {
      verifyReference(ref, program.checks?.ref_stats?.references?.[i]);
      if (program?.references) verifyReference(ref, program.references[i]);
    });
    return { references };
  }
  return {};
}

function referencePair(dir, references) {
  const [a, b] = references.map(ref => fitLong(loadImage(resolve(dir, ref.source))));
  const pair = createImage(a.width + b.width, Math.max(a.height, b.height));
  pasteImage(pair, a, 0, 0);
  pasteImage(pair, b, a.width, 0);
  return pair;
}

// 导出给就绪检查复用的特写对照图判据，与 buildQcPack 内部保持完全一致。
export function checkShotFaceReferences(
  filmDir,
  shot,
  { film: filmOpt, bible: bibleOpt, libDir, manifest, onCharacterError, env = process.env, configPath } = {},
) {
  const dir = resolve(filmDir);
  const film = filmOpt ?? readFilm(dir);
  const bible = bibleOpt !== undefined ? bibleOpt : (loadBible(dir, film, { env, configPath })?.data || null);
  const rawShotChars = Array.isArray(shot?.characters) ? shot.characters : null;
  const targetCharacters = [];
  if (rawShotChars && rawShotChars.length > 0) {
    const seenCharIds = new Set();
    for (const rawChar of rawShotChars) {
      let resolvedChar;
      try {
        resolvedChar = resolveFilmCharacter(dir, rawChar, { film, bible, env, configPath });
      } catch (error) {
        if (!onCharacterError || !(error instanceof VsError) || error.exitCode === EXIT_CODES.ERROR) throw error;
        onCharacterError(error);
        continue;
      }
      if (seenCharIds.has(resolvedChar.id)) continue;
      seenCharIds.add(resolvedChar.id);
      targetCharacters.push(resolvedChar);
    }
    if (shot.face_closeup) {
      // 与像本人考卷使用同一组独立对照图：按同系列考卷的活跃考题剔除同源图，确保同名对照图在考卷和正式验片指向同一张图。
      const lib = resolveVideoLibraryDir({ libDir, env, configPath });
      const likenessSuite = likenessSuiteForFilm(film);
      const manifestSuite = (manifest ?? readManifest(lib)).suites?.[likenessSuite];
      const { excludeShas, excludeFiles } = manifestSuite
        ? collectExamExclusions(lib, activeItems(manifestSuite))
        : { excludeShas: [], excludeFiles: [] };
      const batchResolved = resolveCharacterReferencesBatch(
        dir,
        targetCharacters.map((c) => c.id),
        { film, bible, env, configPath, excludeShas, excludeFiles },
      );
      const missing = batchResolved
        .filter((entry) => entry.refs.length === 0)
        .map((entry) => ({
          character: entry.character,
          code: entry.total_registered > 0 ? 'NO_INDEPENDENT_REFERENCE' : 'NO_CHARACTER_REFERENCE',
          total_registered: entry.total_registered,
          excluded_count: entry.excluded_count,
        }));
      return {
        ok: missing.length === 0,
        targetCharacters,
        resolvedFaceRefs: batchResolved,
        missing,
        unspecifiedCharacters: false,
      };
    }
    return {
      ok: true,
      targetCharacters,
      resolvedFaceRefs: [],
      missing: [],
      unspecifiedCharacters: false,
    };
  }
  if (shot?.face_closeup && rawShotChars && rawShotChars.length === 0) {
    return {
      ok: false,
      targetCharacters: [],
      resolvedFaceRefs: [],
      missing: [],
      unspecifiedCharacters: true,
    };
  }
  return {
    ok: true,
    targetCharacters: [],
    resolvedFaceRefs: [],
    missing: [],
    unspecifiedCharacters: false,
  };
}

export function buildQcPack({
  filmDir,
  shotId,
  attempt,
  kind,
  images = [],
  endpoint,
  video,
  cuts = [],
  canarySuite,
  stage = DEFAULT_QC_STAGE,
  noProgram,
  force = false,
  env = process.env,
  configPath,
} = {}) {
  checkEndpointOption(endpoint, kind);
  if (!filmDir) throw new VsError(EXIT_CODES.ERROR, 'MISSING_FILM', 'qc pack 需要 --film');
  if (!QC_STAGES.includes(stage)) {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_STAGE', `--stage 只能是 ${QC_STAGES.join('|')}`);
  }
  if (!shotId) throw new VsError(EXIT_CODES.ERROR, 'MISSING_SHOT', 'qc pack 需要 --shot');
  if (!VALID_PACK_KINDS.includes(kind)) {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_KIND', `--kind 只能是 ${VALID_PACK_KINDS.join('|')}`);
  }
  const att = Number(attempt);
  if (!Number.isInteger(att) || att < 1) {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_ATTEMPT', '--attempt 必须是正整数');
  }
  const dir = resolve(filmDir);
  const shot = findShot(readShots(dir), safeSegment(shotId, '镜头号'));
  const libDir = resolveVideoLibraryDir({ env, configPath });
  const contract = buildShotContract(dir, shotId, { env, configPath, strictIntentIds: true });

  const packDir = join(dir, 'qc', shotId, `v${att}`, 'pack');
  const keyDir = shotKeyDir(libDir, dir, shotId, att);
  const keyPath = join(keyDir, 'key.json');
  assertPackOutsideKeys(packDir, libDir);
  const reportPath = join(dirname(packDir), 'report.json');
  if (existsSync(packDir) || existsSync(keyPath) || existsSync(reportPath)) {
    if (!force) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'PACK_EXISTS',
        `这一镜第 ${att} 次的验片包或报告已存在：${packDir}（确认重出请加 --force，旧包作废）`,
      );
    }
  }

  const packId = newPackId();
  // 本次的程序检查结果：视频取可疑帧；有看图确认题时变成题目，亮度冷暖题附本镜参考帧作对照
  const programReport = readProgramReport(dir, shotId, att);
  const exception = {};
  if (kind !== 'transition' && !programReport) {
    if (typeof noProgram !== 'string' || !noProgram.trim()) {
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'MISSING_PROGRAM',
        `${shotId} 第 ${att} 次缺少 program.json，请先运行 qc-program，例外请用 --no-program <原因>`);
    }
    exception.no_program_reason = noProgram.trim();
  }
  const inputs = [];
  const entries = []; // { kind: 'input'|'canary', img?, frame?, zoom, input_index }
  let decodedVideo = null;

  if (kind === 'keyframe') {
    const files = resolveShotInputs(dir, shotId, kind, images);
    files.forEach((f, i) => {
      inputs.push({ file: relative(dir, f).split(sep).join('/'), sha256: sha256File(f) });
      entries.push({ source: 'input', input_index: i, img: loadImage(f), zoom: true });
    });
  } else {
    const files = resolveShotInputs(dir, shotId, kind, video ? [video] : []);
    if (files.length !== 1) {
      throw new VsError(EXIT_CODES.ERROR, 'MISSING_INPUT', '视频验片包一次只收 1 段视频（--video）');
    }
    const decoded = decodeFramesRgb(files[0], { width: 640 });
    decodedVideo = decoded;
    inputs.push({ file: relative(dir, files[0]).split(sep).join('/'), sha256: sha256File(files[0]) });
    let picks;
    if (kind === 'video') {
      picks = selectVideoFrames({
        frameCount: decoded.frameCount,
        suspicious: programReport?.data?.suspicious_frames || [],
        handsVisible: Boolean(shot.hands_visible),
        moveRange: cameraMoveRange(shot, decoded.frameCount),
      });
    } else {
      if (!cuts.length) throw new VsError(EXIT_CODES.ERROR, 'MISSING_CUTS', '交接窗口验片包需要 --cuts <帧号,…>');
      picks = transitionFrames({ frameCount: decoded.frameCount, fps: decoded.fps, cuts });
      if (picks.length === 0) {
        throw new VsError(
          EXIT_CODES.CHECK_FAILED,
          'EMPTY_TRANSITION_WINDOW',
          '交接窗口未抽到任何帧：请检查 --cuts 是否落在母版总帧数范围内',
          { cuts, frame_count: decoded.frameCount },
        );
      }
    }
    for (const p of picks) {
      entries.push({
        source: 'input',
        input_index: 0,
        frame: p.frame,
        reasons: p.reasons,
        zoom: p.zoom,
        img: frameImage(decoded, p.frame),
      });
    }
  }

  const pureBlackNoChar = isPureBlackNoCharacterShot({
    kind,
    shot,
    inputImages: entries.map((e) => e.img),
    decodedVideo: kind === 'video' ? decodedVideo : null,
  });
  const binding = packBinding(dir, shot, kind, endpoint, inputs, programReport?.data);
  const heroRel = binding.reference?.source ?? (kind === 'video' ? shot.targets?.hero_image : null);
  const heroAbs = heroRel ? resolve(dir, heroRel) : null;
  const hasRefStatsQuestion =
    !pureBlackNoChar && (programReport?.data?.vision_questions || []).some((q) => q?.id === 'ref_stats');
  const referenceName = hasRefStatsQuestion && heroAbs && existsSync(heroAbs) ? 'reference-ref_stats.png' : null;
  const programQuestions = programVisionQuestions(programReport?.data, { referenceFile: referenceName }).filter(
    (q) => !(pureBlackNoChar && q.program_question_id === 'ref_stats'),
  );

  // 对照图：从考卷「有问题」的看图题里抽 1 张，插在随机位置，包里不标是哪张。
  const film = readFilm(dir);
  const bible = loadBible(dir, film, { env, configPath })?.data || null;
  let targetCharacters = [];
  let resolvedFaceRefs = [];
  if (!pureBlackNoChar && kind !== 'transition') {
    const faceCheck = checkShotFaceReferences(dir, shot, { film, bible, libDir, env, configPath });
    targetCharacters = faceCheck.targetCharacters;
    resolvedFaceRefs = faceCheck.resolvedFaceRefs;
    if (faceCheck.unspecifiedCharacters) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'NO_CHARACTER_REFERENCE',
        `脸部特写镜头 ${shot.id} 未指定目标角色，缺少角色对照图`,
        { shot: shot.id, characters: [] },
      );
    }
    if (faceCheck.missing.length > 0) {
      const missingChars = faceCheck.missing.map((item) => item.character);
      const labels = missingChars.map((c) => (c.name && c.name !== c.id ? `${c.id}（${c.name}）` : c.id));
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'NO_CHARACTER_REFERENCE',
        `脸部特写镜头 ${shot.id} 的目标角色缺少已登记参考图：${labels.join('、')}`,
        { shot: shot.id, characters: missingChars },
      );
    }
  }
  const strict = Object.hasOwn(film, 'canary_version');
  const suite = strict ? shotSuite(shot, film, pureBlackNoChar)
    : canarySuite || (kind === 'keyframe' ? 'hands' : undefined);
  if (!strict) console.error('旧片沿用原对照题规则，film.json 加 canary_version=1 可切换。');
  if (strict && canarySuite && normalizeSuiteName(canarySuite) !== suite)
    throw new VsError(3, 'CANARY_CATEGORY_MISMATCH', '本镜只能使用 ' + suite);
  let canary;
  try {
    if (strict && film.canary_version !== 1) throw new VsError(2, 'UNSUPPORTED_CANARY_VERSION', '未知对照题版本');
    canary = selectCanary(libDir, { suite, strict, modern: hasProduction(dir, { env, configPath, preserveLegacyDualQc: true }), exclude: inputs.map(i => i.sha256) });
  } catch (err) {
    if (!strict || !(err instanceof VsError)) throw err;
    const reason = suite + ' 专项对照题不可用，转人工：' + err.message;
    if (!existsSync(keyPath) && !existsSync(reportPath)) {
      mkdirSync(attemptDir(dir, shotId, att), { recursive: true });
      const report = { schema: REPORT_SCHEMA, shot: shotId, kind, attempt: att, valid: false,
        result: 'needs_human', reason, needs_human: ['canary'], defects: [],
        needs_human_detail: [{ item: 'canary', reason, crops: [] }], recorded_at: new Date().toISOString() };
      writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
    }
    throw new VsError(2, err.ruleCode, reason);
  }
  const canaryImg = loadImage(canary.abs, { crop: canary.item.prep?.crop });
  const canaryEntry = {
    source: 'canary',
    img: canaryImg,
    zoom: kind === 'keyframe' || entries.some((e) => e.zoom),
  };
  let ordered;
  if (kind === 'keyframe') {
    ordered = shuffle([...entries, canaryEntry]);
  } else {
    const at = randomInt(0, entries.length + 1);
    ordered = [...entries.slice(0, at), canaryEntry, ...entries.slice(at)];
  }

  // 先写进同级临时目录，全部写完再替换旧包；任一步出错都清掉临时目录，不留半个包、不动旧包。
  const stageDir = `${packDir}.tmp-${packId}`;
  rmSync(stageDir, { recursive: true, force: true });
  mkdirSync(stageDir, { recursive: true });
  let key;
  const keyTmp = `${keyPath}.tmp-${packId}`;
  const oldPackId = force ? readOldPackId(keyPath) : null;
  let superseded = null;
  try {
    const codes = newCodes(ordered.length);
    const keyItems = [];
    const questionItems = [];
    const prefix = kind === 'keyframe' ? 'P' : 'F';
    const width = String(ordered.length).length < 2 ? 2 : String(ordered.length).length;
    const pageTiles = [];
    let page = 0;
    ordered.forEach((entry, i) => {
      const id = `${prefix}${String(i + 1).padStart(width, '0')}`;
      const code = codes[i];
      let files = [];
      let pageName = null;
      if (kind === 'keyframe') {
        files = writeImageItem(stageDir, id, entry.img, code);
      } else {
        pageTiles.push({ img: entry.img, code });
        pageName = `page-${String(page + 1).padStart(2, '0')}.png`;
        if (entry.zoom) {
          quadCrops(entry.img).forEach((q, t) => {
            const name = `${id}-${t + 1}.png`;
            writePng(join(stageDir, name), frameWithCode(fitLong(q), code));
            files.push(name);
          });
        }
        if (pageTiles.length === LAYOUT.pageCols * LAYOUT.pageRows || i === ordered.length - 1) {
          writeTiledPage(stageDir, pageName, pageTiles.splice(0));
          page += 1;
        }
      }
      const qItem = { id, files, page: pageName ? { file: pageName, slot: (i % 6) + 1 } : undefined };
      questionItems.push(qItem);
      keyItems.push({
        id,
        code,
        source: entry.source,
        ...(entry.source === 'input'
          ? { input_index: entry.input_index, ...(entry.frame !== undefined ? { frame: entry.frame, reasons: entry.reasons } : {}) }
          : {
              canary: {
                suite: canary.suite,
                exam_item: canary.item.id,
                file_sha256: canary.item.sha256,
                defect: canary.defect,
              },
            }),
        files,
        ...(pageName ? { page: pageName } : {}),
      });
    });

    const suspiciousIds = keyItems
      .filter((k) => k.source === 'input' && Array.isArray(k.reasons) && k.reasons.includes('suspicious'))
      .map((k) => k.id);
    const pageRule =
      kind === 'keyframe'
        ? ['每个条目 5 张图：<条目>-0.png 是整图，<条目>-1 到 -4 是同一张图放大的四块（1 左上、2 右上、3 左下、4 右下，相邻有重叠）。']
        : [
            '每页 page-XX.png 按从左到右、从上到下放 6 格（slot 1–6），每格一个条目，格子上方白边印该条目的编号；条目按时间顺序排列。',
            '带 <条目>-1 到 -4 的条目另有 2×2 放大图，编号与该格相同。',
          ];
    const writtenCharRefs = resolvedFaceRefs.length
      ? writeCharacterReferenceFiles(stageDir, resolvedFaceRefs, cropReferencePng)
      : null;
    const endpointFiles = kind === 'video'
      ? writeEndpointImages(stageDir, dir, contract, decodedVideo, programReport?.data, inputs[0]) : [];
    const signedMomentRef = binding[SIGNED_MOMENT_REF] || null;
    const momentRefName =
      kind === 'keyframe' &&
      ['first', 'last'].includes(binding.endpoint) &&
      Array.isArray(shot?.source_nodes) &&
      shot.source_nodes.length >= 2 &&
      signedMomentRef &&
      binding.reference &&
      binding.reference.endpoint === binding.endpoint &&
      heroAbs &&
      existsSync(heroAbs)
        ? `reference-storyboard-${binding.endpoint}.png`
        : null;
    const questions = buildQuestions({
      packId,
      kind,
      endpoint: binding.endpoint,
      items: questionItems,
      contract,
      shot,
      suspiciousItems: suspiciousIds,
      programQuestions,
      endpointFiles,
      seamFiles: kind === 'transition' ? writeSeamImages(stageDir, dir, decodedVideo, inputs, keyItems) : [],
      extraRules: writtenCharRefs ? [...pageRule, CHARACTER_REF_RULE] : pageRule,
      pureBlackNoCharacter: pureBlackNoChar,
      targetCharacters,
      characterReferences: writtenCharRefs?.packEntries || [],
      packRefFilesByCharId: writtenCharRefs?.byCharacterId || null,
      allPackRefFiles: writtenCharRefs?.allFiles || [],
      momentReference: momentRefName,
      film,
      bible,
    });
    const scoped = questions.questions.filter((q) => q.allow_not_applicable);
    const effectiveBaseItems = writtenCharRefs?.byCharacterId
      ? rewriteDesignItemsForPack(
          contract.items.filter((item) => item && item[SHOT_INTENT_ITEM] !== true),
          film,
          bible,
          writtenCharRefs.byCharacterId,
          writtenCharRefs.allFiles,
        )
      : contract.items.filter((item) => item && item[SHOT_INTENT_ITEM] !== true);
    const scopedItemById = new Map(effectiveBaseItems.map((item) => [item.id, item]));
    for (const item of contract.items) {
      if (item?.[SHOT_INTENT_ITEM]) scopedItemById.set(item.id, item);
    }
    const scopedTextOf = (source) => {
      const item = scopedItemById.get(source);
      if (!item) return undefined;
      if (item[SHOT_INTENT_ITEM]) return item.text;
      const parts = [item.text, item.question].filter((s) => typeof s === 'string' && s.trim());
      return [...new Set(parts)].join('\n');
    };
    const contractScopedIds = scoped
      .filter((q) => !scopedItemById.get(q.source)?.[SHOT_INTENT_ITEM])
      .map((q) => q.id);
    const seamQuestions = questions.questions.filter(q => q.kind === 'record' && q.source === 'seams');
    let referenceSha = null;
    if (momentRefName) {
      const momentRefPath = join(stageDir, momentRefName);
      writePng(momentRefPath, fitLong(loadImage(heroAbs)));
      const momentRefSha = sha256File(momentRefPath);
      Object.assign(binding.reference, {
        approved_file: signedMomentRef.approved_file,
        approved_sha256: signedMomentRef.approved_sha256,
        pack_file: momentRefName,
        pack_sha256: momentRefSha,
      });
    }
    if (referenceName) {
      const refPath = join(stageDir, referenceName);
      writePng(refPath, binding.references ? referencePair(dir, binding.references) : fitLong(loadImage(heroAbs)));
      referenceSha = sha256File(refPath);
      if (binding.reference && !momentRefName) {
        Object.assign(binding.reference, { pack_file: referenceName, pack_sha256: referenceSha });
      }
    }
    const questionsBuf = Buffer.from(`${JSON.stringify(questions, null, 2)}\n`, 'utf8');
    writeFileSync(join(stageDir, 'questions.json'), questionsBuf);
    const packModern = hasProduction(dir, { env, configPath, preserveLegacyDualQc: true });
    const packPolicy = packModern ? null : loadQcPolicy(dir, { env, configPath });
    key = {
      schema: 1,
      type: 'qc',
      ...binding,
      pack_id: packId,
      film: filmKey(dir),
      shot: shotId,
      attempt: att,
      kind,
      stage,
      required_routes: packModern ? ['video-qc-b'] : requiredQcRoutes(shot, stage, packPolicy),
      ...(pureBlackNoChar ? { pure_black_transition: true } : {}),
      ...(targetCharacters.length ? { target_characters: targetCharacters } : {}),
      ...(writtenCharRefs?.keyEntries?.length ? { character_references: writtenCharRefs.keyEntries } : {}),
      created_at: new Date().toISOString(),
      pack_dir: relative(dir, packDir).split(sep).join('/'),
      contract_sha256: contract.contract_sha256,
      inputs,
      ...(strict ? { canary_version: 1 } : {}),
      canary: { item_id: keyItems.find((k) => k.source === 'canary').id, ...keyItems.find((k) => k.source === 'canary').canary },
      items: keyItems,
      question_ids: questions.questions.map((q) => q.id),
      ...(scoped.length && { intent_scope: {
        ids: scoped.map(q => q.id),
        choices: Object.fromEntries(scoped.map(q => [q.id, q.choices])),
        nodes: shot.source_nodes,
        text: Object.fromEntries(scoped.map(q => [q.id, scopedTextOf(q.source)])),
        ...(contractScopedIds.length ? { contract_ids: contractScopedIds } : {}),
      } }),
      ...(seamQuestions.length && { seam_questions: seamQuestions.map(({ id, cut, file }) => ({ id, cut, file })) }),
      ...(endpointFiles.length && { endpoint_question: questions.questions.find(q => q.kind === 'record' && q.source === 'endpoints').id }),
      question_sources: Object.fromEntries(questions.questions.map((q) => [q.id, q.source])),
      // 新包要求答「不过」时写出 items（哪些条目不满足），合成结论时据此去掉只因对照图答「不过」的题
      answer_items: true,
      // 程序检查的看图确认题：题号 → program.json 的 vision_questions[].id；合成结论时据此判断这些题是否都已进包作答
      ...exception,
      ...(programReport?.data?.endpoint || programReport?.data?.reference || binding.references
        ? { program_bound:true } : {}),
      program_sha256: programReport ? sha256File(programReport.path) : null,
      program_questions: questions.questions
        .filter((q) => String(q.source || '').startsWith(PROGRAM_VISION_SOURCE_PREFIX))
        .map((q) => {
          const pq = programQuestions.find((x) => x.source === q.source);
          return {
            question_id: q.id,
            program_question_id: pq.program_question_id,
            ...(pq.reference ? { reference: { file: pq.reference, ...(binding.references ? { sources:binding.references } : { source:heroRel }), sha256: referenceSha } } : {}),
          };
        }),
      questions_sha256: sha256Buffer(questionsBuf),
    };
    mkdirSync(keyDir, { recursive: true });
    writeFileSync(keyTmp, `${JSON.stringify(key, null, 2)}\n`, 'utf8');
    // 重出包：先把旧包的报告和验片记录挪走作废，下单门禁不会再读到旧包的 pass
    if (force) superseded = supersedeAttemptRecords(dirname(packDir), oldPackId);
    rmSync(packDir, { recursive: true, force: true });
    renameSync(stageDir, packDir);
    renameSync(keyTmp, keyPath);
  } catch (error) {
    rmSync(stageDir, { recursive: true, force: true });
    rmSync(keyTmp, { force: true });
    throw error;
  }

  return {
    ok: true,
    pack_id: packId,
    ...exception,
    pack_dir: packDir,
    ...(superseded ? { superseded } : {}),
    kind,
    stage,
    required_routes: key.required_routes,
    shot: shotId,
    attempt: att,
    items: key.items.length,
    ...(targetCharacters.length ? { target_characters: targetCharacters } : {}),
    ...(key.character_references ? { character_references: key.character_references.map(({ character, files }) => ({ character, files: files.map((f) => f.file) })) } : {}),
    files: listPackFiles(packDir),
  };
}

export function listPackFiles(packDir) {
  const out = [];
  const walk = (d) => {
    for (const ent of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, ent.name);
      if (ent.isDirectory()) walk(p);
      else out.push(relative(packDir, p).split(sep).join('/'));
    }
  };
  if (existsSync(packDir)) walk(packDir);
  return out.sort();
}

// ---------------------------------------------------------------------------
// 收报告：校验
// ---------------------------------------------------------------------------

function isQwen(value) {
  return String(value ?? '').trim().toLowerCase().split('/').at(-1) === 'qwen4-35b-a3b';
}

export function normalizeModel(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
}

export function isReadbackKnown(value) {
  const v = normalizeModel(value);
  return Boolean(v) && !['unknown', 'none', 'null', 'na', 'routeonly'].includes(v);
}

// 同一类视觉对象可换说法。灯光与反光不能仅凭一个“光”字关联。
const lightSources = ['灯具', '吊灯', '灯光', '照明', '光线', '光源', '灯饰', '灯泡'];
const visualSubjects = [
  ['人物', '人影', '角色', '演员', '主角', '配角', '人群', '行人', '人像'],
  lightSources,
  ['厅堂', '大厅', '室内', '屋内', '房间', '内景'],
  ['桌子', '桌面', '桌上', '茶几'],
];

// 同一个对象可以放在动作前后。“出现重影”没有方位补语，不能像“出现在画面里”一样删掉。
const sceneAction = /出现|入画|出镜|入镜|在场|存在|亮着|亮起|点亮|发光|照射|开启|站立|站着|坐着|围坐|走动/u;
const leadingAction = /^(?:出现|见到|看见|看到|观察到|检测到|发现|拍到|包含|包括|显示|呈现|画出|绘制|展示|描绘)(?:了|过)?/u;
const locationAction = /(?:出现|出镜|入镜|站|坐|挂|悬挂|位|处|停留|照射|落|摆放|放置|分布|聚集|行走|走动)(?:在|于|到)(.+)$/u;

// 相同地点不因“处于/位于/站在”等动词改变判法。按完整词区分环境和对象状态。
function isSpatialComplement(subject, text) {
  const core = text.replace(/(?:当中|之[中内上下]|[里内中上下])$/u, '');
  if (!core || /状态|过程|情况|效果|现象|模式|问题|阶段|程度|条件/u.test(core)) return false;
  // “人物处于红光中”描述环境，“灯光处于红光中”只描述光源颜色。
  const source = lightSources.some((name) => subject.endsWith(name));
  const tone = core.replace(/(?:色调|色光|色|调|光)$/u, '');
  const ambientLight = /^(?:昏暗|暗淡|漆黑|黑暗|光亮|明亮|灰暗|暗黑|阴暗|幽暗|昏黑|暗沉|晦暗|昏蒙蒙)$/u;
  const color = /[明暗亮白灰黑红黄蓝绿紫青橙粉褐棕金银彩冷暖]$/u;
  if (ambientLight.test(tone) || (core.endsWith('光') && color.test(tone))) return !source;
  // 光源的亮度与颜色不因前置程度词而变成地点。房间、草地等仍按最终的地点名词判。
  if (source && color.test(tone)) return false;
  // “流/色/影”也常是环境名词的一部分，只匹配完整的画质词。
  const quality = /(?:闪烁|频闪|过曝|欠曝|熄灭|关闭|开启|不足|重影|变形|噪点|异常|虚化|畸变|偏色|拖影|卡顿|锯齿|破损|穿模|拖尾|残影|色差|朦胧)$/u;
  // 色偏和亮度变化是对对象的评价；“偏黄的草地”则以地点名词结尾。
  const lighting = /^(?:[忽时]明[忽时]暗|[偏过发泛惨变转渐太很较更]?[明暗亮白灰黑红黄蓝绿紫青橙粉褐棕金银彩冷暖]+)$/u;
  // 动作可以换主语、换动词前缀；“移动中”与“运动场中”应走不同分支。
  const motion = /(?:动|走|跑|跳|斜|转|摆|震|颤|抖|扭|飘|晃|扭曲|弯曲|模糊|失焦|虚焦)$/u;
  return !quality.test(core) && !lighting.test(tone) && !motion.test(core);
}

// 引文与说明共用同一套空白处理：保留拉丁字母/数字词之间的单个空格，去掉其余空白，
// 既避免带空格的人名在去空白后失配，也保留英文名字内部的词边界。
function normalizeTextWhitespace(text) {
  return String(text ?? '')
    .trim()
    .replace(/\s+/gu, ' ')
    .replace(/(?<![\p{Script=Latin}\d])\s+|\s+(?![\p{Script=Latin}\d])/gu, '');
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// 含拉丁字母/数字的对象按完整拉丁词段边界比对，避免把 Ada Park 混同为
// Ada Parker、Ada Park Lee、Ada Park-Lee（含 U+2010/U+2011 连字符）或 Anna Ada Park。
const LATIN_NAME_JOINER = '[\\-\\u2010-\\u2013\\u2212\\uFE63\\uFF0D\'\\u2018\\u2019\\u02bc\\u00b7]';
function matchesQuotedTerm(quoted, term) {
  const normalizedQuoted = normalizeTextWhitespace(quoted);
  const normalizedTerm = normalizeTextWhitespace(term);
  if (!normalizedTerm) return false;
  const leftBoundary = /^[\p{Script=Latin}\d]/u.test(normalizedTerm)
    ? `(?<![\\p{Script=Latin}\\d])(?<![\\p{Script=Latin}\\d]${LATIN_NAME_JOINER})(?<![\\p{Script=Latin}] )`
    : '';
  const rightBoundary = /[\p{Script=Latin}\d]$/u.test(normalizedTerm)
    ? `(?![\\p{Script=Latin}\\d])(?!${LATIN_NAME_JOINER}[\\p{Script=Latin}\\d])(?! [\\p{Script=Latin}])`
    : '';
  if (!leftBoundary && !rightBoundary) return normalizedQuoted.includes(normalizedTerm);
  return new RegExp(`${leftBoundary}${escapeRegExp(normalizedTerm)}${rightBoundary}`, 'u').test(normalizedQuoted);
}

// “及”在固定词（如“以及”“涉及”“提及”“波及”“殃及”“遍及”“及时”“及格”“埃及”等）里不拆；
// “以及”由基础连接词分支先拆，避免拆成“以”+“及”。
const BASE_SUBJECT_CONJUNCTION_RE = /以及|并且|[、与或]|(?<!违)和/u;
const JI_CONJUNCTION_RE = /(?<=.+)(?<![以涉普波触提危累顾谈问论言追赶得不无莫埃殃祸企延遍兼侵染咎抢罪连牵惠伤]|(?:^|[之力目眼无手])所)及(?![时早格至第冠笄物龄其])(?=.+)/u;

function missingObject(phrase) {
  const text = phrase.trim().replace(/[了的。！!]+$/u, '').replace(leadingAction, '')
    .replace(/^(?:任何|明显|其他|新的|的)+/u, '').trim();
  const modifier = text.match(sceneAction);
  if (modifier?.index === 0 && text[modifier[0].length] === '的') return text.slice(modifier[0].length + 1).trim();
  const location = text.match(locationAction);
  if (location?.index > 0) {
    const subject = text.slice(0, location.index).trim();
    if (isSpatialComplement(subject, location[1])) return subject;
  }
  if (modifier?.index > 0 && modifier.index + modifier[0].length === text.length) return text.slice(0, modifier.index).trim();
  return text;
}

// 否定句需要指明缺少的对象。只和实际引用的原句比较，不把题面模板当证据。
function namesMissingSubject(object, quoted, { requireQuotedSingleHan = false } = {}) {
  const normalizedQuoted = normalizeTextWhitespace(quoted);
  const subject = missingObject(object);
  if (!subject || /(?:问题|异常|缺陷|瑕疵|错误|故障|偏差)$/u.test(subject)) return false;
  const genericSubject = /^(?:画面|题目|要求|是否|以下|出现|入画|出镜|入镜|任何|没有|内容|分镜|参考|本刻|符合|满足)$/u;
  const core = subject.replace(/^(?:特写|近景|中景|远景|全景|面部|脸部|手部)的?/u, '')
    .replace(/的?(?:面部|脸部|手部|特写|近景|中景|远景|全景)$/u, '');
  // 只接受引文中的对象名称或动作的主语，不从属性描述里截取任意子串。
  if (core !== subject && /^\p{Script=Han}{2,}$/u.test(core) && !genericSubject.test(core)) {
    const named = visualSubjects.some(group => group.some(name => core.endsWith(name)))
      || /(?:[一二三四五六七八九十两]+席|发束|发丝|发辫|头发|衣袖|衣领|衣摆|服饰|眼睛|双手|手指|道具|铜壶|杯子|座椅|窗户|雪山)$/u.test(core);
    for (const phrase of normalizedQuoted.split(/[^\p{Script=Han}]|以及|[与或]/u)) {
      const predicate = phrase.search(sceneAction);
      const location = phrase.search(locationAction);
      const end = [predicate, location].filter(index => index > 0);
      if (end.length && phrase.slice(0, Math.min(...end)).endsWith(core)) return true;
      if (named && phrase.includes(core)) return true;
    }
  }
  // 对象与修饰语分别核对，不能仅因“模糊的人物”含“人物”就认定符合引文。
  for (const group of visualSubjects) {
    const name = group.find((word) => subject.endsWith(word));
    if (!name || !group.some((word) => normalizedQuoted.includes(word))) continue;
    const modifier = subject.slice(0, -name.length).replace(/的$/u, '').trim();
    return !modifier || /^(?:此|该|这些|上述)$/u.test(modifier) || matchesQuotedTerm(normalizedQuoted, modifier);
  }
  // 可以概括为场景对象，也可以使用代词承接引文。
  if (/^(?:此|该|这些|上述)?(?:项|人影|人物|物件|物体|道具|角色|场景|元素|光源|主体|建筑|人群)$/u.test(subject)) return true;
  if (/^\p{Script=Han}$/u.test(subject)) {
    if (/[的了着过在有是否与和及而之为这那其此该吗呢吧]/u.test(subject)) return false;
    return !requireQuotedSingleHan || normalizedQuoted.includes(subject);
  }
  if (/^文字(?:内容|信息)?$/u.test(subject)) return /字|标语|文案|标题|招牌/u.test(normalizedQuoted);
  return !genericSubject.test(subject)
    && matchesQuotedTerm(normalizedQuoted, subject);
}

function matchesMissingSubjects(text, quoted) {
  const baseParts = text.split(BASE_SUBJECT_CONJUNCTION_RE);
  const hasJiConjunction = baseParts.some((part) => JI_CONJUNCTION_RE.test(part));
  const options = hasJiConjunction ? { requireQuotedSingleHan: true } : undefined;
  const checkPart = (part, isLast) => {
    if (namesMissingSubject(part, quoted, options)) return true;
    if (!isLast) return false;
    const ending = part.match(/^(.+?)(?:等(?!待|级|号|于)|之类)/u);
    return Boolean(ending && namesMissingSubject(ending[1], quoted, options));
  };
  // 列举结束后的类别说明不属于最后一个对象，仍逐项核对所有列出的对象。
  // 同一列举包含「及」时，对全部段统一核对单字引文，防止混合列举把引文外单字挪到「及」外侧放过。
  return baseParts.every((part, i) => {
    const isLastBase = i === baseParts.length - 1;
    if (!JI_CONJUNCTION_RE.test(part)) return checkPart(part, isLastBase);
    const jiParts = part.split(JI_CONJUNCTION_RE);
    return jiParts.every((subPart, j) => checkPart(subPart, isLastBase && j === jiParts.length - 1));
  });
}

function extractBeforeNegative(before) {
  let rest = normalizeTextWhitespace(
    before
      .replace(/reference-storyboard-(?:first|last)\.png/gu, '参考图')
      .replace(/[「」“”（）()：:]/gu, ''),
  );
  const lead = /^(?:对照|查看|看|见|据|按|在|从|关于|对于|而且|且|并且|但|但是|而|另外|另一|其他|其它|这个|那个|这|那|当前|现在|[本此该当][刻时帧]|首帧|末帧|尾帧|(?:分镜图?|参考图?|画面|场景|图片|图像|原?图)(?:里|中(?!景|央|间)|内(?!景|容)|上(?!衣|半|身|方))?|的)+/u;
  const tail = /(?:尚且?|并且?|并|还|也|都|均|仍旧?|仍然|确实|完全|根本|绝对|暂时?|目前|此时|此刻|当前|这里|此处|其中|其内)+$/u;
  while (rest) {
    const next = rest.replace(lead, '').replace(tail, '').trim();
    if (next === rest) break;
    rest = next;
  }
  return rest;
}

// 只检查说明的形式，画面内容是否属实由验片员判断。
function describesFrame(description, quoted) {
  const detail = normalizeTextWhitespace(description);
  if (/不适用|无需作答|免验|跳过/u.test(detail)) return false;
  if (/(?:什么|谁|啥)[^，,。！？；;]*?[都也](?:没有|不在|未出现|没出现|未入画|没入画|未出镜|没出镜|未入镜|没入镜)/u.test(detail)) return true;
  // 以最先出现的谓语分流。“是无人的街道”的“无”修饰街道，不是否定整句。
  const claim = detail.match(/(?:([没未]有?(?:出现|入画|出镜|入镜)|不(?:出现|入画|出镜|入镜)|[没未不](?:有|存在|包[含括]|涉及|含|能?见到?|能?看到|发现|拍到|画(?!面)出?|显示|呈现)|[都也]不在|看不到|缺少|缺失|没|无)|是|(?<!因)为|并非|只有|仅有|只画|仅画|只见|仅见|呈现|显示|画着|[着了有](?=几))(.*)$/u);
  if (!claim) return false;
  const [, negative, object] = claim;
  if (negative) {
    if (!object) {
      if (negative.length <= 1) return false;
      const subjectBefore = extractBeforeNegative(detail.slice(0, claim.index));
      if (subjectBefore) return matchesMissingSubjects(subjectBefore, quoted);
      // “本刻分镜里没有”可以承接引文，出现类动词则须明确对象。
      return !/(?:出现|入画|出镜|入镜)$/u.test(negative);
    }
    return matchesMissingSubjects(object, quoted);
  }
  return hasFrameContent(object);
}

function hasFrameContent(object) {
  if (!object || /属于|归属|对应|判断|适用|题目|要求|reference-storyboard/u.test(object)) return false;
  // 去掉序号、帧位、泛指和载体名称后仍须有内容。如“另一张雪山远景”保留“雪山远景”。
  // 帧位和载体分开消耗，允许中间有“的”或指代词（如“开头的那张图”）。
  const position = /^(?:倒数第?|第|最后|最初|开头|结尾|开场|末尾|开始|起始|结束|初始|最终|当前|现在|[本此该当][刻时]|[首末尾本前后上下](?=端|帧|图|镜头|画面|场景)|[零〇一二三四五六七八九十百两\d]+(?=端|个|帧|张|幅|时刻|镜头|的))/u;
  const medium = /^(?:时刻|端点?|帧位|帧|镜头|分镜图?|参考图?|画面|场景|图片|图像|照片|截图|影像|缩略图|相片|视频|素材|张图?|幅图?|个|原?图(?=[里中上下内外的]|$))/u;
  const pointer = /^(?:另外|另一|其他|其它|不同|别的|其余|这个|那个|这|那|该|另|的|了|而已|[「」“”（）()])/u;
  let content = object.replace(/^任何/u, '').replace(/(?:出现|入画|出镜|入镜)$/u, '');
  while (content) {
    const rest = content.replace(pointer, '').replace(position, '').replace(medium, '')
      .replace(/^[里中上下内外](?=的|$)/u, '');
    if (rest === content) break;
    content = rest;
  }
  // “是门”和“无人”都能明确描述画面，去掉帧位与载体后再排除单独的虚词。
  if (/^\p{Script=Han}$/u.test(content)) return !/^[吗呢吧呀啊了的地得个些种着过在有是否与和及而之为这那其此该]+$/u.test(content);
  return /[\p{L}]{2}/u.test(content);
}

function isDefiniteStatement(text) {
  // 引文内的问号属于题面。先辨别说明的语气，再分句，避免丢掉句末的问号。
  const statement = text.replace(/\s+/gu, '');
  const question = /[?？]|(?:[吗么嘛呢吧否不]|不是|对不对|对吗)(?:$|[，,。！!；;])|还是|究竟|到底|抑或/u;
  // 谁/什么 + 都/也 + 否定是陈述。“几”只在明确询问数量时拦截，不限定前面的陈述动词。
  const wording = statement.replace(/(?:什么|谁|啥)(?=[^，,。！？；;]*?[都也](?:没|无|未|不))/gu, '');
  const interrogative = /什么|哪|何处|为何|何时|怎么|怎样|如何|多少|谁|啥|(?<![只仅])有几(?:[个位盏张只名条座辆幅棵匹台扇艘枚]人?|人|盏灯|只鸟)$/u;
  const speculation = /说不准|保不齐|搞不好|估摸着|感觉|看上去|可能|也许|或许|兴许|好像|似乎|大概|像是|仿佛|疑似|估计|猜测|推测|说不定|不一定|没准|恐怕|看起来像|想来|多半|(?:大约|约莫|应该|应当|差不多|怕|貌似|推断|看似|猜想|估摸)(?=会|有|没有|无|是|为|不|在|出现|入画|出镜|入镜)/u;
  if (question.test(statement) || interrogative.test(wording) || speculation.test(statement)) return false;
  // 在分句和查找“没有”之前排除疑问、看不清和无法判断，避免只截到疑问句中的否定词。
  const uncertain = /有没有|有无|是否|能否|是不是|在不在|见没见|[看分辨认]不[出清]|不知|不明|不确定|无法|无从|不能判断|[没未]有?(?:看清|看出)|(?:[没未]有?|无)(?:办法|法判断|法确定|把握|依据|内容|问题|证据|信息|结论)/u;
  return !uncertain.test(statement);
}

// shows 本身就是画面描述。去掉定位和判断用语后再检查内容，不让前缀充当证据。
function hasPositiveFrameDescription(shows, nodes) {
  if (typeof shows !== 'string' || !isDefiniteStatement(shows)) return false;
  // 时刻和载体标签本身不描述画面，即使其编号未列在本镜中。
  let description = shows.normalize('NFKC');
  for (const id of nodes) {
    if (typeof id !== 'string' || !id.trim()) continue;
    description = description.replace(new RegExp('(?<![\\w-])' + escapeRegExp(id) + '(?![\\w-])', 'gu'), ' ');
  }
  if (/不适用|不相关|无关|无需作答|免验|跳过|\.[a-z0-9]+\b/iu.test(description)) return false;
  const labels = /\b(?:[a-z]+[-_]?\d+|first|last|frame|image|storyboard|shot|scene)\b/giu;
  const detail = description.replace(labels, ' ').replace(/\s+/gu, '').replace(/[。！!]+$/u, '');
  // 标签顺序不固定，整串都能拆成编号、载体、位置或分隔符时没有画面信息。
  const metadata = detail.replace(/分镜图?|参考图|画面|镜头|时刻|场景|图片?|帧|首|末|尾|本刻|第|号|张|个|的|[零〇一二三四五六七八九十百两\p{N}\p{P}\p{S}]/gu, '');
  if (!metadata) return false;
  const content = detail.replace(/^(?:(?:本刻|此刻|本帧|首帧|末帧|尾帧|分镜图?|参考图|画面|此处|这里)[里中上内]?|就是|只是|本身|即|是|为|显示|呈现|[：:])+/u, '');
  // 否定谓语可能在主语之后。对象缺席应填 absent，不能借 shows 绕过原句比对。
  const negative = /并非|缺少|缺失|看不到|见不到|找不到|[没未不](?:能|可|曾|再|有)?(?:看|见|找到|发现|辨|认|出现|出镜|入镜|入画|在|存在|显示|呈现|拍到|画出|含|包括|是|有)/u;
  if (negative.test(content) || /^(?:没|未(?!来)|无(?!人|云|边))/u.test(content)) return false;
  return /\p{L}.*\p{L}/u.test(content) && hasFrameContent(content);
}

const nonModifierAction = /出现|存在|亮着|亮起|点亮|照射|开启|站着|坐着|围坐/u;
const attributiveAction = /发光|站立|走动|出镜|入镜|入画|在场/gu;
const safeModifierToken = '(?:[这那该此各多双单整全半]|[零〇一二三四五六七八九十百两\\d]+)(?:[个枚块只把根条片颗座盏件套对排组张幅面扇台架辆棵匹位名])?|彩色|金属|木质|石质|玻璃|水晶|陶瓷|塑料|橡胶|纸质|布质|铁制|铜制|银制|金制|半透明|透明|磨砂|哑光|复古|机械|电子|精密|顶部|底部|左侧|右侧|正面|背面|表面|内部|外部|中央|中间|边缘|角落|墙角|桌上|桌面|柜内|柜中|箱内|箱中|前景|中景|远景|近景|后景|[红橙黄绿青蓝紫白黑灰金银粉棕褐彩暖冷暗亮柔微强弱淡深浅](?:色|光)?|[大小中巨微长短粗细厚薄高矮宽窄圆方扁尖斜直曲](?:型|号|幅|款)?';
const safeActionPrefix = new RegExp(`^(?:${safeModifierToken})+$`, 'u');
const leadingTailModifier = new RegExp(`^(?:${safeModifierToken})+`, 'u');
const nominalHeadForbidden = /[，,、；;：:在有是为呈被均都也已仍才就将没不了着过地得]|(?:[零〇一二三四五六七八九十百两半几\d]+(?:[毫微]?秒钟?|分钟?|小时|帧|次|遍|回|步|米|厘米|毫米|寸|尺|度|倍|ms|min|fps|px|cm|mm|[sm])(?![a-z]))|秒钟|分钟|小时|^(?:开(?!关)|[关点灭熄掉拿举放拆取打拉推摇挥持抬搬砸碰敲摔摸抓握捏拍和与及或并而])/iu;
const nominalHeadWord = '装置|设备|仪器|器具|器物|部件|元件|零件|器件|组件|配件|构件|装饰件|金属件|结构件|物体|物品|物件|道具|主体|实体|模块|单元|核心|开关|按钮|按键|接口|底座|支架|框架|外壳|外框|边框|内壁|外壁|前灯|后盖|灯具|吊灯|灯光|照明|光线|光源|灯饰|灯泡|灯管|灯带|灯珠|灯罩|灯笼|路灯|壁灯|台灯|射灯|指示灯|信号灯|霓虹灯|荧光棒|光带|灯线|光柱|光球|光环|光斑|光点|光束|光晕|光幕|光影|光剑|光刃|屏幕|显示屏|面板|控制板|电路板|标牌|标识|标志|铭牌|招牌|徽章|牌匾|时钟|挂钟|座钟|闹钟|怀表|手表|火把|把手|铜铃|风铃|木箱|灯箱|展柜|木柜|木盒|晶体|宝石|矿石|棱镜|圆环|方块|球体|柱体|正方体|多面体|圆柱体|文字|字样|字符|符文|符号|图案|花纹|纹理|纹路|线条|边线|边缘|轮廓|界面|图标|刻度|指针|金属|玻璃|水晶|陶瓷|木材|人物|人影|角色|演员|主角|配角|人群|行人|人像|人员|身影|画师|书童|老人|孩童|孩子|男子|女子|少年|少女|侍者|路人|观众|宾客|雕像|塑像|木偶|玩偶|人偶|展台|柜台|灯台|烛台|大门|木门|光门|车窗|木窗|石墙|铜壶|茶杯|木椅|木桌|折扇|铜镜';
const nominalHeadSingle = '[灯屏板件棒体器柜箱盒罩框环珠管球柱架牌符壳窗壁墙石剑刃偶钟铃壶杯椅桌扇镜]';
const nominalHead = new RegExp(`^(?:${nominalHeadWord}|${nominalHeadSingle}|(?:LED|OLED|LCD|RGB|UV)(?:${nominalHeadWord}|${nominalHeadSingle})?|[A-Z]{2,}(?:-\\d+)?(?:${nominalHeadWord}|${nominalHeadSingle}))$`, 'u');

function hasActionPredicate(core) {
  if (nonModifierAction.test(core)) return true;
  if (!sceneAction.test(core)) return false;
  for (const match of core.matchAll(attributiveAction)) {
    const prefix = core.slice(0, match.index);
    const tail = core.slice(match.index + match[0].length);
    if (prefix && !safeActionPrefix.test(prefix)) return true;
    if (!tail || nominalHeadForbidden.test(tail)) return true;
    if (nominalHead.test(tail)) continue;
    const stripped = tail.replace(leadingTailModifier, '');
    if (!stripped || !nominalHead.test(stripped)) return true;
  }
  return false;
}

function isQuotedObject(term, sentence) {
  if (typeof term !== 'string' || !/\p{L}/u.test(term) || !isDefiniteStatement(term)) return false;
  const name = normalizeTextWhitespace(term);
  if (!matchesQuotedTerm(sentence, name)) return false;
  if (/^(?:[把于被从对将给向由以到与或并且而]|以及|并且|因为|所以|通过|关于|对于|由于)$/u.test(name)) return false;
  if (/^(?:[涉普波触提危累顾谈问论言追赶得不无莫殃祸企延遍兼侵染咎抢罪连牵惠伤]及|及[时早格至第冠笄物龄])$/u.test(name)) return false;
  // 定语可以带动作（站在窗边的书童、发光部件）。只在中心词部分排除单独动作、以动作收尾、谓语和完整陈述。
  const core = name.slice(name.lastIndexOf('的') + 1);
  const predicate = /[站坐躺靠挂放摆停走蹲趴跪立悬留位处装]在|[看抱拿举捧握穿带拉扶提背骑跟望扛挂放摆亮站坐]着|[递拿取走伸]出|(?:陈列|摆放|放置|展示|挂|放|摆|装|亮|开|关|拿|举|递|抱|戴|穿|画|写|印|贴|落|掉|碎|断|灭|烧)了|手持|身穿|佩戴|穿(?=.+(?:衣|衫|裙|裤|鞋|外套|长袍))|把.+给/u;
  if (!core || hasActionPredicate(core) || predicate.test(core)) return false;
  return namesMissingSubject(name, sentence, { requireQuotedSingleHan: true });
}

function hasStructuredBasis(answer, original, nodes, endpoint, reference) {
  const { basis, note } = answer;
  if (typeof note !== 'string' || !note.trim() || !basis || typeof basis !== 'object' || Array.isArray(basis)) return false;
  const fields = reference ? ['quote', 'moment', 'ref', 'absent', 'shows'] : ['quote', 'moment'];
  if (Object.keys(basis).some(field => !fields.includes(field))) return false;
  const { quote, moment, ref, absent, shows } = basis;
  if (typeof original !== 'string' || typeof quote !== 'string' || !quote.trim()) return false;
  const sentence = quote.trim().replace(/[。！？；]$/u, '');
  if (!sentence || !original.split(/[。！？；\n]+/u).some(part => part.trim() === sentence)) return false;
  const current = endpoint === 'first' ? nodes[0] : nodes.at(-1);
  if (typeof moment !== 'string' || !moment.trim() || moment === current || !nodes.includes(moment)) return false;
  if (!reference) return true;
  if (ref !== reference.pack_file) return false;
  if (Object.hasOwn(basis, 'absent')) {
    if (!Array.isArray(absent) || !absent.length || !absent.every(term => isQuotedObject(term, sentence))) return false;
  }
  if (Object.hasOwn(basis, 'shows') && !hasPositiveFrameDescription(shows, nodes)) return false;
  return Object.hasOwn(basis, 'absent') || Object.hasOwn(basis, 'shows');
}

function hasMomentBasis(text, endpoint, original) {
  if (!isDefiniteStatement(text)) return false;
  const otherEnd = endpoint === 'first' ? /末帧|尾帧|reference-storyboard-last\.png/u : /首帧|reference-storyboard-first\.png/u;
  const current = endpoint === 'first' ? /首帧|reference-storyboard-first\.png/u : /末帧|尾帧|reference-storyboard-last\.png/u;
  const explicit = /本刻|此刻|该刻|这一刻|当前时刻|本帧/u;
  const reference = /分镜|参考图|画面/u;
  return text.split(/[。！？；;\n]/u).some((sentence) => {
    const clauses = sentence.split(/[，,]/u);
    return clauses.some((clause, index) => {
      // “末帧的物件在本刻分镜里没有”要从本刻重新起算，不能借用末帧自己的描述。
      return clause.split(otherEnd).some((part, i, parts) => {
        const start = part.search(explicit);
        const anchor = start >= 0 ? start : part.search(current);
        const pos = anchor >= 0 ? anchor : i === 0 ? part.search(reference) : -1;
        if (pos < 0) return false;
        const local = part.slice(pos);
        if (describesFrame(local, original)) return true;
        const next = clauses[index + 1];
        if (i !== parts.length - 1 || !next || otherEnd.test(next) || /属于|归属|对应/u.test(next)) return false;
        // “对照本刻分镜，……”的画面依据可以在逗号后。
        return /(?:分镜图?|参考图|画面|\.png|里|中|上)[）)】：:\s]*$/u.test(local) && describesFrame(next, original);
      });
    });
  });
}

// 只核对引用和编号，原句属于哪一刻由验片员判断。引文本身的编号和语句不能充当引文外的归属或本刻依据。
function hasIntentEvidence(note, original, nodes, endpoint, isContract) {
  if (typeof note !== 'string' || typeof original !== 'string') return false;
  const sentences = original.split(/[。！？；\n]+/u).map((s) => s.trim()).filter(Boolean);
  const others = endpoint === 'first' ? nodes.slice(1) : nodes.slice(0, -1);
  if (!isContract) {
    return sentences.some((sentence) => {
      if (!note.includes(sentence)) return false;
      const attribution = note.replace(sentence, ' ');
      return others.some((id) => {
        if (typeof id !== 'string' || !id.trim()) return false;
        const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return new RegExp('(?<![\\w-])' + escaped + '(?![\\w-])').test(attribution);
      });
    });
  }
  const matchedSentences = sentences.filter((s) => note.includes(s));
  if (matchedSentences.length === 0) return false;
  let attribution = note;
  for (const s of [...matchedSentences].sort((a, b) => b.length - a.length)) {
    // 引文原句不能自证。若在否定描述里再次提到同一对象，只保留宾语位置，不保留编号或原句。
    const [before, ...rest] = attribution.split(s);
    attribution = before + rest.map((part, index) => {
      const repeatedObject = index > 0 && /(?:不是|并非|没|无)\s*$/u.test(rest[index - 1]);
      return (repeatedObject ? '该项' : ' ') + part.replace(/^[?？]+/u, '');
    }).join('');
  }
  const matchedOthers = others.filter((id) => {
    if (typeof id !== 'string' || !id.trim()) return false;
    const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp('(?<![\\w-])' + escaped + '(?![\\w-])').test(attribution);
  });
  if (matchedOthers.length === 0) return false;
  let basis = attribution;
  for (const id of nodes) {
    if (typeof id !== 'string' || !id.trim()) continue;
    const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    basis = basis.replace(new RegExp('(?<![\\w-])' + escaped + '(?![\\w-])', 'g'), ' ');
  }
  return hasMomentBasis(basis, endpoint, matchedSentences.join('\n'));
}

// 只信出包时保存在 key 的选项。答卷不得自行提供选项或用旧引文补缺。
function choiceError(basis, choices, key, contract) {
  if (!choices || !basis || typeof basis !== 'object' || Array.isArray(basis)) return '缺编号';
  const fields = ['sentence_id', 'moment_id'];
  if (contract) fields.push('reference_id', 'object_ids');
  if (Object.keys(basis).some(field => !fields.includes(field))) return '依据含非编号字段';
  const { sentence_id, moment_id, reference_id, object_ids } = basis;
  if (contract && (!Array.isArray(object_ids) || !object_ids.length)) return '缺编号';
  const ids = contract ? [sentence_id, moment_id, reference_id, ...object_ids] : [sentence_id, moment_id];
  if (ids.some(id => typeof id !== 'string' || !id.trim())) return '缺编号';
  if (ids.some(id => id.includes(':') && !id.startsWith(`${key.pack_id}:`))) return '其他镜头或包的编号';
  if (!choices.sentences.some(s => s.id === sentence_id)) return '错句子';
  if (!choices.moments.some(m => m.id === moment_id)) return '错时刻';
  if (!contract) return null;
  if (!choices.references.some(r => r.id === reference_id && r.file === key.reference.pack_file)) return '错参考图';
  const options = choices.objects.filter(o => o.sentence_id === sentence_id);
  const hasNames = options.some(o => o.kind !== 'signed_frame');
  for (const id of object_ids) {
    const option = options.find(o => o.id === id);
    if (!option || (option.kind === 'signed_frame' && hasNames)) return '错对象';
    if (option.moment_id !== moment_id) return '错时刻';
    if (option.reference_id !== reference_id) return '错参考图';
  }
  return null;
}

function schemaErrors(report, key) {
  const errors = [];
  if (!report || typeof report !== 'object' || Array.isArray(report)) return ['报告顶层必须是 JSON 对象'];
  if (report.schema !== VISION_SCHEMA) errors.push(`schema 必须是 ${VISION_SCHEMA}`);
  if (report.pack_id !== key.pack_id) errors.push(`pack_id 与验片包不符（应为 ${key.pack_id}）`);
  if (!Array.isArray(report.items)) {
    errors.push('items 必须是数组');
    return errors;
  }
  const want = new Set(key.items.map((i) => i.id));
  const seen = new Set();
  for (const [idx, it] of report.items.entries()) {
    if (!it || typeof it !== 'object') {
      errors.push(`items[${idx}] 不是对象`);
      continue;
    }
    if (typeof it.id !== 'string' || !want.has(it.id)) errors.push(`items[${idx}].id 不在包内：${it.id}`);
    if (seen.has(it.id)) errors.push(`条目重复：${it.id}`);
    seen.add(it.id);
    if (typeof it.code !== 'string' || !/^\d{4}$/.test(it.code.trim())) errors.push(`条目 ${it.id} 的 code 必须是 4 位数字字符串`);
    if (!Array.isArray(it.defects)) errors.push(`条目 ${it.id} 的 defects 必须是数组`);
    else {
      for (const d of it.defects) {
        if (!d || typeof d !== 'object' || typeof d.type !== 'string' || !d.type.trim()) {
          errors.push(`条目 ${it.id} 的 defects 每项都要有 type`);
          break;
        }
      }
    }
    if (it.hands !== undefined && !Array.isArray(it.hands)) errors.push(`条目 ${it.id} 的 hands 必须是数组`);
    if (typeof it.pass !== 'boolean') errors.push(`条目 ${it.id} 的 pass 必须是 true/false`);
    else if (Array.isArray(it.defects) && it.pass !== (it.defects.length === 0)) {
      errors.push(`条目 ${it.id} 的 pass 与 defects 不一致（判不过必须在 defects 里写出缺陷，没有缺陷才能 pass: true）`);
    }
  }
  for (const id of want) if (!seen.has(id)) errors.push(`缺少条目：${id}`);
  const qids = key.question_ids || [];
  if (Object.hasOwn(report, 'choice_version') && report.choice_version !== 1) errors.push('不支持的 choice_version');
  const scope = key.intent_scope;
  const hasSignedBoundRef = Boolean(
    key.program_bound === true &&
    !key.no_program_reason &&
    key.reference &&
    key.reference.endpoint === key.endpoint &&
    key.reference.source &&
    key.reference.source_sha256 &&
    key.reference.approved_file &&
    key.reference.approved_sha256 &&
    key.reference.pack_file &&
    key.reference.pack_sha256,
  );
  for (const a of Array.isArray(report.answers) ? report.answers : []) {
    if (!a) continue;
    const numbered = report.choice_version === 1 || Object.keys(a.basis ?? {}).some(k => /_ids?$/.test(k));
    if (!Object.hasOwn(a, 'applicable')) {
      if (numbered && Object.hasOwn(a, 'basis')) errors.push(`题目 ${a.id} 仅不适用时可填编号依据`);
      continue;
    }
    const source = key.question_sources?.[a.id];
    const isContractScoped = Array.isArray(scope?.contract_ids) && scope.contract_ids.includes(a.id);
    const forbiddenSource = source && (NON_SCOPABLE_QUESTION_SOURCES.has(source) || String(source).startsWith('program.'));
    const scopeText = scope?.text?.[a.id] || '';
    const forbiddenText =
      isContractScoped && NON_SCOPABLE_FLASH_OR_TRANSITION_RE.test(`${source || ''} ${scopeText}`);
    const isRecordQ = a.id === key.endpoint_question || key.seam_questions?.some((item) => item.id === a.id);
    if (
      key.kind !== 'keyframe' ||
      !['first', 'last'].includes(key.endpoint) ||
      !Array.isArray(scope?.ids) ||
      !scope.ids.includes(a.id) ||
      !Array.isArray(scope?.nodes) ||
      scope.nodes.length < 2 ||
      forbiddenSource ||
      forbiddenText ||
      isRecordQ ||
      (isContractScoped && !hasSignedBoundRef) ||
      a.applicable !== false
    ) {
      errors.push(`题目 ${a.id} 不允许这样填写 applicable`);
      continue;
    }
    if (numbered) {
      const error = choiceError(a.basis, scope.choices?.[a.id], key, isContractScoped);
      if (error) errors.push(`题目 ${a.id}：${error}`);
      if (a.pass !== true || !Array.isArray(a.items) || a.items.length ||
          report.answers.filter(item => item?.id === a.id).length !== 1) {
        errors.push(`题目 ${a.id} 不适用时须唯一作答，pass 为 true、items 为空数组`);
      }
      continue;
    }
    const structured = Object.hasOwn(a, 'basis');
    const evidence = structured
      ? hasStructuredBasis(a, scopeText, scope.nodes, key.endpoint, isContractScoped ? key.reference : null)
      : hasIntentEvidence(a.note, scope.text?.[a.id], scope.nodes, key.endpoint, isContractScoped);
    if (
      a.pass !== true ||
      !Array.isArray(a.items) ||
      a.items.length !== 0 ||
      !evidence ||
      report.answers.filter((item) => item?.id === a.id).length !== 1
    ) {
      errors.push(
        structured
          ? `题目 ${a.id} 不适用时须唯一作答，pass 为 true、items 为空数组、note 非空，basis 须符合本题时刻与参考图要求`
          : isContractScoped
            ? `题目 ${a.id} 不适用时须唯一作答，pass 为 true、items 为空数组、note 写明完整原句、本镜所列其他时刻编号和本刻分镜里没有它的依据`
            : `题目 ${a.id} 不适用时须唯一作答，pass 为 true、items 为空数组、note 写明完整原句和本镜所列其他时刻编号`,
      );
    }
  }
  if (qids.length > 0) {
    if (!Array.isArray(report.answers)) errors.push('answers 必须是数组');
    else {
      const answered = new Map(report.answers.filter((a) => a && typeof a === 'object').map((a) => [a.id, a]));
      for (const q of qids) {
        const a = answered.get(q);
        if (q === key.endpoint_question || key.seam_questions?.some(item => item.id === q)) continue;
        if (!a) errors.push(`缺少题目回答：${q}`);
        else if (typeof a.pass !== 'boolean') errors.push(`题目 ${q} 的 pass 必须是 true/false`);
        else if (key.answer_items) {
          const items = a.items;
          if (items !== undefined && !Array.isArray(items)) errors.push(`题目 ${q} 的 items 必须是条目编号数组`);
          else if (a.pass === false && (!Array.isArray(items) || items.length === 0)) {
            errors.push(`题目 ${q} 答 false 时 items 必须写出不满足的条目编号`);
          } else if (Array.isArray(items) && items.some((id) => !want.has(id))) {
            errors.push(`题目 ${q} 的 items 里有包里没有的条目编号`);
          }
        }
      }
    }
  }
  return errors;
}

export function defectIdOf(type) {
  const resolved = resolveDefect(type);
  if (resolved) return resolved.id;
  const raw = String(type ?? '').trim().toLowerCase();
  if (raw === 'hands' || raw === 'hand') return 'hands_count';
  return raw;
}

// 返回 { valid, reasons, details, independence, codes_ok, canary }。原因按 BAD_SCHEMA → CODE_MISMATCH → CANARY_MISSED → NOT_INDEPENDENT 排序。
export function validateVisionReport(report, key, { verifierModel, makerModels = [], requireCanary = true } = {}) {
  const reasons = [];
  const details = {};
  const errs = schemaErrors(report, key);
  if (errs.length > 0) {
    reasons.push('BAD_SCHEMA');
    details.BAD_SCHEMA = errs;
  }
  const byId = new Map(Array.isArray(report?.items) ? report.items.filter((i) => i && typeof i === 'object').map((i) => [i.id, i]) : []);
  const wrongCodes = [];
  for (const k of key.items) {
    const got = byId.get(k.id);
    if (!got) continue;
    if (String(got.code ?? '').trim() !== k.code) wrongCodes.push(k.id);
  }
  if (wrongCodes.length > 0) {
    reasons.push('CODE_MISMATCH');
    details.CODE_MISMATCH = wrongCodes;
  }
  let canary = 'not_checked';
  if (requireCanary && key.canary) {
    const got = byId.get(key.canary.item_id);
    const caught =
      Boolean(got) &&
      Array.isArray(got.defects) &&
      got.defects.some((d) => d && defectIdOf(d.type) === key.canary.defect);
    canary = caught ? 'caught' : 'missed';
    if (!caught) {
      reasons.push('CANARY_MISSED');
      details.CANARY_MISSED = { expected_defect: key.canary.defect };
    }
  }
  let independence = 'route_only';
  if (isReadbackKnown(verifierModel)) {
    const v = normalizeModel(verifierModel);
    const clash = makerModels.filter((m) => normalizeModel(m) === v);
    if (clash.length > 0) {
      reasons.push('NOT_INDEPENDENT');
      details.NOT_INDEPENDENT = { verifier_model: verifierModel, maker_models: clash };
      independence = 'same_as_maker';
    } else {
      independence = 'readback';
    }
  }
  return {
    valid: reasons.length === 0,
    reasons,
    reason: reasons[0] || null,
    details,
    independence,
    codes_ok: wrongCodes.length === 0 && !reasons.includes('BAD_SCHEMA'),
    canary,
  };
}

// 这一镜下单时记的制作模型：沿来路链收集所有 maker_model / video_model；找不到来路时取这一镜全部下单。
export function collectMakerModels(filmDir, shotId, inputShas = []) {
  const orders = readOrders(filmDir);
  const models = new Set();
  const byId = new Map(orders.filter((o) => o.type === 'order').map((o) => [o.order_id, o]));
  let found = false;
  for (const sha of inputShas) {
    const lineage = traceLineage(orders, sha);
    for (const node of lineage?.chain || []) {
      const ord = node.order_id ? byId.get(node.order_id) : null;
      if (!ord) continue;
      found = true;
      if (ord.maker_model) models.add(String(ord.maker_model));
      if (ord.video_model) models.add(String(ord.video_model));
    }
  }
  if (!found) {
    for (const o of orders) {
      if (o.type !== 'order' || o.shot !== shotId) continue;
      if (o.maker_model) models.add(String(o.maker_model));
      if (o.video_model) models.add(String(o.video_model));
    }
  }
  return [...models];
}

function routeDriftForInputs(filmDir, inputShas) {
  const index = buildLineageIndex(readOrders(filmDir));
  for (const sha of inputShas) {
    let node = index.get(String(sha).toLowerCase());
    const visited = new Set();
    while (node && !visited.has(node.sha256)) {
      visited.add(node.sha256);
      if (node.record?.route_drift === true) return true;
      node = node.input_sha ? index.get(node.input_sha) : null;
    }
  }
  return false;
}

export function readQcKey(libDir, filmDir, shotId, attempt) {
  const p = join(shotKeyDir(libDir, filmDir, shotId, attempt), 'key.json');
  if (!existsSync(p)) {
    throw new VsError(
      EXIT_CODES.ERROR,
      'PACK_KEY_NOT_FOUND',
      `找不到这一镜第 ${attempt} 次验片包的答案（先跑 qc pack）：${shotId}`,
    );
  }
  return readJsonFile(p, '验片包答案 key.json');
}

function attemptDir(filmDir, shotId, attempt) {
  return join(resolve(filmDir), 'qc', shotId, `v${attempt}`);
}

function readRecords(filmDir, shotId, attempt) {
  const p = join(attemptDir(filmDir, shotId, attempt), 'vision-records.jsonl');
  if (!existsSync(p)) return [];
  return readFileSync(p, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l, i) => {
      try {
        return JSON.parse(l);
      } catch (error) {
        throw new VsError(EXIT_CODES.ERROR, 'CORRUPT_VISION_RECORDS', `vision-records.jsonl 第 ${i + 1} 行不是 JSON：${error.message}`);
      }
    });
}

function readAllShotRecords(filmDir, shotId) {
  const shotDir = join(resolve(filmDir), 'qc', shotId);
  if (!existsSync(shotDir)) return [];
  const all = [];
  for (const d of readdirSync(shotDir, { withFileTypes: true })) {
    if (!d.isDirectory() || !/^v\d+$/.test(d.name)) continue;
    for (const r of readRecords(filmDir, shotId, Number(d.name.slice(1)))) all.push(r);
  }
  return all.sort((a, b) => String(a.recorded_at).localeCompare(String(b.recorded_at)));
}

function nonEmptyTrimmed(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function workerMatchesSession(worker, sessionRef) {
  const target = normalizeSessionRef(sessionRef);
  if (!target || !worker || typeof worker !== 'object') return false;
  return [worker.verifier_session, worker.session_id, worker.worker_id].some(
    (candidate) => normalizeSessionRef(candidate) === target,
  );
}

function expectedPackPromptText(film, key, route, output) {
  const packPath = nonEmptyTrimmed(key?.pack_dir) || `qc/${key.shot}/v${key.attempt}/pack`;
  const seat = route === 'video-qc-b' && [1, 2].find(n => output === defaultVisionOutputPath(packPath, route, n));
  const visionPath = defaultVisionOutputPath(packPath, route, seat);
  return buildFixedQcPrompt({
    codename: film.codename,
    route,
    shotId: key.shot,
    attempt: key.attempt,
    packId: key.pack_id,
    packPath,
    visionPath,
  });
}

const VERIFIED_PROMPT_SOURCES = new Set(['receipt', 'text', 'receipt+text']);

function voidRequestsFile(filmDir, shotId, attempt) {
  return join(attemptDir(filmDir, shotId, attempt), 'void-requests.jsonl');
}

function assertSafeVoidRequestsFile(filmDir, filePath) {
  if (!existsSync(filePath)) return;
  const st = lstatSync(filePath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'SYMLINK_FORBIDDEN', 'void-requests.jsonl 必须是片子目录内的普通文件');
  }
  const rootReal = realpathSync(resolve(filmDir));
  const rel = relative(rootReal, realpathSync(filePath));
  if (!rel || rel.startsWith('..') || rel.startsWith(sep)) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'PATH_OUTSIDE_FILM', 'void-requests.jsonl 越出片子目录');
  }
}

function readVoidRequests(filmDir, shotId, attempt) {
  const filePath = voidRequestsFile(filmDir, shotId, attempt);
  if (!existsSync(filePath)) return [];
  assertSafeVoidRequestsFile(filmDir, filePath);
  return readFileSync(filePath, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line, idx) => {
      try {
        return JSON.parse(line);
      } catch (err) {
        throw new VsError(EXIT_CODES.ERROR, 'CORRUPT_VOID_REQUESTS', `void-requests.jsonl 第 ${idx + 1} 行不是合法 JSON：${err.message}`);
      }
    });
}

function appendVoidRequest(filmDir, shotId, attempt, entry) {
  const aDir = attemptDir(filmDir, shotId, attempt);
  mkdirSync(aDir, { recursive: true });
  const filePath = voidRequestsFile(filmDir, shotId, attempt);
  assertSafeVoidRequestsFile(filmDir, filePath);
  appendFileSync(filePath, `${JSON.stringify(entry)}\n`, 'utf8');
}

function findPendingVoidRequest(filmDir, shotId, attempt, packId, records = []) {
  let latest = null;
  for (const r of records) {
    if (r?.pack_id === packId && r.void_request && nonEmptyTrimmed(r.void_request.reason)) {
      latest = {
        requested_by: r.void_request.requested_by || r.dispatcher_session || null,
        reason: nonEmptyTrimmed(r.void_request.reason),
        requested_at: r.void_request.requested_at || r.recorded_at || null,
      };
    }
  }
  for (const entry of readVoidRequests(filmDir, shotId, attempt)) {
    if (entry?.pack_id === packId && nonEmptyTrimmed(entry.reason)) {
      if (!latest || String(entry.requested_at || '') >= String(latest.requested_at || '')) {
        latest = {
          requested_by: entry.requested_by || null,
          reason: nonEmptyTrimmed(entry.reason),
          requested_at: entry.requested_at || null,
        };
      }
    }
  }
  return latest;
}

function findPackSelfQcWorkers(filmDir, packId) {
  return readWorkers(filmDir).filter(
    (w) => w && w.type === 'worker' && w.pack_id === packId && Boolean(nonEmptyTrimmed(w.dispatcher_session)),
  );
}

function isPackSelfQc(filmDir, key, records, { selfQc = false, dispatcher } = {}) {
  if (selfQc || nonEmptyTrimmed(dispatcher)) return true;
  if (records.some((r) => r.pack_id === key.pack_id && r.self_qc === true)) return true;
  return findPackSelfQcWorkers(filmDir, key.pack_id).length > 0;
}

function extractRouteVerifierDigest(digests, route) {
  if (!digests || typeof digests !== 'object') return null;
  if (route === 'video-qc-b') return digests.qc_b || digests['qc-b'] || digests.qc || null;
  return digests.qc || null;
}

function verifySegmentQcSubmission({
  dir,
  film,
  shot,
  shotId,
  attempt,
  key,
  route,
  digests,
  verifierModel,
  dispatcher,
  prompt,
  promptSha256,
  existingRecords,
  allowPair,
  visionPath,
  modern,
  crewModern,
  legacyDualQc,
}) {
  const reasons = [];
  const details = {};
  const addReason = (code, info) => {
    if (!reasons.includes(code)) reasons.push(code);
    if (info !== undefined) details[code] = info;
  };

  // 2. 独立性校验：验片员模型与运行框架都必须与本镜制作会话不同，且符合路由与回执
  let independence = 'unverified';
  let makerRoute = null;
  let verifierRoute = null;
  let makerSession = nonEmptyTrimmed(digests?.make?.session_id);
  const verifierDigest = extractRouteVerifierDigest(digests, route);
  let verifierSession = nonEmptyTrimmed(verifierDigest?.session_id);
  let crew = null;

  const { digestRoute, assertIndependent } = seatChecks();
  if (!digests?.make || !verifierDigest) {
    addReason('NOT_INDEPENDENT', {
      reason: 'missing_digests',
      message: '段内自验收卷必须提供制作会话与验片员的实际运行回执（--digests）',
    });
  } else {
    try {
      makerRoute = digestRoute(JSON.stringify(digests.make), 'make', digests.make.session_id);
      verifierRoute = digestRoute(
        JSON.stringify(verifierDigest),
        route === 'video-qc-b' ? 'qc-b' : 'qc',
        verifierDigest.session_id,
      );
    } catch (err) {
      addReason('NOT_INDEPENDENT', { reason: 'invalid_digest', message: err.message });
    }
  }

  if (makerRoute && verifierRoute) {
    const sameModel = makerRoute.model === verifierRoute.model;
    const sameHarness = makerRoute.harness === verifierRoute.harness;
    const sameSession =
      Boolean(makerSession && verifierSession) &&
      normalizeSessionRef(makerSession) === normalizeSessionRef(verifierSession);

    if (sameModel || sameHarness || sameSession) {
      independence = sameModel ? 'same_as_maker' : sameHarness ? 'same_harness' : 'same_session';
      addReason('NOT_INDEPENDENT', {
        reason: sameSession
          ? 'same_session'
          : sameModel && sameHarness
            ? 'same_model_and_harness'
            : sameModel
              ? 'same_model'
              : 'same_harness',
        maker: makerRoute,
        verifier: verifierRoute,
        message: sameSession
          ? '验片员会话不能与制作会话相同'
          : `验片员与制作会话不独立（${[sameModel ? '同模型' : null, sameHarness ? '同运行框架' : null].filter(Boolean).join('、')}）`,
      });
    } else {
      try {
        assertIndependent(makerRoute, verifierRoute);
      } catch (err) {
        independence = 'same_as_maker';
        addReason('NOT_INDEPENDENT', { reason: 'not_independent', maker: makerRoute, verifier: verifierRoute, message: err.message });
      }
      const readbackModel = String(verifierModel ?? '').trim().toLowerCase().split('/').at(-1);
      if (!isReadbackKnown(verifierModel) || readbackModel !== verifierRoute.model) {
        addReason('NOT_INDEPENDENT', {
          reason: 'readback_mismatch',
          verifier_model: verifierModel ?? null,
          digest_model: verifierRoute.model,
          message: '验片员读回模型与实际运行回执不一致',
        });
      } else {
        try {
          if (modern) {
            const checked = checkCrew({ make: digests.make, qc: verifierDigest }, {}, true);
            if (!checked.qc || route !== 'video-qc-b' || checked.qc.model !== readbackModel) {
              throw new Error('验片员与真实回执不符');
            }
            crew = checked;
          } else if (route === 'video-qc') {
            const checked = checkCrew(
              { make: digests.make, qc: verifierDigest },
              {},
              crewModern,
              legacyDualQc ? { legacyDualQc: true, qcRoute: 'video-qc' } : {},
            );
            if (!checked.qc || checked.qc.model !== readbackModel) throw new Error('验片员与真实回执不符');
            crew = checked;
          } else {
            const checked = checkCrew(
              { make: digests.make, qc: verifierDigest },
              {},
              crewModern,
              { ...(legacyDualQc ? { legacyDualQc: true } : {}), qcRoute: 'video-qc-b' },
            );
            if (!checked.qc || checked.qc.model !== readbackModel) throw new Error('验片员与真实回执不符');
            crew = { make: checked.make, qc_b: checked.qc };
          }
          independence = 'readback';
        } catch (err) {
          addReason('NOT_INDEPENDENT', { reason: 'crew_check_failed', message: err.message });
        }
      }
    }
  }

  // 3. 核对验片员已按本包登记在 workers.jsonl，且派单方一致
  const packWorkers = findPackSelfQcWorkers(dir, key.pack_id).filter(
    (w) =>
      w.shot === shotId &&
      Number(w.attempt) === Number(attempt) &&
      (w.route || w.model_group) === route &&
      w.managed_by === ROUTE_MANAGED_BY,
  );
  const matched = verifierSession
    ? packWorkers.filter((w) => workerMatchesSession(w, verifierSession))
    : [];

  const output = matched[0]?.vision_path;
  const expectedPromptText = expectedPackPromptText(film, key, route, output);
  const expectedPromptSha = sha256Text(expectedPromptText);
  const valid = existingRecords.filter(r => r.pack_id === key.pack_id && r.valid);
  const prior = valid.find(r => r.route === route);
  const packPath = nonEmptyTrimmed(key.pack_dir) || `qc/${shotId}/v${attempt}/pack`;
  const seat = allowPair && [1, 2].find(n => output === defaultVisionOutputPath(packPath, route, n));
  const plainOutput = path => {
    const file = join(dir, path);
    return existsSync(file) && join(realpathSync(dir), path) === realpathSync(file)
      && lstatSync(file).isFile() && statSync(file).nlink === 1;
  };
  const matchesSeat = seat && resolve(dir, output) === resolve(visionPath) && plainOutput(output);
  if (seat && !matchesSeat) {
    addReason('PROMPT_MISMATCH', { message: '答卷与登记席位的输出路径不符' });
  }
  // 旧版有效卷未保存路径，只能从同包同会话的固定正文登记及原件哈希恢复。
  const priorOutputMatches = () => {
    const legacy = defaultVisionOutputPath(packPath, route);
    const path = prior.vision_path ?? legacy;
    if (path === defaultVisionOutputPath(packPath, route, 3 - seat)) return true;
    if (path !== legacy || !plainOutput(path)) return false;
    const registered = packWorkers.some(w => w.model_group === route && w.vision_path === path
      && normalizeSessionRef(w.verifier_session) === normalizeSessionRef(prior.verifier_session)
      && w.prompt_sha256 === prior.prompt_sha256);
    return registered && prior.prompt_sha256 === sha256Text(expectedPackPromptText(film, key, route))
      && sha256File(join(dir, path)) === prior.sha256;
  };
  const secondSeat = matchesSeat && valid.length === 1 && prior?.self_qc
    && prior.verifier_session && verifierSession
    && normalizeSessionRef(prior.verifier_session) !== normalizeSessionRef(verifierSession)
    && priorOutputMatches();
  if (prior && !secondSeat) {
    addReason('DUPLICATE_ROUTE_ANSWER', {
      pack_id: key.pack_id, route, existing_seq: prior.seq, existing_file: prior.file,
      message: '同包同路已有有效答卷，重验须新出包（新尝试号）',
    });
  }

  let reg = null;
  let dispatcherSession = nonEmptyTrimmed(dispatcher) || makerSession || null;
  if (matched.length === 0) {
    addReason('VERIFIER_UNREGISTERED', {
      pack_id: key.pack_id,
      shot: shotId,
      attempt,
      route,
      verifier_session: verifierSession,
      message: `验片员 ${verifierSession || '未知'} 未按本包（${key.pack_id} / ${route}）在 workers.jsonl 登记`,
    });
  } else {
    reg = matched[0];
    dispatcherSession = reg.dispatcher_session;
    const conflicting = matched.slice(1).find(
      (w) =>
        w.prompt_sha256 !== reg.prompt_sha256 ||
        normalizeSessionRef(w.dispatcher_session) !== normalizeSessionRef(reg.dispatcher_session),
    );
    if (conflicting) {
      addReason('PROMPT_MISMATCH', {
        reason: 'conflicting_registration',
        expected: expectedPromptSha,
        first_prompt_sha256: reg.prompt_sha256 || null,
        conflicting_prompt_sha256: conflicting.prompt_sha256 || null,
        message: '同一验片员在同一验片包存在冲突的派单登记',
      });
    }
    if (nonEmptyTrimmed(dispatcher) && normalizeSessionRef(dispatcher) !== normalizeSessionRef(reg.dispatcher_session)) {
      addReason('VERIFIER_UNREGISTERED', {
        reason: 'dispatcher_mismatch',
        expected_dispatcher: reg.dispatcher_session,
        actual_dispatcher: dispatcher,
        message: '派单方制作会话与登记记录不一致',
      });
    }
    if (makerSession && normalizeSessionRef(makerSession) !== normalizeSessionRef(reg.dispatcher_session)) {
      addReason('VERIFIER_UNREGISTERED', {
        reason: 'maker_dispatcher_mismatch',
        expected_dispatcher: reg.dispatcher_session,
        maker_session: makerSession,
        message: '当前制作会话与该验片员的登记派单方不一致',
      });
    }
    if (nonEmptyTrimmed(shot?.owner) && normalizeSessionRef(shot.owner) !== normalizeSessionRef(reg.dispatcher_session)) {
      addReason('VERIFIER_UNREGISTERED', {
        reason: 'dispatcher_not_shot_owner',
        shot_owner: shot.owner,
        dispatcher_session: reg.dispatcher_session,
        message: `登记派单方 ${reg.dispatcher_session} 不是镜头 ${shotId} 的归属制作会话（${shot.owner}）`,
      });
    }
    if (reg.verifier_route && verifierRoute) {
      if (reg.verifier_route.model !== verifierRoute.model || reg.verifier_route.harness !== verifierRoute.harness) {
        addReason('NOT_INDEPENDENT', {
          reason: 'verifier_route_changed',
          registered: reg.verifier_route,
          actual: verifierRoute,
          message: '验片员实际模型或运行框架与派单登记时不一致',
        });
      }
    }
    if (reg.maker_route && makerRoute) {
      if (reg.maker_route.model !== makerRoute.model || reg.maker_route.harness !== makerRoute.harness) {
        addReason('NOT_INDEPENDENT', {
          reason: 'maker_route_changed',
          registered: reg.maker_route,
          actual: makerRoute,
          message: '制作会话实际模型或运行框架与派单登记时不一致',
        });
      }
    }

    // 4. 核对正文 SHA-256 等于固定模板输出，且来源于实际派单正文而非裸指纹
    const regSha = nonEmptyTrimmed(reg.prompt_sha256)?.toLowerCase() || null;
    if (!regSha || regSha !== expectedPromptSha) {
      addReason('PROMPT_MISMATCH', {
        expected: expectedPromptSha,
        actual: regSha,
        message: '派单正文 SHA-256 与模板输出不一致（派单正文被改动或缺失）',
      });
    }
    if (!VERIFIED_PROMPT_SOURCES.has(reg.prompt_source)) {
      addReason('PROMPT_MISMATCH', {
        expected: expectedPromptSha,
        prompt_source: reg.prompt_source || null,
        message: '派单登记缺少实际派单正文来源（禁止仅凭裸指纹放行）',
      });
    }
    for (const item of collectReceiptPromptTexts(verifierDigest)) {
      if (item.key === 'last_user_ask') {
        if (!matchesPromptSummary(expectedPromptText, item.value)) {
          addReason('PROMPT_MISMATCH', {
            expected: expectedPromptSha,
            source: `verifier_digest.${item.key}`,
            message: '验片员回执摘要中的实际派单正文与固定模板不一致',
          });
        }
      } else if (sha256Text(item.value) !== expectedPromptSha) {
        addReason('PROMPT_MISMATCH', {
          expected: expectedPromptSha,
          actual: sha256Text(item.value),
          source: `verifier_digest.${item.key}`,
          message: '验片员回执中的实际派单正文与固定模板不一致',
        });
      }
    }
    const suppliedSha =
      prompt !== undefined && prompt !== true
        ? sha256Text(String(prompt))
        : nonEmptyTrimmed(promptSha256)?.toLowerCase() || null;
    if (suppliedSha && (suppliedSha !== expectedPromptSha || suppliedSha !== regSha)) {
      addReason('PROMPT_MISMATCH', {
        expected: expectedPromptSha,
        registered: regSha,
        supplied: suppliedSha,
        message: '本次传入的派单正文指纹与模板或登记记录不一致',
      });
    }
  }

  return {
    ok: reasons.length === 0,
    reasons,
    details,
    independence,
    crew,
    registration: reg,
    verifier_session: verifierSession,
    dispatcher_session: dispatcherSession,
    prompt_sha256: reg?.prompt_sha256 || null,
    expected_prompt_sha256: expectedPromptSha,
  };
}

function verifyRecordedSelfQcWorker(dir, film, shot, shotId, attempt, key, rec, { digests } = {}) {
  const verifierSession =
    nonEmptyTrimmed(rec.verifier_session) ||
    nonEmptyTrimmed(rec.crew?.qc_b?.session_id) ||
    nonEmptyTrimmed(rec.crew?.qc?.session_id);
  const expectedPromptText = expectedPackPromptText(film, key, rec.route, rec.vision_path);
  const expectedPromptSha = sha256Text(expectedPromptText);
  const packWorkers = findPackSelfQcWorkers(dir, key.pack_id).filter(
    (w) =>
      w.shot === shotId &&
      Number(w.attempt) === Number(attempt) &&
      (w.route || w.model_group) === rec.route &&
      w.managed_by === ROUTE_MANAGED_BY,
  );
  const matched = verifierSession ? packWorkers.filter((w) => workerMatchesSession(w, verifierSession)) : [];
  if (matched.length === 0) {
    return { ok: false, reason: 'VERIFIER_UNREGISTERED', message: `验片员 ${verifierSession || '未知'} 未按本包登记` };
  }
  const reg = matched[0];
  const conflicting = matched.slice(1).find(
    (w) =>
      w.prompt_sha256 !== reg.prompt_sha256 ||
      normalizeSessionRef(w.dispatcher_session) !== normalizeSessionRef(reg.dispatcher_session),
  );
  if (conflicting || nonEmptyTrimmed(reg.prompt_sha256)?.toLowerCase() !== expectedPromptSha || !VERIFIED_PROMPT_SOURCES.has(reg.prompt_source)) {
    return { ok: false, reason: 'PROMPT_MISMATCH', message: '派单正文 SHA-256 与模板输出不一致或缺少正文来源' };
  }
  if (nonEmptyTrimmed(shot?.owner) && normalizeSessionRef(shot.owner) !== normalizeSessionRef(reg.dispatcher_session)) {
    return { ok: false, reason: 'VERIFIER_UNREGISTERED', message: '派单方不是本镜归属制作会话' };
  }
  const makeSeat = rec.crew?.make || reg.maker_route;
  const qcSeat = rec.crew?.qc_b || rec.crew?.qc || reg.verifier_route;
  if (!makeSeat || !qcSeat) {
    return { ok: false, reason: 'NOT_INDEPENDENT', message: '缺少制作或验片员实际路由记录' };
  }
  const { digestRoute, assertIndependent } = seatChecks();
  try {
    assertIndependent(makeSeat, qcSeat);
    if (digests?.make) {
      const liveMake = digestRoute(JSON.stringify(digests.make), 'make', digests.make.session_id);
      if (liveMake.model !== makeSeat.model || liveMake.harness !== makeSeat.harness) {
        return { ok: false, reason: 'NOT_INDEPENDENT', message: '制作会话回执与登记时不一致' };
      }
      assertIndependent(liveMake, qcSeat);
    }
    const readers = extractRouteVerifierDigest(digests, rec.route);
    const liveVerifierDigest = Array.isArray(readers)
      ? readers.find(r => normalizeSessionRef(r?.session_id) === normalizeSessionRef(verifierSession))
      : readers;
    if (liveVerifierDigest && (!liveVerifierDigest.session_id || normalizeSessionRef(liveVerifierDigest.session_id) === normalizeSessionRef(verifierSession))) {
      const liveQc = digestRoute(
        JSON.stringify(liveVerifierDigest),
        rec.route === 'video-qc-b' ? 'qc-b' : 'qc',
        liveVerifierDigest.session_id,
      );
      if (liveQc.model !== qcSeat.model || liveQc.harness !== qcSeat.harness) {
        return { ok: false, reason: 'NOT_INDEPENDENT', message: '验片员回执与登记时不一致' };
      }
      assertIndependent(makeSeat, liveQc);
    }
  } catch (err) {
    return { ok: false, reason: 'NOT_INDEPENDENT', message: err.message };
  }
  return { ok: true, registration: reg };
}

export function recordVision({
  filmDir,
  shotId,
  attempt,
  visionPath,
  verifierModel,
  digests,
  handCorrection,
  route = 'video-qc',
  selfQc = false,
  dispatcher,
  prompt,
  promptSha256,
  voidRequest,
  env = process.env,
  configPath,
} = {}) {
  if (!filmDir || !shotId) throw new VsError(EXIT_CODES.ERROR, 'MISSING_ARGS', 'qc record 需要 --film 与 --shot');
  const att = Number(attempt);
  if (!Number.isInteger(att) || att < 1) throw new VsError(EXIT_CODES.ERROR, 'INVALID_ATTEMPT', '--attempt 必须是正整数');
  if (!visionPath) throw new VsError(EXIT_CODES.ERROR, 'MISSING_VISION', 'qc record 需要 --vision <vision.json>');
  if (!QC_ROUTES.includes(route)) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'INVALID_VIDEO_ROUTE', `验片路由只能是 ${QC_ROUTES.join('|')}：${route}`);
  }
  const dir = resolve(filmDir);
  safeSegment(shotId, '镜头号');
  const libDir = resolveVideoLibraryDir({ env, configPath });
  const modernProduction = hasProduction(dir, { env, configPath });
  const legacyDualQc = modernProduction && hasLegacyDualQc(dir, { env, configPath });
  const modern = modernProduction && !legacyDualQc;
  const crewModern = modernProduction;
  const policy = modern ? null : loadQcPolicy(dir, { env, configPath });
  const key = readQcKey(libDir, dir, shotId, att);
  const film = readFilm(dir);
  const shot = findShot(readShots(dir), shotId);
  const existing = readRecords(dir, shotId, att);
  const packSelfQc = isPackSelfQc(dir, key, existing, { selfQc, dispatcher });
  const priorPackValid = existing.filter((r) => r.pack_id === key.pack_id && r.valid === true);
  // 已签名旧片走主控既有三卷作废裁定时，允许主控（非 --self-qc、带有效 lead 回执、且同包已有两份有效卷）登记第三份 video-qc-b 裁定专用复看卷；
  // 该卷标记 lead_ruling_review，不参与普通替换，仅在主控提交 --void-ruling 时由 validateVoidRuling 核验生效。
  const isLeadVoidReplacement =
    packSelfQc &&
    !selfQc &&
    !nonEmptyTrimmed(dispatcher) &&
    !modern &&
    Boolean(digests?.lead?.session_id) &&
    Boolean(policy?.same_model_arbiter_shots.includes(shotId)) &&
    route === 'video-qc-b' &&
    priorPackValid.length === 2;
  const selfQcMode = packSelfQc && !isLeadVoidReplacement;

  let crew;
  let segCheck = null;
  if (selfQcMode) {
    segCheck = verifySegmentQcSubmission({
      dir,
      film,
      shot,
      shotId,
      attempt: att,
      key,
      route,
      digests,
      verifierModel,
      dispatcher,
      prompt,
      promptSha256,
      existingRecords: existing,
      visionPath,
      allowPair: legacyDualQc && route === 'video-qc-b' && policy?.same_model_arbiter_shots.includes(shotId),
      modern,
      crewModern,
      legacyDualQc,
    });
    crew = segCheck.crew || undefined;
  } else if (crewModern || digests || isQwen(verifierModel)) {
    const readbackModel = verifierModel?.trim().toLowerCase().split('/').at(-1);
    if (modern) {
      crew = checkCrew(digests, {}, true);
      if (!crew.qc || route !== 'video-qc-b' || crew.qc.model !== readbackModel)
        throw new VsError(2, 'NOT_INDEPENDENT', '验片员与真实回执不符');
    } else if (route === 'video-qc') {
      crew = checkCrew(digests, {}, crewModern, legacyDualQc ? { legacyDualQc: true, qcRoute: 'video-qc' } : {});
      if (!crew.qc || crew.qc.model !== readbackModel)
        throw new VsError(2, 'NOT_INDEPENDENT', '验片员与真实回执不符');
    } else if (route === 'video-qc-b') {
      const qcBDigest = digests?.qc_b || digests?.['qc-b'] || digests?.qc;
      const checked = checkCrew(
        { ...digests, qc: qcBDigest },
        {},
        crewModern,
        { ...(legacyDualQc ? { legacyDualQc: true } : {}), qcRoute: 'video-qc-b' },
      );
      if (!checked.qc || checked.qc.model !== readbackModel)
        throw new VsError(2, 'NOT_INDEPENDENT', '验片员与真实回执不符');
      if (isLeadVoidReplacement) {
        const usedSessions = new Set(
          priorPackValid.map((r) => normalizeSessionRef(r.verifier_session || r.crew?.qc_b?.session_id || r.crew?.qc?.session_id)).filter(Boolean),
        );
        if (usedSessions.has(normalizeSessionRef(checked.qc.session_id))) {
          throw new VsError(2, 'NOT_INDEPENDENT', '主控作废裁定复看卷须由独立的新验片会话出具');
        }
      }
      crew = { make: checked.make, qc_b: checked.qc, ...(checked.lead ? { lead: checked.lead } : {}) };
    } else {
      throw new VsError(2, 'NOT_INDEPENDENT', '验片员与真实回执不符');
    }
  }
  const visionAbs = resolve(visionPath);
  if (!existsSync(visionAbs)) throw new VsError(EXIT_CODES.ERROR, 'FILE_NOT_FOUND', `找不到验片报告：${visionAbs}`);
  const rawText = readFileSync(visionAbs, 'utf8');
  let report = null;
  let parseError = null;
  try {
    report = JSON.parse(rawText);
  } catch (error) {
    parseError = error.message;
  }
  const makerModels = collectMakerModels(dir, shotId, key.inputs.map((i) => i.sha256));
  const check = parseError
    ? { valid: false, reasons: ['BAD_SCHEMA'], reason: 'BAD_SCHEMA', details: { BAD_SCHEMA: [`不是合法 JSON：${parseError}`] }, independence: isReadbackKnown(verifierModel) ? 'readback' : 'route_only', codes_ok: false, canary: 'missed' }
    : validateVisionReport(report, key, { verifierModel, makerModels });
  if (parseError && isReadbackKnown(verifierModel)) {
    const v = normalizeModel(verifierModel);
    if (makerModels.some((m) => normalizeModel(m) === v)) {
      check.reasons.push('NOT_INDEPENDENT');
      check.independence = 'same_as_maker';
    }
  }
  if (segCheck) {
    const mergedReasons = [...segCheck.reasons];
    for (const r of check.reasons) {
      if (!mergedReasons.includes(r)) mergedReasons.push(r);
    }
    check.reasons = mergedReasons;
    check.reason = mergedReasons[0] || null;
    check.details = { ...check.details, ...segCheck.details };
    check.valid = mergedReasons.length === 0;
    if (segCheck.reasons.includes('NOT_INDEPENDENT') || check.independence === 'route_only') {
      check.independence = segCheck.independence;
    }
  }

  const aDir = attemptDir(dir, shotId, att);
  mkdirSync(aDir, { recursive: true });
  const seq = existing.length + 1;
  const fileName = `vision-${seq}.json`;
  try {
    copyFileSync(visionAbs, join(aDir, fileName), constants.COPYFILE_EXCL);
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    throw new VsError(2, 'VISION_OUTPUT_EXISTS', '已有答卷，禁止覆盖：' + fileName);
  }
  const recordedAt = new Date().toISOString();
  const cleanVoidRequestText =
    typeof voidRequest === 'string' && voidRequest.trim()
      ? voidRequest.trim()
      : voidRequest && typeof voidRequest === 'object' && nonEmptyTrimmed(voidRequest.reason)
        ? nonEmptyTrimmed(voidRequest.reason)
        : null;
  const recordVoidRequest =
    check.valid && cleanVoidRequestText
      ? {
          requested_by: segCheck?.dispatcher_session || nonEmptyTrimmed(dispatcher) || nonEmptyTrimmed(digests?.make?.session_id) || null,
          reason: cleanVoidRequestText,
          requested_at: recordedAt,
        }
      : null;
  const record = {
    seq,
    ...(crew ? { crew } : {}),
    ...(handCorrection ? { hand_correction: handCorrection } : {}),
    ...(isLeadVoidReplacement ? { lead_ruling_review: true } : {}),
    ...(selfQcMode
      ? {
          self_qc: true,
          ...(segCheck?.registration?.vision_path ? { vision_path: segCheck.registration.vision_path } : {}),
          ...(segCheck?.dispatcher_session ? { dispatcher_session: segCheck.dispatcher_session } : {}),
          ...(segCheck?.verifier_session ? { verifier_session: segCheck.verifier_session } : {}),
          ...(segCheck?.prompt_sha256 ? { prompt_sha256: segCheck.prompt_sha256 } : {}),
        }
      : {}),
    ...(recordVoidRequest ? { void_request: recordVoidRequest } : {}),
    route,
    model_readback: isReadbackKnown(verifierModel) ? String(verifierModel).trim() : null,
    independence: check.independence,
    file: fileName,
    sha256: sha256File(join(aDir, fileName)),
    pack_id: key.pack_id,
    valid: check.valid,
    reasons: check.reasons,
    details: check.details,
    codes_ok: check.codes_ok,
    canary: check.canary,
    recorded_at: recordedAt,
  };
  appendFileSync(join(aDir, 'vision-records.jsonl'), `${JSON.stringify(record)}\n`, 'utf8');
  const recordCanaryHealthSafely = () => {
    if (
      !key.canary?.suite ||
      !key.canary?.exam_item ||
      !(check.canary === 'caught' || (check.canary === 'missed' && check.reasons.includes('CANARY_MISSED')))
    ) {
      return null;
    }
    try {
      recordCanaryObservation({
        libDir,
        suite: key.canary.suite,
        itemId: key.canary.exam_item,
        sessionId: extractCanarySessionId(record),
        packId: key.pack_id,
        outcome: check.canary,
        recordedAt,
        film: film?.codename || null,
        shot: shotId,
        attempt: att,
        route,
        modelReadback: record.model_readback,
        valid: record.valid,
        reasons: record.reasons,
        fileSha256: key.canary.file_sha256 || null,
        seq: record.seq,
      });
      return null;
    } catch (err) {
      const warning = {
        code: err?.ruleCode || err?.code || 'CANARY_HEALTH_WRITE_FAILED',
        message: err?.message || String(err),
        replay_command: 'vs.mjs exam canary-replay --film <目录>',
      };
      process.stderr.write(`[CANARY_HEALTH_WARN] ${warning.code}: ${warning.message}（可修复后用 ${warning.replay_command} 重放补记）\n`);
      return warning;
    }
  };
  const reportPath = join(aDir, 'report.json');
  if (selfQcMode && !record.valid && existsSync(reportPath)) {
    const existingReport = readJsonFile(reportPath, '已有验片报告 report.json');
    // 同包再次漏检仍须计算连续无效次数，已有报告保留原件。
    const awaitingRoute = existingReport.result === 'pending' && existingReport.awaiting_routes?.includes(route);
    if (existingReport.result !== 'invalid' && !awaitingRoute) {
      const canaryHealthWarning = recordCanaryHealthSafely();
      return {
        record,
        report: existingReport,
        report_path: reportPath,
        ...(canaryHealthWarning ? { canary_health_warning: canaryHealthWarning } : {}),
      };
    }
  }
  const synthesized = synthesizeReport({
    filmDir: dir,
    shotId,
    attempt: att,
    env,
    configPath,
    libDir,
    key,
    digests,
    policy,
    handCorrection,
    registering: true,
    selfQc: selfQcMode,
    dispatcher: segCheck?.dispatcher_session || dispatcher,
    ...(record.valid ? { voidRequest } : {}),
  });
  const canaryHealthWarning = recordCanaryHealthSafely();
  return {
    record,
    report: synthesized.report,
    report_path: synthesized.path,
    ...(canaryHealthWarning ? { canary_health_warning: canaryHealthWarning } : {}),
  };
}

// ---------------------------------------------------------------------------
// 合成结论 report.json
// ---------------------------------------------------------------------------

const MOTION_DEFECTS = new Set(['flash', 'jump', 'motion_distortion', 'av_sync']);

// 题目答「不过」时按题目来源归到缺陷表 id；归不上的原样保留，交 repair plan 按新缺陷找用户。
export function questionDefectType(source) {
  const src = String(source || '').trim();
  if (!src) return 'unknown_question';
  if (src.startsWith('program.suspicious.')) return 'motion_distortion';
  // 程序检查的亮度冷暖看图题答「不过」= 画面和参考帧亮度冷暖不一致，归画风跑偏（config/defects.json 的 style_drift 检测含「程序：亮度冷暖差」）
  if (src === `${PROGRAM_VISION_SOURCE_PREFIX}ref_stats`) return 'style_drift';
  if (src.startsWith(PROGRAM_VISION_SOURCE_PREFIX)) {
    const resolvedProgram = resolveDefect(src.slice(PROGRAM_VISION_SOURCE_PREFIX.length));
    return resolvedProgram ? resolvedProgram.id : src;
  }
  if (src === 'face.closeup') return 'character_drift';
  const resolved = resolveDefect(src);
  return resolved ? resolved.id : src;
}

function programDefectId(d) {
  const t = String(d?.type || '');
  if (t === 'spike' || t === 'cut') return 'motion_distortion';
  if (t === 'av') return 'av_sync';
  if (t === 'spec') return 'spec';
  return defectIdOf(t);
}

export function visionTrustChecksForShot(shot, film, modern) {
  const checks = [];
  if (shot?.hands_visible) checks.push('hands');
  if (shot?.face_closeup) checks.push(likenessSuiteForFilm(film));
  if (modern && shot?.face_closeup && !shot.hands_visible) checks.push('hands');
  return checks;
}

function trustChecksForShot(kind, shot, film, modern) {
  return [kind === 'keyframe' ? 'grain' : 'motion', ...visionTrustChecksForShot(shot, film, modern)];
}

function cropsFor(key, packDirRel) {
  const out = [];
  for (const k of key.items) {
    if (k.source !== 'input') continue;
    for (const f of k.files || []) if (!/-0\.png$/.test(f)) out.push(`${packDirRel}/${f}`);
  }
  return out;
}

// 整片母版交接窗口包（kind: transition）改认 assemble.mjs 产出的拼片检查结果（assemble-check.json），
// 不要求单镜头 program.json；必须文件存在、非软链、pass 为 true、checks 全过、
// 磁盘上的母版文件存在且为非软链普通文件、指纹同时匹配本次验片包与拼片检查、且验片包覆盖全部剪辑点。
export function readAssembleCheckForMaster(filmDir, key) {
  const dir = resolve(filmDir);
  const inputFile = key?.inputs?.[0]?.file;
  const expectedSha = String(key?.inputs?.[0]?.sha256 || '').trim().toLowerCase();
  if (typeof inputFile !== 'string' || !inputFile.trim() || !expectedSha) {
    return { valid: false, reason: '整片母版验片包缺少母版输入文件或指纹' };
  }
  const masterAbs = resolve(dir, inputFile);
  if (!existsSync(masterAbs)) {
    return { valid: false, reason: `磁盘上找不到母版文件：${inputFile}` };
  }
  let masterSt;
  try {
    masterSt = lstatSync(masterAbs);
  } catch {
    return { valid: false, reason: `无法读取母版文件状态：${inputFile}` };
  }
  if (masterSt.isSymbolicLink() || !masterSt.isFile()) {
    return { valid: false, reason: `母版文件不能是软链或目录：${inputFile}` };
  }
  const diskMasterSha = sha256File(masterAbs).toLowerCase();
  if (diskMasterSha !== expectedSha) {
    return {
      valid: false,
      reason: '磁盘上的母版文件与验片包入包时的指纹不一致（母版已替换，请重新出包验片）',
    };
  }

  const candidates = [join(dirname(masterAbs), ASSEMBLE_CHECK_FILE)];
  const defaultEditCheck = join(dir, 'edit', ASSEMBLE_CHECK_FILE);
  if (!candidates.includes(defaultEditCheck)) candidates.push(defaultEditCheck);

  let foundPath = null;
  for (const p of candidates) {
    if (existsSync(p)) {
      foundPath = p;
      break;
    }
  }
  if (!foundPath) {
    return { valid: false, reason: '整片母版缺少拼片检查结果 assemble-check.json（请运行 vs.mjs assemble）' };
  }
  let st;
  try {
    st = lstatSync(foundPath);
  } catch {
    return { valid: false, reason: '无法读取拼片检查结果 assemble-check.json' };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return { valid: false, reason: '拼片检查结果 assemble-check.json 不能是软链或目录' };
  }
  let data;
  try {
    data = JSON.parse(readFileSync(foundPath, 'utf8'));
  } catch {
    return { valid: false, reason: '拼片检查结果 assemble-check.json 不是合法 JSON' };
  }
  if (!data || typeof data !== 'object' || data.schema !== 1 || data.type !== 'assemble_check') {
    return { valid: false, reason: '拼片检查结果 assemble-check.json 格式不对（schema / type）' };
  }
  if (data.pass !== true) {
    return { valid: false, reason: '拼片检查结果 assemble-check.json 未通过（pass 不是 true）' };
  }
  const checks = data.checks;
  if (
    !checks ||
    checks.clips_frame_count !== true ||
    checks.master_frame_count !== true ||
    checks.master_audio_tracks !== true ||
    (checks.delivery_audio_tracks !== null && checks.delivery_audio_tracks !== true)
  ) {
    return { valid: false, reason: '拼片检查结果 assemble-check.json 存在未通过的检查项' };
  }
  const actualSha = String(data.master?.sha256 || '').trim().toLowerCase();
  if (!actualSha || actualSha !== expectedSha || actualSha !== diskMasterSha) {
    return {
      valid: false,
      reason: '拼片检查结果 assemble-check.json 绑定的母版指纹与当前母版不一致（母版已更新，请重新拼片或重验）',
    };
  }
  const inputFrames = new Set(
    (Array.isArray(key?.items) ? key.items : [])
      .filter((it) => it?.source === 'input' && Number.isInteger(it.frame))
      .map((it) => it.frame),
  );
  if (inputFrames.size === 0) {
    return { valid: false, reason: '整片母版验片包未包含任何母版帧，无法放行' };
  }
  const cutPoints = Array.isArray(data.cut_points) ? data.cut_points : [];
  const totalFrames = Number.isInteger(data.master?.frames)
    ? data.master.frames
    : Number.isInteger(data.total_frames)
      ? data.total_frames
      : null;
  const fps = Number(data.fps);
  const validCutFrames = [];
  for (const cut of cutPoints) {
    if (!Number.isInteger(cut?.frame)) continue;
    validCutFrames.push(cut.frame);
    const needPrev = cut.frame > 0;
    const needCurr = totalFrames === null || cut.frame < totalFrames;
    const hasPrev = !needPrev || inputFrames.has(cut.frame - 1);
    const hasCurr = !needCurr || inputFrames.has(cut.frame);
    if (!hasPrev || !hasCurr) {
      return {
        valid: false,
        reason: `整片母版验片包未同时覆盖剪辑点前后两帧 ${cut.frame - 1}/${cut.frame}（${cut.from_shot || '?'}→${cut.to_shot || '?'}）`,
      };
    }
  }
  if (validCutFrames.length > 0 && Number.isFinite(fps) && fps > 0 && totalFrames !== null && totalFrames > 0) {
    const requiredFrames = transitionFrames({ frameCount: totalFrames, fps, cuts: validCutFrames });
    const missing = requiredFrames.filter((p) => !inputFrames.has(p.frame)).map((p) => p.frame);
    if (missing.length > 0) {
      return {
        valid: false,
        reason: `整片母版验片包未完整覆盖剪辑点前后 0.5 秒交接窗口（缺失 ${missing.length} 帧，如帧 ${missing[0]}）`,
      };
    }
  }
  return {
    valid: true,
    path: foundPath,
    relPath: toPosixRel(dir, foundPath),
    data,
  };
}

// 程序检查只因看图确认题没自动放行，且这些题都进了这次验片包：所有必需路由作答后由看图结论接手
// （答「不过」的题照常记缺陷，见上面的 answers 循环）。以下任一条不满足都照旧记 needs_human：
// 程序检查有未校准项、判不过或有缺陷；包是旧包（key 里没有题目映射）；出包后 program.json 又变了；
// program.json 里有题没进包。
function programVisionAnswered(program, key) {
  const data = program?.data;
  if (!data || data.pass !== true) return false;
  const uncal =
    data.uncalibrated === true ||
    data.calibration === 'uncalibrated' ||
    (Array.isArray(data.uncalibrated_items) && data.uncalibrated_items.length > 0);
  if (uncal) return false;
  if (Array.isArray(data.defects) && data.defects.length > 0) return false;
  const allVqs = Array.isArray(data.vision_questions) ? data.vision_questions : [];
  if (allVqs.length === 0) return false;
  if (!key?.program_sha256) return false;
  if (sha256File(program.path) !== key.program_sha256) return false;
  const vqs = key?.pure_black_transition
    ? allVqs.filter((v) => String(v?.id || '').trim() !== 'ref_stats')
    : allVqs;
  if (vqs.length === 0) return true;
  const mapped = Array.isArray(key?.program_questions) ? key.program_questions : [];
  if (mapped.length === 0) return false;
  const qids = new Set(key.question_ids || []);
  const covered = new Set(mapped.filter((q) => qids.has(q.question_id)).map((q) => q.program_question_id));
  return vqs.every((v) => covered.has(String(v?.id || '').trim()));
}

export function synthesizeReport({
  filmDir,
  shotId,
  attempt,
  env = process.env,
  configPath,
  libDir,
  key,
  digests,
  registering = false,
  policy: preloadedPolicy,
  arbiterPath,
  arbiterSha256,
  handCorrection,
  voidRuling,
  selfQc = false,
  dispatcher,
  voidRequest,
  at,
} = {}) {
  const dir = resolve(filmDir);
  const att = Number(attempt);
  const lib = resolveVideoLibraryDir({ libDir, env, configPath });
  const modernProduction = hasProduction(dir, { env, configPath });
  const legacyDualQc = modernProduction && hasLegacyDualQc(dir, { env, configPath });
  const modern = modernProduction && !legacyDualQc;
  const crewModern = modernProduction;
  const policy = modern ? null : (preloadedPolicy !== undefined ? preloadedPolicy : loadQcPolicy(dir, { env, configPath }));
  const k = key || readQcKey(lib, dir, shotId, att);
  const film = readFilm(dir);
  const shot = findShot(readShots(dir), shotId);
  // 重出包（--force）后旧包的报告作废，只认当前包号的记录
  const records = readRecords(dir, shotId, att).filter((r) => r.pack_id === k.pack_id);
  const selfQcMode = isPackSelfQc(dir, k, records, { selfQc, dispatcher });
  const hasLeadDigest = Boolean(digests?.lead);
  const selfQcAutonomy = selfQcMode && !hasLeadDigest;
  const dispatcherSession =
    nonEmptyTrimmed(dispatcher) ||
    nonEmptyTrimmed(records.find((r) => r.dispatcher_session)?.dispatcher_session) ||
    nonEmptyTrimmed(findPackSelfQcWorkers(dir, k.pack_id)[0]?.dispatcher_session) ||
    nonEmptyTrimmed(digests?.make?.session_id) ||
    null;
  let voided;
  if (voidRuling) {
    if (modern || registering || !policy?.same_model_arbiter_shots.includes(shotId) || !records.at(-1)?.valid) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'VOID_RULING_INVALID', '当前题包不允许作废');
    }
    voided = validateVoidRuling({ dir, spec: voidRuling, shotId, attempt: att, packId: k.pack_id, records, digests });
  }
  const recordedAt = normalizeOptionalIso(at, 'at') || new Date().toISOString();
  const prevReportPath = join(attemptDir(dir, shotId, att), 'report.json');
  let prevReport = null;
  if (existsSync(prevReportPath)) {
    try {
      const st = lstatSync(prevReportPath);
      if (!st.isSymbolicLink() && st.isFile()) {
        prevReport = JSON.parse(readFileSync(prevReportPath, 'utf8'));
      }
    } catch {
      prevReport = null;
    }
  }
  const orders = readOrders(dir);
  const inputs = k.inputs.map((i) => {
    const lineage = traceLineage(orders, i.sha256);
    return { file: i.file, sha256: i.sha256, lineage: (lineage?.chain || []).map((n) => n.step).filter(Boolean) };
  });
  // 结论绑定出包时的契约指纹（验片员看的是那一版题目）；契约之后再改，下单门禁按 CONTRACT_CHANGED 拦。
  const contractSha = k.contract_sha256;
  const program = k.kind === 'transition' ? null : readProgramReport(dir, shotId, att);
  const assembleCheck = k.kind === 'transition' ? readAssembleCheckForMaster(dir, k) : null;
  const stage = QC_STAGES.includes(k.stage) ? k.stage : DEFAULT_QC_STAGE;
  const inPolicyDual = !modern && Boolean(policy && shot?.id && policy.dual_qc_shots.includes(shot.id));
  const required = modern ? ['video-qc-b'] : requiredQcRoutes(shot, stage, policy);
  // 脸部特写或约定必须两路的候选版只过了 video-qc：选它当定稿后要按 final 重出包、两路都验，才算这一镜过。
  const finalReviewRequired = (Boolean(shot.face_closeup) || inPolicyDual) && stage === 'candidate';
  const base = {
    schema: REPORT_SCHEMA,
    shot: shotId,
    attempt: att,
    kind: k.kind,
    ...(k.endpoint && { endpoint:k.endpoint }),
    ...(k.reference && { reference:k.reference }),
    ...(k.references && { references:k.references }),
    stage,
    required_routes: required,
    ...(finalReviewRequired ? { final_review_required: true } : {}),
    pack_id: k.pack_id,
    contract_sha256: contractSha,
    inputs,
    program: program
      ? {
          file: 'program.json',
          pass: program.data.pass === true,
          auto_pass: program.data.auto_pass === true,
          suspicious_frames: program.data.suspicious_frames || [],
          ...(Array.isArray(k.program_questions) && k.program_questions.length > 0
            ? {
                vision_questions: k.program_questions.map((q) => ({
                  question: q.question_id,
                  program_question: q.program_question_id,
                })),
              }
            : {}),
        }
      : null,
    ...(assembleCheck?.valid
      ? {
          assemble_check: {
            file: assembleCheck.relPath,
            pass: true,
            master_sha256: assembleCheck.data.master.sha256,
            cut_points: assembleCheck.data.cut_points || [],
            checked_at: assembleCheck.data.checked_at || null,
          },
        }
      : {}),
    vision: records.map((r) => ({
      ...(voided ? { selected: voided.kept.includes(r), session_id: r.crew?.qc_b?.session_id || r.crew?.qc?.session_id, sha256: r.sha256 } : {}),
      route: r.route,
      model_readback: r.model_readback,
      independence: r.independence,
      codes_ok: r.codes_ok,
      canary: r.canary,
      file: r.file,
      valid: r.valid,
      ...(r.valid ? {} : { invalid_reason: r.reasons[0] }),
    })),
    recorded_at: recordedAt,
  };

  const latest = records[records.length - 1];
  const reportPath = join(attemptDir(dir, shotId, att), 'report.json');
  const write = (data) => {
    if (registering && selfQcMode && latest && !latest.valid && existsSync(reportPath)) {
      return { path: reportPath, report: data };
    }
    // 同包重新收卷期间仍保留原提示的时限，不改变答卷的实际结论。
    if (isInterimReport(data) && prevReport?.pack_id === data.pack_id &&
        prevReport?.program_prompts?.resolved === false) {
      data.program_prompts = prevReport.program_prompts;
    }
    const json = JSON.stringify(data, null, 2) + '\n';
    if (!voided) {
      writeFileSync(reportPath, json, 'utf8');
      reconcileProgramReminders(dir, film, data);
      return { path: reportPath, report: data };
    }
    // 独占本包，避免重复作废覆盖报告。待人工确认或报告写入失败时释放名额。
    const marker = join(attemptDir(dir, shotId, att), 'void-' + Buffer.from(k.pack_id).toString('hex') + '.json');
    try {
      writeFileSync(marker, JSON.stringify(data.voided), { flag: 'wx' });
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'VOID_RULING_INVALID', '本包已作废过一份答卷或正在处理裁定');
    }
    const tmp = reportPath + '.' + randomBytes(8).toString('hex');
    let finalized = false;
    try {
      writeFileSync(tmp, json, { flag: 'wx' });
      renameSync(tmp, reportPath);
      finalized = data.result === 'pass' || data.result === 'fail';
    } finally {
      if (!finalized) rmSync(marker, { force: true });
      rmSync(tmp, { force: true });
    }
    reconcileProgramReminders(dir, film, data);
    return { path: reportPath, report: data };
  };

  const keyById = new Map(k.items.map((i) => [i.id, i]));
  const programVisionResolved = program ? programVisionAnswered(program, k) : false;
  const hasRouteDrift = routeDriftForInputs(dir, k.inputs.map((i) => i.sha256));

  const incomingVoidRequestText =
    typeof voidRequest === 'string' && voidRequest.trim()
      ? voidRequest.trim()
      : voidRequest && typeof voidRequest === 'object' && nonEmptyTrimmed(voidRequest.reason)
        ? nonEmptyTrimmed(voidRequest.reason)
        : null;
  let persistedVoidRequest = findPendingVoidRequest(dir, shotId, att, k.pack_id, records);
  if (incomingVoidRequestText && !voided) {
    const reqObj = {
      type: 'void_request',
      pack_id: k.pack_id,
      shot: shotId,
      attempt: att,
      requested_by: dispatcherSession,
      reason: incomingVoidRequestText,
      requested_at: recordedAt,
    };
    if (!persistedVoidRequest || persistedVoidRequest.reason !== incomingVoidRequestText) {
      appendVoidRequest(dir, shotId, att, reqObj);
    }
    persistedVoidRequest = {
      requested_by: reqObj.requested_by,
      reason: reqObj.reason,
      requested_at: reqObj.requested_at,
    };
  }
  if (!voided && persistedVoidRequest) {
    return write({
      ...base,
      ...(selfQcMode ? { self_qc: true } : {}),
      ...(dispatcherSession ? { dispatcher_session: dispatcherSession } : {}),
      result: 'pending',
      awaiting_routes: ['video-lead'],
      hand_to_lead: true,
      void_request: persistedVoidRequest,
      handoff: {
        target: 'lead',
        action: '交主控',
        reason: 'void_request',
        request: persistedVoidRequest,
        detail: `收到作废请求（${persistedVoidRequest.reason}），作废只能由主控按现有作废裁定执行，停在本镜交主控`,
      },
      defects: [],
      needs_human: [],
      trust: {},
    });
  }

  if (!voided && registering && latest?.lead_ruling_review === true) {
    return write({
      ...base,
      ...(selfQcMode ? { self_qc: true } : {}),
      ...(dispatcherSession ? { dispatcher_session: dispatcherSession } : {}),
      result: 'pending',
      awaiting_routes: ['video-lead'],
      hand_to_lead: true,
      defects: [],
      needs_human: [],
      trust: {},
    });
  }

  const hasValidRecord = records.some((r) => r.valid);
  const missingLatestRoute = latest && required.includes(latest.route) && !records.some(r => r.valid && r.route === latest.route);
  if (latest && !latest.valid && (!selfQcMode || !hasValidRecord || missingLatestRoute)) {
    const shotRecords = readAllShotRecords(dir, shotId);
    let streak = 0;
    for (let i = shotRecords.length - 1; i >= 0 && !shotRecords[i].valid; i -= 1) streak += 1;
    if (streak >= 2) {
      return write({
        ...base,
        ...(selfQcMode ? { self_qc: true } : {}),
        ...(selfQcMode && dispatcherSession ? { dispatcher_session: dispatcherSession } : {}),
        result: 'needs_human',
        valid: false,
        invalid_reason: latest.reasons[0],
        invalid_streak: streak,
        ...(selfQcMode
          ? {
              hand_to_lead: true,
              handoff: {
                target: 'lead',
                action: '交主控',
                reason: 'needs_human',
                items: ['vision_report'],
                detail: `连续 ${streak} 份验片报告无效（${latest.reasons.join(', ')}），停在本镜交主控处理`,
              },
            }
          : {}),
        defects: [],
        needs_human: ['vision_report'],
        needs_human_detail: [{ item: 'vision_report', label: '待你看', reason: `连续 ${streak} 份验片报告无效（${latest.reasons.join(', ')}）`, crops: cropsFor(k, k.pack_dir) }],
        trust: {},
      });
    }
    if (!selfQcMode || !hasValidRecord) {
      return write({
        ...base,
        ...(selfQcMode ? { self_qc: true } : {}),
        ...(selfQcMode && dispatcherSession ? { dispatcher_session: dispatcherSession } : {}),
        result: 'invalid',
        valid: false,
        invalid_reason: latest.reasons[0],
        invalid_reasons: latest.reasons,
        defects: [],
        needs_human: [],
        trust: {},
      });
    }
  }

  const validByRoute = new Map();
  for (const r of voided?.kept ?? records) {
    if (!r.valid) continue;
    if (!voided && r.lead_ruling_review === true) continue;
    if (selfQcMode) {
      // 同包同路只认第一份有效答卷，重验须新出包（新尝试号），旧卷保留
      if (!validByRoute.has(r.route)) validByRoute.set(r.route, r);
    } else {
      validByRoute.set(r.route, r);
    }
  }
  const allowSameModel = !modern && Boolean(policy?.same_model_arbiter_shots.includes(shotId));
  const needsDual = required.length > 1 && required.includes('video-qc-b');

  // 规则 2 & 3：镜头在 same_model_arbiter_shots 里且两份卷都按真实路由登记成 video-qc-b 时，
  // 按两个不同会话各算一份（同一会话登记两次不算两份），仅当两份读回同一已知型号时才进入规则 3 主控裁定；
  // 异型号、未知型号或不足两份时，仍按缺少 video-qc 处理，不得绕过规则 3 直接放行。
  let dualSameRouteQcB = false;
  let recA = validByRoute.get(required[0]) || null;
  let recB = required.includes('video-qc-b') ? validByRoute.get('video-qc-b') || null : null;
  let missing = required.filter((r) => !validByRoute.has(r));

  if (allowSameModel && !validByRoute.has('video-qc') && validByRoute.has('video-qc-b')) {
    const qcbValid = voided?.kept ?? records.filter((r) => r.valid && r.route === 'video-qc-b' && r.lead_ruling_review !== true);
    const recSid = (r) => r.crew?.qc_b?.session_id || r.crew?.qc?.session_id || null;
    const bySession = new Map();
    for (const r of qcbValid) {
      const sid = recSid(r);
      if (sid) bySession.set(sid, r);
    }
    const distinctPairs = [...bySession.values()];
    if (distinctPairs.length >= 2) {
      const candA = distinctPairs[distinctPairs.length - 2];
      const candB = distinctPairs[distinctPairs.length - 1];
      if (
        isReadbackKnown(candA.model_readback) &&
        ((isQwen(candA.model_readback) && isQwen(candB.model_readback)) ||
          normalizeModel(candA.model_readback) === normalizeModel(candB.model_readback))
      ) {
        recA = candA;
        recB = candB;
        dualSameRouteQcB = true;
        missing = [];
      }
    }
  }

  const activeRecords = dualSameRouteQcB
    ? [recA, recB]
    : [...validByRoute.values()];
  const selected = recA;
  const secondRec = recB;
  const qwenPair = isQwen(selected?.model_readback) && isQwen(secondRec?.model_readback);
  const sameVerifier =
    (needsDual || dualSameRouteQcB) &&
    Boolean(selected && secondRec) &&
    isReadbackKnown(selected.model_readback) &&
    (qwenPair || normalizeModel(selected.model_readback) === normalizeModel(secondRec.model_readback));
  const sameModelPolicyActive = allowSameModel && sameVerifier;
  if (voided && !sameModelPolicyActive) throw new VsError(EXIT_CODES.CHECK_FAILED, 'VOID_RULING_INVALID', '保留卷必须为同型号双验');

  if (selfQcMode && activeRecords.length > 0) {
    for (const r of activeRecords) {
      if (voided && r.lead_ruling_review === true) continue;
      const recheck = verifyRecordedSelfQcWorker(dir, film, shot, shotId, att, k, r, { digests });
      if (!recheck.ok) {
        return write({
          ...base,
          self_qc: true,
          ...(dispatcherSession ? { dispatcher_session: dispatcherSession } : {}),
          result: 'invalid',
          valid: false,
          invalid_reason: recheck.reason,
          reason: recheck.message,
          defects: [],
          needs_human: [],
          trust: {},
        });
      }
    }
    if (selected?.crew) base.crew = selected.crew;
  }

  if (selfQcAutonomy) {
    if (missing.length > 0) {
      return write({
        ...base,
        self_qc: true,
        ...(dispatcherSession ? { dispatcher_session: dispatcherSession } : {}),
        result: 'pending',
        awaiting_routes: missing,
        defects: [],
        needs_human: [],
        trust: {},
      });
    }
  } else if (modern) {
    if (selected) {
      try {
        if (!selected.crew || !digests?.qc || (!registering && !digests.lead)) throw new Error('缺少验收回执');
        base.crew = checkCrew(digests, selected.crew, true);
      } catch (err) {
        return write({ ...base, result: 'invalid', valid: false, invalid_reason: 'NOT_INDEPENDENT', reason: err.message, defects: [], needs_human: [], trust: {} });
      }
      if (registering) return write({ ...base, result: 'pending', awaiting_routes: ['video-lead'], defects: [], needs_human: [], trust: {} });
    }
  } else if (sameModelPolicyActive) {
    if (registering && (selected.crew || secondRec?.crew || digests)) {
      return write({ ...base, result: 'pending', awaiting_routes: ['video-lead'], defects: [], needs_human: [], trust: {} });
    }
    if (!registering && legacyDualQc && digests?.lead && selected?.crew) {
      try {
        // 混合包的回执已按保留卷会话排好，迁入片再逐份核对真实路由。
        const pair = dualSameRouteQcB && selfQcMode && !voided;
        const receipts = voided?.mixedDigests ?? (pair
          ? activeRecords.map(r => [digests.qc, digests.qc_b ?? digests['qc-b']].flat().find(d =>
            d?.session_id && normalizeSessionRef(d.session_id) === normalizeSessionRef(r.verifier_session)))
          : [digests.qc || digests.qc_b]);
        for (const [i, qc] of receipts.entries()) {
          const rec = voided?.mixedDigests ? voided.kept[i] : pair ? activeRecords[i] : selected;
          checkCrew(
            { make: digests.make, qc, lead: digests.lead },
            voided?.mixedDigests || pair ? { ...rec.crew, qc: rec.crew.qc || rec.crew.qc_b } : rec.crew,
            crewModern,
            { legacyDualQc: true, qcRoute: rec.route },
          );
        }
      } catch (err) {
        if (voided?.mixedDigests) throw new VsError(EXIT_CODES.CHECK_FAILED, 'VOID_RULING_INVALID', err.message);
        return write({ ...base, result: 'invalid', valid: false, invalid_reason: 'NOT_INDEPENDENT', reason: err.message, defects: [], needs_human: [], trust: {} });
      }
    }
  } else if (missing.length > 0) {
    return write({ ...base, result: 'pending', awaiting_routes: missing, defects: [], needs_human: [], trust: {} });
  } else if (selected && (selected.crew || digests || legacyDualQc)) {
    try {
      if (registering && !digests?.qc && digests?.qc_b && selected.crew && secondRec?.crew) {
        const expectedB = {
          make: secondRec.crew.make,
          qc: secondRec.crew.qc_b,
          ...(secondRec.crew.lead ? { lead: secondRec.crew.lead } : {}),
        };
        base.crew = checkCrew(
          { ...digests, qc: digests.qc_b },
          expectedB,
          crewModern,
          { ...(legacyDualQc ? { legacyDualQc: true } : {}), qcRoute: 'video-qc-b' },
        );
      } else {
        if (!selected.crew || !digests?.qc || (!registering && !digests.lead)) throw new Error('缺少验收回执');
        base.crew = checkCrew(
          digests,
          selected.crew,
          crewModern,
          legacyDualQc ? { legacyDualQc: true, qcRoute: selected.route } : {},
        );
      }
    } catch (err) {
      return write({ ...base, result: 'invalid', valid: false, invalid_reason: 'NOT_INDEPENDENT', reason: err.message, defects: [], needs_human: [], trust: {} });
    }
    if (registering) return write({ ...base, result: 'pending', awaiting_routes: ['video-lead'], defects: [], needs_human: [], trust: {} });
  }
  if (!selfQcAutonomy && !registering && !sameVerifier && isQwen(secondRec?.model_readback)) {
    try {
      if (!secondRec.crew?.qc_b || !digests?.lead) throw new Error('缺少第二位验片员或主控回执');
      checkCrew({ make: digests.make, qc: digests.qc_b ?? digests['qc-b'], lead: digests.lead },
        { make: secondRec.crew.make, qc: secondRec.crew.qc_b }, crewModern,
        { legacyDualQc, qcRoute: 'video-qc-b' });
    } catch (err) {
      return write({ ...base, result: 'invalid', valid: false, invalid_reason: 'NOT_INDEPENDENT', reason: err.message, defects: [], needs_human: [], trust: {} });
    }
  }
  if (missing.length > 0) {
    return write({ ...base, result: 'pending', awaiting_routes: missing, defects: [], needs_human: [], trust: {} });
  }

  // 缺陷：验片员在非对照条目上报的 + 题目答「不过」的 + 程序检查的
  const defects = [];
  const seen = new Set();
  const pushDefect = (d) => {
    const sig = `${d.type}|${d.source}|${d.item ?? ''}|${d.frame ?? ''}|${d.question ?? ''}|${d.prompt_id ?? ''}`;
    if (seen.has(sig)) return;
    seen.add(sig);
    defects.push(d);
  };
  const trust = {};
  const trustChecks = trustChecksForShot(k.kind, shot, film, modern);
  if (k.canary_version === 1 && !trustChecks.includes(k.canary.suite)) trustChecks.push(k.canary.suite);
  const trustState = readTrust(lib);

  const appliedHandCorrections = [];
  const originalDefects = [];
  const correctedFiles = new Set();

  const notApplicable = new Set();
  const applicable = new Set();
  function collectDefects(r) {
    const visionAbs = join(attemptDir(dir, shotId, att), r.file);
    const vision = readJsonFile(visionAbs, '验片报告');
    const routeDefects = [];
    const routeSeen = new Set();
    const pushRouteDefect = (d) => {
      const sig = `${d.type}|${d.source}|${d.item ?? ''}|${d.frame ?? ''}|${d.question ?? ''}`;
      if (routeSeen.has(sig)) return;
      routeSeen.add(sig);
      routeDefects.push(d);
    };
    for (const it of vision.items || []) {
      const ki = keyById.get(it.id);
      if (!ki || ki.source !== 'input') continue;
      for (const d of it.defects || []) {
        pushRouteDefect({ type: defectIdOf(d.type), source: r.route, item: it.id, ...(ki.frame !== undefined ? { frame: ki.frame } : {}), where: d.where || '', note: d.note || '' });
      }
    }
    for (const a of vision.answers || []) {
      if (r !== voided?.target && k.intent_scope?.ids.includes(a?.id)) {
        (a.applicable === false ? notApplicable : applicable).add(a.id);
      }
      const seam = k.seam_questions?.find(q => q.id === a?.id);
      if (seam) {
        if (r !== voided?.target && typeof a.pass === 'boolean') {
          (base.seams ??= []).push({ cut: seam.cut, file: seam.file, route: r.route,
            question: a.id, pass: a.pass, note: a.note || '' });
        }
        continue;
      }
      if (a?.id === k.endpoint_question && k.endpoint_question) {
        if (r !== voided?.target && typeof a.pass === 'boolean') {
          (base.endpoints ??= []).push({ route: r.route, question: a.id, pass: a.pass, note: a.note || '' });
        }
        continue;
      }
      if (a?.pass !== false) continue;
      if (!(k.question_ids || []).includes(a.id)) continue;
      // 题目只算本镜条目：答「不过」写了 items 的，只留本镜条目；全是对照图的，这道题不进本镜结论（对照图另由 CANARY_MISSED 判）。
      // 旧包没要求 items（key.answer_items 不是 true）的照旧整题计入。
      let items;
      if (Array.isArray(a.items) && a.items.length > 0) {
        items = a.items.filter((id) => keyById.get(id)?.source === 'input');
        if (items.length === 0) continue;
      }
      pushRouteDefect({
        type: questionDefectType(k.question_sources?.[a.id]),
        source: r.route,
        question: a.id,
        ...(items ? { items } : {}),
        note: a.note || '',
      });
    }

    return { visionAbs, routeDefects };
  }

  if (voided) {
    const { routeDefects } = collectDefects(voided.target);
    if (!routeDefects.length) throw new VsError(EXIT_CODES.CHECK_FAILED, 'VOID_RULING_INVALID', '不能作废通过卷');
    base.voided = { ...voided.audit, original_result: 'fail', original_defects: routeDefects };
  }
  const routeOutcomes = [];
  for (const r of activeRecords) {
    const { visionAbs, routeDefects } = collectDefects(r);
    // 规则 4 & 5：旧片手部更正（仅手部缺陷、满足全部条件时按通过计，原卷不改、报告保留原判与依据）
    const spec = r.hand_correction || handCorrection || null;
    if (!modern && !registering && routeDefects.length > 0 && spec && policy?.hand_correction_shots.includes(shotId)) {
      const hc = evaluateHandCorrection({
        key: k,
        filmDir: dir,
        modern,
        policy,
        shotId,
        attempt: att,
        kind: k.kind,
        packId: k.pack_id,
        record: r,
        visionFileAbs: visionAbs,
        routeDefects,
        requiredRoutes: required,
        digests,
        allRecords: records,
        program,
        programVisionResolved,
        correctionSpec: spec,
      });
      if (hc.ok) {
        appliedHandCorrections.push(hc.record);
        originalDefects.push(...routeDefects);
        correctedFiles.add(r.file);
        routeOutcomes.push({ route: r.route, file: r.file, verdict: 'pass', defect_count: 0 });
        continue;
      }
    }
    routeOutcomes.push({
      route: r.route,
      file: r.file,
      verdict: routeDefects.length > 0 ? 'fail' : 'pass',
      defect_count: routeDefects.length,
    });
    for (const d of routeDefects) pushDefect(d);
  }

  // 仅所有有效判卷都认为不适用时单列。任何一路的适用题仍走原缺陷判定。
  if (notApplicable.size) {
    base.not_applicable_questions = k.intent_scope.ids.filter(id => notApplicable.has(id) && !applicable.has(id));
  }
  if (correctedFiles.size > 0) {
    base.vision = base.vision.map((v) =>
      correctedFiles.has(v.file) ? { ...v, original_verdict: 'fail', hand_corrected: true } : v,
    );
  }
  if (program?.data && Array.isArray(program.data.defects)) {
    for (const d of program.data.defects) {
      if (d.type === 'event') continue;
      pushDefect({ type: programDefectId(d), source: 'program', ...(Number.isInteger(d.frame) ? { frame: d.frame } : {}) });
    }
  }

  const needsHuman = [];
  if (k.kind === 'video' && shot?.lines?.length) {
    needsHuman.push({
      item: 'dialogue', label: '待连续视听复核',
      reason: '抽帧和起音检测不能确认入剪混音的逐句对白与口型', crops: [],
    });
  }
  let sameModelArbiter = null;
  if (sameVerifier) {
    if (sameModelPolicyActive && !registering && defects.length === 0) {
      const arb = evaluateSameModelArbiter({
        filmDir: dir,
        policy,
        shotId,
        attempt: att,
        packId: k.pack_id,
        recA: selected,
        recB: secondRec,
        digests,
        arbiterPath,
        arbiterSha256,
      });
      if (arb.ok) {
        sameModelArbiter = arb.record;
        base.crew = arb.record.crew;
      } else {
        needsHuman.push({
          item: 'same_verifier',
          label: '待你看',
          reason: `两位验片员读回同一模型，主控裁定条件未满足：${arb.reason}`,
          crops: cropsFor(k, k.pack_dir),
        });
      }
    } else {
      needsHuman.push({ item: 'same_verifier', label: '待你看', reason: '两位验片员读回同一模型，需人工复核', crops: cropsFor(k, k.pack_dir) });
    }
  }
  const withQwen = activeRecords.some(rec => isQwen(rec.model_readback));
  const manifestSuites = readManifest(lib).suites || {};
  for (const check of trustChecks) {
    // 本镜必须的路由 ∩ 该考卷要求的路由，每一位的读回模型都要和考试时一致
    let states;
    if (dualSameRouteQcB) {
      states = activeRecords.map((rec) =>
        resolveTrustForCheck(trustState, check, { modern, manifestSuite: manifestSuites[check], route: rec.route, modelReadback: rec.model_readback }),
      );
    } else {
      const examRoutes = suiteConfig(check, manifestSuites[check] || {}).required_routes || ['video-qc'];
      const both = required.filter((r) => examRoutes.includes(r));
      const routes = both.length > 0 ? both : [required[0]];
      states = routes.map((route) =>
        resolveTrustForCheck(trustState, check, { modern, withQwen, manifestSuite: manifestSuites[check], route, modelReadback: validByRoute.get(route)?.model_readback }),
      );
    }
    const bad = states.find((s) => s.status !== 'trusted');
    trust[check] = bad ? 'untrusted' : 'trusted';
    if (bad) {
      needsHuman.push({ item: check, label: '待你看', reason: bad.reason, crops: cropsFor(k, k.pack_dir) });
    }
  }
  let programPromptEval = null;
  if (!program) {
    if (k.kind === 'transition') {
      if (!assembleCheck?.valid) {
        needsHuman.push({
          item: 'program',
          label: '待你看',
          reason: assembleCheck?.reason || '整片母版缺少拼片检查结果 assemble-check.json',
          crops: [],
        });
      }
    } else {
      needsHuman.push({ item: 'program', label: '待你看', reason: '这一镜还没有程序检查结果 program.json', crops: [] });
    }
  } else if (k.no_program_reason && (k.references || hasLastReference(shot))) {
    needsHuman.push({ item:'program', label:'待你看', reason:'双端镜头先出包后须用程序报告重新核对参考图', crops:[] });
  } else if ((k.program_bound || program.data.endpoint || program.data.reference) &&
    k.program_sha256 && sha256File(program.path) !== k.program_sha256) {
    needsHuman.push({ item:'program', label:'待你看', reason:'出包后程序检查报告发生变化', crops:[] });
  } else if (
    program.data.auto_pass !== true &&
    !defects.some((d) => d.source === 'program') &&
    !hasNonEventProgramDefect(program.data) &&
    !programVisionResolved
  ) {
    if (!k.program_sha256 || sha256File(program.path) !== k.program_sha256) {
      needsHuman.push({ item: 'program', label: '待你看', reason: '程序检查报告未绑定或出包后发生变化，须重新出包', crops: cropsFor(k, k.pack_dir) });
    } else {
      programPromptEval = evaluateProgramPromptsForReport({
        filmDir: dir,
        film,
        shotId,
        attempt: att,
        key: k,
        program,
        recordedAt,
        prevReport,
      });
      for (const d of programPromptEval.defects) {
        pushDefect(d);
      }
      if (programPromptEval.pending.length > 0) {
        needsHuman.push({
          item: 'program',
          label: '待你看',
          reason: '程序检查未校准或有待看图确认的题目，不自动放行',
          crops: cropsFor(k, k.pack_dir),
          pending_prompts: programPromptEval.pending.map((p) => p.prompt_id),
          due_at: programPromptEval.summary.due_at,
        });
      }
    }
  } else if (
    program.data.auto_pass !== true &&
    !defects.some((d) => d.source === 'program') &&
    !programVisionResolved
  ) {
    needsHuman.push({ item: 'program', label: '待你看', reason: '程序检查存在非 event 缺陷或未通过检查项，不自动放行', crops: cropsFor(k, k.pack_dir) });
  }
  if (hasRouteDrift) {
    needsHuman.push({ item: 'route_drift', label: '待你看', reason: '实际出图通道与下单声明不同（ROUTE_DRIFT），结论最高 needs_human', crops: [] });
  }

  const hasRoutePass = routeOutcomes.some((o) => o.verdict === 'pass');
  const hasRouteFail = routeOutcomes.some((o) => o.verdict === 'fail');
  const routeDisagreement = selfQcAutonomy && routeOutcomes.length >= 2 && hasRoutePass && hasRouteFail;
  if (routeDisagreement) {
    const routeVerdicts = Object.fromEntries(routeOutcomes.map((o) => [o.route, o.verdict]));
    return write({
      ...base,
      self_qc: true,
      ...(dispatcherSession ? { dispatcher_session: dispatcherSession } : {}),
      result: 'pending',
      awaiting_routes: ['video-lead'],
      hand_to_lead: true,
      handoff: {
        target: 'lead',
        action: '交主控',
        reason: 'route_disagreement',
        route_verdicts: routeVerdicts,
        detail: `两路验片结论相反（${routeOutcomes.map((o) => `${o.route}: ${o.verdict}`).join('，')}），停在本镜交主控裁定`,
      },
      trust,
      defects,
      needs_human: needsHuman.map((n) => n.item),
      needs_human_detail: needsHuman,
      ...(programVisionResolved ? { program_vision_resolved: true } : {}),
    });
  }

  let result;
  if (defects.length > 0) result = 'fail';
  else if (needsHuman.length > 0) result = 'needs_human';
  else result = 'pass';
  const passMode =
    result === 'pass'
      ? sameModelArbiter && appliedHandCorrections.length > 0
        ? 'same_model_arbiter+hand_correction'
        : sameModelArbiter
          ? 'same_model_arbiter'
          : appliedHandCorrections.length > 0
            ? 'hand_correction'
            : null
      : null;
  const selfQcMeta = selfQcMode
    ? {
        self_qc: true,
        ...(dispatcherSession ? { dispatcher_session: dispatcherSession } : {}),
        hand_to_lead: result === 'needs_human',
        ...(result === 'needs_human'
          ? {
              handoff: {
                target: 'lead',
                action: '交主控',
                reason: 'needs_human',
                items: needsHuman.map((n) => n.item),
                detail: `验片结果为 needs_human（${needsHuman.map((n) => n.item).join('、')}），停在本镜交主控处理`,
              },
            }
          : { next_action: result === 'pass' ? 'continue' : 'repair_plan' }),
      }
    : {};
  const programPromptMeta = programPromptEval
    ? {
        program_prompts: programPromptEval.summary,
        ...(programPromptEval.dispositions.length > 0 ? { program_prompt_dispositions: programPromptEval.dispositions } : {}),
        ...(programPromptEval.observations.length > 0 ? { program_prompt_observations: programPromptEval.observations } : {}),
        ...(programPromptEval.summary.resolved ? { program_prompts_resolved: true } : {}),
      }
    : {};
  return write({
    ...base,
    ...selfQcMeta,
    result,
    ...(passMode ? { pass_mode: passMode } : {}),
    trust,
    defects,
    ...(originalDefects.length > 0 ? { original_defects: originalDefects } : {}),
    ...(appliedHandCorrections.length > 0 ? { hand_corrections: appliedHandCorrections } : {}),
    needs_human: needsHuman.map((n) => n.item),
    needs_human_detail: needsHuman,
    ...(programVisionResolved ? { program_vision_resolved: true } : {}),
    ...programPromptMeta,
    ...(sameModelArbiter && result === 'pass' ? { same_model_arbiter: sameModelArbiter } : {}),
  });
}

export { MOTION_DEFECTS };

// 只接收绑定本次入剪窗口的独立观察。静帧题包、程序起音结果都不能代答。
export function reviewContinuity(check, observation, makers) {
  const insufficient = reason => ({ status: 'insufficient', reason });
  const fail = reason => ({ status: 'fail', reason });
  const pass = { status: 'pass' };
  const label = v => typeof v === 'string' && v.trim().length > 0;
  if (!observation) return { status: 'pending', reason: '待连续视听复核' };
  const r = observation;
  if (r.key !== check.key || r.start !== check.start || r.end !== check.end ||
      (r.usage !== undefined && r.usage !== check.usage)) return insufficient('版本、区间或用途不符');
  if (!label(r.reviewer) || !isReadbackKnown(r.reviewer) || !label(r.decodeId) ||
      makers.some(m => normalizeModel(m) === normalizeModel(r.reviewer))) {
    return insufficient('缺少独立复核人或解码记录');
  }
  if (r.pass === false || r.status === 'fail') return fail('复核发现缺陷');
  if (r.status === 'waiting') return { status: 'waiting', reason: '复核等待依赖' };
  if (r.status === 'pending') return { status: 'pending', reason: '待连续视听复核' };
  if (r.audio !== true || r.pixels !== true || r.continuous !== true) {
    return insufficient('缺声音、像素或连续播放能力');
  }
  if (r.status === 'indeterminate' || r.uncertain === true) {
    return { status: 'indeterminate', reason: '复核人无法判断' };
  }
  if (r.status !== undefined && r.status !== 'pass') return insufficient('复核记录未通过');
  if (check.kind === 'shot') {
    if (r.audioTracks === 0 || r.silent === true) return fail('混音无音轨或无声');
    if (!Number.isSafeInteger(r.audioTracks) || r.audioTracks < 1 || r.silent !== false) {
      return insufficient('缺混音轨道与非静音证据');
    }
    if (check.contact && !label(r.contact)) return insufficient('缺接触动作观察');
    if (check.contact && r.contact !== check.contact.pose) return fail('接触姿态错误');
    return pass;
  }
  if (check.kind === 'cut') {
    if (!label(r.before) || !label(r.after)) return insufficient('切点前后动作缺证');
    if (!check.sceneChange && r.before !== r.after) return fail('切点动作或接触跳变');
    return pass;
  }
  const { speaker, text, visible } = check.line;
  if (!label(r.speaker) || typeof r.text !== 'string' || typeof r.visible !== 'boolean' ||
      !Array.isArray(r.echo)) return insufficient('缺说话人、台词、可见性或听者观察');
  if (r.speaker !== speaker) return fail('说话人不符');
  if (r.text !== text) return fail('漏词或台词不符');
  if (r.visible !== visible) return fail('说话人可见性不符');
  if (r.echo.length) return fail('听者跟读');
  if (visible && (!label(r.mouth) || typeof r.synced !== 'boolean')) return insufficient('缺口型时序观察');
  if (!visible && r.mouth === undefined) return insufficient('未核对画外音对应画面');
  if (r.mouth !== (visible ? speaker : null) || (visible && !r.synced)) return fail('口型或同步错误');
  return { ...pass, lipSync: visible ? 'pass' : 'not_applicable' };
}

export function reviewFile(dir, path) {
  const file = resolve(dir,path);
  if (!isInsidePath(file,dir) || !lstatSync(file).isFile()) throw new Error('复核只读片内原件');
  return file;
}

function extractComparison(movie, root, fps, frame, frames) {
  const start = Math.max(0,frame-fps);
  const end = Math.min(frames,frame+fps);
  const image = join(root,frame+'.png');
  const zoom = join(root,frame+'-zoom.png');
  const clip = join(root,frame+'.mp4');
  const ff = (...args) => runFfmpegCommand('ffmpeg',['-nostdin','-v','error','-xerror','-n',...args]);
  ff('-i',movie,'-vf','select=eq(n\\,'+frame+')','-frames:v','1',image);
  ff('-i',image,'-vf','crop=iw/2:ih/2,scale=iw*2:ih*2',zoom);
  ff('-i',movie,'-ss',String(start/fps),'-t',String((end-start)/fps),'-map','0:v:0','-map','0:a:0',clip);
  return { frame,start,end,image:sha256File(image),zoom:sha256File(zoom),clip:sha256File(clip) };
}

// 只把 blind 目录交给首看者。原话独占写入，后续对照不能覆盖。
export function crossReview(sub, dir, planPath, input) {
  const plan = readJsonFile(reviewFile(dir,planPath));
  const { usage, version, rows, lines, fps, movie } = plan;
  const file = reviewFile(dir,movie);
  const { frameCount, probe } = countPassthroughFrames(file);
  if (!['pilot','candidate','delivery'].includes(usage) || !Number.isSafeInteger(version) || version < 1 ||
      !Number.isSafeInteger(fps) || probe.video.fps !== fps || rows.at(-1)?.end !== frameCount ||
      !Array.isArray(lines) || lines.some(l => !Number.isSafeInteger(l.start) || !Number.isSafeInteger(l.end) ||
        l.start < 0 || l.end <= l.start || l.end > frameCount)) throw new Error('复核时间线不符');
  const windows = subjectWindows(rows);
  const boundaries = rows.slice(1).map(r => r.start);
  const prompts = rows.map(({start,end}) => ({start,end}));
  const original = { usage, version, picture:sha256File(file), mix:decodeMix(file), edit:sha256Json(plan) };
  const key = sha256Json(original);
  const views = lines.map(l => firstListen(original,l));
  const folder = 'qc/cross/'+key;
  const root = ensureRealDir(dir,folder,{ create:sub === 'pack' });
  if (!root) throw new Error('缺同版验片包');
  const record = join(root,'first.json');
  const pack = join(root,'pack.json');
  // 完整写好才发布。两次收卷同时到达时，仅首个链接成功，失败方不覆盖原件。
  function save(path,data) {
    const staging = join(root,newPackId()+'.partial');
    const bytes = JSON.stringify(data);
    try {
      writeFileSync(staging,bytes,{flag:'wx'});
      linkSync(staging,path);
    } finally {
      rmSync(staging,{force:true});
    }
  }
  const frames = [...new Set(windows.map(w => w.frame))];
  if (sub === 'pack' && !existsSync(pack)) {
    const temp = join(root,newPackId());
    mkdirSync(temp);
    try {
      mkdirSync(join(temp,'blind'));
      copyFileSync(file,join(temp,'blind','movie'+extname(file)));
      save(join(temp,'blind','questions.json'),{ original,views,prompts });
      const samples = frames.map(f => extractComparison(file,temp,fps,f,frameCount));
      if (sha256File(file) !== original.picture) throw new Error('抽帧期间原件变化');
      save(pack,{ id:basename(temp),samples });
    } catch (error) {
      rmSync(temp,{ recursive:true,force:true });
      throw error;
    }
  }
  const { id,samples } = readJsonFile(reviewFile(dir,pack));
  const folderPath = join(root,safeSegment(id,'复核包'));
  if (sha256Json(readJsonFile(reviewFile(dir,join(folderPath,'blind','questions.json')))) !==
      sha256Json({original,views,prompts}) ||
      sha256File(reviewFile(dir,join(folderPath,'blind','movie'+extname(file)))) !== original.picture ||
      samples.length !== frames.length || samples.some((s,i) => s.frame !== frames[i] ||
        ['.png','-zoom.png','.mp4'].some((suffix,j) =>
          sha256File(reviewFile(dir,join(folderPath,s.frame+suffix))) !== s[['image','zoom','clip'][j]])))
    throw new Error('复核声画已变');
  if (sub === 'pack') return { ok:true,key,blind:join(folderPath,'blind'),original,views };
  function validateFirst(input) {
    if (rows.some(r => r.maker && r.maker === input.listener) || input.key !== key || input.seenAnswer !== false || input.speed !== 1 ||
        !input.words?.trim() || !input.listener?.trim() || input.listened !== true ||
        input.start !== 0 || input.end !== frameCount || input.lines?.length !== lines.length ||
        views.some((v,i) => input.lines[i]?.listener !== input.listener ||
          !judgeLine(v,lines[i],input.lines[i]).evidence))
      throw new Error('缺独立原速全片首看首听');
  }
  if (sub === 'record') {
    validateFirst(input);
    save(record,input);
    return { ok:true,key,locked:sha256File(record),folderPath,samples,windows,boundaries };
  }
  const first = readJsonFile(reviewFile(dir,record));
  validateFirst(first);
  if (input.locked !== sha256File(record) || first.key !== key || input.key !== key ||
      input.reviewer === first.listener || !input.reviewer?.trim() || !Array.isArray(input.pending))
    throw new Error('缺同版独立观察与未决项');
  const states = compareSubjects(windows,input.observations);
  const performances = views.map((v,i) => judgeLine(v,lines[i],first.lines[i],input.lines?.[i]));
  const seams = boundaries.map(frame => {
    const found = input.seams?.filter(s => s.frame === frame) ?? [];
    const s = found[0];
    if (found.length !== 1 || !s.picture?.trim() || !s.sound?.trim() || typeof s.matches !== 'boolean')
      return { frame,status:'waiting' };
    return { frame,picture:s.picture,sound:s.sound,status:s.matches ? 'pass' : 'fail' };
  });
  const checks = [...states,...performances,...seams];
  const failed = checks.filter(x => x.status === 'fail')
    .sort((a,b) => (a.frame ?? a.start)-(b.frame ?? b.start));
  return { key,original,states,performances,seams,samples,first:failed[0],pending:input.pending,
    ok:!input.pending.length && checks.every(x => x.status === 'pass'),
    replay:{ start:first.start,end:first.end,speed:first.speed,words:first.words,locked:input.locked } };
}

// ---------------------------------------------------------------------------
// 特写人物（likeness）观察项：仅主控登记，账本只追加，原 report.json 不改
// ---------------------------------------------------------------------------

export const OBSERVATION_SCHEMA = 1;
export const OBSERVATIONS_REL_PATH = 'qc/observations.jsonl';
const LIKENESS_ITEM_RE = /^likeness(?:-[A-Za-z0-9._-]+)?$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

export function isLikenessCheckItem(item) {
  return typeof item === 'string' && LIKENESS_ITEM_RE.test(item.trim());
}

function splitSessionAddr(raw) {
  if (typeof raw !== 'string') return { device: null, session: null };
  const s = raw.trim();
  if (!s) return { device: null, session: null };
  const idx = s.indexOf('::');
  if (idx === -1) return { device: null, session: s };
  const device = s.slice(0, idx).trim();
  const session = s.slice(idx + 2).trim();
  if (!device || !session) return { device: null, session: null };
  return { device, session };
}

function verifyDirectorSession(filmDir, film, sessionRaw) {
  const directorRaw = typeof film?.director_session === 'string' ? film.director_session.trim() : '';
  if (!directorRaw) {
    return { ok: false, code: 'DIRECTOR_SESSION_MISSING', message: 'film.json 未登记主控会话（director_session），禁止登记观察项' };
  }
  const reqRaw = typeof sessionRaw === 'string' ? sessionRaw.trim() : '';
  const req = splitSessionAddr(reqRaw);
  const dirAddr = splitSessionAddr(directorRaw);
  if (!req.session || !dirAddr.session) {
    return { ok: false, code: 'OBSERVATION_DIRECTOR_ONLY', message: '观察项登记人会话地址无效，只认片子登记的主控会话' };
  }
  if (req.session !== dirAddr.session) {
    return {
      ok: false,
      code: 'OBSERVATION_DIRECTOR_ONLY',
      message: `观察项只认片子登记的主控会话（${directorRaw}），拒绝 ${reqRaw}`,
    };
  }
  if (dirAddr.device && req.device && req.device !== dirAddr.device) {
    return {
      ok: false,
      code: 'OBSERVATION_DIRECTOR_ONLY',
      message: `观察项登记人设备前缀与主控会话不符（预期 ${directorRaw}，实际 ${reqRaw}）`,
    };
  }
  const workers = readWorkers(filmDir).filter((w) => w && w.type === 'worker');
  const matchingWorkers = workers.filter((w) => {
    const sid = typeof w.session_id === 'string' ? w.session_id.trim() : '';
    const wid = typeof w.worker_id === 'string' ? w.worker_id.trim() : '';
    const sAddr = splitSessionAddr(sid);
    const wAddr = splitSessionAddr(wid);
    return (sAddr.session && sAddr.session === req.session) || (wAddr.session && wAddr.session === req.session);
  });
  const latestWorker = matchingWorkers.at(-1);
  if (latestWorker) {
    const role = typeof latestWorker.role === 'string' ? latestWorker.role.trim().toLowerCase() : '';
    if (role && role !== 'lead' && role !== 'director') {
      return {
        ok: false,
        code: 'OBSERVATION_DIRECTOR_ONLY',
        message: `会话 ${reqRaw} 在 workers.jsonl 中的角色是 ${role}，不是主控会话，禁止登记观察项`,
      };
    }
  }
  if (!dirAddr.device && req.device) {
    const activeLeadWithDevice = matchingWorkers.findLast((w) => {
      const role = typeof w.role === 'string' ? w.role.trim().toLowerCase() : '';
      const status = typeof w.status === 'string' ? w.status.trim().toLowerCase() : 'active';
      if (role !== 'lead' && role !== 'director') return false;
      if (status && status !== 'active') return false;
      const dev = splitSessionAddr(w.session_id || '').device || (typeof w.device === 'string' ? w.device.trim() : '');
      return dev === req.device;
    });
    if (!activeLeadWithDevice) {
      return {
        ok: false,
        code: 'OBSERVATION_DIRECTOR_ONLY',
        message: `主控会话未在 workers.jsonl 登记设备前缀 ${req.device}，拒绝 ${reqRaw}`,
      };
    }
  }
  return { ok: true, canonicalSession: directorRaw };
}

function assertNoSymlinkAncestors(rootAbs, targetAbs, label) {
  const rootReal = realpathSync(rootAbs);
  let cur = dirname(targetAbs);
  while (cur && cur !== rootAbs && cur.startsWith(rootAbs + sep)) {
    if (existsSync(cur)) {
      const st = lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new VsError(EXIT_CODES.CHECK_FAILED, 'SYMLINK_FORBIDDEN', `${label}父目录不能是符号链接或非目录：${cur}`);
      }
      const curReal = realpathSync(cur);
      const rel = relative(rootReal, curReal);
      if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
        throw new VsError(EXIT_CODES.CHECK_FAILED, 'PATH_OUTSIDE_FILM', `${label}父目录越出片子目录：${cur}`);
      }
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
}

function resolvePlainFilmFile(filmDir, filePath, label) {
  const dir = resolve(filmDir);
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'INVALID_PATH', `${label}路径不能为空`);
  }
  const raw = filePath.trim();
  const abs = isAbsolute(raw) ? resolve(raw) : resolve(dir, raw);
  assertNoSymlinkAncestors(dir, abs, label);
  if (!existsSync(abs)) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'FILE_NOT_FOUND', `找不到${label}：${raw}`);
  }
  const st = lstatSync(abs);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'SYMLINK_FORBIDDEN', `${label}必须是片子目录内的普通文件：${raw}`);
  }
  const rootReal = realpathSync(dir);
  const fileReal = realpathSync(abs);
  const rel = relative(rootReal, fileReal);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'PATH_OUTSIDE_FILM', `${label}越出片子目录：${raw}`);
  }
  return { abs: fileReal, rel: toPosixRel(rootReal, fileReal) };
}

function observationsLedgerPath(filmDir) {
  return join(resolve(filmDir), 'qc', 'observations.jsonl');
}

function assertSafeObservationsLedger(filmDir, filePath) {
  const dir = resolve(filmDir);
  assertNoSymlinkAncestors(dir, filePath, 'observations.jsonl');
  if (!existsSync(filePath)) return;
  const st = lstatSync(filePath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'SYMLINK_FORBIDDEN', 'qc/observations.jsonl 必须是片子目录内的普通文件');
  }
  const rootReal = realpathSync(dir);
  const rel = relative(rootReal, realpathSync(filePath));
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'PATH_OUTSIDE_FILM', 'qc/observations.jsonl 越出片子目录');
  }
}

export function readLikenessObservations(filmDir) {
  const dir = resolve(filmDir);
  const filePath = observationsLedgerPath(dir);
  if (!existsSync(filePath)) return [];
  assertSafeObservationsLedger(dir, filePath);
  return readFileSync(filePath, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line, idx) => {
      try {
        return JSON.parse(line);
      } catch (err) {
        throw new VsError(EXIT_CODES.ERROR, 'CORRUPT_OBSERVATIONS', `qc/observations.jsonl 第 ${idx + 1} 行不是合法 JSON：${err.message}`);
      }
    });
}

function normalizeObservedCrops(filmDir, rawCrops) {
  const seen = new Set();
  const out = [];
  for (const raw of rawCrops) {
    const resolved = resolvePlainFilmFile(filmDir, raw, '观察项放大裁图');
    if (seen.has(resolved.rel)) continue;
    seen.add(resolved.rel);
    out.push({ path: resolved.rel, sha256: sha256File(resolved.abs).toLowerCase() });
  }
  return out;
}

function verifyStoredCropsOnDisk(filmDir, storedCrops) {
  if (!Array.isArray(storedCrops) || storedCrops.length === 0) {
    return { ok: false, reason: '观察项缺少放大裁图' };
  }
  for (const crop of storedCrops) {
    if (!crop || typeof crop.path !== 'string' || !SHA256_HEX_RE.test(String(crop.sha256 || ''))) {
      return { ok: false, reason: '观察项放大裁图字段格式无效' };
    }
    let resolved;
    try {
      resolved = resolvePlainFilmFile(filmDir, crop.path, '观察项放大裁图');
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : '观察项放大裁图不可读' };
    }
    const actualSha = sha256File(resolved.abs).toLowerCase();
    if (actualSha !== String(crop.sha256).toLowerCase()) {
      return { ok: false, reason: `观察项放大裁图指纹已变化：${crop.path}` };
    }
  }
  return { ok: true };
}

export function recordLikenessObservation({
  filmDir,
  shotId,
  attempt,
  session,
  env = process.env,
  reason,
  crops = [],
  item,
} = {}) {
  const dir = resolve(filmDir);
  const cleanShot = typeof shotId === 'string' ? shotId.trim() : '';
  if (!cleanShot) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_FLAG_VALUE', 'qc observe 需要有效的 --shot');
  }
  const att = Number(attempt);
  if (!Number.isInteger(att) || att <= 0) {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_ATTEMPT', `qc observe 需要正整数 --attempt，收到：${attempt}`);
  }
  const cleanReason = typeof reason === 'string' ? reason.trim() : '';
  if (!cleanReason) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_REASON', 'qc observe 需要非空 --reason（观察项依据）');
  }

  const film = readFilm(dir);
  const shot = findShot(readShots(dir), cleanShot);
  if (!shot) {
    throw new VsError(EXIT_CODES.ERROR, 'SHOT_NOT_FOUND', `shots.json 中找不到镜头 ${cleanShot}`);
  }

  const caller = env.CINDY_SESSION_ID || env.XDT_SESSION_ID || env.VIDEO_STUDIO_SESSION_ID;
  const actorCheck = verifyDirectorSession(dir, film, caller);
  if (!actorCheck.ok) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, actorCheck.code, actorCheck.message);
  }
  const declared = verifyDirectorSession(dir, film, session);
  if (!declared.ok) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, declared.code, declared.message);
  }

  const requestedItem = typeof item === 'string' && item.trim() ? item.trim() : null;
  if (requestedItem && !isLikenessCheckItem(requestedItem)) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'OBSERVATION_ITEM_FORBIDDEN',
      `观察项只限 likeness 检查项，禁止对 ${requestedItem} 登记观察项（hands 与其他待你看项不得放行）`,
    );
  }

  const reportRel = `qc/${cleanShot}/v${att}/report.json`;
  const reportFile = resolvePlainFilmFile(dir, reportRel, '验片报告 report.json');
  const reportSha = sha256File(reportFile.abs).toLowerCase();
  const report = readJsonFile(reportFile.abs, '验片报告 report.json');

  if (report.shot !== cleanShot || Number(report.attempt) !== att) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'REPORT_MISMATCH', `验片报告与目标镜头/尝试号不符：${reportRel}`);
  }
  if (report.result !== 'needs_human' || (Array.isArray(report.defects) && report.defects.length > 0)) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'OBSERVATION_NOT_ELIGIBLE',
      `只有无缺陷且结论为 needs_human 的验片报告才能登记 likeness 观察项（当前 result=${report.result ?? '未知'}）`,
    );
  }

  const needsHumanList = Array.isArray(report.needs_human) ? report.needs_human.filter((x) => typeof x === 'string' && x.trim()) : [];
  const likenessItems = [...new Set(needsHumanList.filter(isLikenessCheckItem))];
  let targetItem = requestedItem;
  if (targetItem) {
    if (!likenessItems.includes(targetItem)) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'OBSERVATION_ITEM_NOT_PENDING',
        `验片报告待你看项不含 ${targetItem}（当前 needs_human：${needsHumanList.join('、') || '无'}）`,
      );
    }
  } else if (likenessItems.length === 1) {
    targetItem = likenessItems[0];
  } else if (likenessItems.length === 0) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'OBSERVATION_ITEM_NOT_PENDING',
      `验片报告没有可登记的 likeness 待你看项（当前 needs_human：${needsHumanList.join('、') || '无'}）`,
    );
  } else {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'OBSERVATION_ITEM_AMBIGUOUS',
      `验片报告含多个 likeness 待你看项（${likenessItems.join('、')}），请用 --item 指定`,
    );
  }

  if (report.trust?.[targetItem] === 'trusted') {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'OBSERVATION_NOT_ELIGIBLE',
      `检查项 ${targetItem} 考卷状态已为 trusted，无需登记观察项`,
    );
  }

  const explicitCrops = Array.isArray(crops) ? crops.filter((c) => typeof c === 'string' && c.trim()) : [];
  let candidateCrops = explicitCrops;
  if (candidateCrops.length === 0) {
    const detail = Array.isArray(report.needs_human_detail)
      ? report.needs_human_detail.find((d) => d && d.item === targetItem)
      : null;
    candidateCrops = Array.isArray(detail?.crops) ? detail.crops.filter((c) => typeof c === 'string' && c.trim()) : [];
  }
  if (candidateCrops.length === 0) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'OBSERVATION_CROPS_REQUIRED',
      `登记 ${targetItem} 观察项必须附至少一张片内放大裁图（--crop 或报告自带 crops）`,
    );
  }
  const normalizedCrops = normalizeObservedCrops(dir, candidateCrops);

  const blockingNeedsHuman = needsHumanList.filter((x) => !isLikenessCheckItem(x));
  const orderGateEligible = blockingNeedsHuman.length === 0 && report.final_review_required !== true;

  const existing = readLikenessObservations(dir);
  const latestSame = existing.findLast(
    (row) =>
      row &&
      row.type === 'likeness_observation' &&
      row.shot === cleanShot &&
      Number(row.attempt) === att &&
      row.item === targetItem,
  );
  if (
    latestSame &&
    latestSame.pack_id === (report.pack_id ?? null) &&
    latestSame.report_sha256 === reportSha &&
    latestSame.recorded_by === actorCheck.canonicalSession &&
    latestSame.reason === cleanReason &&
    JSON.stringify(latestSame.crops) === JSON.stringify(normalizedCrops)
  ) {
    return {
      ok: true,
      already_recorded: true,
      ledger_path: OBSERVATIONS_REL_PATH,
      observation: latestSame,
      order_gate_eligible: orderGateEligible,
      blocking_needs_human: blockingNeedsHuman,
    };
  }

  const inputs = Array.isArray(report.inputs)
    ? report.inputs
        .filter((i) => i && typeof i.sha256 === 'string' && i.sha256.trim())
        .map((i) => ({ file: typeof i.file === 'string' ? i.file : null, sha256: i.sha256.trim().toLowerCase() }))
    : [];
  const recordedAt = new Date().toISOString();
  const payloadBase = {
    schema: OBSERVATION_SCHEMA,
    type: 'likeness_observation',
    shot: cleanShot,
    attempt: att,
    kind: report.kind || 'keyframe',
    ...(report.endpoint ? { endpoint: report.endpoint } : {}),
    pack_id: report.pack_id ?? null,
    item: targetItem,
    report_path: reportFile.rel,
    report_sha256: reportSha,
    contract_sha256: report.contract_sha256 ?? null,
    inputs,
    crops: normalizedCrops,
    reason: cleanReason,
    recorded_by: actorCheck.canonicalSession,
    recorded_at: recordedAt,
  };
  const observationId = `obs-${cleanShot}-v${att}-${sha256Json(payloadBase).slice(0, 10)}`;
  const entry = { observation_id: observationId, ...payloadBase };

  const ledgerPath = observationsLedgerPath(dir);
  mkdirSync(dirname(ledgerPath), { recursive: true });
  assertSafeObservationsLedger(dir, ledgerPath);
  appendFileSync(ledgerPath, `${JSON.stringify(entry)}\n`, 'utf8');

  return {
    ok: true,
    already_recorded: false,
    ledger_path: OBSERVATIONS_REL_PATH,
    observation: entry,
    order_gate_eligible: orderGateEligible,
    blocking_needs_human: blockingNeedsHuman,
  };
}

export function resolveLikenessObservationPass(filmDir, { film, reportPath, report, inputSha } = {}) {
  const dir = resolve(filmDir);
  if (!report || typeof report !== 'object') {
    return { ok: false, reason: '缺少验片报告' };
  }
  if (report.result !== 'needs_human') {
    return { ok: false, reason: `验片结论为 ${report.result ?? '未知'}，不适用 likeness 观察项放行` };
  }
  if (report.final_review_required === true) {
    return { ok: false, reason: '候选版单路验片须先完成定稿复核，不能用观察项绕过' };
  }
  if (Array.isArray(report.defects) && report.defects.length > 0) {
    return { ok: false, reason: '验片报告存在缺陷，不能用观察项放行' };
  }
  const needsHuman = Array.isArray(report.needs_human) ? report.needs_human : [];
  if (needsHuman.length === 0) {
    return { ok: false, reason: '验片报告缺少 needs_human 清单' };
  }
  const nonLikeness = needsHuman.filter((item) => !isLikenessCheckItem(item));
  if (nonLikeness.length > 0) {
    return { ok: false, reason: `存在不可用观察项放行的待你看项：${nonLikeness.join('、')}` };
  }
  if (Array.isArray(report.needs_human_detail)) {
    const detailNonLikeness = report.needs_human_detail
      .map((d) => d?.item)
      .filter((item) => !isLikenessCheckItem(item));
    if (detailNonLikeness.length > 0) {
      return { ok: false, reason: `needs_human_detail 含非 likeness 待你看项：${detailNonLikeness.join('、')}` };
    }
  }

  for (const item of needsHuman) {
    if (report.trust?.[item] === 'trusted') {
      return { ok: false, reason: `${item} 考卷已为 trusted，不走观察项放行` };
    }
  }

  if (!reportPath) {
    return { ok: false, reason: '缺少验片报告路径' };
  }
  let resolvedReport;
  try {
    resolvedReport = resolvePlainFilmFile(dir, reportPath, '验片报告 report.json');
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : '验片报告不可读' };
  }
  const actualReportSha = sha256File(resolvedReport.abs).toLowerCase();
  const filmDoc = film || readFilm(dir);
  const rows = readLikenessObservations(dir);
  const uniqueItems = [...new Set(needsHuman)];
  const matched = [];
  const cleanInputSha = typeof inputSha === 'string' && inputSha.trim() ? inputSha.trim().toLowerCase() : null;

  for (const item of uniqueItems) {
    const latest = rows.findLast(
      (row) =>
        row &&
        row.type === 'likeness_observation' &&
        row.shot === report.shot &&
        Number(row.attempt) === Number(report.attempt) &&
        row.item === item,
    );
    if (!latest) {
      return { ok: false, reason: `镜头 ${report.shot} v${report.attempt} 的 ${item} 尚未由主控登记观察项` };
    }
    const actor = verifyDirectorSession(dir, filmDoc, latest.recorded_by);
    if (!actor.ok) {
      return { ok: false, reason: `观察项登记人校验未通过：${actor.message}` };
    }
    if (report.pack_id && latest.pack_id !== report.pack_id) {
      return { ok: false, reason: `观察项绑定包号（${latest.pack_id}）与最新报告（${report.pack_id}）不一致` };
    }
    if (String(latest.report_sha256 || '').toLowerCase() !== actualReportSha) {
      return { ok: false, reason: '验片报告内容已变化，须主控重新核对并登记观察项' };
    }
    if (typeof latest.reason !== 'string' || !latest.reason.trim()) {
      return { ok: false, reason: '观察项缺少主控依据' };
    }
    if (cleanInputSha) {
      const hasInput = Array.isArray(latest.inputs) && latest.inputs.some((i) => String(i?.sha256 || '').toLowerCase() === cleanInputSha);
      if (!hasInput) {
        return { ok: false, reason: '观察项未覆盖当前输入图指纹' };
      }
    }
    const cropCheck = verifyStoredCropsOnDisk(dir, latest.crops);
    if (!cropCheck.ok) {
      return { ok: false, reason: cropCheck.reason };
    }
    matched.push(latest);
  }

  return { ok: true, observations: matched, observation: matched[0] };
}

function isPendingLikenessOnly(report) {
  return report.result === 'needs_human' && !report.final_review_required &&
    !report.defects?.length && Array.isArray(report.needs_human) &&
    report.needs_human.length > 0 && report.needs_human.every(isLikenessCheckItem) &&
    !(report.needs_human_detail ?? []).some(detail => !isLikenessCheckItem(detail?.item));
}

function latestReportAttemptForSlot(filmDir, shotId, kind, endpoint, inputs) {
  const sources = new Set((inputs ?? []).map(i => i.sha256?.toLowerCase()).filter(Boolean));
  const shotDir = join(resolve(filmDir), 'qc', shotId);
  if (!existsSync(shotDir)) return 0;
  let latestAttempt = 0;
  for (const ent of readdirSync(shotDir, { withFileTypes: true })) {
    if (!ent.isDirectory() || !/^v\d+$/.test(ent.name)) continue;
    const num = Number(ent.name.slice(1));
    const rp = join(shotDir, ent.name, 'report.json');
    if (!existsSync(rp)) continue;
    try {
      const st = lstatSync(rp);
      if (st.isSymbolicLink() || !st.isFile()) continue;
      const rep = JSON.parse(readFileSync(rp, 'utf8'));
      if (rep.final_review_required || !['pass', 'needs_human'].includes(rep.result)) continue;
      if (rep.result === 'needs_human' && !rep.inputs?.some(i => sources.has(i.sha256?.toLowerCase()))) continue;
      // 混合待确认记录只记账，不能覆盖实际用于下单的观察项。
      if (rep.result === 'needs_human' && rep.needs_human?.some(isLikenessCheckItem) && !isPendingLikenessOnly(rep)) continue;
      const repKind = rep.kind || 'keyframe';
      const repEndpoint = rep.endpoint || null;
      if (repKind === kind && repEndpoint === (endpoint || null) && num > latestAttempt) {
        latestAttempt = num;
      }
    } catch {
      // 忽略损坏的其它尝试目录
    }
  }
  return latestAttempt;
}

export function collectFilmLikenessObservations(filmDir, { shots, checkSource } = {}) {
  const dir = resolve(filmDir);
  const rows = readLikenessObservations(dir);
  if (rows.length === 0) return [];
  const film = readFilm(dir);
  const shotOrder = Array.isArray(shots) ? new Map(shots.map((s, idx) => [String(s), idx])) : null;

  // 同 (shot, attempt, item) 取账本最新一行
  const byAttemptItem = new Map();
  for (const row of rows) {
    if (!row || row.type !== 'likeness_observation') continue;
    if (!isLikenessCheckItem(row.item)) continue;
    if (shotOrder && !shotOrder.has(row.shot)) continue;
    if (!verifyDirectorSession(dir, film, row.recorded_by).ok) continue;
    const key = `${row.shot}|${Number(row.attempt)}|${row.item}`;
    byAttemptItem.set(key, row);
  }

  // 同 (shot, kind, endpoint, item) 只保留最高尝试号的有效观察项，且未被同一位置的新报告取代
  const bySlotItem = new Map();
  for (const row of byAttemptItem.values()) {
    const kind = row.kind || 'keyframe';
    const endpoint = row.endpoint || null;
    const att = Number(row.attempt);
    const reportRel = row.report_path || `qc/${row.shot}/v${att}/report.json`;
    let reportFile;
    try {
      reportFile = resolvePlainFilmFile(dir, reportRel, '验片报告 report.json');
    } catch {
      continue;
    }
    if (sha256File(reportFile.abs).toLowerCase() !== String(row.report_sha256 || '').toLowerCase()) {
      continue;
    }
    let report;
    try {
      report = readJsonFile(reportFile.abs, '验片报告 report.json');
    } catch {
      continue;
    }
    if (!isPendingLikenessOnly(report) || !report.needs_human.includes(row.item)) {
      continue;
    }
    if (latestReportAttemptForSlot(dir, row.shot, kind, endpoint, report.inputs) > att) {
      continue;
    }
    const slotKey = `${row.shot}|${kind}|${endpoint || ''}|${row.item}`;
    const prev = bySlotItem.get(slotKey);
    if (!prev || att > Number(prev.attempt)) {
      bySlotItem.set(slotKey, { ...row, inputs: report.inputs ?? [] });
    }
  }

  for (const row of bySlotItem.values()) {
    for (const input of row.inputs) checkSource?.(input.sha256);
  }
  const active = [...bySlotItem.values()].map((row) => ({
    observation_id: row.observation_id,
    shot: row.shot,
    attempt: Number(row.attempt),
    kind: row.kind || 'keyframe',
    ...(row.endpoint ? { endpoint: row.endpoint } : {}),
    item: row.item,
    reason: row.reason,
    recorded_by: row.recorded_by,
    recorded_at: row.recorded_at,
    report_path: row.report_path,
    report_sha256: row.report_sha256,
    crops: Array.isArray(row.crops)
      ? row.crops.map((c) => ({ path: c.path, sha256: String(c.sha256 || '').toLowerCase() }))
      : [],
  }));

  active.sort((a, b) => {
    if (shotOrder) {
      const ia = shotOrder.get(a.shot) ?? Number.MAX_SAFE_INTEGER;
      const ib = shotOrder.get(b.shot) ?? Number.MAX_SAFE_INTEGER;
      if (ia !== ib) return ia - ib;
    }
    if (a.shot !== b.shot) return a.shot.localeCompare(b.shot);
    if (a.attempt !== b.attempt) return a.attempt - b.attempt;
    return a.item.localeCompare(b.item);
  });

  return active;
}

// ---------------------------------------------------------------------------
// 程序提示 24 小时主控处置（真缺陷 / 设计动作 / 观察项）
// 账本只追加 qc/program-dispositions.jsonl，不改原 program.json 与 vision 答卷
// ---------------------------------------------------------------------------

export const PROGRAM_DISPOSITION_SCHEMA = 1;
export const PROGRAM_DISPOSITIONS_REL_PATH = 'qc/program-dispositions.jsonl';
export const PROGRAM_PROMPT_DEADLINE_HOURS = 24;
export const PROGRAM_PROMPT_DEADLINE_MS = PROGRAM_PROMPT_DEADLINE_HOURS * 3600 * 1000;
export const PROGRAM_PROMPT_NEXT_STEP_NAME = '处置程序提示';

export const PROGRAM_DISPOSITION_CHOICES = Object.freeze({
  true_defect: '真缺陷',
  intentional_motion: '设计动作',
  observation: '观察项',
});

const PROGRAM_DISPOSITION_ALIASES = new Map([
  ['true_defect', 'true_defect'],
  ['真缺陷', 'true_defect'],
  ['intentional_motion', 'intentional_motion'],
  ['设计动作', 'intentional_motion'],
  ['observation', 'observation'],
  ['观察项', 'observation'],
]);

const NON_EVENT_PROGRAM_CHECK_KEYS = ['flash', 'jump', 'cut', 'spike', 'av', 'spec', 'grain'];

function normalizeOptionalIso(raw, label = '时间') {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'INVALID_TIMESTAMP', `${label}必须是 ISO 时间字符串`);
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'INVALID_TIMESTAMP', `${label}不是合法 ISO 时间：${raw}`);
  }
  return new Date(ms).toISOString();
}

export function normalizeProgramDisposition(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'INVALID_DISPOSITION',
      '处置不能为空，只能选真缺陷（true_defect）、设计动作（intentional_motion）或观察项（observation）',
    );
  }
  const key = raw.trim();
  const normalized = PROGRAM_DISPOSITION_ALIASES.get(key) || PROGRAM_DISPOSITION_ALIASES.get(key.toLowerCase());
  if (!normalized) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'INVALID_DISPOSITION',
      `不支持的处置值「${key}」，只能选真缺陷（true_defect）、设计动作（intentional_motion）或观察项（observation）`,
    );
  }
  return normalized;
}

export function hasNonEventProgramDefect(programData) {
  if (!programData || typeof programData !== 'object') return false;
  if (Array.isArray(programData.defects)) {
    for (const d of programData.defects) {
      const t = String(d?.type || '').trim();
      if (t && t !== 'event') return true;
    }
  }
  if (programData.checks && typeof programData.checks === 'object') {
    for (const key of NON_EVENT_PROGRAM_CHECK_KEYS) {
      if (programData.checks[key]?.pass === false) return true;
    }
  }
  return false;
}

function programFrameUpperBound(kind, programData, key) {
  if (kind === 'keyframe') {
    const inputCount = Array.isArray(key?.inputs) && key.inputs.length > 0 ? key.inputs.length : 1;
    return inputCount;
  }
  const candidates = [
    programData?.input?.decoded_frames,
    programData?.frame_count,
    programData?.video?.frame_count,
  ];
  for (const c of candidates) {
    if (Number.isInteger(c) && c > 0) return c;
  }
  return null;
}

function parseEvidenceFrames(raw, { kind, programData, key } = {}) {
  let parts;
  if (Array.isArray(raw)) {
    parts = raw.flatMap((v) => (typeof v === 'string' ? v.split(',') : [v]));
  } else if (typeof raw === 'string') {
    parts = raw.split(',');
  } else if (typeof raw === 'number') {
    parts = [raw];
  } else {
    parts = [];
  }
  const cleaned = parts.map((v) => (typeof v === 'string' ? v.trim() : v)).filter((v) => v !== '' && v !== null && v !== undefined);
  if (cleaned.length === 0) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'INVALID_EVIDENCE_FRAMES', '必须填写合法的依据帧号（--frames）');
  }
  const upperBound = programFrameUpperBound(kind, programData, key);
  const parsed = [];
  const seen = new Set();
  for (const item of cleaned) {
    if (typeof item === 'boolean') {
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'INVALID_EVIDENCE_FRAMES', `依据帧号必须是整数：${String(item)}`);
    }
    const n = typeof item === 'number' ? item : (/^-?\d+$/.test(String(item)) ? Number(item) : NaN);
    if (!Number.isInteger(n) || n < 0) {
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'INVALID_EVIDENCE_FRAMES', `依据帧号无效（必须是非负整数）：${String(item)}`);
    }
    if (upperBound !== null && n >= upperBound) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'INVALID_EVIDENCE_FRAMES',
        `依据帧号 ${n} 超出当前素材有效帧范围 [0, ${upperBound - 1}]`,
      );
    }
    if (!seen.has(n)) {
      seen.add(n);
      parsed.push(n);
    }
  }
  parsed.sort((a, b) => a - b);
  return parsed;
}

function isValidStoredEvidenceFrames(frames, { kind, programData, key } = {}) {
  if (!Array.isArray(frames) || frames.length === 0) return false;
  const upperBound = programFrameUpperBound(kind, programData, key);
  return frames.every((n) => Number.isInteger(n) && n >= 0 && (upperBound === null || n < upperBound));
}

function formatFrameSpan(start, end) {
  return start === end ? `${start}` : `${start}-${end}`;
}

export function extractProgramPrompts(programData, key = null) {
  if (!programData || typeof programData !== 'object') return [];
  const prompts = [];
  const usedIds = new Map();
  const pushPrompt = (baseId, prompt) => {
    const count = (usedIds.get(baseId) || 0) + 1;
    usedIds.set(baseId, count);
    const prompt_id = count === 1 ? baseId : `${baseId}#${count}`;
    prompts.push({ prompt_id, ...prompt });
  };

  const coveredFrames = new Set();
  const seenEventSpans = new Set();
  if (Array.isArray(programData.defects)) {
    for (const d of programData.defects) {
      if (!d || String(d.type || '').trim() !== 'event') continue;
      let start = null;
      let end = null;
      if (Array.isArray(d.frames) && d.frames.length >= 2 && Number.isInteger(d.frames[0]) && Number.isInteger(d.frames[1])) {
        start = Math.min(d.frames[0], d.frames[1]);
        end = Math.max(d.frames[0], d.frames[1]);
      } else if (Array.isArray(d.frames) && d.frames.length === 1 && Number.isInteger(d.frames[0])) {
        start = d.frames[0];
        end = d.frames[0];
      } else if (Number.isInteger(d.frame)) {
        start = d.frame;
        end = d.frame;
      }
      if (start !== null && end !== null && start >= 0) {
        const spanKey = `${start}-${end}`;
        if (seenEventSpans.has(spanKey)) continue;
        seenEventSpans.add(spanKey);
        const frames = [];
        for (let fr = start; fr <= end; fr += 1) {
          frames.push(fr);
          coveredFrames.add(fr);
        }
        pushPrompt(`event:${formatFrameSpan(start, end)}`, {
          kind: 'event',
          frames,
          frame_range: [start, end],
          ...(Number.isFinite(d.peak_frac) ? { peak_frac: d.peak_frac } : {}),
          summary: `短时事件帧 ${formatFrameSpan(start, end)}`,
        });
      } else {
        pushPrompt('event:unknown', {
          kind: 'event',
          frames: [],
          summary: '短时事件',
        });
      }
    }
  }

  const extraSuspicious = [...new Set((Array.isArray(programData.suspicious_frames) ? programData.suspicious_frames : [])
    .filter((f) => Number.isInteger(f) && f >= 0 && !coveredFrames.has(f)))]
    .sort((a, b) => a - b);
  if (extraSuspicious.length > 0) {
    let runStart = extraSuspicious[0];
    let runEnd = extraSuspicious[0];
    const emitRun = (s, e) => {
      const frames = [];
      for (let fr = s; fr <= e; fr += 1) frames.push(fr);
      pushPrompt(`suspicious:${formatFrameSpan(s, e)}`, {
        kind: 'suspicious_frames',
        frames,
        frame_range: [s, e],
        summary: `程序可疑帧 ${formatFrameSpan(s, e)}`,
      });
    };
    for (let i = 1; i < extraSuspicious.length; i += 1) {
      const fr = extraSuspicious[i];
      if (fr === runEnd + 1) {
        runEnd = fr;
      } else {
        emitRun(runStart, runEnd);
        runStart = fr;
        runEnd = fr;
      }
    }
    emitRun(runStart, runEnd);
  }

  const uncalSet = new Set();
  if (Array.isArray(programData.uncalibrated_items)) {
    for (const item of programData.uncalibrated_items) {
      if (typeof item === 'string' && item.trim()) uncalSet.add(item.trim());
    }
  }
  if (programData.checks && typeof programData.checks === 'object') {
    for (const [checkKey, checkVal] of Object.entries(programData.checks)) {
      if (checkVal && typeof checkVal === 'object' && checkVal.uncalibrated === true) {
        uncalSet.add(checkKey);
      }
    }
  }
  if (uncalSet.size === 0 && (programData.uncalibrated === true || programData.calibration === 'uncalibrated')) {
    uncalSet.add('program');
  }
  for (const item of [...uncalSet].sort()) {
    pushPrompt(`uncalibrated:${item}`, {
      kind: 'uncalibrated',
      item,
      frames: [],
      summary: `未校准检查项 ${item}`,
    });
  }

  const allVqs = Array.isArray(programData.vision_questions) ? programData.vision_questions : [];
  const relevantVqs = key?.pure_black_transition
    ? allVqs.filter((v) => String(v?.id || '').trim() !== 'ref_stats')
    : allVqs;
  const keyQids = new Set(Array.isArray(key?.question_ids) ? key.question_ids : []);
  const mappedPqIds = new Set(
    (Array.isArray(key?.program_questions) ? key.program_questions : [])
      .filter((q) => keyQids.has(q.question_id))
      .map((q) => String(q.program_question_id || '').trim()),
  );
  const seenVq = new Set();
  for (const v of relevantVqs) {
    const vqId = String(v?.id || '').trim();
    if (!vqId || seenVq.has(vqId)) continue;
    seenVq.add(vqId);
    const coveredByPack = Boolean(key?.program_sha256) && mappedPqIds.has(vqId);
    if (!coveredByPack) {
      pushPrompt(`vision_question:${vqId}`, {
        kind: 'vision_question',
        question_id: vqId,
        frames: [],
        summary: typeof v?.question === 'string' && v.question.trim() ? v.question.trim() : `未解看图题 ${vqId}`,
      });
    }
  }

  if (prompts.length === 0 && programData.auto_pass !== true) {
    pushPrompt('program:auto_pass', {
      kind: 'program',
      frames: [],
      summary: '程序检查未自动放行',
    });
  }
  return prompts;
}

function programPromptDefectType(prompt) {
  if (!prompt) return 'motion_distortion';
  if (prompt.kind === 'event' || prompt.kind === 'suspicious_frames') return 'motion_distortion';
  if (prompt.kind === 'vision_question') {
    return questionDefectType(`${PROGRAM_VISION_SOURCE_PREFIX}${prompt.question_id || ''}`);
  }
  if (prompt.kind === 'uncalibrated') {
    if (prompt.item === 'ref_stats') return 'style_drift';
    if (prompt.item === 'event' || prompt.item === 'program') return 'motion_distortion';
    return programDefectId({ type: prompt.item });
  }
  return 'motion_distortion';
}

function evaluateProgramPromptEligibility({ program, key, shot }) {
  if (key?.kind === 'transition') {
    return { eligible: false, code: 'PROGRAM_PROMPT_UNSUPPORTED', reason: '整片母版交接包不适用单镜头程序提示处置' };
  }
  if (!program) {
    return { eligible: false, code: 'PROGRAM_MISSING', reason: '这一镜还没有程序检查结果 program.json，禁止通过程序提示处置放行' };
  }
  if (key?.no_program_reason && (key.references || hasLastReference(shot))) {
    return { eligible: false, code: 'PROGRAM_DUAL_END_UNVERIFIED', reason: '双端镜头先出包后须用程序报告重新核对参考图，禁止通过程序提示处置放行' };
  }
  const currentProgramSha = sha256File(program.path).toLowerCase();
  if (!key?.program_sha256) {
    return { eligible: false, code: 'PROGRAM_UNBOUND', reason: '出包时未绑定程序检查报告，须重新出包后再处置' };
  }
  if (currentProgramSha !== String(key.program_sha256).toLowerCase()) {
    return { eligible: false, code: 'PROGRAM_CHANGED', reason: '出包后 program.json 指纹已变化，须重新出包核对，禁止通过程序提示处置放行' };
  }
  if (hasNonEventProgramDefect(program.data)) {
    return {
      eligible: false,
      code: 'PROGRAM_DEFECT_NON_EVENT',
      reason: '程序检查存在非 event 类缺陷（flash/jump/cut/spike/av/spec/grain 等），不可通过程序提示处置放行',
    };
  }
  if (program.data.auto_pass === true) {
    return { eligible: false, code: 'NO_PENDING_PROGRAM_PROMPTS', reason: '程序检查已自动放行，没有待处置程序提示' };
  }
  if (key && programVisionAnswered(program, key)) {
    return { eligible: false, code: 'NO_PENDING_PROGRAM_PROMPTS', reason: '程序检查看图确认题已由验片员解决，没有待处置程序提示' };
  }
  return { eligible: true, program_sha256: currentProgramSha };
}

function programDispositionsLedgerPath(filmDir) {
  return join(resolve(filmDir), 'qc', 'program-dispositions.jsonl');
}

function assertSafeProgramDispositionsLedger(filmDir, filePath) {
  const dir = resolve(filmDir);
  assertNoSymlinkAncestors(dir, filePath, 'program-dispositions.jsonl');
  if (!existsSync(filePath)) return;
  const st = lstatSync(filePath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'SYMLINK_FORBIDDEN', 'qc/program-dispositions.jsonl 必须是片子目录内的普通文件');
  }
  const rootReal = realpathSync(dir);
  const rel = relative(rootReal, realpathSync(filePath));
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'PATH_OUTSIDE_FILM', 'qc/program-dispositions.jsonl 越出片子目录');
  }
}

export function readProgramPromptDispositions(filmDir, { requireTrailingNewline = false } = {}) {
  const dir = resolve(filmDir);
  const filePath = programDispositionsLedgerPath(dir);
  if (!existsSync(filePath)) return [];
  assertSafeProgramDispositionsLedger(dir, filePath);
  const raw = readFileSync(filePath, 'utf8');
  if (!raw.trim()) return [];
  if (requireTrailingNewline && !raw.endsWith('\n')) {
    throw new VsError(EXIT_CODES.ERROR, 'CORRUPT_PROGRAM_DISPOSITIONS', 'qc/program-dispositions.jsonl 末行不完整，拒绝追加');
  }
  return raw
    .split('\n')
    .filter((line) => line.trim())
    .map((line, idx) => {
      try {
        return JSON.parse(line);
      } catch (err) {
        throw new VsError(
          EXIT_CODES.ERROR,
          'CORRUPT_PROGRAM_DISPOSITIONS',
          `qc/program-dispositions.jsonl 第 ${idx + 1} 行不是合法 JSON：${err.message}`,
        );
      }
    });
}

function programPromptNextStepVersion(shotId, attempt, packId) {
  return `qc-${shotId}-v${Number(attempt)}-${packId}`;
}

function isInterimReport(report) {
  // 连续无效答卷会转交人工处理，但仍未产生可取代程序待办的有效结论。
  return report.valid === false || report.result === 'pending' || report.result === 'invalid';
}

function* programReports(qcRoot, sid, attempt) {
  const shotQcDir = join(qcRoot, sid);
  if (!existsSync(shotQcDir)) return;
  const stDir = lstatSync(shotQcDir);
  if (stDir.isSymbolicLink() || !stDir.isDirectory()) return;

  const attemptNums = [];
  if (attempt !== undefined && attempt !== null && attempt !== '') {
    const n = Number(attempt);
    if (Number.isInteger(n) && n >= 1) attemptNums.push(n);
  } else {
    for (const ent of readdirSync(shotQcDir, { withFileTypes: true })) {
      if (!ent.isDirectory() || !/^v\d+$/.test(ent.name)) continue;
      attemptNums.push(Number(ent.name.slice(1)));
    }
    attemptNums.sort((a, b) => a - b);
  }

  for (const att of attemptNums) {
    const rp = join(shotQcDir, `v${att}`, 'report.json');
    if (!existsSync(rp)) continue;
    let rep;
    try {
      const st = lstatSync(rp);
      if (st.isSymbolicLink() || !st.isFile()) continue;
      rep = JSON.parse(readFileSync(rp, 'utf8'));
    } catch {
      continue;
    }
    if (!rep || typeof rep !== 'object') continue;
    // 新尝试尚无结论时，沿用此前有效报告。原包重新收卷时只沿用其待办。
    if (isInterimReport(rep) && rep.program_prompts?.resolved !== false) continue;
    const slotKey = `${rep.kind || 'keyframe'}|${rep.endpoint || ''}`;
    yield { sid, att, rep, slotKey };
  }
}

// 报告落盘后才同步提醒。与 prompts 共用版本顺序，同镜头的其他端点互不影响。
function reconcileProgramReminders(dir, film, report) {
  if (!film.director_session || isInterimReport(report)) return;
  const { shot, attempt, pack_id: packId, program_prompts: prompts } = report;
  const prefix = `qc-${shot}-v`;
  const open = listNextSteps(dir).filter(s => s.step === PROGRAM_PROMPT_NEXT_STEP_NAME && s.version.startsWith(prefix));
  if (!open.length && !prompts) return;
  const slot = `${report.kind || 'keyframe'}|${report.endpoint || ''}`;
  const attempts = new Set();
  let latest;
  for (const entry of programReports(join(dir, 'qc'), shot)) {
    if (entry.slotKey !== slot) continue;
    attempts.add(entry.att);
    latest = entry;
  }
  if (!latest) return;
  const receipts = [`qc/${shot}/v${latest.att}/report.json`];
  const current = programPromptNextStepVersion(shot, latest.att, latest.rep.pack_id);
  const pending = latest.rep.program_prompts;
  const active = pending && !pending.resolved && latest.rep.needs_human?.includes('program');
  for (const item of open) {
    const match = /^(\d+)-/.exec(item.version.slice(prefix.length));
    if (!match || !attempts.has(Number(match[1]))) continue;
    if (item.version === current && active) continue;
    doneNextStep(dir, { version: item.version, step: item.step, receipts, at: report.recorded_at });
  }
  if (active && latest.att === attempt && latest.rep.pack_id === packId) {
    syncProgramPromptNextStep(dir, film, {
      shotId: shot, attempt, packId, dueAt: pending.due_at, detectedAt: pending.detected_at, resolved: false, receipts,
    });
  }
}

function syncProgramPromptNextStep(filmDir, film, { shotId, attempt, packId, dueAt, detectedAt, resolved, closedAt, receipts = [] }) {
  const director = typeof film?.director_session === 'string' ? film.director_session.trim() : '';
  if (!director) return false;
  const version = programPromptNextStepVersion(shotId, attempt, packId);
  const step = PROGRAM_PROMPT_NEXT_STEP_NAME;
  if (!resolved) {
    try {
      setNextStep(filmDir, {
        version,
        step,
        owner: director,
        due_at: dueAt,
        receipts: receipts.length > 0 ? receipts : [`qc/${shotId}/v${Number(attempt)}/report.json`],
        at: detectedAt,
      });
    } catch (err) {
      if (err?.ruleCode !== 'NEXT_STEP_ALREADY_DONE') throw err;
    }
    return false;
  }
  const openItems = listNextSteps(filmDir);
  const match = openItems.find((item) => item.version === version && item.step === step);
  if (!match) return false;
  doneNextStep(filmDir, {
    version,
    step,
    receipts,
    at: closedAt || new Date().toISOString(),
  });
  return true;
}

function foldValidProgramPromptDispositions(filmDir, film, { shotId, attempt, packId, programSha, kind, programData, key }) {
  const rows = readProgramPromptDispositions(filmDir);
  const byPrompt = new Map();
  for (const row of rows) {
    if (!row || row.type !== 'program_prompt_disposition') continue;
    if (row.shot !== shotId || Number(row.attempt) !== Number(attempt)) continue;
    if (row.pack_id !== packId) continue;
    if (String(row.program_sha256 || '').toLowerCase() !== String(programSha).toLowerCase()) continue;
    if (typeof row.prompt_id !== 'string' || !row.prompt_id.trim()) continue;
    if (!PROGRAM_DISPOSITION_CHOICES[row.disposition]) continue;
    if (typeof row.reason !== 'string' || !row.reason.trim()) continue;
    if (!isValidStoredEvidenceFrames(row.evidence_frames, { kind, programData, key })) continue;
    if (!verifyDirectorSession(filmDir, film, row.recorded_by).ok) continue;
    if (row.disposition === 'observation') {
      const cropCheck = verifyStoredCropsOnDisk(filmDir, row.crops);
      if (!cropCheck.ok) continue;
    }
    byPrompt.set(row.prompt_id.trim(), row);
  }
  return byPrompt;
}

function evaluateProgramPromptsForReport({ filmDir, film, shotId, attempt, key, program, recordedAt, prevReport }) {
  const currentProgramSha = sha256File(program.path).toLowerCase();
  const prompts = extractProgramPrompts(program.data, key);
  let detectedAt = recordedAt;
  if (prevReport && prevReport.pack_id === key.pack_id) {
    const prevDetected = prevReport.program_prompts?.detected_at;
    if (typeof prevDetected === 'string' && Number.isFinite(Date.parse(prevDetected))) {
      detectedAt = new Date(Date.parse(prevDetected)).toISOString();
    } else if (
      Array.isArray(prevReport.needs_human) &&
      prevReport.needs_human.includes('program') &&
      typeof prevReport.recorded_at === 'string' &&
      Number.isFinite(Date.parse(prevReport.recorded_at))
    ) {
      detectedAt = new Date(Date.parse(prevReport.recorded_at)).toISOString();
    }
  }
  const dueAt = new Date(Date.parse(detectedAt) + PROGRAM_PROMPT_DEADLINE_MS).toISOString();
  const disposedById = foldValidProgramPromptDispositions(filmDir, film, {
    shotId,
    attempt,
    packId: key.pack_id,
    programSha: currentProgramSha,
    kind: key.kind,
    programData: program.data,
    key,
  });

  const defects = [];
  const dispositions = [];
  const observations = [];
  const pending = [];
  const promptSummaries = [];

  for (const prompt of prompts) {
    const disp = disposedById.get(prompt.prompt_id);
    if (!disp) {
      pending.push(prompt);
      promptSummaries.push({
        ...prompt,
        detected_at: detectedAt,
        due_at: dueAt,
        status: 'pending',
      });
      continue;
    }
    const crops = Array.isArray(disp.crops)
      ? disp.crops.map((c) => ({ path: c.path, sha256: String(c.sha256 || '').toLowerCase() }))
      : [];
    const dispSummary = {
      disposition_id: disp.disposition_id,
      prompt_id: prompt.prompt_id,
      prompt_kind: prompt.kind,
      disposition: disp.disposition,
      disposition_label: PROGRAM_DISPOSITION_CHOICES[disp.disposition],
      evidence_frames: [...disp.evidence_frames],
      reason: disp.reason,
      recorded_by: disp.recorded_by,
      recorded_at: disp.recorded_at,
      ...(crops.length > 0 ? { crops } : {}),
    };
    dispositions.push(dispSummary);
    promptSummaries.push({
      ...prompt,
      detected_at: detectedAt,
      due_at: dueAt,
      status: 'disposed',
      ...dispSummary,
    });
    if (disp.disposition === 'true_defect') {
      defects.push({
        type: programPromptDefectType(prompt),
        source: 'program_disposition',
        prompt_id: prompt.prompt_id,
        frame: disp.evidence_frames[0],
        frames: [...disp.evidence_frames],
        note: disp.reason,
        recorded_by: disp.recorded_by,
      });
    } else if (disp.disposition === 'observation') {
      observations.push({
        source: 'program_prompt',
        disposition_id: disp.disposition_id,
        shot: shotId,
        attempt: Number(attempt),
        kind: key.kind || 'video',
        ...(key.endpoint ? { endpoint: key.endpoint } : {}),
        item: `program:${prompt.prompt_id}`,
        prompt_id: prompt.prompt_id,
        prompt_kind: prompt.kind,
        evidence_frames: [...disp.evidence_frames],
        reason: disp.reason,
        recorded_by: disp.recorded_by,
        recorded_at: disp.recorded_at,
        pack_id: key.pack_id,
        program_sha256: currentProgramSha,
        crops,
      });
    }
  }

  const resolved = pending.length === 0;
  return {
    defects,
    dispositions,
    observations,
    pending,
    summary: {
      pack_id: key.pack_id,
      program_sha256: currentProgramSha,
      detected_at: detectedAt,
      due_at: dueAt,
      deadline_hours: PROGRAM_PROMPT_DEADLINE_HOURS,
      resolved,
      prompts: promptSummaries,
    },
  };
}

function resolveProgramPromptEvidenceCrops(filmDir, { disposition, explicitCrops = [], evidenceFrames = [], key }) {
  const manual = Array.isArray(explicitCrops) ? explicitCrops.filter((v) => typeof v === 'string' && v.trim()) : [];
  if (manual.length > 0) {
    return normalizeObservedCrops(filmDir, manual);
  }
  if (disposition !== 'observation') {
    return [];
  }
  const candidates = [];
  const packDirRel = key?.pack_dir;
  if (packDirRel && Array.isArray(key?.items)) {
    const frameSet = new Set(evidenceFrames);
    const matchingItems = key.items.filter((it) => it && it.source === 'input' && (
      (Number.isInteger(it.frame) && frameSet.has(it.frame)) ||
      (key.kind === 'keyframe' && Number.isInteger(it.input_index) && frameSet.has(it.input_index))
    ));
    for (const it of matchingItems) {
      const zoomFiles = (it.files || []).filter((f) => !/-0\.png$/.test(f));
      if (zoomFiles.length > 0) {
        for (const f of zoomFiles) candidates.push(`${packDirRel}/${f}`);
      } else if (Array.isArray(it.files) && it.files.length > 0) {
        for (const f of it.files) candidates.push(`${packDirRel}/${f}`);
      } else if (typeof it.page === 'string' && it.page.trim()) {
        candidates.push(`${packDirRel}/${it.page.trim()}`);
      }
    }
    if (candidates.length === 0) {
      candidates.push(...cropsFor(key, packDirRel));
    }
    if (candidates.length === 0) {
      for (const it of key.items) {
        if (!it || it.source !== 'input') continue;
        if (Array.isArray(it.files) && it.files.length > 0) {
          for (const f of it.files) candidates.push(`${packDirRel}/${f}`);
        } else if (typeof it.page === 'string' && it.page.trim()) {
          candidates.push(`${packDirRel}/${it.page.trim()}`);
        }
      }
    }
  }
  const existing = candidates.filter((rel) => {
    try {
      resolvePlainFilmFile(filmDir, rel, '观察项证据图');
      return true;
    } catch {
      return false;
    }
  });
  if (existing.length === 0) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'OBSERVATION_IMAGE_REQUIRED',
      '程序提示登记为观察项时必须至少附一张片内证据帧或放大裁图（--crop）',
    );
  }
  return normalizeObservedCrops(filmDir, existing);
}

function sameCrops(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  return a.every((c, idx) => c.path === b[idx]?.path && String(c.sha256 || '').toLowerCase() === String(b[idx]?.sha256 || '').toLowerCase());
}

export function recordProgramPromptDisposition({
  filmDir,
  shotId,
  attempt,
  promptId,
  disposition,
  frames,
  session,
  reason,
  crops = [],
  at,
  libDir,
  env = process.env,
  configPath,
} = {}) {
  const dir = resolve(filmDir);
  const att = Number(attempt);
  if (!Number.isInteger(att) || att < 1) {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_ATTEMPT', `attempt 必须是正整数：${attempt}`);
  }
  const reasonText = typeof reason === 'string' ? reason.trim() : '';
  if (!reasonText) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'REASON_REQUIRED', '登记程序提示处置必须写明依据说明（--reason）');
  }
  const normDisposition = normalizeProgramDisposition(disposition);
  const film = readFilm(dir);
  const shot = findShot(readShots(dir), shotId);
  const caller = env.CINDY_SESSION_ID || env.XDT_SESSION_ID || env.VIDEO_STUDIO_SESSION_ID;
  const actorCheck = verifyDirectorSession(dir, film, caller);
  const dirCheck = actorCheck.ok ? verifyDirectorSession(dir, film, session) : actorCheck;
  if (!dirCheck.ok) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      dirCheck.code === 'DIRECTOR_SESSION_MISSING' ? 'DIRECTOR_SESSION_MISSING' : 'DISPOSITION_DIRECTOR_ONLY',
      dirCheck.message.replace(/观察项/g, '程序提示处置'),
    );
  }

  const lib = resolveVideoLibraryDir({ libDir, env, configPath });
  const k = readQcKey(lib, dir, shotId, att);
  const program = k.kind === 'transition' ? null : readProgramReport(dir, shotId, att);
  const elig = evaluateProgramPromptEligibility({ program, key: k, shot });
  if (!elig.eligible) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, elig.code, elig.reason);
  }
  const currentProgramSha = elig.program_sha256;
  const prompts = extractProgramPrompts(program.data, k);

  let targetPrompt;
  const reqPromptId = typeof promptId === 'string' ? promptId.trim() : '';
  if (reqPromptId) {
    targetPrompt = prompts.find((p) => p.prompt_id === reqPromptId);
    if (!targetPrompt) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'PROGRAM_PROMPT_NOT_FOUND',
        `找不到程序提示「${reqPromptId}」（当前可处置提示：${prompts.map((p) => p.prompt_id).join('、')}）`,
      );
    }
  } else if (prompts.length === 1) {
    targetPrompt = prompts[0];
  } else {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'PROGRAM_PROMPT_REQUIRED',
      `本镜有 ${prompts.length} 条待处置程序提示，请用 --prompt 指定其中一条（${prompts.map((p) => p.prompt_id).join('、')}）`,
    );
  }

  const evidenceFrames = parseEvidenceFrames(frames, { kind: k.kind, programData: program.data, key: k });
  const resolvedCrops = resolveProgramPromptEvidenceCrops(dir, {
    disposition: normDisposition,
    explicitCrops: crops,
    evidenceFrames,
    key: k,
  });

  const recordedAt = normalizeOptionalIso(at, 'at') || new Date().toISOString();
  const ledgerPath = programDispositionsLedgerPath(dir);
  assertSafeProgramDispositionsLedger(dir, ledgerPath);
  const existingRows = readProgramPromptDispositions(dir, { requireTrailingNewline: true });
  const prevByPrompt = foldValidProgramPromptDispositions(dir, film, {
    shotId,
    attempt: att,
    packId: k.pack_id,
    programSha: currentProgramSha,
    kind: k.kind,
    programData: program.data,
    key: k,
  });
  const prev = prevByPrompt.get(targetPrompt.prompt_id);
  let entry;
  let alreadyRecorded = false;
  if (
    prev &&
    prev.disposition === normDisposition &&
    prev.reason === reasonText &&
    prev.recorded_by === dirCheck.canonicalSession &&
    Array.isArray(prev.evidence_frames) &&
    prev.evidence_frames.length === evidenceFrames.length &&
    prev.evidence_frames.every((f, idx) => f === evidenceFrames[idx]) &&
    sameCrops(prev.crops || [], resolvedCrops)
  ) {
    entry = prev;
    alreadyRecorded = true;
  } else {
    const digestInput = `${k.pack_id}|${currentProgramSha}|${targetPrompt.prompt_id}|${normDisposition}|${evidenceFrames.join(',')}|${recordedAt}|${existingRows.length}`;
    entry = {
      schema: PROGRAM_DISPOSITION_SCHEMA,
      type: 'program_prompt_disposition',
      disposition_id: `ppd-${shotId}-v${att}-${sha256Text(digestInput).slice(0, 12)}`,
      shot: shotId,
      attempt: att,
      kind: k.kind || 'video',
      ...(k.endpoint ? { endpoint: k.endpoint } : {}),
      pack_id: k.pack_id,
      program_path: `qc/${shotId}/v${att}/program.json`,
      program_sha256: currentProgramSha,
      prompt_id: targetPrompt.prompt_id,
      prompt_kind: targetPrompt.kind,
      disposition: normDisposition,
      disposition_label: PROGRAM_DISPOSITION_CHOICES[normDisposition],
      evidence_frames: evidenceFrames,
      reason: reasonText,
      crops: resolvedCrops,
      recorded_by: dirCheck.canonicalSession,
      recorded_at: recordedAt,
    };
    mkdirSync(dirname(ledgerPath), { recursive: true });
    appendFileSync(ledgerPath, `${JSON.stringify(entry)}\n`, 'utf8');
    prevByPrompt.set(targetPrompt.prompt_id, entry);
  }

  const remainingPrompts = prompts.filter((p) => !prevByPrompt.has(p.prompt_id)).map((p) => p.prompt_id);
  const allDisposed = remainingPrompts.length === 0;
  let nextStepClosed = false;
  if (allDisposed) {
    nextStepClosed = syncProgramPromptNextStep(dir, film, {
      shotId,
      attempt: att,
      packId: k.pack_id,
      dueAt: recordedAt,
      detectedAt: recordedAt,
      resolved: true,
      closedAt: recordedAt,
      receipts: prompts.map((p) => prevByPrompt.get(p.prompt_id)?.disposition_id).filter(Boolean),
    });
  }

  return {
    ok: true,
    already_recorded: alreadyRecorded,
    disposition: entry,
    ledger_path: PROGRAM_DISPOSITIONS_REL_PATH,
    total_prompts: prompts.length,
    disposed_prompts: prompts.length - remainingPrompts.length,
    remaining_prompts: remainingPrompts,
    all_disposed: allDisposed,
    next_step_closed: nextStepClosed,
  };
}

export function listPendingProgramPrompts(
  filmDir,
  { shotId, attempt, at, overdueOnly = false, libDir, env = process.env, configPath } = {},
) {
  const dir = resolve(filmDir);
  const film = readFilm(dir);
  const shotsList = readShots(dir);
  const shotById = new Map(shotsList.map((s) => [s.id, s]));
  const asOf = normalizeOptionalIso(at, 'at') || new Date().toISOString();
  const nowMs = Date.parse(asOf);
  const lib = resolveVideoLibraryDir({ libDir, env, configPath, optional: true });
  const qcRoot = join(dir, 'qc');
  if (!existsSync(qcRoot)) {
    return { ok: true, as_of: asOf, deadline_hours: PROGRAM_PROMPT_DEADLINE_HOURS, pending_count: 0, overdue_count: 0, items: [] };
  }

  const candidates = [];
  const shotEntries = shotId
    ? [shotId]
    : readdirSync(qcRoot, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();

  for (const sid of shotEntries) {
    const latestBySlot = new Map();
    for (const entry of programReports(qcRoot, sid, attempt)) latestBySlot.set(entry.slotKey, entry);
    for (const entry of latestBySlot.values()) {
      if (!isInterimReport(entry.rep)) {
        if (!['needs_human', 'fail'].includes(entry.rep.result)) continue;
        if (!Array.isArray(entry.rep.needs_human) || !entry.rep.needs_human.includes('program')) continue;
      }
      candidates.push(entry);
    }
  }

  const allPending = [];
  for (const { sid, att, rep } of candidates) {
    let key = null;
    if (lib) {
      try {
        key = readQcKey(lib, dir, sid, att);
      } catch {
        key = null;
      }
    }
    const effectiveKey = key || {
      pack_id: rep.pack_id,
      kind: rep.kind || 'video',
      endpoint: rep.endpoint || null,
      program_sha256: rep.program_prompts?.program_sha256 ?? null,
      program_questions: [],
      question_ids: [],
      items: [],
    };
    const program = effectiveKey.kind === 'transition' ? null : readProgramReport(dir, sid, att);
    const shot = shotById.get(sid) || null;
    const elig = evaluateProgramPromptEligibility({ program, key: effectiveKey, shot });
    if (!elig.eligible) continue;

    const prompts = extractProgramPrompts(program.data, effectiveKey);
    const disposedById = foldValidProgramPromptDispositions(dir, film, {
      shotId: sid,
      attempt: att,
      packId: effectiveKey.pack_id,
      programSha: elig.program_sha256,
      kind: effectiveKey.kind,
      programData: program.data,
      key: effectiveKey,
    });

    const detectedRaw = rep.program_prompts?.detected_at || rep.recorded_at || asOf;
    const detectedMs = Number.isFinite(Date.parse(detectedRaw)) ? Date.parse(detectedRaw) : nowMs;
    const detectedAt = new Date(detectedMs).toISOString();
    const dueRaw = rep.program_prompts?.due_at;
    const dueMs = (typeof dueRaw === 'string' && Number.isFinite(Date.parse(dueRaw)))
      ? Date.parse(dueRaw)
      : detectedMs + PROGRAM_PROMPT_DEADLINE_MS;
    const dueAt = new Date(dueMs).toISOString();
    const overdue = nowMs >= dueMs;
    const ageHours = Number(((nowMs - detectedMs) / 3600000).toFixed(2));
    const overdueHours = overdue ? Number(((nowMs - dueMs) / 3600000).toFixed(2)) : 0;

    for (const p of prompts) {
      if (disposedById.has(p.prompt_id)) continue;
      allPending.push({
        shot: sid,
        attempt: att,
        kind: effectiveKey.kind || 'video',
        ...(effectiveKey.endpoint ? { endpoint: effectiveKey.endpoint } : {}),
        pack_id: effectiveKey.pack_id,
        program_sha256: elig.program_sha256,
        prompt_id: p.prompt_id,
        prompt_kind: p.kind,
        frames: p.frames,
        summary: p.summary,
        detected_at: detectedAt,
        due_at: dueAt,
        overdue,
        age_hours: ageHours,
        overdue_hours: overdueHours,
        report_path: `qc/${sid}/v${att}/report.json`,
      });
    }
  }

  allPending.sort((a, b) => {
    if (a.shot !== b.shot) return a.shot.localeCompare(b.shot, undefined, { numeric: true });
    if (a.attempt !== b.attempt) return a.attempt - b.attempt;
    return a.prompt_id.localeCompare(b.prompt_id, undefined, { numeric: true });
  });

  const overdueCount = allPending.filter((x) => x.overdue).length;
  const items = overdueOnly ? allPending.filter((x) => x.overdue) : allPending;
  return {
    ok: true,
    as_of: asOf,
    deadline_hours: PROGRAM_PROMPT_DEADLINE_HOURS,
    pending_count: allPending.length,
    overdue_count: overdueCount,
    items,
  };
}

export function collectFilmProgramPromptObservations(filmDir, { shots, checkSource } = {}) {
  const dir = resolve(filmDir);
  const rows = readProgramPromptDispositions(dir);
  if (rows.length === 0) return [];
  const film = readFilm(dir);
  const shotOrder = Array.isArray(shots) ? new Map(shots.map((s, idx) => [String(s), idx])) : null;

  // 同 (shot, attempt, pack_id, program_sha256, prompt_id) 取账本最新一行
  const latestByKey = new Map();
  for (const row of rows) {
    if (!row || row.type !== 'program_prompt_disposition') continue;
    if (shotOrder && !shotOrder.has(row.shot)) continue;
    if (!verifyDirectorSession(dir, film, row.recorded_by).ok) continue;
    const key = `${row.shot}|${Number(row.attempt)}|${row.pack_id || ''}|${String(row.program_sha256 || '').toLowerCase()}|${row.prompt_id || ''}`;
    latestByKey.set(key, row);
  }

  const bySlotPrompt = new Map();
  for (const row of latestByKey.values()) {
    if (row.disposition !== 'observation') continue;
    const att = Number(row.attempt);
    const kind = row.kind || 'video';
    const endpoint = row.endpoint || null;
    if (!Array.isArray(row.evidence_frames) || row.evidence_frames.length === 0 || !row.evidence_frames.every((n) => Number.isInteger(n) && n >= 0)) {
      continue;
    }
    const programRel = row.program_path || `qc/${row.shot}/v${att}/program.json`;
    let programFile;
    try {
      programFile = resolvePlainFilmFile(dir, programRel, '程序检查报告 program.json');
    } catch {
      continue;
    }
    if (sha256File(programFile.abs).toLowerCase() !== String(row.program_sha256 || '').toLowerCase()) {
      continue;
    }
    const reportRel = `qc/${row.shot}/v${att}/report.json`;
    let reportFile;
    try {
      reportFile = resolvePlainFilmFile(dir, reportRel, '验片报告 report.json');
    } catch {
      continue;
    }
    let report;
    try {
      report = readJsonFile(reportFile.abs, '验片报告 report.json');
    } catch {
      continue;
    }
    if (report.pack_id !== row.pack_id) continue;
    if (report.result !== 'pass' && report.result !== 'needs_human') continue;
    if (Array.isArray(report.needs_human) && report.needs_human.includes('program')) continue;
    if (latestReportAttemptForSlot(dir, row.shot, kind, endpoint, report.inputs) > att) continue;
    for (const input of report.inputs ?? []) checkSource?.(input.sha256);

    const slotKey = `${row.shot}|${kind}|${endpoint || ''}|${row.prompt_id}`;
    const prev = bySlotPrompt.get(slotKey);
    if (!prev || att > Number(prev.row.attempt)) {
      bySlotPrompt.set(slotKey, { row, reportRel, reportSha: sha256File(reportFile.abs).toLowerCase() });
    }
  }

  const active = [...bySlotPrompt.values()].map(({ row, reportRel, reportSha }) => ({
    source: 'program_prompt',
    disposition_id: row.disposition_id,
    observation_id: row.disposition_id,
    shot: row.shot,
    attempt: Number(row.attempt),
    kind: row.kind || 'video',
    ...(row.endpoint ? { endpoint: row.endpoint } : {}),
    item: `program:${row.prompt_id}`,
    prompt_id: row.prompt_id,
    prompt_kind: row.prompt_kind,
    evidence_frames: [...row.evidence_frames],
    reason: row.reason,
    recorded_by: row.recorded_by,
    recorded_at: row.recorded_at,
    pack_id: row.pack_id,
    program_path: row.program_path || `qc/${row.shot}/v${Number(row.attempt)}/program.json`,
    program_sha256: String(row.program_sha256 || '').toLowerCase(),
    report_path: reportRel,
    report_sha256: reportSha,
    crops: Array.isArray(row.crops)
      ? row.crops.map((c) => ({ path: c.path, sha256: String(c.sha256 || '').toLowerCase() }))
      : [],
  }));

  active.sort((a, b) => {
    if (shotOrder) {
      const ia = shotOrder.get(a.shot) ?? Number.MAX_SAFE_INTEGER;
      const ib = shotOrder.get(b.shot) ?? Number.MAX_SAFE_INTEGER;
      if (ia !== ib) return ia - ib;
    }
    if (a.shot !== b.shot) return a.shot.localeCompare(b.shot);
    if (a.attempt !== b.attempt) return a.attempt - b.attempt;
    return a.prompt_id.localeCompare(b.prompt_id);
  });

  return active;
}
