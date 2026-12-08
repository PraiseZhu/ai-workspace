# 版本管理

- 所有改动走任务 issue + 分支 + PR，`personal-ci` 全绿并满足 `local-review` 档位后 squash 合并至 `main`。
- PR 合入后，由 `m4-pro`「工作台同步管家」（`sync/sync-fleet.mjs`）自动向 5 台个人工作机与双云网关拉齐并装配。
- 提交作者统一使用 `PraiseZhu <290989140+PraiseZhu@users.noreply.github.com>`；密钥与本机运行态由 `.gitignore` 与 CI 路径门禁拦截，绝不入库。
