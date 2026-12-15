import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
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

test('auto-exempts non-personal git origins while still enforcing personal and local repos', () => {
  const root = mkdtempSync(join(tmpdir(), 'project-compliance-origin-'));
  const projects = join(root, 'Claude', 'projects');
  const reference = join(root, 'Claude', 'reference');
  const makeGitProject = (name, originUrl) => {
    const dir = join(projects, name);
    mkdirSync(dir, { recursive: true });
    execFileSync('git', ['init', '-q', dir]);
    if (originUrl) {
      execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', originUrl]);
    }
    return dir;
  };
  const runCompliance = () => spawnSync('bash', [COMPLIANCE, '--root', root], {
    encoding: 'utf8',
    env: { ...baseEnv(root), CLAUDE_HOME: join(REPO_ROOT, 'claude'), AI_AGENT_ROOT: root },
  });

  try {
    mkdirSync(reference, { recursive: true });
    writeFileSync(join(root, '.workspace-allowlist'), 'system_dirs:\n  - Claude\n');
    writeFileSync(join(root, 'Claude', '.workspace-allowlist'), 'system_dirs:\n  - projects\n');
    writeFileSync(
      join(reference, 'project-compliance-exceptions.tsv'),
      '# project_name\tstatus\treason\nProject Listed\texempt\t显式例外说明\n',
    );

    // 1. Non-personal hosted origins should all be auto-exempt without listing in TSV.
    makeGitProject('Project OrgSsh', 'git@github.com:some-org/private-repo.git');
    makeGitProject('Project OrgHttps', 'https://github.com/upstream-org/tool.git');
    makeGitProject('Project OrgSsh443', 'ssh://git@ssh.github.com:443/some-org/private-443.git');
    makeGitProject('Project OtherHost', 'git@gitlab.example.com:team/sub/repo.git');
    makeGitProject('Project PrefixTrap', 'git@github.com:PraiseZhu2/not-personal.git');
    // Explicit TSV entry takes precedence over auto-exemption.
    makeGitProject('Project Listed', 'git@github.com:some-org/listed.git');

    const externalOnly = runCompliance();
    assert.equal(externalOnly.status, 0, externalOnly.stdout + externalOnly.stderr);
    assert.match(externalOnly.stdout, /Project OrgSsh\s+\[EXEMPT: 外部仓/);
    assert.match(externalOnly.stdout, /Project OrgHttps\s+\[EXEMPT: 外部仓/);
    assert.match(externalOnly.stdout, /Project OrgSsh443\s+\[EXEMPT: 外部仓/);
    assert.match(externalOnly.stdout, /Project OtherHost\s+\[EXEMPT: 外部仓/);
    assert.match(externalOnly.stdout, /Project PrefixTrap\s+\[EXEMPT: 外部仓/);
    assert.match(externalOnly.stdout, /Project Listed\s+\[EXEMPT: 显式例外说明\]/);

    // 2. Personal origins (various URL formats & case, including ssh.github.com:443) must NOT be auto-exempt.
    makeGitProject('Project OwnSsh', 'git@github.com:PraiseZhu/own-ssh.git');
    makeGitProject('Project OwnHttps', 'https://github.com/praisezhu/own-https.git');
    makeGitProject('Project OwnPort', 'ssh://git@github.com:22/PraiseZhu/own-port.git');
    makeGitProject('Project OwnSsh443', 'ssh://git@ssh.github.com:443/PraiseZhu/own-443.git');
    // 3. No origin, malformed URL, and local-path origins must NOT be auto-exempt.
    makeGitProject('Project NoOrigin', null);
    makeGitProject('Project MalformedUrl', 'https://broken-no-path');
    makeGitProject('Project LocalPath', '/tmp/local-bare.git');
    makeGitProject('Project FileUrl', 'file:///tmp/local-bare.git');

    const mixed = runCompliance();
    assert.equal(mixed.status, 1, mixed.stdout + mixed.stderr);
    for (const mustFail of [
      'Project OwnSsh',
      'Project OwnHttps',
      'Project OwnPort',
      'Project OwnSsh443',
      'Project NoOrigin',
      'Project MalformedUrl',
      'Project LocalPath',
      'Project FileUrl',
    ]) {
      assert.match(mixed.stdout, new RegExp(`${mustFail}.*\\[FAIL:`));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('does not inherit a parent repository origin when a project directory lacks its own .git', () => {
  const root = mkdtempSync(join(tmpdir(), 'project-compliance-parent-git-'));
  const nested = join(root, 'Claude', 'projects', 'Project Stray');
  try {
    execFileSync('git', ['init', '-q', root]);
    execFileSync('git', ['-C', root, 'remote', 'add', 'origin', 'git@github.com:some-org/parent.git']);
    mkdirSync(nested, { recursive: true });
    const result = spawnSync('bash', [COMPLIANCE, '--root', root], {
      encoding: 'utf8',
      env: { ...baseEnv(root), CLAUDE_HOME: join(REPO_ROOT, 'claude'), AI_AGENT_ROOT: root },
    });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /Project Stray.*\[FAIL:.*无 \.git/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('git toplevel check survives a missing realpath and normalizes through pwd -P', () => {
  const root = mkdtempSync(join(tmpdir(), 'project-compliance-realpath-'));
  const projects = join(root, 'Claude', 'projects');
  const project = join(projects, 'Project NoRealpath');
  const fakeBin = join(root, 'fake-bin');
  try {
    mkdirSync(join(project, '.git', 'hooks'), { recursive: true });
    execFileSync('git', ['init', '-q', project]);
    for (const file of ['CLAUDE.md', 'VERSIONING.md', 'README.md']) writeFileSync(join(project, file), '');
    writeFileSync(join(project, '.gitignore'), '.env*\n*.pem\n*.key\n.DS_Store\n');
    writeFileSync(join(project, '.git', 'hooks', 'pre-commit'), '# pre-commit-generic.sh\n');
    chmodSync(join(project, '.git', 'hooks', 'pre-commit'), 0o755);
    writeFileSync(join(root, '.workspace-allowlist'), 'system_dirs:\n  - Claude\n');
    writeFileSync(join(root, 'Claude', '.workspace-allowlist'), 'system_dirs:\n  - projects\n');

    // Git Bash on Windows has no working `realpath` for drive-letter paths; break it on purpose.
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(join(fakeBin, 'realpath'), '#!/bin/sh\nexit 1\n');
    chmodSync(join(fakeBin, 'realpath'), 0o755);

    const env = {
      ...baseEnv(root),
      CLAUDE_HOME: join(REPO_ROOT, 'claude'),
      AI_AGENT_ROOT: root,
    };
    const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path') || 'PATH';
    env[pathKey] = `${fakeBin}${delimiter}${env[pathKey] || ''}`;

    const result = spawnSync('bash', [COMPLIANCE, '--root', root], {
      encoding: 'utf8',
      env,
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.doesNotMatch(result.stdout, /git toplevel 错位/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('git toplevel check resolves symlink/.. physically instead of logically', () => {
  const root = mkdtempSync(join(tmpdir(), 'project-compliance-sym-dotdot-'));
  const realRoot = join(root, 'real');
  const realSub = join(realRoot, 'sub');
  const realProject = join(realRoot, 'Claude', 'projects', 'Project Dual');
  const logicalRoot = join(root, 'logical');
  const logicalProject = join(logicalRoot, 'Claude', 'projects', 'Project Dual');
  const linkPath = join(logicalRoot, 'link');
  try {
    mkdirSync(realSub, { recursive: true });
    execFileSync('git', ['init', '-q', realRoot]);
    mkdirSync(join(realProject, '.git'), { recursive: true });

    mkdirSync(join(logicalProject, '.git', 'hooks'), { recursive: true });
    execFileSync('git', ['init', '-q', logicalProject]);
    for (const file of ['CLAUDE.md', 'VERSIONING.md', 'README.md']) writeFileSync(join(logicalProject, file), '');
    writeFileSync(join(logicalProject, '.gitignore'), '.env*\n*.pem\n*.key\n.DS_Store\n');
    writeFileSync(join(logicalProject, '.git', 'hooks', 'pre-commit'), '# pre-commit-generic.sh\n');
    chmodSync(join(logicalProject, '.git', 'hooks', 'pre-commit'), 0o755);

    symlinkSync(realSub, linkPath, 'dir');

    const result = spawnSync('bash', [COMPLIANCE, '--root', `${linkPath}/..`], {
      encoding: 'utf8',
      env: {
        ...baseEnv(root),
        CLAUDE_HOME: join(REPO_ROOT, 'claude'),
        AI_AGENT_ROOT: `${linkPath}/..`,
      },
    });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /Project Dual.*git toplevel 错位/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('git toplevel check normalizes mismatched root casing on case-insensitive filesystems', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'project-compliance-case-'));
  const realRoot = join(root, 'CaseRoot');
  const lowerRoot = join(root, 'caseroot');
  const project = join(realRoot, 'Claude', 'projects', 'Project MixedCase');
  try {
    mkdirSync(join(project, '.git', 'hooks'), { recursive: true });
    if (!existsSync(lowerRoot)) {
      t.skip('case-sensitive filesystem');
      return;
    }
    execFileSync('git', ['init', '-q', project]);
    for (const file of ['CLAUDE.md', 'VERSIONING.md', 'README.md']) writeFileSync(join(project, file), '');
    writeFileSync(join(project, '.gitignore'), '.env*\n*.pem\n*.key\n.DS_Store\n');
    writeFileSync(join(project, '.git', 'hooks', 'pre-commit'), '# pre-commit-generic.sh\n');
    chmodSync(join(project, '.git', 'hooks', 'pre-commit'), 0o755);

    const bashBin = existsSync('/bin/bash') ? '/bin/bash' : 'bash';
    const result = spawnSync(bashBin, [COMPLIANCE, '--root', lowerRoot], {
      encoding: 'utf8',
      env: {
        ...baseEnv(root),
        CLAUDE_HOME: join(REPO_ROOT, 'claude'),
        AI_AGENT_ROOT: lowerRoot,
      },
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.doesNotMatch(result.stdout, /git toplevel 错位/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
