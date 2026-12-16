// flows.test.mjs — 流程清单(spec.flows)+ 门 G「流程走通」+ 大白话附贴块 + 总站地址。
//
// 验收例子:「筛选菜单记住选择」(issue 验收项 SC1 选中筛选项、SC2 关掉再打开选择还在)。
//   - demo 只演了「选中」、没实现「重开后还在」→ 门 G 红,点名 SC2 那条流程;
//   - 流程清单干脆漏写 SC2 → verify 在启动浏览器前就红(「流程清单漏了 SC2」);
//   - 走状态面板直跳到结果 → 红(直跳不算走过);
//   - demo 补上记住选择 → 全绿,附贴块按大白话列出两条流程。
// 前三条就是「撤掉就失败」:去掉门 G 或去掉 scope 覆盖检查,对应用例立刻变绿而断言失败。

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateSpec } from '../lib/schema.mjs';
import { isTruthLabel, parsePrDemosUrl, toChangeLines, toEntryVerdict, toFormGaps, toFormItems, toTruthTexts } from '../lib/flows.mjs';
import { markTrustedRun } from '../lib/gates.mjs';
import { renderPrBlock } from '../lib/pr-render.mjs';
import { FORMS, FORM_LINES, REOPEN_FLOW, SELECT_FLOW, baseSpec, writeDemo } from './_flows-fixture.mjs';
process.env.QA_HIFI_DEMO_HUB_HOST ??= 'pr-demos.demo.example.invalid';
process.env.QA_HIFI_DEPLOY_DOMAINS ??= 'legacy-demo.example.invalid,demo.example.invalid';


const MODULE_ROOT = process.env.QA_HIFI_MODULE_ROOT;
const NEEDS_PRODUCT_REPO = '需要产品仓提供 playwright:设 QA_HIFI_MODULE_ROOT 指向装了依赖的仓';
const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const VERIFY = join(ROOT, 'scripts/verify.mjs');
const PR_BLOCK = join(ROOT, 'scripts/pr-block.mjs');
const FLOWS_CLI = join(ROOT, 'scripts/flows.mjs');

function run(script, args, opts = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...(opts.env ?? {}) },
    timeout: opts.timeout ?? 120000,
  });
}

function reportOf(r) {
  try { return JSON.parse(r.stdout); } catch { return null; }
}

// ── 静态:spec 校验(不需要浏览器) ──

test('流程清单漏写 issue 里的一条(SC2)→ spec 校验点名漏项', () => {
  const problems = validateSpec(baseSpec([SELECT_FLOW]));
  assert.ok(problems.some((p) => p.includes('流程清单漏了 "SC2"')), problems.join('\n'));
  assert.deepEqual(validateSpec(baseSpec()), [], '两条都写了应无问题');
});

test('交互档不写流程清单 / 不写 scope → 拦', () => {
  const noFlows = baseSpec([]);
  assert.ok(validateSpec(noFlows).some((p) => p.includes('必须写流程清单')));
  const noScope = baseSpec();
  delete noScope.meta.scope;
  assert.ok(validateSpec(noScope).some((p) => p.includes('必须写 meta.scope')));
});

test('流程入口只能从状态面板到、或步骤点状态面板入口 → 直跳不算走过', () => {
  const tabEntry = baseSpec([{ ...SELECT_FLOW, entry: 'menu.done' }, REOPEN_FLOW]);
  assert.ok(validateSpec(tabEntry).some((p) => p.includes('只能从状态补齐 tab 到达')));
  const jumpStep = baseSpec([{ ...SELECT_FLOW, via: [{ click: '[data-qa-goto="menu.done"]' }] }, REOPEN_FLOW]);
  assert.ok(validateSpec(jumpStep).some((p) => p.includes('点的是状态面板入口')));
  const onlyExpect = baseSpec([{ ...SELECT_FLOW, via: [{ expect: 'list' }] }, REOPEN_FLOW]);
  assert.ok(validateSpec(onlyExpect).some((p) => p.includes('至少要有一步 click/type')));
});

