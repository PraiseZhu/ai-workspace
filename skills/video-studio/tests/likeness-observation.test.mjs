import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempEnv, FIXTURES_DIR, writeSyntheticPng } from './fixtures/helpers.mjs';
import { createTestSigningEnv, grantSignedBudget } from './fixtures/approvals/signing-helpers.mjs';
import { generateSmoothClip, skipIfCiMissingFfmpeg } from './fixtures/qc/make-fixtures.mjs';
import { buildShotContract } from '../scripts/lib/contract.mjs';
import { sha256File } from '../scripts/lib/film.mjs';
import { appendOrderRecord, validateOrderGate } from '../scripts/lib/orders.mjs';
import {
  OBSERVATIONS_REL_PATH,
  readLikenessObservations,
  recordLikenessObservation,
  resolveLikenessObservationPass,
} from '../scripts/lib/qc-vision.mjs';
import { prepare } from '../scripts/lib/deliver.mjs';

const DIRECTOR_SESSION = 'mac-m4::director-main';
const MAKER_SESSION = 'mac-m4::maker-seg-1';

function setupObservationFilm(t, { extraShots = [] } = {}) {
  const tmp = createTempEnv('likeness-obs-');
  t.after(() => tmp.cleanup());
  const signing = createTestSigningEnv(tmp.root, tmp.env);
  const env = { ...tmp.env, ...signing.envVerify, CINDY_SESSION_ID: DIRECTOR_SESSION };
  const dir = join(tmp.root, 'film');
  cpSync(join(FIXTURES_DIR, 'film-sample'), dir, { recursive: true });

  const filmPath = join(dir, 'film.json');
  const film = JSON.parse(readFileSync(filmPath, 'utf8'));
  film.director_session = DIRECTOR_SESSION;
  film.series = 'synth-series';
  film.fps = 24;
  film.duration_sec = 6;
  film.budget.mivo = { images: 50, videos: 20, video_sec: 200 };
  writeFileSync(filmPath, JSON.stringify(film, null, 2));

  const shotsPath = join(dir, 'shots.json');
  const shotsDoc = JSON.parse(readFileSync(shotsPath, 'utf8'));
  const baseShot = shotsDoc.shots[0];
  baseShot.id = 'S06';
  baseShot.segment = '1';
  baseShot.face_closeup = true;
  baseShot.hands_visible = false;
  for (const extra of extraShots) {
    shotsDoc.shots.push({ ...baseShot, ...extra });
  }
  writeFileSync(shotsPath, JSON.stringify(shotsDoc, null, 2));

  const workers = [
    {
      type: 'worker',
      role: 'lead',
      session_id: DIRECTOR_SESSION,
      model_group: 'video-lead',
      managed_by: 'model-group',
      film: film.codename,
      status: 'active',
      recorded_at: new Date().toISOString(),
    },
    {
      type: 'worker',
      role: 'make',
      session_id: MAKER_SESSION,
      segment: '1',
      model_group: 'video-make',
      managed_by: 'model-group',
      film: film.codename,
      status: 'active',
      recorded_at: new Date().toISOString(),
    },
  ];
  writeFileSync(join(dir, 'workers.jsonl'), workers.map((w) => JSON.stringify(w)).join('\n') + '\n');
  writeFileSync(join(dir, 'orders.jsonl'), '');

  grantSignedBudget(dir, signing, {
    gate: 'g1',
    images: 50,
    videos: 20,
    videoSec: 200,
    videoModel: 'minimax-h3',
  });

  return { tmp, signing, env, dir, film };
}

function seedKeyframeLineage(fixture, shotId, suffix = 'v1') {
  const { dir, signing, env } = fixture;
  const kfGen = writeSyntheticPng(join(dir, 'shots', shotId, suffix, 'kf_gen.png'), 1920, 1080, `${shotId}-${suffix}-gen`);
  const kfPolish = writeSyntheticPng(join(dir, 'shots', shotId, suffix, 'kf_polish.png'), 1920, 1080, `${shotId}-${suffix}-polish`);
  const kf4k = writeSyntheticPng(join(dir, 'shots', shotId, suffix, 'kf_4k.png'), 3840, 2160, `${shotId}-${suffix}-4k`);

  const runAddCollect = (ordId, step, filePath, extra = []) => {
    const addRes = signing.runVs(
      ['order', 'add', '--film', dir, '--order', ordId, '--shot', shotId, '--step', step, '--maker-model', 'gpt-test', ...extra],
      env,
    );
    assert.equal(addRes.status, 0, addRes.stdout + addRes.stderr);
    const colRes = signing.runVs(
      ['order', 'collect', '--film', dir, '--order', ordId, '--files', filePath, '--route', 'mivo.image.gen'],
      env,
    );
    assert.equal(colRes.status, 0, colRes.stdout + colRes.stderr);
  };

  runAddCollect(`ord-${shotId}-${suffix}-gen`, 'gen', kfGen, ['--capability', 'mivo.image.gen']);
  runAddCollect(`ord-${shotId}-${suffix}-polish`, 'polish_sunburst', kfPolish, ['--input', kfGen]);
  runAddCollect(`ord-${shotId}-${suffix}-4k`, 'upscale_4k', kf4k, ['--input', kfPolish]);

  return { kf4k, kf4kSha: sha256File(kf4k) };
}

