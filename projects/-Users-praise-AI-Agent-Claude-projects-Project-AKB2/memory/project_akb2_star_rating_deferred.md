---
name: project-akb2-star-rating-deferred
description: AKB2 知识升星机制(0-3星)暂缓——只有设计无代码，等循环1主链路跑通后另起新分支做
metadata: 
  node_type: memory
  type: project
  originSessionId: acf7fa35-ba63-4df6-91fc-5d9037d5bbd2
---

**0-3 星知识升星机制（循环3）= 暂缓，等循环1主链路跑通后另起新分支做。**

**当前状态（2026-06-20 核实）**：
- 设计：✅ 已有，见 `docs/loops-design-decisions.md` §4（0/1/2/3 星定义、共现触发=30天≥5次、混层只喂养不升格、同一知识只一份正本、防通胀）
- 代码：❌ 零实现。全代码库搜 `star/升星/共现/合成/星级` 无命中。`src/akb2/promotion/` 是 staging→wiki 入库升格（循环1），`promotion_gate/` 是 toolbox 工具晋升，**都不是知识星级**。
- 排期：循环3，Plan 4（最后一个 Plan）

**为什么暂缓（依赖链锁死，非遗漏）**：升星要跑必须先有两样，现在都没有——
1. 一批 0 星 wiki ← 循环1 主链路还没跑通（卡在单篇提炼提不到满分）
2. 调用数据（哪些 wiki 高频共现）← 循环6 检索日志还没建（Plan 3）

**Why:** 用户明确决策"等循环机制弄完了再起新分支去做"，不在当前主链路分支上提前做。符合 masterplan 4-Plan 依赖顺序（Plan1 主链路 → Plan3 检索日志 → Plan4 合成升星），不是巧合是依赖关系。

**How to apply:** 不要在循环1未通时碰星级代码。循环1出厂 + 攒出 wiki + 循环6 有调用数据后，**另起新分支**做循环3。治"内容碎"靠星级聚合（升级即聚合过程），不靠多篇一起提炼（会糊出处、违反防通胀）。关联 [[project_akb2_cql_mainchain_blockers_2026_06_18]]。
