// 子 14（PraiseZhu/ai-workspace#341）SC4：程序检查的看图确认题进验片包，两路答过后不再挡成 needs_human。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ASSEMBLE_CHECK_FILE } from '../scripts/lib/assemble.mjs';
import { sha256File } from '../scripts/lib/film.mjs';
import { programVisionQuestions, questionDefectType, synthesizeReport, writePng } from '../scripts/lib/qc-vision.mjs';
import { runVs } from './fixtures/helpers.mjs';
import { generateAudioTrack, generateSmoothClip, skipIfCiMissingFfmpeg } from './fixtures/qc/make-fixtures.mjs';
import { keyPath, perfectVision, readJson, setupVisionEnv, syntheticScene } from './fixtures/vision/make-vision.mjs';

const VERIFIER = 'claude-opus-5-5';
const VERIFIER_B = 'gemini-4-neon';
const TRUSTED_VISION = {
  kind: 'vision',
  status: 'trusted',
  by_route: {
    'video-qc': { status: 'trusted', model_readback: VERIFIER },
    'video-qc-b': { status: 'trusted', model_readback: VERIFIER_B },
  },
};

const REF_STATS_QUESTION = {
  id: 'ref_stats',
  question: '这张和参考帧的亮度冷暖差得明显吗？',
  detail: { avg_luma: 61.2345, target_luma: 142, luma_rel_diff: -0.5688, warmth_rb: 0.8123, target_warmth_rb: 1.09, warmth_rb_diff: -0.2777 },
};

function writeProgram(e, extra = {}) {
  const dir = join(e.filmDir, 'qc', 'S06', 'v1');
  mkdirSync(dir, { recursive: true });
  const program = {
    schema: 1,
    shot: 'S06',
    attempt: 1,
    kind: 'keyframe',
    calibration: 'calibrated',
    uncalibrated: false,
    uncalibrated_items: [],
    pass: true,
    auto_pass: false,
    defects: [],
    suspicious_frames: [],
    vision_questions: [REF_STATS_QUESTION],
    ...extra,
  };
  writeFileSync(join(dir, 'program.json'), JSON.stringify(program, null, 2));
}

function setup({ programFirst = true, program = {}, hero = true } = {}) {
  const e = setupVisionEnv('vs-progvq-', []);
  mkdirSync(join(e.libDir, 'data'), { recursive: true });
  writeFileSync(
    join(e.libDir, 'data', 'trust.json'),
    JSON.stringify({ schema: 1, suites: { hands: TRUSTED_VISION, grain: { kind: 'program', status: 'trusted' }, 'likeness-synth-series': TRUSTED_VISION } }),
  );
  if (hero) writePng(join(e.filmDir, 'refs', 'keyframes', 'S06.png'), syntheticScene(9));
  if (programFirst) writeProgram(e, program);
  const res = runVs(['qc', 'pack', '--film', e.filmDir, '--shot', 'S06', '--attempt', '1', '--kind', 'keyframe', '--json',
    ...(programFirst ? [] : ['--no-program', '模拟先出包的旧片'])], e.env);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const key = readJson(keyPath(e.libDir, 'synth-film', 'S06', 1));
  return { e, key };
}

function record(e, vision, { model = VERIFIER, route = 'video-qc' } = {}) {
  const p = join(e.root, `vision-${Math.random().toString(16).slice(2)}.json`);
  writeFileSync(p, JSON.stringify(vision));
  const res = runVs(['qc', 'record', '--film', e.filmDir, '--shot', 'S06', '--attempt', '1', '--vision', p, '--verifier-model', model, '--route', route, '--json'], e.env);
  assert.equal(res.status, 0, res.stdout || res.stderr);
  return JSON.parse(res.stdout);
}

function report(e) {
  return readJson(join(e.filmDir, 'qc', 'S06', 'v1', 'report.json'));
}

function programQid(key) {
  const q = key.program_questions.find((x) => x.program_question_id === 'ref_stats');
  assert.ok(q, JSON.stringify(key.program_questions));
  return q.question_id;
}

