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
const IMAGE_EXTS = ['.jpg', '.jpeg', '.png'];
const TIMECODE_TOLERANCE_MS = 2 + 1e-6;

function isMigratedChoices(options) {
  return Array.isArray(options) && options.length === 1 &&
    Boolean(options[0]) && typeof options[0] === 'object' &&
    options[0].source === MIGRATE_SOURCE &&
    typeof options[0].story === 'string' && options[0].story.trim().length > 0;
}

function snapshot(folder, id, file, stem, audio = false, { dryRun = false } = {}) {
  const label = id + (audio ? ' 缺配音' : ' 缺分镜图');
  required(file, label);
  const suffix = extname(file).toLowerCase();
  assert((audio ? ['.wav'] : IMAGE_EXTS).includes(suffix), label + '（格式错误）');
  let bytes;
  try { bytes = readFileSync(file); } catch { throw new Error(label); }
  assert(bytes.length, label);
  const name = stem + suffix;
  if (!dryRun) writeFileSync(join(folder, name), bytes, { flag: 'wx' });
  return { file: name, sha256: hash(bytes) };
}

function isVideoMagic(bytes) {
  if (bytes.length < 12) return false;
  if (bytes.subarray(4, 8).toString('latin1') === 'ftyp') return true;
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return true;
  return false;
}

function isImageMagic(bytes) {
  if (bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return true;
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return true;
  }
  return false;
}

function snapshotMovie(folder, file, { dryRun = false } = {}) {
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
  if (!dryRun) writeFileSync(join(folder, 'preview.mp4'), bytes, { flag: 'wx' });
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

function validateProductionSegments(shots, segments, mapped = false, cuts = new Set()) {
  // 无对应表的迁入和旧档复查保留原秒数运算，避免改变浮点边界判定。
  const toleranceMs = mapped ? TIMECODE_TOLERANCE_MS : 2;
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
      (mapped
        ? Math.abs((seg.end_sec - seg.start_sec) * 1000 - seg.duration_sec * 1000) <= toleranceMs
        : Math.abs((seg.end_sec - seg.start_sec) - seg.duration_sec) <= 0.002), '分段起止时间不一致');
    assert(Math.abs(seg.start_sec * 1000 - cursorMs) <= toleranceMs, '分段起止时间不连续');
    let segMs = 0;
    for (const id of seg.ids) {
      const shot = byId.get(id);
      assert(shot, '分段含未知镜头 ' + id);
      assert.equal(shot.scene, segScene, `${id} 所属场景（${shot.scene}）与分段场景（${segScene}）不一致`);
      segMs += Math.round(shot.seconds * 1000);
      listed.push(id);
    }
    assert(Math.abs(seg.duration_sec * 1000 - segMs) <= toleranceMs, '分段时长与镜头总时长不符');
    assert(segMs <= 30000, '分段时长不得超过 30 秒');
    if (segMs < 10000) {
      const allowed = typeof seg.shortSceneReason === 'string' && seg.shortSceneReason.trim() &&
        (segIdx === 0 || segScenes[segIdx - 1] !== segScene || cuts.has(segIdx)) &&
        (segIdx + 1 === segments.length || segScenes[segIdx + 1] !== segScene || cuts.has(segIdx + 1));
      assert(allowed, mapped
        ? '不足 10 秒的分段须提供 shortSceneReason，同场相邻处须逐一核实原预览切点'
        : '不足 10 秒的分段仅允许独立短场并提供 shortSceneReason');
    }
    cursorMs += segMs;
  }
  assert.deepEqual(listed, shots.map(s => s.id), '分段表与剧本镜号不一致');
}

function previewSegmentId(seg, index) {
  if (seg.id !== undefined && seg.preview_segment !== undefined) {
    assert.equal(seg.id, seg.preview_segment, '预览分段 id 与 preview_segment 不一致');
  }
  const raw = seg.id ?? seg.preview_segment;
  if (raw !== undefined) {
    const trimmed = required(raw, '预览分段缺编号');
    assert.equal(trimmed, raw, '预览分段编号含首尾空格');
    return trimmed;
  }
  return String(index + 1);
}

