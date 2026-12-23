import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { comparePageFor, expandHome, main, NO_PAGE_LINE, renderConfirmPack } from '../scripts/confirm-pack.mjs';
import { homedir } from 'node:os';

const script = fileURLToPath(new URL('../scripts/confirm-pack.mjs', import.meta.url));
const PAGE = 'https://demo.example.invalid/demos/xindong/example/pr-88/real/index.html';

// 夹具：一个独立 issue，2 个人工手测项、1 个通过项；对照结果 3 个状态（通过、判不过、请人看）
const issueBody = [
  '## 验收标准',
  '- [x] SC1 单测全绿。验证：unit',
  '- [ ] SC2 重新打开插件默认进画布（证据：看画面）。验证：cindy-mac',
  '- [ ] SC3 资产库切回画布后页签位置不变（证据：看画面）。验证：cindy-mac',
].join('\n');
const acceptResult = {
  revision: 'r1',
  sc: [
    { id: 'SC1', result: '通过', evidence: 'node --test → exit 0' },
    { id: 'SC2', result: '人工手测', evidence: '关掉面板再打开，默认停在画布' },
    { id: 'SC3', result: '人工手测', evidence: '资产库切回画布，页签不跳位' },
  ],
};
const realResult = {
  tool: 'qa-hifi-demo/real-compare',
  version: 1,
  title: 'PR #88 真机对照',
  ok: false,
  summary: { total: 3, pass: 1, fail: 1, review: 1 },
  states: [
    { key: 'default-canvas', label: '默认进画布', status: 'pass', images: { mock: 'img/default-canvas.mock.png', real: 'img/default-canvas.real.png' } },
    { key: 'assets', label: '资产库', status: 'fail', images: { mock: 'img/assets.mock.png', real: 'img/assets.real.png' } },
    { key: 'back-canvas', label: '切回画布', status: 'review', images: { mock: 'img/back-canvas.mock.png', real: 'img/back-canvas.real.png' } },
  ],
};
const pack = {
  id: 'mivo-test',
  name: 'Mivo（测试 #88）',
  version: '0.1.0-pr88.abcdef1',
  command: 'mivo-test',
  dir: '/tmp/test-pack-pr88/mivo-test-0.1.0-pr88.abcdef1',
  package: '/tmp/test-pack-pr88/mivo-test-0.1.0-pr88.abcdef1.cindy',
  sha256: 'a'.repeat(64),
};

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'confirm-pack-'));
  const files = {
    fixture: join(dir, 'gh.json'),
    result: join(dir, 'accept-result.json'),
    real: join(dir, 'real', 'result.json'),
    pack: join(dir, 'pack.json'),
    missing: join(dir, 'nothing', 'result.json'),
  };
  mkdirSync(join(dir, 'real'));
  writeFileSync(files.fixture, JSON.stringify({
    'api repos/xindong/example/issues/12': { number: 12, title: '去掉生成页签', body: issueBody },
  }));
  writeFileSync(files.result, JSON.stringify(acceptResult));
  writeFileSync(files.real, JSON.stringify(realResult));
  writeFileSync(files.pack, JSON.stringify(pack));
  return { dir, files };
}

