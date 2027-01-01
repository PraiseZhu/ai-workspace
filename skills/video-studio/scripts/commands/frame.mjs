import { registerFrameReuse } from '../lib/frame-reuse.mjs';
import { EXIT_CODES, VsError, parseCliArgs } from '../lib/paths.mjs';

export const summary = '同镜静帧端点复用登记（只追加记录，不改原图原账）';
export const usage =
  'vs.mjs frame reuse --film <目录> --shot <镜号> --image <片内原图> --endpoint first|last --reason <依据> [--json]';

function assertSingleNonEmptyFlags(flags, valueFlags) {
  for (const name of valueFlags) {
    if (!Object.prototype.hasOwnProperty.call(flags, name)) continue;
    const raw = flags[name];
    if (Array.isArray(raw)) {
      throw new VsError(EXIT_CODES.ERROR, 'DUPLICATE_FLAG', `参数 --${name} 不能重复传入`);
    }
    if (typeof raw !== 'string' || !raw.trim()) {
      throw new VsError(EXIT_CODES.ERROR, 'MISSING_FLAG_VALUE', `参数 --${name} 缺少有效值`);
    }
  }
}

export async function run(argv, ctx = {}) {
  const [sub, ...rest] = argv;
  if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
    process.stdout.write(`${usage}\n`);
    return EXIT_CODES.OK;
  }
  if (sub !== 'reuse') {
    throw new VsError(EXIT_CODES.ERROR, 'UNKNOWN_SUBCOMMAND', `未知 frame 子命令：${sub}（用法：${usage}）`);
  }

  const { flags } = parseCliArgs(rest, { booleanFlags: ['json', 'help'] });
  if (flags.help) {
    process.stdout.write(`${usage}\n`);
    return EXIT_CODES.OK;
  }

  assertSingleNonEmptyFlags(flags, ['film', 'shot', 'image', 'endpoint', 'reason']);

  const result = registerFrameReuse(
    flags.film,
    {
      shot: flags.shot,
      image: flags.image,
      endpoint: flags.endpoint,
      reason: flags.reason,
    },
    { env: ctx.env },
  );

  if (flags.json || ctx.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    const label = result.already_registered ? '已登记过复用' : '已登记复用';
    process.stdout.write(
      `${label} shot=${result.record.shot} endpoint=${result.record.endpoint} sha256=${result.record.sha256} contract=${result.record.contract_sha256}\n`,
    );
  }
  return EXIT_CODES.OK;
}
