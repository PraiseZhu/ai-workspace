import { createHash } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FIXTURES_DIR, createTempEnv, runVs } from './fixtures/helpers.mjs';
import { buildCharacterSettingItems, buildShotContract } from '../scripts/lib/contract.mjs';
import { sha256File } from '../scripts/lib/film.mjs';
import { writePng } from '../scripts/lib/qc-vision.mjs';
import { setupVisionEnv, readJson, syntheticScene } from './fixtures/vision/make-vision.mjs';
import { buildLegacyV8Fixture } from './fixtures/legacy-v8/build.mjs';
import { runStep, snapshot } from './fixtures/legacy-v8/harness.mjs';

test('SC5 contract outputs required fields, mode C expected_events, deterministic sha256, and reacts to 1-char iron_rule edit', () => {
  const tmp = createTempEnv('vs-contract-');
  try {
    const filmDir = join(tmp.root, 'film');
    cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });

    // Run twice on S06 (mode A)
    // 单项设定的完整序列化结果（包括字段顺序）与改前一致。
    const serialized = JSON.stringify(buildShotContract(filmDir, 'S06'));
    assert.equal(createHash('sha256').update(serialized).digest('hex'),
      '2fc6820f28d4877bd84dd2c3e779dd0a051c24b1662f70602cf05359624ceb72');

    const r1 = runVs(['contract', '--film', filmDir, '--shot', 'S06', '--json'], tmp.env);
    assert.equal(r1.status, 0, r1.stderr);
    const c1 = JSON.parse(r1.stdout);

    const r2 = runVs(['contract', '--film', filmDir, '--shot', 'S06', '--json'], tmp.env);
    assert.equal(r2.status, 0, r2.stderr);
    const c2 = JSON.parse(r2.stdout);

    assert.equal(c1.shot, 'S06');
    assert.equal(typeof c1.contract_sha256, 'string');
    assert.equal(c1.contract_sha256, 'bf178b559438a186a808c4a1532b8b19dff01f7f48ea64dfd136f9c49c1fed71');
    assert.equal(c1.contract_sha256, c2.contract_sha256);

    assert.equal(typeof c1.action_by_sec, 'number');
    assert.equal(c1.action_by_sec, 2.5);
    assert.ok(Array.isArray(c1.props));
    assert.equal(c1.props.length, 2);

    assert.ok(Array.isArray(c1.items) && c1.items.length > 0);
    for (const item of c1.items) {
      assert.equal(typeof item.id, 'string');
      assert.ok(item.id.length > 0);
      assert.ok(item.kind === 'must' || item.kind === 'never', `unexpected kind: ${item.kind}`);
      assert.ok(item.detector === 'program' || item.detector === 'vision', `unexpected detector: ${item.detector}`);
      assert.equal(typeof item.question, 'string');
      assert.ok(item.question.length > 0, `empty question on ${item.id}`);
    }

    // Mode C shot (S07) MUST include expected_events
    const rc = runVs(['contract', '--film', filmDir, '--shot', 'S07', '--json'], tmp.env);
    assert.equal(rc.status, 0, rc.stderr);
    const cModeC = JSON.parse(rc.stdout);
    assert.equal(cModeC.mode, 'C');
    assert.ok(Array.isArray(cModeC.expected_events));
    assert.equal(cModeC.expected_events.length, 2);
    assert.equal(typeof cModeC.action_by_sec, 'number');
    assert.ok(Array.isArray(cModeC.props));

    // Modify 1 character in film.json iron_rules -> contract_sha256 MUST change
    const filmJsonPath = join(filmDir, 'film.json');
    const film = JSON.parse(readFileSync(filmJsonPath, 'utf8'));
    film.style.iron_rules[0] = `${film.style.iron_rules[0]}!`;
    writeFileSync(filmJsonPath, JSON.stringify(film, null, 2));

    const r3 = runVs(['contract', '--film', filmDir, '--shot', 'S06', '--json'], tmp.env);
    assert.equal(r3.status, 0, r3.stderr);
    const c3 = JSON.parse(r3.stdout);
    assert.notEqual(c3.contract_sha256, c1.contract_sha256);
  } finally {
    tmp.cleanup();
  }
});

