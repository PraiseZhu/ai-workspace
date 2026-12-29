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
  return [film.lead?.id ?? film.lead, ...(film.candidates ?? []).filter(c => c && c.producing === false).map(c => c.id)]
    .some(id => typeof id === 'string' && bare(id) === bare(sender));
}
function belongs(film, sender) {
  if (!sender || isLead(film, sender)) return false;
  return [film.director_session, ...(film.makers ?? []).map(m => m.id), ...(film.workers ?? []).flatMap(w =>
    [w.session_id, w.worker_id, w.managed_by])].some(id => typeof id === 'string' && bare(id) === bare(sender));
}

// 主控来信中仅「请 BUILD 看图判单镜/单只手」退回主控；拿不准或涉及签字、名额、预算、范围、放行、工具故障、事故一律留给 BUILD。
const LEAD_RETURN_ESCAPE = /复看后仍说不清[\s\S]{0,24}(?:影响)?(?:范围|名额)/;
const LEAD_STAY_PATTERNS = [
  /补\s*(?:一|个|一个)?\s*席/,
  /名额|预算|额度|范围|超支|放行|签字|(?:多出|多花|多要|再给我?|还要给我?|加|增加|新增|补|再出)\s*(?:\d+(?:\.\d+)?|[一二两三四五六七八九十几半]+)\s*(?:张|条|秒)/,
  /(?:逐张)?签例外|作为本片例外|点名签掉|明确准许[^\n。]{0,16}下单|审批|批准|批一下|签(?:发|批|字|署|一下|下|掉)|(?:请|要|麻烦|帮忙)(?:\s*BUILD\s*|您|你)?(?:审批|批准|签)(?:一下|下)?\s*(?:scope|budget|egress|shotmodel|g[0-3])-v\d+|(?<![a-z0-9])(?:scope|budget|egress|shotmodel|g[0-3])-v\d+(?![a-z0-9])[^\n。]{0,12}(?:请(?:\s*BUILD\s*|您|你)?(?:审批|签)|送(?:\s*BUILD\s*|您|你)签|待签)|送签(?:文件|包[：:]|\s*(?:scope|egress|budget|g[0-3]))/i,
  /合计\s*\d+\s*张图|(?:写|并)进\s*scope-v\d+|签\s*scope-v\d+\s*时/i,
  /(?:申请|请求|建议|请(?:\s*BUILD\s*|您|你)?定|要(?:\s*BUILD\s*|您|你)定)[^\n。]{0,40}(?:换镜|换成\s*[A-Z]\d+|重出\s*\d+\s*条|新增\s*\d+\s*(?:张|条))/i,
  /需要(?:您|你)定怎么办|请把这(?:两|几)个包[^\n。]{0,20}一起定|请(?:您|你)定下面(?:两|三|几)件事/,
  /(?:能不能|请(?:\s*BUILD\s*|您|你)?定|建议|准许|要(?:\s*BUILD\s*|您|你)决定|需要)[^\n。]{0,48}(?:补派|重派|(?:再)?补(?:一)?(?:次|席|个|位|名)|补验一(?:次|张)|重出一个?题包|换[^\n。]{0,16}对照格)/i,
  /(?:照规定|规则写明[^\n。]{0,12})?停下报|补验次数(?:也)?用完|缺有效答卷|(?:答卷|(?:\b|[A-Z]\s*)卷)[^\n。]{0,8}作废|原包[^\n。]{0,12}补派|(?:再)?补派(?:一(?:次|席|个|位|名)|验片员)|(?:再)?补(?:一)?(?:席|个|位|名)[^\n。]{0,6}验片员|各补派一席|通用补验规则/,
  /误单|怎么入账|入账|重下一条|用正确的[^\n。]{0,12}重下/,
  /(?:再|重新)(?:上)?传|上传许可|外传许可|(?<![a-z0-9])egress-v\d+(?![a-z0-9])/i,
  /工具[^\n。]{0,8}(?:不收|不会|登不了|问题|报错|失败|故障)|修工具|(?:交卷|登记)失败|格式不合|BAD_SCHEMA|INTERNAL_ERROR|登记办法|怎么登|撞车|不收手部更正|独立性检查[^\n。]{0,12}拒收|在\s*#\d+\s*里加一条|并进[^\n。]{0,16}#\d+/,
  /剩余空间|空间(?:只剩|不足|掉到)|磁盘|硬盘|停派|停片|事故|卡住|腾出空间|清出[^\n。]{0,12}(?:GB|GiB)|工具故障|故障/,
];
const LEAD_REDO_COUNT = /重出\s*(?:\d+(?:\.\d+)?|[一二两三四五六七八九十几半]+)\s*(?:张|条|秒)/;
const LEAD_REDO_STATUS_NOTE = /比(?:你列的?|清单)多一?项[^\n]{0,160}重出\s*(?:\d+(?:\.\d+)?|[一二两三四五六七八九十几半]+)\s*(?:张|条|秒)[^\n]{0,60}(?:全片)?总额不变/;
const LEAD_REDO_DIRECT_REQUEST = /(?:请|麻烦|需要|能否|可不可以|申请|请求|建议|准许|帮忙|另外|得|直接)\s*重出\s*(?:\d+(?:\.\d+)?|[一二两三四五六七八九十几半]+)\s*(?:张|条|秒)/;
const LEAD_ASK_BUILD_VISUAL =
  /(?:请|报|由|让)(?:\s*BUILD\s*|您|你)?(?:亲自)?(?:看(?:原图|图|画面|这(?:两|一)?张(?:图)?|一处)|看一眼(?!\s*(?:进度|进展|状态|汇总|台账))|看(?:一下|一看)(?!\s*(?:进度|进展|状态|汇总|台账))[^\n。]{0,12}(?:原图|图|画面|手|指|臂|首帧|尾帧|视频|这(?:一)?(?:张|镜|只|处)|定|判)|判(?:读|断|定)?|来定|定(?:一下|一处|一只|这(?:一只|一处|个|张)))|按规则报(?:\s*BUILD\s*|您|你)定|(?:请|要|报)(?:\s*BUILD\s*|您|你)?定[：:]\s*[^\n]*(?:哪只手|左臂|右臂|左手|右手|是不是|算不算|有没有|对不对|画面|手)|单镜(?:画面)?判(?:读|断)|看图判(?:读|断)|判(?:读|断)单(?:镜|只手)/i;
