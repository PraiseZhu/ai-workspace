#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync, existsSync, unlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportRepoName } from './mivo-repo.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const out = { from: [], outDir: null, assertClean: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--from' || argv[i] === '--also') out.from.push(argv[++i]);
    else if (argv[i] === '--out-dir') out.outDir = argv[++i];
    else if (argv[i] === '--assert-clean-canvas') out.assertClean = true;
  }
  return out;
}

function decide(week) {
  if (week.fetch_failed || week.prs_fetch_failed || week.research_fetch_failed) return { error: 'fetch_failed' };
  const prs = Array.isArray(week.prs) ? week.prs : [];
  const research = Array.isArray(week.research) ? week.research : (Array.isArray(week.sessions) ? week.sessions : []);
  const prCount = prs.length || Number(week.summary?.total) || 0;
  const researchCount = research.length;
  if (prCount === 0 && researchCount === 0) return { mode: 'vacation', prs, research, prCount, researchCount };
  return { mode: 'tables', prs, research, prCount, researchCount };
}

function cell(v) {
  return String(v ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

function mdTable(headers, rows, emptyLabel) {
  const body = rows.length ? rows : [headers.map((_, i) => (i === 0 ? emptyLabel : ''))];
  const head = `| ${headers.join(' | ')} |`;
  const sep = `| ${headers.map(() => '---').join(' | ')} |`;
  const lines = body.map((r) => `| ${headers.map((_, i) => cell(r[i])).join(' | ')} |`);
  return [head, sep, ...lines].join('\n');
}

function repoName(p) {
  return reportRepoName(p.repo) || p.repo || '?';
}

function groupPrs(prs) {
  const by = new Map();
  for (const p of prs || []) {
    if (!p || typeof p !== 'object') continue;
    const repo = repoName(p);
    if (!by.has(repo)) by.set(repo, { repo, total: 0, merged: 0, closed: 0, open: 0, titles: [] });
    const g = by.get(repo);
    g.total += 1;
    const st = String(p.state || '').toLowerCase();
    if (st === 'merged') g.merged += 1;
    else if (st === 'open' || st === 'opened') g.open += 1;
    else if (st === 'closed') g.closed += 1;
    if (p.title) g.titles.push(String(p.title));
  }
  return [...by.values()].sort((a, b) => b.total - a.total);
}

function countStates(prs) {
  const out = { merged: 0, closed: 0, open: 0 };
  for (const p of prs || []) {
    const st = String(p?.state || '').toLowerCase();
    if (st === 'merged') out.merged += 1;
    else if (st === 'open' || st === 'opened') out.open += 1;
    else if (st === 'closed') out.closed += 1;
  }
  return out;
}

function defaultWhat(group, humanize) {
  const pinned = humanize?.byRepo?.[group.repo];
  if (pinned) return pinned;
  const bits = [];
  if (group.merged) bits.push(`${group.merged} 已合并`);
  if (group.closed) bits.push(`${group.closed} 已关闭`);
  if (group.open) bits.push(`${group.open} 未合并`);
  const sample = group.titles.slice(0, 2).join('；');
  return [bits.join(' / '), sample].filter(Boolean).join('。');
}

function dateRangeLabel(week) {
  const pinned = week.humanize?.range;
  if (pinned) return pinned;
  const start = week.window?.lastMondayLocal || week.startLocal;
  const end = week.window?.thisMondayLocal;
  if (start && end) return `${start}–${end}`;
  return '上周';
}

function writeShareMd(outDir, name, body) {
  writeFileSync(join(outDir, name), body.endsWith('\n') ? body : `${body}\n`);
  return body;
}

function renderVacationPng(outDir) {
  const tmp = join(outDir, '_payload.json');
  writeFileSync(tmp, JSON.stringify({ mode: 'vacation', label: '两次 collect 成功且均为 0' }));
  const r = spawnSync('python3', [join(ROOT, 'scripts', 'render-png.py'), '--payload', tmp, '--out-dir', outDir], { encoding: 'utf8' });
  try { unlinkSync(tmp); } catch {}
  if (r.status !== 0) {
    process.stderr.write((r.stderr || r.stdout || 'render failed') + '\n');
    process.exit(r.status || 2);
  }
}

function renderOne(week, outDir, assertClean) {
  const d = decide(week);
  if (d.error) {
    process.stderr.write(d.error + '\n');
    process.exit(2);
  }
  mkdirSync(outDir, { recursive: true });
  for (const leftover of ['prs.png', 'research.png', 'vacation.png', 'prs.md', 'research.md']) {
    const f = join(outDir, leftover);
    if (existsSync(f)) unlinkSync(f);
  }
  const meta = {
    canvas_reset: true,
    node_ids: [],
    mode: d.mode,
    export: d.mode === 'tables' ? 'cindy-share-as-image' : 'local-png',
  };
  if (d.mode === 'vacation') {
    renderVacationPng(outDir);
    meta.node_ids = ['vacation'];
    if (existsSync(join(outDir, 'prs.png')) || existsSync(join(outDir, 'research.png'))) {
      process.stderr.write('vacation must not keep tables\n');
      process.exit(2);
    }
    const bytes = existsSync(join(outDir, 'vacation.png')) ? readFileSync(join(outDir, 'vacation.png')).length : 0;
    if (bytes < 1000) {
      process.stderr.write('export empty\n');
      process.exit(2);
    }
  } else {
    const states = countStates(d.prs);
    const groups = groupPrs(d.prs);
    const repoCount = new Set(d.prs.filter((p) => p && typeof p === 'object').map((p) => String(p.repo || '').split('/').pop() || '?')).size;
    const humanize = week.humanize || {};
    const range = dateRangeLabel(week);
    const prLead = d.prCount === 0
      ? '本周无 PR'
      : `上周（${range}）共 ${d.prCount} 个 PR，覆盖 ${repoCount} 个仓库。${states.merged} 已合并、${states.closed} 已关闭、${states.open} 未合并。`;
    const prRows = d.prCount === 0
      ? []
      : groups.map((g) => [g.repo, String(g.total), defaultWhat(g, humanize)]);
    const prMd = [
      prLead,
      '',
      mdTable(['仓库', 'PR数', '具体做了什么'], prRows, '本周无 PR'),
    ].join('\n');
    const rsNote = d.researchCount === 0 ? '本周无调研' : `research=${d.researchCount}`;
    const rsRows = (d.research || []).filter((s) => s && typeof s === 'object').map((s) => [
      s.date || '',
      s.title || '',
      s.msgs ?? s.messageCount ?? '',
    ]);
    const rsMd = [
      `Mivo 插件调研 · ${rsNote}`,
      '',
      mdTable(['日期', '标题', '消息数'], rsRows, '本周无调研'),
    ].join('\n');
    writeShareMd(outDir, 'prs.md', prMd);
    writeShareMd(outDir, 'research.md', rsMd);
    meta.node_ids = ['prs', 'research'];
    meta.pr_caption = d.prCount === 0 ? '本周无 PR' : `prs=${d.prCount}`;
    meta.research_caption = rsNote;
    meta.counts = { prs: d.prCount, research: d.researchCount, ...states, repos: groups.length };
    meta.share_as_image = {
      messages: ['prs.md', 'research.md'],
      instruction: '把 prs.md / research.md 作为本轮中间文本块发出，再用 cindy_computer 点该块的「分享为图片」下载覆盖 prs.png / research.png。禁止 Pillow / mivo-canvas / cindy-art 出表。',
    };
    if (existsSync(join(outDir, 'prs.png')) || existsSync(join(outDir, 'research.png'))) {
      process.stderr.write('tables must not emit local png\n');
      process.exit(2);
    }
    if (existsSync(join(outDir, 'vacation.png'))) {
      process.stderr.write('tables must not emit vacation\n');
      process.exit(2);
    }
    for (const name of ['prs.md', 'research.md']) {
      const bytes = existsSync(join(outDir, name)) ? readFileSync(join(outDir, name)).length : 0;
      if (bytes < 20) {
        process.stderr.write('export empty\n');
        process.exit(2);
      }
    }
  }
  if (assertClean && !meta.canvas_reset) {
    process.stderr.write('canvas not reset\n');
    process.exit(2);
  }
  writeFileSync(join(outDir, 'render-meta.json'), JSON.stringify(meta, null, 2));
  return meta;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.from.length || !args.outDir) {
    process.stderr.write('usage: render-report.mjs --from <week.json> [--also <week.json>] --out-dir <dir>\n');
    process.exit(2);
  }
  const metas = args.from.map((f, i) => renderOne(
    JSON.parse(readFileSync(f, 'utf8')),
    args.from.length === 1 ? args.outDir : join(args.outDir, String(i)),
    args.assertClean,
  ));
  console.log(JSON.stringify({ ok: true, canvas_reset: true, metas }, null, 2));
}

main();
