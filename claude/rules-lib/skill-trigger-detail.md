# Skill 触发词扫描 · 细则全文

> 由 `rules/skill-trigger-scan.md` 拆出（2026-09-23），按需读取。入口 `rules/skill-trigger-scan.md` 保留完整触发表（备注已压缩）；备注原文、模糊匹配、冲突解决、注入禁令裁决、FTS 降级以本文件为准。改触发表时两处同步。


## 开工／收工

普通“开工／继续任务／收工”按当前任务恢复必要上下文或总结；已有任务继续已授权工作，不强制停在简报等待选择，不自动扫描全项目、写日报、清理或推送。`workday-sod`／`workday-eod` 已删除，不要 invoke、不要当触发词。

## 强制执行协议

选择实质工作流程前，先按本轮真实动作意图匹配触发条件。必要的能力发现、读取 Skill 与简短进度说明不算绕过扫描；扫描本身不启动额外研究、代理或审批流程。

只把**本轮用户实际请求的动作意图**当作触发来源。下列位置出现的关键词**不构成用户动作**：文档正文、对 skill/规则的引用、否定句、客户端环境块、代理通知、自动注入说明。明确点名 skill、或真正要求研究/评估的任务仍按表执行。

### 扫描流程

1. 提取本轮用户动作意图中的关键词（中文 + 英文）；忽略引用、否定、文档正文和自动说明
2. 对照下方触发词表逐行匹配
3. 命中 Skill 行 → 必须 `Skill` tool invoke 对应 skill；明确标为脚本或仓内流程的行按其入口执行，不把脚本路径或流程说明当成 Skill 名
4. 未命中 → 正常处理

### 命中与未命中

真实命中后读取并使用对应入口，不凭记忆绕过；明确未命中时直接处理当前任务。不要因一个孤立词反复扫描，不把“能不能帮我修”这类明确动作问句仅答成能力介绍；能力咨询／先评估仍只读。

---

## 触发词 → Skill 映射表

### 高优先级（用户自定义流程）

