#!/usr/bin/env node
// charter.mjs — 批准执行 v3 的运行章程（PraiseZhu/approve-exec#105）。
// 开工时把用户的授权和取舍一次问清，写成总 issue 下一条固定格式的评论。对账器和 lead 只在章程写明的范围内自动做事；
// 没写的照旧问用户。章程不存本地文件。
//
// CLI:
//   node scripts/charter.mjs write --root <总 issue> --json <章程文件>
//   node scripts/charter.mjs read  --root <总 issue>
//   node scripts/charter.mjs parse-start --message <开工消息文件> --lead-session <deviceId>::<会话 id>
//   node scripts/charter.mjs parse-repair --message <修复要求文件>
//   公共：[--now <ISO>] [--gh-fixture <夹具.json>]
// 输出：stdout 一行 JSON；exit 0 成功 / 2 拒绝（stderr 写原因）。
import { createHash, randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { withLock } from './lib/state-lock.mjs';
import { pilotBody, pilotHistory, pilotInventory, pilotRoot, pilotRun, pilotModel, pilotRuntime, requirePilot } from './lib/lead-pilot.mjs';
import { isDeepStrictEqual } from 'node:util';
import { readFileSync } from 'node:fs';
import { stripBuildDispatchFooterLines } from './lib/build-dispatch-footer.mjs';
import { isMain, nowIso, parseArgs } from './lib/common.mjs';
import { receiptHelp, controller, verifyAuthor, verifyPilotCandidate } from './lib/lead-route.mjs';
import { normalizeExecKind, videoType } from './lib/exec-kind.mjs';
import { parseHeader, parseIssueRef, parseRepairRequest, splitSections } from './lib/issue.mjs';
import { verifyAuthorization } from './lib/authorization.mjs';
import { authorAllowed, ghAuthors, ghRunner, readComments } from './lib/github.mjs';
import {
  assertNoSensitiveIds,
  directAcceptor, encodeCharterForPublic,
  isBuildAcceptorRef,
  isLeadSessionRef,
  isPublicRepo,
  resolveCharterSessions,
} from './lib/session-ref.mjs';

export class CharterError extends Error {}
const reject = (msg) => { throw new CharterError(msg); };

export const CHARTER_SCHEMA = 'approve-exec/charter@1';
export const CHARTER_MARK_RE = /<!-- approve-exec:charter v1 (\{.*?\}) -->/s;
const TOP_KEYS = ['exec_kind', 'authorization', 'schema', 'mode', 'merge', 'conflict', 'prereview', 'early_start', 'max_parallel', 'manual_test', 'user_words', 'lead_session', 'acceptor_session'];
const BASES = ['main', 'integration/*'];
const INTEGRATION_BASE_RE = /^integration\/[A-Za-z0-9._-]+$/;
const isAllowedBaseSpec = (b) => typeof b === 'string'
  && (BASES.includes(b) || (INTEGRATION_BASE_RE.test(b) && b !== 'integration/.' && b !== 'integration/..' && !b.includes('..')));
const ADDRESS_RE = /^[0-9a-f]{64}::[\w-]+$/;

const commentsPath = (ref) => { const { repo, number } = parseIssueRef(ref); return `repos/${repo}/issues/${number}/comments`; };

const actions = ['local-gate', 'no-ci', 'admin-merge', 'change-ci'];
const fieldsOnly = (obj, names) => obj && typeof obj === 'object' && !Array.isArray(obj)
  && Object.keys(obj).every(k => names.includes(k));
const nonempty = s => typeof s === 'string' && s.trim() && !/[\r\n<>]/.test(s);

export function validAuthorization(a) {
  return !!(fieldsOnly(a, ['entries', 'admin', 'changeCI', 'revoked'])
    && [a.admin, a.changeCI, a.revoked].every(x => x === undefined || typeof x === 'boolean')
    && Array.isArray(a.entries) && a.entries.every(e =>
      fieldsOnly(e, ['action', 'repo', 'target']) && actions.includes(e.action)
      && typeof e.repo === 'string' && /^[\w.-]+\/[\w.-]+$/.test(e.repo) && nonempty(e.target)));
}

export function authorizationFromBody(body) {
  const parts = splitSections(body).filter(section => section.heading === '授权单');
  if (parts.length !== 1) return null;
  try {
    const a = JSON.parse(parts[0].lines.join('\n'));
    return validAuthorization(a) ? a : null;
  } catch { return null; }
}

// 只允许四种操作。证据由主控核实，任何未填写的安全条件都不能当成通过。
function matchConditions(a, request) {
  if (!validAuthorization(a) || a.revoked || !request) return null;
  const { action, repo, target, evidence: f } = request;
  if (typeof repo !== 'string') return null;
  const index = a.entries.findIndex(e => e.action === action
    && e.repo.toLowerCase() === repo.toLowerCase() && e.target === target);
  if (index < 0 || !f || !['weakenTests', 'skipReview', 'failedCheck', 'overBudget',
    'irreversibleDelete', 'forceMain', 'outsideMessage'].every(k => f[k] === false)) return null;
  let ok = false;
  switch (action) {
    case 'local-gate':
      ok = f.falsePositive === true && f.issuePassed === true && f.bodyPassed === true && f.documented === true;
      break;
    case 'no-ci':
      ok = f.noCI === true && f.fullTests === true && f.independentReview === true && f.e2e === true;
      break;
    case 'admin-merge':
      ok = a.admin === true && f.stoppedService === true && f.onlyBlocker === true && f.othersPassed === true;
      break;
    case 'change-ci':
      ok = a.changeCI === true && f.personal === true && f.requiredPreserved === true
        && Number.isSafeInteger(f.before) && f.before >= 0 && Number.isSafeInteger(f.after) && f.after >= f.before;
      break;
  }
  return ok ? '照单做，依据授权单第' + (index + 1) + '条 ' + action + ' ' + repo + ' ' + target : null;
}

// 保留旧导出供旧版客户端读取，只有章程和自填证据时一律不授予例外。
export function decideAuthorization() { return null; }
export function checkCurrent() { return null; }

// 章程只能缩小原件范围。条号来自本人确认时的冻结清单。
export function verifyCharterAuthorization(charter, request, readOriginal) {
  if (!matchConditions(charter?.authorization, request))
    return { status: 'deny', entry: null, reason: 'charter-or-gate' };
  return verifyAuthorization(request, readOriginal);
}

/** 校验章程；返回规范化后的对象。字段缺失、类型不对、出现清单外的字段都拒绝，消息里写字段名。 */
export function toCharter(raw, { video = raw?.exec_kind === '视频' } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) reject('章程要是一个 JSON 对象');
  const unknown = Object.keys(raw).filter((k) => !TOP_KEYS.includes(k));
  if (unknown.length) reject(`章程里有清单外的字段：${unknown.join('、')}（允许：${TOP_KEYS.join('、')}）`);
  if (raw.schema !== undefined && raw.schema !== CHARTER_SCHEMA) reject(`schema 要是 ${CHARTER_SCHEMA}（当前：${raw.schema}）`);
  const mode = raw.mode === undefined ? 'lead' : raw.mode;
  if (!['lead', 'direct'].includes(mode)) reject(`mode 只能是 lead 或 direct（当前：${raw.mode}）`);
  const merge = raw.merge;
  if (!merge || typeof merge !== 'object' || Array.isArray(merge)) reject('merge 要是对象 {auto_request, bases}');
  const mergeUnknown = Object.keys(merge).filter((k) => !['auto_request', 'bases'].includes(k));
  if (mergeUnknown.length) reject(`merge 里有清单外的字段：${mergeUnknown.join('、')}`);
  if (typeof merge.auto_request !== 'boolean') reject(`merge.auto_request 要是 true 或 false（当前：${merge.auto_request}）`);
  if (!Array.isArray(merge.bases) || merge.bases.some((b) => !isAllowedBaseSpec(b))) reject(`merge.bases 只能含 ${BASES.join('、')} 或单层 integration/<分支名>（当前：${JSON.stringify(merge.bases)}）`);
  const conflict = raw.conflict;
  if (!conflict || typeof conflict !== 'object' || !['serial', 'parallel'].includes(conflict.same_file)) reject(`conflict.same_file 只能是 serial 或 parallel（当前：${conflict?.same_file}）`);
  if (Object.keys(conflict).some((k) => k !== 'same_file')) reject('conflict 里只能有 same_file');
  if (!['feature', 'all', 'off'].includes(raw.prereview)) reject(`prereview 只能是 feature / all / off（当前：${raw.prereview}）`);
  if (typeof raw.early_start !== 'boolean') reject(`early_start 要是 true 或 false（当前：${raw.early_start}）`);
  if (raw.exec_kind !== undefined && raw.exec_kind !== '视频') reject('exec_kind 只能是视频');
  const limit = video && mode === 'lead' ? 40 : 12;
  if (!Number.isInteger(raw.max_parallel) || raw.max_parallel < 1 || raw.max_parallel > limit) reject(`max_parallel 要是 1–${limit} 的整数（当前：${raw.max_parallel}）`);
  if (typeof raw.manual_test !== 'string' || !raw.manual_test.trim()) reject('manual_test 要写一句话：谁做实机手测');
  if (typeof raw.user_words !== 'string' || !raw.user_words.trim()) reject('user_words 要原样写用户授权的原话');
  const leadValue = String(raw.lead_session ?? '');
  if (!ADDRESS_RE.test(leadValue) && !isLeadSessionRef(leadValue)) {
    reject(`lead_session 要是 <deviceId>::<会话 id> 或 local[:设备]@<owner/repo#号>（当前：${raw.lead_session}）`);
  }
  if (raw.acceptor_session !== undefined && (typeof raw.acceptor_session !== 'string' || (!ADDRESS_RE.test(raw.acceptor_session) && !isBuildAcceptorRef(raw.acceptor_session)))) {
    reject('acceptor_session 要是 <64 位十六进制 deviceId>::<会话 id> 或 local:build');
  }
  for (const k of ['manual_test', 'user_words']) if (raw[k].includes('-->')) reject(`${k} 里不能有「-->」`);
  const result = {
    schema: CHARTER_SCHEMA,
    ...(raw.max_parallel > 12 ? { exec_kind: '视频' } : {}),
    merge: { auto_request: merge.auto_request, bases: [...merge.bases] },
    conflict: { same_file: conflict.same_file },
    prereview: raw.prereview,
    early_start: raw.early_start,
    max_parallel: raw.max_parallel,
    manual_test: raw.manual_test.trim(),
    user_words: raw.user_words,
    lead_session: raw.lead_session,
    ...(raw.acceptor_session === undefined ? {} : { acceptor_session: raw.acceptor_session }),
  };
  if (raw.mode === undefined || !Object.prototype.propertyIsEnumerable.call(raw, 'mode')) Object.defineProperty(result, 'mode', { value: 'lead', enumerable: false });
  else result.mode = mode;
  if (raw.authorization !== undefined) {
    if (!validAuthorization(raw.authorization)) reject('授权单无效');
    result.authorization = raw.authorization;
  }
  return result;
}

