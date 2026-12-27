import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createTempEnv, runVs } from './fixtures/helpers.mjs';
import { addOrder, collectOrder, draftAction, readOrders, validateOrderGate } from '../scripts/lib/orders.mjs';

function fixture(t) {
  const { root:dir, cleanup } = createTempEnv();
  t.after(cleanup);
  const { routes } = JSON.parse(readFileSync(new URL('../../../sync/video-routes.json', import.meta.url)));
  const roster = [];
  const digests = ['video-lead','video-make','video-qc-b'].map((model_group, i) => {
    const c = routes.find(r => r.id === model_group).candidates[0];
    const current_route = {model:c.model, harness:c.agentKind, at:c.at, provider_id:c.providerId};
    const session_id = ['boss','maker','checker'][i];
    roster.push({role:['lead','make','qc'][i], session_id, ...current_route});
    return {ok:true, session_id, current_route, managed_by:'model-group', model_group,
      capabilities:[['dispatch','make','av'][i]]};
  });
  const binding = {orderId:'one', owner:'example', connection:'primary', instance:'job',
    capability:'mivo.video.gen', usage:'pilot', version:1};
  const items = [{index:1,bytes:15,sha256:'c'.repeat(64)}, {index:2,bytes:16,sha256:'d'.repeat(64)}];
  const request = {scope:{...binding,items}, shot:'A', step:'video', requestId:'original',
    first:'a'.repeat(64), last:'b'.repeat(64), refs:[], lead:'boss', maker:'maker'};
  const config = {mode:'simulation', ledger:'shared', generated:[request.first,request.last], owner:'example', connection:'primary', roster, orders:[request]};
  const save = () => writeFileSync(join(dir,'film.json'), JSON.stringify({remote:config}));
  save();
  writeFileSync(join(dir,'orders.jsonl'),JSON.stringify({type:'remote-ledger', simulation:true,
    ledger:'shared', owner:'example', connection:'primary'}) + '\n');
  const receive = {ledger:'shared', service:'mivo', entry:'official', connection:'primary', location:'cloud',
    capability:'mivo.video.gen', owner:'example', available:true, instance:'job'};
  const remote = { simulation:true, request, digests, receive, submit:{...receive,actor:'maker',dispatcher:'boss'} };
  const receipts = items.map(({index,bytes,sha256}) => {
    const readback = {ref:'private-' + index, owner:'example', location:'cloud', private:true, bytes, sha256};
    return {...binding, ...readback, service:'mivo', entry:'official', index, readback, expiresAt:100};
  });
  const add = () => addOrder(dir,{orderId:'one', remote},{now:1});
  const collect = (batch, now = 2) => collectOrder(dir,{orderId:'one', remote:{...remote,receipts:batch}}, {now});
  return { dir, config, save, request, remote, receipts, add, collect };
}

test('SC1 换机、换单号、超时重试复用一个请求，保存首尾版本和派工证据', t => {
  const {dir,add,request,remote,save} = fixture(t);
  assert.deepEqual(add(), {ok:true, simulation:true, orderId:'one', submit:false, reused:false});
  const other = createTempEnv();
  t.after(other.cleanup);
  writeFileSync(join(other.root,'film.json'),readFileSync(join(dir,'film.json')));
  assert.throws(() => addOrder(other.root,{orderId:'one',remote}), {ruleCode:'LEDGER_MISMATCH'});
  remote.client = 'replacement';
  assert.equal(add().reused, true);
  request.scope.orderId = 'two';
  save();
  assert.throws(() => addOrder(dir,{orderId:'two',remote}), {ruleCode:'DUPLICATE_REQUEST'});
  const rows = readOrders(dir).slice(1);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].request.first, 'a'.repeat(64));
  assert.equal(rows[0].request.last, 'b'.repeat(64));
  assert.equal(rows[0].request.scope.version, 1);
  assert.deepEqual(rows[0].crew.map(r => r.role), ['lead','make','qc']);
  assert.throws(() => collectOrder(dir,{orderId:'one', files:['personal.mov']}), {ruleCode:'REMOTE_REQUIRED'});
});

test('SC1 暂停拦下生成、渲染及升档，允许迟到补收', t => {
  const {dir,add,collect,receipts,remote} = fixture(t);
  add();
  writeFileSync(join(dir,'pauses.jsonl'),JSON.stringify({action:'pause',by:'test',quote:'stop',at:'2025-01-01T00:00:00Z'}));
  for (const run of [add, () => validateOrderGate(dir,{step:'render'}),
    () => draftAction(dir,'upgrade',{order:'two',remote}), () => draftAction(dir,'upgrade',{order:'two'})])
    assert.throws(run,{ruleCode:'FILM_PAUSED'});
  assert.equal(collect(receipts).ok,true);
});

test('SC2 断网、漏通知、补收和过期刷新均只更新原单，不写媒体文件', t => {
  const {dir,add,collect,receipts:[a,b],remote} = fixture(t);
  add();
  assert.deepEqual(collect([]).blocked,['MISSING:1','MISSING:2']);
  assert.deepEqual(collect([b]).blocked,['MISSING:1']);
  remote.receive.available = false;
  assert.throws(() => collect([a]), {ruleCode:'NO_CLOUD_RECEIVER'});
  remote.receive.available = true;
  assert.equal(add().reused,true);
  assert.equal(collect([a]).ok,true);
  assert.deepEqual(collect([],100).blocked,['EXPIRED:1','EXPIRED:2']);
  assert.equal(collect([a,b].map(r => ({...r,expiresAt:200})),101).ok,true);
  assert.equal(collect([b],102).ok,true);
  assert.equal(readOrders(dir).length,5);
  assert.deepEqual(readdirSync(dir).sort(),['film.json','orders.jsonl','state']);
});

