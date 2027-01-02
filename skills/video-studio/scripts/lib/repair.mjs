import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ordersFilePath, readOrders } from './audit.mjs';
import { findShot, readFilm, readJsonFile, readShots } from './film.mjs';
import { EXIT_CODES, SKILL_ROOT, VsError } from './paths.mjs';

export const DEFECTS_CONFIG_PATH = join(SKILL_ROOT, 'config', 'defects.json');
export const DEFAULT_APPROVED_VIDEO_MODEL = 'minimax-h3';
export const DEFAULT_FALLBACK_VIDEO_MODEL = 'seedance-2.5';
export const EXHAUSTION_METHOD_OPTIONS = Object.freeze([
  Object.freeze({
    id: 'change_approach',
    label: '换做法',
    description: '切换制作路线（如做法 A 与做法 C 互换，或调整局部修补方式）',
  }),
  Object.freeze({
    id: 'change_model',
    label: '换模型',
    description: '在片子已批准的套装或备选视频模型内切换生成模型',
  }),
  Object.freeze({
    id: 'split_shot',
    label: '拆镜',
    description: '将复杂动作、长时长或高风险镜头拆分为多个更可控的子镜头',
  }),
  Object.freeze({
    id: 'change_composition',
    label: '改构图',
    description: '调整机位、景别、主体朝向或遮挡构图，避开反复触发缺陷的画面形态',
  }),
]);

function cloneMethodOptions() {
  return EXHAUSTION_METHOD_OPTIONS.map((option) => ({ ...option }));
}

function formatMethodOptionLabels() {
  return EXHAUSTION_METHOD_OPTIONS.map((option) => option.label).join('、');
}

export function loadDefectsConfig(configPath = DEFECTS_CONFIG_PATH) {
  const data = readJsonFile(configPath, '缺陷表 defects.json');
  if (!Array.isArray(data?.defects)) {
    throw new VsError(
      EXIT_CODES.ERROR,
      'INVALID_DEFECTS_CONFIG',
      `缺陷表缺少 defects 数组：${configPath}`,
    );
  }
  return data;
}

function normalizeRulePrefix(raw) {
  let norm = normalizeDefectKey(raw);
  if (!norm) return '';
  if (norm.endsWith('.*')) norm = norm.slice(0, -1);
  if (!norm.endsWith('.') || norm.length < 2) return '';
  return norm;
}

export function buildDefectLookup(config = loadDefectsConfig()) {
  const byKey = new Map();
  const prefixMap = new Map();
  for (const defect of [...config.defects, ...(config.specialties || [])]) {
    const aliases = Array.isArray(defect.aliases) ? defect.aliases : [];
    const keys = [defect.id, defect.name, ...aliases];
    for (const raw of keys) {
      const norm = normalizeDefectKey(raw);
      if (!norm) continue;
      if (norm.endsWith('.*')) {
        const prefix = normalizeRulePrefix(norm);
        if (prefix && !prefixMap.has(prefix)) prefixMap.set(prefix, defect);
        continue;
      }
      if (!byKey.has(norm)) {
        byKey.set(norm, defect);
      }
    }
    const rulePrefixes = Array.isArray(defect.rule_prefixes) ? defect.rule_prefixes : [];
    for (const rawPrefix of rulePrefixes) {
      const prefix = normalizeRulePrefix(rawPrefix);
      if (prefix && !prefixMap.has(prefix)) {
        prefixMap.set(prefix, defect);
      }
    }
  }
  byKey.prefixEntries = [...prefixMap.entries()].sort((a, b) => b[0].length - a[0].length);
  return byKey;
}

export function normalizeDefectKey(raw) {
  return String(raw ?? '').trim().toLowerCase();
}

export function extractDefectLabel(entry) {
  if (typeof entry === 'string') return entry.trim();
  if (entry && typeof entry === 'object') {
    const label = entry.type ?? entry.id ?? entry.name ?? entry.defect ?? '';
    return String(label).trim();
  }
  return '';
}

