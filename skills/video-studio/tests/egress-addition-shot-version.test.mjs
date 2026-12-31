import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempEnv, writeSyntheticPng } from './fixtures/helpers.mjs';
import { buildLegacyV8Fixture } from './fixtures/legacy-v8/build.mjs';
import { runStep } from './fixtures/legacy-v8/harness.mjs';

function fixture(t) {
  const tmp = createTempEnv();
  t.after(tmp.cleanup);
  const fx = buildLegacyV8Fixture(tmp.root);
  const dir = fx.filmDir;
  const asset = 'refs/approved/ref-01.png';
  const run = (...args) => runStep(fx, 'vs', [...args, args[0] === 'adopt' ? '--project' : '--film', dir, '--json'], { sign: args[1] === 'sign' });
  function ok(...args) {
    const result = run(...args);
    assert.equal(result.status, 0, args.join(' ') + (result.stdout + result.stderr).slice(0, 900));
    return result.json;
  }
  function approve(gate, ...args) {
    const req = ok('gate', 'request', '--gate', gate, '--file', asset, ...args);
    ok('gate', 'sign', '--request', req.request_path, '--decision', 'pass', '--words', '同意测试');
    return req.request;
  }
  const open = () => approve('g0', '--video-model', 'minimax-h3');
  const bump = () => ok('adopt', 'shot-version', '--shot', 'S35', '--reason', '换场景');
  ok('adopt', 'rebase', '--character-map', fx.characterMapPath, '--board', fx.boardDir);
  bump();
  open();
  ok('resume', '--by', 'BUILD', '--quote', '恢复全片制作');
  const addition = approve('egress', '--file', 'shots.json', '--file', 'bible.json');
  assert.ok(addition.egress_revision);
  assert.ok(addition.files.some(item => item.path === 'shots.json'));
  bump();
  const verify = ['gate', 'verify', '--gate', 'egress'];
  const order = ['order', 'check', '--est-videos', '1'];
  return { dir, ok, run, open, bump, verify, order, asset };
}

test('SC1 外传增补从签署时的镜头清单承接到重签的开拍关卡', t => {
  const { ok, open, verify, order, asset } = fixture(t);
  open();
  ok(...verify);
  ok(...order);
  ok('egress', 'check', '--asset', asset, '--service', 'mivo');
});

function assertNoBalance(result) {
  assert.notEqual(result.status, 0);
  assert.equal(result.json.code, 'REPLICA_MISMATCH');
  assert.deepEqual(result.json.approved, { images: 0, videos: 0, video_sec: 0 });
  assert.ok(Object.values(result.json.remaining).every(value => value <= 0));
}

test('SC2 标记链完整但签署后的首条修订接不上增补指纹', t => {
  const { dir, ok, run, open, bump, verify, order } = fixture(t);
  bump();
  const path = join(dir, 'legacy-migration.json');
  const marker = JSON.parse(readFileSync(path));
  // 中间一次升版记在增补签署前，整条链仍连续，签署后却只剩最后一次升版。
  const revisions = marker.revisions;
  revisions.at(-2).at = revisions.at(-3).at;
  writeFileSync(path, JSON.stringify(marker, null, 2) + '\n');
  open();
  ok('gate', 'verify', '--gate', 'g0');
  const result = run(...verify);
  assert.notEqual(result.status, 0);
  assert.equal(result.json.reason, 'FINGERPRINT_MISMATCH');
  assert.match(result.json.message, /shots\.json/);
  assertNoBalance(run(...order));
});

for (const [name, file, change] of [
  ['手改镜头清单', 'shots.json', doc => { (doc.shots ?? doc)[0].version++; }],
  ['手改设定集', 'bible.json', doc => { doc.note = '未经修订'; }],
  ['迁入标记的修订链断开', 'legacy-migration.json', doc => { doc.revisions.at(-1).previous_files.shots_sha256 = '0'.repeat(64); }],
  ['外传规则改变', 'film.json', doc => { doc.egress_allowlist.pop(); }],
  ['开拍早于末次修订'],
]) {
  test('SC2 拒绝' + name, t => {
    const { dir, open, run, verify, order } = fixture(t);
    if (file) {
      open();
      const path = join(dir, file);
      const doc = JSON.parse(readFileSync(path));
      change(doc);
      writeFileSync(path, JSON.stringify(doc, null, 2) + '\n');
    }
    const gate = run(...verify);
    assert.notEqual(gate.status, 0);
    assert.equal(gate.json.ok, false);
    assertNoBalance(run(...order));
  });
}

