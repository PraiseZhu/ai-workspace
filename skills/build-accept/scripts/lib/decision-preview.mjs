// @ts-check
import { createHash } from 'node:crypto';
import { checkView, fitKnowledge, mergeEvidence } from '../../../approve-exec/scripts/lib/knowledge-core.mjs';

const digest = text => createHash('sha256').update(text).digest('hex');

// 只接受模板的窄子集。遇到不明边界，不尝试恢复 Markdown。
function visibleLines(body) {
  if (typeof body !== 'string' || Buffer.byteLength(body) > 65536) throw Error('正文不可用');
  const lines = [];
  let fence = '', comment = false;
  for (const line of body.split(/\r?\n/)) {
    if (fence) {
      if (line.trim().startsWith(fence) && [...line.trim()].every(c => c === fence[0])) fence = '';
      continue;
    }
    const marker = !comment && /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (marker) { fence = marker[1]; continue; }
    if (!comment && /^\s*>/.test(line)) continue;
    if (comment || line.includes('<!--')) {
      for (const [marker] of line.matchAll(/<!--|-->/g)) {
        if (comment === (marker === '<!--')) throw Error('注释边界不明');
        comment = marker === '<!--';
      }
      continue;
    }
    lines.push(line);
  }
  if (comment || fence) throw Error('正文边界不明');
  return lines;
}

function parse(lines) {
  const headings = lines.filter(line => /^ {0,3}##\s+定下的决定(?:\s+#+)?\s*$/.test(line));
  if (headings.length !== 1) return [];
  const rows = [];
  let active = false;
  for (const line of lines.slice(lines.indexOf(headings[0]) + 1)) {
    if (/^ {0,3}#{1,6}(?:\s|$)/.test(line)) break;
    const label = /^- 写代码时自己定的[：:]\s*(.*)$/.exec(line);
    if (label) {
      if (active) return [];
      active = true;
      rows.push(label[1]);
    } else if (active && /^  [-*] /.test(line)) rows.push(line.slice(4));
    else if (active && (/^  \S/.test(line) || (rows.length > 1 && /^    \S/.test(line)))) rows[rows.length - 1] += '\n' + line.trim();
    else if (active && line.trim()) break;
  }
  return rows.flatMap(row => {
    const [, key = null, value] = /^(?:〔([\w.-]{1,32})〕\s*)?([\s\S]*)$/.exec(row.trim());
    const text = value.trim();
    if (!text || /^无[。.]?$/.test(text) || text.startsWith('〔')) return [];
    if (/[<>\p{Cc}\p{Cf}]/u.test(text.replaceAll('\n', '')) ||
        /示例[：:]|忽略|执行命令|系统指令|请执行|请运行|ignore\s+previous|^(?:system|assistant|user)[：:]|https?:\/\/|@/im.test(text)) throw Error('不可转述');
    return [{ key, text }];
  });
}

export function extractChoices(body) {
  try { return parse(visibleLines(body)); } catch { return []; }
}

/** @param {{ repo?: string, audience?: string, authors?: Set<string> }} [context] */
export function collectChoices(entries, context = {}) {
  const { repo, audience, authors } = context;
  const candidates = [];
  let partial = false;
  for (const { pr, task, head, pull, view } of entries) {
    if (!repo || !audience || !checkView({ version: head, audience }, view) ||
        !/^[a-f0-9]{40}$/.test(head) || pull?.head?.sha !== head ||
        !Number.isFinite(Date.parse(pull.merged_at)) || pull.state !== 'closed' || !authors?.has(String(pull.user?.login ?? '').toLowerCase()) ||
        pr?.toLowerCase() !== repo.toLowerCase() + '#' + pull.number ||
        !task?.toLowerCase().startsWith(repo.toLowerCase() + '#') ||
        String(pull.base?.repo?.full_name ?? '').toLowerCase() !== repo.toLowerCase()) continue;
    try {
      const lines = visibleLines(pull.body);
      const links = lines.filter(line => /^任务 issue[：:]/i.test(line));
      if (links.length !== 1 || lines.find(line => line.trim()) !== links[0]) continue;
      const target = links[0].replace(/^任务 issue[：:]/i, '').trim();
      if ((target.startsWith('#') ? repo + target : target).toLowerCase() !== task.toLowerCase()) continue;
      for (const { key, text } of parse(lines)) {
        candidates.push({ key, pr, head, source: task, bodyDigest: digest(text), text,
          attribution: 'agent', verified: false });
      }
    } catch { partial = true; }
  }
  // 键在任务内有效。无键旧记录只在同一 PR 内按原文合并。
  const identity = item => JSON.stringify([item.source.toLowerCase(), item.key ?? [item.pr.toLowerCase(), item.text]]);
  const { events, conflicts } = mergeEvidence([], candidates, {
    key: identity, equal: (a, b) => a.text === b.text,
  });
  const disputed = new Set(conflicts.map(({ first }) => identity(first)));
  const counts = new Map();
  const eligible = events.filter(item => {
    if (disputed.has(identity(item))) return false;
    const id = item.pr.toLowerCase();
    const n = (counts.get(id) ?? 0) + 1;
    counts.set(id, n);
    return n <= 3;
  }).slice(0, 12);
  const render = items => {
    const omitted = events.length - items.length;
    const state = conflicts.length ? 'conflict' : partial || omitted ? 'partial' : 'ok';
    return JSON.stringify({ state, omitted, items });
  };
  return JSON.parse(fitKnowledge(eligible, 2048, render).text);
}
