#!/usr/bin/env node
// 全设备定时任务清理筛选器（只读读库 + 只读查 GitHub PR，零删除动作）：
//   node scripts/schedule-prune.mjs local-list [--db <cindy*.db>]
//     → 读取本机活动 Cindy 库 schedules 表，输出 JSON 供中枢汇总。
//   node scripts/schedule-prune.mjs [--daily] [--dry-run] [--exit-skip] [--config <path>] [--state-dir <dir>]
//     → 并发读取全设备 schedules 表，查 PR mergedAt/closedAt，按规则生成待删批次与暂停清单，
//       写入 state/schedule-prune-batches.json（每批严格单台设备且 ≤ 20 条），并在状态文件记录运行日期与暂停提醒去重。
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { selectCindyDatabases } from './lib/cindy-profile.mjs';
import { inspectReadOnlySqliteMode, openReadOnlyNodeSqlite, verifyReadOnlySqliteSnapshot } from './lib/sqlite-readonly.mjs';
import { toSweeperPath } from './lib/sweeper-path.mjs';

export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;
export const EXPIRED_ONE_OFF_MIN_AGE_MS = 72 * HOUR_MS;
export const PR_ENDED_MIN_AGE_MS = 72 * HOUR_MS;
export const PAUSED_REMIND_MIN_AGE_MS = 14 * DAY_MS;
export const PAUSED_REMIND_COOLDOWN_MS = 7 * DAY_MS;
export const IN_FLIGHT_BATCH_PROTECT_MS = 15 * 60_000;
export const DEFAULT_MAX_BATCH_SIZE = 20;
export const SCHEDULE_PRUNE_BATCHES_FILE = 'schedule-prune-batches.json';
export const SCHEDULE_PRUNE_STATE_FILE = 'schedule-prune-state.json';

const HERE = dirname(fileURLToPath(import.meta.url));
const TOOL_ROOT = resolve(HERE, '..');
const DEFAULT_CONFIG_PATH = join(TOOL_ROOT, 'config', 'fleet-sweeper.config.json');

const SCHEDULE_ID_RE = /^[\w-]{1,120}$/;
const DEVICE_ID_RE = /^[\w-]+$/;
const GITHUB_PR_URL_RE = /^https?:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/([1-9]\d*)(?:\/.*|[?#].*)?$/i;
const SLUG_PART_RE = /^[\w.-]+$/;

const pick = (cols, name) => (cols.has(name) ? name : `NULL AS ${name}`);

function atomicWriteJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  renameSync(tmp, path);
}

function readJsonOr(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return fallback;
  }
}

export function formatShanghaiDate(nowMs = Date.now()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(nowMs));
}

