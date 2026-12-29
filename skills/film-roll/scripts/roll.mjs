import { checkIntents } from '../../video-studio/scripts/lib/intent.mjs';
import {
  LEGACY_MIGRATION_MARKER,
  readLegacyMigration,
  readPauses,
  readShots,
  sha256Buffer,
  sha256File,
  sha256Json,
} from '../../video-studio/scripts/lib/film.mjs';
import { checkedDirectory, checkedFile } from '../../video-studio/scripts/lib/assets.mjs';
import { VsError, loadLocalValues, parseCliArgs } from '../../video-studio/scripts/lib/paths.mjs';

function requireRoll(ok, message, ruleCode = 'INVALID_ROLL') {
  if (!ok) throw new VsError(2, ruleCode, message);
}
import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { join, basename, dirname, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { run } from '../../film-board/scripts/lib/flow.mjs';
import { hash } from '../../film-cast/scripts/lib/trace.mjs';
import { isMain } from '../../approve-exec/scripts/lib/common.mjs';

const read = path => JSON.parse(readFileSync(path, 'utf8'));
const BOARD_ITEMS = [
  ['script', '故事脚本'],
  ['dialogue', '台词'],
  ['frames', '关键分镜'],
  ['segments', '分段表'],
];
const PREFLIGHT_STATES = ['confirmed', 'convert', 'need_user', 'missing'];
const STANDALONE_ROLL_RE = /^开拍[！!。]?$/;
const COMBINED_ROLL_RE = /^确认[ \t\u00A0\u3000]*开拍[！!。]?$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const CONTROL_CHAR_RE = /[\0\r\n]/;
const ALLOWED_COMMAND_KINDS = new Set(['direct', 'button']);
const RETRACTION_TYPES = new Set(['retract', 'revoke', 'delete', 'cancel']);
const ACTIVE_STATUSES = new Set(['active', 'sent']);
const FORBIDDEN_SOURCE_ENVELOPE_KEYS = ['repo', 'board', 'character', 'props', 'scene', 'spec', 'command'];
const ROLL_LEDGER_FILENAME = 'roll-ledger.jsonl';
const ROLL_LOCK_DIRNAME = '.roll-ledger.lock';
const ROLL_LOCK_OWNER_FILE = 'owner.json';
const ROLL_LOCK_EMPTY_GRACE_MS = 2000;
const ROLL_LOCK_RETRIES = 100;
const ROLL_LOCK_WAIT_MS = 50;
const LOCK_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

export function classifyTrigger(text) {
  if (typeof text !== 'string') return null;
  const normalized = text.trim();
  if (STANDALONE_ROLL_RE.test(normalized)) return 'standalone';
  if (COMBINED_ROLL_RE.test(normalized)) return 'combined';
  return null;
}

export const triggered = text => classifyTrigger(text) !== null;

export function boardContentDigest(boardDir) {
  return sha256Json(read(checkedFile(boardDir, 'approved.json')));
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function requireNonEmptyLine(value, message, ruleCode = 'INVALID_ROLL_COMMAND') {
  requireRoll(typeof value === 'string' && value.trim().length > 0 && !CONTROL_CHAR_RE.test(value), message, ruleCode);
  return value.trim();
}

function isValidTimestamp(value) {
  return (typeof value === 'string' && value.trim().length > 0 && Number.isFinite(Date.parse(value))) ||
    (Number.isSafeInteger(value) && value > 0);
}

function sameFileIdentity(pathA, pathB) {
  const a = lstatSync(pathA, { bigint: true });
  const b = lstatSync(pathB, { bigint: true });
  return a.dev === b.dev && a.ino === b.ino;
}

function resolveTrustedOrigin(options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const env = isPlainObject(opts.env) ? opts.env : process.env;
  let local = null;
  const getLocal = () => {
    if (local === null) {
      try {
        local = loadLocalValues({ env, configPath: opts.configPath, required: false });
      } catch {
        local = {};
      }
    }
    return local;
  };
  const pickString = (...candidates) => {
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate.trim();
    }
    return null;
  };
  const trustedOwner = pickString(opts.owner, env.FILM_ROLL_OWNER, getLocal()?.video?.owner);
  const trustedSource = pickString(opts.source, env.FILM_ROLL_SOURCE, getLocal()?.paths?.roll_private_source);
  const inputFile = pickString(opts.inputFile);
  return { trustedOwner, trustedSource, inputFile };
}

function readPrivateSource(sourcePath, { inputFile = null } = {}) {
  const cleanPath = requireNonEmptyLine(sourcePath, '缺少有效的私有原件来源路径', 'INVALID_ROLL_SOURCE');
  const absPath = resolve(cleanPath);
  const safePath = checkedFile(dirname(absPath), basename(absPath));
  if (inputFile) {
    const absInput = resolve(inputFile);
    if (lstatSync(absInput, { throwIfNoEntry: false })) {
      requireRoll(!sameFileIdentity(safePath, absInput),
        '私有原件来源不能指向输入 JSON 文件本身，禁止自填证明', 'UNTRUSTED_ROLL_SOURCE');
    }
  }
  const raw = readFileSync(safePath, 'utf8');
  const trimmed = raw.trim();
  requireRoll(trimmed.length > 0, '私有原件来源为空', 'INVALID_ROLL_SOURCE');
  let records;
  let extraRetractions = [];
  if (trimmed.startsWith('[')) {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      requireRoll(false, '私有原件来源 JSON 解析失败', 'INVALID_ROLL_SOURCE');
    }
    requireRoll(Array.isArray(parsed), '私有原件来源格式无效', 'INVALID_ROLL_SOURCE');
    records = parsed;
  } else {
    let parsed = null;
    let parsedWholeJson = false;
    if (trimmed.startsWith('{')) {
      try {
        parsed = JSON.parse(raw);
        parsedWholeJson = true;
      } catch {
        parsedWholeJson = false;
      }
    }
    if (parsedWholeJson && isPlainObject(parsed) && Array.isArray(parsed.messages)) {
      for (const forbidden of FORBIDDEN_SOURCE_ENVELOPE_KEYS) {
        requireRoll(!Object.prototype.hasOwnProperty.call(parsed, forbidden),
          `私有原件来源不得包含开拍输入字段（${forbidden}），禁止自填证明`, 'UNTRUSTED_ROLL_SOURCE');
      }
      records = parsed.messages;
      if (parsed.retractions !== undefined) {
        requireRoll(Array.isArray(parsed.retractions), '私有原件撤回列表格式无效', 'INVALID_ROLL_SOURCE');
        extraRetractions = parsed.retractions;
      }
    } else if (parsedWholeJson && isPlainObject(parsed) &&
      FORBIDDEN_SOURCE_ENVELOPE_KEYS.some(key => Object.prototype.hasOwnProperty.call(parsed, key))) {
      const forbidden = FORBIDDEN_SOURCE_ENVELOPE_KEYS.find(key => Object.prototype.hasOwnProperty.call(parsed, key));
      requireRoll(false, `私有原件来源不得包含开拍输入字段（${forbidden}），禁止自填证明`, 'UNTRUSTED_ROLL_SOURCE');
    } else {
      requireRoll(raw.endsWith('\n'), '私有原件来源末行不完整', 'INVALID_ROLL_SOURCE');
      records = [];
      for (const line of raw.split('\n').slice(0, -1)) {
        if (!line.trim()) continue;
        let row;
        try {
          row = JSON.parse(line);
        } catch {
          requireRoll(false, '私有原件来源 JSONL 解析失败', 'INVALID_ROLL_SOURCE');
        }
        requireRoll(isPlainObject(row), '私有原件记录必须是 JSON 对象', 'INVALID_ROLL_SOURCE');
        for (const forbidden of FORBIDDEN_SOURCE_ENVELOPE_KEYS) {
          requireRoll(!Object.prototype.hasOwnProperty.call(row, forbidden),
            `私有原件来源不得包含开拍输入字段（${forbidden}），禁止自填证明`, 'UNTRUSTED_ROLL_SOURCE');
        }
        records.push(row);
      }
    }
  }

  const byId = new Map();
  const conflicts = new Set();
  const retractedIds = new Set();

  for (const item of extraRetractions) {
    if (typeof item === 'string' && item.trim()) {
      retractedIds.add(item.trim());
    } else if (isPlainObject(item)) {
      const targetId = item.target_message_id ?? item.message_id;
      if (typeof targetId === 'string' && targetId.trim()) retractedIds.add(targetId.trim());
    } else {
      requireRoll(false, '私有原件撤回记录格式无效', 'INVALID_ROLL_SOURCE');
    }
  }

  for (const rec of records) {
    requireRoll(isPlainObject(rec), '私有原件记录必须是 JSON 对象', 'INVALID_ROLL_SOURCE');
    const eventType = typeof rec.type === 'string' ? rec.type.trim().toLowerCase() : '';
    const eventAction = typeof rec.action === 'string' ? rec.action.trim().toLowerCase() : '';
    if (RETRACTION_TYPES.has(eventType) || RETRACTION_TYPES.has(eventAction)) {
      const targetId = rec.target_message_id ?? rec.message_id;
      if (typeof targetId === 'string' && targetId.trim()) retractedIds.add(targetId.trim());
      continue;
    }
    if (typeof rec.message_id === 'string' && rec.message_id.trim()) {
      const id = rec.message_id.trim();
      if (byId.has(id) && sha256Json(byId.get(id)) !== sha256Json(rec)) {
        conflicts.add(id);
      } else {
        byId.set(id, rec);
      }
    }
  }
  return { absPath: safePath, byId, conflicts, retractedIds };
}

