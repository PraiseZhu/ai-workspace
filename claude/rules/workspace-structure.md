# 工作区根目录规则

守两层 root，各有自己的白名单：

| Root | 允许的顶层项 | 白名单文件 |
|------|------------|-----------|
| `~/AI-Agent/`（总工作区） | `Claude/` `Codex/` `Antigravity/` `AGENTS.md`（TRAE 2026-10-04 退役，Cursor 2026-11-21 退役） | `~/AI-Agent/.workspace-allowlist` |
| `~/AI-Agent/Claude/`（主工作区） | `archive/` `capabilities/` `projects/` `reference/` + `CLAUDE.md` `AGENTS.md` `README.md` | `~/AI-Agent/Claude/.workspace-allowlist` |

## 硬规

**两层 root 的顶层都不允许新建散落文件或目录。** 新内容必须放进已有顶层项之内。

**判据是"会不会新建顶层项"，不是"路径写在第几层"** —— `<Claude>/newdir/a/b.md` 同样违规，因为它会造出 `newdir/` 这个顶层目录。

放置路径、工作区守卫的修正方法和五机同步见 `rules-lib/distribution.md`。
