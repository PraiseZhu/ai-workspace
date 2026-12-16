---
name: project-overview
description: 项目摸底 — 新会话快速建立项目全景认知：功能基线（这个项目现在能干什么）+ 代码现状（模块怎么组织、关键文件在哪）。触发词：摸底、项目摸底、项目概览、项目全景、project overview。带缓存与增量刷新，不写 CLAUDE.md。
---

# Project Overview — 项目全景摸底

你的任务：为**当前项目**生成（或复用）一份全景简报，让一个零上下文的新会话在一页内建立"功能 + 代码"的全盘认知。

## 核心原则

1. **CLAUDE.md 不膨胀**：本 skill 绝不写入 CLAUDE.md / README / docs。产物只落在 `history/brief/overview.md`（ECC 会话数据目录，不入 git）。
2. **git 历史是事实源**：功能基线优先从 merged PR title/body 和 commit 主题提炼（squash 模式下 PR body 就是功能日志本体），代码结构从当前源码树扫描——两者都可随时重建，不存在"文档忘了更新"。
3. **功能以"用户可感知能力"为单位**，不是文件清单。写"支持局部重绘（点选圆形区域）"，不写"有 ImageMaskEditOverlay.tsx"。
4. **token 纪律**：结构扫描用 `ls`/`wc -l`/`grep` 拿骨架，不通读源文件；单文件最多读头部 50 行（看 import 和顶部注释判断职责）。

## 执行流程

### Step 0 · 定位项目

`git rev-parse --show-toplevel` 确定项目根。不在 git repo 内 → 询问用户目标项目路径后再继续。

### Step 1 · 查缓存，判新鲜度

**强制重扫**：用户消息含「重扫 / 全量 / 重新扫 / --fresh」→ 跳过缓存判断，直接走 Step 2 全量重建（重扫理由：怀疑缓存质量、缓存由别的会话生成、或就是要当前实扫快照）。

否则读 `<root>/history/brief/overview.md`（如存在），取头部 `anchor: <sha>` 与当前 `git rev-parse HEAD` 比较：

- **anchor == HEAD** → 缓存即答案：直接把缓存内容作为简报输出，结束。这不是偷懒——anchor 相等证明代码零变化，重扫只会得到相同结果。
- **落后 1–15 个 commit** → 增量刷新：`git log --oneline anchor..HEAD` + 对应 merged PR body，只把**功能层面的变化**并入简报相应小节，更新 anchor，输出。
- **落后 >15 commit / 无缓存 / 缓存损坏** → 走 Step 2 全量重建。

**来源透明（硬性）**：无论走哪条路，输出第一行必须声明本次简报的来源，三选一：
- `📦 缓存回放（anchor <sha7> == HEAD，代码无变化；生成于 <date>。要实扫说「摸底 重扫」）`
- `🔄 增量刷新（anchor <旧sha7> → <新sha7>，并入 N 个新提交）`
- `🔍 全量实扫（本次执行了结构/命令/历史扫描）`

### Step 2 · 全量采集（并行执行）

| 采什么 | 怎么采 | 喂给哪节 |
|--------|--------|---------|
| 项目定位 | 读 CLAUDE.md「项目目标」节 + README 头部；**都没有（野生项目）→ /init 式推断**：依赖清单（package.json/pyproject/Cargo.toml 的 deps）判技术栈，入口文件（main/index/app）头部 50 行判程序形态，目录名判领域 —— 推断出的定位须标注"（由代码推断，未经人工确认）" | § 定位 |
| 功能基线 | `gh pr list --state merged --limit 30 --json number,title,body`（无 gh/无远端则退化为 `git log --oneline -40` 主题聚类） | § 功能地图 |
| 代码结构 | `ls` 源码目录两层 + `wc -l` 排出前 15 大文件 + 各目录顶部文件的头部 import 扫描 | § 代码地图 |
| 状态与命令 | package.json scripts（或 Makefile/pyproject 等价物）、当前分支、HEAD、CI 配置文件名 | § 命令与状态 |
| 关键文档 | `ls docs/` 只列标题，挑 ≤2 份方案/架构文档读摘要 | § 延伸阅读 |

### Step 3 · 合成简报

写入 `<root>/history/brief/overview.md`，结构固定：

```markdown
---
anchor: <HEAD sha>
generated: <date>
---
# <项目名> 全景简报

## 定位
一段话：这是什么、给谁用、核心交互范式。

## 功能地图（现状基线）
按功能域分组的能力清单，每条一行"能力 + 关键行为语义"。
标注来源 PR 号便于考古（如 `#61`）。

## 代码地图
- 模块表：目录/文件 → 职责一句话（只列承重墙，不求全）
- 数据流一句话：状态在哪、谁改它、UI 怎么订阅
- 热区提示：最大的 3–5 个文件及其角色

## 命令与状态
dev/build/test/lint 命令；当前分支与 HEAD；CI 检查项清单。

## 延伸阅读
docs/ 里值得深挖的 ≤3 份文档，各配一句"什么时候需要读它"。
```

### Step 4 · 输出

把简报全文直接输出在会话里（这就是交付物），并注明缓存路径与 anchor。**不要**只给路径让用户自己看。

## 边界

- 只读项目源码与 git 元数据；除 `history/brief/` 外不写任何文件。
- 不改 .gitignore、不 commit、不动 CLAUDE.md。
- 简报总长控制在 80–120 行：超了先砍代码地图的细节，功能地图保完整。
