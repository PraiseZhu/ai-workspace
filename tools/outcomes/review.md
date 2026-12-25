# 离线决策复盘

在仓库根目录运行这一条命令。它只从本文读取合成数据并把报告写到标准输出。也可将脱敏 JSON 直接送入同一入口。

```sh
sed -n '/^```json$/,/^```$/p' tools/outcomes/review.md | sed '1d;$d' | node tools/outcomes/review.mjs
```

```json
{
  "snapshot": {
    "version":1,"now":12,"ttl":5,"checkpoint":3,
    "inventory":{"complete":true,"heartbeat":11,"ids":[1]},
    "sources":[{"source":"ledger","complete":true,"heartbeat":11,"events":[
      {"requestId":1,"linkId":1,"faultId":1,"seq":4,"goalVersion":1,"constraintVersion":1,
       "goal":"creative","expected":"preserved","actual":"preserved","evidence":"final","risk":"low"}
    ]}],
    "decisions":[{"requestId":1,"seq":1,"goalVersion":1,"constraintVersion":1,"kind":"requirement","expected":"preserved"}]
  },
  "ci":{"commits":[{"sha":"g","complete":true,"checks":[
    {"workflow":"ci","check":"unit","platform":"linux","test":"parse","status":"success"}
  ]}]},
  "delivery":{
    "now":900000,
    "requests":[{"requestId":"a","sourceId":"s","postId":"p","arrivedAt":0},
                {"requestId":"b","sourceId":"s","postId":"p","arrivedAt":0}],
    "receipts":[{"requestId":"a","seq":1,"type":"final","mainVisible":true,"substantive":true,"answerId":"one","body":"模拟答案甲"}],
    "sources":[{"sourceId":"s","complete":true,"pinned":false,"takenOver":false,"active":false,
                "protected":false,"newQuestion":false,"readback":"open"}]
  },
  "evaluation":{"now":12,"cases":[{"requestId":1,"group":"history","due":8,
    "creative":{"model":"a","aspect":"3:2","cropSquare":false},"runs":[{"plan":{"model":"a","aspect":"1:1"}}]}]},
  "audit":{"heartbeat":11,"ttl":5,"messages":["a","b"],"scores":[{"requestId":1,"final":false}]},
  "events":[{"at":0,"id":1,"action":"propose","owner":"delivery"}],
  "ticks":[291600000],
  "trial":{"days":7,"incidents":12,"adjudicated":10,"crossFault":true,
    "baseline":{"interventions":3,"wait":4,"falseBlocks":0,"cost":5,"currency":"USD","missedGoals":2},
    "candidate":{"unauthorized":false,"misattribution":false,"missedAlert":false,"wrongArchive":false,
      "interventions":2,"wait":4,"falseBlocks":0,"cost":5,"currency":"USD","missedGoals":1}}
}
```

预期看到首周周日的月度请求、b 缺答、来源保持 hold、意外裁方未通过，提交数为零。健康报告列出 delivery 缺口，建议继续观察。主干每项恢复看 checks.incidents，整体另看 overallRecovered。归档候选仍需真实回读，离线结果不能代替上线验证。

## 复盘分工与时钟

采集方提供完整脱敏快照，字段见 [案例](README.md) 和 [逐问核对](delivery-adapter.md)。独立观察方提供 audit 的检查器心跳与有效期（沿用 snapshot 时钟）、应送达请求编号、样本最终判据。缺证据先查来源。复盘方按方向、体验、风险或许可筛出需要本人决定的提案，执行方负责实施和独立验收。所有编号均为合成局部编号，不放原文或真实身份。

每次传入完整 events 和 ticks，时间为 Unix 毫秒，同刻先按数组顺序处理事实再检查。重放报告是历史视图，不是待发送队列。按决定复用正整数 id，首条定 owner，可用 incidentId 引用案例负责人。propose 可带 expires。fact 用独立事实正整数 fact 去重，major 为真表示重大风险。correct 表示本人明确纠正。采纳、拒绝、暂缓、改意分别写 accepted、rejected、deferred（带 until）、superseded，须来自独立确认。改意另开新编号。未回复不授权。

policy 默认 timeZone 为 UTC，weekday 为 Sun，hour 为 9，limit 为 3。首周取代周报，按当地日期去重。每次检查先看即时风险，再按首次出现顺序列积压。windowDays 默认 7，第二次调查（investigate），第三次提前提议（early）。纠正后复发在当日首次检查提示。remindDays 默认 7，最多再提醒一次。额度用完后，新风险与纠正后复发当天标记，拒绝后的新证据在复盘时列出。flag 只供查阅，不再催促。调用方需提供覆盖事件当天和周报时段的检查点。

## 首轮与退出

trial 用同一批次的基线和候选核对人工干预、等待、误伤、同币种成本、未达到实际目标的次数。delta 是候选减基线。没有本人反馈 userFeedback 时体验未知。本人反馈限 better、same、worse，明确变差立即撤回。四项风险均需明确为假才可建议采用。七天或二十个独立故障先到即复盘，至少十个可裁决且覆盖跨故障样本才考虑采用。目标或干预改善但有额外负担时缩小范围，其余证据不足继续观察。误指 misattribution、越权 unauthorized、漏告警 missedAlert、误归档 wrongArchive、目标退化或评测停止立即撤回候选。建议不构成授权。

未接生产。后续另获批准后核对消费者版本、首轮实收和归档回读。停用时停止调用本入口，保留原流程，按原证据复核，代码回滚只撤销本 PR。
