---
name: Project GD /gd 升级总计划 v7（锁定）
description: Claude-first 四阶段链路升级，Codex 收窄为 cross-review sidecar，v7 已锁定为项目边界权威源
type: project
originSessionId: bc744b19-9ed6-4831-8dd4-1cecf9bfb3c8
---
# Project GD: `/gd` Claude-First Goal-Driven 多 Agent 链路总计划 v7（已锁定）

**Why:** 把 lab-only 的 `/rev` 升级为生产可用的 `/gd`，主宿主为 Claude Code，Codex 收窄为 cross-review sidecar（不再是 co-equal 双宿主），形成完整 plan→review plan→execute→review code 四阶段闭环。替代旧 `/review` 成为新主链路。

**How to apply:** v7 是项目边界唯一权威源。所有 Step 计划、执行、review 必须与此版本对齐，不参考 v3/v5/v6。

---

## 执行约定（锁死）

- **主宿主：Claude Code**（实现、文件修改、slash command 配置，四个阶段全部）
- `[Codex 执行]` 标注的步骤：仅 Codex cross-review 阶段（Step 6）
- Codex Desktop 全量 adapter → **backlog**（不在当前 8-step 范围内）
- Claude Code：真实 `/gd` slash command
- **Shared Core 是唯一真源**；Codex 只能作为 reviewer 接入，不定义模板或 review 标准

## 隔离约定（锁死）

- `/review` 保留为旧链路，hash 前后必须一致
- `/rev` 保留为实验 runner，不作为 `/gd` 主入口
- `/gd` 不复用旧 `/review` hardcoded prompt，不输出裸 `VERDICT:`
- `~/.claude` 写入只在用户明确授权安装 command 时发生
- rollback 必须覆盖"原先无 gd.md"和"原先有 gd.md"两种状态

## 8 个 Step（v7）

| Step | 名称 | 主宿主 | [Codex 执行] |
|------|------|--------|-------------|
| 1 | State Freeze + Capability Probe | Claude Code | — |
| 2 | Shared Core 模板与协议 | Claude Code | — |
| 3 | Claude Code Adapter | Claude Code | — |
| 4 | Multi-Agent Planning Dispatch | Claude Code | — |
| 5 | Claude Execution Dispatch + Result Closure | Claude Code | — |
| 6 | Codex Cross-Review Integration | Claude Code 实现 | Codex 执行 cross-review |
| 7 | Claude-First Anti-Fill Fixtures | Claude Code | — |
| 8 | 隔离 + 收口 + Codex Desktop adapter backlog 记录 | Claude Code | — |

## v7 vs v6 关键变化

- Step 4：v6 为 Codex Desktop Adapter → v7 为 Multi-Agent Planning Dispatch（Claude-first）
- Step 5：v7 新增 Claude Execution Dispatch + Result Closure（v6 无此 step）
- Step 6：v6 为 Cross-Review Contract（双宿主对等）→ v7 为 Codex Cross-Review Integration（Codex 收窄为 sidecar）
- Step 7：v6 为 Anti-Fill Fixtures & Parity Tests → v7 为 Claude-First Anti-Fill Fixtures（去掉 Codex adapter parity 要求）
- Step 8：v7 明确记录 Codex Desktop adapter 进 backlog

## Anti-Fill 强制约束（贯穿全部 Step）

- 每条 SC 必须绑定：命令 / 路径 / 输出断言 / 人工验收条件之一
- 每个执行步骤必须写 WHERE / WHAT / WHY / VERIFY
- 禁止用"完善/优化/系统性/全面/增强"作为唯一动作描述
- task packet 必须自包含（PROJECT_GOAL + 边界 + SC + VERIFY + 禁止范围）
- 子 agent 不得依赖"上文"，只能读自己的 task packet
- 没有具体产物和验证方式的任务不得进入执行批次

## Cross-Review 硬规则（Step 6）

- 统一输出格式：`REVIEWER / REVIEW_TARGET / REV_VERDICT / FINDINGS / MERGE_NOTES`
- 任一 reviewer 给 REQUIRES_CHANGES → 最终不得 approved
- reviewer 冲突时 master agent 必须写仲裁依据
- timeout → `degraded` / `completed_with_constraint`，不得自动通过
- Codex 与 Claude 必须引用同一份 review standard

## 已知待补项（不阻断 v7 锁定，在对应 Step plan 内解决）

- Step 6 step plan 需补 verdict merge matrix（FAILED / timeout 特殊行）
- Step 4 step plan 需明确最大并发数及 manual_only 退化路径
- Step 1 step plan 需补 hard-stop 条件（gd.md 未备份、/review hooks 缺失等）
- Codex Desktop 全量 adapter 已移至 backlog，Step 8 记录即可，不阻断当前迭代
