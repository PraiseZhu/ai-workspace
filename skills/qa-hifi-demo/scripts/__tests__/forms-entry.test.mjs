// forms-entry.test.mjs — 门 G 的两项「做全了没有」自检:
//   1. 形态清单(meta.forms + forms):issue「界面与交互预期」里每个部件的每种样子都要有页面演到;
//   2. 真实入口:流程从产品画面里的真实入口开始,环境条件只放画面外顶栏,不点 demo 自加的测试按钮。
// 漏了就在终端打「门 G 提示」、在 report.json 的 gateG.failures 写 { item, expected, actual }。
//
// 反证(撤掉就红):
//   - 撤掉 verify.mjs 门 G 里的形态清单检查 → 「漏一种样子」「sel 看不见」两条浏览器用例变绿,断言失败;
//   - 撤掉 replay 的 entryCheck → 「测试按钮」「画面外入口」「环境开关进画面」三条变绿,断言失败;
//   - 撤掉 toTruthTexts 的样式分组跳过 → 「只有样式真值点筛选」「短文案真值里没有的测试按钮」两条变红;
//   - 撤掉短文案收集(恢复「至少 2 个字、含非数字字符」)→ 「点 + / 100%」「短文案真值里没有的测试按钮」两条变红;
//   - 撤掉 verify 记的 caseCount/formCount 或 pr-render 门 G 行的拆分 → 「附贴块组合数」三种输入变红;
//   - 纯函数用例的期望值都是手算的,改坏 toFormItems / toFormGaps / toTruthTexts / toEntryVerdict 任一处即红。

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateSpec } from '../lib/schema.mjs';
import { markTrustedRun } from '../lib/gates.mjs';
import { renderPrBlock } from '../lib/pr-render.mjs';
import { isTruthLabel, toEntryVerdict, toFormGaps, toFormItems, toTruthTexts } from '../lib/flows.mjs';
import { FORMS, FORM_LINES, REOPEN_FLOW, SELECT_FLOW, baseSpec, writeDemo } from './_flows-fixture.mjs';

const MODULE_ROOT = process.env.QA_HIFI_MODULE_ROOT;
const NEEDS_PRODUCT_REPO = '需要产品仓提供 playwright:设 QA_HIFI_MODULE_ROOT 指向装了依赖的仓';
const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const VERIFY = join(ROOT, 'scripts/verify.mjs');

function verify(dir) {
  const r = spawnSync(process.execPath, [VERIFY, '--demo', dir], { encoding: 'utf8', env: process.env, timeout: 120000 });
  let rep = null;
  try { rep = JSON.parse(r.stdout); } catch { /* 留给断言报 */ }
  return { r, rep, out: r.stdout + r.stderr };
}

// ── 纯函数:期望值手算 ──

test('toFormItems:按第一个冒号拆部件,按 / 拆样子;全角半角冒号都认', () => {
  assert.deepEqual(toFormItems(['保存按钮：可点 / 禁用 / 保存中', '提示条:出现']), [
    { line: '保存按钮：可点 / 禁用 / 保存中', part: '保存按钮', look: '可点' },
    { line: '保存按钮：可点 / 禁用 / 保存中', part: '保存按钮', look: '禁用' },
    { line: '保存按钮：可点 / 禁用 / 保存中', part: '保存按钮', look: '保存中' },
    { line: '提示条:出现', part: '提示条', look: '出现' },
  ]);
  assert.deepEqual(toFormItems(['没有冒号', '部件：']), [
    { line: '没有冒号', part: '', look: '' },
    { line: '部件：', part: '部件', look: '' },
  ]);
});

test('toFormGaps:交互档没写形态清单 → 一项「形态清单」;样式档不要求', () => {
  const noForms = baseSpec(undefined, { forms: [], formLines: [] });
  delete noForms.meta.forms;
  const gaps = toFormGaps(noForms);
  assert.equal(gaps.length, 1);
  assert.equal(gaps[0].item, '形态清单');
  assert.equal(gaps[0].actual, '没写 meta.forms');
  noForms.meta.tier = 'style';
  assert.deepEqual(toFormGaps(noForms), []);
});

