import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..');
const HOOK = join(REPO_ROOT, 'claude/scripts/pre-commit-generic.sh');
const PUBLISHED_HOOK_FIXTURE = join(import.meta.dirname, 'fixtures', 'pre-commit-generic-v1.sh');
const INSTALLER = join(REPO_ROOT, 'claude/scripts/install-pre-commit-hooks.sh');
const COMPLIANCE = join(REPO_ROOT, 'claude/scripts/check-projects-compliance.sh');
const EXPECTED = '290989140+PraiseZhu@users.noreply.github.com';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'author-hook-'));
  execFileSync('git', ['init', '-q', root]);
  mkdirSync(join(root, '.git', 'hooks'), { recursive: true });
  writeFileSync(join(root, 'file.txt'), 'content\n');
  execFileSync('git', ['-C', root, 'add', 'file.txt']);
  return root;
}

function run(root, email) {
  return spawnSync('bash', [HOOK], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: join(root, 'home'),
      GIT_AUTHOR_NAME: 'PraiseZhu',
      GIT_AUTHOR_EMAIL: email,
      GIT_COMMITTER_NAME: 'PraiseZhu',
      GIT_COMMITTER_EMAIL: EXPECTED,
    },
  });
}

function baseEnv(root) {
  return {
    ...process.env,
    HOME: join(root, 'home'),
    GIT_AUTHOR_NAME: 'PraiseZhu',
    GIT_COMMITTER_NAME: 'PraiseZhu',
    GIT_COMMITTER_EMAIL: EXPECTED,
  };
}

