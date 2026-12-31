import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { run as board } from '../../film-board/scripts/lib/flow.mjs';
import { appendOrderRecord } from '../scripts/lib/audit.mjs';
import { sha256File } from '../scripts/lib/film.mjs';
import { draftAction } from '../scripts/lib/orders.mjs';
import { createTempEnv, FIXTURES_DIR, runVs } from './fixtures/helpers.mjs';
import { createTestSigningEnv, grantSignedBudget } from './fixtures/approvals/signing-helpers.mjs';
import { makeSyntheticVideoBytes, makeValidPng, makeValidWav } from './fixtures/legacy-v8/build.mjs';

// 与迁入片夹具一样，缺媒体工具时仅替代编解码，CLI 仍实际选稿、验链和落盘。
const synthetic = ['ffmpeg', 'ffprobe'].some(tool => spawnSync(tool, ['-version']).error?.code === 'ENOENT');

function installMediaFixture(root, env) {
  const bin = join(root, 'media-bin');
  mkdirSync(bin);
  env.PATH = bin + delimiter + env.PATH;
  const install = (name, code) => writeFileSync(join(bin, name), `#!/usr/bin/env node
const fs = require('node:fs');
const assert = require('node:assert/strict');
const args = process.argv.slice(2);
${code}`, { mode: 0o755 });
  install('ffprobe', `
const file = args.at(-1);
const bytes = fs.readFileSync(file);
const audio = { codec_type: 'audio', duration: 10 };
const video = { codec_type: 'video', width: 160, height: 90, duration: 10 };
if (file.endsWith('.wav')) assert.ok(bytes.includes('WAVE'));
else assert.ok(bytes.includes('synthetic-video:'));
console.log(JSON.stringify({ streams: file.endsWith('.wav') ? [audio] : [video, audio] }));
`);
  install('ffmpeg', `
const inputs = args.filter((_, i) => args[i - 1] === '-i');
if (args.includes('[a]')) {
  assert.equal(inputs.length, 3);
  fs.writeFileSync(args.at(-1), 'synthetic-video:board', { flag: 'wx' });
  process.exit(0);
}
assert.equal(inputs.length, 1);
const bytes = fs.readFileSync(inputs[0]);
assert.ok(bytes.includes('synthetic-video:'));
if (args.includes('passthrough')) {
  assert.ok(args.includes('scale=16:16'));
  process.stdout.write(Buffer.alloc(24 * 16 * 16));
} else {
  assert.ok(args.includes('-filter_complex'));
  fs.writeFileSync(args.at(-1), bytes, { flag: 'wx' });
}
`);
}

function fixture(t) {
  const { root, env, cleanup } = createTempEnv('vs-revision-');
  t.after(cleanup);
  const signing = createTestSigningEnv(root, env);
  const dir = join(root, 'film');
  const at = path => join(dir, path);
  const read = path => readFileSync(at(path), 'utf8');
  const write = (path, doc) => writeFileSync(at(path), JSON.stringify(doc));
  const ref = path => ({ path, sha256: sha256File(at(path)) });
  cpSync(join(FIXTURES_DIR, 'film-sample'), dir, { recursive: true });
  mkdirSync(at('edit'), { recursive: true });
  writeFileSync(at('orders.jsonl'), '');
  write('film.json', { ...JSON.parse(read('film.json')), fps: 24, resolution: '160x90' });
  const shot = 'P19';
  write('shots.json', { schema: 1, shots: [{ id: shot, scene: 'S1', start_sec: 0, end_sec: 1,
    duration_sec: 1, mode: 'A', version: 1, shot_type: 'wide', frames: 'first_last' }] });
  grantSignedBudget(dir, signing, { gate: 'g1', images: 20, videos: 10, videoSec: 60, videoModel: 'minimax-h3' });
  const bd = join(root, 'v1');
  board('start', bd, ['甲', '乙', '丙']);
  board('pick', bd, { choice: 1, record: '模拟选择' });
  if (synthetic) installMediaFixture(root, env);
  const audio = join(bd, 'tone.wav');
  writeFileSync(audio, makeValidWav('board'));
  const images = ['red', 'blue'].map(color => {
    const file = join(bd, color + '.png');
    writeFileSync(file, makeValidPng(64, 64, color));
    return { file, final: true };
  });
  const originalPath = process.env.PATH;
  try {
    if (synthetic) process.env.PATH = env.PATH;
    board('preview', bd, { shots: [{ id: shot, scene: 'S1', action: '测试', seconds: 10, lines: [], images, audio }] });
    board('approve', bd, { approved: true, record: '模拟确认', version: 1 });
  } finally {
    process.env.PATH = originalPath;
  }
  const clip = color => {
    const path = 'edit/' + color + '.mp4';
    if (synthetic) writeFileSync(at(path), makeSyntheticVideoBytes(color));
    else execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=' + color + ':s=160x90:r=24',
      '-frames:v', '24', '-c:v', 'libx264', at(path)]);
    return ref(path);
  };
  const [other, source] = ['yellow', 'red'].map((color, i) => {
    const file = clip(color);
    const order_id = 'draft-' + color;
    appendOrderRecord(dir, { type: 'order', phase: 'draft', step: 'video', service: 'mivo', video_model: 'minimax-h3',
      shot, segment: '1', version: i + 1, resolution: '480p', order_id, duration_sec: 1, created_at: new Date().toISOString() });
    appendOrderRecord(dir, { type: 'collect', source: 'collect', order_id, shot, step: 'video', files: [file] });
    return file;
  });
  const [a, b, c] = ['z', 'a', 'm'].map(id => 'edit/P19-' + id + '-derive.json');
  const [A, B, C] = ['blue', 'lime', 'white'].map(color => ({
    type: 'derive', shot, source, output: clip(color), process: { command: 'ffmpeg -i red.mp4 -vf negate ' + color + '.mp4' },
  }));
  write(a, A);
  B.supersedes = ref(a);
  const assemble = () => runVs(['assemble', '--film', dir, '--board', bd, '--segment', '1', '--min-free-bytes', '1'], env);
  return { a, b, c, A, B, C, other, at, write, read, ref, assemble, dir, signing, env };
}

