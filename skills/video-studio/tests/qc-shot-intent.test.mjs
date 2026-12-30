import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildCharacterSettingItems, buildShotContract } from '../scripts/lib/contract.mjs';
import { createImage, writePng } from '../scripts/lib/qc-vision.mjs';
import { sha256File } from '../scripts/lib/film.mjs';
import { FIXTURES_DIR, createTempEnv, runVs, writeSyntheticPng } from './fixtures/helpers.mjs';
import { createTestSigningEnv, grantSignedBudget } from './fixtures/approvals/signing-helpers.mjs';
import {
  MAKER_MODEL,
  keyPath,
  perfectVision,
  readJson,
  setupVisionEnv,
  syntheticScene,
} from './fixtures/vision/make-vision.mjs';

function updateShots(filmDir, updater) {
  const shotsPath = join(filmDir, 'shots.json');
  const doc = readJson(shotsPath);
  updater(doc.shots);
  writeFileSync(shotsPath, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
}

function writeProgram(filmDir, shotId, attempt, kind = 'keyframe') {
  const dir = join(filmDir, 'qc', shotId, `v${attempt}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'program.json'),
    JSON.stringify({
      schema: 1,
      shot: shotId,
      attempt,
      kind,
      pass: true,
      auto_pass: true,
      defects: [],
      suspicious_frames: [],
    }),
    'utf8',
  );
}

function writeTrustedAll(libDir, model = 'meta/muse-ember-1.1') {
  const trust = {
    schema: 1,
    suites: {
      grain: { routes: { 'video-qc': { status: 'trusted', model }, 'video-qc-b': { status: 'trusted', model } } },
      hands: { routes: { 'video-qc': { status: 'trusted', model }, 'video-qc-b': { status: 'trusted', model } } },
      motion: { routes: { 'video-qc': { status: 'trusted', model }, 'video-qc-b': { status: 'trusted', model } } },
      'likeness-synth-series': {
        routes: { 'video-qc': { status: 'trusted', model }, 'video-qc-b': { status: 'trusted', model } },
      },
    },
  };
  writeFileSync(join(libDir, 'data', 'trust.json'), `${JSON.stringify(trust, null, 2)}\n`, 'utf8');
}

test('SC1 intentional 字符串与对象（text/reason）进正式验片题，做法 A/B camera 不进题，规则写明有意效果边界且不泄露提示词或结论', (t) => {
  const e = setupVisionEnv('vs-intent-sc1-');
  t.after(e.cleanup);

  // 先取无 intentional 时的做法 A 镜头 S06 题目作为基线
  const basePackRes = runVs(
    ['qc', 'pack', '--film', e.filmDir, '--shot', 'S06', '--attempt', '1', '--kind', 'keyframe', '--json'],
    e.env,
  );
  assert.equal(basePackRes.status, 0, basePackRes.stderr || basePackRes.stdout);
  const baseQuestions = readJson(join(JSON.parse(basePackRes.stdout).pack_dir, 'questions.json'));
  assert.equal(baseQuestions.questions.some((q) => q.source.includes('.intentional.')), false);
  assert.equal(baseQuestions.questions.some((q) => q.source === 'shot.S06.camera'), false);

  // 给 S06（做法 A）加上 2 条字符串 intentional、非空 camera 以及绝不能进包的提示词/结论字段
  const intent1 = '耳后安装细节保留金属接缝';
  const intent2 = '猫纹朝向画面右侧';
  const leakedPrompt = 'SECRET_MAKE_PROMPT_DO_NOT_LEAK';
  const leakedConclusion = 'SECRET_LEAD_CONCLUSION_PASS';
  updateShots(e.filmDir, (shots) => {
    const s06 = shots.find((s) => s.id === 'S06');
    s06.mode = 'A';
    s06.camera = '缓慢推镜切近景';
    s06.intentional = [intent1, intent2];
    s06.prompt = leakedPrompt;
    s06.image_prompt = leakedPrompt;
    s06.lead_conclusion = leakedConclusion;
  });

  const intentPackRes = runVs(
    ['qc', 'pack', '--film', e.filmDir, '--shot', 'S06', '--attempt', '2', '--kind', 'keyframe', '--json'],
    e.env,
  );
  assert.equal(intentPackRes.status, 0, intentPackRes.stderr || intentPackRes.stdout);
  const intentPack = JSON.parse(intentPackRes.stdout);
  const qDoc = readJson(join(intentPack.pack_dir, 'questions.json'));
  const qs = qDoc.questions;

  // 正好多出 2 道 intentional 题，且做法 A 的 camera 不进题
  assert.equal(qs.length, baseQuestions.questions.length + 2, 'SC1.intentional.count');
  t.diagnostic('SC1.intentional.count');
  const q1 = qs.find((q) => q.source === 'shot.S06.intentional.1');
  const q2 = qs.find((q) => q.source === 'shot.S06.intentional.2');
  assert.ok(q1, 'SC1.intentional.1');
  assert.ok(q2, 'SC1.intentional.2');
  assert.equal(q1.kind, 'must');
  assert.equal(q2.kind, 'must');
  assert.equal(q1.question, `画面是否满足以下要求：${intent1}？`, 'SC1.intentional.1.text');
  assert.equal(q2.question, `画面是否满足以下要求：${intent2}？`, 'SC1.intentional.2.text');
  assert.equal(qs.some((q) => q.source === 'shot.S06.camera'), false, '做法 A camera 不得进题');
  assert.equal(JSON.stringify(qDoc).includes('缓慢推镜切近景'), false, '做法 A camera 文案不得进包');

  // 规则包含有意效果豁免与真实缺陷照常判定的边界，精准限定本包生成的意图题号，不含「分镜写到的都算有意」
  const intentRule = qDoc.rules.find((r) => r.includes('分镜意图条目'));
  assert.ok(intentRule, 'SC1.rules.shot_intent');
  t.diagnostic('SC1.rules.shot_intent');
  assert.ok(intentRule.includes(`仅限本包 ${q1.id}、${q2.id}`), `规则应限定本包生成的意图题号：${intentRule}`);
  assert.match(intentRule, /明确要求的效果.*不算其他题的缺陷/);
  assert.match(intentRule, /条目没写到的变化、错字、过早缺字、多出或缺少的字照常判缺陷/);
  assert.doesNotMatch(qDoc.rules.join('\n'), /分镜写到的都算有意/);

  // 包内逐个文件不含制作提示词、主控结论、答案
  for (const name of readdirSync(intentPack.pack_dir)) {
    if (!name.endsWith('.json')) continue;
    const raw = readFileSync(join(intentPack.pack_dir, name), 'utf8');
    assert.equal(raw.includes(leakedPrompt), false, `${name} 不得含制作提示词`);
    assert.equal(raw.includes(leakedConclusion), false, `${name} 不得含主控结论`);
    assert.equal(/canary|对照图/i.test(raw), false, `${name} 不得泄露对照图`);
  }

  // 对象形式 intentional（text / reason）以及空白/无效项跳过；做法 B 的 camera 也不进题
  updateShots(e.filmDir, (shots) => {
    const s06 = shots.find((s) => s.id === 'S06');
    s06.mode = 'B';
    s06.camera = '做法B横移机位';
    s06.intentional = [
      '   ',
      { text: '左下角边缘刻意截断' },
      { frame: 42, subject: '主角', reason: '批准换装为黑外套', state: { 衣: '黑' } },
      { note: '无text也无reason应跳过' },
    ];
  });
  const objContract = buildShotContract(e.filmDir, 'S06');
  const objIntentItems = objContract.items.filter((i) => i.id.startsWith('shot.S06.intentional.'));
  assert.deepEqual(
    objIntentItems.map(({ id, kind, detector, text }) => ({ id, kind, detector, text })),
    [
      { id: 'shot.S06.intentional.1', kind: 'must', detector: 'vision', text: '左下角边缘刻意截断' },
      { id: 'shot.S06.intentional.2', kind: 'must', detector: 'vision', text: '批准换装为黑外套' },
    ],
  );
  assert.equal(objContract.items.some((i) => i.id === 'shot.S06.camera'), false, '做法 B camera 不得进题');

  // 考卷与正式验片的角色设定条目保持完全相同
  const charSettings = buildCharacterSettingItems(e.filmDir).items;
  assert.equal(charSettings.some((i) => i.id.includes('.intentional.') || i.id.endsWith('.camera')), false);
  const formalBySource = new Map(objContract.items.filter((i) => i.detector === 'vision').map((i) => [i.id, i]));
  for (const setting of charSettings) {
    const formal = formalBySource.get(setting.id);
    assert.ok(formal, `正式验片应保留角色设定条目 ${setting.id}`);
    assert.equal(formal.kind, setting.kind);
    assert.equal(formal.question, setting.question);
  }
});

test('SC1 做法 C 镜头 camera 非空时进题（source 为 shot.<镜>.camera），camera 为空时不进题，无意图做法 A 镜头题目与改动前一致', (t) => {
  const e = setupVisionEnv('vs-intent-modec-');
  t.after(e.cleanup);

  const imgS07 = join(e.filmDir, 'shots', 'S07', 'keyframes', 'S07_card.png');
  writePng(imgS07, syntheticScene(17));
  writeProgram(e.filmDir, 'S07', 1, 'keyframe');
  writeProgram(e.filmDir, 'S07', 2, 'keyframe');

  const cameraDesc = '静态字卡，含署名、时间提示、字形干扰和收黑';
  updateShots(e.filmDir, (shots) => {
    const s07 = shots.find((s) => s.id === 'S07');
    s07.mode = 'C';
    s07.camera = cameraDesc;
    s07.intentional = [];
  });

  const resWithCam = runVs(
    ['qc', 'pack', '--film', e.filmDir, '--shot', 'S07', '--attempt', '1', '--kind', 'keyframe', '--image', imgS07, '--json'],
    e.env,
  );
  assert.equal(resWithCam.status, 0, resWithCam.stderr || resWithCam.stdout);
  const qsWithCam = readJson(join(JSON.parse(resWithCam.stdout).pack_dir, 'questions.json')).questions;
  const camQ = qsWithCam.find((q) => q.source === 'shot.S07.camera');
  assert.ok(camQ, 'SC1.modeC.camera');
  t.diagnostic('SC1.modeC.camera');
  assert.equal(camQ.kind, 'must');
  assert.equal(camQ.question, `画面是否满足以下要求：${cameraDesc}？`);

  // 做法 C 镜头 camera 为空或仅空格时不出 camera 题
  updateShots(e.filmDir, (shots) => {
    const s07 = shots.find((s) => s.id === 'S07');
    s07.camera = '   ';
  });
  const resNoCam = runVs(
    ['qc', 'pack', '--film', e.filmDir, '--shot', 'S07', '--attempt', '2', '--kind', 'keyframe', '--image', imgS07, '--json'],
    e.env,
  );
  assert.equal(resNoCam.status, 0, resNoCam.stderr || resNoCam.stdout);
  const qsNoCam = readJson(join(JSON.parse(resNoCam.stdout).pack_dir, 'questions.json')).questions;
  assert.equal(qsNoCam.some((q) => q.source === 'shot.S07.camera'), false);
  assert.equal(qsWithCam.length, qsNoCam.length + 1);

  // 无 intentional 的做法 A 镜头 S06 题目来源清单与改动前一致
  const resS06 = runVs(
    ['qc', 'pack', '--film', e.filmDir, '--shot', 'S06', '--attempt', '1', '--kind', 'keyframe', '--json'],
    e.env,
  );
  assert.equal(resS06.status, 0, resS06.stderr || resS06.stdout);
  const qsS06 = readJson(join(JSON.parse(resS06.stdout).pack_dir, 'questions.json')).questions;
  assert.deepEqual(
    qsS06.map((q) => q.source),
    [
      'hero.silhouette',
      'style.flat_cel',
      'film.iron_rule.1',
      'film.iron_rule.2',
      'film.char.hero.1',
      'shot.S06.must.1',
      'hands.count',
      'face.closeup',
      'props.continuity',
      'hands.count',
    ],
  );
});

test('SC2 旧记录兼容：本单上线前按旧契约写入的验片记录、报告、下单门禁与返修计次不因新增分镜意图失效或被重置', (t) => {
  const e = setupVisionEnv('vs-intent-sc2-');
  t.after(e.cleanup);
  writeTrustedAll(e.libDir);

  // 1. 记录改动前口径的 contract_sha256（无 intentional、mode C 空 camera）
  const oldS06Sha = buildShotContract(e.filmDir, 'S06').contract_sha256;
  assert.equal(oldS06Sha, 'bf178b559438a186a808c4a1532b8b19dff01f7f48ea64dfd136f9c49c1fed71');

  updateShots(e.filmDir, (shots) => {
    const s07 = shots.find((s) => s.id === 'S07');
    s07.camera = '';
    s07.intentional = [];
  });
  const oldS07Sha = buildShotContract(e.filmDir, 'S07').contract_sha256;

  // 给 S06 加 2 条 intentional、给 S07（做法 C）加 camera 和 intentional 后，contract_sha256 保持不变
  updateShots(e.filmDir, (shots) => {
    const s06 = shots.find((s) => s.id === 'S06');
    s06.intentional = ['耳后安装细节', '反光保留'];
    const s07 = shots.find((s) => s.id === 'S07');
    s07.camera = '静态字卡，含署名、时间提示、字形干扰和收黑';
    s07.intentional = ['末尾收黑 12 帧'];
  });
  assert.equal(buildShotContract(e.filmDir, 'S06').contract_sha256, oldS06Sha, 'SC2.s06.contract_sha256');
  assert.equal(buildShotContract(e.filmDir, 'S07').contract_sha256, oldS07Sha, 'SC2.s07.contract_sha256');
  t.diagnostic('SC2.contract_sha256');

  // 2. 构造 S07 在上线前已写入的 v4（旧契约 fail）与 v5（旧契约包不含 shot.S07.camera / intentional，含 typography 缺陷）
  const imgS07 = join(e.filmDir, 'shots', 'S07', 'keyframes', 'S07_v5.png');
  writePng(imgS07, createImage(320, 180, 90));
  const imgSha = sha256File(imgS07);

  writeProgram(e.filmDir, 'S07', 4, 'keyframe');
  writeFileSync(
    join(e.filmDir, 'qc', 'S07', 'v4', 'report.json'),
    JSON.stringify({
      schema: 1,
      shot: 'S07',
      attempt: 4,
      kind: 'keyframe',
      stage: 'final',
      contract_sha256: oldS07Sha,
      result: 'fail',
      valid: true,
      defects: [{ type: 'typography', source: 'video-qc', item: 'P01', where: '中间', note: '旧记录字体缺陷' }],
    }),
    'utf8',
  );

  writeProgram(e.filmDir, 'S07', 5, 'keyframe');
  const legacyPackId = 'legacy-s07-v5-pack';
  const legacyKey = {
    schema: 1,
    type: 'qc',
    pack_id: legacyPackId,
    film: 'synth-film',
    shot: 'S07',
    attempt: 5,
    kind: 'keyframe',
    stage: 'final',
    required_routes: ['video-qc'],
    pack_dir: 'qc/S07/v5/pack',
    contract_sha256: oldS07Sha,
    inputs: [{ file: 'shots/S07/keyframes/S07_v5.png', sha256: imgSha }],
    canary: { item_id: 'P02', defect: 'hands_count', suite: 'hands' },
    items: [
      { id: 'P01', code: '1234', source: 'input', files: ['P01-0.png'] },
      { id: 'P02', code: '5678', source: 'canary', canary: { defect: 'hands_count', suite: 'hands' }, files: ['P02-0.png'] },
    ],
    // 旧包只有旧题目，不含 shot.S07.camera 与 shot.S07.intentional.1
    question_ids: ['Q01'],
    question_sources: { Q01: 'shot.S07.must.1' },
    answer_items: true,
  };
  const v5KeyDir = join(e.libDir, 'data', 'qc-keys', 'synth-film', 'S07', 'v5');
  mkdirSync(v5KeyDir, { recursive: true });
  writeFileSync(join(v5KeyDir, 'key.json'), `${JSON.stringify(legacyKey, null, 2)}\n`, 'utf8');

  const v5Vision = perfectVision(legacyKey, {
    defectFor: () => [{ type: 'typography', where: '中央字卡', note: '字形变化' }],
  });
  const v5VisionPath = join(e.filmDir, 'qc', 'S07', 'v5', 'legacy-in.json');
  writeFileSync(v5VisionPath, `${JSON.stringify(v5Vision, null, 2)}\n`, 'utf8');

  const recV5 = runVs(
    [
      'qc', 'record', '--film', e.filmDir, '--shot', 'S07', '--attempt', '5',
      '--vision', v5VisionPath, '--verifier-model', 'meta/muse-ember-1.1', '--route', 'video-qc', '--json',
    ],
    e.env,
  );
  assert.equal(recV5.status, 0, recV5.stderr || recV5.stdout);
  const v5Report = JSON.parse(recV5.stdout).report;
  assert.equal(v5Report.result, 'fail');
  assert.equal(v5Report.contract_sha256, oldS07Sha);
  assert.equal(v5Report.defects.length, 1);
  assert.equal(v5Report.defects[0].type, 'typography');

  // 重新核验旧 v5 报告，结果不变
  const repV5 = runVs(['qc', 'report', '--film', e.filmDir, '--shot', 'S07', '--attempt', '5', '--json'], e.env);
  assert.equal(repV5.status, 0, repV5.stderr || repV5.stdout);
  const repV5Json = JSON.parse(repV5.stdout);
  assert.equal(repV5Json.result, 'fail');
  assert.equal(repV5Json.contract_sha256, oldS07Sha);
  assert.deepEqual(repV5Json.defects, v5Report.defects);

  // 返修计次在旧 v5 上仍统计 v4（typography max_attempts=1 → occurrence=2 触发 REPAIR_EXHAUSTED），未被当成 different_contract 排除
  const repairV5 = runVs(['repair', 'plan', '--film', e.filmDir, '--shot', 'S07', '--json'], e.env);
  assert.equal(repairV5.status, 3, `应按旧契约指纹累计 v4 并触达返修上限：${repairV5.stdout} ${repairV5.stderr}`);
  const repairV5Err = JSON.parse(repairV5.stdout || repairV5.stderr);
  assert.equal(repairV5Err.code, 'REPAIR_EXHAUSTED');
  assert.equal(repairV5Err.contract_sha256, oldS07Sha);
  assert.deepEqual(repairV5Err.counted_attempts, [4]);
  assert.deepEqual([repairV5Err.defect_id, repairV5Err.occurrence, repairV5Err.max_attempts], ['typography', 2, 1]);

  // 3. 用新代码为 S07 打包 v6（含 shot.S07.camera 与 shot.S07.intentional.1），记录一次 fail，返修计次照旧延续 v4、v5 而不被重置
  writeProgram(e.filmDir, 'S07', 6, 'keyframe');
  const packV6 = runVs(
    ['qc', 'pack', '--film', e.filmDir, '--shot', 'S07', '--attempt', '6', '--kind', 'keyframe', '--image', imgS07, '--json'],
    e.env,
  );
  assert.equal(packV6.status, 0, packV6.stderr || packV6.stdout);
  const v6Key = readJson(keyPath(e.libDir, 'synth-film', 'S07', 6));
  assert.equal(v6Key.contract_sha256, oldS07Sha);
  const v6Qs = readJson(join(JSON.parse(packV6.stdout).pack_dir, 'questions.json')).questions;
  assert.ok(v6Qs.some((q) => q.source === 'shot.S07.camera'));
  assert.ok(v6Qs.some((q) => q.source === 'shot.S07.intentional.1'));

  const v6VisionPath = join(e.filmDir, 'qc', 'S07', 'v6', 'v6-in.json');
  writeFileSync(
    v6VisionPath,
    `${JSON.stringify(perfectVision(v6Key, { defectFor: () => [{ type: 'typography', where: '中央字卡', note: '错字' }] }), null, 2)}\n`,
    'utf8',
  );
  const recV6 = runVs(
    [
      'qc', 'record', '--film', e.filmDir, '--shot', 'S07', '--attempt', '6',
      '--vision', v6VisionPath, '--verifier-model', 'meta/muse-ember-1.1', '--route', 'video-qc', '--json',
    ],
    e.env,
  );
  assert.equal(recV6.status, 0, recV6.stderr || recV6.stdout);
  const repairV6 = runVs(['repair', 'plan', '--film', e.filmDir, '--shot', 'S07', '--json'], e.env);
  assert.equal(repairV6.status, 3, `新包 v6 必须延续旧契约返修计次而不清零：${repairV6.stdout} ${repairV6.stderr}`);
  const repairV6Err = JSON.parse(repairV6.stdout || repairV6.stderr);
  assert.equal(repairV6Err.code, 'REPAIR_EXHAUSTED');
  assert.equal(repairV6Err.contract_sha256, oldS07Sha);
  assert.deepEqual(repairV6Err.counted_attempts, [4, 5]);
  assert.deepEqual([repairV6Err.defect_id, repairV6Err.occurrence, repairV6Err.max_attempts], ['typography', 3, 1]);

  // 4. 上线前已通过关键帧验片的带 intentional 镜头（S06），在合规视频下单门禁中真实通过（exit 0 并落账），篡改指纹才报 CONTRACT_CHANGED（exit 3）
  const orderTmp = createTempEnv('vs-intent-order-');
  t.after(orderTmp.cleanup);
  const signing = createTestSigningEnv(orderTmp.root, orderTmp.env);
  const orderEnv = { ...orderTmp.env, ...signing.envVerify };
  const orderFilmDir = join(orderTmp.root, 'film');
  cpSync(join(FIXTURES_DIR, 'film-sample'), orderFilmDir, { recursive: true });
  writeFileSync(join(orderFilmDir, 'orders.jsonl'), '', 'utf8');

  const approvedRefs = [];
  for (let i = 1; i <= 4; i += 1) {
    const p = writeSyntheticPng(join(orderFilmDir, 'characters', `ref-${i}.png`), 1024, 1024, `intent-ref-${i}`);
    approvedRefs.push({ path: p, sha256: sha256File(p) });
  }
  const orderBiblePath = join(orderFilmDir, 'bible.json');
  const orderBible = readJson(orderBiblePath);
  orderBible.approved_refs = approvedRefs.map((r) => ({ sha256: r.sha256 }));
  writeFileSync(orderBiblePath, `${JSON.stringify(orderBible, null, 2)}\n`, 'utf8');

  const preIntentSha = buildShotContract(orderFilmDir, 'S06').contract_sha256;
  updateShots(orderFilmDir, (shots) => {
    const s06 = shots.find((s) => s.id === 'S06');
    s06.intentional = ['耳后安装细节', '反光保留'];
  });
  assert.equal(buildShotContract(orderFilmDir, 'S06').contract_sha256, preIntentSha);

  grantSignedBudget(orderFilmDir, signing, {
    gate: 'g1',
    images: 40,
    videos: 10,
    videoSec: 50,
    videoModel: 'minimax-h3',
  });

  const kfGen = writeSyntheticPng(join(orderFilmDir, 'shots', 'S06', 'v1', 'kf_gen.png'), 1920, 1080, 'intent-gen');
  const kfPolish = writeSyntheticPng(join(orderFilmDir, 'shots', 'S06', 'v1', 'kf_polish.png'), 1920, 1080, 'intent-polish');
  const kf4k = writeSyntheticPng(join(orderFilmDir, 'shots', 'S06', 'v1', 'kf_4k.png'), 3840, 2160, 'intent-4k');
  assert.equal(
    signing.runVs(['order', 'add', '--film', orderFilmDir, '--order', 'ord-gen', '--shot', 'S06', '--step', 'gen', '--maker-model', 'gpt-test', '--capability', 'mivo.image.gen'], orderEnv).status,
    0,
  );
  assert.equal(
    signing.runVs(['order', 'collect', '--film', orderFilmDir, '--order', 'ord-gen', '--files', kfGen, '--route', 'mivo.image.gen'], orderEnv).status,
    0,
  );
  assert.equal(
    signing.runVs(['order', 'add', '--film', orderFilmDir, '--order', 'ord-polish', '--shot', 'S06', '--step', 'polish_sunburst', '--maker-model', 'gpt-test', '--input', kfGen], orderEnv).status,
    0,
  );
  assert.equal(
    signing.runVs(['order', 'collect', '--film', orderFilmDir, '--order', 'ord-polish', '--files', kfPolish], orderEnv).status,
    0,
  );
  assert.equal(
    signing.runVs(['order', 'add', '--film', orderFilmDir, '--order', 'ord-4k', '--shot', 'S06', '--step', 'upscale_4k', '--maker-model', 'gpt-test', '--input', kfPolish], orderEnv).status,
    0,
  );
  assert.equal(
    signing.runVs(['order', 'collect', '--film', orderFilmDir, '--order', 'ord-4k', '--files', kf4k], orderEnv).status,
    0,
  );

  const orderQcPath = join(orderFilmDir, 'qc', 'S06', 'v1', 'report.json');
  mkdirSync(join(orderFilmDir, 'qc', 'S06', 'v1'), { recursive: true });
  const passReport = {
    schema: 1,
    shot: 'S06',
    attempt: 1,
    kind: 'keyframe',
    stage: 'final',
    contract_sha256: preIntentSha,
    inputs: [{ sha256: sha256File(kf4k), lineage: ['gen', 'polish_sunburst', 'upscale_4k'] }],
    result: 'pass',
    defects: [],
    needs_human: [],
  };
  writeFileSync(orderQcPath, `${JSON.stringify(passReport, null, 2)}\n`, 'utf8');

  const refsArg = approvedRefs.map((r) => r.path).join(',');
  const orderOk = signing.runVs(
    [
      'order', 'add', '--film', orderFilmDir, '--order', 'ord-video-ok', '--shot', 'S06', '--step', 'video',
      '--maker-model', 'gpt-test', '--video-model', 'minimax-h3', '--capability', 'mivo.video.gen', '--input', kf4k, '--refs', refsArg, '--json',
    ],
    orderEnv,
  );
  assert.equal(orderOk.status, 0, `旧指纹带 intentional 镜头视频下单应通过：${orderOk.stdout} ${orderOk.stderr}`);
  assert.match(readFileSync(join(orderFilmDir, 'orders.jsonl'), 'utf8'), /"order_id":"ord-video-ok"/);

  // 反例：篡改报告里的 contract_sha256，同一命令必须退出码 3 并报 CONTRACT_CHANGED
  writeFileSync(orderQcPath, `${JSON.stringify({ ...passReport, contract_sha256: 'a'.repeat(64) }, null, 2)}\n`, 'utf8');
  const orderStale = signing.runVs(
    [
      'order', 'add', '--film', orderFilmDir, '--order', 'ord-video-stale', '--shot', 'S06', '--step', 'video',
      '--maker-model', 'gpt-test', '--video-model', 'minimax-h3', '--capability', 'mivo.video.gen', '--input', kf4k, '--refs', refsArg, '--json',
    ],
    orderEnv,
  );
  assert.equal(orderStale.status, 3, `过期指纹必须触发 CONTRACT_CHANGED：${orderStale.stdout} ${orderStale.stderr}`);
  assert.match(orderStale.stderr + orderStale.stdout, /CONTRACT_CHANGED/);
});

test('回归：自定义规则与分镜意图 id 冲突时旧下单兼容而新出包拒绝；空意图同形自定义 id 不被误当意图；纯黑过场保底且保留真实意图', (t) => {
  // R2 P2-1 回归：旧记录存在自定义 never id=shot.S06.intentional.1 与 intentional 碰撞时，
  // 已有旧报告的视频下单（只核指纹）照常 exit 0，而新出验片包 qc pack 报 CONTRACT_ID_CONFLICT（exit 2）拒绝覆盖
  const e1 = setupVisionEnv('vs-intent-collision-');
  t.after(e1.cleanup);

  const biblePath = join(e1.filmDir, 'bible.json');
  const bibleDoc = readJson(biblePath);
  bibleDoc.items.push({
    id: 'shot.S06.intentional.1',
    kind: 'never',
    detector: 'vision',
    text: '禁止额外角色',
    question: '画面是否出现额外角色？',
  });
  writeFileSync(biblePath, `${JSON.stringify(bibleDoc, null, 2)}\n`, 'utf8');
  updateShots(e1.filmDir, (shots) => {
    const s06 = shots.find((s) => s.id === 'S06');
    s06.intentional = ['耳后安装细节'];
    const s07 = shots.find((s) => s.id === 'S07');
    s07.mode = 'C';
    s07.camera = '静止字卡，末尾收黑';
    s07.never = [{ id: 'shot.S07.camera', text: '不得出现字幕' }];
  });

  // 默认 buildShotContract（供 orders.mjs / assemble.mjs 核验指纹）不抛错且保留原 never 规则
  const legacyContractS06 = buildShotContract(e1.filmDir, 'S06');
  assert.equal(legacyContractS06.items.find((i) => i.id === 'shot.S06.intentional.1')?.kind, 'never');

  // 合规旧报告在碰撞夹具上走真实 order add --step video 照常 exit 0
  const collOrderTmp = createTempEnv('vs-intent-coll-order-');
  t.after(collOrderTmp.cleanup);
  const collSigning = createTestSigningEnv(collOrderTmp.root, collOrderTmp.env);
  const collEnv = { ...collOrderTmp.env, ...collSigning.envVerify };
  const collFilmDir = join(collOrderTmp.root, 'film');
  cpSync(join(FIXTURES_DIR, 'film-sample'), collFilmDir, { recursive: true });
  writeFileSync(join(collFilmDir, 'orders.jsonl'), '', 'utf8');
  const collRefs = [];
  for (let i = 1; i <= 4; i += 1) {
    const p = writeSyntheticPng(join(collFilmDir, 'characters', `ref-${i}.png`), 1024, 1024, `coll-ref-${i}`);
    collRefs.push({ path: p, sha256: sha256File(p) });
  }
  const collBiblePath = join(collFilmDir, 'bible.json');
  const collBible = readJson(collBiblePath);
  collBible.approved_refs = collRefs.map((r) => ({ sha256: r.sha256 }));
  writeFileSync(collBiblePath, `${JSON.stringify(collBible, null, 2)}\n`, 'utf8');
  updateShots(collFilmDir, (shots) => {
    const s06 = shots.find((s) => s.id === 'S06');
    s06.never = [{ id: 'shot.S06.intentional.1', text: '不得出现额外角色' }];
    s06.intentional = [];
  });
  const legacyCollSha = buildShotContract(collFilmDir, 'S06').contract_sha256;
  updateShots(collFilmDir, (shots) => {
    const s06 = shots.find((s) => s.id === 'S06');
    s06.intentional = ['耳后安装细节'];
  });
  grantSignedBudget(collFilmDir, collSigning, {
    gate: 'g1', images: 40, videos: 10, videoSec: 50, videoModel: 'minimax-h3',
  });
  const cGen = writeSyntheticPng(join(collFilmDir, 'shots', 'S06', 'v1', 'kf_gen.png'), 1920, 1080, 'cgen');
  const cPol = writeSyntheticPng(join(collFilmDir, 'shots', 'S06', 'v1', 'kf_polish.png'), 1920, 1080, 'cpol');
  const c4k = writeSyntheticPng(join(collFilmDir, 'shots', 'S06', 'v1', 'kf_4k.png'), 3840, 2160, 'c4k');
  assert.equal(collSigning.runVs(['order', 'add', '--film', collFilmDir, '--order', 'c-gen', '--shot', 'S06', '--step', 'gen', '--maker-model', 'gpt-test', '--capability', 'mivo.image.gen'], collEnv).status, 0);
  assert.equal(collSigning.runVs(['order', 'collect', '--film', collFilmDir, '--order', 'c-gen', '--files', cGen, '--route', 'mivo.image.gen'], collEnv).status, 0);
  assert.equal(collSigning.runVs(['order', 'add', '--film', collFilmDir, '--order', 'c-pol', '--shot', 'S06', '--step', 'polish_sunburst', '--maker-model', 'gpt-test', '--input', cGen], collEnv).status, 0);
  assert.equal(collSigning.runVs(['order', 'collect', '--film', collFilmDir, '--order', 'c-pol', '--files', cPol], collEnv).status, 0);
  assert.equal(collSigning.runVs(['order', 'add', '--film', collFilmDir, '--order', 'c-4k', '--shot', 'S06', '--step', 'upscale_4k', '--maker-model', 'gpt-test', '--input', cPol], collEnv).status, 0);
  assert.equal(collSigning.runVs(['order', 'collect', '--film', collFilmDir, '--order', 'c-4k', '--files', c4k], collEnv).status, 0);
  mkdirSync(join(collFilmDir, 'qc', 'S06', 'v1'), { recursive: true });
  writeFileSync(
    join(collFilmDir, 'qc', 'S06', 'v1', 'report.json'),
    JSON.stringify({
      schema: 1, shot: 'S06', attempt: 1, kind: 'keyframe', stage: 'final',
      contract_sha256: legacyCollSha,
      inputs: [{ sha256: sha256File(c4k), lineage: ['gen', 'polish_sunburst', 'upscale_4k'] }],
      result: 'pass', defects: [], needs_human: [],
    }),
    'utf8',
  );
  const collOrderRes = collSigning.runVs(
    [
      'order', 'add', '--film', collFilmDir, '--order', 'c-vid', '--shot', 'S06', '--step', 'video',
      '--maker-model', 'gpt-test', '--video-model', 'minimax-h3', '--capability', 'mivo.video.gen',
      '--input', c4k, '--refs', collRefs.map((r) => r.path).join(','), '--json',
    ],
    collEnv,
  );
  assert.equal(collOrderRes.status, 0, `碰撞夹具下已有旧报告下单门禁仍应通过：${collOrderRes.stdout} ${collOrderRes.stderr}`);

  // 新出验片包 qc pack 遇到编号碰撞直接报 CONTRACT_ID_CONFLICT（exit 2）拒绝覆盖
  const packConflictS06 = runVs(
    ['qc', 'pack', '--film', e1.filmDir, '--shot', 'S06', '--attempt', '1', '--kind', 'keyframe', '--json'],
    e1.env,
  );
  assert.equal(packConflictS06.status, 2, `P2-1: bible.items 冲突出包应拒绝：${packConflictS06.stdout} ${packConflictS06.stderr}`);
  assert.equal(JSON.parse(packConflictS06.stdout || packConflictS06.stderr).code, 'CONTRACT_ID_CONFLICT');

  const imgS07Coll = join(e1.filmDir, 'shots', 'S07', 'keyframes', 'S07_coll.png');
  writePng(imgS07Coll, syntheticScene(9));
  writeProgram(e1.filmDir, 'S07', 1, 'keyframe');
  const packConflictS07 = runVs(
    ['qc', 'pack', '--film', e1.filmDir, '--shot', 'S07', '--attempt', '1', '--kind', 'keyframe', '--image', imgS07Coll, '--json'],
    e1.env,
  );
  assert.equal(packConflictS07.status, 2, `P2-1: shot.never 冲突出包应拒绝：${packConflictS07.stdout} ${packConflictS07.stderr}`);
  assert.equal(JSON.parse(packConflictS07.stdout || packConflictS07.stderr).code, 'CONTRACT_ID_CONFLICT');

  // R2 P2-2 回归：空意图镜头若有同形自定义 must（id=shot.<镜>.intentional.1），
  // 纯黑无角色做法 C 仍正常过滤该人物题，做法 A 仍保留其原题位，且规则标明「本包无」
  const e2 = setupVisionEnv('vs-intent-pureblack-');
  t.after(e2.cleanup);
  const blackImg = join(e2.filmDir, 'shots', 'S07', 'keyframes', 'S07_black.png');
  writePng(blackImg, createImage(320, 180, 0));
  writeProgram(e2.filmDir, 'S07', 1, 'keyframe');
  writeProgram(e2.filmDir, 'S07', 2, 'keyframe');
  writeProgram(e2.filmDir, 'S07', 3, 'keyframe');

  updateShots(e2.filmDir, (shots) => {
    const s07 = shots.find((s) => s.id === 'S07');
    s07.mode = 'C';
    s07.characters = [];
    s07.hands_visible = false;
    s07.face_closeup = false;
    s07.props = [];
    s07.must_keep = [{ id: 'shot.S07.intentional.1', text: '主角五官与画风一致' }];
    s07.never = [];
    s07.intentional = [];
    s07.camera = '';
  });
  const resCustomPureBlack = runVs(
    ['qc', 'pack', '--film', e2.filmDir, '--shot', 'S07', '--attempt', '3', '--kind', 'keyframe', '--image', blackImg, '--json'],
    e2.env,
  );
  assert.equal(resCustomPureBlack.status, 0, resCustomPureBlack.stderr || resCustomPureBlack.stdout);
  const docCustomPureBlack = readJson(join(JSON.parse(resCustomPureBlack.stdout).pack_dir, 'questions.json'));
  assert.deepEqual(
    docCustomPureBlack.questions.map((q) => q.source),
    ['flash', 'motion_distortion'],
    `空意图的同形自定义人物题必须被纯黑过滤掉：${JSON.stringify(docCustomPureBlack.questions)}`,
  );
  assert.ok(
    docCustomPureBlack.rules.some((r) => r.includes('分镜意图条目（本包无）')),
    `空意图包规则应写「本包无」：${JSON.stringify(docCustomPureBlack.rules)}`,
  );

  // 做法 A 空意图镜头带同名 bible.items 自定义 must 时，原题位不变（仍在 Q03）且规则写「本包无」
  const e2BiblePath = join(e2.filmDir, 'bible.json');
  const e2Bible = readJson(e2BiblePath);
  e2Bible.items.push({
    id: 'shot.S06.intentional.1',
    kind: 'must',
    detector: 'vision',
    text: '背景暖色木门完整',
    question: '背景暖色木门是否完整？',
  });
  writeFileSync(e2BiblePath, `${JSON.stringify(e2Bible, null, 2)}\n`, 'utf8');
  const resCustomPos = runVs(
    ['qc', 'pack', '--film', e2.filmDir, '--shot', 'S06', '--attempt', '1', '--kind', 'keyframe', '--json'],
    e2.env,
  );
  assert.equal(resCustomPos.status, 0, resCustomPos.stderr || resCustomPos.stdout);
  const docCustomPos = readJson(join(JSON.parse(resCustomPos.stdout).pack_dir, 'questions.json'));
  assert.equal(docCustomPos.questions[2]?.source, 'shot.S06.intentional.1', '空意图时同形自定义 bible 题必须留在原第 3 位');
  assert.ok(docCustomPos.rules.some((r) => r.includes('分镜意图条目（本包无）')));

  // P2-2 回归：纯黑无角色做法 C 镜头，真实 camera 含「过场」不得挤掉 motion_distortion，含「角色」也不得把 camera 题误删
  updateShots(e2.filmDir, (shots) => {
    const s07 = shots.find((s) => s.id === 'S07');
    s07.must_keep = [];
    s07.camera = '纯黑过场，停留两秒';
  });

  const res1 = runVs(
    ['qc', 'pack', '--film', e2.filmDir, '--shot', 'S07', '--attempt', '1', '--kind', 'keyframe', '--image', blackImg, '--json'],
    e2.env,
  );
  assert.equal(res1.status, 0, res1.stderr || res1.stdout);
  const doc1 = readJson(join(JSON.parse(res1.stdout).pack_dir, 'questions.json'));
  const qs1 = doc1.questions;
  assert.ok(qs1.some((q) => q.source === 'flash'), `纯黑过场应保留 flash 检查：${JSON.stringify(qs1)}`);
  assert.ok(qs1.some((q) => q.source === 'motion_distortion'), `camera 含「过场」不得挤掉 motion_distortion 检查：${JSON.stringify(qs1)}`);
  const cam1 = qs1.find((q) => q.source === 'shot.S07.camera');
  assert.ok(cam1 && cam1.question === '画面是否满足以下要求：纯黑过场，停留两秒？', `纯黑过场应保留 camera 题：${JSON.stringify(qs1)}`);
  assert.ok(doc1.rules.some((r) => r.includes(`仅限本包 ${cam1.id}`)));

  // camera 含「角色」字样也不得被纯黑过滤误删
  updateShots(e2.filmDir, (shots) => {
    const s07 = shots.find((s) => s.id === 'S07');
    s07.camera = '纯黑无角色过场，停留两秒';
    s07.intentional = ['全黑无人物留白两秒'];
  });
  const res2 = runVs(
    ['qc', 'pack', '--film', e2.filmDir, '--shot', 'S07', '--attempt', '2', '--kind', 'keyframe', '--image', blackImg, '--json'],
    e2.env,
  );
  assert.equal(res2.status, 0, res2.stderr || res2.stdout);
  const qs2 = readJson(join(JSON.parse(res2.stdout).pack_dir, 'questions.json')).questions;
  assert.ok(qs2.some((q) => q.source === 'flash'), JSON.stringify(qs2));
  assert.ok(qs2.some((q) => q.source === 'motion_distortion'), JSON.stringify(qs2));
  assert.ok(
    qs2.some((q) => q.source === 'shot.S07.camera' && q.question.includes('纯黑无角色过场，停留两秒')),
    `camera 含「角色」不得被纯黑过滤误删：${JSON.stringify(qs2)}`,
  );
  assert.ok(
    qs2.some((q) => q.source === 'shot.S07.intentional.1' && q.question.includes('全黑无人物留白两秒')),
    `intentional 含「人物」不得被纯黑过滤误删：${JSON.stringify(qs2)}`,
  );
});
