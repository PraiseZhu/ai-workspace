// confirm-pack.mjs — BUILD 验收遇到人工手测项时，按用户所在设备生成「最终确认包」（PraiseZhu/ai-workspace#249）。
//
// 用法：
//   node confirm-pack.mjs --issue <owner/repo#号> --result <验收结果.json> --client desktop|phone|unknown
//     [--real <real/result.json 的本地路径或 http(s) 地址>]... [--page <对照页地址>]...
//     [--pack <test-pack.mjs 输出的 JSON 文件>] [--gh-fixture <夹具.json>]
//
// - 人工手测项：验收结果文件里 result 为「人工手测」的行，SC 原文从 issue 正文的验收段读。
// - 并排图：读 qa-hifi-demo real-compare 的 real/result.json，图片地址按对照页地址拼出。
//   --real 是本地路径时要配一个 --page（按出现顺序一一对应）；是网址时对照页默认是同目录的 index.html。
//   结果文件不存在时不报错，只写一行「这一项没有对照页」。
// - desktop 另附测试包路径、sha256 和安装方式；phone 不附；unknown 按 phone，输出逐字相同。
// 输出：stdout 一段 Markdown；exit 0 成功 / 2 参数或输入不合格（stderr 写原因）。
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { hashObject, isMain } from '../../approve-exec/scripts/lib/common.mjs';
import { ghRunner, readComments, readIssue } from '../../approve-exec/scripts/lib/github.mjs';
import { parseIssueRef } from '../../approve-exec/scripts/lib/issue.mjs';
import { appWriter, history, markScs, readAcceptanceCheckboxes } from './accept.mjs';

export const REAL_COMPARE_TOOL = 'qa-hifi-demo/real-compare';
export const CLIENTS = ['desktop', 'phone', 'unknown'];
export const NO_PAGE_LINE = '这一项没有对照页：请按上面的清单确认。';
const STATUS_TEXT = { pass: '通过', fail: '判不过', review: '请人看' };

class InputError extends Error {}
const reject = (msg) => { throw new InputError(msg); };

function loadLocalValues() {
  const p = process.env.AI_WORKSPACE_LOCAL_VALUES || join(homedir(), '.config', 'ai-workspace', 'local-values.json');
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8'));
    if (parsed && typeof parsed === 'object') return parsed;
  } catch { /* 没配本机值时按未配置处理 */ }
  return {};
}

/** 演示站根地址：显式传入优先，其次本机 local-values 的 internal_hosts.demo_site_host；都没有返回 null。 */
export function demoBase(explicit = null) {
  const raw = String(explicit ?? '').trim();
  if (raw) return raw.replace(/\/+$/, '');
  const host = String(loadLocalValues().internal_hosts?.demo_site_host ?? '').trim();
  return host ? `https://${host}` : null;
}

/** 对照页地址规范化：目录形式补上结尾的 /，免得拼图片地址时丢掉 real/ 这一段。 */
export function normalizePage(page) {
  const url = new URL(page);
  if (!url.pathname.endsWith('/') && !/\.[^/]+$/.test(url.pathname)) url.pathname += '/';
  return url.href;
}

/** PR 的对照页与结果文件地址（qa-hifi-demo references/real-compare.md「发布」）。 */
export function comparePageFor(base, prRef) {
  const m = /^([\w.-]+)\/([\w.-]+)#([1-9]\d*)$/.exec(String(prRef ?? '').trim());
  if (!base || !m) return null;
  const dir = `${base}/demos/${m[1]}/${m[2]}/pr-${m[3]}/real/`;
  return { page: `${dir}index.html`, result: `${dir}result.json` };
}

/** 校验 real-compare 的结果文件；不合格时 reject。 */
export function checkRealResult(json, label) {
  if (!json || typeof json !== 'object' || json.tool !== REAL_COMPARE_TOOL) reject(`${label} 不是 ${REAL_COMPARE_TOOL} 的结果文件`);
  if (!Array.isArray(json.states) || json.states.length === 0) reject(`${label} 的 states 为空`);
  for (const s of json.states) {
    if (typeof s?.key !== 'string' || !s.images || typeof s.images.mock !== 'string' || typeof s.images.real !== 'string') {
      reject(`${label} 有状态缺 key 或 images.mock / images.real`);
    }
  }
  return json;
}

/**
 * 读一份 real/result.json：本地路径或网址。文件不存在（本地没有或 HTTP 404）返回 null。
 * 网址读不到（断网、超时、非 404 的错误码、返回的不是对照结果）也返回 null，原因交给 onWarn：
 * 确认包退回只发清单，不因演示站临时不可达而发不出去。本地文件内容不合格仍报错。
 */
export async function loadRealResult(source, { fetchImpl = globalThis.fetch, onWarn = null } = {}) {
  if (/^https?:\/\//i.test(source)) {
    try {
      const res = await fetchImpl(source, { signal: AbortSignal.timeout(15_000) });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return checkRealResult(await res.json(), source);
    } catch (error) {
      if (typeof onWarn === 'function') onWarn(`读对照结果失败，按没有对照页处理：${source}（${error.message}）`);
      return null;
    }
  }
  if (!existsSync(source)) return null;
  let json;
  try { json = JSON.parse(readFileSync(source, 'utf8')); } catch (error) { reject(`${source} 不是合法 JSON（${error.message}）`); }
  return checkRealResult(json, source);
}

