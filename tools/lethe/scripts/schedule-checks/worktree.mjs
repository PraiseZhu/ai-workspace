import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
// 扫地僧根目录按本文件位置推算（tools/lethe/），换运行位置不用改代码。
const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const result = spawnSync(process.execPath, [join(root, 'scripts', 'merged-cleanup.mjs'), 'check'], { cwd: root, encoding: 'utf8', timeout: 300000, env: { ...process.env, PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin' } });
if (result.stdout) process.stdout.write(result.stdout);
if (result.stderr) process.stderr.write(result.stderr);
if (result.error || result.signal) process.exit(1);
process.exit(result.status ?? 1);
