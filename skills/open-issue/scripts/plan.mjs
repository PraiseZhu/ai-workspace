import { delivery as knowledgeDelivery, localKnowledge } from '../../approve-exec/scripts/lib/knowledge-delivery.mjs';
import { registerSource, validateSource } from '../../build-accept/scripts/backfill.mjs';
import { DEFERRED_KINDS, ENGINEERING_KINDS, originPrivateMarkers, taskKind, validateInput } from './lib/plan-input.mjs';
import { isDeepStrictEqual } from 'node:util';
import { syncBoardIssue } from '../../build-accept/scripts/board-sync.mjs';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isMain } from '../../approve-exec/scripts/lib/common.mjs';
import { ancestors, checkSplit, splitRow } from '../../approve-exec/scripts/lib/split-check.mjs';
import { readRepoCard } from '../../approve-exec/scripts/lib/repo-card.mjs';
import { assertRealEnv, parseIssueRef, sectionText, splitSections, toScList, toScope } from '../../approve-exec/scripts/lib/issue.mjs';

const valid = value => typeof value === 'string' && !!value.trim();
const parentTitle = title => title.trim().replace(/^(?:\[总\]\s*)+/, '');
const list = value => Array.isArray(value) ? value : [];
const record = x => x && typeof x === 'object' && !Array.isArray(x);
const held = issue => list(issue?.labels).some(label => String(label?.name ?? label).toLowerCase() === 'hold');
const scope = row => Object.entries(row.files ?? {}).map(([path,why]) => '- `'+path+'`：'+why).join('\n');
// 与派单共用范围展开规则，包含测试通配符授予的夹具写入权限。
const writes = row => toScope(scope(row),row.id);
const criteria = row => list(row.sc).map((line,i) => '- [ ] SC'+(i+1)+' '+line).join('\n');
const edges = (row, hardOnly=false) => [...list(row.wait).map(w=>w?.from), ...list(row.uses).filter(u=>!hardOnly || !u?.parallel).map(u=>u?.from), ...(hardOnly ? [] : list(row.after)), ...row.backport ? [row.backport] : []];

const normText = s => String(s ?? '').replace(/\s+/g, ' ').trim();
const stripInline = s => normText(s).replace(/`([^`]+)`/g, '$1').replace(/\*\*([^*]+)\*\*/g, '$1');
const HARD_CONSTRAINT_RE = /为零|为\s*0\b|零次|0\s*次|不得|不能|禁止|严禁|绝不|不可|不应|不许|拒绝|拦截|阻止|停止|必须|须|零|无外送|不外送|不发送|不再发送|不写入|不覆盖|不改|不触发|不再触发|阻断/;
const SOFT_PROMPT_RE = /仅提示|只提示|仅提醒|只提醒|提示操作者|提示用户|提醒操作者|提醒用户|提示|提醒|告知|警告|建议|通知|记录日志/;
const OVERRIDE_RE = /(?:不再(?:要求|适用|生效|有效|执行|约束|保留|强制|限制|拦截|阻断|校验|检查)|不(?:要求|适用|生效|成立|强制|限制|予执行)|无效|失效|废止|废弃|作废|(?:已|被)?(?:取消|废止|废弃|作废|删除|移除|撤除|撤销|停用|解除|免除|豁免|放宽|降级|忽略|跳过|放弃|剔除)|无需|不必|可跳过|可忽略|除外|暂缓执行|停止执行|改为|改成|替换为|仅提示|只提示|仅提醒|只提醒)/;
const PROHIBITED_ACTION_WORDS = new Set(['删除', '移除', '取消', '撤除', '撤销', '跳过', '忽略', '停用', '解除', '放弃', '剔除']);
const PROHIBIT_BEFORE_ACTION_RE = /(?:禁止|不得|不能|严禁|绝不|不可|不应|不许|勿)[^，。；;！？!?\n]{0,8}$/;
const DEONTIC_PROHIBIT_RE = /(?:不得|不能|禁止|严禁|绝不|不可以|不允许|不可|不应|不许|勿)/;
const DIRECT_NEG_RE = /(?:不涉及|不包含|不含|不做|不纳入|排除|暂不|不自动|无需|不必|免于|不再|不|未)(?:同时|另外|此外)?\s*$/;
const CONTRAST_PIVOT_RE = /(?:[，。；;！？!?]|但是|但|不过|然而|反而|却|而是|同时|另外|此外|(?<!不|禁止|严禁|勿)(?:必须|务必|仍须|仍应|仍要))/g;
const ADDITIVE_CONNECTOR_RE = /^(?:同时|另外|此外)$/;
const PROHIBIT_CONNECTOR_PREFIX_RE = /(?:(?:不得|不能|禁止|严禁|绝不|不可以|不允许|不可|不应|不许|勿)(?:(?:允许|可以|让|直接|擅自|私自|自行|自动|随意|任意|提前|预先|默认|隐式|再|继续|就|便|即|仍|还|也|又|一并|一同|顺带|顺便|借机|去|来)|(?:在|于|未|没有|无)[^，。；;！？!?\n]{1,40}?(?:之前|以前|前|期间|之时|时|之下|下|之内|内|之中|中|情况下|情形下|条件下)|(?:未经过|未经|不经过|不经|未取得|未获得|未获|未通过|未完成|未满足|无)[^，。；;！？!?\n]{0,20}?(?:审批|批准|授权|评审|审核|评估|复核|确认|同意|验收|许可|核准|签署|签字|检查|校验|验证|备案|报备|放行|会签)){0,6}|(?:不涉及|不包含|不含|不做|不纳入|排除|暂不|不自动|无需|不必|免于|不再))\s*$/;
const LAYER_WORD_RE = /^(?:static|unit|contract|browser-fixture|github-live|cindy-mac|cindy-windows|cindy-linux|paid)$/i;
const PATH_LIKE_RE = /^[A-Za-z0-9_.@*-]+(?:\/[A-Za-z0-9_.@*[\]-]+)+$|^[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,8}$/;
const STOP_CHARS = new Set([...'的了和与或及在对将把被给按从到以用为是有无不非未得能可应须必要需请只仅都均仍再也后前时中内改做']);

function stripSiblingExpecteds(targetText, expText, siblingExpecteds, sectionName) {
  let out = String(targetText ?? '');
  const parts = [];
  for (const raw of list(siblingExpecteds)) {
    const candidates = [normText(raw)];
    if (sectionName === 'sc') {
      const body = parseScParts(raw).body;
      if (body) candidates.push(body);
    }
    for (const sib of candidates) {
      if (!sib || sib === expText || expText.includes(sib)) continue;
      if (sib.includes(expText)) {
        for (const seg of sib.split(expText)) {
          const trimmed = seg.replace(/^[，。；;、\s]+|[，。；;、\s]+$/g, '');
          if (trimmed.length >= 2 && !expText.includes(trimmed)) parts.push(trimmed);
        }
      } else {
        parts.push(sib);
      }
    }
  }
  const unique = [...new Set(parts)].sort((a, b) => b.length - a.length);
  for (const sib of unique) {
    out = out.replaceAll(sib, ' ');
  }
  return out;
}

function hasNewOverride(targetText, expText, siblingExpecteds = [], sectionName = '') {
  const re = new RegExp(OVERRIDE_RE.source, 'g');
  const expMatches = new Set([...String(expText ?? '').matchAll(re)].map(m => m[0]));
  const cleaned = stripSiblingExpecteds(targetText, expText, siblingExpecteds, sectionName);
  for (const m of cleaned.matchAll(re)) {
    if (expMatches.has(m[0])) continue;
    if (PROHIBITED_ACTION_WORDS.has(m[0])) {
      const before = cleaned.slice(Math.max(0, m.index - 16), m.index);
      if (PROHIBIT_BEFORE_ACTION_RE.test(before)) continue;
    }
    return true;
  }
  return false;
}

function hasPrivateMarker(value, markers) {
  if (!markers.length || value === null || value === undefined) return false;
  if (typeof value === 'string') return markers.some(m => value.includes(m));
  if (Array.isArray(value)) return value.some(item => hasPrivateMarker(item, markers));
  if (record(value)) {
    for (const [k, v] of Object.entries(value)) {
      if (hasPrivateMarker(k, markers) || hasPrivateMarker(v, markers)) return true;
    }
  }
  return false;
}

function redactString(text, markers) {
  let out = String(text ?? '');
  for (const marker of markers) out = out.replaceAll(marker, '[已脱敏]');
  return out;
}

function redactDeep(value, markers) {
  if (!markers.length) return value;
  if (typeof value === 'string') return redactString(value, markers);
  if (Array.isArray(value)) return value.map(item => redactDeep(item, markers));
  if (record(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactDeep(v, markers);
    return out;
  }
  return value;
}

function contentTokens(text) {
  const cleaned = stripInline(text)
    .replace(/验证[：:][^。\n]*/g, ' ')
    .replace(/（测试点[：:][^）]*）/g, ' ')
    .replace(/\(测试点[：:][^)]*\)/g, ' ');
  const tokens = new Set();
  for (const m of cleaned.matchAll(/[A-Za-z0-9_./-]+/g)) {
    if (m[0].length >= 2) tokens.add(m[0].toLowerCase());
  }
  for (const ch of cleaned) {
    if (/[\u4e00-\u9fff]/.test(ch) && !STOP_CHARS.has(ch)) tokens.add(ch);
  }
  return tokens;
}

function extractScopePaths(text) {
  const paths = new Set();
  try {
    for (const p of toScope(text, 'scope')) paths.add(p.replace(/^\.\//, ''));
  } catch {
    for (const m of String(text ?? '').matchAll(/`([^`]+)`/g)) {
      const p = m[1].trim().replace(/^\.\//, '');
      if (p) paths.add(p);
    }
  }
  return paths;
}