test('toFormGaps:漏一种样子、对到没声明的状态 → 逐项点名', () => {
  assert.deepEqual(toFormGaps(baseSpec()), [], '前提:例子 demo 的形态清单是齐的');
  const missing = baseSpec(undefined, { forms: FORMS.filter((f) => f.look !== '已选') });
  assert.deepEqual(toFormGaps(missing).map((g) => [g.item, g.actual]), [['已完成选项：已选', 'forms 里没有这种样子,demo 没演到']]);
  const badState = baseSpec(undefined, { forms: FORMS.map((f) => (f.look === '展开' ? { ...f, state: 'menu.gone' } : f)) });
  assert.deepEqual(toFormGaps(badState).map((g) => [g.item, g.actual]), [['筛选菜单：展开', 'state "menu.gone" 没有声明']]);
  const badLine = baseSpec(undefined, { formLines: [...FORM_LINES, '只有部件名'] });
  assert.deepEqual(toFormGaps(badLine).map((g) => g.item), ['只有部件名']);
});

test('toTruthTexts:只收 value 下的文案,短文案也收;样式分组和 bindings 指到的叶子跳过;provenance 不算', () => {
  const p = { source: 'src/a.ts', locator: 'x', hash: 'sha256:abc' };
  const truth = {
    copy: { save: { value: '保存', provenance: p }, list: { value: ['撤销', '重做'], provenance: p } },
    toolbar: { plus: { value: '+', provenance: p }, zoom: { value: ' 100% ', provenance: p } },
    themeVars: { surface: { light: { value: '#ffffff', provenance: p } } },
    colors: { border: { value: '1px solid #e5e5e5', provenance: p } },
    geometry: { radius: { value: '8px', provenance: p } },
    panel: { bg: { value: '#fafafa', provenance: p } },
  };
  assert.deepEqual(toTruthTexts(truth, { bindings: [{ sel: '.p', prop: 'background-color', truth: 'panel.bg' }] }).sort(),
    ['+', '100%', '保存', '撤销', '重做'].sort());
  assert.deepEqual(toTruthTexts({ themeVars: truth.themeVars, colors: truth.colors }), [], '只有样式真值 → 一条文案都没有');
});

test('isTruthLabel:相等或互相包含且短的不少于长的一半才算', () => {
  const t = ['新建画布', '保存'];
  assert.equal(isTruthLabel('新建画布', t), true);
  assert.equal(isTruthLabel(' 新建 画布 ', t), true, '空白不计');
  assert.equal(isTruthLabel('保存 ⌘S', t), true, '「保存」2 字 /「保存⌘s」4 字,刚好一半');
  assert.equal(isTruthLabel('测试：保存后刷新页面', t), false, '2 字 / 10 字,蹭不上');
  assert.equal(isTruthLabel('打开菜单', t), false);
});

test('toEntryVerdict:画面外、环境开关进画面、第一步点测试按钮 → 各给期望和实际', () => {
  const truthTexts = ['筛选', '已完成'];
  const opt = { truthTexts, frameSel: '.frame' };
  assert.equal(toEntryVerdict({ inFrame: true, isEnv: false, isButton: true, label: '筛选' }, { ...opt, first: true }), null);
  assert.equal(toEntryVerdict({ inFrame: false, isEnv: true, isButton: true, label: '新版' }, { ...opt, first: true }), null, '顶栏环境开关合格');
  assert.equal(toEntryVerdict({ inFrame: true, isEnv: false, isButton: true, label: '测试按钮' }, { ...opt, first: false }), null, '第二步起不查文案');
  assert.equal(toEntryVerdict({ inFrame: true, isEnv: false, isButton: false, label: '画布空白处' }, { ...opt, first: true }), null, '点的不是按钮不查文案');
  assert.equal(toEntryVerdict({ inFrame: true, isEnv: false, isButton: true, label: '测试按钮' }, { ...opt, first: true, truthTexts: [] }), null, '没提取文案真值时不猜');

  const outside = toEntryVerdict({ inFrame: false, isEnv: false, isButton: true, label: '筛选' }, { ...opt, first: true });
  assert.equal(outside.actual, '点在产品画面外的 「筛选」,它不是产品界面,也没标 data-qa-env');
  const envIn = toEntryVerdict({ inFrame: true, isEnv: true, isButton: true, label: '新版' }, opt);
  assert.equal(envIn.actual, '环境开关 「新版」 放在了产品画面里');
  const bench = toEntryVerdict({ inFrame: true, isEnv: false, isButton: true, label: '测试：直接打开菜单' }, { ...opt, first: true });
  assert.equal(bench.actual, '第一步点的是 「测试：直接打开菜单」,这段文案不在 truth.json 里,像是 demo 自己加的测试按钮');
  assert.match(bench.expected, /产品里真实的入口/);
});

