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

test('#1045 SC1 本段已登记制作会话可发起升档并记为 owner，别段、未登记、停用或非制作会话被拒，主控照旧可以', t => {
  const f = fixture(t, false, 'former-director');
  const filmPath = join(f.dir, 'film.json');
  const film = JSON.parse(readFileSync(filmPath, 'utf8'));
  film.director_session = 'current-director';
  writeFileSync(filmPath, JSON.stringify(film));

  // shots.json 中给 S03 登记归属制作会话（测试 workers.jsonl 未写 segment 时从 shots.json 核实）
  const shotsPath = join(f.dir, 'shots.json');
  const shotsDoc = JSON.parse(readFileSync(shotsPath, 'utf8'));
  shotsDoc.shots.push(
    { id: 'S01', duration_sec: 1, mode: 'A', owner: '' },
    { id: 'S02', duration_sec: 1, mode: 'A', owner: '' },
    { id: 'S03', duration_sec: 1, mode: 'A', owner: 'sess-seg-3' },
    { id: 'S04', duration_sec: 1, mode: 'A', owner: '' },
    { id: 'S05', duration_sec: 1, mode: 'A', owner: '' },
  );
  writeFileSync(shotsPath, JSON.stringify(shotsDoc));

  const recordedAt = new Date(f.now).toISOString();
  const workerRows = [
    { type: 'worker', role: 'lead', session_id: 'current-director', model_group: 'video-lead', managed_by: 'model-group', film: film.codename, recorded_at: recordedAt },
    { type: 'worker', role: 'make', session_id: 'sess-seg-1', segment: '1', model_group: 'video-make', managed_by: 'model-group', film: film.codename, recorded_at: recordedAt },
    { type: 'worker', role: 'make', session_id: 'sess-seg-2', device: 'dev-b', segment: '2', model_group: 'video-make', managed_by: 'model-group', film: film.codename, recorded_at: recordedAt },
    { type: 'worker', role: 'make', session_id: 'sess-seg-1-old', segment: '1', model_group: 'video-make', managed_by: 'model-group', film: film.codename, recorded_at: recordedAt },
    { type: 'worker', role: 'make', session_id: 'sess-seg-1-old', status: 'archived', model_group: 'video-make', managed_by: 'model-group', film: film.codename, recorded_at: recordedAt },
    { type: 'worker', role: 'qc', session_id: 'sess-qc-1', segment: '1', model_group: 'video-qc-b', managed_by: 'model-group', film: film.codename, recorded_at: recordedAt },
    { type: 'worker', role: 'make', session_id: 'sess-seg-3', model_group: 'video-make', managed_by: 'model-group', film: film.codename, recorded_at: recordedAt },
  ];
  writeFileSync(join(f.dir, 'workers.jsonl'), workerRows.map(r => JSON.stringify(r)).join('\n') + '\n');

  f.budget();
  f.register();
  for (let i = 0; i < 5; i += 1) f.reply(i);

  const cliUpgrade = (draft, order, owner) => f.signing.runVs([
    'order', 'upgrade', '--film', f.dir, '--draft', draft, '--order', order,
    ...(owner !== undefined ? ['--owner', owner] : []),
    '--min-free-bytes', '1', '--json',
  ]);

  const expectDenied = (draft, order, owner, pattern) => {
    const before = readFileSync(f.ledger);
    const res = cliUpgrade(draft, order, owner);
    assert.equal(res.status, 2, `expected exit 2 for owner=${owner}: ${res.stdout} ${res.stderr}`);
    assert.match(res.stdout + res.stderr, pattern);
    assert.deepEqual(readFileSync(f.ledger), before);
  };

  // 别段制作会话、未登记会话、已停用会话、非制作角色、旧导演、错设备前缀、伪造主控/制作设备前缀、空 owner 全部拒收
  expectDenied('p1', 'bad-cross-seg', 'dev-b::sess-seg-2', /属于分段 2/);
  expectDenied('p1', 'bad-unreg', 'sess-unregistered', /未在 workers\.jsonl 登记/);
  expectDenied('p1', 'bad-archived', 'sess-seg-1-old', /已停用/);
  expectDenied('p1', 'bad-qc', 'sess-qc-1', /不是有效制作会话/);
  expectDenied('p1', 'bad-former', 'former-director', /未在 workers\.jsonl 登记/);
  expectDenied('d2', 'bad-device', 'dev-wrong::sess-seg-2', /未在 workers\.jsonl 登记/);
  expectDenied('p1', 'bad-fake-maker-dev', 'other-device::sess-seg-1', /设备前缀/);
  expectDenied('d4', 'bad-fake-lead-dev', 'other-device::current-director', /设备前缀/);
  expectDenied('d4', 'bad-no-scope', 'sess-seg-3', /无法从片子目录核实/);
  expectDenied('p1', 'bad-empty', '   ', /不能为空/);

  // 1. 本段已登记制作会话（workers.jsonl 带 segment）发起成功，owner 为该会话
  const r1 = cliUpgrade('p1', 'up-p1', 'sess-seg-1');
  assert.equal(r1.status, 0, r1.stdout + r1.stderr);
  const up1 = JSON.parse(r1.stdout).order;
  assert.equal(up1.owner, 'sess-seg-1');
  assert.equal(up1.phase, 'upgrade');

  // 2. workers.jsonl 已记 device=dev-b 时，传裸号 sess-seg-2 仍规范化补回 dev-b::sess-seg-2，防止对账叫醒错电脑
  const r2 = cliUpgrade('d2', 'up-d2', 'sess-seg-2');
  assert.equal(r2.status, 0, r2.stdout + r2.stderr);
  assert.equal(JSON.parse(r2.stdout).order.owner, 'dev-b::sess-seg-2');

  // 3. workers.jsonl 未写 segment 时，凭 shots.json 的镜头 owner 核实成功
  const r3 = cliUpgrade('d3', 'up-d3', 'sess-seg-3');
  assert.equal(r3.status, 0, r3.stdout + r3.stderr);
  assert.equal(JSON.parse(r3.stdout).order.owner, 'sess-seg-3');

  // 4. 主控显式传 --owner 照旧可以
  const r4 = cliUpgrade('d4', 'up-d4', 'current-director');
  assert.equal(r4.status, 0, r4.stdout + r4.stderr);
  assert.equal(JSON.parse(r4.stdout).order.owner, 'current-director');

  // 5. 主控省略 --owner 照旧可以，owner 默认记为现任主控
  const r5 = cliUpgrade('d5', 'up-d5');
  assert.equal(r5.status, 0, r5.stdout + r5.stderr);
  assert.equal(JSON.parse(r5.stdout).order.owner, 'current-director');

  // 6. 视频对账按各自升档单 owner 叫醒收取，不报 worker_unregistered
  const snapshot = collectFilmSnapshot(f.dir);
  const replay = join(f.dir, 'replay-seg.json');
  writeFileSync(replay, JSON.stringify({ films: [snapshot] }));
  const at = new Date(Date.parse(up1.created_at) + 3600000).toISOString();
  const rec = spawnSync(process.execPath, [
    join(SKILL_ROOT, 'scripts', 'vs-reconcile.mjs'),
    '--replay', replay, '--at', at, '--director-device', 'dev-lead',
  ], { encoding: 'utf8', env: f.opts.env });
  assert.equal(rec.status, 0, rec.stderr);
  const { due } = JSON.parse(rec.stdout);
  const bySubject = id => due.find(a => a.action === 'collect' && a.subject === id);
  assert.equal(bySubject('up-p1')?.target, 'sess-seg-1');
  assert.equal(bySubject('up-p1')?.role, 'owner');
  assert.equal(bySubject('up-d2')?.target, 'sess-seg-2');
  assert.equal(bySubject('up-d2')?.target_device, 'dev-b');
  assert.equal(bySubject('up-d3')?.target, 'sess-seg-3');
  assert.equal(bySubject('up-d4')?.target, 'current-director');
  assert.equal(bySubject('up-d5')?.target, 'current-director');
  assert.ok(!due.some(a => a.rule === 'worker_unregistered'));
});

