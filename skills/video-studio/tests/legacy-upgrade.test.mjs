import test from 'node:test';
import assert from 'node:assert/strict';
import {cpSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {appendOrderRecord, draftAction, failOrder} from '../scripts/lib/orders.mjs';
import {sha256File} from '../scripts/lib/film.mjs';
import {spawnSync} from 'node:child_process';
import {collectFilmSnapshot} from '../scripts/vs-reconcile.mjs';
import {createTempEnv, FIXTURES_DIR, SKILL_ROOT} from './fixtures/helpers.mjs';
import {createTestSigningEnv, grantSignedBudget} from './fixtures/approvals/signing-helpers.mjs';

function fixture(t, split = false, owner) {
  const tmp = createTempEnv('legacy-upgrade-');
  t.after(() => tmp.cleanup());
  const dir = join(tmp.root,'film');
  cpSync(join(FIXTURES_DIR,'film-sample'),dir,{recursive:true});
  const signing = createTestSigningEnv(tmp.root,tmp.env);
  const opts = {env:signing.envVerify,pubPath:signing.pubPath};
  const now = Date.now();
  const cards = [];
  const ledger = join(dir,'orders.jsonl');
  const manifest = join(dir,'cards.json');
  for (let i=1;i<=5;i++) {
    const shot = 'S0'+i;
    const video = i+'.mp4';
    writeFileSync(join(dir,video),'video '+i);
    const mivo_drafts = [];
    for (const id of split && i===1 ? ['1','6'] : [String(i)]) {
      const order_id = id==='1' ? 'p1' : 'd'+id;
      appendOrderRecord(dir,{type:'order',order_id,shot,owner,step:'video',service:'mivo',duration_sec:1,
        video_model:'minimax-h3',input_sha:'input'+id,created_at:new Date(now-5000).toISOString(),
        ...(id==='1'?{}:{phase:'draft',segment:String(i)})});
      appendOrderRecord(dir,{type:'collect',shot,order_id,files:[{path:video,sha256:sha256File(join(dir,video))}],
        ...(id==='1'?{}:{platform_order_id:'p'+id})});
      mivo_drafts.push({message_id:'p'+id,source_draft:video});
    }
    cards.push({video,sha256:sha256File(join(dir,video)),segment:String(i),shots:[shot],items:[{shot,mivo_drafts}]});
  }
  const act = (action,args) => draftAction(dir,action,args,now,opts);
  const register = (sha) => {
    writeFileSync(manifest,JSON.stringify({cards}));
    return act('legacy-preview',{manifest,'manifest-sha':sha ?? sha256File(manifest)});
  };
  const reply = (i,override={}) => {
    const card = cards[i].sha256.slice(0,12);
    return act('reply',{reply:{role:'user',segment:String(i+1),card,message_id:'msg',sent_at:new Date(now-1000).toISOString(),
      text:'通过 '+card,decision:'通过',...override}});
  };
  const upgrade = (draft,order='up-'+draft) => act('upgrade',{draft,order});
  const budget = () => grantSignedBudget(dir,signing,{videoModel:'minimax-h3',videos:30,videoSec:100});
  return {dir,signing,now,opts,ledger,manifest,cards,register,reply,upgrade,budget};
}

test('换导演后升档只追加现任导演的订单，对账交给现任导演收取', t => {
  const f = fixture(t, false, 'former-director');
  const filmPath = join(f.dir, 'film.json');
  const film = JSON.parse(readFileSync(filmPath, 'utf8'));
  film.director_session = 'current-director';
  writeFileSync(filmPath, JSON.stringify(film));
  writeFileSync(join(f.dir, 'workers.jsonl'), JSON.stringify({
    type:'worker', role:'lead', session_id:film.director_session, model_group:'video-lead',
    managed_by:'model-group', film:film.codename, recorded_at:new Date(f.now).toISOString(),
  }) + '\n');
  f.budget();
  f.register();
  const upgrade = () => f.signing.runVs(['order','upgrade','--film',f.dir,'--draft','p1',
    '--order','up-p1','--min-free-bytes','1','--json']);
  const unsigned = readFileSync(f.ledger);
  const denied = upgrade();
  assert.equal(denied.status, 2, denied.stdout + denied.stderr);
  assert.match(denied.stdout + denied.stderr, /通过/);
  assert.deepEqual(readFileSync(f.ledger), unsigned);

  f.reply(0);
  const before = readFileSync(f.ledger);
  const result = upgrade();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const after = readFileSync(f.ledger);
  assert.deepEqual(after.subarray(0, before.length), before);
  const order = JSON.parse(after.subarray(before.length).toString());
  assert.equal(order.owner, film.director_session);
  const snapshot = collectFilmSnapshot(f.dir);
  assert.equal(snapshot.orders.find(row => row.order_id === 'p1').owner, 'former-director');
  const replay = join(f.dir, 'replay.json');
  writeFileSync(replay, JSON.stringify({films:[snapshot]}));
  const at = new Date(Date.parse(order.created_at) + 3600000).toISOString();
  const run = spawnSync(process.execPath, [join(SKILL_ROOT,'scripts','vs-reconcile.mjs'),
    '--replay',replay,'--at',at,'--director-device','test-device'], {encoding:'utf8', env:f.opts.env});
  assert.equal(run.status, 0, run.stderr);
  const {due} = JSON.parse(run.stdout);
  assert.equal(due.find(a => a.action === 'collect' && a.subject === 'up-p1')?.target, film.director_session);
  assert.ok(!due.some(a => a.rule === 'worker_unregistered'));
});

test('SC1 五段从命令行登记，原消息逐段绑定，升档保留输入和平台号',t => {
  const f = fixture(t);
  f.budget();
  writeFileSync(f.manifest,JSON.stringify({cards:f.cards}));
  const result = f.signing.runVs(['order','legacy-preview','--film',f.dir,'--manifest',f.manifest,
    '--manifest-sha',sha256File(f.manifest),'--json'],f.signing.envVerify);
  assert.equal(result.status,0,result.stdout+result.stderr);
  assert.equal(JSON.parse(result.stdout).cards.length,5);
  const text = '通过 '+f.cards.map(c=>c.sha256.slice(0,12)).join(' ');
  for(let i=0;i<5;i++) f.reply(i,{text});
  for(const [i,draft] of ['p1','d2','d3','d4','d5'].entries()) {
    const {order,payload} = f.upgrade(draft);
    assert.deepEqual(payload,{draft_id:draft,platform_draft_id:'p'+(i+1),resolution:'1080p',draft:false});
    assert.equal(order.card,f.cards[i].sha256.slice(0,12));
    assert.equal(order.input_sha,'input'+(i+1));
    assert.equal(order.platform_draft_id,payload.platform_draft_id);
  }
});

test('SC2 最后一段校验失败也不写入前四段',t=>{
  const f = fixture(t);
  const last = f.cards[4], item = last.items[0], draft = item.mivo_drafts[0];
  const reject = (reason,sha) => {
    const before = readFileSync(f.ledger);
    assert.throws(()=>f.register(sha),reason);
    assert.deepEqual(readFileSync(f.ledger),before);
  };
  reject(/清单指纹/,'0'.repeat(64));
  const hash = last.sha256;
  last.sha256 = '0'.repeat(64);
  reject(/视频指纹/);
  last.sha256 = hash;
  draft.message_id = 'absent';
  reject(/唯一/);
  draft.message_id = 'p5';
  draft.expires_utc = '2001-01-01T00:00:00Z';
  reject(/过期/);
  delete draft.expires_utc;
  item.mivo_drafts.push(draft);
  reject(/重复/);
  item.mivo_drafts.pop();
  appendOrderRecord(f.dir,{type:'collect',order_id:'other',platform_order_id:'p5'});
  reject(/唯一/);
  mkdirSync(join(f.dir,'board'));
  writeFileSync(join(f.dir,'board','approved.json'),'{}');
  reject(/定稿分镜/);
});

test('SC3 无本人带卡号的通过回复不能升档，要改须点名且不可覆盖',t=>{
  const f = fixture(t);
  f.register();
  for(const [override,reason] of [[{text:'通过'},/卡号/],[{role:'assistant'},/确认卡/],[{decision:'要改'},/点名/]]) {
    assert.throws(()=>f.reply(0,override),reason);
    assert.throws(()=>f.upgrade('p1'),/通过/);
  }
  f.reply(0,{decision:'要改',redo:['S01'],text:'要改 S01 '+f.cards[0].sha256.slice(0,12)});
  assert.throws(()=>f.reply(0),/重复/);
  assert.throws(()=>f.upgrade('p1'),/通过/);
});

for(const [name,count,second] of [['未签',0],['不足',1,'p6'],['错号',2,'other'],['通过',2,'p6']]) {
  test('SC4 拼接双草稿的第二次签批 '+name,t=>{
    const f = fixture(t,true);
    f.budget();
    if(count) {
      const packDir = join(f.dir,'limits');
      mkdirSync(packDir);
      writeFileSync(join(packDir,'scope.json'),JSON.stringify({version:1,upgrade_slot_adjustments:{
        adjustments:[{shot:'S01',upgrades_after:count,drafts:[{message_id:'p1'},{message_id:second}]}]}}));
      grantSignedBudget(f.dir,f.signing,{gate:'scope',packDir,images:null,videos:null,videoSec:null});
    }
    f.register();
    f.reply(0);
    assert.equal(f.upgrade('p1').payload.platform_draft_id,'p1');
    assert.throws(()=>f.upgrade('p1','again'),/重复/);
    if(name==='通过') {
      assert.equal(f.upgrade('d6').payload.platform_draft_id,'p6');
      failOrder(f.dir, {orderId:'up-d6'});
      assert.equal(f.upgrade('d6','retry').payload.platform_draft_id,'p6');
      rejectUnchanged(f, () => f.upgrade('d6','third'), /已升档/);
      rejectUnchanged(f, () => f.upgrade('p1','fourth'), /已升档/);
    }
    else assert.throws(()=>f.upgrade('d6'),count?/签批/:/批准/);
  });
}

function rejectUnchanged(f, action, reason) {
  const before = readFileSync(f.ledger);
  assert.throws(action, reason);
  assert.deepEqual(readFileSync(f.ledger), before);
}

test('旧片失败未收取可重试，不多占一次，过期后仍拒绝', t => {
  const f = fixture(t);
  f.budget();
  f.register();
  f.reply(0);
  f.upgrade('p1', 'first');
  failOrder(f.dir, {orderId:'first'});
  rejectUnchanged(f, () => draftAction(f.dir, 'upgrade', {draft:'p1', order:'late'},
    f.now + 15 * 86400000, f.opts), /过期/);
  assert.deepEqual(f.upgrade('p1', 'retry').payload,
    {draft_id:'p1', platform_draft_id:'p1', resolution:'1080p', draft:false});
  rejectUnchanged(f, () => f.upgrade('p1', 'third'), /已升档/);
});

test('旧片在途、已收取或失败后迟到的回执都阻止重投', t => {
  const f = fixture(t);
  f.budget();
  f.register();
  f.reply(1);
  f.upgrade('d2', 'paid');
  const retry = () => f.upgrade('d2', 'retry');
  rejectUnchanged(f, retry, /已升档/);
  appendOrderRecord(f.dir, {type:'collect', order_id:'paid'});
  rejectUnchanged(f, retry, /已升档/);
  f.reply(2);
  f.upgrade('d3', 'delayed');
  failOrder(f.dir, {orderId:'delayed'});
  appendOrderRecord(f.dir, {type:'collect', order_id:'delayed'});
  rejectUnchanged(f, () => f.upgrade('d3', 'retry'), /已升档/);
});
