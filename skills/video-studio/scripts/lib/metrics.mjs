import { quarantinedOrders } from './quarantine.mjs';
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { effectiveOrders, readOrderHistory } from './audit.mjs';
import { normalizeSessionRef } from './dispatch.mjs';
import { readFilm, readPauses, readShots } from './film.mjs';
import { UNKNOWN_ACCEPTANCE_MS } from './orders.mjs';
import { EXIT_CODES, VsError } from './paths.mjs';
import { resolveOptionalLibraryDir, resolveRequiredLibraryDir } from './plan.mjs';
import { listShotQcReports } from './repair.mjs';

const ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(?:Z|([+-])(\d{2}):(\d{2})))?$/;
const STARTED_PROGRESS_STATES = new Set(['running', 'started', 'generating', 'done']);
const ALLOWED_EVENT_KEYS = new Set(['at', 'kind', 'role', 'count', 'noop']);
const ALLOWED_EVENT_WRAPPER_KEYS = new Set(['schema', 'events']);
const ALLOWED_EVENT_KINDS = new Set(['turn', 'wake', 'user_nudge', 'lead_intervention']);
const ALLOWED_EVENT_ROLES = new Set(['lead', 'segment', 'qc_worker', 'other']);
const PROGRAM_PROMPT_DEADLINE_HOURS = 24;
const MS_PER_HOUR = 3600 * 1000;
const MS_PER_DAY = 24 * MS_PER_HOUR;

function parseStrictIsoMs(raw, label) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_TIME', `${label} 需要合法的 ISO-8601 时间字符串`);
  }
  const s = raw.trim();
  const m = ISO_TIMESTAMP_RE.exec(s);
  if (!m) {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_TIME', `${label} 时间格式无效`);
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() + 1 !== month ||
    check.getUTCDate() !== day
  ) {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_TIME', `${label} 日期不存在`);
  }
  const ms = Date.parse(s);
  if (!Number.isFinite(ms)) {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_TIME', `${label} 无法解析为时间`);
  }
  return { iso: new Date(ms).toISOString(), ms };
}

function tryParseIsoMs(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const ms = Date.parse(raw.trim());
  return Number.isFinite(ms) ? ms : null;
}

function roundTo(value, digits) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Number(value.toFixed(digits));
}

function computeMedian(values) {
  const nums = values.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (nums.length === 0) return null;
  const mid = Math.floor(nums.length / 2);
  const raw = nums.length % 2 === 1 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
  return roundTo(raw, 4);
}

