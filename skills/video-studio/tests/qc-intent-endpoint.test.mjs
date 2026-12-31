import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildShotContract } from '../scripts/lib/contract.mjs';
import { buildQuestions, validateVisionReport } from '../scripts/lib/qc-vision.mjs';
import { runVs } from './fixtures/helpers.mjs';
import { keyPath, perfectVision, readJson, setupVisionEnv } from './fixtures/vision/make-vision.mjs';

const save = (path, data) => writeFileSync(path, JSON.stringify(data));
const nodes = ['S47', 'S48', 'S49'];

function fixture(t, mode) {
  const e = setupVisionEnv('vs-intent-endpoint-');
  t.after(e.cleanup);
  const path = join(e.filmDir, 'shots.json');
  const doc = readJson(path);
  const shot = doc.shots.find(s => s.id === 'S06');
  Object.assign(shot, { mode, source_nodes: nodes, intentional: ['落杯', '空掌', '桶底'],
    camera: '镜头推近', prompt: '不公开的提示词' });
  save(path, doc);
  const contract = buildShotContract(e.filmDir, shot.id);
  return { ...e, shot, contract };
}

test('SC1 首尾定位包含做法 C 运镜，其他包不增加适用性说明', t => {
  const { shot, contract } = fixture(t, 'C');
  const build = (kind, endpoint, source_nodes = nodes) =>
    buildQuestions({ kind, endpoint, shot: { ...shot, source_nodes }, contract, items: [] });
  for (const [side, expected] of [['first', /首帧.*第 1 个时刻.*S47/], ['last', /末帧.*第 3 个时刻.*S49/]]) {
    const pack = build('keyframe', side);
    const intent = pack.questions.filter(q => /^shot\.S06\.(intentional\.|camera$)/.test(q.source));
    assert.equal(intent.length, 4);
    for (const q of intent) {
      assert.match(q.question, expected);
      assert.match(q.question, /S47、S48、S49/);
      assert.match(q.question, /不适用/);
    }
    assert.match(pack.rules.join(' '), /applicable/);
    assert.doesNotMatch(JSON.stringify(pack), /不公开的提示词/);
  }
  for (const pack of [build('video', 'first'), build('transition', 'last'),
    build('keyframe', undefined), build('keyframe', 'first', ['S47'])]) {
    assert.doesNotMatch(JSON.stringify(pack), /applicable|不适用|S47、S48/);
  }
});

test('SC1 正式出包与双路登记，不适用单列且不能抵消另一路不满足', t => {
  const e = fixture(t, 'A');
  const run = (...args) => {
    const res = runVs(['qc', ...args, '--film', e.filmDir, '--shot', 'S06', '--attempt', '1', '--json'], e.env);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    return JSON.parse(res.stdout);
  };
  const pack = run('pack', '--kind', 'keyframe', '--endpoint', 'first');
  const doc = readJson(join(pack.pack_dir, 'questions.json'));
  assert.doesNotMatch(JSON.stringify(doc), /镜头推近|不公开的提示词/);
  const key = readJson(keyPath(e.libDir, 'synth-film', 'S06', 1));
  assert.equal(key.contract_sha256, e.contract.contract_sha256);
  const ids = doc.questions.filter(q => q.source.includes('.intentional.')).map(q => q.id);
  assert.equal(ids.length, 3);
  for (const id of ids) assert.match(doc.questions.find(q => q.id === id).question, /首帧.*S47/);
  const vision = perfectVision(key);
  const answer = id => vision.answers.find(a => a.id === id);
  const other = { applicable: false, pass: true, items: [], note: '「桶底」属于 S49' };
  Object.assign(answer(ids[1]), other, { note: '「空掌」属于 S48' });
  Object.assign(answer(ids[2]), other);
  const validate = (k, v) => validateVisionReport(v, k);
  assert.equal(validate(key, vision).valid, true);
  const multi = structuredClone(key);
  multi.intent_scope.text[ids[2]] = '镜头推近。桶底。';
  assert.equal(validate(multi, vision).valid, true);
  const duplicate = structuredClone(vision);
  duplicate.answers.push({ id: ids[2], pass: true });
  assert.ok(validate(key, duplicate).reasons.includes('BAD_SCHEMA'));
  for (const change of [{ note: undefined }, { note: ' ' }, { note: 'S49' }, { note: '桶底属于 S47' },
    { note: '属于S48' }, { note: '「空掌」属于 S48' }, { note: '桶底属于 S490' },
    { pass: false }, { items: ['P01'] },
    { items: undefined }, { applicable: true }]) {
    const bad = structuredClone(vision);
    Object.assign(bad.answers.find(a => a.id === ids[2]), change);
    assert.ok(validate(key, bad).reasons.includes('BAD_SCHEMA'), JSON.stringify(change));
  }
  const ordinary = structuredClone(vision);
  Object.assign(ordinary.answers.find(a => !ids.includes(a.id)), other);
  assert.ok(validate(key, ordinary).reasons.includes('BAD_SCHEMA'));
  for (const k of [{ ...key, kind: 'video' }, { ...key, kind: 'transition' },
    { ...key, intent_scope: { ids, nodes: ['S47'] } }, { ...key, endpoint: undefined }, { ...key, intent_scope: undefined }]) {
    assert.ok(validate(k, vision).reasons.includes('BAD_SCHEMA'));
  }
  const path = join(e.root, 'vision.json');
  const report = () => readJson(join(e.filmDir, 'qc', 'S06', 'v1', 'report.json'));
  save(path, vision);
  run('record', '--vision', path, '--route', 'video-qc', '--verifier-model', 'claude-opus-5-5');

  vision.answers = vision.answers.map(a => a.id === ids[2]
    ? { id: a.id, pass: false, items: [key.items.find(i => i.source === 'input').id], note: '未见桶底' } : a);
  save(path, vision);
  run('record', '--vision', path, '--route', 'video-qc-b', '--verifier-model', 'gemini-4-neon');
  assert.deepEqual(report().not_applicable_questions, [ids[1]]);
  assert.equal(report().defects.some(d => d.question === ids[1]), false);
  assert.equal(report().result, 'fail');
  assert.ok(report().defects.some(d => d.question === ids[2]));
  assert.ok(!report().not_applicable_questions?.includes(ids[2]));
});
