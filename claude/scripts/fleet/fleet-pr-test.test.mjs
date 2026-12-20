import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const scripts = fileURLToPath(new URL('.', import.meta.url));
const oldRepo = 'xindong/mivo-canvas-plugin';
const newRepo = 'xindong/cindy-mivo-plugin';
// 只记录不执行的 ssh 桩：收到送测命令（--bundle）时补一行远端退出码 0 的标记，模拟执行器跑通（#279）
const bundleRcMark = '; if [[ "$command" == *--bundle* ]]; then echo __FLEET_PR_TEST_RC__=0; fi';

function setup(t) {
  mkdirSync('_tmp', { recursive: true });
  const root = mkdtempSync(join(process.cwd(), '_tmp', 'fleet-fixture-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  const log = join(root, 'commands');
  mkdirSync(home);
  mkdirSync(bin);
  const lvDir = join(home, '.config', 'ai-workspace');
  const lvPath = join(lvDir, 'local-values.json');
  mkdirSync(lvDir, { recursive: true });
  writeFileSync(lvPath, JSON.stringify({ secret_names: { github_packages_read_token: 'FIXTURE_PACKAGES_TOKEN' } }, null, 2) + '\n');
  writeFileSync(log, '');
  const env = {
    HOME: home, PATH: bin, LC_ALL: 'C', TMPDIR: root, XDG_CONFIG_HOME: home,
    AI_WORKSPACE_LOCAL_VALUES: lvPath,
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
  shim('node', 'exec "' + process.execPath + '" "$@"');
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
    '{ [[ "$*" == "run install:canvas" && "\u0024{FIXTURE_PACKAGES_TOKEN:-}" == fixture-token ]] || [[ "$*" != "run install:canvas" && -z "\u0024{FIXTURE_PACKAGES_TOKEN:-}" ]]; } || exit 1',
    'printf "mise %s\\n" "$*" >> "$TEST_LOG"; [[ -f mise.toml && "$PWD" == "$MISE_TRUSTED_CONFIG_PATHS" && "$MISE_AUTO_INSTALL" == 0 ]]; [[ "$1" != where || "\u0024{TEST_MISSING_NODE:-0}" != 1 ]]',
  ].join('\n'));
  const missingSecret = run(repos.new, args);
  assert.equal(missingSecret.status, 3);
  assert.match(missingSecret.stderr, /缺少 agent-secret/);
  assert.equal(readFileSync(log, 'utf8'), '');
  shim('agent-secret', [
    'printf "agent-secret %s\\n" "$*" >> "$TEST_LOG"',
    '[[ "$1" == run && "$2" == FIXTURE_PACKAGES_TOKEN && "$3" == -- ]] || exit 1',
    // 临时 npm 配置只写变量引用，不含令牌值
    'npmrc="$(< "$NPM_CONFIG_USERCONFIG")"',
    "want='//npm.pkg.github.com/:_authToken=\u0024{FIXTURE_PACKAGES_TOKEN}'",
    '[[ "$npmrc" == *"$want"* ]] || exit 1',
    '[[ "$npmrc" == *"@xindong:registry=https://npm.pkg.github.com"* && "$npmrc" != *fixture-token* ]] || exit 1',
    'shift 3',
    'FIXTURE_PACKAGES_TOKEN=fixture-token exec "$@"',
  ].join('\n'));
  const baseHead = bash([runner, ...args, '--base-head']);
  assert.equal(baseHead.status, 0, baseHead.stderr);
  assert.equal(baseHead.stdout.trim(), repos.new.head);
  const missingNode = run(repos.new, args, { TEST_MISSING_NODE: '1' });
  assert.equal(missingNode.status, 3);
  assert.match(missingNode.stderr, /缺少 mise\.toml 指定的 Node/);
  assert.equal(readFileSync(log, 'utf8'), 'mise where node\n');

  writeFileSync(log, '');
  const missingLv = run(repos.new, args, { AI_WORKSPACE_LOCAL_VALUES: join(root, 'missing-local-values.json') });
  assert.equal(missingLv.status, 3);
  assert.match(missingLv.stderr, /secret_names\.github_packages_read_token/);
  assert.equal(readFileSync(log, 'utf8'), 'mise where node\n');

  const placeholderLv = join(root, 'placeholder-local-values.json');
  writeFileSync(placeholderLv, JSON.stringify({ secret_names: { github_packages_read_token: '<github-packages-read-token>' } }) + '\n');
  writeFileSync(log, '');
  const badLv = run(repos.new, args, { AI_WORKSPACE_LOCAL_VALUES: placeholderLv });
  assert.equal(badLv.status, 3);
  assert.match(badLv.stderr, /secret_names\.github_packages_read_token/);
  assert.equal(readFileSync(log, 'utf8'), 'mise where node\n');

  writeFileSync(log, '');
  const migrated = run(repos.new, args);
  assert.equal(migrated.status, 0, migrated.stdout + migrated.stderr);
  assert.equal(readFileSync(log, 'utf8'), 'mise where node\ntimeout 600\nagent-secret run FIXTURE_PACKAGES_TOKEN -- mise run install:canvas\nmise run install:canvas\ntimeout 900\nmise run test:canvas\n');

  writeFileSync(log, '');
  const custom = run(repos.new, [...args, '--cmd', 'npm run targeted -- test-file']);
  assert.equal(custom.status, 0, custom.stdout + custom.stderr);
  assert.match(readFileSync(log, 'utf8'), /mise exec -- bash -c npm run targeted -- test-file\n$/);
});

