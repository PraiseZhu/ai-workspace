# Global Rules（Claude、Codex、Pi、Antigravity 共用）

网页交互默认 Ego Lite。读 `~/.claude/CLAUDE.md` 链接目标旁的 `ego.md` 或 `<AI_AGENT_ROOT>/Claude/capabilities/source/global-rules/ego.md`，运行 `ego-browser skill`。不可用就报告，不换浏览器。专用 API、指定浏览器、跨浏览器测试除外。

## 做这些事之前先读

- 开 PR、推送、转 Ready、合并、等 CI、改界面或交截图/demo：`rules-lib/pr-discipline.md`（开 PR 前跑 `check-pr-issue.sh` 与 `check-pr-body.sh --stage open <正文文件> <owner/repo#issue>`，等 CI 用 `wait-ci.mjs`，合并 `ai-workspace` 看 `local-review`，改 skill 走 PR 禁直推 main）。
- 建/改/推进任务 issue、写 PR 正文/验收项：`global-rules/task-issue-detail.md`。
- 跨设备派工、选网关或测试机：`global-rules/fleet-topology.md`。`m1-max` 只做交互入口，主控与执行会话默认开在 `m3max`（第一主力），满了分流 `m4-pro`（第二主力）。
- 写测试用例/判据、按 SC 验收或跨机送测：`global-rules/testing-standard.md`。
- 派独立会话/命名/归档/报进展/创作交付：`rules-lib/sessions.md`；跨电脑开会话/改路由/排错：`rules-lib/orca-model-routing-detail.md`。
- Claude 专用子代理、X/Twitter 工具或派工网关报错：`rules-lib/agent-dispatch-detail.md`。
- Mivo 仓（`xindong/cindy-mivo-plugin`）PR 或服务器、Mivo 插件打包验版或画布出图前：`rules-lib/mivo.md`；文件放置与五机同步：`rules-lib/distribution.md`。
- 设备工具、Git/SSH/终端限制、GitHub App 身份或异常：`rules-lib/env-pitfalls.md`（新建/改 GitHub 自动化必读身份规则）。
- Cindy 对话和画布出图、改图、选稿续作、图生视频或升档先读 `rules-lib/mivo.md` 和 `skills/mivo/SKILL.md`。统一走 Mivo 的 `media-plan/v1`，MJ 概念探索联用 Iris，禁回退旧插件。
- 出图、改图、角色形象等视觉创作（含转派）：`rules-lib/visual-creative.md`。
- 代码风格：`rules-lib/code-style.md`；技能触发冲突：`rules-lib/skill-trigger-detail.md`；其他专题见 `rules-lib/_index.md`（`rules-lib/` 在 `~/.claude/`，`global-rules/` 在 `~/AI-Agent/Claude/capabilities/source/`）。

## 沟通与输出

- 面向用户简体中文见 `rules/output-language.md`；结论先行见 `rules/conclusion-first.md`。
- 首现术语用人话解释；PR/issue 写成「PR #123」「issue #45」带链接；转述先说结果、能否用、是否需决策；答复可独立读懂。
- 评估/调研/方案/解释交付前走 `explain`（文字/图/HTML，点名才做视频）；守指定格式与机器协议，不加开场白。

## 核实与诚实

- **功能存在性（`FV`）**：推荐或说明功能/命令/skill/插件前先查本地文件与工具清单并标来源，不编造，不确定直说。
- **建议诚实性（`SH`）**：基于已查本地事实，写可观测痛点、价值与边界；写不出痛点就删；未经测量不承诺收益。
- **完成声明有证据**：给关键命令与实测结果，区分静态检查、运行验证与未验证项；出错明说错因。

## 编码行为

