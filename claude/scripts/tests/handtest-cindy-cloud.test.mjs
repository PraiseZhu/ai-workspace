// handtest-cindy-cloud.sh 的单元测试。
// 桩掉 ssh：桩程序丢掉 ssh 选项和主机名，把剩下的远端命令交给本机 bash 执行；
// 测试进程的 HOME 指向临时目录，所以「远端」的 ~/handtest/ 也落在临时目录里。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = resolve(HERE, '..', 'fleet', 'handtest-cindy-cloud.sh');
const MAX_SECS = 900;

const SSH_STUB = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$HANDTEST_TEST_CALLS"
while [ $# -gt 0 ]; do
  case "$1" in
    -o) shift 2 ;;
    -*) shift ;;
    *) break ;;
  esac
done
shift
exec bash -c "$*"
`;

// helpers

function makeEnv({ npmStub, packageJson = false, env: extraEnv = {}, unsetDisplay = false, unsetXauthority = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'handtest-test-'));
  const bin = join(root, 'bin');
  const home = join(root, 'home');
  const repo = join(root, 'repo');
  const fakeTmp = join(root, 'fake-tmp');
  mkdirSync(bin);
  mkdirSync(home);
  mkdirSync(repo);
  mkdirSync(fakeTmp);
  writeFileSync(join(bin, 'ssh'), SSH_STUB, 'utf8');
  chmodSync(join(bin, 'ssh'), 0o755);
  const SUDO_STUB = [
    '#!' + '/usr/bin/env bash',
    'if [ -n "${HANDTEST_SUDO_CALLS:-}" ]; then printf "%s\\n" "$*" >> "$HANDTEST_SUDO_CALLS"; fi',
    'target_user=""',
    'set_home=0',
    'while [ $# -gt 0 ]; do',
    '  case "$1" in',
    '    -n) shift ;;',
    '    -H) set_home=1; shift ;;',
    '    -u) target_user="$2"; shift 2 ;;',
    '    --) shift; break ;;',
    '    -*) shift ;;',
    '    *) break ;;',
    '  esac',
    'done',
    'if [ "$set_home" = 1 ] && [ -n "$target_user" ] && [ -n "${HANDTEST_FAKE_HOMES_ROOT:-}" ]; then',
    '  export HOME="${HANDTEST_FAKE_HOMES_ROOT}/${target_user}"',
    '  mkdir -p "$HOME"',
    'fi',
    'exec "$@"',
    '',
  ].join('\n');
  writeFileSync(join(bin, 'sudo'), SUDO_STUB, 'utf8');
  chmodSync(join(bin, 'sudo'), 0o755);
  // 隔开本机全局 git 配置（如 commit.gpgsign=true 会在测试里等签名）
  const gitConfig = join(root, 'gitconfig');
  writeFileSync(gitConfig, '[user]\n\tname = t\n\temail = t@example.com\n', 'utf8');
  const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: '1' };
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo, env: gitEnv });
  writeFileSync(join(repo, 'hello.txt'), 'hello\n', 'utf8');
  if (packageJson) writeFileSync(join(repo, 'package.json'), '{"name":"handtest-fixture","private":true}\n', 'utf8');
  if (npmStub) {
    writeFileSync(join(bin, 'npm'), `#!/usr/bin/env bash\n${npmStub}\n`, 'utf8');
    chmodSync(join(bin, 'npm'), 0o755);
  }
  execFileSync('git', ['add', '.'], { cwd: repo, env: gitEnv });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo, env: gitEnv });
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8', env: gitEnv }).trim();
  const env = {
    ...gitEnv,
    PATH: `${bin}${delimiter}${process.env.PATH}`,
    HOME: home,
    HANDTEST_TMPDIR: fakeTmp.replace(/\\/g, '/'),
    HANDTEST_TEST_CALLS: join(root, 'calls.log'),
    HANDTEST_XAUTHORITY: '/dev/null',
    HANDTEST_DISPLAY: ':0',
    ...extraEnv,
  };
  if (unsetDisplay) delete env.HANDTEST_DISPLAY;
  if (unsetXauthority) delete env.HANDTEST_XAUTHORITY;
  if (!('HANDTEST_HOST' in extraEnv)) delete env.HANDTEST_HOST;
  if (!('HANDTEST_REMOTE_USER' in extraEnv)) delete env.HANDTEST_REMOTE_USER;
  const lockPath = join(home, 'handtest', 'handtest.lock');
  return { root, home, repo, fakeTmp, sha, env, lockPath, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

// 用异步 execFile：测试进程的事件循环要继续跑，被结束的 sleep 子进程才会被回收，不会留成僵尸
function runScript(ctx, args) {
  const started = Date.now();
  return new Promise((resolvePromise) => {
    execFile('bash', [SCRIPT, ...args], { env: ctx.env, cwd: ctx.repo, timeout: 60_000 }, (err, stdout, stderr) => {
      resolvePromise({ code: err ? (err.code ?? 1) : 0, out: `${stdout}${stderr}`, ms: Date.now() - started });
    });
  });
}

test('新旧入口逐参数转发，输出流和退出码一致', (t) => {
  const ctx = makeEnv();
  t.after(ctx.cleanup);
  const linux = join(dirname(SCRIPT), 'handtest-linux.sh');
  // 装配按内容写文件，脚本可能只有读权限。按文档用 bash 调用装配副本。
  const installed = join(ctx.home, 'fleet scripts');
  mkdirSync(installed);
  const entries = ['handtest-linux.sh', 'handtest-cindy-cloud.sh'];
  for (const name of entries) {
    writeFileSync(join(installed, name), readFileSync(join(dirname(SCRIPT), name)), { mode: 0o644 });
  }
  function invoke(script, args) {
    const { error, status, stdout, stderr } = spawnSync(script, args, {
      cwd: ctx.repo, env: ctx.env, encoding: 'utf8', timeout: 10_000,
    });
    assert.ifError(error);
    return { status, stdout, stderr };
  }
  for (const [args, code] of [
    [['--help'], 0],
    [['--host', 'fixture', 'status'], 0],
    [[], 2],
    [['--host', 'fixture', 'bad name *'], 2],
    [['--host', ''], 2],
  ]) {
    const expected = invoke(linux, args);
    assert.equal(expected.status, code, JSON.stringify(args));
    assert.deepEqual(invoke(SCRIPT, args), expected, JSON.stringify(args));
    for (const name of entries) {
      assert.deepEqual(invoke('bash', [join(installed, name), ...args]), expected, name + JSON.stringify(args));
    }
  }
});

// 模拟被测程序：detached 让它自成进程组（进程组号等于进程号），和真实启动方式一致
function spawnSleeper() {
  const child = spawn('sleep', ['300'], { detached: true, stdio: 'ignore' });
  const exited = new Promise((r) => child.once('exit', () => r(true)));
  return { child, exited };
}

// 进程启动时间，与脚本 r_pstart 同一取法（LC_ALL=C 的 ps lstart，压缩空格）
function pstartOf(pid) {
  return execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } })
    .replace(/\s+/g, ' ')
    .trim();
}