function isPlainRegularFile(filePath) {
  try {
    const st = lstatSync(filePath);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

function isPlainDirectory(dirPath) {
  try {
    const st = lstatSync(dirPath);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

function activeElapsedMs(createdMs, nowMs, intervals = [], currentPause = null) {
  let elapsed = nowMs - createdMs;
  for (const [start, end] of intervals) {
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    elapsed -= Math.max(0, Math.min(nowMs, end) - Math.max(createdMs, start));
  }
  if (currentPause) {
    const pauseStart = tryParseIsoMs(currentPause.at);
    if (pauseStart !== null && nowMs > pauseStart) {
      elapsed -= Math.max(0, nowMs - Math.max(createdMs, pauseStart));
    }
  }
  return elapsed;
}

function extractCrewSession(crew) {
  if (!crew || typeof crew !== 'object') return null;
  for (const [k, v] of Object.entries(crew)) {
    if (k === 'make') continue;
    if (v && typeof v === 'object' && typeof v.session_id === 'string' && v.session_id.trim()) {
      return v.session_id.trim();
    }
  }
  return null;
}

function extractVerifierSession(rec) {
  if (typeof rec?.verifier_session === 'string' && rec.verifier_session.trim()) {
    return rec.verifier_session.trim();
  }
  const fromCrew = extractCrewSession(rec?.crew);
  if (fromCrew) return fromCrew;
  if (typeof rec?.session_id === 'string' && rec.session_id.trim()) {
    return rec.session_id.trim();
  }
  return null;
}

function extractImageKey(shotId, attempt, report) {
  const inputs = report?.inputs;
  if (Array.isArray(inputs) && inputs.length > 0) {
    const parts = inputs
      .map((item) => {
        if (typeof item === 'string' && item.trim()) return item.trim();
        if (item && typeof item === 'object') {
          if (typeof item.sha256 === 'string' && item.sha256.trim()) {
            return item.sha256.trim().toLowerCase();
          }
          if (typeof item.file === 'string' && item.file.trim()) return item.file.trim();
          if (typeof item.path === 'string' && item.path.trim()) return item.path.trim();
        }
        return null;
      })
      .filter(Boolean)
      .sort();
    if (parts.length > 0) return `${shotId}|${parts.join(',')}`;
  } else if (inputs && typeof inputs === 'object') {
    const id =
      (typeof inputs.sha256 === 'string' && inputs.sha256.trim().toLowerCase()) ||
      (typeof inputs.file === 'string' && inputs.file.trim()) ||
      (typeof inputs.path === 'string' && inputs.path.trim());
    if (id) return `${shotId}|${id}`;
  }
  return `${shotId}|${report?.kind || 'unknown'}|${report?.endpoint || ''}|v${attempt}`;
}

function scanAllQcAttempts(filmDir, shots) {
  const qcRoot = join(filmDir, 'qc');
  if (!isPlainDirectory(qcRoot)) return [];
  const shotIds = new Set(shots.map((s) => s.id));
  for (const ent of readdirSync(qcRoot, { withFileTypes: true })) {
    if (ent.isDirectory() && !ent.isSymbolicLink()) {
      shotIds.add(ent.name);
    }
  }
  const sortedShotIds = [...shotIds].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const attempts = [];

  for (const shotId of sortedShotIds) {
    const shotDir = join(qcRoot, shotId);
    if (!isPlainDirectory(shotDir)) continue;
    const dirs = readdirSync(shotDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.isSymbolicLink() && /^v\d+$/.test(d.name))
      .map((d) => ({ name: d.name, num: Number(d.name.slice(1)) }))
      .sort((a, b) => a.num - b.num);

    for (const d of dirs) {
      const attDir = join(shotDir, d.name);
      const reportPath = join(attDir, 'report.json');
      const vrPath = join(attDir, 'vision-records.jsonl');

      let report = null;
      if (isPlainRegularFile(reportPath)) {
        try {
          report = JSON.parse(readFileSync(reportPath, 'utf8'));
        } catch (error) {
          throw new VsError(
            EXIT_CODES.CHECK_FAILED,
            'CORRUPT_QC_REPORT',
            `验片报告 ${reportPath} 不是合法 JSON：${error.message}`,
          );
        }
      }

      let visionRecords = null;
      if (isPlainRegularFile(vrPath)) {
        const lines = readFileSync(vrPath, 'utf8').split(/\r?\n/);
        visionRecords = [];
        for (let i = 0; i < lines.length; i += 1) {
          const trimmed = lines[i].trim();
          if (!trimmed) continue;
          try {
            visionRecords.push(JSON.parse(trimmed));
          } catch (error) {
            throw new VsError(
              EXIT_CODES.ERROR,
              'CORRUPT_VISION_RECORDS',
              `vision-records.jsonl 第 ${i + 1} 行不是合法 JSON：${error.message}`,
            );
          }
        }
      }

      if (report || (visionRecords && visionRecords.length > 0)) {
        attempts.push({ shotId, attempt: d.num, report, visionRecords });
      }
    }
  }
  return attempts;
}

function readProgramPromptDispositionsSafe(filmDir) {
  const filePath = join(filmDir, 'qc', 'program-dispositions.jsonl');
  if (!existsSync(filePath)) return [];
  if (!isPlainRegularFile(filePath)) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'SYMLINK_FORBIDDEN',
      'qc/program-dispositions.jsonl 必须是片子目录内的普通文件',
    );
  }
  const rows = [];
  const lines = readFileSync(filePath, 'utf8').split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    try {
      rows.push(JSON.parse(trimmed));
    } catch (error) {
      throw new VsError(
        EXIT_CODES.ERROR,
        'CORRUPT_PROGRAM_DISPOSITIONS',
        `qc/program-dispositions.jsonl 第 ${i + 1} 行不是合法 JSON：${error.message}`,
      );
    }
  }
  return rows;
}

function validateEventRow(row, label) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'INVALID_EVENTS_FILE', `${label} 必须是 JSON 对象`);
  }
  for (const key of Object.keys(row)) {
    if (!ALLOWED_EVENT_KEYS.has(key)) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'EVENTS_FORBIDDEN_FIELD',
        `${label} 包含不允许的字段（仅允许计数所需字段：at、kind、role、count、noop；禁止携带会话正文或标识）`,
      );
    }
  }
  const { iso, ms } = parseStrictIsoMs(row.at, `${label}.at`);
  const kind = typeof row.kind === 'string' ? row.kind.trim() : '';
  if (!ALLOWED_EVENT_KINDS.has(kind)) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'INVALID_EVENTS_FILE',
      `${label}.kind 无效（允许：turn、wake、user_nudge、lead_intervention）`,
    );
  }
  let role = 'other';
  if (row.role !== undefined) {
    if (typeof row.role !== 'string' || !ALLOWED_EVENT_ROLES.has(row.role.trim())) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'INVALID_EVENTS_FILE',
        `${label}.role 无效（允许：lead、segment、qc_worker、other）`,
      );
    }
    role = row.role.trim();
  }
  let count = 1;
  if (row.count !== undefined) {
    if (typeof row.count !== 'number' || !Number.isInteger(row.count) || row.count < 1) {
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'INVALID_EVENTS_FILE', `${label}.count 必须是正整数`);
    }
    count = row.count;
  }
  let noop = false;
  if (row.noop !== undefined) {
    if (typeof row.noop !== 'boolean') {
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'INVALID_EVENTS_FILE', `${label}.noop 必须是布尔值`);
    }
    noop = row.noop;
  }
  return { at: iso, ms, kind, role, count, noop };
}

export function readEventsFile(eventsPath) {
  if (typeof eventsPath !== 'string' || !eventsPath.trim()) {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_EVENTS_FILE', '--events 需要提供导出文件路径');
  }
  const absPath = resolve(eventsPath.trim());
  let st;
  try {
    st = lstatSync(absPath);
  } catch (error) {
    throw new VsError(
      EXIT_CODES.ERROR,
      'INVALID_EVENTS_FILE',
      `无法读取 --events 文件：${error.code === 'ENOENT' ? '文件不存在' : error.message}`,
    );
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'INVALID_EVENTS_FILE', '--events 必须是普通文件（禁止目录或符号链接）');
  }

  const raw = readFileSync(absPath, 'utf8');
  const trimmed = raw.trim();
  if (!trimmed) return [];

  let items;
  if (trimmed.startsWith('[')) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new VsError(EXIT_CODES.ERROR, 'INVALID_EVENTS_FILE', '--events JSON 解析失败');
    }
    if (!Array.isArray(parsed)) {
      throw new VsError(EXIT_CODES.ERROR, 'INVALID_EVENTS_FILE', '--events 顶层必须为事件数组或 JSONL');
    }
    items = parsed.map((row, idx) => validateEventRow(row, `events[${idx}]`));
  } else {
    // 先尝试整体 JSON（如 { schema: 1, events: [...] }），否则按 JSONL 逐行解析
    let parsedWhole = null;
    try {
      parsedWhole = JSON.parse(trimmed);
    } catch {
      parsedWhole = null;
    }
    if (parsedWhole && typeof parsedWhole === 'object' && !Array.isArray(parsedWhole) && Object.hasOwn(parsedWhole, 'events')) {
      for (const key of Object.keys(parsedWhole)) {
        if (!ALLOWED_EVENT_WRAPPER_KEYS.has(key)) {
          throw new VsError(
            EXIT_CODES.RULE_REJECTED,
            'EVENTS_FORBIDDEN_FIELD',
            `--events 顶层包含不允许的字段（仅允许 schema、events）`,
          );
        }
      }
      if (parsedWhole.schema !== undefined && parsedWhole.schema !== 1) {
        throw new VsError(EXIT_CODES.RULE_REJECTED, 'INVALID_EVENTS_FILE', '--events 仅支持 schema 版本 1');
      }
      if (!Array.isArray(parsedWhole.events)) {
        throw new VsError(EXIT_CODES.RULE_REJECTED, 'INVALID_EVENTS_FILE', '--events 的 events 字段必须是数组');
      }
      items = parsedWhole.events.map((row, idx) => validateEventRow(row, `events[${idx}]`));
    } else {
      const lines = raw.split(/\r?\n/);
      items = [];
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i].trim();
        if (!line) continue;
        let row;
        try {
          row = JSON.parse(line);
        } catch {
          throw new VsError(
            EXIT_CODES.ERROR,
            'INVALID_EVENTS_FILE',
            `--events 第 ${i + 1} 行不是合法 JSON`,
          );
        }
        items.push(validateEventRow(row, `events 第 ${i + 1} 行`));
      }
    }
  }
  return items;
}

