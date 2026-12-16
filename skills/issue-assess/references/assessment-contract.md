# 评估产物和测试契约

## 现场与输入

context 使用 schema_version 2，assessment 使用 schema_version 3；旧稿保留，重新生成新稿，不覆盖旧回执。context.scene 区分固定 Git 对象、调用者提供的报障版本/平台、本地未提交内容、远端 main 观察结果与未确认的部署/配置。报障版本字符串不证明它与 SHA 对应；本版不把源码判断当工作树或线上验收。

reader 与 validator 都重算 snapshot_sha256。hash 防意外漂移，不证明材料提供者诚实；调用者固定输入和权限策略，worker 不得手改它们来使校验通过。

关联 GitHub 材料用 --related 采集。其它官方文档可由调用者实际读取后，将 {url,title,body,observed_at} 保存成 JSON，以 --source-file /absolute/source.json 纳入新 context；参数可重复，单份原文最多 200000 字符。必须是真实原文和获取时间，不能用模型摘要冒充。脚本不自行抓取任意网站；历史模式隔离 cutoff 后取得的补充材料。

## 结构化产物

`assessment.json` 的字段如下。以下是类型示意，不是可直接提交的答案：

```text
schema_version: 3
kind: standard | non_product（垃圾推广、非产品问题用短版）
issue_url: 必须与 context.issue.url 一致
baselines: [{repo: owner/name, sha: 完整40位SHA, label: main/PR head/发行版}]
judgement: 2–3 句判断，最多 3 句、320 字；先说用户价值与现有能力，再说本次缺口和建议
decision_basis: {finding_indexes: 支持总判断的0起索引数组, conditions: 必要条件字符串数组, unknowns: 关键未知字符串数组, countercheck: 关键反例/其它入口/版本差异核对说明}
action: {text: 谁做、在什么环境验证、留下什么证据、分支处理, done_when: 什么情况算完成/通过（必须写明“才算/完成条件/通过条件/验收/关闭”）, basis: [finding索引]}
basis_sections: [{title: 小节标题, list: true=列表 false=段落, items: [{text: 证明什么、不能证明什么, finding_indexes: [索引]}]}]
closing: {method: 方法边界（如“本轮仅静态核验，未运行复现”）, open_points: [还缺什么]}
findings: [{claim: 事实或推断, status: observed|reported|inferred|tested, evidence_ids: [ID]}]
evidence: [{id, type: code|issue|pr|web|run, label: 正文链接文字, ...下表字段}]
related: [{url, relationship, state, as_of}]
coverage: [{facet, status: checked|not_applicable|missing, finding_indexes: [0起的finding索引], note: 覆盖或不适用/缺失理由}]
```

正文字段（judgement、action、items、closing）可写 `[[证据 id]]`，渲染成 `[label](链接)`；code 证据链接是固定 SHA 的 blob 永久链接。被引用的证据必须有 label。standard 有 1–2 个依据小节，每节 1–4 条；non_product 只有 1 节，标题固定「判断依据与范围」。

| type | 字段及要求 |
|---|---|
| code | `repo, sha, path, line_start, line_end, quote`（被正文引用时另需 `label`）。sha 必须在 baselines 中；quote 是该范围的短原文，用于定位校验。跨仓须给校验器提供对应 `--repo`。 |
| issue / pr / web | `url, quote, note`（被正文引用时另需 `label`）。URL 和短引必须命中已采集的 issue/comments/related/sources。note 说明证据作用，不替代原文。 |
| run | `url, check_id, quote, note`。除了允许执行和 URL 白名单，还需 context.run_receipts 中绑定本次版本、环境及具体成功检查项；作者的测试宣称用 pr/issue+reported。 |

运行回执由真实执行者提供，最少包含 url、executed_by=this-task、command、environment、executed_at、repo、sha、checks=[{id,assertion,result}]。引用的 check 必须 result=pass，quote 等于 assertion；许可不等于执行结果。默认 execution=none，不运行产品。

总判断、行动和每条依据都关联最终核实项；conditions 与 unknowns 进入正文收尾段和摘要。存在输入缺项时 unknowns 不能为空。countercheck 是评估者说明，不是自签的正确性证书；主会话核实其它入口、版本和反证是否真的查过。