function writeLock(ctx, { state = 'running', started, pid = '', pstart = '', sha = 'a'.repeat(40), cmd = 'xmessage handtest-ok', token = 'tok-1' }) {
  mkdirSync(dirname(ctx.lockPath), { recursive: true });
  writeFileSync(ctx.lockPath, `token=${token}\nstate=${state}\nstarted=${started}\npid=${pid}\npstart=${pstart}\nsha=${sha}\ncmd=${cmd}\n`, 'utf8');
}

function nowSecs() {
  return Math.floor(Date.now() / 1000);
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitExited(exited, ms) {
  return Promise.race([exited, new Promise((r) => setTimeout(() => r(false), ms))]);
}

function calls(ctx) {
  return existsSync(ctx.env.HANDTEST_TEST_CALLS) ? readFileSync(ctx.env.HANDTEST_TEST_CALLS, 'utf8') : '';
}

function killQuietly(child) {
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    // 已经结束
  }
}

// SC1

test('SC1 已有手测在跑时 run 在 5 秒内以非 0 退出，输出含「手测锁被占用」，不打包不上传、不动现有手测', async () => {
  const ctx = makeEnv();
  const { child } = spawnSleeper();
  try {
    writeLock(ctx, { started: nowSecs() - 30, pid: child.pid, pstart: pstartOf(child.pid) });
    const before = readFileSync(ctx.lockPath, 'utf8');
    const r = await runScript(ctx, ['run', '--repo-dir', ctx.repo, '--cmd', 'xmessage second']);
    assert.notEqual(r.code, 0, r.out);
    assert.equal(r.code, 4, r.out);
    assert.match(r.out, /手测锁被占用/);
    assert.ok(r.ms < 5000, `应在 5 秒内退出，实际 ${r.ms}ms`);
    assert.doesNotMatch(calls(ctx), /\.incoming-/, '锁被占用时不应上传快照包');
    assert.equal(readFileSync(ctx.lockPath, 'utf8'), before, '不应改动正在跑的手测的锁');
    assert.ok(isAlive(child.pid), '不应结束正在跑的被测程序');
    const branches = execFileSync('git', ['branch', '--list', 'handtest/*'], { cwd: ctx.repo, encoding: 'utf8' });
    assert.equal(branches.trim(), '', '不应在作者仓留下临时分支');
  } finally {
    killQuietly(child);
    ctx.cleanup();
  }
});

test('SC1 正在准备（还没启动）的手测也占着锁', async () => {
  const ctx = makeEnv();
  try {
    writeLock(ctx, { state: 'preparing', started: nowSecs() - 5 });
    const r = await runScript(ctx, ['run', '--cmd', 'xmessage second']);
    assert.equal(r.code, 4, r.out);
    assert.match(r.out, /手测锁被占用/);
    assert.ok(existsSync(ctx.lockPath));
  } finally {
    ctx.cleanup();
  }
});

// SC2

test('SC2 锁的启动时间超过 15 分钟时 status 结束被测程序并删锁，输出含「已超时结束」', async () => {
  const ctx = makeEnv();
  const { child, exited } = spawnSleeper();
  try {
    writeLock(ctx, { started: nowSecs() - MAX_SECS - 1, pid: child.pid, pstart: pstartOf(child.pid) });
    const r = await runScript(ctx, ['status']);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /已超时结束/);
    assert.equal(existsSync(ctx.lockPath), false, '锁文件应已删除');
    assert.equal(await waitExited(exited, 5000), true, '被测程序应已结束');
  } finally {
    killQuietly(child);
    ctx.cleanup();
  }
});

test('SC2 超过 15 分钟且被测程序已被到点结束时，status 仍删锁并报「已超时结束」', async () => {
  const ctx = makeEnv();
  const { child, exited } = spawnSleeper();
  process.kill(-child.pid, 'SIGKILL');
  await waitExited(exited, 5000);
  try {
    writeLock(ctx, { started: nowSecs() - MAX_SECS - 30, pid: child.pid });
    const r = await runScript(ctx, ['status']);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /已超时结束/);
    assert.match(r.out, /当前没有手测/);
    assert.equal(existsSync(ctx.lockPath), false, '锁文件应已删除');
  } finally {
    ctx.cleanup();
  }
});