test('sender routes new origin to the base probe and test run, leaving old arguments unchanged', t => {
  const { root, log, bash, ok, shim, repos } = setup(t);
  shim('scp', 'exit 0');
  shim('sleep', 'exit 0');
  shim('ssh', 'while [[ "$1" == -o ]]; do shift 2; done; host="$1"; shift; command="$*"; if [[ "$#" == 0 ]]; then IFS= read -r command; fi; printf "%s %s\\n" "$host" "$command" >> "$TEST_LOG"; if [[ "$command" == *--base-head* ]]; then echo NONE; fi' + bundleRcMark);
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
  shim('ssh', 'while [[ "$1" == -o ]]; do shift 2; done; host="$1"; shift; command="$*"; if [[ "$#" == 0 ]]; then IFS= read -r command; fi; printf "%s %s\\n" "$host" "$command" >> "$TEST_LOG"; if [[ "$command" == *--base-head* ]]; then echo NONE; fi' + bundleRcMark);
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
  shim('ssh', logOpts + '; read -r command || true; if [[ "$command" == *--base-head* ]]; then echo NONE; fi' + bundleRcMark);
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
      assert.match(result.stderr, /US-Google/);
      assert.match(result.stderr, /SG-Cindy（cindy-sg-cindy）.*SG-Google（praise-cloud-sg）.*handtest-cindy-cloud\.sh/);
      assert.doesNotMatch(result.stderr, /(?<!handtest-)cindy-cloud(?!\.sh)/);
    }
  }
  assert.equal(readFileSync(log, 'utf8'), '');
});

// ── #259：轻量通道 + N 个重测试位置 ────────────────────────────────────────────────────────
// 每个用例在假的临时根目录里跑执行器：位置在 <root>/pc/slots，配置文件在假 HOME 的 .config/fleet-pr-test/heavy-slots。