export function resolveDefect(rawEntry, lookup = buildDefectLookup()) {
  const label = extractDefectLabel(rawEntry);
  if (!label) return null;
  const norm = normalizeDefectKey(label);
  const exact = lookup.get(norm);
  if (exact) return exact;
  if (norm.endsWith('.') || norm.startsWith('.') || norm.includes('..')) {
    return null;
  }
  if (norm.startsWith('shot.') && !/^shot\.[^.]+\.(must|never)\..+/.test(norm)) return null;
  const prefixes = Array.isArray(lookup?.prefixEntries) ? lookup.prefixEntries : [];
  for (const [prefix, defect] of prefixes) {
    if (norm.startsWith(prefix) && norm.length > prefix.length && norm[prefix.length] !== '.') {
      return defect;
    }
  }
  return null;
}

export function listShotQcReports(filmDir, shotId) {
  const shotQcDir = join(resolve(filmDir), 'qc', shotId);
  if (!existsSync(shotQcDir)) return [];
  const dirs = readdirSync(shotQcDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && /^v\d+$/.test(d.name))
    .map((d) => ({ name: d.name, num: Number(d.name.slice(1)) }))
    .sort((a, b) => a.num - b.num);

  const reports = [];
  for (const d of dirs) {
    const reportPath = join(shotQcDir, d.name, 'report.json');
    if (!existsSync(reportPath)) continue;
    let data;
    try {
      data = JSON.parse(readFileSync(reportPath, 'utf8'));
    } catch (error) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'CORRUPT_QC_REPORT',
        `验片报告 ${reportPath} 不是合法 JSON：${error.message}`,
      );
    }
    reports.push({ attempt: d.num, path: reportPath, data });
  }
  return reports;
}

export function resolveFilmVideoModels(film) {
  const approved = String(
    film?.video?.approved_model || film?.video?.default_model || DEFAULT_APPROVED_VIDEO_MODEL,
  )
    .trim()
    .toLowerCase();
  const configuredFallback = String(film?.video?.fallback_model || DEFAULT_FALLBACK_VIDEO_MODEL)
    .trim()
    .toLowerCase();
  let fallback = configuredFallback;
  if (!fallback || fallback === approved) {
    fallback =
      approved === DEFAULT_FALLBACK_VIDEO_MODEL
        ? DEFAULT_APPROVED_VIDEO_MODEL
        : DEFAULT_FALLBACK_VIDEO_MODEL;
  }
  return { approvedModel: approved, fallbackModel: fallback };
}

