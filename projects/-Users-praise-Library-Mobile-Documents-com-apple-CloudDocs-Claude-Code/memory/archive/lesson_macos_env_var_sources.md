---
name: macOS 环境变量持久化排查顺序
description: 排查 GUI 应用继承的环境变量来源时的完整检查链
type: lesson
originSessionId: e8445867-9874-4bf4-93d8-1c01073a8eba
---
GUI 应用（Terminal/Claude Code/iTerm）的环境变量继承链，按优先级从高到低：

1. **launchctl 系统级**：`launchctl getenv VAR_NAME` — 这是 macOS GUI 应用的真正源头
2. **LaunchAgent plist**：`~/Library/LaunchAgents/*.plist` 在登录时调用 `launchctl setenv`，重启后会恢复
3. **shell rc 文件**：`~/.zshrc`、`~/.zshenv`、`~/.zprofile`
4. **settings.json**：应用自己的配置（如 Claude Code 的 model 字段）

排查顺序：
```bash
launchctl getenv VAR              # 1. 当前 launchctl 值
grep -rln "VAR" ~/Library/LaunchAgents  # 2. 找持久化 plist
grep -n "VAR" ~/.zshrc ~/.zshenv  # 3. shell 配置
```

只删 zshrc 不删 launchctl 是常见错误：新窗口 zsh 启动时虽然不再 export，但已经从 launchctl 继承了变量。

修改 plist 后必须 unload/load：
```bash
launchctl unload ~/Library/LaunchAgents/xxx.plist
launchctl load ~/Library/LaunchAgents/xxx.plist
launchctl unsetenv VAR  # 立即清当前会话
```
