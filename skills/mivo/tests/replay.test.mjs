import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {comparePlans, inspectEdit, replay} from '../scripts/replay.mjs';

const cases = JSON.parse(readFileSync(new URL('./fixtures/replay.json', import.meta.url)));
const originals = [1,2,3,4].map(i => ({id:'cell'+i,sha256:String(i).repeat(64)}));
function fixture(i=1) {
  const {model,roles,ratio,count,stop} = cases[i];
  const task = ['concept','edit','sample'][i];
  const version = ['9','5.5','4.5 Preview'][i];
  const refs = roles.map((role,j) => ({...originals[i ? 1 : j],role,number:j+1}));
  const settings = i===2 ? {seconds:5,resolution:'480P'} : {};
  const intent = {task,version,ratio,count,stop,refs,settings,id:'demo',text:'无人夜景',boundary:'保留机位',
    channel:'canvas',instance:'synthetic',fee:1,visibility:'private',exactLogo:false};
  const capability = {task,version,model,provider:'mivo',channel:'canvas',instance:'synthetic',
    ratios:[ratio],counts:[count],visibility:['private'],roles:[...roles],maxInputs:2,settings,
    parameters:true,bindings:true,originals:true,readback:true,idempotency:true};
  const media = {schema:'media-plan/v1',intent,capability,state:{id:'demo',status:'new'},
    actual:structuredClone({...intent,model,provider:'mivo'})};
  const before = {open:true,scene:'page',selected:2,originals};
  const approved = {stage:task,cells:['new']};
  const after = structuredClone({...before,ready:true,preview:approved});
  const draft = {id:'new',created:true,primary:refs[0].id,links:structuredClone(refs)};
  const iris = {readback:{ratio,version},compileMediaRecipe:({images}) => {
    assert.deepEqual(images,[{image:1,role:'inspiration'},{image:2,role:'style'}]);
    return {schema:'media-recipe/v1',ok:true,submitted:false,web:{ok:true},differences:[],
      bindings:images.map((item,slot)=>({...item,slot})),settings:{ratio,version}};
  }};
  return {media,canvas:{before,after,draft,approved},iris};
}

test('三阶段仅检查，逐字段定位引擎差异', () => {
  cases.forEach((plan,i) => {
    assert.deepEqual(replay(fixture(i)),{action:'inspect',submitted:false,differences:[]});
    assert.deepEqual(comparePlans(plan,structuredClone(plan)).differences,[]);
    for (const key of Object.keys(plan)) {
      assert.deepEqual(comparePlans(plan,{...plan,[key]:null}).differences,[key]);
    }
  });
});

test('四格选二，逐个破坏选区、连线、预览或回读时拦截', () => {
  for (const mutate of [
    c=>c.after.open=false, c=>c.after.scene='other', c=>c.after.ready=false,
    c=>c.after.selected=3, c=>c.after.originals.pop(), c=>c.draft.primary='cell1',
    c=>c.draft.created=false, c=>c.draft.id='cell2', c=>c.draft.links=[],
    c=>c.after.preview.cells.push('video'), c=>c.after.preview.stage='sample',
  ]) {
    const f=fixture();
    mutate(f.canvas);
    assert.equal(replay(f).action,'stop');
  }
  const f=fixture(0);
  f.canvas.draft.links.reverse();
  assert.deepEqual(replay(f).differences,['draft']);
  delete f.media.actual;
  assert.ok(replay(f).differences.includes('actual'));
});

test('仅明确拒单走配方，回执未知不重投，参数差异不泄露原值', () => {
  const f=fixture(0);
  f.media.state.status='pending';
  assert.equal(replay(f).action,'reconcile');
  Object.assign(f.media.state,{status:'rejected',channel:'mivo',confirmedNotAccepted:true});
  assert.equal(replay(f).action,'web-recipe');
  f.iris.readback.ratio='sensitive';
  assert.deepEqual(replay(f),{action:'stop',differences:['settings'],submitted:false});
  f.iris.compileMediaRecipe=()=>{throw Error('sensitive')};
  assert.deepEqual(replay(f).differences,['unreadable']);
});

