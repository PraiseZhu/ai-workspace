import test from 'node:test';
import assert from 'node:assert/strict';
import { SHOT_INTENT_ITEM } from '../scripts/lib/contract.mjs';
import { buildQuestions, validateVisionReport } from '../scripts/lib/qc-vision.mjs';

const ORIGINAL = '仅在人物出镜时核对设定，书童穿蓝衣';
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

test('SC1 契约题不适用认「本刻分镜无书童出镜」等出镜表达', () => {
  const key = makeUniversalFixture();
  const validNotes = [
    `「${ORIGINAL}」属于 S02，本刻分镜（${REF_FILE}）无书童出镜`,
    `「${ORIGINAL}」属于 S02，对照 ${REF_FILE}，书童未出镜`,
    `「${ORIGINAL}」属于 S02，本刻分镜（${REF_FILE}）里书童没有出镜`,
    `「${ORIGINAL}」属于 S02，本刻分镜（${REF_FILE}）里人物未出镜`,
    `「${ORIGINAL}」属于 S02，本刻分镜（${REF_FILE}）无人物面部出镜`,
    `「${ORIGINAL}」属于 S02，本刻分镜（${REF_FILE}）只有空景出镜`,
  ];
  for (const note of validNotes) {
    const res = validateVisionReport(makeVision(key, note), key);
    assert.equal(res.valid, true, `应有效：${note} -> ${JSON.stringify(res)}`);
    assert.equal(res.canary, 'caught');
  }
});

test('SC1 契约题不适用认「书童未入镜」等入镜表达', () => {
  const key = makeUniversalFixture();
  const validNotes = [
    `「${ORIGINAL}」属于 S02，本刻分镜（${REF_FILE}）书童未入镜`,
    `「${ORIGINAL}」属于 S02，本刻 ${REF_FILE} 无书童入镜`,
    `「${ORIGINAL}」属于 S02，本刻分镜（${REF_FILE}）里书童尚未入镜`,
  ];
  for (const note of validNotes) {
    const res = validateVisionReport(makeVision(key, note), key);
    assert.equal(res.valid, true, `应有效：${note} -> ${JSON.stringify(res)}`);
    assert.equal(res.canary, 'caught');
  }
});

test('SC1 原有「入画」「出现」用例不受影响', () => {
  const key = makeUniversalFixture();
  const validNotes = [
    `「${ORIGINAL}」属于 S02，本刻分镜（${REF_FILE}）无书童入画`,
    `「${ORIGINAL}」属于 S02，本刻分镜（${REF_FILE}）无书童出现`,
    `「${ORIGINAL}」属于 S02，本刻分镜（${REF_FILE}）书童未入画`,
    `「${ORIGINAL}」属于 S02，本刻分镜（${REF_FILE}）书童未出现`,
  ];
  for (const note of validNotes) {
    const res = validateVisionReport(makeVision(key, note), key);
    assert.equal(res.valid, true, `应有效：${note} -> ${JSON.stringify(res)}`);
    assert.equal(res.canary, 'caught');
  }
});

test('SC2 出现类动词须说明谁或什么没有出现', () => {
  const key = makeUniversalFixture();
  const prefix = `「${ORIGINAL}」属于 S02，本刻分镜（${REF_FILE}）`;
  for (const verb of ['出现', '入画', '出镜', '入镜']) {
    for (const negation of ['没有', '未', '没', '不']) {
      const predicate = negation + verb;
      const missing = validateVisionReport(makeVision(key, prefix + predicate), key);
      assert.ok(missing.reasons.includes('BAD_SCHEMA'), predicate);
      const named = validateVisionReport(makeVision(key, prefix + '书童' + predicate), key);
      assert.equal(named.valid, true, '书童' + predicate);
    }
  }
});

