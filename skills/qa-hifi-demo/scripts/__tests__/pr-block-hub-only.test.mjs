// 无 Playwright 也能在 CI 实跑的回归测试：
// demo 只存 PR demo 总站，目标仓里没有 docs/design-previews/ 时，pr-block --require-committed
// 按 pr-demos check 判通过，不再报「不在 git 仓内 / 未被 git 跟踪 / docs/design-previews」。
// 撤掉 pr-block.mjs 的修改即失败。
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
process.env.QA_HIFI_DEMO_HUB_HOST ??= 'pr-demos.demo.example.invalid';
process.env.QA_HIFI_DEPLOY_DOMAINS ??= 'legacy-demo.example.invalid,demo.example.invalid';


const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const PR_BLOCK = join(ROOT, 'scripts/pr-block.mjs');

function setupMinimalDemo(dir, pr = 17337) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'spec.json'), JSON.stringify({
    meta: { name: 'hub-only', pr, summary: { what: 'w', how: 'h', accept: 'a' } },
    matrix: { platforms: ['desk'], regions: ['cn'], systems: ['ios'], themes: ['light'], langs: ['zh-CN'] },
    states: [{ id: 's1', via: [{ expect: 's1' }] }],
    verify: { cases: [{ id: 'c1', prefs: { plat: 'desk', region: 'cn', os: 'ios', mode: 'light', lang: 'zh-CN' }, via: [{ expect: 's1' }] }] },
  }, null, 2));
  writeFileSync(join(dir, 'extract.mjs'), 'console.log("{}");\n');
  writeFileSync(join(dir, 'truth.json'), '{}\n');
  writeFileSync(join(dir, 'index.html'), '<!doctype html><html><body>ok</body></html>\n');
  // 留一个占位 report.json，让 pr-block 停在预检阶段（不启动浏览器），专门断言 committed/deployed 判定
  writeFileSync(join(dir, 'report.json'), '{}\n');
}

function makeFakePrDemos(dir) {
  const bin = join(dir, `fake-pr-demos-${Date.now()}-${Math.random().toString(16).slice(2)}.mjs`);
  const log = `${bin}.log`;
  writeFileSync(bin, "import { appendFileSync } from 'node:fs';\n"
    + "appendFileSync(process.env.FAKE_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');\n"
    + "console.log('fake pr-demos check'); process.exit(Number(process.env.FAKE_EXIT));\n");
  return { bin, log };
}

function runPrBlock(args, env = {}) {
  return spawnSync(process.execPath, [PR_BLOCK, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

test('pr-block --require-committed（不 skip）：目标仓无 docs/design-previews 且 demo 在 _tmp/，总站已上线时不报 committed 错', () => {
  const repo = mkdtempSync(join(tmpdir(), 'qa-hifi-hub-repo-'));
  const git = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8' });
  git('init', '-q');
  git('config', 'user.email', 'qa@test.local');
  git('config', 'user.name', 'qa');
  writeFileSync(join(repo, '.gitignore'), '_tmp/\n');
  git('add', '.gitignore');
  git('commit', '-qm', 'init');

  const demoDir = join(repo, '_tmp', 'feature-hifi');
  setupMinimalDemo(demoDir, 17337);
  assert.equal(existsSync(join(repo, 'docs/design-previews')), false);

  const { bin, log } = makeFakePrDemos(join(repo, '_tmp'));
  const url = 'https://pr-demos.demo.example.invalid/#/makecindy/cindy/pr-17337';

  // 总站 check 通过：不得出现 committed:/deployed: 报错，也不得要求入库 docs/design-previews
  const r = runPrBlock(['--demo', demoDir, '--require-committed', '--require-deployed', '--url', url], {
    PR_DEMOS_BIN: bin,
    FAKE_LOG: log,
    FAKE_EXIT: '0',
  });
  const out = r.stdout + r.stderr;
  assert.doesNotMatch(out, /committed:|deployed:|docs\/design-previews|未被 git 跟踪|不在 git 仓内/);
  const calls = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(calls, [['check', 'makecindy/cindy', '17337']], '同时传 --require-committed --require-deployed 只应调一次 pr-demos check');
});

test('pr-block --require-committed（不 skip）：demo 不在任何 git 仓内，认总站 check 而非 git 仓', () => {
  const outer = mkdtempSync(join(tmpdir(), 'qa-hifi-nogit-'));
  const demoDir = join(outer, 'demo-hifi');
  setupMinimalDemo(demoDir, 42);
  const { bin, log } = makeFakePrDemos(outer);
  const url = 'https://pr-demos.demo.example.invalid/#/PraiseZhu/demo/pr-42';

  // 总站 check 通过：不报 committed 错
  const okCheck = runPrBlock(['--demo', demoDir, '--require-committed', '--url', url], {
    PR_DEMOS_BIN: bin,
    FAKE_LOG: log,
    FAKE_EXIT: '0',
  });
  assert.doesNotMatch(okCheck.stdout + okCheck.stderr, /committed:|docs\/design-previews|不在 git 仓内/);

  // 总站 check 失败：报 committed: pr-demos check 未通过
  const failCheck = runPrBlock(['--demo', demoDir, '--require-committed', '--url', url], {
    PR_DEMOS_BIN: bin,
    FAKE_LOG: log,
    FAKE_EXIT: '3',
  });
  assert.equal(failCheck.status, 2);
  assert.match(failCheck.stdout + failCheck.stderr, /committed: pr-demos check PraiseZhu\/demo 42 未通过/);

  // 非总站 URL：拒绝并指明只存 PR demo 总站
  const nonHub = runPrBlock(['--demo', demoDir, '--require-committed', '--url', 'https://other.demo.example.invalid/demo/index.html']);
  assert.equal(nonHub.status, 2);
  assert.match(nonHub.stdout + nonHub.stderr, /committed: demo 只存 PR demo 总站/);
});
