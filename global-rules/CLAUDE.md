# Global Rules（Claude、Codex、Pi、Antigravity 共用）

本文件是所有 agent 共用工作规则的唯一真源。Claude 经 `~/.claude/CLAUDE.md` 自动加载；Codex 入口 `~/.codex/AGENTS.md`、Pi 入口 `~/.pi/agent/AGENTS.md`、Antigravity 入口 `~/.gemini/config/AGENTS.md` 只写各自宿主的差异，并指回本文件与同目录专题真源（`fleet-topology.md`、`testing-standard.md`）。共用规则只改这里，其他规则文件写指针，不复写正文（2026-11-08 统一口径：复写的副本曾多次漂移出相反规定）。写给 Claude 的工具名（如 `mcp__cindy__ghost_call`、Skill 工具），Codex、Pi 与 Antigravity 按当前工具清单里的同名能力执行。

## 目录与规则分发

- Claude、Codex、Antigravity 是平级工作入口。业务源码统一在 `~/AI-Agent/Claude/projects/Project <Name>/`；参考项目放 `reference/projects/`，归档放 `archive/projects/`。Claude 工作区文件按 `rules/workspace-structure.md` 放；治理计划、审查、决策和 AI-infra 产物放 `~/AI-Agent/Codex/`；并行编排与多模态工作放 `~/AI-Agent/Antigravity/`。不迁移或复制业务源码，不建 `Codex/projects` 或业务副本，不把运行态或密钥放进治理目录。
- 运行根（`~/.claude`、`~/.codex`、`~/.pi`、`~/.gemini`）的修改需要对应授权；`~/.claude/plugins/` 由 `claude plugin install` 管理。项目规则只在自身范围细化本文件，不突破平台指令、运行根保护或明确批准门。
- 规则与工作习惯怎么到全部 5 台个人工作设备（`m1-max`、`m2-air`、`m4-pro`、`m3max`、Windows `praise-playstation`；2026-11-22 起 Syncthing 已全设备退役卸载，改由 `m4-pro` 上的 Cindy 伙伴「工作台同步管家」统一同步，改了共用规则若尚未跑同步就在交付里写明）：

| 内容 | 真源 | 到其他机器的方式 |
|------|------|------------------|
| 本文件、`{claude,codex,pi,antigravity,devin}-AGENTS.md`、`task-issue-detail.md`、`fleet-topology.md`、`testing-standard.md` | `~/AI-Agent/Claude/projects/Project ClaudeHome/global-rules/`（`PraiseZhu/ai-workspace`） | 合入 `Project ClaudeHome`（或由 `m4-pro`「工作台同步管家」每日 06:30 / 18:30 自动对账分发）后，经 `sync/apply-harness-live.mjs` 装配到 5 台设备（含 `~/.gemini/config/AGENTS.md` 软链与 `GEMINI.md` 指针） |
| `~/.claude/rules/`、`rules-lib/`、hooks、scripts、agents、commands 及四个 Harness 共享配置项 | `~/AI-Agent/Claude/projects/Project ClaudeHome/` | 同上，由「工作台同步管家」统一同步到 5 台设备，无损合并共享配置并保留各机本地密钥、认证与会话不动 |
| 全部共享技能与 Codex 技能备份 | `~/AI-Agent/Claude/projects/Project Skills/`（`PraiseZhu/project-skills`） | 走 PR 合入后，由「工作台同步管家」在 4 台 Mac `ff-only` 拉齐、向 Windows 推送增量 bundle 并刷新软链 |
| `~/AI-Agent` 内非 Git 治理文档（`Codex/`、`Antigravity/` 轻量配置与 `Obsidian` 笔记库） | 五机双向增量（冲突按时间与设备顺位 `m1-max > m2-air > m4-pro > m3max > praise-playstation` 仲裁，双版本留档） | 由 `m4-pro`「工作台同步管家」每日三段式（采集 → 对账 → 分发）自动同步，带 SHA-256 指纹去重与 180 天删除墓碑 |
| 云端测试与网关主机（`praise-cloud`）与出口/热备网关（`bwh-la`） | 全设备角色与禁区见同目录 `fleet-topology.md` | `praise-cloud` 提供 Claude 订阅主网关 与受控 Linux PR 测试；`bwh-la`（6C/8G+8G Swap/160G/5T）是全网出口兼 Claude 2 号兜底（本地并发上限 5）（`user-1000.slice` 硬限 4C/5.5G）。两机的网关账号 `cindy` 规则与技能均由「工作台同步管家」随每天两次同步一并推送（`sync-fleet.mjs gateway`，仅 harness 装配，不参与文档同步，仅 `praise-cloud` 装测试执行器；手动补推先把两个规则仓（`ai-workspace` 与 `project-skills`）在 `m4-pro` 各自 `git pull --ff-only` 到最新 main 再跑 `node sync/sync-fleet.mjs gateway`）。`bwh-la` 仍不派重型构建/浏览器/常驻定时任务或非授权 SSH（例外见 `fleet-topology.md`） |

## 沟通与输出

- 面向用户默认简体中文，包括工具调用之间的旁白和压缩续接后的第一条汇报。代码、命令、标识符、枚举 key、路径、URL、git hash 保持原样。细则见 `rules/output-language.md`。
- 结论先行：第一段直接答结果、是否完成或要用户决定什么。状态类提问首句答 是 / 否 / 百分比 / 阶段名。用简洁连贯的段落；确需比较或顺序时才列清单，没有对应内容不凑栏目。
- 说人话（用户 11-01 至 11-08 在十几个会话里反复要求）：整条回复都用用户认识的词，不只首段。PR 和 issue 写成「PR #123」「issue #45」并带链接。内部名（守卫、盯梢、SC 编号、提交哈希、节点名、测试内部名）换成大白话，或第一次出现时用半句话解释。转述 worker、子代理或自动化的回报时，第一句写做完了什么、现在能不能用、要用户做什么。待用户决定的事只在新增或变化时列，不在每条回复重复。
- 读者没看过你的工具调用、推理和打开过的文件，可能刚从别的事切回来。每条给用户的消息要能单独读懂：不用干活时自己起的叫法或缩写，先说清是什么再引用（2026-11-12，取自 Anthropic《Prompting Claude Fable 5.2》的「Make reports easy to follow」）。
- 保留有助判断、验证或复现的细节，不重复总结，不迎合不适合目标的方案。风险告知要有具体依据；失败要直说：发生了什么、卡在哪、下一步做什么、需要用户决定什么。
- 解释性文字约 80% 贴近 ASD-STE100：一句一事、主动语态、一词一义、术语前后一致、少修饰和比喻。中文只取其原则；代码和标识符不受限。
- 讲清 ≥3 个组件的关系、流程、状态迁移或数据流时，优先附图（Mermaid）；需要交互对比、时间线或大量数据时，生成一次性自包含 HTML。这类产物放目标仓 `_tmp/`，不进 git、不做工程化，不在工作区顶层新建项。讲解视频依赖外部 Key 或本地渲染，仅在用户点名时做。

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

## 代码风格（个人标签，默认适用、非强制）

新增或实质改写代码时，若项目规则、linter、邻近既有模式都没规定，按下面取舍；不重写存量、不加 hook/CI，单独偏离不构成拒绝合并的理由。项目规则、formatter、公开 API 约定、相邻已验证模式一律优先。