test('SC4 出包：program.json 的 vision_questions 写成题目，题号经 key 追到程序检查；附参考帧，不写数值和倾向', () => {
  const { e, key } = setup();
  try {
    const qid = programQid(key);
    assert.equal(key.question_sources[qid], 'program.vision.ref_stats');
    assert.ok(key.question_ids.includes(qid));
    assert.equal(typeof key.program_sha256, 'string');
    const ref = key.program_questions[0].reference;
    assert.equal(ref.file, 'reference-ref_stats.png');
    assert.equal(ref.source, 'refs/keyframes/S06.png');
    const packDir = join(e.filmDir, 'qc', 'S06', 'v1', 'pack');
    assert.ok(existsSync(join(packDir, 'reference-ref_stats.png')));

    const raw = readFileSync(join(packDir, 'questions.json'), 'utf8');
    const questions = JSON.parse(raw);
    const q = questions.questions.find((x) => x.id === qid);
    assert.equal(q.source, 'program.vision.ref_stats');
    assert.match(q.question, /reference-ref_stats\.png/);
    // 不写测出的数值、容差、程序的判断（标准答案或倾向性提示）
    for (const needle of ['61.2', '142', '0.56', '1.09', '0.27', '差得明显', '程序检查', '程序认为', '容差', '超出', 'luma', 'warmth', 'detail']) {
      assert.ok(!raw.includes(needle), `questions.json 不应出现「${needle}」`);
    }
    assert.ok(!JSON.stringify(questions.items).includes('reference'), '参考图不是条目');
  } finally {
    e.cleanup();
  }
});

test('SC4 两路都答「过」、程序检查没有未校准项：qc report 不因看图题记 needs_human: ["program"]', () => {
  const { e, key } = setup();
  try {
    record(e, perfectVision(key), { model: VERIFIER });
    record(e, perfectVision(key), { model: VERIFIER_B, route: 'video-qc-b' });
    const rep = report(e);
    assert.equal(rep.result, 'pass', JSON.stringify(rep.needs_human_detail));
    assert.ok(!rep.needs_human.includes('program'));
    assert.equal(rep.program_vision_resolved, true);
    assert.deepEqual(rep.program.vision_questions, [{ question: programQid(key), program_question: 'ref_stats' }]);
  } finally {
    e.cleanup();
  }
});

test('SC4 任一路答「不过」：记缺陷（style_drift，带题号），结论 fail', () => {
  const { e, key } = setup();
  try {
    const qid = programQid(key);
    const input = key.items.find((i) => i.source === 'input').id;
    record(e, perfectVision(key), { model: VERIFIER });
    const no = perfectVision(key);
    no.answers = no.answers.map((a) => (a.id === qid ? { id: qid, pass: false, items: [input], note: '整体明显比参考图暗' } : a));
    record(e, no, { model: VERIFIER_B, route: 'video-qc-b' });
    const rep = report(e);
    assert.equal(rep.result, 'fail');
    const d = rep.defects.find((x) => x.question === qid);
    assert.ok(d, JSON.stringify(rep.defects));
    assert.equal(d.type, 'style_drift');
    assert.equal(d.source, 'video-qc-b');
    assert.equal(questionDefectType('program.vision.ref_stats'), 'style_drift');
  } finally {
    e.cleanup();
  }
});

test('SC4 程序检查有未校准项：看图题都答「过」也照旧记 needs_human: ["program"]', () => {
  const { e, key } = setup({ program: { calibration: 'uncalibrated', uncalibrated: true, uncalibrated_items: ['ref_stats'] } });
  try {
    record(e, perfectVision(key), { model: VERIFIER });
    record(e, perfectVision(key), { model: VERIFIER_B, route: 'video-qc-b' });
    const rep = report(e);
    assert.equal(rep.result, 'needs_human');
    assert.ok(rep.needs_human.includes('program'));
    assert.equal(rep.program_vision_resolved, undefined);
  } finally {
    e.cleanup();
  }
});

test('SC4 题没进包（旧包或出包后 program.json 变了）：照旧记 needs_human: ["program"]', () => {
  // 出包时还没有 program.json：包里没有这道题
  const a = setup({ programFirst: false });
  try {
    assert.deepEqual(a.key.program_questions, []);
    writeProgram(a.e);
    record(a.e, perfectVision(a.key), { model: VERIFIER });
    record(a.e, perfectVision(a.key), { model: VERIFIER_B, route: 'video-qc-b' });
    assert.ok(report(a.e).needs_human.includes('program'));
  } finally {
    a.e.cleanup();
  }
  // 出包后重跑程序检查、多了一道题
  const b = setup();
  try {
    writeProgram(b.e, { vision_questions: [REF_STATS_QUESTION, { id: 'other_check', question: '另一道题？' }] });
    record(b.e, perfectVision(b.key), { model: VERIFIER });
    record(b.e, perfectVision(b.key), { model: VERIFIER_B, route: 'video-qc-b' });
    assert.ok(report(b.e).needs_human.includes('program'));
  } finally {
    b.e.cleanup();
  }
  // 程序检查本身判不过（有缺陷）：不由看图题解除
  const c = setup({ program: { pass: false, defects: [{ type: 'event', frames: [3, 4] }] } });
  try {
    record(c.e, perfectVision(c.key), { model: VERIFIER });
    record(c.e, perfectVision(c.key), { model: VERIFIER_B, route: 'video-qc-b' });
    assert.ok(report(c.e).needs_human.includes('program'));
  } finally {
    c.e.cleanup();
  }
});