const LEAD_VISUAL_SUBJECT =
  /一只手|一处手部|手部旁读|手部不一致|手部争议|握笔|握杯|左臂|右臂|左手|右手|指尖|长指|拇指|小指|义手|手指|多一?指|少一?指|粘连|画短|哪只手|哪条手臂|单镜(?:画面)?|画面(?:判断|判读|争议|不一致|对不对|细节|穿帮)|(?:首帧|尾帧|单镜|这(?:一)?(?:张图|镜|处))[^\n。]{0,16}(?:不一致|拿不准|对不对|穿帮|有没有缺陷|算不算缺陷)/;

function isLeadSingleShotReview(text) {
  if (typeof text !== 'string' || !text.trim()) return false;
  if (LEAD_RETURN_ESCAPE.test(text)) return false;
  if (LEAD_STAY_PATTERNS.some(re => re.test(text))) return false;
  if (text.split(/\n+/).some(p =>
    LEAD_REDO_COUNT.test(p) && (LEAD_REDO_DIRECT_REQUEST.test(p) || !LEAD_REDO_STATUS_NOTE.test(p))
  )) return false;
  return LEAD_ASK_BUILD_VISUAL.test(text) && LEAD_VISUAL_SUBJECT.test(text);
}

function resolveSenderFilms(sender, text, films) {
  const makerFilms = films.filter(f => belongs(f, sender));
  const leadFilms = films.filter(f => isLead(f, sender));
  if (makerFilms.length && leadFilms.length) {
    const namedLead = leadFilms.filter(f => f.ref && text.includes(f.ref));
    const namedMaker = makerFilms.filter(f => f.ref && text.includes(f.ref));
    if (namedLead.length && !namedMaker.length) return { role: 'lead', films: namedLead };
    return { role: 'maker', films: namedMaker.length ? namedMaker : makerFilms };
  }
  if (makerFilms.length) return { role: 'maker', films: makerFilms };
  if (leadFilms.length) return { role: 'lead', films: leadFilms };
  return { role: 'other', films: [] };
}

const leadTitles = ['改范围签字', '开拍交定稿', '成片终验', '事故或卡住'];
const reply = '执行细节请主控自行决定。如需 BUILD 处理，请按以下格式之一写首行并重发，下一行附材料：\n'
  + leadTitles.map(kind => '[视频] ' + kind + ' <片子代号>').join('\n');

function strictLead(sender, text, films) {
  const resolved = resolveSenderFilms(sender, text, films);
  return resolved.role === 'lead' && resolved.films.some(f => f.preproduction || f.fourTitles);
}

export function classify({ source, text = '', sender }, films = []) {
  const title = text.trimStart().split('\n', 1)[0];
  if (source === 'scheduler') return /^批准执行\s+[^\s]+#\d+/.test(title) ? 'prioritize' : 'build';
  if (!['session', 'worker', 'orca'].includes(source)) return 'keep';
  if (strictLead(sender, text, films)) {
    return leadTitles.some(kind => {
      const prefix = '[视频] ' + kind + ' ';
      return title.startsWith(prefix) && title.slice(prefix.length).trim();
    }) ? 'build' : 'return';
  }
  if (/(?<![a-z0-9])(?:scope|budget|egress|shotmodel|g[0-3])-v\d+(?![a-z0-9])/i.test(text)
      && /签发|暂缓|撤回|冻结/.test(text)) return 'build';
  // 收件兼容旧关卡，签字材料优先。发件端仍要求新版指纹。
  if (/approvals\/requests\/[^\s]+\.json\b|acceptance\/requests\/[^\s]+/iu.test(text)
      || /^\[视频\]\s*(需要你确认|交片验收|改范围签字|成片终验)/.test(title)) return 'build';
  if (/^\[批准执行\] (交接验收|改总 issue 范围|需要用户点名|事故或卡住)(\s|$)|^\[巡检\]|^巡检/.test(title)) return 'build';
  if (/^(批准执行\s|派单|请派出|视频开工|\[派单\])/.test(title)) return 'dispatch';
  if (/^批准执行待验收(?:\s|$)/.test(title)) return 'forward';
  if (/^\[视频\]\s*事故或卡住/.test(title)) return 'build';
  const resolved = resolveSenderFilms(sender, text, films);
  if (resolved.role === 'maker') return 'forward';
  if (resolved.role === 'lead') return isLeadSingleShotReview(text) ? 'return' : 'build';
  return 'build';
}

