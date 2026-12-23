// 只处理宿主提供的来源。消息正文中的身份声明不可信。
import { readFileSync, renameSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { isMain } from '../../approve-exec/scripts/lib/common.mjs';
import { withLock } from '../../approve-exec/scripts/lib/state-lock.mjs';
import { seat } from '../../approve-exec/scripts/lib/seat-check.mjs';
import { checkLead } from '../../video-studio/scripts/lib/reconcile-rules.mjs';

const bare = id => id?.split('::').at(-1);
function isLead(film, sender) {
  if (!sender) return false;
  return [film.lead, ...(film.candidates ?? []).filter(c => c && c.producing === false).map(c => c.id)]
    .some(id => typeof id === 'string' && bare(id) === bare(sender));
}
function belongs(film, sender) {
  if (!sender || isLead(film, sender)) return false;
  return [film.director_session, ...(film.makers ?? []).map(m => m.id), ...(film.workers ?? []).flatMap(w =>
    [w.session_id, w.worker_id, w.managed_by])].some(id => typeof id === 'string' && bare(id) === bare(sender));
}

export function classify({ source, text = '', sender }, films = []) {
  const title = text.trimStart().split('\n', 1)[0];
  if (source === 'scheduler') return /^批准执行\s+[^\s]+#\d+/.test(title) ? 'prioritize' : 'build';
  if (!['session', 'worker', 'orca'].includes(source)) return 'keep';
  if (/(?<![a-z0-9])(?:scope|budget|egress|shotmodel|g[0-3])-v\d+(?![a-z0-9])/i.test(text)
      && /签发|暂缓|撤回|冻结/.test(text)) return 'build';
  // 收件兼容旧关卡，签字材料优先。发件端仍要求新版指纹。
  if (/approvals\/requests\/[^\s]+\.json\b|acceptance\/requests\/[^\s]+/iu.test(text)
      || /^\[视频\]\s*(需要你确认|交片验收|改范围签字|成片终验)/.test(title)) return 'build';
  if (/^\[批准执行\] (交接验收|改总 issue 范围|需要用户点名|事故或卡住)(\s|$)|^\[巡检\]|^巡检/.test(title)) return 'build';
  if (/^(批准执行\s|派单|请派出|视频开工|\[派单\])/.test(title)) return 'dispatch';
  if (/^批准执行待验收(?:\s|$)/.test(title)) return 'forward';
  if (/^\[视频\]\s*事故或卡住/.test(title)) return 'build';
  return films.some(f => belongs(f, sender)) ? 'forward' : 'build';
}

export function plan(queue, now = Date.now(), films = []) {
  const pending = queue.filter(row => !row.consuming);
  const busy = pending.length >= 3 || pending.some(row =>
    Number.isFinite(row.at) && now - row.at >= 900_000);
  const rows = pending.map(row => ({
    id: row.id, source: row.source, category: classify(row, films), at: row.at,
  }));
  const actions = [];
  for (const row of rows) {
    // 不等积压才转发。单条误投也要在本轮处理。
    if (row.category === 'forward') actions.push({ id: row.id, op: 'forward' });
  }
  const priority = rows.filter(r => ['prioritize', 'dispatch'].includes(r.category)).map(r => r.id);
  if (busy) {
    // 在用户消息和投递中条目之间分段提优，不跨越受保护条目。
    const byId = new Map(rows.map(r => [r.id, r]));
    let start = 0;
    let waiting = false;
    queue.forEach((item, index) => {
      const row = byId.get(item.id);
      if (!row || row.category === 'keep') {
        start = index + 1;
        waiting = false;
      } else if (row.category === 'dispatch') {
        if (waiting) actions.push({ id: row.id, op: 'move', position: start });
        start++;
      } else waiting = true;
    });
  }
  return { busy, rows, actions, priority };
}


export function snapshot(db, build, films, warnings = []) {
  const result = db.prepare('SELECT payload FROM agent_input_queue_snapshots WHERE session_id=?').get(bare(build));
  const items = result ? JSON.parse(result.payload) : [];
  if (!Array.isArray(items)) throw new Error('排队快照格式错误');
  const queue = [];
  const seen = new Set();
  items.forEach((item, index) => {
    if (item && typeof item === 'object' && !Array.isArray(item) && typeof item.type === 'string') return;
    const keepMalformed = (reason) => {
      warnings.push(`排队条目 #${index + 1} ${reason}，已保留原处`);
      let id = `__malformed_${index}__`;
      while (seen.has(id)) id += '_';
      seen.add(id);
      queue.push({ id, source: 'keep', sender: undefined, text: '', at: null,
        consuming: Boolean(item?.consuming || item?.held), ref: null, malformed: reason });
    };
    if (!item || typeof item !== 'object' || Array.isArray(item)) return keepMalformed('结构异常');
    const origin = item.origin && typeof item.origin === 'object' && !Array.isArray(item.origin) ? item.origin : null;
    const source = origin?.kind ?? 'keep';
    const sender = origin?.senderSessionId;
    const text = ['session', 'worker', 'orca', 'scheduler'].includes(source) ? item.text : '';
    const at = item.hostAcceptedAtMs ?? Date.parse(item.chatMessage?.createdAt);
    const id = typeof item.clientId === 'string' && item.clientId.trim() ? item.clientId : null;
    if (!id) return keepMalformed('缺少消息号');
    if (seen.has(id)) return keepMalformed('重复消息号');
    if (typeof text !== 'string') return keepMalformed('正文类型异常');
    if (!Number.isFinite(at)) return keepMalformed('时间字段缺失');
    seen.add(id);
    const matches = /^批准执行待验收(?:\s|$)/.test(text.trimStart()) ? [] : films.filter(f => belongs(f, sender));
    queue.push({ id, source, sender, text, at, consuming: Boolean(item.consuming || item.held),
      ref: matches.length === 1 ? matches[0].ref : null });
  });
  return queue;
}

const stateDir = () => process.env.VIDEO_STUDIO_STATE_DIR || join(homedir(), '.local', 'state', 'video-studio');
function registry(directory) {
  try {
    const data = JSON.parse(readFileSync(join(directory, 'film-seats.json'), 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('主控登记格式异常');
    return data;
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

export function register({ ref, lead, makers, replace }, directory = stateDir()) {
  function fromDigest(digest) {
    const id = digest?.session_id;
    if (!digest?.ok || typeof id !== 'string' || !bare(id) || /\s/.test(id) || digest.archived || digest.closed) {
      throw new Error('缺有效会话回执');
    }
    return { id, current_route: seat(digest.current_route) };
  }
  if (typeof ref !== 'string' || !ref.trim() || !Array.isArray(makers) || !makers.length) {
    throw new Error('需要片子代号和制作方回执');
  }
  const candidate = { ...fromDigest(lead), online: true, producing: lead.producing };
  const production = makers.map(fromDigest);
  if (checkLead({ candidates: [candidate], makers: production, complete: true }).action !== 'use') {
    throw new Error('主控与制作未错开或未核实职责');
  }
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, 'film-seats.json');
  return withLock(path + '.lock', () => {
    const entries = registry(directory);
    const old = Object.hasOwn(entries, ref) && entries[ref].lead.id;
    if (old && old !== candidate.id && old !== replace) throw new Error('已有主控，需核实旧登记');
    const next = { ...entries, [ref]: { lead: candidate, makers: production } };
    const temp = path + '.' + process.pid;
    writeFileSync(temp, JSON.stringify(next), { flag: 'wx', mode: 0o600 });
    renameSync(temp, path);
    return { ok: true, registered: true };
  });
}

export async function inspect({ build, films, at, directory = stateDir() }) {
  const entries = registry(directory);
  const { DatabaseSync } = await import('node:sqlite');
  const { discoverDatabase } = await import('./missed-demand-hook.mjs');
  const db = new DatabaseSync(discoverDatabase(), { readOnly: true, timeout: 3000 });
  try {
    const session = db.prepare('SELECT id, model, agent_kind, status FROM sessions WHERE id=?');
    const active = films.filter(f => f.status === 'active').map(f => {
      const ref = f.codename;
      const registered = (f.workers ?? []).filter(w => !w.archived && !['closed','removed','replaced','finished','released','inactive','archived'].includes(w.status));
      const entry = Object.hasOwn(entries, ref) ? entries[ref] : null;
      const lead = entry?.lead.id;
      const makers = registered.filter(w => w.model_group === 'video-make' || w.role === 'make').map(w => w.session_id);
      const producing = new Set([...makers, ...(f.orders ?? []).filter(o => ['order','collect'].includes(o.type))
        .map(o => o.owner)].filter(Boolean).map(bare));
      const read = ({ id, current_route }) => {
        const row = session.get(bare(id));
        return { id, online: row ? row.status === 'active' : null, producing: producing.has(bare(id)),
          current_route: row ? { model: row.model, harness: row.agent_kind } : current_route };
      };
      const seats = (entry?.makers ?? []).map(read);
      for (const id of producing) {
        if (!seats.some(m => bare(m.id) === id) && session.get(id)) seats.push(read({ id }));
      }
      return { ref, directory: f.directory, director_session: f.director_session, workers: registered, lead,
        candidates: entry ? [read(entry.lead)] : [], makers: seats,
        complete: Boolean(entry) && makers.every(id => id && seats.some(m => bare(m.id) === bare(id))) };
    });
    const warnings = [];
    const queue = snapshot(db, build, active, warnings);
    for (const film of active) {
      const related = queue.filter(q => q.sender && (q.ref === film.ref || q.text.includes(film.ref)));
      film.senders = [...new Set(related.map(q => q.sender))];
      film.requestQueued = queue.some(q => q.text.startsWith('[视频] 事故或卡住 ' + film.ref + '\n')
        && q.text.includes('缺独立验收主控'));
    }
    const result = plan(queue, at, active);
    const forward = new Set(result.actions.filter(a => a.op === 'forward').map(a => a.id));
    return { films: active, plan: result, queue: queue.map(({ text, ...meta }) =>
      forward.has(meta.id) && meta.ref ? { ...meta, text } : meta), warnings };
  } finally {
    db.close();
  }
}

if (isMain(import.meta.url)) {
  const input = JSON.parse(readFileSync(0, 'utf8'));
  const result = process.argv[2] === '--register' ? register(input)
    : process.argv[2] === '--inspect' ? await inspect(input)
    : Array.isArray(input) ? plan(input) : { category: classify(input, input.films) };
  console.log(JSON.stringify(result));
}
