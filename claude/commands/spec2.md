---
description: 从自然语言需求生成/更新 feature 规格（spec.md），聚焦 WHAT/WHY 不写 HOW，附带规格质量自检清单。轻量移植自 github/spec-kit，产出供 /speckit-clarify 与 /gd plan 消费。
---

## 用户输入

```text
$ARGUMENTS
```

用户在命令后输入的文本**就是** feature 描述。即使下方出现字面 `$ARGUMENTS` 也假设你已拿到它，不要让用户重复（除非命令为空）。

## 定位与边界

- 产出目录：**当前项目 cwd 下的 `specs/<short-name>/`**。
- ⚠️ 若 cwd 是 meta-workspace 根或非项目目录：**先确认目标项目并切到该项目目录**，不要在根目录创建 `specs/`（会被 workspace-root-guard 拦截）。
- 面向用户的交互与报告用**中文**；spec.md 正文用中文，保留 `FR-001`/`SC-001`/`P1`/`Given/When/Then` 等结构标记为英文。
- **聚焦 WHAT/WHY**，不写 HOW（无技术栈/API/代码结构）。为业务干系人写，不为开发者写。

## 执行流程

1. **生成 short-name**（2-4 词，kebab-case）：从需求提取最有意义的关键词，动词-名词式优先；保留技术术语/缩写（OAuth2、API、JWT）。
   - 例：「加用户认证」→ `user-auth`；「为 API 实现 OAuth2 集成」→ `oauth2-api-integration`。

2. **创建目录与文件**：
   - `mkdir -p specs/<short-name>`
   - 用下方「Spec 模板」初始化 `specs/<short-name>/spec.md`（设为 `SPEC_FILE`）。

3. **IF EXISTS**：读取 `docs/constitution.md`，把项目原则与治理约束作为编写约束。

4. 按以下流程填充 spec：
   1. 从需求解析关键概念：actor、action、data、constraint。
   2. 对不清楚的地方：基于上下文和行业标准做**有依据的猜测**；仅当满足下列之一才标 `[NEEDS CLARIFICATION: 具体问题]`：选择显著影响范围/体验、存在多个含义不同的合理解读、无任何合理默认。
      - **上限：全文最多 3 个 `[NEEDS CLARIFICATION]`**；优先级 scope > security/privacy > UX > 技术细节。
   3. 填 User Scenarios & Testing（无法确定用户流 → ERROR）。
   4. 生成 Functional Requirements，每条**可测试**；未指定细节用合理默认并记入 Assumptions。
   5. 定义 Success Criteria（见下方「SC 准则」）。
   6. 识别 Key Entities（涉及数据时）。

5. 把 spec 写入 `SPEC_FILE`，用模板结构替换占位符，保留章节顺序与标题。

6. **规格质量校验**：
   a. 在 `specs/<short-name>/checklists/requirements.md` 生成质量清单：

      ```markdown
      # Specification Quality Checklist: [FEATURE NAME]

      **Purpose**: 进入规划前验证规格完整性与质量
      **Created**: [今天 YYYY-MM-DD]
      **Feature**: [link to spec.md]

      ## Content Quality
      - [ ] 无实现细节（语言/框架/API）
      - [ ] 聚焦用户价值与业务需求
      - [ ] 为非技术干系人书写
      - [ ] 所有必填章节已完成

      ## Requirement Completeness
      - [ ] 无 [NEEDS CLARIFICATION] 残留
      - [ ] 需求可测试且无歧义
      - [ ] 成功标准可度量
      - [ ] 成功标准技术无关
      - [ ] 所有验收场景已定义
      - [ ] 边界情况已识别
      - [ ] 范围清晰界定
      - [ ] 依赖与假设已识别

      ## Feature Readiness
      - [ ] 每条功能需求有清晰验收标准
      - [ ] 用户场景覆盖主流程
      - [ ] feature 满足 Success Criteria 的可度量结果
      - [ ] 无实现细节泄漏进规格

      ## Notes
      - 标记未完成的项需在 /speckit-clarify 或 /gd plan 之前修正
      ```

   b. 逐项核对 spec，记录具体问题（引用相关段落）。
   c. 处理结果：
      - 全通过 → 标记清单完成，进入完成报告。
      - 有失败项（非 NEEDS CLARIFICATION）→ 列出问题、更新 spec、重新校验（最多 3 轮）；3 轮后仍失败则在 Notes 记录并警告用户。
      - 有 `[NEEDS CLARIFICATION]` 残留 → 提取全部标记（>3 则只留 scope/security/UX 影响最大的 3 个，其余做有依据的猜测）；对每个（≤3）按下方格式向用户提问，全部一起呈现后等待回答；用回答替换标记；重新校验。

        ```markdown
        ## 问题 [N]：[主题]
        **上下文**：[引用相关 spec 段落]
        **需要确认**：[来自 NEEDS CLARIFICATION 的具体问题]
        **建议答案**：

        | 选项 | 答案 | 影响 |
        |------|------|------|
        | A    | [建议答案1] | [对 feature 意味着什么] |
        | B    | [建议答案2] | [...] |
        | C    | [建议答案3] | [...] |
        | 自定义 | 给出你自己的答案 | [如何提供] |

        **你的选择**：_[等待回答]_
        ```

