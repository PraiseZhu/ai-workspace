import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..');
const HOOK = join(REPO_ROOT, 'claude/scripts/pre-commit-generic.sh');
const PREVIOUS_HOOK_COMMIT = 'f3f74c4e';
const PREVIOUS_HOOK_HASH = 'ce9d0fae6d76de5e373709242f654deedf5d8542fdc879fbffc221af55566a35';
const EXPECTED_EMAIL = '290989140+PraiseZhu@users.noreply.github.com';
const ONE_MB = 1048576;

function baseEnv(homeBase, overrides = {}) {
  return {
    ...process.env,
    HOME: join(homeBase, 'home'),
    GIT_AUTHOR_NAME: 'PraiseZhu',
    GIT_AUTHOR_EMAIL: EXPECTED_EMAIL,
    GIT_COMMITTER_NAME: 'PraiseZhu',
    GIT_COMMITTER_EMAIL: EXPECTED_EMAIL,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'commit.gpgsign',
    GIT_CONFIG_VALUE_0: 'false',
    ...overrides,
  };
}

function loadPreviousHookBytes() {
  const show = spawnSync('git', ['-C', REPO_ROOT, 'show', `${PREVIOUS_HOOK_COMMIT}:claude/scripts/pre-commit-generic.sh`], {
    encoding: null,
  });
  assert.equal(
    show.status,
    0,
    `无法从 git 历史读取改前钩子 ${PREVIOUS_HOOK_COMMIT}:claude/scripts/pre-commit-generic.sh（禁止静默回退到其他版本）: ${show.stderr?.toString('utf8') ?? ''}`,
  );
  const actualHash = createHash('sha256').update(show.stdout).digest('hex');
  assert.equal(
    actualHash,
    PREVIOUS_HOOK_HASH,
    `改前钩子 ${PREVIOUS_HOOK_COMMIT} 哈希不符：预期 ${PREVIOUS_HOOK_HASH}，实得 ${actualHash}`,
  );
  return show.stdout;
}

function installHook(repoDir, hookBytes) {
  const hooksDir = join(repoDir, '.git', 'hooks');
  mkdirSync(hooksDir, { recursive: true });
  const dst = join(hooksDir, 'pre-commit');
  writeFileSync(dst, hookBytes);
  chmodSync(dst, 0o755);
}

