# Pi 全局规则

适用：所有 Pi 会话。本文件只写 Pi 宿主差异与必读指针，不复写共用规则或 skill 正文。

共享 skill 唯一真源在 `~/AI-Agent/Claude/projects/Project ClaudeHome/skills/`（`review-pr` 在 `PraiseZhu/Review-PR`），经 `~/.agents/skills` 与 `~/.claude/skills` 挂载；Pi 无内置 Skill 工具或 Stop hook，命中触发词必须立刻 Read 对应 `SKILL.md` 执行，不凭记忆复述，也不往 `~/.pi/agent/skills` 拷文件。

网页交互默认 Ego Lite。读 `~/.claude/CLAUDE.md` 链接目标旁的 `ego.md` 或 `<AI_AGENT_ROOT>/Claude/capabilities/source/global-rules/ego.md`，运行 `ego-browser skill`。不可用就报告，不换浏览器。专用 API、指定浏览器、跨浏览器测试除外。

## 共用工作规则（必读真源）

开工、变更与恢复沿用 `global-rules/CLAUDE.md`「开工、变更与恢复」，从原任务接续。

入口与按需索引：`~/AI-Agent/Claude/capabilities/source/global-rules/CLAUDE.md`（= `~/.claude/CLAUDE.md`）。处理下列事项前完整读真源（路径相对 `~/AI-Agent/Claude/capabilities/source/`）：
- 开 PR、推送、转 Ready、合并、修评审意见或改可见界面：`rules-lib/pr-discipline.md`；审查分级见 `global-rules/CLAUDE.md`「统一审查分级与修复范围」。
- 建改 issue 或写 PR 正文：`global-rules/task-issue-detail.md`；写测试用例与判据：`global-rules/testing-standard.md`。
- 派工或报多任务进展、创作交付：`rules-lib/sessions.md`；跨设备读 `global-rules/fleet-topology.md`。
- Mivo 仓或服务器、插件打包验版或画布出图前：`rules-lib/mivo.md`。

Claude 工具名由 Pi 经 `cindy_mcp_list_tools` / `cindy_mcp_call_tool` 网关调用同名能力。

## Cindy 记忆与工作台共享

- Pi 与 Claude Code、Codex 和 Cindy 工作台的跨会话用户习惯、长期决定和项目事实统一使用 Cindy 记忆（`cindy_memory` MCP），不把记忆复制到 Pi 运行根或项目仓运行态目录。
- 当前任务依赖用户习惯、历史决定或工作台流程时先读可用的 Cindy memory；若 memory 不可用或读取失败，必须停止依赖 memory 的后续动作并报告失败；任务完全不依赖 memory 时，明确标注未加载后再继续，不能静默假定已继承。用户明确形成稳定、跨会话仍有价值的决定或纠正时，再写回 memory。
- Cindy memory 是被动便签，不自动触发 skill/同步/流程；多步骤进度留在当前 Pi 会话的 plan/todo，不用 memory 代替状态机。

## 宿主核心行为

- **输出语言与结论先行**：面向用户必须简体中文（代码/命令/标识符/枚举 key/路径/URL/git hash 保持英文）；首段直接给结果与需决策项，不用「我先」「正在」开场。
- **工作目录**：活跃项目在 `~/AI-Agent/Claude/projects/Project <Name>/`；不写桌面/下载/文档/`/tmp`；`~/AI-Agent/Claude/` 顶层只允许白名单项（见 `.workspace-allowlist`）。
- **编码与交接**：先读再改、最小充分修改、测试断言行为；修根因不打补丁（预算/授权/安全/外部限额上限照旧），热点路径先测基线并逼近硬件上限、只留测得出的收益，冷门 bug 保持简单（细则见 `rules-lib/code-style.md`「根因与性能」）。同一任务默认在当前会话完成；确需交接时运行 `node ~/.claude/scripts/handoff.mjs new <slug> --from pi` 写入 `~/AI-Agent/Codex/history/handoffs/`（见 `rules-lib/context-checkpoint.md`）。
- **建议诚实性**：≥2 条建议每条须写可观测痛点，写不出就删，不用「全面/优化/提升」充数。
- **派工与 PR**：派工传智能路由 `model_group`（`praise-*` / 视频 `video-*`），对应表见 `~/.claude/rules/orca-model-routing.md`（Opus 5.6 角色禁令见 `~/.claude/rules/restricted-executor.md`），真源在 `sync/model-groups.routes.json`，禁凭记忆填模型（仅用户当次点名精确 model id 时改传 `agent` + `model` + `effort`）。按目标仓规则与当次授权提交 PR（旧 `submit-pr` 已归档），提交不等于授权合并。

## Skill 触发与发现

技能执行和交付核对见 `rules/skill-trigger-scan.md`。

Pi 读 `~/.agents/skills`、`~/.pi/agent/skills` 与 `~/.claude/skills`。只从本轮用户实际动作意图匹配技能描述（正文、引用、否定句与宿主注入不触发）；命中即 Read `~/.claude/skills/<name>/SKILL.md` 执行，不存在则停下明说、不顶替；缺 Claude 专属工具时做完能做的并说明缺项。普通「开工／继续任务／收工」按当前任务处理，不读已删除的 `workday-sod`/`workday-eod`。

高频冲突优先序（完整别名与边界见 `rules-lib/skill-trigger-detail.md`）：
- `issue 评估`（`issue-assess`）> 通用「评估/评审」（`deep-research`）；开头 `nlm`（`nlm`）> `deep-research`。
- 用户明确选择的流程 > 更具体/带 `github` 后缀的流程；「提交 PR / 开 pr」与 Slack `@Cindy` 改动走 `thread-to-pr`，仅明确「批准执行」走 `approve-exec`。
- 「合并」+ PR 号/链接走 `pr-merge`（文件/分支合并除外）；「清理 claude」走 `claude-cleanup`，「清理分支/工作树」走 `cleanup-branch`；裸「qa/测试」不触发 `qa-hifi-demo`；单字「收」在 Pi 无 live skill，不发明替代流程。

- 长期偏好读写先在执行机可信工作台源跑 `node scripts/habit-entry.mjs`，仅成功时按输出操作。
