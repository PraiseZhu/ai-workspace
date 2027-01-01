import { prepare } from "../scripts/lib/deliver.mjs";
import { frameReference } from "../scripts/lib/qc-program.mjs";
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { runVs, writeSyntheticPng } from './fixtures/helpers.mjs';
import { setupVisionEnv } from './fixtures/vision/make-vision.mjs';
import { sha256File } from '../scripts/lib/film.mjs';

function fixture(t, declared = {}) {
  const { filmDir: dir, env, cleanup, keyframe: image } = setupVisionEnv();
  t.after(cleanup);
  const film = join(dir, 'film.json');
  writeFileSync(film, JSON.stringify({ ...JSON.parse(readFileSync(film)), director_session: 'device::director' }));
  const ledger = join(dir, 'orders.jsonl');
  const order = { type: 'order', order_id: 'sample', service: 'mj-web', shot: 'S06',
    step: 'keyframe', version: 1, ...declared };
  writeFileSync(ledger, JSON.stringify(order) + '\n');
  const second = writeSyntheticPng(join(dir, 'second.png'), 64, 48, 'second');
  const evidence = join(dir, 'detail.txt');
  writeFileSync(evidence, 'Edit Reference');
  const bytes = () => readFileSync(ledger, 'utf8');
  env.CINDY_SESSION_ID = 'director';
  const run = (status, ...args) => {
    const r = runVs([...args, '--film', dir, '--json'], env);
    assert.equal(r.status, status, r.stderr + r.stdout);
    return JSON.parse(r.stdout);
  };
  const collect = (status, ...args) => run(status, 'order', 'collect', '--order', 'sample',
    '--file', image, '--file', second, ...args);
  const pack = (status, file) => run(status, 'qc', 'pack', '--shot', 'S06', '--attempt', '1',
    '--kind', 'keyframe', '--image', file);
  return { dir, env, image, second, evidence, run, collect, pack, bytes };
}

test('SC1 实际编辑参考不符仍收全批，送验、下单、同内容导入均拒绝', t => {
  const { dir, image, second, run, collect, pack, bytes } = fixture(t);
  const before = bytes();
  assert.equal(collect(3).code, 'MISSING_ACTUAL_REFS');
  assert.equal(bytes(), before);
  const ref = writeSyntheticPng(join(dir, 'ref.png'), 64, 48, 'edit');
  const { record } = collect(0, '--actual-refs', ref);
  assert.equal(record.quarantine, 'ACTUAL_INPUT_MISMATCH');
  assert.equal(record.files.length, 2);
  assert.deepEqual(record.actual_refs, [sha256File(ref)]);
  const after = bytes();
  const copy = join(dir, 'copy.png');
  copyFileSync(image, copy);
  for (const file of [image, second]) {
    assert.equal(run(3, 'qc-program', '--shot', 'S06', '--attempt', '3', '--image', file).code, 'QUARANTINED_IMAGE');
    assert.equal(pack(3, file).code, 'QUARANTINED_IMAGE');
    for (const flag of ['--input', '--ref']) {
      assert.equal(run(3, 'order', 'add', '--order', 'next', '--shot', 'S06', '--step', 'gen',
        '--maker-model', 'm', flag, file).code, 'QUARANTINED_IMAGE');
    }
  }
  assert.equal(run(3, 'import', '--shot', 'S06', '--source', 'manual', '--file', copy).code, 'QUARANTINED_IMAGE');
  assert.equal(bytes(), after);
});

test('SC1 无参考照常收图和出包', t => {
  const { collect, pack, image } = fixture(t);
  assert.equal(collect(0, '--actual-refs', 'none').record.quarantine, undefined);
  pack(0, image);
});

test('SC1 输入与参考去重并按指纹比对，不受顺序和十六进制大小写影响', t => {
  const a = 'a'.repeat(64), b = 'b'.repeat(64);
  const { collect, image, pack } = fixture(t, { input_sha: a, ref_shas: [b] });
  assert.equal(collect(0, '--actual-refs', [b, a.toUpperCase(), a].join(',')).record.quarantine, undefined);
  pack(0, image);
});