const run = (args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
const base = (files) => ['--issue', 'xindong/example#12', '--result', files.result, '--gh-fixture', files.fixture];

test('SC1 desktop 含 3 组并排图、对照页、测试包路径与安装方式、清单；phone 不含测试包；unknown 与 phone 逐字相同', () => {
  const { dir, files } = setup();
  try {
    const withReal = [...base(files), '--real', files.real, '--page', PAGE, '--pack', files.pack];
    const desktop = run([...withReal, '--client', 'desktop']);
    const phone = run([...withReal, '--client', 'phone']);
    const unknown = run([...withReal, '--client', 'unknown']);
    for (const res of [desktop, phone, unknown]) assert.equal(res.status, 0, res.stderr);

    const d = desktop.stdout;
    // 清单：2 个人工手测项都在，已通过的 SC1 不在
    assert.match(d, /- \[ \] SC2 重新打开插件默认进画布（证据：看画面）。验证：cindy-mac（看什么：关掉面板再打开，默认停在画布）/);
    assert.match(d, /- \[ \] SC3 资产库切回画布后页签位置不变/);
    assert.equal(d.includes('SC1 单测全绿'), false);
    // 对照页链接与 3 组并排图，图片地址按对照页地址拼出
    assert.ok(d.includes(`对照页：${PAGE}（共 3 个状态：通过 1，判不过 1，请人看 1）`));
    const pairs = d.split('\n').filter((l) => /^!\[确认稿：.+\]\(.+\) !\[真机：.+\]\(.+\)$/.test(l));
    assert.equal(pairs.length, 3);
    assert.ok(d.includes('![确认稿：默认进画布](https://demo.example.invalid/demos/xindong/example/pr-88/real/img/default-canvas.mock.png)'));
    assert.ok(d.includes('![真机：切回画布](https://demo.example.invalid/demos/xindong/example/pr-88/real/img/back-canvas.real.png)'));
    assert.ok(d.includes('**资产库**（判不过）'));
    // 测试包路径与安装方式
    assert.ok(d.includes(`- 文件：\`${pack.package}\``));
    assert.ok(d.includes(`- sha256：\`${pack.sha256}\``));
    assert.ok(d.includes('- 安装：在 Cindy 里导入这个本地插件包'));
    assert.ok(d.includes('装上下面的测试包'));

    const p = phone.stdout;
    assert.equal(p.includes(pack.package), false);
    assert.equal(p.includes('### 测试包'), false);
    assert.equal(p.includes('安装'), false);
    assert.equal(p.includes('测试包'), false);
    // 其余相同：desktop 去掉测试包一节和装包那一行，就是 phone
    const stripped = d
      .replace('- [ ] 装上下面的测试包，在电脑上按以下各项走一遍\n', '')
      .replace(/\n### 测试包\n[\s\S]*?\n\n看完回复/, '\n看完回复');
    assert.equal(stripped, p);
    assert.equal(unknown.stdout, p, 'unknown 必须与 phone 逐字相同');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SC2 没有 real/result.json 时退回只发清单，写一行「这一项没有对照页」，不报错', async () => {
  const { dir, files } = setup();
  try {
    for (const client of ['desktop', 'phone', 'unknown']) {
      const res = run([...base(files), '--real', files.missing, '--page', PAGE, '--client', client]);
      assert.equal(res.status, 0, res.stderr);
      assert.ok(res.stdout.includes('这一项没有对照页'));
      assert.ok(res.stdout.includes(NO_PAGE_LINE));
      assert.equal(res.stdout.includes('!['), false, '没有对照页时不能出现图片');
      assert.match(res.stdout, /- \[ \] SC2 /);
      assert.match(res.stdout, /- \[ \] SC3 /);
    }
    // 完全不传 --real 也一样
    const none = run([...base(files), '--client', 'phone']);
    assert.equal(none.status, 0, none.stderr);
    assert.equal(none.stdout.split('\n').filter((l) => l === NO_PAGE_LINE).length, 1);

    // 网址形式：对照页服务器上没有 result.json（404）同样退回清单
    const server = createServer((req, res) => {
      if (req.url === '/demos/xindong/example/pr-88/real/result.json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(realResult));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
      const origin = `http://127.0.0.1:${server.address().port}`;
      const missing = await main([...base(files), '--real', `${origin}/demos/xindong/example/pr-99/real/result.json`, '--client', 'phone']);
      assert.ok(missing.includes(NO_PAGE_LINE));
      const found = await main([...base(files), '--real', comparePageFor(origin, 'xindong/example#88').result, '--client', 'phone']);
      assert.ok(found.includes(`对照页：${origin}/demos/xindong/example/pr-88/real/index.html`));
      assert.ok(found.includes(`![真机：资产库](${origin}/demos/xindong/example/pr-88/real/img/assets.real.png)`));
    } finally {
      server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('参数与输入不合格时退出码 2', () => {
  const { dir, files } = setup();
  try {
    const cases = [
      [[...base(files), '--client', 'tablet'], /--client 只能是/],
      [['--issue', 'xindong/example#12', '--client', 'phone'], /缺 --issue、--result 或 --client/],
      [[...base(files), '--real', files.real, '--client', 'phone'], /--page 要一样多/],
    ];
    for (const [args, pattern] of cases) {
      const res = run(args);
      assert.equal(res.status, 2, res.stdout);
      assert.match(res.stderr, pattern);
    }
    writeFileSync(files.result, JSON.stringify({ sc: [{ id: 'SC1', result: '通过', evidence: 'ok' }] }));
    const noManual = run([...base(files), '--client', 'phone']);
    assert.equal(noManual.status, 2);
    assert.match(noManual.stderr, /没有「人工手测」项/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('renderConfirmPack 直接调用：unknown 与 phone 相同，desktop 缺测试包时写明', () => {
  const items = [{ id: 'SC2', text: 'SC2 看画面', how: '' }];
  const phone = renderConfirmPack({ issueRef: 'a/b#1', items, client: 'phone' });
  assert.equal(renderConfirmPack({ issueRef: 'a/b#1', items, client: 'unknown' }), phone);
  const desktop = renderConfirmPack({ issueRef: 'a/b#1', items, client: 'desktop' });
  assert.ok(desktop.includes('这一项没有测试包'));
  assert.equal(comparePageFor(null, 'a/b#1'), null);
});

test('测试包路径按交接脱敏写成 ~/... 时，查文件前展开成家目录，显示给用户仍用 ~/...', async () => {
  assert.equal(expandHome('~/AI-Agent/x.cindy'), join(homedir(), 'AI-Agent/x.cindy'));
  assert.equal(expandHome('/abs/x.cindy'), '/abs/x.cindy');
  assert.equal(expandHome('~other/x.cindy'), '~other/x.cindy');
  const { dir, files } = setup();
  try {
    writeFileSync(files.pack, JSON.stringify({ ...pack, package: '~/test-pack-pr88/mivo-test.cindy' }));
    const res = run([...base(files), '--pack', files.pack, '--client', 'desktop']);
    assert.equal(res.status, 0, res.stderr);
    assert.ok(res.stdout.includes('- 文件：`~/test-pack-pr88/mivo-test.cindy`'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('审查修复：缺对照页或缺测试包时清单不再要求打开对照页 / 装测试包', () => {
  const items = [{ id: 'SC2', text: 'SC2 看画面', how: '' }];
  const bare = renderConfirmPack({ issueRef: 'a/b#1', items, client: 'desktop', pack: null });
  assert.equal(bare.includes('打开对照页'), false);
  assert.equal(bare.includes('装上下面的测试包'), false);
  assert.ok(bare.includes('这一项没有测试包：请按上面的清单确认。'));
  assert.equal(bare.includes('请只看对照页和图'), false);
  const withPage = renderConfirmPack({ issueRef: 'a/b#1', items, client: 'phone', compares: [{ result: realResult, page: PAGE }] });
  assert.ok(withPage.includes('打开对照页'));
});

test('审查修复：演示站非 404 错误或返回的不是对照结果时按没有对照页处理，exit 0；目录形式 --page 不丢 real/', async () => {
  const { dir, files } = setup();
  const server = createServer((req, res) => {
    if (req.url.includes('/pr-502/')) { res.writeHead(502); res.end(); return; }
    if (req.url.includes('/pr-html/')) { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html>spa</html>'); return; }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const origin = `http://127.0.0.1:${server.address().port}`;
    for (const pr of ['pr-502', 'pr-html']) {
      const text = await main([...base(files), '--real', `${origin}/demos/x/y/${pr}/real/result.json`, '--client', 'phone']);
      assert.ok(text.includes(NO_PAGE_LINE), pr);
    }
    const res = run([...base(files), '--real', files.real, '--page', 'https://demo.example.invalid/demos/xindong/example/pr-88/real', '--client', 'phone']);
    assert.equal(res.status, 0, res.stderr);
    assert.ok(res.stdout.includes('(https://demo.example.invalid/demos/xindong/example/pr-88/real/img/assets.mock.png)'));
    assert.ok(res.stdout.includes('对照页：https://demo.example.invalid/demos/xindong/example/pr-88/real/（'));
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

import { closedPack } from '../scripts/confirm-pack.mjs';
import { hashObject } from '../../approve-exec/scripts/lib/common.mjs';

test('关单后同条汇总，按原验收记录定位图号并重开，未指定多图时不猜', () => {
  const images = [PAGE + '#a', PAGE + '#b'];
  const data = {
    issue: { state: 'closed', body: '## 整体验收\n- [x] SC1 看画面\n- [x] SC2 其他' },
    ref: 'example/project#7',
    latest: { result: '通过', number: 2, revision: 'v', comment: { body: '- SC1 通过：图组 ' + hashObject(images) } },
    result: { revision: 'v', sc: [{ id: 'SC1', visual: { images } }] },
  };
  const original = data.latest.comment.body;
  for (const body of [original + 'f', original + 'extra', original.replace('图组', '非图组')]) {
    data.latest.comment.body = body;
    assert.throws(() => closedPack(data), /没有已通过/);
  }
  data.latest.comment.body = original;
  const pack = closedPack(data);
  for (const image of images) assert.ok(pack.includes(image));
  assert.throws(() => closedPack({ ...data, reply: '退回' }), /图号/);
  assert.throws(() => closedPack({ ...data, reply: '退回 SC1-3' }), /图号/);
  const write = (method, path, patch) => {
    assert.equal(method, 'PATCH');
    assert.equal(path, 'repos/example/project/issues/7');
    assert.equal(patch.state, 'open');
    assert.match(patch.body, /\[ \] SC1.*\n- \[x\] SC2/);
    assert.match(patch.body, /退回.*SC1-2/);
    return patch;
  };
  assert.match(closedPack({ ...data, write, reply: '退回 SC1-2' }), /已重开/);
  images.pop();
  assert.throws(() => closedPack(data), /图组不符/);
});