export function plan(queue, now = Date.now(), films = []) {
  const pending = queue.filter(row => !row.consuming);
  const busy = pending.length >= 3 || pending.some(row =>
    Number.isFinite(row.at) && now - row.at >= 900_000);
  const rows = pending.map(row => ({
    id: row.id, source: row.source, category: classify(row, films), at: row.at,
  }));
  const actions = [];
  for (const [index, row] of rows.entries()) {
    // 不等积压才转发或退回主控。单条误投也要在本轮处理。
    if (row.category === 'forward') actions.push({ id: row.id, op: 'forward' });
    else if (row.category === 'return') {
      const item = pending[index];
      actions.push({ id: row.id, op: 'return', ...(strictLead(item.sender, item.text, films) ? { reply } : {}) });
    }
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
    const category = classify({ source, text, sender }, films);
    let ref = null;
    if (category === 'return') {
      const { films: leadMatches } = resolveSenderFilms(sender, text, films);
      if (leadMatches.length === 1) ref = leadMatches[0].ref;
      else if (leadMatches.length > 1) {
        const named = leadMatches.filter(f => f.ref && text.includes(f.ref));
        if (named.length === 1) ref = named[0].ref;
      }
    } else if (!/^批准执行待验收(?:\s|$)/.test(text.trimStart())) {
      const matches = films.filter(f => belongs(f, sender));
      if (matches.length === 1) ref = matches[0].ref;
      else if (matches.length > 1) {
        const named = matches.filter(f => f.ref && text.includes(f.ref));
        if (named.length === 1) ref = named[0].ref;
      }
    }
    queue.push({ id, source, sender, text, at, consuming: Boolean(item.consuming || item.held), ref });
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

export function register({ ref, lead, makers = [], replace, endedMakers }, directory = stateDir()) {
  function fromDigest(digest) {
    const id = digest?.session_id;
    if (!digest?.ok || typeof id !== 'string' || !bare(id) || /\s/.test(id) || digest.archived || digest.closed) {
      throw new Error('缺有效会话回执');
    }
    return { id, current_route: seat(digest.current_route) };
  }
  if (typeof ref !== 'string' || !ref.trim() || !Array.isArray(makers)) {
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
    const preproduction = production.length === 0;
    if (preproduction && old && entries[ref].makers?.length) {
      const previous = entries[ref].makers;
      const pending = new Set(previous.map(m => m.id));
      if (replace !== old || bare(candidate.id) === bare(old) || !Array.isArray(endedMakers)) {
        throw new Error('已有制作方，不能省略制作方回执');
      }
      for (const digest of endedMakers) {
        const busy = ['running', 'provisioning'].includes(digest?.phase) ||
          (digest?.queued_count != null && digest.queued_count !== 0) ||
          Boolean(digest?.running || digest?.tool_in_flight || digest?.queue_block || digest?.queue_paused);
        const finished = digest?.phase === 'finished' && digest.queued_count === 0 && !busy;
        if (digest?.ok !== true || !pending.delete(digest.session_id) || busy ||
            (digest.archived !== true && !finished)) {
          throw new Error('旧制作方回执不匹配或会话未结束');
        }
      }
      if (pending.size) throw new Error('缺旧制作方结束回执');
      if (previous.some(m => bare(m.id) === bare(candidate.id))) {
        throw new Error('新主控不能是旧制作方会话');
      }
    }
    const fourTitles = preproduction || Boolean(old && entries[ref].fourTitles);
    const next = { ...entries, [ref]: { lead: candidate, makers: production, preproduction, fourTitles } };
    const temp = path + '.' + process.pid;
    writeFileSync(temp, JSON.stringify(next), { flag: 'wx', mode: 0o600 });
    renameSync(temp, path);
    return { ok: true, registered: true, preproduction };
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
      return { ref, preproduction: entry?.preproduction, fourTitles: entry?.fourTitles, directory: f.directory, director_session: f.director_session, workers: registered, lead,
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
    const ret = new Set(result.actions.filter(a => a.op === 'return').map(a => a.id));
    return { films: active, plan: result, queue: queue.map(({ text, ...meta }) =>
      (forward.has(meta.id) && meta.ref) || ret.has(meta.id) ? { ...meta, text } : meta), warnings };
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