1. 文件已经长了就用小写 `// helpers`、`// store slice` 分区；这不是鼓励写长文件。
2. 命名暴露意图与副作用：纯变换用 `to*`、纯读取用 `select*`；有副作用就别用这两个前缀，也别用 `handleData` 这类空名字。
3. 单层守卫用早退；三元只用于两支都短且无副作用的表达式，不套嵌套三元。
4. 失败要看得见：消息含期望值与实际值，但不得含密钥、邮箱、PII 或整个对象；外部输入用显式错误，`assert` 只留给内部不变量。
5. 文档写进可运行示例，并让测试真正执行和断言它。

能力、保存、网络、用户动作缺失时让失败可见（Mivo 做法是 `debugLogger` + toast 或禁用态），不用 `?? noop` 吞掉；可能已存在的 helper 先搜一遍再写。语言细则与教材：`~/AI-Agent/Claude/reference/code-style/`。

## 授权与执行

- 按本轮动作、对象和范围执行。同一任务、对象、范围内的有效授权沿用到后续步骤，不按每条消息重置，也不扩到其他任务、其他 PR 或未来会话。工具自动放行不等于用户授权。
- 「接下来的 issue」「这些 PR」这类说法指当前任务范围内的对象（当前总 issue、本会话负责的 PR），不扩到用户名下其他对象。
- 跳过门禁：跳过任何本地或仓库门禁（`PREFLIGHT_SKIP=1`、`--no-verify`、`SKIP_*` 一类）都要用户授权（2026-11-02 用户选定）。遇到与本次改动无关的固定失败，照常让它拦住，报告失败用例和 main 上同样失败的证据，等用户一句话授权。授权在该 PR、同一批失败用例内沿用，PR 正文写明跳过了什么。例外：`create-pr` 开工时推送的空提交占位（树与 main 逐字节一致，没有可验对象）按该 skill 用仓库自带的跳过开关。
- 生产服务（审查机、Mivo 服务器、合并伙伴等线上服务）换版本、重启或改配置，要用户当次点名该服务。「部署 live」「同步五机 live」默认指 5 台个人设备的 skill 与规则同步。
- PC 定位保持关闭（2026-11-21 用户定）：Windows PC（`Playstation`，SSH 别名 `praise-playstation`）的定位服务、定位组策略、Chrome/Edge 网页定位一律保持关闭。打开或放宽任何一项，包括停用、修改、删除计划任务 `\Praise\LocationLock` 或目录 `C:\ProgramData\LocationLock`，都要用户当次点名授权，授权只管那一次。别的任务需要位置时停下来问，不自己打开。自动复原记录在 PC 的 `C:\ProgramData\LocationLock\location-lock.log`。
- 开工／收工按当前任务恢复必要上下文或总结即可，不强制询问下一项，不自动扫描全项目、写日报、清理或推送。`workday-sod`／`workday-eod` 已移出 `claude-active`，不可调用。

## 工具与环境

- 工具以当前会话实际暴露的能力、状态和协议为准，不固定绑定某个 CLI、已登录浏览器或另一入口的同名工具。缺工具时报告缺项，选已授权替代，不自行安装、配置或登录。需要认证的服务用适用的现有集成，不用 WebFetch/curl 绕过。`~/.claude/environment-reference.md` 只作定位参考。
- 设备能不能接活：各设备要装的工具和现状见 `~/AI-Agent/Claude/reference/devices/device-toolchain.md`。往某台设备派执行会话或实机手测前，先跑 `bash ~/AI-Agent/Claude/capabilities/source/scripts/device-preflight.sh`（远程 Mac：`ssh <别名> 'bash -s' < device-preflight.sh`），有 MISSING 的项先补齐或换设备，不派过去再卡（2026-11-18 复盘：两台测试机因缺 git/node、gh 没登录、旧格式作品库，测试一项没开始）。
- 二级分派的工具（`cindy_helper`、`cindy_scheduler`、`cindy_memory`、`ghost_call` 调用的插件）第一次调用前，先用 `list_tools` / `ghost_info` 读参数 schema，不凭记忆填。
- 异步回执：拿到成功回执才算派出或送达。给忙碌的会话发消息，回执是 queued 就已送达，不重发；要改内容用排队消息的 update 或 steer。
- 记忆统一用 Cindy 记忆（`cindy_memory`，2026-11-01 用户定）。claude-mem 已卸载，它的注入和故障提示一律忽略、不转述。`~/.claude/projects/*/memory/` 下的旧文件记忆只作历史参考，不再写入。多步骤进度用当前宿主的 plan / todo。
- GitHub 身份：用户 2026-11-05 定「自动化调用 GitHub 接口用 GitHub App，不用个人账号」。新写或改动的自动化按此执行；App 凭证的取法先看验收机仓现有接入，查不到就问用户，不猜。现有脚本里仍走个人令牌的部分（看板读写、合并、配额查询）尚未迁移，例外清单待用户定。
- 密钥、token、私钥、账号、各类 ID（2026-11-19 用户定「agent 别再问我要」，2026-11-22 更新单基准库策略）：先查密钥目录，不先问用户。`agent-secret find <词>`（代码里的变量名、Devin 密钥名、中文用途都能搜）、`list`、`info <名字>` 给出用途、谁在用、去哪拿；目录是 `~/.config/agent-secrets/catalog.yaml`（明文，不含值），值在同目录加密的 `vault.sops.yaml`。用值只走 `agent-secret run <名字>... -- <命令>`（只注入这条命令的环境变量），不解密到文件、不打印、不放进命令行参数；要粘到网页用 `agent-secret copy <名字>`，推 Devin 云端用 `agent-secret push-devin <名字>`。缺值时跑 `agent-secret missing`，把全部缺项和去哪拿一次列给用户，请他把值复制到剪贴板，再跑 `agent-secret set <名字> --from-clipboard`；不让用户把值贴进对话。state 是 retired / not_needed 的条目不找用户要。用到目录里没有的新密钥或 ID：先在 catalog 登记（purpose、used_by、where_to_get），再 set，最后跑 `agent-secret check`。**多机策略（2026-11-22 用户定）**：密码箱目前正在整理更新，多设备同步策略尚未启用，**全设备统一以 `m1-max` 上的库为唯一权威基准，暂不跨机同步 `~/.config/agent-secrets/`**。在非 `m1-max` 设备上查不到或 `command -v agent-secret` 为空时，不另建平行新库，先核对环境变量或注明需在 `m1-max` 查验。
- 已知环境坑（实测；跨机器先核对）：
  - 部分 Mac 没装 `rg`：先 `command -v rg`，没有就用 `git grep` 或限定目录的 `grep -r`。不在整个 `~/AI-Agent` 上全盘 grep，会超时。
  - 提交身份只用 `PraiseZhu <290989140+PraiseZhu@users.noreply.github.com>`（推送报 GH007 邮箱隐私时也换成它）。不要自己拼邮箱：`praise@users.noreply.github.com` 这类不带数字 ID 的旧格式会被 GitHub 算到同名的陌生账号上（2026-11-19 查实：github.com/praise 因此出现在 Mivo 贡献者里）。个人工作机全局已配；全局 pre-commit 钩子 `hook.author-guard`（脚本 `capabilities/source/scripts/git-author-guard.sh`）会拦这类邮箱，需 git ≥ 2.54，git 2.50 上不生效。
  - git 报 Xcode license 未同意：命令前加 `DEVELOPER_DIR=/Library/Developer/CommandLineTools` 继续，不让用户输 sudo。
  - `gh issue|pr create|edit` 的正文由 `gh-body-guard` hook 检查：先单独一步把正文写进文件，再 `--body-file <文件>`。不用 `--body "$(...)"`、带变量的路径或同一条命令里才生成的文件。
  - 项目目录名可能带空格（如 `Project Mivo Canvas-Plugin`），路径一律加引号。
  - GitHub GraphQL 每小时 5000 次的配额由本机所有工具共用；撞限额时改用 REST 读 CI（`gh api repos/<owner>/<repo>/commits/<sha>/check-runs`）。
  - `cindy_exec` 的 Bash 连续 300 秒没有输出就会被中止：前台长等待每 30 秒左右打印一行进度，单次调用控制在 280 秒内，分几次接着等；等 CI 直接用 `wait-ci.mjs`（见「委派」）。
  - Mac 的 shell 是 zsh：变量后面紧跟冒号要写成 `${H}:path`（`$H:path` 里的 `:a`、`:h` 会被当成路径修饰符展开，`git show $H:argus/...` 曾因此报错）；参数不以 `=` 开头（`echo ==X` 会被当成 `=命令` 展开报 not found）。
  - SSH 别名：四台 Mac 互连用 `m1-max`、`m3max`、`m4-pro`、`m2-air`（兼容旧别名 `Praise-Mini` → `m4-pro`、`Praise-MacAir` → `m2-air`，裸 `ssh mini` 不可用）；Windows PC 执行 Bash 走 `praise-win-bash`（配了 RemoteCommand，命令只能经标准输入送进去）、传文件走 `praise-playstation`。云端为 `praise-cloud`，2026-11-26 起公网 22 端口已关闭、全设备统一走 Tailscale 内网 `100.74.184.112` + `StrictHostKeyChecking yes`（登录账号：`m2-air` 是 `ubuntu`，`m1-max`、`m3max`、`m4-pro` 与 Windows PC 是 `root`）。跨机测试一律用 `fleet-pr-test.sh`（云端执行器遇到 root 自动切到 ubuntu）；其他远程命令写明目标账号（`sudo -n -u ubuntu` / `sudo -n -u cindy`），不假设登录账号。
  - `list_available_models` 和 `list_projects` 一次返回全部条目（几十个模型、几十个项目的完整路径）：派工模型以 `orca-fanout/routing.json` 为准，`list_available_models` 只在要核对某台设备有没有某个模型时查，带 `agent` 参数、每台设备每轮最多一次；`list_projects` 每台设备每轮最多一次，拿到结果后按目录名定位，不重复查（2026-11-18 复盘：一轮里各查两次，返回内容占了大量上下文）。
  - 查聊天记录（cindy_helper 的 `search_chat_history`）每条命中默认带前后各 2 条原文和计费元数据，`limit` 先用 3 以内、再按需翻页（`limit: 8` 曾返回 6 万多字）；只找某个数或某句话时加 `context_radius: 0`（2026-11-15 `limit: 3` 仍返回约 3 万字）。`get_chat_history` 每条消息同样带计费元数据，会话重建过的还带整段交接说明：只看对话内容时 `limit` 用 5 以内、`roles` 只取要看的一方，再按 `nextCursor` 翻页（2026-11-16 拉 8 条返回约 2.5 万字）。工具结果超限时会存到会话宿主的路径，`cindy_exec` 读不到，只能缩小查询重来。

