import { createHash } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, rmdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FIXTURES_DIR, createTempEnv, writeSyntheticPng, makeSyntheticVideo } from './fixtures/helpers.mjs';
import { createTestSigningEnv, grantSignedBudget } from './fixtures/approvals/signing-helpers.mjs';
import { buildLegacyV8Fixture } from './fixtures/legacy-v8/build.mjs';
import { checkEgress, sha256File } from '../scripts/lib/film.mjs';
import { signGate } from './fixtures/accept/make-film.mjs';

const DELIVERY = 'edit/delivery-v1.mp4';

function setup(root, baseEnv) {
  const signing = createTestSigningEnv(root, baseEnv);
  const filmDir = join(root, 'film');
  cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });
  mkdirSync(join(filmDir, 'edit'), { recursive: true });
  writeFileSync(join(filmDir, DELIVERY), makeSyntheticVideo('synthetic delivery\n'));
  for (const asset of ['characters/ref.png', 'characters/a.png', 'refs/photos/a.jpg']) {
    mkdirSync(join(filmDir, asset, '..'), { recursive: true });
    writeFileSync(join(filmDir, asset), asset);
  }
  return { signing, filmDir };
}

function egress(signing, filmDir, env = signing.envVerify) {
  const res = signing.runVs(['egress', 'check', '--film', filmDir, '--asset', DELIVERY, '--service', 'google-drive', '--json'], env);
  return { status: res.status, data: JSON.parse(res.stdout), raw: res };
}

function withTmp(prefix, fn) {
  const tmp = createTempEnv(prefix);
  try {
    fn(tmp);
  } finally {
    tmp.cleanup();
  }
}

test('SC7 egress check：交付包发往云端硬盘，关卡 3 批准缺失 → exit 3', () => {
  withTmp('vs-egress-missing-', (tmp) => {
    const a = setup(tmp.root, tmp.env);
    const missing = egress(a.signing, a.filmDir);
    assert.equal(missing.status, 3, missing.raw.stdout);
    assert.equal(missing.data.code, 'EGRESS_DENIED');
    assert.equal(missing.data.reason, 'APPROVAL_FILE_MISSING');
  });
});

test('SC7 egress check：未签名的关卡 3 批准文件（手写 JSON）→ exit 3 拒绝外传', () => {
  withTmp('vs-egress-unsigned-', (tmp) => {
    const b = setup(tmp.root, tmp.env);
    mkdirSync(join(b.filmDir, 'approvals'), { recursive: true });
    writeFileSync(join(b.filmDir, 'approvals', 'g3-v1.json'), JSON.stringify({ gate: 'g3', decision: 'pass' }));
    const unsigned = egress(b.signing, b.filmDir);
    assert.equal(unsigned.status, 3, unsigned.raw.stdout);
    assert.equal(unsigned.data.code, 'EGRESS_DENIED');
    assert.equal(unsigned.data.reason, 'MISSING_SIGNATURE');
  });
});

test('SC7 egress check：签名不对（别的私钥签的）→ exit 3', () => {
  withTmp('vs-egress-wrongkey-', (tmp) => {
    // 片子和副本两边一致，只是私钥不是本技能 config/approval.pub 对应的那把
    const c = setup(join(tmp.root, 'film-root'), tmp.env);
    const attacker = createTestSigningEnv(join(tmp.root, 'attacker'), tmp.env, { keyEntryName: 'ATK_KEY' });
    const forged = { ...c.signing, envSign: { ...c.signing.envSign, [c.signing.keyEntryName]: attacker.privPem } };
    signGate(forged, c.filmDir, 'g3', [DELIVERY]);
    const wrong = egress(c.signing, c.filmDir);
    assert.equal(wrong.status, 3, wrong.raw.stdout);
    assert.equal(wrong.data.code, 'EGRESS_DENIED');
    assert.equal(wrong.data.reason, 'INVALID_SIGNATURE');
  });
});

