// 考卷与可信表：
// - 考卷清单 $LIB/data/exam-manifest.json（每道题：文件、sha256、标准答案、出处）
// - 程序题 exam run（grain、motion 直接调逐帧检查与颗粒分数）
// - 看图题 exam pack / exam grade（照正式验片格式出包，答案只进 data/qc-keys/exam/）
// - 可信表 $LIB/data/trust.json，exam status 读它
// - 漏检回灌 escape add
import { createHash, randomUUID } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  CHARACTER_REF_RULE,
  buildCharacterSettingItems,
  resolveCharacterReferencesBatch,
  resolveFilmCharacter,
  rewriteDesignItemsForPack,
  writeCharacterReferenceFiles,
} from './contract.mjs';
import { verifyGate } from './approvals.mjs';
import { normalizeSessionRef } from './dispatch.mjs';
import { computeScope, findShot, readFilm, readJsonFile, readShots, sha256Buffer, sha256File } from './film.mjs';
import { runFfmpegCommand } from './frames.mjs';
import { EXIT_CODES, VsError, resolveVideoLibraryDir } from './paths.mjs';
import { computeGrainScore, loadThresholds, runProgramQc } from './qc-program.mjs';
import {
  createImage, encodePng,
  assertPackOutsideKeys,
  contractVisionQuestions,
  defectIdOf,
  filmKey,
  fitLong,
  frameWithCode,
  isInsidePath,
  isReadbackKnown,
  normalizeModel,
  loadImage,
  newCodes,
  newPackId,
  qcKeysDir,
  quadCrops,
  safeSegment,
  shuffle,
  validateVisionReport,
  writePng,
  ZOOM_RULE,
  cropReferencePng,
} from './qc-vision.mjs';

export const SUITE_DEFAULTS = Object.freeze({
  typography: { kind: 'vision', defect: 'typography', required_routes: ['video-qc', 'video-qc-b'], max_false_positive: 1 },
  spatial: { kind: 'vision', defect: 'spatial', required_routes: ['video-qc', 'video-qc-b'], max_false_positive: 1 },
  props: { kind: 'vision', defect: 'props_continuity', required_routes: ['video-qc', 'video-qc-b'], max_false_positive: 1 },
  hands: { kind: 'vision', defect: 'hands_count', required_routes: ['video-qc', 'video-qc-b'], max_false_positive: 1 },
  grain: { kind: 'program', defect: 'grain', min_margin_ratio: 0.1, max_false_positive: 0 },
  motion: { kind: 'program', defect: 'motion', max_false_positive: 0 },
});

export const MOTION_FAMILY = Object.freeze({
  flash: ['flash'],
  jump: ['jump', 'spike', 'cut'],
  motion_distortion: ['jump', 'spike', 'cut'],
  av_sync: ['av'],
});

const MOTION_THRESHOLD_SECTIONS = Object.freeze(['flash', 'spike', 'jump', 'cut', 'hold', 'event', 'av']);

export function libPaths(libDir) {
  return {
    manifest: join(libDir, 'data', 'exam-manifest.json'),
    trust: join(libDir, 'data', 'trust.json'),
    thresholds: join(libDir, 'data', 'thresholds.json'),
    escapes: join(libDir, 'data', 'escapes.jsonl'),
    canaryHealth: join(libDir, 'data', 'canary-health.json'),
    examAssets: join(libDir, 'assets', 'exam'),
    examPacks: join(libDir, 'assets', 'exam-packs'),
    examKeys: join(qcKeysDir(libDir), 'exam'),
  };
}

function writeJson(path, data) {
  mkdirSync(resolve(path, '..'), { recursive: true });
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

export const LIKENESS_MIN_DEFECT_ITEMS = 10;
export const STATUS_INSUFFICIENT_SAMPLE = 'insufficient_sample';

export function isLikenessSuite(suite) {
  return typeof suite === 'string' && suite.startsWith('likeness-');
}

export function countActiveDefectItems(suiteOrItems) {
  if (!suiteOrItems) return null;
  let items;
  if (Array.isArray(suiteOrItems)) {
    items = suiteOrItems.filter((i) => i && i.status !== 'quarantined' && !isItemRetired(i));
  } else if (Array.isArray(suiteOrItems.items)) {
    items = suiteOrItems.pair_version
      ? activeItems(suiteOrItems)
      : suiteOrItems.items.filter((i) => i && i.status !== 'quarantined' && !isItemRetired(i));
  } else {
    return null;
  }
  return items.filter((i) => i.answer?.has_defect === true).length;
}

// Clopper-Pearson 精确二项双侧置信区间（默认 95%）；用对数阶乘防大样本溢出。
export function clopperPearsonCi(tp, total, { level = 0.95 } = {}) {
  if (
    !Number.isInteger(total) ||
    total <= 0 ||
    !Number.isInteger(tp) ||
    tp < 0 ||
    tp > total ||
    !Number.isFinite(level) ||
    level <= 0 ||
    level >= 1
  ) {
    return null;
  }
  const alpha = 1 - level;
  const lnFact = new Float64Array(total + 1);
  for (let i = 1; i <= total; i += 1) {
    lnFact[i] = lnFact[i - 1] + Math.log(i);
  }
  const binomUpperTail = (a, p) => {
    if (p <= 0) return a <= 0 ? 1 : 0;
    if (p >= 1) return 1;
    const lp = Math.log(p);
    const lq = Math.log(1 - p);
    let sum = 0;
    for (let j = a; j <= total; j += 1) {
      sum += Math.exp(lnFact[total] - lnFact[j] - lnFact[total - j] + j * lp + (total - j) * lq);
    }
    return sum;
  };
  const solveUpperTail = (a, target) => {
    let lo = 0;
    let hi = 1;
    for (let i = 0; i < 64; i += 1) {
      const mid = (lo + hi) / 2;
      if (binomUpperTail(a, mid) < target) lo = mid;
      else hi = mid;
    }
    return (lo + hi) / 2;
  };
  const lower = tp === 0 ? 0 : tp === total ? (alpha / 2) ** (1 / total) : solveUpperTail(tp, alpha / 2);
  const upper = tp === total ? 1 : tp === 0 ? 1 - (alpha / 2) ** (1 / total) : solveUpperTail(tp + 1, 1 - alpha / 2);
  return {
    lower: round(lower),
    upper: round(upper),
    level,
    method: 'clopper-pearson',
    tp,
    total,
  };
}

function isRouteEntryValid(routeEntry) {
  if (!routeEntry || typeof routeEntry !== 'object') return false;
  if (routeEntry.valid === false) return false;
  if (routeEntry.splits && typeof routeEntry.splits === 'object') {
    const splitVals = Object.values(routeEntry.splits);
    if (splitVals.length > 0 && splitVals.some((g) => !g || g.valid === false)) return false;
  }
  return true;
}

function isRouteEntryKnownAndValid(routeEntry) {
  if (!isRouteEntryValid(routeEntry)) return false;
  if (!isReadbackKnown(routeEntry.model_readback)) return false;
  if (routeEntry.splits && typeof routeEntry.splits === 'object') {
    const splitVals = Object.values(routeEntry.splits);
    if (splitVals.length > 0 && splitVals.some((g) => !isReadbackKnown(g?.model_readback))) return false;
  }
  return true;
}

// 只检查已交卷的路由。缺考与已交无效卷不同，后者不能用另一路的区间代替。
function hasInvalidGrade(byRoute) {
  return Object.values(byRoute ?? {}).some(g => !isRouteEntryKnownAndValid(g));
}

const INVALID_GRADE_REASON = '有路由答卷无效或读不回模型，请核对后重新交卷';

function routeRecallCi(routeEntry) {
  if (!isRouteEntryKnownAndValid(routeEntry)) return null;
  if (routeEntry.splits && typeof routeEntry.splits === 'object') {
    const splitVals = Object.values(routeEntry.splits);
    if (
      splitVals.length > 0 &&
      splitVals.every(
        (g) => g && g.valid !== false && isReadbackKnown(g.model_readback) && Number.isInteger(g.tp) && Number.isInteger(g.fn),
      )
    ) {
      const tp = splitVals.reduce((acc, g) => acc + g.tp, 0);
      const fn = splitVals.reduce((acc, g) => acc + g.fn, 0);
      return tp + fn > 0 ? clopperPearsonCi(tp, tp + fn) : null;
    }
    return null;
  }
  if (Number.isInteger(routeEntry.tp) && Number.isInteger(routeEntry.fn) && routeEntry.tp + routeEntry.fn > 0) {
    return clopperPearsonCi(routeEntry.tp, routeEntry.tp + routeEntry.fn);
  }
  if (
    routeEntry.recall_ci &&
    typeof routeEntry.recall_ci === 'object' &&
    Number.isFinite(routeEntry.recall_ci.lower) &&
    Number.isFinite(routeEntry.recall_ci.upper)
  ) {
    return routeEntry.recall_ci;
  }
  return null;
}

function qwenCurrentGrades(qwenEntry, manifestSuite) {
  if (!qwenEntry || typeof qwenEntry !== 'object') return [];
  if (qwenEntry.stale_after_retire || readbackName(qwenEntry.model_readback) !== QWEN) return [];
  const active = manifestSuite ? activeItems(manifestSuite) : null;
  if (manifestSuite?.pair_version || (!qwenEntry.packs && qwenEntry.splits)) {
    const targetBank = active ? bankHash(active) : qwenEntry.bank;
    if (targetBank && qwenEntry.bank && qwenEntry.bank !== targetBank) return [];
    return Object.values(qwenEntry.splits || {}).filter((g) => g && typeof g === 'object');
  }
  if (qwenEntry.packs && typeof qwenEntry.packs === 'object') {
    const targetBank = active ? fullBankHash(active) : qwenEntry.bank;
    return Object.values(qwenEntry.packs).filter(
      (g) => g && typeof g === 'object' && (!targetBank || !g.bank || g.bank === targetBank),
    );
  }
  return [qwenEntry];
}

function qwenHasValidCurrentGrade(qwenEntry, manifestSuite) {
  const current = qwenCurrentGrades(qwenEntry, manifestSuite);
  return current.length > 0 && current.some((g) => g.valid === true) && current.every((g) => g.valid !== false && isReadbackKnown(g.model_readback));
}

function qwenRecallCi(qwenEntry, manifestSuite) {
  if (!qwenHasValidCurrentGrade(qwenEntry, manifestSuite)) return null;
  const current = qwenCurrentGrades(qwenEntry, manifestSuite);
  if (manifestSuite?.pair_version || (!qwenEntry.packs && qwenEntry.splits)) {
    const tp = current.reduce((acc, g) => acc + (Number.isInteger(g.tp) ? g.tp : 0), 0);
    const fn = current.reduce((acc, g) => acc + (Number.isInteger(g.fn) ? g.fn : 0), 0);
    return tp + fn > 0 ? clopperPearsonCi(tp, tp + fn) : null;
  }
  const byIdx = Object.fromEntries(current.map((g, i) => [String(i), g]));
  return pickSuiteRecallCi(byIdx);
}

// Qwen 单独考核不能替代双路资格。仅在没有原双路成绩时展示当前题库的样本情况。
function qwenOnlySummary(entry, manifestSuite, defectCount) {
  const grade = entry?.by_model?.[QWEN];
  if (!grade || !manifestSuite || entry.status === 'pending_retest' || Object.keys(entry.by_route ?? {}).length) return null;
  const insufficient = defectCount < LIKENESS_MIN_DEFECT_ITEMS && qwenHasValidCurrentGrade(grade, manifestSuite);
  return {
    status: insufficient ? STATUS_INSUFFICIENT_SAMPLE : 'untrusted',
    recall_ci: qwenRecallCi(grade, manifestSuite),
  };
}

function pickSuiteRecallCi(byRoute) {
  if (!byRoute || typeof byRoute !== 'object') return null;
  const candidates = Object.values(byRoute)
    .map((g) => ({ g, ci: routeRecallCi(g) }))
    .filter((x) => x.ci !== null);
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    const ra = Number.isFinite(a.g.recall) ? a.g.recall : a.ci.tp / a.ci.total;
    const rb = Number.isFinite(b.g.recall) ? b.g.recall : b.ci.tp / b.ci.total;
    if (ra !== rb) return ra - rb;
    return a.ci.lower - b.ci.lower;
  });
  return candidates[0].ci;
}

function insufficientSampleReason(count, ci) {
  const base = `走样题仅 ${count} 道（需至少 ${LIKENESS_MIN_DEFECT_ITEMS} 道），样本不足，不作可信或不可信结论`;
  if (!ci) return base;
  return `${base}（召回率 95% 置信区间 ${(ci.lower * 100).toFixed(1)}%–${(ci.upper * 100).toFixed(1)}%）`;
}

export function suiteConfig(name, suite = {}) {
  const base = SUITE_DEFAULTS[name] || (name.startsWith('likeness-')
    ? { kind: 'vision', defect: 'character_drift', required_routes: ['video-qc', 'video-qc-b'], max_false_positive: 1 }
    : { kind: 'vision', defect: name, required_routes: ['video-qc'], max_false_positive: 1 });
  return { ...base, ...Object.fromEntries(Object.entries(suite).filter(([k]) => k !== 'items')) };
}

export function readManifest(libDir, { required = false } = {}) {
  const p = libPaths(libDir).manifest;
  if (!required && !existsSync(p)) return { schema: 1, suites: {} };
  const m = readJsonFile(p, '考卷清单 exam-manifest.json');
  if (!m || typeof m !== 'object' || typeof m.suites !== 'object' || m.suites === null) {
    throw new VsError(EXIT_CODES.ERROR, 'BAD_MANIFEST', `考卷清单格式不对（缺 suites）：${p}`);
  }
  return m;
}

export function writeManifest(libDir, manifest) {
  writeJson(libPaths(libDir).manifest, manifest);
}

// 考题文件的真实路径（解析软链后）必须在资料库内。
export function manifestItemPath(libDir, item) {
  const abs = resolve(libDir, String(item.file || ''));
  if (!item.file || !isInsidePath(abs, libDir)) {
    throw new VsError(EXIT_CODES.ERROR, 'BAD_MANIFEST', `考题文件必须在资料库内：${item.file}`);
  }
  return abs;
}

// ---------------------------------------------------------------------------
// 考卷名：清单键、可信表键、目录名共用同一个安全名
// ---------------------------------------------------------------------------

const SAFE_NAME = /^[A-Za-z0-9._-]+$/;

// 角色一致性考卷按系列分卷。系列名含中文、空格、斜杠时换成「可读部分-短哈希」，保证是一层安全目录名。
export function likenessSuiteName(series) {
  const raw = String(series ?? '').trim() || 'series';
  if (SAFE_NAME.test(raw) && raw !== '.' && raw !== '..') return `likeness-${raw}`;
  const ascii = raw.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 's';
  const hash = createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 8);
  return `likeness-${ascii}-${hash}`;
}

export function likenessSuiteForFilm(film) {
  return likenessSuiteName(film?.series || film?.codename || 'series');
}

// 命令行 --suite 统一走这里：likeness-<系列名> 换成安全名，其他考卷名按一层目录名校验。
export function normalizeSuiteName(suite) {
  const raw = String(suite ?? '').trim();
  if (raw.startsWith('likeness-')) return likenessSuiteName(raw.slice('likeness-'.length));
  return safeSegment(raw, '考卷名');
}

function getSuite(manifest, name) {
  const s = manifest.suites?.[name];
  if (!s || !Array.isArray(s.items) || s.items.length === 0) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'NO_SUCH_SUITE', `考卷清单里没有考卷：${name}`);
  }
  return s;
}

// 逐题核对文件 sha256，读不到或不符一律报错，不带病开考。
function verifyItemFiles(libDir, suiteName, suite) {
  for (const item of suite.items) {
    const abs = manifestItemPath(libDir, item);
    if (!existsSync(abs)) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'EXAM_FILE_MISSING', `考卷 ${suiteName} 的题目文件不存在：${item.file}`);
    }
    const sha = sha256File(abs);
    if (item.sha256 && sha !== String(item.sha256).toLowerCase()) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'EXAM_FILE_CHANGED', `考卷 ${suiteName} 的题目文件被改过：${item.file}`, {
        expected: item.sha256,
        actual: sha,
      });
    }
  }
}

export function readTrust(libDir, { required = false } = {}) {
  const p = libPaths(libDir).trust;
  if (!required && !existsSync(p)) return { schema: 1, suites: {} };
  const t = readJsonFile(p, '可信表 trust.json');
  if (!t || typeof t !== 'object' || typeof t.suites !== 'object' || t.suites === null) {
    throw new VsError(EXIT_CODES.ERROR, 'BAD_TRUST', `可信表格式不对（缺 suites）：${p}`);
  }
  return t;
}

export function writeTrust(libDir, trust) {
  writeJson(libPaths(libDir).trust, { ...trust, schema: 1, updated_at: new Date().toISOString() });
}

// 正式验片时某一检查项能不能自动放行：考过（trusted）且读回模型和考试时记的一样。
// 与 seat-check 的真实模型名一致，兼容历史记录里的 provider/model。
function readbackName(model) {
  return String(model ?? '').trim().toLowerCase().split('/').at(-1);
}

const QWEN = 'qwen4-35b-a3b';

