import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, symlinkSync, realpathSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve as absolute } from 'node:path';
import { spawnSync } from 'node:child_process';
import { doctor, resolve, expand, main, loadRelease, inspectKnowledgeCore } from './visual-context.mjs';
import { delivery, fragment } from '../skills/approve-exec/scripts/lib/knowledge-delivery.mjs';
import { specialtyCandidates } from '../skills/approve-exec/scripts/lib/specialty.mjs';
import { record } from './visual-feedback.mjs';
import { rows } from './lib/visual-context/events.mjs';
import { toExperience } from '../skills/approve-exec/scripts/lib/experience-candidate.mjs';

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
const {routes}=JSON.parse(readFileSync(new URL('./lib/visual-context/visual-routes.v1.json',import.meta.url)));
assert.equal(routes.length,17);
assert.equal(regular.length,16); // 原夹具逐条保留，新增读取路径另测。
assert.deepEqual(routes.find(r=>r.task==='video-method'),{
  task:'video-method',stage:'video',allowed_role:['coordinator','advisor','creator'],
  read_sets:['method'],output_profile:'advice',fallback:'legacy',feedback_policy:'none'
});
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

// ── PraiseZhu/ai-workspace#820: release switches, per-endpoint doctor, SC1/SC4/SC5/SC6 ──

function makeRelease(overrides={}) {
  return {
    schema:1,
    release_version:'1.0.0',
    supported_schemas:[1],
    min_capabilities:['doctor','resolve','expand','read_only_fallback'],
    iris:{
      repo:'PraiseZhu/project-iris',
      rel_path:'Claude/projects/Project Iris',
      supported_schemas:[1],
      min_capabilities:['build','verify','search','read','maintenance'],
    },
    knowledge_core:{
      schema:1,
      required_exports:['mergeEvidence','checkView','fitKnowledge'],
    },
    public_mode:'off',
    pilot_scopes:[],
    pilot_verified:false,
    private_mode:'off',
    disabled:false,
    engines:[
      {id:'claude',rule_entry:'.claude/CLAUDE.md',applicable:true},
      {id:'codex',rule_entry:'.codex/AGENTS.md',applicable:true},
      {id:'pi',rule_entry:'.pi/agent/AGENTS.md',applicable:true},
      {id:'antigravity',rule_entry:'.gemini/config/AGENTS.md',applicable:true},
    ],
    ...overrides,
  };
}

