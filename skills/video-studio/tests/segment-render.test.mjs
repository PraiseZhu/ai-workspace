import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { run as board } from '../../film-board/scripts/lib/flow.mjs';
import { appendOrderRecord, readOrders } from '../scripts/lib/audit.mjs';
import { sha256File } from '../scripts/lib/film.mjs';
import { countPassthroughFrames, runFfmpegCommand } from '../scripts/lib/frames.mjs';
import { appendRenderRecord } from '../scripts/lib/render-record.mjs';
import { createTempEnv, FIXTURES_DIR, runVs, SKILL_ROOT } from './fixtures/helpers.mjs';
import { createTestSigningEnv, grantSignedBudget } from './fixtures/approvals/signing-helpers.mjs';
import { skipIfCiMissingFfmpeg } from './fixtures/qc/make-fixtures.mjs';

function makeSolidClip(outPath, { color, frames = 12, fps = 24, size = '160x90', prores = false }) {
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

function makeMovingClip(outPath, { frames = 24, fps = 24, size = '160x90', hue = 0, prores = false }) {
  const args = [
    '-v', 'error', '-y',
    '-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=${fps}`,
    '-vf', `hue=h=${hue}`,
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

function createSegmentFixture(root, env) {
  const signing = createTestSigningEnv(root, env);
  const filmDir = join(root, 'film');
  cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });
  writeFileSync(join(filmDir, 'orders.jsonl'), '');

  const film = JSON.parse(readFileSync(join(filmDir, 'film.json'), 'utf8'));
  film.fps = 24;
  film.resolution = '160x90';
  writeFileSync(join(filmDir, 'film.json'), `${JSON.stringify(film, null, 2)}\n`);

  const shots = [
    { id: 'A1', scene: 'S1', start_sec: 0, end_sec: 4, duration_sec: 4, mode: 'A', version: 1, shot_type: 'wide', frames: 'first_last' },
    { id: 'C1', scene: 'S1', start_sec: 4, end_sec: 8, duration_sec: 4, mode: 'C', version: 1, shot_type: 'wide', frames: 'first' },
    { id: 'A2', scene: 'S1', start_sec: 8, end_sec: 12, duration_sec: 4, mode: 'A', version: 1, shot_type: 'wide', frames: 'first_last' },
    { id: 'C2', scene: 'S2', start_sec: 12, end_sec: 22, duration_sec: 10, mode: 'C', version: 1, shot_type: 'wide', frames: 'first' },
  ];
  writeFileSync(join(filmDir, 'shots.json'), `${JSON.stringify({ schema: 1, shots }, null, 2)}\n`);

  grantSignedBudget(filmDir, signing, { gate: 'g1', images: 20, videos: 10, videoSec: 60, videoModel: 'minimax-h3' });

  const boardDir = createBoard(root, [
    { scene: 'S1', shots: [{ id: 'A1', seconds: 4 }, { id: 'C1', seconds: 4 }, { id: 'A2', seconds: 4 }] },
    { scene: 'S2', shots: [{ id: 'C2', seconds: 10 }] },
  ]);

  mkdirSync(join(filmDir, 'shots', 'A1', 'v1'), { recursive: true });
  mkdirSync(join(filmDir, 'shots', 'C1', 'v1'), { recursive: true });
  mkdirSync(join(filmDir, 'shots', 'A2', 'v1'), { recursive: true });
  mkdirSync(join(filmDir, 'shots', 'C2', 'v1'), { recursive: true });

  const a1Rel = 'shots/A1/v1/A1-draft.mp4';
  const c1Rel = 'shots/C1/v1/C1-render.mov';
  const a2Rel = 'shots/A2/v1/A2-draft.mp4';
  const c2Rel = 'shots/C2/v1/C2-render.mov';

  makeSolidClip(join(filmDir, a1Rel), { color: 'red', frames: 8, fps: 24 });
  makeSolidClip(join(filmDir, c1Rel), { color: 'green', frames: 10, fps: 24, prores: true });
  makeSolidClip(join(filmDir, a2Rel), { color: 'blue', frames: 6, fps: 24 });
  makeSolidClip(join(filmDir, c2Rel), { color: 'yellow', frames: 12, fps: 24, prores: true });

  const createdAt = new Date().toISOString();
  appendOrderRecord(filmDir, {
    type: 'order', phase: 'draft', step: 'video', service: 'mivo', video_model: 'minimax-h3',
    shot: 'A1', segment: '1', version: 1, resolution: '480p', order_id: 'draft-A1', duration_sec: 4, created_at: createdAt,
  });
  appendOrderRecord(filmDir, {
    type: 'collect', source: 'collect', order_id: 'draft-A1',
    files: [{ path: a1Rel, sha256: sha256File(join(filmDir, a1Rel)) }],
  });
  appendRenderRecord(filmDir, {
    shot: 'C1', version: 1, files: [c1Rel],
    sceneSha256: '1'.repeat(64), chromeVersion: '130.0.0.0', threeVersion: '0.170.0',
    frameCount: 10, width: 160, height: 90, fps: 24,
  });
  appendOrderRecord(filmDir, {
    type: 'order', phase: 'draft', step: 'video', service: 'mivo', video_model: 'minimax-h3',
    shot: 'A2', segment: '1', version: 1, resolution: '480p', order_id: 'draft-A2', duration_sec: 4, created_at: createdAt,
  });
  appendOrderRecord(filmDir, {
    type: 'collect', source: 'collect', order_id: 'draft-A2',
    files: [{ path: a2Rel, sha256: sha256File(join(filmDir, a2Rel)) }],
  });
  appendRenderRecord(filmDir, {
    shot: 'C2', version: 1, files: [c2Rel],
    sceneSha256: '2'.repeat(64), chromeVersion: '130.0.0.0', threeVersion: '0.170.0',
    frameCount: 12, width: 160, height: 90, fps: 24,
  });

  return { filmDir, boardDir, signing, paths: { a1Rel, c1Rel, a2Rel, c2Rel } };
}

test('SC1 混合段 A1、C1、A2 分段预览按原顺序合成，帧数等于三镜之和，preview 分别列出草稿与渲染引用', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const tmp = createTempEnv('vs-seg-render-sc1-');
  t.after(tmp.cleanup);
  const { filmDir, boardDir, paths } = createSegmentFixture(tmp.root, tmp.env);

  // 追加一条 render_preview（预览图）不应覆盖已有的完整 render 记录
  const previewPng = join(filmDir, 'shots', 'C1', 'v1', 'frame-0000.png');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=white:s=16x16', '-frames:v', '1', previewPng]);
  appendRenderRecord(filmDir, {
    shot: 'C1', version: 1, files: ['shots/C1/v1/frame-0000.png'],
    sceneSha256: '1'.repeat(64), chromeVersion: '130.0.0.0', threeVersion: '0.170.0',
    frameCount: 10, frames: [0], preview: true, width: 160, height: 90, fps: 24,
  });

  const res = runVs(
    ['assemble', '--film', filmDir, '--board', boardDir, '--segment', '1', '--min-free-bytes', '1'],
    tmp.env,
  );
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const preview = JSON.parse(res.stdout);
  assert.deepEqual(preview.drafts, ['draft-A1', 'draft-A2']);
  assert.equal(preview.renders.length, 1);
  assert.equal(preview.renders[0].shot, 'C1');
  assert.equal(preview.renders[0].version, 1);
  assert.equal(preview.renders[0].path, paths.c1Rel);
  assert.equal(preview.renders[0].sha256, sha256File(join(filmDir, paths.c1Rel)));
  assert.equal(preview.renders[0].frame_count, 10);

  const previewPath = join(filmDir, preview.video);
  const { frameCount } = countPassthroughFrames(previewPath);
  assert.equal(frameCount, 8 + 10 + 6);

  // 逐段采帧核对镜头顺序为 A1（红）→ C1（绿）→ A2（蓝）
  const [r1, g1, b1] = sampleFrameRgb(previewPath, 3);
  assert.ok(r1 > 180 && g1 < 60 && b1 < 60, `预期 A1 红色，实测 RGB=${[r1, g1, b1]}`);
  const [r2, g2, b2] = sampleFrameRgb(previewPath, 12);
  assert.ok(g2 > 90 && r2 < 60 && b2 < 60, `预期 C1 绿色，实测 RGB=${[r2, g2, b2]}`);
  const [r3, g3, b3] = sampleFrameRgb(previewPath, 21);
  assert.ok(b3 > 180 && r3 < 60 && g3 < 60, `预期 A2 蓝色，实测 RGB=${[r3, g3, b3]}`);
});