test('SC4 没有参考帧文件时题面仍中性；只取 id 去重', () => {
  const qs = programVisionQuestions({ vision_questions: [REF_STATS_QUESTION, REF_STATS_QUESTION] });
  assert.equal(qs.length, 1);
  assert.equal(qs[0].source, 'program.vision.ref_stats');
  assert.equal(qs[0].reference, null);
  assert.ok(!/\d/.test(qs[0].question));
  assert.deepEqual(programVisionQuestions({}), []);
});

test('SC5 文档里 ref_stats 手工校准的写法确实生效：节里只放数值和 calibrated，来历写顶层 exam_calibration', async () => {
  const { isItemUncalibrated, loadThresholds } = await import('../scripts/lib/qc-program.mjs');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const lib = mkdtempSync(join(tmpdir(), 'vs-refcal-'));
  try {
    mkdirSync(join(lib, 'data'), { recursive: true });
    const write = (doc) => writeFileSync(join(lib, 'data', 'thresholds.json'), JSON.stringify(doc));
    const env = { ...process.env, VIDEO_STUDIO_LIB_DIR: lib };
    write({
      schema: 1,
      ref_stats: { luma_rel_tolerance: 0.35, warmth_rb_abs_tolerance: 0.1, calibrated: true },
      exam_calibration: { ref_stats: { status: 'manual', by: 'lead', basis: '22 镜实测', source: '决策表', tested_at: '2026-12-18' } },
    });
    let t = loadThresholds({ env });
    assert.equal(t.source, 'library');
    assert.equal(isItemUncalibrated(t.thresholds, t.source, 'ref_stats'), false);
    assert.equal(t.thresholds.ref_stats.luma_rel_tolerance, 0.35);
    // 来历写进节里（非数值键）会被当成坏阈值，判未校准
    write({ schema: 1, ref_stats: { luma_rel_tolerance: 0.35, warmth_rb_abs_tolerance: 0.1, calibrated: true, basis: '22 镜实测' } });
    t = loadThresholds({ env });
    assert.equal(isItemUncalibrated(t.thresholds, t.source, 'ref_stats'), true);
    // 工具默认值仍是未校准
    const d = loadThresholds({ env: { ...process.env, VIDEO_STUDIO_LIB_DIR: join(lib, 'none') } });
    assert.equal(isItemUncalibrated(d.thresholds, d.source, 'ref_stats'), true);
  } finally {
    rmSync(lib, { recursive: true, force: true });
  }
});

