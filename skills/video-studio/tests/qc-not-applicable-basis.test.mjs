import test from 'node:test';
import assert from 'node:assert/strict';
import { buildQuestions, validateVisionReport } from '../scripts/lib/qc-vision.mjs';

const ORIGINAL = '仅在书房里，Ada Park 和两位画师穿长衫';
const REF_FILE = 'reference-storyboard-first.png';

function makeUniversalFixture() {
  const key = {
    pack_id: 'pack-na-wording',
    kind: 'keyframe',
    endpoint: 'first',
    program_bound: true,
    reference: {
      endpoint: 'first',
      source: 'board',
      source_sha256: 'a',
      approved_file: 'board.png',
      approved_sha256: 'b',
      pack_file: REF_FILE,
      pack_sha256: 'c',
    },
    items: [
      { id: 'image', code: '1234', source: 'input' },
      { id: 'canary', code: '5678', source: 'canary' },
    ],
    canary: { item_id: 'canary', defect: 'hands_count' },
    question_ids: ['q'],
    question_sources: { q: 'shot.S06.must.1' },
    intent_scope: {
      ids: ['q'],
      contract_ids: ['q'],
      nodes: ['S01', 'S02'],
      text: { q: ORIGINAL },
    },
  };
  return key;
}

function makeVision(key, note, { catchCanary = true, answerPatch = {} } = {}) {
  return {
    schema: 1,
    pack_id: key.pack_id,
    items: [
      { id: 'image', code: '1234', defects: [], pass: true },
      {
        id: 'canary',
        code: '5678',
        defects: catchCanary ? [{ type: 'hands_count', where: '右手', note: '手指根数不对' }] : [],
        pass: !catchCanary,
      },
    ],
    answers: [
      {
        id: 'q',
        applicable: false,
        pass: true,
        items: [],
        note,
        ...answerPatch,
      },
    ],
  };
}

const basis = { quote: ORIGINAL, moment: 'S02', ref: REF_FILE, shows: '室外街道' };
const legacy = `「${ORIGINAL}」属于 S02，本刻分镜（${REF_FILE}）是室外街道`;
function check(value, { note = '已核对', key = makeUniversalFixture(), catchCanary = true } = {}) {
  const answerPatch = value === undefined ? {} : { basis: value };
  return validateVisionReport(makeVision(key, note, { answerPatch, catchCanary }), key);
}

test('SC1 契约题按字段核对，意图题只需原句和另一时刻', () => {
  const { shows, ...base } = basis;
  for (const value of [basis, { ...base, absent: ['书房'] }, { ...base, absent: ['Ada  Park', '两位画师'] }]) {
    assert.equal(check(value).valid, true, JSON.stringify(value));
  }
  const key = makeUniversalFixture();
  key.intent_scope.contract_ids = [];
  key.question_sources.q = 'shot.S06.intentional.1';
  delete key.reference;
  assert.equal(check({ quote: ORIGINAL, moment: 'S02' }, { key }).valid, true);
});

test('SC1 末帧用首刻原句，整句含标点或省略句末标点均可', () => {
  const key = makeUniversalFixture();
  key.endpoint = key.reference.endpoint = 'last';
  key.reference.pack_file = 'reference-storyboard-last.png';
  key.intent_scope.text.q = 'Ada Park 出镜时穿蓝衣。两位画师全穿灰色长衫。';
  for (const [quote, term] of [['Ada Park 出镜时穿蓝衣。', 'Ada Park'], ['两位画师全穿灰色长衫', '两位画师']]) {
    const value = { quote, moment: 'S01', ref: key.reference.pack_file, absent: [term] };
    assert.equal(check(value, { key }).valid, true);
    assert.ok(check({ ...value, moment: 'S02' }, { key }).reasons.includes('BAD_SCHEMA'));
    assert.ok(check({ ...value, absent: ['蓝衣', '画师'] }, { key }).reasons.includes('BAD_SCHEMA'));
  }
});

