// 开拍前全片就绪检查（只读，不写任何文件）：
// 管线检查：
//   1. 每个 face_closeup 镜头的目标角色都已登记独立于考题的对照图（复用 qc-vision 特写判据）；
//   2. 按镜头标记推出所需看图考卷，在本片会派的每条验片路由上核对可信状态（复用 exam 可信读取与路由推导；
//      likeness 走样题 < 10 道导致的 insufficient_sample 归入能力风险与待主控处置，不拦签开拍）；
//   3. 开拍前出图额度检查通过（复用 pre-budget，额度不足仍硬停退出 2）。
// 能力就绪三块（除额度外不达标只报风险与待主控处置项，不拦签开拍）：
//   4. 能力块：每类验片（hands、likeness、motion、program）在真实路由上试答 5 包的有效率（≥90%）、
//      对照题每题命中率（≥90%，复用 exam 对照题体检与只读重放）与考卷样本不足状态及 95% 置信区间；
//   5. 代表性样片清单：复用 plan.mjs 选出的高风险样本镜头与高风险镜头类型；
//   6. 签批承接演练结果：只读核对「补登参考图」「单镜升版」快照演练报告与当前 g0/egress 验签状态。
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  hasLegacyDualQc,
  hasShotFingerprints,
  listAllApprovalFiles,
  listGateFilesInDir,
  verifyApprovalFile,
  verifyGate,
} from './approvals.mjs';
import { WORKERS_FILE, normalizeSessionRef } from './dispatch.mjs';
import { loadBible } from './contract.mjs';
import {
  LIKENESS_MIN_DEFECT_ITEMS,
  STATUS_INSUFFICIENT_SAMPLE,
  buildSuiteCanaryHealthSummary,
  evaluateSuiteRouteTrust,
  extractCanarySessionId,
  isLikenessSuite,
  likenessSuiteForFilm,
  normalizeSuiteName,
  readCanaryHealth,
  readManifest,
  readTrust,
  replayCanaryHealth,
  suiteConfig,
} from './exam.mjs';
import { readFilm, readJsonFile, readShots, sha256File } from './film.mjs';
import { EXIT_CODES, SKILL_ROOT, VsError, expandHome, resolveVideoLibraryDir } from './paths.mjs';
import { preBudget } from './pre-budget.mjs';

let planFilmFn = null;
try {
  ({ planFilm: planFilmFn } = await import('./plan.mjs'));
} catch (error) {
  if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error;
}
import { loadQcPolicy } from './qc-policy.mjs';
import {
  checkShotFaceReferences,
  filmKey,
  qcKeysDir,
  requiredQcRoutes,
  visionTrustChecksForShot,
} from './qc-vision.mjs';
import { detectLegacyMigration, verifyRehearsal } from './rehearse.mjs';

export const VALID_READY_GATES = Object.freeze(['g0']);

export const CAPABILITY_THRESHOLDS = Object.freeze({
  valid_rate: 0.9,
  canary_hit_rate: 0.9,
  min_trial_packs: 5,
});

const SHOT_TYPE_LABELS = Object.freeze({
  hands_visible: '手部可见镜头（hands_visible）',
  face_closeup: '人物脸部特写镜头（face_closeup）',
  camera_move: '镜头运动/视频动效镜头（camera_move）',
  program_qc: '程序检查覆盖镜头（program_qc）',
});

const RISK_CATEGORY_LABELS = Object.freeze({
  hands_visible: '手部道具/手部可见',
  face_closeup: '人物近景/脸部特写',
  multi_character: '多人对白/多角色',
  camera_move: '镜头运动',
  long_duration: '长镜头',
  low_recipe_first_pass: '低首过率配方',
  native_render: '纯本机渲染',
});

const VALID_TRIAL_CATEGORIES = new Set(['hands', 'likeness', 'motion', 'program']);
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

function asReadError(error, fallbackCode, fallbackMessage) {
  if (error instanceof VsError) {
    return new VsError(EXIT_CODES.ERROR, error.ruleCode || fallbackCode, error.message, error.details);
  }
  const detail = error instanceof Error ? error.message : String(error);
  return new VsError(EXIT_CODES.ERROR, fallbackCode, `${fallbackMessage}：${detail}`);
}

function readPlainFileText(filePath, label, { required = false } = {}) {
  const st = lstatSync(filePath, { throwIfNoEntry: false });
  if (!st) {
    if (required) {
      throw new VsError(EXIT_CODES.ERROR, 'FILE_NOT_FOUND', `找不到${label}：${filePath}`);
    }
    return null;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_FILE', `${label}必须是普通文件（禁止符号链接或目录）：${filePath}`);
  }
  try {
    return readFileSync(filePath, 'utf8');
  } catch (error) {
    throw asReadError(error, 'FILE_UNREADABLE', `无法读取${label}（${filePath}）`);
  }
}

function parseJsonStrict(raw, label, filePath) {
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_JSON', `${label} JSON 解析失败（${filePath}）：${error.message}`);
  }
}

function readRequiredFilmData(dir, { env, configPath }) {
  const dirStat = lstatSync(dir, { throwIfNoEntry: false });
  if (!dirStat || !dirStat.isDirectory()) {
    throw new VsError(EXIT_CODES.ERROR, 'FILM_DIR_NOT_FOUND', `找不到片子目录或不是目录：${dir}`);
  }
  let film;
  try {
    film = readFilm(dir);
  } catch (error) {
    throw asReadError(error, 'FILM_UNREADABLE', `无法读取 film.json（${dir}）`);
  }
  let shots;
  try {
    shots = readShots(dir);
  } catch (error) {
    throw asReadError(error, 'SHOTS_UNREADABLE', `无法读取 shots.json（${dir}）`);
  }
  let bible = null;
  try {
    bible = loadBible(dir, film, { env, configPath })?.data || null;
  } catch (error) {
    throw asReadError(error, 'BIBLE_UNREADABLE', `无法读取设定卡 bible.json（${dir}）`);
  }
  return { film, shots, bible };
}

function readRequiredLibraryData({ libDir, env, configPath, required }) {
  let resolvedLibDir;
  try {
    resolvedLibDir = resolveVideoLibraryDir({ libDir, env, configPath });
  } catch (error) {
    throw asReadError(error, 'LIBRARY_UNAVAILABLE', '无法解析资料库目录');
  }
  const libStat = lstatSync(resolvedLibDir, { throwIfNoEntry: false });
  if (!libStat || !libStat.isDirectory()) {
    throw new VsError(EXIT_CODES.ERROR, 'LIBRARY_NOT_FOUND', `找不到资料库目录或不是目录：${resolvedLibDir}`);
  }
  let manifest;
  try {
    manifest = readManifest(resolvedLibDir, { required });
  } catch (error) {
    throw asReadError(error, 'MANIFEST_UNREADABLE', `无法读取考卷清单（${resolvedLibDir}）`);
  }
  let trust;
  try {
    trust = readTrust(resolvedLibDir, { required });
  } catch (error) {
    throw asReadError(error, 'TRUST_UNREADABLE', `无法读取考卷可信表（${resolvedLibDir}）`);
  }
  return { libDir: resolvedLibDir, manifest, trust };
}

function formatCharacterLabel(character) {
  if (!character) return '未指定角色';
  if (typeof character === 'string') return character;
  return character.name && character.name !== character.id
    ? `${character.id}（${character.name}）`
    : character.id;
}

function formatPct(rate) {
  if (typeof rate !== 'number' || !Number.isFinite(rate)) return '无记录';
  return `${(rate * 100).toFixed(1)}%`;
}

function formatCi(ci) {
  if (!ci || typeof ci.lower !== 'number' || typeof ci.upper !== 'number') return '';
  return `95% CI [${(ci.lower * 100).toFixed(1)}%, ${(ci.upper * 100).toFixed(1)}%]`;
}

function resolveFilmQcMode(dir, film, approvalOpts) {
  const migration = detectLegacyMigration(dir, film);
  if (migration.legacy_migrated) {
    return {
      modern: false,
      legacy_migrated: true,
      legacy_dual_qc: true,
      mode: 'legacy_dual_qc',
    };
  }
  // hasLegacyDualQc 同时校验本地签批与副本。首次退回尚无生效批准，仍以验签后的 production 历史判定新片。
  const legacyDualQc = hasLegacyDualQc(dir, approvalOpts);
  const openings = listGateFilesInDir(join(dir, 'approvals'), 'g0');
  const modern = !legacyDualQc && (
    (film.status === 'draft' && film.video?.approved_model === null && !listAllApprovalFiles(dir).length) ||
    openings.some(({ path }) => {
      if (!readJsonFile(path, '开拍批准').signature) return false;
      return Boolean(verifyApprovalFile(dir, path, {
        ...approvalOpts, gate: 'g0', allowOlderVersion: true, allowNonPass: true, checkCoveredFiles: false,
      }).payload.production);
    })
  );
  return {
    modern,
    legacy_migrated: false,
    legacy_dual_qc: legacyDualQc,
    mode: modern ? 'modern' : 'legacy_dual_qc',
  };
}

// dispatch record 按时间追加，改派只替换原席位。不能从共享题库里有没有备用成绩反推派工。
function readQwenSeats(dir) {
  const path = join(dir, WORKERS_FILE);
  const seats = new Map();
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return seats;
  if (!stat.isFile()) throw new VsError(EXIT_CODES.ERROR, 'WORKERS_UNREADABLE', '派工登记不是普通文件');
  const inactive = new Set(['archived', 'closed', 'replaced', 'inactive', 'released', 'finished', 'removed']);
  try {
    for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      const record = JSON.parse(line);
      const id = record.worker_id || record.session_id;
      if (record.archived || inactive.has(record.status)) {
        for (const [route, worker] of seats) if (worker === id) seats.delete(route);
        continue;
      }
      if (!['qc', 'qc-b'].includes(record.role) || !record.managed_by || !id) continue;
      const route = 'video-' + record.role;
      if (record.model_group === route) seats.delete(route);
      if (record.model_group === 'video-qc-q' && record.route === route) seats.set(route, id);
    }
  } catch {
    throw new VsError(EXIT_CODES.ERROR, 'WORKERS_UNREADABLE', '无法读取派工登记 workers.jsonl');
  }
  return seats;
}

function sortRoutes(routes) {
  const order = ['video-qc', 'video-qc-b'];
  return [...new Set(routes)].sort((a, b) => {
    const ia = order.indexOf(a);
    const ib = order.indexOf(b);
    if (ia !== -1 && ib !== -1) return ia - ib;
    if (ia !== -1) return -1;
    if (ib !== -1) return 1;
    return String(a).localeCompare(String(b));
  });
}

function collectPackKeysReadOnly(libDir, filmDir) {
  const byPack = new Map();
  const root = join(qcKeysDir(libDir), filmKey(filmDir));
  const rootStat = lstatSync(root, { throwIfNoEntry: false });
  if (!rootStat || !rootStat.isDirectory()) return byPack;
  const walk = (cur) => {
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, entry.name);
      const st = lstatSync(full, { throwIfNoEntry: false });
      if (!st || st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        walk(full);
      } else if (st.isFile() && entry.name === 'key.json') {
        const key = readJsonFile(full, `验片包答案 ${full}`);
        if (key && typeof key === 'object' && typeof key.pack_id === 'string' && key.pack_id.trim()) {
          byPack.set(key.pack_id.trim(), key);
        }
      }
    }
  };
  walk(root);
  return byPack;
}

