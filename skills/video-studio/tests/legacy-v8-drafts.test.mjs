import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { createTempEnv } from './fixtures/helpers.mjs';
import { skipIfCiMissingFfmpeg } from './fixtures/qc/make-fixtures.mjs';
import { buildLegacyV8Fixture } from './fixtures/legacy-v8/build.mjs';
import { runStep } from './fixtures/legacy-v8/harness.mjs';
import { readShots, sha256File } from '../scripts/lib/film.mjs';
import { draftAction, readOrders, appendOrderRecord } from '../scripts/lib/orders.mjs';
import { appendRenderRecord, sceneSourceSha256 } from '../scripts/lib/render-record.mjs';

const day = 86400000;
const iso = time => new Date(time).toISOString();

function recordCurrentRender(dir, spec, render) {
  const shot = spec.id;
  const scene = join(dir, 'shots', shot, 'scene');
  const entry = join(scene, 'scene.js');
  mkdirSync(scene, { recursive: true });
  if (!existsSync(entry)) writeFileSync(entry, '// sample');
  appendRenderRecord(dir, {
    shot, version: spec.version, files: [render.files[0].path], frameCount: render.frame_count,
    sceneSha256: sceneSourceSha256(scene).sha256, chromeVersion: '1', threeVersion: '1',
  });
}

function fixture(t) {
  const tmp = createTempEnv('vs-drafts-');
  t.after(tmp.cleanup);
  const fx = buildLegacyV8Fixture(tmp.root);
  const {filmDir: dir, boardDir} = fx;
  const groups = JSON.parse(readFileSync(join(boardDir,'approved.json'))).segments.data;
  const clip = join(boardDir,'board','preview.mp4');
  const sha256 = sha256File(clip);
  const rows = readOrders(dir);
  const now = Date.now();
  // 夹具日期固定，初始化时把订单移到有效期内，保留原有的缺省阶段和旧镜号。
  for (const row of rows) {
    if (row.type === 'collect' && row.step === 'keyframe' && row.input_sha) {
      row.input_sha = rows.find(o=>o.type==='order' && o.order_id===row.order_id).input_sha;
    }
    if (row.type === 'order') row.created_at = iso(now-day);
  }
  writeFileSync(join(dir,'orders.jsonl'),rows.map(r=>JSON.stringify(r)).join('\n')+'\n');
  const entries = [];
  const items = [];
  const shots = readShots(dir);
  for (const [index,group] of groups.entries()) {
    for (const shot of group.ids) {
      const spec = shots.find(s=>s.id===shot);
      const local = spec.mode === 'C';
      const receipt = rows.findLast(r=>r.shot===shot && r.type==='collect' && r.step==='video');
      const render = rows.findLast(r=>r.shot===shot && r.step==='render');
      const file = (local ? render : receipt).files[0];
      const draft = local ? null : {message_id:receipt.platform_order_id ?? receipt.order_id,
        source_draft:file.path, expires_utc:iso(now+(shot==='S02' ? 8 : 5)*day)};
      items.push({shot,mivo_drafts:local ? [] : [draft]});
      entries.push({shot,prod_segment:String(index+1),card_segment:'old',card:sha256.slice(0,12),
        cut_file:file.path,cut_sha256:file.sha256,...(local ? {kind:'local'} : {
          order_id:receipt.order_id,platform_draft_id:draft.message_id,
          source_draft:file.path,expires_utc:draft.expires_utc})});
      if (local) recordCurrentRender(dir, spec, render);
    }
  }
  const map = join(dir,'map.json');
  const manifest = join(dir,'manifest.json');
  writeFileSync(map,JSON.stringify({entries}));
  writeFileSync(manifest,JSON.stringify({cards:[{segment:'old',sha256,video:relative(dir,clip),shots:items.map(i=>i.shot),items}]}));
  const run = (...args)=>runStep(fx,'vs.mjs',[...args,'--film',dir,'--json']);
  return {dir,entries,run,opts:{env:fx.env,pubPath:fx.signing.pubPath},register:()=>run('order','legacy-map','--map',map,'--manifest',manifest),
    preview:n=>run('assemble','--board',boardDir,'--segment',String(n),'--min-free-bytes','1')};
}

