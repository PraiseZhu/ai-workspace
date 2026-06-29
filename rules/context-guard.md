# 上下文守卫（Context Guard）

## 新会话自动上下文加载

在每个新对话的**首次回复前**：

1. 读取 `~/.claude/history/digest/` 下最新一份按日 digest（~3KB，浓缩动态摘要）
   - 不存在时降级：读取 `~/.claude/history/checkpoints/` 下最近 1 个 checkpoint（< 5KB）
   - ~~agentic.weak_rules 已下线，跳过~~
2. 读取 `~/.claude/history/harvest-tracker.json`，执行以下检查：
   - `entries` 中有 `status: pending` 且 `occurrences >= 2` 的条目 → 按 auto-harvest 规则直接创建
   - 统计 `freshness < 0.3` 的非 archived/rejected entries 数量 → 数量 > 0 时内部标记"记忆漂移风险"
   - ~~agentic_review 已下线，跳过~~
2.5. 检查 `~/.claude/state/harvest-pending.json`
   - 存在 → 读取 `timestamp` / `cwd_kind` / `cwd` / `recommended_cwd` / `legacy_cwd`，内部标记「上次会话未执行收工/收割，可能有未保存的决策」
   - `cwd_kind: legacy_icloud` → 不得继续使用 `legacy_cwd`，优先切到 `recommended_cwd`
   - `cwd_kind: outside_ai_agent` → 要求确认工作区，默认推荐 `/Users/praise/AI-Agent/Claude`
   - 检查默认只读；只有在提示已记录后才执行 `~/.claude/scripts/sod-check-harvest-pending.sh --consume`
   - 不存在 → 跳过
2.6. 清除 AKB 门控 token（强制每个新会话重新预读）
   - `rm -f ~/.claude/.akb-gate-token`
   - 这确保新功能任务开始前必须重新搜索知识库
3. CLAUDE.md 已自动加载
   - ~~agentic-session.md 条件加载已下线，不再自动加载~~
4. **健康档案日文件新鲜度检查**（仅 About Praise 工作区）：
   - `ls <workspace>/Gemini 健康记录/daily/` 获取所有日文件
   - 读取 `baseline.md` + 最近 **30 天**内的所有日文件

仅此四步。不读取全部 checkpoint、不读取 lessons 全文、不读取 registry 全量。
将摘要信息作为内部上下文使用，不输出简报，不打断用户。

> **Memory 索引化加载规则**（2026-05-08 Phase C 更新）：
>
> SOD 时的 priority/ 加载策略由"全量 Read"改为"索引 + 命中"：
>
> **默认必读（永不跳过）**：
> - `MEMORY.md` — 索引文件（Claude Code 已自动加载，免重 Read）
> - `priority/USER.md` — 用户画像（任务无关都得读）
> - cwd 在 `Project XXX/` 下时：`priority/project_xxx_*.md` 全部 Read（项目决策必读）
>     - 例外：单文件 > 5K（如 project_rosetta_design_decisions.md 13K）需关键词命中才 Read
>
> **按命中再 Read（feedback_*）**：
> - 关键词来源：用户首条消息 + cwd 项目名 + 当前 skill 触发词
> - 命中算法：MEMORY.md 描述行包含 ≥1 关键词 → Read 对应文件
> - 中英对照表（关键词命中时同时考虑两侧）：
>   - 压缩 ↔ compact / compress / context 满
>   - 提交 ↔ commit / push
>   - 收工 ↔ EOD / end of day
>   - 入库 ↔ ingest / 知识库 / AKB
>   - 评估 ↔ evaluate / review / 深度研究
>   - 翻译 ↔ translate / translator
>   - 模型 ↔ model / LLM / GGUF
> - 上限：单次 SOD 最多 Read 5 个非默认文件（防误命中爆炸）
>
> **EOD 不同**：EOD-5.5d Feedback 聚合需扫所有 feedback_*.md，必须显式 Read priority/ 全部
>
> **workspace/manual/archive 区**：
> - 按需读 `memory/workspace/`：仅当当前任务关键词与 workspace 条目描述匹配时读取
> - `memory/manual/` 仅在用户显式引用时读取
> - `memory/archive/` 永不自动读取
>
> **Compaction 后**：context 压缩会清掉已 Read 进来的 priority 文件。下次执行需要 priority 内容的任务时，重走"默认 + 按命中"加载流程，不全量重 Read。
>
> **按需加载 reference files**：
> - 新建/归档 memory 文件、不确定分类规则时 → Read `rules-lib/memory-zones.md`
> - skill/rule 未 mirror 到工作区、LaunchAgent 异常时 → Read `rules-lib/skill-backup.md`
> - 编码风格、不可变性、错误处理、代码质量检查 → Read `rules-lib/common/coding-style.md`
> - commit message 格式、PR 工作流、git 操作规范 → Read `rules-lib/common/git-workflow.md`
> - compaction 发生、context 压缩后的行为约束 → Read `rules-lib/compact-contract.md`

## 中途存档机制

### 触发条件（满足任一即触发）

1. **上下文负载估算**：
   - 基础计数：每次工具调用 +1
   - 重负载加权：Read 大文件(>200行) +2、Bash 长输出 +2、Agent/WebFetch +2
   - 当加权值 >= 25 时触发存档
2. **话题切换**：用户明确切换话题
3. **复杂任务前**：即将开始需要大量读写的新任务，且当前对话已有大量上下文
4. **用户要求**：用户说"存档"、"checkpoint"、"总结一下"、"保存进度"
5. **错误累积**：同一问题修复尝试 >= 3 次

每次对话最多触发 2 次。第 2 次后提醒用户考虑开新会话。

### 存档动作

> **路径硬规则**：所有 history 文件必须使用绝对路径 `/Users/praise/.claude/history/...`。禁止使用相对路径 `history/...`，否则 CWD=~ 时文件会落到 `~/history/`。compaction 后同样适用。

1. 写入 `~/.claude/history/checkpoints/<slug>-<YYYY-MM-DD>-interim.md`
2. 只记录**增量变更**，不重复项目背景，控制在 2KB 以内
3. 必须按以下结构分段（≤2KB）：
   - **## Goal** — 用户正在尝试完成什么
   - **## Active State** — 工作目录、分支、已修改文件、测试状态
   - **## In Progress** — 存档触发时正在做什么
   - **## Pending User Asks** — 用户提出但尚未完成的请求（最易丢失）
   - **## Key Decisions** — 已做的重要决策及原因（防止重做）
   - **## Remaining Work** — 具体待做操作（不是"继续做"，而是"读取 X 文件，修改 Y 函数"）
   - **## Recovery Files** — 需要重新读取的文件清单，**使用绝对路径**（`/Users/praise/.claude/...`，不用 `~`）
4. **顺带执行 auto-harvest 检查点 2**：回顾当前已完成的工作是否命中收割信号
5. ~~规则注意力刷新已下线~~

### 新会话建议

当以下信号出现时，主动建议开新会话：
- 加权值 >= 40
- 错误累积触发后修复仍未成功

建议措辞：「当前对话已积累大量上下文，建议开新会话继续。
我已生成 checkpoint: <路径>，新会话中发送该路径即可无缝续接。」

## Compact / Recap Contract

> **Compaction 发生时** → Read `rules-lib/compact-contract.md`
