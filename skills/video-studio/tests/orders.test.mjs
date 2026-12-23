import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempEnv, FIXTURES_DIR } from './fixtures/helpers.mjs';
import { createTestSigningEnv, grantSignedBudget } from './fixtures/approvals/signing-helpers.mjs';
import { appendOrderRecord, readOrders } from '../scripts/lib/audit.mjs';
import { assertRepairStrategy, draftAction, failOrder } from '../scripts/lib/orders.mjs';

test('升档按新时间落盘，不继承返修内容，失败后仅允许新单号重试', t => {
  const {root, env, cleanup} = createTempEnv();
  t.after(cleanup);
  const signing = createTestSigningEnv(root, env);
  const dir = join(root, 'film');
  cpSync(join(FIXTURES_DIR, 'film-sample'), dir, {recursive:true});
  writeFileSync(join(dir,'orders.jsonl'), '');
  grantSignedBudget(dir, signing, {gate:'g1',images:40,videos:10,videoSec:50,videoModel:'minimax-h3'});
  const defect = {shot:'S06', defect:'hands', method:'replace'};
  for (const row of [
    {type:'order',phase:'draft',step:'video',service:'mivo',video_model:'minimax-h3',segment:'1',
      order_id:'d',duration_sec:5,created_at:new Date(0).toISOString(),...defect,extra:true},
    {type:'collect',order_id:'d'}, {type:'preview',drafts:['d'],card:'sample',segment:'1'},
  ]) appendOrderRecord(dir,row);
  const reply = message_id => draftAction(dir,'reply',{reply:{role:'user',segment:'1',message_id,card:'sample',decision:'通过'}});
  assert.throws(() => reply('   '), {exitCode:2});
  reply('ok');
  const upgrade = order => draftAction(dir,'upgrade',{draft:'d',order},1000,{env:signing.envVerify,pubPath:signing.pubPath});
  const {order} = upgrade('first');
  assert.equal(order.created_at,new Date(1000).toISOString());
  assert.deepEqual(order,readOrders(dir).at(-1));
  for (const field of ['defect','method','extra']) assert.ok(!(field in order));
  assertRepairStrategy(readOrders(dir),{...defect,videoModel:'minimax-h3'});
  assert.throws(() => upgrade('second'), /重复/);
  failOrder(dir,{orderId:'first',reason:'timeout'});
  assert.throws(() => upgrade('first'), /重复/);
  assert.equal(upgrade('second').order.order_id, 'second');
  assert.throws(() => upgrade('third'), /重复/);
  failOrder(dir,{orderId:'second',reason:'timeout'});
  appendOrderRecord(dir,{type:'collect',order_id:'first'});
  assert.throws(() => upgrade('third'), /重复/);
});
