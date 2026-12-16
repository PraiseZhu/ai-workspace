#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { weekWindow, minutesTitleFromMonday } from './week-window.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

export function expectedTitle(now = new Date()) {
  const w = weekWindow(now);
  return minutesTitleFromMonday(w.thisMondayLocal);
}

function loadLocalValues() {
  const p = process.env.AI_WORKSPACE_LOCAL_VALUES || join(homedir(), ".config", "ai-workspace", "local-values.json");
  try {
    const parsed = JSON.parse(readFileSync(p, "utf8"));
    if (parsed && typeof parsed === "object") return parsed;
  } catch {}
  return {};
}
function loadCfg() {
  const cfg = JSON.parse(readFileSync(join(ROOT, 'config', 'report.json'), 'utf8'));
  const feishuIds = loadLocalValues().feishu_ids ?? {};
  if (feishuIds.weekly_parent_node_token) cfg.feishu.parent_node_token = String(feishuIds.weekly_parent_node_token).trim();
  if (feishuIds.weekly_space_id) cfg.feishu.space_id = String(feishuIds.weekly_space_id).trim();
  return cfg;
}

function parseArgs(argv) {
  const out = {
    titleSelfTest: false,
    expectedTitleOnly: false,
    fromFixture: null,
    now: null,
    requireFound: false,
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--title-self-test') out.titleSelfTest = true;
    else if (argv[i] === '--expected-title') out.expectedTitleOnly = true;
    else if (argv[i] === '--from-fixture') out.fromFixture = argv[++i];
    else if (argv[i] === '--now') out.now = argv[++i];
    else if (argv[i] === '--require-found') out.requireFound = true;
  }
  return out;
}

function selfTestTitle() {
  const cases = [
    ['2026-08-17T09:05:00+08:00', '2026/8/17 AIGC周会会议纪要'],
    ['2026-11-02T09:05:00+08:00', '2026/11/2 AIGC周会会议纪要'],
  ];
  const fails = [];
  for (const [now, want] of cases) {
    const got = expectedTitle(new Date(now));
    if (got !== want) fails.push(`${now}: got ${got} want ${want}`);
    if (/\/0\d/.test(got)) fails.push(`zero-padded: ${got}`);
  }
  if (fails.length) {
    console.error(fails.join('\n'));
    process.exit(1);
  }
  console.log(JSON.stringify({ ok: true, cases: cases.map((c) => c[1]) }));
}

export function findMinutes(items, title) {
  const nodes = items || [];
  return nodes.find((n) => (n.title || '') === title) || null;
}

function firstJsonObject(text) {
  const start = String(text || '').indexOf('{');
  if (start < 0) return null;
  try {
    return JSON.parse(text.slice(start));
  } catch {
    return null;
  }
}

function failFetch(detail) {
  const err = new Error('fetch_failed');
  err.detail = detail || '';
  throw err;
}

function listChildrenLive(spaceId, parentToken) {
  const r = spawnSync(
    'lark-cli',
    [
      'wiki', 'nodes', 'list',
      '--as', 'user',
      '--page-all',
      '--params', JSON.stringify({ space_id: spaceId, parent_node_token: parentToken, page_size: 50 }),
    ],
    { encoding: 'utf8' },
  );
  const raw = firstJsonObject(r.stdout) || firstJsonObject(r.stderr);
  if (r.status !== 0 || !raw || raw.ok === false) {
    failFetch(r.stderr || r.stdout || '');
  }
  return raw.items || raw.data?.items || [];
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.titleSelfTest) {
    selfTestTitle();
    return;
  }
  const now = args.now ? new Date(args.now) : new Date();
  const title = expectedTitle(now);
  if (args.expectedTitleOnly && !args.requireFound && !args.fromFixture) {
    console.log(title);
    return;
  }
  const cfg = loadCfg();
  let items;
  let source = 'live';
  if (args.fromFixture) {
    source = 'fixture';
    const doc = JSON.parse(readFileSync(args.fromFixture, 'utf8'));
    if (doc.ok === false || doc.error) {
      process.stderr.write('fetch_failed\n' + JSON.stringify(doc.error || { message: 'fixture fetch_failed' }) + '\n');
      process.exit(2);
    }
    items = doc.items || doc.nodes || [];
  } else {
    try {
      if (!cfg.feishu.space_id || cfg.feishu.space_id.startsWith('<') || !cfg.feishu.parent_node_token || cfg.feishu.parent_node_token.startsWith('<')) {
      throw new Error('未配置飞书知识库 space_id / parent_node_token（请在本机配置 ~/.config/ai-workspace/local-values.json 的 feishu_ids 中设置）');
    }
    items = listChildrenLive(cfg.feishu.space_id, cfg.feishu.parent_node_token);
    } catch (e) {
      process.stderr.write('fetch_failed\n' + (e.detail || e.message || '') + '\n');
      process.exit(2);
    }
  }
  const hit = findMinutes(items, title);
  const body = {
    source,
    expected_title: title,
    found: Boolean(hit),
    parent_node_token: cfg.feishu.parent_node_token,
    node_token: hit?.node_token || null,
    obj_token: hit?.obj_token || null,
  };
  if (!hit) {
    process.stderr.write('minutes_not_found\n');
    process.stdout.write(JSON.stringify(body, null, 2) + '\n');
    process.exit(2);
  }
  process.stdout.write(JSON.stringify(body, null, 2) + '\n');
}

main();