test('流程来源超出本 PR 范围、缺看得见的结果 → 拦', () => {
  const outOfScope = baseSpec([SELECT_FLOW, { ...REOPEN_FLOW, from: ['SC2', 'SC9'] }]);
  assert.ok(validateSpec(outOfScope).some((p) => p.includes('"SC9" 不在 meta.scope 里')));
  const { see, ...noSee } = REOPEN_FLOW;
  void see;
  assert.ok(validateSpec(baseSpec([SELECT_FLOW, noSee])).some((p) => p.includes('看得见的结果')));
});

test('旧 demo(没写档位和流程)不受影响;档位只认 style / interaction', () => {
  const legacy = baseSpec();
  delete legacy.flows;
  delete legacy.meta.tier;
  delete legacy.meta.scope;
  assert.deepEqual(validateSpec(legacy), []);
  const bad = baseSpec();
  bad.meta.tier = 'none';
  assert.ok(validateSpec(bad).some((p) => p.includes('meta.tier 只允许')));
});

test('PR 正文「用户能看到的变化」与附贴块同源', () => {
  assert.deepEqual(toChangeLines(baseSpec()), [
    '1. 筛选菜单可以选「已完成」，选中项打勾（SC1）',
    '2. 筛选菜单记住选择：关掉再打开，选择还在（SC2）',
  ]);
  const dir = writeDemo({ remember: true });
  const r = run(FLOWS_CLI, ['--demo', dir]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), ['### 用户能看到的变化', '', ...toChangeLines(baseSpec())].join('\n'));
  const broken = writeDemo({ remember: true, spec: baseSpec([SELECT_FLOW]) });
  const rb = run(FLOWS_CLI, ['--demo', broken]);
  assert.equal(rb.status, 2);
  assert.match(rb.stderr, /流程清单漏了 "SC2"/);
});

test('附贴块大白话在前:体验地址 + 演示了哪几条流程,技术检查收进折叠区', () => {
  const report = {
    ok: true, toolVersion: 'x', generatedAt: 'now', coverage: { cases: [{ id: 'c1', prefs: {} }] },
    gateA: { pass: true }, gateB: { pass: true, passed: 1, total: 1 },
    gateC: { pass: true, checks: [{ id: 'no-clip' }] }, gateD: { pass: true, total: 0 },
    gateF: { pass: true, total: 0 }, gateX: { pass: true, total: 0 },
    gateG: { pass: true, total: 2, passed: 2, caseCount: 1, formCount: 0, failures: [], flows: [
      { id: 'select-filter', from: ['SC1'], change: SELECT_FLOW.change },
      { id: 'remember-after-reopen', from: ['SC2'], change: REOPEN_FLOW.change },
    ] },
  };
  const url = 'https://pr-demos.demo.example.invalid/#/PraiseZhu/demo/pr-7';
  const lines = renderPrBlock({ spec: baseSpec(), trustedVerify: markTrustedRun('verify', report), url }).split('\n');
  const text = lines.filter((l) => l.trim());
  assert.equal(text[0], '### 可交互 QA demo（代替沙盒试用）');
  assert.equal(text[1], '> HTML 模拟，非实机截图');
  assert.equal(text[2], `**[👉 点这里体验](${url})**（内网，本 PR 自己的 demo 页）`);
  assert.match(text[3], /^\*\*演示了这几条流程\*\*/);
  assert.equal(text[4], '1. 筛选菜单可以选「已完成」，选中项打勾（SC1）');
  assert.equal(text[5], '2. 筛选菜单记住选择：关掉再打开，选择还在（SC2）');
  assert.match(text[6], /^<details><summary>技术检查结果/);
  const body = lines.join('\n');
  const details = body.slice(body.indexOf('<details>'), body.indexOf('</details>'));
  assert.match(details, /\| 验收门 \| 结论 \|/, '门表必须在折叠区里');
  assert.match(details, /流程走通（2 条流程 × 1 个用例组合/);
});