test('SC2 格式错误不能由合法 note 或另一个字段补救', () => {
  assert.equal(check(undefined, { note: legacy }).valid, true);
  const { ref, ...noRef } = basis;
  const { shows, ...noEvidence } = basis;
  const invalid = [null, [], false, {}, noRef, noEvidence, { ...basis, extra: true },
    { ...basis, quote: ORIGINAL.split('，')[1] }, { ...basis, ref: 'reference-storyboard-last.png' },
    ...['S01', 'S03', ''].map(moment => ({ ...basis, moment })),
    ...['铜壶', '两位画师人物', '可辨认的Ada Park', 'Ada Lee', 'Ada Parker', 'Ada', '埃及书房', '书房及时', ''].map(
      term => ({ ...basis, absent: ['书房', term] })),
    ...[[], '书房', [null]].map(absent => ({ ...basis, absent })),
    ...['即', '为', REF_FILE, '首帧', 'S01', '可能是街道', '街道吗', '看不清', '不适用', '跳过', '没有书房', null].map(
      shows => ({ ...basis, shows, absent: ['书房'] }))];
  for (const value of invalid) {
    assert.ok(check(value, { note: legacy }).reasons.includes('BAD_SCHEMA'), JSON.stringify(value));
  }
  assert.ok(check(basis, { note: ' ' }).reasons.includes('BAD_SCHEMA'));
});

test('SC2 shows 去掉帧位和判断词后仍须有正面画面内容', () => {
  for (const shows of [
    '本刻分镜没有书房', '本刻没有', '就是', '本刻画面是', '书房未出现', '分镜中无书房', '只是首帧',
    '本刻分镜看不到书房', '本刻分镜看不见书房', '本刻分镜没书房', '画面中看不到书房', '本刻分镜未看到书房',
    '不相关', '画面内没有铜壶', '此处没有铜壶', '铜壶不在', 'S01 画面', 'first.png 画面',
    'S03 画面', 'S99 画面', 's01 画面', 'image-0 画面', 'first 画面',
    'frame 3 画面', '第3画面', 'S03-画面', '图3 画面', '镜头3 画面', 'first-frame 画面',
    '这里并没有书房', '书房不在画面中', '本刻分镜里见不到书房', '未能看到书房', '本刻看 不 到书房',
  ]) {
    const result = check({ ...basis, shows }, { note: legacy });
    assert.ok(result.reasons.includes('BAD_SCHEMA'), shows);
  }
  for (const shows of ['本刻分镜是室外街道', '空无一人的街道', '无人街道']) {
    assert.equal(check({ ...basis, shows }).valid, true, shows);
  }
});

test('SC2 absent 拒收原句中的标点、虚词、动作和题面模板词', () => {
  const key = makeUniversalFixture();
  const quote = '画面是否满足以下要求：在涉及书房时，画师和书童出镜';
  key.intent_scope.text.q = quote;
  for (const term of ['，', '在', '和', '及', '出镜', '画面', '要求', '以下', '满足']) {
    assert.ok(check({ ...basis, quote, absent: [term] }, { key }).reasons.includes('BAD_SCHEMA'), term);
  }
  assert.equal(check({ ...basis, quote, absent: ['画师', '书童'] }, { key }).valid, true);
});

test('SC2 absent 区分对象、连接词与动作', () => {
  const key = makeUniversalFixture();
  for (const [quote, terms] of [
    ['书童把折扇给画师，画师向窗边走动', ['把', '给', '向', '走动']],
    ['从门口出镜时穿蓝衣，手持折扇', ['从', '出镜时穿蓝衣', '穿蓝衣', '手持折扇']],
    ['画师站着，书童坐着，两人都在场', ['站着', '坐着', '在场']],
    ['涉及画师以及书童时及时切换', ['涉及', '以及', '及时']],
  ]) {
    key.intent_scope.text.q = quote;
    for (const term of terms) {
      assert.ok(check({ ...basis, quote, absent: [term] }, { key }).reasons.includes('BAD_SCHEMA'), term);
    }
  }
  for (const term of [
    '提及', '波及', '及格', '殃及', '祸及', '延及', '遍及', '因为', '所以', '通过', '关于', '对于', '由于',
    '站在窗边', '坐在桌边', '躺在椅子上', '看着书房', '递出折扇', '抱着书童', '书童站着', '书童拿着折扇', '书童把折扇给画师',
  ]) {
    const quote = `仅在室内，${term}`;
    key.intent_scope.text.q = quote;
    assert.ok(check({ ...basis, quote, absent: [term] }, { key }).reasons.includes('BAD_SCHEMA'), term);
  }
  for (const term of ['站在窗边的书童', '手持折扇的画师', '一把折扇']) {
    const quote = `${term}出镜`;
    key.intent_scope.text.q = quote;
    assert.equal(check({ ...basis, quote, absent: [term] }, { key }).valid, true, term);
  }
  const quote = '地图上标注埃及';
  key.intent_scope.text.q = quote;
  assert.equal(check({ ...basis, quote, absent: ['埃及'] }, { key }).valid, true);
});

