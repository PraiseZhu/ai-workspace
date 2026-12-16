# Skill 触发词扫描 · 细则全文

> 触发判定、排除边界与冲突优先级见自动加载的 `rules/skill-trigger-scan.md`。技能本身的常规触发场景直接按已加载的技能 description 判断；本页保留非 skill 的本地命令／脚本入口与模糊匹配。

## 触发词 → 非 Skill 入口与特殊约定

### 常用命令与流程入口

| 触发词 | 入口 | 备注 |
|--------|-------|------|
| 收（单字，非"收工"） | `/收`（斜杠命令） | 收件箱处理（位于 `~/.claude/commands/收.md`，非独立 skill） |
| 新建项目、开个新项目、建个项目、建个 Project XXX、new project、create project、init project | `new-project` | 直接执行不确认（先问 codename/tech/desc 再执行）。**禁止手工 mkdir + git init 绕过** |
| 提交代码、提交项目、commit、git commit | 当前或明确点名仓库的本地提交流程 | 只处理该仓，按仓内规范和 `rules-lib/project-versioning.md` 执行三道闸及适用确认；不扩大为批量，不默认 push |
| 提交所有项目 | `~/.claude/scripts/commit-all-projects.sh` | 明确的批量入口，不是 Skill；先 dry-run 列出项目范围，用户确认后再执行，保留三道闸，不默认 push |

### 本地工具脚本（非 skill，直接调命令）

| 触发词 | 动作 | 备注 |
|--------|------|------|
| 抓 X 视频、下载 X 视频、保存 X 视频、抓推特视频、下载 twitter 视频、x-dl、保存这条推特视频 | `x-dl <URL>` | 默认存 `~/Desktop`；URL 必须是 x.com/twitter.com/status/...；脚本：`~/AI-Agent/Claude/capabilities/source/bin/x-dl` |
| token 节省、rtk gain | `rtk gain` | 查 RTK 累计 token 节省统计；二进制：`~/AI-Agent/Claude/capabilities/source/bin/rtk` |
| 关 figma、关掉 figma、禁用 figma、disable figma | `mcp-toggle figma --off` | 关闭 figma MCP 服务端指令注入，重启窗口后生效 |
| 开 figma、打开 figma、启用 figma、enable figma | `mcp-toggle figma --on` | 重新启用 figma MCP |
| mcp-toggle、mcp 开关、mcp 状态 | `mcp-toggle` | 查看所有 MCP 服务器开关状态 |
| 看派工模型、派工模型是什么、当前派工模型、路由档 | 读 `sync/model-groups.routes.json` 和 `sync/video-routes.json`；看实际生效的在 M3 MAX 或 M4 PRO 上用 `list_available_models` 的 `model_groups` | 10 条 `praise-*` 和 7 条 `video-*`（只在 M4 PRO）路由的候选顺序、强度与所在网关 |

### 计划命令区分

| 触发词 | 动作 | 备注 |
|--------|------|------|
| **裸 `plan ...`**（消息开头 + 空格 + 实质内容） | **EnterPlanMode 工具** | hook 强制触发，见 `~/.claude/scripts/hooks/user-prompt-plan-trigger.js`。中文同义词：做个计划/做计划/出个方案/做方案/计划一下/规划一下 |
| `/plan ...`（斜杠命令） | planner agent | 走 `~/.claude/commands/plan.md`，写计划文档，与 hook 无关 |

---

## 模糊匹配规则

当用户消息不含精确触发词但语义接近、且本轮动作意图确实是研究/分析时：

1. URL + 评价性语气（如"看看这个"、"怎么样"、"分析一下"） → 考虑 `deep-research`
2. 代码仓库 + 明确的研究/尽调意图 → 考虑 `deep-research`；「报告这个测试为什么失败」这类定向诊断不升级
3. "帮我做个 X" 且 X 是研究性质 → 考虑 `deep-research` 或 `research-ops`

否定、引用、文件正文、自动消息即使含这些词也不走模糊匹配。

## 冲突解决

多词命中优先级见 `rules/skill-trigger-scan.md`。