test('#1045 SC3 order remind 按升档单 owner 列出叫醒对象，不再一律给主控', t => {
  const f = fixture(t, false, 'former-director');
  const filmPath = join(f.dir, 'film.json');
  const film = JSON.parse(readFileSync(filmPath, 'utf8'));
  film.director_session = 'current-director';
  writeFileSync(filmPath, JSON.stringify(film));

  const recordedAt = new Date(f.now).toISOString();
  writeFileSync(join(f.dir, 'workers.jsonl'), [
    { type: 'worker', role: 'lead', session_id: 'current-director', model_group: 'video-lead', managed_by: 'model-group', film: film.codename, recorded_at: recordedAt },
    { type: 'worker', role: 'make', session_id: 'sess-seg-1', segment: '1', model_group: 'video-make', managed_by: 'model-group', film: film.codename, recorded_at: recordedAt },
    { type: 'worker', role: 'make', session_id: 'sess-seg-2', segment: '2', model_group: 'video-make', managed_by: 'model-group', film: film.codename, recorded_at: recordedAt },
    { type: 'worker', role: 'make', session_id: 'sess-seg-4', segment: '4', model_group: 'video-make', managed_by: 'model-group', film: film.codename, recorded_at: recordedAt },
    { type: 'worker', role: 'make', session_id: 'sess-seg-5', segment: '5', model_group: 'video-make', managed_by: 'model-group', film: film.codename, recorded_at: recordedAt },
  ].map(r => JSON.stringify(r)).join('\n') + '\n');

  f.budget();
  f.register();
  for (let i = 0; i < 4; i += 1) f.reply(i);

  // 第 1、2、4 段由制作会话升档，第 3 段由主控升档；第 4 段已收取；另补一条缺 owner 的历史升档单验证回退主控
  draftAction(f.dir, 'upgrade', { draft: 'p1', order: 'up-p1', owner: 'sess-seg-1' }, f.now, f.opts);
  draftAction(f.dir, 'upgrade', { draft: 'd2', order: 'up-d2', owner: 'sess-seg-2' }, f.now, f.opts);
  draftAction(f.dir, 'upgrade', { draft: 'd3', order: 'up-d3' }, f.now, f.opts);
  draftAction(f.dir, 'upgrade', { draft: 'd4', order: 'up-d4', owner: 'sess-seg-4' }, f.now, f.opts);
  appendOrderRecord(f.dir, { type: 'collect', order_id: 'up-d4', shot: 'S04' });
  appendOrderRecord(f.dir, {
    type: 'order', order_id: 'up-legacy-empty-owner', phase: 'upgrade', resolution: '1080p',
    shot: 'S99', draft_id: 'legacy-d99', owner: '', created_at: new Date(f.now).toISOString(),
  });

  // 未到期（10 分钟）不提醒
  const tooEarly = f.now + 10 * 60000;
  assert.deepEqual(draftAction(f.dir, 'remind', {}, tooEarly, f.opts), { ok: true, reminders: [], targets: [] });
  assert.equal(draftAction(f.dir, 'remind', { draft: 'p1' }, tooEarly, f.opts), null);
  assert.equal(draftAction(f.dir, 'remind', { order: 'up-p1' }, tooEarly, f.opts), null);

  // 到期后（25 分钟）整片 order remind 只读列出各升档单 owner，不修改账本
  const dueNow = f.now + 25 * 60000;
  const beforeList = readFileSync(f.ledger);
  const summary = draftAction(f.dir, 'remind', {}, dueNow, f.opts);
  assert.deepEqual(readFileSync(f.ledger), beforeList);
  assert.equal(summary.ok, true);
  assert.deepEqual(
    summary.reminders.map(r => [r.order_id, r.owner, r.target, r.role]).sort(),
    [
      ['up-d2', 'sess-seg-2', 'sess-seg-2', 'owner'],
      ['up-d3', 'current-director', 'current-director', 'director'],
      ['up-legacy-empty-owner', 'current-director', 'current-director', 'director'],
      ['up-p1', 'sess-seg-1', 'sess-seg-1', 'owner'],
    ],
  );
  assert.deepEqual(summary.targets, [
    { owner: 'current-director', target: 'current-director', role: 'director', orders: ['up-d3', 'up-legacy-empty-owner'], shots: ['S03', 'S99'] },
    { owner: 'sess-seg-1', target: 'sess-seg-1', role: 'owner', orders: ['up-p1'], shots: ['S01'] },
    { owner: 'sess-seg-2', target: 'sess-seg-2', role: 'owner', orders: ['up-d2'], shots: ['S02'] },
  ]);

  // 单草稿 order remind --draft 对在途升档单按升档单 owner 记提醒，重复调用幂等返回 null
  const rDraft = draftAction(f.dir, 'remind', { draft: 'p1' }, dueNow, f.opts);
  assert.equal(rDraft.kind, 'upgrade_collect');
  assert.equal(rDraft.order_id, 'up-p1');
  assert.equal(rDraft.owner, 'sess-seg-1');
  assert.equal(rDraft.target, 'sess-seg-1');
  assert.equal(rDraft.role, 'owner');
  assert.equal(draftAction(f.dir, 'remind', { draft: 'p1' }, dueNow + 60000, f.opts), null);

  // 单升档单 order remind --order 按升档单 owner 记提醒
  const rOrder = draftAction(f.dir, 'remind', { order: 'up-d2' }, dueNow, f.opts);
  assert.equal(rOrder.kind, 'upgrade_collect');
  assert.equal(rOrder.order_id, 'up-d2');
  assert.equal(rOrder.owner, 'sess-seg-2');
  assert.equal(rOrder.target, 'sess-seg-2');
  assert.equal(rOrder.role, 'owner');
  assert.equal(draftAction(f.dir, 'remind', { order: 'up-d2' }, dueNow + 60000, f.opts), null);

  // 已收取的升档单不再提醒
  assert.equal(draftAction(f.dir, 'remind', { draft: 'd4' }, dueNow, f.opts), null);
  assert.equal(draftAction(f.dir, 'remind', { order: 'up-d4' }, dueNow, f.opts), null);

  // 未升档的第 5 段草稿在到期提醒时优先指向本段已登记制作会话
  const rPre = draftAction(f.dir, 'remind', { draft: 'd5' }, f.now + 10 * 86400000, f.opts);
  assert.equal(rPre.draft_id, 'd5');
  assert.equal(rPre.owner, 'sess-seg-5');
  assert.equal(rPre.target, 'sess-seg-5');
  assert.equal(rPre.role, 'owner');

  // CLI order remind --film 不传 --draft/--order 可直接执行，同传 --draft 和 --order 被拒
  const cliList = f.signing.runVs(['order', 'remind', '--film', f.dir, '--json']);
  assert.equal(cliList.status, 0, cliList.stdout + cliList.stderr);
  assert.equal(JSON.parse(cliList.stdout).ok, true);
  const cliBoth = f.signing.runVs(['order', 'remind', '--film', f.dir, '--draft', 'p1', '--order', 'up-p1']);
  assert.equal(cliBoth.status, 2);
  assert.match(cliBoth.stdout + cliBoth.stderr, /不能同时传/);
});

