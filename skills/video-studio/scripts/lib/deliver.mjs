import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { sha256File } from './film.mjs';
import { runFfmpegCommand } from './frames.mjs';
import { readOrders } from './audit.mjs';

export function destination(messages, user) {
  const last = messages.findLast(m => m.role === 'user');
  assert(user && last?.sender === user && last.private === true && last.device &&
    ['phone','mac','windows'].includes(last.platform), '无法确认本人最近的输入设备，停止送达');
  return {device:last.device, platform:last.platform, user};
}

export function confirmation(preview, video, images) {
  assert(preview.card && preview.segment && images.length && video);
  return {sender:'video-lead', video, images, title:'第 ' + preview.segment + ' 段',
    buttons:['通过','要改'].map(label => ({label,send:label + ' 第' + preview.segment + '段 ' + preview.card}))};
}

export function prepare(dir, {messages, user, segment, final}) {
  const target = destination(messages, user);
  const preview = final || readOrders(dir).findLast(r => r.type === 'preview' && r.segment === segment);
  const original = resolve(dir, preview.video);
  assert.equal(sha256File(original), preview.sha256);
  const images = (preview.images ?? []).map(i => {
    const path = resolve(dir, i.file);
    assert.equal(sha256File(path), i.sha256);
    return path;
  });
  const folder = resolve(dir, '.previews');
  mkdirSync(folder,{recursive:true});
  const video = resolve(folder, preview.sha256 + '.mobile.mp4');
  runFfmpegCommand('ffmpeg', ['-v','error','-y','-i',original,'-vf','scale=640:640:force_original_aspect_ratio=decrease:force_divisible_by=2',
    '-c:v','libx264','-crf','28','-c:a','aac','-movflags','+faststart',video]);
  return {target, video, sha256:sha256File(video),
    ...(target.platform !== 'phone' ? {original, original_sha256:preview.sha256} : {}),
    card:final ? {sender:'BUILD',video,title:'最终成片',buttons:['通过','要改'].map(label =>
      ({label,send:label + ' 成片 ' + preview.sha256}))} : confirmation(preview,video,images)};
}

export function verifyDelivery(plan, receipt) {
  const {device,user} = plan.target;
  const present = value => typeof value === 'string' && value.trim().length > 0;
  assert([device,user,plan.sha256].every(present), '送达计划缺设备、用户或校验码');
  if (plan.target.platform !== 'phone')
    assert(present(plan.original) && present(plan.original_sha256), '电脑送达须核验原片');
  if (receipt?.ok !== true) return {ok:false, reason:receipt?.reason || '设备无法连接',
    fallback:'仅在本人当前私聊内播放压缩版，原片待原设备重连后校验', video:plan.video};
  assert(receipt.device === device && receipt.user === user && receipt.sha256 === plan.sha256 &&
    (!plan.original || receipt.original_sha256 === plan.original_sha256), '收件人、设备或校验码不符');
  return {ok:true};
}
