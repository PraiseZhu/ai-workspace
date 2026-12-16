import { isMain, parseArgs } from './lib/common.mjs';
import { parseIssueRef } from './lib/issue.mjs';
import { ghAuthors, ghRunner, readComments } from './lib/github.mjs';
import { selectChildEvents } from './lib/reconcile-rules.mjs';
import { selectCharter } from './charter.mjs';
import { PASS_RECORD_TYPES, evaluatePassNote, isNewMivoRepo } from './lib/pass-record.mjs';

export class OrderLineError extends Error {}

const SHA_RE = /^[0-9a-f]{40}$/;
const ORDER_RE = /^(?:无|等 #[1-9]\d* 合入后)$/;

const reject = (message) => { throw new OrderLineError(message); };
const commentsPath = (ref) => {
  const { repo, number } = parseIssueRef(ref);
  return `repos/${repo}/issues/${number}/comments`;
};

// 与 batch.mjs 里 merge-request 用的 directSelfCheckNote 同一口径。
export function directSelfCheckNote(note) {
  const text = String(note ?? '');
  return /(?:审查\s*[:：]?\s*(?:通过|放行)|review\s*:?\s*(?:pass|passed|success))/i.test(text)
    && /e2e\s*[:：]?\s*(?:通过|pass(?:ed)?|success)/i.test(text)
    && !/(?:审查|review)[^；;。\n]*(?:不通过|未通过|失败|fail(?:ed)?)|e2e[^；;。\n]*(?:不通过|未通过|失败|fail(?:ed)?)/i.test(text);
}

// 与 batch.mjs mergeOrderDeps、lib/reconcile-rules.mjs hasValidMergeOrder 认的写法一致（可带列表符号、半角冒号）。
const ORDER_LINE_RE = /^([ \t]*(?:[-*][ \t]*)?)合并顺序[ \t]*[：:]/;

/** 替换第一行「合并顺序」并删掉其余同名行（解析器只认一行）；没有就追加到末尾。 */
export function replaceOrderLine(body, line) {
  const source = String(body ?? '');
  const parts = source.split(/(\r?\n)/);
  let replaced = false;
  let out = '';
  for (let i = 0; i < parts.length; i += 2) {
    const text = parts[i];
    const eol = parts[i + 1] ?? '';
    const m = ORDER_LINE_RE.exec(text);
    if (!m) { out += text + eol; continue; }
    if (!replaced) { out += `${m[1]}${line}${eol}`; replaced = true; }
  }
  if (replaced) return out;
  return source === '' ? line : `${source}${source.endsWith('\n') ? '' : '\n'}${line}`;
}

/**
 * 与 lib/pass-record.mjs checkNewMivoPassRecord 同一口径：
 * 当前 PR、当前 40 位 head 上存在非旧格式 verdict_pass / prereview 事件，
 * 且备注写明 e2e 通过、不含未豁免的失败结论。
 */
export function e2ePassRecordFor({ events, pr, head }) {
  if (!Number.isInteger(pr) || pr < 1 || !SHA_RE.test(String(head ?? ''))) return null;
  const list = Array.isArray(events) ? events : [];
  return list.find((event) => {
    if (!PASS_RECORD_TYPES.has(event?.type) || event?.legacy || event?.pr !== pr || event?.head !== head) return false;
    const ev = evaluatePassNote(event.note);
    return ev.e2e && !ev.failed;
  }) ?? null;
}

/**
 * 与 batch.mjs mergeRequest 同一套判定口径：
 * - direct 模式（总 issue 章程 mode 为 direct，且总 issue 就是这个任务 issue）：当前 PR、当前 head 上最新的 prereview 写明审查与 e2e 都通过；
 * - 其余一律按 lead 模式：任务 issue 上最新的裁决是 verdict_pass，且记着本 PR 号和当前 head（手写的旧格式裁决不采信）；
 *   若目标仓是新 Mivo 仓（xindong/cindy-mivo-plugin），还须在当前 head 上有写明 e2e 通过的记录（口径同 check-pr.mjs --stage merge 的 review_e2e_record）。
 */
export function judgementFor({ events, direct, pr, head, repo = null }) {
  if (direct) {
    const selfCheck = events.filter((e) => e.type === 'prereview' && e.pr === pr && e.head === head).at(-1);
    return selfCheck && directSelfCheckNote(selfCheck.note) ? selfCheck : null;
  }
  const verdict = events.filter((e) => e.type === 'verdict_pass' || e.type === 'verdict_revise').at(-1);
  if (verdict?.type !== 'verdict_pass' || verdict.legacy || verdict.pr !== pr || verdict.head !== head) return null;
  if (isNewMivoRepo(repo) && !e2ePassRecordFor({ events, pr, head })) return null;
  return verdict;
}

export function writeOrderLine({ gh, itemRef, rootRef, pr, order }) {
  if (!Number.isInteger(pr) || pr < 1) reject(`--pr 要填正整数 PR 号（当前：${pr}）`);
  if (typeof order !== 'string' || !ORDER_RE.test(order)) {
    reject(`--order 只能是「无」或「等 #N 合入后」（当前：${order ?? '空'}）`);
  }
  if (typeof rootRef !== 'string' || !rootRef) reject('--root 要填总 issue（direct 模式填独立 issue 本身）');
  const { repo, ref } = parseIssueRef(itemRef);
  const root = parseIssueRef(rootRef).ref;
  const pull = gh(['api', `repos/${repo}/pulls/${pr}`]);
  const head = pull?.head?.sha;
  if (!SHA_RE.test(String(head ?? ''))) reject(`${ref} PR #${pr} 读不到当前 40 位 head`);

  const login = ghAuthors(gh);
  const charter = selectCharter(readComments(gh, commentsPath(root)), login);
  const direct = charter?.mode === 'direct' && root.toLowerCase() === ref.toLowerCase();
  const events = selectChildEvents(readComments(gh, commentsPath(ref)), ref, login);
  if (!judgementFor({ events, direct, pr, head, repo })) {
    if (direct) {
      reject(`${ref} PR #${pr} 当前 head ${head} 没有写明审查与 e2e 都通过的 prereview（direct 模式）`);
    }
    if (isNewMivoRepo(repo) && judgementFor({ events, direct: false, pr, head })) {
      reject(`${ref} PR #${pr} 当前 head ${head} 缺写明 e2e 通过的记录（新 Mivo 仓 lead 模式须先在当前 head 的 verdict_pass 或 prereview 中写明 e2e 通过）`);
    }
    reject(`${ref} PR #${pr} 当前 head ${head} 没有 lead 的 verdict_pass，或最新裁决不是通过`);
  }

  const line = `合并顺序：${order}（自检 ${head}）`;
  const body = replaceOrderLine(pull?.body ?? '', line);
  if (body !== String(pull?.body ?? '')) {
    gh(['api', '-X', 'PATCH', `repos/${repo}/issues/${pr}`, '-f', `body=${body}`]);
  }
  return { ok: true, pr, head, line };
}

export function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const [cmd] = args._;
  try {
    if (cmd !== 'write') reject(`子命令只能是 write（当前：${cmd ?? '空'}）`);
    const gh = ghRunner(typeof args['gh-fixture'] === 'string' ? args['gh-fixture'] : null, {
      owner: typeof args.owner === 'string' ? args.owner : undefined,
    });
    const pr = args.pr === undefined ? null : Number(args.pr);
    const out = writeOrderLine({
      gh,
      itemRef: args.item,
      rootRef: typeof args.root === 'string' ? args.root : null,
      pr,
      order: typeof args.order === 'string' ? args.order : null,
    });
    process.stdout.write(`${JSON.stringify(out)}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`[REJECT] ${error.message}\n`);
    return 2;
  }
}

if (isMain(import.meta.url)) process.exit(main());