test('#1045 预审回归：镜头换人后草稿到期提醒发给新归属制作会话而非前任，并保留登记设备前缀', t => {
  const f = fixture(t, false, 'maker-old');
  const filmPath = join(f.dir, 'film.json');
  const film = JSON.parse(readFileSync(filmPath, 'utf8'));
  film.director_session = 'current-director';
  writeFileSync(filmPath, JSON.stringify(film));

  const shotsPath = join(f.dir, 'shots.json');
  const shotsDoc = JSON.parse(readFileSync(shotsPath, 'utf8'));
  shotsDoc.shots.push({ id: 'S05', duration_sec: 1, mode: 'A', owner: 'maker-new' });
  writeFileSync(shotsPath, JSON.stringify(shotsDoc));

  const recordedAt = new Date(f.now).toISOString();
  writeFileSync(join(f.dir, 'workers.jsonl'), [
    { type: 'worker', role: 'lead', session_id: 'current-director', model_group: 'video-lead', managed_by: 'model-group', film: film.codename, recorded_at: recordedAt },
    { type: 'worker', role: 'make', session_id: 'maker-old', model_group: 'video-make', managed_by: 'model-group', film: film.codename, recorded_at: recordedAt },
    { type: 'worker', role: 'make', session_id: 'maker-new', device: 'dev-make', model_group: 'video-make', managed_by: 'model-group', film: film.codename, recorded_at: recordedAt },
  ].map(r => JSON.stringify(r)).join('\n') + '\n');

  f.budget();
  f.register();
  f.reply(4);

  // 前任 maker-old 无权升档，新归属 maker-new 可升档
  rejectUnchanged(f, () => draftAction(f.dir, 'upgrade', { draft: 'd5', order: 'up-old', owner: 'maker-old' }, f.now, f.opts), /不是镜头 S05/);
  const rPre = draftAction(f.dir, 'remind', { draft: 'd5' }, f.now + 10 * 86400000, f.opts);
  assert.equal(rPre.draft_id, 'd5');
  assert.equal(rPre.owner, 'dev-make::maker-new');
  assert.equal(rPre.target, 'dev-make::maker-new');
  assert.equal(rPre.role, 'owner');
  const upNew = draftAction(f.dir, 'upgrade', { draft: 'd5', order: 'up-new', owner: 'maker-new' }, f.now + 10 * 86400000, f.opts);
  assert.equal(upNew.order.owner, 'dev-make::maker-new');
});