test('同源换版只采用唯一链尾，旧卡失效，旧稿保留', t => {
  const { a, b, c, A, B, C, write, ref, assemble, dir, signing, env, at } = fixture(t);
  function preview(path, doc, channel) {
    const res = assemble();
    assert.equal(res.status, 0, res.stderr + res.stdout);
    const card = JSON.parse(res.stdout);
    const [item] = card.derives;
    assert.equal(item.derive_record, path);
    assert.deepEqual(item.supersedes, doc.supersedes);
    assert.equal(item.output_sha256, doc.output.sha256);
    if (synthetic) {
      assert.equal(sha256File(at(card.video)), doc.output.sha256);
      return card.card;
    }
    const rgb = execFileSync('ffmpeg', ['-v', 'error', '-i', at(card.video), '-frames:v', '1',
      '-vf', 'scale=1:1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-']);
    assert.ok(rgb[channel] > 200, String([...rgb]));
    return card.card;
  }
  const card = preview(a, A, 2);
  write(b, B);
  assert.throws(() => draftAction(dir, 'reply', { reply: { role: 'user', segment: '1', card,
    message_id: 'old-card', decision: '要改', redo: ['P19'] } }, Date.now(), { env, pubPath: signing.pubPath }),
  /预览卡派生记录或输出已变更/);
  preview(b, B, 1);
  C.supersedes = ref(b);
  write(c, C);
  preview(c, C, 0);
  assert.deepEqual(ref(a), B.supersedes);
  assert.deepEqual(ref(b), C.supersedes);
  assert.deepEqual(ref(A.output.path), A.output);
});

test('无效换版不回退、不出片、不写账本', async t => {
  const { a, b, c, A, B, C, other, at, write, read, ref, assemble, dir } = fixture(t);
  const original = readFileSync(at(A.output.path));
  const ledger = read('orders.jsonl');
  for (const [name, change, reason] of [
    ['无声明', () => write(b, { ...B, supersedes: undefined }), /多份派生记录/],
    ['摘要', () => write(b, { ...B, supersedes: { path: a, sha256: '0'.repeat(64) } }), /摘要/],
    ['损坏', () => writeFileSync(at(a), '{'), /无效|解析|损坏|JSON/],
    ['缺失', () => rmSync(at(a)), /前件/],
    ['输出被改', () => writeFileSync(at(A.output.path), 'changed'), /输出|指纹/],
    ['分叉', () => write(c, { ...C, supersedes: ref(a) }), /分叉/],
    ['成环', () => write(a, { ...A, supersedes: ref(b) }), /成环/],
    ['跨镜', () => write(a, { ...A, shot: 'P20' }), /镜头|前件/],
    ['跨段', () => write(a, { ...A, segment: '2' }), /分段/],
    ['换主源稿', () => write(b, { ...B, source: other }), /多份派生记录/],
    ['同输出', () => write(b, { ...B, output: A.output }), /输出/],
    ['越界', () => write(b, { ...B, supersedes: { ...ref(a), path: 'edit/../' + a } }), /前件/],
    ['空声明', () => write(b, { ...B, supersedes: null }), /前件/],
  ]) await t.test(name, () => {
    writeFileSync(at(A.output.path), original);
    write(a, A);
    write(b, B);
    rmSync(at(c), { force: true });
    change();
    const res = assemble();
    const message = res.stderr + res.stdout;
    assert.equal(res.status, 2, message);
    assert.match(message, /INVALID_PREVIEW/);
    assert.match(message, reason);
    assert.deepEqual(readdirSync(dir).filter(file => /^\.?preview-/.test(file)), []);
    assert.equal(read('orders.jsonl'), ledger);
  });
});