test('SC2 漏检与格式错独立', () => {
  for (const value of [basis, {}]) {
    const result = check(value, { catchCanary: false });
    assert.equal(result.valid, false);
    assert.deepEqual(result.reasons.sort(), value === basis ? ['CANARY_MISSED'] : ['BAD_SCHEMA', 'CANARY_MISSED']);
  }
});

test('SC3 未填 basis 仍按原句式判', () => {
  assert.equal(check(undefined, { note: legacy }).valid, true);
  assert.ok(check(undefined, { note: legacy.replace('是室外', '本身即室外') }).reasons.includes('BAD_SCHEMA'));
});

test('SC1 absent 放过带动作修饰且以名词收尾的连续短语', () => {
  const cases = [
    ['展柜里陈列了发光部件和金属部件。', ['发光部件', '金属部件', '部件']],
    ['发光部件与铜铃均装在木箱内。', ['发光部件', '铜铃']],
    ['蓝色发光部件、发光外壳、发光金属部件、发光指示灯、发光挂钟、发光球和出镜人物都在室内。', ['蓝色发光部件', '发光外壳', '发光金属部件', '发光指示灯', '发光挂钟', '发光球', '发光部件', '出镜人物']],
    ['展柜里陈列了发光部件，墙角有发光的部件。', ['发光的部件']],
    ['发光部件消失两秒。', ['发光部件']],
    ['发光部件滑动一米。', ['发光部件']],
    ['发光部件掉进木箱。', ['发光部件']],
    ['发光部件滚动。', ['发光部件']],
    ['画师拿起发光部件。', ['发光部件']],
    ['灯泡发光三秒。', ['灯泡']],
    ['灯泡发光3s。', ['灯泡']],
    ['灯泡发光三秒钟。', ['灯泡']],
    ['画师站立一分钟。', ['画师']],
    ['画师站立拍球。', ['画师']],
    ['书童出镜两次。', ['书童']],
    ['画师走动两步。', ['画师']],
    ['画师站立鼓掌。', ['画师']],
    ['柜台上有一张《不了情》唱片。', ['《不了情》唱片']],
    ['书架上放着《了凡四训》。', ['了凡四训']],
  ];
  for (const [quote, terms] of cases) {
    const key = makeUniversalFixture();
    key.intent_scope.text.q = quote;
    for (const term of terms) {
      const value = { quote, moment: 'S02', ref: REF_FILE, absent: [term], shows: '雨中的石桥' };
      assert.equal(check(value, { key }).valid, true, `${quote} -> ${term}`);
      const absentOnly = { quote, moment: 'S02', ref: REF_FILE, absent: [term] };
      assert.equal(check(absentOnly, { key }).valid, true, `${quote} -> ${term} (absent only)`);
    }
  }
  const key = makeUniversalFixture();
  key.intent_scope.text.q = '展柜里陈列了发光部件和金属部件。';
  const missed = check(
    { quote: '展柜里陈列了发光部件和金属部件。', moment: 'S02', ref: REF_FILE, absent: ['发光部件'], shows: '雨中的石桥' },
    { key, catchCanary: false },
  );
  assert.equal(missed.valid, false);
  assert.deepEqual(missed.reasons, ['CANARY_MISSED']);
});

