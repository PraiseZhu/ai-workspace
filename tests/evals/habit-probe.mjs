import { gradeRun } from './run-evals.mjs';
import { enabled } from '../../sync/habit-targets.mjs';

const cases = new Map([
  ['编号列表', /^1\. 甲\n2\. 乙$/u],
  ['项目符号', /^- 甲\n- 乙$/u],
  ['短日期', /^2001-02-03$/u],
  ['长日期', /^2001年2月3日$/u],
]);

// Approved synthetic responses only. The retry must use a disposable draft.
export async function probe(target, preference, run, retry) {
  if (!enabled(target)) return 'disabled';
  const pattern = cases.get(preference);
  if (!pattern || !run || run.resultEvent?.is_error !== false || typeof run.finalText !== 'string' ||
      !Array.isArray(run.toolCalls) || run.toolCalls.length !== 0) return 'stop';
  const expect = { must_call: [], must_not_call: [], first_paragraph_regex: [], answer_regex: [pattern.source] };
  const finalText = run.finalText.replace(/\r\n/g, '\n').replace(/\n$/, '');
  if (gradeRun({ expect }, { ...run, finalText }).passed) return 'pass';
  if (!retry) return 'drift';
  try {
    const result = await probe(target, preference, await retry(preference));
    return result === 'pass' ? 'recovered' : 'stop';
  } catch {
    return 'stop';
  }
}
