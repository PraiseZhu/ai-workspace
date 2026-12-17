// 考卷与可信表：
// - 考卷清单 $LIB/data/exam-manifest.json（每道题：文件、sha256、标准答案、出处）
// - 程序题 exam run（grain、motion 直接调逐帧检查与颗粒分数）
// - 看图题 exam pack / exam grade（照正式验片格式出包，答案只进 data/qc-keys/exam/）
// - 可信表 $LIB/data/trust.json，exam status 读它
// - 漏检回灌 escape add
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { basename, extname, join, relative, resolve, sep } from 'node:path';
import { findShot, readFilm, readJsonFile, readShots, sha256Buffer, sha256File } from './film.mjs';
import { runFfmpegCommand } from './frames.mjs';
import { EXIT_CODES, VsError, resolveVideoLibraryDir } from './paths.mjs';
import { computeGrainScore, loadThresholds, runProgramQc } from './qc-program.mjs';
import {
  assertPackOutsideKeys,
  defectIdOf,
  fitLong,
  frameWithCode,
  isReadbackKnown,
  loadImage,
  newCodes,
  newPackId,
  normalizeModel,
  qcKeysDir,
  quadCrops,
  safeSegment,
  shuffle,
  validateVisionReport,
  writePng,
  ZOOM_RULE,
} from './qc-vision.mjs';

export const SUITE_DEFAULTS = Object.freeze({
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
    examAssets: join(libDir, 'assets', 'exam'),
    examPacks: join(libDir, 'assets', 'exam-packs'),
    examKeys: join(qcKeysDir(libDir), 'exam'),
  };
}