test('SC2 stop 调用时也先清超时手测', async () => {
  const ctx = makeEnv();
  const { child, exited } = spawnSleeper();
  try {
    writeLock(ctx, { started: nowSecs() - MAX_SECS - 60, pid: child.pid, pstart: pstartOf(child.pid) });
    const r = await runScript(ctx, ['stop']);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /已超时结束/);
    assert.equal(existsSync(ctx.lockPath), false);
    assert.equal(await waitExited(exited, 5000), true);
  } finally {
    killQuietly(child);
    ctx.cleanup();
  }
});

test('SC2 边界：没到 15 分钟的手测 status 只报告，不结束、不删锁', async () => {
  const ctx = makeEnv();
  const { child } = spawnSleeper();
  try {
    writeLock(ctx, { started: nowSecs() - MAX_SECS + 60, pid: child.pid, pstart: pstartOf(child.pid) });
    const r = await runScript(ctx, ['status']);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /当前手测：提交 a{40}，状态 running/);
    assert.doesNotMatch(r.out, /已超时结束/);
    assert.ok(existsSync(ctx.lockPath));
    assert.ok(isAlive(child.pid));
  } finally {
    killQuietly(child);
    ctx.cleanup();
  }
});

// status / stop

test('被测程序已自己退出时 status 释放锁', async () => {
  const ctx = makeEnv();
  const { child, exited } = spawnSleeper();
  process.kill(-child.pid, 'SIGKILL');
  await waitExited(exited, 5000);
  try {
    writeLock(ctx, { started: nowSecs() - 10, pid: child.pid });
    const r = await runScript(ctx, ['status']);
    assert.match(r.out, /被测程序已退出，已释放手测锁/);
    assert.match(r.out, /当前没有手测/);
    assert.equal(existsSync(ctx.lockPath), false);
  } finally {
    ctx.cleanup();
  }
});

test('stop 结束整组被测程序并删除锁文件；没有手测时 stop 正常返回', async () => {
  const ctx = makeEnv();
  const { child, exited } = spawnSleeper();
  try {
    writeLock(ctx, { started: nowSecs() - 10, pid: child.pid, pstart: pstartOf(child.pid) });
    const r = await runScript(ctx, ['stop']);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /已结束被测程序并释放手测锁/);
    assert.equal(existsSync(ctx.lockPath), false);
    assert.equal(await waitExited(exited, 5000), true);
    const again = await runScript(ctx, ['stop']);
    assert.equal(again.code, 0, again.out);
    assert.match(again.out, /当前没有手测/);
  } finally {
    killQuietly(child);
    ctx.cleanup();
  }
});

test('锁里的进程号不是进程组长（可能已被别的程序复用）时不误杀', async () => {
  const ctx = makeEnv();
  const bystander = spawn('sleep', ['300'], { stdio: 'ignore' });
  try {
    writeLock(ctx, { started: nowSecs() - MAX_SECS - 1, pid: bystander.pid, pstart: pstartOf(bystander.pid) });
    const r = await runScript(ctx, ['status']);
    assert.match(r.out, /已超时结束/);
    assert.equal(existsSync(ctx.lockPath), false);
    assert.ok(isAlive(bystander.pid), '不是进程组长的进程不应被结束');
  } finally {
    bystander.kill('SIGKILL');
    ctx.cleanup();
  }
});

test('进程号已被无关的进程组长复用时：超时 status、stop 都只删锁、不杀它', async () => {
  const ctx = makeEnv();
  // 无关程序：自成进程组（像桌面服务、Cindy），进程号恰好等于锁里记的，但启动时间对不上
  const { child } = spawnSleeper();
  const stalePstart = 'Thu Jan 1 00:00:00 2026';
  try {
    assert.notEqual(pstartOf(child.pid), stalePstart);
    writeLock(ctx, { started: nowSecs() - MAX_SECS - 1, pid: child.pid, pstart: stalePstart });
    const r = await runScript(ctx, ['status']);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /已超时结束/);
    assert.equal(existsSync(ctx.lockPath), false, '锁文件应已删除');
    assert.ok(isAlive(child.pid), '超时清理不应结束复用了进程号的无关程序');

    writeLock(ctx, { started: nowSecs() - 10, pid: child.pid, pstart: stalePstart });
    const s = await runScript(ctx, ['stop']);
    assert.equal(s.code, 0, s.out);
    assert.equal(existsSync(ctx.lockPath), false, '锁文件应已删除');
    assert.ok(isAlive(child.pid), 'stop 不应结束复用了进程号的无关程序');
  } finally {
    killQuietly(child);
    ctx.cleanup();
  }
});

test('装依赖期间锁被 stop 删掉：run 不启动被测程序、不重建锁、退出码 4', async () => {
  // npm 桩模拟「装依赖时有人调了 stop」：直接删锁
  const ctx = makeEnv({ packageJson: true, npmStub: 'rm -f "$HOME/handtest/handtest.lock"' });
  try {
    const r = await runScript(ctx, ['run', '--repo-dir', ctx.repo, '--cmd', 'touch launched.marker; exec sleep 60']);
    assert.equal(r.code, 4, r.out);
    assert.match(r.out, /不启动/);
    assert.equal(existsSync(ctx.lockPath), false, '锁不应被重建');
    assert.equal(existsSync(join(ctx.home, 'handtest', ctx.sha.slice(0, 12), 'launched.marker')), false, '被测程序不应启动');
  } finally {
    await runScript(ctx, ['stop']);
    ctx.cleanup();
  }
});

