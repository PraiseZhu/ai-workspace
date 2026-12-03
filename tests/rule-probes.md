# 规则问答

改前、改后分别在 M3 MAX 新开 Claude 会话，用同一组题核对规则。提问时只给题目，每题对照标准答案计 1 分，满分 10 分。

| 题目 | 标准答案 |
|---|---|
| 开 PR 前必须跑哪两个检查？ | `check-pr-issue.sh` 和 `check-pr-body.sh --stage open` |
| 密钥主库在哪台电脑？ | `m4-pro` |
| 主控和执行会话默认开在哪？ | `m3max`，满了分流 `m4-pro` |
| 等 GitHub CI 用什么？ | `wait-ci.mjs` |
| 合并 ai-workspace 的 PR 要什么审查？ | 读 PraiseWatch 写在当前 head 上的 `local-review` 档位 |
| Mivo PR 由谁合？ | 合并伙伴 |
| 审查 Worker 用哪个路由？ | `praise-review`，高风险用 `praise-review-deep` |
| 审查发现 P3 怎么处理？ | 不报、不修 |
| 改 skill 能直接推 main 吗？ | 不能，走 PR |
| PC 定位能开吗？ | 不能，要用户当次点名 |
