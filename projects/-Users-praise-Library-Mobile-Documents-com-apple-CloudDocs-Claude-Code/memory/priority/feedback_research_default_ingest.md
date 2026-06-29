---
type: feedback
created: 2026-04-18
trigger_session: 2026-04-18 NotebookLM 个人号 Dario Amodei 评估
---

# 深度研究/评估 — 默认自动入库

## 用户原话

> 评估 会自动入库

## 规则

任何走「深度研究」skill（包括触发词 `评估`、`评估一下`、`深度研究`、`生成报告`、`做个研究`、`deep research`、`research report`）的任务，**默认执行 AKB 入库步骤**（Step 8 + Step 8.5 验证）。

仅当用户在请求时明确说以下任一表述时才跳过入库：
- 「不入库」
- 「先看看」
- 「别存」
- 「不要存知识库」

## 不要做的事

- ❌ 不要在报告生成后问"要不要入库"
- ❌ 不要在 Step 9 输出"如需将报告收录到 AKB 知识库，回复「入库」即可"
- ❌ 不要把"评估"当模糊词去 AskQuestion 二次确认意图

## 已修改的 skill

`~/.claude/skills/深度研究/SKILL.md`：
- frontmatter description 增加触发词「评估、评估一下」+ 「**默认自动入库**」
- Step 1：移除 AskQuestion 二次确认；入库默认从「否」改为「是」
- Step 8：从「可选 — 需用户确认」改为「默认执行」
- Step 9：默认模板从「未入库」改为「已入库」
- 注意事项：从「入库是可选操作」改为「入库是默认操作」
