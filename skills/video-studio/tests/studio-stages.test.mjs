import test from 'node:test';
import assert from 'node:assert/strict';
import { rollingCut } from '../scripts/lib/assemble.mjs';
import { checkPrivateCard, checkPrivateReply } from '../scripts/lib/deliver.mjs';
import { checkStudioContent } from '../scripts/lib/accept.mjs';
import { checkStudioArchive } from '../../build-accept/scripts/accept.mjs';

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
