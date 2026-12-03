# Antigravity 工作区（Google AI Ultra 工程与并行编排入口）

本目录是 `/Users/praise/AI-Agent/Antigravity`，承接 Google Antigravity（`agy` CLI 与 `Antigravity.app`）相关的编排脚本、个人实验工程、多模态/浏览器任务与专属能力源。

- **主工作台**：Cindy（本地已通过 ACP 挂载 `agy`）。
- **主工作目录（唯一业务源码根）**：`/Users/praise/AI-Agent/Claude/projects/Project <Name>/`（本目录不复制业务仓）。
- **完整规则**：[AGENTS.md](AGENTS.md)（Antigravity 原生入口：[GEMINI.md](GEMINI.md)）。

## 目录结构

```text
~/AI-Agent/Antigravity/
├── AGENTS.md / GEMINI.md / README.md
├── .workspace-allowlist / .gitignore
├── .agents/                         # Antigravity 自动发现层
│   ├── skills.json                  # 与 ~/.gemini/config/skills.json 均只挂 Antigravity/capabilities/source/skills。共享技能由 Cindy 宿主注入（2026-12-03 用户定，避免重复注入）
│   ├── plugins.json                 # 插件清单（默认空）
│   ├── hooks.json                   # 生命周期 hook（默认空）
│   └── rules/                       # 本目录专属细则（默认空）
├── workflows/                       # 可复用 run_workflow Python 多代理编排脚本
├── projects/                        # 独立个人实验/自动化工程（Project <Name>/，独立 Git，不同步）
├── capabilities/
│   └── source/
│       ├── skills/                  # Antigravity 专属技能源
│       ├── plugins/                 # Antigravity 插件包源码
│       ├── rules/                   # 规则模板
│       ├── hooks/                   # Hook 脚本源（非 live）
│       ├── mcp/                     # 无秘密 MCP 配置模板
│       ├── scripts/                 # 只读目录巡检脚本 check_workspace.py
│       ├── templates/               # Workflow / Swarm / 工程模板
│       └── tools/                   # 独立工具仓（不同步）
├── reference/
│   ├── projects/                    # 只读参考仓（不同步）
│   └── history/                     # 脱敏评测与背景索引
├── archive/
│   ├── projects/                    # 经授权退休工程（不同步）
│   └── docs/                        # 退休说明
└── tasks/
    ├── inbox/                       # 任务输入包
    ├── outbox/                      # 脱敏结果与验证结论
    └── done/                        # 已验收摘要
```

## 常用检查

```sh
python3 /Users/praise/AI-Agent/Antigravity/capabilities/source/scripts/check_workspace.py
```

## 运行态与多机同步边界

- **本机运行根（不同步、不入 Git）**：`~/.gemini/config/`（全局配置、技能挂载、MCP、插件）、`~/.gemini/antigravity-cli/`（CLI 会话与日志）、`~/.gemini/antigravity/`（桌面端数据）。
- **五机同步边界（2026-11-22 起）**：Syncthing 已全设备卸载退役；由 `m4-pro` 上的 Cindy 伙伴「工作台同步管家」每天自动同步 5 台工作机（`m1-max` / `m2-air` / `m4-pro` / `m3max` / `praise-playstation`）的规则、`.agents/`、`workflows/`、轻量模板与任务摘要，以及 `~/.gemini/config/{config,skills}.json` 的共享配置项；独立 Git 工程（`projects/`、`tools/` 等）只做干净 `main` 分支 `ff-only` 拉取，不直接拷工作树、依赖和构建产物。
- **Google Drive（30 TB）边界**：只存放大体积非敏感冷资产（录屏、视频、大型 PDF 资料、素材包与离线归档），禁止同步 `~/AI-Agent/` 或任何运行态与密钥目录。
