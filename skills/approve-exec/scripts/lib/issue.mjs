// @ts-check
import { normalizeExecKind, videoType } from './exec-kind.mjs';

export const CHILD_ANCHORS = ['## 目标', '## 范围', '## 不做', '## 依赖', '## 验收标准'];
export const LAYER_LEVEL = Object.freeze({
  static: 'type-check-only',
  unit: 'unit-test-verified',
  contract: 'unit-test-verified',
  'browser-fixture': 'live-ui-verified',
});
export const MANUAL_LAYERS = Object.freeze(['github-live', 'cindy-mac', 'cindy-windows', 'cindy-linux', 'paid']);
const REGRESSION_MARK_RE = /(?<![「“`])（回归）(?![」”`])/;

/** 与 check-pr 共用的回归单判据，只认 issue 标题和验收项正文中的独立标记。 */
export function isRegressionIssue({ title = '', sc = [], manual = [] } = {}) {
  return [title, ...(Array.isArray(sc) ? sc : []).map((item) => item?.text), ...(Array.isArray(manual) ? manual : []).map((item) => item?.text)]
    .some((text) => REGRESSION_MARK_RE.test(text ?? ''));
}

export class PlanError extends Error {
  constructor(message) {
    super(message);
    this.code = 'PLAN';
  }
}
const reject = (msg) => { throw new PlanError(msg); };

// helpers

const REF_RE = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#(\d+)$/;
const URL_RE = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/issues\/(\d+)\/?$/;

export function parseIssueRef(raw) {
  const s = String(raw ?? '').trim();
  const m = REF_RE.exec(s) ?? URL_RE.exec(s);
  if (!m) reject(`issue 引用必须是 owner/repo#号 或 issue 链接（当前: ${raw}）`);
  const repo = `${m[1]}/${m[2]}`;
  const number = Number(m[3]);
  return { repo, number, ref: `${repo}#${number}` };
}

/** 解析 BUILD 修复要求，保留每条 SC 的问题和证据，拒绝整条消息中的坏行。 */
export function parseRepairRequest(message) {
  const lines = String(message ?? '').trimEnd().split(/\r?\n/);
  const header = /^总 issue 修复要求 (\S+) · 第 ([1-9]\d*) 次$/.exec(lines[0]);
  const malformed = (line, reason) => reject(`修复要求第 ${line} 行：${reason}`);
  if (!header || !REF_RE.test(header[1])) malformed(1, '应为「总 issue 修复要求 owner/repo#号 · 第 n 次」');
  const root = parseIssueRef(header[1]);
  const round = Number(header[2]);
  if (!Number.isSafeInteger(round) || !Number.isSafeInteger(root.number) || root.number < 1) malformed(1, 'issue 号和轮次必须是正整数');
  if (lines.length < 2) malformed(2, '缺 SC 问题和证据');
  const seen = new Set();
  const sc = lines.slice(1).map((line, index) => {
    const match = /^- (SC[1-9]\d*)：(.+?)；证据：(.+)$/.exec(line);
    if (!match || !match[2].trim() || !match[3].trim()) malformed(index + 2, '应为「- SC<n>：问题；证据：证据」');
    const [, id, problem, evidence] = match;
    if (seen.has(id)) malformed(index + 2, `${id} 重复`);
    seen.add(id);
    return { id, problem, evidence };
  });
  return { root: root.ref, round, sc };
}

/** 在原始正文上只勾指定的验收项。先找齐全部编号，再交出可写入的正文。 */
export function markScBody(body, ids, ref) {
  const wanted = new Set(ids);
  const found = new Set();
  const marked = [];
  const lines = body.split('\n');
  const visible = body.replace(/<!--[\s\S]*?(?:-->|$)/g, (comment) => comment.replace(/[^\r\n]/g, ' ')).split('\n');
  let inAcceptance = false;
  let fence = null;
  for (const [index, rawLine] of visible.entries()) {
    const line = rawLine.replace(/\r$/, '');
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1].startsWith(fence) && !marker[2].trim()) fence = null;
      continue;
    }
    if (marker) {
      fence = marker[1];
      continue;
    }
    if (/^ {0,3}#{1,2}(?:[ \t]|$)/.test(line)) {
      inAcceptance = /^ {0,3}##[ \t]+验收标准/.test(line);
    }
    if (!inAcceptance) continue;
    const match = /^([ \t]*[-*][ \t]+\[)([ xX])\][ \t]*(?:\*\*)?(SC\d+)\b/.exec(line);
    if (!match || !wanted.has(match[3])) continue;
    const [, prefix, check, id] = match;
    if (found.has(id)) reject(`${ref} 验收标准里 ${id} 重复`);
    found.add(id);
    if (check !== ' ') continue;
    lines[index] = lines[index].slice(0, prefix.length) + 'x' + lines[index].slice(prefix.length + 1);
    marked.push(id);
  }
  const missing = ids.filter((id) => !found.has(id));
  if (missing.length) reject(`${ref} 验收标准没有 ${missing.join('、')} 的勾选项`);
  return { body: lines.join('\n'), marked };
}

