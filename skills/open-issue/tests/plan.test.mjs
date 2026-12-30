import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {writeFileSync,readFileSync,mkdtempSync,mkdirSync,rmSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {create,render,check} from '../scripts/plan.mjs';
import {validateInput} from '../scripts/lib/plan-input.mjs';
import {batchStatus} from '../../approve-exec/scripts/batch.mjs';
import {REPO,ghFrom,parentFixture} from '../../approve-exec/tests/fixtures/issues/build.mjs';

const common={repo:REPO,goal:'读取价格',reason:'展示金额',exclude:'不改库存',sc:['读取价格正确。验证：unit（测试点：price）']};
const plan={...common,key:'demo',title:'价格',priority:'P2（依据：改进）',hold:true,
  tasks:['a','b','c'].map(id=>({...common,id,title:id,base:'main',files:{[id+'.js']:'计算'},danger:'不能丢失精度',env:'不涉及：本地计算'}))};
plan.tasks[1].uses=[{from:'a',name:'price',input:'编号',output:'金额'}];

test('建单中断，重跑挂接且不重复，检查实际正文和开工状态',()=>{
  const issues=[],linked=[];
  const request=(path,data,method)=>{
    if (!data) return path.includes('sub_issues') ? linked : [...issues];
    if (method==='PATCH') return Object.assign(issues[0],data);
    if (data.sub_issue_id) return linked.push(issues.find(x=>x.id===data.sub_issue_id));
    const item={repository_url:'https://api.github.com/repos/'+REPO,...data,number:10+issues.length,id:100+issues.length,state:'open',created_at:'2030-01-01T00:00:00Z'};
    issues.push(item);
    if(issues.length===2) throw Error('中断');
    return item;
  };
  const status=issueRef=>{
    const f=parentFixture();
    for(const issue of issues) f['api repos/'+REPO+'/issues/'+issue.number]=issue;
    f['api repos/'+REPO+'/issues/10/sub_issues?per_page=100']=linked;
    const result=batchStatus({gh:ghFrom(f),issueRef});
    for (const item of result.items) item.ref=item.ref.toUpperCase();
    return result;
  };
  assert.deepEqual(create(plan,{request}),render(plan));
  assert.equal(issues.length,0);
  const registered=[];
  const run=()=>create(plan,{apply:true,request,status,register:ref=>registered.push(ref)});
  assert.throws(run,/中断/);
  assert.deepEqual(run().dispatchable,[REPO+'#11',REPO+'#12']);
  assert.deepEqual(registered,[11,12,13,10].map(n=>REPO+'#'+n));
  assert.equal(run().items[2].state,'waiting');
  assert.equal(issues.length,4);
  assert.equal(linked.length,3);
  assert.deepEqual(issues[0].body.match(/^- \[ \] [\w.-]+\/[\w.-]+#\d+$/gm),linked.map(i=>'- [ ] '+REPO+'#'+i.number));
  assert.match(issues[3].body,/#11 的草稿开工/);
  const root=fileURLToPath(new URL('../../../',import.meta.url));
  mkdirSync(root+'_tmp',{recursive:true});
  const dir=mkdtempSync(root+'_tmp/plan-');
  try {
    for(const issue of linked) {
      writeFileSync(dir+'/body',issue.body);
      execFileSync('bash',[root+'scripts/gates/check-pr-issue.sh',REPO+'#'+issue.number,'--file',dir+'/body']);
    }
  } finally {rmSync(dir,{recursive:true});}
});
test('一次列出缺项、接口、环和撞车',()=>{
  const p=structuredClone(plan);
  p.tasks[0].after=['b'];
  p.tasks[1].uses[0].name='';
  p.tasks[2].files=p.tasks[0].files;
  p.title='';
  const msg=check(p).errors.join('\n');
  for(const re of [/title/,/接口/,/成环/,/a.js/]) assert.match(msg,re);
});

test('跨仓协议并行开发，发布分支回补等待主线，错误输入不触碰 GitHub',()=>{
  const p=structuredClone(plan);
  p.tasks[1].repo='acme/client';
  p.tasks[1].uses[0].parallel=true;
  p.tasks[2].base='release/v2';
  p.tasks[2].backport='a';
  p.tasks[2].files=p.tasks[0].files;
  const [a,b,c]=render(p).children;
  assert.equal(a.group,b.group);
  assert.match(b.deps,/先合.*price/);
  assert.notEqual(c.group,a.group);
  assert.match(c.deps,/回补：acme\/app#2/);
  p.tasks[2].env='涉及：外部服务';
  assert.throws(()=>create(p,{apply:true,request:()=>assert.fail('不该发请求')}),/真实环境/);
});

test('建单前核对类型和含括号的接口',()=>{
  const p=structuredClone(plan);
  p.tasks[1].uses[0].name='quote(sku)';
  p.tasks[1].uses[0].input='编号(string)';
  assert.deepEqual(check(p).errors,[]);
  p.tasks[1].kind='未知';
  assert.throws(()=>create(p,{apply:true,request:()=>assert.fail('不该发请求')}),/执行类型/);
});

test('单 PR 只建独立单，重跑复用原单，保留优先级与 hold',()=>{
  const single={...plan,tasks:[plan.tasks[0]]};
  const issues=[];
  const request=(path,data)=>{
    if(!data) return [...issues];
    const issue={...data,number:10,state:'open',created_at:'2030-01-01T00:00:00Z'};
    issues.push(issue);
    return issue;
  };
  const status=issueRef=>{
    const f=parentFixture();
    f['api repos/'+REPO+'/issues/10/sub_issues?per_page=100']=[];
    f['api repos/'+REPO+'/issues/10']=issues[0];
    return batchStatus({gh:ghFrom(f),issueRef});
  };
  assert.match(render(single).body,/^> 独立 issue/);
  const register=ref=>({ref,status:'registered'});
  for(let i=0;i<2;i++) assert.deepEqual(create(single,{apply:true,request,status,register}).handoff,
    {ref:REPO+'#10',status:'registered'});
  assert.equal(issues.length,1);
  assert.deepEqual(issues[0].labels,['hold']);
  assert.ok(issues[0].body.includes(plan.priority));
  assert.throws(()=>create({...single,recordOnly:true},{apply:true,request,status}),/非执行/);
  assert.equal(issues.length,1);
});

test('原表挂 hold 而远端标签已丢时，重跑在交接前停止',()=>{
  for (const tasks of [[plan.tasks[0]],plan.tasks.slice(0,2)]) {
    const p={...plan,tasks,hold:true};
    const issues=[], linked=[], registered=[];
    const request=(path,data,method)=>{
      if(!data) return path.includes('sub_issues') ? [...linked] : [...issues];
      if(method==='PATCH') return Object.assign(issues[0],data);
      if(data.sub_issue_id) return linked.push(issues.find(i=>i.id===data.sub_issue_id));
      const issue={...data,labels:data.labels.map(name=>({name})),number:10+issues.length,id:100+issues.length,state:'open'};
      issues.push(issue); return issue;
    };
    const status=()=>({ok:true,items:(tasks.length===1?issues:linked).map(i=>({ref:REPO+'#'+i.number,state:'ready'}))});
    const register=ref=>(registered.push(ref),{ref,status:'registered'});
    create(p,{apply:true,request,status,register});
    assert.equal(registered.length,tasks.length===1?1:3);
    issues.at(-1).labels=issues.at(-1).labels.filter(l=>l.name!=='hold');
    registered.length=0;
    assert.throws(()=>create(p,{apply:true,request,status,register}),/hold 标签缺失/);
    assert.deepEqual(registered,[]);
    assert.equal(issues.length,tasks.length===1?1:3);
  }
});

test('独立单只需一份目标与验收，不因仓名大小写或授权键顺序拒收',()=>{
  const {title,...task}=plan.tasks[0];
  const minimal={key:'one',repo:REPO,title,priority:plan.priority,tasks:[task]};
  assert.deepEqual(check(minimal).errors,[]);
  assert.ok(render(minimal).body.includes(task.goal));
  const authorization={entries:[],admin:false,changeCI:false};
  const row={...task,repo:REPO.toUpperCase(),authorization:{changeCI:false,...authorization}};
  assert.deepEqual(check({...minimal,authorization,tasks:[row]}).errors,[]);
  assert.throws(()=>render({...minimal,authorization:{...authorization,admin:true},tasks:[row]}),/授权不一致/);
  assert.throws(()=>render({...minimal,tasks:[{...task,sc:[]}]}),/验收/);
});

test('独立单带空白的保留标题也在写入前拒收，多单只加一个总单标记',()=>{
  for(const title of [' [总] 价格','\t[子1/1] 价格']){
    assert.throws(()=>create({...plan,title,tasks:[plan.tasks[0]]},
      {apply:true,request:()=>assert.fail('不能请求 GitHub')}),/标题/);
  }
  assert.equal(render({...plan,title:'[总] 价格'}).title,'[总] 价格');
});

test('总单去掉标记后须有实际标题，写入前拒绝空标题',()=>{
  for (const title of ['[总]', '  [总]  ', '[总] [总] ']) {
    assert.throws(()=>create({...plan,title},{apply:true,request:()=>assert.fail('不能请求 GitHub')}),/总单标题/);
  }
  assert.equal(render({...plan,title:'  [总] [总] 价格 '}).title,'[总] 价格');
});

test('入口说明里的 live 模板路径都由同步脚本装配', async ()=>{
  const {readFileSync}=await import('node:fs');
  const {TASK_WORKFLOW_LINKS}=await import('../../../sync/apply-harness-live.mjs');
  const root=new URL('../../../',import.meta.url);
  const docs=['skills/open-issue/SKILL.md','global-rules/task-issue-detail.md','skills/build-accept/SKILL.md'];
  let seen=0;
  for (const doc of docs) {
    const text=readFileSync(new URL(doc,root),'utf8');
    for (const [,rel] of text.matchAll(/~\/AI-Agent\/Claude\/capabilities\/source\/(templates\/[\w./-]+\.md)/g)) {
      seen++;
      assert.ok(Object.hasOwn(TASK_WORKFLOW_LINKS,rel),`${doc} 引用的 ${rel} 不是同步装配的 live 路径`);
    }
  }
  assert.ok(seen>=4,'应覆盖总单与子单模板引用');
});

test('sc 写成字符串或对象时报错写明正确格式',()=>{
  const single={...plan,tasks:[plan.tasks[0]]};
  for (const sc of ['读取价格正确。验证：unit',[{text:'读取价格正确',layer:'unit'}]]) {
    const {errors}=check({...single,tasks:[{...plan.tasks[0],sc}]});
    assert.ok(errors.some(e=>e.includes('字符串数组') && e.includes('验证：<层>')),JSON.stringify(errors));
  }
  const {errors}=check({...single,tasks:[{...plan.tasks[0],sc:[]}]});
  assert.ok(errors.some(e=>e.includes('"sc":["')),JSON.stringify(errors));
});

test('三个入口对错误计划给出同一诊断，正式模式也不发请求',()=>{
  for (const [edit,why] of [
    [p=>p.hlod=false,/hlod.*迁移/],
    [p=>p.hold='false',/hold.*布尔/],
    [p=>p.authorization={entries:[],admin:'false'},/授权单/],
    [p=>p.tasks[1].usess=[],/usess/],
    [p=>p.tasks[1].uses[0].paralell=true,/paralell/],
    [p=>p.tasks[1].uses[0].parallel='false',/parallel.*布尔/],
    [p=>p.tasks[1].after=['a'],/矛盾/],
    [p=>p.tasks[2].after=['b','b'],/重复/],
    [p=>p.tasks[0].wait=[{from:'b',reason:'需要服务'}],/成环/],
    [p=>p.tasks[2].repo='other/app',/关联项/],
    [p=>p.tasks[2].backport='a',/回补/],
    [p=>Object.assign(p.tasks[2],{base:'release/v1',repo:'acme/other',backport:'a',files:p.tasks[0].files}),/回补/],
    [p=>Object.assign(p.tasks[2],{base:'release/v1',backport:'a'}),/回补/],
    [p=>p.sc=['观察线上。验证：github-live（测试点：首轮）'],/上线后验证/],
  ]) {
    const p=structuredClone(plan);
    edit(p);
    const message=check(p).errors.join('\n');
    assert.match(message,why);
    for (const apply of [true,false])
      assert.throws(()=>create(p,{apply,request:()=>assert.fail('不能请求')}),{message});
  }
});

test('按可写文件和验收层分类，旧计划给出迁移提示，单 PR 保留关联和上线安排',()=>{
  const p=structuredClone({...plan,tasks:[plan.tasks[0]],related:['other/app#1'],live:'上线后由作者核对首轮运行'});
  delete p.sc;
  const [t]=p.tasks;
  t.readOnly=['ui/view.tsx'];
  assert.match(check(p).hints.join(),/kind/);
  assert.match(render(p).body,/独立 issue · 执行类型 逻辑.*只读参考.*other\/app#1.*首轮运行/s);
  t.files={'view.tsx':'交互'};
  assert.match(render(p).body,/执行类型 界面/);
  t.kind='逻辑';
  assert.throws(()=>render(p),/判定为界面/);
  t.files={'calc.js':'计算'};
  t.sc=['看结果。验证：browser-fixture（测试点：渲染）'];
  assert.throws(()=>render(p),/判定为混合/);
  delete t.kind;
  assert.match(render(p).body,/执行类型 混合/);
  t.sc=['核对线上。验证：github-live（测试点：首轮）'];
  t.env='涉及：线上状态（首轮）';
  assert.match(render(p).body,/上线后验证/);
});

test('通配写入相交须处理，共享只读资料无冲突，仅合入顺序不阻塞开发',()=>{
  const p=structuredClone(plan);
  const [a,,c]=p.tasks;
  a.readOnly=c.readOnly=['spec.md'];
  a.files={'src/**/price*.js':'计算'};
  c.files={'src/client/*.js':'显示'};
  assert.throws(()=>render(p),/范围重叠/);
  c.after=['a'];
  const children=render(p).children;
  assert.equal(children[0].group,children.find(x=>x.id==='c').group);
  delete c.after;
  c.files={'src/client/*.ts':'显示'};
  assert.deepEqual(check(p).errors,[]);
});

test('五种关系分别输出草稿、开发、最终验收和合入，供方引用来自实际映射',()=>{
  for (const [edge,start,dev,group] of [
    [{wait:[{from:'a',reason:'服务须上线'}]},/#71 合入/,/#71 合入/,'G2'],
    [{after:['a']},/立即/,/立即/,'G1'],
    [{uses:[{...plan.tasks[1].uses[0],parallel:true}]},/协议|约定接口/,/并行/,'G1'],
    [{uses:plan.tasks[1].uses},/可用草稿/,/可用草稿/,'G2'],
    [{backport:'a',base:'release/v1',files:plan.tasks[0].files},/检查通过/,/只回补/,'G2'],
  ]) {
    const p={...plan,tasks:[plan.tasks[0],{...plan.tasks[2],...edge}]};
    const child=render(p,REPO+'#70',new Map([['a',REPO+'#71'],['c',REPO+'#90']])).children[1];
    assert.equal(child.group,group);
    assert.match(child.body.match(/开草稿：(.+)/)[1],start);
    assert.match(child.body.match(/开发：(.+)/)[1],dev);
    assert.match(child.body,/最终验收：.*#71.*复判.*复测\n合入：.*#71.*先合/);
  }
});

test('挂接期间总单被编辑，重试也不覆盖或另建',()=>{
  const issues=[],linked=[];
  function request(path,data,method) {
    if (!data) return structuredClone(path.includes('sub_issues')?linked:issues);
    if (method==='PATCH') assert.fail('不应覆盖总单');
    if (data.sub_issue_id) {
      issues[0].body='人工补充\n'+issues[0].body;
      return linked.push({id:data.sub_issue_id});
    }
    const item={...data,state:'open',number:issues.length+20,id:issues.length+30};
    issues.push(item);
    return structuredClone(item);
  }
  for (let i=0;i<2;i++) assert.throws(()=>create(plan,{apply:true,request}),/总单已有变动/);
  assert.equal(issues.length,4);
  assert.equal(linked.length,3);
});

test('总单清单和交接按实际上下游编号生成，映射不可虚构',()=>{
  const p=structuredClone(plan);
  p.tasks[2].after=['b'];
  p.tasks[1].readOnly=['spec.md'];
  const refs=new Map([['a',REPO+'#17'],['b',REPO+'#22'],['c',REPO+'#25']]);
  const {body,children}=render(p,REPO+'#10',refs);
  assert.equal(body.split('勾选清单：')[1].match(/^- \[ \] /gm).length,3);
  for(const r of refs.values()) assert.ok(body.includes('- [ ] '+r));
  assert.match(body,/合并依据：先交付约定接口/);
  assert.match(children[0].body,/下游接收：b（.*）接收 price 的输出 金额/);
  const child=children.find(c=>c.id==='b').body;
  for(const s of ['执行会话 负责 读取价格','#17 提供 price，输入 编号，输出 金额','SC1 → 本单 PR SC1 → 总单 SC1','撤销本 PR','风险：不能丢失精度'])
    assert.ok(body.includes(s) && child.includes(s),s);
  assert.ok(!child.split('## 只读参考')[0].includes('spec.md'));
  assert.match(child,/下游接收：c（.*）接收 读取价格 的合入版/);
  p.sc.push(p.sc[0]);
  assert.doesNotMatch(render(p).body,/→ 总单 SC/);
  p.tasks[1].delivery={};
  assert.throws(()=>render(p),/未知字段/);
});

test('测试通配包含约定的夹具写入范围，只读夹具不算写入',()=>{
  const p=structuredClone(plan);
  p.tasks[0].files={'src/**/*.test.ts':'补回归'};
  p.tasks[2].readOnly=['src/__tests__/helper.ts'];
  assert.deepEqual(check(p).errors,[]);
  delete p.tasks[2].readOnly;
  p.tasks[2].files={'src/__tests__/helper.ts':'改夹具'};
  assert.throws(()=>render(p),/范围重叠.*helper.ts/);
});

test('明确后缀的代码通配参与分类，测试、夹具和文档不改变逻辑分类',()=>{
  const t={...plan.tasks[0],kind:'逻辑'};
  const p={...plan,tasks:[t]};
  for (const pattern of ['tests/**/*.test.mjs','src/**/*.test.ts','docs/**/*.md','src/lib/*.mjs']) {
    t.files={'src/a.js':'计算',[pattern]:'配套修改'};
    assert.match(render(p).body,/执行类型 逻辑/);
  }
  t.files={'src/view.tsx':'界面','src/server/*.js':'服务'};
  t.kind='界面';
  assert.throws(()=>render(p),/混合/);
  delete t.kind;
  assert.match(render(p).body,/执行类型 混合/);
  t.files={'src/**':'多类文件','src/a.js':'计算'};
  assert.match(render(p).body,/执行类型 混合/);
});

test('沿用派单的界面档位语法，验收层前的数字不是验证层',()=>{
  const t={...plan.tasks[0],kind:'逻辑'};
  const p={...plan,tasks:[t]};
  delete p.sc;
  for(const ui of ['档位：不涉及（纯逻辑）','**不涉及**：逻辑改动','none']) {
    t.ui=ui;
    assert.deepEqual(check(p).errors,[]);
  }
  t.sc=['验证：100 项都正确。验证：browser-fixture（测试点：展示）'];
  assert.throws(()=>render(p),/判定为混合/);
});

test('冲突指出双方字段，根单清单与实际子单顺序一致',()=>{
  const p=structuredClone(plan);
  p.tasks[1].after=['a'];
  assert.match(check(p).errors.join(),/uses.*after/);
  delete p.tasks[1].after;
  p.tasks[1].dependsOn=['a'];
  assert.match(check(p).errors.join(),/dependsOn/);
  delete p.tasks[1].dependsOn;
  const out=render(p,REPO+'#50',new Map([['a',REPO+'#58'],['b',REPO+'#62'],['c',REPO+'#59']]));
  assert.deepEqual(out.body.match(/^- \[ \] [\w.-]+\/[\w.-]+#\d+$/gm),out.children.map(c=>'- [ ] '+c.ref));
  p.tasks[1].sc=['上线后验证首轮结果。验证：contract（测试点：结果）'];
  assert.throws(()=>render(p),/上线后验证/);
});

test('外部关联写入前核对反链，编号相似和已关闭的关联项不能交接',()=>{
  const p={...plan,tasks:[plan.tasks[0]],related:['other/demo#9']};
  const issues=[];
  const target={number:9,state:'open',body:'关联计划：'+REPO+':demo2'};
  function request(path,data) {
    if (path==='repos/other/demo/issues/9') return target;
    if (!data) return issues.slice();
    const row={...data,number:30,state:'open'};
    issues.push(row);
    return row;
  }
  const run=()=>create(p,{apply:true,request,status:ref=>({ok:true,items:[{ref,state:'ready'}]}),register:ref=>ref});
  assert.match(render(p).body,/关联项.*other\/demo#9/s);
  assert.match(render(p).hints.join(),/反链/);
  assert.throws(run,/反链/);
  assert.equal(issues.length,0);
  target.body='关联计划：'+REPO+':demo';
  assert.equal(run().handoff,REPO+'#30');
  target.body=REPO+'#300';
  assert.throws(run,/反链/);
  target.body=REPO+'#30';
  assert.equal(run().handoff,REPO+'#30');
  target.state='closed';
  assert.throws(run,/关联项/);
  assert.equal(issues.length,1);
});

test('回补必须核对仓库实际发布分支，缺失或读错分支不能写入',()=>{
  const p=structuredClone(plan);
  Object.assign(p.tasks[2],{base:'release/v3',backport:'a',files:p.tasks[0].files});
  for(const branch of [null,{name:'release/v30'}]){
    let writes=0;
    const request=(path,data)=>{
      if(data) writes++;
      return path.endsWith('/branches/release%2Fv3') ? branch : [];
    };
    assert.throws(()=>create(p,{apply:true,request}),/发布分支/);
    assert.equal(writes,0);
  }
});

test('组合依赖分别说明开发条件和合入顺序',()=>{
  for(const wait of [true,false]){
    const p=structuredClone(plan);
    const task=p.tasks[1];
    task.after=['c'];
    if(wait){
      delete task.uses;
      task.wait=[{from:'a',reason:'先确定计价单位'}];
    }
    const line=render(p).body.split('## 并行 / 串行原则')[1].split('\n').find(s=>s.includes('开发须满足上游条件'));
    assert.doesNotMatch(line,/开发可独立进行/);
    assert.match(line,wait?/先确定计价单位/:/先交付约定接口/);
    assert.match(line,/发布先后/);
  }
});

test('#675 SC9：create 默认只同步上看板，不再调 board-handoff、不留待投递占位且不返回 message',()=>{
  const single=structuredClone(plan);
  single.tasks=[single.tasks[0]];
  single.hold=false;
  const issues=[];
  const commentPosts=[];
  const request=(path,data,method)=>{
    if (path.includes('/comments')) {
      commentPosts.push({path,data,method});
      return {};
    }
    if (!data) return [...issues];
    const item={repository_url:'https://api.github.com/repos/'+REPO,...data,number:50+issues.length,id:500+issues.length,state:'open',created_at:'2030-01-01T00:00:00Z'};
    issues.push(item);
    return item;
  };
  const status=issueRef=>{
    const f=parentFixture();
    for(const issue of issues) {
      f['api repos/'+REPO+'/issues/'+issue.number]=issue;
      f['api repos/'+REPO+'/issues/'+issue.number+'/sub_issues?per_page=100']=[];
      f['api repos/'+REPO+'/issues/'+issue.number+'/comments?per_page=100&page=1']=[];
      f['api repos/'+REPO+'/issues/'+issue.number+'/timeline?per_page=100&page=1']=[];
    }
    return batchStatus({gh:ghFrom(f),issueRef});
  };
  const synced=[];
  const sync=parsed=>{
    synced.push(parsed);
    return {body:issues[0].body,archived:false,parent:null};
  };
  const out=create(single,{apply:true,request,status,sync});
  assert.deepEqual(synced,[{repo:REPO,number:50,ref:REPO+'#50'}]);
  assert.deepEqual(out.handoff,{ref:REPO+'#50',status:'registered',archived:false,parent:null});
  assert.equal('message' in out.handoff,false);
  assert.equal(commentPosts.length,0);

  const closedOut=create(single,{apply:true,request,status,sync:()=>({archived:true})});
  assert.deepEqual(closedOut.handoff,{ref:REPO+'#50',status:'closed',archived:true});
  assert.equal('message' in closedOut.handoff,false);

  // 回放：建单成功、入板前中断时不留「待投递」占位，下一轮重跑复用原单并补入板
  const retryIssues=[];
  const retryComments=[];
  const retryRequest=(path,data,method)=>{
    if (path.includes('/comments')) {
      retryComments.push({path,data,method});
      return {};
    }
    if (!data) return [...retryIssues];
    const item={repository_url:'https://api.github.com/repos/'+REPO,...data,number:60+retryIssues.length,id:600+retryIssues.length,state:'open',created_at:'2030-01-01T00:00:00Z'};
    retryIssues.push(item);
    return item;
  };
  const retryStatus=issueRef=>{
    const f=parentFixture();
    for(const issue of retryIssues) {
      f['api repos/'+REPO+'/issues/'+issue.number]=issue;
      f['api repos/'+REPO+'/issues/'+issue.number+'/sub_issues?per_page=100']=[];
      f['api repos/'+REPO+'/issues/'+issue.number+'/comments?per_page=100&page=1']=[];
      f['api repos/'+REPO+'/issues/'+issue.number+'/timeline?per_page=100&page=1']=[];
    }
    return batchStatus({gh:ghFrom(f),issueRef});
  };
  assert.throws(()=>create(single,{apply:true,request:retryRequest,status:retryStatus,sync:()=>{throw new Error('入板前中断');}}),/入板前中断/);
  assert.equal(retryIssues.length,1);
  assert.equal(retryComments.length,0);
  const syncedRetry=[];
  const recovered=create(single,{apply:true,request:retryRequest,status:retryStatus,sync:parsed=>{
    syncedRetry.push(parsed);
    return {body:retryIssues[0].body,archived:false,parent:null};
  }});
  assert.equal(retryIssues.length,1);
  assert.deepEqual(syncedRetry,[{repo:REPO,number:60,ref:REPO+'#60'}]);
  assert.deepEqual(recovered.handoff,{ref:REPO+'#60',status:'registered',archived:false,parent:null});
  assert.equal('message' in recovered.handoff,false);
  assert.equal(retryComments.length,0);
});

const decision = {date:'2030-01-01',decision:'保留原价',type:'产品',who:'用户',basis:'价格约定'};

test('决策对象按原顺序输出六列，单元格中的竖线不会拆列',()=>{
  const decisions=[decision,{date:'2030-01-02',decision:'使用分',type:'技术',who:'开发',basis:'精度|兼容'}];
  const {body}=render({...plan,decisions});
  assert.equal(body.split('## 决策\n\n')[1].split('\n\n## ')[0],[
    '| 编号 | 日期 | 决策 | 类型 | 谁定 | 依据 |',
    '|---|---|---|---|---|---|',
    '| D1 | 2030-01-01 | 保留原价 | 产品 | 用户 | 价格约定 |',
    '| D2 | 2030-01-02 | 使用分 | 技术 | 开发 | 精度&#124;兼容 |',
  ].join('\n'));
  assert.doesNotMatch(body,/\[object Object\]/);
});

test('决策字符串保留原有空格与换行',()=>{
  const decisions='  第一条\n第二条  ';
  assert.equal(render({...plan,decisions}).body,render(plan).body.replace('## 决策\n\n无','## 决策\n\n'+decisions));
});

test('检查与渲染都拒绝错误决策并定位到具体字段',()=>{
  const {basis,...missing}=decision;
  for (const [value,key] of [[missing,'.basis'],[{...decision,type:'业务'},'.type'],[null,''],['文本',''],
    [{...decision,who:' '},'.who'],[{...decision,date:1},'.date'],[{...decision,decision:'一\n二'},'.decision']]) {
    const invalid={...plan,decisions:[decision,value]};
    const label='decisions[1]'+key;
    assert.ok(check(invalid).errors.some(e=>e.includes(label)),label);
    assert.throws(()=>render(invalid),e=>e.message.includes(label));
  }
  for (const decisions of [' ',null,{},true,[]]) assert.throws(()=>render({...plan,decisions}),/decisions/);
});

test('索引预览只给本地 BUILD，不写入计划、决定或子单正文', () => {
  const repo = 'PraiseZhu/ai-workspace';
  const input = JSON.parse(JSON.stringify(plan).replaceAll(REPO, repo));
  input.tasks[0].files = { 'skills/approve-exec/scripts/batch.mjs': '计算' };
  const before = structuredClone(input);
  const knowledge = { repo, ref: 'demo/a', newTask: true, author: 'PraiseZhu', roles: { build: { specialty: true } } };
  const baseline = create(input);
  const preview = create(input, { knowledge, specialty: 'workspace' });
  assert.match(preview.hints.pop(), /任务知识 build[^]*决定：子单由主控验收/);
  assert.deepEqual(preview, baseline);
  assert.deepEqual(create(input, { knowledge }), baseline);
  assert.deepEqual(input, before);
});

test('旧计划开单直接引用 GitHub 创建版，重跑不把更新时间当成首版',()=>{
  const single={...plan,tasks:[{...plan.tasks[0],refs:'示例\n- [ ] SC99 参考文案'}]};
  const issues=[];
  let calls=0;
  const ref=REPO+'#10';
  const request=(_path,data)=>{
    calls++;
    if (!data) return [...issues];
    const item={...data,number:10,state:'open',created_at:'2030-01-01T00:00:00Z'};
    issues.push(item);
    return item;
  };
  const run=()=>create(single,{apply:true,request,register:()=>({}),
    status:()=>({ok:true,items:[{ref,state:'open'}]})}).items[0].basis;
  const basis=run();
  assert.equal(calls,2);
  assert.deepEqual(basis,{ref,version:issues[0].created_at,criteria:['SC1'],prohibitions:['不做','绝不能发生的事']});
  issues[0].updated_at='2030-01-02T00:00:00Z';
  assert.deepEqual(run(),basis);
  assert.equal(calls,3);
  delete issues[0].created_at;
  assert.equal(run().version,'待核');
});

test('开单检查要求受保护的可改路径逐个写出文件名',t=>{
  const repo='PraiseZhu/ai-workspace';
  const root=fileURLToPath(new URL('../../../',import.meta.url));
  mkdirSync(root+'_tmp',{recursive:true});
  const dir=mkdtempSync(root+'_tmp/plan-');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=dir+'/plan.json';
  const run=scope=>{
    const task={...plan.tasks[0],repo,files:{[scope]:'计算'},readOnly:['skills/demo/**']};
    writeFileSync(file,JSON.stringify({...plan,repo,tasks:[task]}));
    return spawnSync(process.execPath,[root+'skills/open-issue/scripts/plan.mjs','check',file],{encoding:'utf8'});
  };
  const rejected=run('skills/demo/scripts/*.mjs');
  assert.equal(rejected.status,1,rejected.stderr);
  assert.ok(JSON.parse(rejected.stdout).errors.some(s=>s.includes('受保护路径须写精确文件：skills/demo/scripts/*.mjs') && s.includes('预定文件名')));
  for (const scope of ['skills/demo/scripts/run.mjs','docs/notes/*.md']) {
    const accepted=run(scope);
    assert.equal(accepted.status,0,accepted.stderr || accepted.stdout);
    assert.deepEqual(JSON.parse(accepted.stdout).errors,[]);
  }
  assert.deepEqual(check({...plan,tasks:[{...plan.tasks[0],files:{'src/**/*.mjs':'计算'}}]}).errors,[]);
});

test('取舍范围只改变参考，既定要求保留来源', () => {
  const scope = '取舍范围〔restore〕 在不覆盖原文件的前提下选择恢复条件';
  for (const count of [1, 3]) {
    const input = structuredClone(plan);
    input.tasks.length = count;
    input.decisions = [{ date: '2026-12-27', decision: '不覆盖原件', type: '产品', who: '用户', basis: '确认稿' }];
    const old = render(input);
    if (count > 1) assert.match(old.body, /不覆盖原件 \| 产品 \| 用户 \| 确认稿/);
    input.tasks[0].refs = scope;
    assert.deepEqual(check(input).errors, []);
    const next = render(input);
    const task = next.children[0] ?? next;
    assert.ok(task.body.includes('## 参考\n\n' + scope + '\n\n## 待定问题\n\n无'));
    task.body = task.body.replace(scope, '无');
    assert.deepEqual(next, old);
  }
});

test('#1008 SC1：独立单外层重复且一致兼容，外层独有或冲突指出去向，外层决策无损保留', () => {
  const { title, ...task } = plan.tasks[0];
  const sameOuter = { ...plan, title, tasks: [{ ...task }] };
  assert.deepEqual(validateInput(sameOuter), []);
  assert.deepEqual(check(sameOuter).errors, []);

  // 外层决策在独立单正文无损保留（数组与纯文本两种格式）
  const withDecisions = {
    key: 'one-dec', repo: REPO, title, priority: plan.priority,
    decisions: [{ date: '2026-12-30', decision: '保留原件不覆盖', type: '产品', who: '用户', basis: '确认稿' }],
    tasks: [{ ...task }],
  };
  assert.deepEqual(check(withDecisions).errors, []);
  assert.match(render(withDecisions).body, /## 决策\n\n\| 编号 \| 日期 \| 决策 \| 类型 \| 谁定 \| 依据 \|\n\|---\|---\|---\|---\|---\|---\|\n\| D1 \| 2026-12-30 \| 保留原件不覆盖 \| 产品 \| 用户 \| 确认稿 \|/);
  const withTextDecision = { ...withDecisions, decisions: '保留原定边界' };
  assert.match(render(withTextDecision).body, /## 决策\n\n保留原定边界/);

  // 外层独有或冲突的 goal / reason / exclude / sc 不得静默吞掉
  for (const [field, mutate] of [
    ['goal', p => { p.goal = '外层独有目标'; }],
    ['reason', p => { p.reason = '外层独有原因'; }],
    ['exclude', p => { p.exclude = '不改库存；不改账务'; }],
    ['sc', p => { p.sc = [...p.sc, '外层新增验收。验证：unit（测试点：extra）']; }],
    ['goal', p => { delete p.tasks[0].goal; p.goal = '只写在外层的目标'; }],
    ['sc', p => { delete p.tasks[0].sc; p.sc = ['只写在外层的验收。验证：unit（测试点：outer）']; }],
  ]) {
    const bad = structuredClone(sameOuter);
    mutate(bad);
    const inputErrors = validateInput(bad);
    assert.ok(inputErrors.some(e => e.includes('plan.' + field) && e.includes('tasks[0].' + field)), JSON.stringify(inputErrors));
    const checkErrors = check(bad).errors;
    assert.ok(checkErrors.some(e => e.includes('plan.' + field) && e.includes('tasks[0].' + field)), JSON.stringify(checkErrors));
    assert.throws(() => render(bad), new RegExp(`plan\\.${field}.*tasks\\[0\\]\\.${field}`));
    assert.throws(() => create(bad, { apply: true, request: () => assert.fail('冲突时不得写 GitHub') }), new RegExp(`plan\\.${field}`));
  }
});

function makeFrozenOriginPlan() {
  return {
    key: 'frozen-withdraw',
    repo: 'acme/dispatch',
    title: '撤回后停止外送',
    priority: 'P1（依据：防误外送）',
    hold: true,
    goal: '撤回后停止外送并阻断下游继续发送',
    reason: '避免已撤回单据继续外送',
    exclude: '不改库存',
    sc: [
      '撤回后全链路外送次数为零。验证：contract（测试点：e2e）',
      '撤回后外送次数为零且下游读取撤回状态后停止外送。验证：contract（测试点：relay）',
    ],
    tasks: [
      {
        id: 'cancel',
        repo: 'acme/dispatch',
        title: '撤回状态落库并归零外送',
        base: 'main',
        kind: '逻辑',
        goal: '记录撤回状态并禁止再次外送',
        reason: '为下游提供撤回状态',
        exclude: '不改库存',
        files: { 'src/cancel.js': '写入撤回状态并拦截外送' },
        danger: '撤回后外送次数为零',
        env: '不涉及：本地契约测试',
        sc: [
          '撤回后外送次数为零。验证：contract（测试点：cancel）',
        ],
      },
      {
        id: 'relay',
        repo: 'acme/dispatch',
        title: '下游读取撤回状态后停止外送',
        base: 'main',
        kind: '逻辑',
        goal: '下游读取撤回状态后停止外送',
        reason: '避免下游队列继续转发',
        exclude: '不改库存',
        files: { 'src/relay.js': '消费撤回状态并停发' },
        uses: [{ from: 'cancel', name: 'cancelState', input: '单号', output: '撤回状态' }],
        danger: '不得在已撤回时继续转发',
        env: '不涉及：本地契约测试',
        sc: [
          '下游读取撤回状态后停止外送。验证：contract（测试点：relay）',
        ],
      },
    ],
    origin: {
      version: 'v1',
      planVersion: 'v1',
      privateRef: 'SYNTH-PRIVATE-DOC-REF-1008',
      privateMarkers: ['SYNTH-PRIVATE-MARKER-1008'],
      items: [
        {
          id: 'R1',
          kind: 'prohibition',
          expected: '撤回后外送次数为零',
          targets: [
            { task: 'cancel', section: 'danger' },
            { task: 'cancel', section: 'sc', sc: 1 },
            { task: 'root', section: 'sc', sc: 2 },
          ],
          privateNote: 'SYNTH-PRIVATE-NOTE-1008 仅本机对照',
        },
        {
          id: 'R2',
          kind: 'scope',
          expected: 'src/cancel.js',
          targets: [{ task: 'cancel', section: 'scope', repo: 'acme/dispatch' }],
        },
        {
          id: 'R3',
          kind: 'acceptance',
          expected: '下游读取撤回状态后停止外送',
          dependsOn: ['R1'],
          targets: [
            { task: 'relay', section: 'sc', sc: 1 },
            { task: 'root', section: 'sc', sc: 2 },
          ],
        },
        {
          id: 'R4',
          kind: 'prohibition',
          expected: '不改库存',
          targets: [
            { task: 'root', section: 'exclude' },
            { task: 'cancel', section: 'exclude' },
            { task: 'relay', section: 'exclude' },
          ],
        },
        {
          id: 'R5',
          kind: 'acceptance',
          expected: '撤回后全链路外送次数为零',
          targets: [{ task: 'root', section: 'sc', sc: 1 }],
        },
        {
          id: 'R6',
          kind: 'needs_approval',
          expected: '开放外部回调白名单',
          reason: '需安全评审另行审批',
          owner: '安全负责人',
          trigger: '取得书面审批记录',
          destination: '安全审批工单（不建工程任务）',
        },
      ],
    },
  };
}

test('#1008 SC2：总单独验、拆成多条、共同承接、歧义不编造、非工程/待批项校验与 SKILL 示例往返', () => {
  const base = makeFrozenOriginPlan();
  // 共同承接（cancel 与 relay 同指向 root SC2，且 R5 仅总单独验 root SC1）
  base.origin.items[0].targets.push({ task: 'relay', section: 'sc', sc: 1 });
  base.tasks[1].sc[0] = '下游读取撤回状态后停止外送且撤回后外送次数为零。验证：contract（测试点：relay）';
  const renderedJoint = render(base);
  assert.equal(renderedJoint.coverage.complete, true);
  assert.match(renderedJoint.body, /总单独验：总单 SC1（原要求 R5）/);
  assert.match(renderedJoint.children[0].body, /SC1 → 本单 PR SC1 → 总单 SC2（原要求 R1，共同承接：cancel、relay）/);
  assert.match(renderedJoint.children[1].body, /SC1 → 本单 PR SC1 → 总单 SC2（原要求 R1\/R3，共同承接：cancel、relay）/);

  // 拆成多条（同一原要求拆到单任务多条 SC）
  const splitPlan = makeFrozenOriginPlan();
  splitPlan.tasks[0].sc.push('撤回后外送次数为零且写入审计日志。验证：unit（测试点：cancelAudit）');
  splitPlan.origin.items[0].targets.push({ task: 'cancel', section: 'sc', sc: 2 });
  const renderedSplit = render(splitPlan);
  assert.equal(renderedSplit.coverage.complete, true);
  assert.match(renderedSplit.children[0].body, /SC1 → 本单 PR SC1 → 总单 SC2（原要求 R1，拆分为 2 条）/);
  assert.match(renderedSplit.children[0].body, /SC2 → 本单 PR SC2 → 总单 SC2（原要求 R1，拆分为 2 条）/);

  // 无法唯一判定时不编造关联（同一原要求指向两个总单 SC）
  const ambiguous = makeFrozenOriginPlan();
  ambiguous.origin.items[0].targets.push({ task: 'root', section: 'sc', sc: 1 });
  ambiguous.sc[0] = '撤回后全链路外送次数为零且撤回后外送次数为零。验证：contract（测试点：e2e）';
  const renderedAmb = render(ambiguous);
  assert.equal(renderedAmb.coverage.complete, true);
  assert.doesNotMatch(renderedAmb.children[0].body, /SC1 → 本单 PR SC1 → 总单 SC/);

  // 非工程、条件未满足、待另批项缺字段或误挂 targets 必须拒绝
  for (const kind of ['non_engineering', 'unmet_condition', 'needs_approval']) {
    const pMissing = makeFrozenOriginPlan();
    pMissing.origin.items[5] = { id: 'R6', kind, expected: '待办项', reason: '原因' };
    assert.ok(check(pMissing).errors.some(e => e.includes('R6') && e.includes('owner')));

    const pTasked = makeFrozenOriginPlan();
    pTasked.origin.items[5] = {
      id: 'R6', kind, expected: '待办项',
      reason: '条件未满足', owner: '运维', trigger: '工单批准', destination: '运维队列',
      targets: [{ task: 'cancel', section: 'sc', sc: 1 }],
    };
    assert.ok(check(pTasked).errors.some(e => e.includes('不能自动建成任务')));
  }

  // 增量修订：previousVersion + changed
  const inc = makeFrozenOriginPlan();
  inc.origin.version = 'v2';
  inc.origin.planVersion = 'v2';
  inc.origin.previousVersion = 'v1';
  inc.origin.changed = ['R1'];
  const incOut = check(inc);
  assert.deepEqual(incOut.errors, []);
  assert.equal(incOut.coverage.mode, 'incremental');
  assert.deepEqual(incOut.coverage.changed, ['R1']);
  assert.equal(incOut.coverage.previousVersion, 'v1');

  // SKILL.md 脱敏示例往返验证
  const skillText = readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8');
  const match = skillText.match(/```json\n([\s\S]*?)\n```/);
  assert.ok(match, 'SKILL.md 应包含可复跑的 JSON 示例');
  const example = JSON.parse(match[1]);
  const exCheck = check(example);
  assert.deepEqual(exCheck.errors, []);
  assert.equal(exCheck.coverage.complete, true);
  assert.equal(exCheck.coverage.deferred.length, 1);
  assert.equal(exCheck.coverage.additions.length, 1);
  const exRender = render(example);
  const exCreate = create(example, { apply: false });
  assert.deepEqual(exCreate, exRender);
  assert.deepEqual(exCheck.coverage, exRender.coverage);
  assert.doesNotMatch(JSON.stringify({ exCheck, exRender, exCreate }), /SYNTH-PRIVATE-DOC-REF|SYNTH-PRIVATE-MARKER|仅本机核对用/);
});

test('#1016 开单示例把必写的验收文件列到责任子单，已有文件只读复用时不扩权', () => {
  const doc = readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8');
  const plan = JSON.parse(doc.match(/```json\n([\s\S]*?)\n```/)[1]);
  const path = 'tests/cancel.test.js';
  const child = input => render(input).children.find(row => row.id === 'cancel').body;
  const scope = input => child(input).split('## 范围（可改）\n')[1].split('\n## ')[0];
  assert.ok(scope(plan).includes('`' + path + '`'), '责任子单范围缺少必写的验收文件');

  const task = plan.tasks.find(row => row.id === 'cancel');
  delete task.files[path];
  task.files['src/cancel.js'] += '，同步修改 ' + path;
  task.readOnly = [path];
  assert.ok(check(plan).errors.some(error => error.includes(path) && error.includes('精确路径')));
  assert.throws(() => create(plan, { apply: false }), /精确路径/);

  // 另一份原件只要求运行现有测试，未要求修改它。
  plan.origin.items = plan.origin.items.filter(item => item.expected !== path);
  task.files['src/cancel.js'] = '拦截外送';
  assert.deepEqual(check(plan).errors, []);
  assert.ok(!scope(plan).includes(path));
  assert.ok(child(plan).includes(path));
});

test('#1008 SC3：同一冻结样本演练完整、删除禁项、弱化成仅提示、错版、错误归属、重复编号、缺依赖、新增无依据要求、同义改写与仅放参考段', () => {
  const noWrite = () => assert.fail('负例或改义待核不得发起外部写入');

  // 1. 完整
  const full = makeFrozenOriginPlan();
  const fullCheck = check(full);
  assert.deepEqual(fullCheck.errors, []);
  assert.equal(fullCheck.coverage.complete, true);
  assert.equal(fullCheck.coverage.status, 'complete');
  assert.deepEqual(fullCheck.coverage.review, []);

  // 2. 删除禁项（从 danger 和 sc 删去「撤回后外送次数为零」）
  const deletedDanger = makeFrozenOriginPlan();
  deletedDanger.tasks[0].danger = '不能丢失精度';
  const delCheck = check(deletedDanger);
  assert.ok(delCheck.errors.some(e => e.includes('R1') && e.includes('cancel.danger') && e.includes('遗漏')));
  assert.equal(delCheck.coverage.complete, false);
  assert.throws(() => create(deletedDanger, { apply: true, request: noWrite }), /R1.*cancel\.danger/);

  // 3. 弱化成仅提示（「撤回后外送次数为零」→「撤回后提示操作者」）
  const weakened = makeFrozenOriginPlan();
  weakened.tasks[0].danger = '撤回后提示操作者';
  weakened.tasks[0].sc[0] = '撤回后提示操作者。验证：contract（测试点：cancel）';
  const weakCheck = check(weakened);
  assert.ok(weakCheck.errors.some(e => e.includes('R1') && e.includes('弱化')));
  assert.equal(weakCheck.coverage.complete, false);
  assert.ok(weakCheck.coverage.review.some(r => r.id === 'R1' && r.status === 'weakened' && r.original === '撤回后外送次数为零' && r.actual.includes('撤回后提示操作者')));
  assert.throws(() => create(weakened, { apply: true, request: noWrite }), /弱化/);

  // 4. 错版（外层 planVersion 错版 & 单项 version 错版）
  const wrongPlanVer = makeFrozenOriginPlan();
  wrongPlanVer.origin.planVersion = 'v0';
  assert.ok(check(wrongPlanVer).errors.some(e => e.includes('错版')));
  assert.throws(() => create(wrongPlanVer, { apply: true, request: noWrite }), /错版/);

  const wrongItemVer = makeFrozenOriginPlan();
  wrongItemVer.origin.items[0].version = 'v0';
  assert.ok(check(wrongItemVer).errors.some(e => e.includes('R1') && e.includes('错版')));
  assert.throws(() => create(wrongItemVer, { apply: true, request: noWrite }), /错版/);

  // 5. 错误归属（不存在任务、错误仓、禁项放到 goal、子单填 live、总单填 danger、独立单填 root）
  const badOwnerCases = [
    p => { p.origin.items[0].targets[0].task = 'ghost'; },
    p => { p.origin.items[1].targets[0].repo = 'acme/other'; },
    p => { p.origin.items[0].targets[0].section = 'goal'; },
    p => { p.origin.items[2].targets[0] = { task: 'relay', section: 'live' }; },
    p => { p.origin.items[0].targets[0] = { task: 'root', section: 'danger' }; },
  ];
  for (const mutate of badOwnerCases) {
    const p = makeFrozenOriginPlan();
    mutate(p);
    assert.ok(check(p).errors.some(e => e.includes('错误归属')), JSON.stringify(check(p).errors));
    assert.throws(() => create(p, { apply: true, request: noWrite }), /错误归属/);
  }
  const singleRootBad = makeFrozenOriginPlan();
  singleRootBad.tasks = [singleRootBad.tasks[0]];
  delete singleRootBad.goal; delete singleRootBad.reason; delete singleRootBad.exclude; delete singleRootBad.sc;
  singleRootBad.origin.items = [
    { id: 'R1', kind: 'prohibition', expected: '撤回后外送次数为零', targets: [{ task: 'root', section: 'sc', sc: 1 }] },
  ];
  assert.ok(check(singleRootBad).errors.some(e => e.includes('独立单无单独总单') && e.includes('错误归属')));

  // 6. 重复编号（大小写不敏感）
  const dupId = makeFrozenOriginPlan();
  dupId.origin.items.push({ ...structuredClone(dupId.origin.items[0]), id: 'r1' });
  assert.ok(check(dupId).errors.some(e => e.includes('重复编号')));
  assert.throws(() => create(dupId, { apply: true, request: noWrite }), /重复编号/);

  // 7. 缺依赖（跨任务依赖未写入 uses/wait/after；以及工程项依赖待另批项）
  const missingDep = makeFrozenOriginPlan();
  delete missingDep.tasks[1].uses;
  assert.ok(check(missingDep).errors.some(e => e.includes('R3') && e.includes('缺依赖')));
  assert.throws(() => create(missingDep, { apply: true, request: noWrite }), /缺依赖/);

  const depOnDeferred = makeFrozenOriginPlan();
  depOnDeferred.origin.items[2].dependsOn = ['R1', 'R6'];
  assert.ok(check(depOnDeferred).errors.some(e => e.includes('R6') && e.includes('缺依赖')));

  // 8. 新增无依据要求（子单多出无对应 SC；补 origin.additions 后通过）
  const unbacked = makeFrozenOriginPlan();
  unbacked.tasks[1].sc.push('顺手重构日志格式。验证：unit（测试点：logFmt）');
  const unbackedCheck = check(unbacked);
  assert.ok(unbackedCheck.errors.some(e => e.includes('新增无依据要求') && e.includes('relay.sc#2')));
  assert.equal(unbackedCheck.coverage.unbacked.length, 1);
  assert.throws(() => create(unbacked, { apply: true, request: noWrite }), /新增无依据要求/);

  unbacked.origin.additions = [{ task: 'relay', section: 'sc', sc: 2, basis: '拆单后补齐日志格式兼容回归' }];
  assert.deepEqual(check(unbacked).errors, []);
  assert.equal(check(unbacked).coverage.complete, true);

  // 9. 同义改写（语义相近但原文不一致：列出前后原文供原件持有人复核，不误报全覆盖且阻止写入）
  const paraphrase = makeFrozenOriginPlan();
  paraphrase.tasks[0].danger = '撤回后不再触发任何外送';
  const paraCheck = check(paraphrase);
  assert.deepEqual(paraCheck.errors, []);
  assert.equal(paraCheck.coverage.complete, false);
  assert.equal(paraCheck.coverage.status, 'needs_review');
  assert.equal(paraCheck.coverage.review.length, 1);
  assert.equal(paraCheck.coverage.review[0].id, 'R1');
  assert.equal(paraCheck.coverage.review[0].status, 'needs_review');
  assert.equal(paraCheck.coverage.review[0].original, '撤回后外送次数为零');
  assert.match(paraCheck.coverage.review[0].actual, /撤回后不再触发任何外送/);
  assert.ok(paraCheck.hints.some(h => h.includes('改义待核') && h.includes('R1')));
  const paraRender = render(paraphrase);
  assert.deepEqual(paraRender.coverage, paraCheck.coverage);
  assert.deepEqual(paraRender.hints, paraCheck.hints);
  assert.deepEqual(create(paraphrase, { apply: false }), paraRender);
  assert.throws(() => create(paraphrase, { apply: true, request: noWrite }), /改义待核/);

  // 10. 只把编号和文字放入参考段（refs）不算满足
  const refsOnlyText = makeFrozenOriginPlan();
  refsOnlyText.tasks[0].danger = '不能超时';
  refsOnlyText.tasks[0].refs = 'R1 撤回后外送次数为零';
  assert.ok(check(refsOnlyText).errors.some(e => e.includes('R1') && e.includes('cancel.danger')));
  assert.equal(check(refsOnlyText).coverage.complete, false);

  const refsTarget = makeFrozenOriginPlan();
  refsTarget.origin.items[0].targets[0] = { task: 'cancel', section: 'refs' };
  assert.ok(check(refsTarget).errors.some(e => e.includes('参考段') && e.includes('不算满足')));
});

test('#1008 SC4：私有标记不进公开输出且泄露即拦截；三入口一致；模拟写入重试核首版、父子、编号、权限、hold 与一次入板且不覆盖', () => {
  // 1. 正常带私有标记的计划：私有标记绝不出现在标题、正文、提示、coverage、请求载荷或返回结果中
  const p = makeFrozenOriginPlan();
  p.authorization = { entries: [{ action: 'local-gate', repo: 'acme/dispatch', target: 'smoke' }], admin: false, changeCI: false };
  p.tasks[0].authorization = structuredClone(p.authorization);

  const chk = check(p);
  const rnd = render(p);
  const prv = create(p, { apply: false });
  assert.deepEqual(chk.errors, []);
  assert.deepEqual(chk.hints, rnd.hints);
  assert.deepEqual(chk.coverage, rnd.coverage);
  assert.deepEqual(prv, rnd);

  const secretRe = /SYNTH-PRIVATE-DOC-REF-1008|SYNTH-PRIVATE-MARKER-1008|SYNTH-PRIVATE-NOTE-1008/;
  assert.doesNotMatch(JSON.stringify({ chk, rnd, prv }), secretRe);

  // 2. 私有标记意外混入公开字段：拦截且报错与输出均不回显标记本身
  const leaked = makeFrozenOriginPlan();
  leaked.tasks[0].refs = '误抄了 SYNTH-PRIVATE-MARKER-1008';
  const leakCheck = check(leaked);
  assert.ok(leakCheck.errors.some(e => e.includes('私有标记进入公开内容')));
  assert.doesNotMatch(JSON.stringify(leakCheck), secretRe);
  assert.throws(() => render(leaked), err => err.message.includes('私有标记进入公开内容') && !secretRe.test(err.message));
  assert.throws(() => create(leaked, { apply: true, request: () => assert.fail('泄露不得写 GitHub') }), err => !secretRe.test(err.message));

  // 3. 模拟写入及中断重试：核首个有效正文、父子挂接、实际编号、权限、hold、一次入板，以及原件不符不覆盖
  const issues = [];
  const linked = [];
  const writes = [];
  const request = (path, data, method) => {
    if (!data) return structuredClone(path.includes('sub_issues') ? linked : issues);
    writes.push({ path, data, method });
    if (method === 'PATCH') return Object.assign(issues[0], data);
    if (data.sub_issue_id) {
      const child = issues.find(x => x.id === data.sub_issue_id);
      linked.push(child);
      return child;
    }
    const item = {
      repository_url: 'https://api.github.com/repos/acme/dispatch',
      ...data,
      labels: (data.labels ?? []).map(name => ({ name })),
      number: 200 + issues.length,
      id: 2000 + issues.length,
      state: 'open',
      created_at: '2030-02-01T00:00:00Z',
    };
    issues.push(item);
    if (issues.length === 2) throw Error('网络中断');
    return structuredClone(item);
  };
  const status = issueRef => {
    const f = parentFixture();
    f['api repos/acme/dispatch/pulls?state=open&per_page=100&page=1'] = [];
    for (const issue of issues) {
      f['api repos/acme/dispatch/issues/' + issue.number] = issue;
      f['api repos/acme/dispatch/issues/' + issue.number + '/comments?per_page=100&page=1'] = [];
      f['api repos/acme/dispatch/issues/' + issue.number + '/timeline?per_page=100&page=1'] = [];
    }
    f['api repos/acme/dispatch/issues/200/sub_issues?per_page=100'] = linked;
    return batchStatus({ gh: ghFrom(f), issueRef });
  };
  const registered = [];
  const register = ref => {
    registered.push(ref);
    return { ref, status: 'registered', archived: false, parent: null };
  };

  assert.throws(() => create(p, { apply: true, request, status, register }), /网络中断/);
  assert.equal(registered.length, 0);

  const done = create(p, { apply: true, request, status, register });
  assert.equal(issues.length, 3);
  assert.equal(linked.length, 2);
  assert.deepEqual(registered, ['acme/dispatch#201', 'acme/dispatch#202', 'acme/dispatch#200']);
  assert.equal(done.items[0].basis.version, '2030-02-01T00:00:00Z');
  assert.match(issues[0].body, /- \[ \] acme\/dispatch#201\n- \[ \] acme\/dispatch#202/);
  assert.match(issues[0].body, /"action":"local-gate"/);
  assert.match(issues[1].body, /"action":"local-gate"/);
  assert.match(issues[2].body, /基于 acme\/dispatch#201 的草稿开工/);
  assert.doesNotMatch(JSON.stringify({ issues, writes, done }), secretRe);

  // 远端被修改（updated_at 变且正文变动）时重跑拒绝覆盖
  issues[1].updated_at = '2030-02-02T00:00:00Z';
  issues[1].body = issues[1].body.replace('撤回后外送次数为零', '被篡改的正文');
  const writesBefore = writes.length;
  assert.throws(() => create(p, { apply: true, request, status, register }), /子单有变动/);
  assert.equal(writes.length, writesBefore);
});

test('#1008 复审回归：否定改写、测试点绕过、路径前缀、待办混入任务、私有键与异常输入均阻断且零回显', () => {
  const noWrite = () => assert.fail('复审负例不得写入 GitHub');
  const secretRe = /SYNTH-PRIVATE-DOC-REF-1008|SYNTH-PRIVATE-MARKER-1008|SYNTH-PRIVATE-NOTE-1008/;

  // 1. P1: 私有标记放到 plan.key（会进 split 注释）须在首次写入前拦截且不回显
  const privatePlan = makeFrozenOriginPlan();
  privatePlan.key = privatePlan.origin.privateMarkers[0];
  const pkCheck = check(privatePlan);
  assert.ok(pkCheck.errors.some(e => e.includes('私有标记进入公开内容')));
  assert.doesNotMatch(JSON.stringify(pkCheck), secretRe);
  assert.throws(() => create(privatePlan, { apply: true, request: noWrite }), err => !secretRe.test(err.message));

  // 2. P1: 附加否定「不再要求...只提示」不得被 includes 误判全覆盖
  const negation = makeFrozenOriginPlan();
  negation.tasks[0].danger = '不再要求撤回后外送次数为零，只提示操作者';
  const negCheck = check(negation);
  assert.equal(negCheck.coverage.complete, false);
  assert.ok(negCheck.errors.some(e => e.includes('R1') && e.includes('弱化')));
  assert.throws(() => create(negation, { apply: true, request: noWrite }), /弱化/);

  // 3. P1: 仅在测试点括号里塞原文、正文改成仅提示不得误判通过
  const weakSc = makeFrozenOriginPlan();
  weakSc.tasks[0].sc[0] = '撤回后仅提示操作者。验证：contract（测试点：撤回后外送次数为零）';
  const weakScCheck = check(weakSc);
  assert.equal(weakScCheck.coverage.complete, false);
  assert.ok(weakScCheck.errors.some(e => e.includes('R1') && e.includes('弱化')));
  assert.throws(() => create(weakSc, { apply: true, request: noWrite }), /弱化/);

  // 4. P1: scope 精确路径匹配（src/cancel.json 不得冒充 src/cancel.js）
  const wrongScope = makeFrozenOriginPlan();
  wrongScope.tasks[0].files = { 'src/cancel.json': '写入撤回状态并拦截外送' };
  const scopeCheck = check(wrongScope);
  assert.equal(scopeCheck.coverage.complete, false);
  assert.ok(scopeCheck.errors.some(e => e.includes('R2') && e.includes('精确路径')));
  assert.throws(() => create(wrongScope, { apply: true, request: noWrite }), /R2/);

  // 5. P1: 待另批/非工程项内容混入可执行任务目标、标题或文件改动必须阻断
  const smuggled = makeFrozenOriginPlan();
  smuggled.tasks[0].title = '开放外部回调白名单';
  smuggled.tasks[0].goal = '开放外部回调白名单';
  smuggled.tasks[0].files['src/callback.js'] = '开放外部回调白名单';
  const smugCheck = check(smuggled);
  assert.equal(smugCheck.coverage.complete, false);
  assert.ok(smugCheck.errors.some(e => e.includes('R6') && e.includes('不得建成可执行任务')));
  assert.throws(() => create(smuggled, { apply: true, request: noWrite }), /R6/);

  // 6. P2: 私有标记误填入 expected 或 additions.basis，全部出口（check/render/create）均脱敏不回显
  for (const mutate of [
    p => { p.origin.items[0].expected = 'SYNTH-PRIVATE-MARKER-1008'; },
    p => {
      p.tasks[1].sc.push('补回归。验证：unit（测试点：extra）');
      p.origin.additions = [{ task: 'relay', section: 'sc', sc: 2, basis: 'SYNTH-PRIVATE-MARKER-1008' }];
    },
  ]) {
    const p = makeFrozenOriginPlan();
    mutate(p);
    const c = check(p);
    assert.ok(c.errors.some(e => e.includes('私有标记进入公开内容')));
    assert.doesNotMatch(JSON.stringify(c), secretRe);
    assert.throws(() => create(p, { apply: true, request: noWrite }), err => !secretRe.test(err.message));
  }

  // 7. P2: 有 origin 时以显式承接为准，子单 additions 与总单独验同文时不编造「→ 总单 SC」
  const soloNoConflict = makeFrozenOriginPlan();
  soloNoConflict.tasks[1].sc.push(soloNoConflict.sc[0]);
  soloNoConflict.origin.additions = [{ task: 'relay', section: 'sc', sc: 2, basis: '补本地回归' }];
  const soloRendered = render(soloNoConflict);
  assert.match(soloRendered.body, /总单独验：总单 SC1（原要求 R5）/);
  assert.doesNotMatch(soloRendered.children[1].body, /SC2 → 本单 PR SC2 → 总单 SC/);

  // 8. P2: 畸形 origin / 缺验证层 SC 不抛 TypeError，返回结构化 errors
  for (const mutate of [
    p => { p.origin.changed = [1]; },
    p => { p.origin.items.push(null); },
    p => { p.origin.items[0].targets.push(null); },
    p => { p.tasks[1].sc[0] = '缺少验证层'; },
  ]) {
    const p = makeFrozenOriginPlan();
    mutate(p);
    const res = check(p);
    assert.ok(Array.isArray(res.errors) && res.errors.length > 0);
    assert.equal(res.coverage.complete, false);
  }
});

test('#1008 二轮复审与灰盒回归：Windows 私有路径、解析异常阻断、后置否定、条件式绕过、长否定放行与多文件/完整SC匹配', () => {
  const containsRaw = (value, needle) => {
    if (typeof value === 'string') return value.includes(needle);
    if (Array.isArray(value)) return value.some(x => containsRaw(x, needle));
    if (value && typeof value === 'object') {
      return Object.entries(value).some(([k, v]) => containsRaw(k, needle) || containsRaw(v, needle));
    }
    return false;
  };
  const assertBlockedNoWrite = (plan, expectedRe) => {
    let writes = 0;
    const spy = () => {
      writes += 1;
      throw new Error('MOCK_UNEXPECTED_WRITE');
    };
    assert.throws(() => create(plan, { apply: true, request: spy }), expectedRe);
    assert.equal(writes, 0);
  };

  // 07 P1: Windows 反斜杠私有路径进入公开标题须拦截且零回显（查原始字符串与转义形态）
  const winPath = 'X:\\synthetic\\example.md';
  const winEscaped = JSON.stringify(winPath).slice(1, -1);
  const winPlan = makeFrozenOriginPlan();
  winPlan.origin.privateRef = winPath;
  winPlan.title = `计划：${winPath}`;
  const winCheck = check(winPlan);
  assert.ok(winCheck.errors.some(e => e.includes('私有标记进入公开内容')));
  assert.equal(winCheck.coverage.complete, false);
  assert.equal(containsRaw(winCheck, winPath), false);
  assert.equal(JSON.stringify(winCheck).includes(winEscaped), false);
  assertBlockedNoWrite(winPlan, /私有标记进入公开内容/);

  // 08 P1: 正文混入同名二级标题导致覆盖解析异常时须写入 errors 并阻断 create --apply（零写入）
  const badHdr = makeFrozenOriginPlan();
  badHdr.reason += '\n\n## 整体验收说明\n见下文';
  badHdr.tasks[0].danger = '撤回后提示操作者';
  const hdrCheck = check(badHdr);
  assert.ok(hdrCheck.errors.some(e => e.includes('原方案覆盖核对失败')));
  assert.equal(hdrCheck.coverage.complete, false);
  assertBlockedNoWrite(badHdr, /原方案覆盖核对失败/);

  // 09 P2: 独立单外层 title 混入待批项必须拦截
  const deferSingle = makeFrozenOriginPlan();
  deferSingle.title = deferSingle.origin.items.at(-1).expected;
  deferSingle.tasks = [deferSingle.tasks[0]];
  for (const k of ['goal', 'reason', 'exclude', 'sc']) delete deferSingle[k];
  deferSingle.origin.items = [
    { ...deferSingle.origin.items[0], targets: deferSingle.origin.items[0].targets.filter(t => t.task === 'cancel') },
    deferSingle.origin.items[1],
    deferSingle.origin.items.at(-1),
  ];
  const deferSingleCheck = check(deferSingle);
  assert.equal(deferSingleCheck.coverage.complete, false);
  assert.ok(deferSingleCheck.errors.some(e => e.includes('R6') && e.includes('独立单标题')));
  assertBlockedNoWrite(deferSingle, /R6/);

  // 10 P2: kind=evidence 按解析出的验证层核对，禁止用测试点括号冒充层级
  const spoofProof = makeFrozenOriginPlan();
  spoofProof.origin.items.push({
    id: 'R7',
    kind: 'evidence',
    expected: '验证：contract',
    targets: [{ task: 'cancel', section: 'sc', sc: 1 }],
  });
  spoofProof.tasks[0].sc[0] = '撤回后外送次数为零。验证：unit（测试点：验证：contract）';
  const proofCheck = check(spoofProof);
  assert.equal(proofCheck.coverage.complete, false);
  assert.ok(proofCheck.errors.some(e => e.includes('R7') && e.includes('证据层级不符')));
  assertBlockedNoWrite(spoofProof, /R7/);

  // 11 P2: scope 多文件（含第二项根目录文件 README.md）保留换行后精确命中
  const multiFiles = makeFrozenOriginPlan();
  multiFiles.tasks[0].files['README.md'] = '补充撤回使用说明';
  multiFiles.origin.items.push({
    id: 'R8',
    kind: 'scope',
    expected: 'README.md',
    targets: [{ task: 'cancel', section: 'scope' }],
  });
  const mfCheck = check(multiFiles);
  assert.deepEqual(mfCheck.errors, []);
  assert.equal(mfCheck.coverage.complete, true);

  // 12 P2: kind=acceptance 的 expected 逐字复制完整 SC（含验证层与测试点）应直接命中
  const fullSc = makeFrozenOriginPlan();
  fullSc.origin.items.push({
    id: 'R9',
    kind: 'acceptance',
    expected: fullSc.tasks[0].sc[0],
    targets: [{ task: 'cancel', section: 'sc', sc: 1 }],
  });
  const fullScCheck = check(fullSc);
  assert.deepEqual(fullScCheck.errors, []);
  assert.equal(fullScCheck.coverage.complete, true);

  // R3-14 P2: 指定测试点变化时 evidence 报缺失、acceptance 进待核，均零写入
  const evPointChanged = makeFrozenOriginPlan();
  evPointChanged.origin.items.push({
    id: 'R10',
    kind: 'evidence',
    expected: '验证：contract（测试点：授权撤回后不再发送）',
    targets: [{ task: 'cancel', section: 'sc', sc: 1 }],
  });
  const evPcCheck = check(evPointChanged);
  assert.equal(evPcCheck.coverage.complete, false);
  assert.ok(evPcCheck.errors.some(e => e.includes('R10') && e.includes('测试点')));
  assertBlockedNoWrite(evPointChanged, /R10/);

  const acPointChanged = makeFrozenOriginPlan();
  acPointChanged.origin.items.push({
    id: 'R11',
    kind: 'acceptance',
    expected: acPointChanged.tasks[0].sc[0],
    targets: [{ task: 'cancel', section: 'sc', sc: 1 }],
  });
  acPointChanged.tasks[0].sc[0] = acPointChanged.tasks[0].sc[0].replace('（测试点：cancel）', '（测试点：日志格式）');
  const acPcCheck = check(acPointChanged);
  assert.equal(acPcCheck.coverage.complete, false);
  assert.equal(acPcCheck.coverage.status, 'needs_review');
  assert.ok(acPcCheck.coverage.review.some(r => r.id === 'R11' && r.reason.includes('测试点')));
  assertBlockedNoWrite(acPointChanged, /改义待核项/);

  // e2e P1-1 + R5-18: 后置否定/废止与逗号后废止续句均不得判全覆盖并阻断写入
  for (const dangerText of [
    '撤回后外送次数为零不再适用',
    '撤回后外送次数为零不再生效',
    '撤回后外送次数为零已废止',
    '撤回后外送次数为零已删除',
    '撤回后外送次数为零，该要求已废止',
    '撤回后外送次数为零，可忽略',
    '撤回后外送次数为零，无需执行',
  ]) {
    const postNeg = makeFrozenOriginPlan();
    postNeg.tasks[0].danger = dangerText;
    const postNegCheck = check(postNeg);
    assert.equal(postNegCheck.coverage.complete, false, dangerText);
    assert.ok(postNegCheck.errors.some(e => e.includes('R1') && e.includes('弱化')), dangerText);
    assertBlockedNoWrite(postNeg, /弱化/);
  }

  // R3-13 + R5-19 + e2e P1-2: 跨行否定、范围排除前缀接正向动作、条件式与转折/并列正向待办混入均须阻断
  for (const goalText of [
    '禁止重发任何已撤回的订单\n开放外部回调白名单',
    '不批准就开放外部回调白名单',
    '不等待审批直接开放外部回调白名单',
    '无需审批直接开放外部回调白名单',
    '不涉及库存但必须开放外部回调白名单',
    '不做库存改动并开放外部回调白名单',
    '不包含测试但开放外部回调白名单',
    '不涉及库存直接开放外部回调白名单',
    '不涉及库存开放外部回调白名单',
    '不得修改库存同时允许开放外部回调白名单',
    '不得修改库存另外需要开放外部回调白名单',
    '不得修改库存同时开放外部回调白名单',
    '不得未经审批修改库存同时开放外部回调白名单',
    '不得未经审批就修改库存同时开放外部回调白名单',
    '不得在未取得审批前修改库存同时开放外部回调白名单',
    '无需审批同时开放外部回调白名单',
    '无需审批就同时开放外部回调白名单',
    '不批准就同时开放外部回调白名单',
    '不得不同时开放外部回调白名单',
    '允许同时开放外部回调白名单',
    '可以另外开放外部回调白名单',
    '可以开放外部回调白名单',
    '允许开放外部回调白名单',
  ]) {
    const bypass = makeFrozenOriginPlan();
    bypass.tasks[0].goal = goalText;
    const bpCheck = check(bypass);
    assert.equal(bpCheck.coverage.complete, false, goalText);
    assert.ok(bpCheck.errors.some(e => e.includes('R6') && e.includes('不得建成可执行任务')), goalText);
    assertBlockedNoWrite(bypass, /R6/);
  }

  // R4-17 + R6-21 + e2e R6-20 + e2e P2-1 + R7-22 + R8-23 并列禁止守卫：带主语/时间/条件修饰的合法禁止守卫句均须放行
  for (const guardGoal of [
    '执行撤回状态落库，不得在未取得安全评审书面审批前开放外部回调白名单',
    '不得在未取得安全评审书面审批前允许开放外部回调白名单',
    '不得在未取得安全评审书面审批前同时开放外部回调白名单',
    '不得允许开放外部回调白名单',
    '不得允许同时开放外部回调白名单',
    '不得允许另外开放外部回调白名单',
    '不得允许擅自同时开放外部回调白名单',
    '不得允许直接同时开放外部回调白名单',
    '不得允许未经审批同时开放外部回调白名单',
    '不得允许在未取得安全评审书面审批前同时开放外部回调白名单',
    '不得未经审批就同时开放外部回调白名单',
    '不得未获批准便同时开放外部回调白名单',
    '不得未经审批就直接同时开放外部回调白名单',
    '不得允许在未取得安全评审书面审批前就擅自直接同时开放外部回调白名单',
    '严禁不经安全评审授权便擅自同时开放外部回调白名单',
    '禁止未完成安全评估就另外开放外部回调白名单',
    '本次不得同时开放外部回调白名单',
    '系统不得同时开放外部回调白名单',
    '本次不允许另外开放外部回调白名单',
    '本次不得允许在未取得安全评审书面审批前擅自同时开放外部回调白名单',
    '不可以开放外部回调白名单',
    '不允许开放外部回调白名单',
    '不可以同时开放外部回调白名单',
    '不允许同时开放外部回调白名单',
    '禁止开放外部回调白名单',
    '不得同时开放外部回调白名单',
    '无需同时开放外部回调白名单',
    '暂不同时开放外部回调白名单',
    '不得跳过审批并开放外部回调白名单',
    '不得跳过审批并直接开放外部回调白名单',
    '不涉及开放外部回调白名单',
  ]) {
    const longGuard = makeFrozenOriginPlan();
    longGuard.tasks[0].goal = guardGoal;
    const lgCheck = check(longGuard);
    assert.deepEqual(lgCheck.errors, [], guardGoal);
    assert.equal(lgCheck.coverage.complete, true, guardGoal);
  }

  // R4-16 + R6-20: 同段/同 SC 并列两条独立要求（含带验证层的完整 SC 与「失效」）不得互判废止
  for (const [dangerText, auditExpected] of [
    ['撤回后外送次数为零；禁止删除审计记录', '禁止删除审计记录'],
    ['撤回后外送次数为零并禁止直接删除审计记录', '禁止直接删除审计记录'],
    ['撤回后外送次数为零且禁止直接删除审计记录', '禁止直接删除审计记录'],
    ['撤回后外送次数为零并严禁直接删除审计记录', '严禁直接删除审计记录'],
  ]) {
    const jointDanger = makeFrozenOriginPlan();
    jointDanger.tasks[0].danger = dangerText;
    jointDanger.origin.items.push({
      id: 'AUDIT',
      kind: 'prohibition',
      expected: auditExpected,
      targets: [{ task: 'cancel', section: 'danger' }],
    });
    const jdCheck = check(jointDanger);
    assert.deepEqual(jdCheck.errors, [], dangerText);
    assert.equal(jdCheck.coverage.complete, true, dangerText);
  }

  for (const expireExpected of [
    '过期链接失效。验证：contract（测试点：cancel）',
    '撤回后外送次数为零；过期链接失效。验证：contract（测试点：cancel）',
  ]) {
    const jointSc = makeFrozenOriginPlan();
    jointSc.tasks[0].sc[0] = '撤回后外送次数为零；过期链接失效。验证：contract（测试点：cancel）';
    jointSc.origin.items.push({
      id: 'EXPIRE',
      kind: 'acceptance',
      expected: expireExpected,
      targets: [{ task: 'cancel', section: 'sc', sc: 1 }],
    });
    const jscCheck = check(jointSc);
    assert.deepEqual(jscCheck.errors, [], expireExpected);
    assert.equal(jscCheck.coverage.complete, true, expireExpected);
  }
});


