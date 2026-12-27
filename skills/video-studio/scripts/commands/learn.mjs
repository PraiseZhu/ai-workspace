import { recordRecipe } from '../lib/learn.mjs';
import { EXIT_CODES, VsError, parseCliArgs } from '../lib/paths.mjs';

export const summary = '把镜头完成或卡住后的配方记入资料库 data/recipes.jsonl';
export const usage = [
  'vs.mjs learn close|recall --input <文件> [--commit] --json',
  'vs.mjs learn reconcile [--commit] --json',
  'vs.mjs learn prepare --film <目录> --shot <镜头号> --input <底稿文件> [--commit] [--json]',
  'vs.mjs learn record --film <目录> --shot <镜头号> [--lib <资料库目录>] [--series <系列>] [--shot-type <镜头类型>] [--mode A|C] [--image-model <模型>] [--video-model <模型>] [--attempts <次>] [--first-pass true|false] [--outcome pass|stuck] [--images <数>] [--videos <数>] [--video-sec <秒>] [--credits <数|UNKNOWN>] [--defects <逗号分隔>] [--json]',
].join('\n');

export async function run(argv, ctx = {}) {
  const [sub, ...rest] = argv;
  if (!sub || sub === '--help' || sub === '-h') {
    process.stdout.write(`${usage}\n`);
    return EXIT_CODES.OK;
  }

  const { flags } = parseCliArgs(rest, {
    booleanFlags: ['json', 'help', 'commit'],
    arrayFlags: ['defect', 'defects'],
  });
  if (flags.help) {
    process.stdout.write(`${usage}\n`);
    return EXIT_CODES.OK;
  }

  if (['close','recall','reconcile'].includes(sub)) {
    const { authority } = await import('../../../../scripts/visual-feedback.mjs');
    const { close, recover } = await import('../lib/director-close.mjs');
    const { recallMethod } = await import('../lib/director-recall.mjs');
    const { readJsonFile } = await import('../lib/film.mjs');
    const host = ctx.authority?.() ?? authority();
    const input = sub === 'reconcile' ? null : readJsonFile(flags.input);
    const result = sub === 'recall' ? recallMethod(input,host) :
      sub === 'close' ? close(input,host,flags.commit===true) : recover(host,flags.commit===true);
    process.stdout.write(JSON.stringify(result)+'\n');
    return EXIT_CODES.OK;
  }
  if (sub === 'prepare') {
    if (![flags.film, flags.shot, flags.input].every(v => typeof v === 'string' && v.trim()) ||
        (flags.commit !== undefined && flags.commit !== true))
      throw new VsError(1, 'INVALID_PREPARE', usage);
    const { prepare } = await import('../lib/director-shot.mjs');
    const { readJsonFile } = await import('../lib/film.mjs');
    const result = prepare(flags.film, flags.shot, readJsonFile(flags.input), flags.commit);
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    return EXIT_CODES.OK;
  }
  if (sub !== 'record') {
    throw new VsError(
      EXIT_CODES.ERROR,
      'UNKNOWN_SUBCOMMAND',
      `learn 不支持子动作：${sub}（仅支持 record、prepare、close、recall、reconcile）`,
    );
  }
  if (!flags.film) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_FILM', 'learn record 需要提供 --film <目录>');
  }
  if (!flags.shot) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_SHOT', 'learn record 需要提供 --shot <镜头号>');
  }

  const defectArgs = [];
  if (Array.isArray(flags.defect)) defectArgs.push(...flags.defect);
  if (Array.isArray(flags.defects)) defectArgs.push(...flags.defects);

  const res = recordRecipe(flags.film, {
    shot: flags.shot,
    libDir: flags.lib,
    series: flags.series,
    shotType: flags['shot-type'],
    mode: flags.mode,
    imageModel: flags['image-model'],
    videoModel: flags['video-model'],
    attempts: flags.attempts,
    firstPass: flags['first-pass'],
    outcome: flags.outcome,
    images: flags.images,
    videos: flags.videos,
    videoSec: flags['video-sec'],
    credits: flags.credits,
    defects: defectArgs.length > 0 ? defectArgs : undefined,
    env: ctx.env,
  });

  if (flags.json || ctx.json) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else {
    process.stdout.write(
      `LEARN_RECORDED shot=${res.record.shot} mode=${res.record.mode} attempts=${res.record.attempts} first_pass=${res.record.first_pass} -> ${res.file}\n`,
    );
  }
  return EXIT_CODES.OK;
}
