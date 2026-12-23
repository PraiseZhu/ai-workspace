// 只处理宿主提供的来源。消息正文中的身份声明不可信。
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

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

const bare = id => id?.split('::').at(-1);
function belongs(film, sender) {
  return sender && [film.director_session, film.lead, ...(film.workers ?? []).flatMap(w =>
    [w.session_id, w.worker_id, w.managed_by])].some(id => typeof id === 'string' && bare(id) === bare(sender));
}

export function classify({ source, text = '', sender }, films = []) {
  const title = text.trimStart().split('\n', 1)[0];
  if (source === 'scheduler') return /^批准执行\s+[^\s]+#\d+/.test(title) ? 'prioritize' : 'build';
  if (!['session', 'worker'].includes(source)) return 'keep';
  for (const [kind, label] of videoKinds) {
    if (title.startsWith('[视频] ' + label + ' ')) return videoAllowed(kind, text) ? 'build' : 'forward';
  }
  if (/^\[批准执行\] (交接验收|改总 issue 范围|需要用户点名|事故或卡住)(\s|$)|^\[巡检\]|^巡检/.test(title)) return 'build';
  if (/^(批准执行\s|派单|请派出|视频开工|\[派单\])/.test(title)) return 'dispatch';
  if (execution(text)) return 'forward';
  return films.some(f => belongs(f, sender)) || /^\[视频\]/.test(title) ? 'forward' : 'build';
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
    // 从后往前提，保留派单间的相对次序。用户输入之前不插队。
    const start = rows.findLastIndex(r => r.category === 'keep') + 1;
    const tail = rows.slice(start);
    if (tail.some((r, i) => r.category === 'dispatch' && tail.slice(0, i).some(p => p.category !== 'dispatch'))) {
      for (const row of tail.reverse()) {
        if (row.category === 'dispatch') actions.push({ id: row.id, op: 'move', position: start });
      }
    }
  }
  return { busy, rows, actions, priority };
}


export function snapshot(db, build, films) {
  const result = db.prepare('SELECT payload FROM agent_input_queue_snapshots WHERE session_id=?').get(bare(build));
  const items = result ? JSON.parse(result.payload) : [];
  if (!Array.isArray(items)) throw new Error('排队快照格式错误');
  return items.map(item => {
    const source = item.origin?.kind ?? 'keep';
    const sender = item.origin?.senderSessionId;
    const text = ['session', 'worker', 'scheduler'].includes(source) ? item.text : '';
    const at = item.hostAcceptedAtMs ?? Date.parse(item.chatMessage?.createdAt);
    if (!item.clientId || typeof text !== 'string' || !Number.isFinite(at)) throw new Error('排队消息字段缺失');
    const matches = films.filter(f => belongs(f, sender) || text.includes(f.ref));
    return { id: item.clientId, source, sender, text, at, consuming: Boolean(item.consuming || item.held),
      ref: matches.length === 1 ? matches[0].ref : null };
  });
}

export async function inspect({ build, films, known, at }) {
  const { DatabaseSync } = await import('node:sqlite');
  const { discoverDatabase } = await import('./missed-demand-hook.mjs');
  const db = new DatabaseSync(discoverDatabase(), { readOnly: true, timeout: 3000 });
  try {
    const session = db.prepare('SELECT id, model, agent_kind, status FROM sessions WHERE id=?');
    const lookup = db.prepare("SELECT id FROM sessions WHERE instr(title,?)>0 AND status='active'");
    const active = films.filter(f => f.status === 'active').map(f => {
      const ref = f.codename;
      const registered = (f.workers ?? []).filter(w => !w.archived && !['closed','removed','replaced','finished','released','inactive','archived'].includes(w.status));
      const leaders = registered.filter(w => ['lead','director'].includes(w.role) || w.model_group === 'video-lead');
      const lead = Object.hasOwn(known, ref) ? known[ref] : null;
      const ids = new Set([lead, ...lookup.all('lead-' + ref + '验收').map(x => x.id),
        ...leaders.map(w => w.session_id), f.director_session].filter(Boolean).map(bare));
      const makers = registered.filter(w => w.model_group === 'video-make' || w.role === 'make').map(w => w.session_id);
      const producing = new Set([...makers, ...(f.orders ?? []).filter(o => ['order','collect'].includes(o.type))
        .map(o => o.owner)].filter(Boolean).map(bare));
      const read = id => {
        const row = session.get(bare(id));
        return { id, online: row ? row.status === 'active' : null, producing: producing.has(bare(id)),
          current_route: { model: row?.model, harness: row?.agent_kind } };
      };
      // 独立验收会话存在时，保留旧导演的制作身份，不改原片登记。
      const others = [...ids].filter(id => id !== bare(f.director_session) && read(id).online);
      if (others.length && f.director_session) producing.add(bare(f.director_session));
      const seats = [...producing].filter(id => session.get(id)).map(read);
      return { ref, director_session: f.director_session, workers: registered, lead,
        candidates: [...ids].map(read), makers: seats, complete: makers.every(id => id && session.get(bare(id))) };
    });
    const queue = snapshot(db, build, active);
    const result = plan(queue, at, active);
    return { films: active, plan: result, queue: queue.map(({text, ...meta}) => meta) };
  } finally {
    db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const input = JSON.parse(readFileSync(0, 'utf8'));
  const result = process.argv[2] === '--inspect' ? await inspect(input)
    : Array.isArray(input) ? plan(input) : { category: classify(input, input.films) };
  console.log(JSON.stringify(result));
}
