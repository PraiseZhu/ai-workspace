// 子 14（PraiseZhu/ai-workspace#1120）：程序提示 24 小时主控处置（真缺陷 / 设计动作 / 观察项）
// 覆盖 SC1（三选一处置与重算报告）、SC2（观察项留存与 480P 卡附图）、SC3（主控/帧号/红线校验与不连带解除其他待人工项）、SC4（24 小时超期与 next.jsonl/vs-reconcile 提醒结项）
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { appendOrderRecord } from '../scripts/lib/audit.mjs';
import { prepare } from '../scripts/lib/deliver.mjs';
import { sha256File } from '../scripts/lib/film.mjs';
import { listNextSteps } from '../scripts/lib/next-step.mjs';
import {
  extractProgramPrompts,
  listPendingProgramPrompts,
  PROGRAM_DISPOSITIONS_REL_PATH,
  recordProgramPromptDisposition,
  synthesizeReport,
  writePng,
} from '../scripts/lib/qc-vision.mjs';
import { computeDue } from '../scripts/lib/reconcile-rules.mjs';
import { collectSnapshot } from '../scripts/vs-reconcile.mjs';
import { runVs } from './fixtures/helpers.mjs';
import { generateSmoothClip, skipIfCiMissingFfmpeg } from './fixtures/qc/make-fixtures.mjs';
import { keyPath, perfectVision, readJson, setupVisionEnv, syntheticScene } from './fixtures/vision/make-vision.mjs';

const VERIFIER = 'claude-opus-5-5';
const VERIFIER_B = 'gemini-4-neon';
const DIRECTOR_SESSION = 'dev-m4::lead-session-1120';
const MAKER_SESSION = 'dev-m4::maker-session-1120';

const TRUSTED_VISION = {
  kind: 'vision',
  status: 'trusted',
  by_route: {
    'video-qc': { status: 'trusted', model_readback: VERIFIER },
    'video-qc-b': { status: 'trusted', model_readback: VERIFIER_B },
  },
};

function setupProgramPromptEnv({
  directorSession = DIRECTOR_SESSION,
  shotId = 'S07',
  shotOverrides = {},
  kind = 'keyframe',
  program = {},
  programFirst = true,
  trustOverrides = {},
  extraShots = [],
  includeVideoClip = false,
  beforePack = null,
} = {}) {
  const e = setupVisionEnv('vs-ppd-', []);
  e.env = { ...e.env, CINDY_SESSION_ID: DIRECTOR_SESSION, XDT_SESSION_ID: '', VIDEO_STUDIO_SESSION_ID: '' };
  mkdirSync(join(e.libDir, 'data'), { recursive: true });
  writeFileSync(
    join(e.libDir, 'data', 'trust.json'),
    JSON.stringify({
      schema: 1,
      suites: {
        hands: TRUSTED_VISION,
        grain: { kind: 'program', status: 'trusted' },
        motion: { kind: 'program', status: 'trusted' },
        'likeness-synth-series': TRUSTED_VISION,
        ...trustOverrides,
      },
    }),
  );

  // 设置主控会话与 workers.jsonl（含制作会话角色）
  const filmPath = join(e.filmDir, 'film.json');
  const film = JSON.parse(readFileSync(filmPath, 'utf8'));
  film.status = 'active';
  if (directorSession !== null) {
    film.director_session = directorSession;
  }
  writeFileSync(filmPath, JSON.stringify(film, null, 2));

  const workers = [
    ...(directorSession
      ? [{ type: 'worker', role: 'lead', session_id: directorSession, status: 'active' }]
      : []),
    { type: 'worker', role: 'make', session_id: MAKER_SESSION, status: 'active' },
  ];
  writeFileSync(join(e.filmDir, 'workers.jsonl'), `${workers.map((w) => JSON.stringify(w)).join('\n')}\n`);

  const shotsPath = join(e.filmDir, 'shots.json');
  const shotsDoc = JSON.parse(readFileSync(shotsPath, 'utf8'));
  shotsDoc.shots = shotsDoc.shots.map((s) => (s.id === shotId ? { ...s, ...shotOverrides } : s));
  for (const extra of extraShots) {
    shotsDoc.shots.push(extra);
  }
  writeFileSync(shotsPath, JSON.stringify(shotsDoc, null, 2));

  let videoRel = null;
  let keyframePath = null;
  if (kind === 'video' || includeVideoClip) {
    mkdirSync(join(e.filmDir, 'clips'), { recursive: true });
    videoRel = `clips/${shotId.toLowerCase()}-v1.mp4`;
    generateSmoothClip(join(e.filmDir, videoRel), { frames: 24, width: 160, height: 90, fps: 24 });
  } else {
    keyframePath = join(e.filmDir, 'refs', 'keyframes', `${shotId}.png`);
    writePng(keyframePath, syntheticScene(11));
  }

  const progDir = join(e.filmDir, 'qc', shotId, 'v1');
  mkdirSync(progDir, { recursive: true });
  const programPath = join(progDir, 'program.json');
  const writeProgramFile = (override = {}) => {
    const doc = {
      schema: 1,
      shot: shotId,
      attempt: 1,
      kind,
      calibration: 'calibrated',
      uncalibrated: false,
      uncalibrated_items: [],
      pass: false,
      auto_pass: false,
      defects: [],
      suspicious_frames: [],
      vision_questions: [],
      ...(kind === 'video' ? { input: { file: videoRel, decoded_frames: 24, fps: 24 } } : {}),
      ...program,
      ...override,
    };
    writeFileSync(programPath, JSON.stringify(doc, null, 2));
    return programPath;
  };
  if (beforePack) beforePack(e);
  if (programFirst) writeProgramFile();

  const isDualEndpoint = shotOverrides?.frames === 'first_last';
  const packArgs = [
    'qc', 'pack', '--film', e.filmDir, '--shot', shotId, '--attempt', '1', '--kind', kind, '--json',
    ...(kind === 'keyframe' && isDualEndpoint ? ['--endpoint', 'first'] : []),
    ...(kind === 'video' ? ['--video', join(e.filmDir, videoRel)] : ['--image', keyframePath]),
    ...(programFirst ? [] : ['--no-program', '测试先出包场景']),
  ];
  const packRes = runVs(packArgs, e.env);
  assert.equal(packRes.status, 0, packRes.stderr || packRes.stdout);
  const key = readJson(keyPath(e.libDir, 'synth-film', shotId, 1));

  const recordAllRoutes = ({ at } = {}) => {
    const routes = key.required_routes || ['video-qc'];
    for (const route of routes) {
      const model = route === 'video-qc-b' ? VERIFIER_B : VERIFIER;
      const vp = join(e.root, `vision-${route}-${Math.random().toString(16).slice(2)}.json`);
      writeFileSync(vp, JSON.stringify(perfectVision(key)));
      const recRes = runVs(
        ['qc', 'record', '--film', e.filmDir, '--shot', shotId, '--attempt', '1', '--vision', vp, '--verifier-model', model, '--route', route, '--json'],
        e.env,
      );
      assert.equal(recRes.status, 0, recRes.stderr || recRes.stdout);
    }
    if (at) {
      const repRes = runVs(
        ['qc', 'report', '--film', e.filmDir, '--shot', shotId, '--attempt', '1', '--at', at, '--json'],
        e.env,
      );
      assert.equal(repRes.status, 0, repRes.stderr || repRes.stdout);
      return JSON.parse(repRes.stdout);
    }
    return readJson(join(progDir, 'report.json'));
  };

  return { e, key, shotId, progDir, programPath, videoRel, writeProgramFile, recordAllRoutes };
}