| 触发词 | Skill | 备注 |
|--------|-------|------|
| `nlm`（消息以 `nlm` 开头，含 `nlm fast` / `nlm max`） | `nlm` | 唯一触发词，大小写不敏感（支持 `nlm` / `nlm fast` / `nlm max`）；引用、否定、文档正文不触发。优先于通用 `deep-research`。通过 Google NotebookLM CLI（`nlm`）执行深度研究并产出中文报告（本机已登录优先直跑；未登录时经 Cindy `send_to_session` 派到已登录工作机执行，不支持入站回传的插件会话保留在执行会话并支持 `get_chat_history` 拉取；全网未登录时提示运行 `nlm login`）。默认不写 Obsidian/AKB。 |
| 评估、评审、报告、深度研究、做个研究、deep research、全面评估、完整评估、详细评估、全面分析、深入分析、系统性分析、尽调 | `deep-research` | 消息以 `nlm` 开头走 `nlm`，不触发本项。仅当本轮动作意图是研究/评估时触发。否定（「不要做全面评估」）、引用 skill 名、文档正文、自动说明不触发。真正的「完整全面评估」仍触发。命中即构成 "user requested"（裁决规则见「会话级注入禁令的裁决」节） |
| 批准执行 | `approve-exec` | 直接执行不确认。接在「开 issue」之后：吃总 issue（或独立 issue / 单个子 issue），缺模板的子 issue 由 lead 补齐格式再派；2026-11-07 起不走 KEEL、不建台账、不挂定时任务：lead 按并行/串行原则把依赖已合入的子 issue 一次全派出去（1 子 issue = 1 PR = 1 会话），执行会话默认用 Claude 网关的 Opus 5.5 high，派完就停；执行会话推到 Draft PR CI 全绿后发消息叫醒 lead，lead 跑 check-pr 后判通过或要改（不设轮数上限），通过后执行会话转正式 PR 即收工；合并伙伴合入后通知 lead 归档已完成会话、派下一批。本 skill 不合入（用户明确授权的加急 admin 合并除外） |
| 收（单字，非"收工"） | `收` | 收件箱处理 |
| 入库、入 AKB、收录、导入知识库、ingest、add to AKB | 按 `rules-lib/ingest-routing.md` 路由 | 指向本地文件（.pdf/.docx/.pptx 等）→`file-ingest`；有前序评估→仅判工具库；指向代码项目→`project-ingest`；指向研究笔记→`research-ingest` |
| akb、知识库、agent 框架对比、什么是 MCP/A2A/LangGraph | `akb-search` | |
| akb 状态、系统状态、知识库状态 | `akb-status` | |
| /workflow、workflow | `workflow` | P1-P7 协作工作流，显式触发 |
| about me、关于我、我的健康、健康档案 | `about-me` | 按需加载全量健康数据 |
| cindy 预检 | `cindy-pr-preflight` | **唯一触发词**（用户 2026-07-23 拍板，"PR 预检"等变体不触发）。仅 cindy-moved 仓（含 worktree）生效：脚本复刻云端 verify 七步 + 对抗性 review 预扫 Greptile 扣分点 |
| 新建项目、开个新项目、建个项目、建个 Project XXX、new project、create project、init project | `new-project` | 直接执行不确认（先问 codename/tech/desc 再执行）。**禁止手工 mkdir + git init 绕过** |
| 提交代码、提交项目、commit、git commit | 当前或明确点名仓库的本地提交流程 | 只处理该仓，按仓内规范和 `rules-lib/project-versioning.md` 执行三道闸及适用确认；不扩大为批量，不默认 push |
| 提交所有项目 | `~/.claude/scripts/commit-all-projects.sh` | 明确的批量入口，不是 Skill；先 dry-run 列出项目范围，用户确认后再执行，保留三道闸，不默认 push |
| 清理 claude | `claude-cleanup` | 本机 Claude Code / Desktop 缓存和日志。只认「清理 claude」；「清理分支」仍走 cleanup-branch |
| 清理分支、清理工作树、cleanup branch、收尾合并分支 | `cleanup-branch` | merge 后回来收尾：确认已并入 origin/main（含 squash：已合并 PR 覆盖本地 HEAD）→ 切 main + 删本地/远程分支 + 清工作树；guard 放行即删，不再问用户；安全门拒删未合并（`--force` 才丢弃，需授权）；**仅支持 GitHub**，GitLab 已于 2026-10-01 移除；可关窗 |
| 创建 PR | `create-pr` | 先问 name/desc 再执行；裸"新功能"/"new feature" 不触发 |
| 提交 PR、开 pr | `thread-to-pr` | 2026-10-30 用户定：本机会话和 Slack 都走 `thread-to-pr` 的提交段（`pr.md`）；当前 worktree 没有完整 `.pr-prep/` 时先按准备段第 2、4–6 步补齐，再提交，不停下来等第二句。不合并。旧 `submit-pr` / pr-autopilot 2026-09-04 已归档，不 invoke。不要把普通「提交 PR」一律改成批准执行。按目标仓当前验证／CI／分支保护和当次授权执行，不强制全局三审或默认 e2e + 单审；当前边界见 `pr-submit-gate.md`。用户明确选择「批准执行」才走 `approve-exec`。GitLab 流程已于 2026-10-01 移除 |
| 提交代码 github、commit github、提交 github | `commit-github` | 触发词已覆盖且 dry-run 未扩范围时不重复问确认；无提交授权/范围扩大/闸门跳过仍停下。commit + 自动 push 到 github origin |
| 同步项目 github | `sync-github` | 串行 ff-only pull 所有 github remote 的 `Project*/` 的 main；中文汇总（跳过 ~/.claude 系统仓同步） |
| 架构图、架构设计、绘制架构、生成架构图、architecture diagram | 实时可用的画图能力 | live 无 `architecture-diagram` SKILL.md，不要 invoke 失效 skill、不要安装、不要入库。当前可用：Cindy 插件 `cindy-mermaid`（`prepare_mermaid`）。无可用工具时只报告缺失，不编替代流程 |
| show me | `show-me-wrap` | **唯一触发词**（大小写不敏感，必须带空格）。命中后转调已装插件 `/show-me`。`show-me` / `/show-me` / 裸 `show` / 架构图 不走本 wrapper |
| 部署 live、deploy live、sync live | `deploy-live` | v1 仅支持 Project GD；按 `.deploy-manifest.jsonl` 编排，强制 7 Phase（preflight + dry-run + 确认 + ledger + backup + 部署 + hash 验证）；可加 `--yes` 跳过确认、`--dry-run` 只预览 |
| 换模型、加模型、更模型 | `model-switch` | 换模型→输出清单；加模型/更模型→编辑 model-windows.json + gen-model-switch.sh |
| 模型说明书、改模型说明书、更新模型说明书、配置模型说明书 | `model-spec-editor` | 按用户指令配置模型说明书（Orca 派工路由 routing.json / agent-dispatch.md 领域偏好与权威顺序 / agent frontmatter / skill 席位）。档位改动走 model-route set（校验不过不写）；模型 ID 先核对；改完复读对比。**区别于「换模型」**：后者切 lead 会话模型走 model-switch |
| 摸底、项目摸底、项目概览、项目全景、project overview | `project-overview` | 新会话项目全景简报（功能基线+代码现状）；缓存 `history/brief/overview.md` 带 anchor SHA 增量刷新；不写 CLAUDE.md |
| 诊断项目 | `tech-debt-audit` | 全仓技术债/架构审计，产出 `TECH_DEBT_AUDIT.md`（file:line 引用 + 严重度 + 工时 + 必填「看着糟其实没事」段）；已有报告则走 repeat-run 增量标 RESOLVED/NEW。**仅此一个触发词** |
| 想法提纲、本周想法提纲 | `idea-outline` | 从近 7 天工作记录提炼公众号选题(总纲卡+分卡:主张/中心思想/四维/提纲)+ 口味台账自进化(用户毙卡/改写/选中都入账,≥2 次升级硬规则)。只管选题层,成文归 wewrite。源仓 `PraiseZhu/project-skills`（`skills/idea-outline`） |
| qa 测试 | `qa-hifi-demo` | 高保真可交互 QA demo：真值提取（extract.mjs 从产品源码取数，禁手抄）+ 三道门验收（真值一致/状态覆盖 100%/交互鲁棒）+ xd-pages 部署 + PR 附贴块。代替沙盒测试的 PR 验证环节。触发词是「qa 测试」，裸 "qa"/"测试"/"test this" 不触发（web-qa 类 skill 另有归属）。另外，改到交互流程、组件状态或动效、要出 demo 时主动调用（见 CLAUDE.md「PR 按三档附界面证据」） |
| AIGC周报、weekly aigc report、周会纪要贴图 | `weekly-aigc-report` | 直接执行不确认。上周全仓 PR + plugin 调研贴进飞书纪要 @朱赞 栏。裸「报告」不触发（仍走 deep-research） |

