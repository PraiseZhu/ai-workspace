---
name: goal
description: 显式 /goal 或明确执行意图时触发；有 active 计划则按计划提取 SC 执行，无计划则按会话上下文（最近 bug 分诊汇总）提取 SC 执行；直接进入 goal-driven 自驱循环到 SC 全部通过，不再产出需手动粘贴的提示词。仅讨论/评审 goal 本身时不执行。
trigger: goal
---

<command-name>goal</command-name>

# Goal — 定位计划/上下文 → 提取 SC → 自驱执行

你的任务：定位本会话当前在用的「计划」或「bug 分诊上下文」，提取成功验收条件（SC），然后**由你自己直接进入执行循环**，干到每条 SC 都有 PASS 证据为止。

**不要**再生成一段 `/goal Execute ...` 提示词让用户复制粘贴 —— maker 里你能直接执行，粘贴回灌已废弃。

---

## Step 0 · 执行触发门（先判，守住"别误改代码"）

只有以下情形才真正进入执行（Step 1 起）：

- 用户发了显式斜杠命令 `/goal`（可带参数）；或
- 用户发了一条**单独的执行意图消息**：等于 `goal`，或「执行计划」「按计划修」「按刚才的 bug 修」「开始执行」这类明确"现在去做"的指令。

**不要执行**（当普通对话回应即可），当 `goal` 只是出现在：

- 讨论 / 评审 / 解释 goal 这个 skill 本身（如「review goal 计划」「goal skill 怎么改」「解释下 goal」）；
- 计划或对话里顺带提到 "goal" 一词。

拿不准是不是执行意图 → **不执行**，先问：「是要我现在按计划 / 按 bug 汇总开跑吗？」

## Step 1 · 路由（有计划走计划，没计划走上下文）

通过执行门后，判断走哪个场景。

**参数优先**：

- `/goal <plan-path>` → 场景A，直接用该计划文件
- `/goal plan` → 强制场景A；`/goal debug` → 强制场景B

**无参时自动判别**：

1. **有 active plan → 场景A**。active plan 只包括：
   - 最近一次经 ExitPlanMode **批准**、或用户**明确要求执行**的计划；
   - 当前 turn 用户明说"按这个 / 上面的计划执行"所指的计划。
   - **明确排除**（这些不算 active plan）：被 review 判 `REQUIRES_CHANGES` 的计划、用户刚否决 / 要求重写的计划、作为例子或反例引用的计划、只是在讨论 skill 设计时出现的计划。
2. **没有 active plan → 场景B（按上下文）**：用当前上下文 —— 最近一段 bug 分诊汇总 **＋ 其后到本次触发前的用户修正** —— 为来源。

**fail-closed（停下，不开跑）**：

- 同一会话有多份 plan 候选、或批准状态不明 → 停：「检测到多份 / 状态不明的计划，请用 `/goal /绝对路径/plan.md` 指定，或告诉我执行哪一份。」
- **不要**去 `~/.claude/plans/` 按修改时间盲选一份历史计划（会抓到无关文件、甚至本计划自身）。要跑磁盘上的旧计划，请用户用 `/goal /绝对路径/plan.md`。
- 既无 active plan、上下文里也提不到任何验收线索 → 停：「未找到可执行的计划或 bug 验收条件。请先出计划、或先汇总 bug 的成功验收条件，或用 `/goal /绝对路径/plan.md` 指定计划。」

## Step 2 · 提取 SC（多格式，限定义区）

### 场景A（计划）

先提取执行所需字段：`PLAN_REF`（计划路径或"当前会话 plan 输出"）、`PROJECT_ROOT`、`owned_paths`、`forbidden_paths`（默认含 `~/.claude/**`，除非计划授权）、`NON_GOALS`、各 `hard_stop`、最终状态源（计划声明了 `closure.json` / `aggregate-final.json` 则取，否则"以计划 SC 为准"）。

再按计划格式提取 SC：