test('SC1: 短时事件 event 与未校准项触发 program 待人工；逐条登记设计动作解除待人工变 pass，真缺陷转 fail，部分处置仍停 needs_human', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const ctx = setupProgramPromptEnv({
    kind: 'video',
    program: {
      defects: [
        { type: 'event', frames: [6, 6], peak_frac: 0.015 },
        { type: 'event', frames: [12, 14], peak_frac: 0.042 },
      ],
      suspicious_frames: [6, 12, 13, 14],
    },
  });
  try {
    const initialRep = ctx.recordAllRoutes({ at: '2027-01-01T00:00:00.000Z' });
    assert.equal(initialRep.result, 'needs_human');
    assert.deepEqual(initialRep.needs_human, ['program']);
    assert.deepEqual(
      initialRep.program_prompts.prompts.map((p) => p.prompt_id),
      ['event:6', 'event:12-14'],
    );

    const progShaBefore = sha256File(ctx.programPath);
    const vision1Path = join(ctx.progDir, 'vision-1.json');
    const vision1ShaBefore = sha256File(vision1Path);

    // 1. 只处置第 1 条提示为「设计动作」→ 重算仍保持 needs_human: ["program"]
    const d1 = runVs(
      [
        'qc', 'dispose', '--film', ctx.e.filmDir, '--shot', 'S07', '--attempt', '1',
        '--prompt', 'event:6', '--disposition', '设计动作', '--frames', '6',
        '--session', DIRECTOR_SESSION, '--reason', '第 6 帧为角色抬头设计动作', '--json',
      ],
      ctx.e.env,
    );
    assert.equal(d1.status, 0, d1.stderr || d1.stdout);
    const d1Json = JSON.parse(d1.stdout);
    assert.equal(d1Json.all_disposed, false);
    assert.deepEqual(d1Json.remaining_prompts, ['event:12-14']);

    const midRep = runVs(
      ['qc', 'report', '--film', ctx.e.filmDir, '--shot', 'S07', '--attempt', '1', '--json'],
      ctx.e.env,
    );
    assert.equal(midRep.status, 0, midRep.stderr || midRep.stdout);
    const midJson = JSON.parse(midRep.stdout);
    assert.equal(midJson.result, 'needs_human');
    assert.deepEqual(midJson.needs_human, ['program']);
    assert.deepEqual(midJson.needs_human_detail[0].pending_prompts, ['event:12-14']);

    // 2. 处置第 2 条提示也为「设计动作」→ 重算解除 program 待人工并变 pass
    const d2 = runVs(
      [
        'qc', 'dispose', '--film', ctx.e.filmDir, '--shot', 'S07', '--attempt', '1',
        '--prompt', 'event:12-14', '--disposition', 'intentional_motion', '--frames', '12,13,14',
        '--session', DIRECTOR_SESSION, '--reason', '第 12-14 帧为约定转头动作', '--json',
      ],
      ctx.e.env,
    );
    assert.equal(d2.status, 0, d2.stderr || d2.stdout);
    assert.equal(JSON.parse(d2.stdout).all_disposed, true);

    const passRepRes = runVs(
      ['qc', 'report', '--film', ctx.e.filmDir, '--shot', 'S07', '--attempt', '1', '--json'],
      ctx.e.env,
    );
    assert.equal(passRepRes.status, 0, passRepRes.stderr || passRepRes.stdout);
    const passRep = JSON.parse(passRepRes.stdout);
    assert.equal(passRep.result, 'pass', JSON.stringify(passRep));
    assert.deepEqual(passRep.needs_human, []);
    assert.equal(passRep.program_prompts_resolved, true);
    assert.equal(passRep.program_prompt_dispositions.length, 2);

    // 3. 任一条改登记为「真缺陷」→ 重算记入 defects 且变为 fail
    const dFail = runVs(
      [
        'qc', 'dispose', '--film', ctx.e.filmDir, '--shot', 'S07', '--attempt', '1',
        '--prompt', 'event:12-14', '--disposition', '真缺陷', '--frames', '13',
        '--session', DIRECTOR_SESSION, '--reason', '第 13 帧肢体穿模变形', '--json',
      ],
      ctx.e.env,
    );
    assert.equal(dFail.status, 0, dFail.stderr || dFail.stdout);

    const failRepRes = runVs(
      ['qc', 'report', '--film', ctx.e.filmDir, '--shot', 'S07', '--attempt', '1', '--json'],
      ctx.e.env,
    );
    assert.equal(failRepRes.status, 0, failRepRes.stderr || failRepRes.stdout);
    const failRep = JSON.parse(failRepRes.stdout);
    assert.equal(failRep.result, 'fail');
    assert.ok(
      failRep.defects.some((d) => d.source === 'program_disposition' && d.prompt_id === 'event:12-14' && d.frame === 13),
      JSON.stringify(failRep.defects),
    );
    // 原 program.json 与 vision 答卷文件均未被修改
    assert.equal(sha256File(ctx.programPath), progShaBefore);
    assert.equal(sha256File(vision1Path), vision1ShaBefore);
  } finally {
    ctx.e.cleanup();
  }

  // 4. 未校准检查项（uncalibrated_items）触发 program 待人工，主控登记「设计动作」后解除待人工变 pass
  const uncalCtx = setupProgramPromptEnv({
    kind: 'keyframe',
    program: {
      pass: true,
      auto_pass: false,
      calibration: 'uncalibrated',
      uncalibrated: true,
      uncalibrated_items: ['grain'],
      defects: [],
      suspicious_frames: [],
    },
  });
  try {
    const rep0 = uncalCtx.recordAllRoutes();
    assert.equal(rep0.result, 'needs_human');
    assert.deepEqual(rep0.needs_human, ['program']);
    assert.deepEqual(rep0.program_prompts.prompts.map((p) => p.prompt_id), ['uncalibrated:grain']);

    const dispRes = runVs(
      [
        'qc', 'dispose', '--film', uncalCtx.e.filmDir, '--shot', 'S07', '--attempt', '1',
        '--disposition', '设计动作', '--frames', '0',
        '--session', DIRECTOR_SESSION, '--reason', '第 0 帧胶片颗粒符合暗场设计', '--json',
      ],
      uncalCtx.e.env,
    );
    assert.equal(dispRes.status, 0, dispRes.stderr || dispRes.stdout);
    const rep1 = JSON.parse(
      runVs(['qc', 'report', '--film', uncalCtx.e.filmDir, '--shot', 'S07', '--attempt', '1', '--json'], uncalCtx.e.env).stdout,
    );
    assert.equal(rep1.result, 'pass');
    assert.deepEqual(rep1.needs_human, []);
  } finally {
    uncalCtx.e.cleanup();
  }
});