test('SC2 拒收半句引用、缺编号、未列时刻、引文外对象、含糊依据、未扩动词与对照漏检', () => {
  const key = makeUniversalFixture();
  const badSchemaNotes = [
    // 只引半句（缺逗号前限定）
    `「书童穿蓝衣」属于 S02，本刻分镜（${REF_FILE}）无书童出镜`,
    `「书童穿蓝衣」属于 S02，本刻分镜（${REF_FILE}）书童未入镜`,
    // 缺时刻编号
    `「${ORIGINAL}」属于其他时刻，本刻分镜（${REF_FILE}）无书童出镜`,
    `「${ORIGINAL}」属于其他时刻，本刻分镜（${REF_FILE}）书童未入镜`,
    // 写了本镜没列的时刻编号（或当前时刻 / 前缀）
    `「${ORIGINAL}」属于 S03，本刻分镜（${REF_FILE}）无书童出镜`,
    `「${ORIGINAL}」属于 S020，本刻分镜（${REF_FILE}）书童未入镜`,
    `「${ORIGINAL}」属于 S01，本刻分镜（${REF_FILE}）无书童出镜`,
    // 说明对象不在引文里
    `「${ORIGINAL}」属于 S02，本刻分镜（${REF_FILE}）窗外雪山未出镜`,
    `「${ORIGINAL}」属于 S02，对照 ${REF_FILE}，窗外雪山未出镜`,
    `「${ORIGINAL}」属于 S02，本刻分镜（${REF_FILE}）无窗外雪山出镜`,
    `「${ORIGINAL}」属于 S02，本刻分镜（${REF_FILE}）里窗外雪山没有入镜`,
    `「${ORIGINAL}」属于 S02，本刻分镜（${REF_FILE}）里书童与窗外雪山均未出镜`,
    `「${ORIGINAL}」属于 S02，本刻分镜（${REF_FILE}）无出镜`,
    `「${ORIGINAL}」属于 S02，本刻分镜（${REF_FILE}）只有该画面出镜`,
    // 只写「不相关」
    `「${ORIGINAL}」属于 S02，不相关`,
    `「${ORIGINAL}」属于 S02，本刻分镜（${REF_FILE}）不相关`,
    // 未扩到语义更宽的「登场」
    `「${ORIGINAL}」属于 S02，本刻分镜（${REF_FILE}）无书童登场`,
    `「${ORIGINAL}」属于 S02，本刻分镜（${REF_FILE}）书童未登场`,
  ];
  for (const note of badSchemaNotes) {
    const res = validateVisionReport(makeVision(key, note), key);
    assert.equal(res.valid, false, `应拒收：${note}`);
    assert.ok(res.reasons.includes('BAD_SCHEMA'), `应报 BAD_SCHEMA：${note} -> ${JSON.stringify(res)}`);
  }

  // 对照漏检：即使不适用说明格式合法，漏检对照图仍判无效
  const validNote = `「${ORIGINAL}」属于 S02，本刻分镜（${REF_FILE}）无书童出镜`;
  const missedCanary = validateVisionReport(makeVision(key, validNote, { catchCanary: false }), key);
  assert.equal(missedCanary.valid, false);
  assert.equal(missedCanary.canary, 'missed');
  assert.ok(missedCanary.reasons.includes('CANARY_MISSED'));

  // 漏答整个对照条目时，答卷本身也不完整。
  const incomplete = makeVision(key, validNote);
  incomplete.items = incomplete.items.filter(item => item.id !== key.canary.item_id);
  const missing = validateVisionReport(incomplete, key);
  assert.equal(missing.valid, false);
  assert.ok(missing.reasons.includes('BAD_SCHEMA'));
  assert.ok(missing.reasons.includes('CANARY_MISSED'));

  // 同时存在格式错误与对照漏检时两项原因都保留
  const bothBad = validateVisionReport(
    makeVision(key, `「${ORIGINAL}」属于 S02，本刻分镜（${REF_FILE}）窗外雪山未出镜`, { catchCanary: false }),
    key,
  );
  assert.equal(bothBad.valid, false);
  assert.ok(bothBad.reasons.includes('BAD_SCHEMA'));
  assert.ok(bothBad.reasons.includes('CANARY_MISSED'));
});