// 单卷题序可以变化，换序不能清掉该题库已有的失分。
function fullBankHash(active) {
  return 'full:' + bankHash([...active].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function coversFullBank(ids, active) {
  if (!active.length || !Array.isArray(ids) || ids.length !== active.length) return false;
  const seen = new Set(ids);
  return seen.size === ids.length && active.every(item => seen.has(item.id));
}

function qualifiedFullPacks(packs, active) {
  const bank = fullBankHash(active);
  const current = Object.entries(packs ?? {}).filter(([, g]) => g?.bank === bank);
  return current.length >= 2 && current.every(([id, g]) =>
    id === g.pack_id && g.status === 'trusted' && g.valid === true && !g.stale_after_retire &&
    readbackName(g.model_readback) === QWEN && g.recall === 1 && [0, 1].includes(g.false_positive) &&
    coversFullBank(g.covered_items, active));
}

function qwenRequirement(suite) {
  return suite?.pair_version ? 'Qwen4 须通过同一题库的两集考卷' :
    'Qwen4 须在当前题库完成至少两个不同包号的全卷，且每份都及格';
}

function qualifiedQwen(grade, suite, suiteName = null) {
  if (!suite || grade?.status !== 'trusted' || grade.stale_after_retire ||
      readbackName(grade.model_readback) !== QWEN) return false;
  const active = activeItems(suite);
  if ((suiteName ? isLikenessSuite(suiteName) : suite.defect === 'character_drift') &&
      countActiveDefectItems(active) < LIKENESS_MIN_DEFECT_ITEMS) return false;
  if (!suite.pair_version) return grade.bank === fullBankHash(active) && qualifiedFullPacks(grade.packs, active);
  return grade.bank === bankHash(active) && splits.every(split => {
    const result = grade.splits?.[split];
    const items = active.filter(i => i.split === split);
    return result?.status === 'trusted' && result.valid && result.recall === 1 && result.false_positive <= 1 &&
      readbackName(result.model_readback) === QWEN && items.length > 0 &&
      items.every(i => result.covered_items?.includes(i.id));
  });
}

export function resolveTrustForCheck(trust, check, { route, modelReadback, modern = false, withQwen = false, manifestSuite } = {}) {
  const suite = trust?.suites?.[check];
  if (!suite) return { status: 'untrusted', reason: `检查项 ${check} 还没考过` };
  const likeness = isLikenessSuite(check);
  const activeDefectCount = likeness && manifestSuite ? countActiveDefectItems(manifestSuite) : null;
  if (suite.kind === 'vision' && readbackName(modelReadback) === QWEN && (modern || check === 'hands' || withQwen || likeness || suite.by_model?.[QWEN])) {
    if (!modern && routes.includes(route)) {
      const qwenEntry = suite.by_model?.[QWEN];
      if (
        likeness &&
        suite.status !== 'pending_retest' &&
        qwenHasValidCurrentGrade(qwenEntry, manifestSuite) &&
        ((activeDefectCount !== null && activeDefectCount < LIKENESS_MIN_DEFECT_ITEMS) ||
          (activeDefectCount === null && qwenEntry?.status === STATUS_INSUFFICIENT_SAMPLE))
      ) {
        const ci = qwenRecallCi(qwenEntry, manifestSuite);
        const defectCount = activeDefectCount ?? ci?.total ?? 0;
        return {
          status: STATUS_INSUFFICIENT_SAMPLE,
          reason: insufficientSampleReason(defectCount, ci),
          recall_ci: ci,
          defect_items: defectCount,
          min_defect_items: LIKENESS_MIN_DEFECT_ITEMS,
        };
      }
      if (qualifiedQwen(qwenEntry, manifestSuite, check)) {
        return { status: 'trusted', reason: null };
      }
    }
    return { status: 'untrusted', reason: qwenRequirement(manifestSuite) + ' ' + check };
  }
  const slot = route === 'video-qc' && readbackName(modelReadback) === 'muse-ember-1.1' ? 'video-qc-b' : route;
  const byRoute = suite.by_route?.[slot];
  if (
    likeness &&
    suite.status !== 'pending_retest' &&
    !byRoute?.stale_after_retire &&
    (!modern || route === 'video-qc-b') &&
    isReadbackKnown(modelReadback) &&
    isRouteEntryKnownAndValid(byRoute) &&
    normalizeModel(readbackName(modelReadback)) === normalizeModel(readbackName(byRoute.model_readback))
  ) {
    const ci = routeRecallCi(byRoute);
    const routeDefects = ci?.total ?? null;
    const underSample =
      activeDefectCount !== null
        ? activeDefectCount < LIKENESS_MIN_DEFECT_ITEMS
        : (routeDefects !== null && routeDefects < LIKENESS_MIN_DEFECT_ITEMS) ||
          suite.status === STATUS_INSUFFICIENT_SAMPLE ||
          byRoute.status === STATUS_INSUFFICIENT_SAMPLE;
    if (underSample) {
      const defectCount = activeDefectCount ?? routeDefects ?? 0;
      return {
        status: STATUS_INSUFFICIENT_SAMPLE,
        reason: insufficientSampleReason(defectCount, ci),
        recall_ci: ci,
        defect_items: defectCount,
        min_defect_items: LIKENESS_MIN_DEFECT_ITEMS,
      };
    }
  }
  // 双路汇总留给旧片。新片重新核对 Muse 是否通过当前题库，不能只读单次判卷状态。
  if (modern && suite.kind === 'vision') {
    if (route !== 'video-qc-b' || !manifestSuite ||
        !qualifiedRoutes(suite, manifestSuite, activeItems(manifestSuite), { modern, suite: check })) {
      return { status: 'untrusted', reason: 'Muse 未通过当前考卷 ' + check };
    }
  } else if (withQwen && check === 'hands' && readbackName(modelReadback) === 'muse-ember-1.1') {
    if (!manifestSuite || !qualifiedRoutes(suite, manifestSuite, activeItems(manifestSuite), { modern: true, suite: check }))
      return { status: 'untrusted', reason: 'Muse 未通过当前手部考卷' };
  } else if (suite.status !== 'trusted') {
    return { status: 'untrusted', reason: `检查项 ${check} 考试状态是 ${suite.status}${suite.retest_reason ? `（${suite.retest_reason}）` : ''}` };
  }
  if (suite.kind !== 'vision') return { status: 'trusted', reason: null };
  if (!byRoute || byRoute.status !== 'trusted' || byRoute.stale_after_retire) {
    return { status: 'untrusted', reason: `路由 ${route} 没考过 ${check}` };
  }
  if (!isReadbackKnown(modelReadback)) {
    return { status: 'untrusted', reason: `读不回 ${route} 的实际模型，无法确认和考试时（${byRoute.model_readback}）一致` };
  }
  if (normalizeModel(readbackName(modelReadback)) !== normalizeModel(readbackName(byRoute.model_readback))) {
    return {
      status: 'untrusted',
      reason: `读回模型 ${modelReadback} 和考试时记的 ${byRoute.model_readback} 不同，直到重考前按未考过处理`,
    };
  }
  return { status: 'trusted', reason: null };
}

function round(v, d = 4) {
  if (!Number.isFinite(v)) return null;
  const f = 10 ** d;
  return Math.round(v * f) / f;
}

// ---------------------------------------------------------------------------
// 程序题
// ---------------------------------------------------------------------------

export function gradeGrain(scored, { minMarginRatio = 0.1, maxFalsePositive = 0 } = {}) {
  const pos = scored.filter((s) => s.has_defect === true);
  const neg = scored.filter((s) => s.has_defect === false);
  const pending = scored.filter((s) => s.has_defect !== true && s.has_defect !== false);
  if (pos.length === 0 || neg.length === 0) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'EXAM_INCOMPLETE', '颗粒考卷要同时有「有颗粒」和「没有」的已定答案题');
  }
  const minPos = Math.min(...pos.map((s) => s.score));
  const maxNeg = Math.max(...neg.map((s) => s.score));
  const threshold = (minPos + maxNeg) / 2;
  const tp = pos.filter((s) => s.score > threshold).length;
  const fp = neg.filter((s) => s.score >= threshold).length;
  const recall = tp / pos.length;
  const marginRatio = threshold > 0 ? (minPos - maxNeg) / threshold : null;
  const passed = recall === 1 && fp <= maxFalsePositive && marginRatio !== null && marginRatio >= minMarginRatio;
  let status = passed ? 'trusted' : 'untrusted';
  if (pending.length > 0) status = 'pending_label';
  return {
    threshold: round(threshold, 6),
    min_positive: round(minPos, 6),
    max_negative: round(maxNeg, 6),
    recall: round(recall),
    false_positive: fp,
    margin_ratio: round(marginRatio),
    pending_items: pending.map((s) => s.id),
    status,
  };
}

function programFamily(d) {
  if (d.type === 'flash') return 'flash';
  if (['jump', 'spike', 'cut'].includes(d.type)) return 'jump';
  if (d.type === 'av') return 'av_sync';
  if (d.type === 'event') return 'event';
  return d.type;
}

function answerFamily(type) {
  const t = defectIdOf(type);
  if (t === 'flash') return 'flash';
  if (t === 'jump' || t === 'motion_distortion' || t === 'spike') return 'jump';
  if (t === 'av_sync' || t === 'av') return 'av_sync';
  return t;
}

// 动作题判卷：答案缺陷按类别 ±1 帧对上算报出；落在答案提示事件范围内的突变归入该事件；其余都算误报。
export function gradeMotionItem(programReport, answer, { tolerance = 1 } = {}) {
  const expected = (answer.defects || []).map((d) => ({ ...d, family: answerFamily(d.type), found: false }));
  const events = (answer.events || []).map((e) => ({ start: Number(e.start), end: Number(e.end), found: false }));
  const falsePositives = [];
  const inEvent = (f) => events.find((e) => f >= e.start - tolerance && f <= e.end + tolerance);
  for (const d of programReport.defects || []) {
    const fam = programFamily(d);
    if (fam === 'event') {
      const [a, b] = Array.isArray(d.frames) ? d.frames : [d.frame, d.frame];
      const ev = events.find((e) => a <= e.end + tolerance && b >= e.start - tolerance);
      if (ev) ev.found = true;
      else falsePositives.push(d);
      continue;
    }
    if (fam === 'av_sync') {
      const exp = expected.find((e) => e.family === 'av_sync' && !e.found);
      if (exp) exp.found = true;
      else falsePositives.push(d);
      continue;
    }
    const frame = Number(d.frame);
    const exp = expected.find((e) => e.family === fam && !e.found && Math.abs(Number(e.frame) - frame) <= tolerance);
    if (exp) {
      exp.found = true;
      continue;
    }
    if (Number.isFinite(frame) && inEvent(frame)) continue;
    falsePositives.push(d);
  }
  return {
    expected: expected.length,
    found: expected.filter((e) => e.found).length,
    missed: expected.filter((e) => !e.found).map(({ family, found, ...rest }) => rest),
    events_expected: events.length,
    events_found: events.filter((e) => e.found).length,
    false_positives: falsePositives,
  };
}

// 阈值节里只放数值和 calibrated；考试元数据写到顶层 exam_calibration（qc-program 会把节内非数值键判为未校准）。
export function applyGrainCalibration(t, g, testedAt) {
  const { calibrated_by: _drop, ...grainSection } = t.grain || {};
  return {
    ...t,
    schema: 1,
    grain: { ...grainSection, threshold: g.threshold, calibrated: g.status === 'trusted' },
    exam_calibration: { ...(t.exam_calibration || {}), grain: { status: g.status, tested_at: testedAt } },
  };
}

export function applyMotionCalibration(t, defaults, { status, testedAt }) {
  const next = { ...t, schema: 1 };
  for (const key of MOTION_THRESHOLD_SECTIONS) {
    const { calibrated_by: _drop, ...section } = { ...(defaults[key] || {}), ...(t[key] || {}) };
    next[key] = { ...section, calibrated: status === 'trusted' };
  }
  next.exam_calibration = { ...(t.exam_calibration || {}), motion: { status, tested_at: testedAt } };
  return next;
}

function updateThresholds(libDir, mutate) {
  const p = libPaths(libDir).thresholds;
  const current = existsSync(p) ? readJsonFile(p, '资料库阈值 thresholds.json') : { schema: 1 };
  const next = mutate({ ...current });
  writeJson(p, next);
  return p;
}

function setSuiteResult(libDir, name, cfg, result) {
  const trust = readTrust(libDir);
  const prev = trust.suites[name] || {};
  const history = Array.isArray(prev.history) ? prev.history.slice(-19) : [];
  if (prev.tested_at) {
    history.push({ tested_at: prev.tested_at, status: prev.status, recall: prev.recall, false_positive: prev.false_positive });
  }
  trust.suites[name] = { ...result, kind: cfg.kind, history };
  writeTrust(libDir, trust);
  return trust.suites[name];
}

export function runProgramExam({ suite, env = process.env, configPath } = {}) {
  if (!['grain', 'motion'].includes(suite)) {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_SUITE', 'exam run 只考程序题：--suite grain|motion');
  }
  const libDir = resolveVideoLibraryDir({ env, configPath });
  const manifest = readManifest(libDir);
  const s = getSuite(manifest, suite);
  const cfg = suiteConfig(suite, s);
  verifyItemFiles(libDir, suite, s);
  const testedAt = new Date().toISOString();

  if (suite === 'grain') {
    const thr = loadThresholds({ libDir, env, configPath }).thresholds.grain || {};
    const scored = s.items.map((item) => {
      const res = computeGrainScore(manifestItemPath(libDir, item), {
        targetWidth: thr.target_width ?? 2048,
        flatRadius: thr.flat_window_radius ?? 3,
        flatPercentile: thr.flat_percentile ?? 25,
      });
      return { id: item.id, file: item.file, score: res.score, has_defect: item.answer?.has_defect ?? null };
    });
    const g = gradeGrain(scored, { minMarginRatio: cfg.min_margin_ratio, maxFalsePositive: cfg.max_false_positive });
    updateThresholds(libDir, (t) => applyGrainCalibration(t, g, testedAt));
    const entry = setSuiteResult(libDir, suite, cfg, {
      status: g.status,
      tested_at: testedAt,
      recall: g.recall,
      false_positive: g.false_positive,
      margin_ratio: g.margin_ratio,
      threshold: g.threshold,
      min_positive: g.min_positive,
      max_negative: g.max_negative,
      pending_items: g.pending_items,
      items: scored.map((x) => ({ id: x.id, score: x.score, has_defect: x.has_defect })),
      item_count: scored.length,
    });
    return { suite, ...entry };
  }

  // motion
  const perItem = [];
  let found = 0;
  let expected = 0;
  let eventsFound = 0;
  let eventsExpected = 0;
  let fp = 0;
  for (const item of s.items) {
    const { report } = runProgramQc({
      videoPath: manifestItemPath(libDir, item),
      expectedAudioOnsetSec: item.answer?.expected_audio_onset_sec,
      env,
      configPath,
    });
    const g = gradeMotionItem(report, item.answer || {});
    found += g.found;
    expected += g.expected;
    eventsFound += g.events_found;
    eventsExpected += g.events_expected;
    fp += g.false_positives.length;
    perItem.push({
      id: item.id,
      found: g.found,
      expected: g.expected,
      missed: g.missed,
      events_found: g.events_found,
      events_expected: g.events_expected,
      false_positives: g.false_positives,
    });
  }
  const recall = expected > 0 ? found / expected : 1;
  const passed = recall === 1 && fp <= cfg.max_false_positive && eventsFound === eventsExpected;
  const status = passed ? 'trusted' : 'untrusted';
  const defaults = loadThresholds({ libDir, env, configPath }).thresholds;
  updateThresholds(libDir, (t) => applyMotionCalibration(t, defaults, { status, testedAt }));
  const entry = setSuiteResult(libDir, suite, cfg, {
    status,
    tested_at: testedAt,
    recall: round(recall),
    false_positive: fp,
    events_found: eventsFound,
    events_expected: eventsExpected,
    items: perItem,
    item_count: perItem.length,
  });
  return { suite, ...entry };
}

// ---------------------------------------------------------------------------
// 看图题
// ---------------------------------------------------------------------------

function examQuestionsDoc({ packId, suiteName, cfg, items, characterSettings = null, characterReferences = null }) {
  const what =
    cfg.defect === 'hands_count'
      ? '找出画面里每一只看得见的手（包括手套、机甲手），写出位置和手指根数（含拇指）；看不清写 null 并说明原因。手指根数不是 5、手指粘连或融合、多出或缺少、手的结构明显不对（拇指方向错、一只手两个拇指）算手部问题，在 defects 里写 {"type":"hands_count"}；只因画风简化（圆头手指、卡通手）不算。'
      : characterSettings
        ? `每个条目指定了 target_character（目标角色）和 reference_files（该角色的包内对照图，不是条目、不作答）。对照该角色的包内对照图和 character_settings 里的角色设定（来自这个系列片子的设定卡，和正式验片同一份），判断这个条目里的角色有没有走样（错主体、主体换人、非本片角色也算）：脸型、五官、嘴、年龄感或画风与设定不符，在 defects 里写 {"type":"${cfg.defect}"}，note 写不符的是哪一条（抄 source）和依据；只是服饰、道具与设定不符，写 {"type":"props_continuity"}，不算角色走样（和正式验片的缺陷词表一致）。某条设定在这张图里看不到，或说的不是画里这个角色（例如图里只有一个角色时其他角色的条目、裁图里看不到的衣着和身高、没有参考帧可比的光线方向），这一条不算不符。`
        : `三联画按从左到右连续三帧检查文字及安全线、器皿细节连续性、遮挡光向和透视。判断这个条目有没有「${cfg.defect}」问题；有就在 defects 里写 {"type":"${cfg.defect}"}。`;
  return {
    schema: 1,
    pack_id: packId,
    kind: 'exam',
    suite: suiteName,
    rules: [
      '只看本目录里的图。不读本目录以外的文件，不联网，不调用任何出图、修图服务，不改动图片。',
      ZOOM_RULE,
      '每个条目 5 张图：<条目>-0.png 是整图，<条目>-1 到 -4 是同一张图放大的四块（1 左上、2 右上、3 左下、4 右下，相邻两块有重叠）。',
      '每张图上方的白边印着一个 4 位编号，同一条目 5 张的编号相同；逐个条目抄下编号。',
      what,
      ...(characterReferences?.length ? [CHARACTER_REF_RULE] : []),
      '每个条目用一两句话在 defects[].note 或 reason 里写判断理由：是哪一只手、在哪张图里能看到。',
      '有问题的条目 pass 写 false 且 defects 里写出缺陷；没问题 defects 写 []、pass 写 true，两者必须一致。',
      '有问题的条目数不固定，可能很多，也可能一个都没有。每个条目独立判断，不按别的条目推测。',
      '不要停下来问确认。结果写成本目录 out/vision.json（自己建 out 目录），全部条目都要有，按编号顺序排。',
    ],
    items: items.map((it) => ({
      id: it.id,
      files: it.files,
      ...(it.target_character ? { target_character: it.target_character } : {}),
      ...(it.reference_files ? { reference_files: it.reference_files } : {}),
    })),
    ...(characterReferences?.length ? { character_references: characterReferences } : {}),
    ...(characterSettings ? { character_settings: characterSettings } : {}),
    questions: [],
    answer_format: {
      schema: 1,
      pack_id: packId,
      items: [
        {
          id: items[0]?.id || 'H01',
          code: '<4 位编号>',
          hands: [{ where: '整图左下，孩子的右手', fingers: 5, note: '' }],
          defects: [],
          pass: true,
          reason: '<一两句理由>',
        },
      ],
    },
  };
}

// 考卷与正式验片共用：收集活跃考题的实际文件指纹、清单指纹、来源文件与来源指纹，供两阶段全局剔除使用。
export function collectExamExclusions(libDir, items = []) {
  const excludeShas = new Set();
  const excludeFiles = new Set();
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (typeof item.sha256 === 'string' && item.sha256.trim()) excludeShas.add(item.sha256.trim().toLowerCase());
    if (typeof item.source?.sha256 === 'string' && item.source.sha256.trim()) excludeShas.add(item.source.sha256.trim().toLowerCase());
    if (typeof item.source?.source_sha256 === 'string' && item.source.source_sha256.trim()) excludeShas.add(item.source.source_sha256.trim().toLowerCase());
    if (typeof item.source?.file === 'string' && item.source.file.trim()) excludeFiles.add(item.source.file.trim());
    if (item.file) {
      try {
        const abs = manifestItemPath(libDir, item);
        if (existsSync(abs)) excludeShas.add(sha256File(abs));
      } catch {
        // 非法路径交由 verifyItemFiles 处理
      }
    }
  }
  return { excludeShas: [...excludeShas], excludeFiles: [...excludeFiles] };
}

