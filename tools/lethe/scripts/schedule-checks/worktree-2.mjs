import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
// Read-only gate: recent-check prints CINDY_PRECHECK_OK and exits 0 when a recently merged
// branch can be settled, 2 when there is nothing to do, 1 when evidence is incomplete.
const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const result = spawnSync(process.execPath, [join(root, 'scripts', 'merged-cleanup.mjs'), 'recent-check'], {
  cwd: root, encoding: 'utf8', timeout: 280000,
  env: { ...process.env, PATH: `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:${process.env.PATH || ''}` },
});
if (result.stdout) process.stdout.write(result.stdout);
if (result.stderr) process.stderr.write(result.stderr);
if (result.error || result.signal) process.exit(1);
process.exit(result.status ?? 1);
