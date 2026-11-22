# Git 工作流

## 提交消息格式
```
<类型>: <描述>

<可选正文>
```

类型：feat, fix, refactor, docs, test, chore, perf, ci

归属与提交格式服从当前仓和宿主实际约定，不根据静态说明推断隐藏配置，也不擅自修改配置。

## Pull Request 工作流

仅当前任务明确授权创建／更新该仓 PR 时：
1. 分析完整提交历史（不仅是最新提交）
2. 使用 `git diff [base-branch]...HEAD` 查看所有更改
3. 起草全面的 PR 摘要
4. 写实际执行的检查、结果及未验证项；有待办才列 TODO，不为填模板制造未完成事项
5. 新分支需要推送且已获该动作授权时，按仓约定设置 upstream；PR 工作流不自动授予 push 权限

> 对于 git 操作之前的完整开发流程（规划、TDD、代码审查），
> 参见 [development-workflow.md](./development-workflow.md)。
