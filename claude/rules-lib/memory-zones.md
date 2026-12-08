# Memory 历史文件分区说明（已冻结，只读参考）

> **现行规则（2026-11-01 用户定）**：所有跨会话记忆统一写入 **Cindy 记忆（`cindy_memory` MCP）**，详见 `~/.claude/rules/memory-channel.md` 与 `rules-lib/env-pitfalls.md`。`workday-sod` / `workday-eod` 均已删除。

## 历史目录（只读，不再写入或归档）

旧本地文件记忆目录 `~/.claude/projects/*/memory/`（曾按 `priority/`、`workspace/`、`manual/`、`archive/` 分区）仅保留为历史只读参考：

- **禁止**再向 `~/.claude/projects/*/memory/` 新建、修改或执行 SOD/EOD 归档。
- 需要跨会话保存的新事实、纠正或项目决策，统一通过 `cindy_memory` 的 `memory_write` 写入。