test('SC2: 程序提示登记为观察项后解除 program 无限期待人工，保留处置与观察项记录且不改原文件，全片 480P 确认卡附镜号、依据帧号、图路径与 SHA-256', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const ctx = setupProgramPromptEnv({
    kind: 'video',
    program: {
      defects: [{ type: 'event', frames: [10, 12], peak_frac: 0.025 }],
      suspicious_frames: [10, 11, 12],
    },
  });
  try {
    const initialRep = ctx.recordAllRoutes({ at: '2027-01-01T00:00:00.000Z' });
    assert.equal(initialRep.result, 'needs_human');
    assert.deepEqual(initialRep.needs_human, ['program']);

    const progShaBefore = sha256File(ctx.programPath);
    const vision1Path = join(ctx.progDir, 'vision-1.json');
    const vision1ShaBefore = sha256File(vision1Path);

    // 准备全片 480P 确认卡所需的草稿订单与收取记录（含 S07）
    const shotsPath = join(ctx.e.filmDir, 'shots.json');
    const shotsDoc = JSON.parse(readFileSync(shotsPath, 'utf8'));
    shotsDoc.shots = [
      { ...shotsDoc.shots.find((s) => s.id === 'S07'), segment: '1', version: 1, mode: 'A', start_sec: 0, end_sec: 1, duration_sec: 1 },
    ];
    writeFileSync(shotsPath, JSON.stringify(shotsDoc, null, 2));
    const clipSha = sha256File(join(ctx.e.filmDir, ctx.videoRel));
    const now = Date.now();
    appendOrderRecord(ctx.e.filmDir, {
      type: 'order',
      phase: 'draft',
      step: 'video',
      service: 'mivo',
      video_model: 'minimax-h3',
      shot: 'S07',
      segment: '1',
      version: 1,
      order_id: 'draft-s07-1',
      owner: MAKER_SESSION,
      duration_sec: 1,
      input_sha: 'in-s07',
      created_at: new Date(now - 5000).toISOString(),
    });
    appendOrderRecord(ctx.e.filmDir, {
      type: 'collect',
      order_id: 'draft-s07-1',
      shot: 'S07',
      platform_order_id: 'plat-s07-1',
      files: [{ path: ctx.videoRel, sha256: clipSha }],
      created_at: new Date(now - 4000).toISOString(),
    });

    const messages = [{ role: 'user', sender: 'praise', private: true, device: 'mac-main', platform: 'mac' }];
    const baselinePlan = prepare(ctx.e.filmDir, { user: 'praise', messages, film_wide: true }, ctx.e.env);
    const baselineButtons = baselinePlan.card.buttons;
    const baselineTitle = baselinePlan.card.title;
    assert.equal(Object.hasOwn(baselinePlan, 'observations'), false);

    // 显式附证据图并登记为「观察项」
    const evidenceRel = 'qc/S07/v1/pack/page-01.png';
    assert.ok(existsSync(join(ctx.e.filmDir, evidenceRel)), '验片包页图应存在');
    const evidenceSha = sha256File(join(ctx.e.filmDir, evidenceRel)).toLowerCase();

    const dispRes = runVs(
      [
        'qc', 'dispose', '--film', ctx.e.filmDir, '--shot', 'S07', '--attempt', '1',
        '--prompt', 'event:10-12', '--disposition', '观察项', '--frames', '10,12',
        '--crop', evidenceRel,
        '--session', DIRECTOR_SESSION, '--reason', '第 10-12 帧轻微衣角抖动，进 480P 确认卡请本人一并看', '--json',
      ],
      ctx.e.env,
    );
    assert.equal(dispRes.status, 0, dispRes.stderr || dispRes.stdout);

    const repRes = runVs(
      ['qc', 'report', '--film', ctx.e.filmDir, '--shot', 'S07', '--attempt', '1', '--json'],
      ctx.e.env,
    );
    assert.equal(repRes.status, 0, repRes.stderr || repRes.stdout);
    const rep = JSON.parse(repRes.stdout);
    assert.equal(rep.result, 'pass');
    assert.deepEqual(rep.needs_human, []);
    assert.equal(rep.program_prompts_resolved, true);
    assert.equal(rep.program_prompt_observations.length, 1);
    assert.deepEqual(rep.program_prompt_observations[0].evidence_frames, [10, 12]);
    assert.deepEqual(rep.program_prompt_observations[0].crops, [{ path: evidenceRel, sha256: evidenceSha }]);

    // 原 program.json 与 vision 答卷文件均未被改写
    assert.equal(sha256File(ctx.programPath), progShaBefore);
    assert.equal(sha256File(vision1Path), vision1ShaBefore);
    assert.ok(existsSync(join(ctx.e.filmDir, PROGRAM_DISPOSITIONS_REL_PATH)));

    // 全片 480P 确认卡准备结果附该观察项的镜号、依据帧号、图路径与 SHA-256，版式与按钮不变
    const cardPlan = prepare(ctx.e.filmDir, { user: 'praise', messages, film_wide: true }, ctx.e.env);
    assert.equal(cardPlan.card.title, baselineTitle);
    assert.deepEqual(cardPlan.card.buttons, baselineButtons);
    assert.equal(cardPlan.observations.length, 1);
    assert.deepEqual(cardPlan.card.observations, cardPlan.observations);
    const obs = cardPlan.observations[0];
    assert.equal(obs.source, 'program_prompt');
    assert.equal(obs.shot, 'S07');
    assert.equal(obs.prompt_id, 'event:10-12');
    assert.deepEqual(obs.evidence_frames, [10, 12]);
    assert.deepEqual(obs.crops, [{ path: evidenceRel, sha256: evidenceSha }]);
    assert.ok(cardPlan.card.images.some((p) => p.endsWith('page-01.png')));
    assert.match(cardPlan.cindy_ui, /"id":"references"/);

    // 同一来源的待人工报告才取代旧裁图，其他来源不影响原观察项。
    assert.ok(rep.inputs?.[0]?.sha256);
    const nextDir = join(ctx.e.filmDir, 'qc', 'S07', 'v2');
    mkdirSync(nextDir, { recursive: true });
    const nextReport = { kind: 'video', result: 'needs_human', needs_human: ['hands'] };
    writeFileSync(join(nextDir, 'report.json'), JSON.stringify({ ...nextReport, inputs: [{ sha256: 'a'.repeat(64) }] }));
    const other = prepare(ctx.e.filmDir, { user: 'praise', messages, film_wide: true }, ctx.e.env);
    assert.deepEqual(other.observations, cardPlan.observations);
    writeFileSync(join(nextDir, 'report.json'), JSON.stringify({ ...nextReport, inputs: rep.inputs }));
    const updated = prepare(ctx.e.filmDir, { user: 'praise', messages, film_wide: true }, ctx.e.env);
    assert.equal(Object.hasOwn(updated, 'observations'), false);
    assert.ok(!updated.card.images?.some((p) => p.endsWith('page-01.png')));

    appendOrderRecord(ctx.e.filmDir, {
      type: 'quarantine', order_id: 'source-s07', variant_shas: [rep.inputs[0].sha256], reason: '来源已隔离',
    });
    writeFileSync(join(nextDir, 'report.json'), JSON.stringify({ ...nextReport, final_review_required: true }));
    assert.throws(
      () => prepare(ctx.e.filmDir, { user: 'praise', messages, film_wide: true }, ctx.e.env),
      err => err.ruleCode === 'QUARANTINED_IMAGE' || err.code === 'QUARANTINED_IMAGE',
    );
  } finally {
    ctx.e.cleanup();
  }
});