function cleanBody(body) {
  return String(body ?? '').replace(/\r\n/g, '\n').replace(/<!--[\s\S]*?-->/g, '');
}

/** 按二级标题切段；代码块内的 `## ` 不算标题。返回 [{heading, lines}]，首个标题之前的内容 heading=''. */
export function splitSections(body) {
  const sections = [{ heading: '', lines: [] }];
  let inFence = false;
  for (const line of cleanBody(body).split('\n')) {
    if (/^\s*```/.test(line)) inFence = !inFence;
    if (!inFence && line.startsWith('## ')) {
      sections.push({ heading: line.slice(3).trim(), lines: [] });
      continue;
    }
    sections.at(-1).lines.push(line);
  }
  return sections;
}

export const CHOICE_HINT = '你可自行决定的事项，先看已有做法。遇到会改变用户体验、兼容性、可靠性或维护负担的选择，在现有草稿写选择、影响和实际考虑过的备选，未试注明。只汇报关键项。';

// 保留行边界，避免注释把两段文字拼成标记。围栏内的标题和示例一起忽略。
export function hasChoiceScope(body) {
  if (typeof body !== 'string') return false;
  let fence = null;
  let comment = false;
  const visible = body.split(/\r?\n/).filter(line => {
    if (fence) {
      if (fence.test(line)) fence = null;
      return false;
    }
    const marker = !comment && line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (marker) {
      fence = new RegExp('^ {0,3}' + marker[1][0] + '{' + marker[1].length + ',}\\s*$');
      return false;
    }
    if (!comment && !line.includes('<!--')) return true;
    for (const token of line.matchAll(/<!--|-->/g)) comment = token[0] === '<!--';
    return false;
  });
  const refs = splitSections(visible.join('\n')).filter(s => s.heading === '参考');
  return refs.length === 1 && refs[0].lines.some(line =>
    /^取舍范围〔[a-z][a-z0-9-]{0,31}〕[ \t]+\S.*$/.test(line));
}

export function sectionText(sections, prefix) {
  const hit = sections.find((s) => s.heading.startsWith(prefix));
  return hit ? hit.lines.join('\n').trim() : null;
}

const SC_ANY_RE = /^\s*[-*]\s*(\[[ xX]\])?\s*(\*\*)?SC[0-9]+\b/m;

export function assertChildTemplate(body, ref) {
  const text = cleanBody(body);
  for (const anchor of CHILD_ANCHORS) {
    if (!text.split('\n').some((l) => l.startsWith(anchor))) {
      reject(`${ref} 没按 task-issue-child.md 写：缺「${anchor}」段。先补齐 issue（「开 issue」）再批准执行`);
    }
  }
  if (!SC_ANY_RE.test(text)) reject(`${ref} 的验收标准没有 SC<n> 编号项。先补齐 issue 再批准执行`);
}

const SC_LINE_RE = /^\s*[-*]\s*(?:\[[ xX]\]\s*)?(?:\*\*)?(SC\d+)\b(?:\*\*)?\s*(.*)$/;
const KNOWN_LAYERS = [...Object.keys(LAYER_LEVEL), ...MANUAL_LAYERS];

/** 验收标准段 → { sc: 合并前可验证的项, manual: 合并前拿不到证据的项 }。 */
export function toScList(text, ref) {
  const sc = [];
  const manual = [];
  const seen = new Set();
  for (const line of String(text ?? '').split('\n')) {
    const m = SC_LINE_RE.exec(line);
    if (!m) continue;
    const [, id, rest] = m;
    if (seen.has(id)) reject(`${ref} 验收标准里 ${id} 重复`);
    seen.add(id);
    const lm = /验证[：:]\s*([A-Za-z][A-Za-z0-9-]*)/.exec(rest);
    if (!lm) reject(`${ref} ${id} 缺「验证：<层>」：${line.trim()}`);
    const layer = lm[1];
    if (!KNOWN_LAYERS.includes(layer)) {
      reject(`${ref} ${id} 的验证层「${layer}」不认识（只认 ${KNOWN_LAYERS.join(' / ')}）：${line.trim()}`);
    }
    const textOut = `${id} ${rest}`.trim();
    if (MANUAL_LAYERS.includes(layer)) manual.push({ id, text: textOut, layer });
    else sc.push({ id, text: textOut, min_level: LAYER_LEVEL[layer] });
  }
  if (seen.size === 0) reject(`${ref} 的验收标准没有 SC<n> 编号项`);
  return { sc, manual };
}

/** `a/{b,c}.mjs` → ['a/b.mjs', 'a/c.mjs']。 */
export function expandBraces(pattern) {
  const m = /\{([^{}]*)\}/.exec(pattern);
  if (!m) return [pattern];
  const head = pattern.slice(0, m.index);
  const tail = pattern.slice(m.index + m[0].length);
  return m[1].split(',').flatMap((alt) => expandBraces(head + alt.trim() + tail));
}

// 说明文字里的反引号词只有带 `/` 或 `*` 才算路径；不按扩展名猜，`v1.0rc1`、`1.2.3` 这类版本号不会混进来。
// 根目录文件（`Makefile`、`archive.7z`）写在冒号前那一格，或整行只列文件。
const isPathLike = (t) => !/\s/.test(t) && (t.includes('/') || t.includes('*'));
const ticks = (s) => [...s.matchAll(/`([^`]+)`/g)].map((m) => m[1].trim());

/** 列表项按反引号外的第一个冒号拆成「文件或模块」格与说明；没有冒号时 head 为 null。 */
function splitHead(line) {
  let inTick = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '`') inTick = !inTick;
    else if (!inTick && (ch === '：' || ch === ':')) return [line.slice(0, i), line.slice(i + 1)];
  }
  return [null, line];
}

// 文件格里的反引号内容照收（Git 路径可以带空格）；说明文字里才用 isPathLike 过滤。
const nonEmpty = (t) => t.length > 0;
// 说明里「不改 `.github/`」这类否定语境之后的路径不收：那是不许碰的，不是写域（approve-exec 自进化 scope-negation-parsed-as-path）。
const NEGATION_RE = /不(?:改|碰|动|修改|含|包括)|除了/;
const beforeNegation = (s) => {
  const m = NEGATION_RE.exec(s);
  return m ? s.slice(0, m.index) : s;
};
// 整行只有反引号路径、顿号逗号和「（新）」这类标注时，算作「只列了文件」。
const onlyTicks = (s) => s.replace(/`[^`]+`/g, '').replace(/[\s、,，（）()新改删]/g, '') === '';

/**
 * 范围段 → scope glob 列表。每个列表项按「文件格」取路径（PraiseZhu/approve-exec#68 SC3）：
 * - 冒号前有反引号（模板 `- \`<文件或模块>\`：<改什么>`）：冒号前的反引号内容是文件格，全收；
 *   冒号后的说明只收带 `/` 或 `*` 的词，`TEST_FILES`、`checkpoint`、`v1.0` 不收。
 * - 冒号前没有反引号（`- 修改：\`SKILL.md\`、\`README.md\``）：冒号后的反引号内容是文件格，全收。
 * - 没有冒号：整行只列了文件就全收，否则只收带 `/` 或 `*` 的词。
 * 每个列表项至少要有一个路径。
 */
export function toScope(text, ref) {
  const scope = [];
  let bullets = 0;
  for (const line of String(text ?? '').split('\n')) {
    if (!/^\s*[-*]\s+/.test(line)) continue;
    bullets += 1;
    const body = line.replace(/^\s*[-*]\s+/, '');
    const [head, rest] = splitHead(body);
    let tokens;
    if (head !== null && ticks(head).some(nonEmpty)) tokens = [...ticks(head).filter(nonEmpty), ...ticks(beforeNegation(rest)).filter(isPathLike)];
    else if (head !== null) tokens = ticks(beforeNegation(rest)).filter(nonEmpty);
    else if (onlyTicks(body)) tokens = ticks(body).filter(nonEmpty);
    else tokens = ticks(beforeNegation(body)).filter(isPathLike);
    if (tokens.length === 0) {
      reject(`${ref} 「范围」这一行没有反引号包住的文件路径或 glob（按模板写成「- \`<文件或 glob>\`：<改什么>」，例如测试写 \`tests/**/*.test.mjs\`）：${line.trim()}`);
    }
    for (const t of tokens.flatMap(expandBraces)) {
      const p = t.replace(/^\.\//, '');
      if (p.startsWith('/') || p.split('/').includes('..')) reject(`${ref} 「范围」里的路径必须是仓内相对路径：${t}`);
      if (!scope.includes(p)) scope.push(p);
    }
  }
  if (bullets === 0) reject(`${ref} 「范围」段没有任何文件路径列表项`);
  for (const helper of scope.map(toTestHelperGlob)) {
    if (helper && !scope.includes(helper)) scope.push(helper);
  }
  return scope;
}

/**
 * 测试 glob 自动带上同一目录下的 `__tests__/` 夹具：`cindyplugin/src/**\/*.test.ts` → `cindyplugin/src/**\/__tests__/**\/*`。
 * 只认带通配的测试 glob；单个测试文件不推导。结尾写成 `/**\/*` 而不是 `/**`，使前缀里的 `**` 按通配符展开。
 * 来源：mivo#1329 的 <公司仓文件> 不在 `*.test.ts` 里，验收判越界，绕了一整轮 needs_lead。
 */
export function toTestHelperGlob(glob) {
  const parts = glob.split('/');
  const base = parts[parts.length - 1];
  if (!/\.(?:test|spec)\./.test(base) || !glob.includes('*')) return null;
  const first = parts.findIndex((seg) => seg.includes('*'));
  const head = parts.slice(0, first);
  // 测试 glob 本身就在 __tests__/ 里（`x/__tests__/*.test.ts`）：夹具是这个目录下的其余文件。
  const own = head.lastIndexOf('__tests__');
  if (own !== -1) return `${head.slice(0, own + 1).join('/')}/**/*`;
  const prefix = head.join('/');
  return `${prefix ? `${prefix}/` : ''}**/__tests__/**/*`;
}

const DEP_SEPARATOR = /[；;。\n，,]|、(?=\s*(?:等|先合|先进|不等|无需等|并行))/;
const DEP_REF_RE = /(?:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+))?#(\d+)/g;

/**
 * 依赖段 → { hard: 要等它合入才开工, after: 只是排在它后面合 }。按句号、分号和逗号拆成小句逐句判断，
 * 「与 #11 并行开发，等 #12 合进 main 后开工」只把 #12 算开工依赖。
 * 括号里是补充说明，单独成句：有否定或依赖关键词照常判断（「等 #11 合进 main 后开工（不需要等 #12 合入）」
 * 保留 #11、不算 #12），没有关键词就忽略（「（删的是 #69 之后才不用的东西）」）。括号外判断不了的小句直接拒绝。
 */
export function parseDeps(text, selfRepo, selfRef, { legacyRoot = false } = {}) {
  const hard = [];
  const after = [];
  const body = String(text ?? '').trim();
  // 从最里层起逐层取出括号：「（不需要等 #12 合入（仅供参考））」先取「仅供参考」，再取「不需要等 #12 合入」。
  const asides = [];
  const completed = new Set();
  const completion = /已(?:合入|合并|进\s*main\b)/i;
  // 把紧跟引用的状态提到主句，其余说明留在括号里独立解析。
  let main = body.replace(/(#\d+\s*)[（(]\s*(已(?:合入|合并|进\s*main))/gi, '$1 $2（');
  const INNERMOST = /[（(]([^（）()]*)[）)]/g;
  while (INNERMOST.test(main)) {
    main = main.replace(INNERMOST, (_, inner) => { asides.push(inner); return ' '; });
  }
  const clauses = [
    ...main.split(DEP_SEPARATOR).map((c) => ({ c, aside: false })),
    ...asides.flatMap((a) => a.split(DEP_SEPARATOR)).map((c) => ({ c, aside: true })),
  ];
  for (const { c: clause, aside } of clauses) {
    const refs = [...clause.matchAll(DEP_REF_RE)]
      .map((m) => `${m[1] ?? selfRepo}#${m[2]}`)
      .filter((r) => r !== selfRef);
    if (refs.length === 0) continue;
    let bucket;
    if (/(不需要|不用|无需|不必|不)\s*等/.test(clause)) bucket = null;
    else if (completion.test(clause)) {
      bucket = hard;
      for (const ref of refs) completed.add(ref.toLowerCase());
    }
    else if (/基于.+的草稿开工/.test(clause)) bucket = hard;
    else if (/等/.test(clause) && /(合进|合入)/.test(clause)) bucket = hard;
    else if (/先(合|进)/.test(clause)) bucket = after;
    else if (/并行/.test(clause) || aside) bucket = null;
    else if (legacyRoot) bucket = /(等|依赖)/.test(clause) ? hard : null;
    else reject(`${selfRef} 「依赖」这一句判断不了是「等合入再开工」还是「只是先后合」：${clause.trim()}`);
    if (bucket) for (const r of refs) if (!bucket.includes(r)) bucket.push(r);
  }
  return { hard, completed, after: after.filter((r) => !hard.includes(r)) };
}

// 括号说明只作用于同一句里的硬依赖，不能让别的依赖跳过裁决。
export function dependencyNotes(text, repo, hard) {
  const reasons = new Set();
  const backports = new Set();
  const refs = s => [...s.matchAll(DEP_REF_RE)].map(m => `${m[1] ?? repo}#${m[2]}`);
  // 先识别成对括号，只切分括号外的主句。括号里的标点和嵌套说明不改变所属依赖。
  let depth = 0;
  let start = 0;
  let offset = 0;
  for (const match of text.matchAll(/[（）()]/g)) {
    if ('（('.includes(match[0])) {
      if (depth++ === 0) start = match.index;
      continue;
    }
    if (!depth || --depth) continue;
    const clause = text.slice(offset, start).split(DEP_SEPARATOR).at(-1);
    const reason = text.slice(start + 1, match.index).trim();
    offset = match.index + 1;
    if (!reason) continue;
    const marker = /^回补\s*[:：]/.test(reason);
    const named = new Set(refs(reason).map(r => r.toLowerCase()));
    for (const ref of refs(clause)) {
      if (!hard.includes(ref)) continue;
      if (marker && (!named.size || named.has(ref.toLowerCase()))) backports.add(ref);
      if (!marker) reasons.add(ref);
    }
  }
  return { backports: [...backports], unexplained: hard.filter(r => !reasons.has(r) && !backports.has(r)) };
}

const ISSUE_REFERENCE = /(?:https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/\d+\/?|(?:[\w.-]+\/[\w.-]+)?#\d+)/.source;
const DECLARED_PARENT = new RegExp(
  `^(?:[^·。，,]*?子\\s*issue[·，,：:\\s]+)?(?:属于\\s*)?(?:任务)?(?:总|父)\\s*issue(?:[：:]|\\s+)[\\s<\`]*?(${ISSUE_REFERENCE})`,
  'i',
);

export function declaredParent(body, repo) {
  const clean = cleanBody(body);
  const line = clean.split(/\r?\n/).find((item) => item.trim());
  if (!line) return null;
  const head = line.trim().replace(/^(?:>\s*)+/, '').trim();
  if (/^(?:独立|关联项)/.test(head)) return null;
  const match = DECLARED_PARENT.exec(head);
  if (!match) return null;
  const raw = match[1];
  try {
    return parseIssueRef(raw.startsWith('#') ? `${repo}${raw}` : raw).ref;
  } catch {
    return null;
  }
}

/** 首行引用里的「总 issue <owner/repo>#号」「并行组 X」与「PR 指向 <分支>」。 */
// 正文示例不能改变查询目标。
export function pullDeclaration(body) {
  const line = String(body ?? '').trimStart().split(/\r?\n/, 1)[0];
  const target = /^>\s*.*?\bPR\s+在\s+(\x60?)([\w.-]+\/[\w.-]+)\1(?=$|[\s，,。；;）)·])/i.exec(line);
  const source = target && /从\s+(\x60?)([\w.-]+\/[\w.-]+)\1\s+提(?=$|[\s，,。；;）)·])/.exec(line.slice(target[0].length));
  return { pr_repo: target?.[2] ?? null, source_repo: source?.[2] ?? null };
}

export function parseHeader(sections, repo) {
  const intro = sections[0]?.lines.join('\n') ?? '';
  const parent = declaredParent(intro, repo);
  const group = /并行组\s*([A-Za-z0-9]+)/.exec(intro)?.[1] ?? null;
  const target = /PR 指向\s*`?([A-Za-z0-9._/*-]+)`?/.exec(intro)?.[1] ?? null;
  // 首行「执行类型 后端」这类写法：批准执行按它选执行会话的路线（#99）。没写是 null。
  // 只认模板的引用行（`> 子 issue · …` 或 `> 独立 issue · …`），首段里其他行的备注、说明不算（#100 单审 P2-1、第 2 轮 P2）。
  const headerLine = intro.split('\n').find((l) => /^\s*>\s*(?:子|独立) issue\b/.test(l)) ?? '';
  const execKind = /执行类型\s*[:：]?\s*([^\s·（(]+)/.exec(headerLine)?.[1] ?? null;
  let normalized = null;
  try { if (execKind !== null) normalized = normalizeExecKind(execKind); }
  catch (err) { reject(err.message); }
  return { parent, group, ...pullDeclaration(intro), base_ref: target && target !== 'main' ? target : null, exec_kind: normalized };
}

export function pendingQuestions(text) {
  return String(text ?? '')
    .split('\n')
    .filter((l) => /^\s*[-*]\s+/.test(l))
    .map((l) => l.replace(/^\s*[-*]\s+/, '').trim())
    .filter((l) => l && !l.includes('已定'));
}

export const UI_CONFIRM_OWNER = 'PraiseZhu';

const UI_MOCKUP_VERSION_RE = /^(?:[-*]\s+)?当前版本\s*[：:]\s*v([1-9]\d*)(?=$|[\s·•|｜\-—(（])/;
const UI_MOCKUP_URL_RE = /https?:\/\/[^\s)>）\]"'`]+/;
const UI_MOCKUP_CONFIRM_HEADER_RE = /^(?:[-*]\s+)?请确认\s*[：:]\s*(.*)$/;
const UI_MOCKUP_HISTORY_RE = /^(?:[-*]\s+)?历史版本\s*[：:]/;

/** 仅认指定人类账号（默认 PraiseZhu），排除其他人和 Bot。 */
export function isUiConfirmOwner(user, owner = UI_CONFIRM_OWNER) {
  if (!user) return false;
  if (typeof user === 'object' && user.__typename === 'Bot') return false;
  const login = typeof user === 'string' ? user : user.login;
  return String(login ?? '').toLowerCase() === String(owner).toLowerCase();
}

/** 解析「界面与交互预期」第一行档位：返回 'none' | 'style' | 'interaction' | null。 */
export function parseUiTier(text) {
  const firstLine = String(text ?? '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .find(Boolean);
  if (!firstLine) return null;
  const normalized = firstLine
    .replace(/^\s*(?:档位\s*[：:]\s*)?/, '')
    .replace(/^[*_`「『"']+/, '')
    .replace(/^([^\s：:（(]+)[*_`」』"']+/, '$1')
    .trim();
  if (/^不涉及(?=$|[\s：:（(档])/.test(normalized) || /^none(?=$|[\s：:（(])/i.test(normalized)) return 'none';
  if (/^样式(?=$|[\s：:（(档])/.test(normalized) || /^style(?=$|[\s：:（(])/i.test(normalized)) return 'style';
  if (/^交互(?=$|[\s：:（(档])/.test(normalized) || /^interaction(?=$|[\s：:（(])/i.test(normalized)) return 'interaction';
  return null;
}

/** 解析「界面稿」段：返回 { version, url, points }；缺失或无合法「当前版本：v<N>」返回 null。 */
export function parseUiMockup(text) {
  if (!text) return null;
  const lines = String(text).replace(/\r\n/g, '\n').split('\n');
  let version = null;
  let url = null;
  const points = [];
  let inConfirmPoints = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      if (inConfirmPoints && points.length > 0) inConfirmPoints = false;
      continue;
    }
    if (version === null) {
      const vm = UI_MOCKUP_VERSION_RE.exec(line);
      if (vm) {
        version = Number(vm[1]);
        const rest = line.slice(vm[0].length);
        const um = UI_MOCKUP_URL_RE.exec(rest);
        url = um ? um[0].replace(/[，。,.;；]+$/, '') : null;
        inConfirmPoints = false;
        continue;
      }
    }
    if (UI_MOCKUP_HISTORY_RE.test(line)) {
      inConfirmPoints = false;
      continue;
    }
    const cm = UI_MOCKUP_CONFIRM_HEADER_RE.exec(line);
    if (cm) {
      inConfirmPoints = true;
      const inline = cm[1].trim();
      if (inline && !/^[-*]\s*/.test(inline)) points.push(inline);
      continue;
    }
    if (inConfirmPoints) {
      const bm = /^[-*]\s+(.+)$/.exec(line);
      if (bm) {
        const point = bm[1].trim();
        if (point) points.push(point);
      } else {
        inConfirmPoints = false;
      }
    }
  }

  if (!Number.isSafeInteger(version) || version < 1) return null;
  return { version, url, points };
}

/** 查找对当前版本 v<N> 的有效确认评论：首行恰好「确认 v<N>」且作者为 PraiseZhu。 */
export function findUiConfirmComment(comments, version, { owner = UI_CONFIRM_OWNER } = {}) {
  if (!Number.isSafeInteger(version) || version < 1) return null;
  const expected = `确认 v${version}`;
  const sorted = (Array.isArray(comments) ? comments : []).slice().sort((a, b) => (a?.id ?? 0) - (b?.id ?? 0));
  let matched = null;
  for (const comment of sorted) {
    const author = comment?.user ?? comment?.author;
    if (!isUiConfirmOwner(author, owner)) continue;
    const firstLine = String(comment?.body ?? '').split(/\r?\n/, 1)[0].trim();
    if (firstLine === expected) {
      matched = {
        id: comment.id ?? null,
        url: comment.html_url ?? comment.url ?? null,
        created_at: comment.created_at ?? null,
        author: author?.login ?? null,
        version,
      };
    }
  }
  return matched;
}

/**
 * 判定未派出 issue 的界面稿确认关卡（总 issue #227「约定」第 3、4 条）。
 * 不触发关卡（作者不是 owner、档位非样式/交互、或已确认当前版本）返回 null；
 * 触发时返回 { tier, missing, mockup, reason: '缺界面稿' | '等确认 v<N>' }。
 */
export function evaluateUiConfirm({ issue, sections, comments, owner = UI_CONFIRM_OWNER }) {
  if (!isUiConfirmOwner(issue?.user, owner)) return null;
  const parsedSections = sections ?? splitSections(issue?.body ?? '');
  const tier = parseUiTier(sectionText(parsedSections, '界面与交互预期'));
  if (tier !== 'style' && tier !== 'interaction') return null;
  const mockup = parseUiMockup(sectionText(parsedSections, '界面稿'));
  if (!mockup) {
    return { tier, missing: true, mockup: null, reason: '缺界面稿' };
  }
  const confirm = findUiConfirmComment(comments, mockup.version, { owner });
  if (!confirm) {
    return { tier, missing: false, mockup, reason: `等确认 v${mockup.version}` };
  }
  return null;
}

export const REAL_ENV_CUTOFF = '2026-12-18T00:00:00+08:00';
export const REAL_ENV_LAYERS = MANUAL_LAYERS;

const REAL_ENV_PLACEHOLDER_RE = /<(?:二选一|外部服务|原因|一句话说明)/;

/**
 * 判断 issue 是否达到「真实环境」段必填截止时间（PraiseZhu/ai-workspace#310）。
 * 缺失 created_at（旧单测夹具）视为未到截止时间；非空但无法解析时按保守策略视为必填。
 */
export function isRealEnvRequired(createdAt, cutoff = REAL_ENV_CUTOFF) {
  if (createdAt == null || String(createdAt).trim() === '') return false;
  const createdMs = Date.parse(String(createdAt));
  if (!Number.isFinite(createdMs)) return true;
  const cutoffMs = typeof cutoff === 'number' ? cutoff : Date.parse(String(cutoff));
  return createdMs >= cutoffMs;
}

/**
 * 解析「真实环境」段第一行：
 * - 「涉及：<外部服务 / Windows / 线上状态>（<说明>）」→ { involved: true, windows, detail, raw }
 * - 「不涉及：<原因>」→ { involved: false, windows: false, detail, raw }
 * 其余格式抛 PlanError。
 */
export function parseRealEnv(text, ref) {
  const firstLine = String(text ?? '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .find(Boolean) ?? '';
  if (!firstLine) {
    reject(`${ref} 的「真实环境」段不能为空：第一行须写「涉及：<外部服务 / Windows / 线上状态>（<一句话说明>）」或「不涉及：<原因>」`);
  }
  if (REAL_ENV_PLACEHOLDER_RE.test(firstLine)) {
    reject(`${ref} 的「真实环境」段仍是模板占位文字，请改写为「涉及：…」或「不涉及：<原因>」`);
  }
  const normalized = firstLine.replace(/^[*_`]+(不?涉及)[*_`]+/, '$1').trim();
  if (/^不涉及(?=$|[\s：:])/.test(normalized)) {
    const m = /^不涉及\s*[：:]\s*(.+)$/.exec(normalized);
    const detail = m ? m[1].trim() : '';
    if (!detail) {
      reject(`${ref} 的「真实环境」第一行写「不涉及」时须写明原因（格式：「不涉及：<原因>」）`);
    }
    return { involved: false, windows: false, detail, raw: firstLine };
  }
  if (/^涉及(?=$|[\s：:])/.test(normalized)) {
    const m = /^涉及(?:\s*[：:]\s*|\s+)(.+)$/.exec(normalized);
    const detail = m ? m[1].trim() : '';
    if (!detail) {
      reject(`${ref} 的「真实环境」第一行写「涉及」时须写明涉及项（外部服务 / Windows / 线上状态）`);
    }
    return { involved: true, windows: /\bwindows\b/i.test(detail), detail, raw: firstLine };
  }
  reject(`${ref} 的「真实环境」第一行必须以「涉及：…」或「不涉及：<原因>」开头（当前：${firstLine}）`);
}

/**
 * 校验「真实环境」段及对应的真实环境验收项（PraiseZhu/ai-workspace#310）：
 * - 截止时间前创建且正文无「真实环境」段的旧 issue 不校验，保持旧判定逐字一致；
 * - 截止时间及之后创建的 issue 缺「真实环境」段直接拒；
 * - 凡正文已写「真实环境」段（含新模板新建的 issue）均按首行格式和 SC 验证层校验。
 */
export function assertRealEnv({ sections, manual, createdAt, ref, cutoff = REAL_ENV_CUTOFF }) {
  const text = sectionText(sections, '真实环境');
  const required = isRealEnvRequired(createdAt, cutoff);
  if (text === null) {
    if (!required) return null;
    reject(`${ref} 没按 task-issue-child.md 写：缺「## 真实环境」段（${cutoff} 及之后创建的 issue 须声明「涉及：…」或「不涉及：<原因>」）`);
  }
  const parsed = parseRealEnv(text, ref);
  if (!parsed.involved) return parsed;
  const layers = (Array.isArray(manual) ? manual : [])
    .map((item) => item?.layer)
    .filter((layer) => REAL_ENV_LAYERS.includes(layer));
  if (layers.length === 0) {
    reject(`${ref} 的「真实环境」声明涉及真实环境，但「验收标准」缺真实环境验收项（至少 1 条验证层为 ${REAL_ENV_LAYERS.join(' / ')} 的 SC）`);
  }
  if (parsed.windows && !layers.includes('cindy-windows')) {
    reject(`${ref} 的「真实环境」涉及 Windows，但「验收标准」缺验证层为 cindy-windows 的真实环境验收项`);
  }
  return parsed;
}

// 建单检查和 PR 门禁都以派单解析器识别的依赖为准。已合入的前置仍需绑定实际版本。
export function orderInputs(body, ref) {
  const {repo} = parseIssueRef(ref);
  const sections = splitSections(body);
  const { pr_repo, source_repo, base_ref } = parseHeader(sections, repo);
  const target = { base: base_ref ?? 'main', ...(pr_repo ? { pr_repo, source_repo } : {}) };
  if (videoType(body,repo)) return {video:true, upstream:[], ...target};
  const deps = sections.filter(s=>s.heading.startsWith('依赖'));
  const text = sectionText(sections,'依赖') || '';
  if (deps.length > 1) reject('重复的依赖段');
  const {hard,after} = parseDeps(text,repo,ref);
  const upstream = [...hard,...after];
  // 只排除当前分句明确否定的等待，不让它掩盖另一项未绑定的前置。
  const clauses = text.replaceAll('**','').split(DEP_SEPARATOR);
  const positive = clauses.filter(c=>!/(?:不需要|不用|无需|不必|不)\s*等/.test(c)).join('\n');
  const none = /^\s*(?:[-*]\s*)?(?:无(?:依赖)?|none)(?=$|[，,。.（(\s])/im.test(text.replaceAll('**',''));
  const pending = /待绑定|\b(?:wait|after|pending)\b/i.test(positive);
  const waiting = /等待|先合|先入|合入后|(?:等|依赖于|基于)[^\n]*(?:合进|合入|草稿)/.test(positive);
  if (none && (upstream.length || pending || waiting || /#\d+/.test(positive)))
    reject('无依赖不能同时要求等待');
  if ((!upstream.length && (pending || waiting)) || clauses.some(c=>/^\s*(?:[-*]\s*)?待绑定\s*$/.test(c)))
    reject('等待项缺上游 issue 编号');
  return {...target, upstream};
}
