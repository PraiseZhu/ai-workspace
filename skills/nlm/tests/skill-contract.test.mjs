import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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

function sectionOf(doc, heading) {
  const escaped = heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`^## ${escaped}[\\s\\S]*?(?=^## |(?![\\s\\S]))`, 'm').exec(doc);
  assert.ok(match, `missing section: ## ${heading}`);
  return match[0];
}

test('frontmatter 有效且说明长度在 300 字以内，不含硬编码真实设备或用户路径', () => {
  for (const [label, doc] of [
    ['skills/nlm/SKILL.md', nlmSkill],
    ['skills/deep-research/SKILL.md', deepResearchSkill],
  ]) {
    const fm = frontmatterOf(doc);
    assert.match(fm, /^name:\s+\S+/m, `${label}: missing name`);
    const descMatch = /^description:\s*(?:>-?\r?\n([\s\S]*?)|(.+))$/m.exec(fm);
    assert.ok(descMatch, `${label}: missing description`);
    const desc = (descMatch[1] ?? descMatch[2]).trim().replace(/\s+/g, ' ');
    assert.ok(desc.length > 0 && desc.length <= 300, `${label}: description length ${desc.length} > 300`);
    assert.doesNotMatch(doc, /\/(?:Users|home)\/[A-Za-z0-9_.-]+\//, `${label}: machine-specific home path`);
    assert.doesNotMatch(doc, /\b[0-9a-f]{64}\b/, `${label}: raw 64-hex deviceId literal`);
    assert.doesNotMatch(doc, /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i, `${label}: raw UUID literal`);
  }
});

test('SC1：已授权公开专项预检、送题前五项实核、换源重核与独立复核底线', () => {
  const entry = sectionOf(nlmSkill, '1. 入口边界、互斥与分支停用');
  const preflight = sectionOf(nlmSkill, '2. 预检、实核与选执行宿主');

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
});

test('SC2：新请求至多建 1 本、指定旧本续问零写入、结果未知只对账且不宣称自动恢复或值守', () => {
  const exec = sectionOf(nlmSkill, '3. 按档位执行研究、旧本续问与防重');

  for (const token of [
    '至多建 1 本',
    '建本、搜索、导入均为 0',
    '指定旧本续问',
    '旧本过期、不存在或无权访问时立即停止',
    '补资料须由发起方另提新请求',
    '结果未知只对账、不重复写入',
    '不启用额外进度恢复程序',
    '不设失联定时或到点核对',
    '不得以人工对账宣称自动恢复或持续值守',
    '严禁把旧轮结果、空报告、自查输出或排队/进行中状态',
  ]) {
    assert.ok(exec.includes(token), `SC2 exec missing: ${token}`);
  }
  // 总单 D5：本单与下游恢复单均不引入 research-state.mjs 入口。
  assert.doesNotMatch(nlmSkill, /research-state\.mjs/);
});

test('SC3：三档（fast/deep/max）与旧本续问链路、降级边界、原文核实与报告六要素', () => {
  const exec = sectionOf(nlmSkill, '3. 按档位执行研究、旧本续问与防重');
  const delivery = sectionOf(nlmSkill, '4. 交付、受控定位与回传退出');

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
