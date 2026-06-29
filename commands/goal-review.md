---
name: goal-review
description: 从当前会话最近的 review 反馈中提取 findings，生成 /goal 修正提示词
trigger: goal review
---

<command-name>goal-review</command-name>

# Goal Review Fix — Review 修正提示词生成器

你的任务是从当前会话中**最近的 review 反馈**中提取 P1/P2 findings，结合原计划，填充为标准化的 `/goal` 修正提示词，输出给用户直接使用。

## 执行步骤

### 1. 定位最近的 review 反馈

按优先级查找：
1. **当前会话上下文**中最近的 review 输出（含 `REVIEW_DECISION` / `REV_VERDICT` / `GD_REVIEW_DECISION`）
2. **当前会话上下文**中 Codex cross-review 返回的 findings
3. **Project GD `reports/` 目录**中最近的 review 报告

同时定位关联的**原计划**（review 通常引用其 PLAN_REF）。

如果找不到 review 反馈，停止并告知用户：「未找到当前会话中的 review 反馈。请先跑 review 或提供 review 报告路径。」

### 2. 从 review 中提取字段

| 模板变量 | 来源 |
|---------|------|
| `<REVIEW_REF>` | review 报告路径，或「本窗口最新 review 反馈」 |
| `<PLAN_REF>` | review 关联的原计划路径 |
| `<PROJECT_ROOT>` | 计划所在项目根目录 |
| `<N>` | P1 finding 数 × 3 + P2 finding 数 × 2（留修复余量），上限 20 |
| P1 findings | 逐条提取：Finding ID / 描述 / required_fix / verify 方法 |
| P2 findings | 逐条提取：Finding ID / 描述 / required_fix / verify 方法 |
| P3 findings | 仅记录 ID 和描述（不修，记为 residual risk） |
| 边界 | 从原计划继承：NON_GOALS / owned_paths / forbidden_paths / hard_stop |

### 3. 填充模板并输出

````
/goal Fix <PLAN_REF> review feedback until all P1/P2 findings from <REVIEW_REF> are resolved and verified: each listed finding has a concrete fix, its verify command/path/assertion is rerun with evidence shown in this transcript, unrelated scope is unchanged, and final output maps Finding → Fix → Verify, lists changed files and residual risks, and states whether the work is ready for re-review. Stop after <N> turns or any hard_stop, degraded review, timeout, schema failure, or forbidden path risk and report blockers.

执行上下文：
- 权威根目录：<PROJECT_ROOT>
- 权威计划：<PLAN_REF>
- 权威 review：<REVIEW_REF>
- 修复规则：只停 P1/P2 阻断项；P3 只记录 residual risk，除非用户/PM明确要求修。
- 允许修改：<ALLOWED_WRITE_SCOPE；例如"当前 project worktree 内与 P1/P2 findings 直接相关的脚本、fixture、报告/门禁验证文件">
- 硬边界：沿用 plan 的 NON_GOALS、owned_paths、forbidden_paths、hard_stop；不 commit；不 install；不写 live runtime。
- 验收：每条 finding 必须有 required_fix 对应改动和 verify 证据；不能用"已修复/看起来通过"代替证据。
- 输出要求：Finding → Fix → Verify 表；changed files；残余风险；是否可重新 `/gd review`。

待修复 Findings（P1: M 条, P2: N 条）：

P1（必须修复）：
<逐条列出 Finding ID: 描述 → required_fix → verify>

P2（应当修复）：
<逐条列出 Finding ID: 描述 → required_fix → verify>

P3（记录为残余风险）：
<逐条列出 Finding ID: 描述>
````

### 默认值与条件规则

- `<N>` 默认 8
- 若属于 Project GD review-chain，允许修改设为：
  Project GD 当前 worktree 内与 P1/P2 findings 直接相关的脚本、fixture、报告/门禁验证文件
  （除非有更窄的 owned_paths 列表可用）
- 若属于 Project GD review-chain，追加硬边界：
  不写 /Users/praise/.claude; 不 install; 不 commit; 不改 AKB2 或 src/toolbox/vault; 不把 placeholder、Claude self-review、degraded、timeout、failed_to_run 当 APPROVED; 最终状态只读 aggregate-final.json, 不用 aggregate.json

### 4. 输出后行为

- 输出提示词后**停止**，不自动执行
- 告知用户：「已生成 /goal 修正提示词，覆盖 M 条 P1 + N 条 P2。复制后执行即可。」
- 如 review 中有 findings 缺少明确的 verify 方法，在提示词下方标注「⚠ 以下 finding 缺少 verify 命令，需补充：...」
