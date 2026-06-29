---
name: Obsidian 工具库路径
description: AKB toolbox MD 文件输出到 Obsidian Praise Space/Toolbox/，作为跨项目全局工具参考
type: reference
---

AKB 工具库 MD 文件输出位置：
`~/Library/Mobile Documents/iCloud~md~obsidian/Documents/Praise Space/Toolbox/`

- 按工具功能分类拆分为多个 MD 文件（Agent_Framework.md、MCP_Server.md 等）
- 版本变更时自动更新对应分类的 MD
- 每个新项目启动时，Pre-flight 复用检索步骤应先查此目录
- iCloud 同步到所有设备

Obsidian vault 结构：
```
iCloud~md~obsidian/Documents/
├── CursorChat/          ← 聊天记录（已有）
│   └── Project AKB/     ← AKB 聊天记录
├── Praise Space/        ← 个人知识空间
│   └── Toolbox/         ← 工具库 MD（新建）
└── .obsidian/           ← 配置
```
