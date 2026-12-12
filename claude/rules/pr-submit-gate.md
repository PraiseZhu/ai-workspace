# PR 提交与授权边界

合并标准与授权见 `rules-lib/pr-discipline.md`。

## 按目标仓执行

- 读取目标仓当前规则、PR 模板和实际 CI／分支保护要求，按改动影响完成相关验证。项目明确要求的 review、E2E、安全检查和用户当次指定流程仍须执行。
- 测试、文档、配置和功能改动都按实际 diff 判断风险；不以标题替代判断，不为普通小改强加审查席位。只读评审可以报告失败或未验证项，不必先修改才能评审。
- 普通开 PR 不要求 task-priority manifest；仅用户明确选 `approve-exec` 时守其门禁（「提交 PR / 开 pr」见 `thread-to-pr` 技能）。
- 草稿 PR 按用户或目标仓要求开启。Mivo 新旧仓的 Draft 与转 Ready 门禁见 `rules-lib/mivo.md`。转 Ready 和合并须有当次授权。

## 授权和完成

- 只处理当次授权的仓库、分支／PR 和动作；同一任务内已覆盖的授权不重复确认。提交 PR 不自动授权合并、部署、force push 或修改其他仓库。
- 批量合并与合并授权见 `rules-lib/pr-discipline.md`「合并」。
- 如有委派，只传递本任务真实适用的检查和边界；派发不等于完成。
