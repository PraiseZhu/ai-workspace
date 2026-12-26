import { appendFileSync, lstatSync, mkdirSync, readFileSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import { sha256File } from './film.mjs';
import { EXIT_CODES, VsError } from './paths.mjs';

// 只在原有白名单和签字检查通过后调用。查重和追加共用一把片内锁。
export function recordEgress(filmDir, { asset, service }, again) {
  const reason = typeof again === 'string' ? again.trim() : '';
  const sha256 = sha256File(join(filmDir, asset));
  const audit = join(filmDir, 'audit');
  mkdirSync(audit, { recursive: true });
  if (!lstatSync(audit).isDirectory()) throw new VsError(3, 'EGRESS_DENIED', '外传记录目录不能是软链');
  const file = join(audit, 'egress-checks.jsonl');
  const lock = file + '.lock';
  mkdirSync(lock);
  try {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new VsError(3, 'EGRESS_DENIED', '外传记录必须是独立文件');
    const lines = stat ? readFileSync(file, 'utf8').split('\n') : [];
    const previous = lines.filter(Boolean).map(line => JSON.parse(line))
      .findLast(row => row.sha256 === sha256 && row.service === service);
    if (previous && !reason) {
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'DUPLICATE_EGRESS',
        `该素材已于 ${previous.at} 放行至 ${service}，重传请用 --again <原因>`,
        { asset, service, previous_at: previous.at });
    }
    const entry = { asset, sha256, service, at: new Date().toISOString(), reason };
    appendFileSync(file, JSON.stringify(entry) + '\n', { mode: 0o600 });
  } finally {
    rmdirSync(lock);
  }
}
