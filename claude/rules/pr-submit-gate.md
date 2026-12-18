# PR 提交与授权边界

合并标准与授权见 `rules-lib/pr-discipline.md`。

- **按目标仓执行**：遵循目标仓规则、PR 模板、CI/分支保护及项目要求的 review/E2E/安全检查；按实际 diff 判风险，不为普通小改强加审查席位；只读评审可报告未验证项。普通开 PR 不要求 task-priority manifest，仅用户选 `approve-exec` 时守其门禁（「提交 PR / 开 pr」见 `thread-to-pr`）。
- **Draft 与授权**：按用户或目标仓要求开 Draft（Mivo 门禁见 `rules-lib/mivo.md`）。只处理当次授权的仓库、分支/PR 和动作；提交 PR 不自动授权转 Ready、合并、部署、force push 或改其他仓。委派不等于完成。
