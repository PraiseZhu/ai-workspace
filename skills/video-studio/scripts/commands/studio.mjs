import { readFileSync } from 'node:fs';
import { parseCliArgs, EXIT_CODES } from '../lib/paths.mjs';
import { replayStudio } from '../lib/studio-flow.mjs';

export const summary = '只读复验带声试片、私有候选和成片回读（模拟）';
export const usage = 'vs.mjs studio --input <离线证据.json> [--json]';

export async function run(argv) {
  const { flags } = parseCliArgs(argv, { booleanFlags: ['json', 'help'] });
  if (flags.help) {
    process.stdout.write(usage + '\n');
    return EXIT_CODES.OK;
  }
  if (!flags.input) throw new Error(usage);
  const input = JSON.parse(readFileSync(flags.input, 'utf8'));
  const result = replayStudio(input);
  process.stdout.write(JSON.stringify(result) + '\n');
  return result.ok ? EXIT_CODES.OK : EXIT_CODES.CHECK_FAILED;
}