### 研究与数据

| 触发词 | Skill | 备注 |
|--------|-------|------|
| 爬取、抓取、截图、网页抓取、竞品分析、scrape、crawl、screenshot | `spider` | 浏览器自动化 |
| 研究、调研、research（非 deep） | `research-ops` | 判断是否需要升级到 deep-research |
| 搜索现有方案、有没有现成的、search first | `search-first` | 编码前先搜 |

### 本地工具脚本（非 skill，直接调命令）

| 触发词 | 动作 | 备注 |
|--------|------|------|
| 抓 X 视频、下载 X 视频、保存 X 视频、抓推特视频、下载 twitter 视频、x-dl、保存这条推特视频 | `x-dl <URL>` | 默认存 `~/Desktop`；URL 必须是 x.com/twitter.com/status/...；脚本：`~/AI-Agent/Claude/capabilities/source/bin/x-dl` |
| token 节省、rtk gain | `rtk gain` | 查 RTK 累计 token 节省统计；二进制：`~/AI-Agent/Claude/capabilities/source/bin/rtk` |
| 关 figma、关掉 figma、禁用 figma、disable figma | `mcp-toggle figma --off` | 关闭 figma MCP 服务端指令注入，重启窗口后生效 |
| 开 figma、打开 figma、启用 figma、enable figma | `mcp-toggle figma --on` | 重新启用 figma MCP |
| mcp-toggle、mcp 开关、mcp 状态 | `mcp-toggle` | 查看所有 MCP 服务器开关状态 |
| 换派工模型、派工换模型、换环节模型、换 worker 模型、换审核模型、换执行模型、换测试模型、换合并模型、把 review 换成、把 execute 换成 | `model-route set <档> <模型> [effort]`（档位口语直接传，脚本自己认「审核/执行/测试/合并」） | **改的是 Orca 派工模型（worker），不是你自己会话的模型**——后者用「换模型」→ `model-switch`。脚本会校验模型 ID、`<agent,model>` 可路由性、effort 枚举，任一不过**一个字都不写**（退出码 2）；写入前自动备份到 `capabilities/source/_backup/model-route/`。「拉满」会被拒绝并要求明确 max 还是 ultra。脚本：`~/AI-Agent/Claude/capabilities/source/bin/model-route` |
| 看派工模型、派工模型是什么、当前派工模型、四档模型 | `model-route show` | 打印 execute/review/e2e/adjudicate 与 session 各档当前 agent/model/effort + 备选链 + 校验结果 |
| 刷新模型清单、模型清单过期、model-route 缓存 | 1) 调 `mcp__cindy_orca__list_available_models` → 2) 原样存成临时 json → 3) `model-route refresh --from-json <文件>` | 脚本无法自己调 MCP，实时清单必须由 agent 喂。清单过期会导致新模型被误判为"不存在" |

