# Orca 派工模型路由规则（智能路由）

派 Orca Worker 前读本文件。跨电脑新建执行会话、用户点名模型、路由缺失或改派工模型时，先读 `rules-lib/orca-model-routing-detail.md`。

2. **一律传 `model_group`**：每个 Worker 传 `model_group: "<路由 id>"`，不同传 `agent`、`model`、`provider_id`、`agent_device_id`、`execution_device_id`；强度已写在路由里，不另传 `effort`（用户点名强度时除外）。

3. **角色 → 路由**：

   | 角色 / 任务 | 路由 id |
   |---|---|
   | 主控（lead）会话 | `praise-decide` |
   | developer：写界面或混合 | `praise-write-ui` |
   | developer：写逻辑 | `praise-write-logic` |
   | developer：小改动（单文件、几行、无新逻辑） | `praise-small-ui` / `praise-small-logic`（按界面 / 逻辑分） |
   | 微信、飞书交来的活 | `praise-im`（只有 Gemini 4 Neon，不可用时报错，不换模型） |
   | reviewer：日常审查 | `praise-review` |
   | reviewer：高风险审查（安全、权限、数据迁移、发布与合并流程、跨仓大改） | `praise-review-deep` |
   | tester：e2e | `praise-e2e` |
   | 电脑操控手测（Mac、Windows、Linux 三平台） | `praise-handtest`（同一块屏幕一次只派一个，限时 15 分钟，细则见 `global-rules/testing-standard.md`） |

   合并不派 Orca（交合并伙伴或按 `rules-lib/pr-discipline.md`「合并」处理）。没有裁决档：修复会话与审查意见各执一词时由主控自己判。不按主控用的引擎、也不按作者换审查路由。

7. **Worker 权限**：一律 `bypassPermissions`，禁止默认 `auto`。改默认必须 `start_team({ worker_permission_mode: "bypassPermissions" })` 显式传（已是 Lead 也要传）。

10. **静默降档禁令**：没有用户本次点名，就不得换路由、不得调低强度、不得改走 Orca 以外的通道。
