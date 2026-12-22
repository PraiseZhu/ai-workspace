# Orca 派工模型路由规则（智能路由）

派 Orca Worker 前读本文件。跨电脑新建执行会话、用户点名模型、路由缺失或改模型先读 `rules-lib/orca-model-routing-detail.md`。

2. **一律传 `model_group`**：每个 Worker 只传 `model_group: "<路由 id>"`，不同传 `agent`/`model`/`provider_id`/`agent_device_id`；强度在路由里，不另传 `effort`（用户点名除外）。可同传 `execution_device_id`（目标机缺路由直接报错，不回退）。

3. **角色 → 路由**：

   | 角色 / 任务 | 路由 id |
   |---|---|
   | BUILD 主会话 | `praise-build`（换岗另行启用） |
   | 主控（lead）会话 | 全逻辑用 `praise-decide`，有界面或混合用 `praise-decide-opus` |
   | developer：主控实际为 Neon | 只用 `praise-write-gpt`，不可用时换 Opus 5.6 主控 |
   | developer：写界面或混合 | `praise-write-ui` |
   | developer：写逻辑 | `praise-write-logic` |
   | developer：小改动（单文件几行、无新逻辑） | `praise-small-ui` / `praise-small-logic`（仅限临时小改 Worker 与运维修复员；批准执行会话按执行类型用写档，不降小档） |
   | 微信、飞书交来的活 | `praise-im`（仅 Gemini 4 Neon，不可用报错不换模） |
   | reviewer：日常审查 | `praise-review` |
   | reviewer：高风险审查（安全/权限/迁移/发布与合并/跨仓大改） | `praise-review-deep` |
   | reviewer：轻审（边界见第 12 条） | `praise-review-light`（未同步时回退 `praise-review`，只能升不能降） |
   | tester：e2e / 电脑操控手测（三平台） | `praise-e2e` / `praise-handtest`（同屏单发、限 15 分钟，见 `global-rules/testing-standard.md`） |

   合并不派 Orca（按 `rules-lib/pr-discipline.md`「合并」）；无裁决档（争议由主控判）；表中审查路由适用于 Antigravity 作者。Codex 作者按同档路由加 `-agy`，两边备用均为 Pi 国产模型。派前核对作者实际型号，登记前再核实际双方，同模型或同 harness 都拦截。

4. **视频工坊只用 `video-*`**（不与 PR 路由混用、不借 `praise-*`，细则见 `skills/video-studio/SKILL.md`「角色与路由约定」）。

7. **Worker 权限**：一律 `bypassPermissions`，禁默认 `auto`；须显式调 `start_team({ worker_permission_mode: "bypassPermissions" })`（已是 Lead 也要传）。

10. **静默降档禁令**：无用户本次点名，不得换路由、调低强度或改走 Orca 以外通道。

11. **运维定时档位红线**（2026-12-18 定）：日常运维定时与自动化（巡检、归档、记忆整理、只读检查）一律用轻量国产模型（如 DeepSeek Flash）、显式写 `medium` 档位（不继承全局 `max`）、每次跑无状态短会话（不续旧会话）；禁止走 `praise-decide`、`praise-write-*` 等高档决策 / 界面路由，也禁止直连 Opus、GPT、Gemini 等高档订阅模型。要写代码的修复员仍按第 3 条用小档。`praise-review` / `praise-review-deep` 是独立审查链路，不随本条降档。本条是常设规定，不算第 10 条的静默降档，也不改 `sync/model-groups.routes.json`。

12. **准确度零下降红线与轻审边界**（2026-12-18 定）：`praise-review-light` 只承接零运行时风险的轻档 PR（纯普通文档、纯测试或 ≤30 行非可执行静态配置），凡涉及可执行源码、`SKILL.md`、`publish/**`、`sync/**` 或安全/权限/迁移/发布/CI 一律走 `praise-review` 或 `praise-review-deep`（只能升不能降）；主力开发路由（`praise-write-ui` / `praise-write-logic` / `praise-small-ui` / `praise-small-logic` / `praise-im`）、标准强审（`praise-review`）与高风险深审（`praise-review-deep` 守死 `xhigh`）的主力强模型绝不降档、不换成轻量国产模型；`praise-decide` 默认 `xhigh`（其中 Opus 来源 `high`）。

13. **Claude 只给 BUILD 主会话和 lead（`praise-decide`、`praise-decide-opus`）用**。主控保留 30% 额度，BUILD 的 `praise-build` 不设保底；其余派工、定时任务、其他伙伴和 GitHub 跟进均不用 Claude，后备模型也遵守这条限制。四云底线见 `CLAUDE.md`「委派」。
