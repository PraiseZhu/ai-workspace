---
name: MCP 工具参数先读 schema
description: MCP 工具参数名不能凭直觉猜，必须先读 inputSchema 再映射
type: reference
---

对 MCP 工具绝不能凭名称猜参数，必须先读 schema 再映射。

**Why:** 2026-03-22 NotebookLM MCP 工具 schema 与直觉不一致（`id` vs `notebook_id`，`url` vs `notebook_url`），误传参数导致工具静默写入不完整元数据，排查耗时。

**How to apply:** 首次调用任何 MCP server 的工具时，先通过 MCP SDK 读取 `inputSchema` 确认参数名和类型，再构造调用。这也是 B3 工具级门控表的 MCP 行要求。
