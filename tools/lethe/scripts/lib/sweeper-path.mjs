import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

export function toSweeperPath({ path = '', home = homedir(), exists = existsSync, env = process.env } = {}) {
  const dir = join(home, '.local/share/sweeper-gh/bin');
  if (env.VITEST || !exists(join(dir, 'gh'))) return path;
  const rest = String(path).split(delimiter).filter(p => p && p !== dir);
  return [dir, ...rest].join(delimiter);
}
