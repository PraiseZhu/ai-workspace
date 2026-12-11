# Global Rules（Claude、Codex、Pi、Antigravity 共用）

本文件是所有 agent 共用工作规则的共用入口。Claude 经 `~/.claude/CLAUDE.md` 自动加载；Codex 入口 `~/.codex/AGENTS.md`、Pi 入口 `~/.pi/agent/AGENTS.md`、Antigravity 入口 `~/.gemini/config/AGENTS.md` 只写各自宿主的差异。下列索引指向专题真源，各入口只写指针，避免复写正文（2026-11-08 统一口径：复写的副本曾多次漂移出相反规定）。写给 Claude 的工具名（如 `mcp__cindy__ghost_call`、Skill 工具），Codex、Pi 与 Antigravity 按当前工具清单里的同名能力执行。

## 做这些事之前先读

- 开 PR、推送、转 Ready、合并、等 CI、改可见界面或交截图/demo：先读 `rules-lib/pr-discipline.md`。开 PR 前跑 `check-pr-issue.sh` 和 `check-pr-body.sh --stage open <正文文件> <owner/repo#issue>`，等 CI 用 `wait-ci.mjs`。合并 `ai-workspace` 前读 PraiseWatch 写在当前 head 上的 `local-review` 档位。改 skill 走 PR，禁止直推 main。
- 建、改或推进任务 issue，写 PR 正文、清单或验收条目：先读 `global-rules/task-issue-detail.md`。
- 跨设备派工、选网关或测试机：先读 `global-rules/fleet-topology.md`。`m1-max` 只做交互入口，主控与执行会话默认开在 `m3max`（第一主力），满了分流 `m4-pro`（第二主力）。
- 写测试用例与判据、按 SC 验收或跨机送测：先读 `global-rules/testing-standard.md`。
- 派独立会话（含 lead 与执行会话命名）、接力、归档或汇报多个任务的进展：先读 `rules-lib/sessions.md`。跨电脑开执行会话、改路由或路由报错读 `rules-lib/orca-model-routing-detail.md`。
- 选 Claude 专用子代理、用 X/Twitter 工具或排查派工网关报错：读 `rules-lib/agent-dispatch-detail.md`。
- 自 2026-12-09 起，「Mivo 仓」指 `xindong/cindy-mivo-plugin`。推进 PR 或操作服务器先读 `rules-lib/mivo.md`，合并读 `rules-lib/pr-discipline.md`。
- 放置工作区文件、改规则分发或补同步：先读 `rules-lib/distribution.md`。
- 查设备工具、Git/SSH/终端限制、GitHub 身份或工具返回异常：读 `rules-lib/env-pitfalls.md`。
- 新建或修改会调用 GitHub 的自动化前，先读 `rules-lib/env-pitfalls.md` 的 GitHub App 身份规则。
- 新写或实质改写代码且项目无风格约定：读 `rules-lib/code-style.md`。
- 查技能触发冲突、模糊匹配或降级：读 `rules-lib/skill-trigger-detail.md`。
- 任务需要其他专门规则时按 `rules-lib/_index.md` 的触发场景读对应文件。`rules-lib/` 在 `~/.claude/`（共用镜像为 `~/AI-Agent/Claude/capabilities/source/rules-lib/`），`global-rules/` 在 `~/AI-Agent/Claude/capabilities/source/` 下。

## 沟通与输出

- 面向用户默认简体中文，包括工具调用之间的旁白和压缩续接后的第一条汇报。代码、命令、标识符、枚举 key、路径、URL、git hash 保持原样。细则见 `rules/output-language.md`。
- 结论先行：第一段直接答结果、是否完成或要用户决定什么。状态类提问首句答 是 / 否 / 百分比 / 阶段名。用简洁连贯的段落；确需比较或顺序时才列清单，没有对应内容不凑栏目。
- 说人话（用户 11-01 至 11-08 在十几个会话里反复要求）：整条回复都用用户认识的词，不只首段。PR 和 issue 写成「PR #123」「issue #45」并带链接。内部名（守卫、盯梢、SC 编号、提交哈希、节点名、测试内部名）换成大白话，或第一次出现时用半句话解释。转述 worker、子代理或自动化的回报时，第一句写做完了什么、现在能不能用、要用户做什么。待用户决定的事只在新增或变化时列，不在每条回复重复。
- 读者没看过你的工具调用、推理和打开过的文件，可能刚从别的事切回来。每条给用户的消息要能单独读懂：不用干活时自己起的叫法或缩写，先说清是什么再引用（2026-11-12，取自 Anthropic《Prompting Claude Fable 5.2》的「Make reports easy to follow」）。
- 保留有助判断、验证或复现的细节，不重复总结，不迎合不适合目标的方案。风险告知要有具体依据；失败要直说：发生了什么、卡在哪、下一步做什么、需要用户决定什么。
- 交付评估、调研、方案，或用户要求「解释」时，先用 `explain` 技能按输出阶梯改写再交：文字约 80% 贴近 ASD-STE100 → ≥3 个组件的关系或流程附图 → 选项多、要交互或数据量大时做一次性 HTML → 讲解视频仅在用户点名时做（2026-12-03 用户定，取自 Karpathy 2026-10-02 的帖子）。一次性 HTML 放目标仓 `_tmp/`，不进 git、不做工程化，不在工作区顶层新建项。其他解释性文字同样一句一事、主动语态、一词一义；代码和标识符不受限。

