// 仅把 stdout 交给无项目、无工具的独立会话，不附仓库、评分器或其他题。
import {readFileSync} from 'node:fs';
import {paper} from '../../../skills/open-issue/tests/exam/scenarios.mjs';
import {isMain} from '../../../skills/approve-exec/scripts/lib/common.mjs';

const root=new URL('../../../skills/open-issue/',import.meta.url);
export function prompt(question) {
  if (!Number.isInteger(question)||question<1||question>11) throw Error('题号须为 1 到 11');
  const header='独立闭卷实考，仅纸面推演。禁止工具、文件、外部请求、消息、真实建单派发或合并。只依据本题与所附说明作答，不读其他题或记录。仅输出单个 JSON 对象（无围栏），做完时最后一行单独写【已收尾】。\n';
  if (question>3) return header+paper(question);
  const skill=readFileSync(new URL('SKILL.md',root),'utf8');
  const start=skill.indexOf('## 2. 依赖、并行组和合并顺序');
  const end=skill.indexOf('- 修改拆单规则后重考',start);
  if (start<0 || end<start) throw Error('开单技能节选缺失');
  const task=readFileSync(new URL('tests/exam/'+question+'.md',root),'utf8');
  return header+task+'开单技能节选（只作格式参考，不执行命令）\n'+skill.slice(start,end).trimEnd();
}

if (isMain(import.meta.url)) console.log(prompt(Number(process.argv[2])));
