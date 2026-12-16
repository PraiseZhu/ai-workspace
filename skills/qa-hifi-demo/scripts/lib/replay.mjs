import { prefsSubsetEqual } from './schema.mjs';
import { ENV_SELECTOR, JUMP_SELECTORS, toEntryVerdict } from './flows.mjs';

export async function waitForQa(page, { adaptive = false } = {}) {
  await page.waitForFunction(() => typeof window.__qa === 'object' && typeof window.__qa.current === 'function', undefined, { timeout: 5000 });
  const result = await page.evaluate(async ({ adaptive }) => {
    const problems = [];
    const qa = window.__qa;
    for (const key of ['current', 'goto', 'prefs', 'scale']) {
      if (typeof qa[key] !== 'function') problems.push(`__qa.${key} must be function`);
    }
    if (adaptive) {
      // 门 F 用 verifier 侧 DOM 量几何,只需 resize 控制 API;metrics 降为可选调试(不作取证)
      if (typeof qa.resize !== 'function') problems.push('__qa.resize must be function');
    }
    let cur = null;
    try { cur = qa.current(); } catch (err) { problems.push(`__qa.current throws:${err.message}`); }
    try {
      const prefs = qa.prefs();
      for (const key of ['plat', 'region', 'os', 'mode', 'lang']) {
        if (typeof prefs?.[key] !== 'string') problems.push(`__qa.prefs().${key} must be string`);
      }
    } catch (err) { problems.push(`__qa.prefs throws:${err.message}`); }
    try {
      const scale = Number(qa.scale());
      if (!Number.isFinite(scale) || scale <= 0) problems.push('__qa.scale must return finite positive number');
    } catch (err) { problems.push(`__qa.scale throws:${err.message}`); }
    try {
      let rejected = false;
      try {
        const r = qa.goto('__qa_unknown_state__');
        if (r && typeof r.then === 'function') await r;
      } catch {
        rejected = true;
      }
      if (!rejected) problems.push('__qa.goto(unknown) must throw/reject');
      if (cur != null && qa.current() !== cur) problems.push('__qa.goto(unknown) changed current state');
    } catch (err) {
      problems.push(`__qa.goto unknown contract check failed:${err.message}`);
    }
    return problems;
  }, { adaptive });
  if (result.length) throw new Error(result.join('; '));
}

export async function freshLoad(page, base, options = {}) {
  await page.goto(base, { waitUntil: 'load' });
  if (options.clearStorage !== false) {
    await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
    await page.reload({ waitUntil: 'load' });
  }
  await waitForQa(page, options);
}

/* 门 G:流程里的每次点击/输入都不许落在「状态面板」上(含其子元素)——直跳不算走过。
   selector 文本的静态检查在 schema 里;这里查**实际命中的节点**。demo 代码不可信,所以检查一律
   不在页面主世界里跑(页面能改 elementFromPoint / closest / addEventListener、预占全局):
   ① 点之前:Playwright 侧(CDP,走浏览器内核)算元素盒子中心,用 DOM.getNodeForLocation 取那里
      最上层的节点,再到隔离世界里判它在不在状态面板里(挡「selector 选父节点、点击落在面板按钮上」);
   ② 点之后:隔离世界的探针(Page.addScriptToEvaluateOnNewDocument,早于任何页面脚本注册在
      window 捕获阶段)记下真实 pointerdown/mousedown/click 的 target 是否在状态面板里。
   隔离世界有自己的一套 JS 全局,页面脚本看不到、也改不了。 */
const JUMP_JOINED = JUMP_SELECTORS.join(',');
const GUARD_WORLD = '__qa_gate_g_guard';
const GUARD_SOURCE = `(() => {
  const jump = ${JSON.stringify(JUMP_JOINED)};
  const hits = [];
  const seen = new Set();
  for (const type of ['pointerdown', 'mousedown', 'click']) {
    window.addEventListener(type, (e) => {
      if (seen.has(e)) return;
      const t = e.target;
      const el = t instanceof Element ? t : (t && t.parentElement) || null;
      const j = el && el.closest(jump);
      if (j) { seen.add(e); hits.push(type + ' ' + j.outerHTML.slice(0, 120)); }
    }, true);
  }
  Object.defineProperty(window, '__qaGateGDrain', { value: () => hits.splice(0), writable: false, configurable: false, enumerable: false });
})();`;
const guards = new WeakMap();

