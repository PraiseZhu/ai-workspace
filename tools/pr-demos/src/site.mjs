// 站点生成：只读 entries/ 与 demos/，输出一个可直接发布的目录。同样的输入 → 同样的输出（不写时间戳）。
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { mkdtempSync, renameSync } from 'node:fs';
import { isIssueEntry, parseIssueRef, toDemoPath, toEntryId, toVersionPath, validateOwnerRepo, validateTask, validateTier } from './lib.mjs';

const DATA_MARK = '/*__PR_DEMOS_DATA__*/{}';
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// 读全部条目并校验：文件位置必须和内容里的 owner/repo/编号一致，demo 目录必须存在
export function selectEntries(root) {
  const base = join(root, 'entries');
  const out = [];
  const errs = [];
  if (!existsSync(base)) return out;
  for (const owner of readdirSync(base).sort()) {
    if (owner.startsWith('.')) continue;
    for (const repo of readdirSync(join(base, owner)).sort()) {
      if (repo.startsWith('.')) continue;
      for (const file of readdirSync(join(base, owner, repo)).sort()) {
        if (!file.endsWith('.json')) continue;
        const rel = `entries/${owner}/${repo}/${file}`;
        let e;
        try { e = JSON.parse(readFileSync(join(base, owner, repo, file), 'utf8')); } catch (err) { errs.push(`${rel}：不是合法 JSON（${err.message}）`); continue; }
        const id = toEntryId(e);
        const problems = [
          e.owner !== owner || e.repo !== repo ? `owner/repo 应为 ${owner}/${repo}，实际 ${e.owner}/${e.repo}` : null,
          `${id}.json` !== file ? `文件名应为 ${id}.json` : null,
          validateOwnerRepo(e.owner, e.repo),
          validateTask(e.task),
          validateTier(e.tier),
          ...(isIssueEntry(e) ? checkIssueEntry(root, e) : [
            DATE_RE.test(e.date || '') ? null : `date 应为 YYYY-MM-DD，实际「${e.date}」`,
            existsSync(join(root, toDemoPath(owner, repo, id), 'index.html')) ? null : `缺 demo：${toDemoPath(owner, repo, id)}/index.html`,
            e.issue === undefined || parseIssueRef(e.issue) ? null : `issue 应为 owner/repo#号，实际「${e.issue}」`,
            e.confirmedVersion === undefined || (Number.isInteger(e.confirmedVersion) && e.confirmedVersion > 0) ? null : `confirmedVersion 应为正整数，实际「${e.confirmedVersion}」`,
          ]),
        ].filter(Boolean);
        if (problems.length) errs.push(`${rel}：${problems.join('；')}`);
        else out.push(e);
      }
    }
  }
  if (errs.length) throw new Error(`条目有问题，没有生成站点：\n- ${errs.join('\n- ')}`);
  return out;
}

// issue 稿条目：编号是正整数；版本号 1..N 连续且每版都有 index.html；latest 是最大版本
function checkIssueEntry(root, e) {
  const out = [];
  if (!Number.isInteger(e.issue) || e.issue < 1) out.push(`issue 应为正整数，实际「${e.issue}」`);
  if (!e.versions.length) out.push('versions 不能为空');
  e.versions.forEach((x, i) => {
    if (x?.v !== i + 1) out.push(`versions 第 ${i + 1} 项的 v 应为 ${i + 1}，实际「${x?.v}」`);
    if (!DATE_RE.test(x?.date || '')) out.push(`v${x?.v} 的 date 应为 YYYY-MM-DD，实际「${x?.date}」`);
    if (Number.isInteger(x?.v) && Number.isInteger(e.issue) && e.issue > 0 && !existsSync(join(root, toVersionPath(e.owner, e.repo, e.issue, x.v), 'index.html'))) {
      out.push(`缺 demo：${toVersionPath(e.owner, e.repo, e.issue, x.v)}/index.html`);
    }
  });
  if (e.latest !== e.versions.length) out.push(`latest 应为 ${e.versions.length}，实际「${e.latest}」`);
  return out;
}

// PR 条目 → 「对照确认稿」数据：关联的 issue 稿在站上才给；确认的版本不存在时按未确认处理
function toConfirm(e, sheets) {
  const ref = e.issue ? parseIssueRef(e.issue) : null;
  const sheet = ref && sheets.get(`${ref.owner}/${ref.repo}#${ref.issue}`);
  if (!sheet) return null;
  const v = sheet.versions.some((x) => x.v === e.confirmedVersion) ? e.confirmedVersion : null;
  return { key: `${ref.owner}/${ref.repo}`, issue: ref.issue, v, latest: sheet.latest };
}

// 条目 → 页面数据：按仓库分组，仓库按名字排序，条目按首次发布日从新到旧
export function toProjects(entries) {
  const projects = {};
  const sheets = new Map(entries.filter(isIssueEntry).map((e) => [`${e.owner}/${e.repo}#${e.issue}`, e]));
  // issue 稿按最新一版的日期排，出了新版就排到前面
  const dayOf = (e) => (isIssueEntry(e) ? e.versions[e.versions.length - 1].date : e.date);
  const mmdd = (day) => day.slice(5).replace('-', '');
  const sorted = [...entries].sort((a, b) => `${a.owner}/${a.repo}`.localeCompare(`${b.owner}/${b.repo}`)
    || dayOf(b).localeCompare(dayOf(a)) || (b.pr ?? 1e9) - (a.pr ?? 1e9) || String(a.slug).localeCompare(String(b.slug))
    || (a.issue ?? 0) - (b.issue ?? 0));
  for (const e of sorted) {
    const key = `${e.owner}/${e.repo}`;
    let item;
    if (isIssueEntry(e)) {
      const day = dayOf(e);
      item = { issue: e.issue, task: e.task, date: mmdd(day), day, latest: e.latest, versions: e.versions.map((x) => ({ v: x.v, date: mmdd(x.date), note: x.note || '' })) };
    } else {
      item = { pr: e.pr ?? null, task: e.task, date: mmdd(e.date), day: e.date };
      if (!e.pr) item.slug = e.slug;
      if (e.redirectFrom?.length) item.redirectFrom = [...e.redirectFrom];
      const confirm = toConfirm(e, sheets);
      if (confirm) item.confirm = confirm;
    }
    (projects[key] ??= { entries: [] }).entries.push(item);
  }
  return projects;
}

