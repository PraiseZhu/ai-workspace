import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { buildShotContract } from '../scripts/lib/contract.mjs';
import { sha256File } from '../scripts/lib/film.mjs';
import { buildQuestions, createImage, loadImage, validateVisionReport, writePng } from '../scripts/lib/qc-vision.mjs';
import { runVs } from './fixtures/helpers.mjs';
import { skipIfCiMissingFfmpeg } from './fixtures/qc/make-fixtures.mjs';
import { keyPath, perfectVision, readJson, setupVisionEnv } from './fixtures/vision/make-vision.mjs';

const save = (path, data) => writeFileSync(path, JSON.stringify(data));
const NODES = ['S56', 'S57'];

function check(res, status = 0, code) {
  const output = res.stderr + res.stdout;
  assert.equal(res.status, status, output.slice(0, 800));
  if (code) assert.match(output, new RegExp(code));
}

function pngChunkTypes(buf) {
  const types = [];
  let pos = 8;
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    types.push(buf.toString('ascii', pos + 4, pos + 8));
    pos += 12 + len;
  }
  return types;
}

function setupMultiMomentFixture(t, { nodes = NODES, intentional = [], bindRefs = true, mode = 'A' } = {}) {
  const e = setupVisionEnv('vs-contract-endpoint-', []);
  t.after(e.cleanup);
  const dir = e.filmDir;
  const shotsPath = join(dir, 'shots.json');
  const shots = readJson(shotsPath);
  const shot = shots.shots.find((s) => s.id === 'S06');
  const ordersPath = join(dir, 'orders.jsonl');
  writeFileSync(ordersPath, '');
  const paths = {};
  const boardImages = [];
  const boardRefs = {};

  for (const [slot, rgb] of [['first', [64, 48, 40]], ['last', [154, 180, 206]]]) {
    const img = createImage(320, 180);
    for (let i = 0; i < img.data.length; i += 3) img.data.set(rgb, i);
    const file = `${slot}.png`;
    paths[slot] = join(dir, file);
    writePng(paths[slot], img);
    const sha256 = sha256File(paths[slot]);
    if (bindRefs) {
      const ref = join(dir, 'v1', 'board', file);
      writePng(ref, img);
      boardRefs[slot] = ref;
      boardImages.push({ file, sha256 });
      shot.targets[slot === 'first' ? 'hero_image' : 'last_image'] = `v1/board/${file}`;
    }
    appendFileSync(
      ordersPath,
      `${JSON.stringify({
        type: 'collect',
        source: 'collect',
        slot,
        shot: 'S06',
        step: slot === 'first' ? 'upscale_4k' : 'polish_sunburst',
        path: file,
        sha256,
      })}\n`,
    );
  }

  Object.assign(shot, {
    mode,
    frames: bindRefs ? 'first_last' : 'first',
    source_nodes: nodes,
    intentional,
    camera: '做法A不公开运镜描述',
    prompt: '不公开的制作提示词',
    must_keep: ['室内厅堂三位人物围坐，主光源为暖色吊灯', '画面整体构图清晰稳定'],
    never: ['室内厅堂桌上不得出现现代塑料瓶'],
    props: [{ name: '铜壶', detail: '室内茶几上' }],
  });
  if (!bindRefs) {
    shot.targets.hero_image = 'refs/keyframes/missing-S06.png';
    delete shot.targets.last_image;
  }
  Object.assign(shot.targets, { avg_luma: 50, warmth_rb: 1.6 });
  save(shotsPath, shots);
  const biblePath = join(dir, 'bible.json');
  const bibleDoc = readJson(biblePath);
  bibleDoc.rules = ['室内厅堂保持木质窗棂与暖光吊灯'];
  save(biblePath, bibleDoc);

  if (bindRefs) {
    const approved = join(dir, 'v1', 'approved.json');
    save(approved, { frames: { data: [{ id: 'S06', images: boardImages }] } });
    save(join(dir, 'legacy-migration.json'), {
      sources: { board: { approved_sha256: sha256File(approved) } },
    });
  }

  const contract = buildShotContract(dir, 'S06');
  const run = (...args) => runVs([...args, '--film', dir, '--shot', 'S06', '--json'], e.env);
  const qcProgram = (n, ...args) => run('qc-program', '--attempt', String(n), ...args);
  const qcPack = (n, kind, ...args) => run('qc', 'pack', '--attempt', String(n), '--kind', kind, ...args);
  const qcPath = (n, file) => join(dir, 'qc', 'S06', `v${n}`, file);
  const key = (n) => readJson(keyPath(e.libDir, 'synth-film', 'S06', n));
  return { ...e, ...paths, dir, shot, contract, boardRefs, run, qcProgram, qcPack, qcPath, key };
}

test('SC1 多时刻静帧包：契约非意图题写明首末时刻并附本刻已签分镜参考图，指纹与绑定一致且不泄露其他时刻或 camera', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const f = setupMultiMomentFixture(t);

  for (const [att, slot, momentRe, otherRefName, expectedRgb] of [
    [1, 'first', /本镜首帧，对应第 1 个时刻（S56），全部时刻：S56、S57/, 'reference-storyboard-last.png', 64],
    [2, 'last', /本镜末帧，对应第 2 个时刻（S57），全部时刻：S56、S57/, 'reference-storyboard-first.png', 154],
  ]) {
    check(f.qcProgram(att, '--image', f[slot], '--endpoint', slot));
    check(f.qcPack(att, 'keyframe', '--image', f[slot], '--endpoint', slot));

    const packDir = f.qcPath(att, 'pack');
    const doc = readJson(join(packDir, 'questions.json'));
    const key = f.key(att);
    const refName = `reference-storyboard-${slot}.png`;
    const refPath = join(packDir, refName);

    // 契约指纹不变，不泄露做法 A camera、制作提示词或另一端分镜参考图
    assert.equal(key.contract_sha256, f.contract.contract_sha256);
    assert.doesNotMatch(JSON.stringify(doc), /做法A不公开运镜描述|不公开的制作提示词/);
    assert.equal(existsSync(refPath), true, `${slot} 包必须包含本刻已签分镜参考图`);
    assert.equal(existsSync(join(packDir, otherRefName)), false, `${slot} 包不得包含另一端分镜参考图`);
    assert.deepEqual(
      pngChunkTypes(readFileSync(refPath)).filter((c) => !['IHDR', 'IDAT', 'IEND'].includes(c)),
      [],
      '分镜参考图不得带文字块',
    );
    assert.equal(loadImage(refPath).data[0], expectedRgb);

    // 绑定记录与实际文件指纹一致
    assert.equal(doc.moment_reference, refName);
    assert.equal(key.reference.endpoint, slot);
    assert.equal(key.reference.source, `v1/board/${slot}.png`);
    assert.equal(key.reference.source_sha256, sha256File(f.boardRefs[slot]));
    assert.equal(key.reference.pack_file, refName);
    assert.equal(key.reference.pack_sha256, sha256File(refPath));

    // 规则说明参考图用途与不适用判法
    assert.ok(doc.rules.some((r) => r.includes(refName) && r.includes('不是待验图') && r.includes('不用作答')));
    const scopeRules = doc.rules.filter((r) => r.includes('applicable: false'));
    assert.equal(scopeRules.length, 1, '契约题不适用判法应合进同一行规则');
    assert.match(scopeRules[0], momentRe);
    assert.match(scopeRules[0], new RegExp(refName.replace('.', '\\.')));

    // 契约非意图题均带时刻说明与 allow_not_applicable；手部计数题绝不带
    const must1 = doc.questions.find((q) => q.source === 'shot.S06.must.1');
    const must2 = doc.questions.find((q) => q.source === 'shot.S06.must.2');
    const never1 = doc.questions.find((q) => q.source === 'shot.S06.never.1');
    const propsQ = doc.questions.find((q) => q.source === 'props.continuity');
    const bibleQ = doc.questions.find((q) => q.source.startsWith('bible.'));
    const filmQ = doc.questions.find((q) => q.source.startsWith('film.'));
    for (const q of [must1, must2, never1, propsQ, bibleQ, filmQ]) {
      assert.ok(q, '应包含对应契约非意图题');
      assert.equal(q.allow_not_applicable, true, `${q.source} 应允许不适用`);
      assert.match(q.question, momentRe);
      assert.match(q.question, new RegExp(refName.replace('.', '\\.')));
      assert.ok(scopeRules[0].includes(q.id));
    }
    const handsQs = doc.questions.filter((q) => q.source === 'hands.count');
    assert.equal(handsQs.length, 2, 'S06 应保留契约与追问两道手部计数题');
    for (const hq of handsQs) {
      assert.equal(hq.allow_not_applicable, undefined, '手部计数题不得允许不适用');
      assert.doesNotMatch(hq.question, /不适用|S56、S57/);
    }
  }
});

