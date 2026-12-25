# 逐问回执的只读适配

在仓库根目录用 Node 的模块模式运行下面的合成示例。函数只比较快照，不发送、不写回、不调用归档工具。真实消费者尚未接入。

```js
import { deliveryOutcome } from './tools/outcomes/delivery.mjs'
import { readFileSync } from 'node:fs'
const doc = readFileSync('tools/outcomes/delivery-adapter.md', 'utf8')
const snapshot = JSON.parse(doc.match(/json\n(\{[\s\S]*?\n\})/)[1])
const result = deliveryOutcome(snapshot)
console.log(result.gaps, result.sources)
```

合成输入如下。

```json
{
  "now": 900000,
  "requests": [
    {
      "requestId": "a",
      "sourceId": "s",
      "postId": "p",
      "arrivedAt": 0
    },
    {
      "requestId": "b",
      "sourceId": "s",
      "postId": "p",
      "arrivedAt": 0
    }
  ],
  "receipts": [
    {
      "requestId": "a",
      "seq": 1,
      "type": "final",
      "answerId": "m/1",
      "mainVisible": true,
      "substantive": true,
      "body": "结论是先复核，再处理。"
    }
  ],
  "sources": [
    {
      "sourceId": "s",
      "complete": true,
      "pinned": false,
      "takenOver": false,
      "active": false,
      "protected": false,
      "newQuestion": false,
      "readback": "open"
    }
  ]
}
```

预期仅 b 缺答，来源 s 保持原状。下游读取 gaps 中的 requestId 和 status，以及 sources 中的 sourceId 和 archive（hold、candidate 或 archived）。

## 映射与迁移

- 将所有批次的来源问题逐问编号，保留 postId。同帖追问也给新 requestId。按接收时间 arrivedAt 排序，now 与到达时间均为毫秒，禁止用帖子发布时间。静默满 15 分钟或距首问满 60 分钟就封批。
- 旧链接规范化为 postId，旧回执传 {postId}。保留原账，即使只匹配一问也先核正文。旧回执只传 postId，原始元数据留在原账。查不到对应问题或新格式缺请求编号时整份快照报错，保持原状，补齐清单或修正映射再重放。
- 新回执以 requestId 关联，seq 是请求内从 1 开始的单调版本，重试复用原版本。type 可为 ready、blocked、queued、sending、unknown 或 final。按原版本完整重放。final 只接受已复核的主对话可见答案。由调用方核对问题与正文确实对应，填写 mainVisible 和 substantive，body 传脱敏答案片段。answerId 标识消息内独立答案段，同一段不得多用。
- sources 按来源提供最新回读，complete 表示请求和活动清单完整。逐项映射置顶、接管、活动、保护和新增提问。readback 取 open 或 archived，不能用完成标记、工具成功或变更数代替。候选执行前须重新核对全量快照。
- gaps 仅供复查，不是补发队列。排队、在途或结果不明时先查原投递，不以超时推断失败。核实确实漏答后，消费者应按请求原子占位并沿用幂等键，复读主对话后再追加 final。

先对同一份脱敏快照并排比较旧结果与逐问结果。发现误认、重复投递风险或保护失效就停止采用新判断，恢复原消费者读取原账。无需删除历史或回写状态。