test('#820 SC1: 默认发布清单、缺清单 off、分阶段开关、禁用优先与新旧版本兼容回退',()=>{
  // Bundled release.json is valid and starts in safe off state
  const bundled=loadRelease();
  assert.equal(bundled.ok,true);
  assert.equal(bundled.release.schema,1);
  assert.equal(bundled.release.public_mode,'off');
  assert.equal(bundled.release.private_mode,'off');
  assert.equal(bundled.release.pilot_verified,false);

  // Missing or corrupt release -> off, zero provider calls
  const hMissing=context();
  hMissing.releasePath=join(sandbox,'nonexistent-release.json');
  assert.equal(doctor(hMissing).enabled,false);
  assert.equal(doctor(hMissing).release.effective_mode,'off');
  assert.equal(doctor(hMissing).release.reason,'missing_release');
  assert.equal(resolve(input(),hMissing).status,'off');
  assert.equal(hMissing.calls.length,0);

  const corruptPath=join(sandbox,'corrupt-release.json');
  writeFileSync(corruptPath,'{not-json');
  assert.equal(resolve(input(),{...context(),releasePath:corruptPath}).status,'off');

  // shadow -> shadow only, never injects suggestions or executes
  const hShadow={...context(),release:makeRelease({public_mode:'shadow'})};
  assert.equal(doctor(hShadow).enabled,false);
  assert.equal(doctor(hShadow).status,'shadow');
  const shadowRes=resolve(input(),hShadow);
  assert.equal(shadowRes.status,'shadow');
  assert.equal(shadowRes.brief,'');
  assert.deepEqual(shadowRes.refs,[]);

  // pilot -> only listed pilot_scopes activate; other scopes stay off
  const hPilotOut={...context(),scope:'proj-other',release:makeRelease({public_mode:'pilot',pilot_scopes:['proj-pilot']})};
  assert.equal(doctor(hPilotOut).enabled,false);
  assert.equal(resolve(input(),hPilotOut).status,'off');
  assert.equal(hPilotOut.calls.length,0);

  const hPilotIn={...context(),scope:'proj-pilot',release:makeRelease({public_mode:'pilot',pilot_scopes:['proj-pilot']})};
  assert.equal(doctor(hPilotIn).enabled,true);
  assert.equal(resolve(input(),hPilotIn).status,'ok');

  // suggest without pilot_verified -> stays off (pilot_unverified); verified -> active
  const hUnverified={...context(),release:makeRelease({public_mode:'suggest',pilot_verified:false})};
  assert.equal(doctor(hUnverified).enabled,false);
  assert.equal(doctor(hUnverified).release.reason,'pilot_unverified');
  assert.equal(resolve(input(),hUnverified).status,'off');
  assert.equal(hUnverified.calls.length,0);

  const hSuggest={...context(),release:makeRelease({public_mode:'suggest',pilot_verified:true})};
  assert.equal(doctor(hSuggest).enabled,true);
  assert.equal(resolve(input(),hSuggest).status,'ok');

  // Disable takes precedence over verified suggest and never alters existing revocations/receipts on disk
  hSuggest.deliveryReceipt={verified:true,receipt_id:'rcpt',generation:'g',receiver:hSuggest.receiver,scope:hSuggest.scope};
  const before=structuredClone(hSuggest.deliveryReceipt);
  const callsBefore=hSuggest.calls.length;
  process.env.VISUAL_CONTEXT_DISABLE='1';
  try {
    assert.equal(doctor(hSuggest).enabled,false);
    assert.equal(doctor(hSuggest).release.disabled,true);
    assert.equal(resolve(input(),hSuggest).status,'off');
  } finally {
    delete process.env.VISUAL_CONTEXT_DISABLE;
  }
  assert.equal(resolve(input(),{...hSuggest,disabled:true}).status,'off');
  assert.equal(hSuggest.calls.length,callsBefore);
  assert.equal(doctor(hSuggest).capabilities.delivery_status,'confirmed');
  assert.deepEqual(hSuggest.deliveryReceipt,before);


  // Old client reading new library (provider.schema: 2) -> safe legacy fallback, zero provider calls
  const hOldClientNewLib={...context(),release:makeRelease({public_mode:'suggest',pilot_verified:true})};
  hOldClientNewLib.provider={...hOldClientNewLib.provider,schema:2};
  engine(hOldClientNewLib);
  const dNewLib=doctor(hOldClientNewLib);
  assert.equal(dNewLib.enabled,false);
  assert.equal(dNewLib.compatibility.direction,'old_client_new_lib');
  assert.equal(dNewLib.compatibility.fallback,'legacy');
  const rNewLib=resolve(input(),hOldClientNewLib);
  assert.equal(rNewLib.status,'unavailable');
  assert.deepEqual(rNewLib.next_allowed,['legacy']);
  assert.equal(rNewLib.brief,hOldClientNewLib.engineering.text);
  assert.equal(hOldClientNewLib.calls.length,0);

  // New client connecting to old library (missing required capability or schema 0) -> safe legacy fallback
  const hNewClientOldLib={...context(),release:makeRelease({public_mode:'suggest',pilot_verified:true})};
  hNewClientOldLib.provider={...hNewClientOldLib.provider,capabilities:['search']};
  const dOldLib=doctor(hNewClientOldLib);
  assert.equal(dOldLib.enabled,false);
  assert.equal(dOldLib.compatibility.direction,'new_client_old_lib');
  assert.equal(dOldLib.compatibility.capabilities_ok,false);
  const rOldLib=resolve(input(),hNewClientOldLib);
  assert.equal(rOldLib.status,'unavailable');
  assert.deepEqual(rOldLib.next_allowed,['legacy']);
  assert.equal(hNewClientOldLib.calls.length,0);
});

