# 工作区根目录规则

工作区根：`~/AI-Agent/Claude/`

## 硬规

**禁止在工作区根目录新建散落文件或目录。** 所有新内容必须放在已有系统目录、`Project <Codename>/` 项目目录、或通过 `new-project` skill 创建的新项目目录内。

## 文件类型 → 目标目录速查

| 类型 | 目标目录 |
|------|---------|
| 图片/视频 (`*.png/jpg/mp4/mov`) | `images/` 或 `<project>/assets/` |
| 文档 (`*.md`) | `docs/` 或 `<project>/docs/` |
| 配置 (`*.json/yaml/toml`) | `<project>/config/` |
| 脚本 (`*.sh/py`) | `scripts/` 或 `bin/` |
| 数据 (`*.csv/jsonl/sqlite`) | `<project>/data/` |
| 临时调试文件 | `_tmp/debug/` |
| 新项目 | `new-project` skill → `Project <Codename>/` |

## 违规会被 hook 拦截

新建违规会被 `workspace-root-guard.js`（PreToolUse hook）阻止。
如确需根级文件，加环境变量 `WORKSPACE_GUARD_OVERRIDE=1` 绕过。