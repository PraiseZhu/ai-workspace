import { readFileSync } from 'node:fs';
import { planPilot } from '../lib/pilot.mjs';
import { EXIT_CODES, parseCliArgs } from '../lib/paths.mjs';

export const summary = '离线预检带声试片、量产条件与任务进展';
export const usage = 'vs.mjs pilot --input <JSON 文件> [--json]';

export async function run(argv) {
  const { flags } = parseCliArgs(argv, { booleanFlags: ['json', 'help'] });
  if (flags.help) {
    process.stdout.write(usage + '\n');
    return EXIT_CODES.OK;
  }
  if (!flags.input) throw new Error(usage);
  const result = planPilot(JSON.parse(readFileSync(flags.input, 'utf8')));
  process.stdout.write(JSON.stringify(result) + '\n');
  return result.ready ? EXIT_CODES.OK : EXIT_CODES.CHECK_FAILED;
}
