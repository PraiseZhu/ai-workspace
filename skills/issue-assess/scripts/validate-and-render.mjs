#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, realpathSync, lstatSync } from 'node:fs';
import { resolve, join, isAbsolute, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { assertContext, sourceKey, sourceRecords, recordState } from './context-integrity.mjs';
import { checkStyle } from './style-check.mjs';

const shaPattern = /^[a-f0-9]{40}$/;
const textValue = x => typeof x === 'string' && Boolean(x.trim());
const httpsUrl = x => { try { const u = new URL(x); return u.protocol === 'https:' && !u.username && !u.password; } catch { return false; } };
const normalize = s => s.replace(/\s+/g, ' ').trim();
const TOKEN = /\[\[([A-Za-z0-9_.-]+)\]\]/g;
const DONE_WHEN = /才算|完成条件|通过条件|验收|关闭/;
export const NON_PRODUCT_SECTION = '判断依据与范围';
export const coverageFacets = ['problem', 'existing_capability', 'preserved_behavior', 'recovery', 'quantitative_checks', 'related_scope', 'decision_boundary', 'verification_boundary'];
function gitBlob(repoDir, sha, path) {
  const r = spawnSync('git', ['-C', repoDir, 'show', `${sha}:${path}`], { encoding: 'utf8', timeout: 30000, maxBuffer: 12 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } });
  if (r.error || r.status !== 0) throw new Error('Git 对象不可读');
  return r.stdout;
}
// A materialized snapshot of the pinned SHA (no git data); only for in-session self-checks.
export function snapshotBlob(root, _sha, path) {
  const target = join(root, path);
  if (path.split('/').includes('..') || lstatSync(target).isSymbolicLink()) throw new Error('快照路径不安全');
  return readFileSync(target, 'utf8');
}
const sentences = s => (s.match(/[。！？]/g) || []).length || 1;
const proseFields = a => [a.judgement, a.action?.text, a.action?.done_when, ...(Array.isArray(a.basis_sections) ? a.basis_sections : []).flatMap(s => (Array.isArray(s?.items) ? s.items : []).map(i => i?.text)), a.closing?.method, ...(Array.isArray(a.closing?.open_points) ? a.closing.open_points : [])].filter(textValue);
export function validate(a, context, repos, readBlob = gitBlob) {
  const errors = [], checked = [];
  try { assertContext(context); } catch (e) { errors.push(e.message); }
  if (a.schema_version !== 3) errors.push('schema_version 必须为 3；旧稿请保留，不原地迁移');
  if (!httpsUrl(a.issue_url) || a.issue_url !== context.issue?.url) errors.push('issue_url 与输入不一致');
  if (!['standard', 'non_product'].includes(a.kind)) errors.push('kind 只能是 standard 或 non_product');
  const indexesValid = indexes => Array.isArray(indexes) && indexes.length > 0 && indexes.every(i => Number.isInteger(i) && i >= 0 && i < (a.findings?.length || 0));
  if (!textValue(a.judgement)) errors.push('judgement 不能为空');
  else if (sentences(a.judgement.replace(TOKEN, '')) > 3 || Array.from(a.judgement).length > 320) errors.push('judgement 最多 3 句、320 字');
  const basis = a.decision_basis;
  if (!basis || !indexesValid(basis.finding_indexes)) errors.push('总判断必须关联支持它的 finding_indexes');
  for (const name of ['conditions', 'unknowns']) if (!Array.isArray(basis?.[name]) || basis[name].some(x => !textValue(x))) errors.push(`decision_basis.${name} 必须为字符串数组`);
  if (!textValue(basis?.countercheck)) errors.push('缺少关键结论的反证核对说明');
  if (((context.data_gaps || []).length || (context.scene?.unknowns || []).length) && !basis?.unknowns?.length) errors.push('输入仍有未知项，判断必须明确保留关键 unknowns');
  const action = a.action;
  if (!action || !textValue(action.text) || !indexesValid(action.basis)) errors.push('action 需要 text 和对应的 basis finding 索引');
  if (!textValue(action?.done_when) || !DONE_WHEN.test(action.done_when)) errors.push('action.done_when 必须写明什么情况算完成/通过');
  const sections = Array.isArray(a.basis_sections) ? a.basis_sections : [];
  const [minSections, maxSections] = a.kind === 'non_product' ? [1, 1] : [1, 2];
  if (sections.length < minSections || sections.length > maxSections) errors.push(`basis_sections 数量应为 ${minSections}–${maxSections}`);
  if (a.kind === 'non_product' && sections[0] && sections[0].title !== NON_PRODUCT_SECTION) errors.push(`non_product 的依据小节标题固定为「${NON_PRODUCT_SECTION}」`);
  for (const s of sections) {
    if (!textValue(s?.title) || typeof s.list !== 'boolean' || !Array.isArray(s.items) || s.items.length < 1 || s.items.length > 4) { errors.push('每个依据小节需要标题、list 布尔值和 1–4 条 items'); continue; }
    for (const item of s.items) if (!textValue(item?.text) || !indexesValid(item.finding_indexes)) errors.push(`依据「${s.title}」的每条 item 需要正文和 finding_indexes`);
  }
  if (!a.closing || !textValue(a.closing.method) || !Array.isArray(a.closing.open_points) || a.closing.open_points.some(x => !textValue(x))) errors.push('closing 需要 method 和 open_points 字符串数组');
  const baselines = Array.isArray(a.baselines) ? a.baselines : [];
  for (const b of baselines) if (!textValue(b.repo) || !shaPattern.test(b.sha) || !textValue(b.label)) errors.push('无效 baseline');
  if (!baselines.some(b => b.repo === context.baseline?.repo && b.sha === context.baseline?.sha)) errors.push('缺少输入固定的 baseline');
  const evidence = Array.isArray(a.evidence) ? a.evidence : [], ids = new Set();
  const records = sourceRecords(context);
  if (!evidence.length) errors.push('缺少 evidence');
  for (const e of evidence) {
    if (!textValue(e.id) || ids.has(e.id)) errors.push('evidence id 为空或重复');
    ids.add(e.id);
    if (e.type === 'code') {
      if (!baselines.some(b => b.repo === e.repo && b.sha === e.sha)) { errors.push(`${e.id}: 证据 SHA 未固定`); continue; }
      if (!textValue(e.path) || e.path.startsWith('/') || e.path.includes('\\') || e.path.includes(':') || e.path.split('/').some(p => p === '..' || p === '.' || !p)) { errors.push(`${e.id}: 非法源码路径`); continue; }
      if (!Number.isInteger(e.line_start) || !Number.isInteger(e.line_end) || e.line_start < 1 || e.line_end < e.line_start || e.line_end - e.line_start > 120 || !textValue(e.quote)) { errors.push(`${e.id}: 需要有效行号和短原文`); continue; }
      if (!repos[e.repo]) { errors.push(`${e.id}: 缺少仓库映射 ${e.repo}`); continue; }
      try {
        const lines = readBlob(repos[e.repo], e.sha, e.path).split('\n');
        if (e.line_end > lines.length || !normalize(lines.slice(e.line_start - 1, e.line_end).join('\n')).includes(normalize(e.quote))) errors.push(`${e.id}: 原文与指定行号不符`);
        else checked.push({ id: e.id, kind: 'git-quote', sha: e.sha, path: e.path, line_start: e.line_start, line_end: e.line_end });
      } catch { errors.push(`${e.id}: 无法读取固定 Git 对象`); }
    } else if (['issue', 'pr', 'web', 'run'].includes(e.type)) {
      if (!httpsUrl(e.url) || !textValue(e.note)) errors.push(`${e.id}: 缺少 HTTPS URL 或 note`);
      if (e.type === 'run') {
        const receipt = (context.run_receipts || []).find(r => r.url === e.url);
        const check = receipt?.checks?.find(c => c.id === e.check_id);
        if (context.analysis_policy?.execution !== 'allowed' || !context.analysis_policy?.allowed_run_urls?.includes(e.url)
          || !receipt || receipt.executed_by !== 'this-task' || !textValue(receipt.command) || !textValue(receipt.environment)
          || !Number.isFinite(Date.parse(receipt.executed_at)) || !baselines.some(b => b.repo === receipt.repo && b.sha === receipt.sha)
          || check?.result !== 'pass' || !textValue(e.quote) || e.quote !== check?.assertion) errors.push(`${e.id}: 缺少绑定本次版本、场景和具体断言结果的执行回执`);
        else checked.push({ id: e.id, kind: 'recorded-run-check', url: e.url, check_id: e.check_id });
      } else {
        const source = records.find(r => sourceKey(r.url) === sourceKey(e.url));
        if (!source || !textValue(e.quote) || !normalize([source.title, source.body].filter(Boolean).join('\n')).includes(normalize(e.quote))) errors.push(`${e.id}: 外链短引不在冻结材料中；先补采集，不用 note 代替原文`);
        else checked.push({ id: e.id, kind: 'snapshot-quote', url: e.url });
      }
    } else errors.push(`${e.id}: 不支持的 evidence type`);
  }
  for (const text of proseFields(a)) for (const [, id] of text.matchAll(TOKEN)) {
    const e = evidence.find(x => x.id === id);
    if (!e) errors.push(`正文引用了不存在的证据 [[${id}]]`);
    else if (!textValue(e.label)) errors.push(`${id}: 正文引用的证据需要 label（链接文字）`);
  }
  if (!Array.isArray(a.findings) || !a.findings.length) errors.push('缺少 findings');
  for (const f of a.findings || []) {
    if (!textValue(f.claim) || !['observed', 'reported', 'inferred', 'tested'].includes(f.status)) errors.push('无效 finding');
    if (!Array.isArray(f.evidence_ids) || !f.evidence_ids.length || f.evidence_ids.some(id => !ids.has(id))) errors.push('finding 引用不存在或缺失的 evidence');
    if (f.status === 'tested' && !evidence.some(e => e.type === 'run' && f.evidence_ids?.includes(e.id))) errors.push('tested 缺少本次运行回执');
  }
  if (!Array.isArray(a.related)) errors.push('related 必须是数组');
  for (const r of a.related || []) {
    const source = (context.related || []).find(s => sourceKey(s.url) === sourceKey(r.url));
    if (!httpsUrl(r.url) || !textValue(r.relationship) || !source || r.state !== recordState(source) || r.as_of !== source.observed_at) errors.push('相关记录的状态/核对时刻必须与冻结来源一致；merged 不等于已发布');
  }
  if (context.analysis_policy?.require_coverage) {
    if (!Array.isArray(a.coverage)) errors.push('缺少覆盖复核');
    const seen = new Set();
    for (const item of Array.isArray(a.coverage) ? a.coverage : []) {
      if (!coverageFacets.includes(item.facet) || seen.has(item.facet)) errors.push('覆盖项未知或重复');
      seen.add(item.facet);
      if (!['checked', 'not_applicable', 'missing'].includes(item.status) || !textValue(item.note)) errors.push(`${item.facet}: 缺少状态或理由`);
      if (!Array.isArray(item.finding_indexes) || item.finding_indexes.some(i => !Number.isInteger(i) || i < 0 || i >= (a.findings?.length || 0))) errors.push(`${item.facet}: 最终正文索引无效`);
      if (item.status === 'checked' && !item.finding_indexes?.length) errors.push(`${item.facet}: 已核对项必须落到最终正文`);
    }
    if (coverageFacets.some(f => !seen.has(f))) errors.push('覆盖复核不完整');
  }
  if (!errors.length) {
    for (const update of [false, true]) {
      const out = render(a, context, { update });
      errors.push(...checkStyle(out.comment, { kind: a.kind }).errors.map(x => `样式${update ? '（更新稿）' : ''}：${x}`));
    }
    if (Array.from(render(a, context).summary).length > 1000) errors.push('摘要超过 1000 字符；缩短判断、关键条件/未知或行动，不得截断条件');
  }
  return { ok: errors.length === 0, errors, checked, semantic_correctness: 'not_proven', url_contents: 'not_verified' };
}

