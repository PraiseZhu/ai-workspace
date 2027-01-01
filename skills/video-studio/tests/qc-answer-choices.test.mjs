import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runVs } from './fixtures/helpers.mjs';
import { keyPath, perfectVision, readJson, setupVisionEnv } from './fixtures/vision/make-vision.mjs';
import { skipIfCiMissingFfmpeg } from './fixtures/qc/make-fixtures.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildQuestions, validateVisionReport } from '../scripts/lib/qc-vision.mjs';

function pack(packId = 'pack-a', endpoint = 'first', kind = 'keyframe', text = '纸船靠岸。岸边摆着竹篮。') {
  return buildQuestions({
    packId, kind, endpoint, items: [{ id: 'F01', files: ['image.png'] }, { id: 'F02', files: ['other.png'] }],
    shot: { id: 'S06', source_nodes: ['T01', 'T02'], hands_visible: true },
    contract: { items: [{ id: 'shot.S06.must.1', kind: 'must', detector: 'vision', text }] },
    momentReference: kind === 'keyframe' ? `reference-storyboard-${endpoint}.png` : null,
    endpointFiles: kind === 'video' ? ['reference-endpoint-first.png'] : [],
  });
}

test('SC1 首尾帧和视频逐题给出四类选项，编号包内唯一且不指示对照图', () => {
  for (const doc of [pack(), pack('b', 'last'), pack('c', null, 'video')]) {
    assert.equal(doc.answer_format.choice_version, 1);
    const ids = new Set();
    for (const { choices } of doc.questions) {
      assert.deepEqual(Object.keys(choices).sort(), ['moments', 'objects', 'references', 'sentences']);
      assert.doesNotMatch(JSON.stringify(choices), /canary|对照题|F01|F02|other.png|image.png/i);
      for (const entries of Object.values(choices)) {
        assert.ok(Array.isArray(entries));
        for (const { id } of entries) {
          assert.ok(id && !ids.has(id));
          ids.add(id);
        }
      }
    }
    assert.ok(ids.size);
  }
  assert.deepEqual(pack('b', 'last').questions[0].choices.moments.map(m => m.node), ['T01']);
});

test('SC1 对象按完整短语列出，不能跨动作拼接或把判断词当对象', () => {
  for (const [text, expected] of [
    ['画师和书童出镜', ['画师', '书童']],
    ['展柜里陈列了发光部件和金属部件。', ['展柜', '发光部件', '金属部件']],
    ['发光部件与铜铃均装在木箱内。', ['发光部件', '铜铃', '木箱']],
    ['主角的头身比与轮廓是否与设定图一致？', ['主角', '头身比', '轮廓', '设定图']],
  ]) {
    const { choices } = pack('pack-j', 'first', 'keyframe', text).questions[0];
    assert.deepEqual(choices.objects.map(o => o.text), expected, text);
  }
});

function fixture(text) {
  const doc = pack('pack-a', 'first', 'keyframe', text);
  const [q] = doc.questions;
  const c = q.choices;
  const key = {
    pack_id: doc.pack_id, kind: 'keyframe', endpoint: 'first', program_bound: true,
    reference: { endpoint: 'first', source: 'board', source_sha256: 'a', approved_file: 'board.png',
      approved_sha256: 'b', pack_file: doc.moment_reference, pack_sha256: 'c' },
    items: [{ id: 'F01', code: '1234', source: 'input' }, { id: 'F02', code: '5678', source: 'canary' }],
    canary: { item_id: 'F02', defect: 'hands_count' },
    question_ids: doc.questions.map(x => x.id), question_sources: { [q.id]: q.source },
    intent_scope: { ids: [q.id], contract_ids: [q.id], nodes: ['T01', 'T02'], choices: { [q.id]: c } },
    answer_items: true,
  };
  const report = doc.answer_format;
  report.items = key.items.map(({ id, code }, i) => ({ id, code, pass: !i,
    defects: i ? [{ type: 'hands_count', where: '左手', note: '多指' }] : [] }));
  const basis = { sentence_id: c.sentences[0].id, moment_id: c.moments[0].id,
    object_ids: [c.objects[0].id], reference_id: c.references[0].id };
  Object.assign(report.answers[0], { applicable: false, note: '这会儿还没到岸', basis });
  return { report, key, basis, c };
}