test('schema:meta.forms / forms 只查形状', () => {
  assert.deepEqual(validateSpec(baseSpec()), []);
  const bad = baseSpec(undefined, { forms: [{ part: '筛选菜单', look: '', state: 'list', extra: 1 }], formLines: ['ok：a', 3] });
  const problems = validateSpec(bad);
  assert.ok(problems.includes('meta.forms 必须是 string 数组:抄 issue「界面与交互预期」的形态清单,一行一个「部件：样子1 / 样子2」'), problems.join('\n'));
  assert.ok(problems.includes('forms[0].look 必须是非空 string'), problems.join('\n'));
  assert.ok(problems.includes('forms[0].extra 不是支持的字段(part/look/state/sel)'), problems.join('\n'));
});

// ── 浏览器:门 G 真跑 verify.mjs ──

function assertHint(rep, out, { check, item, actual }) {
  const f = rep.gateG.failures.find((x) => x.check === check && x.item === item);
  assert.ok(f, `report.json 里应有 ${check} 提示「${item}」:\n${JSON.stringify(rep.gateG.failures, null, 2)}`);
  assert.ok(f.expected, '要写期望');
  assert.match(f.actual, actual);
  assert.match(out, new RegExp(`门 G 提示:.*缺「${item.replace(/[[\]().*+?^$|\\]/g, '\\$&')}」.*期望:.*实际:`));
  return f;
}

test('门 G:形态清单漏一种样子 → report.json 和终端都点名「已完成选项：已选」', (t) => {
  if (!MODULE_ROOT) return t.skip(NEEDS_PRODUCT_REPO);
  const spec = baseSpec(undefined, { forms: FORMS.filter((f) => f.look !== '已选') });
  const { r, rep, out } = verify(writeDemo({ remember: true, spec }));
  assert.equal(r.status, 2, out);
  assert.equal(rep.gateG.pass, false);
  assertHint(rep, out, { check: 'form', item: '已完成选项：已选', actual: /没演到/ });
  assert.equal(rep.gateG.failures.length, 1, '两条流程本身都走通');
});

test('门 G:形态清单的 sel 在状态页上看不见 → 点名并说实际看不见', (t) => {
  if (!MODULE_ROOT) return t.skip(NEEDS_PRODUCT_REPO);
  // 「收起」对到 list 页,却拿展开后才出现的菜单当证据
  const spec = baseSpec(undefined, { forms: FORMS.map((f) => (f.look === '收起' ? { ...f, sel: '#menu' } : f)) });
  const { r, rep, out } = verify(writeDemo({ remember: true, spec }));
  assert.equal(r.status, 2, out);
  assertHint(rep, out, { check: 'form', item: '筛选菜单：收起', actual: /看不见/ });
});

test('门 G:交互档没写形态清单 → 提示「形态清单」', (t) => {
  if (!MODULE_ROOT) return t.skip(NEEDS_PRODUCT_REPO);
  const spec = baseSpec(undefined, { forms: [], formLines: [] });
  delete spec.meta.forms;
  delete spec.forms;
  const { r, rep, out } = verify(writeDemo({ remember: true, spec }));
  assert.equal(r.status, 2, out);
  assertHint(rep, out, { check: 'form', item: '形态清单', actual: /没写 meta\.forms/ });
});

const benchFlow = { ...SELECT_FLOW, via: [{ click: '#bench-open' }, { expect: 'menu.open' }, { click: '[data-opt=done]' }] };

