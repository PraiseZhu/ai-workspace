import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..');
const HOOK = join(REPO_ROOT, 'claude/scripts/pre-commit-generic.sh');
const INSTALLER = join(REPO_ROOT, 'claude/scripts/install-pre-commit-hooks.sh');
const EXPECTED_EMAIL = '290989140+PraiseZhu@users.noreply.github.com';

function baseEnv(root) {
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
  };
}

function makeRepo(t, originUrl) {
  const root = mkdtempSync(join(tmpdir(), 'pre-commit-exec-bit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', root]);
  if (originUrl) {
    execFileSync('git', ['-C', root, 'remote', 'add', 'origin', originUrl]);
  }
  mkdirSync(join(root, '.git', 'hooks'), { recursive: true });
  writeFileSync(join(root, '.git', 'hooks', 'pre-commit'), readFileSync(HOOK));
  chmodSync(join(root, '.git', 'hooks', 'pre-commit'), 0o755);
  return root;
}

function gitLsMode(root, path) {
  const out = execFileSync('git', ['-C', root, 'ls-files', '-s', '--', path], { encoding: 'utf8' }).trim();
  return out.split(/\s+/)[0] || null;
}

function gitTreeMode(root, path) {
  const out = execFileSync('git', ['-C', root, 'ls-tree', 'HEAD', '--', path], { encoding: 'utf8' }).trim();
  return out.split(/\s+/)[0] || null;
}

test('SC1：PraiseZhu 仓提交 100644 shebang 脚本自动补 100755、同步工作区模式、内容不变并打印「已补执行位」', (t) => {
  for (const origin of [
    'git@github.com:PraiseZhu/ai-workspace.git',
    'https://github.com/praisezhu/demo-repo.git',
    'ssh://git@ssh.github.com:443/PraiseZhu/demo-repo.git',
  ]) {
    const root = makeRepo(t, origin);
    const content = '#!/usr/bin/env bash\necho "hello from script"\n';
    const scriptPath = join(root, 'run-task.sh');
    writeFileSync(scriptPath, content, { mode: 0o644 });
    chmodSync(scriptPath, 0o644);
    execFileSync('git', ['-C', root, 'add', 'run-task.sh']);
    assert.equal(gitLsMode(root, 'run-task.sh'), '100644');

    const commit = spawnSync('git', ['-C', root, 'commit', '-m', 'add shebang script'], {
      encoding: 'utf8',
      env: baseEnv(root),
    });
    assert.equal(commit.status, 0, commit.stdout + commit.stderr);
    assert.match(commit.stdout + commit.stderr, /已补执行位/);
    assert.equal(gitLsMode(root, 'run-task.sh'), '100755');
    assert.equal(gitTreeMode(root, 'run-task.sh'), '100755');
    assert.equal((statSync(scriptPath).mode & 0o111) !== 0, true, '工作区文件应同步补上执行位');
    assert.equal(readFileSync(scriptPath, 'utf8'), content);
    assert.equal(execFileSync('git', ['-C', root, 'show', 'HEAD:run-task.sh'], { encoding: 'utf8' }), content);
  }
});

