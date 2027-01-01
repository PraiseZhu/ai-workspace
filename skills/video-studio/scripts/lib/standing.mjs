import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { verifyGate } from './approvals.mjs';
import { checkedDirectory, checkedFile } from './assets.mjs';
import { readOrders } from './audit.mjs';
import { computeBudgetBalance } from './budget.mjs';
import { egressRules, globMatch, inferAssetShot, readFilm, readPauses, sha256Buffer, sha256Json, toPosixRel } from './film.mjs';
import { listIntents } from './intent.mjs';
import { EXIT_CODES, VsError } from './paths.mjs';
import { preBudget, preVersions } from './pre-budget.mjs';

export const STANDING_CATEGORIES = Object.freeze({
  NEW_PLATFORM: '新平台',
  NEW_EGRESS_ASSET: '新外传素材',
  OVER_BUDGET: '超额',
  PAUSED: '已暂停',
  REVOKED: '已撤回',
  MISSING_BASIS: '缺依据',
  UNKNOWN_ORDER: '状态未知',
});

const SHA256_RE = /^[a-f0-9]{64}$/;
const RESOLVED_STATUS_RE = /^(done|completed|succeeded|failed|rejected|cancelled|canceled)$/i;

const filled = (value) => typeof value === 'string' && value.trim().length > 0;
const digest = (row) => sha256Buffer(JSON.stringify(row));

function requireStanding(ok, message) {
  if (!ok) throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_STANDING', message);
}

const EGRESS_LEDGER = 'egress.jsonl';

function readStandingLedger(dir, name = 'ledger.jsonl') {
  const folder = join(checkedDirectory(dir), 'standing');
  if (!lstatSync(folder, { throwIfNoEntry: false })) {
    return { entries: [], latest: null, prev: null };
  }
  const path = checkedFile(folder, name, { optional: true });
  if (!lstatSync(path, { throwIfNoEntry: false })) {
    return { entries: [], latest: null, prev: null };
  }
  const text = readFileSync(path, 'utf8');
  requireStanding(!text || text.endsWith('\n'), '按片授权记录末行不完整');
  const entries = [];
  let prev = null;
  for (const [i, line] of text.split('\n').slice(0, -1).entries()) {
    const problem = '按片授权记录第 ' + (i + 1) + ' 行哈希链损坏';
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      requireStanding(false, problem);
    }
    const { hash, ...payload } = row ?? {};
    requireStanding(
      payload.prev === prev && hash === digest(payload) && line === JSON.stringify({ ...payload, hash }),
      problem,
    );
    requireStanding(filled(payload.at) && Number.isFinite(Date.parse(payload.at)), problem);
    if (name === EGRESS_LEDGER) {
      requireStanding(payload.type === 'egress' && SHA256_RE.test(payload.sha256) &&
        [payload.asset, payload.session, payload.service, payload.intent_id].every(filled), problem);
    } else if (payload.type === 'record') {
      requireStanding(filled(payload.intent_id) && filled(payload.quote) && filled(payload.message), problem);
    } else if (payload.type === 'revoke') {
      requireStanding(filled(payload.by) && filled(payload.quote), problem);
      if (payload.message !== undefined) requireStanding(filled(payload.message), problem);
    } else {
      requireStanding(false, problem);
    }
    entries.push(payload);
    prev = sha256Buffer(line);
  }
  return { entries, latest: entries.length ? entries[entries.length - 1] : null, prev };
}

function appendStandingRow(dir, buildRow, name = 'ledger.jsonl') {
  const folder = join(checkedDirectory(dir), 'standing');
  checkedDirectory(folder, true);
  const lock = join(folder, '.write-lock');
  mkdirSync(lock);
  try {
    const ledger = readStandingLedger(dir, name);
    const payload = buildRow(ledger);
    const line = JSON.stringify({ ...payload, hash: digest(payload) });
    appendFileSync(join(folder, name), line + '\n', { mode: 0o600 });
    return payload;
  } finally {
    rmdirSync(lock);
  }
}

// 独立证据链与整片授权共用写锁，补传不会成为新的整片授权。
export function sameServiceEvidence(dir, evidence, registration) {
  if (!registration) {
    return readStandingLedger(dir, EGRESS_LEDGER).entries.findLast(row =>
      Object.entries(evidence).every(([key, value]) => row[key] === value));
  }
  const build = ({ prev }) => {
    const grant = readStandingLedger(dir).latest;
    requireStanding(grant?.type === 'record' && digest(grant) === evidence.grant_sha256 &&
      !readPauses(dir).current, '授权或暂停状态已变化');
    return { type:'egress', ...evidence, reason:registration.reason, at:new Date().toISOString(), prev };
  };
  return registration.dryRun ? build(readStandingLedger(dir, EGRESS_LEDGER)) :
    appendStandingRow(dir, build, EGRESS_LEDGER);
}

function findLatestRevokeIndex(entries, beforeIndex = entries.length) {
  for (let i = Math.min(beforeIndex, entries.length) - 1; i >= 0; i -= 1) {
    if (entries[i]?.type === 'revoke') return i;
  }
  return -1;
}

function wasIntentUsedBeforeIndex(entries, intentId, beforeIndex) {
  for (let i = 0; i < Math.min(beforeIndex, entries.length); i += 1) {
    if (entries[i]?.type === 'record' && entries[i]?.intent_id === intentId) return true;
  }
  return false;
}