export function validateMigratedSegments(shots, segments, options = {}) {
  const { segmentMap } = options ?? {};
  if (segmentMap === undefined) {
    validateProductionSegments(shots, segments);
    return segments;
  }
  assert(Array.isArray(segments) && segments.length > 0, '缺分段表');
  assert(Array.isArray(segmentMap) && segmentMap.length > 0, '对应表格式无效');
  assert.equal(segmentMap.length, segments.length, '对应表条目数与预览分段数不一致');

  const byId = new Map(shots.map(s => [s.id, s]));
  const previewIds = new Set();
  const previewListed = [];
  let previewCursorMs = 0;

  const parsedPreviews = segments.map((seg, segIdx) => {
    assert(seg && typeof seg === 'object', '分段条目无效');
    const previewId = previewSegmentId(seg, segIdx);
    assert(!previewIds.has(previewId), `预览分段编号重复：${previewId}`);
    previewIds.add(previewId);
    assert(Array.isArray(seg.ids) && seg.ids.length > 0, '分段缺镜头');
    assert(Number.isFinite(seg.start_sec) && Number.isFinite(seg.end_sec) && Number.isFinite(seg.duration_sec),
      '分段时长无效');
    assert(seg.start_sec >= 0 && seg.duration_sec > 0 &&
      Math.abs((seg.end_sec - seg.start_sec) * 1000 - seg.duration_sec * 1000) <= TIMECODE_TOLERANCE_MS, '分段起止时间不一致');
    assert(Math.abs(seg.start_sec * 1000 - previewCursorMs) <= TIMECODE_TOLERANCE_MS, '分段起止时间不连续');
    let previewMs = 0;
    for (const id of seg.ids) {
      const shot = byId.get(id);
      assert(shot, '分段含未知镜头 ' + id);
      previewMs += Math.round(shot.seconds * 1000);
      previewListed.push(id);
    }
    assert(Math.abs(seg.duration_sec * 1000 - previewMs) <= TIMECODE_TOLERANCE_MS, '分段时长与镜头总时长不符');
    previewCursorMs += previewMs;
    return { seg, previewId, previewMs };
  });
  assert.deepEqual(previewListed, shots.map(s => s.id), '分段表与剧本镜号不一致');

  const seenGlobal = new Set();
  const productionSegments = [];
  const cuts = new Set();
  let prodCursorMs = 0;

  for (let i = 0; i < parsedPreviews.length; i++) {
    const { seg: previewSeg, previewId } = parsedPreviews[i];
    const entry = segmentMap[i];
    assert(entry && typeof entry === 'object' && !Array.isArray(entry), '对应表条目无效');
    const entryId = required(entry.preview_segment, '对应表缺预览分段编号');
    assert.equal(entryId, entry.preview_segment, '对应表预览分段编号含首尾空格');
    assert.equal(entryId, previewId, `对应表预览分段编号不符：期望 ${previewId}，实际 ${entryId}`);
    assert(Array.isArray(entry.groups), `对应表预览分段 ${previewId} 缺镜头组`);

    const mappedIds = [];
    for (const group of entry.groups) {
      assert(group && typeof group === 'object' && !Array.isArray(group), `对应表预览分段 ${previewId} 镜头组无效`);
      assert(Array.isArray(group.ids), `对应表预览分段 ${previewId} 镜头组缺镜头`);
      for (const id of group.ids) {
        assert(typeof id === 'string' && id.trim() === id && id.length > 0, '对应表含无效镜号');
        assert(byId.has(id), `对应表含未知镜头 ${id}`);
        assert(!seenGlobal.has(id), `对应表重复镜头 ${id}`);
        seenGlobal.add(id);
        mappedIds.push(id);
      }
    }

    const origIds = previewSeg.ids;
    const origSet = new Set(origIds);
    const mappedSet = new Set(mappedIds);
    for (const id of mappedIds) {
      assert(origSet.has(id), `对应表预览分段 ${previewId} 混入非本段镜头 ${id}`);
    }
    for (const id of origIds) {
      assert(mappedSet.has(id), `对应表预览分段 ${previewId} 漏镜 ${id}`);
    }
    for (let k = 0; k < origIds.length; k++) {
      assert.equal(mappedIds[k], origIds[k], `对应表预览分段 ${previewId} 镜头顺序不符：期望 ${origIds[k]}，实际 ${mappedIds[k]}`);
    }

    // 逐镜核对归属以后，只有相邻原预览段的交界能作为短段依据。
    // 两个原时码、两个生产时码与镜长累计值须落在同一个 2ms 窗口内。
    if (i > 0) {
      const times = [
        parsedPreviews[i - 1].seg.end_sec, previewSeg.start_sec,
        productionSegments.at(-1).end_sec, entry.groups[0].start_sec, prodCursorMs / 1000,
      ];
      if (times.every(Number.isFinite) && (Math.max(...times) - Math.min(...times)) * 1000 <= TIMECODE_TOLERANCE_MS) {
        cuts.add(productionSegments.length);
      }
    }

    for (const group of entry.groups) {
      assert(group.ids.length > 0, `对应表预览分段 ${previewId} 镜头组缺镜头`);
      const gScene = required(group.scene, `对应表预览分段 ${previewId} 镜头组缺场景`);
      assert.equal(gScene, group.scene, '对应表镜头组场景含首尾空格');
      let groupMs = 0;
      for (const id of group.ids) {
        const shot = byId.get(id);
        assert.equal(shot.scene, gScene, `${id} 所属场景（${shot.scene}）与分段场景（${gScene}）不一致`);
        groupMs += Math.round(shot.seconds * 1000);
      }
      assert(Number.isFinite(group.start_sec) && Number.isFinite(group.end_sec), `生产段起止时码无效（${previewId} / ${gScene}）`);
      assert(group.start_sec >= 0 && group.end_sec > group.start_sec, `生产段起止时码无效（${previewId} / ${gScene}）`);
      assert(Math.abs(group.start_sec * 1000 - prodCursorMs) <= TIMECODE_TOLERANCE_MS,
        `生产段起始时码与累计时码相差超过 2 毫秒（${previewId} / ${gScene}）`);
      assert(Math.abs((group.end_sec - group.start_sec) * 1000 - groupMs) <= TIMECODE_TOLERANCE_MS,
        `生产段起止时码与镜头时长之和相差超过 2 毫秒（${previewId} / ${gScene}）`);
      assert(Math.abs(group.end_sec * 1000 - (prodCursorMs + groupMs)) <= TIMECODE_TOLERANCE_MS,
        `生产段结束时码与镜头累计时长相差超过 2 毫秒（${previewId} / ${gScene}）`);
      const durationSec = group.duration_sec !== undefined
        ? group.duration_sec
        : Math.round((group.end_sec - group.start_sec) * 1000) / 1000;
      assert(Number.isFinite(durationSec) && durationSec > 0 &&
        Math.abs(durationSec * 1000 - groupMs) <= TIMECODE_TOLERANCE_MS &&
        Math.abs((group.end_sec - group.start_sec) * 1000 - durationSec * 1000) <= TIMECODE_TOLERANCE_MS,
        `生产段时长与起止时码不符（${previewId} / ${gScene}）`);

      const shortSceneReason = group.shortSceneReason !== undefined
        ? group.shortSceneReason
        : (entry.groups.length === 1 ? previewSeg.shortSceneReason : undefined);
      productionSegments.push({
        scene: gScene,
        ids: [...group.ids],
        start_sec: group.start_sec,
        end_sec: group.end_sec,
        duration_sec: durationSec,
        preview_segment: previewId,
        ...(shortSceneReason !== undefined ? { shortSceneReason } : {}),
      });
      prodCursorMs += groupMs;
    }

    assert(Math.abs(entry.groups[0].start_sec * 1000 - previewSeg.start_sec * 1000) <= TIMECODE_TOLERANCE_MS,
      `对应表预览分段 ${previewId} 起始时码与原预览不一致`);
    assert(Math.abs(entry.groups.at(-1).end_sec * 1000 - previewSeg.end_sec * 1000) <= TIMECODE_TOLERANCE_MS,
      `对应表预览分段 ${previewId} 结束时码与原预览不一致`);
  }

  validateProductionSegments(shots, productionSegments, true, cuts);
  return productionSegments;
}

