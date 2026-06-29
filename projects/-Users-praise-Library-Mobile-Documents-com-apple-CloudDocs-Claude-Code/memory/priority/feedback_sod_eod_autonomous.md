---
name: 开工收工全自动执行
description: workday-sod 和 workday-eod 流程全自动执行，不向用户弹确认或要求决策
type: feedback
---

开工（SOD）和收工（EOD）流程必须全自动执行，跳过所有中间确认和决策提示。

**Why:** 用户认为这些是例行流程，反复弹确认打断了工作节奏，没有决策价值。

**How to apply:**
- 调用 workday-sod / workday-eod skill 时，自主完成所有步骤
- 不使用 AskUserQuestion 询问"是否执行"、"选择哪个选项"等
- 如果 skill 流程中有分支选项，选最合理的默认值直接执行
- 只在遇到真正的异常（如文件缺失、严重冲突）时才报告
- 执行完毕后简要汇报结果即可