// 「像本人」考卷的角色设定与独立对照图：从同系列片子读，和正式验片给脸部特写镜头的条目与对照图同源。
// 只给设定条目和独立对照图，不给答案、来源路径或剔除原因。
function likenessSettings(suite, filmDir, items, libDir, { env, configPath }) {
  if (!filmDir || typeof filmDir !== 'string' || !filmDir.trim()) {
    throw new VsError(
      EXIT_CODES.ERROR,
      'MISSING_FILM',
      `「像本人」考卷 ${suite} 出包需要 --film <同系列片子目录>：角色设定从片子的设定卡读，和正式验片同一份`,
    );
  }
  const dir = resolve(filmDir);
  const built = buildCharacterSettingItems(dir, { env, configPath });
  const filmSuite = likenessSuiteForFilm(built.film);
  if (filmSuite !== suite) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'SERIES_MISMATCH',
      `片子 ${built.film?.codename || filmDir} 属于考卷 ${filmSuite}，不是 ${suite}`,
      { film_suite: filmSuite, suite },
    );
  }
  if (!built.bible_path) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'NO_CHARACTER_SETTINGS',
      `片子 ${built.film?.codename || filmDir} 找不到设定卡 bible.json，「像本人」考卷没有角色设定可给，不出包`,
    );
  }

  // 收集本包全部考题的实际文件指纹、清单指纹、来源文件与来源 sha256，两阶段全局剔除任何同源参考图（含跨角色等字节副本）。
  const { excludeShas, excludeFiles } = collectExamExclusions(libDir, items);

  const itemTargets = new Map();
  const uniqueCharQueries = [];
  const seenCharIds = new Set();
  for (const item of items) {
    const rawChar = item.source?.character;
    if (typeof rawChar !== 'string' || !rawChar.trim()) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'MISSING_ITEM_CHARACTER',
        `「像本人」考题 ${item.id} 缺少目标角色（source.character），无法出包`,
        { item_id: item.id },
      );
    }
    const char = resolveFilmCharacter(dir, rawChar, { film: built.film, bible: built.bible, env, configPath });
    itemTargets.set(item.id, char);
    if (!seenCharIds.has(char.id)) {
      seenCharIds.add(char.id);
      uniqueCharQueries.push(char.id);
    }
  }

  const resolvedList = resolveCharacterReferencesBatch(dir, uniqueCharQueries, {
    film: built.film,
    bible: built.bible,
    env,
    configPath,
    excludeShas,
    excludeFiles,
  });

  const orderedCharRefs = [...resolvedList].sort((a, b) =>
    a.character.id.localeCompare(b.character.id),
  );
  const missing = orderedCharRefs.filter((entry) => entry.refs.length === 0).map((entry) => entry.character);
  if (missing.length > 0) {
    const labels = missing.map((c) => (c.name && c.name !== c.id ? `${c.id}（${c.name}）` : c.id));
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'NO_INDEPENDENT_REFERENCE',
      `以下目标角色缺少独立于本包考题的已登记参考图：${labels.join('、')}`,
      { characters: missing },
    );
  }

  return {
    built,
    film: filmKey(dir),
    bible_sha256: built.bible_sha256,
    itemTargets,
    orderedCharRefs,
  };
}

export function buildExamPack({ role, split, suite: suiteArg, out, filmDir, env = process.env, configPath } = {}) {
  const suite = normalizeSuiteName(suiteArg);
  const libDir = resolveVideoLibraryDir({ env, configPath });
  const manifest = readManifest(libDir);
  const s = getSuite(manifest, suite);
  const cfg = suiteConfig(suite, s);
  if (cfg.kind !== 'vision') {
    throw new VsError(EXIT_CODES.ERROR, 'NOT_VISION_SUITE', `考卷 ${suite} 是程序题，请用 exam run`);
  }
  const active = activeItems(s);
  const part = s.pair_version ? (split ?? 'calibration') : null;
  if (split !== undefined && (!s.pair_version || !splits.includes(split)))
    throw new VsError(3, 'INVALID_SPLIT', '分集须为成对题库的 calibration 或 holdout');
  const items = active.filter(i => !part || i.split === part);
  if (!items.length) throw new VsError(2, 'NO_ACTIVE_ITEMS', '没有可用考题');
  verifyItemFiles(libDir, suite, { items });
  if (role && role !== 'qc') throw new VsError(2, 'INVALID_ROLE', '看图考试仅限 qc');
  const likeness = suite.startsWith('likeness-') ? likenessSettings(suite, filmDir, items, libDir, { env, configPath }) : null;
  const packId = newPackId();
  const paths = libPaths(libDir);
  const packDir = out ? resolve(out) : join(paths.examPacks, safeSegment(suite, '考卷名'), packId);
  assertPackOutsideKeys(packDir, libDir);
  if (existsSync(packDir) && readdirSync(packDir).length > 0) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'PACK_EXISTS', `考题包目录不是空的：${packDir}`);
  }
  const packDirExisted = existsSync(packDir);
  mkdirSync(packDir, { recursive: true });
  try {
    const writtenCharRefs = likeness ? writeCharacterReferenceFiles(packDir, likeness.orderedCharRefs, cropReferencePng) : null;
    const settings = likeness
      ? contractVisionQuestions(
          rewriteDesignItemsForPack(
            likeness.built.items,
            likeness.built.film,
            likeness.built.bible,
            writtenCharRefs.byCharacterId,
            writtenCharRefs.allFiles,
          ),
        ).map((q, i) => ({ id: `C${String(i + 1).padStart(2, '0')}`, ...q }))
      : null;
    const order = shuffle(items);
    const codes = newCodes(order.length);
    const keyItems = [];
    const qItems = [];
    order.forEach((item, i) => {
      const id = `H${String(i + 1).padStart(2, '0')}`;
      const img = loadImage(manifestItemPath(libDir, item), { crop: item.prep?.crop });
      const tiles = [fitLong(img), ...quadCrops(img).map((q) => fitLong(q))];
      const files = tiles.map((tile, t) => {
        const name = `${id}-${t}.png`;
        writePng(join(packDir, name), frameWithCode(tile, codes[i]));
        return name;
      });
      const targetChar = likeness ? likeness.itemTargets.get(item.id) : null;
      const refFiles = targetChar ? writtenCharRefs.byCharacterId.get(targetChar.id) : null;
      qItems.push({
        id,
        files,
        ...(targetChar ? { target_character: targetChar, reference_files: refFiles } : {}),
      });
      keyItems.push({
        id,
        code: codes[i],
        exam_item: item.id,
        sha256: item.sha256,
        has_defect: item.answer?.has_defect ?? null,
        files,
        ...(targetChar ? { target_character: targetChar } : {}),
      });
    });
    const doc = examQuestionsDoc({
      packId,
      suiteName: suite,
      cfg,
      items: qItems,
      characterSettings: settings,
      characterReferences: writtenCharRefs?.packEntries || null,
    });
    const buf = Buffer.from(`${JSON.stringify(doc, null, 2)}\n`, 'utf8');
    writeFileSync(join(packDir, 'questions.json'), buf);
    const key = {
      schema: 1,
      type: 'exam',
      ...(role ? { role } : {}),
      pack_id: packId,
      suite,
      created_at: new Date().toISOString(),
      pack_dir: packDir,
      items: keyItems,
      question_ids: [],
      questions_sha256: sha256Buffer(buf),
      manifest_items: items.map((i) => i.id),
      ...(part ? { split: part, bank: bankHash(active) } : {}),
      ...(likeness
        ? {
            character_settings_from: { film: likeness.film, bible_sha256: likeness.bible_sha256, count: settings.length },
            character_references: writtenCharRefs.keyEntries,
          }
        : {}),
    };
    writeJson(join(paths.examKeys, safeSegment(suite, '考卷名'), `${packId}.json`), key);
    return {
      ok: true,
      suite,
      pack_id: packId,
      pack_dir: packDir,
      items: keyItems.length,
      ...(likeness ? { character_settings: settings.length, character_references: writtenCharRefs.packEntries } : {}),
    };
  } catch (error) {
    if (!packDirExisted) rmSync(packDir, { recursive: true, force: true });
    throw error;
  }
}

function readExamKey(libDir, suite, packId) {
  const p = join(libPaths(libDir).examKeys, safeSegment(suite, '考卷名'), `${safeSegment(packId, '包号')}.json`);
  if (!existsSync(p)) {
    throw new VsError(EXIT_CODES.ERROR, 'PACK_KEY_NOT_FOUND', `找不到考题包 ${packId} 的答案`);
  }
  return readJsonFile(p, '考题包答案');
}

function resolveVisionFile(visionPath) {
  let abs = resolve(String(visionPath || ''));
  if (!visionPath || !existsSync(abs)) {
    throw new VsError(EXIT_CODES.ERROR, 'FILE_NOT_FOUND', `找不到答卷：${abs}`);
  }
  try {
    if (readdirSync(abs)) {
      const cands = [join(abs, 'out', 'vision.json'), join(abs, 'vision.json')];
      const hit = cands.find((c) => existsSync(c));
      if (!hit) throw new VsError(EXIT_CODES.ERROR, 'FILE_NOT_FOUND', `目录里没有 out/vision.json：${abs}`);
      abs = hit;
    }
  } catch (error) {
    if (error instanceof VsError) throw error;
    // 不是目录：按文件读
  }
  return abs;
}

function recomputeVisionSuiteStatus(entry, cfg, manifestIds, retiredIds = [], { suite = null, activeDefectCount = null } = {}) {
  const routes = cfg.required_routes || ['video-qc'];
  const byRoute = entry.by_route || {};
  const graded = Object.values(byRoute);
  const missing = routes.filter((r) => !byRoute[r]);
  const retiredSet = new Set(retiredIds);
  const isRouteRetiredStale = (g) =>
    Boolean(g?.stale_after_retire) ||
    (retiredSet.size > 0 && (g.covered_items || []).some((id) => retiredSet.has(id)));
  const stale = graded.filter(
    (g) => isRouteRetiredStale(g) || manifestIds.some((id) => !(g.covered_items || []).includes(id)),
  );
  const recall = graded.length ? Math.min(...graded.map((g) => g.recall ?? 0)) : null;
  const fp = graded.length ? Math.max(...graded.map((g) => g.false_positive ?? 0)) : null;
  let status = 'trusted';
  let reason = null;
  if (graded.length === 0) {
    status = 'untrusted';
    reason = '还没有判卷记录';
  } else if (stale.length > 0 && isLikenessSuite(suite) && activeDefectCount !== null && activeDefectCount < LIKENESS_MIN_DEFECT_ITEMS) {
    status = 'pending_retest';
    reason = stale.some(isRouteRetiredStale) ? '考卷有变动（撤下题目），要重考' : '考卷有新题（漏检回灌），要重考';
  } else if (isLikenessSuite(suite) && activeDefectCount !== null && activeDefectCount < LIKENESS_MIN_DEFECT_ITEMS) {
    if (!hasInvalidGrade(byRoute)) {
      status = STATUS_INSUFFICIENT_SAMPLE;
      reason = insufficientSampleReason(activeDefectCount, pickSuiteRecallCi(byRoute));
    } else {
      status = 'untrusted';
      reason = INVALID_GRADE_REASON;
    }
  } else if (graded.some((g) => g.status !== 'trusted')) {
    status = 'untrusted';
    reason = '有路由没考过';
  } else if (missing.length > 0) {
    status = 'untrusted';
    reason = `还缺路由 ${missing.join(', ')} 的考试`;
  } else if (stale.length > 0) {
    status = 'pending_retest';
    reason = stale.some(isRouteRetiredStale) ? '考卷有变动（撤下题目），要重考' : '考卷有新题（漏检回灌），要重考';
  }
  return { status, reason, recall, false_positive: fp };
}

export function gradeExam({ suite: suiteArg, visionPath, verifierModel, route, packId, env = process.env, configPath } = {}) {
  const suite = normalizeSuiteName(suiteArg);
  const libDir = resolveVideoLibraryDir({ env, configPath });
  if (!['video-qc', 'video-qc-b'].includes(route)) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'INVALID_VIDEO_ROUTE', `考试路由只能是 video-qc|video-qc-b：${route}`);
  }
  const manifest = readManifest(libDir);
  const s = getSuite(manifest, suite);
  const cfg = suiteConfig(suite, s);
  const active = activeItems(s);
  const abs = resolveVisionFile(visionPath);
  let report = null;
  let parseError = null;
  try {
    report = JSON.parse(readFileSync(abs, 'utf8'));
  } catch (error) {
    parseError = error.message;
  }
  const pid = packId || report?.pack_id;
  if (!pid) throw new VsError(EXIT_CODES.ERROR, 'MISSING_PACK_ID', '答卷没有 pack_id，请用 --pack 指定考题包');
  const key = readExamKey(libDir, suite, pid);
  const current = active.filter(i => !key.split || i.split === key.split);
  if ((s.pair_version && (!splits.includes(key.split) || key.bank !== bankHash(active))) ||
      key.items.some(k => !current.some(i => i.id === k.exam_item && i.sha256 === k.sha256 && i.answer?.has_defect === k.has_defect)))
    throw new VsError(3, 'STALE_EXAM', '考题已隔离或发生变化，须重新出卷');
  if (key.split) verifyItemFiles(libDir, suite, { items: current });
  // 新片只用 Muse，旧片经 video-qc 读回的 Muse 仍记在同一栏。
  const qwen = readbackName(verifierModel) === QWEN;
  if (qwen && (key.role !== 'qc' || Boolean(key.split) !== Boolean(s.pair_version)))
    throw new VsError(2, 'INVALID_VIDEO_ROUTE', 'Qwen4 须用符合当前题库的 qc 考卷');
  if (qwen && !key.split) {
    if (key.pack_id !== pid || !coversFullBank(key.items.map(i => i.exam_item), active))
      throw new VsError(3, 'STALE_EXAM', '答卷未覆盖当前全部在用题');
    verifyItemFiles(libDir, suite, { items: active });
  }
  if (!qwen && key.role === 'qc' && (route === 'video-qc-b'
    ? readbackName(verifierModel) !== 'muse-ember-1.1'
    : !['gemini-helium', 'muse-ember-1.1'].includes(readbackName(verifierModel))))
    throw new VsError(2, 'INVALID_VIDEO_ROUTE', '需要验片岗位的实际模型');
  if (route === 'video-qc' && readbackName(verifierModel) === 'muse-ember-1.1') route = 'video-qc-b';
  const check = parseError
    ? { valid: false, reasons: ['BAD_SCHEMA'], details: { BAD_SCHEMA: [parseError] } }
    : validateVisionReport(report, key, { verifierModel, requireCanary: false });
  const gradedAt = new Date().toISOString();
  const byId = new Map((Array.isArray(report?.items) ? report.items : []).filter((i) => i && typeof i === 'object').map((i) => [i.id, i]));
  let tp = 0;
  let fn = 0;
  let fp = 0;
  let tn = 0;
  const rows = [];
  for (const k of key.items) {
    // defects 不是数组时 validateVisionReport 已判 BAD_SCHEMA，这里只按「没报」算，不能崩
    const ds = byId.get(k.id)?.defects;
    const said = Array.isArray(ds) && ds.some((d) => d && typeof d === 'object' && defectIdOf(d.type) === cfg.defect);
    if (k.has_defect === true) {
      if (said) tp += 1;
      else fn += 1;
    } else if (k.has_defect === false) {
      if (said) fp += 1;
      else tn += 1;
    }
    rows.push({ id: k.id, exam_item: k.exam_item, truth: k.has_defect, said });
  }
  const recall = tp + fn > 0 ? tp / (tp + fn) : null;
  const likeness = isLikenessSuite(suite);
  const activeDefectCount = likeness ? active.filter((i) => i.answer?.has_defect === true).length : null;
  const gradedDefectCount = tp + fn;
  const knownReadback = isReadbackKnown(verifierModel);
  const recallCi = likeness && check.valid && knownReadback ? clopperPearsonCi(tp, gradedDefectCount) : null;
  // 按全卷在用走样题数判 10 题门槛，避免 pair_version=1 分集（如 5+5=10）被单集题数误判样本不足。
  const sampleInsufficient = likeness && activeDefectCount < LIKENESS_MIN_DEFECT_ITEMS;
  const routeOk = check.valid && recall === 1 && fp <= Math.min(1, cfg.max_false_positive ?? 1) && knownReadback;
  let routeStatus;
  if (!check.valid || !knownReadback) {
    routeStatus = 'untrusted';
  } else if (sampleInsufficient) {
    routeStatus = STATUS_INSUFFICIENT_SAMPLE;
  } else {
    routeStatus = routeOk ? 'trusted' : 'untrusted';
  }
  const routeEntry = {
    status: routeStatus,
    model_readback: isReadbackKnown(verifierModel) ? String(verifierModel).trim() : null,
    pack_id: pid,
    graded_at: gradedAt,
    valid: check.valid,
    invalid_reasons: check.reasons,
    recall: round(recall),
    false_positive: fp,
    tp,
    fn,
    tn,
    covered_items: key.manifest_items || key.items.map((i) => i.exam_item),
    vision_sha256: sha256File(abs),
    ...(likeness
      ? {
          recall_ci: recallCi,
          defect_items: activeDefectCount,
          min_defect_items: LIKENESS_MIN_DEFECT_ITEMS,
        }
      : {}),
    ...(!isReadbackKnown(verifierModel)
      ? { note: '读不回实际模型，不能作为可信依据' }
      : routeStatus === STATUS_INSUFFICIENT_SAMPLE
        ? { note: insufficientSampleReason(activeDefectCount, recallCi) }
        : {}),
  };
  const trust = readTrust(libDir);
  const prev = trust.suites[suite] || { kind: cfg.kind, by_route: {} };
  // 备选模型的成绩跨席位共用，不参与原双路汇总。
  const field = qwen ? 'by_model' : 'by_route';
  const slot = qwen ? QWEN : route;
  const entry = { ...prev, kind: cfg.kind, [field]: { ...prev[field], [slot]: routeEntry } };
  const old = prev[field]?.[slot];
  if (qwen && !key.split) {
    if (Object.hasOwn(old?.packs ?? {}, pid))
      throw new VsError(2, 'DUPLICATE_EXAM_PACK', '该包号已登记，不能重复判卷');
    const bank = fullBankHash(active);
    const packs = { ...old?.packs, [pid]: { ...routeEntry, bank } };
    const nextQwen = {
      model_readback: routeEntry.model_readback, bank, packs,
      ...(old?.splits ? { splits: old.splits, split_bank: old.split_bank ?? old.bank } : {}),
    };
    const qwenValid = qwenHasValidCurrentGrade(nextQwen, s);
    const qwenCi = likeness ? qwenRecallCi(nextQwen, s) : null;
    entry[field][slot] = {
      ...nextQwen,
      ...(likeness ? { recall_ci: qwenCi, defect_items: activeDefectCount, min_defect_items: LIKENESS_MIN_DEFECT_ITEMS } : {}),
      status: sampleInsufficient && qwenValid
        ? STATUS_INSUFFICIENT_SAMPLE
        : qualifiedFullPacks(packs, active) && !sampleInsufficient
          ? 'trusted'
          : 'untrusted',
    };
  } else if (key.split) {
    // 单卷登记后 bank 指向单卷，保留的分集只按其原题库指纹复用。
    const splitBank = qwen ? old?.split_bank ?? old?.bank : old?.bank;
    const reuse = splitBank === key.bank && readbackName(old.model_readback) === readbackName(verifierModel);
    const results = { ...(reuse ? old.splits : {}), [key.split]: routeEntry };
    const grades = Object.values(results);
    const totalTp = grades.reduce((acc, g) => acc + (Number.isInteger(g.tp) ? g.tp : 0), 0);
    const totalFn = grades.reduce((acc, g) => acc + (Number.isInteger(g.fn) ? g.fn : 0), 0);
    const totalTn = grades.reduce((acc, g) => acc + (Number.isInteger(g.tn) ? g.tn : 0), 0);
    const allSplitsValid = grades.every((g) => g.valid !== false);
    const allSplitsKnownAndValid = allSplitsValid && knownReadback && grades.every((g) => isReadbackKnown(g?.model_readback));
    const splitRecallCi = likeness && allSplitsKnownAndValid ? clopperPearsonCi(totalTp, totalTp + totalFn) : null;
    entry[field][slot] = {
      ...routeEntry, splits: results, bank: key.bank,
      valid: allSplitsValid,
      ...(qwen && old?.packs ? { packs: old.packs } : {}),
      ...(likeness
        ? {
            tp: allSplitsKnownAndValid ? totalTp : null,
            fn: allSplitsKnownAndValid ? totalFn : null,
            tn: allSplitsKnownAndValid ? totalTn : null,
            recall_ci: splitRecallCi,
            defect_items: activeDefectCount,
            min_defect_items: LIKENESS_MIN_DEFECT_ITEMS,
          }
        : {}),
      status: sampleInsufficient && allSplitsKnownAndValid
        ? STATUS_INSUFFICIENT_SAMPLE
        : allSplitsKnownAndValid && splits.every(p => results[p]?.status === 'trusted')
          ? 'trusted'
          : 'untrusted',
      covered_items: grades.flatMap(g => g.covered_items),
      recall: Math.min(...grades.map(g => g.recall ?? 0)),
      false_positive: Math.max(...grades.map(g => g.false_positive)),
    };
  }
  if (qwen) {
    const qwenValid = qwenHasValidCurrentGrade(entry[field][slot], s);
    const summary = likeness && qwenOnlySummary(entry, s, activeDefectCount);
    if (summary) Object.assign(entry, summary);
    else entry.status ??= 'untrusted';
    trust.suites[suite] = entry;
    writeTrust(libDir, trust);
    if (sampleInsufficient && qwenValid) {
      return {
        suite,
        route,
        ...routeEntry,
        rows,
        suite_status: STATUS_INSUFFICIENT_SAMPLE,
        suite_reason: insufficientSampleReason(activeDefectCount, qwenRecallCi(entry[field][slot], s)),
      };
    }
    const qualified = qualifiedQwen(entry[field][slot], s, suite);
    return { suite, route, ...routeEntry, rows, suite_status: qualified ? 'trusted' : 'untrusted',
      suite_reason: qualified ? null : qwenRequirement(s) };
  }
  const retired = summarizeRetiredItems(s);
  if (retired.length) entry.retired_items = retired;
  else delete entry.retired_items;
  const agg = recomputeVisionSuiteStatus(
    entry,
    { ...cfg, required_routes: routes },
    active.map(i => i.id),
    retired.map(i => i.id),
    { suite, activeDefectCount },
  );
  if (agg.status === 'trusted' && !qualifiedRoutes(entry, s, active, { suite })) {
    agg.status = 'untrusted';
    agg.reason = '双路模型必须独立且通过同一版本的所有分集';
  }
  entry.status = agg.status;
  entry.retest_reason = agg.status === 'trusted' ? null : agg.reason;
  entry.recall = agg.recall;
  entry.false_positive = agg.false_positive;
  entry.tested_at = gradedAt;
  if (likeness) {
    entry.recall_ci = sampleInsufficient && hasInvalidGrade(entry.by_route) ? null : pickSuiteRecallCi(entry.by_route);
    entry.defect_items = activeDefectCount;
    entry.min_defect_items = LIKENESS_MIN_DEFECT_ITEMS;
  }
  trust.suites[suite] = entry;
  writeTrust(libDir, trust);
  return { suite, route, ...routeEntry, rows, suite_status: entry.status, suite_reason: entry.retest_reason };
}

