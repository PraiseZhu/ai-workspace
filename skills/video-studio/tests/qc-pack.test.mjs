import { runProgramQc } from '../scripts/lib/qc-program.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  LAYOUT,
  createImage,
  decodePng,
  readCode,
  selectVideoFrames,
  transitionFrames,
  writePng,
} from '../scripts/lib/qc-vision.mjs';
import { sha256File } from '../scripts/lib/film.mjs';
import { runFfmpegCommand } from '../scripts/lib/frames.mjs';
import { runVs } from './fixtures/helpers.mjs';
import { makeEndpointClip, generateSmoothClip, skipIfCiMissingFfmpeg } from './fixtures/qc/make-fixtures.mjs';
import { perfectVision, keyPath, readJson, setupVisionEnv, syntheticScene } from './fixtures/vision/make-vision.mjs';

function packKeyframe(e, extra = []) {
  const res = runVs(['qc', 'pack', '--film', e.filmDir, '--shot', 'S06', '--attempt', '1', '--kind', 'keyframe', '--json', ...extra], e.env);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  return JSON.parse(res.stdout);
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

test('SC2 qc pack --kind keyframe：每张图整图 + 4 张放大图，白边印 4 位编号，混入 1 张对照图', () => {
  const e = setupVisionEnv();
  try {
    const out = packKeyframe(e);
    const key = readJson(keyPath(e.libDir, 'synth-film', 'S06', 1));
    // 1 张输入关键帧 + 1 张对照图
    assert.equal(key.items.length, 2);
    const canaries = key.items.filter((k) => k.source === 'canary');
    assert.equal(canaries.length, 1, '包里正好混进 1 张对照图');
    assert.equal(canaries[0].canary.defect, 'hands_count');
    assert.equal(canaries[0].canary.suite, 'hands');
    assert.equal(key.canary.item_id, canaries[0].id);
    const codes = key.items.map((k) => k.code);
    assert.equal(new Set(codes).size, codes.length, '编号互不相同');

    for (const item of key.items) {
      assert.match(item.code, /^\d{4}$/);
      assert.deepEqual(item.files, [0, 1, 2, 3, 4].map((t) => `${item.id}-${t}.png`), '整图 1 张 + 放大图 4 张');
      const imgs = item.files.map((f) => decodePng(readFileSync(join(out.pack_dir, f))));
      for (const img of imgs) {
        // 白边上印的编号读出来就是这个条目的编号
        assert.equal(readCode(img), item.code);
        // 白边：左右下 24 像素、顶部 80 像素白带，编号区以外全白，不盖住画面
        for (const [x, y] of [[0, 0], [img.width - 1, 0], [0, img.height - 1], [img.width - 1, img.height - 1], [img.width - 1, LAYOUT.band - 1]]) {
          const o = (y * img.width + x) * 3;
          assert.deepEqual([...img.data.subarray(o, o + 3)], [255, 255, 255]);
        }
        assert.equal(Math.max(img.width - 2 * LAYOUT.pad, img.height - LAYOUT.band - LAYOUT.pad), LAYOUT.long, '画面长边统一 1200');
      }
      // 4 块放大图分别取整图四角各 60%（左上块左上角像素 = 整图画面左上角像素）
      const whole = imgs[0];
      const tl = imgs[1];
      const pix = (img, x, y) => [...img.data.subarray((y * img.width + x) * 3, (y * img.width + x) * 3 + 3)];
      assert.deepEqual(pix(tl, LAYOUT.pad, LAYOUT.band), pix(whole, LAYOUT.pad, LAYOUT.band));
    }
    const listed = readdirSync(out.pack_dir).sort();
    assert.deepEqual(listed, [...key.items.flatMap((k) => k.files), 'questions.json'].sort());
  } finally {
    e.cleanup();
  }
});

test('SC2 验片包目录里逐个文件都不含答案（编号、对照图、标准答案、来源文件名）', () => {
  const e = setupVisionEnv();
  try {
    const out = packKeyframe(e);
    const key = readJson(keyPath(e.libDir, 'synth-film', 'S06', 1));
    const manifest = readJson(join(e.libDir, 'data', 'exam-manifest.json'));
    const secrets = [
      key.canary.exam_item,
      key.canary.file_sha256,
      'canary',
      '对照',
      'has_defect',
      'hands_count"',
      ...manifest.suites.hands.items.flatMap((i) => [i.id, i.file, i.sha256, i.file.split('/').pop()]),
      ...key.inputs.map((i) => i.sha256),
      'S06_first',
    ];
    const files = readdirSync(out.pack_dir);
    assert.ok(files.length >= 11);
    const codes = new Set(key.items.map((k) => k.code));
    for (const f of files) {
      const buf = readFileSync(join(out.pack_dir, f));
      if (f.endsWith('.png')) {
        // 图片只有像素：除 IHDR/IDAT/IEND 外没有任何块，文字答案无处可藏（编号只以像素印在白边上）
        assert.deepEqual(pngChunkTypes(buf).filter((t) => !['IHDR', 'IDAT', 'IEND'].includes(t)), [], `${f} 不带任何文字块`);
        continue;
      }
      const text = buf.toString('utf8');
      for (const s of secrets) {
        if (f === 'questions.json' && s === 'hands_count"') continue; // 缺陷词表里列出可选缺陷名是题面，不是答案
        assert.equal(text.includes(s), false, `${f} 不应含 ${s}`);
      }
      // 任何独立的 4 位数字都不能是编号（包号是十六进制串，单独排除，避免偶然撞号）
      const withoutPackId = text.replaceAll(key.pack_id, '');
      for (const m of withoutPackId.matchAll(/(?<![0-9A-Za-z])\d{4}(?![0-9A-Za-z])/g)) {
        assert.equal(codes.has(m[0]), false, `${f} 不应含编号 ${m[0]}`);
      }
    }
    const q = JSON.parse(readFileSync(join(out.pack_dir, 'questions.json'), 'utf8'));
    assert.equal(q.pack_id, key.pack_id);
    assert.deepEqual(q.items.map((i) => i.id), key.items.map((k) => k.id));
    for (const item of q.items) assert.deepEqual(Object.keys(item).sort(), ['files', 'id']);
    // 契约 detector=vision 的每一条都变成一道题，看得见手的镜头加数手指题
    assert.ok(q.questions.some((x) => x.source === 'hands.count'));
    assert.ok(q.questions.some((x) => x.source === 'style.flat_cel'));
    // 答案文件在资料库 data/qc-keys/，不在片子目录
    assert.equal(existsSync(join(e.filmDir, 'qc', 'S06', 'v1', 'key.json')), false);
    assert.ok(existsSync(keyPath(e.libDir, 'synth-film', 'S06', 1)));
  } finally {
    e.cleanup();
  }
});

test('预审 P2-6：--force 重出时新输入出错，旧包和旧答案原样保留', () => {
  const e = setupVisionEnv();
  try {
    packKeyframe(e);
    const before = readJson(keyPath(e.libDir, 'synth-film', 'S06', 1));
    const packDir = join(e.filmDir, 'qc', 'S06', 'v1', 'pack');
    const files = readdirSync(packDir).sort();
    const bad = runVs(['qc', 'pack', '--film', e.filmDir, '--shot', 'S06', '--attempt', '1', '--kind', 'keyframe', '--image', join(e.root, 'missing.png'), '--force', '--json'], e.env);
    assert.notEqual(bad.status, 0);
    assert.deepEqual(readdirSync(packDir).sort(), files);
    assert.equal(readJson(keyPath(e.libDir, 'synth-film', 'S06', 1)).pack_id, before.pack_id);
    assert.deepEqual(readdirSync(join(e.filmDir, 'qc', 'S06', 'v1')).sort(), ['pack', 'program.json']);
  } finally {
    e.cleanup();
  }
});

test('qc pack：同一次重复出包被拒（PACK_EXISTS），加 --force 才重出且编号换新', () => {
  const e = setupVisionEnv();
  try {
    packKeyframe(e);
    const first = readJson(keyPath(e.libDir, 'synth-film', 'S06', 1));
    const again = runVs(['qc', 'pack', '--film', e.filmDir, '--shot', 'S06', '--attempt', '1', '--kind', 'keyframe', '--json'], e.env);
    assert.equal(again.status, 3);
    assert.equal(JSON.parse(again.stdout).code, 'PACK_EXISTS');
    packKeyframe(e, ['--force']);
    const second = readJson(keyPath(e.libDir, 'synth-film', 'S06', 1));
    assert.notEqual(second.pack_id, first.pack_id);
  } finally {
    e.cleanup();
  }
});

test('qc pack：资料库没有可用对照图时拒绝出包（NO_CANARY）', () => {
  const e = setupVisionEnv();
  try {
    const manifestPath = join(e.libDir, 'data', 'exam-manifest.json');
    const original = readJson(manifestPath);
    const m = readJson(manifestPath);
    m.suites.hands.items = m.suites.hands.items.filter((i) => !i.answer.has_defect);
    writeFileSync(manifestPath, JSON.stringify(m));
    const res = runVs(['qc', 'pack', '--film', e.filmDir, '--shot', 'S06', '--attempt', '1', '--kind', 'keyframe', '--json'], e.env);
    assert.equal(res.status, 2);
    assert.equal(JSON.parse(res.stdout).code, 'NO_CANARY');
    // 预审 P2-6：失败不留半个包，补好对照图后不加 --force 也能出包
    const v1 = join(e.filmDir, 'qc', 'S06', 'v1');
    assert.deepEqual(readdirSync(v1), ['program.json']);
    writeFileSync(manifestPath, JSON.stringify(original));
    const ok = runVs(['qc', 'pack', '--film', e.filmDir, '--shot', 'S06', '--attempt', '1', '--kind', 'keyframe', '--json'], e.env);
    assert.equal(ok.status, 0, ok.stdout);
  } finally {
    e.cleanup();
  }
});

test('视频抽帧规则：可疑帧全收、每 6 帧 1 帧、看得见手每 12 帧放大、运动段每 4 帧；交接窗口前后各 0.5 秒', () => {
  const picks = selectVideoFrames({ frameCount: 30, suspicious: [7, 29], handsVisible: true, moveRange: [10, 18] });
  const frames = picks.map((p) => p.frame);
  assert.deepEqual(frames, [0, 6, 7, 10, 12, 14, 18, 24, 29]);
  assert.deepEqual(picks.filter((p) => p.zoom).map((p) => p.frame), [0, 12, 24]);
  assert.deepEqual(picks.find((p) => p.frame === 7).reasons, ['suspicious']);
  const plain = selectVideoFrames({ frameCount: 13 });
  assert.deepEqual(plain.map((p) => p.frame), [0, 6, 12]);
  assert.ok(plain.every((p) => !p.zoom));
  const win = transitionFrames({ frameCount: 100, fps: 24, cuts: [50] });
  assert.equal(win.length, 24);
  assert.equal(win[0].frame, 38);
  assert.equal(win[win.length - 1].frame, 61);
});

test('qc pack --kind video：可疑帧进包、每页 6 格、对照图混进某一页', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const e = setupVisionEnv('vs-video-', [1]);
  try {
    const clip = join(e.filmDir, 'shots', 'S06', 'video', 'S06_v1.mp4');
    generateSmoothClip(clip, { frames: 48, audioFreqHz: null });
    const res = runVs(['qc', 'pack', '--no-program', '仅验证抽帧和题目', '--film', e.filmDir, '--shot', 'S06', '--attempt', '2', '--kind', 'video', '--video', clip, '--json'], e.env);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const out = JSON.parse(res.stdout);
    const key = readJson(keyPath(e.libDir, 'synth-film', 'S06', 2));
    const inputs = key.items.filter((k) => k.source === 'input');
    // 48 帧：每 6 帧 8 张，看得见手的每 12 帧（0,12,24,36）带放大图
    assert.deepEqual(inputs.map((k) => k.frame), [0, 6, 12, 18, 24, 30, 36, 42]);
    assert.equal(key.items.filter((k) => k.source === 'canary').length, 1);
    const pages = out.files.filter((f) => f.startsWith('page-'));
    assert.equal(pages.length, Math.ceil(key.items.length / 6));
    const page1 = decodePng(readFileSync(join(out.pack_dir, pages[0])));
    assert.equal(readCode(page1), key.items[0].code, '第 1 格白边印第 1 个条目的编号');
    for (const k of inputs.filter((x) => [0, 12, 24, 36].includes(x.frame))) assert.equal(k.files.length, 4);
  } finally {
    e.cleanup();
  }
});

