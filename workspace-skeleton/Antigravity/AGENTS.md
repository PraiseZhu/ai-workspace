# Antigravity 工作区规则

本目录是 `/Users/praise/AI-Agent/Antigravity`（Google Antigravity / `agy` 本地工程与编排工作区）。

- **主工作台**：Cindy（已通过本地 ACP 插件挂载 `agy`）。
- **主工作目录与唯一业务源码权威根**：`/Users/praise/AI-Agent/Claude/projects/Project <Name>/`。本目录不复制、不迁移、不建立第二份业务源码权威仓。
- **治理控制面**：长期计划、审查报告、决策记录、交接和 AI infra 产物仍放 `/Users/praise/AI-Agent/Codex/{plans,reviews,references,history,ai-infra}/`。
- **统一长期记忆**：走 Cindy 记忆（`cindy_memory`），不在本目录或 `~/.gemini/` 另建平行长期记忆体系。

## 1. 角色定位（配合 Google AI Ultra 权益）

1. **Ultra 重算力缓冲池**：优先承接大仓库深度阅读、跨仓影响面分析、复杂调研、长上下文推演与方案原型，利用 Google AI Ultra 配额内的 Gemini 4 全系与内含的 Claude Opus 5.5 / Sonnet 5.5 降低既有订阅与中转消耗。
2. **代码级并行编排入口**：沉淀可复用的 `run_workflow` Python 编排脚本（`workflows/`）与 `/swarm` 多代理协作任务模板，负责多文件扇出审查、多维度调研与隔离 worktree 并行实施。
3. **原生多模态与浏览器 / UI 核对**：利用原生图片/PDF/视频/音频理解、`image-generator`、`ego-browser` 与交互 HTML 输出，承接 UI 效果验收、录屏拆解、竞品调研与设计原型核对。
4. **独立个人实验与自动化工程容器**：新建的独立个人小工具与实验工程放 `projects/Project <Name>/`（独立 Git 仓）；进入主线的业务项目直接操作 `Claude/projects/Project <Name>/`。
5. **与 30 TB Google Drive 的分层边界**：Google Drive 仅存冷资产、大体积录屏/视频/PDF 语料、设计素材包与脱敏归档；**严禁**同步 `~/AI-Agent/`、`.git`、密钥或任何运行态目录。

## 2. 规则加载与防截断机制

Antigravity 自动沿目录树向上加载 `AGENTS.md` 与 `GEMINI.md`（单文件硬上限 24,000 bytes，所有 always-on 规则共享 20,000 tokens 预算）。

- **本文件 `AGENTS.md`** 是本工作区唯一完整正文，必须控制在 **12 KB 以内**，严禁粘贴整份 `CLAUDE.md`。
- **同目录 `GEMINI.md`** 只做极简指针，不维护第二份正文。
- **共用工作规则真源**：`/Users/praise/AI-Agent/Claude/capabilities/source/global-rules/CLAUDE.md`（约 48 KB，超单文件上限，不能整份内联），同目录 `fleet-topology.md`（全设备群分工与跨机路由）与 `testing-standard.md`（测试用例七要素与三级跨机验证）。凡涉及以下任一动作前，必须用 `read_file` 读取对应真源章节并严格遵守（冲突时以真源为准）：
  - 开 PR、推送、转 Ready、合并、审查分级（只修 P0/P1/P2，不修 P3）；
  - 建或改 GitHub issue、编写测试用例与判据（`testing-standard.md`）、按 `SC<n>` 验收、写 PR 正文（`make-pr-body.sh` / `check-pr-body.sh`）；
  - 在 Mivo 仓或 Mivo 服务器上工作；
  - 向 Cindy / Orca 派发会话与 Worker（`m3max` 第一主力、`m4-pro` 第二主力兼自动化中枢、`m1-max` 只做交互入口、`praise-cloud`/`praise-playstation` 远程网关与 PR 测试）；
  - 使用密钥、Token、私钥或账号 ID（以 `m4-pro` 上的 `agent-secret` 为准。其他电脑先 `ssh m4-pro`，再用登录 shell 跑。绝不打印或写进文件）；
  - 操作 Windows PC（`LocationLock` 定位服务严禁放开）或出口节点 `bwh-la`（`Praise Linux`，默认不派任何活、不连 SSH，例外以 `fleet-topology.md` 为准）。

## 3. 顶层目录白名单

只允许以下顶层项（机读配置：`.workspace-allowlist`），核对命令：`python3 capabilities/source/scripts/check_workspace.py`。

