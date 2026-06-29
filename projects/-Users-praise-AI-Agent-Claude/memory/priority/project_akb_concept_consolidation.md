---
name: AKB 概念归并 v1 已部署，v2 待 Plan agent 出方案
description: ConceptConsolidator v1 上线（15 安全群组/24 wiki），高风险群组留给 v2
type: project
originSessionId: 39640e0a-2b7b-43eb-9d87-4a23d46dc55f
---
AKB 概念网络质量问题已诊断完成（2438 概念、84% 仅被 1 篇引用、24% 孤岛、大量近似重复）。

**v1 状态（2026-04-17 已部署）**:
- 自动过滤 112 群组 → 15 安全群组（apply-file 模式）
- 合并 16 概念，0 失败；concepts active=671/merged=16/pruned=882
- Wiki 目录 107 → 131（+24 canonical）
- Phase 4 bug 已修复（`weave_single_concept` → `weave_concepts(priority_ids=set)`）
- 备份：`Project AKB/_archive/{catalog-backup,Wiki-backup}-2026-04-17*`
- v1 计划：`~/.claude/plans/warm-mapping-codd.md`

**v2 待办**:
- 用独立 Plan agent（不给它看 v1）从零出方案
- 比对 v1 不足：97 个高风险群组（竞品/不同概念混合）v1 不能合并

**Why:** v1 选择保守策略避免误合并；高风险群组需要 LLM 增强判定能力，留给 v2。

**How to apply:** 启 Plan agent 出 v2 后，与本文件 + `_archive/consolidator-groups-2026-04-17-filtered.json` 对比；v2 必须能处理高风险群组才有价值。
