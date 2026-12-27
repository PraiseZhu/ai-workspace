# 仓库卡

独立单和子单派发时优先按任务单首行「PR 在 owner/repo」声明的目标仓取卡，未声明时按任务单所在仓取卡。

每个目标仓一份数据文件，文件名 `<owner>__<repo>.json`（全小写）。批准执行的脚本直接读它：验收时放行 `always_allowed`，开工消息带上 `hot_files`、`guards`、`pitfalls`，预审读 `review_rules`。

| 字段 | 含义 |
|---|---|
| `schema` | 固定 `approve-exec/repo-card@1` |
| `repo` | `owner/name` |
| `always_allowed` | glob 数组。任何子 issue 的 PR 改到这些路径都算在范围内；`{pr}` 会换成 PR 号 |
| `hot_files` | `[{path, why}]`。很多 PR 都会改的文件；撞车检查读它，范围外改动命中这里时进 `judgement` 交 lead 判 |
| `guards` | `[{name, rule}]`。仓库里会拦人的检查 |
| `setup` | 可选，非空字符串。`verify-pr.mjs` 在临时工作目录执行本机命令或反证前先跑的装依赖命令（如 `npm ci`） |
| `targeted_test` | 可选，含 `{files}` 占位的非空字符串。`verify-pr.mjs` 做反证时只跑 PR 改过或新加测试的定向命令 |
| `verify` | `[{name, command, ci_check?, source?}]`。常用验证命令；标了 `ci_check` 时 `verify-pr.mjs` 只读 PR 当前版本该 CI 检查的结论不重跑，没标时在临时工作目录本机执行；`source` 写该条在目标仓的出处 |
| `review_rules` | 仓库审查规则文件的路径 |
| `pitfalls` | 常见坑，一句一条 |
| `ready_pending_allowed` | 可选，检查名数组。正式档（`check-pr.mjs --stage ready`）里这些检查还在跑不拦，结果按 `post_ready` 写明谁跟进；失败照样不过。用于转正式后才开始跑的审查（#121） |
| `post_ready` | 可选，唯一有效值为 `session`。原会话跟进到合并或关闭 |

新增或修改一张卡：每一条都要有出处（目标仓的规则文件，或本仓 `evolution/ledger.json` 里的记录），写在条目里；没有出处的不写。改动走 PR，`tests/repo-card.test.mjs` 会校验仓里每张卡。运行笔记里的经验只是候选，确认反复出现后再进卡。

## 直派与维护状态

独立任务的第一条消息保留开工协议，第二条消息附目标仓的热点、检查和常见坑。用 `node --test skills/approve-exec/tests/repo-card.test.mjs` 离线回放 Review-PR、project-iris、project-aegis 和 pr-demos 的已关单，不发送消息。

私有仓卡只列通用说明入口。验证入口文件受版本管理后，仍需在目标仓按当地规则执行实际检查。公开卡片不收录内部实现、运行参数或私有检查输出。

维护状态写在 `pitfalls` 首条。project-skills 已归档，旧 mivo-canvas-plugin 已停用（PraiseZhu/ai-workspace#417）。这表示工作台的维护约定，保留旧卡供历史单查阅，不自动改派。

## 离线专业资料 v1

仅在本仓根目录用 Node 24 读取已经脱敏的静态样例。标准输出含原始开工文案，仅用于本地比较，勿将整份请求贴到公开仓。没有联网、认领、写回、启动任务或生产记录读取步骤。

```sh
node --permission --allow-fs-read=. skills/approve-exec/scripts/simulate-specialty.mjs < skills/approve-exec/tests/fixtures/specialty/history.json
node --permission --allow-fs-read=. skills/approve-exec/scripts/simulate-specialty.mjs < skills/approve-exec/tests/fixtures/specialty/exceptions.json
```

- 历史样例按公开记录重建。工作台取 #278、#654 的派工与恢复问题，画布取 #244、#401 留在新仓卡中的编辑器目录、旧后台边界和产品规则依赖。具体文件名、编号、设备绑定和任务文案均为合成替身，不复用个人历史。异常集单独注入故障。两组都不能计入真实试点样本。
- 输入是数组。每项给出完整仓名 `repo`、`entry`（child 或 direct）、`workflow`（仅 task）、适用契约 `version`（数字 1）、已授权且展开的文件 `scope` 和人工预期模块 `expected`。可选 `dependencies` 只读，`peers` 是并行写集，`sources` 把生成文件映射到共同源文件。路径只接受仓内相对文件，不根据资料补写范围。最多每组 200 项。只传公开的模块名与文件线索，不传人员、地址、会话、内部标识、私有实现和原文。
- 子单用内存只读响应驱动 brief，可指定 `openPr`、`missingRoute`、`unknownResources`。独立单走 startRequest。两者都可用 `unknownReceipt` 标记外部回执待核，原入口不处理的回执只列入 baselineIssues。保留原错误，不尝试修复或重派。
- original 与 after 是同一输入在计算建议前后分别生成的原方案。changedFields 列出深比较有差异的顶层字段，extraPeople 是新增执行请求数。advice 单列命中证据、接口职责、只读依赖、冲突与不确定项。missed 和 unexpected 对照人工预期，预期不参与匹配。跨模块需人工核对接口，所有者仅指职责，不选人。
- 专业资料与基础卡分别读取。只允许版本、仓名以及模块标识、定位路径、职责、接口、责任角色、决定、历史问题和验证建议。精确文件或以斜杠结尾的目录才匹配。禁止命令、权限、路由、并发或范围覆盖。只认可 repo-card.mjs 中按仓固定的内容摘要（解析后 JSON.stringify 的 UTF-8 字节取 SHA-256）。改资料须在同一 PR 复核全部字段与来源、重算摘要并跑正反例，接口失效时同步提升版本或移除该条。缺失、错仓、摘要变化或版本不符时无推荐，基础卡报错仍中止。开关关闭时原入口不读专业资料。