export function toFiniteTimestampMs(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      return Number.isFinite(n) && n > 0 ? n : null;
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function makeGitHubPrRef(owner, repo, rawNumber) {
  const o = String(owner ?? '').trim();
  const r = String(repo ?? '').trim();
  const number = Number(rawNumber);
  if (!o || !r || o === '.' || o === '..' || r === '.' || r === '..') return null;
  if (!SLUG_PART_RE.test(o) || !SLUG_PART_RE.test(r)) return null;
  if (!Number.isSafeInteger(number) || number < 1) return null;
  const slug = `${o}/${r}`;
  return { slug, number, key: `${slug.toLowerCase()}#${number}` };
}

/**
 * 解析定时任务的 pr_trigger / prTrigger 字段。
 * 返回 { hasPrTrigger, ref }：
 * - hasPrTrigger=false 表示非 PR 跟进定时；
 * - hasPrTrigger=true 且 ref=null 表示是 PR 跟进定时但无法解析为 GitHub PR（fail-closed：不删、不进暂停提醒）。
 */
export function parsePrTrigger(raw) {
  if (raw == null) return { hasPrTrigger: false, ref: null };
  let obj = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed || trimmed === 'null' || trimmed === '{}') {
      return { hasPrTrigger: false, ref: null };
    }
    try {
      obj = JSON.parse(trimmed);
    } catch {
      const urlMatch = GITHUB_PR_URL_RE.exec(trimmed);
      if (urlMatch) {
        return { hasPrTrigger: true, ref: makeGitHubPrRef(urlMatch[1], urlMatch[2], urlMatch[3]) };
      }
      return { hasPrTrigger: true, ref: null };
    }
    if (obj === null) {
      return { hasPrTrigger: false, ref: null };
    }
  }
  if (typeof obj !== 'object' || Array.isArray(obj)) {
    return { hasPrTrigger: true, ref: null };
  }
  if (Object.keys(obj).length === 0) {
    return { hasPrTrigger: false, ref: null };
  }
  if (typeof obj.url === 'string' && obj.url.trim()) {
    const urlMatch = GITHUB_PR_URL_RE.exec(obj.url.trim());
    if (urlMatch) {
      return { hasPrTrigger: true, ref: makeGitHubPrRef(urlMatch[1], urlMatch[2], urlMatch[3]) };
    }
    return { hasPrTrigger: true, ref: null };
  }
  const owner = obj.owner;
  const repo = obj.repo;
  const num = obj.number ?? obj.prNumber ?? obj.pr_number;
  if (owner && repo && num != null) {
    return { hasPrTrigger: true, ref: makeGitHubPrRef(owner, repo, num) };
  }
  return { hasPrTrigger: true, ref: null };
}

function readSchedulesFromDb(dbPath) {
  const snapshot = inspectReadOnlySqliteMode(dbPath);
  const db = openReadOnlyNodeSqlite(dbPath, { immutable: snapshot.immutable });
  let rows;
  try {
    const cols = new Set(db.prepare('PRAGMA table_info(schedules)').all().map((c) => c.name));
    if (!cols.size || !cols.has('id') || !cols.has('status') || !cols.has('recurring')) {
      throw new Error('schedules 表缺失或缺少必要列');
    }
    const selectCols = [
      'id',
      pick(cols, 'name'),
      'status',
      'recurring',
      pick(cols, 'last_fired_at'),
      pick(cols, 'last_finished_at'),
      pick(cols, 'updated_at'),
      pick(cols, 'created_at'),
      pick(cols, 'expire_at'),
      pick(cols, 'paused_at'),
      pick(cols, 'pr_trigger'),
    ];
    rows = db.prepare(`SELECT ${selectCols.join(', ')} FROM schedules`).all();
  } finally {
    db.close();
  }
  verifyReadOnlySqliteSnapshot(dbPath, snapshot);
  return rows;
}

function describeReadError(error) {
  const code = error?.code || error?.errcode;
  const message = String(error?.message || error || '读库失败').replace(/\s+/g, ' ').trim();
  if (/SQLITE_BUSY|database is locked/i.test(message) || code === 'SQLITE_BUSY') {
    return `会话库忙（被锁）：${message.slice(0, 140)}`;
  }
  if (code === 'ENOENT') return '本机找不到 Cindy 会话库';
  return (code && code !== message ? `${code}：${message}` : message).slice(0, 180);
}

/** 只读读取本机当前活动 Cindy 会话库的 schedules 表；任何异常 fail-closed 返回 { ok: false, error, schedules: [] }。 */
export function readLocalSchedules({ dbPath, appData } = {}) {
  try {
    const file = dbPath ?? selectCindyDatabases(appData)[0]?.db;
    if (!file) {
      return { ok: false, error: '本机找不到 Cindy 会话库', schedules: [] };
    }
    let rows;
    try {
      rows = readSchedulesFromDb(file);
    } catch (error) {
      if (error?.code !== 'session-catalog-changed') throw error;
      rows = readSchedulesFromDb(file);
    }
    const schedules = rows.map((row) => ({
      id: String(row.id ?? ''),
      name: row.name == null ? '' : String(row.name),
      status: row.status == null ? '' : String(row.status),
      recurring: row.recurring === 1 || row.recurring === true ? true
        : (row.recurring === 0 || row.recurring === false ? false : null),
      last_fired_at: toFiniteTimestampMs(row.last_fired_at),
      last_finished_at: toFiniteTimestampMs(row.last_finished_at),
      updated_at: toFiniteTimestampMs(row.updated_at),
      created_at: toFiniteTimestampMs(row.created_at),
      expire_at: toFiniteTimestampMs(row.expire_at),
      paused_at: toFiniteTimestampMs(row.paused_at),
      pr_trigger: row.pr_trigger == null ? null : String(row.pr_trigger),
    }));
    return { ok: true, schedules };
  } catch (error) {
    return { ok: false, error: describeReadError(error), schedules: [] };
  }
}

