import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { collectVerifiedApprovals, DEFAULT_BUDGET_CONFIG_PATH, sumApprovedBudget } from './budget.mjs';
import { VsError } from './paths.mjs';

export function preVersions(dir) {
  return readdirSync(dir, { withFileTypes: true }).filter(e => /^v[1-9]\d*$/.test(e.name) && e.isDirectory());
}

export function preBudget(filmDir, options = {}) {
  const dir = resolve(filmDir);
  const tasks = new Set();
  for (const version of preVersions(dir)) {
    const path = join(dir, version.name, 'receipts.jsonl');
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) continue;
    if (!stat.isFile()) throw new VsError(2, 'BAD_RECEIPTS', '出图回执必须是普通文件');
    for (const [i, line] of readFileSync(path, 'utf8').split('\n').entries()) {
      if (!line.trim()) continue;
      const receipt = JSON.parse(line);
      if (receipt?.accepted === false) continue;
      const id = receipt?.task_id;
      if (!(typeof id === 'string' && id.trim()) && !Number.isSafeInteger(id)) {
        throw new VsError(2, 'BAD_RECEIPT', version.name + '/receipts.jsonl 第 ' + (i + 1) + ' 行缺少任务号');
      }
      tasks.add(String(id).trim());
    }
  }

  const base = JSON.parse(readFileSync(DEFAULT_BUDGET_CONFIG_PATH, 'utf8')).pre_tasks;
  // 角色和分镜可以先于 film.json 建立。没有片子身份时只能用默认额度。
  const verified = lstatSync(join(dir, 'film.json'), { throwIfNoEntry: false })
    ? collectVerifiedApprovals(dir, options).verified : [];
  const limit = base + (sumApprovedBudget(verified).pre_tasks ?? 0);
  if (!Number.isSafeInteger(base) || base < 0 || !Number.isSafeInteger(limit)) {
    throw new VsError(2, 'BAD_BUDGET_CONFIG', '开拍前预算上限无效');
  }
  return { ok: tasks.size <= limit, used: tasks.size, limit, remaining: limit - tasks.size };
}
