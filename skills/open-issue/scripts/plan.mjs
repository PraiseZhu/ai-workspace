import { delivery as knowledgeDelivery, localKnowledge } from '../../approve-exec/scripts/lib/knowledge-delivery.mjs';
import { registerSource, validateSource } from '../../build-accept/scripts/backfill.mjs';
import { taskKind, validateInput } from './lib/plan-input.mjs';
import { isDeepStrictEqual } from 'node:util';
import { syncBoardIssue } from '../../build-accept/scripts/board-sync.mjs';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isMain } from '../../approve-exec/scripts/lib/common.mjs';
import { checkSplit, splitRow } from '../../approve-exec/scripts/lib/split-check.mjs';
import { readRepoCard } from '../../approve-exec/scripts/lib/repo-card.mjs';
import { assertRealEnv, parseIssueRef, splitSections, toScList, toScope } from '../../approve-exec/scripts/lib/issue.mjs';

const valid = value => typeof value === 'string' && !!value.trim();
const parentTitle = title => title.trim().replace(/^(?:\[总\]\s*)+/, '');
const list = value => Array.isArray(value) ? value : [];
const held = issue => list(issue?.labels).some(label => String(label?.name ?? label).toLowerCase() === 'hold');
const scope = row => Object.entries(row.files ?? {}).map(([path,why]) => '- `'+path+'`：'+why).join('\n');
// 与派单共用范围展开规则，包含测试通配符授予的夹具写入权限。
const writes = row => toScope(scope(row),row.id);
const criteria = row => list(row.sc).map((line,i) => '- [ ] SC'+(i+1)+' '+line).join('\n');
const edges = (row, hardOnly=false) => [...list(row.wait).map(w=>w?.from), ...list(row.uses).filter(u=>!hardOnly || !u?.parallel).map(u=>u?.from), ...(hardOnly ? [] : list(row.after)), ...row.backport ? [row.backport] : []];

