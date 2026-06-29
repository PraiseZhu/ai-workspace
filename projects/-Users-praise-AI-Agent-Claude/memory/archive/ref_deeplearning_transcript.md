---
name: DeepLearning.AI 课程转录获取方法
description: DeepLearning.AI 课程可通过侧边栏 URL 链式发现 + 并行 WebFetch 批量抓取 HTML 内嵌转录
type: reference
---

DeepLearning.AI 课程转录可通过 HTML 内嵌文本批量获取，无需登录。

**Why:** 2026-03-18/19 成功抓取 Agentic AI 31 集 + JAX LLM 7 集。关键发现：课程页面侧边栏包含所有课时链接，可链式发现全部 URL，然后用并行 WebFetch（6 课同时）批量抓取。

**How to apply:** 当用户需要获取 DeepLearning.AI 课程内容时：(1) 从课程首页侧边栏提取所有课时 URL (2) 并行 WebFetch 抓取（建议 6 并发）(3) 提取 HTML 中的转录文本 (4) 编译为 all-transcripts.md。完整 skill 见 `skills/deeplearning-transcript/SKILL.md`。
