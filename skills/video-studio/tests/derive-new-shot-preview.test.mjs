import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  copyFileSync,
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { run as board } from '../../film-board/scripts/lib/flow.mjs';
import { appendOrderRecord, readOrders } from '../scripts/lib/audit.mjs';
import { computeBudgetUsage } from '../scripts/lib/budget.mjs';
import { readShots, sha256File } from '../scripts/lib/film.mjs';
import { countPassthroughFrames, runFfmpegCommand } from '../scripts/lib/frames.mjs';
import { draftAction } from '../scripts/lib/orders.mjs';
import { appendRenderRecord, sceneSourceSha256 } from '../scripts/lib/render-record.mjs';
import { createTempEnv, FIXTURES_DIR, runVs } from './fixtures/helpers.mjs';
import { createTestSigningEnv, grantSignedBudget } from './fixtures/approvals/signing-helpers.mjs';
import { buildLegacyV8Fixture } from './fixtures/legacy-v8/build.mjs';
import { runStep } from './fixtures/legacy-v8/harness.mjs';
import { generateSmoothClip, skipIfCiMissingFfmpeg } from './fixtures/qc/make-fixtures.mjs';
import { setupVisionEnv } from './fixtures/vision/make-vision.mjs';

function makeSolidClip(outPath, { color, frames = 24, fps = 24, size = '160x90', prores = false }) {
  mkdirSync(dirname(outPath), { recursive: true });
  const args = [
    '-v', 'error', '-y',
    '-f', 'lavfi', '-i', `color=c=${color}:s=${size}:r=${fps}`,
    '-frames:v', String(frames),
    ...(prores
      ? ['-an', '-c:v', 'prores_ks', '-profile:v', '3', '-vendor', 'apl0', '-pix_fmt', 'yuv422p10le']
      : ['-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p']),
    outPath,
  ];
  runFfmpegCommand('ffmpeg', args);
  return outPath;
}

function sampleFrameRgb(videoPath, frameIndex) {
  const buf = execFileSync('ffmpeg', [
    '-v', 'error', '-i', videoPath,
    '-vf', `select='eq(n\\,${frameIndex})',scale=16:16`,
    '-vsync', '0', '-frames:v', '1',
    '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-',
  ]);
  assert.equal(buf.length, 16 * 16 * 3, `第 ${frameIndex} 帧解码失败`);
  let r = 0; let g = 0; let b = 0;
  const n = 16 * 16;
  for (let i = 0; i < buf.length; i += 3) {
    r += buf[i];
    g += buf[i + 1];
    b += buf[i + 2];
  }
  return [r / n, g / n, b / n];
}

function createBoard(root, segSpecs) {
  const dir = join(root, 'v1');
  board('start', dir, ['甲', '乙', '丙']);
  board('pick', dir, { choice: 1, record: '模拟选择' });
  const audio = join(dir, 'tone.wav');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=1', audio]);
  const images = ['red', 'blue'].map((color) => {
    const file = join(dir, `${color}.png`);
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `color=c=${color}:s=64x64`, '-frames:v', '1', file]);
    return { file, final: true };
  });
  const shots = [];
  for (const spec of segSpecs) {
    for (const item of spec.shots) {
      shots.push({
        id: item.id,
        scene: spec.scene,
        action: item.action || '测试动作',
        seconds: item.seconds,
        lines: [],
        images,
        audio,
      });
    }
  }
  board('preview', dir, { shots });
  board('approve', dir, { approved: true, record: '模拟确认', version: 1 });
  return dir;
}

function listPreviewArtifacts(filmDir) {
  return readdirSync(filmDir).filter((name) => name.startsWith('preview-') || name.startsWith('.preview-'));
}

function createDerivePreviewFixture(root, env) {
  const signing = createTestSigningEnv(root, env);
  const filmDir = join(root, 'film');
  cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });
  writeFileSync(join(filmDir, 'orders.jsonl'), '');

  const film = JSON.parse(readFileSync(join(filmDir, 'film.json'), 'utf8'));
  film.fps = 24;
  film.resolution = '160x90';
  writeFileSync(join(filmDir, 'film.json'), `${JSON.stringify(film, null, 2)}\n`);

  // P19: 1.0s @ 24fps = 24 帧；C1: 本机渲染镜 12 帧；P20: 1.0s @ 24fps = 24 帧（无派生记录）
  // P21: 分段 2 的新制镜，用于构造跨镜/跨段非法派生
  const shots = [
    { id: 'P19', scene: 'S1', start_sec: 0, end_sec: 1, duration_sec: 1, mode: 'A', version: 1, shot_type: 'wide', frames: 'first_last' },
    { id: 'C1', scene: 'S1', start_sec: 1, end_sec: 1.5, duration_sec: 0.5, mode: 'C', version: 1, shot_type: 'wide', frames: 'first' },
    { id: 'P20', scene: 'S1', start_sec: 1.5, end_sec: 2.5, duration_sec: 1, mode: 'A', version: 1, shot_type: 'wide', frames: 'first_last' },
    { id: 'P21', scene: 'S2', start_sec: 2.5, end_sec: 3.5, duration_sec: 1, mode: 'A', version: 1, shot_type: 'wide', frames: 'first_last' },
  ];
  writeFileSync(join(filmDir, 'shots.json'), `${JSON.stringify({ schema: 1, shots }, null, 2)}\n`);

  grantSignedBudget(filmDir, signing, { gate: 'g1', images: 20, videos: 10, videoSec: 60, videoModel: 'minimax-h3' });

  // board 分段要求每段 10–30 秒；shots.json 中 P19 契约 1.0s @ 24fps = 24 帧（用于快速夹具验证精确帧数对齐）
  const boardDir = createBoard(root, [
    { scene: 'S1', shots: [{ id: 'P19', seconds: 4 }, { id: 'C1', seconds: 4 }, { id: 'P20', seconds: 4 }] },
    { scene: 'S2', shots: [{ id: 'P21', seconds: 10 }] },
  ]);

  const createdAt = new Date().toISOString();

  // P19 第 1 稿（同段早先草稿，纯黄色）
  const p19V1Rel = 'shots/P19/v1/P19-v1.mp4';
  makeSolidClip(join(filmDir, p19V1Rel), { color: 'yellow', frames: 24, fps: 24 });
  const p19V1Sha = sha256File(join(filmDir, p19V1Rel));
  appendOrderRecord(filmDir, {
    type: 'order', phase: 'draft', step: 'video', service: 'mivo', video_model: 'minimax-h3',
    shot: 'P19', segment: '1', version: 1, resolution: '480p', order_id: 'draft-P19-v1', duration_sec: 1, created_at: createdAt,
  });
  appendOrderRecord(filmDir, {
    type: 'collect', source: 'collect', order_id: 'draft-P19-v1', shot: 'P19', step: 'video',
    files: [{ path: p19V1Rel, sha256: p19V1Sha }],
  });

  // P19 第 3 稿（收取 48 帧纯红 + order trim 裁到 24 帧）
  const p19RawRel = 'shots/P19/v3/P19-raw.mp4';
  makeSolidClip(join(filmDir, p19RawRel), { color: 'red', frames: 48, fps: 24 });
  const p19RawSha = sha256File(join(filmDir, p19RawRel));
  appendOrderRecord(filmDir, {
    type: 'order', phase: 'draft', step: 'video', service: 'mivo', video_model: 'minimax-h3',
    shot: 'P19', segment: '1', version: 3, resolution: '480p', order_id: 'draft-P19-v3', duration_sec: 1, created_at: createdAt,
  });
  appendOrderRecord(filmDir, {
    type: 'collect', source: 'collect', order_id: 'draft-P19-v3', shot: 'P19', step: 'video',
    files: [{ path: p19RawRel, sha256: p19RawSha }],
  });
  const trimRes = runVs(
    ['order', 'trim', '--film', filmDir, '--order', 'draft-P19-v3', '--start', '0', '--end', '23', '--json'],
    env,
  );
  assert.equal(trimRes.status, 0, trimRes.stderr || trimRes.stdout);
  const trimOut = JSON.parse(trimRes.stdout);
  const p19TrimRel = trimOut.record.files[0].path;
  const p19TrimSha = trimOut.record.files[0].sha256;

  // C1 本机渲染镜（12 帧纯绿）
  const c1Rel = 'shots/C1/v1/C1-render.mov';
  makeSolidClip(join(filmDir, c1Rel), { color: 'green', frames: 12, fps: 24, prores: true });
  appendRenderRecord(filmDir, {
    shot: 'C1', version: 1, files: [c1Rel],
    sceneSha256: '1'.repeat(64), chromeVersion: '130.0.0.0', threeVersion: '0.170.0',
    frameCount: 12, width: 160, height: 90, fps: 24,
  });

  // P20 无派生记录的新制镜（24 帧纯白）
  const p20Rel = 'shots/P20/v1/P20-draft.mp4';
  makeSolidClip(join(filmDir, p20Rel), { color: 'white', frames: 24, fps: 24 });
  const p20Sha = sha256File(join(filmDir, p20Rel));
  appendOrderRecord(filmDir, {
    type: 'order', phase: 'draft', step: 'video', service: 'mivo', video_model: 'minimax-h3',
    shot: 'P20', segment: '1', version: 1, resolution: '480p', order_id: 'draft-P20-v1', duration_sec: 1, created_at: createdAt,
  });
  appendOrderRecord(filmDir, {
    type: 'collect', source: 'collect', order_id: 'draft-P20-v1', shot: 'P20', step: 'video',
    files: [{ path: p20Rel, sha256: p20Sha }],
  });

  // P21 分段 2 的新制镜（24 帧青色）
  const p21Rel = 'shots/P21/v1/P21-draft.mp4';
  makeSolidClip(join(filmDir, p21Rel), { color: 'cyan', frames: 24, fps: 24 });
  const p21Sha = sha256File(join(filmDir, p21Rel));
  appendOrderRecord(filmDir, {
    type: 'order', phase: 'draft', step: 'video', service: 'mivo', video_model: 'minimax-h3',
    shot: 'P21', segment: '2', version: 1, resolution: '480p', order_id: 'draft-P21-v1', duration_sec: 1, created_at: createdAt,
  });
  appendOrderRecord(filmDir, {
    type: 'collect', source: 'collect', order_id: 'draft-P21-v1', shot: 'P21', step: 'video',
    files: [{ path: p21Rel, sha256: p21Sha }],
  });

  return {
    filmDir,
    boardDir,
    signing,
    p19V1Rel,
    p19V1Sha,
    p19RawRel,
    p19RawSha,
    p19TrimRel,
    p19TrimSha,
    p20Rel,
    p20Sha,
    p21Rel,
    p21Sha,
    c1Rel,
  };
}

