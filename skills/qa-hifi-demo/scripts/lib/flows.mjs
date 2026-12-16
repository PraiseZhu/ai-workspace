// flows.mjs — 「流程清单」的共用小件。
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
//
// 流程清单 = spec.flows:本 PR 改到的每一条用户看得见的变化 → 一串从正常入口开始的操作
// → 一个看得见的结果。同一份清单有三个用途,必须同源:
//   1. verify 门 G 逐条重放(从正常入口用真实点击/输入走到,再在 DOM 上看到结果);
//   2. PR 正文「用户能看到的变化」(scripts/flows.mjs 打印);
//   3. PR 附贴块「演示了这几条流程」(pr-render.mjs)。
// 这样 PR 写的和 demo 演的是同一份东西,不会一边多一边少。

/** 界面证据档位。不涉及界面的 PR 不做 demo,所以这里只有两档。 */
export const UI_TIERS = Object.freeze(['style', 'interaction']);

/** 「状态面板直跳」入口:流程里点到这些就不算从正常入口走过(和 replay.reachTabState 认的是同一批)。 */
export const JUMP_SELECTORS = Object.freeze([
  '[data-qa-state-tab]',
  '[data-state-tab]',
  '[data-tab="states"]',
  '[data-tab="状态补齐"]',
  '[data-qa-goto]',
  '[data-state-id]',
  '[data-goto]',
  // 状态面板容器本身(标准 qa-chrome 的 .qa-tabpanel;手写 demo 可标 data-qa-state-panel)
  '.qa-tabpanel',
  '[data-qa-state-panel]',
]);

