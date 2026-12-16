import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { readFilm, readJsonFile, readShots } from './film.mjs';
import {
  EXIT_CODES,
  SKILL_ROOT,
  VsError,
  expandHome,
  loadLocalValues,
  resolveVideoLibraryDir,
} from './paths.mjs';

export const PLAN_WEIGHTS_PATH = join(SKILL_ROOT, 'config', 'plan-weights.json');

export function loadPlanWeights(configPath = PLAN_WEIGHTS_PATH) {
  const data = readJsonFile(configPath, '风险分权重 plan-weights.json');
  if (!data || typeof data.weights !== 'object') {
    throw new VsError(
      EXIT_CODES.ERROR,
      'INVALID_PLAN_WEIGHTS',
      `风险分权重配置缺少 weights 对象：${configPath}`,
    );
  }
  return data;
}

export function resolveRequiredLibraryDir({ libDir, env = process.env, configPath } = {}) {
  if (libDir && String(libDir).trim()) {
    return resolve(expandHome(String(libDir).trim(), env));
  }
  return resolveVideoLibraryDir({ env, configPath });
}

export function resolveOptionalLibraryDir({ libDir, env = process.env, configPath } = {}) {
  if (libDir && String(libDir).trim()) {
    return resolve(expandHome(String(libDir).trim(), env));
  }
  if (env.VIDEO_STUDIO_LIB_DIR && env.VIDEO_STUDIO_LIB_DIR.trim()) {
    return resolve(expandHome(env.VIDEO_STUDIO_LIB_DIR.trim(), env));
  }
  // File missing -> {}; corrupt / non-object JSON -> throws INVALID_LOCAL_CONFIG (never swallowed).
  const values = loadLocalValues({ env, configPath, required: false });
  const raw = values?.paths?.video_library;
  if (typeof raw === 'string' && raw.trim()) {
    return resolve(expandHome(raw.trim(), env));
  }
  return null;
}

export function readRecipes(libDir) {
  if (!libDir) return [];
  const filePath = join(resolve(libDir), 'data', 'recipes.jsonl');
  if (!existsSync(filePath)) return [];
  const raw = readFileSync(filePath, 'utf8');
  const lines = raw.split(/\r?\n/);
  const records = [];
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    try {
      records.push(JSON.parse(trimmed));
    } catch (error) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'CORRUPT_RECIPES',
        `recipes.jsonl 第 ${i + 1} 行不是合法 JSON：${error.message}`,
      );
    }
  }
  return records;
}

function getCharacterCount(shot) {
  if (Array.isArray(shot.characters)) return shot.characters.length;
  if (typeof shot.character_count === 'number' && Number.isFinite(shot.character_count)) {
    return Math.max(0, Math.floor(shot.character_count));
  }
  return 0;
}

function getShotDurationSec(shot) {
  if (typeof shot.duration_sec === 'number' && Number.isFinite(shot.duration_sec)) {
    return shot.duration_sec;
  }
  if (typeof shot.start_sec === 'number' && typeof shot.end_sec === 'number') {
    return Math.max(0, shot.end_sec - shot.start_sec);
  }
  return 0;
}

export function isVehicleOrTransitionShot(shot, config) {
  const shotType = String(shot.shot_type || '').trim().toLowerCase();
  const modeCTypes = new Set(
    (Array.isArray(config.mode_c_shot_types) ? config.mode_c_shot_types : []).map((t) =>
      String(t).trim().toLowerCase(),
    ),
  );
  if (shotType && modeCTypes.has(shotType)) return true;

  const keywords = (Array.isArray(config.mode_c_keywords) ? config.mode_c_keywords : []).map((k) =>
    String(k).trim().toLowerCase(),
  );
  const tags = Array.isArray(shot.tags) ? shot.tags.map((t) => String(t).trim().toLowerCase()) : [];
  const category = String(shot.category || '').trim().toLowerCase();
  const haystack = [shotType, category, ...tags].filter(Boolean);
  for (const text of haystack) {
    for (const kw of keywords) {
      if (kw && text.includes(kw)) return true;
    }
  }
  return false;
}

export function summarizeRecipesForShotType(recipes, shotType) {
  const target = String(shotType || '').trim().toLowerCase();
  if (!target) {
    return { count: 0, first_pass_count: 0, first_pass_rate: null, by_mode: {} };
  }
  const matching = recipes.filter(
    (rec) => String(rec?.shot_type || '').trim().toLowerCase() === target,
  );
  if (matching.length === 0) {
    return { count: 0, first_pass_count: 0, first_pass_rate: null, by_mode: {} };
  }

  let firstPassTotal = 0;
  const byModeAcc = new Map();
  for (const rec of matching) {
    const passed = Boolean(rec.first_pass);
    if (passed) firstPassTotal += 1;
    const mode = String(rec.mode || '').trim().toUpperCase();
    if (mode === 'A' || mode === 'C') {
      const bucket = byModeAcc.get(mode) || { count: 0, first_pass_count: 0 };
      bucket.count += 1;
      if (passed) bucket.first_pass_count += 1;
      byModeAcc.set(mode, bucket);
    }
  }

  const byMode = {};
  for (const [mode, bucket] of byModeAcc.entries()) {
    byMode[mode] = {
      count: bucket.count,
      first_pass_count: bucket.first_pass_count,
      first_pass_rate: Number((bucket.first_pass_count / bucket.count).toFixed(4)),
    };
  }

  return {
    count: matching.length,
    first_pass_count: firstPassTotal,
    first_pass_rate: Number((firstPassTotal / matching.length).toFixed(4)),
    by_mode: byMode,
  };
}