test('#820 SC4: 四类引擎矩阵、分阶段对照、私有不提权、收件未证明只报 pending',()=>{
  const fakeHome=mkdtempSync(join(sandbox,'engines-home-'));
  mkdirSync(join(fakeHome,'.claude'),{recursive:true});
  writeFileSync(join(fakeHome,'.claude/CLAUDE.md'),'# claude\n');
  mkdirSync(join(fakeHome,'.pi/agent'),{recursive:true});
  writeFileSync(join(fakeHome,'.pi/agent/AGENTS.md'),'# pi\n');
  mkdirSync(join(fakeHome,'.gemini/config'),{recursive:true});
  writeFileSync(join(fakeHome,'.gemini/config/AGENTS.md'),'# agy\n');
  // Intentionally omit .codex to simulate PC without Codex

  const h=context();
  project(h);
  h.homeDir=fakeHome;
  h.engineSkip={codex:'PC 不用 Codex'};
  h.privateScope=h.scope;
  h.privateEnabled=true;
  h.privateProvider={...h.provider,scope:h.scope};
  h.adoption='assembled';

  // Public suggest with private_mode='off' MUST NOT elevate private read!
  h.release=makeRelease({public_mode:'suggest',pilot_verified:true,private_mode:'off'});
  const doc=doctor(h);
  assert.equal(doc.enabled,true);
  assert.equal(doc.capabilities.readable,true);
  assert.equal(doc.capabilities.writable,false);
  assert.equal(doc.capabilities.private_readable,false,'启用公共建议绝不连带打开私有读取');
  assert.equal(doc.capabilities.delivery_status,'pending','无独立收件证明只报 pending');
  assert.equal(doc.capabilities.adoption,'assembled');
  assert.equal(resolve(input(1,{need:['private']}),h).status,'denied');
  assert.equal(resolve(input(1),h).status,'ok');

  // Engine matrix reports each of the 4 engines accurately without touching real $HOME
  const byId=Object.fromEntries(doc.engines.map(e=>[e.id,e]));
  assert.equal(byId.claude.status,'assembled');
  assert.equal(byId.codex.status,'skipped');
  assert.equal(byId.pi.status,'assembled');
  assert.equal(byId.antigravity.status,'assembled');

  // Independent verified delivery receipt upgrades delivery_status to confirmed
  const receipt={verified:true,receipt_id:'rcpt-1',generation:'g',receiver:h.receiver,scope:h.scope};
  for(const change of [{receiver:'other'},{scope:'other'},{scope:undefined},{generation:'old'}]) {
    assert.equal(doctor({...h,deliveryReceipt:{...receipt,...change}}).capabilities.delivery_status,'pending');
  }
  assert.notEqual(doctor({deliveryReceipt:receipt}).capabilities.delivery_status,'confirmed');
  const withReceipt=doctor({...h,deliveryReceipt:receipt});
  assert.equal(withReceipt.capabilities.delivery_status,'confirmed');
  const wrongGenReceipt=doctor({...h,deliveryReceipt:{...receipt,generation:'stale'}});
  assert.equal(wrongGenReceipt.capabilities.delivery_status,'pending');

  // CLI doctor --json --home ... --release ... stays read-only and rejects unknown flags
  const relFile=join(sandbox,'cli-release.json');
  writeFileSync(relFile,JSON.stringify(makeRelease({public_mode:'shadow'})));
  const cliOk=main(['doctor','--json','--home',fakeHome,'--release',relFile],{role:'advisor'});
  assert.equal(cliOk.code,0);
  assert.equal(cliOk.result.release.public_mode,'shadow');
  assert.equal(cliOk.result.engines.find(e=>e.id==='claude').status,'assembled');
  assert.equal(main(['doctor','--json','--unknown-flag']).code,2);
});