test('门 G:流程从画面里 demo 自加的测试按钮开始 → 提示入口不是产品真值', (t) => {
  if (!MODULE_ROOT) return t.skip(NEEDS_PRODUCT_REPO);
  const { r, rep, out } = verify(writeDemo({ remember: true, extras: ['bench'], spec: baseSpec([benchFlow, REOPEN_FLOW]) }));
  assert.equal(r.status, 2, out);
  const f = assertHint(rep, out, { check: 'entry', item: '流程 select-filter via[0] #bench-open', actual: /不在 truth\.json 里.*测试按钮/ });
  assert.equal(f.flow, 'select-filter');
  assert.deepEqual(rep.gateG.failures.map((x) => x.flow), ['select-filter'], '从真实入口开始的那条照常走通');
});

test('门 G:流程点在产品画面外的按钮(文案是真值也不行)→ 提示点在画面外', (t) => {
  if (!MODULE_ROOT) return t.skip(NEEDS_PRODUCT_REPO);
  const outsideFlow = { ...benchFlow, via: [{ click: '#outside-open' }, ...benchFlow.via.slice(1)] };
  const { r, rep, out } = verify(writeDemo({ remember: true, extras: ['outside'], spec: baseSpec([outsideFlow, REOPEN_FLOW]) }));
  assert.equal(r.status, 2, out);
  assertHint(rep, out, { check: 'entry', item: '流程 select-filter via[0] #outside-open', actual: /点在产品画面外/ });
});

const envFlow = { ...SELECT_FLOW, via: [{ click: '#env-v2' }, ...SELECT_FLOW.via] };

test('门 G:环境开关放在画面外顶栏(data-qa-env)→ 合格,随后第一下点真实入口', (t) => {
  if (!MODULE_ROOT) return t.skip(NEEDS_PRODUCT_REPO);
  const { r, rep, out } = verify(writeDemo({ remember: true, extras: ['envTop'], spec: baseSpec([envFlow, REOPEN_FLOW]) }));
  assert.equal(r.status, 0, out);
  assert.equal(rep.gateG.pass, true);
  assert.doesNotMatch(out, /门 G 提示/);
});

test('门 G:环境开关放进产品画面 → 提示环境条件要放顶栏', (t) => {
  if (!MODULE_ROOT) return t.skip(NEEDS_PRODUCT_REPO);
  const { r, rep, out } = verify(writeDemo({ remember: true, extras: ['envInFrame'], spec: baseSpec([envFlow, REOPEN_FLOW]) }));
  assert.equal(r.status, 2, out);
  const f = assertHint(rep, out, { check: 'entry', item: '流程 select-filter via[0] #env-v2', actual: /放在了产品画面里/ });
  assert.match(f.expected, /画面\(\.frame\)外的顶栏/);
});

// ── 真实入口:truth.json 只有样式值 / 有短文案 ──

const styleLeaves = (leaf) => ({
  themeVars: { surface: { light: leaf('#ffffff', 'surface.light') } },
  colors: { border: leaf('1px solid #e5e5e5', 'border') },
});
const plusFlow = { ...SELECT_FLOW, via: [{ click: '#plus-open' }, ...SELECT_FLOW.via.slice(1)] };
const zoomFlow = { ...REOPEN_FLOW, via: [{ click: '#zoom-open' }, ...REOPEN_FLOW.via.slice(1)] };
const entryHints = (rep) => rep.gateG.failures.filter((x) => x.check === 'entry');

test('门 G:truth.json 只有样式真值时第一步点「筛选」不报(没提取到文案就不猜)', (t) => {
  if (!MODULE_ROOT) return t.skip(NEEDS_PRODUCT_REPO);
  const { r, rep, out } = verify(writeDemo({ remember: true, truthOf: styleLeaves }));
  assert.deepEqual(entryHints(rep), [], out);
  assert.equal(r.status, 0, out);
});