function orderRecordTimestampMs(row) {
  const candidates = [
    row?.voided_at,
    row?.corrected_at,
    row?.failed_at,
    row?.collected_at,
    row?.rendered_at,
    row?.recorded_at,
    row?.created_at,
    row?.at,
  ];
  for (const c of candidates) {
    const ms = tryParseIsoMs(c);
    if (ms !== null) return ms;
  }
  return null;
}

function classifyInvalidRecord(rec) {
  if (rec.valid) return 'valid';
  const reasons = Array.isArray(rec.reasons) ? rec.reasons.filter((x) => typeof x === 'string') : [];
  // Parse failures also carry 'missed'. Only fall back to the flag for legacy rows without reasons.
  const canaryMiss = reasons.includes('CANARY_MISSED') || (reasons.length === 0 && rec.canary === 'missed');
  const formatErr = reasons.some((x) => x !== 'CANARY_MISSED');
  if (canaryMiss && formatErr) return 'both';
  if (canaryMiss) return 'canary_only';
  return 'format_only';
}

function paperIdentity(row, index) {
  // qc record copies the same answer to a new numbered file on every submission.
  if (typeof row.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(row.sha256)) {
    return 'sha256:' + row.sha256.toLowerCase();
  }
  return 'file:' + (row.vision_path || row.file || `#${index + 1}`);
}

function collectVisionEntriesForAttempt(att) {
  if (Array.isArray(att.visionRecords) && att.visionRecords.length > 0) {
    return att.visionRecords.map((r, idx) => ({
      shotId: att.shotId,
      attempt: att.attempt,
      seq: typeof r.seq === 'number' ? r.seq : idx + 1,
      pack_id: r.pack_id ?? att.report?.pack_id ?? null,
      paper: paperIdentity(r, idx),
      verifier_session: extractVerifierSession(r),
      valid: Boolean(r.valid),
      reasons: Array.isArray(r.reasons) ? r.reasons : r.invalid_reason ? [r.invalid_reason] : [],
      canary: r.canary ?? null,
      recorded_at: r.recorded_at ?? att.report?.recorded_at ?? null,
      recorded_ms: tryParseIsoMs(r.recorded_at ?? att.report?.recorded_at),
      kind: att.report?.kind ?? null,
      image_key: extractImageKey(att.shotId, att.attempt, att.report),
    }));
  }

  const report = att.report;
  if (report && Array.isArray(report.vision) && report.vision.length > 0) {
    return report.vision.map((v, idx) => {
      const reasons = Array.isArray(v.reasons)
        ? v.reasons
        : v.invalid_reason
          ? [v.invalid_reason]
          : [];
      const valid =
        typeof v.valid === 'boolean' ? v.valid : reasons.length === 0;
      const recordedAt = v.recorded_at ?? report.recorded_at ?? null;
      return {
        shotId: att.shotId,
        attempt: att.attempt,
        seq: typeof v.seq === 'number' ? v.seq : idx + 1,
        pack_id: v.pack_id ?? report.pack_id ?? null,
        paper: paperIdentity(v, idx),
        verifier_session: extractVerifierSession(v) || (report.vision.length === 1 ? extractCrewSession(report.crew) : null),
        valid,
        reasons,
        canary: v.canary ?? null,
        recorded_at: recordedAt,
        recorded_ms: tryParseIsoMs(recordedAt),
        kind: report.kind ?? null,
        image_key: extractImageKey(att.shotId, att.attempt, report),
      };
    });
  }

  if (report && typeof report.valid === 'boolean') {
    const reasons = Array.isArray(report.invalid_reasons)
      ? report.invalid_reasons
      : report.invalid_reason
        ? [report.invalid_reason]
        : [];
    return [
      {
        shotId: att.shotId,
        attempt: att.attempt,
        seq: 1,
        pack_id: report.pack_id ?? null,
        paper: 'file:report.json',
        verifier_session: extractVerifierSession(report),
        valid: report.valid,
        reasons,
        canary: null,
        recorded_at: report.recorded_at ?? null,
        recorded_ms: tryParseIsoMs(report.recorded_at),
        kind: report.kind ?? null,
        image_key: extractImageKey(att.shotId, att.attempt, report),
      },
    ];
  }

  return [];
}

function summarizeSessionCounts(map) {
  const counts = [...map.values()].map((set) => set.size);
  if (counts.length === 0) {
    return { median: null, max: 0, count: 0 };
  }
  return {
    median: computeMedian(counts),
    max: Math.max(...counts),
    count: counts.length,
  };
}

