// 只消费 get_task_digest 的 current_route，不能从计划路由推断实际来源。
export function seat(route, role = '作者') {
  const clean = value => typeof value === 'string' ? value.trim().toLowerCase() : '';
  const model = clean(route?.model).split('/').at(-1);
  const harness = clean(route?.harness).replace(/^(antigravity|agy)$/, 'acp');
  if (!['acp', 'codex', 'pi', 'cc'].includes(harness) ||
      !model || /^(unknown|null|undefined|auto|default|n\/a|-)$/.test(model)) {
    throw new Error(`缺少${role}真实模型或 harness，请用 get_task_digest 补齐 current_route`);
  }
  return { model, harness };
}

export function assertIndependent(author, reviewer) {
  const a = seat(author);
  const b = seat(reviewer, '审查员');
  const conflicts = ['model', 'harness'].filter(k => a[k] === b[k]);
  if (conflicts.length) {
    const next = a.harness === 'codex' ? 'Antigravity' : 'Codex';
    throw new Error(`撞车：${conflicts.join('、')} 相同，请换 ${next} 的不同模型再审`);
  }
}