test('SC2 纯本机渲染段第 2 段可出分段预览，drafts 为 0、renders 为 1 且不新增 order 行', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const tmp = createTempEnv('vs-seg-render-sc2-');
  t.after(tmp.cleanup);
  const { filmDir, boardDir, paths } = createSegmentFixture(tmp.root, tmp.env);
  const ordersBefore = readOrders(filmDir).filter((r) => r.type === 'order').length;

  const res = runVs(
    ['assemble', '--film', filmDir, '--board', boardDir, '--segment', '2', '--min-free-bytes', '1'],
    tmp.env,
  );
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const preview = JSON.parse(res.stdout);
  assert.equal(preview.drafts.length, 0);
  assert.equal(preview.renders.length, 1);
  assert.equal(preview.renders[0].shot, 'C2');
  assert.equal(preview.renders[0].path, paths.c2Rel);

  const { frameCount } = countPassthroughFrames(join(filmDir, preview.video));
  assert.equal(frameCount, 12);
  const ordersAfter = readOrders(filmDir).filter((r) => r.type === 'order').length;
  assert.equal(ordersAfter, ordersBefore);
});

test('SC3 四种本机渲染异常各自退出码 2 并指出镜号；A1 缺草稿仍报缺少本段草稿 A1', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;

  // 1) C1 渲染文件改动一个字节
  {
    const tmp = createTempEnv('vs-seg-render-sc3-byte-');
    t.after(tmp.cleanup);
    const { filmDir, boardDir, paths } = createSegmentFixture(tmp.root, tmp.env);
    const abs = join(filmDir, paths.c1Rel);
    const bytes = readFileSync(abs);
    bytes[bytes.length - 1] ^= 0xff;
    writeFileSync(abs, bytes);
    const res = runVs(['assemble', '--film', filmDir, '--board', boardDir, '--segment', '1', '--min-free-bytes', '1'], tmp.env);
    assert.equal(res.status, 2, res.stdout || res.stderr);
    assert.match(res.stderr + res.stdout, /指纹不符 C1/);
    assert.doesNotMatch(res.stderr + res.stdout, /缺少本段草稿/);
  }

  // 2) 实测帧数与记录 frame_count 不符
  {
    const tmp = createTempEnv('vs-seg-render-sc3-frames-');
    t.after(tmp.cleanup);
    const { filmDir, boardDir, paths } = createSegmentFixture(tmp.root, tmp.env);
    appendRenderRecord(filmDir, {
      shot: 'C1', version: 1, files: [paths.c1Rel],
      sceneSha256: '1'.repeat(64), chromeVersion: '130.0.0.0', threeVersion: '0.170.0',
      frameCount: 15, width: 160, height: 90, fps: 24,
    });
    const res = runVs(['assemble', '--film', filmDir, '--board', boardDir, '--segment', '1', '--min-free-bytes', '1'], tmp.env);
    assert.equal(res.status, 2, res.stdout || res.stderr);
    assert.match(res.stderr + res.stdout, /实测帧数与记录不符 C1/);
    assert.doesNotMatch(res.stderr + res.stdout, /缺少本段草稿/);
  }

  // 3) 渲染记录版本低于镜头契约当前版本
  {
    const tmp = createTempEnv('vs-seg-render-sc3-ver-');
    t.after(tmp.cleanup);
    const { filmDir, boardDir } = createSegmentFixture(tmp.root, tmp.env);
    const doc = JSON.parse(readFileSync(join(filmDir, 'shots.json'), 'utf8'));
    doc.shots.find((s) => s.id === 'C1').version = 2;
    writeFileSync(join(filmDir, 'shots.json'), `${JSON.stringify(doc, null, 2)}\n`);
    const res = runVs(['assemble', '--film', filmDir, '--board', boardDir, '--segment', '1', '--min-free-bytes', '1'], tmp.env);
    assert.equal(res.status, 2, res.stdout || res.stderr);
    assert.match(res.stderr + res.stdout, /版本与镜头契约不一致 C1/);
    assert.doesNotMatch(res.stderr + res.stdout, /缺少本段草稿/);
  }

  // 4) C1 没有渲染记录
  {
    const tmp = createTempEnv('vs-seg-render-sc3-missing-');
    t.after(tmp.cleanup);
    const { filmDir, boardDir } = createSegmentFixture(tmp.root, tmp.env);
    const filtered = readOrders(filmDir).filter((r) => !(r.type === 'render' && r.shot === 'C1'));
    writeFileSync(join(filmDir, 'orders.jsonl'), `${filtered.map((r) => JSON.stringify(r)).join('\n')}\n`);
    const res = runVs(['assemble', '--film', filmDir, '--board', boardDir, '--segment', '1', '--min-free-bytes', '1'], tmp.env);
    assert.equal(res.status, 2, res.stdout || res.stderr);
    assert.match(res.stderr + res.stdout, /缺少本机渲染记录 C1/);
    assert.doesNotMatch(res.stderr + res.stdout, /缺少本段草稿/);
  }

  // 5) A1 缺草稿时仍报「缺少本段草稿 A1」（即便账本中存在伪造的 A1 render 行也不能绕过）
  {
    const tmp = createTempEnv('vs-seg-render-sc3-a1-');
    t.after(tmp.cleanup);
    const { filmDir, boardDir, paths } = createSegmentFixture(tmp.root, tmp.env);
    const filtered = readOrders(filmDir).filter((r) => r.order_id !== 'draft-A1');
    writeFileSync(join(filmDir, 'orders.jsonl'), `${filtered.map((r) => JSON.stringify(r)).join('\n')}\n`);
    appendRenderRecord(filmDir, {
      shot: 'A1', version: 1, files: [paths.a1Rel],
      sceneSha256: '3'.repeat(64), chromeVersion: '130.0.0.0', threeVersion: '0.170.0',
      frameCount: 8, width: 160, height: 90, fps: 24,
    });
    const res = runVs(['assemble', '--film', filmDir, '--board', boardDir, '--segment', '1', '--min-free-bytes', '1'], tmp.env);
    assert.equal(res.status, 2, res.stdout || res.stderr);
    assert.match(res.stderr + res.stdout, /缺少本段草稿 A1/);
  }
});

