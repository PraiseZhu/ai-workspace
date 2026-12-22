import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { run } from './lib/flow.mjs';

try {
  const [command, dir, input] = process.argv.slice(2);
  console.log(JSON.stringify(run(command, resolve(dir), input && JSON.parse(readFileSync(input, 'utf8')))));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
