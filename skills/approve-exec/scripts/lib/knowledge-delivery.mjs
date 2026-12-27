// @ts-check
import { fitKnowledge } from './knowledge-core.mjs';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { createIndex, query } from './knowledge-index.mjs';
import { knowledgePilot, productAuthor, readSpecialty } from './repo-card.mjs';
import { sectionText, splitSections, toScope } from './issue.mjs';
import { concrete } from './specialty.mjs';

// --knowledge 只由派工方提供本机生效记录，不能从计划、正文、PR 或目标仓解析授权。
// {repo, ref, newTask:true, author, roles:{executor:{specialty:true,product:true}},
//  root, digest, version, named, readOnly}。审测另绑 pr/head/scope，预览 ref 为计划 key/task.id。
export function localKnowledge(file) {
  if (!file) return undefined;
  try {
    if (!isAbsolute(file)) return null;
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > 1024 * 1024) return null;
    return JSON.parse(readFileSync(file, 'utf8')) ?? null;
  } catch {
    return null;
  }
}

const focus = {
  build: ['decision'], lead: ['decision'], executor: ['interface', 'pitfall'],
  reviewer: ['decision', 'interface'], tester: ['pitfall', 'verify'], acceptance: ['decision', 'verify'],
};
const label = { decision: '决定', interface: '接口', pitfall: '风险', verify: '反例核对' };

function compact(index, role, source, modules) {
  const header = listed => [
    '任务知识 ' + role + ' 来源 ' + source + '（不改变授权、范围和验收）',
    '查询版本 ' + index.version + ' 总数' + index.items.length + ' 未列' + (index.items.length - listed)
      + ' 冲突' + index.conflicts.length + ' 缺失' + index.missing.length + ' 待核' + index.uncertain.length,
    '按版本和编号或分页向原派工方取片段，无法回读时待核。',
  ].join('\n');
  const alerts = [
    ...index.conflicts.map(id => '冲突 ' + id), ...index.missing.map(id => '缺失 ' + id),
    ...index.uncertain.map(id => '待核 ' + id),
  ];
  const line = item => {
    const module = modules.get(item.key);
    const detail = module ? focus[role].map(k => label[k] + '：' + module[k]).join('。') : '';
    return '\n' + (item.required ? '必读' : '候选') + ' ' + item.mode + ' ' + item.key
      + '@' + item.revision + ' ' + item.file + (detail ? ' ' + detail : '');
  };
  // 原分发先按加入前的未列数试放，计数跨十位时也沿用这一字节预留。
  const rows = fitKnowledge(index.items, 2046, prefix =>
    header(Math.max(0, prefix.length - 1)) + prefix.map(line).join(''), { monotonic: true });
  if (!rows) throw new RangeError('分发标题超限');
  const body = header(rows.items.length) + rows.items.map(line).join('');
  // 即使下一条正文放不下，仍尝试按原顺序附上较短的提示。
  return fitKnowledge(alerts, 2046, prefix => [body, ...prefix].join('\n'), { monotonic: true }).text;
}

// 默认不读详情。无工具时由原派工方带同一角色、实时授权和包内版本重取一页。
export function delivery({ knowledge: k, repo, ref, role, setting, author, scope, body, changed = [], pr, head }, page) {
  try {
    if (!k || k.newTask !== true || k.repo !== repo || !ref || k.ref !== ref ||
        !Object.hasOwn(focus, role) || !knowledgePilot(repo, setting) ||
        !productAuthor(author) || k.author !== author) return null;
    const access = k.roles?.[role];
    if (access?.product !== true && access?.specialty !== true) return null;
    if (role === 'reviewer' || role === 'tester') {
      if (!Number.isSafeInteger(pr) || k.pr !== pr || !/^[a-f0-9]{40}$/.test(head) || k.head !== head) return null;
      scope = k.scope;
    }
    if (body !== undefined) {
      const sections = splitSections(body);
      if (sections.filter(s => s.heading.startsWith('范围')).length !== 1) return null;
      scope = toScope(sectionText(sections, '范围'), ref);
    }
    if (!Array.isArray(scope) || !scope.every(p => typeof p === 'string')) return null;
    // 与原试点一样只取明确文件。未展开的 glob 不能触发额外路径读取。
    scope = scope.filter(concrete);
    if (!scope.length || scope.length > 200) return null;
    const product = access.product === true;
    const specialty = access.specialty === true;
    if (product && !isAbsolute(k.root)) return null;
    const grant = { repo, role, author, setting, workflow: 'task', product, specialty,
      version: k.version, digest: k.digest };
    const task = { scope, changed, readOnly: k.readOnly ?? [], named: product ? k.named ?? [] : [] };
    const index = createIndex(k.root).read(grant, task);
    if (!index.items.length && !index.missing.length && !index.conflicts.length && !index.uncertain.length) return null;
    const data = specialty ? readSpecialty(repo) : null;
    if (specialty && !data) return null;
    const modules = new Map(data?.modules.map(m => ['specialty:' + m.id, m]));
    // 来源版本跨同权限角色可比。查询版本仍绑定具体受众与命中结果。
    const source = createHash('sha256').update(JSON.stringify([repo, product && k.version,
      product && k.digest, data])).digest('hex');
    if (page) {
      if (page.version !== index.version) return null;
      const result = query(index, page);
      return { ...result, source, items: result.items.map(item => {
        const m = modules.get(item.key);
        if (!m) return item;
        return { ...item, hints: Object.fromEntries(focus[role].map(key => [key, m[key]])) };
      }) };
    }
    return { source, version: index.version, text: compact(index, role, source, modules) };
  } catch {
    return null;
  }
}

// 原渠道回读时仅返回定位片段，不回传授权记录。不可用不能推断为没有规则。
export function fragment(request, page) {
  const detail = page?.version && delivery(request, page);
  if (!detail) return { pending: true, text: '资料待核，请原派工方复核来源、权限与版本。' };
  return { pending: false, detail };
}