export function check(plan) {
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
  if (!errors.length) {
    const refs = new Map(tasks.map((t,i)=>[t.id,t.repo+'#'+(i+2)]));
    for (const t of tasks) {
      try {
        const result = splitRow(refs.get(t.id),t.repo,tasks.length===1 ? independentBody(plan) : childBody(t,plan.repo+'#1','G1',dependencies(t,refs),refs));
        const hard = edges(t,true);
        const expected = ids => ids.map(id=>refs.get(id)).sort();
        if (!isDeepStrictEqual(result.hard.sort(),expected(hard)) ||
            !isDeepStrictEqual(result.after.sort(),expected(edges(t).filter(id=>!hard.includes(id)))))
          errors.push(t.id+' 依赖正文与计划不一致，请核对接口和等待原因');
        for (const message of result.problems) errors.push(t.id+' '+message);
      } catch (error) {
        errors.push(t.id+' '+error.message);
      }
    }
  }
  if (Array.isArray(plan.related) && plan.related.length)
    hints.push('关联项 '+plan.related.join('、')+'，写入前核对反链「关联计划：'+plan.repo+':'+plan.key+'」或已有根单编号');
  for (const t of tasks.filter(t=>t.backport)) hints.push(t.id+' 写入前核实发布分支 '+t.repo+' '+t.base);
  const findings = checkSplit(rows);
  return { errors: errors.concat(findings.map(f=>f.reason+'（表内用 after 指定先合项）')),
    hints };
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

function delivery(t, tasks, refs, overall) {
  const input = list(t.uses).map(u=>refs.get(u.from)+' 提供 '+u.name+'，输入 '+u.input+'，输出 '+u.output);
  const output = tasks.filter(other=>edges(other).includes(t.id)).map(other=>{
    const use = list(other.uses).find(u=>u.from===t.id);
    const item = use ? use.name+' 的输出 '+use.output : t.goal+' 的合入版';
    return other.id+'（'+other.repo+'）接收 '+item;
  });
  const mapping = t.sc.map((sc,i)=>{
    const match = overall.indexOf(sc);
    const total = match>=0 && overall.lastIndexOf(sc)===match ? ' → 总单 SC'+(match+1) : '';
    return 'SC'+(i+1)+' → 本单 PR SC'+(i+1)+total;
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

function childBody(t,parent,group,deps,refs=new Map(),tasks=[],overall=[]) {
  const ui = t.ui?.replace(/^(\s*(?:档位\s*[：:]\s*)?)\*\*(不涉及|样式|交互)\*\*/, '$1$2');
  const kind = taskKind({...t,ui},writes(t));
  const header = parent ? '> 子 issue · 总 issue '+parent+' · 并行组 '+group : '> 独立 issue';
  return header+' · 执行类型 '+kind+' · 对应 1 个 PR（PR 指向 '+t.base+'）'
      + (parent ? '' : '\n\n优先级：'+t.priority)
      + auth(t) + section('目标',t.goal)+section('原因',t.reason)+section('范围（可改）',scope(t))
      + section('只读参考',list(t.readOnly).map(p=>'- `'+p+'`').join('\n'))
      + section('不做',t.exclude)+section('依赖',deps)+section('四个时点',milestones(t,refs))
      + section('分工与交接',delivery(t,tasks,refs,overall))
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
  return childBody(single,null,null,'无，随时可开工')+related(plan)+(plan.live ? section('上线后验证',plan.live) : '');
}

export function render(plan, parent, refs) {
  const { errors, hints } = check(plan);
  if (errors.length) throw Error(errors.join('\n'));
  if (plan.tasks.length === 1) {
    return {title:plan.title.trim(),body:independentBody(plan),children:[],hints};
  }
  parent ??= plan.repo+'#1';
  refs ??= new Map(plan.tasks.map((r,i)=>[r.id,r.repo+'#'+(i+2)]));
  const groups = schedule(plan.tasks,true);
  const order = schedule(plan.tasks,false);
  const children = [...order.keys()].map((id,i)=>{
    const t = plan.tasks.find(t=>t.id===id);
    const group = 'G'+(groups.get(id)+1);
    const deps = dependencies(t,refs);
    const body = childBody(t,parent,group,deps,refs,plan.tasks,plan.sc);
    return {id,repo:t.repo,ref:refs.get(id),title:'[子'+(i+1)+'/'+order.size+'] '+t.title,group,deps,body};
  });
  const table = ['| 子 issue | 内容 | 仓 | 并行组 | 依赖 / 合并顺序 |','|---|---|---|---|---|',
    ...children.map(c=>[c.ref,c.title,c.repo,c.group,c.deps].map(x=>x.replaceAll('\n','、').replaceAll('|','&#124;')).join(' | '))];
  const body = '> 总 issue · 子 issue 每个对应一个 PR\n\n优先级：'+plan.priority+auth(plan)
    +section('目标',plan.goal)+section('背景与证据',plan.reason)+section('范围',plan.tasks.map(scope).join('\n')+'\n不做：'+plan.exclude)
    +section('分工与交接',children.map(c=>c.ref+'（'+c.id+'）\n'+delivery(plan.tasks.find(t=>t.id===c.id),plan.tasks,refs,plan.sc)).join('\n\n'))
    +section('整体验收',criteria(plan))+section('子 issue',table.join('\n')+'\n\n勾选清单：\n'+children.map(c=>'- [ ] '+c.ref).join('\n'))
    +section('并行 / 串行原则',children.map(c=>c.ref+' 开工组 '+c.group+'，合并批次 '+(order.get(c.id)+1)+'，'+rationale(plan.tasks.find(t=>t.id===c.id))+'，'+c.deps.replaceAll('\n','、')).join('\n'))
    +related(plan)+section('决策',decisionTable(plan.decisions))+section('上线后验证',plan.live)+section('分支与工作树')+section('变更记录','首次创建');
  return {title:'[总] '+parentTitle(plan.title),body,children,hints};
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
    const made = request(path,{title,body:body+'\n\n'+mark,labels:[label,plan.hold && 'hold'].filter(Boolean)});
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
