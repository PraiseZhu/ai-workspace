import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { checkContinuity, createContinuityReader } from '../scripts/lib/continuity.mjs';
import { runProgramQc } from '../scripts/lib/qc-program.mjs';
import { writeFileSync } from 'node:fs';
import { keyPath, perfectVision, readJson, setupVisionEnv } from './fixtures/vision/make-vision.mjs';
import { buildQcPack, recordVision, transitionFrames } from '../scripts/lib/qc-vision.mjs';
import { createTempEnv } from './fixtures/helpers.mjs';
import { generateSmoothClip, skipIfCiMissingFfmpeg } from './fixtures/qc/make-fixtures.mjs';

function edit() {
  return {
    fps: 25, usage: 'candidate',
    shots: [
      { id: 'A', start: 0, end: 50, source: 'a'.repeat(64), post: '1'.repeat(64), maker: 'artist' },
      { id: 'B', start: 50, end: 100, source: 'b'.repeat(64), post: '2'.repeat(64), maker: 'artist',
        cutFrames: [75], contact: { frame: 73, pose: '握杯' } },
      { id: 'C', start: 100, end: 150, source: 'c'.repeat(64), post: '3'.repeat(64), maker: 'artist' },
      { id: 'D', start: 150, end: 200, source: 'd'.repeat(64), post: '4'.repeat(64), maker: 'artist' },
    ],
    track: { sha256: 'f'.repeat(64), lines: [
      { id: 'L1', speaker: '甲', visible: true, text: '接好杯子', start: 30, end: 65 },
      { id: 'L2', speaker: '乙', visible: false, text: '天亮了', start: 155, end: 176 },
    ] },
    cuts: [{ frame: 100, start: 82, end: 118 }, { frame: 150, sceneChange: true }],
  };
}

function observed(input) {
  return checkContinuity(input).checks.map(({ kind, key, start, end, id, frame }) => {
    const base = { key, start, end, reviewer: 'viewer', decodeId: 'playback', audio: true, pixels: true, continuous: true };
    if (kind === 'shot') return { ...base, audioTracks: 1, silent: false, contact: '握杯' };
    if (kind === 'cut') return { ...base, before: '握杯', after: frame === 150 ? '空镜' : '握杯' };
    if (id === 'L1') return { ...base, speaker: '甲', text: '接好杯子', visible: true, mouth: '甲', synced: true, echo: [] };
    return { ...base, speaker: '乙', text: '天亮了', visible: false, mouth: null, echo: [] };
  });
}

test('continuity-av 程序只测起音，无音轨不能登记为通过', t => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const tmp = createTempEnv('vs-continuity-');
  t.after(tmp.cleanup);
  const env = { ...tmp.env, VIDEO_STUDIO_LIB_DIR: tmp.root };
  const clip = audioFreqHz => generateSmoothClip(join(tmp.root, String(audioFreqHz) + '.mp4'), { audioFreqHz });
  const silent = runProgramQc({ videoPath: clip(null), env }).report.checks.av;
  assert.equal(silent.pass, null);
  assert.equal(silent.reason, 'NO_AUDIO_TRACK');
  const tone = runProgramQc({ videoPath: clip(440), env }).report.checks.av;
  assert.equal(tone.measure, 'audio_onset');
  assert.equal(tone.pass, true);
  assert.equal(checkContinuity({ ...edit(), reviews: [tone] }).ok, false);
});

test('continuity-av 核对可见对白、画外音与听者，跨镜漏词定位到整句', () => {
  const input = edit();
  const reviews = observed(input);
  const good = checkContinuity({ ...input, reviews });
  assert.equal(good.ok, true);
  assert.equal(good.checks.find(c => c.id === 'L2').lipSync, 'not_applicable');
  for (const [patch, reason] of [
    [{ speaker: '乙' }, /说话人不符/], [{ echo: ['乙'] }, /听者跟读/],
    [{ text: '接好' }, /漏词/], [{ synced: false }, /同步错误/],
    [{ mouth: '乙' }, /口型/], [{ visible: false }, /可见性/],
    [{ synced: undefined }, /缺口型/], [{ continuous: false }, /连续播放/],
    [{ pixels: false }, /像素/], [{ audio: false }, /声音/],
  ]) {
    const bad = checkContinuity({ ...input, reviews: reviews.map(r => r.start === 30 && r.text ? { ...r, ...patch } : r) });
    assert.equal(bad.ok, false);
    assert.match(bad.blocked[0], /L1 \[30,65\)/);
    assert.match(bad.blocked[0], reason);
  }
  for (const patch of [{ silent: true }, { audioTracks: 0 }, { audioTracks: undefined }, { silent: undefined }]) {
    const result = checkContinuity({ ...input, reviews: [{ ...reviews[0], ...patch }, ...reviews.slice(1)] });
    assert.equal(result.ok, false);
    assert.equal(result.checks.find(c => c.id === 'L1').status, 'waiting');
    assert.match(result.blocked[0], /A \[0,50\)/);
  }
});

