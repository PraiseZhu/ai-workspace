---
name: PRD 两阶段拆分决策
description: PRD 从单一模板拆分为概念版(T2a)+落地版(T2b)，含 10 项业界标准增强
type: project
originSessionId: 66500314-344d-4335-becf-29dc71937cce
---
PRD 模板从单一 T2 拆分为 T2a（概念版）+ T2b（落地版），已于 2026-04-11 实施完成。

**Why:** 原 P2 阶段一次性生成完整 PRD（~8KB），导致上下文爆炸（消耗 ~60% 窗口）。拆分后概念版 ≤2KB 供人类审批，落地版可在新会话独立生成。

**How to apply:**
- 概念版定义 WHAT/WHY：目标/用户故事/架构/模块划分，含 Constitution 段、假设显式化、Gherkin 验收标准、Y-Statement 架构决策
- 落地版定义 HOW：每个 Step 自包含函数级规格，含 AI Context Block、Step 元数据(yaml)、参数规格表、错误码矩阵、行为保持清单
- 验证清单也拆分：C1-C11（概念版）+ E1-E15（落地版）
- 状态文件新增门控：p2a_concept_prd_approved 必须在 P2b 开始前为 true
- 文件路径：`docs/prd/<date>-<slug>-concept.md` 和 `docs/prd/<date>-<slug>-execution.md`

业界参考：Spec-Kit 87K★、BMAD 44K★、AgDR、Osmani、SoftwareSeni、CCPM 等 14 个框架