function writeDeriveJson(filmDir, relPath, doc) {
  const abs = join(filmDir, relPath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, `${JSON.stringify(doc, null, 2)}\n`);
  return abs;
}

test('SC1 合法单稿派生记录（裁帧源稿、可复现命令）进分段预览：采用派生输出、写明来路、零新增订单与额度不变', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const tmp = createTempEnv('vs-derive-preview-ok-');
  t.after(tmp.cleanup);
  const fx = createDerivePreviewFixture(tmp.root, tmp.env);

  // 为 P19 生成 24 帧纯蓝派生输出（与原裁帧纯红明显区分）
  const derivedRel = 'shots/P19/v3/P19-fixed.mp4';
  const derivedAbs = makeSolidClip(join(fx.filmDir, derivedRel), { color: 'blue', frames: 24, fps: 24 });
  const derivedSha = sha256File(derivedAbs);

  writeDeriveJson(fx.filmDir, 'edit/P19-derive.json', {
    type: 'derive',
    shot: 'P19',
    source: { path: fx.p19TrimRel, sha256: fx.p19TrimSha },
    output: { path: derivedRel, sha256: derivedSha },
    process: { command: 'ffmpeg -i shots/P19/v3/P19-raw.trim-f0-f23.mp4 -vf eq=saturation=1.1 shots/P19/v3/P19-fixed.mp4' },
  });

  const rowsBefore = readOrders(fx.filmDir);
  const orderCountBefore = rowsBefore.filter((r) => r.type === 'order').length;
  const budgetBefore = computeBudgetUsage(rowsBefore);

  const res = runVs(
    ['assemble', '--film', fx.filmDir, '--board', fx.boardDir, '--segment', '1', '--min-free-bytes', '1'],
    tmp.env,
  );
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const preview = JSON.parse(res.stdout);

  // 帧数 = P19(24) + C1(12) + P20(24) = 60
  const previewPath = join(fx.filmDir, preview.video);
  assert.equal(countPassthroughFrames(previewPath).frameCount, 60);

  // 第 4 帧属 P19：必须为派生输出的纯蓝色（B > 200, R < 40），而非原裁帧的纯红色
  const [rP19, gP19, bP19] = sampleFrameRgb(previewPath, 4);
  assert.ok(bP19 > 200 && rP19 < 40 && gP19 < 40, `P19 应为派生蓝色，实际 rgb=${[rP19, gP19, bP19]}`);
  // 第 28 帧属 C1 本机渲染镜（绿色）
  const [rC1, gC1, bC1] = sampleFrameRgb(previewPath, 28);
  assert.ok(gC1 > 100 && rC1 < 40 && bC1 < 40, `C1 应为绿色，实际 rgb=${[rC1, gC1, bC1]}`);
  // 第 40 帧属 P20 无派生新制镜（白色）
  const [rP20, gP20, bP20] = sampleFrameRgb(previewPath, 40);
  assert.ok(rP20 > 200 && gP20 > 200 && bP20 > 200, `P20 应为白色，实际 rgb=${[rP20, gP20, bP20]}`);

  // preview 记录含 derive_record、源稿单号与源稿指纹
  assert.deepEqual(preview.drafts, ['draft-P19-v3', 'draft-P20-v1']);
  assert.equal(preview.renders.length, 1);
  assert.equal(preview.renders[0].shot, 'C1');
  assert.equal(preview.derives.length, 1);
  assert.deepEqual(preview.derives[0], {
    shot: 'P19',
    derive_record: 'edit/P19-derive.json',
    derive_record_sha256: sha256File(join(fx.filmDir, 'edit', 'P19-derive.json')),
    source_order_id: 'draft-P19-v3',
    source_path: fx.p19TrimRel,
    source_sha256: fx.p19TrimSha,
    output_path: derivedRel,
    output_sha256: derivedSha,
    frame_count: 24,
    manual_no_script: false,
    reproducible: true,
  });

  // 账本仅追加 1 条 preview，不新增任何 order 行，额度不变
  const rowsAfter = readOrders(fx.filmDir);
  assert.equal(rowsAfter.length, rowsBefore.length + 1);
  assert.equal(rowsAfter[rowsAfter.length - 1].type, 'preview');
  assert.equal(rowsAfter.filter((r) => r.type === 'order').length, orderCountBefore);
  assert.deepEqual(computeBudgetUsage(rowsAfter), budgetBefore);
});

test('SC1 合法派生支持同镜同段早先草稿单，无脚本手修派生在 preview 中显式标明不可复现', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const tmp = createTempEnv('vs-derive-preview-manual-');
  t.after(tmp.cleanup);
  const fx = createDerivePreviewFixture(tmp.root, tmp.env);

  // 源稿取同镜同段早先草稿 draft-P19-v1（收取产物），并按无脚本手修格式登记参数与蒙版
  const derivedRel = 'shots/P19/v1/P19-manual-fix.mp4';
  const derivedAbs = makeSolidClip(join(fx.filmDir, derivedRel), { color: 'magenta', frames: 24, fps: 24 });
  const derivedSha = sha256File(derivedAbs);

  const paramsRel = 'edit/p19-manual-params.json';
  mkdirSync(join(fx.filmDir, 'edit'), { recursive: true });
  writeFileSync(join(fx.filmDir, paramsRel), JSON.stringify({ blend: 0.5 }) + '\n');
  const paramsSha = sha256File(join(fx.filmDir, paramsRel));

  const maskRel = 'edit/masks-p19/m001.png';
  mkdirSync(join(fx.filmDir, 'edit', 'masks-p19'), { recursive: true });
  writeFileSync(join(fx.filmDir, maskRel), Buffer.from('mask-bytes-001'));
  const maskSha = sha256File(join(fx.filmDir, maskRel));

  writeDeriveJson(fx.filmDir, 'edit/P19-derive.json', {
    type: 'derive',
    shot: 'P19',
    source: { path: fx.p19V1Rel, sha256: fx.p19V1Sha },
    output: { path: derivedRel, sha256: derivedSha },
    process: {
      manual_no_script: true,
      params_file: { path: paramsRel, sha256: paramsSha },
      masks: {
        dir: 'edit/masks-p19',
        count: 1,
        files: [{ path: maskRel, sha256: maskSha }],
      },
    },
  });

  const res = runVs(
    ['assemble', '--film', fx.filmDir, '--board', fx.boardDir, '--segment', '1', '--min-free-bytes', '1'],
    tmp.env,
  );
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const preview = JSON.parse(res.stdout);
  assert.deepEqual(preview.drafts, ['draft-P19-v1', 'draft-P20-v1']);
  assert.equal(preview.derives.length, 1);
  assert.equal(preview.derives[0].source_order_id, 'draft-P19-v1');
  assert.equal(preview.derives[0].manual_no_script, true);
  assert.equal(preview.derives[0].reproducible, false);
  assert.equal(preview.derives[0].category, '手修、不可复现');
});