test('SC4 纯本机渲染段可登记本人确认、升档仅针对视频镜，film-segment.md 按分段组成区分验收条目', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const tmp = createTempEnv('vs-seg-render-sc4-');
  t.after(tmp.cleanup);
  const { filmDir, boardDir, signing } = createSegmentFixture(tmp.root, tmp.env);
  const runSigned = (args) => signing.runVs(args, signing.envVerify);

  // 先生成第 1 段（混合段）与第 2 段（纯本机渲染段）的预览卡
  const p1Res = runVs(['assemble', '--film', filmDir, '--board', boardDir, '--segment', '1', '--min-free-bytes', '1'], signing.envVerify);
  assert.equal(p1Res.status, 0, p1Res.stderr || p1Res.stdout);
  const card1 = JSON.parse(p1Res.stdout);

  const p2Res = runVs(['assemble', '--film', filmDir, '--board', boardDir, '--segment', '2', '--min-free-bytes', '1'], signing.envVerify);
  assert.equal(p2Res.status, 0, p2Res.stderr || p2Res.stdout);
  const card2 = JSON.parse(p2Res.stdout);

  // 第 2 段先试一次「要改 C2」，再出新卡登记「通过」
  const replyRedo2 = join(tmp.root, 'reply-seg2-redo.json');
  writeFileSync(replyRedo2, JSON.stringify({
    role: 'user', segment: '2', card: card2.card, message_id: 'msg-seg2-redo', decision: '要改', redo: ['C2'],
  }));
  const r2Redo = runSigned(['order', 'reply', '--film', filmDir, '--reply', replyRedo2]);
  assert.equal(r2Redo.status, 0, r2Redo.stderr || r2Redo.stdout);

  const p2Res2 = runVs(['assemble', '--film', filmDir, '--board', boardDir, '--segment', '2', '--min-free-bytes', '1'], signing.envVerify);
  assert.equal(p2Res2.status, 0, p2Res2.stderr || p2Res2.stdout);
  const card2Pass = JSON.parse(p2Res2.stdout);

  const replyPass2 = join(tmp.root, 'reply-seg2-pass.json');
  writeFileSync(replyPass2, JSON.stringify({
    role: 'user', segment: '2', card: card2Pass.card, message_id: 'msg-seg2-pass', decision: '通过',
  }));
  const r2Pass = runSigned(['order', 'reply', '--film', filmDir, '--reply', replyPass2]);
  assert.equal(r2Pass.status, 0, r2Pass.stderr || r2Pass.stdout);
  const replyRow2 = JSON.parse(r2Pass.stdout);
  assert.equal(replyRow2.decision, '通过');
  assert.deepEqual(replyRow2.drafts, []);
  assert.equal(replyRow2.renders.length, 1);

  // 第 1 段登记本人确认通过
  const replyPass1 = join(tmp.root, 'reply-seg1-pass.json');
  writeFileSync(replyPass1, JSON.stringify({
    role: 'user', segment: '1', card: card1.card, message_id: 'msg-seg1-pass', decision: '通过',
  }));
  const r1Pass = runSigned(['order', 'reply', '--film', filmDir, '--reply', replyPass1]);
  assert.equal(r1Pass.status, 0, r1Pass.stderr || r1Pass.stdout);

  // 第 1 段升档：A1、A2 成功，C1 拒绝
  const upA1 = runSigned(['order', 'upgrade', '--film', filmDir, '--draft', 'draft-A1', '--order', 'up-A1', '--min-free-bytes', '1']);
  assert.equal(upA1.status, 0, upA1.stderr || upA1.stdout);
  const upA2 = runSigned(['order', 'upgrade', '--film', filmDir, '--draft', 'draft-A2', '--order', 'up-A2', '--min-free-bytes', '1']);
  assert.equal(upA2.status, 0, upA2.stderr || upA2.stdout);

  const upC1 = runSigned(['order', 'upgrade', '--film', filmDir, '--draft', 'C1', '--order', 'up-C1', '--min-free-bytes', '1']);
  assert.equal(upC1.status, 2, upC1.stdout || upC1.stderr);
  const upC1Sha = runSigned(['order', 'upgrade', '--film', filmDir, '--draft', card1.renders[0].sha256, '--order', 'up-C1-sha', '--min-free-bytes', '1']);
  assert.equal(upC1Sha.status, 2, upC1Sha.stdout || upC1Sha.stderr);

  // 纯本机渲染段第 2 段不能生成升档单
  const upC2 = runSigned(['order', 'upgrade', '--film', filmDir, '--draft', 'C2', '--order', 'up-C2', '--min-free-bytes', '1']);
  assert.equal(upC2.status, 2, upC2.stdout || upC2.stderr);
  const upCard2 = runSigned(['order', 'upgrade', '--film', filmDir, '--draft', card2Pass.card, '--order', 'up-card2', '--min-free-bytes', '1']);
  assert.equal(upCard2.status, 2, upCard2.stdout || upCard2.stderr);

  const upgradeRows = readOrders(filmDir).filter((r) => r.type === 'order' && r.phase === 'upgrade');
  assert.deepEqual(upgradeRows.map((r) => r.shot), ['A1', 'A2']);

  // 检查 film-segment.md 模板包含段内验片步骤且验收条目区分含视频镜段与只含本机渲染镜段
  const tpl = readFileSync(join(SKILL_ROOT, 'templates', 'task', 'film-segment.md'), 'utf8');
  const goalSec = tpl.split('## 目标')[1]?.split('## 原因')[0] || '';
  assert.match(goalSec, /段内验片步骤/);
  assert.match(goalSec, /vs\.mjs qc pack[^\n]*--kind keyframe --image/);
  assert.match(goalSec, /--kind video --video/);
  assert.match(goalSec, /vs\.mjs dispatch qc/);
  assert.match(goalSec, /out\/vision-video-qc\.json/);
  assert.match(goalSec, /out\/vision-video-qc-b\.json/);
  assert.match(goalSec, /vs\.mjs dispatch record/);
  assert.match(goalSec, /--prompt-file/);
  assert.match(goalSec, /prompt_sha256/);
  assert.match(goalSec, /vs\.mjs qc record --self-qc/);
  assert.match(goalSec, /模型和运行框架均与本段制作会话不同/);
  assert.match(goalSec, /needs_human/);
  assert.match(goalSec, /作废请求/);
  assert.match(goalSec, /双路结论相反/);
  assert.match(goalSec, /停在本镜交主控/);
  const neverSec = tpl.split('## 绝不能发生的事')[1]?.split('## 真实环境')[0] || '';
  assert.match(neverSec, /不得读验片包内容/);
  assert.match(neverSec, /不得自己答卷/);
  assert.match(neverSec, /不得改动验片派单正文/);
  const acceptSec = tpl.split('## 验收标准')[1]?.split('## 待定问题')[0] || '';
  const idxVideo = acceptSec.indexOf('含视频镜段');
  const idxRenderOnly = acceptSec.indexOf('只含本机渲染镜段');
  assert.ok(idxVideo >= 0 && idxRenderOnly > idxVideo, 'film-segment.md 需分别写出含视频镜段与只含本机渲染镜段');
  const videoPart = acceptSec.slice(idxVideo, idxRenderOnly);
  const renderOnlyPart = acceptSec.slice(idxRenderOnly);
  assert.match(videoPart, /升 1080P/);
  assert.match(videoPart, /两次订单/);
  assert.match(videoPart, /实测时长/);
  assert.match(renderOnlyPart, /渲染记录/);
  assert.match(renderOnlyPart, /文件指纹/);
  assert.match(renderOnlyPart, /实测帧数/);
  assert.doesNotMatch(renderOnlyPart, /升 1080P/);
  assert.doesNotMatch(renderOnlyPart, /两次订单/);
  assert.doesNotMatch(renderOnlyPart, /升档/);
  assert.doesNotMatch(renderOnlyPart, /平台订单/);
});

