import { validateVisionReport } from '../scripts/lib/qc-vision.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { adoptProject, sha256File } from '../scripts/lib/film.mjs';
import { writeSyntheticPng } from './fixtures/helpers.mjs';
import { createTestSigningEnv } from './fixtures/approvals/signing-helpers.mjs';
import { keyPath, perfectVision, readJson, setupVisionEnv } from './fixtures/vision/make-vision.mjs';

const A = 'video-qc';
const B = 'video-qc-b';
const model = 'meta/muse-ember-1.1';
const seat = (session_id, harness = 'pi', name = model) => ({ ok: true, session_id, current_route: { harness, model: name } });

function fixture(t, listed = true, modern = false, independent = false) {
  const e = setupVisionEnv('vs-mixed-');
  t.after(() => e.cleanup());
  const signing = createTestSigningEnv(join(e.root, 'skills'), e.env);
  cpSync(new URL('../config/defects.json', import.meta.url), join(signing.sandboxRoot, 'config/defects.json'));
  for (const file of ['sync/video-routes.json', 'skills/approve-exec/scripts/lib/seat-check.mjs']) {
    cpSync(new URL(`../../../${file}`, import.meta.url), join(e.root, file));
  }
  if (independent) {
    // 仅颠倒夹具里的候选顺序，模拟首选本来就独立。
    const file = join(e.root, 'sync/video-routes.json');
    const config = readJson(file);
    config.routes.find(r => r.id === A).candidates.reverse();
    writeFileSync(file, JSON.stringify(config));
  }
  function run(args, env = signing.envVerify, status = 0) {
    const r = signing.runVs([...args, '--film', e.filmDir, '--json'], env);
    assert.equal(r.status, status, r.stdout + r.stderr);
    return JSON.parse(r.stdout);
  }
  function sign(gate, ...args) {
    const req = run(['gate', 'request', '--gate', gate, ...args]);
    run(['gate', 'sign', '--request', req.request_path, '--decision', 'pass', '--words', '同意'], signing.envSign);
  }
  const save = (file, data) => {
    writeFileSync(join(e.filmDir, file), JSON.stringify(data));
    return file;
  };
  const hash = file => sha256File(join(e.filmDir, file));
  const dir = 'qc/S06/v1';
  mkdirSync(join(e.filmDir, dir), { recursive: true });
  mkdirSync(join(e.libDir, 'data'), { recursive: true });
  const vision = { kind: 'vision', status: 'trusted', by_route: {
    [A]: { status: 'trusted', model_readback: model }, [B]: { status: 'trusted', model_readback: model },
  } };
  const program = { kind: 'program', status: 'trusted' };
  writeFileSync(join(e.libDir, 'data/trust.json'), JSON.stringify({ schema: 1, suites: {
    grain: program, motion: program, hands: vision, 'likeness-synth-series': vision,
  } }));
  const shot = { schema: 1, shot: 'S06', attempt: 1 };
  save(dir + '/program.json', { ...shot, kind: 'keyframe', pass: true, auto_pass: true, defects: [], suspicious_frames: [] });
  sign('scope', '--file', save('qc/policy.json', {
    schema: 1, dual_qc_shots: ['S06'], same_model_arbiter_shots: listed ? ['S06'] : [], hand_correction_shots: [],
  }));
  if (!modern) adoptProject({ projectDir: e.filmDir, legacyMigrate: true });
  const board = join(e.filmDir, 'review/pack');
  mkdirSync(board, { recursive: true });
  writeSyntheticPng(join(board, 'board.png'), 320, 180, 'board');
  sign('g0', '--pack', board, '--video-model', 'minimax-h3');
  const args = ['--shot', 'S06', '--attempt', '1'];
  run(['qc', 'pack', ...args, '--kind', 'keyframe']);
  const key = readJson(keyPath(e.libDir, 'synth-film', 'S06', 1));
  const make = seat('maker', 'acp', 'gemini-4-neon');
  const json = data => join(e.filmDir, save('input.json', data));
  const dispatch = (status = 0, role = 'qc') =>
    run(['dispatch', role, ...args, '--digests', json({ make })], undefined, status);
  function register(tpl, reader) {
    const receipt = { managed_by: 'model-group', model_group: B, session_id: reader.session_id };
    run(['dispatch', 'record', ...args, '--role', tpl.role, '--prompt', tpl.prompt,
      '--receipt', join(e.filmDir, save('receipt.json', receipt)), '--dispatcher', make.session_id,
      '--digests', json({ make, [modern ? 'qc' : 'qc_b']: reader })]);
  }
  const record = (file, reader, status = 0) => run(['qc', 'record', ...args, '--self-qc',
    '--route', B, '--vision', join(e.filmDir, file), '--verifier-model', model,
    '--digests', json({ make, [modern ? 'qc' : 'qc_b']: reader })], undefined, status);
  function report(readers) {
    const arb = save(dir + '/arbiter.json', { ...shot, pack_id: key.pack_id, verdict: 'pass', reason: '复核通过' });
    return run(['qc', 'report', ...args, '--arbiter', arb, '--arbiter-sha256', hash(arb),
      '--digests', json({ make, qc_b: readers, lead: seat('lead', 'codex', 'gpt-6.3-astra') })]);
  }
  mkdirSync(join(e.filmDir, dir, 'pack/out'), { recursive: true });
  return { dir: e.filmDir, dispatch, register, record, report, hash, save, answer: perfectVision(key) };
}