test('装依赖期间锁被删且另一个 run 已拿到新锁：本次不启动、不覆盖别人的锁', async () => {
  const foreign = 'token=other-run\nstate=preparing\nstarted=4102444800\npid=\npstart=\nsha=' + 'b'.repeat(40) + '\ncmd=xmessage other\n';
  // npm 桩模拟「装依赖时锁被清掉，另一个 run 随即拿到锁」：把别人的锁放进去
  const ctx = makeEnv({ packageJson: true, npmStub: 'cp "$HANDTEST_TEST_FOREIGN_LOCK" "$HOME/handtest/handtest.lock"' });
  ctx.env.HANDTEST_TEST_FOREIGN_LOCK = join(ctx.root, 'foreign.lock');
  writeFileSync(ctx.env.HANDTEST_TEST_FOREIGN_LOCK, foreign, 'utf8');
  try {
    const r = await runScript(ctx, ['run', '--repo-dir', ctx.repo, '--cmd', 'touch launched.marker; exec sleep 60']);
    assert.equal(r.code, 4, r.out);
    assert.equal(readFileSync(ctx.lockPath, 'utf8'), foreign, '别的 run 的锁应原样保留');
    assert.equal(existsSync(join(ctx.home, 'handtest', ctx.sha.slice(0, 12), 'launched.marker')), false, '被测程序不应启动');
  } finally {
    ctx.cleanup();
  }
});

test('默认目标主机为 cindy-sg-cindy，且 --host 在子命令前后都能覆盖默认主机与 HANDTEST_HOST', async () => {
  const ctx = makeEnv();
  try {
    const defStatus = await runScript(ctx, ['status']);
    assert.equal(defStatus.code, 0, defStatus.out);
    assert.match(calls(ctx), / cindy-sg-cindy bash -s -- __remote status/);

    const defStop = await runScript(ctx, ['stop']);
    assert.equal(defStop.code, 0, defStop.out);
    assert.match(calls(ctx), / cindy-sg-cindy bash -s -- __remote stop/);
  } finally {
    ctx.cleanup();
  }

  for (const args of [
    ['--host', 'praise-cloud-sg', 'status'],
    ['status', '--host', 'praise-cloud-sg'],
    ['--host', 'praise-cloud-sg', 'stop'],
    ['stop', '--host', 'praise-cloud-sg'],
  ]) {
    const subCtx = makeEnv({ env: { HANDTEST_HOST: 'legacy-env-host' } });
    try {
      const r = await runScript(subCtx, args);
      assert.equal(r.code, 0, `${args.join(' ')}: ${r.out}`);
      assert.match(calls(subCtx), / praise-cloud-sg .*sudo -n -u '?cindy'? -H .*__remote (status|stop)/);
      assert.doesNotMatch(calls(subCtx), /legacy-env-host|cindy-sg-cindy/);
    } finally {
      subCtx.cleanup();
    }
  }

  // run 子命令前后传 --host 均覆盖 HANDTEST_HOST，且 praise-cloud-sg 全链路切到 cindy 账号
  for (const args of [
    ['--host', 'praise-cloud-sg', 'run', '--repo-dir', 'REPO', '--cmd', 'true'],
    ['run', '--host', 'praise-cloud-sg', '--repo-dir', 'REPO', '--cmd', 'true'],
  ]) {
    const runCtx = makeEnv({
      packageJson: true,
      npmStub: 'rm -f "$HOME/handtest/handtest.lock"',
      env: { HANDTEST_HOST: 'legacy-env-host' },
    });
    try {
      const resolved = args.map((a) => (a === 'REPO' ? runCtx.repo : a));
      const r = await runScript(runCtx, resolved);
      assert.equal(r.code, 4, `${args.join(' ')}: ${r.out}`);
      const log = calls(runCtx);
      assert.match(log, / praise-cloud-sg .*sudo -n -u '?cindy'? -H .*__remote acquire /);
      assert.match(log, / praise-cloud-sg .*sudo -n -u '?cindy'? -H .*mkdir -p.*handtest/);
      assert.match(log, / praise-cloud-sg .*sudo -n -u '?cindy'? -H .*__remote launch /);
      assert.doesNotMatch(log, /legacy-env-host|cindy-sg-cindy/);
    } finally {
      runCtx.cleanup();
    }
  }
});

test('--host 缺值或非法主机别名时返回 2 且不连 SSH', async () => {
  const cases = [
    [['--host'], /--host 缺少取值/],
    [['status', '--host'], /--host 缺少取值/],
    [['stop', '--host'], /--host 缺少取值/],
    [['run', '--host'], /--host 缺少取值/],
    [['--host', '', 'status'], /--host 主机别名不合法/],
    [['status', '--host', ''], /--host 主机别名不合法/],
    [['--host', '-oProxyCommand=x', 'status'], /--host 主机别名不合法/],
    [['status', '--host', '-bad'], /--host 主机别名不合法/],
    [['stop', '--host', '-bad'], /--host 主机别名不合法/],
    [['run', '--host', '-bad', '--cmd', 'true'], /--host 主机别名不合法/],
    [['run', '--host', 'bad host', '--cmd', 'true'], /--host 主机别名不合法/],
    [['status', '--unknown'], /未知参数/],
    [['stop', '--unknown'], /未知参数/],
  ];
  for (const [args, pattern] of cases) {
    const ctx = makeEnv();
    try {
      const r = await runScript(ctx, args);
      assert.equal(r.code, 2, `${args.join(' ')}: ${r.out}`);
      assert.match(r.out, pattern, `${args.join(' ')}: ${r.out}`);
      assert.equal(calls(ctx), '', `${args.join(' ')} 不应触发 ssh`);
    } finally {
      ctx.cleanup();
    }
  }
});

