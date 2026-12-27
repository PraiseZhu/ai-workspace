import { protectedPath } from '../../../../scripts/gates/governance-scope.mjs';
import { parseUiTier } from '../../../approve-exec/scripts/lib/issue.mjs';
import { DOC_GLOBS, TEST_GLOBS, matchGlob } from '../../../approve-exec/scripts/lib/pr-checks.mjs';
import { validAuthorization } from '../../../approve-exec/scripts/charter.mjs';
import { classifyExecKind, checkDeclaredKind } from '../../../approve-exec/scripts/lib/exec-kind.mjs';
import { readRepoCard } from '../../../approve-exec/scripts/lib/repo-card.mjs';

const shared = 'repo title goal reason exclude sc authorization';
const rootKeys = shared+' key priority tasks hold recordOnly decisions live related';
const taskKeys = shared+' id base env danger kind ui mockup files readOnly refs questions uses wait after backport';
const line = s => typeof s === 'string' && s.trim() && !/[\r\n]/.test(s);
const array = a => Array.isArray(a) ? a : [];
const record = x => x && typeof x === 'object' && !Array.isArray(x);
const path = p => line(p) && !/[`\\]|^\/|(^|\/)\.\.(\/|$)/.test(p);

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