function parseIsoTimestampMs(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const ms = Date.parse(raw.trim());
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Detect whether the shot's latest video event in orders.jsonl is an explicit MiniMax H3
 * failure (service error / generation rejection), with no subsequent video order, collect,
 * import, or render superseding it.
 */
export function detectExplicitH3Failure(orders, shotId) {
  const videoEvents = [];
  const orderById = new Map();
  const statusById = new Map();

  for (const rec of orders) {
    if (rec.type === 'order' && rec.shot === shotId && rec.step === 'video') {
      videoEvents.push({ kind: 'order', record: rec });
      if (rec.order_id) {
        orderById.set(rec.order_id, rec);
        statusById.set(rec.order_id, { state: 'pending', record: rec });
      }
    } else if (rec.type === 'collect' && rec.order_id && orderById.has(rec.order_id)) {
      statusById.set(rec.order_id, { state: 'collected', record: rec });
    } else if (rec.type === 'fail' && rec.order_id && orderById.has(rec.order_id)) {
      statusById.set(rec.order_id, { state: 'failed', record: rec });
    } else if (
      rec.shot === shotId &&
      (rec.source === 'import' || rec.source === 'render') &&
      (rec.step === 'video' || rec.step === 'render')
    ) {
      videoEvents.push({ kind: rec.source, record: rec });
    }
  }

  if (videoEvents.length === 0) return null;
  const latestEvent = videoEvents[videoEvents.length - 1];
  if (latestEvent.kind !== 'order') return null;

  const latestOrder = latestEvent.record;
  const latestStatus = statusById.get(latestOrder.order_id);
  const model = String(latestOrder.video_model || '').trim().toLowerCase();

  if (latestStatus?.state === 'failed' && model === DEFAULT_APPROVED_VIDEO_MODEL) {
    const reason = String(latestStatus.record.reason || '').trim();
    if (reason && !/unknown|不明|超时未知/i.test(reason)) {
      const version = Number(latestOrder.version);
      return {
        order_id: latestOrder.order_id,
        version: Number.isInteger(version) && version > 0 ? version : null,
        failed_model: model,
        fallback_model: DEFAULT_FALLBACK_VIDEO_MODEL,
        reason,
        failed_at: latestStatus.record.failed_at || latestOrder.created_at || null,
        counts_as_repair: false,
      };
    }
  }
  return null;
}

function isVideoReportNewerThanH3Fail(report, h3Fail, filmDir) {
  if (!report || report.data?.kind !== 'video') return false;

  const reportTs = parseIsoTimestampMs(
    report.data?.created_at || report.data?.checked_at || report.data?.timestamp,
  );
  const failTs = parseIsoTimestampMs(h3Fail.failed_at);

  let reportMtime = null;
  let ordersMtime = null;
  try {
    const ordersPath = ordersFilePath(filmDir);
    if (existsSync(report.path)) reportMtime = statSync(report.path).mtimeMs;
    if (existsSync(ordersPath)) ordersMtime = statSync(ordersPath).mtimeMs;
  } catch {
    // ignore stat error and fall through
  }

  const effectiveReportMs = reportTs ?? reportMtime;
  const effectiveFailMs = failTs ?? ordersMtime;
  if (effectiveReportMs !== null && effectiveFailMs !== null) {
    return effectiveReportMs > effectiveFailMs + 1;
  }

  return false;
}

/**
 * Pure step selector for a single defect according to defects.json and video ladder rules.
 *
 * For video defects (SC2):
 *   occurrence 1 -> 调剪辑表入出点（不花积分）
 *   occurrence 2 -> 本片批准的模型重出一次（付费第 1 次）
 *   occurrence 3 -> 备用模型重出一次（付费第 2 次）
 *   occurrence >= 4 -> REPAIR_EXHAUSTED（找人）
 *
 * If h3FailedExplicitly is true, immediately switch to Seedance 2.5 without counting a repair attempt.
 */
export function selectRepairAction({
  defect,
  occurrence = 1,
  shotId = '',
  shot = null,
  approvedModel = DEFAULT_APPROVED_VIDEO_MODEL,
  fallbackModel = DEFAULT_FALLBACK_VIDEO_MODEL,
  exhaustionDetails,
  h3FailedExplicitly = false,
  failReason = '',
}) {
  if (h3FailedExplicitly) {
    return {
      defect_id: defect ? defect.id : 'h3_service_failure',
      defect_name: defect ? defect.name : 'H3 明确报失败',
      stage: 'video',
      occurrence: 0,
      max_attempts: defect?.max_attempts ?? 2,
      step_index: 0,
      step_code: 'switch_to_fallback_no_count',
      paid: true,
      counts_as_repair: false,
      paid_retries_used: 0,
      model: DEFAULT_FALLBACK_VIDEO_MODEL,
      fix: `H3 明确报失败${failReason ? `（${failReason}）` : ''}，本镜直接改用 Seedance 2.5 下单，不算返修次数`,
      single_change_rule: true,
      change_budget: 1,
    };
  }

  if (!defect) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'NEW_DEFECT_TYPE',
      '缺陷类型不在缺陷表中，需交由导演请用户确认',
      { shot: shotId },
    );
  }

  const occ = Number(occurrence);
  if (!Number.isInteger(occ) || occ < 1) {
    throw new VsError(
      EXIT_CODES.ERROR,
      'INVALID_OCCURRENCE',
      `缺陷出现次数必须为正整数，收到：${String(occurrence)}`,
    );
  }

  // Video defect fixed ladder (SC2)
  if (defect.video_ladder) {
    const maxPaid = Number.isInteger(defect.max_attempts) ? defect.max_attempts : 2;
    if (occ === 1) {
      const isVehicleOrTransition =
        shot &&
        ['vehicle', 'transition', 'scene_transition', 'garage_transition', 'vehicle_transition'].includes(
          String(shot.shot_type || '').trim().toLowerCase(),
        );
      return {
        defect_id: defect.id,
        defect_name: defect.name,
        stage: defect.stage,
        occurrence: occ,
        max_attempts: maxPaid,
        step_index: 1,
        step_code: 'adjust_edl',
        paid: false,
        counts_as_repair: true,
        paid_retries_used: 0,
        model: null,
        fix: '调剪辑表入出点避开问题帧（不花积分）',
        mode_c_hint:
          defect.id === 'motion_distortion' && isVehicleOrTransition
            ? '车辆或场景转场镜头可改用做法 C（three.js）'
            : null,
        single_change_rule: true,
        change_budget: 1,
      };
    }
    if (occ === 2) {
      const extraHint =
        defect.id === 'video_action_drift'
          ? '（提示词加「手保持静止或出画」，每次只改一样）'
          : '（每次只改一样）';
      return {
        defect_id: defect.id,
        defect_name: defect.name,
        stage: defect.stage,
        occurrence: occ,
        max_attempts: maxPaid,
        step_index: 2,
        step_code: 'retry_approved_model',
        paid: true,
        counts_as_repair: true,
        paid_retries_used: 1,
        model: approvedModel,
        fix: `使用本片批准模型 ${approvedModel} 重出一次${extraHint}`,
        single_change_rule: true,
        change_budget: 1,
      };
    }
    if (occ === 3 && maxPaid >= 2) {
      return {
        defect_id: defect.id,
        defect_name: defect.name,
        stage: defect.stage,
        occurrence: occ,
        max_attempts: maxPaid,
        step_index: 3,
        step_code: 'retry_fallback_model',
        paid: true,
        counts_as_repair: true,
        paid_retries_used: 2,
        model: fallbackModel,
        fix: `使用备用模型 ${fallbackModel} 重出一次（每次只改一样）`,
        single_change_rule: true,
        change_budget: 1,
      };
    }
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'REPAIR_EXHAUSTED',
      `镜头 ${shotId} 的视频缺陷「${defect.name}」已用满返修上限（付费重出 ${maxPaid} 次），停止返修，可改选换方法选项（${formatMethodOptionLabels()}）或找人处理`,
      {
        shot: shotId,
        defect_id: defect.id,
        defect_name: defect.name,
        occurrence: occ,
        max_attempts: maxPaid,
        step_code: 'escalate_to_human',
        ...exhaustionDetails,
        method_options: cloneMethodOptions(),
      },
    );
  }

  // Unlimited free repair (e.g., av_sync)
  if (defect.max_attempts === null) {
    return {
      defect_id: defect.id,
      defect_name: defect.name,
      stage: defect.stage,
      occurrence: occ,
      max_attempts: null,
      step_index: 1,
      step_code: 'fix_1',
      paid: Boolean(defect.paid_retries),
      counts_as_repair: false,
      paid_retries_used: 0,
      model: null,
      fix: defect.fix_1,
      single_change_rule: true,
      change_budget: 1,
    };
  }

  // Standard finite-limit defect (image / keyframe)
  if (occ > defect.max_attempts) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'REPAIR_EXHAUSTED',
      `镜头 ${shotId} 的缺陷「${defect.name}」已用满上限（${defect.max_attempts} 次），停止返修，可改选换方法选项（${formatMethodOptionLabels()}）或找人处理`,
      {
        shot: shotId,
        defect_id: defect.id,
        defect_name: defect.name,
        occurrence: occ,
        max_attempts: defect.max_attempts,
        step_code: 'escalate_to_human',
        ...exhaustionDetails,
        method_options: cloneMethodOptions(),
      },
    );
  }

  const useSecondFix = occ >= 2 && Boolean(defect.fix_2);
  const fix = useSecondFix ? defect.fix_2 : defect.fix_1;
  return {
    defect_id: defect.id,
    defect_name: defect.name,
    stage: defect.stage,
    occurrence: occ,
    max_attempts: defect.max_attempts,
    step_index: useSecondFix ? 2 : 1,
    step_code: useSecondFix ? 'fix_2' : 'fix_1',
    paid: Boolean(defect.paid_retries),
    counts_as_repair: true,
    paid_retries_used: occ,
    model: null,
    fix,
    hands_patch_workflow:
      (defect.id === 'hands_count' || defect.id === 'props_continuity') && !useSecondFix,
    single_change_rule: true,
    change_budget: 1,
  };
}