// 数据嵌进 <script>：转义 < 防止任务名里出现 </script> 截断页面
export function renderIndex(entries, template) {
  if (!template.includes(DATA_MARK)) throw new Error(`模板里找不到数据占位 ${DATA_MARK}`);
  const json = JSON.stringify(toProjects(entries)).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  return template.replace(DATA_MARK, () => json);
}

// 发布目录标记：只有带这个文件的目录才会被整体删除重建，防止 --out 指到别的非空目录时误删
export const OUT_MARK = '.pr-demos-site';

// 目标不存在、是空目录、或是以前生成的发布目录（有标记）才可用；否则报错，绝不删除
export function checkOutDirReusable(outDir) {
  if (!existsSync(outDir) && !isDanglingLink(outDir)) return null;
  const st = lstatSync(outDir);
  if (st.isSymbolicLink()) return `发布目录不能是软链：${outDir}`;
  if (!st.isDirectory()) return `发布目录已存在且不是目录：${outDir}`;
  const names = readdirSync(outDir);
  if (!names.length || names.includes(OUT_MARK)) return null;
  return `发布目录 ${outDir} 非空，且不是 pr-demos 生成的（缺 ${OUT_MARK} 标记），不会删除。换一个新目录或空目录`;
}
function isDanglingLink(p) { try { return lstatSync(p).isSymbolicLink(); } catch { return false; } }

// 生成整站发布目录：index.html + assets/ + demos/ + entries/ + version.json（记录生成时 pr-demos main 的提交号）
function writeSite(root, outDir, { sha, toolSha, templateSha }) {
  const entries = inspectSnapshot(root);

  mkdirSync(outDir, { recursive: true });
  // 暂存和最终目录都不应被调用仓收录。
  writeFileSync(join(outDir, '.gitignore'), '*\n');
  writeFileSync(join(outDir, OUT_MARK), 'pr-demos 生成的发布目录：每次生成时整体删除重建\n');
  writeFileSync(join(outDir, 'index.html'), renderIndex(entries, readFileSync(join(root, 'site/template.html'), 'utf8')));
  cpSync(join(root, 'site/assets'), join(outDir, 'assets'), { recursive: true });
  for (const e of entries) {
    const rel = toDemoPath(e.owner, e.repo, toEntryId(e));
    cpSync(join(root, rel), join(outDir, rel), { recursive: true });
    const erel = `entries/${e.owner}/${e.repo}/${toEntryId(e)}.json`;
    mkdirSync(dirname(join(outDir, erel)), { recursive: true });
    cpSync(join(root, erel), join(outDir, erel));
  }
  writeFileSync(join(outDir, 'version.json'), `${JSON.stringify({ sha, toolSha, templateSha, entries: entries.length }, null, 2)}\n`);
  return { entries };
}

// 只检查受控内容树，不读取其他工作区或执行其中的脚本。
function checkTree(dir) {
  if (!lstatSync(dir).isDirectory()) throw new Error('内容目录不能是软链');
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    if (item.isDirectory()) checkTree(join(dir, item.name));
    else if (!item.isFile()) throw new Error('内容树只允许普通文件和目录');
  }
}

export function inspectSnapshot(root) {
  for (const sub of ['site', 'entries', 'demos']) checkTree(join(root, sub));
  const entries = selectEntries(root);
  if (!entries.length) throw new Error('索引为空，停止生成');
  for (const e of entries) {
    const dir = join(root, toDemoPath(e.owner, e.repo, toEntryId(e)));
    const paths = isIssueEntry(e) ? e.versions.map(x => join(dir, 'v' + x.v)) : [dir];
    for (const path of paths) {
      if (!lstatSync(join(path, 'index.html')).isFile()) throw new Error('演示入口必须是普通文件');
    }
  }
  checkTree(join(root, 'site/assets'));
  renderIndex(entries, readFileSync(join(root, 'site/template.html'), 'utf8'));
  return entries;
}

export function buildSite(root, outDir, versions) {
  const problem = checkOutDirReusable(outDir);
  if (problem) throw new Error(problem);
  mkdirSync(dirname(outDir), { recursive: true });
  const stage = mkdtempSync(join(dirname(outDir), '.pr-demos-'));
  const backup = join(stage, 'previous');
  const next = join(stage, 'next');
  try {
    writeFileSync(join(stage, '.gitignore'), '*\n');
    const result = writeSite(root, next, versions);
    if (existsSync(outDir)) renameSync(outDir, backup);
    try {
      renameSync(next, outDir);
    } catch (err) {
      if (existsSync(backup)) renameSync(backup, outDir);
      throw err;
    }
    rmSync(backup, { recursive: true, force: true });
    return result;
  } finally {
    if (!existsSync(backup)) rmSync(stage, { recursive: true, force: true });
  }
}