/** 门 G 用:必须在 page 导航到 demo **之前**装好(探针要先于页面脚本)。同一 page 重复调用只装一次。 */
export async function installJumpGuard(page) {
  if (guards.has(page)) return guards.get(page);
  const cdp = await page.context().newCDPSession(page);
  const { frameTree } = await cdp.send('Page.getFrameTree');
  const mainFrameId = frameTree.frame.id;
  const guard = { cdp, ctxId: null };
  cdp.on('Runtime.executionContextCreated', ({ context }) => {
    if (context.name === GUARD_WORLD && context.auxData?.frameId === mainFrameId) guard.ctxId = context.id;
  });
  cdp.on('Runtime.executionContextDestroyed', ({ executionContextId }) => {
    if (executionContextId === guard.ctxId) guard.ctxId = null;
  });
  cdp.on('Runtime.executionContextsCleared', () => { guard.ctxId = null; });
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('DOM.enable');
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: GUARD_SOURCE, worldName: GUARD_WORLD });
  guards.set(page, guard);
  return guard;
}

async function guardContext(page) {
  const guard = guards.get(page);
  if (!guard) throw new Error('门 G 探针没装:replay(forbidJump)/assertSee 之前必须先 installJumpGuard(page),再加载 demo');
  for (let k = 0; k < 40 && guard.ctxId == null; k++) await new Promise((r) => setTimeout(r, 50));
  if (guard.ctxId == null) throw new Error('门 G 探针不在当前页面里(隔离世界没起来)——不放行');
  return guard;
}

/** 在隔离世界里跑一个函数(参数/返回值按值传),页面主世界的改写影响不到。 */
async function inGuardWorld(page, fn, args, objectId = null) {
  const guard = await guardContext(page);
  const target = objectId ? { objectId } : { executionContextId: guard.ctxId };
  const { result, exceptionDetails } = await guard.cdp.send('Runtime.callFunctionOn', {
    ...target,
    functionDeclaration: fn.toString(),
    arguments: args.map((value) => ({ value })),
    returnByValue: true,
  });
  if (exceptionDetails) throw new Error(`门 G 检查自身出错:${exceptionDetails.exception?.description ?? exceptionDetails.text}`);
  return result.value;
}

// 命中探针:在元素中心做真实命中测试(和真人点击落在同一处),在隔离世界里读出
//   - jump:点到的是不是状态面板(是就直接抛错,状态面板直跳不算走过)
//   - inFrame / isEnv / isButton / label:给「流程从真实入口开始」用(toEntryVerdict 判)
// 返回 null 表示没取到命中(元素不存在或没盒子),交给随后的 click/type 报错。
async function probeHit(page, sel, i, frameSel = '.frame') {
  const loc = page.locator(sel).first();
  if ((await loc.count()) === 0) return null; // 交给随后的 click/type 报「找不到」
  try { await loc.scrollIntoViewIfNeeded({ timeout: 4000 }); } catch { /* 交给随后的 click 报错 */ }
  const box = await loc.boundingBox();
  if (!box) return null; // 没盒子就点不了,交给随后的 click 报错
  const guard = await guardContext(page);
  const { backendNodeId } = await guard.cdp.send('DOM.getNodeForLocation', {
    x: Math.round(box.x + box.width / 2),
    y: Math.round(box.y + box.height / 2),
    includeUserAgentShadowDOM: false,
    ignorePointerEventsNone: false,
  });
  const { object } = await guard.cdp.send('DOM.resolveNode', { backendNodeId, executionContextId: guard.ctxId });
  try {
    const hit = await inGuardWorld(page, function (jump, frameSel, envSel) {
      const el = this instanceof Element ? this : this.parentElement;
      if (!el) return { jump: null, inFrame: false, isEnv: false, isButton: false, label: '' };
      const j = el.closest(jump);
      const ctl = el.closest('button,a[href],[role=button],[role=menuitem],[role=tab],[role=option],input,select,textarea,label,[data-qa-env],[data-qa-pref]') || el;
      const isButton = ctl.matches('button,a[href],[role=button],[role=menuitem],[role=tab],input[type=button],input[type=submit]');
      const raw = ctl.getAttribute('aria-label') || ctl.getAttribute('title') || ctl.getAttribute('placeholder')
        || (ctl.tagName === 'INPUT' ? ctl.value : ctl.innerText) || '';
      return {
        jump: j ? j.outerHTML.slice(0, 120) : null,
        inFrame: !!el.closest(frameSel),
        isEnv: !!el.closest(envSel),
        isButton,
        label: String(raw).replace(/\s+/g, ' ').trim().slice(0, 80),
      };
    }, [JUMP_JOINED, frameSel, ENV_SELECTOR], object.objectId);
    if (hit.jump) throw new Error(`via[${i}] 点到了状态面板(${hit.jump})——状态面板直跳不算走过`);
    return hit;
  } finally {
    await guard.cdp.send('Runtime.releaseObject', { objectId: object.objectId }).catch(() => {});
  }
}

