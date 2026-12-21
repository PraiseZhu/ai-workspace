import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..');
const HOOK = join(REPO_ROOT, 'claude/scripts/pre-commit-generic.sh');
const BUILD_SCRIPT = join(REPO_ROOT, 'sync/build-codex-agents.mjs');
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

function makeRepo(t, { withRuleSources = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'pre-commit-regen-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'home'), { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main', root], { env: baseEnv(root) });
  execFileSync('git', ['-C', root, 'config', 'user.name', 'PraiseZhu']);
  execFileSync('git', ['-C', root, 'config', 'user.email', EXPECTED_EMAIL]);
  execFileSync('git', ['-C', root, 'remote', 'add', 'origin', 'git@github.com:PraiseZhu/ai-workspace.git']);
  copyFileSync(HOOK, join(root, '.git/hooks/pre-commit'));
  execFileSync('chmod', ['+x', join(root, '.git/hooks/pre-commit')]);

  if (withRuleSources) {
    mkdirSync(join(root, 'sync'), { recursive: true });
    mkdirSync(join(root, 'global-rules'), { recursive: true });
    mkdirSync(join(root, 'codex'), { recursive: true });
    mkdirSync(join(root, 'claude/rules'), { recursive: true });
    copyFileSync(BUILD_SCRIPT, join(root, 'sync/build-codex-agents.mjs'));
    const lib = 'skills/approve-exec/scripts/lib';
    mkdirSync(join(root, lib), { recursive: true });
    copyFileSync(join(REPO_ROOT, lib, 'common.mjs'), join(root, lib, 'common.mjs'));
    writeFileSync(join(root, 'global-rules/CLAUDE.md'), '# Shared Rules\nInitial shared rule.\n');
    writeFileSync(join(root, 'codex/codex-only.md'), '# Codex Only\nInitial codex rule.\n');
    writeFileSync(join(root, 'claude/rules/alpha.md'), '# Alpha\nInitial alpha rule.\n');
    writeFileSync(join(root, 'claude/rules/beta.md'), '# Beta\nInitial beta rule.\n');
    execFileSync(process.execPath, [join(root, 'sync/build-codex-agents.mjs'), '--write'], { cwd: root });
    execFileSync('git', ['-C', root, 'add', '.']);
    execFileSync('git', ['-C', root, 'commit', '--no-verify', '-q', '-m', 'seed rules'], { env: baseEnv(root) });
  }
  return root;
}