test('SC3: 处置校验与红线（非主控/非法选值/缺帧号/缺 program/双端先出包/指纹变更/非 event 缺陷/不连带解除其他待人工项）', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;

  // 1. 制作会话/非主控、非法选值、缺/非法帧号、越界帧号一律拒绝
  const base = setupProgramPromptEnv({
    kind: 'video',
    program: {
      defects: [{ type: 'event', frames: [4, 5], peak_frac: 0.02 }],
      suspicious_frames: [4, 5],
    },
  });
  try {
    base.recordAllRoutes();

    // 制作会话被拒
    const makerTry = runVs(
      [
        'qc', 'dispose', '--film', base.e.filmDir, '--shot', 'S07', '--attempt', '1',
        '--prompt', 'event:4-5', '--disposition', '设计动作', '--frames', '4',
        '--session', MAKER_SESSION, '--reason', '制作会话尝试登记', '--json',
      ],
      base.e.env,
    );
    assert.notEqual(makerTry.status, 0);
    assert.match(makerTry.stdout + makerTry.stderr, /DISPOSITION_DIRECTOR_ONLY/);

    // 声明的主控与实际调用会话必须分别校验，拒绝时不落账。
    for (const caller of [MAKER_SESSION, '']) {
      const result = runVs([
        'qc', 'dispose', '--film', base.e.filmDir, '--shot', 'S07', '--attempt', '1',
        '--prompt', 'event:4-5', '--disposition', '设计动作', '--frames', '4',
        '--session', DIRECTOR_SESSION, '--reason', '核对实际调用会话', '--json',
      ], { ...base.e.env, CINDY_SESSION_ID: caller });
      assert.notEqual(result.status, 0);
      assert.match(result.stdout + result.stderr, /DISPOSITION_DIRECTOR_ONLY/);
      assert.equal(existsSync(join(base.e.filmDir, PROGRAM_DISPOSITIONS_REL_PATH)), false);
    }

    // 非法选值被拒
    const badChoice = runVs(
      [
        'qc', 'dispose', '--film', base.e.filmDir, '--shot', 'S07', '--attempt', '1',
        '--prompt', 'event:4-5', '--disposition', '忽略通过', '--frames', '4',
        '--session', DIRECTOR_SESSION, '--reason', '非法处置值', '--json',
      ],
      base.e.env,
    );
    assert.notEqual(badChoice.status, 0);
    assert.match(badChoice.stdout + badChoice.stderr, /INVALID_DISPOSITION/);

    // 缺少帧号被拒
    const missingFrames = runVs(
      [
        'qc', 'dispose', '--film', base.e.filmDir, '--shot', 'S07', '--attempt', '1',
        '--prompt', 'event:4-5', '--disposition', '设计动作',
        '--session', DIRECTOR_SESSION, '--reason', '缺少依据帧号', '--json',
      ],
      base.e.env,
    );
    assert.notEqual(missingFrames.status, 0);
    assert.match(missingFrames.stdout + missingFrames.stderr, /INVALID_EVIDENCE_FRAMES/);

    // 负数或越界帧号被拒
    for (const badFrame of ['-1', 'abc', '999']) {
      const badF = runVs(
        [
          'qc', 'dispose', '--film', base.e.filmDir, '--shot', 'S07', '--attempt', '1',
          '--prompt', 'event:4-5', '--disposition', '设计动作', '--frames', badFrame,
          '--session', DIRECTOR_SESSION, '--reason', '非法帧号', '--json',
        ],
        base.e.env,
      );
      assert.notEqual(badF.status, 0, `frame=${badFrame} 应被拒绝`);
      assert.match(badF.stdout + badF.stderr, /INVALID_EVIDENCE_FRAMES/);
    }

    // 2. 出包后 program.json 指纹变化：登记被拒，即使已提前登记也会因指纹变更失效、重算仍不放行
    const validDisp = runVs(
      [
        'qc', 'dispose', '--film', base.e.filmDir, '--shot', 'S07', '--attempt', '1',
        '--prompt', 'event:4-5', '--disposition', '设计动作', '--frames', '4',
        '--session', DIRECTOR_SESSION, '--reason', '变化前登记', '--json',
      ],
      base.e.env,
    );
    assert.equal(validDisp.status, 0, validDisp.stderr || validDisp.stdout);
    base.writeProgramFile({
      defects: [{ type: 'event', frames: [4, 5], peak_frac: 0.099 }],
      suspicious_frames: [4, 5],
    });
    const afterChangeDisp = runVs(
      [
        'qc', 'dispose', '--film', base.e.filmDir, '--shot', 'S07', '--attempt', '1',
        '--prompt', 'event:4-5', '--disposition', '设计动作', '--frames', '4',
        '--session', DIRECTOR_SESSION, '--reason', '篡改后重登', '--json',
      ],
      base.e.env,
    );
    assert.notEqual(afterChangeDisp.status, 0);
    assert.match(afterChangeDisp.stdout + afterChangeDisp.stderr, /PROGRAM_CHANGED/);
    const afterChangeRep = JSON.parse(
      runVs(['qc', 'report', '--film', base.e.filmDir, '--shot', 'S07', '--attempt', '1', '--json'], base.e.env).stdout,
    );
    assert.equal(afterChangeRep.result, 'needs_human');
    assert.ok(afterChangeRep.needs_human.includes('program'));
  } finally {
    base.e.cleanup();
  }

  // 3. 缺 program.json：拒绝登记，重算仍不放行
  const missingProg = setupProgramPromptEnv({ kind: 'keyframe', programFirst: false });
  try {
    missingProg.recordAllRoutes();
    const res = runVs(
      [
        'qc', 'dispose', '--film', missingProg.e.filmDir, '--shot', 'S07', '--attempt', '1',
        '--disposition', '设计动作', '--frames', '0',
        '--session', DIRECTOR_SESSION, '--reason', '无 program.json 企图放行', '--json',
      ],
      missingProg.e.env,
    );
    assert.notEqual(res.status, 0);
    assert.match(res.stdout + res.stderr, /PROGRAM_MISSING/);
    const rep = JSON.parse(
      runVs(['qc', 'report', '--film', missingProg.e.filmDir, '--shot', 'S07', '--attempt', '1', '--json'], missingProg.e.env).stdout,
    );
    assert.equal(rep.result, 'needs_human');
    assert.ok(rep.needs_human.includes('program'));
  } finally {
    missingProg.e.cleanup();
  }

  // 4. 双端先出包未核对：后补 program.json 仍拒绝登记且不放行
  const dualNoProg = setupProgramPromptEnv({
    kind: 'keyframe',
    programFirst: false,
    shotOverrides: {
      frames: 'first_last',
      targets: { hero_image: 'v1/board/first.png', last_image: 'v1/board/last.png' },
    },
    beforePack: (e) => {
      mkdirSync(join(e.filmDir, 'v1', 'board'), { recursive: true });
      const firstRef = join(e.filmDir, 'v1', 'board', 'first.png');
      const lastRef = join(e.filmDir, 'v1', 'board', 'last.png');
      writePng(firstRef, syntheticScene(11));
      writePng(lastRef, syntheticScene(19));
      const approvedPath = join(e.filmDir, 'v1', 'approved.json');
      writeFileSync(
        approvedPath,
        JSON.stringify({
          frames: {
            data: [
              {
                id: 'S07',
                images: [
                  { file: 'first.png', sha256: sha256File(firstRef) },
                  { file: 'last.png', sha256: sha256File(lastRef) },
                ],
              },
            ],
          },
        }),
      );
      writeFileSync(
        join(e.filmDir, 'legacy-migration.json'),
        JSON.stringify({ sources: { board: { approved_sha256: sha256File(approvedPath) } } }),
      );
    },
  });
  try {
    dualNoProg.writeProgramFile({
      pass: true,
      auto_pass: false,
      uncalibrated: true,
      uncalibrated_items: ['grain'],
    });
    dualNoProg.recordAllRoutes();
    const res = runVs(
      [
        'qc', 'dispose', '--film', dualNoProg.e.filmDir, '--shot', 'S07', '--attempt', '1',
        '--disposition', '设计动作', '--frames', '0',
        '--session', DIRECTOR_SESSION, '--reason', '双端先出包后企图跳过核对', '--json',
      ],
      dualNoProg.e.env,
    );
    assert.notEqual(res.status, 0);
    assert.match(res.stdout + res.stderr, /PROGRAM_DUAL_END_UNVERIFIED/);
    const rep = JSON.parse(
      runVs(['qc', 'report', '--film', dualNoProg.e.filmDir, '--shot', 'S07', '--attempt', '1', '--json'], dualNoProg.e.env).stdout,
    );
    assert.equal(rep.result, 'needs_human');
    assert.ok(rep.needs_human.includes('program'));
  } finally {
    dualNoProg.e.cleanup();
  }

  // 5. 非 event 程序缺陷（flash / jump / cut / spike / av / spec / grain）：全部拒登且重算保持 fail
  for (const defectType of ['flash', 'jump', 'cut', 'spike', 'av', 'spec', 'grain']) {
    const nonEvent = setupProgramPromptEnv({
      kind: 'video',
      program: {
        pass: false,
        auto_pass: false,
        defects: [
          { type: defectType, frame: 5 },
          { type: 'event', frames: [10, 11], peak_frac: 0.02 },
        ],
        suspicious_frames: [5, 10, 11],
      },
    });
    try {
      nonEvent.recordAllRoutes();
      const res = runVs(
        [
          'qc', 'dispose', '--film', nonEvent.e.filmDir, '--shot', 'S07', '--attempt', '1',
          '--prompt', 'event:10-11', '--disposition', '设计动作', '--frames', '10',
          '--session', DIRECTOR_SESSION, '--reason', `企图绕过 ${defectType}`, '--json',
        ],
        nonEvent.e.env,
      );
      assert.notEqual(res.status, 0, `${defectType} 应拒绝登记`);
      assert.match(res.stdout + res.stderr, /PROGRAM_DEFECT_NON_EVENT/);
      const rep = JSON.parse(
        runVs(['qc', 'report', '--film', nonEvent.e.filmDir, '--shot', 'S07', '--attempt', '1', '--json'], nonEvent.e.env).stdout,
      );
      assert.equal(rep.result, 'fail', `${defectType} 必须保持 fail`);
    } finally {
      nonEvent.e.cleanup();
    }
  }

  // 6. 同时存在其他待人工项（hands、dialogue、same_verifier、likeness-*）：解除 program 后其余项绝不被连带解除
  const multiNh = setupProgramPromptEnv({
    shotId: 'S06',
    kind: 'video',
    shotOverrides: {
      face_closeup: true,
      hands_visible: true,
      lines: [{ speaker: '主角色', text: '测试台词', start: 0, end: 1 }],
    },
    trustOverrides: {
      hands: { kind: 'vision', status: 'untrusted' },
      'likeness-synth-series': { kind: 'vision', status: 'untrusted' },
    },
    program: {
      defects: [{ type: 'event', frames: [8, 9], peak_frac: 0.02 }],
      suspicious_frames: [8, 9],
    },
  });
  try {
    // 两路使用同一模型触发 same_verifier
    for (const route of ['video-qc', 'video-qc-b']) {
      const vp = join(multiNh.e.root, `vision-same-${route}.json`);
      writeFileSync(vp, JSON.stringify(perfectVision(multiNh.key)));
      const recRes = runVs(
        ['qc', 'record', '--film', multiNh.e.filmDir, '--shot', 'S06', '--attempt', '1', '--vision', vp, '--verifier-model', VERIFIER, '--route', route, '--json'],
        multiNh.e.env,
      );
      assert.equal(recRes.status, 0, recRes.stderr || recRes.stdout);
    }
    const repBefore = readJson(join(multiNh.progDir, 'report.json'));
    assert.equal(repBefore.result, 'needs_human');
    for (const item of ['program', 'hands', 'dialogue', 'same_verifier', 'likeness-synth-series']) {
      assert.ok(repBefore.needs_human.includes(item), `初始应包含 ${item}: ${JSON.stringify(repBefore.needs_human)}`);
    }

    const dispRes = runVs(
      [
        'qc', 'dispose', '--film', multiNh.e.filmDir, '--shot', 'S06', '--attempt', '1',
        '--prompt', 'event:8-9', '--disposition', '设计动作', '--frames', '8',
        '--session', DIRECTOR_SESSION, '--reason', '程序事件为设计动作', '--json',
      ],
      multiNh.e.env,
    );
    assert.equal(dispRes.status, 0, dispRes.stderr || dispRes.stdout);

    const repAfter = JSON.parse(
      runVs(['qc', 'report', '--film', multiNh.e.filmDir, '--shot', 'S06', '--attempt', '1', '--json'], multiNh.e.env).stdout,
    );
    assert.equal(repAfter.result, 'needs_human');
    assert.equal(repAfter.needs_human.includes('program'), false, 'program 应解除');
    for (const item of ['hands', 'dialogue', 'same_verifier', 'likeness-synth-series']) {
      assert.ok(repAfter.needs_human.includes(item), `${item} 绝不能被连带解除: ${JSON.stringify(repAfter.needs_human)}`);
    }
  } finally {
    multiNh.e.cleanup();
  }

  // 7. 同时存在 route_drift：解除 program 后 route_drift 仍保留
  const driftCtx = setupProgramPromptEnv({
    kind: 'video',
    program: {
      defects: [{ type: 'event', frames: [6, 7], peak_frac: 0.02 }],
      suspicious_frames: [6, 7],
    },
  });
  try {
    const clipSha = sha256File(join(driftCtx.e.filmDir, driftCtx.videoRel));
    appendOrderRecord(driftCtx.e.filmDir, {
      type: 'order',
      order_id: 'ord-drift-1',
      shot: 'S07',
      step: 'video',
      service: 'mivo',
      route_drift: true,
      created_at: new Date().toISOString(),
    });
    appendOrderRecord(driftCtx.e.filmDir, {
      type: 'collect',
      source: 'collect',
      order_id: 'ord-drift-1',
      shot: 'S07',
      step: 'video',
      route_drift: true,
      path: driftCtx.videoRel,
      sha256: clipSha,
      created_at: new Date().toISOString(),
    });
    const repBefore = driftCtx.recordAllRoutes();
    assert.ok(repBefore.needs_human.includes('program'));
    assert.ok(repBefore.needs_human.includes('route_drift'));

    const dispRes = runVs(
      [
        'qc', 'dispose', '--film', driftCtx.e.filmDir, '--shot', 'S07', '--attempt', '1',
        '--prompt', 'event:6-7', '--disposition', '设计动作', '--frames', '6',
        '--session', DIRECTOR_SESSION, '--reason', '程序事件为设计动作', '--json',
      ],
      driftCtx.e.env,
    );
    assert.equal(dispRes.status, 0, dispRes.stderr || dispRes.stdout);
    const repAfter = JSON.parse(
      runVs(['qc', 'report', '--film', driftCtx.e.filmDir, '--shot', 'S07', '--attempt', '1', '--json'], driftCtx.e.env).stdout,
    );
    assert.equal(repAfter.result, 'needs_human');
    assert.equal(repAfter.needs_human.includes('program'), false);
    assert.ok(repAfter.needs_human.includes('route_drift'), 'route_drift 不得被连带解除');
  } finally {
    driftCtx.e.cleanup();
  }

  // 8. 连续 2 份无效卷（含 canary 漏检触发 vision_report）：程序提示处置不解除 vision_report
  const vrCtx = setupProgramPromptEnv({
    kind: 'video',
    program: {
      defects: [{ type: 'event', frames: [6, 7], peak_frac: 0.02 }],
      suspicious_frames: [6, 7],
    },
  });
  try {
    for (let i = 0; i < 2; i += 1) {
      const bad = perfectVision(vrCtx.key);
      // 漏报对照图缺陷触发 CANARY_MISSED
      bad.items = bad.items.map((it) => ({ ...it, pass: true, defects: [] }));
      const vp = join(vrCtx.e.root, `bad-vision-${i}.json`);
      writeFileSync(vp, JSON.stringify(bad));
      const recRes = runVs(
        ['qc', 'record', '--film', vrCtx.e.filmDir, '--shot', 'S07', '--attempt', '1', '--vision', vp, '--verifier-model', VERIFIER, '--route', 'video-qc', '--json'],
        vrCtx.e.env,
      );
      assert.equal(recRes.status, 2);
    }
    const repBefore = readJson(join(vrCtx.progDir, 'report.json'));
    assert.equal(repBefore.result, 'needs_human');
    assert.ok(repBefore.needs_human.includes('vision_report'));

    const dispRes = runVs(
      [
        'qc', 'dispose', '--film', vrCtx.e.filmDir, '--shot', 'S07', '--attempt', '1',
        '--prompt', 'event:6-7', '--disposition', '设计动作', '--frames', '6',
        '--session', DIRECTOR_SESSION, '--reason', '即使先处置程序提示也不能解除 vision_report', '--json',
      ],
      vrCtx.e.env,
    );
    assert.equal(dispRes.status, 0, dispRes.stderr || dispRes.stdout);
    const repAfter = JSON.parse(
      runVs(['qc', 'report', '--film', vrCtx.e.filmDir, '--shot', 'S07', '--attempt', '1', '--json'], vrCtx.e.env).stdout,
    );
    assert.equal(repAfter.result, 'needs_human');
    assert.ok(repAfter.needs_human.includes('vision_report'), 'vision_report 不得被连带解除');
  } finally {
    vrCtx.e.cleanup();
  }
});

