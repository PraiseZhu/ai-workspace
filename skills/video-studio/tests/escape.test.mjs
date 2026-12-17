import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256File } from '../scripts/lib/film.mjs';
import { writePng } from '../scripts/lib/qc-vision.mjs';
import { runVs } from './fixtures/helpers.mjs';
import { readJson, setupVisionEnv, syntheticHand } from './fixtures/vision/make-vision.mjs';

function escapesLines(libDir) {
  const p = join(libDir, 'data', 'escapes.jsonl');
  if (!existsSync(p)) return [];
  return readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

test('SC7 escape add：图复制进 hands 考卷并写上标准答案，escapes.jsonl 追加一行，这一项标为待重考', () => {
  const e = setupVisionEnv();
  try {
    // 原来 hands 已考过（trusted）
    writeFileSync(join(e.libDir, 'data', 'trust.json'), JSON.stringify({ schema: 1, suites: { hands: { kind: 'vision', status: 'trusted', by_route: {} } } }));
    const src = join(e.filmDir, 'review', 'g2-S06.png');
    writePng(src, syntheticHand(6, { bg: [10, 20, 30] }));
    const srcSha = sha256File(src);
    const before = escapesLines(e.libDir).length;
    const words = '合影里爸爸左手 6 根手指，验片没报';
    const res = runVs(['escape', 'add', '--film', e.filmDir, '--shot', 'S06', '--file', src, '--defect', 'hands', '--words', words, '--json'], e.env);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const out = JSON.parse(res.stdout);
    assert.equal(out.suite, 'hands');
    assert.equal(out.status, 'pending_retest');

    // 复制进考卷目录，内容与原图一致，原图不动
    const copied = join(e.libDir, out.file);
    assert.ok(out.file.startsWith('assets/exam/hands/'));
    assert.equal(sha256File(copied), srcSha);
    assert.equal(sha256File(src), srcSha);

    // 考卷清单写上标准答案和出处
    const m = readJson(join(e.libDir, 'data', 'exam-manifest.json'));
    const item = m.suites.hands.items.find((i) => i.id === out.exam_item);
    assert.ok(item);
    assert.deepEqual(item.answer, { has_defect: true, defect: 'hands_count' });
    assert.equal(item.sha256, srcSha);
    assert.equal(item.source.type, 'escape');
    assert.equal(item.source.shot, 'S06');
    assert.equal(item.source.words, words);

    // escapes.jsonl 追加一行
    const lines = escapesLines(e.libDir);
    assert.equal(lines.length, before + 1);
    assert.equal(lines.at(-1).shot, 'S06');
    assert.equal(lines.at(-1).defect, 'hands_count');
    assert.equal(lines.at(-1).words, words);
    assert.equal(lines.at(-1).exam_item, out.exam_item);

    // 可信表：该项待重考（不再 trusted）
    const trust = readJson(join(e.libDir, 'data', 'trust.json'));
    assert.equal(trust.suites.hands.status, 'pending_retest');
    assert.match(trust.suites.hands.retest_reason, /S06/);
    const st = JSON.parse(runVs(['exam', 'status', '--suite', 'hands', '--json'], e.env).stdout);
    assert.equal(st.status, 'pending_retest');

    // 同一张图再登记一次：不重复进考卷，但漏检记录照记
    const again = runVs(['escape', 'add', '--film', e.filmDir, '--shot', 'S06', '--file', src, '--defect', 'hands', '--words', words, '--json'], e.env);
    assert.equal(again.status, 0);
    assert.equal(JSON.parse(again.stdout).duplicate, true);
    assert.equal(readJson(join(e.libDir, 'data', 'exam-manifest.json')).suites.hands.items.length, m.suites.hands.items.length);
    assert.equal(escapesLines(e.libDir).length, before + 2);
  } finally {
    e.cleanup();
  }
});

test('escape add 之后重考：新题进了考题包，判卷后 hands 才能回到 trusted', () => {
  const e = setupVisionEnv();
  try {
    const src = join(e.root, 'escape.png');
    writePng(src, syntheticHand(3));
    assert.equal(runVs(['escape', 'add', '--film', e.filmDir, '--shot', 'S06', '--file', src, '--defect', 'hands_count', '--words', '三根手指'], e.env).status, 0);
    for (const [route, model] of [['video-qc', 'claude-opus-5-5'], ['video-qc-b', 'gemini-4-neon']]) {
      const pack = JSON.parse(runVs(['exam', 'pack', '--suite', 'hands', '--json'], e.env).stdout);
      const key = readJson(join(e.libDir, 'data', 'qc-keys', 'exam', 'hands', `${pack.pack_id}.json`));
      assert.equal(key.items.length, 4, '新题进了考题包');
      const sheet = {
        schema: 1,
        pack_id: key.pack_id,
        items: key.items.map((k) => ({ id: k.id, code: k.code, defects: k.has_defect ? [{ type: 'hands_count' }] : [], pass: !k.has_defect })),
      };
      writeFileSync(join(e.root, 'sheet.json'), JSON.stringify(sheet));
      const g = runVs(['exam', 'grade', '--suite', 'hands', '--vision', join(e.root, 'sheet.json'), '--verifier-model', model, '--route', route, '--json'], e.env);
      assert.equal(g.status, 0, g.stdout);
    }
    assert.equal(JSON.parse(runVs(['exam', 'status', '--suite', 'hands', '--json'], e.env).stdout).status, 'trusted');
  } finally {
    e.cleanup();
  }
});

test('escape add：缺 --words 或镜头不存在都报错，不写任何记录', () => {
  const e = setupVisionEnv();
  try {
    const src = join(e.root, 'x.png');
    writePng(src, syntheticHand(4));
    const noWords = runVs(['escape', 'add', '--film', e.filmDir, '--shot', 'S06', '--file', src, '--defect', 'hands', '--json'], e.env);
    assert.equal(noWords.status, 1);
    const noShot = runVs(['escape', 'add', '--film', e.filmDir, '--shot', 'S99', '--file', src, '--defect', 'hands', '--words', 'x', '--json'], e.env);
    assert.notEqual(noShot.status, 0);
    assert.equal(escapesLines(e.libDir).length, 0);
  } finally {
    e.cleanup();
  }
});