function validateTailCardMeta(shots, segments, tailCard) {
  assert(tailCard && typeof tailCard === 'object' && !Array.isArray(tailCard), '品牌尾卡格式无效');
  assert(tailCard.before_shot === undefined, '品牌尾卡只能放在最后一镜之后，不能放在镜头之前');
  if (tailCard.id !== undefined) {
    assert(!shots.some(s => s.id === tailCard.id), '品牌尾卡不能记为镜头或混入分段');
  }
  assert(Number.isSafeInteger(tailCard.frames) && tailCard.frames > 0, '品牌尾卡帧数须为正整数');
  assert(Number.isFinite(tailCard.fps) && tailCard.fps > 0, '品牌尾卡帧率须为正数');

  const expectedSec = tailCard.frames / tailCard.fps;
  const expectedMs = expectedSec * 1000;
  const storyMs = shots.reduce((sum, s) => sum + Math.round(s.seconds * 1000), 0);
  const lastShotId = shots.at(-1).id;

  if (tailCard.after_shot !== undefined) {
    const after = required(tailCard.after_shot, '品牌尾卡 after_shot 无效');
    assert.equal(after, tailCard.after_shot, '品牌尾卡 after_shot 含首尾空格');
    assert.equal(after, lastShotId, `品牌尾卡只能放在最后一镜（${lastShotId}）之后，不能放在 ${after} 之后`);
  }
  // 先补齐时码再校验，干跑与落盘复查使用同一组值。尾卡时长从实际起点算。
  const earliestStart = Math.max(storyMs / 1000, segments.at(-1).end_sec);
  const startSec = tailCard.start_sec === undefined ? earliestStart : tailCard.start_sec;
  assert(Number.isFinite(startSec) && startSec >= 0, '品牌尾卡起始时码无效');
  assert(startSec >= earliestStart && startSec * 1000 - storyMs <= TIMECODE_TOLERANCE_MS,
    '品牌尾卡只能在最后一镜之后，不得与末段重叠或偏离剧情终点超过 2 毫秒');

  const durationSec = tailCard.duration_sec === undefined ? Math.round(expectedMs) / 1000 : tailCard.duration_sec;
  assert(Number.isFinite(durationSec) && durationSec > 0, '品牌尾卡时长无效');
  assert(Math.abs(durationSec * 1000 - expectedMs) <= TIMECODE_TOLERANCE_MS,
    `品牌尾卡帧数与时长不符：${tailCard.frames} 帧 @ ${tailCard.fps} fps 应为 ${Math.round(expectedMs) / 1000} 秒，声明 ${durationSec} 秒`);
  const endSec = tailCard.end_sec === undefined ? Math.round(startSec * 1000 + expectedMs) / 1000 : tailCard.end_sec;
  assert(Number.isFinite(endSec) && endSec > startSec, '品牌尾卡结束时码无效');
  assert(Math.abs((endSec - startSec) * 1000 - expectedMs) <= TIMECODE_TOLERANCE_MS,
    `品牌尾卡帧数与时长不符：起止时码差与 ${tailCard.frames} 帧 @ ${tailCard.fps} fps 不一致`);
  assert(Math.abs((endSec - startSec) * 1000 - durationSec * 1000) <= TIMECODE_TOLERANCE_MS, '品牌尾卡起止时码与时长不一致');

  const declaredSha = required(tailCard.sha256, '缺品牌尾卡 sha256');
  assert(/^[0-9a-f]{64}$/i.test(declaredSha), '品牌尾卡 sha256 格式无效');

  return {
    declaredSha: declaredSha.toLowerCase(),
    frames: tailCard.frames,
    fps: tailCard.fps,
    start_sec: startSec,
    end_sec: endSec,
    duration_sec: durationSec,
    after_shot: lastShotId,
    expectedMs,
  };
}

