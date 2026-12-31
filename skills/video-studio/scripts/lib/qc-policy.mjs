// 旧片验片约定（qc/policy.json）读取、签名覆盖校验、同型号主控裁定（规则 3）与手部更正（规则 4/5）。
import { createRequire } from 'node:module';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  listGateFilesInDir,
  loadVerificationPublicKey,
  safeLstat,
  verifyApprovalFile,
} from './approvals.mjs';
import { routeCandidates } from './dispatch.mjs';
import { readFilm, sha256File, toPosixRel } from './film.mjs';
import { EXIT_CODES, VsError, resolveVideoApprovalsDir } from './paths.mjs';

const seatChecks = () => createRequire(import.meta.url)('../../../approve-exec/scripts/lib/seat-check.mjs');

export const POLICY_SCHEMA = 1;
export const POLICY_REL_PATH = 'qc/policy.json';
const SHA256_RE = /^[a-f0-9]{64}$/;
const SAFE_CODENAME_RE = /^[A-Za-z0-9._-]+$/;
const VALID_HAND_CORRECTION_KINDS = new Set(['keyframe', 'video']);

function normalizeModel(name) {
  return String(name ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
}

function readbackName(model) {
  return String(model ?? '').trim().toLowerCase().split('/').at(-1);
}

function normalizePosixPath(p) {
  return String(p ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '');
}

function assertNoSymlinkAncestors(rootDir, targetAbs, label) {
  const rootReal = realpathSync(rootDir);
  let cur = dirname(targetAbs);
  while (cur && cur !== rootDir && cur.startsWith(rootDir)) {
    const st = safeLstat(cur);
    if (st && st.isSymbolicLink()) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'POLICY_INVALID', `${label} 路径经过符号链接目录：${cur}`);
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  const realTarget = realpathSync(targetAbs);
  const relReal = relative(rootReal, realTarget);
  if (!relReal || relReal.startsWith('..') || isAbsolute(relReal)) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'POLICY_INVALID', `${label} 越出片子目录`);
  }
}

export function resolveSafeFilmFile(filmDir, rawRelPath, label = '文件') {
  const dir = resolve(filmDir);
  if (typeof rawRelPath !== 'string' || !rawRelPath.trim()) {
    return { ok: false, reason: `${label}路径为空` };
  }
  const trimmed = rawRelPath.trim();
  if (trimmed.includes('\0') || isAbsolute(trimmed)) {
    return { ok: false, reason: `${label}路径必须是片子目录内相对路径：${trimmed}` };
  }
  const abs = resolve(dir, trimmed);
  const rel = toPosixRel(dir, abs);
  if (!rel || rel === '.' || rel.startsWith('..')) {
    return { ok: false, reason: `${label}路径越出片子目录：${trimmed}` };
  }
  const st = safeLstat(abs);
  if (!st) {
    return { ok: false, reason: `${label}不存在：${rel}` };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return { ok: false, reason: `${label}不允许是符号链接或目录：${rel}` };
  }
  try {
    assertNoSymlinkAncestors(dir, abs, label);
  } catch (err) {
    return { ok: false, reason: err.message };
  }
  return { ok: true, abs, rel };
}