### 提示词与 AI

| 触发词 | Skill | 备注 |
|--------|-------|------|
| `JEV`、`jev 决策`、`问 Jev` | `jev-decision` | 显式触发当前决策；Skill 负责调用已启用的 `keel` 插件。没有 Jev 工具时必须返回 `JEV_UNAVAILABLE`，不能假装调用 |
| 优化 prompt、改进 prompt、optimize prompt、help me prompt | `prompt-optimizer` | 不是"优化代码" |
| token budget、token count、token limit、控制回答长度 | `token-budget-advisor` | |
| Claude API、Anthropic SDK、`import anthropic` | `claude-api` | |
| 模型评分、AI 评分、stupid meter | `ai-stupid` | AI 模型智力退化排行榜 |

### 工程流程

| 触发词 | Skill | 备注 |
|--------|-------|------|
| /prd、PRD、四视角、需求文档、产品文档 | `prd` | 四视角共识 PRD 生成 |
| **裸 `plan ...`**（消息开头 + 空格 + 实质内容） | **EnterPlanMode 工具** | hook 强制触发，见 `~/.claude/scripts/hooks/user-prompt-plan-trigger.js`。中文同义词：做个计划/做计划/出个方案/做方案/计划一下/规划一下 |
| `/plan ...`（斜杠命令） | planner agent | 走 `~/.claude/commands/plan.md`，写计划文档，与 hook 无关 |
| blueprint、roadmap、做个计划文档 | `blueprint` | 多 PR 复杂任务，明确写文档时用 |
| 安全扫描、security scan、漏洞扫描 | `security-scan` | |
| 安全审查、security review | `security-review` | |
| TDD、测试驱动 | `tdd-workflow` | |
| 用 goal skill 执行、goal | `goal` | 仅当本轮动作是执行 goal 时触发。「不要用 goal」、讨论/引用 goal skill 不触发。立刻 Read `/Users/praise/.agents/skills/goal/SKILL.md`（与 `~/.claude/skills/goal` 同一真源）。codex worker 仍须内联契约。 |
| 代码审查、code review、review code | 内置 `code-review` | 自研 dual-review skill（Claude+Codex 交叉审查）已于 2026-07-31 删除（owner："没用了"）。改指 Claude Code 内置 `code-review`。裸 "review"/"review 一遍"/"看一遍未提交改动" 仍**不命中**——普通本地审查请求直接读改动给意见即可。 |
| 重构、refactor、清理死代码 | `refactor-clean` | |
| 文档、docs、update docs | `docs` | |
| 部署、deploy | `deployment-patterns` | |