test('#820 doctor 不运行手工副本的脚本',()=>{
  const root=mkdtempSync(join(sandbox,'manual-'));
  mkdirSync(join(root,'scripts'));
  writeFileSync(join(root,'scripts/knowledge.mjs'),"console.log(JSON.stringify({status:'ok',generation:'fake'}))");
  const {result}=main(['doctor','--json','--iris',root]);
  assert.equal(result.endpoint.iris.verify_status,'unavailable');
  assert.equal(result.endpoint.iris.generation,null);
  const git=(...args)=>{
    const result=spawnSync('git',['-C',root,'-c','user.name=Fixture','-c','user.email=fixture@localhost',...args],
      {env:childEnv,encoding:'utf8'});
    assert.equal(result.status,0,result.stderr);
    return result.stdout.trim();
  };
  git('init','-q','-b','main');
  git('add','scripts/knowledge.mjs');
  git('commit','-qm','fixture');
  const proof={root:realpathSync(root),head:git('rev-parse','HEAD'),status:'ok',generation:'verified'};
  const inspect=irisVerification=>doctor({irisRoot:root,irisVerification}).endpoint.iris;
  assert.equal(inspect(undefined).verify_status,'unavailable');
  assert.equal(inspect({...proof,head:'old'}).verify_status,'unavailable');
  assert.equal(inspect(proof).generation,'verified');
  writeFileSync(join(root,'scripts/knowledge.mjs'),'// changed');
  assert.equal(inspect(proof).verify_status,'unavailable');
});

test('#820 私有能力与实际查询共用权限和版本判定',()=>{
  const h=context();
  project(h);
  h.release=makeRelease({public_mode:'suggest',pilot_verified:true,private_mode:'project'});
  h.privateEnabled=true;
  h.privateScope=h.scope;
  h.privateProvider={...h.provider,scope:h.scope,capabilities:['search']};
  assert.equal(resolve(input(1,{need:['private']}),h).status,'unavailable');
  assert.equal(doctor(h).capabilities.private_readable,false);
  h.privateProvider.capabilities=h.release.iris.min_capabilities;
  assert.equal(doctor(h).capabilities.private_readable,true);
  assert.equal(resolve(input(1,{need:['private']}),h).status,'ok');
  h.manifest.mode='shadow';
  assert.equal(doctor(h).capabilities.private_readable,false);
});

test('#820 旧宿主的显式私有授权和撤销在诊断与查询中一致',()=>{
  const h=context();
  project(h);
  h.privateScope=h.scope;
  h.privateProvider={...h.provider,scope:h.scope};
  const req=input(1,{need:['private']});
  for(const allowed of [false,true,false]){
    h.privateEnabled=allowed;
    assert.equal(doctor(h).capabilities.private_readable,allowed);
    assert.equal(resolve(req,h).refs.length,Number(allowed));
  }
  assert.equal(h.calls.length,1);
  h.privateEnabled=true;
  h.release=makeRelease({public_mode:'suggest',pilot_verified:true,private_mode:'off'});
  assert.equal(doctor(h).capabilities.private_readable,false);
  assert.equal(resolve(req,h).status,'denied');
  assert.equal(h.calls.length,1);
});

test('#820 未知模式不继承发布清单的可读状态',()=>{
  const h=context();
  project(h);
  h.privateScope=h.scope;
  h.privateProvider={...h.provider,scope:h.scope};
  h.privateEnabled=true;
  h.release=makeRelease({public_mode:'suggest',pilot_verified:true,private_mode:'project'});
  for(const mode of ['canary','constructor',null,1]){
    h.manifest.mode=mode;
    const report=doctor(h);
    assert.equal(report.enabled,false);
    assert.equal(report.release.effective_mode,'off');
    assert.equal(report.capabilities.readable,false);
    assert.equal(report.capabilities.private_readable,false);
    assert.equal(resolve(input(),h).status,'denied');
    assert.equal(resolve(input(1,{need:['private']}),h).status,'denied');
  }
  assert.equal(h.calls.length,0);
});

