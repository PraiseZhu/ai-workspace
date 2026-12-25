import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { resolveStateDir, VsError } from './paths.mjs';
import { checkedDirectory, checkedFile } from './assets.mjs';
import { sha256File } from './film.mjs';
import { runFfmpegCommand } from './frames.mjs';
import { readOrders } from './audit.mjs';

const present = value => typeof value === 'string' && value.trim().length > 0;
function requireDelivery(ok, message) {
  if (!ok) throw new VsError(2, 'INVALID_DELIVERY', message);
}

export function destination(messages, user) {
  requireDelivery(Array.isArray(messages), '缺少消息记录');
  const last = messages.findLast(m => m?.role === 'user');
  requireDelivery(present(user) && last?.sender === user && last.private === true && present(last.device) &&
    ['phone','mac','windows'].includes(last.platform), '无法确认本人最近的输入设备，停止送达');
  return {device:last.device, platform:last.platform, user};
}

export function renderCindyUi(card, media = {}) {
  requireDelivery(media && typeof media === 'object' && !Array.isArray(media), '媒体映射格式错误');
  const {video = card.video, images = card.images ?? []} = media;
  const validSource = src => present(src) && !/^data:/i.test(src.trim());
  requireDelivery(validSource(video) && Array.isArray(images) && images.length === (card.images?.length ?? 0) &&
    [ ...images ].every(validSource), '媒体地址无效或参考图数量不符');

  const lines = ['```cindy-ui'];
  function create(id, kind, props, parent) {
    const seq = lines.length;
    lines.push(JSON.stringify({...(seq === 1 ? {version:1} : {}), seq, op:'create', id, kind, parent, props}));
  }
  create('card', 'stack', {gap:12});
  create('title', 'heading', {text:card.title}, 'card');
  create('video', 'video', {src:video, alt:card.title, caption:card.title}, 'card');
  if (images.length) {
    create('references', 'row', {columns:2, mobileColumns:1, gap:8}, 'card');
    images.forEach((src, i) => create('image-' + i, 'image', {src, alt:card.title + ' 参考图 ' + (i + 1)}, 'references'));
  }
  create('actions', 'row', {columns:2, mobileColumns:2, gap:8}, 'card');
  card.buttons.forEach(({label, send}, i) => create('button-' + i, 'button', {label, send}, 'actions'));
  return [...lines, '```'].join('\n');
}

function withUi(card, media) {
  return {...card, cindy_ui:renderCindyUi(card, media)};
}

export function confirmation(preview, video, images, media) {
  requireDelivery(present(preview?.card) && present(preview.segment) && Array.isArray(images) && images.length && video, '确认卡不完整');
  return withUi({sender:'video-lead', video, images, title:'第 ' + preview.segment + ' 段',
    buttons:['通过','要改'].map(label => ({label,send:label + ' 第' + preview.segment + '段 ' + preview.card}))}, media);
}

export function prepare(dir, input, env = process.env) {
  const {messages, user, segment, final} = input ?? {};
  if (!final) checkedFile(dir, 'orders.jsonl');
  const target = destination(messages, user);
  const preview = final || readOrders(dir).findLast(r => r.type === 'preview' && r.segment === segment);
  requireDelivery(preview && Array.isArray(preview.images ?? []), '预览不存在或格式错误');
  const original = checkedFile(dir, preview.video);
  requireDelivery(sha256File(original) === preview.sha256, '视频校验失败');
  const images = (preview.images ?? []).map(i => {
    const path = checkedFile(dir, i?.file);
    requireDelivery(sha256File(path) === i.sha256, '图片校验失败');
    return path;
  });
  const folder = checkedDirectory(join(resolveStateDir({ env }), '.previews'), true);
  const output = mkdtempSync(join(folder, 'mobile-'));
  const name = preview.sha256 + '.mobile.mp4';
  const video = checkedFile(output, name, { optional: true });
  runFfmpegCommand('ffmpeg', ['-v','error','-n','-i',original,'-vf','scale=640:640:force_original_aspect_ratio=decrease:force_divisible_by=2',
    '-c:v','libx264','-crf','28','-c:a','aac','-movflags','+faststart',video]);
  const card = final
    ? withUi({sender:'BUILD', video, title:'最终成片', buttons:['通过','要改'].map(label =>
      ({label, send:label + ' 成片 ' + preview.sha256}))}, input.media)
    : confirmation(preview, video, images, input.media);
  return {target, video, sha256:sha256File(checkedFile(output, name)),
    ...(target.platform !== 'phone' ? {original, original_sha256:preview.sha256} : {}),
    card, cindy_ui:card.cindy_ui};
}

export function verifyDelivery(plan, receipt) {
  requireDelivery(['phone','mac','windows'].includes(plan?.target?.platform), '送达计划缺设备类型');
  const {device,user} = plan.target;
  requireDelivery([device,user,plan.sha256].every(present), '送达计划缺设备、用户或校验码');
  if (plan.target.platform !== 'phone')
    requireDelivery(present(plan.original) && present(plan.original_sha256), '电脑送达须核验原片');
  if (receipt?.ok !== true) return {ok:false, reason:receipt?.reason || '设备无法连接',
    fallback:'仅在本人当前私聊内播放压缩版，原片待原设备重连后校验', video:plan.video};
  requireDelivery(receipt.device === device && receipt.user === user && receipt.sha256 === plan.sha256 &&
    (!plan.original || receipt.original_sha256 === plan.original_sha256), '收件人、设备或校验码不符');
  return {ok:true};
}

// 私有引用只在本人最近的设备上核对。送达与回复分开，未回复仍可显示送达状态。
export function checkPrivateCard({ messages, owner, version, segment, sha256, ref, after, now }, card) {
  const target = destination(messages, owner);
  requireDelivery(present(card?.id) && card.segment === segment && card.version === version &&
    card.sha256 === sha256 && card.ref === ref && card.private === true &&
    card.user === owner && card.device === target.device && card.platform === target.platform &&
    card.sender === (segment === 'final' ? 'BUILD' : 'video-lead') &&
    Number.isSafeInteger(card.at) && card.at >= after && card.at <= now &&
    card.ok === true, segment + ' 私有卡版本、设备或送达回执不符');
}

export function checkPrivateReply(card, reply, now) {
  requireDelivery(reply?.role === 'user' && reply.type === 'reply' && reply.sender === card.user &&
    reply.private === true && reply.device === card.device && reply.card === card.id &&
    reply.segment === card.segment && reply.version === card.version && reply.sha256 === card.sha256 &&
    present(reply.message_id) && reply.decision === '通过' &&
    Number.isSafeInteger(reply.at) && reply.at >= card.at && reply.at <= now,
    card.segment + ' 等待本人对当前卡的明确确认');
}
