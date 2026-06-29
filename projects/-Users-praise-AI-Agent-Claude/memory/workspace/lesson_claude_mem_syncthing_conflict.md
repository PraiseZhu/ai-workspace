---
name: claude-mem-syncthing-conflict
description: Syncthing 同步冲突导致 claude-mem 数据库分裂的问题与修复
metadata:
  type: project
---

# Claude Mem + Syncthing 跨设备同步

## 问题

两台 Mac 通过 Syncthing 同步 `~/.claude/` 和 `~/.claude-mem/`，但**同时运行** Claude Code 时，claude-mem worker service 两边都在写数据库，Syncthing 检测到冲突后把一方版本改成了 `.sync-conflict-*.db`，导致观测数据分裂。

## 根因

- claude-mem worker service 在 SessionStart 时自动启动
- 两台 Mac 同时运行 → 两边同时写 `claude-mem.db` → Syncthing 冲突
- 表现：活跃 DB 只有本地 session 的少量观测，另一台 Mac 的大量观测在冲突文件中

## 修复方法

```bash
# 1. 确保只有一台 Mac 在运行 Claude Code
# 2. 合并冲突文件中的观测到活跃 DB
# 3. 用合并后的 DB 替换活跃 DB
# 4. 清理冲突文件
```

## 预防

**同时只操作 1 台 Mac** 是核心约束。如果必须两台都开着，至少确保不同时运行 Claude Code。

## 记忆注入的前提

claude-mem 按 CWD 派生的项目 slug 注入记忆。记忆文件在 `~/.claude/projects/-Users-praise-AI-Agent-Claude/memory/`，所以必须在 `~/AI-Agent/Claude/` 下开 Claude Code 才能看到记忆注入。

[[claude-mem-setup]]