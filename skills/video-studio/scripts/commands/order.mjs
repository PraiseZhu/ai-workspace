import { readFileSync } from 'node:fs';
import {
  addOrder,
  listOrders,
  draftAction,
  checkBudgetLedger,
  collectOrder, recollectOrder, quarantineOrder,
  failOrder,
  legacyMapAction,
  trimOrderClip,
} from '../lib/orders.mjs';
import { EXIT_CODES, VsError, parseCliArgs, expandHome } from '../lib/paths.mjs';
import { storageOptionsFromFlags } from '../lib/storage-preflight.mjs';

export const summary = '管理付费下单：check / list / add / collect / quarantine / recollect / trim / fail / upgrade / remind / reply / legacy-preview / legacy-map（orders.jsonl 只追加）';
export const usage = [
  'vs.mjs order add|collect|reply|upgrade --film <隔离目录> --order <订单号> --remote <模拟回执.json> [--json]',
  'vs.mjs order list --film <目录> [--order <号>] [--shot <镜>] [--service <服务>] [--pending] [--json]',
  'vs.mjs order check --film <目录> --ledger mivo [--shot <镜号>] [--est <张数>] [--est-videos <段数>] [--est-sec <秒数>] [--json]',
  'vs.mjs order add --film <目录> --order <任务号> --shot <镜头号> --step <步骤> --maker-model <模型> [--segment <段号>] [--resolution 480p] [--defect <问题>] [--method <方法>] [--service <服务>] [--slot <帧位>] [--input-size <尺寸>] [--lip-sync] [--extend-video] [--audio-input] [--source-video <视频>] [--video-model <视频模型>] [--input <图>] [--last <图>] [--last-skip-reason <原因>] [--input-sha <sha>] [--ref <参考图> ...] [--refs <逗号分隔>] [--bible <设定卡>] [--duration <秒>] [--with-audio] [--edit-video] [--capability <通道>] [--route <通道>] [--version <N>] [--expect-min <分钟>] [--owner <会话>] [--supersedes <原单号>] [--json]',
  'vs.mjs order collect --film <目录> --order <任务号> [--last <图>] [--last-skip-reason <原因>] [--files <路径,…>] [--file <路径> ...] [--route <实际通道>] [--platform-id <平台单号>] [--receipt <回执.json>] [--cost <数>] [--json]',
  '  mj-web 必填 --actual-refs <片内路径或 SHA-256，逗号分隔，无则 none>，同时核对详情页参数文字和参考图标的无障碍标签（如仅标签显示 Edit Reference）',
  'vs.mjs order quarantine --film <目录> --order <单号> --reason <依据> --evidence <片内证据文件> [--sha <变体指纹>]... [--json]',
  'vs.mjs order recollect --film <目录> --order <原单号> --platform-order <平台任务号> --file <新图> ... --reason <原因> [--evidence <证据>] [--dry-run] [--json]',
  'vs.mjs order trim --film <目录> --order <视频单号> [--file <原片段>] [--shot <镜头号>] [--start <起始帧，默认 0>] [--end <结束帧，含>] [--out <shots/ 下输出路径>] [--json]',
  'vs.mjs order upgrade --film <目录> --draft <草稿单号> --order <升档单号> [--owner <会话>] [--json]',
  'vs.mjs order remind --film <目录> [--draft <草稿单号> | --order <升档单号>] [--json]',
  'vs.mjs order legacy-preview --film <目录> --manifest <清单.json> --manifest-sha <SHA-256> [--json]',
  'vs.mjs order legacy-map --film <目录> [--map <映射CSV或JSON>] [--manifest <原卡清单.json>] [--manifest-sha <SHA-256>] [--board-version <分镜版本>] [--check] [--json]',
  'vs.mjs order reply --film <目录> --reply <回复.json> [--json]',
  'vs.mjs order fail --film <目录> --order <任务号> --reason <原因> [--json]',
].join('\n');

function collectList(singleVal, multiVal) {
  const out = [];
  const pushSplit = (val) => {
    if (!val || val === true) return;
    for (const part of String(val).split(',')) {
      const trimmed = part.trim();
      if (trimmed) out.push(trimmed);
    }
  };
  if (Array.isArray(singleVal)) singleVal.forEach(pushSplit);
  else pushSplit(singleVal);
  if (Array.isArray(multiVal)) multiVal.forEach(pushSplit);
  else pushSplit(multiVal);
  return out;
}

