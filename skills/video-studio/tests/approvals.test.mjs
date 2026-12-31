import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, linkSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempEnv, FIXTURES_DIR, writeSyntheticPng } from './fixtures/helpers.mjs';
import { createTestSigningEnv } from './fixtures/approvals/signing-helpers.mjs';
import { buildLegacyV8Fixture } from './fixtures/legacy-v8/build.mjs';
import { runStep } from './fixtures/legacy-v8/harness.mjs';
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

function legacyPerShotFixture(t, { oldFormatG0 = false } = {}) {
  const tmp = createTempEnv('vs-approvals-pershot-');
  t.after(tmp.cleanup);
  const fx = buildLegacyV8Fixture(tmp.root);
  const dir = fx.filmDir;
  const asset = 'refs/approved/ref-01.png';
  const run = (...args) => runStep(fx, 'vs', [...args, args[0] === 'adopt' ? '--project' : '--film', dir, '--json'], { sign: args[1] === 'sign' });
  const ok = (...args) => {
    const res = run(...args);
    assert.equal(res.status, 0, args.join(' ') + (res.stdout + res.stderr).slice(0, 900));
    return res.json;
  };
  ok('adopt', 'rebase', '--character-map', fx.characterMapPath, '--board', fx.boardDir);
  const req = ok('gate', 'request', '--gate', 'g0', '--file', asset, '--file', 'shots.json', '--file', 'bible.json', '--video-model', 'minimax-h3');
  if (oldFormatG0) {
    // 模拟旧格式开拍请求（没有 shot_fingerprints 字段）
    const raw = JSON.parse(readFileSync(req.request_path, 'utf8'));
    delete raw.shot_fingerprints;
    writeFileSync(req.request_path, JSON.stringify(raw, null, 2) + '\n');
  }
  ok('gate', 'sign', '--request', req.request_path, '--decision', 'pass', '--words', '同意开拍');
  ok('resume', '--by', 'BUILD', '--quote', '恢复全片制作');
  const verify = (gate, extra = {}) => verifyGate(dir, gate, { env: fx.env, pubPath: fx.signing.pubPath, ...extra });
  return { fx, dir, asset, run, ok, verify };
}

test('SC2 同夹具改 bible.json 一个字节或改外传白名单一条，全片照旧失效（含未改镜头）', t => {
  for (const kind of ['bible', 'egress']) {
    const { dir, asset, run, ok, verify } = legacyPerShotFixture(t);
    ok('adopt', 'shot-version', '--shot', 'S35', '--reason', '换场景');
    const covered = verify('g0', { shot: 'S01' });
    assert.deepEqual(covered.changed_shots, ['S35']);
    assert.throws(() => verify('g0', { shot: 'S35' }), err => err.ruleCode === 'NOT_APPROVED' && /重签/.test(err.message));

    if (kind === 'bible') {
      const biblePath = join(dir, 'bible.json');
      writeFileSync(biblePath, readFileSync(biblePath, 'utf8') + ' ');
    } else {
      const filmPath = join(dir, 'film.json');
      const film = JSON.parse(readFileSync(filmPath, 'utf8'));
      film.egress_allowlist.push({ pattern: 'tampered/**', services: ['mivo'] });
      writeFileSync(filmPath, JSON.stringify(film, null, 2) + '\n');
    }

    assert.throws(() => verify('g0', { shot: 'S01' }), { ruleCode: 'NOT_APPROVED' });
    assert.equal(run('order', 'check', '--shot', 'S01', '--est-videos', '1').status, 3);
    assert.equal(run('egress', 'check', '--asset', asset, '--service', 'mivo', '--shot', 'S01').status, 3);
  }
});

test('SC2 旧格式批准（无每镜指纹）下一镜升版，全片照旧失效（含未改镜头）', t => {
  const { asset, run, ok, verify } = legacyPerShotFixture(t, { oldFormatG0: true });
  ok('adopt', 'shot-version', '--shot', 'S35', '--reason', '换场景');
  assert.throws(() => verify('g0', { shot: 'S01' }), { ruleCode: 'NOT_APPROVED' });
  assert.equal(run('order', 'check', '--shot', 'S01', '--est-videos', '1').status, 3);
  assert.equal(run('egress', 'check', '--asset', asset, '--service', 'mivo', '--shot', 'S01').status, 3);
});

