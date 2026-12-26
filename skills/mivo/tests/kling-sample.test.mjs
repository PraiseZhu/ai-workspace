import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {evaluateKlingSample as check} from '../scripts/kling-sample.mjs';

function request(seconds = 5) {
  const common = {instance:'demo', channel:'canvas', task:'sample', version:'4.5 Preview'};
  const settings = {resolution:'480P', seconds};
  const first = {id:'selected', role:'first', number:2, sha256:'a'.repeat(64)};
  return {schema:'kling-sample/v1', media:{
    schema:'media-plan/v1', state:{id:'scene', status:'new'},
    intent:{...common, id:'scene', text:'云向右移动', refs:[first], boundary:'固定机位',
      exactLogo:false, ratio:'adaptive', count:1, fee:1, visibility:'private', stop:'sample', settings},
    capability:{...common, provider:'mivo', model:'kling', settings:{...settings}, ratios:['adaptive'],
      counts:[1], visibility:['private'], roles:['first','last'], maxInputs:2,
      parameters:true, bindings:true, originals:true, readback:true, idempotency:true}
  }};
}

function upgrade() {
  const data = request();
  const {plan} = check(data);
  data.media.receipt = {status:'completed', plan};
  data.media.state.status = 'completed';
  const source = {sampleId:'preview', cell:'frame', account:'demo', instance:'demo'};
  const quote = {id:'offer', fee:4, resolution:'1080P', expiresAt:90};
  return {...data, now:50, sample:{id:'preview', cell:'frame', account:'demo', expiresAt:100, plan},
    current:{source:{...source}, replaced:false, upgrade:true, quote},
    confirmation:{source:{...source}, quote:{...quote}, id:'approval', viewed:true, approveCharge:true},
    state:{source, status:'new'}};
}

function blocked(data) {
  const out = check(data);
  assert.equal(out.submitted, false);
  assert.equal(out.action, 'stop');
  assert.ok(out.differences.length);
  assert.equal(out.nextState, null);
}

test('SC1 默认样片、时长边界和首尾帧', () => {
  const data = request();
  delete data.media.intent.settings;
  const {plan, action} = check(data);
  assert.equal(action, 'inspect');
  assert.deepEqual(plan.settings, {resolution:'480P', seconds:5});
  assert.deepEqual([plan.model, plan.version, plan.ratio], ['kling','4.5 Preview','adaptive']);
  data.media.intent.refs.push({id:'end', role:'last', number:3, sha256:'b'.repeat(64)});
  assert.equal(check(data).plan.refs.length, 2);
  for (const n of [3,45]) assert.equal(check(request(n)).plan.settings.seconds, n);
  for (const n of [2,46,3.1,'5',null]) blocked(request(n));
});

test('SC1 拒绝误继承、尾帧单传、音频、换入口与能力漂移', () => {
  for (const change of [
    m => m.intent.settings.draft = true, m => m.intent.settings.audio = false,
    m => m.intent.settings.resolution = '1080P', m => m.intent.refs[0].role = 'last',
    m => m.intent.ratio = '9:16', m => m.intent.channel = m.capability.channel = 'chat',
    m => m.capability.model = 'other', m => m.intent.version = m.capability.version = '4',
    m => m.intent.draft = true, m => m.capability.readback = false
  ]) {
    const data = request();
    change(data.media);
    blocked(data);
  }
});

test('SC2 每一项升档证据都不可省，确认绑定原片和报价', () => {
  assert.equal(check(upgrade()).action, 'reserve-upgrade');
  for (const change of [
    d => delete d.current.upgrade, d => delete d.current.replaced, d => d.current.replaced = true,
    d => d.current.source.cell = 'other', d => d.current.source.account = 'other',
    d => d.current.source.sampleId = 'other', d => d.current.source.instance = 'other',
    d => delete d.sample.expiresAt, d => d.sample.expiresAt = d.now, d => d.now = 90,
    d => delete d.now, d => delete d.confirmation, d => delete d.state,
    d => d.confirmation.viewed = false, d => d.confirmation.approveCharge = false,
    d => d.confirmation.source.sampleId = 'other', d => d.current.quote.fee++,
    d => delete d.media.receipt, d => d.state.status = 'unknown',
    d => d.media.intent.text += '!', d => d.media.intent.refs[0].sha256 = 'c'.repeat(64),
    d => d.media.intent.settings.seconds = d.media.capability.settings.seconds = 7
  ]) {
    const data = upgrade();
    change(data);
    blocked(data);
  }
});

function pending() {
  const data = upgrade();
  data.state = check(data).nextState;
  data.receipt = {status:'accepted', source:{...data.state.source}, jobId:'job',
    confirmationId:'approval', quoteId:'offer'};
  return data;
}

test('SC3 重放只查询，受理后同格回填，过期不阻断已受理单对账', () => {
  const data = pending();
  assert.equal(check({...data, receipt:undefined}).action, 'reconcile');
  for (const status of ['accepted','upgrading']) {
    data.receipt.status = status;
    const out = check(data);
    assert.equal(out.action, status);
    data.state = out.nextState;
  }
  data.now = 101;
  data.receipt.status = 'accepted';
  blocked(data);
  data.receipt.status = 'completed';
  blocked(data);
  data.current.outputId = 'final';
  data.receipt.output = {id:'final', source:{...data.state.source}, resolution:'1080P'};
  for (const change of [
    d => d.receipt.jobId = 'late', d => d.receipt.confirmationId = 'old',
    d => d.receipt.source.cell = 'other', d => d.current.outputId = 'other',
    d => delete d.receipt.output.resolution, d => d.receipt.output.resolution = '480P',
    d => d.receipt.output.source.sampleId = 'other'
  ]) {
    const copy = structuredClone(data);
    change(copy);
    blocked(copy);
  }
  const out = check(data);
  assert.equal(out.action, 'verified');
  assert.equal(out.nextState.source.sampleId, 'preview');
  assert.equal(out.nextState.output.id, 'final');
  assert.equal(check({...data, state:out.nextState}).action, 'stop');
});

test('SC3 失败保留来源，原确认不可重试', () => {
  const data = pending();
  data.receipt.status = 'failed';
  const out = check(data);
  assert.equal(out.action, 'failed');
  assert.equal(out.nextState.source.sampleId, 'preview');
  assert.equal(check({...data, state:out.nextState}).action, 'stop');
});

test('CLI 只返回离线决策并区分拒绝和解析错误', () => {
  const cli = fileURLToPath(new URL('../scripts/kling-sample.mjs', import.meta.url));
  for (const [input, status] of [[JSON.stringify(upgrade()),0], ['{}',1], ['{',2]]) {
    const run = spawnSync(process.execPath, [cli], {input, encoding:'utf8'});
    assert.equal(run.status, status, run.stderr);
    if (status !== 2) assert.equal(JSON.parse(run.stdout).submitted, false);
  }
});
