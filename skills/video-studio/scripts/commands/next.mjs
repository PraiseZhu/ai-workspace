import { doneNextStep, listNextSteps, setNextStep } from '../lib/next-step.mjs';
import { EXIT_CODES, VsError, parseCliArgs } from '../lib/paths.mjs';

export const summary = '本版下一步 set|done|list --film 片子目录（只追加 next.jsonl，供视频对账到期叫醒）';
export const usage = [
  'vs.mjs next set --film <目录> --version <版本目录名> --step <步骤> --owner <会话地址> --due-at <ISO> [--receipt <回执号> ...] [--receipts <回执1,回执2>] [--at <ISO>] [--json]',
  'vs.mjs next done --film <目录> --version <版本目录名> --step <步骤> [--receipt <回执号> ...] [--at <ISO>] [--json]',
  'vs.mjs next list --film <目录> [--all] [--json]',
].join('\n');

function collectReceipts(flags) {
  const out = [];
  for (const val of flags.receipt || []) {
    if (typeof val === 'string' && val.trim()) out.push(val.trim());
  }
  for (const raw of flags.receipts || []) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    for (const part of raw.split(',')) {
      if (part.trim()) out.push(part.trim());
    }
  }
  return out;
}

export async function run(argv, ctx = {}) {
  const { flags, positionals } = parseCliArgs(argv, {
    booleanFlags: ['json', 'help', 'all'],
    arrayFlags: ['receipt', 'receipts'],
  });
  if (flags.help || positionals.length === 0) {
    process.stdout.write(`${usage}\n`);
    return EXIT_CODES.OK;
  }
  const [action] = positionals;
  if (positionals.length !== 1 || !['set', 'done', 'list'].includes(action)) {
    throw new VsError(EXIT_CODES.ERROR, 'BAD_NEXT_ARGS', usage);
  }
  if (!flags.film || flags.film === true) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_FILM', 'next 需要提供 --film <目录>');
  }

  const wantJson = Boolean(flags.json || ctx.json);

  if (action === 'list') {
    const items = listNextSteps(flags.film, { all: Boolean(flags.all) });
    if (wantJson) {
      process.stdout.write(`${JSON.stringify({ ok: true, items }, null, 2)}\n`);
    } else if (items.length === 0) {
      process.stdout.write('无开着的下一步记录\n');
    } else {
      for (const item of items) {
        const receipts = item.receipts.length > 0 ? item.receipts.join(',') : '-';
        process.stdout.write(
          `${item.version} ${item.step} status=${item.status} owner=${item.owner} due_at=${item.due_at} receipts=${receipts}\n`,
        );
      }
    }
    return EXIT_CODES.OK;
  }

  const receipts = collectReceipts(flags);
  if (action === 'set') {
    const dueAt = flags['due-at'] ?? flags.due_at;
    const res = setNextStep(flags.film, {
      version: flags.version,
      step: flags.step,
      owner: flags.owner,
      due_at: dueAt,
      receipts,
      at: flags.at,
    });
    if (wantJson) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else {
      const i = res.item;
      process.stdout.write(
        `${res.idempotent ? 'NEXT_IDEMPOTENT' : 'NEXT_SET'} version=${i.version} step=${i.step} owner=${i.owner} due_at=${i.due_at}\n`,
      );
    }
    return EXIT_CODES.OK;
  }

  const res = doneNextStep(flags.film, {
    version: flags.version,
    step: flags.step,
    receipts,
    at: flags.at,
  });
  if (wantJson) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else {
    const i = res.item;
    process.stdout.write(
      `${res.idempotent ? 'NEXT_ALREADY_DONE' : 'NEXT_DONE'} version=${i.version} step=${i.step} status=${i.status}\n`,
    );
  }
  return EXIT_CODES.OK;
}