test('SC7 egress check：测试密钥正确签名 → exit 0；签完改交付包 1 个字节 → exit 3', () => {
  withTmp('vs-egress-signed-', (tmp) => {
    const d = setup(tmp.root, tmp.env);
    signGate(d.signing, d.filmDir, 'g3', [DELIVERY]);
    const ok = egress(d.signing, d.filmDir);
    assert.equal(ok.status, 0, ok.raw.stdout + ok.raw.stderr);
    assert.equal(ok.data.allowed, true);
    assert.equal(ok.data.gate_approval.gate, 'g3');
    writeFileSync(join(d.filmDir, DELIVERY), makeSyntheticVideo('synthetic delivery!\n'));
    const tampered = egress(d.signing, d.filmDir);
    assert.equal(tampered.status, 3);
    assert.equal(tampered.data.reason, 'FINGERPRINT_MISMATCH');
  });
});

test('预审回归：关卡 3 签名没覆盖的交付文件、经软链伪装的交付文件 → exit 3', () => {
  withTmp('vs-egress-cover-', (tmp) => {
    const d = setup(tmp.root, tmp.env);
    signGate(d.signing, d.filmDir, 'g3', [DELIVERY]);
    writeFileSync(join(d.filmDir, 'edit', 'delivery-unapproved.mp4'), 'not signed\n');
    const r = d.signing.runVs(['egress', 'check', '--film', d.filmDir, '--asset', 'edit/delivery-unapproved.mp4', '--service', 'google-drive', '--json'], d.signing.envVerify);
    assert.equal(r.status, 3, r.stdout);
    assert.equal(JSON.parse(r.stdout).reason, 'NOT_COVERED');

    mkdirSync(join(d.filmDir, 'refs', 'photos'), { recursive: true });
    writeFileSync(join(d.filmDir, 'refs', 'photos', 'real.jpg'), 'real photo\n');
    symlinkSync('../refs/photos/real.jpg', join(d.filmDir, 'edit', 'delivery-leak.jpg'));
    const leak = d.signing.runVs(['egress', 'check', '--film', d.filmDir, '--asset', 'edit/delivery-leak.jpg', '--service', 'google-drive', '--json'], d.signing.envVerify);
    assert.equal(leak.status, 3, leak.stdout);
    assert.equal(JSON.parse(leak.stdout).reason, 'SYMLINK_FORBIDDEN');
  });
});

// 审测回归（P1）：film.json 没签名，把交付规则的 requires_gate 降成 g1（或在前面插一条同 pattern 的 g1 规则）、
// 只签了关卡 1 时，交付包发云端硬盘仍要关卡 3。
function lowerDeliveryGate(filmDir, mode) {
  const p = join(filmDir, 'film.json');
  const film = JSON.parse(readFileSync(p, 'utf8'));
  if (mode === 'rewrite') {
    for (const r of film.egress_allowlist) if (r.pattern === 'edit/delivery*') r.requires_gate = 'g1';
  } else {
    film.egress_allowlist.unshift({ pattern: 'edit/delivery*', services: ['google-drive'], requires_gate: 'g1' });
  }
  writeFileSync(p, `${JSON.stringify(film, null, 2)}\n`);
}

for (const mode of ['rewrite', 'prepend']) {
  test(`审测回归：film.json 把交付规则降成 g1（${mode === 'rewrite' ? '改写' : '前插'}）、只签关卡 1 → egress check 仍 exit 3`, () => {
    withTmp(`vs-egress-lower-${mode}-`, (tmp) => {
      const a = setup(tmp.root, tmp.env);
      lowerDeliveryGate(a.filmDir, mode);
      signGate(a.signing, a.filmDir, 'g1', [DELIVERY]);
      const r = egress(a.signing, a.filmDir);
      assert.equal(r.status, 3, r.raw.stdout);
      assert.equal(r.data.code, 'EGRESS_DENIED');
      assert.equal(r.data.missing_gate, 'g3');
    });
  });
}

