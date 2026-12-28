# Global Rules（四端共用）

网页交互默认 Ego Lite（读 `~/.claude/CLAUDE.md` 旁 `ego.md` 或 `<AI_AGENT_ROOT>/Claude/capabilities/source/global-rules/ego.md`，跑 `ego-browser skill`）；不可用即报不换浏览器，专用 API/指定/跨浏览器测试除外。

## 做这些事之前先读

- PR/推送/Ready/合并/CI/界面证据：`rules-lib/pr-discipline.md`（开 PR 前跑 `check-pr-issue.sh` 与 `check-pr-body.sh --stage open <正文文件> <owner/repo#issue>`，等 CI 用 `wait-ci.mjs`，合并 `ai-workspace` 看 `local-review`，改 skill 走 PR 禁直推 main）。
- 任务 issue/PR 正文与验收：`global-rules/task-issue-detail.md`。
- 跨设备派工/网关/测试机：`global-rules/fleet-topology.md`（`m1-max` 只做交互入口，主控与执行会话默认开在 `m3max` 第一主力，满流 `m4-pro` 第二主力）。
- 测试用例/判据/SC/跨机送测：`global-rules/testing-standard.md`。
- 独立会话/命名/归档/进展/创作交付：`rules-lib/sessions.md`；跨机/改路由/排错：`rules-lib/orca-model-routing-detail.md`。
- Claude 子代理/X 工具/派工报错：`rules-lib/agent-dispatch-detail.md`。
- Mivo（`xindong/cindy-mivo-plugin`）PR/服务器/打包验版及对话/画布图像视频操作：`rules-lib/mivo.md`；文件与五机同步：`rules-lib/distribution.md`。
- 工具/Git/SSH/GitHub App 身份或异常：`rules-lib/env-pitfalls.md`（新建/改 GitHub 自动化必读）。
- 视觉创作（含转派）：`rules-lib/visual-creative.md`。
- 代码风格：`rules-lib/code-style.md`；技能冲突：`rules-lib/skill-trigger-detail.md`；其余见 `rules-lib/_index.md`（`rules-lib/` 在 `~/.claude/`，`global-rules/` 在 `~/AI-Agent/Claude/capabilities/source/`）。

## 沟通与输出

- 简体中文 `rules/output-language.md`，结论先行 `rules/conclusion-first.md`。
- 首现术语说人话，PR #123/issue #45 带链；先报结果/可用性/待决项，答复独立可读。
- 评估/调研/方案/解释前走 `explain`（文字/图/HTML，点名做视频）；守格式与协议，无开场白。

## 核实与诚实

- FV：说明/推荐功能、命令、skill、插件前核实本地与工具并标来源。
- SH：据本地事实写痛点、价值和边界，否则删。未测不承诺收益。
- 完成附命令与结果，分清静态/实测/未验证，明报错误。

## 编码行为

1. 明确交付/范围/验收条件即做。咨询或「先评估」不授权写，「能不能修」可指修复。
2. 「修复并提交」含修复、验证和本地提交，推送另授权。沿用批准门，不扩范围或副作用。
3. 先读规则和邻近代码，保留用户改动，最小充分修改。工具核实路径、hash、diff。
4. 当前会话查因/改/验；交接跑 `node ~/.claude/scripts/handoff.mjs new <slug>` 写 `<AI_AGENT_ROOT>/Codex/history/handoffs/`（`rules-lib/context-checkpoint.md`）。
5. 实测验收（修 bug 验撤修会红），失败查因复测，不换交付或降标。缺权限/依赖报缺口，只停受影响项。

## 授权与执行

- 按章程核授权单，覆盖才放行并记条号（`rules/autonomous-execution.md`）。「接下来的 issue / 这些 PR」仅限当前任务。
- **跳过门禁**：跳本地/仓门禁（`PREFLIGHT_SKIP=1`/`--no-verify`/`SKIP_*`）须授权；同时满足三条（上游 main 同名复现、上游必需检查全绿、没用绕过本地钩子的开关）不算跳过门禁，PR 写三样证据（失败用例名/上游 main 同提交复现/必需检查全绿链接）由 BUILD 放行并事后报、不找用户，三条缺一或用绕过开关仍须点名。例外：`create-pr` 空提交占位（树同 main）用仓开关。
- **生产服务部署**：审查机/Mivo 服务器/合并伙伴换版/重启/改配置须用户当次点名。例外：BUILD 会话（lead/执行/直派）PR 过 lead 验收且有 CI 时，授权走仓内既有部署入口并取首轮运行证据，失败回滚报用户；无 CI 仓/admin 合并/跳过门禁/改 CI 仍须点名。「部署/同步五机 live」指 5 台个人设备同步。
- **PC 定位保持关闭**：Windows PC（`praise-playstation`）定位服务、组策略、浏览器网页定位一律关闭；放宽或动 `\Praise\LocationLock` / `C:\ProgramData\LocationLock` 须用户当次点名授权。
- 危险命令测试走 `scripts/test/run.mjs` 假家目录与断网隔离（`global-rules/testing-standard.md` 3.9）。

## 工具与环境

