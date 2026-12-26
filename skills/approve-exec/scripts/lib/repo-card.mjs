// @ts-check
// repo-card.mjs — 仓库卡的读取和校验（PraiseZhu/approve-exec#106）。
// 仓库卡是每个目标仓一份的数据文件：必改路径、热点文件、会拦人的检查、常用验证命令、审查规则位置、常见坑。
// 脚本直接读它（验收时放行 always_allowed，开工消息带上 hot_files / guards / pitfalls），不靠执行会话自己记。
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { sectionText, splitSections, toScope } from './issue.mjs';
import { existsSync, readFileSync, mkdtempSync, mkdirSync, rmSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export class RepoCardError extends Error {}
const reject = (msg) => { throw new RepoCardError(msg); };

export const REPO_CARD_SCHEMA = 'approve-exec/repo-card@1';
export const CARDS_DIR = join(dirname(fileURLToPath(import.meta.url)), '../../repo-cards');
const KEYS = ['schema', 'repo', 'always_allowed', 'hot_files', 'guards', 'verify', 'review_rules', 'pitfalls', 'ui_globs', 'ready_pending_allowed', 'post_ready', 'setup', 'targeted_test', 'product_rules'];

const isStrings = (v) => Array.isArray(v) && v.every((x) => typeof x === 'string' && x);
const isPairs = (v, a, b) => Array.isArray(v) && v.every((x) => x && typeof x[a] === 'string' && x[a] && typeof x[b] === 'string' && x[b] && Object.keys(x).every((k) => k === a || k === b));
const isVerifyList = (v) => Array.isArray(v) && v.every((x) => (
  x
  && typeof x === 'object'
  && !Array.isArray(x)
  && typeof x.name === 'string' && x.name
  && typeof x.command === 'string' && x.command
  && (x.ci_check === undefined || (typeof x.ci_check === 'string' && x.ci_check.trim().length > 0))
  && (x.source === undefined || (typeof x.source === 'string' && x.source.trim().length > 0))
  && Object.keys(x).every((k) => ['name', 'command', 'ci_check', 'source'].includes(k))
));

/** 校验仓库卡；不合格时抛错并写出字段名。 */
export function toRepoCard(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) reject('仓库卡要是一个 JSON 对象');
  const unknown = Object.keys(raw).filter((k) => !KEYS.includes(k));
  if (unknown.length) reject(`仓库卡里有清单外的字段：${unknown.join('、')}`);
  if (raw.schema !== REPO_CARD_SCHEMA) reject(`schema 要是 ${REPO_CARD_SCHEMA}（当前：${raw.schema}）`);
  if (typeof raw.repo !== 'string' || !/^[^/\s]+\/[^/\s]+$/.test(raw.repo)) reject(`repo 要是 owner/name（当前：${raw.repo}）`);
  if (!isStrings(raw.always_allowed)) reject('always_allowed 要是 glob 字符串数组');
  if (!isPairs(raw.hot_files, 'path', 'why')) reject('hot_files 要是 [{path, why}] 数组');
  if (!isPairs(raw.guards, 'name', 'rule')) reject('guards 要是 [{name, rule}] 数组');
  if (!isVerifyList(raw.verify)) reject('verify 要是 [{name, command, ci_check?, source?}] 数组');
  if (!isStrings(raw.review_rules)) reject('review_rules 要是文件路径字符串数组');
  if (!isStrings(raw.pitfalls)) reject('pitfalls 要是字符串数组');
  if (raw.ui_globs !== undefined && !isStrings(raw.ui_globs)) reject('ui_globs 要是 glob 字符串数组');
  if (raw.ready_pending_allowed !== undefined && !isStrings(raw.ready_pending_allowed)) reject('ready_pending_allowed 要是检查名字符串数组');
  if (raw.post_ready !== undefined && raw.post_ready !== 'session') {
    const actual = typeof raw.post_ready === 'object' && raw.post_ready !== null
      ? (Array.isArray(raw.post_ready) ? '数组' : '对象')
      : JSON.stringify(raw.post_ready);
    reject(`post_ready 要是 session（当前：${actual}）`);
  }
  if (raw.setup !== undefined && (typeof raw.setup !== 'string' || !raw.setup.trim())) {
    reject('setup 要是非空字符串');
  }
  if (raw.targeted_test !== undefined && (typeof raw.targeted_test !== 'string' || !raw.targeted_test.includes('{files}'))) {
    reject('targeted_test 要是包含 {files} 的非空字符串');
  }
  if (raw.product_rules !== undefined) {
    const spec = raw.product_rules;
    if (!spec || typeof spec.dir !== 'string' || !/^[\w-]+(?:\/[\w-]+)*$/.test(spec.dir)
        || spec.check !== spec.dir + '/check.mjs' || Object.keys(spec).length !== 2) {
      reject('product_rules 需要仓内相对目录 dir 及其下的 check.mjs 路径 check');
    }
  }
  return raw;
}

export const toCardFile = (repo, dir = CARDS_DIR) => join(dir, `${String(repo).toLowerCase().replace('/', '__')}.json`);

/** 读某个仓的仓库卡；没有这张卡返回 null，卡坏了抛错（不悄悄当成没有）。 */
export function readRepoCard(repo, dir = CARDS_DIR) {
  const file = toCardFile(repo, dir);
  if (!existsSync(file)) return null;
  let raw;
  try { raw = JSON.parse(readFileSync(file, 'utf8')); } catch (err) { reject(`仓库卡 ${file} 不是合法 JSON（${err.message}）`); }
  return toRepoCard(raw);
}

