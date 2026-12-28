import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { required, timeScript } from './timing.mjs';
import { split, validateFrames, exportShots } from './segments.mjs';
import { validateLocks, storyMap, conformPreview } from './story-choice.mjs';
import { render } from './animatic.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const save = (path, data) => writeFileSync(path, JSON.stringify(data, null, 2), { flag: 'wx' });

const MIGRATE_SOURCE = 'legacy-migrate';
const MOVIE_EXTS = ['.mp4', '.mov', '.m4v', '.webm', '.mkv'];

function isMigratedChoices(options) {
  return Array.isArray(options) && options.length === 1 &&
    Boolean(options[0]) && typeof options[0] === 'object' &&
    options[0].source === MIGRATE_SOURCE &&
    typeof options[0].story === 'string' && options[0].story.trim().length > 0;
}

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

function isVideoMagic(bytes) {
  if (bytes.length < 12) return false;
  if (bytes.subarray(4, 8).toString('latin1') === 'ftyp') return true;
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return true;
  return false;
}

function snapshotMovie(folder, file) {
  required(file, '缺带声粗片');
  const suffix = extname(file).toLowerCase();
  assert(MOVIE_EXTS.includes(suffix), '带声粗片格式错误');
  let stat;
  try { stat = lstatSync(file); } catch { throw new Error('缺带声粗片'); }
  assert(!stat.isSymbolicLink() && stat.isFile(), '带声粗片必须为普通文件');
  const bytes = readFileSync(file);
  assert(bytes.length > 0 && isVideoMagic(bytes), '带声粗片不是有效视频文件');
  const probe = spawnSync('ffprobe', ['-v', 'error', '-protocol_whitelist', 'file',
    '-show_entries', 'stream=codec_type,duration', '-of', 'json', file], { encoding: 'utf8' });
  if (probe.error) {
    throw new Error(`ffprobe 不可用，无法核验带声粗片音视频轨（${probe.error.code || probe.error.message}）`);
  }
  assert.equal(probe.status, 0, '带声粗片无法解析');
  let streams;
  try {
    streams = JSON.parse(probe.stdout).streams || [];
  } catch {
    throw new Error('带声粗片无法解析');
  }
  const video = streams.find(s => s.codec_type === 'video');
  const audio = streams.find(s => s.codec_type === 'audio');
  assert(video && audio, '带声粗片必须同时包含视频轨和音轨');
  writeFileSync(join(folder, 'preview.mp4'), bytes, { flag: 'wx' });
  return hash(bytes);
}

function validateMigratedShots(shots) {
  assert(Array.isArray(shots) && shots.length > 0, '缺剧本');
  const ids = new Set();
  for (const shot of shots) {
    assert(shot && typeof shot === 'object', '镜头格式无效');
    assert(required(shot.id, '缺镜号') === shot.id && !ids.has(shot.id), '镜号重复或含首尾空格');
    ids.add(shot.id);
    assert(required(shot.scene, shot.id + ' 缺场景') === shot.scene, '场景含首尾空格');
    required(shot.action, shot.id + ' 缺动作');
    assert(Number.isFinite(shot.seconds) && shot.seconds > 0 &&
      Math.round(shot.seconds * 1000) / 1000 === shot.seconds, shot.id + ' 镜长须为正数且精确到毫秒');
    if (shot.lines !== undefined) {
      assert(Array.isArray(shot.lines), shot.id + ' 台词列表格式无效');
    }
  }
}

function validateMigratedDialogue(script, dialogue) {
  assert(Array.isArray(dialogue), '缺台词列表');
  const shotIds = new Set(script.shots.map(s => s.id));
  for (const row of dialogue) {
    assert(row && typeof row === 'object' && shotIds.has(row.id), '台词镜号无效');
    assert(Number.isInteger(row.line) && row.line >= 1, row.id + ' 台词行号无效');
    required(row.speaker, row.id + ' 缺说话人');
    required(row.text, row.id + ' 缺台词');
    assert(Number.isFinite(row.seconds) && row.seconds >= 0, row.id + ' 台词时长无效');
  }
  const expectedLines = [];
  for (const shot of script.shots) {
    for (const [idx, line] of (shot.lines || []).entries()) {
      required(line?.speaker, shot.id + ' 缺说话人');
      required(line?.text, shot.id + ' 缺台词');
      expectedLines.push({
        id: shot.id,
        line: idx + 1,
        speaker: line.speaker,
        text: line.text,
      });
    }
  }
  if (expectedLines.length > 0) {
    assert.deepEqual(
      dialogue.map(({ id, line, speaker, text }) => ({ id, line, speaker, text })),
      expectedLines,
      '台词与剧本镜号、行号或内容不符',
    );
  }
}

