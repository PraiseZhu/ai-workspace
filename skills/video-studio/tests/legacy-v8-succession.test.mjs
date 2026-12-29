import test from 'node:test';
import assert from 'node:assert/strict';
import { sign } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempEnv } from './fixtures/helpers.mjs';
import { buildLegacyV8Fixture } from './fixtures/legacy-v8/build.mjs';
import { runStep, snapshot } from './fixtures/legacy-v8/harness.mjs';
import { serializeApprovalDoc, signingInput, verifyGate } from '../scripts/lib/approvals.mjs';
import { readLegacyMigration, sha256File, sha256Json } from '../scripts/lib/film.mjs';

const read = file => JSON.parse(readFileSync(file, 'utf8'));
const asset = 'refs/approved/ref-01.png';
const marker = fx => join(fx.filmDir, 'legacy-migration.json');

function check(result, status = 0) {
  assert.equal(result.status, status, (result.stdout + result.stderr).slice(0, 800));
  return result.json;
}

function rebase(t, director = null) {
  const { root, cleanup } = createTempEnv();
  t.after(cleanup);
  const fx = buildLegacyV8Fixture(root);
  if (director) coverFilm(fx);
  if (director === 'before') replaceDirector(fx);
  fx.before = Object.fromEntries(['film', 'bible', 'shots'].map(name =>
    [name + '_sha256', sha256File(join(fx.filmDir, name + '.json'))]));
  check(runStep(fx, 'vs', ['adopt', 'rebase', '--project', fx.filmDir,
    '--character-map', fx.characterMapPath, '--board', fx.boardDir, '--reason', '更新合成定稿', '--json']));
  if (director === 'after') replaceDirector(fx);
  return fx;
}

function open(fx) {
  const req = check(runStep(fx, 'vs', ['gate', 'request', '--film', fx.filmDir,
    '--gate', 'g0', '--file', asset, '--video-model', 'minimax-h3', '--json']));
  check(runStep(fx, 'vs', ['gate', 'sign', '--request', req.request_path,
    '--decision', 'pass', '--words', '同意新版开拍', '--json'], { sign: true }));
}

function resume(fx) {
  check(runStep(fx, 'vs', ['resume', '--film', fx.filmDir, '--by', 'BUILD', '--quote', '恢复全片制作', '--json']));
}

function verify(fx, gate) {
  return verifyGate(fx.filmDir, gate, { env: fx.env, pubPath: fx.signing.pubPath });
}

