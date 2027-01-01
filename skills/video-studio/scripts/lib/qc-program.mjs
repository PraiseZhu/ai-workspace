import { rejectQuarantined } from './quarantine.mjs';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, statSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, extname, isAbsolute, sep, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rejectVoidedImage, VALID_LINEAGE_SOURCES, buildLineageIndex, readOrders } from './audit.mjs';
import { findLatestFrameReuse, verifyFrameReuseContract } from './frame-reuse.mjs';
import { resolveDeriveProvenance } from './orders.mjs';
import { buildShotContract } from './contract.mjs';
import { findShot, readFilm, readJsonFile, readShots, warmthUnitOf } from './film.mjs';
import {
  runFfmpegCommand,
  decodeFramesRgb,
  decodeImageGrayFloat,
  decodeImageRgb,
  detectAudioOnset,
} from './frames.mjs';
import { EXIT_CODES, VsError, resolveVideoLibraryDir } from './paths.mjs';

const LIB_DIR = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_THRESHOLDS_PATH = resolve(LIB_DIR, '..', '..', 'config', 'thresholds.default.json');

function roundTo(val, digits = 4) {
  if (!Number.isFinite(val)) return null;
  const factor = 10 ** digits;
  return Math.round(val * factor) / factor;
}

function deepMerge(base, override) {
  if (!override || typeof override !== 'object' || Array.isArray(override)) {
    return base;
  }
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const [k, v] of Object.entries(override)) {
    if (
      v &&
      typeof v === 'object' &&
      !Array.isArray(v) &&
      base &&
      typeof base[k] === 'object' &&
      !Array.isArray(base[k])
    ) {
      out[k] = deepMerge(base[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function loadThresholds({ thresholdsPath, libDir: requested, env = process.env, configPath } = {}) {
  const defaults = readJsonFile(DEFAULT_THRESHOLDS_PATH, '默认阈值 config/thresholds.default.json');

  if (thresholdsPath) {
    const abs = resolve(thresholdsPath);
    if (!existsSync(abs)) {
      throw new VsError(EXIT_CODES.ERROR, 'THRESHOLDS_NOT_FOUND', `找不到指定阈值文件：${abs}`, {
        path: abs,
      });
    }
    const custom = readJsonFile(abs, '阈值文件');
    const merged = deepMerge(defaults, custom);
    return {
      source: 'custom',
      path: abs,
      thresholds: merged,
      default_fallback: false,
    };
  }

  const libDir = resolveVideoLibraryDir({ libDir: requested, env, configPath, optional: true });

  if (!libDir) {
    return {
      source: 'default',
      path: DEFAULT_THRESHOLDS_PATH,
      thresholds: defaults,
      default_fallback: true,
    };
  }

  const libThresholdsPath = join(libDir, 'data', 'thresholds.json');
  if (!existsSync(libThresholdsPath)) {
    return {
      source: 'default',
      path: DEFAULT_THRESHOLDS_PATH,
      thresholds: defaults,
      default_fallback: true,
    };
  }

  const libThresholds = readJsonFile(libThresholdsPath, '资料库阈值 data/thresholds.json');
  const merged = deepMerge(defaults, libThresholds);
  return {
    source: 'library',
    path: libThresholdsPath,
    thresholds: merged,
    default_fallback: false,
  };
}

const NON_THRESHOLD_META_KEYS = new Set(['calibrated', 'calibration', 'status', 'notes']);

function parseFiniteNumber(raw) {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function parseGrainThreshold(raw) {
  const n = parseFiniteNumber(raw);
  return n !== null && n >= 0 ? n : null;
}

function hasInvalidNumericThreshold(section) {
  if (!section || typeof section !== 'object' || Array.isArray(section)) return false;
  for (const [k, v] of Object.entries(section)) {
    if (NON_THRESHOLD_META_KEYS.has(k)) continue;
    if (v === null || v === undefined || typeof v === 'object') continue;
    if (parseFiniteNumber(v) === null) return true;
  }
  return false;
}

export function isItemUncalibrated(thresholds, source, itemKey) {
  const section = itemKey === 'edge' ? (thresholds?.edge ?? thresholds?.event) : thresholds?.[itemKey];
  if (itemKey === 'grain' && parseGrainThreshold(section?.threshold) === null) {
    return true;
  }
  if (hasInvalidNumericThreshold(section)) {
    return true;
  }
  if (
    section &&
    (section.calibrated === false ||
      section.calibration === 'uncalibrated' ||
      section.status === 'uncalibrated')
  ) {
    return true;
  }
  if (section && section.calibrated === true) {
    return false;
  }
  return (
    source === 'default' ||
    thresholds?.calibrated === false ||
    thresholds?.calibration === 'uncalibrated'
  );
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function medianOf(values) {
  const len = values.length;
  if (len === 0) return 0;
  const sorted = Float64Array.from(values).sort();
  const mid = Math.floor(len / 2);
  if (len % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

function percentileOf(values, p) {
  const len = values.length;
  if (len === 0) return 0;
  const sorted = Float64Array.from(values).sort();
  const pos = (p / 100) * (len - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const frac = pos - lo;
  return sorted[lo] + frac * (sorted[hi] - sorted[lo]);
}

function boxMean2D(data, width, height, radius) {
  const win = 2 * radius + 1;
  const invWin = 1 / win;
  const tmp = new Float64Array(width * height);
  const out = new Float64Array(width * height);

  // Horizontal pass with edge-clamped padding
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    for (let x = 0; x < width; x += 1) {
      let sum = 0;
      for (let dx = -radius; dx <= radius; dx += 1) {
        let cx = x + dx;
        if (cx < 0) cx = 0;
        else if (cx >= width) cx = width - 1;
        sum += data[row + cx];
      }
      tmp[row + x] = sum * invWin;
    }
  }

  // Vertical pass with edge-clamped padding
  for (let y = 0; y < height; y += 1) {
    const outRow = y * width;
    for (let x = 0; x < width; x += 1) {
      let sum = 0;
      for (let dy = -radius; dy <= radius; dy += 1) {
        let cy = y + dy;
        if (cy < 0) cy = 0;
        else if (cy >= height) cy = height - 1;
        sum += tmp[cy * width + x];
      }
      out[outRow + x] = sum * invWin;
    }
  }

  return out;
}

export function computeGrainScoreFromGray(
  data,
  width,
  height,
  { flatRadius = 3, flatPercentile = 25 } = {},
) {
  if (!data || width < 3 || height < 3 || data.length !== width * height) {
    throw new VsError(
      EXIT_CODES.ERROR,
      'INVALID_GRAIN_INPUT',
      `颗粒计算输入尺寸无效（width=${width}, height=${height}, len=${data?.length ?? 0}）`,
    );
  }
  const n = width * height;
  const sq = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    sq[i] = data[i] * data[i];
  }

  const mean = boxMean2D(data, width, height, flatRadius);
  const meanSq = boxMean2D(sq, width, height, flatRadius);
  const sd = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    const variance = meanSq[i] - mean[i] * mean[i];
    sd[i] = variance > 0 ? Math.sqrt(variance) : 0;
  }

  const p25 = percentileOf(sd, flatPercentile);

  let sumStrict = 0;
  let countStrict = 0;
  let sumLeq = 0;
  let countLeq = 0;

  // 3x3 Immerkaer Laplacian kernel:
  // [[ 1, -2,  1],
  //  [-2,  4, -2],
  //  [ 1, -2,  1]]
  for (let y = 1; y < height - 1; y += 1) {
    const r0 = (y - 1) * width;
    const r1 = y * width;
    const r2 = (y + 1) * width;
    for (let x = 1; x < width - 1; x += 1) {
      const idx = r1 + x;
      const s = sd[idx];
      if (s <= p25) {
        const lap = Math.abs(
          data[r0 + x - 1] -
            2 * data[r0 + x] +
            data[r0 + x + 1] -
            2 * data[r1 + x - 1] +
            4 * data[idx] -
            2 * data[r1 + x + 1] +
            data[r2 + x - 1] -
            2 * data[r2 + x] +
            data[r2 + x + 1],
        );
        sumLeq += lap;
        countLeq += 1;
        if (s < p25) {
          sumStrict += lap;
          countStrict += 1;
        }
      }
    }
  }

  const useStrict = countStrict > 0;
  const flatPixels = useStrict ? countStrict : countLeq;
  const flatSum = useStrict ? sumStrict : sumLeq;
  const coeff = Math.sqrt(Math.PI / 2) / 6;
  const score = flatPixels > 0 ? coeff * (flatSum / flatPixels) : 0;

  return {
    score: roundTo(score, 6),
    width,
    height,
    flat_pixels: flatPixels,
    total_interior_pixels: (width - 2) * (height - 2),
    p25_std: roundTo(p25, 6),
    flat_mask_mode: useStrict ? 'lt_p25' : 'lte_p25',
  };
}

export function computeGrainScore(imagePath, opts = {}) {
  const targetWidth = opts.targetWidth ?? 2048;
  const flatRadius = opts.flatRadius ?? 3;
  const flatPercentile = opts.flatPercentile ?? 25;
  const decoded = decodeImageGrayFloat(imagePath, { targetWidth });
  const result = computeGrainScoreFromGray(decoded.data, decoded.width, decoded.height, {
    flatRadius,
    flatPercentile,
  });
  return {
    file: decoded.file,
    source_size: [decoded.source_width, decoded.source_height],
    ...result,
  };
}

export function computeRgbStatsFromBuffer(buffer, frameCount = 1) {
  const totalPixels = Math.floor(buffer.length / 3);
  if (totalPixels === 0) {
    return { avg_luma: 0, mean_r: 0, mean_g: 0, mean_b: 0, warmth_rb: 0 };
  }
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let sumLuma = 0;
  for (let i = 0; i < buffer.length; i += 3) {
    const r = buffer[i];
    const g = buffer[i + 1];
    const b = buffer[i + 2];
    sumR += r;
    sumG += g;
    sumB += b;
    sumLuma += r * 0.299 + g * 0.587 + b * 0.114;
  }
  const meanR = sumR / totalPixels;
  const meanG = sumG / totalPixels;
  const meanB = sumB / totalPixels;
  const avgLuma = sumLuma / totalPixels;
  const warmthRb = meanR / Math.max(meanB, 1e-6);
  return {
    frames_sampled: frameCount,
    avg_luma: roundTo(avgLuma, 3),
    mean_r: roundTo(meanR, 3),
    mean_g: roundTo(meanG, 3),
    mean_b: roundTo(meanB, 3),
    warmth_rb: roundTo(warmthRb, 4),
  };
}

function frameMeanAbsDiff(buf, frameBytes, aIdx, bIdx) {
  const offA = aIdx * frameBytes;
  const offB = bIdx * frameBytes;
  let sum = 0;
  for (let i = 0; i < frameBytes; i += 1) {
    const diff = buf[offA + i] - buf[offB + i];
    sum += diff < 0 ? -diff : diff;
  }
  return sum / frameBytes;
}

function normalizeExpectedEvents(rawEvents, fps) {
  if (!Array.isArray(rawEvents)) return [];
  const out = [];
  for (const item of rawEvents) {
    if (!item || typeof item !== 'object') continue;
    let startFrame = null;
    let endFrame = null;
    if (Number.isFinite(Number(item.start_frame)) && Number.isFinite(Number(item.end_frame))) {
      startFrame = Number(item.start_frame);
      endFrame = Number(item.end_frame);
    } else if (Array.isArray(item.frames) && item.frames.length === 2) {
      startFrame = Number(item.frames[0]);
      endFrame = Number(item.frames[1]);
    } else if (Number.isFinite(Number(item.start_sec)) && Number.isFinite(Number(item.end_sec))) {
      startFrame = Math.floor(Number(item.start_sec) * fps);
      endFrame = Math.ceil(Number(item.end_sec) * fps);
    }
    if (
      startFrame !== null &&
      endFrame !== null &&
      Number.isFinite(startFrame) &&
      Number.isFinite(endFrame) &&
      endFrame >= startFrame
    ) {
      out.push({
        start_frame: startFrame,
        end_frame: endFrame,
        label: item.label ? String(item.label) : null,
      });
    }
  }
  return out;
}

function matchExpectedEvent(startFrame, endFrame, expectedEvents) {
  for (const ev of expectedEvents) {
    if (startFrame >= ev.start_frame && endFrame <= ev.end_frame) {
      return ev;
    }
  }
  return null;
}

function medianUint8(arr, len) {
  // Insertion sort on small typed buffer (len <= 25) is allocation-free and fast in V8.
  for (let i = 1; i < len; i += 1) {
    const key = arr[i];
    let j = i - 1;
    while (j >= 0 && arr[j] > key) {
      arr[j + 1] = arr[j];
      j -= 1;
    }
    arr[j + 1] = key;
  }
  const mid = len >> 1;
  if ((len & 1) === 1) return arr[mid];
  return (arr[mid - 1] + arr[mid]) * 0.5;
}

export function analyzeDecodedFrames(
  decoded,
  {
    thresholds,
    knownCuts = [],
    expectedEvents = [],
  } = {},
) {
  const { buffer: buf, frameCount: n, pixelsPerFrame, frameBytes, fps } = decoded;
  const flashLuma = thresholds?.flash?.luma_diff ?? 20.0;
  const spikeRatio = thresholds?.spike?.ratio ?? 6.0;
  const spikeFloor = thresholds?.spike?.floor ?? 1.0;
  const spikeWin = thresholds?.spike?.win ?? thresholds?.cut?.win ?? 24;
  const jumpRatio = thresholds?.jump?.ratio ?? spikeRatio;
  const jumpFloor = thresholds?.jump?.floor ?? spikeFloor;
  const jumpWin = thresholds?.jump?.win ?? spikeWin;
  const jumpBack = thresholds?.jump?.back_ratio ?? 0.35;
  const jumpMinK = thresholds?.jump?.back_min_k ?? 2;
  const jumpMaxK = thresholds?.jump?.back_max_k ?? 12;
  const cutRatio = thresholds?.cut?.ratio ?? 6.0;
  const cutFloor = thresholds?.cut?.floor ?? 18.0;
  const cutWin = thresholds?.cut?.win ?? 24;
  const dupThr = thresholds?.hold?.dup_diff ?? 0.05;
  const holdRatio = thresholds?.hold?.hold_ratio ?? 0.35;
  const evWin = thresholds?.event?.win ?? 12;
  const evPix = thresholds?.event?.pix_diff ?? 40.0;
  const evFrac = thresholds?.event?.frac_floor ?? 0.004;
  const evRel = thresholds?.event?.rel_ratio ?? 2.5;
  const evMaxLenSec = thresholds?.event?.max_len_sec ?? 0.5;
  const evMaxLen = Math.max(1, Math.round(fps * evMaxLenSec));
  const edgeFrames = thresholds?.event?.edge_frames ?? 6;
  const blackLumaMax = thresholds?.spec?.black_luma_max ?? 12.0;

  const luma = new Float64Array(n);
  for (let t = 0; t < n; t += 1) {
    const base = t * frameBytes;
    let sum = 0;
    for (let i = 0; i < frameBytes; i += 3) {
      sum += buf[base + i] * 0.299 + buf[base + i + 1] * 0.587 + buf[base + i + 2] * 0.114;
    }
    luma[t] = sum / pixelsPerFrame;
  }

  const d1 = new Float64Array(n);
  const dup = new Uint8Array(n);
  let dupCount = 0;
  for (let t = 1; t < n; t += 1) {
    const diff = frameMeanAbsDiff(buf, frameBytes, t, t - 1);
    d1[t] = diff;
    if (diff < dupThr) {
      dup[t] = 1;
      dupCount += 1;
    }
  }

  // 1. Flash detection (white flash / black flash)
  const flashFindings = [];
  const flashSkip = new Set();
  for (let t = 1; t < n - 1; t += 1) {
    const a = luma[t] - luma[t - 1];
    const b = luma[t] - luma[t + 1];
    if (Math.abs(a) > flashLuma && Math.abs(b) > flashLuma && Math.sign(a) === Math.sign(b)) {
      flashFindings.push({
        type: 'flash',
        subtype: a > 0 ? 'white' : 'black',
        frame: t,
        luma_jump: roundTo(a, 2),
        luma: roundTo(luma[t], 2),
      });
      flashSkip.add(t);
      flashSkip.add(t + 1);
    }
  }

  // 2. Hold / Jump / Cut / Spike detection
  const jumpFindings = [];
  const cutFindings = [];
  const editCutFindings = [];
  const spikeFindings = [];
  const heldFrames = [];
  let prevSingleFrameAnomaly = -10;

  const sortedKnownCuts = [...new Set(knownCuts.map((c) => Number(c)).filter(Number.isFinite))].sort(
    (a, b) => a - b,
  );

  const windowStats = (t, winRadius) => {
    const lo = Math.max(1, t - winRadius);
    const hi = Math.min(n, t + winRadius + 1);
    const winLen = hi - lo;
    const win = new Float64Array(winLen);
    for (let i = 0; i < winLen; i += 1) {
      win[i] = d1[lo + i];
    }
    const sortedWin = Float64Array.from(win).sort();
    const topHalf = sortedWin.subarray(Math.floor(winLen / 2));
    const topMed = topHalf.length > 0 ? medianOf(topHalf) : 0;
    const holdThreshold = holdRatio * topMed;
    const moving = [];
    for (let i = 0; i < winLen; i += 1) {
      if (!(win[i] < holdThreshold)) {
        moving.push(win[i]);
      }
    }
    return {
      holdThreshold,
      med: moving.length > 0 ? medianOf(moving) : 0,
    };
  };

  for (let t = 1; t < n; t += 1) {
    const spikeStats = windowStats(t, spikeWin);
    const jumpStats = jumpWin === spikeWin ? spikeStats : windowStats(t, jumpWin);
    const cutStats = cutWin === spikeWin ? spikeStats : cutWin === jumpWin ? jumpStats : windowStats(t, cutWin);

    const isHeld = d1[t] < spikeStats.holdThreshold;
    if (isHeld) {
      heldFrames.push(t);
    }

    if (flashSkip.has(t) || dup[t] || isHeld) {
      continue;
    }

    const spikeMed = spikeStats.med;
    const jumpMed = jumpStats.med;
    const cutMed = cutStats.med;
    const spikeThr = Math.max(spikeFloor, spikeRatio * spikeMed);
    const jumpThr = Math.max(jumpFloor, jumpRatio * jumpMed);
    const cutThr = Math.max(cutFloor, cutRatio * cutMed);

    // Recovery guard: if t-1 was a single-frame spike/jump and frame t smoothly resumes from t-2,
    // do not double-flag frame t as a second defect.
    if (t >= 2 && prevSingleFrameAnomaly === t - 1) {
      const resumeDiff = frameMeanAbsDiff(buf, frameBytes, t, t - 2);
      if (resumeDiff <= Math.min(spikeThr, jumpThr)) {
        continue;
      }
    }

    const nearKnownCut = sortedKnownCuts.some((c) => Math.abs(t - c) <= 1);

    if (d1[t] > jumpThr && t >= jumpMinK && !nearKnownCut) {
      const maxK = Math.min(jumpMaxK, t);
      let minBack = Infinity;
      let bestK = -1;
      for (let k = jumpMinK; k <= maxK; k += 1) {
        const backDiff = frameMeanAbsDiff(buf, frameBytes, t, t - k);
        if (backDiff < minBack) {
          minBack = backDiff;
          bestK = k;
        }
      }
      if (bestK !== -1 && minBack < jumpBack * d1[t]) {
        jumpFindings.push({
          type: 'jump',
          frame: t,
          back_k: bestK,
          d1: roundTo(d1[t], 3),
          back_min: roundTo(minBack, 3),
          med: roundTo(jumpMed, 3),
        });
        prevSingleFrameAnomaly = t;
        continue;
      }
    }

    if (d1[t] > cutThr) {
      if (nearKnownCut) {
        editCutFindings.push({
          type: 'edit_cut',
          frame: t,
          d1: roundTo(d1[t], 3),
          med: roundTo(cutMed, 3),
        });
        continue;
      }
      // Distinguish a genuine multi-frame cut from a 1-frame glitch whose amplitude exceeds cutThr.
      if (t + 1 < n && frameMeanAbsDiff(buf, frameBytes, t + 1, t - 1) <= spikeThr) {
        spikeFindings.push({
          type: 'spike',
          frame: t,
          d1: roundTo(d1[t], 3),
          med: roundTo(spikeMed, 3),
          ratio: roundTo(d1[t] / Math.max(spikeMed, 1e-6), 1),
        });
        prevSingleFrameAnomaly = t;
        continue;
      }
      cutFindings.push({
        type: 'cut',
        frame: t,
        d1: roundTo(d1[t], 3),
        med: roundTo(cutMed, 3),
        ratio: roundTo(d1[t] / Math.max(cutMed, 1e-6), 1),
      });
    } else if (d1[t] > spikeThr && !nearKnownCut) {
      spikeFindings.push({
        type: 'spike',
        frame: t,
        d1: roundTo(d1[t], 3),
        med: roundTo(spikeMed, 3),
        ratio: roundTo(d1[t] / Math.max(spikeMed, 1e-6), 1),
      });
      prevSingleFrameAnomaly = t;
    }
  }

  // 3. Short-duration event / edge / expected_events detection
  const allCutFrames = [
    ...new Set([
      ...cutFindings.map((x) => x.frame),
      ...editCutFindings.map((x) => x.frame),
      ...sortedKnownCuts,
    ]),
  ].sort((a, b) => a - b);

  const frac = new Float64Array(n);
  const scratch = new Uint8Array(2 * evWin + 1);

  for (let t = 0; t < n; t += 1) {
    let lo = Math.max(0, t - evWin);
    let hi = Math.min(n, t + evWin + 1);
    for (let ci = 0; ci < allCutFrames.length; ci += 1) {
      const c = allCutFrames[ci];
      if (c > lo && c <= hi) {
        if (c <= t) {
          lo = c;
        } else {
          hi = c;
          break;
        }
      }
    }
    const winLen = hi - lo;
    const baseT = t * frameBytes;
    let deviatedPixels = 0;

    for (let p = 0; p < pixelsPerFrame; p += 1) {
      const chBase = p * 3;
      let isDeviated = false;
      for (let c = 0; c < 3; c += 1) {
        const offset = chBase + c;
        for (let k = 0; k < winLen; k += 1) {
          scratch[k] = buf[(lo + k) * frameBytes + offset];
        }
        const medVal = medianUint8(scratch, winLen);
        const diff = buf[baseT + offset] - medVal;
        if (diff > evPix || diff < -evPix) {
          isDeviated = true;
          break;
        }
      }
      if (isDeviated) deviatedPixels += 1;
    }

    frac[t] = deviatedPixels / pixelsPerFrame;
  }

  const base = new Float64Array(n);
  const baseRadius = 2 * evWin;
  for (let t = 0; t < n; t += 1) {
    const lo = Math.max(0, t - baseRadius);
    const hi = Math.min(n, t + baseRadius + 1);
    base[t] = medianOf(frac.subarray(lo, hi));
  }

  const hot = new Uint8Array(n);
  for (let t = 0; t < n; t += 1) {
    if (frac[t] > evFrac && frac[t] > evRel * base[t]) {
      hot[t] = 1;
    }
  }

  const normalizedExpected = normalizeExpectedEvents(expectedEvents, fps);
  const eventFindings = [];
  const edgeFindings = [];
  const expectedEventFindings = [];

  let t = 0;
  while (t < n) {
    if (hot[t]) {
      const s = t;
      while (t < n && hot[t]) {
        t += 1;
      }
      const runLen = t - s;
      const e = t - 1;
      let overlapsFlash = false;
      for (const ff of flashSkip) {
        if (ff >= s - 1 && ff <= t) {
          overlapsFlash = true;
          break;
        }
      }
      if (runLen <= evMaxLen && !overlapsFlash) {
        let peakFrac = 0;
        for (let k = s; k < t; k += 1) {
          if (frac[k] > peakFrac) peakFrac = frac[k];
        }
        const isEdge =
          s < edgeFrames ||
          t > n - edgeFrames ||
          allCutFrames.some((c) => c >= s - 2 && c <= t + 1);

        if (isEdge) {
          edgeFindings.push({
            type: 'edge',
            frames: [s, e],
            peak_frac: roundTo(peakFrac, 4),
          });
        } else {
          const matched = matchExpectedEvent(s, e, normalizedExpected);
          if (matched) {
            expectedEventFindings.push({
              type: 'expected',
              frames: [s, e],
              peak_frac: roundTo(peakFrac, 4),
              label: matched.label,
              expected_range: [matched.start_frame, matched.end_frame],
            });
          } else {
            eventFindings.push({
              type: 'event',
              frames: [s, e],
              peak_frac: roundTo(peakFrac, 4),
            });
          }
        }
      }
    }
    t += 1;
  }

  // If a spike or jump sits directly on the entry/exit/interior of a matched expected event,
  // reclassify it out of defects so expected events don't create false-positive suspicious frames.
  const isExplainedByExpected = (frame) =>
    expectedEventFindings.some(
      (ev) => frame >= ev.expected_range[0] && frame <= ev.expected_range[1] + 1,
    );
  const filteredSpikes = spikeFindings.filter((sp) => !isExplainedByExpected(sp.frame));
  const filteredJumps = jumpFindings.filter((jp) => !isExplainedByExpected(jp.frame));

  // Basic black-frame & freeze summary
  let blackFrameCount = 0;
  for (let i = 0; i < n; i += 1) {
    if (luma[i] <= blackLumaMax) blackFrameCount += 1;
  }

  return {
    flashFindings,
    jumpFindings: filteredJumps,
    cutFindings,
    editCutFindings,
    spikeFindings: filteredSpikes,
    eventFindings,
    edgeFindings,
    expectedEventFindings,
    holdSummary: {
      dup_count: dupCount,
      held_count: heldFrames.length,
      held_ratio: n > 1 ? roundTo(heldFrames.length / (n - 1), 4) : 0,
      is_on_twos: n >= 10 && heldFrames.length / Math.max(1, n - 1) >= 0.3,
    },
    frameSummary: {
      decoded_frames: n,
      black_frames: blackFrameCount,
      black_ratio: n > 0 ? roundTo(blackFrameCount / n, 4) : 0,
      dup_ratio: n > 1 ? roundTo(dupCount / (n - 1), 4) : 0,
    },
  };
}

function resolveCanonicalPath(p) {
  const abs = resolve(p);
  if (existsSync(abs)) {
    try {
      return realpathSync(abs);
    } catch {
      return abs;
    }
  }
  const trailing = [];
  let cur = abs;
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) return abs;
    trailing.unshift(basename(cur));
    cur = parent;
  }
  try {
    return join(realpathSync(cur), ...trailing);
  } catch {
    return abs;
  }
}

function isMasterOrDeliveryRelPath(rel) {
  const normalized = String(rel || '').replace(/\\/g, '/').toLowerCase();
  return (
    normalized === 'edit' ||
    normalized.startsWith('edit/') ||
    normalized === 'delivery' ||
    normalized.startsWith('delivery/')
  );
}

function assertRawClipAllowed(filePath, { filmDir, role } = {}) {
  const normalizedRole = String(role || '').trim().toLowerCase();
  if (normalizedRole === 'master' || normalizedRole === 'delivery' || normalizedRole === 'screenrec') {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'RAW_CLIP_ONLY',
      `逐帧程序检查只查原始生成片段，不跑母版或录屏（role=${normalizedRole}）`,
      { file: filePath, role: normalizedRole },
    );
  }
  if (filmDir) {
    const lexicalRel = relative(resolve(filmDir), resolve(filePath)).replace(/\\/g, '/');
    const canonicalRel = relative(
      resolveCanonicalPath(filmDir),
      resolveCanonicalPath(filePath),
    ).replace(/\\/g, '/');
    for (const rel of [lexicalRel, canonicalRel]) {
      if (isMasterOrDeliveryRelPath(rel)) {
        throw new VsError(
          EXIT_CODES.RULE_REJECTED,
          'RAW_CLIP_ONLY',
          `逐帧程序检查只查原始片段，不允许对母版或交付目录文件执行：${rel}`,
          { file: rel },
        );
      }
    }
  }
}

function nextQcAttempt(filmDir, shotId) {
  const shotQcDir = join(resolve(filmDir), 'qc', shotId);
  if (!existsSync(shotQcDir)) return 1;
  const nums = readdirSync(shotQcDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && /^v\d+$/.test(d.name))
    .map((d) => Number(d.name.slice(1)))
    .filter((n) => Number.isInteger(n) && n > 0);
  return nums.length > 0 ? Math.max(...nums) + 1 : 1;
}

// 冷暖只在同一单位下比：算出来的 warmth_rb 是比值 mean(R) / mean(B)；目标值不是比值（例如拆解清单的 R − B 差值）时
// 不算 warmth_rb_diff、不出看图确认题，记「单位不符、未比较」。
export function evaluateRefStats(rgbStats, targetLuma, targetWarmthRb, refThresholds, { targetWarmthUnit = null } = {}) {
  const lumaRelTol = refThresholds?.luma_rel_tolerance ?? 0.15;
  const warmthAbsTol = refThresholds?.warmth_rb_abs_tolerance ?? 0.1;
  const visionQuestions = [];

  let lumaRelDiff = null;
  let lumaExceeded = false;
  if (Number.isFinite(targetLuma)) {
    lumaRelDiff = (rgbStats.avg_luma - targetLuma) / Math.max(Math.abs(targetLuma), 1e-6);
    lumaExceeded = Math.abs(lumaRelDiff) > lumaRelTol;
  }

  let warmthDiff = null;
  let warmthExceeded = false;
  let warmthCompare = null;
  if (Number.isFinite(targetWarmthRb)) {
    const unit = warmthUnitOf(targetWarmthRb, targetWarmthUnit);
    if (unit === 'ratio') {
      warmthDiff = rgbStats.warmth_rb - targetWarmthRb;
      warmthExceeded = Math.abs(warmthDiff) > warmthAbsTol;
      warmthCompare = { compared: true, unit: 'ratio' };
    } else {
      warmthCompare = {
        compared: false,
        reason: 'UNIT_MISMATCH',
        note: `单位不符、未比较：目标值 ${targetWarmthRb} 是 ${unit === 'diff' ? 'R − B 差值' : `认不出的单位（${targetWarmthUnit}）`}口径，算出值是 mean(R) / mean(B) 比值`,
        target_unit: unit,
        measured_unit: 'ratio',
      };
    }
  }

  const flagged = lumaExceeded || warmthExceeded;
  if (flagged) {
    visionQuestions.push({
      id: 'ref_stats',
      question: '这张和参考帧的亮度冷暖差得明显吗？',
      detail: {
        avg_luma: rgbStats.avg_luma,
        target_luma: targetLuma ?? null,
        luma_rel_diff: lumaRelDiff !== null ? roundTo(lumaRelDiff, 4) : null,
        warmth_rb: rgbStats.warmth_rb,
        target_warmth_rb: targetWarmthRb ?? null,
        warmth_rb_diff: warmthDiff !== null ? roundTo(warmthDiff, 4) : null,
      },
    });
  }

  return {
    pass: true, // Step 4: 超出初始容差不直接判不过，交看图验片加一道题
    flagged,
    needs_vision_confirm: flagged,
    avg_luma: rgbStats.avg_luma,
    warmth_rb: rgbStats.warmth_rb,
    target_luma: targetLuma ?? null,
    target_warmth_rb: targetWarmthRb ?? null,
    luma_rel_diff: lumaRelDiff !== null ? roundTo(lumaRelDiff, 4) : null,
    warmth_rb_diff: warmthDiff !== null ? roundTo(warmthDiff, 4) : null,
    luma_exceeded: lumaExceeded,
    warmth_exceeded: warmthExceeded,
    ...(warmthCompare ? { warmth_compare: warmthCompare } : {}),
    threshold: {
      luma_rel_tolerance: lumaRelTol,
      warmth_rb_abs_tolerance: warmthAbsTol,
    },
    vision_questions: visionQuestions,
  };
}

export function checkEndpointOption(endpoint, kind) {
  if (endpoint !== undefined && (kind !== 'keyframe' || !['first', 'last'].includes(endpoint))) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_ENDPOINT', '只有静帧可用 --endpoint first|last');
  }
}

export function hasLastReference(shot) {
  return shot?.frames === 'first_last' && Boolean(shot.targets?.last_image?.trim());
}

// 只对复用图核验本次登记与同一次尝试的程序报告，普通旧首图沿用原有规则。
function verifyReuseEvidence(reuse, { dir, shot, program, qc }, ordering) {
  const { shot: shotId, endpoint, sha256 } = reuse;
  const current = shot ?? findShot(readShots(dir), shotId);
  const ref = frameReference(dir, current, endpoint);
  const contract = buildShotContract(dir, shotId);
  verifyFrameReuseContract(reuse, { filmDir: dir, shotId, contract, endpoint, ref });
  const reject = () => {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'ENDPOINT_MISMATCH', '复用图须按本次登记的端点和契约独立重验');
  };
  if (ordering) {
    const report = qc?.data;
    if (report?.endpoint !== endpoint || report.reference?.endpoint !== endpoint ||
        report.reference.source_sha256 !== ref.sha256 || report.reference.source !== ref.source ||
        report.shot !== shotId || report.attempt !== qc.attempt ||
        report.contract_sha256 !== contract.contract_sha256 || report.program?.file !== 'program.json') reject();
    const path = join(dirname(qc.path), 'program.json');
    if (!existsSync(path)) reject();
    program = readJsonFile(path, '复用图程序报告');
    if (program?.attempt !== qc.attempt) reject();
  }
  const binding = program?.frame_reuse;
  if (program?.kind !== 'keyframe' || program.shot !== shotId || program.endpoint !== endpoint ||
      program.input?.sha256 !== sha256 || program.contract_sha256 !== contract.contract_sha256 ||
      program.reference?.endpoint !== endpoint || program.reference.sha256 !== ref.sha256 ||
      program.reference.source !== ref.source || !binding ||
      ['shot', 'sha256', 'endpoint', 'contract_sha256', 'shot_fingerprint', 'registered_at']
        .some(key => binding[key] !== reuse[key])) reject();
}

// 同一指纹的收取、导入记录都要核对。后来的改名不能抹掉原槽位。
export function resolveFrameEndpoint({ orders, shotId, inputs, endpoint, dual, ordering = false, onReuse = null, reuseCheck = null }) {
  const byId = new Map(orders.filter(r => r?.type === 'order').map(r => [r.order_id, r]));
  const signals = new Set();
  const mismatch = () => {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'ENDPOINT_MISMATCH', '静帧端点、镜号或下单槽位不一致');
  };
  function signal(value) {
    if (value === 'first' || value === 'last') signals.add(value);
  }
  function filename(path) {
    if (path) signal(basename(path, extname(path)));
  }
  signal(endpoint);
  for (const input of inputs) {
    const sha = typeof input.sha256 === 'string' ? input.sha256.trim().toLowerCase() : '';
    rejectVoidedImage(orders, sha);
    const reuse = sha ? findLatestFrameReuse(orders, shotId, sha) : null;
    // 登记已指定当前用途，省略端点也不能退回旧文件名或历史槽位。
    if (reuse && reuse.endpoint !== endpoint) mismatch();
    if (!reuse) filename(input.file);
    let hasSameShotLineage = false;
    for (const row of orders) {
      if (!VALID_LINEAGE_SOURCES.includes(row?.source)) continue;
      for (const file of row.files ?? [row]) {
        if (!sha || file?.sha256?.toLowerCase() !== sha) continue;
        const order = row.order_id && byId.get(row.order_id);
        let rowHasSameShot = false;
        for (const entry of [order, row, file]) {
          // 旧首端下单允许多镜共用已分别验过的同一素材，仍核对所有槽位；复用登记严禁跨镜头。
          if (entry?.shot && entry.shot !== shotId && (reuse || !ordering || endpoint === 'last')) mismatch();
          if (entry?.shot === shotId) rowHasSameShot = true;
          if (!reuse) signal(entry?.slot);
        }
        if (rowHasSameShot) hasSameShotLineage = true;
        if (!reuse) filename(file.path);
      }
    }
    if (reuse) {
      if (!hasSameShotLineage) mismatch();
      if (reuseCheck) verifyReuseEvidence(reuse, reuseCheck, ordering);
      signal(reuse.endpoint);
      onReuse?.(reuse, input);
    }
  }
  if (!ordering && !dual && signals.has('last')) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'NO_LAST_REFERENCE', '镜头未配置尾帧参考');
  }
  if (signals.size > 1) mismatch();
  if (!signals.size && dual) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'ENDPOINT_UNKNOWN', '双端静帧来源不明，请指定 --endpoint');
  }
  return signals.has('last') ? 'last' : 'first';
}

