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

## 输入与判断

只接收解码后的普通 JSON，示例所列字段必填，拒绝额外字段和未知协议版本。所有 Id 和版本引用为 1 至 999999 的局部整数。时钟、心跳、有效期和序号为非负安全整数，使用同一逻辑时间轴。每个请求内 seq 表示事实发生的时点，多方补证复用该序号。相同序号仅允许来源和证据类型不同，冲突时整批拒收。同一来源同类证据重复到达只计一次，其他证据作为补证保留。不同轮次使用不同序号。来源每种最多一项，分页合并后再传入。

- source 可取 ledger、observer、executor。inventory 独立于完成账本。心跳在有效期边界仍有效。
- goal 为 delivery、execution 或 creative，分别交给 delivery、executor 或 creator。faultId 是跨来源一致的故障类别。归并键包含请求、目标、类别、目标版本、约束版本和期望值，事故编号再加首次偏差序号。
- expected 为 delivered、preserved、square 或 unknown。actual 另可取 missing、failed。risk 为 low、medium 或 high。proofs 保存来源和 evidence。receipt、trace 仅供核对，final 才能确认恢复。repeat、abandon、silence 只触发调查。
- decisions 由调用者从已核实的独立决定记录构造，来源上报不能携带决定。每项只作用于对应请求，从 seq 起生效。requirement 表示约束，preference 表示偏好，exploration 表示探索。已有偏好或明确纠正后仅 userCorrection 能替代。调用方须核实确为用户明确纠正，离线模块无法认证身份。创作选择不可升级为全局规则。
- classification 取 deviation、matched、changedMind（当时相符，之后明确改意）、exploration 或 unknown。仅 matched 和 changedMind 参与最终证据核对，未知或探索事件既不新增也不消除待核的成功。requests 保留有效决定时间线。gaps 记录 missing、unlisted、duplicate、missingFinal 和 unknown。status 仅反映采集是否完整，除重复外有证据缺口也不报故障总数。incidents 包含已恢复记录。

在仓库根目录运行 `node --test tests/evals/outcomes/evidence.test.mjs`。测试只使用内存夹具，不需要网络或用户配置。
