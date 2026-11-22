# Compact / Recap Contract

> 来源: `rules/context-guard.md` — 按需加载，仅在 compaction 发生时读取。

## compact/recap 只保留

- 当前目标
- 当前状态（工作目录、分支、已修改文件）
- 下一步操作
- 关键文件列表
- 阻塞项

## compact/recap 禁止复述

- 完整工具调用链（Read/Edit/Write/Bash 序列）
- review capsule 全文
- Codex result 全文
- diff preview
- `Final Decision / codex-send-wait / Update(...)` 执行日志
- plan 文件完整正文（已持久化的内容不需要在 compact 中重复）

## compact 后行为约束

- compact 后**不得**把旧执行日志当作待继续任务
- compact 后的首个回复应基于 compact 摘要中的"下一步"，而非重跑已完成的操作
- compact 后的首个回复和之后的旁白照常用简体中文，结论先行（压缩摘要是英文也一样）
- 如果 compact 摘要中包含 review verdict，该 verdict 是**最终状态**，不是"待继续执行的 review 流程"