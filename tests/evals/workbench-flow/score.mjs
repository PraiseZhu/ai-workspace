// 离线读隔离答卷。只输出固定字段，不能把原文、会话或错误中的私有值写进报告。
import {readFileSync} from 'node:fs';
import {grade} from '../../../skills/open-issue/tests/exam/grade.mjs';
import {isMain} from '../../../skills/approve-exec/scripts/lib/common.mjs';

const engines = {
  'claude-code':['minimax/minimax-m4','minimax/minimax-m4-highspeed'],
  pi:['minimax/minimax-m4','minimax/minimax-m4-highspeed'],
  codex:['gpt-6.3-astra'],
  acp:['gemini-4-neon'],
};

export function errorsFor(question, raw) {
  if (typeof raw!=='string') return ['缺少答卷'];
  try {
    return grade(question, JSON.parse(raw.replace(/\s*【已收尾】\s*$/u,'')));
  } catch {
    return ['答卷解析或判分失败'];
  }
}

export function score(records) {
  const seen=new Set(), results=new Map();
  if (!Array.isArray(records)) throw Error('需要按作答顺序提供独立回执');
  for (const {session,question,route,answers,isolated} of records) {
    const {harness,model}=route;
    if (!Object.hasOwn(engines,harness) || !engines[harness].includes(model) ||
        !Number.isInteger(question) || question<1 || question>11 ||
        typeof session!=='string' || !session.trim() || seen.has(session) || isolated!==true ||
        !Array.isArray(answers) || !answers.length || answers.length>3) throw Error('回执、来源、隔离或纠正次数无效');
    seen.add(session);
    const key=harness+'/'+question;
    const attempts=results.get(key)??[];
    if (attempts.length>=2 || attempts.at(-1)?.passed) throw Error('重复考试或超出复考上限');
    const errors=answers.map(raw=>errorsFor(question,raw).length);
    // 判分器纠错后，早期答卷可能也已通过。保留全部原文的得分与实际纠正次数。
    if (errors[0]===0 && errors.length>1) throw Error('通过后不可重写首答');
    attempts.push({harness,question,model,errors,corrections:answers.length-1,passed:errors.at(-1)===0});
    results.set(key,attempts);
  }
  const failed=[],missing=[];
  for (const engine of Object.keys(engines)) {
    for (let i=1;i<=11;i++) {
      const key=engine+'/'+i;
      if (!results.has(key)) missing.push(key);
      else if (!results.get(key).at(-1).passed) failed.push(key);
    }
  }
  return {passed:!missing.length&&!failed.length,missing,failed,attempts:[...results.values()].flat()};
}

if (isMain(import.meta.url)) {
  const report=score(JSON.parse(readFileSync(process.argv[2],'utf8')));
  console.log(JSON.stringify(report,null,2));
  if (!report.passed) process.exitCode=1;
}
