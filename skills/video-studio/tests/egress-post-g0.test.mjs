import test from 'node:test';
import { sign as signFixture } from 'node:crypto';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, writeFileSync, symlinkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { FIXTURES_DIR, createTempEnv, writeSyntheticPng } from './fixtures/helpers.mjs';
import { createTestSigningEnv } from './fixtures/approvals/signing-helpers.mjs';
import { buildLegacyV8Fixture } from './fixtures/legacy-v8/build.mjs';
import { snapshot } from './fixtures/legacy-v8/harness.mjs';
import { verifyGate, hasLegacyDualQc, signingInput, serializeApprovalDoc } from '../scripts/lib/approvals.mjs';
import { sha256File, sha256Json, computeScope, egressRules } from '../scripts/lib/film.mjs';
import { loadQcPolicy } from '../scripts/lib/qc-policy.mjs';

const read = path => JSON.parse(readFileSync(path));
const write = (path, doc) => writeFileSync(path, JSON.stringify(doc, null, 2) + '\n');
const kit = {id:'studio', model:'synthetic', version:'9', channels:['mj-web-9','mivo-9']};

function setup(t, legacy, authorized = true) {
  const tmp = createTempEnv();
  t.after(tmp.cleanup);
  const fx = legacy ? buildLegacyV8Fixture(tmp.root) :
    {filmDir:join(tmp.root, 'film'), signing:createTestSigningEnv(tmp.root, tmp.env)};
  const {filmDir:dir, signing} = fx;
  const file = rel => join(dir, rel);
  const options = { env: signing.envVerify, pubPath: signing.pubPath };
  const asset = legacy ? 'refs/approved/ref-01.png' : 'board.png';
  if (!legacy) {
    cpSync(join(FIXTURES_DIR,'film-sample'),dir,{recursive:true});
    writeSyntheticPng(file(asset), 200, 200, 'board');
    writeFileSync(file('orders.jsonl'), '');
  }
  const film = read(file('film.json'));
  if (authorized) film.style = {...film.style, kit};
  if (!legacy) {
    film.status = 'draft';
    film.video.approved_model = null;
  }
  write(file('film.json'),film);
  const marker = file('legacy-migration.json');
  const run = (...args) => signing.runVs([...args,'--film',dir,'--json'],
    args[1] === 'sign' ? signing.envSign : signing.envVerify);
  function ok(...args) {
    const res = run(...args);
    assert.equal(res.status,0,args.join(' ') + (res.stdout+res.stderr).slice(0,1200));
    return JSON.parse(res.stdout);
  }
  if (legacy) {
    write(marker,{...read(marker),film_sha256:sha256File(file('film.json'))});
    ok('adopt','rebase','--character-map',fx.characterMapPath,'--board',fx.boardDir,'--reason','定稿');
  }
  const request = (gate, ...args) => ok('gate','request','--gate',gate,'--file',asset,...args);
  const sign = (req,decision='pass') => ok('gate','sign','--request',req.request_path,'--decision',decision,'--words','测试签批');
  const open = () => sign(request('g0','--video-model','minimax-h3'));
  open();
  if (legacy) ok('resume','--by','BUILD','--quote','恢复全片制作');
  ok('intent','add','--id','auth-961','--quote','本片在已签范围内由主控直接推进，不再逐单询问','--message','test-961');
  ok('standing','record','--intent','auth-961');
  writeFileSync(file('request.txt'),'申请单镜增补');
  cpSync(file(asset), file('one.png'));
  writeSyntheticPng(file('two.png'), 256, 256, 'second');
  const verify = gate => verifyGate(dir,gate,options);
  const add = (path, ...args) => ['egress','allowlist-add','--pattern',path,'--services','mj-web,mivo,mj-web',
    '--reason','单镜修订','--insert-before',film.egress_allowlist[0].pattern,...args];
  const addition = path => add(path,'--request','request.txt');
  return {dir,file,options,ok,run,verify,request,sign,open,add,addition,marker,asset,signing};
}

