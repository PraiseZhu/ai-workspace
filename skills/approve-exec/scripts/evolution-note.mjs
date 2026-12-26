#!/usr/bin/env node
// evolution-note.mjs — approve-exec 自进化台账的唯一读写通道（对应 SKILL「自进化」节）。
//
// 两份数据（#44）：
//   - 本机记录 <LOCAL_DIR>/ledger.json + EVOLUTION.md：所有写入只落这里，不在技能仓留下未提交改动。
//     LOCAL_DIR 默认 ~/.claude/state/approve-exec/evolution，可用 APPROVE_EXEC_EVOLUTION_DIR 重定向。
//   - 仓里基线 <SKILL_ROOT>/evolution/ledger.json + EVOLUTION.md：已入库的历史，只读；
//     只有 `export` 会把本机记录合并写回这里（只写文件、不碰 git，由维护者走 PR）。
//   读取一律看「基线 + 本机」按 fingerprint 合并后的视图。本机条目带 baseRef（写入时基线那条的样子），
//   合并时只把本机相对 baseRef 改过的字段盖到当前基线上，次数按增量叠加；基线之后被别处更新的字段不会被旧副本盖回。
//   冲突：本机新建的条目（baseRef 为空）在基线里也有同名的（别的电脑先收进了仓库），两条是各自独立的记录，
//   不自动合并：视图里先显示基线那条，list 另列 conflicts；export 遇到冲突整次拒绝，
//   用 `resolve --fingerprint <fp> --keep base|local` 选定保留哪条后再 export。
//
// tier: by-design | proposal | auto。扩权与拿不准 = proposal，永不自动落地。
// 测试隔离：APPROVE_EXEC_SKILL_ROOT 重定向基线根目录，APPROVE_EXEC_EVOLUTION_DIR 重定向本机目录。

import { acquireLock } from './lib/state-lock.mjs';
import { combineExperience, toExperience } from './lib/experience-candidate.mjs';
import { specialtyCandidates } from './lib/specialty.mjs';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SKILL_ROOT = process.env.APPROVE_EXEC_SKILL_ROOT
  ? resolve(process.env.APPROVE_EXEC_SKILL_ROOT)
  : resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BASE_LEDGER_FILE = join(SKILL_ROOT, 'evolution', 'ledger.json');
const BASE_MD_FILE = join(SKILL_ROOT, 'EVOLUTION.md');
const LOCAL_DIR = process.env.APPROVE_EXEC_EVOLUTION_DIR
  ? resolve(process.env.APPROVE_EXEC_EVOLUTION_DIR)
  : join(homedir(), '.claude', 'state', 'approve-exec', 'evolution');
const LEDGER_FILE = join(LOCAL_DIR, 'ledger.json');
const MD_FILE = join(LOCAL_DIR, 'EVOLUTION.md');

const FINGERPRINT_RE = /^[a-z0-9][a-z0-9-]{2,63}$/;
const TIERS = ['by-design', 'proposal', 'auto'];
// obsolete：问题所在的流程已经退役（如 2026-11-07 前的台账流程），不再需要处理（#108）。
const STATUSES = ['open', 'landed', 'adopted', 'rejected', 'tracked', 'obsolete', 'expired', 'withdrawn', 'deleted', 'superseded'];

const print = (obj) => console.log(JSON.stringify(obj, null, 2));
const fail = (e) => {
  console.error(String(e?.message || e));
  process.exit(1);
};

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : null;
}

// 文件不存在 = 还没有记录；存在但读不懂就报错，不当成空表覆盖掉。
function readEntries(file) {
  if (!existsSync(file)) return [];
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`台账读不懂，没有改动任何文件：${file}`);
  }
  if (!Array.isArray(parsed?.entries)) throw new Error(`台账缺 entries 数组，没有改动任何文件：${file}`);
  return parsed.entries;
}

