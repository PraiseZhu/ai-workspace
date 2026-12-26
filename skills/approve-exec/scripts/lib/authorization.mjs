// @ts-check
// 只处理例外。宿主在进程边界绑定读取器，绝不从请求中反序列化读取能力。
import { isDeepStrictEqual } from 'node:util';

const deny = reason => ({ status: 'deny', entry: null, reason });
const pending = reason => ({ status: 'pending', entry: null, reason });
const atom = s => typeof s === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:/#@-]*$/.test(s);
const instant = n => Number.isSafeInteger(n) && n > 0;
const repository = s => atom(s) && /^[\w-]+\/[\w.-]+$/.test(s) && !/\/\.{1,2}$/.test(s);
const actions = new Set(['admin-merge', 'change-ci', 'no-ci', 'local-gate',
  'skip-gate', 'deploy', 'publish', 'pay', 'external-message']);

function validTarget(action, target) {
  if (action !== 'change-ci') return atom(target);
  return typeof target === 'string' && target.split('/').every(part =>
    /^[A-Za-z0-9_.-]+$/.test(part) && part !== '.' && part !== '..');
}

// GitHub 仓名和 PR 引用不区分大小写，文件路径和分支仍须精确匹配。
function sameObject(a, b) {
  if (a.action !== b.action || a.repo.toLowerCase() !== b.repo.toLowerCase()) return false;
  if (['admin-merge', 'no-ci'].includes(a.action))
    return a.target.toLowerCase() === b.target.toLowerCase();
  return a.target === b.target;
}

function validScope(s) {
  if (['admin-merge', 'no-ci'].includes(s?.action)) {
    if (!atom(s.target) || !s.target.startsWith(s.repo + '#')
      || !/^[1-9]\d*$/.test(s.target.slice(s.repo.length + 1))
      || !/^[a-f0-9]{40}$/.test(s.revision)) return false;
  }
  return s && actions.has(s.action) && repository(s.repo) && validTarget(s.action, s.target)
    && atom(s.revision) && s.revision !== 'latest'
    && Array.isArray(s.conditions) && s.conditions.length > 0
    && Array.from(s.conditions).every(atom);
}

// 原件采用无歧义的显式指令。自然语言无法保真解析时由宿主报告缺口，不能靠关键词推断。
function confirmed(original, grant) {
  const payload = JSON.stringify(grant);
  if (original.kind === 'direct') return original.text === '批准执行例外 ' + payload;
  if (original.kind !== 'answer') return false;
  const q = original.question;
  return q?.kind === 'confirmation' && atom(q.id) && original.replyTo === q.id
    && instant(q.at) && q.at <= original.at && q.root === grant.root
    && q.text === '是否批准执行例外 ' + payload + '？'
    && isDeepStrictEqual(q.options, ['批准上述例外', '拒绝'])
    && original.selected === 0 && original.text === q.options[0];
}

export function verifyAuthorization(request, readOriginal) {
  try {
    const r = structuredClone(request);
    if (!validScope(r) || !atom(r.ref) || !atom(r.operator) || !atom(r.taskVersion)
      || !atom(r.root) || !/^[\w-]+\/[\w.-]+#[1-9]\d*$/.test(r.root)
      || !instant(r.requestedAt)) return deny('invalid-request');
    if (typeof readOriginal !== 'function') return pending('source-unavailable');

    // 一次快照同时回读原件与当前对象，不能用调用者提供的最新状态替代。
    const snapshot = readOriginal(r.ref);
    if (!snapshot || typeof snapshot.then === 'function') return pending('source-unavailable');
    const { owner, original, current } = structuredClone(snapshot);
    if (!atom(owner) || !original || !current) return pending('missing-context');
    const { grant: g, at } = original;
    if (original.ref !== r.ref || original.author !== owner || original.origin !== 'human-input'
      || original.root !== r.root || !instant(at)) return deny('wrong-source');
    if (!g || !original.text || (original.kind === 'answer' && !original.question))
      return pending('missing-context');
    if (!isDeepStrictEqual(Object.keys(g).sort(), ['entries', 'from', 'operator', 'root', 'taskVersion', 'until'])
      || !confirmed(original, g)) return deny('not-explicit');
    if (g.root !== r.root || g.operator !== r.operator || g.taskVersion !== r.taskVersion
      || current.requestedAt !== r.requestedAt || current.root !== r.root || current.operator !== r.operator || current.taskVersion !== r.taskVersion)
      return deny('wrong-task');
    const now = Date.now();
    if (!instant(g.from) || !instant(g.until) || Math.max(at, g.from) > r.requestedAt
      || r.requestedAt > now || now >= g.until) return deny('outside-window');
    if (!Array.isArray(g.entries) || !g.entries.length || !Array.from(g.entries).every(validScope))
      return deny('invalid-scope');
    const scope = { action: r.action, repo: r.repo, target: r.target, revision: r.revision, conditions: r.conditions };
    const matches = g.entries.flatMap((e, i) => isDeepStrictEqual(e, scope) ? [i + 1] : []);
    if (matches.length !== 1) return deny('scope-mismatch');
    if (!Array.isArray(current.decisions)) return pending('missing-state');
    if (!Array.from(current.decisions).every(d => d && atom(d.action) && repository(d.repo)
      && validTarget(d.action, d.target) && atom(d.state))) return pending('missing-state');
    const latest = current.decisions.filter(d => sameObject(d, r));
    if (!latest.length) return pending('missing-state');
    if (latest.length !== 1) return deny('conflict');
    const [d] = latest;
    if (d.state !== 'active' || d.ref !== r.ref || d.revision !== r.revision
      || !isDeepStrictEqual(d.conditions, r.conditions)) return deny('inactive');
    return { status: 'allow', entry: matches[0], reason: 'explicit-grant' };
  } catch {
    return pending('source-unavailable');
  }
}
