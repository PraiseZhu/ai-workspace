---
name: AKB 管线翻译解耦决策
description: AKB 管线从 Fetch→Translate→Synthesize 重构为 Fetch→Synthesize→Translate（翻译解耦为独立用户便利层）
type: project
---

管线翻译从前置依赖解耦为独立用户便利层。

**Why:** 翻译日均 87 条无法追上 Collector 日均 210 条，积压 1,280 条且持续扩大。翻译失败（245 条）直接阻断知识入库。但知识库核心消费者是 LLM（Lily/Claude），能直接读英文。翻译唯一目的是让用户阅读中文版。

**How to apply:**
- Synthesizer 读 raw_path（英文原文）直接出英文笔记，22:00 启动 8h 窗口
- Translator 读 note_path（英文笔记 avg 2.3KB）做高精度中译，06:00 启动 2h 窗口
- 翻译失败不影响知识库任何功能（搜索/聊天/Wiki/概念图谱基于英文笔记工作）
- FTS 索引：英文笔记先入，翻译完成后用中文覆盖
- 计划文件: `~/.claude/plans/velvety-booping-adleman.md`，17 个文件 5 个 Phase
- 状态：计划已完成，等待用户批准执行（2026-04-13）