const sameValue = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const minIso = (a, b) => (!a ? b : !b ? a : a < b ? a : b);
const maxIso = (a, b) => (!a ? b : !b ? a : a > b ? a : b);

// 三方合并：base = 当前基线条目，local = 本机条目，local.baseRef = 本机写入时的基线条目（新条目为 null）。
function toRebased(base, local) {
  const { baseRef, ...mine } = local;
  if (!base) return mine;
  // 本机先建、基线后来才出现同名条目：不合并，由调用方按冲突处理（toMerged 不会走到这里）。
  if (!baseRef) return { ...base };
  const ref = baseRef;
  const out = { ...base };
  for (const [k, v] of Object.entries(mine)) {
    if (k === 'occurrences') out.occurrences = (base.occurrences ?? 0) + (v ?? 0) - (ref.occurrences ?? 0);
    else if (k === 'firstSeen') out.firstSeen = minIso(base.firstSeen, v);
    else if (k === 'lastSeen') out.lastSeen = maxIso(base.lastSeen, v);
    else if (!sameValue(v, ref[k])) out[k] = v;
  }
  return out;
}

// 键序无关的比较，用来判断「本机这条是否已经写进基线」。
const toCanonical = (v) => (Array.isArray(v) ? v.map(toCanonical)
  : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, toCanonical(v[k])])) : v);
const sameEntry = (a, b) => JSON.stringify(toCanonical(a)) === JSON.stringify(toCanonical(b));

// export 写完基线、没来得及清空本机就中断时，重试不能再叠一遍：
// 当前基线恰好等于「本机这条套在它写入时的基线上」的结果，说明已经写进去了，直接用基线。
function isAlreadyExported(base, local) {
  if (!base) return false;
  return sameEntry(base, toRebased(local.baseRef ?? undefined, local));
}

// 本机新建（baseRef 为空）、基线里却有同名条目、且不是本机自己 export 进去的：两条独立记录，算冲突。
const isConflict = (base, local) => Boolean(base) && !local.baseRef && !isAlreadyExported(base, local);

function toMerged(baseEntries, localEntries) {
  const byFp = new Map(baseEntries.map((e) => [e.fingerprint, e]));
  const conflicts = [];
  for (const e of localEntries) {
    const base = byFp.get(e.fingerprint);
    const experience = base && (base.events || e.events) && !sameEntry(e.baseRef, base);
    if (experience) {
      const merged = combineExperience(base, e);
      if (merged) {
        byFp.set(e.fingerprint, merged);
        continue;
      }
    }
    if (experience || isConflict(base, e)) {
      const { baseRef, ...local } = e;
      conflicts.push({ fingerprint: e.fingerprint, base, local });
      continue;
    }
    byFp.set(e.fingerprint, isAlreadyExported(base, e) ? base : toRebased(base, e));
  }
  return { version: 1, entries: [...byFp.values()], conflicts };
}

const toLedgerFile = ({ conflicts, ...ledger }) => ledger;

// 本机存「改后的整条 + 当前基线那条」，下次合并据此算出本机改了什么。
function toLocalEntry(entry, baseEntries) {
  const base = baseEntries.find((e) => e.fingerprint === entry.fingerprint) ?? null;
  return { ...entry, baseRef: base };
}

function readLedger() {
  const base = readEntries(BASE_LEDGER_FILE);
  const local = readEntries(LEDGER_FILE);
  return { base, local, merged: toMerged(base, local) };
}