test('SC1 非法派生记录（他镜/他段/账本外/改字节/帧数不符/坏 JSON）各自拒绝出预览、不回退且片子目录不留预览文件', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;

  const cases = [
    {
      name: '记录内 shot 字段指向别的镜头（edit/P19-derive.json 写 shot=P20）',
      setup(fx) {
        const outRel = 'shots/P20/v1/P20-derived.mp4';
        const outAbs = makeSolidClip(join(fx.filmDir, outRel), { color: 'blue', frames: 24, fps: 24 });
        writeDeriveJson(fx.filmDir, 'edit/P19-derive.json', {
          type: 'derive',
          shot: 'P20',
          source: { path: fx.p20Rel, sha256: fx.p20Sha },
          output: { path: outRel, sha256: sha256File(outAbs) },
          process: { command: 'ffmpeg -i in.mp4 out.mp4' },
        });
      },
      pattern: /镜头（P20）与本镜不符/,
    },
    {
      name: '源稿属于别的镜头（P20）',
      setup(fx) {
        const outRel = 'shots/P19/v3/P19-from-p20.mp4';
        const outAbs = makeSolidClip(join(fx.filmDir, outRel), { color: 'blue', frames: 24, fps: 24 });
        writeDeriveJson(fx.filmDir, 'edit/P19-derive.json', {
          type: 'derive',
          shot: 'P19',
          source: { path: fx.p20Rel, sha256: fx.p20Sha },
          output: { path: outRel, sha256: sha256File(outAbs) },
          process: { command: 'ffmpeg -i in.mp4 out.mp4' },
        });
      },
      pattern: /源稿账本镜头（P20）不符/,
    },
    {
      name: '源稿属于本镜别的分段（segment 2）',
      setup(fx) {
        const seg2Rel = 'shots/P19/v4/P19-seg2.mp4';
        const seg2Abs = makeSolidClip(join(fx.filmDir, seg2Rel), { color: 'orange', frames: 24, fps: 24 });
        const seg2Sha = sha256File(seg2Abs);
        appendOrderRecord(fx.filmDir, {
          type: 'order', phase: 'draft', step: 'video', service: 'mivo', video_model: 'minimax-h3',
          shot: 'P19', segment: '2', version: 4, resolution: '480p', order_id: 'draft-P19-seg2', duration_sec: 1,
          created_at: new Date().toISOString(),
        });
        appendOrderRecord(fx.filmDir, {
          type: 'collect', source: 'collect', order_id: 'draft-P19-seg2', shot: 'P19', step: 'video',
          files: [{ path: seg2Rel, sha256: seg2Sha }],
        });
        const outRel = 'shots/P19/v4/P19-seg2-derived.mp4';
        const outAbs = makeSolidClip(join(fx.filmDir, outRel), { color: 'blue', frames: 24, fps: 24 });
        writeDeriveJson(fx.filmDir, 'edit/P19-derive.json', {
          type: 'derive',
          shot: 'P19',
          source: { path: seg2Rel, sha256: seg2Sha },
          output: { path: outRel, sha256: sha256File(outAbs) },
          process: { command: 'ffmpeg -i in.mp4 out.mp4' },
        });
      },
      pattern: /属于分段 2 草稿单.*不属于当前分段 1/,
    },
    {
      name: '源稿不在账本中（账本外源稿）',
      setup(fx) {
        const outsideRel = 'shots/P19/v3/outside.mp4';
        const outsideAbs = makeSolidClip(join(fx.filmDir, outsideRel), { color: 'purple', frames: 24, fps: 24 });
        const outRel = 'shots/P19/v3/P19-from-outside.mp4';
        const outAbs = makeSolidClip(join(fx.filmDir, outRel), { color: 'blue', frames: 24, fps: 24 });
        writeDeriveJson(fx.filmDir, 'edit/P19-derive.json', {
          type: 'derive',
          shot: 'P19',
          source: { path: outsideRel, sha256: sha256File(outsideAbs) },
          output: { path: outRel, sha256: sha256File(outAbs) },
          process: { command: 'ffmpeg -i in.mp4 out.mp4' },
        });
      },
      pattern: /orders\.jsonl 中没有合法来路/,
    },
    {
      name: '源稿是手工 import 而非草稿单收取或裁帧',
      setup(fx) {
        const impRel = 'shots/P19/v3/manual-import.mp4';
        const impAbs = makeSolidClip(join(fx.filmDir, impRel), { color: 'purple', frames: 24, fps: 24 });
        const impSha = sha256File(impAbs);
        appendOrderRecord(fx.filmDir, {
          type: 'import', source: 'import', shot: 'P19',
          files: [{ path: impRel, sha256: impSha }],
        });
        const outRel = 'shots/P19/v3/P19-from-import.mp4';
        const outAbs = makeSolidClip(join(fx.filmDir, outRel), { color: 'blue', frames: 24, fps: 24 });
        writeDeriveJson(fx.filmDir, 'edit/P19-derive.json', {
          type: 'derive',
          shot: 'P19',
          source: { path: impRel, sha256: impSha },
          output: { path: outRel, sha256: sha256File(outAbs) },
          process: { command: 'ffmpeg -i in.mp4 out.mp4' },
        });
      },
      pattern: /不属于本镜本段任何草稿单的收取或裁帧产物/,
    },
    {
      name: '派生输出文件写入后被改 1 字节（指纹不符）',
      setup(fx) {
        const outRel = 'shots/P19/v3/P19-tampered.mp4';
        const outAbs = makeSolidClip(join(fx.filmDir, outRel), { color: 'blue', frames: 24, fps: 24 });
        const declaredSha = sha256File(outAbs);
        writeDeriveJson(fx.filmDir, 'edit/P19-derive.json', {
          type: 'derive',
          shot: 'P19',
          source: { path: fx.p19TrimRel, sha256: fx.p19TrimSha },
          output: { path: outRel, sha256: declaredSha },
          process: { command: 'ffmpeg -i in.mp4 out.mp4' },
        });
        const buf = Buffer.from(readFileSync(outAbs));
        buf[buf.length - 1] ^= 0xff;
        writeFileSync(outAbs, buf);
      },
      pattern: /输出哈希不符/,
    },
    {
      name: '派生输出实测帧数不等于契约（20 帧 vs 24 帧）',
      setup(fx) {
        const outRel = 'shots/P19/v3/P19-wrong-frames.mp4';
        const outAbs = makeSolidClip(join(fx.filmDir, outRel), { color: 'blue', frames: 20, fps: 24 });
        writeDeriveJson(fx.filmDir, 'edit/P19-derive.json', {
          type: 'derive',
          shot: 'P19',
          source: { path: fx.p19TrimRel, sha256: fx.p19TrimSha },
          output: { path: outRel, sha256: sha256File(outAbs) },
          process: { command: 'ffmpeg -i in.mp4 out.mp4' },
        });
      },
      pattern: /实测帧数与契约不符 P19（实测 20，契约 24）/,
    },
    {
      name: '派生记录不是合法 JSON',
      setup(fx) {
        mkdirSync(join(fx.filmDir, 'edit'), { recursive: true });
        writeFileSync(join(fx.filmDir, 'edit', 'P19-derive.json'), '{ broken json');
      },
      pattern: /不是合法 JSON/,
    },
  ];

  for (const tc of cases) {
    const tmp = createTempEnv('vs-derive-preview-reject-');
    try {
      const fx = createDerivePreviewFixture(tmp.root, tmp.env);
      tc.setup(fx);
      const ledgerBefore = readFileSync(join(fx.filmDir, 'orders.jsonl'), 'utf8');
      const budgetBefore = computeBudgetUsage(readOrders(fx.filmDir));

      const res = runVs(
        ['assemble', '--film', fx.filmDir, '--board', fx.boardDir, '--segment', '1', '--min-free-bytes', '1'],
        tmp.env,
      );
      assert.equal(res.status, 2, `${tc.name} 应退出 2，实际 ${res.status}: ${res.stdout} ${res.stderr}`);
      const combined = `${res.stdout}\n${res.stderr}`;
      assert.match(combined, tc.pattern, `${tc.name} 报错不匹配: ${combined}`);
      assert.deepEqual(listPreviewArtifacts(fx.filmDir), [], `${tc.name} 片子目录不应残留预览文件`);
      assert.equal(readFileSync(join(fx.filmDir, 'orders.jsonl'), 'utf8'), ledgerBefore, `${tc.name} 账本不应变化`);
      assert.deepEqual(computeBudgetUsage(readOrders(fx.filmDir)), budgetBefore, `${tc.name} 额度不应变化`);
    } finally {
      tmp.cleanup();
    }
  }
});

