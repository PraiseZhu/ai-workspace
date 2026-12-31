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

test('选稿变更、错版指纹或未获视频确认时一律拦截且无提交', () => {
  // 连续改图选格切换或母版原件指纹漂移：拦截 selection，不提交
  const switched=fixture(1);
  switched.canvas.after.selected=1;
  assert.deepEqual(replay(switched),{action:'stop',differences:['selection'],submitted:false});

  const drifted=fixture(1);
  drifted.canvas.before.originals=structuredClone(originals);
  drifted.canvas.after.originals=structuredClone(originals);
  drifted.canvas.before.originals[1].sha256='9'.repeat(64);
  drifted.canvas.after.originals[1].sha256='9'.repeat(64);
  assert.deepEqual(replay(drifted),{action:'stop',differences:['selection'],submitted:false});

  const outOfRange=fixture(1);
  outOfRange.canvas.before.selected=0;
  outOfRange.canvas.after.selected=0;
  assert.deepEqual(replay(outOfRange),{action:'stop',differences:['selection'],submitted:false});

  // 把原图冒充改后样稿或绑定错母版：inspectEdit 拒绝进入 visual-review
  const bytes=Uint8Array.of(4,5,6);
  const sha256=createHash('sha256').update(bytes).digest('hex');
  const master={id:'master-v1',kind:'original',bytes,width:2,height:1,rgba:[1,2,3,4,5,6,7,8]};
  const plan={task:'edit',ratio:'2:1',refs:[{role:'master',id:'master-v1',sha256}]};
  const sameId={master,output:{...master,role:'result',master:'master-v1'},width:2,height:1,plan};
  assert.deepEqual(inspectEdit(sameId),{action:'stop',differences:['master'],submitted:false});
  const wrongMaster={master,output:{...master,id:'sample-v2',role:'result',master:'master-old'},width:2,height:1,plan};
  assert.deepEqual(inspectEdit(wrongMaster),{action:'stop',differences:['master'],submitted:false});

  // 视频样片升档：选稿已被替换或缺少视频当次确认（viewed/approveCharge）均停止
  const sample=fixture(2);
  const planActual=sample.media.actual;
  sample.media.state.status='completed';
  sample.media.receipt={status:'completed',plan:planActual};
  const source={sampleId:'sample-1',cell:'draft',account:'syn',instance:planActual.instance};
  const quote={id:'quote-1',fee:3,resolution:'1080P',expiresAt:90};
  const baseVideo={
    sample:{id:'sample-1',cell:'draft',account:'syn',expiresAt:100,plan:planActual},
    current:{source,replaced:false,upgrade:true,quote},
    state:{source,status:'new'},
    now:50,
    confirmation:{id:'confirm-1',source,quote,viewed:true,approveCharge:true},
  };
  const replaced={...sample,video:{...structuredClone(baseVideo),current:{...baseVideo.current,replaced:true}}};
  assert.deepEqual(replay(replaced),{action:'stop',differences:['current'],submitted:false});
  const unapproved={...sample,video:{...structuredClone(baseVideo),confirmation:{...baseVideo.confirmation,approveCharge:false}}};
  assert.deepEqual(replay(unapproved),{action:'stop',differences:['confirmation'],submitted:false});
});

test('订单状态边界：受理未知只对账，已完成/撤回/只读评估不提交、不换通道', () => {
  // 受理未知（accepted / unknown / 未证实拒单 / 非 Mivo 拒单）：只查原单 reconcile，不重投不换通道
  for (const state of [
    {id:'demo',status:'accepted'},
    {id:'demo',status:'unknown'},
    {id:'demo',status:'rejected',channel:'mivo',confirmedNotAccepted:false},
    {id:'demo',status:'rejected',channel:'mj-web',confirmedNotAccepted:true},
  ]) {
    const f=fixture(0);
    f.media.state=state;
    assert.deepEqual(replay(f),{action:'reconcile',differences:['state.status'],submitted:false});
  }

  // 原单记录缺失或编号不匹配：只对账，不新建占位
  const missingState=fixture(0);
  missingState.media.state={id:'other-order',status:'new'};
  assert.deepEqual(replay(missingState),{action:'reconcile',differences:['state'],submitted:false});

  // 迟到回执与原计划不符：只对账，不重投
  const mismatchedReceipt=fixture(0);
  mismatchedReceipt.media.receipt={status:'completed',plan:{...mismatchedReceipt.media.actual,count:1}};
  assert.equal(replay(mismatchedReceipt).action,'reconcile');
  assert.equal(replay(mismatchedReceipt).submitted,false);

  // 已完成与已撤回（cancelled）：停止不提交、不换通道
  for (const status of ['completed','cancelled']) {
    const f=fixture(0);
    f.media.state={id:'demo',status};
    assert.deepEqual(replay(f),{action:'stop',differences:[],submitted:false});
  }

  // 仅评估/只读计划（stop=plan）：即使原通道确认拒单，也不转网页配方、不提交
  const consultNew=fixture(0);
  consultNew.media.intent.stop='plan';
  consultNew.media.actual.stop='plan';
  assert.deepEqual(replay(consultNew),{action:'inspect',differences:[],submitted:false});
  const consultRejected=fixture(0);
  consultRejected.media.intent.stop='plan';
  consultRejected.media.actual.stop='plan';
  consultRejected.media.state={id:'demo',status:'rejected',channel:'mivo',confirmedNotAccepted:true};
  assert.deepEqual(replay(consultRejected),{action:'stop',differences:[],submitted:false});

  // 视频升档在 accepted / upgrading 且无新回执时只对账、不提交
  for (const status of ['accepted','upgrading']) {
    const f=fixture(2);
    const plan=f.media.actual;
    f.media.state.status='completed';
    f.media.receipt={status:'completed',plan};
    const source={sampleId:'sample-2',cell:'draft',account:'syn',instance:plan.instance};
    const quote={id:'quote-2',fee:3,resolution:'1080P',expiresAt:90};
    f.video={
      sample:{id:'sample-2',cell:'draft',account:'syn',expiresAt:100,plan},
      current:{source,replaced:false},
      state:{source,status,confirmationId:'confirm-2',quote,jobId:'job-2'},
    };
    assert.deepEqual(replay(f),{action:'reconcile',differences:[],submitted:false});
  }
});
