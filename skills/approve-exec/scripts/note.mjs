#!/usr/bin/env node
// note.mjs — 批准执行 v3 的运行笔记（PraiseZhu/approve-exec#106）。
// 执行会话做的决定和踩的坑记在总 issue 下，兄弟会话读得到。笔记只是候选经验：进仓库卡要另开 PR。
// 带 --broadcast 的笔记由对账器转成敲门，通知还在开发的兄弟会话；本脚本不发消息。
//
// CLI:
//   node scripts/note.mjs add         --root <总 issue> --from <子 issue> --kind <decision|pitfall> --text <一段话> [--broadcast]
//   node scripts/note.mjs list        --root <总 issue> [--since <ISO>]
//   node scripts/note.mjs remind      --root <总 issue> --from <子 issue 或总 issue> --at <ISO 时间> --text <一句话>
//   node scripts/note.mjs remind-done --root <总 issue> --id <提醒评论号>
//   公共：[--now <ISO>] [--gh-fixture <夹具.json>]
// 输出：stdout 一行 JSON；exit 0 成功 / 2 拒绝（stderr 写原因）。
import { isMain, nowIso, parseArgs } from './lib/common.mjs';
import { parseIssueRef } from './lib/issue.mjs';
import { authorAllowed, ghAuthors, ghRunner, readComments } from './lib/github.mjs';
import { NOTE_MARK_RE, REMIND_DONE_MARK_RE, REMIND_MARK_RE, summarizeNoteText } from './lib/reconcile-rules.mjs';
import { containsSensitiveId } from './lib/session-ref.mjs';

export class NoteError extends Error {}
const reject = (msg) => { throw new NoteError(msg); };

export const NOTE_KINDS = { decision: '代理决定（不作本人授权）', pitfall: '坑' };
export const NOTE_TEXT_MAX = 1200;
export const REMIND_MAX_DAYS = 7;
export const REMIND_MAX_MS = REMIND_MAX_DAYS * 24 * 60 * 60 * 1000;
const ISO_TIME_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|([+-])(\d{2}):(\d{2}))$/;
const commentsPath = (ref) => { const { repo, number } = parseIssueRef(ref); return `repos/${repo}/issues/${number}/comments`; };

function parseStrictIso(raw) {
  const s = String(raw ?? '').trim();
  const m = ISO_TIME_RE.exec(s);
  if (!m) return NaN;
  const [, y, mo, d, h, mi, sec = '00', sign, offH, offM] = m;
  const year = Number(y);
  const month = Number(mo);
  const day = Number(d);
  if (month < 1 || month > 12 || day < 1 || day > 31) return NaN;
  if (Number(h) > 23 || Number(mi) > 59 || Number(sec) > 59) return NaN;
  if (sign && (Number(offH) > 23 || Number(offM) > 59)) return NaN;
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() + 1 !== month || check.getUTCDate() !== day) return NaN;
  return Date.parse(s);
}

export function add({ gh, rootRef, fromRef, kind, text, broadcast = false, now = nowIso() }) {
  const root = parseIssueRef(rootRef).ref;
  const from = parseIssueRef(fromRef).ref;
  if (!Object.hasOwn(NOTE_KINDS, String(kind))) reject(`--kind 只能是 ${Object.keys(NOTE_KINDS).join(' / ')}（当前：${kind ?? '空'}）`);
  const body = String(text ?? '').trim();
  if (!body) reject('--text 要写笔记内容');
  if (body.length > NOTE_TEXT_MAX) reject(`--text 最多 ${NOTE_TEXT_MAX} 个字符（当前：${body.length}）`);
  if (body.includes('<!--')) reject('笔记不能嵌入控制标记');
  if (body.includes('-->')) reject('--text 里不能有「-->」');
  const mark = { from, kind, attribution: 'agent', broadcast: broadcast === true, at: now };
  const posted = gh(['api', '-X', 'POST', commentsPath(root), '-f', `body=批准执行笔记：${from} ${NOTE_KINDS[kind]}\n\n${body}\n\n<!-- approve-exec:note v1 ${JSON.stringify(mark)} -->`]);
  return { ok: true, root, ...mark, comment_url: posted?.html_url ?? null };
}

export function list({ gh, rootRef, since = null }) {
  const root = parseIssueRef(rootRef).ref;
  const login = ghAuthors(gh);
  const notes = [];
  for (const c of readComments(gh, commentsPath(root))) {
    if (!authorAllowed(c.user, login)) continue;
    const m = NOTE_MARK_RE.exec(String(c.body ?? ''));
    if (!m) continue;
    let mark;
    try { mark = JSON.parse(m[1]); } catch { continue; }
    if (since && Date.parse(mark.at) < Date.parse(since)) continue;
    const text = String(c.body).split('\n').slice(2).join('\n').replace(NOTE_MARK_RE, '').trim();
    // 历史和新笔记同样只作代理资料，不能采信可编辑的归因字段。
    notes.push({ attribution: 'agent', from: mark.from, kind: mark.kind, broadcast: mark.broadcast === true, at: mark.at, text, url: c.html_url ?? null });
  }
  return { ok: true, root, notes };
}

