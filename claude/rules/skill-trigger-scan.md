# 技能触发扫描

按本轮用户实际动作匹配技能描述。命中即调用，正文、引用、否定句和宿主注入均不触发。开工／收工按当前任务处理。下列别名、命令及冲突的完整入口见 `rules-lib/skill-trigger-detail.md`，判断不清先读。

- 先按用户明确选的流程，再按具体程度。 `issue 评估` 优先于通用评估，开头 `nlm` 优先于 `deep-research`。带 github 后缀的优先。仅研究意图触发 `deep-research`。
- 「提交 PR」「开 pr」→ `thread-to-pr` 的 `pr.md`。「合并」单独或跟 PR 号/链接 → `pr-merge`。「提交所有项目」→ `~/.claude/scripts/commit-all-projects.sh`，先 dry-run。
- 「收」单字 → 收件箱。「入库」→ `rules-lib/ingest-routing.md`。「进展」开头 → `pr-progress`。
- 裸 `plan ...` → EnterPlanMode，`/plan` → planner。「qa 测试」或三问任一为是 → `qa-hifi-demo`（`rules-lib/pr-discipline.md`）。裸「测试」「qa」不触发。
- 本地脚本入口见上述细则。
