# Claudian 一键补丁系统 — LEGACY

> Created: 2026-04-26
> Type: project_decision

> LEGACY: Claudian is no longer part of the active AI-Agent Claude workspace flow.
> Keep this note for history only. Do not recreate the old iCloud script path unless the user explicitly asks to restore Claudian.

## 是什么

Claudian 插件更新会覆盖 `main.js` 和 `styles.css`，导致 5 项自定义补丁丢失。统一 Node.js 脚本一键恢复全部补丁。

## 文件位置

```
LEGACY iCloud path, do not use for new work:
~/Library/Mobile Documents/com~apple~CloudDocs/Claude Code/scripts/
├── patch-claudian-all.sh              ← 入口脚本（bash）
└── claudian-patches/
    ├── patcher.js                     ← 核心引擎
    ├── 01-models.js                   ← 模型列表（Opus 4.6/4.7）
    ├── 02-cancel-fix.js               ← Cancel 修复
    ├── 03-image-persist.js            ← 图片持久化
    ├── 04-video-drop.js               ← Video 拖放
    └── 05-tab-switcher.js             ← Tab 切换
```

LaunchAgent wrapper: `~/.claude/scripts/claudian-tab-patch-wrapper.sh`（自动触发）

## 5 项补丁

| # | 名称 | marker | 涉及文件 |
|---|------|--------|---------|
| 1 | 模型列表 | `Gateway: claude-opus-4-6` | main.js |
| 2 | Cancel 修复 | `[PATCH] 切 conversation` | main.js |
| 3 | 图片持久化 | `Claudian Image Persist Patch` | main.js |
| 4 | Video 拖放 | `VideoFrameExtractor` | main.js + styles.css |
| 5 | Tab 切换 | `[PATCH] Claudian Tab Switcher` | main.js |

## 用法

```bash
# 一键恢复
bash ~/Library/Mobile\ Documents/com~apple~CloudDocs/Claude\ Code/scripts/patch-claudian-all.sh

# 仅检查状态
bash ~/Library/Mobile\ Documents/com~apple~CloudDocs/Claude\ Code/scripts/patch-claudian-all.sh --check
```

## 自动触发

LaunchAgent `com.claudian.tab-patch.plist` 通过 WatchPaths 监控 main.js 变化，自动调用 wrapper → `patch-claudian-all.sh`。

## 用户可能怎么说

- "Claudian 补丁挂了" / "更新 Claudian 补丁" / "补丁报错了"
- "模型列表没了" / "Cmd+1 没反应" / "拖视频不行了" / "图片没保存"

## 维护方式

- **改现有补丁**：编辑对应 `0x-xxx.js`，更新 `anchor`（必须是 Claudian 原版代码）
- **加新补丁**：新建 `06-xxx.js`，patcher.js 自动扫描
- **删补丁**：删对应 `.js` 文件

## 常见故障

Claudian 大版本更新改代码结构 → `anchor` 匹配不到 → 脚本报 `❌ anchor 未找到`。此时需要：
1. 读新版 main.js 找到对应代码段
2. 更新补丁模块的 `anchor` 字段
3. 重新跑脚本验证
