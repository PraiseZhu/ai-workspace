# Claude 工作区规则指针（`~/AI-Agent/Claude`）

本目录工作区规则唯一真源在同目录 [`CLAUDE.md`](./CLAUDE.md)（不在此复写，节省上下文预算）。

- **共用规则**：`~/.codex/AGENTS.md` / `~/.claude/CLAUDE.md`
- **目录与五机同步详规**：`rules-lib/distribution.md`
- **必守底线**：顶层与 `projects/` 严守 `.workspace-allowlist`（业务源码只在 `projects/Project <Name>/`、`reference/` 与 `archive/` 只读）；git worktree 只放 `<仓>/.worktrees/`（不动 Cindy 托管的 `.cindy-worktrees/`）；不写桌面/下载/文档/`/tmp`；不提交密钥；改全局规则/技能/共享配置统一在 `projects/Project ClaudeHome` 走 PR。需要完整细则时 Read 同目录 `CLAUDE.md`。
