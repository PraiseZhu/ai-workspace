import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkedDirectory, checkedFile, VsError } from './paths.mjs';
import {
  checkFilmRenderSource,
  isFilmWidePreview,
  legacySegmentDrafts,
  loadSingleDraftDeriveContext,
  previewCoversSegment,
  readNewShotDerive,
} from './orders.mjs';
import { LEGACY_MIGRATION_MARKER, readFilm, readShots, sha256Buffer, readJsonFile, sha256File, sha256Json, toPosixRel } from './film.mjs';
import { readOrders } from './audit.mjs';
import { isDeepStrictEqual } from 'node:util';
import { checkShotFields, mapPerformanceCuts } from './performance-plan.mjs';
import { runFfmpegCommand, countPassthroughFrames, probeMedia } from './frames.mjs';
import { withStorageLock } from './storage-preflight.mjs';
import { decodeMix } from './accept.mjs';
import { recheck } from './studio-review.mjs';

const ff = (...args) => runFfmpegCommand('ffmpeg', ['-nostdin','-v','error','-xerror','-n', ...args]);
const save = (path, data) => writeFileSync(path, JSON.stringify(data, null, 2), { flag:'wx' });
const samples = (frame, fps) => Math.round(frame * 48000 / fps);

function source(dir, file) {
  const path = checkedFile(dir, file.path);
  assert.equal(sha256File(path), String(file.sha256 || '').toLowerCase(), '素材摘要已变化');
  return path;
}

function isFullRenderRow(row, shot) {
  return Boolean(
    row &&
    row.type === 'render' &&
    row.shot === shot &&
    !row.preview &&
    row.step !== 'render_preview' &&
    (row.step === undefined || row.step === 'render') &&
    (row.source === undefined || row.source === 'render'),
  );
}

function checkPlan(dir, plan) {
  const { timeline, receipts, fps, version, frames, usage } = plan;
  for (const file of ['film.json','shots.json','orders.jsonl']) checkedFile(dir, file);
  const board = readShots(dir);
  checkShotFields('全片', { usage: usage === 'candidate', fps: readFilm(dir).fps === fps,
    timeline: Array.isArray(timeline) && timeline.length === board.length });
  const ids = new Set();
  const segments = new Set();
  let cursor = 0;
  for (const [i,s] of timeline.entries()) {
    const b = board[i];
    checkShotFields(b.id, { id: b.id === s?.id && !ids.has(s.id) });
    checkShotFields(b.id, {
      version: b.version === version && s.version === version, fps: s.fps === fps,
      start: s.start === cursor && Math.round(b.start_sec * fps) === cursor,
      end: Number.isSafeInteger(s.end) && s.end > cursor && Math.round(b.end_sec * fps) === s.end,
      segment: b.segment === s.segment && typeof s.segment === 'string' && /^[1-9]\d*$/.test(s.segment) &&
        (!segments.has(s.segment) || timeline[i - 1].segment === s.segment),
      dependsOn: Array.isArray(s.dependsOn) && s.dependsOn.every(id => ids.has(id)),
      beats: isDeepStrictEqual(s.beats, b.beats), cues: Array.isArray(s.cues),
    });
    segments.add(s.segment);
    for (const key of ['lines','dependsOn']) if (b.performanceInput?.[key])
      checkShotFields(b.id, { [key]: isDeepStrictEqual(s[key], b.performanceInput[key]) });
    if (s.lines) checkShotFields(b.id, { lines: Array.isArray(s.lines) && s.lines.length === s.cues.length &&
      s.lines.every((l, j) => l && l.id === s.cues[j]?.id && l.speaker === s.cues[j]?.speaker) });
    for (const cue of s.cues) checkShotFields(b.id, {
      'cues.start': Number.isSafeInteger(cue?.start) && cue.start >= s.start,
      'cues.end': Number.isSafeInteger(cue?.end) && cue.start < cue.end && cue.end <= s.end,
    });
    cursor = s.end;
    ids.add(s.id);
  }
  checkShotFields(board.at(-1)?.id, { frames: cursor === frames,
    receipts: Array.isArray(receipts) && new Set(receipts.map(r => r?.shot)).size === receipts.length &&
      receipts.every(r => ids.has(r?.shot) && r.usage === usage) });
  return board;
}

