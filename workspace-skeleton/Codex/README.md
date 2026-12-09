# Codex 工作区

本目录是 `~/AI-Agent/Codex/`，与 `~/AI-Agent/Claude/` 为**平级工作区**（2026-09-05 决定，详见 `AGENTS.md` 与 `references/2026-09-05-dual-workspace-roles.md`）。

## 工作区定位

- Codex 与 Claude 均可独立完成规划、实现、测试、审查与验收；具体角色由当前任务授权与目标仓门禁决定，不再默认「Codex 只做计划与验收控制面」。
- 业务项目源码唯一根仍在 `~/AI-Agent/Claude/projects/Project <Name>/`；本目录不建立 `Codex/projects/`，也不复制业务仓。
- 完整规则与安全边界见同目录 [`AGENTS.md`](./AGENTS.md)，共用工作规则入口见 `~/.claude/CLAUDE.md`。

## 目录约定

- `plans/`：项目计划、执行方案、路线图（`YYYY-MM-DD-topic.md`）。
- `reviews/`：代码审查、方案审查、PR 反馈、验收记录。
- `references/`：长期有效的规范、决策记录（ADR）与背景资料。
- `history/`：会话交接单（`history/handoffs/`）与历史上下文（只读留存）。
- `templates/`：审阅、规划与决策记录模板。
- `ai-infra/`：AI 基建控制面脚本与脱敏清单（不含密钥与运行库）。
- `plugins/`：Codex 草稿插件源目录（默认不 live 启用）。
- `archive/`：已完成或已替代的治理归档。

## 使用原则

- 根目录只作索引与规则入口，不堆放临时材料；临时文件放目标仓 `_tmp/`。
- `workday-sod` / `workday-eod` 已退役；普通「开工」「收工」只按当前任务恢复上下文或总结，不自动扫描或提交全项目。
- 密钥、raw `.jsonl`、运行数据库和会话正文严禁写入本目录。
