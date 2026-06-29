---
name: feedback-subagent-dispatch-discipline
description: "子 agent 派发纪律 — 单步单发/每波≤2/预算钳超时主动 kill,违例代价 $130 实录"
metadata: 
  node_type: memory
  type: feedback
  originSessionId: b14ba614-c79b-42d2-bbba-9d6e3b762f68
---

GD 链路(及一切多 agent 派发)的派发纪律,2026-06-12 以 ~$130 学费定稿:

1. **单步单发**:一个子 agent 只承载一个 step/单元的产出;禁止为省派发次数把多个 step 打包给一个 child(单次产出过大 → 必超时,产出归零)
2. **每波 ≤2 并发,波次推进**:用户原设计,不许"优化"
3. **预算钳**:派发时声明预期时长;该类起草任务正常 ~90-110 秒,运行超预期 3×(~5 分钟)→ 主动 TaskStop 重派,绝不等 API 超时(那次等了 63 分钟 ×2)
4. **必须 run_in_background**:前台派发会话被占死且用户看不到进度
5. 故障签名 `oversized_child_output` 已记 Project AKB2 计划 merge report,循环 7 案例库第一条

**Why:** 2026-06-12 /gd plan 时我把 6 step 打包成 2 child(每个 3 step),两个 child 各跑 63 分钟超时,产出归零,烧掉用户约 $130 的三分之二;改回用户原设计(单步单发)后每个 child 90-110 秒稳定完成。

**How to apply:** 任何 Agent 工具派发前自检:①产出预计 >500 行? → 拆;②声明预期时长并在 2-3× 超时主动 kill;③后台模式 + 完成通知,不阻塞会话。

关联:[[feedback-max-parallel-agents]]、[[project-akb2-loops-design]]
