import {
  computeGateStatus,
  createGateRequest,
  signGateRequest,
  verifyGate,
} from '../lib/approvals.mjs';
import { EXIT_CODES, VsError, parseCliArgs } from '../lib/paths.mjs';

export const summary = '管理关卡签名批准：request / sign / verify / status';
export const usage = [
  '新片仅 g0 开拍和 g3 成片。旧签字可继续验签。',
  'vs.mjs gate request --film <目录> --gate <g0|g1|g2|g3|budget|egress|scope|shotmodel> [--shot <镜头>] [--fallback-models <逗号分隔的模型>] [--pack <预览包目录>] [--file <路径> ...] [--samples <S06,S15,S20>] [--animatic <路径>] [--images <N>] [--videos <N>] [--video-sec <N>] [--video-model <模型>] [--note <说明>] [--json]',
  '  （g0 定画风、g2 看样、g3 交片、budget 加预算要发给用户：必须带图片或视频，否则退出码 2 NO_MEDIA）',
  '  （g1 输出 needs_user：在 config/budget.default.json 默认上限内为 false，由 BUILD 直接签；超上限为 true 并写原因）',
  'vs.mjs gate sign --request <请求文件> --decision <pass|change> --words "<用户原话>" [--film <目录>] [--archive <cloud|local>] [--pre-tasks <次数>] [--images <N>] [--videos <N>] [--video-sec <N>] [--video-model <模型>] [--json]',
  'vs.mjs gate verify --film <目录> --gate <g0|g1|g2|g3|budget|egress|scope|shotmodel> [--file <批准文件>] [--shot <镜号>] [--check-scope] [--json]',
  '  （--check-scope：各关卡最新一版里按签名时间最新的那份带范围批准，要验签通过且签的就是当前指纹）',
  'vs.mjs gate status --film <目录> --gate <g0|g1|g2|g3|budget|egress|scope|shotmodel> [--json]',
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

function extractBudgetFlags(flags) {
  const pre = flags['pre-tasks'];
  if (pre !== undefined && (typeof pre !== 'string' || !/^[1-9]\d*$/.test(pre) || !Number.isSafeInteger(Number(pre)))) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'INVALID_PRE_TASKS', '--pre-tasks 需要正整数');
  }
  const hasAny = pre !== undefined ||
    Object.prototype.hasOwnProperty.call(flags, 'images') ||
    Object.prototype.hasOwnProperty.call(flags, 'videos') ||
    Object.prototype.hasOwnProperty.call(flags, 'video-sec');
  if (!hasAny) return null;
  const out = {};
  if (pre !== undefined) out.pre_tasks = Number(pre);
  if (Object.prototype.hasOwnProperty.call(flags, 'images')) out.images = flags.images;
  if (Object.prototype.hasOwnProperty.call(flags, 'videos')) out.videos = flags.videos;
  if (Object.prototype.hasOwnProperty.call(flags, 'video-sec')) out.video_sec = flags['video-sec'];
  return out;
}

