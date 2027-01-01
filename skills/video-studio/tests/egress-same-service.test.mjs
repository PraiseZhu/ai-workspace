import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FIXTURES_DIR, createTempEnv, writeSyntheticPng } from './fixtures/helpers.mjs';
import { createTestSigningEnv } from './fixtures/approvals/signing-helpers.mjs';
import { sha256File } from '../scripts/lib/film.mjs';

const image = 'shots/S06/v1/frame.png';
const intent = 'film-grant';
function setup(t, { imagePath = image, template = false } = {}) {
  const tmp = createTempEnv();
  t.after(tmp.cleanup);
  const dir = join(tmp.root, 'film');
  const file = rel => join(dir, rel);
  cpSync(join(FIXTURES_DIR, 'film-sample'), dir, { recursive: true });
  const signing = createTestSigningEnv(tmp.root, tmp.env);
  const film = JSON.parse(readFileSync(file('film.json')));
  if (template) film.egress_allowlist = JSON.parse(readFileSync(
    new URL('../templates/film/film.json', import.meta.url))).egress_allowlist;
  film.director_session = 'studio::director';
  film.status = 'draft';
  film.video.approved_model = null;
  film.style.kit = { id: 'studio', model: 'synthetic', version: '9', channels: ['mivo-9','mj-web-9'] };
  writeFileSync(file('film.json'), JSON.stringify(film,null,2) + '\n');
  writeSyntheticPng(file('board.png'), 256, 256, 'board');
  writeSyntheticPng(file(imagePath), 256, 256, 'generated');
  const sha256 = sha256File(file(imagePath));
  const receipt = { type:'collect', source:'collect', step:'keyframe', service:'mivo', shot:imagePath === image ? 'S06' : 'CAST',
    order_id:'frame-order', platform_order_id:'frame-task', files:[{path:imagePath,sha256}] };
  writeFileSync(file('orders.jsonl'), JSON.stringify(receipt) + '\n');
  const run = (args, status = 0, session = 'studio::director') => {
    const env = args[1] === 'sign' ? signing.envSign : signing.envVerify;
    const r = signing.runVs([...args, '--film', dir, '--json'], {...env, CINDY_SESSION_ID:session});
    assert.equal(r.status, status, args.join(' ') + (r.stdout+r.stderr).slice(0,600));
    return JSON.parse(r.stdout);
  };
  for (const gate of ['g0','egress']) {
    if (gate === 'egress') {
      writeSyntheticPng(file('signed.png'),256,256,'signed');
      run(['egress','allowlist-add','--pattern','signed.png','--services',template ? 'mj-web' : 'mivo','--insert-before','refs/photos/**','--reason','首次签批']);
    }
    const req = run(['gate','request','--gate',gate,'--file','board.png',...(gate === 'egress' ? ['--file','signed.png'] : []),
      ...(gate === 'g0' ? ['--video-model','minimax-h3'] : [])]);
    run(['gate','sign','--request',req.request_path,'--decision','pass','--words','测试签批']);
  }
  run(['intent','add','--id',intent,'--quote','授权本片在已签服务内制作','--message','fixture']);
  run(['standing','record','--intent',intent]);
  const add = (path=image, service='mivo') => ['egress','allowlist-add','--pattern',path,
    '--services',service,'--standing-intent',intent,'--reason','补传首帧'];
  const check = (path=image, service='mivo') => ['egress','check','--asset',path,'--service',service];
  return { file, run, add, check, sha256 };
}

test('SC1/4 只有主控可登记，补传不修改白名单和批准版本，换图失效', t => {
  const { file, run, add, check, sha256 } = setup(t);
  const verify = () => run(['gate','verify','--gate','egress']).version;
  const version = verify();
  assert.ok(version);
  const before = sha256File(file('film.json'));
  run(check(),3);
  run([...add(),'--session','studio::director'],3,'maker');
  run(add(),3,'other::director');
  run([...add(),'--dry-run']);
  assert.equal(existsSync(file('standing/egress.jsonl')),false);
  run(check(),3);
  run(add());
  const row = JSON.parse(readFileSync(file('standing/egress.jsonl')));
  assert.equal(row.session,'studio::director');
  assert.ok(Number.isFinite(Date.parse(row.at)));
  assert.equal(row.sha256,sha256);
  assert.equal(row.service,'mivo');
  assert.equal(row.intent_id,intent);
  assert.equal(run(check()).allowed,true);
  assert.equal(verify(),version);
  assert.equal(sha256File(file('film.json')),before);
  writeSyntheticPng(file(image),256,256,'changed');
  run(check(),3);
});

test('SC2/3 新服务、真人、原片、原声、无回执图和审阅副本不可登记', t => {
  const { file, run, add, check } = setup(t);
  run(add());
  run(add(image,'mj-web'),3);
  run(check(image,'mj-web'),3);
  for (const path of ['refs/photos/person.png','original.mov','original.wav','unknown.png']) {
    writeSyntheticPng(file(path),256,256,path);
    run(add(path),3);
    // 模板已单独允许真人照片去 mivo，此处核对未授权的补传目标。
    run(check(path,path.startsWith('refs/photos/') ? 'mj-web' : 'mivo'),3);
  }
  writeSyntheticPng(file('review/private.png'),256,256,'review');
  cpSync(file('review/private.png'),file('copy.png'));
  for (const args of [add('copy.png'),check('copy.png')]) assert.equal(run(args,3).code,'REVIEW_COPY_FORBIDDEN');
});

test('SC3 暂停和授权撤回均使已登记证据失效', t => {
  const { run, add, check } = setup(t);
  run(add());
  run(check());
  run(['pause','--by','user','--quote','暂停']);
  run(check(),3);
  run(['resume','--by','user','--quote','恢复']);
  run([...check(),'--again','恢复后重传']);
  run(['standing','revoke','--by','user','--quote','撤回']);
  run(check(),3);
  run(add(),3);
});

test('SC1 默认模板只授权 Mivo 的通配路径可逐图补传给已签的 mj-web', t => {
  const { run, add, check } = setup(t,{template:true});
  run(check(image,'mj-web'),3);
  run(add(image,'mj-web'));
  assert.equal(run(check(image,'mj-web')).service,'mj-web');
  run(add(image,'mivo'),3);
  assert.equal(run(check()).matched_rule,'shots/**');
});

test('SC1 角色图的来源镜号不限制使用镜号，缺失素材按外传拒绝处理', t => {
  const asset = 'characters/hero/frame.png';
  const { run, add, check } = setup(t,{imagePath:asset});
  run(add(asset));
  assert.equal(run([...check(asset),'--shot','S06']).shot,'S06');
  assert.equal(run(check('shots/S99/missing.png'),3).code,'EGRESS_DENIED');
});