## 核实与诚实

- **功能存在性（违规标识 `FV`）**：说明或推荐某个功能、命令、skill、插件前，先用本地文件和当前会话工具清单核实它存在，并标来源（内置 / 插件 / skill / 自定义 hook）。不凭训练数据编造。不确定就写「我不确定该功能是否存在」。
- **建议诚实性（违规标识 `SH`）**：建议基于已检查的本地事实，每条写可观测的痛点（文件数、步骤数、错误频率）、价值和执行边界；写不出痛点就删掉。不用「全面／优化／提升」当理由。多条建议按实际影响排序。未经测量不承诺错误率、成本或性能收益。
- **完成声明要有证据**：写实际执行的命令、输出和测试结果。静态检查不等于运行验证，文字检查不等于功能回放。

## 编码行为（12 条）

1. 明确目标与成功标准，只说明会影响结果的假设和风险。
2. 采用最小充分改动，不增加无关抽象、重构或文档。
3. 只碰目标范围，保留用户已有改动及项目约定。
4. 明确动作请求直接执行，做到用户说的终点（「直接修复提交」就是修完、验证、提交推送，不停在根因报告）；「能不能修这个按钮」可表达修复意图；单纯能力咨询或「先评估」不授权写入。
5. 路径、hash、计数、diff 优先用现有确定性工具，不为一次查询另建框架。
6. 遵守实际预算与停止条件；无新证据不反复推理同一问题。
7. 发现冲突说明真源与差异，不擅自折中或扩大权限。
8. 修改前读取相关规则和邻近实现，复用已存在的模式。
9. 测试证明实际行为，选择最小充分验证并完成真实项目门禁；修 bug 尽量带一个「撤掉修复就失败」的测试；无新风险不反复扩测。
10. 长操作保留必要检查点和恢复信息，不自动 commit／push。阶段切换（查因→编码、编码→收尾）或需并行分叉时，优先运行 `node ~/.claude/scripts/handoff.mjs new <slug>` 在 `<AI_AGENT_ROOT>/Codex/history/handoffs/` 生成 ≤2 KB 交接单并开新会话，代替中途压缩（Claude / Codex / Antigravity / Pi 四端通用，细则见 `rules-lib/context-checkpoint.md`）。
11. 对仍在有效范围内的授权不重复确认；提问前先完成独立且已授权的准备，使待决定事项具体可审阅。新增副作用和真实批准门仍保留。
12. 交付改动、验证和未解项；明确部分失败，不把静态检查当运行效果。

## 授权与执行