test('SC3 契约题不适用固定题面写明整句引用、本镜时刻范围与不得虚构角色归属', () => {
  const shot = { id: 'S06', source_nodes: ['S01', 'S02'] };
  const contract = {
    items: [
      { id: 'shot.S06.must.1', kind: 'must', detector: 'vision', text: ORIGINAL },
    ],
  };

  // 带本刻已签分镜参考图（契约非意图题）
  const scoped = buildQuestions({
    packId: 'P-CONTRACT',
    kind: 'keyframe',
    endpoint: 'first',
    shot,
    contract,
    items: [{ id: 'image', files: ['image-0.png'] }],
    momentReference: REF_FILE,
  });
  const contractRules = scoped.rules.filter((r) => r.includes('applicable: false'));
  assert.equal(contractRules.length, 1);
  const rule = contractRules[0];
  assert.match(rule, /完整引用本题至少一句原文（含逗号前的限定）/);
  assert.match(rule, /其他时刻编号（仅限本镜所列的另一时刻/);
  assert.match(rule, /不得虚构全片角色归属/);
  assert.ok(rule.includes(REF_FILE));

  // 仅分镜意图题（无分镜参考图）同样写明三点
  const intentOnly = buildQuestions({
    packId: 'P-INTENT',
    kind: 'keyframe',
    endpoint: 'first',
    shot,
    contract: {
      items: [
        { id: 'shot.S06.intentional.1', kind: 'must', detector: 'vision', text: ORIGINAL, [SHOT_INTENT_ITEM]: true },
      ],
    },
    items: [{ id: 'image', files: ['image-0.png'] }],
  });
  const intentRules = intentOnly.rules.filter((r) => r.includes('applicable: false'));
  assert.equal(intentRules.length, 1);
  assert.match(intentRules[0], /完整引用本题至少一句原文（含逗号前的限定）/);
  assert.match(intentRules[0], /其他时刻编号（仅限本镜所列的另一时刻/);
  assert.match(intentRules[0], /不得虚构全片角色归属/);
});

function makeFixtureWithText(text) {
  const key = makeUniversalFixture();
  key.intent_scope.text.q = text;
  return key;
}