export function examStatus({ suite: suiteArg, env = process.env, configPath } = {}) {
  const suite = normalizeSuiteName(suiteArg);
  const libDir = resolveVideoLibraryDir({ env, configPath });
  const trust = readTrust(libDir);
  const entry = trust.suites?.[suite];
  if (!entry) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'NO_EXAM_RESULT', `考卷 ${suite} 还没有考试结果`);
  }
  const manifest = readManifest(libDir);
  const manifestSuite = manifest.suites?.[suite];
  const manifestRetired = summarizeRetiredItems(manifestSuite);
  const likeness = isLikenessSuite(suite);
  const activeDefectCount = likeness && manifestSuite ? countActiveDefectItems(manifestSuite) : null;
  const byModel = entry.by_model ? structuredClone(entry.by_model) : undefined;
  if (byModel?.[QWEN]) {
    if (likeness) {
      const qValid = qwenHasValidCurrentGrade(byModel[QWEN], manifestSuite);
      const qCi = qwenRecallCi(byModel[QWEN], manifestSuite);
      byModel[QWEN].recall_ci = qCi;
      byModel[QWEN].defect_items = activeDefectCount ?? qCi?.total ?? null;
      byModel[QWEN].min_defect_items = LIKENESS_MIN_DEFECT_ITEMS;
      if (!qualifiedQwen(byModel[QWEN], manifestSuite, suite)) {
        byModel[QWEN].status =
          activeDefectCount !== null && activeDefectCount < LIKENESS_MIN_DEFECT_ITEMS && qValid
            ? STATUS_INSUFFICIENT_SAMPLE
            : 'untrusted';
      }
    } else if (byModel[QWEN].packs && !qualifiedQwen(byModel[QWEN], manifestSuite, suite)) {
      byModel[QWEN].status = 'untrusted';
    }
  }
  const retiredItems = manifestRetired.length
    ? manifestRetired
    : (Array.isArray(entry.retired_items) ? entry.retired_items : []);
  let byRoute = entry.by_route;
  let status = entry.status;
  let reason = entry.retest_reason ?? null;
  let suiteRecallCi;
  let defectItems;
  if (likeness) {
    if (entry.by_route && typeof entry.by_route === 'object') {
      byRoute = Object.fromEntries(
        Object.entries(entry.by_route).map(([r, v]) => {
          const ci = routeRecallCi(v);
          const routeDefects = activeDefectCount ?? ci?.total ?? null;
          const underSample =
            activeDefectCount !== null
              ? activeDefectCount < LIKENESS_MIN_DEFECT_ITEMS
              : routeDefects !== null && routeDefects < LIKENESS_MIN_DEFECT_ITEMS;
          const nextStatus =
            underSample && isRouteEntryKnownAndValid(v) && !v?.stale_after_retire
              ? STATUS_INSUFFICIENT_SAMPLE
              : v?.status;
          const next = {
            ...v,
            status: nextStatus,
            recall_ci: ci,
            defect_items: routeDefects,
            min_defect_items: LIKENESS_MIN_DEFECT_ITEMS,
          };
          if (nextStatus === STATUS_INSUFFICIENT_SAMPLE && !next.note) {
            next.note = insufficientSampleReason(routeDefects ?? 0, ci);
          }
          return [r, next];
        }),
      );
    }
    const summary = qwenOnlySummary(entry, manifestSuite, activeDefectCount);
    suiteRecallCi = summary ? summary.recall_ci : pickSuiteRecallCi(byRoute);
    defectItems = activeDefectCount ?? suiteRecallCi?.total ?? null;
    const gradedRoutes = byRoute ? Object.values(byRoute) : [];
    const suiteUnderSample =
      activeDefectCount !== null
        ? activeDefectCount < LIKENESS_MIN_DEFECT_ITEMS
        : gradedRoutes.length > 0 &&
          gradedRoutes.some((g) => {
            const ci = routeRecallCi(g);
            return ci !== null && ci.total < LIKENESS_MIN_DEFECT_ITEMS;
          });
    const invalidGrade = suiteUnderSample && hasInvalidGrade(byRoute);
    if (invalidGrade) suiteRecallCi = null;
    if (summary) {
      status = summary.status;
      reason = status === STATUS_INSUFFICIENT_SAMPLE ? insufficientSampleReason(defectItems, suiteRecallCi) : null;
    } else if (status !== 'pending_retest' && suiteUnderSample && gradedRoutes.length) {
      if (invalidGrade) {
        status = 'untrusted';
        reason = INVALID_GRADE_REASON;
      } else {
        status = STATUS_INSUFFICIENT_SAMPLE;
        reason = insufficientSampleReason(defectItems ?? 0, suiteRecallCi);
      }
    }
  }
  const models = byRoute
    ? Object.fromEntries(Object.entries(byRoute).map(([r, v]) => [r, v.model_readback]))
    : undefined;
  const isVisionSuite = (entry.kind || suiteConfig(suite, manifestSuite).kind) === 'vision';
  const canaryHealth = isVisionSuite ? buildSuiteCanaryHealthSummary(libDir, suite, manifestSuite) : undefined;
  return {
    suite,
    status,
    kind: entry.kind,
    recall: entry.recall ?? null,
    ...(likeness
      ? {
          recall_ci: suiteRecallCi ?? null,
          defect_items: defectItems,
          min_defect_items: LIKENESS_MIN_DEFECT_ITEMS,
        }
      : {}),
    false_positive: entry.false_positive ?? null,
    margin_ratio: entry.margin_ratio ?? null,
    events_found: entry.events_found ?? null,
    tested_at: entry.tested_at ?? null,
    ...(reason ? { reason } : {}),
    ...(entry.pending_items?.length ? { pending_items: entry.pending_items } : {}),
    ...(retiredItems.length ? { retired_items: retiredItems } : {}),
    ...(entry.threshold !== undefined ? { threshold: entry.threshold } : {}),
    ...(models ? { models, by_route: byRoute } : {}),
    ...(byModel ? { by_model: byModel } : {}),
    ...(canaryHealth ? { canary_health: canaryHealth } : {}),
  };
}

// ---------------------------------------------------------------------------
// 漏检回灌
// ---------------------------------------------------------------------------

export function suiteForDefect(defect, film) {
  const raw = String(defect ?? '').trim();
  if (!raw) throw new VsError(EXIT_CODES.ERROR, 'MISSING_DEFECT', 'escape add 需要 --defect');
  const lower = raw.toLowerCase();
  if (lower === 'hands') return { suite: 'hands', defect: 'hands_count' };
  if (lower === 'grain') return { suite: 'grain', defect: 'grain' };
  if (lower === 'motion') return { suite: 'motion', defect: 'motion_distortion' };
  if (lower === 'likeness') return { suite: likenessSuiteForFilm(film), defect: 'character_drift' };
  const id = defectIdOf(raw);
  if (id === 'props_continuity') return { suite: 'props', defect: id };
  if (id === 'hands_count') return { suite: 'hands', defect: id };
  if (id === 'grain') return { suite: 'grain', defect: id };
  if (['flash', 'jump', 'motion_distortion', 'av_sync'].includes(id)) return { suite: 'motion', defect: id };
  if (id === 'character_drift') return { suite: likenessSuiteForFilm(film), defect: id };
  return { suite: safeSegment(id, '缺陷类型'), defect: id };
}

function extractFrame(videoAbs, frame, outPng) {
  runFfmpegCommand('ffmpeg', [
    '-v', 'error', '-xerror', '-i', videoAbs,
    '-vf', `select=eq(n\\,${frame})`, '-fps_mode', 'passthrough', '-frames:v', '1', '-y', outPng,
  ]);
  if (!existsSync(outPng)) {
    throw new VsError(EXIT_CODES.ERROR, 'FRAME_EXTRACT_FAILED', `抽不出第 ${frame} 帧：${videoAbs}`);
  }
}

// 动作类缺陷按帧号判卷，不带帧号的答案永远对不上
const FRAME_REQUIRED_DEFECTS = new Set(['flash', 'jump', 'motion_distortion']);

function safeExt(src, fallback) {
  const ext = extname(src).toLowerCase();
  return /^\.[a-z0-9]{1,8}$/.test(ext) ? ext : fallback;
}

// 新文件只用 O_EXCL|O_NOFOLLOW 创建：目标已存在（含悬空软链）一律失败，不跟着软链写到别处。
function writeExclusive(destAbs, buf) {
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);
  const fd = openSync(destAbs, flags, 0o644);
  try {
    writeFileSync(fd, buf);
  } catch (error) {
    rmSync(destAbs, { force: true });
    throw error;
  } finally {
    closeSync(fd);
  }
}

function lstatOrNull(p) {
  try {
    return lstatSync(p);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

// 回灌的题目文件只能落在 $LIB/assets/exam/<考卷>/ 里（按真实路径）。
function assertExamTarget(destAbs, suiteDir, libDir) {
  if (!isInsidePath(suiteDir, libDir) || !isInsidePath(destAbs, suiteDir)) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'ESCAPE_TARGET_OUTSIDE', `回灌文件必须写在资料库 assets/exam/<考卷>/ 里：${destAbs}`);
  }
}

// 先逐层检查，不让 realpath 把片内或库内的软链悄悄折叠。
function checkExamPath(root, path, kind = 'source') {
  const rel = relative(root, path);
  if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
    throw new VsError(3, 'EXAM_SOURCE_OUTSIDE', '来源须在片子目录内');
  }
  if (kind === 'source' && /^qc(?:[\\/]|$)/i.test(rel)) {
    throw new VsError(3, 'EXAM_SOURCE_FORBIDDEN', '不能从验片包取证');
  }
  let part = root;
  for (const name of ['', ...rel.split(sep)]) {
    part = join(part, name);
    if (lstatOrNull(part)?.isSymbolicLink()) {
      throw new VsError(3, kind === 'target' ? 'EXAM_TARGET_SYMLINK' : 'EXAM_SOURCE_SYMLINK', '考题路径不能经过软链');
    }
  }
  return rel.split(sep).join('/');
}

function signedReference(dir, payload, file, sha) {
  function lockedJson(path, hash) {
    if (!path || !hash) return null;
    const abs = resolve(dir, path);
    checkExamPath(dir, abs);
    if (!lstatOrNull(abs)?.isFile()) return null;
    const bytes = readFileSync(abs);
    return sha256Buffer(bytes) === hash ? JSON.parse(bytes) : null;
  }
  const files = payload.files ?? lockedJson(payload.request_file, payload.request_sha256)?.files ?? [];
  const hashOf = path => files.find(f => f.path === path)?.sha256;
  const matches = ref => (ref?.file ?? ref?.path) === file && ref.sha256 === sha;
  const hasRef = doc => doc?.approved_refs?.some(matches) ||
    doc?.characters?.some(c => c.refs?.some(matches) || c.approved_refs?.some(matches));
  if (hashOf(file)) return hashOf(file) === sha;
  const production = payload.production;
  if (hasRef(production)) return true;
  const style = production?.style;
  if (style && (hashOf('film.json') || (payload.scope_sha256 && computeScope(dir).scope_sha256 === payload.scope_sha256))) {
    for (const key of ['anchor', 'overload']) {
      const image = style[key + '_image'];
      if (matches(image)) return true;
      if (image === file) {
        const hash = style[key + '_sha256'] ?? style[key + '_image_sha256'];
        if (hash) return hash === sha;
      }
    }
  }
  const marker = lockedJson('legacy-migration.json', hashOf('legacy-migration.json'));
  const revisions = marker?.revisions ?? [];
  const bibleHash = hashOf('bible.json') ??
    revisions.findLast(r => r.updated_files?.bible_sha256)?.updated_files.bible_sha256;
  if (hasRef(lockedJson('bible.json', bibleHash))) return true;
  const board = (revisions.findLast(r => r.sources?.board) ?? marker)?.sources?.board;
  if (!board?.approved_sha256 || basename(dirname(file)) !== 'board') return false;
  const approved = lockedJson(join(dirname(dirname(file)), 'approved.json'), board.approved_sha256);
  return approved?.frames?.data?.some(frame => frame.images?.some(image =>
    image.final === true && image.sha256 === sha && image.file === basename(file)));
}

function examImage(abs, crop) {
  const bytes = readFileSync(abs);
  // loadImage 也能取视频首帧。只接受静态图像容器，避免把视频原样入库。
  const header = bytes.toString('latin1', 0, 12);
  if (!/^(?:\x89PNG\r\n\x1a\n|\xff\xd8\xff|RIFF[\s\S]{4}WEBP|GIF8|BM|II\x2a\x00|MM\x00\x2a)/.test(header)) {
    throw new VsError(2, 'INVALID_IMAGE', '需要可解码的图片');
  }
  let image;
  try {
    image = loadImage(abs);
  } catch {
    throw new VsError(2, 'INVALID_IMAGE', '图片解码失败');
  }
  const sha256 = sha256Buffer(bytes);
  if (crop === undefined) return { bytes, sha256 };
  const box = typeof crop === 'string' && /^\d+,\d+,\d+,\d+$/.test(crop) ? crop.split(',').map(Number) : [];
  const [x, y, w, h] = box;
  if (!w || !h || x + w > image.width || y + h > image.height) {
    throw new VsError(2, 'INVALID_CROP', '裁剪框须为图内 x,y,w,h，宽高为正整数');
  }
  const cropped = encodePng(loadImage(abs, { crop: { x, y, w, h } }));
  if (sha256File(abs) !== sha256) throw new VsError(3, 'EXAM_SOURCE_CHANGED', '裁剪期间原图已变化');
  return { bytes: cropped, sha256, crop: box };
}

function storeExamItem(libDir, suite, item, bytes) {
  const paths = libPaths(libDir);
  const dest = join(libDir, item.file);
  const suiteDir = join(paths.examAssets, suite);
  for (const path of [paths.manifest, paths.trust, dest]) checkExamPath(libDir, path, 'target');
  assertExamTarget(dest, suiteDir, libDir);
  const data = join(libDir, 'data');
  mkdirSync(data, { recursive: true });
  const lock = join(data, '.exam-add.lock');
  mkdirSync(lock);
  try {
    const manifest = readManifest(libDir);
    const entry = manifest.suites[suite] ??= { ...suiteConfig(suite), items: [] };
    if (entry.items.some(i => i.id === item.id) || lstatOrNull(dest)) {
      throw new VsError(3, 'EXAM_ITEM_EXISTS', '题号或文件已存在');
    }
    if (activeItems(entry).some(i => i.sha256 === item.sha256)) {
      throw new VsError(3, 'EXAM_DUPLICATE_CONTENT', '同考卷已有相同内容');
    }
    entry.items.push(item);
    const trust = readTrust(libDir);
    const previous = trust.suites[suite];
    const nextManifest = join(lock, 'manifest');
    const nextTrust = join(lock, 'trust');
    writeJson(nextManifest, manifest);
    const backupTrust = join(lock, 'previous');
    if (previous) {
      writeFileSync(backupTrust, readFileSync(paths.trust));
      Object.assign(previous, { status: 'pending_retest', retest_reason: '考卷新增题目，要重考', pending_since: item.source.added_at });
      writeJson(nextTrust, trust);
    }
    mkdirSync(suiteDir, { recursive: true });
    checkExamPath(libDir, dest, 'target');
    assertExamTarget(dest, suiteDir, libDir);
    writeExclusive(dest, bytes);
    // 先撤销旧成绩，最后发布清单。中断时不能让旧成绩覆盖新题。
    let changedTrust = false;
    try {
      if (previous) {
        renameSync(nextTrust, paths.trust);
        changedTrust = true;
      }
      renameSync(nextManifest, paths.manifest);
    } catch (error) {
      rmSync(dest);
      if (changedTrust) renameSync(backupTrust, paths.trust);
      throw error;
    }
  } finally {
    rmSync(lock, { recursive: true });
  }
}