function parseScParts(scText) {
  const raw = normText(scText).replace(/^SC\d+\s+/, '');
  const m = /[。.;；]?\s*验证[：:]\s*([A-Za-z][A-Za-z0-9-]*)/.exec(raw);
  if (!m) return { body: raw.trim(), layer: null, rest: '' };
  return {
    body: raw.slice(0, m.index).trim(),
    layer: m[1].toLowerCase(),
    rest: raw.slice(m.index + m[0].length).trim(),
  };
}

function scAssertionBody(scText) {
  return parseScParts(scText).body;
}

function expectedEvidenceLayer(exp) {
  const explicit = /验证[：:]\s*([A-Za-z][A-Za-z0-9-]*)/.exec(exp);
  if (explicit) return explicit[1].toLowerCase();
  if (LAYER_WORD_RE.test(exp)) return exp.toLowerCase();
  return null;
}

function classifyTextMatch(expected, actual, kind, sectionName, siblingExpecteds = []) {
  const exp = normText(expected);
  const act = normText(actual);
  if (!act || act === '无') {
    return { status: 'missing', reason: '承接段落为空' };
  }
  if (kind === 'scope' && PATH_LIKE_RE.test(exp)) {
    const targetPath = exp.replace(/^\.\//, '');
    const declaredPaths = extractScopePaths(actual);
    if (declaredPaths.has(targetPath)) {
      return { status: 'matched', reason: '精确路径命中' };
    }
    return { status: 'missing', reason: `范围未包含精确路径 ${targetPath}` };
  }
  let expText = exp;
  let targetText = act;
  let pendingRestReview = null;
  if (sectionName === 'sc') {
    const expParts = parseScParts(exp);
    const actParts = parseScParts(act);
    const expRest = stripInline(expParts.rest);
    const actRest = stripInline(actParts.rest);
    const restChanged = !!expRest && !actRest.includes(expRest);
    if (kind === 'evidence') {
      const expLayer = expectedEvidenceLayer(exp);
      if (expLayer) {
        if (actParts.layer !== expLayer) {
          return { status: 'missing', reason: `证据层级不符（预期 ${expLayer}，实际 ${actParts.layer ?? '缺失'}）` };
        }
        if (restChanged) {
          return { status: 'missing', reason: `证据测试点/说明未命中（预期 ${expParts.rest}，实际 ${actParts.rest || '缺失'}）` };
        }
        if (!expParts.body || LAYER_WORD_RE.test(exp)) {
          return { status: 'matched', reason: '验证层精确命中' };
        }
        expText = expParts.body;
        targetText = actParts.body;
      }
    } else {
      if (expParts.layer && actParts.layer !== expParts.layer) {
        return { status: 'weakened', reason: `验收层级变更（预期 ${expParts.layer}，实际 ${actParts.layer ?? '缺失'}）` };
      }
      if (restChanged) {
        pendingRestReview = { status: 'needs_review', reason: `验收测试点/说明变更（预期 ${expParts.rest}，实际 ${actParts.rest || '缺失'}），须原件持有人复核` };
      }
      expText = expParts.body || exp;
      targetText = actParts.body;
    }
  }
  if (!targetText) {
    return { status: 'missing', reason: '验收正文为空' };
  }
  const exactHit = targetText.includes(expText) || stripInline(targetText).includes(stripInline(expText));
  const hasHard = HARD_CONSTRAINT_RE.test(expText);
  const actHasHard = HARD_CONSTRAINT_RE.test(targetText);
  const actHasSoft = SOFT_PROMPT_RE.test(targetText);
  const hasOverride = hasNewOverride(targetText, expText, siblingExpecteds, sectionName);
  if (exactHit && !hasOverride) {
    if (pendingRestReview) return pendingRestReview;
    return { status: 'matched', reason: '原文命中' };
  }
  if (hasOverride) {
    if (hasHard && actHasSoft) {
      return { status: 'weakened', reason: '原硬约束/禁项被覆盖或弱化为仅提示，不能自动通过' };
    }
    if (kind === 'prohibition' || kind === 'stop' || hasHard) {
      return { status: 'weakened', reason: '禁项/硬约束被附加否定或改写，须恢复或由原件持有人核定' };
    }
    return { status: 'needs_review', reason: '正文包含变更/豁免措辞，须原件持有人复核语义是否等价' };
  }
  if (hasHard && !actHasHard && actHasSoft) {
    return { status: 'weakened', reason: '原硬约束/禁项弱化为仅提示，不能自动通过' };
  }
  if (kind === 'prohibition' && hasHard && !actHasHard) {
    return { status: 'weakened', reason: '禁项失去硬性禁止/零次约束，须恢复或由原件持有人复核' };
  }
  if (kind === 'scope' || kind === 'evidence') {
    return { status: 'missing', reason: kind === 'scope' ? '范围未包含原件约定路径/对象' : '证据层级或验证要求未命中' };
  }
  const expTokens = contentTokens(expText);
  const actTokens = contentTokens(targetText);
  let overlap = 0;
  for (const tok of expTokens) {
    if (actTokens.has(tok)) overlap += 1;
  }
  const ratio = expTokens.size ? overlap / expTokens.size : 0;
  if (overlap < 2 || ratio < 0.25) {
    return { status: 'missing', reason: '承接位置未找到对应要求（疑似删除或遗漏）' };
  }
  return { status: 'needs_review', reason: '与原件可公开预期措辞不一致，须原件持有人复核语义是否等价' };
}

function originParentLinks(origin, taskId, scNum) {
  if (!record(origin) || !Array.isArray(origin.items)) return null;
  const matchedItems = origin.items.filter(item =>
    record(item)
    && ENGINEERING_KINDS.includes(item.kind)
    && list(item.targets).some(t => record(t) && t.task === taskId && t.section === 'sc' && t.sc === scNum)
  );
  if (!matchedItems.length) return null;
  const parentScs = new Set();
  const sharedTasks = new Set();
  const selfScs = new Set();
  const ids = [];
  for (const item of matchedItems) {
    ids.push(item.id);
    for (const target of list(item.targets)) {
      if (!record(target) || target.section !== 'sc') continue;
      if (target.task === 'root' && Number.isInteger(target.sc)) parentScs.add(target.sc);
      else if (typeof target.task === 'string' && target.task) {
        sharedTasks.add(target.task);
        if (target.task === taskId && Number.isInteger(target.sc)) selfScs.add(target.sc);
      }
    }
  }
  const listParent = [...parentScs].sort((a, b) => a - b);
  return {
    ids,
    parentScs: listParent,
    ambiguous: listParent.length > 1,
    sharedTasks: [...sharedTasks],
    splitCount: selfScs.size,
  };
}

function parentOnlyItems(origin) {
  if (!record(origin) || !Array.isArray(origin.items)) return [];
  const entries = [];
  for (const item of origin.items) {
    if (!record(item) || !ENGINEERING_KINDS.includes(item.kind)) continue;
    const targets = list(item.targets).filter(record);
    if (!targets.length) continue;
    const scTargets = targets.filter(t => t.task === 'root' && t.section === 'sc' && Number.isInteger(t.sc));
    if (scTargets.length && targets.every(t => t.task === 'root')) {
      entries.push({ id: item.id, scs: [...new Set(scTargets.map(t => t.sc))].sort((a, b) => a - b) });
    }
  }
  return entries;
}

function schedule(tasks, hardOnly) {
  const levels = new Map();
  while (levels.size < tasks.length) {
    const ready = tasks.filter(t=>!levels.has(t.id) && edges(t,hardOnly).every(k=>levels.has(k)));
    if (!ready.length) throw Error('依赖无法排序');
    const level = levels.size ? Math.max(...levels.values())+1 : 0;
    for (const t of ready) levels.set(t.id,level);
  }
  return levels;
}

const section = (title,text) => '\n\n## '+title+'\n\n'+(text || '无');
const auth = row => section('授权单', JSON.stringify(row.authorization ?? {entries:[],admin:false,changeCI:false}));
function dependencies(row, refs) {
  return [
    ...list(row.wait).map(w=>'等 '+refs.get(w.from)+' 合入（'+w.reason+'）'),
    ...list(row.uses).map(u=>(u.parallel ? refs.get(u.from)+' 先合（`' : '基于 '+refs.get(u.from)+' 的草稿开工（`')+u.name+'` 接收'+u.input+'，返回'+u.output+'）'),
    ...list(row.after).map(id=>refs.get(id)+' 先合'),
    ...row.backport ? ['等 '+refs.get(row.backport)+' 合入（回补：'+refs.get(row.backport)+'）'] : []
  ].join('\n') || '无，随时可开工';
}

function milestones(t,refs) {
  const waits = list(t.wait).map(w=>refs.get(w.from)+' 合入');
  const drafts = list(t.uses).filter(u=>!u.parallel).map(u=>refs.get(u.from)+' 有唯一可用草稿');
  const early = [...waits,...drafts];
  const start = early.length ? early.join('、')+'（上游已合入则用合入版）'
    : list(t.uses).length ? '按约定接口并行' : '可立即开始';
  const upstream = edges(t).map(id=>refs.get(id)).join('、');
  const source = refs.get(t.backport);
  return [
    '开草稿：'+(source ? source+' 检查通过后可先开 Draft' : start),
    '开发：'+(source ? source+' 合入 main 后只回补原改动' : start),
    '最终验收：'+(upstream ? upstream+' 全部合入，主控复判后原会话同步复测' : '完成开发并通过检查'),
    '合入：'+(upstream ? upstream+' 先合，' : '')+'验收通过且检查全绿后合入 '+t.base,
  ].join('\n');
}

function delivery(t, tasks, refs, overall, origin) {
  const input = list(t.uses).map(u=>refs.get(u.from)+' 提供 '+u.name+'，输入 '+u.input+'，输出 '+u.output);
  const output = tasks.filter(other=>edges(other).includes(t.id)).map(other=>{
    const use = list(other.uses).find(u=>u.from===t.id);
    const item = use ? use.name+' 的输出 '+use.output : t.goal+' 的合入版';
    return other.id+'（'+other.repo+'）接收 '+item;
  });
  const hasOrigin = origin !== undefined;
  const mapping = t.sc.map((sc,i)=>{
    const scNum = i + 1;
    let total = '';
    if (hasOrigin) {
      const linked = tasks.length > 1 ? originParentLinks(origin, t.id, scNum) : null;
      if (linked && !linked.ambiguous && linked.parentScs.length === 1) {
        const pSc = linked.parentScs[0];
        const meta = linked.sharedTasks.length > 1
          ? `（原要求 ${linked.ids.join('/')}，共同承接：${linked.sharedTasks.join('、')}）`
          : linked.splitCount > 1
            ? `（原要求 ${linked.ids.join('/')}，拆分为 ${linked.splitCount} 条）`
            : `（原要求 ${linked.ids.join('/')}）`;
        total = ` → 总单 SC${pSc}${meta}`;
      }
    } else {
      const match = overall.indexOf(sc);
      total = match>=0 && overall.lastIndexOf(sc)===match ? ' → 总单 SC'+(match+1) : '';
    }
    return 'SC'+scNum+' → 本单 PR SC'+scNum+total;
  });
  return [
    '分工：'+t.repo+' 执行会话 负责 '+t.goal,
    '上游输入输出：'+(input.join('、') || '无接口依赖'),
    '下游接收：'+(output.join('、') || '无接口交接'),
    '验收映射：'+mapping.join('、'),
    '风险：'+t.danger,
    '回滚：'+'在 '+t.base+' 撤销本 PR，复测本单验收项',
  ].join('\n');
}

function rationale(t) {
  const parallel = edges(t,true).length ? '开发须满足上游条件' : '开发不等待上游合入';
  const reasons = [
    ...t.backport ? ['原样回补须以主线为准'] : [],
    ...list(t.wait).map(w=>w.reason),
    ...list(t.uses).map(u=>'先交付约定接口 '+u.name),
    ...list(t.after).length ? ['按发布先后合入'] : [],
  ];
  return parallel+'，合并依据：'+(reasons.join('、') || '无前置');
}

function childBody(t,parent,group,deps,refs=new Map(),tasks=[],overall=[],origin=undefined) {
  const ui = t.ui?.replace(/^(\s*(?:档位\s*[：:]\s*)?)\*\*(不涉及|样式|交互)\*\*/, '$1$2');
  const kind = taskKind({...t,ui},writes(t));
  const header = parent ? '> 子 issue · 总 issue '+parent+' · 并行组 '+group : '> 独立 issue';
  return header+' · 执行类型 '+kind+' · 对应 1 个 PR（PR 指向 '+t.base+'）'
      + (parent ? '' : '\n\n优先级：'+t.priority)
      + auth(t) + section('目标',t.goal)+section('原因',t.reason)+section('范围（可改）',scope(t))
      + section('只读参考',list(t.readOnly).map(p=>'- `'+p+'`').join('\n'))
      + section('不做',t.exclude)+section('依赖',deps)+section('四个时点',milestones(t,refs))
      + section('分工与交接',delivery(t,tasks,refs,overall,origin))
      + section('界面与交互预期',ui || (kind === '界面' ? '待补充界面与交互预期' : '不涉及：无可见变化'))+section('界面稿',t.mockup || (kind === '界面' ? '待补充界面稿' : '不涉及'))
      + section('绝不能发生的事','- '+t.danger)+section('真实环境',t.env)
      + section('验收标准',criteria(t))+section('参考',t.refs)+section('待定问题',t.questions);
}

function decisionTable(value) {
  if (!Array.isArray(value)) return value;
  const rows = value.map(({date,decision,type,who,basis},i)=>{
    const cells = [date,decision,type,who,basis].map(text=>text.replaceAll('|','&#124;'));
    return '| D'+(i+1)+' | '+cells.join(' | ')+' |';
  });
  return ['| 编号 | 日期 | 决策 | 类型 | 谁定 | 依据 |','|---|---|---|---|---|---|',...rows].join('\n');
}

function related(plan) {
  return plan.related?.length ? section('关联项',plan.related.join('\n')) : '';
}

function independentBody(plan) {
  const [task] = plan.tasks;
  const single = {...task,priority:plan.priority,authorization:task.authorization ?? plan.authorization};
  return childBody(single,null,null,'无，随时可开工',new Map(),[single],[],plan.origin)
    + related(plan)
    + (plan.decisions !== undefined ? section('决策', decisionTable(plan.decisions)) : '')
    + (plan.live ? section('上线后验证',plan.live) : '');
}

function buildPreview(plan, parent, refs) {
  if (plan.tasks.length === 1) {
    return { title: plan.title.trim(), body: independentBody(plan), children: [] };
  }
  parent ??= plan.repo+'#1';
  refs ??= new Map(plan.tasks.map((r,i)=>[r.id,r.repo+'#'+(i+2)]));
  const groups = schedule(plan.tasks,true);
  const order = schedule(plan.tasks,false);
  const children = [...order.keys()].map((id,i)=>{
    const t = plan.tasks.find(t=>t.id===id);
    const group = 'G'+(groups.get(id)+1);
    const deps = dependencies(t,refs);
    const body = childBody(t,parent,group,deps,refs,plan.tasks,plan.sc,plan.origin);
    return {id,repo:t.repo,ref:refs.get(id),title:'[子'+(i+1)+'/'+order.size+'] '+t.title,group,deps,body};
  });
  const table = ['| 子 issue | 内容 | 仓 | 并行组 | 依赖 / 合并顺序 |','|---|---|---|---|---|',
    ...children.map(c=>[c.ref,c.title,c.repo,c.group,c.deps].map(x=>x.replaceAll('\n','、').replaceAll('|','&#124;')).join(' | '))];
  const parentSolo = parentOnlyItems(plan.origin);
  const handoffBlocks = children.map(c=>c.ref+'（'+c.id+'）\n'+delivery(plan.tasks.find(t=>t.id===c.id),plan.tasks,refs,plan.sc,plan.origin));
  if (parentSolo.length) {
    handoffBlocks.push('总单独验：'+parentSolo.map(e=>e.scs.map(n=>'总单 SC'+n).join('、')+'（原要求 '+e.id+'）').join('；'));
  }
  const body = '> 总 issue · 子 issue 每个对应一个 PR\n\n优先级：'+plan.priority+auth(plan)
    +section('目标',plan.goal)+section('背景与证据',plan.reason)+section('范围',plan.tasks.map(scope).join('\n')+'\n不做：'+plan.exclude)
    +section('分工与交接',handoffBlocks.join('\n\n'))
    +section('整体验收',criteria(plan))+section('子 issue',table.join('\n')+'\n\n勾选清单：\n'+children.map(c=>'- [ ] '+c.ref).join('\n'))
    +section('并行 / 串行原则',children.map(c=>c.ref+' 开工组 '+c.group+'，合并批次 '+(order.get(c.id)+1)+'，'+rationale(plan.tasks.find(t=>t.id===c.id))+'，'+c.deps.replaceAll('\n','、')).join('\n'))
    +related(plan)+section('决策',decisionTable(plan.decisions))+section('上线后验证',plan.live)+section('分支与工作树')+section('变更记录','首次创建');
  return { title: '[总] '+parentTitle(plan.title), body, children };
}

function orderedSc(scList) {
  return [...scList.sc, ...scList.manual]
    .sort((a, b) => Number(a.id.slice(2)) - Number(b.id.slice(2)));
}

function parsePreviewDocs(plan, preview, parent) {
  const docs = new Map();
  const isSingle = plan.tasks.length === 1;
  if (isSingle) {
    const taskId = plan.tasks[0].id;
    const sections = splitSections(preview.body);
    const scList = toScList(sectionText(sections, '验收标准'), taskId);
    docs.set(taskId, { ref: plan.repo+'#1', sections, sc: orderedSc(scList), isParent: false });
    return docs;
  }
  const rootSections = splitSections(preview.body);
  const rootSc = toScList(sectionText(rootSections, '整体验收'), parent ?? (plan.repo+'#1'));
  docs.set('root', { ref: parent ?? (plan.repo+'#1'), sections: rootSections, sc: orderedSc(rootSc), isParent: true });
  for (const child of preview.children) {
    const sections = splitSections(child.body);
    const scList = toScList(sectionText(sections, '验收标准'), child.ref);
    docs.set(child.id, { ref: child.ref, sections, sc: orderedSc(scList), isParent: false });
  }
  return docs;
}

function extractRenderedTarget(doc, target) {
  const { sections, sc, isParent } = doc;
  switch (target.section) {
    case 'goal': return { ok: true, text: sectionText(sections, '目标') };
    case 'scope': {
      const raw = sectionText(sections, isParent ? '范围' : '范围（可改）');
      return { ok: true, text: isParent ? raw.replace(/(?:^|\n)不做[：:][\s\S]*$/, '').trim() : raw };
    }
    case 'exclude': {
      if (!isParent) return { ok: true, text: sectionText(sections, '不做') };
      const raw = sectionText(sections, '范围');
      const m = /(?:^|\n)不做[：:]\s*([\s\S]*)$/.exec(raw);
      return { ok: true, text: m ? m[1].trim() : '' };
    }
    case 'danger': return { ok: true, text: sectionText(sections, '绝不能发生的事') };
    case 'deps': return { ok: true, text: sectionText(sections, '依赖') };
    case 'env': return { ok: true, text: sectionText(sections, '真实环境') };
    case 'live': return { ok: true, text: sectionText(sections, '上线后验证') };
    case 'decisions': return { ok: true, text: sectionText(sections, '决策') };
    case 'sc': {
      const idx = target.sc - 1;
      if (idx < 0 || idx >= sc.length) {
        return { ok: false, text: '', reason: `验收项 SC${target.sc} 不存在（实际共 ${sc.length} 条）` };
      }
      return { ok: true, text: sc[idx].text };
    }
    default: return { ok: false, text: '', reason: `不支持的段落 ${target.section}` };
  }
}

function formatLocation(target) {
  return target.section === 'sc' ? `${target.task}.sc#${target.sc}` : `${target.task}.${target.section}`;
}

function containsPositivePhrase(text, phrase) {
  const needle = stripInline(phrase);
  if (!needle) return false;
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const hay = stripInline(rawLine);
    if (!hay) continue;
    let pos = hay.indexOf(needle);
    while (pos >= 0) {
      const prefixAll = hay.slice(0, pos);
      let clauseStart = 0;
      const pivotRe = new RegExp(CONTRAST_PIVOT_RE.source, 'g');
      for (const m of prefixAll.matchAll(pivotRe)) {
        if (ADDITIVE_CONNECTOR_RE.test(m[0]) && PROHIBIT_CONNECTOR_PREFIX_RE.test(prefixAll.slice(clauseStart, m.index).trim())) {
          continue;
        }
        clauseStart = m.index + m[0].length;
      }
      const clauseBefore = prefixAll.slice(clauseStart);
      const negated = DIRECT_NEG_RE.test(clauseBefore) || DEONTIC_PROHIBIT_RE.test(clauseBefore);
      if (!negated) return true;
      pos = hay.indexOf(needle, pos + needle.length);
    }
  }
  return false;
}