function expectExit(result,code) {
  assert.equal(result.status,code,(result.stderr+result.stdout).slice(0,900));
  return result.stdout+result.stderr;
}

test('SC1 按登记的入剪片段取稿，未通过的新卡不能升档', t=>{
  if (skipIfCiMissingFfmpeg(t)) return;
  const f = fixture(t);
  expectExit(f.register(),0);
  const draft = f.entries[0].order_id;
  assert.equal(draftAction(f.dir,'remind',{draft},Date.now()+4*day).draft_id,draft);
  expectExit(f.preview(1),0);
  appendFileSync(join(f.dir,'pauses.jsonl'),JSON.stringify({
    action:'resume',at:'2026-12-27T10:00:00Z',by:'test',quote:'恢复制作',
  })+'\n');
  assert.throws(()=>draftAction(f.dir,'upgrade',{draft,order:'up'}),/当前草稿尚无用户通过记录/);
  const card = readOrders(f.dir).findLast(r=>r.type==='preview').card;
  const reply = {role:'user',segment:'1',message_id:'approved',card,decision:'通过'};
  draftAction(f.dir,'reply',{reply});
  const upgrade = f.run('order','upgrade','--draft',draft,'--order','up','--min-free-bytes','1');
  expectExit(upgrade,0);
  const upgraded = readOrders(f.dir).find(r=>r.order_id==='up');
  assert.equal(upgraded.segment,'1');
  assert.equal(upgraded.resolution,'1080p');
  assert.equal(upgraded.platform_draft_id,f.entries[0].platform_draft_id);
  const other = f.entries[1].order_id;
  const later = draftAction(f.dir,'upgrade',{draft:other,order:'up2'},Date.now()+6*day,f.opts);
  assert.equal(later.order.draft_id,other);
  writeFileSync(join(f.dir,f.entries[0].cut_file),'changed');
  expectExit(f.preview(1),2);
});

test('SC1/2 先预览两个本机段，登记后按制作段取旧单，回复仍须匹配当前卡', t=>{
  if (skipIfCiMissingFfmpeg(t)) return;
  const f = fixture(t);
  assert.match(expectExit(f.preview(1),2),/缺少本段草稿 S01/);
  for (const n of [14,20]) expectExit(f.preview(n),0);
  const before = readFileSync(join(f.dir,'orders.jsonl'),'utf8');
  expectExit(f.register(),0);
  expectExit(f.preview(1),0);
  assert.ok(readFileSync(join(f.dir,'orders.jsonl'),'utf8').startsWith(before));
  const {drafts,card} = readOrders(f.dir).findLast(r=>r.type==='preview');
  assert.deepEqual(drafts,f.entries.filter(e=>e.prod_segment==='1').map(e=>e.order_id));
  const reply = {role:'user',segment:'1',message_id:'sample',card,decision:'通过'};
  assert.equal(draftAction(f.dir,'reply',{reply}).card,card);
  expectExit(f.preview(7),0);
  const mixed = readOrders(f.dir).findLast(r=>r.type==='preview');
  assert.deepEqual(mixed.renders.map(r=>r.shot),['S18']);
  assert.deepEqual(mixed.drafts,f.entries.filter(e=>e.prod_segment==='7' && e.order_id).map(e=>e.order_id));
});

test('SC2 映射视频段已有新卡时拒绝登记', t=>{
  if (skipIfCiMissingFfmpeg(t)) return;
  const f = fixture(t);
  appendOrderRecord(f.dir,{type:'preview',segment:'1',card:'new',drafts:[]});
  assert.match(expectExit(f.register(),2),/NON_LEGACY_PREVIEW/);
});