function reportScope(data) {
  const normalize = value => typeof value === 'string' ? value.trim() || null : null;
  const kind = normalize(data?.kind);
  const endpoint = kind === 'keyframe' && ['first', 'last'].includes(data?.endpoint)
    ? data.endpoint : null;
  return { contract_sha256: normalize(data?.contract_sha256), kind, endpoint };
}

function isInvalidReport(data) {
  return data?.valid === false || data?.result === 'invalid';
}

function defectCountsAsRepair(defect) {
  return Boolean(defect) && (Boolean(defect.video_ladder) || defect.max_attempts !== null);
}

function exclusionReason(target, data) {
  if (isInvalidReport(data)) return 'invalid_report';
  const prior = reportScope(data);
  if (target.contract_sha256 !== prior.contract_sha256) {
    return prior.contract_sha256 ? 'different_contract' : 'missing_contract';
  }
  if (target.kind && target.kind !== prior.kind) return 'different_kind';
  // 旧关键帧报告没有端点，沿用首帧语义。
  if (target.kind === 'keyframe' && (target.endpoint === 'last') !== (prior.endpoint === 'last')) {
    return 'different_endpoint';
  }
  return null;
}

export function summarizeContractCounts(reports, currentContractSha256, lookup = buildDefectLookup()) {
  const byContract = new Map();
  const normalizedCurrent =
    typeof currentContractSha256 === 'string' ? currentContractSha256.trim() || null : null;

  for (const rep of reports) {
    const scope = reportScope(rep?.data);
    const key = scope.contract_sha256;
    let entry = byContract.get(key);
    if (!entry) {
      entry = {
        contract_sha256: key,
        is_current: key === normalizedCurrent,
        report_count: 0,
        valid_report_count: 0,
        invalid_report_count: 0,
        repair_count: 0,
        attempts: [],
        defect_counts: {},
      };
      byContract.set(key, entry);
    }
    entry.report_count += 1;
    if (Number.isInteger(rep?.attempt)) {
      entry.attempts.push(rep.attempt);
    }
    if (isInvalidReport(rep?.data)) {
      entry.invalid_report_count += 1;
      continue;
    }
    entry.valid_report_count += 1;
    const repDefects = Array.isArray(rep?.data?.defects) ? rep.data.defects : [];
    const seenInThisReport = new Set();
    let hasRepairDefect = false;
    for (const raw of repDefects) {
      const def = resolveDefect(raw, lookup);
      if (def && !seenInThisReport.has(def.id)) {
        seenInThisReport.add(def.id);
        entry.defect_counts[def.id] = (entry.defect_counts[def.id] || 0) + 1;
        if (defectCountsAsRepair(def)) {
          hasRepairDefect = true;
        }
      }
    }
    if (hasRepairDefect) {
      entry.repair_count += 1;
    }
  }

  return [...byContract.values()];
}

