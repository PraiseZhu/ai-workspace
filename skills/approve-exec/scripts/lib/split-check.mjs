// @ts-check
import { dependencyNotes, parseDeps, parseHeader, sectionText, splitSections, toScope } from './issue.mjs';
import { matchScopeGlob } from './pr-checks.mjs';

export const SPLIT_FROM = Date.parse('2026-12-26T00:00:00+08:00');

export function splitRow(ref, repo, body) {
  const sections = splitSections(body);
  const text = sectionText(sections, '依赖');
  const deps = parseDeps(text, repo, ref);
  const notes = dependencyNotes(text, repo, deps.hard);
  const problems = notes.unexplained.filter(up => !deps.completed.has(up.toLowerCase())).map(up => '请写「等 ' + up + ' 合入（说明等待原因）」');
  for (const m of text.matchAll(/基于\s*([^。；\n（）()]+?)的草稿开工([^。；;\n]*?)(?=基于|[。；;\n]|$)/g)) {
    const reason = m[2].match(/^[^（(]*[（(](.*)[）)]/)?.[1] ?? '';
    if (!/`[^`]*[^\s`][^`]*`/.test(reason) || !/(输入|接收|传入|收|入参)\s*[:：]?[^，、\s]+.*(输出|返回|给|出参)\s*[:：]?[^，、\s]+/.test(reason))
      problems.push('请写「基于 ' + m[1].trim() + ' 的草稿开工（`接口名` 接收参数，返回结果）」');
  }
  // 与 build-accept 的 pullRepos 一致，只认首行引用块。依赖仍按 issue 仓解析。
  const header = String(body ?? '').split(/\r?\n/, 1)[0];
  const target = /^\s*>\s*.*?\bPR\s+在\s+(`?)([\w.-]+\/[\w.-]+)\1(?=$|[\s，,。；;）)·])/i.exec(header);
  const branch = target && /^\s*[,，]?\s*指向\s*(`?)([^\s`，,。；;）)·]+)\1/.exec(header.slice(target[0].length));
  const fallback = parseHeader(sections, repo).base_ref ?? 'main';
  return { ref, repo: target?.[2] ?? repo, base: branch?.[2] ?? fallback,
    files: toScope(sectionText(sections, '范围'), ref), problems, ...deps };
}

export function ancestors(rows, hardOnly = false) {
  const index = new Map(rows.map(row => [row.ref.toLowerCase(), row]));
  return new Map(rows.map(row => {
    const seen = new Set();
    function visit(node) {
      for (const dep of hardOnly ? node.hard : [...node.hard, ...node.after]) {
        const up = index.get(dep.toLowerCase());
        if (!up || seen.has(up.ref)) continue;
        seen.add(up.ref);
        visit(up);
      }
    }
    visit(row);
    return [row.ref, seen];
  }));
}

// 拆单时尚无 PR 号，只用路径中的正整数段展开仓库卡，不把 {pr} 放宽成任意目录。
function matchesAllowed(file, pattern) {
  if (!pattern.includes('{pr}')) return matchScopeGlob(file, pattern);
  return file.split('/').some(part =>
    /^[1-9]\d*$/.test(part) && matchScopeGlob(file, pattern.replaceAll('{pr}', part)));
}

// 同时推进两条模式。星号可跳过或消耗对方一个字符（** 消耗一个目录段）。
// 每对位置只访问一次，不需要枚举仓库中尚未创建的文件。
function intersects(a, b, star, compatible) {
  const pending = [[0,0]];
  const seen = new Set();
  while (pending.length) {
    const [i,j] = pending.pop();
    const key = i*(b.length+1)+j;
    if (seen.has(key)) continue;
    seen.add(key);
    if (i === a.length && j === b.length) return true;
    const x = a[i], y = b[j];
    if (x === star) pending.push([i+1,j]);
    if (y === star) pending.push([i,j+1]);
    if (x === undefined || y === undefined) continue;
    if (x === star) pending.push([i,j+1]);
    else if (y === star) pending.push([i+1,j]);
    else if (compatible(x,y)) pending.push([i+1,j+1]);
  }
  return false;
}

const isPattern = path => path.endsWith('/') || /[*?[]/.test(path);
const segments = p => p.replace(/\\/g,'/').replace(/\/$/,'/**').split('/');
function overlap(a,b) {
  if (a === b) return true;
  if (!isPattern(a) && !isPattern(b)) return false;
  return intersects(segments(a),segments(b),'**',(x,y) =>
    x === y || intersects(x.replace(/\[[^\]]+\]/g,'?'),y.replace(/\[[^\]]+\]/g,'?'),'*',
      (c,d)=>c===d || c==='?' || d==='?'));
}

export function checkSplit(rows) {
  const findings = [];
  const reach = ancestors(rows);
  const before = (a,b) => reach.get(b.ref).has(a.ref);
  for (const [i,a] of rows.entries()) {
    for (const reason of a.problems ?? []) findings.push({ refs: [a.ref], reason: a.ref + ' ' + reason });
    if (before(a,a)) {
      const loop = rows.filter(b => before(a,b) && before(b,a));
      findings.push({ refs: [a.ref], reason: loop.map(x => x.ref).join('、') + ' 依赖成环，请删除反向依赖或合成一张' });
    }
    for (const b of rows.slice(i+1)) {
      if (a.closed || b.closed) continue;
      if (a.repo.toLowerCase() !== b.repo.toLowerCase() || a.base !== b.base || before(a,b) || before(b,a)) continue;
      for (const x of a.files) for (const y of b.files) {
        const hint = isPattern(x) || isPattern(y);
        if (!overlap(x,y)) continue;
        if ((a.allowed ?? []).some(p => matchesAllowed(x,p) && matchesAllowed(y,p))) continue;
        const reason = a.ref + ' 和 ' + b.ref + ' 范围重叠 ' + (x === y ? x : x+' / '+y)
          + (hint ? '，请缩小写入范围、合成一张或明确先合项' : '，合成一张，或在 ' + b.ref + ' 依赖写「' + a.ref + ' 先合」');
        findings.push({ refs: [a.ref,b.ref], reason, hint });
      }
    }
  }
  return findings;
}
