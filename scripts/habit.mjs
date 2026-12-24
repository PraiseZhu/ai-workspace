import { isMain } from '../skills/approve-exec/scripts/lib/common.mjs';
import { enabled, localTarget } from '../sync/habit-targets.mjs';
import { readFileSync } from 'node:fs';

// Only a complete, direct correction may produce a write plan. No raw text in output.
export function classify({ text, source, role, readOnly }) {
  if (source !== 'owner' || role !== 'lead' || readOnly !== false || typeof text !== 'string') {
    return { action: 'ignore' };
  }
  if (/权限|认证|安全|密钥|授权|跳过|绕过|免审|删除|推送|部署|执行命令/.test(text)) {
    return { action: 'confirm' };
  }
  const match = text.trim().match(/^(本项目|这个项目|所有项目)?[，, ]?(?:请)?(以后|今后|记住[：:]?|我习惯|我希望以后|别再用段落了，以后|撤回|取消)(?:都)?(?:在)?(回复|回答|总结|摘要|列举|清单|日期)?(?:时)?(?:请)?(?:改用|用|使用|改成|采用)?(编号列表|有序列表|项目符号|无序列表|列表偏好|短日期|长日期|日期偏好)[。！!]?$/u);
  if (!match) return { action: 'review' };
  const [, area, verb, context, value] = match;
  const scope = area && area !== '所有项目' ? 'project' : 'user';
  const date = value.includes('日期');
  const summary = ['总结', '摘要'].includes(context);
  if ((date && context && context !== '日期') || (!date && context === '日期')) return { action: 'review' };
  const key = date ? 'date' : summary ? 'summary-list' : 'list';
  const remove = /撤回|取消/.test(verb);
  if (remove !== value.endsWith('偏好')) return { action: 'review' };
  const canonical = { 有序列表: '编号列表', 无序列表: '项目符号' }[value] ?? value;
  return { action: remove ? 'remove' : 'set', scope, type: scope, key, value: remove ? null : canonical };
}

function checked(key, value) {
  const allowed = key === 'date' ? ['短日期', '长日期']
    : ['list', 'summary-list'].includes(key) ? ['编号列表', '项目符号'] : [];
  if (value !== null && !allowed.includes(value)) throw Error('unknown state');
  return value;
}

// The host binds one current project and account. Missing must be explicit null.
// read returns a managed value or throws on conflicts, ambiguity and offline errors.
export async function reconcile(event, memory, target = localTarget()) {
  if (!enabled(target)) return 'disabled';
  const plan = classify(event);
  const { action, scope, key, value } = plan;
  if (!key) return action;
  const previous = checked(key, await memory.read(scope, key));
  if (previous === value) return 'unchanged';
  if (await memory.read(scope, key) !== previous) throw Error('concurrent edit');
  await memory.change(scope, key, previous, value);
  if (await memory.read(scope, key) !== value) throw Error('verification failed');
  return value === null ? 'removed' : previous === null ? 'created' : 'updated';
}

export async function inherit(memory, key, target = localTarget()) {
  if (!enabled(target)) return null;
  for (const scope of ['project', 'user']) {
    for (const candidate of key === 'summary-list' ? [key, 'list'] : [key]) {
      const value = checked(candidate, await memory.read(scope, candidate));
      if (value !== null) return value;
    }
  }
  return null;
}

if (isMain(import.meta.url)) {
  try {
    if (!enabled(localTarget())) console.log('disabled');
    else if (process.argv[2] === '--check') console.log('enabled');
    else console.log(JSON.stringify(classify(JSON.parse(readFileSync(0, 'utf8')))));
  } catch {
    process.exitCode = 2;
  }
}