function parseShotList(raw, fieldName) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'POLICY_INVALID', `qc/policy.json 的 ${fieldName} 必须是字符串数组`);
  }
  const out = [];
  const seen = new Set();
  for (let i = 0; i < raw.length; i += 1) {
    if (typeof raw[i] !== 'string' || !raw[i].trim()) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'POLICY_INVALID',
        `qc/policy.json 的 ${fieldName}[${i}] 必须是非空镜头号字符串`,
      );
    }
    const id = raw[i].trim();
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function verifyLatestScopeCoversPolicy(dir, policySha, { env = process.env, configPath, pubPath } = {}) {
  try {
    loadVerificationPublicKey({ env, pubPath });
  } catch (err) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'POLICY_NOT_COVERED',
      `qc/policy.json 存在但无法校验改范围批准签名：${err.message}`,
      { reason: err instanceof VsError ? err.ruleCode : 'MISSING_PUBLIC_KEY' },
    );
  }

  const film = readFilm(dir);
  const codename = String(film?.codename || '').trim();
  if (!codename || !SAFE_CODENAME_RE.test(codename) || codename === '.' || codename === '..') {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'POLICY_NOT_COVERED', 'film.json 缺少合法 codename，无法校验改范围批准');
  }

  let replicaFilmDir;
  try {
    replicaFilmDir = join(resolveVideoApprovalsDir({ env, configPath }), codename);
  } catch (err) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'POLICY_NOT_COVERED',
      `未配置批准副本目录，无法核对 qc/policy.json 的改范围批准：${err.message}`,
      { reason: 'REPLICA_MISMATCH' },
    );
  }

  const files = listGateFilesInDir(join(dir, 'approvals'), 'scope');
  const replicaFiles = existsSync(replicaFilmDir)
    ? listGateFilesInDir(replicaFilmDir, 'scope', { includeLoose: true })
    : [];
  const filmMax = files.length > 0 ? files[files.length - 1].version : 0;
  const replicaMax = replicaFiles.length > 0 ? replicaFiles[replicaFiles.length - 1].version : 0;

  if (replicaMax > filmMax) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'POLICY_NOT_COVERED',
      `批准副本目录存在更新版本的改范围批准（scope-v${replicaMax}.json），片子侧缺失，禁止回滚`,
      { reason: 'REPLICA_MISMATCH' },
    );
  }
  if (files.length === 0) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'POLICY_NOT_COVERED',
      'qc/policy.json 存在，但没有验签通过的改范围批准（approvals/scope-v*.json）覆盖它',
      { reason: 'APPROVAL_FILE_MISSING' },
    );
  }

  const filmByVersion = new Map(files.map((f) => [f.version, f]));
  const versions = [
    ...new Set([...filmByVersion.keys(), ...replicaFiles.filter((f) => f.strict).map((f) => f.version)]),
  ].sort((a, b) => b - a);

  for (const version of versions) {
    const file = filmByVersion.get(version);
    if (!file) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'POLICY_NOT_COVERED',
        `批准副本目录存在 scope-v${version}.json，但片子 approvals/ 下缺失`,
        { reason: 'REPLICA_MISMATCH' },
      );
    }
    const common = {
      gate: 'scope',
      env,
      configPath,
      pubPath,
      checkScope: false,
      scopeCoverage: false,
      allowOlderVersion: version !== filmMax,
    };
    let base;
    try {
      base = verifyApprovalFile(dir, file.path, {
        ...common,
        allowNonPass: true,
        checkCoveredFiles: false,
      });
    } catch (err) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'POLICY_NOT_COVERED',
        `改范围批准 ${toPosixRel(dir, file.path)} 验签不通过，qc/policy.json 未被有效签名覆盖：${err.message}`,
        { approval_file: toPosixRel(dir, file.path), reason: err instanceof VsError ? err.details?.reason || err.ruleCode : 'VERIFY_FAILED' },
      );
    }
    if (base.payload.decision !== 'pass') {
      continue;
    }

    const coveredFiles = Array.isArray(base.payload.files) ? base.payload.files : [];
    const entry = coveredFiles.find((item) => normalizePosixPath(item?.path) === POLICY_REL_PATH);
    if (!entry) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'POLICY_NOT_COVERED',
        `qc/policy.json 未列入最新一份改范围批准（${base.approval_file}）的签名覆盖清单，须先送签覆盖`,
        { approval_file: base.approval_file, reason: 'FILE_NOT_COVERED' },
      );
    }
    const expectedSha = String(entry.sha256 || '').trim().toLowerCase();
    if (expectedSha !== policySha) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'POLICY_FINGERPRINT_MISMATCH',
        `qc/policy.json 在改范围批准（${base.approval_file}）签名后已被修改（批准指纹 ${expectedSha}，当前 ${policySha}），须重新送签`,
        { approval_file: base.approval_file, expected_sha256: expectedSha, actual_sha256: policySha },
      );
    }

    try {
      verifyApprovalFile(dir, file.path, {
        ...common,
        allowNonPass: false,
        checkCoveredFiles: true,
      });
    } catch (err) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'POLICY_FINGERPRINT_MISMATCH',
        `改范围批准（${base.approval_file}）覆盖文件校验失败：${err.message}`,
        { approval_file: base.approval_file, reason: err instanceof VsError ? err.details?.reason || err.ruleCode : 'FINGERPRINT_MISMATCH' },
      );
    }

    return {
      approval_file: base.approval_file,
      approval_version: base.version,
    };
  }

  throw new VsError(
    EXIT_CODES.CHECK_FAILED,
    'POLICY_NOT_COVERED',
    'qc/policy.json 存在，但没有决定为 pass 的改范围批准覆盖它',
    { reason: 'DECISION_NOT_PASS' },
  );
}

// 读取并校验片子目录下的 qc/policy.json：
// - 文件不存在：返回 null（行为与改动前完全一致）
// - 文件存在但格式非法、是软链，或未被最新一份验签通过的改范围批准覆盖（或签后被改）：直接抛出 VsError（退出码 2）
export function loadQcPolicy(filmDir, { env = process.env, configPath, pubPath } = {}) {
  const dir = resolve(filmDir);
  const qcDir = join(dir, 'qc');
  const qcStat = safeLstat(qcDir);
  if (!qcStat) return null;
  if (qcStat.isSymbolicLink()) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'POLICY_INVALID', 'qc 目录不允许为符号链接');
  }
  const policyAbs = join(qcDir, 'policy.json');
  const st = safeLstat(policyAbs);
  if (!st) return null;
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'POLICY_INVALID', 'qc/policy.json 不允许为符号链接或非普通文件');
  }
  assertNoSymlinkAncestors(dir, policyAbs, 'qc/policy.json');

  let doc;
  try {
    doc = JSON.parse(readFileSync(policyAbs, 'utf8'));
  } catch (err) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'POLICY_INVALID', `qc/policy.json 不是合法 JSON：${err.message}`);
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || doc.schema !== POLICY_SCHEMA) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'POLICY_INVALID', `qc/policy.json 必须是 JSON 对象且 schema 等于 ${POLICY_SCHEMA}`);
  }

  const dualQcShots = parseShotList(doc.dual_qc_shots, 'dual_qc_shots');
  const sameModelArbiterShots = parseShotList(doc.same_model_arbiter_shots, 'same_model_arbiter_shots');
  const handCorrectionShots = parseShotList(doc.hand_correction_shots, 'hand_correction_shots');

  const policySha = sha256File(policyAbs).toLowerCase();
  const coverage = verifyLatestScopeCoversPolicy(dir, policySha, { env, configPath, pubPath });

  return {
    path: policyAbs,
    relPath: POLICY_REL_PATH,
    sha256: policySha,
    approval_file: coverage.approval_file,
    approval_version: coverage.approval_version,
    dual_qc_shots: dualQcShots,
    same_model_arbiter_shots: sameModelArbiterShots,
    hand_correction_shots: handCorrectionShots,
  };
}