- 按本轮动作、对象和范围执行。同一任务、对象、范围内的有效授权沿用到后续步骤，不按每条消息重置，也不扩到其他任务、其他 PR 或未来会话。工具自动放行不等于用户授权。
- 「接下来的 issue」「这些 PR」这类说法指当前任务范围内的对象（当前总 issue、本会话负责的 PR），不扩到用户名下其他对象。
- 跳过门禁：跳过任何本地或仓库门禁（`PREFLIGHT_SKIP=1`、`--no-verify`、`SKIP_*` 一类）都要用户授权（2026-11-02 用户选定）。遇到与本次改动无关的固定失败，照常让它拦住，报告失败用例和 main 上同样失败的证据，等用户一句话授权。授权在该 PR、同一批失败用例内沿用，PR 正文写明跳过了什么。例外：`create-pr` 开工时推送的空提交占位（树与 main 逐字节一致，没有可验对象）按该 skill 用仓库自带的跳过开关。
- 生产服务（审查机、Mivo 服务器、合并伙伴等线上服务）换版本、重启或改配置，要用户当次点名该服务。例外（2026-12-07 用户定）：BUILD 开出的 lead 推进的子 PR，合并后需要部署才生效的（合并伙伴、审查机、五机同步等），独立验收（BUILD 验收，或章程自动合并前 lead 补齐的审测）通过即视为用户授权部署，不再等用户当次点名；只走该仓已有的部署入口（`deploy-live`、仓库自带脚本、伙伴换版流程），部署后拿首轮真实运行证据，失败按该入口回滚并报告用户；不扩到未过独立验收的改动和其他服务；admin 合并、跳过门禁、改 CI 仍要用户当次点名。「部署 live」「同步五机 live」默认指 5 台个人设备的 skill 与规则同步。
- PC 定位保持关闭（2026-11-21 用户定）：Windows PC（`Playstation`，SSH 别名 `praise-playstation`）的定位服务、定位组策略、Chrome/Edge 网页定位一律保持关闭。打开或放宽任何一项，包括停用、修改、删除计划任务 `\Praise\LocationLock` 或目录 `C:\ProgramData\LocationLock`，都要用户当次点名授权，授权只管那一次。别的任务需要位置时停下来问，不自己打开。自动复原记录在 PC 的 `C:\ProgramData\LocationLock\location-lock.log`。
- 危险命令测试隔离（2026-12-11 定，起因是当天测试脚本在 M4 PRO 误删家目录，PraiseZhu/ai-workspace#159）：含 `rm`、`mv` 或覆盖写入、目标是家目录本身、家目录第一层、`/` 或系统目录的命令，只在 `mktemp -d` 新建的临时目录里、把 `HOME` 指向这个临时目录后测试；`/` 和系统目录只调用判定函数，绝不真执行。写含这类命令的脚本或测试文件一律用文件写入工具（Write/Edit），不用 shell heredoc。发现越界或已误删立即停下回报，不重试、不自行恢复。用例写法见 `global-rules/testing-standard.md`「三」第 9 条，派工包要求见 `rules-lib/agent-dispatch-detail.md`「派工包里的危险命令要求」。
- 开工／收工按当前任务恢复必要上下文或总结即可，不强制询问下一项，不自动扫描全项目、写日报、清理或推送。`workday-sod`／`workday-eod` 已移出 `claude-active`，不可调用。

## 工具与环境

- 工具以当前会话实际暴露的能力、状态和协议为准，不固定绑定某个 CLI、已登录浏览器或另一入口的同名工具。缺工具时报告缺项，选已授权替代，不自行安装、配置或登录。需要认证的服务用适用的现有集成，不用 WebFetch/curl 绕过。`~/.claude/environment-reference.md` 只作定位参考。
- 经 Cindy 开的 Claude 会话不跑本机 hooks（2026-12-07 查实）：这类会话都是远程会话，本机 `~/.claude/settings.json` 里的 hooks 一个都不加载。规则里写「由某 hook 检查、拦截或兜底」的事，在这类会话里要自己做到。最常撞的三项：① zsh 变量后紧接冒号写 `${H}:path`，以 `=` 开头的参数加引号；② `gh issue/pr create/edit` 一律先写文件再用字面路径 `--body-file <文件>`，防命令替换吃字；③ X/Twitter URL 禁用 `WebFetch`/`curl`，一律走 `tweet` 或 `x-ops`。依据和新防护的写法见 `rules-lib/env-pitfalls.md`。
- 密钥、token、私钥、账号、各类 ID（2026-11-19 用户定「agent 别再问我要」，2026-12-02 主库迁到 M4 PRO）：先查密钥目录，不先问用户。`agent-secret find <词>`（代码里的变量名、Devin 密钥名、中文用途都能搜）、`list`、`info <名字>` 给出用途、谁在用、去哪拿；目录是 `~/.config/agent-secrets/catalog.yaml`（明文，不含值），值在同目录加密的 `vault.sops.yaml`。用值只走 `agent-secret run <名字>... -- <命令>`（只注入这条命令的环境变量），不解密到文件、不打印、不放进命令行参数；要粘到网页用 `agent-secret copy <名字>`，推 Devin 云端用 `agent-secret push-devin <名字>`。缺值时跑 `agent-secret missing`，把全部缺项和去哪拿一次列给用户，请他把值复制到剪贴板，再跑 `agent-secret set <名字> --from-clipboard`；不让用户把值贴进对话。state 是 retired / not_needed 的条目不找用户要。用到目录里没有的新密钥或 ID：把 purpose、used_by、where_to_get 写进一个不含值的 yaml 文件，用 `agent-secret catalog-put <名字> --from-file <yaml>` 登记目录（新增或整条替换），再 set，最后跑 `agent-secret check`。密码箱带防改锁（2026-12-11 用户定「都能调用，但不能随便改」）：不手改 `catalog.yaml` 等密码箱文件，不对密码箱文件和文件夹用 chflags 解锁，存值、改值、改目录说明只走 `agent-secret`；维护要解锁时找用户。**主库（2026-12-02 用户定，2026-12-06 起远程取用）**：密钥库主库只在常开的 `m4-pro`，不跨机同步 `~/.config/agent-secrets/`。能解开主库的钥匙只有两把：`m4-pro` 的日常钥匙和 `m1-max` 的恢复钥匙。其他个人设备直接跑 `agent-secret`，远程模式经 SSH 到 `m4-pro` 取值和写入，`--from-clipboard` 读本机剪贴板。三台云主机经 `m4-pro` 建的只读通道取值和查目录，不能写入。`push-devin` 只能在 `m4-pro` 上跑（`zsh -lic "agent-secret push-devin …"`）。取不到时不另建平行新库，注明需在 `m4-pro` 查验。细节见 `global-rules/fleet-topology.md`「跨机连接、密码箱与同步约定」第 2 条。

