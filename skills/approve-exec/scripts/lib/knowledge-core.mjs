// @ts-check
// 调用方先核实来源与权限。key 必须包含领域、许可分区及稳定事件编号。
// 仅接受适配代码提供的策略，不从事件取函数。
export function mergeEvidence(existing, incoming, { key, equal }) {
  const seen = new Map();
  const duplicates = [], conflicts = [];
  for (const batch of [existing, incoming]) {
    for (const next of batch) {
      const id = key(next);
      if (typeof id !== 'string' || !id.trim()) throw new TypeError('缺少事件标识');
      if (!seen.has(id)) {
        seen.set(id, next);
        continue;
      }
      const first = seen.get(id);
      if (equal(first, next) === true) duplicates.push(next);
      else conflicts.push({ first, next });
    }
  }
  return { events: [...seen.values()], duplicates, conflicts };
}

// 只比较已授权视图。撤销后调用方应传 null。
export function checkView(expected, current) {
  return ['version', 'audience'].every(k =>
    typeof expected?.[k] === 'string' && expected[k].trim() !== '' && expected[k] === current?.[k]);
}

// render 包含标题、分隔和未列提示。首项超限时不跳过它另选后项。
// 仅当调用方能保证每加一项总字节数不减时，才可首次超限即停止。
// 通用渲染可能移除未列提示，因而要继续检查后续前缀。
export function fitKnowledge(items, budget, render, { monotonic = false } = {}) {
  if (!Number.isSafeInteger(budget) || budget < 0) throw new RangeError('无效字节预算');
  let best = null;
  for (let n = 0; n <= items.length; n++) {
    const prefix = items.slice(0, n);
    const omitted = items.length - n;
    const text = render(prefix, omitted);
    const bytes = Buffer.byteLength(text);
    if (bytes <= budget) best = { items: prefix, text, bytes, omitted };
    else if (monotonic) break;
  }
  return best;
}