test('SC1 签署镜头两席独立输出，已有文件拒派', t => {
  const f = fixture(t);
  const a = f.dispatch();
  for (const tpl of [a, a.secondary]) {
    assert.deepEqual(tpl.allowed_readbacks, ['pi/muse-ember-1.1']);
    assert.equal(tpl.create_worker.model_group, B);
    assert.ok(tpl.create_worker.initial_task.includes(tpl.vision_path));
  }
  assert.notEqual(a.vision_path, a.secondary.vision_path);
  const path = f.save(a.secondary.vision_path, f.answer);
  const before = f.hash(path);
  assert.equal(f.dispatch(2).code, 'VISION_OUTPUT_EXISTS');
  assert.equal(f.hash(path), before);
});

test('SC1 独立首选保留原路由和固定正文', t => {
  const f = fixture(t, true, false, true);
  const a = f.dispatch();
  assert.equal(a.create_worker.model_group, A);
  assert.equal(a.vision_path, 'qc/S06/v1/pack/out/vision-video-qc.json');
  assert.deepEqual(a.secondary, f.dispatch(0, 'qc-b'));
});

test('SC2 归档目标已存在时不覆盖', t => {
  const f = fixture(t);
  const tpl = f.dispatch();
  const reader = seat('reader');
  f.register(tpl, reader);
  const path = f.save('qc/S06/v1/vision-1.json', { original: true });
  const before = f.hash(path);
  assert.equal(f.record(f.save(tpl.vision_path, f.answer), reader, 2).code, 'VISION_OUTPUT_EXISTS');
  assert.equal(f.hash(path), before);
});

test('SC1 清单外禁止派出同框架首选', t => {
  assert.match(fixture(t, false).dispatch(2).message, /video-qc 首选候选与制作同框架/);
});

test('SC2 不同会话不同文件可裁定，第三份拒收', t => {
  const f = fixture(t);
  const a = f.dispatch();
  const readers = [seat('first'), seat('second')];
  for (const [i, tpl] of [a, a.secondary].entries()) {
    f.register(tpl, readers[i]);
    const r = f.record(f.save(tpl.vision_path, f.answer), readers[i]);
    assert.equal(r.record.valid, true, JSON.stringify(r));
  }
  const report = f.report([...readers].reverse());
  assert.equal(report.pass_mode, 'same_model_arbiter', JSON.stringify(report));
  assert.ok(f.record(a.vision_path, readers[0], 2).reasons.includes('DUPLICATE_ROUTE_ANSWER'));
});

