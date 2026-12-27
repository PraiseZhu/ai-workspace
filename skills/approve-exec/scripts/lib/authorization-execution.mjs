// @ts-check
// 只能由宿主在进程内绑定。请求、派发消息和 CLI 都不能提供读取器或提交器。
import { isDeepStrictEqual } from 'node:util';
import { verifyCharterAuthorization } from '../charter.mjs';

const pending = reason => ({ status: 'pending', reason, entry: null });
const deny = reason => ({ status: 'deny', reason, entry: null });
const mergeActions = new Set(['admin-merge', 'no-ci']);
const nonempty = s => typeof s === 'string' && s.trim().length > 0;

// 同一对象的未知结果不随执行者、原件引用、重启或新提交而重置。
function operationKey({ action, repo, target }) {
  // GitHub PR 引用不区分大小写，分支和文件路径仍须精确匹配。
  const merge = mergeActions.has(action);
  return JSON.stringify([merge ? 'merge' : action, repo.toLowerCase(), merge ? target.toLowerCase() : target]);
}

function inspect(request, host, expectedSheet = undefined) {
  const key = operationKey(request);
  const receipt = host.lookup(key);
  if (receipt !== 'absent') return { result: pending('reconcile-first') };
  const state = host.inspect(structuredClone(request));
  if (!state || !nonempty(state.version)) return { result: pending('missing-state') };
  if (expectedSheet !== undefined && !isDeepStrictEqual(state.charter?.authorization, expectedSheet))
    return { result: deny('charter-changed') };
  const fields = ['root', 'operator', 'taskVersion', 'repo', 'target', 'action', 'revision', 'conditions'];
  if (!fields.every(k => isDeepStrictEqual(request[k], state[k])) || state.inScope !== true ||
      state.gatesPassed !== true) return { result: deny('scope-or-gate') };
  if (mergeActions.has(request.action)) {
    const { task, base, head } = request.scope ?? {};
    if (!nonempty(task) || !nonempty(base) || head !== request.revision || state.base !== base ||
        task !== state.task || state.open !== true || state.draft !== false ||
        state.reviewHead !== head || state.testHead !== head) return { result: deny('refresh-review') };
  }
  const result = verifyCharterAuthorization(state.charter,
    { ...request, evidence: state.evidence }, ref => host.readOriginal(ref));
  return { result, key, version: state.version };
}

export function checkException(request, host, expectedSheet = undefined) {
  if (!host) return pending('source-unavailable');
  try { return inspect(structuredClone(request), host, expectedSheet).result; }
  catch { return pending('source-unavailable'); }
}

export function exceptionBasis(request, host, expectedSheet = undefined) {
  const result = checkException(request, host, expectedSheet);
  return result.status === 'allow' ? '照单做，依据授权单第' + result.entry + '条 ' + request.action : null;
}

// 最终提交仅交给已具备原子去重的宿主。它必须比较版本（含撤销、门禁、目标），
// 在产生副作用前持久占位，同一 key 只执行一次。未知回执只能查询，不能释放占位。
export function submitException(request, host) {
  try {
    const copy = structuredClone(request);
    const { result, key, version } = inspect(copy, host);
    if (result.status !== 'allow') return result;
    if (typeof host.submitOnce !== 'function') return pending('missing-atomic-submit');
    const { root, operator, action, repo, target, revision, taskVersion, ref, conditions, requestedAt } = copy;
    const outcome = host.submitOnce({ key, version, root, operator, action, repo, target, revision,
      taskVersion, ref, conditions, requestedAt, entry: result.entry });
    if (outcome === 'stale') return deny('refresh-state');
    return outcome === 'confirmed' ? { ...result, status: 'confirmed' } : pending('reconcile-first');
  } catch { return pending('reconcile-first'); }
}