| 类别 | 允许项 |
|---|---|
| 系统目录 | `.agents/`、`archive/`、`capabilities/`、`projects/`、`reference/`、`tasks/`、`workflows/` |
| 顶层文件 | `AGENTS.md`、`GEMINI.md`、`README.md`、`.workspace-allowlist`、`.gitignore`、`.DS_Store` |

## 4. 目录用途速查

| 内容 | 落点 |
|---|---|
| 已有业务源码 | `/Users/praise/AI-Agent/Claude/projects/Project <Name>/`（直接在该仓执行，不复制） |
| 新建独立个人实验/自动化工程 | `projects/Project <Name>/`（顶层只放 `Project <Name>/`，独立 Git） |
| `run_workflow` Python 编排脚本 | `workflows/<name>/`（含脚本与可选 `workflow.json`） |
| Antigravity 自动发现配置 | `.agents/{skills.json,plugins.json,hooks.json,rules/}` |
| AGY 专属能力源码与无秘密模板 | `capabilities/source/{skills,plugins,rules,hooks,mcp,scripts,templates,tools}/`（默认非 live） |
| 只读参考仓 / 脱敏背景与评测 | `reference/projects/`、`reference/history/` |
| 经授权退休的工程与说明 | `archive/projects/`、`archive/docs/` |
| 任务包 / 脱敏结果 / 已验收摘要 | `tasks/inbox/`、`tasks/outbox/`、`tasks/done/` |
| 长期计划 / 审查 / 治理决策 | `/Users/praise/AI-Agent/Codex/{plans,reviews,references}/` |
| Antigravity 运行态与全局配置 | `~/.gemini/config/`、`~/.gemini/antigravity-cli/`、`~/.gemini/antigravity/`（本机专用，不进本目录） |

## 5. Skill 与能力共享边界

- **零复制共享真源**：通过 `.agents/skills.json`（及本机 `~/.gemini/config/skills.json`）直接引用 `/Users/praise/AI-Agent/Claude/capabilities/source/skills/claude-active/`，自动排除旧 `source-command-*` 包装与 Claude 专属技能。严禁将 Claude 的技能目录复制成第二份副本。
- **AGY 专属能力**：放入 `capabilities/source/{skills,plugins,hooks,mcp}/`。目录存在不等于已启用；修改 `~/.gemini/config/` 或注册 live hook / MCP / 插件须有明确任务授权。
- **隐藏运行根保护**：`~/.gemini/config/`、`~/.gemini/antigravity-cli/`、`~/.gemini/antigravity/` 是本机运行态。默认只读，不读取或输出认证信息、Cookie、Token 或原始会话数据库，不把业务源码或人工报告写进 `~/.gemini/`。

## 6. 红线与工作习惯

1. **沟通**：默认简体中文，结论先行，说人话（把内部名、缩写、脚本名翻成用户能直接听懂的话，路径/命令/代码保留原样）；讲清 3 个以上组件的关系或流程时优先附 Mermaid 图；需要交互对比时生成一次性自包含 HTML 放到目标仓 `_tmp/`。
2. **诚实核实**：推荐功能、模型、命令、技能前先核实本机存在性与真实输出；静态检查不冒充运行验证；不编造未测量的收益。
3. **最小充分改动**：只改当前点名范围；已有业务仓遵循该仓 `AGENTS.md` / `CLAUDE.md` 与真实 CI 门禁；同仓并发用目标仓 `.worktrees/<name>/`，严禁往 `/tmp` 建工作树或动 Cindy 的 `.cindy-worktrees/`。
4. **安全禁令**：绝不提交密钥/Token/`.env`（仅允许 `.env.example`）；绝不写文件到工作区外（`~/Desktop`、`~/Documents`、`~/Downloads`、`/tmp`）或外置盘 `/Volumes/*` 顶层；绝不直接 push 默认分支；提交、推送、合并、部署、跨机破坏性改动须有当次匹配授权。
5. **同步纪律**：Syncthing 已于 2026-11-22 全设备退役卸载；`m4-pro` 上的 Cindy 伙伴「工作台同步管家」统一同步 5 台设备的轻量规则、`.agents/`、`workflows/` 与任务摘要，而 `projects/`、`tools/`、`reference/projects/`、`archive/projects/`、依赖、构建、工作树和 `_tmp/` 均不跨机直接拷目录，独立工程只走 Git（干净 `main` 分支由同步管家自动 `ff-only` 拉齐）。
