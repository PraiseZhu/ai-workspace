// 在目标仓主检出执行 node <脚本> --pr <号> --dry-run，核对后改为 --apply。
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { parseArgs } from 'node:util';
import { isMain } from './lib/common.mjs';
import { inspectLocalRepo, parseWorktreePorcelain } from './closeout-preflight.mjs';
import { idleCheckout, temporaryKind } from './verify-pr.mjs';

function git(dir, ...args) {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
}

export function cleanLocal(dir, { head, base, defaultBranch, apply = false, root = tmpdir(), beforeRemove }) {
  if (![head, base].every(oid => /^[0-9a-f]{40}$/.test(oid)) || !defaultBranch) throw Error('缺少合并依据');
  if (git(dir, 'merge-base', base, head) === head) throw Error('PR 末端已在基线中');
  if (git(dir, 'rev-parse', '--is-shallow-repository') !== 'false') throw Error('需要完整提交历史');
  const inspect = () => {
    const info = inspectLocalRepo('local', dir, { mergedHeads: [head], baseCommit: base });
    if (!info.exists || info.error) throw Error('仓库预检失败');
    return info;
  };
  const info = inspect();
  const list = () => parseWorktreePorcelain(git(dir, 'worktree', 'list', '--porcelain'));
  const paths = list();
  const actions = [];
  function handle(kind, name, oid, check, remove) {
    let result;
    try {
      result = check();
      if (!result && apply) {
        beforeRemove?.(name);
        result = check();
        if (!result) {
          remove();
          result = 'removed';
        }
      }
    } catch { result = 'recheck_failed'; }
    actions.push({ kind, name, head: oid, result: result || 'planned' });
  }
  for (const [index, wt] of info.worktrees.entries()) {
    if (wt.is_main) continue;
    const path = paths[index]?.path;
    handle('worktree', 'checkout-' + index, wt.head, () => {
      if (!wt.this_run) return 'other';
      if (wt.dirty || wt.status_error) return 'dirty_or_unreadable';
      if (!wt.detached || wt.locked || !temporaryKind(path, root)) return 'session_or_unknown';
      if (!idleCheckout(path)) return 'busy_or_unknown';
      const current = list().find(w => w.path === path);
      if (!current?.detached || current.locked || current.head !== wt.head ||
          git(path, 'rev-parse', 'HEAD') !== wt.head) return 'changed';
      if (git(path, 'status', '--porcelain')) return 'dirty';
    }, () => git(dir, 'worktree', 'remove', '--', path));
  }
  for (const b of [...info.residual_branches, ...info.other_branches]) {
    handle('branch', b.name, b.head, () => {
      if (!b.this_run) return 'other';
      if (b.name === defaultBranch || /^(main|master|release|integration)(\/|$)/.test(b.name)) return 'protected';
      if (list().some(w => w.branch === b.name)) return 'attached';
      if (git(dir, 'rev-parse', '--verify', 'refs/heads/' + b.name) !== b.head) return 'changed';
    }, () => git(dir, 'branch', '-D', '--', b.name));
  }
  return { dry_run: !apply, actions, ok: inspect().ok };
}

if (isMain(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: {
      pr: { type: 'string' }, apply: { type: 'boolean' }, 'dry-run': { type: 'boolean' },
    } });
    if (!/^[1-9]\d*$/.test(values.pr) || !!values.apply === !!values['dry-run']) throw Error();
    const dir = realpathSync(process.cwd());
    const gh = (...args) => JSON.parse(execFileSync('gh', args, { encoding: 'utf8', stdio: 'pipe' }));
    const repo = gh('repo', 'view', '--json', 'nameWithOwner,defaultBranchRef');
    const origin = git(dir, 'remote', 'get-url', 'origin').replace(/\.git$/, '').toLowerCase();
    if (!origin.endsWith('/' + repo.nameWithOwner.toLowerCase()) &&
        !origin.endsWith(':' + repo.nameWithOwner.toLowerCase())) throw Error();
    const pr = gh('pr', 'view', values.pr, '--repo', repo.nameWithOwner, '--json', 'state,headRefOid,baseRefOid,baseRefName');
    if (pr.state !== 'MERGED' || pr.baseRefName !== repo.defaultBranchRef.name) throw Error();
    for (const oid of [pr.baseRefOid, pr.headRefOid]) {
      if (!/^[0-9a-f]{40}$/.test(oid)) throw Error();
      try { git(dir, 'rev-parse', '--verify', oid + '^{commit}'); }
      catch {
        console.error('本地缺少 PR 基线或末端提交，请先 git fetch origin 并取回该 PR 的 head 后重试');
        throw Error();
      }
    }
    const result = cleanLocal(dir, { head: pr.headRefOid, base: pr.baseRefOid,
      defaultBranch: repo.defaultBranchRef.name, apply: values.apply });
    console.log(JSON.stringify(result));
    if (values.apply && !result.ok) process.exitCode = 1;
  } catch {
    console.error('请在目标仓核对已合入默认分支的 PR、提交历史及参数 --pr <号> (--dry-run | --apply)');
    process.exitCode = 2;
  }
}
