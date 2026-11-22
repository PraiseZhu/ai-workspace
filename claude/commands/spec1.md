---
description: 创建/更新当前项目的 constitution（项目原则与治理约束），作为 /speckit-specify 与 /gd plan 之前的决策填充层。轻量移植自 github/spec-kit。
---

## 用户输入

```text
$ARGUMENTS
```

若非空，**必须**先纳入用户输入再执行。

## 定位与边界

- 目标文件：**当前项目 cwd 下的 `docs/constitution.md`**（项目级原则，每个项目一份）。
- ⚠️ 若 cwd 是 meta-workspace 根（`/Users/praise/AI-Agent/Claude`）或非项目目录：**先确认目标项目并切到该项目目录**，不要在根目录创建 `docs/`（会被 workspace-root-guard 拦截）。
- 面向用户的交互与报告用**中文**；constitution 正文用中文，保留版本号/日期/`MUST`/`SHOULD` 等结构标记为英文。

## 执行流程

1. 读取已有 `docs/constitution.md`。不存在则用下方「Constitution 模板」初始化。识别所有 `[ALL_CAPS]` 占位符。
   - **用户可要求多于或少于模板里的原则条数**，按用户指定的数量走。

2. 为占位符取值：
   - 用户输入（对话）提供了值 → 用它。
   - 否则从 repo 上下文推断（README、docs、CLAUDE.md、已有 constitution 版本）。
   - 治理日期：`RATIFICATION_DATE` 是首次采纳日（未知则问或标 TODO）；`LAST_AMENDED_DATE` 有改动时填今天，否则保留原值。
   - `CONSTITUTION_VERSION` 按语义化版本递增：
     - MAJOR：删除/重定义原则等向后不兼容的治理变更。
     - MINOR：新增原则/章节或实质性扩展。
     - PATCH：措辞澄清、typo、非语义调整。
   - 版本 bump 类型不明确时，先说明推理再定。

3. 起草更新后的 constitution：
   - 用具体文本替换每个占位符（除非项目有意保留某个未定义槽位，并显式说明理由）。
   - 保持标题层级。每个 Principle：简洁名称行 + 捕捉不可妥协规则的段落/列表 + 必要时给 rationale。
   - Governance 章节须列出：修订程序、版本策略、合规审查预期。
   - 原则必须**声明式、可检验、无模糊词**（把空泛的 "should" 换成 MUST/SHOULD + rationale）。

4. 一致性传播检查（本项目内）：
   - 若项目已有计划/spec 模板或 `~/.claude/commands/gd.md` 的 `Review 对齐` 约束，检查新原则是否与之冲突；冲突则在输出里标出，由用户决定。

5. 生成 Sync Impact Report（以 HTML 注释 prepend 到文件顶部）：
   - 版本变更：旧 → 新
   - 修改的原则（旧名 → 新名，若重命名）
   - 新增章节 / 移除章节
   - 需要后续同步的文件（✅ 已更新 / ⚠ 待处理）+ 路径
   - 有意延期的占位符 TODO

6. 最终校验：无未解释的方括号 token；版本行与报告一致；日期 ISO `YYYY-MM-DD`。

7. 写回 `docs/constitution.md`（覆盖）。

8. 向用户输出中文小结：新版本号 + bump 理由；需人工跟进的文件；建议的 commit message（如 `docs: amend constitution to vX.Y.Z`）。

## Constitution 模板（文件不存在时用此初始化）

```markdown
# [PROJECT_NAME] Constitution

## Core Principles

### [PRINCIPLE_1_NAME]
[PRINCIPLE_1_DESCRIPTION]

### [PRINCIPLE_2_NAME]
[PRINCIPLE_2_DESCRIPTION]

### [PRINCIPLE_3_NAME]
[PRINCIPLE_3_DESCRIPTION]

### [PRINCIPLE_4_NAME]
[PRINCIPLE_4_DESCRIPTION]

### [PRINCIPLE_5_NAME]
[PRINCIPLE_5_DESCRIPTION]

## [SECTION_2_NAME]
[SECTION_2_CONTENT]

## [SECTION_3_NAME]
[SECTION_3_CONTENT]

## Governance
[GOVERNANCE_RULES]

**Version**: [CONSTITUTION_VERSION] | **Ratified**: [RATIFICATION_DATE] | **Last Amended**: [LAST_AMENDED_DATE]
```

## 衔接提示

constitution 是 `/speckit-specify` → `/speckit-clarify` → `/gd plan` 链路的最前置决策层。它定义的原则会在后续 spec 编写和 GD 计划的 `Review 对齐` 中被引用为质量约束。