/** 严格校验远端/子进程 local-list 的 JSON 输出，格式不全即 fail-closed 报错。 */
export function parseDeviceSchedulesOutput(stdout) {
  let payload;
  try {
    payload = JSON.parse(String(stdout ?? ''));
  } catch {
    throw new Error('定时列表输出不是有效 JSON');
  }
  if (payload?.version !== 1 || payload?.ok !== true || !Array.isArray(payload.schedules)) {
    throw new Error(payload?.error ? String(payload.error).slice(0, 180) : '定时列表输出不完整');
  }
  const seen = new Set();
  const normalized = [];
  for (const row of payload.schedules) {
    if (!row || typeof row !== 'object') throw new Error('定时条目结构无效');
    const id = String(row.id ?? '').trim();
    if (!SCHEDULE_ID_RE.test(id) || seen.has(id)) {
      throw new Error('定时 ID 缺失、非法或重复');
    }
    seen.add(id);
    normalized.push(row);
  }
  return normalized;
}

/** 解析 `gh api repos/<slug>/pulls/<number>` 响应，提取状态与 mergedAt/closedAt。 */
export function parsePullRequestDetails(stdout, number) {
  let pr;
  try {
    pr = JSON.parse(String(stdout ?? ''));
  } catch {
    return { state: 'UNKNOWN', mergedAt: null, closedAt: null };
  }
  if (pr?.number !== number) {
    return { state: 'UNKNOWN', mergedAt: null, closedAt: null };
  }
  if (pr.merged_at) {
    return { state: 'MERGED', mergedAt: pr.merged_at, closedAt: pr.closed_at ?? null };
  }
  if (pr.state === 'closed') {
    return { state: 'CLOSED', mergedAt: null, closedAt: pr.closed_at ?? null };
  }
  if (pr.state === 'open') {
    return { state: 'OPEN', mergedAt: null, closedAt: null };
  }
  return { state: 'UNKNOWN', mergedAt: null, closedAt: null };
}

/** 通过 sweeper-gh 只读查询单条 GitHub PR 的状态与结束时间；失败返回 UNKNOWN（fail-closed）。 */
export async function lookupPrDetails(slug, number, { signal, runAsyncFn } = {}) {
  const run = runAsyncFn ?? (await import('./fleet-sweeper.mjs')).runAsync;
  const timeoutSignal = AbortSignal.timeout(30_000);
  const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  const result = await run('gh', ['api', '--hostname', 'github.com', `repos/${slug}/pulls/${number}`], {
    signal: combined,
    env: { PATH: toSweeperPath({ path: process.env.PATH }) },
  });
  if (!result?.ok) return { state: 'UNKNOWN', mergedAt: null, closedAt: null };
  return parsePullRequestDetails(result.stdout, number);
}

/**
 * 纯判定函数：对单台设备读出的 schedules 进行分类。
 * 规则：
 * 1) 带 prTrigger：按 GitHub 的 mergedAt/closedAt，MERGED 或 CLOSED 满 72 小时 → 待删（不论 active/paused/expired）；
 *    PR OPEN、未满 72 小时、缺少结束时间或状态未知 → 保留（且永不进暂停清单）。
 * 2) 不带 prTrigger 且 recurring=false 且 status=expired 且最后触发（last_fired_at）满 72 小时 → 待删；
 *    未满 72 小时或无 last_fired_at → 保留。
 * 3) 不带 prTrigger 且 status=paused 且暂停满 14 天 → 只进暂停清单，不进待删清单。
 * 4) 其余一律保留（含所有启用中的非 PR 跟进循环定时）。
 */