export function planFilm(filmDir, { libDir, weightsPath, env = process.env, configPath } = {}) {
  const dir = resolve(filmDir);
  const film = readFilm(dir);
  const shots = readShots(dir);
  const config = loadPlanWeights(weightsPath);
  const resolvedLib = resolveOptionalLibraryDir({ libDir, env, configPath });
  const recipes = readRecipes(resolvedLib);

  const weights = config.weights;
  const sampleCount = Number.isInteger(config.sample_count) ? config.sample_count : 3;
  const recipeMinRecords = Number.isInteger(config.recipe_min_records) ? config.recipe_min_records : 5;
  const lowFirstPassThreshold =
    typeof config.low_first_pass_threshold === 'number' ? config.low_first_pass_threshold : 0.5;
  const durationThreshold =
    typeof config.duration_threshold_sec === 'number' ? config.duration_threshold_sec : 8;

  const evaluated = shots.map((shot, idx) => {
    const durationSec = getShotDurationSec(shot);
    const charCount = getCharacterCount(shot);
    const recipeStats = summarizeRecipesForShotType(recipes, shot.shot_type);

    const breakdown = {
      hands_visible: shot.hands_visible ? Number(weights.hands_visible || 0) : 0,
      face_closeup: shot.face_closeup ? Number(weights.face_closeup || 0) : 0,
      camera_move: shot.camera_move ? Number(weights.camera_move || 0) : 0,
      extra_character: Math.max(0, charCount - 1) * Number(weights.extra_character || 0),
      long_duration: durationSec > durationThreshold ? Number(weights.long_duration || 0) : 0,
      low_recipe_first_pass:
        recipeStats.count >= recipeMinRecords &&
        recipeStats.first_pass_rate !== null &&
        recipeStats.first_pass_rate < lowFirstPassThreshold
          ? Number(weights.low_recipe_first_pass || 0)
          : 0,
    };

    const riskScore = Object.values(breakdown).reduce((sum, v) => sum + v, 0);

    const defaultMode = isVehicleOrTransitionShot(shot, config) ? 'C' : 'A';
    let recommendedMode = defaultMode;
    let recommendationSource =
      defaultMode === 'C' ? 'default_vehicle_or_transition' : 'default_character_performance';

    if (recipeStats.count >= recipeMinRecords) {
      const candidates = Object.entries(recipeStats.by_mode);
      if (candidates.length > 0) {
        candidates.sort((a, b) => {
          if (b[1].first_pass_rate !== a[1].first_pass_rate) {
            return b[1].first_pass_rate - a[1].first_pass_rate;
          }
          if (b[1].count !== a[1].count) {
            return b[1].count - a[1].count;
          }
          if (a[0] === defaultMode) return -1;
          if (b[0] === defaultMode) return 1;
          return a[0].localeCompare(b[0]);
        });
        recommendedMode = candidates[0][0];
        recommendationSource = 'recipe_first_pass_rate';
      }
    }

    return {
      index: idx,
      id: shot.id,
      shot_type: shot.shot_type || '',
      duration_sec: durationSec,
      current_mode: shot.mode || 'A',
      recommended_mode: recommendedMode,
      recommendation_source: recommendationSource,
      risk_score: riskScore,
      risk_breakdown: breakdown,
      is_sample: false,
      recipe_stats: recipeStats,
    };
  });

  const ranked = [...evaluated].sort((a, b) => {
    if (b.risk_score !== a.risk_score) return b.risk_score - a.risk_score;
    return a.index - b.index;
  });

  const sampleIds = new Set(ranked.slice(0, Math.min(sampleCount, ranked.length)).map((s) => s.id));
  const finalShots = evaluated.map(({ index: _idx, ...item }) => ({
    ...item,
    is_sample: sampleIds.has(item.id),
  }));

  const sampleShots = ranked.slice(0, Math.min(sampleCount, ranked.length)).map((s) => s.id);

  return {
    ok: true,
    film_dir: dir,
    codename: film.codename || '',
    series: film.series || '',
    weights_version: config.schema || 1,
    recipe_library_used: resolvedLib ? join(resolvedLib, 'data', 'recipes.jsonl') : null,
    recipe_count_loaded: recipes.length,
    sample_shots: sampleShots,
    shots: finalShots,
  };
}
