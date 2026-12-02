import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = resolve(HERE, '..', 'fleet', 'orphan-chrome-check.sh');
const END_MARK = '__ORPHAN_CHROME_PS_END__';

const HOUR = 3600;
const CHROME = '/opt/google/chrome/chrome';

// 一行 ps 输出：pid ppid etimes rss(KB) args
function psLine(pid, ppid, etimes, rssKb, args) {
  return `${String(pid).padStart(7)} ${String(ppid).padStart(7)} ${String(etimes).padStart(8)} ${String(rssKb).padStart(7)} ${args}`;
}

// 用假的 ssh 桩掉云端：把 fixture 原样打印，并记下收到的参数
function runCheck({ lines = [], withEndMark = true, sshExit = 0, env = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'orphan-chrome-test-'));
  try {
    const fixture = join(dir, 'ps.txt');
    const argsLog = join(dir, 'ssh-args.txt');
    writeFileSync(fixture, [...lines, ...(withEndMark ? [END_MARK] : [])].join('\n') + '\n', 'utf8');
    const fakeSsh = join(dir, 'ssh');
    writeFileSync(
      fakeSsh,
      `#!/bin/sh\nprintf '%s\\n' "$@" > "${argsLog}"\ncat "${fixture}"\nexit ${sshExit}\n`,
      'utf8',
    );
    chmodSync(fakeSsh, 0o755);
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
  // 远端只读取 cindy 账号的进程表
  assert.match(r.sshArgs, /praise-cloud/);
  assert.match(r.sshArgs, /ps -u cindy -o pid=,ppid=,etimes=,rss=,args=/);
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

test('账号下没有任何进程：退出 0', () => {
  const r = runCheck({ lines: [] });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test('SSH 连不上：退出 2 并说明检查没做成', () => {
  const r = runCheck({ lines: ['ssh: connect to host praise-cloud port 22: Operation timed out'], withEndMark: false, sshExit: 255 });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /检查没做成/);
  assert.match(r.stderr, /ssh 退出码 255/);
});

test('远端命令没跑完（缺结尾标记，如账号不存在）：退出 2，不当成没有遗留', () => {
  const r = runCheck({ lines: ['id: ‘cindy’: no such user'], withEndMark: false, sshExit: 1 });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /检查没做成/);
});

test('脚本只读：不含 kill / pkill', () => {
  const text = readFileSync(SCRIPT, 'utf8');
  assert.doesNotMatch(text, /kill|pkill/);
});
