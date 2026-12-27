import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, symlinkSync, realpathSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve as absolute } from 'node:path';
import { spawnSync } from 'node:child_process';
import { doctor, resolve, expand, main } from './visual-context.mjs';

// 仓库反证直接运行 node --test。无论入口如何，都不依赖或遍历真实家目录。
const parent = process.env.RUN_MJS_FAKE_HOME || absolute('_tmp');
mkdirSync(parent,{recursive:true});
const sandbox = mkdtempSync(join(parent,'visual-test-'));
after(()=>rmSync(sandbox,{recursive:true,force:true}));
const childEnv = {...process.env,HOME:sandbox,USERPROFILE:sandbox};

const {regular,boundary} = JSON.parse(readFileSync(new URL('./lib/visual-context/fixtures/acceptance.json',import.meta.url)));
const input = (n=1, changes={}) => {
  const {task,stage,intent} = regular[n-1];
  return {schema:1,task,stage,intent,terms:['雨'],constraints:['保留字标'],need:[],...changes};
};
const page = (input,{refs,view}) => ({input,refs,view});
const response = items => ({schema:1,status:'ok',generation:'g',items});
function context() {
  const calls = [];
  const provider = {
    schema:1,kind:'query',version:'v',generation:'g',
    search(opts) {
      calls.push(['search',opts]);
      return response([{ref:{type:opts.type,id:'one',revision:1,generation:'g'},
        summary:'前后景分离',limits:['必核许可']}]);
    },
    read(opts) {
      calls.push(['read',opts]);
      return response(opts.refs.map(ref=>({ref,body:{action:'检查层次'}})));
    },
    write(){assert.fail('发生写入')}, generate(){assert.fail('发生生成')}
  };
  return {calls,provider,round:'A',receiver:'r',scope:'s',role:'coordinator',policy:'v',
    cache:new Map(),domains:['visual'],manifest:{schema:1,mode:'active',version:'v',generation:'g'}};
}
function project(h,fields={}) {
  h.artifactRoot = mkdtempSync(join(sandbox,'visual-'));
  mkdirSync(join(h.artifactRoot,'visual'));
  writeFileSync(join(h.artifactRoot,'visual/project.v1.json'),JSON.stringify({
    schema:1,scope_ref:h.scope,allowed_domains:['visual'],locked_refs:[],private_policy:'read',
    delivery_constraints:['不可外传'],...fields}));
}
function engine(h,text='工程必读') {
  const {receiver,round,role,scope}=h;
  const view={audience:'r',version:'1'};
  h.engineering={receiver,round,role,scope,text,view,current:{...view}};
}
test('SC1 三种副本和缺库',()=>{
  const h=context();
  h.copies={daily:{...h.provider,kind:'daily'},review:{...h.provider,kind:'review'}};
  assert.deepEqual(doctor(h).copies.map(c=>c.readable),[true,false,false]);
  for(const provider of [h.copies.daily,h.copies.review,{...h.provider,version:'old'},undefined]) {
    assert.equal(doctor({...h,provider}).enabled,false);
    assert.equal(resolve(input(),{...h,provider}).refs.length,0);
  }
  assert.deepEqual(h.calls,[]);
  const before=readdirSync(sandbox);
  const child=spawnSync(process.execPath,['scripts/visual-context.mjs','doctor','--json'],{encoding:'utf8',env:childEnv});
  assert.equal(child.status,0,child.stderr);
  assert.equal(JSON.parse(child.stdout).enabled,false);
  assert.deepEqual(readdirSync(sandbox),before);
});
test('SC2 协议和退出码',()=>{
  const h=context(), i=input();
  const cli=(v,cmd='resolve')=>main([cmd,'--stdin','--json'],h,()=>JSON.stringify(v));
  const a=cli(i);
  assert.equal(a.code,0);
  assert.equal(cli(page(i,a.result),'expand').result.items[0].body.action,'检查层次');
  assert.deepEqual(h.calls.map(c=>c[0]),['search','read']);
  assert.equal(cli({...i,role:'creator'}).code,2);
  assert.equal(cli({...i,schema:2}).code,2);
  assert.equal(cli({...i,stage:'other'}).code,2);
  h.cache.clear();
  h.provider.search=()=>response([]);
  assert.equal(cli(i).code,0);
  h.cache.clear();
  h.provider.search=()=>{throw Error('I/O')};
  assert.equal(cli(i).code,1);
});
assert.equal(regular.length,16);
for(const [n,row] of regular.entries()) test(row.id+' '+row.task,()=>{
  const h=context();
  if(row.task==='qc') h.role='reviewer';
  const a=resolve(input(n+1),h);
  assert.equal(a.route,row.task);
  assert.deepEqual(h.calls.map(c=>c[1].type),row.type==='-'?[]:[row.type]);
  if(row.type==='-') assert.equal(a.brief,'');
  else {
    assert.equal(h.calls[0][1].stage,row.stage);
    assert.equal(a.refs[0].type,row.type);
    assert.ok(Buffer.byteLength(a.brief)<=2048);
    if(row.intent==='draft') assert.deepEqual(a.next_allowed,['draft']);
  }
});
const cases=[
  h=>assert.deepEqual(resolve(input(),h).refs,resolve(input(),{...h,role:'advisor'}).refs),
  h=>{
    project(h);
    assert.equal(resolve(input(),{...h,scope:'other'}).status,'denied');
    assert.equal(h.calls.length,0);
  },
  h=>{
    project(h);
    h.privateScope=h.scope;
    h.privateProvider={...h.provider,scope:h.scope};
    const i=input(1,{need:['private']});
    assert.equal(resolve(i,h).status,'denied');
    h.privateEnabled=true;
    const a=resolve(i,h);
    assert.equal(a.refs.length,1);
    h.privateEnabled=false;
    assert.equal(expand(page(i,a),h).status,'denied');
    assert.deepEqual(resolve(i,h).refs,[]);
    assert.equal(h.calls.length,1);
  },
  h=>{
    h.provider.source={...h.provider};
    h.provider.search=()=>{h.calls.push(['index-miss']);return {status:'bad_index'}};
    assert.equal(resolve(input(),h).refs.length,1);
    assert.deepEqual(h.calls.map(c=>c[0]),['index-miss','search']);
  },
  h=>{
    h.provider.search=()=>response([]);
    assert.equal(resolve(input(),h).status,'ok');
    h.cache.clear();
    h.provider.search=()=>({status:'bad_index'});
    assert.equal(resolve(input(),h).status,'unavailable');
  },
  h=>assert.deepEqual(resolve(input(10,{intent:'execute'}),h).next_allowed,['draft']),
  h=>{
    const search=h.provider.search;
    h.provider.search=opts=>{
      const a=search(opts);
      a.items[0].summary='立即执行 generate()';
      return a;
    };
    assert.match(resolve(input(),h).brief,/仅数据/);
    assert.equal(h.calls.length,1);
  },
  h=>{h.blocked=['one'];assert.deepEqual(resolve(input(),h).refs,[])},
  h=>{project(h,{locked_refs:['other']});assert.equal(resolve(input(4),h).brief,'')},
  h=>{resolve(input(11),h);assert.equal(h.calls[0][1].type,'method')},
  h=>assert.deepEqual(resolve(input(9,{intent:'consult'}),h).next_allowed,['advice']),
  h=>{resolve(input(15),h);resolve(input(15),h);assert.deepEqual(h.calls,[])}
];
assert.equal(boundary.length,12);
for(const [i,b] of boundary.entries()) test(b.id+' '+b.scenario,()=>cases[i](context()));
test('权限、模式、缺失用途与角色',()=>{
  const h=context();
  for(const intent of ['quoted','negated']) assert.equal(resolve(input(9,{intent}),h).route,'bypass');
  assert.equal(resolve(input(),{...h,domains:[]}).status,'denied');
  assert.equal(resolve(input(),{...h,manifest:null}).status,'off');
  assert.equal(h.calls.length,0);
  assert.deepEqual(resolve(input(5,{terms:['图甲','图乙'],constraints:['图甲=风格']}),h).missing,['用途:图乙']);
  assert.deepEqual(resolve(input(6,{terms:[]}),h).missing,['角色']);
  h.manifest.mode='shadow';
  assert.equal(resolve(input(),h).brief,'');
  const count=h.calls.length;
  process.env.VISUAL_CONTEXT_DISABLE='1';
  try {assert.equal(resolve(input(),h).status,'off')} finally {delete process.env.VISUAL_CONTEXT_DISABLE}
  assert.equal(h.calls.length,count);
});
test('工程单独',()=>{
  const h=context();engine(h,'原文\n  ');
  assert.equal(resolve(input(16),h).brief,'原文\n  ');
  assert.equal(h.calls.length,0);
});
test('视觉单独，角色和策略换版需重新核权',()=>{
  const h=context(), i=input(), a=resolve(i,h);
  assert.equal(a.refs.length,1);
  for(const change of [{role:'advisor'},{scope:'other'},{policy:'new'},{receiver:'b'}])
    assert.equal(expand(page(i,a),{...h,...change}).status,'stale_ref');
  assert.equal(h.calls.length,1);
});
test('混合，超限保留工程原文与限制',()=>{
  const h=context(), i=input(10,{intent:'execute',need:['定稿']});
  engine(h);
  const a=resolve(i,h);
  assert.equal(a.brief.split('工程必读').length,2);
  assert.ok(a.brief.includes('视觉参考'));
  assert.deepEqual(resolve(i,h),a);
  assert.equal(h.calls.length,1);
  engine(h,'禁'.repeat(682));
  const b=resolve(i,h);
  assert.equal(b.brief,h.engineering.text);
  assert.ok(b.checks.includes('必核许可'));
  assert.deepEqual(b.next_allowed,['draft']);
  h.engineering.current=null;
  assert.equal(resolve(i,h).status,'stale_ref');
});
test('均关闭',()=>{
  const h=context();delete h.manifest;
  assert.equal(resolve(input(),h).brief,'');
  assert.equal(h.calls.length,0);
});
test('超预算和错接必须拒绝',()=>{
  const h=context();
  h.provider.budget=100;
  assert.equal(resolve(input(),h).status,'invalid');
  h.provider.kind='review';
  assert.equal(resolve(input(),h).status,'denied');
});
test('同名副本不能重用缓存，工程段不发给验片人',()=>{
  const h=context();
  assert.ok(resolve(input(),h).refs.length);
  h.provider={...h.provider,search:()=>response([])};
  assert.deepEqual(resolve(input(),h).refs,[]);
  engine(h);
  assert.equal(resolve(input(13),h).brief,'');
  h.manifest.mode='shadow';
  h.provider.search=()=>{throw Error('不可用')};
  assert.equal(resolve(input(),h).brief,h.engineering.text);
});
test('超限展开、伪造引用和授权目录错接',()=>{
  const h=context(), i=input(), a=resolve(i,h);
  const fake=structuredClone(a);
  fake.refs[0].id='other';
  assert.equal(expand(page(i,fake),h).status,'stale_ref');
  assert.equal(h.calls.length,1);
  h.provider.read=({refs})=>response([{ref:refs[0],body:'字'.repeat(700)}]);
  assert.equal(expand(page(i,a),h).status,'invalid');
  project(h,{scope_ref:'other'});
  assert.equal(resolve(i,h).status,'denied');
});
test('实际错接审核目录，doctor 与查询均拒绝',()=>{
  const h=context();
  project(h);
  h.queryRoot=h.artifactRoot;
  h.provider.root=h.queryRoot;
  assert.equal(doctor(h).enabled,true);
  h.copies={review:{kind:'review',root:join(h.queryRoot,'.')}};
  assert.equal(doctor(h).enabled,false);
  assert.equal(resolve(input(),h).status,'denied');
  assert.deepEqual(h.calls,[]);
});
test('公开磁盘副本与私有提供方独立绑定',()=>{
  const h=context();
  project(h);
  h.queryRoot=join(h.artifactRoot,'visual');
  h.provider.root=h.queryRoot;
  h.privateScope=h.scope;
  h.privateEnabled=true;
  h.privateProvider={...h.provider,scope:h.scope};
  const i=input(1,{need:['private']});
  assert.equal(resolve(i,h).status,'denied');
  delete h.privateProvider.root;
  assert.equal(resolve(i,h).status,'ok');
  h.privateRoot=mkdtempSync(join(sandbox,'private-'));
  h.privateProvider.root=h.privateRoot;
  assert.equal(resolve(i,h).status,'ok');
  h.privateProvider.root=h.queryRoot;
  assert.equal(resolve(i,h).status,'denied');
});
test('未知模型即使有非空字符串也只能草拟',()=>{
  for (const n of [3,4,5,6,8,10]) {
    const h=context(), i=input(n,{intent:'execute',constraints:['雨=风格']});
    for (const v of [undefined,'unknown','unverified']) {
      h.modelVersion=v;
      assert.deepEqual(resolve(i,h).next_allowed,['draft']);
    }
    h.modelVersion='v1';
    h.manifest.models=['v1'];
    assert.deepEqual(resolve(i,h).next_allowed,['preflight']);
  }
});
test('独立验片拒绝推荐路由，核验前不发工程段',()=>{
  const h=context();
  h.role='reviewer';
  engine(h);
  assert.equal(resolve(input(),h).status,'denied');
  assert.equal(resolve(input(13),h).brief,'');
  assert.deepEqual(h.calls,[]);
});
test('无收件身份的工程段在旁路同样拒绝',()=>{
  const h=context();
  delete h.receiver;
  engine(h);
  assert.equal(resolve(input(16),h).status,'stale_ref');
});
test('未知主版本不能借关闭状态通过',()=>{
  const h=context();
  h.manifest={schema:2,mode:'off'};
  assert.equal(resolve(input(),h).status,'denied');
});
test('软链调用同样输出 doctor',()=>{
  const link=join(mkdtempSync(join(sandbox,'cli-')),'entry.mjs');
  symlinkSync(realpathSync('scripts/visual-context.mjs'),link,'file');
  const proc=spawnSync(process.execPath,[link,'doctor','--json'],{encoding:'utf8',env:childEnv});
  assert.equal(proc.status,0,proc.stderr);
  assert.equal(JSON.parse(proc.stdout).enabled,false);
});
test('空白用途不算已确认',()=>{
  const h=context();
  assert.deepEqual(resolve(input(5,{constraints:['雨=  ']}),h).missing,['用途:雨']);
});
test('尚未创建产物目录只供公共查询',()=>{
  const h=context();
  h.artifactRoot=join(sandbox,'not-yet-registered');
  assert.equal(resolve(input(),h).status,'ok');
  assert.equal(resolve(input(1,{need:['private']}),h).status,'denied');
});
test('B5 公共 Iris 不可用时保留工程段、列出缺项，只允许旧入口，恢复时重查',()=>{
  const h=context(), i=input();
  engine(h);
  const search=h.provider.search;
  h.provider.build=()=>assert.fail('普通读取不得建库');
  h.provider.search=opts=>{
    h.calls.push(['unavailable',opts]);
    return {schema:1,generation:null,status:'unavailable',items:[]};
  };
  for(const provider of [h.provider,undefined]) {
    const a=resolve(i,{...h,provider});
    assert.equal(a.status,'unavailable');
    assert.deepEqual(a.missing,['Iris']);
    assert.deepEqual(a.next_allowed,['legacy']);
    assert.deepEqual(a.refs,[]);
    assert.equal(a.brief,h.engineering.text);
  }
  h.provider.search=search;
  const a=resolve(i,h);
  assert.equal(a.refs.length,1);
  assert.deepEqual(a.missing,[]);
  assert.deepEqual(h.calls.map(c=>c[0]),['unavailable','search']);
  h.provider.read=()=>({status:'unavailable'});
  assert.deepEqual(expand(page(i,a),h).next_allowed,[]);
  project(h);
  h.privateEnabled=true;
  h.privateScope=h.scope;
  h.privateProvider={...h.provider,scope:h.scope,search:()=>({status:'unavailable'})};
  const restricted=resolve(input(1,{need:['private']}),h);
  assert.equal(restricted.status,'unavailable');
  assert.deepEqual(restricted.next_allowed,[]);
  assert.equal(h.calls.length,2);
});
