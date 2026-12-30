import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..', '..', '..');
const SCRIPT = resolve(HERE, '..', 'new-project-init.sh');
const TEMPLATES_SRC = resolve(REPO_ROOT, 'skills', 'new-project', 'templates');

function withFakeEnv(options, fn) {
  const {
    createHistoryDir = false,
    existingRegistry = null,
    blockHistoryWithFile = false,
  } = options;

  const root = mkdtempSync(join(tmpdir(), 'new-project-init-test-'));
  try {
    const fakeHome = join(root, 'home');
    const fakeRemotes = join(root, 'remotes');
    const fakeBin = join(root, 'bin');
    const ghLog = join(root, 'gh.log');

    mkdirSync(join(fakeHome, 'AI-Agent', 'Claude'), { recursive: true });
    mkdirSync(fakeRemotes, { recursive: true });
    mkdirSync(fakeBin, { recursive: true });

    const tplDst = join(fakeHome, '.claude', 'skills', 'new-project', 'templates');
    cpSync(TEMPLATES_SRC, tplDst, { recursive: true });

    const historyDir = join(fakeHome, '.claude', 'history');
    const registryPath = join(historyDir, 'registry.json');
    if (blockHistoryWithFile) {
      mkdirSync(join(fakeHome, '.claude'), { recursive: true });
      writeFileSync(historyDir, 'not a directory\n', 'utf8');
    } else if (createHistoryDir || existingRegistry !== null) {
      mkdirSync(historyDir, { recursive: true });
      if (existingRegistry !== null) {
        writeFileSync(registryPath, JSON.stringify(existingRegistry, null, 2) + '\n', 'utf8');
      }
    }

    // Rewrite https://github.com/ to local bare repos so git push never touches the network.
    writeFileSync(
      join(fakeHome, '.gitconfig'),
      [
        '[init]',
        '  defaultBranch = main',
        '[commit]',
        '  gpgsign = false',
        `[url "${fakeRemotes}/"]`,
        '  insteadOf = https://github.com/',
        '',
      ].join('\n'),
      'utf8',
    );

    const fakeGhPath = join(fakeBin, 'gh');
    writeFileSync(
      fakeGhPath,
      [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        'printf "%s\\n" "$*" >> "$FAKE_GH_LOG"',
        'case "${1:-} ${2:-}" in',
        '  "repo create")',
        '    repo_full="${3:?missing repo}"',
        '    bare_dir="${FAKE_REMOTES_DIR}/${repo_full}.git"',
        '    mkdir -p "$(dirname "$bare_dir")"',
        '    git init --bare -q "$bare_dir"',
        '    ;;',
        '  "repo edit")',
        '    [[ "$4" == "--delete-branch-on-merge" ]]',
        '    [[ "$3" != "TestOwner/project-failsetting" ]] || exit 9',
        '    ;;',
        '  "repo delete")',
        '    repo_full="${3:?missing repo}"',
        '    rm -rf "${FAKE_REMOTES_DIR}/${repo_full}.git"',
        '    ;;',
        '  "auth setup-git")',
        '    exit 0',
        '    ;;',
        '  *)',
        '    echo "unexpected gh command: $*" >&2',
        '    exit 1',
        '    ;;',
        'esac',
        '',
      ].join('\n'),
      'utf8',
    );
    chmodSync(fakeGhPath, 0o755);

    const runInit = ({ codename, tech = 'node', desc = 'Test project', scriptPath = SCRIPT }) =>
      spawnSync('bash', [scriptPath, '--codename', codename, '--tech', tech, '--desc', desc], {
        env: {
          ...process.env,
          HOME: fakeHome,
          PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
          NEW_PROJECT_GITHUB_OWNER: 'TestOwner',
          FAKE_REMOTES_DIR: fakeRemotes,
          FAKE_GH_LOG: ghLog,
        },
        encoding: 'utf8',
        timeout: 30_000,
      });

    return fn({ fakeHome, fakeRemotes, historyDir, registryPath, ghLog, runInit });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('SC1: creates missing .claude/history directory and writes registry.json', () => {
  withFakeEnv({ createHistoryDir: false }, ({ fakeHome, fakeRemotes, historyDir, registryPath, ghLog, runInit }) => {
    assert.equal(existsSync(historyDir), false, '.claude/history should not exist before running');

    const res = runInit({ codename: 'Alpha', tech: 'node', desc: 'Alpha test project' });
    assert.equal(res.status, 0, `expected exit 0, got ${res.status}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);

    assert.equal(existsSync(registryPath), true, 'registry.json should be created');
    const reg = JSON.parse(readFileSync(registryPath, 'utf8'));
    assert.match(reg.last_updated, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(reg.projects.length, 1);

    const expectedDir = join(fakeHome, 'AI-Agent', 'Claude', 'projects', 'Project Alpha');
    assert.equal(existsSync(join(expectedDir, 'CLAUDE.md')), true);
    assert.equal(existsSync(join(expectedDir, 'VERSIONING.md')), true);
    assert.equal(existsSync(join(expectedDir, 'README.md')), true);
    assert.equal(existsSync(join(expectedDir, '.gitignore')), true);

    const entry = reg.projects[0];
    assert.equal(entry.name, 'Project Alpha');
    assert.equal(entry.path, expectedDir);
    assert.equal(entry.tech, 'node');
    assert.equal(entry.has_git, true);
    assert.equal(entry.has_checkpoints, false);
    assert.equal(entry.cc_only, true);
    assert.match(entry.last_active, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(entry.slug.length > 0);

    const bareRepo = join(fakeRemotes, 'TestOwner', 'project-alpha.git');
    const heads = spawnSync('git', ['--git-dir', bareRepo, 'rev-parse', '--verify', 'refs/heads/main'], {
      encoding: 'utf8',
    });
    assert.equal(heads.status, 0, 'fake remote should receive pushed main branch');

    const log = readFileSync(ghLog, 'utf8');
    const edits = log.trim().split('\n').filter(line => line.startsWith('repo edit '));
    assert.deepEqual(edits, ['repo edit TestOwner/project-alpha --delete-branch-on-merge']);
    assert.ok(log.indexOf('repo create ') < log.indexOf('repo edit '));
    assert.match(log, /repo create TestOwner\/project-alpha/);
    assert.doesNotMatch(log, /repo delete/);
  });
});

test('SC2: appends new project and preserves existing entries when registry.json exists', () => {
  const existingEntry = {
    name: 'Project Existing',
    slug: 'tmp-existing',
    path: '/tmp/existing/Project Existing',
    tech: 'rust',
    last_active: '2026-01-01',
    recent_topics: ['initial setup'],
    open_issues: ['#42'],
    has_git: true,
    has_checkpoints: true,
    cc_only: false,
  };
  const initialRegistry = {
    last_updated: '2026-01-01',
    projects: [existingEntry],
  };

  withFakeEnv({ existingRegistry: initialRegistry }, ({ fakeHome, registryPath, runInit }) => {
    const res = runInit({ codename: 'Beta', tech: 'python', desc: 'Beta test project' });
    assert.equal(res.status, 0, `expected exit 0, got ${res.status}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);

    const reg = JSON.parse(readFileSync(registryPath, 'utf8'));
    assert.match(reg.last_updated, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(reg.projects.length, 2);
    assert.deepEqual(reg.projects[0], existingEntry);

    const expectedDir = join(fakeHome, 'AI-Agent', 'Claude', 'projects', 'Project Beta');
    assert.equal(reg.projects[1].name, 'Project Beta');
    assert.equal(reg.projects[1].path, expectedDir);
    assert.equal(reg.projects[1].tech, 'python');
    assert.equal(reg.projects[1].has_git, true);
    assert.equal(reg.projects[1].has_checkpoints, false);
    assert.equal(reg.projects[1].cc_only, true);
  });
});

test('rolls back local project and fake remote when mkdir -p for registry directory fails', () => {
  withFakeEnv({ blockHistoryWithFile: true }, ({ fakeHome, fakeRemotes, ghLog, runInit }) => {
    const res = runInit({ codename: 'Gamma', tech: 'generic', desc: 'Rollback test project' });
    assert.equal(res.status, 1, 'script should exit 1 when registry parent directory cannot be created');
    assert.match(res.stderr, /创建 registry 目录失败/);
    assert.match(res.stderr, /回滚/);

    const projectDir = join(fakeHome, 'AI-Agent', 'Claude', 'projects', 'Project Gamma');
    assert.equal(existsSync(projectDir), false, 'local project directory should be removed on rollback');

    const bareRepo = join(fakeRemotes, 'TestOwner', 'project-gamma.git');
    assert.equal(existsSync(bareRepo), false, 'fake remote repo should be deleted on rollback');

    const log = readFileSync(ghLog, 'utf8');
    assert.match(log, /repo create TestOwner\/project-gamma/);
    assert.match(log, /repo delete TestOwner\/project-gamma --yes/);
  });
});

test('建仓后设置失败时明确报错并非零退出', () => {
  withFakeEnv({}, ({ runInit, fakeHome, fakeRemotes }) => {
    const result = runInit({ codename: 'Failsetting' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /无法开启合并后自动删除分支/);
    assert.equal(existsSync(join(fakeHome, 'AI-Agent', 'Claude', 'projects', 'Project Failsetting')), false);
    assert.equal(existsSync(join(fakeRemotes, 'TestOwner', 'project-failsetting.git')), false);
  });
});