test('SC1：跳过符号链接、已删除文件、无 shebang 文件与已有 100755 文件，不改内容也不拦提交', (t) => {
  const root = makeRepo(t, 'git@github.com:PraiseZhu/demo.git');
  const plain = 'plain text without shebang\n';
  const target = '#!/usr/bin/env node\nconsole.log(1);\n';
  const toDelete = '#!/usr/bin/env bash\necho bye\n';
  writeFileSync(join(root, 'to-delete.sh'), toDelete, { mode: 0o644 });
  writeFileSync(join(root, 'already-exec.sh'), target, { mode: 0o755 });
  chmodSync(join(root, 'already-exec.sh'), 0o755);
  execFileSync('git', ['-C', root, 'add', 'to-delete.sh', 'already-exec.sh']);
  execFileSync('git', ['-C', root, 'commit', '--no-verify', '-m', 'seed'], { env: baseEnv(root), stdio: 'ignore' });

  writeFileSync(join(root, 'notes.txt'), plain, { mode: 0o644 });
  chmodSync(join(root, 'notes.txt'), 0o644);
  symlinkSync('already-exec.sh', join(root, 'link-to-script.sh'));
  execFileSync('git', ['-C', root, 'rm', '-q', 'to-delete.sh']);
  execFileSync('git', ['-C', root, 'add', 'notes.txt', 'link-to-script.sh']);

  const commit = spawnSync('git', ['-C', root, 'commit', '-m', 'non-target files'], {
    encoding: 'utf8',
    env: baseEnv(root),
  });
  assert.equal(commit.status, 0, commit.stdout + commit.stderr);
  assert.doesNotMatch(commit.stdout + commit.stderr, /已补执行位/);
  assert.equal(gitTreeMode(root, 'notes.txt'), '100644');
  assert.equal(gitTreeMode(root, 'link-to-script.sh'), '120000');
  assert.equal(gitTreeMode(root, 'to-delete.sh'), null);
  assert.equal(readFileSync(join(root, 'notes.txt'), 'utf8'), plain);
});

test('SC1：origin 为 xindong 等非 PraiseZhu 仓或无 origin 时不改模式、不打「已补执行位」', (t) => {
  for (const origin of [
    'git@github.com:xindong/cindy-mivo-plugin.git',
    'https://github.com/PraiseZhu2/not-personal.git',
    'git@gitlab.example.com:PraiseZhu/other-host.git',
    null,
  ]) {
    const root = makeRepo(t, origin);
    const content = '#!/usr/bin/env bash\necho "external"\n';
    const scriptPath = join(root, 'ext.sh');
    writeFileSync(scriptPath, content, { mode: 0o644 });
    chmodSync(scriptPath, 0o644);
    execFileSync('git', ['-C', root, 'add', 'ext.sh']);

    const commit = spawnSync('git', ['-C', root, 'commit', '-m', 'add external script'], {
      encoding: 'utf8',
      env: baseEnv(root),
    });
    assert.equal(commit.status, 0, commit.stdout + commit.stderr);
    assert.doesNotMatch(commit.stdout + commit.stderr, /已补执行位/);
    assert.equal(gitLsMode(root, 'ext.sh'), '100644');
    assert.equal(gitTreeMode(root, 'ext.sh'), '100644');
    assert.equal((statSync(scriptPath).mode & 0o111), 0);
    assert.equal(readFileSync(scriptPath, 'utf8'), content);
  }
});

test('install-pre-commit-hooks.sh 登记了新版 pre-commit-generic.sh 哈希，可自动升级旧副本并识别最新副本', () => {
  const hookHash = createHash('sha256').update(readFileSync(HOOK)).digest('hex');
  const installerText = readFileSync(INSTALLER, 'utf8');
  assert.ok(installerText.includes(hookHash), `KNOWN_GENERIC_HOOK_HASHES 应登记当前钩子哈希 ${hookHash}`);
});