test('SC1/2 错渠道、位置、能力、私照、生产模式或缺回执均不登记', t => {
  const {dir,config,save,request,remote,add} = fixture(t);
  for (const endpoint of [remote.submit,remote.receive]) {
    for (const [key,value] of Object.entries({location:'personal',entry:'local',service:'other',available:false,
      connection:'elsewhere',capability:'other',instance:'new',owner:'someone'})) {
      const old = endpoint[key];
      endpoint[key] = value;
      assert.throws(add, {exitCode:2});
      endpoint[key] = old;
    }
  }
  request.refs = [{kind:'photo',sha256:'e'.repeat(64)}];
  save();
  assert.throws(add,{ruleCode:'EGRESS_DENIED'});
  config.mode = 'production';
  save();
  assert.throws(add,{ruleCode:'NO_CLOUD_RECEIVER'});
  assert.equal(readOrders(dir).length,1);
});

test('SC2 命令行只接受模拟证据，缺件退出 2，拒绝本地回退', t => {
  const {dir,remote,receipts} = fixture(t);
  const file = join(dir,'evidence.json');
  const run = (action, ...extra) => runVs(['order',action,'--film',dir,'--order','one','--json',...extra]);
  writeFileSync(file,JSON.stringify(remote));
  const add = run('add','--remote',file);
  assert.equal(add.status,0,add.stderr);
  assert.equal(JSON.parse(add.stdout).simulation,true);
  assert.equal(run('collect','--file','clip.mov').status,2);
  assert.equal(run('collect','--remote',file,'--file','clip.mov').status,2);
  for (const [receipt,status] of [[receipts[1],2],[receipts[0],0]]) {
    writeFileSync(file,JSON.stringify({...remote, receipts:[{...receipt,expiresAt:4102444800000}]}));
    const result = run('collect','--remote',file);
    assert.equal(result.status,status,result.stderr);
    assert.equal(JSON.parse(result.stdout).submit,false);
  }
});

test('SC1 同一账本绑定原版确认卡，缺确认、错卡、换版和重复升档不新增订单', t => {
  const {dir,add,collect,receipts,remote,config,save,request} = fixture(t);
  add();
  collect(receipts);
  const next = {...request, step:'upgrade', requestId:'second', draft:'one',
    scope:{...request.scope, instance:'high', orderId:'two'}};
  config.orders.push(next);
  config.card = {id:'preview',scope:request.scope};
  save();
  const upgrade = () => draftAction(dir,'upgrade',{order:'two',remote:{...remote,request:next,
    submit:{...remote.submit,instance:'high'}, receive:{...remote.receive,instance:'high'}}},5);
  const reply = card => draftAction(dir,'reply',{order:'one',remote:{...remote,
    reply:{role:'user',card,messageId:'answer',decision:'通过'}}},4);
  assert.throws(upgrade,{ruleCode:'UNCONFIRMED_DRAFT'});
  assert.throws(() => reply('old'),{ruleCode:'UNCONFIRMED_DRAFT'});
  reply('preview');
  config.card.scope = {...request.scope,version:2};
  save();
  assert.throws(upgrade,{ruleCode:'UNCONFIRMED_DRAFT'});
  config.card.scope = request.scope;
  save();
  assert.equal(upgrade().reused,false);
  assert.equal(upgrade().reused,true);
  assert.equal(readOrders(dir).length,5);
});

test('换目录后暂停补收、回切和重放均只保留原请求，错片不写', async t => {
  const {replayFilmReceipts} = await import('../scripts/lib/orders.mjs');
  const {dir,add,receipts,remote,config} = fixture(t);
  const other = createTempEnv();
  t.after(other.cleanup);
  const film = {codename:'pilot',remote:config};
  writeFileSync(join(dir,'film.json'), JSON.stringify(film));
  add();
  for (const name of ['film.json','orders.jsonl'])
    writeFileSync(join(other.root,name),readFileSync(join(dir,name)));
  writeFileSync(join(other.root,'pauses.jsonl'),JSON.stringify({action:'pause',by:'test',quote:'stop',at:'2025-01-01T00:00:00Z'}));
  const receive = batch => collectOrder(other.root,{orderId:'one',remote:{...remote,receipts:batch}},{now:2});
  assert.equal(receive([receipts[1]]).submit,false);
  assert.equal(receive([receipts[0]]).ok,true);
  assert.equal(replayFilmReceipts(other.root,dir).appended,2);
  assert.equal(replayFilmReceipts(other.root,dir).appended,0);
  assert.deepEqual(readOrders(dir).at(-1).receipts,receipts);
  assert.throws(add,{ruleCode:'FILM_PAUSED'});
  writeFileSync(join(other.root,'film.json'),JSON.stringify({...film,codename:'other'}));
  assert.throws(() => receive(receipts.map(r => ({...r,expiresAt:200}))), {ruleCode:'FILM_MAPPING_CONFLICT'});
  assert.deepEqual(readOrders(dir),readOrders(other.root));
});