function writeJson(path, data) {
  mkdirSync(resolve(path, '..'), { recursive: true });
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

export function suiteConfig(name, suite = {}) {
  const base = SUITE_DEFAULTS[name] || (name.startsWith('likeness-')
    ? { kind: 'vision', defect: 'character_drift', required_routes: ['video-qc', 'video-qc-b'], max_false_positive: 1 }
    : { kind: 'vision', defect: name, required_routes: ['video-qc'], max_false_positive: 1 });
  return { ...base, ...Object.fromEntries(Object.entries(suite).filter(([k]) => k !== 'items')) };
}

export function readManifest(libDir) {
  const p = libPaths(libDir).manifest;
  if (!existsSync(p)) return { schema: 1, suites: {} };
  const m = readJsonFile(p, '考卷清单 exam-manifest.json');
  if (!m || typeof m !== 'object' || typeof m.suites !== 'object' || m.suites === null) {
    throw new VsError(EXIT_CODES.ERROR, 'BAD_MANIFEST', `考卷清单格式不对（缺 suites）：${p}`);
  }
  return m;
}

export function writeManifest(libDir, manifest) {
  writeJson(libPaths(libDir).manifest, manifest);
}

export function manifestItemPath(libDir, item) {
  const abs = resolve(libDir, String(item.file || ''));
  const rel = relative(resolve(libDir), abs);
  if (!item.file || rel.startsWith('..') || rel.startsWith(sep)) {
    throw new VsError(EXIT_CODES.ERROR, 'BAD_MANIFEST', `考题文件必须在资料库内：${item.file}`);
  }
  return abs;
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

export function readTrust(libDir) {
  const p = libPaths(libDir).trust;
  if (!existsSync(p)) return { schema: 1, suites: {} };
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
export function resolveTrustForCheck(trust, check, { route, modelReadback } = {}) {
  const suite = trust?.suites?.[check];
  if (!suite) return { status: 'untrusted', reason: `检查项 ${check} 还没考过` };
  if (suite.status !== 'trusted') {
    return { status: 'untrusted', reason: `检查项 ${check} 考试状态是 ${suite.status}${suite.retest_reason ? `（${suite.retest_reason}）` : ''}` };
  }
  if (suite.kind !== 'vision') return { status: 'trusted', reason: null };
  const byRoute = suite.by_route?.[route];
  if (!byRoute || byRoute.status !== 'trusted') {
    return { status: 'untrusted', reason: `路由 ${route} 没考过 ${check}` };
  }
  if (!isReadbackKnown(modelReadback)) {
    return { status: 'untrusted', reason: `读不回 ${route} 的实际模型，无法确认和考试时（${byRoute.model_readback}）一致` };
  }
  if (normalizeModel(modelReadback) !== normalizeModel(byRoute.model_readback)) {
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
    const thr = loadThresholds({ env, configPath }).thresholds.grain || {};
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
  const defaults = loadThresholds({ env, configPath }).thresholds;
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

function examQuestionsDoc({ packId, suiteName, cfg, items }) {
  const what =
    cfg.defect === 'hands_count'
      ? '找出画面里每一只看得见的手（包括手套、机甲手），写出位置和手指根数（含拇指）；看不清写 null 并说明原因。手指根数不是 5、手指粘连或融合、多出或缺少、手的结构明显不对（拇指方向错、一只手两个拇指）算手部问题，在 defects 里写 {"type":"hands_count"}；只因画风简化（圆头手指、卡通手）不算。'
      : `判断这个条目有没有「${cfg.defect}」问题；有就在 defects 里写 {"type":"${cfg.defect}"}。`;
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
      '每个条目用一两句话在 defects[].note 或 reason 里写判断理由：是哪一只手、在哪张图里能看到。',
      '有问题的条目 pass 写 false 且 defects 里写出缺陷；没问题 defects 写 []、pass 写 true，两者必须一致。',
      '有问题的条目数不固定，可能很多，也可能一个都没有。每个条目独立判断，不按别的条目推测。',
      '不要停下来问确认。结果写成本目录 out/vision.json（自己建 out 目录），全部条目都要有，按编号顺序排。',
    ],
    items: items.map((it) => ({ id: it.id, files: it.files })),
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

export function buildExamPack({ suite, out, env = process.env, configPath } = {}) {
  const libDir = resolveVideoLibraryDir({ env, configPath });
  const manifest = readManifest(libDir);
  const s = getSuite(manifest, suite);
  const cfg = suiteConfig(suite, s);
  if (cfg.kind !== 'vision') {
    throw new VsError(EXIT_CODES.ERROR, 'NOT_VISION_SUITE', `考卷 ${suite} 是程序题，请用 exam run`);
  }
  verifyItemFiles(libDir, suite, s);
  const packId = newPackId();
  const paths = libPaths(libDir);
  const packDir = out ? resolve(out) : join(paths.examPacks, safeSegment(suite, '考卷名'), packId);
  assertPackOutsideKeys(packDir, libDir);
  if (existsSync(packDir) && readdirSync(packDir).length > 0) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'PACK_EXISTS', `考题包目录不是空的：${packDir}`);
  }
  mkdirSync(packDir, { recursive: true });
  const order = shuffle(s.items);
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
    qItems.push({ id, files });
    keyItems.push({ id, code: codes[i], exam_item: item.id, sha256: item.sha256, has_defect: item.answer?.has_defect ?? null, files });
  });
  const doc = examQuestionsDoc({ packId, suiteName: suite, cfg, items: qItems });
  const buf = Buffer.from(`${JSON.stringify(doc, null, 2)}\n`, 'utf8');
  writeFileSync(join(packDir, 'questions.json'), buf);
  const key = {
    schema: 1,
    type: 'exam',
    pack_id: packId,
    suite,
    created_at: new Date().toISOString(),
    pack_dir: packDir,
    items: keyItems,
    question_ids: [],
    questions_sha256: sha256Buffer(buf),
    manifest_items: s.items.map((i) => i.id),
  };
  writeJson(join(paths.examKeys, safeSegment(suite, '考卷名'), `${packId}.json`), key);
  return { ok: true, suite, pack_id: packId, pack_dir: packDir, items: keyItems.length };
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

function recomputeVisionSuiteStatus(entry, cfg, manifestIds) {
  const routes = cfg.required_routes || ['video-qc'];
  const byRoute = entry.by_route || {};
  const graded = Object.values(byRoute);
  const missing = routes.filter((r) => !byRoute[r]);
  const stale = graded.filter((g) => manifestIds.some((id) => !(g.covered_items || []).includes(id)));
  let status = 'trusted';
  let reason = null;
  if (graded.length === 0) {
    status = 'untrusted';
    reason = '还没有判卷记录';
  } else if (graded.some((g) => g.status !== 'trusted')) {
    status = 'untrusted';
    reason = '有路由没考过';
  } else if (missing.length > 0) {
    status = 'untrusted';
    reason = `还缺路由 ${missing.join(', ')} 的考试`;
  } else if (stale.length > 0) {
    status = 'pending_retest';
    reason = '考卷有新题（漏检回灌），要重考';
  }
  const recall = graded.length ? Math.min(...graded.map((g) => g.recall ?? 0)) : null;
  const fp = graded.length ? Math.max(...graded.map((g) => g.false_positive ?? 0)) : null;
  return { status, reason, recall, false_positive: fp };
}

export function gradeExam({ suite, visionPath, verifierModel, route, packId, env = process.env, configPath } = {}) {
  const libDir = resolveVideoLibraryDir({ env, configPath });
  if (!['video-qc', 'video-qc-b'].includes(route)) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'INVALID_VIDEO_ROUTE', `考试路由只能是 video-qc|video-qc-b：${route}`);
  }
  const manifest = readManifest(libDir);
  const s = getSuite(manifest, suite);
  const cfg = suiteConfig(suite, s);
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
    const said = Boolean(byId.get(k.id)?.defects?.some((d) => d && defectIdOf(d.type) === cfg.defect));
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
  const routeOk = check.valid && recall === 1 && fp <= (cfg.max_false_positive ?? 1) && isReadbackKnown(verifierModel);
  const routeEntry = {
    status: routeOk ? 'trusted' : 'untrusted',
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
    ...(isReadbackKnown(verifierModel) ? {} : { note: '读不回实际模型，不能作为可信依据' }),
  };
  const trust = readTrust(libDir);
  const prev = trust.suites[suite] || { kind: cfg.kind, by_route: {} };
  const entry = { ...prev, kind: cfg.kind, by_route: { ...(prev.by_route || {}), [route]: routeEntry } };
  const agg = recomputeVisionSuiteStatus(entry, cfg, s.items.map((i) => i.id));
  entry.status = agg.status;
  entry.retest_reason = agg.status === 'trusted' ? null : agg.reason;
  entry.recall = agg.recall;
  entry.false_positive = agg.false_positive;
  entry.tested_at = gradedAt;
  trust.suites[suite] = entry;
  writeTrust(libDir, trust);
  return { suite, route, ...routeEntry, rows, suite_status: entry.status, suite_reason: entry.retest_reason };
}