function verifyOriginCoverage(plan, preview, parent, refs) {
  const origin = plan.origin;
  const errors = [];
  const hints = [];
  const review = [];
  const deferred = [];
  const unbacked = [];
  const itemResults = [];
  const additionResults = [];
  const docs = parsePreviewDocs(plan, preview, parent);

  const depRows = plan.tasks.map(t => ({
    ref: t.id,
    hard: edges(t, true).filter(valid),
    after: edges(t).filter(valid),
  }));
  const taskAncestors = ancestors(depRows, false);
  const validItems = list(origin.items).filter(record);
  const itemsById = new Map(validItems.filter(x => valid(x.id)).map(x => [x.id.toLowerCase(), x]));
  const changedList = Array.isArray(origin.changed) ? origin.changed.filter(valid) : [];
  const changedSet = Array.isArray(origin.changed) ? new Set(changedList.map(x => x.toLowerCase())) : null;

  const coveredSc = new Set();
  const coveredTasks = new Set();

  const locationItems = new Map();
  for (const item of validItems) {
    if (!ENGINEERING_KINDS.includes(item.kind) || !valid(item.expected)) continue;
    for (const target of list(item.targets).filter(record)) {
      if (!valid(target.task) || !valid(target.section)) continue;
      const loc = formatLocation(target);
      if (!locationItems.has(loc)) locationItems.set(loc, []);
      locationItems.get(loc).push({ id: item.id, expected: item.expected });
    }
  }

  for (const item of validItems) {
    if (DEFERRED_KINDS.includes(item.kind)) {
      deferred.push({
        id: item.id,
        kind: item.kind,
        expected: item.expected,
        reason: item.reason,
        owner: item.owner,
        trigger: item.trigger,
        destination: item.destination,
      });
      if (valid(item.expected)) {
        if (plan.tasks.length > 1 && containsPositivePhrase(plan.title, item.expected)) {
          errors.push(`原要求 ${item.id}（${item.kind}）不得建成可执行任务：总单标题包含待办内容（错误归属）`);
        }
        for (const t of plan.tasks) {
          const checkFields = [
            ...(plan.tasks.length === 1 ? [['独立单标题', preview.title]] : []),
            ['标题', t.title],
            ['目标', t.goal],
            ['范围', Object.entries(t.files ?? {}).map(([p, w]) => `${p} ${w}`).join('；')],
            ...list(t.sc).map((s, idx) => [`验收 SC${idx + 1}`, scAssertionBody(s)]),
          ];
          for (const [fieldName, text] of checkFields) {
            if (containsPositivePhrase(text, item.expected)) {
              errors.push(`原要求 ${item.id}（${item.kind}）不得建成可执行任务：任务 ${t.id} 的${fieldName}包含待办内容（错误归属）`);
            }
          }
        }
      }
      itemResults.push({ id: item.id, kind: item.kind, status: 'deferred', targets: [] });
      continue;
    }
    if (!ENGINEERING_KINDS.includes(item.kind)) continue;

    const inScope = !changedSet || (valid(item.id) && changedSet.has(item.id.toLowerCase()));
    const targetResults = [];
    let itemStatus = inScope ? 'matched' : 'unchanged';

    for (const target of list(item.targets).filter(record)) {
      if (!valid(target.task) || !valid(target.section)) continue;
      const location = formatLocation(target);
      const doc = docs.get(target.task);
      if (!doc) {
        errors.push(`原要求 ${item.id} 承接位置 ${location} 不存在（遗漏）`);
        targetResults.push({ location, ref: null, section: target.section, ...(target.sc ? { sc: target.sc } : {}), status: 'missing' });
        itemStatus = 'missing';
        continue;
      }
      if (target.task !== 'root') coveredTasks.add(target.task);
      if (target.section === 'sc' && Number.isInteger(target.sc)) {
        coveredSc.add(`${target.task}#${target.sc}`);
      }

      const extracted = extractRenderedTarget(doc, target);
      if (!extracted.ok) {
        errors.push(`原要求 ${item.id} 承接位置 ${location} 遗漏：${extracted.reason}`);
        targetResults.push({ location, ref: doc.ref, section: target.section, ...(target.sc ? { sc: target.sc } : {}), status: 'missing' });
        itemStatus = 'missing';
        continue;
      }

      if (target.section === 'deps' && target.requires) {
        const upRef = refs?.get(target.requires);
        const hasEdge = taskAncestors.get(target.task)?.has(target.requires);
        const inBody = !upRef || extracted.text.includes(upRef);
        if (!hasEdge || !inBody) {
          errors.push(`原要求 ${item.id}（${location}）缺少对 ${target.requires} 的依赖（缺依赖）`);
          targetResults.push({ location, ref: doc.ref, section: target.section, status: 'missing_dep' });
          itemStatus = 'missing';
          continue;
        }
      }

      const siblings = (locationItems.get(location) ?? []).filter(e => e.id !== item.id).map(e => e.expected);
      const verdict = classifyTextMatch(item.expected, extracted.text, item.kind, target.section, siblings);
      targetResults.push({
        location,
        ref: doc.ref,
        section: target.section,
        ...(target.sc ? { sc: target.sc } : {}),
        status: verdict.status,
      });

      if (verdict.status === 'missing') {
        errors.push(`原要求 ${item.id} 在 ${location} 遗漏：${verdict.reason}（预期：「${item.expected}」）`);
        itemStatus = 'missing';
      } else if (verdict.status === 'weakened') {
        review.push({
          id: item.id,
          kind: item.kind,
          status: 'weakened',
          location,
          original: item.expected,
          actual: extracted.text,
          reason: verdict.reason,
        });
        errors.push(`原要求 ${item.id} 在 ${location} 弱化：${verdict.reason}（原：「${item.expected}」→ 现：「${extracted.text}」）`);
        if (itemStatus !== 'missing') itemStatus = 'weakened';
      } else if (verdict.status === 'needs_review') {
        review.push({
          id: item.id,
          kind: item.kind,
          status: 'needs_review',
          location,
          original: item.expected,
          actual: extracted.text,
          reason: verdict.reason,
        });
        hints.push(`改义待核 ${item.id}@${location}：原「${item.expected}」→ 现「${extracted.text}」（须原件持有人复核）`);
        if (itemStatus === 'matched' || itemStatus === 'unchanged') itemStatus = 'needs_review';
      }
    }

    for (const depId of list(item.dependsOn).filter(valid)) {
      const depItem = itemsById.get(depId.toLowerCase());
      if (!depItem) continue;
      if (DEFERRED_KINDS.includes(depItem.kind)) {
        errors.push(`原要求 ${item.id} 依赖未就绪项 ${depItem.id}（${depItem.kind}），不得自动建成可执行任务（缺依赖）`);
        itemStatus = 'missing';
        continue;
      }
      const myTasks = [...new Set(list(item.targets).filter(record).map(t => t.task).filter(t => valid(t) && t !== 'root'))];
      const depTasks = [...new Set(list(depItem.targets).filter(record).map(t => t.task).filter(t => valid(t) && t !== 'root'))];
      for (const tb of myTasks) {
        const docB = docs.get(tb);
        const depsText = docB ? sectionText(docB.sections, '依赖') : '';
        for (const ta of depTasks) {
          if (ta === tb) continue;
          const hasEdge = taskAncestors.get(tb)?.has(ta);
          const upRef = refs?.get(ta);
          if (!hasEdge || (upRef && !depsText.includes(upRef))) {
            errors.push(`原要求 ${item.id}（任务 ${tb}）缺少对原要求 ${depItem.id}（任务 ${ta}）的前置依赖（缺依赖）`);
            itemStatus = 'missing';
          }
        }
      }
    }

    itemResults.push({ id: item.id, kind: item.kind, status: itemStatus, targets: targetResults });
  }

  for (const add of list(origin.additions).filter(record)) {
    if (!valid(add.task) || !valid(add.section)) continue;
    const location = formatLocation(add);
    const doc = docs.get(add.task);
    if (!doc) continue;
    const extracted = extractRenderedTarget(doc, add);
    if (!extracted.ok) {
      errors.push(`新增依据 ${location} 指向不存在的条目：${extracted.reason}`);
      continue;
    }
    if (add.task !== 'root') coveredTasks.add(add.task);
    if (add.section === 'sc' && Number.isInteger(add.sc)) {
      coveredSc.add(`${add.task}#${add.sc}`);
    }
    additionResults.push({ location, basis: add.basis });
  }

  // 反向核对：实际预览里的每条验收项与每个任务都必须有原要求或 additions 依据。
  for (const [taskKey, doc] of docs.entries()) {
    for (const [idx, scItem] of doc.sc.entries()) {
      const scNum = idx + 1;
      if (!coveredSc.has(`${taskKey}#${scNum}`)) {
        const location = `${taskKey}.sc#${scNum}`;
        unbacked.push({ location, text: scItem.text });
        errors.push(`新增无依据要求：${location} 未对应任何原要求，且未在 origin.additions 说明依据`);
      }
    }
  }
  for (const t of plan.tasks) {
    if (!coveredTasks.has(t.id)) {
      unbacked.push({ location: t.id, text: t.goal });
      errors.push(`新增无依据任务：${t.id} 未对应任何原要求或追加依据`);
    }
  }

  const coverage = {
    version: origin.version,
    planVersion: origin.planVersion ?? origin.version,
    mode: changedSet ? 'incremental' : 'full',
    ...(changedSet ? { changed: [...changedList], previousVersion: origin.previousVersion ?? null } : {}),
    complete: errors.length === 0 && review.length === 0 && unbacked.length === 0,
    status: errors.length > 0 ? 'failed' : review.length > 0 ? 'needs_review' : 'complete',
    items: itemResults,
    review,
    deferred,
    additions: additionResults,
    unbacked,
  };

  return { errors, hints, coverage };
}

