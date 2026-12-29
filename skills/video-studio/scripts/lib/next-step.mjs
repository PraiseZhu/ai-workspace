import { appendFileSync, lstatSync, mkdirSync, readFileSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import { EXIT_CODES, VsError, checkedDirectory, checkedFile } from './paths.mjs';

export const NEXT_STEPS_FILENAME = 'next.jsonl';
export const NEXT_STEP_STATUSES = Object.freeze(['open', 'done']);

const LOCK_DIRNAME = '.next.jsonl.lock';
const LOCK_RETRIES = 25;
const LOCK_WAIT_MS = 20;
const CONTROL_CHAR_RE = /[\0\r\n]/;

function invalid(message, code = 'INVALID_NEXT_STEP') {
  return new VsError(EXIT_CODES.CHECK_FAILED, code, message);
}

function requireText(value, label, { disallowParent = false } = {}) {
  if (typeof value !== 'string' || !value.trim()) {
    throw invalid(`${label}不能为空`);
  }
  const trimmed = value.trim();
  if (CONTROL_CHAR_RE.test(trimmed)) {
    throw invalid(`${label}不能包含换行或控制字符`);
  }
  if (disallowParent && trimmed.split(/[\\/]/).includes('..')) {
    throw invalid(`${label}不能包含路径穿越（..）`);
  }
  return trimmed;
}

function normalizeIso(value, label) {
  if (typeof value !== 'string' || !value.trim()) {
    throw invalid(`${label}不能为空`);
  }
  const ms = Date.parse(value.trim());
  if (!Number.isFinite(ms)) {
    throw invalid(`${label}不是合法 ISO 时间：${value}`);
  }
  return new Date(ms).toISOString();
}

export function normalizeReceipts(input) {
  if (input === undefined || input === null || input === '') return [];
  const rawList = Array.isArray(input) ? input : [input];
  const out = [];
  const seen = new Set();
  for (const item of rawList) {
    if (typeof item !== 'string') {
      throw invalid('receipts 必须为字符串列表');
    }
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (CONTROL_CHAR_RE.test(trimmed)) {
      throw invalid('receipts 不能包含换行或控制字符');
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function mergeReceipts(existing, incoming) {
  return normalizeReceipts([...(existing || []), ...(incoming || [])]);
}

function sameStringList(a, b) {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

export function nextStepKey(version, step) {
  return JSON.stringify([version, step]);
}

export function normalizeNextStepRow(row, lineNumber = null) {
  const prefix = lineNumber != null ? `next.jsonl 第 ${lineNumber} 行` : 'next_steps 记录';
  if (!row || typeof row !== 'object' || Array.isArray(row)) {
    throw invalid(`${prefix}必须是 JSON 对象`);
  }
  const version = requireText(row.version, `${prefix}的 version`, { disallowParent: true });
  const step = requireText(row.step, `${prefix}的 step`);
  const owner = requireText(row.owner, `${prefix}的 owner`);
  const dueAt = normalizeIso(row.due_at, `${prefix}的 due_at`);
  if (!Array.isArray(row.receipts)) {
    throw invalid(`${prefix}的 receipts 必须是数组`);
  }
  const receipts = normalizeReceipts(row.receipts);
  if (!NEXT_STEP_STATUSES.includes(row.status)) {
    throw invalid(`${prefix}的 status 只能是 open 或 done`);
  }
  const normalized = {
    version,
    step,
    owner,
    due_at: dueAt,
    receipts,
    status: row.status,
  };
  if (row.recorded_at !== undefined && row.recorded_at !== null) {
    normalized.recorded_at = normalizeIso(row.recorded_at, `${prefix}的 recorded_at`);
  }
  return normalized;
}

function compareItems(a, b) {
  if (a.version !== b.version) return a.version < b.version ? -1 : 1;
  if (a.step !== b.step) return a.step < b.step ? -1 : 1;
  return 0;
}

export function foldNextSteps(rows, { strict = true } = {}) {
  const byKey = new Map();
  if (!Array.isArray(rows)) return byKey;
  rows.forEach((raw, idx) => {
    if (!strict && (!raw || typeof raw !== 'object' || Array.isArray(raw))) return;
    let item;
    if (strict) {
      item = normalizeNextStepRow(raw, idx + 1);
    } else {
      const version = typeof raw.version === 'string' ? raw.version.trim() : '';
      const step = typeof raw.step === 'string' ? raw.step.trim() : '';
      if (!version || !step) return;
      const status = NEXT_STEP_STATUSES.includes(raw.status) ? raw.status : 'open';
      const receipts = Array.isArray(raw.receipts)
        ? raw.receipts.filter((r) => typeof r === 'string' && r.trim()).map((r) => r.trim())
        : [];
      item = {
        version,
        step,
        owner: typeof raw.owner === 'string' ? raw.owner.trim() : '',
        due_at: typeof raw.due_at === 'string' ? raw.due_at.trim() : null,
        receipts: [...new Set(receipts)],
        status,
        ...(typeof raw.recorded_at === 'string' && raw.recorded_at.trim()
          ? { recorded_at: raw.recorded_at.trim() }
          : {}),
      };
    }
    byKey.set(nextStepKey(item.version, item.step), item);
  });
  return byKey;
}

export function parseNextStepText(text, { requireTrailingNewline = false } = {}) {
  if (requireTrailingNewline && text.length > 0 && !text.endsWith('\n')) {
    throw invalid('next.jsonl 末行不完整，拒绝追加');
  }
  const rows = [];
  text.split(/\r?\n/).forEach((line, idx) => {
    if (!line.trim()) return;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      throw invalid(`next.jsonl 第 ${idx + 1} 行不是合法 JSON：${error.message}`, 'INVALID_JSON');
    }
    rows.push(normalizeNextStepRow(parsed, idx + 1));
  });
  return rows;
}

export function readNextStepRows(filmDir, { requireTrailingNewline = false } = {}) {
  const dir = checkedDirectory(filmDir);
  const filePath = checkedFile(dir, NEXT_STEPS_FILENAME, { optional: true });
  if (!lstatSync(filePath, { throwIfNoEntry: false })) {
    return [];
  }
  return parseNextStepText(readFileSync(filePath, 'utf8'), { requireTrailingNewline });
}

function sleepSync(ms) {
  const arr = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(arr, 0, 0, ms);
}

function withWriteLock(dir, fn) {
  const lockPath = join(dir, LOCK_DIRNAME);
  let acquired = false;
  for (let attempt = 0; attempt < LOCK_RETRIES; attempt += 1) {
    try {
      mkdirSync(lockPath, { mode: 0o700 });
      acquired = true;
      break;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      sleepSync(LOCK_WAIT_MS);
    }
  }
  if (!acquired) {
    throw new VsError(EXIT_CODES.ERROR, 'NEXT_LOCK_BUSY', 'next.jsonl 正在被其他写入占用，请稍后重试');
  }
  try {
    return fn();
  } finally {
    rmdirSync(lockPath);
  }
}

export function listNextSteps(filmDir, { all = false } = {}) {
  const rows = readNextStepRows(filmDir);
  const folded = foldNextSteps(rows, { strict: true });
  const items = [...folded.values()].filter((item) => (all ? true : item.status === 'open'));
  items.sort(compareItems);
  return items;
}

export function setNextStep(filmDir, input = {}) {
  const dir = checkedDirectory(filmDir);
  const version = requireText(input.version, 'version', { disallowParent: true });
  const step = requireText(input.step, 'step');
  const owner = requireText(input.owner, 'owner');
  const dueAt = normalizeIso(input.due_at ?? input.dueAt, 'due_at');
  const incomingReceipts = normalizeReceipts(input.receipts);
  const recordedAt = input.at !== undefined && input.at !== null && input.at !== ''
    ? normalizeIso(input.at, 'at')
    : new Date().toISOString();

  return withWriteLock(dir, () => {
    const filePath = checkedFile(dir, NEXT_STEPS_FILENAME, { optional: true });
    const rows = readNextStepRows(dir, { requireTrailingNewline: true });
    const folded = foldNextSteps(rows, { strict: true });
    const key = nextStepKey(version, step);
    const existing = folded.get(key);

    if (existing) {
      if (existing.status === 'done') {
        throw new VsError(
          EXIT_CODES.RULE_REJECTED,
          'NEXT_STEP_ALREADY_DONE',
          `版本 ${version} 的下一步「${step}」已标记完成，不再重复开启`,
        );
      }
      const mergedReceipts = mergeReceipts(existing.receipts, incomingReceipts);
      if (
        existing.owner === owner &&
        existing.due_at === dueAt &&
        sameStringList(existing.receipts, mergedReceipts)
      ) {
        return { ok: true, idempotent: true, appended: false, item: existing };
      }
      const row = {
        version,
        step,
        owner,
        due_at: dueAt,
        receipts: mergedReceipts,
        status: 'open',
        recorded_at: recordedAt,
      };
      appendFileSync(filePath, `${JSON.stringify(row)}\n`, { mode: 0o600 });
      return { ok: true, idempotent: false, appended: true, item: row };
    }

    const row = {
      version,
      step,
      owner,
      due_at: dueAt,
      receipts: incomingReceipts,
      status: 'open',
      recorded_at: recordedAt,
    };
    appendFileSync(filePath, `${JSON.stringify(row)}\n`, { mode: 0o600 });
    return { ok: true, idempotent: false, appended: true, item: row };
  });
}

export function doneNextStep(filmDir, input = {}) {
  const dir = checkedDirectory(filmDir);
  const version = requireText(input.version, 'version', { disallowParent: true });
  const step = requireText(input.step, 'step');
  const incomingReceipts = normalizeReceipts(input.receipts);
  const recordedAt = input.at !== undefined && input.at !== null && input.at !== ''
    ? normalizeIso(input.at, 'at')
    : new Date().toISOString();

  return withWriteLock(dir, () => {
    const filePath = checkedFile(dir, NEXT_STEPS_FILENAME, { optional: true });
    const rows = readNextStepRows(dir, { requireTrailingNewline: true });
    const folded = foldNextSteps(rows, { strict: true });
    const key = nextStepKey(version, step);
    const existing = folded.get(key);

    if (!existing) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'NEXT_STEP_NOT_FOUND',
        `找不到版本 ${version} 的下一步「${step}」`,
      );
    }
    if (existing.status === 'done') {
      return { ok: true, idempotent: true, appended: false, item: existing };
    }

    const row = {
      version,
      step,
      owner: existing.owner,
      due_at: existing.due_at,
      receipts: mergeReceipts(existing.receipts, incomingReceipts),
      status: 'done',
      recorded_at: recordedAt,
    };
    appendFileSync(filePath, `${JSON.stringify(row)}\n`, { mode: 0o600 });
    return { ok: true, idempotent: false, appended: true, item: row };
  });
}
