import { readFileSync } from 'node:fs';
import { EXIT_CODES, VsError, parseCliArgs } from '../lib/paths.mjs';
import {
  crossReview,
  buildQcPack,
  recordVision,
  synthesizeReport,
  recordLikenessObservation,
  recordProgramPromptDisposition,
  listPendingProgramPrompts,
} from '../lib/qc-vision.mjs';

export const summary = '看图验片：出验片包（白边编号、放大图、对照图）、收报告判有效性、合成 report.json、主控登记特写观察项与程序提示 24 小时处置';
export const usage = [
  'vs.mjs qc pack|record|report --film <目录> --cross <片内复核计划> [--vision <观察或对照>] --json',
  'vs.mjs qc pack --film <目录> --shot <镜头号> --attempt <N> --kind keyframe|video|transition [--endpoint first|last] [--image <图>]... [--video <片段>] [--cuts <帧号,…>] [--canary-suite <考卷>] [--stage candidate|final|sample] [--no-program <原因>] [--force] [--json]',
  '  （--stage：candidate 候选版只要 video-qc；final 定稿版、sample 样片的主角脸部特写另要 video-qc-b 双人复核；不写按 final）',
  'vs.mjs qc record --digests <回执> --film <目录> --shot <镜头号> --attempt <N> --vision <vision.json> --verifier-model <读回值|unknown> [--route video-qc|video-qc-b] [--self-qc] [--dispatcher <制作会话>] [--prompt <派单正文>|--prompt-sha256 <指纹>] [--void-request <作废原因>] [--hand-correction <裁定文件> --hand-correction-sha256 <指纹> --hand-record <手部记录> --hand-record-sha256 <指纹>] [--json]',
  'vs.mjs qc report --digests <回执> --film <目录> --shot <镜头号> --attempt <N> [--self-qc] [--dispatcher <制作会话>] [--void-request <作废原因>] [--void-ruling <作废裁定> --void-ruling-sha256 <指纹>] [--arbiter <裁定文件> --arbiter-sha256 <指纹>] [--hand-correction <裁定文件> --hand-correction-sha256 <指纹> --hand-record <手部记录> --hand-record-sha256 <指纹>] [--at <ISO时间>] [--json]',
  'vs.mjs qc observe --film <目录> --shot <镜头号> --attempt <N> --session <主控会话> --reason <依据> [--crop <片内放大裁图>]... [--item <likeness检查项>] [--json]',
  'vs.mjs qc dispose --film <目录> --shot <镜头号> --attempt <N> [--prompt <程序提示ID>] --disposition <true_defect|intentional_motion|observation|真缺陷|设计动作|观察项> --frames <帧号,…> --session <主控会话> --reason <依据说明> [--crop <片内证据图>]... [--at <ISO时间>] [--json]',
  'vs.mjs qc prompts --film <目录> [--shot <镜头号>] [--attempt <N>] [--overdue] [--at <ISO时间>] [--json]',
].join('\n');

function need(flags, names, sub) {
  for (const n of names) {
    const v = flags[n];
    if (v === undefined || v === true || (typeof v === 'string' && !v.trim())) {
      throw new VsError(EXIT_CODES.ERROR, 'MISSING_FLAG_VALUE', `qc ${sub} 需要 --${n}`);
    }
  }
}

function parseCuts(raw) {
  if (raw === undefined) return [];
  return String(Array.isArray(raw) ? raw.join(',') : raw)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const n = Number(s);
      if (!Number.isInteger(n) || n < 0) throw new VsError(EXIT_CODES.ERROR, 'INVALID_CUTS', `--cuts 帧号无效：${s}`);
      return n;
    });
}

function out(ctx, flags, data, line) {
  if (flags.json || ctx.json) process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
  else process.stdout.write(`${line}\n`);
}

