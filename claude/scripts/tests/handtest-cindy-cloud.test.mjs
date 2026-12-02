// handtest-cindy-cloud.sh 的单元测试。
// 桩掉 ssh：桩程序丢掉 ssh 选项和主机名，把剩下的远端命令交给本机 bash 执行；
// 测试进程的 HOME 指向临时目录，所以「远端」的 ~/handtest/ 也落在临时目录里。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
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

function makeEnv({ npmStub, packageJson = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'handtest-test-'));
  const bin = join(root, 'bin');
  const home = join(root, 'home');
  const repo = join(root, 'repo');
  mkdirSync(bin);
  mkdirSync(home);
  mkdirSync(repo);
  writeFileSync(join(bin, 'ssh'), SSH_STUB, 'utf8');
  chmodSync(join(bin, 'ssh'), 0o755);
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
    PATH: `${bin}:${process.env.PATH}`,
    HOME: home,
    HANDTEST_TEST_CALLS: join(root, 'calls.log'),
    HANDTEST_XAUTHORITY: '/dev/null',
    HANDTEST_DISPLAY: ':0',
  };
  const lockPath = join(home, 'handtest', 'handtest.lock');
  return { root, home, repo, sha, env, lockPath, cleanup: () => rmSync(root, { recursive: true, force: true }) };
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

test('参数错误：run 不带 --cmd 返回 2', async () => {
  const ctx = makeEnv();
  try {
    const r = await runScript(ctx, ['run']);
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /--cmd 必填/);
    assert.equal(calls(ctx), '', '参数错误时不应连 CindyCloud');
  } finally {
    ctx.cleanup();
  }
});

// 完整送测流程：启动方式用到 setsid 和 GNU timeout，只在 Linux（CI 与 CindyCloud 同类系统）上跑

const linuxOnly = process.platform === 'linux' ? false : 'setsid / GNU timeout 只在 Linux 上有';

test('run 解包到 ~/handtest/<短哈希>/ 并在桌面启动；第二个 run 被锁挡住；stop 后程序结束、锁删除', { skip: linuxOnly }, async () => {
  const ctx = makeEnv();
  try {
    const r = await runScript(ctx, ['run', '--repo-dir', ctx.repo, '--cmd', 'echo "display=$DISPLAY" > started.txt; exec sleep 120']);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /已在 CindyCloud 桌面 :0 启动/);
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
