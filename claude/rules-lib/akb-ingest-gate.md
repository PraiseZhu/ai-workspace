# AKB 统一入库门控标准

> 所有写入 `Praise Space/AKB/` 的内容必须通过以下 7 项检查。
> 本规则是 AKB 内容质量的最高权限兜底，覆盖所有现有和未来入库链路。

## 7 项强制检查

| # | 检查项 | 层级 | 执行方 | 说明 |
|---|--------|------|--------|------|
| G1 | **Frontmatter 合规** | 硬门控 | hook 自动 | 按笔记类型检查必需字段 |
| G2 | **命名规范** | 硬门控 | hook 自动 | 按目录匹配文件命名格式 |
| G3 | **去重检测** | Skill 层 | skill 执行 | Write 之前由 skill 完成去重 |
| G4 | **排版美化** | Skill 层 | skill 执行 | 按 `vault排版美化` skill 处理 |
| G5 | **概念回填** | Skill 层 | skill 执行 | 每次入库必跑 backfill-concepts（含 Wiki 页生成，默认最多 5 页） |
| G6 | **工具库扫描** | Skill 层 | skill 执行 | 按 ingest-routing.md 工具库信号表 |
| G7 | **索引同步** | Skill 层 | skill 执行 | 更新对应子目录 _index.md |

---

## G1: Frontmatter 合规

按笔记类型检查必需字段：

| 笔记类型 | 目录 | 必需字段 |
|---------|------|---------|
| AKB note | `blog/` `arxiv/` `site/` `github/` `reddit/` `newsletter/` `course/` | `title`, `source`, `date`, `url`, `tags`, `updated`, `category` |
| AKB research | `research/` | `tags`, `date`, `type`, `source` |
| AKB Wiki | `Wiki/` | `concept`, `type`, `compiled_at`, `source_count`, `confidence`, `sources`, `tags` |
| AI TRENDS | `AI TRENDS/` | `tags`, `date`, `type`, `source` |

**值格式要求**：
- `date` / `updated`：必须 `YYYY-MM-DD` 格式
- `tags`：不可为空数组 `[]`，至少包含 1 个标签

## G2: 命名规范

| 目录 | 文件名格式 | 示例 |
|------|-----------|------|
| `research/` | `<中文标题> - 研究报告 YYYY-MM-DD.md` 或 `<标题> - 视频研究 YYYY-MM-DD.md` | `Claude Code 评估 - 研究报告 2026-04-15.md` |
| `Wiki/` | `<concept名>.md` | `MCP协议.md` |
| `AI TRENDS/` | `YYYY-MM-DD Daily Briefing.md` | `2026-04-16 Daily Briefing.md` |
| 其他 AKB note | `<中文标题>-YYYY-MM-DD.note.md` | `AI Agent的有效上下文工程-2025-09-29.note.md` |

**禁止字符**：文件名不可含 `: / ? * " < > |`（冒号允许全角 `：`）。

## G3: 去重检测

由 skill 在 Write 之前执行（hook 内不做 grep，避免超时）：

- 文件含 `file_origin` 字段 → grep AKB 目录下已有同名 `file_origin`
- 文件含 `url` 字段 → grep AKB 目录下已有同 URL 的笔记
- 命中 → 中止写入，提示已有笔记路径

## G4: 排版美化

按 `vault排版美化` skill 的 15 维度处理。最低要求：
- frontmatter 字段排序
- 中英文间距
- 空白控制
- callout 标准化

## G5: 概念回填

```bash
AKB_ROOT="$HOME/AI-Agent/Claude/archive/projects/Project AKB"
cd "$AKB_ROOT" && .venv/bin/python -m scripts.main backfill-concepts
```

- **每次入库必跑**，不可延后
- 失败不阻塞入库，但输出中标注 `概念: FAIL（手动执行 backfill-concepts）`
- 成功时输出 `概念: 提取 N 个概念，影响 M 个 Wiki 页`

## G6: 工具库扫描

按 `ingest-routing.md` 工具库信号表扫描：

| 信号 | 示例 |
|------|------|
| 有可安装的包 | `npx @upstash/context7` |
| 有 GitHub 仓库且主体是可运行代码 | `upstash/context7` |
| 是 MCP Server / CLI / API 服务 | Context7, Exa |
| 有版本号、Stars、下载量 | v2.1.0, 52K Stars |
| 能作为项目依赖添加 | `package.json` / `requirements.txt` |
| 有定价/免费方案 | Free tier + Enterprise |

命中 ≥ 2 → 写 Toolbox 条目 + 更新 `_index.md`。

## G7: 索引同步

更新对应 AKB 子目录的索引文件：
- `research/` → 更新 `00 Index.md`
- 其他目录 → 更新 `_index.md`
- 重新扫描目录、更新条目计数、按日期排序

---

## 豁免清单