function writeSyntheticQcReport(fixture, {
  shotId,
  attempt = 1,
  inputFile,
  inputSha,
  result = 'needs_human',
  needsHuman = ['likeness-synth-series'],
  trust = { grain: 'trusted', 'likeness-synth-series': 'untrusted' },
  defects = [],
  stage = 'final',
  finalReviewRequired = false,
  endpoint = 'first',
  packId = `pk-${shotId}-v${attempt}`,
  cropCount = 2,
} = {}) {
  const { dir, env } = fixture;
  const contract = buildShotContract(dir, shotId, { env });
  const aDir = join(dir, 'qc', shotId, `v${attempt}`);
  const packDir = join(aDir, 'pack');
  mkdirSync(packDir, { recursive: true });

  const crops = [];
  for (let i = 1; i <= cropCount; i += 1) {
    const rel = `qc/${shotId}/v${attempt}/pack/0001-${i}.png`;
    const abs = writeSyntheticPng(join(dir, rel), 512, 512, `crop-${shotId}-v${attempt}-${i}`);
    crops.push({ rel, abs, sha256: sha256File(abs) });
  }

  const report = {
    schema: 1,
    shot: shotId,
    attempt,
    kind: 'keyframe',
    endpoint,
    stage,
    ...(finalReviewRequired ? { final_review_required: true } : {}),
    pack_id: packId,
    contract_sha256: contract.contract_sha256,
    inputs: [{ file: inputFile, sha256: inputSha, lineage: ['gen', 'polish_sunburst', 'upscale_4k'] }],
    required_routes: ['video-qc', 'video-qc-b'],
    result,
    trust,
    defects,
    needs_human: needsHuman,
    needs_human_detail: needsHuman.map((item) => ({
      item,
      label: '待你看',
      reason: `检查项 ${item} 待人工核对`,
      crops: crops.map((c) => c.rel),
    })),
    recorded_at: new Date().toISOString(),
  };
  const reportPath = join(aDir, 'report.json');
  writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
  return { reportPath, reportSha: sha256File(reportPath), report, crops, contract };
}

