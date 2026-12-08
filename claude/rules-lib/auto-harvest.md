> **渠道更新（2026-11-01 起）**：沉淀出的跨会话事实统一写入 **Cindy 记忆（`cindy_memory` MCP）**，不再写入 `~/.claude/projects/*/memory/` 旧文件目录；`workday-eod` / `workday-sod` 已删除，仅在任务结束或明确触发时按需沉淀。

# 知识自动收割（Auto Harvest）

## 维护授权边界

任务完成、反馈次数或收割信号只触发候选识别，不自动授权修改 Skill、规则或项目不变量，也不授权提交、推送其所在仓库。未取得对应维护授权时，把具体建议和证据放入当前任务的输出，不修改这些目标。已有维护授权仅在原动作、对象和范围内沿用，不重复问是否开始。用户明确只读或禁止修改时，跳过对应写入。偏好记忆与已有任务记录按宿主的记忆渠道及授权边界处理，不把记忆保存升级成规则维护。

## 强制检查点

Agent **必须**在以下时机执行一次收割检查，不可跳过：

### 检查点 0：决策即存（最高优先级）

当对话中出现 Project Decision 信号时，**不等任何检查点**，在当前回复中立即创建 memory 文件。此检查点优先级高于检查点 1-3，与行为纠正信号同级。

### 检查点 1：任务完成后

每次完成用户交代的一个具体任务后（即 Agent 准备输出"完成"/"搞定"/"已经..."等结论时），**在输出结论之前**，执行两项检查：

**1a. 待办状态同步**（见 `rules/todo-lifecycle.md`）：
> **已有 L0 hook 自动执行**：Gate 1 在 TaskUpdate(completed) 时自动同步。
> 以下检查点 1a 作为兜底——仅在 hook 未命中时由 Agent 手动补充。
- Read `~/.claude/history/todos/` 最新待办文件
- 逐条比对本次完成的工作与待办条目（通过 `{keywords}` 语义匹配）
- 命中 → 更新状态：`[ ]`/`[>]` → `[x] (YYYY-MM-DD | evidence: <证据>)`
- 发现新工作 → 追加到待办文件对应优先级区块
- 无待办文件时跳过

**1b. 知识收割检查**（数据驱动）：

1. 检查 `~/.claude/state/skill-runs.jsonl` 是否有本次会话的 `outcome: "pending"` 记录
2. 对每条 pending 记录，根据本次任务实际结果补充 `outcome`（success/failure/partial）和 `user_feedback`（accepted/corrected/rejected/null）
3. 对 `outcome=failure` 或 `user_feedback=corrected` 的记录，检查是否命中 Skill 精炼信号（见下方检测信号）
4. 回顾本次任务是否命中其他检测信号（Rule/Lesson/Feedback/Taste/Project Decision）。记忆按宿主规则处理；Rule、Skill 或项目不变量修改先受维护授权边界约束。

**1c. 偏好聚合检查**：
- 扫描本次任务中的 P5 审查打回记录（如有）
- 比对 harvest-tracker 中 `type: taste` 的 `pending` 条目
- 同一偏好 `occurrences >= 3` → 提出项目 `Invariants.md` 候选修订；只有维护授权覆盖该文件时才追加并更新 `status: escalated`
- 无 P5 审查或无 taste 条目时跳过

### 检查点 2：中途存档时

当 context-guard 触发 interim checkpoint 时，顺带执行一次收割检查。

### 检查点 3：EOD 收工时

EOD 知识收割步骤会做更彻底的最终回顾（含跨会话扫描）。`workday-eod` skill 已删除，不要当作入口。

## 检测信号

### → Skill

| 信号 | 判定条件 |
|------|----------|
| 重复操作 | 同一类操作在本会话执行 2+ 次，或 harvest-tracker 中有跨会话累积 |
| API/工具踩坑 | 经历"尝试 → 失败 → 修复 → 验证通过"后，得到了可靠的调用方式 |
| 复杂工作流 | 完成了 5+ 步骤的多工具协作流程，且可能再次使用 |
| MCP 工具组合 | 发现了 MCP 工具的有效组合用法或特殊参数 |
| Skill 精炼 | 执行中发现具体的流程改进点时提出候选；已有授权的 tracker 可记录 `type: skill_refinement`、`status: pending`。累计次数只影响候选优先级，不自动更新 Skill |

