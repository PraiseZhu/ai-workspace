---
description: 扫描当前 spec 的模糊/欠定义点，按 11 类 taxonomy 最多问 5 个高针对性问题，把答案就地写回 spec。轻量移植自 github/spec-kit，是 /gd plan 之前补 spec 颗粒度的关键关卡。
---

## 用户输入

```text
$ARGUMENTS
```

若非空，**必须**先纳入用户输入再执行。

## 目标

检测并消除当前 feature spec 里的歧义与缺失决策点，把澄清结果直接记录回 spec 文件。

> 本流程应在 `/gd plan` **之前**完成。若用户明确表示跳过澄清（如探索性 spike），可继续，但须警告：下游返工风险上升。

## 定位与边界

- 面向用户的交互与报告用**中文**；写回 spec 的内容用**中文**，保留 `FR-`/`SC-`/`P1`/`Given/When/Then` 等结构标记为英文。

## 执行步骤

1. **定位目标 spec 文件**（替代原 spec-kit 的 check-prerequisites.sh）：
   - 用户在 `$ARGUMENTS` 里指定了 spec 路径 → 用它。
   - 否则在当前项目 cwd 下查找：`ls -t specs/*/spec.md 2>/dev/null`，取最近修改的一个。
   - 找到 0 个 → 提示用户先跑 `/speckit-specify`，**不要在此创建新 spec**，停止。
   - 找到多个且未指定 → 列出候选让用户选哪个。
   - 设定位结果为 `FEATURE_SPEC`，其所在目录为 `FEATURE_DIR`。

2. **IF EXISTS**：读取 `docs/constitution.md`，把项目原则与治理约束纳入考量。

3. 读取当前 spec。按以下 taxonomy 做结构化歧义&覆盖扫描，每类标记 Clear / Partial / Missing，形成内部覆盖图用于排序（除非最终不提任何问题，否则不输出原始 map）：

   **Functional Scope & Behavior**：核心用户目标&成功标准；显式 out-of-scope 声明；用户角色/persona 区分
   **Domain & Data Model**：实体/属性/关系；标识&唯一性规则；生命周期/状态转换；数据量/规模假设
   **Interaction & UX Flow**：关键用户旅程/序列；错误/空/加载态；可访问性或本地化
   **Non-Functional Quality**：性能（延迟/吞吐）；可扩展性；可靠性&可用性；可观测性；安全&隐私；合规
   **Integration & External Deps**：外部服务/API 及失败模式；数据导入导出格式；协议/版本假设
   **Edge Cases & Failure**：负向场景；限流/throttling；冲突解决（并发编辑等）
   **Constraints & Tradeoffs**：技术约束（语言/存储/托管）；显式 tradeoff 或被拒备选
   **Terminology & Consistency**：规范术语表；避免的同义词/废弃术语
   **Completion Signals**：验收标准可测试性；可度量的 DoD 指标
   **Misc / Placeholders**：TODO 标记/未决；缺量化的模糊形容词（"健壮""直观"）

   对每个 Partial / Missing 的类别，生成候选问题——除非：澄清不会实质改变实现或验证策略，或更适合推迟到规划阶段（内部标注）。

4. 内部生成优先级队列（**最多 5 个问题**，不要一次全抛）。约束：
   - 全程最多 5 个问题。
   - 每个问题可被以下之一回答：2-5 个互斥选项的多选，或一句话/≤5 词短答。
   - 只问那些答案会实质影响架构/数据建模/任务拆解/测试设计/UX 行为/运维就绪/合规验证的问题。
   - 平衡类别覆盖：先覆盖影响最高的未决类别；不要在某个高影响领域（如安全姿态）未决时连问两个低影响问题。
   - 排除已回答、琐碎风格偏好、计划级执行细节（除非阻塞正确性）。
   - 若 >5 个类别未决，按 (影响 × 不确定性) 取前 5。