function writeRel(root, rel, content) {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function git(repoDir, args, { envBase = repoDir, envOverrides = {}, allowFail = false } = {}) {
  const res = spawnSync('git', ['-C', repoDir, ...args], {
    encoding: 'utf8',
    env: baseEnv(envBase, envOverrides),
  });
  if (!allowFail && res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${res.status}):\n${res.stdout}\n${res.stderr}`);
  }
  return res;
}

function sizedText(bytes, fill = 'a', suffix = '') {
  assert.ok(bytes >= suffix.length);
  return fill.repeat(bytes - suffix.length) + suffix;
}

function makeFakeSecret(tag) {
  // 动态拼接，避免源码静态密钥扫描误报
  return ['sk', '-', tag, 'A1B2C3D4E5F6G7H8I9J0K1L2'].join('');
}

/**
 * 搭建带本地 bare 远端的夹具仓：
 * - base 提交在 main（并推到 origin/main）
 * - upstream 分支引入 >1 MiB 文件、credentials 命名文件、含 secret 模式文件与冲突靶文件
 * - feature 分支（当前检出）基于 base 另有本地提交
 */
function setupPublishedMergeFixture(t, { hookBytes = readFileSync(HOOK), withConflict = false, pushUpstream = true } = {}) {
  const sandbox = mkdtempSync(join(tmpdir(), 'pre-commit-merge-'));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));
  const remote = join(sandbox, 'origin.git');
  const repo = join(sandbox, 'repo');

  execFileSync('git', ['init', '--bare', '-q', remote]);
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  git(repo, ['remote', 'add', 'origin', remote], { envBase: sandbox });

  writeRel(repo, 'README.md', '# base\n');
  if (withConflict) {
    writeRel(repo, 'config/credentials.shared.txt', 'line=base\n');
  }
  git(repo, ['add', '.'], { envBase: sandbox });
  git(repo, ['commit', '--no-verify', '-m', 'base'], { envBase: sandbox });
  git(repo, ['push', '-q', '-u', 'origin', 'main'], { envBase: sandbox });

  // upstream 分支：引入 >1 MiB 文件、credentials 文件（含空格和方括号路径）、含 secret 模式的原样文件
  git(repo, ['checkout', '-q', '-b', 'upstream-branch'], { envBase: sandbox });
  writeRel(repo, 'upstream/windows-sbom.json', sizedText(ONE_MB + 2048, 'b', '\n'));
  writeRel(repo, 'apps/host/credentials.ts', 'export const ok = true;\n');
  writeRel(repo, 'dir with space/credentials [1].txt', 'upstream-special\n');
  writeRel(repo, 'upstream/sample-secret.txt', `const demo = "${makeFakeSecret('pub')}";\n`);
  if (withConflict) {
    writeRel(repo, 'config/credentials.shared.txt', 'line=upstream\n');
  }
  git(repo, ['add', '.'], { envBase: sandbox });
  git(repo, ['commit', '--no-verify', '-m', 'upstream changes'], { envBase: sandbox });
  if (pushUpstream) {
    git(repo, ['push', '-q', '-u', 'origin', 'upstream-branch'], { envBase: sandbox });
  }

  // feature 分支：基于 main 另做普通提交
  git(repo, ['checkout', '-q', '-b', 'feature', 'main'], { envBase: sandbox });
  writeRel(repo, 'feature.txt', 'feature change\n');
  if (withConflict) {
    writeRel(repo, 'config/credentials.shared.txt', 'line=feature\n');
  }
  git(repo, ['add', '.'], { envBase: sandbox });
  git(repo, ['commit', '--no-verify', '-m', 'feature change'], { envBase: sandbox });

  installHook(repo, hookBytes);
  return { sandbox, remote, repo };
}

test('SC1：合并已推远端含 >1 MiB 文件、credentials 命名文件与 secret 模式文件的分支，新版放行而改前版本拦截', (t) => {
  // 1. 新版钩子：不带 --no-verify 的 git commit 退出 0
  const { sandbox, repo } = setupPublishedMergeFixture(t, { hookBytes: readFileSync(HOOK) });
  git(repo, ['merge', '--no-commit', '--no-ff', 'origin/upstream-branch'], { envBase: sandbox });
  const newRes = git(repo, ['commit', '-m', 'merge published upstream'], { envBase: sandbox, allowFail: true });
  assert.equal(newRes.status, 0, newRes.stdout + newRes.stderr);

  // 2. 改前版本钩子（撤修对照）：同一夹具与同一合并命令退出 1，并报大文件、敏感文件名与疑似 secret
  const prevBytes = loadPreviousHookBytes();
  const prevFixture = setupPublishedMergeFixture(t, { hookBytes: prevBytes });
  git(prevFixture.repo, ['merge', '--no-commit', '--no-ff', 'origin/upstream-branch'], { envBase: prevFixture.sandbox });
  const oldRes = git(prevFixture.repo, ['commit', '-m', 'merge published upstream'], { envBase: prevFixture.sandbox, allowFail: true });
  assert.equal(oldRes.status, 1, oldRes.stdout + oldRes.stderr);
  const oldOut = oldRes.stdout + oldRes.stderr;
  assert.match(oldOut, /大文件.*upstream\/windows-sbom\.json/);
  assert.match(oldOut, /敏感文件名/);
  assert.match(oldOut, /apps\/host\/credentials\.ts/);
  assert.match(oldOut, /疑似 secret 在: upstream\/sample-secret\.txt/);
});

test('SC1 边界：合并后索引与已发布 MERGE_HEAD 完全无差异（mh-diff 为空）及 linked worktree 中均正常放行', (t) => {
  const sandbox = mkdtempSync(join(tmpdir(), 'pre-commit-merge-wt-'));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));
  const remote = join(sandbox, 'origin.git');
  const repo = join(sandbox, 'repo');
  const wt = join(sandbox, 'wt');

  execFileSync('git', ['init', '--bare', '-q', remote]);
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  git(repo, ['remote', 'add', 'origin', remote], { envBase: sandbox });
  writeRel(repo, 'base.txt', 'base\n');
  git(repo, ['add', '.'], { envBase: sandbox });
  git(repo, ['commit', '--no-verify', '-m', 'base'], { envBase: sandbox });
  git(repo, ['push', '-q', '-u', 'origin', 'main'], { envBase: sandbox });

  // upstream 在 main 之上新增大文件与 credentials 文件；feature 没有额外文件，合并后 index 与 MERGE_HEAD 差异为空
  git(repo, ['checkout', '-q', '-b', 'upstream-only'], { envBase: sandbox });
  writeRel(repo, 'upstream/large.bin', sizedText(ONE_MB + 128, 'z', '\n'));
  writeRel(repo, 'upstream/credentials.json', '{"pub":true}\n');
  git(repo, ['add', '.'], { envBase: sandbox });
  git(repo, ['commit', '--no-verify', '-m', 'upstream only'], { envBase: sandbox });
  git(repo, ['push', '-q', '-u', 'origin', 'upstream-only'], { envBase: sandbox });

  git(repo, ['checkout', '-q', 'main'], { envBase: sandbox });
  installHook(repo, readFileSync(HOOK));
  git(repo, ['worktree', 'add', '-q', '-b', 'wt-branch', wt, 'main'], { envBase: sandbox });

  git(wt, ['merge', '--no-commit', '--no-ff', 'origin/upstream-only'], { envBase: sandbox });
  const res = git(wt, ['commit', '-m', 'merge in worktree with empty mh-diff'], { envBase: sandbox, allowFail: true });
  assert.equal(res.status, 0, res.stdout + res.stderr);
});

test('SC2：同一已发布合并里另暂存我方新建的 credentials.json 或含 secret 文件，只报我方文件不报上游原样文件', (t) => {
  // 2a：另暂存我方新建的 credentials.json
  const f1 = setupPublishedMergeFixture(t);
  git(f1.repo, ['merge', '--no-commit', '--no-ff', 'origin/upstream-branch'], { envBase: f1.sandbox });
  writeRel(f1.repo, 'credentials.json', '{"local":true}\n');
  git(f1.repo, ['add', 'credentials.json'], { envBase: f1.sandbox });
  const resName = git(f1.repo, ['commit', '-m', 'merge plus local credentials'], { envBase: f1.sandbox, allowFail: true });
  assert.equal(resName.status, 1, resName.stdout + resName.stderr);
  const outName = resName.stdout + resName.stderr;
  assert.match(outName, /敏感文件名/);
  assert.match(outName, /credentials\.json/);
  assert.doesNotMatch(outName, /apps\/host\/credentials\.ts/);
  assert.doesNotMatch(outName, /upstream\/windows-sbom\.json/);
  assert.doesNotMatch(outName, /upstream\/sample-secret\.txt/);

  // 2b：另暂存我方新建含 secret 模式的文件
  const f2 = setupPublishedMergeFixture(t);
  git(f2.repo, ['merge', '--no-commit', '--no-ff', 'origin/upstream-branch'], { envBase: f2.sandbox });
  writeRel(f2.repo, 'mine/leak.txt', `token="${makeFakeSecret('mine')}"\n`);
  git(f2.repo, ['add', 'mine/leak.txt'], { envBase: f2.sandbox });
  const resSecret = git(f2.repo, ['commit', '-m', 'merge plus local secret'], { envBase: f2.sandbox, allowFail: true });
  assert.equal(resSecret.status, 1, resSecret.stdout + resSecret.stderr);
  const outSecret = resSecret.stdout + resSecret.stderr;
  assert.match(outSecret, /疑似 secret 在: mine\/leak\.txt/);
  assert.doesNotMatch(outSecret, /upstream\/sample-secret\.txt/);
  assert.doesNotMatch(outSecret, /apps\/host\/credentials\.ts/);
  assert.doesNotMatch(outSecret, /upstream\/windows-sbom\.json/);

  // 2c：复制上游大文件到不同路径仍拦截（必须同路径逐字相同）
  const f3 = setupPublishedMergeFixture(t);
  git(f3.repo, ['merge', '--no-commit', '--no-ff', 'origin/upstream-branch'], { envBase: f3.sandbox });
  writeRel(f3.repo, 'mine/copied-sbom.json', readFileSync(join(f3.repo, 'upstream/windows-sbom.json')));
  git(f3.repo, ['add', 'mine/copied-sbom.json'], { envBase: f3.sandbox });
  const resCopy = git(f3.repo, ['commit', '-m', 'merge plus copied large'], { envBase: f3.sandbox, allowFail: true });
  assert.equal(resCopy.status, 1, resCopy.stdout + resCopy.stderr);
  const outCopy = resCopy.stdout + resCopy.stderr;
  assert.match(outCopy, /大文件.*mine\/copied-sbom\.json/);
  assert.doesNotMatch(outCopy, /upstream\/windows-sbom\.json/);
});

test('SC2：冲突解决后内容与 MERGE_HEAD 不同的敏感命名文件仍拦；原样采用 MERGE_HEAD 版本时放行', (t) => {
  // 冲突解决后合入双方内容（与 MERGE_HEAD 不同）→ 仍拦截 config/credentials.shared.txt，不报上游原样文件
  const fDiff = setupPublishedMergeFixture(t, { withConflict: true });
  const mergeRes = git(fDiff.repo, ['merge', '--no-commit', '--no-ff', 'origin/upstream-branch'], { envBase: fDiff.sandbox, allowFail: true });
  assert.notEqual(mergeRes.status, 0, '预期触发合并冲突');
  writeRel(fDiff.repo, 'config/credentials.shared.txt', 'line=feature+upstream\n');
  git(fDiff.repo, ['add', 'config/credentials.shared.txt'], { envBase: fDiff.sandbox });
  const commitDiff = git(fDiff.repo, ['commit', '-m', 'resolve conflict with merged content'], { envBase: fDiff.sandbox, allowFail: true });
  assert.equal(commitDiff.status, 1, commitDiff.stdout + commitDiff.stderr);
  const outDiff = commitDiff.stdout + commitDiff.stderr;
  assert.match(outDiff, /敏感文件名/);
  assert.match(outDiff, /config\/credentials\.shared\.txt/);
  assert.doesNotMatch(outDiff, /apps\/host\/credentials\.ts/);
  assert.doesNotMatch(outDiff, /upstream\/windows-sbom\.json/);

  // 冲突解决后直接采用 MERGE_HEAD 原样版本（--theirs）→ 逐字相同，放行
  const fTheirs = setupPublishedMergeFixture(t, { withConflict: true });
  const mergeRes2 = git(fTheirs.repo, ['merge', '--no-commit', '--no-ff', 'origin/upstream-branch'], { envBase: fTheirs.sandbox, allowFail: true });
  assert.notEqual(mergeRes2.status, 0, '预期触发合并冲突');
  git(fTheirs.repo, ['checkout', '--theirs', '--', 'config/credentials.shared.txt'], { envBase: fTheirs.sandbox });
  git(fTheirs.repo, ['add', 'config/credentials.shared.txt'], { envBase: fTheirs.sandbox });
  const commitTheirs = git(fTheirs.repo, ['commit', '-m', 'resolve conflict using theirs'], { envBase: fTheirs.sandbox, allowFail: true });
  assert.equal(commitTheirs.status, 0, commitTheirs.stdout + commitTheirs.stderr);
});

test('SC3：合并本地未发布分支（MERGE_HEAD 不被任何远端跟踪分支包含）时，拦截输出与改前逐字相同', (t) => {
  const prevBytes = loadPreviousHookBytes();
  const newBytes = readFileSync(HOOK);

  const fOld = setupPublishedMergeFixture(t, { hookBytes: prevBytes, pushUpstream: false });
  git(fOld.repo, ['merge', '--no-commit', '--no-ff', 'upstream-branch'], { envBase: fOld.sandbox });
  const oldRes = git(fOld.repo, ['commit', '-m', 'merge unpublished'], { envBase: fOld.sandbox, allowFail: true });

  const fNew = setupPublishedMergeFixture(t, { hookBytes: newBytes, pushUpstream: false });
  git(fNew.repo, ['merge', '--no-commit', '--no-ff', 'upstream-branch'], { envBase: fNew.sandbox });
  const newRes = git(fNew.repo, ['commit', '-m', 'merge unpublished'], { envBase: fNew.sandbox, allowFail: true });

  assert.equal(oldRes.status, 1, oldRes.stdout + oldRes.stderr);
  assert.equal(newRes.status, 1, newRes.stdout + newRes.stderr);
  assert.equal(newRes.stdout, oldRes.stdout, '合并未发布分支时 stdout 必须与改前逐字相同');
  assert.equal(newRes.stderr, oldRes.stderr, '合并未发布分支时 stderr 必须与改前逐字相同');
  assert.match(newRes.stdout + newRes.stderr, /大文件.*upstream\/windows-sbom\.json/);
  assert.match(newRes.stdout + newRes.stderr, /apps\/host\/credentials\.ts/);
  assert.match(newRes.stdout + newRes.stderr, /疑似 secret 在: upstream\/sample-secret\.txt/);

  // 远端分支已有旧提交，本地分支在其上再加未推送提交：合并该未推送提交同样不得豁免
  const fAhead = setupPublishedMergeFixture(t, { hookBytes: newBytes, pushUpstream: true });
  git(fAhead.repo, ['checkout', '-q', 'upstream-branch'], { envBase: fAhead.sandbox });
  writeRel(fAhead.repo, 'local-unpushed.txt', 'extra\n');
  git(fAhead.repo, ['add', 'local-unpushed.txt'], { envBase: fAhead.sandbox });
  git(fAhead.repo, ['commit', '--no-verify', '-m', 'local ahead'], { envBase: fAhead.sandbox });
  git(fAhead.repo, ['checkout', '-q', 'feature'], { envBase: fAhead.sandbox });
  git(fAhead.repo, ['merge', '--no-commit', '--no-ff', 'upstream-branch'], { envBase: fAhead.sandbox });
  const aheadRes = git(fAhead.repo, ['commit', '-m', 'merge local ahead'], { envBase: fAhead.sandbox, allowFail: true });
  assert.equal(aheadRes.status, 1, aheadRes.stdout + aheadRes.stderr);
  assert.match(aheadRes.stdout + aheadRes.stderr, /大文件.*upstream\/windows-sbom\.json/);
});

test('不改项保护：已发布合并提交里错误作者邮箱与暂存脚本语法错误照常拦截', (t) => {
  const fEmail = setupPublishedMergeFixture(t);
  git(fEmail.repo, ['merge', '--no-commit', '--no-ff', 'origin/upstream-branch'], { envBase: fEmail.sandbox });
  const emailRes = git(fEmail.repo, ['commit', '-m', 'bad email on merge'], {
    envBase: fEmail.sandbox,
    envOverrides: { GIT_AUTHOR_EMAIL: 'wrong@example.com' },
    allowFail: true,
  });
  assert.equal(emailRes.status, 1, emailRes.stdout + emailRes.stderr);
  assert.match(emailRes.stdout + emailRes.stderr, /作者邮箱必须是/);

  const fSyntax = setupPublishedMergeFixture(t);
  git(fSyntax.repo, ['merge', '--no-commit', '--no-ff', 'origin/upstream-branch'], { envBase: fSyntax.sandbox });
  writeRel(fSyntax.repo, 'broken.mjs', 'export const x = (\n');
  git(fSyntax.repo, ['add', 'broken.mjs'], { envBase: fSyntax.sandbox });
  const syntaxRes = git(fSyntax.repo, ['commit', '-m', 'bad syntax on merge'], { envBase: fSyntax.sandbox, allowFail: true });
  assert.equal(syntaxRes.status, 1, syntaxRes.stdout + syntaxRes.stderr);
  assert.match(syntaxRes.stdout + syntaxRes.stderr, /语法错误（node --check）: broken\.mjs/);
});