每条 finding 必须有至少一个证据 ID。`reported` 是用户/作者描述，`observed` 是本次读到的事实，`inferred` 是证据支持但未实证的解释；`tested` 只用于自己实际执行且有回执的结果。源码静态判断使用 observed/inferred，不能填 tested。

基准、缺项不应只藏在 JSON。渲染器把核查基线、context.data_gaps、unknowns、open_points 和 coverage 的 missing 项都写进收尾段。补证后可重新采集，不能手工删掉尚未解决的缺项。

相关记录必须说明与本单的关系。state 使用冻结来源的 open/closed/merged，as_of 等于来源 observed_at；不自行改成已发布或已安装，relationship 的覆盖判断仍须核实。相关 issue/PR 在依据条目里写 `#N` 和状态，不另开栏目。done_when 是未来如何证明成功，不表示本次已运行。保留当前主干、PR head、发行版的区别；若 issue 涉及多个根因或产品取舍，在行动和依据里逐项表达。

字段是本技能的接口，不代表 Cindy 原版也使用 JSON。校验只证明引用存在、字段一致和版式落在规格内，不能自动证明因果判断、产品建议或外部页面正确。

## Cindy 样式规格

来源：观察 `makecindy/cindy` 上 `dash-s-cindy[bot]` 的 issue-analysis 评论（2026-10-08 起，161 条统计；另以最近 34 条回测 `style-check.mjs` 全部通过）。这是从输出反推的规格，不是 Cindy 官方文档；Cindy 自身写法仍在变化，按季度复采样。

- 第一眼是判断：`**判断：**`，有新信息就地更新时为 `**更新／判断：**`。2–3 句：用户价值、现有能力与缺口、一句建议，典型句式「现有……已具备……本次需要处理的是……，而不是……」。不把作者报告写成已复现，不把代码存在写成已部署。
- 接着是行动：`**行动：**` 一段写清谁做（角色或 @作者）、在什么环境验证、留下什么证据（构建 SHA、截图、日志，不要业务正文）、「仅当……失败时」的分支，以及完成条件；需要时写明要保留的既有行为和不建议的做法。
- 然后是 1–2 个 `###` 依据小节，标题按内容取（如「关键依据」「改变判断的证据」「依据与边界」）。每条说明证据证明什么、不能证明什么；正常写代码路径、函数名、`#PR` 号和状态、固定 SHA 的永久链接。
- 最后一段收尾：「核查基线为 `<完整 SHA>`」、当前 Issue 评论读取情况、方法边界（如「本轮仅静态核验，未运行复现」）、判断前提与尚缺。
- 不用表格、`#`/`##` 固定栏目、内部编号（如「核实项」）或内部流程用语；不加署名。可见正文 standard ≤2300 字（观察到的最长约 2,200），non_product ≤1100 字。
- 反证核对（countercheck）与覆盖复核（coverage）是内部质量门，不进正文。

`scripts/style-check.mjs` 是这份规格的可执行版本，接受 Cindy 自己用过的写法变体，拒绝旧版固定栏目稿；`validate` 在此之上强制本技能更窄的结构（固定标签、1–2 个依据小节、基线收尾）。

## 覆盖契约

新采集输入设置 `analysis_policy.require_coverage=true`。必须逐项记录以下面：

| facet | 检查内容 |
|---|---|
| problem | 真实现象、预期、提案和分项问题 |
| existing_capability | 现有能力及真实入口与适用条件 |
| preserved_behavior | 建议改变后应保留的合法入口、状态、身份或协议 |
| recovery | 当前可用的绕行/恢复入口及其限制；正常功能请求可说明不适用 |
| quantitative_checks | 影响判断的时长/阈值/数量/口径及具体比较；无数值问题可不适用 |
| related_scope | 直接关联实现和原需求的覆盖、剩余及状态 |
| decision_boundary | 技术判断、产品取舍、正式 review/执行授权的区别 |
| verification_boundary | 运行/作者报告/静态证据与未验证部分 |

`checked` 必须引用最终 findings 索引；每个对应 finding 本身仍必须有证据。`not_applicable` 和 `missing` 都要理由，不能拿工具预算不足冒充不适用。该清单只检查报告完整性，不自动证明语义正确；它不能用来宣称与其它模型或参考答案 100% 一致。

## 盲测

资料准备者与候选生成者分开。准备者取原机器人评论的时间和源码基准，候选生成者不看原评论或已有分析报告。