function channels(fx, approved) {
  const before = snapshot(fx.filmDir);
  const order = runStep(fx, 'vs', ['order', 'check', '--film', fx.filmDir, '--est-videos', '1']);
  const egress = runStep(fx, 'vs', ['egress', 'check', '--film', fx.filmDir,
    '--asset', asset, '--service', 'mivo', '--json']);
  const policy = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { loadQcPolicy } from './scripts/lib/qc-policy.mjs';
    try {
      console.log(JSON.stringify(loadQcPolicy(process.argv[1], { pubPath: process.argv[2] }).dual_qc_shots));
    } catch (err) {
      console.error(err.ruleCode, err.message);
      process.exitCode = err.exitCode ?? 1;
    }
  `, fx.filmDir, fx.signing.pubPath], { cwd: new URL('../', import.meta.url), env: fx.env, encoding: 'utf8' });
  const after = snapshot(fx.filmDir);
  if (approved) {
    delete before['audit/egress-checks.jsonl'];
    delete after['audit/egress-checks.jsonl'];
  }
  assert.deepEqual(after, before);
  check(order, approved ? 0 : 3);
  check(egress, approved ? 0 : 3);
  check(policy, approved ? 0 : 2);
  if (approved) {
    assert.match(order.stdout, /BUDGET_OK/);
    assert.equal(egress.json.gate_approval.gate, 'egress');
    assert.deepEqual(JSON.parse(policy.stdout), ['S01', 'S02']);
  } else {
    assert.match(order.stdout + order.stderr, /FINGERPRINT_MISMATCH/);
    assert.match(egress.stdout, /FINGERPRINT_MISMATCH/);
    assert.match(policy.stderr, /POLICY_FINGERPRINT_MISMATCH/);
  }
}

test('SC1 未签新 g0 即使完整恢复也不能承接', t => {
  const fx = rebase(t);
  splitShots(fx);
  resume(fx);
  channels(fx, false);
});

test('SC1 新 g0 锁定迁入修订后可下单、外传和读取双路验片策略', t => {
  const fx = rebase(t);
  assert.deepEqual(read(marker(fx)).revisions[0].previous_files, fx.before);
  open(fx);
  resume(fx);
  channels(fx, true);
  assert.deepEqual(verify(fx, 'egress').succession, [
    { path: 'shots.json', revisions: [1], opening: 'approvals/g0-v1.json' },
  ]);
});

// 仅扩展合成旧 g1 的覆盖清单，同步请求、测试签名及外部副本。
function coverFilm(fx) {
  const { filename, requestPath } = fx.approvals.g1;
  const request = read(requestPath);
  request.files.unshift({ path: 'film.json', sha256: sha256File(join(fx.filmDir, 'film.json')) });
  request.manifest_sha256 = sha256Json(request.files);
  writeFileSync(requestPath, JSON.stringify(request));
  editApproval(fx, filename, doc => {
    doc.payload.files = request.files;
    doc.payload.manifest_sha256 = request.manifest_sha256;
    doc.payload.request_sha256 = sha256File(requestPath);
    doc.payload_sha256 = sha256Json(doc.payload);
    doc.signature.value = sign(null, signingInput(doc.payload), fx.signing.privPem).toString('base64');
  });
  assert.equal(verify(fx, 'g1').decision, 'pass');
}

function replaceDirector(fx) {
  const from = read(join(fx.filmDir, 'film.json')).director_session;
  const to = 'synthetic-new-director';
  const receipt = join(fx.root, 'director-receipt.json');
  writeFileSync(receipt, JSON.stringify({
    ok: true, session_id: to, current_route: { harness: 'codex', model: 'gpt-6.3-astra' },
  }));
  writeFileSync(join(fx.filmDir, 'workers.jsonl'), JSON.stringify({
    type: 'worker', role: 'lead', model_group: 'video-lead', session_id: from,
  }) + '\n');
  check(runStep(fx, 'vs', ['director', 'replace', '--film', fx.filmDir,
    '--from', from, '--to', to, '--to-digest', receipt, '--json']));
}

for (const timing of ['before', 'after']) {
  test('SC1 旧 g1 覆盖 film.json，' + (timing === 'before' ? '先换导演再 rebase' : '先 rebase 再换导演'), t => {
    const fx = rebase(t, timing);
    open(fx);
    resume(fx);
    channels(fx, true);
    const sources = verify(fx, 'g1').succession;
    assert.deepEqual(sources.map(s => [s.path, s.revisions]), [
      ['film.json', [1, 2]],
      ['bible.json', [timing === 'before' ? 2 : 1]],
      ['shots.json', [timing === 'before' ? 2 : 1]],
    ]);
  });
}

test('SC2 换导演后 rebase 缺少 film.json 前指纹，不能沿用换导演的例外', t => {
  const fx = rebase(t, 'before');
  changeMarker(fx, ([, revision]) => { delete revision.previous_files.film_sha256; });
  open(fx);
  assert.equal(verify(fx, 'g0').decision, 'pass');
  denied(fx, 'g1', 'film.json');
});

test('SC2 换导演后手改 film.json 一个字节', t => {
  const fx = rebase(t, 'before');
  open(fx);
  appendFileSync(join(fx.filmDir, 'film.json'), ' ');
  denied(fx, 'g1', 'film.json');
});

test('SC2 换导演时旧指纹与上一条修订不符', t => {
  const fx = rebase(t, 'after');
  open(fx);
  changeMarker(fx, ([, director]) => { director.from_film_sha256 = sha256Json('错误前序'); });
  assert.throws(() => readLegacyMigration(fx.filmDir), { ruleCode: 'INVALID_REVISION_CHAIN' });
  denied(fx, 'g1', 'film.json');
});

test('SC2 换导演链头与旧 g1 不符，即使新 g0 锁定自洽的标记也拒绝', t => {
  const fx = rebase(t, 'before');
  const doc = read(marker(fx));
  const director = doc.revisions[0];
  assert.equal(director.type, 'director-replace');
  assert.equal(director.from_film_sha256, doc.film_sha256);
  // 同时替换链头与第一条输入，保持迁入标记内部连续，只有旧签批能识别差异。
  doc.film_sha256 = director.from_film_sha256 = sha256Json('另一份未签批的片子配置');
  writeFileSync(marker(fx), JSON.stringify(doc));
  open(fx);
  assert.equal(verify(fx, 'g0').decision, 'pass');
  assert.equal(verify(fx, 'egress').decision, 'pass');
  denied(fx, 'g1', 'film.json');
});

for (const field of ['bible_sha256', 'shots_sha256']) {
  test('SC2 换导演修订混入其他文件更新，拒绝整条承接链 ' + field, t => {
    const fx = rebase(t, 'before');
    changeMarker(fx, ([director]) => {
      director.previous_files = { [field]: sha256Json('夹带输入') };
      director.updated_files = { [field]: fx.before[field] };
    });
    open(fx);
    assert.equal(verify(fx, 'g0').decision, 'pass');
    denied(fx, 'g1', 'film.json');
    denied(fx);
  });
}

function changeMarker(fx, edit) {
  const doc = read(marker(fx));
  edit(doc.revisions);
  writeFileSync(marker(fx), JSON.stringify(doc));
}

// 将一次写入拆成三次，只改变 shots 的中间指纹，film 链保持有效。
function splitShots(fx) {
  changeMarker(fx, revisions => {
    const first = revisions[0];
    const last = first.updated_files.shots_sha256;
    const middle = structuredClone(first);
    const end = structuredClone(first);
    for (const rev of [middle, end]) {
      rev.from_film_sha256 = rev.to_film_sha256;
      rev.previous_files.film_sha256 = rev.updated_files.film_sha256 = null;
      rev.previous_files.bible_sha256 = rev.updated_files.bible_sha256 = null;
    }
    first.updated_files.shots_sha256 = middle.previous_files.shots_sha256 = sha256Json('中间稿一');
    middle.updated_files.shots_sha256 = end.previous_files.shots_sha256 = sha256Json('中间稿二');
    end.updated_files.shots_sha256 = last;
    revisions.push(middle, end);
  });
}

function editApproval(fx, name, edit) {
  const filmPath = join(fx.filmDir, 'approvals', name);
  const doc = read(filmPath);
  edit(doc);
  const serialized = serializeApprovalDoc(doc);
  writeFileSync(filmPath, serialized);
  writeFileSync(join(fx.approvalsDir, fx.codename, name), serialized);
}

function denied(fx, gate = 'egress', file = 'shots.json') {
  const before = snapshot(fx.filmDir);
  assert.throws(() => verify(fx, gate), {
    ruleCode: 'NOT_APPROVED',
    message: `未通过批准校验（FINGERPRINT_MISMATCH）：签名覆盖的文件指纹不一致：${file}`,
  });
  assert.deepEqual(snapshot(fx.filmDir), before);
}

test('SC2 三次写入逐条承接，跳过未写入的文件，标明每条来源', t => {
  const fx = rebase(t);
  splitShots(fx);
  open(fx);
  resume(fx);
  channels(fx, true);
  assert.deepEqual(verify(fx, 'g1').succession, [
    { path: 'bible.json', revisions: [1], opening: 'approvals/g0-v1.json' },
    { path: 'shots.json', revisions: [1, 2, 3], opening: 'approvals/g0-v1.json' },
  ]);
});

test('SC2 即使新 g0 锁定标记也拒绝中间缺一条的修订链', t => {
  const fx = rebase(t);
  splitShots(fx);
  changeMarker(fx, revisions => revisions.splice(1, 1));
  open(fx);
  assert.equal(verify(fx, 'g0').decision, 'pass');
  denied(fx);
});

test('SC2 旧修订没有写入前指纹，不能用末次指纹代替整条链', t => {
  const fx = rebase(t);
  changeMarker(fx, ([first]) => { delete first.previous_files; });
  open(fx);
  assert.equal(verify(fx, 'g0').decision, 'pass');
  denied(fx);
});

test('SC2 rebase 后 bible 链外追加一个字节', t => {
  const fx = rebase(t);
  splitShots(fx);
  appendFileSync(join(fx.filmDir, 'bible.json'), ' ');
  open(fx);
  denied(fx, 'g1', 'bible.json');
});

test('SC2 迁入标记签后改变，修订仍然连贯也拒绝', t => {
  const fx = rebase(t);
  splitShots(fx);
  open(fx);
  appendFileSync(marker(fx), ' ');
  denied(fx);
});

test('SC2 有效新 g0 签在旧签批之前', t => {
  const fx = rebase(t);
  splitShots(fx);
  open(fx);
  editApproval(fx, 'g0-v1.json', doc => {
    doc.payload.signed_at = '2026-12-01T00:00:00.000Z';
    doc.payload_sha256 = sha256Json(doc.payload);
    doc.signature.value = sign(null, signingInput(doc.payload), fx.signing.privPem).toString('base64');
  });
  assert.equal(verify(fx, 'g0').decision, 'pass');
  denied(fx);
});

test('SC2 旧签批及副本的签名同时损坏，仍须验签', t => {
  const fx = rebase(t);
  splitShots(fx);
  open(fx);
  editApproval(fx, fx.approvals.egress.filename, doc => {
    doc.signature.value = Buffer.alloc(64).toString('base64');
  });
  const before = snapshot(fx.filmDir);
  assert.throws(() => verify(fx, 'egress'), { ruleCode: 'NOT_APPROVED', message: /INVALID_SIGNATURE/ });
  assert.deepEqual(snapshot(fx.filmDir), before);
});

test('SC2 新 g0 自身覆盖的素材失效，不能为旧签批背书', t => {
  const fx = rebase(t);
  splitShots(fx);
  open(fx);
  assert.equal(verify(fx, 'egress').decision, 'pass');
  appendFileSync(join(fx.filmDir, asset), ' ');
  denied(fx);
});

test('SC2 首条输入与签批不同，即使后续修订连续也拒绝', t => {
  const fx = rebase(t);
  splitShots(fx);
  changeMarker(fx, ([first]) => { first.previous_files.shots_sha256 = sha256Json('未批准稿'); });
  open(fx);
  denied(fx);
});

test('SC3 新 g0 后不再允许申请中间关卡', t => {
  const fx = rebase(t);
  open(fx);
  for (const gate of ['egress', 'scope', 'budget', 'g1', 'shotmodel']) {
    const result = runStep(fx, 'vs', ['gate', 'request', '--film', fx.filmDir,
      '--gate', gate, '--file', asset, '--images', '1', '--json']);
    check(result, 2);
    assert.match(result.stdout, /LEAD_DECISION/, gate + result.stdout);
  }
});

const edl = 'edit/edl.json';

function signEdit(fx, gate = 'g3', files = [asset, edl]) {
  const req = check(runStep(fx, 'vs', ['gate', 'request', '--film', fx.filmDir,
    '--gate', gate, '--file', files.join(','), '--json',
    ...(gate === 'g0' ? ['--video-model', 'minimax-h3'] : [])]));
  check(runStep(fx, 'vs', ['gate', 'sign', '--request', req.request_path,
    '--decision', 'pass', '--words', '同意当前版本', '--json'], { sign: true }));
}

function editFixture(t) {
  const fx = rebase(t);
  open(fx);
  resume(fx);
  const file = join(fx.filmDir, edl);
  writeFileSync(file, JSON.stringify({ ...read(file), schema: 3, cross: {}, studio: {} }));
  return fx;
}

test('SC1 剪辑表由后签 g3 承接，订单和终验预算通过', t => {
  const fx = editFixture(t);
  for (const gate of ['g1', 'scope']) denied(fx, gate, edl);
  signEdit(fx);
  check(runStep(fx, 'vs', ['order', 'check', '--film', fx.filmDir, '--est-videos', '1']));
  for (const gate of ['g1', 'scope']) {
    assert.deepEqual(verify(fx, gate).succession.find(s => s.path === edl),
      { path: edl, opening: 'approvals/g0-v1.json', approval: 'approvals/g3-v1.json' });
  }
  // 在测试公钥所在的沙盒内跑完整验收，只断言本单负责的第 4 项。
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { runAccept } from './lib/accept.mjs';
    const item = runAccept(process.argv[1], { write: false }).items.find(i => i.id === 4);
    console.log(JSON.stringify(item));
    if (item.status !== 'pass') process.exitCode = 1;
  `, fx.filmDir], { cwd: join(fx.signing.vsBin, '..'), env: fx.env, encoding: 'utf8' });
  check(result);
  assert.equal(JSON.parse(result.stdout).key, 'budget');
});