test('SC4 第 14 段拒绝原始旧记录，追加本版渲染记录后才能出卡', t => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const tmp = createTempEnv('vs-old-render-');
  t.after(tmp.cleanup);
  const fx = buildLegacyV8Fixture(tmp.root);
  const { filmDir: dir, boardDir } = fx;
  const preview = () => runStep(fx, 'vs.mjs', [
    'assemble', '--film', dir, '--board', boardDir, '--segment', '14', '--min-free-bytes', '1', '--json',
  ]);
  const ledger = join(dir, 'orders.jsonl');
  const before = readFileSync(ledger, 'utf8');
  const old = readOrders(dir).findLast(r => r.shot === 'S35' && r.step === 'render');
  assert.equal(old.contract_sha256, undefined);
  const rejected = preview();
  assert.match(expectExit(rejected, 2), /S35/);
  assert.equal(rejected.json.code, 'INVALID_PREVIEW');
  assert.equal(readFileSync(ledger, 'utf8'), before);

  recordCurrentRender(dir, readShots(dir).find(s => s.id === 'S35'), old);
  expectExit(preview(), 0);
  assert.ok(readFileSync(ledger, 'utf8').startsWith(before));
  const card = readOrders(dir).findLast(r => r.type === 'preview');
  assert.equal(card.segment, '14');
  assert.deepEqual(card.renders.map(r => r.shot), ['S35']);
});

test('SC4 同版场景或镜头契约变化均拒绝旧渲染', t=>{
  if (skipIfCiMissingFfmpeg(t)) return;
  const f = fixture(t);
  writeFileSync(join(f.dir,'shots/S35/scene/scene.js'),'// changed');
  assert.match(expectExit(f.preview(14),2),/场景.*S35/);
  const path = join(f.dir,'shots.json');
  const doc = JSON.parse(readFileSync(path));
  (doc.shots ?? doc).find(s=>s.id==='S43').must_keep = ['新增约束'];
  writeFileSync(path,JSON.stringify(doc));
  assert.match(expectExit(f.preview(20),2),/契约.*S43/);
});

test('SC3 平台提前截止时提前一天提醒，其他仍为第十天，重复调用不追加', t=>{
  for (const end of [7,11,undefined]) {
    const tmp = createTempEnv('vs-remind-');
    t.after(tmp.cleanup);
    const dir = tmp.root;
    appendOrderRecord(dir,{type:'order',order_id:'d',phase:'draft',shot:'A',created_at:iso(0),
      ...(end ? {expires_utc:iso(end*day)} : {})});
    appendOrderRecord(dir,{type:'collect',order_id:'d'});
    const remind = time=>draftAction(dir,'remind',{draft:'d'},time);
    const due = (end===7 ? 6 : 10)*day;
    assert.equal(remind(due-1),null);
    assert.equal(remind(due).draft_id,'d');
    assert.equal(remind(due+1),null);
  }
});

test('迁入片的新流程草稿可独立出卡，局部返工只替换指定镜头', t => {
  if (skipIfCiMissingFfmpeg(t)) return;
  for (const withMap of [false,true]) {
    const f = fixture(t);
    if (withMap) {
      expectExit(f.register(),0);
      expectExit(f.preview(1),0);
      const card = readOrders(f.dir).findLast(r=>r.type==='preview').card;
      draftAction(f.dir,'reply',{reply:{role:'user',segment:'1',message_id:'redo',card,decision:'要改',redo:['S01']}});
    }
    for (const entry of f.entries.slice(0,withMap ? 1 : 2)) {
      const {shot,cut_file,cut_sha256} = entry;
      const order_id = 'new-' + shot;
      appendOrderRecord(f.dir,{type:'order',order_id,shot,phase:'draft',segment:'1',step:'video',created_at:iso(Date.now())});
      appendOrderRecord(f.dir,{type:'collect',order_id,shot,files:[{path:cut_file,sha256:cut_sha256}]});
    }
    expectExit(f.preview(1),0);
    const {card,drafts} = readOrders(f.dir).findLast(r=>r.type==='preview');
    assert.deepEqual(drafts,['new-S01',withMap ? f.entries[1].order_id : 'new-S02']);
    const reply = {role:'user',segment:'1',message_id:'current',card,decision:'通过'};
    assert.equal(draftAction(f.dir,'reply',{reply}).card,card);
  }
});
