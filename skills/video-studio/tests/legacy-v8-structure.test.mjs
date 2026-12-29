import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mapPerformanceCuts } from '../scripts/lib/performance-plan.mjs';
import { createTempEnv } from './fixtures/helpers.mjs';
import { buildLegacyV8Fixture } from './fixtures/legacy-v8/build.mjs';
import { runStep } from './fixtures/legacy-v8/harness.mjs';

const read = (dir, file) => JSON.parse(readFileSync(join(dir, file)));

function rebased(t) {
  const { root, cleanup } = createTempEnv();
  t.after(cleanup);
  const fx = buildLegacyV8Fixture(root);
  const { filmDir, boardDir, characterMapPath } = fx;
  const original = read(filmDir, 'shots.json').shots;
  const run = (...args) => runStep(fx, 'vs.mjs', [...args, '--json']);
  const result = run('adopt', 'rebase', '--project', filmDir, '--character-map', characterMapPath,
    '--board', boardDir, '--reason', '迁入结构回归');
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const approved = read(boardDir, 'approved.json');
  const segments = new Map(approved.segments.data.flatMap((g, i) => g.ids.map(id => [id, String(i + 1)])));
  return { run, filmDir, original, approved, segments, shots: read(filmDir, 'shots.json').shots, film: read(filmDir, 'film.json') };
}

test('迁入后按制作段编号，逐镜沿用定稿秒数与顺序', t => {
  const { run, filmDir, original, approved, segments, shots, film } = rebased(t);
  assert.equal(shots.length, 43);
  assert.equal(new Set(segments.values()).size, 20);
  assert.deepEqual(shots.map(s => s.id), approved.script.data.shots.map(s => s.id));
  assert.deepEqual(shots.slice(0, -1).map(s => s.duration_sec),
    approved.script.data.shots.slice(0, -1).map(s => s.seconds));
  const last = shots.at(-1);
  assert.equal(last.duration_sec, original.at(-1).duration_sec);
  assert.equal(last.duration_sec, 9.985011);
  assert.equal(last.end_sec, approved.segments.data.at(-1).end_sec);
  const result = run('validate', '--film', filmDir);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(result.json.total_duration_sec, film.duration_sec);
  for (const s of shots) assert.equal(s.segment, segments.get(s.id), s.id);
});

test('候选粗剪逐镜保留跨段整句的连续时码，错段报镜号和字段', t => {
  const { run, filmDir, approved, segments, shots, film: { fps } } = rebased(t);
  const version = shots[0].version;
  const frame = sec => Math.round(sec * fps);
  const timeline = shots.map(s => {
    const start = frame(s.start_sec), end = frame(s.end_sec);
    const cues = approved.dialogue.data.filter(d => d.shots.includes(s.id)).map(d => ({
      id: String(d.cue), speaker: d.speaker, text: d.text,
      start: Math.max(start, frame(d.start_sec)), end: Math.min(end, frame(d.end_sec)),
    }));
    return { id: s.id, segment: segments.get(s.id), start, end, version, fps, cues, dependsOn: [] };
  });
  const plan = { usage: 'candidate', width: 160, height: 90, version, fps, timeline, frames: timeline.at(-1).end, receipts: [] };
  function assemble() {
    writeFileSync(join(filmDir, 'plan.json'), JSON.stringify(plan));
    return run('assemble', '--film', filmDir, '--candidate', 'plan.json', '--min-free-bytes', '1');
  }
  const result = assemble();
  assert.equal(result.status, 0, result.stderr + result.stdout);
  // 使用候选剪辑实际的切片映射，把模拟收片后的输出和整句定稿逐一对照。
  const saved = timeline.flatMap(s => mapPerformanceCuts(s, {
    verified: true, shot: s.id, version, orderId: 'synthetic-' + s.id, sha256: 'a'.repeat(64),
    frames: s.end - s.start, cuts: [0, s.end - s.start],
  }));
  assert.equal(saved.flatMap(s => s.cues).length, 84);
  let across = 0;
  for (const d of approved.dialogue.data) {
    const slices = saved.flatMap(s => s.cues.filter(c => c.id === String(d.cue)).map(c => ({ ...c, shot: s.shot })));
    assert.deepEqual(slices.map(c => c.shot), d.shots);
    if (new Set(d.shots.map(id => segments.get(id))).size > 1) across++;
    let cursor = frame(d.start_sec);
    for (const c of slices) {
      assert.equal(c.start, cursor);
      assert.equal(c.text, d.text);
      assert.equal(c.speaker, d.speaker);
      cursor = c.end;
    }
    assert.equal(cursor, frame(d.end_sec));
  }
  assert.equal(across, 6);
  const current = read(filmDir, 'candidates/current.json');
  assert.equal(current.gaps.length, 43);
  timeline[2].segment = '99';
  const bad = assemble();
  assert.equal(bad.status, 2);
  assert.deepEqual(read(filmDir, 'candidates/current.json'), current);
  assert.match(bad.stderr + bad.stdout, /S03.*segment/);
});