const JUMP_ATTR_RE = /data-(qa-state-tab|state-tab|qa-goto|state-id|goto|qa-state-panel)\b|data-tab\s*=\s*["']?(states|状态补齐)|\.qa-tabpanel\b/;

/** selector 文本本身就指向状态面板入口(静态可判的直跳)。 */
export function isJumpSelector(sel) {
  return typeof sel === 'string' && JUMP_ATTR_RE.test(sel);
}

/** flow.from 统一成数组。 */
export function toFromList(from) {
  if (Array.isArray(from)) return from;
  return typeof from === 'string' ? [from] : [];
}

/** 清单里给人看的那部分(id / 来源 / 变化),供渲染用。 */
export function toFlowSummaries(spec) {
  const flows = Array.isArray(spec?.flows) ? spec.flows : [];
  return flows.map((f) => ({ id: f.id, from: toFromList(f.from), change: f.change }));
}

/** 「用户能看到的变化」markdown 列表:PR 正文与附贴块共用这一份。 */
export function toChangeLines(spec) {
  return toFlowSummaries(spec).map((f, i) => `${i + 1}. ${f.change}（${f.from.join('、')}）`);
}

/**
 * 解析总站里「本 PR 自己的 demo 页」地址(格式由 PraiseZhu/pr-demos 定):
 *   https://<demo-site-host>/#/<owner>/<repo>/pr-<号>
 *   https://<demo-site-host>/#/<owner>/<repo>/draft-<短串>   (还没开 PR 时的草稿)
 * 不是总站返回 null;是总站但不是某个 PR / 草稿的页面返回 { home: true }(首页不能当本 PR 的证据)。
 */
function loadLocalValues() {
  const p = process.env.AI_WORKSPACE_LOCAL_VALUES || join(homedir(), ".config", "ai-workspace", "local-values.json");
  try {
    const parsed = JSON.parse(readFileSync(p, "utf8"));
    if (parsed && typeof parsed === "object") return parsed;
  } catch {}
  return {};
}
export function getDemoHubHost() {
  return String(process.env.QA_HIFI_DEMO_HUB_HOST || loadLocalValues().internal_hosts?.demo_site_host || '').trim();
}
export function parsePrDemosUrl(raw, { hubHost = getDemoHubHost() } = {}) {
  let u;
  try { u = new URL(raw); } catch { return null; }
  if (!hubHost || u.hostname !== hubHost) return null;
  const m = /^#\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/(?:pr-(\d+)|draft-([A-Za-z0-9_-]+))\/?$/.exec(u.hash);
  if (!m) return { home: true };
  const base = { home: false, owner: m[1], repo: m[2], slug: `${m[1]}/${m[2]}` };
  return m[3] !== undefined ? { ...base, draft: false, pr: Number(m[3]) } : { ...base, draft: true, draftId: m[4] };
}

// ── 形态清单(meta.forms + forms)与「流程从真实入口开始」 ──
//
// 形态清单 = issue「界面与交互预期」里每个部件要出现的每种样子,一行一个部件:
//   「保存按钮：可点 / 禁用 / 保存中」
// spec 里原样抄进 meta.forms,再用 forms[] 把每种样子对到一个状态页({part, look, state, sel?})。
// 门 G 逐项对照:漏了哪种样子、对到的状态没声明、sel 在那一页看不到,都写成「缺哪项 / 期望 / 实际」。

/** 画面外顶栏里的环境开关(版本、开关、冷启动、面板宽度等)。工具区的偏好按钮同属环境条件。 */
export const ENV_SELECTOR = '[data-qa-env],[data-qa-pref]';

const FORM_SPLIT_RE = /[：:]/;

/** 「部件：样子1 / 样子2」→ [{ line, part, look }]。没有冒号或样子为空的行返回 part/look 为空串,交给 schema 报错。 */
export function toFormItems(lines) {
  const items = [];
  for (const line of Array.isArray(lines) ? lines : []) {
    if (typeof line !== 'string') continue;
    const at = line.search(FORM_SPLIT_RE);
    if (at < 0) { items.push({ line, part: '', look: '' }); continue; }
    const part = line.slice(0, at).trim();
    const looks = line.slice(at + 1).split('/').map((x) => x.trim()).filter(Boolean);
    if (looks.length === 0) items.push({ line, part, look: '' });
    for (const look of looks) items.push({ line, part, look });
  }
  return items;
}

/**
 * 形态清单漏项:返回 [{ item, expected, actual }],空数组表示齐了。
 * 只看 spec 本身(不开浏览器);sel 在页面上看不看得到由门 G 在浏览器里再查。
 */
export function toFormGaps(spec) {
  const meta = spec && typeof spec.meta === 'object' && spec.meta ? spec.meta : {};
  const lines = Array.isArray(meta.forms) ? meta.forms : [];
  const forms = Array.isArray(spec?.forms) ? spec.forms : [];
  const stateIds = new Set((Array.isArray(spec?.states) ? spec.states : []).map((s) => s?.id));
  if (lines.length === 0) {
    if (meta.tier !== 'interaction') return [];
    return [{
      item: '形态清单',
      expected: '交互档在 meta.forms 里抄 issue「界面与交互预期」的形态清单(一行一个「部件：样子1 / 样子2」),再用 forms[] 把每种样子对到一个状态页',
      actual: '没写 meta.forms',
    }];
  }
  const gaps = [];
  for (const { line, part, look } of toFormItems(lines)) {
    if (!part || !look) {
      gaps.push({ item: line, expected: '写成「部件：样子1 / 样子2」', actual: `这一行拆不出部件和样子:${JSON.stringify(line)}` });
      continue;
    }
    const item = `${part}：${look}`;
    const hit = forms.filter((f) => f && f.part === part && f.look === look);
    if (hit.length === 0) {
      gaps.push({ item, expected: `forms 里有一项 {part:"${part}", look:"${look}", state:<状态 id>},demo 里有这种样子的页面`, actual: 'forms 里没有这种样子,demo 没演到' });
      continue;
    }
    for (const f of hit) {
      if (!stateIds.has(f.state))
        gaps.push({ item, expected: 'state 指向 states 里声明过的状态页', actual: `state ${JSON.stringify(f.state ?? null)} 没有声明` });
    }
  }
  return gaps;
}

/* 样式类真值:按 truth.json 已有结构认,不扫值的长相。
   - 顶层分组 themeVars(主题桥色表)、colors、geometry、typography、assets——spec.schema.md 约定的样式分组;
   - spec.bindings[].truth 指到的叶子(门 D 拿它对 computed style,本来就是样式值)。 */
const STYLE_GROUPS = new Set(['themeVars', 'colors', 'geometry', 'typography', 'assets']);

/**
 * truth.json 里的文案真值:真实入口的按钮文案应来自这里。
 * 只收 value 下的字符串(去首尾空白后非空),「+」「100%」这类短文案也收;
 * 样式类真值(见 STYLE_GROUPS 与 bindings)整支跳过,不然 #ffffff、1px solid #e5e5e5 会被当成文案。
 */
export function toTruthTexts(truth, { bindings = [] } = {}) {
  const boundPaths = new Set((Array.isArray(bindings) ? bindings : []).map((b) => b?.truth).filter((p) => typeof p === 'string'));
  const out = new Set();
  const collect = (v) => {
    if (typeof v === 'string') {
      const t = v.replace(/\s+/g, ' ').trim();
      if (t) out.add(t);
    } else if (Array.isArray(v)) v.forEach(collect);
    else if (v && typeof v === 'object') Object.values(v).forEach(collect);
  };
  const walk = (node, path) => {
    if (!node || typeof node !== 'object') return;
    if (path.length === 1 && STYLE_GROUPS.has(path[0])) return;
    if (boundPaths.has(path.join('.'))) return;
    if (Array.isArray(node)) { node.forEach((n, i) => walk(n, [...path, String(i)])); return; }
    if (Object.hasOwn(node, 'value') && Object.hasOwn(node, 'provenance')) { collect(node.value); return; }
    for (const [k, v] of Object.entries(node)) walk(v, [...path, k]);
  };
  walk(truth, []);
  return [...out];
}

const squash = (s) => String(s).replace(/\s+/g, '').toLowerCase();

/** 按钮文案是否是产品真值:相等,或一方包含另一方且短的那个至少有长的一半长(挡「冷启动 320ms」蹭到「ms」)。 */
export function isTruthLabel(label, truthTexts) {
  const a = squash(label);
  if (!a) return true;
  return truthTexts.some((t) => {
    const b = squash(t);
    if (!b) return false;
    if (a === b) return true;
    const [short, long] = a.length <= b.length ? [a, b] : [b, a];
    return long.includes(short) && short.length * 2 >= long.length;
  });
}

/**
 * 流程里一次真实点击落点的判定。hit 来自 replay 的命中探针:
 *   { inFrame, isEnv, isButton, label }
 * first:这是不是这条流程在产品画面里的第一步(环境开关不算)。
 * 返回 null 表示合格,否则 { expected, actual }。
 */
export function toEntryVerdict(hit, { first = false, truthTexts = [], frameSel = '.frame' } = {}) {
  if (!hit) return null;
  const label = hit.label ? `「${hit.label}」` : '(无文案)';
  if (hit.isEnv) {
    if (!hit.inFrame) return null;
    return {
      expected: `环境条件(版本、开关、冷启动、面板宽度等)放在产品画面(${frameSel})外的顶栏`,
      actual: `环境开关 ${label} 放在了产品画面里`,
    };
  }
  if (!hit.inFrame) {
    return {
      expected: `点产品画面(${frameSel})里的真实部件;环境条件放画面外顶栏并标 data-qa-env`,
      actual: `点在产品画面外的 ${label},它不是产品界面,也没标 data-qa-env`,
    };
  }
  if (first && hit.isButton && hit.label && truthTexts.length > 0 && !isTruthLabel(hit.label, truthTexts)) {
    return {
      expected: '第一步点产品里真实的入口(按钮文案从产品源码提取进 truth.json)',
      actual: `第一步点的是 ${label},这段文案不在 truth.json 里,像是 demo 自己加的测试按钮`,
    };
  }
  return null;
}
