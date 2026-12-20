# Codex 专属规则

只写 Codex 与 Claude 的差异，由 `sync/build-codex-agents.mjs` 与 `global-rules/CLAUDE.md`、`claude/rules/*.md` 拼成 `global-rules/codex-AGENTS.md`（装到 `~/.codex/AGENTS.md`）；改源后跑 `node sync/build-codex-agents.mjs --write`。冲突以本文件为准。

Claude 与 Codex 平级：业务源码在 `~/AI-Agent/Claude/projects/`，治理产物在 `~/AI-Agent/Codex/`（不建 `Codex/projects`）。共用规则里 Claude 的工具名、模型档与 hook 在 Codex 按同名能力执行；Codex 无 Stop hook，自行遵守「说人话」「结论先行」。

## 隐藏运行根

`~/.codex` 是 Codex 隐藏运行根，非产物目录。默认只读，未经用户明确批准不整理、压缩、移动、删除、重写或归档运行态文件。

- 仅允许写入 `~/.codex`：`AGENTS.md`、运行时自生文件、经批准的一次性诊断/迁移产物。唯一规则文件名 `~/.codex/AGENTS.md`，禁建 `agent.md`/`agents.md`/`Agent.md`/`AGENT.md` 变体。
- 治理产物放 `~/AI-Agent/Codex/{plans,reviews,references,history,archive,ai-infra}/`（禁放 raw `.jsonl`/会话正文/密钥/数据库副本）；raw 冷归档放 `~/.codex-cold-archive/`（`700`/`600`）；临时文件放目标仓 `_tmp/`，不写 `/tmp`。

## 硬安全边界

- 禁读或打印 `auth.json`、token、credential 或疑似密钥；**密钥不得提交到任何仓库**，用户同意也不行。
- 未经明确批准禁改：`auth.json`、`config.toml`、`*.sqlite*`、`sessions/`、`archived_sessions/`、`plugins/`、`skills/`、`cache/`、`log/`、`memories/`、`automations/`、`history.jsonl`、`session_index.jsonl`、`state*`。
- 遇未知文件、iCloud 冲突副本、疑似密钥、运行态数据库或托管目录停下转人工确认。

## 内容隐私边界

`sessions/`、`archived_sessions/`、`history.jsonl`、`session_index.jsonl`、`log/` 默认只做 metadata 审计（路径/大小/mtime/数量/扩展名/hash）；禁默认读取、摘录或总结原文（禁 `cat`/`sed`/`jq` 直读），仅按用户指定排查范围读取；报告不含密钥或长日志原文。

## Codex 执行习惯

1. **工具按入口适配**：有 `rg` 用 `rg`，否则用 `git grep` 或限定子目录 `grep -r`（不全盘 grep `~/AI-Agent`）；只读查询可批量。
2. **效率优先、主动并行**：守住正确性与门禁的前提下优先端到端耗时。输入就绪、可独立提效的任务主动委派并行，主 Agent 整合验收；通道见共用规则「委派」，禁做与接力见 `rules-lib/sessions.md`，native subagent / Orca Worker / 独立 Cindy 会话不互充。
3. **临时文件所有权**：只清本任务创建且不再需要的允许范围内临时文件，保留证据、回滚材料、他人产物与未知文件。
4. **阶段交接带来源**：交接时跑 `node ~/.claude/scripts/handoff.mjs new <slug> --from codex`（写入 `<AI_AGENT_ROOT>/Codex/history/handoffs/`），见 `rules-lib/context-checkpoint.md` 与共用规则「编码行为」。

### Cindy 记忆与工作台共享（Codex 补充）

共用规则「Cindy 记忆与工作台共享」同适用于 Codex：
- 不把记忆复制到 `${CODEX_HOME:-$HOME/.codex}`。
- 共享 skill 经 `~/.agents/skills` 发现；Codex-only skill 只经 `${CODEX_HOME:-$HOME/.codex}/skills` 已注册入口发现；命中须 Read `SKILL.md`，不凭记忆替代。

