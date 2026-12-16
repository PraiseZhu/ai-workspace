#!/usr/bin/env node
import { readFileSync, realpathSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertContext } from './context-integrity.mjs';

const brief = c => ({ id: c.id, author: c.author, kind: c.kind || 'discussion', created_at: c.created_at, updated_at: c.updated_at, commit_id: c.commit_id, body_chars: (c.body || '').length });
export function contextIndex(context) {
  const records = [{ ...context.issue, discussions: context.comments || [] }, ...(context.related || []), ...(context.sources || [])];
  return {
    issue: context.issue.url, baseline: context.baseline, scene: context.scene, cutoff: context.cutoff, captured_at: context.captured_at,
    analysis_policy: context.analysis_policy, pagination: context.pagination, excluded_comments: context.excluded_comments || [],
    data_gaps: context.data_gaps || [],
    records: records.map(r => ({ url: r.url, title: r.title, author: r.author, state: r.state, created_at: r.created_at, updated_at: r.updated_at, last_edited_at: r.last_edited_at, observed_at: r.observed_at, body_chars: (r.body || '').length, pull: r.pull,
      discussions: (r.discussions || []).map(brief),
      suggested_discussion_order: (r.discussions || []).filter(c => (c.body || '').trim()).toSorted((a,b) => {
        const rank = c => /\[bot\]$/i.test(c.author || '') ? 1 : 0;
        return rank(a)-rank(b) || String(b.created_at).localeCompare(String(a.created_at));
      }).map(c => c.id)
    }))
  };
}

export function readSection(context, { record, discussion, offset = 0, limit = 12000 } = {}) {
  if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 20000) throw new Error('offset/limit 无效');
  const records = [{ ...context.issue, discussions: context.comments || [] }, ...(context.related || []), ...(context.sources || [])];
  const selected = records.find(r => r.url === (record || context.issue.url));
  if (!selected) throw new Error('上下文中没有该记录');
  const value = discussion ? (selected.discussions || []).find(c => String(c.id) === String(discussion)) : selected;
  if (!value) throw new Error('指定记录下没有该讨论');
  const body = value.body || '';
  return { url: value.url || selected.url, author: value.author, title: value.title, kind: value.kind, state: value.state, pull: value.pull, commit_id: value.commit_id, created_at: value.created_at, updated_at: value.updated_at, last_edited_at: value.last_edited_at, observed_at: value.observed_at, edit_history_known: value.edit_history_known, body: body.slice(offset, offset + limit), total_chars: body.length, offset, next_offset: offset + limit < body.length ? offset + limit : null, complete: offset === 0 && body.length <= limit };
}

if (process.argv[1] && existsSync(resolve(process.argv[1])) && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]))) {
  try {
    const [file, ...args] = process.argv.slice(2);
    if (!file) throw new Error('用法: read-context.mjs CONTEXT [--index | --record URL --discussion ID --offset N --limit N]');
    const context = JSON.parse(readFileSync(file, 'utf8'));
    assertContext(context);
    if (!args.length || (args.length === 1 && args[0] === '--index')) console.log(JSON.stringify(contextIndex(context), null, 2));
    else {
      const opts = {}, fields = { '--record':'record', '--discussion':'discussion', '--offset':'offset', '--limit':'limit' };
      for (let i=0; i<args.length; i+=2) {
        if (!fields[args[i]] || args[i+1] === undefined) throw new Error('参数无效');
        opts[fields[args[i]]] = ['--offset','--limit'].includes(args[i]) ? Number(args[i+1]) : args[i+1];
      }
      console.log(JSON.stringify(readSection(context, opts), null, 2));
    }
  } catch(e) { console.error(`读取失败：${e.message}`); process.exitCode=1; }
}
