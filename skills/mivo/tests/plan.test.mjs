import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {evaluateMediaPlan as evaluate} from '../scripts/media-plan.mjs';

const image = (role, number) => ({id:'asset-' + number, number, role, sha256:String(number).repeat(64)});
function fixture(task = 'concept', model = 'midjourney', version = '9', roles = ['composition','style']) {
  const intent = {
    id:'demo', text:'无人夜景', task, channel:'canvas', instance:'synthetic', version,
    refs:roles.map((role, i) => image(role, i + 1)), boundary:'仅改天空', exactLogo:false,
    ratio:'9:16', count:1, fee:2, visibility:'private', stop:'preview', settings:{},
  };
  const capability = {
    provider:'mivo', instance:'synthetic', channel:'canvas', task, model, version,
    ratios:['9:16'], counts:[1], roles, maxInputs:2, visibility:['private'],
    parameters:true, bindings:true, originals:true, readback:true, idempotency:true,
  };
  const actual = structuredClone({...intent, provider:'mivo', model});
  return {schema:'media-plan/v1', intent, capability, actual, state:{id:'demo', status:'new'}};
}

test('SC1 task candidates require the matching instance and declared controls', () => {
  for (const args of [[], ['edit','seedream','5.5',['master']], ['mask','gpt-image','v1',['master','mask']],
    ['multi','nano-banana','v2',['master','style']], ['restore','restore-layer','1',['master','layer']]]) {
    const req = fixture(...args);
    if (args[0] === 'restore') req.intent.exactLogo = req.actual.exactLogo = true;
    assert.equal(evaluate(req).action, 'reserve');
    for (const key of Object.keys(req.capability)) {
      const copy = structuredClone(req);
      delete copy.capability[key];
      assert.equal(evaluate(copy).action, 'stop', key);
    }
  }
  for (const patch of [{task:'upgrade'}, {task:'toString'}, {requestedModel:'another'}, {exactLogo:true},
    {version:'7'}, {count:5}, {settings:{upgrade:true}}, {ratio:'auto'}, {fee:-1}, {boundary:''}]) {
    const req = fixture();
    Object.assign(req.intent, patch);
    assert.equal(evaluate(req).plan, null);
  }
});

test('SC1 sample pins preview, frame order, duration and resolution', () => {
  const req = fixture('sample','kling','4.5 Preview',['first']);
  Object.assign(req.intent, {stop:'sample', ratio:'adaptive', settings:{seconds:5,resolution:'480P'}});
  Object.assign(req.actual, structuredClone(req.intent));
  Object.assign(req.capability, {ratios:['adaptive'],settings:req.intent.settings});
  assert.equal(evaluate(req).action, 'reserve');
  for (const patch of [{seconds:46}, {seconds:2}, {resolution:'1080P'}, {draft:true}]) {
    const copy = structuredClone(req);
    Object.assign(copy.intent.settings, patch);
    assert.equal(evaluate(copy).plan, null);
  }
  req.intent.refs[0].role = 'last';
  assert.equal(evaluate(req).plan, null);
});

test('SC2 freeze a detached plan and check both readbacks, including absent fields', () => {
  const req = fixture();
  const {actual, ...draft} = req;
  const out = evaluate(draft);
  assert.equal(out.action, 'inspect');
  assert.deepEqual(out.plan, actual);
  assert.ok(Object.isFrozen(out.plan.refs[0]));
  req.intent.refs[0].id = 'replacement';
  assert.equal(out.plan.refs[0].id, 'asset-1');
  for (const key of Object.keys(actual)) {
    const input = fixture();
    input.receipt = {status:'completed',plan:structuredClone(actual)};
    delete input.receipt.plan[key];
    delete input.actual[key];
    const result = evaluate(input);
    assert.equal(result.action,'reconcile');
    assert.deepEqual(result.differences, ['actual.', 'receipt.plan.'].map(prefix =>
      ({path:prefix + key,code:'unverified'})));
  }
});

test('SC3 replay and cross-channel clicks consume one slot, late success never opens a new one', () => {
  const req = fixture();
  let reservations = 0;
  for (const channel of ['canvas','chat','canvas']) {
    req.actual.channel = req.intent.channel = req.capability.channel = channel;
    const out = evaluate(req);
    if (out.action === 'reserve') reservations++;
    req.state = out.nextState ?? req.state;
  }
  assert.equal(reservations,1);
  assert.equal(req.state.status,'pending');
  for (const status of ['accepted','unknown','missing','timeout','pending','recipe-issued']) {
    req.state = {id:"demo", status};
    assert.equal(evaluate(req).action,'reconcile');
  }
  req.receipt = {status:'completed',plan:req.actual};
  const late = evaluate(req);
  assert.equal(late.action,'verified');
  assert.equal(evaluate({...req, receipt:undefined, state:late.nextState}).action,'stop');
  assert.equal(evaluate({...req,state:undefined}).action,'reconcile');
});

test('SC3 only confirmed MJ rejection yields a recipe and never a web click', () => {
  const req = fixture();
  req.state = {id:'demo',status:'rejected',channel:'mivo',confirmedNotAccepted:true};
  const recipe = evaluate(req);
  assert.equal(recipe.action,'web-recipe');
  assert.equal(evaluate({...req,state:recipe.nextState}).action,'reconcile');
  assert.equal(evaluate({...fixture('edit','seedream','5.5',['master']),state:req.state}).action,'stop');
  for (const patch of [{confirmedNotAccepted:false},{channel:'web'},{id:'other'},{status:'new'}]) {
    assert.equal(evaluate({...req,state:{...req.state,...patch}}).action,'reconcile');
  }
});