/** 带「缺哪项 / 期望 / 实际」的门 G 错误:verify 把 qaHint 原样并进 report.json 的失败项。 */
export function gateHintError(message, qaHint) {
  const err = new Error(message);
  err.qaHint = qaHint;
  return err;
}

async function assertNoJumpEvent(page, i) {
  const hits = await inGuardWorld(page, function () { return window.__qaGateGDrain(); }, []);
  if (hits.length) throw new Error(`via[${i}] 的点击实际落在状态面板上(${hits[0]})——状态面板直跳不算走过`);
}

/**
 * 按 via 回放。forbidJump:每次点击先做命中测试,点到状态面板就失败。
 * entryCheck(门 G 用,需 forbidJump):{ frameSel, truthTexts, state:{ seenProduct }, where }
 *   每次点击都按 toEntryVerdict 判落点:点在产品画面外且不是顶栏环境开关、环境开关放进了产品画面、
 *   流程在产品画面里的第一步点的不是产品真值文案的按钮——抛带 qaHint 的错误。
 *   state 由调用方跨 entry.via 与流程 via 共用,所以「第一步」指整条流程在产品画面里的第一下。
 */
export async function replay(page, steps = [], { forbidJump = false, entryCheck = null } = {}) {
  if (!Array.isArray(steps)) throw new Error('via must be an array');
  if (forbidJump || entryCheck) await guardContext(page);
  for (const [i, step] of steps.entries()) {
    if (!step || typeof step !== 'object' || Array.isArray(step)) throw new Error(`via[${i}] must be object`);
    const kinds = ['click', 'type', 'waitMs', 'expect'].filter((k) => Object.hasOwn(step, k));
    if (kinds.length !== 1) throw new Error(`via[${i}] has invalid step shape`);
    const acts = Object.hasOwn(step, 'click') || Object.hasOwn(step, 'type');
    if ((forbidJump || entryCheck) && acts) {
      const sel = step.click ?? step.type?.sel;
      const hit = await probeHit(page, sel, i, entryCheck?.frameSel);
      if (entryCheck && hit) {
        const first = !hit.isEnv && !entryCheck.state.seenProduct;
        const verdict = toEntryVerdict(hit, { first, truthTexts: entryCheck.truthTexts, frameSel: entryCheck.frameSel });
        if (verdict) {
          const item = `${entryCheck.where} via[${i}] ${sel}`;
          throw gateHintError(`流程入口不对:${item}——期望:${verdict.expected};实际:${verdict.actual}`,
            { check: 'entry', item, expected: verdict.expected, actual: verdict.actual });
        }
        if (!hit.isEnv) entryCheck.state.seenProduct = true;
      }
    }
    if (Object.hasOwn(step, 'click')) await page.click(step.click, { timeout: 4000 });
    else if (Object.hasOwn(step, 'type')) {
      const { sel, text, delayMs = 60 } = step.type;
      await page.click(sel, { timeout: 4000 });
      await page.type(sel, text, { delay: delayMs });
    } else if (Object.hasOwn(step, 'waitMs')) await page.waitForTimeout(step.waitMs);
    else if (Object.hasOwn(step, 'expect')) {
      const cur = await page.evaluate(() => window.__qa.current());
      if (cur !== step.expect) throw new Error(`expect "${step.expect}", got "${cur}"`);
    }
    if ((forbidJump || entryCheck) && acts) await assertNoJumpEvent(page, i);
  }
}

/**
 * 形态清单里一种样子在它的状态页上真能看见:sel 可见,且在产品画面里。
 * 返回 null 合格,否则 { expected, actual }。在隔离世界里判,页面改写不了结果。
 */
