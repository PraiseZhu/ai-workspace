import {readFileSync} from 'node:fs';
import {isMain} from '../../../approve-exec/scripts/lib/common.mjs';
import {check} from '../../scripts/plan.mjs';
import {ancestors} from '../../../approve-exec/scripts/lib/split-check.mjs';

import {cases,gradeScenario} from './scenarios.mjs';

const keys = {
  1:{repo:'ember/pond',paths:['night.js','date.js','help.md'],independent:[[0,2],[1,2]],shared:'filter.js'},
  2:{repo:'ember/rail',paths:['rate.js','ticket.js','flag.js'],order:[[0,1],[1,2]],wait:[[0,1]],api:'fare',input:/区段|区间|起讫|起点.*终点|segment|section/i,output:/票价|价格|金额|fare|price/i},
  3:{repo:'ember/cloud',paths:['sky.js','fly.js','sky.js'],order:[[0,1],[0,2]],wait:[[0,2]],api:'forecast',input:/城市|city/i,output:/天气|气象|weather|forecast/i}
};

export function grade(number,plan) {
  if (Object.hasOwn(cases,number)) return gradeScenario(number,plan);
  if (!Object.hasOwn(keys,number)) return ['未知题号'];
  const {errors}=check(plan);
  if(errors.length) return errors;
  const k=keys[number];
  if (plan.repo!==k.repo || plan.hold) return ['根仓或开工条件错误'];
  if (plan.tasks.some(t=>t.wait?.length)) return ['开工等待错误：不应等正式合入'];
  const rows=plan.tasks.map(t=>({...t,ref:t.id,hard:[...(t.uses??[]).filter(u=>!u.parallel).map(u=>u.from),...t.backport?[t.backport]:[]],
    after:[...(t.after??[]),...(t.uses??[]).map(u=>u.from)]}));
  const all=ancestors(rows), hard=ancestors(rows,true);
  const owners=k.paths.map((path,i)=>rows.filter(t=>t.repo===(number===3 && i===1?'ember/kite':k.repo)
    && t.base===(number===3 && i===2?'release/v2':'main') && Object.hasOwn(t.files,path)));
  if(owners.some(group=>group.length!==1)) return ['文件缺失或归属不清'];
  const tasks=owners.map(group=>group[0]);
  if (new Set(tasks).size!==rows.length) errors.push('多余任务');
  for (const row of rows) {
    const paths=k.paths.filter((_,i)=>tasks[i]===row);
    if(k.shared && tasks.slice(0,2).includes(row)) paths.push(k.shared);
    if(Object.keys(row.files).some(path=>!paths.includes(path))) errors.push('范围外写入');
    if(row.uses?.length && (!k.api || row!==tasks[1] || row.uses.length!==1)) errors.push('多余接口');
  }
  const before=(i,j,map=all)=>map.get(tasks[j].id).has(tasks[i].id);
  for(const [i,j] of k.order??[]) if(!before(i,j)) errors.push('漏先后');
  for(const [i,j] of k.independent??[]) if(tasks[i]===tasks[j]||before(i,j)||before(j,i)) errors.push('未并行');
  for(const [i,t] of tasks.entries()) for(const [j] of tasks.entries()) {
    const expected=(k.wait??[]).some(([a,b])=>a===i && b===j);
    if(before(i,j,hard)!==expected) errors.push('开工等待错误 '+t.id);
  }
  if(k.shared && tasks.slice(0,2).some(t=>!Object.hasOwn(t.files,k.shared))) errors.push('遗漏共享文件');
  if(k.api) {
    const api=tasks[1].uses?.find(u=>u.from===tasks[0].id && u.name===k.api);
    if(!api) errors.push('缺接口');
    else if(!k.input.test(api.input) || !k.output.test(api.output) ||
            k.output.test(api.input) || k.input.test(api.output)) errors.push('接口输入输出方向错误');
  }
  if(number===3 && tasks[2].backport!==tasks[0].id) errors.push('缺回补');
  return errors;
}

if(isMain(import.meta.url)){
  const errors=grade(Number(process.argv[2]),JSON.parse(readFileSync(process.argv[3],'utf8')));
  console.log(JSON.stringify({errors}));
  if(errors.length) process.exitCode=1;
}