test('预审 P2-8：不给 --video 时取最近一次收取的视频，不误抓 render_preview 预览帧', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const e = setupVisionEnv();
  try {
    const clip = join(e.filmDir, 'shots', 'S06', 'video', 'S06_v1.mp4');
    generateSmoothClip(clip, { frames: 24, audioFreqHz: null });
    const preview = join(e.filmDir, 'renders', 'S06', 'preview-0.png');
    writePng(preview, syntheticScene(5));
    const lines = [
      { type: 'collect', source: 'collect', order_id: 'O-V', shot: 'S06', step: 'video', files: [{ path: 'shots/S06/video/S06_v1.mp4', sha256: sha256File(clip) }] },
      { type: 'render', source: 'render', shot: 'S06', step: 'render_preview', files: [{ path: 'renders/S06/preview-0.png', sha256: sha256File(preview) }] },
    ];
    appendFileSync(join(e.filmDir, 'orders.jsonl'), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
    const res = runVs(['qc', 'pack', '--no-program', '仅验证抽帧和题目', '--film', e.filmDir, '--shot', 'S06', '--attempt', '3', '--kind', 'video', '--json'], e.env);
    assert.equal(res.status, 0, res.stdout);
    const key = readJson(keyPath(e.libDir, 'synth-film', 'S06', 3));
    assert.equal(key.inputs[0].file, 'shots/S06/video/S06_v1.mp4');
  } finally {
    e.cleanup();
  }
});