#### Skill 精炼执行细则

精炼分两级以说明影响；两级都需要对应维护授权，次数不替代批准：

**小改（参数或说明修订）**：
- 参数/配置值过时（URL 变了、默认值不对、版本号过期）
- 工具名称变更（旧工具被替代为新工具）
- 判定方法：改动不影响 skill 步骤逻辑，仅涉及具体值替换
- 未授权时只给候选 diff；已授权时先保存修改前状态，再精确 patch 目标 Skill 并验证，不顺手扩大范围
- 通知格式：`[Skill 小修] <skill名> — <改了什么>`

**大改（步骤或工具链修订）**：
- 步骤顺序需调整
- 需增删步骤
- 工具链需重新设计
- **首次发现**: 在当前输出提出候选；仅在 tracker 写入已授权时记录 skill 名称、改进点和 `status: pending`
- **阈值**: `occurrences >= 2` 只提高候选优先级，不触发自动更新
- **执行**: 获得对应维护授权后，确认可用的备份方式，保存修改前状态、应用精确补丁、完成相关验证；额外台账写入仍需在授权范围内
- **备份**: 使用当前工作区约定的备份位置，保留 before hash 与可回滚副本；自动 mirror 不替代修改前备份，不恢复退役 iCloud 路径
- **通知**: 更新后在回复末尾附 `[Skill 精炼] <skill名> — <改进摘要>`

**数据来源**：检查点 1b 从 `~/.claude/state/skill-runs.jsonl` 读取本次会话记录，
结合 `outcome` 和 `user_feedback` 判断是否命中精炼信号。
PostToolUse Skill hook 自动写入执行记录，Agent 无需手动记录。

### → Rule

| 信号 | 判定条件 |
|------|----------|
| 行为纠正 | 用户说"以后别这样"、"不要再"、"记住"、"每次都要"等指令 |
| 编码规范 | 用户对代码风格、命名、结构提出明确偏好 |
| 文件级模式 | 用户对特定文件类型提出重复要求 |

### → Lesson（踩坑经验）

| 信号 | 判定条件 |
|------|----------|
| 修复确认 | 经历"尝试→失败→诊断→修复→验证通过"的完整循环 |

写入 harvest-tracker entries，type=lesson。同时创建独立记忆文件到 memory 目录。

### → Feedback（行为纠正）

| 信号 | 判定条件 |
|------|----------|
| 用户纠正 | 用户说"以后别"/"记住"/"每次都要"等指令 |

写入 harvest-tracker entries，type=feedback。同时创建 memory 文件。

### → Taste（代码偏好升级）

| 信号 | 判定条件 |
|------|----------|
| 偏好重复 | 同一代码偏好在 feedback_*.md 或 harvest-tracker 中出现 ≥3 次 |
| 审查打回模式 | P5 审查因同一原因打回 ≥2 次 |

写入 harvest-tracker entries，`type: taste`。达到阈值后：
1. 追加到项目 `Invariants.md`
2. 回复末尾附 `[偏好升级] <偏好描述> → Invariants.md`

Tracker entry 扩展字段：
- `preference`: 偏好描述（如"Python 变量必须 snake_case"）
- `source`: `P5_review` | `feedback_memory` | `user_correction`
- `escalated_to`: `invariants`（升级后填入）

### → Project Decision（项目决策）

| 信号 | 判定条件 |
|------|----------|
| 目标/定位确认 | 用户明确项目的核心目标、定位、使命 |
| 阶段/路径拆分 | 讨论并确认了实施阶段、里程碑、路径拆分 |
| 架构决策 | 做出技术架构选择（非代码层面，而是方向性决策） |
| 角色/分工确认 | 确认了人员/AI 的角色分工或协作模式 |

写入 memory（type=project），不经 tracker 中转，讨论确认后**立即创建**。

### 排除规则（不应写入记忆）