/** 人工手测项：结果文件里 result 为「人工手测」的行，配上 issue 验收段里的 SC 原文。 */
export function manualItems(resultJson, issueBody) {
  if (!resultJson || !Array.isArray(resultJson.sc)) reject('验收结果文件要有 sc 数组');
  const { items } = readAcceptanceCheckboxes(issueBody);
  const textOf = new Map(items.map(({ id, text }) => [id, text]));
  const manual = resultJson.sc
    .filter((row) => row?.result === '人工手测')
    .map((row) => ({ id: row.id, text: textOf.get(row.id) ?? row.id, how: String(row.evidence ?? '').trim() }));
  if (manual.length === 0) reject('验收结果里没有「人工手测」项，不用发确认包');
  return manual;
}

/** 交接里的测试包路径按 #248 脱敏成 ~/...，查文件前展开成本机家目录；显示给用户时仍用原文。 */
export function expandHome(path) {
  return /^~(?=\/|$)/.test(path) ? join(homedir(), path.slice(1)) : path;
}

function readPack(path) {
  let pack;
  try { pack = JSON.parse(readFileSync(path, 'utf8')); } catch (error) { reject(`--pack 读不了：${path}（${error.message}）`); }
  for (const k of ['name', 'package', 'sha256']) {
    if (typeof pack?.[k] !== 'string' || !pack[k].trim()) reject(`--pack 缺 ${k}：要传 test-pack.mjs 输出的那行 JSON`);
  }
  return pack;
}

function compareBlock(compare) {
  if (!compare.result) return [NO_PAGE_LINE];
  const { result, page } = compare;
  const summary = result.summary ?? {};
  const lines = [
    `对照页：${page}（共 ${summary.total ?? result.states.length} 个状态：通过 ${summary.pass ?? 0}，判不过 ${summary.fail ?? 0}，请人看 ${summary.review ?? 0}）`,
  ];
  for (const s of result.states) {
    const label = s.label || s.key;
    const mock = new URL(s.images.mock, page).href;
    const real = new URL(s.images.real, page).href;
    lines.push('', `**${label}**（${STATUS_TEXT[s.status] ?? s.status}）　左：确认稿　右：真机`, `![确认稿：${label}](${mock}) ![真机：${label}](${real})`);
  }
  return lines;
}

/**
 * 主函数：拼出要发给用户的 Markdown。unknown 按 phone 处理；phone 只比 desktop 少测试包一节和清单里的装包一行。
 * compares：[{ result: real-compare 结果或 null, page }]，空数组等同没有对照页。
 */
export function renderConfirmPack({ issueRef, title = '', items, compares = [], client, pack = null }) {
  if (!CLIENTS.includes(client)) reject(`--client 只能是 ${CLIENTS.join(' / ')}（当前：${client}）`);
  // 判断不了设备按手机处理：不发测试包
  const desktop = client === 'desktop';
  const hasPage = compares.some((c) => c.result);
  const out = [`**请你最终确认：${issueRef}${title ? ` ${title}` : ''}**`, ''];

  out.push('### 1 分钟检查清单', '');
  if (desktop && pack) out.push('- [ ] 装上下面的测试包，在电脑上按以下各项走一遍');
  if (hasPage) out.push('- [ ] 打开对照页，逐个状态看左边确认稿和右边真机是否一致');
  for (const item of items) {
    out.push(`- [ ] ${item.text}${item.how ? `（看什么：${item.how}）` : ''}`);
  }

  out.push('', '### 确认稿 | 真机', '');
  const list = compares.length ? compares : [{ result: null }];
  list.forEach((compare, i) => {
    if (i > 0) out.push('');
    out.push(...compareBlock(compare));
  });

  if (desktop) {
    out.push('', '### 测试包', '');
    if (pack) {
      out.push(
        `- 名字：${pack.name}${pack.version ? `（版本 ${pack.version}）` : ''}`,
        `- 文件：\`${pack.package}\``,
        `- sha256：\`${pack.sha256}\``,
        '- 安装：在 Cindy 里导入这个本地插件包，确认权限后装好。测试版和正式版并存，显示名带「（测试 #PR 号）」。',
        '- 看完：在插件详情页卸载测试版；只卸名字带「测试」的那个，正式版不动。',
      );
    } else {
      out.push(hasPage ? '这一项没有测试包：请只看对照页和图。' : '这一项没有测试包：请按上面的清单确认。');
    }
  }

  out.push('', '看完回复「手测通过」，或告诉我哪一项不对。');
  return `${out.join('\n')}\n`;
}

