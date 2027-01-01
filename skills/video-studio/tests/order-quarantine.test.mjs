import { createTestSigningEnv, grantSignedBudget } from './fixtures/approvals/signing-helpers.mjs';
import { prepare } from '../scripts/lib/deliver.mjs';
import { frameReference } from '../scripts/lib/qc-program.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync, writeFileSync, copyFileSync, mkdirSync } from 'node:fs';
import { runVs, writeSyntheticPng } from './fixtures/helpers.mjs';
import { setupVisionEnv } from './fixtures/vision/make-vision.mjs';
import { sha256File } from '../scripts/lib/film.mjs';

function fixture(t, declared = {}) {
  const { root, filmDir: dir, env, cleanup, keyframe: image } = setupVisionEnv();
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
  return { root, dir, env, image, second, evidence, run, collect, pack, bytes };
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

test('历史派生和拼接只拒绝命中的输出，其他镜头仍可查来路', t => {
  const { dir, run, collect, evidence } = fixture(t);
  const { record } = collect(0, '--actual-refs', 'none');
  const clean = writeSyntheticPng(join(dir, 'clean.png'), 320, 180, 'clean');
  run(0, 'import', '--file', clean, '--shot', 'S07', '--source', 'manual');
  mkdirSync(join(dir, 'edit'), { recursive: true });
  const outputs = [];
  for (const kind of ['derive', 'splice']) {
    const path = 'edit/' + kind + '.png';
    const sha256 = sha256File(writeSyntheticPng(join(dir, path), 64, 48, kind));
    const sources = kind === 'derive' ? { source: record.files[0], command: 'convert first.png out.png' }
      : { part_a: record.files[0], part_b: record.files[1] };
    writeFileSync(join(dir, 'edit', 'S06-' + kind + '.json'),
      JSON.stringify({ shot: 'S06', output: { path, sha256 }, ...sources }));
    outputs.push(path);
  }
  run(0, 'order', 'quarantine', '--order', 'sample', '--reason', '编辑参考不符', '--evidence', evidence);
  run(0, 'audit', '--sha', clean);
  for (const path of outputs) assert.equal(run(3, 'audit', '--sha', path).code, 'QUARANTINED_IMAGE');
});

test('视频下单核对已隔离的契约参考时保留隔离规则码', t => {
  const { root, dir, env, run, collect, second, evidence } = fixture(t);
  const ref = join(dir, 'refs/keyframes/S06.png');
  mkdirSync(join(dir, 'refs/keyframes'), { recursive: true });
  copyFileSync(second, ref);
  collect(0, '--actual-refs', 'none');
  const clean = writeSyntheticPng(join(dir, 'clean.png'), 320, 180, 'clean');
  run(0, 'import', '--file', clean, '--shot', 'S06', '--source', 'manual', '--step', 'keyframe');
  const film = join(dir, 'film.json');
  writeFileSync(film, JSON.stringify({ ...JSON.parse(readFileSync(film)), required_chain: ['keyframe'] }));
  const signing = createTestSigningEnv(root, env);
  grantSignedBudget(dir, signing, { videoModel: 'minimax-h3' });
  const report = { schema: 1, shot: 'S06', attempt: 1, kind: 'keyframe', result: 'pass',
    inputs: [{ sha256: sha256File(clean) }], contract_sha256: run(0, 'contract', '--shot', 'S06').contract_sha256,
    reference: { endpoint: 'first', source: 'refs/keyframes/S06.png', source_sha256: sha256File(ref) } };
  writeFileSync(join(dir, 'qc/S06/v1/report.json'), JSON.stringify(report));
  run(0, 'order', 'quarantine', '--order', 'sample', '--reason', '编辑参考不符', '--evidence', evidence);
  const result = signing.runVs(['order', 'add', '--film', dir, '--order', 'video', '--shot', 'S06',
    '--step', 'video', '--input', clean, '--maker-model', 'm', '--video-model', 'minimax-h3',
    '--capability', 'mivo.video.minimax-h3', '--json']);
  assert.equal(result.status, 3, result.stdout + result.stderr);
  assert.equal(JSON.parse(result.stdout).code, 'QUARANTINED_IMAGE');
});

test('固定目录别名只在 macOS 统一，不能误认相似路径', async () => {
  const { canonicalFilmPath } = await import('../scripts/lib/quarantine.mjs');
  for (const name of ['tmp', 'var']) {
    const alias = '/' + name + '/film/ref.png';
    const full = '/private' + alias;
    assert.equal(canonicalFilmPath(alias) === canonicalFilmPath(full), process.platform === 'darwin');
    assert.notEqual(canonicalFilmPath('/' + name + '-other/film/ref.png'), canonicalFilmPath(full));
  }
});