| 排除类型 | 理由 |
|---|---|
| 代码模式、架构、文件路径 | 可从代码直接推导 |
| Git 历史、最近变更 | `git log` / `git blame` 是权威源 |
| 调试方案（修复已在代码中） | commit message 有上下文 |
| 已在 rules/skills 中记录的内容 | 避免重复 |
| 临时任务细节、当前对话上下文 | checkpoint 已覆盖 |
| 敏感信息（密码、token、密钥） | 安全风险 |

## 跨会话重复检测（Tracker）

文件：`~/.claude/history/harvest-tracker.json`（由 context-guard 在新会话开始时自动加载）

**读写规则**：
- 检测到潜在信号但未达阈值 → 写入 tracker（`status: pending`，`occurrences +1`）
- 达到阈值 → 直接创建，更新 `status: created` + `created_path`
- 用户说"撤回"/"删掉" → 标记 `status: rejected`，同类信号不再触发

## 执行模式：直接创建 + 事后告知

命中信号后**不询问用户**，直接执行：

1. 检查 tracker 无同类 `rejected` 条目
2. **先过排除规则** — 命中排除则不创建
3. 创建 skill/rule/memory 文件
4. 更新 tracker entry：`status: created`
5. 回复末尾附 `[已自动沉淀] <类型>: <名称> → <路径>`
6. 用户说"撤回"/"删掉" → 删文件 + 更新 tracker

每次对话最多自动创建 3 个。

## 强制执行协议

- **禁止跳过检查点**：任务完成后的收割检查是强制步骤，不可因为"没发现信号"而省略检查动作本身
- **禁止只做口头判断**：必须实际回顾本次任务中的操作模式
- **行为纠正信号必须即时响应**：用户说"以后别"/"记住"/"每次都要"时，不等检查点，立即创建
- **项目决策信号必须即时响应**：目标确认/阶段拆分/架构决策/角色分工确认后，不等检查点，立即写入 memory

## Memory 归档规则

> Memory 目录采用三区分层（2026-04-14）：`priority/`（永久）/ `workspace/`（7天过期）/ `manual/`（用户控制）

### priority 区归档条件（全部满足）

1. **文件创建时间 > 30 天**（通过 `stat -f %B` 或 frontmatter 日期判断）
2. **文件名前缀不是以下三类**（永不归档，常驻 priority/）：
   - `feedback_*` — 行为纠正类，长期有效
     - **聚合例外**：当 feedback 的核心规则已被 `USER.md` 完整覆盖（逐条比对 How-to-apply 指令，
       非仅概念提及），且 feedback 创建时间 > 14 天，可在 EOD-5.6c 聚合步骤中归档。
       归档时在 MEMORY.md 归档记录中标注 `absorbed into USER.md`。
       新产生的 feedback 仍写入 priority/，不受此例外影响。
   - `project_*` — 项目决策类，长期有效
   - `user_*` / `USER.md` — 用户画像类，长期有效

### workspace 区过期条件（满足任一）

1. **文件 mtime > 7 天前**
2. **frontmatter `updated:` 字段早于 7 天前**

### 归档操作

**priority 区**（30 天归档）：
1. `mv` 文件到 `~/.claude/projects/-Users-praise-AI-Agent-Claude/memory/archive/`
2. 从 `MEMORY.md` 的 `## 🔴 Priority` 区块中删除对应行
3. 在 `MEMORY.md` 的 `## 归档记录` 区域追加：`- [原标题](archive/原文件名) — 归档于 YYYY-MM-DD`
4. 日志：`[已归档-priority] <文件名> → archive/`

**workspace 区**（7 天过期）：
1. `mv` 文件到 `~/.claude/projects/-Users-praise-AI-Agent-Claude/memory/archive/`
2. 从 `MEMORY.md` 的 `## 🟡 Workspace` 区块中删除对应行
3. 追加归档记录
4. 日志：`[已归档-workspace] <文件名> → archive/`

### 执行时机

- EOD-5.6 步骤自动扫描（priority 30天 + workspace 7天，每次最多归档 5 个）
- 每次 EOD workspace 区归档不超过 3 个，priority 区不超过 2 个

### 恢复

归档文件可随时 `mv` 回 `memory/priority/` 或 `memory/workspace/` + 恢复 MEMORY.md 对应区块索引行。