test('#405 SC1/2 外传只锁定规则，服务和路径修改都必须重签', () => {
  withTmp('vs-egress-rules-', (tmp) => {
    const { signing, filmDir } = setup(tmp.root, tmp.env);
    const path = join(filmDir, 'film.json');
    const film = JSON.parse(readFileSync(path));
    film.egress_allowlist.push({ pattern: 'characters/**', services: ['mivo'] });
    writeFileSync(path, JSON.stringify(film));
    signGate(signing, filmDir, 'g1', ['shots.json']);
    signGate(signing, filmDir, 'egress', ['film.json']);
    const run = (...args) => signing.runVs([...args, '--film', filmDir, '--json'], signing.envVerify);
    const verify = () => run('gate', 'verify', '--gate', 'egress');
    const check = () => run('egress', 'check', '--asset', 'characters/ref.png', '--service', 'mivo', '--again', '复查规则');
    for (const patch of [{ director_session: 'replacement' }, { video: { approved_model: 'seedance-2.5' } }]) {
      writeFileSync(path, JSON.stringify({ ...film, ...patch }));
      assert.equal(verify().status, 0);
      assert.equal(check().status, 0);
      assert.equal(run('gate', 'verify', '--gate', 'g1', '--check-scope').status, 0);
    }
    for (const change of [
      (rules) => rules.push({ pattern: 'extra/**', services: ['google-drive'] }),
      (rules) => { rules[0].pattern = 'refs/photos/private/**'; },
    ]) {
      const changed = structuredClone(film);
      change(changed.egress_allowlist);
      writeFileSync(path, JSON.stringify(changed));
      assert.equal(verify().status, 2);
      const result = check();
      assert.equal(result.status, 3);
      assert.equal(JSON.parse(result.stdout).code, 'EGRESS_DENIED');
    }
  });
});

test('#405 待签外传请求只在规则变化时标记 film.json', () => {
  withTmp('vs-egress-status-', (tmp) => {
    const { signing, filmDir } = setup(tmp.root, tmp.env);
    const gate = (cmd, ...args) => {
      const result = signing.runVs(['gate', cmd, '--film', filmDir, '--gate', 'egress', '--json', ...args], signing.envVerify);
      assert.equal(result.status, 0, result.stdout);
      return JSON.parse(result.stdout);
    };
    const request = gate('request', '--file', 'film.json');
    const path = join(filmDir, 'film.json');
    const film = JSON.parse(readFileSync(path));
    film.director_session = 'replacement';
    writeFileSync(path, JSON.stringify(film));
    assert.deepEqual(gate('status').request.changed_pack_files, []);
    film.egress_allowlist[0].pattern = 'refs/photos/private/**';
    writeFileSync(path, JSON.stringify(film));
    assert.deepEqual(gate('status').request.changed_pack_files, ['film.json']);
    const stale = signing.runVs(['gate', 'sign', '--request', request.request_path,
      '--decision', 'pass', '--words', '同意', '--json'], signing.envSign);
    assert.equal(stale.status, 3);
    assert.equal(JSON.parse(stale.stdout).code, 'STALE_REQUEST');
  });
});

test('#478 外传只认既定平台，真人照片还要唯一白名单', () => {
  withTmp('vs-allow-', tmp => {
    const { signing, filmDir } = setup(tmp.root, tmp.env);
    const path = join(filmDir, 'film.json');
    const film = JSON.parse(readFileSync(path));
    const send = (asset, service) => signing.runVs(['egress', 'check', '--film', filmDir, '--asset', asset, '--service', service]);
    film.egress_allowlist = [{ pattern: 'characters/**', services: ['mivo', 'new-service'] }];
    writeFileSync(path, JSON.stringify(film));
    assert.equal(send('refs/photos/a.jpg', 'mivo').status, 3);
    assert.equal(send('characters/a.png', 'new-service').status, 3);
    film.egress_allowlist.unshift({ pattern: 'refs/photos/**', services: ['mivo'] });
    writeFileSync(path, JSON.stringify(film));
    assert.equal(send('refs/photos/a.jpg', 'mivo').status, 0);
    assert.equal(send('refs/photos/a.jpg', 'google-drive').status, 3);
  });
});

