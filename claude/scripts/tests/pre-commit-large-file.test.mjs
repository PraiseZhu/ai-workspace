import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..');
const HOOK = join(REPO_ROOT, 'claude/scripts/pre-commit-generic.sh');
const INSTALLER = join(REPO_ROOT, 'claude/scripts/install-pre-commit-hooks.sh');
const PUBLISHED_HOOK_FIXTURE = join(import.meta.dirname, 'fixtures', 'pre-commit-generic-v1.sh');
const EXPECTED_EMAIL = '290989140+PraiseZhu@users.noreply.github.com';
const PREV_GENERIC_HASH = 'e1556c598b7dccd032f0e165b8ba01f3b6275e4e625c4f7001c3058db86805b8';
const ONE_MB = 1048576;

function baseEnv(root, overrides = {}) {
  return {
    ...process.env,
    HOME: join(root, 'home'),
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

function makeRepo(t) {
  const root = mkdtempSync(join(tmpdir(), 'pre-commit-large-file-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', root]);
  mkdirSync(join(root, '.git', 'hooks'), { recursive: true });
  writeFileSync(join(root, '.git', 'hooks', 'pre-commit'), readFileSync(HOOK));
  chmodSync(join(root, '.git', 'hooks', 'pre-commit'), 0o755);
  return root;
}

function commitRepo(root, message, { noVerify = false, envOverrides = {} } = {}) {
  const args = ['-C', root, 'commit'];
  if (noVerify) args.push('--no-verify');
  args.push('-m', message);
  return spawnSync('git', args, {
    encoding: 'utf8',
    env: baseEnv(root, envOverrides),
  });
}

function sizedText(bytes, fill = 'a', suffix = '') {
  assert.ok(bytes >= suffix.length, 'bytes must cover suffix length');
  return fill.repeat(bytes - suffix.length) + suffix;
}

test('SC1 规则 1 + 首次提交：新增或复制超过 1 MB 的文件一律拦截（含首次提交、diff.renames=copies、改名放大与类型变更），未超过 1 MB 放行', (t) => {
  // 首次提交（无 HEAD）：>1 MB 拦截
  const unbornBlock = makeRepo(t);
  writeFileSync(join(unbornBlock, 'first-big.txt'), sizedText(ONE_MB + 1));
  execFileSync('git', ['-C', unbornBlock, 'add', 'first-big.txt']);
  const unbornBlockRes = commitRepo(unbornBlock, 'initial big');
  assert.equal(unbornBlockRes.status, 1, unbornBlockRes.stdout + unbornBlockRes.stderr);
  assert.match(unbornBlockRes.stdout + unbornBlockRes.stderr, /大文件.*first-big\.txt/);

  // 首次提交（无 HEAD）：正好 1 MB 放行
  const unbornAllow = makeRepo(t);
  writeFileSync(join(unbornAllow, 'first-exact.txt'), sizedText(ONE_MB));
  execFileSync('git', ['-C', unbornAllow, 'add', 'first-exact.txt']);
  const unbornAllowRes = commitRepo(unbornAllow, 'initial exact 1mb');
  assert.equal(unbornAllowRes.status, 0, unbornAllowRes.stdout + unbornAllowRes.stderr);

  // 已有 HEAD：新增 >1 MB 拦截，新增 <=1 MB 放行
  const repo = makeRepo(t);
  execFileSync('git', ['-C', repo, 'config', 'diff.renames', 'copies']);
  writeFileSync(join(repo, 'seed-large.txt'), sizedText(ONE_MB + 64, 'x'));
  writeFileSync(join(repo, 'seed-small.txt'), sizedText(1024, 's'));
  symlinkSync('seed-small.txt', join(repo, 'link-to-file.txt'));
  execFileSync('git', ['-C', repo, 'add', 'seed-large.txt', 'seed-small.txt', 'link-to-file.txt']);
  const seed = commitRepo(repo, 'seed', { noVerify: true });
  assert.equal(seed.status, 0, seed.stdout + seed.stderr);

  // 新增 <=1 MB：放行
  writeFileSync(join(repo, 'added-exact.txt'), sizedText(ONE_MB, 'b'));
  execFileSync('git', ['-C', repo, 'add', 'added-exact.txt']);
  const addSmall = commitRepo(repo, 'add exact 1mb');
  assert.equal(addSmall.status, 0, addSmall.stdout + addSmall.stderr);

  // 复制 <=1 MB：放行
  writeFileSync(join(repo, 'copied-exact.txt'), readFileSync(join(repo, 'added-exact.txt')));
  execFileSync('git', ['-C', repo, 'add', 'copied-exact.txt']);
  const copySmall = commitRepo(repo, 'copy exact 1mb');
  assert.equal(copySmall.status, 0, copySmall.stdout + copySmall.stderr);

  // 新增 >1 MB：拦
  writeFileSync(join(repo, 'added-big.txt'), sizedText(ONE_MB + 1, 'c'));
  execFileSync('git', ['-C', repo, 'add', 'added-big.txt']);
  const addBig = commitRepo(repo, 'add big');
  assert.equal(addBig.status, 1, addBig.stdout + addBig.stderr);
  assert.match(addBig.stdout + addBig.stderr, /大文件.*added-big\.txt/);
  execFileSync('git', ['-C', repo, 'reset', '--quiet']);
  unlinkSync(join(repo, 'added-big.txt'));

  // 复制已有 >1 MB 文件（即使开启 diff.renames=copies）：拦
  writeFileSync(join(repo, 'copied-large.txt'), readFileSync(join(repo, 'seed-large.txt')));
  execFileSync('git', ['-C', repo, 'add', 'copied-large.txt']);
  const copyBig = commitRepo(repo, 'copy big');
  assert.equal(copyBig.status, 1, copyBig.stdout + copyBig.stderr);
  assert.match(copyBig.stdout + copyBig.stderr, /大文件.*copied-large\.txt/);
  execFileSync('git', ['-C', repo, 'reset', '--quiet']);
  unlinkSync(join(repo, 'copied-large.txt'));

  // 改名后再放大（<=1 MB 改名并放大到 >1 MB，含低相似度拆成 A 与高相似度 R* 两种情况）：均拦
  execFileSync('git', ['-C', repo, 'mv', 'seed-small.txt', 'renamed-enlarged.txt']);
  writeFileSync(join(repo, 'renamed-enlarged.txt'), sizedText(ONE_MB + 128, 'r'));
  execFileSync('git', ['-C', repo, 'add', 'renamed-enlarged.txt']);
  const renameEnlarge = commitRepo(repo, 'rename and enlarge');
  assert.equal(renameEnlarge.status, 1, renameEnlarge.stdout + renameEnlarge.stderr);
  assert.match(renameEnlarge.stdout + renameEnlarge.stderr, /大文件.*renamed-enlarged\.txt/);
  execFileSync('git', ['-C', repo, 'reset', '--hard', 'HEAD', '--quiet']);

  // 高相似度改名后放大（HEAD 正好 1 MB，改名后在末尾追加 1 字节 -> git 识别为 R99，旧大小 <=1 MB 仍须拦）
  execFileSync('git', ['-C', repo, 'mv', 'added-exact.txt', 'renamed-similar-enlarged.txt']);
  writeFileSync(join(repo, 'renamed-similar-enlarged.txt'), sizedText(ONE_MB + 1, 'b'));
  execFileSync('git', ['-C', repo, 'add', 'renamed-similar-enlarged.txt']);
  const statusRaw = execFileSync('git', ['-C', repo, '-c', 'diff.renames=true', 'diff', '--cached', '--raw', '-M'], { encoding: 'utf8' });
  assert.match(statusRaw, / R\d+\tadded-exact\.txt\trenamed-similar-enlarged\.txt/);
  const renameSimilarEnlarge = commitRepo(repo, 'rename similar and enlarge');
  assert.equal(renameSimilarEnlarge.status, 1, renameSimilarEnlarge.stdout + renameSimilarEnlarge.stderr);
  assert.match(renameSimilarEnlarge.stdout + renameSimilarEnlarge.stderr, /大文件.*renamed-similar-enlarged\.txt/);
  execFileSync('git', ['-C', repo, 'reset', '--hard', 'HEAD', '--quiet']);

  // 符号链接替换为 >1 MB 普通文件（typechange T）：拦
  unlinkSync(join(repo, 'link-to-file.txt'));
  writeFileSync(join(repo, 'link-to-file.txt'), sizedText(ONE_MB + 32, 't'));
  execFileSync('git', ['-C', repo, 'add', 'link-to-file.txt']);
  const typechangeBig = commitRepo(repo, 'typechange to big');
  assert.equal(typechangeBig.status, 1, typechangeBig.stdout + typechangeBig.stderr);
  assert.match(typechangeBig.stdout + typechangeBig.stderr, /大文件.*link-to-file\.txt/);
});

test('SC1 规则 2：修改的文件上一次提交未超过 1 MB，本次超过 1 MB 拦截（含部分暂存），仍未超过 1 MB 放行', (t) => {
  const repo = makeRepo(t);
  writeFileSync(join(repo, 'grow.txt'), sizedText(ONE_MB, 'g'));
  execFileSync('git', ['-C', repo, 'add', 'grow.txt']);
  const seed = commitRepo(repo, 'seed exact 1mb');
  assert.equal(seed.status, 0, seed.stdout + seed.stderr);

  // 反例：修改后仍 <=1 MB，放行
  writeFileSync(join(repo, 'grow.txt'), sizedText(ONE_MB, 'h'));
  execFileSync('git', ['-C', repo, 'add', 'grow.txt']);
  const staySmall = commitRepo(repo, 'still 1mb');
  assert.equal(staySmall.status, 0, staySmall.stdout + staySmall.stderr);

  // 正例：从 1 MB 增至 1 MB + 1 字节，拦截
  writeFileSync(join(repo, 'grow.txt'), sizedText(ONE_MB + 1, 'i'));
  execFileSync('git', ['-C', repo, 'add', 'grow.txt']);
  const grewOver = commitRepo(repo, 'grew over 1mb');
  assert.equal(grewOver.status, 1, grewOver.stdout + grewOver.stderr);
  assert.match(grewOver.stdout + grewOver.stderr, /大文件.*grow\.txt/);

  // 部分暂存回归：暂存 >1 MB 后把工作区改小，仍按暂存内容拦截
  writeFileSync(join(repo, 'grow.txt'), 'tiny in worktree\n');
  const stagedStillBig = commitRepo(repo, 'staged big but worktree small');
  assert.equal(stagedStillBig.status, 1, stagedStillBig.stdout + stagedStillBig.stderr);
  assert.match(stagedStillBig.stdout + stagedStillBig.stderr, /大文件.*grow\.txt/);
});

test('SC1 规则 3：修改上一次提交里就已超过 1 MB 的文件放行，同提交新带入的其他大文件仍被拦截', (t) => {
  const repo = makeRepo(t);
  const existingPath = 'legacy [1] script.txt';
  writeFileSync(join(repo, existingPath), sizedText(ONE_MB + 1, 'L'));
  execFileSync('git', ['-C', repo, '--literal-pathspecs', 'add', '--', existingPath]);
  const seed = commitRepo(repo, 'seed pre-existing large file', { noVerify: true });
  assert.equal(seed.status, 0, seed.stdout + seed.stderr);

  // 正例：修改既有 >1 MB 文件（体积增大仍 >1 MB），放行
  writeFileSync(join(repo, existingPath), sizedText(ONE_MB + 2048, 'M'));
  execFileSync('git', ['-C', repo, '--literal-pathspecs', 'add', '--', existingPath]);
  const editExisting = commitRepo(repo, 'edit existing large file');
  assert.equal(editExisting.status, 0, editExisting.stdout + editExisting.stderr);
  assert.doesNotMatch(editExisting.stdout + editExisting.stderr, /大文件/);

  // 反例：同一提交既改既有 >1 MB 文件又新增另一个 >1 MB 文件，拦新文件不拦旧文件
  writeFileSync(join(repo, existingPath), sizedText(ONE_MB + 4096, 'N'));
  writeFileSync(join(repo, 'brand-new-big.txt'), sizedText(ONE_MB + 10, 'B'));
  execFileSync('git', ['-C', repo, '--literal-pathspecs', 'add', '--', existingPath, 'brand-new-big.txt']);
  const mixed = commitRepo(repo, 'mixed existing and new large');
  assert.equal(mixed.status, 1, mixed.stdout + mixed.stderr);
  const out = mixed.stdout + mixed.stderr;
  assert.match(out, /大文件.*brand-new-big\.txt/);
  assert.doesNotMatch(out, /legacy \[1\] script\.txt/);
  execFileSync('git', ['-C', repo, 'reset', '--hard', 'HEAD', '--quiet']);

  // 回归 P2：纯改名（git mv）原本就超过 1 MB 的文件放行；改名并小幅修改既有 >1 MB 文件同样放行
  const renamedPath = 'renamed [2] script.txt';
  execFileSync('git', ['-C', repo, '--literal-pathspecs', 'mv', '--', existingPath, renamedPath]);
  const pureRename = commitRepo(repo, 'pure rename existing large file');
  assert.equal(pureRename.status, 0, pureRename.stdout + pureRename.stderr);
  assert.doesNotMatch(pureRename.stdout + pureRename.stderr, /大文件/);

  const renamedAgainPath = 'renamed-edited.txt';
  execFileSync('git', ['-C', repo, '--literal-pathspecs', 'mv', '--', renamedPath, renamedAgainPath]);
  writeFileSync(join(repo, renamedAgainPath), `${readFileSync(join(repo, renamedAgainPath), 'utf8')}extra\n`);
  execFileSync('git', ['-C', repo, 'add', renamedAgainPath]);
  const renameAndEdit = commitRepo(repo, 'rename and edit existing large file');
  assert.equal(renameAndEdit.status, 0, renameAndEdit.stdout + renameAndEdit.stderr);
  assert.doesNotMatch(renameAndEdit.stdout + renameAndEdit.stderr, /大文件/);
});

test('SC1 规则 4：读不到上一次提交里的大小时按新文件处理（>1 MB 拦截，<=1 MB 放行）', (t) => {
  const makeMissingOldBlobRepo = () => {
    const repo = makeRepo(t);
    writeFileSync(join(repo, 'tracked-large.txt'), sizedText(ONE_MB + 64, 'O'));
    execFileSync('git', ['-C', repo, 'add', 'tracked-large.txt']);
    const seed = commitRepo(repo, 'seed large', { noVerify: true });
    assert.equal(seed.status, 0, seed.stdout + seed.stderr);
    const oldOid = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD:tracked-large.txt'], { encoding: 'utf8' }).trim();
    const looseObj = join(repo, '.git', 'objects', oldOid.slice(0, 2), oldOid.slice(2));
    return { repo, looseObj };
  };

  // 正例：旧对象不可读且本次 >1 MB -> 照拦
  {
    const { repo, looseObj } = makeMissingOldBlobRepo();
    writeFileSync(join(repo, 'tracked-large.txt'), sizedText(ONE_MB + 128, 'P'));
    execFileSync('git', ['-C', repo, 'add', 'tracked-large.txt']);
    unlinkSync(looseObj);
    const res = commitRepo(repo, 'missing old blob still large');
    assert.equal(res.status, 1, res.stdout + res.stderr);
    assert.match(res.stdout + res.stderr, /大文件.*tracked-large\.txt/);
  }

  // 反例：旧对象不可读但本次 <=1 MB -> 按新文件处理，放行（-q 避免 git commit 后置 diffstat 读旧对象）
  {
    const { repo, looseObj } = makeMissingOldBlobRepo();
    const headBefore = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    writeFileSync(join(repo, 'tracked-large.txt'), sizedText(ONE_MB, 'Q'));
    execFileSync('git', ['-C', repo, 'add', 'tracked-large.txt']);
    unlinkSync(looseObj);
    const res = spawnSync('git', ['-C', repo, 'commit', '-q', '-m', 'missing old blob shrunk to 1mb'], {
      encoding: 'utf8',
      env: baseEnv(repo),
    });
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout + res.stderr, /pre-commit 检查通过/);
    assert.doesNotMatch(res.stdout + res.stderr, /大文件/);
    const headAfter = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    assert.notEqual(headAfter, headBefore);
  }
});

test('SC2：改动原本就超过 1 MB 的文件，同时带入假密钥或用错作者邮箱时仍被拦截且提示只有后者', (t) => {
  const repo = makeRepo(t);
  writeFileSync(join(repo, 'large-script.txt'), sizedText(ONE_MB + 512, 'k', '\n'));
  execFileSync('git', ['-C', repo, 'add', 'large-script.txt']);
  const seed = commitRepo(repo, 'seed large text', { noVerify: true });
  assert.equal(seed.status, 0, seed.stdout + seed.stderr);

  // 情况 1：带入假密钥（动态拼接避免触发源码静态扫描）
  const fakeSecret = ['sk', '-', 'demo', 'A1B2C3D4E5F6G7H8I9J0K1L2'].join('');
  writeFileSync(join(repo, 'large-script.txt'), sizedText(ONE_MB + 512, 'k', `\nconst token = "${fakeSecret}";\n`));
  execFileSync('git', ['-C', repo, 'add', 'large-script.txt']);
  const secretRes = commitRepo(repo, 'large edit with secret');
  assert.equal(secretRes.status, 1, secretRes.stdout + secretRes.stderr);
  const secretOut = secretRes.stdout + secretRes.stderr;
  assert.match(secretOut, /疑似 secret 在: large-script\.txt/);
  assert.doesNotMatch(secretOut, /大文件/);

  // 情况 2：去掉假密钥，改用错误作者邮箱
  writeFileSync(join(repo, 'large-script.txt'), sizedText(ONE_MB + 600, 'm', '\n'));
  execFileSync('git', ['-C', repo, 'add', 'large-script.txt']);
  const emailRes = commitRepo(repo, 'large edit with wrong email', {
    envOverrides: { GIT_AUTHOR_EMAIL: 'wrong@example.com' },
  });
  assert.equal(emailRes.status, 1, emailRes.stdout + emailRes.stderr);
  const emailOut = emailRes.stdout + emailRes.stderr;
  assert.match(emailOut, /作者邮箱必须是/);
  assert.doesNotMatch(emailOut, /大文件/);
});

test('SC3：装着上一版通用守卫的仓库自动更新到新版，自己定制过的守卫保持原样', (t) => {
  const installerText = readFileSync(INSTALLER, 'utf8');
  const newHookBytes = readFileSync(HOOK);
  const newHookHash = createHash('sha256').update(newHookBytes).digest('hex');
  assert.ok(installerText.includes(PREV_GENERIC_HASH), `KNOWN_GENERIC_HOOK_HASHES 应保留上一版哈希 ${PREV_GENERIC_HASH}`);
  assert.ok(installerText.includes(newHookHash), `KNOWN_GENERIC_HOOK_HASHES 应登记新版哈希 ${newHookHash}`);

  const root = mkdtempSync(join(tmpdir(), 'pre-commit-install-upgrade-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const projects = join(root, 'Claude', 'projects');
  const oldV1Proj = join(projects, 'Project OldV1');
  const prevProj = join(projects, 'Project PrevGeneric');
  const customMarkedProj = join(projects, 'Project CustomMarked');
  const customPlainProj = join(projects, 'Project CustomPlain');
  for (const dir of [oldV1Proj, prevProj, customMarkedProj, customPlainProj]) {
    mkdirSync(join(dir, '.git', 'hooks'), { recursive: true });
  }

  const currentShebang = newHookBytes.toString('utf8').split('\n', 1)[0];
  const oldV1Hook = readFileSync(PUBLISHED_HOOK_FIXTURE, 'utf8').replace(/^#![^\n]+/, currentShebang);
  writeFileSync(join(oldV1Proj, '.git', 'hooks', 'pre-commit'), oldV1Hook);

  // 若本地 git 历史包含上一版发布提交（507a2b73），直接验证该真实上一版副本升级；否则回退到已登记的历史通用副本
  const prevShow = spawnSync('git', ['-C', REPO_ROOT, 'show', '507a2b73:claude/scripts/pre-commit-generic.sh'], {
    encoding: null,
  });
  const prevHookBuf = prevShow.status === 0 && createHash('sha256').update(prevShow.stdout).digest('hex') === PREV_GENERIC_HASH
    ? prevShow.stdout
    : Buffer.from(oldV1Hook, 'utf8');
  writeFileSync(join(prevProj, '.git', 'hooks', 'pre-commit'), prevHookBuf);

  const customMarked = `${oldV1Hook}\n# local custom rule\n`;
  const customPlain = '#!/bin/sh\necho custom-hook\n';
  writeFileSync(join(customMarkedProj, '.git', 'hooks', 'pre-commit'), customMarked);
  writeFileSync(join(customPlainProj, '.git', 'hooks', 'pre-commit'), customPlain);

  const firstRun = spawnSync('bash', [INSTALLER, '--root', root], {
    encoding: 'utf8',
    env: { ...baseEnv(root), CLAUDE_HOME: join(REPO_ROOT, 'claude'), AI_AGENT_ROOT: root },
  });
  assert.equal(firstRun.status, 0, firstRun.stdout + firstRun.stderr);
  assert.deepEqual(readFileSync(join(oldV1Proj, '.git', 'hooks', 'pre-commit')), newHookBytes);
  assert.deepEqual(readFileSync(join(prevProj, '.git', 'hooks', 'pre-commit')), newHookBytes);
  assert.equal(readFileSync(join(customMarkedProj, '.git', 'hooks', 'pre-commit'), 'utf8'), customMarked);
  assert.equal(readFileSync(join(customPlainProj, '.git', 'hooks', 'pre-commit'), 'utf8'), customPlain);

  // 第二次运行应识别新版为最新并跳过，不误判为「本地已改」
  const secondRun = spawnSync('bash', [INSTALLER, '--root', root], {
    encoding: 'utf8',
    env: { ...baseEnv(root), CLAUDE_HOME: join(REPO_ROOT, 'claude'), AI_AGENT_ROOT: root },
  });
  assert.equal(secondRun.status, 0, secondRun.stdout + secondRun.stderr);
  assert.match(secondRun.stdout, /Project PrevGeneric: 已是最新（跳过）/);
  assert.match(secondRun.stdout, /Project CustomMarked: 本地已改，跳过/);
  assert.match(secondRun.stdout, /Project CustomPlain: 已有自定义 hook，跳过/);
});