test('候选粗剪按原顺序接纳做法 C 本机渲染镜并核对指纹、帧数与版本', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const tmp = createTempEnv('vs-seg-render-cand-');
  t.after(tmp.cleanup);
  const dir = tmp.root;
  const file = (name) => join(dir, name);
  const json = (name, data) => writeFileSync(file(name), JSON.stringify(data));

  const timeline = [
    { id: 'A1', segment: '1', version: 1, fps: 24, start: 0, end: 24, dependsOn: [], cues: [] },
    { id: 'C1', segment: '1', version: 1, fps: 24, start: 24, end: 48, dependsOn: [], cues: [] },
    { id: 'A2', segment: '1', version: 1, fps: 24, start: 48, end: 72, dependsOn: [], cues: [] },
  ];
  json('film.json', { fps: 24 });
  json('shots.json', timeline.map((s) => ({
    ...s,
    mode: s.id === 'C1' ? 'C' : 'A',
    start_sec: s.start / 24,
    end_sec: s.end / 24,
  })));

  makeMovingClip(file('A1.mp4'), { frames: 24, fps: 24, hue: 0 });
  makeMovingClip(file('C1.mov'), { frames: 24, fps: 24, hue: 120, prores: true });
  makeMovingClip(file('A2.mp4'), { frames: 24, fps: 24, hue: 240 });

  const shaA1 = sha256File(file('A1.mp4'));
  const shaC1 = sha256File(file('C1.mov'));
  const shaA2 = sha256File(file('A2.mp4'));

  writeFileSync(file('orders.jsonl'), '');
  appendOrderRecord(dir, { type: 'order', phase: 'draft', step: 'video', order_id: 'o-A1', shot: 'A1', segment: '1', version: 1 });
  appendOrderRecord(dir, { type: 'collect', order_id: 'o-A1', files: [{ path: 'A1.mp4', sha256: shaA1 }] });
  appendRenderRecord(dir, {
    shot: 'C1', version: 1, files: ['C1.mov'],
    sceneSha256: '4'.repeat(64), chromeVersion: '130.0.0.0', threeVersion: '0.170.0',
    frameCount: 24, width: 160, height: 90, fps: 24,
  });
  appendOrderRecord(dir, { type: 'order', phase: 'draft', step: 'video', order_id: 'o-A2', shot: 'A2', segment: '1', version: 1 });
  appendOrderRecord(dir, { type: 'collect', order_id: 'o-A2', files: [{ path: 'A2.mp4', sha256: shaA2 }] });

  const wav = file('ambience.wav');
  runFfmpegCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=f=600:r=48000:d=3', wav]);
  const wavSha = sha256File(wav);

  const plan = {
    usage: 'candidate',
    version: 1,
    fps: 24,
    frames: 72,
    width: 160,
    height: 90,
    timeline,
    requiredTracks: ['ambience'],
    tracks: [{ kind: 'ambience', path: 'ambience.wav', sha256: wavSha }],
    receipts: [
      { shot: 'A1', orderId: 'o-A1', version: 1, usage: 'candidate', verified: true, sha256: shaA1, frames: 24, cuts: [0, 24] },
      { shot: 'C1', version: 1, usage: 'candidate', verified: true, sha256: shaC1, frames: 24, cuts: [0, 24] },
      { shot: 'A2', orderId: 'o-A2', version: 1, usage: 'candidate', verified: true, sha256: shaA2, frames: 24, cuts: [0, 24] },
    ],
  };
  json('plan.json', plan);

  const okRes = runVs(['assemble', '--film', dir, '--candidate', 'plan.json', '--min-free-bytes', '1', '--json'], tmp.env);
  assert.equal(okRes.status, 0, okRes.stderr || okRes.stdout);
  const out = JSON.parse(okRes.stdout);
  assert.equal(out.complete, true);
  assert.equal(out.frames, 72);
  assert.deepEqual(out.parts.map((p) => p.id), ['A1', 'C1', 'A2']);

  // C1 误传外部视频订单号时拒绝，防止 EDL 错记来源
  const badOrderPlan = {
    ...plan,
    receipts: plan.receipts.map((item) => (item.shot === 'C1' ? { ...item, orderId: 'o-A1' } : item)),
  };
  json('plan-bad-order.json', badOrderPlan);
  const badOrderRes = runVs(['assemble', '--film', dir, '--candidate', 'plan-bad-order.json', '--min-free-bytes', '1', '--json'], tmp.env);
  assert.notEqual(badOrderRes.status, 0);
  assert.match(badOrderRes.stderr + badOrderRes.stdout, /C1/);

  // C1 渲染记录帧数不符时候选粗剪拒绝
  appendRenderRecord(dir, {
    shot: 'C1', version: 1, files: ['C1.mov'],
    sceneSha256: '4'.repeat(64), chromeVersion: '130.0.0.0', threeVersion: '0.170.0',
    frameCount: 30, width: 160, height: 90, fps: 24,
  });
  const badRes = runVs(['assemble', '--film', dir, '--candidate', 'plan.json', '--min-free-bytes', '1', '--json'], tmp.env);
  assert.notEqual(badRes.status, 0);
  assert.match(badRes.stderr + badRes.stdout, /C1/);
});