test('总站地址:只认本 PR 自己的 demo 页,首页不算', () => {
  assert.deepEqual(parsePrDemosUrl('https://pr-demos.demo.example.invalid/#/makecindy/cindy/pr-7826'),
    { home: false, owner: 'makecindy', repo: 'cindy', slug: 'makecindy/cindy', draft: false, pr: 7826 });
  assert.deepEqual(parsePrDemosUrl('https://pr-demos.demo.example.invalid/#/makecindy/cindy/draft-a1b2c3'),
    { home: false, owner: 'makecindy', repo: 'cindy', slug: 'makecindy/cindy', draft: true, draftId: 'a1b2c3' });
  assert.deepEqual(parsePrDemosUrl('https://pr-demos.demo.example.invalid/'), { home: true });
  assert.equal(parsePrDemosUrl('https://other.demo.example.invalid/#/a/b/pr-1'), null);
  const r = run(PR_BLOCK, ['--demo', join(tmpdir(), 'qa-hifi-no-such-demo'), '--url', 'https://pr-demos.demo.example.invalid/']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /总站首页/);
});

test('pr-block --require-deployed:总站 PR 页交给 pr-demos check 判定,草稿地址不能定稿', (t) => {
  if (!MODULE_ROOT) return t.skip(NEEDS_PRODUCT_REPO);
  const dir = writeDemo({ remember: true });
  const v = run(VERIFY, ['--demo', dir]);
  assert.equal(v.status, 0, v.stdout + v.stderr);
  // 假的 pr-demos 命令:记下参数,按 FAKE_EXIT 退出
  const bin = join(dir, '..', `fake-pr-demos-${Date.now()}.mjs`);
  writeFileSync(bin, "import { appendFileSync } from 'node:fs';\n"
    + "appendFileSync(process.env.FAKE_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');\n"
    + "console.log('check output'); process.exit(Number(process.env.FAKE_EXIT));\n");
  const log = `${bin}.log`;
  const url = 'https://pr-demos.demo.example.invalid/#/PraiseZhu/demo/pr-7';
  const env = (code) => ({ PR_DEMOS_BIN: bin, FAKE_LOG: log, FAKE_EXIT: String(code) });
  const ok = run(PR_BLOCK, ['--demo', dir, '--require-deployed', '--url', url], { env: env(0) });
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /点这里体验\]\(https:\/\/pr-demos\.demo\.example\.invalid\/#\/PraiseZhu\/demo\/pr-7\)/);
  const bad = run(PR_BLOCK, ['--demo', dir, '--require-deployed', '--url', url], { env: env(3) });
  assert.equal(bad.status, 2);
  assert.match(bad.stdout + bad.stderr, /pr-demos check PraiseZhu\/demo 7 未通过/);
  const calls = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(calls, [['check', 'PraiseZhu/demo', '7'], ['check', 'PraiseZhu/demo', '7']]);
  const other = run(PR_BLOCK, ['--demo', dir, '--require-deployed', '--url', url.replace('pr-7', 'pr-8')], { env: env(0) });
  assert.equal(other.status, 2);
  assert.match(other.stdout + other.stderr, /spec\.meta\.pr=7 与 demo 页地址里的 pr-8 不是同一个 PR/);
  const draft = run(PR_BLOCK, ['--demo', dir, '--require-deployed', '--url', url.replace('pr-7', 'draft-abc')], { env: env(0) });
  assert.equal(draft.status, 2);
  assert.match(draft.stdout + draft.stderr, /草稿地址/);
});

// ── 动态:门 G 在浏览器里重放 ──