// listIntents 校验整条链，但只展示最后一次答复。补交证据不能撤销用户的改口。
function standingIntents(dir, entries) {
  const items = listIntents(dir);
  if (!items.length) return items;
  const history = readFileSync(checkedFile(dir, 'intent/ledger.jsonl'), 'utf8');
  const registered = new Set(entries.filter(row => row.type === 'record').map(row => row.intent_id));
  let cutoff = -Infinity;
  const oldMessages = new Set();
  const oldQuotes = new Set();
  const rememberSource = row => {
    if (filled(row.message)) oldMessages.add(row.message.trim());
    if (filled(row.quote)) oldQuotes.add(row.quote.trim());
  };
  // 显式撤回也要覆盖撤回前登记过的来源，不能只比较可重新指定的意图编号和时间。
  const lastRevoke = findLatestRevokeIndex(entries);
  for (let i = 0; i <= lastRevoke; i++) {
    rememberSource(entries[i]);
    if (entries[i].type === 'revoke') cutoff = Math.max(cutoff, Date.parse(entries[i].at));
  }
  const invalidated = new Map();
  for (const line of history.trimEnd().split('\n')) {
    const row = JSON.parse(line);
    if (row.type === 'answer' && ['用户改了', '用户不要了'].includes(row.status)) {
      invalidated.set(row.id, row);
      // 只有曾用作本片授权的意图能撤销整片授权，普通创作意见不影响其他意图。
      if (registered.has(row.id)) {
        cutoff = Math.max(cutoff, Date.parse(row.at));
        rememberSource(row);
      }
    }
  }
  for (const item of items) {
    if (Date.parse(item.at) <= cutoff || invalidated.has(item.id) && registered.has(item.id)) {
      rememberSource(item);
    }
  }
  return items.map(item => ({
    ...item,
    answer: invalidated.get(item.id) ?? item.answer,
    staleSource: Date.parse(item.at) <= cutoff ||
      oldMessages.has(item.message.trim()) || oldQuotes.has(item.quote.trim()),
  }));
}

export function recordStanding(filmDir, { intent, at = new Date().toISOString() } = {}) {
  if (!filled(intent)) {
    throw new VsError(EXIT_CODES.ERROR, 'BAD_STANDING_ARGS', 'standing record 需要 --intent <意图编号>');
  }
  if (!filled(at) || !Number.isFinite(Date.parse(at))) {
    throw new VsError(EXIT_CODES.ERROR, 'BAD_STANDING_ARGS', '--at 需要有效 ISO 时间');
  }
  const dir = checkedDirectory(filmDir);
  const entry = appendStandingRow(dir, ({ entries, prev }) => {
    const items = standingIntents(dir, entries);
    const target = items.find((item) => item.id === intent.trim());
    if (!target) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'INTENT_NOT_FOUND', `意图清单中找不到编号 ${intent.trim()}`);
    }
    if (target.answer?.status === '用户不要了') {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'INTENT_REVOKED',
        `意图 ${target.id} 已标记「用户不要了」，不能登记为按片授权依据`,
      );
    }
    if (target.answer?.status === '用户改了') {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'INTENT_CHANGED',
        `意图 ${target.id} 已标记「用户改了」，请按新范围重新登记确认后的授权意图`,
      );
    }
    if (target.staleSource) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'INTENT_PREDATES_REVOKE',
        '本片授权已撤回或改口，须提供此后的新消息和新授权原话');
    }
    const lastRevokeIdx = findLatestRevokeIndex(entries);
    if (lastRevokeIdx >= 0) {
      const lastRevoke = entries[lastRevokeIdx];
      if (wasIntentUsedBeforeIndex(entries, target.id, lastRevokeIdx)) {
        throw new VsError(
          EXIT_CODES.CHECK_FAILED,
          'INTENT_REVOKED_BEFORE',
          `意图 ${target.id} 在撤回（${lastRevoke.at}）前已登记并被撤回，不能复用旧意图恢复授权`,
        );
      }
      if (Date.parse(target.at) <= Date.parse(lastRevoke.at)) {
        throw new VsError(
          EXIT_CODES.CHECK_FAILED,
          'INTENT_PREDATES_REVOKE',
          `意图 ${target.id}（${target.at}）早于或等于撤回时间（${lastRevoke.at}），须使用撤回后新取得的授权意图`,
        );
      }
      if (Date.parse(at) < Date.parse(lastRevoke.at)) {
        throw new VsError(
          EXIT_CODES.CHECK_FAILED,
          'RECORD_PREDATES_REVOKE',
          `登记时间（${at}）早于撤回时间（${lastRevoke.at}）`,
        );
      }
    }
    return {
      type: 'record',
      intent_id: target.id,
      quote: target.quote,
      message: target.message,
      at,
      prev,
    };
  });
  return { ok: true, entry };
}

