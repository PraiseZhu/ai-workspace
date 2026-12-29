import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { createTempEnv } from './fixtures/helpers.mjs';
import { skipIfCiMissingFfmpeg } from './fixtures/qc/make-fixtures.mjs';
import { buildLegacyV8Fixture } from './fixtures/legacy-v8/build.mjs';
import { runStep } from './fixtures/legacy-v8/harness.mjs';
import { readShots, sha256File } from '../scripts/lib/film.mjs';
import { draftAction, readOrders } from '../scripts/lib/orders.mjs';
import { countPassthroughFrames, runFfmpegCommand } from '../scripts/lib/frames.mjs';

function success(result) {
  assert.equal(result.status, 0, result.error || result.stderr + result.stdout.slice(0, 600));
  return result.json;
}

test('SC1/2 登记旧稿后按制作段剪入动态片段，完整输出全片', t => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const tmp = createTempEnv('vs-candidate-');
  t.after(tmp.cleanup);
  const fx = buildLegacyV8Fixture(tmp.root);
  const { filmDir: dir, boardDir } = fx;
  const file = name => join(dir, name);
  const save = (name, data) => writeFileSync(file(name), JSON.stringify(data));
  const run = (...args) => runStep(fx, 'vs.mjs', [...args, '--film', dir, '--json'], { timeoutMs: 180000 });
  success(runStep(fx, 'vs.mjs', ['adopt', 'rebase', '--project', dir, '--character-map',
    fx.characterMapPath, '--board', boardDir, '--reason', '合成夹具更新', '--json']));
  const rows = readOrders(dir);
  const now = Date.now();
  const day = 86400000;
  for (const row of rows) {
    if (row.type === 'order') row.created_at = new Date(now - day).toISOString();
  }
  writeFileSync(file('orders.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  const clip = join(boardDir, 'board', 'preview.mp4');
  const sha256 = sha256File(clip);
  const entries = [];
  const items = [];
  const receipts = [];
  const fps = 24;
  const shots = readShots(dir);
  const timeline = shots.map(s => {
    const { id: shot, version, segment } = s;
    const local = s.mode === 'C';
    const row = rows.findLast(r => r.shot === shot && (local
      ? r.type === 'render' && r.step === 'render' : r.type === 'collect' && r.step === 'video'));
    const media = row.files[0];
    const draft = { message_id: row.platform_order_id ?? row.order_id, source_draft: media.path,
      expires_utc: new Date(now + 5 * day).toISOString() };
    items.push({ shot, mivo_drafts: local ? [] : [draft] });
    entries.push({ shot, prod_segment: segment, card_segment: '1', card: sha256.slice(0, 12),
      cut_file: media.path, cut_sha256: media.sha256, ...(local ? { kind: 'local' } : {
        order_id: row.order_id, platform_draft_id: draft.message_id,
        source_draft: media.path, expires_utc: draft.expires_utc }) });
    const frames = local ? row.frame_count : 121;
    receipts.push({ shot, version, orderId: local ? undefined : row.order_id, frames,
      cuts: [0, frames], sha256: media.sha256, usage: 'candidate', verified: true });
    return { id: shot, version, segment, fps, start: Math.round(s.start_sec * fps),
      end: Math.round(s.end_sec * fps), dependsOn: [], cues: [] };
  });
  assert.equal(timeline.length, 43);
  const video = file(entries[0].cut_file);
  const { frameCount, probe } = countPassthroughFrames(video);
  assert.deepEqual([frameCount, probe.video.fps, probe.audio_tracks], [121, 24, 0]);
  assert.ok(Math.abs(probe.duration_sec - 121 / 24) < 0.001);
  const hashes = runFfmpegCommand('ffmpeg', ['-v', 'error', '-i', video, '-map', '0:v:0', '-f', 'framemd5', '-'])
    .stdout.split('\n').filter(line => /^0,/.test(line)).map(line => line.split(',').at(-1));
  assert.equal(hashes.length, 121);
  assert.ok(new Set(hashes).size > 1);
  const frames = timeline.at(-1).end;
  const path = 'ambience.wav';
  runFfmpegCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i',
    'sine=r=48000:d=' + frames / fps, file(path)]);
  save('candidate.json', { usage: 'candidate', version: shots[0].version, fps, frames,
    width: 160, height: 90, timeline, receipts, requiredTracks: ['ambience'],
    tracks: [{ kind: 'ambience', path, sha256: sha256File(file(path)) }] });
  const candidate = () => run('assemble', '--candidate', 'candidate.json', '--min-free-bytes', '1');
  const missing = candidate();
  assert.equal(missing.status, 1, missing.stderr + missing.stdout);
  assert.match(missing.stderr + missing.stdout, /缺当前分段的同版草稿订单/);
  save('map.json', { entries });
  save('manifest.json', { cards: [{ segment: '1', sha256, video: relative(dir, clip),
    shots: items.map(i => i.shot), items }] });
  success(run('order', 'legacy-map', '--map', file('map.json'), '--manifest', file('manifest.json')));
  const manifest = file('manifest.json');
  draftAction(dir, 'legacy-preview', { manifest, 'manifest-sha': sha256File(manifest) });
  success(run('assemble', '--board', boardDir, '--segment', '1', '--min-free-bytes', '1'));
  const { card } = readOrders(dir).findLast(r => r.type === 'preview' && r.segment === '1');
  const plan = JSON.parse(readFileSync(file('candidate.json')));
  plan.receipts[0].card = card;
  save('candidate.json', plan);
  const result = success(candidate());
  assert.equal(result.complete, true);
  assert.equal(result.frames, 7902);
  const edl = JSON.parse(readFileSync(join(dir, 'candidates', result.edl)));
  assert.deepEqual(edl.filter(c => !c.orderId.startsWith('render:')).map(c => [c.shot, c.segment, c.orderId, c.path]),
    entries.filter(e => e.order_id).map(e => [e.shot, e.prod_segment, e.order_id, e.cut_file]));
  draftAction(dir, 'reply', { reply: { role: 'user', segment: '1', card, message_id: 'redo',
    decision: '要改', redo: [entries[0].shot] } });
  // 同名数字旧卡的历史通过记录不能覆盖制作段要求重做的回复。
  const oldCard = sha256.slice(0, 12);
  draftAction(dir, 'reply', { reply: { role: 'user', segment: '1', card: oldCard,
    message_id: 'historical', decision: '通过', text: oldCard + ' 通过' } });
  const rejected = candidate();
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr + rejected.stdout, /该稿待改/);

  // 同段另一镜旧单过期，不能挡住只含返工新稿的滚剪，也不能混入完整候选。
  const updated = readOrders(dir);
  updated.find(r => r.type === 'order' && r.order_id === entries[1].order_id).created_at =
    new Date(now - 15 * day).toISOString();
  const first = entries[0];
  updated.push({ type: 'order', order_id: 'redo-1', phase: 'draft', step: 'video', segment: '1',
    shot: first.shot, version: receipts[0].version, created_at: new Date().toISOString() },
  { type: 'collect', order_id: 'redo-1', shot: first.shot, files: [{ path: first.cut_file, sha256: first.cut_sha256 }] });
  writeFileSync(file('orders.jsonl'), updated.map(r => JSON.stringify(r)).join('\n') + '\n');
  plan.receipts = [{ ...receipts[0], orderId: 'redo-1' }];
  save('candidate.json', plan);
  assert.equal(success(candidate()).parts.length, 1);
  plan.receipts.push(receipts[1]);
  save('candidate.json', plan);
  const expired = candidate();
  assert.equal(expired.status, 2);
  assert.match(expired.stderr + expired.stdout, /草稿过期/);
});