test('SC1 契约题不适用答卷校验有效、与意图题同列 not_applicable_questions，两路一不适用一不满足按不满足计', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const f = setupMultiMomentFixture(t, { intentional: ['末帧桌角出现铜壶反光'] });
  check(f.qcProgram(1, '--image', f.first, '--endpoint', 'first'));
  check(f.qcPack(1, 'keyframe', '--image', f.first, '--endpoint', 'first'));

  const doc = readJson(f.qcPath(1, 'pack/questions.json'));
  const key = f.key(1);
  const inputId = key.items.find((i) => i.source === 'input').id;
  const must1 = doc.questions.find((q) => q.source === 'shot.S06.must.1');
  const never1 = doc.questions.find((q) => q.source === 'shot.S06.never.1');
  const propsQ = doc.questions.find((q) => q.source === 'props.continuity');
  const intent1 = doc.questions.find((q) => q.source === 'shot.S06.intentional.1');

  // 契约非意图题与分镜意图题合进同一行判法规则
  const scopeRules = doc.rules.filter((r) => r.includes('applicable: false'));
  assert.equal(scopeRules.length, 1);
  for (const q of [must1, never1, propsQ, intent1]) assert.ok(scopeRules[0].includes(q.id));

  const visionA = perfectVision(key);
  const ansOf = (v, id) => v.answers.find((a) => a.id === id);
  Object.assign(ansOf(visionA, must1.id), {
    applicable: false,
    pass: true,
    items: [],
    note: '「室内厅堂三位人物围坐，主光源为暖色吊灯」属于 S57，本刻分镜参考图里是外景，没有室内厅堂与人物',
  });
  Object.assign(ansOf(visionA, never1.id), {
    applicable: false,
    pass: true,
    items: [],
    note: '「室内厅堂桌上不得出现现代塑料瓶」属于 S57，本刻分镜里没有室内桌子',
  });
  Object.assign(ansOf(visionA, propsQ.id), {
    applicable: false,
    pass: true,
    items: [],
    note: '「画面中的服饰与道具是否与契约列表一致（铜壶(室内茶几上)）」属于 S57，本刻分镜里没有室内茶几与铜壶',
  });
  Object.assign(ansOf(visionA, intent1.id), {
    applicable: false,
    pass: true,
    items: [],
    note: '「末帧桌角出现铜壶反光」属于 S57，本刻分镜无此道具',
  });

  assert.equal(validateVisionReport(visionA, key).valid, true);

  // 两路都判不适用：全部单列在 not_applicable_questions 且不计为缺陷
  const vPathA = join(f.root, 'vision-a.json');
  const vPathB = join(f.root, 'vision-b.json');
  save(vPathA, visionA);
  check(f.run('qc', 'record', '--attempt', '1', '--vision', vPathA, '--route', 'video-qc', '--verifier-model', 'claude-opus-5-5'));

  const visionBAllNa = structuredClone(visionA);
  save(vPathB, visionBAllNa);
  check(f.run('qc', 'record', '--attempt', '1', '--vision', vPathB, '--route', 'video-qc-b', '--verifier-model', 'gemini-4-neon'));
  const reportAllNa = readJson(f.qcPath(1, 'report.json'));
  assert.deepEqual(reportAllNa.not_applicable_questions, [must1.id, never1.id, propsQ.id, intent1.id]);
  assert.deepEqual(reportAllNa.defects, []);
  assert.deepEqual(reportAllNa.reference, key.reference);

  // 两路一不适用、一不满足（never1 在 B 路答 pass: false）：按不满足计，never1 不得进入 not_applicable_questions
  const visionBFail = structuredClone(visionA);
  Object.assign(ansOf(visionBFail, never1.id), {
    pass: false,
    items: [inputId],
    note: '画面右下出现现代塑料瓶',
  });
  delete ansOf(visionBFail, never1.id).applicable;
  save(vPathB, visionBFail);
  check(f.run('qc', 'record', '--attempt', '1', '--vision', vPathB, '--route', 'video-qc-b', '--verifier-model', 'gemini-4-neon'));
  const reportMixed = readJson(f.qcPath(1, 'report.json'));
  assert.equal(reportMixed.result, 'fail');
  assert.ok(reportMixed.defects.some((d) => d.question === never1.id));
  assert.deepEqual(reportMixed.not_applicable_questions, [must1.id, propsQ.id, intent1.id]);
  assert.equal(reportMixed.not_applicable_questions.includes(never1.id), false);
});

