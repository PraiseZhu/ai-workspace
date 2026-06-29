---
name: project_gd_l2_review_workflow_redesign
description: L2(/review2) 审查工作流重设计决策 — 三档自动判定、Baseline 收敛、Python controller
metadata: 
  node_type: memory
  type: project
  project: Project GD
  created: 2026-06-08
  related: 
    - "[[project_gd_upgrade_plan]]"
  originSessionId: a4a5868d-3aa1-49fb-bff5-70cc62b61fd2
---

## L2(/review2) 审查工作流重设计

**Spec**: `docs/2026-06-07-l2-review-workflow-redesign-spec.md`（v6.2，2026-06-09，已过系统性审查补漏 + dogfooding 实测）
**MR**: !8 https://git.xindong.com/game-ui/project-gd/-/merge_requests/8
**状态**: spec 已锁（D1-D8 + 10 逻辑漏洞修复 + Round2 baseline 注入机制 + T10），T1-T10 待逐项实现
**dogfooding**: 2026-06-09 用 `/gd plan` 把 T1-T9 拆成 9 task packet + dispatch_map + 5 batch ledger + controller report（18 产物，落 `plans/gd/2026-06-08-l2-review2-redesign/`），三道 Rev21 validator 全绿、closure-eligible，实证 /gd 编排链路在真实任务可端到端跑通

### v5 审查补漏（2026-06-08）

10 个逻辑漏洞已修：H1（§2.4 codex 审 conformance 非 bug，对齐 §2.2）、H2（delta 用工作树快照非 commit，守"不自动 commit"）、H3（复用 bridge mapped JSON findings，不自己正则解析）、H4（`CONVERGENCE_TIMEOUT` 收敛超时 vs `DELIVERABLE_BLOCKED` 终点 gate，两个状态码分离）、H5（Round2 中性 lens + 按 finding 原描述客观核验，防并集被单视角判没）、H6（收敛计数对象定义：baseline_unresolved vs new_in_delta 分开计）、H7（combined 分支 simplify 后必须重跑产生新执行结果再给 B）、H8（分支 B 加 CONVERGENCE_TIMEOUT 防死循环）、H9（T6 闭合 router target trace，同病必修不推迟）、H10（新增 `schema/gd-baseline-findings.schema.json`）。

### 已拍板决策（D1-D6，2026-06-08）

**D1**: 三档自动判定 + 告知用户确认
- `/review2 code` 自动判三档：code-only（只有代码改动）/ execution-only（只有执行结果）/ combined（代码+执行结果）
- git diff 判有无代码，执行产物文件判有无结果
- 判完输出判定结果+依据，用户可 `--code`/`--result`/`--combined` 覆盖
- 判不准时问用户，不猜

**D2**: 全局 plan 模板已授权
- T3 可直接改 `~/.claude/templates/plan-template.md`
- 影响所有项目 plan mode，一步到位

**D3**: Python controller 直调 codex CLI
- `gd-review-controller.py` 管理 LOOP 生命周期
- 解析 Codex 输出（正则提取 findings）→ 生成 delta（git diff）→ 组装下轮 capsule → 判定退出
- 不走 Claude 编排，确定性高

**D4**: Round 1 双 reviewer 并集（v4 新增）
- Round 1 并行发 2 个独立 codex（capsule 加 `REVIEW_LENS_EMPHASIS`，不同维度强调；各自仍须穷举全维度，非拆分）+ Claude self-review → 三方 findings 取并集去重(文件,行号±3,类别；严重度取高) → baseline
- Round 2+ 只发 1 个 codex（delta 范围小，双 codex 只用于一次性全盘那轮）
- Why: 兜底 §2.4 "Round 1 漏检 → Round 2+ 禁止重审未改动代码 → 永不补抓" 的单点风险
- 契合 revision=21 `max_parallel=2`；r18 全局 bridge lock（SUITE_CONCURRENT_BRIDGE）已在 r19/r21 废除，无并发冲突
- 计划审查 + 代码/结果审查 两环节都启用
- verdict 不变（仍走 merge matrix，任一 REQUIRES_CHANGES → 不 approved）；并集仅用于建 baseline 求全
- Round 2+ 用中性 lens；T1 定义 codex_A/codex_B 两个 emphasis 顺序（SC→边界→契约→fallback→anti-fill vs fallback→安全→anti-fill→SC→边界）

**D5**: T4 上 plan mode Stop hook（v5）——普通 plan mode 也拦烂计划，F5 真正兜底；动 live 需 ledger 授权，走 source+deploy

**D6**: T3 plan 模板存 Project GD source（`templates/plan-mode-template.md`）再 deploy（v5）——不直接 ad-hoc 改 live，守 source==installed

**Q4**: release_closure/runtime_parity 暂留 flag，不拆子命令

**D7**: Round 2+ 大 delta 降级（v6）——某轮 delta >150 行或 >5 文件（阈值可配，初值待校准）则该轮回双 codex 并发审 delta，防"修一个引出一大片"漏检；按轮判定无状态，delta 回落自动恢复单 codex；不影响 CONVERGENCE_TIMEOUT

**Round 2+ baseline 注入机制（v6.1 §2.4 落盘）**: codex 无状态（--ephemeral 零记忆），靠 controller 持 baseline_findings.json + 每轮 capsule 重喂 BASELINE_FINDINGS（清单+状态）/DELTA_SCOPE（工作树快照 diff）/SCOPE_CONSTRAINT（只验修复+查 delta，禁止重审未改动代码）三字段，让失忆 codex 逐条对账而非重新全盘。基本面存 controller 不存 codex。

**D8 + T10（v6.2，修 P3）**: /gd plan dogfooding 暴露——plan 阶段被迫在 controller-report 填假 bridge 字段（bridge_exit:0/raw_verdict:completed），污染 bridge 统计且 plan/review report 无法区分。修法选 **B（独立 schema）**：plan/execute 用新 `gd-plan-controller-report` schema（`planner_jobs[]` 无 bridge 字段）+ 新 validator，review 仍用 `gd-controller-report`；T10 落实，含改 gd.md plan/execute/横向段引用，review 链 self-test 零回归为硬门。不选 A（单 schema 多态），代价是两个 report schema 并存。

### Baseline 收敛机制（§2.4）

首轮全盘审 → 建 baseline_findings.json → 后续轮次只验修复+查 delta 新引入 → 连续 2 轮 findings 不减则防死循环退出。

预期 3 轮收敛而非 12 轮 ping-pong。

### 9 项任务

| 阶段 | 任务 | 内容 |
|------|------|------|
| 1 | T1, T2 | 穷举强制 + dry-run 门 |
| 2 | T5, T3, T4 | 拆子命令+三档 → 全局模板 → 硬门 |
| 3 | T6, T7, T8 | 修 bridge → controller+收敛 → 打包 |
| 4 | T9 | 部署 live |

**Why**: L2 现有 code_diff 路 P0（Codex 审 capsule 信封非代码），一轮一条 12 轮 ping-pong，token 黑洞。重设计目标：审真代码、一次列全、自动打包。