export function readAndVerifyArbiterFile(
  filmDir,
  { arbiterPath, arbiterSha256, shotId, attempt, packId } = {},
) {
  if (typeof arbiterPath !== 'string' || !arbiterPath.trim()) {
    return { ok: false, reason: '缺少主控裁定文件' };
  }
  const expectedSha = typeof arbiterSha256 === 'string' ? arbiterSha256.trim().toLowerCase() : '';
  if (!SHA256_RE.test(expectedSha)) {
    return { ok: false, reason: '缺少合法的主控裁定文件指纹（64 位十六进制 sha256）' };
  }
  const resolved = resolveSafeFilmFile(filmDir, arbiterPath, '主控裁定文件');
  if (!resolved.ok) {
    return { ok: false, reason: resolved.reason };
  }
  const actualSha = sha256File(resolved.abs).toLowerCase();
  if (actualSha !== expectedSha) {
    return { ok: false, reason: `主控裁定文件指纹不一致（期望 ${expectedSha}，实际 ${actualSha}）` };
  }
  let doc;
  try {
    doc = JSON.parse(readFileSync(resolved.abs, 'utf8'));
  } catch (err) {
    return { ok: false, reason: `主控裁定文件不是合法 JSON：${err.message}` };
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || doc.schema !== 1) {
    return { ok: false, reason: '主控裁定文件缺少 schema: 1' };
  }
  if (String(doc.pack_id || '').trim() !== String(packId || '').trim()) {
    return { ok: false, reason: `主控裁定文件包号（${String(doc.pack_id || '')}）与当前题包（${packId}）不一致` };
  }
  if (String(doc.shot || '').trim() !== String(shotId || '').trim()) {
    return { ok: false, reason: `主控裁定文件镜头号（${String(doc.shot || '')}）与当前镜头（${shotId}）不一致` };
  }
  if (doc.attempt !== undefined && Number(doc.attempt) !== Number(attempt)) {
    return { ok: false, reason: `主控裁定文件尝试号（${doc.attempt}）与当前尝试（${attempt}）不一致` };
  }
  if (doc.verdict !== 'pass') {
    return { ok: false, reason: `主控裁定结论不是 pass（实际：${String(doc.verdict || '')}）` };
  }
  return {
    ok: true,
    file: resolved.rel,
    sha256: actualSha,
    verdict: doc.verdict,
    data: doc,
  };
}

function extractTwoQcDigests(digests) {
  if (!digests || typeof digests !== 'object') return { dA: null, dB: null };
  const rawB = digests.qc_b ?? digests['qc-b'];
  if (Array.isArray(rawB)) {
    return { dA: rawB[0] || null, dB: rawB[1] || null };
  }
  return { dA: digests.qc || null, dB: rawB || null };
}

function recordSessionId(rec) {
  return rec?.crew?.qc_b?.session_id || rec?.crew?.qc?.session_id || null;
}

function recordCrewSeat(rec) {
  return rec?.crew?.qc_b || rec?.crew?.qc || null;
}

// 规则 3：两位验片员读回同一型号时，同时满足全部条件才能由独立主控裁定放行，缺一样照旧 needs_human。
// 支持两份卷分别为 video-qc + video-qc-b，或两份均按真实路由登记为 video-qc-b（两个不同会话）。
export function evaluateSameModelArbiter({
  filmDir,
  policy,
  shotId,
  attempt,
  packId,
  recA,
  recB,
  digests,
  arbiterPath,
  arbiterSha256,
} = {}) {
  if (!policy || !policy.same_model_arbiter_shots.includes(shotId)) {
    return { ok: false, reason: '该镜头未列入已签名 qc/policy.json 的 same_model_arbiter_shots' };
  }
  if (!recA?.valid || !recB?.valid) {
    return { ok: false, reason: '两份验片报告必须均有效' };
  }
  const checked = checkSameModelCrew(recA, recB, digests);
  if (!checked.ok) return checked;

  const arbiter = readAndVerifyArbiterFile(filmDir, {
    arbiterPath,
    arbiterSha256,
    shotId,
    attempt,
    packId,
  });
  if (!arbiter.ok) {
    return { ok: false, reason: arbiter.reason };
  }

  return {
    ok: true,
    record: {
      policy_file: policy.relPath,
      policy_sha256: policy.sha256,
      approval_file: policy.approval_file,
      arbiter_file: arbiter.file,
      arbiter_sha256: arbiter.sha256,
      pack_id: packId,
      verdict: arbiter.verdict,
      crew: checked.crew,
    },
  };
}