## 委派

- 共享状态、连续决策和简单任务由当前 Agent 完成；独立任务确实受益时才委派。例外：Codex 会话按 `codex-AGENTS.md` 第 8 条「效率优先、主动并行」执行（2026-11-12 用户定）。委派写清输入、输出、范围和完成标准。独立只读查询可批量；写操作和有依赖的步骤不抢同一工作树。派发不等于完成，责任 Agent 按实际执行渠道核实结果后汇总。
- 通道按任务类型定，三种通道不互相代替；派这三类不再回来问用户（2026-10-28 用户定）。用户点名的模型优先。

| 任务 | 通道 | 模型与设备从哪取 |
|------|------|------------|
| 推进 issue（1 个子 issue = 1 个 PR = 1 个会话；默认 git + gh，不走 KEEL，遇到取舍问 Jev；见 `open-issue` §6） | 独立 Cindy 会话（`send_to_session` 新建；代码落盘在 `m1-max` 或并行溢出分流 `m3max`） | 模型取自 `orca-fanout/routing.json` 的 `session.<类型>`（界面、混合主走 `GoogleCloud` 的 Claude 订阅，`Praise Linux` 兜底，逻辑主走 `M4 PRO` 共享的 `Art Cindy` GPT；具体模型、强度、网关只看 `routing.json`）；其他按用户点名 |
| 审查、单测、裁决（读本机工作树） | Orca Worker（不填跨机 `execution_device_id`，传网关 `agent_device_id`） | `orca-fanout/routing.json` 对应档 |
| 跨平台 PR 测试（Linux 沙盒/BFF/探针；Windows 分片/打包/浏览器冒烟） | 作者 Mac 上跑 `bash ~/.claude/scripts/fleet/fleet-pr-test.sh run <cloud\|win\|both>`；需要在测试机上交互排查时才 `send_to_session` 到 `GoogleCloud` / `Playstation` | 按 `global-rules/testing-standard.md` 三级测试路由执行 |
| 其余一次性任务 | native subagent | Claude 看 `rules/agent-dispatch.md`；Codex、Pi、Antigravity 看各自入口 |

- 主控（lead）的模型由各台电脑上的 Cindy 模型组「Lead Agent」决定（2026-11-15 用户定）：用户日常默认在 `m1-max` 开主控会话并选它。派工不经过模型组，Worker 和执行会话的模型全部取自 `orca-fanout/routing.json`，任务类型的判断标准见 `orca-fanout/references/task-kinds.md`。
- lead 盘点多个 issue、PR、会话的进展或完成度时，默认派子代理只读查，主线程只汇总（用户多次说「派 sub 查」）。
- 派给 Worker、子代理、执行会话的任务默认带这组禁做，除非任务本身就是它：不在主检出跑 `git clean`、`git reset --hard`、`git stash`、`git checkout -- .`；不删未入库文件（`.cindy-worktrees/`、`_tmp/` 曾被 `git clean -ffd` 误删）；只写分配给它的工作树和目标仓 `_tmp/`，不往 `/tmp` 写交付物；`kill`/`pkill` 只针对自己启动的进程。
- 等 CI、本地预检、长测试时，在本轮前台等到结果（或用工具自带的等待），不把等待放进后台后就结束本轮。等 GitHub CI 用 `node ~/AI-Agent/Claude/capabilities/source/scripts/wait-ci.mjs --repo <owner/name> --pr <号> [--head <sha>] [--allow-pending <检查名,…>]`，不手写 `for … sleep` 轮询（2026-11-18 用户定，全入口通用）：单次最多等 270 秒、每 30 秒打一行进度，最后只回一行结论；退出码 0 全过、1 有失败、2 还没跑完（再调一次接着等）、3 PR 版本变了、4 参数或 gh 出错。
- 额度用完或换网关时 lead 不换人（2026-11-01 用户在 3 个会话里纠正）：lead 继续当 lead，只把用不了的执行会话换成备选网关上的新会话，新会话确认接上进度后再归档旧执行会话。只有用户明确说「你来接替 lead」时，新会话才接任，确认接上后归档旧 lead。置顶的会话不归档。

