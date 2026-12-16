# 回放数据

按两次批准执行 run 的结构与时间线编造的只读夹具（不含真实标题、正文、提交号或设备/会话标识），供测试重跑对账器。

- `xindong__mivo-canvas-plugin__2089.json`：按多子 issue 阶段及修正子 issue 的结构编造的时间线
- `xindong__mivo-canvas-plugin__2214.json`：按 7 个并行 PR 合进集成分支的结构编造的时间线

结构（`schema: approve-exec/replay@1`）：`root`（总 issue 和评论）、`children`（每个子 issue 的状态、评论）、`prs`（每个写着「任务 issue：<子 issue>」的 PR：目标分支、合并时间、时间线事件、提交、review）、`login`（录制账号，解析时只认它发的评论）。

这里的数据符合瘦身格式（`slim: true`）：评论只留协议首行和 approve-exec 机器标记，issue 正文清空，不包含真实会话聊天记录或真实提交/评论编号。