function checkSameModelCrew(recA, recB, digests) {
  if (!digests || typeof digests !== 'object') {
    return { ok: false, reason: '缺少制作、两位验片员和主控的真实会话回执' };
  }

  const makeDigest = digests.make;
  let { dA: qcDigest, dB: qcBDigest } = extractTwoQcDigests(digests);
  const leadDigest = digests.lead;
  if (!makeDigest || !qcDigest || !qcBDigest || !leadDigest) {
    const missing = [
      !makeDigest && 'make',
      !qcDigest && 'qc',
      !qcBDigest && 'qc_b',
      !leadDigest && 'lead',
    ].filter(Boolean);
    return { ok: false, reason: `缺少真实会话回执：${missing.join('、')}` };
  }

  // 参与规则 3 的两份卷必须各自带真实会话回执登记（记录里含 crew 会话），且来自不同会话
  const recASid = recordSessionId(recA);
  const recBSid = recordSessionId(recB);
  if (!recASid || !recBSid) {
    return { ok: false, reason: '参与同型号主控裁定的两份验片报告必须各自带真实会话回执（--digests）登记' };
  }
  if (recASid === recBSid) {
    return { ok: false, reason: '两份验片报告登记自同一会话，不能算两份独立验片' };
  }
  if (recA.route === 'video-qc-b' && recB.route === 'video-qc-b') {
    if (
      (qcBDigest.session_id === recASid && qcDigest.session_id !== recASid) ||
      (qcDigest.session_id === recBSid && qcBDigest.session_id !== recBSid)
    ) {
      [qcDigest, qcBDigest] = [qcBDigest, qcDigest];
    }
  }

  const { digestRoute, assertIndependent } = seatChecks();
  let makeRoute;
  let qcRoute;
  let qcBRoute;
  let leadRoute;
  try {
    makeRoute = digestRoute(JSON.stringify(makeDigest), '制作', recA.crew?.make?.session_id || recB.crew?.make?.session_id);
    qcRoute = digestRoute(JSON.stringify(qcDigest), '首位验片员', recASid);
    qcBRoute = digestRoute(JSON.stringify(qcBDigest), '第二位验片员', recBSid);
    leadRoute = digestRoute(JSON.stringify(leadDigest), '主控', recA.crew?.lead?.session_id || recB.crew?.lead?.session_id);
  } catch (err) {
    return { ok: false, reason: err.message };
  }

  const checkAllowedRoute = (routeId, actual, label) => {
    const allowed = routeCandidates(routeId);
    if (allowed.length > 0 && !allowed.some((c) => c.model === actual.model && c.harness === actual.harness)) {
      return `${label}（${actual.model}@${actual.harness}）不在路由 ${routeId} 允许候选内`;
    }
    return null;
  };
  const routeAllowErr =
    checkAllowedRoute(recA.route, qcRoute, '首位验片员') ||
    checkAllowedRoute(recB.route, qcBRoute, '第二位验片员');
  if (routeAllowErr) {
    return { ok: false, reason: routeAllowErr };
  }

  const checkExpectedRoute = (expected, actual, label) => {
    if (!expected) return null;
    if (expected.model !== actual.model || expected.harness !== actual.harness) {
      return `${label}会话已换模型或运行框架，请重新验片`;
    }
    return null;
  };
  const routeChangeErr =
    checkExpectedRoute(recA.crew?.make, makeRoute, '制作') ||
    checkExpectedRoute(recB.crew?.make, makeRoute, '制作') ||
    checkExpectedRoute(recordCrewSeat(recA), qcRoute, '首位验片员') ||
    checkExpectedRoute(recordCrewSeat(recB), qcBRoute, '第二位验片员');
  if (routeChangeErr) {
    return { ok: false, reason: routeChangeErr };
  }

  if (normalizeModel(qcRoute.model) !== normalizeModel(readbackName(recA.model_readback))) {
    return { ok: false, reason: `首位验片员回执模型（${qcRoute.model}）与报告读回（${recA.model_readback}）不一致` };
  }
  if (normalizeModel(qcBRoute.model) !== normalizeModel(readbackName(recB.model_readback))) {
    return { ok: false, reason: `第二位验片员回执模型（${qcBRoute.model}）与报告读回（${recB.model_readback}）不一致` };
  }

  const makeSid = String(makeDigest.session_id).trim();
  const qcSid = String(qcDigest.session_id).trim();
  const qcBSid = String(qcBDigest.session_id).trim();
  const leadSid = String(leadDigest.session_id).trim();
  if (qcSid === qcBSid) {
    return { ok: false, reason: '两份验片报告来自同一会话，不满足双独立会话要求' };
  }
  if (new Set([makeSid, qcSid, qcBSid, leadSid]).size < 4) {
    return { ok: false, reason: '制作、两位验片员与主控必须是四个不同会话' };
  }

  try {
    assertIndependent(makeRoute, qcRoute);
    assertIndependent(makeRoute, qcBRoute);
    assertIndependent(makeRoute, leadRoute);
    assertIndependent(qcRoute, leadRoute);
    assertIndependent(qcBRoute, leadRoute);
  } catch (err) {
    return { ok: false, reason: `独立性检查未通过：${err.message}` };
  }

  return {
    ok: true,
    qcDigests: [qcDigest, qcBDigest],
    crew: {
      make: { ...makeRoute, session_id: makeSid },
      qc: { ...qcRoute, session_id: qcSid },
      qc_b: { ...qcBRoute, session_id: qcBSid },
      lead: { ...leadRoute, session_id: leadSid },
    },
  };
}

function parseReasonedList(raw, label) {
  if (!Array.isArray(raw)) {
    return { ok: false, reason: `${label} 必须是数组` };
  }
  const byId = new Map();
  const list = [];
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return { ok: false, reason: `${label}[${i}] 必须是对象` };
    }
    const id = typeof entry.id === 'string' ? entry.id.trim() : '';
    const reason = typeof entry.reason === 'string' ? entry.reason.trim() : '';
    if (!id || !reason) {
      return { ok: false, reason: `${label}[${i}] 必须包含非空 id 和 reason` };
    }
    if (byId.has(id)) {
      return { ok: false, reason: `${label} 存在重复 id：${id}` };
    }
    const clean = { id, reason };
    if (Object.hasOwn(entry, 'misread')) {
      if (!['left_right', 'near_far'].includes(entry.misread)) {
        return { ok: false, reason: `${label} 条目 ${id} 的 misread 无效` };
      }
      clean.misread = entry.misread;
    }
    byId.set(id, clean);
    list.push(clean);
  }
  return { ok: true, byId, list };
}

// film.* 通常归入画风类，不能从归类或答卷备注猜测铁律原文。
function propRuleIds(filmDir, key, packId) {
  try {
    const file = resolveSafeFilmFile(filmDir, join(key.pack_dir, 'questions.json'), '原题包');
    if (!file.ok || key.pack_id !== packId || sha256File(file.abs) !== key.questions_sha256) return new Set();
    const pack = JSON.parse(readFileSync(file.abs, 'utf8'));
    if (pack.pack_id !== packId) return new Set();
    return new Set(pack.questions.filter((q) =>
      q.source === key.question_sources?.[q.id] && q.source?.startsWith('film.iron_rule.') &&
      typeof q.question === 'string' && q.question.includes('道具')
    ).map((q) => q.id));
  } catch {
    return new Set();
  }
}

