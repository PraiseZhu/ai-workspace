import { readFileSync } from 'node:fs';
import { hashObject, isMain } from '../../approve-exec/scripts/lib/common.mjs';
import { assertIndependent, digestRoute } from '../../approve-exec/scripts/lib/seat-check.mjs';

const question = '逐张比较左侧用户确认稿和右侧真机，逐项核对全部关键变化点、部件、标签/角标、文案完整度（含截断/遮挡）、分组分割线、对齐与页面状态。有 points 时逐条核对清单。凡要看的位置未拍到、裁切不全或只拍局部、看不清、状态不对应，或右侧非真机界面（如开发页报错、演示稿占位图），一律填 readable: false（算没验，严禁判 match: true）。拍全清晰后任一项不一致填 match: false 并写 location（具体位置和差异）。按顺序返回 {ticket,checks:[{image,readable,match,location?}]}。';
const filled = value => typeof value === 'string' && value.trim().length > 0;

export function papers({ author, judges, images, revision, id, points }) {
  if (points !== undefined && (!Array.isArray(points) || !points.length || !Array.from(points).every(filled)))
    throw new Error('points 必须为非空字符串数组');
  if (!Array.isArray(judges) || judges.length !== 2) throw new Error('需要两名看图人');
  const people = [author, ...judges];
  const sessions = people.map(d => d?.session_id?.trim());
  if (!sessions.every(filled) || new Set(sessions).size !== 3) throw new Error('会话缺失或重复');
  const [writer, ...routes] = people.map(d => digestRoute(JSON.stringify(d), '参与人'));
  for (const route of routes) assertIndependent(writer, route);
  assertIndependent(...routes);
  const opus = routes.find(route => route.harness === 'cc');
  const muse = routes.find(route => route.harness === 'pi');
  if (opus?.model !== 'claude-opus-5-5' || muse?.model !== 'muse-ember-1.1') throw new Error('需要 Opus 5.5 与 Muse');
  if (!filled(revision) || !filled(id) || !Array.isArray(images) || !images.length ||
      !images.every(url => typeof url === 'string' && /^https:\/\/[^\s<>]+$/.test(url)) ||
      new Set(images).size !== images.length) throw new Error('缺少版本、验收项或有效并排图');
  const ticket = hashObject({ revision, id, images, question, ...(points && { points }), sessions: [sessions[0], ...sessions.slice(1).sort()] });
  // 只派题面，两份数组互不共享，不把回执、历史答案传入看图会话。
  return judges.map(() => ({ ticket, question, images: [...images], ...(points && { points: [...points] }) }));
}

export function judge(input) {
  const [paper] = papers(input);
  const differences = [];
  const missing = [];
  for (const person of input.judges) {
    const answer = person.answer;
    const checks = answer?.checks;
    if (answer?.ticket !== paper.ticket || !Array.isArray(checks) || checks.length !== paper.images.length) {
      missing.push(...paper.images);
      continue;
    }
    for (const [i, image] of paper.images.entries()) {
      const check = checks[i];
      if (check?.image !== image || check.readable !== true || typeof check.match !== 'boolean' ||
          (!check.match && !filled(check.location)) || (check.match && check.location != null)) {
        missing.push(image);
      } else if (!check.match) {
        differences.push({ image, location: check.location.trim() });
      }
    }
  }
  const result = differences.length ? '不通过' : missing.length ? '没验' : '待人工确认';
  return { result, differences, missing: [...new Set(missing)] };
}

if (isMain(import.meta.url)) {
  const input = JSON.parse(readFileSync(0, 'utf8'));
  const output = process.argv[2] === '--papers' ? papers(input) : judge(input);
  console.log(JSON.stringify(output));
  if (output.result && output.result !== '通过') process.exitCode = 1;
}