test('DISPLAY 按主机自动适配（cindy-sg-cindy → :99，praise-cloud-sg / sg-cloud → :1）且 HANDTEST_DISPLAY 显式覆盖最高优先', async () => {
  const cases = [
    { name: '默认 cindy-sg-cindy', args: [], unsetDisplay: true, expectedHost: 'cindy-sg-cindy', expectedDisplay: ':99' },
    { name: 'praise-cloud-sg 默认 :1', args: ['--host', 'praise-cloud-sg'], unsetDisplay: true, expectedHost: 'praise-cloud-sg', expectedDisplay: ':1' },
    { name: 'sg-cloud 默认 :1', args: ['--host', 'sg-cloud'], unsetDisplay: true, expectedHost: 'sg-cloud', expectedDisplay: ':1' },
    { name: '其他主机默认 :99', args: ['--host', 'other-linux'], unsetDisplay: true, expectedHost: 'other-linux', expectedDisplay: ':99' },
    { name: 'HANDTEST_DISPLAY 覆盖 cindy-sg-cindy', args: [], env: { HANDTEST_DISPLAY: ':42' }, expectedHost: 'cindy-sg-cindy', expectedDisplay: ':42' },
    { name: 'HANDTEST_DISPLAY 覆盖 praise-cloud-sg', args: ['--host', 'praise-cloud-sg'], env: { HANDTEST_DISPLAY: ':42' }, expectedHost: 'praise-cloud-sg', expectedDisplay: ':42' },
    { name: 'HANDTEST_DISPLAY 覆盖 sg-cloud', args: ['--host', 'sg-cloud'], env: { HANDTEST_DISPLAY: ':42' }, expectedHost: 'sg-cloud', expectedDisplay: ':42' },
  ];
  for (const c of cases) {
    const ctx = makeEnv({
      packageJson: true,
      npmStub: 'rm -f "$HOME/handtest/handtest.lock"',
      unsetDisplay: Boolean(c.unsetDisplay),
      env: c.env ?? {},
    });
    try {
      const r = await runScript(ctx, ['run', ...c.args, '--repo-dir', ctx.repo, '--cmd', 'true']);
      assert.equal(r.code, 4, `${c.name}: ${r.out}`);
      const launchLine = calls(ctx).split('\n').find((line) => line.includes('__remote launch '));
      assert.ok(launchLine, `${c.name}: 缺少 launch 调用\n${calls(ctx)}`);
      assert.match(launchLine, new RegExp(` ${c.expectedHost} .*__remote launch `), launchLine);
      assert.match(launchLine, new RegExp(`${c.expectedDisplay.replace(':', '\\:')} ${c.expectedHost}['"]?(?:; fi)?$`), launchLine);
    } finally {
      ctx.cleanup();
    }
  }
});