function scanAndRedactPublicLeak(plan, preview, out) {
  const markers = originPrivateMarkers(plan?.origin);
  if (!markers.length) return;
  const publicPlan = record(plan) ? { ...plan } : null;
  if (publicPlan) {
    delete publicPlan.source;
    delete publicPlan.origin;
  }
  const publicOrigin = record(plan?.origin) ? {
    version: plan.origin.version,
    planVersion: plan.origin.planVersion,
    previousVersion: plan.origin.previousVersion,
    changed: plan.origin.changed,
    items: list(plan.origin.items).map(x => record(x) ? {
      id: x.id, version: x.version, kind: x.kind, expected: x.expected,
      reason: x.reason, owner: x.owner, trigger: x.trigger, destination: x.destination,
    } : x),
    additions: plan.origin.additions,
  } : null;
  const splitMarks = valid(plan?.key)
    ? ['<!-- split:' + plan.key + ':root -->', ...list(plan?.tasks).map(t => '<!-- split:' + plan.key + ':child-' + t?.id + ' -->')]
    : [];
  const targets = [
    publicPlan,
    publicOrigin,
    splitMarks,
    preview ? { title: preview.title, body: preview.body, children: preview.children } : null,
    out.errors,
    out.hints,
    out.coverage ?? null,
  ];
  const leaked = targets.some(target => hasPrivateMarker(target, markers));
  if (!leaked) return;
  out.errors = redactDeep(out.errors, markers);
  out.hints = redactDeep(out.hints, markers);
  if (out.coverage) out.coverage = redactDeep(out.coverage, markers);
  out.errors.push('检测到原件私有标记进入公开内容，已阻止生成与写入（请脱敏后重试）');
  if (out.coverage) {
    out.coverage.complete = false;
    out.coverage.status = 'failed';
  }
}

