# 工作区根目录规则

两层工作区根的允许项分别记录在 `.workspace-allowlist`。同步管家每轮以 `sync/check-workspace-roots.mjs --root <AI-Agent 根>` 只读检查，违规项进入同步报告。

新增顶层项前先更新对应白名单。文件放置与五机同步见 `rules-lib/distribution.md`。