test('SC1 拒收全部非法 applicable 答卷（非契约题、无绑定参考、视频/交接/单时刻、缺字段或错误引文）', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const f = setupMultiMomentFixture(t);

  // 1. 触发程序看图确认题（暗输入触发 ref_stats）+ 手部计数题：两者均不允许 applicable
  const dark = join(f.dir, 'dark-first.png');
  writePng(dark, createImage(320, 180, 20));
  check(f.qcProgram(1, '--image', dark, '--endpoint', 'first'));
  check(f.qcPack(1, 'keyframe', '--image', dark, '--endpoint', 'first'));
  const doc1 = readJson(f.qcPath(1, 'pack/questions.json'));
  const key1 = f.key(1);
  const inputId = key1.items.find((i) => i.source === 'input').id;
  const must1 = doc1.questions.find((q) => q.source === 'shot.S06.must.1');
  const handsQs = doc1.questions.filter((q) => q.source === 'hands.count');
  const refStatsQ = doc1.questions.find((q) => q.source === 'program.vision.ref_stats');
  assert.ok(refStatsQ, '暗输入应触发 program.vision.ref_stats 题');
  assert.equal(existsSync(f.qcPath(1, 'pack/reference-storyboard-first.png')), true);
  assert.equal(existsSync(f.qcPath(1, 'pack/reference-ref_stats.png')), true);

  const validBase = perfectVision(key1);
  const naPayload = {
    applicable: false,
    pass: true,
    items: [],
    note: '「室内厅堂三位人物围坐，主光源为暖色吊灯」属于 S57，本刻分镜里没有',
  };

  // 手部计数题（两道）和程序看图确认题写 applicable -> BAD_SCHEMA
  for (const forbiddenQ of [...handsQs, refStatsQ]) {
    const bad = structuredClone(validBase);
    Object.assign(bad.answers.find((a) => a.id === forbiddenQ.id), naPayload);
    assert.ok(validateVisionReport(bad, key1).reasons.includes('BAD_SCHEMA'), `应拒收 ${forbiddenQ.source}`);
  }

  // 缺 note / 空 note / 缺原文引用 / 仅当前时刻 / 前缀误判 / 缺本刻分镜依据 / pass:false / items 非空 / items 缺失 / applicable:true / 重复作答 -> BAD_SCHEMA
  for (const mutation of [
    { note: undefined },
    { note: '' },
    { note: '   ' },
    { note: '属于 S57' },
    { note: '「室内厅堂三位人物围坐，主光源为暖色吊灯」属于 S57' },
    { note: '「室内厅堂三位人物围坐，主光源为暖色吊灯」属于 S57，仅在其他时刻出现' },
    { note: '「室内厅堂三位人物围坐，主光源为暖色吊灯」属于 S57，看本刻分镜' },
    { note: '「室内厅堂三位人物围坐，主光源为暖色吊灯」属于 S57，见本刻分镜 S56' },
    { note: '「室内厅堂三位人物围坐，主光源为暖色吊灯」属于末帧 S57，不适用' },
    { note: '「室内厅堂三位人物围坐，主光源为暖色吊灯」属于 S57，本刻分镜不适用' },
    { note: '「室内厅堂三位人物围坐，主光源为暖色吊灯」属于 S57，末帧没有厅堂' },
    { note: '「画面整体构图清晰稳定」属于 S57，本刻分镜里没有' },
    { note: '「室内厅堂三位人物围坐，主光源为暖色吊灯」属于 S56，本刻分镜里没有' },
    { note: '「室内厅堂三位人物围坐，主光源为暖色吊灯」属于 S570，本刻分镜里没有' },
    { pass: false },
    { items: [inputId] },
    { items: undefined },
    { applicable: true },
  ]) {
    const bad = structuredClone(validBase);
    Object.assign(bad.answers.find((a) => a.id === must1.id), naPayload, mutation);
    assert.ok(validateVisionReport(bad, key1).reasons.includes('BAD_SCHEMA'), JSON.stringify(mutation));
  }
  const dup = structuredClone(validBase);
  Object.assign(dup.answers.find((a) => a.id === must1.id), naPayload);
  dup.answers.push({ id: must1.id, pass: true, items: [], note: '重复' });
  assert.ok(validateVisionReport(dup, key1).reasons.includes('BAD_SCHEMA'));

  // 篡改 key 去掉已签/程序绑定 reference 时，契约题写 applicable -> BAD_SCHEMA
  const validNa = structuredClone(validBase);
  Object.assign(validNa.answers.find((a) => a.id === must1.id), naPayload);
  assert.equal(validateVisionReport(validNa, key1).valid, true);
  assert.ok(validateVisionReport(validNa, { ...key1, reference: undefined }).reasons.includes('BAD_SCHEMA'));
  assert.ok(
    validateVisionReport(validNa, { ...key1, reference: { ...key1.reference, approved_file: undefined, approved_sha256: undefined } }).reasons.includes('BAD_SCHEMA'),
  );
  assert.ok(validateVisionReport(validNa, { ...key1, program_bound: false }).reasons.includes('BAD_SCHEMA'));
  assert.ok(validateVisionReport(validNa, { ...key1, no_program_reason: '跳过程序检查' }).reasons.includes('BAD_SCHEMA'));
  assert.ok(validateVisionReport(validNa, { ...key1, kind: 'video' }).reasons.includes('BAD_SCHEMA'));
  assert.ok(validateVisionReport(validNa, { ...key1, kind: 'transition' }).reasons.includes('BAD_SCHEMA'));
  assert.ok(validateVisionReport(validNa, { ...key1, endpoint: undefined }).reasons.includes('BAD_SCHEMA'));
  assert.ok(
    validateVisionReport(validNa, { ...key1, intent_scope: { ...key1.intent_scope, nodes: ['S56'] } }).reasons.includes('BAD_SCHEMA'),
  );

  // 2. 程序可疑帧题 / 接缝记录题 / 端点记录题写 applicable -> BAD_SCHEMA
  for (const [label, mutatedKey, extraId] of [
    ['program.suspicious', { ...key1, question_ids: [...key1.question_ids, 'Q99'], question_sources: { ...key1.question_sources, Q99: 'program.suspicious.F01' } }, 'Q99'],
    ['seams', { ...key1, question_ids: [...key1.question_ids, 'Q99'], seam_questions: [{ id: 'Q99', cut: 1, file: 'reference-cut-1.png' }], question_sources: { ...key1.question_sources, Q99: 'seams' } }, 'Q99'],
    ['endpoints', { ...key1, question_ids: [...key1.question_ids, 'Q99'], endpoint_question: 'Q99', question_sources: { ...key1.question_sources, Q99: 'endpoints' } }, 'Q99'],
  ]) {
    const bad = structuredClone(validBase);
    bad.answers.push({ id: extraId, ...naPayload });
    assert.ok(validateVisionReport(bad, mutatedKey).reasons.includes('BAD_SCHEMA'), `应拒收 ${label}`);
  }

  // 3. 纯黑无角色 mode C 的闪烁/转场题写 applicable -> BAD_SCHEMA
  const black = join(f.dir, 'black-first.png');
  writePng(black, createImage(320, 180, 0));
  const shotsPath = join(f.dir, 'shots.json');
  const shotsDoc = readJson(shotsPath);
  Object.assign(shotsDoc.shots.find((s) => s.id === 'S06'), {
    mode: 'C',
    hands_visible: false,
    face_closeup: false,
    characters: [],
    props: [],
    must_keep: [],
    never: [],
    intentional: [],
    camera: '',
  });
  save(shotsPath, shotsDoc);
  check(f.qcProgram(2, '--image', black, '--endpoint', 'first'));
  check(f.qcPack(2, 'keyframe', '--image', black, '--endpoint', 'first'));
  const docBlack = readJson(f.qcPath(2, 'pack/questions.json'));
  const keyBlack = f.key(2);
  const flashQ = docBlack.questions.find((q) => q.source === 'flash');
  const transQ = docBlack.questions.find((q) => q.source === 'motion_distortion');
  assert.ok(flashQ && transQ);
  assert.equal(flashQ.allow_not_applicable, undefined);
  assert.equal(transQ.allow_not_applicable, undefined);
  for (const q of [flashQ, transQ]) {
    const bad = perfectVision(keyBlack);
    Object.assign(bad.answers.find((a) => a.id === q.id), { applicable: false, pass: true, items: [], note: `「${q.question}」属于 S57` });
    assert.ok(validateVisionReport(bad, keyBlack).reasons.includes('BAD_SCHEMA'), `应拒收 ${q.source}`);
  }

  // 3b. 纯黑无角色 mode C 若由镜头 must_keep 承担唯一闪烁/转场检查，该题也不得允许 applicable
  Object.assign(shotsDoc.shots.find((s) => s.id === 'S06'), {
    must_keep: ['全程不得白闪、黑闪或转场跳变'],
  });
  save(shotsPath, shotsDoc);
  check(f.qcProgram(3, '--image', black, '--endpoint', 'first'));
  check(f.qcPack(3, 'keyframe', '--image', black, '--endpoint', 'first'));
  const docBlackCustom = readJson(f.qcPath(3, 'pack/questions.json'));
  const keyBlackCustom = f.key(3);
  const customFlashQ = docBlackCustom.questions.find((q) => q.source === 'shot.S06.must.1');
  assert.ok(customFlashQ);
  assert.equal(customFlashQ.allow_not_applicable, undefined, '承担闪烁/转场检查的契约题不得允许不适用');
  const badCustomFlash = perfectVision(keyBlackCustom);
  Object.assign(badCustomFlash.answers.find((a) => a.id === customFlashQ.id), {
    applicable: false,
    pass: true,
    items: [],
    note: '「全程不得白闪、黑闪或转场跳变」属于 S57，本刻分镜里没有',
  });
  assert.ok(validateVisionReport(badCustomFlash, keyBlackCustom).reasons.includes('BAD_SCHEMA'));

  // 多句引文防绕过：引文内的其他时刻编号或「末帧/内景」不得充当引文外的归属或本刻依据；自然表述的本刻依据应放行
  const multiKey = structuredClone(key1);
  multiKey.intent_scope.text[must1.id] = '末帧为内景。桌上摆铜壶\n画面是否满足以下要求：末帧为内景。桌上摆铜壶？';
  for (const badNote of [
    '「末帧为内景。桌上摆铜壶」属于 S57',
    '「S57 厅堂亮灯。桌上摆银壶」本刻分镜里没有银壶',
  ]) {
    const k = structuredClone(multiKey);
    if (badNote.includes('银壶')) {
      k.intent_scope.text[must1.id] = 'S57 厅堂亮灯。桌上摆银壶\n画面是否满足以下要求：S57 厅堂亮灯。桌上摆银壶？';
    }
    const bad = structuredClone(validBase);
    Object.assign(bad.answers.find((a) => a.id === must1.id), naPayload, { note: badNote });
    assert.ok(validateVisionReport(bad, k).reasons.includes('BAD_SCHEMA'), badNote);
  }
  const coloredLight = ['红光', '蓝光', '暖光', '暗光', '亮光', '彩光', '金光', '白光', '冷光', '紫色光'];
  const ambientLight = ['晦暗', '昏蒙蒙', '灰暗', '暗黑', '阴暗', '幽暗', '昏黑', '暗沉', '昏暗', '暗淡', '漆黑', '黑暗', '光亮', '明亮'];
  // 编号、文件角色、归属和无法判断都不是画面依据。
  for (const detail of [
    '画面为其他时刻 S57',
    '属于 S57，本刻是首帧',
    ...['第一帧', '最后一帧', '第 2 帧', '起始帧', '另一张', '其他画面', '不同的画面', '另一张图', '另外一个场景']
      .map((object) => `属于 S57，本刻分镜是${object}`),
    ...['最后', '开头', '结尾', '最初', '当前', '第一帧'].flatMap((position) =>
      ['画面', '镜头', '场景', '那张图'].map((noun) => `属于 S57，本刻分镜是${position}的${noun}`),
    ),
    ...['照片', '截图', '影像', '缩略图', '开场画面', '末尾', '首端', '本刻', '此刻', '这一端', '此时', '现在']
      .map((object) => `属于 S57，本刻分镜是${object}`),
    ...['开头的画面', '画面', '参考图', '最后那张照片', '图', '原图'].flatMap((object) =>
      ['里的', '中的', '上的', '内的', '里'].map((suffix) => `属于 S57，本刻分镜是${object}${suffix}`),
    ),
    '属于 S57，本刻分镜为第一时刻',
    '属于 S57，本刻分镜因为属于其他时刻所以不适用',
    '属于 S57，本刻分镜无法判断',
    ...['没法判断', '没法确定', '没看清', '没把握', '没依据', '没内容', '是没问题的', '没看出室内厅堂', '没有把握', '无从判断']
      .map((remark) => '属于 S57，本刻分镜' + remark),
    ...['看不出', '不知道', '分不清', '无法确定，', ''].map((prefix) =>
      '属于 S57，本刻分镜' + prefix + '有没有室内厅堂'),
    ...['没满足以下要求', '无画面', '没画面', '无要求', '没要求', '无题目', '无信息']
      .map((remark) => '属于 S57，本刻分镜' + remark),
    ...['是室内厅堂吗', '是室内厅堂吗？', '是室内厅堂？', '是室内厅堂还是户外山林',
      '可能是室内厅堂', '也许为室内厅堂', '好像是室内厅堂', '似乎是室内厅堂', '大概是室内厅堂', '像是室内厅堂',
      '无异常', '无变化', '无缺陷', '无文字', '没有明显异常', '没问题'].map((remark) => '属于 S57，本刻分镜' + remark),
    ...['没有发现', '没发现', '未发现', '无', '没有'].flatMap((negative) =>
      ['异常', '问题', '任何异常', '异常和变化', '任何异常和缺陷', '异常情况', '任何文字内容']
        .map((result) => '属于 S57，本刻分镜' + negative + result),
    ),
    ...['么', '嘛', '否', '不', '不是'].map((ending) => '属于 S57，本刻分镜是室内厅堂' + ending),
    ...['大约', '应该', '差不多', '兴许', '想来', '怕', '多半'].map((modal) => '属于 S57，本刻分镜' + modal + '是户外山林'),
    ...['没有发现', '未发现', '无任何', '没'].flatMap((negative) =>
      ['不一致', '矛盾', '冲突', '出入', '穿帮', '破绽', '硬伤', '毛病', '违和感']
        .map((result) => '属于 S57，本刻分镜' + negative + result),
    ),
    ...['估摸着', '保不齐', '搞不好', '说不准', '感觉', '看上去'].flatMap((modal) =>
      ['是户外山林', '没有室内厅堂'].map((claim) => '属于 S57，本刻分镜' + modal + claim),
    ),
    ...['是什么画面', '是什么', '是哪里', '是哪儿', '是啥', '为何是户外山林', '是谁', '有几个人', '有多少灯', '是哪几只鸟', '是几只飞鸟？', '什么都没有吗', '有几只鸟在飞？', '有几个人在走吗', '有几位', '有几盏灯']
      .map((question) => '属于 S57，本刻分镜' + question),
    ...['闪烁', '跳帧', '噪点', '虚焦', '重影', '伪影', '黑边', '畸变',
      '运动模糊', '背景噪点', '边缘锯齿', '色差', '摩尔纹', '频闪', '漏光', '暗角', '色散',
      '紫边', '灰雾', '果冻效应', '闪光', '跳切', '穿模', '水印', '字幕',
      '色带', '断层', '马赛克', '拖尾', '拉丝', '残影', '鬼影', '杂讯'].flatMap((defect) =>
      ['没有', '未发现', '无明显'].map((negative) => '属于 S57，本刻分镜' + negative + defect),
    ),
    ...['光晕', '眩光', '反光', '死黑', '死白', '噪波', '白平衡问题', '曝光问题', '照明问题', '灯光异常', '偏暗', '偏亮', '未知成像指标']
      .flatMap((term) => ['没有', '无任何', '未发现'].map((negative) => '属于 S57，本刻分镜' + negative + term)),
    ...['灯光', '吊灯', '照明', '演员', '人物', '室内光线'].flatMap((subject) =>
      ['闪烁', '频闪', '偏暗', '噪点', '不足', '模糊', '重影', '虚焦'].flatMap((quality) =>
        [subject + quality, quality + subject, quality + '的' + subject].map((phrase) =>
          '属于 S57，本刻分镜没有' + phrase)),
    ),
    ...['出现噪点', '发现模糊的人物', '出现灯光闪烁', '出现演员重影', '人物出现重影', '灯光出现频闪']
      .map((phrase) => '属于 S57，本刻分镜没有' + phrase),
    ...['灯光', '照明', '人物', '吊灯'].flatMap((subject) =>
      ['处于偏暗中', '处于关闭中', '处于模糊中', '处于闪烁', '处于闪烁中', '处于频闪状态', '处于偏暗状态', '处于过曝状态', '处于熄灭状态', '处于关闭状态',
        '处于不足状态', '处于模糊状态', '处在模糊状态', '位于重影状态中', '处于虚焦状态'].map((state) =>
        '属于 S57，本刻分镜没有' + subject + state)),
    ...['闪烁', '偏暗', '熄灭', '关闭', '模糊', '重影', '抖动', '虚化', '畸变', '运动',
      '奔跑', '过暗', '失焦', '偏色', '拖影', '卡顿'].flatMap((state) =>
      ['中', '之中', '状态里', '状态内', '状态之中', '过程当中'].map((ending) =>
        '属于 S57，本刻分镜没有人物处于' + state + ending)),
    ...['闪动', '跳动', '颤动', '摆动', '扭动', '飘动', '走动', '扭曲', '昏暗', '暗淡',
      '偏白', '拖尾', '残影', '色差', '朦胧'].flatMap((state) =>
      ['中', '之中', '里'].map((ending) => '属于 S57，本刻分镜没有灯光处于' + state + ending)),
    ...['处于', '处在', '位于', '出现在'].flatMap((verb) =>
      ['昏暗', '暗淡', '偏白', '闪动', '色差'].map((state) =>
        '属于 S57，本刻分镜没有灯光' + verb + state + '中')),
    ...['处于', '处在', '位于', '出现在'].flatMap((verb) => [
      ...['忽明忽暗', '时明时暗', '泛白', '发灰', '惨白', '明亮', '旋动', '流动']
        .map((state) => '属于 S57，本刻分镜没有灯光' + verb + state + '中'),
      ...['颤抖', '移动', '奔走', '摇晃', '歪斜']
        .map((state) => '属于 S57，本刻分镜没有人物' + verb + state + '之中'),
    ]),
    ...ambientLight.flatMap((light) => ['灯光', '吊灯', '光源'].map((source) =>
      '属于 S57，本刻分镜没有' + source + '处于' + light + '中')),
    ...['人物', '灯光'].flatMap((subject) =>
      ['红', '黄', '蓝', '绿', '紫', '青', '橙', '粉', '白', '灰', '黑', '暖', '冷'].flatMap((tone) =>
        ['偏', '泛', '发', '转'].map((change) =>
          '属于 S57，本刻分镜没有' + subject + '处于' + change + tone + '中'))),
    ...['亮白', '灰白', '明暗', '灰亮', '亮灰', '暗灰', '蓝', '黄', '偏蓝', '泛红', '较暗', '更亮']
      .flatMap((tone) => ['', '色', '色调', '光'].map((suffix) =>
        '属于 S57，本刻分镜没有灯光处于' + tone + suffix + '中')),
    ...ambientLight.map((tone) => '属于 S57，本刻分镜没有灯光处于' + tone + '色调中'),
    ...coloredLight.map((light) => '属于 S57，本刻分镜没有灯光处于' + light + '中'),
    ...['极', '非常', '十分', '特别', '格外', '略微偏', '挺', '超', '相当', '有点'].flatMap((degree) =>
      ['暗', '亮', '黄', '白', '红'].map((tone) => '属于 S57，本刻分镜没有灯光处于' + degree + tone + '中')),
    '属于 S57，该画面是另一时刻',
    '属于 S57，reference-storyboard-first.png 是参考图',
    '属于 S57，末帧画面没有室内厅堂',
    '属于 S57，本刻分镜，末帧没有室内厅堂',
  ]) {
    const invalid = structuredClone(validBase);
    Object.assign(invalid.answers.find((a) => a.id === must1.id), naPayload, {
      note: `「室内厅堂三位人物围坐，主光源为暖色吊灯」${detail}`,
    });
    assert.ok(validateVisionReport(invalid, key1).reasons.includes('BAD_SCHEMA'), detail);
  }
  const shortKey = structuredClone(key1);
  shortKey.intent_scope.text[must1.id] = '室内厅堂';
  const repeated = structuredClone(validBase);
  Object.assign(repeated.answers.find((a) => a.id === must1.id), naPayload, {
    note: '「室内厅堂」属于末帧 S57 且本刻分镜不是室内厅堂',
  });
  assert.equal(validateVisionReport(repeated, shortKey).valid, true);

  const textKey = structuredClone(key1);
  textKey.intent_scope.text[must1.id] = '招牌上是否有文字？';
  const textAnswer = structuredClone(validBase);
  Object.assign(textAnswer.answers.find((a) => a.id === must1.id), naPayload, {
    note: '「招牌上是否有文字？」属于 S57，本刻分镜无文字',
  });
  assert.equal(validateVisionReport(textAnswer, textKey).valid, true);
  textAnswer.answers.find((a) => a.id === must1.id).note = '「招牌上是否有文字？」属于 S57，本刻分镜没有任何文字内容';
  assert.equal(validateVisionReport(textAnswer, textKey).valid, true);

  for (const subject of ['字幕', '水印', '灰雾', '马赛克', '光晕', '反光', '未知成像指标']) {
    const scopedKey = structuredClone(key1);
    scopedKey.intent_scope.text[must1.id] = '画面出现' + subject;
    const answer = structuredClone(validBase);
    Object.assign(answer.answers.find((a) => a.id === must1.id), naPayload, {
      note: '「画面出现' + subject + '」属于 S57，本刻分镜没有' + subject,
    });
    assert.equal(validateVisionReport(answer, scopedKey).valid, true, subject);
  }

  for (const basis of [
    '本刻分镜只画了户外山林，厅堂与人物尚未入画',
    '本刻分镜不是室内厅堂',
    '本刻分镜并非室内厅堂',
    '本刻分镜只是户外山林',
    '本刻分镜是另一张雪山远景',
    '本刻分镜是第一帧的户外山林',
    '本刻分镜是开头的画面里的雪山远景',
    '本刻分镜是最后的海边日落',
    '本刻分镜是最后那张照片里的海边日落',
    ...['没出现', '没画', '没拍到', '未包含', '不包含', '没包含', '没见到', '没看到', '没', '不包括', '未包括', '没包括', '不涉及', '未涉及', '不能看到']
      .map((predicate) => `本刻分镜里${predicate}室内厅堂`),
    ...['无', '没'].flatMap((negative) =>
      ['人', '灯', '光', '山', '任何人', '任何人物', '人物出现', '人物入画', '室内厅堂与人物', '室内厅堂和人物', '人影']
        .map((object) => '本刻分镜' + negative + object),
    ),
    ...['画了几只飞鸟', '中飞着几只飞鸟', '中站着几位人物', '摆着几张桌子', '挂着几盏吊灯',
      '里散落着几枚铜钱', '中停泊了几艘小船', '是几个人', '是什么都没有的户外山林', '里谁也没有']
      .map((statement) => '本刻分镜' + statement),
    ...['无人的街道', '没有人的街道', '空无一人的户外山林', '空无一人的街道', '无人区的雪山',
      '无声的走廊', '无边无际的雪山', '没被遮挡的雪山', '无人居住的小屋', '没人的户外山林']
      .map((scene) => '本刻分镜是' + scene),
    ...['灯光', '照明', '光线', '灯具', '演员'].map((subject) => '本刻分镜没有' + subject),
    ...['中只有几个人', '中有几只飞鸟在飞', '里有几个人在走动', '中有几盏吊灯亮着', '有几扇窗开着']
      .map((statement) => '本刻分镜' + statement),
    ...['几只鸟', '几盏灯', '几个人'].flatMap((quantity) =>
      ['。', '，位于背景中', '；远处是山林'].map((ending) => '本刻分镜中有' + quantity + ending),
    ),
    ...[['吊灯', '亮着'], ['暖色吊灯', '亮着'], ['灯光', '亮起'], ['灯光', '照射'], ['吊灯', '发光'],
      ['照明', '开启'], ['人物', '站立'], ['人物', '坐着'], ['人物', '走动'], ['演员', '站立']]
      .flatMap(([subject, action]) => [
        '本刻分镜没有' + subject + action,
        '本刻分镜没有' + action + '的' + subject,
      ]),
    ...['出现', '见到', '拍到', '包含', '显示', '呈现', '包括'].flatMap((verb) =>
      ['人物', '任何人物', '暖色吊灯', '室内厅堂'].map((noun) => '本刻分镜没有' + verb + noun),
    ),
    ...['人物出现在画面中', '人物出现在画面里', '人物站在画面中', '人物位于画面中',
      '吊灯挂在画面上方', '灯光照射到地面', '出现的人物', '出现任何人物站在画面中']
      .map((phrase) => '本刻分镜没有' + phrase),
    ...['吊灯处于画面上方', '人物处在画面中', '人物坐在沙发上', '人物站在门口', '演员位于远处',
      '照明位于室内', '人物站在窗边', '灯光照射到墙面'].map((phrase) => '本刻分镜没有' + phrase),
    ...['森林', '办公室', '会议室', '厨房', '水', '城市', '雨', '公园', '温室', '候车厅']
      .map((place) => '本刻分镜没有人物出现在' + place + '中'),
    ...['灯光照射在墙面', '灯光落到地面', '人物处于大厅', '人物站在舞台中', '人物站在讲台', '人物站在舞台', '灯光照射到墙壁', '灯光照射到办公室中',
      '人物出现在模糊的背景中', '人物位于森林中'].map((phrase) => '本刻分镜没有' + phrase),
    ...['森林之中', '水中', '雨里', '虚化的背景中', '运动场内', '闪烁的灯光下']
      .map((place) => '本刻分镜没有人物出现在' + place),
    ...['森林', '水', '会议室', '雨', '虚化的背景', '运动场', '街道', '阴影', '山谷', '户外', '人群', '夜色', '树影']
      .flatMap((place) => ['中', '之中', '里'].map((ending) => '本刻分镜没有人物处于' + place + ending)),
    ...['处于', '处在', '位于', '出现在', '站在'].flatMap((verb) =>
      ['河流', '黑暗', '漆黑', '昏暗', '人流', '车流', '光亮', '明亮', '夜色', '树影', '月色', '溪流', '水流', '暗影', '倒影', '天色', '云影']
        .map((scene) => '本刻分镜没有人物' + verb + scene + '中')),
    ...ambientLight.map((light) => '本刻分镜没有人物处于' + light + '中'),
    ...ambientLight.map((tone) => '本刻分镜没有人物处于' + tone + '色调中'),
    '本刻分镜没有人物处于蓝色的房间里',
    ...coloredLight.map((light) => '本刻分镜没有人物处于' + light + '中'),
    '本刻分镜没有人物处于红光的房间里',
    '本刻分镜没有人物处于灰暗的室内中',
    '本刻分镜没有人物站在偏黄的草地上',
    '本刻分镜没有人物处于黑暗里',
    '本刻分镜没有发现任何人物',
    ...['什么都没有', '里什么也没有', '里什么人物都没有', '什么东西都没有', '里谁都没有', '里谁都不在',
      '是几只飞鸟', '只画了几只飞鸟', '是几位人物围坐', '是几张桌子', '是几盏吊灯'].map((claim) => '本刻分镜' + claim),
    ...['前方', '前面', '上面', '下面', '里面', '外面', '后方', '左前方', '右前方', '正前方',
      '四周', '周围', '右上角', '头顶', '左侧', '右侧'].flatMap((location) =>
      ['是雪山', '是门', '无人', '没有室内厅堂'].map((claim) => '本刻分镜' + location + claim),
    ),
    ...['门', '灯', '墙', '窗'].map((object) => '本刻分镜是' + object),
    '本刻分镜没有灯，右侧是门',
    '本刻分镜的背景是山林',
    '本刻分镜桌上没有灯',
    '本刻分镜中央是雪山',
    '本刻分镜中清楚可见的是山林',
    '本刻分镜中确实没有室内厅堂',
    '本刻分镜里未发现吊灯和室内厅堂',
    '画面中没有室内厅堂',
    '本刻分镜里，远处是一片山林',
    '末帧的室内厅堂在本刻分镜里没有',
    '对照本刻分镜，室内厅堂与人物未出现',
    '对照 reference-storyboard-first.png，没有室内厅堂与人物',
  ]) {
    const naturalValid = structuredClone(validBase);
    Object.assign(naturalValid.answers.find((a) => a.id === must1.id), naPayload, {
      note: `「室内厅堂三位人物围坐，主光源为暖色吊灯」属于末帧 S57，${basis}`,
    });
    assert.equal(validateVisionReport(naturalValid, key1).valid, true, basis);
  }

  // 3c. 闪烁契约题与 text/question 写法分离的白闪题，出题与收卷一致禁豁免
  const flashCustom = setupMultiMomentFixture(t, { bindRefs: true });
  const fcShotsPath = join(flashCustom.dir, 'shots.json');
  const fcShots = readJson(fcShotsPath);
  Object.assign(fcShots.shots.find((s) => s.id === 'S06'), {
    must_keep: [
      { id: 'shot.S06.must.flicker', kind: 'never', text: '全程不得出现画面闪烁', question: '画面是否出现闪烁？' },
      { id: 'shot.S06.must.whiteflash', kind: 'never', text: '不得白闪', question: '画面有突然变白的单帧吗？' },
      '室内厅堂三位人物围坐',
    ],
  });
  save(fcShotsPath, fcShots);
  check(flashCustom.qcProgram(1, '--image', flashCustom.first, '--endpoint', 'first'));
  check(flashCustom.qcPack(1, 'keyframe', '--image', flashCustom.first, '--endpoint', 'first'));
  const fcDoc = readJson(flashCustom.qcPath(1, 'pack/questions.json'));
  const fcKey = flashCustom.key(1);
  for (const src of ['shot.S06.must.flicker', 'shot.S06.must.whiteflash']) {
    const q = fcDoc.questions.find((item) => item.source === src);
    assert.ok(q, `应包含 ${src}`);
    assert.equal(q.allow_not_applicable, undefined, `${src} 不得允许不适用`);
    const bad = perfectVision(fcKey);
    Object.assign(bad.answers.find((a) => a.id === q.id), {
      applicable: false,
      pass: true,
      items: [],
      note: `「${q.question}」属于 S57，本刻分镜里没有`,
    });
    assert.ok(validateVisionReport(bad, fcKey).reasons.includes('BAD_SCHEMA'), `${src} 应拒收 applicable`);
  }

  // 4. 未签普通图片 / 缺程序绑定 / --no-program / 无参考图：一律不放分镜参考图且契约题不允许写 applicable
  // 4a. 缺失参考文件
  const unbound = setupMultiMomentFixture(t, { bindRefs: false });
  mkdirSync(unbound.qcPath(1, ''), { recursive: true });
  save(unbound.qcPath(1, 'program.json'), {
    schema: 1, shot: 'S06', attempt: 1, kind: 'keyframe', pass: true, auto_pass: true, defects: [], suspicious_frames: [],
  });
  check(unbound.qcPack(1, 'keyframe', '--image', unbound.first, '--endpoint', 'first'));
  const unboundDoc = readJson(unbound.qcPath(1, 'pack/questions.json'));
  const unboundKey = unbound.key(1);
  assert.equal(unboundKey.reference, undefined);
  assert.equal(unboundDoc.moment_reference, undefined);
  assert.equal(existsSync(unbound.qcPath(1, 'pack/reference-storyboard-first.png')), false);
  assert.equal(unboundDoc.questions.some((q) => q.allow_not_applicable), false);
  const unboundMust1 = unboundDoc.questions.find((q) => q.source === 'shot.S06.must.1');
  const badUnbound = perfectVision(unboundKey);
  Object.assign(badUnbound.answers.find((a) => a.id === unboundMust1.id), naPayload);
  assert.ok(validateVisionReport(badUnbound, unboundKey).reasons.includes('BAD_SCHEMA'));

  // 4b. 单端普通未签图片（refs/ordinary.png，无 approved.json）：即使跑过 qc-program 也不放图、不放宽契约
  const ordinaryRef = join(unbound.dir, 'refs', 'ordinary.png');
  writePng(ordinaryRef, createImage(320, 180, 90));
  const unboundShotsPath = join(unbound.dir, 'shots.json');
  const unboundShots = readJson(unboundShotsPath);
  unboundShots.shots.find((s) => s.id === 'S06').targets.hero_image = 'refs/ordinary.png';
  save(unboundShotsPath, unboundShots);
  check(unbound.qcProgram(2, '--image', unbound.first, '--endpoint', 'first'));
  check(unbound.qcPack(2, 'keyframe', '--image', unbound.first, '--endpoint', 'first'));
  const ordDoc = readJson(unbound.qcPath(2, 'pack/questions.json'));
  const ordKey = unbound.key(2);
  assert.equal(ordDoc.moment_reference, undefined);
  assert.equal(existsSync(unbound.qcPath(2, 'pack/reference-storyboard-first.png')), false);
  assert.equal(ordDoc.questions.some((q) => q.allow_not_applicable), false);
  const ordMust1 = ordDoc.questions.find((q) => q.source === 'shot.S06.must.1');
  const badOrd = perfectVision(ordKey);
  Object.assign(badOrd.answers.find((a) => a.id === ordMust1.id), naPayload);
  assert.ok(validateVisionReport(badOrd, ordKey).reasons.includes('BAD_SCHEMA'));

  // 4c. 已签分镜图但程序报告缺少 reference 绑定（单端旧 program.json）或 --no-program：不放图、不放宽契约
  const signedSingle = setupMultiMomentFixture(t, { bindRefs: true });
  const ssShotsPath = join(signedSingle.dir, 'shots.json');
  const ssShots = readJson(ssShotsPath);
  const ssShot = ssShots.shots.find((s) => s.id === 'S06');
  ssShot.frames = 'first';
  delete ssShot.targets.last_image;
  save(ssShotsPath, ssShots);
  mkdirSync(signedSingle.qcPath(1, ''), { recursive: true });
  save(signedSingle.qcPath(1, 'program.json'), {
    schema: 1, shot: 'S06', attempt: 1, kind: 'keyframe', pass: true, auto_pass: true, defects: [], suspicious_frames: [],
  });
  check(signedSingle.qcPack(1, 'keyframe', '--image', signedSingle.first, '--endpoint', 'first'));
  assert.equal(readJson(signedSingle.qcPath(1, 'pack/questions.json')).moment_reference, undefined);
  assert.equal(existsSync(signedSingle.qcPath(1, 'pack/reference-storyboard-first.png')), false);
  assert.equal(readJson(signedSingle.qcPath(1, 'pack/questions.json')).questions.some((q) => q.allow_not_applicable), false);

  check(signedSingle.qcPack(2, 'keyframe', '--image', signedSingle.first, '--endpoint', 'first', '--no-program', '先出包测试'));
  const noProgDoc = readJson(signedSingle.qcPath(2, 'pack/questions.json'));
  const noProgKey = signedSingle.key(2);
  assert.equal(noProgDoc.moment_reference, undefined);
  assert.equal(existsSync(signedSingle.qcPath(2, 'pack/reference-storyboard-first.png')), false);
  assert.equal(noProgDoc.questions.some((q) => q.allow_not_applicable), false);
  const noProgMust1 = noProgDoc.questions.find((q) => q.source === 'shot.S06.must.1');
  const badNoProg = perfectVision(noProgKey);
  Object.assign(badNoProg.answers.find((a) => a.id === noProgMust1.id), naPayload);
  assert.ok(validateVisionReport(badNoProg, noProgKey).reasons.includes('BAD_SCHEMA'));
});