test('门 G:demo 只演了「选中」、没做「重开后还在」→ 红并点名 SC2 那条', (t) => {
  if (!MODULE_ROOT) return t.skip(NEEDS_PRODUCT_REPO);
  const dir = writeDemo({ remember: false });
  const r = run(VERIFY, ['--demo', dir]);
  const rep = reportOf(r);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.ok(rep?.gateG, r.stdout + r.stderr);
  assert.equal(rep.gateG.pass, false);
  assert.equal(rep.gateG.passed, 1 + FORMS.length, '「选中」那条和形态清单四种样子应该都过');
  assert.deepEqual(rep.gateG.failures.map((f) => f.flow), ['remember-after-reopen']);
  assert.match(rep.gateG.failures[0].error, /看不到结果.*aria-checked/);
  // 其他门都绿:红只来自漏演
  for (const k of ['gateA', 'gateB', 'gateC', 'gateD', 'gateF', 'gateX']) assert.equal(rep[k].pass, true, `${k} 应为绿`);
});

test('门 G:补上「记住选择」→ 两条流程全走通,verify 绿', (t) => {
  if (!MODULE_ROOT) return t.skip(NEEDS_PRODUCT_REPO);
  const dir = writeDemo({ remember: true });
  const r = run(VERIFY, ['--demo', dir]);
  const rep = reportOf(r);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(rep.gateG.pass, true);
  // 2 条流程 × 1 个 case + 形态清单 4 种样子
  assert.equal(rep.gateG.passed, 2 + 4);
  assert.equal(rep.gateG.total, 2 + 4);
  assert.deepEqual(rep.gateG.formGaps, []);
});

test('门 G:清单漏写 SC2 → verify 在开浏览器前就红', (t) => {
  if (!MODULE_ROOT) return t.skip(NEEDS_PRODUCT_REPO);
  const dir = writeDemo({ remember: true, spec: baseSpec([SELECT_FLOW]) });
  const r = run(VERIFY, ['--demo', dir]);
  assert.equal(r.status, 2);
  assert.match(r.stdout + r.stderr, /流程清单漏了 \\?"SC2\\?"/);
});

test('门 G:换个写法点到状态面板入口(selector 看不出来)→ 实际命中元素被拦', (t) => {
  if (!MODULE_ROOT) return t.skip(NEEDS_PRODUCT_REPO);
  const sneaky = { ...SELECT_FLOW, via: [{ click: '.jump' }] };
  const dir = writeDemo({ remember: true, spec: baseSpec([sneaky, REOPEN_FLOW]) });
  const r = run(VERIFY, ['--demo', dir]);
  const rep = reportOf(r);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.deepEqual(rep.gateG.failures.map((f) => f.flow), ['select-filter']);
  assert.match(rep.gateG.failures[0].error, /状态面板直跳不算走过/);
});

test('门 G:selector 选状态面板按钮的父节点、点击落在按钮上 → 按实际命中节点拦下', (t) => {
  if (!MODULE_ROOT) return t.skip(NEEDS_PRODUCT_REPO);
  // .goto-wrap 自己不带任何状态面板标记,静态检查看不出来;点它的中心就点在 data-qa-goto 按钮上
  const viaWrapper = { ...SELECT_FLOW, via: [{ click: '.goto-wrap' }, { expect: 'menu.done' }] };
  assert.deepEqual(validateSpec(baseSpec([viaWrapper, REOPEN_FLOW])).filter((p) => p.includes('状态面板')), [], '前提:静态层看不出');
  const dir = writeDemo({ remember: true, spec: baseSpec([viaWrapper, REOPEN_FLOW]) });
  const r = run(VERIFY, ['--demo', dir]);
  const rep = reportOf(r);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.deepEqual(rep.gateG.failures.map((f) => f.flow), ['select-filter']);
  assert.match(rep.gateG.failures[0].error, /状态面板直跳不算走过/);
});

test('门 G:看得见的结果指向状态面板里的可见元素 → 不算结果', (t) => {
  if (!MODULE_ROOT) return t.skip(NEEDS_PRODUCT_REPO);
  // .jump 是状态面板按钮里的文字,一直可见;selector 文本看不出它在面板里
  const panelSee = { ...SELECT_FLOW, see: { sel: '.jump', text: '已完成' } };
  assert.deepEqual(validateSpec(baseSpec([panelSee, REOPEN_FLOW])), [], '前提:静态层看不出');
  const dir = writeDemo({ remember: true, spec: baseSpec([panelSee, REOPEN_FLOW]) });
  const r = run(VERIFY, ['--demo', dir]);
  const rep = reportOf(r);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.deepEqual(rep.gateG.failures.map((f) => f.flow), ['select-filter']);
  assert.match(rep.gateG.failures[0].error, /在状态面板里/);
});