function validateTargetBinding(target, label) {
  requireRoll(isPlainObject(target), `${label}缺少目标版本绑定`, 'INVALID_ROLL_COMMAND');
  const code = requireNonEmptyLine(target.code, `${label}缺少片子代号`, 'INVALID_ROLL_COMMAND');
  requireRoll(/^[\w-]+$/.test(code), `${label}片子代号无效`, 'INVALID_ROLL_COMMAND');
  const revision = requireNonEmptyLine(target.revision, `${label}缺少目标版本`, 'INVALID_ROLL_COMMAND');
  requireRoll(!revision.includes('..') && !/[\\/]/.test(revision), `${label}目标版本无效`, 'INVALID_ROLL_COMMAND');
  requireRoll(typeof target.content_sha256 === 'string' && SHA256_RE.test(target.content_sha256),
    `${label}缺少有效的目标内容摘要`, 'INVALID_ROLL_COMMAND');
  let adopted_revision = null;
  if (target.adopted_revision !== undefined && target.adopted_revision !== null) {
    requireRoll(isPlainObject(target.adopted_revision), `${label}已采纳修订格式无效`, 'INVALID_ROLL_COMMAND');
    const file = requireNonEmptyLine(target.adopted_revision.file, `${label}已采纳修订缺少文件路径`, 'INVALID_ROLL_COMMAND');
    requireRoll(typeof target.adopted_revision.sha256 === 'string' && SHA256_RE.test(target.adopted_revision.sha256),
      `${label}已采纳修订缺少有效摘要`, 'INVALID_ROLL_COMMAND');
    adopted_revision = { file, sha256: target.adopted_revision.sha256 };
  }
  return { code, revision, content_sha256: target.content_sha256, ...(adopted_revision ? { adopted_revision } : {}) };
}

function verifyRollCommand(input, triggerKind, options = {}) {
  if (triggerKind === 'standalone' && input.command === undefined) {
    return null;
  }
  requireRoll(isPlainObject(input.command), '新增组合开拍指令必须提供可核验的本人私有原件与目标版本绑定', 'INVALID_ROLL_COMMAND');
  const { command } = input;
  const messageId = requireNonEmptyLine(command.message_id, '缺少原消息号', 'INVALID_ROLL_COMMAND');
  const { trustedOwner, trustedSource, inputFile } = resolveTrustedOrigin(options);
  requireRoll(
    Boolean(trustedOwner) && Boolean(trustedSource),
    '缺少独立可信的本人标识与私有原件来源（须通过 --owner/--source、环境变量或本机配置提供），禁止仅凭输入 JSON 自填证明',
    'UNTRUSTED_ROLL_SOURCE',
  );
  const owner = requireNonEmptyLine(trustedOwner, '缺少有效的本人标识', 'UNTRUSTED_ROLL_SOURCE');
  if (command.owner !== undefined) {
    const claimedOwner = requireNonEmptyLine(command.owner, '输入中的本人标识无效', 'INVALID_ROLL_COMMAND');
    requireRoll(claimedOwner === owner, '输入中的本人标识与独立可信配置不符', 'UNTRUSTED_ROLL_SOURCE');
  }
  const source = readPrivateSource(trustedSource, { inputFile });
  if (command.source !== undefined) {
    const claimedPath = requireNonEmptyLine(command.source, '输入中的原件路径无效', 'INVALID_ROLL_SOURCE');
    const claimedAbs = resolve(claimedPath);
    const claimedSafe = checkedFile(dirname(claimedAbs), basename(claimedAbs));
    requireRoll(sameFileIdentity(claimedSafe, source.absPath),
      '输入中的原件路径与独立可信来源不一致', 'UNTRUSTED_ROLL_SOURCE');
  }
  requireRoll(!source.conflicts.has(messageId), '私有原件中存在冲突的重复消息号，拒绝复用', 'INVALID_ROLL_COMMAND');
  requireRoll(!source.retractedIds.has(messageId), '原开拍指令已撤回，撤回优先，拒绝执行', 'ROLL_RETRACTED');
  const original = source.byId.get(messageId);
  requireRoll(Boolean(original), '私有原件中找不到对应消息号，来源不明不可执行', 'INVALID_ROLL_COMMAND');
  requireRoll(
    original.retracted !== true && original.revoked !== true && original.deleted !== true &&
      (original.status === undefined || ACTIVE_STATUSES.has(original.status)),
    '原开拍指令已撤回或失效，撤回优先，拒绝执行',
    'ROLL_RETRACTED',
  );
  requireRoll(
    original.quoted !== true && original.is_quote !== true &&
      original.forwarded !== true && original.is_forward !== true &&
      original.system !== true && original.automated !== true &&
      original.scheduled !== true && original.wake !== true,
    '引文、转述、系统提醒或定时唤醒均无开拍效果',
    'INVALID_ROLL_COMMAND',
  );
  requireRoll(original.role === 'user', '非用户本人消息不可触发开拍', 'INVALID_ROLL_COMMAND');
  requireRoll(original.private === true, '仅本人私有对话原件可触发开拍', 'INVALID_ROLL_COMMAND');
  requireRoll(typeof original.sender === 'string' && original.sender.trim() === owner,
    '发送人与本人标识不符，非本人消息不可触发开拍', 'INVALID_ROLL_COMMAND');
  requireRoll(ALLOWED_COMMAND_KINDS.has(original.kind), '来源类型无效，仅本人直接消息或原口令按钮可触发开拍', 'INVALID_ROLL_COMMAND');
  requireRoll(isValidTimestamp(original.at), '私有原件缺少有效时间戳', 'INVALID_ROLL_COMMAND');
  requireRoll(typeof original.text === 'string' && original.text === input.text,
    '输入与本人原件全文不符，禁止改写原话或截取关键词', 'INVALID_ROLL_COMMAND');
  if (command.text !== undefined) {
    requireRoll(command.text === original.text, '指令原文与私有原件不符', 'INVALID_ROLL_COMMAND');
  }
  const origKind = classifyTrigger(original.text);
  requireRoll(origKind === triggerKind, '私有原件全文不是有效的整句肯定开拍指令', 'INVALID_ROLL_COMMAND');
  if (original.kind === 'button') {
    requireRoll(original.text === '开拍', '按钮输入仅允许原口令「开拍」', 'INVALID_ROLL_COMMAND');
  }

  const origTarget = validateTargetBinding(original.target, '私有原件');
  if (command.target !== undefined) {
    const claimedTarget = validateTargetBinding(command.target, '输入目标');
    requireRoll(
      claimedTarget.code === origTarget.code &&
        claimedTarget.revision === origTarget.revision &&
        claimedTarget.content_sha256 === origTarget.content_sha256 &&
        sha256Json(claimedTarget.adopted_revision ?? null) === sha256Json(origTarget.adopted_revision ?? null),
      '输入目标绑定与私有原件记录不符，不可跨版或换内容复用',
      'INVALID_ROLL_COMMAND',
    );
  }
  if (typeof input.code === 'string' && input.code.trim()) {
    requireRoll(origTarget.code === input.code, '原开拍指令确认的片子代号与当前片子不符，不可跨片复用', 'INVALID_ROLL_COMMAND');
  }
  if (typeof input.board === 'string' && input.board.trim()) {
    requireRoll(origTarget.revision === basename(resolve(input.board)),
      '原开拍指令确认的目标版本与当前版本不符，不可跨版复用', 'INVALID_ROLL_COMMAND');
    const { stat: approvedStat } = safeLstat(join(input.board, 'approved.json'));
    if (approvedStat) {
      let actualDigest;
      let parseFailed = false;
      try {
        actualDigest = boardContentDigest(input.board);
      } catch (err) {
        if (err instanceof VsError) throw err;
        parseFailed = true;
      }
      if (!parseFailed) {
        requireRoll(actualDigest === origTarget.content_sha256,
          '同版已确认内容已变更，原开拍指令不可复用', 'INVALID_ROLL_COMMAND');
      }
    }
  }
  if (origTarget.adopted_revision) {
    const filmDir = input.film ?? (typeof input.board === 'string' && input.board.trim() ? dirname(resolve(input.board)) : null);
    requireRoll(typeof filmDir === 'string' && filmDir.trim().length > 0, '缺少片子目录，无法核对已采纳修订', 'INVALID_ROLL_COMMAND');
    let revSha;
    try {
      revSha = sha256File(checkedFile(filmDir, origTarget.adopted_revision.file));
    } catch {
      requireRoll(false, '原件绑定的已采纳修订缺失或不可读，不可追认其他改动', 'INVALID_ROLL_COMMAND');
    }
    requireRoll(revSha === origTarget.adopted_revision.sha256,
      '原件绑定的已采纳修订已变更，不可追认其他改动', 'INVALID_ROLL_COMMAND');
  }

  return {
    triggerKind,
    message_id: messageId,
    owner,
    source: source.absPath,
    text_sha256: sha256Buffer(original.text),
    target: origTarget,
  };
}