test('SC2 书童出镜只列画师和书童，原先跨词拼出的第三个对象编号拒收', () => {
  const { report, key, basis, c } = fixture('画师和书童出镜');
  basis.object_ids = [c.objects.find(o => o.text === '书童').id];
  assert.deepEqual(validateVisionReport(report, key).reasons, []);
  basis.object_ids = ['pack-a:Q01:S1O3'];
  const result = validateVisionReport(report, key);
  assert.deepEqual(result.reasons, ['BAD_SCHEMA']);
  assert.match(result.details.BAD_SCHEMA.join(), /错对象/);
});

test('SC2 正确编号不解析引文，漏检仍作废', () => {
  const { report, key } = fixture();
  assert.deepEqual(validateVisionReport(report, key).reasons, []);
  Object.assign(report.items[1], { defects: [], pass: true });
  assert.deepEqual(validateVisionReport(report, key).reasons, ['CANARY_MISSED']);
});

test('SC2 逐类拒收错误编号，不用文字兜底', () => {
  const { report, key, basis, c } = fixture();
  for (const [patch, reason] of [
    [{ object_ids: [c.objects.find(o => o.text === '竹篮').id] }, /错对象/],
    [{ moment_id: 'T01' }, /错时刻/],
    [{ reference_id: c.sentences[0].id }, /错参考图/],
    [{ object_ids: [] }, /缺编号/],
    [{ sentence_id: undefined }, /缺编号/],
    [{ moment_id: pack('pack-b').questions[0].choices.moments[0].id }, /其他镜头/],
  ]) {
    report.answers[0].basis = { ...basis, ...patch };
    const result = validateVisionReport(report, key);
    assert.deepEqual(result.reasons, ['BAD_SCHEMA']);
    assert.match(result.details.BAD_SCHEMA.join(), reason);
  }
  delete report.answers[0].basis;
  assert.match(validateVisionReport(report, key).details.BAD_SCHEMA.join(), /缺编号/);
});

test('SC2 实际出包后用落盘题号判意图题，缺时刻拒收', t => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const e = setupVisionEnv('vs-choices-', []);
  t.after(e.cleanup);
  const path = join(e.filmDir, 'shots.json');
  const shots = readJson(path);
  Object.assign(shots.shots.find(s => s.id === 'S06'), {
    source_nodes: ['T01', 'T02'], intentional: ['尾帧出现纸船'],
  });
  writeFileSync(path, JSON.stringify(shots));
  const args = ['--film', e.filmDir, '--shot', 'S06', '--attempt', '1',
    '--image', e.keyframe, '--endpoint', 'first', '--json'];
  for (const command of [['qc-program'], ['qc', 'pack', '--kind', 'keyframe']]) {
    const result = runVs([...command, ...args], e.env);
    assert.equal(result.status, 0, result.stderr + result.stdout);
  }
  const doc = readJson(join(e.filmDir, 'qc/S06/v1/pack/questions.json'));
  const key = readJson(keyPath(e.libDir, 'synth-film', 'S06', 1));
  const q = doc.questions.find(q => q.source === 'shot.S06.intentional.1');
  assert.deepEqual(key.intent_scope.choices[q.id], q.choices);
  const report = perfectVision(key);
  report.choice_version = doc.answer_format.choice_version;
  const answer = report.answers.find(a => a.id === q.id);
  Object.assign(answer, { applicable: false, items: [], basis: {
    sentence_id: q.choices.sentences[0].id, moment_id: q.choices.moments[0].id,
  } });
  assert.deepEqual(validateVisionReport(report, key).reasons, []);
  delete answer.basis.moment_id;
  assert.match(validateVisionReport(report, key).details.BAD_SCHEMA.join(), /缺编号/);
});