function readTrialRecordsFile(filePath, { required = false } = {}) {
  const raw = readPlainFileText(filePath, '能力试答记录文件', { required });
  if (raw === null) return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];

  let rows;
  if (trimmed.startsWith('[')) {
    const parsed = parseJsonStrict(trimmed, '能力试答记录文件', filePath);
    if (!Array.isArray(parsed)) {
      throw new VsError(EXIT_CODES.ERROR, 'CORRUPT_TRIAL_RECORDS', `能力试答记录须为数组或 JSONL：${filePath}`);
    }
    rows = parsed;
  } else if (trimmed.startsWith('{')) {
    let singleObj = null;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        singleObj = parsed;
      }
    } catch {
      singleObj = null;
    }
    if (singleObj && Array.isArray(singleObj.records)) {
      rows = singleObj.records;
    } else if (singleObj && !trimmed.includes('\n')) {
      rows = [singleObj];
    } else {
      rows = [];
      const lines = raw.split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i].trim();
        if (!line) continue;
        try {
          rows.push(JSON.parse(line));
        } catch (error) {
          throw new VsError(
            EXIT_CODES.ERROR,
            'CORRUPT_TRIAL_RECORDS',
            `能力试答记录第 ${i + 1} 行 JSON 解析失败（${filePath}）：${error.message}`,
          );
        }
      }
    }
  } else {
    throw new VsError(EXIT_CODES.ERROR, 'CORRUPT_TRIAL_RECORDS', `能力试答记录格式无效：${filePath}`);
  }

  return rows.map((row, idx) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      throw new VsError(EXIT_CODES.ERROR, 'CORRUPT_TRIAL_RECORDS', `能力试答记录第 ${idx + 1} 条须为对象（${filePath}）`);
    }
    const rawCat = typeof row.category === 'string' ? row.category.trim().toLowerCase() : '';
    const rawSuite = typeof row.suite === 'string' && row.suite.trim() ? normalizeSuiteName(row.suite) : null;
    let category = rawCat;
    if (!category && rawSuite) {
      if (rawSuite === 'hands') category = 'hands';
      else if (isLikenessSuite(rawSuite)) category = 'likeness';
      else if (rawSuite === 'motion') category = 'motion';
      else if (rawSuite === 'grain' || rawSuite === 'program') category = 'program';
    }
    if (!VALID_TRIAL_CATEGORIES.has(category)) {
      throw new VsError(
        EXIT_CODES.ERROR,
        'CORRUPT_TRIAL_RECORDS',
        `能力试答记录第 ${idx + 1} 条缺少合法 category（hands|likeness|motion|program）：${filePath}`,
      );
    }
    if (typeof row.valid !== 'boolean') {
      throw new VsError(
        EXIT_CODES.ERROR,
        'CORRUPT_TRIAL_RECORDS',
        `能力试答记录第 ${idx + 1} 条缺少布尔字段 valid：${filePath}`,
      );
    }
    const canary = row.canary === 'caught' || row.canary === 'missed' ? row.canary : null;
    if (row.canary !== undefined && row.canary !== null && canary === null) {
      throw new VsError(
        EXIT_CODES.ERROR,
        'CORRUPT_TRIAL_RECORDS',
        `能力试答记录第 ${idx + 1} 条 canary 字段非法（仅允许 caught|missed|null）：${filePath}`,
      );
    }
    return {
      category,
      suite: rawSuite,
      route: typeof row.route === 'string' && row.route.trim() ? row.route.trim() : null,
      pack_id: typeof row.pack_id === 'string' && row.pack_id.trim() ? row.pack_id.trim() : `trial-${idx + 1}`,
      valid: row.valid,
      canary,
      canary_item: typeof row.canary_item === 'string' && row.canary_item.trim() ? row.canary_item.trim() : null,
      model_readback:
        typeof row.model_readback === 'string' && row.model_readback.trim() ? row.model_readback.trim() : null,
      recorded_at: typeof row.recorded_at === 'string' && row.recorded_at.trim() ? row.recorded_at.trim() : null,
      source: 'trial_file',
    };
  });
}