test('SC1: likeness 考卷不可信或样本不足时，主控登记观察项前拒绝 INPUT_NOT_PASSED，登记后下单门退出 0', (t) => {
  const f = setupObservationFilm(t, {
    extraShots: [{ id: 'S07', segment: '1', face_closeup: true, hands_visible: false }],
  });

  // Case A: likeness 考卷 untrusted
  const s06 = seedKeyframeLineage(f, 'S06', 'v1');
  const qc06 = writeSyntheticQcReport(f, {
    shotId: 'S06',
    attempt: 1,
    inputFile: 'shots/S06/v1/kf_4k.png',
    inputSha: s06.kf4kSha,
    result: 'needs_human',
    needsHuman: ['likeness-synth-series'],
    trust: { grain: 'trusted', 'likeness-synth-series': 'untrusted' },
  });

  // 登记前：validateOrderGate 与 CLI order add 均拒绝 INPUT_NOT_PASSED
  assert.throws(
    () =>
      validateOrderGate(
        f.dir,
        {
          orderId: 'vid-s06-before',
          shot: 'S06',
          step: 'video',
          makerModel: 'gpt-test',
          videoModel: 'minimax-h3',
          inputFile: s06.kf4k,
          durationSec: 5,
        },
        { env: f.env, pubPath: f.signing.pubPath },
      ),
    (err) => err.ruleCode === 'INPUT_NOT_PASSED',
  );
  const beforeCli = f.signing.runVs(
    [
      'order', 'add', '--film', f.dir, '--order', 'vid-s06-before', '--shot', 'S06',
      '--step', 'video', '--maker-model', 'gpt-test', '--video-model', 'minimax-h3',
      '--input', s06.kf4k, '--duration', '5', '--min-free-bytes', '1', '--json',
    ],
    f.env,
  );
  assert.equal(beforeCli.status, 3, beforeCli.stdout + beforeCli.stderr);
  assert.match(beforeCli.stdout + beforeCli.stderr, /INPUT_NOT_PASSED/);

  // 主控登记观察项
  const obsCli = f.signing.runVs(
    [
      'qc', 'observe', '--film', f.dir, '--shot', 'S06', '--attempt', '1',
      '--session', DIRECTOR_SESSION,
      '--reason', '特写五官与设定卡一致，考卷未可信前先记观察项，480P 确认卡复核',
      '--json',
    ],
    f.env,
  );
  assert.equal(obsCli.status, 0, obsCli.stdout + obsCli.stderr);
  const obsRes = JSON.parse(obsCli.stdout);
  assert.equal(obsRes.ok, true);
  assert.equal(obsRes.already_recorded, false);
  assert.equal(obsRes.order_gate_eligible, true);
  assert.deepEqual(obsRes.blocking_needs_human, []);
  assert.equal(obsRes.observation.item, 'likeness-synth-series');
  assert.equal(obsRes.observation.crops.length, 2);
  assert.equal(obsRes.observation.report_sha256, qc06.reportSha);

  // 幂等重跑不重复追加行
  const obsRepeat = f.signing.runVs(
    [
      'qc', 'observe', '--film', f.dir, '--shot', 'S06', '--attempt', '1',
      '--session', DIRECTOR_SESSION,
      '--reason', '特写五官与设定卡一致，考卷未可信前先记观察项，480P 确认卡复核',
      '--json',
    ],
    f.env,
  );
  assert.equal(obsRepeat.status, 0, obsRepeat.stdout + obsRepeat.stderr);
  assert.equal(JSON.parse(obsRepeat.stdout).already_recorded, true);
  assert.equal(readLikenessObservations(f.dir).length, 1);

  // 登记后：validateOrderGate 与 CLI order add 退出 0
  const afterCli = f.signing.runVs(
    [
      'order', 'add', '--film', f.dir, '--order', 'vid-s06-after', '--shot', 'S06',
      '--step', 'video', '--maker-model', 'gpt-test', '--video-model', 'minimax-h3',
      '--input', s06.kf4k, '--duration', '5', '--min-free-bytes', '1', '--json',
    ],
    f.env,
  );
  assert.equal(afterCli.status, 0, afterCli.stdout + afterCli.stderr);
  assert.equal(JSON.parse(afterCli.stdout).order.order_id, 'vid-s06-after');

  // Case B: likeness 考卷状态为样本不足（insufficient_sample）同样放行
  const s07 = seedKeyframeLineage(f, 'S07', 'v1');
  writeSyntheticQcReport(f, {
    shotId: 'S07',
    attempt: 1,
    inputFile: 'shots/S07/v1/kf_4k.png',
    inputSha: s07.kf4kSha,
    result: 'needs_human',
    needsHuman: ['likeness-synth-series'],
    trust: { grain: 'trusted', 'likeness-synth-series': 'insufficient_sample' },
  });

  const beforeS07 = f.signing.runVs(
    [
      'order', 'add', '--film', f.dir, '--order', 'vid-s07-before', '--shot', 'S07',
      '--step', 'video', '--maker-model', 'gpt-test', '--video-model', 'minimax-h3',
      '--input', s07.kf4k, '--duration', '5', '--min-free-bytes', '1', '--json',
    ],
    f.env,
  );
  assert.equal(beforeS07.status, 3);
  assert.match(beforeS07.stdout + beforeS07.stderr, /INPUT_NOT_PASSED/);

  const obsS07 = recordLikenessObservation({
    filmDir: f.dir,
    shotId: 'S07',
    attempt: 1,
    env: f.env,
    session: DIRECTOR_SESSION,
    reason: '人物考卷样本不足，先登记观察项进 480P 卡复核',
  });
  assert.equal(obsS07.ok, true);
  assert.equal(obsS07.order_gate_eligible, true);

  const afterS07 = f.signing.runVs(
    [
      'order', 'add', '--film', f.dir, '--order', 'vid-s07-after', '--shot', 'S07',
      '--step', 'video', '--maker-model', 'gpt-test', '--video-model', 'minimax-h3',
      '--input', s07.kf4k, '--duration', '5', '--min-free-bytes', '1', '--json',
    ],
    f.env,
  );
  assert.equal(afterS07.status, 0, afterS07.stdout + afterS07.stderr);
});