function validateMigratedSegments(shots, segments) {
  assert(Array.isArray(segments) && segments.length > 0, '缺分段表');
  const byId = new Map(shots.map(s => [s.id, s]));
  const segScenes = segments.map((seg) => {
    assert(seg && typeof seg === 'object', '分段条目无效');
    const trimmed = required(seg.scene, '分段缺场景');
    assert.equal(trimmed, seg.scene, '分段场景含首尾空格');
    return trimmed;
  });
  const listed = [];
  let cursorMs = 0;
  for (const [segIdx, seg] of segments.entries()) {
    const segScene = segScenes[segIdx];
    assert(Array.isArray(seg.ids) && seg.ids.length > 0, '分段缺镜头');
    assert(Number.isFinite(seg.start_sec) && Number.isFinite(seg.end_sec) && Number.isFinite(seg.duration_sec),
      '分段时长无效');
    assert(seg.start_sec >= 0 && seg.duration_sec > 0 &&
      Math.abs((seg.end_sec - seg.start_sec) - seg.duration_sec) <= 0.002, '分段起止时间不一致');
    assert(Math.abs(seg.start_sec * 1000 - cursorMs) <= 2, '分段起止时间不连续');
    let segMs = 0;
    for (const id of seg.ids) {
      const shot = byId.get(id);
      assert(shot, '分段含未知镜头 ' + id);
      assert.equal(shot.scene, segScene, `${id} 所属场景（${shot.scene}）与分段场景（${segScene}）不一致`);
      segMs += Math.round(shot.seconds * 1000);
      listed.push(id);
    }
    assert(Math.abs(seg.duration_sec * 1000 - segMs) <= 2, '分段时长与镜头总时长不符');
    assert(segMs <= 30000, '分段时长不得超过 30 秒');
    if (segMs < 10000) {
      const independent = typeof seg.shortSceneReason === 'string' && seg.shortSceneReason.trim() &&
        (segIdx === 0 || segScenes[segIdx - 1] !== segScene) &&
        (segIdx + 1 === segments.length || segScenes[segIdx + 1] !== segScene);
      assert(independent, '不足 10 秒的分段仅允许独立短场并提供 shortSceneReason');
    }
    cursorMs += segMs;
  }
  assert.deepEqual(listed, shots.map(s => s.id), '分段表与剧本镜号不一致');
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
    const map = storyMap({ ...script, selection }, frames, dialogue);
    render(folder, script.shots, frames);
    conformPreview(folder, map);
    const movie = hash(readFileSync(join(folder, 'preview.mp4')));
    const shots = script.shots.map(({ images, audio, ...rest }) => rest);
    const data = { script: { selection, rates: script.rates, shots }, dialogue, frames, segments };
    if (map) {
      data.script.storyChoice = script.storyChoice;
      data.script.preview = { version, movie, ...map };
    }
    save(join(folder, 'shots.json'), exportShots(data.script, frames, version));
    save(join(folder, 'board.json'), { version, data, movie });
    renameSync(folder, join(dir, 'board'));
    return { wait: '看粗片', segments, dialogue, ...(map && { movie, ...map }) };
  } finally {
    if (existsSync(folder)) rmSync(folder, { recursive: true });
  }
}

function delivery(folder, selection, version, approval, { migrated = false } = {}) {
  assert(approval?.approved === true && approval.version === version, '未确认当前版本');
  required(approval.record, '缺用户点头记录');
  const board = read(join(folder, 'board.json'));
  assert.equal(board.version, version);
  if (migrated) assert.equal(board.source, MIGRATE_SOURCE, '迁入标记不符');
  else assert.equal(board.source, undefined, '非迁入版本不得带迁入标记');
  const { script, dialogue, frames, segments } = board.data;
  assert.deepEqual(script.selection, selection);
  if (migrated) {
    validateMigratedShots(script.shots);
    validateMigratedDialogue(script, dialogue);
    validateMigratedSegments(script.shots, segments);
  } else {
    assert.deepEqual(dialogue, timeScript(script));
    assert.deepEqual(segments, split(script.shots));
    const map = storyMap(script, frames, dialogue);
    if (map) {
      assert.deepEqual(script.preview, { version, movie: board.movie, ...map });
      assert.equal(approval.movie, board.movie, '确认未对应当前预演');
    }
  }
  assert.deepEqual(frames.map(f => f.id), script.shots.map(s => s.id));
  validateFrames(segments, frames);
  for (const { id, images, audio } of frames) {
    const assets = migrated ? [...images, ...(audio ? [audio] : [])] : [...images, audio];
    for (const asset of assets) {
      assert.equal(basename(asset.file), asset.file);
      assert.equal(hash(readFileSync(join(folder, asset.file))), asset.sha256, id + ' 素材已变');
    }
  }
  assert.deepEqual(read(join(folder, 'shots.json')), exportShots(script, frames, version));
  assert.equal(hash(readFileSync(join(folder, 'preview.mp4'))), board.movie);
  return Object.fromEntries(Object.entries(board.data).map(([key, data]) =>
    [key, { version, approval, data }]));
}

