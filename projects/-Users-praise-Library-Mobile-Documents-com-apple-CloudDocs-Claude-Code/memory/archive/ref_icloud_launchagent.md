---
name: iCloud LaunchAgent wrapper 方案
description: iCloud 路径含空格导致 LaunchAgent bash -c 静默失败，必须用引号包裹路径
type: reference
---

iCloud Drive 路径必然含空格（`Mobile Documents`、项目名等），在 LaunchAgent plist 的 `bash -c` 中引用时必须加双引号。

**Why:** 2026-03-16 发现 com.projectdoki.daily/weekly 自安装以来 runs=0，根因是 bash 断词。launchd 的 StandardOutPath 能处理空格，但 `bash -c` 内部不行。

**How to apply:** 任何在 iCloud 工作区中创建 LaunchAgent / cron / shell wrapper 时，所有路径变量用双引号包裹。重启长连接服务时预留 5+ 秒间隔让服务端释放旧连接。
