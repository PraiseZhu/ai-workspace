// _flows-fixture.mjs — 「筛选菜单记住选择」例子 demo(非 .test.mjs,不被测试 glob 收)。
// flows.test.mjs 与手工演示(跑一遍完整 qa 流程)共用这一份,两边看到的是同一个 demo。

import { copyFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashFile, safeJsonForScript, stableJson } from '../lib/fs-utils.mjs';
import { templateExtractor } from './_extractor-template.mjs';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

// ── 例子:筛选菜单 ──
export const SELECT_FLOW = {
  id: 'select-filter',
  from: 'SC1',
  change: '筛选菜单可以选「已完成」，选中项打勾',
  entry: 'list',
  via: [{ click: '#filter-btn' }, { expect: 'menu.open' }, { click: '[data-opt=done]' }, { expect: 'menu.open' }],
  see: { sel: '[data-opt=done]', attr: { 'aria-checked': 'true' } },
};
export const REOPEN_FLOW = {
  id: 'remember-after-reopen',
  from: 'SC2',
  change: '筛选菜单记住选择：关掉再打开，选择还在',
  entry: 'list',
  via: [
    { click: '#filter-btn' }, { expect: 'menu.open' },
    { click: '[data-opt=done]' },
    { click: '#menu-close' }, { expect: 'list' },
    { click: '#filter-btn' }, { expect: 'menu.open' },
  ],
  see: { sel: '[data-opt=done]', attr: { 'aria-checked': 'true' } },
};

// 形态清单:issue「界面与交互预期」里每个部件的每种样子,forms 把每种样子对到一个状态页
export const FORM_LINES = ['筛选菜单：收起 / 展开', '已完成选项：未选 / 已选'];
export const FORMS = [
  { part: '筛选菜单', look: '收起', state: 'list', sel: '#filter-btn' },
  { part: '筛选菜单', look: '展开', state: 'menu.open', sel: '#menu' },
  { part: '已完成选项', look: '未选', state: 'menu.open', sel: '[data-opt=done][aria-checked=false]' },
  { part: '已完成选项', look: '已选', state: 'menu.done', sel: '[data-opt=done][aria-checked=true]' },
];

export function baseSpec(flows = [SELECT_FLOW, REOPEN_FLOW], { forms = FORMS, formLines = FORM_LINES } = {}) {
  return {
    meta: { name: 'filter-remember', pr: 7, tier: 'interaction', scope: ['SC1', 'SC2'], forms: formLines, summary: { what: '筛选菜单记住选择', how: '选择存 localStorage', accept: '门 G 重放两条流程' } },
    matrix: { platforms: ['desk'], regions: ['cn'], systems: ['ios'], themes: ['light'], langs: ['zh-CN'] },
    states: [
      { id: 'list', via: [{ expect: 'list' }] },
      { id: 'menu.open', via: [{ click: '#filter-btn' }, { expect: 'menu.open' }] },
      { id: 'menu.done', via: null, tab: '状态补齐', note: '「已完成」选中态的快照,供人对照样式' },
    ],
    verify: {
      cases: [{ id: 'desk-cn-light', prefs: { plat: 'desk', region: 'cn', os: 'ios', mode: 'light', lang: 'zh-CN' }, via: [{ expect: 'list' }] }],
      noClip: ['.box'],
    },
    bindings: [],
    flows,
    forms,
  };
}

/** remember=false:每次打开菜单都把选择重置成「全部」(漏实现「重开后还在」)。
    evade:一段在 demo 其他脚本之前执行的页面脚本——模拟不可信 demo 想关掉门 G 的检查。
    extras:往页面里加的部件,模拟几种入口写法:
      bench       产品画面里一颗 demo 自己加的测试按钮「测试：直接打开菜单」(文案不在 truth.json)
      outside     产品画面外一颗「筛选」按钮(文案是真值,但不在产品画面里,也没标 data-qa-env)
      envTop      画面外顶栏的环境开关「新版」(data-qa-env)
      envInFrame  同一个环境开关放进了产品画面里
      short       产品画面里两颗短文案入口「+」「100%」,点了都打开菜单 */