test('审测回归：混合段或纯渲染段出卡后 C 镜换版、文件篡改或从契约移除，旧卡禁止登记通过和启动升档', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;
  for (const mode of ['bump_version', 'tamper_file', 'remove_shot']) {
    const tmp = createTempEnv(`vs-seg-render-stale-${mode}-`);
    t.after(tmp.cleanup);
    const { filmDir, boardDir, signing, paths } = createSegmentFixture(tmp.root, tmp.env);
    const runSigned = (args) => signing.runVs(args, signing.envVerify);

    const p1Res = runVs(['assemble', '--film', filmDir, '--board', boardDir, '--segment', '1', '--min-free-bytes', '1'], signing.envVerify);
    assert.equal(p1Res.status, 0, p1Res.stderr || p1Res.stdout);
    const card1 = JSON.parse(p1Res.stdout);

    const p2Res = runVs(['assemble', '--film', filmDir, '--board', boardDir, '--segment', '2', '--min-free-bytes', '1'], signing.envVerify);
    assert.equal(p2Res.status, 0, p2Res.stderr || p2Res.stdout);
    const card2 = JSON.parse(p2Res.stdout);

    if (mode === 'bump_version') {
      const doc = JSON.parse(readFileSync(join(filmDir, 'shots.json'), 'utf8'));
      doc.shots.find((s) => s.id === 'C1').version = 2;
      writeFileSync(join(filmDir, 'shots.json'), `${JSON.stringify(doc, null, 2)}\n`);
    } else if (mode === 'tamper_file') {
      const abs = join(filmDir, paths.c1Rel);
      const bytes = readFileSync(abs);
      bytes[bytes.length - 1] ^= 0xff;
      writeFileSync(abs, bytes);
    } else {
      const doc = JSON.parse(readFileSync(join(filmDir, 'shots.json'), 'utf8'));
      doc.shots = doc.shots.filter((s) => s.id !== 'C1' && s.id !== 'C2');
      writeFileSync(join(filmDir, 'shots.json'), `${JSON.stringify(doc, null, 2)}\n`);
      // 重签变更后的范围，模拟合法变更后仍尝试复用旧卡
      grantSignedBudget(filmDir, signing, { gate: 'g1', images: 20, videos: 10, videoSec: 60, videoModel: 'minimax-h3' });
    }

    const beforeLedger = readFileSync(join(filmDir, 'orders.jsonl'), 'utf8');
    const replyFile = join(tmp.root, 'reply.json');
    writeFileSync(replyFile, JSON.stringify({
      role: 'user', segment: '1', card: card1.card, message_id: `msg-${mode}`, decision: '通过',
    }));
    const rReply = runSigned(['order', 'reply', '--film', filmDir, '--reply', replyFile]);
    assert.equal(rReply.status, 2, rReply.stdout || rReply.stderr);
    assert.match(rReply.stderr + rReply.stdout, /C1/);
    assert.equal(readFileSync(join(filmDir, 'orders.jsonl'), 'utf8'), beforeLedger);

    if (mode === 'remove_shot') {
      const reply2File = join(tmp.root, 'reply-seg2.json');
      writeFileSync(reply2File, JSON.stringify({
        role: 'user', segment: '2', card: card2.card, message_id: 'msg-seg2-removed', decision: '通过',
      }));
      const rReply2 = runSigned(['order', 'reply', '--film', filmDir, '--reply', reply2File]);
      assert.equal(rReply2.status, 2, rReply2.stdout || rReply2.stderr);
      assert.match(rReply2.stderr + rReply2.stdout, /C2/);
      assert.equal(readFileSync(join(filmDir, 'orders.jsonl'), 'utf8'), beforeLedger);
    }

    // 即便旧卡已先登记通过，之后 C1 换版、文件被篡改或移除并重签范围，启动 A1 升档也必须拒绝
    appendOrderRecord(filmDir, {
      type: 'reply', card: card1.card, segment: '1', drafts: card1.drafts, renders: card1.renders,
      decision: '通过', message_id: `pre-${mode}`, redo: [], created_at: new Date().toISOString(),
    });
    const beforeUp = readFileSync(join(filmDir, 'orders.jsonl'), 'utf8');
    const rUp = runSigned(['order', 'upgrade', '--film', filmDir, '--draft', 'draft-A1', '--order', `up-${mode}`, '--min-free-bytes', '1']);
    assert.equal(rUp.status, 2, rUp.stdout || rUp.stderr);
    assert.match(rUp.stderr + rUp.stdout, /C1/);
    assert.equal(readFileSync(join(filmDir, 'orders.jsonl'), 'utf8'), beforeUp);
  }
});