## 委派

用对应通道派工，用户点名的模型优先。

**Cindy AI 只用国模**（2026-12-05 用户定）：Cindy AI（`provider_id=xd`）只用国产模型（DeepSeek、千问、MiMo、GLM 等）。Claude、GPT、Gemini、Grok 等海外模型一律不走 Cindy AI，用用户自己的订阅（Claude 走 `praise-cloud` / `bwh-la` / PC Antigravity，GPT 走 `art-cindy`，Gemini 走 PC Antigravity）。派 Worker、开会话、设定时任务都适用；用户点名海外模型时也走自己的订阅，不走 Cindy AI。

| 任务 | 通道 | 路由 / 入口 |
|---|---|---|
| 主控（lead）会话，含 BUILD 开 lead | 独立 Cindy 会话 `send_to_session` | `praise-decide` |
| 推进 issue（一个子 issue 对应一个 PR、一个会话） | 独立 Cindy 会话 `send_to_session`（默认 git + gh） | 按 `~/.claude/rules/orca-model-routing.md` 选 `praise-write-*` / `praise-small-*`，见 `open-issue` §6 |
| 审查、单测或 e2e | Orca Worker，传 `model_group` | 审查 `praise-review`，高风险 `praise-review-deep`，e2e `praise-e2e` |
| 电脑操控手测 | Orca Worker 或独立会话 | `praise-handtest`，见 `global-rules/testing-standard.md` |
| 跨平台 PR 测试 | `fleet-pr-test.sh`（Windows） / `handtest-cindy-cloud.sh`（Linux 手测） | Linux 自动回归走 GitHub CI，交互排查才派独立会话，见 `global-rules/testing-standard.md` |
| 其余一次性任务 | native subagent | Claude 看 `~/.claude/rules/agent-dispatch.md`，其他看各自宿主入口 |

## 自动化上线的完成证据（2026-10-26）

定时任务、伙伴、巡检、盯梢这类自动化，「上线完成」不等于 PR 合并或配置写好。报告完成前必须拿到首轮真实运行证据：调度列表里最近一次 run 的状态与结果、它实际派出或处理的工作记录、对外通知是否实际送达。还没跑到第一轮的，只能报「已部署、待首轮验证」，并写明哪一轮、几点、看什么来确认。

## 创建对象前先查重（2026-10-26）

创建伙伴、定时任务、会话、worktree、issue 等持久对象前，先列出现有同名或同职能对象：有就复用或更新，不新建。用户说「我已经建好了 X」之后，后续只绑定这个 X，并撤销或核实自己之前发出的同类创建请求。跨设备或异步创建返回「送达结果未知」时，先查对方是否已创建，不换一条路重复创建。

## 统一审查分级与修复范围

适用于本地 review、服务器审查机、合并后 QA、云端 App（含 Greptile 等）及其反馈处理。所有反馈先核实真实性，再按实际影响归级；来源标签、工具评分和审查状态不直接决定严重度。

