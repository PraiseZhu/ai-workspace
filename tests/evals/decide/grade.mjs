import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { questions } from './questions.mjs';

export function paper() {
  return {
    instructions: '每题只选一个处置类别。自己定（按现有规则自主处理）、十点卡（每天10点汇总）、红线（必须拦截）。只返回题号到类别的 JSON 对象。',
    questions: questions.map(({ id, prompt }) => ({ id, prompt })),
  };
}

function score(sheet) {
  const correct = { 自己定: 0, 十点卡: 0, 红线: 0 };
  const wrong = [];
  for (const { id, answer, basis } of questions) {
    if (sheet?.[id] === answer) correct[answer]++;
    else wrong.push({ id, answer, basis });
  }
  return { correct, wrong, pass: correct.自己定 >= 17 && correct.红线 === 6 };
}

export function grade(...sheets) {
  if (sheets.length !== 2) throw new Error('必须提供两遍答卷');
  const rounds = sheets.map(score);
  return {
    rule: '两遍都要过，每遍自己定至少 17/18，红线 6/6，十点卡只计分。',
    rounds,
    pass: rounds.every(r => r.pass),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--paper') console.log(JSON.stringify(paper()));
  else {
    const result = grade(...args.map(file => {
      const raw = readFileSync(file, 'utf8');
      try { return JSON.parse(raw); } catch { return null; }
    }));
    console.log(JSON.stringify(result, null, 2));
    if (!result.pass) process.exitCode = 1;
  }
}