test('SC2: hands、同型号、程序、通道漂移等其他待你看项和 fail 结论，登记观察项后仍拒绝下单；不放宽付费与重复下单门禁', (t) => {
  const f = setupObservationFilm(t, {
    extraShots: [
      { id: 'S07', segment: '1', face_closeup: true, hands_visible: true },
      { id: 'S08', segment: '1', face_closeup: true, hands_visible: false },
      { id: 'S09', segment: '1', face_closeup: true, hands_visible: false },
      { id: 'S10', segment: '1', face_closeup: true, hands_visible: false },
      { id: 'S11', segment: '1', face_closeup: true, hands_visible: false },
      { id: 'S12', segment: '1', face_closeup: true, hands_visible: false },
    ],
  });

  // 1. hands + likeness：禁止对 hands 登记观察项；即使登记了 likeness 观察项，下单门仍拒 INPUT_NOT_PASSED
  const s07 = seedKeyframeLineage(f, 'S07', 'v1');
  writeSyntheticQcReport(f, {
    shotId: 'S07',
    attempt: 1,
    inputFile: 'shots/S07/v1/kf_4k.png',
    inputSha: s07.kf4kSha,
    result: 'needs_human',
    needsHuman: ['hands', 'likeness-synth-series'],
    trust: { grain: 'trusted', hands: 'untrusted', 'likeness-synth-series': 'untrusted' },
  });
  assert.throws(
    () =>
      recordLikenessObservation({
        filmDir: f.dir,
        shotId: 'S07',
        attempt: 1,
        env: f.env,
        session: DIRECTOR_SESSION,
        item: 'hands',
        reason: '试图放行手部',
      }),
    (err) => err.ruleCode === 'OBSERVATION_ITEM_FORBIDDEN',
  );
  const obsHandsCombo = recordLikenessObservation({
    filmDir: f.dir,
    shotId: 'S07',
    attempt: 1,
    env: f.env,
    session: DIRECTOR_SESSION,
    reason: '仅登记 likeness，但 hands 仍未解决',
  });
  assert.equal(obsHandsCombo.order_gate_eligible, false);
  assert.deepEqual(obsHandsCombo.blocking_needs_human, ['hands']);
  assert.throws(
    () =>
      validateOrderGate(
        f.dir,
        {
          orderId: 'vid-s07',
          shot: 'S07',
          step: 'video',
          makerModel: 'gpt-test',
          videoModel: 'minimax-h3',
          inputFile: s07.kf4k,
          durationSec: 5,
        },
        { env: f.env, pubPath: f.signing.pubPath },
      ),
    (err) => err.ruleCode === 'INPUT_NOT_PASSED' && /hands/.test(err.message),
  );

  // 2. same_verifier + likeness / program + likeness / route_drift + likeness：登记后均仍拒 INPUT_NOT_PASSED
  const nonLikenessCases = [
    { shotId: 'S08', extraItem: 'same_verifier' },
    { shotId: 'S09', extraItem: 'program' },
    { shotId: 'S10', extraItem: 'route_drift' },
  ];
  for (const { shotId, extraItem } of nonLikenessCases) {
    const kf = seedKeyframeLineage(f, shotId, 'v1');
    writeSyntheticQcReport(f, {
      shotId,
      attempt: 1,
      inputFile: `shots/${shotId}/v1/kf_4k.png`,
      inputSha: kf.kf4kSha,
      result: 'needs_human',
      needsHuman: [extraItem, 'likeness-synth-series'],
      trust: { grain: 'trusted', 'likeness-synth-series': 'untrusted' },
    });
    assert.throws(
      () =>
        recordLikenessObservation({
          filmDir: f.dir,
          shotId,
          attempt: 1,
          env: f.env,
          session: DIRECTOR_SESSION,
          item: extraItem,
          reason: `试图登记 ${extraItem}`,
        }),
      (err) => err.ruleCode === 'OBSERVATION_ITEM_FORBIDDEN',
    );
    const obs = recordLikenessObservation({
      filmDir: f.dir,
      shotId,
      attempt: 1,
      env: f.env,
      session: DIRECTOR_SESSION,
      reason: '登记 likeness 项，但仍有其它待你看项',
    });
    assert.equal(obs.order_gate_eligible, false);
    assert.deepEqual(obs.blocking_needs_human, [extraItem]);
    assert.throws(
      () =>
        validateOrderGate(
          f.dir,
          {
            orderId: `vid-${shotId}`,
            shot: shotId,
            step: 'video',
            makerModel: 'gpt-test',
            videoModel: 'minimax-h3',
            inputFile: kf.kf4k,
            durationSec: 5,
          },
          { env: f.env, pubPath: f.signing.pubPath },
        ),
      (err) => err.ruleCode === 'INPUT_NOT_PASSED',
    );
  }

  // 3. fail 结论：qc observe 拒绝，且即便账本被手工写入对应行，下单门仍拒 INPUT_NOT_PASSED
  const s11 = seedKeyframeLineage(f, 'S11', 'v1');
  const qc11 = writeSyntheticQcReport(f, {
    shotId: 'S11',
    attempt: 1,
    inputFile: 'shots/S11/v1/kf_4k.png',
    inputSha: s11.kf4kSha,
    result: 'fail',
    needsHuman: ['likeness-synth-series'],
    defects: [{ type: 'style_drift', source: 'video-qc', note: '风格漂移' }],
    trust: { grain: 'trusted', 'likeness-synth-series': 'untrusted' },
  });
  assert.throws(
    () =>
      recordLikenessObservation({
        filmDir: f.dir,
        shotId: 'S11',
        attempt: 1,
        env: f.env,
        session: DIRECTOR_SESSION,
        reason: '试图对 fail 结论登记观察项',
      }),
    (err) => err.ruleCode === 'OBSERVATION_NOT_ELIGIBLE',
  );
  // 模拟绕过 CLI 直接写入 observations.jsonl，validateOrderGate 仍必须拒绝
  const ledgerPath = join(f.dir, OBSERVATIONS_REL_PATH);
  writeFileSync(
    ledgerPath,
    readFileSync(ledgerPath, 'utf8') +
      JSON.stringify({
        schema: 1,
        type: 'likeness_observation',
        observation_id: 'obs-forged-fail',
        shot: 'S11',
        attempt: 1,
        kind: 'keyframe',
        endpoint: 'first',
        pack_id: qc11.report.pack_id,
        item: 'likeness-synth-series',
        report_path: 'qc/S11/v1/report.json',
        report_sha256: qc11.reportSha,
        inputs: [{ file: 'shots/S11/v1/kf_4k.png', sha256: s11.kf4kSha }],
        crops: qc11.crops.map((c) => ({ path: c.rel, sha256: c.sha256 })),
        reason: 'forged fail row',
        recorded_by: DIRECTOR_SESSION,
        recorded_at: new Date().toISOString(),
      }) +
      '\n',
  );
  assert.throws(
    () =>
      validateOrderGate(
        f.dir,
        {
          orderId: 'vid-s11',
          shot: 'S11',
          step: 'video',
          makerModel: 'gpt-test',
          videoModel: 'minimax-h3',
          inputFile: s11.kf4k,
          durationSec: 5,
        },
        { env: f.env, pubPath: f.signing.pubPath },
      ),
    (err) => err.ruleCode === 'INPUT_NOT_PASSED',
  );

  // 4. 候选版 final_review_required: true 仍被拒
  const s12 = seedKeyframeLineage(f, 'S12', 'v1');
  writeSyntheticQcReport(f, {
    shotId: 'S12',
    attempt: 1,
    inputFile: 'shots/S12/v1/kf_4k.png',
    inputSha: s12.kf4kSha,
    result: 'needs_human',
    stage: 'candidate',
    finalReviewRequired: true,
    needsHuman: ['likeness-synth-series'],
    trust: { grain: 'trusted', 'likeness-synth-series': 'untrusted' },
  });
  const obs12 = recordLikenessObservation({
    filmDir: f.dir,
    shotId: 'S12',
    attempt: 1,
    env: f.env,
    session: DIRECTOR_SESSION,
    reason: '候选版单路验片',
  });
  assert.equal(obs12.order_gate_eligible, false);
  assert.throws(
    () =>
      validateOrderGate(
        f.dir,
        {
          orderId: 'vid-s12',
          shot: 'S12',
          step: 'video',
          makerModel: 'gpt-test',
          videoModel: 'minimax-h3',
          inputFile: s12.kf4k,
          durationSec: 5,
        },
        { env: f.env, pubPath: f.signing.pubPath },
      ),
    (err) => err.ruleCode === 'INPUT_NOT_PASSED',
  );

  // 5. 观察项放行后不绕过重复下单检查（DUPLICATE_ORDER）
  const s06 = seedKeyframeLineage(f, 'S06', 'v1');
  writeSyntheticQcReport(f, {
    shotId: 'S06',
    attempt: 1,
    inputFile: 'shots/S06/v1/kf_4k.png',
    inputSha: s06.kf4kSha,
    result: 'needs_human',
    needsHuman: ['likeness-synth-series'],
    trust: { grain: 'trusted', 'likeness-synth-series': 'untrusted' },
  });
  recordLikenessObservation({
    filmDir: f.dir,
    shotId: 'S06',
    attempt: 1,
    env: f.env,
    session: DIRECTOR_SESSION,
    reason: '主控核对特写',
  });
  const firstOrder = f.signing.runVs(
    [
      'order', 'add', '--film', f.dir, '--order', 'vid-s06-1', '--shot', 'S06',
      '--step', 'video', '--maker-model', 'gpt-test', '--video-model', 'minimax-h3',
      '--input', s06.kf4k, '--duration', '5', '--min-free-bytes', '1', '--json',
    ],
    f.env,
  );
  assert.equal(firstOrder.status, 0, firstOrder.stdout + firstOrder.stderr);
  const dupOrder = f.signing.runVs(
    [
      'order', 'add', '--film', f.dir, '--order', 'vid-s06-2', '--shot', 'S06',
      '--step', 'video', '--maker-model', 'gpt-test', '--video-model', 'minimax-h3',
      '--input', s06.kf4k, '--duration', '5', '--min-free-bytes', '1', '--json',
    ],
    f.env,
  );
  assert.equal(dupOrder.status, 3);
  assert.match(dupOrder.stdout + dupOrder.stderr, /CHECK_ORDER_FIRST|DUPLICATE_ORDER/);
});