for (const legacy of [true,false]) test(legacy ? 'SC1 迁入片连续增补与重签' : 'SC2 新片开拍后增补', t => {
  const {dir,file,options,ok,run,verify,request,sign,addition,asset} = setup(t,legacy);
  for (const gate of ['g1','g2','scope','budget','shotmodel']) {
    const result = run('gate','request','--gate',gate,'--file',asset);
    assert.equal(result.status,2);
    assert.match(result.stdout,/LEAD_DECISION/);
  }
  const materials = [];
  if (legacy) {
    assert.equal(read(file('film.json')).egress_allowlist.some(r => r.pattern === 'refs/photos/**'), false);
    mkdirSync(file('refs/photos'), { recursive:true });
    cpSync(file(asset), file('refs/photos/test.png'));
  }
  for (const path of legacy ? ['one.png','two.png'] : ['one.png']) {
    materials.push(path);
    const before = snapshot(dir);
    const preview = ok(...addition(path),'--dry-run');
    assert.deepEqual(snapshot(dir),before);
    assert.equal(preview.before.film_sha256,sha256File(file('film.json')));
    const result = ok(...addition(path));
    assert.deepEqual(preview.after,result.after);
    assert.deepEqual(result.after,{film_sha256:sha256File(file('film.json')),
      egress_sha256:sha256Json(egressRules(read(file('film.json')))),scope_sha256:computeScope(dir).scope_sha256});
    const standing = ['standing','check','--channel','mj-web','--request-key',path,'--assets',...materials];
    const order = ['order','check','--est-videos','1'];
    const send = ['egress','check','--asset',path,'--service','mj-web'];
    for (const gate of ['g0','egress']) assert.throws(()=>verify(gate));
    for (const args of [standing,send,order]) assert.notEqual(run(...args).status,0,args.join(' '));
    const req = request('egress',...materials.flatMap(p=>['--file',p]));
    assert.equal(req.request.egress_revision.film_sha256,result.after.film_sha256);
    sign(req);
    for (const gate of legacy ? ['g0','egress','g1','scope'] : ['g0','egress']) assert.equal(verify(gate).decision,'pass');
    ok(...send);
    ok(...standing);
    ok(...order);
    if (legacy) {
      ok('standing','check','--channel','mivo','--request-key','existing-'+path,'--assets',asset);
      for (const service of ['mivo','mj-web']) {
        const denied = run('egress','check','--asset','refs/photos/test.png','--service',service);
        assert.equal(denied.status,3);
        assert.match(denied.stdout,/EGRESS_DENIED/);
      }
      assert.equal(hasLegacyDualQc(dir,options),true);
      assert.deepEqual(loadQcPolicy(dir,options).dual_qc_shots,['S01','S02']);
    }
  }
  const previous = verify('g0');
  const egress = verify('egress');
  writeSyntheticPng(file('new-board.png'), 256, 256, 'additional-board');
  sign(request('g0','--video-model','minimax-h3','--file','new-board.png'));
  const renewed = verify('g0');
  assert.ok(renewed.version > previous.version);
  assert.ok(renewed.payload.files.some(item => item.path === 'new-board.png' &&
    item.sha256 === sha256File(file('new-board.png'))));
  assert.equal(verify('egress').payload_sha256,egress.payload_sha256);
});

test('SC3 禁止路径、未授权服务和重复规则均零写入', t => {
  const {dir,file,add,addition,run,ok} = setup(t,true);
  symlinkSync('one.png',file('link.png'));
  const deny = args => {
    const before = snapshot(dir);
    const res = run(...args);
    assert.equal(res.status,3,res.stdout+res.stderr);
    assert.deepEqual(snapshot(dir),before);
  };
  for (const path of ['shots/*','absent','link.png','../one.png',file('one.png'),'refs/photos/x.png',
    'edit/master.png','delivery/x.png','film.json','approvals/g0-v1.json']) deny(addition(path));
  deny(add('one.png'));
  for (const [flag,value] of [['--services','google-drive'],['--insert-before','missing'],['--requires-gate','g0']]) {
    const args = addition('one.png');
    if (args.includes(flag)) args[args.indexOf(flag)+1] = value;
    if (!args.includes(flag)) args.push(flag,value);
    deny(args);
  }
  ok(...addition('one.png'));
  deny(addition('one.png'));
});

test('SC3 未开放通道不可增补', t => {
  const {run,addition} = setup(t,false,false);
  assert.equal(run(...addition('one.png')).status,3);
});

