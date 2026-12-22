import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { required, timeScript } from './timing.mjs';
import { split, validateFrames, exportShots } from './segments.mjs';
import { render } from './animatic.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const save = (path, data) => writeFileSync(path, JSON.stringify(data, null, 2), { flag: 'wx' });

function snapshot(folder, id, file, stem, audio = false) {
  const label = id + (audio ? ' 缺配音' : ' 缺分镜图');
  required(file, label);
  const suffix = extname(file).toLowerCase();
  assert((audio ? ['.wav'] : ['.jpg', '.jpeg', '.png']).includes(suffix), label + '（格式错误）');
  let bytes;
  try { bytes = readFileSync(file); } catch { throw new Error(label); }
  assert(bytes.length, label);
  const name = stem + suffix;
  writeFileSync(join(folder, name), bytes, { flag: 'wx' });
  return { file: name, sha256: hash(bytes) };
}

function preview(dir, selection, script, version) {
  const dialogue = timeScript(script);
  const segments = split(script.shots);
  const folder = mkdtempSync(join(dir, '.building-'));
  try {
    const frames = script.shots.map(({ id, images, audio }, i) => {
      assert(Array.isArray(images) && images.length, id + ' 缺分镜图');
      return { id, images: images.map((image, j) => ({
        ...snapshot(folder, id, image?.file, `image-${i}-${j}`), final: image.final === true,
      })), audio: snapshot(folder, id, audio, 'audio-' + i, true) };
    });
    validateFrames(segments, frames);
    render(folder, script.shots, frames);
    const shots = script.shots.map(({ images, audio, ...rest }) => rest);
    const data = { script: { selection, rates: script.rates, shots }, dialogue, frames, segments };
    save(join(folder, 'shots.json'), exportShots(data.script, frames, version));
    save(join(folder, 'board.json'), { version, data,
      movie: hash(readFileSync(join(folder, 'preview.mp4'))) });
    renameSync(folder, join(dir, 'board'));
    return { wait: '看粗片', segments, dialogue };
  } finally {
    if (existsSync(folder)) rmSync(folder, { recursive: true });
  }
}

function delivery(folder, selection, version, approval) {
  assert(approval?.approved === true && approval.version === version, '未确认当前版本');
  required(approval.record, '缺用户点头记录');
  const board = read(join(folder, 'board.json'));
  assert.equal(board.version, version);
  const { script, dialogue, frames, segments } = board.data;
  assert.deepEqual(script.selection, selection);
  assert.deepEqual(dialogue, timeScript(script));
  assert.deepEqual(segments, split(script.shots));
  assert.deepEqual(frames.map(f => f.id), script.shots.map(s => s.id));
  validateFrames(segments, frames);
  for (const { id, images, audio } of frames) {
    for (const asset of [...images, audio]) {
      assert.equal(basename(asset.file), asset.file);
      assert.equal(hash(readFileSync(join(folder, asset.file))), asset.sha256, id + ' 素材已变');
    }
  }
  assert.deepEqual(read(join(folder, 'shots.json')), exportShots(script, frames, version));
  assert.equal(hash(readFileSync(join(folder, 'preview.mp4'))), board.movie);
  return Object.fromEntries(Object.entries(board.data).map(([key, data]) =>
    [key, { version, approval, data }]));
}

export function run(command, dir, input) {
  const version = Number(/^v([1-9]\d*)$/.exec(basename(dir))?.[1]);
  assert(Number.isSafeInteger(version), '请指定 v1、v2 等版本目录');
  const choices = join(dir, 'choices.json');
  const pick = join(dir, 'pick.json');
  const folder = join(dir, 'board');
  const approved = join(dir, 'approved.json');
  if (command === 'start') {
    assert(Array.isArray(input) && input.length === 3 &&
      new Set(input.map(s => required(s, '空方向'))).size === 3, '需三个不同方向');
    mkdirSync(dir);
    save(choices, input);
    return { wait: '挑方向', choices: input };
  }
  const options = read(choices);
  if (command === 'pick') {
    assert([1, 2, 3].includes(input.choice), '请选择一个方向');
    const record = required(input.record, '缺选择记录');
    save(pick, { story: options[input.choice - 1], record });
    return { wait: null, next: '剧本' };
  }
  const selection = read(pick);
  assert(options.includes(selection.story) && required(selection.record, '缺选择记录'));
  if (command === 'preview') {
    assert(!existsSync(folder) && !existsSync(approved), '已有分镜，请开新版本');
    return preview(dir, selection, input, version);
  }
  if (command === 'approve') {
    save(approved, delivery(folder, selection, version, input));
  } else assert.equal(command, 'check', '未知操作');
  const result = read(approved);
  assert.deepEqual(result, delivery(folder, selection, version, result.script?.approval));
  return { wait: null, complete: true, version };
}
