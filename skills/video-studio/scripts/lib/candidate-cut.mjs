import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkedDirectory, checkedFile } from './paths.mjs';
import { legacySegmentDrafts } from './orders.mjs';
import { LEGACY_MIGRATION_MARKER, readFilm, readShots, sha256Buffer, readJsonFile, sha256File, sha256Json } from './film.mjs';
import { readOrders } from './audit.mjs';
import { isDeepStrictEqual } from 'node:util';
import { checkShotFields, mapPerformanceCuts } from './performance-plan.mjs';
import { runFfmpegCommand, countPassthroughFrames } from './frames.mjs';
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
      const card = rows.findLast(o => o.type === 'preview' && o.segment === s.segment);
      if (r.card != null) {
        assert(
          card &&
          card.card === r.card &&
          Array.isArray(card.renders) &&
          card.renders.some(item => item?.shot === s.id && String(item.sha256 || '').toLowerCase() === file.sha256.toLowerCase()) &&
          rows.indexOf(card) > rows.indexOf(renderRec) &&
          source(dir, { path: card.video, sha256: card.sha256 }),
          '段卡已过期',
        );
      }
      const reply = rows.findLast(o =>
        o.type === 'reply' &&
        o.segment === s.segment &&
        (Array.isArray(o.renders)
          ? o.renders.some(item => item?.shot === s.id && String(item.sha256 || '').toLowerCase() === file.sha256.toLowerCase())
          : Boolean(card && o.card === card.card && rows.indexOf(card) > rows.indexOf(renderRec))),
      );
      assert(!(reply?.decision === '要改' && reply.redo.includes(s.id)), '该稿待改');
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
      const card = rows.findLast(o => o.type === 'preview' && o.segment === s.segment && (!legacyMap || !o.legacy));
      if (r.card != null) assert(card && card.card === r.card && card.drafts.includes(r.orderId) &&
        (!mapped.length || (card.legacy_map_sha256 === legacyMap.map_sha256 &&
          mapped.every(e => card.drafts.includes(e.order_id)))) &&
        rows.indexOf(card) > rows.indexOf(received) && source(dir,{path:card.video,sha256:card.sha256}), '段卡已过期');
      const reply = rows.findLast(o => o.type === 'reply' && o.segment === s.segment &&
        !legacyCards.has(o.card) && o.drafts?.includes(r.orderId));
      assert(!(reply?.decision === '要改' && reply.redo.includes(s.id)), '该稿待改');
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