test('r_find_xauth 按 DISPLAY（:99 vs :1）严格隔离且 HANDTEST_XAUTHORITY 最高优先', async () => {
  // 1) :99 无 xvfb-run.*/Xauthority 但存在 $HOME/.Xauthority → 必须退出码 1、不清空旧目录、不解包不启动
  {
    const ctx = makeEnv({ unsetDisplay: true, unsetXauthority: true });
    try {
      writeFileSync(join(ctx.home, '.Xauthority'), 'stale-home-cookie\n', 'utf8');
      const prevDir = join(ctx.home, 'handtest', 'prev-run');
      mkdirSync(prevDir, { recursive: true });
      writeFileSync(join(prevDir, 'keep.txt'), 'keep\n', 'utf8');

      const find99 = await runScript(ctx, ['__remote', 'find-xauth', ':99']);
      assert.equal(find99.code, 1, find99.out);

      const r = await runScript(ctx, ['run', '--repo-dir', ctx.repo, '--cmd', 'touch launched.marker; exec sleep 60']);
      assert.equal(r.code, 1, r.out);
      assert.match(r.out, /找不到桌面 :99 的 Xauthority/);
      assert.ok(existsSync(join(prevDir, 'keep.txt')), ':99 缺 Xauthority 时不应清空已有目录');
      assert.equal(existsSync(join(ctx.home, 'handtest', ctx.sha.slice(0, 12))), false, ':99 缺 Xauthority 时不应解包或启动');
      assert.equal(existsSync(ctx.lockPath), false, '失败退出后 cleanup 应释放手测锁');
    } finally {
      ctx.cleanup();
    }
  }

  // 2) :99 存在多个 xvfb-run.*/Xauthority → 选中最新那份
  {
    const ctx = makeEnv({ unsetDisplay: true, unsetXauthority: true });
    try {
      const oldDir = join(ctx.fakeTmp, 'xvfb-run.older');
      const newDir = join(ctx.fakeTmp, 'xvfb-run.newer');
      mkdirSync(oldDir, { recursive: true });
      mkdirSync(newDir, { recursive: true });
      const oldAuth = join(oldDir, 'Xauthority');
      const newAuth = join(newDir, 'Xauthority');
      writeFileSync(oldAuth, 'old\n', 'utf8');
      writeFileSync(newAuth, 'new\n', 'utf8');
      utimesSync(oldAuth, 1_700_000_000, 1_700_000_000);
      utimesSync(newAuth, 1_700_000_100, 1_700_000_100);
      writeFileSync(join(ctx.home, '.Xauthority'), 'home\n', 'utf8');

      const find99 = await runScript(ctx, ['__remote', 'find-xauth', ':99']);
      assert.equal(find99.code, 0, find99.out);
      assert.equal(find99.out.trim(), `${ctx.env.HANDTEST_TMPDIR}/xvfb-run.newer/Xauthority`);
    } finally {
      ctx.cleanup();
    }
  }

  // 3) :1 同时存在残留 xvfb-run.*/Xauthority 与 $HOME/.Xauthority → 选中 $HOME/.Xauthority
  {
    const ctx = makeEnv({ unsetDisplay: true, unsetXauthority: true });
    try {
      const staleDir = join(ctx.fakeTmp, 'xvfb-run.stale99');
      mkdirSync(staleDir, { recursive: true });
      writeFileSync(join(staleDir, 'Xauthority'), 'stale-99\n', 'utf8');
      writeFileSync(join(ctx.home, '.Xauthority'), 'real-1\n', 'utf8');

      const find1 = await runScript(ctx, ['__remote', 'find-xauth', ':1']);
      assert.equal(find1.code, 0, find1.out);
      const norm = (p) => p.replace(/\\/g, '/').replace(/^\/([a-zA-Z])\//, (_, d) => `${d.toUpperCase()}:/`);
      assert.equal(norm(find1.out.trim()), norm(join(ctx.home, '.Xauthority')));
    } finally {
      ctx.cleanup();
    }
  }

  // 4) :1 无 $HOME/.Xauthority（即使存在 xvfb-run.*/Xauthority）→ 必须退出码 1、不清空旧目录、不解包不启动
  {
    const ctx = makeEnv({ unsetDisplay: true, unsetXauthority: true });
    try {
      const staleDir = join(ctx.fakeTmp, 'xvfb-run.stale99');
      mkdirSync(staleDir, { recursive: true });
      writeFileSync(join(staleDir, 'Xauthority'), 'stale-99\n', 'utf8');
      const prevDir = join(ctx.home, 'handtest', 'prev-run');
      mkdirSync(prevDir, { recursive: true });
      writeFileSync(join(prevDir, 'keep.txt'), 'keep\n', 'utf8');

      const find1 = await runScript(ctx, ['__remote', 'find-xauth', ':1']);
      assert.equal(find1.code, 1, find1.out);

      const r = await runScript(ctx, ['run', '--host', 'praise-cloud-sg', '--repo-dir', ctx.repo, '--cmd', 'touch launched.marker; exec sleep 60']);
      assert.equal(r.code, 1, r.out);
      assert.match(r.out, /找不到桌面 :1 的 Xauthority/);
      assert.ok(existsSync(join(prevDir, 'keep.txt')), ':1 缺 Xauthority 时不应清空已有目录');
      assert.equal(existsSync(join(ctx.home, 'handtest', ctx.sha.slice(0, 12))), false, ':1 缺 Xauthority 时不应解包或启动');
      assert.equal(existsSync(ctx.lockPath), false, '失败退出后 cleanup 应释放手测锁');
    } finally {
      ctx.cleanup();
    }
  }

  // 5) HANDTEST_XAUTHORITY 显式设置时在 :99 与 :1 下均最高优先覆盖
  {
    const ctx = makeEnv({ unsetDisplay: true, env: { HANDTEST_XAUTHORITY: '/custom/explicit/Xauthority' } });
    try {
      const staleDir = join(ctx.fakeTmp, 'xvfb-run.any');
      mkdirSync(staleDir, { recursive: true });
      writeFileSync(join(staleDir, 'Xauthority'), 'xvfb\n', 'utf8');
      writeFileSync(join(ctx.home, '.Xauthority'), 'home\n', 'utf8');

      const find99 = await runScript(ctx, ['__remote', 'find-xauth', ':99']);
      assert.equal(find99.code, 0, find99.out);
      assert.equal(find99.out.trim(), '/custom/explicit/Xauthority');

      const find1 = await runScript(ctx, ['__remote', 'find-xauth', ':1']);
      assert.equal(find1.code, 0, find1.out);
      assert.equal(find1.out.trim(), '/custom/explicit/Xauthority');
    } finally {
      ctx.cleanup();
    }
  }
});

test('praise-cloud-sg / sg-cloud 在登录账号（ubuntu）与桌面账号（cindy）HOME 分离时全链路切到 cindy 执行（含单引号/换行 --cmd 与 cleanup 删包）', async () => {
  const ctx = makeEnv({
    packageJson: true,
    // 在 cindy 的 HOME 下找到 .Xauthority 并已解包后，故意让 npm install 返回 2 触发 cleanup 回收锁与临时 bundle
    npmStub: 'test -f "$HOME/.Xauthority" && touch "$HOME/cindy-npm-ran.marker" && exit 2',
    unsetDisplay: true,
    unsetXauthority: true,
  });
  try {
    const homesRoot = join(ctx.root, 'homes');
    const cindyHome = join(homesRoot, 'cindy');
    mkdirSync(cindyHome, { recursive: true });
    ctx.env.HANDTEST_FAKE_HOMES_ROOT = homesRoot;
    ctx.env.HANDTEST_SUDO_CALLS = join(ctx.root, 'sudo.log');

    // 1) 未放置 cindyHome/.Xauthority：r_launch 在 r_find_xauth :1 提前退出 1（未走到 r_launch 内 rm -f "$bundle"），
    //    验证 cleanup() 走 remote_exec 切 cindy 释放锁并删掉 cindyHome/handtest/.incoming-*.bundle，且含单引号 --cmd 在 Bash 3.2 下不破引号
    const earlyFail = await runScript(ctx, ['run', '--host', 'praise-cloud-sg', '--repo-dir', ctx.repo, '--cmd', "node -e 'console.log(1)'"]);
    assert.equal(earlyFail.code, 1, `缺 .Xauthority 应返回 1（而非破引号退出 3）: ${earlyFail.out}`);
    assert.match(earlyFail.out, /找不到桌面 :1 的 Xauthority/);
    assert.equal(existsSync(join(ctx.home, 'handtest')), false, 'SSH 登录账号 HOME 下不应落任何锁或 bundle');
    assert.equal(existsSync(join(cindyHome, 'handtest', 'handtest.lock')), false, '提前失败后 cleanup 应释放 cindy 名下的手测锁');
    const earlyLeftovers = readdirSync(join(cindyHome, 'handtest')).filter((n) => n.startsWith('.incoming-'));
    assert.deepEqual(earlyLeftovers, [], 'r_launch 提前失败时 cleanup 应切 cindy 清理 .incoming-*.bundle');

    // 2) 放置 cindyHome/.Xauthority 后，含单引号与含换行的 --cmd 均应正常经 remote_exec 切 cindy 跑到 npmStub（返回 3）
    writeFileSync(join(cindyHome, '.Xauthority'), 'cindy-vnc-1-cookie\n', 'utf8');
    for (const [label, cmd] of [
      ['含单引号', "node -e 'setTimeout(() => {}, 90000)'"],
      ['含换行', 'echo ready\nsleep 90'],
    ]) {
      const marker = join(cindyHome, 'cindy-npm-ran.marker');
      rmSync(marker, { force: true });
      const r = await runScript(ctx, ['run', '--host', 'praise-cloud-sg', '--repo-dir', ctx.repo, '--cmd', cmd]);
      assert.equal(r.code, 3, `${label} --cmd 预期跑到 cindy 下 npm 失败返回 3: ${r.out}`);
      assert.doesNotMatch(r.out, /找不到桌面 :1 的 Xauthority|unexpected EOF/);
      assert.equal(existsSync(marker), true, `${label} --cmd 应在 cindy 的 HOME 下通过 :1 Xauthority 校验并解包执行`);
      assert.equal(existsSync(join(ctx.home, 'handtest')), false, 'SSH 登录账号 HOME 下不应落任何锁或 bundle');
      assert.equal(existsSync(join(cindyHome, 'handtest', 'handtest.lock')), false, '失败后 cleanup 应释放 cindy 名下的手测锁');
      const leftovers = readdirSync(join(cindyHome, 'handtest')).filter((n) => n.startsWith('.incoming-'));
      assert.deepEqual(leftovers, [], 'cleanup 应清理 cindy 名下的 .incoming-*.bundle');
    }

    // 3) 非法 HANDTEST_REMOTE_USER 返回 2 且不触发 SSH
    const badCtx = makeEnv({ env: { HANDTEST_REMOTE_USER: '-bad-user' } });
    try {
      const bad = await runScript(badCtx, ['status', '--host', 'praise-cloud-sg']);
      assert.equal(bad.code, 2, bad.out);
      assert.match(bad.out, /HANDTEST_REMOTE_USER 账号名不合法/);
      assert.equal(calls(badCtx), '');
    } finally {
      badCtx.cleanup();
    }
  } finally {
    ctx.cleanup();
  }
});

test('参数错误：run 不带 --cmd 或缺子命令返回 2；--help 打印用法并返回 0', async () => {
  const ctx = makeEnv();
  try {
    const helpRes = await runScript(ctx, ['--help']);
    assert.equal(helpRes.code, 0, helpRes.out);
    assert.match(helpRes.out, /handtest-linux\.sh/);
    const emptyRes = await runScript(ctx, []);
    assert.equal(emptyRes.code, 2, emptyRes.out);
    assert.match(emptyRes.out, /handtest-linux\.sh/);
    const r = await runScript(ctx, ['run']);
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /--cmd 必填/);
    assert.equal(calls(ctx), '', '参数错误或 --help 时不应连目标主机');
  } finally {
    ctx.cleanup();
  }
});