function scanFilmQcDataReadOnly(filmDir, libDir, film, shots) {
  const qcRoot = join(filmDir, 'qc');
  const shotsById = new Map(shots.map((s) => [s.id, s]));
  const likenessSuite = likenessSuiteForFilm(film);
  const visionTrials = { hands: [], likeness: [] };
  const programTrials = { program: [], motion: [] };
  const canaryObservations = new Map();
  const sampleShotQc = new Map();
  let hasVisionRecordsFile = false;

  const qcStat = lstatSync(qcRoot, { throwIfNoEntry: false });
  if (!qcStat) {
    return { visionTrials, programTrials, canaryObservations, sampleShotQc, hasVisionRecordsFile };
  }
  if (qcStat.isSymbolicLink() || !qcStat.isDirectory()) {
    throw new VsError(EXIT_CODES.ERROR, 'QC_DIR_INVALID', `qc 必须是普通目录：${qcRoot}`);
  }

  const keysByPack = collectPackKeysReadOnly(libDir, filmDir);

  const ensureSampleQc = (shotId) => {
    if (!sampleShotQc.has(shotId)) {
      sampleShotQc.set(shotId, {
        keyframe_qc_passed: false,
        video_qc_passed: false,
        keyframe_reports: 0,
        video_reports: 0,
      });
    }
    return sampleShotQc.get(shotId);
  };

  for (const shotEntry of readdirSync(qcRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const shotId = shotEntry.name;
    const shotDir = join(qcRoot, shotId);
    const shotStat = lstatSync(shotDir, { throwIfNoEntry: false });
    if (!shotStat || shotStat.isSymbolicLink() || !shotStat.isDirectory()) continue;
    const shot = shotsById.get(shotId) || null;

    for (const attEntry of readdirSync(shotDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!/^v\d+$/.test(attEntry.name)) continue;
      const attDir = join(shotDir, attEntry.name);
      const attStat = lstatSync(attDir, { throwIfNoEntry: false });
      if (!attStat || attStat.isSymbolicLink() || !attStat.isDirectory()) continue;

      // 1) vision-records.jsonl（只读统计真实路由有效率与读回模型）
      const vrPath = join(attDir, 'vision-records.jsonl');
      const vrRaw = readPlainFileText(vrPath, `验片记录 ${vrPath}`, { required: false });
      if (vrRaw !== null) {
        hasVisionRecordsFile = true;
        const lines = vrRaw.split(/\r?\n/);
        for (let i = 0; i < lines.length; i += 1) {
          const line = lines[i].trim();
          if (!line) continue;
          let rec;
          try {
            rec = JSON.parse(line);
          } catch (error) {
            throw new VsError(
              EXIT_CODES.ERROR,
              'CORRUPT_VISION_RECORDS',
              `${vrPath} 第 ${i + 1} 行不是合法 JSON：${error.message}`,
            );
          }
          if (!rec || typeof rec !== 'object' || Array.isArray(rec)) continue;
          const packId = typeof rec.pack_id === 'string' && rec.pack_id.trim() ? rec.pack_id.trim() : null;
          const key = packId ? keysByPack.get(packId) : null;
          const keyCanarySuite = key?.canary?.suite ? normalizeSuiteName(key.canary.suite) : null;
          const route = typeof rec.route === 'string' && rec.route.trim() ? rec.route.trim() : null;
          const modelReadback =
            typeof rec.model_readback === 'string' && rec.model_readback.trim() ? rec.model_readback.trim() : null;
          const valid = Boolean(rec.valid);
          const entry = {
            pack_id: packId || `${shotId}/${attEntry.name}#${rec.seq ?? i + 1}`,
            route,
            valid,
            model_readback: modelReadback,
            recorded_at: typeof rec.recorded_at === 'string' ? rec.recorded_at : null,
            source: 'vision_records',
          };

          const cats = new Set();
          if (keyCanarySuite === 'hands') cats.add('hands');
          if (keyCanarySuite && (keyCanarySuite === likenessSuite || isLikenessSuite(keyCanarySuite))) {
            cats.add('likeness');
          }
          if (shot?.hands_visible) cats.add('hands');
          if (shot?.face_closeup) cats.add('likeness');
          if (cats.size === 0 && keyCanarySuite === null && shot && visionTrustChecksForShot(shot, film, false).length) {
            for (const s of visionTrustChecksForShot(shot, film, false)) {
              if (s === 'hands') cats.add('hands');
              else if (isLikenessSuite(s)) cats.add('likeness');
            }
          }
          for (const cat of cats) {
            visionTrials[cat].push(entry);
          }

          const canaryOutcome = rec.canary === 'caught' || rec.canary === 'missed' ? rec.canary : null;
          const keyCanaryItem =
            typeof key?.canary?.exam_item === 'string' && key.canary.exam_item.trim()
              ? key.canary.exam_item.trim()
              : null;
          if (canaryOutcome && keyCanarySuite && keyCanaryItem) {
            const validMissed =
              canaryOutcome !== 'missed' ||
              (Array.isArray(rec.reasons) && rec.reasons.includes('CANARY_MISSED'));
            const sessionId = extractCanarySessionId(rec);
            if (validMissed && sessionId) {
              if (!canaryObservations.has(keyCanarySuite)) canaryObservations.set(keyCanarySuite, []);
              canaryObservations.get(keyCanarySuite).push({
                suite: keyCanarySuite,
                item_id: keyCanaryItem,
                route,
                pack_id: packId,
                session_id: sessionId,
                outcome: canaryOutcome,
                source: 'vision_records',
              });
            }
          }
        }
      }

      // 2) program.json（只读统计程序检查与运动检查有效记录）
      const progPath = join(attDir, 'program.json');
      const progRaw = readPlainFileText(progPath, `程序检查 ${progPath}`, { required: false });
      if (progRaw !== null) {
        const prog = parseJsonStrict(progRaw, '程序检查 program.json', progPath);
        if (prog && typeof prog === 'object' && !Array.isArray(prog)) {
          const valid = typeof prog.pass === 'boolean' || Boolean(prog.checks);
          const item = {
            pack_id: `${shotId}/${attEntry.name}/program`,
            route: 'program',
            valid,
            model_readback: null,
            recorded_at: typeof prog.checked_at === 'string' ? prog.checked_at : null,
            source: 'program_json',
          };
          programTrials.program.push(item);
          const hasMotion =
            prog.kind === 'video' ||
            Boolean(
              prog.checks &&
                (Object.hasOwn(prog.checks, 'motion') ||
                  Object.hasOwn(prog.checks, 'video_motion') ||
                  Object.hasOwn(prog.checks, 'camera_motion')),
            );
          if (hasMotion) {
            programTrials.motion.push(item);
          }
        }
      }

      // 3) report.json（只读统计代表性样片是否已跑完出图→验片→视频→验片）
      const repPath = join(attDir, 'report.json');
      const repRaw = readPlainFileText(repPath, `验片报告 ${repPath}`, { required: false });
      if (repRaw !== null) {
        const rep = parseJsonStrict(repRaw, '验片报告 report.json', repPath);
        if (rep && typeof rep === 'object' && !Array.isArray(rep)) {
          const passed = rep.verdict === 'pass' || rep.pass === true;
          const kind = typeof rep.kind === 'string' ? rep.kind.trim().toLowerCase() : null;
          const bucket = ensureSampleQc(shotId);
          if (kind === 'keyframe') {
            bucket.keyframe_reports += 1;
            if (passed) bucket.keyframe_qc_passed = true;
          } else if (kind === 'video') {
            bucket.video_reports += 1;
            if (passed) bucket.video_qc_passed = true;
          }
        }
      }
    }
  }

  return { visionTrials, programTrials, canaryObservations, sampleShotQc, hasVisionRecordsFile };
}

function emptyQcScan() {
  return {
    visionTrials: { hands: [], likeness: [] },
    programTrials: { program: [], motion: [] },
    canaryObservations: new Map(),
    sampleShotQc: new Map(),
    hasVisionRecordsFile: false,
  };
}

function resolveTrialRouteKey(rec, expectedRoutes) {
  if (rec.route) return rec.route;
  if (expectedRoutes.length === 1) return expectedRoutes[0];
  return null;
}

function summarizeCanaryForSuite({
  libDir,
  suite,
  manifestSuite,
  healthData = null,
  replayedSuites,
  visionCanaryObs = [],
  explicitTrials,
  expectedRoutes = [],
  canaryHealthReadable = true,
}) {
  const baseSummary =
    replayedSuites?.[suite] ||
    (canaryHealthReadable ? buildSuiteCanaryHealthSummary(libDir, suite, manifestSuite || null) : { suite, items: [] });

  // 保留每道题来自 exam.mjs 的停抽/封存/撤下元数据，观测计数由三类来源统一按路由筛选与去重后重新聚合
  const itemMap = new Map();
  for (const item of baseSummary.items || []) {
    itemMap.set(item.id, {
      ...item,
      shown: 0,
      caught: 0,
      missed: 0,
      hit_rate: null,
    });
  }

  const unifiedObservations = [];

  // 来源 1：资料库 canary-health.json 的带会话观测（严格沿用 exam.mjs:dedupeCanaryObservations 的会话有效性与 key 去重判据）
  const suiteHealthItems = healthData?.suites?.[suite]?.items;
  if (suiteHealthItems && typeof suiteHealthItems === 'object') {
    for (const [itemId, itemEntry] of Object.entries(suiteHealthItems)) {
      if (!itemEntry || !Array.isArray(itemEntry.observations)) continue;
      const seenHealthKeys = new Set();
      for (const obs of itemEntry.observations) {
        if (!obs || typeof obs !== 'object') continue;
        if (obs.outcome !== 'caught' && obs.outcome !== 'missed') continue;
        const sid = normalizeSessionRef(obs.session_id);
        if (!sid) continue;
        const packId = typeof obs.pack_id === 'string' && obs.pack_id.trim() ? obs.pack_id.trim() : null;
        const healthKey =
          typeof obs.key === 'string' && obs.key.trim()
            ? obs.key.trim()
            : packId
              ? `${sid}::${packId}`
              : sid;
        if (seenHealthKeys.has(healthKey)) continue;
        seenHealthKeys.add(healthKey);
        unifiedObservations.push({
          item_id: itemId,
          route: typeof obs.route === 'string' && obs.route.trim() ? obs.route.trim() : null,
          pack_id: packId,
          session_id: sid,
          outcome: obs.outcome,
          source: 'canary_health',
        });
      }
    }
  }

  // 来源 2：片内 qc/*/v*/vision-records.jsonl 的带路由对照题观测
  for (const obs of visionCanaryObs || []) {
    if (!obs || (obs.outcome !== 'caught' && obs.outcome !== 'missed')) continue;
    unifiedObservations.push({
      item_id: obs.item_id || null,
      route: obs.route || null,
      pack_id: obs.pack_id || null,
      session_id: obs.session_id || null,
      outcome: obs.outcome,
      source: 'vision_records',
    });
  }

  // 来源 3：显式 --trials 或片内 qc/readiness-trials.jsonl 的对照题观测
  for (const rec of explicitTrials || []) {
    if (rec.canary !== 'caught' && rec.canary !== 'missed') continue;
    unifiedObservations.push({
      item_id: rec.canary_item || null,
      route: rec.route || null,
      pack_id: rec.pack_id || null,
      session_id: null,
      outcome: rec.canary,
      source: 'trial_file',
    });
  }

  const expectedRouteSet = new Set(expectedRoutes);
  const seenPackKeys = new Set();
  const seenPackRouteKeys = new Set();
  const seenSessionKeys = new Set();
  let offRouteIgnored = 0;
  let duplicateSkipped = 0;
  let extraShown = 0;
  let extraCaught = 0;
  let extraMissed = 0;

  // 带题号记录始终优先于无题号记录处理，保证同 route+pack_id 跨来源/同文件任意顺序去重一致
  const orderedObservations = [
    ...unifiedObservations.filter((o) => Boolean(o.item_id)),
    ...unifiedObservations.filter((o) => !o.item_id),
  ];

  for (const obs of orderedObservations) {
    const routeKey = expectedRouteSet.size > 0 ? resolveTrialRouteKey(obs, expectedRoutes) : (obs.route || '');
    if (expectedRouteSet.size > 0 && (!routeKey || !expectedRouteSet.has(routeKey))) {
      offRouteIgnored += 1;
      continue;
    }

    if (obs.pack_id) {
      const fullKey = `${routeKey}\0${obs.pack_id}\0${obs.item_id || ''}`;
      const packRouteKey = `${routeKey}\0${obs.pack_id}`;
      if (seenPackKeys.has(fullKey) || (!obs.item_id && seenPackRouteKeys.has(packRouteKey))) {
        duplicateSkipped += 1;
        continue;
      }
      seenPackKeys.add(fullKey);
      seenPackRouteKeys.add(packRouteKey);
    } else if (obs.session_id) {
      const sessKey = `${routeKey}\0sess:${obs.session_id}\0${obs.item_id || ''}`;
      if (seenSessionKeys.has(sessKey)) {
        duplicateSkipped += 1;
        continue;
      }
      seenSessionKeys.add(sessKey);
    }

    if (obs.item_id) {
      const existing = itemMap.get(obs.item_id) || {
        id: obs.item_id,
        shown: 0,
        caught: 0,
        missed: 0,
        hit_rate: null,
        sessions: 0,
        caught_sessions: 0,
        missed_sessions: 0,
        status: 'active',
        status_label: '在用',
        paused: false,
        paused_reason: null,
      };
      existing.shown += 1;
      if (obs.outcome === 'caught') existing.caught += 1;
      else existing.missed += 1;
      existing.hit_rate = existing.shown > 0 ? Number((existing.caught / existing.shown).toFixed(4)) : null;
      itemMap.set(obs.item_id, existing);
    } else {
      extraShown += 1;
      if (obs.outcome === 'caught') extraCaught += 1;
      else extraMissed += 1;
    }
  }

  const items = [...itemMap.values()];
  let totalShown = extraShown;
  let totalCaught = extraCaught;
  let totalMissed = extraMissed;
  for (const it of items) {
    totalShown += Number(it.shown || 0);
    totalCaught += Number(it.caught || 0);
    totalMissed += Number(it.missed || 0);
  }
  const hitRate = totalShown > 0 ? Number((totalCaught / totalShown).toFixed(4)) : null;
  const lowHitItems = items
    .filter(
      (it) =>
        (it.shown > 0 && typeof it.hit_rate === 'number' && it.hit_rate < CAPABILITY_THRESHOLDS.canary_hit_rate) ||
        Boolean(it.paused),
    )
    .map((it) => ({
      id: it.id,
      shown: it.shown,
      caught: it.caught,
      missed: it.missed,
      hit_rate: it.hit_rate,
      paused: Boolean(it.paused),
      status: it.status,
      status_label: it.status_label,
      paused_reason: it.paused_reason || null,
    }));
  const pausedItems = items
    .filter((it) => Boolean(it.paused))
    .map((it) => ({
      id: it.id,
      shown: it.shown,
      caught: it.caught,
      missed: it.missed,
      hit_rate: it.hit_rate,
      status: it.status,
      status_label: it.status_label,
      paused_reason: it.paused_reason || null,
    }));

  return {
    applicable: true,
    threshold: CAPABILITY_THRESHOLDS.canary_hit_rate,
    total_shown: totalShown,
    total_caught: totalCaught,
    total_missed: totalMissed,
    hit_rate: hitRate,
    off_route_ignored: offRouteIgnored,
    duplicate_skipped: duplicateSkipped,
    items: items.map((it) => ({
      id: it.id,
      shown: it.shown,
      caught: it.caught,
      missed: it.missed,
      hit_rate: it.hit_rate,
      paused: Boolean(it.paused),
      status: it.status,
      status_label: it.status_label,
    })),
    low_hit_items: lowHitItems,
    paused_items: pausedItems,
  };
}

function summarizeTrialRecords(records, expectedRoutes, routeMetaByRoute) {
  const expectedRouteSet = new Set(expectedRoutes);
  const byRoute = new Map();
  for (const r of expectedRoutes) {
    byRoute.set(r, {
      route: r,
      trial_packs: 0,
      valid_packs: 0,
      valid_rate: null,
      models_readback: new Set(),
      exam_status: routeMetaByRoute.get(r)?.status ?? null,
      exam_model_readback: routeMetaByRoute.get(r)?.model_readback ?? null,
    });
    const m = routeMetaByRoute.get(r)?.model_readback;
    if (m) byRoute.get(r).models_readback.add(m);
  }

  let totalPacks = 0;
  let validPacks = 0;
  let offRoutePacksIgnored = 0;
  let duplicatePacksSkipped = 0;
  const seenPacks = new Set();
  const allModels = new Set();
  for (const meta of routeMetaByRoute.values()) {
    if (meta?.model_readback) allModels.add(meta.model_readback);
  }

  for (const rec of records) {
    const routeKey = resolveTrialRouteKey(rec, expectedRoutes);
    if (!routeKey || !expectedRouteSet.has(routeKey)) {
      offRoutePacksIgnored += 1;
      continue;
    }
    const dedupKey = `${routeKey}\0${rec.pack_id}`;
    if (seenPacks.has(dedupKey)) {
      duplicatePacksSkipped += 1;
      continue;
    }
    seenPacks.add(dedupKey);

    totalPacks += 1;
    if (rec.valid) validPacks += 1;
    if (rec.model_readback) allModels.add(rec.model_readback);
    const bucket = byRoute.get(routeKey);
    bucket.trial_packs += 1;
    if (rec.valid) bucket.valid_packs += 1;
    if (rec.model_readback) bucket.models_readback.add(rec.model_readback);
  }

  const routeSummaries = [...byRoute.values()].map((b) => ({
    route: b.route,
    exam_status: b.exam_status,
    trial_packs: b.trial_packs,
    valid_packs: b.valid_packs,
    valid_rate: b.trial_packs > 0 ? Number((b.valid_packs / b.trial_packs).toFixed(4)) : null,
    models_readback: [...b.models_readback].sort(),
  }));

  return {
    trial_packs: totalPacks,
    valid_packs: validPacks,
    valid_rate: totalPacks > 0 ? Number((validPacks / totalPacks).toFixed(4)) : null,
    off_route_packs_ignored: offRoutePacksIgnored,
    duplicate_packs_skipped: duplicatePacksSkipped,
    models_readback: [...allModels].sort(),
    routes: routeSummaries,
  };
}

function buildCapabilityBlock({
  filmDir,
  libDir,
  film,
  shots,
  filmRoutes,
  suiteShots,
  requiredSuites,
  manifest,
  trust,
  env,
  configPath,
  trialsPath,
  qcScan,
  preserveBlockingFailure = false,
  qcScanReadError = null,
}) {
  const readErrors = [];
  if (qcScanReadError) {
    readErrors.push({
      code: qcScanReadError.ruleCode || 'QC_SCAN_UNREADABLE',
      message: qcScanReadError instanceof Error ? qcScanReadError.message : String(qcScanReadError),
      source: join(filmDir, 'qc'),
    });
  }

  // 1) 若存在显式 --trials 或片内 qc/readiness-trials.jsonl，只读加载
  //    显式 --trials 损坏始终退出 1；自动发现的片内文件在已存在管线阻断项时记诊断风险、保留退出码 2
  let explicitTrials = [];
  let trialSourcePath = null;
  if (trialsPath) {
    const resolvedTrials = resolve(expandHome(trialsPath, env));
    explicitTrials = readTrialRecordsFile(resolvedTrials, { required: true });
    trialSourcePath = resolvedTrials;
  } else {
    const defaultTrials = join(filmDir, 'qc', 'readiness-trials.jsonl');
    const st = lstatSync(defaultTrials, { throwIfNoEntry: false });
    if (st) {
      if (preserveBlockingFailure) {
        try {
          explicitTrials = readTrialRecordsFile(defaultTrials, { required: true });
          trialSourcePath = defaultTrials;
        } catch (error) {
          readErrors.push({
            code: error.ruleCode || 'TRIAL_RECORDS_UNREADABLE',
            message: error instanceof Error ? error.message : String(error),
            source: defaultTrials,
          });
        }
      } else {
        explicitTrials = readTrialRecordsFile(defaultTrials, { required: true });
        trialSourcePath = defaultTrials;
      }
    }
  }

  // 2) 只读读取对照题体检（canary-health.json + 如有 vision-records.jsonl 则内存重放，绝不落盘）
  let canaryHealthReadable = true;
  let healthData = null;
  try {
    healthData = readCanaryHealth(libDir, { required: false });
  } catch (error) {
    const wrapped = asReadError(error, 'CANARY_HEALTH_UNREADABLE', `无法读取对照题体检记录（${libDir}）`);
    if (preserveBlockingFailure) {
      canaryHealthReadable = false;
      readErrors.push({
        code: wrapped.ruleCode || 'CANARY_HEALTH_UNREADABLE',
        message: wrapped.message,
        source: libDir,
      });
    } else {
      throw wrapped;
    }
  }

  let replayedSuites = null;
  if (qcScan.hasVisionRecordsFile) {
    try {
      const replayed = replayCanaryHealth({
        filmDir,
        libDir,
        env,
        configPath,
        write: false,
      });
      replayedSuites = replayed.suites || {};
    } catch (error) {
      const wrapped = asReadError(error, 'CANARY_REPLAY_UNREADABLE', `只读重放对照题命中率失败（${filmDir}）`);
      if (preserveBlockingFailure) {
        readErrors.push({
          code: wrapped.ruleCode || 'CANARY_REPLAY_UNREADABLE',
          message: wrapped.message,
          source: filmDir,
        });
      } else {
        throw wrapped;
      }
    }
  }

  const requiredSuiteByName = new Map(requiredSuites.map((s) => [s.suite, s]));
  const likenessSuite = likenessSuiteForFilm(film);
  const sortedFilmRoutes = sortRoutes([...filmRoutes]);
  const explicitByCategory = {
    hands: explicitTrials.filter((r) => r.category === 'hands'),
    likeness: explicitTrials.filter((r) => r.category === 'likeness'),
    motion: explicitTrials.filter((r) => r.category === 'motion'),
    program: explicitTrials.filter((r) => r.category === 'program'),
  };

  const risks = [];
  const pendingDispositions = [];
  const categories = {};

  const pushRiskAndDisposition = ({
    code,
    categoryKey,
    suite,
    route = null,
    pauseShotTypes,
    affectedShots,
    summary,
    metrics,
    recommendedAction,
  }) => {
    const cleanTypes = [...new Set(pauseShotTypes)];
    risks.push({
      block: 'capability',
      category: categoryKey,
      code,
      suite,
      ...(route ? { route } : {}),
      affected_shot_types: cleanTypes,
      affected_shots: affectedShots,
      summary,
      metrics,
    });
    pendingDispositions.push({
      id: `${categoryKey}:${code}${route ? `:${route}` : ''}`,
      block: 'capability',
      category: categoryKey,
      code,
      suite,
      ...(route ? { route } : {}),
      pause_shot_types: cleanTypes,
      pause_shot_type_labels: cleanTypes.map((t) => SHOT_TYPE_LABELS[t] || t),
      affected_shots: affectedShots,
      reason: summary,
      recommended_action: recommendedAction,
    });
  };

  const shotsById = new Map(shots.map((s) => [s.id, s]));

  // --- 类别 1：hands ---
  {
    const required = suiteShots.has('hands');
    const affectedShots = suiteShots.get('hands') || [];
    const handsAffectedObjs = affectedShots.map((id) => shotsById.get(id)).filter(Boolean);
    const handsPauseShotTypes = [];
    if (handsAffectedObjs.some((s) => Boolean(s.hands_visible))) handsPauseShotTypes.push('hands_visible');
    if (handsAffectedObjs.some((s) => Boolean(s.face_closeup) && !s.hands_visible)) {
      handsPauseShotTypes.push('face_closeup');
    }
    if (handsPauseShotTypes.length === 0) handsPauseShotTypes.push('hands_visible');
    const handsPauseLabels = handsPauseShotTypes.map((t) => SHOT_TYPE_LABELS[t] || t).join('、');

    const reqInfo = requiredSuiteByName.get('hands') || null;
    const expectedRoutes = reqInfo ? reqInfo.required_routes : sortedFilmRoutes;
    const routeMeta = new Map((reqInfo?.routes || []).map((r) => [r.route, r]));
    const combinedTrials = [...qcScan.visionTrials.hands, ...explicitByCategory.hands];
    const trialSummary = summarizeTrialRecords(combinedTrials, expectedRoutes, routeMeta);
    const canarySummary = summarizeCanaryForSuite({
      libDir,
      suite: 'hands',
      manifestSuite: manifest.suites?.hands || null,
      healthData,
      replayedSuites,
      visionCanaryObs: qcScan.canaryObservations?.get('hands') || [],
      explicitTrials: explicitByCategory.hands,
      expectedRoutes,
      canaryHealthReadable,
    });

    const catRisks = [];
    if (required) {
      const canaryLow =
        (canarySummary.hit_rate !== null && canarySummary.hit_rate < CAPABILITY_THRESHOLDS.canary_hit_rate) ||
        canarySummary.low_hit_items.length > 0;
      if (canaryLow) {
        const lowListText = canarySummary.low_hit_items
          .map((it) => `${it.id}（${formatPct(it.hit_rate)}，${it.caught}/${it.shown}${it.paused ? '，已停抽' : ''}）`)
          .join('、');
        const summary =
          canarySummary.low_hit_items.length > 0
            ? `hands 对照题命中率低于 90%（综合 ${formatPct(canarySummary.hit_rate)}，异常题：${lowListText}）`
            : `hands 对照题综合命中率 ${formatPct(canarySummary.hit_rate)} 低于 90% 达标线`;
        catRisks.push('CANARY_HIT_RATE_LOW');
        pushRiskAndDisposition({
          code: 'CANARY_HIT_RATE_LOW',
          categoryKey: 'hands',
          suite: 'hands',
          pauseShotTypes: handsPauseShotTypes,
          affectedShots,
          summary,
          metrics: {
            canary_hit_rate: canarySummary.hit_rate,
            threshold: CAPABILITY_THRESHOLDS.canary_hit_rate,
            total_shown: canarySummary.total_shown,
            total_caught: canarySummary.total_caught,
            total_missed: canarySummary.total_missed,
            low_hit_items: canarySummary.low_hit_items,
            paused_items: canarySummary.paused_items,
          },
          recommendedAction: `先停${handsPauseLabels}自动放行，主控复核停抽/低命中对照题或改换验片路由与方法，其余非受影响镜头照常开拍`,
        });
      } else if (canarySummary.total_shown === 0 || canarySummary.hit_rate === null) {
        catRisks.push('CANARY_EVIDENCE_MISSING');
        pushRiskAndDisposition({
          code: 'CANARY_EVIDENCE_MISSING',
          categoryKey: 'hands',
          suite: 'hands',
          pauseShotTypes: handsPauseShotTypes,
          affectedShots,
          summary: 'hands 缺少本片真实路由对照题命中观测，无法确认对照题命中率 ≥ 90%',
          metrics: {
            canary_hit_rate: null,
            total_shown: 0,
            threshold: CAPABILITY_THRESHOLDS.canary_hit_rate,
          },
          recommendedAction: `先停${handsPauseLabels}批量放行，在真实路由补足含 hands 对照题的试答并确认命中率 ≥ 90%，其余非受影响镜头照常开拍`,
        });
      }

      const lowValidRoutes = trialSummary.routes.filter(
        (r) => r.trial_packs > 0 && r.valid_rate < CAPABILITY_THRESHOLDS.valid_rate,
      );
      const overallValidLow =
        trialSummary.trial_packs > 0 && trialSummary.valid_rate < CAPABILITY_THRESHOLDS.valid_rate;
      if (overallValidLow || lowValidRoutes.length > 0) {
        const lowRouteText = lowValidRoutes
          .map((r) => `${r.route}=${formatPct(r.valid_rate)}（${r.valid_packs}/${r.trial_packs}）`)
          .join('、');
        const validSummary = overallValidLow
          ? `hands 真实路由试答有效率 ${formatPct(trialSummary.valid_rate)}（${trialSummary.valid_packs}/${trialSummary.trial_packs}）低于 90% 达标线${lowRouteText ? `（未达标路由：${lowRouteText}）` : ''}`
          : `hands 存在路由试答有效率低于 90% 达标线（未达标路由：${lowRouteText}；综合 ${formatPct(trialSummary.valid_rate)}，${trialSummary.valid_packs}/${trialSummary.trial_packs}）`;
        catRisks.push('TRIAL_VALID_RATE_LOW');
        pushRiskAndDisposition({
          code: 'TRIAL_VALID_RATE_LOW',
          categoryKey: 'hands',
          suite: 'hands',
          pauseShotTypes: handsPauseShotTypes,
          affectedShots,
          summary: validSummary,
          metrics: {
            valid_rate: trialSummary.valid_rate,
            valid_packs: trialSummary.valid_packs,
            trial_packs: trialSummary.trial_packs,
            threshold: CAPABILITY_THRESHOLDS.valid_rate,
            low_valid_routes: lowValidRoutes.map((r) => ({
              route: r.route,
              valid_packs: r.valid_packs,
              trial_packs: r.trial_packs,
              valid_rate: r.valid_rate,
            })),
            routes: trialSummary.routes,
          },
          recommendedAction: `先停${handsPauseLabels}批量放行，核查无效答卷原因并修正提示或改换路由，其余非受影响镜头照常开拍`,
        });
      }

      const shortRoutes = trialSummary.routes.filter((r) => r.trial_packs < CAPABILITY_THRESHOLDS.min_trial_packs);
      if (trialSummary.trial_packs < CAPABILITY_THRESHOLDS.min_trial_packs || shortRoutes.length > 0) {
        const shortDetail = shortRoutes.map((r) => `${r.route}=${r.trial_packs}包`).join('、');
        catRisks.push('TRIAL_PACKS_INSUFFICIENT');
        pushRiskAndDisposition({
          code: 'TRIAL_PACKS_INSUFFICIENT',
          categoryKey: 'hands',
          suite: 'hands',
          pauseShotTypes: handsPauseShotTypes,
          affectedShots,
          summary: `hands 真实路由已有去重试答 ${trialSummary.trial_packs} 包（${shortDetail || '未达标'}），不足每路 ${CAPABILITY_THRESHOLDS.min_trial_packs} 包`,
          metrics: {
            trial_packs: trialSummary.trial_packs,
            min_trial_packs: CAPABILITY_THRESHOLDS.min_trial_packs,
            off_route_packs_ignored: trialSummary.off_route_packs_ignored,
            duplicate_packs_skipped: trialSummary.duplicate_packs_skipped,
            routes: trialSummary.routes,
          },
          recommendedAction: `开拍前或首批试拍在真实路由补足 hands 至少 5 个不重复试答包并核验有效率 ≥ 90%，期间${handsPauseLabels}先停批量放行`,
        });
      }

      const untrustedRoutes = (reqInfo?.routes || []).filter((r) => r.status !== 'trusted');
      if (untrustedRoutes.length > 0) {
        catRisks.push('EXAM_UNTRUSTED');
        for (const ur of untrustedRoutes) {
          pushRiskAndDisposition({
            code: ur.code || 'EXAM_UNTRUSTED',
            categoryKey: 'hands',
            suite: 'hands',
            route: ur.route,
            pauseShotTypes: handsPauseShotTypes,
            affectedShots,
            summary: ur.reason || `hands 考卷在路由 ${ur.route} 上状态为 ${ur.status}`,
            metrics: { route: ur.route, status: ur.status, model_readback: ur.model_readback ?? null },
            recommendedAction: `按管线要求重考 hands 考卷或调整验片路由，${handsPauseLabels}先停放行`,
          });
        }
      }
    }

    categories.hands = {
      category: 'hands',
      suite: 'hands',
      required,
      status: !required ? 'not_applicable' : catRisks.length === 0 ? 'ready' : 'risk',
      ok: !required || catRisks.length === 0,
      exam_status: reqInfo ? reqInfo.suite_status : (trust.suites?.hands?.status ?? null),
      affected_shots: affectedShots,
      affected_shot_types: required ? handsPauseShotTypes : [],
      trial_packs: trialSummary.trial_packs,
      valid_packs: trialSummary.valid_packs,
      valid_rate: trialSummary.valid_rate,
      models_readback: trialSummary.models_readback,
      routes: trialSummary.routes,
      canary: canarySummary,
      risk_codes: catRisks,
    };
  }

  // --- 类别 2：likeness ---
  {
    const required = suiteShots.has(likenessSuite);
    const affectedShots = suiteShots.get(likenessSuite) || [];
    const reqInfo = requiredSuiteByName.get(likenessSuite) || null;
    const expectedRoutes = reqInfo ? reqInfo.required_routes : sortedFilmRoutes;
    const routeMeta = new Map((reqInfo?.routes || []).map((r) => [r.route, r]));
    const combinedTrials = [...qcScan.visionTrials.likeness, ...explicitByCategory.likeness];
    const trialSummary = summarizeTrialRecords(combinedTrials, expectedRoutes, routeMeta);
    const canarySummary = summarizeCanaryForSuite({
      libDir,
      suite: likenessSuite,
      manifestSuite: manifest.suites?.[likenessSuite] || null,
      healthData,
      replayedSuites,
      visionCanaryObs: qcScan.canaryObservations?.get(likenessSuite) || [],
      explicitTrials: explicitByCategory.likeness,
      expectedRoutes,
      canaryHealthReadable,
    });

    const routeEntries = reqInfo?.routes || [];
    const insufficientRoutes = routeEntries.filter((r) => r.status === STATUS_INSUFFICIENT_SAMPLE);
    const blockingUntrustedRoutes = routeEntries.filter(
      (r) => r.status !== 'trusted' && r.status !== STATUS_INSUFFICIENT_SAMPLE,
    );
    const firstCi = routeEntries.find((r) => r.recall_ci)?.recall_ci ?? null;
    const defectItems = routeEntries.find((r) => typeof r.defect_items === 'number')?.defect_items ?? null;

    let examStatusVal = reqInfo ? reqInfo.suite_status : (trust.suites?.[likenessSuite]?.status ?? null);
    if (insufficientRoutes.length > 0 && blockingUntrustedRoutes.length === 0) {
      examStatusVal = STATUS_INSUFFICIENT_SAMPLE;
    }

    const catRisks = [];
    if (required) {
      if (insufficientRoutes.length > 0) {
        catRisks.push('EXAM_INSUFFICIENT_SAMPLE');
        const ciText = formatCi(insufficientRoutes[0].recall_ci || firstCi);
        const countText =
          typeof defectItems === 'number' ? `${defectItems}/${LIKENESS_MIN_DEFECT_ITEMS}` : `<${LIKENESS_MIN_DEFECT_ITEMS}`;
        pushRiskAndDisposition({
          code: 'EXAM_INSUFFICIENT_SAMPLE',
          categoryKey: 'likeness',
          suite: likenessSuite,
          pauseShotTypes: ['face_closeup'],
          affectedShots,
          summary: `${likenessSuite} 考卷样本不足（在用走样题 ${countText} 道，少于 ${LIKENESS_MIN_DEFECT_ITEMS} 道${ciText ? `，${ciText}` : ''}），暂不下可信/不可信结论`,
          metrics: {
            exam_status: STATUS_INSUFFICIENT_SAMPLE,
            defect_items: defectItems,
            min_defect_items: LIKENESS_MIN_DEFECT_ITEMS,
            recall_ci: insufficientRoutes[0].recall_ci || firstCi,
            routes: insufficientRoutes.map((r) => ({
              route: r.route,
              status: r.status,
              model_readback: r.model_readback ?? null,
              recall_ci: r.recall_ci ?? null,
              defect_items: r.defect_items ?? null,
            })),
          },
          recommendedAction:
            '先停人物脸部特写镜头（face_closeup）自动放行，补足 likeness 走样题至至少 10 道后重考，或由主控登记特写观察项进 480P 粗剪，其余非特写镜头照常开拍',
        });
      }

      if (blockingUntrustedRoutes.length > 0) {
        catRisks.push('EXAM_UNTRUSTED');
        for (const ur of blockingUntrustedRoutes) {
          const ciText = formatCi(ur.recall_ci);
          pushRiskAndDisposition({
            code: ur.code || 'EXAM_UNTRUSTED',
            categoryKey: 'likeness',
            suite: likenessSuite,
            route: ur.route,
            pauseShotTypes: ['face_closeup'],
            affectedShots,
            summary: `${ur.reason || `${likenessSuite} 考卷在路由 ${ur.route} 上状态为 ${ur.status}`}${ciText ? `（${ciText}）` : ''}`,
            metrics: {
              route: ur.route,
              status: ur.status,
              model_readback: ur.model_readback ?? null,
              defect_items: ur.defect_items ?? defectItems,
              min_defect_items: LIKENESS_MIN_DEFECT_ITEMS,
              recall_ci: ur.recall_ci ?? null,
            },
            recommendedAction:
              '先停人物脸部特写镜头（face_closeup）自动放行，按主控处置方案登记特写观察项进 480P 粗剪或重考人物考卷',
          });
        }
      }

      const canaryLow =
        (canarySummary.hit_rate !== null && canarySummary.hit_rate < CAPABILITY_THRESHOLDS.canary_hit_rate) ||
        canarySummary.low_hit_items.length > 0;
      if (canaryLow) {
        catRisks.push('CANARY_HIT_RATE_LOW');
        pushRiskAndDisposition({
          code: 'CANARY_HIT_RATE_LOW',
          categoryKey: 'likeness',
          suite: likenessSuite,
          pauseShotTypes: ['face_closeup'],
          affectedShots,
          summary: `${likenessSuite} 对照题命中率 ${formatPct(canarySummary.hit_rate)} 低于 90% 达标线`,
          metrics: {
            canary_hit_rate: canarySummary.hit_rate,
            threshold: CAPABILITY_THRESHOLDS.canary_hit_rate,
            low_hit_items: canarySummary.low_hit_items,
            paused_items: canarySummary.paused_items,
          },
          recommendedAction: '先停人物脸部特写镜头（face_closeup）自动放行，主控复核停抽/低命中对照题，其余非受影响镜头照常开拍',
        });
      } else if (canarySummary.total_shown === 0 || canarySummary.hit_rate === null) {
        catRisks.push('CANARY_EVIDENCE_MISSING');
        pushRiskAndDisposition({
          code: 'CANARY_EVIDENCE_MISSING',
          categoryKey: 'likeness',
          suite: likenessSuite,
          pauseShotTypes: ['face_closeup'],
          affectedShots,
          summary: `${likenessSuite} 缺少本片真实路由对照题命中观测，无法确认对照题命中率 ≥ 90%`,
          metrics: {
            canary_hit_rate: null,
            total_shown: 0,
            threshold: CAPABILITY_THRESHOLDS.canary_hit_rate,
          },
          recommendedAction: '先停人物脸部特写镜头（face_closeup）批量放行，在真实路由补足含 likeness 对照题的试答并确认命中率 ≥ 90%，其余非受影响镜头照常开拍',
        });
      }

      const lowValidRoutes = trialSummary.routes.filter(
        (r) => r.trial_packs > 0 && r.valid_rate < CAPABILITY_THRESHOLDS.valid_rate,
      );
      const overallValidLow =
        trialSummary.trial_packs > 0 && trialSummary.valid_rate < CAPABILITY_THRESHOLDS.valid_rate;
      if (overallValidLow || lowValidRoutes.length > 0) {
        const lowRouteText = lowValidRoutes
          .map((r) => `${r.route}=${formatPct(r.valid_rate)}（${r.valid_packs}/${r.trial_packs}）`)
          .join('、');
        const validSummary = overallValidLow
          ? `${likenessSuite} 真实路由试答有效率 ${formatPct(trialSummary.valid_rate)}（${trialSummary.valid_packs}/${trialSummary.trial_packs}）低于 90% 达标线${lowRouteText ? `（未达标路由：${lowRouteText}）` : ''}`
          : `${likenessSuite} 存在路由试答有效率低于 90% 达标线（未达标路由：${lowRouteText}；综合 ${formatPct(trialSummary.valid_rate)}，${trialSummary.valid_packs}/${trialSummary.trial_packs}）`;
        catRisks.push('TRIAL_VALID_RATE_LOW');
        pushRiskAndDisposition({
          code: 'TRIAL_VALID_RATE_LOW',
          categoryKey: 'likeness',
          suite: likenessSuite,
          pauseShotTypes: ['face_closeup'],
          affectedShots,
          summary: validSummary,
          metrics: {
            valid_rate: trialSummary.valid_rate,
            valid_packs: trialSummary.valid_packs,
            trial_packs: trialSummary.trial_packs,
            threshold: CAPABILITY_THRESHOLDS.valid_rate,
            low_valid_routes: lowValidRoutes.map((r) => ({
              route: r.route,
              valid_packs: r.valid_packs,
              trial_packs: r.trial_packs,
              valid_rate: r.valid_rate,
            })),
            routes: trialSummary.routes,
          },
          recommendedAction: '先停人物脸部特写镜头（face_closeup）批量放行，核查无效答卷原因并修正提示或改换路由',
        });
      }

      const shortRoutes = trialSummary.routes.filter((r) => r.trial_packs < CAPABILITY_THRESHOLDS.min_trial_packs);
      if (trialSummary.trial_packs < CAPABILITY_THRESHOLDS.min_trial_packs || shortRoutes.length > 0) {
        const shortDetail = shortRoutes.map((r) => `${r.route}=${r.trial_packs}包`).join('、');
        catRisks.push('TRIAL_PACKS_INSUFFICIENT');
        pushRiskAndDisposition({
          code: 'TRIAL_PACKS_INSUFFICIENT',
          categoryKey: 'likeness',
          suite: likenessSuite,
          pauseShotTypes: ['face_closeup'],
          affectedShots,
          summary: `${likenessSuite} 真实路由已有去重试答 ${trialSummary.trial_packs} 包（${shortDetail || '未达标'}），不足每路 ${CAPABILITY_THRESHOLDS.min_trial_packs} 包`,
          metrics: {
            trial_packs: trialSummary.trial_packs,
            min_trial_packs: CAPABILITY_THRESHOLDS.min_trial_packs,
            off_route_packs_ignored: trialSummary.off_route_packs_ignored,
            duplicate_packs_skipped: trialSummary.duplicate_packs_skipped,
            routes: trialSummary.routes,
          },
          recommendedAction:
            '开拍前或首批试拍在真实路由补足 likeness 至少 5 个不重复试答包并核验有效率 ≥ 90%，期间特写镜头先停批量放行',
        });
      }
    }

    categories.likeness = {
      category: 'likeness',
      suite: likenessSuite,
      required,
      status: !required ? 'not_applicable' : catRisks.length === 0 ? 'ready' : 'risk',
      ok: !required || catRisks.length === 0,
      exam_status: examStatusVal,
      defect_items: defectItems,
      min_defect_items: LIKENESS_MIN_DEFECT_ITEMS,
      recall_ci: firstCi,
      affected_shots: affectedShots,
      affected_shot_types: required ? ['face_closeup'] : [],
      trial_packs: trialSummary.trial_packs,
      valid_packs: trialSummary.valid_packs,
      valid_rate: trialSummary.valid_rate,
      models_readback: trialSummary.models_readback,
      routes: trialSummary.routes,
      canary: canarySummary,
      risk_codes: catRisks,
    };
  }

  // --- 类别 3：motion（程序运动检测校准与试答） ---
  {
    const motionShots = shots.filter((s) => Boolean(s.camera_move)).map((s) => s.id);
    const required = motionShots.length > 0;
    const motionEntry = trust.suites?.motion || null;
    const examStatusVal = motionEntry?.status ?? 'untrusted';
    const combinedTrials = [...qcScan.programTrials.motion, ...explicitByCategory.motion];
    const trialSummary = summarizeTrialRecords(
      combinedTrials,
      ['program'],
      new Map([['program', { status: examStatusVal, model_readback: null }]]),
    );
    const catRisks = [];

    if (required) {
      if (examStatusVal !== 'trusted') {
        catRisks.push('EXAM_UNTRUSTED');
        pushRiskAndDisposition({
          code: 'EXAM_UNTRUSTED',
          categoryKey: 'motion',
          suite: 'motion',
          pauseShotTypes: ['camera_move'],
          affectedShots: motionShots,
          summary: `motion 程序校准状态为 ${examStatusVal}，尚未达到 trusted`,
          metrics: { exam_status: examStatusVal },
          recommendedAction: '先停高运动镜头（camera_move）自动放行，补跑 vs.mjs exam program --suite motion 校准',
        });
      }
      if (trialSummary.trial_packs > 0 && trialSummary.valid_rate < CAPABILITY_THRESHOLDS.valid_rate) {
        catRisks.push('TRIAL_VALID_RATE_LOW');
        pushRiskAndDisposition({
          code: 'TRIAL_VALID_RATE_LOW',
          categoryKey: 'motion',
          suite: 'motion',
          pauseShotTypes: ['camera_move'],
          affectedShots: motionShots,
          summary: `motion 试答有效率 ${formatPct(trialSummary.valid_rate)} 低于 90% 达标线`,
          metrics: {
            valid_rate: trialSummary.valid_rate,
            valid_packs: trialSummary.valid_packs,
            trial_packs: trialSummary.trial_packs,
            threshold: CAPABILITY_THRESHOLDS.valid_rate,
          },
          recommendedAction: '先停镜头运动类（camera_move）自动放行，排查运动检查异常后再恢复',
        });
      }
      if (trialSummary.trial_packs < CAPABILITY_THRESHOLDS.min_trial_packs) {
        catRisks.push('TRIAL_PACKS_INSUFFICIENT');
        pushRiskAndDisposition({
          code: 'TRIAL_PACKS_INSUFFICIENT',
          categoryKey: 'motion',
          suite: 'motion',
          pauseShotTypes: ['camera_move'],
          affectedShots: motionShots,
          summary: `motion 已有试答 ${trialSummary.trial_packs} 包，不足 ${CAPABILITY_THRESHOLDS.min_trial_packs} 包`,
          metrics: {
            trial_packs: trialSummary.trial_packs,
            min_trial_packs: CAPABILITY_THRESHOLDS.min_trial_packs,
          },
          recommendedAction: '补足 motion 至少 5 包试答记录并核验有效率 ≥ 90%，期间镜头运动类镜头由主控人工复核',
        });
      }
    }

    categories.motion = {
      category: 'motion',
      suite: 'motion',
      required,
      status: !required ? 'not_applicable' : catRisks.length === 0 ? 'ready' : 'risk',
      ok: !required || catRisks.length === 0,
      exam_status: examStatusVal,
      affected_shots: motionShots,
      affected_shot_types: required ? ['camera_move'] : [],
      trial_packs: trialSummary.trial_packs,
      valid_packs: trialSummary.valid_packs,
      valid_rate: trialSummary.valid_rate,
      models_readback: trialSummary.models_readback,
      routes: trialSummary.routes,
      canary: { applicable: false, hit_rate: null, items: [], low_hit_items: [], paused_items: [] },
      risk_codes: catRisks,
    };
  }

  // --- 类别 4：program（程序质检校准与试答） ---
  {
    const required = shots.length > 0;
    const allShotIds = shots.map((s) => s.id);
    const grainEntry = trust.suites?.grain || null;
    const examStatusVal = grainEntry?.status ?? 'untrusted';
    const combinedTrials = [...qcScan.programTrials.program, ...explicitByCategory.program];
    const trialSummary = summarizeTrialRecords(
      combinedTrials,
      ['program'],
      new Map([['program', { status: examStatusVal, model_readback: null }]]),
    );
    const catRisks = [];

    if (required) {
      if (examStatusVal !== 'trusted') {
        catRisks.push('EXAM_UNTRUSTED');
        pushRiskAndDisposition({
          code: 'EXAM_UNTRUSTED',
          categoryKey: 'program',
          suite: 'grain',
          pauseShotTypes: ['program_qc'],
          affectedShots: allShotIds,
          summary: `program（grain）程序校准状态为 ${examStatusVal}，尚未达到 trusted`,
          metrics: { exam_status: examStatusVal },
          recommendedAction: '补跑 vs.mjs exam program --suite grain 校准，未校准前程序提示按主控 24 小时处置口径人工复核',
        });
      }
      if (trialSummary.trial_packs > 0 && trialSummary.valid_rate < CAPABILITY_THRESHOLDS.valid_rate) {
        catRisks.push('TRIAL_VALID_RATE_LOW');
        pushRiskAndDisposition({
          code: 'TRIAL_VALID_RATE_LOW',
          categoryKey: 'program',
          suite: 'grain',
          pauseShotTypes: ['program_qc'],
          affectedShots: allShotIds,
          summary: `program 试答有效率 ${formatPct(trialSummary.valid_rate)} 低于 90% 达标线`,
          metrics: {
            valid_rate: trialSummary.valid_rate,
            valid_packs: trialSummary.valid_packs,
            trial_packs: trialSummary.trial_packs,
            threshold: CAPABILITY_THRESHOLDS.valid_rate,
          },
          recommendedAction: '排查程序检查失败原因并复跑，期间程序提示项由主控人工复核',
        });
      }
      if (trialSummary.trial_packs < CAPABILITY_THRESHOLDS.min_trial_packs) {
        catRisks.push('TRIAL_PACKS_INSUFFICIENT');
        pushRiskAndDisposition({
          code: 'TRIAL_PACKS_INSUFFICIENT',
          categoryKey: 'program',
          suite: 'grain',
          pauseShotTypes: ['program_qc'],
          affectedShots: allShotIds,
          summary: `program 已有试答 ${trialSummary.trial_packs} 包，不足 ${CAPABILITY_THRESHOLDS.min_trial_packs} 包`,
          metrics: {
            trial_packs: trialSummary.trial_packs,
            min_trial_packs: CAPABILITY_THRESHOLDS.min_trial_packs,
          },
          recommendedAction: '补足 program 至少 5 包试答记录并核验有效率 ≥ 90%',
        });
      }
    }

    categories.program = {
      category: 'program',
      suite: 'grain',
      required,
      status: !required ? 'not_applicable' : catRisks.length === 0 ? 'ready' : 'risk',
      ok: !required || catRisks.length === 0,
      exam_status: examStatusVal,
      affected_shots: allShotIds,
      affected_shot_types: required ? ['program_qc'] : [],
      trial_packs: trialSummary.trial_packs,
      valid_packs: trialSummary.valid_packs,
      valid_rate: trialSummary.valid_rate,
      models_readback: trialSummary.models_readback,
      routes: trialSummary.routes,
      canary: { applicable: false, hit_rate: null, items: [], low_hit_items: [], paused_items: [] },
      risk_codes: catRisks,
    };
  }

  for (const err of readErrors) {
    risks.push({
      block: 'capability',
      category: 'capability',
      code: 'CAPABILITY_READ_ERROR',
      suite: null,
      affected_shot_types: [],
      affected_shots: [],
      summary: `读取片内能力证据失败（因存在管线阻断项，保留退出码 2）：${err.message}`,
      metrics: {
        error_code: err.code,
        source: err.source,
      },
    });
    pendingDispositions.push({
      id: `capability:CAPABILITY_READ_ERROR:${err.code}`,
      block: 'capability',
      category: 'capability',
      code: 'CAPABILITY_READ_ERROR',
      suite: null,
      pause_shot_types: [],
      pause_shot_type_labels: [],
      affected_shots: [],
      reason: `读取片内能力证据失败：${err.message}`,
      recommended_action: '先解决管线硬停阻断项，并修复损坏的片内试答/验片/对照题记录后重跑 ready',
    });
  }

  const ok = readErrors.length === 0 && Object.values(categories).every((c) => c.ok);
  return {
    block: {
      ok,
      status: readErrors.length > 0 ? 'read_error' : ok ? 'ready' : 'risk',
      thresholds: CAPABILITY_THRESHOLDS,
      trial_source: trialSourcePath,
      categories,
      ...(readErrors.length > 0 ? { read_errors: readErrors } : {}),
    },
    risks,
    pendingDispositions,
  };
}

function deriveShotRiskCategories(planShot) {
  const b = planShot.risk_breakdown || {};
  const cats = [];
  if (Number(b.hands_visible || 0) > 0) cats.push('hands_visible');
  if (Number(b.face_closeup || 0) > 0) cats.push('face_closeup');
  if (Number(b.extra_character || 0) > 0) cats.push('multi_character');
  if (Number(b.camera_move || 0) > 0) cats.push('camera_move');
  if (Number(b.long_duration || 0) > 0) cats.push('long_duration');
  if (Number(b.low_recipe_first_pass || 0) > 0) cats.push('low_recipe_first_pass');
  if (planShot.recommended_mode === 'B' || planShot.current_mode === 'B') cats.push('native_render');
  return cats;
}

const FALLBACK_PLAN_WEIGHTS = Object.freeze({
  schema: 1,
  sample_count: 3,
  duration_threshold_sec: 8,
  weights: {
    hands_visible: 2,
    face_closeup: 2,
    camera_move: 2,
    extra_character: 1,
    long_duration: 1,
    low_recipe_first_pass: 1,
  },
  mode_c_shot_types: ['vehicle', 'transition', 'scene_transition', 'garage_transition', 'vehicle_transition'],
});

function fallbackPlanFilm(filmDir, { film, shots }) {
  const weightsPath = join(SKILL_ROOT, 'config', 'plan-weights.json');
  const config = existsSync(weightsPath)
    ? readJsonFile(weightsPath, '风险分权重 plan-weights.json')
    : FALLBACK_PLAN_WEIGHTS;
  const weights = config.weights || {};
  const sampleCount = Number.isInteger(config.sample_count) ? config.sample_count : 3;
  const durationThreshold = typeof config.duration_threshold_sec === 'number' ? config.duration_threshold_sec : 8;
  const modeCTypes = new Set((config.mode_c_shot_types || []).map((t) => String(t).trim().toLowerCase()));
  const evaluated = shots.map((shot, idx) => {
    const durationSec = typeof shot.duration_sec === 'number' && Number.isFinite(shot.duration_sec) ? shot.duration_sec : 0;
    const charCount = Array.isArray(shot.characters) ? shot.characters.length : 0;
    const breakdown = {
      hands_visible: shot.hands_visible ? Number(weights.hands_visible || 0) : 0,
      face_closeup: shot.face_closeup ? Number(weights.face_closeup || 0) : 0,
      camera_move: shot.camera_move ? Number(weights.camera_move || 0) : 0,
      extra_character: Math.max(0, charCount - 1) * Number(weights.extra_character || 0),
      long_duration: durationSec > durationThreshold ? Number(weights.long_duration || 0) : 0,
      low_recipe_first_pass: 0,
    };
    const riskScore = Object.values(breakdown).reduce((sum, v) => sum + v, 0);
    const shotType = String(shot.shot_type || '').trim();
    const recommendedMode = modeCTypes.has(shotType.toLowerCase()) ? 'C' : 'A';
    return {
      index: idx,
      id: shot.id,
      shot_type: shotType,
      duration_sec: durationSec,
      current_mode: shot.mode || 'A',
      recommended_mode: recommendedMode,
      risk_score: riskScore,
      risk_breakdown: breakdown,
    };
  });
  const ranked = [...evaluated].sort((a, b) => (b.risk_score !== a.risk_score ? b.risk_score - a.risk_score : a.index - b.index));
  const sampleShots = ranked.slice(0, Math.min(sampleCount, ranked.length)).map((s) => s.id);
  return {
    ok: true,
    film_dir: filmDir,
    codename: film?.codename || '',
    weights_version: config.schema || 1,
    sample_shots: sampleShots,
    shots: evaluated,
  };
}

function buildRepresentativeSamplesBlock({ filmDir, film, shots, libDir, env, configPath, sampleShotQc }) {
  let planResult;
  try {
    planResult = planFilmFn
      ? planFilmFn(filmDir, { libDir, env, configPath })
      : fallbackPlanFilm(filmDir, { film, shots });
  } catch (error) {
    throw asReadError(error, 'PLAN_UNREADABLE', `无法调用 plan 计算代表性样片清单（${filmDir}）`);
  }

  const shotById = new Map((planResult.shots || []).map((s) => [s.id, s]));
  const items = [];
  const highRiskShotTypes = [];
  const seenTypes = new Set();
  const highRiskCategories = [];
  const seenCategories = new Set();

  for (const shotId of planResult.sample_shots || []) {
    const pShot = shotById.get(shotId);
    if (!pShot) continue;
    const riskCategories = deriveShotRiskCategories(pShot);
    for (const c of riskCategories) {
      if (!seenCategories.has(c)) {
        seenCategories.add(c);
        highRiskCategories.push(c);
      }
    }
    const shotType = typeof pShot.shot_type === 'string' ? pShot.shot_type.trim() : '';
    if (shotType && !seenTypes.has(shotType)) {
      seenTypes.add(shotType);
      highRiskShotTypes.push(shotType);
    }

    const qc = sampleShotQc.get(shotId) || {
      keyframe_qc_passed: false,
      video_qc_passed: false,
      keyframe_reports: 0,
      video_reports: 0,
    };
    const isNativeOnly = pShot.recommended_mode === 'B' || pShot.current_mode === 'B';
    const completed = isNativeOnly ? qc.video_qc_passed : qc.keyframe_qc_passed && qc.video_qc_passed;

    items.push({
      shot_id: shotId,
      shot_type: shotType,
      risk_score: pShot.risk_score,
      risk_breakdown: pShot.risk_breakdown,
      risk_categories: riskCategories,
      risk_category_labels: riskCategories.map((c) => RISK_CATEGORY_LABELS[c] || c),
      current_mode: pShot.current_mode,
      recommended_mode: pShot.recommended_mode,
      duration_sec: pShot.duration_sec,
      keyframe_qc_passed: qc.keyframe_qc_passed,
      video_qc_passed: qc.video_qc_passed,
      completed,
    });
  }

  const completedCount = items.filter((i) => i.completed).length;
  const ok = items.length === 0 || completedCount === items.length;
  const incompleteShots = items.filter((i) => !i.completed).map((i) => i.shot_id);

  const risks = [];
  const pendingDispositions = [];
  if (!ok) {
    const typeSummary = highRiskShotTypes.length ? highRiskShotTypes.join('、') : '未分类';
    const summary = `代表性样片尚未全部跑通（已完成 ${completedCount}/${items.length}，待完成：${incompleteShots.join('、')}；高风险镜头类型：${typeSummary}）`;
    risks.push({
      block: 'representative_samples',
      category: 'representative_samples',
      code: 'REPRESENTATIVE_SAMPLES_INCOMPLETE',
      suite: null,
      affected_shot_types: highRiskShotTypes,
      affected_shots: incompleteShots,
      summary,
      metrics: {
        completed_count: completedCount,
        total_count: items.length,
        sample_shots: planResult.sample_shots || [],
        high_risk_shot_types: highRiskShotTypes,
      },
    });
    pendingDispositions.push({
      id: 'representative_samples:REPRESENTATIVE_SAMPLES_INCOMPLETE',
      block: 'representative_samples',
      category: 'representative_samples',
      code: 'REPRESENTATIVE_SAMPLES_INCOMPLETE',
      suite: null,
      pause_shot_types: highRiskShotTypes,
      pause_shot_type_labels: highRiskShotTypes,
      affected_shots: incompleteShots,
      reason: summary,
      recommended_action:
        '按 plan 选出的代表性样片清单先跑通「出图→验片→视频→验片」闭环并落盘证据，不拦签开拍，未跑通前同类型高风险镜头谨慎放量',
    });
  }

  return {
    block: {
      ok,
      status: ok ? 'ready' : 'risk',
      source: 'plan',
      weights_version: planResult.weights_version,
      sample_shots: planResult.sample_shots || [],
      high_risk_shot_types: highRiskShotTypes,
      high_risk_categories: highRiskCategories,
      completed_count: completedCount,
      total_count: items.length,
      items,
    },
    risks,
    pendingDispositions,
  };
}

function normalizeDrillEntry(raw, fallbackSource) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      status: 'not_run',
      g0_verified: null,
      egress_verified: null,
      source: null,
      detail: '尚未记录快照演练结果',
    };
  }
  const g0Verified = typeof raw.g0_verified === 'boolean' ? raw.g0_verified : null;
  const egressVerified = typeof raw.egress_verified === 'boolean' ? raw.egress_verified : null;
  let status;
  if (raw.status === 'passed' || raw.status === 'failed' || raw.status === 'not_run') {
    status = raw.status;
  } else if (typeof raw.passed === 'boolean') {
    status = raw.passed ? 'passed' : 'failed';
  } else if (g0Verified !== null && egressVerified !== null) {
    status = g0Verified && egressVerified ? 'passed' : 'failed';
  } else {
    status = 'failed';
  }
  if (status === 'passed' && (g0Verified === false || egressVerified === false)) {
    status = 'failed';
  }
  return {
    status,
    g0_verified: g0Verified,
    egress_verified: egressVerified,
    source: fallbackSource,
    detail: typeof raw.detail === 'string' && raw.detail.trim() ? raw.detail.trim() : null,
  };
}

