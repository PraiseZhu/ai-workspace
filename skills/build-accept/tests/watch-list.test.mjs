import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildWatchList, main } from '../scripts/watch-list.mjs';

const CLI = fileURLToPath(new URL('../scripts/watch-list.mjs', import.meta.url));
const lead = `${'a'.repeat(64)}::lead-1`;

test('SC1：总 issue 的 lead、活跃子 issue 和 direct run 生成四个会话地址', () => {
  const result = buildWatchList({
    runs: [
      {
        root: 'PraiseZhu/app#10',
        lead_session: lead,
        children: [
          { ref: 'PraiseZhu/app#11', stage: 'in_dev', session: 'owner-1', since: '2026-12-12T00:00:00Z' },
          { ref: 'PraiseZhu/app#12', stage: 'awaiting_verdict', session: 'owner-2', since: '2026-12-12T01:00:00Z' },
          { ref: 'PraiseZhu/app#13', stage: 'merged', session: 'old-owner', since: '2026-12-11T00:00:00Z' },
          { ref: 'PraiseZhu/app#14', stage: 'closed', session: 'closed-owner', since: '2026-12-11T00:00:00Z' },
          { ref: 'PraiseZhu/app#15', stage: 'not_started', session: 'not-started-owner', since: null },
        ],
      },
      {
        root: 'PraiseZhu/other#20',
        lead_session: `${'b'.repeat(64)}::direct-1`,
        children: [
          { ref: 'PraiseZhu/other#20', stage: 'in_dev', session: 'direct-1', since: '2026-12-12T02:00:00Z' },
        ],
      },
    ],
  });

  const A = 'a'.repeat(64);
  const B = 'b'.repeat(64);
  const entry = (e) => ({ ...e, device: e.address.split('::')[0], key: `${e.address}|${e.ref}|${e.stage}|${e.since ?? ''}` });
  assert.deepEqual(result, {
    sessions: [
      { ...entry({ address: lead, role: 'lead', lead: null, root: 'PraiseZhu/app#10', ref: 'PraiseZhu/app#10', stage: 'lead', since: null, route: 'praise-decide' }), key: result.sessions[0].key },
      entry({ address: `${A}::owner-1`, role: 'owner', lead, root: 'PraiseZhu/app#10', ref: 'PraiseZhu/app#11', stage: 'in_dev', since: '2026-12-12T00:00:00Z', route: null }),
      entry({ address: `${A}::owner-2`, role: 'owner', lead, root: 'PraiseZhu/app#10', ref: 'PraiseZhu/app#12', stage: 'awaiting_verdict', since: '2026-12-12T01:00:00Z', route: null }),
      entry({ address: `${B}::direct-1`, role: 'owner', lead: null, root: 'PraiseZhu/other#20', ref: 'PraiseZhu/other#20', stage: 'in_dev', since: '2026-12-12T02:00:00Z', route: null }),
    ],
  });
  for (const s of result.sessions.filter((x) => x.role === 'owner' && x.lead)) assert.equal(s.lead, lead);
  assert.match(result.sessions[0].key, /^a{64}::lead-1\|PraiseZhu\/app#10\|lead\|.*PraiseZhu\/app#11:in_dev:2026-12-12T00:00:00Z/);
});

test('执行会话地址已带设备时原样保留；lead 地址没有设备时执行会话也不补设备', () => {
  const C = 'c'.repeat(64);
  const { sessions } = buildWatchList({
    runs: [
      { root: 'PraiseZhu/app#30', lead_session: lead, children: [{ ref: 'PraiseZhu/app#31', stage: 'in_dev', session: `${C}::owner-9`, since: null }] },
      { root: 'PraiseZhu/app#40', lead_session: 'bare-lead', children: [{ ref: 'PraiseZhu/app#41', stage: 'revising', session: 'owner-8', since: null }] },
    ],
  });
  const owner = (ref) => sessions.find((s) => s.ref === ref);
  assert.equal(owner('PraiseZhu/app#31').address, `${C}::owner-9`);
  assert.equal(owner('PraiseZhu/app#31').device, C);
  assert.equal(owner('PraiseZhu/app#41').address, 'owner-8');
  assert.equal(owner('PraiseZhu/app#41').device, null);
  assert.equal(owner('PraiseZhu/app#41').key, 'owner-8|PraiseZhu/app#41|revising|');
});

test('SC2：没有在推的 run 时输出空名单', () => {
  assert.deepEqual(buildWatchList({ runs: [] }), { sessions: [] });
});

test('direct run 的已结束或未开始阶段不进入名单', () => {
  const directRun = (stage) => ({
    root: 'PraiseZhu/other#20',
    lead_session: `${'b'.repeat(64)}::direct-1`,
    children: [{ ref: 'PraiseZhu/other#20', stage, session: 'direct-1', since: null }],
  });
  for (const stage of ['merged', 'closed', 'not_started']) {
    assert.deepEqual(buildWatchList({ runs: [directRun(stage)] }), { sessions: [] }, stage);
  }
});

test('CLI 调用 reconcile 的 roots-from-search 并保留空名单 exit 0', () => {
  const dir = mkdtempSync(join(tmpdir(), 'watch-list-'));
  try {
    const fixture = join(dir, 'fixture.json');
    const search = (query) => `api search/issues?q=${encodeURIComponent(query)}&per_page=100`;
    writeFileSync(fixture, JSON.stringify({
      'api rate_limit': { resources: { core: { remaining: 500, reset: 1890000000 } } },
      'api user': { login: 'lead-account' },
      [search('is:issue is:open author:lead-account label:总issue')]: { items: [] },
      [search('is:issue is:open author:lead-account -label:总issue -label:子issue "批准执行章程" in:comments')]: { items: [] },
      [search('is:issue is:closed author:lead-account "批准执行章程" in:comments closed:>=2026-11-07')]: { items: [] },
    }));
    const result = spawnSync(process.execPath, [CLI, '--now', '2026-11-14T02:00:00Z', '--gh-fixture', fixture], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { sessions: [] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#189 SC1：SKILL.md「会话看护」改成按需单地址修复员', () => {
  const skill = readFileSync(fileURLToPath(new URL('../SKILL.md', import.meta.url)), 'utf8');
  assert.ok(skill.includes('## 会话看护'), '缺「会话看护」一节');
  const start = skill.indexOf('## 会话看护');
  const next = skill.indexOf('\n## ', start + 1);
  const section = skill.slice(start, next === -1 ? undefined : next);
  for (const phrase of [
    // 只认两种对账消息，只处理点名的那一个地址
    '首行 `批准执行对账：疏通 <目标地址>`',
    '首行 `批准执行对账：上报 <上一层地址>`',
    '`ref：…`、`动作：…`、`角色：lead|owner`、`上一层：<地址|无>`、`派工路由：praise-decide|无`、`首次叫醒：<UTC ISO>`、`原因：…`',
    '其他消息一律不处理',
    '每条消息只处理首行点名的那一个地址',
    'APPROVE_EXEC_FIXER_SESSION',
    '仅两条既有 PR 对账使用本机 `pi / xd / moonshotai/kimi-k3.2-flash / medium`（`providerId: "xd"`、`effort: "medium"`，不设 `modelGroup`），供 `sessions.dispatch` 继承，仅限对账疏通，修复开发另按原路由',
    '不再设常驻修复员会话',
    '按需新建一个一次性静默修复员会话',
    '【已收尾】',
    '修复员不建定时任务，不跑全量名单',
    // 疏通按 ①–⑤ 只做第一条命中的
    '按 ①②③④⑤ 顺序，只做第一条命中的',
    'model_group: null',
    '必须是 `praise-` 开头的派工路由',
    '不猜模型',
    'move_session_queued_message',
    '`consuming=false` 的 Orca 报告超过 30 分钟',
    '`phase=errored`',
    '`control_session` 的 `retry`',
    '`queue_paused` 为 `true`，同时 `queued_count > 0`',
    '`control_session` 的 `resume`',
    '`phase=running`、`elapsed_minutes > 30`，同时 `queued_count > 0`',
    '`list_session_queue`',
    '`steer_session` 插一句「排队里有上一层的答复，先在安全点结束本轮去读它；没跑完的检查记为未完成、不算通过」',
    '`steer_session` 插一句「先把当前这一步收尾，再处理排队消息」',
    '不发任何消息，只记录「无可疏通」',
    // 上报原样转发
    '第 2 行起的正文原样用 `send_to_session` 发给首行点名的上一层地址',
    // 疏通不了只往上报一层
    '疏通不了只往上报一层',
    '[批准执行] 事故或卡住',
    // 记录与幂等
    '`key`、地址、设备',
    '依据（digest 里触发处理的字段和值）',
    '做了什么和回执',
    '同一 `key` 已经处理过就不再处理',
    // 不做清单
    '不验收、不合并、不关 issue、不改配置',
    '不回答问题、不代 lead 或 BUILD 拍板',
    '不调用 GitHub（不用 `gh`、不用 GitHub 插件）',
    '绝不取消正在跑的一轮、不删除或清空排队消息、不归档或删除会话',
    '绝不把会话切到派工路由以外的模型',
    '绝不对消息没点名的会话动手',
  ]) assert.ok(section.includes(phrase), `「会话看护」缺：${phrase}`);
  // 不再依赖定时全量名单与常驻修复员
  for (const old of ['一条用便宜模型的独立定时任务', '**取名单**', '名单为空（`{"sessions":[]}`）时静默结束', '常驻修复员会话按本节执行']) {
    assert.equal(section.includes(old), false, `「会话看护」不应再写：${old}`);
  }
  // ①–⑤ 按顺序出现
  const order = ['① **', '② **', '③ **', '④ **', '⑤ **'].map((m) => section.indexOf(m));
  assert.ok(order.every((i) => i >= 0), '①–⑤ 五条都要写');
  assert.deepEqual([...order].sort((a, b) => a - b), order, '①–⑤ 要按顺序写');
  // 修复员不调用 GitHub：本节不出现 gh 命令或 watch-list 取名单命令
  assert.equal(/`gh [a-z]/.test(section), false, '「会话看护」不应出现 gh 命令');
  assert.equal(section.includes('node ~/.claude/skills/build-accept/scripts/watch-list.mjs'), false, '修复员不跑全量名单');
});

test('#189 SC1：疏通不了按上一层是谁选首行——lead 发 wake_lead，BUILD（角色 lead 或 direct 执行会话）发事故或卡住', () => {
  const skill = readFileSync(fileURLToPath(new URL('../SKILL.md', import.meta.url)), 'utf8');
  const start = skill.indexOf('4. **疏通不了只往上报一层**');
  assert.ok(start >= 0, '缺第 4 步「疏通不了只往上报一层」');
  const step = skill.slice(start, skill.indexOf('5. **幂等与记录**', start));
  const bullet = (label) => step.split('\n').find((line) => line.includes(label)) ?? '';
  const toLead = bullet('**上一层是 lead**');
  const toBuild = bullet('**上一层是 BUILD**');
  // 上一层是 lead：角色 owner 且上一层标题以 lead- 开头 → wake_lead
  for (const must of ['`角色：owner`', '`get_task_digest`', '`title` 以 `lead-` 开头', '首行 `批准执行对账：<ref> wake_lead`']) {
    assert.ok(toLead.includes(must), `上一层是 lead 那支应写「${must}」`);
  }
  assert.equal(toLead.includes('[批准执行] 事故或卡住'), false, '上一层是 lead 时不能发事故或卡住');
  // 上一层是 BUILD：角色 lead，或 direct 模式的角色 owner → [批准执行] 事故或卡住
  for (const must of ['`角色：lead`', 'direct 模式的 `角色：owner`', '首行 `[批准执行] 事故或卡住`']) {
    assert.ok(toBuild.includes(must), `上一层是 BUILD 那支应写「${must}」`);
  }
  assert.equal(toBuild.includes('独立单主控'), false, '发给 BUILD 那支不得写按独立单主控地址投递');
  assert.equal(toBuild.includes('wake_lead'), false, '发给 BUILD 时不能用 wake_lead 首行');
  // 只按「角色」选首行的旧写法会把 direct 执行会话的失败以 wake_lead 发给 BUILD
  assert.equal(step.includes('`角色：owner` 时首行 `批准执行对账：<ref> wake_lead`'), false, '不能只按角色选上报首行');
  // 分辨只读上一层标题，不对它做别的动作，读不到不发
  assert.ok(step.includes('只读这一次 `get_task_digest`、只看 `title`，不对它做别的动作'), '应写明对上一层只读标题');
  assert.ok(step.includes('读不到时只记录「上一层读不到」，不发消息'), '应写明上一层读不到时不发消息');
});

test('#189：会话看护写明调用会话工具前去掉本机 deviceId 前缀、跨电脑保留', () => {
  const skill = readFileSync(fileURLToPath(new URL('../SKILL.md', import.meta.url)), 'utf8');
  const start = skill.indexOf('## 会话看护');
  const section = skill.slice(start, skill.indexOf('\n## ', start + 1));
  const rule = section.split('\n').find((line) => line.startsWith('**地址换算（调用任何会话工具前先做）**')) ?? '';
  assert.ok(rule, '「会话看护」缺「地址换算」一段');
  for (const must of [
    '`REMOTE_UNAVAILABLE`',
    '`get_task_digest`、`list_session_queue`、`set_session_runtime`、`control_session`、`steer_session`、`send_to_session`、`move_session_queued_message`',
    '`list_machines` 取 `isSelf` 为真那台的 `deviceId`',
    '地址前缀是本机 deviceId 就去掉 `<deviceId>::`、传裸会话 id',
    '前缀是别台电脑就保留 `deviceId::会话 id` 原样传',
    '记录里的「设备」仍按消息里的原地址记',
  ]) assert.ok(rule.includes(must), `「地址换算」应写「${must}」`);
  // 地址换算要写在第 1 步读状态之前，第 1 步和第 4 步读上一层都引用它
  assert.ok(section.indexOf('**地址换算') < section.indexOf('1. **疏通：读状态**'), '地址换算要在第 1 步之前');
  assert.ok(section.includes('`session_id` 填按「地址换算」换算后的目标地址：本机传裸会话 id'), '第 1 步应引用地址换算');
  assert.ok(section.includes('对 `上一层` 地址（按「地址换算」换算后）用 `get_task_digest`'), '第 4 步读上一层应引用地址换算');
  assert.equal(section.includes('`session_id` 填目标地址，跨电脑就是'), false, '不能再让 session_id 直接填带本机前缀的目标地址');
});

test('#1079 SC2：疏通第 ⑤ 条按排队里有无「上一层」发来的消息分两种插话，且 ①–④ 条不变', () => {
  const skill = readFileSync(fileURLToPath(new URL('../SKILL.md', import.meta.url)), 'utf8');
  const start = skill.indexOf('## 会话看护');
  const section = skill.slice(start, skill.indexOf('\n## ', start + 1));
  const stepLines = section.split('\n');
  const fifth = stepLines.find((line) => line.includes('- ⑤ **')) ?? '';
  assert.ok(fifth, '「会话看护」缺疏通第 ⑤ 条');
  const prefix = '- ⑤ **一轮在跑超过 30 分钟且有排队**（`phase=running`、`elapsed_minutes > 30`，同时 `queued_count > 0`）：先用 `list_session_queue` 看排队消息来源：';
  const withUpperBranch = '排队里有消息里「上一层」地址发来的消息时，用 `steer_session` 插一句「排队里有上一层的答复，先在安全点结束本轮去读它；没跑完的检查记为未完成、不算通过」';
  const withoutUpperBranch = '没有时照旧用 `steer_session` 插一句「先把当前这一步收尾，再处理排队消息」，不停这一轮。';
  assert.equal(fifth.trim(), `${prefix}${withUpperBranch}；${withoutUpperBranch}`);
  // ①–④ 条逐字锁定原文，防止改动或丢失既有疏通动作
  const expectedSteps = [
    '- ① **被切到额度用尽的模型，且有排队**（`phase` 为 `usage-limit`，或 `last_route_change` 把会话切到了额度用尽的模型，同时 `queued_count > 0`）：先 `set_session_runtime`（`model_group: null`，`expected_generation` 取 digest 的 `runtime_generation`），再重新读 generation，用 `set_session_runtime` 把 `model_group` 设回派工路由。派工路由先取消息的 `派工路由` 行；为 `无` 时取 `last_route_change` 的旧路线，且必须是 `praise-` 开头的派工路由；两处都拿不到就不设、不猜模型，记录失败并上报。设回后用 `send_to_session` 发一条消息说明刚才的恢复，用 `move_session_queued_message` 把它移到队首（位置 0），再 `control_session` 的 `retry`。',
    '- ② **`idle` 且有 `consuming=false` 的 Orca 报告超过 30 分钟**：用 `send_to_session` 发一条消息，点明是哪个 Worker 的报告、何时送达，再移到队首，然后 `retry`。',
    '- ③ **`phase=errored`**：`control_session` 的 `retry`。',
    '- ④ **队列暂停且有排队**（`queue_paused` 为 `true`，同时 `queued_count > 0`）：`control_session` 的 `resume`，再读一次 digest，确认 `queue_paused` 变回 `false`。',
  ];
  for (const [idx, expected] of expectedSteps.entries()) {
    const marker = `- ${'①②③④'[idx]} **`;
    const actual = stepLines.find((l) => l.includes(marker))?.trim() ?? '';
    assert.equal(actual, expected, `${marker} 原文被改动`);
  }
});

test('#189：frontmatter description 写明修复员会话的触发消息', () => {
  const skill = readFileSync(fileURLToPath(new URL('../SKILL.md', import.meta.url)), 'utf8');
  const description = /^description: (.*)$/m.exec(skill)?.[1] ?? '';
  assert.ok(description.includes('修复员会话收到「批准执行对账：疏通」或「批准执行对账：上报」消息时按「会话看护」疏通或转发'));
});

const NO_CHARTER = '评论中未读到有效运行章程';

function runMain(reconcileResult) {
  const out = [];
  const err = [];
  const { write: o } = process.stdout;
  const { write: e } = process.stderr;
  process.stdout.write = (chunk) => { out.push(String(chunk)); return true; };
  process.stderr.write = (chunk) => { err.push(String(chunk)); return true; };
  try {
    const code = main([], { read: () => reconcileResult });
    return { code, stdout: out.join(''), stderr: err.join('') };
  } finally {
    process.stdout.write = o;
    process.stderr.write = e;
  }
}

test('审查 P2-1：reconcile 有总 issue 读取失败时名单不完整，退出码 2 并列出 root 和原因', () => {
  const run = { root: 'PraiseZhu/app#10', lead_session: lead, children: [] };
  const failed = runMain({ runs: [run], skipped: [
    { root: 'PraiseZhu/app#50', reason: NO_CHARTER },
    { root: 'PraiseZhu/app#60', reason: 'gh api 超时' },
  ] });
  assert.equal(failed.code, 2);
  assert.equal(failed.stdout, '');
  assert.match(failed.stderr, /PraiseZhu\/app#60：gh api 超时/);
  assert.doesNotMatch(failed.stderr, /app#50/);

  const allFailed = runMain({ runs: [], skipped: [{ owner: 'xindong', reason: '安装额度低于 20%，跳过该安装覆盖的仓' }] });
  assert.equal(allFailed.code, 2, '全部读取失败时不能输出空名单');
  assert.match(allFailed.stderr, /xindong：安装额度低于/);

  const noCharter = runMain({ runs: [run], skipped: [{ root: 'PraiseZhu/app#50', reason: NO_CHARTER }] });
  assert.equal(noCharter.code, 0, noCharter.stderr);
  assert.equal(JSON.parse(noCharter.stdout).sessions.length, 1);
});

test('审查 P2-2：lead 幂等键随子 issue 阶段或起点变化，状态不变时相同', () => {
  const leadKey = (children) => buildWatchList({ runs: [{ root: 'PraiseZhu/app#10', lead_session: lead, children }] })
    .sessions.find((s) => s.role === 'lead').key;
  const before = [
    { ref: 'PraiseZhu/app#11', stage: 'in_dev', session: 'owner-1', since: '2026-12-12T00:00:00Z' },
    { ref: 'PraiseZhu/app#12', stage: 'merged', session: 'owner-2', since: '2026-12-11T00:00:00Z' },
  ];
  const same = before.map((c) => ({ ...c })).reverse();
  const after = [{ ...before[0], stage: 'awaiting_verdict', since: '2026-12-12T03:00:00Z' }, before[1]];
  assert.equal(leadKey(before), leadKey(same));
  assert.notEqual(leadKey(before), leadKey(after));
});
