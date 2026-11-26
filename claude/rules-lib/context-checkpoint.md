# 阶段交接单（Phase Handoff，四端通用）

> 适用：Claude、Codex、Antigravity、Pi 全部四端（macOS / Linux / Windows）。
> 核心原则：**换阶段写短交接单开新会话（或中途分叉并行），代替长会话中途压缩**——避免破坏缓存、丢行级细节和重读文件。

## 什么时候写交接单（3 个自然节点 + 2 个主动触发）

不再靠心算工具调用次数，改在下面节点触发：

1. **查因 / 调研定论 → 动手改代码前**（例如先用长上下文模型读透仓库定位根因，再写交接单切干净新会话精准改代码）。
2. **改完且测试全绿 → 收尾写 PR / 验收前**。
3. **中途冒出独立支线任务**：写短交接单或直接新开/分叉会话，不把两件不相关的活塞进同一长对话。
4. **用户明确要求**：用户说「写交接单 / 换新会话 / 存档 / checkpoint / 保存进度」。
5. **同一问题连续修 3 次仍卡壳**：写清已排除方向和现场，换干净上下文重来。

## 统一命令（四端同一入口）

脚本由 `apply-harness-live.mjs` 自动同步到每台设备的 `~/.claude/scripts/handoff.mjs`：

```bash
# 1. 生成交接单（自动抄录目录、分支、HEAD、未提交改动；--from 可选 claude|codex|antigravity|pi）
node ~/.claude/scripts/handoff.mjs new <slug> \
  --from <claude|codex|antigravity|pi> \
  --phase <investigate-to-code|code-to-pr|fork|pause> \
  --goal "一句话目标" \
  --decision "已拍板结论（可多次传参）" \
  --verified "已跑验证与结果（可多次传参）" \
  --next "新会话第一件具体动作，写到文件或函数" \
  --file "/abs/path/to/file:10-40"

# 2. 校验必填段、无 TODO 占位且体积 ≤ 2 KB（通过才交给新会话）
node ~/.claude/scripts/handoff.mjs check <交接单路径>

# 3. 新会话快速找到或读取最新一份交接单
node ~/.claude/scripts/handoff.mjs latest
node ~/.claude/scripts/handoff.mjs show
```

## 落盘路径与硬要求

- **唯一落盘目录**：`<AI_AGENT_ROOT>/Codex/history/handoffs/`（macOS 为 `~/AI-Agent/Codex/history/handoffs/`，Windows 为 `D:/Users/praise/AI-Agent/Codex/history/handoffs/`），随工作台同步管家跨五机自动同步。
- 旧路径 `~/.claude/history/checkpoints/` 已停用，不再写入。
- **体积硬上限**：≤ **2 KB**（约半页纸）。只记目标、已定结论、当前现场、验证状态、下一步和待回应请求，不粘贴大段 diff、完整工具日志或整份计划正文。
- 交接完成后直接把交接单路径发给用户，建议措辞：
  `已生成交接单：<路径>（≤2 KB）。开新会话直接把这条路径发过去即可无缝接着干。`

## 兜底边界

- 若仍意外触发宿主自动压缩，继续按同目录 `compact-contract.md` 执行（保留目标/状态/下一步/关键文件，不重跑已完成动作），`token-optimizer/measure.py` 的兜底快照钩子保持不变。
