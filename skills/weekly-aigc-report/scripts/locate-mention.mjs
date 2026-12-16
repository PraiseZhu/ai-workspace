#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SELFTEST_OID = 'ou_example0001';
function loadLocalValues() {
  const p = process.env.AI_WORKSPACE_LOCAL_VALUES || join(homedir(), ".config", "ai-workspace", "local-values.json");
  try {
    const parsed = JSON.parse(readFileSync(p, "utf8"));
    if (parsed && typeof parsed === "object") return parsed;
  } catch {}
  return {};
}

function parseArgs(argv) {
  const out = { from: null, selfTest: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--from') out.from = argv[++i];
    else if (argv[i] === '--self-test') out.selfTest = true;
  }
  return out;
}

function loadOid() {
  const localOid = String(loadLocalValues().feishu_ids?.mention_open_id ?? '').trim();
  if (localOid) return localOid;
  try {
    const cfg = JSON.parse(readFileSync(join(ROOT, 'config', 'report.json'), 'utf8'));
    const configured = String(cfg.locate?.mention_open_id ?? '').trim();
    if (configured && !configured.startsWith('<')) return configured;
  } catch {}
  throw new Error('未配置飞书 mention_open_id（请在本机配置 ~/.config/ai-workspace/local-values.json 的 feishu_ids.mention_open_id 中设置）');
}

function countImages(items, cellId) {
  return items.filter((b) => b.block_type === 27 && b.parent_id === cellId).length;
}

function rightOfMentionCell(items, byId, mentionCell) {
  let table = byId[mentionCell.parent_id];
  while (table && table.block_type !== 31) table = byId[table.parent_id];
  const cells = table?.table?.cells;
  const cols = table?.table?.property?.column_size;
  if (!Array.isArray(cells) || !cols || cols < 2) return null;
  const idx = cells.indexOf(mentionCell.block_id);
  if (idx < 0) return null;
  const col = idx % cols;
  if (col >= cols - 1) return null;
  const targetId = cells[idx + 1];
  const target = byId[targetId];
  if (!target || target.block_type !== 32) return null;
  return {
    mention_cell_id: mentionCell.block_id,
    cell_block_id: targetId,
    row: Math.floor(idx / cols),
    mention_col: col,
    existing_image_count: countImages(items, targetId),
  };
}

export function locateMention(doc, oid) {
  if (!oid || typeof oid !== 'string') throw new Error('locateMention requires a non-empty open_id');
  const items = doc.items || doc.blocks || [];
  const byId = Object.fromEntries(items.map((b) => [b.block_id, b]));
  const mentions = [];
  for (const b of items) {
    const s = JSON.stringify(b);
    if (!s.includes(oid)) continue;
    let cur = b;
    while (cur && cur.block_type !== 32) cur = byId[cur.parent_id];
    if (!cur) continue;
    const kids = items.filter((x) => x.parent_id === cur.block_id);
    const mentionIds = new Set();
    for (const k of kids) {
      const els = k.text?.elements || [];
      for (const e of els) {
        if (e.mention_user?.user_id) mentionIds.add(e.mention_user.user_id);
      }
    }
    const exclusive = mentionIds.size === 1 && mentionIds.has(oid);
    mentions.push({ cell: cur, exclusive, textBlock: b.block_id, mentionIds: [...mentionIds] });
  }
  const exclusiveHits = [];
  const seen = new Set();
  for (const m of mentions) {
    if (!m.exclusive) continue;
    if (seen.has(m.cell.block_id)) continue;
    seen.add(m.cell.block_id);
    exclusiveHits.push(m);
  }
  if (exclusiveHits.length !== 1) return null;
  const pick = exclusiveHits[0];
  const right = rightOfMentionCell(items, byId, pick.cell);
  if (!right) return null;
  return {
    cell_block_id: right.cell_block_id,
    mention_cell_id: right.mention_cell_id,
    mention_open_id: oid,
    exclusive: true,
    placement: 'append_below',
    existing_image_count: right.existing_image_count,
    row: right.row,
    mention_col: right.mention_col,
  };
}

function selfTest() {
  const oid = SELFTEST_OID;
  const good = JSON.parse(readFileSync(join(ROOT, 'tests', 'fixtures', 'week-minutes.json'), 'utf8'));
  const hit = locateMention(good, oid);
  if (!hit || !hit.cell_block_id || hit.mention_open_id !== oid || hit.exclusive !== true) {
    console.error('forward locate failed', hit);
    process.exit(1);
  }
  if (hit.mention_cell_id !== 'cell-name-example') {
    console.error('must find exclusive @本人 name cell, got', hit.mention_cell_id);
    process.exit(1);
  }
  if (hit.cell_block_id !== 'cell-work-example') {
    console.error('must post to the cell right of @本人, got', hit.cell_block_id);
    process.exit(1);
  }
  if (hit.placement !== 'append_below' || hit.existing_image_count !== 1) {
    console.error('existing images must append below, got', hit);
    process.exit(1);
  }
  const attendeesDoc = JSON.parse(JSON.stringify(good));
  const stripExclusive = (obj) => {
    if (!obj || typeof obj !== 'object') return;
    if (Array.isArray(obj)) {
      for (const v of obj) stripExclusive(v);
      return;
    }
    if (obj.block_id === 'cell-name-example' || obj.parent_id === 'cell-name-example') {
      if (obj.mention_user) delete obj.mention_user;
      if (obj.text?.elements) {
        obj.text.elements = obj.text.elements.filter((e) => !e.mention_user);
      }
    }
    for (const v of Object.values(obj)) stripExclusive(v);
  };
  stripExclusive(attendeesDoc);
  const attendeeHit = locateMention(attendeesDoc, oid);
  if (attendeeHit) {
    console.error('non-exclusive attendee cell must not be chosen', attendeeHit);
    process.exit(1);
  }
  const stripped = JSON.parse(JSON.stringify(good));
  const walk = (obj) => {
    if (!obj || typeof obj !== 'object') return;
    if (obj.mention_user) delete obj.mention_user;
    for (const v of Object.values(obj)) walk(v);
  };
  walk(stripped);
  const miss = locateMention(stripped, oid);
  if (miss) {
    console.error('reverse locate should fail, got', miss);
    process.exit(1);
  }
  console.log(JSON.stringify({ ok: true, cell_block_id: hit.cell_block_id }));
}

const args = parseArgs(process.argv.slice(2));
if (args.selfTest) selfTest();
else {
  if (!args.from) {
    console.error('usage: locate-mention.mjs --from <blocks.json>');
    process.exit(2);
  }
  const hit = locateMention(JSON.parse(readFileSync(args.from, 'utf8')), loadOid());
  if (!hit) {
    console.error('mention not found');
    process.exit(2);
  }
  console.log(JSON.stringify(hit));
}