import { recordEgress } from '../scripts/lib/egress-log.mjs';

test('#478 核心库拒绝新平台和照片软链，开拍退回仍可重画', () => {
  withTmp('vs-repaint-', tmp => {
    const { signing, filmDir } = setup(tmp.root, tmp.env);
    const path = join(filmDir, 'film.json');
    const film = JSON.parse(readFileSync(path));
    film.egress_allowlist.push({ pattern: 'characters/**', services: ['mivo', 'new-service'] });
    writeFileSync(path, JSON.stringify(film));
    const send = (asset, service) => checkEgress(filmDir, { asset, service, env: signing.envVerify });
    assert.equal(send('characters/a.png', 'mivo').allowed, true);
    assert.throws(() => send('characters/a.png', 'new-service'), /未开放/);
    mkdirSync(join(filmDir, 'refs/photos'), { recursive: true });
    symlinkSync(join(filmDir, DELIVERY), join(filmDir, 'refs/photos/link.jpg'));
    assert.throws(() => send('refs/photos/link.jpg', 'mivo'), /软链/);
    const req = signing.runVs(['gate', 'request', '--film', filmDir, '--gate', 'g0', '--video-model', 'minimax-h3',
      '--file', DELIVERY, '--json'], signing.envVerify);
    assert.equal(req.status, 0, req.stdout);
    const change = signing.runVs(['gate', 'sign', '--request', JSON.parse(req.stdout).request_path,
      '--decision', 'change', '--words', '重画', '--json'], signing.envSign);
    assert.equal(change.status, 0, change.stdout);
    for (const asset of ['refs/photos/a.jpg', 'characters/a.png']) {
      assert.equal(signing.runVs(['egress', 'check', '--film', filmDir, '--asset', asset, '--service', 'mivo']).status, 0);
    }
  });
});