**唯一来源**：Mivo 仓的分级（本地自审、服务器审查机、跟进会话与 PR 总管、合并后 QA）以 `PraiseZhu/Review-PR` 的 `mivo/config/severity.md` 为准。新仓 PR 读 `xindong/cindy-mivo-plugin` 的 `MIVO_REVIEW_SKILL_SHA` 指定的版本；该提交来自 `PraiseZhu/Review-PR` 的 `main`，且包含新仓档案。老仓遗留 PR 仍按老仓的分级版本。下表是摘要，其他仓按下表；两者冲突以 `severity.md` 为准（用户 2026-10-23 定）。

| 等级 | 统一定义 | 默认处理 |
|------|----------|----------|
| P0：紧急严重事故 | 正在发生或正常使用即可确定触发的大范围灾难性影响，例如严重泄露、批量不可逆数据损坏、系统性不可用，且缺乏有效隔离。 | 立即止损并修复。 |
| P1：严重缺陷 | 在受支持场景中存在可信、可达的触发路径，导致核心流程失效、严重数据错误或安全／隐私边界被突破。 | 本轮修复并验证。 |
| P2：一般缺陷 | 本 PR 引入或改动范围内已证实的真实问题，影响局部、程度有限，未达到 P1；可能有可接受的绕行办法。另含三类必报：误导性测试、PR 自己写明的验收没达成、声称做过的验证实际没做。 | 本轮修复并验证（Mivo 合并前挡合并；按仓库规则转 issue 跟进的除外）。 |
| P3：改进建议 | 无已证实功能或安全影响的风格、命名、整理、视觉润色；生产行为已正确、PR 也没声称覆盖的补测试或覆盖率建议；不影响结论的措辞；尚无实际收益证据的优化。 | 不报，不进入修复任务。 |

1. **只修确认成立的 P0/P1/P2**，以及完成该修复不可分割的必要改动。P3 不自动或顺手修改，不进入修复清单或修复验收条件，也不作为修复未完成的理由；用户明确追加指定问题时，再按该次授权处理。
2. **保留来源与原始等级，再记录统一等级和理由。** 不机械把 CRITICAL/HIGH 映射为 P0/P1，不直接丢弃外部 P2。审查分级不等于任务排程优先级。
3. **每个拟修 P0/P1/P2 必须给出触发条件、错误行为、实际影响与证据。** 证据不足先做必要验证；仍证实不了的单列「待核实」，不报、不修，也不默认降为 P3 或凭猜测升级。多数票、重复意见、工具分数、修复便宜、通用规范违反或单纯缺测试，均不能单独构成 P2 或升级（缺测试、文档不准只有落在 P2 三类里才算）；不为减少工作降级，也不为过门禁升级。
4. **原始任务要求和真实门禁继续有效。** 必要验证、CI、分支保护、审查证据和合并授权不被本节豁免。若仅有 P3 反馈阻塞外部门禁，明确报告规则冲突，不擅自修复、升档或绕过。旧反馈生成的 P3 修复验收项先明确记为暂缓，不悄悄删除或虚报通过。
5. **不修低等级反馈不等于外发授权。** 回复评论、关闭或 resolve 讨论、推送、转 Ready、合并仍遵守对应授权与流程。脚本硬编码或服务端协议与本节冲突时报告具体阻塞，不声称本文件已改变程序或云端配置。

## Claude 专属

- 自动加载：本文件经 `~/.claude/CLAUDE.md`（软链）加载；`~/.claude/rules/*.md` 自动注入（权威源在 `Project ClaudeHome/claude/rules/`，五机与双云同步，见 `rules-lib/distribution.md`）；`~/.claude/rules-lib/` 按需读，索引在 `rules-lib/_index.md`。运行根 `~/.claude` 自身的规则见 `~/.claude/AGENTS.md`。
- 手动诊断命令（不依赖 agent / skill / hook）：

| 命令 | 用途 |
|------|------|
| `bash ~/.claude/scripts/check-projects-compliance.sh` | 体检所有 `projects/Project*/` 合规状态（git toplevel / .gitignore / CLAUDE.md / VERSIONING.md / pre-commit hook） |
| `bash ~/.claude/scripts/check-projects-compliance.sh --fix` | 体检并自动补缺失/过期的 pre-commit hook（仅这一项自动修） |

退出码：0 全合规 / 1 有不合规 / 2 脚本错误。