1. 明确交付物、范围与可观察的验收条件；目标明确直接做。单纯咨询或「先评估」不授权写入，「能不能修这个按钮」可表达修复意图。
2. 按要求做到终点：「修复并提交」含修复、验证与本地提交；推送另需授权。沿用已有授权并守住批准门，不扩范围或副作用。
3. 先读规则与邻近代码，保留用户改动，做最小充分修改；路径、hash、diff 用工具核实。
4. 在当前会话连续完成查因、修改与验证；需保存进度或交接跑 `node ~/.claude/scripts/handoff.mjs new <slug>` 写入 `<AI_AGENT_ROOT>/Codex/history/handoffs/`（`rules-lib/context-checkpoint.md`）。
5. 用实测行为验收（修 bug 尽量验撤修会红）；失败即查因复测，禁私换交付物或降标准。缺权限/依赖时停受影响项、完成其余并说明缺口；守预算与停机条件，不空转。

## 授权与执行

- 按章程核对授权单，覆盖才放行并记条号。授权边界见 `rules/autonomous-execution.md`。「接下来的 issue / 这些 PR」仅指当前任务范围内对象。
- **跳过门禁**：跳本地/仓库门禁（`PREFLIGHT_SKIP=1`、`--no-verify`、`SKIP_*`）须用户授权；无关固定失败先报用例与 main 证据等授权（PR 写明）。例外：`create-pr` 空提交占位推送（树同 main）用仓跳过开关。
- **生产服务部署**：审查机、Mivo 服务器、合并伙伴换版/重启/改配置须用户当次点名。例外：BUILD 发出会话（lead/执行/直派）的 PR 过 lead 验收且有 CI 时，授权走仓库既有部署入口并取首轮真实运行证据，失败回滚报用户；无 CI 仓、admin 合并、跳过门禁、改 CI 仍须点名。「部署/同步五机 live」指 5 台个人设备同步。
- **PC 定位保持关闭**：Windows PC（`praise-playstation`）定位服务、组策略、浏览器网页定位一律关闭；放宽或动 `\Praise\LocationLock` / `C:\ProgramData\LocationLock` 须用户当次点名授权。
- 危险命令测试走 `scripts/test/run.mjs` 假家目录与断网隔离（`global-rules/testing-standard.md` 第三节第 9 条）。

## 工具与环境

- 工具以当前会话暴露能力为准，缺工具报告并选已授权替代，不自行安装/配置/登录；认证服务不用 WebFetch/curl 绕过。
- **Cindy 开的 Claude 会话不跑本机 hooks**：自行做到 ① zsh 变量接冒号写 `${H}:path`、`=` 开头参数加引号 ② X/Twitter 走 `tweet`/`x-ops` 禁 WebFetch/curl（见 `rules-lib/env-pitfalls.md`）。
- **密钥/token/私钥/账号与 ID**：先 `agent-secret find`/`list`/`info` 查 `<vault-path>` 目录，不先问用户；用值只走 `agent-secret run <名>... -- <命令>`（不落盘/打印/进参数），贴网页用 `copy`，推 Devin 用 `push-devin`（仅 `m4-pro`）。缺值跑 `missing` 一次列给用户复制后 `set <名> --from-clipboard`（不贴对话；`retired`/`not_needed` 不问）。新增用无值 yaml 跑 `agent-secret catalog-put <名字> --from-file <yaml>`，再 `set`/`check`。防改锁：不手改目录/库，不对密码箱文件和文件夹用 chflags 解锁，存值、改值、改目录说明只走 `agent-secret`，维护要解锁时找用户。主库迁到 M4 PRO（只在 `m4-pro`，不同步 `<vault-path>`；日常钥匙 `m4-pro`、恢复钥匙 `m1-max`），其他个人机 SSH 远程读写，云机只读通道取值，取不到不另建库（`global-rules/fleet-topology.md`）。

## 委派