function runnerFixture(t) {
  const fx = setup(t);
  const { root, shim } = fx;
  const pc = join(root, 'pc');
  const runner = join(root, 'runner.sh');
  const script = readFileSync(join(scripts, 'runners', 'win-pr-test.sh'), 'utf8');
  writeFileSync(runner, script
    .replace(/^export PATH=.*$/m, '')
    .replace(/^TMP_ROOT=.*$/m, 'TMP_ROOT="$TEST_ROOT/pc"')
    .replace(/^POLL_SECS=.*$/m, 'POLL_SECS=1'));
  for (const name of ['sleep', 'chmod', 'mv']) {
    const real = spawnSync('/bin/bash', ['-c', 'command -v "$1"', 'bash', name], { encoding: 'utf8' });
    shim(name, 'exec "' + real.stdout.trim() + '" "$@"');
  }
  // 测试命令交给真 bash 跑，写下自己的工作目录，便于核对只删了自己的
  shim('bash', 'exec /bin/bash "$@"');
  const env = {
    HOME: join(root, 'home'), PATH: join(root, 'bin'), LC_ALL: 'C', TMPDIR: root, XDG_CONFIG_HOME: join(root, 'home'),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', TEST_ROOT: root, TEST_LOG: fx.log,
    FLEET_PR_TEST_BASE: fx.repos.old.path, FLEET_PR_TEST_CINDY_MIVO_BASE: fx.repos.new.path,
  };
  const repo = fx.repos.old;
  const args = (cmd, extra = []) => [runner, '--bundle', repo.bundle, '--sha', repo.snapshot, '--cmd', cmd, ...extra];
  const start = (cmd, extra = [], envExtra = {}) => {
    const child = spawn('/bin/bash', args(cmd, extra), { env: { ...env, ...envExtra }, detached: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    const done = new Promise(resolve => child.on('close', (status, signal) => resolve({ status, signal, stdout, stderr })));
    return { child, done };
  };
  const runSync = (cmd, extra = [], envExtra = {}) => {
    const raw = spawnSync('/bin/bash', args(cmd, extra), { env: { ...env, ...envExtra }, encoding: 'utf8', timeout: 30000 });
    assert.ifError(raw.error);
    return raw;
  };
  const slots = join(pc, 'slots');
  const setSlots = value => {
    mkdirSync(join(root, 'home', '.config', 'fleet-pr-test'), { recursive: true });
    writeFileSync(join(root, 'home', '.config', 'fleet-pr-test', 'heavy-slots'), value);
  };
  // 预先放一个别人的位置：owner 行「进程号 认领时间 令牌」
  const occupy = (name, pid, since = Math.floor(Date.now() / 1000)) => {
    mkdirSync(join(slots, name), { recursive: true });
    const line = `${pid} ${since} other-${name}\n`;
    writeFileSync(join(slots, name, 'owner'), line);
    return line;
  };
  const slotNames = () => (existsSync(slots) ? readdirSync(slots).filter(n => n.startsWith('heavy-')).sort() : []);
  const workDirs = () => (existsSync(pc) ? readdirSync(pc).filter(n => n.startsWith('work-')).sort() : []);
  return { ...fx, pc, slots, start, runSync, setSlots, occupy, slotNames, workDirs };
}

function deadPid() {
  const raw = spawnSync('/bin/bash', ['-c', 'true & wait; echo $!'], { encoding: 'utf8' });
  return Number(raw.stdout.trim());
}

const claimed = out => [...out.matchAll(/认领重测试位置 (heavy-\d+)/g)].map(m => m[1]);

test('#259 SC4: concurrent heavy runs never claim the same slot and each frees only its own slot and work dir', async t => {
  const fx = runnerFixture(t);
  fx.setSlots('5\n');
  const runs = Array.from({ length: 5 }, () => fx.start('sleep 2'));
  const results = await Promise.all(runs.map(r => r.done));
  for (const r of results) assert.equal(r.status, 0, r.stdout + r.stderr);
  const names = results.flatMap(r => claimed(r.stdout));
  assert.equal(names.length, 5, names.join(','));
  assert.equal(new Set(names).size, 5, '同一个位置被认领了两次：' + names.join(','));
  for (const r of results) assert.doesNotMatch(r.stdout, /排队中/);
  assert.deepEqual(fx.slotNames(), []);
  assert.deepEqual(fx.workDirs(), []);
});

test('#259 SC3/SC4: with one slot the second run queues until the first frees it, then runs', async t => {
  const fx = runnerFixture(t);
  fx.setSlots('1');
  const first = fx.start('echo first-start >> "$TEST_ROOT/order"; sleep 3; echo first-end >> "$TEST_ROOT/order"');
  // 等第一个认领到位置再发第二个
  for (let i = 0; i < 100 && !existsSync(join(fx.slots, 'heavy-1', 'owner')); i++) await new Promise(r => setTimeout(r, 50));
  const second = fx.start('echo second-start >> "$TEST_ROOT/order"');
  const [a, b] = await Promise.all([first.done, second.done]);
  assert.equal(a.status, 0, a.stdout + a.stderr);
  assert.equal(b.status, 0, b.stdout + b.stderr);
  assert.deepEqual(claimed(a.stdout), ['heavy-1']);
  assert.deepEqual(claimed(b.stdout), ['heavy-1']);
  assert.match(b.stdout, /1 个重测试位置都在跑，排队中（已等 \d+s）/);
  assert.equal(readFileSync(join(fx.root, 'order'), 'utf8'), 'first-start\nfirst-end\nsecond-start\n');
  assert.deepEqual(fx.slotNames(), []);
});

test('#259 SC3: when every slot stays busy past --wait the run exits 4 with the original BLOCKED text and touches nothing', t => {
  const fx = runnerFixture(t);
  fx.setSlots('2');
  const one = fx.occupy('heavy-1', process.pid);
  const two = fx.occupy('heavy-2', process.pid);
  mkdirSync(join(fx.pc, 'work-other'));
  const raw = fx.runSync('echo should-not-run >> "$TEST_ROOT/ran"', ['--wait', '0']);
  assert.equal(raw.status, 4, raw.stdout + raw.stderr);
  assert.match(raw.stderr, /^BLOCKED: 等测试锁超过 0s（.*slots）$/m);
  assert.equal(existsSync(join(fx.root, 'ran')), false);
  assert.equal(readFileSync(join(fx.slots, 'heavy-1', 'owner'), 'utf8'), one);
  assert.equal(readFileSync(join(fx.slots, 'heavy-2', 'owner'), 'utf8'), two);
  assert.deepEqual(fx.workDirs(), ['work-other']);
});

test('#259 SC4: pass, fail and TERM each release only their own slot and work dir', async t => {
  const fx = runnerFixture(t);
  fx.setSlots('2');
  const other = fx.occupy('heavy-2', process.pid);
  mkdirSync(join(fx.pc, 'work-other'));
  const untouched = () => {
    assert.equal(readFileSync(join(fx.slots, 'heavy-2', 'owner'), 'utf8'), other);
    assert.deepEqual(fx.slotNames(), ['heavy-2']);
    assert.deepEqual(fx.workDirs(), ['work-other']);
  };
  const pass = fx.runSync('true');
  assert.equal(pass.status, 0, pass.stdout + pass.stderr);
  assert.deepEqual(claimed(pass.stdout), ['heavy-1']);
  untouched();
  const fail = fx.runSync('exit 7');
  assert.equal(fail.status, 7, fail.stdout + fail.stderr);
  untouched();

  const run = fx.start('echo "$PWD" > "$TEST_ROOT/term-cwd"; sleep 30');
  for (let i = 0; i < 200 && !existsSync(join(fx.root, 'term-cwd')); i++) await new Promise(r => setTimeout(r, 50));
  assert.ok(existsSync(join(fx.slots, 'heavy-1', 'owner')), '没认领到位置');
  process.kill(-run.child.pid, 'SIGTERM');
  const term = await run.done;
  assert.equal(term.status, 143, term.stdout + term.stderr);
  untouched();
});

test('#259 SC4: a slot whose owner is gone or older than 90 minutes is reclaimed; live slots are left alone', t => {
  const fx = runnerFixture(t);
  fx.setSlots('2');
  const live = fx.occupy('heavy-1', process.pid);
  for (const [why, owner] of [
    ['dead owner', () => fx.occupy('heavy-2', deadPid())],
    ['91 minutes', () => fx.occupy('heavy-2', process.pid, Math.floor(Date.now() / 1000) - 91 * 60)],
    ['no owner file', () => mkdirSync(join(fx.slots, 'heavy-2'))],
  ]) {
    owner();
    const raw = fx.runSync('true', ['--wait', '0']);
    assert.equal(raw.status, 0, why + ': ' + raw.stdout + raw.stderr);
    assert.match(raw.stdout, /回收陈旧位置 heavy-2/, why);
    assert.deepEqual(claimed(raw.stdout), ['heavy-2'], why);
    assert.equal(readFileSync(join(fx.slots, 'heavy-1', 'owner'), 'utf8'), live, why);
    assert.deepEqual(fx.slotNames(), ['heavy-1'], why);
  }
  // 89 分钟、进程还活着：不算陈旧
  fx.occupy('heavy-2', process.pid, Math.floor(Date.now() / 1000) - 89 * 60);
  const busy = fx.runSync('true', ['--wait', '0']);
  assert.equal(busy.status, 4, busy.stdout + busy.stderr);
  assert.doesNotMatch(busy.stdout, /回收陈旧位置/);
});

test('#259 SC5: the slot count comes from ~/.config/fleet-pr-test/heavy-slots, defaulting to the measured value', t => {
  const fx = runnerFixture(t);
  const runner = readFileSync(join(scripts, 'runners', 'win-pr-test.sh'), 'utf8');
  const fallback = Number(runner.match(/^DEFAULT_HEAVY_SLOTS=(\d+)$/m)[1]);
  assert.ok(fallback >= 1);
  // 占满前 k 个位置，看第 k+1 个能不能认领（--wait 0：占满就退出 4）
  const probe = k => {
    rmSync(fx.slots, { recursive: true, force: true });
    for (let i = 1; i <= k; i++) fx.occupy('heavy-' + i, process.pid);
    return fx.runSync('true', ['--wait', '0']);
  };
  const maxSlots = () => {
    for (let k = 0; k < 10; k++) if (probe(k).status === 4) return k;
    return Infinity;
  };
  assert.equal(maxSlots(), fallback, '没有配置文件时用默认值');
  fx.setSlots('3\n');
  assert.equal(maxSlots(), 3);
  fx.setSlots('1');
  assert.equal(maxSlots(), 1);
  fx.setSlots('abc');
  assert.equal(maxSlots(), fallback, '内容无效时用默认值');
  assert.match(probe(0).stderr, /并行数「abc」无效/);
  fx.setSlots('0');
  assert.equal(maxSlots(), fallback);
});

test('#259 SC1: the light lane never queues, even when every heavy slot is busy', t => {
  const fx = runnerFixture(t);
  fx.setSlots('1');
  const busy = fx.occupy('heavy-1', process.pid);
  for (const [how, extra, envExtra] of [['--lane light', ['--lane', 'light', '--wait', '0'], {}], ['FLEET_PR_TEST_LANE', ['--wait', '0'], { FLEET_PR_TEST_LANE: 'light' }]]) {
    const raw = fx.runSync('echo ran >> "$TEST_ROOT/light"', extra, envExtra);
    assert.equal(raw.status, 0, how + ': ' + raw.stdout + raw.stderr);
    assert.match(raw.stdout, /轻量通道：不排队/, how);
    assert.doesNotMatch(raw.stdout, /排队中|认领重测试位置/, how);
    assert.equal(readFileSync(join(fx.slots, 'heavy-1', 'owner'), 'utf8'), busy, how);
  }
  assert.equal(readFileSync(join(fx.root, 'light'), 'utf8'), 'ran\nran\n');
  assert.deepEqual(fx.workDirs(), []);
  const bad = fx.runSync('true', ['--lane', 'fast']);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /--lane 只能是 light 或 heavy/);
});

test('#259: runner --help documents the lanes and the slot-count file', () => {
  const res = spawnSync('bash', [join(scripts, 'runners', 'win-pr-test.sh'), '--help'], { encoding: 'utf8', timeout: 15000 });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /--lane light\|heavy/);
  assert.match(res.stdout, /~\/\.config\/fleet-pr-test\/heavy-slots/);
  assert.match(res.stdout, /FLEET_PR_TEST_LANE/);
});

