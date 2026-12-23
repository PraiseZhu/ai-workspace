# Orca 派工模型路由规则（智能路由）

派 Orca Worker 前读本文件。跨电脑新建执行会话、用户点名模型、路由缺失或改模型先读 `rules-lib/orca-model-routing-detail.md`。

2. **一律传 `model_group`**：每个 Worker 只传 `model_group: "<路由 id>"`，不同传 `agent`/`model`/`provider_id`/`agent_device_id`；强度在路由里，不另传 `effort`（用户点名除外）。可同传 `execution_device_id`（目标机缺路由直接报错，不回退）。

3. **角色 → 路由**：

   | 角色 / 任务 | 路由 id |
   |---|---|
   | lead | 逻辑 `praise-decide`，含界面/混合 `praise-decide-opus` |
   | 界面/混合 | `praise-write-ui` |
   | 逻辑 | `praise-write-logic` |
   | 小改 Worker/运维修复员（单文件几行无新逻辑，批准执行禁用） | `praise-small-ui` / `praise-small-logic` |
   | 微信/飞书 | 仅 `praise-im`（Gemini 4 Neon），失败停 |
   | reviewer：日常审查 | `praise-review` |
   | reviewer：高风险审查（安全/权限/迁移/发布与合并/跨仓大改） | `praise-review-deep` |
   | reviewer：轻审 | `praise-review-light`，缺则升标准 |
   | 测试/手测 | `praise-e2e` / `praise-handtest`（三平台同屏单发≤15分钟，见 `global-rules/testing-standard.md`） |

   Neon 主控只派 `praise-write-gpt`，不可用换 Opus 主控。按实际回执派审及登记，同模型或同 harness 拦截。Antigravity 作者按表，Codex 作者审查加 `-agy`。争议主控判，合并不派 Orca（见 `rules-lib/pr-discipline.md`）。

4. **视频工坊只用 `video-*`**（制作、验片、主控独立于 PR，Claude 仅限视频主控，细则见 `skills/video-studio/SKILL.md`「角色与路由约定」）。

7. **Worker 权限**：一律 `bypassPermissions`，禁默认 `auto`；须显式调 `start_team({ worker_permission_mode: "bypassPermissions" })`（已是 Lead 也要传）。

10. **静默降档禁令**：无用户本次点名，不得换路由、调低强度或改走 Orca 以外通道。

11. **运维定时档位红线**（2026-12-18 定）：日常运维定时与自动化（巡检、归档、记忆整理、只读检查）一律用轻量国产模型（如 DeepSeek Flash）、显式写 `medium` 档位（不继承全局 `max`）、每次跑无状态短会话（不续旧会话）；禁止走 `praise-decide`、`praise-write-*` 等高档决策 / 界面路由，也禁止直连 Opus、GPT、Gemini 等高档订阅模型。要写代码的修复员仍按第 3 条用小档。`praise-review` / `praise-review-deep` 是独立审查链路，不随本条降档。本条是常设规定，不算第 10 条的静默降档，也不改 `sync/model-groups.routes.json`。

12. **准确度零下降红线与轻审边界**（2026-12-18 定）：`praise-review-light` 只承接零运行时风险的轻档 PR（纯普通文档、纯测试或 ≤30 行非可执行静态配置），凡涉及可执行源码、`SKILL.md`、`publish/**`、`sync/**` 或安全/权限/迁移/发布/CI 一律走 `praise-review` 或 `praise-review-deep`（只能升不能降）；主力开发路由（`praise-write-ui` / `praise-write-logic` / `praise-small-ui` / `praise-small-logic` / `praise-im`）、标准强审（`praise-review`）与高风险深审（`praise-review-deep` 守死 `xhigh`）的主力强模型绝不降档、不换成轻量国产模型；`praise-decide` 默认 `xhigh`（其中 Opus 来源 `high`）。

13. Claude 只给 BUILD 主会话和 lead（`praise-decide`、`praise-decide-opus`、`video-lead`）用。主控留 30%，BUILD（`praise-build`）不限。其他路由含备用禁用 Claude。