export function addExamItem({ suite: raw, filmDir, file, id, hasDefect, basis, crop, character, note, env = process.env, configPath }) {
  if (typeof raw !== 'string' || !/^likeness-.+/s.test(raw.trim())) {
    throw new VsError(3, 'UNSUPPORTED_EXAM_ADD_SUITE', '仅支持 likeness-<系列>');
  }
  const suite = normalizeSuiteName(raw);
  if (!['true', 'false'].includes(hasDefect)) throw new VsError(2, 'INVALID_HAS_DEFECT', '标签须为 true 或 false');
  if (typeof id !== 'string' || !SAFE_NAME.test(id) || id === '.' || id.includes('..')) {
    throw new VsError(2, 'INVALID_ID', '请提供安全的单层题号');
  }
  if (![filmDir, file, basis].every(v => typeof v === 'string' && v.trim())) {
    throw new VsError(2, 'MISSING_FLAG_VALUE', '须提供片子、图片和依据');
  }
  const dir = resolve(filmDir);
  const abs = resolve(dir, file);
  if (hasDefect === 'false' && basename(dirname(abs)) === 'board' && !isInsidePath(abs, dir)) {
    throw new VsError(3, 'UNAPPROVED_POSITIVE_SOURCE', '定稿分镜须在片子目录内');
  }
  const rel = checkExamPath(dir, abs);
  if (!lstatOrNull(abs)?.isFile()) throw new VsError(2, 'INVALID_IMAGE', '来源须为常规文件');
  const film = readFilm(dir);
  if (likenessSuiteForFilm(film) !== suite) throw new VsError(3, 'SERIES_MISMATCH', '考卷与片子系列不符');
  const libDir = resolveVideoLibraryDir({ env, configPath });
  if (isInsidePath(libDir, dir)) throw new VsError(3, 'EXAM_LIBRARY_IN_FILM', '不能在片内建考卷库');
  const drift = hasDefect === 'true';
  let gate;
  try {
    gate = verifyGate(dir, 'g0', { env, configPath });
  } catch (error) {
    if (!drift && error.details?.reason === 'FINGERPRINT_MISMATCH' && error.message.endsWith('：' + rel)) {
      throw new VsError(3, 'UNAPPROVED_POSITIVE_SOURCE', '已签设定图指纹不符');
    }
    throw new VsError(3, 'G0_NOT_APPROVED', '关卡 0 未通过验签');
  }
  if (gate.decision !== 'pass') throw new VsError(3, 'G0_NOT_APPROVED', '关卡 0 未通过');
  const image = examImage(abs, crop);
  const source = {
    type: drift ? 'ruling_drift' : 'g0_reference', film: film.codename, file: rel, sha256: image.sha256,
    basis, character, note, crop: image.crop, added_at: new Date().toISOString(),
  };
  if (!drift) {
    if (!signedReference(dir, gate.payload, rel, image.sha256)) {
      throw new VsError(3, 'UNAPPROVED_POSITIVE_SOURCE', '图片路径和指纹须匹配已签设定');
    }
    source.approval = gate.approval_file;
    source.approval_sha256 = sha256File(resolve(dir, gate.approval_file));
  } else {
    // 裁定编号也可能含斜杠或版本号。已有文件或明确的文件路径才按文件取证。
    const path = resolve(dir, basis);
    checkExamPath(dir, path, 'basis');
    const stat = lstatOrNull(path);
    if (stat || isAbsolute(basis) || /^\.{1,2}[\\/]|\.(?:md|txt|jsonl?|ya?ml|csv|pdf|html?)$/i.test(basis)) {
      if (!stat?.isFile()) throw new VsError(2, 'INVALID_BASIS', '依据须为可读片内文件');
      source.basis_sha256 = sha256File(path);
    }
  }
  const ext = image.crop ? '.png' : safeExt(abs, '.png');
  const item = {
    id, file: 'assets/exam/' + suite + '/' + id + ext, sha256: sha256Buffer(image.bytes),
    answer: { has_defect: drift, defect: 'character_drift' }, source,
  };
  storeExamItem(libDir, suite, item, image.bytes);
  return { ok: true, suite, ...item };
}

function readEscapeContent(src, suite, frameNo) {
  if (suite !== 'motion' && frameNo !== null) {
    const tmp = mkdtempSync(join(tmpdir(), 'vs-escape-'));
    try {
      const png = join(tmp, 'frame.png');
      extractFrame(src, frameNo, png);
      return { buf: readFileSync(png), ext: '.png' };
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
  return { buf: readFileSync(src), ext: safeExt(src, suite === 'motion' ? '.mp4' : '.png') };
}

// 同一题再被登记漏检：以用户这次的原话为准改答案，旧答案进 history。
function mergeEscapeAnswer(item, suite, defectId, frameNo) {
  const old = item.answer && typeof item.answer === 'object' ? item.answer : {};
  if (suite === 'motion') {
    const defects = Array.isArray(old.defects) ? old.defects : [];
    const hit = defects.some((d) => d?.type === defectId && (frameNo === null ? d.frame === undefined : Number(d.frame) === frameNo));
    if (hit) return null;
    return { ...old, defects: [...defects, { type: defectId, ...(frameNo !== null ? { frame: frameNo } : {}) }], events: Array.isArray(old.events) ? old.events : [] };
  }
  if (old.has_defect === true && old.defect === defectId) return null;
  return { ...old, has_defect: true, defect: defectId };
}

export function escapeAdd({ filmDir, shotId, file, frame, character, defect, words, env = process.env, configPath } = {}) {
  if (!filmDir || !shotId || !file) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_ARGS', 'escape add 需要 --film、--shot、--file');
  }
  if (!words || !String(words).trim()) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_WORDS', 'escape add 需要 --words "<用户原话>"');
  }
  const dir = resolve(filmDir);
  const film = readFilm(dir);
  const shot = safeSegment(shotId, '镜头号');
  const shotObj = findShot(readShots(dir), shot);
  const src = resolve(file);
  if (!existsSync(src)) throw new VsError(EXIT_CODES.ERROR, 'FILE_NOT_FOUND', `找不到文件：${src}`);
  const frameNo = frame === undefined || frame === null || frame === '' ? null : Number(frame);
  if (frameNo !== null && (!Number.isInteger(frameNo) || frameNo < 0)) {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_FRAME', `--frame 必须是非负整数：${frame}`);
  }
  const { suite, defect: defectId } = suiteForDefect(defect, film);
  let resolvedEscapeChar = null;
  if (suite.startsWith('likeness-')) {
    if (typeof character === 'string' && character.trim()) {
      resolvedEscapeChar = resolveFilmCharacter(dir, character.trim(), { film, env, configPath });
    } else if (Array.isArray(shotObj.characters) && shotObj.characters.length > 0) {
      const unique = [];
      const seen = new Set();
      for (const rawChar of shotObj.characters) {
        const c = resolveFilmCharacter(dir, rawChar, { film, env, configPath });
        if (!seen.has(c.id)) {
          seen.add(c.id);
          unique.push(c);
        }
      }
      if (unique.length === 1) {
        resolvedEscapeChar = unique[0];
      } else {
        throw new VsError(
          EXIT_CODES.RULE_REJECTED,
          'MISSING_ITEM_CHARACTER',
          `镜头 ${shot} 有多个角色，likeness 漏检回灌须用 --character 指定目标角色`,
          { shot, characters: unique },
        );
      }
    } else {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'MISSING_ITEM_CHARACTER',
        `likeness 漏检回灌须明确目标角色：请在 shots.json 镜头 ${shot} 写唯一 characters，或传 --character <角色>`,
        { shot },
      );
    }
  }
  if (suite === 'motion' && FRAME_REQUIRED_DEFECTS.has(defectId) && frameNo === null) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_FRAME', `动作类缺陷 ${defectId} 要带 --frame <缺陷帧号>，不然考卷判不了`);
  }
  const libDir = resolveVideoLibraryDir({ env, configPath });
  const paths = libPaths(libDir);
  const manifest = readManifest(libDir);
  const existing = manifest.suites[suite];
  if (existing?.pair_version || Object.hasOwn(patterns, suite)) {
    throw new VsError(3, 'PAIR_REQUIRED', '专项卷不能单题回灌，请按同一分集的一对基准图和缺陷图登记：' + suite);
  }
  const cfg = suiteConfig(suite, existing || {});
  const srcSha = sha256File(src);
  const stamp = new Date().toISOString();
  const day = stamp.slice(0, 10).replace(/-/g, '');
  const wordsText = String(words).trim();

  // 先算出要进考卷的内容和 sha256，再决定是新题还是已有题
  const { buf, ext } = readEscapeContent(src, suite, frameNo);
  const contentSha = sha256Buffer(buf);
  const suiteEntry = existing || { kind: cfg.kind, defect: cfg.defect, ...(cfg.required_routes ? { required_routes: cfg.required_routes } : {}), items: [] };
  if (!Array.isArray(suiteEntry.items)) suiteEntry.items = [];
  const already = suiteEntry.items.find((i) => !isItemRetired(i) && String(i.sha256 || '').toLowerCase() === contentSha);
  const sourceInfo = {
    type: 'escape',
    film: film.codename || basename(dir),
    shot,
    ...(resolvedEscapeChar ? { character: resolvedEscapeChar.id } : {}),
    ...(frameNo !== null ? { frame: frameNo } : {}),
    source_sha256: srcSha,
    words: wordsText,
    added_at: stamp,
  };

  let itemId;
  let relFile;
  let answerChanged = false;
  if (already) {
    itemId = already.id;
    relFile = already.file;
    const next = mergeEscapeAnswer(already, suite, defectId, frameNo);
    if (next) {
      already.history = [...(Array.isArray(already.history) ? already.history : []), { at: stamp, answer: already.answer ?? null, changed_by: 'escape', words: wordsText }];
      already.answer = next;
      answerChanged = true;
    }
    already.escapes = [...(Array.isArray(already.escapes) ? already.escapes : []), sourceInfo];
  } else {
    const suiteDir = join(paths.examAssets, suite);
    const destAbs = join(suiteDir, `escape-${day}-${shot}${suite !== 'motion' && frameNo !== null ? `-f${frameNo}` : ''}-${contentSha.slice(0, 8)}${ext}`);
    assertExamTarget(destAbs, suiteDir, libDir);
    mkdirSync(suiteDir, { recursive: true });
    assertExamTarget(destAbs, suiteDir, libDir);
    const st = lstatOrNull(destAbs);
    if (st?.isSymbolicLink()) {
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'ESCAPE_TARGET_SYMLINK', `回灌目标是软链，拒绝写入：${destAbs}`);
    }
    if (st) {
      if (!st.isFile() || sha256File(destAbs) !== contentSha) {
        throw new VsError(EXIT_CODES.RULE_REJECTED, 'ESCAPE_TARGET_EXISTS', `回灌目标已有别的文件：${destAbs}`);
      }
    } else {
      writeExclusive(destAbs, buf);
    }
    relFile = relative(libDir, destAbs).split(sep).join('/');
    itemId = `${suite}-escape-${day}-${String(suiteEntry.items.length + 1).padStart(2, '0')}`;
    const answer = suite === 'motion'
      ? { defects: [{ type: defectId, ...(frameNo !== null ? { frame: frameNo } : {}) }], events: [] }
      : { has_defect: true, defect: defectId };
    suiteEntry.items.push({ id: itemId, file: relFile, sha256: contentSha, answer, source: sourceInfo });
    answerChanged = true;
  }
  manifest.suites[suite] = suiteEntry;
  writeManifest(libDir, manifest);

  const line = {
    at: stamp,
    film: sourceInfo.film,
    shot,
    file: relFile,
    sha256: contentSha,
    ...(frameNo !== null ? { frame: frameNo } : {}),
    defect: defectId,
    suite,
    exam_item: itemId,
    duplicate: Boolean(already),
    answer_changed: answerChanged,
    words: wordsText,
  };
  mkdirSync(resolve(paths.escapes, '..'), { recursive: true });
  appendFileSync(paths.escapes, `${JSON.stringify(line)}\n`, 'utf8');

  const trust = readTrust(libDir);
  const prev = trust.suites[suite] || { kind: cfg.kind };
  // 看图题：这道题答案变了，各路由之前的成绩不再覆盖它，要重考
  const byRoute = prev.by_route
    ? Object.fromEntries(Object.entries(prev.by_route).map(([r, v]) => [r, { ...v, covered_items: (v.covered_items || []).filter((id) => id !== itemId) }]))
    : undefined;
  trust.suites[suite] = {
    ...prev,
    kind: prev.kind || cfg.kind,
    ...(byRoute ? { by_route: byRoute } : {}),
    status: 'pending_retest',
    retest_reason: `漏检回灌：${shot} ${defectId}（${stamp}），要重考`,
    pending_since: stamp,
  };
  writeTrust(libDir, trust);
  return {
    ok: true,
    suite,
    exam_item: itemId,
    file: relFile,
    sha256: contentSha,
    status: 'pending_retest',
    escape: line,
    duplicate: Boolean(already),
    answer_changed: answerChanged,
  };
}

// 三幅相邻画面横排。每对只改变中间一幅，基准与缺陷使用同一套几何参数。
const patterns = {
  typography: ['typo', 'missing', 'overflow', 'blink'],
  props: ['handle', 'notch', 'pattern'],
  spatial: ['occlusion', 'light', 'perspective'],
};
const splits = ['calibration', 'holdout'];
const routes = ['video-qc', 'video-qc-b'];

function renderTriptych(name, pattern, variant, inject) {
  const bg = 238 - variant * 5;
  const img = createImage(768, 256, bg);
  for (let frame = 0; frame < 3; frame++) {
    const fault = inject && frame === 1 ? pattern : null;
    function rect(x, y, w, h, tone = 32) {
      for (let j = y; j < y + h; j++) {
        const offset = (j * img.width + frame * 256 + x) * 3;
        img.data.fill(tone, offset, offset + 3 * w);
      }
    }
    rect(0, 0, 2, 256);
    const dx = variant * 3;
    if (name === 'typography') {
      // 自绘七段字。两侧细线界定安全区。
      rect(24, 20, 1, 216, 132);
      rect(232, 20, 1, 216, 132);
      if (fault === 'blink') continue;
      const segments = [[0,0,32,5],[27,0,5,35],[27,35,5,35],[0,65,32,5],[0,35,5,35],[0,0,5,35],[0,32,32,5]];
      const digits = ['012345', '12', '01643', '01623', '5612', '05623', '056234', '012', '0123456', '012356'];
      for (const [i, digit] of [2, variant, 8].entries()) {
        if (fault === 'missing' && i === 1) continue;
        for (const seg of digits[fault === 'typo' && i === 2 ? 9 : digit]) {
          const [x,y,w,h] = segments[seg];
          rect((fault === 'overflow' ? 110 : 56) + 54*i + x, 84 + dx + y, w, h);
        }
      }
    } else if (name === 'props') {
      if (fault !== 'handle') {
        rect(165, 94, 48, 64);
        rect(165, 104, 38, 44, bg);
      }
      rect(60, 68, 116, 126, 84 + dx);
      rect(fault === 'notch' ? 146 - dx : 78 + dx, 68, 12, 9, bg);
      for (let x = 60; x < 176; x++) {
        const shift = fault === 'pattern' && x > 118 ? 12 : 0;
        rect(x, 128 + shift + Math.round(7*Math.sin((x+dx)/6)), 1, 5, 237);
      }
    } else {
      rect(80, 32, 96, 148, 90);
      rect(89, 40, 78, 140, bg);
      rect(148, 40, 19, 140, 116);
      for (let y = 0; y < 76; y++) {
        rect(80-y, 180+y, 3, 1);
        rect(176+(fault === 'perspective' ? -y : y), 180+y, 3, 1);
      }
      for (const x of [106, 134]) {
        rect(x, 110-dx, 12, 69+dx);
        rect(fault === 'light' && x === 134 ? x-20 : x, 179, 26, 6, 138);
      }
      if (fault === 'occlusion') rect(134, 110-dx, 24, 12);
    }
  }
  return encodePng(img);
}

export function generateExam({ suite, env }) {
  if (!Object.hasOwn(patterns, suite)) throw new VsError(3, 'UNSUPPORTED_SUITE', '仅生成 typography、props 或 spatial');
  const lib = resolveVideoLibraryDir({ env });
  const manifest = readManifest(lib);
  if (manifest.suites[suite]) throw new VsError(3, 'SUITE_EXISTS', '已有考卷，不能覆盖');
  const items = [];
  const dir = join(libPaths(lib).examAssets, suite);
  mkdirSync(dir, { recursive: true });
  for (const split of splits) {
    for (const [index, pattern] of patterns[suite].entries()) {
      const pair = [suite, split, index].join('-');
      for (const has_defect of [false, true]) {
        const buf = renderTriptych(suite, pattern, index + 4*splits.indexOf(split), has_defect);
        const sha256 = sha256Buffer(buf);
        const id = sha256.slice(0, 24);
        const file = 'assets/exam/' + suite + '/' + id + '.png';
        const dest = join(lib, file);
        assertExamTarget(dest, dir, lib);
        writeExclusive(dest, buf);
        items.push({ id, file, sha256, pair, split, source: { type: 'synthetic', version: 1 }, answer: { has_defect, pattern } });
      }
    }
  }
  manifest.suites[suite] = { pair_version: 1, ...suiteConfig(suite), items };
  writeManifest(lib, manifest);
  return { suite, items: items.length, pairs: items.length/2 };
}

function independent(a, b) {
  const ids = [a, b].map(readbackName);
  return ids.every(isReadbackKnown) && normalizeModel(ids[0]) !== normalizeModel(ids[1]);
}

export function isItemRetired(item) {
  return item?.status === 'retired' || Boolean(item?.retired);
}

function summarizeRetiredItems(suite) {
  const items = Array.isArray(suite?.items) ? suite.items : [];
  return items
    .filter((i) => isItemRetired(i))
    .map((i) => ({
      id: i.id,
      at: i.retired?.at ?? null,
      reason: i.retired?.reason ?? null,
      basis: i.retired?.basis ?? null,
      basis_sha256: i.retired?.basis_sha256 ?? null,
    }));
}

export function retireExamItem({ suite: raw, item, reason, basis, env = process.env, configPath } = {}) {
  if (typeof raw !== 'string' || !/^likeness-.+/s.test(raw.trim())) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'UNSUPPORTED_EXAM_RETIRE_SUITE', 'exam retire 仅支持 likeness-<系列>');
  }
  const suite = normalizeSuiteName(raw);
  const itemId = typeof item === 'string' ? item.trim() : '';
  if (!itemId) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'MISSING_RETIRE_ITEM', 'exam retire 需要 --item <题号>');
  }
  const reasonText = typeof reason === 'string' ? reason.trim() : '';
  if (!reasonText) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'MISSING_RETIRE_REASON', 'exam retire 需要非空 --reason <原因>');
  }
  const basisRaw = typeof basis === 'string' ? basis.trim() : '';
  if (!basisRaw) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'MISSING_RETIRE_BASIS', 'exam retire 需要 --basis <依据文件>');
  }
  const basisAbs = resolve(basisRaw);
  const basisStat = lstatOrNull(basisAbs);
  if (!basisStat || basisStat.isSymbolicLink() || !basisStat.isFile()) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'RETIRE_BASIS_NOT_FOUND', `撤题依据文件不存在或不是常规文件：${basisRaw}`);
  }
  let basisBytes;
  try {
    basisBytes = readFileSync(basisAbs);
  } catch (error) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'RETIRE_BASIS_UNREADABLE', `撤题依据文件不可读：${basisRaw}（${error.message}）`);
  }
  const basisSha = sha256Buffer(basisBytes);

  const libDir = resolveVideoLibraryDir({ env, configPath });
  const paths = libPaths(libDir);
  for (const path of [paths.manifest, paths.trust]) checkExamPath(libDir, path, 'target');
  if (!existsSync(paths.manifest)) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'EXAM_ITEM_NOT_FOUND', `考卷清单里没有考卷：${suite}`);
  }

  const data = join(libDir, 'data');
  const lock = join(data, '.exam-add.lock');
  mkdirSync(lock);
  try {
    const manifest = readManifest(libDir);
    const s = manifest.suites?.[suite];
    if (!s || !Array.isArray(s.items) || s.items.length === 0) {
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'EXAM_ITEM_NOT_FOUND', `考卷清单里没有考卷：${suite}`);
    }
    const target = s.items.find((i) => i.id === itemId);
    if (!target) {
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'EXAM_ITEM_NOT_FOUND', `考卷 ${suite} 中不存在题号：${itemId}`);
    }
    if (isItemRetired(target)) {
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'EXAM_ITEM_ALREADY_RETIRED', `考题 ${itemId} 已经撤下，不能重复撤下`);
    }
    if (target.status === 'quarantined') {
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'EXAM_ITEM_QUARANTINED', `考题 ${itemId} 已由复标封存，不能按撤题处理`);
    }

    const retiredAt = new Date().toISOString();
    const retiredRecord = {
      at: retiredAt,
      reason: reasonText,
      basis: basisRaw,
      basis_sha256: basisSha,
    };
    target.status = 'retired';
    target.retired = retiredRecord;

    const cfg = suiteConfig(suite, s);
    const trust = readTrust(libDir);
    const prev = trust.suites[suite] || { kind: cfg.kind };
    const byRoute = prev.by_route
      ? Object.fromEntries(
          Object.entries(prev.by_route).map(([r, v]) => [r, { ...v, stale_after_retire: true }]),
        )
      : undefined;
    const retiredItems = summarizeRetiredItems(s);
    trust.suites[suite] = {
      ...prev,
      kind: prev.kind || cfg.kind,
      ...(byRoute ? { by_route: byRoute } : {}),
      status: 'pending_retest',
      retest_reason: `考卷撤下题目（${itemId}），要重考`,
      pending_since: retiredAt,
      retired_items: retiredItems,
    };

    const nextManifest = join(lock, 'manifest');
    const nextTrust = join(lock, 'trust');
    const backupTrust = join(lock, 'previous');
    const trustExisted = existsSync(paths.trust);
    if (trustExisted) writeFileSync(backupTrust, readFileSync(paths.trust));
    writeJson(nextTrust, { ...trust, schema: 1, updated_at: retiredAt });
    writeJson(nextManifest, manifest);

    let changedTrust = false;
    try {
      renameSync(nextTrust, paths.trust);
      changedTrust = true;
      renameSync(nextManifest, paths.manifest);
    } catch (error) {
      if (changedTrust) {
        if (trustExisted) renameSync(backupTrust, paths.trust);
        else rmSync(paths.trust, { force: true });
      }
      throw error;
    }

    return {
      ok: true,
      suite,
      item: itemId,
      status: 'retired',
      retired: retiredRecord,
      suite_status: 'pending_retest',
      active_items: activeItems(s).length,
      retired_items: retiredItems,
    };
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