test('continuity-cut 覆盖镜内、镜间半秒、跨句与动作上下文，有意换景仍须观察', () => {
  const input = edit();
  const reviews = observed(input);
  const run = () => checkContinuity({ ...input, reviews });
  const good = run();
  assert.equal(good.ok, true);
  assert.deepEqual(good.checks.filter(c => c.kind === 'cut').map(c => [c.frame, c.start, c.end]),
    [[50, 30, 65], [75, 62, 88], [100, 82, 118], [150, 137, 163]]);
  const frames = transitionFrames({ frameCount: 200, fps: 25, cuts: [75] });
  assert.deepEqual([frames[0].frame, frames.at(-1).frame], [62, 87]);
  reviews.find(r => r.start === 62).after = '杯已落地';
  reviews.find(r => r.start === 137).before = null;
  reviews.find(r => r.start === 82).end = 113;
  reviews[1].contact = '空手';
  const bad = run();
  assert.deepEqual(bad.checks.filter(c => c.status !== 'pass').map(c => [c.id ?? c.frame, c.status]),
    [['B', 'fail'], ['L1', 'waiting'], [75, 'fail'], [100, 'insufficient'], [150, 'insufficient']]);
});

test('continuity-cut 替换入剪源或后期只失效相关窗口，其他相邻镜头可先验', () => {
  const input = edit();
  const reviews = observed(input);
  const previous = checkContinuity({ ...input, reviews });
  for (const field of ['post', 'source']) {
    const changed = edit();
    changed.shots[1][field] = 'e'.repeat(64);
    const result = checkContinuity({ ...changed, reviews, previous });
    assert.equal(result.ok, false);
    assert.deepEqual(result.affected.map(r => [r.kind, r.start, r.end]),
      [['shot', 50, 100], ['line', 30, 65], ['cut', 30, 65], ['cut', 62, 88], ['cut', 82, 118]]);
    assert.deepEqual(result.checks.filter(c => c.status === 'pass').map(c => c.id ?? c.frame), ['A', 'C', 'D', 'L2', 150]);
    delete changed.shots[1][field];
    const partial = checkContinuity({ ...changed, reviews });
    assert.equal(partial.checks.find(c => c.frame === 100).status, 'waiting');
    assert.equal(partial.checks.find(c => c.frame === 150).status, 'pass');
    assert.equal(partial.ok, false);
  }
});

test('continuity-evidence 证据状态独立，冲突、非独立、静帧及旧用途不能放行', () => {
  const input = edit();
  const reviews = observed(input);
  const run = patch => checkContinuity({ ...input, reviews, ...patch });
  assert.equal(run().usage, 'candidate');
  for (const patch of [{ usage: 'delivery' }, { track: { ...input.track, usage: 'pilot' } },
    { shots: [{ ...input.shots[0], usage: 'pilot' }, ...input.shots.slice(1)] }, { track: { ...input.track, sha256: '0'.repeat(64) } },
    { fps: 30 }, { reviews: [...reviews, reviews[0]] }, { reviews: [] }, { reviews: null }]) {
    const result = run(patch);
    assert.equal(result.usage, null);
    assert.equal(result.ok, false);
  }
  for (const [patch, status] of [
    [{ uncertain: true }, 'indeterminate'], [{ status: 'indeterminate' }, 'indeterminate'],
    [{ status: 'indeterminate', uncertain: true }, 'indeterminate'],
    [{ status: 'waiting' }, 'waiting'], [{ status: 'pending' }, 'pending'],
    [{ status: 'not_applicable' }, 'insufficient'], [{ reviewer: 'ARTIST' }, 'insufficient'],
    [{ decodeId: '' }, 'insufficient'], [{ usage: 'pilot' }, 'insufficient'], [{ silent: true }, 'fail']]) {
    assert.equal(run({ reviews: [{ ...reviews[0], ...patch }, ...reviews.slice(1)] }).checks[0].status, status);
  }
  const previous = run();
  assert.equal(run({ reviews: [], previous }).checks[0].status, 'pending');
  assert.deepEqual(run({ previous }).affected, []);
  assert.equal(run({ track: { lines: [] } }).checks[0].status, 'waiting');
});

test('continuity-evidence 同版共用程序解码，独立重解码不读写缓存，失败不留结果', () => {
  const input = edit();
  const first = checkContinuity(input).checks[0];
  let calls = 0;
  const read = createContinuityReader(() => {
    if (++calls === 1) throw new Error('解码失败');
    return { serial: calls };
  });
  assert.throws(() => read(first), /解码失败/);
  read(first).serial = 99;
  assert.equal(read(checkContinuity(edit()).checks[0]).serial, 2);
  assert.equal(read(first, { independent: true }).serial, 3);
  assert.equal(read(first).serial, 2);
  input.shots[0].post = '0'.repeat(64);
  assert.equal(read(checkContinuity(input).checks[0]).serial, 4);
});