```bash
node <skill>/scripts/collect-context.mjs --issue https://github.com/OWNER/REPO/issues/N --repo-dir /repo --ref SHA --cutoff ISO_TIME --exclude-author 'dash-s-cindy[bot]' --out /case/input/context.json
```

- cutoff 严格排除同时刻及之后的评论；排除指定作者和 `slack-sync type=issue-analysis` 评论。对于截止后编辑过的旧评论，也排除并报告缺项，不能用最新正文冒充历史正文。
- 查询 issue 的 `lastEditedAt`；若在 cutoff 后编辑或查不到编辑历史，隔离当前正文并标记历史正文可比性不足。issue `updated_at` 会随评论活动变化，不能当正文编辑时间。
- 关联 issue/PR 的材料也须满足同一截止时间。直接读当前 GitHub 状态时明确为当前证据，不能声称完全历史回放。不能读取作为对照答案的 issue 评估、引用它的转述或预写的预期答案；正常 PR 代码审查反馈可作为待核实输入。
- `--related` 同样过滤截止时间和排除作者。普通用户补充、cindy-issue[bot] 代用户提交的报障、PR 审查事实属于正常输入；不能因为有 bot 账号就跳过。排除目标是参考评估答案。PR review/行内反馈不等于正确结论，应对照该提交重新核实。REST review 正文编辑历史、线程 resolve 状态无法完整还原时，采集器明确记为缺项。
- 已提供源码快照时只用 `git show <SHA>:<path>`、`git grep <SHA>` 等查对象；不 checkout、不读脏工作树代替快照。必要的搜索可以读未受污染的历史标题/元数据，正文由准备者过滤后提供。
- 生成草稿后先固定文件 hash，再开放原评进行逐项比较；不把原评重新喂给同一生成者润色成一致。
- 原评是对照，不是无条件正确答案。逐字一致与判断/行动/证据覆盖分别报告；发现真实分歧时核实来源，不能为了匹配而复制错误。
- 新规则若针对本次案例改进，重跑此案例只能算回归；应另用保留案例验证泛化。没有完整冻结输入、相同工具/模型条件时，明确实验限制。

## 失败与输出

主 issue 取不到或不是 issue：采集失败，不写虚假报告。代码快照缺失：采集失败，调用者提供有效快照后重试。评论分页/编辑信息不全：可出条件报告，必须显示 data_gaps。

报告校验失败时不生成 `comment.md`；只补对应证据或降低尚不能支持的断言。不要改校验器来吞掉真实错误。输出目录须是本任务拥有的新版本目录，避免覆盖已有结果。每版包含 `assessment.json` 封存副本，validation 同时绑定 assessment、comment 和 summary 的 hash；修改源 assessment 后需生成新版本，不得沿用旧回执。

## 输出路径与简短摘要

校验命令使用 `--assessment /absolute/task/assessment.json --context /absolute/context.json --repo OWNER/REPO=/repo --task-dir /absolute/task`。task-dir 预先存在，assessment 在它的根目录；全部路径必须绝对。脚本原子分配 rendered-01、rendered-02 等新版本，也可显式指定该根内尚不存在的 --out-dir rendered-NN；不会覆盖旧结果。

摘要从同一 judgement、全部必要 conditions、关键 unknowns 和 action 生成，最多 1000 字符；超长则修改表达，不自动截断条件。依据与输入缺项保留在详细稿。不要把结构检查通过或countercheck自报称为事实100%已证明。

会话内自检用 `--check-only --assessment ABS --context ABS --snapshot OWNER/REPO=/abs/code-snapshot`：只校验、不写任何文件，读的是调用者物化的固定 SHA 快照（无 git 数据）；exit 0 表示通过。正式渲染仍必须用 `--repo` 读取固定 Git 对象，`--snapshot` 不能用于渲染。

### 自动调用者的精确评论排除

`--exclusion-mode explicit-ids --exclude-comments-file ABS_PATH` 接受调用者冻结的
`[{"repo":"OWNER/REPO","kind":"discussion","id":123}]`（kind 还支持 review、inline-review）。
仅排除匹配仓、种类和 ID 的记录；不按账号或裸 marker 排除。调用者必须先以真实作者、
封存报告和已持久化请求台账验证归属。未匹配的个人人工评论、复制 marker 和 bot 补充保留。
默认 legacy 行为保留；cutoff 的历史隔离在两种模式下仍生效。