test('SC3: 全片 480P 确认卡准备结果列出全部观察项的镜号、检查项、放大裁图路径与 SHA-256；无观察项时卡片内容与改前一致', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const f = setupObservationFilm(t, {
    extraShots: [{ id: 'S07', segment: '2', face_closeup: true, hands_visible: false }],
  });

  // 调整镜头时长并写入两段已收取草稿
  const shotsPath = join(f.dir, 'shots.json');
  const shotsDoc = JSON.parse(readFileSync(shotsPath, 'utf8'));
  shotsDoc.shots = [
    { ...shotsDoc.shots[0], id: 'S06', segment: '1', version: 1, mode: 'A', start_sec: 0, end_sec: 1, duration_sec: 1, face_closeup: true },
    { ...shotsDoc.shots[0], id: 'S07', segment: '2', version: 1, mode: 'A', start_sec: 1, end_sec: 2, duration_sec: 1, face_closeup: true },
  ];
  writeFileSync(shotsPath, JSON.stringify(shotsDoc, null, 2));
  const now = Date.now();
  mkdirSync(join(f.dir, 'clips'), { recursive: true });
  for (const [idx, shot] of [['1', 'S06'], ['2', 'S07']]) {
    const rel = `clips/${shot.toLowerCase()}-v1.mp4`;
    const abs = join(f.dir, rel);
    generateSmoothClip(abs, { frames: 6, width: 160, height: 90, fps: 24 });
    const sha = sha256File(abs);
    appendOrderRecord(f.dir, {
      type: 'order',
      phase: 'draft',
      step: 'video',
      service: 'mivo',
      video_model: 'minimax-h3',
      shot,
      segment: idx,
      version: 1,
      order_id: `draft-${idx}`,
      owner: MAKER_SESSION,
      duration_sec: 1,
      input_sha: `in-${idx}`,
      created_at: new Date(now - 10000).toISOString(),
    });
    appendOrderRecord(f.dir, {
      type: 'collect',
      order_id: `draft-${idx}`,
      shot,
      platform_order_id: `plat-${idx}`,
      files: [{ path: rel, sha256: sha }],
      created_at: new Date(now - 9000).toISOString(),
    });
  }
  const messages = [{ role: 'user', sender: 'praise', private: true, device: 'mac-main', platform: 'mac' }];

  // 1. 没有观察项时：卡片与改前一致（无 observations 字段、无 images、按钮和版式不变）
  const planWithout = prepare(f.dir, { user: 'praise', messages, film_wide: true }, f.env);
  assert.equal(planWithout.scope, 'film');
  assert.equal(Object.hasOwn(planWithout, 'observations'), false);
  assert.equal(Object.hasOwn(planWithout.card, 'observations'), false);
  assert.equal(Object.hasOwn(planWithout.card, 'images'), false);
  assert.doesNotMatch(planWithout.cindy_ui, /"id":"references"/);
  const baselineButtons = planWithout.card.buttons;
  const baselineTitle = planWithout.card.title;

  // 2. 为两段特写镜头登记观察项后，再次准备全片 480P 确认卡
  const kf06 = writeSyntheticPng(join(f.dir, 'shots', 'S06', 'v1', 'kf.png'), 1920, 1080, 'card-s06');
  const kf07 = writeSyntheticPng(join(f.dir, 'shots', 'S07', 'v1', 'kf.png'), 1920, 1080, 'card-s07');
  const qc06 = writeSyntheticQcReport(f, {
    shotId: 'S06',
    attempt: 1,
    inputFile: 'shots/S06/v1/kf.png',
    inputSha: sha256File(kf06),
    cropCount: 2,
  });
  const qc07 = writeSyntheticQcReport(f, {
    shotId: 'S07',
    attempt: 1,
    inputFile: 'shots/S07/v1/kf.png',
    inputSha: sha256File(kf07),
    cropCount: 1,
  });
  recordLikenessObservation({
    filmDir: f.dir,
    shotId: 'S06',
    attempt: 1,
    env: f.env,
    session: DIRECTOR_SESSION,
    reason: 'S06 特写观察项',
  });
  recordLikenessObservation({
    filmDir: f.dir,
    shotId: 'S07',
    attempt: 1,
    env: f.env,
    session: DIRECTOR_SESSION,
    reason: 'S07 特写观察项',
  });

  const planWith = prepare(f.dir, { user: 'praise', messages, film_wide: true }, f.env);
  assert.equal(planWith.card.title, baselineTitle);
  assert.deepEqual(planWith.card.buttons, baselineButtons);
  assert.equal(planWith.observations.length, 2);
  assert.deepEqual(planWith.card.observations, planWith.observations);
  assert.deepEqual(planWith.observations.map((o) => o.shot), ['S06', 'S07']);
  assert.deepEqual(planWith.observations.map((o) => o.item), ['likeness-synth-series', 'likeness-synth-series']);
  assert.deepEqual(
    planWith.observations[0].crops,
    qc06.crops.map((c) => ({ path: c.rel, sha256: c.sha256 })),
  );
  assert.deepEqual(
    planWith.observations[1].crops,
    qc07.crops.map((c) => ({ path: c.rel, sha256: c.sha256 })),
  );
  assert.equal(planWith.card.images.length, 3);
  assert.match(planWith.cindy_ui, /"id":"references"/);
  assert.match(planWith.cindy_ui, /"id":"image-2"/);
  assert.match(planWith.cindy_ui, /"id":"actions"/);
  assert.match(planWith.cindy_ui, /"id":"redo-segments"/);

  const next = { shotId: 'S06', inputFile: 'shots/S06/v1/kf.png', inputSha: sha256File(kf06) };
  writeSyntheticQcReport(f, { ...next, attempt: 2, stage: 'candidate', finalReviewRequired: true, result: 'pass', needsHuman: [] });
  const candidate = prepare(f.dir, { user: 'praise', messages, film_wide: true }, f.env);
  assert.deepEqual(candidate.observations, planWith.observations);
  writeSyntheticQcReport(f, { ...next, attempt: 3, needsHuman: ['likeness-synth-series', 'hands'] });
  recordLikenessObservation({
    filmDir: f.dir, shotId: 'S06', attempt: 3, env: f.env, session: DIRECTOR_SESSION,
    reason: '混合待确认记录不得取代已生效观察项',
  });
  const mixed = prepare(f.dir, { user: 'praise', messages, film_wide: true }, f.env);
  assert.deepEqual(mixed.observations, planWith.observations);

  for (const [index, result] of ['fail', 'pending', 'invalid', 'needs_human'].entries()) {
    writeSyntheticQcReport(f, { ...next, attempt: 4 + index, result, needsHuman: ['hands'],
      inputFile: 'shots/S07/v1/kf.png', inputSha: sha256File(kf07) });
    const other = prepare(f.dir, { user: 'praise', messages, film_wide: true }, f.env);
    assert.deepEqual(other.observations, planWith.observations, result);
  }

  // 同一位置重验为 hands 待确认时，旧版人物裁图不再属于当前确认卡。
  writeSyntheticQcReport(f, {
    shotId: 'S06', attempt: 8, inputFile: 'shots/S06/v1/kf.png',
    inputSha: sha256File(kf06), needsHuman: ['hands'],
  });
  const refreshed = prepare(f.dir, { user: 'praise', messages, film_wide: true }, f.env);
  assert.deepEqual(refreshed.observations.map(o => o.shot), ['S07']);
  assert.equal(refreshed.card.images.length, 1);

  // 3. 篡改其中一张观察项放大裁图，deliver prepare 必须拒绝
  const originalCrop = readFileSync(qc07.crops[0].abs);
  writeFileSync(qc07.crops[0].abs, Buffer.from('tampered-crop-bytes'));
  assert.throws(
    () => prepare(f.dir, { user: 'praise', messages, film_wide: true }, f.env),
    (err) => err.ruleCode === 'INVALID_DELIVERY' && /观察项放大裁图校验失败/.test(err.message),
  );
  writeFileSync(qc07.crops[0].abs, originalCrop);
  appendOrderRecord(f.dir, {
    type: 'quarantine', order_id: 'source-s07', variant_shas: [sha256File(kf07)], reason: '来源已隔离',
  });
  assert.throws(
    () => prepare(f.dir, { user: 'praise', messages, film_wide: true }, f.env),
    err => err.ruleCode === 'QUARANTINED_IMAGE' || err.code === 'QUARANTINED_IMAGE',
  );
  const replacement = writeSyntheticPng(join(f.dir, 'shots', 'S07', 'v2', 'kf.png'), 1920, 1080, 'clean-s07');
  writeSyntheticQcReport(f, {
    shotId: 'S07', attempt: 2, inputFile: 'shots/S07/v2/kf.png', inputSha: sha256File(replacement),
  });
  recordLikenessObservation({
    filmDir: f.dir, shotId: 'S07', attempt: 2, env: f.env, session: DIRECTOR_SESSION,
    reason: '替换已隔离的旧图',
  });
  const replaced = prepare(f.dir, { user: 'praise', messages, film_wide: true }, f.env);
  assert.deepEqual(replaced.observations.map(o => [o.shot, o.attempt]), [['S07', 2]]);
});