test('SC2 剪辑表拒绝覆盖缺失、签批过早、签名损坏和签后改动', t => {
  const fx = editFixture(t);
  signEdit(fx, 'g3', [asset]);
  denied(fx, 'g1', edl);
  signEdit(fx);
  const name = 'g3-v2.json';
  const original = read(join(fx.filmDir, 'approvals', name));
  editApproval(fx, name, doc => {
    doc.payload.signed_at = '2026-12-01T00:00:00.000Z';
    doc.payload_sha256 = sha256Json(doc.payload);
    doc.signature.value = sign(null, signingInput(doc.payload), fx.signing.privPem).toString('base64');
  });
  assert.equal(verify(fx, 'g3').decision, 'pass');
  denied(fx, 'g1', edl);
  editApproval(fx, name, doc => {
    Object.assign(doc, structuredClone(original));
    doc.signature.value = Buffer.alloc(64).toString('base64');
  });
  denied(fx, 'scope', edl);
  editApproval(fx, name, doc => Object.assign(doc, original));
  appendFileSync(join(fx.filmDir, edl), ' ');
  denied(fx, 'scope', edl);
});

test('SC1 剪辑表可由更高版本的开拍批准承接', t => {
  const fx = editFixture(t);
  signEdit(fx, 'g0');
  assert.equal(verify(fx, 'g1').succession.find(s => s.path === edl).approval, 'approvals/g0-v2.json');
});

test('SC2 首次开拍即使覆盖改写后的剪辑表也不能充当重签', t => {
  const fx = rebase(t);
  writeFileSync(join(fx.filmDir, edl), JSON.stringify({ schema: 3 }));
  signEdit(fx, 'g0');
  assert.equal(verify(fx, 'g0').decision, 'pass');
  denied(fx, 'g1', edl);
});