以下写入**不经 hook 硬门控**（G1-G2）：

| 文件模式 | 理由 |
|---------|------|
| `_index.md` | 索引文件（G7 的产物，不能自己门控自己） |
| `_weekly.md` | 周报索引 |
| `00 Index.md` | research/ 的索引文件 |
| Python LaunchAgent 直接写入 | hook 无法拦截，由 Curator 周日巡检兜底 |

**Wiki/ 不豁免**：Wiki 写入同样经过 hook 检查（`concept`, `compiled_at`, `source_count` 等专用 frontmatter）。

## 未来链路自动覆盖

任何新 skill 只要用 Write/Edit 往 `Praise Space/AKB/` 写文件，PreToolUse hook 自动拦截并校验 G1-G2。Skill 层面需自行执行 G3-G7，本文档作为参考标准。

## Hook 技术约束

- **仅拦截 Write**：Edit 的 `tool_input` 是 `{file_path, old_string, new_string}`，无完整 content，无法解析 frontmatter
- **3 秒超时**：hook 只做快速格式校验（G1+G2），不做 grep/网络请求
- **frontmatter 解析**：只读 content 前 2000 字符中 `---` 块之间的内容

## 边际情况

### EC-1: Edit 工具没有完整 content
Edit 的 `tool_input` 是增量补丁，不含完整文件。hook 仅拦截 Write。Edit 通常是对已入库文件的修改，原始 Write 已经过门控。

### EC-2: backfill-concepts 写 Wiki 的循环依赖
`backfill-concepts` 通过 Bash 执行 Python 脚本，直接写文件系统，**不经 Claude Write 工具**。无循环风险。

### EC-3: `nlm` 不写 Obsidian vault
旧版 NotebookLM `深度研究` skill 已清理，由 `nlm`（PC `Praise-Playstation` 的 `gemini-api` Deep Research）替代。两者均不写 Obsidian vault。

### EC-4: `Wiki_backup-*` 目录
hook 路径匹配用精确子目录 `/AKB/Wiki/`。`Wiki_backup-*` 不含此子串，自动跳过。

### EC-5: Curator sync_notes_to_obsidian 批量写入
Python 直接写文件，hook 拦不到。Curator 本身有 frontmatter 注入 + 去重逻辑。Rule 作为 Curator 开发参考。

### EC-6: AI TRENDS 每日简报
LaunchAgent 生成，不经 Claude。用户通过 Claude Write 新简报 → hook 检查 AI TRENDS 专用 frontmatter。

### EC-7: 超长文件 stdin 解析性能
hook 只解析 content 前 2000 字符的 frontmatter 块，不解析全文。3 秒超时绰绰有余。

### EC-8: research/ 下的索引命名不一致
豁免匹配同时检查 `_index.md`、`_weekly.md`、`00 Index.md` 三种模式。

## 入库链路覆盖矩阵

| 链路 | G1 | G2 | G3 | G4 | G5 | G6 | G7 | 备注 |
|------|----|----|----|----|----|----|----|----|
| `deep-research` | hook | hook | skill | skill | skill | skill | skill | 标准链路 |
| `file-ingest` | hook | hook | skill | skill | skill | skill | skill | 标准链路 |
| `research-ingest` | hook | hook | skill | skill | skill | skill | skill | 手动入库 |
| Claude 直接 Write | hook | hook | — | — | — | — | — | hook 兜底 G1-G2 |
| Python 管线（curator） | gate | gate | gate | gate | gate | gate | gate | G1-G7 全部 via IngestGate |
| `video_researcher` | 自有 | 自有 | gate | gate | gate | gate | gate | G3-G7 via IngestGate |
| `reddit_digest` | 自有 | 自有 | gate | gate | gate | gate | gate | G3-G7 via IngestGate |
| `topic_compiler` | wiki | wiki | — | gate | — | — | 自有 | G4 via IngestGate，G7 自有 00 Index |
| `concept_weaver` | wiki | wiki | — | gate | — | — | 自有 | G4 via IngestGate，G7 自有 index.md |

## 执行后输出模板

```
入库完成:
- 知识库: <已完成/本次入库/无需>
- 工具库: <已更新 Toolbox/<分类>.md / 无工具库内容>
- 索引: <已同步（条目数变化）/ 无需>
- 概念: <提取 N 个概念，影响 M 个 Wiki 页，生成 K 个概念页 / FAIL（手动执行 backfill-concepts）/ 无需>
- 排版: <已美化 / 无需>
```

## 与其他规则的关系

- `ingest-routing.md` — 路由决策树（入知识库 vs 入工具库）
- `vault排版美化` skill — G4 排版美化的执行标准
- `akb-knowledge-gate.js` — 源码编辑门控（与本门控独立，不冲突）
- `auto-harvest.md` — 入库后可能触发知识收割
