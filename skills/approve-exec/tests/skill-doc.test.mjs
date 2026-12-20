// SKILL.md 结构断言（PraiseZhu/approve-exec#70 SC1、SC3、SC4；2026-11-07 改版：不建台账、不挂定时任务）。
// 目标：lead 换会话后不漂回旧入口（manifest / brief / 钉死模型），也不丢合并红线。
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readRepoCard } from '../scripts/lib/repo-card.mjs';
import { RESUBMIT_INSTRUCTION } from '../scripts/lib/closeout.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const skillDoc = readFileSync(join(root, 'SKILL.md'), 'utf8');
const defaults = JSON.parse(readFileSync(join(root, 'config/defaults.json'), 'utf8'));
const defaultsKeys = [...Object.keys(defaults), ...Object.keys(defaults._comments)];
const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(skillDoc)?.[1] ?? '';

const MARKERS = ['## ⓪ issue 入口', '## 执行会话的规矩', '## 加急合并', '## 合并红线（最高优先级）', '## 保证等级', '## 自进化'];
// #70 SC1：旧入口与钉死模型路由的词，不得出现在 SKILL.md、scripts/、config/。
const BANNED = ['grok-4.6', 'claude-fable', 'task-priority', 'context-intake', 'gate_goal', 'gate_routing', 'budgetPauseUsd', '800 行', '1600 行'];

function section(marker) {
  const start = skillDoc.indexOf(marker);
  assert.ok(start >= 0, `marker 缺失: ${marker}`);
  const next = skillDoc.indexOf('\n## ', start + marker.length);
  return skillDoc.slice(start, next === -1 ? undefined : next);
}

function filesUnder(dir) {
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? filesUnder(join(dir, e.name)) : [join(dir, e.name)]);
}

test('frontmatter：name / trigger；description 精简在 200 字内并保留 2026-11-07 新流程要点', () => {
  assert.match(frontmatter, /^name: approve-exec$/m);
  assert.match(frontmatter, /^trigger: 批准执行$/m);
  const description = /^description: (.*)$/m.exec(frontmatter)?.[1] ?? '';
  assert.ok(description.length <= 200, `description 应 <= 200 字，实际 ${description.length}`);
  for (const must of ['批准执行', '开 issue', '并行/串行原则', '独立会话', '不建台账', '对账任务', '转正式', '归档', '合并授权见正文']) {
    assert.ok(description.includes(must), `description 应写「${must}」`);
  }
  for (const old of ['最多 2 轮', 'manifest', 'checkpoint', '续跑脚本']) {
    assert.equal(description.includes(old), false, `description 不得再提「${old}」`);
  }
});

test('#93 SC3：description 按仓分两路写合并，不再写不分仓的「PR 合入后合并伙伴通知 lead」（用户 2026-11-08）', () => {
  const description = /^description: (.*)$/m.exec(frontmatter)?.[1] ?? '';
  for (const must of ['Mivo 交合并伙伴', '非 Mivo 按章程由 lead 合并', 'BUILD 发交接/点名/范围变更/事故 4 类消息']) {
    assert.ok(description.includes(must), `description 应写「${must}」`);
  }
  assert.equal(description.includes('BUILD 开出的 lead 推进的其余任何仓 PR（含独立 issue）一律发给 BUILD 合并前验收'), false);
});

test('#93 README 同步两路分工（2026-11-08 lead 追加范围）', () => {
  const readme = readFileSync(join(root, 'README.md'), 'utf8');
  for (const must of ['Mivo 仓 PR 交合并伙伴', '执行会话只向 `lead_session` 汇报', 'BUILD 只接收总 issue 交接、用户点名、总 issue 范围变更、事故或卡住 4 类消息']) {
    assert.ok(readme.includes(must), `README.md 应写「${must}」`);
  }
  for (const old of ['BUILD 开出的 lead 推进的其余任何仓 PR（含独立 issue）一律发给 BUILD 合并前验收', '本 skill 不合入；']) {
    assert.equal(readme.includes(old), false, `README.md 不得再写「${old}」`);
  }
});