// 只写本机目录：本机台账存本机改过的条目，EVOLUTION.md 渲染合并后的全貌。
// 先写临时文件再整体替换，中断时不会留下写了一半的台账。
function writeAtomic(file, text) {
  const tmp = `${file}.tmp-${process.pid}`;
  try {
    writeFileSync(tmp, text);
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}

function writeLocal(localEntries, merged) {
  mkdirSync(LOCAL_DIR, { recursive: true });
  writeAtomic(LEDGER_FILE, JSON.stringify({ version: 1, entries: localEntries }, null, 2) + '\n');
  writeAtomic(MD_FILE, renderMd(merged));
}

function upsert(list, entry) {
  const i = list.findIndex((e) => e.fingerprint === entry.fingerprint);
  if (i >= 0) list[i] = entry;
  else list.push(entry);
}

const fmtDate = (iso) => (iso ?? '').slice(0, 10);

function renderMd({ conflicts = [], ...ledger }) {
  const groups = [
    ['proposal', '## 待维护者拍板(扩权类提案,永不自动落地)', (e) => e.status === 'open'],
    ['auto', '## 已自动落地(拆错/补救工具缺口,不放宽口径)', () => true],
    ['by-design', '## 无法自动化(by-design,只计数观察)', () => true],
  ];
  const rejected = ledger.entries.filter((e) => e.tier === 'proposal' && e.status === 'rejected');
  let md = '# approve-exec 自进化台账\n\n';
  md += '代理记录仅供复盘，提案和采纳状态均不代表本人授权。\n';
  md += '自动生成:由 `scripts/evolution-note.mjs` 从 `evolution/ledger.json`(仓里基线 + 本机记录合并)再生成,**手改本文件会被覆盖**。\n';
  md += '条目按根因 fingerprint 去重;分类与落地规则见 SKILL.md 第⑱节。\n';
  for (const [tier, heading, keep] of groups) {
    const entries = ledger.entries.filter((e) => e.tier === tier && keep(e)
      && !(e.events && conflicts.some(c => c.fingerprint === e.fingerprint)));
    if (!entries.length) continue;
    md += `\n${heading}\n\n`;
    for (const e of entries.slice().sort((a, b) => (b.lastSeen ?? '').localeCompare(a.lastSeen ?? ''))) {
      md += `- \`${e.fingerprint}\` **${e.title}** — 出现 ${e.occurrences} 次,首见 ${fmtDate(e.firstSeen)},最近 ${fmtDate(e.lastSeen)},status: ${e.status}${e.commit ? `,commit \`${e.commit}\`` : ''}\n`;
      if (e.detail) md += `  - 现象:${e.detail}\n`;
      if (e.proposal) md += `  - 提案:${e.proposal}\n`;
      if (e.note) md += `  - 备注:${e.note}\n`;
    }
  }
  const closed = ledger.entries.filter((e) => e.tier === 'proposal' && STATUSES.includes(e.status) && !['open', 'rejected'].includes(e.status));
  if (closed.length) {
    md += '\n## 已处理的提案(已落地 / 已失效)\n\n';
    for (const e of closed) md += `- \`${e.fingerprint}\` ${e.title} — status: ${e.status}${e.note ? `，${e.note}` : ''}\n`;
  }
  if (conflicts.length) {
    md += '\n## 冲突(两台电脑各记了同名的一条,等人用 resolve 选定)\n\n';
    for (const c of conflicts) md += `- \`${c.fingerprint}\` 基线:${c.base.title}(${c.base.status}) / 本机:${c.local.title}(${c.local.status})\n`;
  }
  if (rejected.length) {
    md += '\n## 已否决的提案(留档防止重复提出)\n\n';
    for (const e of rejected) {
      md += `- \`${e.fingerprint}\` ${e.title}${e.note ? ` — ${e.note}` : ''}\n`;
    }
  }
  return md;
}

try {
  const cmd = process.argv[2];
  if (process.argv.includes('--sync')) {
    throw new Error('--sync 已停用（#44）：记录只写本机目录，不再直推 main。要把本机记录收进仓库，用 `export` 写回基线文件后走 PR');
  }
  const accepted = cmd === 'accepted';
  let candidates;
  if (accepted) {
    const raw = readFileSync(0, 'utf8');
    if (Buffer.byteLength(raw) > 65536) throw new Error('验收摘要过长');
    try { candidates = specialtyCandidates(JSON.parse(raw), process.env.APPROVE_EXEC_SPECIALTY); }
    catch { throw new Error('无法解析专业验收摘要'); }
    if (!candidates.length) {
      print({ ok: true, recorded: false });
      process.exit(0);
    }
  }
  // 锁覆盖读取、合并和两个文件的替换。所有写入口共用，等待输入时不持锁。
  if (cmd !== 'list') process.once('exit', acquireLock(join(LOCAL_DIR, 'ledger.lock')));
  const { base, local, merged: ledger } = readLedger();
  const paths = { ledgerFile: LEDGER_FILE, mdFile: MD_FILE, baseLedgerFile: BASE_LEDGER_FILE, baseMdFile: BASE_MD_FILE };

  if (cmd === 'list') {
    print({ ok: true, ...paths, count: ledger.entries.length, localCount: local.length, entries: ledger.entries, conflicts: ledger.conflicts });
    process.exit(0);
  }

  // 把合并视图写回仓里基线，再清空本机记录（已经收进基线了）。不碰 git，由维护者走 PR。
  if (cmd === 'export') {
    if (ledger.conflicts.length) {
      throw new Error(`有 ${ledger.conflicts.length} 条冲突（两台电脑各记了同名的一条），没有改动任何文件：${ledger.conflicts.map((c) => c.fingerprint).join(', ')}。`
        + '先看 `list` 的 conflicts，再用 `resolve --fingerprint <fp> --keep base|local` 逐条选定');
    }
    mkdirSync(dirname(BASE_LEDGER_FILE), { recursive: true });
    writeAtomic(BASE_LEDGER_FILE, JSON.stringify(toLedgerFile(ledger), null, 2) + '\n');
    writeAtomic(BASE_MD_FILE, renderMd(ledger));
    writeLocal([], ledger);
    print({ ok: true, ...paths, exported: local.length, count: ledger.entries.length, next: '基线文件已更新，未提交；请开分支走 PR' });
    process.exit(0);
  }

  if (accepted) {
    const changed = new Set();
    const entries = new Map(ledger.entries.map(e => [e.fingerprint, e]));
    const now = new Date().toISOString();
    for (const candidate of candidates) {
      const { fingerprint } = candidate;
      if (ledger.conflicts.some(c => c.fingerprint === fingerprint)) throw new Error('候选冲突，需核实来源');
      const found = entries.get(fingerprint);
      if (found && found.status !== 'open') continue;
      const incoming = toExperience(candidate, now);
      const entry = found ? combineExperience(found, incoming) : incoming;
      if (!entry) throw new Error('证据冲突，需核实来源');
      if (found && found.events.length === entry.events.length) continue;
      entries.set(fingerprint, entry);
      changed.add(fingerprint);
      upsert(local, toLocalEntry(entry, base));
    }
    if (changed.size) writeLocal(local, toMerged(base, local));
    else if (local.length) {
      // JSON 已提交、渲染中断时，重放只修复派生文件。
      const md = renderMd(ledger);
      if (!existsSync(MD_FILE) || readFileSync(MD_FILE, 'utf8') !== md) writeAtomic(MD_FILE, md);
    }
    print({ ok: true, recorded: Boolean(changed.size), fingerprint: [...changed][0],
      fingerprints: [...changed], attribution: 'agent' });
    process.exit(0);
  }
  const fingerprint = arg('fingerprint');
  if (!fingerprint || !FINGERPRINT_RE.test(fingerprint)) {
    throw new Error('缺少或不合法的 --fingerprint(根因 slug:小写字母/数字/连字符,3-64 位)');
  }

  const conflict = ledger.conflicts.find((c) => c.fingerprint === fingerprint);

  // 选定冲突里保留哪条：base = 丢掉本机这条；local = 本机这条整条盖过基线（次数取本机）。
  if (cmd === 'resolve') {
    const keep = arg('keep');
    if (!['base', 'local'].includes(keep)) throw new Error('--keep 必须是 base|local');
    if (!conflict) throw new Error(`fingerprint=${fingerprint} 没有冲突，不用 resolve`);
    const rest = local.filter((e) => e.fingerprint !== fingerprint);
    if (keep === 'local' && conflict.base.events && conflict.base.status !== 'open' &&
        conflict.local.status === 'open') throw new Error('不能用旧副本重新打开已处理的候选');
    if (keep === 'local') rest.push({ ...conflict.local, baseRef: conflict.base });
    writeLocal(rest, toMerged(base, rest));
    print({ ok: true, fingerprint, keep, ...paths });
    process.exit(0);
  }

  if (cmd === 'add') {
    if (ledger.entries.some(e => e.fingerprint === fingerprint && e.events) || conflict?.local.events)
      throw new Error('经验候选只能通过 accepted 写入');
    const tier = arg('tier');
    const title = arg('title');
    if (!TIERS.includes(tier)) throw new Error(`--tier 必须是 ${TIERS.join('|')}`);
    if (!title) throw new Error('缺少 --title(一句话根因)');
    const detail = arg('detail');
    const proposal = arg('proposal');
    const commit = arg('commit');
    const now = new Date().toISOString();

    // 有冲突时接着记在本机那条上，保持冲突，等人 resolve；不借基线那条改写，免得悄悄把冲突合掉。
    const found = conflict ? conflict.local : ledger.entries.find((e) => e.fingerprint === fingerprint);
    let entry = found ? { ...found } : null;
    const isNew = !entry;
    if (isNew) {
      entry = {
        fingerprint,
        tier,
        title,
        detail: detail ?? null,
        proposal: proposal ?? null,
        status: tier === 'auto' ? (commit ? 'landed' : 'open') : tier === 'proposal' ? 'open' : 'tracked',
        commit: commit ?? null,
        note: null,
        occurrences: 1,
        firstSeen: now,
        lastSeen: now,
      };
    } else {
      entry.occurrences += 1;
      entry.lastSeen = now;
      if (detail) entry.detail = detail;
      if (proposal) entry.proposal = proposal;
      if (commit) { entry.commit = commit; if (entry.tier === 'auto') entry.status = 'landed'; }
      if (tier && tier !== entry.tier && entry.tier !== 'proposal') entry.tier = tier;
    }
    upsert(local, conflict ? { ...entry, baseRef: null } : toLocalEntry(entry, base));
    writeLocal(local, toMerged(base, local));
    print({
      ok: true, attribution: 'agent', isNew, conflict: Boolean(conflict), entry, ...paths,
      note: isNew ? '新根因:在收尾摘要「自进化」组里向用户报告' : '已知根因(去重命中):只自增计数,不必重复分析与报告',
    });
    process.exit(0);
  }

  if (cmd === 'set-status') {
    const status = arg('status');
    if (!STATUSES.includes(status)) throw new Error(`--status 必须是 ${STATUSES.join('|')}`);
    if (conflict) throw new Error(`fingerprint=${fingerprint} 有冲突，先用 resolve --keep base|local 选定再改状态`);
    const found = ledger.entries.find((e) => e.fingerprint === fingerprint);
    if (!found) throw new Error(`台账中没有 fingerprint=${fingerprint} 的条目`);
    if (found.events && status === 'open' && found.status !== 'open') throw new Error('已处理的候选不能重新打开');
    const entry = { ...found, status };
    const note = arg('note');
    if (note && !found.events) entry.note = note;
    upsert(local, toLocalEntry(entry, base));
    writeLocal(local, toMerged(base, local));
    print({ ok: true, entry, ...paths });
    process.exit(0);
  }

  throw new Error('用法:evolution-note.mjs <accepted|add|set-status|list|export|resolve> …');
} catch (e) {
  fail(e);
}
