---
name: history 路径必须用绝对路径
description: 写 ~/.claude/history/ 下的文件时必须用完整绝对路径，禁止相对路径 history/，防止 CWD=~ 时文件落到 ~/history/
type: feedback
---

写入 checkpoint、daily、digest、context-digest 等 history 文件时，**必须使用 `/Users/praise/.claude/history/` 绝对路径**，禁止使用 `history/...` 相对路径。

**Why:** 2026-04-08 和 04-11 的 EOD/checkpoint 流程中，Claude 在 CWD=/Users/praise/ 下用了相对路径 `history/checkpoints/...`，导致 5 个 checkpoint + 2 个 daily + 1 个 digest 写到了 `~/history/`（错误位置），而非 `~/.claude/history/`（正确位置）。涉及 20 个会话。

**How to apply:** 所有 Write/Bash 涉及 history 目录的操作，file_path 必须以 `/Users/praise/.claude/history/` 开头。compaction 后也不能简化路径。特别注意 EOD、checkpoint、context-guard 流程中的路径。
