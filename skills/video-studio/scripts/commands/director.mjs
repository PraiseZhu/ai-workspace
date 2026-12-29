import { replaceDirector } from '../lib/film.mjs';
import { EXIT_CODES, VsError, parseCliArgs } from '../lib/paths.mjs';

export const summary = '迁入片开拍前换导演：director replace --film <目录> --from <旧地址> --to <新地址> --to-digest <回执> [--dry-run]';

export function run(argv) {
  const { flags, positionals } = parseCliArgs(argv, { booleanFlags: ['dry-run', 'json', 'help'] });
  if (flags.help) {
    console.log(summary);
    return EXIT_CODES.OK;
  }
  if (positionals.length !== 1 || positionals[0] !== 'replace' ||
      Object.keys(flags).some(k => !['film', 'from', 'to', 'to-digest', 'dry-run', 'json'].includes(k)) ||
      (flags['dry-run'] !== undefined && flags['dry-run'] !== true)) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_ARGUMENT', summary);
  }
  console.log(JSON.stringify(replaceDirector({
    filmDir: flags.film, from: flags.from, to: flags.to, toDigest: flags['to-digest'], dryRun: flags['dry-run'],
  })));
  return EXIT_CODES.OK;
}