export async function run(argv, ctx = {}) {
  const [sub, ...rest] = argv;
  if (!sub || sub === '--help' || sub === '-h') {
    process.stdout.write(`${usage}\n`);
    return EXIT_CODES.OK;
  }
  const { flags } = parseCliArgs(rest, { booleanFlags: ['json', 'help', 'force', 'self-qc', 'overdue'], arrayFlags: ['image', 'crop', 'frames'] });
  if (flags.help) {
    process.stdout.write(`${usage}\n`);
    return EXIT_CODES.OK;
  }
  const env = ctx.env || process.env;

  if (flags.cross !== undefined && ['pack','record','report'].includes(sub)) {
    need(flags, sub === 'pack' ? ['film','cross'] : ['film','cross','vision'], sub);
    const res = crossReview(sub, flags.film, flags.cross,
      sub === 'pack' ? undefined : JSON.parse(readFileSync(flags.vision,'utf8')));
    out(ctx, flags, res, JSON.stringify(res));
    return res.ok ? EXIT_CODES.OK : EXIT_CODES.RULE_REJECTED;
  }

  if (sub === 'pack') {
    need(flags, ['film', 'shot', 'attempt', 'kind'], sub);
    const res = buildQcPack({
      filmDir: flags.film,
      shotId: flags.shot,
      attempt: flags.attempt,
      kind: flags.kind,
      endpoint: flags.endpoint,
      images: (flags.image || []).filter((v) => typeof v === 'string' && v.trim()),
      video: typeof flags.video === 'string' ? flags.video : undefined,
      cuts: parseCuts(flags.cuts),
      canarySuite: typeof flags['canary-suite'] === 'string' ? flags['canary-suite'] : undefined,
      ...(typeof flags.stage === 'string' && flags.stage ? { stage: flags.stage } : {}),
      noProgram: flags['no-program'],
      force: Boolean(flags.force),
      env,
    });
    out(ctx, flags, res, `QC_PACK pack_id=${res.pack_id} stage=${res.stage} routes=${res.required_routes.join("+")} items=${res.items} files=${res.files.length} -> ${res.pack_dir}`);
    return EXIT_CODES.OK;
  }

  const handCorrection =
    flags['hand-correction'] || flags['hand-correction-sha256'] || flags['hand-record'] || flags['hand-record-sha256']
      ? {
          correctionFile: typeof flags['hand-correction'] === 'string' && flags['hand-correction'].trim() ? flags['hand-correction'].trim() : undefined,
          correctionSha256: typeof flags['hand-correction-sha256'] === 'string' && flags['hand-correction-sha256'].trim() ? flags['hand-correction-sha256'].trim() : undefined,
          handRecordFile: typeof flags['hand-record'] === 'string' && flags['hand-record'].trim() ? flags['hand-record'].trim() : undefined,
          handRecordSha256: typeof flags['hand-record-sha256'] === 'string' && flags['hand-record-sha256'].trim() ? flags['hand-record-sha256'].trim() : undefined,
        }
      : undefined;

  const digests = flags.digests && JSON.parse(readFileSync(flags.digests, 'utf8'));
  if ('void-request' in flags) need(flags, ['void-request'], sub);
  if (sub === 'record') {
    need(flags, ['film', 'shot', 'attempt', 'vision', 'verifier-model'], sub);
    const res = recordVision({
      filmDir: flags.film,
      shotId: flags.shot,
      attempt: flags.attempt,
      visionPath: flags.vision,
      digests,
      handCorrection,
      verifierModel: flags['verifier-model'],
      route: typeof flags.route === 'string' && flags.route.trim() ? flags.route.trim() : 'video-qc',
      selfQc: Boolean(flags['self-qc']),
      dispatcher: typeof flags.dispatcher === 'string' && flags.dispatcher.trim() ? flags.dispatcher.trim() : undefined,
      prompt: typeof flags.prompt === 'string' ? flags.prompt : undefined,
      promptSha256: typeof flags['prompt-sha256'] === 'string' && flags['prompt-sha256'].trim() ? flags['prompt-sha256'].trim() : undefined,
      voidRequest: typeof flags['void-request'] === 'string' && flags['void-request'].trim() ? flags['void-request'].trim() : undefined,
      env,
    });
    if (!res.record.valid) {
      const data = {
        ok: false,
        code: 'REPORT_INVALID',
        reason: res.record.reasons[0],
        reasons: res.record.reasons,
        details: res.record.details,
        independence: res.record.independence,
        record: res.record,
        report_path: res.report_path,
        result: res.report.result,
        ...(res.report.hand_to_lead ? { hand_to_lead: true, handoff: res.report.handoff } : {}),
      };
      if (flags.json || ctx.json) process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
      else process.stderr.write(`[REPORT_INVALID] ${res.record.reasons.join(', ')}：报告不算数，${res.report.hand_to_lead ? res.report.handoff?.detail || '交主控' : '换下一位候选重验'}（结论 ${res.report.result}）\n`);
      return EXIT_CODES.CHECK_FAILED;
    }
    out(
      ctx,
      flags,
      { ok: true, independence: res.record.independence, record: res.record, report_path: res.report_path, result: res.report.result, report: res.report },
      `QC_RECORD valid independence=${res.record.independence} result=${res.report.result} -> ${res.report_path}`,
    );
    return EXIT_CODES.OK;
  }

  if (sub === 'report') {
    need(flags, ['film', 'shot', 'attempt'], sub);
    const res = synthesizeReport({
      filmDir: flags.film,
      shotId: flags.shot,
      attempt: flags.attempt,
      digests,
      voidRuling: 'void-ruling' in flags || 'void-ruling-sha256' in flags
        ? { file: flags['void-ruling'], sha256: flags['void-ruling-sha256'] } : undefined,
      arbiterPath: typeof flags.arbiter === 'string' && flags.arbiter.trim() ? flags.arbiter.trim() : undefined,
      arbiterSha256: typeof flags['arbiter-sha256'] === 'string' && flags['arbiter-sha256'].trim() ? flags['arbiter-sha256'].trim() : undefined,
      handCorrection,
      selfQc: Boolean(flags['self-qc']),
      dispatcher: typeof flags.dispatcher === 'string' && flags.dispatcher.trim() ? flags.dispatcher.trim() : undefined,
      voidRequest: typeof flags['void-request'] === 'string' && flags['void-request'].trim() ? flags['void-request'].trim() : undefined,
      at: typeof flags.at === 'string' && flags.at.trim() ? flags.at.trim() : undefined,
      env,
    });
    out(ctx, flags, { ok: true, report_path: res.path, ...res.report }, `QC_REPORT result=${res.report.result} -> ${res.path}`);
    return EXIT_CODES.OK;
  }

  if (sub === 'observe') {
    need(flags, ['film', 'shot', 'attempt', 'session', 'reason'], sub);
    const res = recordLikenessObservation({
      filmDir: flags.film,
      shotId: flags.shot,
      attempt: flags.attempt,
      session: flags.session,
      reason: flags.reason,
      crops: (flags.crop || []).filter((v) => typeof v === 'string' && v.trim()),
      item: typeof flags.item === 'string' && flags.item.trim() ? flags.item.trim() : undefined,
      env,
    });
    out(
      ctx,
      flags,
      res,
      `QC_OBSERVE ${res.observation.observation_id} shot=${res.observation.shot} v${res.observation.attempt} item=${res.observation.item} crops=${res.observation.crops.length} order_gate_eligible=${res.order_gate_eligible}${res.already_recorded ? ' already_recorded=true' : ''} -> ${res.ledger_path}`,
    );
    return EXIT_CODES.OK;
  }

  if (sub === 'dispose') {
    need(flags, ['film', 'shot', 'attempt', 'disposition', 'session', 'reason'], sub);
    const rawFrames = (flags.frames || []).filter((v) => typeof v === 'string' && v.trim());
    const res = recordProgramPromptDisposition({
      filmDir: flags.film,
      shotId: flags.shot,
      attempt: flags.attempt,
      promptId: typeof flags.prompt === 'string' && flags.prompt.trim() ? flags.prompt.trim() : undefined,
      disposition: flags.disposition,
      frames: rawFrames,
      session: flags.session,
      reason: flags.reason,
      crops: (flags.crop || []).filter((v) => typeof v === 'string' && v.trim()),
      at: typeof flags.at === 'string' && flags.at.trim() ? flags.at.trim() : undefined,
      env,
    });
    out(
      ctx,
      flags,
      res,
      `QC_DISPOSE ${res.disposition.disposition_id} shot=${res.disposition.shot} v${res.disposition.attempt} prompt=${res.disposition.prompt_id} disposition=${res.disposition.disposition} frames=${res.disposition.evidence_frames.join(',')} remaining=${res.remaining_prompts.length}${res.already_recorded ? ' already_recorded=true' : ''} -> ${res.ledger_path}`,
    );
    return EXIT_CODES.OK;
  }

  if (sub === 'prompts') {
    need(flags, ['film'], sub);
    const res = listPendingProgramPrompts(flags.film, {
      shotId: typeof flags.shot === 'string' && flags.shot.trim() ? flags.shot.trim() : undefined,
      attempt: flags.attempt !== undefined && flags.attempt !== true ? flags.attempt : undefined,
      overdueOnly: Boolean(flags.overdue),
      at: typeof flags.at === 'string' && flags.at.trim() ? flags.at.trim() : undefined,
      env,
    });
    const summaryLine = res.items.length === 0
      ? `QC_PROMPTS pending=${res.pending_count} overdue=${res.overdue_count}`
      : res.items
          .map((it) => `${it.shot} v${it.attempt} ${it.prompt_id} due_at=${it.due_at} overdue=${it.overdue}`)
          .join('\n');
    out(ctx, flags, res, summaryLine);
    return EXIT_CODES.OK;
  }

  throw new VsError(EXIT_CODES.ERROR, 'UNKNOWN_SUBCOMMAND', `qc 不支持子动作：${sub}（pack|record|report|observe|dispose|prompts）`);
}
