// 子 14（PraiseZhu/ai-workspace#341）：短镜头带来路裁帧、按实出时长记账。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { computeBudgetUsage } from '../scripts/lib/budget.mjs';
import { sha256File } from '../scripts/lib/film.mjs';
import { countPassthroughFrames } from '../scripts/lib/frames.mjs';
import { appendOrderRecord, collectOrder, matchesResolutionTier, readOrders } from '../scripts/lib/orders.mjs';
import { billedVideoSec, budgetUsage } from '../scripts/lib/reconcile-rules.mjs';
import { FIXTURES_DIR, createTempEnv, runVs, writeSyntheticPng } from './fixtures/helpers.mjs';
import { skipIfCiMissingFfmpeg } from './fixtures/qc/make-fixtures.mjs';

const CONTRACT_FRAMES = 50;

function makeClip(path, frames, { fps = 24, size = '320x180', color = 'gray', withAudio = false } = {}) {
  mkdirSync(join(path, '..'), { recursive: true });
  const args = ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=c=${color}:size=${size}:rate=${fps}`];
  if (withAudio) args.push('-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000');
  args.push('-frames:v', String(frames), '-c:v', 'libx264', '-pix_fmt', 'yuv420p');
  if (withAudio) args.push('-c:a', 'aac', '-shortest');
  args.push(path);
  const res = spawnSync('ffmpeg', args, { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  return path;
}

// 片子：S06 契约 50 帧（2.0833 秒 × 24fps），一张视频单 v-1 请求 3 秒、交回 97 帧（4.04 秒）
function setupFilm(root, { withAudio = false, clip: makeTheClip = true, draft = false } = {}) {
  const filmDir = join(root, 'film');
  cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });
  const shotsPath = join(filmDir, 'shots.json');
  const shotsDoc = JSON.parse(readFileSync(shotsPath, 'utf8'));
  const list = Array.isArray(shotsDoc) ? shotsDoc : shotsDoc.shots;
  list.find((s) => s.id === 'S06').duration_sec = draft ? 10 : CONTRACT_FRAMES / 24;
  writeFileSync(shotsPath, JSON.stringify(shotsDoc, null, 2));
  writeFileSync(join(filmDir, 'orders.jsonl'), '', 'utf8');

  const kf = writeSyntheticPng(join(filmDir, 'shots', 'S06', 'v1', 'kf_4k.png'), 3840, 2160, '4k');
  appendOrderRecord(filmDir, { type: 'import', source: 'import', import_source: 'flow', shot: 'S06', version: 1, step: 'upscale_4k', credits: 0, files: [{ path: 'shots/S06/v1/kf_4k.png', sha256: sha256File(kf) }] });
  appendOrderRecord(filmDir, {
    type: 'order',
    order_id: 'v-1',
    service: 'mivo',
    shot: 'S06',
    version: 1,
    step: 'video',
    input_sha: sha256File(kf),
    maker_model: 'm',
    video_model: 'seedance-2.5',
    duration_sec: draft ? 10 : 3,
    ...(draft ? { phase: 'draft', resolution: '480p' } : {}),
    dedupe_key: `S06|1|video|${sha256File(kf)}`,
    created_at: new Date().toISOString(),
  });
  const clip = makeTheClip ? makeClip(join(filmDir, 'shots', 'S06', 'v1', 'clip.mp4'), 97, { withAudio }) : null;
  return { filmDir, kf, clip };
}

function collect(filmDir, env, files) {
  const res = runVs(['order', 'collect', '--film', filmDir, '--order', 'v-1', '--files', files, '--json'], env);
  assert.equal(res.status, 0, res.stdout || res.stderr);
  return JSON.parse(res.stdout).record;
}

function trim(filmDir, env, extra = []) {
  return runVs(['order', 'trim', '--film', filmDir, '--order', 'v-1', '--json', ...extra], env);
}

test('SC3 已用秒数按请求与实出取大：order add 余额检查与对账同一口径，旧回执按请求时长（不依赖 ffmpeg）', () => {
  // 请求 3 秒、实出 4.04 秒时已用秒数为 4.04
  const order = { type: 'order', order_id: 'x', step: 'video', duration_sec: 3 };
  const receipt = { type: 'collect', source: 'collect', order_id: 'x', actual_duration_sec: 4.04 };
  assert.equal(billedVideoSec(order, receipt), 4.04);
  assert.equal(computeBudgetUsage([order, receipt]).video_sec, 4.04);
  assert.equal(budgetUsage({ orders: [order, receipt], approvals: { decisions: [] } }).used.video_sec, 4.04);
  // 实出比请求短：仍按请求计，余额不会因改口径变多
  const shortReceipt = { ...receipt, actual_duration_sec: 2.5 };
  assert.equal(computeBudgetUsage([order, shortReceipt]).video_sec, 3);
  assert.equal(budgetUsage({ orders: [order, shortReceipt], approvals: { decisions: [] } }).used.video_sec, 3);
  // 旧回执没有实出时长：按请求时长
  const oldReceipt = { type: 'collect', source: 'collect', order_id: 'x' };
  assert.equal(computeBudgetUsage([order, oldReceipt]).video_sec, 3);
  assert.equal(budgetUsage({ orders: [order, oldReceipt], approvals: { decisions: [] } }).used.video_sec, 3);
  // 在途未收取：按请求时长
  assert.equal(computeBudgetUsage([order]).video_sec, 3);
  // 裁出的派生片段（source trim）不算新单、不改已用
  const trimRec = { type: 'trim', source: 'trim', order_id: 'x', step: 'trim', credits: 0, files: [] };
  assert.deepEqual(computeBudgetUsage([order, receipt, trimRec]), { images: 0, videos: 1, video_sec: 4.04 });
  assert.deepEqual(budgetUsage({ orders: [order, receipt, trimRec], approvals: { decisions: [] } }).used, { images: 0, videos: 1, video_sec: 4.04 });
});

test('SC3 视频单回执解码登记实出时长（97 帧 24fps → 4.0417 秒），余额按它扣', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const tmp = createTempEnv('vs-trim-sc3-');
  try {
    const fx = setupFilm(tmp.root);
    const rec = collect(fx.filmDir, tmp.env, fx.clip);
    assert.equal(rec.actual_frames, 97);
    assert.equal(rec.actual_duration_sec, Number((97 / 24).toFixed(4)));
    assert.equal(rec.actual_files.length, 1);
    const orders = readOrders(fx.filmDir);
    assert.equal(computeBudgetUsage(orders).video_sec, Number((97 / 24).toFixed(4)));
    assert.equal(budgetUsage({ orders, approvals: { decisions: [] } }).used.video_sec, Number((97 / 24).toFixed(4)));
  } finally {
    tmp.cleanup();
  }
});

test('SC3 视频单回执的片段解码不了：拒绝登记，不回退成按请求时长', () => {
  const tmp = createTempEnv('vs-trim-sc3b-');
  try {
    const fx = setupFilm(tmp.root, { clip: false });
    const bogus = join(fx.filmDir, 'shots', 'S06', 'v1', 'bogus.mp4');
    writeFileSync(bogus, 'not a video');
    const res = runVs(['order', 'collect', '--film', fx.filmDir, '--order', 'v-1', '--files', bogus, '--json'], tmp.env);
    assert.equal(res.status, 2, res.stdout);
    assert.equal(JSON.parse(res.stdout).code, 'ACTUAL_DURATION_UNREADABLE');
    assert.equal(readOrders(fx.filmDir).filter((o) => o.type === 'collect').length, 0);
  } finally {
    tmp.cleanup();
  }
});

test('SC1 短镜头带来路裁帧：裁出正好契约帧数，记在原视频单下；qc-program spec 通过；audit 追到原视频单', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const tmp = createTempEnv('vs-trim-sc1-');
  try {
    const fx = setupFilm(tmp.root, { withAudio: true });
    collect(fx.filmDir, tmp.env, fx.clip);
    const srcSha = sha256File(fx.clip);

    // 原片段直接跑 qc-program：多 47 帧，spec 不过（门禁不放松）
    const rawQc = runVs(['qc-program', '--film', fx.filmDir, '--shot', 'S06', '--video', fx.clip, '--out', join(tmp.root, 'raw.json'), '--json'], tmp.env);
    assert.equal(rawQc.status, 2);
    assert.equal(JSON.parse(rawQc.stdout).checks.spec.pass, false);

    const res = trim(fx.filmDir, tmp.env, ['--start', '0', '--end', '49']);
    assert.equal(res.status, 0, res.stdout || res.stderr);
    const out = JSON.parse(res.stdout);
    const rec = out.record;
    assert.equal(rec.type, 'trim');
    assert.equal(rec.source, 'trim');
    assert.equal(rec.order_id, 'v-1');
    assert.equal(rec.shot, 'S06');
    assert.equal(rec.input_sha, srcSha);
    assert.equal(rec.credits, 0);
    assert.deepEqual(
      { from_order: rec.trim.from_order, source_sha256: rec.trim.source_sha256, start: rec.trim.start_frame, end: rec.trim.end_frame, frames: rec.trim.frames, source_frames: rec.trim.source_frames },
      { from_order: 'v-1', source_sha256: srcSha, start: 0, end: 49, frames: 50, source_frames: 97 },
    );
    const derived = join(fx.filmDir, rec.files[0].path);
    assert.equal(rec.files[0].path, 'shots/S06/v1/clip.trim-f0-f49.mp4');
    assert.equal(countPassthroughFrames(derived).frameCount, CONTRACT_FRAMES);
    assert.equal(sha256File(derived), rec.files[0].sha256);
    // 原片段不动
    assert.equal(sha256File(fx.clip), srcSha);
    // 派生片段不算新的一张单：已用视频件数、秒数不变
    assert.equal(computeBudgetUsage(readOrders(fx.filmDir)).videos, 1);

    // 同单同区间重跑：不重复登记
    const again = trim(fx.filmDir, tmp.env, ['--start', '0', '--end', '49']);
    assert.equal(again.status, 0, again.stdout);
    assert.equal(JSON.parse(again.stdout).already_trimmed, true);
    assert.equal(readOrders(fx.filmDir).filter((o) => o.type === 'trim').length, 1);

    // 程序初筛：spec 通过，program.json 记来路
    const qc = runVs(['qc-program', '--film', fx.filmDir, '--shot', 'S06', '--video', derived, '--json'], tmp.env);
    const qcOut = JSON.parse(qc.stdout);
    assert.equal(qcOut.checks.spec.pass, true, qc.stdout);
    assert.equal(qcOut.checks.spec.actual_frames, 50);
    assert.equal(qcOut.checks.spec.expected_frames, 50);
    assert.deepEqual(qcOut.input.trimmed_from, { order_id: 'v-1', source_file: 'shots/S06/v1/clip.mp4', source_sha256: srcSha, start_frame: 0, end_frame: 49 });

    // 来路审计：派生片段 → 原片段（视频单 v-1）→ 关键帧
    const trace = runVs(['audit', '--film', fx.filmDir, '--sha', derived, '--json'], tmp.env);
    assert.equal(trace.status, 0, trace.stdout);
    const chain = JSON.parse(trace.stdout).chain;
    assert.deepEqual(chain.map((n) => n.step), ['upscale_4k', 'video', 'trim']);
    assert.equal(chain[2].order_id, 'v-1');
    assert.equal(chain[1].order_id, 'v-1');
    assert.equal(chain[1].sha256, srcSha);
    assert.equal(chain[2].trim.start_frame, 0);
    const scan = runVs(['audit', '--film', fx.filmDir, '--json'], tmp.env);
    assert.equal(scan.status, 0, scan.stdout);
    assert.ok(JSON.parse(scan.stdout).traced.some((t) => t.path === rec.files[0].path && t.source === 'trim'));

    // 合成：assemble 接受派生片段；原片段多 47 帧仍以 SPEC_FRAME_COUNT 拒绝
    const music = join(fx.filmDir, 'audio', 'music.wav');
    mkdirSync(join(fx.filmDir, 'audio'), { recursive: true });
    assert.equal(spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=48000:duration=3', music]).status, 0);
    mkdirSync(join(fx.filmDir, 'edit'), { recursive: true });
    const edl = (file) => JSON.stringify({ fps: 24, resolution: '320x180', audio_track: 'audio/music.wav', clips: [{ shot: 'S06', file }] });
    writeFileSync(join(fx.filmDir, 'edit', 'edl.json'), edl(rec.files[0].path));
    const asm = runVs(['assemble', '--film', fx.filmDir, '--master-only', '--json'], tmp.env);
    assert.equal(asm.status, 0, asm.stdout || asm.stderr);
    assert.equal(JSON.parse(asm.stdout).master.frames, 50);
    writeFileSync(join(fx.filmDir, 'edit', 'edl-raw.json'), edl('shots/S06/v1/clip.mp4'));
    const asmRaw = runVs(['assemble', '--film', fx.filmDir, '--edl', join(fx.filmDir, 'edit', 'edl-raw.json'), '--master', join(fx.filmDir, 'edit', 'raw.mov'), '--master-only', '--json'], tmp.env);
    assert.equal(asmRaw.status, 2);
    assert.equal(JSON.parse(asmRaw.stdout).code, 'SPEC_FRAME_COUNT');
  } finally {
    tmp.cleanup();
  }
});

test('SC1 手工 import 的片段行为不变：裁帧入口不收，来路仍是 import', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const tmp = createTempEnv('vs-trim-import-');
  try {
    const fx = setupFilm(tmp.root);
    collect(fx.filmDir, tmp.env, fx.clip);
    const manual = makeClip(join(fx.filmDir, 'shots', 'S06', 'v2', 'manual.mp4'), CONTRACT_FRAMES, { color: 'white' });
    const imp = runVs(['import', '--film', fx.filmDir, '--shot', 'S06', '--file', manual, '--source', 'manual', '--json'], tmp.env);
    assert.equal(imp.status, 0, imp.stdout || imp.stderr);
    const res = trim(fx.filmDir, tmp.env, ['--file', manual]);
    assert.equal(res.status, 3);
    assert.equal(JSON.parse(res.stdout).code, 'NOT_ORDER_OUTPUT');
    const trace = runVs(['audit', '--film', fx.filmDir, '--sha', manual, '--json'], tmp.env);
    assert.deepEqual(JSON.parse(trace.stdout).chain.map((n) => n.source), ['import']);
  } finally {
    tmp.cleanup();
  }
});

test('SC2 裁帧不放松：帧数不等于契约、越界、原片段 sha256 不符、不是本镜视频单产物都拒绝，原片段不变', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const tmp = createTempEnv('vs-trim-sc2-');
  try {
    const fx = setupFilm(tmp.root);
    collect(fx.filmDir, tmp.env, fx.clip);
    const srcSha = sha256File(fx.clip);
    const before = readOrders(fx.filmDir).length;
    const expectReject = (extra, code, exit = 3) => {
      const res = trim(fx.filmDir, tmp.env, extra);
      assert.equal(res.status, exit, `${code}: ${res.stdout}${res.stderr}`);
      assert.equal(JSON.parse(res.stdout).code, code);
      assert.equal(sha256File(fx.clip), srcSha);
      assert.equal(readOrders(fx.filmDir).length, before);
    };

    // 裁出帧数不等于契约（51 帧、49 帧）
    expectReject(['--start', '0', '--end', '50'], 'TRIM_FRAME_COUNT');
    expectReject(['--start', '1', '--end', '49'], 'TRIM_FRAME_COUNT');
    // 起点或终点越界
    expectReject(['--start', '60', '--end', '109'], 'TRIM_OUT_OF_RANGE');
    expectReject(['--start', '50'], 'TRIM_OUT_OF_RANGE');
    expectReject(['--start', '-1', '--end', '48'], 'TRIM_OUT_OF_RANGE');
    expectReject(['--start', '10', '--end', '5'], 'TRIM_OUT_OF_RANGE');
    // 不是这一镜视频单的产物：别的文件、别的镜头号
    const stray = makeClip(join(fx.filmDir, 'shots', 'S06', 'v1', 'stray.mp4'), 97, { color: 'blue' });
    expectReject(['--file', stray], 'NOT_ORDER_OUTPUT');
    expectReject(['--shot', 'S07'], 'NOT_SHOT_ORDER');
    // 不是视频单
    appendOrderRecord(fx.filmDir, { type: 'order', order_id: 'img-1', shot: 'S06', version: 1, step: 'gen', maker_model: 'm' });
    const notVideo = runVs(['order', 'trim', '--film', fx.filmDir, '--order', 'img-1', '--json'], tmp.env);
    assert.equal(notVideo.status, 3);
    assert.equal(JSON.parse(notVideo.stdout).code, 'NOT_VIDEO_ORDER');
    // 输出不覆盖已有文件、不写到 shots/ 以外
    const occupied = join(fx.filmDir, 'shots', 'S06', 'v1', 'clip.trim-f0-f49.mp4');
    writeFileSync(occupied, 'occupied');
    const before2 = readOrders(fx.filmDir).length;
    const occ = trim(fx.filmDir, tmp.env);
    assert.equal(occ.status, 3);
    assert.equal(JSON.parse(occ.stdout).code, 'OUTPUT_EXISTS');
    assert.equal(readFileSync(occupied, 'utf8'), 'occupied');
    const outside = trim(fx.filmDir, tmp.env, ['--out', join(fx.filmDir, 'edit', 'x.mp4')]);
    assert.equal(outside.status, 3);
    assert.equal(JSON.parse(outside.stdout).code, 'TRIM_OUT_PATH');
    assert.equal(existsSync(join(fx.filmDir, 'edit', 'x.mp4')), false);
    assert.equal(readOrders(fx.filmDir).length, before2);

    // 原片段 sha256 与回执不符（交回后被改过）：拒绝
    writeFileSync(occupied, '');
    const tampered = makeClip(join(tmp.root, 'tampered.mp4'), 97, { color: 'red' });
    cpSync(tampered, fx.clip);
    const res = trim(fx.filmDir, tmp.env, ['--out', 'shots/S06/v1/other.mp4']);
    assert.equal(res.status, 3, res.stdout);
    assert.equal(JSON.parse(res.stdout).code, 'SOURCE_SHA_MISMATCH');
    assert.equal(existsSync(join(fx.filmDir, 'shots', 'S06', 'v1', 'other.mp4')), false);
    assert.equal(readOrders(fx.filmDir).filter((o) => o.type === 'trim').length, 0);
  } finally {
    tmp.cleanup();
  }
});

// #291 SC2 的用法：已登记、已送过关卡 2 的样片，裁到契约帧数后再验。裁帧不动原片段和已签批准等既有文件，
// 派生片段验完后 gate status --gate g2 的 samples 认新报告。
test('样片裁帧后重验：既有文件一个不动，视频验片包默认取派生片段，gate status g2 的 samples 认新报告', async (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const { setupVisionEnv, perfectVision, keyPath, readJson } = await import('./fixtures/vision/make-vision.mjs');
  const { readdirSync, statSync } = await import('node:fs');
  const { relative } = await import('node:path');
  const e = setupVisionEnv('vs-trim-g2-');
  try {
    const shotsPath = join(e.filmDir, 'shots.json');
    const shotsDoc = JSON.parse(readFileSync(shotsPath, 'utf8'));
    (Array.isArray(shotsDoc) ? shotsDoc : shotsDoc.shots).find((s) => s.id === 'S06').duration_sec = CONTRACT_FRAMES / 24;
    writeFileSync(shotsPath, JSON.stringify(shotsDoc, null, 2));
    appendOrderRecord(e.filmDir, { type: 'order', order_id: 'v-1', shot: 'S06', version: 1, step: 'video', input_sha: e.keyframeSha, maker_model: 'm', video_model: 'seedance-2.5', duration_sec: 3 });
    const clip = makeClip(join(e.filmDir, 'shots', 'S06', 'v1', 'clip.mp4'), 97);
    collect(e.filmDir, e.env, clip);
    // 已签批准与旧验片结论（内容随意，只核对裁帧后逐字节不变）
    mkdirSync(join(e.filmDir, 'approvals'), { recursive: true });
    writeFileSync(join(e.filmDir, 'approvals', 'g2-v1.json'), JSON.stringify({ gate: 'g2', version: 1, decision: 'pass', signature: 'x' }));
    mkdirSync(join(e.filmDir, 'qc', 'S06', 'v1'), { recursive: true });
    writeFileSync(join(e.filmDir, 'qc', 'S06', 'v1', 'report.json'), JSON.stringify({ schema: 1, shot: 'S06', attempt: 1, kind: 'video', result: 'fail', defects: [{ type: 'spec', source: 'program' }] }));

    const snapshot = () => {
      const out = new Map();
      const walk = (d) => {
        for (const n of readdirSync(d)) {
          const p = join(d, n);
          if (statSync(p).isDirectory()) walk(p);
          else out.set(relative(e.filmDir, p), sha256File(p));
        }
      };
      walk(e.filmDir);
      return out;
    };
    const before = snapshot();
    const res = trim(e.filmDir, e.env, ['--start', '0']);
    assert.equal(res.status, 0, res.stdout || res.stderr);
    const derivedRel = JSON.parse(res.stdout).record.files[0].path;
    const after = snapshot();
    for (const [rel, sha] of before) {
      if (rel === 'orders.jsonl') continue; // 只追加一行
      assert.equal(after.get(rel), sha, `裁帧改动了既有文件：${rel}`);
    }
    assert.deepEqual([...after.keys()].filter((k) => !before.has(k)), [derivedRel]);
    const ordersBefore = readFileSync(join(e.filmDir, 'orders.jsonl'), 'utf8').split('\n').filter(Boolean);
    assert.equal(ordersBefore.at(-1).includes('"type":"trim"'), true);

    // 第 2 次验片：程序检查 + 样片验片包（不给 --video，默认取最新的派生片段）
    const prog = runVs(['qc-program', '--film', e.filmDir, '--shot', 'S06', '--attempt', '2', '--video', join(e.filmDir, derivedRel), '--json'], e.env);
    assert.equal(JSON.parse(prog.stdout).checks.spec.pass, true, prog.stdout);
    const pack = runVs(['qc', 'pack', '--film', e.filmDir, '--shot', 'S06', '--attempt', '2', '--kind', 'video', '--stage', 'sample', '--json'], e.env);
    assert.equal(pack.status, 0, pack.stdout || pack.stderr);
    const key = readJson(keyPath(e.libDir, 'synth-film', 'S06', 2));
    assert.equal(key.inputs[0].file, derivedRel);
    assert.equal(key.stage, 'sample');

    const trusted = { kind: 'vision', status: 'trusted', by_route: { 'video-qc': { status: 'trusted', model_readback: 'claude-opus-5-5' }, 'video-qc-b': { status: 'trusted', model_readback: 'gemini-4-neon' } } };
    writeFileSync(join(e.libDir, 'data', 'trust.json'), JSON.stringify({ schema: 1, suites: { hands: trusted, 'likeness-synth-series': trusted, motion: { kind: 'program', status: 'trusted' } } }));
    for (const [model, route] of [['claude-opus-5-5', 'video-qc'], ['gemini-4-neon', 'video-qc-b']]) {
      const p = join(e.root, `v-${route}.json`);
      writeFileSync(p, JSON.stringify(perfectVision(key)));
      const r = runVs(['qc', 'record', '--film', e.filmDir, '--shot', 'S06', '--attempt', '2', '--vision', p, '--verifier-model', model, '--route', route, '--json'], e.env);
      assert.equal(r.status, 0, r.stdout || r.stderr);
    }
    const report = readJson(join(e.filmDir, 'qc', 'S06', 'v2', 'report.json'));
    assert.deepEqual(report.inputs[0].lineage, ['gen', 'video', 'trim']);
    assert.equal(report.stage, 'sample');

    const status = runVs(['gate', 'status', '--film', e.filmDir, '--gate', 'g2', '--json'], e.env);
    const s06 = JSON.parse(status.stdout).request.samples.find((s) => s.shot === 'S06');
    assert.equal(s06.attempt, 2);
    assert.equal(s06.report, 'qc/S06/v2/report.json');
    assert.equal(s06.qc, report.result);
    assert.equal(s06.evidence_missing, 0);
  } finally {
    e.cleanup();
  }
});

// SC8：派工没登记只查进行中的对象
test('SC8 computeDue 的 worker_unregistered：已收货、已失败的单和已定稿的镜头不报；还没收货的单、还没定稿的镜头照报', async () => {
  const { computeDue } = await import('../scripts/lib/reconcile-rules.mjs');
  const OPTS = { at: '2026-12-18T12:00:00.000Z', directorDevice: 'dev-local', buildSession: 'sess-build' };
  const t0 = '2026-12-18T10:00:00.000Z';
  const passReport = (shot, extra = {}) => ({ shot, attempt: 1, kind: 'video', result: 'pass', recorded_at: t0, at: t0, ...extra });
  const film = {
    codename: 'unit',
    status: 'active',
    director_session: 'sess-director',
    workers: [],
    approvals: { requests: [], decisions: [] },
    master: null,
    acceptance: { requests: [], results: [] },
    disk_free_gb: 500,
    shots: [
      { id: 'S01', owner: 'shot-done' }, // 最新视频验片 pass：已定稿
      { id: 'S02', owner: 'shot-open' }, // 没有验片
      { id: 'S03', owner: 'shot-candidate' }, // 候选版只过单路：还没定稿
    ],
    orders: [
      { type: 'order', order_id: 'o-collected', shot: 'S09', step: 'gen', owner: 'order-collected', created_at: t0 },
      { type: 'collect', source: 'collect', order_id: 'o-collected', shot: 'S09', step: 'gen', files: [], collected_at: t0 },
      { type: 'order', order_id: 'o-failed', shot: 'S09', step: 'gen', owner: 'order-failed', created_at: t0 },
      { type: 'fail', order_id: 'o-failed', shot: 'S09', step: 'gen', reason: 'x', failed_at: t0 },
      { type: 'order', order_id: 'o-open', shot: 'S09', step: 'gen', owner: 'order-open', created_at: t0 },
    ],
    qc: [passReport('S01'), passReport('S03', { final_review_required: true })],
  };
  const pick = (f) => computeDue({ films: [f] }, OPTS).due.filter((a) => a.rule === 'worker_unregistered').map((a) => a.subject);
  assert.deepEqual(pick(film), ['order-open', 'shot-candidate', 'shot-open']);
  // 同一个 owner 既有历史单又有进行中的单：只列进行中的
  const mixed = { ...film, orders: [...film.orders, { type: 'order', order_id: 'o-open-2', shot: 'S09', step: 'gen', owner: 'order-collected', created_at: t0 }] };
  const due = computeDue({ films: [mixed] }, OPTS).due.filter((a) => a.rule === 'worker_unregistered');
  assert.deepEqual(due.find((a) => a.subject === 'order-collected').details.orders, ['o-open-2']);
});

for (const [fps, frames] of [[24,120],[30,121]]) {
  test('升档按帧核验 ±1 帧通过、±2 帧拒绝，帧率 ' + fps, t => {
    if (skipIfCiMissingFfmpeg(t)) return;
    const tmp = createTempEnv('upgrade-frames-');
    t.after(() => tmp.cleanup());
    const {filmDir} = setupFilm(tmp.root,{clip:false});
    appendOrderRecord(filmDir, {type:'collect', order_id:'d', actual_frames:frames,
      actual_duration_sec:Number((frames / fps).toFixed(4)), actual_files:[{fps,frames}]});
    for (const delta of [-2,2,-1,1]) {
      const orderId = 'up-' + delta;
      appendOrderRecord(filmDir, {type:'order',order_id:orderId,step:'video',phase:'upgrade',
        shot:'S06',version:1,resolution:'1080p',draft_id:'d'});
      const file = makeClip(join(filmDir,orderId+'.mp4'),frames+delta,{fps,size:'1080x1080'});
      const receive = () => collectOrder(filmDir,{orderId,files:[file]});
      if (Math.abs(delta) === 2) assert.throws(receive,/升档时长偏差超过一帧/);
      else assert.equal(receive().record.actual_frames, frames+delta);
    }
  });
}

for (const step of ['video', 'image']) {
  test('升档缺草稿或实测帧率时拒收 ' + step, t => {
    if (skipIfCiMissingFfmpeg(t)) return;
    const tmp = createTempEnv('upgrade-missing-');
    t.after(() => tmp.cleanup());
    const { filmDir } = setupFilm(tmp.root, { clip: false });
    if (step === 'image') appendOrderRecord(filmDir, { type: 'collect', order_id: 'd' });
    appendOrderRecord(filmDir, { type: 'order', order_id: 'up', step, phase: 'upgrade',
      shot: 'S06', version: 1, resolution: '180p', draft_id: 'd' });
    const file = makeClip(join(filmDir, 'up.mp4'), 4);
    assert.throws(() => collectOrder(filmDir, { orderId: 'up', files: [file] }),
      { name: 'VsError', exitCode: 2, ruleCode: 'INVALID_ORDER' });
  });
}

test('判档覆盖横竖屏、方形、超宽画幅与跨档拒收', () => {
  for (const [tier, accepted, rejected] of [
    ['480p', [[856,478], [496,864], [640,640], [992,432]], [[1280,720], [960,960], [1920,1080], [1920,480]]],
    ['1080p', [[1920,1072], [1928,1076], [1080,1920], [1440,1440], [2208,944]], [[1280,720], [960,960], [856,478]]],
    ['180p', [[320,180]], []],
  ]) {
    for (const [width, height] of [...accepted, ...rejected]) {
      const expected = accepted.some(([w,h]) => w === width && h === height);
      assert.equal(matchesResolutionTier({ width, height }, tier), expected, width + '×' + height + ' → ' + tier);
    }
  }
});

test('判档包含 5% 和 3:1 边界，拒绝无效宽高和无效档位', () => {
  const matches = (width, height) => matchesResolutionTier({ width, height }, '480p');
  assert.equal(matches(1368, 456), true);
  assert.equal(matches(1369, 456), false);
  assert.equal(matches(1200, 455), false);
  assert.equal(matches(672, 640), true);
  assert.equal(matches(673, 640), false);
  for (const bad of [0, -1, NaN, Infinity, '480', undefined]) {
    assert.equal(matches(bad, 480), false);
    assert.equal(matches(480, bad), false);
  }
  for (const tier of ['0p', '-480p', '480.5p', '480', undefined]) {
    assert.equal(matchesResolutionTier({ width: 856, height: 480 }, tier), false);
  }
});

test('裁帧后按原始回执 241 帧核对升档，242 帧通过、243 帧拒收', t => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const tmp = createTempEnv('trim-upgrade-');
  t.after(() => tmp.cleanup());
  const { filmDir } = setupFilm(tmp.root, { clip: false, draft: true });
  const file = makeClip(join(filmDir, 'shots/S06/v1/clip.mp4'), 241, { size: '856x478' });
  assert.equal(collect(filmDir, tmp.env, file).actual_frames, 241);
  const result = trim(filmDir, tmp.env, ['--start', '0', '--end', '239']);
  assert.equal(result.status, 0, result.stdout || result.stderr);
  const record = JSON.parse(result.stdout).record;
  assert.equal(record.trim.source_frames, 241);
  assert.equal(countPassthroughFrames(join(filmDir, record.files[0].path)).frameCount, 240);
  for (const frames of [241, 242, 243]) {
    const orderId = 'up-' + frames;
    appendOrderRecord(filmDir, { type: 'order', order_id: orderId, step: 'video', phase: 'upgrade',
      shot: 'S06', version: 1, resolution: '1080p', draft_id: 'v-1' });
    const clip = makeClip(join(filmDir, orderId + '.mp4'), frames, { size: '1920x1072' });
    const receive = () => collectOrder(filmDir, { orderId, files: [clip] });
    if (frames === 243) assert.throws(receive, /升档时长偏差超过一帧/);
    else assert.equal(receive().record.actual_frames, frames);
  }
});