/** BUILD 开工消息 → 待写入的章程，另带失联重开时附上的修复要求。 */
export const VIDEO_START_NOTE = '按 film-roll 并行制作，分段草稿由主控直接送用户，成片交 BUILD。';

export function parseBuildStart(message, leadSession) {
  const [header, charterLine, userLine, ...tail] = String(message ?? '').split(/\r?\n/);
  const malformed = (line, reason) => reject(`BUILD 开工消息第 ${line} 行：${reason}`);
  const ref = /^批准执行 ([\w.-]+\/[\w.-]+#[1-9]\d*)$/.exec(header)?.[1];
  if (!ref || !Number.isSafeInteger(parseIssueRef(ref).number)) malformed(1, '应为「批准执行 owner/repo#号」');
  if (!charterLine?.startsWith('章程：')) malformed(2, '缺「章程：」行');
  let raw;
  try { raw = JSON.parse(charterLine.slice('章程：'.length)); }
  catch { malformed(2, '「章程：」后应为合法 JSON'); }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) malformed(2, '章程要是 JSON 对象');
  if (!raw.acceptor_session) malformed(2, '缺 acceptor_session');
  const words = userLine?.startsWith('用户原话：') ? userLine.slice('用户原话：'.length) : '';
  if (!words.trim() || words.includes('-->')) malformed(3, '需要一行「用户原话：」，内容非空且不含 HTML 注释结束符');
  let charter;
  try { charter = toCharter({ ...raw, lead_session: leadSession, user_words: words }, { video: tail[0] === VIDEO_START_NOTE }); }
  catch (error) { malformed(2, error.message); }
  if (tail[0] === VIDEO_START_NOTE) tail.shift();
  const repairText = stripBuildDispatchFooterLines(tail).join('\n').trim();
  const repair = repairText ? parseRepairRequest(repairText) : null;
  if (repair && repair.root.toLowerCase() !== ref.toLowerCase()) reject('BUILD 开工消息附带的修复要求与第 1 行不是同一个总 issue');
  return { root: ref, charter, repair };
}