function sleepSync(ms) {
  Atomics.wait(LOCK_SLEEP_BUF, 0, 0, ms);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH';
  }
}

function readLockOwner(lockPath) {
  const ownerPath = join(lockPath, ROLL_LOCK_OWNER_FILE);
  try {
    const parsed = JSON.parse(readFileSync(ownerPath, 'utf8'));
    if (isPlainObject(parsed) && Number.isInteger(parsed.pid) && typeof parsed.token === 'string' && typeof parsed.host === 'string') {
      return { state: 'valid', owner: parsed };
    }
    return { state: 'invalid', owner: null };
  } catch (err) {
    if (err?.code === 'ENOENT') return { state: 'absent', owner: null };
    return { state: 'invalid', owner: null };
  }
}

function isOnlyLockOwnerFile(dirPath) {
  const entries = readdirSync(dirPath);
  if (entries.length !== 1 || entries[0] !== ROLL_LOCK_OWNER_FILE) return false;
  const st = lstatSync(join(dirPath, ROLL_LOCK_OWNER_FILE), { throwIfNoEntry: false });
  return Boolean(st) && !st.isSymbolicLink() && st.isFile();
}

function tryReclaimStaleLock(dir, lockPath) {
  const lockStat = lstatSync(lockPath, { throwIfNoEntry: false });
  if (!lockStat || lockStat.isSymbolicLink() || !lockStat.isDirectory()) return false;
  let entries;
  try {
    entries = readdirSync(lockPath);
  } catch {
    return false;
  }
  const info = readLockOwner(lockPath);
  const ageMs = Date.now() - lockStat.mtimeMs;
  if (info.state === 'valid') {
    if (info.owner.host !== hostname() || isPidAlive(info.owner.pid)) return false;
    if (!isOnlyLockOwnerFile(lockPath)) return false;
    const reclaimPath = join(dir, `${ROLL_LOCK_DIRNAME}.reclaim-${randomUUID()}`);
    try {
      renameSync(lockPath, reclaimPath);
    } catch {
      return false;
    }
    const movedInfo = readLockOwner(reclaimPath);
    if (
      isOnlyLockOwnerFile(reclaimPath) &&
      movedInfo.state === 'valid' &&
      movedInfo.owner.token === info.owner.token &&
      !isPidAlive(movedInfo.owner.pid)
    ) {
      unlinkSync(join(reclaimPath, ROLL_LOCK_OWNER_FILE));
      rmdirSync(reclaimPath);
      return true;
    }
    try { renameSync(reclaimPath, lockPath); } catch {}
    return false;
  }
  if (entries.length !== 0 || ageMs < ROLL_LOCK_EMPTY_GRACE_MS) return false;
  const reclaimPath = join(dir, `${ROLL_LOCK_DIRNAME}.reclaim-${randomUUID()}`);
  try {
    renameSync(lockPath, reclaimPath);
  } catch {
    return false;
  }
  try {
    if (readdirSync(reclaimPath).length === 0) {
      rmdirSync(reclaimPath);
      return true;
    }
  } catch {}
  try { renameSync(reclaimPath, lockPath); } catch {}
  return false;
}

function withRollLock(filmDir, fn) {
  const dir = checkedDirectory(filmDir);
  const lockPath = join(dir, ROLL_LOCK_DIRNAME);
  const ownerPath = join(lockPath, ROLL_LOCK_OWNER_FILE);
  const token = randomUUID();
  let acquired = false;
  for (let attempt = 0; attempt < ROLL_LOCK_RETRIES; attempt += 1) {
    try {
      mkdirSync(lockPath, { mode: 0o700 });
      try {
        writeFileSync(
          ownerPath,
          JSON.stringify({ pid: process.pid, token, host: hostname(), acquired_at: Date.now() }),
          { flag: 'wx', mode: 0o600 },
        );
      } catch (writeErr) {
        try { rmdirSync(lockPath); } catch {}
        throw writeErr;
      }
      acquired = true;
      break;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      if (tryReclaimStaleLock(dir, lockPath)) continue;
      sleepSync(ROLL_LOCK_WAIT_MS);
    }
  }
  requireRoll(acquired, '同片开单正在进行中，禁止并发重复开单', 'ROLL_LOCK_BUSY');
  try {
    return fn(dir);
  } finally {
    const current = readLockOwner(lockPath);
    if (current.state === 'valid' && current.owner.token === token) {
      try { unlinkSync(ownerPath); } catch {}
      try { rmdirSync(lockPath); } catch {}
    }
  }
}

function readRollLedger(dir) {
  const filePath = checkedFile(dir, ROLL_LEDGER_FILENAME, { optional: true });
  if (!lstatSync(filePath, { throwIfNoEntry: false })) {
    return { exists: false, filePath, rows: [] };
  }
  const raw = readFileSync(filePath, 'utf8');
  if (!raw) return { exists: true, filePath, rows: [] };
  requireRoll(raw.endsWith('\n'), '开单账本末行不完整，停止操作并请核对', 'INVALID_ROLL_LEDGER');
  const rows = [];
  for (const [idx, line] of raw.split('\n').slice(0, -1).entries()) {
    if (!line.trim()) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      requireRoll(false, `开单账本第 ${idx + 1} 行 JSON 损坏`, 'INVALID_ROLL_LEDGER');
    }
    requireRoll(
      isPlainObject(row) && typeof row.type === 'string' && typeof row.repo === 'string' &&
        typeof row.code === 'string' && typeof row.revision === 'string' &&
        typeof row.message_id === 'string' && typeof row.content_sha256 === 'string',
      `开单账本第 ${idx + 1} 行缺少必填字段`,
      'INVALID_ROLL_LEDGER',
    );
    rows.push(row);
  }
  return { exists: true, filePath, rows };
}

function appendRollLedger(filePath, row) {
  appendFileSync(filePath, `${JSON.stringify(row)}\n`, { mode: 0o600 });
}

function rollVersionKey(code, revision) {
  return `${code}\0${revision}`;
}

function foldRollLedger(rows) {
  const byVersion = new Map();
  const byMessage = new Map();
  for (const row of rows) {
    const vKey = rollVersionKey(row.code, row.revision);
    let state = byVersion.get(vKey);
    if (!state) {
      state = {
        repo: row.repo,
        code: row.code,
        revision: row.revision,
        content_sha256: row.content_sha256,
        message_id: row.message_id,
        text_sha256: row.text_sha256 ?? null,
        segments_count: row.segments_count ?? null,
        parent: null,
        children: new Map(),
        uncertain: null,
        completed: null,
      };
      byVersion.set(vKey, state);
    } else {
      requireRoll(
        state.repo === row.repo && state.message_id === row.message_id &&
          state.content_sha256 === row.content_sha256,
        '开单账本同版记录存在归属冲突，停止操作并请核对',
        'INVALID_ROLL_LEDGER',
      );
      if (row.segments_count != null && state.segments_count == null) {
        state.segments_count = row.segments_count;
      }
    }
    const existingMsg = byMessage.get(row.message_id);
    if (!existingMsg) {
      byMessage.set(row.message_id, {
        repo: row.repo,
        code: row.code,
        revision: row.revision,
        content_sha256: row.content_sha256,
      });
    } else {
      requireRoll(
        existingMsg.repo === row.repo && existingMsg.code === row.code &&
          existingMsg.revision === row.revision && existingMsg.content_sha256 === row.content_sha256,
        '开单账本中同一消息号绑定了多个目标，停止操作并请核对',
        'INVALID_ROLL_LEDGER',
      );
    }

    if (row.type === 'write_intent' || row.type === 'uncertain') {
      state.uncertain = { op: row.op, segment: row.segment ?? null };
    } else if (row.type === 'parent_created' || row.type === 'parent_adopted') {
      state.parent = { number: row.parent_number, id: row.parent_id };
      if (state.uncertain?.op === 'create_parent') state.uncertain = null;
    } else if (row.type === 'child_created' || row.type === 'child_adopted') {
      const prev = state.children.get(row.segment);
      state.children.set(row.segment, {
        number: row.child_number,
        id: row.child_id,
        linked: prev?.linked === true,
      });
      if (state.uncertain?.op === 'create_child' && state.uncertain?.segment === row.segment) {
        state.uncertain = null;
      }
    } else if (row.type === 'child_linked') {
      const prev = state.children.get(row.segment);
      state.children.set(row.segment, {
        number: row.child_number ?? prev?.number,
        id: row.child_id ?? prev?.id,
        linked: true,
      });
    } else if (row.type === 'completed') {
      state.completed = {
        parent_number: row.parent_number,
        children: Array.isArray(row.children) ? [...row.children] : [],
      };
      state.uncertain = null;
    }
  }
  return { byVersion, byMessage };
}