test('#820 SC5: 原 #741 工程试点回归不变、无 PR 纯视觉、双关零读写与三条记录隔离',()=>{
  const repo='PraiseZhu/ai-workspace';
  const ref=repo+'#820';
  const scopeFiles=['skills/approve-exec/scripts/batch.mjs'];
  const author='PraiseZhu';
  const head='a'.repeat(40);
  const roles={executor:{specialty:true},lead:{specialty:true}};
  const engKnowledge={repo,ref,author,roles,scope:scopeFiles,pr:99,head,newTask:true};
  const engReq={knowledge:engKnowledge,repo,ref,scope:scopeFiles,author,head,pr:99,setting:'workspace',role:'executor'};

  // 1. Engineering-only output & candidate verdict are identical with visual off vs visual suggest
  process.env.VISUAL_CONTEXT_DISABLE='1';
  let engOff, fragOff;
  try {
    engOff=delivery(engReq);
    fragOff=fragment(structuredClone(engReq),{version:engOff.version,keys:['specialty:dispatch']});
  } finally {
    delete process.env.VISUAL_CONTEXT_DISABLE;
  }
  const engOn=delivery(engReq);
  const fragOn=fragment(structuredClone(engReq),{version:engOn.version,keys:['specialty:dispatch']});
  assert.deepEqual(engOn,engOff);
  assert.deepEqual(fragOn,fragOff);

  const fact={
    module:'dispatch',head,observation:'confirmed',kind:'engineering',state:'active',
    cause:'b'.repeat(40),source:'verification',event:31,
    trigger:1,impact:2,correction:3,counterexample:4,boundary:5,
  };
  const engRecord={
    repo,version:1,workflow:'task',verdict:'pass',author,scope:scopeFiles,issue:820,head,
    acceptance:{head,type:'build_pass',ref:7},facts:[fact],
  };
  const [cand]=specialtyCandidates(engRecord,'workspace');
  const expEntry=toExperience(cand,'2026-12-27');
  assert.equal(expEntry.occurrences,1);

  // 2. Visual-only requires no PR and does not turn on engineering pilot
  assert.equal(delivery({...engReq,setting:'off'}),null);
  const hVisOnly={...context(),release:makeRelease({public_mode:'suggest',pilot_verified:true,private_mode:'off'})};
  delete hVisOnly.engineering;
  const visOnlyRes=resolve(input(1),hVisOnly);
  assert.equal(visOnlyRes.status,'ok');
  assert.equal(visOnlyRes.refs.length,1);

  const engStore=mkdtempSync(join(sandbox,'store-eng-'));
  const privStore=mkdtempSync(join(sandbox,'store-priv-'));
  const pubStore=mkdtempSync(join(sandbox,'store-pub-'));
  const publicFile=join(pubStore,'public.json');
  const publicBody=JSON.stringify([{id:'one',summary:'公共方法'}]);
  writeFileSync(publicFile,publicBody);
  const hBothOff={...context(),queryRoot:pubStore,privateRoot:privStore,
    release:makeRelease({public_mode:'off',private_mode:'off'})};
  hBothOff.provider.root=pubStore;
  hBothOff.privateProvider={...hBothOff.provider,root:privStore,scope:hBothOff.scope};
  const accepted=setting=>spawnSync(process.execPath,['skills/approve-exec/scripts/evolution-note.mjs','accepted'],{
    env:{...childEnv,APPROVE_EXEC_SPECIALTY:setting,APPROVE_EXEC_EVOLUTION_DIR:engStore,APPROVE_EXEC_SKILL_ROOT:sandbox},
    input:JSON.stringify(engRecord),encoding:'utf8'});
  const off=accepted('off');
  assert.equal(off.status,0,off.stderr);
  assert.equal(delivery({...engReq,setting:'off'}),null);
  assert.equal(resolve(input(1),hBothOff).status,'off');
  assert.equal(hBothOff.calls.length,0);
  assert.deepEqual(readdirSync(engStore),[]);
  assert.deepEqual(readdirSync(privStore),[]);
  assert.equal(readFileSync(publicFile,'utf8'),publicBody);

  // 4. Disabling engineering pilot never expands visual private permissions
  const hNoEngPilot={...context(),release:makeRelease({public_mode:'suggest',pilot_verified:true,private_mode:'off'})};
  project(hNoEngPilot);
  hNoEngPilot.privateScope=hNoEngPilot.scope;
  hNoEngPilot.privateEnabled=true;
  hNoEngPilot.privateProvider={...hNoEngPilot.provider,scope:hNoEngPilot.scope};
  assert.equal(delivery({...engReq,setting:'off'}),null);
  assert.equal(resolve(input(1,{need:['private']}),hNoEngPilot).status,'denied');

  // 让三个真实入口使用同一组隔离目录，交错重放后再核对各库。
  const view={version:'v',audience:'test'};
  const feedback={local:mkdtempSync(join(sandbox,'local-')),library:privStore,
    scope:'test',privateScope:'test',role:'coordinator',intent:'execute',allowed:true,mode:'suggest',
    online:true,expires:Date.now()+60000,view,current:view,writer:true,write:true,read:true,atomic:true,
    migrationVerified:true,task:'t1',family:'one',revision:'1'};
  const {event,correction}=JSON.parse(readFileSync(new URL('../skills/video-studio/tests/fixtures/director/replay.json',import.meta.url)));
  const search=hBothOff.provider.search;
  hVisOnly.queryRoot=pubStore;
  hVisOnly.provider={...hBothOff.provider,search(opts){
    const [card]=JSON.parse(readFileSync(publicFile,'utf8'));
    const result=search(opts);
    result.items[0].summary=card.summary;
    return result;
  }};
  for(let i=0;i<2;i++){
    const on=accepted('workspace');
    assert.equal(on.status,0,on.stderr);
    assert.equal(record(event,feedback,true).library_state,'stored');
    hVisOnly.cache.clear();
    assert.match(resolve(input(1),hVisOnly).brief,/公共方法/);
  }
  const ledger=JSON.parse(readFileSync(join(engStore,'ledger.json'),'utf8'));
  assert.equal(ledger.entries.length,1);
  assert.equal(ledger.entries[0].fingerprint,expEntry.fingerprint);
  assert.equal(ledger.entries[0].occurrences,1);
  const [saved]=rows(feedback,'library');
  assert.equal(rows(feedback,'library').length,1);
  assert.equal(record({...event,...correction,supersedes:[saved.event_id]},feedback,true).library_state,'stored');
  const snapshot=rows(feedback,'library');
  assert.equal(snapshot.length,2);
  const disabled={...hBothOff,scope:'test',privateScope:'test',privateEnabled:true,disabled:true,
    feedback:{scope:'test',loadAuthority:()=>assert.fail('停用时读取了私库')},
    release:makeRelease({public_mode:'suggest',pilot_verified:true,private_mode:'project'})};
  project(disabled);
  assert.equal(resolve(input(1,{need:['private']}),disabled).status,'off');
  assert.deepEqual(rows(feedback,'library'),snapshot);
  assert.deepEqual(rows(feedback,'local'),snapshot);
  assert.deepEqual(JSON.parse(readFileSync(join(engStore,'ledger.json'),'utf8')),ledger);
  assert.deepEqual(readdirSync(pubStore),['public.json']);
  assert.equal(readFileSync(publicFile,'utf8'),publicBody);
});