function collect(dir, plan, board, rows) {
  const clips = Object.create(null);
  const legacyMap = existsSync(join(dir, LEGACY_MIGRATION_MARKER)) && rows.findLast(o => o.type === 'legacy_map');
  // 旧卡段号可能与制作段同名，补录的旧卡回复也要按卡号排除。
  const legacyCards = new Set(legacyMap ? rows.filter(o => o.type === 'preview' && o.legacy).map(o => o.card) : []);
  const now = Date.now();
  let motion = false;
  for (const r of plan.receipts) {
    const i = plan.timeline.findIndex(s => s.id === r.shot);
    const s = plan.timeline[i];
    const isModeC = String(board[i]?.mode || '').trim().toUpperCase() === 'C';
    let file;
    let path;
    let cuts;
    if (isModeC) {
      const renderRec = rows.findLast(o => isFullRenderRow(o, s.id));
      assert(renderRec, '缺少本机渲染记录 ' + s.id);
      assert(
        Number.isSafeInteger(Number(renderRec.version)) && Number(renderRec.version) === s.version,
        '本机渲染记录版本与镜头契约不一致 ' + s.id,
      );
      file = Array.isArray(renderRec.files) && renderRec.files.length === 1 ? renderRec.files[0] : null;
      assert(
        file && typeof file.path === 'string' && typeof file.sha256 === 'string' &&
          file.sha256.toLowerCase() === String(r.sha256 || '').toLowerCase(),
        '本机渲染产物指纹不符 ' + s.id,
      );
      const expectedFrames = Number(renderRec.frame_count);
      assert(Number.isSafeInteger(expectedFrames) && expectedFrames > 0, '本机渲染记录缺少有效帧数 ' + s.id);
      const card = rows.findLast(o => o.type === 'preview' && (!legacyMap || !o.legacy) && previewCoversSegment(o, s.segment));
      if (r.card != null) {
        const cardRenders = isFilmWidePreview(card)
          ? (card.segments?.find(seg => String(seg?.segment) === String(s.segment))?.renders ?? [])
          : (card?.renders ?? []);
        assert(
          card &&
          card.card === r.card &&
          Array.isArray(cardRenders) &&
          cardRenders.some(item => item?.shot === s.id && String(item.sha256 || '').toLowerCase() === file.sha256.toLowerCase()) &&
          rows.indexOf(card) > rows.indexOf(renderRec) &&
          source(dir, { path: card.video, sha256: card.sha256 }),
          '段卡已过期',
        );
      }
      const reply = rows.findLast(o =>
        o.type === 'reply' &&
        !legacyCards.has(o.card) &&
        (o.segment === s.segment || (o.scope === 'film' && Array.isArray(o.segments) && o.segments.includes(String(s.segment)))) &&
        (Array.isArray(o.renders)
          ? o.renders.some(item => item?.shot === s.id && String(item.sha256 || '').toLowerCase() === file.sha256.toLowerCase())
          : Boolean(card && o.card === card.card && rows.indexOf(card) > rows.indexOf(renderRec))),
      );
      const isRedo = reply?.decision === '要改' && (
        reply.scope === 'film'
          ? ((Array.isArray(reply.redo_segments) && reply.redo_segments.includes(String(s.segment))) ||
            (Array.isArray(reply.redo) && reply.redo.includes(s.id)))
          : (Array.isArray(reply.redo) && reply.redo.includes(s.id))
      );
      assert(!isRedo, '该稿待改');
      path = source(dir, file);
      const expectedRenderRef = `render:${s.id}:v${s.version}`;
      assert(
        r.orderId == null || r.orderId === '' || r.orderId === expectedRenderRef,
        '做法 C 本机渲染镜不应绑定外部视频订单号 ' + s.id,
      );
      const cutReceipt = {
        ...r,
        sha256: file.sha256.toLowerCase(),
        orderId: expectedRenderRef,
      };
      cuts = mapPerformanceCuts(s, cutReceipt);
      const { frameCount, probe } = countPassthroughFrames(path);
      assert(
        frameCount === expectedFrames && frameCount === r.frames && probe.video.fps === plan.fps,
        '本机渲染实测帧数或帧率不符 ' + s.id,
      );
    } else {
      // 滚剪可只收本段部分镜头，过期检查仅覆盖实际入剪的来源。
      const mapped = legacyMap
        ? legacySegmentDrafts(dir, rows, s.segment, now, r.orderId).filter(e => e.shot === s.id)
        : [];
      let received;
      if (mapped.length) {
        const cut = mapped.find(e => e.order_id === r.orderId);
        assert(cut && mapped.every(e => e.cut_sha256 === cut.cut_sha256), '缺当前分段的同版草稿订单');
        // 双源拼接片的每笔来源都必须已收取且未失败，不能只核回执指定的那一笔。
        for (const entry of mapped) {
          if (entry !== cut) legacySegmentDrafts(dir, rows, s.segment, now, entry.order_id);
          const order = rows.find(o => o.type === 'order' && o.order_id === entry.order_id);
          const records = rows.slice(rows.indexOf(order)+1).filter(o => o.order_id === entry.order_id);
          assert(order && records.some(o => o.type === 'collect'), '缺收取记录');
          assert(!records.some(o => o.type === 'fail'), '缺实收来源或订单失败');
          const last = records.findLast(o => o.type === 'collect' || o.type === 'trim');
          if (!received || rows.indexOf(last) > rows.indexOf(received)) received = last;
        }
        file = { path:cut.cut_file, sha256:cut.cut_sha256 };
        assert(file.sha256 === r.sha256, '缺实收来源或订单失败');
      } else {
        const order = rows.findLast(o => o.type === 'order' && o.shot === s.id && o.phase === 'draft' && o.step === 'video');
        assert(order && order.order_id === r.orderId && order.segment === s.segment && order.version === s.version &&
          rows.filter(o => o.type === 'order' && o.order_id === r.orderId).length === 1, '缺当前分段的同版草稿订单');
        const records = rows.slice(rows.indexOf(order)+1).filter(o => o.order_id === r.orderId);
        received = records.findLast(o => o.type === 'collect' || o.type === 'trim');
        file = received?.files?.[0];
        assert(records.some(o => o.type === 'collect'), '缺收取记录');
        assert(file && file.sha256 === r.sha256 && !records.some(o => o.type === 'fail'), '缺实收来源或订单失败');
      }
      const card = rows.findLast(o => o.type === 'preview' && (!legacyMap || !o.legacy) && previewCoversSegment(o, s.segment));
      if (r.card != null) assert(card && card.card === r.card && card.drafts.includes(r.orderId) &&
        (!mapped.length || (card.legacy_map_sha256 === legacyMap.map_sha256 &&
          mapped.every(e => card.drafts.includes(e.order_id)))) &&
        rows.indexOf(card) > rows.indexOf(received) && source(dir,{path:card.video,sha256:card.sha256}), '段卡已过期');
      const reply = rows.findLast(o => o.type === 'reply' &&
        (o.segment === s.segment || (o.scope === 'film' && Array.isArray(o.segments) && o.segments.includes(String(s.segment)))) &&
        !legacyCards.has(o.card) && o.drafts?.includes(r.orderId));
      const isRedo = reply?.decision === '要改' && (
        reply.scope === 'film'
          ? ((Array.isArray(reply.redo_segments) && reply.redo_segments.includes(String(s.segment))) ||
            (Array.isArray(reply.redo) && reply.redo.includes(s.id)))
          : (Array.isArray(reply.redo) && reply.redo.includes(s.id))
      );
      assert(!isRedo, '该稿待改');
      path = source(dir,file);
      cuts = mapPerformanceCuts(s,r);
      const { frameCount, probe } = countPassthroughFrames(path);
      assert(frameCount === r.frames && probe.video.fps === plan.fps, '实收帧数或帧率不符');
    }
    if (!['still','black'].includes(board[i].kind)) {
      const hashes = ff('-i',path,'-map','0:v:0','-vf','scale=64:36','-f','framemd5','-').stdout
        .split('\n').filter(l => /^0,/.test(l)).map(l => l.split(',').at(-1));
      assert(new Set(hashes).size > 1, '静帧不能冒充动态稿');
      motion = true;
    }
    clips[s.id] = { playable:true, frames:s.end-s.start, audio:s.audio, cuts, file };
  }
  assert(motion || plan.receipts.length < board.length, '缺动态素材');
  return clips;
}