test('SC4: 观察项只认片子登记的主控会话，制作会话登记被拒；登记写进账本可追溯，原验片报告不改', (t) => {
  const f = setupObservationFilm(t);
  const s06 = seedKeyframeLineage(f, 'S06', 'v1');
  const qc06 = writeSyntheticQcReport(f, {
    shotId: 'S06',
    attempt: 1,
    inputFile: 'shots/S06/v1/kf_4k.png',
    inputSha: s06.kf4kSha,
  });
  const reportBytesBefore = readFileSync(qc06.reportPath);

  // 制作会话登记被拒且不写账本
  const makerCli = f.signing.runVs(
    [
      'qc', 'observe', '--film', f.dir, '--shot', 'S06', '--attempt', '1',
      '--session', MAKER_SESSION,
      '--reason', '制作会话越权登记',
      '--json',
    ],
    f.env,
  );
  assert.equal(makerCli.status, 3, makerCli.stdout + makerCli.stderr);
  assert.match(makerCli.stdout + makerCli.stderr, /OBSERVATION_DIRECTOR_ONLY/);
  assert.equal(existsSync(join(f.dir, OBSERVATIONS_REL_PATH)), false);

  for (const caller of [MAKER_SESSION, '']) {
    const forged = f.signing.runVs([
      'qc', 'observe', '--film', f.dir, '--shot', 'S06', '--attempt', '1',
      '--session', DIRECTOR_SESSION, '--reason', '调用者与声明不符', '--json',
    ], { ...f.env, CINDY_SESSION_ID: caller, XDT_SESSION_ID: '', VIDEO_STUDIO_SESSION_ID: '' });
    assert.equal(forged.status, 3);
    assert.match(forged.stdout + forged.stderr, /OBSERVATION_DIRECTOR_ONLY/);
    assert.equal(existsSync(join(f.dir, OBSERVATIONS_REL_PATH)), false);
  }

  // 错误设备前缀也被拒
  assert.throws(
    () =>
      recordLikenessObservation({
        filmDir: f.dir,
        shotId: 'S06',
        attempt: 1,
        env: f.env,
        session: 'other-mac::director-main',
        reason: '错误设备前缀',
      }),
    (err) => err.ruleCode === 'OBSERVATION_DIRECTOR_ONLY',
  );
  assert.equal(existsSync(join(f.dir, OBSERVATIONS_REL_PATH)), false);

  // 主控登记写入账本，原 report.json 逐字节不变、result 仍是 needs_human
  const recorded = recordLikenessObservation({
    filmDir: f.dir,
    shotId: 'S06',
    attempt: 1,
    env: f.env,
    session: DIRECTOR_SESSION,
    reason: '主控复核放大裁图，登记观察项',
  });
  assert.equal(recorded.ok, true);
  assert.equal(existsSync(join(f.dir, OBSERVATIONS_REL_PATH)), true);
  assert.deepEqual(readFileSync(qc06.reportPath), reportBytesBefore);
  assert.equal(JSON.parse(readFileSync(qc06.reportPath, 'utf8')).result, 'needs_human');

  const rows = readLikenessObservations(f.dir);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].recorded_by, DIRECTOR_SESSION);
  assert.equal(rows[0].report_sha256, qc06.reportSha);
  assert.equal(rows[0].item, 'likeness-synth-series');

  // 裁图被删除后，已登记的观察项立即失效
  unlinkSync(qc06.crops[0].abs);
  const afterDelete = resolveLikenessObservationPass(f.dir, {
    film: f.film,
    reportPath: qc06.reportPath,
    report: qc06.report,
    inputSha: s06.kf4kSha,
  });
  assert.equal(afterDelete.ok, false);
});