function rollBindingTag({ repo, code, revision, message_id, content_sha256, role, segment = null }) {
  const digest = sha256Json({ v: 1, repo, code, revision, message_id, content_sha256, role, segment });
  return `<!-- film-roll-binding:v1:${digest} -->`;
}

function matchesFilmVersionTitle(issue, name) {
  if (!issue || issue.pull_request || typeof issue.title !== 'string' || !issue.title.endsWith(name)) return false;
  const prefix = issue.title.slice(0, -name.length);
  return !prefix || /[：:\s]$/.test(prefix);
}

function findIssuesByBinding(issues, tag) {
  return issues.filter(issue => !issue.pull_request && typeof issue.body === 'string' && issue.body.includes(tag));
}

function fetchParentSubIssues(gh, route) {
  try {
    const pages = gh(route + '/sub_issues?per_page=100', undefined, 'pages');
    requireRoll(Array.isArray(pages), '远端挂载列表格式无效', 'ROLL_REMOTE_UNVERIFIED');
    return pages.flat().filter(isPlainObject);
  } catch (err) {
    if (err instanceof VsError) throw err;
    throw new VsError(2, 'ROLL_REMOTE_UNVERIFIED', '无法核实远端父子挂载关系，禁止盲目认定成功：' + (err?.message || err));
  }
}

function hasSubIssue(subIssues, child) {
  return subIssues.some(item => {
    if (child.id != null) {
      if (item.id !== child.id) return false;
      return !Number.isInteger(child.number) || item.number === undefined || item.number === child.number;
    }
    return Number.isInteger(item.number) && item.number === child.number;
  });
}
function cast(dir, kind) {
  const m = read(checkedFile(dir, 'manifest.json'));
  return m.kind === kind && m.phase === '已定稿' && typeof m.acceptance?.reply === 'string' && m.acceptance.reply.trim() &&
    m.acceptance.sha === hash(readFileSync(checkedFile(dir, m.preview.file))) &&
    Array.isArray(m.labels) && Array.isArray(m.images) && m.images.length > 0 &&
    m.images.length === m.labels.length && m.images.every(Boolean) && m.images.every(i => i.sha === hash(readFileSync(checkedFile(dir, i.file))));
}

function isValidBoardEntry(board, key) {
  return board?.[key]?.approval?.approved === true && (
    key === 'script'
      ? Boolean(board[key].data?.shots?.length)
      : Array.isArray(board[key].data) && (key === 'dialogue' || board[key].data.length > 0)
  );
}

function hasValidSpec(input) {
  return Boolean(
    typeof input?.spec?.model === 'string' && input.spec.model.trim() &&
    typeof input?.spec?.aspect === 'string' && /^[1-9]\d*:[1-9]\d*$/.test(input.spec.aspect) &&
    [input?.newModel, input?.newStyle].every(v => typeof v === 'boolean')
  );
}

function needsSample(input) {
  return input?.newModel !== false || input?.newStyle !== false;
}

function hasValidSample(sample) {
  if (typeof sample !== 'string' || !sample.trim()) return false;
  const st = lstatSync(sample);
  return !st.isSymbolicLink() && st.isFile() && st.size > 0;
}

function safeLstat(target) {
  try {
    return { stat: lstatSync(target, { throwIfNoEntry: false }), error: null };
  } catch (error) {
    return { stat: null, error };
  }
}

function verifyDeclaredCastAssets(dir, m) {
  if (m.preview !== undefined) {
    if (!m.preview || typeof m.preview !== 'object' || typeof m.preview.file !== 'string' || !m.preview.file.trim()) {
      return '预览总图记录无效';
    }
    const bytes = readFileSync(checkedFile(dir, m.preview.file));
    if (m.preview.sha !== undefined && hash(bytes) !== m.preview.sha) {
      return '预览总图指纹不符';
    }
  }
  for (const [field, allowNull] of [['candidates', false], ['images', true]]) {
    if (m[field] === undefined) continue;
    if (!Array.isArray(m[field])) return `${field} 格式无效`;
    for (const entry of m[field]) {
      if (entry === null && allowNull) continue;
      if (!entry || typeof entry !== 'object') return `${field} 条目无效`;
      if (entry.file !== undefined) {
        if (typeof entry.file !== 'string' || !entry.file.trim()) return `${field} 文件路径无效`;
        const bytes = readFileSync(checkedFile(dir, entry.file));
        if (entry.sha !== undefined && hash(bytes) !== entry.sha) {
          return `${field} 素材指纹不符：${entry.file}`;
        }
      }
    }
  }
  return null;
}

function inspectCast(dir, kind, label) {
  let m;
  try {
    m = read(checkedFile(dir, 'manifest.json'));
  } catch (err) {
    return { label, state: 'missing', detail: err?.message || `缺少有效的${label} manifest.json` };
  }
  if (!m || typeof m !== 'object' || Array.isArray(m) || m.kind !== kind) {
    return { label, state: 'missing', detail: `${label} manifest.json 无效或类型不符` };
  }
  try {
    if (cast(dir, kind)) {
      return { label, state: 'confirmed', detail: '已定稿并通过指纹校验' };
    }
  } catch (err) {
    return { label, state: 'missing', detail: err?.message || `${label}素材缺失或无效` };
  }
  if (typeof m.phase === 'string' && m.phase.trim() && m.phase !== '已定稿') {
    try {
      const assetErr = verifyDeclaredCastAssets(dir, m);
      if (assetErr) return { label, state: 'missing', detail: `${label}${assetErr}` };
    } catch (err) {
      return { label, state: 'missing', detail: err?.message || `${label}素材缺失或无效` };
    }
    return { label, state: 'need_user', detail: `当前阶段为「${m.phase}」，尚未定稿，需本人确认` };
  }
  if (m.phase === '已定稿' && (typeof m.acceptance?.reply !== 'string' || !m.acceptance.reply.trim())) {
    try {
      if (typeof m.preview?.file !== 'string' || !m.preview.file.trim()) {
        return { label, state: 'missing', detail: `${label}缺少预览总图` };
      }
      readFileSync(checkedFile(dir, m.preview.file));
      if (!Array.isArray(m.labels) || !Array.isArray(m.images) || !m.images.length ||
          m.images.length !== m.labels.length || !m.images.every(Boolean) ||
          !m.images.every(i => i.sha === hash(readFileSync(checkedFile(dir, i.file))))) {
        return { label, state: 'missing', detail: `${label}素材缺失或校验失败` };
      }
    } catch (err) {
      return { label, state: 'missing', detail: err?.message || `${label}素材缺失或无效` };
    }
    return { label, state: 'need_user', detail: '缺少本人确认回复' };
  }
  return { label, state: 'missing', detail: `${label}未通过定稿校验` };
}

function inspectLegacyMarker(filmDir, code) {
  if (!filmDir) return { state: 'none', error: null };
  const { stat, error } = safeLstat(join(filmDir, LEGACY_MIGRATION_MARKER));
  if (error) {
    return { state: 'invalid', error: error.message || '片子目录路径无效' };
  }
  if (!stat) {
    return { state: 'none', error: null };
  }
  try {
    const film = read(checkedFile(filmDir, 'film.json'));
    if (code !== undefined && code !== null && (typeof code !== 'string' || !code.trim() || film?.codename !== code)) {
      throw new VsError(2, 'INVALID_ROLL', '片子代号与 film.json 不一致');
    }
    checkedFile(filmDir, LEGACY_MIGRATION_MARKER);
    readLegacyMigration(filmDir, { film, required: true });
    return { state: 'valid', error: null };
  } catch (err) {
    return { state: 'invalid', error: err?.message || '迁入标记无效' };
  }
}