export async function run(argv, ctx = {}) {
  const [sub, ...rest] = argv;
  if (!sub || sub === '--help' || sub === '-h') {
    process.stdout.write(`${usage}\n`);
    return EXIT_CODES.OK;
  }

  const { flags } = parseCliArgs(rest, {
    booleanFlags: ['json', 'help', 'check-scope'],
    arrayFlags: ['file', 'files', 'sample', 'samples'],
  });
  if (flags.help) {
    process.stdout.write(`${usage}\n`);
    return EXIT_CODES.OK;
  }

  const asJson = Boolean(flags.json || ctx.json);
  const env = ctx.env || process.env;

  if (Object.prototype.hasOwnProperty.call(flags, 'pub')) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'PUB_OVERRIDE_FORBIDDEN',
      '正式入口禁止通过 --pub 替换验签公钥，仅认 skills/video-studio/config/approval.pub',
    );
  }

  if (sub === 'request') {
    if (!flags.film) {
      throw new VsError(EXIT_CODES.ERROR, 'MISSING_FILM', 'gate request 需要提供 --film <目录>');
    }
    if (!flags.gate) {
      throw new VsError(EXIT_CODES.ERROR, 'MISSING_GATE', 'gate request 需要提供 --gate <关卡>');
    }
    const files = collectList(flags.file, flags.files);
    const samples = collectList(flags.sample, flags.samples);
    const res = createGateRequest(flags.film, {
      env: ctx.env,
      gate: flags.gate,
      packDir: flags.pack || null,
      files,
      samples,
      shot: flags.shot ?? null,
      fallbackModels: flags['fallback-models'] === undefined ? null : collectList(flags['fallback-models']),
      animatic: flags.animatic || null,
      budget: extractBudgetFlags(flags),
      videoModel: flags['video-model'] || null,
      note: flags.note || '',
    });
    if (asJson) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else {
      process.stdout.write(
        `GATE_REQUEST ${res.request_file} gate=${res.gate} v${res.version} files=${res.files_count} media=${res.media_count} sha=${res.request_sha256}${
          typeof res.needs_user === 'boolean' ? ` needs_user=${res.needs_user}` : ''
        }\n`,
      );
      if (res.needs_user && res.gate === 'g1') {
        for (const reason of res.needs_user_reasons || []) process.stdout.write(`  超上限：${reason}\n`);
      }
    }
    return EXIT_CODES.OK;
  }

  if (sub === 'sign') {
    const res = signGateRequest(
      {
        requestPath: flags.request,
        filmDir: flags.film || null,
        decision: flags.decision,
        words: flags.words,
        archive: flags.archive,
        budget: extractBudgetFlags(flags),
        videoModel: flags['video-model'] || null,
      },
      { env },
    );
    if (asJson) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else {
      process.stdout.write(
        `GATE_SIGNED ${res.approval_file} gate=${res.gate} v${res.version} decision=${res.decision} key=${res.key_fingerprint.slice(0, 12)}\n`,
      );
    }
    return EXIT_CODES.OK;
  }

  if (sub === 'verify') {
    if (!flags.film) {
      throw new VsError(EXIT_CODES.ERROR, 'MISSING_FILM', 'gate verify 需要提供 --film <目录>');
    }
    if (!flags.gate) {
      throw new VsError(EXIT_CODES.ERROR, 'MISSING_GATE', 'gate verify 需要提供 --gate <关卡>');
    }
    const res = verifyGate(flags.film, flags.gate, {
      file: Array.isArray(flags.file) ? flags.file[0] : flags.file || null,
      env,
      checkScope: Boolean(flags['check-scope']),
      shot: flags.shot ?? null,
    });
    if (asJson) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else {
      process.stdout.write(
        `GATE_VERIFIED ${res.approval_file} gate=${res.gate} v${res.version} key=${res.key_fingerprint.slice(0, 12)}${
          res.scope_covered_by ? ` scope_covered_by=${res.scope_covered_by.gate}-v${res.scope_covered_by.version}` : ''
        }\n`,
      );
    }
    return EXIT_CODES.OK;
  }

  if (sub === 'status') {
    if (!flags.film) {
      throw new VsError(EXIT_CODES.ERROR, 'MISSING_FILM', 'gate status 需要提供 --film <目录>');
    }
    if (!flags.gate) {
      throw new VsError(EXIT_CODES.ERROR, 'MISSING_GATE', 'gate status 需要提供 --gate <关卡>');
    }
    const res = computeGateStatus(flags.film, flags.gate, {
      env,
    });
    if (asJson) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else {
      process.stdout.write(
        `GATE_STATUS gate=${res.gate} approved=${res.approved}${res.verify_reason ? ` reason=${res.verify_reason}` : ''}\n`,
      );
    }
    return EXIT_CODES.OK;
  }

  throw new VsError(
    EXIT_CODES.ERROR,
    'UNKNOWN_SUBCOMMAND',
    `gate 不支持子动作：${sub}（支持 request|sign|verify|status）`,
  );
}