export function examStatus({ suite, env = process.env, configPath } = {}) {
  const libDir = resolveVideoLibraryDir({ env, configPath });
  const trust = readTrust(libDir);
  const entry = trust.suites?.[suite];
  if (!entry) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'NO_EXAM_RESULT', `考卷 ${suite} 还没有考试结果`);
  }
  const models = entry.by_route
    ? Object.fromEntries(Object.entries(entry.by_route).map(([r, v]) => [r, v.model_readback]))
    : undefined;
  return {
    suite,
    status: entry.status,
    kind: entry.kind,
    recall: entry.recall ?? null,
    false_positive: entry.false_positive ?? null,
    margin_ratio: entry.margin_ratio ?? null,
    events_found: entry.events_found ?? null,
    tested_at: entry.tested_at ?? null,
    ...(entry.retest_reason ? { reason: entry.retest_reason } : {}),
    ...(entry.pending_items?.length ? { pending_items: entry.pending_items } : {}),
    ...(entry.threshold !== undefined ? { threshold: entry.threshold } : {}),
    ...(models ? { models, by_route: entry.by_route } : {}),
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
  if (lower === 'likeness') return { suite: `likeness-${film.series || film.codename || 'series'}`, defect: 'character_drift' };
  const id = defectIdOf(raw);
  if (id === 'hands_count') return { suite: 'hands', defect: id };
  if (id === 'grain') return { suite: 'grain', defect: id };
  if (['flash', 'jump', 'motion_distortion', 'av_sync'].includes(id)) return { suite: 'motion', defect: id };
  if (id === 'character_drift') return { suite: `likeness-${film.series || film.codename || 'series'}`, defect: id };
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

export function escapeAdd({ filmDir, shotId, file, frame, defect, words, env = process.env, configPath } = {}) {
  if (!filmDir || !shotId || !file) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_ARGS', 'escape add 需要 --film、--shot、--file');
  }
  if (!words || !String(words).trim()) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_WORDS', 'escape add 需要 --words "<用户原话>"');
  }
  const dir = resolve(filmDir);
  const film = readFilm(dir);
  findShot(readShots(dir), shotId);
  const src = resolve(file);
  if (!existsSync(src)) throw new VsError(EXIT_CODES.ERROR, 'FILE_NOT_FOUND', `找不到文件：${src}`);
  const frameNo = frame === undefined || frame === null || frame === '' ? null : Number(frame);
  if (frameNo !== null && (!Number.isInteger(frameNo) || frameNo < 0)) {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_FRAME', `--frame 必须是非负整数：${frame}`);
  }
  const { suite, defect: defectId } = suiteForDefect(defect, film);
  const libDir = resolveVideoLibraryDir({ env, configPath });
  const paths = libPaths(libDir);
  const manifest = readManifest(libDir);
  const existing = manifest.suites[suite];
  const cfg = suiteConfig(suite, existing || {});
  const srcSha = sha256File(src);
  const stamp = new Date().toISOString();
  const day = stamp.slice(0, 10).replace(/-/g, '');
  const destDir = join(paths.examAssets, suite);
  mkdirSync(destDir, { recursive: true });

  let destAbs;
  let answer;
  if (suite === 'motion') {
    // 动作题按整段视频考：复制原片，答案写缺陷帧号。
    destAbs = join(destDir, `escape-${day}-${safeSegment(shotId, '镜头号')}-${srcSha.slice(0, 8)}${extname(src).toLowerCase() || '.mp4'}`);
    if (!existsSync(destAbs)) copyFileSync(src, destAbs);
    answer = { defects: [{ type: defectId, ...(frameNo !== null ? { frame: frameNo } : {}) }], events: [] };
  } else if (frameNo !== null) {
    destAbs = join(destDir, `escape-${day}-${safeSegment(shotId, '镜头号')}-f${frameNo}-${srcSha.slice(0, 8)}.png`);
    if (!existsSync(destAbs)) extractFrame(src, frameNo, destAbs);
    answer = { has_defect: true, defect: defectId };
  } else {
    destAbs = join(destDir, `escape-${day}-${safeSegment(shotId, '镜头号')}-${srcSha.slice(0, 8)}${extname(src).toLowerCase() || '.png'}`);
    if (!existsSync(destAbs)) copyFileSync(src, destAbs);
    answer = { has_defect: true, defect: defectId };
  }
  const destSha = sha256File(destAbs);
  const relFile = relative(libDir, destAbs).split(sep).join('/');
  const suiteEntry = existing || { kind: cfg.kind, defect: cfg.kind === 'vision' ? cfg.defect : cfg.defect, ...(cfg.required_routes ? { required_routes: cfg.required_routes } : {}), items: [] };
  const already = suiteEntry.items.find((i) => i.sha256 === destSha);
  const itemId = already?.id || `${suite}-escape-${day}-${String(suiteEntry.items.length + 1).padStart(2, '0')}`;
  if (!already) {
    suiteEntry.items.push({
      id: itemId,
      file: relFile,
      sha256: destSha,
      answer,
      source: {
        type: 'escape',
        film: film.codename || basename(dir),
        shot: shotId,
        ...(frameNo !== null ? { frame: frameNo } : {}),
        source_sha256: srcSha,
        words: String(words).trim(),
        added_at: stamp,
      },
    });
    manifest.suites[suite] = suiteEntry;
    writeManifest(libDir, manifest);
  }
  const line = {
    at: stamp,
    film: film.codename || basename(dir),
    shot: shotId,
    file: relFile,
    sha256: destSha,
    ...(frameNo !== null ? { frame: frameNo } : {}),
    defect: defectId,
    suite,
    exam_item: itemId,
    words: String(words).trim(),
  };
  mkdirSync(resolve(paths.escapes, '..'), { recursive: true });
  appendFileSync(paths.escapes, `${JSON.stringify(line)}\n`, 'utf8');

  const trust = readTrust(libDir);
  const prev = trust.suites[suite] || { kind: cfg.kind };
  trust.suites[suite] = {
    ...prev,
    kind: prev.kind || cfg.kind,
    status: 'pending_retest',
    retest_reason: `漏检回灌：${shotId} ${defectId}（${stamp}），要重考`,
    pending_since: stamp,
  };
  writeTrust(libDir, trust);
  return { ok: true, suite, exam_item: itemId, file: relFile, sha256: destSha, status: 'pending_retest', escape: line, duplicate: Boolean(already) };
}