test('SC3: 暂存 claude/rules/ 改动后提交，自动重新生成并把 global-rules/codex-AGENTS.md 纳入同一提交且打印「[自动] 已重新生成」', (t) => {
  const root = makeRepo(t, { withRuleSources: true });
  writeFileSync(join(root, 'claude/rules/alpha.md'), '# Alpha\nUpdated alpha rule sentinel 413.\n');
  execFileSync('git', ['-C', root, 'add', 'claude/rules/alpha.md']);

  const commit = spawnSync('git', ['-C', root, 'commit', '-m', 'update alpha rule'], {
    encoding: 'utf8',
    env: baseEnv(root),
  });
  const output = commit.stdout + commit.stderr;
  assert.equal(commit.status, 0, output);
  assert.match(output, /\[自动\].*已重新生成/);

  const committedCodex = execFileSync('git', ['-C', root, 'show', 'HEAD:global-rules/codex-AGENTS.md'], {
    encoding: 'utf8',
  });
  assert.match(committedCodex, /Updated alpha rule sentinel 413\./);
  assert.equal(readFileSync(join(root, 'global-rules/codex-AGENTS.md'), 'utf8'), committedCodex);

  // 工作区与索引干净，没有漏暂存生成的 codex-AGENTS.md
  const status = execFileSync('git', ['-C', root, 'status', '--porcelain'], { encoding: 'utf8' });
  assert.equal(status.trim(), '');

  // check 模式确认与最新源一致
  const check = spawnSync(process.execPath, [join(root, 'sync/build-codex-agents.mjs'), '--check'], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.equal(check.status, 0, check.stdout + check.stderr);
});

test('SC3: 暂存 global-rules/CLAUDE.md、codex/codex-only.md 以及删除 claude/rules/*.md 均触发自动重新生成', (t) => {
  const root = makeRepo(t, { withRuleSources: true });

  // 1) global-rules/CLAUDE.md
  writeFileSync(join(root, 'global-rules/CLAUDE.md'), '# Shared Rules\nShared change 413.\n');
  execFileSync('git', ['-C', root, 'add', 'global-rules/CLAUDE.md']);
  let commit = spawnSync('git', ['-C', root, 'commit', '-m', 'edit CLAUDE.md'], { encoding: 'utf8', env: baseEnv(root) });
  assert.equal(commit.status, 0, commit.stdout + commit.stderr);
  assert.match(commit.stdout + commit.stderr, /\[自动\].*已重新生成/);
  assert.match(execFileSync('git', ['-C', root, 'show', 'HEAD:global-rules/codex-AGENTS.md'], { encoding: 'utf8' }), /Shared change 413\./);

  // 2) codex/codex-only.md
  writeFileSync(join(root, 'codex/codex-only.md'), '# Codex Only\nCodex-only change 413.\n');
  execFileSync('git', ['-C', root, 'add', 'codex/codex-only.md']);
  commit = spawnSync('git', ['-C', root, 'commit', '-m', 'edit codex-only.md'], { encoding: 'utf8', env: baseEnv(root) });
  assert.equal(commit.status, 0, commit.stdout + commit.stderr);
  assert.match(commit.stdout + commit.stderr, /\[自动\].*已重新生成/);
  assert.match(execFileSync('git', ['-C', root, 'show', 'HEAD:global-rules/codex-AGENTS.md'], { encoding: 'utf8' }), /Codex-only change 413\./);

  // 3) delete-only commit removing claude/rules/alpha.md
  execFileSync('git', ['-C', root, 'rm', '-q', 'claude/rules/alpha.md']);
  commit = spawnSync('git', ['-C', root, 'commit', '-m', 'delete alpha rule'], { encoding: 'utf8', env: baseEnv(root) });
  assert.equal(commit.status, 0, commit.stdout + commit.stderr);
  assert.match(commit.stdout + commit.stderr, /\[自动\].*已重新生成/);
  const afterDelete = execFileSync('git', ['-C', root, 'show', 'HEAD:global-rules/codex-AGENTS.md'], { encoding: 'utf8' });
  assert.doesNotMatch(afterDelete, /Initial alpha rule\./);
});

test('SC3: 规则源文件存在未暂存改动或未跟踪文件时拒绝提交，不把未暂存内容混进 codex-AGENTS.md', (t) => {
  const root = makeRepo(t, { withRuleSources: true });
  writeFileSync(join(root, 'claude/rules/alpha.md'), '# Alpha\nStaged change.\n');
  execFileSync('git', ['-C', root, 'add', 'claude/rules/alpha.md']);
  // 暂存后继续改工作区但不暂存
  writeFileSync(join(root, 'claude/rules/alpha.md'), '# Alpha\nStaged change.\nUNSTAGED_LEAK\n');

  const commit = spawnSync('git', ['-C', root, 'commit', '-m', 'partial rule edit'], { encoding: 'utf8', env: baseEnv(root) });
  assert.notEqual(commit.status, 0, '未暂存规则改动时应拦截');
  assert.match(commit.stdout + commit.stderr, /未暂存/);
  assert.match(commit.stdout + commit.stderr, /下一步/);
  assert.doesNotMatch(readFileSync(join(root, 'global-rules/codex-AGENTS.md'), 'utf8'), /UNSTAGED_LEAK/);
});

test('SC3: 暂存含语法错误的 .mjs/.js/.sh/.py 时拒绝提交，报出文件名、行号与下一步，且不留 __pycache__', (t) => {
  const root = makeRepo(t);
  writeFileSync(join(root, 'seed.txt'), 'ok\n');
  execFileSync('git', ['-C', root, 'add', 'seed.txt']);
  execFileSync('git', ['-C', root, 'commit', '--no-verify', '-q', '-m', 'seed'], { env: baseEnv(root) });
  const headBefore = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

  const cases = [
    { file: 'broken.mjs', content: 'export const a = 1;\nexport const b = 2;\nconst x = {;\n', expectedLine: '3', checker: 'node --check' },
    { file: 'broken.js', content: 'const a = 1;\nconst bad = {;\n', expectedLine: '2', checker: 'node --check' },
    { file: 'broken.sh', content: '#!/usr/bin/env bash\nif true; then\n  echo hi\n', expectedLine: '4', checker: 'bash -n' },
    { file: 'broken.py', content: 'x = 1\ndef bad(:\n    pass\n', expectedLine: '2', checker: 'python3 -m py_compile' },
  ];

  for (const c of cases) {
    writeFileSync(join(root, c.file), c.content);
    execFileSync('git', ['-C', root, 'add', c.file]);
    const commit = spawnSync('git', ['-C', root, 'commit', '-m', `add ${c.file}`], {
      encoding: 'utf8',
      env: baseEnv(root),
    });
    const out = commit.stdout + commit.stderr;
    assert.notEqual(commit.status, 0, `${c.file} 应被 pre-commit 拦截`);
    assert.match(out, new RegExp(c.file.replace('.', '\\.')), `${c.file} 报错须包含文件名`);
    assert.match(out, new RegExp(`:${c.expectedLine}\\b|line ${c.expectedLine}\\b`), `${c.file} 报错须包含行号 ${c.expectedLine}`);
    assert.match(out, /下一步/, `${c.file} 报错须包含下一步`);
    assert.ok(out.includes(c.checker), `${c.file} 报错须指明复测命令 ${c.checker}`);
    assert.equal(execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), headBefore);
    execFileSync('git', ['-C', root, 'reset', '-q', 'HEAD', '--', c.file]);
    rmSync(join(root, c.file), { force: true });
  }

  assert.equal(existsSync(join(root, '__pycache__')), false, 'py_compile 不得在仓库内生成 __pycache__');
});

