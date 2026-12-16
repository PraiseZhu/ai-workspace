#!/usr/bin/env node
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function readJson(rel) {
  return JSON.parse(readFileSync(join(ROOT, rel), 'utf8'));
}

function fail(msg) {
  console.error(msg);
  process.exit(2);
}

const argv = process.argv.slice(2);

if (argv.includes('--skeleton')) {
  const need = ['SKILL.md', 'config/report.json', 'config/style-rules.json', 'scripts', 'tests', 'runs'];
  const miss = need.filter((p) => !existsSync(join(ROOT, p)));
  if (miss.length) fail('missing ' + miss.join(','));
  const skill = readFileSync(join(ROOT, 'SKILL.md'), 'utf8');
  for (const w of ['weekly', 'AIGC周报']) {
    if (!skill.includes(w)) fail('SKILL.md missing ' + w);
  }
  const link = '/Users/praise/.claude/skills/weekly-aigc-report';
  if (!existsSync(link)) fail('symlink missing ' + link);
  if (realpathSync(link) !== realpathSync(ROOT)) fail(`symlink ${realpathSync(link)} != ${ROOT}`);
  console.log(JSON.stringify({ ok: true, check: 'skeleton' }));
  process.exit(0);
}

if (argv.includes('--config-tools')) {
  const tools = readJson('config/feishu-tools.json');
  const skill = readFileSync(join(ROOT, 'SKILL.md'), 'utf8');
  for (const bad of tools.forbidden || []) {
    if (skill.includes('`' + bad + '`') && !skill.includes('禁止 `' + bad) && !skill.includes('禁止 ' + bad)) {
      fail('SKILL.md contains forbidden tool ' + bad);
    }
  }
  const probe = join(ROOT, 'runs', 'write-path-probe.json');
  if (existsSync(probe)) {
    const p = JSON.parse(readFileSync(probe, 'utf8'));
    for (const t of p.tools || []) {
      if (![tools.append_blocks, tools.upload_image].includes(t)) fail('probe tool mismatch ' + t);
    }
  }
  console.log(JSON.stringify({ ok: true, check: 'config-tools' }));
  process.exit(0);
}

if (argv.includes('--locate-spec')) {
  const cfg = readJson('config/report.json');
  if (cfg.locate?.strategy !== 'mention_only') fail('locate.strategy');
  const texts = [readFileSync(join(ROOT, 'SKILL.md'), 'utf8'), JSON.stringify(cfg)];
  for (const t of texts) {
    if (t.includes('纪要没建') || t.includes('还没有本人行') || t.includes('格里已有图则跳过')) fail('forbidden defense text present');
    if (!t.includes('右边') && !JSON.stringify(cfg.locate).includes('right_of_mention')) fail('must post to the column right of @本人');
  }
  console.log(JSON.stringify({ ok: true, check: 'locate-spec' }));
  process.exit(0);
}

if (argv.includes('--model-pin')) {
  const m = readJson('config/models.json');
  if (m.humanize?.model !== 'deepseek/deepseek-v4-flash' || m.humanize?.effort !== 'max') fail('model pin mismatch');
  console.log(JSON.stringify({ ok: true, check: 'model-pin' }));
  process.exit(0);
}

if (argv.includes('--schedule-spec')) {
  const s = readJson('config/schedule.json');
  if (s.cron !== '5-59/5 9-18 * * 1') fail('cron');
  if (s.timezone !== 'Asia/Shanghai') fail('tz');
  if (s.silentWhenIdle !== true) fail('silent');
  if (s.hook?.exit_run !== 0 || s.hook?.exit_skip !== 2) fail('hook exits');
  const skill = readFileSync(join(ROOT, 'SKILL.md'), 'utf8');
  if (!skill.includes('schedule_create') || !skill.includes('授权')) fail('SKILL missing schedule auth note');
  console.log(JSON.stringify({ ok: true, check: 'schedule-spec' }));
  process.exit(0);
}

if (argv.includes('--no-feishu-write-in-scripts')) {
  const dir = join(ROOT, 'scripts');
  for (const f of readdirSync(dir)) {
    if (!f.endsWith('.mjs') || f === 'post-image.mjs') continue;
    const t = readFileSync(join(dir, f), 'utf8');
    if (/\bghost_call\b/.test(t) && /docx_upload_image|docx_append_blocks/.test(t)) fail(f + ' writes feishu');
  }
  console.log(JSON.stringify({ ok: true, check: 'no-feishu-write' }));
  process.exit(0);
}

if (argv.includes('--trigger-sync')) {
  const skill = readFileSync(join(ROOT, 'SKILL.md'), 'utf8');
  const rules = readFileSync('/Users/praise/.claude/rules/skill-trigger-scan.md', 'utf8');
  const words = ['AIGC周报', 'weekly aigc report', '周会纪要贴图'];
  const missing = words.filter((w) => !skill.includes(w) || !rules.includes(w));
  if (missing.length) fail('missing ' + missing.join(','));
  console.log(JSON.stringify({ ok: true, check: 'trigger-sync' }));
  process.exit(0);
}

const file = argv.find((a) => a.endsWith('.md'));
const prsIdx = argv.indexOf('--prs');
if (file && prsIdx >= 0) {
  const md = readFileSync(file, 'utf8');
  const prs = JSON.parse(readFileSync(argv[prsIdx + 1], 'utf8'));
  const total = prs.summary?.total ?? (prs.prs || []).length;
  const m = md.match(/共\s*(\d+)\s*条/) || md.match(/PR\s*(\d+)/);
  const claimed = m ? Number(m[1]) : null;
  const rules = readJson('config/style-rules.json');
  const hits = [];
  for (const w of rules.bannedJargon || []) if (md.includes(w)) hits.push(w);
  for (const w of rules.bannedCliches || []) if (md.includes(w)) hits.push(w);
  for (const w of rules.bannedAbstractNouns?.patterns || []) if (md.includes(w)) hits.push(w);
  if (claimed !== null && claimed !== total) {
    console.error(`count mismatch claimed=${claimed} actual=${total}`);
    process.exit(1);
  }
  if (hits.length) {
    console.error('style hits ' + hits.join(','));
    process.exit(1);
  }
  const emptyWeek = total === 0 && (prs.research || []).length === 0 && !prs.fetch_failed;
  if (emptyWeek) {
    const tableHeaders = ['仓', '#', '标题', '状态', '日期', '消息数'];
    const headerHits = tableHeaders.filter((h) => md.includes(h));
    if (headerHits.length) {
      console.error('empty week still has table headers ' + headerHits.join(','));
      process.exit(1);
    }
  }
  console.log(JSON.stringify({ ok: true, total, claimed }));
  process.exit(0);
}

console.error('usage: check-gates.mjs --skeleton|--config-tools|...');
process.exit(2);