test('迁入后逐镜拆开五项禁止，伙伴例外限于本镜写明的个体', (t) => {
  const tmp = createTempEnv('vs-contract-legacy-');
  t.after(() => tmp.cleanup());
  const fx = buildLegacyV8Fixture(tmp.root);
  const result = runStep(fx, 'vs.mjs', [
    'adopt', 'rebase', '--project', fx.filmDir, '--character-map', fx.characterMapPath,
    '--board', fx.boardDir, '--reason', '合成契约测试', '--json',
  ]);
  assert.equal(result.status, 0, result.stderr);
  const before = snapshot(fx.filmDir);
  const bans = ['照片质感', '公众人物肖像', '真人照片', '额外伙伴', '外部水印'];
  const partners = { S01: '合成白羽鸟（仅限本镜原位）', S03: '合成微光球（仅限右上角）' };
  for (let i = 1; i <= 43; i++) {
    const shot = 'S' + String(i).padStart(2, '0');
    const { items } = buildShotContract(fx.filmDir, shot);
    const rules = items.filter(item => item.source === 'bible.never.1');
    assert.deepEqual(rules.map(item => item.text), bans, shot);
    assert.equal(new Set(rules.map(item => item.id)).size, 5);
    for (const item of rules) {
      assert.ok(item.id.startsWith('bible.never.1.'));
      assert.equal(item.kind, 'never');
      assert.equal(item.detector, 'vision');
      if (item.text === '额外伙伴' && !partners[shot]) {
        if (items.some(entry => entry.id.startsWith(`shot.${shot}.must.`))) {
          assert.match(item.question, /额外伙伴.*未写明伙伴时不豁免/);
        } else {
          assert.equal(item.question, '画面是否存在以下禁止项：额外伙伴？');
        }
        assert.doesNotMatch(item.question, /合成白羽鸟|合成微光球/);
      } else if (item.text === '额外伙伴') {
        assert.ok(item.question.includes(partners[shot]));
        assert.match(item.question, /之外.*额外伙伴/);
        assert.match(item.question, /新个体.*重复/);
        assert.ok(!item.question.includes(partners[shot === 'S01' ? 'S03' : 'S01']));
      } else {
        assert.equal(item.question, `画面是否存在以下禁止项：${item.text}？`);
      }
    }
  }
  assert.deepEqual(snapshot(fx.filmDir), before);
});

test('片级与角色禁止逐项保留来源，自定义编号不被覆盖，单项与必保项不拆', (t) => {
  const tmp = createTempEnv('vs-contract-bans-');
  t.after(() => tmp.cleanup());
  const dir = join(tmp.root, 'film');
  cpSync(join(FIXTURES_DIR, 'film-sample'), dir, { recursive: true });
  const film = JSON.parse(readFileSync(join(dir, 'film.json'), 'utf8'));
  film.style.never = ['禁止红框、绿框。', '禁止蓝框。'];
  writeFileSync(join(dir, 'film.json'), JSON.stringify(film));
  const single = { id: 'custom.1', kind: 'never', detector: 'vision', text: '边框', question: '是否有边框？' };
  writeFileSync(join(dir, 'bible.json'), JSON.stringify({
    items: [{ id: 'custom', kind: 'never', text: '甲、乙' }, single],
    characters: [{ id: 'A', never: ['黑帽、白帽'], traits: ['红衣、蓝鞋'] }],
  }));
  const { items } = buildShotContract(dir, 'S06');
  const parts = source => items.filter(item => item.source === source).map(item => item.text);
  assert.deepEqual(parts('film.never.1'), ['红框', '绿框']);
  assert.deepEqual(parts('bible.A.never.1'), ['黑帽', '白帽']);
  assert.deepEqual(parts('custom'), ['甲', '乙']);
  assert.deepEqual(items.find(item => item.id === single.id), single);
  assert.equal(items.find(item => item.id === 'film.never.2').question, '画面是否存在以下禁止项：禁止蓝框。？');
  assert.equal(items.find(item => item.id === 'bible.A.1').text, '红衣、蓝鞋');
});

