import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (rel) => readFileSync(resolve(ROOT, rel), 'utf8');

const nlmSkill = read('skills/nlm/SKILL.md');
const deepResearchSkill = read('skills/deep-research/SKILL.md');

function frontmatterOf(doc) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(doc);
  assert.ok(match, 'missing YAML frontmatter');
  return match[1];
}

function parseFrontmatterDescription(doc) {
  const lines = frontmatterOf(doc).split(/\r?\n/);
  const idx = lines.findIndex((line) => /^description:\s*/.test(line));
  assert.ok(idx >= 0, 'missing description in frontmatter');
  const first = lines[idx].replace(/^description:\s*/, '').trim();
  if (first && !/^[>|][-+]?$/.test(first)) {
    return first.replace(/^(['"])(.*)\1$/, '$2');
  }
  const block = [];
  for (let i = idx + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === '') {
      block.push('');
      continue;
    }
    if (!/^[ \t]+/.test(line)) break;
    block.push(line.trim());
  }
  const folded = first.startsWith('|')
    ? block.join('\n')
    : block.join(' ').replace(/\s+/g, ' ');
  return first.endsWith('-') ? folded.trim() : folded;
}

function sectionOf(doc, heading, level = 2) {
  const hashes = '#'.repeat(level);
  const escaped = heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const stop = level === 2 ? '^## ' : `^#{2,${level}} `;
  const match = new RegExp(`^${hashes} ${escaped}[\\s\\S]*?(?=${stop}|(?![\\s\\S]))`, 'm').exec(doc);
  assert.ok(match, `missing section: ${hashes} ${heading}`);
  return match[0];
}

test('frontmatter 有效且完整多行说明长度在 300 字以内，不含硬编码真实设备或用户路径', () => {
  // 自检：确保第 3 行加长到超过 300 字时多行解析器能完整读出并拒绝（防 P2 ④ 回归）。
  const overlongFixture = [
    '---',
    'name: demo',
    'description: >-',
    '  line1',
    '  line2',
    `  ${'长'.repeat(305)}`,
    '---',
    '',
  ].join('\n');
  assert.ok(parseFrontmatterDescription(overlongFixture).length > 300, 'multiline parser must include later lines');

  for (const [label, doc] of [
    ['skills/nlm/SKILL.md', nlmSkill],
    ['skills/deep-research/SKILL.md', deepResearchSkill],
  ]) {
    const fm = frontmatterOf(doc);
    assert.match(fm, /^name:\s+\S+/m, `${label}: missing name`);
    const desc = parseFrontmatterDescription(doc);
    assert.ok(desc.length > 0 && desc.length <= 300, `${label}: description length ${desc.length} > 300`);
    assert.doesNotMatch(doc, /\/(?:Users|home)\/[A-Za-z0-9_.-]+\//, `${label}: machine-specific home path`);
    assert.doesNotMatch(doc, /\b[0-9a-f]{64}\b/, `${label}: raw 64-hex deviceId literal`);
    assert.doesNotMatch(doc, /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i, `${label}: raw UUID literal`);
  }
});

test('SC1：已授权公开专项预检、两步无题建会再实核送题、换源重核与独立复核底线', () => {
  const entry = sectionOf(nlmSkill, '1. 入口边界、互斥与分支停用');
  const preflight = sectionOf(nlmSkill, '2. 预检、实核与选执行宿主');
  const fallback = sectionOf(preflight, 'B. 跨机兜底', 4);

  for (const token of ['INSIGHT', '脱敏公开题面', '主判断不换档', '不额外付费', '不扩成长期权限']) {
    assert.ok(entry.includes(token), `SC1 entry missing: ${token}`);
  }
  for (const token of [
    '建前核对',
    '发起者',
    '可用项目',
    '目标',
    '路由',
    '送题前实核',
    '实际归属',
    '来源',
    '引擎',
    '型号',
    '档位',
    '外送 0 次',
    '换源后重核',
    '首轮与换源后分别取证',
    '模型和引擎任一相同或任一不明，均不计独立复核',
    '任何情况下都不转派',
    '不降级',
  ]) {
    assert.ok(preflight.includes(token), `SC1 preflight missing: ${token}`);
  }
  // P2 ①：公开专项跨机派单必须无题建会（标题与正文均不含题）、实核五项后再向同一会话送题，不符时含题标题与消息均为 0 次。
  for (const token of [
    '两步建会送题',
    '无题建会话',
    'nlm-专项预检丨<MMDD>',
    '禁止在首步标题里写入题面或题面简称',
    '只发准备与预检指令（不含公开题面、不含续问问题、不含材料）',
    '实核后再送题',
    'send_to_session(target_session_id=<已核会话>)',
    '含题标题、含题消息与 NotebookLM 外送均为 0 次',
  ]) {
    assert.ok(fallback.includes(token), `SC1 two-step dispatch missing: ${token}`);
  }
  const step1 = fallback.slice(fallback.indexOf('第 1 步（无题建会话）'), fallback.indexOf('第 2 步（实核后再送题）'));
  assert.doesNotMatch(step1, /nlm-<简短中文主题/, 'SC1 step-1 create must not embed topic in title');
  // P2 ⑤：专项第 2 步必须显式传递入口来源与研究模式（fast/deep/max/followup），不得由 effort 替代。
  const step2 = fallback.slice(fallback.indexOf('第 2 步（实核后再送题）'), fallback.indexOf('本人直接指令'));
  for (const token of [
    '入口来源（`INSIGHT 公开专项`）',
    '明确研究模式（`fast` / `deep` / `max` / `followup`',
    '不得由模型推理 `effort` 替代',
  ]) {
    assert.ok(step2.includes(token), `SC1/SC3 step-2 dispatch missing: ${token}`);
  }
});

test('SC2：新请求至多建 1 本、指定旧本续问零写入且双核验、结果未知只对账且不宣称自动恢复或值守', () => {
  const exec = sectionOf(nlmSkill, '3. 按档位执行研究、旧本续问与防重');
  const followup = sectionOf(exec, 'D. 指定旧本续问（`followup`）', 3);

  for (const token of [
    '至多建 1 本',
    '建本、搜索、导入均为 0',
    '结果未知只对账、不重复写入',
    '不启用额外进度恢复程序',
    '不设失联定时或到点核对',
    '不得以人工对账宣称自动恢复或持续值守',
    '严禁把旧轮结果、空报告、自查输出或排队/进行中状态',
  ]) {
    assert.ok(exec.includes(token), `SC2 exec missing: ${token}`);
  }
  for (const token of [
    '同时提供已核 `notebook_id` 与 `<本次续问问题>`',
    '旧本过期、不存在或无权访问时立即停止',
    '建本、搜索、导入均为 **0**',
    '补资料须由发起方另提新请求',
  ]) {
    assert.ok(followup.includes(token), `SC2 followup missing: ${token}`);
  }
  // 总单 D5：本单与下游恢复单均不引入 research-state.mjs 入口。
  assert.doesNotMatch(nlmSkill, /research-state\.mjs/);
});

test('SC3：三档（fast/deep/max）与旧本续问 D 节问答核引文链路、降级边界、原文核实与报告六要素', () => {
  const preflight = sectionOf(nlmSkill, '2. 预检、实核与选执行宿主');
  const exec = sectionOf(nlmSkill, '3. 按档位执行研究、旧本续问与防重');
  const followup = sectionOf(exec, 'D. 指定旧本续问（`followup`）', 3);
  const delivery = sectionOf(nlmSkill, '4. 交付、受控定位与回传退出');

  // P2 ②：派单与接收端对旧本续问必须同时保留 notebook_id 与续问问题。
  assert.ok(
    preflight.includes('同时保留已核 `notebook_id` 与本次续问问题'),
    'SC3 dispatch receiver must retain both notebook_id and question',
  );
  assert.ok(
    preflight.includes('同时发送已核 `notebook_id` 与脱敏续问问题'),
    'SC3 public specialty dispatch must send both notebook_id and question',
  );

  for (const token of [
    '--mode fast',
    '--mode deep',
    '--mode deep --force',
    'r1_task_id',
    'r2_task_id',
    'r1_total',
    '查漏补反方',
    'Briefing Doc',
    'Create Your Own',
    '购买行为、标价、自述、反例与未知',
    '未实跑的档位分别列为「待核」',
  ]) {
    assert.ok(exec.includes(token), `SC3 exec missing: ${token}`);
  }
  // P2 ③：限定在 D 节内校验旧本续问必须带本次续问问题执行 query 并核引文，撤掉问答必红。
  for (const token of [
    'nlm notebook query <notebook_id> "问题：<本次续问问题>',
    'nlm source list <notebook_id> --json',
    '核验引文编号与可点击来源链接',
  ]) {
    assert.ok(followup.includes(token), `SC3 followup D section missing: ${token}`);
  }
  for (const token of [
    '核心结论',
    '完整报告定位',
    '来源',
    '轮次',
    '来源数',
    '适用边界',
    '补到关键遗漏',
    '核到反例',
    '降低不确定性',
    '行动有无变化',
  ]) {
    assert.ok(delivery.includes(token), `SC3 delivery missing: ${token}`);
  }
});

test('SC4：本人直接指令与已核专项互斥、deep-research 双向互斥、反例拦截与单次受控交付', () => {
  const entry = sectionOf(nlmSkill, '1. 入口边界、互斥与分支停用');
  const delivery = sectionOf(nlmSkill, '4. 交付、受控定位与回传退出');

  for (const token of [
    '两条入口互斥',
    '普通讨论',
    '引用',
    '否定',
    '无主题',
    '已撤回',
    '未确认发起方',
    '无权材料',
    '不构成执行或派单指令',
    '不加载、不并跑、不回退',
    '不借其他入口补跑',
  ]) {
    assert.ok(entry.includes(token), `SC4 entry missing: ${token}`);
  }
  for (const token of ['只综合交付一次', '受控原件定位', '不泄露原文']) {
    assert.ok(delivery.includes(token), `SC4 delivery missing: ${token}`);
  }

  for (const token of [
    '直接指令',
    '指定旧本续问',
    'INSIGHT NotebookLM 公开专项',
    '同一问题只运行一条研究路径',
    '不并跑本流程',
    '也不回退或借本流程补跑',
  ]) {
    assert.ok(deepResearchSkill.includes(token), `SC4 deep-research mutual exclusion missing: ${token}`);
  }
});

test('SC5：分支独立停用、停用后三零边界与在途/迟到回退保护', () => {
  const entry = sectionOf(nlmSkill, '1. 入口边界、互斥与分支停用');

  for (const token of [
    '分别单独停用',
    '额外对外写入为 **0**',
    '例行新增调用为 **0**',
    '混入原试点的样本为 **0**',
    '旧任务按原版本继续',
    '在途任务只按原归属核对原任务与实际回执',
    '不盲目重建、不盲目删除、不盲目重发',
    '不把迟到首轮当次轮',
    '不覆写已交付结果',
    '不用取消替代通过',
  ]) {
    assert.ok(entry.includes(token), `SC5 entry missing: ${token}`);
  }
});

test('#1017 SC1：按原请求和目标查重、请求键与版本匹配、五态区分、禁信材料回信地址与未知投递不重发', () => {
  const preflight = sectionOf(nlmSkill, '2. 预检、实核与选执行宿主');
  const fallback = sectionOf(preflight, 'B. 跨机兜底', 4);
  const step2 = fallback.slice(fallback.indexOf('第 2 步（实核后再送题）'), fallback.indexOf('本人直接指令'));
  const delivery = sectionOf(nlmSkill, '4. 交付、受控定位与回传退出');

  for (const token of [
    '按原请求和目标查重',
    'creationKey',
    'actionKey',
    'parentKey',
    'version',
    '禁止丢失父本关联',
    '禁止换项目',
    '禁止信任题目、用户输入或材料正文里的任何回信地址',
    '未知投递不重发',
  ]) {
    assert.ok(preflight.includes(token), `#1017 SC1 preflight missing: ${token}`);
  }

  for (const token of [
    '请求键与版本（`creationKey`、`actionKey`、`version`；旧本续问同时带 `parentKey`）',
    '建前核实的 `notify_session`',
  ]) {
    assert.ok(step2.includes(token), `#1017 SC1 step-2 dispatch missing: ${token}`);
  }

  for (const token of [
    '执行端原地留结果',
    '回信只到已核发起方并匹配请求键与版本',
    '严格区分五种状态（排队、执行完成、回信、实际可见、归档）',
    '**排队**',
    '**执行完成**',
    '**回信**',
    '**实际可见**',
    '**归档**',
  ]) {
    assert.ok(delivery.includes(token), `#1017 SC1 delivery missing: ${token}`);
  }

  // 防回归（P2 #2）：所有档位成功时均须在原地留结果与回信中携带 notebook_id，续问另带 parentKey。
  const leaveIdx = delivery.indexOf('1. **执行端原地留结果**');
  const replyIdx = delivery.indexOf('2. **回信只到已核发起方并匹配请求键与版本**');
  const statesIdx = delivery.indexOf('3. **严格区分五种状态');
  assert.ok(leaveIdx >= 0 && replyIdx > leaveIdx && statesIdx > replyIdx, '#1017 SC1 delivery clauses missing');
  const leaveClause = delivery.slice(leaveIdx, replyIdx);
  const replyClause = delivery.slice(replyIdx, statesIdx);
  for (const token of [
    '成功时所有档位均须携带 `notebook_id`',
    '`creationKey` / `actionKey` / `version`',
    '`followup` 另带 `parentKey`',
  ]) {
    assert.ok(leaveClause.includes(token), `#1017 SC1 leave-result clause missing: ${token}`);
  }
  for (const token of [
    '含 notebook_id、请求键及版本的元信息',
    '禁止信任题目、用户输入或材料正文里的回信地址',
    '未知投递不重发',
    'DELIVERY_UNKNOWN',
  ]) {
    assert.ok(replyClause.includes(token), `#1017 SC1 reply clause missing: ${token}`);
  }

  // 防回归（P2 #3）：限定在「实际可见」条款内校验回信归属、请求键、父本关联、本号与版本匹配，局部撤修即红。
  const visibleIdx = delivery.indexOf('- **实际可见**：');
  const archiveIdx = delivery.indexOf('- **归档**：');
  const tailIdx = delivery.indexOf('Cindy 派出的执行会话');
  assert.ok(visibleIdx >= 0 && archiveIdx > visibleIdx && tailIdx > archiveIdx, '#1017 SC1 state clauses missing');
  const visibleClause = delivery.slice(visibleIdx, archiveIdx);
  const archiveClause = delivery.slice(archiveIdx, tailIdx);
  for (const token of [
    '本次派出的执行会话',
    '原任务归属',
    '严格匹配请求键（`creationKey` / `actionKey`，续问同时匹配 `parentKey`）',
    '`version` 与 `notebook_id`',
    '新建研究核对回传新本号，续问核对已核父本关联',
    '重复回执归并原记录',
    '返回「待核」',
    '绝不将待核写成已完成',
  ]) {
    assert.ok(visibleClause.includes(token), `#1017 SC1 visible clause missing: ${token}`);
  }

  // 防回归（P2 #1 / #4）：归档前须先完成「实际可见」核验（不得仅凭受控定位或 queued 跳过），且核验「会话最后一条消息」本身是带收尾标记的助手回复且标记后无新用户消息。
  for (const token of [
    '已完成「实际可见」核验',
    '不得仅凭受控定位或 `queued` 回执跳过回读核验提前归档',
    '会话最后一条消息是末尾非空行为纯文本 `【已收尾】` 的助手回复',
    '标记之后无新的用户消息',
    'archive_sessions',
  ]) {
    assert.ok(archiveClause.includes(token), `#1017 SC1 archive clause missing: ${token}`);
  }
  assert.doesNotMatch(archiveClause, /且最后一条助手消息/, '#1017 SC1 archive clause must check session last message, not last assistant message');
  assert.doesNotMatch(archiveClause, /或明确记录受控定位/, '#1017 SC1 archive clause must not allow locator-only archiving');
});

test('#1017 SC2：新请求至多建 1 本、旧本续问保父本关联零写入、结果未知只对账且不宣称自动恢复或值守', () => {
  const exec = sectionOf(nlmSkill, '3. 按档位执行研究、旧本续问与防重');
  const followup = sectionOf(exec, 'D. 指定旧本续问（`followup`）', 3);

  for (const token of [
    '同一 `creationKey` 不建第二本',
    '成功发起不证明导入成功，收到入队回执也不证明主对话已收到',
    '不自动补发、不抢锁、不重试未知写入、不删除原本',
    '原任务对账六态处理（新建、续问、断线、迟到、重复、停用）',
    '不得以人工对账宣称自动恢复或持续值守',
  ]) {
    assert.ok(exec.includes(token), `#1017 SC2 exec missing: ${token}`);
  }

  for (const token of [
    '继承原 `creationKey` 与已核 `notebook_id` 父本关联并记录新 `actionKey` 与 `parentKey`',
    '禁止丢失父本关联',
  ]) {
    assert.ok(followup.includes(token), `#1017 SC2 followup missing: ${token}`);
  }
});

test('#1017 SC3：不实施进度恢复程序（总单 D5）、不写恢复入口、重复归原记录与矛盾返回待核', () => {
  const exec = sectionOf(nlmSkill, '3. 按档位执行研究、旧本续问与防重');
  const delivery = sectionOf(nlmSkill, '4. 交付、受控定位与回传退出');

  // 总单 D5：不新增也不修改进度恢复程序及其测试，SKILL.md 不写恢复程序入口。
  assert.equal(existsSync(resolve(ROOT, 'skills/nlm/scripts/research-state.mjs')), false, 'research-state.mjs must not exist');
  assert.equal(existsSync(resolve(ROOT, 'skills/nlm/tests/research-state.test.mjs')), false, 'research-state.test.mjs must not exist');
  assert.doesNotMatch(nlmSkill, /research-state\.mjs/);
  assert.doesNotMatch(nlmSkill, /reduceResearchProgress/);
  assert.doesNotMatch(nlmSkill, /--state-file|state\.json/);

  for (const token of [
    '不启用额外进度恢复程序',
    '不写恢复入口',
    '归并到原记录，不新增任何外部动作',
    '矛盾回读一律返回「待核」',
    '绝不将待核写成已完成',
    '不覆写已交付结果，不新增外部动作',
  ]) {
    assert.ok(exec.includes(token), `#1017 SC3 exec missing: ${token}`);
  }

  for (const token of [
    '重复回执归并原记录',
    '返回「待核」',
    '绝不将待核写成已完成',
    '不覆写已交付结果，不新增外部动作',
  ]) {
    assert.ok(delivery.includes(token), `#1017 SC3 delivery missing: ${token}`);
  }
});

test('#1017 SC4：不实施失联定时和单次失联核对（总单 D5）、失联沿原入口查证、不得宣称持续发现失联与迟到停止', () => {
  const exec = sectionOf(nlmSkill, '3. 按档位执行研究、旧本续问与防重');

  // 总单 D5：不新增失联定时、单次核对信号或常驻值守调度入口。
  assert.doesNotMatch(nlmSkill, /cindy_scheduler|schedule_task|CronExpression|\bcron\b|loss-check|heartbeat-check/i);

  for (const token of [
    '不设失联定时或到点核对',
    '不实施单次失联核对、不新增定时或核对信号、不自动续建、不建常驻值守',
    '一次性人工查证不混入例行任务',
    '不得宣称持续发现失联',
    '失联与断线沿原入口查证',
    '沿原入口只读查证',
    '迟到回执与停止',
    '严禁把迟到首轮当次轮',
    '只记脱敏对账状态并保持停止',
  ]) {
    assert.ok(exec.includes(token), `#1017 SC4 exec missing: ${token}`);
  }
});

test('#1017 SC5：分支独立停用三零边界、停用后在途失联沿原入口核对与未选回退保护', () => {
  const entry = sectionOf(nlmSkill, '1. 入口边界、互斥与分支停用');

  for (const token of [
    '停用后若在途失联，仍只沿原入口按原任务归属与请求键只读核对原会话与原对象，不自动补发、不新建、不删除原本',
    '迟到回执先核归属、请求键、版本、任务轮次与撤回/停用状态',
    '回退时不混入原试点、不产生额外写入',
  ]) {
    assert.ok(entry.includes(token), `#1017 SC5 entry missing: ${token}`);
  }
});