test('SC4: 24 小时时限与提醒（未超 24h 不报超期、满 24h 查出超期；next.jsonl + vs-reconcile 24h 命中主控叫醒；全部处置后自动结项不再触发）', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const ctx = setupProgramPromptEnv({
    kind: 'video',
    program: {
      defects: [
        { type: 'event', frames: [4, 4], peak_frac: 0.012 },
        { type: 'event', frames: [15, 16], peak_frac: 0.031 },
      ],
      suspicious_frames: [4, 15, 16],
    },
  });
  try {
    const rep0 = ctx.recordAllRoutes();
    assert.equal(rep0.result, 'needs_human');
    const detectedMs = Date.parse(rep0.program_prompts.detected_at);
    assert.ok(Number.isFinite(detectedMs));
    const t0 = new Date(detectedMs).toISOString();
    const tBefore24h = new Date(detectedMs + 24 * 3600 * 1000 - 1000).toISOString();
    const tAt24h = new Date(detectedMs + 24 * 3600 * 1000).toISOString();
    const tMid = new Date(detectedMs + 12 * 3600 * 1000).toISOString();
    const tAfter24h = new Date(detectedMs + 25 * 3600 * 1000).toISOString();
    assert.equal(rep0.program_prompts.due_at, tAt24h);

    // 1. next.jsonl 已写入一条指向主控的 24 小时到期提醒
    const openSteps = listNextSteps(ctx.e.filmDir);
    const reminder = openSteps.find((s) => s.step === '处置程序提示');
    assert.ok(reminder, `next.jsonl 应生成主控到期提醒: ${JSON.stringify(openSteps)}`);
    assert.equal(reminder.owner, DIRECTOR_SESSION);
    assert.equal(reminder.due_at, tAt24h);

    // 2. 未超 24 小时：qc prompts --overdue 返回空，vs-reconcile 不触发 next_step_due
    const qBefore = JSON.parse(
      runVs(['qc', 'prompts', '--film', ctx.e.filmDir, '--at', tBefore24h, '--json'], ctx.e.env).stdout,
    );
    assert.equal(qBefore.pending_count, 2);
    assert.equal(qBefore.overdue_count, 0);
    const qBeforeOverdue = JSON.parse(
      runVs(['qc', 'prompts', '--film', ctx.e.filmDir, '--overdue', '--at', tBefore24h, '--json'], ctx.e.env).stdout,
    );
    assert.equal(qBeforeOverdue.items.length, 0);

    const snapBefore = collectSnapshot({ films: [ctx.e.filmDir], diskFreeGb: () => 50 });
    const dueBefore = computeDue(snapBefore, { at: tBefore24h });
    assert.equal(
      dueBefore.due.some((a) => a.rule === 'next_step_due' && a.details?.step === '处置程序提示'),
      false,
      '未满 24 小时不应触发对账提醒',
    );

    // 3. 满 24 小时：qc prompts --overdue 查出 2 条超期，vs-reconcile 命中主控叫醒
    const qAt = JSON.parse(
      runVs(['qc', 'prompts', '--film', ctx.e.filmDir, '--overdue', '--at', tAt24h, '--json'], ctx.e.env).stdout,
    );
    assert.equal(qAt.pending_count, 2);
    assert.equal(qAt.overdue_count, 2);
    assert.deepEqual(qAt.items.map((x) => x.prompt_id), ['event:4', 'event:15-16']);

    const snapAt = collectSnapshot({ films: [ctx.e.filmDir], diskFreeGb: () => 50 });
    const dueAt = computeDue(snapAt, { at: tAt24h });
    const wakeAction = dueAt.due.find((a) => a.rule === 'next_step_due' && a.details?.step === '处置程序提示');
    assert.ok(wakeAction, `24 小时后 vs-reconcile 应命中主控叫醒: ${JSON.stringify(dueAt.due)}`);
    assert.equal(wakeAction.role, 'director');
    assert.equal(wakeAction.target_device, 'dev-m4');
    assert.equal(wakeAction.target, 'lead-session-1120');

    // 4. 只处置 1 条时：提醒仍开着、剩余 1 条超期，且重算不重置 24h 计时起点
    const d1 = runVs(
      [
        'qc', 'dispose', '--film', ctx.e.filmDir, '--shot', 'S07', '--attempt', '1',
        '--prompt', 'event:4', '--disposition', '设计动作', '--frames', '4',
        '--session', DIRECTOR_SESSION, '--reason', '第 4 帧设计动作', '--at', tMid, '--json',
      ],
      ctx.e.env,
    );
    assert.equal(d1.status, 0, d1.stderr || d1.stdout);
    assert.equal(JSON.parse(d1.stdout).next_step_closed, false);

    const midRep = JSON.parse(
      runVs(['qc', 'report', '--film', ctx.e.filmDir, '--shot', 'S07', '--attempt', '1', '--at', tMid, '--json'], ctx.e.env).stdout,
    );
    assert.equal(midRep.program_prompts.detected_at, t0, '部分处置后重算不得重置 24 小时起点');
    assert.equal(midRep.program_prompts.due_at, tAt24h);

    const qPartial = listPendingProgramPrompts(ctx.e.filmDir, { at: tAt24h, overdueOnly: true, env: ctx.e.env });
    assert.deepEqual(qPartial.items.map((x) => x.prompt_id), ['event:15-16']);

    // 5. 全部处置完成后：next.jsonl 自动结项，vs-reconcile 与 qc prompts 均不再触发
    const d2 = runVs(
      [
        'qc', 'dispose', '--film', ctx.e.filmDir, '--shot', 'S07', '--attempt', '1',
        '--prompt', 'event:15-16', '--disposition', '设计动作', '--frames', '15,16',
        '--session', DIRECTOR_SESSION, '--reason', '第 15-16 帧设计动作', '--at', tAfter24h, '--json',
      ],
      ctx.e.env,
    );
    assert.equal(d2.status, 0, d2.stderr || d2.stdout);
    assert.equal(JSON.parse(d2.stdout).all_disposed, true);
    assert.equal(JSON.parse(d2.stdout).next_step_closed, true);

    const openAfter = listNextSteps(ctx.e.filmDir);
    assert.equal(openAfter.some((s) => s.step === '处置程序提示'), false, '全部处置后 next.jsonl 应自动结项');

    const qAfter = listPendingProgramPrompts(ctx.e.filmDir, { at: tAfter24h, env: ctx.e.env });
    assert.equal(qAfter.pending_count, 0);
    assert.equal(qAfter.overdue_count, 0);

    const snapAfter = collectSnapshot({ films: [ctx.e.filmDir], diskFreeGb: () => 50 });
    const dueAfter = computeDue(snapAfter, { at: tAfter24h });
    assert.equal(
      dueAfter.due.some((a) => a.rule === 'next_step_due' && a.details?.step === '处置程序提示'),
      false,
      '结项后 vs-reconcile 不应再触发主控叫醒',
    );
  } finally {
    ctx.e.cleanup();
  }
});

