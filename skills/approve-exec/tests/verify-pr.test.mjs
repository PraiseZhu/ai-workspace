// verify-pr.mjs：SC5（CI 检查）、SC6（本机命令 + setup + 清理临时目录）、SC7（反证四态）单测。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { classifyDiffForCounterexample, verifyPr, verifyPrAsync } from '../scripts/verify-pr.mjs';
import { readRepoCard } from '../scripts/lib/repo-card.mjs';

const REPO = 'acme/app';
const BASE_CARD = {
  schema: 'approve-exec/repo-card@1',
  repo: REPO,
  always_allowed: ['docs/pr/{pr}/**'],
  hot_files: [],
  guards: [],
  verify: [],
  review_rules: [],
  pitfalls: [],
};

function makeFixtureRepo({ baseFiles, prFiles, removeFiles = [] }) {
  const dir = mkdtempSync(join(tmpdir(), 'verify-pr-fixture-'));
  const git = (args) => execFileSync('git', ['-C', dir, '-c', 'commit.gpgsign=false', ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test']);
  for (const [rel, content] of Object.entries(baseFiles)) {
    const full = join(dir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  git(['add', '.']);
  git(['commit', '-m', 'base']);
  const baseSha = git(['rev-parse', 'HEAD']);

  git(['checkout', '-b', 'pr-branch']);
  for (const [rel, content] of Object.entries(prFiles)) {
    const full = join(dir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  for (const rel of removeFiles) {
    rmSync(join(dir, rel), { force: true });
  }
  git(['add', '-A']);
  git(['commit', '-m', 'pr changes']);
  const headSha = git(['rev-parse', 'HEAD']);
  return {
    dir,
    baseSha,
    headSha,
    git,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test('SC5：verify 条目带 ci_check 时不重跑本机命令，仅读 CI 结论并区分 success / missing / pending / failure', () => {
  const sentinel = join(tmpdir(), `verify-pr-must-not-run-${Date.now()}`);
  const card = {
    ...BASE_CARD,
    verify: [
      { name: '类型检查', command: `touch ${sentinel}`, ci_check: 'typecheck' },
      { name: 'lint', command: 'exit 1', ci_check: 'lint' },
    ],
  };

  // 全为 success（pass）
  const passChecks = () => ({
    status: 0,
    stdout: JSON.stringify([
      { name: 'typecheck', bucket: 'pass' },
      { name: 'lint', bucket: 'pass' },
    ]),
  });
  const okRes = verifyPr({ repo: REPO, pr: 12, head: 'a'.repeat(40), card, checks: passChecks });
  assert.equal(okRes.ok, true);
  assert.equal(existsSync(sentinel), false, '带 ci_check 时绝不能在本地执行 command');
  assert.deepEqual(okRes.items.map((i) => ({ name: i.name, status: i.status, ok: i.ok })), [
    { name: '类型检查', status: 'success', ok: true },
    { name: 'lint', status: 'success', ok: true },
  ]);

  // 检查不存在（missing）
  const missingRes = verifyPr({
    repo: REPO,
    pr: 12,
    head: 'a'.repeat(40),
    card,
    checks: () => ({ status: 0, stdout: JSON.stringify([{ name: 'typecheck', bucket: 'pass' }]) }),
  });
  assert.equal(missingRes.ok, false);
  const missItem = missingRes.items.find((i) => i.name === 'lint');
  assert.equal(missItem.status, 'missing');
  assert.match(missItem.detail, /不存在/);

  // 检查还在跑（pending）
  const pendingRes = verifyPr({
    repo: REPO,
    pr: 12,
    head: 'a'.repeat(40),
    card,
    checks: () => ({
      status: 0,
      stdout: JSON.stringify([
        { name: 'typecheck', bucket: 'pass' },
        { name: 'lint', bucket: 'pending' },
      ]),
    }),
  });
  assert.equal(pendingRes.ok, false);
  const pendItem = pendingRes.items.find((i) => i.name === 'lint');
  assert.equal(pendItem.status, 'pending');
  assert.match(pendItem.detail, /还在跑/);

  // 检查失败（fail）
  const failRes = verifyPr({
    repo: REPO,
    pr: 12,
    head: 'a'.repeat(40),
    card,
    checks: () => ({
      status: 0,
      stdout: JSON.stringify([
        { name: 'typecheck', bucket: 'pass' },
        { name: 'lint', bucket: 'fail' },
      ]),
    }),
  });
  assert.equal(failRes.ok, false);
  const failItem = failRes.items.find((i) => i.name === 'lint');
  assert.equal(failItem.status, 'failure');
  assert.match(failItem.detail, /失败/);
});

test('新仓真实卡片用当前 PR 的 mivo-verify 和边界检查完成 verifyPr', (t) => {
  const repo = 'xindong/cindy-mivo-plugin';
  const fixture = makeFixtureRepo({ baseFiles: { 'a.ts': 'export const a = 1;' }, prFiles: { 'a.ts': 'export const a = 2;' } });
  t.after(fixture.cleanup);
  const card = readRepoCard(repo);
  const options = { repo, pr: 12, head: fixture.headSha, base: fixture.baseSha, repoDir: fixture.dir, card };
  const checks = (bucket) => (args) => {
    assert.deepEqual(args, ['pr', 'checks', '12', '--repo', repo, '--json', 'name,bucket']);
    return [
      { name: 'mivo-verify', bucket },
      { name: 'Ownership and import boundaries', bucket: 'pass' },
      { name: 'Canvas application tests and build', bucket: 'skipping' },
    ];
  };
  const result = verifyPr({ ...options, checks: checks('pass') });
  assert.equal(result.ok, true, result.detail);
  assert.deepEqual(result.items.map(({ command, ci_check }) => [command, ci_check]), [
    ['mise run test:canvas', 'mivo-verify'],
    ['mise run test:panel', 'mivo-verify'],
    ['mise run test:shared', 'mivo-verify'],
    ['mise run verify:canvas', 'mivo-verify'],
    ['mise run test:design-system', 'mivo-verify'],
    ['mise run verify:design-system', 'mivo-verify'],
    ['mise run check:boundaries', 'Ownership and import boundaries'],
  ]);
  assert.ok(result.items.every(({ mode, status }) => mode === 'ci' && status === 'success'));
  assert.equal(verifyPr({ ...options, checks: checks('fail') }).ok, false);
});

test('SC6：不带 ci_check 的条目在临时 worktree 中先跑 setup 再跑命令，输出命令/退出码/耗时，任一失败则不过，跑完删掉临时目录', () => {
  const fixture = makeFixtureRepo({
    baseFiles: { 'README.md': '# base\n' },
    prFiles: { 'README.md': '# pr\n' },
  });
  const tmpBaseDir = mkdtempSync(join(tmpdir(), 'verify-pr-sc6-tmp-'));
  try {
    const cardOk = {
      ...BASE_CARD,
      setup: 'echo ready > .setup-marker',
      verify: [
        { name: '检查 setup 产物', command: 'test -f .setup-marker' },
        { name: '快速校验', command: 'node -e "process.exit(0)"' },
      ],
    };
    const okRes = verifyPr({ repo: REPO, pr: 7, head: fixture.headSha, base: fixture.baseSha, repoDir: fixture.dir, card: cardOk, tmpBaseDir });
    assert.equal(okRes.ok, true, JSON.stringify(okRes));
    assert.equal(okRes.items.length, 2);
    for (const item of okRes.items) {
      assert.equal(item.mode, 'local');
      assert.equal(item.exit_code, 0);
      assert.equal(typeof item.duration_ms, 'number');
      assert.ok(item.command.length > 0);
    }
    // 确认临时 worktree 与目录已清理
    assert.deepEqual(readdirSync(tmpBaseDir), [], '成功后临时目录必须被删除');
    const wtListOk = fixture.git(['worktree', 'list', '--porcelain']);
    assert.equal((wtListOk.match(/^worktree /gm) ?? []).length, 1, '不应残留临时 worktree');

    // 任一条退出码非零就不过，且同样删掉临时目录
    const cardFail = {
      ...BASE_CARD,
      setup: 'echo ready > .setup-marker',
      verify: [
        { name: '通过项', command: 'test -f .setup-marker' },
        { name: '失败项', command: 'node -e "console.error(\'boom\'); process.exit(3)"' },
      ],
    };
    const failRes = verifyPr({ repo: REPO, pr: 7, head: fixture.headSha, base: fixture.baseSha, repoDir: fixture.dir, card: cardFail, tmpBaseDir });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.items[0].exit_code, 0);
    assert.equal(failRes.items[1].exit_code, 3);
    assert.equal(typeof failRes.items[1].duration_ms, 'number');
    assert.deepEqual(readdirSync(tmpBaseDir), [], '失败后临时目录也必须被删除');
  } finally {
    rmSync(tmpBaseDir, { recursive: true, force: true });
    fixture.cleanup();
  }
});

test('#1140：工作台反证恢复后与普通检出一样通过隔离位置检查', () => {
  const fixture = makeFixtureRepo({
    baseFiles: { 'value.mjs': 'export default false;' },
    prFiles: {
      'value.mjs': 'export default true;',
      'probe.test.mjs': [
        'import assert from "node:assert/strict";',
        'import { realpathSync } from "node:fs";',
        'import { tmpdir } from "node:os";',
        'import { sep } from "node:path";',
        'import value from "./value.mjs";',
        'assert.ok(!process.cwd().startsWith(realpathSync(tmpdir()) + sep));',
        'assert.ok(value);',
      ].join('\n'),
    },
  });
  const tempKey = process.platform === 'win32' ? 'TEMP' : 'TMPDIR';
  const previous = process.env[tempKey];
  try {
    // 单独指定系统临时根，避免夹具仓本身也落在模拟的禁区里。
    process.env[tempKey] = mkdtempSync(join(fixture.dir, 'system-tmp-'));
    execFileSync(process.execPath, ['probe.test.mjs'], { cwd: fixture.dir });
    const repo = 'PraiseZhu/ai-workspace';
    const result = verifyPr({
      repo, pr: 1, repoDir: fixture.dir, head: fixture.headSha, base: fixture.baseSha,
      card: { ...BASE_CARD, repo, targeted_test: 'node {files}' },
    });
    const { status, before_exit_code, after_exit_code } = result.counterexample;
    assert.equal(after_exit_code, 0, result.counterexample.detail);
    assert.equal(before_exit_code, 1);
    assert.equal(status, 'red_then_green');
  } finally {
    if (previous === undefined) delete process.env[tempKey];
    else process.env[tempKey] = previous;
    fixture.cleanup();
  }
});

test('SC7：反证四态（red_then_green / not_red / not_applicable / error）全部覆盖，含 PR 新加代码文件删除与恢复', () => {
  const card = {
    ...BASE_CARD,
    targeted_test: 'node --test {files}',
  };

  // 1) red_then_green：含既有代码修复 + PR 新加代码文件，撤掉后变红、恢复后变绿
  const redGreenRepo = makeFixtureRepo({
    baseFiles: {
      'src/calc.mjs': 'export function sum(a, b) { return a - b; }\n',
      'src/calc.test.mjs': 'import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("placeholder", () => assert.ok(true));\n',
    },
    prFiles: {
      'src/calc.mjs': 'import { clamp } from "./clamp.mjs";\nexport function sum(a, b) { return clamp(a + b); }\n',
      'src/clamp.mjs': 'export function clamp(n) { return Math.max(0, n); }\n',
      'src/calc.test.mjs': [
        'import { test } from "node:test";',
        'import assert from "node:assert/strict";',
        'import { sum } from "./calc.mjs";',
        'test("sum adds and clamps", () => { assert.equal(sum(2, 3), 5); assert.equal(sum(-5, 1), 0); });',
      ].join('\n'),
    },
  });
  try {
    const res = verifyPr({ repo: REPO, pr: 1, head: redGreenRepo.headSha, base: redGreenRepo.baseSha, repoDir: redGreenRepo.dir, card });
    assert.equal(res.ok, true);
    assert.equal(res.counterexample.status, 'red_then_green', JSON.stringify(res.counterexample));
    assert.equal(res.counterexample.evidence.status, 'pending');
    assert.deepEqual(res.counterexample.test_files, ['src/calc.test.mjs']);
    assert.deepEqual(res.counterexample.reverted_files, ['src/calc.mjs']);
    assert.deepEqual(res.counterexample.removed_files, ['src/clamp.mjs']);
    assert.notEqual(res.counterexample.before_exit_code, 0);
    assert.equal(res.counterexample.after_exit_code, 0);
    assert.deepEqual(res.judgement, []);
  } finally {
    redGreenRepo.cleanup();
  }

  // 2) not_red：换回前就通过（测试未真正覆盖修复）
  const notRedRepo = makeFixtureRepo({
    baseFiles: {
      'src/calc.mjs': 'export function sum(a, b) { return a - b; }\n',
      'src/calc.test.mjs': 'import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("old", () => assert.ok(true));\n',
    },
    prFiles: {
      'src/calc.mjs': 'export function sum(a, b) { return a + b; }\n',
      'src/calc.test.mjs': 'import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("weak test", () => assert.equal(2 + 3, 5));\n',
    },
  });
  try {
    const res = verifyPr({ repo: REPO, pr: 2, head: notRedRepo.headSha, base: notRedRepo.baseSha, repoDir: notRedRepo.dir, card });
    assert.equal(res.ok, false);
    writeFileSync(join(notRedRepo.dir, 'acme__app.json'), JSON.stringify(card));
    const args = [fileURLToPath(new URL('../scripts/verify-pr.mjs', import.meta.url)), '--repo', REPO,
      '--head', notRedRepo.headSha, '--base', notRedRepo.baseSha, '--repo-dir', notRedRepo.dir, '--cards-dir', notRedRepo.dir];
    for (const regression of [false, true]) {
      const cli = spawnSync(process.execPath, regression ? [...args, '--regression'] : args, { encoding: 'utf8' });
      assert.equal(cli.status, regression ? 0 : 2, cli.stderr);
      assert.equal(JSON.parse(cli.stdout).counterexample.status, 'not_red');
    }
    assert.equal(res.counterexample.status, 'not_red', JSON.stringify(res.counterexample));
    assert.equal(res.counterexample.before_exit_code, 0);
    assert.equal(res.counterexample.after_exit_code, 0);
    assert.ok(res.judgement.some((j) => j.kind === 'counterexample' && j.status === 'not_red'));
  } finally {
    notRedRepo.cleanup();
  }

  // 3) not_applicable：只改测试不改代码，或只改代码不改测试
  const testOnlyRepo = makeFixtureRepo({
    baseFiles: { 'src/calc.test.mjs': '// a\n' },
    prFiles: { 'src/calc.test.mjs': '// b\n', 'docs/note.md': 'doc\n' },
  });
  const codeOnlyRepo = makeFixtureRepo({
    baseFiles: { 'src/calc.mjs': 'export const x = 1;\n' },
    prFiles: { 'src/calc.mjs': 'export const x = 2;\n' },
  });
  try {
    const r1 = verifyPr({ repo: REPO, pr: 3, head: testOnlyRepo.headSha, base: testOnlyRepo.baseSha, repoDir: testOnlyRepo.dir, card });
    assert.equal(r1.counterexample.status, 'not_applicable');
    assert.deepEqual(r1.judgement, []);
    const r2 = verifyPr({ repo: REPO, pr: 4, head: codeOnlyRepo.headSha, base: codeOnlyRepo.baseSha, repoDir: codeOnlyRepo.dir, card });
    assert.equal(r2.counterexample.status, 'not_applicable');
    assert.deepEqual(r2.judgement, []);
  } finally {
    testOnlyRepo.cleanup();
    codeOnlyRepo.cleanup();
  }

  // 4) error：装依赖失败、超时、换回 PR 版本后仍失败
  const brokenPrRepo = makeFixtureRepo({
    baseFiles: {
      'src/calc.mjs': 'export function sum(a, b) { return a - b; }\n',
      'src/calc.test.mjs': 'import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("old", () => assert.ok(true));\n',
    },
    prFiles: {
      'src/calc.mjs': 'export function sum(a, b) { return a * b; }\n',
      'src/calc.test.mjs': 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { sum } from "./calc.mjs";\ntest("sum", () => assert.equal(sum(2, 3), 5));\n',
    },
  });
  const slowRepo = makeFixtureRepo({
    baseFiles: {
      'src/calc.mjs': 'export const v = 1;\n',
      'src/calc.test.mjs': 'import { test } from "node:test";\ntest("a", () => {});\n',
    },
    prFiles: {
      'src/calc.mjs': 'export const v = 2;\n',
      'src/calc.test.mjs': 'import { test } from "node:test";\ntest("slow", async () => { await new Promise((r) => setTimeout(r, 3000)); });\n',
    },
  });
  try {
    // 4a) 装依赖（setup）失败
    const setupFail = verifyPr({
      repo: REPO,
      pr: 5,
      head: brokenPrRepo.headSha,
      base: brokenPrRepo.baseSha,
      repoDir: brokenPrRepo.dir,
      card: { ...card, setup: 'exit 2' },
    });
    assert.equal(setupFail.counterexample.status, 'error');
    assert.match(setupFail.counterexample.detail, /装依赖失败/);
    assert.ok(setupFail.judgement.some((j) => j.kind === 'counterexample' && j.status === 'error'));

    // 4b) 超时
    const timedOut = verifyPr({
      repo: REPO,
      pr: 6,
      head: slowRepo.headSha,
      base: slowRepo.baseSha,
      repoDir: slowRepo.dir,
      card,
      timeoutMs: 250,
    });
    assert.equal(timedOut.counterexample.status, 'error');
    assert.match(timedOut.counterexample.detail, /超时/);

    // 4c) 换回 PR 版本后仍失败
    const stillRed = verifyPr({
      repo: REPO,
      pr: 7,
      head: brokenPrRepo.headSha,
      base: brokenPrRepo.baseSha,
      repoDir: brokenPrRepo.dir,
      card,
    });
    assert.equal(stillRed.counterexample.status, 'error');
    assert.match(stillRed.counterexample.detail, /恢复 PR 版本后定向测试仍失败/);
  } finally {
    brokenPrRepo.cleanup();
    slowRepo.cleanup();
  }
});

test('#114 单审修复：超时杀掉整个进程组（不留后台子进程），且反证撤回轮超时后不再跑恢复轮', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'verify-pr-timeout-kill-'));
  const pidFile = join(scratch, 'child.pid');
  const runsFile = join(scratch, 'runs.log');
  const fixture = makeFixtureRepo({
    baseFiles: {
      'src/calc.mjs': 'export const v = 1;\n',
      'src/calc.test.mjs': 'import { test } from "node:test";\ntest("old", () => {});\n',
    },
    prFiles: {
      'src/calc.mjs': 'export const v = 2;\n',
      'src/calc.test.mjs': [
        'import { appendFileSync } from "node:fs";',
        'import { test } from "node:test";',
        `appendFileSync(${JSON.stringify(runsFile)}, "run\\n");`,
        'test("hang", async () => { await new Promise((r) => setTimeout(r, 10000)); });',
      ].join('\n'),
    },
  });
  try {
    // 1) 本机 verify 命令起一个挂住的后台子进程 sleep 120 并把 pid 写进文件；超时后该 pid 必须已被结束
    const cardHang = {
      ...BASE_CARD,
      verify: [{ name: '挂起子进程', command: `sleep 120 & echo $! > '${pidFile}'; wait` }],
    };
    const hangRes = verifyPr({
      repo: REPO,
      pr: 8,
      head: fixture.headSha,
      base: fixture.baseSha,
      repoDir: fixture.dir,
      card: cardHang,
      timeoutMs: 400,
    });
    assert.equal(hangRes.ok, false);
    assert.equal(hangRes.items[0].status, 'timeout');
    assert.ok(existsSync(pidFile), '后台子进程应已写出 pid 文件');
    const childPid = Number(readFileSync(pidFile, 'utf8').trim());
    assert.ok(Number.isInteger(childPid) && childPid > 0, `非法 pid: ${childPid}`);
    let alive = true;
    try {
      process.kill(childPid, 0);
    } catch (err) {
      if (err.code === 'ESRCH') alive = false;
    }
    if (alive) {
      try { process.kill(childPid, 'SIGKILL'); } catch {}
    }
    assert.equal(alive, false, `超时后后台子进程 ${childPid} 不应残留`);

    // 2) 反证撤掉改动那一轮超时后，不再跑恢复后那一轮（只运行 1 次，总耗时约等于 1 个超时而非 2 个）
    const cardCe = {
      ...BASE_CARD,
      targeted_test: 'node --test {files}',
    };
    const t0 = Date.now();
    const ceRes = verifyPr({
      repo: REPO,
      pr: 9,
      head: fixture.headSha,
      base: fixture.baseSha,
      repoDir: fixture.dir,
      card: cardCe,
      timeoutMs: 500,
    });
    const elapsed = Date.now() - t0;
    assert.equal(ceRes.counterexample.status, 'error');
    assert.equal(ceRes.counterexample.after_exit_code, null, '撤回轮超时后不应再跑恢复轮');
    assert.equal(ceRes.counterexample.after_duration_ms, 0);
    const runCount = readFileSync(runsFile, 'utf8').trim().split('\n').filter(Boolean).length;
    assert.equal(runCount, 1, `定向测试应只执行 1 轮，实际执行了 ${runCount} 轮`);
    assert.ok(elapsed < 1800, `总耗时 ${elapsed}ms 过长，疑似多等了一轮超时`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
    fixture.cleanup();
  }
});

test('#114 复审修复：NODE_OPTIONS 预加载往 stdout 打非 JSON 时，exit 1 命令绝不误判为 pass', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'verify-pr-failclosed-noise-'));
  const preload = join(scratch, 'noisy-preload.cjs');
  writeFileSync(preload, 'console.log("PRELOAD_NOISE_NOT_JSON");\n');
  const fixture = makeFixtureRepo({
    baseFiles: { 'README.md': '# base\n' },
    prFiles: { 'README.md': '# pr\n' },
  });
  const prevNodeOptions = process.env.NODE_OPTIONS;
  try {
    process.env.NODE_OPTIONS = `${prevNodeOptions ? `${prevNodeOptions} ` : ''}--require=${preload}`;
    const noisyCard = {
      ...BASE_CARD,
      verify: [{ name: '失败命令受 stdout 污染', command: 'exit 1' }],
    };
    const noisyRes = verifyPr({
      repo: REPO,
      pr: 10,
      head: fixture.headSha,
      base: fixture.baseSha,
      repoDir: fixture.dir,
      card: noisyCard,
    });
    assert.equal(noisyRes.ok, false, JSON.stringify(noisyRes));
    assert.equal(noisyRes.items[0].ok, false);
    assert.notEqual(noisyRes.items[0].status, 'pass');
    assert.equal(noisyRes.items[0].exit_code, 1);
  } finally {
    if (prevNodeOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = prevNodeOptions;
    rmSync(scratch, { recursive: true, force: true });
    fixture.cleanup();
  }
});

test('#114 复审修复：以横杠开头的命令（--version）按 shell 命令执行，不被 node 吃掉参数而判 pass', () => {
  const fixture = makeFixtureRepo({
    baseFiles: { 'README.md': '# base\n' },
    prFiles: { 'README.md': '# pr\n' },
  });
  try {
    const dashCard = {
      ...BASE_CARD,
      verify: [{ name: '横杠开头命令', command: '--version' }],
    };
    const dashRes = verifyPr({
      repo: REPO,
      pr: 11,
      head: fixture.headSha,
      base: fixture.baseSha,
      repoDir: fixture.dir,
      card: dashCard,
    });
    assert.equal(dashRes.ok, false, JSON.stringify(dashRes));
    assert.equal(dashRes.items[0].ok, false);
    assert.notEqual(dashRes.items[0].status, 'pass');
    assert.notEqual(dashRes.items[0].exit_code, 0);
  } finally {
    fixture.cleanup();
  }
});

test('SC3 规则和技能 Markdown 参与撤回，普通说明文件保留', () => {
  const rules = ['skills/demo/SKILL.md', 'claude/rules/example.md'];
  const docs = ['docs/pr/1/report.md', 'README.md', 'sub/README.zh.md', 'CHANGELOG-v2.md', 'sub/LICENSE.md'];
  const entries = [...rules, ...docs].map((file) => ({ file, status: 'M' }));
  assert.deepEqual(classifyDiffForCounterexample(entries).codeFiles.map((e) => e.file), rules);
  for (const path of [...rules, ...docs.slice(0, 2)]) {
    const fixture = makeFixtureRepo({
      baseFiles: { [path]: 'old' },
      prFiles: { [path]: 'new', 'rule.test.mjs': `import assert from 'node:assert/strict';
        import { readFileSync } from 'node:fs';
        assert.equal(readFileSync('${path}', 'utf8'), 'new');` },
    });
    try {
      const res = verifyPr({ repo: REPO, head: fixture.headSha, base: fixture.baseSha, repoDir: fixture.dir,
        card: { ...BASE_CARD, targeted_test: 'node --test {files}' } });
      assert.equal(res.counterexample.status, rules.includes(path) ? 'red_then_green' : 'not_applicable');
      if (rules.includes(path)) assert.equal(res.counterexample.compile_only_red, false);
      assert.equal(fixture.git(['status', '--porcelain']), '');
      assert.equal(fixture.git(['worktree', 'list', '--porcelain']).match(/^worktree /gm).length, 1);
    } finally {
      fixture.cleanup();
    }
  }
});

test('SC4 仅缺导出时提示独立审查，真实断言失败不误标', () => {
  for (const mixed of [false, true]) {
    const fixture = makeFixtureRepo({
      baseFiles: { 'feature.mjs': 'export const old = true;' },
      prFiles: {
        'feature.mjs': 'export const added = true;',
        'feature.test.mjs': 'import { added } from "./feature.mjs";',
        ...(mixed ? { 'other.test.mjs': 'import assert from "node:assert/strict"; import * as f from "./feature.mjs"; assert.ok(f.added);' } : {}),
      },
    });
    try {
      const res = verifyPr({ repo: REPO, head: fixture.headSha, base: fixture.baseSha, repoDir: fixture.dir,
        card: { ...BASE_CARD, targeted_test: 'node --test {files}' } });
      assert.equal(res.counterexample.status, 'red_then_green');
      assert.equal(res.counterexample.compile_only_red, !mixed);
      if (!mixed) assert.match(res.detail, /独立审查.*写死逻辑/);
    } finally {
      fixture.cleanup();
    }
  }
});

test('#396 SC7：verify-pr.mjs 因撤回后测试仍通过而拒绝时，说明文字末尾带下一步做法，判据和退出码不变', () => {
  const EXPECTED_NEXT_STEP = '下一步：把测试改成撤掉本次修改就会失败的断言；若本单是重构或给旧功能补测试，发『卡住』请上游给验收项补（回归）标记；不要删测试、改验证方式，也不要写只匹配文件文字的测试。';
  const fixture = makeFixtureRepo({
    baseFiles: { 'calc.mjs': 'export const add = (a, b) => a + b;\n' },
    prFiles: {
      'calc.mjs': 'export const add = (a, b) => Number(a) + Number(b);\n',
      'calc.test.mjs': 'import { test } from "node:test"; import assert from "node:assert/strict"; test("always green", () => { assert.equal(1, 1); });\n',
    },
  });
  try {
    const res = verifyPr({
      repo: REPO,
      head: fixture.headSha,
      base: fixture.baseSha,
      repoDir: fixture.dir,
      card: { ...BASE_CARD, targeted_test: 'node --test {files}' },
    });
    assert.equal(res.ok, false);
    assert.equal(res.counterexample.status, 'not_red');
    assert.ok(res.detail.endsWith(EXPECTED_NEXT_STEP), `detail 应以 SC7 下一步文字结尾，实际：${res.detail}`);
    assert.ok(res.counterexample.detail.endsWith(EXPECTED_NEXT_STEP), `counterexample.detail 应以 SC7 下一步文字结尾，实际：${res.counterexample.detail}`);

    // 回归豁免时放行，不附拒绝的下一步文字
    const exempted = verifyPr({
      repo: REPO,
      regression: true,
      head: fixture.headSha,
      base: fixture.baseSha,
      repoDir: fixture.dir,
      card: { ...BASE_CARD, targeted_test: 'node --test {files}' },
    });
    assert.equal(exempted.ok, true);
    assert.equal(exempted.detail.includes(EXPECTED_NEXT_STEP), false);

    // CLI 退出码仍为 2
    const card = { ...BASE_CARD, targeted_test: 'node --test {files}' };
    writeFileSync(join(fixture.dir, 'acme__app.json'), JSON.stringify(card));
    const cli = spawnSync(process.execPath, [
      fileURLToPath(new URL('../scripts/verify-pr.mjs', import.meta.url)),
      '--repo', REPO, '--head', fixture.headSha, '--base', fixture.baseSha,
      '--repo-dir', fixture.dir, '--cards-dir', fixture.dir,
    ], { encoding: 'utf8' });
    assert.equal(cli.status, 2);
    assert.ok(JSON.parse(cli.stdout).detail.endsWith(EXPECTED_NEXT_STEP));
  } finally {
    fixture.cleanup();
  }
});

test('目标证据只采信同一金额断言的撤修失败与恢复命中，沿用两次执行', async () => {
  const target = { sc: 'SC1', input: 'two', assertion: 'amount', expected: 20 };
  const check = "assert.equal(price(2), 20, 'SC1.amount:two'); t.diagnostic('SC1.amount:two')";
  const base = 'export const price = n => 10;';
  const fixed = 'export const price = n => n * 10;';
  const cases = [
    ['金额', check, 'assertion'],
    ['文案', "assert.equal(price(2) === 20 ? 'new' : 'old', 'new', 'SC1.label:two')", 'assertion'],
    ['准备', "if (price(2) !== 20) throw Error('setup'); " + check, 'test_error'],
    ['缺导出', check, 'load'],
    ['恒真', 'assert.ok(true)', 'not_red'],
    ['全跳过', 't.skip()', 'not_red'],
    ['空文件', '', 'not_red'],
    ['恢复仍失败', 'assert.fail()', 'restore'],
    ['混合', check, 'mixed'],
    ['不同预期', check.replace(', 20,', ', 21,').replace('price(2)', 'price(2) + 1'), 'assertion'],
    ['无恢复命中', check.split(';')[0], 'assertion'],
    ['TAP 金额', check, 'assertion'],
  ];
  for (const [name, body, phase] of cases) {
    const fixture = makeFixtureRepo({
      baseFiles: { 'price.mjs': name === '缺导出' ? 'export const other = 1' : base },
      prFiles: {
        'price.mjs': fixed,
        'price.test.mjs': body && `
          import {test} from 'node:test';
          import assert from 'node:assert/strict';
          import {price} from './price.mjs';
          test('same', t => { ${body} });
          ${name === '混合' ? "test('other', () => assert.equal(price(2), 20))" : ''}
        `,
      },
    });
    try {
      const count = join(fixture.dir, 'calls');
      const reporter = name.startsWith('TAP') ? 'tap' : 'spec';
      const res = verifyPr({ repo: REPO, repoDir: fixture.dir, head: fixture.headSha, base: fixture.baseSha,
        target, card: { ...BASE_CARD, targeted_test: `echo run >> "${count}"; node --test --test-reporter=${reporter} {files}` } });
      assert.equal(readFileSync(count, 'utf8'), 'run\nrun\n');
      const evidence = res.counterexample.evidence;
      assert.equal(evidence.phase, phase, name);
      assert.equal(evidence.status, name.endsWith('金额') ? 'proven' : 'pending', name);
      if (name === '金额') {
        const asyncResult = await verifyPrAsync({ repo: REPO, repoDir: fixture.dir, head: fixture.headSha,
          base: fixture.baseSha, target, card: { ...BASE_CARD, targeted_test: 'node --test --test-reporter=spec {files}' } });
        assert.equal(asyncResult.counterexample.evidence.status, 'proven');
        assert.equal(asyncResult.counterexample.evidence.phase, 'assertion');
      }
      if (name === '全跳过') assert.equal(evidence.before.skipped, 1);
      if (name.endsWith('金额')) {
        assert.deepEqual(evidence.target, target);
        assert.equal(evidence.head, fixture.headSha);
        assert.equal(evidence.before.executed, 1);
        assert.equal(evidence.after.hits, 1);
        assert.equal(evidence.case, 'same');
      }
    } finally { fixture.cleanup(); }
  }
});

test('#867 Cindy 上游 PR 不增加仓库卡检查', () => {
  const repo = 'makecindy/cindy';
  assert.deepEqual(readRepoCard(repo).verify, []);
  const result = verifyPr({ repo, pr: 12, head: 'a'.repeat(40) });
  assert.equal(result.ok, true);
  assert.deepEqual(result.items, []);
});

test('SC3 启动只清理过期、空闲、干净的验证检出，SIGTERM 后移除本次检出', async t => {
  const { utimesSync } = await import('node:fs');
  const f = makeFixtureRepo({ baseFiles: { x: '1' }, prFiles: { x: '2' } });
  t.after(f.cleanup);
  const root = mkdtempSync(join(tmpdir(), 'verify-sweep-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const paths = ['approve-exec-verify-old/wt', 'approve-exec-verify-new/wt',
    'approve-exec-verify-dirty/wt', 'local-review-other/head', 'approve-exec-verify-busy/wt'].map(p => join(root, p));
  for (const path of paths) f.git(['worktree', 'add', '--detach', path, f.headSha]);
  writeFileSync(join(f.dir, '.git', 'info', 'exclude'), 'build-output\n');
  writeFileSync(join(paths[0], 'build-output'), 'ignored');
  writeFileSync(join(paths[2], 'keep'), 'dirty');
  for (const path of paths.filter(p => p !== paths[1])) utimesSync(path, 1, 1);
  const args = { repo: REPO, repoDir: f.dir, head: f.headSha, base: f.baseSha, pr: 1, tmpBaseDir: root };
  const { openSync, closeSync } = await import('node:fs');
  const fd = openSync(join(paths[4], 'x'), 'r');
  try {
    verifyPr({ ...args, card: null });
    assert.deepEqual(paths.map(existsSync), [false, true, true, true, true]);
  } finally { closeSync(fd); }
  utimesSync(paths[4], new Date(), new Date());
  const before = f.git(['worktree', 'list', '--porcelain']);
  const script = new URL('../scripts/verify-pr.mjs', import.meta.url);
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { verifyPrAsync } from '${script}';
    const result = await verifyPrAsync({ ...${JSON.stringify(args)}, card: { ...${JSON.stringify(BASE_CARD)},
      verify: [{ name: 'term', command: 'kill -TERM ' + process.pid + ' && sleep 12' }] } });
    process.exit(result.interrupted ?? 5);
  `], { encoding: 'utf8', timeout: 8000 });
  assert.equal(child.status, 143, child.stderr);
  assert.equal(f.git(['worktree', 'list', '--porcelain']), before);
});