test('#1089 SC1 带空格人名按整词匹配有效，不同名字与前缀子串拒收', () => {
  const adaParkOriginal = 'Ada Park 出镜时穿蓝色外套，佩戴银色耳饰。';
  const adaParkKey = makeFixtureWithText(adaParkOriginal);
  const validSpaced = [
    `「${adaParkOriginal}」属于 S02，本刻分镜（${REF_FILE}）未出现 Ada Park`,
    `「${adaParkOriginal}」属于 S02，本刻分镜（${REF_FILE}）未出现  Ada   Park`,
    `「${adaParkOriginal}」属于 S02，本刻分镜（${REF_FILE}）无 Ada Park 出镜`,
    `「${adaParkOriginal}」属于 S02，本刻分镜（${REF_FILE}）Ada Park 未出镜`,
    `「${adaParkOriginal}」属于 S02，对照 ${REF_FILE}，Ada Park 未出现`,
  ];
  for (const note of validSpaced) {
    const res = validateVisionReport(makeVision(adaParkKey, note), adaParkKey);
    assert.equal(res.valid, true, `应有效：${note} -> ${JSON.stringify(res)}`);
    assert.equal(res.canary, 'caught');
  }

  // 两边都写 AdaPark 仍有效
  const compactOriginal = 'AdaPark 出镜时穿蓝色外套，佩戴银色耳饰。';
  const compactKey = makeFixtureWithText(compactOriginal);
  const compactRes = validateVisionReport(
    makeVision(compactKey, `「${compactOriginal}」属于 S02，本刻分镜（${REF_FILE}）未出现 AdaPark`),
    compactKey,
  );
  assert.equal(compactRes.valid, true, `两边无空格仍应有效：${JSON.stringify(compactRes)}`);
  assert.equal(compactRes.canary, 'caught');

  // 引文是 Ada Park，说明写不同名字、超长名字、前缀子串或去掉空格均报 BAD_SCHEMA
  const badForAdaPark = [
    `「${adaParkOriginal}」属于 S02，本刻分镜（${REF_FILE}）未出现 Ada Lee`,
    `「${adaParkOriginal}」属于 S02，本刻分镜（${REF_FILE}）Ada Lee 未出镜`,
    `「${adaParkOriginal}」属于 S02，本刻分镜（${REF_FILE}）未出现 Ada Parker`,
    `「${adaParkOriginal}」属于 S02，本刻分镜（${REF_FILE}）未出现 Ada Par`,
    `「${adaParkOriginal}」属于 S02，本刻分镜（${REF_FILE}）未出现 da Park`,
    `「${adaParkOriginal}」属于 S02，本刻分镜（${REF_FILE}）未出现 AdaPark`,
  ];
  for (const note of badForAdaPark) {
    const res = validateVisionReport(makeVision(adaParkKey, note), adaParkKey);
    assert.equal(res.valid, false, `应拒收：${note}`);
    assert.ok(res.reasons.includes('BAD_SCHEMA'), `应报 BAD_SCHEMA：${note} -> ${JSON.stringify(res)}`);
  }

  // 引文是 Ada Parker，说明写 Ada Park 必须按整词边界拒收，不得混同
  const adaParkerOriginal = 'Ada Parker 出镜时穿蓝色外套，佩戴银色耳饰。';
  const adaParkerKey = makeFixtureWithText(adaParkerOriginal);
  const badForAdaParker = [
    `「${adaParkerOriginal}」属于 S02，本刻分镜（${REF_FILE}）未出现 Ada Park`,
    `「${adaParkerOriginal}」属于 S02，本刻分镜（${REF_FILE}）Ada Park 未出镜`,
    `「${adaParkerOriginal}」属于 S02，本刻分镜（${REF_FILE}）无 Ada Park 出镜`,
  ];
  for (const note of badForAdaParker) {
    const res = validateVisionReport(makeVision(adaParkerKey, note), adaParkerKey);
    assert.equal(res.valid, false, `应拒收：${note}`);
    assert.ok(res.reasons.includes('BAD_SCHEMA'), `应报 BAD_SCHEMA：${note} -> ${JSON.stringify(res)}`);
  }

  // 多词姓名与连字符姓名（含 U+2010/U+2011）：前后缀片段不得代替完整姓名，完整姓名本身仍有效
  const multiWordCases = [
    ['Ada Park Lee 出镜时穿蓝色外套。', 'Ada Park Lee', 'Ada Park'],
    ['Ada Park-Lee 出镜时穿蓝色外套。', 'Ada Park-Lee', 'Ada Park'],
    ['Ada Park\u2010Lee 出镜时穿蓝色外套。', 'Ada Park\u2010Lee', 'Ada Park'],
    ['Ada Park\u2011Lee 出镜时穿蓝色外套。', 'Ada Park\u2011Lee', 'Ada Park'],
    ['Anna Ada Park 出镜时穿蓝色外套。', 'Anna Ada Park', 'Ada Park'],
    ['Anna\u2010Ada Park 出镜时穿蓝色外套。', 'Anna\u2010Ada Park', 'Ada Park'],
  ];
  for (const [text, fullName, partialName] of multiWordCases) {
    const multiKey = makeFixtureWithText(text);
    const fullRes = validateVisionReport(
      makeVision(multiKey, `「${text}」属于 S02，本刻分镜（${REF_FILE}）未出现 ${fullName}`),
      multiKey,
    );
    assert.equal(fullRes.valid, true, `完整姓名应有效：${fullName} -> ${JSON.stringify(fullRes)}`);
    const partialRes = validateVisionReport(
      makeVision(multiKey, `「${text}」属于 S02，本刻分镜（${REF_FILE}）未出现 ${partialName}`),
      multiKey,
    );
    assert.equal(partialRes.valid, false, `多词/连字符姓名片段应拒收：${text} vs ${partialName}`);
    assert.ok(partialRes.reasons.includes('BAD_SCHEMA'), `应报 BAD_SCHEMA：${JSON.stringify(partialRes)}`);
  }
});