function parseRate(value) {
  if (typeof value !== 'string') return NaN;
  const match = /^(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)$/.exec(value.trim());
  if (!match) return Number(value);
  const den = Number(match[2]);
  return den > 0 ? Number(match[1]) / den : NaN;
}

function validateTailImage(bytes) {
  assert(isImageMagic(bytes), '品牌尾卡不是有效图片文件');
  const decoded = spawnSync('ffmpeg', [
    '-v', 'error', '-xerror', '-abort_on', 'empty_output', '-protocol_whitelist', 'pipe',
    '-f', 'image2pipe', '-i', 'pipe:0', '-frames:v', '1', '-f', 'null', '-',
  ], { input: bytes, timeout: 30000 });
  if (decoded.error) throw new Error('无法解码品牌尾卡：' + decoded.error.message);
  assert(decoded.status === 0 && !decoded.stderr.length, '品牌尾卡不是有效图片文件');
}

function snapshotTailCard(folder, shots, segments, tailCard, { dryRun = false } = {}) {
  const meta = validateTailCardMeta(shots, segments, tailCard);
  required(tailCard.file, '缺品牌尾卡文件');
  const suffix = extname(tailCard.file).toLowerCase();
  const isVideo = MOVIE_EXTS.includes(suffix);
  const isImage = IMAGE_EXTS.includes(suffix);
  assert(isVideo || isImage, '品牌尾卡文件格式不支持');

  let stat;
  try { stat = lstatSync(tailCard.file); } catch { throw new Error('缺品牌尾卡文件'); }
  assert(!stat.isSymbolicLink() && stat.isFile(), '品牌尾卡必须为普通文件');
  const bytes = readFileSync(tailCard.file);
  assert(bytes.length > 0, '缺品牌尾卡文件');

  const actualSha = hash(bytes);
  assert.equal(actualSha, meta.declaredSha, '品牌尾卡文件 sha256 不符');

  if (isVideo) {
    assert(isVideoMagic(bytes), '品牌尾卡不是有效视频文件');
    const probe = spawnSync('ffprobe', [
      '-v', 'error', '-protocol_whitelist', 'file',
      '-select_streams', 'v:0', '-count_frames',
      '-show_entries', 'stream=codec_type,nb_read_frames,nb_frames,r_frame_rate,avg_frame_rate,duration',
      '-show_entries', 'format=duration',
      '-of', 'json', tailCard.file,
    ], { encoding: 'utf8' });
    if (probe.error) {
      throw new Error(`ffprobe 不可用，无法核验品牌尾卡（${probe.error.code || probe.error.message}）`);
    }
    assert.equal(probe.status, 0, '品牌尾卡视频无法解析');
    let parsed;
    try { parsed = JSON.parse(probe.stdout); } catch { throw new Error('品牌尾卡视频无法解析'); }
    const video = (parsed.streams || []).find(s => s.codec_type === 'video');
    assert(video, '品牌尾卡缺少视频轨');
    const actualFrames = Number(video.nb_read_frames ?? video.nb_frames);
    assert(Number.isSafeInteger(actualFrames) && actualFrames > 0, '品牌尾卡视频无法读取帧数');
    assert.equal(actualFrames, meta.frames, `品牌尾卡帧数不符：声明 ${meta.frames} 帧，文件实际 ${actualFrames} 帧`);
    const rawDuration = video.duration ?? parsed.format?.duration;
    let actualDuration = rawDuration !== undefined && rawDuration !== 'N/A' ? Number(rawDuration) : NaN;
    if (!Number.isFinite(actualDuration)) {
      const rate = parseRate(video.avg_frame_rate) || parseRate(video.r_frame_rate);
      if (Number.isFinite(rate) && rate > 0) actualDuration = actualFrames / rate;
    }
    assert(Number.isFinite(actualDuration) && actualDuration > 0, '品牌尾卡视频时长无效');
    assert(Math.abs(actualDuration * 1000 - meta.expectedMs) <= TIMECODE_TOLERANCE_MS,
      `品牌尾卡帧数与时长不符：${meta.frames} 帧 @ ${meta.fps} fps 应为 ${Math.round(meta.expectedMs) / 1000} 秒，文件实际 ${actualDuration} 秒`);
  } else {
    validateTailImage(bytes);
  }

  const name = 'tail-card' + suffix;
  if (!dryRun) writeFileSync(join(folder, name), bytes, { flag: 'wx' });
  return {
    file: name,
    sha256: actualSha,
    frames: meta.frames,
    fps: meta.fps,
    start_sec: meta.start_sec,
    end_sec: meta.end_sec,
    duration_sec: meta.duration_sec,
    after_shot: meta.after_shot,
  };
}

