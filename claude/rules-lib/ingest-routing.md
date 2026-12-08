# 入库路由规则

当用户说"入库"时，根据上下文和对象类型自动判断目标。

## 路由决策树

```
用户说"入库"
  ├─ 指向本地文件？（路径 + 已知扩展名 .pdf/.docx/.pptx/.xlsx/.xls/.html/.htm/.csv/.json/.xml/.jpg/.jpeg/.png/.gif/.webp/.mp3/.wav/.m4a/.zip/.epub/.msg）
  │   └─ file-ingest skill（markitdown 转换 → LLM 合成 → 自动归类 AKB）
  │
  ├─ 有前序"评估"（deep-research）？
  │   ├─ 是 → 知识库已完成（评估时自动建索引）
  │   │       → 扫描工具信号 → 命中 ≥ 2 → 追加工具卡到 Toolbox
  │   │                       → 不命中 → 告知"已在评估时入库，无工具库内容"
  │   └─ 否 → 走完整路由（见下方判别规则）
  │
  └─ 指向代码项目？ → project-ingest skill（自动处理知识库 + 工具库）
```

## 判别规则

### → 工具库信号（命中 ≥ 2 → 入工具库）

| 信号 | 示例 |
|------|------|
| 有可安装的包（npm/pip/cargo/brew） | `npx @upstash/context7` |
| 有 GitHub 仓库且主体是可运行代码 | `upstash/context7` |
| 是 MCP Server / CLI 工具 / API 服务 | Context7, Exa, nlm |
| 有版本号、Stars、下载量 | v2.1.0, 52K Stars |
| 能作为项目依赖添加 | `package.json` / `requirements.txt` |
| 有定价/免费方案 | Free tier + Enterprise |

### → 知识库信号（命中 ≥ 2 → 入知识库）

| 信号 | 示例 |
|------|------|
| 是概念/模式/方法论 | RAG, Agent Loop, MCP 协议本身 |
| 是论文/文章/课程 | arXiv 论文, 博客分析 |
| 是多个事物的对比分析 | "MCP vs LangChain vs LlamaIndex" |
| 是行业趋势/新闻 | "2026 AI Agent 生态报告" |
| 核心价值在于认知而非使用 | Prompt 设计模式, 安全攻击面分析 |
| 没有可安装的产物 | 纯理论框架 |

### → 评估报告存放规则

评估报告产出后，**复用上方「工具库信号」表判断**：

```
评估对象命中工具库信号 ≥ 2 → Toolbox/Research/
评估对象命中工具库信号 < 2 → AKB/research/
```

即：报告中的评估对象如果有可安装的包、有 GitHub 仓库、是 API/CLI/MCP 服务、有版本号/Stars、能作为依赖添加、有定价——命中 2 条以上，报告就是"工具评估"，放 `Toolbox/Research/`。否则是知识/概念研究，放 `AKB/research/`。

**混合报告**（同时评估工具和概念）：按评估对象中工具占比 > 50% 判定。例如评估 5 个对象中 4 个是工具 → `Toolbox/Research/`。

### → AKB 笔记命名格式（Obsidian vault 文件）

**统一规则**：所有 AKB 笔记文件（blog / arxiv / reddit / site / github / newsletter / course / research）使用中文完整标题 + 日期命名：

```
<完整中文标题>-<YYYY-MM-DD>.note.md
```

| 规则 | 说明 |
|------|------|
| 标题语言 | 统一中文，不限字数 |
| 英文标题处理 | 翻译为中文，保留专有名词原文（Claude Code、MCP、LangChain 等） |
| 已是中文标题 | 直接使用，不截断 |
| 日期 | 文章发布日期（非入库日期），格式 `YYYY-MM-DD` |
| 后缀 | `.note.md` |
| 禁止 | 不加 `blog-blog-` 等来源前缀（目录本身已区分来源） |
| 原始标题保留 | 英文原标题写入 frontmatter `title_original` 字段 |

**示例**：

| 来源 | 原标题 | 文件名 |
|------|--------|--------|
| blog | 三省六部幻觉：为什么虚拟公司式多Agent架构在工程上不成立 | `三省六部幻觉：为什么虚拟公司式多Agent架构在工程上不成立-2026-04-14.note.md` |
| blog | Effective context engineering for AI agents | `AI Agent的有效上下文工程-2025-09-29.note.md` |
| arxiv | Attention Is All You Need | `注意力机制就是你所需要的一切-2017-06-12.note.md` |
| reddit | How I built a multi-agent system | `我如何构建多Agent系统-2026-03-15.note.md` |

### → 报告命名格式（研究报告 / Toolbox 评估）

| 报告类型 | 命名格式 | 标题处理 | 示例 |
|---------|---------|---------|------|
| 评估/研究报告 | `<主题> - 研究报告 YYYY-MM-DD.md` | 主题直接使用 | `Claude Code 评估 - 研究报告 2026-04-15.md` |
| 视频研究报告 | `<中文标题> - 视频研究 YYYY-MM-DD.md` | 英文标题 LLM 翻译为中文（≤30字符），保留专有名词原文 | `Claude Code 自进化记忆系统构建 - 视频研究 2026-04-15.md` |

**视频标题翻译规则**（由 `video_researcher.py` `_translate_title` 执行）：
- 英文标题通过 S-tier LLM（task: `title_translate`）翻译为简洁中文
- 保留专有名词原文（Claude Code、NVIDIA、Anthropic、GPT 等）
- 中文标题截断 30 字符作为文件名
- 原始英文标题保留在 frontmatter `title_original` 字段
- 已经是中文的标题（中文字符占比 > 50%）不翻译，直接使用

