import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { assets } from '../lib/assets.mjs';
import { checkIndex } from '../../templates/repo/media.mjs';
import { validateFilm } from '../lib/film.mjs';
import { expandHome, parseCliArgs, EXIT_CODES, VsError } from '../lib/paths.mjs';

export const summary = '检查本机视频仓并回写当前 PR 提交状态';
export const usage = 'vs.mjs pr-check --project <视频仓> --repo <owner/repo> --pr <号> [--json]';

export async function checkPr(root, repo, number, gh) {
  if (typeof repo !== 'string' || !/^(?!\.{1,2}\/)[\w.-]+\/(?!\.{1,2}$)[\w.-]+$/.test(repo) ||
      !/^[1-9]\d*$/.test(number)) throw new VsError(2, 'INVALID_PR', usage);
  const endpoint = 'repos/' + repo;
  const repoMeta = gh(endpoint);
  if (repoMeta?.private !== true || repoMeta.full_name !== repo)
    throw new VsError(2, 'INVALID_PR', '需要匹配的私有仓');
  const head = () => {
    const pr = gh(endpoint + '/pulls/' + number);
    if (pr.state !== 'open' || pr.base?.repo?.private !== true ||
        pr.base?.repo?.full_name !== repo || pr.head?.repo?.full_name !== repo ||
        !/^[a-f0-9]{40}$/.test(pr.head.sha)) throw new VsError(2, 'INVALID_PR', '需要私有仓内未关闭的 PR');
    return pr.head.sha;
  };
  const sha = head();
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  function verifyCheckout() {
    if (git('rev-parse', '--show-prefix') || git('rev-parse', 'HEAD') !== sha ||
        git('status', '--porcelain', '--untracked-files=all')) throw new VsError(2, 'INVALID_PR', '请检出当前 PR 并保持工作区干净');
    git('ls-files', '--error-unmatch', 'assets.json');
  }
  let error;
  try {
    verifyCheckout();
    checkIndex(root);
    const result = await assets(root, 'check');
    if (!result.ok) throw new VsError(2, 'INVALID_PR', JSON.stringify(result));
    for (const entry of readdirSync(join(root, 'films'), { withFileTypes: true })) {
      if (entry.isDirectory()) validateFilm(join(root, 'films', entry.name));
    }
    verifyCheckout();
    if (head() !== sha) throw new VsError(2, 'INVALID_PR', '检查期间 PR 已更新，请重新检查');
  } catch (err) {
    error = err instanceof VsError ? err : new VsError(2, 'INVALID_PR', err.message);
  }
  const state = error ? 'failure' : 'success';
  const receipt = gh(endpoint + '/statuses/' + sha, '-f', 'state=' + state, '-f', 'context=video/local');
  if (receipt.state !== state || receipt.context !== 'video/local') throw new VsError(2, 'INVALID_PR', '无法确认写回状态');
  if (error) throw error;
  return { ok: true, sha, state };
}

export async function run(argv) {
  const { flags } = parseCliArgs(argv, { booleanFlags: ['json', 'help'] });
  if (flags.help) {
    console.log(usage);
    return EXIT_CODES.OK;
  }
  const { project, repo, pr } = flags;
  if (![project, repo, pr].every(value => typeof value === 'string' && value.trim())) throw new VsError(2, 'INVALID_PR', usage);
  const result = await checkPr(resolve(expandHome(project)), repo, pr, (...args) =>
    JSON.parse(execFileSync('gh', ['api', ...args], { encoding: 'utf8' })));
  console.log(JSON.stringify(result));
  return EXIT_CODES.OK;
}