function migrate(dir, input, version) {
  assert(!existsSync(dir), '版本目录已存在，请开新版本');
  assert(input && typeof input === 'object', '缺少迁入输入');
  assert(input.approval?.approved === true && input.approval.version === version, '未确认当前版本');
  const approvalRecord = required(input.approval.record, '缺用户点头记录');
  const approval = { approved: true, version, record: approvalRecord };

  const story = required(input.source ?? input.story, '缺迁入来源');
  const origin = required(input.origin ?? story, '缺迁入来源说明');
  const choicesData = [{ source: MIGRATE_SOURCE, story }];
  const selection = { source: MIGRATE_SOURCE, story, origin };

  assert(input.script && typeof input.script === 'object', '缺剧本');
  const rawShots = input.script.shots;
  validateMigratedShots(rawShots);
  const cleanShots = rawShots.map(({ images, audio, lines, ...rest }) => ({
    ...rest,
    lines: Array.isArray(lines) ? lines : [],
  }));
  const scriptObj = {
    selection,
    ...(input.script.rates !== undefined ? { rates: input.script.rates } : {}),
    shots: cleanShots,
  };

  const dialogue = input.dialogue !== undefined
    ? input.dialogue
    : timeScript({ shots: cleanShots, rates: input.script.rates });
  validateMigratedDialogue(scriptObj, dialogue);

  const segments = input.segments !== undefined
    ? input.segments
    : split(cleanShots);
  validateMigratedSegments(cleanShots, segments);

  const rawFrames = input.frames !== undefined
    ? input.frames
    : rawShots.map(s => ({ id: s.id, images: s.images, audio: s.audio }));
  assert(Array.isArray(rawFrames) && rawFrames.length === rawShots.length, '关键分镜与剧本镜数不符');
  assert.deepEqual(rawFrames.map(f => f?.id), rawShots.map(s => s.id), '关键分镜镜号与剧本不一致');

  const movieFile = input.movie ?? input.animatic ?? input.preview;
  mkdirSync(dirname(dir), { recursive: true });
  const staging = mkdtempSync(join(dirname(dir), '.migrating-'));
  try {
    const boardFolder = join(staging, 'board');
    mkdirSync(boardFolder);
    const frames = rawFrames.map(({ id, images, audio }, i) => {
      assert(Array.isArray(images) && images.length > 0, id + ' 缺分镜图');
      const snapImages = images.map((image, j) => ({
        ...snapshot(boardFolder, id, image?.file, `image-${i}-${j}`),
        final: image?.final === true,
      }));
      const snapAudio = audio ? snapshot(boardFolder, id, audio, 'audio-' + i, true) : null;
      return { id, images: snapImages, ...(snapAudio ? { audio: snapAudio } : { audio: null }) };
    });
    validateFrames(segments, frames);
    const movieSha = snapshotMovie(boardFolder, movieFile);
    const data = { script: scriptObj, dialogue, frames, segments };
    save(join(boardFolder, 'shots.json'), exportShots(scriptObj, frames, version));
    save(join(boardFolder, 'board.json'), { version, source: MIGRATE_SOURCE, data, movie: movieSha });
    save(join(staging, 'choices.json'), choicesData);
    save(join(staging, 'pick.json'), selection);
    save(join(staging, 'approved.json'), delivery(boardFolder, selection, version, approval, { migrated: true }));
    renameSync(staging, dir);
    return { wait: null, complete: true, version, migrated: true };
  } finally {
    if (existsSync(staging)) rmSync(staging, { recursive: true, force: true });
  }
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
  if (command === 'migrate') {
    return migrate(dir, input, version);
  }
  const options = read(choices);
  const migrated = isMigratedChoices(options);
  if (command === 'pick') {
    assert(!migrated, '迁入版本不走三选一');
    assert([1, 2, 3].includes(input.choice), '请选择一个方向');
    const record = required(input.record, '缺选择记录');
    if (input.locks !== undefined) validateLocks(input.locks);
    save(pick, { story: options[input.choice - 1], record, locks: input.locks });
    return { wait: null, next: '剧本' };
  }
  const selection = read(pick);
  if (migrated) {
    assert(selection?.source === MIGRATE_SOURCE && selection.story === options[0].story &&
      required(selection.origin, '缺迁入来源说明'), '迁入来源记录无效');
  } else {
    assert(Array.isArray(options) && options.length === 3 && options.includes(selection.story) &&
      required(selection.record, '缺选择记录'));
  }
  if (command === 'preview') {
    assert(!migrated, '迁入版本请使用 migrate，不走 preview');
    assert(!existsSync(folder) && !existsSync(approved), '已有分镜，请开新版本');
    return preview(dir, selection, input, version);
  }
  if (command === 'approve') {
    assert(!migrated, '迁入版本须在 migrate 时带用户点头记录');
    save(approved, delivery(folder, selection, version, input));
  } else assert.equal(command, 'check', '未知操作');
  const result = read(approved);
  assert.deepEqual(result, delivery(folder, selection, version, result.script?.approval, { migrated }));
  if (!migrated && result.script.data.storyChoice) {
    const { movie, fps, timeline } = result.script.data.preview;
    const review = { version, movie, fps, timeline: timeline.map(({ id, scene, start, end }) =>
      ({ id, scene, start, end })) };
    return { wait: null, complete: true, version, review };
  }
  return { wait: null, complete: true, version };
}
