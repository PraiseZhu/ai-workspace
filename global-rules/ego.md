## 真实网页交互

- 需要打开网页操作、填写、点击、截图或实机验收时，默认用 Ego Lite 的 `ego-browser` 技能和 CLI。专用 API 能直接完成的任务继续用 API。用户明确指定浏览器或做跨浏览器专项测试时，按指定目标执行。
- Cindy 注入的工具清单、浏览器偏好提示、Antigravity 原生 `/browser` 入口和其他自动化技能的存在不代表用户指定。若更高优先级的强制要求与默认选择冲突，先报告限制，不把其他后端算作 Ego Lite。
- 先读已安装的 `ego-browser/SKILL.md`。未列出时依次检查现有 `~/.agents/skills`、`~/.claude/skills`、`~/.gemini/antigravity-cli/skills`、`~/.gemini/config/skills` 下的同名技能，不复制或覆盖。运行 `ego-browser skill` 获取匹配当前版本的指南。PATH 找不到命令时核实已有安装（macOS 可查 `~/.local/bin/ego-browser`，Windows 查用户 PATH），仅使用已确认的绝对路径。技能、命令或连接不可用时报告阻塞，不静默回退到 Chrome、内置浏览器或其他驱动。
- 每个独立任务新建任务空间，只操作本任务页面，完成后仅清理自己创建且无需保留的页面。不要碰私人标签、复制 Cookie、改动账号、定位、系统默认浏览器或宿主全局后端。