test('SC3 退回、篡改、陈旧申请和删除本地批准均不能承接', t => {
  const {file,ok,run,verify,request,sign,addition,marker,asset} = setup(t,true);
  ok(...addition('one.png'));
  sign(request('egress'),'change');
  assert.throws(()=>verify('g0'));
  const stale = request('egress');
  ok(...addition('two.png'));
  assert.match(run('gate','sign','--request',stale.request_path,'--decision','pass','--words','测试').stdout,/STALE_REQUEST/);
  const signed = sign(request('egress','--file','one.png','--file','two.png'));
  verify('g0');
  function tamper(path, edit) {
    const raw = readFileSync(path);
    try {
      edit(path);
      assert.throws(()=>verify('g0'),/FINGERPRINT_MISMATCH/);
      assert.match(run('gate','request','--gate','egress','--file','one.png').stdout,/DRAFT_CHANGED|FINGERPRINT_MISMATCH/);
    } finally { writeFileSync(path,raw); }
  }
  for (const mutate of [f=>f.style={},f=>f.characters=[],f=>f.video.approved_model='other',
    f=>f.director_session='other',f=>f.egress_allowlist.pop()]) {
    tamper(file('film.json'),path=>{const f=read(path); mutate(f); write(path,f);});
  }
  for (const mutate of [m=>m.revisions[0].reason='重写',m=>m.preserve_legacy_rules.legacy_slots=false,
    m=>m.revisions.at(-1).updated_files.shots_sha256='a'.repeat(64),
    m=>m.revisions.at(-1).previous_files.bible_sha256='b'.repeat(64)]) {
    tamper(marker,path=>{const m=read(path); mutate(m); write(path,m);});
  }
  tamper(file('shots.json'),path=>writeFileSync(path,readFileSync(path,'utf8')+' '));
  tamper(file(asset),path=>writeFileSync(path,'changed'));
  unlinkSync(file(signed.approval_file));
  for (const gate of ['egress','g0']) assert.throws(()=>verify(gate));
});

test('SC3 旧开拍卡无片子指纹时保留原验签，禁止外传增补洗白导演变更', t => {
  const {file,dir,run,verify,signing,addition} = setup(t,false);
  const opening = verify('g0');
  const doc = read(file(opening.approval_file));
  delete doc.payload.opening_film_sha256;
  doc.payload_sha256 = sha256Json(doc.payload);
  doc.signature.value = signFixture(null, signingInput(doc.payload), signing.privPem).toString('base64');
  const original = serializeApprovalDoc(doc);
  writeFileSync(file(opening.approval_file),original);
  writeFileSync(join(signing.approvalsDir,opening.replica_file),original);
  assert.equal(verify('g0').decision,'pass');
  const before = snapshot(dir);
  const result = run(...addition('one.png'));
  const path = file('film.json');
  const film = read(path);
  assert.equal(result.status,3);
  assert.deepEqual(snapshot(dir),before);
  film.egress_allowlist.unshift({pattern:'one.png',services:['mj-web','mivo'],requires_gate:'egress'});
  film.director_session = 'changed';
  write(path,film);
  const req = run('gate','request','--gate','egress','--file','one.png');
  assert.match(req.stdout,/DRAFT_CHANGED/);
});

test('SC3 重签开拍卡后仍拒绝导演字段漂移', t => {
  const {file,ok,verify,request,sign,open,addition} = setup(t,false);
  ok(...addition('one.png'));
  sign(request('egress','--file','one.png'));
  open();
  verify('g0');
  verify('egress');
  const path = file('film.json');
  write(path,{...read(path),director_session:'changed'});
  for (const gate of ['g0','egress']) assert.throws(()=>verify(gate),/FINGERPRINT_MISMATCH/);
});

test('SC3 新片 g3 合法换模仍可验开拍与外传，手改、退回和副本缺失不能冒充换模', t => {
  const {file,ok,run,verify,request,sign,addition,signing} = setup(t,false);
  const changeModel = (model, decision = 'pass') =>
    sign(request('g3','--video-model',model),decision);
  const path = file('film.json');
  const original = verify('g0');
  changeModel('seedance-2.5','change');
  const before = readFileSync(path);
  write(path,{...read(path),video:{...read(path).video,approved_model:'seedance-2.5'}});
  assert.throws(()=>verify('g0'),/FINGERPRINT_MISMATCH/);
  writeFileSync(path,before);
  changeModel('seedance-2.5');
  assert.equal(read(path).video.approved_model,'seedance-2.5');
  assert.equal(verify('g0').payload_sha256,original.payload_sha256);
  ok(...addition('one.png'));
  sign(request('egress','--file','one.png'));
  const approved = verify('egress');
  changeModel('kling-3');
  assert.equal(verify('g0').payload_sha256,original.payload_sha256);
  assert.equal(verify('egress').payload_sha256,approved.payload_sha256);
  const current = readFileSync(path);
  for (const edit of [f=>f.video.approved_model='seedance-2.5',f=>f.video.approved_model='minimax-h3',
    f=>f.director_session='changed',
    f=>f.video.fallback_models=['kling-4.5-preview']]) {
    const doc = JSON.parse(current);
    edit(doc);
    write(path,doc);
    for (const gate of ['g0','egress']) assert.throws(()=>verify(gate),/FINGERPRINT_MISMATCH/);
    assert.match(run('gate','request','--gate','egress','--file','one.png').stdout,/DRAFT_CHANGED/);
  }
  writeFileSync(path,current);
  unlinkSync(join(signing.approvalsDir,verify('g3').replica_file));
  for (const gate of ['g0','egress']) assert.throws(()=>verify(gate));
});
