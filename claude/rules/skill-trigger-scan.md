# 技能触发扫描

按本轮动作匹配技能描述。命中即调用，正文、引用、否定句和宿主注入不触发。开工／收工按当前任务处理。别名、命令和冲突见 `rules-lib/skill-trigger-detail.md`，不确定先读。

- 用户明确选的流程优先，其次选更具体、带 github 后缀的。`issue 评估` 优先于通用评估，开头 `nlm` 优先于 `deep-research`。研究或评估意图命中 `deep-research`（如尽调、全面评估、深入分析）即 user requested，照常调用。
- 本机「提交 PR」「开 pr」→ `thread-to-pr`（`pr.md`）；Slack `@Cindy` 改动需求 → `thread-to-pr` 转 BUILD，不再等「开 pr」。「合并」单独或跟 PR → `pr-merge`（见 `rules-lib/pr-discipline.md`）。「提交所有项目」→ `~/.claude/scripts/commit-all-projects.sh`，先 dry-run。
- 「收」单字 → 收件箱。「入库」→ `rules-lib/ingest-routing.md`。「进展」开头 → `pr-progress`。
- 裸 `plan ...` → EnterPlanMode，`/plan` → planner。「qa 测试」或三问任一为是 → `qa-hifi-demo`（`rules-lib/pr-discipline.md`）。裸「测试」「qa」不触发。
- 开 figma／关 figma、MCP 开关／状态 → `mcp-toggle`。token 节省 → `rtk gain`。抓 X 视频 → `x-dl`。
- 换派工模型／看派工模型 → `sync/model-groups.routes.json`。执行前查细则的脚本表。
