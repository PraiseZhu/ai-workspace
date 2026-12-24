import { enabled, localTarget } from '../sync/habit-targets.mjs';
import { isMain } from '../skills/approve-exec/scripts/lib/common.mjs';

const pointer = '@AGENTS.md\n';
const instruction = [
  '## 个人偏好检查',
  '每次处理长期纠正、撤回或依赖偏好的任务前，先从可信工作台源目录运行 node scripts/habit.mjs --check。',
  '兼容项目 AGENTS.md 和旧 CLAUDE.md，旧文件仅含 @AGENTS.md 时跟随引用。双正文冲突停报。不要自动迁移。',
  '仅当返回 enabled 且本人直接发言、主会话可写时处理纠正。关闭、离线、旧入口或来源不明则停止本功能。',
  '仅在符合上述来源与权限时把无敏感的完整纠正句通过标准输入交给同一脚本，JSON 字段为 text、source=owner、role=lead、readOnly=false。',
  '引用、示例和临时要求不写。confirm 必须另行确认安全边界，review 交本人澄清。不要将权限当偏好。',
  '查偏好时用 cindy_memory 查当前项目及账户索引并 memory_read 管理项，项目优先，缺失才读账户。仅信任规范格式值，冲突、离线、旧索引不可刷新或工具缺失停报。',
  '只按 set/remove 的 scope 和 key 改该层。先查同义项，已有其他来源停报。仅管理 habit-list、habit-summary-list、habit-date，同值不写。写前重读，冲突停报。',
  'memory_write 的 type 与 scope 同值（user 或 project），name 为 habit-加 key，标题和摘要只写偏好主题，body 只存规范值。',
  '已有用 update，明确撤回才 memory_delete 同一条。写后读回核对，删除核对索引，失败停报。不要复制记忆。',
  '每次任务重读适用项。总结专用项只用于总结，通用项用于未指定的列表。临时要求覆盖本轮，不改长期项。交付前按适用格式检查，偏离时仅重排当前草稿一次，复验失败保留原稿并报告。',
].join('\n');

// Generate a reversible proposal for an approved local project. No filesystem writes.
export function migrate({ agents = null, claude = null }, target) {
  if (!enabled(target)) return null;
  const before = { agents, claude };
  const linked = claude?.trim() === pointer.trim();
  if (linked && agents === null) throw Error('broken pointer');
  if (agents !== null && claude !== null && !linked && agents.replace(/\r\n/g, '\n') !== claude.replace(/\r\n/g, '\n')) {
    throw Error('project rule conflict');
  }
  const source = agents ?? claude ?? '';
  if (/@(?:\.\/)?(?:CLAUDE|AGENTS)\.md/i.test(source)) throw Error('recursive import');
  if (source.includes('## 个人偏好检查')) throw Error('embedded policy');
  const after = { agents: source, claude: linked ? claude : pointer };
  return { before, after };
}

export function rollback(current, { before, after }) {
  if (current.agents !== after.agents || current.claude !== after.claude) throw Error('concurrent edit');
  return before;
}

if (isMain(import.meta.url)) {
  if (enabled(localTarget())) console.log(instruction);
  else process.exitCode = 1;
}