test('SC2 主控凭片内证据只追加一行，重试不重复，变体同样隔离', t => {
  const { run, collect, evidence, bytes, image, env, pack } = fixture(t);
  const args = ['order', 'quarantine', '--order', 'sample'];
  const proof = ['--reason', '编辑参考未申报', '--evidence', evidence];
  const variants = ['a'.repeat(64), 'b'.repeat(64)];
  const all = [...args, ...proof, ...variants.flatMap(sha => ['--sha', sha])];
  run(3, ...all);
  collect(0, '--actual-refs', 'none');
  const before = bytes();
  env.CINDY_SESSION_ID = 'worker';
  assert.equal(run(3, ...all).code, 'DIRECTOR_REQUIRED');
  env.CINDY_SESSION_ID = 'director';
  run(3, ...args, '--evidence', evidence);
  run(3, ...args, '--reason', '缺证据');
  run(2, ...args, '--reason', '无文件', '--evidence', 'absent');
  run(3, 'order', 'quarantine', '--order', 'unknown', ...proof);
  assert.equal(bytes(), before);
  const { record } = run(0, ...all);
  assert.equal(record.type, 'quarantine');
  assert.equal(record.evidence_sha256, sha256File(evidence));
  assert.equal(run(0, ...all).already_quarantined, true);
  assert.equal(bytes(), before + JSON.stringify(record) + '\n');
  for (const sha of variants) assert.equal(run(3, 'audit', '--sha', sha).code, 'QUARANTINED_IMAGE');
  assert.equal(pack(3, image).code, 'QUARANTINED_IMAGE');
});

test('SC3 审计和指标独立列出隔离单，SC5 帮助提示两处证据', t => {
  const { dir, env, collect, run } = fixture(t);
  collect(0, '--actual-refs', 'a'.repeat(64));
  for (const cmd of ['audit', 'metrics']) {
    assert.deepEqual(run(0, cmd).quarantined.map(row => row.order_id), ['sample']);
    assert.match(runVs([cmd, '--film', dir], env).stdout, /QUARANTINED sample/);
  }
  assert.match(runVs(['order', 'collect', '--help'], env).stdout, /--actual-refs.*参数文字.*参考图标.*无障碍标签/);
});

test('隔离后契约参考、已登记的预览卡、直接交付与外传均拒收', t => {
  const { dir, image, env, collect, run, evidence } = fixture(t);
  collect(0, '--actual-refs', 'none');
  const file = 'shots/S06/keyframes/S06_first.png';
  const shot = { targets: { hero_image: file } };
  assert.equal(frameReference(dir, shot, 'first').sha256, sha256File(image));
  const preview = { type: 'preview', segment: '1', video: 'detail.txt', sha256: sha256File(evidence),
    images: [{ file, sha256: sha256File(image) }] };
  writeFileSync(join(dir, 'orders.jsonl'), JSON.stringify(preview), { flag: 'a' });
  run(0, 'order', 'quarantine', '--order', 'sample', '--reason', '核实参考不一致', '--evidence', evidence);
  const expected = { ruleCode: 'QUARANTINED_IMAGE' };
  assert.throws(() => frameReference(dir, shot, 'first'), expected);
  const messages = [{ role: 'user', sender: 'me', private: true, device: 'desktop', platform: 'mac' }];
  for (const input of [{ segment: '1' }, { final: preview }])
    assert.throws(() => prepare(dir, { ...input, messages, user: 'me' }, env), expected);
  assert.equal(run(3, 'egress', 'check', '--asset', file, '--service', 'mivo').code, 'QUARANTINED_IMAGE');
});

test('已隔离的父图不能进入派生复现', t => {
  const { dir, run, collect } = fixture(t);
  collect(0, '--actual-refs', 'e'.repeat(64));
  const target = writeSyntheticPng(join(dir, 'out.png'), 64, 48, 'target');
  writeFileSync(join(dir, 'make.mjs'), 'throw Error("不应执行");');
  const spec = join(dir, 'derive.json');
  writeFileSync(spec, JSON.stringify({ script: 'make.mjs', parents: ['second.png'],
    outputs: [{ target: 'out.png', output: 'derived.png', parents: ['second.png'] }] }));
  assert.equal(run(3, 'import', '--file', target, '--shot', 'S06', '--source', 'manual',
    '--derive', spec).code, 'QUARANTINED_IMAGE');
});