function computeBaselineMetrics({
  filmDir,
  shots,
  orders,
  durationSec,
  since,
  until,
  eventsPath,
  nowIso,
}) {
  const nowMs = Date.parse(nowIso);
  const parsedSince = since !== undefined && since !== null && since !== ''
    ? parseStrictIsoMs(since, '--since')
    : null;
  const parsedUntil = until !== undefined && until !== null && until !== ''
    ? parseStrictIsoMs(until, '--until')
    : null;
  if (parsedSince && parsedUntil && parsedSince.ms >= parsedUntil.ms) {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_TIME_WINDOW', '--since 必须早于 --until');
  }

  const sinceMs = parsedSince ? parsedSince.ms : null;
  const untilMs = parsedUntil ? parsedUntil.ms : null;
  const asOfMs = untilMs !== null ? untilMs : nowMs;
  const asOfIso = new Date(asOfMs).toISOString();
  const hasTimeFilter = sinceMs !== null || untilMs !== null;

  const inWindowMs = (ms) => {
    if (!hasTimeFilter) return true;
    if (ms === null || !Number.isFinite(ms)) return false;
    if (sinceMs !== null && ms < sinceMs) return false;
    if (untilMs !== null && ms >= untilMs) return false;
    return true;
  };

  const shotsById = new Map(shots.map((s) => [s.id, s]));
  const qcAttempts = scanAllQcAttempts(filmDir, shots);
  const dispositions = readProgramPromptDispositionsSafe(filmDir);
  const events =
    eventsPath !== undefined && eventsPath !== null && eventsPath !== ''
      ? readEventsFile(eventsPath)
      : null;

  // 收集窗口内观测到的时间戳，供缺省 --since/--until 时推算窗口天数
  const observedMs = [];
  for (const att of qcAttempts) {
    const rms = tryParseIsoMs(att.report?.recorded_at);
    if (rms !== null && inWindowMs(rms)) observedMs.push(rms);
    if (Array.isArray(att.visionRecords)) {
      for (const vr of att.visionRecords) {
        const vms = tryParseIsoMs(vr.recorded_at);
        if (vms !== null && inWindowMs(vms)) observedMs.push(vms);
      }
    }
  }
  for (const rec of orders) {
    const oms = orderRecordTimestampMs(rec);
    if (oms !== null && inWindowMs(oms)) observedMs.push(oms);
  }
  let windowDaysRaw = 0;
  if (sinceMs !== null && untilMs !== null) {
    windowDaysRaw = (untilMs - sinceMs) / MS_PER_DAY;
  } else if (sinceMs !== null) {
    windowDaysRaw = Math.max(0, (asOfMs - sinceMs) / MS_PER_DAY);
  } else if (untilMs !== null) {
    if (observedMs.length > 0) {
      const minMs = Math.min(...observedMs);
      windowDaysRaw = untilMs > minMs ? (untilMs - minMs) / MS_PER_DAY : 1;
    }
  } else if (observedMs.length > 0) {
    const minMs = Math.min(...observedMs);
    const maxMs = Math.max(...observedMs);
    // Without explicit bounds, count both UTC dates, including any days between them.
    windowDaysRaw = Math.floor(maxMs / MS_PER_DAY) - Math.floor(minMs / MS_PER_DAY) + 1;
  }

  // 1) 每天通过验收片长（每镜在窗口内首次 kind=video, stage=final, result=pass）
  const videoFinalPasses = qcAttempts
    .filter((att) => {
      const r = att.report;
      if (!r || r.kind !== 'video' || (r.stage ?? 'final') !== 'final' || r.result !== 'pass') return false;
      const rms = tryParseIsoMs(r.recorded_at);
      return inWindowMs(rms);
    })
    .map((att) => ({
      shotId: att.shotId,
      attempt: att.attempt,
      report: att.report,
      recorded_ms: tryParseIsoMs(att.report.recorded_at),
    }))
    .sort((a, b) => {
      const ta = a.recorded_ms ?? 0;
      const tb = b.recorded_ms ?? 0;
      if (ta !== tb) return ta - tb;
      if (a.shotId !== b.shotId) return a.shotId.localeCompare(b.shotId, undefined, { numeric: true });
      return a.attempt - b.attempt;
    });

  const firstPassByShot = new Map();
  for (const item of videoFinalPasses) {
    if (!firstPassByShot.has(item.shotId)) {
      firstPassByShot.set(item.shotId, item);
    }
  }

  const byDay = {};
  if (sinceMs !== null && untilMs !== null) {
    const startDay = new Date(sinceMs);
    const startUtc = Date.UTC(startDay.getUTCFullYear(), startDay.getUTCMonth(), startDay.getUTCDate());
    for (let t = startUtc; t < untilMs; t += MS_PER_DAY) {
      byDay[new Date(t).toISOString().slice(0, 10)] = 0;
    }
  }

  let totalPassedSecRaw = 0;
  for (const [shotId, item] of firstPassByShot.entries()) {
    const sec = Number(shotsById.get(shotId)?.duration_sec) || 0;
    totalPassedSecRaw += sec;
    if (item.recorded_ms !== null) {
      const dayKey = new Date(item.recorded_ms).toISOString().slice(0, 10);
      byDay[dayKey] = Number(((byDay[dayKey] || 0) + sec).toFixed(2));
    }
  }
  const passedSecTotal = roundTo(totalPassedSecRaw, 2);
  const passedSecPerDay = windowDaysRaw > 0 ? roundTo(totalPassedSecRaw / windowDaysRaw, 2) : 0;
  const passedShareOfFilm = durationSec > 0 ? roundTo(totalPassedSecRaw / durationSec, 4) : 0;
  const passedShots = [...firstPassByShot.keys()].sort((a, b) =>
    a.localeCompare(b, undefined, { numeric: true }),
  );

  // 1b) 镜头开工到验片通过时长（小时）
  const startToPassRows = [];
  for (const [shotId, item] of firstPassByShot.entries()) {
    const passMs = item.recorded_ms;
    let startMs = null;
    for (const o of orders) {
      if (o.shot !== shotId) continue;
      if (o.type !== 'order' && o.type !== 'render' && o.source !== 'render') continue;
      const t = tryParseIsoMs(o.created_at || o.rendered_at || o.recorded_at || o.at);
      if (t === null) continue;
      // The window selects passes. Their first order or render may predate it.
      if (passMs !== null && t > passMs) continue;
      if (startMs === null || t < startMs) startMs = t;
    }
    const hours = startMs !== null && passMs !== null ? roundTo((passMs - startMs) / MS_PER_HOUR, 2) : null;
    startToPassRows.push({
      shot: shotId,
      start_at: startMs !== null ? new Date(startMs).toISOString() : null,
      pass_at: item.report.recorded_at || null,
      hours,
      sec: Number(shotsById.get(shotId)?.duration_sec) || 0,
    });
  }
  const startToPassHoursList = startToPassRows.map((r) => r.hours).filter((h) => h !== null);

  // 2) 验片首次无效率 + 3) 每张图 / 每镜头验片会话数
  const allVisionEntries = [];
  for (const att of qcAttempts) {
    for (const entry of collectVisionEntriesForAttempt(att)) {
      if (inWindowMs(entry.recorded_ms)) {
        entry.verifier_session = normalizeSessionRef(entry.verifier_session);
        allVisionEntries.push(entry);
      }
    }
  }
  allVisionEntries.sort((a, b) => {
    const ta = a.recorded_ms ?? 0;
    const tb = b.recorded_ms ?? 0;
    if (ta !== tb) return ta - tb;
    if (a.shotId !== b.shotId) return a.shotId.localeCompare(b.shotId, undefined, { numeric: true });
    if (a.attempt !== b.attempt) return a.attempt - b.attempt;
    return a.seq - b.seq;
  });

  const firstByPaper = new Map();
  for (const entry of allVisionEntries) {
    const key = JSON.stringify([entry.shotId, entry.attempt, entry.pack_id, entry.paper, entry.verifier_session]);
    if (!firstByPaper.has(key)) {
      firstByPaper.set(key, entry);
    }
  }

  let validFirst = 0;
  let invalidFirst = 0;
  let canaryOnly = 0;
  let formatOnly = 0;
  let bothInvalid = 0;

  const sessionsByShot = new Map();
  const sessionsByImage = new Map();
  const sessionsByKeyframeImage = new Map();

  let anonymousPapers = 0;
  for (const [paperKey, entry] of firstByPaper.entries()) {
    const cls = classifyInvalidRecord(entry);
    if (cls === 'valid') validFirst += 1;
    else {
      invalidFirst += 1;
      if (cls === 'canary_only') canaryOnly += 1;
      else if (cls === 'format_only') formatOnly += 1;
      else if (cls === 'both') bothInvalid += 1;
    }

    if (!entry.verifier_session) anonymousPapers += 1;
    const sessionId = entry.verifier_session ? 'session:' + entry.verifier_session : 'anon:' + paperKey;

    if (!sessionsByShot.has(entry.shotId)) sessionsByShot.set(entry.shotId, new Set());
    sessionsByShot.get(entry.shotId).add(sessionId);

    if (!sessionsByImage.has(entry.image_key)) sessionsByImage.set(entry.image_key, new Set());
    sessionsByImage.get(entry.image_key).add(sessionId);

    if (entry.kind === 'keyframe') {
      if (!sessionsByKeyframeImage.has(entry.image_key)) {
        sessionsByKeyframeImage.set(entry.image_key, new Set());
      }
      sessionsByKeyframeImage.get(entry.image_key).add(sessionId);
    }
  }

  const totalFirst = validFirst + invalidFirst;
  const qcFirstInvalidRate = totalFirst > 0 ? roundTo(invalidFirst / totalFirst, 4) : null;
  const sessionsPerShot = summarizeSessionCounts(sessionsByShot);
  const sessionsPerImage = {
    ...summarizeSessionCounts(sessionsByImage),
    by_keyframe_only: summarizeSessionCounts(sessionsByKeyframeImage),
  };

  // 4) 程序提示挂起时长（每个 (shot, kind, endpoint) 窗口内最新报告仍待处置）
  // Match qc-vision programReports: a recheck can carry the original prompt deadline.
  const isInterim = (r) => r.valid === false || r.result === 'pending' || r.result === 'invalid';
  const latestBySlot = new Map();
  for (const att of qcAttempts) {
    const r = att.report;
    if (!r) continue;
    const rms = tryParseIsoMs(r.recorded_at);
    if (!inWindowMs(rms)) continue;
    if (isInterim(r) && r.program_prompts?.resolved !== false) continue;
    const slotKey = `${att.shotId}|${r.kind || 'keyframe'}|${r.endpoint || ''}`;
    const prev = latestBySlot.get(slotKey);
    if (!prev || att.attempt > prev.attempt) {
      latestBySlot.set(slotKey, att);
    }
  }

  const disposedPromptIdsByAttempt = new Map();
  for (const row of dispositions) {
    if (!row || row.type !== 'program_prompt_disposition') continue;
    const dms = tryParseIsoMs(row.disposed_at || row.recorded_at || row.created_at || row.at);
    if (dms !== null && dms > asOfMs) continue;
    const key = `${row.shot}|v${Number(row.attempt)}|${row.pack_id || ''}`;
    if (!disposedPromptIdsByAttempt.has(key)) disposedPromptIdsByAttempt.set(key, new Set());
    if (typeof row.prompt_id === 'string' && row.prompt_id.trim()) {
      disposedPromptIdsByAttempt.get(key).add(row.prompt_id.trim());
    } else {
      disposedPromptIdsByAttempt.get(key).add('*');
    }
  }

  const programPromptItems = [];
  for (const att of latestBySlot.values()) {
    const r = att.report;
    if (!isInterim(r)) {
      if (!['needs_human', 'fail'].includes(r.result)) continue;
      if (!Array.isArray(r.needs_human) || !r.needs_human.includes('program')) continue;
    }
    if (r.program_prompts_resolved === true || r.program_prompts?.resolved === true) continue;

    const exactDisp =
      disposedPromptIdsByAttempt.get(`${att.shotId}|v${att.attempt}|${r.pack_id || ''}`) ||
      disposedPromptIdsByAttempt.get(`${att.shotId}|v${att.attempt}|`);
    // A program blocker alone (e.g. missing program.json) is not an actionable prompt.
    const summary = r.program_prompts;
    if (!summary) continue;
    if (Array.isArray(summary.prompts)) {
      const pending = summary.prompts.some((prompt) =>
        prompt?.status === 'pending' && prompt.prompt_id && !exactDisp?.has(prompt.prompt_id));
      if (!pending) continue;
    } else {
      const ids = summary.pending_prompt_ids ?? summary.prompt_ids;
      if (Array.isArray(ids)) {
        if (!ids.some((id) => id && !exactDisp?.has(id))) continue;
      } else if (!Number.isInteger(summary.pending_count) || summary.pending_count <= (exactDisp?.size ?? 0)) {
        continue;
      }
    }

    const detectedMs = tryParseIsoMs(summary.detected_at) ?? tryParseIsoMs(r.recorded_at);
    const dueMs = tryParseIsoMs(summary.due_at) ??
      (detectedMs === null ? null : detectedMs + PROGRAM_PROMPT_DEADLINE_HOURS * MS_PER_HOUR);
    const pendingHours =
      detectedMs !== null ? roundTo(Math.max(0, (asOfMs - detectedMs) / MS_PER_HOUR), 2) : 0;
    programPromptItems.push({
      shot: att.shotId,
      attempt: att.attempt,
      kind: r.kind || 'video',
      ...(r.endpoint ? { endpoint: r.endpoint } : {}),
      detected_at: detectedMs !== null ? new Date(detectedMs).toISOString() : null,
      pending_hours: pendingHours,
      over_24h: dueMs !== null && asOfMs >= dueMs,
    });
  }
  programPromptItems.sort((a, b) => {
    if (b.pending_hours !== a.pending_hours) return b.pending_hours - a.pending_hours;
    return a.shot.localeCompare(b.shot, undefined, { numeric: true });
  });
  const programPromptHours = programPromptItems.map((x) => x.pending_hours);
  const programPromptPending = {
    pending_count: programPromptItems.length,
    over_24h_count: programPromptItems.filter((x) => x.over_24h).length,
    max_hours: programPromptHours.length > 0 ? Math.max(...programPromptHours) : 0,
    median_hours: computeMedian(programPromptHours),
    items: programPromptItems,
  };

  // 5) 错单与误登记数
  let importVoidCount = 0;
  let collectCorrectionCount = 0;
  let failedOrderCount = 0;
  const quarantinedOrderIds = new Set();

  const receiptsBeforeAsOf = new Set();
  const progressPlatformBeforeAsOf = new Set();
  const startedBeforeAsOf = new Set();

  for (const row of orders) {
    const oms = orderRecordTimestampMs(row);
    const beforeAsOf = oms === null || oms < asOfMs;
    if (beforeAsOf && row.order_id) {
      if (row.type === 'collect' || row.source === 'collect' || row.type === 'fail') {
        receiptsBeforeAsOf.add(row.order_id);
      } else if (row.type === 'progress') {
        if (typeof row.platform_order_id === 'string' && row.platform_order_id.trim()) {
          progressPlatformBeforeAsOf.add(row.order_id);
        }
        const st = typeof row.state === 'string' ? row.state.trim().toLowerCase() : '';
        const pct = Number(row.progress);
        if (STARTED_PROGRESS_STATES.has(st) || (Number.isFinite(pct) && pct > 0)) {
          startedBeforeAsOf.add(row.order_id);
        }
      }
    }

    if (!inWindowMs(oms)) continue;
    if (row.type === 'import_void') importVoidCount += 1;
    else if (row.type === 'collect_correction') collectCorrectionCount += 1;
    else if (row.type === 'fail') failedOrderCount += 1;
    if (
      row.order_id &&
      (row.type === 'quarantine' || (row.type === 'collect' && row.quarantine))
    ) {
      quarantinedOrderIds.add(row.order_id);
    }
  }

  const { current: currentPause, intervals: pauseIntervals } = readPauses(filmDir);
  let unknownAcceptanceCount = 0;
  for (const row of orders) {
    if (row.type !== 'order' || row.step === 'render' || !row.order_id) continue;
    const createdMs = tryParseIsoMs(row.created_at);
    if (!inWindowMs(createdMs)) continue;
    if (receiptsBeforeAsOf.has(row.order_id)) continue;
    const hasPlatformId =
      (typeof row.platform_order_id === 'string' && row.platform_order_id.trim().length > 0) ||
      progressPlatformBeforeAsOf.has(row.order_id);
    if (hasPlatformId || startedBeforeAsOf.has(row.order_id)) continue;
    if (
      createdMs !== null &&
      activeElapsedMs(createdMs, asOfMs, pauseIntervals, currentPause) >= UNKNOWN_ACCEPTANCE_MS
    ) {
      unknownAcceptanceCount += 1;
    }
  }

  const quarantinedCount = quarantinedOrderIds.size;
  const orderErrors = {
    total: importVoidCount + collectCorrectionCount + unknownAcceptanceCount + quarantinedCount,
    import_void: importVoidCount,
    collect_correction: collectCorrectionCount,
    unknown_acceptance: unknownAcceptanceCount,
    quarantined: quarantinedCount,
    failed: failedOrderCount,
  };

  // 6) --events 导入指标（会话轮次、叫醒次数、本人催问、主控介入）
  let eventsSummary;
  if (events === null) {
    eventsSummary = {
      provided: false,
      events_in_window: 0,
      turns: null,
      turns_by_role: null,
      wakes: null,
      noop_wakes: null,
      noop_wake_rate: null,
      user_nudges: null,
      lead_interventions: null,
      turns_per_passed_sec: null,
      wakes_per_passed_sec: null,
      user_nudges_per_passed_sec: null,
      lead_interventions_per_passed_sec: null,
    };
  } else {
    let eventsInWindow = 0;
    let turns = 0;
    const turnsByRole = { lead: 0, segment: 0, qc_worker: 0, other: 0 };
    let wakes = 0;
    let noopWakes = 0;
    let userNudges = 0;
    let leadInterventions = 0;

    for (const ev of events) {
      if (!inWindowMs(ev.ms)) continue;
      eventsInWindow += 1;
      if (ev.kind === 'turn') {
        turns += ev.count;
        turnsByRole[ev.role] += ev.count;
      } else if (ev.kind === 'wake') {
        wakes += ev.count;
        if (ev.noop) noopWakes += ev.count;
      } else if (ev.kind === 'user_nudge') {
        userNudges += ev.count;
      } else if (ev.kind === 'lead_intervention') {
        leadInterventions += ev.count;
      }
    }

    eventsSummary = {
      provided: true,
      events_in_window: eventsInWindow,
      turns,
      turns_by_role: turnsByRole,
      wakes,
      noop_wakes: noopWakes,
      noop_wake_rate: wakes > 0 ? roundTo(noopWakes / wakes, 4) : null,
      user_nudges: userNudges,
      lead_interventions: leadInterventions,
      turns_per_passed_sec: totalPassedSecRaw > 0 ? roundTo(turns / totalPassedSecRaw, 2) : null,
      wakes_per_passed_sec: totalPassedSecRaw > 0 ? roundTo(wakes / totalPassedSecRaw, 2) : null,
      user_nudges_per_passed_sec: totalPassedSecRaw > 0 ? roundTo(userNudges / totalPassedSecRaw, 2) : null,
      lead_interventions_per_passed_sec:
        totalPassedSecRaw > 0 ? roundTo(leadInterventions / totalPassedSecRaw, 2) : null,
    };
  }

  return {
    window: {
      since: parsedSince ? parsedSince.iso : null,
      until: parsedUntil ? parsedUntil.iso : null,
      as_of: asOfIso,
      days: roundTo(windowDaysRaw, 4),
    },
    passed_sec_per_day: passedSecPerDay,
    qc_first_invalid_rate: qcFirstInvalidRate,
    qc_sessions_per_image: sessionsPerImage,
    qc_sessions_per_shot: sessionsPerShot,
    program_prompt_pending: programPromptPending,
    order_errors: orderErrors,
    baseline: {
      passed: {
        total_sec: passedSecTotal,
        per_day: passedSecPerDay,
        share_of_film: passedShareOfFilm,
        shot_count: passedShots.length,
        shots: passedShots,
        by_day: byDay,
      },
      shot_start_to_pass_hours: {
        median: computeMedian(startToPassHoursList),
        count: startToPassHoursList.length,
        rows: startToPassRows,
      },
      qc_first_invalid: {
        rate: qcFirstInvalidRate,
        valid_first: validFirst,
        invalid_first: invalidFirst,
        total_first: totalFirst,
        anonymous_papers: anonymousPapers,
        canary_only: canaryOnly,
        format_only: formatOnly,
        both: bothInvalid,
      },
      qc_sessions_per_image: sessionsPerImage,
      qc_sessions_per_shot: sessionsPerShot,
      program_prompt_pending: programPromptPending,
      order_errors: orderErrors,
      events: eventsSummary,
    },
  };
}

