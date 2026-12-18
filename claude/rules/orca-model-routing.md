# Orca 派工模型路由规则（智能路由）

派 Orca Worker 前读本文件。跨电脑新建执行会话、用户点名模型、路由缺失或改派工模型时，先读 `rules-lib/orca-model-routing-detail.md`。

2. **一律传 `model_group`**：每个 Worker 传 `model_group: "<路由 id>"`，不同传 `agent`、`model`、`provider_id`、`agent_device_id`；强度已写在路由里，不另传 `effort`（用户点名强度时除外）。`model_group` 可以和 `execution_device_id` 一起传：路由由成员所在电脑解析，那台电脑没有这条路由会报错，不回退。

3. **角色 → 路由**：

   | 角色 / 任务 | 路由 id |
   |---|---|
   | 主控（lead）会话 | `praise-decide` |
   | developer：写界面或混合 | `praise-write-ui` |
   | developer：写逻辑 | `praise-write-logic` |
   | developer：小改动（单文件、几行、无新逻辑） | `praise-small-ui` / `praise-small-logic`（按界面 / 逻辑分）；只用于不走批准执行的临时小改 Worker 和定时任务（例如对账任务的修复员）。批准执行的执行会话按执行类型用写档（`praise-write-ui` / `praise-write-logic`），不按改动大小降到小档 |
   | 微信、飞书交来的活 | `praise-im`（只有 Gemini 4 Neon，不可用时报错，不换模型） |
   | reviewer：日常审查 | `praise-review` |
   | reviewer：高风险审查（安全、权限、数据迁移、发布与合并流程、跨仓大改） | `praise-review-deep` |
   | tester：e2e | `praise-e2e` |
   | 电脑操控手测（Mac、Windows、Linux 三平台） | `praise-handtest`（同一块屏幕一次只派一个，限时 15 分钟，细则见 `global-rules/testing-standard.md`） |

   合并不派 Orca（交合并伙伴或按 `rules-lib/pr-discipline.md`「合并」处理）。没有裁决档：修复会话与审查意见各执一词时由主控自己判。不按主控用的引擎、也不按作者换审查路由。

4. **视频工坊只用 `video-*`**（2026-12-14 用户定，不与 PR 路由混用；定义在 `sync/video-routes.json`，只装在 M4 PRO）：

   | 视频角色 | 路由 id |
   |---|---|
   | 导演会话（每部片子一个；不另设档位，以路由为准） | `video-director` |
   | 编剧：故事、剧本、对白、分镜文字 | `video-story` |
   | 美术：Mivo 出图、挑图、对照角色设定、首尾帧 | `video-art` |
   | 制作：出视频、代码动效、three.js 代码渲染、剪辑合成、配乐 | `video-make` |
   | 验片 | `video-qc` |
   | 第二位验片：主角脸部特写的双人复核（和 `video-qc` 都过才算过） | `video-qc-b` |
   | 小改：字幕、参数、单镜头小修、素材打标签 | `video-tweak` |

   视频会话和它派的 Worker 只用上表，PR 流程只用第 3 条。视频工坊自己的代码改动走 PR 流程；子 issue 里的片子操作另开 `video-director` 导演会话来做，写代码的执行会话不兼任导演。开会话、派 Worker 一律照 `vs.mjs dispatch <角色> --film <片子目录>` 的模板只传 `model_group`（不传 `model`、`agent`、模型所在电脑和 `effort`），派完用 `vs.mjs dispatch record` 登记。表里没有的视频活停下问，不借 `praise-*`。

7. **Worker 权限**：一律 `bypassPermissions`，禁止默认 `auto`。改默认必须 `start_team({ worker_permission_mode: "bypassPermissions" })` 显式传（已是 Lead 也要传）。

10. **静默降档禁令**：没有用户本次点名，就不得换路由、不得调低强度、不得改走 Orca 以外的通道。

11. **运维定时档位红线**（2026-12-18 定）：日常运维定时与自动化（巡检、归档、记忆整理、只读检查）一律用轻量国产模型（如 DeepSeek Flash）、显式写 `medium` 档位（不继承全局 `max`）、每次跑无状态短会话（不续旧会话）；禁止走 `praise-decide`、`praise-write-*` 等高档决策 / 界面路由，也禁止直连 Opus、GPT、Gemini 等高档订阅模型。要写代码的修复员仍按第 3 条用小档。`praise-review` / `praise-review-deep` 是独立审查链路，不随本条降档。本条是常设规定，不算第 10 条的静默降档，也不改 `sync/model-groups.routes.json`。