export function frameReference(dir, shot, endpoint, { optional = false } = {}) {
  const source = shot?.targets?.[endpoint === 'last' ? 'last_image' : 'hero_image'];
  const reject = () => {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'REFERENCE_SHA_MISMATCH', '契约参考图或分镜定稿清单无法核验');
  };
  if (!source || !dir) return optional ? null : reject();
  const root = realpathSync(dir);
  function verify(path) {
    const rel = relative(root, realpathSync(path));
    if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep) || !statSync(path).isFile()) reject();
    return sha256File(path);
  }
  try {
    const image = resolve(dir, source);
    const approved = join(dirname(dirname(image)), 'approved.json');
    const migration = join(dir, 'legacy-migration.json');
    // 分镜修订允许只更新镜头说明，保留旧片独立的 refs/ 参考图。
    const inBoard = basename(dirname(image)) === 'board';
    let pinned;
    if (inBoard && lstatSync(migration, { throwIfNoEntry:false })) {
      verify(migration);
      const marker = JSON.parse(readFileSync(migration, 'utf8'));
      const revision = marker.revisions?.findLast(r => r.sources?.board);
      pinned = (revision ?? marker).sources?.board?.approved_sha256;
    }
    const signed = inBoard && lstatSync(approved, { throwIfNoEntry:false });
    if (optional && !signed && !pinned && !lstatSync(image, { throwIfNoEntry:false })) return null;
    const ref = { endpoint, source, sha256:verify(image) };
    if (signed || pinned) {
      ref.approved_file = relative(dir, approved).split(sep).join('/');
      ref.approved_sha256 = verify(approved);
      if (pinned && pinned !== ref.approved_sha256) reject();
      const data = JSON.parse(readFileSync(approved, 'utf8')).frames.data;
      const images = data.find(row => row.id === (shot.id ?? shot.shot))?.images;
      const entry = images?.find(img => resolve(dirname(image), img.file) === image);
      if (!entry || (entry.sha256 ?? entry.sha) !== ref.sha256) reject();
    }
    rejectQuarantined(readOrders(dir), ref.sha256);
    return ref;
  } catch (error) {
    if (error.ruleCode === 'QUARANTINED_IMAGE') throw error;
    reject();
  }
}

