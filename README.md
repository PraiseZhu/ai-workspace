# Praise 个人工作台与四端习惯配置总仓（`ai-workspace`）

本仓库是全部 **5 台个人工作设备**（`m1-max`、`m2-air`、`m4-pro`、`m3max`、Windows `praise-playstation`）的权威配置源；三台 Linux 网关（`praise-cloud`、热备网关 `bwh-la` 与 `praise-cloud-sg`）仅纳入 harness-only 规则/技能同步，`sg-cindy`（`cindy-sg-cindy`）仅同步 `praise-handtest` 国模智能路由与无代理凭据禁读锁，四台云主机均不参与个人文档与笔记同步的跨设备工作习惯、全局规则、工作区目录骨架与四个 AI 工具隐藏目录共享配置的**唯一权威版本源**。

2026-11-22 起，所有设备已彻底停用并卸载 Syncthing，改由 **`m4-pro` 上的 Cindy 伙伴「工作台同步管家」** 每天自动完成五机有序同步。

---

## 一、同步边界（哪些同步、哪些绝不同步）

| 类别 | 包含内容 | 同步方式 |
|---|---|---|
| **1. 全局共用规则** | `global-rules/{CLAUDE,claude-AGENTS,codex-AGENTS,pi-AGENTS,antigravity-AGENTS,devin-AGENTS,task-issue-detail,fleet-topology,testing-standard}.md` | 本仓 Git 权威管理，`apply-harness-live.mjs` 装配到 5 台设备（含 `~/.gemini/config/AGENTS.md` 与 `GEMINI.md` 指针）；`codex-AGENTS.md` 不手写，由 `node sync/build-codex-agents.mjs --write` 把 `codex/codex-only.md`、`CLAUDE.md` 和 `claude/rules/*.md` 拼成 |
| **2. 工作区顶层骨架** | `workspace-skeleton/`（`AI-Agent`、`Claude`、`Codex`、`Antigravity` 的说明与白名单） | 本仓 Git 权威管理，自动对齐 5 台设备 |
| **3. 四个隐藏目录的个人习惯** | `~/.claude/{rules,rules-lib,hooks,scripts,agents,commands,templates}` + 参数化共享配置（`claude/settings.shared.json`、`codex/config.shared.json`、`pi/settings.shared.json`、`gemini/`） | 本仓 Git 权威管理，`apply-harness-live.mjs` 按 macOS / Windows 路径自适应无损合并 |
| **4. 全部个人技能** | 本仓 `skills/`、`codex-skills/`；`review-pr` 从公开的 `PraiseZhu/Review-PR` 克隆（`Claude/capabilities/source/Review-pr`）安装 | `apply-harness-live.mjs` 在 `Claude/capabilities/source/skills/installed/` 逐个技能建软链（本仓技能 + review-pr + 本机自装的技能），`claude-active` 指向它；Review-PR 克隆读不到时保留该机现有 review-pr 并在同步报告里写明；`--skills-source legacy` 可整体切回旧技能仓检出 |
| **4b. 本机配置（真实值）** | `~/.config/ai-workspace/local-values.json`：设备编号、内部域名等运行时要读、但不进任何仓的值（权限 600） | 主份只在 `m4-pro`；`sync-fleet.mjs` 每轮按键合并到其余 4 台：只补缺的键，不覆盖已有非空值、不删键；主份缺失时不写任何文件并告警 |
| **5. 独立 Git 工程仓** | `Claude/projects/Project *`、`Antigravity/projects/Project *`、工具仓 | 仅对**干净的默认分支（`main`）**自动 `ff-only` 拉齐；有未提交改动或切在开发分支的工程**原样保留、绝不覆盖** |
| **6. 非 Git 治理文档与笔记** | `Codex/{plans,reviews,references,history,templates,ai-infra}`、`Antigravity/{workflows,tasks,.agents}`、4 台 Mac 的 `Obsidian` 笔记库 | 「工作台同步管家」三段式（采集 → SHA-256 指纹去重与对账 → 增量分发）双向同步，带 180 天删除墓碑与冲突双版本留档 |
| **🚫 绝不同步（仅留本机）** | 各机密钥/Token（`.credentials.json`、`auth.json`、`agent-secrets` 密码箱只在 `m4-pro`、其他设备远程取用、`.ssh` 私钥、`.env`）、本机历史会话与数据库（`sessions/`、`*.jsonl`、`*.sqlite*`）、依赖与构建产物（`node_modules/`、`.venv/`、`dist/`、`.worktrees/`、`_tmp/`） | 硬编码黑名单隔离，永不读取、不上传、不跨机覆盖 |