// The renderer owns the 判断/行动 labels; a label the writer repeated inside the text would print twice (2026-10-13 #909).
const JUDGEMENT_LABEL = /^\s*\*{0,2}(?:更新／)?判断\*{0,2}[：:]\*{0,2}\s*/;
const ACTION_LABEL = /^\s*\*{0,2}(?:首要)?行动\*{0,2}[：:]\*{0,2}\s*/;
// Cindy-style comment: 判断 → 行动 → 1–2 个依据小节 → 基线收尾。countercheck/coverage stay internal.
export function render(a, context, { update = false } = {}) {
  a = { ...a, judgement: a.judgement.replace(JUDGEMENT_LABEL, ''), action: { ...a.action, text: a.action.text.replace(ACTION_LABEL, '') } };
  const sourceLink = e => e.type === 'code' ? `https://github.com/${e.repo}/blob/${e.sha}/${e.path.split('/').map(encodeURIComponent).join('/')}#L${e.line_start}-L${e.line_end}` : e.url;
  const byId = new Map(a.evidence.map(e => [e.id, e]));
  const link = text => text.replace(TOKEN, (_, id) => { const e = byId.get(id); return `[${e.label}](${sourceLink(e)})`; });
  const strip = text => text.replace(TOKEN, (_, id) => byId.get(id)?.label || id);
  const sentence = s => /[。！？]$/.test(s.trim()) ? s.trim() : s.trim() + '。';
  const clause = s => s.trim().replace(/[。；;.]+$/, '');
  const basis = a.decision_basis;
  const comments = (context.comments || []).length;
  // Conditions, key unknowns and coverage gaps stay visible in the closing paragraph instead of separate columns.
  const missing = (a.coverage || []).filter(x => x.status === 'missing').map(x => x.note);
  const pending = [...new Set([...(context.data_gaps || []), ...basis.unknowns, ...a.closing.open_points, ...missing].map(clause))];
  const blocks = [
    `**${update ? '更新／判断' : '判断'}：**${link(a.judgement)}`,
    `**行动：**${sentence(link(a.action.text))}${sentence(link(a.action.done_when))}`,
    ...a.basis_sections.map(s => `### ${s.title}\n\n${s.items.map(i => s.list ? `- ${link(i.text)}` : link(i.text)).join(s.list ? '\n' : '\n\n')}`),
    `核查基线为 \`${context.baseline.sha}\`，${comments ? `已读取当前 Issue 的 ${comments} 条评论` : '当前 Issue 无评论'}；${sentence(link(a.closing.method))}` +
      `${basis.conditions.length ? `该判断的前提：${basis.conditions.map(clause).join('；')}。` : ''}${pending.length ? `尚缺：${pending.map(x => clause(link(x))).join('；')}。` : ''}`,
  ];
  const summary = [
    `**判断**：${strip(a.judgement)}`,
    basis.conditions.length ? `**成立条件**：${basis.conditions.join('；')}` : '',
    basis.unknowns.length ? `**尚缺**：${basis.unknowns.join('；')}` : '',
    `**行动**：${sentence(strip(a.action.text))}${sentence(strip(a.action.done_when))}`,
    `受检范围：${context.baseline.repo} @ ${context.baseline.sha.slice(0, 12)}。`,
  ].filter(Boolean).join('\n\n') + '\n';
  return { comment: blocks.join('\n\n') + '\n', summary };
}