function readAndVerifyHandRecord(filmDir, { handRecordPath, handRecordSha256, shotId, attempt, packId, requiredItemIds, sideIds }) {
  if (typeof handRecordPath !== 'string' || !handRecordPath.trim()) {
    return { ok: false, reason: '缺少独立手部记录文件' };
  }
  const expectedSha = typeof handRecordSha256 === 'string' ? handRecordSha256.trim().toLowerCase() : '';
  if (!SHA256_RE.test(expectedSha)) {
    return { ok: false, reason: '缺少合法的独立手部记录指纹（64 位十六进制 sha256）' };
  }
  const resolved = resolveSafeFilmFile(filmDir, handRecordPath, '独立手部记录文件');
  if (!resolved.ok) {
    return { ok: false, reason: resolved.reason };
  }
  const actualSha = sha256File(resolved.abs).toLowerCase();
  if (actualSha !== expectedSha) {
    return { ok: false, reason: `独立手部记录文件指纹不一致（期望 ${expectedSha}，实际 ${actualSha}）` };
  }
  let doc;
  try {
    doc = JSON.parse(readFileSync(resolved.abs, 'utf8'));
  } catch (err) {
    return { ok: false, reason: `独立手部记录文件不是合法 JSON：${err.message}` };
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || doc.schema !== 1) {
    return { ok: false, reason: '独立手部记录文件缺少 schema: 1' };
  }
  if (String(doc.shot || '').trim() !== String(shotId || '').trim()) {
    return { ok: false, reason: `独立手部记录镜头号（${String(doc.shot || '')}）与当前镜头（${shotId}）不一致` };
  }
  if (doc.attempt !== undefined && Number(doc.attempt) !== Number(attempt)) {
    return { ok: false, reason: `独立手部记录尝试号（${doc.attempt}）与当前尝试（${attempt}）不一致` };
  }
  if (String(doc.pack_id || '').trim() !== String(packId || '').trim()) {
    return { ok: false, reason: `独立手部记录包号（${String(doc.pack_id || '')}）与当前题包（${packId}）不一致` };
  }
  const sessionId = typeof doc.session_id === 'string' ? doc.session_id.trim() : '';
  if (!sessionId) {
    return { ok: false, reason: '独立手部记录缺少 session_id' };
  }
  if (doc.verdict !== 'pass') {
    return { ok: false, reason: `独立手部记录结论不是 pass（实际：${String(doc.verdict || '')}）` };
  }
  if (!Array.isArray(doc.items) || doc.items.length === 0) {
    return { ok: false, reason: '独立手部记录缺少逐条目核查 items' };
  }
  const itemPassMap = new Map();
  for (const it of doc.items) {
    if (!it || typeof it !== 'object' || typeof it.id !== 'string' || !it.id.trim()) {
      return { ok: false, reason: '独立手部记录 items 条目格式无效' };
    }
    const id = it.id.trim();
    if (sideIds.has(id) && (itemPassMap.has(id) || !['left', 'right'].includes(it.arm) || !['left', 'right'].includes(it.hand))) {
      return { ok: false, reason: '独立手部记录须逐条唯一注明所接手臂 arm 与左右手 hand' };
    }
    itemPassMap.set(id, it.pass === true);
  }
  for (const reqId of requiredItemIds) {
    if (itemPassMap.get(reqId) !== true) {
      return { ok: false, reason: `独立手部记录未确认条目 ${reqId} 手部通过` };
    }
  }
  return {
    ok: true,
    file: resolved.rel,
    sha256: actualSha,
    session_id: sessionId,
    data: doc,
  };
}