function buildApprovalCarryoverBlock({
  filmDir,
  approvalOpts,
  env,
  carryoverReportPath,
  preserveBlockingFailure = false,
}) {
  const filmJsonSha = sha256File(join(filmDir, 'film.json'));

  // 1) 当前片子在盘签批只读状态
  const g0Files = listGateFilesInDir(join(filmDir, 'approvals'), 'g0');
  const egressFiles = listGateFilesInDir(join(filmDir, 'approvals'), 'egress');
  let g0Verified = false;
  let g0HasFingerprints = false;
  let g0Reason = null;
  if (g0Files.length > 0) {
    try {
      const g0Res = verifyGate(filmDir, 'g0', approvalOpts);
      g0Verified = true;
      g0HasFingerprints = hasShotFingerprints(g0Res?.payload || null);
    } catch (error) {
      g0Verified = false;
      g0Reason = error instanceof Error ? error.message : String(error);
    }
  }

  let egressVerified = false;
  let egressReason = null;
  if (egressFiles.length > 0) {
    try {
      verifyGate(filmDir, 'egress', approvalOpts);
      egressVerified = true;
    } catch (error) {
      egressVerified = false;
      egressReason = error instanceof Error ? error.message : String(error);
    }
  }

  // 2) 只读核对 rehearse verify 状态（绝不写入任何文件）
  let rehearseSummary = null;
  let rehearseReportObj = null;
  try {
    const rv = verifyRehearsal(filmDir, { env });
    rehearseSummary = {
      ok: Boolean(rv.ok),
      required: Boolean(rv.required),
      status: rv.status,
      report_path: rv.report_path || null,
      report_sha256: rv.report_sha256 || null,
      reason: rv.reason || null,
    };
    if (rv.report_path && existsSync(rv.report_path)) {
      const raw = readPlainFileText(rv.report_path, '演练报告', { required: false });
      if (raw !== null) {
        try {
          rehearseReportObj = JSON.parse(raw);
        } catch {
          rehearseReportObj = null;
        }
      }
    }
  } catch (error) {
    rehearseSummary = {
      ok: false,
      required: null,
      status: 'unavailable',
      report_path: null,
      report_sha256: null,
      reason: error instanceof Error ? error.message : String(error),
    };
  }

  // 3) 读取签批承接演练报告（显式参数优先，否则片内 review/evidence/approval-carryover.json，再退回 rehearse 报告内嵌字段）
  //    显式 --carryover-report 损坏始终退出 1；自动发现的片内文件在已存在管线阻断项时记诊断风险、保留退出码 2
  let reportObj = null;
  let reportSource = null;
  let reportSha = null;
  let carryoverReadError = null;

  if (carryoverReportPath) {
    const resolvedPath = resolve(expandHome(carryoverReportPath, env));
    const raw = readPlainFileText(resolvedPath, '签批承接演练报告', { required: true });
    reportObj = parseJsonStrict(raw, '签批承接演练报告', resolvedPath);
    if (!reportObj || typeof reportObj !== 'object' || Array.isArray(reportObj)) {
      throw new VsError(EXIT_CODES.ERROR, 'INVALID_CARRYOVER_REPORT', `签批承接演练报告须为 JSON 对象：${resolvedPath}`);
    }
    reportSource = resolvedPath;
    reportSha = sha256File(resolvedPath);
  } else {
    const defaultPath = join(filmDir, 'review', 'evidence', 'approval-carryover.json');
    const st = lstatSync(defaultPath, { throwIfNoEntry: false });
    if (st) {
      const readAutoCarryover = () => {
        const raw = readPlainFileText(defaultPath, '签批承接演练报告', { required: true });
        const parsed = parseJsonStrict(raw, '签批承接演练报告', defaultPath);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new VsError(EXIT_CODES.ERROR, 'INVALID_CARRYOVER_REPORT', `签批承接演练报告须为 JSON 对象：${defaultPath}`);
        }
        return parsed;
      };
      if (preserveBlockingFailure) {
        try {
          reportObj = readAutoCarryover();
          reportSource = defaultPath;
          reportSha = sha256File(defaultPath);
        } catch (error) {
          carryoverReadError = {
            code: error.ruleCode || 'CARRYOVER_REPORT_UNREADABLE',
            message: error instanceof Error ? error.message : String(error),
            source: defaultPath,
          };
          reportSource = defaultPath;
        }
      } else {
        reportObj = readAutoCarryover();
        reportSource = defaultPath;
        reportSha = sha256File(defaultPath);
      }
    } else if (rehearseReportObj && typeof rehearseReportObj.approval_carryover === 'object') {
      reportObj = rehearseReportObj.approval_carryover;
      reportSource = rehearseSummary?.report_path || 'rehearse_report';
      reportSha = rehearseSummary?.report_sha256 || null;
    }
  }

  const drillsRaw = reportObj?.drills && typeof reportObj.drills === 'object' ? reportObj.drills : reportObj;
  const adoptDrill = normalizeDrillEntry(drillsRaw?.adopt_character_ref, reportSource);
  const upgradeDrill = normalizeDrillEntry(drillsRaw?.single_shot_upgrade, reportSource);

  const rawReportFilmSha =
    typeof reportObj?.film_json_sha256 === 'string' && reportObj.film_json_sha256.trim()
      ? reportObj.film_json_sha256.trim().toLowerCase()
      : null;
  const reportFilmSha = rawReportFilmSha && SHA256_HEX_RE.test(rawReportFilmSha) ? rawReportFilmSha : null;
  const missingFingerprint = Boolean(reportObj && !reportFilmSha);
  const stale = Boolean(reportObj && reportFilmSha && reportFilmSha !== filmJsonSha);
  const fingerprintBound = Boolean(reportObj && reportFilmSha && reportFilmSha === filmJsonSha);

  const adoptPassed =
    adoptDrill.status === 'passed' && adoptDrill.g0_verified === true && adoptDrill.egress_verified === true;
  const upgradePassed =
    upgradeDrill.status === 'passed' && upgradeDrill.g0_verified === true && upgradeDrill.egress_verified === true;
  const ok = Boolean(!carryoverReadError && reportObj && fingerprintBound && !stale && adoptPassed && upgradePassed);

  const risks = [];
  const pendingDispositions = [];
  if (!ok) {
    let code;
    let summary;
    if (carryoverReadError) {
      code = 'APPROVAL_CARRYOVER_READ_ERROR';
      summary = `读取片内签批承接演练报告失败（因存在管线阻断项，保留退出码 2）：${carryoverReadError.message}`;
    } else if (missingFingerprint) {
      code = 'APPROVAL_CARRYOVER_UNBOUND';
      summary = '签批承接演练报告缺少有效的 film_json_sha256 指纹绑定，无法确认属于当前片子版本，需重演并写入指纹';
    } else if (stale) {
      code = 'APPROVAL_CARRYOVER_STALE';
      summary = `签批承接演练报告的 film.json 指纹（${reportFilmSha}）与当前片子（${filmJsonSha}）不一致，需重演`;
    } else if (adoptDrill.status === 'failed' || upgradeDrill.status === 'failed' || (reportObj && (!adoptPassed || !upgradePassed))) {
      code = 'APPROVAL_CARRYOVER_FAILED';
      const failedParts = [];
      if (!adoptPassed) failedParts.push(`补登参考图（status=${adoptDrill.status}, g0=${adoptDrill.g0_verified}, egress=${adoptDrill.egress_verified}）`);
      if (!upgradePassed) failedParts.push(`单镜升版（status=${upgradeDrill.status}, g0=${upgradeDrill.g0_verified}, egress=${upgradeDrill.egress_verified}）`);
      summary = `签批承接演练未全部通过：${failedParts.join('；')}`;
    } else {
      code = 'APPROVAL_CARRYOVER_NOT_VERIFIED';
      summary = '尚未记录「补登参考图」与「单镜升版」快照签批承接演练结果';
    }

    risks.push({
      block: 'approval_carryover',
      category: 'approval_carryover',
      code,
      suite: null,
      affected_shot_types: [],
      affected_shots: [],
      summary,
      metrics: {
        stale,
        fingerprint_bound: fingerprintBound,
        adopt_character_ref: adoptDrill,
        single_shot_upgrade: upgradeDrill,
        report_source: reportSource,
        ...(carryoverReadError ? { read_error: carryoverReadError } : {}),
      },
    });
    pendingDispositions.push({
      id: `approval_carryover:${code}`,
      block: 'approval_carryover',
      category: 'approval_carryover',
      code,
      suite: null,
      pause_shot_types: [],
      pause_shot_type_labels: [],
      affected_shots: [],
      reason: summary,
      recommended_action: carryoverReadError
        ? '先解决管线硬停阻断项，并修复损坏的 review/evidence/approval-carryover.json 后重跑 ready'
        : '在隔离快照上演练「补登参考图」与「单镜升版」各一次，确认 g0 与外传签批仍能验签并归档带 film_json_sha256 的报告；不拦签开拍',
    });
  }

  return {
    block: {
      ok,
      status: ok
        ? 'ready'
        : carryoverReadError
          ? 'read_error'
          : missingFingerprint
            ? 'unbound'
            : stale
              ? 'stale'
              : reportObj
                ? 'risk'
                : 'not_run',
      report_source: reportSource,
      report_sha256: reportSha,
      film_json_sha256: filmJsonSha,
      fingerprint_bound: fingerprintBound,
      stale,
      ...(carryoverReadError ? { read_error: carryoverReadError } : {}),
      drills: {
        adopt_character_ref: adoptDrill,
        single_shot_upgrade: upgradeDrill,
      },
      live_gates: {
        g0: {
          files_count: g0Files.length,
          verified: g0Verified,
          has_shot_fingerprints: g0HasFingerprints,
          ...(g0Reason ? { reason: g0Reason } : {}),
        },
        egress: {
          files_count: egressFiles.length,
          verified: egressVerified,
          ...(egressReason ? { reason: egressReason } : {}),
        },
      },
      rehearse_verify: rehearseSummary,
    },
    risks,
    pendingDispositions,
  };
}