test('SC1 无派生记录的新制镜、本机渲染镜与映射入剪镜预览行为与改动前一致', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;

  // 1. 无派生记录的新制镜 + 本机渲染镜
  const tmp1 = createTempEnv('vs-derive-preview-plain-');
  t.after(tmp1.cleanup);
  const fx = createDerivePreviewFixture(tmp1.root, tmp1.env);
  const resPlain = runVs(
    ['assemble', '--film', fx.filmDir, '--board', fx.boardDir, '--segment', '1', '--min-free-bytes', '1'],
    tmp1.env,
  );
  assert.equal(resPlain.status, 0, resPlain.stderr || resPlain.stdout);
  const previewPlain = JSON.parse(resPlain.stdout);
  assert.equal(previewPlain.derives, undefined, '无派生镜时 preview 不应写 derives 字段');
  assert.deepEqual(previewPlain.drafts, ['draft-P19-v3', 'draft-P20-v1']);
  assert.equal(previewPlain.renders.length, 1);
  // 第 4 帧属 P19 原裁帧（纯红色）
  const [r, g, b] = sampleFrameRgb(join(fx.filmDir, previewPlain.video), 4);
  assert.ok(r > 200 && g < 40 && b < 40, `无派生记录时 P19 应为原裁帧红色，实际 rgb=${[r, g, b]}`);

  // 2. 映射入剪镜（legacy_map）：预览保持使用映射入剪片段并带 legacy_map_sha256，不写 derives
  const tmp2 = createTempEnv('vs-derive-preview-mapped-');
  t.after(tmp2.cleanup);
  const v8 = buildLegacyV8Fixture(tmp2.root);
  const { filmDir: dir, boardDir } = v8;
  const groups = JSON.parse(readFileSync(join(boardDir, 'approved.json'), 'utf8')).segments.data;
  const clip = join(boardDir, 'board', 'preview.mp4');
  const clipSha = sha256File(clip);
  const rows = readOrders(dir);
  const now = Date.now();
  const day = 86400000;
  for (const row of rows) {
    if (row.type === 'order') row.created_at = new Date(now - day).toISOString();
  }
  writeFileSync(join(dir, 'orders.jsonl'), `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  const entries = [];
  const items = [];
  const shots = readShots(dir);
  for (const [index, group] of groups.entries()) {
    for (const shot of group.ids) {
      const spec = shots.find((s) => s.id === shot);
      const local = spec.mode === 'C';
      const receipt = rows.findLast((row) => row.shot === shot && row.type === 'collect' && row.step === 'video');
      const render = rows.findLast((row) => row.shot === shot && row.step === 'render');
      const file = (local ? render : receipt).files[0];
      const draft = local
        ? null
        : {
            message_id: receipt.platform_order_id ?? receipt.order_id,
            source_draft: file.path,
            expires_utc: new Date(now + 5 * day).toISOString(),
          };
      items.push({ shot, mivo_drafts: local ? [] : [draft] });
      entries.push({
        shot,
        prod_segment: String(index + 1),
        card_segment: 'old',
        card: clipSha.slice(0, 12),
        cut_file: file.path,
        cut_sha256: file.sha256,
        ...(local
          ? { kind: 'local' }
          : {
              order_id: receipt.order_id,
              platform_draft_id: draft.message_id,
              source_draft: file.path,
              expires_utc: draft.expires_utc,
            }),
      });
      if (local) {
        const scene = join(dir, 'shots', shot, 'scene');
        appendRenderRecord(dir, {
          shot,
          version: spec.version,
          files: [render.files[0].path],
          frameCount: render.frame_count,
          sceneSha256: sceneSourceSha256(scene).sha256,
          chromeVersion: '1',
          threeVersion: '1',
        });
      }
    }
  }
  const mapPath = join(dir, 'map.json');
  const manifestPath = join(dir, 'manifest.json');
  writeFileSync(mapPath, JSON.stringify({ entries }));
  writeFileSync(
    manifestPath,
    JSON.stringify({ cards: [{ segment: 'old', sha256: clipSha, video: relative(dir, clip), shots: items.map((i) => i.shot), items }] }),
  );
  const reg = runStep(v8, 'vs.mjs', ['order', 'legacy-map', '--film', dir, '--map', mapPath, '--manifest', manifestPath, '--json']);
  assert.equal(reg.status, 0, reg.stderr || reg.stdout);
  const mappedPrev = runStep(v8, 'vs.mjs', ['assemble', '--film', dir, '--board', boardDir, '--segment', '1', '--min-free-bytes', '1', '--json']);
  assert.equal(mappedPrev.status, 0, mappedPrev.stderr || mappedPrev.stdout);
  const mappedOut = JSON.parse(mappedPrev.stdout);
  assert.ok(mappedOut.legacy_map_sha256);
  assert.equal(mappedOut.derives, undefined);
});

test('SC2 qc-program 与 qc pack --video 接收合法派生输出时 program.json 含 derived_from；手修标明不可复现；裁帧输入 trimmed_from 不变', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const e = setupVisionEnv('vs-derive-qc-', [1]);
  t.after(e.cleanup);

  // S06 契约在 setupVisionEnv 中为 2.0s @ 24fps（48 帧）
  const shotsDoc = JSON.parse(readFileSync(join(e.filmDir, 'shots.json'), 'utf8'));
  const s06 = shotsDoc.shots.find((s) => s.id === 'S06');
  const filmDoc = JSON.parse(readFileSync(join(e.filmDir, 'film.json'), 'utf8'));
  const contractFrames = Math.round(Number(s06.duration_sec) * Number(filmDoc.fps));

  // 1. 下单收取一个超长片段，再 order trim 裁到契约帧数
  const rawRel = 'shots/S06/v1/S06-raw.mp4';
  const rawAbs = join(e.filmDir, rawRel);
  generateSmoothClip(rawAbs, { frames: contractFrames + 12, fps: filmDoc.fps, audioFreqHz: null });
  const rawSha = sha256File(rawAbs);
  appendOrderRecord(e.filmDir, {
    type: 'order', phase: 'draft', step: 'video', service: 'mivo', video_model: 'minimax-h3',
    shot: 'S06', segment: '1', version: 1, resolution: '480p', order_id: 'draft-S06-v1',
    duration_sec: s06.duration_sec, created_at: new Date().toISOString(),
  });
  appendOrderRecord(e.filmDir, {
    type: 'collect', source: 'collect', order_id: 'draft-S06-v1', shot: 'S06', step: 'video',
    files: [{ path: rawRel, sha256: rawSha }],
  });

  const trimRes = runVs(
    ['order', 'trim', '--film', e.filmDir, '--order', 'draft-S06-v1', '--start', '0', '--end', String(contractFrames - 1), '--json'],
    e.env,
  );
  assert.equal(trimRes.status, 0, trimRes.stderr || trimRes.stdout);
  const trimRec = JSON.parse(trimRes.stdout).record;
  const trimmedRel = trimRec.files[0].path;
  const trimmedAbs = join(e.filmDir, trimmedRel);
  const trimmedSha = trimRec.files[0].sha256;

  // 2. 对裁帧片段跑 qc-program：trimmed_from 与改动前一致，不含 derived_from
  const qcTrim = runVs(
    ['qc-program', '--film', e.filmDir, '--shot', 'S06', '--attempt', '1', '--video', trimmedAbs, '--json'],
    e.env,
  );
  const trimProgramPath = join(e.filmDir, 'qc', 'S06', 'v1', 'program.json');
  assert.ok(existsSync(trimProgramPath), qcTrim.stderr || qcTrim.stdout);
  const trimProgram = JSON.parse(readFileSync(trimProgramPath, 'utf8'));
  assert.deepEqual(trimProgram.input.trimmed_from, {
    order_id: 'draft-S06-v1',
    source_file: rawRel,
    source_sha256: rawSha,
    start_frame: 0,
    end_frame: contractFrames - 1,
  });
  assert.equal(trimProgram.input.derived_from, undefined);

  // 3. 构造可复现单稿派生输出，跑 qc-program 与 qc pack --kind video --video
  const derivedRel = 'shots/S06/v1/S06-derived.mp4';
  const derivedAbs = join(e.filmDir, derivedRel);
  makeSolidClip(derivedAbs, { color: 'navy', frames: contractFrames, fps: filmDoc.fps });
  const derivedSha = sha256File(derivedAbs);
  writeDeriveJson(e.filmDir, 'edit/S06-derive.json', {
    type: 'derive',
    shot: 'S06',
    source: { path: trimmedRel, sha256: trimmedSha },
    output: { path: derivedRel, sha256: derivedSha },
    process: { command: 'ffmpeg -i trimmed.mp4 -vf eq=brightness=0.05 shots/S06/v1/S06-derived.mp4' },
  });

  const qcDerive = runVs(
    ['qc-program', '--film', e.filmDir, '--shot', 'S06', '--attempt', '2', '--video', derivedAbs, '--json'],
    e.env,
  );
  const deriveProgramPath = join(e.filmDir, 'qc', 'S06', 'v2', 'program.json');
  assert.ok(existsSync(deriveProgramPath), qcDerive.stderr || qcDerive.stdout);
  const deriveProgram = JSON.parse(readFileSync(deriveProgramPath, 'utf8'));
  assert.equal(deriveProgram.input.trimmed_from, undefined);
  assert.deepEqual(deriveProgram.input.derived_from, {
    derive_record: 'edit/S06-derive.json',
    order_id: 'draft-S06-v1',
    source_file: trimmedRel,
    source_sha256: trimmedSha,
    manual_no_script: false,
    reproducible: true,
  });

  // qc pack --kind video --video 接入派生输出与含 derived_from 的 program.json 正常出包
  const packRes = runVs(
    ['qc', 'pack', '--film', e.filmDir, '--shot', 'S06', '--attempt', '2', '--kind', 'video', '--video', derivedAbs, '--json'],
    e.env,
  );
  assert.equal(packRes.status, 0, packRes.stderr || packRes.stdout);

  // 4. 无脚本手修派生输出：program.json 的 derived_from 显式标明手修不可复现
  const manualRel = 'shots/S06/v1/S06-manual.mp4';
  const manualAbs = join(e.filmDir, manualRel);
  makeSolidClip(manualAbs, { color: 'teal', frames: contractFrames, fps: filmDoc.fps });
  const manualSha = sha256File(manualAbs);
  const paramsRel = 'edit/s06-params.json';
  writeFileSync(join(e.filmDir, paramsRel), JSON.stringify({ fix: 'patch' }) + '\n');
  const maskRel = 'edit/masks-s06/m1.png';
  mkdirSync(join(e.filmDir, 'edit', 'masks-s06'), { recursive: true });
  writeFileSync(join(e.filmDir, maskRel), Buffer.from('mask-s06'));
  writeDeriveJson(e.filmDir, 'edit/S06-derive.json', {
    type: 'derive',
    shot: 'S06',
    source: { path: trimmedRel, sha256: trimmedSha },
    output: { path: manualRel, sha256: manualSha },
    process: {
      manual_no_script: true,
      params_file: { path: paramsRel, sha256: sha256File(join(e.filmDir, paramsRel)) },
      masks: {
        dir: 'edit/masks-s06',
        count: 1,
        files: [{ path: maskRel, sha256: sha256File(join(e.filmDir, maskRel)) }],
      },
    },
  });

  runVs(['qc-program', '--film', e.filmDir, '--shot', 'S06', '--attempt', '3', '--video', manualAbs, '--json'], e.env);
  const manualProgram = JSON.parse(readFileSync(join(e.filmDir, 'qc', 'S06', 'v3', 'program.json'), 'utf8'));
  assert.deepEqual(manualProgram.input.derived_from, {
    derive_record: 'edit/S06-derive.json',
    order_id: 'draft-S06-v1',
    source_file: trimmedRel,
    source_sha256: trimmedSha,
    manual_no_script: true,
    reproducible: false,
    category: '手修、不可复现',
  });

  // 5. 篡改派生记录输出指纹后，program.json 不得写 derived_from
  writeDeriveJson(e.filmDir, 'edit/S06-derive.json', {
    type: 'derive',
    shot: 'S06',
    source: { path: trimmedRel, sha256: trimmedSha },
    output: { path: manualRel, sha256: '0'.repeat(64) },
    process: { command: 'ffmpeg -i in.mp4 out.mp4' },
  });
  runVs(['qc-program', '--film', e.filmDir, '--shot', 'S06', '--attempt', '4', '--video', manualAbs, '--json'], e.env);
  const badProgram = JSON.parse(readFileSync(join(e.filmDir, 'qc', 'S06', 'v4', 'program.json'), 'utf8'));
  assert.equal(badProgram.input.derived_from, undefined);
});

test('深审回归 P1/P2：早先草稿派生卡支持回复与升档、出卡后换稿或篡改失效；矛盾帧数、冲突/空记录、同指纹串单与非草稿/硬链质检均拦截', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;

  // 1. P1 回归：P19 v1 与 v3 并存而派生选用 v1，预览后可 reply（要改 / 通过）并 upgrade v1；出卡后下新草稿或篡改输出即失效
  {
    const tmp = createTempEnv('vs-derive-p1-reply-');
    t.after(tmp.cleanup);
    const fx = createDerivePreviewFixture(tmp.root, tmp.env);
    const derivedRel = 'shots/P19/v1/P19-from-v1.mp4';
    const derivedAbs = makeSolidClip(join(fx.filmDir, derivedRel), { color: 'magenta', frames: 24, fps: 24 });
    writeDeriveJson(fx.filmDir, 'edit/P19-derive.json', {
      type: 'derive',
      shot: 'P19',
      source: { path: fx.p19V1Rel, sha256: fx.p19V1Sha },
      output: { path: derivedRel, sha256: sha256File(derivedAbs) },
      process: { command: 'ffmpeg -i v1.mp4 out.mp4' },
    });

    const prevRes = runVs(
      ['assemble', '--film', fx.filmDir, '--board', fx.boardDir, '--segment', '1', '--min-free-bytes', '1'],
      tmp.env,
    );
    assert.equal(prevRes.status, 0, prevRes.stderr || prevRes.stdout);
    const preview = JSON.parse(prevRes.stdout);
    assert.deepEqual(preview.drafts, ['draft-P19-v1', 'draft-P20-v1']);

    // 回复「要改」可正常登记
    const now = Date.now();
    const redoReply = draftAction(fx.filmDir, 'reply', {
      reply: {
        role: 'user',
        segment: '1',
        card: preview.card,
        message_id: 'msg-redo-1',
        decision: '要改',
        redo: ['P19'],
      },
    }, now, { env: tmp.env, pubPath: fx.signing.pubPath });
    assert.equal(redoReply.decision, '要改');

    // 重新出卡并回复「通过」+ 升档 draft-P19-v1
    const prev2Res = runVs(
      ['assemble', '--film', fx.filmDir, '--board', fx.boardDir, '--segment', '1', '--min-free-bytes', '1'],
      tmp.env,
    );
    assert.equal(prev2Res.status, 0, prev2Res.stderr || prev2Res.stdout);
    const preview2 = JSON.parse(prev2Res.stdout);
    const passReply = draftAction(fx.filmDir, 'reply', {
      reply: {
        role: 'user',
        segment: '1',
        card: preview2.card,
        message_id: 'msg-pass-2',
        decision: '通过',
        redo: [],
      },
    }, now + 1000, { env: tmp.env, pubPath: fx.signing.pubPath });
    assert.equal(passReply.decision, '通过');

    const up = draftAction(
      fx.filmDir,
      'upgrade',
      { draft: 'draft-P19-v1', order: 'up-P19-v1-1080p' },
      now + 2000,
      { env: fx.signing.envVerify, pubPath: fx.signing.pubPath, storage: { minFreeBytes: 1 } },
    );
    assert.equal(up.order.draft_id, 'draft-P19-v1');

    // 篡改派生输出后，旧预览卡不能再用于同段其他草稿升档
    const origBytes = readFileSync(derivedAbs);
    const tampered = Buffer.from(origBytes);
    tampered[tampered.length - 1] ^= 0xff;
    writeFileSync(derivedAbs, tampered);
    assert.throws(
      () => draftAction(
        fx.filmDir,
        'upgrade',
        { draft: 'draft-P20-v1', order: 'up-P20-tampered' },
        now + 3000,
        { env: fx.signing.envVerify, pubPath: fx.signing.pubPath, storage: { minFreeBytes: 1 } },
      ),
      /预览卡派生记录或输出已变更/,
    );
    writeFileSync(derivedAbs, origBytes);

    // 出卡后本镜新下草稿单（draft-P19-v4），旧预览卡立即失效
    appendOrderRecord(fx.filmDir, {
      type: 'order', phase: 'draft', step: 'video', service: 'mivo', video_model: 'minimax-h3',
      shot: 'P19', segment: '1', version: 4, resolution: '480p', order_id: 'draft-P19-v4', duration_sec: 1,
      created_at: new Date(now + 4000).toISOString(),
    });
    assert.throws(
      () => draftAction(
        fx.filmDir,
        'upgrade',
        { draft: 'draft-P20-v1', order: 'up-P20-after-new-draft' },
        now + 5000,
        { env: fx.signing.envVerify, pubPath: fx.signing.pubPath, storage: { minFreeBytes: 1 } },
      ),
      /出卡后该镜已有新草稿，预览卡已失效/,
    );
  }

  // 2. P2-2 回归：shots.json 附带矛盾 expected_frames=20 不得覆盖 duration_sec*fps=24
  {
    const tmp = createTempEnv('vs-derive-p2-frames-');
    t.after(tmp.cleanup);
    const fx = createDerivePreviewFixture(tmp.root, tmp.env);
    const shotsPath = join(fx.filmDir, 'shots.json');
    const shotsDoc = JSON.parse(readFileSync(shotsPath, 'utf8'));
    shotsDoc.shots.find((s) => s.id === 'P19').expected_frames = 20;
    writeFileSync(shotsPath, `${JSON.stringify(shotsDoc, null, 2)}\n`);

    const outRel = 'shots/P19/v3/P19-20f.mp4';
    const outAbs = makeSolidClip(join(fx.filmDir, outRel), { color: 'blue', frames: 20, fps: 24 });
    writeDeriveJson(fx.filmDir, 'edit/P19-derive.json', {
      type: 'derive',
      shot: 'P19',
      source: { path: fx.p19TrimRel, sha256: fx.p19TrimSha },
      output: { path: outRel, sha256: sha256File(outAbs) },
      process: { command: 'ffmpeg -i in.mp4 out.mp4' },
    });
    const res = runVs(
      ['assemble', '--film', fx.filmDir, '--board', fx.boardDir, '--segment', '1', '--min-free-bytes', '1'],
      tmp.env,
    );
    assert.equal(res.status, 2);
    assert.match(`${res.stdout}\n${res.stderr}`, /契约字段 expected_frames.*与时长×帧率（24）矛盾/);
    assert.deepEqual(listPreviewArtifacts(fx.filmDir), []);
  }

  // 3. P2-3 回归：非标准文件名冲突（先到 P19 被删节点）与内容为 null 均拦截、绝不静默回退旧草稿
  {
    const tmp = createTempEnv('vs-derive-p2-conflict-');
    t.after(tmp.cleanup);
    const fx = createDerivePreviewFixture(tmp.root, tmp.env);
    const sharedOutRel = 'shots/P19/v3/shared-out.mp4';
    const sharedOutAbs = makeSolidClip(join(fx.filmDir, sharedOutRel), { color: 'blue', frames: 24, fps: 24 });
    const sharedOutSha = sha256File(sharedOutAbs);
    writeDeriveJson(fx.filmDir, 'edit/P19-repair-derive.json', {
      type: 'derive',
      shot: 'P19',
      source: { path: fx.p19TrimRel, sha256: fx.p19TrimSha },
      output: { path: sharedOutRel, sha256: sharedOutSha },
      process: { command: 'ffmpeg -i in.mp4 out.mp4' },
    });
    writeDeriveJson(fx.filmDir, 'edit/P21-repair-derive.json', {
      type: 'derive',
      shot: 'P21',
      source: { path: fx.p21Rel, sha256: fx.p21Sha },
      output: { path: sharedOutRel, sha256: sharedOutSha },
      process: { command: 'ffmpeg -i in.mp4 out.mp4' },
    });
    const conflictRes = runVs(
      ['assemble', '--film', fx.filmDir, '--board', fx.boardDir, '--segment', '1', '--min-free-bytes', '1'],
      tmp.env,
    );
    assert.equal(conflictRes.status, 2);
    assert.match(`${conflictRes.stdout}\n${conflictRes.stderr}`, /重复记录/);
    assert.deepEqual(listPreviewArtifacts(fx.filmDir), []);

    // 换为非标准文件名内容为 null：同样必须拒绝而非回退旧草稿
    rmSync(join(fx.filmDir, 'edit', 'P19-repair-derive.json'));
    rmSync(join(fx.filmDir, 'edit', 'P21-repair-derive.json'));
    writeFileSync(join(fx.filmDir, 'edit', 'P19-fix-derive.json'), 'null\n');
    const nullRes = runVs(
      ['assemble', '--film', fx.filmDir, '--board', fx.boardDir, '--segment', '1', '--min-free-bytes', '1'],
      tmp.env,
    );
    assert.equal(nullRes.status, 2);
    assert.match(`${nullRes.stdout}\n${nullRes.stderr}`, /P19-fix-derive\.json/);
    assert.deepEqual(listPreviewArtifacts(fx.filmDir), []);
  }

  // 4. P2-4 回归：段 1 单 A 与段 2 单 B 同字节不同路径，source.path 明指段 2 单 B 时段 1 预览必须拒绝
  {
    const tmp = createTempEnv('vs-derive-p2-samesha-');
    t.after(tmp.cleanup);
    const fx = createDerivePreviewFixture(tmp.root, tmp.env);
    const seg2DupRel = 'shots/P19/v4/P19-seg2-dup.mp4';
    const seg2DupAbs = join(fx.filmDir, seg2DupRel);
    mkdirSync(dirname(seg2DupAbs), { recursive: true });
    copyFileSync(join(fx.filmDir, fx.p19V1Rel), seg2DupAbs);
    const dupSha = sha256File(seg2DupAbs);
    assert.equal(dupSha, fx.p19V1Sha);
    appendOrderRecord(fx.filmDir, {
      type: 'order', phase: 'draft', step: 'video', service: 'mivo', video_model: 'minimax-h3',
      shot: 'P19', segment: '2', version: 4, resolution: '480p', order_id: 'draft-P19-seg2-dup', duration_sec: 1,
      created_at: new Date().toISOString(),
    });
    appendOrderRecord(fx.filmDir, {
      type: 'collect', source: 'collect', order_id: 'draft-P19-seg2-dup', shot: 'P19', step: 'video',
      files: [{ path: seg2DupRel, sha256: dupSha }],
    });
    const outRel = 'shots/P19/v4/P19-derived-from-seg2.mp4';
    const outAbs = makeSolidClip(join(fx.filmDir, outRel), { color: 'blue', frames: 24, fps: 24 });
    writeDeriveJson(fx.filmDir, 'edit/P19-derive.json', {
      type: 'derive',
      shot: 'P19',
      source: { path: seg2DupRel, sha256: dupSha },
      output: { path: outRel, sha256: sha256File(outAbs) },
      process: { command: 'ffmpeg -i in.mp4 out.mp4' },
    });
    const res = runVs(
      ['assemble', '--film', fx.filmDir, '--board', fx.boardDir, '--segment', '1', '--min-free-bytes', '1'],
      tmp.env,
    );
    assert.equal(res.status, 2);
    assert.match(`${res.stdout}\n${res.stderr}`, /属于分段 2 草稿单（draft-P19-seg2-dup）.*不属于当前分段 1/);
    assert.deepEqual(listPreviewArtifacts(fx.filmDir), []);
  }

  // 5. P2-5 回归：qc-program 拒绝将 phase=upgrade 单或硬链派生记录记入 derived_from
  {
    const e = setupVisionEnv('vs-derive-p2-qc-upgrade-', [1]);
    t.after(e.cleanup);
    const filmDoc = JSON.parse(readFileSync(join(e.filmDir, 'film.json'), 'utf8'));
    const s06 = JSON.parse(readFileSync(join(e.filmDir, 'shots.json'), 'utf8')).shots.find((s) => s.id === 'S06');
    const contractFrames = Math.round(Number(s06.duration_sec) * Number(filmDoc.fps));

    const upSrcRel = 'shots/S06/v2/S06-1080p.mp4';
    const upSrcAbs = makeSolidClip(join(e.filmDir, upSrcRel), { color: 'red', frames: contractFrames, fps: filmDoc.fps });
    const upSrcSha = sha256File(upSrcAbs);
    appendOrderRecord(e.filmDir, {
      type: 'order', phase: 'upgrade', step: 'video', service: 'mivo', video_model: 'minimax-h3',
      shot: 'S06', segment: '1', version: 2, resolution: '1080p', order_id: 'up-S06-only',
      duration_sec: s06.duration_sec, created_at: new Date().toISOString(),
    });
    appendOrderRecord(e.filmDir, {
      type: 'collect', source: 'collect', order_id: 'up-S06-only', shot: 'S06', step: 'video',
      files: [{ path: upSrcRel, sha256: upSrcSha }],
    });
    const upDerRel = 'shots/S06/v2/S06-up-derived.mp4';
    const upDerAbs = makeSolidClip(join(e.filmDir, upDerRel), { color: 'blue', frames: contractFrames, fps: filmDoc.fps });
    writeDeriveJson(e.filmDir, 'edit/S06-derive.json', {
      type: 'derive',
      shot: 'S06',
      source: { path: upSrcRel, sha256: upSrcSha },
      output: { path: upDerRel, sha256: sha256File(upDerAbs) },
      process: { command: 'ffmpeg -i in.mp4 out.mp4' },
    });
    runVs(['qc-program', '--film', e.filmDir, '--shot', 'S06', '--attempt', '1', '--video', upDerAbs, '--json'], e.env);
    const upProgram = JSON.parse(readFileSync(join(e.filmDir, 'qc', 'S06', 'v1', 'program.json'), 'utf8'));
    assert.equal(upProgram.input.derived_from, undefined, 'phase=upgrade 单不得记入 derived_from');

    // 再测合法草稿单 + 派生记录存在硬链（nlink > 1）：qc-program 不得记入 derived_from
    const dSrcRel = 'shots/S06/v1/S06-draft.mp4';
    const dSrcAbs = makeSolidClip(join(e.filmDir, dSrcRel), { color: 'green', frames: contractFrames, fps: filmDoc.fps });
    const dSrcSha = sha256File(dSrcAbs);
    appendOrderRecord(e.filmDir, {
      type: 'order', phase: 'draft', step: 'video', service: 'mivo', video_model: 'minimax-h3',
      shot: 'S06', segment: '1', version: 1, resolution: '480p', order_id: 'draft-S06-hl',
      duration_sec: s06.duration_sec, created_at: new Date().toISOString(),
    });
    appendOrderRecord(e.filmDir, {
      type: 'collect', source: 'collect', order_id: 'draft-S06-hl', shot: 'S06', step: 'video',
      files: [{ path: dSrcRel, sha256: dSrcSha }],
    });
    const dOutRel = 'shots/S06/v1/S06-draft-derived.mp4';
    const dOutAbs = makeSolidClip(join(e.filmDir, dOutRel), { color: 'navy', frames: contractFrames, fps: filmDoc.fps });
    const recPath = writeDeriveJson(e.filmDir, 'edit/S06-derive.json', {
      type: 'derive',
      shot: 'S06',
      source: { path: dSrcRel, sha256: dSrcSha },
      output: { path: dOutRel, sha256: sha256File(dOutAbs) },
      process: { command: 'ffmpeg -i in.mp4 out.mp4' },
    });
    const hardlinkAlias = join(e.filmDir, 's06-derive-hardlink.tmp');
    linkSync(recPath, hardlinkAlias);
    runVs(['qc-program', '--film', e.filmDir, '--shot', 'S06', '--attempt', '2', '--video', dOutAbs, '--json'], e.env);
    const hlProgram = JSON.parse(readFileSync(join(e.filmDir, 'qc', 'S06', 'v2', 'program.json'), 'utf8'));
    assert.equal(hlProgram.input.derived_from, undefined, '硬链派生记录不得记入 derived_from');
  }
});

test('深审第 2 轮回归 P2：前缀相似镜号与旧 derived_video 不误伤、edit 软链不回退、出卡后手修切换失效、QC 排除静态图单且兼容无 phase 视频单', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;

  // 1. P2-1：P19 与 P19-A 并存，仅给 P19-A 写合法派生记录，或仅有旧式 source_video/derived_video 记录时，P19 预览不误报
  {
    const tmp = createTempEnv('vs-derive-r2-prefix-');
    t.after(tmp.cleanup);
    const fx = createDerivePreviewFixture(tmp.root, tmp.env);
    const p19aSrcRel = 'shots/P19-A/v1/p19a-src.mp4';
    const p19aSrcAbs = makeSolidClip(join(fx.filmDir, p19aSrcRel), { color: 'cyan', frames: 24, fps: 24 });
    const p19aSrcSha = sha256File(p19aSrcAbs);
    appendOrderRecord(fx.filmDir, {
      type: 'order', phase: 'draft', step: 'video', service: 'mivo', video_model: 'minimax-h3',
      shot: 'P19-A', segment: '2', version: 1, resolution: '480p', order_id: 'draft-P19A-v1', duration_sec: 1,
      created_at: new Date().toISOString(),
    });
    appendOrderRecord(fx.filmDir, {
      type: 'collect', source: 'collect', order_id: 'draft-P19A-v1', shot: 'P19-A', step: 'video',
      files: [{ path: p19aSrcRel, sha256: p19aSrcSha }],
    });
    const p19aOutRel = 'shots/P19-A/v1/p19a-derived.mp4';
    const p19aOutAbs = makeSolidClip(join(fx.filmDir, p19aOutRel), { color: 'blue', frames: 24, fps: 24 });
    writeDeriveJson(fx.filmDir, 'edit/P19-A-derive.json', {
      type: 'derive',
      shot: 'P19-A',
      source: { path: p19aSrcRel, sha256: p19aSrcSha },
      output: { path: p19aOutRel, sha256: sha256File(p19aOutAbs) },
      process: { command: 'ffmpeg -i in.mp4 out.mp4' },
    });

    // 同时放一份旧式 source_video / derived_video 记录（不含 type/source/output）
    writeDeriveJson(fx.filmDir, 'edit/P19-derived-video.json', {
      shot: 'P19',
      source_video: { path: fx.p19TrimRel, sha256: fx.p19TrimSha },
      derived_video: { path: fx.p19V1Rel, sha256: fx.p19V1Sha },
    });

    const res = runVs(
      ['assemble', '--film', fx.filmDir, '--board', fx.boardDir, '--segment', '1', '--min-free-bytes', '1'],
      tmp.env,
    );
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const preview = JSON.parse(res.stdout);
    assert.equal(preview.derives, undefined);
    const [r, g, b] = sampleFrameRgb(join(fx.filmDir, preview.video), 4);
    assert.ok(r > 200 && g < 40 && b < 40, `P19 无派生时应照旧用原裁帧红色，实际 rgb=${[r, g, b]}`);
  }

  // 2. P2-2：edit 是指向片内另一目录的软链，含非标准名 P19-repair-derive.json 时直接拒绝，绝不回退旧草稿
  {
    const tmp = createTempEnv('vs-derive-r2-editsym-');
    t.after(tmp.cleanup);
    const fx = createDerivePreviewFixture(tmp.root, tmp.env);
    const altEdit = join(fx.filmDir, 'alt-edit');
    mkdirSync(altEdit, { recursive: true });
    const outRel = 'shots/P19/v3/P19-sym.mp4';
    const outAbs = makeSolidClip(join(fx.filmDir, outRel), { color: 'blue', frames: 24, fps: 24 });
    writeFileSync(
      join(altEdit, 'P19-repair-derive.json'),
      JSON.stringify({
        type: 'derive',
        shot: 'P19',
        source: { path: fx.p19TrimRel, sha256: fx.p19TrimSha },
        output: { path: outRel, sha256: sha256File(outAbs) },
        process: { command: 'ffmpeg -i in.mp4 out.mp4' },
      }),
    );
    symlinkSync('alt-edit', join(fx.filmDir, 'edit'));
    const res = runVs(
      ['assemble', '--film', fx.filmDir, '--board', fx.boardDir, '--segment', '1', '--min-free-bytes', '1'],
      tmp.env,
    );
    assert.equal(res.status, 2);
    assert.match(`${res.stdout}\n${res.stderr}`, /edit\/ 目录非法/);
    assert.deepEqual(listPreviewArtifacts(fx.filmDir), []);

    // 目标移走使 edit 成为悬空软链：同样必须以 INVALID_PREVIEW 拒绝，绝不回退旧草稿或留预览文件
    rmSync(altEdit, { recursive: true, force: true });
    const ledgerBeforeDangling = readFileSync(join(fx.filmDir, 'orders.jsonl'), 'utf8');
    const danglingRes = runVs(
      ['assemble', '--film', fx.filmDir, '--board', fx.boardDir, '--segment', '1', '--min-free-bytes', '1'],
      tmp.env,
    );
    assert.equal(danglingRes.status, 2);
    assert.match(`${danglingRes.stdout}\n${danglingRes.stderr}`, /INVALID_PREVIEW|edit\/ 目录非法/);
    assert.deepEqual(listPreviewArtifacts(fx.filmDir), []);
    assert.equal(readFileSync(join(fx.filmDir, 'orders.jsonl'), 'utf8'), ledgerBeforeDangling);
  }

  // 3. P2-3：以可复现命令出卡后，将同一派生记录改为无脚本手修（源稿与输出字节不变），reply 必须拒绝
  {
    const tmp = createTempEnv('vs-derive-r2-flipmanual-');
    t.after(tmp.cleanup);
    const fx = createDerivePreviewFixture(tmp.root, tmp.env);
    const derivedRel = 'shots/P19/v1/P19-flip.mp4';
    const derivedAbs = makeSolidClip(join(fx.filmDir, derivedRel), { color: 'blue', frames: 24, fps: 24 });
    const derivedSha = sha256File(derivedAbs);
    writeDeriveJson(fx.filmDir, 'edit/P19-derive.json', {
      type: 'derive',
      shot: 'P19',
      source: { path: fx.p19V1Rel, sha256: fx.p19V1Sha },
      output: { path: derivedRel, sha256: derivedSha },
      process: { command: 'ffmpeg -i in.mp4 out.mp4' },
    });
    const prevRes = runVs(
      ['assemble', '--film', fx.filmDir, '--board', fx.boardDir, '--segment', '1', '--min-free-bytes', '1'],
      tmp.env,
    );
    assert.equal(prevRes.status, 0, prevRes.stderr || prevRes.stdout);
    const preview = JSON.parse(prevRes.stdout);
    assert.equal(preview.derives[0].reproducible, true);

    // 源稿与输出字节完全不变，但把 edit/P19-derive.json 改写为合法无脚本手修
    const paramsRel = 'edit/p19-flip-params.json';
    writeFileSync(join(fx.filmDir, paramsRel), JSON.stringify({ blend: 1 }) + '\n');
    const maskRel = 'edit/masks-flip/m1.png';
    mkdirSync(join(fx.filmDir, 'edit', 'masks-flip'), { recursive: true });
    writeFileSync(join(fx.filmDir, maskRel), Buffer.from('flip-mask'));
    writeDeriveJson(fx.filmDir, 'edit/P19-derive.json', {
      type: 'derive',
      shot: 'P19',
      source: { path: fx.p19V1Rel, sha256: fx.p19V1Sha },
      output: { path: derivedRel, sha256: derivedSha },
      process: {
        manual_no_script: true,
        params_file: { path: paramsRel, sha256: sha256File(join(fx.filmDir, paramsRel)) },
        masks: {
          dir: 'edit/masks-flip',
          count: 1,
          files: [{ path: maskRel, sha256: sha256File(join(fx.filmDir, maskRel)) }],
        },
      },
    });
    assert.throws(
      () => draftAction(fx.filmDir, 'reply', {
        reply: {
          role: 'user',
          segment: '1',
          card: preview.card,
          message_id: 'msg-after-flip',
          decision: '通过',
          redo: [],
        },
      }, Date.now(), { env: fx.signing.envVerify, pubPath: fx.signing.pubPath }),
      /预览卡派生记录或输出已变更/,
    );
  }

  // 4. P2-4：qc-program 排除无 phase 的静态图单（step=keyframe），保留无 phase 的旧视频单（step=video）
  {
    const e = setupVisionEnv('vs-derive-r2-step-');
    t.after(e.cleanup);
    const filmDoc = JSON.parse(readFileSync(join(e.filmDir, 'film.json'), 'utf8'));
    const s06 = JSON.parse(readFileSync(join(e.filmDir, 'shots.json'), 'utf8')).shots.find((s) => s.id === 'S06');
    const contractFrames = Math.round(Number(s06.duration_sec) * Number(filmDoc.fps));

    // (a) 静态图单（无 phase，step=keyframe）：不得记入 derived_from
    const kfRel = 'shots/S06/kf/s06-kf.png';
    mkdirSync(join(e.filmDir, 'shots', 'S06', 'kf'), { recursive: true });
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=white:s=64x64', '-frames:v', '1', join(e.filmDir, kfRel)]);
    const kfSha = sha256File(join(e.filmDir, kfRel));
    appendOrderRecord(e.filmDir, {
      type: 'order', step: 'keyframe', service: 'mivo', shot: 'S06', order_id: 'kf-S06-1',
      created_at: new Date().toISOString(),
    });
    appendOrderRecord(e.filmDir, {
      type: 'collect', source: 'collect', order_id: 'kf-S06-1', shot: 'S06', step: 'keyframe',
      files: [{ path: kfRel, sha256: kfSha }],
    });
    const fromKfRel = 'shots/S06/v1/from-kf.mp4';
    const fromKfAbs = makeSolidClip(join(e.filmDir, fromKfRel), { color: 'blue', frames: contractFrames, fps: filmDoc.fps });
    writeDeriveJson(e.filmDir, 'edit/S06-derive.json', {
      type: 'derive',
      shot: 'S06',
      source: { path: kfRel, sha256: kfSha },
      output: { path: fromKfRel, sha256: sha256File(fromKfAbs) },
      process: { command: 'ffmpeg -loop 1 -i kf.png out.mp4' },
    });
    runVs(['qc-program', '--film', e.filmDir, '--shot', 'S06', '--attempt', '1', '--video', fromKfAbs, '--json'], e.env);
    const kfProgram = JSON.parse(readFileSync(join(e.filmDir, 'qc', 'S06', 'v1', 'program.json'), 'utf8'));
    assert.equal(kfProgram.input.derived_from, undefined, '静态图单（step=keyframe）不得记入 derived_from');

    // (b) 无 phase 旧视频单（step=video）：应正常记入 derived_from
    const legSrcRel = 'shots/S06/v2/legacy-video.mp4';
    const legSrcAbs = makeSolidClip(join(e.filmDir, legSrcRel), { color: 'red', frames: contractFrames, fps: filmDoc.fps });
    const legSrcSha = sha256File(legSrcAbs);
    appendOrderRecord(e.filmDir, {
      type: 'order', step: 'video', service: 'mivo', shot: 'S06', order_id: 'legacy-vid-S06',
      created_at: new Date().toISOString(),
    });
    appendOrderRecord(e.filmDir, {
      type: 'collect', source: 'collect', order_id: 'legacy-vid-S06', shot: 'S06', step: 'video',
      files: [{ path: legSrcRel, sha256: legSrcSha }],
    });
    const legOutRel = 'shots/S06/v2/legacy-derived.mp4';
    const legOutAbs = makeSolidClip(join(e.filmDir, legOutRel), { color: 'navy', frames: contractFrames, fps: filmDoc.fps });
    writeDeriveJson(e.filmDir, 'edit/S06-derive.json', {
      type: 'derive',
      shot: 'S06',
      source: { path: legSrcRel, sha256: legSrcSha },
      output: { path: legOutRel, sha256: sha256File(legOutAbs) },
      process: { command: 'ffmpeg -i legacy.mp4 out.mp4' },
    });
    runVs(['qc-program', '--film', e.filmDir, '--shot', 'S06', '--attempt', '2', '--video', legOutAbs, '--json'], e.env);
    const legProgram = JSON.parse(readFileSync(join(e.filmDir, 'qc', 'S06', 'v2', 'program.json'), 'utf8'));
    assert.deepEqual(legProgram.input.derived_from, {
      derive_record: 'edit/S06-derive.json',
      order_id: 'legacy-vid-S06',
      source_file: legSrcRel,
      source_sha256: legSrcSha,
      manual_no_script: false,
      reproducible: true,
    });
  }
});