const CHAR_Q_RE = /人物|角色|主角|脸型|五官|轮廓|头身比|外套|手指数|face\.closeup|hands\.count|hero\.|film\.char\./i;
const STYLE_Q_RE = /画风|厚涂|平涂|描边|style\.|painterly/i;
const WARMTH_Q_RE = /暖光|冷暖|主光源|光线|ref_stats|warmth/i;
const FLASH_OR_TRANS_Q_RE = /白闪|黑闪|闪帧|转场|过场|跳变|穿插|flash|transition|motion_distortion/i;

function countQuestionKinds(questions) {
  const textOf = (q) => `${q.source || ''} ${q.question || ''}`;
  return {
    character: questions.filter((q) => CHAR_Q_RE.test(textOf(q))).length,
    style: questions.filter((q) => STYLE_Q_RE.test(textOf(q))).length,
    warmth: questions.filter((q) => WARMTH_Q_RE.test(textOf(q))).length,
    flashOrTransition: questions.filter((q) => FLASH_OR_TRANS_Q_RE.test(textOf(q))).length,
  };
}

test('#406 SC1 纯黑无角色 mode C 过场不出人物、画风、暖光题，黑闪/白闪/转场题照常出；加 1 个角色后三类题恢复 > 0', () => {
  const e = setupVisionEnv('vs-406-sc1-');
  try {
    // 准备一个纯黑图片作为 mode C 无角色镜头 S07 的输入，同时写一份带 ref_stats 的 program.json
    const blackImg = join(e.filmDir, 'shots', 'S07', 'keyframes', 'S07_black.png');
    writePng(blackImg, createImage(320, 180, 0));
    writePng(join(e.filmDir, 'refs', 'keyframes', 'S07.png'), syntheticScene(7));
    const shotsPath = join(e.filmDir, 'shots.json');
    const shotsDoc = readJson(shotsPath);
    const s07 = shotsDoc.shots.find((s) => s.id === 'S07');
    s07.mode = 'C';
    s07.characters = [];
    s07.hands_visible = false;
    s07.face_closeup = false;
    s07.props = [];
    s07.must_keep = ['转场过程无穿插'];
    s07.never = ['不得出现白闪或黑闪'];
    writeFileSync(shotsPath, JSON.stringify(shotsDoc, null, 2));

    const v1Dir = join(e.filmDir, 'qc', 'S07', 'v1');
    mkdirSync(v1Dir, { recursive: true });
    writeFileSync(
      join(v1Dir, 'program.json'),
      JSON.stringify({
        schema: 1,
        shot: 'S07',
        attempt: 1,
        kind: 'keyframe',
        pass: true,
        auto_pass: false,
        defects: [],
        suspicious_frames: [],
        vision_questions: [{ id: 'ref_stats', question: '整体亮度和冷暖是否一致？' }],
      }),
    );

    const resBlack = runVs(
      ['qc', 'pack', '--film', e.filmDir, '--shot', 'S07', '--attempt', '1', '--kind', 'keyframe', '--image', blackImg, '--json'],
      e.env,
    );
    assert.equal(resBlack.status, 0, resBlack.stderr || resBlack.stdout);
    const packBlack = JSON.parse(resBlack.stdout);
    const qBlack = readJson(join(packBlack.pack_dir, 'questions.json')).questions;
    const countsBlack = countQuestionKinds(qBlack);
    assert.equal(countsBlack.character, 0, JSON.stringify(qBlack));
    assert.equal(countsBlack.style, 0, JSON.stringify(qBlack));
    assert.equal(countsBlack.warmth, 0, JSON.stringify(qBlack));
    assert.ok(countsBlack.flashOrTransition >= 2, `黑闪/白闪/转场题应照常出：${JSON.stringify(qBlack)}`);
    assert.equal(existsSync(join(packBlack.pack_dir, 'reference-ref_stats.png')), false);
    assert.equal(readJson(keyPath(e.libDir, 'synth-film', 'S07', 1)).pure_black_transition, true);

    // 同一夹具改成有 1 个角色后，人物、画风、暖光三类题全部恢复 > 0
    s07.characters = ['hero'];
    writeFileSync(shotsPath, JSON.stringify(shotsDoc, null, 2));
    const resWithChar = runVs(
      ['qc', 'pack', '--film', e.filmDir, '--shot', 'S07', '--attempt', '1', '--kind', 'keyframe', '--image', blackImg, '--force', '--json'],
      e.env,
    );
    assert.equal(resWithChar.status, 0, resWithChar.stderr || resWithChar.stdout);
    const packChar = JSON.parse(resWithChar.stdout);
    const qChar = readJson(join(packChar.pack_dir, 'questions.json')).questions;
    const countsChar = countQuestionKinds(qChar);
    assert.ok(countsChar.character > 0, `有角色时人物题应 > 0：${JSON.stringify(qChar)}`);
    assert.ok(countsChar.style > 0, `有角色时画风题应 > 0：${JSON.stringify(qChar)}`);
    assert.ok(countsChar.warmth > 0, `有角色时暖光题应 > 0：${JSON.stringify(qChar)}`);
    assert.equal(readJson(keyPath(e.libDir, 'synth-film', 'S07', 1)).pure_black_transition, undefined);
  } finally {
    e.cleanup();
  }
});