function countNonEmptyLines(filePath) {
  if (!filePath || !existsSync(filePath)) return 0;
  return readFileSync(filePath, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0).length;
}

const NON_USER_GATES = new Set(['egress', 'scope']);
const REQUEST_GATE_RE = /^([a-z0-9]+)-v\d+\.json$/i;

function countGateRequestTouches(dirPath) {
  if (!dirPath || !existsSync(dirPath)) {
    return { gateCards: 0, budgetCards: 0, skippedRequests: 0 };
  }
  let gateCards = 0;
  let budgetCards = 0;
  let skippedRequests = 0;
  for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    let doc = null;
    try {
      doc = JSON.parse(readFileSync(join(dirPath, entry.name), 'utf8'));
    } catch {
      // 读不通或旧格式按原口径计
      gateCards += 1;
      continue;
    }
    const rawGate = typeof doc?.gate === 'string' && doc.gate.trim()
      ? doc.gate.trim().toLowerCase()
      : (REQUEST_GATE_RE.exec(entry.name)?.[1] || '').toLowerCase();
    // 明确标不需要用户的请求（如默认上限内的 g1）不计入用户打扰
    if (doc?.needs_user === false) {
      skippedRequests += 1;
      continue;
    }
    // 不发给用户的关卡（egress/scope）除非显式标 needs_user: true，否则不计
    if (NON_USER_GATES.has(rawGate) && doc?.needs_user !== true) {
      skippedRequests += 1;
      continue;
    }
    // 加预算单列，不计入 SC8 的 3 次拍板
    if (rawGate === 'budget') {
      budgetCards += 1;
      continue;
    }
    // 其余（g0/g2/g3、超上限的 g1，以及缺 needs_user 的旧请求）按原口径计入
    gateCards += 1;
  }
  return { gateCards, budgetCards, skippedRequests };
}

