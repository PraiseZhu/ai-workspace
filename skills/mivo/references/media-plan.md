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

## 能力记录

调用方先把当前运行实例的实时详情（`ghost_info` + 宿主 `get_plugin_runtime_status` 里的插件版本，以及可选 `aigc_ability(action=get)`）与**一个已完成任务**的只读回读（`aigc_poll(waitSeconds=0)`）落到本地临时文件，再运行离线脚本生成 `mivo-capability/v1` 能力记录（不发起网络请求，不提交新任务）：

```sh
node skills/mivo/scripts/capability.mjs \
  --plugin <plugin-detail.json> \
  --readback <completed-readback.json> \
  [--ability <ability-schema.json>] \
  --namespace <插件命名空间> \
  --plugin-version <运行版本> \
  --out <capability-record.json>
```

### 记录字段

- 顶层：`schema`（固定 `mivo-capability/v1`）、`provider`、`pluginId`、`namespace`、`pluginVersion`、`verifiedAt`、`channel`、`capabilityId`、`evidence`、`capability`。
- `evidence` 逐项列出 9 项证据，每项包含 `result`（`true`、`unverified` 或 `unsupported`）、`source`（仅写工具/字段路径，不复制任务号、素材 ID、哈希或提示词）与 `reason`；非布尔项另附 `value`。
- `capability` 是直接给 `media-plan.mjs` 读取的规范段，所有布尔锁和集合严格按 `evidence` 派生，未核实项永不写成 `true`。

### 逐项核实方法与当前实测结果（Mivo `xd` `0.1.0` 对话通道）

| 能力项 | 核实方法（需同时看实例详情与已完成回读） | `mivo`（`xd` `0.1.0`）实测结论 | 缺口与停点 |
|---|---|---|---|
| `parameters`（参数可锁） | 核对生成工具声明结构化参数锁（版本、比例、张数），且已完成回读明确回显 `version`、`ratio`、`count` | `unverified` | 主入口 `aigc_run` 仅以自然语言 `extra` 传参；`aigc_poll` 回读不含 `version`/`imgRatio`/`n` 等有效参数，按 `capability.parameters: unverified` 停下 |
| `bindings`（逐图用途绑定） | 核对工具声明有序素材绑定/槽位映射，且回读逐项回显输入素材身份与 `role`/`slot` | `unverified` | `aigc_poll` 回读不含输入素材列表或槽位绑定，按 `capability.bindings: unverified` 停下 |
| `originals`（取原件） | 核对插件提供只读回读/资产查询，且回读 `result.media[]` 均含 64 位 `sha256`、正整数 `bytes` 与原件定位（`cindy-media://` 或 `mivoOutput.fileId`），且非 `preview`/`thumbnail` | `true` | 已核实可取原件；缺失任一字段则降为 `unverified` 并停下 |
| `readback`（回读有效设置） | 核对插件提供只读查询工具（`aigc_poll`），且回读返回完整有效设置快照（`version`、`ratio`、`count` 与显式输入列表字段） | `unverified` | `aigc_poll` 仅返状态、`capability`、产物 `media` 与 `mivo_payload.content`，无有效生成设置，按 `capability.readback: unverified` 停下 |
| `idempotency`（按意图防重） | 核对生成工具声明 `idempotencyKey`/`intentId` 类入参，且回读原样回显该键 | `unverified` | `aigc_run`/`aigc_immediately` 均未声明防重入参，回读也无意图键，按 `capability.idempotency: unverified` 停下 |
| `visibility`（私有可见） | 核对工具/能力 Schema 声明 `visibility` 枚举（`private`/`team`/`public`），且回读确认可见性 | `unsupported` | 工具与能力 Schema 均无私有可见开关，按 `capability.visibility: unsupported` 停下 |
| `roles`（逐图角色） | 核对 `resources[].role` 为受约束结构化枚举或能力声明专用角色槽（非自由文本） | `unsupported` | `resources[].role` 为自然语言说明，Nano/Seedream/Midjourney 能力仅暴露平铺 `images` 数组，有参考图时按 `capability.roles: unsupported` 停下 |
| `maxInputs`（输入张数上限） | 取插件工具 `resources.maxItems` 与能力 Schema `maxItems`、版本及模式上限的交集，模式不明时取最小上限 | `true` | 已核实：`mivo.image.nano` 上限 14（Pro/Flash 10）、`mivo.image.seedream` 10、`mivo.image.gpt` 10、`mivo.image.midjourney` 5 |
| `fee`（单价） | 核对能力定价字段及已完成回读中的非负整数费用字段（`fee`/`unitPrice`/`cost`/`credits`） | `unsupported` | 插件详情、能力 Schema 与 `aigc_poll` 回读均无单价/扣费字段；走能力记录路径时按 `capability.fee: unsupported` 停下（无法凭实例填合法 `intent.fee` 时另报 `fee: invalid`） |

所有生成参数、绑定和防重声明必须来自同一个生成入口。按 `aigc_run`、`generate`、`aigc_immediately` 的顺序取第一个已声明入口，不能从其他入口补证。插件、工具与对应模型声明的比例、张数和可见性取交集。请求中有防重键或可见性时，已完成任务的回读必须与之相符。可见性只放行已完成任务实际回显的值。角色声明来自多个来源时取交集，交集为空时不确认逐图绑定。请求只能用于比对，不能补齐回读。请求和各处有效设置中的版本、比例或张数冲突时，参数、回读与费用均按未核实处理。当前计划不锁定模式，即使旧任务采用编辑或混合模式，也按各模式中最小的输入上限检查。

费用需要定价声明和已完成回读同时佐证。单价 `unitPrice` 乘以回读张数得到总额，`fee`、`cost` 和 `credits` 按总额核对。各项须一致，并符合声明的固定值、枚举和范围。`evidence.fee.count` 记录核实张数，`value` 记录总额。计划张数或总额不符就停下，旧记录缺张数时仅允许单张。

### 版本作废规则与产品侧缺口停点

- `media-plan.mjs` 可通过 `capabilityFile` / `capabilityRecord`（或 CLI `--capability-file <路径> --namespace <命名空间> --plugin-version <版本>`）读取能力记录，并必须同时传入当前运行实例的 `runtime: {namespace, pluginVersion}`。运行时 `pluginId` 默认为 `mivo`，其他插件须显式传入 `runtime.pluginId` 或 `--plugin-id`，实例名须与插件标识和命名空间一致。生成记录时 `--namespace` / `--plugin-version` 仅用于补缺；若与插件详情自带命名空间或版本冲突，整份记录立即判作废，禁止重标旧实例证据。
- 只要记录缺失/无法解析、`schema` 不是 `mivo-capability/v1`、缺 `evidence` 或 `runtime`，或记录的 `namespace`、`pluginVersion` 与当前运行实例任一不符，整份记录立即作废：**全部能力项均报 `unverified`**，`plan` 为 `null`，`action` 为 `stop`，必须重新只读取证生成新记录。读取时还会逐项按 `evidence` 的 `result` 与 `value`（含 `visibility`、`roles`、`maxInputs`、`fee`）交叉校验规范段，防止手工改写 `capability` 绕过缺证。
- 任何产品侧未核实（`unverified`）或不支持（`unsupported`）的项都照旧判停，不得改写记录、不得放宽 `media-plan.mjs` 判停条件、不得用提示词替代结构化证据。