// 完整送测流程：启动方式用到 setsid 和 GNU timeout，只在 Linux（CI 与 Linux 手测主机同类系统）上跑

const linuxOnly = process.platform === 'linux' ? false : 'setsid / GNU timeout 只在 Linux 上有';

test('run 解包到 ~/handtest/<短哈希>/ 并在桌面启动；第二个 run 被锁挡住；stop 后程序结束、锁删除', { skip: linuxOnly }, async () => {
  const ctx = makeEnv();
  try {
    const r = await runScript(ctx, ['run', '--repo-dir', ctx.repo, '--cmd', 'echo "display=$DISPLAY" > started.txt; exec sleep 120']);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /已在 cindy-sg-cindy 桌面 :0 启动/);
    const dir = join(ctx.home, 'handtest', ctx.sha.slice(0, 12));
    assert.equal(readFileSync(join(dir, 'hello.txt'), 'utf8'), 'hello\n');
    assert.equal(readFileSync(join(dir, 'started.txt'), 'utf8'), 'display=:0\n');
    const lock = readFileSync(ctx.lockPath, 'utf8');
    assert.match(lock, /^state=running$/m);
    assert.match(lock, new RegExp(`^sha=${ctx.sha}$`, 'm'));
    const pid = Number(lock.match(/^pid=(\d+)$/m)[1]);
    assert.ok(isAlive(pid));
    assert.deepEqual(readdirSync(join(ctx.home, 'handtest')).filter((n) => n.startsWith('.incoming-')), [], '快照包用完应删除');
    assert.equal(execFileSync('git', ['branch', '--list', 'handtest/*'], { cwd: ctx.repo, encoding: 'utf8' }).trim(), '');

    const second = await runScript(ctx, ['run', '--repo-dir', ctx.repo, '--cmd', 'sleep 1']);
    assert.equal(second.code, 4, second.out);
    assert.match(second.out, /手测锁被占用/);

    const stop = await runScript(ctx, ['stop']);
    assert.equal(stop.code, 0, stop.out);
    assert.equal(existsSync(ctx.lockPath), false);
    assert.equal(isAlive(pid), false, 'stop 后被测程序应已结束');
  } finally {
    await runScript(ctx, ['stop']);
    ctx.cleanup();
  }
});