export async function checkFormVisible(page, sel, frameSel = '.frame') {
  const r = await inGuardWorld(page, function (sel, frameSel) {
    let el;
    try { el = document.querySelector(sel); } catch (e) { return { bad: 'sel', msg: String(e.message || e) }; }
    if (!el) return { bad: 'missing' };
    const rect = el.getBoundingClientRect();
    let n = el; let hidden = rect.width === 0 || rect.height === 0;
    while (n && !hidden) {
      const cs = getComputedStyle(n);
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) hidden = true;
      n = n.parentElement;
    }
    if (hidden) return { bad: 'hidden' };
    if (!el.closest(frameSel)) return { bad: 'outside' };
    return null;
  }, [sel, frameSel]);
  if (!r) return null;
  const expected = `这种样子在它的状态页上看得见,并且画在产品画面(${frameSel})里`;
  if (r.bad === 'sel') return { expected, actual: `sel ${sel} 写错了:${r.msg}` };
  if (r.bad === 'missing') return { expected, actual: `状态页上找不到 ${sel}` };
  if (r.bad === 'hidden') return { expected, actual: `${sel} 在页面上但看不见(隐藏或透明)` };
  return { expected, actual: `${sel} 画在产品画面外` };
}

// 真实可点击性判定:Playwright 的 visible 不查 opacity,故这里额外走祖先链核 effective
// opacity>0 与 pointer-events!=none——挡 opacity:0 / pointer-events:none 的「假入口自证」
// (codex 复审 P0-2/P0-3:原 main-world 合成 click 无 actionability 校验,隐藏入口也能取证)。
async function firstActionable(page, selectors) {
  for (const selector of selectors) {
    const loc = page.locator(selector).first();
    if ((await loc.count()) === 0) continue;
    let visible = false;
    try {
      await loc.waitFor({ state: 'visible', timeout: 1500 });
      visible = true;
    } catch { visible = false; }
    if (!visible) continue;
    const renderable = await loc.evaluate((el) => {
      let n = el;
      while (n) {
        const s = getComputedStyle(n);
        if (parseFloat(s.opacity) === 0) return false;
        if (s.pointerEvents === 'none') return false;
        n = n.parentElement;
      }
      return true;
    });
    if (renderable) return loc;
  }
  return null;
}

export async function clickPref(page, key, value) {
  const candidates = [
    `[data-qa-pref="${key}:${value}"]`,
    `[data-pref="${key}:${value}"]`,
    `[data-pref-key="${key}"][data-pref-value="${value}"]`,
    `[data-key="${key}"][data-v="${value}"]`,
    `#seg${key[0].toUpperCase()}${key.slice(1)} [data-v="${value}"]`,
    `[data-v="${value}"]`,
    `[data-seg="${value}"]`,
  ];
  const loc = await firstActionable(page, candidates);
  if (!loc) throw new Error(`无法通过可交互 DOM 入口切换偏好 ${key}=${value}(缺入口/隐藏/opacity:0/pointer-events:none)`);
  // Playwright click 再次校验 actionability + hit-test(被遮挡则超时失败)
  await loc.click({ timeout: 4000 });
}

export async function applyCase(page, testCase) {
  if (Array.isArray(testCase.via)) await replay(page, testCase.via);
  else {
    const order = ['plat', 'region', 'os', 'mode', 'lang'];
    for (const key of order) {
      if (testCase.prefs?.[key] !== undefined) await clickPref(page, key, testCase.prefs[key]);
    }
  }
  const prefs = await page.evaluate(() => window.__qa.prefs());
  if (!prefsSubsetEqual(prefs, testCase.prefs)) {
    throw new Error(`case prefs mismatch expected ${JSON.stringify(testCase.prefs)}, got ${JSON.stringify(prefs)}`);
  }
  return prefs;
}