test('回归 P1-1：部分暂存 100644 shebang 脚本后继续编辑工作区，补执行位只改模式不带出未暂存改动', (t) => {
  const root = makeRepo(t, 'git@github.com:PraiseZhu/ai-workspace.git');
  const stagedContent = '#!/usr/bin/env bash\necho "staged-only"\n';
  const unstagedContent = `${stagedContent}echo "unstaged-edit"\n`;
  const scriptPath = join(root, 'partial.sh');
  writeFileSync(scriptPath, stagedContent, { mode: 0o644 });
  chmodSync(scriptPath, 0o644);
  execFileSync('git', ['-C', root, 'add', 'partial.sh']);
  const stagedBlobBefore = execFileSync('git', ['-C', root, 'ls-files', '-s', '--', 'partial.sh'], { encoding: 'utf8' }).trim().split(/\s+/)[1];

  // 暂存后再修改工作区，但不重新 git add
  writeFileSync(scriptPath, unstagedContent);
  chmodSync(scriptPath, 0o644);

  const commit = spawnSync('git', ['-C', root, 'commit', '-m', 'partial stage'], {
    encoding: 'utf8',
    env: baseEnv(root),
  });
  assert.equal(commit.status, 0, commit.stdout + commit.stderr);
  assert.match(commit.stdout + commit.stderr, /已补执行位/);
  assert.equal(gitTreeMode(root, 'partial.sh'), '100755');
  assert.equal(gitLsMode(root, 'partial.sh'), '100755');
  const stagedBlobAfter = execFileSync('git', ['-C', root, 'ls-files', '-s', '--', 'partial.sh'], { encoding: 'utf8' }).trim().split(/\s+/)[1];
  assert.equal(stagedBlobAfter, stagedBlobBefore, '索引与提交必须保留原暂存 blob，不能把未暂存编辑写进索引');
  assert.equal(execFileSync('git', ['-C', root, 'show', 'HEAD:partial.sh'], { encoding: 'utf8' }), stagedContent);
  assert.equal(readFileSync(scriptPath, 'utf8'), unstagedContent, '工作区未暂存编辑应原样保留');
  assert.equal((statSync(scriptPath).mode & 0o111) !== 0, true);
});

test('回归 R2-P1-1：文件名含通配符（如 [1].sh）时字面匹配索引，绝不用同名通配目标（1.sh）的 blob 覆盖内容', (t) => {
  const root = makeRepo(t, 'git@github.com:PraiseZhu/ai-workspace.git');
  const oneContent = '#!/usr/bin/env bash\necho one\n';
  const twoContent = '#!/usr/bin/env bash\necho two\n';
  writeFileSync(join(root, '1.sh'), oneContent, { mode: 0o644 });
  chmodSync(join(root, '1.sh'), 0o644);
  execFileSync('git', ['-C', root, 'add', '1.sh']);
  execFileSync('git', ['-C', root, 'commit', '--no-verify', '-m', 'seed 1.sh'], { env: baseEnv(root), stdio: 'ignore' });
  const blobOne = execFileSync('git', ['-C', root, '--literal-pathspecs', 'ls-files', '-s', '--', '1.sh'], { encoding: 'utf8' }).trim().split(/\s+/)[1];

  writeFileSync(join(root, '[1].sh'), twoContent, { mode: 0o644 });
  chmodSync(join(root, '[1].sh'), 0o644);
  execFileSync('git', ['-C', root, '--literal-pathspecs', 'add', '--', '[1].sh']);
  const blobTwoBefore = execFileSync('git', ['-C', root, '--literal-pathspecs', 'ls-files', '-s', '--', '[1].sh'], { encoding: 'utf8' }).trim().split(/\s+/)[1];
  assert.notEqual(blobTwoBefore, blobOne);

  const commit = spawnSync('git', ['-C', root, 'commit', '-m', 'add bracketed script'], {
    encoding: 'utf8',
    env: baseEnv(root),
  });
  assert.equal(commit.status, 0, commit.stdout + commit.stderr);
  assert.match(commit.stdout + commit.stderr, /已补执行位/);
  const blobTwoAfter = execFileSync('git', ['-C', root, '--literal-pathspecs', 'ls-files', '-s', '--', '[1].sh'], { encoding: 'utf8' }).trim().split(/\s+/)[1];
  assert.equal(blobTwoAfter, blobTwoBefore, '[1].sh 的 blob 绝不能被 1.sh 覆盖');
  assert.equal(execFileSync('git', ['-C', root, '--literal-pathspecs', 'ls-tree', 'HEAD', '--', '[1].sh'], { encoding: 'utf8' }).trim().split(/\s+/)[0], '100755');
  assert.equal(execFileSync('git', ['-C', root, 'show', 'HEAD:[1].sh'], { encoding: 'utf8' }), twoContent);
  assert.equal(execFileSync('git', ['-C', root, 'show', 'HEAD:1.sh'], { encoding: 'utf8' }), oneContent);
});
