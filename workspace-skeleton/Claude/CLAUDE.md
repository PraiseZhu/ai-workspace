# Claude 工作区规则（`~/AI-Agent/Claude`）

本目录是元工作区（非 git repo），承载全部活跃业务源码仓（`projects/Project *`）、能力源（`capabilities/`）、只读参考（`reference/`）与归档（`archive/`）。与 `~/AI-Agent/Codex` 并列：业务源码只在 `projects/Project <Name>/`，治理产物放 `~/AI-Agent/Codex/`。共用工作规则见 `~/.claude/CLAUDE.md`，目录放置、五机同步与运行时↔源码映射详规见 `rules-lib/distribution.md`。

## 1. 顶层与 `projects/` 目录白名单

- 顶层仅允许 `.workspace-allowlist` 列出的项：`archive/`、`capabilities/`、`projects/`、`reference/`、`CLAUDE.md`、`AGENTS.md`、`README.md`、`.workspace-allowlist`、`.DS_Store`（`workspace-root-guard.js` 拦截违规创建）。
- `projects/` 顶层只放 `Project <Codename>/`（由 `new-project` 创建），禁止在 `projects/` 顶层放 `*-worktrees/`、`*-wt`、`_backup/`、`workday/`、沙盒或散落文件；工具仓放 `capabilities/source/tools/`。
- 活跃项目要点：`Project Cindy-Mivo-Plugin` 为 Mivo 日常源码仓（`Project MivoCanvas` 跟随不改）；`Project ClaudeHome`（`PraiseZhu/ai-workspace`）为全局规则、技能、扫地僧（`tools/lethe/`）与四端共享配置的唯一真源（`review-pr` 来自 `capabilities/source/Review-pr`）；`Project MivoSentry` 只发现不改；`reference/` 与 `archive/` 只读不构建；Mini 的 `~/pr-autopilot-runtime/state` 勿清。

## 2. 项目内部容器（须 gitignore）

| 类型 | 落点 | 规则 |
|---|---|---|
| Cindy 会话树 | `<仓>/.cindy-worktrees/<名>/`（`cindy/<名>`） | Cindy 产品托管，不手工搬删，不塞 feature 树 |
| PR / Orca / 试验树 | `<仓>/.worktrees/<名>/`（review-pr 用 `review-pr/pr-<N>/`，试验用 `test/<名>/`） | 禁 `/tmp` worktree；`EnterWorktree` 只用 `path:` |
| 备份 / 临时调试 | `<仓>/_backup/<名>/`、`<仓>/_tmp/{test-runs,stray-worktrees,debug}/` | 不放工作区根级；日任务只隔离不删内容 |

## 3. 工作区红线

1. 不在工作区顶层或 `projects/` 顶层新建白名单外项；新项目必须进 `projects/Project <Name>/`。
2. 不提交 `.venv`/`node_modules`/构建缓存或任何 secret/token/API key/`.env`（仅 `.env.example` 允许）。
3. 不写文件到 `~/Desktop`、`~/Documents`、`~/Downloads`、`/tmp`（例外：`~/.claude/` runtime 与 `~/AI-Agent/Codex/` 治理目录）；不在 `/Volumes/*` 新建顶层项，备份/导出/清理产物先问落点（已有 Obsidian vault 内正常编辑除外）。
4. 不在 `~/.claude/` 放业务代码，也不在 `~/AI-Agent/Codex/` 放 live runtime、secret 或业务源码树。
5. 不直接 push 默认分支；改全局规则、技能、hook 或共享配置一律在 `projects/Project ClaudeHome` 走 PR（本地立即生效跑 `node sync/apply-harness-live.mjs`），由 `m4-pro`「工作台同步管家」同步五机。

## 4. 权威指针

- 共用规则：`~/.claude/CLAUDE.md` | 目录与五机同步：`rules-lib/distribution.md` | 顶层白名单：`.workspace-allowlist`
- 项目内部详规：`rules-lib/project-structure.md` | 同步/装配异常：`rules-lib/skill-backup.md` | 代码风格：`reference/code-style/`