export function checkReadiness(
  filmDir,
  { gate = 'g0', env = process.env, configPath, pubPath, libDir, trialsPath, carryoverReportPath } = {},
) {
  if (typeof filmDir !== 'string' || !filmDir.trim()) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_FILM', 'ready 需要提供 --film <目录>');
  }
  const cleanGate = typeof gate === 'string' ? gate.trim().toLowerCase() : '';
  if (!VALID_READY_GATES.includes(cleanGate)) {
    throw new VsError(
      EXIT_CODES.ERROR,
      'INVALID_GATE',
      `ready 目前仅支持 --gate g0，收到：${String(gate || '空')}`,
    );
  }

  const dir = resolve(filmDir);
  const approvalOpts = { env, configPath, ...(pubPath ? { pubPath } : {}) };
  const { film, shots, bible } = readRequiredFilmData(dir, { env, configPath });
  const { libDir: resolvedLibDir, manifest, trust } = readRequiredLibraryData({
    libDir, env, configPath, required: shots.some(shot => visionTrustChecksForShot(shot, film).length > 0),
  });

  // 1. 判定新片 / 迁入双路策略
  let qcMode;
  try {
    qcMode = resolveFilmQcMode(dir, film, approvalOpts);
  } catch (error) {
    if (error instanceof VsError && error.exitCode === EXIT_CODES.ERROR) {
      throw error;
    }
    throw asReadError(error, 'APPROVAL_UNREADABLE', `无法读取片子开拍批准状态（${dir}）`);
  }

  // 2. 读取旧片验片约定（如存在）
  let policy = null;
  let policyIssue = null;
  if (!qcMode.modern) {
    try {
      policy = loadQcPolicy(dir, approvalOpts);
    } catch (error) {
      if (error instanceof VsError && error.exitCode === EXIT_CODES.CHECK_FAILED) {
        policyIssue = {
          category: 'exams',
          suite: null,
          route: null,
          code: error.ruleCode || 'POLICY_INVALID',
          reason: error.message,
        };
      } else {
        throw asReadError(error, 'POLICY_UNREADABLE', `无法读取验片约定（${join(dir, 'qc', 'policy.json')}）`);
      }
    }
  }

  // 3. 检查 ①：face_closeup 目标角色独立对照图（复用 qc-vision 特写判据）
  const faceIssues = [];
  let checkedFaceShots = 0;
  for (const shot of shots) {
    if (!shot?.face_closeup) continue;
    checkedFaceShots += 1;
    try {
      const faceCheck = checkShotFaceReferences(dir, shot, {
        film,
        bible,
        libDir: resolvedLibDir,
        manifest,
        onCharacterError(error) {
          faceIssues.push({
            shot: shot.id,
            character: error.details?.character,
            code: error.ruleCode,
            reason: `脸部特写镜头 ${shot.id} 对照图校验未通过：${error.message}`,
          });
        },
        env,
        configPath,
      });
      if (faceCheck.unspecifiedCharacters) {
        faceIssues.push({
          shot: shot.id,
          character: null,
          code: 'NO_CHARACTER_REFERENCE',
          reason: `脸部特写镜头 ${shot.id} 未指定目标角色，缺少角色对照图`,
        });
        continue;
      }
      for (const item of faceCheck.missing) {
        const label = formatCharacterLabel(item.character);
        const reason =
          item.code === 'NO_INDEPENDENT_REFERENCE'
            ? `脸部特写镜头 ${shot.id} 的目标角色 ${label} 已登记参考图均与考卷题目同源，缺少独立于考题的对照图`
            : `脸部特写镜头 ${shot.id} 的目标角色 ${label} 缺少已登记对照图`;
        faceIssues.push({
          shot: shot.id,
          character: item.character,
          code: item.code,
          reason,
        });
      }
    } catch (error) {
      if (error instanceof VsError && error.exitCode !== EXIT_CODES.ERROR) {
        faceIssues.push({
          shot: shot.id,
          character: error.details?.character || null,
          code: error.ruleCode || 'CHARACTER_REFERENCE_INVALID',
          reason: `脸部特写镜头 ${shot.id} 对照图校验未通过：${error.message}`,
        });
      } else {
        throw asReadError(error, 'FACE_REF_UNREADABLE', `检查镜头 ${shot.id} 对照图时无法读取资料`);
      }
    }
  }

  // 4. 检查 ②：按镜头标记推出所需看图考卷，并在本片会派的每条验片路由上核对 trusted
  const suiteShots = new Map();
  const suiteRoutes = new Map();
  const filmRoutes = new Set(qcMode.modern ? ['video-qc-b'] : ['video-qc', 'video-qc-b']);

  for (const shot of shots) {
    const neededSuites = visionTrustChecksForShot(shot, film, qcMode.modern);
    if (!neededSuites.length) continue;
    const shotRoutes = qcMode.modern ? ['video-qc-b'] : requiredQcRoutes(shot, 'final', policy);
    for (const r of shotRoutes) filmRoutes.add(r);
    for (const suite of neededSuites) {
      if (!suiteShots.has(suite)) suiteShots.set(suite, []);
      suiteShots.get(suite).push(shot.id);
      if (!suiteRoutes.has(suite)) suiteRoutes.set(suite, new Set());
      for (const r of shotRoutes) suiteRoutes.get(suite).add(r);
    }
  }

  const qwenSeats = !qcMode.modern && suiteShots.size ? readQwenSeats(dir) : new Map();
  const requiredSuites = [];
  const examIssues = [];
  const insufficientSampleSuites = [];
  if (policyIssue) {
    examIssues.push({
      suite: policyIssue.suite,
      route: policyIssue.route,
      shots: [],
      status: 'untrusted',
      code: policyIssue.code,
      reason: policyIssue.reason,
    });
  }

  for (const [suite, shotIds] of suiteShots.entries()) {
    let routesToCheck;
    if (qcMode.modern) {
      routesToCheck = ['video-qc-b'];
    } else {
      const cfg = suiteConfig(suite, manifest.suites?.[suite] || {});
      const configuredRoutes = Array.isArray(cfg.required_routes) && cfg.required_routes.length
        ? cfg.required_routes
        : ['video-qc'];
      routesToCheck = sortRoutes([...suiteRoutes.get(suite), ...configuredRoutes]);
    }

    const evalRes = evaluateSuiteRouteTrust(resolvedLibDir, suite, {
      requiredRoutes: routesToCheck,
      qwenSeats,
      allowSameModel: shotIds.every(id => policy?.same_model_arbiter_shots?.includes(id)),
      modern: qcMode.modern,
      trust,
      manifest,
    });
    requiredSuites.push({
      suite,
      shots: shotIds,
      required_routes: evalRes.required_routes,
      ok: evalRes.ok,
      suite_status: evalRes.suite_status,
      routes: evalRes.routes,
    });
    for (const routeEntry of evalRes.routes) {
      if (routeEntry.status === STATUS_INSUFFICIENT_SAMPLE) {
        insufficientSampleSuites.push({
          suite,
          route: routeEntry.route,
          shots: shotIds,
          status: routeEntry.status,
          code: routeEntry.code || 'EXAM_INSUFFICIENT_SAMPLE',
          defect_items: routeEntry.defect_items ?? null,
          min_defect_items: routeEntry.min_defect_items ?? LIKENESS_MIN_DEFECT_ITEMS,
          recall_ci: routeEntry.recall_ci ?? null,
          reason: routeEntry.reason,
        });
      } else if (routeEntry.status !== 'trusted') {
        examIssues.push({
          suite,
          route: routeEntry.route,
          shots: shotIds,
          status: routeEntry.status,
          code: routeEntry.code || 'EXAM_UNTRUSTED',
          reason: routeEntry.reason,
        });
      }
    }
  }

  // 5. 检查 ③：开拍前出图额度检查（复用 preBudget，始终硬停）
  let budgetCheck;
  let budgetIssue = null;
  try {
    const raw = preBudget(dir, approvalOpts);
    budgetCheck = {
      ok: raw.ok,
      used: raw.used,
      limit: raw.limit,
      remaining: raw.remaining,
      ...(raw.ok
        ? {}
        : {
            code: 'PRE_BUDGET_EXCEEDED',
            reason: `开拍前出图已用 ${raw.used} 次，超过上限 ${raw.limit} 次（余量 ${raw.remaining} 次）`,
          }),
    };
    if (!raw.ok) {
      budgetIssue = {
        code: budgetCheck.code,
        used: raw.used,
        limit: raw.limit,
        remaining: raw.remaining,
        reason: budgetCheck.reason,
      };
    }
  } catch (error) {
    if (error instanceof VsError && error.exitCode === EXIT_CODES.CHECK_FAILED) {
      budgetCheck = {
        ok: false,
        used: null,
        limit: null,
        remaining: null,
        code: error.ruleCode || 'PRE_BUDGET_ERROR',
        reason: error.message,
      };
      budgetIssue = {
        code: budgetCheck.code,
        used: null,
        limit: null,
        remaining: null,
        reason: error.message,
      };
    } else {
      throw asReadError(error, 'PRE_BUDGET_UNREADABLE', `无法读取开拍前出图额度资料（${dir}）`);
    }
  }

  // 先汇总管线硬停项：若已存在管线阻断项（如 pre_budget 超限），后续自动发现的能力证据读取失败
  // 记为诊断风险并保留退出码 2，避免退出 1 覆盖硬停阻断；显式 CLI 参数错误仍退出 1。
  const issues = [
    ...faceIssues.map((item) => ({ category: 'face_references', ...item })),
    ...examIssues.map((item) => ({ category: 'exams', ...item })),
    ...(budgetIssue ? [{ category: 'pre_budget', ...budgetIssue }] : []),
  ];
  const hasBlockingIssues = issues.length > 0;

  // 6. 新增三块只读能力检查：能力试答与对照题体检、代表性样片清单、签批承接演练
  let qcScan;
  let qcScanReadError = null;
  if (hasBlockingIssues) {
    try {
      qcScan = scanFilmQcDataReadOnly(dir, resolvedLibDir, film, shots);
    } catch (error) {
      qcScanReadError = error;
      qcScan = emptyQcScan();
    }
  } else {
    qcScan = scanFilmQcDataReadOnly(dir, resolvedLibDir, film, shots);
  }

  const capabilityRes = buildCapabilityBlock({
    filmDir: dir,
    libDir: resolvedLibDir,
    film,
    shots,
    filmRoutes,
    suiteShots,
    requiredSuites,
    manifest,
    trust,
    env,
    configPath,
    trialsPath,
    qcScan,
    preserveBlockingFailure: hasBlockingIssues,
    qcScanReadError,
  });

  let samplesRes;
  if (hasBlockingIssues) {
    try {
      samplesRes = buildRepresentativeSamplesBlock({
        filmDir: dir,
        film,
        shots,
        libDir: resolvedLibDir,
        env,
        configPath,
        sampleShotQc: qcScan.sampleShotQc,
      });
    } catch (error) {
      const errInfo = {
        code: error.ruleCode || 'PLAN_UNREADABLE',
        message: error instanceof Error ? error.message : String(error),
      };
      samplesRes = {
        block: {
          ok: false,
          status: 'read_error',
          source: 'plan',
          weights_version: null,
          sample_shots: [],
          high_risk_shot_types: [],
          high_risk_categories: [],
          completed_count: 0,
          total_count: 0,
          items: [],
          read_error: errInfo,
        },
        risks: [
          {
            block: 'representative_samples',
            category: 'representative_samples',
            code: 'REPRESENTATIVE_SAMPLES_READ_ERROR',
            suite: null,
            affected_shot_types: [],
            affected_shots: [],
            summary: `生成代表性样片清单失败（因存在管线阻断项，保留退出码 2）：${errInfo.message}`,
            metrics: { error_code: errInfo.code },
          },
        ],
        pendingDispositions: [
          {
            id: 'representative_samples:REPRESENTATIVE_SAMPLES_READ_ERROR',
            block: 'representative_samples',
            category: 'representative_samples',
            code: 'REPRESENTATIVE_SAMPLES_READ_ERROR',
            suite: null,
            pause_shot_types: [],
            pause_shot_type_labels: [],
            affected_shots: [],
            reason: `生成代表性样片清单失败：${errInfo.message}`,
            recommended_action: '先解决管线硬停阻断项，并修复 plan 读取失败原因后重跑 ready',
          },
        ],
      };
    }
  } else {
    samplesRes = buildRepresentativeSamplesBlock({
      filmDir: dir,
      film,
      shots,
      libDir: resolvedLibDir,
      env,
      configPath,
      sampleShotQc: qcScan.sampleShotQc,
    });
  }

  const carryoverRes = buildApprovalCarryoverBlock({
    filmDir: dir,
    approvalOpts,
    env,
    carryoverReportPath,
    preserveBlockingFailure: hasBlockingIssues,
  });

  const risks = [
    ...capabilityRes.risks,
    ...samplesRes.risks,
    ...carryoverRes.risks,
  ];
  const pendingDispositions = [
    ...capabilityRes.pendingDispositions,
    ...samplesRes.pendingDispositions,
    ...carryoverRes.pendingDispositions,
  ];
  const pausedShotTypes = [
    ...new Set(
      pendingDispositions.flatMap((d) => (Array.isArray(d.pause_shot_types) ? d.pause_shot_types : [])),
    ),
  ];

  const ok = issues.length === 0;
  const blocksG0 = !ok;
  const capabilityReady =
    ok &&
    capabilityRes.block.ok &&
    samplesRes.block.ok &&
    carryoverRes.block.ok &&
    risks.length === 0;
  const status = blocksG0 ? 'blocked' : capabilityReady ? 'ready' : 'ready_with_risks';

  return {
    ok,
    exit_code: blocksG0 ? EXIT_CODES.CHECK_FAILED : EXIT_CODES.OK,
    blocks_g0: blocksG0,
    capability_ready: capabilityReady,
    status,
    gate: cleanGate,
    film: {
      codename: film.codename ?? null,
      series: film.series ?? null,
      film_dir: dir,
      mode: qcMode.mode,
      legacy_migrated: qcMode.legacy_migrated,
      modern: qcMode.modern,
      qc_routes: sortRoutes([...filmRoutes]),
    },
    checks: {
      face_references: {
        ok: faceIssues.length === 0,
        checked_shots: checkedFaceShots,
        issues: faceIssues,
      },
      exams: {
        ok: examIssues.length === 0,
        required_suites: requiredSuites,
        issues: examIssues,
        insufficient_sample_suites: insufficientSampleSuites,
      },
      pre_budget: budgetCheck,
    },
    capability: capabilityRes.block,
    representative_samples: samplesRes.block,
    approval_carryover: carryoverRes.block,
    issues,
    risks,
    pending_dispositions: pendingDispositions,
    paused_shot_types: pausedShotTypes,
  };
}