### 独立会话的命名、分栏与归档

凡是用 `send_to_session` 新建的独立会话（批准执行、`open-issue` §6、临时派一个会话推进某件事）都按这一套；Orca Worker 的标题由宿主生成，不在此列。

- 标题写 `#<PR号>-<人话任务名>丨<MMDD>`，例 `#1789-动画跑道与守护丨1104`。日期取派发当天（Asia/Shanghai），`丨` 前后不加空格，不写项目名。人话任务名是说清做什么的中文短名，不超过 14 个字，不抄 issue 标题里的 `[子1/3]`、`[回归]` 这类标签和括号补充。
- 派发时还没有 PR 就先写 `<人话任务名>丨<MMDD>`，并在指令里写明：开出 PR 后马上用 cindy_helper 的 `set_current_session_title` 补上 `#<PR号>-`。接手已有 PR 的会话派发时就带 PR 号；不开 PR 的任务一直不带前缀。
- 显式传 `project_path`，取目标仓主目录对应的 Cindy 项目，让会话进这个项目的分栏。先 `list_projects` 查，没有或 `hidden:true` 就先 `create_project` 登记或恢复。项目置顶由用户在侧栏项目菜单操作，工具不能置顶。
- 归档：PR 合并前不归档派出的会话，派发方验收通过也不归档（2026-11-07 用户定）。PR 合并后，批准执行的 lead 按 `to_archive` 归档；漏掉的和其他派发会话由扫地僧归档（Cindy 连带归档它的 worker）。被接替的旧会话按上一节处理。
- 扫地僧：`m1-max`、`m4-pro` 各跑一份（2 分钟秒清加每日收口），各自只清本机的会话、分支和工作树。`m3max` 目前没有扫地僧，也没有别的清理守护（2026-11-22 核实）：往 `m3max` 派活前先跑设备体检，剩余磁盘低于 `50 GB` 时先回收已合并的工作树；在 `m3max` 上推进的 PR 合并后，由该会话按 `cleanup-branch` 收尾。PR 已合并：会话归档，本地分支和工作树存证后全部清掉，未提交内容也清；远端分支不在清理范围，要删按「删除远程分支」的授权单独处理。PR 还开着、正在运行、置顶的不动。工具：`capabilities/source/scripts/dispatched-sessions.mjs`、`capabilities/source/tools/worktree-patrol/scripts/merged-cleanup.mjs`。

## 网络设备群分工与跨机协同（2026-11-22 用户定）

全设备群的完整分工矩阵、`deviceId`、网关与执行机解耦规则及硬件护栏唯一真源在同目录 **`global-rules/fleet-topology.md`**（取代原「Linux 主机只当网关」单机条款），跨设备派工前必读，核心红线如下：

1. **各司其职**：
   - **`m4-pro`（`M4 PRO`，历史代号 Mini）**：专职自动化总控中枢（常驻 Cindy 伙伴、定时任务、AKB2）兼全设备共享 `Art Cindy` GPT 网关宿主；手工交互会话不把本地重编译或普通 PR 开发塞到 `m4-pro`。
   - **`m1-max`（`M1 MAX`，历史代号 Pro）与 `m3max`（`M3 MAX`）**：主力推进 PR 双机。日常交互默认在 `m1-max`；并发活跃 PR 超过 2 个或需跑大内存构建时分流至 `m3max`（`m3max` 可用磁盘 `< 50 GB` 时先回收旧工作树）。
   - **`praise-cloud`（`GoogleCloud`，Linux）**：Claude `MAX / PRO` 订阅主网关（组并发上限 10），兼 `Devin` 转发和 Linux PR 测试。**`praise-playstation`（`Playstation`，Windows PC）**：保留 `Devin` 备选和 Windows PR 测试，不再承担 Claude 订阅转发。
   - **`m2-air`（`M2 AIR`，历史代号 Air）**：家里 7×24 常驻台，宿主「Wi-Fi 管家」（家里网络 + Windows Cindy 保活 + 全设备 8 台 SSH 通道零 token 守护与双控制面秒修），兼随行与 Antigravity（`agy`）调研/多模态机动机。
   - **`bwh-la`（`Praise Linux`，`223920802ba780898ce76a84ca31b1cef79d37a1c67bf77f3967f51b1ee4492c`，6C / 8GB + 8GB Swap / 160GB / 5TB）**：全网干净出口节点（Xray + Unbound + Tailscale Exit Node），兼 Claude 订阅 **2 号兜底**（本地 `limit=5`，PC 暂停，云端首位；`Devin` 组不变，`user-1000.slice` 硬限 `400% CPU / 5.5GB RAM`）。仍**严禁派发重型构建、无头浏览器、Orca Worker、业务定时任务或非授权业务 SSH**；SSH 例外见 `fleet-topology.md` 的 `bwh-la` 一行。
   - **`cindy-cloud`（`CindyCloud`，腾讯云，Tailscale `100.79.54.16`，公网 `43.159.132.211:22` 应急）**：云端 Cindy 沙盒主机；仅个人 5 机经 Tailscale 内网单向 SSH 可达（`.ssh/cindy-owner-authorized-keys` + ED25519 指纹钉死 + `ForwardAgent no`），三云均挂 `tag:cloud-vps` 严禁互联与反连个人设备；**严禁跑任何 Claude / Google（含 Antigravity）模型或借用海外网关**，仅限本机保留白名单模型（DeepSeek / 千问 4 Max / Grok 4.6 & xAI Personal / MiMo V2.6 / GLM 5.4，见 `fleet-topology.md`）。
2. **网关与执行机解耦**：`agent_device_id` 管模型进程跑在哪个网关，`device` / `execution_device_id` 管代码与测试跑在哪块硬盘。当主控模型本身跑在远程网关时，Cindy 禁止 `create_worker` 跨设备传 `execution_device_id`（报 `INVALID_PARAMS`），跨机推进 PR 或跨机跑测试一律走 `send_to_session` 或确定性 SSH 测试脚本。
3. **测试机硬护栏**：跨机测试统一经 `fleet-pr-test.sh` 送测；`praise-cloud` 执行器（`/usr/local/bin/run-pr-test`）经 `flock` 单槽串行排队并自动清理 `/tmp/pr-test-*`，Windows 执行器的锁和临时目录在 `D:/Users/praise/_tmp/fleet-pr-test/`（不放进 `AI-Agent` 顶层）；`praise-playstation` 严禁触碰或放宽 `LocationLock` 定位锁；不在两台网关兼测试机上挂常驻业务定时任务。

## 测试标准与跨机验证纪律（2026-11-22 用户定）

