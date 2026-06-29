# Skill 触发词强制扫描规则

## 强制执行协议

**在处理用户消息的第一步**，必须执行触发词扫描。扫描完成前禁止任何实质性回复或工具调用。

### 扫描流程

1. 提取用户消息中的关键词（中文 + 英文）
2. 对照下方触发词表逐行匹配
3. 命中任何一行 → 必须 `Skill` tool invoke 对应 skill，然后按 skill 指令执行
4. 未命中 → 正常处理

### 禁止的思维模式

以下想法出现时 = 正在跳过扫描，必须停下来扫描：
- "这个词不算触发词" → 对照表格确认，不要凭感觉
- "我可以不用 skill 直接做" → 触发词命中就必须 invoke
- "先做一点再说" → 扫描在一切之前

---

## 触发词 → Skill 映射表

### 高优先级（用户自定义流程）

| 触发词 | Skill | 备注 |
|--------|-------|------|
| 评估、评审、报告、深度研究、做个研究、deep research | `deep-research` | 直接执行不确认 |
| 开工、上班、SOD、start of day、今天做什么、继续昨天的、早上好 | `workday-sod` | 直接执行不确认 |
| 收工、下班、EOD、end of day、打烊 | `workday-eod` | 直接执行不确认 |
| 收（单字，非"收工"） | `收` | 收件箱处理 |
| 入库、入 AKB、收录、导入知识库、ingest、add to AKB | 按 `rules-lib/ingest-routing.md` 路由 | 指向本地文件（.pdf/.docx/.pptx 等）→`file-ingest`；有前序评估→仅判工具库；指向代码项目→`project-ingest`；指向研究笔记→`research-ingest` |
| akb、知识库、agent 框架对比、什么是 MCP/A2A/LangGraph | `akb-search` | |
| akb 状态、系统状态、知识库状态 | `akb-status` | |
| /workflow、workflow | `workflow` | P1-P7 协作工作流，显式触发 |
| about me、关于我、我的健康、健康档案 | `about-me` | 按需加载全量健康数据 |
| 新建项目、开个新项目、建个项目、建个 Project XXX、new project、create project、init project | `new-project` | 直接执行不确认（先问 codename/tech/desc 再执行）。**禁止手工 mkdir + git init 绕过** |
| 提交代码、提交项目、提交所有项目、commit、git commit | `commit-projects` | 批量扫所有 `Project*/`，dry-run 预览后用户确认再 commit |
| 创建 MR、开始新功能开发、new feature MR、start feature MR | `create-mr` | 先问 name/desc 再执行；触发词为动作短语，**裸"新功能"/"new feature" 不触发**（避免讨论场景误触） |
| 提交 MR、提交审查、submit MR、review MR | `submit-mr` | 10 维度深度审查 + 发 GitLab 评论 + APPROVED 自动 mark ready；Phase 4a 默认预览评论，`提交 MR --yes` 跳过 |
| 清理分支、清理工作树、cleanup branch、收尾合并分支 | `cleanup-branch` | merge 后回来收尾：确认已并入 origin/main → 切 main + 删本地/远程分支 + 清工作树；安全门拒删未合并（`--force` 才丢弃）；**双栈：自动识别 gh/glab remote，gitlab+github 通吃**；可关窗 |
| 同步项目、同步所有项目、拉项目、pull main、sync main、sync all | `sync-project` | 串行 ff-only pull 所有 `Project*/` 的 main；中文汇总 ✅/ℹ️/⊘ 三栏；承接 SOD-3「GitLab：不一致」提醒 |
| 创建 PR | `create-pr` | 先问 name/desc 再执行；裸"新功能"/"new feature" 不触发（github 版，对应 create-mr） |
| 提交 PR | `submit-pr` | 10 维度深度审查 + 发 GitHub 评论 + APPROVED 自动 mark ready；`提交 PR --yes` 跳过预览（github 版，对应 submit-mr） |
| 提交代码 github、commit github、提交 github | `commit-github` | dry-run 预览后用户确认再 commit + 自动 push 到 github origin（github 版，对应 commit-projects） |
| 同步项目 github | `sync-github` | 串行 ff-only pull 所有 github remote 的 `Project*/` 的 main；中文汇总（github 版，对应 sync-project；跳过 ~/.claude 系统仓同步） |
| 架构图、架构设计、绘制架构、生成架构图、architecture diagram | `architecture-diagram` | 直接执行不确认；调本地 qwen3:32b 出 Mermaid 图，双写项目 docs/ + AKB/diagrams/ |
| 部署 live、deploy live、sync live | `deploy-live` | v1 仅支持 Project GD；按 `.deploy-manifest.jsonl` 编排，强制 7 Phase（preflight + dry-run + 确认 + ledger + backup + 部署 + hash 验证）；可加 `--yes` 跳过确认、`--dry-run` 只预览 |
| 换模型、加模型、更模型 | `model-switch` | 换模型→输出清单；加模型/更模型→编辑 model-windows.json + gen-model-switch.sh |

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
| 换 key、换key、替换 key、轮换 key、swap key、rotate key、新 key 来了 | 1) 向用户索要新 key 字符串 → 2) `swap-key <new-key> --dry-run` 给用户看计划 → 3) 用户确认后 `swap-key <new-key> --yes` 执行 → 4) 输出残留进程的 kill 命令 + 提醒重启 Obsidian + console 上 revoke 旧 key | 旧 key 自动从 launchctl 探测，无需用户提供；脚本：`~/AI-Agent/Claude/capabilities/source/bin/swap-key`；改动备份到 `<workspace>/_backup/swap-key/<时间戳>-<pid>/`（chmod 700） |
| token 节省、rtk gain | `rtk gain` | 查 RTK 累计 token 节省统计；二进制：`~/AI-Agent/Claude/capabilities/source/bin/rtk` |
| 关 figma、关掉 figma、禁用 figma、disable figma | `mcp-toggle figma --off` | 关闭 figma MCP 服务端指令注入，重启窗口后生效 |
| 开 figma、打开 figma、启用 figma、enable figma | `mcp-toggle figma --on` | 重新启用 figma MCP |
| mcp-toggle、mcp 开关、mcp 状态 | `mcp-toggle` | 查看所有 MCP 服务器开关状态 |