export function formatReadinessHuman(result) {
  const modeLabel = result.film.modern ? '新片（单路 video-qc-b）' : '迁入/旧片（双路策略）';
  const lines = [];

  if (result.ok) {
    const capNote = result.capability_ready
      ? '能力块全部达标'
      : `含能力风险 ${result.risks.length} 项，不阻拦签开拍，能力未就绪`;
    lines.push(`开拍前全片就绪检查通过（gate=${result.gate}，模式=${modeLabel}，${capNote}）`);
    lines.push(`- 特写对照图：已查 ${result.checks.face_references.checked_shots} 镜，全部就绪`);
    lines.push(`- 所需考卷：已查 ${result.checks.exams.required_suites.length} 份`);
    lines.push(
      `- 开拍前出图额度：已用 ${result.checks.pre_budget.used}/${result.checks.pre_budget.limit} 次（余量 ${result.checks.pre_budget.remaining} 次）`,
    );
  } else {
    lines.push(
      `开拍前全片就绪检查未通过（gate=${result.gate}，模式=${modeLabel}，管线阻断 ${result.issues.length} 项，能力风险 ${result.risks.length} 项）`,
    );
    for (const item of result.issues) {
      if (item.category === 'face_references') {
        const charText = item.character ? formatCharacterLabel(item.character) : '未指定角色';
        lines.push(`- [特写对照图] 镜号=${item.shot} 角色=${charText} 错误码=${item.code}：${item.reason}`);
      } else if (item.category === 'exams') {
        const suiteText = item.suite || 'qc/policy.json';
        const routeText = item.route || '-';
        lines.push(`- [考卷可信] 考卷=${suiteText} 路由=${routeText} 错误码=${item.code}：${item.reason}`);
      } else if (item.category === 'pre_budget') {
        lines.push(`- [开拍前额度] 错误码=${item.code}：${item.reason}`);
      }
    }
  }

  // 能力块摘要
  if (result.capability?.categories) {
    lines.push('能力块（达标线：试答 ≥5 包、有效率 ≥90%、对照题命中率 ≥90%）：');
    for (const key of ['hands', 'likeness', 'motion', 'program']) {
      const cat = result.capability.categories[key];
      if (!cat) continue;
      if (!cat.required) {
        lines.push(`- [${key}] 不涉及`);
        continue;
      }
      const parts = [
        `状态=${cat.status}`,
        `考卷=${cat.exam_status ?? '无'}`,
        `试答=${cat.trial_packs}包（有效率=${formatPct(cat.valid_rate)}）`,
      ];
      if (cat.canary?.applicable) {
        parts.push(`对照题命中率=${formatPct(cat.canary.hit_rate)}`);
      }
      if (cat.recall_ci) {
        parts.push(formatCi(cat.recall_ci));
      }
      if (cat.models_readback?.length) {
        parts.push(`读回模型=${cat.models_readback.join(',')}`);
      }
      lines.push(`- [${key}] ${parts.join('，')}`);
    }
  }

  // 代表性样片清单
  if (result.representative_samples) {
    const rs = result.representative_samples;
    const shotsText = rs.sample_shots?.length ? rs.sample_shots.join('、') : '无';
    const typesText = rs.high_risk_shot_types?.length ? rs.high_risk_shot_types.join('、') : '无';
    lines.push(
      `代表性样片清单（来自 plan，已完成 ${rs.completed_count}/${rs.total_count}）：样本镜头=${shotsText}；高风险镜头类型=${typesText}`,
    );
  }

  // 签批承接演练
  if (result.approval_carryover) {
    const ac = result.approval_carryover;
    lines.push(
      `签批承接演练：状态=${ac.status}，补登参考图=${ac.drills.adopt_character_ref.status}，单镜升版=${ac.drills.single_shot_upgrade.status}`,
    );
  }

  // 风险与待主控处置项
  if (result.pending_dispositions?.length > 0) {
    const pauseText = result.paused_shot_types?.length
      ? result.paused_shot_types.map((t) => SHOT_TYPE_LABELS[t] || t).join('、')
      : '无须停拍镜头类型';
    lines.push(`待主控处置项（共 ${result.pending_dispositions.length} 项；建议先停：${pauseText}）：`);
    for (const item of result.pending_dispositions) {
      lines.push(`- [${item.category}/${item.code}] ${item.reason} → 处置：${item.recommended_action}`);
    }
  }

  return lines.join('\n');
}