export function revokeStanding(filmDir, { by, quote, message, at = new Date().toISOString() } = {}) {
  if (!filled(by) || !filled(quote)) {
    throw new VsError(EXIT_CODES.ERROR, 'BAD_STANDING_ARGS', 'standing revoke 需要 --by <记录人> --quote <用户原话>');
  }
  if (message !== undefined && !filled(message)) {
    throw new VsError(EXIT_CODES.ERROR, 'BAD_STANDING_ARGS', '--message 不能为空');
  }
  if (!filled(at) || !Number.isFinite(Date.parse(at))) {
    throw new VsError(EXIT_CODES.ERROR, 'BAD_STANDING_ARGS', '--at 需要有效 ISO 时间');
  }
  const dir = checkedDirectory(filmDir);
  const entry = appendStandingRow(dir, ({ prev }) => ({
    type: 'revoke',
    by: by.trim(),
    quote: quote.trim(),
    ...(message !== undefined ? { message: message.trim() } : {}),
    at,
    prev,
  }));
  return { ok: true, entry };
}

function normalizeKit(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!filled(raw.id) || !filled(raw.model) || !filled(raw.version)) return null;
  if (!Array.isArray(raw.channels) || raw.channels.length === 0 || !raw.channels.every(filled)) return null;
  return {
    id: raw.id.trim(),
    model: raw.model.trim(),
    version: raw.version.trim(),
    channels: [...new Set(raw.channels.map((c) => c.trim()))],
  };
}

function readCastSnapshotKit(dir) {
  const headPath = join(dir, 'current');
  const headStat = lstatSync(headPath, { throwIfNoEntry: false });
  if (!headStat) return null;
  if (!headStat.isFile()) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_CAST_SNAPSHOT', '定角色 current 必须是普通文件');
  }
  const head = readFileSync(headPath, 'utf8').trim();
  if (!SHA256_RE.test(head)) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_CAST_SNAPSHOT', '定角色快照编号无效');
  }
  const snapPath = join(dir, head + '.json');
  const snapStat = lstatSync(snapPath, { throwIfNoEntry: false });
  if (!snapStat || !snapStat.isFile()) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_CAST_SNAPSHOT', '找不到定角色快照文件');
  }
  const raw = readFileSync(snapPath);
  if (sha256Buffer(raw) !== head) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_CAST_SNAPSHOT', '定角色快照校验失败');
  }
  let parsed;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_CAST_SNAPSHOT', '定角色快照 JSON 损坏');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_CAST_SNAPSHOT', '定角色快照格式无效');
  }
  if (!parsed.kit) return { unbound: true, kit: null };
  const kit = normalizeKit(parsed.kit);
  if (!kit) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_KIT', '定角色快照中的画风套装格式无效');
  }
  return { unbound: false, kit };
}

function listImmediateRealDirs(parent) {
  const stat = lstatSync(parent, { throwIfNoEntry: false });
  if (!stat || !stat.isDirectory()) return [];
  const out = [];
  for (const entry of readdirSync(parent, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    const child = join(parent, entry.name);
    if (lstatSync(child).isDirectory()) out.push(child);
  }
  return out;
}

export function readFilmSuite(filmDir, { castDir = null } = {}) {
  const dir = checkedDirectory(filmDir);
  const kits = [];
  const filmJsonPath = join(dir, 'film.json');
  const filmStat = lstatSync(filmJsonPath, { throwIfNoEntry: false });
  if (filmStat) {
    if (!filmStat.isFile()) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_FILM', 'film.json 必须是普通文件');
    }
    const film = readFilm(dir);
    const rawKit = film?.style?.kit ?? film?.style_kit ?? film?.kit ?? null;
    if (rawKit !== null && rawKit !== undefined) {
      const kit = normalizeKit(rawKit);
      if (!kit) {
        return { ok: false, reason: 'INVALID_KIT', kit: null, message: 'film.json 中的画风套装格式无效' };
      }
      kits.push({ kit, source: 'film.json' });
    }
  }

  if (castDir) {
    const rel = String(castDir).trim();
    if (!rel || isAbsolute(rel) || rel.includes('\\') || rel.split('/').includes('..')) {
      throw new VsError(EXIT_CODES.ERROR, 'BAD_CAST_DIR', '--cast 需要片子目录内的相对路径');
    }
    const target = checkedDirectory(join(dir, rel));
    const snap = readCastSnapshotKit(target);
    if (!snap || !snap.kit) {
      return { ok: false, reason: 'MISSING_KIT', kit: null, message: `指定目录 ${rel} 未绑定画风套装` };
    }
    const filmKit = kits[0]?.kit;
    if (!filmKit) return { ok: true, kit: snap.kit, source: rel };
    const channels = snap.kit.channels.filter(channel => channelAllowedByKit(channel, filmKit));
    return { ok: true, kit: { ...snap.kit, channels }, source: rel };
  }

  const candidates = [dir];
  candidates.push(...listImmediateRealDirs(join(dir, 'cast')));
  for (const ver of preVersions(dir).sort((a, b) => a.name.localeCompare(b.name))) {
    const verDir = join(dir, ver.name);
    candidates.push(verDir);
    candidates.push(...listImmediateRealDirs(verDir));
    candidates.push(...listImmediateRealDirs(join(verDir, 'cast')));
  }

  const seen = new Set();
  for (const cand of candidates) {
    let real;
    try {
      real = realpathSync(cand);
    } catch {
      continue;
    }
    if (seen.has(real)) continue;
    seen.add(real);
    const snap = readCastSnapshotKit(cand);
    if (snap && snap.kit) {
      kits.push({ kit: snap.kit, source: toPosixRel(dir, cand) || '.' });
    }
  }

  if (kits.length === 0) {
    return { ok: false, reason: 'MISSING_KIT', kit: null, message: '片子尚未绑定画风套装' };
  }
  const firstKey = JSON.stringify({
    id: kits[0].kit.id,
    model: kits[0].kit.model,
    version: kits[0].kit.version,
    channels: [...kits[0].kit.channels].sort(),
  });
  for (const item of kits.slice(1)) {
    const key = JSON.stringify({
      id: item.kit.id,
      model: item.kit.model,
      version: item.kit.version,
      channels: [...item.kit.channels].sort(),
    });
    if (key !== firstKey) {
      return {
        ok: false,
        reason: 'KIT_CONFLICT',
        kit: null,
        message: `片子下存在多个不一致的画风套装（${kits[0].kit.id} 与 ${item.kit.id}），请先统一或用 --cast 指定组目录`,
      };
    }
  }
  return { ok: true, kit: kits[0].kit, source: kits[0].source };
}