export async function run(argv, ctx = {}) {
  const [sub, ...rest] = argv;
  if (!sub || sub === '--help' || sub === '-h') {
    process.stdout.write(`${usage}\n`);
    return EXIT_CODES.OK;
  }

  const { flags } = parseCliArgs(rest, {
    booleanFlags: ['dry-run', 'pending', 'json', 'help', 'check', 'with-audio', 'edit-video', 'lip-sync', 'extend-video', 'audio-input'],
    arrayFlags: [...(sub === 'quarantine' ? ['sha'] : []), 'ref', 'refs', 'file', 'files'],
  });
  if (flags.help) {
    process.stdout.write(`${usage}\n`);
    return EXIT_CODES.OK;
  }
  if (Object.entries(flags).some(([key, value]) => Array.isArray(value) && !(sub === 'quarantine' && key === 'sha') && !['ref','refs','file','files'].includes(key)))
    throw new VsError(2, 'INVALID_ORDER', '单值参数不能重复');
  if (!flags.film?.trim()) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'MISSING_FILM', `order ${sub} 需要提供 --film <目录>`);
  }

  const asJson = Boolean(flags.json || ctx.json);

  if (Object.hasOwn(flags, 'remote')) {
    if (!['add','collect','reply','upgrade'].includes(sub) ||
        Object.keys(flags).some(key => !['film','order','remote','json'].includes(key)))
      throw new VsError(2, 'INVALID_ORDER', '云端模式禁止传入本地素材或覆盖参数');
    let remote;
    try { remote = JSON.parse(readFileSync(expandHome(flags.remote, ctx.env), 'utf8')); }
    catch { throw new VsError(2, 'INVALID_RECEIPT', '需要有效的云端回执 JSON'); }
    const dir = expandHome(flags.film, ctx.env);
    const params = { orderId:flags.order, remote };
    const result = ['reply','upgrade'].includes(sub) ? draftAction(dir, sub, { order:flags.order, remote }) :
      (sub === 'add' ? addOrder : collectOrder)(dir, params);
    console.log(JSON.stringify(result));
    return result.ok ? EXIT_CODES.OK : EXIT_CODES.CHECK_FAILED;
  }

  if (sub === 'legacy-map') {
    const allowed = ['film', 'json', 'help', 'map', 'manifest', 'manifest-sha', 'board-version', 'check'];
    for (const key of Object.keys(flags)) {
      if (!allowed.includes(key)) throw new VsError(2, 'INVALID_ORDER', '不允许传入参数 ' + key);
    }
    if (
      (Object.hasOwn(flags, 'check') && flags.check !== true) ||
      rest.some(arg => arg.startsWith('--check='))
    ) {
      throw new VsError(2, 'INVALID_ORDER', '--check 是布尔开关，不能传值（请直接写 --check）');
    }
    const dir = expandHome(flags.film, ctx.env);
    const res = legacyMapAction(dir, {
      map: flags.map ? expandHome(flags.map, ctx.env) : undefined,
      manifest: flags.manifest ? expandHome(flags.manifest, ctx.env) : undefined,
      manifestSha: flags['manifest-sha'],
      boardVersion: flags['board-version'],
      check: Boolean(flags.check),
    });
    if (asJson) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else if (res.mode === 'check') {
      const s = res.summary;
      const lines = [
        `LEGACY_MAP_${res.ok ? 'OK' : 'FAIL'} board=${res.board_version || 'unknown'} cards=${s.cards} segments=${s.production_segments} entries=${s.total_entries} (drafts=${s.draft_entries}, local=${s.local_entries}) shots=${s.unique_shots} cross_card=${s.cross_card_segments.join(',') || 'none'} new_orders=${s.new_orders} ledger_unchanged=${res.ledger_unchanged}`,
        ...res.issues.map(i => `  [${i.code}] ${i.message}`),
      ];
      process.stdout.write(`${lines.join('\n')}\n`);
    } else {
      const s = res.summary;
      process.stdout.write(
        `LEGACY_MAP_REGISTERED board=${res.record.board_version} cards=${s.cards} segments=${s.production_segments} entries=${s.total_entries} (drafts=${s.draft_entries}, local=${s.local_entries})\n`,
      );
    }
    return res.ok ? EXIT_CODES.OK : EXIT_CODES.CHECK_FAILED;
  }

  if (['upgrade','remind','reply','legacy-preview'].includes(sub)) {
    const allowed = {
      'legacy-preview':['manifest','manifest-sha'],
      upgrade:['draft','order','owner','storage-policy','est-gb','est-bytes','min-free-gb','min-free-bytes'],
      remind:['draft','order'],
      reply:['reply'],
    }[sub];
    for (const key of Object.keys(flags)) {
      if (!['film','json',...allowed].includes(key)) throw new VsError(2, 'INVALID_ORDER', '不允许覆盖草稿参数 ' + key);
    }
    if (sub === 'remind' && Object.hasOwn(flags, 'draft') && Object.hasOwn(flags, 'order')) {
      throw new VsError(2, 'INVALID_ORDER', 'order remind 不能同时传 --draft 和 --order');
    }
    if (sub === 'reply') {
      try { flags.reply = JSON.parse(readFileSync(expandHome(flags.reply, ctx.env), 'utf8')); }
      catch { throw new VsError(2, 'INVALID_REPLY', '需要有效的 --reply <回复.json>'); }
    }
    const env = ctx.env || process.env;
    console.log(JSON.stringify(draftAction(expandHome(flags.film, env), sub, flags, Date.now(), { env, storage: storageOptionsFromFlags(flags, env) })));
    return EXIT_CODES.OK;
  }
  if (sub === 'check') {
    const res = checkBudgetLedger(
      flags.film,
      {
        ledger: flags.ledger || 'mivo',
        est: flags.est,
        estVideos: flags['est-videos'],
        estVideoSec: flags['est-sec'],
        shot: flags.shot ?? null,
      },
      { env: ctx.env },
    );
    if (asJson) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else {
      const { approved, used, remaining } = res;
      process.stdout.write(
        `BUDGET_OK ledger=${res.ledger} images=${remaining.images}/${approved.images} videos=${remaining.videos}/${approved.videos} video_sec=${remaining.video_sec}/${approved.video_sec} used_images=${used.images} used_videos=${used.videos} used_video_sec=${used.video_sec}\n`,
      );
    }
    return EXIT_CODES.OK;
  }

  if (sub === 'list') {
    const result = listOrders(expandHome(flags.film, ctx.env), {
      orderId: flags.order, shot: flags.shot, service: flags.service, pending: flags.pending,
    });
    if (asJson) console.log(JSON.stringify(result, null, 2));
    else for (const row of result.orders)
      console.log([row.order_id, row.state, row.service, row.shot, row.step, row.slot ?? '-', row.dedupe_key].join('\t'));
    return EXIT_CODES.OK;
  }

  if (sub === 'add') {
    const refs = collectList(flags.ref, flags.refs);
    const env = ctx.env || process.env;
    const res = addOrder(
      flags.film,
      {
        orderId: flags.order,
        slot: flags.slot,
        segment: flags.segment, resolution: flags.resolution,
        service: flags.service || 'mivo',
        capability: flags.capability,
        routeDeclared: flags.route || flags.capability,
        shot: flags.shot,
        version: Object.prototype.hasOwnProperty.call(flags, 'version') ? flags.version : undefined,
        step: flags.step,
        inputFile: flags.input,
        lastFile: flags.last,
        lastSkipReason: flags['last-skip-reason'],
        inputSha: flags['input-sha'],
        inputSize: flags['input-size'],
        refs,
        biblePath: flags.bible,
        makerModel: flags['maker-model'],
        videoModel: flags['video-model'],
        durationSec: Object.prototype.hasOwnProperty.call(flags, 'duration') ? flags.duration : undefined,
        withAudio: Boolean(flags['with-audio']),
        editVideo: Boolean(flags['edit-video'] || flags['source-video']),
        lipSync: Boolean(flags['lip-sync']),
        extendVideo: Boolean(flags['extend-video']),
        audioInput: Boolean(flags['audio-input']),
        expectMin: Object.prototype.hasOwnProperty.call(flags, 'expect-min') ? flags['expect-min'] : undefined,
        owner: flags.owner,
        defect: flags.defect,
        method: flags.method,
        supersedes: flags.supersedes,
      },
      { env, storage: storageOptionsFromFlags(flags, env) },
    );
    if (asJson) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else {
      process.stdout.write(`ORDER_ADDED ${res.order.order_id} shot=${res.order.shot} step=${res.order.step}\n`);
    }
    return EXIT_CODES.OK;
  }

  if (sub === 'quarantine') {
    const allowed = ['film', 'order', 'reason', 'evidence', 'sha', 'json'];
    if (Object.keys(flags).some(key => !allowed.includes(key)))
      throw new VsError(2, 'INVALID_QUARANTINE', usage);
    const result = quarantineOrder(flags.film, flags, ctx.env);
    process.stdout.write((asJson ? JSON.stringify(result) : 'QUARANTINED ' + flags.order) + '\n');
    return EXIT_CODES.OK;
  }

  if (sub === 'recollect') {
    const allowed = ['film','order','platform-order','file','reason','evidence','dry-run','json'];
    if (Object.keys(flags).some(k => !allowed.includes(k))) {
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'INVALID_CORRECTION', '更正不允许覆盖原单字段');
    }
    const result = recollectOrder(flags.film, {
      orderId: flags.order, platformId: flags['platform-order'], files: flags.file,
      reason: flags.reason, evidence: flags.evidence, dryRun: flags['dry-run'],
    });
    console.log(asJson ? JSON.stringify(result) :
      [result.dry_run ? 'DRY_RUN' : result.already_corrected ? 'ALREADY_CORRECTED' : 'ORDER_RECOLLECTED', flags.order].join(' '));
    return EXIT_CODES.OK;
  }

  if (sub === 'collect') {
    const files = collectList(flags.file, flags.files);
    const env = ctx.env || process.env;
    const res = collectOrder(
      flags.film,
      {
        orderId: flags.order,
        files,
        actualRefs: flags['actual-refs'],
        routeActual: flags.route,
        lastFile: flags.last,
        lastSkipReason: flags['last-skip-reason'],
        platformId: flags['platform-id'],
        receiptPath: flags.receipt,
        cost: flags.cost,
      },
      { env, storage: storageOptionsFromFlags(flags, env) },
    );
    if (asJson) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else {
      const driftTag = res.record.route_drift ? ' route_drift=true' : '';
      process.stdout.write(
        `ORDER_COLLECTED ${res.record.order_id} files=${res.record.files.length}${driftTag}${res.record.quarantine ? " " + res.record.quarantine : ""}\n`,
      );
    }
    return EXIT_CODES.OK;
  }

  if (sub === 'trim') {
    const trimFiles = collectList(flags.file, undefined);
    if (trimFiles.length > 1) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'TOO_MANY_FILES', 'order trim 一次只裁 1 个片段（--file 只给一个）');
    }
    for (const name of ['start', 'end', 'out', 'shot']) {
      if (Array.isArray(flags[name]) || flags[name] === '') {
        throw new VsError(EXIT_CODES.CHECK_FAILED, 'MISSING_FLAG_VALUE', `参数 --${name} 只能给一个有效值`);
      }
    }
    const env = ctx.env || process.env;
    const res = trimOrderClip(
      flags.film,
      {
        orderId: flags.order,
        file: trimFiles[0],
        shot: flags.shot,
        start: flags.start,
        end: flags.end,
        out: flags.out,
      },
      { env, storage: storageOptionsFromFlags(flags, env) },
    );
    if (asJson) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else {
      const t = res.record.trim;
      process.stdout.write(
        `ORDER_TRIMMED ${res.record.order_id} shot=${res.record.shot} frames=${t.start_frame}-${t.end_frame} (${t.frames}/${t.source_frames}) out=${res.record.files[0].path}${res.already_trimmed ? ' already_trimmed=true' : ''}\n`,
      );
    }
    return EXIT_CODES.OK;
  }

  if (sub === 'fail') {
    const res = failOrder(
      flags.film,
      {
        orderId: flags.order,
        reason: flags.reason,
      },
      { env: ctx.env || process.env },
    );
    if (asJson) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else {
      process.stdout.write(`ORDER_FAILED ${res.record.order_id} reason=${res.record.reason}\n`);
    }
    return EXIT_CODES.OK;
  }

  throw new VsError(EXIT_CODES.CHECK_FAILED, 'UNKNOWN_SUBCOMMAND', `order 不支持子动作：${sub}（支持 check|list|add|collect|quarantine|recollect|trim|fail|upgrade|remind|reply|legacy-preview|legacy-map）`);
}
