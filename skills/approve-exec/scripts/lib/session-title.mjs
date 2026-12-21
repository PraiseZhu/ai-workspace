// @ts-check
export class RunError extends Error {
  constructor(message) {
    super(message);
    this.code = 'RUN';
  }
}
const reject = (msg) => { throw new RunError(msg); };


const HAN_RE = /\p{Script=Han}/u;
const TAG_RE = /^(\[[^\]]*\]|【[^】]*】)\s*/;
/** 人话任务名最多几个字：前面还有「#PR号-」、后面还有「丨MMDD」，侧栏一行要放得下。 */
export const TASK_NAME_MAX = 14;

/** issue 标题 → 人话任务名：去掉开头的 [子1/3]、[回归]、【…】 标签，取冒号前一段，去掉括号补充，截到第一个逗号或分号。 */
export function toTaskName(title) {
  let s = String(title ?? '').trim();
  while (TAG_RE.test(s)) s = s.replace(TAG_RE, '');
  s = s.split(/[：:]/)[0];
  s = s.replace(/（[^）]*(）|$)|\([^)]*(\)|$)/g, '');
  s = s.split(/[，,；;。]/)[0];
  return s.replace(/\s+/g, ' ').trim();
}

function taskNameProblem(name) {
  if (!HAN_RE.test(name)) return '没有中文';
  if ([...name].length > TASK_NAME_MAX) return `${[...name].length} 个字，超过 ${TASK_NAME_MAX} 个`;
  if (/[丨\r\n]/.test(name)) return '含「丨」或换行';
  if (name.startsWith('#')) return '以 # 开头';
  return null;
}

/**
 * 会话标题 #<PR号>-<人话任务名>丨<MMDD>，日期按 Asia/Shanghai（用户 2026-11-04 定）。
 * 还没有 PR 时不带「#<PR号>-」，owner 开出 PR 后用 set_current_session_title 自己补上。
 * 不写项目名：会话放进目标仓的项目分栏（request.project_path），分栏就是项目。
 */
/**
 * @param {object} item
 * @param {Date} now
 * @param {{pr?: number, name?: string}} [options]
 */
export function sessionTitle(item, now, { pr = null, name } = {}) {
  const task = name === undefined ? toTaskName(item.title) : String(name).trim();
  const problem = taskNameProblem(task);
  if (problem) {
    reject(name === undefined
      ? `从 ${item.ref ?? `#${item.number}`} 的标题「${item.title}」提不出人话任务名（「${task}」${problem}）：prepare 加 --name "<不超过 ${TASK_NAME_MAX} 个字的中文短名>"`
      : `--name「${task}」不能当会话标题：${problem}`);
  }
  return `${pr ? `#${pr}-` : ''}${task}丨${mmdd(now)}`;
}

/**
 * lead 会话标题 lead-<总 issue 功能名>丨<MMDD>，日期按 Asia/Shanghai（用户 2026-12-08 定）。
 * 功能名规则与执行会话一致：去开头 [总] 等标签、含中文、不超过 14 个字、不含「丨」和换行；不写项目名。
 */
/**
 * @param {object} item
 * @param {Date} now
 * @param {{name?: string}} [options]
 */
export function leadSessionTitle(item, now, { name } = {}) {
  const task = name === undefined ? toTaskName(item?.title) : String(name).trim();
  const problem = taskNameProblem(task);
  if (problem) {
    reject(name === undefined
      ? `从 ${item?.ref ?? `#${item?.number}`} 的标题「${item?.title ?? ''}」提不出人话功能名（「${task}」${problem}）：加 --name "<不超过 ${TASK_NAME_MAX} 个字的中文短名>"`
      : `--name「${task}」不能当 lead 会话标题：${problem}`);
  }
  return `lead-${task}丨${mmdd(now)}`;
}

function mmdd(now) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit' })
    .formatToParts(new Date(now));
  return `${parts.find((p) => p.type === 'month').value}${parts.find((p) => p.type === 'day').value}`;
}
