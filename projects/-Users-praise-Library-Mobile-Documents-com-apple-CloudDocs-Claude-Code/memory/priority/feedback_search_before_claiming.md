---
name: 不确定就搜，不搜就不要下结论
description: 对"有没有X工具/CLI"类问题，必须先搜GitHub再回答，绝不可凭记忆断言"没有"
type: feedback
created: 2026-04-15
---

对"有没有现成的 X"类问题，**必须先搜再答**，绝不可凭训练数据断言"没有"。

**Why:** 用户问有没有 Twitter CLI，我没搜就说"没有，只能爬虫"，导致用户花 25 刀买了 X API key，实际 GitHub 上有开源 CLI。这是真金白银的损失。

**How to apply:**
- 任何"有没有 X"类问题 → 先 `gh search repos`/`gh search code` + WebSearch
- 搜完无结果才能说"没找到"，且要说明搜了哪些关键词
- 不确定的事绝不说成确定的 — 宁可说"我不确定，帮你搜一下"
- 这条与 CLAUDE.md development-workflow 第 0 步（研究与重用）对齐
