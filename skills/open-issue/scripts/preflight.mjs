import { fields } from './lib/plan-input.mjs';
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { splitSections } from '../../approve-exec/scripts/lib/issue.mjs';
import { isMain } from '../../approve-exec/scripts/lib/common.mjs';

const verdict = bad => bad === true ? '要用户点' : bad === false ? '没事' : '查不到';
function anyRisk(...flags) {
  return flags.includes(true) ? true : flags.every(x => x === false) ? false : undefined;
}
const missing = x => typeof x === 'boolean' ? !x : undefined;

const flags = 'ci quota retired branchExists oversize format online unlocked account access budget'.split(' ');
function validateFacts(f) {
  const errors = fields(f, 'files base declared prBody retiredChecks '+flags.join(' '),flags,'facts');
  if (errors.length) throw Error(errors.join('\n'));
  for (const key of ['files','retiredChecks']) {
    if (f[key] !== undefined && (!Array.isArray(f[key]) || !f[key].every(s=>typeof s === 'string' && s.trim())))
      throw Error(key+' 请填字符串数组');
  }
  for (const key of ['base','declared','prBody'])
    if (f[key] !== undefined && typeof f[key] !== 'string') throw Error(key+' 请填文本');
}

export function preflight(f) {
  validateFacts(f);
  return evaluate(f);
}

function evaluate(f) {
  const paths = Array.isArray(f.files) && f.files.length && f.files.every(p => typeof p === 'string' && p.trim());
  const base = f.base;
  const recognized = base && (/^(main|integration\/issue-[1-9]\d*)$/.test(base)
    || (/^release\/\S+$/.test(base) && f.declared === base));
  const checks = [
    ['修改自动检查', paths ? f.files.some(p => /^(?:\.\/)?(?:\.github\/(?:ci|workflows|actions|\*{1,2})(?:\/|$)|\.gitlab-ci\.yml$)/.test(p)) : undefined],
    ['自动检查和额度', anyRisk(missing(f.ci), missing(f.quota))],
    ['已停运的必过检查', f.retired],
    ['目标分支', anyRisk(missing(recognized), missing(f.branchExists))],
    ['提交大小和格式', anyRisk(f.oversize, missing(f.format))],
    ['验收设备和解锁', anyRisk(missing(f.online), missing(f.unlocked))],
    ['账号、令牌和付费额度', anyRisk(missing(f.account), missing(f.access), missing(f.budget))],
  ];
  return checks.map(([item, risk]) => ({ item, result: verdict(risk) }));
}

// 只做 GET。空响应、权限不足和没有历史样本都不能证明检查已停运。
function get(endpoint) {
  try {
    return JSON.parse(execFileSync('gh', ['api', '--method', 'GET', endpoint],
      { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'] }));
  } catch { return null; }
}

export function inspect(ref, facts = {}, read = get) {
  validateFacts(facts);
  const match = /^([\w.-]+)\/([\w.-]+)(?:#([1-9]\d*))?$/.exec(ref);
  if (!match) throw new Error('请指定 owner/repo 或打开的 owner/repo#号');
  const [, owner, repo, number] = match;
  const root = 'repos/' + owner + '/' + repo;
  const issue = number && read(root + '/issues/' + number);
  if (number && (issue?.state !== 'open' || issue.pull_request)) throw new Error('读不到打开的任务单');
  const body = issue?.body ?? '';
  const declared = !number ? facts.declared : body.split('\n')[0].match(/PR 指向\s*`?([^\s`）)，,；;。]+)/)?.[1];
  const base = facts.base ?? declared ?? read(root)?.default_branch;
  const branch = base && read(root + '/branches/' + encodeURIComponent(base));
  const scope = splitSections(body).find(s => s.heading.startsWith('范围'))?.lines ?? [];
  let excludedIndent = Infinity;
  const files = facts.files ?? scope.filter(line => {
    if (!line.trim()) return false;
    const indent = line.length - line.trimStart().length;
    if (indent > excludedIndent) return false;
    const skip = /^\s*[-*]\s*(不做|分工|只读(?:参考)?)\s*[:：]/.test(line);
    excludedIndent = skip ? indent : Infinity;
    return !skip;
  })
    .flatMap(line => [...line.matchAll(/`([^`\n]+)`/g)].map(m => m[1]));
  const format = typeof facts.prBody === 'string' && !/^任务 issue：[^\s/]+\/[\w.-]+#[1-9]\d*\s*$/m.test(facts.prBody)
    ? false : facts.format;
  const workflows = read(root + '/actions/workflows?per_page=100');
  const ci = workflows?.workflows?.some(w => w.state === 'active') ? true
    : workflows?.total_count === workflows?.workflows?.length && Array.isArray(workflows?.workflows) ? false : undefined;
  const runs = read(root + '/actions/runs?per_page=10');
  const locked = runs?.workflow_runs?.some(r => r.conclusion === 'startup_failure'
    && read(root + '/check-suites/' + r.check_suite_id + '/check-runs')?.check_runs?.some(c =>
      /billing|spending limit|payments|minutes quota/i.test(c.output?.summary ?? '')));
  const required = branch?.protection?.required_status_checks?.contexts;
  const retired = Array.isArray(required) && required.some(name => facts.retiredChecks?.includes(name))
    ? true : facts.retired;
  const sizes = files.map(p => {
    try {
      const path = resolve(p);
      if (!path.startsWith(process.cwd() + sep)) return;
      const stat = statSync(path);
      if (stat.isFile()) return stat.size > 1024 * 1024;
    } catch { /* 新文件或范围模式没有实测大小 */ }
  });
  return evaluate({ ...facts, base, declared, files, ci, format, quota: locked ? false : facts.quota,
    branchExists: branch?.name === base && base ? true : undefined, retired,
    oversize: sizes.includes(true) ? true : facts.oversize ?? (sizes.length ? anyRisk(...sizes) : undefined) });
}

if (isMain(import.meta.url)) {
  const [, , ref, file] = process.argv;
  console.log(JSON.stringify(inspect(ref, file ? JSON.parse(readFileSync(file, 'utf8')) : {})));
}