// 每个节拍在自己的源区间内变速、补尾、限长，避免借到下一个动作的帧。
function render(path, cuts, plan, output) {
  const { width:w,height:h,fps } = plan;
  const filters = cuts.map(({sourceStart:a,sourceEnd:b,start,end},i) =>
    '[0:v]trim=start_frame='+a+':end_frame='+b+',setpts=(N*'+(end-start)+'/('+fps+'*'+(b-a)+'))/TB,'+
    'tpad=stop_mode=clone:stop_duration=1,fps='+fps+',trim=end_frame='+(end-start)+',setpts=N/('+fps+'*TB)[v'+i+']');
  filters.push(cuts.map((_,i) => '[v'+i+']').join('')+'concat=n='+cuts.length+':v=1:a=0,'+
    'scale='+w+':'+h+':force_original_aspect_ratio=decrease:force_divisible_by=2,pad='+w+':'+h+':(ow-iw)/2:(oh-ih)/2,setsar=1[out]');
  ff('-i',path,'-filter_complex',filters.join(';'),'-map','[out]','-c:v','libx264','-pix_fmt','yuv420p',
    '-video_track_timescale',String(fps*1000),output);
}

// 多解一个采样即可区分恰好齐尾与超长，探测长度不依赖画面帧率。
function pcm(path, count) {
  return runFfmpegCommand('ffmpeg',['-nostdin','-v','error','-xerror','-i',path,'-map','0:a:0',
    '-af','aresample=48000,atrim=end_sample='+(count+1),
    '-ac','2','-f','s16le','-'],{encoding:null}).stdout;
}

