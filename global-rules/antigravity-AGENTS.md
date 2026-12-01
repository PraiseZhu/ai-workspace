# Antigravity 全局入口规则（`agy` CLI / `Antigravity.app`）

适用场景：通过 `~/.gemini/config/AGENTS.md` 全局入口或在任意仓库（macOS `~/AI-Agent/Claude/projects/Project <Name>/`、Windows `D:/Users/praise/AI-Agent/Claude/projects/Project <Name>/`）启动 `agy` 时自动加载。本文件严格控制在 24,000 bytes 上限以内；Antigravity 工作区目录细则见 `<AI_AGENT_ROOT>/Antigravity/AGENTS.md`。

## 1. 核心真源指针（做事前按需 `read_file`）

- **工作区根 `<AI_AGENT_ROOT>`**：macOS 为 `/Users/praise/AI-Agent`，Windows（`praise-playstation`）为 `D:/Users/praise/AI-Agent`。
- **唯一业务源码根**：`<AI_AGENT_ROOT>/Claude/projects/Project <Name>/`（直接在目标仓或 `.worktrees/<name>/` 操作，先读目标仓 `AGENTS.md` / `CLAUDE.md`，绝不在 `Antigravity/projects/` 复制业务源码）。
- **治理控制面**：`<AI_AGENT_ROOT>/Codex/{plans,reviews,references,history,ai-infra}/`。
- **三大共用规则真源**（位于 `<AI_AGENT_ROOT>/Claude/capabilities/source/global-rules/`，本文件仅做超长真源防截断导航，冲突一律以真源为准）：
  1. `CLAUDE.md`（约 48 KB，超单文件自动加载上限，勿内联）：开 PR、推送、转 Ready、合并、审查分级（只修 P0/P1/P2，不修 P3）、任务 issue 与 `SC<n>`、Mivo 仓与服务器禁忌、KEEL / Jev、改界面、交互流程、组件状态或动效（截图与 demo，开工前读「PR 纪律」里「PR 按三档附界面证据」一条，改前截图要在动代码前截）、密码箱 `agent-secret` 前必读对应章节。
  2. `fleet-topology.md`：8 台活跃计算节点与移动端的统一命名、既定分工、网关与执行机解耦规则、SSH 与硬件护栏。
  3. `testing-standard.md`：Mivo + Panoptes 七要素测试用例标准、8 条自动化铁律与跨机三级测试路由。

## 2. 设备群分工速查（跨机协同必守）

- **`m4-pro`（`M4 PRO`）**：**自动化主力机 + `Art Cindy` GPT 网关宿主**（全设备可直调其 `gpt-6.2-sol` / `gpt-6.2-astra` / `gpt-6-luna` / `grok-4.6`）。日常交互会话不往 `m4-pro` 塞重编译或普通 PR 开发。
- **`m1-max`（`M1 MAX`）**：**日常主控交互台 + PR 推进 1 号机 + `agent-secret` 密码箱唯一基准机**（密码箱更新中，暂不跨机同步；并发活跃 PR ≤2）。
- **`m3max`（`M3 MAX`）**：**96GB 并行推进 PR 2 号主力机**（并发 >2 或重型构建分流至此；磁盘 `<50 GB` 时先回收旧工作树）。
- **`praise-cloud`（`GoogleCloud`）**：Claude `MAX / PRO` 订阅主网关（组并发上限 10），兼 `Devin` 转发和 Linux `bwrap`/BFF/探针测试（`flock` 单槽串行）。**`praise-playstation`（`Playstation`）**：仅保留 `Devin` 备选和 Windows 分片/打包/浏览器冒烟，不承担 Claude 订阅转发；**严禁触碰或放开 `LocationLock` 定位锁**。跨机送测统一在作者 Mac 上跑 `bash ~/.claude/scripts/fleet/fleet-pr-test.sh run <cloud|win|both>`，不手拼 ssh 命令。
- **`m2-air`（`M2 AIR`）**：家里 7×24 常驻台，宿主「Wi-Fi 管家」（家里网络 + Windows Cindy 保活 + 全设备 8 台 SSH 通道零 token 守护与双控制面秒修），兼随行与 `agy` 调研/多模态机动机。
- **`bwh-la`（`Praise Linux`）**：6C/8G（+8G Swap）/160G/5T 全网干净出口节点兼 **Claude 2 号兜底**（本地并发上限 5，`Devin` 组不变）（`user-1000.slice` 硬限 4C/5.5G），仍**不派重型构建、浏览器、定时任务或非授权 SSH**；例外以 `fleet-topology.md` 的 `bwh-la` 一行为准。
- **`cindy-cloud`（`CindyCloud`）**：腾讯云 Cindy 沙盒主机（Tailscale `100.79.54.16`，`tag:cloud-vps`），仅个人 5 机单向 SSH 可达，严禁云间互联与反连；**严禁跑任何 Claude / Google（含 Antigravity）模型**，仅限 `fleet-topology.md` 指定白名单模型。
- **`iphone`（`Praise iPhone`）**：移动遥控端——回复必须**纯大白话、结论先行**；预览成品做成**自包含单文件 HTML**；给文件路径时必须附带结论或内容摘要。

## 3. 测试与 PR 交付铁律

- 执行 PR 的 Agent 必须亲自写清测试用例七要素（`层次` 8 枚举、`前置`、`步骤`、`期望（看得见）`、`期望（看不见）`、`失败判据`、`反证` + `自动化` 精确路径），修 Bug 必须验证「带修复绿、撤修复红」，单测禁新增 `≥10ms` 真 `setTimeout`，Node 25+ 下统一跑 `npm run test:unit`。
- 习惯配置仓（`PraiseZhu/ai-workspace`）与技能总仓（`PraiseZhu/project-skills`）改动同样必须先建任务 issue、开分支提 PR，禁止直推 `main`；提交 PR 不等于授权合并。

## 4. Antigravity 专属执行护栏（防卡死与工具映射）

1. **`research` 子代理越界超时护栏**：当会话工作目录在 Cindy 对话目录（`~/Library/Application Support/Cindy/...`）而非目标仓内时，只读沙盒 `research` 子代理跨目录读 `~/AI-Agent` 会卡在权限确认并在 60 秒后超时。跨工作区读取一律在主线程并行批量调 `read_file`，或在仓库工作树内用 `self` 子代理。
2. **Cindy 协同工具映射**：查可用模型、建跨设备独立会话（`send_to_session`）走 `mcp_cindy_helper_call_tool`（首次先核对参数 schema）；本机工作树派审查/单测 Worker 走 `mcp_cindy_orca_*`（模型取值现读 `orca-fanout/routing.json`，不凭记忆猜）。
3. **Skill 与运行根保护**：共享技能经 `~/.gemini/config/skills.json` 零复制引用 `Claude/capabilities/source/skills/claude-active/`；长期记忆统一走 `cindy_memory`；`~/.gemini/{config,antigravity-cli,antigravity}` 运行态默认只读，绝不读取或打印凭据与无关会话库。
4. **阶段交接单（四端通用）**：查因→编码、编码→收尾或需并行分叉时，用 `node ~/.claude/scripts/handoff.mjs new <slug> --from antigravity` 在 `<AI_AGENT_ROOT>/Codex/history/handoffs/` 生成 ≤2 KB 交接单后开新会话（`latest` / `show` 可接续 Claude / Codex / Pi 的交接单），避免中途压缩丢细节；细则见 `<AI_AGENT_ROOT>/Claude/capabilities/source/rules-lib/context-checkpoint.md`。