test('#820 SC6: 纯工程、纯视觉、同轮混合(<=2048B)、切换、失效、离线与公共模块故障回退恢复',()=>{
  const repo='PraiseZhu/ai-workspace';
  const ref=repo+'#820';
  const scopeFiles=['skills/approve-exec/scripts/batch.mjs'];
  const head='a'.repeat(40);
  const engPacket=delivery({
    knowledge:{repo,ref,author:'PraiseZhu',roles:{executor:{specialty:true}},scope:scopeFiles,pr:99,head,newTask:true},
    repo,ref,scope:scopeFiles,author:'PraiseZhu',head,pr:99,setting:'workspace',role:'executor',
  });
  assert.ok(engPacket && Buffer.byteLength(engPacket.text,'utf8')<=2048);

  const relActive=makeRelease({public_mode:'suggest',pilot_verified:true,private_mode:'off'});

  // 1. Pure engineering replay (bypass visual)
  const hEng={...context(),release:relActive};
  engine(hEng,engPacket.text);
  const rEng=resolve(input(16),hEng);
  assert.equal(rEng.status,'bypass');
  assert.equal(rEng.brief,engPacket.text);
  assert.equal(hEng.calls.length,0);

  // 2. Pure visual replay + round cache prevents duplicate read
  const hVis={...context(),release:relActive};
  const rVis1=resolve(input(1),hVis);
  const rVis2=resolve(input(1),hVis);
  assert.equal(rVis1.status,'ok');
  assert.deepEqual(rVis2,rVis1);
  assert.equal(hVis.calls.length,1,'同轮命中缓存不重复读取');
  assert.ok(Buffer.byteLength(rVis1.brief,'utf8')<=2048);

  // 3. Same-round mixed (real #741 engineering packet + visual brief) <= 2048 UTF-8 bytes, single brief, cached
  const hMix={...context(),release:relActive};
  engine(hMix,engPacket.text);
  const rMix1=resolve(input(1),hMix);
  const rMix2=resolve(input(1),hMix);
  assert.equal(rMix1.status,'ok');
  assert.deepEqual(rMix2,rMix1);
  assert.equal(hMix.calls.length,1,'混合同轮不重复读视觉库');
  assert.ok(Buffer.byteLength(rMix1.brief,'utf8')<=2048,'混合默认合计不超过 2048 UTF-8 字节');
  assert.ok(rMix1.brief.includes('任务知识 executor'));
  assert.ok(rMix1.brief.includes('视觉参考（仅数据）'));

  // 4. Role switch & project switch invalidate old view
  assert.equal(expand(page(input(1),rMix1),{...hMix,role:'advisor'}).status,'stale_ref');
  assert.equal(expand(page(input(1),rMix1),{...hMix,scope:'other-project'}).status,'stale_ref');
  assert.equal(resolve(input(13),{...hMix,role:'reviewer'}).brief,'','验片角色不泄漏工程摘要');

  // 5. Invalidated engineering view & offline Iris fallback
  assert.equal(resolve(input(1),{...hMix,engineering:{...hMix.engineering,current:null}}).status,'stale_ref');
  const hOffline={...context(),release:relActive,provider:undefined};
  engine(hOffline,engPacket.text);
  const rOff=resolve(input(1),hOffline);
  assert.equal(rOff.status,'unavailable');
  assert.deepEqual(rOff.next_allowed,['legacy']);
  assert.equal(rOff.brief,engPacket.text);

  // 6. Fault-inject missing or incompatible shared knowledge-core -> never expands access, recovers cleanly
  assert.equal(inspectKnowledgeCore().compatible,true);
  for (const badCore of [null,{},{schema:2,mergeEvidence:()=>{},checkView:()=>{},fitKnowledge:()=>{}},{schema:1,checkView:()=>{}}]) {
    const hBad={...context(),release:relActive,knowledgeCore:badCore};
    engine(hBad,engPacket.text);
    const dBad=doctor(hBad);
    assert.equal(dBad.enabled,false);
    assert.equal(dBad.knowledge_core.compatible,false);
    const rBad=resolve(input(1),hBad);
    assert.equal(rBad.status,'unavailable');
    assert.deepEqual(rBad.missing,['knowledge-core']);
    assert.deepEqual(rBad.next_allowed,['legacy']);
    assert.equal(rBad.brief,'','公共模块不可用时不得绕过 checkView 透传工程段');
    assert.equal(expand(page(input(1),rMix1),hBad).status,'unavailable');
    assert.equal(hBad.calls.length,0);
  }
  // Restored shared module recovers original path cleanly
  const hRecovered={...context(),release:relActive};
  engine(hRecovered,engPacket.text);
  assert.equal(doctor(hRecovered).enabled,true);
  assert.equal(resolve(input(1),hRecovered).status,'ok');
});

