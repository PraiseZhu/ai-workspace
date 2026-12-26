# 从选稿到原样片升档

在仓库根目录运行 `node skills/mivo/scripts/kling-sample.mjs < request.json`，或导入同步函数 `evaluateKlingSample(input)`。只检查传入的快照，绝不发单。以下字段是本地适配约定，不能据此推断线上能力。

## 规划与看样

输入 `{"schema":"kling-sample/v1","media":…}`。media 按 [media-plan/v1](../references/media-plan.md) 填写。选择画布原件，保留选中子图号、不可变资产编号和原件指纹。intent 用 canvas、sample、4.5 Preview，能力须明确为 Mivo Kling 同版本。首帧 first，可追加 last，画幅 adaptive。纯文本时按实际支持的画幅填写。样片默认建议 5 秒，支持 3–45 整秒，固定 480P。能力必须独立证实同组设置。不要传 draft 或音频开关。

inspect 只看计划。reserve 沿用媒体计划的授权和原子占位条件。样片回读完成后，将实际计划写入 media.receipt.plan，状态为 completed。给用户看指定格的样片，单独说明正片目标、费用和有效期。没有原片升档动作就停下说明限制。改提示词、选图或时长要另建样片、重新看样和确认。过期也不能自动重拍。

## 升档与对账

在原输入外层补充以下字段。所有时间为可信时钟的毫秒时间戳，费用沿用实例计费单位。缺证据不推断。

- sample 为首次收取时保存的不可变记录，含 id、cell、account、expiresAt 和冻结的 plan。source 由 sampleId、cell、account、instance 组成，分别对应样片编号、格、账号和实例。各步来源必须独立读回。
- current 为当前格快照，含 source、replaced（须明确为 false）、upgrade（当前入口有原片升档动作时为 true）和 quote。报价含唯一 id、正整数 fee、expiresAt 和 resolution。当前工作流只核验 1080P 正片。now 必须早于样片及报价到期时间。
- confirmation 是用户针对本次报价的独立确认，含唯一 id、source、quote、viewed 和 approveCharge，后两项都须为 true。不要从样片授权推断收费确认。
- state 是按来源持久保存的记录。首次登记为 `{source,status:"new"}`。reserve-upgrade 仅允许申请占位。调用方必须原子核对当前格版本、来源、报价和有效期，将 new 改为返回的 pending 并唯一消费确认编号。仅写入胜者可用同一幂等键调用一次。缺少原子存储或记录丢失就停，不凭空重建 new。
- 回放传入已保存的 state。receipt 含 source、confirmationId、quoteId、jobId 和 status。accepted 表示已受理，upgrading 表示处理中，failed 保留样片并停止。completed 须另有 output，含新原件 id、原样片 source、实际回读的 resolution，且 current.outputId 指向该原件。verified 只证明回填证据一致，仍须独立验片。

每次读取 action 和 differences。submitted 恒为 false。reconcile 只查原单。stop 停止操作，nextState 为空时保留旧状态。过期后仍可核对已发出的订单。退出码 0 仍需看动作，1 代表差异，2 代表解析或执行错误。异常、无输出或来源不一致均禁止重发。

用 `node --test skills/mivo/tests/kling-sample.test.mjs` 回放合成样例。历史订单仍按[工坊原有约定](../../video-studio/docs/mivo-sample.md)执行。