test('#1089 SC2 「及」连接多个引文对象有效，引文外对象与含「及」固定词维持严格判法', () => {
  const propOriginal = '书童穿蓝衣，手持折扇。';
  const propKey = makeFixtureWithText(propOriginal);
  const validJi = [
    `「${propOriginal}」属于 S02，本刻分镜（${REF_FILE}）未出现书童及折扇`,
    `「${propOriginal}」属于 S02，本刻分镜（${REF_FILE}）书童及折扇未出镜`,
    `「${propOriginal}」属于 S02，本刻分镜（${REF_FILE}）未出现书童、蓝衣及折扇`,
  ];
  for (const note of validJi) {
    const res = validateVisionReport(makeVision(propKey, note), propKey);
    assert.equal(res.valid, true, `应有效：${note} -> ${JSON.stringify(res)}`);
    assert.equal(res.canary, 'caught');
  }

  // 带空格人名与「及」组合同样有效
  const mixedOriginal = 'Ada Park 穿蓝衣，手持折扇。';
  const mixedKey = makeFixtureWithText(mixedOriginal);
  const mixedRes = validateVisionReport(
    makeVision(mixedKey, `「${mixedOriginal}」属于 S02，本刻分镜（${REF_FILE}）未出现 Ada Park 及折扇`),
    mixedKey,
  );
  assert.equal(mixedRes.valid, true, `混合用例应有效：${JSON.stringify(mixedRes)}`);

  // 引文外对象（含单字对象及混合列举前后侧）与残缺「及」均报 BAD_SCHEMA
  const badJi = [
    `「${propOriginal}」属于 S02，本刻分镜（${REF_FILE}）未出现书童及铜壶`,
    `「${propOriginal}」属于 S02，本刻分镜（${REF_FILE}）书童及铜壶未出镜`,
    `「${propOriginal}」属于 S02，本刻分镜（${REF_FILE}）未出现书童及猫`,
    `「${propOriginal}」属于 S02，本刻分镜（${REF_FILE}）未出现猫及狗`,
    `「${propOriginal}」属于 S02，本刻分镜（${REF_FILE}）未出现书童、蓝衣及猫`,
    `「${propOriginal}」属于 S02，本刻分镜（${REF_FILE}）未出现猫、书童及折扇`,
    `「${propOriginal}」属于 S02，本刻分镜（${REF_FILE}）未出现书童及折扇、猫`,
    `「${propOriginal}」属于 S02，本刻分镜（${REF_FILE}）未出现猫和书童及折扇`,
    `「${propOriginal}」属于 S02，本刻分镜（${REF_FILE}）未出现书童及折扇与狗`,
    `「${propOriginal}」属于 S02，本刻分镜（${REF_FILE}）未出现书童及`,
    `「${propOriginal}」属于 S02，本刻分镜（${REF_FILE}）未出现及折扇`,
    `「${propOriginal}」属于 S02，本刻分镜（${REF_FILE}）未出现及`,
  ];
  for (const note of badJi) {
    const res = validateVisionReport(makeVision(propKey, note), propKey);
    assert.equal(res.valid, false, `应拒收：${note}`);
    assert.ok(res.reasons.includes('BAD_SCHEMA'), `应报 BAD_SCHEMA：${note} -> ${JSON.stringify(res)}`);
  }

  // 含「及」的固定词（以及、涉及、提及、波及、及时、及格、埃及）照改动前判法不变
  const validFixed = [
    `「${propOriginal}」属于 S02，本刻分镜（${REF_FILE}）未出现书童以及折扇`,
    `「${propOriginal}」属于 S02，本刻分镜（${REF_FILE}）未涉及书童`,
  ];
  for (const note of validFixed) {
    const res = validateVisionReport(makeVision(propKey, note), propKey);
    assert.equal(res.valid, true, `固定词原有有效写法不变：${note} -> ${JSON.stringify(res)}`);
  }

  const badFixed = [
    `「${propOriginal}」属于 S02，本刻分镜（${REF_FILE}）未出现书童以及铜壶`,
    `「${propOriginal}」属于 S02，本刻分镜（${REF_FILE}）未出现以及书童`,
    `「${propOriginal}」属于 S02，本刻分镜（${REF_FILE}）未出现书童以及`,
    `「${propOriginal}」属于 S02，本刻分镜（${REF_FILE}）未出现涉及书童`,
    `「${propOriginal}」属于 S02，本刻分镜（${REF_FILE}）未出现涉及折扇`,
    `「${propOriginal}」属于 S02，本刻分镜（${REF_FILE}）未出现书童涉及折扇`,
    `「${propOriginal}」属于 S02，本刻分镜（${REF_FILE}）未出现提及折扇`,
    `「${propOriginal}」属于 S02，本刻分镜（${REF_FILE}）未出现波及书童`,
    `「${propOriginal}」属于 S02，本刻分镜（${REF_FILE}）未出现殃及折扇`,
    `「${propOriginal}」属于 S02，本刻分镜（${REF_FILE}）未出现祸及折扇`,
    `「${propOriginal}」属于 S02，本刻分镜（${REF_FILE}）未出现企及折扇`,
    `「${propOriginal}」属于 S02，本刻分镜（${REF_FILE}）未出现延及折扇`,
    `「${propOriginal}」属于 S02，本刻分镜（${REF_FILE}）未出现遍及折扇`,
    `「${propOriginal}」属于 S02，本刻分镜（${REF_FILE}）未出现兼及折扇`,
    `「${propOriginal}」属于 S02，本刻分镜（${REF_FILE}）未出现侵及折扇`,
    `「${propOriginal}」属于 S02，本刻分镜（${REF_FILE}）未出现染及折扇`,
    `「${propOriginal}」属于 S02，本刻分镜（${REF_FILE}）未出现咎及折扇`,
    `「${propOriginal}」属于 S02，本刻分镜（${REF_FILE}）未出现抢及折扇`,
    `「${propOriginal}」属于 S02，本刻分镜（${REF_FILE}）未出现罪及折扇`,
    `「${propOriginal}」属于 S02，本刻分镜（${REF_FILE}）未出现书童及时`,
    `「${propOriginal}」属于 S02，本刻分镜（${REF_FILE}）未出现书童及格`,
    `「${propOriginal}」属于 S02，本刻分镜（${REF_FILE}）未出现埃及折扇`,
  ];
  for (const note of badFixed) {
    const res = validateVisionReport(makeVision(propKey, note), propKey);
    assert.equal(res.valid, false, `固定词不得拆成两个对象放行：${note}`);
    assert.ok(res.reasons.includes('BAD_SCHEMA'), `应报 BAD_SCHEMA：${note} -> ${JSON.stringify(res)}`);
  }
});