/** 正式档允许「还在跑」的检查名（#121）：转正式后才开始的审查，不拦 lead 收工。缺省为空。 */
export function selectReadyPendingAllowed(card) {
  return card?.ready_pending_allowed ?? [];
}

export function selectPostReady(card) {
  return card?.post_ready ?? 'session';
}

/** always_allowed 里的 {pr} 换成 PR 号。 */
export function selectAlwaysAllowed(card, pr) {
  return (card?.always_allowed ?? []).map((g) => g.replaceAll('{pr}', String(pr)));
}

/** 把仓库卡转成派单文字（batch.mjs 与 build-accept/start.mjs 共用）；无卡返回 null。 */
export function formatRepoCardForDispatch(card) {
  if (!card) return null;
  return [
    `仓库卡（${card.repo}）：`,
    ...(card.hot_files ?? []).map((h) => `- 热点文件 \`${h.path}\`：${h.why}`),
    ...(card.guards ?? []).map((g) => `- 检查「${g.name}」：${g.rule}`),
    ...(card.pitfalls ?? []).map((x) => `- 坑：${x}`),
  ].join('\n');
}

export const PRODUCT_AUTHORS = Object.freeze(['PraiseZhu', 'praise-qa[bot]']);
export const productAuthor = login => typeof login === 'string'
  && PRODUCT_AUTHORS.some(name => name.toLowerCase() === login.toLowerCase());

export function runProductCheck(card, root, args = []) {
  const { check } = card.product_rules;
  const file = join(realpathSync(root), check);
  if (realpathSync(file) !== file) reject('拒绝通过软链运行产品规则检查');
  const result = spawnSync(process.execPath, [file, ...args], {
    cwd: root, encoding: 'utf8', timeout: 30000,
  });
  if (result.error || result.status !== 0) {
    reject((result.error?.message || result.stderr || result.stdout || '校验异常退出').trim().slice(0, 2048));
  }
  return result.stdout.trim();
}

// 派单允许缺少本地规则。校验与验收则必须报告读取或执行失败。
export function productSummary(card, root, issue, ref, author = issue?.user?.login) {
  if (!card?.product_rules || !root || !productAuthor(author)) return '';
  try {
    const files = toScope(sectionText(splitSections(issue.body), '范围'), ref);
    if (!files.length || files.some(f => f.startsWith('--'))) return '';
    const prefix = '本单命中的生效产品规则：\n';
    const limit = 2048 - Buffer.byteLength(prefix);
    const hits = runProductCheck(card, root, ['--max-bytes', String(limit), '--for-files', ...files]);
    if (!hits) return '';
    return prefix + new TextDecoder().decode(Buffer.from(hits).subarray(0, limit), { stream: true });
  } catch { return ''; }
}

// 临时检出固定提交，避免主工作区的分支或未提交文件影响判定。
export function withProductTree(repoDir, revision, inspect) {
  if (!repoDir) reject('缺少目标仓检出');
  const git = (...args) => execFileSync('git', args, { cwd: repoDir, stdio: 'pipe', timeout: 90000, encoding: 'utf8' }).trim();
  if (revision === 'main') {
    git('fetch', '--no-tags', 'origin', 'refs/heads/main');
    revision = git('rev-parse', 'FETCH_HEAD');
  } else {
    if (!/^[a-f0-9]{40}$/.test(revision)) reject('缺少有效 PR head');
    try { git('cat-file', '-e', revision + '^{commit}'); }
    catch { git('fetch', '--no-tags', 'origin', revision); }
  }
  const base = join(repoDir, '_tmp');
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, 'product-'));
  let added = false;
  try {
    git('worktree', 'add', '--detach', dir, revision);
    added = true;
    return inspect(dir);
  } finally {
    if (added) git('worktree', 'remove', '--force', dir);
    else rmSync(dir, { recursive: true, force: true });
  }
}

// 独立资料只接受已复核的完整内容。即使合法字段中混入指令，也不能进入建议。
const pilots = new Map([
  ['praisezhu/ai-workspace', ['workspace', '44117b027fcaf0b99be9c68fc89db3bbd2835b160b818d38fe2492ff7987122a']],
  ['xindong/cindy-mivo-plugin', ['canvas', 'f0df582b817492d2ff457c67c23832154ce028231f0c59884b7d057dcc6588d2']],
]);

export function readSpecialty(repo, dir = CARDS_DIR) {
  const key = repo.toLowerCase();
  const pilot = pilots.get(key);
  if (!pilot) return null;
  // 基础卡错误沿用原语义，不在可选资料的降级范围内。
  const card = readRepoCard(repo, dir);
  if (!card) return null;
  if (card.repo.toLowerCase() !== key) reject('基础卡仓身份不符');
  const [name, approved] = pilot;
  try {
    const file = join(realpathSync(dir), 'specialties', name + '.json');
    if (realpathSync(file) !== file) return null;
    const data = JSON.parse(readFileSync(file, 'utf8'));
    if (data.repo.toLowerCase() !== key || data.version !== 1) return null;
    const fields = ['id', 'paths', 'responsibility', 'interface', 'owner', 'decision', 'pitfall', 'verify'];
    if (!data.modules.every(m => Object.keys(m).every(k => fields.includes(k)) &&
        fields.every(k => k === 'paths' ? isStrings(m.paths) : typeof m[k] === 'string' && m[k]))) return null;
    return createHash('sha256').update(JSON.stringify(data)).digest('hex') === approved ? data : null;
  } catch {
    return null;
  }
}

// 与原试点共用仓名、批准摘要和字段校验。开关必须由可信调用方传入。
export function knowledgePilot(repo, setting) {
  const name = pilots.get(repo.toLowerCase())?.[0];
  return name && (setting === name || setting === 'workspace,canvas') ? name : null;
}