test('辅助校验：extractProgramPrompts 对未解看图题与独立可疑帧稳定拆项', () => {
  const prompts = extractProgramPrompts(
    {
      auto_pass: false,
      defects: [{ type: 'event', frames: [10, 12] }],
      suspicious_frames: [2, 10, 11, 12, 20, 21],
      uncalibrated_items: ['grain'],
      vision_questions: [{ id: 'ref_stats', question: '亮度冷暖是否一致？' }],
    },
    { program_sha256: null, program_questions: [], question_ids: [] },
  );
  assert.deepEqual(
    prompts.map((p) => p.prompt_id),
    ['event:10-12', 'suspicious:2', 'suspicious:20-21', 'uncalibrated:grain', 'vision_question:ref_stats'],
  );
});

test('SC4: 真缺陷导致 fail 后仍能查出其余待处置项；同位置新尝试通过会关闭旧提醒', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const ctx = setupProgramPromptEnv({
    kind: 'video',
    program: { defects: [{ type: 'event', frames: [4, 4] }, { type: 'event', frames: [15, 16] }] },
  });
  const { filmDir, env, libDir } = ctx.e;
  const cli = (...args) => {
    const res = runVs(['qc', ...args, '--film', filmDir, '--shot', 'S07', '--json'], env);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    return JSON.parse(res.stdout);
  };
  const reminders = () => listNextSteps(filmDir).filter(s => s.step === '处置程序提示');
  try {
    const first = ctx.recordAllRoutes();
    cli('dispose', '--attempt', '1', '--prompt', 'event:4', '--disposition', '真缺陷',
      '--frames', '4', '--session', DIRECTOR_SESSION, '--reason', '第 4 帧异常');
    const failed = cli('report', '--attempt', '1');
    assert.equal(failed.result, 'fail');
    assert.ok(failed.needs_human.includes('program'));
    assert.equal(reminders().length, 1);
    const overdue = () => cli('prompts', '--overdue', '--at', first.program_prompts.due_at);
    assert.deepEqual(overdue().items.map(i => i.prompt_id), ['event:15-16']);

    const dir = join(filmDir, 'qc', 'S07', 'v2');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'program.json'), JSON.stringify({
      ...readJson(ctx.programPath), attempt: 2, auto_pass: true, pass: true, defects: [],
    }));
    cli('pack', '--attempt', '2', '--kind', 'video', '--video', join(filmDir, ctx.videoRel));
    assert.equal(cli('report', '--attempt', '2').result, 'pending');
    assert.deepEqual(overdue().items.map(i => i.prompt_id), ['event:15-16']);
    assert.equal(reminders().length, 1);
    const key = readJson(keyPath(libDir, 'synth-film', 'S07', 2));
    const answer = join(ctx.e.root, 'v2-answer.json');
    writeFileSync(answer, JSON.stringify(perfectVision(key)));
    for (const route of key.required_routes || ['video-qc']) {
      cli('record', '--attempt', '2', '--vision', answer, '--verifier-model',
        route === 'video-qc-b' ? VERIFIER_B : VERIFIER, '--route', route);
    }
    assert.equal(cli('report', '--attempt', '2').result, 'pass');
    assert.equal(overdue().pending_count, 0);
    assert.deepEqual(reminders(), []);
    cli('report', '--attempt', '1');
    assert.deepEqual(reminders(), [], '迟到的旧报告不得重开提醒');
  } finally {
    ctx.e.cleanup();
  }
});