test('SC2 兼容：视频包、交接窗口包、单时刻静帧包与未解析端点静帧包出题与包内文件清单不变', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const f = setupMultiMomentFixture(t);

  // buildQuestions 直接调用：视频、交接窗口、单时刻、未解析端点、未传分镜参考均不产生 applicable 或 moment_reference
  const build = (kind, endpoint, source_nodes = NODES, momentReference = 'reference-storyboard-first.png') =>
    buildQuestions({ packId: 'P-FIXED', kind, endpoint, shot: { ...f.shot, source_nodes }, contract: f.contract, items: [], momentReference });
  for (const [label, pack] of [
    ['video', build('video', 'first')],
    ['transition', build('transition', 'last')],
    ['single-node', build('keyframe', 'first', ['S56'])],
    ['no-endpoint', build('keyframe', undefined)],
    ['no-ref', build('keyframe', 'first', NODES, null)],
  ]) {
    const baseline = buildQuestions({
      packId: 'P-FIXED',
      kind: pack.kind,
      endpoint: label === 'no-endpoint' ? undefined : label === 'transition' ? 'last' : 'first',
      shot: { ...f.shot, source_nodes: label === 'single-node' ? ['S56'] : NODES },
      contract: f.contract,
      items: [],
    });
    assert.deepEqual(pack, baseline, `${label} 的 questions.json 必须与无 momentReference 基线逐字相同`);
    assert.equal(pack.moment_reference, undefined);
    assert.doesNotMatch(JSON.stringify(pack), /allow_not_applicable|moment_reference|reference-storyboard-/);
  }

  // 视频包实出：无分镜参考图、无 moment_reference、无 intent_scope，契约指纹不变
  const video = join(f.dir, 'clip.mp4');
  execFileSync('ffmpeg', [
    '-v', 'error',
    '-loop', '1', '-t', '1', '-i', f.first,
    '-loop', '1', '-t', '1', '-i', f.last,
    '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0',
    '-pix_fmt', 'yuv420p', video,
  ]);
  check(f.qcProgram(1, '--video', video, '--expected-frames', '50', '--cuts', '25'));
  check(f.qcPack(1, 'video', '--video', video));
  const videoPackDir = f.qcPath(1, 'pack');
  const videoDoc = readJson(join(videoPackDir, 'questions.json'));
  const videoKey = f.key(1);
  assert.equal(videoKey.contract_sha256, f.contract.contract_sha256);
  assert.equal(videoKey.intent_scope, undefined);
  assert.equal(videoDoc.moment_reference, undefined);
  assert.equal(readdirSync(videoPackDir).some((n) => n.startsWith('reference-storyboard-')), false);
  assert.equal(videoDoc.questions.some((q) => q.allow_not_applicable), false);

  // 交接窗口包实出：无分镜参考图、无 moment_reference、无 intent_scope
  check(f.qcPack(2, 'transition', '--video', video, '--cuts', '25'));
  const transPackDir = f.qcPath(2, 'pack');
  const transDoc = readJson(join(transPackDir, 'questions.json'));
  const transKey = f.key(2);
  assert.equal(transKey.intent_scope, undefined);
  assert.equal(transDoc.moment_reference, undefined);
  assert.equal(readdirSync(transPackDir).some((n) => n.startsWith('reference-storyboard-')), false);
  assert.equal(transDoc.questions.some((q) => q.allow_not_applicable), false);

  // 单时刻镜头静帧包（即使已绑定分镜参考图）：无分镜参考图、无 moment_reference、无 intent_scope
  const single = setupMultiMomentFixture(t, { nodes: ['S56'] });
  check(single.qcProgram(1, '--image', single.first, '--endpoint', 'first'));
  check(single.qcPack(1, 'keyframe', '--image', single.first, '--endpoint', 'first'));
  const singlePackDir = single.qcPath(1, 'pack');
  const singleDoc = readJson(join(singlePackDir, 'questions.json'));
  const singleKey = single.key(1);
  assert.equal(singleKey.intent_scope, undefined);
  assert.equal(singleDoc.moment_reference, undefined);
  assert.equal(readdirSync(singlePackDir).some((n) => n.startsWith('reference-storyboard-')), false);
  assert.equal(singleDoc.questions.some((q) => q.allow_not_applicable), false);
  const badSingle = perfectVision(singleKey);
  const singleMust1 = singleDoc.questions.find((q) => q.source === 'shot.S06.must.1');
  Object.assign(badSingle.answers.find((a) => a.id === singleMust1.id), {
    applicable: false,
    pass: true,
    items: [],
    note: '「室内厅堂三位人物围坐，主光源为暖色吊灯」属于 S57',
  });
  assert.ok(validateVisionReport(badSingle, singleKey).reasons.includes('BAD_SCHEMA'));
});