### 提示词与 AI

| 触发词 | Skill | 备注 |
|--------|-------|------|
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
| 代码审查、code review、review code | `review` | **完整短语匹配**：须 review/code 两词同现（"code review"/"review code"/"代码审查"）。裸 "review"/"review 一遍"/"review this"/"看一遍未提交改动" **不命中**（只是普通本地审查请求，Claude 直接读改动给意见即可，不 invoke review skill 走 codex cross-review）。误判事故：用户"review 一遍"被当"review code"触发 → invoke review skill → 误走 codex-send-wait。 |
| 重构、refactor、清理死代码 | `refactor-clean` | |
| 文档、docs、update docs | `docs` | |
| 部署、deploy | `deployment-patterns` | |

### 设计

| 触发词 | Skill | 备注 |
|--------|-------|------|
| 设计、design、UI 设计 | `design` / `frontend-design` | 按上下文选 |
| GAN design、设计生成 | `gan-design` | |

---

## 模糊匹配规则

当用户消息不含精确触发词但语义接近时：

1. URL + 评价性语气（如"看看这个"、"怎么样"、"分析一下"） → 考虑 `deep-research`
2. 代码仓库 + 任何分析意图 → 考虑 `deep-research` 或 `project-ingest`
3. "帮我做个 X" 且 X 是研究性质 → 考虑 `deep-research` 或 `research-ops`

## 冲突解决

多个 skill 触发词同时命中时：
1. 用户自定义流程 skill 优先（workday-sod/eod、收、deep-research）
2. 更具体的 skill 优先（`project-ingest` > `akb-search`）
3. 不确定时 invoke 最可能的那个，skill 内容会告诉你是否正确
4. **含 `github` 后缀的触发词优先于裸 GitLab 词**——`commit github` 优先于 `commit`、`提交代码 github` 优先于 `提交代码`、`同步项目 github` 优先于 `同步项目`、`提交 PR` 优先于 `提交 MR`

## 无匹配降级：FTS 模糊检索

当触发词表全部未命中、模糊匹配规则也未命中时，Agent 可调用 state-store 的 `searchSkills(query)` 做 FTS 模糊查找：

```js
const { createStateStore } = require('~/.claude/scripts/lib/state-store');
const store = await createStateStore();
const results = store.searchSkills('用户消息关键词');
store.close();
```

**使用规则**：
- FTS 结果**不自动触发** — 需向用户确认是否执行匹配到的 skill
- 仅当精确匹配和模糊匹配均未命中时才走此路径
- 提示格式：`找到可能相关的 skill: <name> — <description>。是否执行？`
- 精确匹配仍为主路径，FTS 只是兜底