// demo 代码不可信:页面脚本先跑,想办法让门 G 的探针失明。检查不在页面主世界里跑,这些都骗不过。
const VIA_WRAPPER = { ...SELECT_FLOW, via: [{ click: '.goto-wrap' }, { expect: 'menu.done' }] };
function assertJumpCaught(r) {
  const rep = reportOf(r);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.deepEqual(rep.gateG.failures.map((f) => f.flow), ['select-filter']);
  assert.match(rep.gateG.failures[0].error, /状态面板直跳不算走过/);
}

test('门 G:demo 预设探针对象、改掉 elementFromPoint → 照样拦下状态面板直跳', (t) => {
  if (!MODULE_ROOT) return t.skip(NEEDS_PRODUCT_REPO);
  const evade = `window.__qaJumpProbe = { splice: () => [] };
    document.elementFromPoint = () => document.body;
    Document.prototype.elementFromPoint = () => document.body;`;
  const dir = writeDemo({ remember: true, evade, spec: baseSpec([VIA_WRAPPER, REOPEN_FLOW]) });
  assertJumpCaught(run(VERIFY, ['--demo', dir]));
});

test('门 G:demo 吞掉 window 上的点击监听、改掉 closest → 照样拦下状态面板直跳', (t) => {
  if (!MODULE_ROOT) return t.skip(NEEDS_PRODUCT_REPO);
  const evade = `const add = EventTarget.prototype.addEventListener;
    EventTarget.prototype.addEventListener = function (type, fn, opt) { if (this === window) return; return add.call(this, type, fn, opt); };
    const closest = Element.prototype.closest;
    Element.prototype.closest = function (sel) { return String(sel).includes('data-qa-goto') ? null : closest.call(this, sel); };
    document.elementFromPoint = () => document.body;`;
  const dir = writeDemo({ remember: true, evade, spec: baseSpec([VIA_WRAPPER, REOPEN_FLOW]) });
  assertJumpCaught(run(VERIFY, ['--demo', dir]));
});

test('门 G:demo 改掉 closest,结果元素在状态面板里照样不算结果', (t) => {
  if (!MODULE_ROOT) return t.skip(NEEDS_PRODUCT_REPO);
  const evade = `const closest = Element.prototype.closest;
    Element.prototype.closest = function (sel) { return String(sel).includes('data-qa-goto') ? null : closest.call(this, sel); };`;
  const panelSee = { ...SELECT_FLOW, see: { sel: '.jump', text: '已完成' } };
  const dir = writeDemo({ remember: true, evade, spec: baseSpec([panelSee, REOPEN_FLOW]) });
  const r = run(VERIFY, ['--demo', dir]);
  const rep = reportOf(r);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.deepEqual(rep.gateG.failures.map((f) => f.flow), ['select-filter']);
  assert.match(rep.gateG.failures[0].error, /在状态面板里/);
});

test('门 G:单独跑 --gate G 不崩,两条流程照常重放', (t) => {
  if (!MODULE_ROOT) return t.skip(NEEDS_PRODUCT_REPO);
  const dir = writeDemo({ remember: true });
  const r = run(VERIFY, ['--demo', dir, '--gate', 'G']);
  const rep = reportOf(r);
  assert.ok(rep && !rep.error, r.stdout + r.stderr);
  assert.equal(rep.partial, true);
  assert.equal(rep.gateG.pass, true, JSON.stringify(rep.gateG));
  assert.equal(rep.gateG.passed, 2 + FORMS.length);
  assert.equal(r.status, 0, r.stdout + r.stderr);
});
