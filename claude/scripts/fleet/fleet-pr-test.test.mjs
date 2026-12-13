import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const scripts = fileURLToPath(new URL('.', import.meta.url));
const oldRepo = 'xindong/mivo-canvas-plugin';
const newRepo = 'xindong/cindy-mivo-plugin';

function setup(t) {
  mkdirSync('_tmp', { recursive: true });
  const root = mkdtempSync(join(process.cwd(), '_tmp', 'fleet-fixture-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  const log = join(root, 'commands');
  mkdirSync(home);
  mkdirSync(bin);
  writeFileSync(log, '');
  const env = {
    HOME: home, PATH: bin, LC_ALL: 'C', TMPDIR: root, XDG_CONFIG_HOME: home,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', TEST_ROOT: root, TEST_LOG: log,
  };
  function bash(args, overrides = {}) {
    const raw = spawnSync('/bin/bash', args, { env: { ...env, ...overrides }, encoding: 'utf8', timeout: 15000 });
    assert.ifError(raw.error);
    return raw;
  }
  function ok(args) {
    const raw = bash(args);
    assert.equal(raw.status, 0, raw.stderr);
    return raw.stdout.trim();
  }
  function shim(name, body) {
    const path = join(bin, name);
    writeFileSync(path, '#!/bin/bash\nset -eu\n' + body + '\n');
    chmodSync(path, 0o755);
  }
  for (const name of ['git', 'tail', 'tr', 'awk', 'rm', 'cat', 'mkdir', 'mktemp', 'hostname', 'uname', 'date', 'dirname', 'du', 'cut']) {
    const real = spawnSync('/bin/bash', ['-c', 'command -v "$1"', 'bash', name], { encoding: 'utf8' });
    assert.equal(real.status, 0);
    shim(name, 'exec "' + real.stdout.trim() + '" "$@"');
  }
  shim('find', 'exit 0');
  shim('timeout', '[[ "$1" != --kill-after=* ]] || shift; printf "timeout %s\\n" "$1" >> "$TEST_LOG"; shift; "$@"');
  shim('bash', 'printf "bash <%s> <%s>\\n" "$1" "$2" >> "$TEST_LOG"; [[ "$2" == "npm run test:unit" ]]');
  shim('npm', 'printf "npm %s\\n" "$*" >> "$TEST_LOG"');
  const repos = {};
  for (const [which, slug] of [['old', oldRepo], ['new', newRepo]]) {
    const path = join(root, which + ' checkout');
    mkdirSync(path);
    ok(['-c', 'git -C "$1" init -q && git -C "$1" remote add origin "$2"', 'bash', path, 'git@github.com:' + slug + '.git']);
    writeFileSync(join(path, 'package-lock.json'), '{}');
    if (which === 'new') writeFileSync(join(path, 'mise.toml'), '[tools]\nnode = "26.3.0"\n');
    ok(['-c', 'git -C "$1" add . && git -C "$1" -c user.name=Fixture -c user.email=fixture@localhost commit -qm "$2"', 'bash', path, which]);
    const head = ok(['-c', 'git -C "$1" rev-parse HEAD', 'bash', path]);
    const bundle = join(root, which + '.bundle');
    ok(['-c', 'git -C "$1" -c user.name=Fixture -c user.email=fixture@localhost commit --allow-empty -qm snapshot', 'bash', path]);
    const snapshot = ok(['-c', 'git -C "$1" rev-parse HEAD', 'bash', path]);
    ok(['-c', 'git -C "$1" bundle create "$2" HEAD "^$3" && git -C "$1" reset -q --hard "$3"', 'bash', path, bundle, head]);
    repos[which] = { path, head, bundle, snapshot };
  }
  env.FLEET_PR_TEST_BASE = repos.old.path;
  env.FLEET_PR_TEST_CINDY_MIVO_BASE = repos.new.path;
  return { root, log, bash, ok, shim, repos };
}

test('win: incremental bundles choose the matching checkout and command', t => {
  const { root, log, bash, shim, repos } = setup(t);
  const runner = join(root, 'runner.sh');
  const script = readFileSync(join(scripts, 'runners', 'win-pr-test.sh'), 'utf8');
  writeFileSync(runner, script
    .replace(/^export PATH=.*$/m, '')
    .replace(/^TMP_ROOT=.*$/m, 'TMP_ROOT="$TEST_ROOT"'));

  const run = (repo, opts = [], extra = {}) => bash([runner, ...opts, '--bundle', repo.bundle, '--sha', repo.snapshot], extra);
  assert.equal(bash([runner, '--base-head']).stdout.trim(), repos.old.head);
  const legacy = run(repos.old);
  assert.equal(legacy.status, 0, legacy.stdout + legacy.stderr);
  assert.equal(readFileSync(log, 'utf8'), 'timeout 600\nnpm ci --prefer-offline --no-audit --no-fund\ntimeout 900\nbash <-lc> <npm run test:unit>\n');

  writeFileSync(log, '');
  const args = ['--repo', newRepo];
  const missingRepo = run(repos.new, args, { FLEET_PR_TEST_CINDY_MIVO_BASE: join(root, 'missing') });
  assert.equal(missingRepo.status, 3);
  assert.match(missingRepo.stderr, /缺少新仓检出/);
  const missingMise = run(repos.new, args);
  assert.equal(missingMise.status, 3);
  assert.match(missingMise.stderr, /缺少 mise/);
  assert.equal(readFileSync(log, 'utf8'), '');

  shim('mise', [
    // 令牌只在装依赖这一步出现，查 Node 和跑测试时都不能有
    '{ [[ "$*" == "run install:canvas" && "\u0024{GITHUB_PACKAGES_READ_TOKEN:-}" == fixture-token ]] || [[ "$*" != "run install:canvas" && -z "\u0024{GITHUB_PACKAGES_READ_TOKEN:-}" ]]; } || exit 1',
    'printf "mise %s\\n" "$*" >> "$TEST_LOG"; [[ -f mise.toml && "$PWD" == "$MISE_TRUSTED_CONFIG_PATHS" && "$MISE_AUTO_INSTALL" == 0 ]]; [[ "$1" != where || "\u0024{TEST_MISSING_NODE:-0}" != 1 ]]',
  ].join('\n'));
  const missingSecret = run(repos.new, args);
  assert.equal(missingSecret.status, 3);
  assert.match(missingSecret.stderr, /缺少 agent-secret/);
  assert.equal(readFileSync(log, 'utf8'), '');
  shim('agent-secret', [
    'printf "agent-secret %s\\n" "$*" >> "$TEST_LOG"',
    '[[ "$1" == run && "$2" == GITHUB_PACKAGES_READ_TOKEN && "$3" == -- ]] || exit 1',
    // 临时 npm 配置只写变量引用，不含令牌值
    'npmrc="$(< "$NPM_CONFIG_USERCONFIG")"',
    "want='//npm.pkg.github.com/:_authToken=\u0024{GITHUB_PACKAGES_READ_TOKEN}'",
    '[[ "$npmrc" == *"$want"* ]] || exit 1',
    '[[ "$npmrc" == *"@xindong:registry=https://npm.pkg.github.com"* && "$npmrc" != *fixture-token* ]] || exit 1',
    'shift 3',
    'GITHUB_PACKAGES_READ_TOKEN=fixture-token exec "$@"',
  ].join('\n'));
  const baseHead = bash([runner, ...args, '--base-head']);
  assert.equal(baseHead.status, 0, baseHead.stderr);
  assert.equal(baseHead.stdout.trim(), repos.new.head);
  const missingNode = run(repos.new, args, { TEST_MISSING_NODE: '1' });
  assert.equal(missingNode.status, 3);
  assert.match(missingNode.stderr, /缺少 mise\.toml 指定的 Node/);
  assert.equal(readFileSync(log, 'utf8'), 'mise where node\n');

  writeFileSync(log, '');
  const migrated = run(repos.new, args);
  assert.equal(migrated.status, 0, migrated.stdout + migrated.stderr);
  assert.equal(readFileSync(log, 'utf8'), 'mise where node\ntimeout 600\nagent-secret run GITHUB_PACKAGES_READ_TOKEN -- mise run install:canvas\nmise run install:canvas\ntimeout 900\nmise run test:canvas\n');

  writeFileSync(log, '');
  const custom = run(repos.new, [...args, '--cmd', 'npm run targeted -- test-file']);
  assert.equal(custom.status, 0, custom.stdout + custom.stderr);
  assert.match(readFileSync(log, 'utf8'), /mise exec -- bash -c npm run targeted -- test-file\n$/);
});

test('sender routes new origin to the base probe and test run, leaving old arguments unchanged', t => {
  const { root, log, bash, ok, shim, repos } = setup(t);
  shim('scp', 'exit 0');
  shim('sleep', 'exit 0');
  shim('ssh', 'while [[ "$1" == -o ]]; do shift 2; done; host="$1"; shift; command="$*"; if [[ "$#" == 0 ]]; then IFS= read -r command; fi; printf "%s %s\\n" "$host" "$command" >> "$TEST_LOG"; if [[ "$command" == *--base-head* ]]; then echo NONE; fi');
  const sender = join(scripts, 'fleet-pr-test.sh');
  for (const [kind, repo] of Object.entries(repos)) {
    writeFileSync(log, '');
    const raw = bash([sender, 'run', 'win', '--repo-dir', repo.path], { TMPDIR: root });
    assert.equal(raw.status, 0, raw.stdout + raw.stderr);
    const routing = readFileSync(log, 'utf8').split('\n').filter(line => /--base-head|--bundle/.test(line));
    assert.equal(routing.length, 2);
    for (const line of routing) assert.equal(line.includes('--repo ' + newRepo), kind === 'new', line);
    for (const line of routing.filter(line => line.includes('--bundle'))) {
      assert.equal(line.includes('--cmd npm\\ run\\ test:unit'), kind === 'old', line);
    }
  }
  ok(['-c', 'git -C "$1" remote set-url origin https://github.com/fixture/cindy-mivo-plugin', 'bash', repos.new.path]);
  writeFileSync(log, '');
  const fromFork = bash([sender, 'run', 'win', '--repo-dir', repos.new.path, '--repo', newRepo, '--cmd', 'npm run targeted']);
  assert.equal(fromFork.status, 0, fromFork.stdout + fromFork.stderr);
  assert.match(readFileSync(log, 'utf8'), /--repo xindong\/cindy-mivo-plugin --bundle .* --cmd npm\\ run\\ targeted/);
});

test('sender defaults the new repo to --timeout 2400, keeps 900 for the old repo, and lets an explicit --timeout win (#216)', t => {
  const { root, log, bash, shim, repos } = setup(t);
  shim('scp', 'exit 0');
  shim('sleep', 'exit 0');
  shim('ssh', 'while [[ "$1" == -o ]]; do shift 2; done; host="$1"; shift; command="$*"; if [[ "$#" == 0 ]]; then IFS= read -r command; fi; printf "%s %s\\n" "$host" "$command" >> "$TEST_LOG"; if [[ "$command" == *--base-head* ]]; then echo NONE; fi');
  const sender = join(scripts, 'fleet-pr-test.sh');
  const timeoutSent = (repo, extra = []) => {
    writeFileSync(log, '');
    const raw = bash([sender, 'run', 'win', '--repo-dir', repo.path, ...extra], { TMPDIR: root });
    assert.equal(raw.status, 0, raw.stdout + raw.stderr);
    const runs = readFileSync(log, 'utf8').split('\n').filter(line => line.includes('--bundle'));
    assert.equal(runs.length, 1, runs.join('\n'));
    return runs[0].match(/--timeout (\d+)/)?.[1];
  };
  assert.equal(timeoutSent(repos.new), '2400');
  assert.equal(timeoutSent(repos.new, ['--cmd', 'npm run targeted']), '2400');
  assert.equal(timeoutSent(repos.new, ['--timeout', '1200']), '1200');
  assert.equal(timeoutSent(repos.new, ['--timeout', '900']), '900');
  assert.equal(timeoutSent(repos.old), '900');
  assert.equal(timeoutSent(repos.old, ['--timeout', '1500']), '1500');
});

test('sender gives every ssh and scp to the PC the slow-link ConnectTimeout=30 (#145)', t => {
  const { root, log, bash, shim, repos } = setup(t);
  const logOpts = 'opts=(); while [[ "$1" == -o ]]; do opts+=("$2"); shift 2; done; printf "%s %s\\n" "$(basename "$0")" "${opts[*]}" >> "$TEST_LOG"';
  shim('basename', 'echo "${1##*/}"');
  shim('scp', '[[ "$1" != -q ]] || shift; ' + logOpts);
  shim('sleep', 'exit 0');
  shim('ssh', logOpts + '; read -r command || true; if [[ "$command" == *--base-head* ]]; then echo NONE; fi');
  const raw = bash([join(scripts, 'fleet-pr-test.sh'), 'run', 'win', '--repo-dir', repos.old.path], { TMPDIR: root });
  assert.equal(raw.status, 0, raw.stdout + raw.stderr);
  const calls = readFileSync(log, 'utf8').split('\n').filter(line => /^(ssh|scp) /.test(line));
  assert.ok(calls.some(line => line.startsWith('scp ')), calls.join('\n'));
  assert.ok(calls.filter(line => line.startsWith('ssh ')).length >= 3, calls.join('\n'));
  for (const line of calls) {
    assert.match(line, /(^| )ConnectTimeout=30( |$)/, line);
    assert.doesNotMatch(line, /ConnectTimeout=(5|10)( |$)/, line);
  }
});

test('sender --help prints usage and exits 0; no subcommand is still a usage error (exit 2)', () => {
  const sender = join(scripts, 'fleet-pr-test.sh');
  for (const flag of ['--help', '-h', 'help']) {
    const res = spawnSync('bash', [sender, flag], { encoding: 'utf8', timeout: 15000 });
    assert.equal(res.status, 0, flag + ': ' + res.stderr);
    assert.match(res.stdout, /fleet-pr-test\.sh run win/);
  }
  const bare = spawnSync('bash', [sender], { encoding: 'utf8', timeout: 15000 });
  assert.equal(bare.status, 2);
  assert.match(bare.stderr, /fleet-pr-test\.sh run win/);
});

test('sender rejects retired cloud targets before contacting SSH', t => {
  const { log, bash, shim, repos } = setup(t);
  shim('ssh', 'printf "unexpected SSH\n" >> "$TEST_LOG"; exit 1');
  const sender = join(scripts, 'fleet-pr-test.sh');
  const commands = Object.values(repos).map(repo => ['run', '--repo-dir', repo.path]);
  commands.push(['selfcheck'], ['install']);
  for (const target of ['cloud', 'both']) {
    for (const [action, ...args] of commands) {
      const result = bash([sender, action, target, ...args]);
      assert.equal(result.status, 2, result.stdout + result.stderr);
      assert.match(result.stderr, /praise-cloud 已不再跑 PR 测试/);
    }
  }
  assert.equal(readFileSync(log, 'utf8'), '');
});