for (const changed of [false, true]) {
  test('SC2 旧版首卷仅在登记和文件一致时补收新席位，文件变更=' + changed, t => {
    const f = fixture(t);
    const old = f.dispatch(0, 'qc-b');
    const readers = [seat('old'), seat('next')];
    f.register(old, readers[0]);
    f.record(f.save(old.vision_path, f.answer), readers[0]);
    const ledger = join(f.dir, 'qc/S06/v1/vision-records.jsonl');
    const prior = readJson(ledger);
    delete prior.vision_path;
    writeFileSync(ledger, JSON.stringify(prior) + '\n');
    if (changed) f.save(old.vision_path, { changed: true });
    const before = f.hash(old.vision_path);
    const next = f.dispatch().secondary;
    f.register(next, readers[1]);
    const r = f.record(f.save(next.vision_path, f.answer), readers[1], changed ? 2 : 0);
    if (changed) assert.ok(r.reasons.includes('DUPLICATE_ROUTE_ANSWER'));
    else assert.equal(f.report(readers).pass_mode, 'same_model_arbiter');
    assert.equal(f.hash(old.vision_path), before);
  });
}

for (const mode of ['同会话', '同文件', '清单外', '新片']) {
  test('SC2 拒收第二份 ' + mode, t => {
    const f = fixture(t, mode !== '清单外', mode === '新片');
    const a = f.dispatch(0, mode === '清单外' ? 'qc-b' : 'qc');
    const first = seat('first');
    const second = mode === '同会话' ? first : seat('second');
    f.register(a, first);
    if (second !== first) f.register(a.secondary ?? a, second);
    f.record(f.save(a.vision_path, f.answer), first);
    const path = mode === '同文件' ? a.vision_path : f.save(a.secondary?.vision_path ?? 'other.json', f.answer);
    assert.ok(f.record(path, second, 2).reasons.includes('DUPLICATE_ROUTE_ANSWER'));
  });
}

test('SC5 仅允许给整句引文里的对象补部位或景别', () => {
  const original = '分镜要求白厅三席入画，哑光发束清晰可见，画面整体偏暗，背景昏暗，天空灰蒙蒙，铜壶摆放在桌上';
  const key = {
    pack_id: 'test', kind: 'keyframe', endpoint: 'first', program_bound: true,
    reference: { endpoint: 'first', source: 'board', source_sha256: 'a', approved_file: 'board.png',
      approved_sha256: 'b', pack_file: 'reference-storyboard-first.png', pack_sha256: 'c' },
    items: [{ id: 'image', code: '1234', source: 'input' }], question_ids: ['q'],
    question_sources: { q: 'shot.S06.must.1' },
    intent_scope: { ids: ['q'], contract_ids: ['q'], nodes: ['S01', 'S02'], text: { q: original } },
  };
  const check = note => {
    const vision = perfectVision(key);
    Object.assign(vision.answers[0], { applicable: false, items: [], note });
    return validateVisionReport(vision, key);
  };
  const note = '「' + original + '」属于 S02，本刻 reference-storyboard-first.png 没有三席面部与发束特写';
  const cases = [
    ...['等对象', '等', '之类', '等内容', '等物品', '等东西', '等细节', '等项目'].map(end => ['白厅三席、发束特写' + end, true]),
    ['偏暗特写', false],
    ['昏暗特写', false],
    ['灰蒙蒙特写', false],
    ['铜壶特写', true],
    ['白厅三席、窗外雪山等对象', false],
    ['哑光特写', false],
    ['哑光面部', false],
    ['白厅特写', false],
  ];
  const mismatches = cases.filter(([phrase, valid]) => {
    const r = check(note.replace('三席面部与发束特写', phrase));
    return valid ? !r.valid : !r.reasons.includes('BAD_SCHEMA');
  });
  assert.deepEqual(mismatches, []);
  for (const object of ['三席面部', '发束特写', '三席面部与发束特写']) {
    const result = check(note.replace('三席面部与发束特写', object));
    assert.equal(result.valid, true, JSON.stringify(result));
  }
  for (const bad of [note.replace('三席面部与发束特写', '窗外雪山'), note.replace(/没有.*/, '不相关'),
    note.replace('发束特写', '窗外雪山'), note.replace(/没有.*/, '没有分镜特写'), note.replace('三席面部与发束特写', '清晰特写'),
    note.replace('S02', ''), note.replace('，哑光发束清晰可见', '')]) {
    assert.ok(check(bad).reasons.includes('BAD_SCHEMA'), bad);
  }
});