test('SC3: 部分暂存含语法错误的 .mjs（工作区已修但未重新 git add）仍按暂存内容拦截', (t) => {
  const root = makeRepo(t);
  writeFileSync(join(root, 'partial.mjs'), 'const ok = 1;\nconst bad = {;\n');
  execFileSync('git', ['-C', root, 'add', 'partial.mjs']);
  // 工作区改成合法语法但不重新暂存
  writeFileSync(join(root, 'partial.mjs'), 'const ok = 1;\nconst good = {};\n');

  const commit = spawnSync('git', ['-C', root, 'commit', '-m', 'partial bad mjs'], {
    encoding: 'utf8',
    env: baseEnv(root),
  });
  const out = commit.stdout + commit.stderr;
  assert.notEqual(commit.status, 0, '应按暂存内容拦截');
  assert.match(out, /partial\.mjs:2/);
  assert.match(out, /下一步/);
});

test('SC3: 10 个暂存文件（.mjs/.js/.sh/.py 混合）增量语法检查总耗时小于 2 秒且不污染工作区', (t) => {
  const root = makeRepo(t);
  for (let i = 1; i <= 4; i += 1) {
    writeFileSync(join(root, `m${i}.mjs`), `export const m${i} = ${i};\n`);
  }
  for (let i = 1; i <= 2; i += 1) {
    writeFileSync(join(root, `j${i}.js`), `const j${i} = ${i};\nmodule.exports = { j${i} };\n`);
  }
  for (let i = 1; i <= 2; i += 1) {
    writeFileSync(join(root, `s${i}.sh`), `#!/usr/bin/env bash\necho "s${i}"\n`);
  }
  for (let i = 1; i <= 2; i += 1) {
    writeFileSync(join(root, `p${i}.py`), `def f${i}():\n    return ${i}\n`);
  }
  execFileSync('git', ['-C', root, 'add', '.']);

  const t0 = performance.now();
  const hookRes = spawnSync('bash', [join(root, '.git/hooks/pre-commit')], {
    cwd: root,
    encoding: 'utf8',
    env: baseEnv(root),
  });
  const elapsedMs = performance.now() - t0;

  assert.equal(hookRes.status, 0, hookRes.stdout + hookRes.stderr);
  assert.ok(elapsedMs < 2000, `10 个暂存文件检查耗时 ${Math.round(elapsedMs)}ms，超过 2000ms 上限`);
  assert.equal(existsSync(join(root, '__pycache__')), false, 'py_compile 不得在仓库内残留 __pycache__');
});

