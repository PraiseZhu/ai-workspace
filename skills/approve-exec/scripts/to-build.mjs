// 只生成消息，不调用宿主。成功生成即占用窗口，拒绝时不输出消息。
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { isMain } from './lib/common.mjs';
import { withLock } from './lib/state-lock.mjs';

export const videoKinds = new Map([
  ['video-scope', '改范围签字'], ['video-final', '成片终验'], ['video-incident', '事故或卡住'],
]);

export function execution(text) {
  const compact = text.replace(/\s/g, '');
  return /逐镜|逐帧判|判读|验片争议|争议.{0,8}验片|答卷|原卷|封卷|开卷|原席|单张子单|子单验收|验收子单|批准执行待验收|待你看|逐格核|镜头验收/.test(compact);
}

export function videoAllowed(kind, text) {
  if (kind === 'video-scope') {
    return /(?:^|[\s/:：])approvals\/requests\/[\w.-]+\.json\b/u.test(text)
      && /\b[\da-f]{64}\b/i.test(text);
  }
  if (kind === 'video-final') return /(?:^|[\s/:：])acceptance\/requests\/[\w.-]+\.json\b/u.test(text);
  return kind === 'video-incident' && !execution(text);
}

const kinds = {
  handoff: '交接验收',
  'need-user': '需要用户点名',
  'scope-change': '改总 issue 范围',
  incident: '事故或卡住',
};
const reasons = ['admin-merge', 'skip-gate', 'change-ci', 'user-action', 'visual-confirm'];
const closed = /已(?:经)?(?:答复|回复|解决|处理完毕)|结案|无需再?处理|不用再处理/;
const windowMs = 30 * 60_000;

function readTime(file) {
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const stamp = JSON.parse(raw);
  if (!Number.isSafeInteger(stamp?.at) || stamp.at < 0) throw new Error('BUILD 去重状态损坏');
  return stamp.at;
}

// 交接在锁内发布评论，发布失败时不占用窗口。不同主题互不阻塞。
import { ghRunner } from './lib/github.mjs';
import { directAcceptor } from './lib/session-ref.mjs';
import { exceptionBasis } from '../../../scripts/gates/authorization.mjs';
import { read as readCharter } from './charter.mjs';

export function toBuild({
  request, answers, gh, lead, batch, charter,
  kind, mode = 'lead', ref, session, topic, body, reason, round,
  stateDir = process.env.APPROVE_EXEC_STATE_DIR || join(homedir(), '.claude', 'state', 'approve-exec'),
  now, timeoutMs,
}, authorizationHost) {
  const video = videoKinds.has(kind);
  if (mode === 'video' || video) {
    if (!lead?.trim() || /\s/.test(lead)) throw new Error('请先核实主控 --lead');
    if (!video || mode !== 'video' || typeof body !== 'string' || !videoAllowed(kind, body)) {
      throw new Error('执行层消息请改发主控 ' + lead);
    }
    if (!ref || session || round != null) throw new Error('视频消息须用 --ref 片子代号');
    if (kind === 'video-scope') {
      if (!batch?.trim()) throw new Error('改范围请合并同批申请并传 --batch');
      topic = batch;
    }
  } else if (!Object.hasOwn(kinds, kind) || !['lead', 'direct'].includes(mode)) throw new Error('消息类型或模式无效');
  if (mode === 'direct' && kind === 'scope-change') throw new Error('direct 禁发改总 issue 范围');
  if (kind === 'need-user' && !reasons.includes(reason)) throw new Error('--reason 必须为 ' + reasons.join('、'));
  const target = ref ?? session;
  if (!target || /\s/.test(target) || (ref != null && session != null)) throw new Error('必须指定单个 --ref 或 --session');
  if (!topic?.trim()) throw new Error('缺少 --topic');
  if (round != null && (kind !== 'handoff' || !/^[1-9]\d*$/.test(round))) throw new Error('交接轮次无效');
  if (kind === 'need-user') {
    const expected = { 'local-gate': 'skip-gate', 'no-ci': 'skip-gate', 'admin-merge': 'admin-merge', 'change-ci': 'change-ci' };
    const basis = ref && request && expected[request.action] === reason && request.target === topic
      && exceptionBasis({ ...request, root: ref }, authorizationHost);
    if (basis) return { basis };
    if (!answers || !['approved', 'skipped', 'userOnly'].every(k => typeof answers[k] === 'boolean')) {
      throw new Error(`请回答三问：用户是否已经批过、是否真的跳过测试或审查或检查、是否只能由用户本人做。按实际情况填写，例如 --answers '{"approved":false,"skipped":false,"userOnly":true}'`);
    }
  }
  let delivery = {};
  if (mode === 'direct') {
    if (!ref) throw new Error('独立单须提供 --ref 核实章程');
    const current = charter ?? readCharter({ gh: gh ?? ghRunner(null), rootRef: ref }).charter;
    if (current?.mode !== 'direct') throw new Error('未找到独立单章程');
    delivery = { target_session_id: directAcceptor(current.acceptor_session) };
  }
  const prefix = video ? '[视频] ' + videoKinds.get(kind) : '[批准执行] ' + kinds[kind] + (round ? ' · 第 ' + round + ' 次' : '');
  const first = kind === 'incident' && session ? prefix : prefix + ' ' + target;
  const subject = topic.trim().replace(/\s+/g, ' ');
  const key = JSON.stringify([ref?.toLowerCase(), session, kind, String(round ?? ''), subject]);
  const file = join(stateDir, 'to-build', createHash('sha256').update(key).digest('hex') + '.json');
  return withLock(file + '.lock', () => {
    const time = now ?? Date.now();
    if (!Number.isSafeInteger(time) || time < 0) throw new Error('时间无效');
    const last = readTime(file);
    if (last !== null && time - last < windowMs) throw new Error('30 分钟内重复发送，已拦截');
    const text = typeof body === 'function' ? body() : body;
    if (!text?.trim()) throw new Error('缺少 --body');
    if (kind !== 'handoff' && [target, topic, text].some(s => closed.test(s.replace(/\s/g, '')))) {
      throw new Error('禁止发送答复后结案通知');
    }
    const temp = file + '.' + randomUUID();
    try {
      writeFileSync(temp, JSON.stringify({ at: now ?? Date.now() }), { flag: 'wx', mode: 0o600 });
      renameSync(temp, file);
    } finally {
      rmSync(temp, { force: true });
    }
    return { ...delivery, message: first + '\n' + text + (kind === 'need-user'
      ? '\n代理自述（待核，不能授权）已批、真跳过、仅本人：' + [answers.approved, answers.skipped, answers.userOnly].map(x => x ? '是' : '否').join('、') : '') };
  }, { timeoutMs });
}

if (isMain(import.meta.url)) {
  try {
    const names = ['lead', 'batch', 'request', 'answers', 'kind', 'mode', 'ref', 'session', 'topic', 'body', 'reason', 'round'];
    const { values } = parseArgs({ options: Object.fromEntries(names.map(k => [k, { type: 'string' }])) });
    for (const key of ['request', 'answers']) if (values[key]) values[key] = JSON.parse(values[key]);
    const result = toBuild(values);
    if (result.basis) throw new Error(result.basis);
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error('[REJECT] ' + error.message);
    process.exitCode = 2;
  }
}
