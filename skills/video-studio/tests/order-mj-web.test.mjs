import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, linkSync, mkdirSync, readFileSync, writeFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createTempEnv, FIXTURES_DIR, writeSyntheticPng } from './fixtures/helpers.mjs';
import { createTestSigningEnv, grantSignedBudget } from './fixtures/approvals/signing-helpers.mjs';
import { signGate } from './fixtures/accept/make-film.mjs';
import { sha256File, sha256Buffer } from '../scripts/lib/film.mjs';

import { addOrder } from '../scripts/lib/orders.mjs';

const ref = 'characters/ai/sheet.png';
const photo = 'refs/photos/portrait.png';
const privateArt = 'characters/private.png';

function fixture(t, { bind = true, signed = true, production = true } = {}) {
  const tmp = createTempEnv('vs-mj-');
  t.after(tmp.cleanup);
  const signing = createTestSigningEnv(tmp.root, tmp.env);
  const dir = join(tmp.root, 'film');
  cpSync(join(FIXTURES_DIR, 'film-sample'), dir, { recursive: true });
  const ledger = () => readFileSync(join(dir, 'orders.jsonl'), 'utf8');
  writeFileSync(join(dir, 'orders.jsonl'), '');
  const filmPath = join(dir, 'film.json');
  const film = JSON.parse(readFileSync(filmPath));
  film.required_chain = ['keyframe'];
  film.egress_allowlist = [
    { pattern: 'characters/ai/**', services: ['mivo', 'mj-web'], requires_gate: production ? 'g0' : 'g1' },
    { pattern: 'characters/**', services: ['mivo'] },
    { pattern: 'refs/photos/**', services: ['mivo'] },
  ];
  writeFileSync(filmPath, JSON.stringify(film));
  for (const asset of [ref, photo, privateArt]) {
    mkdirSync(join(dir, asset, '..'), { recursive: true });
    writeSyntheticPng(join(dir, asset), 320, 180, asset);
  }
  const sha = sha256File(join(dir, ref));
  const biblePath = join(dir, 'bible.json');
  writeFileSync(biblePath, JSON.stringify({ ...JSON.parse(readFileSync(biblePath)), approved_refs: [sha] }));
  if (bind) {
    const cast = join(dir, 'cast/v8-production');
    mkdirSync(cast, { recursive: true });
    const snapshot = Buffer.from(JSON.stringify({
      kit: { id: 'test-kit', model: 'midjourney', version: '9', channels: ['mj-web-9'] },
    }));
    const id = sha256Buffer(snapshot);
    writeFileSync(join(cast, 'current'), id);
    writeFileSync(join(cast, id + '.json'), snapshot);
  }
  if (signed) signGate(signing, dir, 'egress', ['film.json']);
  grantSignedBudget(dir, signing, { gate: production ? 'g0' : 'g1', videoModel: 'minimax-h3' });
  const run = (status, ...args) => {
    const res = signing.runVs([...args, '--film', dir, '--json']);
    assert.equal(res.status, status, args.join(' ') + res.stdout + res.stderr);
    return JSON.parse(res.stdout);
  };
  run(0, 'intent', 'add', '--id', 'auth', '--quote', '本片按签批准许主控推进', '--message', 'test-1',
    '--at', '2026-12-26T00:00:00.000Z');
  run(0, 'standing', 'record', '--intent', 'auth', '--at', '2026-12-26T00:01:00.000Z');
  const add = (status, id, step, ...flags) => run(status, 'order', 'add', '--service', 'mj-web',
    '--shot', 'S06', '--maker-model', 'mj-9', '--order', id, '--step', step, ...flags);
  const check = (status, asset, service = 'mj-web') => run(status, 'egress', 'check', '--asset', asset, '--service', service);
  return { dir, run, add, check, ledger, sha, film, filmPath, signing };
}

