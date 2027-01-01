import { spawnSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  appendFileSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { createTestSigningEnv, grantSignedBudget } from './fixtures/approvals/signing-helpers.mjs';
import { SKILL_ROOT, runVs } from './fixtures/helpers.mjs';
import { skipIfCiMissingFfmpeg } from './fixtures/qc/make-fixtures.mjs';
import { keyPath, perfectVision, readJson, setupVisionEnv } from './fixtures/vision/make-vision.mjs';
import { sha256File } from '../scripts/lib/film.mjs';
import { resolveFrameEndpoint } from '../scripts/lib/qc-program.mjs';
import { createImage, writePng } from '../scripts/lib/qc-vision.mjs';

const save = (path, data) => writeFileSync(path, JSON.stringify(data, null, 2));

function check(res, status = 0, code) {
  const output = res.stderr + res.stdout;
  assert.equal(res.status, status, output.slice(0, 1000));
  if (code) assert.match(output, new RegExp(code));
}

function makeSolidImage(filePath, rgb) {
  const img = createImage(320, 180);
  for (let i = 0; i < img.data.length; i += 3) img.data.set(rgb, i);
  writePng(filePath, img);
  return sha256File(filePath);
}

function setupSignedReuseFixture(t, { withLastRef = true } = {}) {
  const e = setupVisionEnv('vs-frame-reuse-', []);
  t.after(e.cleanup);
  const dir = e.filmDir;

  // 创建沙盒签批环境并补齐阈值与缺陷配置
  const signing = createTestSigningEnv(e.root, e.env);
  for (const cfg of ['thresholds.default.json', 'defects.json']) {
    cpSync(join(SKILL_ROOT, 'config', cfg), join(signing.sandboxRoot, 'config', cfg));
  }
  const localValues = readJson(signing.localValuesPath);
  localValues.paths.video_library = e.libDir;
  save(signing.localValuesPath, localValues);

  // 写入已校准静帧阈值与可信状态，让 qc-program + qc report 能产出 pass 报告以供 order add 完整闭环
  mkdirSync(join(e.libDir, 'data'), { recursive: true });
  save(join(e.libDir, 'data', 'thresholds.json'), {
    grain: { threshold: 50, calibrated: true },
    ref_stats: { luma_rel_tolerance: 0.15, warmth_rb_abs_tolerance: 0.1, calibrated: true },
  });
  save(join(e.libDir, 'data', 'trust.json'), {
    schema: 1,
    suites: { grain: { kind: 'program', status: 'trusted' } },
  });

  const filmPath = join(dir, 'film.json');
  const filmDoc = readJson(filmPath);
  filmDoc.required_chain = ['upscale_4k'];
  save(filmPath, filmDoc);

  const shotsPath = join(dir, 'shots.json');
  const shots = readJson(shotsPath);
  const shot = shots.shots.find((s) => s.id === 'S06') || shots.shots[0];
  shot.id = 'S06';
  shot.frames = withLastRef ? 'first_last' : 'first';
  shot.face_closeup = false;
  shot.hands_visible = false;

  // 分镜首尾参考图
  const boardDir = join(dir, 'v1', 'board');
  mkdirSync(boardDir, { recursive: true });
  const firstRefPath = join(boardDir, 'first.png');
  const lastRefPath = join(boardDir, 'last.png');
  const firstRefSha = makeSolidImage(firstRefPath, [64, 48, 40]);
  const lastRefSha = makeSolidImage(lastRefPath, [154, 180, 206]);

  shot.targets.hero_image = 'v1/board/first.png';
  if (withLastRef) {
    shot.targets.last_image = 'v1/board/last.png';
  } else {
    delete shot.targets.last_image;
  }
  Object.assign(shot.targets, { avg_luma: null, warmth_rb: null });

  // 配置第二个镜头 S07 用于跨镜头拒收测试
  const s07Template = {
    ...JSON.parse(JSON.stringify(shot)),
    id: 'S07',
  };
  const existingS07Idx = shots.shots.findIndex((s) => s.id === 'S07');
  if (existingS07Idx >= 0) {
    shots.shots[existingS07Idx] = s07Template;
  } else {
    shots.shots.push(s07Template);
  }
  save(shotsPath, shots);

  const approvedPath = join(dir, 'v1', 'approved.json');
  const boardImages = withLastRef
    ? [
        { file: 'first.png', sha256: firstRefSha },
        { file: 'last.png', sha256: lastRefSha },
      ]
    : [{ file: 'first.png', sha256: firstRefSha }];
  save(approvedPath, {
    frames: {
      data: [
        { id: 'S06', images: boardImages },
        { id: 'S07', images: boardImages },
      ],
    },
  });

  // 移除 setupVisionEnv 默认写入的未使用样图，确保 audit 扫描只覆盖本夹具登记的账内文件
  if (existsSync(e.keyframe)) unlinkSync(e.keyframe);

  // 历史已收首端图（像素接近尾端参考，文件名仍为 first.png、账本槽位为 first）
  const histFirstRel = 'shots/S06/v3/first.png';
  const histFirstAbs = join(dir, histFirstRel);
  const histFirstSha = makeSolidImage(histFirstAbs, [154, 180, 206]);

  // 新首端图（供 video 下单用）
  const newFirstRel = 'shots/S06/v4/first.png';
  const newFirstAbs = join(dir, newFirstRel);
  const newFirstSha = makeSolidImage(newFirstAbs, [64, 48, 40]);

  // 历史已收尾端图（不同像素指纹，用于反向 last -> first 复用测试）
  const histLastRel = 'shots/S06/v3/last.png';
  const histLastAbs = join(dir, histLastRel);
  const histLastSha = makeSolidImage(histLastAbs, [65, 49, 41]);

  // 另一个镜头的静帧（用于跨镜头拒收测试）
  const otherShotRel = 'shots/S07/v1/first.png';
  const otherShotAbs = join(dir, otherShotRel);
  const otherShotSha = makeSolidImage(otherShotAbs, [120, 130, 140]);

  const ordersPath = join(dir, 'orders.jsonl');
  const seedRows = [
    {
      type: 'order',
      order_id: 'ord-s06-v3-first',
      shot: 'S06',
      version: 3,
      step: 'upscale_4k',
      slot: 'first',
      service: 'mivo',
    },
    {
      type: 'collect',
      source: 'collect',
      order_id: 'ord-s06-v3-first',
      shot: 'S06',
      version: 3,
      step: 'upscale_4k',
      slot: 'first',
      files: [{ path: histFirstRel, sha256: histFirstSha }],
      credits: 10,
    },
    {
      type: 'order',
      order_id: 'ord-s06-v4-first',
      shot: 'S06',
      version: 4,
      step: 'upscale_4k',
      slot: 'first',
      service: 'mivo',
    },
    {
      type: 'collect',
      source: 'collect',
      order_id: 'ord-s06-v4-first',
      shot: 'S06',
      version: 4,
      step: 'upscale_4k',
      slot: 'first',
      files: [{ path: newFirstRel, sha256: newFirstSha }],
      credits: 10,
    },
    {
      type: 'order',
      order_id: 'ord-s06-v3-last',
      shot: 'S06',
      version: 3,
      step: 'upscale_4k',
      slot: 'last',
      service: 'mivo',
    },
    {
      type: 'collect',
      source: 'collect',
      order_id: 'ord-s06-v3-last',
      shot: 'S06',
      version: 3,
      step: 'upscale_4k',
      slot: 'last',
      files: [{ path: histLastRel, sha256: histLastSha }],
      credits: 10,
    },
    {
      type: 'order',
      order_id: 'ord-s07-v1-first',
      shot: 'S07',
      version: 1,
      step: 'upscale_4k',
      slot: 'first',
      service: 'mivo',
    },
    {
      type: 'collect',
      source: 'collect',
      order_id: 'ord-s07-v1-first',
      shot: 'S07',
      version: 1,
      step: 'upscale_4k',
      slot: 'first',
      files: [{ path: otherShotRel, sha256: otherShotSha }],
      credits: 10,
    },
  ];
  writeFileSync(ordersPath, `${seedRows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');

  // 签署当前契约（g1 覆盖当前范围与预算）
  grantSignedBudget(dir, signing, {
    gate: 'g1',
    images: 40,
    videos: 10,
    videoSec: 50,
    videoModel: 'minimax-h3',
  });

  const run = (...args) => signing.runVs([...args, '--film', dir, '--json'], signing.envVerify);
  const runShot = (shotId, ...args) =>
    signing.runVs([...args, '--film', dir, '--shot', shotId, '--json'], signing.envVerify);
  const qcPath = (shotId, n, file) => join(dir, 'qc', shotId, `v${n}`, file);
  const key = (shotId, n) => readJson(keyPath(e.libDir, 'synth-film', shotId, n));

  const passKeyframeQc = (shotId, attempt, imageAbs, endpoint) => {
    check(runShot(shotId, 'qc-program', '--attempt', String(attempt), '--image', imageAbs, '--endpoint', endpoint));
    check(
      runShot(
        shotId,
        'qc',
        'pack',
        '--attempt',
        String(attempt),
        '--kind',
        'keyframe',
        '--image',
        imageAbs,
        '--endpoint',
        endpoint,
      ),
    );
    const k = key(shotId, attempt);
    const visionFile = join(e.root, `answers-${shotId}-v${attempt}.json`);
    save(visionFile, perfectVision(k));
    for (const [route, model] of [
      ['video-qc', 'claude-opus-5-5'],
      ['video-qc-b', 'gemini-4-neon'],
    ]) {
      check(
        runShot(
          shotId,
          'qc',
          'record',
          '--attempt',
          String(attempt),
          '--vision',
          visionFile,
          '--route',
          route,
          '--verifier-model',
          model,
        ),
      );
    }
    check(runShot(shotId, 'qc', 'report', '--attempt', String(attempt)));
    return readJson(qcPath(shotId, attempt, 'report.json'));
  };

  return {
    ...e,
    dir,
    signing,
    shotsPath,
    ordersPath,
    firstRefSha,
    lastRefSha,
    histFirstRel,
    histFirstAbs,
    histFirstSha,
    newFirstRel,
    newFirstAbs,
    newFirstSha,
    histLastRel,
    histLastAbs,
    histLastSha,
    otherShotRel,
    otherShotAbs,
    otherShotSha,
    run,
    runShot,
    qcPath,
    key,
    passKeyframeQc,
  };
}

test('SC1 同镜历史首端图登记复用后按尾端独立重验并下单，未登记三步均拒收', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const f = setupSignedReuseFixture(t);

  // 先让新首帧通过首端验片，并为历史首帧写入已通过的首端报告（验证旧端点通过记录不算作尾端通过）
  const contractRes = f.runShot('S06', 'contract');
  check(contractRes, 0);
  const { contract_sha256: currentContractSha } = JSON.parse(contractRes.stdout);
  mkdirSync(f.qcPath('S06', 1, ''), { recursive: true });
  save(f.qcPath('S06', 1, 'report.json'), {
    schema: 1,
    shot: 'S06',
    attempt: 1,
    kind: 'keyframe',
    endpoint: 'first',
    result: 'pass',
    contract_sha256: currentContractSha,
    inputs: [{ file: f.histFirstRel, sha256: f.histFirstSha }],
    reference: { endpoint: 'first', source: 'v1/board/first.png', source_sha256: f.firstRefSha },
  });

  const newFirstReport = f.passKeyframeQc('S06', 2, f.newFirstAbs, 'first');
  assert.equal(newFirstReport.endpoint, 'first');
  assert.equal(newFirstReport.result, 'pass', JSON.stringify(newFirstReport));

  // 未登记时：qc-program / qc pack / order add 三步均报 ENDPOINT_MISMATCH 拒收
  check(
    f.runShot('S06', 'qc-program', '--attempt', '3', '--image', f.histFirstAbs, '--endpoint', 'last'),
    3,
    'ENDPOINT_MISMATCH',
  );
  assert.equal(existsSync(f.qcPath('S06', 3, 'program.json')), false);

  check(
    f.runShot(
      'S06',
      'qc',
      'pack',
      '--attempt',
      '3',
      '--kind',
      'keyframe',
      '--image',
      f.histFirstAbs,
      '--endpoint',
      'last',
      '--no-program',
      '测试未登记',
    ),
    3,
    'ENDPOINT_MISMATCH',
  );

  const beforeOrders = readFileSync(f.ordersPath, 'utf8');
  check(
    f.runShot(
      'S06',
      'order',
      'add',
      '--order',
      'vid-unregistered',
      '--step',
      'video',
      '--input',
      f.newFirstAbs,
      '--last',
      f.histFirstAbs,
      '--version',
      '1',
      '--maker-model',
      'gpt-test',
      '--video-model',
      'minimax-h3',
      '--capability',
      'mivo.video.minimax-h3',
    ),
    3,
    'ENDPOINT_MISMATCH',
  );
  assert.equal(readFileSync(f.ordersPath, 'utf8'), beforeOrders);

  // 显式登记复用：不改名、不复制，仅追加一行 frame_reuse
  const reuseRes = f.runShot(
    'S06',
    'frame',
    'reuse',
    '--image',
    f.histFirstRel,
    '--endpoint',
    'last',
    '--reason',
    '新签契约尾端与同镜历史首端全景一致',
  );
  check(reuseRes, 0);
  const reuseData = JSON.parse(reuseRes.stdout);
  assert.equal(reuseData.ok, true);
  assert.equal(reuseData.already_registered, false);
  assert.equal(reuseData.record.type, 'frame_reuse');
  assert.equal(reuseData.record.shot, 'S06');
  assert.equal(reuseData.record.sha256, f.histFirstSha);
  assert.equal(reuseData.record.endpoint, 'last');
  assert.equal(reuseData.record.reference_sha256, f.lastRefSha);
  assert.equal(sha256File(f.histFirstAbs), f.histFirstSha);

  const afterReuseOrders = readFileSync(f.ordersPath, 'utf8');
  assert.ok(afterReuseOrders.startsWith(beforeOrders));
  assert.equal(
    afterReuseOrders.trim().split('\n').length,
    beforeOrders.trim().split('\n').length + 1,
  );

  // 重复登记同一条不重复写账
  const repeatRes = f.runShot(
    'S06',
    'frame',
    'reuse',
    '--image',
    f.histFirstRel,
    '--endpoint',
    'last',
    '--reason',
    '再次登记相同复用',
  );
  check(repeatRes, 0);
  assert.equal(JSON.parse(repeatRes.stdout).already_registered, true);
  assert.equal(readFileSync(f.ordersPath, 'utf8'), afterReuseOrders);

  // 仅有旧端点的通过记录、没有新端点独立验片时，下单仍拒收（旧端点通过记录不算数）
  check(
    f.runShot(
      'S06',
      'order',
      'add',
      '--order',
      'vid-old-qc-only',
      '--step',
      'video',
      '--input',
      f.newFirstAbs,
      '--last',
      f.histFirstAbs,
      '--version',
      '2',
      '--maker-model',
      'gpt-test',
      '--video-model',
      'minimax-h3',
      '--capability',
      'mivo.video.minimax-h3',
    ),
    3,
    'ENDPOINT_MISMATCH',
  );
  assert.equal(readFileSync(f.ordersPath, 'utf8'), afterReuseOrders);

  // 按尾端对原图独立重验：qc-program、qc pack、qc record、qc report 全链路通过
  const tailReport = f.passKeyframeQc('S06', 3, f.histFirstAbs, 'last');
  const program = readJson(f.qcPath('S06', 3, 'program.json'));
  assert.equal(program.endpoint, 'last');
  assert.equal(program.reference.endpoint, 'last');
  assert.equal(program.reference.source, 'v1/board/last.png');
  assert.equal(program.reference.sha256, f.lastRefSha);
  assert.equal(program.input.sha256, f.histFirstSha);
  assert.equal(program.frame_reuse.endpoint, 'last');
  assert.equal(program.frame_reuse.sha256, f.histFirstSha);

  assert.equal(tailReport.endpoint, 'last');
  assert.equal(tailReport.result, 'pass');
  assert.equal(tailReport.reference.endpoint, 'last');
  assert.equal(tailReport.reference.source_sha256, f.lastRefSha);

  // 新端点独立验片通过后，order add 受理作尾帧输入
  const orderRes = f.runShot(
    'S06',
    'order',
    'add',
    '--order',
    'vid-reused-tail',
    '--step',
    'video',
    '--input',
    f.newFirstAbs,
    '--last',
    f.histFirstAbs,
    '--version',
    '3',
    '--maker-model',
    'gpt-test',
    '--video-model',
    'minimax-h3',
    '--capability',
    'mivo.video.minimax-h3',
  );
  check(orderRes, 0);

  // 首端和尾端使用同一指纹仍拒收
  check(
    f.runShot(
      'S06',
      'order',
      'add',
      '--order',
      'vid-same-first-last',
      '--step',
      'video',
      '--input',
      f.histFirstAbs,
      '--last',
      f.histFirstAbs,
      '--version',
      '4',
      '--maker-model',
      'gpt-test',
      '--video-model',
      'minimax-h3',
      '--capability',
      'mivo.video.minimax-h3',
    ),
    3,
    'ENDPOINT_MISMATCH',
  );

  // SC3: 账本含 frame_reuse 行时 vs.mjs audit 与 vs.mjs metrics 正常运行
  const auditRes = runVs(['audit', '--film', f.dir, '--json'], f.signing.envVerify);
  check(auditRes, 0);
  const auditData = JSON.parse(auditRes.stdout);
  assert.equal(auditData.ok, true);
  assert.equal(auditData.untraced_count, 0);

  const metricsRes = runVs(['metrics', '--film', f.dir, '--json'], f.signing.envVerify);
  check(metricsRes, 0);
  const metricsData = JSON.parse(metricsRes.stdout);
  assert.equal(metricsData.ok, true);
  assert.equal(metricsData.shot_count, 2);
});

test('SC2 登记不符、契约重签、作废图、跨镜头、无来路、无尾端参考全部拒收', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const f = setupSignedReuseFixture(t);

  // 1. frame reuse 拒收跨镜头原图
  const before = readFileSync(f.ordersPath, 'utf8');
  check(
    f.runShot('S06', 'frame', 'reuse', '--image', f.otherShotRel, '--endpoint', 'last', '--reason', '试图跨镜复用'),
    3,
    'CROSS_SHOT_REUSE',
  );
  assert.equal(readFileSync(f.ordersPath, 'utf8'), before);

  // 2. frame reuse 拒收没有合法来路的原图
  const untrackedRel = 'shots/S06/v9/first.png';
  makeSolidImage(join(f.dir, untrackedRel), [99, 99, 99]);
  check(
    f.runShot('S06', 'frame', 'reuse', '--image', untrackedRel, '--endpoint', 'last', '--reason', '无来路图'),
    3,
    'NO_LINEAGE',
  );
  assert.equal(readFileSync(f.ordersPath, 'utf8'), before);

  // 3. frame reuse 拒收片外文件与越界软链
  const outsidePath = join(f.root, 'outside.png');
  copyFileSync(f.histFirstAbs, outsidePath);
  check(
    f.runShot('S06', 'frame', 'reuse', '--image', outsidePath, '--endpoint', 'last', '--reason', '片外路径'),
    3,
    'IMAGE_OUTSIDE_FILM',
  );
  const escapeLink = join(f.dir, 'shots', 'S06', 'v9', 'escape.png');
  symlinkSync(outsidePath, escapeLink);
  check(
    f.runShot('S06', 'frame', 'reuse', '--image', escapeLink, '--endpoint', 'last', '--reason', '越界软链'),
    3,
    'IMAGE_OUTSIDE_FILM',
  );
  unlinkSync(escapeLink);
  unlinkSync(join(f.dir, untrackedRel));

  // 4. 登记的是别的镜头、别的指纹或别的端点 -> qc-program 仍拒收
  // 4a. 登记了 S07 的图，对 S06 的 histFirst 跑尾端 -> ENDPOINT_MISMATCH
  check(
    f.runShot('S07', 'frame', 'reuse', '--image', f.otherShotRel, '--endpoint', 'last', '--reason', 'S07 自己复用'),
    0,
  );
  check(
    f.runShot('S06', 'qc-program', '--attempt', '1', '--image', f.histFirstAbs, '--endpoint', 'last'),
    3,
    'ENDPOINT_MISMATCH',
  );

  // 4b. 登记了 S06 的另一张图（newFirst）作 last，对 histFirst 跑尾端 -> ENDPOINT_MISMATCH
  check(
    f.runShot('S06', 'frame', 'reuse', '--image', f.newFirstRel, '--endpoint', 'last', '--reason', '另一张图'),
    0,
  );
  check(
    f.runShot('S06', 'qc-program', '--attempt', '1', '--image', f.histFirstAbs, '--endpoint', 'last'),
    3,
    'ENDPOINT_MISMATCH',
  );

  // 4c. 登记了 histFirst 作 first（别的端点），对 histFirst 跑 last -> ENDPOINT_MISMATCH
  check(
    f.runShot('S06', 'frame', 'reuse', '--image', f.histFirstRel, '--endpoint', 'first', '--reason', '端点填成 first'),
    0,
  );
  check(
    f.runShot('S06', 'qc-program', '--attempt', '1', '--image', f.histFirstAbs, '--endpoint', 'last'),
    3,
    'ENDPOINT_MISMATCH',
  );

  // 5. 正确登记 histFirst 为 last -> 可过；随后修改契约并重签 -> qc-program 报 REUSE_CONTRACT_CHANGED 拒收
  check(
    f.runShot('S06', 'frame', 'reuse', '--image', f.histFirstRel, '--endpoint', 'last', '--reason', '按当前契约改尾端'),
    0,
  );
  check(f.runShot('S06', 'qc-program', '--attempt', '1', '--image', f.histFirstAbs, '--endpoint', 'last'), 0);

  // 修改 shots.json 中 S06 的内容并重签新版本批准（现行契约合法已签，但镜头指纹已变）
  const shotsDoc = readJson(f.shotsPath);
  const s06 = shotsDoc.shots.find((s) => s.id === 'S06');
  s06.must_keep = [...(s06.must_keep || []), '新增契约约束以改变镜头指纹'];
  save(f.shotsPath, shotsDoc);
  grantSignedBudget(f.dir, f.signing, {
    gate: 'g1',
    images: 40,
    videos: 10,
    videoSec: 50,
    videoModel: 'minimax-h3',
  });

  // 旧复用登记在新契约下失效，qc-program 拒收且不产出 v2/program.json
  check(
    f.runShot('S06', 'qc-program', '--attempt', '2', '--image', f.histFirstAbs, '--endpoint', 'last'),
    3,
    'REUSE_CONTRACT_CHANGED',
  );
  assert.equal(existsSync(f.qcPath('S06', 2, 'program.json')), false);

  // 按新契约重新登记后恢复通过
  const reReg = f.runShot(
    'S06',
    'frame',
    'reuse',
    '--image',
    f.histFirstRel,
    '--endpoint',
    'last',
    '--reason',
    '契约重签后重新登记',
  );
  check(reReg, 0);
  assert.equal(JSON.parse(reReg.stdout).already_registered, false);
  check(f.runShot('S06', 'qc-program', '--attempt', '2', '--image', f.histFirstAbs, '--endpoint', 'last'), 0);

  // 6. 反向复用：历史 last.png 登记为 first，按首端绑定 hero_image
  check(
    f.runShot('S06', 'qc-program', '--attempt', '3', '--image', f.histLastAbs, '--endpoint', 'first'),
    3,
    'ENDPOINT_MISMATCH',
  );
  check(
    f.runShot('S06', 'frame', 'reuse', '--image', f.histLastRel, '--endpoint', 'first', '--reason', '改作首端'),
    0,
  );
  check(f.runShot('S06', 'qc-program', '--attempt', '3', '--image', f.histLastAbs, '--endpoint', 'first'), 0);
  const p3 = readJson(f.qcPath('S06', 3, 'program.json'));
  assert.equal(p3.endpoint, 'first');
  assert.equal(p3.reference.endpoint, 'first');
  assert.equal(p3.reference.sha256, f.firstRefSha);
});

test('SC2 作废图（收图更正作废与 import-void）登记与检查均拒收', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const f = setupSignedReuseFixture(t);

  // 1. import-void 作废图：先导入独立指纹原图、登记复用，再作废导入 -> qc-program 与再次登记均拒收
  const impRel = 'shots/S06/v8/first.png';
  const impAbs = join(f.dir, impRel);
  const impSha = makeSolidImage(impAbs, [111, 144, 177]);
  check(
    f.runShot('S06', 'import', '--step', 'keyframe', '--source', 'manual', '--file', impAbs, '--note', '测试导入'),
    0,
  );
  check(
    f.runShot('S06', 'frame', 'reuse', '--image', impRel, '--endpoint', 'last', '--reason', '导入图改尾端'),
    0,
  );
  check(f.runShot('S06', 'qc-program', '--attempt', '1', '--image', impAbs, '--endpoint', 'last'), 0);

  check(f.runShot('S06', 'import-void', '--sha256', impSha, '--reason', '测试作废导入'), 0);
  check(
    f.runShot('S06', 'qc-program', '--attempt', '2', '--image', impAbs, '--endpoint', 'last'),
    3,
    'ENDPOINT_MISMATCH',
  );
  check(
    f.runShot('S06', 'frame', 'reuse', '--image', impRel, '--endpoint', 'last', '--reason', '作废后再登记'),
    3,
    'VOIDED_IMAGE',
  );

  // 2. collect_correction 作废图（voided_files）
  const replacementRel = 'shots/S06/v3/first-fixed.png';
  const replacementSha = makeSolidImage(join(f.dir, replacementRel), [80, 90, 100]);
  appendFileSync(
    f.ordersPath,
    `${JSON.stringify({
      type: 'collect_correction',
      order_id: 'ord-s06-v3-first',
      platform_order_id: 'plat-1',
      shot: 'S06',
      version: 3,
      slot: 'first',
      step: 'upscale_4k',
      replaced_files: [{ path: f.histFirstRel, sha256: f.histFirstSha }],
      files: [{ path: replacementRel, sha256: replacementSha }],
    })}\n`,
    'utf8',
  );
  // 给原 collect 补齐 platform_order_id 以让 collect_correction 生效
  const lines = readFileSync(f.ordersPath, 'utf8')
    .trim()
    .split('\n')
    .map((line) => {
      const row = JSON.parse(line);
      if (row.type === 'collect' && row.order_id === 'ord-s06-v3-first') {
        row.platform_order_id = 'plat-1';
      }
      return JSON.stringify(row);
    });
  writeFileSync(f.ordersPath, `${lines.join('\n')}\n`, 'utf8');

  check(
    f.runShot('S06', 'frame', 'reuse', '--image', f.histFirstRel, '--endpoint', 'last', '--reason', '试图复用已更正作废图'),
    3,
    'VOIDED_IMAGE',
  );
  check(
    f.runShot('S06', 'qc-program', '--attempt', '3', '--image', f.histFirstAbs, '--endpoint', 'last'),
    3,
    'VOIDED_IMAGE',
  );
});

test('SC2 无尾端参考的镜头登记尾端拒收，未签契约与非法参数拒收', (t) => {
  const f = setupSignedReuseFixture(t, { withLastRef: false });
  const before = readFileSync(f.ordersPath, 'utf8');

  check(
    f.runShot('S06', 'frame', 'reuse', '--image', f.histFirstRel, '--endpoint', 'last', '--reason', '单端镜登记尾端'),
    3,
    'NO_LAST_REFERENCE',
  );
  assert.equal(readFileSync(f.ordersPath, 'utf8'), before);

  // 非法参数
  check(
    f.runShot('S06', 'frame', 'reuse', '--image', f.histFirstRel, '--endpoint', 'middle', '--reason', '非法端点'),
    2,
    'INVALID_ENDPOINT',
  );
  check(
    f.runShot('S06', 'frame', 'reuse', '--image', f.histFirstRel, '--endpoint', 'first', '--reason', '   '),
    1,
    'MISSING_FLAG_VALUE',
  );

  // 修改 shots.json 影响 scope（duration_sec）但不重签 -> 报 SCOPE_MISMATCH 拒收
  const shotsDoc = readJson(f.shotsPath);
  shotsDoc.shots[0].duration_sec = Number(shotsDoc.shots[0].duration_sec || 3) + 2;
  save(f.shotsPath, shotsDoc);
  check(
    f.runShot('S06', 'frame', 'reuse', '--image', f.histFirstRel, '--endpoint', 'first', '--reason', '未签契约'),
    2,
    'SCOPE_MISMATCH',
  );
  assert.equal(readFileSync(f.ordersPath, 'utf8'), before);
});

test('SC2 resolveFrameEndpoint 多输入时仅对已登记原图忽略冲突信号，不放过未登记或跨镜图', () => {
  const shaA = 'a'.repeat(64);
  const shaB = 'b'.repeat(64);
  const shaCross = 'c'.repeat(64);
  const contractSha = '1'.repeat(64);
  const shotFp = '2'.repeat(64);
  const orders = [
    { type: 'collect', source: 'collect', shot: 'S06', slot: 'first', files: [{ path: 'shots/S06/v1/first.png', sha256: shaA }] },
    { type: 'collect', source: 'collect', shot: 'S06', slot: 'first', files: [{ path: 'shots/S06/v2/first.png', sha256: shaB }] },
    { type: 'collect', source: 'collect', shot: 'S07', slot: 'first', files: [{ path: 'shots/S07/v1/first.png', sha256: shaCross }] },
    {
      type: 'frame_reuse',
      schema: 1,
      shot: 'S06',
      sha256: shaA,
      endpoint: 'last',
      reason: '同镜改尾端',
      contract_sha256: contractSha,
      shot_fingerprint: shotFp,
      reference_sha256: '3'.repeat(64),
    },
    // 伪造的跨镜复用登记也必须被拒
    {
      type: 'frame_reuse',
      schema: 1,
      shot: 'S06',
      sha256: shaCross,
      endpoint: 'last',
      reason: '伪造跨镜复用',
      contract_sha256: contractSha,
      shot_fingerprint: shotFp,
      reference_sha256: '3'.repeat(64),
    },
  ];

  // 单张已登记图通过
  assert.equal(
    resolveFrameEndpoint({
      orders,
      shotId: 'S06',
      endpoint: 'last',
      dual: true,
      inputs: [{ file: 'shots/S06/v1/first.png', sha256: shaA }],
    }),
    'last',
  );

  // 同批混入未登记的冲突图仍报 ENDPOINT_MISMATCH
  assert.throws(
    () =>
      resolveFrameEndpoint({
        orders,
        shotId: 'S06',
        endpoint: 'last',
        dual: true,
        inputs: [
          { file: 'shots/S06/v1/first.png', sha256: shaA },
          { file: 'shots/S06/v2/first.png', sha256: shaB },
        ],
      }),
    (err) => err?.ruleCode === 'ENDPOINT_MISMATCH',
  );

  // 伪造跨镜登记仍报 ENDPOINT_MISMATCH
  assert.throws(
    () =>
      resolveFrameEndpoint({
        orders,
        shotId: 'S06',
        endpoint: 'last',
        dual: true,
        inputs: [{ file: 'shots/S07/v1/first.png', sha256: shaCross }],
      }),
    (err) => err?.ruleCode === 'ENDPOINT_MISMATCH',
  );
});

test('SC2 默认导入的视频即使改名为 PNG 也不能登记为静帧', t => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const f = setupSignedReuseFixture(t);
  const run = (...args) => f.runShot('S06', ...args);
  const clip = join(f.dir, 'shots/S06/v3/first.mp4');
  check(spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=blue:size=320x180:duration=1',
    '-c:v', 'mpeg4', clip], { encoding: 'utf8' }));
  check(run('import', '--source', 'manual', '--file', clip, '--note', '视频素材'));
  const before = readFileSync(f.ordersPath, 'utf8');
  const renamed = join(f.dir, 'shots/S06/v3/renamed.png');
  copyFileSync(clip, renamed);
  for (const image of [clip, renamed]) {
    check(run('frame', 'reuse', '--image', image, '--endpoint', 'last', '--reason', '视频反例'), 3, 'NOT_KEYFRAME');
    assert.equal(readFileSync(f.ordersPath, 'utf8'), before);
  }
});

test('SC5 重签后旧程序报告不能出包，重新登记也不能代替重验', t => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const f = setupSignedReuseFixture(t);
  const run = (...args) => f.runShot('S06', ...args);
  const image = ['--image', f.histFirstAbs, '--endpoint', 'last'];
  const register = () => check(run('frame', 'reuse', ...image, '--reason', '改作尾端'));
  const pack = attempt => run('qc', 'pack', '--kind', 'keyframe', '--attempt', attempt, ...image);
  register();
  check(run('qc-program', '--attempt', '1', ...image));
  check(run('qc-program', '--attempt', '2', ...image));
  const old = readJson(f.qcPath('S06', 1, 'program.json'));
  const doc = readJson(f.shotsPath);
  const shot = doc.shots.find(s => s.id === 'S06');
  shot.must_keep = [...(shot.must_keep ?? []), '新增契约约束'];
  save(f.shotsPath, doc);
  grantSignedBudget(f.dir, f.signing, {
    gate: 'g1', images: 40, videos: 10, videoSec: 50, videoModel: 'minimax-h3',
  });
  const current = run('contract');
  check(current);
  assert.notEqual(JSON.parse(current.stdout).contract_sha256, old.contract_sha256);
  const staleRegistration = pack('1');
  // 旧版本可把旧程序报告打进新契约的包。用这种已落盘的报告单独验证下单入口。
  const contractSha = JSON.parse(current.stdout).contract_sha256;
  save(f.qcPath('S06', 1, 'report.json'), {
    schema: 1, shot: 'S06', kind: 'keyframe', attempt: 1, result: 'pass',
    inputs: [{ file: f.histFirstRel, sha256: f.histFirstSha }],
    endpoint: 'last', reference: { endpoint: 'last', source: old.reference.source, source_sha256: f.lastRefSha },
    program: { file: 'program.json', pass: true }, contract_sha256: contractSha,
  });
  assert.equal(f.passKeyframeQc('S06', 3, f.newFirstAbs, 'first').result, 'pass');
  const before = readFileSync(f.ordersPath, 'utf8');
  const order = run('order', 'add', '--order', 'vid-stale', '--step', 'video', '--input', f.newFirstAbs,
    '--last', f.histFirstAbs, '--version', '1', '--maker-model', 'gpt-test',
    '--video-model', 'minimax-h3', '--capability', 'mivo.video.minimax-h3');
  const after = readFileSync(f.ordersPath, 'utf8');
  register();
  const staleProgram = pack('2');
  check(staleRegistration, 3, 'REUSE_CONTRACT_CHANGED');
  check(order, 3, 'REUSE_CONTRACT_CHANGED');
  assert.equal(after, before);
  check(staleProgram, 3, 'ENDPOINT_MISMATCH');
});

test('SC5 历史尾图改首端不得沿用无端点、无参考图的旧通过报告', t => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const f = setupSignedReuseFixture(t);
  const run = (...args) => f.runShot('S06', ...args);
  const current = run('contract');
  check(current);
  mkdirSync(f.qcPath('S06', 1, ''), { recursive: true });
  save(f.qcPath('S06', 1, 'report.json'), {
    schema: 1, shot: 'S06', kind: 'keyframe', attempt: 1, result: 'pass',
    inputs: [{ file: f.histLastRel, sha256: f.histLastSha }],
    contract_sha256: JSON.parse(current.stdout).contract_sha256,
  });
  check(run('frame', 'reuse', '--image', f.histLastAbs, '--endpoint', 'first', '--reason', '改作首端'));
  check(run('frame', 'reuse', '--image', f.histFirstAbs, '--endpoint', 'last', '--reason', '改作尾端'));
  assert.equal(f.passKeyframeQc('S06', 2, f.histFirstAbs, 'last').result, 'pass');
  const before = readFileSync(f.ordersPath, 'utf8');
  check(run('order', 'add', '--order', 'vid-reverse', '--step', 'video', '--input', f.histLastAbs,
    '--last', f.histFirstAbs, '--version', '1', '--maker-model', 'gpt-test',
    '--video-model', 'minimax-h3', '--capability', 'mivo.video.minimax-h3'), 3, 'ENDPOINT_MISMATCH');
  assert.equal(readFileSync(f.ordersPath, 'utf8'), before);
});

test('SC5 未复用的普通首图仍兼容没有端点和参考的旧通过报告', t => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const f = setupSignedReuseFixture(t);
  const run = (...args) => f.runShot('S06', ...args);
  const current = run('contract');
  check(current);
  mkdirSync(f.qcPath('S06', 1, ''), { recursive: true });
  save(f.qcPath('S06', 1, 'report.json'), {
    schema: 1, shot: 'S06', kind: 'keyframe', attempt: 1, result: 'pass',
    inputs: [{ file: f.newFirstRel, sha256: f.newFirstSha }],
    contract_sha256: JSON.parse(current.stdout).contract_sha256,
  });
  check(run('frame', 'reuse', '--image', f.histFirstAbs, '--endpoint', 'last', '--reason', '改作尾端'));
  assert.equal(f.passKeyframeQc('S06', 2, f.histFirstAbs, 'last').result, 'pass');
  check(run('order', 'add', '--order', 'vid-legacy', '--step', 'video', '--input', f.newFirstAbs,
    '--last', f.histFirstAbs, '--version', '1', '--maker-model', 'gpt-test',
    '--video-model', 'minimax-h3', '--capability', 'mivo.video.minimax-h3'));
});

test('SC2 单端镜头缺首端参考时拒绝复用且不写账，普通首图仍可出包', t => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const f = setupSignedReuseFixture(t, { withLastRef: false });
  const doc = readJson(f.shotsPath);
  delete doc.shots.find(s => s.id === 'S06').targets.hero_image;
  save(f.shotsPath, doc);
  grantSignedBudget(f.dir, f.signing, {
    gate: 'g1', images: 40, videos: 10, videoSec: 50, videoModel: 'minimax-h3',
  });
  const run = (...args) => f.runShot('S06', ...args);
  const first = ['--attempt', '1', '--image', f.newFirstAbs, '--endpoint', 'first'];
  check(run('qc-program', ...first));
  check(run('qc', 'pack', '--kind', 'keyframe', ...first));
  const before = readFileSync(f.ordersPath, 'utf8');
  check(run('frame', 'reuse', '--image', f.histLastAbs, '--endpoint', 'first', '--reason', '改作首端'),
    3, 'REFERENCE_SHA_MISMATCH');
  assert.equal(readFileSync(f.ordersPath, 'utf8'), before);
});

test('SC2 最新复用登记排除历史槽位，省略端点也不能按旧文件名回退', t => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const f = setupSignedReuseFixture(t);
  const run = (...args) => f.runShot('S06', ...args);
  const contract = run('contract');
  check(contract);
  mkdirSync(f.qcPath('S06', 1, ''), { recursive: true });
  save(f.qcPath('S06', 1, 'report.json'), {
    schema: 1, shot: 'S06', kind: 'keyframe', attempt: 1, result: 'pass', endpoint: 'first',
    inputs: [{ file: f.histFirstRel, sha256: f.histFirstSha }],
    reference: { endpoint: 'first', source: 'v1/board/first.png', source_sha256: f.firstRefSha },
    contract_sha256: JSON.parse(contract.stdout).contract_sha256,
  });
  const cases = [[f.histFirstAbs, 'first', 'last'], [f.histLastAbs, 'last', 'first']];
  for (const [image, , to] of cases) {
    check(run('frame', 'reuse', '--image', image, '--endpoint', to, '--reason', '改作另一端'));
  }
  const before = readFileSync(f.ordersPath, 'utf8');
  const results = [run('order', 'add', '--order', 'vid-old-slot', '--step', 'video', '--input', f.histFirstAbs,
    '--version', '1', '--maker-model', 'gpt-test', '--video-model', 'minimax-h3',
    '--capability', 'mivo.video.minimax-h3')];
  let attempt = 1;
  for (const [image, from] of cases) {
    for (const flags of [['--endpoint', from], []]) {
      const args = ['--attempt', String(++attempt), '--image', image, ...flags];
      results.push(run('qc-program', ...args));
      results.push(run('qc', 'pack', '--kind', 'keyframe', '--no-program', '独立核对端点', ...args));
    }
  }
  assert.deepEqual(results.map(r => r.status), Array(9).fill(3));
  for (const result of results) check(result, 3, 'ENDPOINT_MISMATCH');
  assert.equal(readFileSync(f.ordersPath, 'utf8'), before);
});