/** 评论 → 最新一条合法章程（只认 login 本人发的）。没有返回 null。 */
export function selectCharter(comments, login, options = {}) {
  let latest = null;
  const sorted = (Array.isArray(comments) ? comments : []).slice().sort((a, b) => (a.id ?? 0) - (b.id ?? 0));
  for (const c of sorted) {
    if (!authorAllowed(c.user, login)) continue;
    if (latest && (/^收回授权$/m.test(String(c.body ?? '').trim()) || String(c.body).includes('approve-exec:charter'))) {
      delete latest.authorization;
    }
    if (/^收回授权$/m.test(String(c.body ?? '').trim())) continue;
    const m = CHARTER_MARK_RE.exec(String(c.body ?? ''));
    if (!m) continue;
    try {
      // 对账只能看到评论。派发和读取有总单正文时，以正文复核视频声明。
      latest = toCharter(JSON.parse(m[1]), { video: options.video });
    } catch { /* 坏掉的章程评论不采信，继续找更早或更晚的合法章程 */ }
  }
  return latest ? resolveCharterSessions(latest, options) : null;
}

/** PR 目标分支是否在章程授权自动交合并请求的范围里。 */
// 只沿用从直派转为 Lead 前已合入的历史。后续新 PR 必须有 Lead 判定。
export function directHistoryEnd(comments, authors) {
  let direct = false;
  for (const c of [...comments].sort((a,b) => a.id - b.id)) {
    const charter = selectCharter([c], authors);
    if (!charter) continue;
    if (direct && charter.mode === 'lead') {
      const at = Date.parse(c.created_at);
      if (!Number.isFinite(at)) reject('缺少有效的章程升级时间，无法核对历史归属');
      return at;
    }
    direct = charter.mode === 'direct';
  }
  return null;
}