function mixAudio(dir, plan, stage) {
  const { fps,frames,tracks, timeline, silence = [] } = plan;
  const cues = timeline.flatMap(s => s.cues);
  const kinds = plan.requiredTracks ?? ['dialogue','ambience','foley','music'];
  assert(kinds.length && new Set(kinds).size === kinds.length && (!cues.length || kinds.includes('dialogue')) &&
    kinds.every(k => ['dialogue','ambience','foley','music'].includes(k)), '音轨意图缺失');
  const premix = tracks.length === 1 && tracks[0].kind === 'mix';
  if (premix) {
    assert(tracks[0].version === plan.version && tracks[0].usage === 'candidate' &&
      tracks[0].approved === true && tracks[0].sha256 === plan.approvedMix, '混音未经同版许可');
    assert.deepEqual(tracks[0].includes,kinds,'混音缺轨');
  } else {
    assert.deepEqual(tracks.map(t => t.kind).sort(), [...kinds].sort(), '缺轨或重复叠声');
    assert(new Set(tracks.map(t => t.sha256)).size === tracks.length, '重复声源');
  }
  const count = samples(frames,fps);
  const paths = tracks.map(t => {
    const path = source(dir,t);
    const data = pcm(path,count);
    assert(data.length === count*4, '音轨未按全片时码对齐');
    if (premix || t.kind === 'dialogue') for (const c of cues)
      assert(data.subarray(samples(c.start,fps)*4,samples(c.end,fps)*4).some(Boolean), '整句缺声');
    return path;
  });
  const output = join(stage,'mix.wav');
  const inputs = paths.map((_,i) => '['+i+':a:0]aresample=48000,aformat=channel_layouts=stereo,asetpts=PTS-STARTPTS[a'+i+']');
  inputs.push(paths.map((_,i) => '[a'+i+']').join('')+'amix=inputs='+paths.length+':duration=shortest,atrim=end_sample='+count+'[out]');
  ff(...paths.flatMap(path => ['-i',path]),'-filter_complex',inputs.join(';'),'-map','[out]','-c:a','pcm_s16le',output);
  const data = pcm(output,count);
  assert(data.length === count*4 && data.some(Boolean), '全片混音缺失');
  for (const {start,end} of silence) assert(Number.isInteger(start) && Number.isInteger(end) && start >= 0 &&
    end > start && end <= frames && !data.subarray(samples(start,fps)*4,samples(end,fps)*4).some(Boolean), '静默区间不符');
  const digest = sha256Buffer(data);
  if (plan.expectedMix) assert.equal(digest,plan.expectedMix,'混音与指定版本不符');
  return { output, data, digest };
}

function inspect(path, frames, fps, audio) {
  const { frameCount, probe } = countPassthroughFrames(path);
  assert(frameCount === frames && probe.video.fps === fps && probe.audio_tracks === Number(audio) &&
    Math.abs(probe.duration_sec - frames/fps) < 0.002, '候选实出帧数、帧率、时长或音轨不符');
}

function snapshot(dir, plan, input) {
  assert.deepEqual(readJsonFile(checkedFile(dir,input)),plan,'候选计划已变化');
  const board = checkPlan(dir,plan);
  const rows = readOrders(dir);
  return { board, rows, key:sha256Json({plan,board}), ledger:sha256Json(rows) };
}