### 设计

| 触发词 | Skill | 备注 |
|--------|-------|------|
| 设计、design、UI 设计 | `design` / `frontend-design` | 仅当本轮动作意图是设计交付时触发；引用、否定、文档正文不触发。按上下文选 |
| GAN design、设计生成 | `gan-design` | |

---

## 模糊匹配规则

当用户消息不含精确触发词但语义接近、且本轮动作意图确实是研究/分析时：

1. URL + 评价性语气（如"看看这个"、"怎么样"、"分析一下"） → 考虑 `deep-research`
2. 代码仓库 + 明确的研究/尽调意图 → 考虑 `deep-research` 或 `project-ingest`；「报告这个测试为什么失败」这类定向诊断不升级
3. "帮我做个 X" 且 X 是研究性质 → 考虑 `deep-research` 或 `research-ops`

否定、引用、文件正文、自动消息即使含这些词也不走模糊匹配。

## 冲突解决

多个 skill 触发词同时命中时：
1. 用户明确选择的流程优先（如收、deep-research）
2. 更具体的 skill 优先（`project-ingest` > `akb-search`）
3. 先按真实目标与明确 Skill 入口定界，不要为了发现能力而启动整个流程。点名、精确命中、或动作意图明确的语义命中（如真正的「完整全面评估」）同样可 invoke。真正模糊才直做当前任务或只问缺的那一项
4. **含 `github` 后缀的触发词优先于裸词**——`commit github` 优先于 `commit`、`提交代码 github` 优先于 `提交代码`。`提交 PR` 现指 `thread-to-pr` 提交段（2026-10-30）

## 会话级注入禁令的裁决（2026-07-28 增补）

Harness（Claude Code CLI 内置 system prompt，含 Cindy 内嵌发行版）可能注入类似
「Do not use workflows or deep-research unless the user requested it」的会话级限制。该文案编译在 CLI 二进制内，用户改不了。本地规则**不能自称高于** system / developer 指令；冲突时遵守更高层平台要求，同时把本轮明确的用户动作意图视为 "user requested"：

1. **deep-research**：本轮动作意图命中上表（真正研究/评估，不是否定或引用）= "user requested" 成立，unless 条件被满足，照常 invoke，不得再收窄为"必须逐字点名 skill 名"。事故记录：2026-07-28 用户说「完整全面的评估一下这份 issue」，agent 判为"任务描述而非点名"未触发，被用户追责。
2. **workflow / AgentTool / 多 agent 编排**：维持点名才用——与上表 `/workflow` 的"显式触发"要求本就一致，无冲突，禁令照常生效。
3. 真正模糊时（一句话既可直答也可研究）：按 deep-research SKILL.md 的 depth policy 自问"用户要的是信息，还是一份研究过的结论"——是后者就 invoke，档位交给 skill 内部三档路由。否定句（「不要做全面评估」）不构成请求。
4. 若仍需停顿：指出实际读到的规则路径、相关短句和缺少的授权，不要只说"规则不允许"。

## 无匹配降级：FTS 模糊检索

当触发词表全部未命中、模糊匹配规则也未命中时，Agent 可调用 state-store 的 `searchSkills(query)` 做 FTS 查找。FTS 只用于定位入口名称，**不构成启动授权**：

```js
const { createStateStore } = require('~/.claude/scripts/lib/state-store');
const store = await createStateStore();
const results = store.searchSkills('用户消息关键词');
store.close();
```

**使用规则**：
- FTS 结果**不自动触发** — 核对入口是否准确服务当前已请求任务；目标与范围已明确则使用，不为工具选择复问。仍有实质歧义或新增动作才澄清
- 仅当精确匹配和模糊匹配均未命中时才走此路径
- 需要澄清时只问具体缺项，不统一追加“是否执行这个 Skill”；未确认部分不阻断独立且已授权的工作
- 精确匹配仍为主路径，FTS 只是兜底