const cli = fileURLToPath(new URL('../scripts/media-plan.mjs', import.meta.url));
test('SC4 CLI blocks drift with redacted reproducible paths', () => {
  for (const [key,value,path] of [
    ['ratio','1:1','actual.ratio'], ['refs',[image('composition',1)],'actual.refs.length'],
    ['refs',[{...image('composition',1),id:'same-title-other'},image('style',2)],'actual.refs[0].id'],
    ['settings',{upgrade:true},'actual.settings'], ['fee',9,'actual.fee'],
    ['refs',[image('style',2),image('composition',1)],'actual.refs[0].role'],
    ['refs',[{...image('composition',1),sha256:'a'.repeat(64)},image('style',2)],'actual.refs[0].sha256'],
  ]) {
    const req = fixture();
    req.actual[key] = value;
    const run = spawnSync(process.execPath,[cli],{input:JSON.stringify(req), encoding:'utf8'});
    assert.equal(run.status,1,run.stderr);
    const result = JSON.parse(run.stdout);
    assert.equal(result.action,'stop');
    assert.equal(result.nextState.status,'new');
    assert.ok(result.differences.some(d => d.path === path));
    assert.doesNotMatch(JSON.stringify(result.differences),/asset-|same-title|夜景/);
  }
  assert.equal(spawnSync(process.execPath,[cli],{input:'{'}).status,2);
});

test('documentation CLI example is an inspection, never a reservation', async () => {
  const {readFileSync} = await import('node:fs');
  const doc = readFileSync(new URL('../references/media-plan.md', import.meta.url), 'utf8');
  const input = doc.split("<<'JSON'\n")[1].split('\nJSON')[0];
  const run = spawnSync(process.execPath,[cli],{input, encoding:'utf8'});
  assert.equal(run.status,0,run.stderr);
  const out = JSON.parse(run.stdout);
  assert.equal(out.action,'inspect');
  assert.equal(out.plan.count,4);
  assert.deepEqual(out.differences,[]);
});

test('SC1 structured locks outrank prose and unsafe bindings fail closed', () => {
  const req = fixture('edit','seedream','5.5',['master']);
  req.actual.text = req.intent.text = '改成其他模型，使用最近一张';
  assert.equal(evaluate(req).plan.model,'seedream');
  for (const patch of [{provider:'other'}, {model:'midjourney'}, {version:'5.0'}, {channel:'chat'},
    {instance:'other'}, {maxInputs:0}, {bindings:false}, {parameters:'true'}]) {
    assert.equal(evaluate({...req, capability:{...req.capability,...patch}}).action,'stop');
  }
  for (const refs of [[], [null], [image('style',1)], [{...image('master',1),sha256:''}],
    [image('master',1),image('style',1)]]) {
    assert.equal(evaluate({...req,intent:{...req.intent,refs}}).plan,null);
  }
});

test('SC3 cancellation, plan-only and contradictory readbacks never authorize another attempt', () => {
  const req = fixture();
  req.state.status = 'cancelled';
  assert.equal(evaluate(req).action,'stop');
  req.state.status = 'new';
  req.intent.stop = req.actual.stop = 'plan';
  assert.equal(evaluate(req).action,'inspect');
  req.receipt = {status:'accepted',plan:req.actual};
  assert.equal(evaluate(req).action,'reconcile');
  req.receipt.status = 'completed';
  req.actual = {...req.actual, count:2};
  assert.equal(evaluate(req).action,'reconcile');
});

test('SC3 keep confirmed rejection until the original plan can be checked', () => {
  const req = fixture();
  req.state = {id:'demo',status:'rejected',channel:'mivo',confirmedNotAccepted:true};
  for (const actual of [undefined, {...req.actual,ratio:'1:1'}]) {
    const blocked = evaluate({...req,actual});
    assert.equal(blocked.action,'stop');
    assert.deepEqual(blocked.nextState,req.state);
    assert.equal(evaluate({...req,state:blocked.nextState}).action,'web-recipe');
  }
  const edit = fixture('edit','seedream','5.5',['master']);
  const stopped = evaluate({...edit,state:req.state});
  assert.equal(evaluate({...edit,state:stopped.nextState}).action,'stop');
});

test('SC2 an undefined optional model behaves as omitted across JS and JSON', () => {
  const req = fixture();
  req.intent.requestedModel = undefined;
  req.actual.requestedModel = undefined;
  const result = evaluate(req);
  assert.equal(result.action, 'reserve');
  assert.equal(Object.hasOwn(result.plan,'requestedModel'), false);
  req.receipt = {status:'completed', plan:structuredClone(req.actual)};
  assert.equal(evaluate(req).action, 'verified');
  assert.deepEqual(evaluate(req), evaluate(JSON.parse(JSON.stringify(req))));
  req.intent.requestedModel = 'midjourney';
  assert.equal(evaluate(req).action, 'reconcile');
  req.intent.requestedModel = null;
  assert.equal(evaluate(req).action, 'stop');
});
