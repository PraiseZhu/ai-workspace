import { rejectQuarantined } from './quarantine.mjs';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { resolveStateDir, VsError } from './paths.mjs';
import { checkedDirectory, checkedFile } from './assets.mjs';
import { sha256File } from './film.mjs';
import { runFfmpegCommand } from './frames.mjs';
import { readOrders } from './audit.mjs';
import { isFilmWidePreview, registerFilmPreview } from './orders.mjs';
import { collectFilmLikenessObservations, collectFilmProgramPromptObservations } from './qc-vision.mjs';
import { buildRoughCut } from './candidate-cut.mjs';

const present = value => typeof value === 'string' && value.trim().length > 0;
const SHA256_RE = /^[a-f0-9]{64}$/i;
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
  if (card.scope === 'film' && Array.isArray(card.segments) && card.segments.length) {
    const summary = card.segments.map(s =>
      `第 ${s.segment} 段（${(s.shots ?? []).join('、')}）指纹：${s.sha256}`).join('\n');
    create('segments', 'text', {text:summary}, 'card');
  }
  if (images.length) {
    create('references', 'row', {columns:2, mobileColumns:1, gap:8}, 'card');
    images.forEach((src, i) => create('image-' + i, 'image', {src, alt:card.title + ' 参考图 ' + (i + 1)}, 'references'));
  }
  if (card.scope === 'film' && card.buttons.length > 2) {
    create('actions', 'row', {columns:2, mobileColumns:2, gap:8}, 'card');
    card.buttons.slice(0, 2).forEach(({label, send}, i) => create('button-' + i, 'button', {label, send}, 'actions'));
    create('redo-segments', 'row', {columns:2, mobileColumns:2, gap:8}, 'card');
    card.buttons.slice(2).forEach(({label, send}, i) => create('redo-button-' + i, 'button', {label, send}, 'redo-segments'));
  } else {
    create('actions', 'row', {columns:2, mobileColumns:2, gap:8}, 'card');
    card.buttons.forEach(({label, send}, i) => create('button-' + i, 'button', {label, send}, 'actions'));
  }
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

export function filmConfirmation(preview, video, images = [], media, observations = []) {
  requireDelivery(
    present(preview?.card) &&
      preview.scope === 'film' &&
      Array.isArray(preview.segments) &&
      preview.segments.length > 0 &&
      preview.segments.every(s => present(s?.segment) && SHA256_RE.test(String(s?.sha256 || ''))) &&
      Array.isArray(images) &&
      Array.isArray(observations) &&
      present(video),
    '全片确认卡不完整',
  );
  const segments = preview.segments.map(s => ({
    segment: String(s.segment).trim(),
    shots: Array.isArray(s.shots) ? [...s.shots] : [],
    drafts: Array.isArray(s.drafts) ? [...s.drafts] : [],
    sha256: String(s.sha256).toLowerCase(),
  }));
  const title = segments.length === 1
    ? `第 ${segments[0].segment} 段再确认`
    : `全片 480P 粗剪确认（共 ${segments.length} 段）`;
  const buttons = [
    { label: '通过', send: `通过 全片 ${preview.card}` },
    { label: '要改', send: `要改 全片 ${preview.card} 段号：` },
    ...segments.map(s => ({
      label: `要改 第${s.segment}段`,
      send: `要改 第${s.segment}段 ${preview.card}`,
    })),
  ];
  return withUi({
    sender: 'video-lead',
    scope: 'film',
    card: preview.card,
    video,
    ...(images.length ? { images } : {}),
    ...(observations.length ? { observations } : {}),
    segments,
    title,
    buttons,
  }, media);
}

