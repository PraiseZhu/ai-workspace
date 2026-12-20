// 只生成消息，不调用宿主。成功生成即占用窗口，拒绝时不输出消息。
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { isMain } from './lib/common.mjs';
import { withLock } from './lib/state-lock.mjs';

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
export function toBuild({
  kind, mode = 'lead', ref, session, topic, body, reason, round,
  stateDir = process.env.APPROVE_EXEC_STATE_DIR || join(homedir(), '.claude', 'state', 'approve-exec'),
  now, timeoutMs,
}) {
  if (!Object.hasOwn(kinds, kind) || !['lead', 'direct'].includes(mode)) throw new Error('消息类型或模式无效');
  if (mode === 'direct' && kind === 'scope-change') throw new Error('direct 禁发改总 issue 范围');
  if (kind === 'need-user' && !reasons.includes(reason)) throw new Error('--reason 必须为 ' + reasons.join('、'));
  const target = ref ?? session;
  if (!target || /\s/.test(target) || (ref != null && session != null)) throw new Error('必须指定单个 --ref 或 --session');
  if (!topic?.trim()) throw new Error('缺少 --topic');
  if (round != null && (kind !== 'handoff' || !/^[1-9]\d*$/.test(round))) throw new Error('交接轮次无效');
  const prefix = '[批准执行] ' + kinds[kind] + (round ? ' · 第 ' + round + ' 次' : '');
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
    return { message: first + '\n' + text };
  }, { timeoutMs });
}

if (isMain(import.meta.url)) {
  try {
    const names = ['kind', 'mode', 'ref', 'session', 'topic', 'body', 'reason', 'round'];
    const { values } = parseArgs({ options: Object.fromEntries(names.map(k => [k, { type: 'string' }])) });
    console.log(JSON.stringify(toBuild(values)));
  } catch (error) {
    console.error('[REJECT] ' + error.message);
    process.exitCode = 2;
  }
}
