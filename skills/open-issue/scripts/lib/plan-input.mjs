import { isDeepStrictEqual } from 'node:util';
import { protectedPath } from '../../../../scripts/gates/governance-scope.mjs';
import { parseUiTier } from '../../../approve-exec/scripts/lib/issue.mjs';
import { DOC_GLOBS, TEST_GLOBS, matchGlob } from '../../../approve-exec/scripts/lib/pr-checks.mjs';
import { validAuthorization } from '../../../approve-exec/scripts/charter.mjs';
import { classifyExecKind, checkDeclaredKind } from '../../../approve-exec/scripts/lib/exec-kind.mjs';
import { readRepoCard } from '../../../approve-exec/scripts/lib/repo-card.mjs';

const shared = 'repo title goal reason exclude sc authorization';
const rootKeys = shared+' key priority tasks hold recordOnly decisions live related origin';
const taskKeys = shared+' id base env danger kind ui mockup files readOnly refs questions uses wait after backport';
const originKeys = 'version planVersion previousVersion changed privateRef privateMarkers items additions';
const originItemKeys = 'id version kind expected targets dependsOn reason owner trigger destination privateNote';
const originTargetKeys = 'task section sc repo requires';
const originAdditionKeys = 'task section sc basis';
const line = s => typeof s === 'string' && s.trim() && !/[\r\n]/.test(s);
const array = a => Array.isArray(a) ? a : [];
const record = x => x && typeof x === 'object' && !Array.isArray(x);
const path = p => line(p) && !/[`\\]|^\/|(^|\/)\.\.(\/|$)/.test(p);

export const ENGINEERING_KINDS = Object.freeze(['scope', 'prohibition', 'acceptance', 'evidence', 'precondition', 'stop', 'requirement']);
export const DEFERRED_KINDS = Object.freeze(['non_engineering', 'unmet_condition', 'needs_approval']);
export const ORIGIN_KINDS = Object.freeze([...ENGINEERING_KINDS, ...DEFERRED_KINDS]);
export const ORIGIN_SECTIONS = Object.freeze(['goal', 'scope', 'exclude', 'danger', 'sc', 'deps', 'env', 'live', 'decisions']);
export const KIND_SECTIONS = Object.freeze({
  scope: ['scope', 'exclude', 'goal'],
  prohibition: ['exclude', 'danger', 'sc', 'decisions'],
  acceptance: ['sc', 'live', 'env'],
  evidence: ['sc', 'env', 'live'],
  precondition: ['deps', 'sc', 'env', 'live', 'decisions'],
  stop: ['danger', 'exclude', 'sc', 'deps', 'live', 'decisions'],
  requirement: [...ORIGIN_SECTIONS],
});

const PARENT_ONLY_SECTIONS = new Set(['live', 'decisions']);
const CHILD_ONLY_SECTIONS = new Set(['danger', 'deps', 'env']);

export function originPrivateMarkers(origin) {
  if (!record(origin)) return [];
  const raw = [];
  if (typeof origin.privateRef === 'string' && origin.privateRef.trim()) raw.push(origin.privateRef.trim());
  for (const m of array(origin.privateMarkers)) {
    if (typeof m === 'string' && m.trim()) raw.push(m.trim());
  }
  return [...new Set(raw)];
}

export function fields(value, keys, flags, label) {
  if (!record(value)) return [label+' 请填对象'];
  const errors = [];
  for (const key of Object.keys(value)) {
    if (!keys.split(' ').includes(key)) errors.push(label+'.'+key+' 未知字段，请按开单说明迁移');
    if (flags.includes(key) && typeof value[key] !== 'boolean') errors.push(label+'.'+key+' 必须是布尔值 true 或 false');
  }
  return errors;
}

function validateDecisions(value) {
  if (value === undefined || (typeof value === 'string' && value.trim())) return [];
  if (!Array.isArray(value) || !value.length) return ['decisions 请填非空文本或非空决策数组'];
  const errors = [];
  for (const [i,row] of value.entries()) {
    const label = 'decisions['+i+']';
    if (!record(row)) {
      errors.push(label+' 请填决策对象');
      continue;
    }
    for (const key of ['date','decision','who','basis']) {
      if (!line(row[key])) errors.push(label+'.'+key+' 请填非空单行文本');
    }
    if (!['产品','技术','流程'].includes(row.type)) errors.push(label+'.type 请选择产品、技术或流程');
  }
  return errors;
}

function validateStandaloneOuter(plan, task) {
  const errors = [];
  for (const key of ['goal', 'reason', 'exclude']) {
    if (plan[key] === undefined) continue;
    if (typeof plan[key] !== 'string' || !plan[key].trim()) {
      errors.push(`独立单外层 plan.${key} 无效，请删除外层字段并在 tasks[0].${key} 填写`);
      continue;
    }
    if (typeof task[key] !== 'string' || !task[key].trim()) {
      errors.push(`独立单按任务项取值，外层 plan.${key} 独有内容不得静默忽略，请迁入 tasks[0].${key}`);
    } else if (plan[key].trim() !== task[key].trim()) {
      errors.push(`独立单外层 plan.${key} 与 tasks[0].${key} 冲突，请合并到 tasks[0].${key} 后删除外层或保持一致`);
    }
  }
  if (plan.sc !== undefined) {
    if (!Array.isArray(plan.sc) || !plan.sc.length || !plan.sc.every(s => typeof s === 'string' && s.trim() && !/[\r\n]/.test(s))) {
      errors.push('独立单外层 plan.sc 格式无效，请迁入 tasks[0].sc 并写成非空单行字符串数组');
    } else if (!Array.isArray(task.sc) || !task.sc.length) {
      errors.push('独立单按任务项取值，外层 plan.sc 独有验收不得静默忽略，请迁入 tasks[0].sc');
    } else if (task.sc.every(s => typeof s === 'string' && s.trim())) {
      const outerNorm = plan.sc.map(s => s.trim());
      const taskNorm = task.sc.map(s => s.trim());
      if (!isDeepStrictEqual(outerNorm, taskNorm)) {
        errors.push('独立单外层 plan.sc 与 tasks[0].sc 不一致（含外层独有或冲突验收），请合并到 tasks[0].sc 后删除外层或保持一致');
      }
    }
  }
  return errors;
}

function validateOriginTarget(target, label, { itemId, itemKind, tasks, taskMap, planRepo, isSingle, isAddition = false }) {
  const errors = [];
  const allowedKeys = isAddition ? originAdditionKeys : originTargetKeys;
  errors.push(...fields(target, allowedKeys, [], label));
  if (!record(target)) return errors;

  const taskId = target.task;
  if (!line(taskId)) {
    errors.push(`${label}.task 请填承接任务编号${isSingle ? '' : '或 root'}`);
  } else if (taskId === 'root') {
    if (isSingle) {
      const onlyId = tasks[0]?.id ?? 'tasks[0]';
      errors.push(`独立单无单独总单，${itemId ? `原要求 ${itemId} ` : ''}${label}.task 请填 ${onlyId}（错误归属）`);
    }
  } else if (!taskMap.has(taskId)) {
    errors.push(`${itemId ? `原要求 ${itemId} ` : ''}${label}.task 承接任务 ${taskId} 不存在（错误归属）`);
  }

  if (!isAddition && target.repo !== undefined) {
    if (!line(target.repo) || !/^[\w.-]+\/[\w.-]+$/.test(target.repo)) {
      errors.push(`${label}.repo 请填 owner/repo`);
    } else {
      const actualRepo = taskId === 'root' ? planRepo : taskMap.get(taskId)?.repo;
      if (typeof actualRepo === 'string' && actualRepo.toLowerCase() !== target.repo.toLowerCase()) {
        errors.push(`${itemId ? `原要求 ${itemId} ` : ''}${label}.repo 目标仓 ${target.repo} 与任务实际仓 ${actualRepo} 不符（错误归属）`);
      }
    }
  }

  const sec = target.section;
  if (!line(sec)) {
    errors.push(`${label}.section 请填承接段落`);
  } else if (sec === 'refs') {
    errors.push(`${itemId ? `原要求 ${itemId} ` : ''}${label}.section 不能只放入参考段（refs），只把编号放入参考段不算满足（错误归属）`);
  } else if (!ORIGIN_SECTIONS.includes(sec)) {
    errors.push(`${label}.section 必须是 ${ORIGIN_SECTIONS.join('、')} 之一（错误归属）`);
  } else {
    if (taskId === 'root' && !isSingle && CHILD_ONLY_SECTIONS.has(sec)) {
      errors.push(`${itemId ? `原要求 ${itemId} ` : ''}总单无 ${sec} 段，${label} 请落到对应子任务（错误归属）`);
    }
    if (!isSingle && taskId !== 'root' && taskMap.has(taskId) && PARENT_ONLY_SECTIONS.has(sec)) {
      errors.push(`${itemId ? `原要求 ${itemId} ` : ''}子单无 ${sec} 段，${label} 请落到 root（错误归属）`);
    }
    if (!isAddition && itemKind && KIND_SECTIONS[itemKind] && !KIND_SECTIONS[itemKind].includes(sec)) {
      errors.push(`原要求 ${itemId}（${itemKind}）不应落在 ${sec} 段，允许段落：${KIND_SECTIONS[itemKind].join('、')}（错误归属）`);
    }
  }

  if (sec === 'sc') {
    if (!Number.isInteger(target.sc) || target.sc < 1) {
      errors.push(`${label}.sc 请填正整数验收项编号（从 1 开始）`);
    }
  } else if (target.sc !== undefined) {
    errors.push(`${label}.sc 仅在 section 为 sc 时填写`);
  }

  if (!isAddition && target.requires !== undefined) {
    if (sec !== 'deps') {
      errors.push(`${label}.requires 仅在 section 为 deps 时填写`);
    } else if (!line(target.requires) || !taskMap.has(target.requires) || target.requires === taskId) {
      errors.push(`${label}.requires 须指向另一项有效上游任务编号（错误归属）`);
    }
  }

  if (isAddition && !line(target.basis)) {
    errors.push(`${label}.basis 请填新增工作依据`);
  }
  return errors;
}

export function validateOrigin(plan) {
  const origin = plan?.origin;
  if (origin === undefined) return [];
  const errors = fields(origin, originKeys, [], 'origin');
  if (!record(origin)) return errors;

  const tasks = array(plan.tasks).filter(record);
  const taskMap = new Map(tasks.filter(t => line(t.id)).map(t => [t.id, t]));
  const isSingle = tasks.length === 1;

  if (!line(origin.version)) errors.push('origin.version 请填已确认原件版本');
  if (origin.planVersion !== undefined) {
    if (!line(origin.planVersion)) errors.push('origin.planVersion 请填非空单行版本号');
    else if (line(origin.version) && origin.planVersion.trim() !== origin.version.trim()) {
      errors.push(`origin.planVersion（${origin.planVersion}）与已确认原件版本 origin.version（${origin.version}）不一致（错版）`);
    }
  }
  if (origin.previousVersion !== undefined && !line(origin.previousVersion)) {
    errors.push('origin.previousVersion 请填非空单行版本号');
  }
  if (origin.privateRef !== undefined && (typeof origin.privateRef !== 'string' || !origin.privateRef.trim())) {
    errors.push('origin.privateRef 请填非空文本');
  }
  if (origin.privateMarkers !== undefined) {
    if (!Array.isArray(origin.privateMarkers) || !origin.privateMarkers.every(m => typeof m === 'string' && m.trim())) {
      errors.push('origin.privateMarkers 请填非空字符串数组');
    }
  }

  if (!Array.isArray(origin.items) || !origin.items.length) {
    errors.push('origin.items 请填非空原要求数组');
    return errors;
  }

  const seenIds = new Map();
  for (const [i, item] of origin.items.entries()) {
    const label = `origin.items[${i}]`;
    errors.push(...fields(item, originItemKeys, [], label));
    if (!record(item)) continue;

    if (!line(item.id) || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(item.id)) {
      errors.push(`${label}.id 请填稳定唯一编号（字母数字、点、下划线或短横线）`);
    } else {
      const key = item.id.toLowerCase();
      if (seenIds.has(key)) errors.push(`${label}.id 重复编号 ${item.id}（与 ${seenIds.get(key)} 冲突）`);
      else seenIds.set(key, label);
    }

    if (item.version !== undefined) {
      if (!line(item.version)) errors.push(`${label}.version 请填非空单行版本号`);
      else if (line(origin.version) && item.version.trim() !== origin.version.trim()) {
        errors.push(`原要求 ${item.id ?? label} 版本 ${item.version} 与已确认原件版本 ${origin.version} 不一致（错版）`);
      }
    }

    if (!ORIGIN_KINDS.includes(item.kind)) {
      errors.push(`${label}.kind 必须是 ${ORIGIN_KINDS.join('、')} 之一`);
    }
    if (!line(item.expected)) {
      errors.push(`${label}.expected 请填可公开的原件预期（单行文本）`);
    }
    if (item.privateNote !== undefined && typeof item.privateNote !== 'string') {
      errors.push(`${label}.privateNote 请填文本`);
    }
    if (item.dependsOn !== undefined) {
      if (!Array.isArray(item.dependsOn) || !item.dependsOn.every(line)) {
        errors.push(`${label}.dependsOn 请填原要求编号数组`);
      }
    }

    if (DEFERRED_KINDS.includes(item.kind)) {
      for (const req of ['reason', 'owner', 'trigger', 'destination']) {
        if (!line(item[req])) {
          errors.push(`原要求 ${item.id ?? label}（${item.kind}）缺少 ${req}（非工程、条件未满足、待另批项须写明待办理由、负责人、触发条件与去向）`);
        }
      }
      if (item.targets !== undefined && (!Array.isArray(item.targets) || item.targets.length > 0)) {
        errors.push(`原要求 ${item.id ?? label}（${item.kind}）不能自动建成任务，请移除 targets（错误归属）`);
      }
    } else if (ENGINEERING_KINDS.includes(item.kind)) {
      for (const extra of ['reason', 'owner', 'trigger', 'destination']) {
        if (item[extra] !== undefined && !line(item[extra])) {
          errors.push(`${label}.${extra} 请填非空单行文本`);
        }
      }
      if (!Array.isArray(item.targets) || !item.targets.length) {
        errors.push(`原要求 ${item.id ?? label} 缺少承接位置 targets（遗漏）`);
      } else {
        for (const [j, target] of item.targets.entries()) {
          errors.push(...validateOriginTarget(target, `${label}.targets[${j}]`, {
            itemId: item.id ?? label,
            itemKind: item.kind,
            tasks,
            taskMap,
            planRepo: plan.repo,
            isSingle,
          }));
        }
      }
    }
  }

  for (const [i, item] of origin.items.entries()) {
    if (!record(item) || !Array.isArray(item.dependsOn)) continue;
    const seenDep = new Set();
    for (const dep of item.dependsOn) {
      if (!line(dep)) continue;
      const key = dep.toLowerCase();
      if (line(item.id) && key === item.id.toLowerCase()) {
        errors.push(`origin.items[${i}].dependsOn 不能依赖自身 ${dep}`);
      } else if (!seenIds.has(key)) {
        errors.push(`原要求 ${item.id ?? `origin.items[${i}]`} 依赖了不存在的原要求编号 ${dep}（缺依赖）`);
      } else if (seenDep.has(key)) {
        errors.push(`origin.items[${i}].dependsOn 重复依赖 ${dep}`);
      }
      seenDep.add(key);
    }
  }

  if (origin.changed !== undefined) {
    if (!Array.isArray(origin.changed) || !origin.changed.length || !origin.changed.every(line)) {
      errors.push('origin.changed 请填非空原要求编号数组');
    } else {
      const seenChanged = new Set();
      for (const id of origin.changed) {
        const key = id.toLowerCase();
        if (!seenIds.has(key)) errors.push(`origin.changed 包含不存在的原要求编号 ${id}`);
        if (seenChanged.has(key)) errors.push(`origin.changed 编号重复 ${id}`);
        seenChanged.add(key);
      }
    }
  }

  if (origin.additions !== undefined) {
    if (!Array.isArray(origin.additions)) {
      errors.push('origin.additions 请填数组');
    } else {
      for (const [i, add] of origin.additions.entries()) {
        errors.push(...validateOriginTarget(add, `origin.additions[${i}]`, {
          itemId: '',
          itemKind: null,
          tasks,
          taskMap,
          planRepo: plan.repo,
          isSingle,
          isAddition: true,
        }));
      }
    }
  }

  return errors;
}

export function validateInput(plan) {
  const errors = fields(plan,rootKeys,['hold','recordOnly'],'plan');
  if (!record(plan)) return errors;
  const tasks = array(plan.tasks);
  errors.push(...validateDecisions(plan.decisions));
  const related = plan.related;
  if (related !== undefined && (!Array.isArray(related) || !related.every(r=>line(r) && /^[\w.-]+\/[\w.-]+#[1-9]\d*$/.test(r))))
    errors.push('related 请填关联项 owner/repo#号 数组');
  if (Array.isArray(related) && new Set(related.map(r=>String(r).toLowerCase())).size !== related.length)
    errors.push('related 关联项重复');
  if (plan.live !== undefined && typeof plan.live !== 'string') errors.push('live 请写上线后验证安排');
  if (tasks.length === 1 && record(tasks[0])) {
    errors.push(...validateStandaloneOuter(plan, tasks[0]));
  }
  for (const [i,t] of [plan,...tasks].entries()) {
    const label = i ? 'tasks['+(i-1)+']' : 'plan';
    if (i) errors.push(...fields(t,taskKeys,[],label));
    if (!record(t)) continue;
    const fail = msg => errors.push(label+' '+msg);
    if (t.authorization !== undefined && !validAuthorization(t.authorization)) fail('授权单字段或布尔值无效');
    if (array(t.sc).some(s=>typeof s === 'string' && /[\r\n]/.test(s))) fail('每条 sc 只写一行');
    if (array(t.sc).some(s=>/验证[：:]\s*github-live\b|(?:上线|部署|发布)后(?:才能|才可|再|需要|需)?(?:验|核对|检查|观察)/.test(s)) && (!plan.live?.trim?.() || /^(无|不涉及|待定)$/.test(plan.live.trim())))
      fail('须补 live 上线后验证安排（谁、何时、如何验）');
    if (!i) continue;
    if (typeof t.repo === 'string' && t.repo.split('/')[0].toLowerCase() !== String(plan.repo).split('/')[0].toLowerCase())
      fail('不同 owner 不能挂子单，请在对方仓独立建单并反链，把编号登记到 related 关联项，移出 tasks');
    if (t.readOnly !== undefined && (!Array.isArray(t.readOnly) || !t.readOnly.every(path))) fail('readOnly 须填仓内只读路径数组');
    if (record(t.files) && !Object.entries(t.files).every(([p,why])=>path(p) && line(why))) fail('files 请逐行填写仓内路径与改动');
    if (record(t.files) && typeof t.repo === 'string' && /^[\w.-]+\/[\w.-]+$/.test(t.repo)) {
      const globs = Object.keys(t.files).filter(p=>/[*?\[\]]/.test(p));
      const card = globs.length ? readRepoCard(t.repo) : null;
      for (const glob of globs) {
        if (protectedPath(t.repo,glob.trim().replace(/^\.\//,''),card))
          fail('受保护路径须写精确文件：'+glob+'，新建文件请写预定文件名');
      }
    }
    for (const k of ['kind','ui','mockup','refs','questions']) if (t[k] !== undefined && typeof t[k] !== 'string') fail(k+' 须填文本');
    if (t.wait !== undefined && !Array.isArray(t.wait)) fail('wait 请填数组');
    const seen = new Map();
    function edge(from,field) {
      if (!line(from)) fail('上游编号须为字符串');
      if (seen.has(from)) fail('重复或矛盾依赖 '+from+'：'+seen.get(from)+' 与 '+field+'，同一上游只选一种关系');
      seen.set(from,field);
    }
    for (const u of array(t.uses)) {
      errors.push(...fields(u,'from name input output parallel',['parallel'],label+'.uses'));
      edge(u?.from,'uses');
      if (![u?.name,u?.input,u?.output].every(line)) fail('请补单行接口 name、input 和 output');
    }
    for (const w of array(t.wait)) {
      errors.push(...fields(w,'from reason',[],label+'.wait'));
      edge(w?.from,'wait');
      if (!line(w?.reason)) fail('wait 请说明等待原因 reason');
    }
    array(t.after).forEach(from=>edge(from,'after'));
    if (t.backport !== undefined) {
      edge(t.backport,'backport');
      const src = tasks.find(x=>x?.id===t.backport);
      const paths = row => Object.keys(row?.files ?? {}).sort().join('\n');
      if (seen.size !== 1 || src?.base !== 'main' || !/^release\/[\w.-]+(?:\/[\w.-]+)*$/.test(t.base)
        || String(src?.repo).toLowerCase() !== String(t.repo).toLowerCase() || paths(src)!==paths(t))
        fail('回补开工等待错误：只允许同仓 main 原样回补到 release/*，写入范围须一致且不能有其他依赖');
    }
  }
  errors.push(...validateOrigin(plan));
  return errors;
}

export function taskKind(t, files) {
  if (t.kind === '视频') return t.kind;
  const scLayers = t.sc.map(s=>/验证[：:]\s*([A-Za-z][A-Za-z0-9-]*)/.exec(s)?.[1]);
  // 用声明路径本身匹配固定后缀和仓库卡，不要求新文件已经存在。
  const classified = classifyExecKind({ scopeGlobs:files, scLayers, repoFiles:files, uiGlobs:readRepoCard(t.repo)?.ui_globs });
  const unknown = files.filter(p=>/[*?[]|\/$/.test(p)
    && ![...TEST_GLOBS,...DOC_GLOBS].some(g=>matchGlob(p,g))
    && !classified.logic_files.includes(p) && !classified.ui_files.includes(p));
  const visual = t.ui?.trim() && parseUiTier(t.ui) !== 'none';
  if (unknown.length || (visual && classified.kind === '逻辑')) {
    classified.kind='混合';
    classified.reasons.push(unknown.length ? '无法确定通配范围类型：'+unknown.join('、') : '界面预期涉及可见变化');
  }
  if (t.kind === undefined) return classified.kind;
  const {kind} = checkDeclaredKind(t.kind,classified);
  if (kind === '界面' && (classified.logic_files.length || unknown.length))
    throw Error('执行类型含逻辑代码或未确定的范围，请按实际改动填写逻辑或混合');
  return kind;
}
