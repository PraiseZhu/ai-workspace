// 无 Playwright 也能在 CI 实跑的回归测试：
// demo 只存 PR demo 总站，目标仓里没有 docs/design-previews/ 时，pr-block --require-committed
// 按 pr-demos check 判通过，不再报「不在 git 仓内 / 未被 git 跟踪 / docs/design-previews」。
// 撤掉 pr-block.mjs 的修改即失败。
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, symlinkSync, realpathSync, rmSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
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

test('没有旧程序时用工作台 check，确认 v1 而非最新 v2，拒绝错单、草稿和错误来源', async t => {
  const { createServer } = await import('node:http');
  const { spawn } = await import('node:child_process');
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'hub-check-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const calls = [];
  const owner = 'org', repo = 'app';
  const entry = { owner, repo, pr: 42, issue: 'org/app#3', confirmedVersion: 1 };
  const sheet = { owner, repo, issue: 3, latest: 2, versions: [{ v: 1 }, { v: 2 }] };
  const server = createServer((req, res) => {
    calls.push(req.method + ' ' + req.url);
    if (req.url === '/entries/org/app/pr-42.json') return res.end(JSON.stringify(entry));
    if (req.url === '/entries/org/app/issue-3.json') return res.end(JSON.stringify(sheet));
    if (!['/demos/org/app/pr-42/index.html', '/demos/org/app/issue-3/v1/index.html'].includes(req.url))
      res.statusCode = 404;
    res.end('demo');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const site = 'http://127.0.0.1:' + server.address().port;
  const src = join(base, 'work'), store = join(base, 'store'), origin = join(base, 'origin.git');
  const env = { ...process.env, HOME: base, GIT_CEILING_DIRECTORIES: base,
    PR_DEMOS_HOME: store, PR_DEMOS_ORIGIN: origin, PR_DEMOS_SITE_URL: site,
    QA_HIFI_DEMO_HUB_HOST: '127.0.0.1', QA_HIFI_DEPLOY_DOMAINS: '127.0.0.1' };
  delete env.PR_DEMOS_BIN;
  const git = (...args) => execFileSync('git', args, { cwd: base, env });
  git('init', '-q', '--bare', origin);
  chmodSync(origin, 0o700);
  git('init', '-q', store);
  git('-C', store, 'remote', 'add', 'origin', origin);
  git('init', '-q', src);
  for (const dir of ['tools/pr-demos/bin', 'tools/pr-demos/src', 'skills/qa-hifi-demo/scripts/lib'])
    cpSync(resolve(ROOT, '../..', dir), join(src, dir), { recursive: true });
  const block = join(src, 'skills/qa-hifi-demo/scripts/pr-block.mjs');
  cpSync(PR_BLOCK, block);
  git('-C', src, 'add', 'tools');
  git('-C', src, '-c', 'user.name=qa', '-c', 'user.email=qa@example.invalid', 'commit', '-qm', 'tool');
  // 安装入口是指向工作台的链接，工作台目录名不固定。直接运行开单说明里的命令。
  const installed = join(base, '.claude/skills');
  mkdirSync(installed, { recursive: true });
  symlinkSync(join(src, 'skills/qa-hifi-demo'), join(installed, 'qa-hifi-demo'), 'junction');
  const doc = readFileSync(resolve(ROOT, '../spec/SKILL.md'), 'utf8');
  const command = doc.match(/^PR_DEMOS_BIN=.*--print-pr-demos-bin.*$/m)?.[0];
  assert.ok(command);
  const selected = execFileSync('bash', ['-c', command + '\necho "$PR_DEMOS_BIN"'], { cwd: base, env, encoding: 'utf8' }).trim();
  assert.equal(selected, join(src, 'tools/pr-demos/bin/pr-demos.mjs'));
  assert.match(execFileSync(process.execPath, [selected, 'help'], { env, encoding: 'utf8' }), /check --issue/);
  const demo = join(base, 'demo');
  setupMinimalDemo(demo, 42);
  const specPath = join(demo, 'spec.json');
  const spec = JSON.parse(readFileSync(specPath, 'utf8'));
  Object.assign(spec.meta, { repo: 'org/app', issue: entry.issue, confirmedVersion: 1 });
  writeFileSync(specPath, JSON.stringify(spec));
  async function run(id = 'pr-42') {
    calls.length = 0;
    const child = spawn(process.execPath, [block, '--demo', demo, '--require-committed',
      '--require-deployed', '--url', site + '/#/org/app/' + id], { cwd: base, env });
    let out = '';
    child.stderr.on('data', chunk => { out += chunk; });
    child.stdout.on('data', chunk => { out += chunk; });
    const code = await new Promise(resolve => child.on('close', resolve));
    assert.equal(code, 2, out); // 占位报告刻意挡在浏览器之前
    assert.match(out, /report:/);
    return out;
  }
  assert.doesNotMatch(await run(), /deployed:/);
  assert.deepEqual(calls, ['GET /entries/org/app/pr-42.json', 'GET /demos/org/app/pr-42/index.html',
    'GET /entries/org/app/issue-3.json', 'GET /demos/org/app/issue-3/v1/index.html']);
  assert.match(await run('draft-abc'), /草稿地址/);
  assert.deepEqual(calls, []);
  assert.match(await run('pr-43'), /不是同一个 PR/);
  assert.deepEqual(calls, []);
  entry.confirmedVersion = 2;
  assert.match(await run(), /确认稿与指定版本不符/);
  entry.confirmedVersion = 1;
  entry.issue = 'org/app#4';
  assert.match(await run(), /确认稿与指定版本不符/);
  entry.pr = null;
  assert.match(await run(), /线上条目对不上/);
  env.PR_DEMOS_ORIGIN = store;
  assert.match(await run(), /存储读写来源/);
  assert.deepEqual(calls, []);
  const legacy = join(base, 'legacy.mjs');
  writeFileSync(legacy, `
    const args = process.argv.slice(2);
    const page = args.join(' ') === 'check org/app 42' ? 'pr-42'
      : args.join(' ') === 'check --issue org/app#3 --version 1' ? 'issue-3/v1' : 'draft-bad';
    console.log('演示地址：' + process.env.PR_DEMOS_SITE_URL + '/#/org/app/' + page);
  `);
  env.PR_DEMOS_BIN = legacy;
  entry.pr = 42;
  assert.match(await run(), /确认稿与指定版本不符/);
  entry.issue = spec.meta.issue;
  assert.doesNotMatch(await run(), /deployed:/);
  assert.deepEqual(calls, ['GET /entries/org/app/pr-42.json']);
  env.PR_DEMOS_BIN = join(base, 'missing.mjs');
  assert.match(await run(), /找不到 pr-demos/);
  assert.deepEqual(calls, []);
});