export function closedPack({ issue, ref, latest, result, reply, write }) {
  if (issue.state !== 'closed' || !latest?.revision || latest.revision !== result.revision ||
      !['通过', '待人工手测'].includes(latest.result)) reject('须使用原单关单时的验收结果');
  const groups = [...latest.comment.body.matchAll(/^- (SC\d+) 通过：(?:.*，)?图组 ([a-f0-9]{64})(?=。|$)/gm)];
  if (!groups.length) reject('没有已通过的并排图');
  const { heading, items } = readAcceptanceCheckboxes(issue.body);
  const pictures = groups.flatMap(([, id, hash]) => {
    const images = result.sc.find(r => r.id === id)?.visual?.images;
    if (!items.some(i => i.id === id && i.checked) || !images?.length || hashObject(images) !== hash) {
      reject(id + ' 与原单图组不符');
    }
    return images.map((image, i) => ({ id, image, label: id + '-' + (i + 1) }));
  });
  if (reply === undefined) {
    return [ref + ' 已关单。左为确认稿，右为真机。',
      ...pictures.map(p => '图 ' + p.label + '\n![' + p.label + '](<' + p.image + '>)'),
      '发现差异可回复「退回 ' + pictures[0].label + '」，指定对应图号。'].join('\n\n');
  }
  const match = /^退回(?:\s+(SC\d+-\d+))?$/.exec(reply.trim());
  const selected = match && (match[1] ? pictures.find(p => p.label === match[1]) : pictures.length === 1 && pictures[0]);
  if (!selected) reject('请指定本次汇总中的图号');
  const { repo, number } = parseIssueRef(ref);
  const path = 'repos/' + repo + '/issues/' + number;
  const body = markScs(issue.body, heading, new Map([[selected.id, false]]));
  if (body === issue.body) reject('未定位到原验收项');
  const note = '用户退回第 ' + latest.number + ' 次验收的图 ' + selected.label + '，请重新核对确认稿与真机。';
  // 图号与重开状态一次写入，避免评论失败留下没有退回理由的开单。
  const updated = write('PATCH', path, { state: 'open', state_reason: 'reopened', body: body.trimEnd() + '\n\n' + note + '\n' });
  if (updated?.state !== 'open' || !updated.body?.includes(note)) reject('原单重开未确认，请回读');
  return ref + ' 已重开。' + note;
}

export async function main(argv = process.argv.slice(2), { fetchImpl = globalThis.fetch } = {}) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      closed: { type: 'boolean' }, reply: { type: 'string' },
      issue: { type: 'string' },
      result: { type: 'string' },
      client: { type: 'string' },
      real: { type: 'string', multiple: true },
      page: { type: 'string', multiple: true },
      pack: { type: 'string' },
      'gh-fixture': { type: 'string' },
    },
  });
  if (positionals.length) reject(`多余的参数：${positionals.join(' ')}`);
  if (!values.issue || !values.result || !values.client) reject('缺 --issue、--result 或 --client');
  if (!CLIENTS.includes(values.client)) reject(`--client 只能是 ${CLIENTS.join(' / ')}（当前：${values.client}）`);
  const client = values.client;
  const { repo, number, ref } = parseIssueRef(values.issue);

  let resultJson;
  try { resultJson = JSON.parse(readFileSync(values.result, 'utf8')); } catch (error) { reject(`--result 读不了：${values.result}（${error.message}）`); }

  const gh = ghRunner(values['gh-fixture'] ?? null, { owner: repo.split('/')[0], timeout: () => 30_000 });
  const issue = readIssue(gh, repo, number);
  if (values.closed || values.reply !== undefined) {
    if (values.reply !== undefined && values['gh-fixture']) reject('夹具模式禁止写回');
    const latest = history(readComments(gh, 'repos/' + repo + '/issues/' + number + '/comments')).verdicts.at(-1);
    return closedPack({ issue, ref, latest, result: resultJson, reply: values.reply,
      write: (...args) => appWriter(repo.split('/')[0])(...args) });
  }
  const items = manualItems(resultJson, issue?.body ?? '');

  const reals = values.real ?? [];
  const pages = values.page ?? [];
  const localCount = reals.filter((r) => !/^https?:\/\//i.test(r)).length;
  if (pages.length !== localCount) reject(`本地 --real 有 ${localCount} 个，--page 要一样多（当前 ${pages.length} 个）`);
  const compares = [];
  let pageIndex = 0;
  for (const source of reals) {
    const remote = /^https?:\/\//i.test(source);
    const page = remote ? new URL('index.html', source).href : pages[pageIndex++];
    if (!/^https?:\/\//i.test(page)) reject(`--page 要是 http(s) 地址（当前：${page}）`);
    const onWarn = (msg) => console.error(`[confirm-pack] ${msg}`);
    compares.push({ result: await loadRealResult(source, { fetchImpl, onWarn }), page: normalizePage(page) });
  }

  const pack = values.pack && client === 'desktop' ? readPack(values.pack) : null;
  if (pack && !existsSync(expandHome(pack.package))) console.error(`[confirm-pack] 本机找不到测试包文件：${pack.package}，发出前确认路径在用户那台电脑上存在`);

  return renderConfirmPack({ issueRef: ref, title: issue?.title ?? '', items, compares, client, pack });
}

if (isMain(import.meta.url)) {
  main().then(
    (text) => process.stdout.write(text),
    (error) => {
      console.error(error.message);
      process.exitCode = 2;
    },
  );
}