function computeCreditsPerSec(orders, durationSec) {
  const billable = orders.filter(
    (rec) =>
      (rec.type === 'collect' || rec.source === 'collect') &&
      String(rec.service || 'mivo').trim().toLowerCase() === 'mivo',
  );

  if (billable.length === 0) {
    return { value: null, reason: 'UNKNOWN' };
  }

  let totalCredits = 0;
  for (const rec of billable) {
    if (typeof rec.credits !== 'number' || !Number.isFinite(rec.credits) || rec.credits < 0) {
      return { value: null, reason: 'UNKNOWN' };
    }
    totalCredits += rec.credits;
  }

  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    return { value: null, reason: 'UNKNOWN' };
  }

  return Number((totalCredits / durationSec).toFixed(4));
}

function computeOrderCounts(orders) {
  let images = 0;
  let videos = 0;
  let videoSec = 0;
  let generationAttempts = 0;

  for (const rec of orders) {
    if (rec.type === 'order') {
      const step = String(rec.step || '').trim();
      if (step === 'gen' || step === 'keyframe') {
        images += 1;
        generationAttempts += 1;
      } else if (step === 'video') {
        videos += 1;
        generationAttempts += 1;
        const dur = Number(rec.duration_sec);
        if (Number.isFinite(dur) && dur > 0) videoSec += dur;
      } else if (
        step === 'polish' ||
        step === 'polish_sunburst' ||
        step === 'upscale' ||
        step === 'upscale_4k'
      ) {
        images += 1;
      }
    } else if (rec.source === 'render' || rec.source === 'import') {
      generationAttempts += 1;
      if (rec.step === 'video' || rec.step === 'render') {
        videos += 1;
        const dur = Number(rec.duration_sec);
        if (Number.isFinite(dur) && dur > 0) videoSec += dur;
      } else {
        images += 1;
      }
    }
  }

  return {
    images,
    videos,
    video_sec: Number(videoSec.toFixed(2)),
    generation_attempts: generationAttempts,
  };
}