test('#259: sender passes the lane to the runner and honours FLEET_PR_TEST_WIN_RUNNER', t => {
  const { root, log, bash, shim, repos } = setup(t);
  shim('scp', 'exit 0');
  shim('sleep', 'exit 0');
  shim('ssh', 'while [[ "$1" == -o ]]; do shift 2; done; host="$1"; shift; command="$*"; if [[ "$#" == 0 ]]; then IFS= read -r command; fi; printf "%s\\n" "$command" >> "$TEST_LOG"; if [[ "$command" == *--base-head* ]]; then echo NONE; fi' + bundleRcMark);
  const sender = join(scripts, 'fleet-pr-test.sh');
  const runLine = (extra = [], envExtra = {}) => {
    writeFileSync(log, '');
    const raw = bash([sender, 'run', 'win', '--repo-dir', repos.old.path, ...extra], { TMPDIR: root, ...envExtra });
    assert.equal(raw.status, 0, raw.stdout + raw.stderr);
    return readFileSync(log, 'utf8').split('\n').filter(line => /--base-head|--bundle/.test(line));
  };
  const lane = lines => lines.find(line => line.includes('--bundle')).match(/FLEET_PR_TEST_LANE=(\S+) bash/)?.[1];
  assert.equal(lane(runLine()), 'heavy');
  assert.equal(lane(runLine(['--lane', 'light'])), 'light');
  assert.equal(lane(runLine([], { FLEET_PR_TEST_LANE: 'light' })), 'light');
  assert.equal(lane(runLine(['--lane', 'heavy'], { FLEET_PR_TEST_LANE: 'light' })), 'heavy');
  for (const line of runLine()) assert.match(line, /bash "\$HOME\/\.claude\/scripts\/fleet\/runners\/win-pr-test\.sh"/);
  const custom = runLine([], { FLEET_PR_TEST_WIN_RUNNER: '/d/Users/praise/_tmp/fleet-pr-test/runner-pr/win-pr-test.sh' });
  assert.equal(custom.length, 2);
  for (const line of custom) assert.match(line, /bash "\/d\/Users\/praise\/_tmp\/fleet-pr-test\/runner-pr\/win-pr-test\.sh"/);
  const bad = bash([sender, 'run', 'win', '--repo-dir', repos.old.path, '--lane', 'fast'], { TMPDIR: root });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /--lane 只能是 light 或 heavy/);
});

