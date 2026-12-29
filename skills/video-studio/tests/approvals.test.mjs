import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, linkSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempEnv, FIXTURES_DIR, writeSyntheticPng } from './fixtures/helpers.mjs';
import { createTestSigningEnv } from './fixtures/approvals/signing-helpers.mjs';
import { verifyGate } from '../scripts/lib/approvals.mjs';

function signedFilm(t) {
  const {root, env, cleanup} = createTempEnv();
  t.after(cleanup);
  const signing = createTestSigningEnv(root, env);
  const dir = join(root,'film');
  cpSync(join(FIXTURES_DIR,'film-sample'),dir,{recursive:true});
  writeFileSync(join(dir,'orders.jsonl'),'');
  const pack = join(dir,'review/pack');
  mkdirSync(pack,{recursive:true});
  writeSyntheticPng(join(pack,'board.png'),1920,1080,'board');
  const run = (...args) => signing.runVs([...args,'--film',dir,'--json'],signing.envVerify);
  const ok = r => { assert.equal(r.status,0,r.stdout+r.stderr); return JSON.parse(r.stdout); };
  const req = ok(run('gate','request','--gate','g0','--pack',pack,'--video-model','minimax-h3'));
  ok(signing.runVs(['gate','sign','--request',req.request_path,'--decision','pass','--words','同意开拍','--json'],signing.envSign));
  return { root, dir, run, signing, pack };
}

test('非迁入片的签名覆盖文件变动仍返回原错误码和完整文案', t => {
  const { dir, signing, pack } = signedFilm(t);
  const verify = () => verifyGate(dir, 'g0', { env: signing.envVerify, pubPath: signing.pubPath });
  assert.equal(verify().gate, 'g0');
  writeSyntheticPng(join(pack, 'board.png'), 1920, 1080, 'changed');
  assert.throws(verify, {
    ruleCode: 'NOT_APPROVED',
    message: '未通过批准校验（FINGERPRINT_MISMATCH）：签名覆盖的文件指纹不一致：review/pack/board.png',
  });
});

test('开拍后读写审批记录都拒绝链接和损坏的 JSONL', t => {
  const { root, dir, run } = signedFilm(t);
  const shots = join(dir,'shots.json');
  const data = JSON.parse(readFileSync(shots));
  data.shots[0].duration_sec += 1;
  writeFileSync(shots,JSON.stringify(data));
  const file = join(dir,'lead-decisions.jsonl');
  const outside = join(root,'outside');
  writeFileSync(outside,'');
  for (const create of [symlinkSync,linkSync,(_, path) => writeFileSync(path,'{')]) {
    create(outside,file);
    for (const result of [run('scope','--check'),run('scope','--decision','scope','--actor','lead','--basis','核对分镜')]) {
      assert.equal(result.status,2,result.stdout+result.stderr);
      assert.match(result.stdout,/INVALID_DECISIONS/);
    }
    assert.equal(readFileSync(outside,'utf8'),'');
    unlinkSync(file);
  }
});

test('非迁入片的旧 g1 剪辑表即使有后签 g3 仍报原指纹错误', t => {
  const { root, env, cleanup } = createTempEnv();
  t.after(cleanup);
  const signing = createTestSigningEnv(root, env);
  const dir = join(root, 'film');
  cpSync(join(FIXTURES_DIR, 'film-sample'), dir, { recursive: true });
  mkdirSync(join(dir, 'edit'), { recursive: true });
  writeSyntheticPng(join(dir, 'preview.png'), 1920, 1080, 'preview');
  const approve = gate => {
    const request = signing.runVs(['gate', 'request', '--film', dir, '--gate', gate,
      '--file', 'preview.png,edit/edl.json', '--json']);
    assert.equal(request.status, 0, request.stdout + request.stderr);
    const result = signing.runVs(['gate', 'sign', '--request', JSON.parse(request.stdout).request_path,
      '--decision', 'pass', '--words', '同意当前版本', '--json'], signing.envSign);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  };
  const file = join(dir, 'edit/edl.json');
  writeFileSync(file, '{"schema":1}');
  approve('g1');
  const verify = gate => verifyGate(dir, gate, { env: signing.envVerify, pubPath: signing.pubPath });
  assert.equal(verify('g1').decision, 'pass');
  writeFileSync(file, '{"schema":3}');
  approve('g3');
  assert.equal(verify('g3').decision, 'pass');
  assert.throws(() => verify('g1'), {
    ruleCode: 'NOT_APPROVED',
    message: '未通过批准校验（FINGERPRINT_MISMATCH）：签名覆盖的文件指纹不一致：edit/edl.json',
  });
});
