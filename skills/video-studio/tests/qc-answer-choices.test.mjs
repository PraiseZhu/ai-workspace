import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runVs } from './fixtures/helpers.mjs';
import { keyPath, perfectVision, readJson, setupVisionEnv } from './fixtures/vision/make-vision.mjs';
import { skipIfCiMissingFfmpeg } from './fixtures/qc/make-fixtures.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildQuestions, validateVisionReport } from '../scripts/lib/qc-vision.mjs';

function pack(packId = 'pack-a', endpoint = 'first', kind = 'keyframe', text = '纸船靠岸。岸边摆着竹篮。', nodes = ['T01', 'T02'], reverse = false) {
  const items = [{ id: 'F01', files: ['image.png'] }, { id: 'F02', files: ['other.png'] }];
  return buildQuestions({
    packId, kind, endpoint, items: reverse ? items.reverse() : items,
    shot: { id: 'S06', source_nodes: nodes, hands_visible: true },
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

test('SC1 本镜角色与道具保留完整名称，只在提到它的句子里列出', () => {
  const doc = buildQuestions({
    packId: 'names', kind: 'video', items: [],
    shot: { props: [{ name: '铜铃手链' }, '木箱模型', '未提到的道具'] },
    targetCharacters: [{ id: 'A', name: '小满' }],
    contract: { items: [{ id: 'props', detector: 'vision', text: '小满提起铜铃手链。木箱模型。' }] },
  });
  const { sentences, objects } = doc.questions[0].choices;
  assert.deepEqual(objects.map(o => [o.text, o.sentence_id]), [
    ['小满', sentences[0].id], ['铜铃手链', sentences[0].id], ['木箱模型', sentences[1].id],
  ]);
});

function fixture(text, nodes = ['T01', 'T02']) {
  const doc = pack('pack-a', 'first', 'keyframe', text, nodes);
  const [q] = doc.questions;
  const c = q.choices;
  const key = {
    pack_id: doc.pack_id, kind: 'keyframe', endpoint: 'first', program_bound: true,
    reference: { endpoint: 'first', source: 'board', source_sha256: 'a', approved_file: 'board.png',
      approved_sha256: 'b', pack_file: doc.moment_reference, pack_sha256: 'c' },
    items: [{ id: 'F01', code: '1234', source: 'input' }, { id: 'F02', code: '5678', source: 'canary' }],
    canary: { item_id: 'F02', defect: 'hands_count' },
    question_ids: doc.questions.map(x => x.id), question_sources: { [q.id]: q.source },
    intent_scope: { ids: [q.id], contract_ids: [q.id], nodes, choices: { [q.id]: c } },
    answer_items: true,
  };
  const report = doc.answer_format;
  report.items = key.items.map(({ id, code }, i) => ({ id, code, pass: !i,
    defects: i ? [{ type: 'hands_count', where: '左手', note: '多指' }] : [] }));
  const basis = { sentence_id: c.sentences[0].id, moment_id: c.moments[0].id,
    object_ids: [c.objects[0]?.id], reference_id: c.references[0].id };
  Object.assign(report.answers[0], { applicable: false, note: '这会儿还没到岸', basis });
  return { report, key, basis, c };
}

test('SC2 书童出镜只列画师和书童，原先跨词拼出的第三个对象编号拒收', () => {
  const { report, key, basis, c } = fixture('画师和书童出镜');
  basis.object_ids = [c.objects.find(o => o.text === '书童').id];
  assert.deepEqual(validateVisionReport(report, key).reasons, []);
  basis.object_ids = ['pack-a:Q01:S1M1O3'];
  const result = validateVisionReport(report, key);
  assert.deepEqual(result.reasons, ['BAD_SCHEMA']);
  assert.match(result.details.BAD_SCHEMA.join(), /错对象/);
});

test('SC2 动作句中的对象能选，动作、连词和名词残片不能选', () => {
  for (const [text, required, forbidden = []] of [
    ['旅客手持雨伞', ['旅客', '雨伞']],
    ['画师穿长衫', ['画师', '长衫']],
    ['书童手持折扇', ['书童', '折扇']],
    ['纸船停在岸边', ['纸船']],
    ['发光部件亮起', ['发光部件']],
    ['角色身穿长袍', ['角色', '长袍']],
    ['桌角亮着灯笼', ['灯笼']],
    ['书童拿着折扇', ['折扇']],
    ['老人坐着木椅', ['老人', '木椅']],
    ['少年握着火把', ['火把']],
    ['灯笼挂着红穗', ['灯笼']],
    ['书童抱着木箱', ['木箱']],
    ['老人佩戴玉佩', ['玉佩']],
    ['路灯点亮', ['路灯']],
    ['穿着和服的女子站在门前', ['和服', '女子'], ['服']],
    ['按下红色按钮', ['按钮'], ['下红色', '钮']],
    ['但是木箱未开', ['木箱'], ['但', '木箱未开']],
    ['或者摆着折扇', ['折扇'], ['者']],
    ['人物参与演出', ['人物'], ['人物参']],
    ['金属按钮发光', ['按钮'], ['钮']],
    ['室内，铜壶放在桌上', ['室内', '铜壶'], ['室']],
    ['画师和书童正在出镜', ['书童'], ['书童正在']],
    ['书童与折扇均出现在画面里', ['折扇'], ['折扇均', '在画面']],
    ['木箱里装着金属部件', ['木箱', '金属部件'], ['装着']],
    ['主角穿红色外套，手持铜铃', ['主角', '铜铃'], ['红色']],
  ]) {
    const { key, report, basis, c } = fixture(text);
    for (const name of required) {
      const option = c.objects.find(o => o.text === name);
      assert.ok(option, `${text} 缺少 ${name}`);
      basis.object_ids = [option.id];
      assert.deepEqual(validateVisionReport(report, key).reasons, [], text);
    }
    for (const name of forbidden) assert.ok(!c.objects.some(o => o.text === name), `${text} 多出 ${name}`);
  }
});

test('SC1 不从方位、时间、属性或谓语猜对象，也不截断有颜色的名称', () => {
  for (const [text, expected] of [
    ['红色箱子放在地上', ['红色箱子']], ['红色桌子', ['红色桌子']],
    ['白色门窗', ['白色门窗']], ['黑色门框', ['黑色门框']], ['黑色椅子', ['黑色椅子']],
    ['红色木箱', ['红色木箱']], ['青铜灯笼', ['青铜灯笼']], ['铜铃手链', ['铜铃手链']],
    ['主角手持长剑望向远方', ['主角', '长剑']],
    ['不得出现多余、缺失或畸形手指', ['手指']],
    ...['画面中', '镜头中', '首帧', '尾帧', '门前', '岸边', '画面中必须', '镜头中必须', '首帧必须']
      .map(prefix => [prefix + '出现纸船', ['纸船']]),
  ]) {
    const { c } = fixture(text);
    assert.deepEqual(c.objects.map(o => o.text), expected, text);
  }
});

test('SC2 只有无对象句能选已签画面，逐句、逐时刻核对，不能自动补号', () => {
  const text = '窗外飘雪。纸船靠岸。天色渐暗。';
  const { report, key, basis, c } = fixture(text, ['T01', 'T02', 'T03']);
  const [first, second, third] = c.sentences;
  const options = c.objects.filter(o => o.sentence_id === first.id);
  assert.equal(options.length, 2);
  assert.ok(options.every(o => o.kind === 'signed_frame' && o.text === '本刻已签参考图画面'));
  assert.deepEqual(c.objects.filter(o => o.sentence_id === second.id).map(o => o.text), ['纸船', '纸船']);
  assert.deepEqual(validateVisionReport(report, key).reasons, []);
  const otherPack = pack('another', 'first', 'keyframe', text).questions[0].choices;
  for (const [patch, reason] of [
    [{ sentence_id: second.id }, /错对象/],
    [{ sentence_id: third.id }, /错对象/],
    [{ sentence_id: second.id, object_ids: [second.id + 'M1F'] }, /错对象/],
    [{ reference_id: undefined }, /缺编号/],
    [{ moment_id: undefined }, /缺编号/],
    [{ moment_id: c.moments[1].id }, /错时刻/],
    [{ reference_id: first.id }, /错参考图/],
    [{ object_ids: [otherPack.objects[0].id] }, /其他镜头/],
    [{ object_ids: [] }, /缺编号/],
    [{ object_ids: [options[0].id, options[1].id] }, /错时刻/],
    [{ sentence_id: second.id, object_ids: [c.objects.find(o => o.text === '纸船').id, options[0].id] }, /错对象/],
    [{ sentence_id: second.id, moment_id: c.moments[1].id, object_ids: [c.objects.find(o => o.text === '纸船').id] }, /错时刻/],
  ]) {
    report.answers[0].basis = { ...basis, ...patch };
    const result = validateVisionReport(report, key);
    assert.deepEqual(result.reasons, ['BAD_SCHEMA']);
    assert.match(result.details.BAD_SCHEMA.join(), reason);
  }
});

test('SC1/SC2 有签图的短句可选编号，条目顺序不影响选项，无签图不声称有签图', () => {
  for (const text of ['人站在门前', '灯挂在墙上', '猫躺在沙发上', '窗外飘雪', '画面里不得出现字幕和水印']) {
    const { report, key, c } = fixture(text);
    assert.ok(c.objects.length, text);
    assert.deepEqual(validateVisionReport(report, key).reasons, [], text);
    assert.deepEqual(pack('pack-a', 'first', 'keyframe', text, undefined, true).questions[0].choices, c);
    const video = pack('v', null, 'video', text);
    assert.ok(video.questions.every(q => !q.choices.objects.some(o => o.kind === 'signed_frame')));
  }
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