test('门 G:truth.json 里有「+」「100%」时,第一步点它们不报', (t) => {
  if (!MODULE_ROOT) return t.skip(NEEDS_PRODUCT_REPO);
  const truthOf = (leaf) => ({ copy: { filter: leaf('筛选', 'filter'), plus: leaf('+', 'plus'), zoom: leaf('100%', 'zoom') } });
  const { r, rep, out } = verify(writeDemo({ remember: true, extras: ['short'], truthOf, spec: baseSpec([plusFlow, zoomFlow]) }));
  assert.deepEqual(entryHints(rep), [], out);
  assert.equal(r.status, 0, out);
});

test('门 G:truth.json 只有短文案和样式值时,不在真值里的测试按钮仍然报,「+」照常放过', (t) => {
  if (!MODULE_ROOT) return t.skip(NEEDS_PRODUCT_REPO);
  const truthOf = (leaf) => ({ ...styleLeaves(leaf), copy: { plus: leaf('+', 'plus'), zoom: leaf('100%', 'zoom') } });
  const flows = [benchFlow, { ...REOPEN_FLOW, via: [{ click: '#plus-open' }, ...REOPEN_FLOW.via.slice(1)] }];
  const { r, rep, out } = verify(writeDemo({ remember: true, extras: ['bench', 'short'], truthOf, spec: baseSpec(flows) }));
  assert.equal(r.status, 2, out);
  assertHint(rep, out, { check: 'entry', item: '流程 select-filter via[0] #bench-open', actual: /不在 truth\.json 里.*测试按钮/ });
  assert.deepEqual(entryHints(rep).map((x) => x.flow), ['select-filter'], '「+」在真值里,不该被报');
});

// ── 附贴块:门 G 行直接吃 verify 的产物 ──

function gateGRows(rep, spec) {
  const block = renderPrBlock({ spec, trustedVerify: markTrustedRun('verify', rep) });
  return block.split('\n').filter((l) => /^\| (流程走通|形态演全)/.test(l));
}
const FLOW_ROW = '| 流程走通（2 条流程 × 1 个用例组合，从正常入口逐步点到并看到结果；状态面板直跳不算） | ✅ |';

test('附贴块组合数:2 条流程、1 个用例、4 种样子 → 流程行写 2 × 1,形态单独一行写 4', (t) => {
  if (!MODULE_ROOT) return t.skip(NEEDS_PRODUCT_REPO);
  const spec = baseSpec();
  const { r, rep, out } = verify(writeDemo({ remember: true, spec }));
  assert.equal(r.status, 0, out);
  assert.deepEqual(gateGRows(rep, spec), [FLOW_ROW, '| 形态演全（4 种样子，每种都对到一个状态页并在页上看得见） | ✅ |']);
});

test('附贴块组合数:3 种样子 → 流程行仍是 2 × 1,不出小数', (t) => {
  if (!MODULE_ROOT) return t.skip(NEEDS_PRODUCT_REPO);
  const spec = baseSpec(undefined, { formLines: ['筛选菜单：收起 / 展开', '已完成选项：已选'], forms: FORMS.filter((f) => f.look !== '未选') });
  const { r, rep, out } = verify(writeDemo({ remember: true, spec }));
  assert.equal(r.status, 0, out);
  assert.deepEqual(gateGRows(rep, spec), [FLOW_ROW, '| 形态演全（3 种样子，每种都对到一个状态页并在页上看得见） | ✅ |']);
});

test('附贴块组合数:只改样式、0 条流程、2 种样子 → 不做除法,流程行写未写清单', (t) => {
  if (!MODULE_ROOT) return t.skip(NEEDS_PRODUCT_REPO);
  const spec = baseSpec([], { formLines: ['筛选菜单：收起 / 展开'], forms: FORMS.filter((f) => f.part === '筛选菜单') });
  spec.meta.tier = 'style';
  delete spec.meta.scope;
  const { r, rep, out } = verify(writeDemo({ remember: true, spec }));
  assert.equal(r.status, 0, out);
  assert.deepEqual(gateGRows(rep, spec), [
    '| 流程走通 | ⚠️ 未写流程清单（只改样式的 PR 可以不写） |',
    '| 形态演全（2 种样子，每种都对到一个状态页并在页上看得见） | ✅ |',
  ]);
});