function demoHtml(truth, { remember, evade = '', extras = [] }) {
  const has = (k) => extras.includes(k);
  return `<!doctype html><html><head><style>
    .box{width:120px;white-space:nowrap} #menu[hidden]{display:none} #frame{width:200px;height:100px}
  </style>${evade ? `<script>${evade}</script>` : ''}</head><body>
  <script id="qa-truth" type="application/json">${safeJsonForScript(truth)}</script>
  <button data-qa-pref="plat:desk">desk</button><button data-qa-pref="region:cn">cn</button>
  <button data-qa-pref="os:ios">ios</button><button data-qa-pref="mode:light">light</button><button data-qa-pref="lang:zh-CN">zh</button>
  ${has('envTop') ? '<div class="qa-env-bar"><button id="env-v2" data-qa-env="version:v2">新版</button></div>' : ''}
  ${has('outside') ? '<button id="outside-open">筛选</button>' : ''}
  <div id="frame" class="frame">
    ${has('bench') ? '<button id="bench-open">测试：直接打开菜单</button>' : ''}
    ${has('envInFrame') ? '<button id="env-v2" data-qa-env="version:v2">新版</button>' : ''}
    ${has('short') ? '<button id="plus-open">+</button><button id="zoom-open">100%</button>' : ''}
    <div class="box">任务列表</div>
    <button id="filter-btn">筛选</button>
    <div id="menu" hidden>
      <button data-opt="all" aria-checked="true">全部</button>
      <button data-opt="done" aria-checked="false">已完成</button>
      <button id="menu-close">关闭</button>
    </div>
  </div>
  <div class="panel"><button data-qa-state-tab>状态补齐</button>
    <div class="goto-wrap" style="display:inline-block"><button data-qa-goto="menu.done"><span class="jump">已完成(快照)</span></button></div></div>
  <script>
  const REMEMBER=${remember ? 'true' : 'false'};
  const S={step:'list',sel:'all'};
  const menu=document.querySelector('#menu');
  function paint(){
    menu.hidden = S.step==='list';
    for(const b of menu.querySelectorAll('[data-opt]')) b.setAttribute('aria-checked', String(b.dataset.opt===S.sel));
  }
  document.querySelector('#filter-btn').onclick=()=>{ if(!REMEMBER) S.sel='all'; S.step='menu.open'; paint(); };
  for(const b of menu.querySelectorAll('[data-opt]')) b.onclick=()=>{ S.sel=b.dataset.opt; paint(); };
  document.querySelector('#menu-close').onclick=()=>{ S.step='list'; paint(); };
  for(const id of ['#bench-open','#outside-open','#plus-open','#zoom-open']){ const b=document.querySelector(id); if(b) b.onclick=()=>{ S.step='menu.open'; paint(); }; }
  { const b=document.querySelector('#env-v2'); if(b) b.onclick=()=>{ b.setAttribute('aria-pressed','true'); }; }
  function go(id){
    if(id==='list'){ S.step='list'; }
    else if(id==='menu.open'){ S.step='menu.open'; }
    else if(id==='menu.done'){ S.step='menu.done'; S.sel='done'; }
    else throw new Error('unknown state '+id);
    paint();
  }
  document.querySelector('[data-qa-goto="menu.done"]').onclick=()=>go('menu.done');
  window.__qa={
    current:()=>S.step,
    goto:go,
    prefs:()=>({plat:'desk',region:'cn',os:'ios',mode:'light',lang:'zh-CN'}),
    scale:()=>1,
  };
  paint();
  </script></body></html>`;
}

/** truthOf(leaf):换一份 truth.json(默认是筛选菜单的五条文案);leaf(value, locator) 造带 provenance 的叶子。 */
export function writeDemo({ remember, evade = '', extras = [], spec = baseSpec(), truthOf = null, dir = mkdtempSync(join(tmpdir(), 'qa-hifi-flows-')) }) {
  const source = join(dir, 'source.txt');
  writeFileSync(source, 'source-v1');
  const leaf = (value, locator) => ({ value, provenance: { source: 'source.txt', locator, hash: hashFile(source) } });
  // 入口文案也从「产品源码」提取:门 G 判第一步点的是不是产品真实入口,认的就是这些真值
  const truth = truthOf ? truthOf(leaf) : { copy: { title: leaf('任务列表', 'title'), filter: leaf('筛选', 'filter'), all: leaf('全部', 'all'), done: leaf('已完成', 'done'), close: leaf('关闭', 'close') } };
  writeFileSync(join(dir, 'truth.json'), stableJson(truth));
  writeFileSync(join(dir, 'spec.json'), JSON.stringify(spec, null, 2));
  writeFileSync(join(dir, 'index.html'), demoHtml(truth, { remember, evade, extras }));
  writeFileSync(join(dir, 'extract.mjs'), templateExtractor(truth));
  copyFileSync(join(ROOT, 'scripts/lib/extract-helpers.mjs'), join(dir, 'extract-helpers.mjs'));
  return dir;
}

