# Orca 派工模型路由规则（智能路由）

派 Worker 前必读。跨机建会话、点名、缺路由或改模型先读 `rules-lib/orca-model-routing-detail.md`。

2. Worker 只传 `model_group: "<路由 id>"`，不同传 `agent`/`model`/`provider_id`/`agent_device_id`；强度在路由里，不另传 `effort`（用户点名除外）。可同传 `execution_device_id`（目标机缺路由直接报错，不回退）。

3. 角色路由：

   | 角色 / 任务 | 路由 id |
   |---|---|
   | lead | `praise-decide` |
   | 界面/混合 | `praise-write-ui` |
   | 逻辑 | `praise-write-logic` |
   | 小改 Worker/运维修复员（单文件几行无新逻辑，批准执行禁用） | `praise-small-ui` / `praise-small-logic` |
   | 微信/飞书 | 仅 `praise-im`（Gemini 4 Neon），失败停 |
   | reviewer：日常审查 | `praise-review` |
   | reviewer：高风险审查（安全/权限/迁移/发布与合并/跨仓大改） | `praise-review-deep` |
   | reviewer：轻审 | `praise-review-light`，缺则升标准 |
   | 测试/手测 | `praise-e2e` / `praise-handtest`（三平台同屏单发≤15分钟，见 `global-rules/testing-standard.md`） |

   GPT 禁当 `praise-decide` 的 PR 总单主控。独立逻辑单走 `praise-write-logic`，可用 GPT。Decide 顺序为Opus 5.5 high（合并池）→ Neon xhigh → 谷歌订阅 Opus 5.5 high。两种 PC 主控只派 `praise-write-logic`，失败等原生 5.5。仅原生 5.5 主控可在逻辑派单失败后改派 `praise-write-ui`。据回执派审登记，禁同模型或同 harness。Antigravity 作者按表，Codex 作者审查加 `-agy`。争议主控判，合并不派 Orca（见 `rules-lib/pr-discipline.md`）。

4. **视频工坊只用 `video-*`**（独立于 PR，禁 Claude/Opus 5.6，见 `skills/video-studio/SKILL.md`「角色与路由约定」）。

7. **Worker 权限**：一律 `bypassPermissions`，禁默认 `auto`；须显式调 `start_team({ worker_permission_mode: "bypassPermissions" })`（已是 Lead 也要传）。

10. 无用户本次点名，不得换路由、调低强度或改走 Orca 以外通道。

11. **运维定时档位红线**：巡检、归档、记忆整理和只读检查一律用轻量国产模型，核实目标机支持后显式写 `medium` 档位，每次新开无状态短会话。仅两条既有 PR 对账用本机 `pi / xd / moonshotai/kimi-k3.2-flash / medium`。不继承全局 `max`，禁止走 `praise-decide`、`praise-write-*`，禁止直连高档订阅模型。修复开发用小档。`praise-review` / `praise-review-deep` 独立审查链路不随本条降档。不改 `sync/model-groups.routes.json`。

12. **准确度零下降红线与轻审边界**（2026-12-18 定）：`praise-review-light` 只承接零运行时风险的轻档 PR（纯普通文档、纯测试或 ≤30 行非可执行静态配置），凡涉及可执行源码、`SKILL.md`、`publish/**`、`sync/**` 或安全/权限/迁移/发布/CI 一律走 `praise-review` 或 `praise-review-deep`（只能升不能降）；主力开发路由（`praise-write-ui` / `praise-write-logic` / `praise-small-ui` / `praise-small-logic` / `praise-im`）、标准强审（`praise-review`）与高风险深审（`praise-review-deep` 守死 `xhigh`）的主力强模型绝不降档、不换成轻量国产模型（例外：执行 PR 的 GPT-6.3 Astra，即 `praise-write-logic`、`praise-write-ui` 的 Astra 候选，按用户 2026-12-25 点名用 `medium`，Neon 等其余主力候选不降）；`praise-decide` 默认 `xhigh`（其中 Opus 来源 `high`）。主力不可用时，标准审和深审均认可本路由配置的兜底候选（2026-12-26 用户定），主力仍守原档位。

13. Claude（仅限 Opus 5.5）只给 BUILD 主会话（`praise-build`）和 PR lead（`praise-decide`）用；BUILD 默认用原生 Opus 5.5 xhigh，本人可手选 max，备用 Neon 仍只用 xhigh。其余含 `video-lead` 及备用禁 Claude；Opus 5.6 禁任 BUILD、主控、导演、调度、独立审查与终验（`rules/restricted-executor.md`）。
