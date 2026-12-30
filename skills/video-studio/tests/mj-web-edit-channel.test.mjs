import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempEnv, FIXTURES_DIR, writeSyntheticPng } from './fixtures/helpers.mjs';
import { createTestSigningEnv, grantSignedBudget } from './fixtures/approvals/signing-helpers.mjs';
import { signGate } from './fixtures/accept/make-film.mjs';
import { sha256File, sha256Buffer } from '../scripts/lib/film.mjs';

import { readOrders } from '../scripts/lib/audit.mjs';

const ref = 'characters/ai/sheet.png';
const edit = 'mj-web-9-edit';
const privateArt = 'characters/private.png';

function fixture(t, channels = ['mj-web-9']) {
  const tmp = createTempEnv('vs-mj-edit-');
  t.after(tmp.cleanup);
  const signing = createTestSigningEnv(tmp.root, tmp.env);
  // 签名测试只预置预算表。撤掉实现复测时允许对照表一起撤掉。
  const table = new URL('../config/mj-web-edit-engines.json', import.meta.url);
  if (existsSync(table)) cpSync(table, join(signing.sandboxRoot, 'config', 'mj-web-edit-engines.json'));
  const dir = join(tmp.root, 'film');
  cpSync(join(FIXTURES_DIR, 'film-sample'), dir, { recursive: true });
  const ledger = () => readFileSync(join(dir, 'orders.jsonl'), 'utf8');
  writeFileSync(join(dir, 'orders.jsonl'), '');
  const filmPath = join(dir, 'film.json');
  const film = JSON.parse(readFileSync(filmPath));
  film.required_chain = ['keyframe'];
  film.egress_allowlist = [
    { pattern: 'characters/ai/**', services: ['mivo', 'mj-web'], requires_gate: 'g0' },
    { pattern: 'characters/**', services: ['mivo'] },
  ];
  writeFileSync(filmPath, JSON.stringify(film));
  for (const asset of [ref, privateArt]) {
    mkdirSync(join(dir, asset, '..'), { recursive: true });
    writeSyntheticPng(join(dir, asset), 320, 180, asset);
  }
  const sha = sha256File(join(dir, ref));
  const biblePath = join(dir, 'bible.json');
  writeFileSync(biblePath, JSON.stringify({ ...JSON.parse(readFileSync(biblePath)), approved_refs: [sha] }));
  {
    const cast = join(dir, 'cast/v8-production');
    mkdirSync(cast, { recursive: true });
    const snapshot = Buffer.from(JSON.stringify({
      kit: { id: 'test-kit', model: 'midjourney', version: '9', channels },
    }));
    const id = sha256Buffer(snapshot);
    writeFileSync(join(cast, 'current'), id);
    writeFileSync(join(cast, id + '.json'), snapshot);
  }
  signGate(signing, dir, 'egress', ['film.json']);
  grantSignedBudget(dir, signing, { gate: 'g0', videoModel: 'minimax-h3' });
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
  return { dir, run, add, ledger };
}

test('SC1 网页编辑只继承同版本入口，逐张核对外传许可', t => {
  const { run } = fixture(t);
  const check = (status, channel, ...assets) =>
    run(status, 'standing', 'check', '--channel', channel, '--assets', ...assets, '--tasks', '1');
  assert.equal(check(0, edit, ref).service, 'mj-web');
  for (const channel of ['mj-web-8.2', 'mj-web-8-edit', 'mj-web-edit', 'mj-web-9-Edit2']) {
    assert.equal(check(2, channel, ref).issues[0].code, 'CHANNEL_NOT_IN_KIT', channel);
  }
  assert.equal(check(2, edit, ref, privateArt).category, '新外传素材');
  const mivo = fixture(t, ['mivo-9']);
  assert.equal(mivo.run(2, 'standing', 'check', '--channel', edit, '--assets', ref).issues[0].code,
    'CHANNEL_NOT_IN_KIT');
});

test('SC2 编辑模型只取自对照表，原始账本与审计一致', t => {
  const { add, dir, ledger } = fixture(t);
  const order = add(0, 'edited', 'keyframe', '--refs', ref, '--capability', edit, '--engine', '9').order;
  assert.equal(order.engine, '8.2');
  assert.equal(order.capability, edit);
  assert.equal(order.route_declared, edit);
  assert.equal(JSON.parse(ledger()).engine, '8.2');
  assert.equal(readOrders(dir)[0].engine, '8.2');
});

test('SC2 未登记的编辑版本和未获准的原图不写账', t => {
  const { add, ledger } = fixture(t);
  const before = ledger();
  assert.equal(add(3, 'unknown', 'keyframe', '--refs', ref, '--capability', 'mj-web-10-edit').code,
    'UNKNOWN_MJ_EDIT_ENGINE');
  assert.equal(add(3, 'wrong', 'keyframe', '--refs', ref, '--capability', 'mj-web-8.2').code, 'EGRESS_DENIED');
  assert.equal(add(3, 'conflict', 'keyframe', '--refs', ref, '--capability', edit, '--route', 'mj-web-9').code,
    'MJ_CHANNEL_MISMATCH');
  assert.equal(add(3, 'private', 'keyframe', '--refs', privateArt, '--capability', edit).code, 'EGRESS_DENIED');
  assert.equal(ledger(), before);
});