export function runProgramQc({
  filmDir,
  shotId,
  videoPath,
  imagePath,
  endpoint,
  role,
  attempt,
  outPath,
  knownCuts = [],
  expectedEvents,
  expectedAudioOnsetSec,
  expectedFrames,
  thresholdsPath,
  measureEndpoints = true,
  env = process.env,
  configPath,
} = {}) {
  checkEndpointOption(endpoint, imagePath && !videoPath ? 'keyframe' : 'video');
  if (!videoPath && !imagePath) {
    throw new VsError(
      EXIT_CODES.ERROR,
      'MISSING_INPUT',
      'qc-program 需要至少提供一个检查输入（--video <视频> 或 --image <图片>）',
    );
  }

  const resolvedImagePath = imagePath
    ? (!isAbsolute(imagePath) && filmDir && !existsSync(imagePath) && existsSync(resolve(filmDir, imagePath))
      ? resolve(filmDir, imagePath)
      : resolve(imagePath))
    : null;
  if (videoPath) assertRawClipAllowed(resolve(videoPath), { filmDir, role });
  if (resolvedImagePath) assertRawClipAllowed(resolvedImagePath, { filmDir, role });
  const loadedThr = loadThresholds({ thresholdsPath, env, configPath });
  const { thresholds, source: thresholdSource } = loadedThr;

  let film = null;
  let shot = null;
  let contract = null;
  if (filmDir) {
    film = readFilm(filmDir);
    if (shotId) {
      const shots = readShots(filmDir);
      shot = findShot(shots, shotId);
      contract = buildShotContract(filmDir, shotId, { env, configPath });
    }
  }

  const effectiveExpectedEvents =
    expectedEvents !== undefined
      ? expectedEvents
      : contract?.expected_events || shot?.expected_events || [];

  const targetLuma =
    Number.isFinite(Number(shot?.targets?.avg_luma)) && shot?.targets?.avg_luma !== null
      ? Number(shot.targets.avg_luma)
      : null;
  const targetWarmthRb =
    Number.isFinite(Number(shot?.targets?.warmth_rb)) && shot?.targets?.warmth_rb !== null
      ? Number(shot.targets.warmth_rb)
      : null;

  const targetWarmthUnit = shot?.targets?.warmth_rb_unit ?? null;

  let refLuma = targetLuma;
  let refWarmth = targetWarmthRb;
  // 参考帧现算的冷暖是比值口径
  let refWarmthUnit = targetWarmthRb !== null ? targetWarmthUnit : 'ratio';
  const dual = hasLastReference(shot);
  const binding = {};
  const measure = ref => {
    const decoded = decodeImageRgb(resolve(filmDir, ref.source), { width: thresholds?.decode?.width ?? 160 });
    return computeRgbStatsFromBuffer(decoded.buffer, 1);
  };
  let range;
  let matchedReuse = null;
  let frameReuseBinding = null;
  if (!videoPath) {
    const orders = filmDir ? readOrders(filmDir) : [];
    const imageSha = resolvedImagePath && existsSync(resolvedImagePath) ? sha256File(resolvedImagePath) : null;
    binding.endpoint = resolveFrameEndpoint({
      orders, shotId, endpoint, dual,
      inputs: [{ file: imagePath, sha256: imageSha }],
      onReuse: (reuse) => {
        matchedReuse = reuse;
      },
    });
    if (matchedReuse) {
      verifyFrameReuseContract(matchedReuse, {
        filmDir,
        film,
        shot,
        shotId,
        contract,
        endpoint: binding.endpoint,
        env,
        configPath,
      });
    }
    const ref = frameReference(filmDir, shot, binding.endpoint, { optional:!dual });
    if (matchedReuse) {
      if (matchedReuse.reference_sha256 && (!ref || matchedReuse.reference_sha256.toLowerCase() !== ref.sha256.toLowerCase())) {
        throw new VsError(
          EXIT_CODES.RULE_REJECTED,
          'REUSE_CONTRACT_CHANGED',
          '静帧复用登记绑定的目标端点参考图已变化（请按现行已签契约重新登记复用）',
          {
            shot: shotId,
            endpoint: binding.endpoint,
            sha256: matchedReuse.sha256,
            reuse_reference_sha256: matchedReuse.reference_sha256,
            current_reference_sha256: ref ? ref.sha256 : null,
          },
        );
      }
      frameReuseBinding = {
        shot: matchedReuse.shot,
        sha256: matchedReuse.sha256,
        endpoint: matchedReuse.endpoint,
        contract_sha256: matchedReuse.contract_sha256,
        shot_fingerprint: matchedReuse.shot_fingerprint,
        registered_at: matchedReuse.registered_at || null,
      };
    }
    if (ref) binding.reference = ref;
    if (ref && (binding.endpoint === 'last' || refLuma === null || refWarmth === null)) {
      const stats = measure(ref);
      if (binding.endpoint === 'last' || refLuma === null) refLuma = stats.avg_luma;
      if (binding.endpoint === 'last' || refWarmth === null) {
        refWarmth = stats.warmth_rb;
        refWarmthUnit = 'ratio';
      }
    }
  } else if (dual && shot.targets.hero_image) {
    binding.references = ['first', 'last'].map(side => frameReference(filmDir, shot, side));
    range = binding.references.map(measure);
  } else if (shot?.targets?.hero_image && (refLuma === null || refWarmth === null)) {
    const ref = frameReference(filmDir, shot, 'first', { optional:true });
    if (ref) {
      const stats = measure(ref);
      refLuma ??= stats.avg_luma;
      refWarmth ??= stats.warmth_rb;
    }
  }

  const checks = {};
  const allFindings = [];
  const defects = [];
  const suspiciousFrameSet = new Set();
  const visionQuestions = [];
  const uncalibratedItems = [];
  let endpoints;
  let inputInfo = {};
  const kind = videoPath ? 'video' : 'keyframe';

  const markCalibration = (itemKey, obj) => {
    const uncal = isItemUncalibrated(thresholds, thresholdSource, itemKey);
    if (uncal) {
      uncalibratedItems.push(itemKey);
    }
    return {
      ...obj,
      calibration: uncal ? 'uncalibrated' : 'calibrated',
      uncalibrated: uncal,
      auto_pass: !uncal && obj.pass === true,
    };
  };

  if (videoPath) {
    const absVideo = resolve(videoPath);

    const decoded = decodeFramesRgb(absVideo, { width: thresholds?.decode?.width ?? 160 });
    const analysis = analyzeDecodedFrames(decoded, {
      thresholds,
      knownCuts,
      expectedEvents: effectiveExpectedEvents,
    });

    inputInfo = {
      file: filmDir
        ? relative(resolveCanonicalPath(filmDir), resolveCanonicalPath(absVideo)).replace(/\\/g, '/')
        : basename(absVideo),
      sha256: sha256File(absVideo),
      decoded_frames: decoded.frameCount,
      fps: roundTo(decoded.fps, 4),
      size: [decoded.probe.video.display_width, decoded.probe.video.display_height],
      duration_sec: decoded.probe.duration_sec !== null ? roundTo(decoded.probe.duration_sec, 4) : null,
      audio_tracks: decoded.probe.audio_tracks,
      timestamps_source: decoded.timestamps_source,
    };
    // 输入是 order trim 裁出的派生片段或本机单稿派生输出时，把来路记进 program.json
    if (filmDir) {
      const orders = readOrders(filmDir);
      const baseIndex = buildLineageIndex(orders);
      const node = baseIndex.get(inputInfo.sha256);
      if (node && node.source === 'trim' && node.record?.trim) {
        const t = node.record.trim;
        inputInfo.trimmed_from = {
          order_id: node.order_id,
          source_file: t.source_file,
          source_sha256: t.source_sha256,
          start_frame: t.start_frame,
          end_frame: t.end_frame,
        };
      } else {
        const derivedFrom = resolveDeriveProvenance(filmDir, orders, absVideo, {
          shot: shotId || null,
          baseLineageIndex: baseIndex,
        });
        if (derivedFrom) {
          inputInfo.derived_from = derivedFrom;
        }
      }
    }

    // Spec check
    const contractFps = film?.fps || decoded.fps || 24;
    const contractFrames =
      Number.isFinite(Number(expectedFrames)) && expectedFrames !== null
        ? Number(expectedFrames)
        : shot && Number.isFinite(Number(shot.duration_sec))
          ? Math.round(Number(shot.duration_sec) * contractFps)
          : null;
    const maxExtraFrames = thresholds?.spec?.max_extra_frames ?? 1;
    const maxMissingFrames = thresholds?.spec?.max_missing_frames ?? 0;

    let specPass = true;
    let needsTrim = false;
    const specFindings = [];
    if (contractFrames !== null) {
      const delta = decoded.frameCount - contractFrames;
      if (delta > maxExtraFrames || delta < -maxMissingFrames) {
        specPass = false;
        specFindings.push({
          type: 'spec',
          reason: 'FRAME_COUNT_MISMATCH',
          expected_frames: contractFrames,
          actual_frames: decoded.frameCount,
          max_extra_frames: maxExtraFrames,
        });
      } else if (delta > 0) {
        needsTrim = true;
      }
    }

    checks.spec = markCalibration('spec', {
      pass: specPass,
      expected_frames: contractFrames,
      actual_frames: decoded.frameCount,
      needs_trim: needsTrim,
      trim_to_frames: needsTrim ? contractFrames : null,
      black_ratio: analysis.frameSummary.black_ratio,
      dup_ratio: analysis.frameSummary.dup_ratio,
      findings: specFindings,
      threshold: thresholds.spec,
    });

    checks.flash = markCalibration('flash', {
      pass: analysis.flashFindings.length === 0,
      count: analysis.flashFindings.length,
      findings: analysis.flashFindings,
      threshold: thresholds.flash,
    });

    checks.spike = markCalibration('spike', {
      pass: analysis.spikeFindings.length === 0,
      count: analysis.spikeFindings.length,
      findings: analysis.spikeFindings,
      threshold: thresholds.spike,
    });

    checks.jump = markCalibration('jump', {
      pass: analysis.jumpFindings.length === 0,
      count: analysis.jumpFindings.length,
      findings: analysis.jumpFindings,
      threshold: thresholds.jump,
    });

    checks.cut = markCalibration('cut', {
      pass: analysis.cutFindings.length === 0,
      count: analysis.cutFindings.length,
      findings: analysis.cutFindings,
      edit_cuts: analysis.editCutFindings,
      threshold: thresholds.cut,
    });

    checks.event = markCalibration('event', {
      pass: analysis.eventFindings.length === 0,
      count: analysis.eventFindings.length,
      findings: analysis.eventFindings,
      expected_count: analysis.expectedEventFindings.length,
      expected: analysis.expectedEventFindings,
      threshold: thresholds.event,
    });

    checks.edge = markCalibration('edge', {
      pass: true, // edge findings are informational, never defects
      count: analysis.edgeFindings.length,
      findings: analysis.edgeFindings,
      threshold: { edge_frames: thresholds?.event?.edge_frames ?? 6 },
    });

    checks.hold = markCalibration('hold', {
      pass: true,
      ...analysis.holdSummary,
      threshold: thresholds.hold,
    });

    // 起音偏移只描述音轨。没有连续画面与逐句听辨，不能判读口型。
    const avFindings = [];
    const expectedOnset =
      Number.isFinite(Number(expectedAudioOnsetSec)) && expectedAudioOnsetSec !== null
        ? Number(expectedAudioOnsetSec)
        : Number.isFinite(Number(shot?.audio_onset_sec))
          ? Number(shot.audio_onset_sec)
          : 0.0;
    const maxOffsetFrames = thresholds?.av?.max_offset_frames ?? 1;

    if (decoded.probe.audio_tracks > 0) {
      const onsetInfo = detectAudioOnset(absVideo, {
        silenceDb: thresholds?.av?.silence_db ?? -45,
        minDurationSec: thresholds?.av?.silence_min_duration_sec ?? 0.2,
        audioDurationSec:
          decoded.probe.audio_streams?.[0]?.duration_sec ?? decoded.probe.duration_sec ?? null,
      });
      const offsetSec =
        onsetInfo.onset_sec !== null ? onsetInfo.onset_sec - expectedOnset : null;
      const offsetFrames =
        offsetSec !== null ? Math.round(offsetSec * decoded.fps) : null;
      const avPass =
        onsetInfo.all_silent === false &&
        offsetFrames !== null &&
        Math.abs(offsetFrames) <= maxOffsetFrames;
      if (!avPass) {
        avFindings.push({
          type: 'av',
          reason: onsetInfo.all_silent ? 'AUDIO_ALL_SILENT' : 'AUDIO_OFFSET',
          audio_onset_sec: onsetInfo.onset_sec !== null ? roundTo(onsetInfo.onset_sec, 4) : null,
          expected_onset_sec: roundTo(expectedOnset, 4),
          offset_sec: offsetSec !== null ? roundTo(offsetSec, 4) : null,
          offset_frames: offsetFrames,
        });
      }
      checks.av = markCalibration('av', {
        measure: 'audio_onset',
        pass: avPass,
        audio_tracks: decoded.probe.audio_tracks,
        audio_onset_sec: onsetInfo.onset_sec !== null ? roundTo(onsetInfo.onset_sec, 4) : null,
        expected_onset_sec: roundTo(expectedOnset, 4),
        offset_sec: offsetSec !== null ? roundTo(offsetSec, 4) : null,
        offset_frames: offsetFrames,
        all_silent: onsetInfo.all_silent,
        findings: avFindings,
        threshold: thresholds.av,
      });
    } else {
      checks.av = markCalibration('av', {
        measure: 'audio_onset',
        pass: null,
        applicable: false,
        status: 'not_run',
        reason: 'NO_AUDIO_TRACK',
        skipped: true,
        audio_tracks: 0,
        audio_onset_sec: null,
        expected_onset_sec: roundTo(expectedOnset, 4),
        offset_sec: null,
        offset_frames: null,
        findings: [],
        threshold: thresholds.av,
      });
    }

    // Collect findings, defects, suspicious frames
    const videoDefects = [
      ...specFindings,
      ...analysis.flashFindings,
      ...analysis.jumpFindings,
      ...analysis.cutFindings,
      ...analysis.spikeFindings,
      ...analysis.eventFindings,
      ...avFindings,
    ];
    allFindings.push(
      ...videoDefects,
      ...analysis.editCutFindings,
      ...analysis.edgeFindings,
      ...analysis.expectedEventFindings,
    );
    defects.push(...videoDefects);

    for (const f of analysis.flashFindings) suspiciousFrameSet.add(f.frame);
    for (const f of analysis.jumpFindings) suspiciousFrameSet.add(f.frame);
    for (const f of analysis.cutFindings) suspiciousFrameSet.add(f.frame);
    for (const f of analysis.spikeFindings) suspiciousFrameSet.add(f.frame);
    for (const f of analysis.eventFindings) {
      for (let fr = f.frames[0]; fr <= f.frames[1]; fr += 1) {
        suspiciousFrameSet.add(fr);
      }
    }

    if (measureEndpoints && shot) {
      const sample = decoded.width === 160 ? decoded : decodeFramesRgb(absVideo, { width: 160 });
      endpoints = measureShotEnds(sample, filmDir, contract, thresholds.endpoints, thresholdSource, role);
    }

    // Video ref_stats
    const vidRgbStats = computeRgbStatsFromBuffer(decoded.buffer, decoded.frameCount);
    if (range) {
      // 对每项取区间内最近值，沿用原容差和出题逻辑。
      const nearest = key => {
        const values = range.map(stats => stats[key]);
        return Math.max(Math.min(...values), Math.min(vidRgbStats[key], Math.max(...values)));
      };
      refLuma = nearest('avg_luma');
      refWarmth = nearest('warmth_rb');
      refWarmthUnit = 'ratio';
    }
    const refEval = evaluateRefStats(vidRgbStats, refLuma, refWarmth, thresholds.ref_stats, {
      targetWarmthUnit: refWarmthUnit,
    });
    if (range) Object.assign(refEval, { mode:'dual_endpoint_range', references:binding.references });
    checks.ref_stats = markCalibration('ref_stats', refEval);
    visionQuestions.push(...refEval.vision_questions);
  }

  // Image checks: grain + ref_stats (when --image is provided)
  if (resolvedImagePath) {
    const absImage = resolvedImagePath;
    const grainCfg = thresholds?.grain || {};
    const grainInfo = computeGrainScore(absImage, {
      targetWidth: grainCfg.target_width ?? 2048,
      flatRadius: grainCfg.flat_window_radius ?? 3,
      flatPercentile: grainCfg.flat_percentile ?? 25,
    });
    const grainThr = parseGrainThreshold(grainCfg.threshold);
    const grainUncal = isItemUncalibrated(thresholds, thresholdSource, 'grain') || grainThr === null;
    let grainPass = null;
    const grainFindings = [];
    if (!grainUncal && grainThr !== null) {
      grainPass = grainInfo.score <= grainThr;
      if (!grainPass) {
        const finding = {
          type: 'grain',
          score: grainInfo.score,
          threshold: grainThr,
        };
        grainFindings.push(finding);
        allFindings.push(finding);
        defects.push(finding);
      }
    }
    if (grainUncal) {
      uncalibratedItems.push('grain');
    }
    checks.grain = {
      status: 'ran',
      skipped: false,
      applicable: true,
      pass: grainPass,
      score: grainInfo.score,
      width: grainInfo.width,
      height: grainInfo.height,
      flat_pixels: grainInfo.flat_pixels,
      p25_std: grainInfo.p25_std,
      threshold: grainThr,
      findings: grainFindings,
      calibration: grainUncal ? 'uncalibrated' : 'calibrated',
      uncalibrated: grainUncal,
      auto_pass: !grainUncal && grainPass === true,
    };

    if (!videoPath) {
      const imgRgb = decodeImageRgb(absImage, { width: thresholds?.decode?.width ?? 160 });
      inputInfo = {
        file: filmDir
          ? relative(resolveCanonicalPath(filmDir), resolveCanonicalPath(absImage)).replace(/\\/g, '/')
          : basename(absImage),
        sha256: sha256File(absImage),
        size: grainInfo.source_size,
      };
      const imgStats = computeRgbStatsFromBuffer(imgRgb.buffer, 1);
      const refEval = evaluateRefStats(imgStats, refLuma, refWarmth, thresholds.ref_stats, {
        targetWarmthUnit: refWarmthUnit,
      });
      checks.ref_stats = markCalibration('ref_stats', { ...refEval, ...binding });
      visionQuestions.push(...refEval.vision_questions);
    }
  } else {
    // Video-only run: grain applies only to keyframe images, so record it explicitly as
    // not_run / not_applicable (neither uncalibrated nor blocking top-level auto_pass).
    checks.grain = {
      status: 'not_run',
      skipped: true,
      applicable: false,
      reason: 'video_only_no_image',
      pass: null,
      score: null,
      threshold: parseGrainThreshold(thresholds?.grain?.threshold),
      calibration: 'not_applicable',
      uncalibrated: false,
      auto_pass: null,
    };
  }

  if (videoPath && shot?.lines?.length) {
    checks.dialogue = {
      status: 'pending',
      reason: 'CONTINUOUS_AV_REVIEW_REQUIRED',
      pass: null,
      auto_pass: false,
    };
  }

  const executedChecks = Object.values(checks).filter(
    (c) => c && c.applicable !== false && c.status !== 'not_run',
  );
  const anyCheckUncalibrated = Object.values(checks).some((c) => c && c.uncalibrated === true);
  const uniqueUncalibrated = [...new Set(uncalibratedItems)];
  const anyUncalibrated =
    loadedThr.default_fallback || uniqueUncalibrated.length > 0 || anyCheckUncalibrated;
  const allExecutedPassed =
    executedChecks.length > 0 &&
    executedChecks.every((c) => c.pass === true && c.uncalibrated === false && c.auto_pass === true);
  const checksPass = !checks.dialogue && defects.length === 0 && executedChecks.every((c) => c.pass !== false);
  const autoPass = checksPass && allExecutedPassed && !anyUncalibrated && visionQuestions.length === 0;

  const resolvedAttempt =
    Number.isInteger(Number(attempt)) && Number(attempt) > 0
      ? Number(attempt)
      : filmDir && shotId
        ? nextQcAttempt(filmDir, shotId)
        : 1;

  const report = {
    schema: 1,
    shot: shotId || null,
    attempt: resolvedAttempt,
    kind,
    contract_sha256: contract?.contract_sha256 || null,
    input: inputInfo,
    ...binding,
    ...(frameReuseBinding ? { frame_reuse: frameReuseBinding } : {}),
    ...(endpoints && { endpoints }),
    calibration: anyUncalibrated ? 'uncalibrated' : 'calibrated',
    uncalibrated: anyUncalibrated,
    threshold_source: thresholdSource,
    uncalibrated_items: uniqueUncalibrated,
    pass: checksPass,
    auto_pass: autoPass,
    checks,
    findings: allFindings,
    defects,
    suspicious_frames: Array.from(suspiciousFrameSet).sort((a, b) => a - b),
    vision_questions: visionQuestions,
  };

  let writtenPath = null;
  if (outPath) {
    writtenPath = resolve(outPath);
  } else if (filmDir && shotId) {
    writtenPath = join(resolve(filmDir), 'qc', shotId, `v${resolvedAttempt}`, 'program.json');
  }
  if (writtenPath) {
    mkdirSync(dirname(writtenPath), { recursive: true });
    writeFileSync(writtenPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }

  return {
    report,
    output_path: writtenPath,
  };
}

// 8×8 局部窗口，8 位灰度；边缘不足一块时按实际像素数计算。
export function ssimGray(a, b) {
  const { width, height } = a;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 ||
      width !== b.width || height !== b.height ||
      [a, b].some(img => img.pixels.length !== width * height)) {
    throw new RangeError('SSIM 需要两张同尺寸的灰度图');
  }
  const c1 = (255 * 0.01) ** 2;
  const c2 = (255 * 0.03) ** 2;
  let total = 0;
  for (let y = 0; y < height; y += 8) {
    for (let x = 0; x < width; x += 8) {
      let n = 0, sx = 0, sy = 0, xx = 0, yy = 0, xy = 0;
      for (let j = y; j < Math.min(height, y + 8); j++) {
        for (let i = x; i < Math.min(width, x + 8); i++) {
          const k = j * width + i;
          const u = a.pixels[k], v = b.pixels[k];
          n++;
          sx += u; sy += v; xx += u * u; yy += v * v; xy += u * v;
        }
      }
      const mx = sx / n, my = sy / n;
      const luminance = (2 * mx * my + c1) / (mx * mx + my * my + c1);
      const structure = (2 * (xy / n - mx * my) + c2) /
        (xx / n - mx * mx + (yy / n - my * my) + c2);
      total += n * luminance * structure;
    }
  }
  return Math.max(0, Math.min(1, total / (width * height)));
}