export function buildCandidate(dir, input, plan, rollingCut) {
  const root = checkedDirectory(join(dir,'candidates'),true);
  return withStorageLock(join(root,'.lock'), () => {
    const { board,rows,key,ledger } = snapshot(dir,plan,input);
    const clips = collect(dir,plan,board,rows);
    const { timeline,fps,version,frames,width,height,tracks } = plan;
    const cut = rollingCut(timeline,clips,fps,clip => ({ cuts:clip.cuts, file:clip.file }));
    const gaps = timeline.filter(s => !cut.timeline.some(r => r.id === s.id)).map(({id,start,end}) => ({id,start,end}));
    const current = checkedFile(root,'current.json',{optional:true});
    const previous = existsSync(current) ? readJsonFile(current) : { parts:[] };
    const dest = join(root,key);
    const cached = existsSync(dest) ? readJsonFile(checkedFile(dest,'result.json')) : null;
    if (previous.parts.length) {
      assert(/^[a-f0-9]{64}$/.test(previous.key));
      assert.deepEqual(previous,readJsonFile(checkedFile(root,previous.key+'/result.json')),'上次剪辑记录已变化');
    }
    const stage = mkdtempSync(join(root,'.work-'));
    try {
      const required = plan.requiredTracks ?? ['dialogue','ambience','foley','music'];
      const missing = required.filter(k => !tracks?.some(t => t.kind === k));
      const mix = tracks?.length && (!missing.length || tracks.some(t => t.kind === 'mix'))
        ? mixAudio(dir,plan,stage) : null;
      if (!mix) cut.blocked.push('等待混音 '+missing.join(','));
      const parts = [];
      const reused = [];
      for (const [i,row] of cut.timeline.entries()) {
        const { id,start,end,segment,cuts,file } = row;
        const anchor = sha256Json({ width,height,fps,cuts:cuts.map(({cues,...picture}) => picture) });
        const old = (cached ?? previous).parts.find(p => p.id === id && p.anchor === anchor);
        const name = 'shot-'+i+'.mp4';
        const path = join(stage,name);
        let video;
        if (old) {
          video = checkedFile(root,old.video);
          assert(/^[a-f0-9]{64}\/shot-\d+\.mp4$/.test(old.video),'缓存路径错误');
          assert.equal(sha256File(video),old.sha256,'缓存画面已变更');
          reused.push(id);
        } else {
          render(source(dir,file),cuts,plan,path);
          video = path;
        }
        inspect(video,end-start,fps,false);
        const audio = mix && sha256Buffer(mix.data.subarray(samples(start,fps)*4,samples(end,fps)*4));
        parts.push({ id,start,end,segment,anchor,source:file.sha256,sha256:sha256File(video),
          video:old?.video ?? key+'/'+name, mix:audio, depends_on:cuts[0].dependsOn });
      }
      const checks = recheck(previous.parts,parts);
      const changed = parts.filter(p => ['picture','mix'].some(k => checks.includes(k+':'+p.id)))
        .map(({id,start,end}) => ({id,start,end}));
      for (const {id,start,end} of previous.parts) {
        if (!parts.some(p => p.id === id)) {
          changed.push({id,start,end});
          checks.push('picture:'+id);
        }
      }
      const complete = !gaps.length && !cut.blocked.length && !!mix;
      const edl = cut.timeline.flatMap(row => row.cuts.map(c => ({ ...c, path:row.file.path })));
      const result = { key, usage:'candidate',version,complete, parts,gaps,blocked:cut.blocked,
        frames:parts.reduce((sum,p) => sum+p.end-p.start,0), edl:key+'/edl.json' };
      const folder = cached ? dest : stage;
      function record(name,value) {
        if (cached) assert.deepEqual(readJsonFile(checkedFile(dest,name)),JSON.parse(JSON.stringify(value)), '缓存记录不符 '+name);
        else save(join(stage,name),value);
      }
      record('edl.json',edl);
      record('audio.json',{ tracks, mix:mix?.digest, silence:plan.silence });
      for (const [segment,shots] of cut.segments) {
        if (shots.length) record('segment-'+segment+'.json',edl.filter(c => c.segment === segment));
      }
      if (cached && mix) assert.equal(sha256File(checkedFile(dest,'mix.wav')),sha256File(mix.output));
      if (!complete && mix) {
        for (const [i,p] of parts.entries()) {
          const name = 'preview-'+i+'.mp4';
          const preview = checkedFile(folder,name,{optional:!cached});
          if (!cached) {
            const video = p.video.startsWith(key+'/') ? join(stage,'shot-'+i+'.mp4') : checkedFile(root,p.video);
            ff('-i',video,'-i',mix.output,'-map','0:v:0','-map','1:a:0','-c:v','copy','-af',
              'atrim=start_sample='+samples(p.start,fps)+':end_sample='+samples(p.end,fps)+',asetpts=PTS-STARTPTS','-c:a','alac',preview);
          }
          inspect(preview,p.end-p.start,fps,true);
          assert.equal(decodeMix(preview),p.mix);
          p.preview = key+'/'+name;
          p.previewSha256 = sha256File(preview);
        }
      }
      if (complete) {
        const movie = checkedFile(folder,'candidate.mp4',{optional:!cached});
        if (!cached) {
          // 列表只引用程序生成的文件名。先拼连续画面，再一次性封入无损混音。
          const list = parts.map(p => "file '"+(p.video.startsWith(key+'/') ? p.video.slice(key.length+1) : '../'+p.video)+"'");
          assert(list.every(line => /^file '(?:\.\.\/[a-f0-9]{64}\/)?shot-\d+\.mp4'$/.test(line)));
          writeFileSync(join(stage,'list.txt'),list.join('\n'));
          ff('-f','concat','-safe','0','-i',join(stage,'list.txt'),'-i',mix.output,'-map','0:v:0','-map','1:a:0',
            '-c:v','copy','-c:a','alac','-movflags','+faststart',movie);
        }
        inspect(movie,frames,fps,true);
        const decoded = decodeMix(movie);
        assert.equal(decoded,mix.digest,'实出声音与预混不符');
        result.file = 'candidates/'+key+'/candidate.mp4';
        result.review = { usage:'candidate',version,sha256:sha256File(movie),mix:decoded,
          edit:sha256File(join(folder,'edl.json')),fps,timeline:parts.map(({id,segment,start,end}) => ({id,segment,start,end})) };
      }
      record('result.json',result);
      const after = snapshot(dir,plan,input);
      assert(after.key === key && after.ledger === ledger,'制作记录已变化');
      for (const row of cut.timeline) source(dir,row.file);
      for (const track of tracks ?? []) source(dir,track);
      if (!cached) renameSync(stage,dest);
      if (previous.key !== key || sha256Json(previous) !== sha256Json(result)) {
        const pending = mkdtempSync(join(root,'.next-'));
        try {
          const temp = join(pending,'current.json');
          save(temp,result);
          renameSync(temp,current);
        } finally {
          rmSync(pending,{recursive:true,force:true});
        }
      }
      return { ...result, reused,changed,checks:previous.key === key ? [] : checks };
    } finally {
      rmSync(stage,{recursive:true,force:true});
    }
  });
}

function requireRoughCut(ok, message) {
  if (!ok) throw new VsError(2, 'INVALID_ROUGHCUT', message);
}

