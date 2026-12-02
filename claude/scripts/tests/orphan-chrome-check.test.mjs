import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = resolve(HERE, '..', 'fleet', 'orphan-chrome-check.sh');

const HOUR = 3600;
const CHROME = '/opt/google/chrome/chrome';
const CINDY_UID = 1001;

// 一行 ps -e 输出：uid pid ppid etimes rss(KB) args
function psLine(pid, ppid, etimes, rssKb, args, uid = CINDY_UID) {
  return `${String(uid).padStart(5)} ${String(pid).padStart(7)} ${String(ppid).padStart(7)} ${String(etimes).padStart(8)} ${String(rssKb).padStart(7)} ${args}`;
}

// 假 ssh 真的执行脚本发给云端的远端命令，远端的 ps 和 id 换成假的：
//   lines      假 ps 的输出（含其它账号的进程）
//   psExit     假 ps 的退出码；非 0 时 psError 写到 stderr
//   noUser     假 id 报「账号不存在」
//   sshExit    非空时假 ssh 直接以此码退出（模拟连不上），不执行远端命令
function runCheck({ lines = [], psExit = 0, psError = '', noUser = false, sshExit = null, env = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'orphan-chrome-test-'));
  try {
    const fixture = join(dir, 'ps.txt');
    const argsLog = join(dir, 'ssh-args.txt');
    writeFileSync(fixture, lines.length ? lines.join('\n') + '\n' : '', 'utf8');
    const script = (name, body) => {
      const f = join(dir, name);
      writeFileSync(f, `#!/bin/sh\n${body}\n`, 'utf8');
      chmodSync(f, 0o755);
    };
    script(
      'ssh',
      [
        `printf '%s\\n' "$@" > "${argsLog}"`,
        sshExit === null ? '' : `echo "ssh: connect to host praise-cloud port 22: Operation timed out" >&2; exit ${sshExit}`,
        'for a in "$@"; do last="$a"; done',
        'exec sh -c "$last"',
      ].join('\n'),
    );
    script(
      'ps',
      psExit === 0 ? `cat "${fixture}"` : `cat "${fixture}"; echo "${psError}" >&2; exit ${psExit}`,
    );
    script('id', noUser ? 'echo "id: \u2018cindy\u2019: no such user" >&2; exit 1' : `echo ${CINDY_UID}`);
    const res = spawnSync('bash', [SCRIPT], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, ...env },
    });
    return { status: res.status, stdout: res.stdout, stderr: res.stderr, sshArgs: readFileSync(argsLog, 'utf8') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('存活 3 小时、用户数据目录 /tmp/fb_x 的无头 Chrome：一行告警含「遗留浏览器」「1 个」，退出 1', () => {
  const r = runCheck({
    lines: [
      psLine(4100, 1, 3 * HOUR, 204800, `${CHROME} --headless=new --user-data-dir=/tmp/fb_x --remote-debugging-port=0`),
      psLine(4101, 4100, 3 * HOUR, 102400, `${CHROME} --type=renderer --user-data-dir=/tmp/fb_x`),
      psLine(4102, 4100, 3 * HOUR, 51200, `${CHROME} --type=gpu-process --user-data-dir=/tmp/fb_x`),
      psLine(4103, 4101, 3 * HOUR, 10240, `${CHROME} --type=utility --user-data-dir=/tmp/fb_x`),
      psLine(5000, 1, 10 * HOUR, 99999, '/usr/lib/cindy/chrome_crashpad_handler --monitor-self --database=/x'),
      psLine(5100, 1, 10 * HOUR, 8000, 'node /home/cindy/server.js'),
      psLine(6000, 1, 9 * HOUR, 300000, `${CHROME} --headless --user-data-dir=/tmp/other`, 0),
    ],
  });
  assert.equal(r.status, 1, r.stderr);
  const out = r.stdout.trim().split('\n');
  assert.equal(out.length, 1, `应只输出一行，实际：${r.stdout}`);
  assert.match(out[0], /遗留浏览器/);
  assert.match(out[0], /1 个/);
  assert.match(out[0], /最长 3 小时 0 分/);
  // 主进程 + 3 个子进程：204800 + 102400 + 51200 + 10240 = 368640 KB = 360 MB；crashpad、node 不算
  assert.match(out[0], /合计内存 360 MB/);
  assert.match(out[0], /PID 4100）/);
  // 远端只读：列进程表，按 cindy 的 uid 过滤
  assert.match(r.sshArgs, /praise-cloud/);
  assert.match(r.sshArgs, /id -u cindy/);
  assert.match(r.sshArgs, /ps -e -o uid=,pid=,ppid=,etimes=,rss=,args=/);
});

test('只有存活 1 小时的无头 Chrome：退出 0', () => {
  const r = runCheck({
    lines: [
      psLine(4200, 1, 1 * HOUR, 204800, `${CHROME} --headless --user-data-dir=/tmp/fb_y`),
      psLine(4201, 4200, 1 * HOUR, 102400, `${CHROME} --type=renderer --user-data-dir=/tmp/fb_y`),
    ],
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout, /遗留浏览器：/);
});

test('有界面的 Chrome、存活很久的子进程、crashpad 都不算遗留：退出 0', () => {
  const r = runCheck({
    lines: [
      psLine(4300, 1, 20 * HOUR, 300000, `${CHROME} --user-data-dir=/home/cindy/.config/chrome`),
      psLine(4301, 999, 20 * HOUR, 100000, `${CHROME} --type=renderer --headless`),
      psLine(5000, 1, 20 * HOUR, 99999, '/usr/lib/cindy/chrome_crashpad_handler --headless-like-flag'),
    ],
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test('多个遗留：计数、最长存活、合计内存都对', () => {
  const r = runCheck({
    lines: [
      psLine(10, 1, 11 * HOUR + 30 * 60, 1024 * 100, `${CHROME} --headless --user-data-dir=/tmp/fb_1`),
      psLine(11, 10, 11 * HOUR, 1024 * 50, `${CHROME} --type=renderer`),
      psLine(20, 1, 5 * HOUR, 1024 * 30, '/home/cindy/.cache/ms-playwright/chromium_headless_shell-1/chrome-linux/headless_shell --user-data-dir=/tmp/fb_2'),
      psLine(30, 1, 600, 1024 * 999, `${CHROME} --headless --user-data-dir=/tmp/fb_3`),
    ],
  });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stdout, /2 个/);
  assert.match(r.stdout, /最长 11 小时 30 分/);
  assert.match(r.stdout, /合计内存 180 MB/);
  assert.match(r.stdout, /PID 10,20）/);
});

test('账号下没有任何进程（只有别的账号的进程）：退出 0', () => {
  const r = runCheck({ lines: [psLine(1, 0, 20 * HOUR, 9000, '/sbin/init', 0)] });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /没有存活超过 2 小时/);
});

test('别的账号的遗留无头 Chrome 不算：退出 0', () => {
  const r = runCheck({ lines: [psLine(7000, 1, 9 * HOUR, 300000, `${CHROME} --headless --user-data-dir=/tmp/fb_root`, 0)] });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test('ps 执行失败：退出 2 并说明检查没做成，不报平安', () => {
  const r = runCheck({ psExit: 1, psError: 'error: unknown user-defined format specifier "etimes"' });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /遗留浏览器检查没做成/);
  assert.match(r.stderr, /etimes/);
  assert.doesNotMatch(r.stdout, /没有存活超过/);
});

test('ps 输出了一部分后失败：仍退出 2', () => {
  const r = runCheck({
    lines: [psLine(4100, 1, 3 * HOUR, 204800, `${CHROME} --headless --user-data-dir=/tmp/fb_x`)],
    psExit: 1,
    psError: 'ps: permission denied',
  });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /permission denied/);
});

test('SSH 连不上：退出 2 并说明检查没做成', () => {
  const r = runCheck({ sshExit: 255 });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /检查没做成/);
  assert.match(r.stderr, /ssh 退出码 255/);
});

test('账号不存在：退出 2，不当成没有遗留', () => {
  const r = runCheck({ noUser: true });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /检查没做成/);
});

test('脚本只读：不含 kill / pkill', () => {
  const text = readFileSync(SCRIPT, 'utf8');
  assert.doesNotMatch(text, /kill|pkill/);
});