5. **顺序提问循环**（交互式）：
   - 每次**只呈现一个**问题。
   - 多选题：先**分析所有选项**并基于（项目类型最佳实践 / 相似实现常见模式 / 风险降低 / 与 spec 中显式目标对齐）给出**推荐项**，格式 `**推荐：** 选项 X — <1-2 句理由>`；再用 Markdown 表渲染所有选项：

     | 选项 | 描述 |
     |------|------|
     | A | <选项A> |
     | B | <选项B> |
     | C | <选项C>（按需到 D/E，最多 5） |
     | 短答 | 给一个不同的短答（≤5 词，仅在适合自由答时含此行） |

     表后加：`可回选项字母（如 "A"），或说 "yes"/"推荐" 接受推荐，或给你自己的短答。`
   - 短答题（无有意义离散选项）：先给**建议答案** `**建议：** <答案> — <简短理由>`，再输出 `格式：短答（≤5 词）。可说 "yes"/"建议" 接受，或给你自己的答案。`
   - 用户回答后：若答 "yes"/"推荐"/"建议" 则用你之前的推荐；否则校验答案映射到某选项或符合 ≤5 词；模糊则要求快速消歧（仍算同一问题，不前进）。满足后记入工作内存（先不写盘），进入下一问。
   - 停止提问条件：关键歧义已早解决（剩余问题变得不必要），或用户示意完成（"done"/"够了"/"proceed"），或已问满 5 个。
   - 不要提前透露后续排队问题。若开局就无有效问题，立即报告无关键歧义。

6. **每接受一个答案后增量写回**：
   - 第一个答案写入前：确保存在 `## Clarifications` 段（若缺，建在 spec 模板的最高层概览段之后）；其下建今天的 `### Session YYYY-MM-DD` 子标题。
   - 立即追加一行：`- Q: <问题> → A: <最终答案>`。
   - 然后把澄清应用到最合适的章节：功能歧义 → Functional Requirements；角色区分 → User Stories/Actors；数据形状 → Key Entities/Data Model；非功能约束 → Success Criteria 的可度量项（把模糊形容词转成指标）；边界/负向 → Edge Cases；术语冲突 → 全 spec 统一术语。
   - 若澄清推翻了早先的模糊陈述，**替换**它而非重复，不留矛盾文本。
   - 每次集成后立即保存 spec（原子覆盖），防上下文丢失。保持格式，不重排无关章节。

7. **校验**（每次写入后 + 最终）：Clarifications 每个答案恰好一条 bullet（无重复）；已问 ≤5；更新的章节无遗留的、本应被该答案解决的模糊占位；无残留矛盾陈述；只新增允许的标题 `## Clarifications` / `### Session YYYY-MM-DD`；术语一致。

8. 把更新后的 spec 写回 `FEATURE_SPEC`。

9. **重新校验质量清单**（若存在）：检查 `FEATURE_DIR/checklists/requirements.md`；不存在则静默跳过；存在则逐项对照更新后的 spec 重评，仅当某项 checked/unchecked 状态实际变化时才切换标记，其余内容（标题/notes/顺序/空白）保持不变以免噪声 diff。记录 before/after 通过数（如 "12/16 → 15/16"）。

## 行为规则

- 无有意义歧义（或所有候选问题都低影响）→ 回复「未检测到值得正式澄清的关键歧义」并建议继续。
- spec 文件缺失 → 让用户先跑 `/speckit-specify`，**不要**在此新建 spec。
- 绝不超过 5 个已问问题（单个问题的重试不计新问题）。
- 避免投机的技术栈问题，除非其缺失阻塞功能澄清。
- 尊重用户早停信号（"stop"/"done"/"proceed"）。

## 完成报告

- 已问&已答问题数。
- 更新后 spec 路径。
- 触及的章节（列名称）。
- 质量清单状态（若重校验过）：before/after 通过数 + 状态变化项。
- 覆盖摘要表：每个 taxonomy 类别标 Resolved / Deferred / Clear / Outstanding。
- 若有 Outstanding/Deferred，建议是否继续到 `/gd plan` 或稍后再 `/speckit-clarify`。

## 衔接提示（→ /gd plan）

spec 澄清完成 = spec 颗粒度已补齐，可进 `/gd plan`。进 GD 前记住那道**翻译边界**：
- 把 spec 的 FR / User Story → GD 的 PHASE_GOAL + Step 拆分；
- 把 spec 的业务型 SC → GD 的可执行 SC-ID（绑定 command/path/assertion/test，否则过不了 anti-fill 硬门）；
- 补 GD 专有的 `REVIEW_DOMAIN` / `REVIEW_FOCUS`。
GD `/gd plan` 没有 spec 文件输入槽位，spec.md 作为自然语言参考由 plan agent 读取翻译。
