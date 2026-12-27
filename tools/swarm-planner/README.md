# 按交付预演分工

在仓库根目录执行 `node tools/swarm-planner/cli.mjs preview --input -`。只使用脱敏的合成输入。结果供原入口复核，不能当作授权、认领、派单或真实验收回执。

## 接入和停用

1. 原入口用 `assess(input, trustedFacts)` 取得当前归属和限制。先处理原负责人、撤回与未知回执，禁止用项目偏好补权限。
2. 调用 `compose(assessment, profile, capacity)` 预览阶段。在原入口重新核对资源、版本和授权后，方可按原有流程认领。会话请求沿用 `makeRequest`，回执不明只对账。
3. 接收方核对交付，原负责人另用 `assessCloseout` 核对本轮创建清单、实际去向和保护项。交付通过不能证明清场完成。
4. 停用时将 `profile.enabled` 设为 false。新任务返回原入口，在途任务按原归属继续，未知回执先对账。保留已交付成果和未清事项。

## 离线示例

将下面的 JSON 送到标准输入。这里的快照只模拟原入口，不能转交派发器。所有名称、目标、资源、版本和模型都用公开别名，禁止放入真实身份、路径、私有地址或自由文本材料。

```json
{
  "request": {"version":1,"requestId":"job","projectKey":"film","intent":"执行","outputs":["engineering"],"restrictions":[],"facts":{},"sourceRefs":["demo"]},
  "snapshots": [{"requestId":"job","projectKey":"film","revision":1,"target":"app","targetVersion":"v2","operation":"work","unique":true,"current":true,"owner":null,"claimChecked":true,"receipt":"unsent","intent":"执行","outputs":["engineering"],"allowed":["engineering"],"restrictions":[]}],
  "profile": {"enabled":true,"stages":[{"id":"fix","role":"engineering","dependsOn":[],"writes":["app/export"],"resources":[],"deviceNeeds":[]}]},
  "capacity": {"teams":[{"id":"one","available":true,"roles":["engineering"],"devices":[],"author":{"model":"alpha","harness":"codex"},"reviewer":{"model":"beta","harness":"agy"},"tester":{"model":"gamma","harness":"pi"}}]}
}
```

预期退出 0，返回 `suggest` 与一个阶段 fix。改成已有负责人得到 `reuse`，停用且无人认领得到 `original`，两者也退出 0。回执未知、冲突或缺证据返回 `hold` 并退出 2。错误输入、额外命令或内部失败退出 1，不回显原文。

## 调用约定

- 直接调用只接收原入口完整的 assess 返回值。工程、验证、调研、设计、影片、迁移、运维、发布依次用 engineering、qa、research、design、video、migration、ops、release。简单写作留在原入口。实际交付须与阶段角色集合一致。影片或发布与其他交付混合时沿用上游拆分要求，先单独核准。验证阶段不写源文件。
- 每阶段按示例填六个必填字段。可加 requested 指定团队、confirmedDefault 指定已确认默认、target 表示实际切换目标。团队是预留了作者、独立审查与测试的完整资源单元，复用同一单元须串行。不同单元共享的设备或席位也要放进 resources。只从可用、角色匹配、设备满足且审测各自与作者模型和引擎均不同的团队中选择，指定冲突即停。没有指定时优先已确认默认，再按输入顺序建议。
- writes、resources、target、capacity.busy 使用统一的规范化相对名称。共享源填实际源，别名先归一。共用目标只标在实际切换步骤。硬依赖优先，共用资源按拓扑顺序排队。环或缺失依赖须由原负责人重排。ready 仅指阶段依赖和资源就绪，recheck 要求重新读取当前状态，整体 hold 禁止新认领。
- profile.paths 每条列 id、当前实际 author、head、client、service、data、channel、flags、environment 和布尔 physical。发布必须按 target 覆盖目标。capacity.receipts 按路径 id 唯一，带同一组字段及实际 reviewer、tester、passed。只复核 checks 中 pending 的路径。matched 仅表示合成组合一致，真实交付另验。
- 输出 reasons 为决策原因，missing 列缺口，owner 保留原负责人，responsibilities 区分接收与清场，releaseTargets 仅列建议目标。无派发或执行选项。

用 `node scripts/test/run.mjs tools/swarm-planner/test/step-4.test.mjs` 隔离回放 B01–B14、L01–L16、R01–R04。上游测试按通过记录逐号核对，当前五项分别验证争用、组合、实测身份、多成果、停用恢复。