test('七段 marker 齐全且顺序固定；旧入口第①–⑲段不再出现', () => {
  const idx = MARKERS.map((m) => skillDoc.indexOf(m));
  idx.forEach((i, k) => assert.ok(i >= 0, `marker 缺失: ${MARKERS[k]}`));
  assert.deepEqual([...idx].sort((a, b) => a - b), idx, 'marker 顺序必须固定');
  assert.doesNotMatch(skillDoc, /^## [①-⑲]/m, '旧入口第①–⑲段已删除');
});

test('issue 入口：batch status 八种状态，dispatchable 一次派完；派会话原样传 request、进目标仓项目分栏、claim 防重', () => {
  const s = section('## ⓪ issue 入口');
  for (const must of ['scripts/batch.mjs status', '八种状态', '`dispatchable`', '`needs_ui_confirm`', '`waiting`', '`needs_decision`', '`invalid`', '`in_progress`', '`needs_owner`', '`done`', '一次派完',
    'lead 遇到 `needs_ui_confirm` 不派、不催用户', '确认界面稿 v<N>（评论链接）',
    'scripts/batch.mjs brief', '原样提交 `request`', '`model_group`', '`list_projects`', '`create_project`', '`#<PR号>-<人话任务名>丨<MMDD>`', '--name',
    'scripts/batch.mjs claim', '1 个子 issue 只对应 1 个 PR、1 个执行会话']) {
    assert.ok(s.includes(must), `⓪ 段应写「${must}」`);
  }
});

test('2026-11-07 改版：lead 派完就停，不挂定时任务、不建台账（用户定）', () => {
  const s = section('## ⓪ issue 入口');
  // v3（#108）：仍然派完就停、不轮询，但等待由对账任务看着；建任务的参数写在 README，不写进 ⓪ 段。
  assert.ok(s.includes('**停下。**') && s.includes('派完就结束本轮，不轮询') && s.includes('等待由对账任务看着'));
  for (const banned of ['schedule_create', 'issue-watch', 'ledger']) {
    assert.equal(s.includes(banned), false, `⓪ 段不得再写「${banned}」`);
  }
});

test('被消息叫醒：待验收跑 check-pr，已转正式跑 --stage ready，卡住、合并通知回第 1 步；要改不设轮数上限', () => {
  const s = section('## ⓪ issue 入口');
  for (const must of ['**被消息叫醒后：**', 'scripts/check-pr.mjs --item <子 issue> --pr <号> --head', '--stage ready', 'verdict_pass', 'verdict_revise',
    '修复要求', '**卡住**', 'praise-merge 已合并', '用户说「继续」', '`notify_session`', 'scripts/batch.mjs release']) {
    assert.ok(s.includes(must), `⓪ 段应写「${must}」`);
  }
});

test('PR 挂到会话顶上（用户 2026-11-07）：执行会话开出 PR 就挂自己；lead 把 to_attach 和待验收的 PR 都挂到自己会话，执行会话漏挂时兜底；命名不变', () => {
  const s = section('## ⓪ issue 入口');
  const protocol = readFileSync(join(root, 'references/owner-protocol.md'), 'utf8');
  for (const must of ['`to_attach`', '`manage_session_prs`', '挂到 lead 自己的会话', '`session_id`', '命名方式不变']) {
    assert.ok(s.includes(must) || protocol.includes(must), `流程应写「${must}」`);
  }
  assert.ok(protocol.includes('`manage_session_prs`') && protocol.includes('`action: attach`') && protocol.includes('命名方式不变'), 'owner-protocol.md 应写执行会话自己挂 PR、命名不变');
});

test('astra 审查修复（2026-11-07）：待接手、issue 关了 PR 还开着、正式 PR 返修、总 issue 意图、权限档、未送达都写进流程', () => {
  const s = section('## ⓪ issue 入口');
  const protocol = readFileSync(join(root, 'references/owner-protocol.md'), 'utf8');
  for (const must of ['确认没人做就走第 2 步派一个会话接手', 'issue 关了但 PR 还开着会是 `needs_decision`', '先读总 issue 的目标与背景、已定决策和并行/串行原则',
    'Draft PR', '**发给执行会话的消息送不到**', '批准执行未送达']) {
    assert.ok(s.includes(must) || protocol.includes(must), `流程应写「${must}」`);
  }
  assert.ok(skillDoc.includes('lead 会话要在完全访问权限下运行'), 'SKILL.md 应写 lead 的权限档要求');
  assert.equal(skillDoc.includes('不会丢。'), false, '不再写「不会丢」这种过强保证');
  for (const must of ['先读总 issue 的目标与背景', '用 Cindy 的托管分支，不另开分支', '`git push origin HEAD:<PR 分支名>`', '不算越出子 issue 范围',
    '全部检查跑完且通过（skipping 算通过）', '`check-pr-body.sh --stage ready', '不要再发「待验收」', '批准执行未送达', '`DELIVERY_UNKNOWN`']) {
    assert.ok(protocol.includes(must), `owner-protocol.md 应写「${must}」`);
  }
});

test('#89/#114 验证证据：lead 核对每条「已验证」附命令和退出码并读检查脚本 verify 结果，不再手工挑命令复跑；执行会话先读目标仓 PR 门禁', () => {
  const s = section('## ⓪ issue 入口');
  const protocol = readFileSync(join(root, 'references/owner-protocol.md'), 'utf8');
  for (const must of ['每条「已验证」都附了命令和退出码，缺了判要改', 'verify-pr.mjs', '--repo-dir <目标仓主目录>']) {
    assert.ok(s.includes(must) || protocol.includes(must), `流程应写「${must}」`);
  }
  assert.equal(s.includes('挑一条类型检查或测试命令'), false, 'SKILL.md 不得再写「挑一条类型检查或测试命令」手工复跑');
  for (const must of ['指向的 PR 门禁规则（如 `docs/dev-rules/` 下的文件）', '每条「已验证」都写实际跑的命令和退出码', '只写「通过」不算']) {
    assert.ok(protocol.includes(must), `owner-protocol.md 应写「${must}」`);
  }
});

test('派发使用智能路由并记录实际模型', () => {
  const s = section('## ⓪ issue 入口');
  for (const must of ['praise-write-ui', 'praise-write-logic', 'model_group', 'device', 'PROVIDER_ROUTE_UNAVAILABLE', 'DELIVERY_UNKNOWN', '--route-json', '**派发失败的会话马上归档**']) assert.ok(s.includes(must), must);
});

test('收工：合入后 lead 归档并交接 BUILD，缺 BUILD 地址时告诉用户', () => {
  const s = section('## ⓪ issue 入口');
  for (const must of ['**收工。**', '`all_done`', '执行会话 PR 合并前不归档', '`to_archive`', 'scripts/batch.mjs archived', '全设备只有一个扫地僧，跑在 M4 PRO 上，经 SSH 清理各台电脑', '按 M4 PRO 扫地僧的归档规则（见 [ai-workspace PR #71](https://github.com/PraiseZhu/ai-workspace/pull/71)）兜底归档', '由 BUILD 验收和关闭', '缺这个字段时，照旧向用户报告', '合并按「合并红线」执行']) {
    assert.ok(s.includes(must), `⓪ 段应写「${must}」`);
  }
});

test('#94 lead 文档写明 BUILD 开工、交接、修复与勾选的操作入口', () => {
  const s = section('## ⓪ issue 入口');
  for (const must of ['charter.mjs parse-start', '无需再次询问用户', '新会话的 `lead_session`',
    'render-acceptance-handoff.mjs post', '章程的 `acceptor_session`', '第二行是评论链接',
    'charter.mjs parse-repair', '在同一总 issue 下开修复子 issue', '交接第 n+1 次',
    'batch.mjs mark-sc --issue', '当前 head 有证据', '`cindy-mac`、`cindy-windows`、`cindy-linux`、`paid` 项留空', '人工手测']) {
    assert.ok(s.includes(must), must);
  }
});

test('执行会话的规矩：红线是推到正式 PR；完整做法在 references/owner-protocol.md', () => {
  const s = section('## 执行会话的规矩');
  for (const must of ['跟进到 PR 合并或关闭', '批准执行请示', '等 CI 时留在本轮', 'references/owner-protocol.md']) {
    assert.ok(s.includes(must), `执行会话段应写「${must}」`);
  }
  const protocol = readFileSync(join(root, 'references/owner-protocol.md'), 'utf8');
  for (const must of ['## 红线', '批准执行请示', 'gh pr create --draft', 'timeout 540 gh pr checks', 'gh pr ready', '批准执行待验收', '批准执行已转正式', '批准执行卡住']) {
    assert.ok(protocol.includes(must), `owner-protocol.md 应写「${must}」`);
  }
});

test('加急合并：只在用户明确授权时走，单审 + e2e 通过才 admin 合并且钉住 head', () => {
  const s = section('## 加急合并');
  for (const must of ['明确授权', '没写就不走', 'praise-review', 'praise-review-deep', 'praise-e2e', '--admin', '--match-head-commit', '--squash --delete-branch']) {
    assert.ok(s.includes(must), `加急合并段应写「${must}」`);
  }
});

test('合并红线：五种授权之外不得合并或开启 auto-merge', () => {
  const s = section('## 合并红线（最高优先级）');
  assert.ok(s.includes('都不得合并、自动合并、启用 auto-merge、点击合并或调用 gh pr merge'));
  assert.ok(s.includes('第四种是用户在批准执行运行章程中授权 lead 合并本次 PraiseZhu 或 xindong 名下非 Mivo 仓的 PR'));
  assert.equal(s.includes('第五种是 BUILD 合并前验收通过'), false, '当前协议不得恢复 BUILD 子 PR 合并前验收');
  assert.ok(s.includes('加急合并') && s.includes('合并伙伴'));
});

test('#93 SC1：合并红线第二种授权按仓分两路，其余禁止条款保留（用户 2026-11-08）', () => {
  const s = section('## 合并红线（最高优先级）');
  assert.ok(s.includes('用户说「合并」的 PR：Mivo 仓由合并伙伴按其标准合并；其他仓由收到这句话的会话按 `pr-merge` 的标准自己合并。'), '第二种授权应写两路分工');
  assert.equal(s.includes('由合并伙伴按各仓标准合并'), false, '不得再写所有仓都由合并伙伴合');
  for (const kept of [
    '除下面四种用户授权的情况外，任何 lead、owner、reviewer、tester、Mini session、worker 或本 skill 都不得合并、自动合并、启用 auto-merge、点击合并或调用 gh pr merge。',
    '第一种是用户在提示词里明确授权加急 admin 合并的 PR，由 lead 按「加急合并」执行。',
    'PR Ready、required checks 通过、管理员权限或开工消息里的提交/推送授权，都不构成合并授权。',
  ]) {
    assert.ok(s.includes(kept), `合并红线应原样保留「${kept}」`);
  }
});

test('#93 SC2：只有 Mivo PR 有伙伴通知；非 Mivo PR 由 lead 按 pr-merge 自己合完后直接归档、派下一批', () => {
  const s = section('## ⓪ issue 入口');
  const row = skillDoc.split('\n').find((l) => l.startsWith('| `praise-merge 已合并 …`'));
  assert.ok(row && row.includes('Mivo PR 合入后通知 lead'), '消息表 praise-merge 一行应限定为 Mivo PR');
  const notice = s.slice(s.indexOf('**合并通知。**'), s.indexOf('**会话失联。**'));
  for (const must of ['按 `pr-merge` 分两路', 'Mivo 仓（`xindong/mivo-canvas-plugin`、`xindong/cindy-mivo-plugin`）的 PR 交给合并伙伴', '`notify_session`', '只有 Mivo PR 有这条伙伴通知',
    '其他仓的 PR 不交伙伴，由 lead 按 `pr-merge` 的标准自己合', 'lead 合进去后直接按第 4 步归档会话、派下一批']) {
    assert.ok(notice.includes(must), `合并通知应写「${must}」`);
  }
  assert.ok(s.includes('**已合并 PR #N**') && s.includes('praise-merge 已合并') && s.includes('用户说「继续」时也按这个流程对账。'), '第 4 步应让通知和「继续」走同一归档流程');
  assert.ok(s.includes('合并按「合并红线」执行'), '边界应指向合并红线');
});

test('#97 SC3：Mivo PR 转正式后 lead 登记合入通知；合并红线写明第三种（伙伴自动合并）', () => {
  const s = section('## ⓪ issue 入口');
  assert.ok(skillDoc.split('\n').some((l) => l.startsWith('| `praise-merge 通知登记` | lead | 合并伙伴（Mini） |')), '消息表应有「praise-merge 通知登记」一行');
  const row = skillDoc.split('\n').find((l) => l.startsWith('| `praise-merge 已合并 …`'));
  assert.ok(row.includes('Mivo PR 合入后通知 lead'), '「praise-merge 已合并」一行应限定为 Mivo PR');
  const ready = s.slice(s.indexOf('**已转正式**'), s.indexOf('**发给执行会话的消息送不到**'));
  for (const must of ['--stage ready', 'Mivo 仓 PR 通过后登记合入通知', '其他仓按 `pr-merge` 直接合并']) {
    assert.ok(ready.includes(must), `已转正式应写「${must}」`);
  }
  const notice = s.slice(s.indexOf('**合并通知。**'), s.indexOf('**会话失联。**'));
  assert.ok(notice.includes('`node scripts/batch.mjs notify --pr <owner/repo#号> --lead-address <lead 的跨电脑地址>`'), '合并通知应写 notify 命令');
  assert.match(notice, /老仓 `xindong\/mivo-canvas-plugin`.*`review:merge-ready`.*`integration\/\*`.*praise-qa\[bot\]/);
  assert.match(notice, /新仓 `xindong\/cindy-mivo-plugin` 只自动接 PraiseZhu.*`main`.*有效「合并顺序」.*`mivo-review:merge-ready`.*PraiseBuild.*当前提交推送后/);
  assert.match(notice, /`review:merge-ready` 是 github-actions\[bot\] 写的批准标签/);
  const red = section('## 合并红线（最高优先级）');
  assert.ok(red.includes('第三种是用户的长期授权（2026-11-08，PraiseZhu/praise-merge#38）'), '合并红线应写第三种授权');
  assert.ok(red.includes('lead 和执行会话不替 PR 挂审查放行标签'), '合并红线应禁止 lead 和执行会话代挂标签');
  assert.equal(red.includes('两种用户当次授权'), false, '不得再写只有两种授权');
});

test('保证等级 T1，不夸大成宿主强制隔离；接线用 selfcheck --live 检查', () => {
  const s = section('## 保证等级');
  for (const must of ['T1', '不是宿主强制隔离', 'scripts/selfcheck.mjs --live', 'tests/skill-doc.test.mjs', '对账任务负责发现八种情况', 'Mivo PR 交了合并或进队列超 30 分钟仍未合入', '它不负责合并、改代码', '仍靠「进展」和用户兜底']) {
    assert.ok(s.includes(must), `保证等级段应写「${must}」`);
  }
  assert.equal(s.includes('对账任务负责发现七种情况'), false, '保证等级段不应再写七种情况');
});

test('自进化：evolution-note 是自进化台账唯一写通道', () => {
  const s = section('## 自进化');
  assert.ok(s.includes('evolution/ledger.json') && s.includes('scripts/evolution-note.mjs'));
});

test('#70 SC1：SKILL.md、scripts/、config/ 里没有旧入口与钉死模型路由的词', () => {
  const hits = [];
  for (const rel of ['SKILL.md', ...filesUnder('scripts'), ...filesUnder('config')]) {
    const text = readFileSync(join(root, rel), 'utf8');
    for (const word of BANNED) if (text.includes(word)) hits.push(`${rel}: ${word}`);
  }
  assert.deepEqual(hits, [], `出现了旧入口的词：${hits.join('；')}`);
});

test('config 键名比对：SKILL.md 反引号里的 camelCase 键都真实存在于 defaults.json', () => {
  const backtickTokens = [...skillDoc.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
  const camelCaseTokens = backtickTokens.filter((t) => /^[a-z][a-zA-Z0-9]*$/.test(t) && /[A-Z]/.test(t));
  const unknown = camelCaseTokens.filter((t) => !['isSelf', 'deviceId', 'targetSessionId', 'modelGroup', 'workingDir'].includes(t) && !defaultsKeys.includes(t));
  assert.deepEqual(unknown, [], `SKILL.md 引用了 defaults.json 中不存在的键: ${unknown.join(', ')}`);
});

test('#112 开工先查路线；说明和配置一致，旧网关规则已移除', () => {
  const s = section('## ⓪ issue 入口');
  const gate = s.indexOf('**开工先查路线**');
  const step1 = s.indexOf('1. **看现状。**');
  assert.ok(gate >= 0 && step1 > gate, '开工先查路线必须存在且在第 1 步之前');
  assert.match(s, /配置了 `executionDevice` 且 lead 不在指定的电脑，报告当前宿主和目标设备并停止派发/);
  assert.match(s, /禁止改用显式模型或继承 lead 模型/);
  for (const file of ['SKILL.md', 'README.md']) {
    const text = readFileSync(join(root, file), 'utf8');
    for (const token of ['praise-write-ui', 'praise-write-logic', 'executionDevice', 'M4 PRO', 'model_group', '--route-json', '未记录']) assert.ok(text.includes(token), `${file} ${token}`);
    for (const stale of ['dispatchRoute', '--gateway Claude', '备用依次 Personal', '请在 Claude 网关上开 lead 会话']) assert.equal(text.includes(stale), false, `${file} ${stale}`);
  }
  const invalid = skillDoc.split('\n').find((l) => l.includes('`invalid`：'));
  for (const must of ['lead 直接补齐格式', '不改目标、范围和验收内容', '记一行']) assert.ok(invalid.includes(must), must);
});

// v3：对账式流水线（PraiseZhu/approve-exec#101）

test('#108 SC8：SKILL.md 不再写「不挂定时任务」；有「对账任务」一节，写清期限表、两种模式、不存进度状态', () => {
  assert.equal(skillDoc.includes('不挂定时任务'), false);
  const s = section('## 对账任务');
  for (const must of ['scripts/reconcile-tick.py', 'scripts/reconcile.mjs', '只读 GitHub', '不存进度状态', '只记录到期动作', 'APPROVE_EXEC_SELF_DEVICE', 'OTHER_DEVICE', '`deliver_to`', '`deliver_message`', '`wake_lead`', '`wake_owner`', '`recheck`', '`request_merge`',
    '15 分钟', '30 分钟', '2 小时', '10 分钟', '6 小时', '没有章程的 run 不归它管']) {
    assert.ok(s.includes(must), `对账任务一节应写「${must}」`);
  }
  assert.ok(skillDoc.indexOf('## 对账任务') > skillDoc.indexOf('## ⓪ issue 入口') && skillDoc.indexOf('## 对账任务') < skillDoc.indexOf('## 执行会话的规矩'));
  const readme = readFileSync(join(root, 'README.md'), 'utf8');
  for (const must of ['### 对账任务', '`deviceId::sessionId`', '`deliver_to`', '`deliver_message`', 'APPROVE_EXEC_TICK_MODE', '`record`（默认）', '不带 `silentWhenIdle`', 'schedule_list', '### 运行章程', '### 回放数据']) {
    assert.ok(readme.includes(must), `README.md 应写「${must}」`);
  }
  const readmeReconcile = readme.split('### 对账任务\n')[1].split('\n### ')[0];
  for (const [file, reconcileDoc] of [['SKILL.md', s], ['README.md', readmeReconcile]]) {
    for (const must of ['M3 MAX 和 M4 PRO 各建一条', '独立运行，不绑会话', '传入本机设备号', '只叫醒本机会话',
      '主控和执行会话只开在这两台', '合起来全覆盖', 'PR 推进 · 批准执行对账 · M3 MAX',
      'PR 推进 · 批准执行对账 · M4 PRO', 'OTHER_DEVICE', 'deliver_to', 'deliver_message']) {
      assert.ok(reconcileDoc.includes(must), `${file} 的对账任务一节应写「${must}」`);
    }
    assert.doesNotMatch(reconcileDoc, /后续方案补上/);
  }
});

test('#104、#105：事件由脚本写；被叫醒后的三种对账动作各有做法；定章程在第 1 步之前', () => {
  const s = section('## ⓪ issue 入口');
  const readme = readFileSync(join(root, 'README.md'), 'utf8');
  for (const must of ['event.mjs emit --type verdict_pass', '`verdict_revise`', '暂缓转正式：', '**对账：复核**', '--stage recheck --accepted-head', '**对账：交合并请求**',
    'scripts/batch.mjs merge-request', '`pr_merge_input`', '**对账：叫醒 lead**']) {
    assert.ok(s.includes(must) || readme.includes(must), `流程应写「${must}」`);
  }
  assert.ok(skillDoc.includes('不手写这些评论'), 'SKILL.md 应写事件不手写');
  const charter = s.indexOf('**定章程**');
  assert.ok(charter >= 0 && charter < s.indexOf('1. **看现状。**'), '定章程应在第 1 步之前');
  for (const must of ['scripts/charter.mjs write', '章程没写的事一律不自动做', 'lead 换人时发一条新章程']) assert.ok(s.includes(must), `定章程应写「${must}」`);
  const red = section('## 合并红线（最高优先级）');
  assert.ok(red.includes('第四种是用户在批准执行运行章程中授权 lead 合并本次 PraiseZhu 或 xindong 名下非 Mivo 仓的 PR'), '合并红线应限制运行章程授权的仓库范围');
});

test('#120 阶段授权只逐个请求同步 PR，不接通 run 级自动请求', () => {
  const start = skillDoc.indexOf('**阶段 PR 收口授权。**');
  const end = skillDoc.indexOf('1. **看现状。**', start);
  assert.ok(start >= 0 && end > start, '阶段授权应放在开工步骤之前');
  const stage = skillDoc.slice(start, end);
  assert.doesNotMatch(stage, /merge\.auto_request|merge\.bases|scripts\/batch\.mjs merge-request/,
    '阶段授权不得配置 run 级自动请求，也不借用通用 merge-request');
  for (const must of ['逐个手动发送 `praise-merge/request@1`', '每个请求仅含这一个同步 PR',
    '`authorization_text`', '阶段收口授权', '完整引用', '用户授权原话', '普通子 PR 继续按原规则合并']) {
    assert.ok(stage.includes(must), `阶段授权应写「${must}」`);
  }
});

test('#120 未消费消息：区分本机与跨机，查询失败先报告而不是接手', () => {
  const start = skillDoc.indexOf('**会话失联。**');
  const end = skillDoc.indexOf('\n边界：', start);
  assert.ok(start >= 0 && end > start);
  const lost = skillDoc.slice(start, end);
  for (const must of ['只能查询本机会话', '`get_session_runtime`', '`list_session_queue`',
    '`get_chat_history`', '`deviceId::sessionId`', '最后活动时间', '历史时间不能证明运行已结束或队列未消费',
    '`NOT_FOUND`', '`HOST_NOT_READY`', '查不到', '停下并报告', '不判定为失联，也不接手', 'consuming=false']) {
    assert.ok(lost.includes(must), `会话失联应写「${must}」`);
  }
});

test('#106、#107：开工带用户原话和共享记忆；预开工与预审写进 lead 流程和执行会话协议', () => {
  const s = section('## ⓪ issue 入口');
  for (const must of ['`--user-words', '原样转给执行会话，不转述', '`repo-cards/`', '`early_dispatchable` 不是第九种状态', '--early', '上游全部合入前不发「待验收」', '--report']) {
    assert.ok(s.includes(must), `⓪ 段应写「${must}」`);
  }
  const protocol = readFileSync(join(root, 'references/owner-protocol.md'), 'utf8');
  for (const must of ['**预审**', '只修确认成立的 P0、P1、P2', 'event.mjs emit --type prereview', '## 预开工', 'PR 一直保持 Draft', '不指向上游 PR 的分支', '## 收到对账敲门',
    'note.mjs add --root', '`--broadcast`', '「范围对照」', 'event.mjs emit --type ready_for_verdict', 'event.mjs emit --type ready ']) {
    assert.ok(protocol.includes(must), `owner-protocol.md 应写「${must}」`);
  }
});


test('#88 SC5：对账说明写明当前频率、安装令牌、切换与搁置', () => {
  const readme = readFileSync(join(root, 'README.md'), 'utf8');
  const scheduler = readme.slice(readme.indexOf('### 对账任务'), readme.indexOf('### 事件'));
  for (const token of ['每 5 分钟', '*/5', 'GitHub App 安装令牌', 'APPROVE_EXEC_TICK_MODE=record',
    'APPROVE_EXEC_TICK_MODE=ring', '批准执行:搁置', '移除标签']) {
    assert.ok(scheduler.includes(token), `对账说明缺 ${token}`);
  }
  assert.doesNotMatch(readme, /10 分钟一轮|600000/);
});

test('#111 文档写明分类命令、兼容、提示与拒绝条件', () => {
  for (const file of ['SKILL.md', 'README.md']) {
    const text = readFileSync(join(root, file), 'utf8');
    for (const token of ['界面 / 逻辑 / 混合', '前端→界面', '后端→逻辑', 'batch.mjs classify', '--body-file', 'git ls-files', 'ui_globs', 'kind_hint', 'browser-fixture', 'cindy-mac', 'cindy-windows']) assert.ok(text.includes(token), `${file} 缺 ${token}`);
  }
});

test('ai-workspace#65：文档写明 BUILD 伙伴入口、M3/M4 显式传 device、非对账设备送不到及原因', () => {
  for (const file of ['SKILL.md', 'README.md']) {
    const text = readFileSync(join(root, file), 'utf8');
    for (const token of [
      'M4 PRO 上的 BUILD 伙伴',
      '新建时显式传 `device`',
      'APPROVE_EXEC_RECONCILE_DEVICES',
      'device_unreachable',
      'UNRECONCILED_DEVICE',
      'unreachable_targets',
      'script-capability-broker.ts:499-572',
    ]) {
      assert.ok(text.includes(token), `${file} 缺 ${token}`);
    }
  }
});

test('章程授权合并前查依赖，三个技能的授权和范围一致', () => {
  const flow = section('## ⓪ issue 入口');
  assert.match(flow, /对账：交合并请求[^\n]+依赖没合入时不交/);
  assert.match(flow, /lead 关闭仍开着的对应子 issue/);
  const merge = readFileSync(join(root, '../pr-merge/SKILL.md'), 'utf8');
  assert.match(merge, /批准执行运行章程[^\n]+PraiseZhu 或 xindong 名下非 Mivo 仓[^\n]+local-review/);
  const openIssue = readFileSync(join(root, '../open-issue/SKILL.md'), 'utf8');
  assert.match(openIssue, /PraiseZhu 名下非 Mivo 仓[^\n]+运行章程授权[^\n]+其他非 Mivo 仓等用户说「合并」/);
});

test('原技能仓 #100：pr-merge 单审按智能路由取，合并后确认行不重复', () => {
  const merge = readFileSync(join(root, '../pr-merge/SKILL.md'), 'utf8');
  // SC1：不再按 lead 的 harness 取单审模型，与上一条智能路由一致。
  assert.ok(!merge.includes('按 lead 的 harness 取'), 'pr-merge 不应再写「按 lead 的 harness 取」');
  assert.match(merge, /\*\*单审用智能路由。\*\*[^\n]+praise-review[^\n]+praise-review-deep/);
  assert.match(merge, /单审一律按上一条的智能路由（`praise-review` \/ `praise-review-deep`）取，不按作者、也不按 lead 用的引擎换审查路由。/);
  // SC2：合并命令下方只有一条 gh pr view 确认条目，且是含部署说明的完整条目。
  const confirms = merge.split('\n').filter((line) => line.startsWith('- 合完用 `gh pr view <号> -R <repo> --json state,mergeCommit`'));
  assert.equal(confirms.length, 1, '合并后确认条目应只有一条');
  assert.ok(confirms[0].includes('其他仓随后按目标仓已有部署入口执行部署并核对结果'), '保留的确认条目应含部署说明');
});

test('原技能仓 #114 SC12：撞车检查与 verify-pr.mjs 说明在五份文档里保持一致', () => {
  const protocol = readFileSync(join(root, 'references/owner-protocol.md'), 'utf8');
  for (const must of [
    '要改范围外文件时，在 PR 正文「范围对照」逐个列出文件并写清原因后直接改，不为此发「卡住」',
    '只有该文件在开工消息列的 `hot_files` 里、或在相邻子 issue 的范围里时，先发「请示」',
    'verify-pr.mjs',
    '把结果摘要写进 PR 正文',
  ]) {
    assert.ok(protocol.includes(must), `owner-protocol.md 应写「${must}」`);
  }

  const flow = section('## ⓪ issue 入口');
  const readme = readFileSync(join(root, 'README.md'), 'utf8');
  for (const must of ['不补进子 issue 范围', '放行文件记进裁决 `--note`', 'verify-pr.mjs']) {
    assert.ok(flow.includes(must) || readme.includes(must), `流程应写「${must}」`);
  }
  assert.ok(readme.includes('`judgement` 交 lead 判'), 'README.md 应写 judgement 的用途');
  assert.equal(skillDoc.includes('挑一条类型检查或测试命令'), false, 'SKILL.md 不应再包含手工挑命令复跑步骤');

  for (const must of ['scripts/verify-pr.mjs', '范围撞车检查', 'hot_files', '不补进子 issue 范围', '只算 PR 自己相对目标分支的改动']) {
    assert.ok(readme.includes(must), `README.md 应写「${must}」`);
  }
  assert.equal(readme.includes('范围三档：'), false, 'README.md 不应再写旧「范围三档」');

  const cardReadme = readFileSync(join(root, 'repo-cards/README.md'), 'utf8');
  for (const must of ['撞车检查读它', '`setup`', '`targeted_test`', '`ci_check`', 'verify-pr.mjs']) {
    assert.ok(cardReadme.includes(must), `repo-cards/README.md 应写「${must}」`);
  }

  const openIssue = readFileSync(join(root, '../open-issue/SKILL.md'), 'utf8');
  assert.equal(openIssue.includes('改到范围外的文件 lead 验收时判要改'), false, 'open-issue/SKILL.md 不应再写旧范围规则');
  for (const must of ['范围外文件若在 PR 正文「范围对照」写了原因且不撞车', 'hot_files', '没写说明的仍直接判不过']) {
    assert.ok(openIssue.includes(must), `open-issue/SKILL.md 应写「${must}」`);
  }
});

test('#120 复盘：回放类验收要反证、插件另开的跟进会话要归档、仓库卡写明出错判不通过、审查要给调用路径、历史样本先看文件', () => {
  const lines = section('## ⓪ issue 入口').split('\n');
  const bullet = (head) => {
    const line = lines.find((l) => l.trimStart().startsWith(`- **${head}**`));
    assert.ok(line, `⓪ 段缺「${head}」那条`);
    return line;
  };
  // SC1：对比、回放类验收项要撤掉新规则复跑，结论不变判要改。
  const verdict = bullet('待验收');
  for (const must of ['对比或回放类', '撤掉新规则再跑一次', '结论必须跟着变', '不变说明新规则那一侧没真跑，判要改']) {
    assert.ok(verdict.includes(must), `「待验收」应写「${must}」`);
  }
  // SC3：合并后按 PR 查关联会话，只归档标题带 PR 号前缀、活跃、未置顶、不是 lead 自己的。
  const merged = bullet('已合并 PR #N');
  for (const must of ['`find_pr_sessions`', '`{"pr":{"repo":"owner/repo","number":N}}`', '`#<号> ` 或 `#<号>-` 开头', '仍活跃、未置顶', '不是 lead 自己的', '只提到过 PR 链接的会话标题不带这个前缀，不动']) {
    assert.ok(merged.includes(must), `「已合并 PR #N」应写「${must}」`);
  }
  // SC2：执行会话遇到插件另开的跟进任务时报链接、不重复推送。
  const protocol = readFileSync(join(root, 'references/owner-protocol.md'), 'utf8');
  for (const must of ['**pr 技能把跟进放进独立任务时**', '把它写进「已转正式」消息第二行', '本会话不再为同一批事件推送', '由 lead 的合并对账代替', '然后按第 8 步接好跟进、发「已转正式」']) {
    assert.ok(protocol.includes(must), `owner-protocol.md 应写「${must}」`);
  }
  // SC2 顺序：链接要写进「已转正式」，所以先加载 pr 技能拿到回执，再发「已转正式」。
  const daily = protocol.split('\n').find((l) => l.trimStart().startsWith('- **日常跟进：**'));
  assert.ok(daily, 'owner-protocol.md 缺「日常跟进」那条');
  const load = daily.indexOf('加载 GitHub 插件的 `pr` 技能');
  const send = daily.indexOf('拿到技能的回执后再发「已转正式」');
  assert.ok(load >= 0 && send > load, '「日常跟进」应先加载 pr 技能、拿到回执，再发「已转正式」');
  assert.equal(protocol.includes('发完「已转正式」，在本会话加载'), false, '不得再写先发「已转正式」再加载 pr 技能');
  // SC4：仓库卡仍能读出，并写明检查脚本出错判不通过。
  const card = readRepoCard('PraiseZhu/ai-workspace');
  assert.ok(card.pitfalls.some((p) => p.includes('任一步出错都判不通过') && p.includes('不从包装层的退出码推断结果')), '工作台仓仓库卡 pitfalls 应写出错判不通过');
  // SC5：审查派工包要求每条 P0–P2 给调用路径和触发环境，否则标待核实。
  const fanout = readFileSync(join(root, '../orca-fanout/SKILL.md'), 'utf8');
  const reviewRow = fanout.split('\n').find((l) => l.startsWith('| 审查类的完成标准（reviewer） |'));
  assert.ok(reviewRow, 'orca-fanout/SKILL.md 缺「审查类的完成标准」一行');
  for (const must of ['从真实入口到出错点的调用路径', '触发它需要的环境', '写不出来就标「待核实」']) {
    assert.ok(reviewRow.includes(must), `「审查类的完成标准」应写「${must}」`);
  }
  // SC6：拿历史 PR 当样本先看文件列表。
  const openIssue = readFileSync(join(root, '../open-issue/SKILL.md'), 'utf8');
  assert.ok(openIssue.includes('拿历史 PR 当正例或反例样本时，先用 `gh pr view <号> --repo <owner/repo> --json files` 看它改了哪些文件'), 'open-issue/SKILL.md 应写历史样本先看文件列表');
});

test('#118 对账任务写明 Mivo PR 交合并/进队列超时 30 分钟，lead 只读查伙伴状态且被堵时不能写不需要你做什么', () => {
  const reconcileDoc = section('## 对账任务');
  assert.match(reconcileDoc, /\| Mivo PR 已交合并请求，或按本仓规则进入合并伙伴队列，仍未合入 \| 合并伙伴 \| 30 分钟 \| `wake_lead` \|/);
  const tableRows = reconcileDoc.split('\n').filter((line) => line.startsWith('| ') && !line.startsWith('| 等待 |'));
  assert.equal(tableRows.length, 11, '对账任务期限表应有 11 种等待情况');

  const flow = section('## ⓪ issue 入口');
  for (const must of [
    '--type merge_requested',
    '~/.local/state/praise-merge/lanes.json',
    '~/.local/state/praise-merge/queue.json',
    'ssh -o BatchMode=yes -o ConnectTimeout=5 m4-pro',
    '告诉用户卡在哪、具体原因和谁能解',
    '不替合并伙伴合并，不改合并伙伴的状态',
    '合并被堵时，lead 给用户的汇报不能写「不需要你做什么」',
  ]) {
    assert.ok(flow.includes(must), `SKILL.md ⓪ 段应写「${must}」`);
  }
});

test('#122 SC4：第五种合并授权、独立验收后部署授权与收工清理自动化写全且三处一致', () => {
  const red = section('## 合并红线（最高优先级）');
  for (const must of [
    '除下面四种用户授权的情况外',
    '部署授权（2026-12-07 用户定）',
    '拿首轮真实运行证据，失败按入口回滚并报告',
    '手测仍放在全部合入后、关总 issue 前',
    '`admin`、跳过门禁、改 CI 仍须用户当次点名',
  ]) {
    assert.ok(red.includes(must), `合并红线应写「${must}」`);
  }
  assert.equal(red.includes('BUILD 合并前验收通过'), false, '合并红线不得恢复 BUILD 子 PR 合并前验收');

  const flow = section('## ⓪ issue 入口');
  for (const must of ['先清理本 run 的自动化', 'schedule_list', 'compact=true', 'paused', 'expired', 'targetSessionId', 'schedule_delete', '自动化删除清单', '不建等待类定时任务']) {
    assert.ok(flow.includes(must), `SKILL.md ⓪ 段应写「${must}」`);
  }
  const protocol = readFileSync(join(root, 'references/owner-protocol.md'), 'utf8');
  assert.ok(protocol.includes('自动化删除清单'), 'owner-protocol.md 应写交接自动化删除清单');

  const readme = readFileSync(join(root, 'README.md'), 'utf8');
  for (const must of ['清理本 run 的自动化', '不建等待类定时任务']) {
    assert.ok(readme.includes(must), `README.md 应写「${must}」`);
  }
});

test('#124 SC3：SKILL.md 写明 lead 标题格式与非 lead- 开头时的 set_current_session_title 自我改名', () => {
  const flow = section('## ⓪ issue 入口');
  for (const must of [
    '**核对 lead 标题**',
    'lead-<总 issue 功能名>丨<MMDD>',
    'Asia/Shanghai',
    '不是以 `lead-` 开头',
    'set_current_session_title',
    '`#<PR号>-<人话任务名>丨<MMDD>`',
  ]) {
    assert.ok(flow.includes(must), `SKILL.md ⓪ 段应写「${must}」`);
  }
});

test('#126 SC2/SC3：SKILL.md 与 README.md 写明所有自动新建会话走脚本带 project_path、claim 核对回执、Worker 传项目目录', () => {
  const flow = section('## ⓪ issue 入口');
  for (const must of [
    'lead 新建任何会话都必须经脚本带 `project_path`',
    'batch.mjs session-request',
    '同步主干解冲突',
    '用户自己建的会话不动',
    '同时核对回执的 `model_group` 与 `project_path` 均与请求一致才登记',
    '先 `archive_sessions` 归档刚建的会话，再重派',
    '--expected-project',
    '--actual-project',
  ]) {
    assert.ok(flow.includes(must), `SKILL.md ⓪ 段应写「${must}」`);
  }
  const urgent = section('## 加急合并');
  assert.ok(urgent.includes('`working_dir` 显式传目标仓在 Worker 所在电脑上已登记的项目目录'), '加急合并段应写明 Worker 传项目目录 working_dir');
  const readme = readFileSync(join(root, 'README.md'), 'utf8');
  assert.ok(readme.includes('session-request'), 'README.md 应提及 session-request');
  assert.ok(readme.includes('project_path'), 'README.md 应提及 project_path 回执核对');
});

test('#134 SC3：SKILL.md 第 5 步「收工」写明工作台 run 合并后立即五机同步（B2），且位于自动化清理之前', () => {
  const flow = section('## ⓪ issue 入口');
  const step5Start = flow.indexOf('5. **收工。**');
  assert.ok(step5Start >= 0, 'SKILL.md ⓪ 段缺少第 5 步「收工」');
  const step5End = flow.indexOf('**交接给 BUILD。**', step5Start);
  assert.ok(step5End > step5Start, 'SKILL.md 第 5 步「收工」缺少「交接给 BUILD」分界');
  const step5 = flow.slice(step5Start, step5End);

  for (const must of [
    'PraiseZhu/ai-workspace`（含技能）',
    'M4 PRO',
    '<task-id:fleet-sync>',
    'schedule_run_now',
    '不在运行',
    'state/last_sync_report.json',
    '`status`',
    '在线设备数',
    'B1 自检结果',
    '上线后验证',
    'ATTENTION',
  ]) {
    assert.ok(step5.includes(must), `SKILL.md 第 5 步「收工」应写「${must}」`);
  }

  const b2Pos = step5.indexOf('<task-id:fleet-sync>');
  const cleanupPos = step5.indexOf('先清理本 run 的自动化');
  assert.ok(b2Pos >= 0 && cleanupPos > b2Pos, 'B2 立即五机同步应放在自动化清理之前（先部署、拿到证据，再清理、交接）');
});

test('#148：SKILL.md 第 2 步「派会话」写明 brief 按机器余量选电脑及返回等待时不派、评论写原因、等对账叫醒', () => {
  const flow = section('## ⓪ issue 入口');
  const step2Start = flow.indexOf('2. **派会话');
  const step3Start = flow.indexOf('3. **停下。**', step2Start);
  assert.ok(step2Start >= 0 && step3Start > step2Start, 'SKILL.md ⓪ 段缺少第 2 步「派会话」');
  const step2 = flow.slice(step2Start, step3Start);
  for (const must of [
    '未配 `executionDevice` 时',
    '按机器余量选 M3 MAX 或 M4 PRO',
    'machine_check_unknown',
    '`brief` 返回等待（`wait: true`）时不派，在子 issue 评论写原因，等对账叫醒',
  ]) {
    assert.ok(step2.includes(must), `SKILL.md 第 2 步「派会话」应写「${must}」`);
  }
});

test('#156 SC5：approve-exec SKILL.md 与 README.md 在章程含 acceptor_session 时只保留 BUILD 四种消息', () => {
  const docs = [skillDoc, readFileSync(join(root, 'README.md'), 'utf8'), readFileSync(join(root, 'references/owner-protocol.md'), 'utf8')].join('\n');
  for (const must of ['[批准执行] 交接验收 <owner/repo#号>', '[批准执行] 需要用户点名 <owner/repo#号>', '[批准执行] 改总 issue 范围 <owner/repo#号>', '[批准执行] 事故或卡住 <owner/repo#号>', '`acceptor_session`']) {
    assert.ok(docs.includes(must), `当前 BUILD 协议应写「${must}」`);
  }
  assert.equal(docs.includes('[批准执行] 请 BUILD 决策'), false, '不得恢复请 BUILD 决策旧前缀');
  const red = section('## 合并红线（最高优先级）');
  const build = readFileSync(join(root, '../build-accept/SKILL.md'), 'utf8');
  for (const must of ['`admin`、跳过门禁、改 CI']) {
    assert.ok(red.includes(must), `合并红线应写「${must}」`);
  }
  assert.ok(build.includes('登录、建令牌、付费'), 'BUILD 文档应保留敏感操作转用户');
});

test('#163 SC5：direct 模式文档写明章程写入、事件登记、BUILD 验收、部署与交接', () => {
  const approve = readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8');
  const protocol = readFileSync(new URL('../references/owner-protocol.md', import.meta.url), 'utf8');
  const build = readFileSync(new URL('../../build-accept/SKILL.md', import.meta.url), 'utf8');
  for (const text of [approve, protocol, build]) assert.match(text, /direct/);
  for (const must of ['charter.mjs parse-start', 'charter.mjs write', 'event.mjs emit --type dispatch', 'pr-merge', '五机同步', '自动化删除清单']) {
    assert.ok(protocol.includes(must) || build.includes(must), `缺少 direct 步骤：${must}`);
  }
});

const directDocs = () => ({
  'SKILL.md': readFileSync(join(root, 'SKILL.md'), 'utf8'),
  'references/owner-protocol.md': readFileSync(join(root, 'references/owner-protocol.md'), 'utf8'),
});

test('#208 SC1、原技能仓 #248：两份文件里提到 acceptor_session 的行只在交接验收、需要用户点名、改总 issue 范围、事故或卡住的上下文', () => {
  const allowed = ['交接验收', '交接给 BUILD', '需要用户点名', '改总 issue 范围', '事故或卡住'];
  for (const [name, text] of Object.entries(directDocs())) {
    const lines = text.split('\n').map((line, index) => ({ line, no: index + 1 })).filter(({ line }) => line.includes('`acceptor_session`'));
    assert.ok(lines.length > 0, `${name} 应提到 acceptor_session`);
    for (const { line, no } of lines) {
      assert.ok(allowed.some((word) => line.includes(word)), `${name}:${no} 提到 acceptor_session 却不在四种消息的上下文`);
      for (const clause of line.split(/[。；，]/).filter((part) => part.includes('`acceptor_session`'))) {
        assert.doesNotMatch(clause, /回报|汇报|待验收|已合并/, `${name}:${no} 不应让执行会话向 acceptor_session 报进度：${clause}`);
      }
    }
    for (const old of ['向 BUILD 的 `acceptor_session` 回报', '向 BUILD 的 `acceptor_session` 汇报', 'direct 模式发给 `acceptor_session`']) {
      assert.equal(text.includes(old), false, `${name} 不应恢复旧要求：${old}`);
    }
  }
});

test('#208 SC2：owner-protocol.md 的 direct 一段写明自检后直接转正式、不发待验收、head 变化重做自检不回报', () => {
  const { 'SKILL.md': skill, 'references/owner-protocol.md': protocol } = directDocs();
  const direct = protocol.slice(protocol.indexOf('## direct 模式'), protocol.indexOf('## 红线'));
  for (const must of [
    '自检记录必须绑定当前 40 位 head，并同时写明审查与 e2e 的结论',
    '自检后直接转正式',
    '按 `pr-merge` 合并或交合并伙伴，不发「批准执行待验收」',
    'head 变化后重做自检（含修复后），重新记一条绑定新 head 的 `prereview`，不回报',
    '合并前、合并后都不给 BUILD 发进展、待验收或合并结果',
  ]) assert.ok(direct.includes(must), `owner-protocol.md direct 一段应写「${must}」`);
  const step6 = protocol.slice(protocol.indexOf('6. **叫 lead 验收。**'), protocol.indexOf('7. **lead 回复后：**'));
  assert.ok(step6.includes('**direct 模式不叫验收：**') && step6.includes('不记 `ready_for_verdict`、不发「待验收」'), '第 6 步应写 direct 不叫验收');
  for (const must of ['自检后直接转正式，不发「批准执行待验收」', '修复中不回报']) {
    assert.ok(skill.includes(must), `SKILL.md 应写「${must}」`);
  }
});

test('#208：owner-protocol.md 第 8 步写明 direct 不发已转正式、已合并、已关闭未合并', () => {
  const { 'references/owner-protocol.md': protocol } = directDocs();
  const step8 = protocol.slice(protocol.indexOf('8. **转正式后继续跟进。**'), protocol.indexOf('同步 PR 的外部验收写法'));
  const daily = step8.split('\n').find((line) => line.includes('**日常跟进：**')) ?? '';
  const notify = step8.split('\n').find((line) => line.includes('**结束前通知 lead。**')) ?? '';
  assert.ok(daily.includes('direct 模式接好跟进后不发「已转正式」'), '第 8 步「日常跟进」应写 direct 不发已转正式');
  for (const must of ['direct 模式例外：PR 合并、清理检查做完后不发「已合并」', '最后只发一条交接验收', 'PR 关闭未合并时不发「已关闭未合并」', '不向 BUILD 报进展']) {
    assert.ok(notify.includes(must), `第 8 步「结束前通知 lead」应写「${must}」`);
  }
});

test('#208：direct 关闭未合并按第 14 条归类，不自己另开 PR', () => {
  const { 'references/owner-protocol.md': protocol } = directDocs();
  const step8 = protocol.slice(protocol.indexOf('8. **转正式后继续跟进。**'), protocol.indexOf('同步 PR 的外部验收写法'));
  const notify = step8.split('\n').find((line) => line.includes('**结束前通知 lead。**')) ?? '';
  for (const must of [
    '按共用规则「任务 issue 范式」第 14 条「PR 没合就关了」归类处理',
    '只有「PR 做错了」才按 issue 重新开 PR',
    '「不做了 / 说不清」或要改范围或验收时在原 issue 记录差距',
  ]) assert.ok(notify.includes(must), `第 8 步「结束前通知 lead」应写「${must}」`);
  assert.equal(notify.includes('查明原因后另开 PR 接着做'), false, 'direct 关闭未合并不能绕开第 14 条直接另开 PR');
});

test('#208：第 8 步开头的 direct 总规则覆盖加急合并和独立任务跟进', () => {
  const { 'references/owner-protocol.md': protocol } = directDocs();
  const step8 = protocol.slice(protocol.indexOf('8. **转正式后继续跟进。**'), protocol.indexOf('同步 PR 的外部验收写法'));
  const bullets = step8.split('\n').filter((line) => line.startsWith('   - '));
  const rule = bullets[0] ?? '';
  assert.ok(rule.includes('**direct 模式总规则（本步所有分支都适用）：**'), '第 8 步第一条应是 direct 总规则');
  for (const must of [
    '本步任何分支都不发「已转正式」「已合并」「已关闭未合并」',
    '由本会话自己按 SKILL.md「加急合并」做',
    '合并、部署、首轮证据、五机同步、删本 run 定时任务和交接验收仍由本会话负责',
  ]) assert.ok(rule.includes(must), `direct 总规则应写「${must}」`);
  const urgent = bullets.find((line) => line.includes('**用户明确授权的加急合并：**')) ?? '';
  assert.ok(urgent.includes('总 issue 模式的执行会话直接发「已转正式」'), '加急合并发「已转正式」应限定总 issue 模式');
  const split = bullets.find((line) => line.includes('**pr 技能把跟进放进独立任务时**')) ?? '';
  assert.ok(split.includes('direct 模式按本步总规则'), '独立任务跟进应指向 direct 总规则');
});

test('#188 / #222：SKILL.md 与 README.md「对账任务」写明 3 个新期限、逐级升级、5 分钟一轮、只读本机与按需新建静默修复员', () => {
  const s = section('## 对账任务');
  for (const must of [
    '每 5 分钟一轮',
    '*/5 * * * *',
    '依赖已合入、子 issue 尚未派发',
    '开发或返工中 PR 检查已完成且无新提交、无「待验收」',
    '全部子 issue 已关闭、总 issue 尚未交接验收',
    'APPROVE_EXEC_FIXER_SESSION',
    '批准执行对账：疏通 <目标地址>',
    '批准执行对账：上报 <上一层地址>',
    '修复员 · 疏通 <ref>丨<MMDD>',
    '修复员 · 上报 <ref>丨<MMDD>',
    'silent: true',
    'praise-small-logic',
    'no_upper',
    'other_device_roots',
    '[批准执行] 事故或卡住',
  ]) {
    assert.ok(s.includes(must), `SKILL.md「对账任务」应写「${must}」`);
  }
  assert.equal(s.includes('未设修复员时记 `fixer_missing`'), false, 'SKILL.md 不应再写未设修复员时记 fixer_missing');
  const readme = readFileSync(join(root, 'README.md'), 'utf8');
  const readmeReconcile = readme.split('### 对账任务\n')[1].split('\n### ')[0];
  for (const must of [
    '每 5 分钟',
    '*/5 * * * *',
    'modelGroup: "praise-small-logic"',
    '技能仓项目目录',
    '修复员 · 疏通 <ref>丨<MMDD>',
    '修复员 · 上报 <ref>丨<MMDD>',
    'silent: true',
    'other_device_roots',
  ]) {
    assert.ok(readmeReconcile.includes(must), `README.md「对账任务」应写「${must}」`);
  }
  assert.equal(readmeReconcile.includes('APPROVE_EXEC_FIXER_SESSION=<本机修复员会话 id，可选>'), false, 'README.md 默认命令不应再带 APPROVE_EXEC_FIXER_SESSION');
});

test('#189 SC6：lead 和执行会话不建等待类定时任务，被叫醒只做一步，保留执行会话 PR 跟进', () => {
  const WAIT = '不建等待类定时任务（等合入、到点复查、自查），等待由对账任务负责';
  const flow = section('## ⓪ issue 入口');
  assert.ok(flow.includes(`3. **停下。** 派完就结束本轮，不轮询。等待由对账任务看着（见「对账任务」）：lead 和执行会话${WAIT}`), '第 3 步应写 lead 和执行会话不建等待类定时任务');
  assert.ok(flow.includes('4. **被消息叫醒后：** 只做消息点名的那一步，做完就结束本轮'), '第 4 步应写被叫醒只做一步');
  assert.equal(flow.includes('等待类一次性任务'), false, '旧句「等待类一次性任务一律设 recurring: false」应已改掉');
  assert.equal(skillDoc.includes('recurring: false'), false, 'SKILL.md 不应再允许建 recurring: false 的等待任务');
  for (const must of ['先清理本 run 的自动化', 'schedule_delete', '自动化删除清单']) {
    assert.ok(flow.includes(must), `收工删本 run 自动化的步骤应保留「${must}」`);
  }
  const rules = section('## 执行会话的规矩');
  for (const must of [`执行会话同样${WAIT}`, '被对账叫醒只做消息点名的那一步', '执行会话自己的 GitHub PR 跟进（GitHub 插件 `pr` 技能）保留']) {
    assert.ok(rules.includes(must), `「执行会话的规矩」应写「${must}」`);
  }
  const protocol = readFileSync(join(root, 'references/owner-protocol.md'), 'utf8');
  const knock = protocol.slice(protocol.indexOf('## 收到对账敲门'), protocol.indexOf('## 给 lead 发消息'));
  for (const must of ['被叫醒只做消息点名的那一步，做完就结束本轮', `执行会话${WAIT}`, '自己的 GitHub PR 跟进（第 8 步 GitHub 插件 `pr` 技能）保留']) {
    assert.ok(knock.includes(must), `owner-protocol.md「收到对账敲门」应写「${must}」`);
  }
  const readme = readFileSync(join(root, 'README.md'), 'utf8');
  assert.equal(readme.includes('recurring: false'), false, 'README.md 不应再写等待类一次性任务 recurring: false');
});

test('#238 SC4：owner-protocol.md 与 SKILL.md 写明新 Mivo 仓不预审、审查取审查机、只派 e2e、记录写法与两处例外', () => {
  const protocol = readFileSync(join(root, 'references/owner-protocol.md'), 'utf8');
  const direct = protocol.slice(protocol.indexOf('## direct 模式'), protocol.indexOf('## 红线'));
  const step55 = protocol.slice(protocol.indexOf('5.5 **预审**'), protocol.indexOf('6. **叫 lead 验收。**'));
  const step6 = protocol.slice(protocol.indexOf('6. **叫 lead 验收。**'), protocol.indexOf('7. **lead 回复后：**'));
  const mustCommon = [
    'xindong/cindy-mivo-plugin',
    '不派本地审查 Worker',
    '审查：放行（审查机，<review-pr 检查链接>）；e2e：通过（<Worker 或报告编号>）',
    '自动放行',
    '加急 admin 合并',
    '审查：通过（<Worker 或报告编号>）',
  ];
  for (const [label, text] of [
    ['owner-protocol.md direct 一段', direct],
    ['owner-protocol.md 第 5.5 步', step55],
    ['owner-protocol.md 第 6 步', step6],
  ]) {
    for (const token of mustCommon) {
      assert.ok(text.includes(token), `${label} 应写「${token}」`);
    }
    assert.match(text, /只派 e2e|只做 e2e/, `${label} 应写明只派/只做 e2e`);
  }
  assert.ok(step55.includes('不预审') && step55.includes('prereview: off'), '第 5.5 步应写明新 Mivo 仓不预审与 prereview: off');
  assert.ok(direct.includes('mivo-review:merge-ready') && step55.includes('mivo-review:merge-ready'), 'owner-protocol.md 应写明 mivo-review:merge-ready 标签条件');
  assert.ok(direct.includes('先完成 CI 与本地 e2e 后直接转正式') && step6.includes('先按第 7 步「通过」那条转正式触发审查机'), '新 Mivo 仓 direct 模式应先转正式触发审查机，再记 prereview，避免 Draft 死锁');
  const orderLineDirect = protocol.slice(protocol.indexOf('## 写「合并顺序」行'), protocol.indexOf('## 收到对账敲门'))
    .split('\n')
    .find((line) => line.startsWith('- direct 模式：')) ?? '';
  for (const [label, text] of [
    ['owner-protocol.md direct 一段', direct],
    ['owner-protocol.md 第 6 步', step6],
    ['owner-protocol.md 写「合并顺序」行 direct 条目', orderLineDirect],
  ]) {
    const checkPos = text.indexOf('check-pr.mjs --stage merge');
    const orderPos = text.indexOf('order-line.mjs write');
    assert.ok(checkPos >= 0 && orderPos > checkPos, `${label} 必须先跑 check-pr.mjs --stage merge 通过，再用 order-line.mjs write 写合并顺序`);
  }
  assert.ok(direct.indexOf('交合并伙伴', direct.indexOf('order-line.mjs write')) > direct.indexOf('order-line.mjs write'), 'owner-protocol.md direct 一段应在 order-line.mjs write 之后交合并伙伴');
  assert.ok(step6.indexOf('交合并伙伴', step6.indexOf('order-line.mjs write')) > step6.indexOf('order-line.mjs write'), 'owner-protocol.md 第 6 步应在 order-line.mjs write 之后交合并伙伴');

  const stage = skillDoc.slice(skillDoc.indexOf('**阶段 PR 收口授权。**'), skillDoc.indexOf('1. **看现状。**'));
  const notice = skillDoc.slice(skillDoc.indexOf('**合并通知。**'), skillDoc.indexOf('**会话失联。**'));
  for (const [label, text] of [
    ['SKILL.md 阶段 PR 收口授权', stage],
    ['SKILL.md 合并通知', notice],
  ]) {
    for (const token of [
      ...mustCommon,
      '不预审',
      '审查机放行',
      'mivo-review:merge-ready',
      'xindong/mivo-canvas-plugin',
    ]) {
      assert.ok(text.includes(token), `${label} 应写「${token}」`);
    }
    assert.match(text, /只派 e2e|只做 e2e/, `${label} 应写明只派/只做 e2e`);
  }
});

test('#236 SC1–SC3：收工加清工作树（删旧不删分支规定）、真机自动证据项先派 praise-handtest 代测、direct 模式同步两条', () => {
  const oldNoDeleteBranch = ['lead 不手工', '删分支'].join('');
  const flow = section('## ⓪ issue 入口');
  const step5Start = flow.indexOf('5. **收工。**');
  const handoffStart = flow.indexOf('**交接给 BUILD。**', step5Start);
  assert.ok(step5Start >= 0 && handoffStart > step5Start, 'SKILL.md ⓪ 段缺少第 5 步「收工」或「交接给 BUILD」');
  const step5 = flow.slice(step5Start, handoffStart);

  const cleanupAutoPos = step5.indexOf('先清理本 run 的自动化');
  const cleanupWtPos = step5.indexOf('清工作树');
  assert.ok(cleanupAutoPos >= 0 && cleanupWtPos > cleanupAutoPos, '「清工作树」应放在「先清理本 run 的自动化」之后、交接之前');

  for (const must of [
    'git worktree list',
    'git branch',
    '_tmp/worktree-backup/',
    'git -C <路径> status --porcelain',
    'git -C <路径> diff --binary HEAD',
    'tracked.patch',
    'git worktree remove --force',
    '合并 head',
    'SHA 与合并 head 一致的远端分支', '平台已删',
    '本机绝对路径',
    '{target, source, checked_at}',
    '清工作树',
    '扫地僧只留作会话归档兜底',
  ]) {
    assert.ok(step5.includes(must), `SKILL.md 第 5 步「收工」应写「${must}」`);
  }
  assert.equal(skillDoc.includes(oldNoDeleteBranch), false, 'SKILL.md 不得再保留旧的禁止手工删分支表述');

  const markScStart = flow.indexOf('**勾选子 issue 验收项。**');
  const repairStart = flow.indexOf('**收到修复要求。**', markScStart);
  assert.ok(markScStart >= 0 && repairStart > markScStart, 'SKILL.md ⓪ 段缺少「勾选子 issue 验收项」段落');
  const markSc = flow.slice(markScStart, repairStart);

  for (const must of [
    '证据：自动',
    'praise-handtest',
    'list_machines',
    '1800',
    '不是用户所在电脑',
    '15 分钟',
    '不发起计费生成',
    '本 PR 对应的这一个构建',
    '权限清单',
    '人工手测',
    '代测卡在哪',
    '证据：看画面',
    '`paid`',
  ]) {
    assert.ok(markSc.includes(must), `SKILL.md「勾选子 issue 验收项」应写「${must}」`);
  }

  const protocol = readFileSync(join(root, 'references/owner-protocol.md'), 'utf8');
  assert.equal(protocol.includes(oldNoDeleteBranch), false, 'owner-protocol.md 不得出现旧的禁止手工删分支表述');
  const direct = protocol.slice(protocol.indexOf('## direct 模式'), protocol.indexOf('## 红线'));
  for (const must of [
    '清工作树',
    'git worktree list',
    'git branch',
    '_tmp/worktree-backup/',
    'git -C <路径> status --porcelain',
    'git -C <路径> diff --binary HEAD',
    'tracked.patch',
    'git worktree remove --force',
    '合并 head',
    'SHA 与合并 head 一致的远端分支', '平台已删',
    '本机绝对路径',
    '{target, source, checked_at}',
    '证据：自动',
    'praise-handtest',
    'list_machines',
    '1800',
    '不是用户所在电脑',
    '15 分钟',
    '不发起计费生成',
    '权限清单',
    '人工手测',
    '代测卡在哪',
  ]) {
    assert.ok(direct.includes(must), `owner-protocol.md「direct 模式」应同步写明「${must}」`);
  }
});

test('原技能仓 #248：SC 按原文做不到时不交简化版；direct 自己裁决等价替代；lead 核对证据对得上 SC 原文', () => {
  const protocol = readFileSync(join(root, 'references/owner-protocol.md'), 'utf8');

  // SC1：「不做的事」新增「不交简化版」，列四种简化方式，写「未达成」并附四项，发「卡住」。
  const dont = protocol.slice(protocol.indexOf('## 不做的事'), protocol.indexOf('## 步骤'));
  const rule = dont.split('\n').find((line) => line.startsWith('- 不交简化版'));
  assert.ok(rule, 'owner-protocol.md「不做的事」应有「不交简化版」一条');
  for (const must of ['更简单的输入或数据', '不换被测对象', '不只做一部分', '绕过原文要的行为', '状态列填「未通过」', '证据栏写「未达成」', '原文要什么', '做到哪', '差在哪', '试过什么', '发「卡住」']) {
    assert.ok(rule.includes(must), `「不交简化版」应写「${must}」`);
  }
  const step4 = protocol.split('\n').find((line) => line.startsWith('4. **写代码、测试、提交。**'));
  assert.ok(step4 && step4.includes('写「未达成」，不写通过'), 'owner-protocol.md 第 4 步应写做不到的 SC 写「未达成」不写通过');

  // SC2：direct 模式段写等价替代自己裁决并写进「已定」，改验收标准或缩小目标停在未通过。
  const direct = protocol.slice(protocol.indexOf('## direct 模式'), protocol.indexOf('## 红线'));
  for (const must of ['等价替代', '「已定」', '改验收标准或缩小目标', '停在未通过']) {
    assert.ok(direct.includes(must), `owner-protocol.md「direct 模式」应写「${must}」`);
  }

  // SC3：SKILL.md「待验收」核对证据对得上 SC 原文，对不上判要改。
  const pending = skillDoc.split('\n').find((line) => line.includes('- **待验收**：'));
  assert.ok(pending, 'SKILL.md 缺「待验收」那条');
  for (const must of ['对得上 SC 原文', '同一输入、同一对象、同一判据', '简化版', '判要改', '状态列填「未通过」', '证据栏写「未达成」']) {
    assert.ok(pending.includes(must), `SKILL.md「待验收」应写「${must}」`);
  }
});

test('原技能仓 #252 SC4：SKILL.md 第 5 步与 owner-protocol.md direct 模式均写明交接前只读自检与退回后重交规范', () => {
  const flow = section('## ⓪ issue 入口');
  const handoffStart = flow.indexOf('**交接给 BUILD。**');
  const markScStart = flow.indexOf('**勾选子 issue 验收项。**', handoffStart);
  assert.ok(handoffStart >= 0 && markScStart > handoffStart, 'SKILL.md 第 5 步缺少「交接给 BUILD」段');
  const handoffSection = flow.slice(handoffStart, markScStart);
  assert.ok(
    handoffSection.includes(RESUBMIT_INSTRUCTION),
    `SKILL.md 第 5 步「交接给 BUILD」必须写明退回重交说明：${RESUBMIT_INSTRUCTION}`,
  );
  for (const must of ['只读自检', 'result.closeout', 'result.automation_cleanup', '--resubmit', '--supplement-url', '补证评论', '已更新的交接评论']) {
    assert.ok(handoffSection.includes(must), `SKILL.md 第 5 步「交接给 BUILD」应写「${must}」`);
  }

  const protocol = readFileSync(join(root, 'references/owner-protocol.md'), 'utf8');
  const direct = protocol.slice(protocol.indexOf('## direct 模式'), protocol.indexOf('## 红线'));
  assert.ok(
    direct.includes(RESUBMIT_INSTRUCTION),
    `owner-protocol.md「direct 模式」必须写明退回重交说明：${RESUBMIT_INSTRUCTION}`,
  );
  for (const must of ['只读自检', 'result.closeout', 'result.automation_cleanup', '--resubmit', '--supplement-url', '补证评论', '已更新的交接评论']) {
    assert.ok(direct.includes(must), `owner-protocol.md「direct 模式」应写「${must}」`);
  }
});

test('#327：SKILL.md「对账任务」写明 lead 与执行会话跨机时的 owner 动作分工', () => {
  const s = section('## 对账任务');
  for (const must of [
    '检查未关闭子 issue 的认领设备别名',
    '只为本机执行会话计算并投递 `target` 为 `owner` 的动作',
    '原因写明执行会话所在电脑',
    '不回落 lead、不记 `note_owner_unreachable`',
  ]) {
    assert.ok(s.includes(must), `SKILL.md「对账任务」应写「${must}」`);
  }
});

test('#328：SKILL.md「停下」与「被消息叫醒后」写明用 note.mjs remind 登记、不建定时任务、做完用 remind-done 标掉', () => {
  const flow = section('## ⓪ issue 入口');
  const step3Line = flow.split('\n').find((line) => line.startsWith('3. **停下。**'));
  const step4Line = flow.split('\n').find((line) => line.startsWith('4. **被消息叫醒后：**'));
  assert.ok(step3Line, 'SKILL.md 缺少第 3 步「停下」');
  assert.ok(step4Line, 'SKILL.md 缺少第 4 步「被消息叫醒后」');
  assert.ok(step3Line.includes('note.mjs remind'), '「停下」应写明用 note.mjs remind 登记');
  assert.ok(step3Line.includes('不建定时任务'), '「停下」应写明不建定时任务');
  assert.ok(step4Line.includes('remind-done'), '「被消息叫醒后」应写明做完用 remind-done 标掉');
});

test('收尾：祖先合并没有 PR 号时，唯一同仓同 SHA 的 PR 才能触发删除', (t) => {
  const doc = readFileSync(join(root, '../cleanup-branch/SKILL.md'), 'utf8');
  const block = doc.split('**远程删除**')[1].split('```bash')[1].split('```')[0];
  const dir = mkdtempSync(join(root, 'tests', 'cleanup-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'cleanup-verdict2.json'), JSON.stringify({
    checks: { mergedVia: 'ancestor', merged: true, mergedPr: null, providerOk: true, openPrCount: 0 },
  }));
  const repo = { full_name: 'owner/project', default_branch: 'main' };
  const sha = 'a'.repeat(40);
  const pr = { number: 8, merged_at: '2026-01-01', merged: true, head: { ref: 'feature/a', sha, repo }, base: { ref: 'main', repo } };
  // 执行文档里的命令，所有 git/gh 调用均由 shell 函数截获。
  function run(pulls, extra = {}) {
    return execFileSync('bash', ['-c', `
      set -eu
      git() {
        case "$1" in
          remote) echo origin ;;
          ls-remote) printf '%s\\trefs/heads/feature/a\\n' "$V_HEAD" ;;
          push) echo "$*" ;;
          *) exit 10 ;;
        esac
      }
      gh() {
        case "$*" in
          "repo view "*) echo owner/project ;;
          "api --paginate --slurp repos/owner/project/commits/$V_HEAD/pulls?per_page=100") echo "$MATCHES" ;;
          "api repos/owner/project/pulls/8") echo "$DETAIL" ;;
          "api repos/owner/project/branches/feature%2Fa") echo '{"name":"feature/a","protected":false}' ;;
          "pr list "*) echo '[]' ;;
          *) exit 11 ;;
        esac
      }
      ${block}
    `], { encoding: 'utf8', env: {
      PATH: process.env.PATH, COMMON_DIR: dir, V_HEAD: sha, BASE_BRANCH: 'main', DELETED_BRANCH: 'feature/a',
      MATCHES: JSON.stringify([pulls]), DETAIL: JSON.stringify(pr), ...extra,
    } });
  }
  const push = `push --force-with-lease=refs/heads/feature/a:${sha} origin :refs/heads/feature/a\n`;
  assert.equal(run([pr]), push);
  assert.equal(run([pr], { DELETED_BRANCH: 'local', TRACKING_REF: 'origin/refs/heads/feature/a' }), push);
  assert.equal(run([pr], { KEEP_REMOTE: 'true' }), '');
  for (const pulls of [[], [pr, { ...pr, number: 9 }], [{ ...pr, head: { ...pr.head, sha: 'b'.repeat(40) } }]]) {
    assert.match(run(pulls), /^未能唯一核实[^\n]+\n$/);
  }
});

test('#389 五份发送规程各自约束点名、去重、direct 和结案', () => {
  for (const path of ['README.md', 'SKILL.md', 'references/owner-protocol.md', '../build-accept/README.md', '../build-accept/SKILL.md']) {
    const doc = readFileSync(join(root, path), 'utf8');
    const section = doc.split('## 发给 BUILD 之前')[1]?.split('\n## ')[0];
    for (const rule of ['to-build.mjs', '本机 30 分钟内去重', '--reason', 'admin-merge', 'skip-gate', 'change-ci',
      'user-action', 'visual-confirm', '基线旧测失败与规则内取舍不点名', 'direct 模式禁发「改总 issue 范围」',
      '禁止发「已答复，结案」通知']) {
      assert.ok(section?.includes(rule), path + ' 缺 ' + rule);
    }
  }
  const watch = readFileSync(join(root, '../build-accept/SKILL.md'), 'utf8').split('## 会话看护')[1].split('\n## ')[0];
  assert.match(watch, /修复员.*事故或卡住.*to-build\.mjs --kind incident.*30 分钟去重.*退出码 2 不发送/);
});

test('#396 SC4：SKILL.md lead 判定一节写明同一 head 的审查和测试都回报后合并成一条要改，超 30 分钟才可先发', () => {
  const s = section('## ⓪ issue 入口');
  for (const must of [
    '同一 head 已派审查和测试时',
    '两方都回报后',
    '合并成一条「要改」发出',
    '超过 30 分钟',
    '后到的结论并入下一轮',
  ]) {
    assert.ok(s.includes(must), `SKILL.md ⓪ 段应写「${must}」`);
  }
});