test('#1045 预审 R2 回归：workers 仅记裸号而 shots.owner 带设备时保留该设备，且显式 segment 优先于残留 shots.owner', t => {
  const f = fixture(t, false, 'former-director');
  const filmPath = join(f.dir, 'film.json');
  const film = JSON.parse(readFileSync(filmPath, 'utf8'));
  film.director_session = 'current-director';
  writeFileSync(filmPath, JSON.stringify(film));

  const shotsPath = join(f.dir, 'shots.json');
  const shotsDoc = JSON.parse(readFileSync(shotsPath, 'utf8'));
  shotsDoc.shots.push(
    { id: 'S03', duration_sec: 1, mode: 'A', owner: 'dev-other::maker-bare' },
    { id: 'S04', duration_sec: 1, mode: 'A', owner: 'dev-other::maker-bare-2' },
    { id: 'S05', duration_sec: 1, mode: 'A', owner: 'maker-stale' },
  );
  writeFileSync(shotsPath, JSON.stringify(shotsDoc));

  const recordedAt = new Date(f.now).toISOString();
  writeFileSync(join(f.dir, 'workers.jsonl'), [
    { type: 'worker', role: 'lead', session_id: 'current-director', model_group: 'video-lead', managed_by: 'model-group', film: film.codename, recorded_at: recordedAt },
    { type: 'worker', role: 'make', session_id: 'maker-bare', model_group: 'video-make', managed_by: 'model-group', film: film.codename, recorded_at: recordedAt },
    { type: 'worker', role: 'make', session_id: 'maker-bare-2', model_group: 'video-make', managed_by: 'model-group', film: film.codename, recorded_at: recordedAt },
    { type: 'worker', role: 'make', session_id: 'maker-stale', model_group: 'video-make', managed_by: 'model-group', film: film.codename, recorded_at: recordedAt },
    { type: 'worker', role: 'make', session_id: 'maker-explicit-seg5', device: 'dev-seg5', segment: '5', model_group: 'video-make', managed_by: 'model-group', film: film.codename, recorded_at: recordedAt },
  ].map(r => JSON.stringify(r)).join('\n') + '\n');

  f.budget();
  f.register();
  f.reply(2);
  f.reply(3);
  f.reply(4);

  // 1. workers.jsonl 无 device 而 shots.owner 带 dev-other::：错设备拒收，完整地址与裸号均保留 dev-other::
  rejectUnchanged(f, () => draftAction(f.dir, 'upgrade', { draft: 'd3', order: 'up-bad-dev', owner: 'dev-wrong::maker-bare' }, f.now, f.opts), /不是镜头 S03/);
  const r3Pre = draftAction(f.dir, 'remind', { draft: 'd3' }, f.now + 10 * 86400000, f.opts);
  assert.equal(r3Pre.owner, 'dev-other::maker-bare');
  assert.equal(r3Pre.target, 'dev-other::maker-bare');
  const up3 = draftAction(f.dir, 'upgrade', { draft: 'd3', order: 'up-d3', owner: 'dev-other::maker-bare' }, f.now + 10 * 86400000, f.opts);
  assert.equal(up3.order.owner, 'dev-other::maker-bare');
  const up4 = draftAction(f.dir, 'upgrade', { draft: 'd4', order: 'up-d4', owner: 'maker-bare-2' }, f.now + 10 * 86400000, f.opts);
  assert.equal(up4.order.owner, 'dev-other::maker-bare-2');

  // 对账叫醒 dev-other 而非主控电脑 dev-lead
  const snapshot = collectFilmSnapshot(f.dir);
  const replay = join(f.dir, 'replay-r2.json');
  writeFileSync(replay, JSON.stringify({ films: [snapshot] }));
  const at = new Date(Date.parse(up3.order.created_at) + 3600000).toISOString();
  const rec = spawnSync(process.execPath, [
    join(SKILL_ROOT, 'scripts', 'vs-reconcile.mjs'),
    '--replay', replay, '--at', at, '--director-device', 'dev-lead',
  ], { encoding: 'utf8', env: f.opts.env });
  assert.equal(rec.status, 0, rec.stderr);
  const { due } = JSON.parse(rec.stdout);
  assert.equal(due.find(a => a.action === 'collect' && a.subject === 'up-d3')?.target_device, 'dev-other');
  assert.equal(due.find(a => a.action === 'collect' && a.subject === 'up-d4')?.target_device, 'dev-other');

  // 2. workers.jsonl 显式声明 segment=5 的活跃制作会话优先于残留的 shots.owner=maker-stale：
  // 提醒归显式负责人，残留旧 owner 不能抢先升档，显式负责人升档成功并记入 dev-seg5::maker-explicit-seg5
  const r5Pre = draftAction(f.dir, 'remind', { draft: 'd5' }, f.now + 10 * 86400000, f.opts);
  assert.equal(r5Pre.owner, 'dev-seg5::maker-explicit-seg5');
  assert.equal(r5Pre.target, 'dev-seg5::maker-explicit-seg5');
  rejectUnchanged(f, () => draftAction(f.dir, 'upgrade', { draft: 'd5', order: 'up-stale', owner: 'maker-stale' }, f.now + 10 * 86400000, f.opts), /显式指派/);
  const up5 = draftAction(f.dir, 'upgrade', { draft: 'd5', order: 'up-d5', owner: 'maker-explicit-seg5' }, f.now + 10 * 86400000, f.opts);
  assert.equal(up5.order.owner, 'dev-seg5::maker-explicit-seg5');
});
