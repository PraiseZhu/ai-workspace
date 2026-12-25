# 离线案例回放

从 `./evidence.mjs` 导入同步纯函数 `eventsV1`。每次传入完整快照，重启后重放同一份输入即可。仅使用合成或已脱敏的局部编号，禁止用真实账号、工单号或原文替代。采集方负责独立列出请求、统一逻辑时钟和事故类别，复盘方只核对事实。执行方负责后续处理和独立验收。

```js
const result = eventsV1({
  version: 1, now: 12, ttl: 5, checkpoint: 3,
  inventory: { complete: true, heartbeat: 11, ids: [1, 2] },
  sources: [
    { source: 'ledger', complete: true, heartbeat: 10, events: [
      { requestId: 1, linkId: 8, faultId: 2, seq: 4, goalVersion: 1,
        constraintVersion: 1, goal: 'delivery', expected: 'delivered',
        actual: 'missing', evidence: 'receipt', risk: 'high' }
    ] }
  ],
  decisions: [{ requestId: 1, seq: 1, goalVersion: 1, constraintVersion: 1,
    kind: 'requirement', expected: 'delivered' }]
})
```

结果含 `version: 1`、`status`（complete 或 unknown）、`checkpoint`、`requests`（每项含 requestId、events、gaps）、`incidents`（每项含 incidentId、requestId、owner、events、recovered、recurrence）和 `failureCount`。例中第二个请求完全漏登。来源清单须包含所有预期来源，失联也须传入缺页标记。未知时保留旧检查点，故障数为 null。

请求编号独立于链接。同一请求同类故障从首次失败持续到有最终证据的恢复，复发另编号。处理方按目标固定，不按上报先后分配。任何输出均不授权写操作。发现误归因、泄露或重复处理时停止使用结果，撤回本模块并用原流程重新核查。