test('SC3 开拍后签的外传增补在一镜升版后：未改镜头 egress check 退出 0，被改镜头退出 3，且按片授权照常放行未改镜头', t => {
  const { dir, ok, run, asset } = fixture(t);
  // fixture(t) 已完成 open() -> approve('egress', shots.json, bible.json) -> bump('S35')，此时未重签 g0。
  mkdirSync(join(dir, 'shots', 'S01', 'v1'), { recursive: true });
  mkdirSync(join(dir, 'shots', 'S35', 'v2'), { recursive: true });
  writeSyntheticPng(join(dir, 'shots', 'S01', 'v1', 'kf.png'), 256, 256, 's01-kf');
  writeSyntheticPng(join(dir, 'shots', 'S35', 'v2', 'kf.png'), 256, 256, 's35-kf');

  // 1. 未改镜头 S01：按路径推断或显式 --shot 均退出 0
  const s01ByPath = ok('egress', 'check', '--asset', 'shots/S01/v1/kf.png', '--service', 'mivo');
  assert.equal(s01ByPath.allowed, true);
  assert.equal(s01ByPath.shot, 'S01');
  const s01ByFlag = ok('egress', 'check', '--asset', asset, '--service', 'mivo', '--shot', 'S01');
  assert.equal(s01ByFlag.allowed, true);
  assert.equal(s01ByFlag.shot, 'S01');

  // 2. 被改镜头 S35：按路径推断或显式 --shot 均退出 3
  const s35ByPath = run('egress', 'check', '--asset', 'shots/S35/v2/kf.png', '--service', 'mivo');
  assert.equal(s35ByPath.status, 3, s35ByPath.stdout + s35ByPath.stderr);
  assert.match(s35ByPath.json.message, /重签/);
  const s35ByFlag = run('egress', 'check', '--asset', asset, '--service', 'mivo', '--shot', 'S35');
  assert.equal(s35ByFlag.status, 3, s35ByFlag.stdout + s35ByFlag.stderr);
  assert.match(s35ByFlag.json.message, /重签/);

  // 3. 禁止拿未改镜头的 --shot 冒充被改镜头素材
  const spoof = run('egress', 'check', '--asset', 'shots/S35/v2/kf.png', '--service', 'mivo', '--shot', 'S01');
  assert.equal(spoof.status, 3, spoof.stdout + spoof.stderr);
  assert.equal(spoof.json.code, 'EGRESS_DENIED');

  // 4. standing check 对未改镜头照常通过，对被改镜头拒绝
  const filmPath = join(dir, 'film.json');
  const film = JSON.parse(readFileSync(filmPath, 'utf8'));
  // 确保有按片授权意图与套装（不改动 film.json，用定角色组或已有意图验证）
  ok('intent', 'add', '--id', 'auth-1048', '--quote', '本片在已签范围内由主控直接推进，不再逐单询问', '--message', 'test-1048');
  ok('standing', 'record', '--intent', 'auth-1048');
  if (!film.style?.kit) {
    mkdirSync(join(dir, 'cast', 'kit'), { recursive: true });
    const snap = JSON.stringify({ kit: { id: 'studio', model: 'synthetic', version: '9', channels: ['mivo-9', 'mj-web-9'] } });
    const sha = createHash('sha256').update(snap).digest('hex');
    writeFileSync(join(dir, 'cast', 'kit', `${sha}.json`), snap);
    writeFileSync(join(dir, 'cast', 'kit', 'current'), sha + '\n');
  }
  const standingS01 = ok('standing', 'check', '--channel', 'mivo', '--shot', 'S01', '--assets', 'shots/S01/v1/kf.png', '--request-key', 'rk-s01');
  assert.equal(standingS01.ok, true);
  assert.equal(standingS01.shot, 'S01');
  const standingS35 = run('standing', 'check', '--channel', 'mivo', '--shot', 'S35', '--assets', 'shots/S35/v2/kf.png', '--request-key', 'rk-s35');
  assert.equal(standingS35.status, 2, standingS35.stdout + standingS35.stderr);
  assert.equal(standingS35.json.ok, false);
});