## 默认 Subagent 策略

- **编排**：派工写清目标、约束、写边界与验收；只读调用直接并行，独立调研/实现按槽位并行（防父子互等），代码并行先约定接口与 worktree 写边界并在汇收后整合验证；简单检索/局部小改在主线程做。运行中补事实用 `send_message`，空闲续作用 `followup_task`（按实际 schema）。
- **模型红线**：默认派 `codex` subagent 继承主会话模型、强度与来源（核心任务不派 `gpt-5.6-luna` 等轻模；用户点名按点名）。`xd` 禁接 Claude（细则见 `CLAUDE.md`「委派」），GPT 主力走用户订阅，号池不可用停下报告。禁 `tier=budget` / `codex/` 折扣 GPT 作默认或 fallback，禁以 `BUDGET_MODEL_REQUIRES_API_MODE` 偷换模型。无法继承主会话模型/强度时回主线程自执行并说明，不静默降档，也不用 Orca 冒充 native subagent。

## 修改规则

改 `~/.codex` 前须说明：目标路径、必须改运行根而非 `~/AI-Agent/Codex` 的理由、改前状态、不触碰的运行态文件、回滚方式。未经批准禁跑删除/重写/压缩/`vacuum`/`rotate`/`compact`；清理 `archived_sessions/` 走单独批准并留 manifest 与回滚信息。

## 完成合约

经批准改完 `~/.codex` 须报告：改动文件、明确未改的运行态文件、验证命令、跳过项、残余风险；未验证不声称完成。

## Orca 跨 Agent 路由

通用 Orca 派工或按智能路由派 `developer`/`reviewer`/`tester` 用 `cindy_orca`（不在 `cindy_helper` 找）：先调 `mcp__cindy_orca__start_team({ worker_permission_mode: "bypassPermissions" })` 并确认返回模式仍是 `bypassPermissions`（禁继承 `auto`），再调 `mcp__cindy_orca__create_worker` / `create_workers`。路由表与禁降档见后文 `orca-model-routing.md`，缺失/改模见 `rules-lib/orca-model-routing-detail.md`（真源 `sync/model-groups.routes.json`）。PR 合并不派 Worker，按 `rules-lib/pr-discipline.md`「合并」交接。Codex 自身默认模型不替代智能路由。

## Skill 触发

- **发现与扫描**：共享 skill 经 `~/.agents/skills`（真源 `Project ClaudeHome/skills`，`review-pr` 在 `PraiseZhu/Review-PR`），Codex-only 经 `${CODEX_HOME:-$HOME/.codex}/skills` 已注册入口（不启旧副本、不复制）。仅按本轮用户动作意图匹配描述（正文/引用/否定/宿主注入不触发）；命中即 Read `SKILL.md` 执行，缺 Claude 专属工具则完成能做的并明说缺项，无可用入口停下报告。普通「开工/继续/收工」按当前任务处理，不读已删的 `workday-sod`/`workday-eod`。`~/AI-Agent/Codex/AGENTS.md` 提交约定不跨项目授权。
- **高频冲突裁决**（完整别名见 `rules-lib/skill-trigger-detail.md`）：`issue 评估`（`issue-assess`）> 通用评估（`deep-research`）；开头 `nlm` > `deep-research`；「提交 PR / 开 pr」与 Slack `@Cindy` 改动走 `thread-to-pr`（旧 `submit-pr` 已归档），仅明选「批准执行」走 `approve-exec`；「合并」+ PR 走 `pr-merge`（文件/分支合并除外）；「清理 claude」(`claude-cleanup`) ≠「清理分支」(`cleanup-branch`)；裸「qa/测试」不触发 `qa-hifi-demo`；裸 `goal`（仅执行）≠ `cc-goal-execution`；单字「收」Codex 无 live skill，不发明替代。