test('#1089 SC3 契约题不适用固定题面写明全片角色题不强归另一时刻并保留原有三点', () => {
  const shot = { id: 'S06', source_nodes: ['S01', 'S02'] };
  const scoped = buildQuestions({
    packId: 'P-CONTRACT-1089',
    kind: 'keyframe',
    endpoint: 'first',
    shot,
    contract: {
      items: [{ id: 'shot.S06.must.1', kind: 'must', detector: 'vision', text: ORIGINAL }],
    },
    items: [{ id: 'image', files: ['image-0.png'] }],
    momentReference: REF_FILE,
  });
  const intentOnly = buildQuestions({
    packId: 'P-INTENT-1089',
    kind: 'keyframe',
    endpoint: 'first',
    shot,
    contract: {
      items: [{ id: 'shot.S06.intentional.1', kind: 'must', detector: 'vision', text: ORIGINAL, [SHOT_INTENT_ITEM]: true }],
    },
    items: [{ id: 'image', files: ['image-0.png'] }],
  });

  for (const doc of [scoped, intentOnly]) {
    const rules = doc.rules.filter((r) => r.includes('applicable: false'));
    assert.equal(rules.length, 1);
    const rule = rules[0];
    assert.match(rule, /全片角色设计题涉及本镜 target_characters 以外的人物时，不得把它强归到另一时刻，按题里的在场条件正常判断/);
    assert.match(rule, /完整引用本题至少一句原文（含逗号前的限定）/);
    assert.match(rule, /其他时刻编号（仅限本镜所列的另一时刻/);
    assert.match(rule, /不得虚构全片角色归属/);
  }
});

test('#1089 SC4 新正例漏检对照只报 CANARY_MISSED，格式同时错时两项都报', () => {
  const adaParkOriginal = 'Ada Park 出镜时穿蓝色外套，佩戴银色耳饰。';
  const adaParkKey = makeFixtureWithText(adaParkOriginal);

  const missedOnly = validateVisionReport(
    makeVision(
      adaParkKey,
      `「${adaParkOriginal}」属于 S02，本刻分镜（${REF_FILE}）未出现 Ada Park`,
      { catchCanary: false },
    ),
    adaParkKey,
  );
  assert.equal(missedOnly.valid, false);
  assert.deepEqual(missedOnly.reasons, ['CANARY_MISSED']);

  const bothBad = validateVisionReport(
    makeVision(
      adaParkKey,
      `「${adaParkOriginal}」属于 S02，本刻分镜（${REF_FILE}）未出现 Ada Lee`,
      { catchCanary: false },
    ),
    adaParkKey,
  );
  assert.equal(bothBad.valid, false);
  assert.ok(bothBad.reasons.includes('BAD_SCHEMA'));
  assert.ok(bothBad.reasons.includes('CANARY_MISSED'));
});
