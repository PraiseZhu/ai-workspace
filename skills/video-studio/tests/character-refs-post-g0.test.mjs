import { hasFfmpegTools } from './fixtures/qc/make-fixtures.mjs';
import { setupVisionEnv } from './fixtures/vision/make-vision.mjs';
import test from 'node:test';
import { createImage, writePng } from '../scripts/lib/qc-vision.mjs';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, writeFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { FIXTURES_DIR, createTempEnv, writeSyntheticPng } from './fixtures/helpers.mjs';
import { createTestSigningEnv } from './fixtures/approvals/signing-helpers.mjs';
import { buildLegacyV8Fixture } from './fixtures/legacy-v8/build.mjs';
import { snapshot } from './fixtures/legacy-v8/harness.mjs';
import { verifyGate } from '../scripts/lib/approvals.mjs';
import { buildShotContract } from '../scripts/lib/contract.mjs';
import { readOrders } from '../scripts/lib/orders.mjs';
import { appendRenderRecord, sceneSourceSha256 } from '../scripts/lib/render-record.mjs';
import { sha256File, readLegacyMigration } from '../scripts/lib/film.mjs';


const read = path => JSON.parse(readFileSync(path));
const write = (path, doc) => writeFileSync(path, JSON.stringify(doc, null, 2) + '\n');
const kit = {id:'studio', model:'synthetic', version:'9', channels:['mj-web-9','mivo-9']};