export function baseAllowed(charter, base) {
  if (!charter?.merge?.auto_request) return false;
  return charter.merge.bases.some((b) => (b === 'integration/*' ? /^integration\/[^/]+$/.test(String(base)) : b === base));
}

// 旧消息可独立解析、追溯。登记新归属（含接手和返工）必须重新核实双方回执。
const pilotRepo = 'PraiseZhu/ai-workspace';
const pilotPath = 'repos/' + pilotRepo + '/issues/758';
const fingerprint = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('base64url');

// 每次从本单重读，绝不把试点结果写回章程。恢复时也允许已关闭的原单撤销资格。
function pilotState(gh, allowStop = false) {
  const issue = gh(['api', pilotPath]);
  const comments = readComments(gh, pilotPath + '/comments');
  const original = comments.find(c => c.id === pilotRun);
  requirePilot(issue.number === 758 && issue.html_url === 'https://github.com/' + pilotRepo + '/issues/758' &&
    !issue.pull_request && !issue.parent_issue_url && original?.user?.login === 'praisebuild[bot]' &&
    original.created_at === original.updated_at && original.created_at === '2026-12-26T15:14:13Z');
  const authors = ghAuthors(gh, 'PraiseZhu');
  const charter = selectCharter([original], authors, { resolveRemote: true });
  requirePilot(charter?.mode === 'lead' && ADDRESS_RE.test(charter.lead_session) &&
    charter.acceptor_session === directAcceptor('local:build') && charter.lead_session !== charter.acceptor_session);
  if (!allowStop) {
    requirePilot(issue.state === 'open' && !comments.some(c => c.id > pilotRun && authorAllowed(c.user, authors) &&
      (/^收回授权$/m.test(c.body) || c.body.includes('approve-exec:charter'))));
    const events = readComments(gh, pilotPath + '/events');
    requirePilot(!events.some(e => ['closed', 'reopened', 'transferred', 'converted_to_discussion'].includes(e.event)));
  }
  const binding = fingerprint(original.body, charter.lead_session, charter.acceptor_session);
  return { binding, record: pilotHistory(comments, binding), charter };
}

export function pilotContext(gh, root, action, item = null, expected = null) {
  return { root, action, item, current(device) {
    const state = pilotState(gh);
    if (expected) requirePilot(isDeepStrictEqual(state.charter, expected));
    return { ...state, source: fingerprint(device) };
  } };
}