test('本镜必保项无需特定称呼，镜头自定义编号不能覆盖拆项', (t) => {
  const tmp = createTempEnv('vs-contract-shot-');
  t.after(() => tmp.cleanup());
  const dir = join(tmp.root, 'film');
  cpSync(join(FIXTURES_DIR, 'film-sample'), dir, { recursive: true });
  const shots = JSON.parse(readFileSync(join(dir, 'shots.json'), 'utf8'));
  const shot = shots.shots.find(row => row.id === 'S06');
  shot.must_keep = [{ id: 'bible.never.1.1', text: '小鹿只在左侧' }, '小鸟停在枝头'];
  shot.never = [{ id: 'bible.never.1.2', kind: 'never', text: '字幕、标记' }];
  writeFileSync(join(dir, 'shots.json'), JSON.stringify(shots));
  writeFileSync(join(dir, 'bible.json'), JSON.stringify({ never: ['禁止公众人物肖像、出现额外伙伴。'] }));
  const { items } = buildShotContract(dir, shot.id);
  const rules = items.filter(item => item.source === 'bible.never.1');
  assert.deepEqual(rules.map(item => item.text), ['公众人物肖像', '出现额外伙伴']);
  assert.match(rules[1].question, /小鹿只在左侧.*小鸟停在枝头.*之外.*额外伙伴/);
  assert.equal(items.find(item => item.id === 'bible.never.1.2').text, '字幕、标记');
  assert.equal(items.find(item => item.id === 'bible.never.1.1').text, '小鹿只在左侧');
});

test('外形描述按角色合并，考卷与脸部特写验片逐条保留同一份参考图信息', t => {
  const e = setupVisionEnv();
  t.after(e.cleanup);
  const film = join(e.filmDir, 'film.json');
  const bible = join(e.filmDir, 'bible.json');
  const shots = join(e.filmDir, 'shots.json');
  const heroRefAbs = join(e.filmDir, 'refs/hero.png');
  mkdirSync(join(e.filmDir, 'refs'), { recursive: true });
  writePng(heroRefAbs, syntheticScene(19));
  const ref = { file: 'refs/hero.png', sha256: sha256File(heroRefAbs) };
  const hero = { id: 'hero', name: '主角', design: '方下巴' };
  writeFileSync(bible, JSON.stringify({ ...readJson(bible), characters: [hero, { id: 'b', name: '乙', design: '尖耳' }] }));
  writeFileSync(film, JSON.stringify({ ...readJson(film), characters: [
    { ...hero, refs: [ref, { file: 'unsigned.png' }] }, { id: 'c', name: '丙', design: '圆脸' },
  ] }));
  const shotsDoc = readJson(shots);
  shotsDoc.shots[0].characters = ['hero'];
  writeFileSync(shots, JSON.stringify(shotsDoc));
  const designs = buildCharacterSettingItems(e.filmDir).items.filter(i => i.id.endsWith('.design'));
  assert.equal(designs.length, 3);
  for (const [i, expected] of [/主角.*方下巴/, /乙.*尖耳/, /丙.*圆脸/].entries()) {
    assert.equal(designs[i].kind, 'must');
    assert.equal(designs[i].detector, 'vision');
    assert.match(designs[i].text, expected);
  }
  assert.ok(designs[0].text.includes(ref.file) && designs[0].text.includes(ref.sha256));
  assert.doesNotMatch(designs[0].text, /unsigned/);
  const manifest = join(e.libDir, 'data/exam-manifest.json');
  const bank = readJson(manifest);
  const suite = 'likeness-synth-series';
  bank.suites[suite] = {
    ...bank.suites.hands,
    defect: 'character_drift',
    items: bank.suites.hands.items.map(it => ({ ...it, source: { ...it.source, character: 'hero' } })),
  };
  writeFileSync(manifest, JSON.stringify(bank));
  function pack(cmd, args) {
    const r = runVs([cmd, 'pack', '--film', e.filmDir, ...args, '--json'], e.env);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return readJson(join(JSON.parse(r.stdout).pack_dir, 'questions.json'));
  }
  const exam = pack('exam', ['--suite', suite]).character_settings;
  const qc = pack('qc', ['--shot', 'S06', '--attempt', '1', '--kind', 'keyframe']).questions;
  const question = exam.find(q => q.source === designs[0].id).question;
  assert.ok(question.includes('ref-hero-01.png'));
  assert.doesNotMatch(question, /unsigned/);
  const fields = ({ source, kind, question }) => ({ source, kind, question });
  assert.deepEqual(exam.map(fields), qc.filter(q => exam.some(i => i.source === q.source)).map(fields));
});