export function planRepair(filmDir, shotId, { reportPath, configPath } = {}) {
  const dir = resolve(filmDir);
  const film = readFilm(dir);
  const shots = readShots(dir);
  const shot = findShot(shots, shotId);
  const orders = readOrders(dir);
  const config = loadDefectsConfig(configPath);
  const lookup = buildDefectLookup(config);
  const { approvedModel, fallbackModel } = resolveFilmVideoModels(film);

  const reports = listShotQcReports(dir, shotId);
  let targetReport = null;
  if (reportPath) {
    const absReport = resolve(reportPath);
    const data = readJsonFile(absReport, '验片报告 report.json');
    const matched = reports.find((r) => r.path === absReport);
    targetReport = {
      attempt: Number(data.attempt) || matched?.attempt || reports.length + 1,
      path: absReport,
      data,
    };
  } else if (reports.length > 0) {
    targetReport = reports[reports.length - 1];
  }

  // When --report is not explicitly pinned, check if an unhandled explicit H3 failure
  // is newer than any existing video QC report.
  const h3Fail = reportPath ? null : detectExplicitH3Failure(orders, shotId);
  const hasVideoReportAfterFail =
    h3Fail !== null && isVideoReportNewerThanH3Fail(targetReport, h3Fail, dir);

  if (h3Fail && !hasVideoReportAfterFail) {
    const action = selectRepairAction({
      defect: null,
      shotId,
      shot,
      approvedModel,
      fallbackModel,
      h3FailedExplicitly: true,
      failReason: h3Fail.reason,
    });
    return {
      ok: true,
      film_dir: dir,
      shot: shotId,
      report_path: targetReport?.path || null,
      h3_explicit_failure: h3Fail,
      counts_as_repair: false,
      recommended_model: DEFAULT_FALLBACK_VIDEO_MODEL,
      primary_action: action,
      actions: [action],
    };
  }

  if (!targetReport) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'NO_QC_REPORT',
      `找不到镜头 ${shotId} 的验片报告 qc/${shotId}/v*/report.json`,
      { shot: shotId },
    );
  }

  const scope = reportScope(targetReport.data);
  const countingScope = { ...scope, counted_attempts: [], excluded_attempts: [] };
  const historicalReports = reports.filter((r) => r.path !== targetReport.path && r.attempt < targetReport.attempt);
  const priorCountByDefectId = new Map();
  for (const rep of historicalReports) {
    const reason = exclusionReason(scope, rep.data);
    if (reason) {
      countingScope.excluded_attempts.push({ attempt: rep.attempt, reason });
      continue;
    }
    countingScope.counted_attempts.push(rep.attempt);
    const repDefects = Array.isArray(rep.data?.defects) ? rep.data.defects : [];
    const seenInThisReport = new Set();
    for (const raw of repDefects) {
      const def = resolveDefect(raw, lookup);
      if (def && !seenInThisReport.has(def.id)) {
        seenInThisReport.add(def.id);
        priorCountByDefectId.set(def.id, (priorCountByDefectId.get(def.id) || 0) + 1);
      }
    }
  }

  const contractCounts = summarizeContractCounts(
    [...historicalReports, targetReport],
    scope.contract_sha256,
    lookup,
  );
  const metadata = {
    contract_sha256: scope.contract_sha256,
    kind: scope.kind,
    ...(scope.endpoint && { endpoint: scope.endpoint }),
    counting_scope: countingScope,
    contract_counts: contractCounts,
  };
  const rawDefects = Array.isArray(targetReport.data?.defects) ? targetReport.data.defects : [];
  if (rawDefects.length === 0) {
    return {
      ok: true,
      film_dir: dir,
      shot: shotId,
      report_path: targetReport.path,
      attempt: targetReport.attempt,
      ...metadata,
      status: 'no_defects',
      primary_action: null,
      actions: [],
    };
  }

  const actions = [];
  const seenCurrent = new Set();
  for (const raw of rawDefects) {
    const label = extractDefectLabel(raw);
    const defect = resolveDefect(raw, lookup);
    if (!defect) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'NEW_DEFECT_TYPE',
        `缺陷类型「${label || '(空)'}」不在缺陷表中，停止自动返修并提请用户确认（后续可经 PR 加入 config/defects.json）`,
        {
          shot: shotId,
          defect: label,
          proposal: {
            suggested_name: label,
            action: 'add_to_defects_json_via_pr',
          },
        },
      );
    }
    if (seenCurrent.has(defect.id)) continue;
    seenCurrent.add(defect.id);

    const priorCount = priorCountByDefectId.get(defect.id) || 0;
    const occurrence = priorCount + 1;

    const action = selectRepairAction({
      defect,
      occurrence,
      exhaustionDetails: {
        contract_sha256: scope.contract_sha256,
        counted_attempts: countingScope.counted_attempts,
        contract_counts: contractCounts,
      },
      shotId,
      shot,
      approvedModel,
      fallbackModel,
    });
    actions.push(action);
  }

  return {
    ok: true,
    film_dir: dir,
    shot: shotId,
    report_path: targetReport.path,
    attempt: targetReport.attempt,
    ...metadata,
    approved_video_model: approvedModel,
    fallback_video_model: fallbackModel,
    single_change_rule: config.single_change_rule,
    primary_action: actions[0] || null,
    actions,
  };
}
