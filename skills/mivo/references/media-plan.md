# media-plan/v1 离线契约

在仓库根目录运行下例。也可以从 `skills/mivo/scripts/media-plan.mjs` 导入同步函数 `evaluateMediaPlan(input)`。两者只读，不访问服务、文件素材或任务库。

```sh
node skills/mivo/scripts/media-plan.mjs <<'JSON'
{
  "schema":"media-plan/v1",
  "intent":{
    "id":"demo","text":"无人夜景","task":"concept","channel":"canvas",
    "instance":"synthetic","version":"9","refs":[
      {"id":"camera","number":1,"role":"composition","sha256":"1111111111111111111111111111111111111111111111111111111111111111"},
      {"id":"look","number":2,"role":"style","sha256":"2222222222222222222222222222222222222222222222222222222222222222"}
    ],
    "boundary":"保留机位","exactLogo":false,"ratio":"9:16","count":4,
    "fee":2,"visibility":"private","stop":"preview","settings":{}
  },
  "capability":{
    "provider":"mivo","instance":"synthetic","channel":"canvas","task":"concept",
    "model":"midjourney","version":"9","ratios":["9:16"],"counts":[4],
    "visibility":["private"],"roles":["composition","style"],"maxInputs":2,
    "parameters":true,"bindings":true,"originals":true,"readback":true,"idempotency":true
  },
  "state":{"id":"demo","status":"new"}
}
JSON
```

例子返回 `inspect`、零差异和冻结的 `plan`。CLI 的退出码 0 表示没有字段差异，仍须检查 action。1 表示存在差异，2 表示输入解析或执行失败。报错或无输出一律停止。

## 输入约定

- 这是适配层契约，字段和候选限制见 [配置](../config/media-routes.json)，不宣称任何在线实例已经支持。当前实例核实后才能填写 capability。五个布尔值依次证明参数可锁、逐图用途可绑定、能取原件、能回读有效设置和按意图防重。上限取配置与实际声明的交集。禁止用提示词补证据。
- intent 保留原文、稳定意图编号、入口、实例、边界和本阶段预算。fee 为该实例同一计费单位的非负整数总额。版本必须具体填写，用户点名时额外写 requestedModel。没有固定版本的候选须从已核实的实例取得明确版本。精确标志只用 restore 和原有 layer，缺层停止。样片 settings 为 `{"seconds":5,"resolution":"480P"}`，能力也须确认同一组设置。其他任务 settings 为空对象。升级另走样片确认流程。
- refs 按绑定顺序，每项保留原图号 number、角色 role、不可变资产 id 和原件字节 SHA-256 小写十六进制。编辑时第一项 master 就是所选母版。同名不等于同一资产。调用方从原件独立取指纹，不把预览、最近一次输出或文件名当身份。
- actual 是从工具独立读出的有效计划，形状与 plan 一致（intent 加 provider、model）。未知字段不丢弃。成功回执 receipt 为 `{"status":"completed","plan":实际结果的规范字段}`，其中 count、ratio、版本、绑定、费用等取自实际结果及其来源证据。不得把期望值复制过去。拿不到证据就缺省相应字段。verified 仅表示字段一致，像素及作品验收另做。

## 允许动作与复跑

按 id 跨入口保存首次冻结的 plan，后续用原意图核对，禁止在重试时重建编号、改写基准或重置状态。state 必须来自可信持久记录。只有首次登记成功才是 new，记录丢失不能推断为新单。

| action | 下一步 |
|---|---|
| inspect | 尚无实际计划，或只批准计划。保留计划，不提交 |
| stop | 停止，核对 differences 或终态，禁止自动换源 |
| reserve | 仅申请占位。外部授权须覆盖冻结计划、费用及可见性。调用方用同一 id 原子比较 new 并写入 pending，只有写入胜者能用该幂等键调用一次。没有原子存储就停。只读函数无法替两个进程加锁 |
| reconcile | pending、accepted、断线、任务卡缺失、未知状态或迟到回执有差异。仅查询原单，nextState 为空时保留原记录 |
| web-recipe | 仅 concept 且原通道确认未接单（status 为 rejected，channel 为 mivo，confirmedNotAccepted 为 true）并核对原计划后，记录 recipe-issued。只交配方，许可、隐私、费用未另核实不代点 |
| verified | 对应的迟到或正常成功回执核对一致，记录 completed，不再次提交 |

取消记 cancelled，不能用取消推断未受理。状态写入均须检查原记录未变化，旧回调不能覆盖新状态。重放同一输入可能返回相同建议，建议本身不产生提交。

仅分享 differences、action 与合成夹具。完整 plan 和 nextState 留在本地。unverified 表示不可核，mismatch、unexpected 表示值或字段漂移，unsupported 表示无支持能力，其他代码指明身份、角色、范围或状态约束。按 path 定位后用同一组合成数据复跑 `node --test skills/mivo/tests/plan*.test.mjs`。