test('#406 SC2 整片母版交接包（kind: transition）缺 program.json 但有匹配 assemble-check.json 且看图全过 → pass；单镜头 video 缺 program.json 仍 needs_human', () => {
  const e = setupVisionEnv('vs-406-sc2-pure-');
  try {
    // 准备合成母版文件与可信表（motion trusted）
    mkdirSync(join(e.filmDir, 'edit'), { recursive: true });
    mkdirSync(join(e.libDir, 'data'), { recursive: true });
    writeFileSync(
      join(e.libDir, 'data', 'trust.json'),
      JSON.stringify({
        schema: 1,
        suites: {
          motion: { kind: 'program', status: 'trusted' },
          hands: TRUSTED_VISION,
          grain: { kind: 'program', status: 'trusted' },
          'likeness-synth-series': TRUSTED_VISION,
        },
      }),
    );

    const masterPath = join(e.filmDir, 'edit', 'master.mov');
    writeFileSync(masterPath, Buffer.from('synthetic-master-bytes-v1'));
    const masterSha = sha256File(masterPath);

    // 写匹配当前母版的 edit/assemble-check.json
    const checkPath = join(e.filmDir, 'edit', ASSEMBLE_CHECK_FILE);
    const writeCheck = (overrides = {}) => {
      writeFileSync(
        checkPath,
        JSON.stringify(
          {
            schema: 1,
            type: 'assemble_check',
            pass: true,
            auto_pass: true,
            master: { path: 'edit/master.mov', sha256: masterSha, frames: 48, audio_tracks: 1 },
            cut_points: [{ frame: 24, from_shot: 'S06', to_shot: 'S07' }],
            checks: {
              clips_frame_count: true,
              master_frame_count: true,
              master_audio_tracks: true,
              delivery_audio_tracks: true,
            },
            checked_at: '2026-12-21T00:00:00.000Z',
            ...overrides,
          },
          null,
          2,
        ),
      );
    };
    writeCheck();

    // 构造一个已通过看图验片的 transition 包（无 program.json，使用 S07 无脸部特写、无手）
    const makePackKey = (kind, shotId, attempt, inputFile, inputSha, frames = [23, 24]) => {
      const inputItems = frames.map((frame, idx) => ({
        id: `F${String(idx + 1).padStart(2, '0')}`,
        code: String(1234 + idx),
        source: 'input',
        input_index: 0,
        frame,
        reasons: ['transition'],
        files: [],
      }));
      const canaryId = `F${String(inputItems.length + 1).padStart(2, '0')}`;
      const k = {
        schema: 1,
        type: 'qc',
        pack_id: `pack-${kind}-${attempt}`,
        film: 'synth-film',
        shot: shotId,
        attempt,
        kind,
        stage: 'final',
        required_routes: ['video-qc'],
        pack_dir: `qc/${shotId}/v${attempt}/pack`,
        contract_sha256: '0'.repeat(64),
        inputs: [{ file: inputFile, sha256: inputSha }],
        canary: { item_id: canaryId, suite: 'hands', exam_item: 'hands-01', file_sha256: '1'.repeat(64), defect: 'hands_count' },
        items: [
          ...inputItems,
          { id: canaryId, code: '5678', source: 'canary', canary: { suite: 'hands', defect: 'hands_count' }, files: [] },
        ],
        question_ids: ['Q01'],
        question_sources: { Q01: 'shot.S07.must.1' },
        answer_items: true,
      };
      const kp = keyPath(e.libDir, 'synth-film', shotId, attempt);
      mkdirSync(join(kp, '..'), { recursive: true });
      writeFileSync(kp, JSON.stringify(k, null, 2));
      const aDir = join(e.filmDir, 'qc', shotId, `v${attempt}`);
      mkdirSync(aDir, { recursive: true });
      const vision = perfectVision(k);
      writeFileSync(join(aDir, 'vision-1.json'), JSON.stringify(vision));
      writeFileSync(
        join(aDir, 'vision-records.jsonl'),
        `${JSON.stringify({
          seq: 1,
          route: 'video-qc',
          model_readback: VERIFIER,
          independence: 'readback',
          file: 'vision-1.json',
          sha256: sha256File(join(aDir, 'vision-1.json')),
          pack_id: k.pack_id,
          valid: true,
          reasons: [],
          details: {},
          codes_ok: true,
          canary: 'caught',
          recorded_at: '2026-12-21T00:00:01.000Z',
        })}\n`,
      );
      return k;
    };

    // 1. 整片母版包（kind: transition）缺 program.json，但有匹配 assemble-check.json → pass，needs_human 不含 program
    makePackKey('transition', 'S07', 5, 'edit/master.mov', masterSha);
    const repPass = synthesizeReport({ filmDir: e.filmDir, shotId: 'S07', attempt: 5, env: e.env }).report;
    assert.equal(repPass.result, 'pass', JSON.stringify(repPass));
    assert.ok(!repPass.needs_human.includes('program'));
    assert.equal(repPass.assemble_check?.pass, true);
    assert.equal(repPass.assemble_check?.master_sha256, masterSha);

    // 2. 拼片检查结果的母版指纹对不上 → 仍 needs_human 含 program
    writeCheck({ master: { path: 'edit/master.mov', sha256: 'f'.repeat(64), frames: 48, audio_tracks: 1 } });
    const repMismatch = synthesizeReport({ filmDir: e.filmDir, shotId: 'S07', attempt: 5, env: e.env }).report;
    assert.equal(repMismatch.result, 'needs_human');
    assert.ok(repMismatch.needs_human.includes('program'));

    // 3. 拼片检查文件是软链（指向一份内容完全合法、指纹匹配的检查文件）→ 仍因软链被拒绝，needs_human 含 program
    writeCheck();
    const outsideCheck = join(e.root, 'outside-check.json');
    writeFileSync(outsideCheck, readFileSync(checkPath));
    const symCheckDir = join(e.filmDir, 'edit2');
    mkdirSync(symCheckDir, { recursive: true });
    writeFileSync(join(symCheckDir, 'master.mov'), Buffer.from('synthetic-master-bytes-v1'));
    symlinkSync(outsideCheck, join(symCheckDir, ASSEMBLE_CHECK_FILE));
    makePackKey('transition', 'S07', 6, 'edit2/master.mov', masterSha);
    const repSym = synthesizeReport({ filmDir: e.filmDir, shotId: 'S07', attempt: 6, env: e.env }).report;
    assert.equal(repSym.result, 'needs_human');
    assert.ok(repSym.needs_human.includes('program'));
    assert.ok(repSym.needs_human_detail.some((d) => d.item === 'program' && /软链/.test(d.reason)), JSON.stringify(repSym.needs_human_detail));

    // 3b. P1-1 回归：验片包未覆盖 assemble-check 记录的剪辑点，或只覆盖剪辑点一侧 → needs_human 含 program
    writeCheck({ cut_points: [{ frame: 24, from_shot: 'S06', to_shot: 'S07' }, { frame: 40, from_shot: 'S07', to_shot: 'S08' }] });
    const repUncovered = synthesizeReport({ filmDir: e.filmDir, shotId: 'S07', attempt: 5, env: e.env }).report;
    assert.equal(repUncovered.result, 'needs_human');
    assert.ok(repUncovered.needs_human.includes('program'));
    assert.ok(repUncovered.needs_human_detail.some((d) => /未同时覆盖剪辑点前后两帧|未覆盖剪辑点/.test(d.reason)), JSON.stringify(repUncovered.needs_human_detail));

    writeCheck();
    makePackKey('transition', 'S07', 8, 'edit/master.mov', masterSha, [23]);
    const repOneSide = synthesizeReport({ filmDir: e.filmDir, shotId: 'S07', attempt: 8, env: e.env }).report;
    assert.equal(repOneSide.result, 'needs_human');
    assert.ok(repOneSide.needs_human.includes('program'));

    // 3c. P1-2 回归：出包后替换磁盘上的 master.mov（仍保留旧 assemble-check.json）→ needs_human 含 program
    writeCheck();
    writeFileSync(masterPath, Buffer.from('tampered-master-bytes-v2'));
    const repTampered = synthesizeReport({ filmDir: e.filmDir, shotId: 'S07', attempt: 5, env: e.env }).report;
    assert.equal(repTampered.result, 'needs_human');
    assert.ok(repTampered.needs_human.includes('program'));
    assert.ok(repTampered.needs_human_detail.some((d) => /母版已替换|指纹不一致/.test(d.reason)), JSON.stringify(repTampered.needs_human_detail));
    writeFileSync(masterPath, Buffer.from('synthetic-master-bytes-v1'));

    // 4. 普通单镜头视频包（kind: video）缺 program.json（即便 edit/assemble-check.json 存在且通过）→ 仍不是 pass，needs_human 含 program
    writeCheck();
    const clipPath = join(e.filmDir, 'shots', 'S07', 'clip.mp4');
    mkdirSync(join(e.filmDir, 'shots', 'S07'), { recursive: true });
    writeFileSync(clipPath, Buffer.from('single-shot-video'));
    makePackKey('video', 'S07', 7, 'shots/S07/clip.mp4', sha256File(clipPath));
    const repSingle = synthesizeReport({ filmDir: e.filmDir, shotId: 'S07', attempt: 7, env: e.env }).report;
    assert.notEqual(repSingle.result, 'pass');
    assert.equal(repSingle.result, 'needs_human');
    assert.ok(repSingle.needs_human.includes('program'));
  } finally {
    e.cleanup();
  }
});