test('#279 SC1: the real runner exit code survives an ssh that reports every non-zero as 1', t => {
  const { root, bash, shim, repos } = setup(t);
  shim('scp', 'exit 0');
  shim('sleep', 'exit 0');
  const realBash = spawnSync('/usr/bin/env', ['bash', '-c', 'printf %s "$BASH"'], { encoding: 'utf8' }).stdout;
  assert.ok(realBash, '找不到 bash');
  // 远端的 bash：送测命令里的 `bash "$WIN_RUNNER" …` 落到这个假执行器，按 FAKE_REMOTE_RC 退出
  const remoteBin = join(root, 'remote-bin');
  mkdirSync(remoteBin);
  writeFileSync(join(remoteBin, 'bash'), '#!' + realBash + '\necho "runner: fake test output"\nexit "$FAKE_REMOTE_RC"\n');
  chmodSync(join(remoteBin, 'bash'), 0o755);
  // 模拟 praise-win-bash：真跑标准输入里的命令，输出按 Windows 换行（CRLF）回来；
  // 像 PowerShell 一样把非 0 退出码一律报成 1。FAKE_DROP_MARK=1 时吞掉标记行且报 0（ssh 说成功也不能信）
  shim('ssh', [
    'while [[ "$1" == -o ]]; do shift 2; done',
    'script="$(cat)"',
    'if [[ "$script" == *--base-head* ]]; then echo NONE; exit 0; fi',
    'if [[ "$script" == "mkdir -p "* ]]; then exit 0; fi',
    'rc=0; PATH="$TEST_ROOT/remote-bin:$PATH" "$TEST_REAL_BASH" -c "$script" > "$TEST_ROOT/remote.out" 2>&1 || rc=$?',
    'while IFS= read -r l; do [[ "${FAKE_DROP_MARK:-0}" == 1 && "$l" == __FLEET_PR_TEST_RC__=* ]] || printf "%s\\r\\n" "$l"; done < "$TEST_ROOT/remote.out"',
    'if [[ "${FAKE_DROP_MARK:-0}" == 1 ]]; then exit 0; fi',
    '[[ "$rc" == 0 ]] || exit 1',
  ].join('\n'));
  const sender = join(scripts, 'fleet-pr-test.sh');
  const send = (rc, extra = {}) => bash([sender, 'run', 'win', '--repo-dir', repos.old.path], {
    TMPDIR: root, TEST_REAL_BASH: realBash, FAKE_REMOTE_RC: String(rc), ...extra,
  });
  for (const [rc, summary, overall] of [[0, 'win=PASS', 0], [1, 'win=FAIL(1)', 1], [4, 'win=FAIL(4)', 3]]) {
    const raw = send(rc);
    assert.equal(raw.status, overall, `远端 ${rc}：` + raw.stdout + raw.stderr);
    assert.match(raw.stdout, new RegExp('结论：' + summary.replace(/[()]/g, '\\$&') + ' '), raw.stdout);
    assert.match(raw.stdout, /runner: fake test output/);
    assert.doesNotMatch(raw.stdout, /__FLEET_PR_TEST_RC__/, '标记行不进日志');
  }
  const noMark = send(0, { FAKE_DROP_MARK: '1' });
  assert.equal(noMark.status, 3, noMark.stdout + noMark.stderr);
  assert.match(noMark.stdout, /没收到 Windows 端的退出码标记/);
  assert.match(noMark.stdout, /结论：win=FAIL\(3\) /);
});