function cli(argv) {
  const o = { repos: {}, snapshots: {}, checkOnly: false }, keys = { '--assessment': 'assessment', '--context': 'context', '--out-dir': 'outDir', '--task-dir': 'taskDir' };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--check-only') { o.checkOnly = true; continue; }
    const v = argv[++i];
    if (!v) throw new Error(`参数缺值: ${k}`);
    if (k === '--repo' || k === '--snapshot') {
      const index = v.indexOf('=');
      if (index < 1) throw new Error(`${k} 格式应为 OWNER/REPO=/path`);
      o[k === '--repo' ? 'repos' : 'snapshots'][v.slice(0,index)] = resolve(v.slice(index+1));
    } else if (keys[k]) o[keys[k]] = v;
    else throw new Error(`未知参数: ${k}`);
  }
  if (Object.keys(o.repos).length && Object.keys(o.snapshots).length) throw new Error('--repo 与 --snapshot 只能二选一');
  if (!o.assessment || !o.context) throw new Error('需要 --assessment --context（绝对路径）');
  if (o.checkOnly) {
    if (![o.assessment, o.context].every(isAbsolute)) throw new Error('输入路径必须为绝对路径');
    return o;
  }
  if (Object.keys(o.snapshots).length) throw new Error('--snapshot 只用于 --check-only 自检；正式渲染必须用 --repo 读取固定 Git 对象');
  if (!o.taskDir) throw new Error('需要 --assessment --context --task-dir（绝对路径）');
  if (![o.assessment, o.context, o.taskDir, ...(o.outDir ? [o.outDir] : [])].every(isAbsolute)) throw new Error('输入、任务和输出路径必须为绝对路径，避免继承错误 cwd');
  o.taskDir = realpathSync(o.taskDir);
  if (dirname(realpathSync(o.assessment)) !== o.taskDir) throw new Error('assessment 必须位于本次 task-dir 根目录');
  if (o.outDir && (realpathSync(dirname(o.outDir)) !== o.taskDir || !/^rendered-\d{2,}$/.test(o.outDir.split('/').at(-1)))) throw new Error('out-dir 必须为 task-dir 内的新 rendered-NN 子目录');
  return o;
}
if (process.argv[1] && existsSync(resolve(process.argv[1])) && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]))) {
  try {
    const o = cli(process.argv.slice(2));
    const raw = readFileSync(o.assessment, 'utf8'), a = JSON.parse(raw), context = JSON.parse(readFileSync(o.context, 'utf8'));
    const snapshot = Object.keys(o.snapshots).length > 0;
    const result = validate(a, context, snapshot ? o.snapshots : o.repos, snapshot ? snapshotBlob : undefined);
    if (o.checkOnly) {
      console.log(JSON.stringify({ ok: result.ok, errors: result.errors, citations_checked: result.checked.length }));
      process.exitCode = result.ok ? 0 : 1;
    } else {
      if (!result.ok) throw new Error(result.errors.join('\n'));
      if (o.outDir && existsSync(o.outDir)) throw new Error('输出目录已存在，请使用新目录保留历史结果');
      const output = render(a, context);
      if (o.outDir) mkdirSync(o.outDir);
      else {
        for (let version = 1; ; version++) {
          const candidate = join(o.taskDir, `rendered-${String(version).padStart(2,'0')}`);
          try { mkdirSync(candidate); o.outDir = candidate; break; }
          catch (e) { if (e.code !== 'EEXIST') throw e; }
        }
      }
      writeFileSync(join(o.outDir, 'assessment.json'), raw, { flag: 'wx', mode: 0o600 });
      writeFileSync(join(o.outDir, 'comment.md'), output.comment, { flag: 'wx', mode: 0o600 });
      writeFileSync(join(o.outDir, 'summary.md'), output.summary, { flag: 'wx', mode: 0o600 });
      writeFileSync(join(o.outDir, 'validation.json'), JSON.stringify({ ...result, assessment_sha256: createHash('sha256').update(raw).digest('hex'), comment_sha256: createHash('sha256').update(output.comment).digest('hex'), summary_sha256: createHash('sha256').update(output.summary).digest('hex'), context_snapshot_sha256: context.snapshot_sha256, validated_at: new Date().toISOString() }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      console.log(JSON.stringify({ ok: true, output: resolve(o.outDir), citations_checked: result.checked.length, semantic_correctness: result.semantic_correctness }));
    }
  } catch (e) { console.error(`校验失败：${e.message}`); process.exitCode = 1; }
}
