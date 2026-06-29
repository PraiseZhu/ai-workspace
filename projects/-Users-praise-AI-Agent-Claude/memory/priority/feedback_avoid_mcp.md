---
name: 能不用 MCP 就不用
description: 优先用 CLI/SQL/直接文件操作，避免封装 MCP 工具
type: feedback
---

能不用 MCP 就不用 MCP，优先用现有 CLI 工具、SQL 查询、直接文件操作。

**Why:** MCP 是额外的封装层，增加维护成本。已有 CLI（如 obsidian CLI）和 SQL 能解决的事不需要再包一层 MCP。

**How to apply:** 新功能需要查询/操作时，先检查有无现成 CLI 或直接方式，只在确实没有替代方案时才考虑 MCP。