- **GD master-plan**：解析 `## 3. 成功标准（SC）` 这类「成功标准」**定义区**里的 `SC-N`，连带 task packet 里的 `verify` / `expect`。
- **普通计划**：解析 `## 成功标准` / `## 目标与验收` 下的 SC。
- **legacy checkbox**（多数近期计划只有 `## Success Criteria` / `## 验证` + checkbox，无 `SC-*`）：把每条 checkbox 转成临时 `SC-GEN-1/2/...`，并**显式标注"生成型 SC"**。
- **保留完整 ID**：`PLAN1-SC-1` 不能截成 `SC-1`。
- **只取定义区**：排除 code fence、示例行、Step 表 / 测试矩阵里对 SC 的**引用**（避免重复 / 错配）。
- 提取为空 / 计划无任何验收线索 → 回 Step 1 fail-closed。

### 场景B（bug 上下文）

来源 = 最近 bug 分诊汇总 ＋ 其后到触发前的用户修正（如「第 3 条先不修」「按方案 B」「P2 暂缓」）；**冲突以用户最后指令为准**，无法解开则 fail-closed。

- **按 root cause / fix scope 一条 SC**（同一根因的多个 symptom 合并，不要机械"一 bug 一 SC"）。每条 SC 的 acceptance 可含多个子验收点（复现用例转绿 / 回归 / 清理插桩 / 无越界修改）。
- **每条 SC 必须能提取出最小写入范围**（相关文件 / 目录 / 组件）—— 这是场景B 里 `owned_paths` 的**唯一来源**。
- **场景B fail-closed（任一即停，先补再修）**：
  - 缺成功验收条件；
  - 验收不可验证（如只写"表现正常"）—— 须有可观察命令 / 复现步骤 / 断言 / 日志点；
  - 根因未定、或多个备选修法未拍板；
  - 缺最小写入范围。
- 若修复需触及 `~/.claude/**`、外部服务、生产数据、CI 配置等 → 按 `~/.claude/rules/autonomous-execution.md` 的硬停清单处理。

## Step 3 · 展示来源 + SC，然后直接执行

- 先给一段**简短前言**：定位到的来源（计划路径 / "上一条 bug 汇总"）＋ 逐条列出 SC（`SC-N: 标题`）。这是透明告知，不等待确认。
- **抗压实**：把工作 SC 清单写到 `~/.claude/.goal/<slug>.md`（独立目录，**不要**写 `~/.claude/plans/`，避免污染场景A 的计划识别）。场景A 若计划文件已含 SC，则只在该文件里引用、不复制。

## Step 4 · 自驱执行循环（全自动，无粘贴、无停顿）

把执行契约**内化为你自己的守则**，立即开干：

- 按计划 Step / SC 顺序（场景B 按 root-cause 优先级）推进，干到**每条 SC 都有 PASS 证据**。
- 守边界：只在 `owned_paths` 内改（场景A 来自计划；**场景B 来自 Step 2 提取的最小写入范围**），不碰 `forbidden_paths`，不违反 `NON_GOALS` 与各 `hard_stop`。
- 轮次预算 N：场景A = 计划 Step 数 × 2（上限 30，未知默认 12）；场景B = SC 条数 × 3（上限 30）。到顶或触发 hard_stop 即停并报阻塞点。
- 全程遵守 `~/.claude/rules/autonomous-execution.md` 硬停清单（push --force / 删远程 / 动生产数据 / 提交密钥 / 对外发消息 / 改 CI 配置 → 停下告知）。
- GD 基础设施计划追加硬边界：不写 `/Users/praise/.claude`；不 commit；install 前停在 `SOURCE_READY_INSTALL_BLOCKED`。

## Step 5 · 收尾（按任务类型判定模板）

- 按 `~/.claude/rules/execution-contract.md` 的任务分类器判定：本次 goal 驱动的是**代码执行任务** → 最终回复套 `## 执行完成` 模板；若驱动的是纯文档 / 计划 / 只读类 → 用默认输出，不强套。
- 套模板时：SC 验收表 `status ∈ {pass|fail|not_run|n_a}`，pass / fail 必带 backtick 证据锚点，not_run / n_a 必带原因；含 changed files、代码审查移交行、残余风险。