test('#707 按内容和服务查重，重传记原因，原有白名单优先', () => {
  withTmp('vs-egress-repeat-', ({ root, env }) => {
    const { signing, filmDir } = setup(root, env);
    const filmPath = join(filmDir, 'film.json');
    const film = JSON.parse(readFileSync(filmPath));
    film.egress_allowlist.push({ pattern: 'samples/**', services: ['mivo', 'google-drive'] });
    writeFileSync(filmPath, JSON.stringify(film));
    mkdirSync(join(filmDir, 'samples'));
    const check = (file, service, ...extra) => JSON.parse(signing.runVs(
      ['egress', 'check', '--film', filmDir, '--asset', file, '--service', service, '--json', ...extra],
      signing.envVerify,
    ).stdout);
    const records = () => readFileSync(join(filmDir, 'audit', 'egress-checks.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    const a = 'samples/a.png', b = 'samples/b.png';
    for (const file of [a, b]) writeFileSync(join(filmDir, file), 'one');
    assert.equal(check(a, 'mivo').allowed, true);
    const duplicate = check(b, 'MIVO');
    assert.equal(duplicate.code, 'DUPLICATE_EGRESS');
    assert.equal(duplicate.previous_at, records()[0].at);
    assert.ok(Date.parse(duplicate.previous_at));
    assert.equal(check(b, 'mivo', '--again', '  ').allowed, undefined);
    assert.equal(check(b, 'mivo', '--again', '上传中断').allowed, true);
    assert.equal(records()[1].reason, '上传中断');
    assert.equal(check(a, 'google-drive').allowed, true);
    writeFileSync(join(filmDir, a), 'two');
    assert.equal(check(a, 'mivo').allowed, true);
    assert.equal(check(DELIVERY, 'google-drive', '--again', '重传').code, 'EGRESS_DENIED');
    assert.equal(records().length, 4);
  });
});

test('#707 同片并发等锁后重新查重，不同素材分别放行，相同内容只放行一次', async (t) => {
  const tmp = createTempEnv();
  t.after(tmp.cleanup);
  const log = join(tmp.root, 'audit', 'egress-checks.jsonl');
  const lock = log + '.lock';
  mkdirSync(lock, { recursive: true });
  const requests = ['a', 'b', 'c', 'd', 'e', 'f', 'copy'].map(async asset => {
    writeFileSync(join(tmp.root, asset), asset === 'copy' ? 'a' : asset);
    await recordEgress(tmp.root, { asset, service: 'mivo' });
  });
  const done = Promise.allSettled(requests);
  await new Promise(resolve => setTimeout(resolve, 50));
  rmdirSync(lock);
  const results = await done;
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 6);
  assert.equal(results.find(r => r.status === 'rejected').reason.ruleCode, 'DUPLICATE_EGRESS');
  const entries = readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(entries.length, 6);
  assert.equal(new Set(entries.map(row => row.sha256)).size, 6);
});

test('mj-web 不沿用无签批模板豁免，即使画风套装和白名单都允许', () => {
  withTmp('vs-egress-mj-', ({ root, env }) => {
    const { signing, filmDir } = setup(root, env);
    const path = join(filmDir, 'film.json');
    const film = JSON.parse(readFileSync(path));
    film.style.kit = { id: 'test-kit', model: 'midjourney', version: '9', channels: ['mj-web-9'] };
    film.egress_allowlist = [{ pattern: 'characters/**', services: ['mj-web'] }];
    writeFileSync(path, JSON.stringify(film));
    const result = signing.runVs(['egress', 'check', '--film', filmDir, '--asset', 'characters/ref.png',
      '--service', 'mj-web', '--json']);
    assert.equal(result.status, 3);
    assert.equal(JSON.parse(result.stdout).code, 'EGRESS_DENIED');
    assert.match(JSON.parse(result.stdout).message, /外传签批/);
  });
});

test('SC2 审阅包批准不覆盖副本，精确批准或生产回执才可继续原检查', () => {
  withTmp('vs-review-copy-', tmp => {
    const { signing, filmDir } = setup(tmp.root, tmp.env);
    const asset = 'shots/S06/v2/first.png';
    const review = 'review/pack/frame.png';
    const filmPath = join(filmDir, 'film.json');
    const film = JSON.parse(readFileSync(filmPath));
    film.required_chain = ['video', 'render', 'render_preview', 'tts', 'asr'];
    film.egress_allowlist.push({ pattern: 'shots/*/*/first.png', services: ['mivo'] });
    writeFileSync(filmPath, JSON.stringify(film));
    cpSync(writeSyntheticPng(join(filmDir, review), 32, 32, 'review'), join(filmDir, asset));
    const run = args => signing.runVs([...args, '--film', filmDir, '--json'], signing.envVerify);
    const check = () => run(['egress', 'check', '--asset', asset, '--service', 'mivo', '--again', '复验']);
    const register = () => run(['import', '--shot', 'S06', '--file', asset, '--source', 'manual']);
    const ledger = join(filmDir, 'orders.jsonl');
    writeFileSync(ledger, '');
    signGate(signing, filmDir, 'g1', [review]);
    for (const res of [check(), register()]) {
      assert.equal(res.status, 3, res.stdout + res.stderr);
      assert.match(res.stdout, /REVIEW_COPY_FORBIDDEN/);
      assert.match(res.stdout, /review\/pack\/frame.png/);
    }
    assert.equal(readFileSync(ledger, 'utf8'), '');
    const files = [{ path: asset, sha256: createHash('sha256').update(readFileSync(join(filmDir, asset))).digest('hex') }];
    for (const type of ['import', 'order', 'collect']) {
      writeFileSync(ledger, JSON.stringify({ type, source: type, files, order_id: 'V1', step: 'video' }) + '\n');
      assert.equal(check().status, 3);
    }
    for (const step of [...film.required_chain, 'undeclared']) {
      writeFileSync(ledger, JSON.stringify({ type: 'collect', source: 'collect', files, order_id: 'K2', step }) + '\n');
      assert.equal(check().status, 3);
      assert.equal(register().status, 3);
    }
    for (const type of ['render', 'collect']) {
      writeFileSync(ledger, JSON.stringify({ type, source: type, files, order_id: 'K1', step: 'keyframe' }) + '\n');
      for (const res of [check(), register()]) assert.equal(res.status, 0, res.stdout + res.stderr);
    }
    writeFileSync(ledger, '');
    signGate(signing, filmDir, 'g1', [asset]);
    assert.equal(checkEgress(filmDir, {
      asset, service: 'mivo', env: signing.envVerify, pubPath: signing.pubPath,
    }).allowed, true);
    for (const res of [check(), register()]) assert.equal(res.status, 0, res.stdout + res.stderr);
  });
});

test('SC2 自定义后期步骤收图后被审阅包收录，原文件仍可登记和外传', () => {
  withTmp('vs-custom-receipt-', tmp => {
    const { signing, filmDir } = setup(tmp.root, tmp.env);
    const asset = 'shots/S06/v1/relight.png';
    const filmPath = join(filmDir, 'film.json');
    const film = JSON.parse(readFileSync(filmPath));
    film.required_chain = ['relight_custom'];
    film.egress_allowlist.push({ pattern: 'shots/*/*/relight.png', services: ['mivo'] });
    writeFileSync(filmPath, JSON.stringify(film));
    writeFileSync(join(filmDir, 'orders.jsonl'), '');
    grantSignedBudget(filmDir, signing);
    const run = args => signing.runVs([...args, '--film', filmDir, '--json'], signing.envVerify);
    const order = ['--order', 'ord-relight'];
    const added = run(['order', 'add', ...order, '--shot', 'S06', '--step', 'relight_custom', '--maker-model', 'gpt-test']);
    assert.equal(added.status, 0, added.stdout + added.stderr);
    const file = writeSyntheticPng(join(filmDir, asset), 1920, 1080, 'relight');
    const collected = run(['order', 'collect', ...order, '--files', file]);
    assert.equal(collected.status, 0, collected.stdout + collected.stderr);
    cpSync(file, join(filmDir, 'review/pack/relight.png'));
    const check = run(['egress', 'check', '--asset', asset, '--service', 'mivo']);
    const imported = run(['import', '--shot', 'S06', '--file', asset, '--source', 'manual']);
    assert.deepEqual([check.status, imported.status], [0, 0], check.stdout + imported.stdout);
  });
});

for (const migrated of [true, false]) test(
  'SC4 开拍签批覆盖精确角色规则，不能转给新路径或镜头：' + (migrated ? '迁入片' : '新片'),
  t => {
    const tmp = createTempEnv('vs-cast-review-');
    t.after(tmp.cleanup);
    const fx = migrated ? buildLegacyV8Fixture(tmp.root) : setup(tmp.root, tmp.env);
    const { filmDir, signing } = fx;
    const file = path => join(filmDir, path);
    const run = (...args) => signing.runVs([...args, '--film', filmDir, '--json'],
      args[1] === 'sign' ? signing.envSign : signing.envVerify);
    const ok = (...args) => {
      const result = run(...args);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      return JSON.parse(result.stdout);
    };
    const original = 'review/film-roll/cast-v2/role.png';
    const selected = 'characters/role-turnaround.png';
    const renamed = 'characters/renamed.png';
    const approved = 'characters/approved.png';
    const shot = 'shots/P01/v2/first.png';
    const film = JSON.parse(readFileSync(file('film.json')));
    if (!migrated) {
      film.status = 'draft';
      film.video.approved_model = null;
      writeFileSync(file('orders.jsonl'), '');
    }
    film.egress_allowlist.unshift(...[selected, shot, 'characters/**'].map(pattern => ({
      pattern, services: ['mivo'],
    })));
    writeFileSync(file('film.json'), JSON.stringify(film, null, 2) + '\n');
    if (migrated) {
      const marker = file('legacy-migration.json');
      const doc = JSON.parse(readFileSync(marker));
      doc.film_sha256 = sha256File(file('film.json'));
      writeFileSync(marker, JSON.stringify(doc, null, 2) + '\n');
      ok('adopt', 'rebase', '--character-map', fx.characterMapPath, '--board', fx.boardDir, '--reason', '定稿');
    }
    writeSyntheticPng(file(original), 128, 128, 'selected-cast');
    for (const path of [selected, renamed, shot]) cpSync(file(original), file(path));
    // 逐文件签批用另一张同样被审阅包收录的图片，避免按内容查重干扰开拍例外。
    cpSync(writeSyntheticPng(file('review/film-roll/cast-v2/other.png'), 128, 128, 'other-cast'), file(approved));
    const send = path => ['egress', 'check', '--asset', path, '--service', 'mivo'];
    const rejected = (...args) => {
      const result = run(...args);
      assert.equal(result.status, 3, result.stdout + result.stderr);
      assert.equal(JSON.parse(result.stdout).code, 'REVIEW_COPY_FORBIDDEN');
    };
    if (!migrated) rejected(...send(selected));
    // 逐文件批准只覆盖清单中的目标，不授权字节相同的其他名字。
    const request = ok('gate', 'request', '--gate', 'g0', '--file', migrated ? original : [original, approved].join(','),
      '--video-model', 'minimax-h3');
    ok('gate', 'sign', '--request', request.request_path, '--decision', 'pass', '--words', '同意开拍');
    const { payload } = ok('gate', 'verify', '--gate', 'g0');
    assert.ok(payload.production.film_sha256 || payload.opening_film_sha256);
    assert.ok(!payload.files.some(f => f.path === selected));
    assert.ok(!payload.files.some(f => f.path === renamed));
    if (!migrated) assert.ok(payload.files.some(f => f.path === approved));
    rejected(...send(shot));
    rejected(...send(renamed));
    rejected('import', '--file', selected, '--source', 'manual', '--shot', 'P01');
    if (migrated) {
      // 模拟开拍后的外传增补。重签覆盖原图和独立批准的目标，不能授权未签的别名。
      writeFileSync(file('request.txt'), '单文件规则增补');
      ok('egress', 'allowlist-add', '--pattern', renamed, '--services', 'mivo',
        '--insert-before', 'characters/**', '--reason', '增补', '--request', 'request.txt');
      signGate(signing, filmDir, 'egress', [original, approved]);
      ok('gate', 'verify', '--gate', 'g0');
      rejected(...send(renamed));
    }
    assert.equal(ok(...send(approved)).allowed, true);
    assert.equal(ok(...send(selected)).allowed, true);
  },
);

test('SC4 旧式开拍批准无片子指纹，通配白名单下仍认逐文件签批', () => {
  withTmp('vs-cast-old-', tmp => {
    const { filmDir, signing } = setup(tmp.root, tmp.env);
    const asset = 'characters/role.png';
    const original = 'review/pack/role.png';
    const path = join(filmDir, 'film.json');
    const film = JSON.parse(readFileSync(path));
    film.egress_allowlist.push({ pattern: 'characters/**', services: ['mivo'] });
    writeFileSync(path, JSON.stringify(film));
    cpSync(writeSyntheticPng(join(filmDir, original), 128, 128, 'role'), join(filmDir, asset));
    const run = args => signing.runVs([...args, '--film', filmDir, '--json'], signing.envVerify);
    signGate(signing, filmDir, 'g0', [original]);
    const verified = run(['gate', 'verify', '--gate', 'g0']);
    assert.equal(verified.status, 0, verified.stdout);
    const { payload } = JSON.parse(verified.stdout);
    assert.ok(!payload.opening_film_sha256 && !payload.production?.film_sha256);
    const send = () => run(['egress', 'check', '--asset', asset, '--service', 'mivo']);
    const denied = send();
    assert.equal(denied.status, 3);
    assert.equal(JSON.parse(denied.stdout).code, 'REVIEW_COPY_FORBIDDEN');
    signGate(signing, filmDir, 'g1', [asset]);
    assert.equal(send().status, 0);
  });
});