// 按剪辑顺序收集全部分段（或指定再确认分段）的 480P 草稿，优先复用已完成的候选粗剪，否则拼成连续可播粗剪。
export function buildRoughCut(dir, options = {}) {
  checkedFile(dir, 'orders.jsonl');
  const rows = readOrders(dir);
  const legacyMap = existsSync(join(dir, LEGACY_MIGRATION_MARKER))
    ? (rows.findLast(o => o.type === 'legacy_map') ?? null)
    : null;
  const hasShots = existsSync(join(dir, 'shots.json'));
  const board = hasShots ? readShots(dir) : [];

  const shotToSegment = new Map();
  if (legacyMap && Array.isArray(legacyMap.entries)) {
    for (const entry of legacyMap.entries) {
      if (entry?.shot && entry.prod_segment != null && !shotToSegment.has(entry.shot)) {
        shotToSegment.set(entry.shot, String(entry.prod_segment).trim());
      }
    }
  }
  for (const row of rows) {
    if (row?.type === 'order' && row.phase === 'draft' && (!row.step || row.step === 'video') && row.shot && row.segment != null) {
      const seg = String(row.segment).trim();
      if (seg) shotToSegment.set(row.shot, seg);
    }
  }

  const requestedSegments = options.segments !== undefined ? options.segments : null;
  let requestedSet = null;
  if (requestedSegments !== null) {
    requireRoughCut(Array.isArray(requestedSegments) && requestedSegments.length > 0, '指定分段列表不能为空');
    requestedSet = new Set();
    for (const rawSeg of requestedSegments) {
      const seg = typeof rawSeg === 'string' ? rawSeg.trim() : '';
      requireRoughCut(seg.length > 0 && seg !== 'all' && !requestedSet.has(seg), `指定段号无效或重复：${rawSeg}`);
      requestedSet.add(seg);
    }
  }

  const segmentsMap = new Map();
  if (board.length > 0) {
    for (const shot of board) {
      const seg = shot?.segment != null && String(shot.segment).trim() !== ''
        ? String(shot.segment).trim()
        : (shotToSegment.get(shot?.id) ?? '');
      if (!seg) {
        requireRoughCut(requestedSet !== null, `镜头 ${shot?.id ?? '未知'} 缺少分段归属`);
        continue;
      }
      if (!segmentsMap.has(seg)) segmentsMap.set(seg, []);
      segmentsMap.get(seg).push(shot);
    }
  } else {
    const seenShots = new Set();
    const orderShots = [];
    for (const row of rows) {
      if (row?.type === 'order' && row.phase === 'draft' && (!row.step || row.step === 'video') && row.shot && row.segment != null) {
        const seg = String(row.segment).trim();
        if (!seg || seenShots.has(row.shot)) continue;
        seenShots.add(row.shot);
        orderShots.push({ id: row.shot, segment: seg, mode: 'A', version: row.version ?? 1 });
      }
    }
    orderShots.sort((a, b) => {
      const na = Number(a.segment);
      const nb = Number(b.segment);
      if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
      return a.segment.localeCompare(b.segment);
    });
    for (const shot of orderShots) {
      if (!segmentsMap.has(shot.segment)) segmentsMap.set(shot.segment, []);
      segmentsMap.get(shot.segment).push(shot);
    }
  }

  const targetSegmentIds = requestedSet
    ? [...segmentsMap.keys()].filter(seg => requestedSet.has(seg))
    : [...segmentsMap.keys()];
  if (requestedSet) {
    for (const seg of requestedSet) {
      requireRoughCut(segmentsMap.has(seg), `找不到指定分段：${seg}`);
    }
  }
  requireRoughCut(targetSegmentIds.length > 0, '找不到可拼接的分段草稿');

  let usedLegacyMap = false;
  let deriveCtx = null;
  let filmCache;
  const resolvedSegments = [];
  const allClips = [];
  const allDrafts = [];
  const allRenders = [];
  const allDerives = [];

  for (const segId of targetSegmentIds) {
    const segShots = segmentsMap.get(segId);
    const hasLegacySeg = Boolean(
      legacyMap && (
        (Array.isArray(legacyMap.production_segments) && legacyMap.production_segments.some(s => String(s?.segment) === segId)) ||
        (Array.isArray(legacyMap.entries) && legacyMap.entries.some(e => String(e?.prod_segment) === segId))
      ),
    );
    const mapped = hasLegacySeg ? legacySegmentDrafts(dir, rows, segId, null) : [];
    const segShotIds = [];
    const segDrafts = [];
    const segRenders = [];
    const segDerives = [];
    const segClips = [];

    for (const shotDoc of segShots) {
      const shotId = shotDoc.id;
      segShotIds.push(shotId);
      const isModeC = String(shotDoc.mode || '').trim().toUpperCase() === 'C';
      if (isModeC) {
        const latestRenderRec = rows.findLast(o => isFullRenderRow(o, shotId));
        requireRoughCut(Boolean(latestRenderRec), `缺少本机渲染记录：${shotId}`);
        const expectedVersion = shotDoc.version == null ? 1 : Number(shotDoc.version);
        requireRoughCut(
          Number.isSafeInteger(expectedVersion) && Number(latestRenderRec.version) === expectedVersion,
          `本机渲染记录版本与镜头契约不一致：${shotId}`,
        );
        checkFilmRenderSource(dir, latestRenderRec);
        const file = Array.isArray(latestRenderRec.files) && latestRenderRec.files.length === 1
          ? latestRenderRec.files[0]
          : null;
        requireRoughCut(
          Boolean(file && typeof file.path === 'string' && file.path.trim() && /^[0-9a-f]{64}$/i.test(file.sha256 || '')),
          `本机渲染记录缺少有效产物：${shotId}`,
        );
        const abs = checkedFile(dir, file.path);
        const expectedSha = file.sha256.toLowerCase();
        requireRoughCut(sha256File(abs) === expectedSha, `本机渲染产物指纹不符：${shotId}`);
        const expectedFrames = Number(latestRenderRec.frame_count);
        requireRoughCut(Number.isSafeInteger(expectedFrames) && expectedFrames > 0, `本机渲染记录缺少有效帧数：${shotId}`);
        const { frameCount } = countPassthroughFrames(abs);
        requireRoughCut(frameCount === expectedFrames, `本机渲染实测帧数与记录不符：${shotId}`);
        const ref = {
          shot: shotId,
          version: expectedVersion,
          path: file.path,
          sha256: expectedSha,
          frame_count: expectedFrames,
          ...(typeof latestRenderRec.rendered_at === 'string' ? { rendered_at: latestRenderRec.rendered_at } : {}),
        };
        segRenders.push(ref);
        segClips.push({ shot: shotId, segment: segId, order_id: null, path: abs, sha256: expectedSha });
      } else if (mapped.some(e => e.shot === shotId)) {
        const sources = mapped.filter(e => e.shot === shotId);
        const cut = sources[0];
        requireRoughCut(sources.every(e => e.cut_sha256 === cut.cut_sha256), `映射入剪片段不唯一：${shotId}`);
        const abs = checkedFile(dir, cut.cut_file);
        const actualSha = sha256File(abs);
        requireRoughCut(actualSha === cut.cut_sha256.toLowerCase(), `映射入剪片段已变更：${shotId}`);
        usedLegacyMap = true;
        segDrafts.push(...sources.map(e => e.order_id));
        segClips.push({ shot: shotId, segment: segId, order_id: cut.order_id, path: abs, sha256: actualSha });
      } else {
        deriveCtx ??= loadSingleDraftDeriveContext(dir, rows);
        const derived = readNewShotDerive(dir, rows, shotId, segId, deriveCtx);
        if (derived.found) {
          requireRoughCut(derived.ok, derived.message);
          if (filmCache === undefined) {
            const filmPath = checkedFile(dir, 'film.json', { optional: true });
            filmCache = existsSync(filmPath) ? readFilm(dir) : null;
          }
          const fps = Number(filmCache?.fps);
          const dur = Number(shotDoc.duration_sec);
          const expectedFrames = Number.isFinite(fps) && fps > 0 && Number.isFinite(dur) && dur > 0
            ? Math.round(dur * fps)
            : null;
          if (Number.isSafeInteger(expectedFrames) && expectedFrames > 0) {
            const { frameCount } = countPassthroughFrames(derived.output_abs);
            requireRoughCut(frameCount === expectedFrames, `派生输出实测帧数与契约不符：${shotId}`);
          }
          segDrafts.push(derived.source_order_id);
          segDerives.push({
            shot: shotId,
            derive_record: derived.derive_record,
            derive_record_sha256: derived.derive_record_sha256,
            ...(derived.supersedes ? { supersedes: derived.supersedes } : {}),
            source_order_id: derived.source_order_id,
            source_path: derived.source_path,
            source_sha256: derived.source_sha256,
            output_path: derived.output_path,
            output_sha256: derived.output_sha256,
            ...(Number.isSafeInteger(expectedFrames) && expectedFrames > 0 ? { frame_count: expectedFrames } : {}),
            manual_no_script: derived.manual_no_script,
            reproducible: derived.reproducible,
            ...(derived.manual_no_script ? { category: '手修、不可复现' } : {}),
          });
          segClips.push({ shot: shotId, segment: segId, order_id: derived.source_order_id, path: derived.output_abs, sha256: derived.output_sha256 });
        } else {
          const draft = rows.findLast(r => r.type === 'order' && r.phase === 'draft' && r.shot === shotId && (!r.step || r.step === 'video'));
          requireRoughCut(Boolean(draft && String(draft.segment) === segId), `缺少第 ${segId} 段镜头 ${shotId} 的 480P 草稿`);
          const draftIdx = rows.lastIndexOf(draft);
          const afterDraft = rows.slice(draftIdx + 1).filter(r => r.order_id === draft.order_id);
          requireRoughCut(!afterDraft.some(r => r.type === 'fail'), `草稿订单已失败：${draft.order_id}`);
          const receipt = afterDraft.findLast(r => ['collect', 'trim'].includes(r.type) && r.source === 'trim')
            ?? afterDraft.find(r => r.type === 'collect');
          const file = receipt?.files?.[0];
          requireRoughCut(Boolean(file && typeof file.path === 'string' && typeof file.sha256 === 'string'), `草稿未收取：${draft.order_id}`);
          const abs = checkedFile(dir, file.path);
          const actualSha = sha256File(abs);
          requireRoughCut(actualSha === file.sha256.toLowerCase(), `草稿视频指纹不符：${draft.order_id}`);
          segDrafts.push(draft.order_id);
          segClips.push({ shot: shotId, segment: segId, order_id: draft.order_id, path: abs, sha256: actualSha });
        }
      }
    }

    requireRoughCut(segClips.length > 0, `第 ${segId} 段缺少镜头`);
    const segSha256 = sha256Json({
      segment: segId,
      shots: segShotIds,
      clips: segClips.map(c => ({ shot: c.shot, order_id: c.order_id ?? null, sha256: c.sha256 })),
    });
    resolvedSegments.push({
      segment: segId,
      shots: segShotIds,
      drafts: segDrafts,
      ...(segRenders.length ? { renders: segRenders } : {}),
      ...(segDerives.length ? { derives: segDerives } : {}),
      sha256: segSha256,
    });
    allClips.push(...segClips);
    allDrafts.push(...segDrafts);
    allRenders.push(...segRenders);
    allDerives.push(...segDerives);
  }

  // 优先复用覆盖相同镜头、分段与源片指纹的已完成候选粗剪。
  let videoRel = null;
  let videoSha256 = null;
  let reusedCandidate = false;
  let candidateKey = null;

  const explicitCandidate = typeof options.candidate === 'string' && options.candidate.trim()
    ? options.candidate.trim()
    : null;
  const candidateRel = explicitCandidate || 'candidates/current.json';
  const candidateJsonPath = explicitCandidate || existsSync(join(dir, 'candidates'))
    ? checkedFile(dir, candidateRel, { optional: true })
    : null;
  if (candidateJsonPath && existsSync(candidateJsonPath)) {
    try {
      const cand = readJsonFile(candidateJsonPath);
      if (
        cand?.complete === true &&
        typeof cand.file === 'string' &&
        typeof cand.review?.sha256 === 'string' &&
        Array.isArray(cand.parts) &&
        cand.parts.length === allClips.length &&
        cand.parts.every((part, idx) =>
          part &&
          part.id === allClips[idx].shot &&
          String(part.segment) === allClips[idx].segment &&
          String(part.source || '').toLowerCase() === allClips[idx].sha256.toLowerCase(),
        )
      ) {
        const candAbs = checkedFile(dir, cand.file);
        const actualCandSha = sha256File(candAbs);
        if (actualCandSha === cand.review.sha256.toLowerCase()) {
          videoRel = toPosixRel(dir, candAbs);
          videoSha256 = actualCandSha;
          reusedCandidate = true;
          candidateKey = typeof cand.key === 'string' ? cand.key : null;
        }
      }
    } catch {
      // 候选粗剪未完整或已变更时回退到按草稿现拼
    }
  }

  if (!videoRel) {
    const root = checkedDirectory(join(dir, 'candidates'), true);
    const roughKey = sha256Json({
      segments: resolvedSegments.map(s => ({ segment: s.segment, sha256: s.sha256 })),
    }).slice(0, 16);
    const outName = `roughcut-${roughKey}.mp4`;
    withStorageLock(join(root, '.lock'), () => {
      const outPath = checkedFile(root, outName, { optional: true });
      let reuseExisting = false;
      if (existsSync(outPath)) {
        try {
          reuseExisting = countPassthroughFrames(outPath).frameCount > 0;
        } catch {
          reuseExisting = false;
        }
      }
      if (!reuseExisting) {
        const firstVideo = probeMedia(allClips[0].path).video;
        requireRoughCut(Boolean(firstVideo?.display_width && firstVideo.display_height), '草稿缺视频轨');
        const [w, h] = [firstVideo.display_width, firstVideo.display_height].map(n => Math.ceil(n / 2) * 2);
        const inputs = [];
        const filters = [];
        for (const [idx, clip] of allClips.entries()) {
          inputs.push('-i', clip.path);
          const width = `max(2,round(min(${w},${h}*dar)/2)*2)`;
          const height = `max(2,round(min(${h},${w}/dar)/2)*2)`;
          filters.push(
            `[${idx}:v:0]setpts=PTS-STARTPTS,scale='${width}':'${height}',setsar=1,` +
            `pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:black,format=yuv420p[v${idx}]`,
          );
        }
        const concat = filters.map((_, i) => `[v${i}]`).join('') + `concat=n=${filters.length}:v=1:a=0[out]`;
        const stage = mkdtempSync(join(root, '.roughcut-'));
        try {
          const stagedVideo = join(stage, outName);
          ff(...inputs, '-filter_complex', [...filters, concat].join(';'),
            '-map', '[out]', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', stagedVideo);
          const { frameCount } = countPassthroughFrames(stagedVideo);
          requireRoughCut(frameCount > 0, '粗剪视频无有效画面帧');
          renameSync(stagedVideo, outPath);
        } finally {
          rmSync(stage, { recursive: true, force: true });
        }
      }
      videoRel = toPosixRel(dir, outPath);
      videoSha256 = sha256File(outPath);
    });
  }

  return {
    scope: 'film',
    video: videoRel,
    sha256: videoSha256,
    reused_candidate: reusedCandidate,
    ...(candidateKey ? { candidate_key: candidateKey } : {}),
    segments: resolvedSegments,
    drafts: allDrafts,
    ...(allRenders.length ? { renders: allRenders } : {}),
    ...(allDerives.length ? { derives: allDerives } : {}),
    ...(usedLegacyMap && legacyMap?.map_sha256 ? { legacy_map_sha256: legacyMap.map_sha256 } : {}),
  };
}