export function prepare(dir, input, env = process.env) {
  const {messages, user, segment, final, film_wide, scope} = input ?? {};
  const isFilmWide = Boolean(film_wide || scope === 'film' || segment === 'all');
  requireDelivery(!(final && isFilmWide), '不能同时准备最终成片卡和全片粗剪卡');
  if (!final) checkedFile(dir, 'orders.jsonl');
  const target = destination(messages, user);
  let preview;
  let reusedCandidate;
  if (isFilmWide) {
    const fwOpts = film_wide && typeof film_wide === 'object' && !Array.isArray(film_wide) ? film_wide : {};
    const requestedCard = present(input.card) ? input.card.trim() : (present(fwOpts.card) ? fwOpts.card.trim() : null);
    const shouldBuild = input.build !== false && fwOpts.build !== false;
    if (requestedCard) {
      preview = readOrders(dir).findLast(r => isFilmWidePreview(r) && r.card === requestedCard);
    } else if (!shouldBuild) {
      preview = readOrders(dir).findLast(isFilmWidePreview);
    } else {
      const segments = input.segments ?? fwOpts.segments;
      const candidate = input.candidate ?? fwOpts.candidate;
      const imagesSpec = input.images ?? fwOpts.images;
      const force = Boolean(input.force ?? fwOpts.force);
      const shouldRegister = input.register !== false && fwOpts.register !== false;
      const rough = buildRoughCut(dir, { segments, candidate });
      reusedCandidate = rough.reused_candidate;
      if (shouldRegister) {
        preview = registerFilmPreview(dir, { ...rough, ...(imagesSpec ? { images: imagesSpec } : {}), force }).preview;
      } else {
        preview = {
          type: 'preview',
          scope: 'film',
          card: rough.sha256.slice(0, 16),
          segment: 'all',
          ...rough,
          images: Array.isArray(imagesSpec) ? imagesSpec : [],
        };
      }
    }
    requireDelivery(Boolean(preview && isFilmWidePreview(preview) && Array.isArray(preview.images ?? [])), '全片确认卡不存在或格式错误');
  } else {
    preview = final || readOrders(dir).findLast(r => r.type === 'preview' && r.scope !== 'film' && r.segment === segment);
    requireDelivery(preview && Array.isArray(preview.images ?? []), '预览不存在或格式错误');
  }
  const original = checkedFile(dir, preview.video);
  requireDelivery(sha256File(original) === preview.sha256, '视频校验失败');
  const orders = (preview.images?.length || isFilmWide) ? readOrders(dir) : [];
  const observations = [];
  if (isFilmWide) {
    const options = {
      checkSource: sha => rejectQuarantined(orders, sha),
      shots: (preview.segments ?? []).flatMap(s => (Array.isArray(s?.shots) ? s.shots : [])),
    };
    observations.push(...collectFilmLikenessObservations(dir, options), ...collectFilmProgramPromptObservations(dir, options));
  }
  const images = (preview.images ?? []).map(i => {
    const path = checkedFile(dir, i?.file);
    requireDelivery(sha256File(path) === i.sha256, '图片校验失败');
    rejectQuarantined(orders, i.sha256);
    return path;
  });
  for (const obs of observations) {
    requireDelivery(Array.isArray(obs.crops) && obs.crops.length > 0, `观察项 ${obs.shot}（${obs.item}）缺少放大裁图`);
    for (const crop of obs.crops) {
      const path = checkedFile(dir, crop?.path);
      requireDelivery(sha256File(path) === crop.sha256, `观察项放大裁图校验失败：${crop?.path}`);
      rejectQuarantined(orders, crop.sha256);
      if (!images.includes(path)) images.push(path);
    }
  }
  const folder = checkedDirectory(join(resolveStateDir({ env }), '.previews'), true);
  const output = mkdtempSync(join(folder, 'mobile-'));
  const name = preview.sha256 + '.mobile.mp4';
  const video = checkedFile(output, name, { optional: true });
  runFfmpegCommand('ffmpeg', ['-v','error','-n','-i',original,'-vf','scale=640:640:force_original_aspect_ratio=decrease:force_divisible_by=2',
    '-c:v','libx264','-crf','28','-c:a','aac','-movflags','+faststart',video]);
  const card = final
    ? withUi({sender:'BUILD', video, title:'最终成片', buttons:['通过','要改'].map(label =>
      ({label, send:label + ' 成片 ' + preview.sha256}))}, input.media)
    : isFilmWide
      ? filmConfirmation(preview, video, images, input.media, observations)
      : confirmation(preview, video, images, input.media);
  return {
    target,
    ...(isFilmWide ? { scope: 'film', card_id: preview.card, segments: card.segments } : {}),
    ...(isFilmWide && observations.length ? { observations } : {}),
    ...(reusedCandidate !== undefined ? { reused_candidate: reusedCandidate } : {}),
    video,
    sha256:sha256File(checkedFile(output, name)),
    ...(target.platform !== 'phone' ? {original, original_sha256:preview.sha256} : {}),
    card,
    cindy_ui:card.cindy_ui,
  };
}

export function verifyDelivery(plan, receipt) {
  requireDelivery(['phone','mac','windows'].includes(plan?.target?.platform), '送达计划缺设备类型');
  const {device,user} = plan.target;
  requireDelivery([device,user,plan.sha256].every(present), '送达计划缺设备、用户或校验码');
  if (plan.target.platform !== 'phone')
    requireDelivery(present(plan.original) && present(plan.original_sha256), '电脑送达须核验原片');
  const isFilmWide = plan.scope === 'film' || plan.card?.scope === 'film';
  if (isFilmWide) {
    const planCardId = plan.card_id ?? plan.card?.card;
    const planSegments = plan.segments ?? plan.card?.segments;
    requireDelivery(
      present(planCardId) &&
        Array.isArray(planSegments) &&
        planSegments.length > 0 &&
        planSegments.every(s => present(s?.segment) && SHA256_RE.test(String(s?.sha256 || ''))),
      '全片确认卡送达计划缺卡号或分段指纹',
    );
  }
  if (receipt?.ok !== true) return {ok:false, reason:receipt?.reason || '设备无法连接',
    fallback:'仅在本人当前私聊内播放压缩版，原片待原设备重连后校验', video:plan.video};
  requireDelivery(receipt.device === device && receipt.user === user && receipt.sha256 === plan.sha256 &&
    (!plan.original || receipt.original_sha256 === plan.original_sha256), '收件人、设备或校验码不符');
  if (isFilmWide) {
    const planCardId = plan.card_id ?? plan.card?.card;
    const planSegments = plan.segments ?? plan.card?.segments;
    if (receipt.card !== undefined) {
      requireDelivery(receipt.card === planCardId, '全片确认卡号不符');
    }
    if (receipt.segments !== undefined) {
      requireDelivery(
        Array.isArray(receipt.segments) &&
          receipt.segments.length === planSegments.length &&
          planSegments.every((s, idx) =>
            receipt.segments[idx]?.segment === s.segment &&
            String(receipt.segments[idx]?.sha256 || '').toLowerCase() === String(s.sha256).toLowerCase(),
          ),
        '全片确认卡分段指纹不符',
      );
    }
  }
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