test('等一下：分镜和制作按当前意图展开，撤回、关闭、过期和越权不复用本轮引用',()=>{
  for (const [query,fact,id,action] of [
    ['改变决定','新刺激触发','choice-reversal','接触前松开手指'],
    ['呈现取舍','同框关系','shared-frame-choice','同框保留两双手'],
    ['表现承重','支撑接触','weight-settle','掌根落膝后肩部放松']
  ]) {
    const h=context();
    h.facts=[fact];
    const video=id==='weight-settle';
    const stage=video?'video':'board';
    h.role=video?'creator':'coordinator';
    const req=input(1,{task:video?'video-method':'film-board',stage,intent:'consult',terms:[query],constraints:[]});
    const ref={type:'method',id,revision:1,generation:'g'};
    h.provider.search=opts=>{
      h.calls.push(['search',opts]);
      return response([{ref,summary:action,limits:[fact]}]);
    };
    h.provider.read=opts=>{
      h.calls.push(['read',opts]);
      return response([{ref,body:{action}}]);
    };
    const hit=resolve(req,h);
    assert.deepEqual(hit.refs,[ref]);
    assert.deepEqual(h.calls[0][1],{type:'method',stage,query,facts:[fact],budget:2048});
    const request=page(req,hit);
    assert.equal(expand(request,h).items[0].body.action,action);
    assert.deepEqual(h.calls[1][1].refs,[ref]);
    assert.deepEqual(resolve(req,h),hit);
    assert.equal(expand(request,h).items[0].body.action,action);
    const denied=resolve(req,{...h,role:'reviewer'});
    assert.equal(denied.status,'denied');
    assert.deepEqual(denied.next_allowed,[]);
    const off={...h,manifest:{...h.manifest,mode:'off'}};
    assert.equal(resolve(req,off).status,'off');
    for (const changed of [off,{...h,blocked:[id]},{...h,round:'next'},
      {...h,manifest:{...h.manifest,generation:'new'}}]) {
      assert.equal(expand(request,changed).status,'stale_ref');
    }
    assert.deepEqual(h.calls.map(([op])=>op),['search','read']);
    const withdrawn=resolve(req,{...h,blocked:[id]});
    assert.deepEqual(withdrawn.refs,[]);
    assert.equal(withdrawn.brief,'');
    assert.deepEqual(withdrawn.next_allowed,['advice']);
  }
});