export function classifyDeviceSchedules({
  device = 'local',
  deviceName = device,
  deviceId = 'local',
  schedules = [],
  prLookup = () => ({ state: 'UNKNOWN', mergedAt: null, closedAt: null }),
  nowMs = Date.now(),
  thresholds = {},
} = {}) {
  const expiredMinMs = thresholds.expiredOneOffMinAgeMs ?? EXPIRED_ONE_OFF_MIN_AGE_MS;
  const prEndedMinMs = thresholds.prEndedMinAgeMs ?? PR_ENDED_MIN_AGE_MS;
  const pausedMinMs = thresholds.pausedRemindMinAgeMs ?? PAUSED_REMIND_MIN_AGE_MS;

  const toDelete = [];
  const paused = [];
  const kept = [];
  const unknownPrs = [];

  for (const row of schedules) {
    if (!row || typeof row !== 'object') continue;
    const id = String(row.id ?? '').trim();
    if (!id) continue;
    const name = String(row.name ?? '').trim();
    const status = String(row.status ?? '').trim().toLowerCase();
    const isOneOff = row.recurring === false || row.recurring === 0 || row.recurring === '0';
    const { hasPrTrigger, ref: prRef } = parsePrTrigger(row.pr_trigger ?? row.prTrigger);

    if (hasPrTrigger) {
      if (!prRef) {
        unknownPrs.push({ device, deviceId, id, name, reason: 'prTrigger 无法解析为 GitHub PR' });
        kept.push({ device, deviceId, id, name, reason: 'prTrigger 无法解析，保守保留' });
        continue;
      }
      const pr = prLookup(prRef.slug, prRef.number) ?? { state: 'UNKNOWN', mergedAt: null, closedAt: null };
      const prState = String(pr.state ?? 'UNKNOWN').toUpperCase();
      if (prState === 'MERGED' || prState === 'CLOSED') {
        const rawEndedAt = prState === 'MERGED'
          ? (pr.mergedAt ?? pr.merged_at ?? pr.closedAt ?? pr.closed_at)
          : (pr.closedAt ?? pr.closed_at);
        const endedAtMs = toFiniteTimestampMs(rawEndedAt);
        if (endedAtMs != null && nowMs - endedAtMs >= prEndedMinMs) {
          const hours = Math.floor((nowMs - endedAtMs) / HOUR_MS);
          toDelete.push({
            device,
            deviceName,
            deviceId,
            id,
            name,
            status,
            category: 'pr-ended',
            pr: `${prRef.slug}#${prRef.number}`,
            prState,
            endedAt: new Date(endedAtMs).toISOString(),
            reason: `PR ${prRef.slug}#${prRef.number} 已${prState === 'MERGED' ? '合并' : '关闭'}满 ${hours} 小时`,
          });
          continue;
        }
        if (endedAtMs == null) {
          unknownPrs.push({ device, deviceId, id, name, pr: `${prRef.slug}#${prRef.number}`, reason: 'PR 缺少结束时间' });
          kept.push({ device, deviceId, id, name, reason: 'PR 缺少结束时间，保守保留' });
          continue;
        }
        kept.push({ device, deviceId, id, name, reason: `PR ${prRef.slug}#${prRef.number} 结束未满 72 小时` });
        continue;
      }
      if (prState === 'OPEN') {
        kept.push({ device, deviceId, id, name, reason: `PR ${prRef.slug}#${prRef.number} 仍开着` });
      } else {
        unknownPrs.push({ device, deviceId, id, name, pr: `${prRef.slug}#${prRef.number}`, reason: 'PR 状态未知' });
        kept.push({ device, deviceId, id, name, reason: `PR ${prRef.slug}#${prRef.number} 状态未知，保守保留` });
      }
      continue;
    }

    if (isOneOff && status === 'expired') {
      const lastFiredMs = toFiniteTimestampMs(row.last_fired_at ?? row.lastFiredAt);
      if (lastFiredMs != null && nowMs - lastFiredMs >= expiredMinMs) {
        const hours = Math.floor((nowMs - lastFiredMs) / HOUR_MS);
        toDelete.push({
          device,
          deviceName,
          deviceId,
          id,
          name,
          status,
          category: 'expired-one-off',
          lastFiredAt: new Date(lastFiredMs).toISOString(),
          reason: `一次性定时已过期且最后触发满 ${hours} 小时`,
        });
        continue;
      }
      kept.push({ device, deviceId, id, name, reason: '一次性过期定时未满 72 小时或无触发时间' });
      continue;
    }

    if (status === 'paused') {
      const pausedAtMs = toFiniteTimestampMs(row.paused_at ?? row.pausedAt)
        ?? toFiniteTimestampMs(row.updated_at ?? row.updatedAt);
      if (pausedAtMs != null && nowMs - pausedAtMs >= pausedMinMs) {
        paused.push({
          device,
          deviceName,
          deviceId,
          id,
          name,
          pausedDays: Math.floor((nowMs - pausedAtMs) / DAY_MS),
          pausedAt: new Date(pausedAtMs).toISOString(),
        });
      } else {
        kept.push({ device, deviceId, id, name, reason: '暂停未满 14 天或缺少更新时间' });
      }
      continue;
    }

    kept.push({ device, deviceId, id, name, reason: '保留' });
  }

  return { toDelete, paused, kept, unknownPrs };
}