test('回归 P2-1: git commit <pathspec>（--only 临时索引）改共用规则时拒绝提交并给下一步，不污染真实索引', (t) => {
  const root = makeRepo(t, { withRuleSources: true });
  const headBefore = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const codexBefore = readFileSync(join(root, 'global-rules/codex-AGENTS.md'), 'utf8');

  writeFileSync(join(root, 'claude/rules/alpha.md'), '# Alpha\nPathspec only edit.\n');
  const commit = spawnSync('git', ['-C', root, 'commit', '-m', 'pathspec only rule edit', 'claude/rules/alpha.md'], {
    encoding: 'utf8',
    env: baseEnv(root),
  });
  const out = commit.stdout + commit.stderr;
  assert.notEqual(commit.status, 0, '路径限定提交改共用规则必须被拦截');
  assert.match(out, /路径限定提交|next-index-/);
  assert.match(out, /下一步/);
  assert.match(out, /--include/);
  assert.equal(execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), headBefore);
  assert.equal(readFileSync(join(root, 'global-rules/codex-AGENTS.md'), 'utf8'), codexBefore, '不得改写 codex-AGENTS.md');

  // 改用 git commit --include 可正常重新生成并把 codex-AGENTS.md 写入同一提交与真实索引
  const includeCommit = spawnSync('git', ['-C', root, 'commit', '-m', 'include rule edit', '--include', 'claude/rules/alpha.md'], {
    encoding: 'utf8',
    env: baseEnv(root),
  });
  assert.equal(includeCommit.status, 0, includeCommit.stdout + includeCommit.stderr);
  assert.match(includeCommit.stdout + includeCommit.stderr, /\[自动\].*已重新生成/);
  assert.match(execFileSync('git', ['-C', root, 'show', 'HEAD:global-rules/codex-AGENTS.md'], { encoding: 'utf8' }), /Pathspec only edit\./);
  assert.equal(execFileSync('git', ['-C', root, 'status', '--porcelain'], { encoding: 'utf8' }).trim(), '');
});

test('回归 P2-2: type=module 包内部分暂存的坏 ESM .js 经临时文件仍被 node --check 拦截并报文件与行号', (t) => {
  const root = makeRepo(t);
  mkdirSync(join(root, 'pkg/sub'), { recursive: true });
  writeFileSync(join(root, 'pkg/package.json'), '{"name":"esm-pkg","type":"module"}\n');
  writeFileSync(join(root, 'pkg/sub/bad.js'), 'import foo from "./x.js";\nexport const broken = {;\n');
  execFileSync('git', ['-C', root, 'add', 'pkg/package.json', 'pkg/sub/bad.js']);
  // 工作区改成合法 ESM 而不重新暂存，迫使钩子导出暂存 blob 到临时文件检查
  writeFileSync(join(root, 'pkg/sub/bad.js'), 'import foo from "./x.js";\nexport const ok = {};\n');

  const commit = spawnSync('git', ['-C', root, 'commit', '-m', 'partial bad esm js'], {
    encoding: 'utf8',
    env: baseEnv(root),
  });
  const out = commit.stdout + commit.stderr;
  assert.notEqual(commit.status, 0, 'type=module 包内部分暂存的坏 ESM .js 必须被拦截');
  assert.match(out, /pkg\/sub\/bad\.js:2/);
  assert.match(out, /下一步/);
});

test('回归 P2-3: 暂存坏脚本后在工作区删除该文件，提交仍按索引 blob 拦截且报出文件名与行号', (t) => {
  const root = makeRepo(t);
  writeFileSync(join(root, 'seed.txt'), 'ok\n');
  execFileSync('git', ['-C', root, 'add', 'seed.txt']);
  execFileSync('git', ['-C', root, 'commit', '--no-verify', '-q', '-m', 'seed'], { env: baseEnv(root) });
  const headBefore = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

  for (const c of [
    { file: 'vanished.mjs', content: 'export const ok = 1;\nconst broken = {;\n', expectedLine: '2' },
    { file: 'vanished.sh', content: '#!/usr/bin/env bash\nif true; then\n  echo hi\n', expectedLine: '4' },
    { file: 'vanished.py', content: 'x = 1\ndef bad(:\n    pass\n', expectedLine: '2' },
  ]) {
    writeFileSync(join(root, c.file), c.content);
    execFileSync('git', ['-C', root, 'add', c.file]);
    rmSync(join(root, c.file));

    const commit = spawnSync('git', ['-C', root, 'commit', '-m', `commit deleted ${c.file}`], {
      encoding: 'utf8',
      env: baseEnv(root),
    });
    const out = commit.stdout + commit.stderr;
    assert.notEqual(commit.status, 0, `${c.file} 工作区删除后仍应按索引拦截`);
    assert.match(out, new RegExp(c.file.replace('.', '\\.')), `${c.file} 报错须含文件名`);
    assert.match(out, new RegExp(`:${c.expectedLine}\\b|line ${c.expectedLine}\\b`), `${c.file} 报错须含行号`);
    assert.match(out, /下一步/);
    assert.equal(execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), headBefore);
    execFileSync('git', ['-C', root, 'reset', '-q', 'HEAD', '--', c.file]);
  }
});