export function preflight(input) {
  const data = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const items = [];
  const hasExplicitFilm = data.film !== undefined && data.film !== null;
  const filmDir = hasExplicitFilm
    ? (typeof data.film === 'string' && data.film.trim() ? data.film : null)
    : (typeof data.board === 'string' && data.board.trim() ? dirname(resolve(data.board)) : null);
  const legacy = inspectLegacyMarker(filmDir, data.code);

  let filmDirError = null;
  if (hasExplicitFilm) {
    try {
      if (!filmDir) throw new VsError(2, 'INVALID_ROLL', '已有片子目录无效');
      const film = read(checkedFile(filmDir, 'film.json'));
      if (data.code !== undefined && data.code !== null &&
          (typeof data.code !== 'string' || !data.code.trim() || film?.codename !== data.code)) {
        throw new VsError(2, 'INVALID_ROLL', '片子代号与 film.json 不一致');
      }
      if (legacy.state === 'invalid') {
        throw new VsError(2, 'INVALID_ROLL', `已有片子目录的迁入标记无效：${legacy.error}`);
      }
    } catch (err) {
      filmDirError = err?.message || '已有片子目录无效';
    }
  } else if (legacy.state === 'invalid') {
    filmDirError = `片子目录的迁入标记无效：${legacy.error}`;
  }

  // 1. 分镜四份
  if (typeof data.board !== 'string' || !data.board.trim()) {
    for (const [, label] of BOARD_ITEMS) {
      items.push({ label, state: 'missing', detail: '缺少有效的分镜版本目录' });
    }
  } else {
    const { stat: boardStat, error: boardStatErr } = safeLstat(data.board);
    const { stat: approvedStat, error: approvedStatErr } = boardStatErr
      ? { stat: null, error: boardStatErr }
      : safeLstat(join(data.board, 'approved.json'));
    if (boardStatErr || approvedStatErr || (boardStat && (boardStat.isSymbolicLink() || !boardStat.isDirectory()))) {
      const detail = (boardStatErr || approvedStatErr)?.message || '分镜版本目录无效或为链接';
      for (const [, label] of BOARD_ITEMS) {
        items.push({ label, state: 'missing', detail });
      }
    } else if (!approvedStat) {
      for (const [, label] of BOARD_ITEMS) {
        if (legacy.state === 'valid') {
          items.push({ label, state: 'convert', detail: '旧片已标记迁入且分镜目录缺 approved.json，待转档' });
        } else if (legacy.state === 'invalid') {
          items.push({ label, state: 'missing', detail: `旧片迁入标记无效：${legacy.error}` });
        } else {
          items.push({ label, state: 'missing', detail: '缺少 approved.json' });
        }
      }
    } else {
      let board = null;
      let readErr = null;
      try {
        board = read(checkedFile(data.board, 'approved.json'));
      } catch (err) {
        readErr = err;
      }
      if (readErr || !board || typeof board !== 'object') {
        for (const [, label] of BOARD_ITEMS) {
          items.push({ label, state: 'missing', detail: readErr?.message || 'approved.json 无效或不可读' });
        }
      } else {
        let boardCheckErr = null;
        try {
          run('check', data.board);
        } catch (err) {
          boardCheckErr = err;
        }
        for (const [key, label] of BOARD_ITEMS) {
          if (!isValidBoardEntry(board, key)) {
            items.push({ label, state: 'missing', detail: `${label}未确认或内容缺失` });
          } else if (boardCheckErr) {
            items.push({ label, state: 'missing', detail: `分镜一致性校验未通过：${boardCheckErr.message}` });
          } else {
            items.push({ label, state: 'confirmed', detail: '已定稿并通过分镜校验' });
          }
        }
      }
    }
  }

  // 2. 三组设定
  items.push(inspectCast(data.character, '角色', '角色图'));
  items.push(inspectCast(data.props, '道具', '道具图'));
  items.push(inspectCast(data.scene, '场景', '场景图'));

  // 3. 规格
  if (hasValidSpec(data)) {
    items.push({ label: '规格', state: 'confirmed', detail: `${data.spec.model.trim()}，${data.spec.aspect}` });
  } else {
    const reasons = [];
    if (typeof data?.spec?.model !== 'string' || !data.spec.model.trim()) reasons.push('缺 model');
    if (typeof data?.spec?.aspect !== 'string' || !/^[1-9]\d*:[1-9]\d*$/.test(data.spec.aspect)) reasons.push('缺有效 aspect');
    if (typeof data?.newModel !== 'boolean') reasons.push('缺 newModel 布尔值');
    if (typeof data?.newStyle !== 'boolean') reasons.push('缺 newStyle 布尔值');
    items.push({ label: '规格', state: 'missing', detail: reasons.join('、') });
  }

  // 4. 动态试片条件
  if (!needsSample(data)) {
    items.push({ label: '动态试片', state: 'confirmed', detail: '沿用已有模型和画风，无需动态试片' });
  } else {
    let sampleOk = false;
    try {
      sampleOk = hasValidSample(data.sample);
    } catch {}
    items.push(sampleOk
      ? { label: '动态试片', state: 'confirmed', detail: '已提供有效动态试片' }
      : { label: '动态试片', state: 'missing', detail: '新模型或新画风缺少有效动态试片' });
  }

  // 5. 意图核对 g0
  if (!filmDir) {
    items.push({ label: '意图核对', state: 'missing', detail: '缺少有效的片子目录，无法核对 g0 意图清单' });
  } else {
    const intents = checkIntents(filmDir, 'g0');
    items.push(intents.ok
      ? { label: '意图核对', state: 'confirmed', detail: `g0 意图核对通过（共 ${intents.items.length} 项）` }
      : { label: '意图核对', state: 'missing', detail: intents.issues.join('、') });
  }

  // 6. 片子暂停范围
  if (!filmDir) {
    items.push({ label: '暂停范围', state: 'missing', detail: '缺少有效的片子目录，无法核对暂停范围' });
  } else {
    try {
      checkedFile(filmDir, 'pauses.jsonl', { optional: true });
      const pauses = readPauses(filmDir);
      if (!pauses.current) {
        items.push({ label: '暂停范围', state: 'confirmed', detail: '未暂停' });
      } else if (pauses.preproduction_resumed) {
        items.push({ label: '暂停范围', state: 'confirmed', detail: '仅恢复开拍前；正式下单待开拍后完整恢复' });
      } else {
        items.push({ label: '暂停范围', state: 'need_user', detail: '整片暂停中，需本人恢复' });
      }
    } catch (err) {
      items.push({ label: '暂停范围', state: 'missing', detail: err?.message || '暂停记录无效' });
    }
  }

  if (filmDirError) {
    items.push({ label: '片子目录', state: 'missing', detail: filmDirError });
  }

  const counts = Object.fromEntries(PREFLIGHT_STATES.map(state => [state, 0]));
  for (const item of items) counts[item.state] += 1;
  return {
    ready: items.length > 0 && items.every(item => item.state === 'confirmed'),
    counts,
    items,
  };
}

function checkExistingFilmDir(filmDir, code) {
  requireRoll(typeof filmDir === 'string' && filmDir.trim(), '已有片子目录无效');
  let film;
  try {
    film = read(checkedFile(filmDir, 'film.json'));
  } catch {
    requireRoll(false, '已有片子目录缺少有效的 film.json');
  }
  requireRoll(typeof film?.codename === 'string' && film.codename.trim() && film.codename === code,
    '片子代号与 film.json 不一致');
  if (existsSync(join(filmDir, LEGACY_MIGRATION_MARKER))) {
    try {
      checkedFile(filmDir, LEGACY_MIGRATION_MARKER);
      readLegacyMigration(filmDir, { film, required: true });
    } catch (err) {
      requireRoll(false, `已有片子目录的迁入标记无效：${err.message}`);
    }
  }
}

export function check(input, options = {}) {
  requireRoll(isPlainObject(input), '输入必须是 JSON 对象');
  const triggerKind = classifyTrigger(input.text);
  requireRoll(triggerKind !== null, '仅明确的开拍指令可开单');
  const verifiedCommand = verifyRollCommand(input, triggerKind, options);
  const missing = [];
  function need(label, test) {
    try { if (test()) return; } catch {}
    missing.push(label);
  }
  let board;
  try { board = read(join(input.board, 'approved.json')); } catch {}
  for (const [key, label] of Object.entries({script:'故事脚本', dialogue:'台词', frames:'关键分镜', segments:'分段表'})) {
    need(label, () => board[key].approval?.approved === true && (key === 'script' ? board[key].data.shots.length :
      Array.isArray(board[key].data) && (key === 'dialogue' || board[key].data.length)));
  }
  need('角色图', () => cast(input.character, '角色'));
  need('道具和场景图', () => cast(input.props, '道具') && cast(input.scene, '场景'));
  need('规格', () => input.spec.model.trim() && /^[1-9]\d*:[1-9]\d*$/.test(input.spec.aspect) &&
    [input.newModel, input.newStyle].every(v => typeof v === 'boolean'));
  if (input.newModel !== false || input.newStyle !== false) {
    need('动态试片', () => statSync(input.sample).isFile() && statSync(input.sample).size);
  }
  requireRoll(!missing.length, '缺少或无效：' + missing.join('、'));
  run('check', input.board);
  requireRoll(typeof input.code === 'string' && /^[\w-]+$/.test(input.code), '缺少或无效的片子代号');
  if (input.film !== undefined && input.film !== null) {
    checkExistingFilmDir(input.film, input.code);
  }
  const intents = checkIntents(input.film ?? dirname(resolve(input.board)), 'g0');
  requireRoll(intents.ok, intents.issues.join('、'));
  if (verifiedCommand) {
    requireRoll(verifiedCommand.target.code === input.code, '原开拍指令确认的片子代号与当前片子不符，不可跨片复用', 'INVALID_ROLL_COMMAND');
    requireRoll(verifiedCommand.target.revision === basename(resolve(input.board)), '原开拍指令确认的目标版本与当前版本不符，不可跨版复用', 'INVALID_ROLL_COMMAND');
    requireRoll(boardContentDigest(input.board) === verifiedCommand.target.content_sha256,
      '同版已确认内容已变更，原开拍指令不可复用', 'INVALID_ROLL_COMMAND');
  }
  return {
    code: input.code,
    revision: basename(input.board),
    segments: board.segments.data,
    ...(board.tail_card?.data ? { tailCard: board.tail_card.data } : {}),
    ...(input.film !== undefined && input.film !== null ? { film: input.film } : {}),
    ...(verifiedCommand ? {
      command: {
        kind: verifiedCommand.triggerKind,
        message_id: verifiedCommand.message_id,
        content_sha256: verifiedCommand.target.content_sha256,
      },
    } : {}),
  };
}