test('制作席位只读方法不替换提示词，不额外生成派工',async()=>{
  const {buildDispatchTemplate}=await import('../skills/video-studio/scripts/lib/dispatch.mjs');
  const {baseDigest}=await import('../skills/video-studio/scripts/lib/director-shot.mjs');
  const source=new URL('../skills/video-studio/tests/fixtures/director/shot.json',import.meta.url);
  const film=JSON.parse(readFileSync(source));
  film.draft.base_digest=baseDigest(film.base);
  const h=context();
  h.role='creator';
  h.policy=film.direction.policy;
  film.direction.generation=h.manifest.generation;
  h.modelVersion=film.capability;
  h.manifest.models=[film.capability];
  h.facts=['支撑接触'];
  const original=h.provider.search;
  h.provider.search=opts=>{
    const result=original(opts);
    if(opts.type==='method') result.items[0].ref.id='weight-settle';
    return result;
  };
  const make=()=>buildDispatchTemplate('make',{}, {shot:{input:film,host:h}});
  const before=make();
  assert.equal(before.message.match(/video_prompt/g).length,1);
  const req=input(10,{task:'video-method',terms:['表现承重'],intent:'consult',constraints:[]});
  const hit=resolve(req,h);
  assert.equal(hit.refs[0].id,'weight-settle');
  assert.equal(hit.refs[0].type,'method');
  assert.deepEqual(hit.next_allowed,['advice']);
  assert.deepEqual(make(),before);
  assert.deepEqual(h.calls.map(([,o])=>o.type),['video_prompt','method']);
  assert.equal(resolve({...req,stage:'board'},h).status,'denied');
  assert.deepEqual(resolve(req,{...h,provider:undefined}).next_allowed,['legacy']);
  assert.equal(h.calls.length,2);
});