test('SC3: 单端后补程序报告必须重新出包，不能登记处置', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const ctx = setupProgramPromptEnv({ programFirst: false });
  const { filmDir, env } = ctx.e;
  try {
    ctx.recordAllRoutes();
    ctx.writeProgramFile({ uncalibrated: true, uncalibrated_items: ['grain'] });
    const args = ['--film', filmDir, '--shot', 'S07', '--attempt', '1', '--json'];
    const res = runVs(['qc', 'dispose', ...args, '--session', DIRECTOR_SESSION, '--frames', '0',
      '--prompt', 'uncalibrated:grain', '--disposition', '设计动作', '--reason', '第 0 帧'], env);
    assert.match(res.stdout + res.stderr, /PROGRAM_UNBOUND/);
    assert.notEqual(res.status, 0);
    const report = JSON.parse(runVs(['qc', 'report', ...args], env).stdout);
    assert.equal(report.result, 'needs_human');
    assert.ok(report.needs_human.includes('program'));
    assert.equal(report.program_prompts, undefined);
    assert.equal(listPendingProgramPrompts(filmDir, { env }).pending_count, 0);
  } finally {
    ctx.e.cleanup();
  }
});

test('SC4: 同包无效答卷保留未处置提示和最初到期时间', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const ctx = setupProgramPromptEnv({ program: { uncalibrated: true, uncalibrated_items: ['grain'] } });
  const { filmDir, env, root } = ctx.e;
  try {
    const first = ctx.recordAllRoutes();
    const due = first.program_prompts.due_at;
    const answer = join(root, 'retry.json');
    const bad = perfectVision(ctx.key);
    bad.items[0].code = 'wrong';
    writeFileSync(answer, JSON.stringify(bad));
    const recordBad = () => runVs(['qc', 'record', '--film', filmDir, '--shot', 'S07', '--attempt', '1',
      '--vision', answer, '--verifier-model', VERIFIER, '--route', 'video-qc', '--json'], env);
    assert.notEqual(recordBad().status, 0);
    assert.equal(readJson(join(ctx.progDir, 'report.json')).result, 'invalid');
    const overdue = () => listPendingProgramPrompts(filmDir, { env, at: due, overdueOnly: true });
    assert.equal(overdue().pending_count, 1);
    assert.equal(listNextSteps(filmDir).find(s => s.step === '处置程序提示')?.due_at, due);
    assert.notEqual(recordBad().status, 0);
    const repeated = readJson(join(ctx.progDir, 'report.json'));
    assert.equal(repeated.result, 'needs_human');
    assert.deepEqual(repeated.needs_human, ['vision_report']);
    assert.equal(repeated.valid, false);
    assert.equal(overdue().overdue_count, 1);
    assert.equal(listNextSteps(filmDir).find(s => s.step === '处置程序提示')?.due_at, due);
    const recovered = ctx.recordAllRoutes();
    assert.equal(recovered.result, 'needs_human');
    assert.equal(recovered.program_prompts.due_at, due);
    assert.equal(overdue().overdue_count, 1);
    assert.equal(listNextSteps(filmDir).find(s => s.step === '处置程序提示')?.due_at, due);
  } finally {
    ctx.e.cleanup();
  }
});
