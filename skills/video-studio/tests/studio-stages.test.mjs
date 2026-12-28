import test from 'node:test';
import assert from 'node:assert/strict';
import { rollingCut } from '../scripts/lib/assemble.mjs';
import { checkPrivateCard, checkPrivateReply } from '../scripts/lib/deliver.mjs';
import { checkStudioContent, decodeMix, nextStudioVersion, listG3CoverageFiles } from '../scripts/lib/accept.mjs';
import { checkStudioArchive } from '../../build-accept/scripts/accept.mjs';

import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { createTempEnv } from './fixtures/helpers.mjs';
import { makeAcceptReadyFilm, md5Of, signGate } from './fixtures/accept/make-film.mjs';
import { skipIfCiMissingFfmpeg } from './fixtures/qc/make-fixtures.mjs';
import { sha256File, sha256Json } from '../scripts/lib/film.mjs';
import { recordIntent } from '../scripts/lib/intent.mjs';

test('私有剪辑保留帧坐标，拒绝非连续段号和帧数不符的片段', () => {
  const timeline = ['1', '1', '2'].map((segment, index) => ({
    id: 's' + index, segment, start: index * 12, end: (index + 1) * 12,
    dependsOn: index === 1 ? ['s0'] : [], audio: 'mix',
  }));
  const clip = { playable: true, frames: 12, audio: 'mix' };
  const result = rollingCut(timeline, { s0: { ...clip, frames: 11 }, s1: clip, s2: clip }, 24,
    (_, id) => ({ ref: id }));
  assert.deepEqual(result.timeline, [{ id: 's2', segment: '2', start: 24, end: 36, audio: 'mix', ref: 's2' }]);
  assert.equal(result.seconds, 0.5);
  assert.equal(result.blocked.length, 2);
  timeline[1].segment = '2';
  timeline[2].segment = '1';
  assert.throws(() => rollingCut(timeline, {}, 24, assert.fail), /不连续/);
});

test('内容终检无需未来送达记录，送达不代替回复，归档重新核字节数', () => {
  const sha256 = 'a'.repeat(64);
  const device = { private: true, device: 'mock', platform: 'phone' };
  const ctx = { owner: 'author', version: 1, ref: 'media', sha256, bytes: 50, now: 20, after: 1,
    messages: [{ ...device, sender: 'author', role: 'user' }], segment: 'final', edit: 'b'.repeat(64) };
  const verdict = { role: 'BUILD', result: 'pass', edit: ctx.edit, sha256, version: 1, usage: 'delivery', at: 2 };
  checkStudioContent(verdict, ctx);
  assert.throws(() => checkStudioContent({ ...verdict, usage: 'candidate' }, ctx), /终检/);
  const card = { ...device, id: 'card', user: 'author', sender: 'BUILD', version: 1,
    segment: 'final', at: 3, ref: 'media', sha256, ok: true };
  checkPrivateCard(ctx, card);
  assert.throws(() => checkPrivateReply(card, null, 20), /本人/);
  const stored = { owner: 'author', private: true, ref: 'media', location: 'cloud', sha256, bytes: 50 };
  const archive = { ...stored, readback: { ...stored }, message: 'yes', version: 1, at: 10 };
  const approved = { ...ctx, message: 'yes', after: 9 };
  checkStudioArchive(archive, approved);
  archive.readback.bytes = 49;
  assert.throws(() => checkStudioArchive(archive, approved), /归档/);
});

test('送达缺卡、归档缺记录或缺回读不能由内容终检代替', () => {
  const ctx = { owner: 'a', version: 1, messages: [{ private: true, sender: 'a', role: 'user', device: 'mock', platform: 'phone' }] };
  assert.throws(() => checkPrivateCard(ctx, null), /送达/);
  assert.throws(() => checkStudioArchive(null, ctx), /归档/);
  const stored = { ...ctx, private: true, location: 'cloud', version: 1, message: 'ok', at: 3,
    sha256: 'a'.repeat(64), ref: 'ref', bytes: 10 };
  assert.throws(() => checkStudioArchive(stored, { ...stored, after: 2, now: 4 }), /归档/);
});