// 规则 4 & 5：旧片手部更正（静帧与视频都可用，新片不可用；不能更正对照格、非手部缺陷或程序缺陷）。
export function evaluateHandCorrection({
  key,
  filmDir,
  modern,
  policy,
  shotId,
  attempt,
  kind,
  packId,
  record,
  visionFileAbs,
  routeDefects,
  requiredRoutes = ['video-qc'],
  digests,
  allRecords = [],
  program,
  programVisionResolved = false,
  correctionSpec,
} = {}) {
  if (modern) return { ok: false, reason: '新片不支持手部更正' };
  if (!VALID_HAND_CORRECTION_KINDS.has(kind)) {
    return { ok: false, reason: `手部更正只用于静帧和视频（当前 kind=${kind}）` };
  }
  if (!policy || !policy.hand_correction_shots.includes(shotId)) {
    return { ok: false, reason: '该镜头未列入已签名 qc/policy.json 的 hand_correction_shots' };
  }
  if (!record?.valid || record.canary !== 'caught' || record.codes_ok !== true) {
    return { ok: false, reason: '原卷本身无效（对照格、编号或独立性未通过），不能手部更正' };
  }
  if (!Array.isArray(routeDefects) || routeDefects.length === 0) {
    return { ok: false, reason: '该卷没有需要更正的缺陷' };
  }
  if (!correctionSpec || typeof correctionSpec !== 'object') {
    return { ok: false, reason: '未提供手部更正裁定参数' };
  }

  // （5）程序检查必须存在且已校准、不能有 event 以外的缺陷；
  // 只有 event 且已校准时允许手部更正（不放行 pass，整份报告仍因程序检查 auto_pass !== true 记 needs_human）；
  // 其余情况照旧要求 pass === true 且自动放行（或看图确认题已解决），pass === false 且无缺陷照旧拒收。
  const pData = program?.data;
  if (!pData || typeof pData !== 'object') {
    return { ok: false, reason: '程序检查缺失 program.json，不能手部更正' };
  }
  const checkEntries =
    pData.checks && typeof pData.checks === 'object' && !Array.isArray(pData.checks)
      ? Object.entries(pData.checks)
      : [];
  const uncalibrated =
    pData.uncalibrated === true ||
    pData.calibration === 'uncalibrated' ||
    (Array.isArray(pData.uncalibrated_items) && pData.uncalibrated_items.length > 0) ||
    checkEntries.some(([, c]) => c && typeof c === 'object' && (c.uncalibrated === true || c.calibration === 'uncalibrated'));
  if (uncalibrated) {
    return { ok: false, reason: '程序检查存在未校准项，不能手部更正' };
  }
  const programDefects = Array.isArray(pData.defects) ? pData.defects : [];
  const hasNonEventDefect = programDefects.some((d) => !d || d.type !== 'event');
  if (hasNonEventDefect) {
    return { ok: false, reason: '程序检查存在缺陷，手部更正不能覆盖' };
  }
  const onlyEventDefects = programDefects.length > 0 && programDefects.every((d) => d && d.type === 'event');
  if (onlyEventDefects) {
    if (pData.auto_pass === true || programVisionResolved) {
      return { ok: false, reason: '程序检查包含 event 却标记为自动放行，不能手部更正' };
    }
    const badCheck = checkEntries.find(
      ([k, c]) => k !== 'event' && c && typeof c === 'object' && (c.pass === false || c.auto_pass === false),
    );
    if (badCheck) {
      return { ok: false, reason: `程序检查项 ${badCheck[0]} 未通过或未自动放行，不能手部更正` };
    }
    if (Array.isArray(pData.vision_questions) && pData.vision_questions.length > 0) {
      return { ok: false, reason: '程序检查除 event 外还存在未确认的看图题目，不能手部更正' };
    }
  } else {
    if (pData.pass !== true) {
      return { ok: false, reason: '程序检查未通过或未列出仅含 event 的缺陷，不能手部更正' };
    }
    if (pData.auto_pass !== true && !programVisionResolved) {
      return { ok: false, reason: '程序检查未自动放行，不能手部更正' };
    }
  }

  // （2）除对照格外，本卷条目报的缺陷必须全部是 hands_count；
  // 答「不满足」的题只允许 hands_count 或连带答不过的镜头契约题（shot_contract）：
  // 镜头契约题仅在已有条目报 hands_count、且题涉及的非对照条目全部在手部缺陷条目中时才允许随手部更正。
  const sideIds = new Set();
  const sideQuestions = new Set();
  let propRules;
  const itemDefects = [];
  const questionDefects = [];
  for (const d of routeDefects) {
    if (!d || typeof d !== 'object') {
      return { ok: false, reason: '原卷包含无效缺陷记录，不能手部更正' };
    }
    if (d.item && !d.question) {
      if (['props_continuity', 'spatial'].includes(d.type)) {
        sideIds.add(d.item);
      } else if (d.type !== 'hands_count') {
        return { ok: false, reason: `原卷包含非手部缺陷（${d.type}），手部更正只能更正 hands_count` };
      }
      itemDefects.push(d);
    } else if (d.question && !d.item) {
      if (d.type !== 'hands_count' && d.type !== 'shot_contract') {
        if (d.type !== 'props_continuity') {
          propRules ??= propRuleIds(filmDir, key, packId);
          if (!propRules.has(d.question)) return { ok: false, reason: '原卷包含非手部缺陷题目' };
        }
        sideQuestions.add(d.question);
      }
      questionDefects.push(d);
    } else {
      return { ok: false, reason: `原卷包含非手部缺陷（${d.type || 'unknown'}），手部更正只能更正 hands_count` };
    }
  }

  const defectItemIds = new Set(itemDefects.map((d) => d.item));
  const hasShotContractQuestion = questionDefects.some((qd) => qd.type === 'shot_contract');
  if (sideQuestions.size && !defectItemIds.size) return { ok: false, reason: '道具题不能单独更正' };
  if (hasShotContractQuestion && defectItemIds.size === 0) {
    return { ok: false, reason: '没有任何条目报手部缺陷（hands_count），镜头契约题（shot_contract）不能单独走手部更正' };
  }
  if (defectItemIds.size === 0) {
    // 只有 hands_count 题目答不过而条目没报手部缺陷时，从题目涉及的非对照条目收集
    for (const qd of questionDefects) {
      if (!Array.isArray(qd.items) || qd.items.length === 0) {
        return { ok: false, reason: `题目 ${qd.question} 未指明受影响的非对照条目，无法确认仅涉及手部条目` };
      }
      for (const id of qd.items) defectItemIds.add(id);
    }
  } else {
    // 规则 4(2) & #534：答「不满足」的题（hands_count 或 shot_contract），涉及的非对照条目必须全部是这些手部缺陷条目
    for (const qd of questionDefects) {
      if (!Array.isArray(qd.items) || qd.items.length === 0) {
        return { ok: false, reason: `题目 ${qd.question} 未指明受影响的非对照条目，无法确认仅涉及已更正条目` };
      }
      for (const id of qd.items) {
        if (!defectItemIds.has(id)) {
          return { ok: false, reason: `题目 ${qd.question} 涉及的条目 ${id} 不在手部缺陷条目中` };
        }
      }
    }
  }

  // 校验更正裁定文件与指纹
  const { correctionFile, correctionSha256, handRecordFile, handRecordSha256 } = correctionSpec;
  if (typeof correctionFile !== 'string' || !correctionFile.trim()) {
    return { ok: false, reason: '缺少手部更正裁定文件（--hand-correction）' };
  }
  const expectedCorrSha = typeof correctionSha256 === 'string' ? correctionSha256.trim().toLowerCase() : '';
  if (!SHA256_RE.test(expectedCorrSha)) {
    return { ok: false, reason: '缺少合法的手部更正裁定指纹（--hand-correction-sha256）' };
  }
  const resolvedCorr = resolveSafeFilmFile(filmDir, correctionFile, '手部更正裁定文件');
  if (!resolvedCorr.ok) {
    return { ok: false, reason: resolvedCorr.reason };
  }
  const actualCorrSha = sha256File(resolvedCorr.abs).toLowerCase();
  if (actualCorrSha !== expectedCorrSha) {
    return { ok: false, reason: `手部更正裁定文件指纹不一致（期望 ${expectedCorrSha}，实际 ${actualCorrSha}）` };
  }

  let corr;
  try {
    corr = JSON.parse(readFileSync(resolvedCorr.abs, 'utf8'));
  } catch (err) {
    return { ok: false, reason: `手部更正裁定文件不是合法 JSON：${err.message}` };
  }
  if (!corr || typeof corr !== 'object' || Array.isArray(corr) || corr.schema !== 1) {
    return { ok: false, reason: '手部更正裁定文件缺少 schema: 1' };
  }
  if (String(corr.shot || '').trim() !== String(shotId || '').trim()) {
    return { ok: false, reason: `手部更正裁定镜头号（${String(corr.shot || '')}）与当前镜头（${shotId}）不一致` };
  }
  if (corr.attempt !== undefined && Number(corr.attempt) !== Number(attempt)) {
    return { ok: false, reason: `手部更正裁定尝试号（${corr.attempt}）与当前尝试（${attempt}）不一致` };
  }
  if (String(corr.pack_id || '').trim() !== String(packId || '').trim()) {
    return { ok: false, reason: `手部更正裁定包号（${String(corr.pack_id || '')}）与当前题包（${packId}）不一致` };
  }

  // （3）核对原卷指纹（同时比对 vision-records 记的 sha256 和磁盘上的原卷文件）
  const actualVisionSha = sha256File(visionFileAbs).toLowerCase();
  const recordedVisionSha = String(record.sha256 || '').trim().toLowerCase();
  if (recordedVisionSha && recordedVisionSha !== actualVisionSha) {
    return { ok: false, reason: '原卷磁盘文件指纹与登记记录不一致（原卷不得修改）' };
  }
  const corrVisionSha = String(corr.vision_sha256 || '').trim().toLowerCase();
  if (!SHA256_RE.test(corrVisionSha) || corrVisionSha !== actualVisionSha) {
    return { ok: false, reason: `手部更正裁定的原卷指纹（${corrVisionSha || '空'}）与当前原卷（${actualVisionSha}）不一致` };
  }

  // （3）校验更正条目和题号齐全、每处写明原因
  const parsedItems = parseReasonedList(corr.items, '更正裁定 items');
  if (!parsedItems.ok) return parsedItems;
  for (const id of defectItemIds) {
    if (!parsedItems.byId.has(id)) {
      return { ok: false, reason: `更正裁定漏写手部缺陷条目：${id}` };
    }
  }
  const parsedQuestions =
    corr.questions === undefined
      ? { ok: true, byId: new Map(), list: [] }
      : parseReasonedList(corr.questions, '更正裁定 questions');
  if (!parsedQuestions.ok) return parsedQuestions;
  for (const qd of questionDefects) {
    if (!parsedQuestions.byId.has(qd.question)) {
      return { ok: false, reason: `更正裁定漏写答「不满足」的题号：${qd.question}` };
    }
  }

  for (const id of sideIds) {
    if (!parsedItems.byId.get(id)?.misread) return { ok: false, reason: '道具或空间条目缺少 misread' };
  }
  for (const id of sideQuestions) {
    if (!parsedQuestions.byId.get(id)?.misread) return { ok: false, reason: '道具题缺少 misread' };
  }

  // （4）校验独立手部记录文件及指纹（参数与裁定文件须一致）
  const corrHandFile = normalizePosixPath(corr.hand_record_file);
  const argHandFile = normalizePosixPath(handRecordFile);
  if (!corrHandFile || !argHandFile || corrHandFile !== argHandFile) {
    return { ok: false, reason: `更正裁定引用的手部记录路径（${corrHandFile || '空'}）与参数（${argHandFile || '空'}）不一致` };
  }
  const corrHandSha = String(corr.hand_record_sha256 || '').trim().toLowerCase();
  const argHandSha = String(handRecordSha256 || '').trim().toLowerCase();
  if (!SHA256_RE.test(corrHandSha) || !SHA256_RE.test(argHandSha) || corrHandSha !== argHandSha) {
    return { ok: false, reason: '更正裁定引用的手部记录指纹与参数不一致或格式无效' };
  }
  const handRecord = readAndVerifyHandRecord(filmDir, {
    handRecordPath: argHandFile,
    handRecordSha256: argHandSha,
    shotId,
    attempt,
    packId,
    requiredItemIds: [...defectItemIds],
    sideIds,
  });
  if (!handRecord.ok) {
    return { ok: false, reason: handRecord.reason };
  }

  // （1）&（4）校验真实会话回执、独立性及五方会话互异（制作、两位验片员、主控、手部记录）
  if (!digests || typeof digests !== 'object') {
    return { ok: false, reason: '手部更正需要传入制作、验片员与主控的真实会话回执（--digests）以核对独立性与会话不同' };
  }
  const { digestRoute, assertIndependent } = seatChecks();
  const needDual = requiredRoutes.includes('video-qc-b');
  const makeDigest = digests.make;
  const { dA: qcDigest, dB: qcBDigest } = extractTwoQcDigests(digests);
  const leadDigest = digests.lead;
  if (!makeDigest || !qcDigest || !leadDigest || (needDual && !qcBDigest)) {
    const missing = [
      !makeDigest && 'make',
      !qcDigest && 'qc',
      needDual && !qcBDigest && 'qc_b',
      !leadDigest && 'lead',
    ].filter(Boolean);
    return { ok: false, reason: `手部更正缺少真实会话回执：${missing.join('、')}` };
  }

  let makeRoute;
  let qcRoute;
  let qcBRoute = null;
  let leadRoute;
  try {
    makeRoute = digestRoute(JSON.stringify(makeDigest), '制作', record.crew?.make?.session_id);
    qcRoute = digestRoute(JSON.stringify(qcDigest), '首位验片员');
    if (qcBDigest) qcBRoute = digestRoute(JSON.stringify(qcBDigest), '第二位验片员');
    leadRoute = digestRoute(JSON.stringify(leadDigest), '主控', record.crew?.lead?.session_id);
  } catch (err) {
    return { ok: false, reason: err.message };
  }

  const recSid = recordSessionId(record);
  let targetDigest;
  let targetRoute;
  if (recSid) {
    if (qcDigest?.session_id === recSid) {
      targetDigest = qcDigest;
      targetRoute = qcRoute;
    } else if (qcBDigest?.session_id === recSid) {
      targetDigest = qcBDigest;
      targetRoute = qcBRoute;
    } else {
      return { ok: false, reason: `路由 ${record.route} 登记的会话（${recSid}）与传入回执会话不一致` };
    }
    const expectedSeat = recordCrewSeat(record);
    if (expectedSeat && (expectedSeat.model !== targetRoute.model || expectedSeat.harness !== targetRoute.harness)) {
      return { ok: false, reason: `路由 ${record.route} 会话已换模型或运行框架，请重新验片` };
    }
  } else {
    targetDigest = record.route === 'video-qc-b' ? (qcBDigest || qcDigest) : qcDigest;
    targetRoute = record.route === 'video-qc-b' ? (qcBRoute || qcRoute) : qcRoute;
  }
  if (!targetDigest || !targetRoute) {
    return { ok: false, reason: `缺少路由 ${record.route} 的真实会话回执` };
  }
  if (normalizeModel(targetRoute.model) !== normalizeModel(readbackName(record.model_readback))) {
    return { ok: false, reason: `路由 ${record.route} 回执模型（${targetRoute.model}）与原卷读回（${record.model_readback}）不一致` };
  }

  try {
    assertIndependent(makeRoute, targetRoute);
    assertIndependent(makeRoute, leadRoute);
    assertIndependent(targetRoute, leadRoute);
    if (qcBRoute) {
      assertIndependent(makeRoute, qcBRoute);
      assertIndependent(qcBRoute, leadRoute);
    }
  } catch (err) {
    return { ok: false, reason: `手部更正独立性检查未通过：${err.message}` };
  }

  const knownSessions = new Set([
    String(makeDigest.session_id).trim(),
    String(qcDigest.session_id).trim(),
    String(leadDigest.session_id).trim(),
  ]);
  if (qcBDigest?.session_id) knownSessions.add(String(qcBDigest.session_id).trim());
  for (const r of allRecords) {
    for (const k of ['make', 'qc', 'qc_b', 'lead']) {
      if (r?.crew?.[k]?.session_id) knownSessions.add(String(r.crew[k].session_id).trim());
    }
  }
  if (knownSessions.has(handRecord.session_id)) {
    return { ok: false, reason: `独立手部记录会话（${handRecord.session_id}）与制作、验片员或主控会话相同` };
  }

  return {
    ok: true,
    record: {
      route: record.route,
      vision_file: record.file,
      vision_sha256: actualVisionSha,
      original_verdict: 'fail',
      original_defects: routeDefects,
      policy_file: policy.relPath,
      policy_sha256: policy.sha256,
      approval_file: policy.approval_file,
      pack_id: packId,
      correction_file: resolvedCorr.rel,
      correction_sha256: actualCorrSha,
      corrected_items: parsedItems.list,
      corrected_questions: parsedQuestions.list,
      hand_record_file: handRecord.file,
      hand_record_sha256: handRecord.sha256,
      hand_record_session_id: handRecord.session_id,
    },
  };
}

