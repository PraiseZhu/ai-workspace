// 开拍前全片就绪检查（只读，不写任何文件）：
// 1. 每个 face_closeup 镜头的目标角色都已登记独立于考题的对照图（复用 qc-vision 特写判据）；
// 2. 按镜头标记推出所需看图考卷，在本片会派的每条验片路由上均为 trusted（复用 exam 可信读取与路由推导）；
// 3. 开拍前出图额度检查通过（复用 pre-budget）。
import { lstatSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { hasLegacyDualQc, listAllApprovalFiles, listGateFilesInDir, verifyApprovalFile } from './approvals.mjs';
import { WORKERS_FILE } from './dispatch.mjs';
import { loadBible } from './contract.mjs';
import {
  evaluateSuiteRouteTrust,
  readManifest,
  readTrust,
  suiteConfig,
} from './exam.mjs';
import { readFilm, readJsonFile, readShots } from './film.mjs';
import { EXIT_CODES, VsError, resolveVideoLibraryDir } from './paths.mjs';
import { preBudget } from './pre-budget.mjs';
import { loadQcPolicy } from './qc-policy.mjs';
import {
  checkShotFaceReferences,
  requiredQcRoutes,
  visionTrustChecksForShot,
} from './qc-vision.mjs';
import { detectLegacyMigration } from './rehearse.mjs';

export const VALID_READY_GATES = Object.freeze(['g0']);

function asReadError(error, fallbackCode, fallbackMessage) {
  if (error instanceof VsError) {
    return new VsError(EXIT_CODES.ERROR, error.ruleCode || fallbackCode, error.message, error.details);
  }
  const detail = error instanceof Error ? error.message : String(error);
  return new VsError(EXIT_CODES.ERROR, fallbackCode, `${fallbackMessage}：${detail}`);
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

export function checkReadiness(
  filmDir,
  { gate = 'g0', env = process.env, configPath, pubPath, libDir } = {},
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
            shot: shot.id, character: error.details?.character, code: error.ruleCode,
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
      if (routeEntry.status !== 'trusted') {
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

  // 5. 检查 ③：开拍前出图额度检查（复用 preBudget）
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

  const issues = [
    ...faceIssues.map((item) => ({ category: 'face_references', ...item })),
    ...examIssues.map((item) => ({ category: 'exams', ...item })),
    ...(budgetIssue ? [{ category: 'pre_budget', ...budgetIssue }] : []),
  ];
  const ok = issues.length === 0;

  return {
    ok,
    exit_code: ok ? EXIT_CODES.OK : EXIT_CODES.CHECK_FAILED,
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
      },
      pre_budget: budgetCheck,
    },
    issues,
  };
}

export function formatReadinessHuman(result) {
  const modeLabel = result.film.modern ? '新片（单路 video-qc-b）' : '迁入/旧片（双路策略）';
  if (result.ok) {
    return [
      `开拍前全片就绪检查通过（gate=${result.gate}，模式=${modeLabel}）`,
      `- 特写对照图：已查 ${result.checks.face_references.checked_shots} 镜，全部就绪`,
      `- 所需考卷：已查 ${result.checks.exams.required_suites.length} 份，全部路由 trusted`,
      `- 开拍前出图额度：已用 ${result.checks.pre_budget.used}/${result.checks.pre_budget.limit} 次（余量 ${result.checks.pre_budget.remaining} 次）`,
    ].join('\n');
  }

  const lines = [
    `开拍前全片就绪检查未通过（gate=${result.gate}，模式=${modeLabel}，共 ${result.issues.length} 项）`,
  ];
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
  return lines.join('\n');
}