function evaluate(plan, parent, refs) {
  const input = plan && typeof plan === 'object' && !Array.isArray(plan) ? {...plan} : plan;
  if (input && typeof input === 'object') delete input.source;
  const errors = validateInput(input);
  if (plan?.source !== undefined) {
    try { validateSource(plan.source); } catch (e) { errors.push(e.message); }
  }
  if (!plan || typeof plan !== 'object') return {errors,hints:[]};
  const hints = [];
  const tasks = list(plan.tasks).map(row=>row ?? {});
  if (!/^[\w-]+$/.test(plan.key ?? '')) errors.push('key 只用字母数字和短横线');
  if (!/^P[0-3]\b/.test(plan.priority ?? '')) errors.push('请填写 P0 到 P3 优先级及依据');
  if (!tasks.length) errors.push('请填写 tasks 子单');
  if (plan.recordOnly) errors.push('非执行记录不走任务建单和派发');
  if (tasks.length > 1 && valid(plan.title) && !parentTitle(plan.title)) errors.push('总单标题须填写实际内容');
  if (tasks.length === 1) {
    const task = tasks[0];
    if (String(task.repo).toLowerCase() !== String(plan.repo).toLowerCase()) errors.push('独立单须在目标仓建单');
    if (/^\s*\[(?:总\]|子)/.test(plan.title)) errors.push('独立单不能使用总单或子单标题');
    if (plan.authorization && task.authorization && !isDeepStrictEqual(task.authorization,plan.authorization))
      errors.push('独立单授权不一致，请核对');
  }
  const rows = [];
  const ids = new Set();
  for (const [i,row] of [plan,...tasks].entries()) {
    const id = i ? row.id : (tasks.length===1 ? '独立单' : '总单');
    const fail = msg => errors.push(id+' '+msg);
    const required = i ? ['id','repo','base','env','danger'] : ['key','priority','repo','title'];
    if (i && tasks.length>1) required.push('title');
    if (i || tasks.length!==1) required.push('goal','reason','exclude');
    for (const key of required)
      if (!valid(row[key])) fail('请补 '+key);
    if (!/^[\w.-]+\/[\w.-]+$/.test(row.repo)) fail('仓名用 owner/repo');
    if (!i && tasks.length===1) continue;
    if (row.sc !== undefined && (!Array.isArray(row.sc) || !row.sc.every(item=>typeof item === 'string')))
      fail('sc 须为字符串数组，不要写成单个字符串或对象；每项写「<可验证结果>。验证：<层>（测试点：<接口>）」');
    else if (!list(row.sc).length || !row.sc.every(valid)) fail('请补 sc 验收内容和验证层，例："sc":["金额按分四舍五入。验证：unit（测试点：price）"]');
    else try {
      const {manual} = toScList(criteria(row), id);
      if (i) assertRealEnv({sections:splitSections('## 真实环境\n'+(row.env??'')),manual,createdAt:'2030-01-01T00:00:00Z',ref:id});
    } catch(e) { fail(e.message); }
    if (!i) continue;
    if (!/^[\w-]+$/.test(id) || ids.has(String(id).toLowerCase())) fail('请换唯一的字母数字编号');
    ids.add(String(id).toLowerCase());
    if (!/^[a-zA-Z0-9_][a-zA-Z0-9._/-]*$/.test(row.base ?? '') || /\.\.|\/\/|\/\.|[./]$|\.lock(\/|$)/.test(row.base)) fail('请修正目标分支');
    if (row.kind === undefined) hints.push(id+' 旧计划未填 kind，将按写入范围和验收层推断，请核对预览首行');
    if (row.backport !== undefined && !valid(row.backport)) fail('请写回补来源 id');
    if (Array.isArray(row.files) || !row.files || typeof row.files !== 'object') fail('files 请填路径到改动说明的对象');
    for (const key of ['uses','after']) if (row[key] !== undefined && !Array.isArray(row[key])) fail(key+' 请填数组');
    for (const use of list(row.uses))
      if (![use?.name,use?.input,use?.output].every(valid)) fail('请补接口 name、input 和 output');
    for (const up of edges(row)) if (!tasks.some(t=>t.id===up)) fail('请修正上游编号 '+up);
    let files = [];
    try { files = writes(row); } catch(e) { fail(e.message); }
    if (!Object.values(row.files ?? {}).every(valid)) fail('请写明文件改动');
    rows.push({ ref:String(id), repo:String(row.repo), base:row.base, files,
      allowed:/^[\w.-]+\/[\w.-]+$/.test(row.repo) ? readRepoCard(row.repo)?.always_allowed ?? [] : [],
      hard:edges(row,true).filter(valid), after:edges(row).filter(valid) });
  }
  const findings = checkSplit(rows);
  const splitErrors = findings.map(f=>f.reason+'（表内用 after 指定先合项）');
  if (Array.isArray(plan.related) && plan.related.length)
    hints.push('关联项 '+plan.related.join('、')+'，写入前核对反链「关联计划：'+plan.repo+':'+plan.key+'」或已有根单编号');
  for (const t of tasks.filter(t=>t.backport)) hints.push(t.id+' 写入前核实发布分支 '+t.repo+' '+t.base);

  const effectiveParent = parent ?? (plan.repo+'#1');
  const effectiveRefs = refs ?? new Map(tasks.map((t,i)=>[t.id,t.repo+'#'+(i+2)]));
  let preview = null;
  if (!errors.length && !splitErrors.length) {
    try {
      preview = buildPreview(plan, effectiveParent, effectiveRefs);
      for (const t of tasks) {
        const body = tasks.length === 1 ? preview.body : preview.children.find(c=>c.id===t.id).body;
        const result = splitRow(effectiveRefs.get(t.id), t.repo, body);
        const hard = edges(t,true);
        const expected = listIds => listIds.map(id=>effectiveRefs.get(id)).sort();
        if (!isDeepStrictEqual(result.hard.sort(),expected(hard)) ||
            !isDeepStrictEqual(result.after.sort(),expected(edges(t).filter(id=>!hard.includes(id)))))
          errors.push(t.id+' 依赖正文与计划不一致，请核对接口和等待原因');
        for (const message of result.problems) errors.push(t.id+' '+message);
      }
    } catch (error) {
      errors.push(error.message);
    }
  } else if (plan.origin !== undefined && !splitErrors.length && tasks.length && tasks.every(t => valid(t.id) && valid(t.repo) && valid(t.base) && valid(t.goal) && valid(t.reason) && valid(t.exclude) && valid(t.env) && valid(t.danger) && Array.isArray(t.sc) && t.sc.length && t.sc.every(valid) && record(t.files)) && (tasks.length === 1 || (valid(plan.title) && valid(plan.goal) && valid(plan.reason) && valid(plan.exclude) && Array.isArray(plan.sc) && plan.sc.length && plan.sc.every(valid)))) {
    try {
      preview = buildPreview(plan, effectiveParent, effectiveRefs);
    } catch {
      preview = null;
    }
  }

  let coverage;
  if (plan.origin !== undefined) {
    if (preview && record(plan.origin) && Array.isArray(plan.origin.items)) {
      try {
        const checked = verifyOriginCoverage(plan, preview, effectiveParent, effectiveRefs);
        errors.push(...checked.errors);
        hints.push(...checked.hints);
        coverage = checked.coverage;
      } catch (e) {
        errors.push('原方案覆盖核对失败：' + (e?.message ?? String(e)));
        coverage = {
          version: typeof plan.origin?.version === 'string' ? plan.origin.version : null,
          planVersion: typeof plan.origin?.planVersion === 'string' ? plan.origin.planVersion : (typeof plan.origin?.version === 'string' ? plan.origin.version : null),
          mode: Array.isArray(plan.origin?.changed) ? 'incremental' : 'full',
          complete: false,
          status: 'failed',
          items: [],
          review: [],
          deferred: [],
          additions: [],
          unbacked: [],
        };
      }
    } else {
      coverage = {
        version: typeof plan.origin?.version === 'string' ? plan.origin.version : null,
        planVersion: typeof plan.origin?.planVersion === 'string' ? plan.origin.planVersion : (typeof plan.origin?.version === 'string' ? plan.origin.version : null),
        mode: Array.isArray(plan.origin?.changed) ? 'incremental' : 'full',
        complete: false,
        status: 'failed',
        items: [],
        review: [],
        deferred: [],
        additions: [],
        unbacked: [],
      };
    }
  }

  const out = { errors: errors.concat(splitErrors), hints, preview, ...(coverage !== undefined ? { coverage } : {}) };
  scanAndRedactPublicLeak(plan, preview, out);
  if (out.coverage && out.errors.length) {
    out.coverage.complete = false;
    out.coverage.status = 'failed';
  }
  return out;
}

