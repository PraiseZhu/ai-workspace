---
name: model-spec-editor
description: Use when the user says 模型说明书 (or 改模型说明书 / 更新模型说明书 / 配置模型说明书) followed by an instruction about which model routes, agent models, or routing preferences to configure. Do not use for lead-session model switching (that is model-switch).
origin: local
---

# 模型说明书编辑

用户说「模型说明书」+ 指令时,把指令落到正确的真相源,并按纪律改、改完复读。

## 真相源(按指令内容定位,不猜)

| 用户指令涉及 | 真相源 | 改动方式 |
|---|---|---|
| Worker、批准执行会话的模型和备选 | `PraiseZhu/ai-workspace` 的 `sync/model-groups.routes.json` | 在真源改对应 `praise-*` 路由，预演并按授权同步 |
| 批准执行的执行电脑与类型映射 | `approve-exec/config/defaults.json` | 修改 `executionDevice` 或 `modelGroups`，验证生成的派发参数 |
| Orca worker 权限(bypass vs 自动审批) | Cindy `workerCreationPrefs.workerPermissionMode`（renderer localStorage；main 只镜像） | `start_team({ worker_permission_mode: "bypassPermissions" })`。禁止手改 LevelDB / Cindy 源码；`create_worker` 不收这个参数 |
| 领域任务偏好(X/Twitter 用 CLI、备选模型等)、权威顺序 | `~/.claude/rules-lib/agent-dispatch-detail.md` | Edit 追加/修改对应小节 |
| T0-T5 分类 | `~/.claude/rules/agent-dispatch.md` | Edit 分类表 |
| 原生 subagent 的 frontmatter `model` | 对应 `agents/*.md` | Edit frontmatter |
| review-pr 预扫 | 各自 `SKILL.md` / `pr-rules.json` | Edit 对应配置 |

## 执行纪律(违反任一条 = 没改对)

PR 合并按共用规则「合并」交接。

1. 用 `list_available_models` 核对目标设备上的路由、模型、来源和支持的推理档。
2. 修改智能路由定义后，用 `node sync/apply-model-groups.mjs --device <设备名> --dry-run` 核对改动范围，按授权应用，再读取目标设备的模型组验证。
3. 改 `agent-dispatch-detail.md` 或 `agent-dispatch.md` 时只引用配置真源。任务偏好写清触发条件、首选、备选及限制。
4. 返回改动前后的差异以及目标设备的实际验证结果。

## 收尾

告知改动在哪些设备生效，哪些设备还待同步。
