---
name: bash32-lowercase-no-param-expansion
description: macOS 默认 bash 3.2 不支持 ${var,,} 大小写转换，必须用 tr 命令替代
metadata:
  type: feedback
---

macOS 系统自带 bash 版本是 3.2（历史原因：GPLv3 许可），`${var,,}` 和 `${var^^}` 参数展开是 bash 4.0+ 特性，在 macOS 上执行会报 `bad substitution`。

**Why:** 在 gd-review2-plan-template-preflight-smoke.sh 中使用了 `${missing_field,,}` 做小写转换，本地 bash 3.2 报错，导致 smoke 脚本无法运行。

**How to apply:** 写 bash 脚本时，所有大小写转换统一用：
```bash
lower="$(echo "$VAR" | tr '[:upper:]' '[:lower:]')"
upper="$(echo "$var" | tr '[:lower:]' '[:upper:]')"
```
不要使用 `${var,,}` / `${var^^}` / `${var^}` — 这些需要 bash 4+。如项目明确要求 bash 4+，在脚本顶部加 `#!/usr/bin/env bash` 并在 README 说明依赖 `brew install bash`。