test('#406 SC1 纯黑无角色 mode C 视频过场：即使契约未手写闪帧/转场条，也自动出黑闪/白闪与转场题且不出人物/画风/暖光题', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const e = setupVisionEnv('vs-406-sc1-vid-');
  try {
    const blackClip = join(e.filmDir, 'shots', 'S07', 'video', 'S07_black.mp4');
    mkdirSync(join(e.filmDir, 'shots', 'S07', 'video'), { recursive: true });
    runFfmpegCommand('ffmpeg', [
      '-v', 'error', '-xerror', '-y',
      '-f', 'lavfi', '-i', 'color=c=black:s=320x180:r=24:d=1',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      blackClip,
    ]);
    const shotsPath = join(e.filmDir, 'shots.json');
    const shotsDoc = readJson(shotsPath);
    const s07 = shotsDoc.shots.find((s) => s.id === 'S07');
    s07.mode = 'C';
    s07.characters = [];
    s07.hands_visible = false;
    s07.face_closeup = false;
    s07.props = [];
    s07.must_keep = [];
    s07.never = [];
    writeFileSync(shotsPath, JSON.stringify(shotsDoc, null, 2));

    const res = runVs(
      ['qc', 'pack', '--no-program', '仅验证抽帧和题目', '--film', e.filmDir, '--shot', 'S07', '--attempt', '1', '--kind', 'video', '--video', blackClip, '--json'],
      e.env,
    );
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const qs = readJson(join(JSON.parse(res.stdout).pack_dir, 'questions.json')).questions;
    const c = countQuestionKinds(qs);
    assert.equal(c.character, 0, JSON.stringify(qs));
    assert.equal(c.style, 0, JSON.stringify(qs));
    assert.equal(c.warmth, 0, JSON.stringify(qs));
    assert.ok(c.flashOrTransition >= 2, JSON.stringify(qs));

    // 同一纯黑视频改成有 1 个角色后恢复三类题
    s07.characters = ['hero'];
    writeFileSync(shotsPath, JSON.stringify(shotsDoc, null, 2));
    const resChar = runVs(
      ['qc', 'pack', '--no-program', '仅验证抽帧和题目', '--film', e.filmDir, '--shot', 'S07', '--attempt', '1', '--kind', 'video', '--video', blackClip, '--force', '--json'],
      e.env,
    );
    assert.equal(resChar.status, 0, resChar.stderr || resChar.stdout);
    const qsChar = readJson(join(JSON.parse(resChar.stdout).pack_dir, 'questions.json')).questions;
    const cChar = countQuestionKinds(qsChar);
    assert.ok(cChar.character > 0 && cChar.style > 0 && cChar.warmth > 0, JSON.stringify(qsChar));

    // P2-1 回归：全黑视频仅在第 1 帧（非抽样帧）出现红画面时，不能按纯黑处理，人物/画风/暖光题应照常出
    const redFrame1Clip = join(e.filmDir, 'shots', 'S07', 'video', 'S07_red1.mp4');
    runFfmpegCommand('ffmpeg', [
      '-v', 'error', '-xerror', '-y',
      '-f', 'lavfi', '-i', 'color=c=black:s=320x180:r=24:d=1',
      '-vf', "drawbox=x=0:y=0:w=iw:h=ih:color=red:t=fill:enable='eq(n,1)'",
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      redFrame1Clip,
    ]);
    s07.characters = [];
    writeFileSync(shotsPath, JSON.stringify(shotsDoc, null, 2));
    const resRed1 = runVs(
      ['qc', 'pack', '--no-program', '仅验证抽帧和题目', '--film', e.filmDir, '--shot', 'S07', '--attempt', '2', '--kind', 'video', '--video', redFrame1Clip, '--json'],
      e.env,
    );
    assert.equal(resRed1.status, 0, resRed1.stderr || resRed1.stdout);
    const qsRed1 = readJson(join(JSON.parse(resRed1.stdout).pack_dir, 'questions.json')).questions;
    const cRed1 = countQuestionKinds(qsRed1);
    assert.ok(cRed1.character > 0 && cRed1.style > 0 && cRed1.warmth > 0, `非抽样帧有画面不能判纯黑：${JSON.stringify(qsRed1)}`);
    assert.equal(readJson(keyPath(e.libDir, 'synth-film', 'S07', 2)).pure_black_transition, undefined);
  } finally {
    e.cleanup();
  }
});