/** 按单台设备严格分组并切分待删批次（每批 ≤ maxBatchSize，单批 100% 单设备，按 deviceId::id 去重）。 */
export function buildScheduleDeleteBatches(items = [], { maxBatchSize = DEFAULT_MAX_BATCH_SIZE } = {}) {
  const limit = Math.max(1, Math.trunc(Number(maxBatchSize) || DEFAULT_MAX_BATCH_SIZE));
  const groups = new Map();
  const seen = new Set();

  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const id = String(item.id ?? '').trim();
    const deviceId = String(item.deviceId ?? 'local').trim() || 'local';
    if (!id) continue;
    const dedupKey = `${deviceId}::${id}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    if (!groups.has(deviceId)) {
      groups.set(deviceId, {
        device: item.device || deviceId,
        deviceName: item.deviceName || item.device || deviceId,
        deviceId,
        entries: [],
      });
    }
    groups.get(deviceId).entries.push(item);
  }

  const batches = [];
  for (const group of groups.values()) {
    const isLocal = group.deviceId === 'local';
    for (let i = 0; i < group.entries.length; i += limit) {
      const chunk = group.entries.slice(i, i + limit);
      batches.push({
        batchIndex: batches.length + 1,
        device: group.device,
        deviceName: group.deviceName,
        deviceId: group.deviceId,
        isLocal,
        count: chunk.length,
        schedule_ids: chunk.map((e) => e.id),
        items: chunk.map((e) => ({
          id: e.id,
          name: e.name || '',
          category: e.category || 'unknown',
          reason: e.reason || '',
          ...(e.pr ? { pr: e.pr } : {}),
        })),
      });
    }
  }
  return batches;
}

export function loadSchedulePruneState(stateDir) {
  if (!stateDir) return { version: 1, lastRunDate: null, lastRunAt: null, remindedPaused: {} };
  const raw = readJsonOr(join(stateDir, SCHEDULE_PRUNE_STATE_FILE), null);
  const reminded = raw && typeof raw.remindedPaused === 'object' && raw.remindedPaused && !Array.isArray(raw.remindedPaused)
    ? raw.remindedPaused
    : {};
  return {
    version: 1,
    lastRunDate: typeof raw?.lastRunDate === 'string' ? raw.lastRunDate : null,
    lastRunAt: typeof raw?.lastRunAt === 'string' ? raw.lastRunAt : null,
    remindedPaused: { ...reminded },
  };
}

/**
 * 计算暂停清单的 7 天去重：
 * - 任一暂停项上次提醒距今 < cooldownMs（7 天），本轮不再提醒；
 * - 任一暂停项从未提醒或距上次提醒 ≥ 7 天，进入 newPaused 并触发提醒；
 * - write=true 时把本轮新提醒的时间戳与当天日期写回状态文件。
 */
export function applyPausedReminderDedup({
  stateDir,
  paused = [],
  nowMs = Date.now(),
  cooldownMs = PAUSED_REMIND_COOLDOWN_MS,
  write = true,
  markRanDate = null,
} = {}) {
  const prev = loadSchedulePruneState(stateDir);
  const nextReminded = {};
  for (const [key, ts] of Object.entries(prev.remindedPaused)) {
    const ms = toFiniteTimestampMs(ts);
    if (ms != null && nowMs - ms >= 0 && nowMs - ms < cooldownMs) {
      nextReminded[key] = ms;
    }
  }
  const newPaused = [];
  for (const item of paused) {
    const key = `${item.deviceId}::${item.id}`;
    const lastMs = nextReminded[key];
    if (lastMs == null || nowMs - lastMs >= cooldownMs) {
      newPaused.push(item);
      nextReminded[key] = nowMs;
    }
  }
  if (write && stateDir) {
    atomicWriteJson(join(stateDir, SCHEDULE_PRUNE_STATE_FILE), {
      version: 1,
      lastRunDate: markRanDate ?? prev.lastRunDate,
      lastRunAt: markRanDate ? new Date(nowMs).toISOString() : prev.lastRunAt,
      remindedPaused: nextReminded,
    });
  }
  return {
    newPaused,
    shouldRemindPaused: newPaused.length > 0,
  };
}

async function resolvePrMap(prRefs, remainingMs, lookupPr) {
  const map = new Map();
  if (!prRefs.size || remainingMs < 1) return map;
  const signal = AbortSignal.timeout(remainingMs);
  const entries = prRefs.entries();
  const concurrency = Math.min(prRefs.size, 6);
  await Promise.all(Array.from({ length: concurrency }, async () => {
    for (const [key, { slug, number }] of entries) {
      if (signal.aborted) break;
      try {
        map.set(key, await lookupPr(slug, number, { signal }));
      } catch {
        map.set(key, { state: 'UNKNOWN', mergedAt: null, closedAt: null });
      }
    }
  }));
  return map;
}

async function defaultReadDeviceSchedules(dev, selfId, { signal } = {}) {
  if (dev.id === selfId) {
    const local = readLocalSchedules();
    if (!local.ok) throw new Error(local.error || '本机 schedules 表读失败');
    return local.schedules;
  }
  const { runDeviceScript } = await import('./fleet-sweeper.mjs');
  const result = await runDeviceScript(dev, selfId, 'schedule-prune.mjs', ['local-list'], { signal });
  if (result.timedOut) throw new Error('定时列表读取超时');
  if (!result.ok) throw new Error((result.stderr || `退出码 ${result.status}`).trim().slice(0, 180));
  return parseDeviceSchedulesOutput(result.stdout);
}

/**
 * 执行全设备定时任务清理筛选：
 * - daily=true 时，若当天（Asia/Shanghai）已运行过，直接跳过并写出空批次文件（避免后续归档轮次重复执行/重复提醒）；
 * - 任一台设备读失败时，该台不生成待删批次，并在 deviceErrors 中记下错误，其他设备照常处理；
 * - 写出 state/schedule-prune-batches.json（dryRun=true 时不写任何文件）。
 */
export async function runSchedulePrune({
  config,
  stateDir,
  nowMs = Date.now(),
  daily = false,
  dryRun = false,
  maxBatchSize = DEFAULT_MAX_BATCH_SIZE,
  thresholds = {},
  adapters = {},
} = {}) {
  const effectiveConfig = config ?? (await import('./fleet-sweeper.mjs')).loadFleetConfig();
  const effectiveStateDir = stateDir ?? effectiveConfig.stateDir ?? null;
  const today = formatShanghaiDate(nowMs);

  if (daily && effectiveStateDir) {
    const prevState = loadSchedulePruneState(effectiveStateDir);
    if (prevState.lastRunDate === today) {
      const prevRunAtMs = toFiniteTimestampMs(prevState.lastRunAt);
      const inFlightWindow = prevRunAtMs != null
        && nowMs >= prevRunAtMs
        && nowMs - prevRunAtMs < IN_FLIGHT_BATCH_PROTECT_MS;
      const skippedPayload = {
        version: 1,
        date: today,
        generatedAt: new Date(nowMs).toISOString(),
        skippedAlreadyRanToday: true,
        totalToDelete: 0,
        batches: [],
        paused: [],
        newPaused: [],
        shouldRemindPaused: false,
        deviceErrors: [],
        unknownPrCount: 0,
        notes: [],
      };
      if (!dryRun && !inFlightWindow) {
        atomicWriteJson(join(effectiveStateDir, SCHEDULE_PRUNE_BATCHES_FILE), skippedPayload);
      }
      return { ok: true, skipped: true, shouldWake: false, ...skippedPayload };
    }
  }

  const selfId = adapters.selfId || (await import('./fleet-sweeper.mjs')).detectSelfDeviceId();
  const readDevice = adapters.readDeviceSchedules || defaultReadDeviceSchedules;
  const lookupPr = adapters.lookupPr || lookupPrDetails;
  const roundBudgetMs = effectiveConfig.deviceStepTimeoutMs ?? 240_000;
  const timeoutMs = Math.min(effectiveConfig.archiveDeviceTimeoutMs ?? 60_000, roundBudgetMs);
  const startedAt = performance.now();

  const deviceResults = await Promise.all((effectiveConfig.workstations || []).map(async (dev) => {
    const isLocal = dev.id === selfId;
    const deviceName = dev.displayName || dev.id;
    const deviceId = isLocal ? 'local' : (dev.cindyDeviceId || null);
    if (!DEVICE_ID_RE.test(String(dev.id ?? '')) || (!isLocal && !DEVICE_ID_RE.test(String(dev.cindyDeviceId ?? '')))) {
      return { dev, isLocal, deviceName, deviceId, ok: false, error: '设备 ID 未配置或格式不对', schedules: [] };
    }
    const controller = new AbortController();
    let timer;
    try {
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error(`读取定时列表超时（${timeoutMs} ms）`));
        }, timeoutMs);
      });
      const schedules = await Promise.race([
        Promise.resolve(readDevice(dev, selfId, { signal: controller.signal })),
        deadline,
      ]);
      if (!Array.isArray(schedules)) {
        throw new Error('定时列表返回格式不是数组');
      }
      return { dev, isLocal, deviceName, deviceId, ok: true, error: null, schedules };
    } catch (error) {
      const msg = String(error?.message || error || '读取失败').replace(/\s+/g, ' ').trim().slice(0, 180);
      return { dev, isLocal, deviceName, deviceId, ok: false, error: msg || '读取失败', schedules: [] };
    } finally {
      clearTimeout(timer);
    }
  }));

  const uniquePrRefs = new Map();
  for (const res of deviceResults) {
    if (!res.ok) continue;
    for (const row of res.schedules) {
      const parsed = parsePrTrigger(row?.pr_trigger ?? row?.prTrigger);
      if (parsed.hasPrTrigger && parsed.ref) {
        uniquePrRefs.set(parsed.ref.key, parsed.ref);
      }
    }
  }

  const remainingMs = Math.max(1000, Math.floor(roundBudgetMs - (performance.now() - startedAt)));
  const prMap = await resolvePrMap(uniquePrRefs, remainingMs, lookupPr);
  const prLookupSync = (slug, number) => prMap.get(`${slug.toLowerCase()}#${number}`) ?? { state: 'UNKNOWN', mergedAt: null, closedAt: null };

  const allToDelete = [];
  const allPaused = [];
  const allUnknownPrs = [];
  const deviceErrors = [];
  const notes = [];
  let devicesSucceeded = 0;

  for (const res of deviceResults) {
    if (!res.ok) {
      deviceErrors.push({
        device: res.dev.id,
        deviceName: res.deviceName,
        deviceId: res.deviceId,
        error: res.error,
      });
      notes.push(`${res.dev.id} schedules 表读失败（该台跳过不删）：${res.error}`);
      continue;
    }
    devicesSucceeded += 1;
    const classified = classifyDeviceSchedules({
      device: res.dev.id,
      deviceName: res.deviceName,
      deviceId: res.deviceId,
      schedules: res.schedules,
      prLookup: prLookupSync,
      nowMs,
      thresholds,
    });
    allToDelete.push(...classified.toDelete);
    allPaused.push(...classified.paused);
    allUnknownPrs.push(...classified.unknownPrs);
  }

  if (allUnknownPrs.length > 0) {
    notes.push(`有 ${allUnknownPrs.length} 条 PR 跟进定时的 PR 状态未知或无法解析，已保守保留`);
  }

  allPaused.sort((a, b) => `${a.deviceId}::${a.id}`.localeCompare(`${b.deviceId}::${b.id}`));
  const batches = buildScheduleDeleteBatches(allToDelete, { maxBatchSize });
  const markRanDate = devicesSucceeded > 0 ? today : null;
  const { newPaused, shouldRemindPaused } = applyPausedReminderDedup({
    stateDir: effectiveStateDir,
    paused: allPaused,
    nowMs,
    write: !dryRun,
    markRanDate,
  });

  const payload = {
    version: 1,
    date: today,
    generatedAt: new Date(nowMs).toISOString(),
    skippedAlreadyRanToday: false,
    totalToDelete: batches.reduce((sum, b) => sum + b.count, 0),
    batches,
    paused: allPaused,
    newPaused,
    shouldRemindPaused,
    deviceErrors,
    unknownPrCount: allUnknownPrs.length,
    notes,
  };

  if (!dryRun && effectiveStateDir) {
    atomicWriteJson(join(effectiveStateDir, SCHEDULE_PRUNE_BATCHES_FILE), payload);
  }

  const shouldWake = payload.batches.length > 0 || payload.shouldRemindPaused;
  return { ok: true, skipped: false, shouldWake, ...payload };
}