test('rejects a staged commit with a non-noreply author email', () => {
  const root = fixture();
  try {
    const result = run(root, 'praise@example.com');
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stdout, /作者邮箱必须是/);
    assert.match(result.stdout, /git config user\.email/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('allows a staged commit with the PraiseZhu noreply author email', () => {
  const root = fixture();
  try {
    const result = run(root, EXPECTED);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.match(result.stdout, /pre-commit 检查通过/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rejects an empty commit with a non-noreply author email', () => {
  const root = fixture();
  try {
    writeFileSync(join(root, '.git', 'hooks', 'pre-commit'), readFileSync(HOOK));
    chmodSync(join(root, '.git', 'hooks', 'pre-commit'), 0o755);
    execFileSync('git', ['-C', root, 'reset', '--quiet']);
    const result = spawnSync('git', ['-C', root, 'commit', '--allow-empty', '-m', 'empty'], {
      encoding: 'utf8',
      env: { ...baseEnv(root), GIT_AUTHOR_EMAIL: 'praise@example.com' },
    });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout + result.stderr, /作者邮箱必须是/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rejects a delete-only commit with a non-noreply author email', () => {
  const root = fixture();
  try {
    writeFileSync(join(root, '.git', 'hooks', 'pre-commit'), readFileSync(HOOK));
    chmodSync(join(root, '.git', 'hooks', 'pre-commit'), 0o755);
    execFileSync('git', ['-C', root, 'commit', '-m', 'initial'], {
      env: { ...baseEnv(root), GIT_AUTHOR_EMAIL: EXPECTED },
      stdio: 'ignore',
    });
    execFileSync('git', ['-C', root, 'rm', 'file.txt'], { stdio: 'ignore' });
    const result = spawnSync('git', ['-C', root, 'commit', '-m', 'delete'], {
      encoding: 'utf8',
      env: { ...baseEnv(root), GIT_AUTHOR_EMAIL: 'praise@example.com' },
    });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout + result.stderr, /作者邮箱必须是/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('updates an old generic hook but preserves a custom hook', () => {
  const root = mkdtempSync(join(tmpdir(), 'hook-install-'));
  const projects = join(root, 'Claude', 'projects');
  const legacy = join(projects, 'Project Legacy');
  const custom = join(projects, 'Project Custom');
  try {
    for (const project of [legacy, custom]) mkdirSync(join(project, '.git', 'hooks'), { recursive: true });
    writeFileSync(join(root, 'Claude', '.workspace-allowlist'), 'system_dirs:\n  - projects\n');
    writeFileSync(join(root, '.workspace-allowlist'), 'system_dirs:\n  - Claude\n');
    const currentShebang = readFileSync(HOOK, 'utf8').split('\n', 1)[0];
    const publishedHook = readFileSync(PUBLISHED_HOOK_FIXTURE, 'utf8')
      .replace(/^#![^\n]+/, currentShebang);
    writeFileSync(join(legacy, '.git', 'hooks', 'pre-commit'), publishedHook);
    writeFileSync(join(custom, '.git', 'hooks', 'pre-commit'), `${publishedHook}\n# local fixture exemption\n`);
    const result = spawnSync('bash', [INSTALLER, '--root', root], {
      encoding: 'utf8',
      env: { ...baseEnv(root), CLAUDE_HOME: join(REPO_ROOT, 'claude'), AI_AGENT_ROOT: root },
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(readFileSync(join(legacy, '.git', 'hooks', 'pre-commit'), 'utf8'), /EXPECTED_AUTHOR_EMAIL/);
    assert.match(readFileSync(join(custom, '.git', 'hooks', 'pre-commit'), 'utf8'), /local fixture exemption/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('accepts equivalent .gitignore patterns during project compliance checks', () => {
  const root = mkdtempSync(join(tmpdir(), 'project-compliance-'));
  const project = join(root, 'Claude', 'projects', 'Project Demo');
  try {
    mkdirSync(join(project, '.git', 'hooks'), { recursive: true });
    execFileSync('git', ['init', '-q', project]);
    writeFileSync(join(root, '.workspace-allowlist'), 'system_dirs:\n  - Claude\n');
    writeFileSync(join(root, 'Claude', '.workspace-allowlist'), 'system_dirs:\n  - projects\n');
    writeFileSync(join(project, '.gitignore'), '.env*\n**/*.pem\n**/*.key\n.DS_Store\n');
    writeFileSync(join(project, 'CLAUDE.md'), '');
    writeFileSync(join(project, 'VERSIONING.md'), '');
    writeFileSync(join(project, 'README.md'), '');
    writeFileSync(join(project, '.git', 'hooks', 'pre-commit'), '# pre-commit-generic.sh\n');
    chmodSync(join(project, '.git', 'hooks', 'pre-commit'), 0o755);
    const result = spawnSync('bash', [COMPLIANCE, '--root', root], {
      encoding: 'utf8',
      env: { ...baseEnv(root), CLAUDE_HOME: join(REPO_ROOT, 'claude'), AI_AGENT_ROOT: root },
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.doesNotMatch(result.stdout, /\.gitignore 缺少/);
    for (const pattern of ['.env.*', '.env.example']) {
      writeFileSync(join(project, '.gitignore'), `${pattern}\n**/*.pem\n**/*.key\n.DS_Store\n`);
      const falsePass = spawnSync('bash', [COMPLIANCE, '--root', root], {
        encoding: 'utf8',
        env: { ...baseEnv(root), CLAUDE_HOME: join(REPO_ROOT, 'claude'), AI_AGENT_ROOT: root },
      });
      assert.equal(falsePass.status, 1, `${pattern}: ${falsePass.stdout}${falsePass.stderr}`);
      assert.match(falsePass.stdout, /\.gitignore 缺少/);
    }
    const customProject = join(root, 'Claude', 'projects', 'Project Custom');
    writeFileSync(join(project, '.gitignore'), '.env*\n*.pem\n*.key\n.DS_Store\n');
    mkdirSync(join(customProject, '.git', 'hooks'), { recursive: true });
    execFileSync('git', ['init', '-q', customProject]);
    for (const file of ['CLAUDE.md', 'VERSIONING.md', 'README.md']) writeFileSync(join(customProject, file), '');
    writeFileSync(join(customProject, '.gitignore'), '.env*\n*.pem\n*.key\n.DS_Store\n');
    writeFileSync(join(customProject, '.git', 'hooks', 'pre-commit'), '# pre-commit-generic.sh\n# local exemption\n');
    chmodSync(join(customProject, '.git', 'hooks', 'pre-commit'), 0o755);
    const customReport = spawnSync('bash', [COMPLIANCE, '--root', root], {
      encoding: 'utf8',
      env: { ...baseEnv(root), CLAUDE_HOME: join(REPO_ROOT, 'claude'), AI_AGENT_ROOT: root },
    });
    assert.equal(customReport.status, 0, customReport.stdout + customReport.stderr);
    assert.match(customReport.stdout, /Project Custom.*本地已改，跳过/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