function contractShots(dir) {
  try {
    checkedFile(dir, 'shots.json');
    return readShots(dir);
  } catch (err) {
    throw new VsError(2, 'INVALID_SEGMENT', '无法读取镜头契约 shots.json：' + err.message);
  }
}

function segmentTemplates(segments, shots) {
  const template = readFileSync(new URL('../../video-studio/templates/task/film-segment.md', import.meta.url), 'utf8');
  const section = template.match(/^## 验收标准\r?\n([\s\S]*?)(?=^## )/m);
  const video = section?.[1].match(/^- \[ \] SC1 .+$/m)?.[0];
  const local = section?.[1].match(/^> (- \[ \] SC1 .+)$/m)?.[1];
  requireRoll(video && local, '分段模板缺少验收条款', 'INVALID_SEGMENT');
  const modes = new Map();
  for (const shot of shots ?? []) {
    requireRoll(shot?.id && !modes.has(shot.id), '镜头契约编号缺失或重复', 'INVALID_SEGMENT');
    modes.set(shot.id, shot.mode);
  }
  return segments.map(({ids}) => {
    requireRoll(Array.isArray(ids) && ids.length, '分段缺少镜头', 'INVALID_SEGMENT');
    // 须核完每镜，不能遇到视频镜就短路。
    const allLocal = ids.map(id => {
      const mode = modes.get(id);
      requireRoll(mode === 'A' || mode === 'C', '镜头契约缺失或做法无效：' + id, 'INVALID_SEGMENT');
      return mode;
    }).every(mode => mode === 'C');
    return template.replace(section[0], '## 验收标准\n\n' + (allLocal ? local : video) + '\n\n');
  });
}

function rollShots(film, board) {
  if (film) return contractShots(film);
  requireRoll(Boolean(board), '缺少镜头契约', 'INVALID_SEGMENT');
  const dir = dirname(resolve(board));
  // 新片使用已定稿分镜导出的契约，已有片子禁止回退到分镜旧版。
  const existing = lstatSync(join(dir, 'shots.json'), {throwIfNoEntry:false}) ||
    existsSync(join(dir, 'film.json'));
  return contractShots(existing ? dir : join(board, 'board'));
}

export function render(plan, parent, numbers = []) {
  const shots = plan.shots ?? rollShots(plan.film, plan.board);
  return renderPrepared({...plan, bodies:segmentTemplates(plan.segments, shots)}, parent, numbers);
}

function renderPrepared({repo, code, revision, segments, bodies, tailCard}, parent, numbers = []) {
  const story = segments.at(-1).end_sec;
  const durationText = tailCard
    ? `视频，剧情 ${story} 秒、尾卡 ${tailCard.duration_sec} 秒、含尾合计 ${tailCard.end_sec} 秒`
    : `${story} 秒视频`;
  const fields = {repo, code, revision, parent, priority:'P2', reason:'开拍', destination:'当前用户设备',
    references: code + '/' + revision, durationText};
  const template = name => readFileSync(new URL('../../video-studio/templates/task/film-' + name + '.md', import.meta.url), 'utf8');
  const fill = (body, extra) => body.replace(/{{(\w+)}}/g, (_, k) => {
    const v = {...fields, ...extra}[k];
    requireRoll(v != null, '缺模板字段 ' + k);
    return String(v);
  });
  const rows = numbers.map((n, i) => '| #' + n + ' | 第 ' + (i+1) + ' 段 | ' + repo + ' | A | 无 |');
  const root = fill(template('parent').replace(/^\| #{{segmentIssue}}.*\n\| #{{cutIssue}}.*$/m, rows.join('\n')));
  const children = parent ? segments.map((s, i) => fill(bodies[i], {
    shotScope: s.ids.map(id => '- `films/' + code + '/shots/' + id + '/**`：制作记录').join('\n'),
    segment: String(i+1), interval: s.start_sec + '–' + s.end_sec + ' 秒，镜头 ' + s.ids.join('、'),
  })) : [];
  return { root: root + '\n## 授权单\n\n{"entries":[],"admin":false,"changeCI":false,"revoked":false}\n', children };
}

function openLegacy(plan, gh) {
  const { repo, code, revision } = plan;
  const repoMeta = gh('repos/' + repo);
  requireRoll(repoMeta?.private === true && repoMeta.full_name === repo, '只允许私有仓');
  const api = 'repos/' + repo + '/issues';
  const name = code + ' ' + revision;
  const existing = gh(api + '?state=all&per_page=100', undefined, 'pages');
  const duplicate = existing.flat().some(issue => matchesFilmVersionTitle(issue, name));
  requireRoll(!duplicate, '已开单，核对原单后继续，禁止重复开单');
  // 最后才把标题切到总单，避免并行派单读到不完整的依赖关系。
  const parent = gh(api, { title: '[筹备] 视频开拍：' + name, body: renderPrepared(plan).root });
  const route = api + '/' + parent.number;
  const ids = renderPrepared(plan, parent.number).children.map((body, i) => {
    const child = gh(api, {title: '[子' + (i+1) + '/' + plan.segments.length + '] 第' + (i+1) + '段：' + name, body});
    gh(route + '/sub_issues', {sub_issue_id: child.id});
    return child.number;
  });
  gh(route, {title:'[总] 视频开拍：' + name, body:renderPrepared(plan, parent.number, ids).root}, 'PATCH');
  return { message:'批准执行 ' + repo + '#' + parent.number, children:ids };
}

function openWithCommand(input, plan, filmDir, gh, options = {}) {
  const { repo, code, revision, command } = plan;
  const { message_id: messageId, content_sha256: contentSha } = command;
  const textSha = sha256Buffer(input.text);
  const api = 'repos/' + repo + '/issues';
  const name = code + ' ' + revision;
  const vKey = rollVersionKey(code, revision);
  const baseRow = {
    repo,
    code,
    revision,
    content_sha256: contentSha,
    message_id: messageId,
    text_sha256: textSha,
    segments_count: plan.segments.length,
  };
  const reverifyLiveCommand = () => {
    const liveTrigger = classifyTrigger(input.text);
    requireRoll(liveTrigger !== null, '仅明确的开拍指令可开单');
    const liveVerified = verifyRollCommand(input, liveTrigger, options);
    requireRoll(
      Boolean(liveVerified) &&
        liveVerified.message_id === messageId &&
        liveVerified.target.code === code &&
        liveVerified.target.revision === revision &&
        liveVerified.target.content_sha256 === contentSha &&
        boardContentDigest(input.board) === contentSha,
      '写入前复核私有原件或同版已确认内容已变更，拒绝继续开单',
      'INVALID_ROLL_COMMAND',
    );
  };

  return withRollLock(filmDir, dir => {
    reverifyLiveCommand();
    const repoMeta = gh('repos/' + repo);
    requireRoll(repoMeta?.private === true && repoMeta.full_name === repo, '只允许私有仓');

    const ledger = readRollLedger(dir);
    const { byVersion, byMessage } = foldRollLedger(ledger.rows);
    const priorMsg = byMessage.get(messageId);
    if (priorMsg) {
      requireRoll(
        priorMsg.repo === repo && priorMsg.code === code &&
          priorMsg.revision === revision && priorMsg.content_sha256 === contentSha,
        '该消息已绑定其他片子、版本或内容，不可跨版或换内容复用',
        'REUSED_ROLL_MESSAGE',
      );
    }
    const state = byVersion.get(vKey) ?? null;
    if (state) {
      requireRoll(state.message_id === messageId, '该片该版本已由原消息触发开单，换消息不得重开同版', 'DUPLICATE_ROLL');
      requireRoll(
        state.repo === repo && state.content_sha256 === contentSha &&
          (state.segments_count === null || state.segments_count === plan.segments.length),
        '本地开单回执与当前仓库、内容或分段数不符，停止重试',
        'ROLL_RECEIPT_CONFLICT',
      );
    }

    let remoteIssues;
    try {
      const pages = gh(api + '?state=all&per_page=100', undefined, 'pages');
      requireRoll(Array.isArray(pages), '远端单据列表格式无效', 'ROLL_REMOTE_UNVERIFIED');
      remoteIssues = pages.flat().filter(issue => isPlainObject(issue) && !issue.pull_request);
    } catch (err) {
      if (err instanceof VsError) throw err;
      throw new VsError(2, 'ROLL_REMOTE_UNVERIFIED', '无法核实远端已有单据，禁止盲目重试：' + (err?.message || err));
    }

    const finalTitle = '[总] 视频开拍：' + name;
    const expectedChildTitle = seg => '[子' + seg + '/' + plan.segments.length + '] 第' + seg + '段：' + name;
    const parentTag = rollBindingTag({ repo, code, revision, message_id: messageId, content_sha256: contentSha, role: 'parent' });
    const childTags = plan.segments.map((_, idx) =>
      rollBindingTag({ repo, code, revision, message_id: messageId, content_sha256: contentSha, role: 'child', segment: idx + 1 }));

    // 1. 已有完成回执：先核实最新原件与远端总子单标题、绑定标签和实际父子挂载关系，一致才幂等返回
    if (state?.completed) {
      reverifyLiveCommand();
      const remoteParent = remoteIssues.find(issue => issue.number === state.completed.parent_number);
      const parentOk = Boolean(remoteParent) &&
        remoteParent.title === finalTitle &&
        typeof remoteParent.body === 'string' &&
        remoteParent.body.includes(parentTag) &&
        state.completed.children.every(num => remoteParent.body.includes('#' + num));
      const childrenOk = state.completed.children.length === plan.segments.length &&
        state.completed.children.every((num, idx) => {
          const remoteChild = remoteIssues.find(issue => issue.number === num);
          return Boolean(remoteChild) &&
            remoteChild.title === expectedChildTitle(idx + 1) &&
            typeof remoteChild.body === 'string' &&
            remoteChild.body.includes(childTags[idx]);
        });
      requireRoll(parentOk && childrenOk, '已有开单回执与远端总子单或绑定不一致，停止重试', 'ROLL_RECEIPT_MISMATCH');
      const subIssues = fetchParentSubIssues(gh, api + '/' + state.completed.parent_number);
      const linksOk = state.completed.children.every((num, idx) => {
        const remoteChild = remoteIssues.find(issue => issue.number === num);
        const expectedId = state.children.get(idx + 1)?.id ?? remoteChild?.id;
        return hasSubIssue(subIssues, { number: num, id: expectedId });
      });
      requireRoll(linksOk, '已有开单回执与远端父子挂载关系不一致，停止重试', 'ROLL_RECEIPT_MISMATCH');
      reverifyLiveCommand();
      return { message: '批准执行 ' + repo + '#' + state.completed.parent_number, children: [...state.completed.children] };
    }

    // 2. 无本地状态时，远端已有同片同版单据则直接拒绝（避免换消息或历史单重复开单）
    if (!state) {
      const duplicate = remoteIssues.some(issue => matchesFilmVersionTitle(issue, name));
      requireRoll(!duplicate, '已开单，核对原单后继续，禁止重复开单', 'DUPLICATE_ROLL');
    }

    // 3. 核对远端是否存在无法归属本次绑定的同片同版冲突单据
    if (state) {
      const ownedNumbers = new Set();
      if (state.parent?.number != null) ownedNumbers.add(state.parent.number);
      for (const ch of state.children.values()) {
        if (ch?.number != null) ownedNumbers.add(ch.number);
      }
      const allTags = [parentTag, ...childTags];
      for (const issue of remoteIssues) {
        if (!matchesFilmVersionTitle(issue, name)) continue;
        if (ownedNumbers.has(issue.number)) continue;
        if (typeof issue.body === 'string' && allTags.some(tag => issue.body.includes(tag))) continue;
        requireRoll(false, '远端存在非本次开单的同片同版单据，停止重试', 'AMBIGUOUS_ROLL_STATE');
      }
    }

    // 锁内、远端查询后、任何对外写入前再次复核原件与目标版本，防止查重期间原件撤回或换内容
    reverifyLiveCommand();

    const nowIso = () => new Date().toISOString();

    // 4. 恢复或创建总单（先写 write_intent；若上次写入结果不明，核实远端后再决定采纳或停手）
    const boundParents = findIssuesByBinding(remoteIssues, parentTag);
    requireRoll(boundParents.length <= 1, '远端存在多条同绑定总单，停止重试', 'AMBIGUOUS_ROLL_STATE');

    const draftTitle = '[筹备] 视频开拍：' + name;
    const isExpectedParentTitle = title => title === draftTitle || title === finalTitle;
    let parent = state?.parent ?? null;
    if (parent) {
      const remoteParent = remoteIssues.find(issue => issue.number === parent.number);
      requireRoll(
        Boolean(remoteParent) &&
          isExpectedParentTitle(remoteParent.title) &&
          (parent.id == null || remoteParent.id == null || remoteParent.id === parent.id) &&
          typeof remoteParent.body === 'string' &&
          remoteParent.body.includes(parentTag),
        '本地回执记录的总单在远端不存在或标题/绑定不符，停止重试',
        'ROLL_RECEIPT_MISMATCH',
      );
      requireRoll(boundParents.length === 0 || boundParents[0].number === parent.number,
        '远端总单与本地回执不一致，停止重试', 'AMBIGUOUS_ROLL_STATE');
    } else if (state?.uncertain?.op === 'create_parent') {
      if (boundParents.length === 1) {
        requireRoll(
          isExpectedParentTitle(boundParents[0].title),
          '远端绑定总单标题与预期不符，停止重试',
          'ROLL_RECEIPT_MISMATCH',
        );
        parent = { number: boundParents[0].number, id: boundParents[0].id };
        appendRollLedger(ledger.filePath, {
          ...baseRow,
          type: 'parent_adopted',
          parent_number: parent.number,
          parent_id: parent.id,
          at: nowIso(),
        });
        state.uncertain = null;
      } else {
        requireRoll(false, '上次创建总单结果不明且远端未确认，禁止盲目重试', 'ROLL_WRITE_UNCERTAIN');
      }
    } else if (boundParents.length === 1) {
      requireRoll(
        isExpectedParentTitle(boundParents[0].title),
        '远端绑定总单标题与预期不符，停止重试',
        'ROLL_RECEIPT_MISMATCH',
      );
      parent = { number: boundParents[0].number, id: boundParents[0].id };
      appendRollLedger(ledger.filePath, {
        ...baseRow,
        type: 'parent_adopted',
        parent_number: parent.number,
        parent_id: parent.id,
        at: nowIso(),
      });
    } else {
      requireRoll(!state?.uncertain, '上次开单存在结果不明的写入，禁止盲目重试', 'ROLL_WRITE_UNCERTAIN');
      reverifyLiveCommand();
      appendRollLedger(ledger.filePath, { ...baseRow, type: 'write_intent', op: 'create_parent', at: nowIso() });
      let created;
      try {
        created = gh(api, {
          title: draftTitle,
          body: renderPrepared(plan).root + '\n' + parentTag + '\n',
        });
      } catch (err) {
        appendRollLedger(ledger.filePath, {
          ...baseRow,
          type: 'uncertain',
          op: 'create_parent',
          error: String(err?.message ?? err),
          at: nowIso(),
        });
        throw new VsError(2, 'ROLL_WRITE_UNCERTAIN', '创建总单提交结果不明，核实远端状态前禁止盲目重试：' + (err?.message || err));
      }
      if (!isPlainObject(created) || !Number.isInteger(created.number) || created.id == null) {
        appendRollLedger(ledger.filePath, {
          ...baseRow,
          type: 'uncertain',
          op: 'create_parent',
          error: '远端返回的总单回执缺少 number 或 id',
          at: nowIso(),
        });
        throw new VsError(2, 'ROLL_WRITE_UNCERTAIN', '创建总单返回回执不完整，核实远端状态前禁止盲目重试');
      }
      parent = { number: created.number, id: created.id };
      appendRollLedger(ledger.filePath, {
        ...baseRow,
        type: 'parent_created',
        parent_number: parent.number,
        parent_id: parent.id,
        at: nowIso(),
      });
    }

    // 5. 逐段恢复或创建子单并挂载 sub_issues
    const route = api + '/' + parent.number;
    const childBodies = renderPrepared(plan, parent.number).children;
    const hasLinkedInLedger = Boolean(state) && [...state.children.values()].some(item => item?.linked === true);
    const existingSubIssues = hasLinkedInLedger ? fetchParentSubIssues(gh, route) : null;
    const ids = [];
    for (let i = 0; i < plan.segments.length; i += 1) {
      const seg = i + 1;
      const tag = childTags[i];
      const titleForSeg = expectedChildTitle(seg);
      const boundChildren = findIssuesByBinding(remoteIssues, tag);
      requireRoll(boundChildren.length <= 1, `远端存在多条第 ${seg} 段同绑定子单，停止重试`, 'AMBIGUOUS_ROLL_STATE');

      let child = state?.children?.get(seg) ?? null;
      if (child) {
        const remoteChild = remoteIssues.find(issue => issue.number === child.number);
        requireRoll(
          Boolean(remoteChild) && remoteChild.title === titleForSeg &&
            typeof remoteChild.body === 'string' && remoteChild.body.includes(tag),
          `本地回执记录的第 ${seg} 段子单在远端不存在或标题/绑定不符，停止重试`,
          'ROLL_RECEIPT_MISMATCH',
        );
        requireRoll(boundChildren.length === 0 || boundChildren[0].number === child.number,
          `远端第 ${seg} 段子单与本地回执不一致，停止重试`, 'AMBIGUOUS_ROLL_STATE');
        if (child.linked) {
          requireRoll(
            Array.isArray(existingSubIssues) && hasSubIssue(existingSubIssues, child),
            `本地回执记录的第 ${seg} 段子单在远端已脱离总单挂载，停止重试`,
            'ROLL_RECEIPT_MISMATCH',
          );
        }
      } else if (state?.uncertain?.op === 'create_child' && state?.uncertain?.segment === seg) {
        if (boundChildren.length === 1) {
          requireRoll(
            boundChildren[0].title === titleForSeg,
            `远端第 ${seg} 段绑定子单标题与预期不符，停止重试`,
            'ROLL_RECEIPT_MISMATCH',
          );
          child = { number: boundChildren[0].number, id: boundChildren[0].id, linked: false };
          appendRollLedger(ledger.filePath, {
            ...baseRow,
            type: 'child_adopted',
            segment: seg,
            child_number: child.number,
            child_id: child.id,
            at: nowIso(),
          });
          state.uncertain = null;
        } else {
          requireRoll(false, `上次创建第 ${seg} 段子单结果不明且远端未确认，禁止盲目重试`, 'ROLL_WRITE_UNCERTAIN');
        }
      } else if (boundChildren.length === 1) {
        requireRoll(
          boundChildren[0].title === titleForSeg,
          `远端第 ${seg} 段绑定子单标题与预期不符，停止重试`,
          'ROLL_RECEIPT_MISMATCH',
        );
        child = { number: boundChildren[0].number, id: boundChildren[0].id, linked: false };
        appendRollLedger(ledger.filePath, {
          ...baseRow,
          type: 'child_adopted',
          segment: seg,
          child_number: child.number,
          child_id: child.id,
          at: nowIso(),
        });
      } else {
        requireRoll(!state?.uncertain, '上次开单存在结果不明的写入，禁止盲目重试', 'ROLL_WRITE_UNCERTAIN');
        reverifyLiveCommand();
        appendRollLedger(ledger.filePath, { ...baseRow, type: 'write_intent', op: 'create_child', segment: seg, at: nowIso() });
        let createdChild;
        try {
          createdChild = gh(api, {
            title: titleForSeg,
            body: childBodies[i] + '\n' + tag + '\n',
          });
        } catch (err) {
          appendRollLedger(ledger.filePath, {
            ...baseRow,
            type: 'uncertain',
            op: 'create_child',
            segment: seg,
            error: String(err?.message ?? err),
            at: nowIso(),
          });
          throw new VsError(2, 'ROLL_WRITE_UNCERTAIN', `创建第 ${seg} 段子单提交结果不明，核实远端状态前禁止盲目重试：` + (err?.message || err));
        }
        if (!isPlainObject(createdChild) || !Number.isInteger(createdChild.number) || createdChild.id == null) {
          appendRollLedger(ledger.filePath, {
            ...baseRow,
            type: 'uncertain',
            op: 'create_child',
            segment: seg,
            error: '远端返回的子单回执缺少 number 或 id',
            at: nowIso(),
          });
          throw new VsError(2, 'ROLL_WRITE_UNCERTAIN', `创建第 ${seg} 段子单返回回执不完整，核实远端状态前禁止盲目重试`);
        }
        child = { number: createdChild.number, id: createdChild.id, linked: false };
        appendRollLedger(ledger.filePath, {
          ...baseRow,
          type: 'child_created',
          segment: seg,
          child_number: child.number,
          child_id: child.id,
          at: nowIso(),
        });
      }

      if (!child.linked) {
        reverifyLiveCommand();
        try {
          gh(route + '/sub_issues', { sub_issue_id: child.id });
        } catch (err) {
          let verifiedLinked = false;
          try {
            const subIssues = fetchParentSubIssues(gh, route);
            verifiedLinked = hasSubIssue(subIssues, child);
          } catch {
            verifiedLinked = false;
          }
          if (!verifiedLinked) {
            appendRollLedger(ledger.filePath, {
              ...baseRow,
              type: 'link_failed',
              segment: seg,
              child_number: child.number,
              error: String(err?.message ?? err),
              at: nowIso(),
            });
            throw new VsError(2, 'ROLL_LINK_FAILED', `挂载第 ${seg} 段子单失败且远端未核实已挂载到本总单：` + (err?.message || err));
          }
        }
        appendRollLedger(ledger.filePath, {
          ...baseRow,
          type: 'child_linked',
          segment: seg,
          child_number: child.number,
          child_id: child.id,
          at: nowIso(),
        });
      }
      ids.push(child.number);
    }

    // 6. 幂等切换总单标题为 [总] 并写回最终清单
    const remoteParentNow = remoteIssues.find(issue => issue.number === parent.number);
    const parentAlreadyFinalized = remoteParentNow?.title === finalTitle &&
      typeof remoteParentNow?.body === 'string' &&
      remoteParentNow.body.includes(parentTag) &&
      ids.every(id => remoteParentNow.body.includes('#' + id));
    if (!parentAlreadyFinalized) {
      reverifyLiveCommand();
      try {
        gh(route, {
          title: finalTitle,
          body: renderPrepared(plan, parent.number, ids).root + '\n' + parentTag + '\n',
        }, 'PATCH');
      } catch (err) {
        appendRollLedger(ledger.filePath, {
          ...baseRow,
          type: 'finalize_failed',
          parent_number: parent.number,
          error: String(err?.message ?? err),
          at: nowIso(),
        });
        throw new VsError(2, 'ROLL_FINALIZE_FAILED', '更新总单失败：' + (err?.message || err));
      }
      appendRollLedger(ledger.filePath, {
        ...baseRow,
        type: 'parent_finalized',
        parent_number: parent.number,
        parent_id: parent.id,
        children: ids,
        at: nowIso(),
      });
    }

    reverifyLiveCommand();

    appendRollLedger(ledger.filePath, {
      ...baseRow,
      type: 'completed',
      parent_number: parent.number,
      parent_id: parent.id,
      children: ids,
      at: nowIso(),
    });
    return { message: '批准执行 ' + repo + '#' + parent.number, children: ids };
  });
}

export function open(input, gh, options = {}) {
  const plan = { ...check(input, options), repo: input.repo };
  const { repo, code, revision } = plan;
  requireRoll(typeof repo === 'string' && /^(?!\.{1,2}\/)[\w.-]+\/(?!\.{1,2}$)[\w.-]+$/.test(repo), '仓库名无效');
  const filmDir = plan.film ?? dirname(resolve(input.board));
  // 两条开单路径共用同一份契约快照，先校验所有段再访问 GitHub。
  plan.bodies = segmentTemplates(plan.segments, rollShots(plan.film, input.board));
  if (!plan.command) {
    return withRollLock(filmDir, dir => {
      if (lstatSync(join(dir, ROLL_LEDGER_FILENAME), { throwIfNoEntry: false })) {
        const { byVersion } = foldRollLedger(readRollLedger(dir).rows);
        requireRoll(!byVersion.has(rollVersionKey(code, revision)),
          '该片该版本已有开单记录，换消息或无原件不得重开同版', 'DUPLICATE_ROLL');
      }
      return openLegacy(plan, gh);
    });
  }
  return openWithCommand(input, plan, filmDir, gh, options);
}

if (isMain(import.meta.url)) {
  try {
    const { flags, positionals } = parseCliArgs(process.argv.slice(2));
    const [command, file] = positionals;
    requireRoll(['check', 'open', 'preflight'].includes(command), '需要 check、open 或 preflight');
    if (command === 'preflight') {
      console.log(JSON.stringify(preflight(read(file))));
    } else {
      const cliOptions = {
        inputFile: file,
        ...(typeof flags.source === 'string' && flags.source ? { source: flags.source } : {}),
        ...(typeof flags.owner === 'string' && flags.owner ? { owner: flags.owner } : {}),
      };
      const gh = (path, data, mode) => JSON.parse(execFileSync('gh', ['api', path,
        ...(data ? ['-X', mode || 'POST', '--input', '-'] : mode === 'pages' ? ['--paginate','--slurp'] : [])],
        { input: JSON.stringify(data), encoding: 'utf8', stdio: 'pipe' }));
      console.log(JSON.stringify(command === 'check' ? check(read(file), cliOptions) : open(read(file), gh, cliOptions)));
    }
  } catch (error) {
    const rule = error instanceof VsError;
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[${rule ? error.ruleCode : 'INTERNAL_ERROR'}] ${message.replace(/[\r\n]+/g, ' ')}`);
    process.exitCode = rule ? error.exitCode : 1;
  }
}