export function pilotCommand(gh, args) {
  const action = args.pilot;
  requirePilot(args.root === pilotRoot && ['inspect','prepare','activate','revoke','restored'].includes(action) &&
    !args['gh-fixture'] && !args.owner);
  const build = args['build-session'];
  requirePilot(typeof build === 'string' && build.length > 0);
  directAcceptor('local:build', build);
  controller(args['build-digest'], build, 'BUILD');
  const stopping = ['inspect','revoke','restored'].includes(action);
  const { binding, record, charter } = pilotState(gh, stopping);
  const phase = record?.phase ?? 'unused';
  if (action === 'inspect') return { phase, nonce: record?.nonce, generation: record?.generation };
  const allowed = { prepare: ['unused'], activate: ['prepare'], revoke: ['prepare','activate'], restored: ['revoke'] };
  requirePilot(allowed[action].includes(phase) && (!record || args.nonce === record.nonce));
  const lead = charter.lead_session;
  let next;
  if (action === 'revoke') {
    next = { ...record };
  } else {
    const model = action === 'activate' ? pilotModel : 'claude-opus-5-5';
    const runtime = pilotRuntime(args.runtime, lead, model);
    const digest = JSON.parse(args['lead-digest']);
    const route = digest.current_route;
    requirePilot(digest.runtime_generation === runtime.generation && digest.queued_count === 0 &&
      digest.queue_paused === false && route?.source_kind === 'device' &&
      ['model','effort','provider_id','provider_device_id','harness'].every(k => route[k] === runtime.effective[k]));
    const source = fingerprint(route.provider_device_id);
    const inventory = action === 'restored' ? record.inventory : fingerprint(pilotInventory(args.batch));
    if (record) requirePilot(source === record.source && inventory === record.inventory);
    if (action === 'restored') requirePilot(runtime.generation === record.before + 2 ||
      (record.generation === record.before && runtime.generation === record.before));
    if (action === 'activate') {
      verifyPilotCandidate(args['lead-digest'], lead);
      const before = pilotRuntime(args.before, lead, 'claude-opus-5-5');
      requirePilot(runtime.generation === record.before + 1 && before.generation === record.before && fingerprint(before.effective.provider_device_id) === source);
    } else {
      controller(args['lead-digest'], lead, '主控');
    }
    next = { ...record, root: pilotRoot, run: pilotRun, binding, source, inventory, until: 'revoke-or-close',
      nonce: record?.nonce ?? randomBytes(16).toString('hex'), model: pilotModel, provider: 'anthropic',
      effort: 'high', before: record?.before ?? runtime.generation, generation: runtime.generation };
  }
  delete next.id;
  next.phase = action;
  next.previous = record?.id ?? pilotRun;
  const body = pilotBody(next);
  assertNoSensitiveIds(body, '试点记录');
  const posted = gh(['api','-X','POST',pilotPath + '/comments','-f','body=' + body]);
  const confirmed = pilotState(gh, stopping).record;
  requirePilot(posted?.id && confirmed?.id === posted.id && confirmed.phase === action && confirmed.nonce === next.nonce);
  return { phase: action, nonce: confirmed.nonce, generation: confirmed.generation };
}

export function verifyStart(charter, root, issue, receipts, gh) {
  const { repo } = parseIssueRef(root);
  if (videoType(issue.body, repo) === '总') return;
  const { buildSession, buildDigest, leadDigest, kind, logicFailed, failure } = receipts;
  const dispatcher = controller(buildDigest, buildSession, 'BUILD');
  if (charter.mode !== 'direct') {
    if (logicFailed) reject('总单主控不允许逻辑改派');
    const lead = controller(leadDigest, charter.lead_session, '主控', pilotContext(gh, root, 'verifyStart', null, charter));
    if (lead.session === dispatcher.session) reject('BUILD 与主控不能复用同一会话');
    return;
  }
  if (/^(?:\[总\]|【总】)/.test(issue.title)) reject('总单不能登记为独立单');
  directAcceptor(charter.acceptor_session, buildSession);
  const declared = parseHeader(splitSections(issue.body ?? ''), repo).exec_kind;
  const execKind = kind ? normalizeExecKind(kind) : declared ?? '混合';
  if (declared && execKind !== declared) reject('独立单执行类型与任务不符');
  verifyAuthor(dispatcher, execKind, leadDigest, charter.lead_session, { logicFailed, failure, item: root, takeover: receipts.takeover });
}

// write / read