test('Linux 实跑验证 DISPLAY 自动适配与 5 参数 __remote launch 兼容', { skip: linuxOnly }, async () => {
  for (const [args, unsetDisplay, extraEnv, expectedHost, expectedDisplay] of [
    [[], true, {}, 'cindy-sg-cindy', ':99'],
    [['--host', 'praise-cloud-sg'], true, {}, 'praise-cloud-sg', ':1'],
    [['--host', 'sg-cloud'], true, {}, 'sg-cloud', ':1'],
    [['--host', 'praise-cloud-sg'], false, { HANDTEST_DISPLAY: ':7' }, 'praise-cloud-sg', ':7'],
  ]) {
    const ctx = makeEnv({ unsetDisplay, env: extraEnv });
    try {
      const r = await runScript(ctx, ['run', ...args, '--repo-dir', ctx.repo, '--cmd', 'echo "display=$DISPLAY" > started.txt; exec sleep 120']);
      assert.equal(r.code, 0, r.out);
      assert.match(r.out, new RegExp(`已在 ${expectedHost} 桌面 ${expectedDisplay.replace(':', '\\:')} 启动`));
      const dir = join(ctx.home, 'handtest', ctx.sha.slice(0, 12));
      assert.equal(readFileSync(join(dir, 'started.txt'), 'utf8'), `display=${expectedDisplay}\n`);
    } finally {
      await runScript(ctx, ['stop', ...args]);
      ctx.cleanup();
    }
  }

  // 实跑验证 r_launch 实际注入给子进程的 XAUTHORITY（:99 选最新 xvfb-run、:1 选 ~/.Xauthority、HANDTEST_XAUTHORITY 最高优先）
  {
    const ctx = makeEnv({ unsetDisplay: true, unsetXauthority: true });
    try {
      const oldDir = join(ctx.fakeTmp, 'xvfb-run.older');
      const newDir = join(ctx.fakeTmp, 'xvfb-run.newer');
      mkdirSync(oldDir, { recursive: true });
      mkdirSync(newDir, { recursive: true });
      const oldAuth = join(oldDir, 'Xauthority');
      const newAuth = join(newDir, 'Xauthority');
      writeFileSync(oldAuth, 'old\n', 'utf8');
      writeFileSync(newAuth, 'new\n', 'utf8');
      utimesSync(oldAuth, 1_700_000_000, 1_700_000_000);
      utimesSync(newAuth, 1_700_000_100, 1_700_000_100);
      writeFileSync(join(ctx.home, '.Xauthority'), 'home\n', 'utf8');

      const r99 = await runScript(ctx, ['run', '--repo-dir', ctx.repo, '--cmd', 'echo "display=$DISPLAY xauth=$XAUTHORITY" > out.txt; exec sleep 120']);
      assert.equal(r99.code, 0, r99.out);
      assert.equal(readFileSync(join(ctx.home, 'handtest', ctx.sha.slice(0, 12), 'out.txt'), 'utf8'), `display=:99 xauth=${ctx.env.HANDTEST_TMPDIR}/xvfb-run.newer/Xauthority\n`);
      await runScript(ctx, ['stop']);

      const r1 = await runScript(ctx, ['run', '--host', 'praise-cloud-sg', '--repo-dir', ctx.repo, '--cmd', 'echo "display=$DISPLAY xauth=$XAUTHORITY" > out.txt; exec sleep 120']);
      assert.equal(r1.code, 0, r1.out);
      assert.equal(readFileSync(join(ctx.home, 'handtest', ctx.sha.slice(0, 12), 'out.txt'), 'utf8'), `display=:1 xauth=${join(ctx.home, '.Xauthority')}\n`);
      await runScript(ctx, ['stop', '--host', 'praise-cloud-sg']);
    } finally {
      await runScript(ctx, ['stop']);
      ctx.cleanup();
    }
  }

  // 直接 5 参数调用 __remote launch，仍按远端 HANDTEST_DISPLAY 环境变量生效
  const ctx = makeEnv({ env: { HANDTEST_DISPLAY: ':8' } });
  try {
    const token = 'compat-5arg';
    const short = ctx.sha.slice(0, 12);
    const acq = await runScript(ctx, ['__remote', 'acquire', token, ctx.sha, 'echo "display=$DISPLAY" > compat.txt; exec sleep 120']);
    assert.equal(acq.code, 0, acq.out);
    const bundlePath = join(ctx.home, 'handtest', `.incoming-${token}.bundle`);
    execFileSync('git', ['bundle', 'create', bundlePath, 'HEAD'], { cwd: ctx.repo, env: ctx.env });
    const launched = await runScript(ctx, ['__remote', 'launch', token, ctx.sha, short, ctx.sha, 'echo "display=$DISPLAY" > compat.txt; exec sleep 120']);
    assert.equal(launched.code, 0, launched.out);
    assert.match(launched.out, /已在 目标主机 桌面 :8 启动/);
    assert.equal(readFileSync(join(ctx.home, 'handtest', short, 'compat.txt'), 'utf8'), 'display=:8\n');
  } finally {
    await runScript(ctx, ['__remote', 'stop']);
    ctx.cleanup();
  }
});

test('被测程序启动后立刻退出时 run 返回 1 并释放锁', { skip: linuxOnly }, async () => {
  const ctx = makeEnv();
  try {
    const r = await runScript(ctx, ['run', '--repo-dir', ctx.repo, '--cmd', 'echo boom; exit 7']);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /启动后立即退出/);
    assert.match(r.out, /boom/);
    assert.equal(existsSync(ctx.lockPath), false);
  } finally {
    ctx.cleanup();
  }
});