export function check(plan) {
  const { errors, hints, coverage } = evaluate(plan);
  return coverage !== undefined ? { errors, hints, coverage } : { errors, hints };
}

export function render(plan, parent, refs) {
  const { errors, hints, preview, coverage } = evaluate(plan, parent, refs);
  if (errors.length) throw Error(errors.join('\n'));
  return coverage !== undefined ? { ...preview, hints, coverage } : { ...preview, hints };
}

function api(path, data, method='POST') {
  const single = method === 'GET';
  const args = single ? ['--method','GET'] : data ? ['-X',method,'--input','-'] : ['--paginate','--slurp'];
  const result = JSON.parse(execFileSync('gh',['api',path,...args],{
    input:JSON.stringify(data),encoding:'utf8',maxBuffer:64*1024*1024
  }));
  return data || single ? result : result.flat();
}

function verify(ref) {
  const batch = fileURLToPath(new URL('../../approve-exec/scripts/batch.mjs',import.meta.url));
  return JSON.parse(execFileSync(process.execPath,[batch,'status','--issue',ref],{encoding:'utf8'}));
}

// 未建根单时用仓库和稳定 key 反链。根单已有编号后也识别精确的 issue 引用。
function checkRemote(plan,request,existing) {
  for (const t of plan.tasks.filter(t=>t.backport)) {
    const branch = request('repos/'+t.repo+'/branches/'+encodeURIComponent(t.base),undefined,'GET');
    if (branch?.name !== t.base) throw Error(t.id+' 未能核实发布分支 '+t.repo+' '+t.base);
  }
  for (const ref of plan.related ?? []) {
    const [repo,number] = ref.split('#');
    const issue = request('repos/'+repo+'/issues/'+number,undefined,'GET');
    if (issue?.state !== 'open' || issue.pull_request || issue.number !== Number(number))
      throw Error('请核对打开的关联项 '+ref);
    const tag = '关联计划：'+plan.repo+':'+plan.key;
    const lines = String(issue.body ?? '').split(/\r?\n/);
    const backlinks = lines.flatMap(l=>l.match(/[\w.-]+\/[\w.-]+#[1-9]\d*\b/g) ?? []);
    const root = existing && (plan.repo+'#'+existing.number).toLowerCase();
    if (!lines.some(l=>l.trim()===tag) && !backlinks.some(r=>r.toLowerCase()===root))
      throw Error(ref+' 缺少反链，请核对根单编号或单独一行写「'+tag+'」');
  }
}

function syncOnly(ref, sync = syncBoardIssue) {
  const item = sync(parseIssueRef(ref));
  if (!('body' in item)) return { ref, status: 'closed', archived: item.archived };
  return { ref, status: 'registered', archived: item.archived, parent: item.parent };
}

export function create(plan,{knowledge,specialty,apply=false,request=api,status=verify,sync=syncBoardIssue,register=ref=>syncOnly(ref,sync)}={}) {
  const preview = render(plan);
  if (!apply) {
    // 本地提示不进入 render 生成的公开正文，也不参与写入与计划校验。
    if (knowledge) for (const task of plan.tasks) {
      const packet = knowledgeDelivery({ knowledge, repo: task.repo, ref: plan.key + '/' + task.id,
        author: knowledge.author, setting: specialty, role: 'build', scope: writes(task) });
      if (packet) preview.hints.push(task.id + ' ' + packet.text);
    }
    return preview;
  }
  if (preview.coverage?.review?.length) {
    throw Error('存在改义待核项，须原件持有人复核后才能写入：' + preview.coverage.review.map(r => `${r.id}@${r.location}`).join('、'));
  }
  if (preview.coverage && preview.coverage.complete !== true) {
    throw Error('原方案覆盖核对未通过，已阻止外部写入（status=' + (preview.coverage.status ?? 'failed') + '）');
  }
  const privateMarkers = originPrivateMarkers(plan.origin);
  const assertNoPrivatePayload = payload => {
    if (!privateMarkers.length) return;
    if (hasPrivateMarker(payload, privateMarkers)) {
      throw Error('检测到原件私有标记进入写入载荷，已阻止外部写入（请脱敏后重试）');
    }
  };
  const pending = '建单中，待挂接完成。';
  const repos = new Map();
  // Only locators leave the issue. A retry can see a later body, never use it as the creation version.
  const bases = new Map();
  function remember(repo,issue,id) {
    const ref=repo+'#'+issue.number;
    const task=id==='root' ? plan.tasks[0] : plan.tasks.find(t=>'child-'+t.id===id);
    const criteria=task.sc.map((_,i)=>'SC'+(i+1));
    bases.set(ref.toLowerCase(),{ref,version:issue.created_at || '待核',criteria,
      prohibitions:['不做','绝不能发生的事']});
  }
  function withBasis(result) {
    return {...result,items:result.items.map(item=>({...item,basis:bases.get(item.ref.toLowerCase())}))};
  }
  function ensure(repo,id,title,body,label) {
    const path = 'repos/'+repo+'/issues';
    const mark = '<!-- split:'+plan.key+':'+id+' -->';
    const key = repo.toLowerCase();
    if (!repos.has(key)) repos.set(key,request(path+'?state=all&per_page=100').filter(x=>!x.pull_request));
    const issues = repos.get(key);
    const matches = issues.filter(x=>x.body?.includes(mark) || x.title===title);
    if (id === 'root') checkRemote(plan,request,matches[0]);
    if (matches.length) {
      const found = matches[0];
      if (matches.length!==1 || !found.body?.includes(mark) || found.title!==title || found.state==='closed')
        throw Error('请核对已有同名或同标记 issue '+title);
      if ((id !== 'root' || !preview.children.length) && found.body !== body+'\n\n'+mark)
        throw Error('子单有变动，请核对后继续 '+title);
      if (id !== 'root' || !preview.children.length) remember(repo,found,id);
      return found;
    }
    const payload = {title,body:body+'\n\n'+mark,labels:[label,plan.hold && 'hold'].filter(Boolean)};
    assertNoPrivatePayload(payload);
    const made = request(path,payload);
    if (id !== 'root' || !preview.children.length) remember(repo,made,id);
    issues.push(made);
    return made;
  }
  if (!preview.children.length) {
    const issue = ensure(plan.repo,'root',preview.title,preview.body);
    const ref = plan.repo+'#'+issue.number;
    if (plan.hold && !held(issue)) throw Error('hold 标签缺失，停止交接 '+ref);
    const result = status(ref);
    if (!result.ok || result.items.length!==1 || result.items[0].ref.toLowerCase()!==ref.toLowerCase() || result.items[0].state==='invalid')
      throw Error('独立单格式核对失败 '+ref);
    if (plan.source) registerSource(ref,plan.source);
    return {...withBasis(result),handoff:register(ref)};
  }
  const root = ensure(plan.repo,'root',preview.title,pending,'总issue');
  const parent = plan.repo+'#'+root.number;
  const path = 'repos/'+plan.repo+'/issues/'+root.number;
  const linked = new Set(request(path+'/sub_issues?per_page=100').map(x=>x.id));
  if (plan.hold && !held(root)) throw Error('hold 标签缺失，停止交接 '+parent);
  const refs = new Map(preview.children.map(c=>[c.id,c.ref]));
  for (const {id,repo,title} of preview.children) {
    const {body} = render(plan,parent,refs).children.find(c=>c.id===id);
    const issue = ensure(repo,'child-'+id,title,body,'子issue');
    if (plan.hold && !held(issue)) throw Error('hold 标签缺失，停止交接 '+repo+'#'+issue.number);
    refs.set(id,repo+'#'+issue.number);
    if (!linked.has(issue.id)) request(path+'/sub_issues',{sub_issue_id:issue.id});
  }
  const body = render(plan,parent,refs).body+'\n\n<!-- split:'+plan.key+':root -->';
  if (root.body !== body) {
    if (root.body !== pending+'\n\n<!-- split:'+plan.key+':root -->')
      throw Error('总单已有变动，停止覆盖 '+parent);
    // 子单挂接期间可能有人补充总单。回填前重新读取，不能拿创建时的快照覆盖。
    const current = request('repos/'+plan.repo+'/issues?state=all&per_page=100').find(x=>x.number===root.number);
    if (current?.state !== 'open' || current.title !== root.title || current.body !== pending+'\n\n<!-- split:'+plan.key+':root -->')
      throw Error('总单已有变动，停止覆盖 '+parent);
    assertNoPrivatePayload({body});
    request(path,{body},'PATCH');
  }
  const result = status(parent);
  if (!result.ok || result.items.length!==refs.size || [...refs.values()].some(ref=>!result.items.some(x=>x.ref.toLowerCase()===ref.toLowerCase() && x.state!=='invalid')))
    throw Error('挂接或格式核对失败 '+parent);
  if (plan.source) registerSource(parent,plan.source);
  const children = [...refs.values()].map(ref=>register(ref));
  return {...withBasis(result),children,handoff:register(parent)};
}

if (isMain(import.meta.url)) {
  const [, ,cmd,file,...options] = process.argv;
  const plan = JSON.parse(readFileSync(file,'utf8'));
  if (!['check','render','create'].includes(cmd)) throw Error('请用 check、render 或 create');
  const fileArg = options.indexOf('--knowledge');
  const knowledge = cmd==='render' && fileArg >= 0 ? localKnowledge(options[fileArg+1]) : undefined;
  const result = cmd==='check' ? check(plan) : create(plan,{knowledge,specialty:process.env.APPROVE_EXEC_SPECIALTY,apply:cmd==='create' && options.includes('--apply')});
  console.log(JSON.stringify(result,null,2));
  if (result.errors?.length) process.exitCode=1;
}