export function channelToService(channel) {
  const clean = String(channel ?? '').trim().toLowerCase();
  if (clean === 'mivo' || clean.startsWith('mivo-')) return 'mivo';
  if (clean === 'mj-web' || clean.startsWith('mj-web-')) return 'mj-web';
  return clean;
}

export function mjWebEditVersion(channel) {
  return /^mj-web-([0-9]+(?:\.[0-9]+)*)-edit$/.exec(channel)?.[1] ?? null;
}

export function channelAllowedByKit(channel, kit) {
  const req = String(channel ?? '').trim().toLowerCase();
  if (!req || !kit || !Array.isArray(kit.channels)) return false;
  const allowed = kit.channels.map((c) => String(c).trim().toLowerCase());
  if (req === 'mivo-edit') return allowed.includes(req);
  const editVersion = mjWebEditVersion(req);
  if (editVersion) return editVersion === kit.version && allowed.includes('mj-web-' + editVersion);
  const match = /^(mivo|mj-web)(?:-([0-9]+(?:\.[0-9]+)*))?$/.exec(req);
  if (!match || (match[2] && match[2] !== kit.version)) return false;
  return allowed.includes(match[1] + '-' + kit.version);
}

function checkStandingEgress(dir, assets, service, { env, configPath, pubPath, shot = null }) {
  if (!assets.length) return { ok: true, assets: [], issues: [] };
  const issues = [];
  const normAssets = [];
  const filmPath = join(dir, 'film.json');
  const filmStat = lstatSync(filmPath, { throwIfNoEntry: false });
  if (!filmStat || !filmStat.isFile()) {
    return {
      ok: false,
      assets: [],
      issues: [
        {
          category: STANDING_CATEGORIES.NEW_EGRESS_ASSET,
          code: 'MISSING_FILM_EGRESS',
          missing: 'film.json',
          message: '缺少 film.json，无法核对已签外传白名单',
        },
      ],
    };
  }
  const film = readFilm(dir);
  let egressVerdict;
  try {
    egressVerdict = verifyGate(dir, 'egress', { env, configPath, pubPath, shot });
  } catch (err) {
    return {
      ok: false,
      assets: [],
      issues: [
        {
          category: STANDING_CATEGORIES.NEW_EGRESS_ASSET,
          code: err instanceof VsError ? err.details?.reason || err.ruleCode : 'EGRESS_UNVERIFIED',
          missing: '已签外传白名单批准',
          message: `缺少有效已签外传白名单批准：${err instanceof Error ? err.message : String(err)}`,
        },
      ],
    };
  }
  if (egressVerdict.payload?.egress_sha256 !== sha256Json(egressRules(film))) {
    return {
      ok: false,
      assets: [],
      issues: [
        {
          category: STANDING_CATEGORIES.NEW_EGRESS_ASSET,
          code: 'EGRESS_RULES_MISMATCH',
          missing: '已签外传白名单一致',
          message: '外传白名单与已签批准不一致，请重签外传白名单',
        },
      ],
    };
  }

  const allowlist = Array.isArray(film.egress_allowlist) ? film.egress_allowlist : [];
  for (const rawAsset of assets) {
    const trimmed = String(rawAsset ?? '').trim();
    const normAsset = trimmed ? toPosixRel(dir, trimmed) : '';
    if (!normAsset || normAsset === '..' || normAsset.startsWith('../') || isAbsolute(normAsset)) {
      issues.push({
        category: STANDING_CATEGORIES.NEW_EGRESS_ASSET,
        code: 'ASSET_OUTSIDE_FILM',
        missing: trimmed || '(空路径)',
        message: `素材 ${trimmed || '(空路径)'} 不在片子目录内，禁止外传`,
      });
      continue;
    }
    try {
      checkedFile(dir, normAsset);
    } catch (err) {
      issues.push({
        category: STANDING_CATEGORIES.NEW_EGRESS_ASSET,
        code: 'ASSET_INVALID_OR_SYMLINK',
        missing: normAsset,
        message: `素材 ${normAsset} 不存在、为符号链接或路径非法：${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }
    normAssets.push(normAsset);
    const lowerAsset = normAsset.toLowerCase();
    // 真人照片红线：只允许发往 mivo，且必须由唯一 refs/photos/** -> ["mivo"] 规则覆盖。
    if (globMatch('refs/photos/**', lowerAsset) || /(^|\/)refs\/photos\//.test(lowerAsset)) {
      const photoRules = allowlist.filter((rule) => rule?.pattern === 'refs/photos/**');
      const photoServices = photoRules[0]?.services?.map((s) => String(s).trim().toLowerCase()) ?? [];
      if (service !== 'mivo' || photoRules.length !== 1 || photoServices.length !== 1 || photoServices[0] !== 'mivo') {
        issues.push({
          category: STANDING_CATEGORIES.NEW_EGRESS_ASSET,
          code: 'REAL_PHOTO_EGRESS_DENIED',
          missing: normAsset,
          message: `真人照片类素材 ${normAsset} 不允许发往 ${service}`,
        });
      }
      continue;
    }

    const matched = allowlist.find(
      (rule) => rule && typeof rule.pattern === 'string' && globMatch(rule.pattern, normAsset),
    );
    const ruleServices = Array.isArray(matched?.services)
      ? matched.services.map((s) => String(s).trim().toLowerCase())
      : [];
    if (!matched || !ruleServices.includes(service)) {
      issues.push({
        category: STANDING_CATEGORIES.NEW_EGRESS_ASSET,
        code: 'ASSET_NOT_IN_WHITELIST',
        missing: normAsset,
        message: `素材 ${normAsset} 不在发往 ${service} 的已签外传白名单中`,
      });
      continue;
    }
    const deliveryToCloud = service === 'google-drive' && [
      'edit/delivery*', 'edit/delivery*/**', 'delivery/**', 'edit/master*', 'edit/master*/**',
    ].some(pattern => globMatch(pattern, lowerAsset));
    const requiredGate = deliveryToCloud ? 'g3' : matched.requires_gate || null;
    if (requiredGate) {
      const assetShot = inferAssetShot(normAsset);
      try {
        const gateRes = verifyGate(dir, requiredGate, {
          env,
          configPath,
          pubPath,
          checkScope: requiredGate === 'g3',
          shot: requiredGate === 'g3' ? null : (assetShot || shot),
        });
        if (requiredGate === 'g3') {
          if (gateRes.payload.archive === 'local') {
            issues.push({
              category: STANDING_CATEGORIES.NEW_EGRESS_ASSET,
              code: 'LOCAL_ONLY',
              missing: normAsset,
              message: '关卡 3 只批准本机归档，未批准外传',
            });
            continue;
          }
          const covered = new Set((gateRes.payload?.files || []).map((f) => f.path));
          if (!covered.has(normAsset)) {
            issues.push({
              category: STANDING_CATEGORIES.NEW_EGRESS_ASSET,
              code: 'ASSET_NOT_COVERED_BY_GATE',
              missing: normAsset,
              message: `素材 ${normAsset} 不在关卡 g3 覆盖清单中`,
            });
          }
        }
      } catch (err) {
        issues.push({
          category: STANDING_CATEGORIES.NEW_EGRESS_ASSET,
          code: 'REQUIRED_GATE_UNVERIFIED',
          missing: `${normAsset}（关卡 ${requiredGate}）`,
          message: `素材 ${normAsset} 缺少有效关卡 ${requiredGate} 签批：${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
  }

  return { ok: issues.length === 0, assets: normAssets, issues };
}

function checkStandingBudget(dir, tasks, { env, configPath, pubPath, preOnly, shot = null }) {
  const hasFilm = Boolean(lstatSync(join(dir, 'film.json'), { throwIfNoEntry: false }));
  if (hasFilm && !preOnly) {
    const balance = computeBudgetBalance(dir, { env, configPath, pubPath, shot });
    if (balance.reconciliation_errors.length > 0) {
      const first = balance.reconciliation_errors[0];
      return {
        ok: false,
        budget: null,
        issue: {
          category: STANDING_CATEGORIES.OVER_BUDGET,
          code: 'BUDGET_RECONCILIATION_ERROR',
          missing: '预算签批副本对账',
          message: `预算签批对账失败：${first.message}`,
        },
      };
    }
    if (balance.unlimited) {
      return {
        ok: true,
        budget: {
          mode: 'production-unlimited',
          used: balance.used.images,
          limit: null,
          remaining: null,
        },
        issue: null,
      };
    }
    // g1 的零额度也是明确限制。仅追加 pre_tasks 仍按开拍前额度计算。
    if (balance.approved.images > 0 || balance.verified_approvals.some(item => item.gate === 'g1')) {
      const budget = {
        mode: 'signed-budget',
        used: balance.used.images,
        limit: balance.approved.images,
        remaining: balance.remaining.images,
      };
      if (balance.remaining.images < tasks) {
        return {
          ok: false,
          budget,
          issue: {
            category: STANDING_CATEGORIES.OVER_BUDGET,
            code: 'SIGNED_BUDGET_EXCEEDED',
            missing: `本次需 ${tasks} 次，已签预算余量 ${balance.remaining.images} 次`,
            message: `本次申请 ${tasks} 次超过已签出图预算余量（已用 ${balance.used.images}/${balance.approved.images}，余 ${balance.remaining.images}）`,
          },
        };
      }
      return { ok: true, budget, issue: null };
    }
  }

  let pre;
  try {
    pre = preBudget(dir, { env, configPath, pubPath });
  } catch (err) {
    return {
      ok: false,
      budget: null,
      issue: {
        category: STANDING_CATEGORIES.OVER_BUDGET,
        code: err instanceof VsError ? err.ruleCode : 'PRE_BUDGET_ERROR',
        missing: '开拍前出图回执核算',
        message: `开拍前出图额度核对失败：${err instanceof Error ? err.message : String(err)}`,
      },
    };
  }
  const budget = { mode: 'pre', used: pre.used, limit: pre.limit, remaining: pre.remaining };
  if (pre.remaining < tasks) {
    return {
      ok: false,
      budget,
      issue: {
        category: STANDING_CATEGORIES.OVER_BUDGET,
        code: 'PRE_BUDGET_EXCEEDED',
        missing: `本次需 ${tasks} 次，开拍前额度余量 ${pre.remaining} 次`,
        message: `本次申请 ${tasks} 次超过开拍前出图额度余量（已用 ${pre.used}/${pre.limit}，余 ${pre.remaining}）`,
      },
    };
  }
  return { ok: true, budget, issue: null };
}

function checkUnknownOrderState(dir, requestKey) {
  const key = filled(requestKey) ? requestKey.trim() : null;
  const receiptStates = new Map();

  const versions = preVersions(dir).sort((a, b) => Number(a.name.slice(1)) - Number(b.name.slice(1)));
  for (const version of versions) {
    const path = join(dir, version.name, 'receipts.jsonl');
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) continue;
    if (!stat.isFile()) {
      return {
        ok: false,
        issue: {
          category: STANDING_CATEGORIES.UNKNOWN_ORDER,
          code: 'BAD_RECEIPTS',
          missing: `${version.name}/receipts.jsonl`,
          message: '出图回执必须是普通文件',
        },
      };
    }
    const text = readFileSync(path, 'utf8');
    for (const [i, line] of text.split('\n').entries()) {
      if (!line.trim()) continue;
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        return {
          ok: false,
          issue: {
            category: STANDING_CATEGORIES.UNKNOWN_ORDER,
            code: 'BAD_RECEIPT_JSON',
            missing: `${version.name}/receipts.jsonl:${i + 1}`,
            message: `${version.name}/receipts.jsonl 第 ${i + 1} 行 JSON 损坏，无法确认在途单状态`,
          },
        };
      }
      const status = typeof row?.status === 'string' ? row.status.trim() : '';
      // 只有明确拒单或查到终态才能结束等待。受理本身没有说明生成结果。
      const isResolved = status ? RESOLVED_STATUS_RE.test(status) : row?.accepted === false;

      const rKey = filled(row?.request_key)
        ? row.request_key.trim()
        : filled(row?.dedupe_key)
          ? row.dedupe_key.trim()
          : null;
      const tId =
        filled(row?.task_id) || Number.isSafeInteger(row?.task_id) ? String(row.task_id).trim() : null;
      const trackId = JSON.stringify([rKey, tId]);
      if (!isResolved) {
        receiptStates.set(trackId, {
          requestKey: rKey,
          taskId: tId,
          source: `${version.name}/receipts.jsonl`,
        });
      } else {
        for (const [entryKey, entry] of receiptStates.entries()) {
          if (
            (tId && entry.taskId === tId) ||
            (!tId && !entry.taskId && rKey && entry.requestKey === rKey)
          ) {
            receiptStates.delete(entryKey);
          }
        }
      }
    }
  }

  for (const item of receiptStates.values()) {
    const matchesKey =
      !key ||
      item.requestKey === key ||
      item.taskId === key ||
      !item.requestKey;
    if (matchesKey) {
      const label = item.requestKey || item.taskId || item.source;
      return {
        ok: false,
        issue: {
          category: STANDING_CATEGORIES.UNKNOWN_ORDER,
          code: 'UNKNOWN_RECEIPT_STATE',
          missing: label,
          message: `单据 ${label} 受理或结果状态未知，必须先查原单，不得重提`,
        },
      };
    }
  }

  const ordersPath = join(dir, 'orders.jsonl');
  if (existsSync(ordersPath)) {
    let orders;
    try {
      orders = readOrders(dir);
    } catch (err) {
      return {
        ok: false,
        issue: {
          category: STANDING_CATEGORIES.UNKNOWN_ORDER,
          code: 'BAD_ORDERS_LEDGER',
          missing: 'orders.jsonl',
          message: `orders.jsonl 不可读或损坏，无法确认在途单状态：${err instanceof Error ? err.message : String(err)}`,
        },
      };
    }
    const closedIds = new Set(
      orders
        .filter((o) => o.type === 'collect' || o.source === 'collect' || o.type === 'fail')
        .map((o) => o.order_id),
    );
    for (const o of orders) {
      if (o.type !== 'order' || closedIds.has(o.order_id)) continue;
      const status = typeof o.status === 'string' ? o.status.trim() : '';
      if (status !== '' && RESOLVED_STATUS_RE.test(status)) continue;
      if (key) {
        if (!filled(o.dedupe_key) || o.dedupe_key.trim() === key || o.order_id === key) {
          return {
            ok: false,
            issue: {
              category: STANDING_CATEGORIES.UNKNOWN_ORDER,
              code: 'PENDING_ORDER_EXISTS',
              missing: o.order_id,
              message: `单据 ${o.order_id}（去重键 ${o.dedupe_key || '缺失'}）仍在途，无法排除重复，请先查单勿重提`,
            },
          };
        }
      } else {
        return {
          ok: false,
          issue: {
            category: STANDING_CATEGORIES.UNKNOWN_ORDER,
            code: 'UNKNOWN_ORDER_STATE',
            missing: o.order_id,
            message: `存在未闭合在途单 ${o.order_id}，未提供 --request-key 无法排除同一单重提，请先查原单或传 --request-key 区分`,
          },
        };
      }
    }
  }

  return { ok: true, issue: null };
}

export function checkStanding(
  filmDir,
  { channel, assets = [], tasks = 1, requestKey = null, castDir = null, shot = null, env = process.env, configPath, pubPath } = {},
) {
  if (!filled(channel)) {
    throw new VsError(EXIT_CODES.ERROR, 'BAD_STANDING_ARGS', 'standing check 需要 --channel <mivo|mj-web>');
  }
  if (shot !== undefined && shot !== null && !filled(shot)) {
    throw new VsError(EXIT_CODES.ERROR, 'BAD_STANDING_ARGS', '--shot 必须是非空镜头号');
  }
  const taskCount = Number(tasks);
  if (
    typeof tasks === 'boolean' ||
    (typeof tasks === 'string' && !/^[1-9]\d*$/.test(tasks.trim())) ||
    !Number.isSafeInteger(taskCount) ||
    taskCount < 1
  ) {
    throw new VsError(EXIT_CODES.ERROR, 'BAD_STANDING_ARGS', '--tasks 必须是正整数');
  }

  const dir = checkedDirectory(filmDir);
  const cleanChannel = channel.trim().toLowerCase();
  const service = channelToService(cleanChannel);
  const issues = [];
  const explicitShot = filled(shot) ? shot.trim() : null;
  const inferredAssetShots = [];
  for (const rawAsset of assets) {
    const trimmed = String(rawAsset ?? '').trim();
    const normAsset = trimmed ? toPosixRel(dir, trimmed) : '';
    const assetShot = normAsset ? inferAssetShot(normAsset) : null;
    inferredAssetShots.push(assetShot);
    if (explicitShot && assetShot && assetShot !== explicitShot) {
      issues.push({
        category: STANDING_CATEGORIES.NEW_EGRESS_ASSET,
        code: 'ASSET_SHOT_MISMATCH',
        missing: normAsset,
        message: `素材 ${normAsset} 属于镜头 ${assetShot}，与指定的 --shot ${explicitShot} 不一致`,
      });
    }
  }
  const uniqueAssetShots = [...new Set(inferredAssetShots.filter(Boolean))];
  const effectiveShot =
    explicitShot ||
    (assets.length > 0 && inferredAssetShots.every(Boolean) && uniqueAssetShots.length === 1
      ? uniqueAssetShots[0]
      : null);

  // 1. 暂停检查
  let preOnly = false;
  try {
    const pauses = readPauses(dir);
    preOnly = pauses.preproduction_resumed;
    if (pauses.current && !preOnly) {
      issues.push({
        category: STANDING_CATEGORIES.PAUSED,
        code: 'FILM_PAUSED',
        missing: `片子已于 ${pauses.current.at} 暂停`,
        message: `片子当前处于暂停状态（记录人：${pauses.current.by}），恢复前不得继续制作`,
      });
    }
  } catch (err) {
    issues.push({
      category: STANDING_CATEGORIES.PAUSED,
      code: err instanceof VsError ? err.ruleCode : 'INVALID_PAUSE',
      missing: 'pauses.jsonl',
      message: `暂停记录不可读或已损坏：${err instanceof Error ? err.message : String(err)}`,
    });
  }

  // 2. 按片授权记录、撤回与意图原话依据核对
  let standingInfo = null;
  let ledger;
  try {
    ledger = readStandingLedger(dir);
  } catch (err) {
    issues.push({
      category: STANDING_CATEGORIES.MISSING_BASIS,
      code: err instanceof VsError ? err.ruleCode : 'INVALID_STANDING_LEDGER',
      missing: 'standing/ledger.jsonl',
      message: err instanceof Error ? err.message : String(err),
    });
    ledger = null;
  }

  if (ledger) {
    if (!ledger.latest) {
      issues.push({
        category: STANDING_CATEGORIES.MISSING_BASIS,
        code: 'MISSING_STANDING_RECORD',
        missing: '按片授权原话登记',
        message: '缺少按片授权原话依据，请先在意图清单登记用户授权原话并执行 standing record',
      });
    } else if (ledger.latest.type === 'revoke') {
      issues.push({
        category: STANDING_CATEGORIES.REVOKED,
        code: 'STANDING_REVOKED',
        missing: `按片授权已于 ${ledger.latest.at} 撤回`,
        message: `本片按片授权已被撤回（记录人：${ledger.latest.by}），继续前须重新取得用户授权`,
      });
    } else {
      let intentItems;
      try {
        intentItems = standingIntents(dir, ledger.entries);
      } catch (err) {
        issues.push({
          category: STANDING_CATEGORIES.MISSING_BASIS,
          code: err instanceof VsError ? err.ruleCode : 'INVALID_INTENT',
          missing: 'intent/ledger.jsonl',
          message: `意图清单不可读或损坏：${err instanceof Error ? err.message : String(err)}`,
        });
        intentItems = null;
      }
      if (intentItems) {
        const intentItem = intentItems.find((item) => item.id === ledger.latest.intent_id);
        if (!intentItem) {
          issues.push({
            category: STANDING_CATEGORIES.MISSING_BASIS,
            code: 'STANDING_INTENT_MISSING',
            missing: ledger.latest.intent_id,
            message: `意图清单中找不到登记的授权条目 ${ledger.latest.intent_id}`,
          });
        } else if (intentItem.quote !== ledger.latest.quote || intentItem.message !== ledger.latest.message) {
          issues.push({
            category: STANDING_CATEGORIES.MISSING_BASIS,
            code: 'STANDING_INTENT_MISMATCH',
            missing: ledger.latest.intent_id,
            message: `按片授权登记与意图清单条目 ${ledger.latest.intent_id} 不一致`,
          });
        } else if (intentItem.answer?.status === '用户不要了') {
          issues.push({
            category: STANDING_CATEGORIES.REVOKED,
            code: 'STANDING_INTENT_REVOKED',
            missing: ledger.latest.intent_id,
            message: `意图清单条目 ${ledger.latest.intent_id} 已标记「用户不要了」，按片授权已撤回`,
          });
        } else if (intentItem.answer?.status === '用户改了') {
          issues.push({
            category: STANDING_CATEGORIES.REVOKED,
            code: 'STANDING_INTENT_CHANGED',
            missing: ledger.latest.intent_id,
            message: `意图清单条目 ${ledger.latest.intent_id} 已标记「用户改了」，原按片授权失效，请按变更后范围重新确认并登记新授权意图`,
          });
        } else if (intentItem.staleSource) {
          issues.push({
            category: STANDING_CATEGORIES.REVOKED,
            code: 'STANDING_INTENT_PREDATES_WITHDRAWAL',
            missing: intentItem.id,
            message: '本片授权已撤回或改口，须提供此后的新消息和新授权原话',
          });
        } else {
          const lastRevokeIdx = findLatestRevokeIndex(ledger.entries, ledger.entries.length - 1);
          const lastRevoke = lastRevokeIdx >= 0 ? ledger.entries[lastRevokeIdx] : null;
          if (
            lastRevoke &&
            (wasIntentUsedBeforeIndex(ledger.entries, intentItem.id, lastRevokeIdx) ||
              Date.parse(intentItem.at) <= Date.parse(lastRevoke.at) ||
              Date.parse(ledger.latest.at) < Date.parse(lastRevoke.at))
          ) {
            issues.push({
              category: STANDING_CATEGORIES.REVOKED,
              code: 'STANDING_REUSED_AFTER_REVOKE',
              missing: ledger.latest.intent_id,
              message: `按片授权记录复用了撤回（${lastRevoke.at}）前的旧意图 ${intentItem.id}，须使用撤回后新取得的用户授权意图`,
            });
          } else {
            standingInfo = {
              intent_id: intentItem.id,
              quote: intentItem.quote,
              message: intentItem.message,
              at: ledger.latest.at,
              grant_sha256: digest(ledger.latest),
            };
          }
        }
      }
    }
  }

  // 3. 同一单状态未知不得重提
  const unknownCheck = checkUnknownOrderState(dir, requestKey);
  if (!unknownCheck.ok && unknownCheck.issue) {
    issues.push(unknownCheck.issue);
  }

  // 4. 画风套装允许通道
  let suite;
  try {
    suite = readFilmSuite(dir, { castDir });
  } catch (err) {
    suite = {
      ok: false,
      reason: err instanceof VsError ? err.ruleCode : 'INVALID_KIT',
      kit: null,
      message: err instanceof Error ? err.message : String(err),
    };
  }
  if (!suite.ok || !suite.kit) {
    issues.push({
      category: STANDING_CATEGORIES.NEW_PLATFORM,
      code: suite.reason || 'MISSING_KIT',
      missing: '画风套装',
      message: suite.message || '片子尚未绑定画风套装',
    });
  } else if (!channelAllowedByKit(cleanChannel, suite.kit)) {
    issues.push({
      category: STANDING_CATEGORIES.NEW_PLATFORM,
      code: 'CHANNEL_NOT_IN_KIT',
      missing: cleanChannel,
      message: `通道 ${cleanChannel} 不在画风套装 ${suite.kit.id} 允许的通道（${suite.kit.channels.join('、')}）内`,
    });
  }

  // 5. 已签外传白名单
  const egressCheck = checkStandingEgress(dir, assets, service, { env, configPath, pubPath, shot: effectiveShot });
  if (!egressCheck.ok) {
    issues.push(...egressCheck.issues);
  }

  // 6. 开拍前出图额度或已签预算余量
  const budgetCheck = checkStandingBudget(dir, taskCount, { env, configPath, pubPath, preOnly, shot: effectiveShot });
  if (!budgetCheck.ok && budgetCheck.issue) {
    issues.push(budgetCheck.issue);
  }

  const ok = issues.length === 0;
  return {
    ok,
    allowed: ok,
    category: ok ? null : issues[0].category,
    missing: ok ? null : issues[0].missing,
    issues,
    channel: cleanChannel,
    service,
    ...(effectiveShot ? { shot: effectiveShot } : {}),
    tasks: taskCount,
    assets: egressCheck.assets,
    kit: suite.kit,
    budget: budgetCheck.budget,
    standing: standingInfo,
  };
}