test('#406 P2-2 回归：纯黑过场精确区分白闪/黑闪覆盖、保留 film.never 闪帧与自定义 id 镜头规则、过滤含暖光画风的过场条', () => {
  const e = setupVisionEnv('vs-406-p22-');
  try {
    const blackImg = join(e.filmDir, 'shots', 'S07', 'keyframes', 'S07_black.png');
    writePng(blackImg, createImage(320, 180, 0));

    // film.json 加一条 film.never 讲黑闪；shots.json 加自定义 id「不得出现字幕」、只写白闪以及含暖光画风的过场条
    const filmPath = join(e.filmDir, 'film.json');
    const filmDoc = readJson(filmPath);
    filmDoc.style.never = ['不得出现黑闪'];
    writeFileSync(filmPath, JSON.stringify(filmDoc, null, 2));

    const shotsPath = join(e.filmDir, 'shots.json');
    const shotsDoc = readJson(shotsPath);
    const s07 = shotsDoc.shots.find((s) => s.id === 'S07');
    s07.mode = 'C';
    s07.characters = [];
    s07.hands_visible = false;
    s07.face_closeup = false;
    s07.props = [];
    s07.must_keep = ['过场保持暖光画风'];
    s07.never = ['不得出现白闪', { id: 'no_subtitles', text: '不得出现字幕' }];
    writeFileSync(shotsPath, JSON.stringify(shotsDoc, null, 2));

    const res = runVs(
      ['qc', 'pack', '--no-program', '仅验证抽帧和题目', '--film', e.filmDir, '--shot', 'S07', '--attempt', '1', '--kind', 'keyframe', '--image', blackImg, '--json'],
      e.env,
    );
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const qs = readJson(join(JSON.parse(res.stdout).pack_dir, 'questions.json')).questions;
    const c = countQuestionKinds(qs);
    assert.equal(c.character, 0, JSON.stringify(qs));
    assert.equal(c.style, 0, JSON.stringify(qs));
    assert.equal(c.warmth, 0, JSON.stringify(qs));
    assert.ok(qs.some((q) => q.source === 'film.never.1' && /黑闪/.test(q.question)), `film.never.1 黑闪应保留：${JSON.stringify(qs)}`);
    assert.ok(qs.some((q) => q.source === 'no_subtitles' && /字幕/.test(q.question)), `自定义 id 镜头规则应保留：${JSON.stringify(qs)}`);
    assert.ok(!qs.some((q) => /暖光画风/.test(q.question)), `暖光画风条应过滤：${JSON.stringify(qs)}`);
    assert.ok(qs.some((q) => /白闪/.test(q.question)) && qs.some((q) => /黑闪/.test(q.question)), JSON.stringify(qs));
    assert.ok(qs.some((q) => q.source === 'motion_distortion'), `过滤暖光过场条后应补齐转场题：${JSON.stringify(qs)}`);

    // 去掉 film.never 的黑闪后，镜头只写了「不得出现白闪」时应自动补出黑闪题
    filmDoc.style.never = [];
    writeFileSync(filmPath, JSON.stringify(filmDoc, null, 2));
    const resOnlyWhite = runVs(
      ['qc', 'pack', '--no-program', '仅验证抽帧和题目', '--film', e.filmDir, '--shot', 'S07', '--attempt', '1', '--kind', 'keyframe', '--image', blackImg, '--force', '--json'],
      e.env,
    );
    assert.equal(resOnlyWhite.status, 0, resOnlyWhite.stderr || resOnlyWhite.stdout);
    const qsOnlyWhite = readJson(join(JSON.parse(resOnlyWhite.stdout).pack_dir, 'questions.json')).questions;
    assert.ok(qsOnlyWhite.some((q) => /白闪/.test(q.question)), JSON.stringify(qsOnlyWhite));
    assert.ok(qsOnlyWhite.some((q) => /黑闪/.test(q.question)), `只写了白闪时必须补齐黑闪题：${JSON.stringify(qsOnlyWhite)}`);
  } finally {
    e.cleanup();
  }
});