test('SC3 开拍后真实增补白名单规则并签发外传后再升版一镜：未改镜头仍可过 egress/order/standing check，被改镜头被拒', t => {
  const tmp = createTempEnv('vs-egress-allowlist-pershot-');
  t.after(tmp.cleanup);
  const fx = buildLegacyV8Fixture(tmp.root);
  const dir = fx.filmDir;
  const asset = 'refs/approved/ref-01.png';
  const filmPath = join(dir, 'film.json');
  const film = JSON.parse(readFileSync(filmPath, 'utf8'));
  film.style = { ...film.style, kit: { id: 'studio', model: 'synthetic', version: '9', channels: ['mj-web-9', 'mivo-9'] } };
  writeFileSync(filmPath, JSON.stringify(film, null, 2) + '\n');
  const markerPath = join(dir, 'legacy-migration.json');
  const marker = JSON.parse(readFileSync(markerPath, 'utf8'));
  marker.film_sha256 = createHash('sha256').update(readFileSync(filmPath)).digest('hex');
  writeFileSync(markerPath, JSON.stringify(marker, null, 2) + '\n');

  const run = (...args) => runStep(fx, 'vs', [...args, args[0] === 'adopt' ? '--project' : '--film', dir, '--json'], { sign: args[1] === 'sign' });
  const ok = (...args) => {
    const res = run(...args);
    assert.equal(res.status, 0, args.join(' ') + (res.stdout + res.stderr).slice(0, 900));
    return res.json;
  };
  ok('adopt', 'rebase', '--character-map', fx.characterMapPath, '--board', fx.boardDir);
  const g0Req = ok('gate', 'request', '--gate', 'g0', '--file', asset, '--file', 'shots.json', '--file', 'bible.json', '--video-model', 'minimax-h3');
  ok('gate', 'sign', '--request', g0Req.request_path, '--decision', 'pass', '--words', '同意开拍');
  ok('resume', '--by', 'BUILD', '--quote', '恢复全片制作');
  ok('intent', 'add', '--id', 'auth-1048-b', '--quote', '本片在已签范围内由主控直接推进，不再逐单询问', '--message', 'test-1048-b');
  ok('standing', 'record', '--intent', 'auth-1048-b');

  mkdirSync(join(dir, 'shots', 'S01', 'v1'), { recursive: true });
  writeSyntheticPng(join(dir, 'shots', 'S01', 'v1', 'edit.png'), 256, 256, 's01-edit');
  writeFileSync(join(dir, 'req-s01.txt'), '申请单镜局部编辑');
  ok('egress', 'allowlist-add', '--pattern', 'shots/S01/v1/edit.png', '--services', 'mj-web,mivo',
    '--reason', '单镜局部编辑', '--insert-before', film.egress_allowlist[0].pattern, '--request', 'req-s01.txt');
  const egReq = ok('gate', 'request', '--gate', 'egress', '--file', 'shots/S01/v1/edit.png', '--file', 'shots.json', '--file', 'bible.json');
  ok('gate', 'sign', '--request', egReq.request_path, '--decision', 'pass', '--words', '同意增补');

  // 升版另一镜 S35
  ok('adopt', 'shot-version', '--shot', 'S35', '--reason', '换场景');

  ok('egress', 'check', '--asset', 'shots/S01/v1/edit.png', '--service', 'mj-web');
  ok('order', 'check', '--shot', 'S01', '--est-videos', '1');
  ok('standing', 'check', '--channel', 'mj-web', '--assets', 'shots/S01/v1/edit.png', '--request-key', 'rk-mj-s01');

  assert.equal(run('egress', 'check', '--asset', asset, '--service', 'mivo', '--shot', 'S35').status, 3);
  assert.equal(run('order', 'check', '--shot', 'S35', '--est-videos', '1').status, 3);
  assert.equal(run('standing', 'check', '--channel', 'mj-web', '--shot', 'S35', '--request-key', 'rk-mj-s35').status, 2);
});
