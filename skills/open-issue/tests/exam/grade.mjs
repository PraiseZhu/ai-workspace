import {readFileSync} from 'node:fs';
import {isMain} from '../../../approve-exec/scripts/lib/common.mjs';
import {check} from '../../scripts/plan.mjs';
import {ancestors} from '../../../approve-exec/scripts/lib/split-check.mjs';

const keys = {
  1:{repo:'ember/pond',paths:['night.js','date.js','help.md'],independent:[[0,2],[1,2]],shared:'filter.js'},
  2:{repo:'ember/rail',paths:['rate.js','ticket.js','flag.js'],order:[[0,1],[1,2]],wait:[[0,1]],api:'fare'},
  3:{repo:'ember/cloud',paths:['sky.js','fly.js','sky.js'],order:[[0,1],[0,2]],wait:[[0,2]],api:'forecast'}
};

export function grade(number,plan) {
  const {errors}=check(plan);
  if(errors.length) return errors;
  const k=keys[number];
  const rows=plan.tasks.map(t=>({...t,ref:t.id,hard:[...(t.uses??[]).filter(u=>!u.parallel).map(u=>u.from),...t.backport?[t.backport]:[]],
    after:[...(t.after??[]),...(t.uses??[]).map(u=>u.from)]}));
  const all=ancestors(rows), hard=ancestors(rows,true);
  const owners=k.paths.map((path,i)=>rows.filter(t=>t.repo===(number===3 && i===1?'ember/kite':k.repo)
    && t.base===(number===3 && i===2?'release/v2':'main') && Object.hasOwn(t.files,path)));
  if(owners.some(group=>group.length!==1)) return ['文件缺失或归属不清'];
  const tasks=owners.map(group=>group[0]);
  const before=(i,j,map=all)=>map.get(tasks[j].id).has(tasks[i].id);
  for(const [i,j] of k.order??[]) if(!before(i,j)) errors.push('漏先后');
  for(const [i,j] of k.independent??[]) if(tasks[i]===tasks[j]||before(i,j)||before(j,i)) errors.push('未并行');
  for(const [i,t] of tasks.entries()) for(const [j] of tasks.entries()) {
    const expected=(k.wait??[]).some(([a,b])=>a===i && b===j);
    if(before(i,j,hard)!==expected) errors.push('开工等待错误 '+t.id);
  }
  if(k.shared && tasks.slice(0,2).some(t=>!Object.hasOwn(t.files,k.shared))) errors.push('遗漏共享文件');
  if(k.api && !tasks[1].uses?.some(u=>u.from===tasks[0].id && u.name===k.api)) errors.push('缺接口');
  if(number===3 && tasks[2].backport!==tasks[0].id) errors.push('缺回补');
  return errors;
}

if(isMain(import.meta.url)){
  const errors=grade(Number(process.argv[2]),JSON.parse(readFileSync(process.argv[3],'utf8')));
  console.log(JSON.stringify({errors}));
  if(errors.length) process.exitCode=1;
}
