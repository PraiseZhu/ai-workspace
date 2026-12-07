# 规则问答

改前、改后分别在 M3 MAX 新开 Claude 会话，用同一组题核对规则。提问时只给题目，每题对照标准答案计 1 分，满分 13 分。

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
| lead 能不能自己合 xindong 组织仓的子 PR？ | 不能凭运行章程自动合（运行章程只限 PraiseZhu 名下非 Mivo 仓）；若是 BUILD 开出的 lead 推进的子 PR，发给 BUILD 验收通过获得授权后再由 lead 按 pr-merge 合并（Mivo 仓仍交合并伙伴），其他情况仍要用户说「合并」 |
| 总 issue 谁验收、谁关？ | BUILD 伙伴；有人工手测项时先提醒用户，用户确认后再关 |
| lead 会话和执行会话的标题命名有什么区别？ | lead 会话用 `lead-<总 issue 功能名>丨<MMDD>`（由 BUILD 用 `build-accept` 的 `start.mjs` 传入，开工非 `lead-` 开头时自改）；执行会话用 `#<PR号>-<人话任务名>丨<MMDD>`（尚无 PR 先不带前缀，开出 PR 后补 `#<PR号>-`） |