// 与出包共用居中裁切口径，先铺满画幅，再去掉超出的两边。
export function endpointReference(path, width, height) {
  const filter = `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height}:exact=1`;
  const { stdout } = runFfmpegCommand('ffmpeg', [
    '-v', 'error', '-xerror', '-i', path, '-frames:v', '1', '-vf', filter,
    '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-',
  ], { encoding: null });
  if (stdout.length !== width * height * 3) throw new Error('参考图解码尺寸不符');
  return { width, height, data: stdout };
}

function grayFrame(data, width, height) {
  const pixels = new Uint8Array(width * height);
  for (let i = 0, j = 0; i < pixels.length; i++, j += 3) {
    pixels[i] = Math.round(data[j] * 0.299 + data[j + 1] * 0.587 + data[j + 2] * 0.114);
  }
  return { width, height, pixels };
}

function measureShotEnds(decoded, dir, contract, limits, source, role) {
  const { width, height, buffer, frameBytes, frameCount } = decoded;
  const strict = contract.mode === 'C' || role === 'interpolate';
  function compare(image, last) {
    if (!image) return { status: 'no_reference' };
    const path = resolve(dir, image);
    let reference, sha256;
    try {
      sha256 = sha256File(path);
      reference = endpointReference(path, width, height).data;
    } catch {
      return { status: 'reference_unavailable', image };
    }
    const gray = grayFrame(reference, width, height);
    const ref = computeRgbStatsFromBuffer(reference);
    let best;
    // 同分优先离本端最近的一帧。
    for (let offset = 0; offset < Math.min(12, frameCount); offset++) {
      const index = last ? frameCount - 1 - offset : offset;
      const rgb = buffer.subarray(index * frameBytes, (index + 1) * frameBytes);
      const score = ssimGray(gray, grayFrame(rgb, width, height));
      if (!best || score > best.ssim) best = { ssim: score, index, offset, rgb };
    }
    const actual = computeRgbStatsFromBuffer(best.rgb);
    const luma = Math.abs(actual.avg_luma - ref.avg_luma) / Math.max(ref.avg_luma, 1e-6);
    const warmth = Math.abs(actual.warmth_rb - ref.warmth_rb);
    const minScore = strict ? limits.strict_ssim : last ? limits.last_ssim : limits.first_ssim;
    const maxOffset = strict ? 0 : last ? limits.last_max_offset : limits.first_max_offset;
    return {
      status: 'measured', image, sha256, best_frame: best.index, from_end: frameCount - 1 - best.index,
      ssim: best.ssim, luma_rel_diff: luma, warmth_diff: warmth,
      threshold_source: source, threshold: { min_ssim: minScore, max_offset: maxOffset,
        max_luma_rel_diff: limits.luma_rel_tolerance, max_warmth_diff: limits.warmth_rb_abs_tolerance },
      within: best.ssim >= minScore && best.offset <= maxOffset &&
        luma <= limits.luma_rel_tolerance && warmth <= limits.warmth_rb_abs_tolerance,
    };
  }
  return {
    first: compare(contract.targets?.hero_image, false),
    last: compare(contract.frames === 'first_last' && contract.targets?.last_image, true),
  };
}
