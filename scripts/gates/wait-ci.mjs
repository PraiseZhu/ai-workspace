#!/usr/bin/env node
// wait-ci.mjs — 等一个 PR 当前版本的全部检查跑完，只回一行结论。Claude、Codex、Pi 三种 harness 都当普通命令调用。
//
// 用法：node ~/AI-Agent/Claude/capabilities/source/scripts/wait-ci.mjs --repo <owner/name> --pr <号>
//         [--head <40 位 sha>]        期望的版本；PR 被推了新提交时立刻停下（退出码 3）
//         [--allow-pending a,b]       这些检查还在跑也算等完（例：Mivo 转正式后的 review-pr）
//         [--max-seconds 270]         单次最多等多久；没等完退出码 2，再调一次接着等
//         [--interval 30]             多久查一次，同时打印一行进度
//
// 为什么单次只等 270 秒：cindy_exec 的命令连续 300 秒没有输出就会被中止（全局规则「已知环境坑」）。
// 本脚本每次查询都打印一行进度，单次不超过 270 秒，长等待分几次调用。
//
// 退出码：0 全部通过（skipping 算通过）；1 有检查失败；2 到时间还有检查在跑；3 PR 版本变了；4 参数或 gh 出错。
// 最后一行是结论：「wait-ci: <结果> | <PR> | <版本前 9 位> | 通过 N / 失败 … / 在跑 …」。
import { spawnSync } from 'node:child_process';
import { createGhRunner, sanitizeTokens } from './lib/gh-app.mjs';

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};
const die = (msg) => { console.log(`wait-ci: 出错 | ${sanitizeTokens(msg)}`); process.exit(4); };

const repo = opt('repo');
const pr = opt('pr');
const wantHead = opt('head');
const allowPending = new Set(String(opt('allow-pending', '')).split(',').map((s) => s.trim()).filter(Boolean));
const maxSeconds = Number(opt('max-seconds', 270));
const interval = Number(opt('interval', 30));
if (!/^[^/\s]+\/[^/\s]+$/.test(String(repo ?? ''))) die(`--repo 要写 owner/name（当前：${repo}）`);
if (!/^\d+$/.test(String(pr ?? ''))) die(`--pr 要写 PR 号（当前：${pr}）`);
if (wantHead !== undefined && !/^[0-9a-f]{7,40}$/.test(wantHead)) die(`--head 要写提交 sha（当前：${wantHead}）`);
if (!(maxSeconds > 0) || !(interval > 0)) die('--max-seconds 和 --interval 要是正数');

const runGh = createGhRunner();
const gh = (ghArgs, options) => {
  const r = runGh(ghArgs, options);
  if (r.error) die(`调用 gh 失败：${r.error.message}`);
  return r;
};

const readHead = () => {
  const r = gh(['pr', 'view', pr, '--repo', repo, '--json', 'headRefOid', '--jq', '.headRefOid']);
  if (r.status !== 0) die(`读不到 PR 版本：${sanitizeTokens(String(r.stderr).trim().split('\n')[0])}`);
  return r.stdout.trim();
};

// gh pr checks 有检查失败或在跑时退出码非 0，但 stdout 里仍是完整 JSON，只看 stdout。
const readChecks = () => {
  const r = gh(
    ['pr', 'checks', pr, '--repo', repo, '--json', 'name,bucket'],
    {
      isValidResult: (res) => !res.error && (
        res.status === 0
        || String(res.stdout ?? '').trim().startsWith('[')
        || /no checks reported/i.test(String(res.stderr ?? ''))
      ),
    },
  );
  const text = String(r.stdout ?? '').trim();
  if (!text.startsWith('[')) {
    const err = sanitizeTokens(String(r.stderr ?? '').trim().split('\n')[0]);
    if (/no checks reported/i.test(err)) return [];
    die(`读不到检查：${err || '空输出'}`);
  }
  return JSON.parse(text);
};

const summarize = (list) => {
  const passed = list.filter((c) => c.bucket === 'pass' || c.bucket === 'skipping');
  const failed = list.filter((c) => !['pass', 'skipping', 'pending'].includes(c.bucket));
  const pendingAll = list.filter((c) => c.bucket === 'pending');
  const pending = pendingAll.filter((c) => !allowPending.has(c.name));
  const tolerated = pendingAll.filter((c) => allowPending.has(c.name));
  return { passed, failed, pending, tolerated };
};

const names = (xs) => xs.map((c) => c.name).join('、');
const line = (label, head, s) => {
  const parts = [`通过 ${s.passed.length}`];
  if (s.failed.length) parts.push(`失败 ${names(s.failed)}`);
  if (s.pending.length) parts.push(`在跑 ${names(s.pending)}`);
  if (s.tolerated.length) parts.push(`允许在跑 ${names(s.tolerated)}`);
  return `wait-ci: ${label} | ${repo}#${pr} | ${head.slice(0, 9)} | ${parts.join(' / ')}`;
};

const started = Date.now();
const startHead = readHead();
if (wantHead && !startHead.startsWith(wantHead)) {
  console.log(`wait-ci: 版本变了 | ${repo}#${pr} | 期望 ${wantHead.slice(0, 9)}，现在 ${startHead.slice(0, 9)}`);
  process.exit(3);
}

for (;;) {
  const list = readChecks();
  const head = readHead();
  if (head !== startHead) {
    console.log(`wait-ci: 版本变了 | ${repo}#${pr} | 开始时 ${startHead.slice(0, 9)}，现在 ${head.slice(0, 9)}（有新提交，CI 会重跑）`);
    process.exit(3);
  }
  const s = summarize(list);
  const elapsed = Math.round((Date.now() - started) / 1000);
  if (list.length > 0 && s.failed.length) { console.log(line('有检查失败', head, s)); process.exit(1); }
  if (list.length > 0 && s.pending.length === 0) { console.log(line('全部通过', head, s)); process.exit(0); }
  if (elapsed + interval > maxSeconds) {
    console.log(line(list.length ? '还没跑完（再调一次接着等）' : '还没有任何检查（再调一次接着等）', head, s));
    process.exit(2);
  }
  console.log(`… ${elapsed}s 通过 ${s.passed.length}，在跑 ${s.pending.length}${s.pending.length ? `（${names(s.pending.slice(0, 4))}${s.pending.length > 4 ? ' 等' : ''}）` : ''}`);
  spawnSync(process.platform === 'win32' ? 'powershell' : 'sleep', process.platform === 'win32' ? ['-NoProfile', '-Command', `Start-Sleep -Seconds ${interval}`] : [String(interval)]);
}