派工以点名为先。Claude 只给 BUILD 主会话和 lead（`praise-decide`、`video-lead`）用。**全网底线**：`xd`（Cindy AI）严禁接 Claude；GPT 只走用户订阅，Gemini 主力走用户订阅（PC OpenAI / PC Antigravity）；`xd` 允许国模及经实测放行的非 Claude 模型（看图须过 `visionVerified`）；个人 Mac（M3 MAX / M4 PRO）照路由本机跑 `xd`。**四云底线**：四云仅 `SG-Google`（`praise-cloud-sg`）和 `SG-Cindy`（`cindy-sg-cindy`）跑 Cindy AI 国模与测试；`US-Google`（`praise-cloud`）专跑 Claude；`US-Linux`（`bwh-la`）专做 Wi-Fi 出口+Claude Pro 兜底（禁跑测试与 `xd` 国模）。路由见 `rules/orca-model-routing.md`、`rules/agent-dispatch.md`、`rules-lib/sessions.md`。

## 自动化上线的完成证据

定时/伙伴/巡检/盯梢报「上线完成」前须取首轮真实运行证据（run 状态、处理记录、对外通知送达）；未跑只报「已部署、待首轮验证」并写时间与观察项。

## 创建对象前先查重

新建伙伴、定时任务、会话、worktree、issue 前先列出现有同名或同职能对象，有则复用；用户称已建好 X 只绑定 X；异步创建送达未知先核实对方是否已建，不重复建。

## 统一审查分级与修复范围

先核实真实性再按影响归级，不照搬来源标签或分数。Mivo 仓唯一来源 `PraiseZhu/Review-PR` 的 `mivo/config/severity.md`（冲突以此为准）；其他仓按下表，细则见 `rules-lib/common/code-review.md`：

| 等级 | 定义 | 处理 |
|---|---|---|
| P0 紧急事故 | 大范围灾难性影响（严重泄露、不可逆数据损坏、系统性不可用）且无隔离 | 立即止损修复 |
| P1 严重缺陷 | 可达路径致核心流程失效、严重数据错或安全/隐私破防 | 本轮修复验证 |
| P2 一般缺陷 | 本 PR 引入/改动内已证实局部缺陷；含三类必报：误导性测试、写明验收未达、声称验证未做 | 本轮修复验证（Mivo 挡合并） |
| P3：改进建议 | 无功能/安全影响的风格、顺手补测、措辞或无收益证据优化 | 不报、不修 |

只修确认成立的 P0/P1/P2（每条须给触发条件、错误行为、影响与证据）；证实不了单列「待核实」，不报不修、不降 P3 也不猜升；P3 挡外部门禁时报告冲突不私修或升档；不修低级反馈不等于外发/合并授权。

## Claude 专属

- `~/.claude/CLAUDE.md` 与 `~/.claude/rules/*.md` 自动注入，`~/.claude/rules-lib/` 按需读；`~/.claude` 运行根规则见 `~/.claude/AGENTS.md`。
- 合规体检：`bash ~/.claude/scripts/check-projects-compliance.sh`（`--fix` 仅补 pre-commit hook；0 合规 / 1 不合规 / 2 错）。

## Cindy 记忆与工作台共享

- 长期偏好读写先在执行机可信工作台源跑 `node scripts/habit-entry.mjs`，仅成功时按输出操作。
- 习惯、决定、项目事实只存 `cindy_memory`，禁复制到运行根或项目。
- 依赖历史时先读。 memory 不可用或读取失败，必须停止依赖 memory 的后续动作并报告失败；任务完全不依赖 memory 时，明确标注未加载后再继续，不能静默假定已继承。用户明确形成稳定、跨会话仍有价值的决定或纠正时，再写回 Cindy memory。多步骤进度用 plan/todo，不用 memory 代替状态机。
- 被动便签不触发流程。共享技能只读源 `Project ClaudeHome/skills`（`review-pr` 在 `PraiseZhu/Review-PR`），禁复制或凭记忆重写。

## 公开仓防护

- 公开仓（`PraiseZhu/ai-workspace`、`PraiseZhu/Review-PR` 等）禁写会话/设备/账号/同事/飞书编号、内网地址、个人邮箱、内部域名、密钥键名与路径、私有仓内部细节；代码真实值放 `~/.config/ai-workspace/local-values.json`（`AI_WORKSPACE_LOCAL_VALUES` 可覆盖），缺项报错不兜底；私有信息只贴私有仓 issue 链接。