function summarizeApproved(approved, movieSha) {
  const storyMs = approved.script.data.shots.reduce((sum, s) => sum + Math.round(s.seconds * 1000), 0);
  const tailMs = approved.tail_card ? Math.round(approved.tail_card.data.duration_sec * 1000) : 0;
  return {
    version: approved.script.version,
    keys: Object.keys(approved),
    approval: approved.script.approval,
    movie_sha256: movieSha,
    approved_sha256: hash(Buffer.from(JSON.stringify(approved, null, 2))),
    shot_count: approved.script.data.shots.length,
    dialogue_count: approved.dialogue.data.length,
    frame_count: approved.frames.data.length,
    story_duration_sec: storyMs / 1000,
    total_duration_sec: (storyMs + tailMs) / 1000,
    segments: approved.segments.data,
    tail_card: approved.tail_card?.data ?? null,
  };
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

function migratedScript(script, input, version, movie) {
  if (input.segmentMap === undefined) return script;
  const segments = input.segments.map((seg, index) => ({
    id: previewSegmentId(seg, index), ids: seg.ids,
    start_sec: seg.start_sec, end_sec: seg.end_sec, duration_sec: seg.duration_sec,
  }));
  return { ...script, migration_preview: { version, movie, segments } };
}

function recheckMigratedSegments(board) {
  const { script, segments } = board.data;
  const preview = script.migration_preview;
  if (board.mapped !== true || preview === undefined) {
    validateProductionSegments(script.shots, segments, board.mapped === true);
    return;
  }
  assert(preview.version === board.version && preview.movie === board.movie, '原预览版本或粗片指纹不符');
  const segmentMap = [];
  for (const group of segments) {
    if (!segmentMap.length || segmentMap.at(-1).preview_segment !== group.preview_segment) {
      segmentMap.push({ preview_segment: group.preview_segment, groups: [] });
    }
    segmentMap.at(-1).groups.push(group);
  }
  const rebuilt = validateMigratedSegments(script.shots, preview.segments, { segmentMap });
  assert.deepEqual(rebuilt, segments, '生产段与原预览对应表不符');
}

function delivery(folder, selection, version, approval, { migrated = false } = {}) {
  assert(approval?.approved === true && approval.version === version, '未确认当前版本');
  required(approval.record, '缺用户点头记录');
  const board = read(join(folder, 'board.json'));
  assert.equal(board.version, version);
  if (migrated) assert.equal(board.source, MIGRATE_SOURCE, '迁入标记不符');
  else assert.equal(board.source, undefined, '非迁入版本不得带迁入标记');
  const { script, dialogue, frames, segments, tail_card: tailCard } = board.data;
  assert.deepEqual(script.selection, selection);
  if (migrated) {
    validateMigratedShots(script.shots);
    validateMigratedDialogue(script, dialogue);
    recheckMigratedSegments(board);
    if (tailCard !== undefined) {
      const meta = validateTailCardMeta(script.shots, segments, tailCard);
      required(tailCard.file, '缺品牌尾卡文件');
      assert.equal(basename(tailCard.file), tailCard.file, '品牌尾卡文件名无效');
      const tailPath = join(folder, tailCard.file);
      let stat;
      try { stat = lstatSync(tailPath); } catch { throw new Error('品牌尾卡素材缺失'); }
      assert(!stat.isSymbolicLink() && stat.isFile(), '品牌尾卡素材无效');
      const bytes = readFileSync(tailPath);
      assert.equal(hash(bytes), meta.declaredSha, '品牌尾卡素材已变');
      if (IMAGE_EXTS.includes(extname(tailPath).toLowerCase())) validateTailImage(bytes);
    }
  } else {
    assert.equal(tailCard, undefined, '非迁入版本不得含品牌尾卡');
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

function migrate(dir, input, version, { dryRun = false } = {}) {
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

  if (input.segmentMap !== undefined) {
    assert(input.segments !== undefined, '提供对应表时必须提供原分段表 segments');
  }
  const segments = input.segments !== undefined
    ? validateMigratedSegments(cleanShots, input.segments, { segmentMap: input.segmentMap })
    : validateMigratedSegments(cleanShots, split(cleanShots));

  const rawFrames = input.frames !== undefined
    ? input.frames
    : rawShots.map(s => ({ id: s.id, images: s.images, audio: s.audio }));
  assert(Array.isArray(rawFrames) && rawFrames.length === rawShots.length, '关键分镜与剧本镜数不符');
  assert.deepEqual(rawFrames.map(f => f?.id), rawShots.map(s => s.id), '关键分镜镜号与剧本不一致');

  if (input.tailCard !== undefined) {
    validateTailCardMeta(cleanShots, segments, input.tailCard);
  }

  const movieFile = input.movie ?? input.animatic ?? input.preview;
  if (dryRun) {
    const frames = rawFrames.map(({ id, images, audio }, i) => {
      assert(Array.isArray(images) && images.length > 0, id + ' 缺分镜图');
      const snapImages = images.map((image, j) => ({
        ...snapshot(null, id, image?.file, `image-${i}-${j}`, false, { dryRun: true }),
        final: image?.final === true,
      }));
      const snapAudio = audio ? snapshot(null, id, audio, 'audio-' + i, true, { dryRun: true }) : null;
      return { id, images: snapImages, ...(snapAudio ? { audio: snapAudio } : { audio: null }) };
    });
    validateFrames(segments, frames);
    const movieSha = snapshotMovie(null, movieFile, { dryRun: true });
    const tailCardData = input.tailCard !== undefined
      ? snapshotTailCard(null, cleanShots, segments, input.tailCard, { dryRun: true })
      : undefined;
    exportShots(scriptObj, frames, version);
    const data = {
      script: migratedScript(scriptObj, input, version, movieSha),
      dialogue,
      frames,
      segments,
      ...(tailCardData !== undefined ? { tail_card: tailCardData } : {}),
    };
    const approvedData = Object.fromEntries(Object.entries(data).map(([key, value]) =>
      [key, { version, approval, data: value }]));
    return {
      wait: null,
      complete: true,
      version,
      migrated: true,
      dry_run: true,
      valid: true,
      summary: summarizeApproved(approvedData, movieSha),
    };
  }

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
    const tailCardData = input.tailCard !== undefined
      ? snapshotTailCard(boardFolder, cleanShots, segments, input.tailCard)
      : undefined;
    const data = {
      script: migratedScript(scriptObj, input, version, movieSha),
      dialogue,
      frames,
      segments,
      ...(tailCardData !== undefined ? { tail_card: tailCardData } : {}),
    };
    save(join(boardFolder, 'shots.json'), exportShots(scriptObj, frames, version));
    save(join(boardFolder, 'board.json'), {
      version, source: MIGRATE_SOURCE, data, movie: movieSha,
      ...(input.segmentMap !== undefined ? { mapped: true } : {}),
    });
    save(join(staging, 'choices.json'), choicesData);
    save(join(staging, 'pick.json'), selection);
    const approvedData = delivery(boardFolder, selection, version, approval, { migrated: true });
    save(join(staging, 'approved.json'), approvedData);
    renameSync(staging, dir);
    return {
      wait: null,
      complete: true,
      version,
      migrated: true,
      dry_run: false,
      valid: true,
      summary: summarizeApproved(approvedData, movieSha),
    };
  } finally {
    if (existsSync(staging)) rmSync(staging, { recursive: true, force: true });
  }
}

export function run(command, dir, input, runOptions = {}) {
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
    return migrate(dir, input, version, { dryRun: Boolean(runOptions?.dryRun) });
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
