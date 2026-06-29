# 待办生命周期规则

## 状态模型

```
[ ] pending → [>] in_progress → [x] done (YYYY-MM-DD | evidence)
                                [~] cancelled (reason)
```

- `[ ]` 待办：未开始
- `[>]` 进行中：Agent 正在处理相关工作
- `[x]` 完成：附带日期和证据
- `[~]` 取消：附带原因

## 文件格式

路径：`~/.claude/history/todos/YYYY-MM-DD.md`

```markdown
# 待办 — YYYY-MM-DD

## 高优先级
- [ ] 任务描述 {keyword1,keyword2} → plan:xxx
- [x] 已完成任务 {keywords}
  completed: 2026-04-12 | evidence: test_xxx.py 16/16 passed

## 进行中（继续）
- [>] 正在做的任务 {keywords}
  started: 2026-04-12

## 低优先级
- [ ] 低优先级任务 {keywords}
- [~] 已取消任务 {keywords}
  cancelled: 2026-04-12 | reason: 需求变更

## 备注
- 自由格式上下文笔记
```

## Agent 行为规则

### 规则 1：开始工作时标记 [>]

当 Agent 开始处理与某条待办明确相关的工作时，**立即**读取当前待办文件并更新对应条目为 `[>]`，追加 `started: YYYY-MM-DD`。

### 规则 2：完成工作时标记 [x]

当 Agent 完成与某条待办相关的工作时（auto-harvest 检查点 1 触发），更新为 `[x]`，追加 `completed: YYYY-MM-DD | evidence: <证据>`。

证据类型：
- 测试通过记录：`test_xxx.py N/N passed`
- Checkpoint 路径：`checkpoints/xxx.md`
- Commit hash：`abc1234`
- 文件创建/修改：`path/to/file created`

### 规则 3：发现新工作时追加

工作过程中发现新任务时，追加到当天待办文件末尾对应优先级区块。

### 规则 4：匹配方式

用待办条目中的 `{keywords}` 与当前工作内容做语义匹配。不要求精确匹配——Agent 使用判断力：
- 关键词有交集 → 大概率匹配
- 工作内容是待办的子任务 → 匹配
- 完全无关 → 不匹配

### 规则 5：不创建空文件

当天无待办时不创建文件。EOD 结转时如果所有条目都是 `[x]` 或 `[~]`，次日文件仅在有新待办时才创建。

## 四层保障

| 层 | 时机 | 动作 | 详见 |
|---|---|---|---|
| L0 hook | TaskUpdate(completed) + Agent 结束意图 | Gate 1 自动标 [x]；Gate 2 通过 stderr 提醒未更新的 [>] | 下方 L0 说明 |
| L1 检查点 | auto-harvest 检查点 1 | 强制 Read 待办 → 匹配 → 更新（L0 兜底） | `rules/auto-harvest.md` |
| L2 EOD | 收工流程 | 未完成验证 + 结转 + 新增 | `skills/workday-eod/SKILL.md` |
| L3 SOD | 开工流程 | 新鲜度验证 + 过期标注 | `skills/workday-sod/SKILL.md` |

## L0: Hook 硬门控

### Gate 1: PostToolUse on TaskUpdate
当 Agent 调用 `TaskUpdate(status: "completed")` 时，hook 自动：
1. 提取任务 subject + description 的关键词
2. 匹配近 3 天待办文件中的 `{keywords}`（无 keywords 的条目用文本模糊匹配，阈值 >= 3）
3. 命中 → 自动标记 `[x]` 并附 evidence
4. 原子写入（tmp + rename）防并发冲突

脚本：`~/.claude/scripts/hooks/post-taskupdate-todo-sync.js`

### Gate 2: Stop hook 提醒（非阻塞）
当 Agent 响应包含结束意图信号且仍有 `[>]` 条目时，通过 stderr 提醒 Agent 更新（不打断执行）。
- 结束意图信号：含"完成/搞定/done"等关键词、以问号结尾、或短响应 < 200 字符
- 同一会话最多提醒 2 次（防刷屏）
- 非工作时间（workday-status.json = off）不门控

脚本：`~/.claude/scripts/hooks/stop-todo-gate.sh`
