# issue-assess 工程约定

本技能位于工作台仓 Project ClaudeHome（`PraiseZhu/ai-workspace`）下的 `skills/issue-assess/`，改动统一在该仓开分支提 PR。

- 入口是 SKILL.md，触发短语为“issue 评估”。行为契约见 references/assessment-contract.md。
- 只用 Node 内置模块；验证运行 npm test。修改技能后另做独立真实 issue 回放，明确它不是产品运行验证。
- 本地输入、评论草稿、模型回执放 _tmp/，不提交原始 issue 材料、个人路径或凭据。
- 本目录与 `~/.claude/skills/issue-assess` 同源直连（单源无双份）；不自动改全局模型路由。
- 提交中文消息，按总仓 VERSIONING.md 做文件范围、敏感内容和数量检查。
- 校验器只证明结构、快照一致和来源定位；不得声称自动证明推理正确或所有 issue 100% 正确。