test('#406 SC2 端到端：assemble 产出的 assemble-check.json 配合 qc pack --kind transition 与 qc record 得出 pass', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const e = setupVisionEnv('vs-406-sc2-e2e-');
  try {
    mkdirSync(join(e.libDir, 'data'), { recursive: true });
    writeFileSync(
      join(e.libDir, 'data', 'trust.json'),
      JSON.stringify({
        schema: 1,
        suites: {
          motion: { kind: 'program', status: 'trusted' },
          hands: TRUSTED_VISION,
          grain: { kind: 'program', status: 'trusted' },
          'likeness-synth-series': TRUSTED_VISION,
        },
      }),
    );

    const musicPath = generateAudioTrack(join(e.filmDir, 'audio', 'music.wav'), { freqHz: 880, durationSec: 3 });
    const clip1 = generateSmoothClip(join(e.filmDir, 'shots', 'S06', 'video', 'S06.mp4'), { frames: 24, fps: 24, audioFreqHz: null });
    mkdirSync(join(e.filmDir, 'edit'), { recursive: true });
    writeFileSync(
      join(e.filmDir, 'edit', 'edl.json'),
      JSON.stringify({
        schema: 1,
        fps: 24,
        resolution: '320x180',
        audio_track: musicPath,
        clips: [
          { shot: 'S06', file: clip1, expected_frames: 24 },
          { shot: 'S07', type: 'black', expected_frames: 24 },
        ],
      }),
    );
    const aRes = runVs(['assemble', '--film', e.filmDir, '--json'], e.env);
    assert.equal(aRes.status, 0, aRes.stderr || aRes.stdout);
    const assembled = JSON.parse(aRes.stdout);

    // P1-1 回归：--cuts 越界导致 0 帧入包 → qc pack 直接报错 EMPTY_TRANSITION_WINDOW
    const pEmpty = runVs(
      ['qc', 'pack', '--film', e.filmDir, '--shot', 'S07', '--attempt', '9', '--kind', 'transition', '--video', assembled.master.path, '--cuts', '999', '--json'],
      e.env,
    );
    assert.equal(pEmpty.status, 2, pEmpty.stdout);
    assert.equal(JSON.parse(pEmpty.stdout).code, 'EMPTY_TRANSITION_WINDOW');

    // P1-1 第 2 轮回归：真实剪点在 24，传 --cuts 12（只含 0..23 前一镜）或 --cuts 36（只含 24..47 后一镜）→ 均不能 pass，必须 needs_human 含 program
    for (const [att, badCut] of [[10, '12'], [11, '36']]) {
      const pBad = runVs(
        ['qc', 'pack', '--film', e.filmDir, '--shot', 'S07', '--attempt', String(att), '--kind', 'transition', '--video', assembled.master.path, '--cuts', badCut, '--json'],
        e.env,
      );
      assert.equal(pBad.status, 0, pBad.stderr || pBad.stdout);
      const kBad = readJson(keyPath(e.libDir, 'synth-film', 'S07', att));
      const vBadPath = join(e.root, `vision-badcut-${att}.json`);
      writeFileSync(vBadPath, JSON.stringify(perfectVision(kBad)));
      const rBad = runVs(
        ['qc', 'record', '--film', e.filmDir, '--shot', 'S07', '--attempt', String(att), '--vision', vBadPath, '--verifier-model', VERIFIER, '--route', 'video-qc', '--json'],
        e.env,
      );
      assert.equal(rBad.status, 0, rBad.stderr || rBad.stdout);
      const repBad = readJson(join(e.filmDir, 'qc', 'S07', `v${att}`, 'report.json'));
      assert.equal(repBad.result, 'needs_human', `--cuts ${badCut} 不应放行：${JSON.stringify(repBad)}`);
      assert.ok(repBad.needs_human.includes('program'), JSON.stringify(repBad));
    }

    // 真实剪点 --cuts 24（完整覆盖 12..35 前后各 0.5 秒交接窗口）→ pass
    const pRes = runVs(
      ['qc', 'pack', '--film', e.filmDir, '--shot', 'S07', '--attempt', '1', '--kind', 'transition', '--video', assembled.master.path, '--cuts', '24', '--json'],
      e.env,
    );
    assert.equal(pRes.status, 0, pRes.stderr || pRes.stdout);
    const key = readJson(keyPath(e.libDir, 'synth-film', 'S07', 1));
    const vPath = join(e.root, 'vision-transition.json');
    writeFileSync(vPath, JSON.stringify(perfectVision(key)));

    const rRes = runVs(
      ['qc', 'record', '--film', e.filmDir, '--shot', 'S07', '--attempt', '1', '--vision', vPath, '--verifier-model', VERIFIER, '--route', 'video-qc', '--json'],
      e.env,
    );
    assert.equal(rRes.status, 0, rRes.stderr || rRes.stdout);
    const rep = readJson(join(e.filmDir, 'qc', 'S07', 'v1', 'report.json'));
    assert.equal(rep.result, 'pass', JSON.stringify(rep));
    assert.deepEqual(rep.needs_human, []);
    assert.equal(rep.assemble_check?.pass, true);
  } finally {
    e.cleanup();
  }
});