function parseCliArgs(argv) {
  const get = (flag) => {
    const idx = argv.indexOf(flag);
    return idx >= 0 && argv[idx + 1] ? argv[idx + 1] : null;
  };
  return {
    cmd: argv[0] === 'local-list' ? 'local-list' : 'run',
    daily: argv.includes('--daily'),
    dryRun: argv.includes('--dry-run'),
    exitSkip: argv.includes('--exit-skip'),
    dbPath: get('--db') ?? undefined,
    configPath: get('--config') ?? DEFAULT_CONFIG_PATH,
    stateDir: get('--state-dir') ?? undefined,
  };
}

async function main() {
  process.env.PATH = toSweeperPath({ path: process.env.PATH });
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.cmd === 'local-list') {
    const res = readLocalSchedules({ dbPath: opts.dbPath });
    process.stdout.write(`${JSON.stringify({ version: 1, ...res })}\n`);
    process.exitCode = res.ok ? 0 : 1;
    return;
  }
  const { loadFleetConfig } = await import('./fleet-sweeper.mjs');
  const config = loadFleetConfig(opts.configPath);
  const res = await runSchedulePrune({
    config,
    stateDir: opts.stateDir ?? config.stateDir,
    daily: opts.daily,
    dryRun: opts.dryRun,
  });
  process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  if (opts.exitSkip) {
    process.exitCode = res.shouldWake ? 0 : 2;
  } else {
    process.exitCode = res.ok ? 0 : 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(`schedule-prune 失败：${error?.message || error}\n`);
    process.exitCode = 1;
  });
}
