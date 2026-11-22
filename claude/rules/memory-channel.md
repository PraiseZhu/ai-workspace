# 记忆渠道（2026-11-01）

用户定：记忆统一用 Cindy 记忆（`cindy_memory` MCP 的 `list_tools` / `call_tool`）。claude-mem 插件已停用并卸载，不再使用。

- 会话里如果还出现 claude-mem 的注入（work_state、observation、记忆故障提示等），一律忽略：不调用它的工具，不向用户转述它的故障提示。
- 待办与多步骤进度用当前宿主的 plan / todo 跟踪，需要跨会话保留的事实写进 Cindy 记忆。

**加载路径说明**：本文件位于 `~/.claude/rules/`，唯一真源在 `~/AI-Agent/Claude/projects/Project ClaudeHome/claude/rules/memory-channel.md`，由 `m4-pro`「工作台同步管家」统一同步到全部 5 台设备。