test('#487 新片锁类，旧片显式指定仍可用，缺资格转人工', t => {
  const e = setupVisionEnv();
  t.after(e.cleanup);
  const old = packKeyframe(e, ['--canary-suite','hands']);
  assert.ok(old.pack_id);
  const film = join(e.filmDir,'film.json');
  const template = readJson(new URL('../templates/film/film.json', import.meta.url));
  assert.equal(template.canary_version, 1);
  writeFileSync(film, JSON.stringify({ ...readJson(film), canary_version: template.canary_version }));
  const args = ['qc','pack','--film',e.filmDir,'--shot','S06','--attempt','2','--kind','keyframe','--json'];
  const wrong = runVs([...args,'--canary-suite','props'], e.env);
  assert.equal(wrong.status, 3);
  assert.match(wrong.stderr + wrong.stdout,/CANARY_CATEGORY_MISMATCH/);
  const blocked = runVs(args,e.env);
  assert.equal(blocked.status, 2);
  assert.match(blocked.stderr + blocked.stdout,/CANARY_UNTRUSTED/);
  const dir = join(e.filmDir,'qc','S06','v2');
  const report = readJson(join(dir,'report.json'));
  assert.equal(report.result, 'needs_human');
  assert.equal(report.valid, false);
  assert.equal(existsSync(join(dir,'pack')), false);
  assert.equal(readJson(keyPath(e.libDir,'synth-film','S06',1)).pack_id,old.pack_id);
});

test('#487 缺题转人工后同次重出必须明确强制且保留旧报告', t => {
  const e = setupVisionEnv();
  t.after(e.cleanup);
  const film = join(e.filmDir,'film.json');
  const old = readJson(film);
  writeFileSync(film, JSON.stringify({ ...old, canary_version: 1 }));
  const args = ['qc','pack','--film',e.filmDir,'--shot','S06','--attempt','1','--kind','keyframe','--json'];
  assert.equal(runVs(args,e.env).status, 2);
  const dir = join(e.filmDir,'qc','S06','v1');
  const report = join(dir,'report.json');
  const original = readFileSync(report,'utf8');
  assert.equal(JSON.parse(original).result, 'needs_human');
  const retry = runVs(args,e.env);
  assert.equal(retry.status, 3);
  assert.match(retry.stderr+retry.stdout, /PACK_EXISTS/);
  assert.equal(readFileSync(report,'utf8'),original);
  writeFileSync(film,JSON.stringify(old));
  packKeyframe(e,['--force']);
  assert.equal(existsSync(report),false);
  assert.equal(readFileSync(join(dir,'superseded','unknown','report.json'),'utf8'),original);
});