---

## 二、目录结构

```text
Project ClaudeHome/
├── global-rules/               # Claude / Codex / Pi / Antigravity 共用全局规则真源
├── workspace-skeleton/         # ~/AI-Agent 顶层与三大工作区骨架文件
├── claude/                     # ~/.claude 跨机习惯资产（rules, hooks, scripts, agents, commands, settings.shared.json）
├── codex/                      # ~/.codex 共享偏好配置（config.shared.json）
├── pi/                         # ~/.pi/agent 共享配置（settings.shared.json）
├── gemini/                     # ~/.gemini/config 共享配置与跨平台技能挂载模板
├── skills/                     # 共享技能源码（清理后并入本仓，运行时真实值从 ~/.config/ai-workspace/local-values.json 读取）
│                               # 迁移说明：原技能仓 PraiseZhu/project-skills 2026-12 并入本仓后只读归档；
│                               # 文中「原技能仓 #N」指它的 issue / PR 编号（PraiseZhu/ai-workspace#242）
├── codex-skills/               # Codex 端技能源码
└── sync/
    ├── apply-harness-live.mjs  # 本机幂等装配脚本（支持 macOS 与 Windows，无损合并配置）
    ├── sync-fleet.mjs          # m4-pro 伙伴运行的五机三段式自动同步引擎（防卡死、去重、墓碑、防误删）
    └── sync-fleet.test.mjs     # 同步与装配核心逻辑单元测试
```

---

## 三、常用命令

### 门禁迁移首次上线

合入门禁迁移后，必须按以下顺序启动第一轮同步。旧版同步进程启动时会载入旧的对账规则，即使随后拉到新提交，仍有可能覆盖链接指向的文件，或删除其他设备尚未迁移的普通文件。

1. 在 `m4-pro` 暂停自动同步触发，等正在跑的旧进程退出。
2. 在 `m4-pro` 的 `~/AI-Agent/Claude/projects/Project ClaudeHome` 检出执行 `git pull --ff-only`，确认已包含迁移提交。
3. 对每台设备的 `Project ClaudeHome` 执行 `git status --porcelain`，确认输出为空。有设备无法确认时先暂停上线。
4. 回到 `m4-pro` 的 `Project ClaudeHome`，执行 `node sync/sync-fleet.mjs`。核对装配结果后恢复自动同步。

```bash
# 1. 在任意一台设备上把最新规则与四个隐藏目录配置装配到本机（支持 --dry-run 预演）
node ~/AI-Agent/Claude/projects/Project\ ClaudeHome/sync/apply-harness-live.mjs

# 2. 在 m4-pro 上查看 5 台设备同步状态
node ~/AI-Agent/Claude/projects/Project\ ClaudeHome/sync/sync-fleet.mjs status

# 3. 在 m4-pro 上手动执行一轮五机同步（支持 --dry-run）
node ~/AI-Agent/Claude/projects/Project\ ClaudeHome/sync/sync-fleet.mjs sync

# 4. 运行全部本地单元测试
node --test ~/AI-Agent/Claude/projects/Project\ ClaudeHome/sync/sync-fleet.test.mjs
```