完整规范见同目录 **`global-rules/testing-standard.md`**（对齐 Mivo 门禁与 [`PraiseZhu/panoptes`](https://github.com/PraiseZhu/panoptes) 自动化验收标准），核心铁律如下：

1. **执行 Agent 必须写清用例与判据**：提审或转正式前，每条验收项必须写齐七要素——`层次`（`static | unit | contract | browser-fixture | cindy-mac | cindy-windows | paid | github-live` 8 枚举之一）、`前置`、`步骤`、`期望（看得见）`、`期望（看不见）`、`失败判据`、`反证`（撤掉哪处生产改动后哪个测试怎么红）与 `自动化` 精确路径。严禁留 `TODO` 或「功能正常」空话。
2. **自动化测试硬红线**：必须真实调用生产函数并独立手算期望值（非静态层禁源码字符串正则匹配）；修 Bug 必过「带修复绿、撤修复红」反证；禁新增 `≥10ms` 真实 `setTimeout`（用 `vi.useFakeTimers()`）；Node 25+ 下统一跑 `npm run test:unit`；多调用方共享函数必补不 mock 被改模块的 `contract` 测试。
3. **三级跨机验证**：第 1 级在作者 Mac（`m1-max` / `m3max`）跑快速单测、类型与交接校验；第 2 级涉后端/沙盒/BFF/探针或全量回归派 `praise-cloud`；第 3 级涉跨平台路径/打包/画布渲染/浏览器夹具派 `praise-playstation`。第 2、3 级统一在作者 Mac 上用 `bash ~/.claude/scripts/fleet/fleet-pr-test.sh run <cloud|win|both> --ref <提交> --cmd "<命令>"` 送测（打单提交快照包传过去，测试机不需要 GitHub 登录，单槽排队，跑完自动清理），不手拼 ssh 命令。PR 正文每条「已验证」注明运行设备、命令与退出码。

## 自动化上线的完成证据（2026-10-26）

定时任务、伙伴、巡检、盯梢这类自动化，「上线完成」不等于 PR 合并或配置写好。报告完成前必须拿到首轮真实运行证据：调度列表里最近一次 run 的状态与结果、它实际派出或处理的工作记录、对外通知是否实际送达。还没跑到第一轮的，只能报「已部署、待首轮验证」，并写明哪一轮、几点、看什么来确认。

## 创建对象前先查重（2026-10-26）

创建伙伴、定时任务、会话、worktree、issue 等持久对象前，先列出现有同名或同职能对象：有就复用或更新，不新建。用户说「我已经建好了 X」之后，后续只绑定这个 X，并撤销或核实自己之前发出的同类创建请求。跨设备或异步创建返回「送达结果未知」时，先查对方是否已创建，不换一条路重复创建。

## PR 纪律

- **只改当次点名的仓。** 裁决拆仓、诊断遗留都不算开 PR 授权；要动其它仓先问。
- PR 按目标仓当前规则、实际 CI／分支保护和用户当次要求验证；不跳过、不删断言、不弱化守卫来制造通过。本地没有全局三审；`submit-pr` 已归档，不调用、不恢复。用户说「提交 pr」「开 pr」走 `thread-to-pr` 的提交段（`pr.md`）。创建、推送、转 Ready、合并按各自授权，同任务已覆盖的不重复问。边界见 `rules/pr-submit-gate.md`。
- **「Mivo 仓」的定义**：从迁移日（`YYYY-MM-DD`，迁移当天填写）起，「Mivo 仓」指 `xindong/cindy-mivo-plugin`。老仓 `xindong/mivo-canvas-plugin` 停止开发。迁移前已开启的老仓 PR 仍在老仓按迁移前的规则收尾，不走新仓流程；老仓自动审查停用后，由维护者接手剩余审查，不跳过老仓门禁。
- 提前开 PR 默认 Draft 的只有 Mivo 仓（见下方 Mivo 节）；其他仓按目标仓规则。
- **转正式后由原会话跟进到底（2026-11-26，PraiseZhu/vigil#488：原会话跟进由用户定，插件开关与总管分工按该 issue 计划默认；适用所有仓）。** 开 PR 的会话转正式后用 GitHub 插件跟进到合并或关闭；各台电脑的 GitHub 插件开关「发完自动跟进」保持开启。常驻机上的 PR 总管只做发现、零消耗杂活、安排跟进方和通知，不改代码、不合并；没有原会话或原电脑离线时的接管与停手见「Mivo PR 生命周期门禁」第 3 条。
- **skill 与习惯配置仓改动也走 PR（2026-11-07 用户定，2026-11-22 更新）。** skill、规则与习惯配置、规则脚本等 realpath 在 git 仓里的能力（如 `PraiseZhu/project-skills`、`PraiseZhu/ai-workspace`、`PraiseZhu/Review-PR`、`PraiseZhu/praise-merge`），改动一律开分支、开 PR，CI 绿后再合入，不直接推 main；合入仍按合并授权执行。合入后由 `m4-pro`「工作台同步管家」（每日 06:30 / 18:30）在全部 5 台设备自动对齐（某台离线时自动跳过，上线后补齐）。
- **PR 按三档附界面证据（2026-11-04 用户定，2026-11-29 改成三档；所有仓、所有作者）。** 界面指用户看到或操作到的东西：界面、画布绘制观感、提示和文案、面板与设置页、快捷键等。证据写在 PR 正文「界面证据」段，第一行写档位；目标仓模板自带「效果展示」这类段时，写在那一段。
  - 不涉及：写「不涉及：<原因>」，一句话说清为什么看不出变化。
  - 样式：只改静态样式（颜色、间距、字号、图标、文案、固定布局），贴「改前 | 改后」并排截图，写明截图环境和没覆盖的场景。
  - 交互：动了交互流程、组件状态或动效，贴改前 / 改后对比截图，再附完整流程 demo。demo 一律用 `qa-hifi-demo` skill（qa 测试）做；改到交互就主动调用，不等用户说「qa 测试」这个触发词。
  - demo 一律用 `node "$HOME/AI-Agent/Claude/projects/Project PR Demos/bin/pr-demos.mjs" add ...` 存进总站，按它打印的步骤用 XD Sites 发布。PR 里贴它打印的本 PR 地址（`https://pr-demos.workers.xd-sites.com/#/<owner>/<repo>/pr-<号>`），不贴总站首页。
  - 没有实机时，截图可以用 HTML 模拟：样式、颜色、文案取代码里的真实值，注明出处（文件:行），写明「HTML 模拟，非实机截图」。它不代替 issue 里要求的实机截图。
  - lead 验收和合并前核对都查这一项，缺了就判「要改」，不转 Ready、不合并。
- **合并**：
  - 用户说「合并」走 `pr-merge`。切换前 Mini 合并伙伴照常接老仓的单；切换后接新 Mivo 仓的单。迁移前已开启的老仓 PR 按上述定义在老仓收尾，不走新仓接单流程。其他仓由说「合并」的会话自己合：required checks 全绿、mergeable 为 CLEAN，并按本节的非 Mivo 仓档位取得当前 head 所需的审查结论，缺的先派 Orca Worker 补齐，再用 gh 合（2026-11-07 用户定；按档位 2026-11-30 用户定）。没有 `local-review` 检查的仓，标准照旧：当前 head 的单审和 e2e 都通过才合，不写检查。单审模型按审查档、按 lead 的 harness 取（2026-11-18 用户定：不再限定 GPT，审查 Worker 加载 review-pr skill 只审不合），不按作者换（2026-11-15 用户定：换家检查由批准执行的 lead 验收承担，取代 11-14「作者是 GPT 的 PR 单审改由 Claude 做」）。这是合并标准，不是开 PR 的门槛。`pr-merge` skill 正文更新前，以这里为准。
  - **新 Mivo 仓的合并条件（用户 2026-12-02 定）**：PR 只指向 `main`；合并前分支须跟上 `main`，解决审查讨论，当前 head 的 `mivo-policy`、`mivo-verify` 和 `review-pr` 均须通过。有当次授权后按本节交 Mini 合并伙伴 squash 合并。批准分三种：
    - **仓库 admin 改自己负责的模块**：自己负责到底，不要求别人批准或做维护者确认。
    - **非 admin 触发产品门**：由新仓 admin 做维护者确认，GitHub 或 Slack 留言都可放行；Slack 留言人的 GitHub 身份须能核对。维护者确认不替代需要的代码负责人批准。
    - **非 admin 未触发产品门**：不需要维护者确认，由模块负责人批准并负责合并。
    - 需要批准的 PR，推送后旧批准失效，最新推送须由其他人批准。作者权限读不到时按非 admin 处理。
    - Mini 在新仓只认审查机 PraiseBuild 在当前 head 打的 `mivo-review:merge-ready` 作为接单信号；非 admin 作者还要同一 head 有新仓检查（`github-actions[bot]`）打的 `review:merge-ready`。`review:merge-ready` 和六个 `status:*` 标签归新仓检查维护；这些标签不替代检查、所需批准或合并授权。
  - **非 Mivo 仓按档位合并（用户 2026-11-30 定，PraiseZhu/vigil#511）。** 新 Mivo 仓和按老规则收尾的老仓 PR 不适用。
    - 谁写档位：常驻机（`m4-pro`）上的 PR 总管用 GitHub App PraiseWatch，在 PR 当前 head 上写名为 `local-review` 的检查，档位记在检查里（免审 / 单审 / 单审 + e2e）。合并流程只认 PraiseWatch 写在当前 head 上的最新一条；读取失败或 head 对不上就停下不合，不能当作没有检查。
    - 档位怎么定：按改动文件自动分，一个 PR 取所有文件里的最高档。免审：只改文档、说明、注释、issue / PR 模板；只要单审：改代码但不碰对外行为；单审 + e2e：会运行、影响用户的路径。拿不准往高档算。分档清单放在 `m4-pro` 的总管配置里，不放进被审的仓，PR 的改动本身改不了档位。
    - 改档：只认 PraiseZhu 本人打的标签 `审查:免审`、`审查:单审`、`审查:单审+e2e`（多个取最后打的），包括他自己的 PR。执行会话、Worker 和 bot 不能改档，也不能自己降档。
    - 各档合并条件（都另需 required checks 全绿、mergeable 为 CLEAN，合并命令前重读一次档位）：免审要求 `local-review` 是 PraiseWatch 写的成功检查，不派审查 Worker；单审只派 reviewer，当前 head 单审通过；单审 + e2e 派 reviewer 和 tester，当前 head 两项都通过。单审和单审 + e2e 两档由合并会话把结论写回 `local-review`，写回成功才合；查出确认成立的 P0 / P1 / P2 写失败、不合。
    - 档位过时：检查写入后档位标签又有增删，或无法核对标签与检查的先后，按单审 + e2e 处理，不把旧的绿色检查当成免审。合并端看不到 `m4-pro` 分档配置的变化：谁把分档配置改得更严，谁就要确认下一轮巡检已在受影响的打开 PR 上写出新档位检查，确认前这些 PR 按单审 + e2e 合。
    - 生效范围：只有在 `m4-pro` 总管配置里开启分档的仓才有 `local-review` 检查。先在 PraiseZhu/vigil、PraiseZhu/ai-workspace 试点，开启时间以 PraiseZhu/vigil#511「上线后验证」为准，要等 PraiseZhu/project-skills#54（合并端核对档位是否过时）合入后才开启。没开启的仓照旧按单审 + e2e 合。
  - **「收尾」包含合并（2026-11-14 用户定）**：用户在当前 session 说「收尾」「全部收尾」或「收尾都收掉」时，若本 session 负责 PR，视为同时授权把这些 PR 按本节合并并完成合并后的部署；直接调用 `pr-merge` skill，把用户原话写进请求。Mivo 仓（`xindong/cindy-mivo-plugin`）只把 `praise-merge/request@1` 请求交给 Mini 合并伙伴。由伙伴按 Mivo 合并顺序和上线流程处理。迁移前已开启的老仓 PR 按本节开头的定义处理。其他仓按本节的档位核对当前 head 所需的审查（没有 `local-review` 检查的仓看单审和 e2e），都满足后由本 session 自动合并，再按目标仓已有部署入口部署。目标仓没有可核实的部署入口时报告未部署，不猜命令。授权只覆盖当前任务和 session，不延伸到其他 PR 或未来会话。
  - 单审只报本 PR 引入、或让行为比 base 更差的问题；base 上同样触发的列为既有问题，不算 P 级，派工包要写明这条口径（2026-11-13 用户定）。合进 base 只同步了分支、PR 自身 diff 逐字不变时，单审和 e2e 只需在新 head 上轻量复核（核对 diff 未变、和新进 base 内容有无相互影响，再重跑受影响测试），做法见 `pr-merge` 第 4 节（2026-11-13 用户定）。
  - 合并、发布、对外播报、生产部署都要当次授权；提交 PR 不等于授权合并，CI 绿或 MERGEABLE 也不是授权。没有当次授权不用 admin 绕过规则强合。
  - 除非用户明确要求，不用审查账号 PraiseZhu 对别人的 PR 提交 Approve。
- **PR 不叠。** 所有 PR 从最新 main 开分支、指向 main，不用另一个 PR 的分支当 base（KEEL `keel_run` 的 `base_ref` 不传别的 PR 分支；批准执行的后一批等前一批合进 main 再派）。目标仓规则明文规定的阶段集成分支不算叠 PR，按该仓规则执行。要用另一个子 issue 新写的代码，就等它合进 main 再开工。例外（2026-11-14 用户定，PraiseZhu/approve-exec#107 合入后才生效）：批准执行的运行章程写明允许预开工时，下游子 issue 可以在上游 PR 被 lead 判通过后先开发，做法是把上游 PR 的分支合进自己的分支；PR 的目标分支仍是 main 或该仓的阶段集成分支，不指向上游 PR 的分支，并保持 Draft 到上游合入、同步目标分支且 CI 全绿。章程没写就不预开工。只是上线有先后：并行开发，按顺序合，排在后面的先同步 main 再转 Ready。会改同一个文件的串行，或合成一个子 issue。合并顺序写成「#A 先进 main，#B 再合」。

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

## Mivo PR 生命周期门禁

- Mivo 仓的 PR 只指向 `main`，提前开 PR 默认保持 Draft。作者要把当前 head 的 `mivo-policy`、`mivo-verify` 和适用的作者 CI（含 `pr-handoff-gate`）推进到全绿。满足这些检查后，按当次授权转 Ready for review；无需先等 `review-pr` 或代码负责人批准。验收机的修正 PR 由 prbot 在作者 CI 全绿后自己转 Ready。转 Ready 后由原会话用 GitHub 插件跟进到合并或关闭（2026-11-26 用户定，PraiseZhu/vigil#488）。交接时报告 PR 状态和 CI 证据。
- 转 Ready 后继续负责（2026-11-26 用户定，PraiseZhu/vigil#488）：作者 session（包括验收机的 prbot）转 Ready 后继续负责 CI 失败和确认成立的 P0/P1/P2 意见（含 Greptile / 服务器审查 `review-pr` 的意见），只修这些，作者不为它们转回 Draft。每次推送前跑仓库门禁和受影响的测试；一轮只推一次。只有作者自己决定要大改时，才按仓库规则转回 Draft 收回 PR；改完重新推到 CI 绿、转 Ready，并重新报告交接证据。
- 常驻机接管（2026-11-26，PraiseZhu/vigil#488：离线 15 分钟由用户定，不换回按该 issue 计划默认；停手次数 11 由用户 2026-11-29 定，PraiseZhu/vigil#507）：没有原会话、或原电脑离线满 15 分钟的 PR，由常驻机（`m4-pro`）上的 PR 总管安排专属会话接管，接管后固定由它跟到合并，不再换回原会话。同一个 PR 修复推送满 11 次仍未收敛，总管让跟进方停手并飞书通知用户；中途不再按次数要求核对根因或换人。
- GitHub 按 `.github/CODEOWNERS` 的匹配路径请求审查。Canvas 页端代码、资源和模块文档由 `@xindong/art-support` 审查；Panel、公共模块、根工程和 Canvas 目录内列出的工程例外由 `@xindong/digital-it-oa-dev` 审查。跨职责的 `joint` 改动由受影响的负责人共同审查。
- 服务器审查机在当前 head 没有 P0、也没有尚未按规则转 issue 跟进的 P1/P2，且满足「新 Mivo 仓的合并条件」中的产品门要求后，才给出通过结论，并由 PraiseBuild 在当前 head 打 `mivo-review:merge-ready`。审查身份不能自批。审查结论不替代所需的代码负责人批准；Agent 不用 PraiseZhu 身份替代码负责人或审查机提交 Approve。

## Mivo 服务器操作禁忌（2026-10-20）

来源：服务器管理员 2026-10-19/20 的说明。在 Mivo 服务器上执行任何命令前对照：

1. 不在个人目录安装软件、放缓存或任何内容；硬盘不够，内容一律写到 `/AIGC_Group` 下。
2. mivo-canvas-plugin 与 mivo-canvas 都由服务账号 `mivo-svc` 运行，项目操作一律 `sudo -H -u mivo-svc …`，不再用 yanjian / zhuzan 身份。部署：`sudo -H -u mivo-svc /AIGC_Group/mivo-canvas-plugin/scripts/ops/auto-deploy.sh`；重启：`sudo -H -u mivo-svc pm2 restart mivo-canvas-plugin`（网页版换 `mivo-canvas`）；看进程：`sudo -H -u mivo-svc pm2 ls`，日志在 `/AIGC_Group/mivo-canvas-plugin-data/pm2/`、`/AIGC_Group/mivo-canvas-data/pm2/`；装审查工具：`sudo /usr/local/sbin/mivo-review-install`（不带参数）。项目目录用 git 前先 `git config --global --add safe.directory <项目目录>`。
3. 不在服务器上直接改代码或切分支，改代码一律走 GitHub PR。
4. 绝不碰 `/AIGC_Group/mivo-canvas-data/pg`（数据库数据）。
5. 网页版每日自动部署已停；插件每天 9:00 / 17:00 自动部署，不另行手动打乱。
6. 写操作前先确认权限和当次授权；管理员说明或截图不等于部署授权。

## 任务 issue 范式（2026-10-20 起；凡是开 PR 都适用）

目的：开工前定清范围、顺序和验收标准，让作者、审查机和自动化 QA 对照同一份目标。条目编号沿用旧版（会话和 skill 里常按「第 N 条」引用）。细节（看板字段、PR 未合就关）见 `global-rules/task-issue-detail.md`。

1. **按触发词，不自动判断；有 PR 就必须先有 issue（2026-10-26 定）。** 「spec」用 `spec` skill 聊需求；「开 issue」用 `open-issue` 建总 issue 和子 issue，先建总 issue 再开第一个 PR。没说「开 issue」时只建这一个 issue，不主动拆总 issue。修 bug、小任务也要先有 issue：属于已有总 issue 范围的挂成它的子 issue，不属于的建独立 issue。总 issue 按 `~/AI-Agent/Claude/capabilities/source/templates/task-issue-parent.md` 写，标题以 `[总]` 开头，含目标与背景、范围与不做的事、**并行/串行原则**（合并顺序和原因）、子 issue 勾选清单、已定决策（日期 + 谁定 + 依据）与待定决策、上线后验证、整体验收标准。所有验收项一行一条：`- [ ] SC<n> <内容>。验证：<层>`，编号从 SC1 连续编；验收机只认带 `SC<n>` 的行。不按模板写的 issue 不算数，先补齐再开 PR。
2. **最多一层子 issue。** 子 issue 下不再挂子 issue；还要拆，就在总 issue 下另开子 issue。
3. **一个子 issue 对应一个 PR；PR 正文和 issue 逐段对应。** 开 PR 前先跑 `bash ~/AI-Agent/Claude/capabilities/source/scripts/check-pr-issue.sh <owner/repo#号>`，不通过就先补 issue。PR 正文写一行 `任务 issue：<owner>/<repo>#<号>`（审查机和 QA 读这一行）；目标仓允许随合并自动关闭的再写 `Closes <owner>/<repo>#<号>`，Mivo 也写（关闭方式见第 7 条）。一个 PR 不跨多个子 issue；要做的超出子 issue 范围时，先改 issue 或另开子 issue。正文按 `templates/pr-body.md`（task-pr/v1）写，按人读的顺序排：改了什么（一句话结论和用户能看到的变化）、界面证据（三档见「PR 纪律」）、验收对照（每条 SC 一行，写状态和证据）、未执行的验证、风险与回滚（含已知缺口）、范围对照、定下的决定；填好的例子在 `templates/examples/`。先跑 `bash ~/AI-Agent/Claude/capabilities/source/scripts/make-pr-body.sh <owner/repo#号>` 生成骨架再补内容；开 PR 前跑 `check-pr-body.sh --stage open <正文文件> <owner/repo#号>`，转 Ready 前跑 `--stage ready <owner/repo#PR号> <owner/repo#号>`；不通过就不开、不转。目标仓有自己 PR 模板的（如 Mivo）用目标仓模板，只在开头写 issue 两行、在验证那一节下加 `### 验收对照` 表（`make-pr-body.sh <owner/repo#号> --repo-template <模板文件>`）。KEEL `pr_open` 的 `sections` 直接传生成好的正文字符串。**Mivo PR 正文开头还要一行 `合并顺序：`（2026-11-08 用户定，PraiseZhu/praise-merge#38）**：没有依赖写 `合并顺序：无`，要等别的 PR 先合写 `合并顺序：等 #PR号 合入后`（写 PR 号不是 issue 号，跨仓写 `owner/repo#号`）。合并伙伴按这一行自动排队合本人 PR，不用再说「合并」；`make-pr-body.sh` 会带出占位，`check-pr-body.sh` 缺行或写不对就不通过。依赖变了就改正文。
4. **子 issue 写清。** 按 `templates/task-issue-child.md`（task-issue/v1）写：目标、范围（可改的文件或模块）、不做、依赖（前置依赖与所属并行组）、验收标准五段必需（`check-pr-issue.sh` 校验这五个二级标题）；原因（含现场证据）、界面与交互预期、参考、待定问题四段补充。验收标准每条可验证并写到能判对错，写明怎么验证、验证到哪一层。待定问题开工后一次问一个，定了写回 issue。审查机与自动化 QA 以子 issue 为任务目标和验收依据。
5. **GitHub 限制：子 issue 必须和总 issue 同一个 owner。** 总 issue 放在多数 PR 所在的仓；别的 owner 的仓里的 PR，在那个仓建 issue，在总 issue 清单里登记为「关联项」并反链。
6. **计划变了先改 issue 再改代码。** 范围、验收标准、顺序或决策变化时，在总 issue 记一行（日期、谁定、原因）。
7. **关闭。** 子 issue 随 PR 合并关闭。Mivo 合并不会按 `Closes` 自动关 issue，由合并方关（praise-merge #29 的合并后补关在 Mini 上线后接手，上线前合并的会话自己关）。全部子 issue 关闭后由验收机逐条验收，通过就自动关闭总 issue（独立 issue 同理）；不通过时验收机开修正子 issue。清单对齐和「验收机为什么还没验」见 `task-issue-detail.md` 第 7 条。
8. **与其他流程衔接。** 走 KEEL 时 `keel_run` 的 `sc` 取自子 issue 的验收标准；批准执行直接吃总 issue／子 issue，不另起编号。目标仓自己的 PR 规则（如 Mivo 的交接文件、Draft 门禁）照常执行。
9. **建、改 issue 不需要再问用户**（2026-10-26 用户定：issue 是给验收机验收、审查机审核用的），自己的仓、组织仓和别人的仓都一样；skill 里「先问」或「不替用户补 issue」的写法以本条为准。
10. **任务看板。** Mini 上的「任务看板同步」每分钟把 PraiseZhu 建的 issue 同步进 https://github.com/users/PraiseZhu/projects/1 ，写 Kind、Status、分组；「关联 PR」2026-10-31 起由箱上 prio-sync 写；「验收」「裁决」由验收方写。改看板同步或处理看板字段前读 `task-issue-detail.md` 第 10 条。
11. **PR 不叠。** 见「PR 纪律」的同名条目。
12. **验收项由验收机打勾。** PR 合并时不手工勾验收项；验收机验收时在子 issue 里勾掉已验证的项，黑盒层（cindy-mac、cindy-windows、paid、github-live）在行尾标「人工手测」，不留空白。
13. **上线后才能验的项，开工前写明。** 写进总 issue「上线后验证」一节：谁验、怎么验、什么时候验（需要时设定时任务）。
14. **PR 没合就关了，要判断错在 PR 还是 issue（2026-10-26 用户定）。** 谁关的 PR 谁当场归入四类之一：换 PR 重做、PR 做错了、issue 本身错了、不做了/说不清（最后一类问用户）。处理方式见 `task-issue-detail.md` 第 14 条。

## KEEL PR 协议（2026-11-07 起只用于修 bug）

- KEEL 只用于修 bug：用便宜的模型跑修 bug 流程、把修复推进成 PR 时才用（2026-11-07 用户定）。其余 PR 不走 KEEL，直接用 git + gh，包括功能开发、`open-issue` §6 派出的会话、「提交 pr」「开 pr」、批准执行。不开 PR 的改动（本地规则、skill、配置、脚本、文档、只改不提交的修复）和只聊方案、评估时也不调用。用户点名「走 KEEL」时照下面走；用户说「不走 KEEL」时修 bug 也直接用 git + gh。批准执行改版前开工、还没收尾的旧 run，照旧按开工包调 KEEL 收尾。
- 走 KEEL 时：
  1. 开工调 `keel_run`（带 `goal`、`sc`、`repo_dir`、`lead`；`lead` 填当前 harness：`claude-code`、`codex` 或 `pi`；会改代码时带 `scope`），之后只照返回的 `next` 推进。旧入口 `pstack_start` 只做迁移。
  2. `next.kind=decide` 时由主控裁决，拿不准用 KEEL 的 `jev`。
  3. `pr_open` 开 PR，`pr_wait` 等 CI，`pr_threads` 分诊评审，`pr_status` 看状态。
  4. 完成标准：`pr_status` 的 `nextAction` 是 `report_mergeable`，或报出具体阻塞（缺权限、缺环境、预算用完）。交接车道 `pr_ready` 成功后变为 `stopped_after_handoff` 只表示 KEEL 这一段结束，不算任务完成（2026-11-27 lead 定，PraiseZhu/ai-workspace#32）：PR 转正式后照「PR 纪律」的「转正式后由原会话跟进到底」，由同一个会话用 GitHub 插件跟进到合并或关闭，交接后的修复不经 KEEL 的 `pr_*` 工具推送或回帖。看到 `handoff` 表示该调 `pr_ready` 交接，不是结束。`verify_current_head` 表示要派一个不是作者的模型验证当前提交，由验证者按 KEEL 手册第 10 条写验证状态。
  5. 调用方式：`ghost_call`，`ghost_id=keel`，`tool` 填上面的工具名。subagent 没有该工具时，把要做的调用回传给父 session 代调。没有 KEEL 工具时说明 `KEEL_UNAVAILABLE`，按目标仓规则继续，不能假装调用过。
  6. 自动化提示词里另有车道要求的，按提示词执行。

## JEV 决策协议

- `JEV`、`jev 决策`、`问 Jev` 是显式触发词，调用 `jev-decision` Skill。除此之外，只在四类决定前先问 Jev：不可逆的取舍；扩大任务范围；派工会明显多花钱；几个方案的代价或风险差别大。单个文件内的实现细节、纯读取和事实唯一确定的动作不用问（2026-11-12 用户定收窄，依据 Anthropic《Prompting Claude Fable 5.2》的「Approvals」一节：不点名具体动作的审批规则会扣住大量日常请求）。
- 调用：`ghost_call`，`ghost_id=keel`，`tool=jev`（旧 `typesafe-jev/evaluate` 已停用）。参数用简写 `{question, kind: "choice"|"score"|"yesno", options 或 levels, context}`，或与旧 evaluate 相同的 `{state, questions}`。Pi 经 `cindy_mcp_call_tool` 网关调同一插件。
- 调用成功后保留 Jev 的选择、置信度或概率，再结合代码和验证做最终决定。Jev 是判断参考，不是事实证明。
- Jev 不可用（KEEL 插件未启用返回 `GHOST_ASLEEP`、没有工具等）时，返回一次 `JEV_UNAVAILABLE`，在汇报里写一句「KEEL 插件未启用，本次判断未经 Jev」，然后按自己的判断继续；不反复让用户去开插件，不假装调用过。
- Worker 和 subagent 遇到决策时优先自己调用；工具面没有 Jev 时，把问题、选项、上下文和建议以 `JEV_DECISION_REQUEST` 回传给父 session。

## Claude 专属

- 自动加载：本文件经 `~/.claude/CLAUDE.md`（软链）加载；`~/.claude/rules/*.md` 自动注入（多数只在本机，见「目录与规则分发」）；`~/.claude/rules-lib/` 按需读，索引在 `rules-lib/_index.md`。运行根 `~/.claude` 自身的规则见 `~/.claude/AGENTS.md`。
- 手动诊断命令（不依赖 agent / skill / hook）：

| 命令 | 用途 |
|------|------|
| `bash ~/.claude/scripts/check-projects-compliance.sh` | 体检所有 `projects/Project*/` 合规状态（git toplevel / .gitignore / CLAUDE.md / VERSIONING.md / pre-commit hook） |
| `bash ~/.claude/scripts/check-projects-compliance.sh --fix` | 体检并自动补缺失/过期的 pre-commit hook（仅这一项自动修） |

退出码：0 全合规 / 1 有不合规 / 2 脚本错误。
