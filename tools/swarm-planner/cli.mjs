import { readFileSync } from 'node:fs';
import { assess } from './intake.mjs';
import { compose } from './compose.mjs';
import { requireValid } from './profiles.mjs';
import { record } from './schema.mjs';

try {
  requireValid(JSON.stringify(process.argv.slice(2)) === '["preview","--input","-"]');
  const input = JSON.parse(readFileSync(0, 'utf8'));
  requireValid(record(input) && Object.keys(input).length === 4 && Array.isArray(input.snapshots));
  const result = compose(assess(input.request, input.snapshots), input.profile, input.capacity);
  console.log(JSON.stringify(result));
  process.exitCode = result.decision === 'hold' ? 2 : 0;
} catch {
  console.error('preview-failed');
  process.exitCode = 1;
}
