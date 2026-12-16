# issue-assess

触发词：**issue 评估**。提供 GitHub issue URL 和可读代码仓库，即可生成有来源、适用条件和未知边界的本地评论草稿。

示例：`issue 评估 https://github.com/OWNER/REPO/issues/123`。

评估由独立 Codex agent 执行。当前 Cindy 环境首选 GPT-6 Luna / max / 用户自己的 GPT 订阅（`art-cindy`，不走 Cindy AI）；调用者负责准备材料及关键结论反证核验。具体模型路由和替代规则见 [独立执行约定](references/independent-runner.md)。

功能包括固定源码 SHA 与现场说明、讨论/PR review 取数、关键判断和行动的证据关联、来源短引及状态校验、自动版本化输出和简短摘要。默认不修复产品、不发 GitHub/Slack 评论。

需要 Node >=22、Git，以及已认证的 GitHub CLI。脚本没有 npm 依赖；`npm test` 运行本地验证。操作方法见 [SKILL.md](SKILL.md)，接口见 [产物契约](references/assessment-contract.md)。

本版 context 使用 schema_version 2、assessment 使用 schema_version 3，评论按 Cindy 官方 issue 评估的版式渲染（判断 → 行动 → 依据 → 基线收尾）；旧稿保留，重新生成新稿，不原地覆盖。格式/引用/版式校验通过不代表推理或产品行为已验证，也不保证与任何机器人原评的结论完全一致。
