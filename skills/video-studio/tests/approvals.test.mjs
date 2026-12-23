import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, linkSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempEnv, FIXTURES_DIR, writeSyntheticPng } from './fixtures/helpers.mjs';
import { createTestSigningEnv } from './fixtures/approvals/signing-helpers.mjs';

test('开拍后读写审批记录都拒绝链接和损坏的 JSONL', t => {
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