export function write({ gh, rootRef, raw, now = nowIso() }) {
  const { repo, ref, number } = parseIssueRef(rootRef);
  const issue = raw?.authorization || raw?.max_parallel > 12 ? gh(['api', 'repos/' + repo + '/issues/' + number]) : null;
  const charter = toCharter(raw, { video: issue && videoType(issue.body, repo) === '总' });
  if (charter.mode === 'direct') directAcceptor(charter.acceptor_session);
  if (charter.authorization) {
    const approved = authorizationFromBody(issue.body);
    if (!isDeepStrictEqual(approved, charter.authorization)) reject('授权单与任务正文不一致');
  }
  const wireCharter = isPublicRepo(repo, gh) ? encodeCharterForPublic(charter, ref) : charter;
  const body = `批准执行章程：${String(now).slice(0, 10)}\n\n<!-- approve-exec:charter v1 ${JSON.stringify(wireCharter)} -->`;
  if (isPublicRepo(repo, gh)) assertNoSensitiveIds(body, '公开仓章程评论');
  const posted = gh(['api', '-X', 'POST', commentsPath(ref), '-f', `body=${body}`]);
  return { ok: true, root: ref, charter: resolveCharterSessions(wireCharter), comment_url: posted?.html_url ?? null };
}

export function readRootCharter(gh, rootRef, authors, options = {}) {
  const { ref, repo, number } = parseIssueRef(rootRef);
  const comments = readComments(gh, commentsPath(ref));
  const charter = selectCharter(comments, authors, options);
  if (charter?.max_parallel > 12) {
    const issue = gh(['api', 'repos/' + repo + '/issues/' + number]);
    if (videoType(issue.body, repo) !== '总') return selectCharter(comments, authors, { ...options, video: false });
  }
  return charter;
}

export function read({ gh, rootRef }) {
  const { ref } = parseIssueRef(rootRef);
  return { ok: true, root: ref, charter: readRootCharter(gh, ref, ghAuthors(gh), { resolveRemote: true }) };
}

// cli

export function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const [cmd] = args._;
  const gh = ghRunner(typeof args['gh-fixture'] === 'string' ? args['gh-fixture'] : null, { owner: typeof args.owner === 'string' ? args.owner : undefined });
  try {
    let out;
    if (cmd === 'pilot') {
      out = withLock(join(homedir(), '.claude', 'state', 'approve-exec', 'pilot758.lock'),
        () => pilotCommand(gh, args));
    } else if (cmd === 'release') reject('未获发布分支授权：旧命令无法独立核验本人原件');
    if (cmd === 'write') {
      if (typeof args.json !== 'string') reject('--json 要填章程文件路径');
      let raw;
      try { raw = JSON.parse(readFileSync(args.json, 'utf8')); } catch (err) { reject(`读不了章程文件 ${args.json}（${err.code ?? err.message}）`); }
      const { repo, number } = parseIssueRef(args.root);
      const issue = gh(['api', 'repos/' + repo + '/issues/' + number]);
      const sheet = authorizationFromBody(issue.body);
      if (sheet && !raw.authorization) reject('开工章程缺少已确认的 authorization，请从授权单原样复制');
      verifyStart(toCharter(raw, { video: videoType(issue.body, repo) === '总' }), args.root, issue, {
        buildSession: args['build-session'], buildDigest: args['build-digest'],
        leadDigest: args['lead-digest'], kind: args.kind, logicFailed: args['logic-failed'] === 'yes',
        failure: args['logic-failure'], takeover: args.takeover === 'yes',
      }, args['gh-fixture'] ? undefined : gh);
      if (args['lead-digest'] && JSON.parse(args['lead-digest']).current_route?.model === pilotModel)
        reject('接续必须沿用原章程，不得重复写入');
      out = write({ gh, rootRef: args.root, raw, now: typeof args.now === 'string' ? args.now : nowIso() });
    } else if (cmd === 'read') out = read({ gh, rootRef: args.root });
    else if (cmd === 'parse-start') {
      if (typeof args.message !== 'string') reject('--message 要填开工消息文件路径');
      out = parseBuildStart(readFileSync(args.message, 'utf8'), args['lead-session']);
    } else if (cmd === 'parse-repair') {
      if (typeof args.message !== 'string') reject('--message 要填修复要求文件路径');
      out = parseRepairRequest(readFileSync(args.message, 'utf8'));
    } else reject(`子命令只能是 write / read / parse-start / parse-repair（当前：${cmd ?? '空'}）`);
    process.stdout.write(`${JSON.stringify(out)}\n`);
    return 0;
  } catch (err) {
    process.stderr.write(`[REJECT] ${err.message}\n`);
    if (cmd === 'write') process.stderr.write(receiptHelp(cmd) + '\n');
    return 2;
  }
}

if (isMain(import.meta.url)) process.exit(main());