test('#707 程序报告必须属于本镜本次，例外要写原因', (t) => {
  const e = setupVisionEnv('vs-missing-', [1]);
  t.after(e.cleanup);
  const dir = join(e.filmDir, 'qc', 'S06', 'v2');
  const pack = (kind, ...extra) => runVs(['qc', 'pack', '--film', e.filmDir, '--shot', 'S06',
    '--attempt', '2', '--kind', kind, '--json', ...extra], e.env);
  for (const kind of ['video', 'keyframe']) {
    for (const extra of [[], ['--no-program', '  ']]) {
      const result = pack(kind, ...extra);
      assert.notEqual(result.status, 0);
      assert.equal(JSON.parse(result.stdout).code, 'MISSING_PROGRAM');
      assert.equal(existsSync(join(dir, 'pack')), false);
    }
  }
  mkdirSync(dir, { recursive: true });
  for (const report of [{ shot: 'S07', attempt: 2 }, { shot: 'S06', attempt: 1 }]) {
    writeFileSync(join(dir, 'program.json'), JSON.stringify(report));
    assert.equal(JSON.parse(pack('keyframe').stdout).code, 'MISSING_PROGRAM');
    assert.equal(existsSync(join(dir, 'pack')), false);
  }
  const out = pack('keyframe', '--no-program', '人工复核');
  assert.equal(out.status, 0, out.stdout);
  assert.equal(readJson(keyPath(e.libDir, 'synth-film', 'S06', 2)).no_program_reason, '人工复核');
});

test('#707 转场包沿用剪辑点，不要求单镜程序报告', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const e = setupVisionEnv('vs-transition-', []);
  t.after(e.cleanup);
  const clip = join(e.filmDir, 'edit', 'transition.mp4');
  generateSmoothClip(clip, { frames: 24, audioFreqHz: null });
  const res = runVs(['qc', 'pack', '--film', e.filmDir, '--shot', 'S06', '--attempt', '1',
    '--kind', 'transition', '--video', clip, '--cuts', '12', '--json'], e.env);
  assert.equal(res.status, 0, res.stdout);
  assert.ok(existsSync(JSON.parse(res.stdout).pack_dir));
});

test('首尾三联图只作参考，两路答不一致不新增缺陷或人工复核', t => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const e = setupVisionEnv();
  t.after(e.cleanup);
  const clip = makeEndpointClip(e.filmDir, 3);
  const path = join(e.filmDir, 'shots.json');
  const shots = readJson(path);
  const targets = shots.shots[0].targets;
  targets.hero_image = 'start.png';
  targets.last_image = 'end.png';
  function check(attempt, enabled) {
    writeFileSync(path, JSON.stringify(shots));
    runProgramQc({ filmDir: e.filmDir, shotId: 'S06', env: e.env, attempt,
      videoPath: clip.videoPath, measureEndpoints: enabled });
    const common = ['--film', e.filmDir, '--shot', 'S06', '--attempt', String(attempt), '--json'];
    const pack = runVs(['qc','pack', ...common, '--kind','video','--video',clip.videoPath], e.env);
    assert.equal(pack.status, 0, pack.stderr || pack.stdout);
    const dir = JSON.parse(pack.stdout).pack_dir;
    const key = readJson(keyPath(e.libDir, 'synth-film', 'S06', attempt));
    const questions = readJson(join(dir, 'questions.json'));
    assert.equal(questions.questions.filter(q => q.kind === 'record').length, Number(enabled));
    const files = readdirSync(dir).filter(f => f.startsWith('reference-endpoint-')).sort();
    const expected = targets.last_image ? ['first','last'] : ['first'];
    assert.deepEqual(files, enabled ? expected.map(s => 'reference-endpoint-' + s + '.png') : []);
    for (const file of files) {
      assert.ok(!JSON.stringify(questions.items).includes(file));
      const png = readFileSync(join(dir, file));
      assert.deepEqual(pngChunkTypes(png), ['IHDR','IDAT','IEND']);
      const img = decodePng(png);
      assert.equal(img.width, 3 * 640);
      assert.equal(img.height, 360);
      const bright = file.includes('first') ? 120 : 510;
      for (const x of [bright, 640 - bright]) {
        const offset = x * 3;
        assert.equal(img.data[offset] > 200, x === bright);
        assert.ok(Math.abs(img.data[offset] - img.data[offset + 640 * 3]) <= 4);
        assert.ok(img.data[offset + 1280 * 3] < 15);
      }
    }
    for (const [route, model] of [['video-qc','verifier-one'],['video-qc-b','verifier-two']]) {
      const vision = perfectVision(key);
      if (enabled) Object.assign(vision.answers.find(a => a.id === key.endpoint_question),
        { pass: false, note: '不一致', items: [] });
      const file = join(e.root, route + '.json');
      writeFileSync(file, JSON.stringify(vision));
      const res = runVs(['qc','record', ...common, '--vision',file,'--verifier-model',model,'--route',route], e.env);
      assert.equal(res.status, 0, res.stderr || res.stdout);
    }
    return readJson(join(e.filmDir, 'qc','S06','v' + attempt,'report.json'));
  }
  const baseline = check(1, false);
  const report = check(2, true);
  assert.deepEqual(report.endpoints.map(a => [a.route,a.pass,a.note]).sort(),
    [['video-qc',false,'不一致'],['video-qc-b',false,'不一致']]);
  for (const field of ['result','defects','needs_human']) assert.deepEqual(report[field], baseline[field]);
  delete targets.last_image;
  check(3, true);
});

