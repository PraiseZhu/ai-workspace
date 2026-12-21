# 独立 Codex 执行约定

这是 Cindy 环境中的调用约定，不是已部署的自动调度器。生成评论始终在独立 Codex worker；主会话准备资料并验收。当前已是受派执行者时不创建下一层 worker。

## 模型与身份

首选执行配置：`agent=codex`、`model=gpt-6-luna`、PC 上用户自己的 GPT 订阅（见 `sync/model-groups.routes.json` 中的 `openai-sub-*`）、`effort=max`。全网底线：GPT 主力继续走用户订阅（PC OpenAI）；Cindy AI（`xd`）严禁接 Claude，允许跑国模及经实测放行的非 Claude 模型（四云主机中仅 `SG-Google` `praise-cloud-sg` 与 `SG-Cindy` `cindy-sg-cindy` 可跑 `xd` 国模，其中 `SG-Cindy` 走 `domesticOnly` 国模白名单）。这只记录执行选择，不意味着已证明与 Cindy 原评全面等价。

需要做便宜候选对照时，使用用户已点名且 Host 实际提供的 `deepseek/deepseek-v4.1-flash` 或 `z-ai/glm-5.3-flashx`，走 Codex / xd / max（国模，符合 Cindy AI 规则）。它们必须分别有试跑证据，不能用一个模型的通过结论替另一个背书。

派工遵循 [Orca 路由流程](../../orca-fanout/references/routing-detail.md) 的点名模型入口。此技能的评估依赖精确模型对照，先核对指定配置在实时清单可用，再传对应模型、来源和 `max`，并显式确认 Worker 权限模式。

若当前入口不能明确指定 Codex/model/provider/effort，报告具体能力缺项；不得用继承未知模型的 native subagent、另一个 harness 或未授权通路冒充。本轮用户另有明确选择时以用户为准。

## 派工最少内容

给 worker：实际 issue URL、该技能路径、冻结 context 路径、只读仓库和 SHA、同任务的输出根目录。说明 allowed read/write 范围；只读代码，不执行产品，不外发评论，不能读参考答案或其它候选。

输出根目录由调用者创建并归本任务所有。允许其中 `assessment.json`、`receipt.json` 及 `rendered-01/`、`rendered-02/` 等版本子目录内的四种固定产物（assessment/comment/summary/validation）；全部路径使用绝对路径；校验提供 --task-dir /absolute/task，自动分配新版本目录，路径不允许越出该根。没有业务代码修改，不为了生成草稿建立 Git 分支或 commit。

调用者仅负责准备和验收；worker 必须自己读取原始材料、调查源码、生成评估并跑校验。需要改技能时由主会话修改，固定新版本后再开始下一波，不能在同一比较波次中途改技能。

## 收口与实质检查

- 核实 Host 返回的 harness、model、effort，保留派工 provider 参数；worker 自报不单独作为路由证明。
- 校验最终 `assessment.json` 与渲染目录封存副本/validation hash 一致。`done` 状态不等于所有文件已交付。
- schema v3 的 decision_basis、action.basis 和每条依据的 finding_indexes 把总判断、行动和依据对应到核实项；调用者核对 countercheck 中的反例、其它入口和版本差异。scene 未确认的部署/配置不能在首段改写为已证实。
- 引用存在不证明推理正确。对决定性结论、条件、恢复/兼容行为和下游消费者做实质检查，不能只看测试数或 coverage 自报。
- 发现遗漏时，给出需要补查的问题和证据缺口，重验到新输出版本。若来自参考答案的反馈已告知生成者，应记为带反馈回归，不再称盲测；不得输入原评让模型照抄后报独立一致。
- 对照基准或源材料缺失时返回待核实，不能编造“100%”。任何发表、加标签、review、合并及部署都需要对应动作授权，本技能默认只交草稿。