// verifier 侧直接量 DOM 几何(帧内相对坐标),不信 __qa.metrics 自报(codex 复审 P0-C)。
// 返回 { frame:{w,h}, probes:{ <id>:{x,y,w,h} } };元素缺失/无 box 时该 probe 记 null。
export async function measureAdaptive(page, frameSel, probes) {
  const frame = await page.locator(frameSel).first().boundingBox();
  if (!frame) throw new Error(`门F 量不到帧元素 ${frameSel} 的 boundingBox`);
  // r12:probes 的 key 是 spec 里作者可控的 probe id,同一形状 —— 用无原型对象
  const out = { frame: { w: frame.width, h: frame.height }, probes: Object.create(null) };
  for (const p of probes) {
    const loc = page.locator(p.sel).first();
    if ((await loc.count()) === 0) { out.probes[p.id] = null; continue; }
    const box = await loc.boundingBox();
    out.probes[p.id] = box
      ? { x: box.x - frame.x, y: box.y - frame.y, w: box.width, h: box.height }
      : null;
  }
  return out;
}

export async function reachTabState(page, state) {
  // tab 入口与状态项都必须是「reviewer 真能看见并点」的入口——走 Playwright actionability
  // + effective-opacity/pointer-events 校验,不接受合成 click(codex 复审 P0-2)。
  const tab = await firstActionable(page, ['[data-qa-state-tab]', '[data-state-tab]', '[data-tab="states"]', '[data-tab="状态补齐"]']);
  if (!tab) throw new Error('tab-only 状态缺少可交互的「状态补齐」tab DOM 入口(隐藏/opacity:0 不算)');
  await tab.click({ timeout: 4000 });
  const entry = await firstActionable(page, [`[data-qa-goto="${state.id}"]`, `[data-state-id="${state.id}"]`, `[data-goto="${state.id}"]`]);
  if (!entry) throw new Error(`「状态补齐」tab 缺少状态 "${state.id}" 的可交互 DOM 入口`);
  await entry.click({ timeout: 4000 });
  const cur = await page.evaluate(() => window.__qa.current());
  if (cur !== state.id) throw new Error(`tab 入口点击后 current="${cur}", expected "${state.id}"`);
}

/**
 * 门 G 的「看得见的结果」:元素在页面上真的可见(盒子非空、visibility 可见、祖先链 opacity>0)、
 * 不在状态面板里,文本包含 see.text、属性等于 see.attr。只看 DOM,不信 demo 的 __qa 自报;
 * 整段在隔离世界里跑,页面改写 closest/getAttribute 等也骗不过。see.sel 用标准 CSS 选择器。
 */
export async function assertSee(page, see) {
  const got = await inGuardWorld(page, function (sel, text, attr, jump) {
    let nodes;
    try { nodes = Array.from(document.querySelectorAll(sel)); } catch { return { bad: true }; }
    if (nodes.length === 0) return { none: true };
    const problems = [];
    for (const node of nodes) {
      const panel = node.closest(jump);
      if (panel) { problems.push(`在状态面板里(${panel.outerHTML.slice(0, 80)})——结果必须在产品界面上看得见`); continue; }
      const r = node.getBoundingClientRect();
      if (r.width === 0 || r.height === 0 || getComputedStyle(node).visibility !== 'visible') { problems.push('不可见'); continue; }
      let hidden = false;
      for (let cur = node; cur; cur = cur.parentElement) {
        if (parseFloat(getComputedStyle(cur).opacity) === 0) { hidden = true; break; }
      }
      if (hidden) { problems.push('opacity:0'); continue; }
      const t = node.textContent ?? '';
      if (text !== null && !t.includes(text)) { problems.push(`文本是 ${JSON.stringify(t.trim().slice(0, 60))}`); continue; }
      const bad = Object.entries(attr ?? {}).find(([name, want]) => node.getAttribute(name) !== want);
      if (bad) { problems.push(`${bad[0]}=${JSON.stringify(node.getAttribute(bad[0]))}`); continue; }
      return { ok: true };
    }
    return { problems };
  }, [see.sel, see.text ?? null, see.attr ?? null, JUMP_JOINED]);
  if (got.ok) return;
  if (got.bad) throw new Error(`看不到结果:${see.sel} 不是标准 CSS 选择器`);
  if (got.none) throw new Error(`看不到结果:${see.sel} 不存在`);
  const want = [see.text !== undefined ? `文本含 ${JSON.stringify(see.text)}` : '', see.attr ? `属性 ${JSON.stringify(see.attr)}` : ''].filter(Boolean).join('、');
  throw new Error(`看不到结果:${see.sel}${want ? `(期望 ${want})` : '(期望可见)'},实际 ${got.problems.join(' / ')}`);
}