test('continuity-cut 拒绝空时间线、重复对白、时间断裂与畸形切点', () => {
  const input = edit();
  for (const patch of [{ shots: [] }, { shots: input.shots.slice(1) }, { fps: 0 },
    { cuts: [{ frame: 200 }] }, { cuts: [{ frame: 60, start: 61 }] },
    { track: { ...input.track, lines: [...input.track.lines, input.track.lines[0]] } }]) {
    const result = checkContinuity({ ...input, ...patch });
    assert.equal(result.ok, false);
    assert.ok(result.blocked.length);
  }
});

test('continuity-cut 删掉对白或镜内切点不能复用旧镜头的观察', () => {
  const input = edit();
  input.cuts.push({ frame: 122 });
  const reviews = observed(input);
  const previous = checkContinuity({ ...input, reviews });
  assert.equal(previous.ok, true);
  for (const [change, ids] of [
    [{ cuts: input.cuts.slice(0, 2) }, ['C']],
    [{ track: { ...input.track, lines: input.track.lines.slice(1) } }, ['A', 'B']],
  ]) {
    const result = checkContinuity({ ...input, reviews, previous, ...change });
    assert.equal(result.ok, false);
    assert.deepEqual(result.checks.filter(c => c.kind === 'shot' && c.status === 'pending').map(c => c.id), ids);
    assert.ok(result.affected.length);
  }
});

test('continuity-av 有对白镜头无音轨或只有起音，抽帧全对也不能代替连续视听', t => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const e = setupVisionEnv();
  t.after(e.cleanup);
  const { filmDir, env } = e;
  const path = join(filmDir, 'shots.json');
  const script = readJson(path);
  script.shots.find(s => s.id === 'S06').lines = [{ id: 'cue', speaker: '甲', visible: true }];
  writeFileSync(path, JSON.stringify(script));
  for (const [attempt, audioFreqHz] of [[1, null], [2, 440]]) {
    const params = { filmDir, env, shotId: 'S06', attempt };
    const video = generateSmoothClip(join(filmDir, 'shots', 'S06', 'video', attempt + '.mp4'),
      { frames: 120, audioFreqHz });
    const { report } = runProgramQc({ ...params, videoPath: video });
    assert.equal(report.checks.av.pass, attempt === 1 ? null : true);
    assert.equal(report.checks.dialogue.status, 'pending');
    assert.equal(report.auto_pass, false);
    assert.equal(report.pass, false);
    buildQcPack({ ...params, kind: 'video', video });
    const key = readJson(keyPath(e.libDir, 'synth-film', 'S06', attempt));
    const visionPath = join(e.root, 'answers.json');
    writeFileSync(visionPath, JSON.stringify(perfectVision(key)));
    recordVision({ ...params, visionPath, route: 'video-qc', verifierModel: 'review-a' });
    const final = recordVision({ ...params, visionPath, route: 'video-qc-b', verifierModel: 'review-b' }).report;
    assert.deepEqual(final.defects, []);
    assert.equal(final.result, 'needs_human');
    assert.ok(final.needs_human.includes('dialogue'));
  }
});

import { subjectWindows, compareSubjects } from '../scripts/lib/continuity.mjs';

test('隔场状态以事件为界，反射、遮挡、换装和闪回不改变后续因果', () => {
  const props = [{ subject:'灯' }];
  const rows = [
    { id:'a',start:0,end:240,props:[{subject:'灯',state:{star:true,side:'左',衣:'白',光:'暖'}}] },
    { id:'b',start:240,end:480,props,expected_events:[
      {frame:260,subject:'灯',state:{tear:5},reason:'刮破'},
      {frame:360,subject:'灯',state:{patch:'蓝'},reason:'贴补丁'}] },
    { id:'空镜',start:480,end:500 },
    { id:'回忆',start:500,end:520,props:[{subject:'灯',flashback:120}] },
    { id:'c',start:520,end:720,props,intentional:[{frame:520,subject:'灯',state:{衣:'黑'},reason:'批准换装'}] },
  ];
  const checks = subjectWindows(rows);
  assert.equal(checks.find(c => c.shot === '回忆').state.patch,undefined);
  const obs = checks.map(c => ({ ...c,visible:true,evidence:'特写' }));
  obs[0] = { ...obs[0],mirrored:true,state:{...obs[0].state,side:'右'} };
  assert.ok(compareSubjects(checks,obs).every(o => o.status === 'pass'));
  const last = obs.at(-1);
  assert.equal(last.state.衣,'黑');
  for (const [k,v] of Object.entries({patch:false,tear:2,side:'右',衣:'白',光:'冷'})) {
    const changed = [...obs.slice(0,-1),{...last,state:{...last.state,[k]:v}}];
    const failure = compareSubjects(checks,changed).find(c => c.status === 'fail');
    assert.deepEqual(failure.wrong,[k]);
    assert.equal(failure.frame,620);
  }
  last.visible = false;
  assert.equal(compareSubjects(checks,obs).at(-1).status,'waiting');
});