## SC 准则（Success Criteria）

成功标准必须：
1. **可度量**：含具体指标（时间/百分比/数量/速率）。
2. **技术无关**：不提框架/语言/数据库/工具。
3. **用户视角**：描述用户/业务结果，非系统内部。
4. **可验证**：不需知道实现即可验证。

✅ 好例：「用户可在 3 分钟内完成结账」「系统支持 1 万并发用户」「95% 搜索 1 秒内返回结果」
❌ 坏例：「API 响应 < 200ms」「数据库支持 1000 TPS」「React 组件高效渲染」「Redis 命中率 > 80%」

> ⚠️ **与 /gd 衔接的关键摩擦**：spec-kit 的 SC 是技术无关的业务度量；GD 的 SC 必须绑定可执行 verify（command/path/assertion/test）。本 spec 的业务型 SC 进 `/gd plan` 时需做一道「SC 可执行化」翻译，写不出 verify 的 SC 过不了 GD 的 anti-fill 硬门。编写时尽量让 SC 可落成可执行验证。

## Spec 模板

```markdown
# Feature Specification: [FEATURE NAME]

**Created**: [YYYY-MM-DD]
**Status**: Draft
**Input**: 用户描述："$ARGUMENTS"

## User Scenarios & Testing *(mandatory)*

### User Story 1 - [简短标题] (Priority: P1)
[用平实语言描述这条用户旅程]
**Why this priority**: [价值与优先级理由]
**Independent Test**: [如何独立测试，如「通过<动作>可完整测试并交付<价值>」]
**Acceptance Scenarios**:
1. **Given** [初始状态], **When** [动作], **Then** [预期结果]

### User Story 2 - [简短标题] (Priority: P2)
[...同上结构]

### Edge Cases
- 当 [边界条件] 时会怎样？
- 系统如何处理 [错误场景]？

## Requirements *(mandatory)*

### Functional Requirements
- **FR-001**: System MUST [具体能力]
- **FR-002**: System MUST [具体能力]
- **FR-003**: Users MUST be able to [关键交互]

### Key Entities *(涉及数据时)*
- **[实体1]**: [代表什么，关键属性，不含实现]

## Success Criteria *(mandatory)*

### Measurable Outcomes
- **SC-001**: [可度量指标]
- **SC-002**: [可度量指标]

## Assumptions
- [基于合理默认的假设]
```

## 完成报告

- `specs/<short-name>/` 目录路径
- `SPEC_FILE` 路径
- 质量清单结果摘要
- 下一步：`/speckit-clarify`（补颗粒度）或直接 `/gd plan`（已足够清晰时）

## 衔接提示

本命令产出的 spec.md 是 `/gd plan` 的自然语言参考输入（GD 无 spec 文件槽位，由 plan agent 读取翻译）。建议下一步跑 `/speckit-clarify` 把模糊点扫掉，再进 `/gd plan`。