export function relabelExam({ suite: suiteArg, item, reviews, env }) {
  const suite = normalizeSuiteName(suiteArg);
  const lib = resolveVideoLibraryDir({ env });
  const labels = readJsonFile(reviews, '双路复标记录');
  return withCanaryHealthLock(lib, (assertLockOwner) => {
    const manifest = readManifest(lib);
    const s = getSuite(manifest, suite);
    const target = s.items.find(i => i.id === item);
    if (!target || target.status === 'quarantined' || isItemRetired(target) || !target.sha256)
      throw new VsError(3, 'BAD_REVIEW_TARGET', '题目不存在、已封存、已撤下或没有指纹');
    verifyItemFiles(lib, suite, { items: [target] });
    if (!Array.isArray(labels) || labels.length !== 2 ||
        !routes.every(r => labels.some(l => l?.route === r)) ||
        !independent(labels[0].model, labels[1].model) ||
        labels.some(l => l.sha256 !== target.sha256 || typeof l.has_defect !== 'boolean' ||
          (suite === 'hands' && typeof l.visible_roots !== 'boolean'))) {
      throw new VsError(3, 'BAD_REVIEWS', '须有指纹一致、模型与路由独立的两份复标，手部须标明指根可辨性');
    }
    const hasHealthFile = existsSync(libPaths(lib).canaryHealth);
    const prevHealthRaw = hasHealthFile ? readFileSync(libPaths(lib).canaryHealth, 'utf8') : null;
    const health = hasHealthFile ? readCanaryHealth(lib) : null;
    const quarantine = labels.some(l => l.has_defect !== target.answer?.has_defect ||
      (suite === 'hands' && !l.visible_roots));
    const reviewedAt = new Date().toISOString();
    assertLockOwner();
    const healthUpdated = health
      ? applyRelabelToCanaryHealthData(lib, health, suite, item, { quarantine, at: reviewedAt })
      : false;
    try {
      target.reviews = [...(target.reviews || []), { at: reviewedAt, labels }];
      target.status = quarantine ? 'quarantined' : 'active';
      writeManifest(lib, manifest);
    } catch (manifestErr) {
      if (healthUpdated && prevHealthRaw !== null) {
        try { writeFileSync(libPaths(lib).canaryHealth, prevHealthRaw, 'utf8'); } catch { /* 保留原错 */ }
      }
      throw manifestErr;
    }
    return { suite, item, status: target.status };
  });
}

export function activeItems(s) {
  const items = s.items.filter(i => i.status !== 'quarantined' && !isItemRetired(i));
  if (!s.pair_version) return items;
  const paused = new Set(s.items.filter(i => i.status === 'quarantined' || isItemRetired(i)).map(i => i.pair));
  const active = items.filter(i => !paused.has(i.pair));
  const pairs = new Map();
  const hashes = new Set();
  for (const i of active) {
    if (s.pair_version !== 1 || !i.pair || !splits.includes(i.split) || !/^[a-f0-9]{64}$/.test(i.sha256) ||
        hashes.has(i.sha256) || typeof i.answer?.has_defect !== 'boolean' ||
        !(i.source?.type === 'synthetic' || (i.source?.type === 'licensed' && i.source.license)))
      throw new VsError(3, 'BAD_PAIR', '题目缺少版本、独立指纹、来源授权、分集或标签');
    hashes.add(i.sha256);
    if (!pairs.has(i.pair)) pairs.set(i.pair, []);
    pairs.get(i.pair).push(i);
  }
  for (const pair of pairs.values()) {
    const [a,b] = pair;
    if (pair.length !== 2 || a.split !== b.split || a.answer.has_defect === b.answer.has_defect)
      throw new VsError(3, 'BAD_PAIR', '同一配对须在同一分集且一正一负');
  }
  return active;
}

function bankHash(active) {
  return sha256Buffer(Buffer.from(JSON.stringify(active.map(i => [i.id,i.sha256,i.pair,i.split,i.answer]))));
}

export function qualifiedRoutes(entry, s, active, { modern = false, suite = null } = {}) {
  if (!active.length) return false;
  if ((suite ? isLikenessSuite(suite) : s?.defect === 'character_drift') &&
      countActiveDefectItems(active) < LIKENESS_MIN_DEFECT_ITEMS) return false;
  const retiredIds = new Set((s?.items || []).filter(isItemRetired).map(i => i.id));
  const grades = (modern ? ['video-qc-b'] : routes).map(r => entry?.by_route?.[r]);
  return grades.every(g => g?.status === 'trusted' && !g.stale_after_retire && g.recall === 1 && g.false_positive <= 1 &&
    active.every(i => g.covered_items?.includes(i.id)) &&
    !(g.covered_items || []).some(id => retiredIds.has(id)) &&
    (!s.pair_version || (g.bank === bankHash(active) && splits.every(p => g.splits?.[p]?.status === 'trusted')))) &&
    (modern ? active.length > 0 && readbackName(grades[0].model_readback) === 'muse-ember-1.1'
      : independent(...grades.map(g => g.model_readback)));
}

// 只读按路由核对考卷可信状态，复用 resolveTrustForCheck / qualifiedRoutes 现有判据。
export function evaluateSuiteRouteTrust(
  libDir,
  suiteArg,
  { requiredRoutes, modern = false, trust, manifest, qwenSeats = new Map(), allowSameModel = false } = {},
) {
  const suite = normalizeSuiteName(suiteArg);
  const trustState = trust ?? readTrust(libDir);
  const manifestState = manifest ?? readManifest(libDir);
  const rawEntry = trustState?.suites?.[suite] || null;
  const manifestSuite = manifestState?.suites?.[suite] || null;
  const cfg = suiteConfig(suite, manifestSuite || {});
  const targetRoutes =
    Array.isArray(requiredRoutes) && requiredRoutes.length > 0
      ? [...new Set(requiredRoutes)]
      : modern
        ? ['video-qc-b']
        : cfg.required_routes || ['video-qc'];

  let active = [];
  let retiredIds = new Set();
  if (manifestSuite) {
    try {
      active = activeItems(manifestSuite);
      retiredIds = new Set((manifestSuite.items || []).filter(isItemRetired).map((i) => i.id));
    } catch (error) {
      const code = error instanceof VsError ? error.ruleCode : 'BAD_PAIR';
      const reason = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        suite,
        modern,
        required_routes: targetRoutes,
        suite_status: rawEntry?.status ?? 'untrusted',
        routes: targetRoutes.map((route) => ({
          route,
          status: 'untrusted',
          model_readback: rawEntry?.by_route?.[route]?.model_readback ?? null,
          code,
          reason,
        })),
      };
    }
  }

  const normalizedEntry = rawEntry && !rawEntry.kind ? { ...rawEntry, kind: cfg.kind } : rawEntry;
  const normalizedTrust = normalizedEntry
    ? { ...trustState, suites: { ...(trustState?.suites || {}), [suite]: normalizedEntry } }
    : trustState;
  const likeness = isLikenessSuite(suite);
  const activeDefectCount = likeness && manifestSuite ? active.filter((i) => i.answer?.has_defect === true).length : null;
  const withLikenessMeta = (obj, byRouteObj, explicitCi = undefined) => {
    if (!likeness) return obj;
    const ci = explicitCi !== undefined ? explicitCi : routeRecallCi(byRouteObj);
    const routeDefects = activeDefectCount ?? ci?.total ?? null;
    return {
      ...obj,
      recall_ci: ci,
      defect_items: routeDefects,
      min_defect_items: LIKENESS_MIN_DEFECT_ITEMS,
    };
  };

  const withQwen = !modern && targetRoutes.some(route => qwenSeats.has(route));
  const routeResults = targetRoutes.map((route) => {
    if (withQwen && qwenSeats.has(route)) {
      const qwenEntry = normalizedEntry?.by_model?.[QWEN];
      const qCi = likeness ? qwenRecallCi(qwenEntry, manifestSuite) : null;
      const checked = resolveTrustForCheck(normalizedTrust, suite, {
        route, modelReadback: QWEN, withQwen, manifestSuite,
      });
      if (checked.status === STATUS_INSUFFICIENT_SAMPLE) {
        return withLikenessMeta(
          {
            route,
            model_readback: QWEN,
            status: STATUS_INSUFFICIENT_SAMPLE,
            code: 'EXAM_INSUFFICIENT_SAMPLE',
            reason: checked.reason,
          },
          null,
          qCi,
        );
      }
      const trusted = Boolean(manifestSuite && qwenEntry && checked.status === 'trusted');
      return withLikenessMeta(
        {
          route, model_readback: QWEN, status: trusted ? 'trusted' : 'untrusted',
          code: trusted ? null : 'EXAM_UNTRUSTED',
          reason: trusted ? null : checked.reason || qwenRequirement(manifestSuite),
        },
        null,
        qCi,
      );
    }
    if (!normalizedEntry) {
      return withLikenessMeta(
        {
          route,
          status: 'untrusted',
          model_readback: null,
          code: 'NO_EXAM_RESULT',
          reason: `考卷 ${suite} 还没考过`,
        },
        null,
      );
    }
    const byRoute = normalizedEntry.by_route?.[route];
    if (!byRoute) {
      return withLikenessMeta(
        {
          route,
          status: 'untrusted',
          model_readback: null,
          code: 'EXAM_ROUTE_MISSING',
          reason: `路由 ${route} 还没有 ${suite} 的考试记录`,
        },
        null,
      );
    }
    const readback = isReadbackKnown(byRoute.model_readback) ? String(byRoute.model_readback).trim() : null;
    if (byRoute.stale_after_retire) {
      return withLikenessMeta(
        {
          route,
          status: 'pending_retest',
          model_readback: readback,
          code: 'EXAM_STALE',
          reason: `路由 ${route} 的 ${suite} 考卷已撤题，需重考`,
        },
        byRoute,
      );
    }
    if (likeness && isRouteEntryKnownAndValid(byRoute) && readback) {
      if (manifestSuite && Array.isArray(byRoute.covered_items)) {
        if (active.some((i) => !byRoute.covered_items.includes(i.id))) {
          return withLikenessMeta(
            {
              route,
              status: 'pending_retest',
              model_readback: readback,
              code: 'EXAM_STALE',
              reason: `路由 ${route} 的 ${suite} 考卷未覆盖全部当前考题，需重考`,
            },
            byRoute,
          );
        }
        if (byRoute.covered_items.some((id) => retiredIds.has(id))) {
          return withLikenessMeta(
            {
              route,
              status: 'pending_retest',
              model_readback: readback,
              code: 'EXAM_STALE',
              reason: `路由 ${route} 的 ${suite} 考卷包含已撤下题目，需重考`,
            },
            byRoute,
          );
        }
      }
      const ci = routeRecallCi(byRoute);
      const routeDefects = activeDefectCount ?? ci?.total ?? null;
      const underSample =
        activeDefectCount !== null
          ? activeDefectCount < LIKENESS_MIN_DEFECT_ITEMS
          : (routeDefects !== null && routeDefects < LIKENESS_MIN_DEFECT_ITEMS) ||
            byRoute.status === STATUS_INSUFFICIENT_SAMPLE;
      if (underSample) {
        const count = routeDefects ?? 0;
        return withLikenessMeta(
          {
            route,
            status: STATUS_INSUFFICIENT_SAMPLE,
            model_readback: readback,
            code: 'EXAM_INSUFFICIENT_SAMPLE',
            reason: insufficientSampleReason(count, ci),
          },
          byRoute,
        );
      }
    }
    if (byRoute.status !== 'trusted') {
      return withLikenessMeta(
        {
          route,
          status: byRoute.status || 'untrusted',
          model_readback: readback,
          code: 'EXAM_UNTRUSTED',
          reason: `路由 ${route} 的 ${suite} 考试状态是 ${byRoute.status || 'untrusted'}`,
        },
        byRoute,
      );
    }
    if (!readback) {
      return withLikenessMeta(
        {
          route,
          status: 'untrusted',
          model_readback: null,
          code: 'EXAM_UNKNOWN_MODEL',
          reason: `路由 ${route} 缺少 ${suite} 的考试读回模型`,
        },
        byRoute,
      );
    }
    if (
      byRoute.recall !== 1 || !(byRoute.false_positive <= 1)
    ) {
      return withLikenessMeta(
        {
          route,
          status: 'untrusted',
          model_readback: readback,
          code: 'EXAM_UNTRUSTED',
          reason: `路由 ${route} 的 ${suite} 成绩未达标（recall=${byRoute.recall}，false_positive=${byRoute.false_positive}）`,
        },
        byRoute,
      );
    }
    if (!manifestSuite || !Array.isArray(byRoute.covered_items)) {
      return withLikenessMeta(
        {
          route, status: 'untrusted', model_readback: readback, code: 'EXAM_UNTRUSTED',
          reason: !manifestSuite ? `考卷清单缺少 ${suite}` : `路由 ${route} 的 ${suite} 缺少考题覆盖记录`,
        },
        byRoute,
      );
    }
    if (modern) {
      const checked = resolveTrustForCheck(normalizedTrust, suite, {
        route,
        modelReadback: readback,
        modern: true,
        manifestSuite,
      });
      return withLikenessMeta(
        checked.status === 'trusted'
          ? { route, status: 'trusted', model_readback: readback, code: null, reason: null }
          : {
              route,
              status: checked.status === STATUS_INSUFFICIENT_SAMPLE ? STATUS_INSUFFICIENT_SAMPLE : 'untrusted',
              model_readback: readback,
              code: checked.status === STATUS_INSUFFICIENT_SAMPLE ? 'EXAM_INSUFFICIENT_SAMPLE' : 'EXAM_UNTRUSTED',
              reason: checked.reason,
            },
        byRoute,
      );
    }
    if (manifestSuite) {
      if (active.length === 0) {
        return withLikenessMeta(
          {
            route,
            status: 'untrusted',
            model_readback: readback,
            code: 'NO_ACTIVE_ITEMS',
            reason: `考卷 ${suite} 没有可用考题`,
          },
          byRoute,
        );
      }
      if (active.some((i) => !byRoute.covered_items.includes(i.id))) {
        return withLikenessMeta(
          {
            route,
            status: 'pending_retest',
            model_readback: readback,
            code: 'EXAM_STALE',
            reason: `路由 ${route} 的 ${suite} 考卷未覆盖全部当前考题，需重考`,
          },
          byRoute,
        );
      }
      if (byRoute.covered_items.some((id) => retiredIds.has(id))) {
        return withLikenessMeta(
          {
            route,
            status: 'pending_retest',
            model_readback: readback,
            code: 'EXAM_STALE',
            reason: `路由 ${route} 的 ${suite} 考卷包含已撤下题目，需重考`,
          },
          byRoute,
        );
      }
      if (
        manifestSuite.pair_version &&
        (byRoute.bank !== bankHash(active) || !splits.every((p) => byRoute.splits?.[p]?.status === 'trusted'))
      ) {
        return withLikenessMeta(
          {
            route,
            status: 'untrusted',
            model_readback: readback,
            code: 'EXAM_UNTRUSTED',
            reason: `路由 ${route} 的 ${suite} 成对考卷未通过当前版本全部分集`,
          },
          byRoute,
        );
      }
    }
    return withLikenessMeta({ route, status: 'trusted', model_readback: readback, code: null, reason: null }, byRoute);
  });

  // 迁入/旧片在各单路自查通过后，再复核双路整体判据（如双路模型独立性、整卷 pending_retest 等）。
  if (!modern && normalizedEntry && routeResults.every((r) => r.status === 'trusted')) {
    let aggregateFailure = null;
    for (const r of routeResults) {
      const checked = resolveTrustForCheck(normalizedTrust, suite, {
        route: r.route,
        modelReadback: r.model_readback,
        modern: false,
        withQwen,
        manifestSuite,
      });
      if (checked.status !== 'trusted') {
        if (withQwen) {
          Object.assign(r, { status: 'untrusted', code: 'EXAM_UNTRUSTED', reason: checked.reason });
          continue;
        }
        aggregateFailure = checked.reason;
        break;
      }
    }
    // 备用成绩不参与原 by_route 双路汇总。正式验片也按每席读回分别判卷。
    if (withQwen && qwenSeats.size > 1 &&
        (!allowSameModel || new Set(qwenSeats.values()).size !== qwenSeats.size)) {
      aggregateFailure = '两席 Qwen4 须由不同会话验片，且镜头须有已签同模型裁定约定';
    }
    if (!withQwen && !aggregateFailure && !qualifiedRoutes(normalizedEntry, manifestSuite, active, { suite })) {
      aggregateFailure = '双路模型必须独立且通过同一版本的所有分集';
    }
    if (aggregateFailure) {
      const fallbackStatus = normalizedEntry.status && normalizedEntry.status !== 'trusted'
        ? normalizedEntry.status
        : 'untrusted';
      for (const r of routeResults) {
        r.status = fallbackStatus;
        r.code = 'EXAM_UNTRUSTED';
        r.reason = aggregateFailure;
      }
    }
  }

  const summary = likeness ? qwenOnlySummary(normalizedEntry, manifestSuite, activeDefectCount) : null;
  let suiteStatus = summary?.status ?? normalizedEntry?.status ?? 'untrusted';
  const underSample = likeness && (activeDefectCount !== null
    ? activeDefectCount < LIKENESS_MIN_DEFECT_ITEMS
    : routeResults.some(r => r.status === STATUS_INSUFFICIENT_SAMPLE));
  const invalidGrade = underSample && hasInvalidGrade(normalizedEntry?.by_route);
  if (underSample && suiteStatus !== 'pending_retest') {
    if (routeResults.some(r => r.status === 'pending_retest')) {
      suiteStatus = 'pending_retest';
    } else if (invalidGrade || routeResults.some(r => r.status === 'untrusted' && r.code !== 'EXAM_ROUTE_MISSING')) {
      suiteStatus = 'untrusted';
    } else if (routeResults.some(r => r.status === STATUS_INSUFFICIENT_SAMPLE)) {
      suiteStatus = STATUS_INSUFFICIENT_SAMPLE;
    }
  }

  return {
    ok: routeResults.every((r) => r.status === 'trusted'),
    suite,
    modern,
    required_routes: targetRoutes,
    suite_status: suiteStatus,
    ...(likeness
      ? {
          recall_ci: invalidGrade ? null : summary ? summary.recall_ci : pickSuiteRecallCi(normalizedEntry?.by_route),
          defect_items: activeDefectCount,
          min_defect_items: LIKENESS_MIN_DEFECT_ITEMS,
        }
      : {}),
    routes: routeResults,
  };
}