test('#259 SC4 (review P2): two runs that both see a stale scan lock and a stale slot never both claim it', async t => {
  const fx = runnerFixture(t);
  fx.setSlots('1');
  // 让「判陈旧」和「动手收回」之间拉开固定的时间差：对短锁和 heavy-1 的每次 rm / mv 按先后领号，第 k 个等 k×0.3 秒。
  // 两个进程同时看到陈旧的短锁和陈旧的 heavy-1；只靠「判完就删」时，后动手的那个会删掉先到者刚拿到的新锁和新位置。
  for (const name of ['rm', 'mv']) {
    const real = spawnSync('/bin/bash', ['-c', 'command -v "$1"', 'bash', name], { encoding: 'utf8' }).stdout.trim();
    fx.shim(name, [
      'for a in "$@"; do case "$a" in */slots/.scan | */slots/heavy-1)',
      '  i=0; until mkdir "$TEST_ROOT/tickets/$i" 2>/dev/null; do i=$((i + 1)); done',
      '  sleep "$(awk -v i="$i" \'BEGIN { print i * 0.3 }\')"; break ;;',
      'esac; done',
      `exec "${real}" "$@"`,
    ].join('\n'));
  }
  const dead = deadPid();
  for (let trial = 1; trial <= 3; trial++) {
    rmSync(fx.pc, { recursive: true, force: true });
    rmSync(join(fx.root, 'tickets'), { recursive: true, force: true });
    mkdirSync(join(fx.root, 'tickets'));
    mkdirSync(join(fx.slots, '.scan'), { recursive: true });
    writeFileSync(join(fx.slots, '.scan', 'owner'), `${dead} 1700000000 dead-scan\n`);
    mkdirSync(join(fx.slots, 'heavy-1'));
    writeFileSync(join(fx.slots, 'heavy-1', 'owner'), `${dead} 1700000000 dead-slot\n`);
    // 测试命令占着 inuse 目录跑 2 秒：两个同时跑就会有一个建不了它
    const cmd = 'mkdir "$TEST_ROOT/inuse" || echo overlap >> "$TEST_ROOT/overlap"; sleep 2; rm -r "$TEST_ROOT/inuse"';
    rmSync(join(fx.root, 'overlap'), { force: true });
    const runs = [fx.start(cmd, ['--wait', '0']), fx.start(cmd, ['--wait', '0'])];
    const results = await Promise.all(runs.map(r => r.done));
    for (const r of results) assert.ok(r.status === 0 || r.status === 4, `trial ${trial}: rc=${r.status} ${r.stderr}`);
    assert.ok(results.some(r => claimed(r.stdout).length > 0), `trial ${trial}: 没有进程认领到`);
    assert.equal(existsSync(join(fx.root, 'overlap')), false, `trial ${trial}: 两个进程同时占着 heavy-1 在跑`);
    assert.deepEqual(fx.slotNames(), [], `trial ${trial}`);
  }
});

test('#259 SC4 (review P2): a work dir that cannot be deleted does not stop the slot from being released', { skip: process.getuid?.() === 0 && 'root 能删只读目录，构造不出删不掉的工作目录' }, t => {
  const fx = runnerFixture(t);
  fx.setSlots('1');
  // 模拟 Windows 上文件被占用删不掉：工作目录里留一个只读子目录
  try {
    const raw = fx.runSync('mkdir -p locked && : > locked/file && chmod 555 locked; exit 3');
    assert.equal(raw.status, 3, raw.stdout + raw.stderr);
    assert.deepEqual(claimed(raw.stdout), ['heavy-1']);
    assert.equal(fx.workDirs().length, 1, '这个用例的前提：工作目录确实没删掉');
    assert.deepEqual(fx.slotNames(), [], '删不掉工作目录时位置也要释放');
  } finally {
    spawnSync('/bin/bash', ['-c', 'chmod -R u+w "$1" 2>/dev/null; true', 'bash', fx.pc]);
  }
});
