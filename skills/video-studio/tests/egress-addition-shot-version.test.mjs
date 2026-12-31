import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempEnv } from './fixtures/helpers.mjs';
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
