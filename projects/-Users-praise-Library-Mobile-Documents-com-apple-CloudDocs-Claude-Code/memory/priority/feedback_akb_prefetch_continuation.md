---
name: 续接会话也必须重新预读AKB
description: 续接会话(continuation)必须重新执行akb-prefetch.sh，不可复用上一轮token
type: feedback
---

续接会话（continuation/compaction后续接）也必须重新执行 `akb-prefetch.sh`，不可复用上一轮会话的 gate token。

**Why:** 2026-04-14 workflow 续接会话中跳过了预读，直接复用了上一轮 token（11:19 创建）。续接会话的上下文已被压缩，之前预读获取的知识上下文已丢失，等于没读。

**How to apply:**
1. 续接会话开始时，context-guard 的 `rm -f ~/.claude/.akb-gate-token` 必须执行（即使 token 已存在）
2. Pre-flight 声明中 `AKB预读` 字段必须标注实际执行证据（脚本输出摘要），不可仅写"已完成"
3. 如果是纯收尾/验证类任务（无新编码），`AKB预读` 可标注 `不涉及(非编码任务)` 但必须显式声明理由