export function remind({ gh, rootRef, fromRef, at, text, now = nowIso() }) {
  const root = parseIssueRef(rootRef).ref;
  const from = parseIssueRef(fromRef).ref;
  const nowMs = Date.parse(now);
  if (!Number.isFinite(nowMs)) reject(`--now 不是合法的 ISO 时间（当前：${now ?? '空'}）`);
  const rawAt = typeof at === 'string' ? at.trim() : '';
  const atMs = parseStrictIso(rawAt);
  if (!Number.isFinite(atMs)) reject(`--at 必须是带时区的合法 ISO 时间（当前：${at ?? '空'}）`);
  if (atMs <= nowMs) reject(`--at 必须晚于当前时间（当前：${rawAt}，现在：${now}）`);
  if (atMs > nowMs + REMIND_MAX_MS) reject(`--at 不能晚于现在起 ${REMIND_MAX_DAYS} 天（当前：${rawAt}，现在：${now}）`);
  const remindAt = new Date(atMs).toISOString();
  const rawText = typeof text === 'string' ? text : '';
  const trimmed = rawText.trim();
  if (!trimmed) reject('--text 要写提醒内容');
  if ([...trimmed].length > NOTE_TEXT_MAX) reject(`--text 最多 ${NOTE_TEXT_MAX} 个字符（当前：${[...trimmed].length}）`);
  if (rawText.includes('-->') || rawText.includes('<!--')) reject('--text 里不能有 HTML 注释标记');
  if (containsSensitiveId(rawText)) reject('--text 不能包含 64 位设备号或会话号');
  const { text: body } = summarizeNoteText(rawText, { maxLength: NOTE_TEXT_MAX });
  if (!body) reject('--text 要写提醒内容');
  const mark = { from, at: remindAt, created_at: now };
  const posted = gh(['api', '-X', 'POST', commentsPath(root), '-f', `body=批准执行提醒：${from} @ ${remindAt}\n\n${body}\n\n<!-- approve-exec:remind v1 ${JSON.stringify(mark)} -->`]);
  return { ok: true, root, id: posted?.id ?? null, from, at: remindAt, created_at: now, text: body, comment_url: posted?.html_url ?? null };
}

export function remindDone({ gh, rootRef, id, now = nowIso() }) {
  const root = parseIssueRef(rootRef).ref;
  const rawId = String(id ?? '').trim();
  if (!/^[1-9]\d*$/.test(rawId)) reject(`--id 必须是正整数提醒评论号（当前：${id ?? '空'}）`);
  const remindId = Number(rawId);
  if (!Number.isSafeInteger(remindId)) reject(`--id 必须是正整数提醒评论号（当前：${id ?? '空'}）`);
  const login = ghAuthors(gh);
  const comments = readComments(gh, commentsPath(root));
  const found = comments.some((c) => authorAllowed(c.user, login) && c.id === remindId && REMIND_MARK_RE.test(String(c.body ?? '')));
  if (!found) reject(`${root} 没有评论号为 ${remindId} 的有效提醒`);
  for (const c of comments) {
    if (!authorAllowed(c.user, login)) continue;
    const dm = REMIND_DONE_MARK_RE.exec(String(c.body ?? ''));
    if (!dm) continue;
    try {
      const d = JSON.parse(dm[1]);
      if (Number(d?.id) === remindId) {
        return { ok: true, duplicate: true, root, id: remindId, at: d.at ?? c.created_at ?? null, comment_url: c.html_url ?? null };
      }
    } catch { /* 坏标记不采信 */ }
  }
  const mark = { id: remindId, at: now };
  const posted = gh(['api', '-X', 'POST', commentsPath(root), '-f', `body=批准执行提醒已做：#${remindId}\n\n<!-- approve-exec:reminddone v1 ${JSON.stringify(mark)} -->`]);
  return { ok: true, duplicate: false, root, id: remindId, at: now, comment_url: posted?.html_url ?? null };
}

export function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const [cmd] = args._;
  const gh = ghRunner(typeof args['gh-fixture'] === 'string' ? args['gh-fixture'] : null, { owner: typeof args.owner === 'string' ? args.owner : undefined });
  try {
    let out;
    if (cmd === 'add') out = add({ gh, rootRef: args.root, fromRef: args.from, kind: args.kind, text: args.text, broadcast: args.broadcast === true, now: typeof args.now === 'string' ? args.now : nowIso() });
    else if (cmd === 'list') out = list({ gh, rootRef: args.root, since: typeof args.since === 'string' ? args.since : null });
    else if (cmd === 'remind') out = remind({ gh, rootRef: args.root, fromRef: args.from, at: args.at, text: args.text, now: typeof args.now === 'string' ? args.now : nowIso() });
    else if (cmd === 'remind-done') out = remindDone({ gh, rootRef: args.root, id: args.id, now: typeof args.now === 'string' ? args.now : nowIso() });
    else reject(`子命令只能是 add / list / remind / remind-done（当前：${cmd ?? '空'}）`);
    process.stdout.write(`${JSON.stringify(out)}\n`);
    return 0;
  } catch (err) {
    process.stderr.write(`[REJECT] ${err.message}\n`);
    return 2;
  }
}

if (isMain(import.meta.url)) process.exit(main());