### 新任务的专业说明与回退

默认关闭。仅在核对两台执行机安装版本并隔离演练后，给生成新任务请求的进程设置 `APPROVE_EXEC_SPECIALTY` 为 `workspace`、`canvas` 或 `workspace,canvas`。只匹配对应试点的明确文件。子单在正文末尾附加资料，独立单只追加到原跟进消息。职责和接口所有者仅供定位，不能据此指派人员、扩大范围或代替审测。

验收后只在原笔记通道保留按模块和问题类型归纳的候选。独立审查需核对仓、版本、证据和脱敏结果。按原流程合入资料及对应内容摘要，安装后才供新任务读取。笔记状态本身无效力。撤回时先取消环境变量，再按正常 PR 撤销资料及摘要。

BUILD 分仓记录首轮真实回执、审测、交付与清理。按仓、类别和风险匹配历史，记录观察期、样本数、未结和缺失，比较接单至首个有效提交、误解返工、越界、模块冲突、首审通过率、会话与 Worker 数、中断恢复和合并至终验耗时。合计不足十个真实任务标待核，模拟不计入，无中断标无样本。出现越权、双派、漏单、误归档或恢复失败立即关闭，保留章程和在途成果，核实归属，不重发。

### 离线任务知识索引 v1

只供已授权上游在本机查询。任务正文只能提供编号和路径线索。仓、作者、角色、可见来源、已生效版本及内容摘要由上游从可信记录独立提供，禁止从任务正文或候选仓推断。路径命中仅供待核，不提升为必读。未授权、试点关闭、材料失效或摘要不符时不复用旧内容。索引不执行目标仓脚本，不改变派工或验收。

从已授权的快照目录运行 `node <脚本目录>/knowledge-index.mjs < 请求.json`。标准输入是可信调用方构造的 `{grant,task}`，不接受 issue 原文充当请求。这个本地工具跟调用方享有同等文件权限，不能作为面向不可信用户的服务。无本地访问时，由同一获准上游按相同角色与权限转交短文本和所需的结构化片段，不能转交请求或来源凭据。

- `grant` 必填 `repo` 和 `role`。只有上游已核准的角色可以取得对应的来源开关。产品资料要求 `product:true`、原任务的可信 `author` 通过既有过滤，以及从独立生效记录取得的 `version` 和 `digest`（快照原始字节的 SHA-256 小写十六进制）。撤回、过期或无法复核时取消授权。禁止从待验文件自行计算信任值。专业资料另需 `specialty:true`、`workflow:"task"` 和原试点 `setting`，由内置仓库卡与批准摘要验证。
- 已授权产品快照固定为目录内普通文件 `knowledge.json`，结构为 `{repo,version,rules:[{id,revision,status,file,paths}]}`。仅收录 active。每条给出规则文件和适用的具体相对路径，版本与编号使用不超过 80 位的字母数字及点、横线、下划线。快照只含核准的定位元数据，不带正文。规则文件只作定位，不打开。相同编号的不同版本或不一致定位列入 conflicts 并排除。
- `task` 支持具体路径数组 scope、changed、readOnly，路径对数组 renames，以及 named 数组（如 `[{"id":"R26","mode":"保持"}]`，另可选改动、只读、待核）。上游先展开路径。只读优先，仅显式点名编号列为必读。只命中规则文件也列为候选。missing、uncertain 和 conflicts 需回原来源核实，不能当作验收通过。
- 短文本含换行最多 2048 字节，单独使用。完整读取加 `--json --version <索引版本> --offset 0`，按 next 续取至 null。默认每页 64 条，最多 256 条。按需加 `--keys product:R26,product:R27` 一次取回编号、修订、文件、必要程度和命中依据。专业资料以 specialty 为前缀，pilot 指向相应资料文件。每次均重传当前授权和任务。
- 进程内复用 `createIndex(root).read(grant,task)`，再用 summary、query 取视图。同一读取器最多缓存 32 份不可变结果，每次重查来源文件身份、大小和时间，变化后重新校验内容。读取失败停止使用该来源，回原流程并报告缺口。跨进程不保留缓存。diffIndex 仅比较同仓同权限的两个结果，返回新增或变动的键及移除的键，不替换历史依据。
- 复算命令为仓根 `KNOWLEDGE_BENCH=1 node --test skills/approve-exec/tests/knowledge-index.test.mjs`。每类 30 次，报告毫秒 p50/p95。冷指新建读取器，暖指复用同进程读取器，不清系统页缓存。旧入口每次都会启动本地合成检查器，先将同一任务的点名等线索映射到文件，逐次比对相同期望编号。文件和字节只计业务快照，不含解释器和脚本装载。此对照不能外推为真实派工耗时。