// ---------------------------------------------------------------------------
// 对照题体检：按会话去重记录命中/漏检、达阈值自动停抽待主控复核、历史重放与复核处置
// ---------------------------------------------------------------------------

export const CANARY_HEALTH_SCHEMA = 1;
export const CANARY_PAUSE_MIN_SESSIONS = 2;
export const CANARY_PAUSE_MIN_MISSES = 3;
export const CANARY_STATUS_ACTIVE = 'active';
export const CANARY_STATUS_PAUSED = 'paused_pending_review';
export const CANARY_STATUS_QUARANTINED = 'quarantined';
export const CANARY_STATUS_RETIRED = 'retired';
export const CANARY_PAUSED_LABEL = '停抽待主控复核';

const CANARY_LOCK_WAIT_MS = 25;
const CANARY_LOCK_MAX_RETRIES = 200;
const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  Atomics.wait(SLEEP_ARRAY, 0, 0, ms);
}

function emptyCanaryHealth() {
  return { schema: CANARY_HEALTH_SCHEMA, updated_at: null, suites: {} };
}

function emptyCanaryItemEntry() {
  return {
    status: CANARY_STATUS_ACTIVE,
    paused_at: null,
    paused_reason: null,
    active_since: null,
    active_since_index: 0,
    review: null,
    observations: [],
    unattributed_observations: [],
  };
}

export function extractCanarySessionId(record) {
  if (!record || typeof record !== 'object') return null;
  const direct = normalizeSessionRef(record.verifier_session);
  if (direct) return direct;
  const crew = record.crew && typeof record.crew === 'object' ? record.crew : null;
  if (!crew) return null;
  const order = record.route === 'video-qc-b'
    ? [crew.qc_b, crew['qc-b'], crew.qc]
    : [crew.qc, crew.qc_b, crew['qc-b']];
  for (const seat of order) {
    const sid = normalizeSessionRef(seat?.session_id);
    if (sid) return sid;
  }
  return null;
}

export function readCanaryHealth(libDir, { required = false } = {}) {
  const p = libPaths(libDir).canaryHealth;
  if (!required && !existsSync(p)) return emptyCanaryHealth();
  const data = readJsonFile(p, '对照题体检记录 canary-health.json');
  if (
    !data ||
    typeof data !== 'object' ||
    Array.isArray(data) ||
    data.schema !== CANARY_HEALTH_SCHEMA ||
    !data.suites ||
    typeof data.suites !== 'object' ||
    Array.isArray(data.suites)
  ) {
    throw new VsError(EXIT_CODES.ERROR, 'BAD_CANARY_HEALTH', `对照题体检记录格式不对（需要 schema=1 与 suites 对象）：${p}`);
  }
  for (const [suiteName, suiteEntry] of Object.entries(data.suites)) {
    if (!suiteEntry || typeof suiteEntry !== 'object' || Array.isArray(suiteEntry)) {
      throw new VsError(EXIT_CODES.ERROR, 'BAD_CANARY_HEALTH', `对照题体检记录考卷节格式不对（${suiteName}）：${p}`);
    }
    if (suiteEntry.items !== undefined) {
      if (!suiteEntry.items || typeof suiteEntry.items !== 'object' || Array.isArray(suiteEntry.items)) {
        throw new VsError(EXIT_CODES.ERROR, 'BAD_CANARY_HEALTH', `对照题体检记录考卷题库格式不对（${suiteName}.items）：${p}`);
      }
      for (const [itemId, itemEntry] of Object.entries(suiteEntry.items)) {
        if (!itemEntry || typeof itemEntry !== 'object' || Array.isArray(itemEntry)) {
          throw new VsError(EXIT_CODES.ERROR, 'BAD_CANARY_HEALTH', `对照题体检记录单题条目损坏（${suiteName}/${itemId}）：${p}`);
        }
      }
    }
  }
  return data;
}