function setup(t, legacy, noShotsBaseline = false, openingRef = false, secondCharacter = false) {
  const tmp = createTempEnv();
  t.after(tmp.cleanup);
  const fx = legacy ? buildLegacyV8Fixture(tmp.root) :
    {filmDir:join(tmp.root, 'film'), signing:createTestSigningEnv(tmp.root, tmp.env)};
  const {filmDir:dir, signing} = fx;
  for (const name of ['defects.json','thresholds.default.json']) {
    cpSync(join(FIXTURES_DIR,'../../config',name),join(signing.pubPath,'..',name));
  }
  const vision = setupVisionEnv();
  t.after(vision.cleanup);
  signing.envVerify.VIDEO_STUDIO_LIB_DIR = vision.libDir;
  const file = rel => join(dir, rel);
  const options = { env: signing.envVerify, pubPath: signing.pubPath };
  const asset = legacy ? 'refs/approved/ref-01.png' : 'board.png';
  if (!legacy) {
    cpSync(join(FIXTURES_DIR,'film-sample'),dir,{recursive:true});
    writeSyntheticPng(file(asset), 200, 200, 'board');
    writeFileSync(file('orders.jsonl'), '');
  }
  const film = read(file('film.json'));
  film.style = {...film.style, kit};
  if (!legacy) film.characters[0].design = '藏青色外套';
  if (secondCharacter) film.characters.push({id:'friend',name:'朋友',design:'蓝衣'});
  if (openingRef) {
    writePng(file('initial.png'),createImage(100,90,107));
    film.characters[0].refs = [{label:'开拍定稿',file:'initial.png',sha256:sha256File(file('initial.png'))}];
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
  const shots = read(file('shots.json'));
  const shot = legacy ? shots.shots.find(s => s.face_closeup && s.characters?.length === 1) : shots.shots[0];
  const id = legacy ? read(file("film.json")).characters.find(c => c.name === shot.characters[0]).id : film.characters[0].id;
  if (!legacy) {
    shot.characters = [id];
    shot.face_closeup = true;
    write(file('shots.json'), shots);
    sign(request('g1','--video-model','minimax-h3'));
    sign(request('scope'));
    sign(request('egress'));
  }
  if (noShotsBaseline) {
    const doc = read(marker);
    doc.revisions.at(-1).previous_files.shots_sha256 = null;
    doc.revisions.at(-1).updated_files.shots_sha256 = null;
    write(marker,doc);
  }
  open();
  if (legacy) ok('resume','--by','BUILD','--quote','恢复全片制作');
  writePng(file('sheet.png'),createImage(90,80,122));
  const add = (ref='sheet.png', character=id, ...args) => signing.runVs(
    ['adopt','character-refs','--project',dir,'--character',character,'--ref',ref,
      '--label','定稿','--derived-from','定角色','--reason','补登记',...args,'--json'],signing.envVerify);
  return {dir,file,options,ok,run,request,sign,marker,id,add,shot,boardDir:fx.boardDir};
}

for (const legacy of [true,false]) {
  test('SC1 补登、重签与验片 '+legacy,t=>{
    const {dir,file,options,ok,request,sign,marker,id,add,shot} = setup(t,legacy);
    const before = snapshot(dir);
    const contract = () => buildShotContract(dir,shot.id,options).contract_sha256;
    const initial = contract();
    const film = read(file('film.json'));
    const preview = add(undefined,id,'--dry-run');
    assert.equal(preview.status,0,preview.stdout+preview.stderr);
    assert.deepEqual(snapshot(dir),before);
    const result = add();
    assert.equal(result.status,0,result.stdout+result.stderr);
    assert.equal(contract(),initial);
    assert.equal(JSON.parse(preview.stdout).after.film_sha256,sha256File(file('film.json')));
    const sha256 = sha256File(file('sheet.png'));
    (film.characters.find(c=>c.id === id).refs ??= []).push({label:'定稿',file:'sheet.png',sha256,derivedFrom:'定角色'});
    assert.equal(readFileSync(file('film.json'),'utf8'),JSON.stringify(film,null,2)+'\n');
    if (legacy) {
      const rev = read(marker).revisions.at(-1);
      assert.equal(rev.type,'character-refs');
      assert.deepEqual(rev.sources,{character:id,sha256});
      assert.equal(rev.from_film_sha256,JSON.parse(preview.stdout).before.film_sha256);
      assert.equal(rev.to_film_sha256,sha256File(file('film.json')));
      for (const name of ['bible','shots']) {
        assert.equal(rev.previous_files[name+'_sha256'],sha256File(file(name+'.json')));
        assert.equal(rev.updated_files[name+'_sha256'],rev.previous_files[name+'_sha256']);
      }
    }
    assert.throws(()=>verifyGate(dir,'g0',options));
    const req = request('g0','--video-model','minimax-h3');
    assert.equal(req.needs_user,false);
    assert.match(req.needs_user_reasons.join(''),/参考图/);
    const status = () => ok('gate','status','--gate','g0').request;
    assert.equal(status().needs_user,false);
    sign(req);
    assert.equal(status().needs_user,false);
    assert.deepEqual(status().needs_user_reasons,req.needs_user_reasons);
    assert.equal(contract(),initial);
    for (const gate of ['g0','g1','egress','scope']) assert.equal(verifyGate(dir,gate,options).decision,'pass');
    ok('order','check','--est-videos','1');
    writePng(file('frame.png'),createImage(160,90,187));
    const pack = ok('qc','pack','--shot',shot.id,'--attempt','1','--kind','keyframe','--endpoint','first','--image',file('frame.png'),'--no-program','夹具');
    assert.equal(sha256File(join(pack.pack_dir,'ref-'+id+'-01.png')),sha256);
  });
  test('SC2 非法输入、重复图和夹带变化 '+legacy,t=>{
    const {dir,file,request,marker,id,add} = setup(t,legacy);
    symlinkSync(file('sheet.png'),file('link.png'));
    mkdirSync(file('refs/photos'),{recursive:true});
    cpSync(file('sheet.png'),file('refs/photos/a.png'));
    for (const args of [['link.png'],['../sheet.png'],['absent'],['film.json'],['refs/photos/a.png'],['sheet.png','missing']]) {
      const before = snapshot(dir);
      assert.equal(add(...args).status,3,args.join(' '));
      assert.deepEqual(snapshot(dir),before);
    }
    assert.equal(add().status,0);
    cpSync(file('sheet.png'),file('duplicate.png'));
    const registered = snapshot(dir);
    assert.equal(add('duplicate.png').status,3);
    assert.deepEqual(snapshot(dir),registered);
    const path = file('film.json');
    if (legacy) {
      const markerDoc = read(marker);
      for (const key of ['bible_sha256','shots_sha256']) {
        const changed = structuredClone(markerDoc);
        changed.revisions.at(-1).updated_files[key] = 'a'.repeat(64);
        write(marker,changed);
        assert.throws(()=>readLegacyMigration(dir),{ruleCode:'INVALID_REVISION_CHAIN'});
        changed.revisions.at(-1).previous_files[key] = 'a'.repeat(64);
        write(marker,changed);
        assert.throws(()=>readLegacyMigration(dir),{ruleCode:'INVALID_REVISION_CHAIN'});
      }
      write(marker,markerDoc);
      write(path,{...read(path),title:'夹带修改'});
      assert.throws(()=>readLegacyMigration(dir),{ruleCode:'INVALID_REVISION_CHAIN'});
    } else {
      write(path,{...read(path),title:'夹带修改'});
      assert.equal(request('g0','--video-model','minimax-h3').needs_user,true);
    }
  });
}

test('SC2 补登前改动设定卡不得成为新的指纹基线', t => {
  const {file,dir,add} = setup(t,true);
  const bible = file('bible.json');
  write(bible,{...read(bible),title:'未经批准'});
  const before = snapshot(dir);
  const result = add();
  assert.equal(result.status,3,result.stdout + result.stderr);
  const error = JSON.parse(result.stdout);
  assert.equal(error.code,'INVALID_CHARACTER_REF');
  assert.match(error.message,/bible\.json 与迁入修订不一致/);
  assert.deepEqual(snapshot(dir),before);
});

test('SC2 缺开拍镜头指纹时不能凭补登时的磁盘内容免用户确认', t => {
  const {file,request,add} = setup(t,true,true);
  const path = file('shots.json');
  const doc = read(path);
  doc.shots[0].face_closeup = !doc.shots[0].face_closeup;
  write(path,doc);
  assert.equal(add().status,0);
  assert.equal(request('g0','--video-model','minimax-h3').needs_user,true);
});

function extendEgress(fx, asset, approved) {
  const {ok,file,request,sign} = fx;
  writePng(file(asset),createImage(120,80,163));
  writeFileSync(file('egress.txt'),'只增补本次外传');
  ok('egress','allowlist-add','--pattern',asset,'--services','mj-web,mivo',
    '--request','egress.txt','--reason','补充单镜素材',
    '--insert-before',read(file('film.json')).egress_allowlist[0].pattern);
  if (approved) sign(request('egress','--file',asset));
}

test('SC4 已签外传增补后补登，重签前后均免用户确认并承接原批准', t => {
  const fx = setup(t,true);
  const {file,marker,ok,request,sign,add,dir,options} = fx;
  const opening = verifyGate(dir,'g0',options).payload;
  extendEgress(fx,'extra.png',true);
  const egress = verifyGate(dir,'egress',options).payload;
  assert.notEqual(egress.scope_sha256,opening.scope_sha256);
  assert.equal(egress.egress_revision.marker_sha256,sha256File(marker));
  assert.equal(add().status,0);
  assert.deepEqual(read(marker).revisions.slice(-2).map(r=>r.type),['egress-allowlist','character-refs']);
  assert.throws(()=>verifyGate(dir,'g0',options));
  const renew = () => request('g0','--video-model','minimax-h3');
  const raw = readFileSync(marker);
  const changed = read(marker);
  changed.revisions.at(-2).reason = '改动已签外传修订';
  write(marker,changed);
  assert.equal(renew().needs_user,true);
  writeFileSync(marker,raw);
  const req = renew();
  assert.equal(req.scope_sha256,egress.scope_sha256);
  assert.equal(req.needs_user,false);
  assert.match(req.needs_user_reasons.join(''),/参考图/);
  const status = () => ok('gate','status','--gate','g0').request.needs_user;
  assert.equal(status(),false);
  const image = readFileSync(file('extra.png'));
  writePng(file('extra.png'),createImage(60,50,100));
  assert.equal(status(),true);
  writeFileSync(file('extra.png'),image);
  sign(req);
  assert.equal(status(),false);
  for (const gate of ['g0','g1','egress','scope']) assert.equal(verifyGate(dir,gate,options).decision,'pass');
  ok('order','check','--est-videos','1');
});

for (const prior of [false,true]) {
  test('SC4 未签的外传增补不能免用户确认，已有外传签批 '+prior,t=>{
    const fx = setup(t,true);
    if (prior) extendEgress(fx,'first.png',true);
    extendEgress(fx,'pending.png',false);
    assert.equal(fx.add().status,0);
    assert.equal(fx.request('g0','--video-model','minimax-h3').needs_user,true);
  });
}

test('SC4 补登不改变含角色或无关镜头的契约，旧渲染仍匹配，验片包使用新图', t => {
  const {dir,file,options,ok,request,sign,id,add,shot,boardDir} = setup(t,true);
  const shots = read(file('shots.json')).shots;
  const character = read(file('film.json')).characters.find(c => c.id === id);
  assert.ok(shot.characters.includes(character.name));
  const unrelated = shots.find(s => !s.characters?.some(c => c === id || c === character.name));
  assert.ok(unrelated);
  const render = readOrders(dir).findLast(row => row.shot === 'S35' && row.step === 'render');
  const spec = shots.find(s => s.id === 'S35');
  const recorded = appendRenderRecord(dir, {
    shot:spec.id, version:spec.version, files:[render.files[0].path], frameCount:render.frame_count,
    sceneSha256:sceneSourceSha256(file('shots/S35/scene')).sha256, chromeVersion:'1', threeVersion:'1',
  });
  const preview = () => ok('assemble','--board',boardDir,'--segment','14','--min-free-bytes','1');
  const hashes = () => [shot,unrelated,spec].map(s => buildShotContract(dir,s.id,options).contract_sha256);
  const before = hashes();
  // 无媒体工具的 CI 仍核对原有渲染记录和实际契约，不把缺少解码器当成预览成功。
  const canPreview = process.env.GITHUB_ACTIONS !== 'true' || hasFfmpegTools();
  const checkRender = () => {
    const current = readOrders(dir).findLast(row => row.shot === spec.id && row.step === 'render');
    assert.deepEqual(current,recorded);
    assert.equal(current.contract_sha256,buildShotContract(dir,spec.id).contract_sha256);
    assert.equal(current.files[0].sha256,sha256File(file(render.files[0].path)));
    if (canPreview) {
      preview();
      const card = readOrders(dir).findLast(row => row.type === 'preview');
      assert.equal(card.renders[0].sha256,current.files[0].sha256);
    }
  };
  t.diagnostic(canPreview ? '实跑补登前后分段预览' : 'CI 缺少媒体工具，仅核对渲染记录、契约与验片包，未合成预览');
  checkRender();
  assert.equal(add().status,0);
  assert.deepEqual(hashes(),before);
  sign(request('g0','--video-model','minimax-h3'));
  assert.deepEqual(hashes(),before);
  checkRender();
  writePng(file('sample.png'),createImage(160,90,184));
  const pack = ok('qc','pack','--shot',shot.id,'--attempt','1','--kind','keyframe',
    '--endpoint','first','--image',file('sample.png'),'--no-program','夹具');
  assert.equal(sha256File(join(pack.pack_dir,'ref-'+id+'-01.png')),sha256File(file('sheet.png')));
});

test('SC4 新片连续补登后保留原图，角色设定文字变化仍使契约失效', t => {
  const {dir,file,options,shot,request,sign,add} = setup(t,false,false,true);
  const contract = () => buildShotContract(dir,shot.id,options);
  const initial = contract();
  assert.ok(initial.items.some(item => item.text.includes('initial.png')));
  writePng(file('second.png'),createImage(115,100,127));
  for (const name of ['sheet.png','second.png']) {
    assert.equal(add(name).status,0);
    assert.equal(contract().contract_sha256,initial.contract_sha256);
    sign(request('g0','--video-model','minimax-h3'));
    assert.equal(contract().contract_sha256,initial.contract_sha256);
  }
  const film = read(file('film.json'));
  film.characters[0].design = '红色外套';
  write(file('film.json'),film);
  assert.notEqual(contract().contract_sha256,initial.contract_sha256);
});

test('人物框补登只增加修订，重签保留原镜头契约', t => {
  const {dir,file,options,request,sign,marker,id,add} = setup(t,true);
  const contracts = () => read(file('shots.json')).shots.map(s => buildShotContract(dir,s.id,options).contract_sha256);
  const original = contracts();
  const fixed = () => ['bible.json','shots.json'].map(n => sha256File(file(n)));
  const hashes = fixed();
  const before = snapshot(dir);
  for (const invalid of ['1,0,90,80','0,1,90,80','0,0,0,1','0,0,1,0','0.5,0,2,2','-1,0,1,1']) {
    const bad = add(undefined,id,'--region',invalid);
    assert.equal(bad.status,3,bad.stdout + bad.stderr);
    assert.deepEqual(snapshot(dir),before);
  }
  const first = add();
  assert.equal(first.status,0,first.stdout + first.stderr);
  sign(request('g0','--video-model','minimax-h3'));
  const count = read(marker).revisions.length;
  const result = add(undefined,id,'--region','1,2,89,78');
  assert.equal(result.status,0,result.stdout + result.stderr);
  const refs = read(file('film.json')).characters.find(c => c.id === id).refs.filter(r => r.file === 'sheet.png');
  assert.equal(refs.length,1);
  assert.deepEqual(refs[0].region,{x:1,y:2,w:89,h:78});
  assert.equal(read(marker).revisions.length,count+1);
  assert.deepEqual(read(marker).revisions.at(-1).ref.region,refs[0].region);
  const req = request('g0','--video-model','minimax-h3');
  assert.equal(req.needs_user,false);
  sign(req);
  for (const gate of ['g0','g1','egress','scope']) assert.equal(verifyGate(dir,gate,options).decision,'pass');
  assert.deepEqual(contracts(),original);
  assert.deepEqual(fixed(),hashes);
});

test('SC6 新片已签参考图只补或改人物框可重签，夹带修改仍需用户确认', t => {
  const {file,add,id,request,sign,ok} = setup(t,false,false,true,true);
  const ask = () => request('g0','--video-model','minimax-h3');
  const update = box => {
    const result = add('initial.png',id,'--region',box);
    assert.equal(result.status,0,result.stdout+result.stderr);
    const req = ask();
    assert.equal(req.needs_user,false,req.needs_user_reasons.join(''));
    return req;
  };
  sign(update('0,0,45,80'));
  assert.equal(ok('gate','status','--gate','g0').request.needs_user,false);
  update('3,4,42,79');
  const path = file('film.json');
  const framed = read(path);
  cpSync(file('initial.png'),file('copy.png'));
  for (const [field,value] of Object.entries({
    label:'改了说明', file:'copy.png', sha256:'1'.repeat(64), derivedFrom:'新来源',
    region:{x:1,y:0,w:100,h:90},
  })) {
    const altered = structuredClone(framed);
    altered.characters[0].refs[0][field] = value;
    write(path,altered);
    assert.equal(ask().needs_user,true,field);
  }
  const duplicate = structuredClone(framed);
  duplicate.characters[0].refs.push({...duplicate.characters[0].refs[0]});
  write(path,duplicate);
  assert.equal(ask().needs_user,true,'重复登记');
  const other = structuredClone(framed);
  other.characters[1].design = '红衣';
  write(path,other);
  assert.equal(ask().needs_user,true,'其他角色');
  write(path,framed);
  for (const name of ['bible.json','shots.json']) {
    const material = file(name);
    const original = readFileSync(material);
    write(material,{...read(material),title:'夹带改动'});
    assert.equal(ask().needs_user,true,name);
    writeFileSync(material,original);
  }
  assert.equal(ask().needs_user,false);
});