test('SC2 单独动作、动作收尾、谓语写法、句外对象与多句 quote 照旧拒收', () => {
  const badAbsentCases = [
    ['展柜里陈列了发光部件和金属部件。', ['发光', '陈列了发光部件', '展柜里陈列了发光部件', '铜壶']],
    ['发光部件与铜铃均装在木箱内。', ['发光', '装在木箱内', '发光部件与铜铃均装在木箱内', '铜壶']],
    ['吊灯亮着，金属部件发光，发光部件亮着，发光部件出镜，发光部件发光。', ['亮着', '金属部件发光', '发光部件亮着', '发光部件出镜', '发光部件发光']],
    ['展柜里出现发光部件，木箱开启，灯具亮起，点亮灯笼，照射桌面，墙角亮着灯。', ['出现', '开启', '亮起', '点亮', '照射', '出现发光部件', '木箱开启', '开启木箱', '灯具亮起', '点亮灯笼', '照射桌面', '亮着灯']],
    ['画室的墙上挂着油画，桌上放着花瓶。', ['挂着油画', '放着花瓶']],
    ['发光部件消失。', ['发光部件消失']],
    ['发光部件消失两秒。', ['发光部件消失两秒']],
    ['发光部件滑动一米。', ['发光部件滑动一米']],
    ['发光部件掉进木箱。', ['发光部件掉进木箱']],
    ['发光部件滚动。', ['发光部件滚动']],
    ['灯泡发光三秒。', ['发光三秒', '发光']],
    ['灯泡发光3s。', ['发光3s', '发光']],
    ['灯泡发光三秒钟。', ['发光三秒钟', '发光']],
    ['画师站立一分钟。', ['站立一分钟', '站立']],
    ['画师站立拍球。', ['站立拍球', '站立']],
    ['书童出镜两次。', ['出镜两次', '出镜']],
    ['画师走动两步。', ['走动两步', '走动']],
    ['画师站立鼓掌。', ['站立鼓掌', '站立']],
    ['画师拿起发光部件，发光部件在木箱内且发光部件有裂纹，发光部件被遮挡。', ['拿起发光部件', '画师拿起发光部件', '发光部件在木箱内', '发光部件有裂纹', '发光部件被遮挡']],
    ['发光时、发光中、发光后、发光状态、发光效果、发光闪烁、发光起来、发光和金属部件、发光与铜铃、出镜时、站立不动、发光部件时、围坐桌边均无异常。', [
      '发光时', '发光中', '发光后', '发光状态', '发光效果', '发光闪烁', '发光起来',
      '发光和金属部件', '发光与铜铃', '出镜时', '站立不动', '发光部件时', '围坐桌边',
    ]],
  ];
  for (const [quote, terms] of badAbsentCases) {
    const key = makeUniversalFixture();
    key.intent_scope.text.q = quote;
    for (const term of terms) {
      const value = { quote, moment: 'S02', ref: REF_FILE, absent: [term], shows: '雨中的石桥' };
      assert.ok(check(value, { key }).reasons.includes('BAD_SCHEMA'), `${quote} -> ${term}`);
    }
  }

  const key = makeUniversalFixture();
  const multi = '画室的墙上挂着油画，桌上放着花瓶。墙边是一把木椅。';
  key.intent_scope.text.q = multi;
  assert.equal(check({ quote: '画室的墙上挂着油画，桌上放着花瓶。', moment: 'S02', ref: REF_FILE, absent: ['花瓶'], shows: '雨中的石桥' }, { key }).valid, true);
  assert.equal(check({ quote: '墙边是一把木椅。', moment: 'S02', ref: REF_FILE, absent: ['木椅'], shows: '雨中的石桥' }, { key }).valid, true);
  for (const bad of [
    { quote: multi, moment: 'S02', ref: REF_FILE, absent: ['花瓶'], shows: '雨中的石桥' },
    { quote: multi, moment: 'S02', ref: REF_FILE, shows: '雨中的石桥' },
    { quote: '桌上放着花瓶。', moment: 'S02', ref: REF_FILE, absent: ['花瓶'], shows: '雨中的石桥' },
    { quote: '画室的墙上挂着油画，桌上放着花瓶。', moment: 'S02', ref: REF_FILE, absent: ['木椅'], shows: '雨中的石桥' },
  ]) {
    assert.ok(check(bad, { key }).reasons.includes('BAD_SCHEMA'), JSON.stringify(bad));
  }
});

test('SC4 两份题面相同，包含填法、多句选一句规则与中性正反例', () => {
  const build = () => buildQuestions({
    packId: 'P', kind: 'keyframe', endpoint: 'first',
    shot: { id: 'S06', source_nodes: ['S01', 'S02'] },
    contract: { items: [{ id: 'shot.S06.must.1', kind: 'must', detector: 'vision', text: ORIGINAL }] },
    items: [{ id: 'image', files: ['image-0.png'] }], momentReference: REF_FILE,
  }).rules;
  const rules = build();
  assert.deepEqual(build(), rules);
  const scopeRule = rules.find(line => line.includes('applicable: false'));
  assert.match(scopeRule, /全片角色设计题涉及本镜 target_characters 以外的人物时，不得把它强归到另一时刻/);
  const rule = rules.find(line => line.includes('basis 对象'));
  assert.match(rule, /quote.*只取.*完整句子/);
  assert.match(rule, /不能把多句一起填/);
  assert.match(rule, /absent.*只列这一句里的对象/);
  assert.match(rule, /quote.*moment.*ref.*absent.*shows.*至少填一项/);
  assert.match(rule, /只按字段/);
  assert.match(rule, /正例一.*正例二.*反例一.*反例二.*反例三/);
  assert.match(rule, /多句原文选一句/);
  assert.doesNotMatch(rule, /对照题|应判|通过|不通过|Ada Park|发光部件|展柜|木箱|画室|石桥/);
});