// 仅选择答卷，保留原有同型号裁定与考试门禁。
export function validateVoidRuling({ dir, spec, shotId, attempt, packId, records, digests }) {
  function reject(reason) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'VOID_RULING_INVALID', reason);
  }
  function verify(file, hash, label) {
    const path = resolveSafeFilmFile(dir, file, label);
    if (!path.ok) reject(path.reason);
    if (sha256File(path.abs) !== hash) reject(label + '指纹不符');
    return path;
  }
  const ruling = verify(spec.file, spec.sha256, '作废裁定');
  let doc;
  try {
    doc = JSON.parse(readFileSync(ruling.abs, 'utf8'));
  } catch {
    reject('作废裁定不是合法 JSON');
  }
  if (doc?.schema !== 1 || doc.shot !== shotId || doc.attempt !== attempt || doc.pack_id !== packId ||
      typeof doc.reason !== 'string' || !doc.reason.trim()) reject('作废裁定与当前镜头、轮次或题包不符，或缺少原因');
  const evidence = verify(doc.evidence_file, doc.evidence_sha256, '作废依据');
  const valid = records.filter(r => r.valid);
  const sessions = valid.map(recordSessionId);
  const make = digests?.make?.session_id;
  const lead = digests?.lead?.session_id;
  const firstRoute = valid.filter(r => r.route === 'video-qc');
  if (valid.length !== 3 || firstRoute.length > 1 ||
      valid.some(r => r.route !== 'video-qc' && r.route !== 'video-qc-b')) {
    reject('需要恰好三份有效答卷，仅接受三份第二路或一份第一路加两份第二路');
  }
  if (
      [make, lead, ...sessions].some(id => typeof id !== 'string' || !id.trim() || id !== id.trim()) ||
      new Set([make, lead, ...sessions]).size !== 5 || doc.lead_session_id !== lead) reject('需要独立的制作、主控和三个验片会话');
  for (const r of valid) {
    if (r.crew?.make?.session_id !== make || (r.crew.lead && r.crew.lead.session_id !== lead)) reject('制作或主控与登记不符');
    verify(`qc/${shotId}/v${attempt}/${r.file}`, r.sha256, '登记答卷');
  }
  const target = valid.find(r => recordSessionId(r) === doc.session_id && r.sha256 === doc.vision_sha256);
  if (!target) reject('作废答卷与登记不符');
  const kept = valid.filter(r => r !== target);
  // 两路回执按路由核对，第一路可能后登记。两份 B 卷仍沿用登记顺序。
  if (kept[1].route === 'video-qc') kept.reverse();
  const checked = checkSameModelCrew(kept[0], kept[1], digests);
  if (!checked.ok) reject(checked.reason);
  try {
    seatChecks().assertIndependent(recordCrewSeat(target), checked.crew.lead);
  } catch {
    reject('主控与作废卷验片员不独立');
  }
  const mixedDigests = firstRoute.length ? checked.qcDigests : null;
  return { target, kept, mixedDigests, audit: {
    file: target.file, session_id: doc.session_id, vision_sha256: target.sha256, reason: doc.reason,
    lead_session_id: lead, ruling_file: ruling.rel, ruling_sha256: spec.sha256,
    evidence_file: evidence.rel, evidence_sha256: doc.evidence_sha256,
  } };
}
