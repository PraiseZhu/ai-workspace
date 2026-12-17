import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  LAYOUT,
  decodePng,
  readCode,
  selectVideoFrames,
  transitionFrames,
} from '../scripts/lib/qc-vision.mjs';
import { runVs } from './fixtures/helpers.mjs';
import { generateSmoothClip, skipIfCiMissingFfmpeg } from './fixtures/qc/make-fixtures.mjs';
import { keyPath, readJson, setupVisionEnv } from './fixtures/vision/make-vision.mjs';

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
      ...key.items.map((k) => k.code),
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
    for (const f of files) {
      const buf = readFileSync(join(out.pack_dir, f));
      const text = buf.toString('latin1');
      const utf8 = buf.toString('utf8');
      for (const s of secrets) {
        if (f === 'questions.json' && s === 'hands_count"') continue; // 缺陷词表里列出可选缺陷名是题面，不是答案
        assert.equal(text.includes(s) || utf8.includes(s), false, `${f} 不应含 ${s}`);
      }
      if (f.endsWith('.png')) {
        assert.deepEqual(pngChunkTypes(buf).filter((t) => !['IHDR', 'IDAT', 'IEND'].includes(t)), [], `${f} 不带任何文字块`);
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
    const m = readJson(manifestPath);
    m.suites.hands.items = m.suites.hands.items.filter((i) => !i.answer.has_defect);
    writeFileSync(manifestPath, JSON.stringify(m));
    const res = runVs(['qc', 'pack', '--film', e.filmDir, '--shot', 'S06', '--attempt', '1', '--kind', 'keyframe', '--json'], e.env);
    assert.equal(res.status, 2);
    assert.equal(JSON.parse(res.stdout).code, 'NO_CANARY');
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
  const e = setupVisionEnv();
  try {
    const clip = join(e.filmDir, 'shots', 'S06', 'video', 'S06_v1.mp4');
    generateSmoothClip(clip, { frames: 48, audioFreqHz: null });
    const res = runVs(['qc', 'pack', '--film', e.filmDir, '--shot', 'S06', '--attempt', '2', '--kind', 'video', '--video', clip, '--json'], e.env);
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
