// 看图验片测试夹具：全部用程序画出来的合成图（不含任何真实画像）。
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256File } from '../../../scripts/lib/film.mjs';
import { createImage, writePng } from '../../../scripts/lib/qc-vision.mjs';
import { FIXTURES_DIR, createTempEnv } from '../helpers.mjs';

function fillRect(img, x, y, w, h, [r, g, b]) {
  for (let yy = Math.max(0, y); yy < Math.min(img.height, y + h); yy += 1) {
    for (let xx = Math.max(0, x); xx < Math.min(img.width, x + w); xx += 1) {
      const o = (yy * img.width + xx) * 3;
      img.data[o] = r;
      img.data[o + 1] = g;
      img.data[o + 2] = b;
    }
  }
}

// 画一只「手」：掌心方块加 N 根手指条，背景色区分不同题。
export function syntheticHand(fingers, { width = 320, height = 240, bg = [70, 110, 150] } = {}) {
  const img = createImage(width, height, 0);
  fillRect(img, 0, 0, width, height, bg);
  const palmX = Math.round(width * 0.3);
  const palmY = Math.round(height * 0.5);
  fillRect(img, palmX, palmY, Math.round(width * 0.4), Math.round(height * 0.3), [236, 196, 160]);
  const gap = Math.round((width * 0.4) / Math.max(fingers, 1));
  for (let i = 0; i < fingers; i += 1) {
    fillRect(img, palmX + i * gap + 2, palmY - Math.round(height * 0.25), Math.max(4, gap - 6), Math.round(height * 0.25), [228, 186, 150]);
  }
  return img;
}

export function syntheticScene(seed = 1, { width = 384, height = 216 } = {}) {
  const img = createImage(width, height, 0);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const o = (y * width + x) * 3;
      img.data[o] = (x * 3 + seed * 40) & 0xff;
      img.data[o + 1] = (y * 2 + seed * 70) & 0xff;
      img.data[o + 2] = (x + y + seed * 20) & 0xff;
    }
  }
  return img;
}

export const MAKER_MODEL = 'nano-banana-pro';

// 建一套临时片子 + 临时资料库：S06（看得见手、主角脸部特写）有 1 张已收取的关键帧，资料库有 hands 考卷 3 题。
export function setupVisionEnv(prefix = 'vs-vision-', programAttempts = [1, 2]) {
  const tmp = createTempEnv(prefix);
  const filmDir = join(tmp.root, 'film');
  const libDir = join(tmp.root, 'lib');
  cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });
  const kf = join(filmDir, 'shots', 'S06', 'keyframes', 'S06_first.png');
  writePng(kf, syntheticScene(3));
  const kfSha = sha256File(kf);
  const orders = [
    { type: 'order', order_id: 'O-S06-1', shot: 'S06', version: 1, step: 'gen', maker_model: MAKER_MODEL, input_sha: null, created_at: '2026-12-16T00:00:00.000Z' },
    { type: 'collect', source: 'collect', order_id: 'O-S06-1', shot: 'S06', version: 1, step: 'gen', input_sha: null, files: [{ path: 'shots/S06/keyframes/S06_first.png', sha256: kfSha }], collected_at: '2026-12-16T00:01:00.000Z' },
  ];
  writeFileSync(join(filmDir, 'orders.jsonl'), `${orders.map((o) => JSON.stringify(o)).join('\n')}\n`, 'utf8');

  // 常规出包和重试都需要本次程序报告。未校准的报告不能自动放行。
  for (const attempt of programAttempts) {
    const dir = join(filmDir, 'qc', 'S06', 'v' + attempt);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'program.json'), JSON.stringify({
      schema: 1, shot: 'S06', attempt, kind: 'keyframe', pass: true, auto_pass: false, defects: [], suspicious_frames: [],
    }));
  }
  const handsDir = join(libDir, 'assets', 'exam', 'hands');
  const handItems = [
    { id: 'hands-01', name: 'four.png', img: syntheticHand(4, { bg: [90, 60, 140] }), has_defect: true },
    { id: 'hands-02', name: 'six.png', img: syntheticHand(6, { bg: [40, 120, 80] }), has_defect: true },
    { id: 'hands-03', name: 'five.png', img: syntheticHand(5, { bg: [150, 90, 40] }), has_defect: false },
  ];
  const manifest = { schema: 1, suites: { hands: { kind: 'vision', defect: 'hands_count', required_routes: ['video-qc', 'video-qc-b'], items: [] } } };
  for (const it of handItems) {
    const p = join(handsDir, it.name);
    writePng(p, it.img);
    manifest.suites.hands.items.push({
      id: it.id,
      file: `assets/exam/hands/${it.name}`,
      sha256: sha256File(p),
      answer: { has_defect: it.has_defect },
      source: { type: 'synthetic' },
    });
  }
  mkdirSync(join(libDir, 'data'), { recursive: true });
  writeFileSync(join(libDir, 'data', 'exam-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  const env = { ...tmp.env, VIDEO_STUDIO_LIB_DIR: libDir, AI_WORKSPACE_LOCAL_VALUES: join(tmp.root, 'no-local-values.json') };
  return { ...tmp, env, filmDir, libDir, keyframe: kf, keyframeSha: kfSha };
}

export function readJson(p) {
  return JSON.parse(readFileSync(p, 'utf8'));
}

// 按答案写一份「全对」的验片报告（测试当阅卷人用）。
export function perfectVision(key, { defectFor = () => [] } = {}) {
  return {
    schema: 1,
    pack_id: key.pack_id,
    items: key.items.map((k) => {
      const defects = k.source === 'canary' ? [{ type: k.canary.defect, where: '放大图 1', note: '手指数不对' }] : defectFor(k);
      return { id: k.id, code: k.code, hands: [], defects, pass: defects.length === 0 };
    }),
    answers: (key.question_ids || []).map((id) => ({ id, pass: true, note: '' })),
  };
}

export function keyPath(libDir, filmKey, shot, attempt) {
  return join(libDir, 'data', 'qc-keys', filmKey, shot, `v${attempt}`, 'key.json');
}