function writeCanaryHealthAtomic(libDir, data) {
  const p = libPaths(libDir).canaryHealth;
  const dir = dirname(p);
  mkdirSync(dir, { recursive: true });
  const tmp = `${p}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const payload = {
    schema: CANARY_HEALTH_SCHEMA,
    updated_at: new Date().toISOString(),
    suites: data.suites || {},
  };
  try {
    writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    renameSync(tmp, p);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

// 只删除本次看到的标记。即使其他进程已换锁，rmdir 也不会删除非空的新锁。
function releaseCanaryLock(lockDir, marker) {
  if (marker) {
    try {
      unlinkSync(join(lockDir, marker));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  try {
    rmdirSync(lockDir);
  } catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
  }
}

function recoverCanaryLock(lockDir) {
  try {
    const entries = readdirSync(lockDir);
    if (entries.length === 0) {
      releaseCanaryLock(lockDir);
      return true;
    }
    if (entries.length !== 1) return false;
    const [marker] = entries;
    const match = /^owner-(\d+)-[a-zA-Z0-9_-]+$/.exec(marker);
    let pid;
    if (match) {
      pid = Number(match[1]);
    } else if (marker === 'owner.json') {
      // 兼容旧版崩溃留下的锁。新版从不复用这个文件名。
      try {
        pid = JSON.parse(readFileSync(join(lockDir, marker), 'utf8'))?.pid;
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
      }
    } else {
      return false;
    }
    if (isPidAlive(pid)) return false;
    releaseCanaryLock(lockDir, marker);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return true;
    throw error;
  }
}

function withCanaryHealthLock(libDir, fn) {
  const dataDir = join(libDir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const lockDir = join(dataDir, '.canary-health.lock');
  // 同卷先备好非空目录再原子发布，避免暴露尚未写入持有者的锁。
  const marker = `owner-${process.pid}-${randomUUID()}`;
  const staged = mkdtempSync(`${lockDir}-`);
  let acquired = false;
  try {
    writeFileSync(join(staged, marker), '');
    for (let attempt = 0; attempt < CANARY_LOCK_MAX_RETRIES; attempt += 1) {
      try {
        renameSync(staged, lockDir);
        acquired = true;
        break;
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY'].includes(error.code) &&
            !(process.platform === 'win32' && error.code === 'EPERM' && existsSync(lockDir))) throw error;
        if (!recoverCanaryLock(lockDir)) sleepSync(CANARY_LOCK_WAIT_MS);
      }
    }
    if (!acquired) {
      throw new VsError(EXIT_CODES.ERROR, 'CANARY_HEALTH_LOCKED', `对照题体检记录锁超时：${lockDir}`);
    }
    return fn(() => {
      if (!existsSync(join(lockDir, marker))) {
        throw new VsError(EXIT_CODES.ERROR, 'CANARY_LOCK_LOST', `对照题体检记录锁已失效，取消写回：${lockDir}`);
      }
    });
  } finally {
    if (acquired) releaseCanaryLock(lockDir, marker);
    else rmSync(staged, { recursive: true, force: true });
  }
}

function dedupeCanaryObservations(rawObservations = []) {
  const out = [];
  const seen = new Set();
  for (const obs of Array.isArray(rawObservations) ? rawObservations : []) {
    if (!obs || typeof obs !== 'object') continue;
    if (obs.outcome !== 'caught' && obs.outcome !== 'missed') continue;
    const sid = normalizeSessionRef(obs.session_id);
    if (!sid) continue;
    const packId = typeof obs.pack_id === 'string' && obs.pack_id.trim() ? obs.pack_id.trim() : null;
    const key = typeof obs.key === 'string' && obs.key.trim()
      ? obs.key.trim()
      : (packId ? `${sid}::${packId}` : sid);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...obs, key, session_id: sid, pack_id: packId });
  }
  return out;
}

function isObservationInActiveWindow(obs, index, activeSinceIndex, activeSinceMs, activeSinceKeySet) {
  if (activeSinceKeySet && activeSinceKeySet.size > 0) {
    if (activeSinceKeySet.has(obs.key)) return false;
  } else if (index < activeSinceIndex) {
    return false;
  }
  if (activeSinceMs !== null && obs.recorded_at) {
    const obsMs = Date.parse(obs.recorded_at);
    if (Number.isFinite(obsMs) && obsMs < activeSinceMs) return false;
  }
  return true;
}

function summarizeCanaryItem(itemId, rawEntry = null, { manifestItem = null } = {}) {
  const entry = rawEntry && typeof rawEntry === 'object' ? rawEntry : emptyCanaryItemEntry();
  const observations = dedupeCanaryObservations(entry.observations);
  const unattributed = Array.isArray(entry.unattributed_observations) ? entry.unattributed_observations.length : 0;

  let caught = 0;
  let missed = 0;
  const allSessions = new Set();
  const caughtSessions = new Set();
  const missedSessions = new Set();

  const activeSinceIndex = Number.isInteger(entry.active_since_index) && entry.active_since_index >= 0
    ? entry.active_since_index
    : 0;
  const activeSinceMs = typeof entry.active_since === 'string' && Number.isFinite(Date.parse(entry.active_since))
    ? Date.parse(entry.active_since)
    : null;
  const activeSinceKeySet = Array.isArray(entry.active_since_keys) && entry.active_since_keys.length > 0
    ? new Set(entry.active_since_keys.filter((k) => typeof k === 'string' && k.trim()))
    : null;

  let windowShown = 0;
  let windowCaught = 0;
  let windowMissed = 0;
  const windowMissedSessions = new Set();

  observations.forEach((obs, idx) => {
    allSessions.add(obs.session_id);
    if (obs.outcome === 'caught') {
      caught += 1;
      caughtSessions.add(obs.session_id);
    } else if (obs.outcome === 'missed') {
      missed += 1;
      missedSessions.add(obs.session_id);
    }
    if (isObservationInActiveWindow(obs, idx, activeSinceIndex, activeSinceMs, activeSinceKeySet)) {
      windowShown += 1;
      if (obs.outcome === 'caught') windowCaught += 1;
      else if (obs.outcome === 'missed') {
        windowMissed += 1;
        windowMissedSessions.add(obs.session_id);
      }
    }
  });

  const shown = caught + missed;
  const hitRate = shown > 0 ? Number((caught / shown).toFixed(4)) : null;
  const meetsThreshold =
    windowMissedSessions.size >= CANARY_PAUSE_MIN_SESSIONS && windowMissed >= CANARY_PAUSE_MIN_MISSES;

  let status;
  let statusLabel;
  let paused = false;
  if (manifestItem?.status === 'quarantined' || entry.status === CANARY_STATUS_QUARANTINED) {
    status = CANARY_STATUS_QUARANTINED;
    statusLabel = '已封存';
  } else if (manifestItem && isItemRetired(manifestItem)) {
    status = CANARY_STATUS_RETIRED;
    statusLabel = '已撤下';
  } else if (entry.status === CANARY_STATUS_PAUSED || meetsThreshold) {
    status = CANARY_STATUS_PAUSED;
    statusLabel = CANARY_PAUSED_LABEL;
    paused = true;
  } else {
    status = CANARY_STATUS_ACTIVE;
    statusLabel = '在用';
  }

  return {
    id: itemId,
    shown,
    caught,
    missed,
    hit_rate: hitRate,
    sessions: allSessions.size,
    caught_sessions: caughtSessions.size,
    missed_sessions: missedSessions.size,
    window_shown: windowShown,
    window_caught: windowCaught,
    window_missed: windowMissed,
    window_missed_sessions: windowMissedSessions.size,
    unattributed,
    status,
    status_label: statusLabel,
    paused,
    paused_at: paused ? (entry.paused_at || null) : null,
    paused_reason: paused
      ? (entry.paused_reason || `同题在 ${windowMissedSessions.size} 个独立会话累计漏检 ${windowMissed} 次，自动停抽待主控复核`)
      : null,
    review: entry.review || null,
  };
}

function buildSuiteCanaryHealthSummaryFromData(health, suite, manifestSuite = null) {
  const suiteItems = health?.suites?.[suite]?.items || {};
  const manifestById = new Map();
  const orderedIds = [];
  const seenIds = new Set();

  for (const item of Array.isArray(manifestSuite?.items) ? manifestSuite.items : []) {
    if (!item?.id) continue;
    manifestById.set(item.id, item);
    const isCanaryCandidate = item.answer?.has_defect === true && item.split !== 'holdout';
    if ((isCanaryCandidate || Object.hasOwn(suiteItems, item.id)) && !seenIds.has(item.id)) {
      seenIds.add(item.id);
      orderedIds.push(item.id);
    }
  }
  for (const itemId of Object.keys(suiteItems).sort()) {
    if (!seenIds.has(itemId)) {
      seenIds.add(itemId);
      orderedIds.push(itemId);
    }
  }

  const items = orderedIds.map((id) =>
    summarizeCanaryItem(id, suiteItems[id] || null, { manifestItem: manifestById.get(id) || null }),
  );
  const byItem = Object.fromEntries(items.map((item) => [item.id, item]));
  const pausedItems = items
    .filter((item) => item.paused)
    .map((item) => ({
      id: item.id,
      status: item.status,
      status_label: item.status_label,
      shown: item.shown,
      caught: item.caught,
      missed: item.missed,
      hit_rate: item.hit_rate,
      missed_sessions: item.missed_sessions,
      window_missed: item.window_missed,
      window_missed_sessions: item.window_missed_sessions,
      paused_at: item.paused_at,
      paused_reason: item.paused_reason,
    }));

  return {
    thresholds: {
      min_sessions: CANARY_PAUSE_MIN_SESSIONS,
      min_misses: CANARY_PAUSE_MIN_MISSES,
    },
    items,
    by_item: byItem,
    paused_items: pausedItems,
  };
}

export function buildSuiteCanaryHealthSummary(libDir, suiteArg, manifestSuite = null) {
  const suite = normalizeSuiteName(suiteArg);
  const health = readCanaryHealth(libDir);
  return buildSuiteCanaryHealthSummaryFromData(health, suite, manifestSuite);
}

export function pausedCanaryItemIds(libDir, suiteArg) {
  const suite = normalizeSuiteName(suiteArg);
  const health = readCanaryHealth(libDir);
  const suiteItems = health.suites?.[suite]?.items;
  const paused = new Set();
  if (!suiteItems || typeof suiteItems !== 'object') return paused;
  for (const [itemId, rawEntry] of Object.entries(suiteItems)) {
    if (summarizeCanaryItem(itemId, rawEntry).paused) paused.add(itemId);
  }
  return paused;
}

function applyCanaryObservationToHealth(health, obsInput) {
  const suite = normalizeSuiteName(obsInput.suite);
  const itemId = typeof obsInput.itemId === 'string' && obsInput.itemId.trim() ? obsInput.itemId.trim() : null;
  if (!itemId) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_CANARY_ITEM', '对照题体检记录缺少题号 itemId');
  }
  const outcome = obsInput.outcome;
  if (outcome !== 'caught' && outcome !== 'missed') {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_CANARY_OUTCOME', `对照题体检结果无效：${String(outcome)}`);
  }
  if (
    outcome === 'missed' &&
    (!Array.isArray(obsInput.reasons) || !obsInput.reasons.includes('CANARY_MISSED'))
  ) {
    return { recorded: false, duplicate: false, paused_triggered: false, skipped_reason: 'missing_canary_missed_reason' };
  }

  if (!health.suites[suite] || typeof health.suites[suite] !== 'object') {
    health.suites[suite] = { items: {} };
  }
  if (!health.suites[suite].items || typeof health.suites[suite].items !== 'object') {
    health.suites[suite].items = {};
  }
  if (!health.suites[suite].items[itemId]) {
    health.suites[suite].items[itemId] = emptyCanaryItemEntry();
  }
  const itemEntry = health.suites[suite].items[itemId];
  if (!Array.isArray(itemEntry.observations)) itemEntry.observations = [];
  if (!Array.isArray(itemEntry.unattributed_observations)) itemEntry.unattributed_observations = [];

  const sessionId = normalizeSessionRef(obsInput.sessionId);
  const packId = typeof obsInput.packId === 'string' && obsInput.packId.trim() ? obsInput.packId.trim() : null;
  const recordedAt = typeof obsInput.recordedAt === 'string' && obsInput.recordedAt.trim()
    ? obsInput.recordedAt.trim()
    : new Date().toISOString();

  if (!sessionId) {
    const seqPart = obsInput.seq !== undefined && obsInput.seq !== null ? String(obsInput.seq) : recordedAt;
    const unattrKey = packId ? `pack:${packId}::${seqPart}` : `anon:${seqPart}::${outcome}`;
    if (itemEntry.unattributed_observations.some((u) => u && u.key === unattrKey)) {
      return { recorded: false, duplicate: true, paused_triggered: false, unattributed: true, item: summarizeCanaryItem(itemId, itemEntry) };
    }
    itemEntry.unattributed_observations.push({
      key: unattrKey,
      pack_id: packId,
      outcome,
      recorded_at: recordedAt,
      film: obsInput.film || null,
      shot: obsInput.shot || null,
      attempt: obsInput.attempt ?? null,
    });
    return { recorded: true, duplicate: false, paused_triggered: false, unattributed: true, item: summarizeCanaryItem(itemId, itemEntry) };
  }

  const dedupKey = packId ? `${sessionId}::${packId}` : sessionId;
  if (itemEntry.observations.some((o) => o && o.key === dedupKey)) {
    return { recorded: false, duplicate: true, paused_triggered: false, unattributed: false, item: summarizeCanaryItem(itemId, itemEntry) };
  }

  const wasPaused = itemEntry.status === CANARY_STATUS_PAUSED;
  itemEntry.observations.push({
    key: dedupKey,
    session_id: sessionId,
    pack_id: packId,
    outcome,
    recorded_at: recordedAt,
    film: obsInput.film || null,
    shot: obsInput.shot || null,
    attempt: obsInput.attempt ?? null,
    route: obsInput.route || null,
    model_readback: obsInput.modelReadback || null,
    valid: typeof obsInput.valid === 'boolean' ? obsInput.valid : null,
    reasons: Array.isArray(obsInput.reasons) ? [...obsInput.reasons] : null,
    file_sha256: obsInput.fileSha256 || null,
  });

  const summary = summarizeCanaryItem(itemId, itemEntry);
  let pausedTriggered = false;
  if (
    !wasPaused &&
    itemEntry.status !== CANARY_STATUS_QUARANTINED &&
    summary.window_missed_sessions >= CANARY_PAUSE_MIN_SESSIONS &&
    summary.window_missed >= CANARY_PAUSE_MIN_MISSES
  ) {
    itemEntry.status = CANARY_STATUS_PAUSED;
    itemEntry.paused_at = recordedAt;
    itemEntry.paused_reason = `同题在 ${summary.window_missed_sessions} 个独立会话累计漏检 ${summary.window_missed} 次，自动停抽待主控复核`;
    pausedTriggered = true;
  }

  return {
    recorded: true,
    duplicate: false,
    paused_triggered: pausedTriggered,
    unattributed: false,
    item: summarizeCanaryItem(itemId, itemEntry),
  };
}

export function recordCanaryObservation({
  libDir: explicitLibDir,
  env = process.env,
  configPath,
  suite,
  itemId,
  sessionId,
  packId,
  outcome,
  recordedAt,
  film,
  shot,
  attempt,
  route,
  modelReadback,
  valid,
  reasons,
  fileSha256,
  seq,
} = {}) {
  const libDir = explicitLibDir ? resolve(explicitLibDir) : resolveVideoLibraryDir({ env, configPath });
  return withCanaryHealthLock(libDir, (assertLockOwner) => {
    const health = readCanaryHealth(libDir);
    const res = applyCanaryObservationToHealth(health, {
      suite,
      itemId,
      sessionId,
      packId,
      outcome,
      recordedAt,
      film,
      shot,
      attempt,
      route,
      modelReadback,
      valid,
      reasons,
      fileSha256,
      seq,
    });
    if (res.recorded) {
      assertLockOwner();
      writeCanaryHealthAtomic(libDir, health);
    }
    return res;
  });
}

function applyRelabelToCanaryHealthData(libDir, health, suite, itemId, { quarantine, at }) {
  const entry = health?.suites?.[suite]?.items?.[itemId];
  if (!entry) return false;
  if (quarantine) {
    entry.status = CANARY_STATUS_QUARANTINED;
    entry.paused_at = null;
    entry.paused_reason = null;
    entry.review = { action: 'quarantined', at, source: 'exam_relabel' };
  } else {
    entry.status = CANARY_STATUS_ACTIVE;
    entry.paused_at = null;
    entry.paused_reason = null;
    entry.active_since = at;
    entry.active_since_index = Array.isArray(entry.observations) ? entry.observations.length : 0;
    entry.active_since_keys = dedupeCanaryObservations(entry.observations).map((o) => o.key);
    entry.review = { action: 'resumed', at, source: 'exam_relabel' };
  }
  writeCanaryHealthAtomic(libDir, health);
  return true;
}

export function reviewCanaryItem({
  suite: suiteArg,
  item: rawItemId,
  action: rawAction,
  reason: rawReason,
  basis: rawBasis = null,
  session: rawSession,
  libDir: explicitLibDir,
  env = process.env,
  configPath,
} = {}) {
  const suite = normalizeSuiteName(suiteArg);
  const itemId = typeof rawItemId === 'string' && rawItemId.trim() ? rawItemId.trim() : null;
  if (!itemId) throw new VsError(EXIT_CODES.RULE_REJECTED, 'MISSING_CANARY_ITEM', '复核停抽对照题需要指定题号 item');
  const actionRaw = typeof rawAction === 'string' ? rawAction.trim().toLowerCase() : '';
  const action = actionRaw === 'resume' || actionRaw === '恢复'
    ? 'resume'
    : (actionRaw === 'quarantine' || actionRaw === '封存' ? 'quarantine' : null);
  if (!action) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'INVALID_CANARY_REVIEW_ACTION', '复核动作只允许 resume（恢复）或 quarantine（封存）');
  }
  const reason = typeof rawReason === 'string' && rawReason.trim() ? rawReason.trim() : null;
  if (!reason) throw new VsError(EXIT_CODES.RULE_REJECTED, 'MISSING_REVIEW_REASON', '复核停抽对照题需要非空 reason');
  const session = normalizeSessionRef(rawSession);
  if (!session) throw new VsError(EXIT_CODES.RULE_REJECTED, 'MISSING_REVIEW_SESSION', '复核停抽对照题需要主控会话 session');
  const basis = typeof rawBasis === 'string' && rawBasis.trim() ? rawBasis.trim() : null;

  const libDir = explicitLibDir ? resolve(explicitLibDir) : resolveVideoLibraryDir({ env, configPath });

  return withCanaryHealthLock(libDir, (assertLockOwner) => {
    const manifest = readManifest(libDir);
    const manifestSuite = getSuite(manifest, suite);
    const target = manifestSuite.items.find((i) => i.id === itemId);
    if (!target || isItemRetired(target)) {
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'BAD_CANARY_REVIEW_TARGET', `考卷 ${suite} 中不存在在用题 ${itemId}`);
    }
    if (target.answer?.has_defect !== true || target.split === 'holdout') {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'NOT_CANARY_ITEM',
        `题目 ${suite}/${itemId} 不是可复核对照题（仅限非留出集缺陷对照题），普通考题请走 exam relabel`,
      );
    }

    const health = readCanaryHealth(libDir);
    if (!health.suites[suite]) health.suites[suite] = { items: {} };
    if (!health.suites[suite].items) health.suites[suite].items = {};
    const entry = health.suites[suite].items[itemId] || emptyCanaryItemEntry();
    health.suites[suite].items[itemId] = entry;
    const before = summarizeCanaryItem(itemId, entry, { manifestItem: target });
    if (!before.paused) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'CANARY_NOT_PAUSED',
        `题目 ${suite}/${itemId} 当前不在停抽待主控复核状态（未停抽考题请走 exam relabel 双路复标）`,
      );
    }

    const at = new Date().toISOString();
    const healthPath = libPaths(libDir).canaryHealth;
    const prevHealthRaw = existsSync(healthPath) ? readFileSync(healthPath, 'utf8') : null;
    assertLockOwner();
    if (action === 'quarantine') {
      entry.status = CANARY_STATUS_QUARANTINED;
      entry.paused_at = null;
      entry.paused_reason = null;
      entry.review = { action: 'quarantined', at, session, reason, ...(basis ? { basis } : {}) };
      writeCanaryHealthAtomic(libDir, health);
      try {
        target.status = 'quarantined';
        writeManifest(libDir, manifest);
      } catch (manifestErr) {
        if (prevHealthRaw !== null) {
          try { writeFileSync(healthPath, prevHealthRaw, 'utf8'); } catch { /* 保留原错 */ }
        }
        throw manifestErr;
      }
    } else {
      entry.status = CANARY_STATUS_ACTIVE;
      entry.paused_at = null;
      entry.paused_reason = null;
      entry.active_since = at;
      entry.active_since_index = Array.isArray(entry.observations) ? entry.observations.length : 0;
      entry.active_since_keys = dedupeCanaryObservations(entry.observations).map((o) => o.key);
      entry.review = { action: 'resumed', at, session, reason, ...(basis ? { basis } : {}) };
      writeCanaryHealthAtomic(libDir, health);
    }
    return {
      ok: true,
      suite,
      item: itemId,
      action,
      status: entry.status,
      summary: summarizeCanaryItem(itemId, entry, { manifestItem: target }),
    };
  });
}

function collectKeyFilesByPack(rootDir) {
  const byPack = new Map();
  if (!existsSync(rootDir)) return byPack;
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name === 'key.json') {
        const key = readJsonFile(full, `验片包答案 ${full}`);
        if (key?.pack_id && key?.canary?.suite && key?.canary?.exam_item) {
          byPack.set(key.pack_id, key);
        }
      }
    }
  };
  walk(rootDir);
  return byPack;
}

function collectFilmVisionRecords(filmDir) {
  const qcRoot = join(resolve(filmDir), 'qc');
  const records = [];
  if (!existsSync(qcRoot)) return records;
  for (const shotEntry of readdirSync(qcRoot, { withFileTypes: true })) {
    if (!shotEntry.isDirectory()) continue;
    const shotId = shotEntry.name;
    const shotDir = join(qcRoot, shotId);
    for (const attEntry of readdirSync(shotDir, { withFileTypes: true })) {
      if (!attEntry.isDirectory() || !/^v\d+$/.test(attEntry.name)) continue;
      const attempt = Number(attEntry.name.slice(1));
      const recPath = join(shotDir, attEntry.name, 'vision-records.jsonl');
      if (!existsSync(recPath)) continue;
      const lines = readFileSync(recPath, 'utf8').split('\n').filter((l) => l.trim());
      lines.forEach((line, idx) => {
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch (error) {
          throw new VsError(
            EXIT_CODES.ERROR,
            'CORRUPT_VISION_RECORDS',
            `${recPath} 第 ${idx + 1} 行不是合法 JSON：${error.message}`,
          );
        }
        records.push({ shotId, attempt, record: parsed });
      });
    }
  }
  records.sort((a, b) => {
    const ta = String(a.record?.recorded_at || '');
    const tb = String(b.record?.recorded_at || '');
    if (ta !== tb) return ta < tb ? -1 : 1;
    if (a.shotId !== b.shotId) return a.shotId < b.shotId ? -1 : 1;
    if (a.attempt !== b.attempt) return a.attempt - b.attempt;
    return Number(a.record?.seq || 0) - Number(b.record?.seq || 0);
  });
  return records;
}

function parseStrictIsoTimestamp(raw, flagName) {
  const s = String(raw).trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|([+-])(\d{2}):(\d{2}))$/.exec(s);
  if (!m) {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_TIME_WINDOW', `${flagName} 时间格式无效（须为完整 ISO-8601 带时区）：${raw}`);
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_TIME_WINDOW', `${flagName} 日期时间超出合法范围：${raw}`);
  }
  const probe = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() + 1 !== month ||
    probe.getUTCDate() !== day
  ) {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_TIME_WINDOW', `${flagName} 存在非法日历日期：${raw}`);
  }
  if (m[8] !== 'Z') {
    const tzH = Number(m[10]);
    const tzM = Number(m[11]);
    if (tzH > 23 || tzM > 59) {
      throw new VsError(EXIT_CODES.ERROR, 'INVALID_TIME_WINDOW', `${flagName} 时区偏移无效：${raw}`);
    }
  }
  const ms = Date.parse(s);
  if (!Number.isFinite(ms)) {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_TIME_WINDOW', `${flagName} 时间格式无效：${raw}`);
  }
  return ms;
}

export function replayCanaryHealth({
  filmDir,
  libDir: explicitLibDir,
  env = process.env,
  configPath,
  since = null,
  until = null,
  write = true,
  reset = false,
} = {}) {
  const dir = resolve(String(filmDir || '.'));
  const film = readFilm(dir);
  const libDir = explicitLibDir ? resolve(explicitLibDir) : resolveVideoLibraryDir({ env, configPath });
  const manifest = readManifest(libDir);

  let sinceMs = null;
  let untilMs = null;
  if (since !== null && since !== undefined && String(since).trim() !== '') {
    sinceMs = parseStrictIsoTimestamp(since, 'since');
  }
  if (until !== null && until !== undefined && String(until).trim() !== '') {
    untilMs = parseStrictIsoTimestamp(until, 'until');
  }
  if (sinceMs !== null && untilMs !== null && sinceMs >= untilMs) {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_TIME_WINDOW', `since (${since}) 必须早于 until (${until})`);
  }

  const targetFilm = film.codename || null;

  const resetFilmScopeInHealth = (health, keysByPack, allRecords) => {
    const reconstructableObsKeys = new Set();
    const reconstructableUnattrKeys = new Set();
    for (const { record } of allRecords) {
      const key = record?.pack_id ? keysByPack.get(record.pack_id) : null;
      if (!key?.canary?.suite || !key?.canary?.exam_item) continue;
      const outcome = record.canary;
      if (outcome !== 'caught' && outcome !== 'missed') continue;
      if (outcome === 'missed' && (!Array.isArray(record.reasons) || !record.reasons.includes('CANARY_MISSED'))) {
        continue;
      }
      const suite = normalizeSuiteName(key.canary.suite);
      const itemId = String(key.canary.exam_item).trim();
      const sessionId = extractCanarySessionId(record);
      const packId = typeof record.pack_id === 'string' && record.pack_id.trim() ? record.pack_id.trim() : null;
      if (sessionId) {
        const dedupKey = packId ? `${sessionId}::${packId}` : sessionId;
        reconstructableObsKeys.add(`${suite}\0${itemId}\0${dedupKey}`);
      } else {
        const recordedAt = typeof record.recorded_at === 'string' && record.recorded_at.trim() ? record.recorded_at.trim() : '';
        const seqPart = record.seq !== undefined && record.seq !== null ? String(record.seq) : recordedAt;
        const unattrKey = packId ? `pack:${packId}::${seqPart}` : `anon:${seqPart}::${outcome}`;
        reconstructableUnattrKeys.add(`${suite}\0${itemId}\0${unattrKey}`);
      }
    }

    const matchesFilmScope = (obs) => {
      if (typeof obs.film === 'string' && obs.film.trim()) {
        return targetFilm !== null && obs.film.trim() === targetFilm;
      }
      return true;
    };

    const isReconstructableObs = (suiteName, itemId, obs) => {
      if (!obs || typeof obs !== 'object') return true;
      if (!matchesFilmScope(obs)) return false;
      const sid = normalizeSessionRef(obs.session_id);
      const packId = typeof obs.pack_id === 'string' && obs.pack_id.trim() ? obs.pack_id.trim() : null;
      const obsKey = typeof obs.key === 'string' && obs.key.trim()
        ? obs.key.trim()
        : (sid ? (packId ? `${sid}::${packId}` : sid) : '');
      return Boolean(obsKey) && reconstructableObsKeys.has(`${suiteName}\0${itemId}\0${obsKey}`);
    };

    const isReconstructableUnattr = (suiteName, itemId, u) => {
      if (!u || typeof u !== 'object') return true;
      if (!matchesFilmScope(u)) return false;
      return typeof u.key === 'string' && reconstructableUnattrKeys.has(`${suiteName}\0${itemId}\0${u.key}`);
    };

    for (const [suiteName, suiteEntry] of Object.entries(health.suites || {})) {
      const itemsObj = suiteEntry?.items;
      if (!itemsObj || typeof itemsObj !== 'object') continue;
      for (const [itemId, entry] of Object.entries(itemsObj)) {
        if (!entry || typeof entry !== 'object') continue;
        const prevObs = Array.isArray(entry.observations) ? entry.observations : [];
        const keptObs = prevObs.filter((obs) => !isReconstructableObs(suiteName, itemId, obs));
        const prevUnattr = Array.isArray(entry.unattributed_observations) ? entry.unattributed_observations : [];
        const keptUnattr = prevUnattr.filter((u) => !isReconstructableUnattr(suiteName, itemId, u));

        entry.observations = keptObs;
        entry.unattributed_observations = keptUnattr;
        if (Array.isArray(entry.active_since_keys) && entry.active_since_keys.length > 0) {
          entry.active_since_index = 0;
        } else if (Number.isInteger(entry.active_since_index) && entry.active_since_index > keptObs.length) {
          entry.active_since_index = keptObs.length;
        }

        if (entry.status === CANARY_STATUS_PAUSED) {
          const remainingSummary = summarizeCanaryItem(itemId, { ...entry, status: CANARY_STATUS_ACTIVE });
          if (!remainingSummary.paused) {
            entry.status = CANARY_STATUS_ACTIVE;
            entry.paused_at = null;
            entry.paused_reason = null;
          }
        }
      }
    }
  };

  const pruneEmptyEntriesAfterReset = (health) => {
    for (const [suiteName, suiteEntry] of Object.entries(health.suites || {})) {
      const itemsObj = suiteEntry?.items;
      if (!itemsObj || typeof itemsObj !== 'object') {
        delete health.suites[suiteName];
        continue;
      }
      for (const [itemId, entry] of Object.entries(itemsObj)) {
        const obsLen = Array.isArray(entry?.observations) ? entry.observations.length : 0;
        const unattrLen = Array.isArray(entry?.unattributed_observations) ? entry.unattributed_observations.length : 0;
        if (obsLen === 0 && unattrLen === 0 && !entry?.review && entry?.status === CANARY_STATUS_ACTIVE) {
          delete itemsObj[itemId];
        }
      }
      if (Object.keys(itemsObj).length === 0) {
        delete health.suites[suiteName];
      }
    }
  };

  const runReplay = (health) => {
    const keysByPack = collectKeyFilesByPack(join(qcKeysDir(libDir), filmKey(dir)));
    const allRecords = collectFilmVisionRecords(dir);
    if (reset) resetFilmScopeInHealth(health, keysByPack, allRecords);
    let recordsScanned = 0;
    let observationsMatched = 0;
    let observationsAdded = 0;
    let duplicatesSkipped = 0;
    let unattributedCount = 0;
    let unmatchedPackRecords = 0;
    let skippedMissingReason = 0;
    const touchedSuites = new Set();

    for (const { shotId, attempt, record } of allRecords) {
      if (sinceMs !== null || untilMs !== null) {
        const recMs = record?.recorded_at ? Date.parse(record.recorded_at) : Number.NaN;
        if (!Number.isFinite(recMs)) continue;
        if (sinceMs !== null && recMs < sinceMs) continue;
        if (untilMs !== null && recMs >= untilMs) continue;
      }
      recordsScanned += 1;
      const key = record?.pack_id ? keysByPack.get(record.pack_id) : null;
      if (!key?.canary?.suite || !key?.canary?.exam_item) {
        unmatchedPackRecords += 1;
        continue;
      }
      const outcome = record.canary;
      if (outcome !== 'caught' && outcome !== 'missed') continue;
      if (outcome === 'missed' && (!Array.isArray(record.reasons) || !record.reasons.includes('CANARY_MISSED'))) {
        skippedMissingReason += 1;
        continue;
      }
      observationsMatched += 1;
      const suite = normalizeSuiteName(key.canary.suite);
      touchedSuites.add(suite);
      const res = applyCanaryObservationToHealth(health, {
        suite,
        itemId: key.canary.exam_item,
        sessionId: extractCanarySessionId(record),
        packId: record.pack_id,
        outcome,
        recordedAt: record.recorded_at,
        film: targetFilm,
        shot: shotId,
        attempt,
        route: record.route || null,
        modelReadback: record.model_readback || null,
        valid: record.valid,
        reasons: record.reasons,
        fileSha256: key.canary.file_sha256 || null,
        seq: record.seq,
      });
      if (res.duplicate) duplicatesSkipped += 1;
      else if (res.unattributed) unattributedCount += 1;
      else if (res.recorded) observationsAdded += 1;
    }

    if (reset) pruneEmptyEntriesAfterReset(health);

    const suiteNames = new Set([...touchedSuites, ...Object.keys(health.suites || {})]);
    const suites = {};
    for (const name of [...suiteNames].sort()) {
      suites[name] = buildSuiteCanaryHealthSummaryFromData(health, name, manifest.suites?.[name] || null);
    }

    return {
      ok: true,
      film: targetFilm,
      since: since || null,
      until: until || null,
      write: Boolean(write),
      reset: Boolean(reset),
      records_scanned: recordsScanned,
      unmatched_pack_records: unmatchedPackRecords,
      skipped_missing_reason: skippedMissingReason,
      observations_matched: observationsMatched,
      observations_added: observationsAdded,
      duplicates_skipped: duplicatesSkipped,
      unattributed_count: unattributedCount,
      suites,
    };
  };

  if (!write) {
    const health = readCanaryHealth(libDir);
    return runReplay(health);
  }
  return withCanaryHealthLock(libDir, (assertLockOwner) => {
    const health = readCanaryHealth(libDir);
    const result = runReplay(health);
    assertLockOwner();
    writeCanaryHealthAtomic(libDir, health);
    return result;
  });
}
