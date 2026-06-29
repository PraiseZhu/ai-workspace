---
name: project-gd-akb2-review-chain-priority
description: AKB2 真实测试前必须收口的 review-chain 问题优先级清单（5/17 凌晨 review 核实 + Codex 抓的基础设施问题），定义两份后续计划边界
metadata:
  type: project
---

# Project GD + AKB2 知识复利真实测试 — 收口任务边界

**确立日期**：2026-05-17
**来源**：5/17 凌晨 `/gd review plan` 实际产出（7 step bridge review，4 finding）+ Codex 抓的基础设施层问题（4 P0 + 联动 P2）

**Why**：
- 用户已确认本清单作为后续两份计划的任务边界
- AKB2 真实执行测试前必须先收口 review-chain，否则测的是错版本/错协议/错合约
- 此前 over-reporting（混入历史轮 + self-fix）导致优先级失真，本清单是核实后的最小真实集

**How to apply**：
- 启动 Plan A（GD review-chain 基础设施修复）或 Plan B（AKB2 内容修正 + 真实测试）时直接引用本清单
- 任何新增"修复项"必须能映射到下方某条 P0/P1/P2；不在表内的视为越界
- 收口判定：fresh `aggregate-final.json` 全绿，不接受 Claude 总结或旧 closure 放行

---

## P0 — 必须先修，否则真实 AKB 测试无效

| ID | 问题 | 处理 |
|----|------|------|
| P0-1 | **已安装 `/gd` 不是最新 source**：`Project GD/commands/gd.md` 是 rev=18，`/Users/praise/.claude/commands/gd.md` 仍是 rev=17，`check-gd-command-parity.sh` 返回 `installed_parity_fail` | install parity 到 pass |
| P0-2 | **suite serial 没执行化**：文档要求串行，bridge lock sentinel 只能拦截并发，不能完成调度 | `/gd review plan` 多文件必须 single-controller 顺序跑 |
| P0-3 | **bridge raw / v2 parser 协议不一致**：Codex raw 是 `# Plan Review Result`（v1），parser 默认期待 v2 标题，mapped JSON FAILED/degraded | 短期统一 `--compat-v1`；长期升级 raw writer 到 v2 |
| P0-4 | **final gate 不强制 fresh aggregate-final.json**：当前 `aggregate-final.json` mtime 5/16 20:48，最新 result mtime 5/17 01:06 | 真实测试只认本轮新生成 aggregate-final.json，blocking arrays 全空 |
| P0-5 | **auto-fix 后 staged/worktree 不一致**：AKB2 Step 1/3/5/7 是 AM 状态（staged 旧版 + 工作区新版并存） | 真实测试前 staged/worktree 必须一致，否则测错版本 |

## P1 — 真实 AKB 测试会继续暴露，但不先手阻断

| ID | 问题 | 处理 |
|----|------|------|
| P1-1 | execution review 会继承同一套基础设施问题（raw/mapped/aggregate 不一致） | 本次真实测试同步记录，不单独预跑小烟测 |
| P1-2 | 状态报告易误导：Claude 把 raw finding 修完后直写 "dual approved"，机器 mapped/aggregate 可能仍 failed | 最终报告必须三层并列：raw verdict + mapped status + aggregate bucket |

## P2 — AKB 知识复利计划内容问题，真实执行前最好带着修

| ID | Step | 问题 | 最小修复 |
|----|------|------|---------|
| P2-1 | step 7 | WHERE 双重错误：路径 `${WORKSPACE}/skills/akb-search/SKILL.md` + 锚点 `Step 1 "构造搜索 query"` / `Step 4 "呈现给用户"` 均不存在 | 以真实 `## Workflow` 或实际小节为锚点 |
| P2-2 | step 3 | fixture 缺 HC-06 `future_questions` + HC-08 `## TLDR` | fixture + verify 同时覆盖 |
| P2-3 | step 5 | staging→wiki 链缺失：index 只扫 `wiki/`，候选页在 `staging/candidate/` | gate pass 后同 slug 提升到 `wiki/` 再 index |
| P2-4 | step 1 | task packet metadata 已 auto-fix 但 AM 状态未闭环 | 纳入 staged 并重过 final gate |

---

## 两份后续计划的边界

### Plan A — Project GD review-chain 基础设施修复

**覆盖**：P0-1 / P0-2 / P0-3 / P0-4 / P0-5 + P1-1 / P1-2

具体交付：
1. `/gd` installed parity 修复到当前 source（rev=18）
2. suite serial 从文档约束变成可执行 single-controller
3. bridge raw / v2 parser 协议统一
4. fresh `aggregate-final.json` 作为唯一最终状态
5. staged/worktree clean gate
6. raw / mapped / aggregate 三层报告一致
7. execution review 也走同一套 gate，不单独开大计划

**成功条件**：再跑 `/gd review plan` 时不出现并发 bridge、parser degraded、旧 aggregate 放行、Claude 总结覆盖机器状态。

### Plan B — AKB 知识复利真实测试执行

**覆盖**：P2-1 / P2-2 / P2-3 / P2-4 + 真实执行测试

具体交付：
1. 修 Step 7 WHERE 双重错误
2. 修 Step 3 HC-06/HC-08 fixture
3. 修 Step 5 staging→wiki→index 链
4. 修 Step 1 metadata + 解决 AM staging 状态
5. 直接用 AKB 知识复利功能做真实执行测试
6. 记录执行 review 是否仍暴露基础设施问题

**成功条件**：真实 AKB 知识复利执行后，用本轮 fresh `aggregate-final.json` 判断结果，禁止用截图总结或旧 closure 放行。

---

## 执行顺序硬约束

1. **先 Plan A**（P0 5 项全过）
2. **再 Plan B**（带 P2 内容修正进真实测试）
3. P1 在 Plan B 真实测试中同步暴露和记录，不预跑

不允许在 P0-1 未修（installed = rev=17）情况下做任何"修 rev=18 串行/协议"的工作 — 等于在旧 `/gd` 上跑空转。

## 关联记忆

- [[feedback-search-before-claiming]] — 不再用旧 review 结论或 Claude 总结放行
- [[feedback-suggestion-honesty]] — 本清单本身经过逐条核实，over-reporting 已修正