### → 双入场景

| 情况 | 评估报告 | 工具卡 |
|------|---------|--------|
| 评估了一个工具 | `Toolbox/Research/` | 追加到对应分类 .md |
| 对比了多个工具 | `Toolbox/Research/` | 每个工具各一张卡到对应分类 |
| 评估了一个框架的文章 | `AKB/research/`（认知为主） | 框架本身（如可用）追加到 Toolbox |

## 工具卡写入规则

入工具库时，更新对应 Toolbox 分类文件：

1. 确定分类：匹配 `Toolbox/` 下已有分类文件（Agent_Framework / AI_Frontend / Coding_Assistant / MCP / Dev_Tool / Infra 等）
2. Grep 检查是否已有条目
3. 已有 → 更新（追加评估信息）
4. 没有 → 追加新条目
5. **写入后必须更新 `Toolbox/_index.md`**（见下方）

**条目格式**：

```markdown
### <org>/<repo>
- **用途**: <一句话功能描述>
- **下载**: <GitHub URL>
- **Stars**: <数字>
- **版本**: <latest 或具体版本>
- **评估**: <维度评分，如 实用性 8/10 | 安全性 6/10>
- **我的用法**: <当前集成方式和建议>
- **详细评估**: [[<研究报告 wiki link>]]
```

## Toolbox 索引更新规则

**每次写入工具卡后，必须同步更新 `Toolbox/_index.md`，不可遗漏。**

### 更新步骤

1. **统计分类条目数**：统计该分类文件中以 `### ` 开头的行数（每个工具卡标题）
   ```bash
   grep -c "^### " "Praise Space/Toolbox/<分类>.md"
   ```
2. **更新分类数量**：在 `_index.md` 的表格中，找到对应分类行，更新数量列
3. **更新总数**：重新加总所有分类数量，更新第二行 `> 共 X 个工具 | ...`
4. **更新日期**：将日期改为今天（`YYYY-MM-DD`）

### 示例（更新前 → 更新后）

```
> 共 2147 个工具 | 14 个分类 | 2026-04-12        →   > 共 2148 个工具 | 14 个分类 | 2026-04-13
| Agent 框架 | 275 | [[Agent_Framework]] |          →   | Agent 框架 | 276 | [[Agent_Framework]] |
```

## 概念提取 + Wiki 回填规则

入知识库时，必须执行概念回填：

### Step 1: 提取概念（2-5 个）

来源优先级：
1. frontmatter `tags` 字段 — 直接匹配 Wiki 文件名
2. 笔记标题中的专有名词
3. 正文中高频出现的技术术语

### Step 2: 匹配 Wiki

```bash
# 对每个概念关键词，在 Wiki 目录搜索
ls "AKB/Wiki/" | grep -i "<概念>"
```

- 命中 → 进入 Step 3-4
- 全未命中 → 输出 `概念: 提取 N 个概念，无匹配 Wiki`，跳过

### Step 3: 笔记 → Wiki（正向链接）

1. 在笔记**首次提及该概念处**将纯文本替换为 `[[概念名]]` wikilink（不限定段落名 — 哪里先提到就在哪里加）
2. 在笔记 `## 核心观点` / `## 摘要` / 第一个 `##` 段的末尾追加：`**相关概念**: [[A]] · [[B]] · [[C]]`

### Step 4: Wiki → 笔记（反向引用）

仅当 Wiki 条目 `source_count < 20` 时执行正文修改：

**frontmatter 更新**（所有命中的 Wiki 都做）：

```yaml
# sources 数组追加一条，格式固定：
sources:
  - note_path: "AKB/<来源>/<文件名>"
    title: "<标题>"
    source: <来源>
    date: <YYYY-MM-DD>
# source_count +1
# compiled_at 更新为今天
```

**正文更新**（仅 `source_count < 20` 时）：
- 追加到 `## 推荐阅读` 的 callout 块内（最安全的锚点，所有 Wiki 都有）

`source_count >= 20` 时：仅更新 frontmatter（sources/count/date），不改正文（高 source_count 的 Wiki 正文应走专门的 Wiki 重编译流程）。

### Step 5: 无匹配处理

- 单篇不新建 Wiki 条目
- 在笔记中仍可留 `[[概念名]]` 悬空链接，待积累 5+ 篇后编译

## 执行后输出

```
入库完成:
- 知识库: <已完成/本次入库/无需>
- 工具库: <已更新 Toolbox/<分类>.md / 无工具库内容>
- 索引: <已同步 _index.md（Agent 框架: 275 → 276，总计: 2147 → 2148）/ 无需>
- 概念: <提取 N 个概念，影响 M 个 Wiki 页 / FAIL（手动执行 backfill-concepts）/ 无需>
```

## 与其他规则的关系

- **所有入库链路必须遵循 `akb-ingest-gate.md` 入库门控标准**（7 项强制检查）
- Claude 驱动的写入由 PreToolUse hook `akb-ingest-gate.js` 自动校验 G1-G2
- Python 管线由 Curator 周日巡检兜底
- 文档入库流程（按 `akb-ingest-gate.md` 执行） skill 处理本地文件入库（PDF/Word/PPT/Excel/HTML/图片/音频/ZIP 等 → markitdown 转换 → LLM 合成 → 自动归类 AKB）
- `deep-research` skill Step 7d 已自动完成知识库建索引
- 研究笔记入库流程（按 `akb-ingest-gate.md` 执行） skill 仅在无前序评估、需要手动入知识库时使用
- 项目入库流程（按 `akb-ingest-gate.md` 执行） skill 处理代码项目入库（自带工具库写入）