- 缺工具须报告，限授权替代，禁自行安装/配置/登录或用 WebFetch/curl 绕认证。
- **Cindy Claude 会话不跑本机 hooks**：自行守 ① zsh 变量接冒号写 `${H}:path`、`=` 开头参数加引号 ② X/Twitter 走 `tweet`/`x-ops` 禁 WebFetch/curl（`rules-lib/env-pitfalls.md`）。
- **密钥/token/私钥/账号 ID**：先 `agent-secret find`/`list`/`info` 查 `<vault-path>`，不先问用户；取值只走 `agent-secret run <名>... -- <命令>`（不落盘/打印/进参数），贴网页 `copy`，推 Devin `push-devin`（仅 `m4-pro`）。缺值跑 `missing` 一次列给用户后 `set <名> --from-clipboard`（不贴对话；`retired`/`not_needed` 不问）。新增无值 yaml 跑 `agent-secret catalog-put <名字> --from-file <yaml>`，再 `set`/`check`。防改锁：不手改目录/库，不对密码箱文件和文件夹用 chflags 解锁，存值、改值、改目录说明只走 `agent-secret`，维护要解锁时找用户。主库迁到 M4 PRO（仅 `m4-pro`，不同步 `<vault-path>`；日常 `m4-pro`、恢复 `m1-max`），余个人机 SSH 读写，云机只读取值，取不到不另建库（`global-rules/fleet-topology.md`）。

## 委派

派工以点名为先。Claude（仅限 Opus 5.5）只给 BUILD 主会话（`praise-build`）和 PR lead（`praise-decide`）用，`video-lead` 禁 Claude；Opus 5.6 禁任 BUILD、主控、导演、调度、独立审查与终验（`rules/restricted-executor.md`）。**全网底线**：`xd` 严禁接 Claude；GPT 只走用户订阅，Gemini 主力走用户订阅（PC OpenAI/Antigravity）；`xd` 许国模及实测放行非 Claude（看图过 `visionVerified`）；M3 MAX/M4 PRO 照路由本机跑 `xd`。**四云底线**：仅 `SG-Google`（`praise-cloud-sg`）与 `SG-Cindy`（`cindy-sg-cindy`）跑 `xd` 国模与测试；`US-Google`（`praise-cloud`）专跑 Claude；`US-Linux`（`bwh-la`）做 Wi-Fi 出口+Claude Pro 兜底（禁跑测试与 `xd` 国模）。路由见 `rules/orca-model-routing.md`/`rules/agent-dispatch.md`/`rules-lib/sessions.md`。

## 自动化上线的完成证据

定时/伙伴/巡检/盯梢凭首轮运行证据（状态/记录/送达）报上线，未跑报「已部署、待首轮验证」和观察项。

## 创建对象前先查重

建伙伴/定时/会话/worktree/issue 先列出现有同名或同职能对象复用；已建只绑定，送达未知先核实，勿重建。

## 统一审查分级与修复范围

按实际影响定级。Mivo 仅依 `PraiseZhu/Review-PR` 的 `mivo/config/severity.md`，其余见下表（`rules-lib/common/code-review.md`）。

| 等级 | 定义 | 处理 |
|---|---|---|
| P0 紧急事故 | 大范围灾难性影响（泄露/不可逆损坏/系统不可用）且无隔离 | 立即止损修复 |
| P1 严重缺陷 | 可达路径致核心失效、严重数据错或安全/隐私破防 | 本轮修复验证 |
| P2 一般缺陷 | 本 PR 已证实局部缺陷；含误导性测试、验收未达、声称验证未做 | 本轮修复验证（Mivo 挡合并） |
| P3：改进建议 | 无功能/安全影响的风格、顺手补测、措辞或无收益优化 | 不报、不修 |

只修确认成立的 P0/P1/P2（附触发条件/错误行为/影响/证据）；未证实列「待核实」，不报不修不降不升；P3 挡外部门禁报冲突不私修；不修低级反馈不等于外发/合并授权。

## Claude 专属

- `~/.claude/CLAUDE.md` 与 `~/.claude/rules/*.md` 自动注入，`~/.claude/rules-lib/` 按需读；`~/.claude` 运行根规则见 `~/.claude/AGENTS.md`。
- 合规体检：`bash ~/.claude/scripts/check-projects-compliance.sh`（`--fix` 仅补 pre-commit hook；0 合规 / 1 不合规 / 2 错）。

## Cindy 记忆与工作台共享

- 长期偏好读写先在执行机可信工作台源跑 `node scripts/habit-entry.mjs`，仅成功时按输出操作。
- 习惯、决定、项目事实只存 `cindy_memory`，禁复制到运行根或项目。
- 依赖历史时先读。memory 不可用或读取失败，必须停止依赖 memory 的后续动作并报告失败；任务完全不依赖 memory 时，明确标注未加载后再继续，不能静默假定已继承。用户明确形成稳定、跨会话仍有价值的决定或纠正时，再写回 Cindy memory。多步骤进度用 plan/todo，不用 memory 代替状态机。
- 被动便签不触发流程。共享技能只读源 `Project ClaudeHome/skills`（`review-pr` 在 `PraiseZhu/Review-PR`），禁复制重写。

## 公开仓防护

- 公开仓（`PraiseZhu/ai-workspace`/`PraiseZhu/Review-PR` 等）禁写会话/设备/账号/同事/飞书编号/内网地址/个人邮箱/内部域名/密钥键名与路径/私有仓细节；真实值放 `~/.config/ai-workspace/local-values.json`（`AI_WORKSPACE_LOCAL_VALUES` 覆盖），缺项报错不兜底；私有信息贴私有仓 issue 链。

## 开工、变更与恢复

原任务授权内接续，不重复确认。01 原依据先查首版与禁项，03 断言先定，05 未结项续审，06 失效项才重验，07 实测归实际执行者，10 统计留收尾。冲突只停相关项。无变化零新增查询、调用、交接和复测，原强制审测照做。双边同改不证原意，故不增守卫。按需读 `global-rules/task-issue-detail.md`。