test('SC2 非迁入片改 shots.json 顶层元信息或镜头顺序，未改镜头也照旧失效', t => {
  for (const mutate of [
    doc => { doc.schema = 99; },
    doc => { doc.shots.reverse(); },
  ]) {
    const { dir, signing, run } = signedFilm(t);
    const req = JSON.parse(run('gate', 'request', '--gate', 'g0', '--pack', 'review/pack', '--file', 'shots.json', '--video-model', 'minimax-h3').stdout);
    const signRes = signing.runVs(['gate', 'sign', '--request', req.request_path, '--decision', 'pass', '--words', '同意开拍', '--json'], signing.envSign);
    assert.equal(signRes.status, 0, signRes.stdout + signRes.stderr);
    const shotsPath = join(dir, 'shots.json');
    const doc = JSON.parse(readFileSync(shotsPath, 'utf8'));
    mutate(doc);
    writeFileSync(shotsPath, JSON.stringify(doc, null, 2) + '\n');
    assert.throws(() => verifyGate(dir, 'g0', { env: signing.envVerify, pubPath: signing.pubPath, shot: 'S06' }), {
      ruleCode: 'NOT_APPROVED',
    });
  }
});

test('SC2 未把 bible.json 列入 --file 时，改 bible.json 同时改单镜仍全片失效（含开拍与外传增补）', t => {
  for (const mode of ['g0-only', 'post-opening-egress']) {
    const { root, env, cleanup } = createTempEnv('vs-bible-combined-');
    t.after(cleanup);
    const signing = createTestSigningEnv(root, env);
    const dir = join(root, 'film');
    cpSync(join(FIXTURES_DIR, 'film-sample'), dir, { recursive: true });
    writeFileSync(join(dir, 'orders.jsonl'), '');
    const pack = join(dir, 'review', 'pack');
    mkdirSync(pack, { recursive: true });
    writeSyntheticPng(join(pack, 'board.png'), 1920, 1080, 'board');
    const photoRel = 'refs/photos/p.png';
    mkdirSync(join(dir, 'refs', 'photos'), { recursive: true });
    writeSyntheticPng(join(dir, photoRel), 512, 512, 'photo');
    const run = (...args) => signing.runVs([...args, '--film', dir, '--json'], args[1] === 'sign' ? signing.envSign : signing.envVerify);
    const ok = (...args) => {
      const res = run(...args);
      assert.equal(res.status, 0, res.stdout + res.stderr);
      return JSON.parse(res.stdout);
    };

    const g0Req = ok('gate', 'request', '--gate', 'g0', '--pack', pack, '--file', 'shots.json', '--video-model', 'minimax-h3');
    ok('gate', 'sign', '--request', g0Req.request_path, '--decision', 'pass', '--words', '同意开拍');

    if (mode === 'post-opening-egress') {
      const extraRel = 'shots/S06/v1/extra.png';
      mkdirSync(join(dir, 'shots', 'S06', 'v1'), { recursive: true });
      writeSyntheticPng(join(dir, extraRel), 512, 512, 'extra');
      ok('egress', 'allowlist-add', '--pattern', extraRel, '--services', 'mivo', '--reason', '局部编辑');
      const egReq = ok('gate', 'request', '--gate', 'egress', '--file', extraRel, '--file', 'shots.json');
      ok('gate', 'sign', '--request', egReq.request_path, '--decision', 'pass', '--words', '同意增补外传');
    }

    // 组合变更：给未列入 --file 的 bible.json 加一空格，同时改 S07.must_keep
    const biblePath = join(dir, 'bible.json');
    writeFileSync(biblePath, readFileSync(biblePath, 'utf8') + ' ');
    const shotsPath = join(dir, 'shots.json');
    const shotsDoc = JSON.parse(readFileSync(shotsPath, 'utf8'));
    shotsDoc.shots.find(s => s.id === 'S07').must_keep.push('组合改动约束');
    writeFileSync(shotsPath, JSON.stringify(shotsDoc, null, 2) + '\n');

    assert.throws(() => verifyGate(dir, 'g0', { env: signing.envVerify, pubPath: signing.pubPath, shot: 'S06' }), {
      ruleCode: 'NOT_APPROVED',
    });
    if (mode === 'post-opening-egress') {
      assert.throws(() => verifyGate(dir, 'egress', { env: signing.envVerify, pubPath: signing.pubPath, shot: 'S06' }), {
        ruleCode: 'NOT_APPROVED',
      });
    }
    const orderRes = run('order', 'check', '--shot', 'S06', '--est', '1');
    assert.equal(orderRes.status, 3, `${mode}: ${orderRes.stdout}${orderRes.stderr}`);
    const egressRes = run('egress', 'check', '--asset', photoRel, '--service', 'mivo', '--again', 'repeat', '--shot', 'S06');
    assert.ok([2, 3].includes(egressRes.status), `${mode}: expected 2 or 3, got ${egressRes.status}: ${egressRes.stdout}${egressRes.stderr}`);
  }
});