test('原件尺寸、比例、母版和遮罩外包括透明度都要匹配', () => {
  const bytes=Uint8Array.of(1,2,3);
  const sha256=createHash('sha256').update(bytes).digest('hex');
  const master={id:'a',kind:'original',bytes,width:2,height:1,rgba:[1,2,3,4,5,6,7,8]};
  const output={...master,id:'b',role:'result',master:'a',rgba:[0,2,3,4,5,6,7,8]};
  const plan={task:'mask',ratio:'2:1',refs:[{role:'master',id:'a',sha256}]};
  const f={master,output,width:2,height:1,mask:[true,false],plan};
  assert.equal(inspectEdit(f).action,'visual-review');
  for (const mutate of [x=>x.output.kind='preview',x=>x.output.width=1,x=>x.plan.ratio='1:1',
    x=>x.master.bytes[0]++,x=>x.plan.refs[0].role='style',x=>x.output.rgba[7]++,
    x=>delete x.mask,x=>x.mask=[true,true],x=>x.output.role='thumbnail']) {
    const copy=structuredClone(f);
    mutate(copy);
    assert.equal(inspectEdit(copy).action,'stop');
  }
});

test('对话附件按实际顺序检查，不能把主体偷偷换作编辑图', () => {
  const f=fixture(0);
  delete f.canvas;
  for (const part of [f.media.intent,f.media.capability,f.media.actual]) part.channel='chat';
  assert.equal(replay(f).action,'inspect');
  f.media.actual.refs.reverse();
  assert.equal(replay(f).action,'stop');
  f.media.actual.refs.reverse();
  f.media.intent.refs[0].role=f.media.actual.refs[0].role='subject';
  f.media.capability.roles=['subject','style'];
  assert.deepEqual(replay(f).differences,['role']);
});

test('网页可用也不能绕开正式绑定或误认已提交', () => {
  const f=fixture(0);
  const compile=f.iris.compileMediaRecipe;
  f.iris.compileMediaRecipe=input=>({...compile(input),ok:false,differences:['private']});
  assert.deepEqual(replay(f),{action:'stop',differences:['capability'],submitted:false});
  f.iris.compileMediaRecipe=input=>({...compile(input),submitted:true});
  assert.deepEqual(replay(f).differences,['recipe']);
});

test('已占位升档只查原单，失败回执必须停止', () => {
  const f=fixture(2);
  const plan=f.media.actual;
  f.media.state.status='completed';
  f.media.receipt={status:'completed',plan};
  const source={sampleId:'sample',cell:'draft',account:'demo',instance:plan.instance};
  const quote={id:'fee',fee:3,resolution:'1080P',expiresAt:90};
  f.video={
    sample:{id:'sample',cell:'draft',account:'demo',expiresAt:100,plan},
    current:{source,replaced:false},
    state:{source,status:'pending',confirmationId:'yes',quote},
    receipt:{source,status:'accepted',confirmationId:'yes',quoteId:'fee',jobId:'job'},
  };
  assert.equal(replay(f).action,'reconcile');
  const stale={...f,video:structuredClone(f.video)};
  stale.video.state.source={...source,sampleId:'other'};
  assert.deepEqual(replay(stale),{action:'stop',differences:['state'],submitted:false});
  f.video.receipt.status='failed';
  assert.deepEqual(replay(f),{action:'stop',differences:['upgrade.failed'],submitted:false});
});

test('样片受理未知仅对账，确认拒单且仅正式能力不符时可交网页配方', () => {
  const sample=fixture(2);
  sample.media.state.status='pending';
  assert.equal(replay(sample).action,'reconcile');
  const f=fixture(0);
  const compile=f.iris.compileMediaRecipe;
  f.iris.compileMediaRecipe=input=>({...compile(input),ok:false,differences:['missing slots']});
  Object.assign(f.media.state,{status:'rejected',channel:'mivo',confirmedNotAccepted:true});
  assert.deepEqual(replay(f),{action:'web-recipe',differences:['capability'],submitted:false});
  f.iris.readback.ratio='1:1';
  assert.equal(replay(f).action,'stop');
});
