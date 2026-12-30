import test from 'node:test';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { join, relative } from 'node:path';
import { copyFileSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { runVs, writeSyntheticPng } from './fixtures/helpers.mjs';
import { createTestSigningEnv, grantSignedBudget } from './fixtures/approvals/signing-helpers.mjs';
import { setupVisionEnv } from './fixtures/vision/make-vision.mjs';
import { sha256File } from '../scripts/lib/film.mjs';
import { buildLineageIndex, readOrderHistory, readOrders } from '../scripts/lib/audit.mjs';
import { computeBudgetUsage } from '../scripts/lib/budget.mjs';

function fixture(t) {
  const e = setupVisionEnv();
  t.after(e.cleanup);
  const dir = e.filmDir;
  const ledger = join(dir, 'orders.jsonl');
  const order = {type:'order', order_id:'sample', shot:'S06', version:1, step:'keyframe', slot:'first'};
  const batch = tag => Array.from({length:4}, (_,i) =>
    writeSyntheticPng(join(dir,'shots/S06/v1',tag+i+'.png'), 64, 48, tag+i));
  const old = batch('old'), fresh = batch('new');
  const good = readFileSync(old[1]);
  writeFileSync(old[1], Buffer.concat([Buffer.from('�'), good.subarray(1)]));
  const files = old.map(f => ({path:relative(dir,f), sha256:sha256File(f)}));
  const receipt = {...order,type:'collect',source:'collect',platform_order_id:'task',files};
  const reset = (...rows) => writeFileSync(ledger, rows.map(r => JSON.stringify(r)+'\n').join(''));
  const run = (...args) => runVs([...args,'--film',dir,'--json'],e.env);
  const check = (res, status) => assert.equal(res.status,status,res.stderr || res.stdout);
  const unchanged = (fn,status=3) => {
    const before = readFileSync(ledger);
    const result = fn();
    check(result,status);
    assert.deepEqual(readFileSync(ledger),before);
    return result;
  };
  const collect = () => run('order','collect','--order','sample',...old.flatMap(f=>['--file',f]));
  const correct = (paths=fresh, id='task', ...extra) => run('order','recollect','--order','sample',
    '--platform-order',id,'--reason','原任务重新取回',...paths.flatMap(f=>['--file',f]),...extra);
  reset(order,receipt);
  return {e,dir,ledger,order,receipt,old,good,fresh,batch,run,reset,check,unchanged,collect,correct};
}

test('SC1 坏签名、截断均整批拒收，四张解码成功才写入', t => {
  const {dir,order,old,good,reset,unchanged,collect,check} = fixture(t);
  reset(order);
  for (const bad of [readFileSync(old[1]),good.subarray(0,48),good.subarray(0,-1)]) {
    writeFileSync(old[1],bad);
    const r = unchanged(collect);
    assert.match(r.stderr+r.stdout,/old1.png/);
    assert.match(r.stderr+r.stdout,/解码/);
  }
  writeFileSync(old[1],good);
  check(collect(),0);
  assert.equal(readOrders(dir).at(-1).files.length,4);
});

test('SC2 只追加、可重试、可连续更正，作废指纹不能再验片或下单', t => {
  const {dir,ledger,old,fresh,batch,run,correct,check,unchanged,receipt} = fixture(t);
  const before = readFileSync(ledger,'utf8');
  const usage = computeBudgetUsage(readOrders(dir));
  const evidence = join(dir,'proof.txt');
  writeFileSync(evidence,'task');
  const apply = (...extra) => correct(fresh,'task','--evidence',evidence,...extra);
  unchanged(()=>apply('--dry-run'),0);
  check(apply(),0);
  unchanged(()=>apply(),0);
  const rows = readOrderHistory(dir);
  assert.ok(readFileSync(ledger,'utf8').startsWith(before));
  assert.equal(rows.length,3);
  assert.equal(rows[2].type,'collect_correction');
  assert.deepEqual(rows[2].replaced_files,receipt.files);
  assert.equal(rows[2].evidence.sha256,sha256File(evidence));
  assert.deepEqual(computeBudgetUsage(rows),usage);
  assert.equal(readOrders(dir).length,2);
  const index = buildLineageIndex(rows);
  for (const f of old) assert.ok(!index.has(sha256File(f)));
  for (const f of fresh) assert.equal(index.get(sha256File(f)).order_id,'sample');
  const audit = JSON.parse(run('audit').stdout);
  assert.equal(audit.voided.length,4);
  assert.equal(audit.traced.filter(f=>f.order_id==='sample').length,4);
  unchanged(()=>run('audit','--sha',old[0]));
  const pack = f => run('qc','pack','--shot','S06','--attempt','1','--kind','keyframe','--image',f);
  assert.match(unchanged(()=>pack(old[0])).stdout ,/作废/);
  check(pack(fresh[0]),0);
  for (const flag of ['--input','--ref']) {
    const r = unchanged(()=>run('order','add','--order','next','--shot','S06','--step','gen','--maker-model','m',flag,old[0]));
    assert.match(r.stderr+r.stdout,/作废/);
  }
  check(correct(batch('third')),0);
  assert.equal(readOrderHistory(dir).length,4);
  assert.deepEqual(readOrderHistory(dir).at(-1).replaced_files,rows[2].files);
  unchanged(()=>correct(fresh));
});

test('SC2 拒绝跨任务、身份不符、无原收取、非新路径、旧指纹、坏图及链接', t => {
  const {dir,order,receipt,old,fresh,reset,unchanged,correct} = fixture(t);
  unchanged(()=>correct(fresh,'other'));
  unchanged(()=>correct(fresh.slice(1)));
  for (const patch of [{shot:'S07'},{version:2},{slot:'last'}]) {
    reset(order,{...receipt,...patch});
    unchanged(()=>correct());
  }
  reset(order);
  unchanged(()=>correct());
  reset(order,receipt);
  const outside = join(dir,'..','outside.png'), link = join(dir,'link.png'), copy = join(dir,'copy.png');
  copyFileSync(fresh[0],outside);
  symlinkSync(fresh[0],link);
  copyFileSync(old[0],copy);
  for (const f of [outside,link,copy,old[0],fresh[1]]) unchanged(()=>correct([f,...fresh.slice(1)]));
  writeFileSync(fresh[0],'bad');
  unchanged(()=>correct());
});

test('SC2 新图仍走正常预算和参考图白名单，允许作为输入及参考图下单', t => {
  const {e,dir,correct,fresh,check} = fixture(t);
  check(correct(),0);
  const biblePath = join(dir,'bible.json');
  const bible = JSON.parse(readFileSync(biblePath));
  bible.approved_refs = [{sha256:sha256File(fresh[0])}];
  writeFileSync(biblePath, JSON.stringify(bible));
  const signing = createTestSigningEnv(e.root,e.env);
  grantSignedBudget(dir,signing);
  const result = signing.runVs(['order','add','--film',dir,'--order','next','--shot','S06',
    '--step','polish_sunburst','--maker-model','m','--input',fresh[0],'--ref',fresh[0],'--json']);
  check(result,0);
  assert.equal(readOrders(dir).at(-1).input_sha,sha256File(fresh[0]));
});

test('SC1/SC2 JPEG 缺少结束标记拒收，较大 JPG 与 JPEG 按单张图片解码', t => {
  const {dir,order,reset,run,correct,unchanged,check} = fixture(t);
  reset(order);
  const jpg = join(dir,'shots/S06/v1/frame.jpg');
  const jpeg = join(dir,'shots/S06/v1/again.jpeg');
  const receive = () => run('order','collect','--order','sample','--platform-id','task','--file',jpg);
  writeFileSync(jpg,Buffer.from([0xff,0xd8,0xff,0xe0]));
  const bad = unchanged(receive);
  assert.match(bad.stdout + bad.stderr,/JPEG.*结束/);

  // 无 FFmpeg 的环境也要验证损坏图在调用解码器前被拒绝。
  const probe = spawnSync('ffmpeg',['-version']);
  if (probe.error?.code === 'ENOENT') {
    writeFileSync(jpg,Buffer.from([0xff,0xd8,0xff,0xd9]));
    const missing = unchanged(receive);
    assert.match(missing.stdout + missing.stderr,/ffmpeg.*ENOENT/);
    return;
  }
  check(probe,0);
  for (const [file,pattern] of [[jpg,'testsrc'],[jpeg,'testsrc2']]) {
    check(spawnSync('ffmpeg',['-y','-v','error','-f','lavfi','-i',pattern+'=size=640x480',
      '-frames:v','1',file],{encoding:'utf8'}),0);
    assert.ok(readFileSync(file).length > 4096);
  }
  check(receive(),0);
  const data = readFileSync(jpeg);
  writeFileSync(jpeg,data.subarray(0,-2));
  unchanged(()=>correct([jpeg]));
  writeFileSync(jpeg,data);
  check(correct([jpeg]),0);
});
