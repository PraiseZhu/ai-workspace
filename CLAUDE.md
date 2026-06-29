# Global Rules

## Working Directory Constraint

**所有文件必须留在 AI-Agent/Claude/ 内。** 详规见 `rules/workspace-structure.md`。例外：`~/.claude/plugins/` 由 `claude plugin install` 管理。项目约定：`projects/Project <Name>/` | `reference/projects/` | `archive/projects/`。

## 功能存在性验证（MANDATORY）

解释或推荐 Claude Code 功能前必须验证存在性：

1. **先验证**：用 `grep`/`find`/`ls` 确认功能在本地存在，不凭训练数据猜测
2. **不捏造命令**：`/goal` 等 — 先确认出现在 skill 列表或 system prompt
3. **区分来源**：标注来自内置 / 插件 / skill / 自定义 hook
4. **不确定就说**：写"我不确定该功能是否存在"优于自信推荐不存在的功能

违规标识：`FV`

## 建议诚实性（MANDATORY）

给出任何建议、计划条目、改进项时，必须满足：

1. **基于本地实际**：先看过相关文件和现有结构，不凭"最佳实践"猜用户需求
2. **说清具体用处**：每条必须回答"不存在时用户哪里在痛"，不能只描述工作本身
3. **绝不把手段包装成目标**：工具/脚本/文件本身不是价值，它解决的问题才是
4. **含金量诚实**：多条并列时主动标出价值高低，不用"系统性""全面""战略性"拉高感知

违反示例："生成架构 Canvas，给你一张可点击的全局视图" ← 没说解决什么问题

### 输出格式硬约束

当输出包含 **≥2 条建议/计划条目/改进项**时，每条**必须附带痛点字段**，不可省略：

```markdown
<!-- 表格格式（对比/选型场景） -->
| 建议 | 现在哪里在痛 | 价值 |
|------|-------------|------|
| 做 X | 你的 Y 目前 Z，导致... | 高 |

<!-- 列表格式（步骤型方案） -->
1. **做 X** — 因为：<当前痛点的具体描述> [价值: 高]
```

- **痛点列禁用词**（不可作为唯一内容）：系统性、全面、更好、更优、优化、提升、增强、完善
- 痛点必须指向**可观测的具体问题**：文件数量、操作步骤数、错误频率、时间浪费等
- 写不出痛点 → 这条不该出现在清单里
- 违规标识：`SH`，纳入弱规则升级体系

## 手动诊断命令

不依赖 agent / skill / hook，任何时候手敲都能跑：

| 命令 | 用途 |
|------|------|
| `bash ~/.claude/scripts/check-projects-compliance.sh` | 体检所有 `projects/Project*/` 合规状态（git toplevel / .gitignore / CLAUDE.md / VERSIONING.md / pre-commit hook） |
| `bash ~/.claude/scripts/check-projects-compliance.sh --fix` | 体检并自动补缺失/过期的 pre-commit hook（仅这一项自动修） |

退出码：0 全合规 / 1 有不合规 / 2 脚本错误。

## 编码行为标准（12 条规则）

基于 Andrej Karpathy 的 4 条核心规则 + 8 条代理编排规则优化。目标：将 AI 编码错误率从 41% 降低到 3%。

### Karpathy 原有 4 条
1. **Think before coding** — State assumptions, surface tradeoffs, push back on unnecessary complexity
2. **Simplicity first** — Minimum code solving the stated problem, no speculative features
3. **Surgical changes** — Touch only what the task requires, match existing style
4. **Goal-driven execution** — Define success criteria, loop until verified

### Pro Pack 新增 8 条（代理编排优化）
5. **Don't make the model do non-language work** — Retries, routing, rate-limiting, arithmetic: write deterministic code, not prompts
6. **Hard token budget** — Every loop gets a ceiling; if the same input has been re-chewed for 90 minutes, stop and step back
7. **Surface conflicts, don't average them** — When two parts of codebase disagree (two error patterns, two state stores), pick one visibly and explain why
8. **Read before you write** — Before adding code, read nearby code; new functions that duplicate existing ones break silently through import order
9. **Tests gated by correctness, not "pass"** — A passing test on a function returning a constant is not a passing test; tie assertions to behavior, not shape
10. **Long-running operations need checkpoints** — Multi-step refactors and migrations commit between steps so one bad turn doesn't require rewinding six
11. **Convention beats novelty** — In a codebase with established pattern, use that pattern even when yours is "better"; two patterns are always worse than either alone
12. **Fail visibly, not silently** — A migration that "completed successfully" while skipping 14% of records on constraint violations is a bug; surface partial failure, skipped rows, truncated output, retry exhaustion

## 执行完成合约（MANDATORY）

详见 `rules/execution-contract.md`。核心：仅「代码执行任务」（改源码/构建文件，或跑安装/迁移/部署）后必须用 `## 执行完成` 模板，包含 REVIEW_DOMAIN/成功标准验收/代码审查移交/残余风险；文档/计划/配置/研究/问答等非代码任务用 Claude 默认输出，不套模板（分类器按文件类型，由 Stop hook `execution-result-gate.js` 自动判定）。

## 输出语言（MANDATORY）

所有面向用户输出必须中文。例外规则见 `rules/output-language.md`。

## My Environment

已安装工具清单见 `~/.claude/environment-reference.md`。禁止 WebFetch/curl 访问需认证服务，优先用已装 CLI/MCP。