test('接缝并排图只给同场切点，两路答不连续不改变结论，旧检查仍可验', t => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const e = setupVisionEnv('vs-seam-pack-', []);
  t.after(e.cleanup);
  mkdirSync(join(e.filmDir, 'edit'), { recursive: true });
  const clip = join(e.filmDir, 'edit', 'transition.mp4');
  runFfmpegCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i',
    "nullsrc=s=320x180:r=24,geq=lum='if(eq(N,11),210,40)':cb=128:cr=128",
    '-frames:v', '48', '-c:v', 'libx264', clip]);
  function check(attempt, enabled) {
    const cut_points = [12, 24, 36].map(frame => ({
      frame, ...(enabled && { seam: { same_scene: frame !== 24, within: false, ssim: 0.12345 } }),
    }));
    writeFileSync(join(e.filmDir, 'edit', 'assemble-check.json'), JSON.stringify({
      schema: 1, type: 'assemble_check', pass: true, fps: 24, cut_points,
      master: { frames: 48, sha256: sha256File(clip) },
      checks: { clips_frame_count: true, master_frame_count: true, master_audio_tracks: true, delivery_audio_tracks: null },
    }));
    const args = ['--film', e.filmDir, '--shot', 'S06', '--attempt', String(attempt), '--json'];
    const pack = runVs(['qc', 'pack', ...args, '--kind', 'transition', '--video', clip, '--cuts', '12,24,36'], e.env);
    assert.equal(pack.status, 0, pack.stderr || pack.stdout);
    const dir = JSON.parse(pack.stdout).pack_dir;
    const key = readJson(keyPath(e.libDir, 'synth-film', 'S06', attempt));
    const questions = readJson(join(dir, 'questions.json'));
    const records = questions.questions.filter(q => q.kind === 'record');
    const files = enabled ? ['reference-cut-1.png', 'reference-cut-3.png'] : [];
    assert.deepEqual(readdirSync(dir).filter(f => f.startsWith('reference-cut-')).sort(), files);
    assert.equal(records.length, files.length);
    assert.doesNotMatch(JSON.stringify(questions), /0\.12345|within/);
    for (const f of readdirSync(dir).filter(f => f.endsWith('.png'))) {
      assert.deepEqual(pngChunkTypes(readFileSync(join(dir, f))), ['IHDR', 'IDAT', 'IEND']);
    }
    if (enabled) {
      const img = decodePng(readFileSync(join(dir, files[0])));
      assert.equal(img.width, 1280);
      assert.ok(img.data[0] > 200 && img.data[640 * 3] < 50);
      files.forEach((f, i) => assert.ok(records[i].question.includes(f)));
    }
    for (const [route, model] of [['video-qc', 'verifier-one'], ['video-qc-b', 'verifier-two']]) {
      const vision = perfectVision(key);
      for (const q of records) Object.assign(vision.answers.find(a => a.id === q.id),
        { pass: false, items: [], note: '不连续' });
      const file = join(e.root, route + '.json');
      writeFileSync(file, JSON.stringify(vision));
      const res = runVs(['qc', 'record', ...args, '--vision', file, '--verifier-model', model, '--route', route], e.env);
      assert.equal(res.status, 0, res.stderr || res.stdout);
    }
    return readJson(join(e.filmDir, 'qc', 'S06', 'v' + attempt, 'report.json'));
  }
  const baseline = check(1, false);
  assert.equal(baseline.assemble_check.pass, true);
  const report = check(2, true);
  for (const field of ['result', 'defects', 'needs_human']) assert.deepEqual(report[field], baseline[field]);
  assert.deepEqual(report.seams.map(a => [a.cut, a.route, a.pass, a.note]).sort(),
    [1, 3].flatMap(cut => ['video-qc', 'video-qc-b'].map(route => [cut, route, false, '不连续'])).sort());
});

for (const missing of ['targets', 'frames']) {
  test(`旧镜头省略 ${missing} 时按契约默认值量帧和出包`, t => {
    if (skipIfCiMissingFfmpeg(t)) return;
    const e = setupVisionEnv();
    t.after(e.cleanup);
    const { videoPath } = makeEndpointClip(e.filmDir);
    const path = join(e.filmDir, 'shots.json');
    const shots = readJson(path);
    const shot = shots.shots[0];
    shot.targets.hero_image = 'start.png';
    shot.targets.last_image = 'end.png';
    delete shot[missing];
    writeFileSync(path, JSON.stringify(shots));
    const { report } = runProgramQc({ filmDir: e.filmDir, shotId: 'S06', env: e.env, attempt: 1, videoPath });
    const pack = runVs(['qc', 'pack', '--film', e.filmDir, '--shot', 'S06', '--attempt', '1',
      '--kind', 'video', '--video', videoPath, '--json'], e.env);
    assert.equal(pack.status, 0, pack.stderr || pack.stdout);
    const dir = JSON.parse(pack.stdout).pack_dir;
    const hasImages = missing === 'frames';
    for (const side of ['first', 'last']) {
      assert.equal(report.endpoints[side].status, hasImages ? 'measured' : 'no_reference');
      assert.equal(existsSync(join(dir, `reference-endpoint-${side}.png`)), hasImages);
    }
    assert.equal(readJson(join(dir, 'questions.json')).questions.some(q => q.kind === 'record'), hasImages);
  });
}