export function computeMetrics(
  filmDir,
  { libDir, write = false, env = process.env, configPath, since, until, eventsPath } = {},
) {
  const dir = resolve(filmDir);
  const film = readFilm(dir);
  const shots = readShots(dir);
  const orderHistory = readOrderHistory(dir);
  const orders = effectiveOrders(orderHistory);
  const resolvedLib = write
    ? resolveRequiredLibraryDir({ libDir, env, configPath })
    : resolveOptionalLibraryDir({ libDir, env, configPath });

  const shotCount = shots.length;
  let keyframeFirstPass = 0;
  let videoFirstPass = 0;
  let totalQcReports = 0;

  for (const shot of shots) {
    const reports = listShotQcReports(dir, shot.id);
    totalQcReports += reports.length;

    const kfReports = reports.filter((r) => r.data?.kind === 'keyframe');
    if (kfReports.length > 0 && kfReports[0].data?.result === 'pass') {
      keyframeFirstPass += 1;
    }

    const vidReports = reports.filter((r) => r.data?.kind === 'video');
    if (vidReports.length > 0 && vidReports[0].data?.result === 'pass') {
      videoFirstPass += 1;
    }
  }

  const orderCounts = computeOrderCounts(orders);
  const totalAttempts =
    orderCounts.generation_attempts > 0 ? orderCounts.generation_attempts : totalQcReports;

  const firstPassRateKeyframe =
    shotCount > 0 ? Number((keyframeFirstPass / shotCount).toFixed(4)) : 0;
  const firstPassRateVideo = shotCount > 0 ? Number((videoFirstPass / shotCount).toFixed(4)) : 0;
  const attemptsPerShot = shotCount > 0 ? Number((totalAttempts / shotCount).toFixed(4)) : 0;

  const durationSec = Number(film.duration_sec) || 0;
  const creditsPerSec = computeCreditsPerSec(orders, durationSec);

  const escapesPath = resolvedLib ? join(resolvedLib, 'data', 'escapes.jsonl') : null;
  const escapes = countNonEmptyLines(escapesPath);

  const { gateCards, budgetCards, skippedRequests } = countGateRequestTouches(
    join(dir, 'approvals', 'requests'),
  );
  const exceptionMessages =
    countNonEmptyLines(join(dir, 'exceptions.jsonl')) +
    countNonEmptyLines(join(dir, 'escalations.jsonl'));
  const userTouches = gateCards + exceptionMessages;

  const computedAt = new Date().toISOString();
  const baselineMetrics = computeBaselineMetrics({
    filmDir: dir,
    shots,
    orders: orderHistory,
    durationSec,
    since,
    until,
    eventsPath,
    nowIso: computedAt,
  });

  const result = {
    ok: true,
    film_dir: dir,
    quarantined: quarantinedOrders(orders),
    codename: film.codename || '',
    series: film.series || '',
    shot_count: shotCount,
    duration_sec: durationSec,
    first_pass_rate_keyframe: firstPassRateKeyframe,
    first_pass_rate_video: firstPassRateVideo,
    attempts_per_shot: attemptsPerShot,
    credits_per_sec: creditsPerSec,
    escapes,
    user_touches: userTouches,
    budget_touches: budgetCards,
    counts: {
      images: orderCounts.images,
      videos: orderCounts.videos,
      video_sec: orderCounts.video_sec,
    },
    breakdown: {
      keyframe_first_pass_shots: keyframeFirstPass,
      video_first_pass_shots: videoFirstPass,
      total_attempts: totalAttempts,
      gate_cards: gateCards,
      budget_cards: budgetCards,
      skipped_requests: skippedRequests,
      exception_messages: exceptionMessages,
      escapes_file: escapesPath && existsSync(escapesPath) ? escapesPath : null,
    },
    ...baselineMetrics,
    computed_at: computedAt,
  };

  if (write && resolvedLib) {
    const metricsFile = join(resolvedLib, 'data', 'metrics.jsonl');
    mkdirSync(dirname(metricsFile), { recursive: true });
    const previous = env.VIDEO_STUDIO_LIBRARY_MIGRATION?.trim() && existsSync(metricsFile)
      ? readFileSync(metricsFile) : null;
    const separator = previous?.length && previous.at(-1) !== 10 ? '\n' : '';
    appendFileSync(metricsFile, separator + JSON.stringify(result) + '\n', 'utf8');
    result.written_to = metricsFile;
  }

  return result;
}