test('SC1 签批匹配才放行，白名单、真人照片和链接限制独立生效', t => {
  const { dir, check, film, filmPath, sha } = fixture(t);
  check(0, ref);
  const audit = JSON.parse(readFileSync(join(dir, 'audit/egress-checks.jsonl'), 'utf8'));
  assert.equal(audit.service, 'mj-web');
  assert.equal(audit.sha256, sha);
  symlinkSync(join(dir, photo), join(dir, 'characters/ai/link.png'));
  for (const asset of [privateArt, photo, 'characters/ai/link.png'])
    assert.equal(check(3, asset).code, 'EGRESS_DENIED');
  assert.equal(check(3, ref, 'openai').code, 'EGRESS_DENIED');
  film.egress_allowlist[1].services.push('mj-web');
  writeFileSync(filmPath, JSON.stringify(film));
  assert.equal(check(3, privateArt).code, 'EGRESS_DENIED');
});

test('SC2 双帧占位、只读回查、收取、审计、验片接视频及失败重试', t => {
  const { dir, run, add, ledger } = fixture(t);
  const reserve = (status, id, slot) => add(status, id, 'keyframe', '--slot', slot, '--refs', ref);
  reserve(0, 'a', 'first');
  reserve(0, 'b', 'last');
  assert.equal(reserve(3, 'again', 'first').code, 'CHECK_ORDER_FIRST');
  assert.equal(add(0, 'c', 'keyframe').order.dedupe_key, 'S06|1|keyframe|');
  run(2, 'standing', 'check', '--channel', 'mj-web');
  const before = ledger();
  const list = (...flags) => run(0, 'order', 'list', '--service', 'mj-web', ...flags).orders;
  const rows = list('--pending');
  assert.deepEqual(rows.map(r => r.slot), ['first', 'last', null]);
  assert.ok(rows.every(r => r.state === 'pending' && r.service === 'mj-web'));
  assert.equal(rows[0].dedupe_key, 'S06|1|keyframe||first');
  assert.equal(ledger(), before);
  const first = writeSyntheticPng(join(dir, 'first.png'), 320, 180, 'first');
  const sha = sha256File(first);
  const collect = run(0, 'order', 'collect', '--order', 'a', '--file', first, '--actual-refs', ref, '--platform-id', 'platform-a').record;
  assert.equal(collect.service, 'mj-web');
  assert.equal(collect.slot, 'first');
  assert.equal(collect.files[0].sha256, sha);
  assert.equal(collect.platform_order_id, 'platform-a');
  assert.equal(list('--order', 'a')[0].state, 'collected');
  assert.equal(reserve(3, 'dup', 'first').code, 'DUPLICATE_ORDER');
  assert.ok(JSON.stringify(run(0, 'audit', '--sha', sha)).includes(sha));
  run(0, 'order', 'fail', '--order', 'b', '--reason', '平台明确失败');
  assert.equal(list('--order', 'b')[0].state, 'failed');
  reserve(0, 'retry', 'last');
  assert.ok(ledger().startsWith(before));
  const qc = join(dir, 'qc/S06/v1');
  mkdirSync(qc, { recursive: true });
  writeFileSync(join(qc, 'report.json'), JSON.stringify({
    schema: 1, shot: 'S06', attempt: 1, kind: 'keyframe', result: 'pass', inputs: [{ sha256: sha }],
    contract_sha256: run(0, 'contract', '--shot', 'S06').contract_sha256,
  }));
  run(0, 'order', 'add', '--order', 'video', '--shot', 'S06', '--step', 'video', '--input', first,
    '--service', 'mivo', '--maker-model', 'test', '--video-model', 'minimax-h3', '--capability', 'mivo.video.minimax-h3');
});

test('SC3 视频、裸指纹、越界素材、未开放服务与撤权均不写账', t => {
  const { run, add, ledger, sha, check } = fixture(t);
  for (const step of ['video', 'render']) assert.equal(add(3, 'bad', step).code, 'EGRESS_DENIED');
  for (const args of [['--video-model', 'minimax-h3'], ['--with-audio'], ['--edit-video'], ['--lip-sync'],
    ['--extend-video'], ['--audio-input'], ['--input', sha], ['--input-sha', sha], ['--refs', sha],
    ['--ref', privateArt], ['--refs', photo], ['--input', photo]])
    assert.equal(add(3, 'bad', 'gen', ...args).code, 'EGRESS_DENIED');
  assert.equal(add(3, 'bad', 'gen', '--slot', 'First|last').code, 'INVALID_SLOT');
  assert.equal(run(3, 'order', 'add', '--service', 'runway', '--shot', 'S06', '--step', 'gen',
    '--order', 'bad', '--maker-model', 'test').code, 'EGRESS_DENIED');
  run(0, 'standing', 'revoke', '--by', 'tester', '--quote', '撤回按片授权', '--message', 'test-2');
  assert.equal(check(3, ref).code, 'EGRESS_DENIED');
  assert.equal(add(3, 'bad', 'gen').code, 'EGRESS_DENIED');
  assert.equal(ledger(), '');
});