test('原 11 项终验独立解码母版与压缩件，逐版签批后反证', t => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const tmp = createTempEnv('vs-decoded-');
  t.after(() => tmp.cleanup());
  const { filmDir, signing, env, runVs } = makeAcceptReadyFilm(tmp.root, tmp.env, { signG3: false });
  const master = 'edit/master.mov', delivery = 'edit/delivery.mp4';
  const abs = path => join(filmDir, path);
  function render(path, audio) {
    execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=size=64x64:rate=24',
      ...(audio ? ['-f', 'lavfi', '-i', 'sine=frequency=440', '-c:a', audio] : ['-an']),
      '-t', '1', '-c:v', 'mpeg4', abs(path)]);
  }
  render(master, 'pcm_s16le');
  render(delivery, 'aac');
  const report = abs('qc/S06/v2/report.json');
  const qc = JSON.parse(readFileSync(report));
  qc.inputs[0].sha256 = sha256File(abs(master));
  writeFileSync(report, JSON.stringify(qc));
  recordIntent(filmDir, 'add', { id: 'a', quote: '保留片尾', message: 'm1' });
  recordIntent(filmDir, 'answer', { id: 'a', status: '已做', evidence: master });
  const edit = { schema: 2, fps: 24, clips: [{ shot: 'S06', file: 'clip.mov' }], audio_track: 'score.wav' };
  const mixes = { [master]: decodeMix(abs(master)), [delivery]: decodeMix(abs(delivery)) };
  assert.notEqual(mixes[master], mixes[delivery]);

  function verify(change = () => {}) {
    const version = nextStudioVersion(filmDir);
    const studio = {};
    for (const path of [master, delivery]) studio[path] = { role: 'BUILD', usage: 'delivery', result: 'pass',
      at: Date.now(), version, edit: sha256Json(edit), sha256: sha256File(abs(path)), mix: mixes[path] };
    const edl = { ...edit, studio };
    change(edl);
    writeFileSync(abs('edit/edl.json'), JSON.stringify(edl));
    signGate(signing, filmDir, 'g3', listG3CoverageFiles(filmDir));
    assert.equal(nextStudioVersion(filmDir), version + 1);
    const run = runVs(['accept', '--film', filmDir, '--sessions-closed', '--json'], env);
    const result = JSON.parse(run.stdout);
    assert.equal(run.status, result.exit_code);
    assert.equal(result.items.length, 11);
    assert.equal(result.items[0].status, 'pass', JSON.stringify(result.items[0]));
    return result;
  }
  const pending = verify();
  assert.equal(pending.items[9].status, 'not_ready', JSON.stringify(pending.items[9]));
  assert.notEqual(pending.verdict, 'pass');
  function archive(path, id) {
    const cloud = runVs(['cloud', 'record', '--film', filmDir, '--file', path,
      '--drive-id', 'fake-drive-id-' + id, '--md5', md5Of(abs(path))], env);
    assert.equal(cloud.status, 0, cloud.stderr);
  }
  archive(delivery, 1);
  const good = verify();
  assert.equal(good.verdict, 'pass', JSON.stringify(good.items));
  assert.equal(good.items[7].fingerprints.master.mix, mixes[master]);
  assert.equal(good.items[7].fingerprints.delivery[0].mix, mixes[delivery]);
  const old = verify(e => { e.schema = 1; delete e.studio; });
  assert.equal(old.verdict, 'pass');
  assert.equal(old.items[7].fingerprints.master.mix, undefined);
  for (const change of [
    e => { delete e.studio; },
    e => { e.studio[delivery].mix = mixes[master]; },
    e => { e.studio[master].version--; },
    e => { e.studio[delivery].sha256 = e.studio[master].sha256; },
    e => { e.fps = 25; },
  ]) assert.deepEqual(verify(change).failed, [8]);
  // 附件也签批和归档，避免其他项失败掩盖第 8 项漏检。
  mkdirSync(abs('delivery'), { recursive: true });
  writeFileSync(abs('delivery/notes.txt'), '对白说明');
  writeFileSync(abs('delivery/sub.srt'), '1\n00:00:00,000 --> 00:00:00,900\n早上好\n');
  function gif(path, frames) {
    execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=24',
      '-frames:v', String(frames), abs(path)]);
  }
  gif('delivery/poster.gif', 1);
  // 64×64 黑色单帧，ffmpeg -f lavfi -i color=size=64x64 -frames:v 1 -c:v libsvtav1。
  // 固定样本让没有 AV1 编码器的环境也能测试与 MP4 共用容器的静态图。
  writeFileSync(abs('delivery/poster.avif'), Buffer.from(
    'AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUIAAAD5bWV0YQAAAAAAAAAvaGRscgAAAAAAAAAAcGljdAAA' +
    'AAAAAAAAAAAAAFBpY3R1cmVIYW5kbGVyAAAAAA5waXRtAAAAAAABAAAAHmlsb2MAAAAARAAAAQABAAAAAQAAASEA' +
    'AAAdAAAAKGlpbmYAAAAAAAEAAAAaaW5mZQIAAAAAAQAAYXYwMUNvbG9yAAAAAGppcHJwAAAAS2lwY28AAAAUaXNw' +
    'ZQAAAAAAAABAAAAAQAAAABBwaXhpAAAAAAMICAgAAAAMYXYxQ4EADAAAAAATY29scm5jbHgAAgACAAIAAAAAF2lw' +
    'bWEAAAAAAAAAAQABBAECgwQAAAAlbWRhdAoKAAAAAq//iV8gCDIPEACsAgUUIIEAAAMk/8yA', 'base64'));
  assert.equal(verify().items[7].status, 'pass');
  archive('delivery/notes.txt', 2);
  archive('delivery/sub.srt', 3);
  archive('delivery/poster.gif', 5);
  archive('delivery/poster.avif', 6);
  assert.equal(verify().verdict, 'pass');

  const extra = 'delivery/final.ts';
  render(extra, 'aac');
  const extraMix = decodeMix(abs(extra));
  const legacy = verify(e => { delete e.schema; delete e.studio; });
  assert.equal(legacy.items[7].status, 'pass');
  archive(extra, 4);
  assert.deepEqual(verify().failed, [8], '无同版记录的 TS 必须阻断终验');
  const withExtra = mix => verify(e => {
    e.studio[extra] = { ...e.studio[delivery], sha256: sha256File(abs(extra)), mix };
  });
  assert.deepEqual(withExtra(mixes[master]).failed, [8]);
  const complete = withExtra(extraMix);
  assert.equal(complete.verdict, 'pass');
  assert.equal(complete.items[7].fingerprints.delivery.find(f => f.path === extra).mix, extraMix);
  gif('delivery/motion.gif', 2);
  assert.match(withExtra(extraMix).items[7].detail, /混音轨/);
  unlinkSync(abs('delivery/motion.gif'));
  const short = 'delivery/one.mp4';
  execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=size=64x64',
    '-frames:v', '1', '-c:v', 'mpeg4', abs(short)]);
  assert.match(withExtra(extraMix).items[7].detail, /混音轨/);
  unlinkSync(abs(short));
  render(delivery, null);
  assert.match(withExtra(extraMix).items[7].detail, /混音轨/);
});