for (const missing of ['bind', 'signed']) {
  test('SC1/SC3 缺少 ' + missing + ' 拒绝外传与纯文字下单', t => {
    const { check, add, ledger } = fixture(t, { [missing]: false });
    assert.equal(check(3, ref).code, 'EGRESS_DENIED');
    assert.equal(add(3, 'bad', 'gen').code, 'EGRESS_DENIED');
    assert.equal(ledger(), '');
  });
}

test('SC3 非生产态沿用旧预算，允许合规输入，拒绝视频与重复单号', t => {
  const { add, ledger, sha } = fixture(t, { production: false });
  assert.equal(add(0, 'image', 'polish', '--input', ref).order.input_sha, sha);
  const saved = ledger();
  assert.equal(add(3, 'image', 'gen').code, 'DUPLICATE_ORDER_ID');
  assert.equal(add(3, 'bad', 'video').code, 'EGRESS_DENIED');
  assert.equal(ledger(), saved);
});

test('SC1 不放行多重链接、目录和缺失文件，也不追加放行记录', t => {
  const { dir, check } = fixture(t);
  const audit = join(dir, 'audit/egress-checks.jsonl');
  check(0, ref);
  const before = readFileSync(audit);
  const alias = 'characters/ai/alias.png';
  linkSync(join(dir, privateArt), join(dir, alias));
  mkdirSync(join(dir, 'characters/ai/folder'));
  for (const asset of [alias, 'characters/ai/folder', 'characters/ai/absent.png'])
    assert.equal(check(3, asset).code, 'EGRESS_DENIED');
  assert.deepEqual(readFileSync(audit), before);
});

test('SC2 回读匹配规范化后的服务名，包括旧账本服务字段', t => {
  const { dir, run, add, ledger } = fixture(t);
  add(0, 'new', 'gen');
  const list = service => run(0, 'order', 'list', '--service', service, '--pending').orders;
  assert.deepEqual(list(' MJ-WEB ').map(r => r.order_id), ['new']);
  const legacy = { ...JSON.parse(ledger()), order_id: 'old', service: ' MJ-Web ' };
  writeFileSync(join(dir, 'orders.jsonl'), JSON.stringify(legacy) + '\n', { flag: 'a' });
  assert.deepEqual(list('mj-web').map(r => r.service), ['mj-web', 'mj-web']);
});

test('SC2 已收取的回执不会被后到的失败记录遮盖', t => {
  const { dir, run, add } = fixture(t);
  add(0, 'receipt', 'keyframe');
  const file = writeSyntheticPng(join(dir, 'result.png'), 320, 180, 'result');
  run(0, 'order', 'collect', '--order', 'receipt', '--file', file, '--actual-refs', 'none', '--platform-id', 'collected-id');
  const list = () => run(0, 'order', 'list', '--order', 'receipt').orders[0];
  const before = list();
  assert.equal(before.state, 'collected');
  assert.equal(before.platform_order_id, 'collected-id');
  run(0, 'order', 'fail', '--order', 'receipt', '--reason', '迟到的错误状态');
  assert.deepEqual(list(), before);
  assert.equal(add(3, 'dup', 'keyframe').code, 'DUPLICATE_ORDER');
});

for (const refs of [[], [ref]]) {
  test('SC2 编程下单沿用调用者提供的验签公钥，参考图数量 ' + refs.length, t => {
    const { dir, signing } = fixture(t);
    const result = addOrder(dir, {
      service: 'mj-web', orderId: 'api', makerModel: 'mj-9', step: 'gen', shot: 'S06', refs,
    }, { env: signing.envVerify, pubPath: signing.pubPath });
    assert.equal(result.order.service, 'mj-web');
    assert.equal(result.order.order_id, 'api');
  });
}
