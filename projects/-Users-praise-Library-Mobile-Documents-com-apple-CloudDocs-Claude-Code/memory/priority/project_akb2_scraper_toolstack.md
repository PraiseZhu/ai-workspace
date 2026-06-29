---
name: project-akb2-scraper-toolstack
description: AKB 2.0 抓取工具栈锁定决策 — 保留/淘汰/新引入清单，按短板匹配评估（2026-05-20）
metadata:
  type: project
---

# AKB 2.0 抓取工具栈决策（2026-05-20 锁定）

**Why:** 旧 AKB 1.0 有 7 个 scraper + 12 个 toolbox 脚本，但 5 个核心短板：arxiv 只有摘要、github 不跟链接、course 被 JS 墙挡、反爬能力弱、工具提取 30% 噪声。评估后淘汰有短板的，引入新工具弥补。

**How to apply:** 搭建 AKB 2.0 入库链路时，按此清单选择工具，不引入已淘汰的组件。

## 保留的抓取器

| 组件 | 角色 |
|------|------|
| blog_scraper | RSS→全文提取，21 个博客源，98.1% 成功率 |
| site_scraper | Crawl4AI→全文，sitemap 发现，99.9% 成功率 |
| x_scraper | 仅供 reddit_digest 数据源（不独立入库） |

## 保留的 Pipeline

| 组件 | 角色 |
|------|------|
| reddit_digest | Reddit + X + 公司博客 → NLM 趋势简报 |
| video_collector + video_researcher | yt-dlp 元数据 + NLM Deep Research |
| project_ingest | 代码项目 manifest → 入库 |
| research_ingest | NLM 产出 → 入库 |

## 保留的知识提取

| 组件 | 角色 | 备注 |
|------|------|------|
| tool_extractor | 文章→工具提取 | 需升 M-tier(qwen3-8b) 降噪 |
| concept_extractor | 文章→概念实体+关系 | 3110 概念 |
| concept_weaver | 概念→Wiki 页面编译 | 1176 行最复杂组件 |

## 保留的工具库维护

scout(需重建) / curator / tag_enrich / prefetch / db / maintenance(去掉 version_tracker) / status

## 保留的安全门卫

lock_models / sample_check / check_nlm_account_alignment

## 保留的基础设施 CLI

feedparser / trafilatura / defuddle / markitdown(非论文类) / nlm / yt-dlp

## 新引入（按优先级）

| 优先级 | 工具 | Stars | 解决短板 | 安装方式 |
|--------|------|-------|---------|---------|
| P0 | Docling (IBM) | 60K | arxiv PDF→全文(表格/公式/代码) | `pip install docling` 无 GPU |
| P0 | Scrapling | 51.6K | 反爬(TLS 指纹/CF bypass/自适应) | `pip install scrapling[fetchers]` |
| P1 | youtube-transcript-api | 7.6K | 课程 transcript(绕 JS/登录墙) | `pip install youtube-transcript-api` |
| P1 | Firecrawl MCP | 122K | 链接跟踪(awesome-list→实际页面) | 启用已有 MCP 配置 |
| P2 | Crawlee-Python | 9.1K | 爬取队列+并发(Firecrawl 备选) | `pip install crawlee` |

## 淘汰清单

| 淘汰 | 被谁替代 | 原因 |
|------|---------|------|
| arxiv_scraper | Docling | 只有 153 词摘要 |
| reddit_scraper | reddit_digest | 6 源全 digest_only，2.1KB |
| github_scraper | Firecrawl | 只抓 diff 文字不跟链接 |
| course_scraper | youtube-transcript-api | JS/登录墙，停滞 2 个月 |
| adaptive.py | Scrapling adaptive=True | 50% 策略是 stub |
| version_tracker | 删除 | 噪声数据上追踪无意义 |
| restore_archived_videos | 删除 | 一次性修复已完成 |
| cloudscraper | Scrapling Fetcher | 已装未调用 |
| crawl4ai | Scrapling DynamicFetcher | timeout 不透传 |
| playwright_stealth | Scrapling StealthyFetcher | 内置 stealth |
| nest_asyncio | 随 playwright_stealth 淘汰 | 仅因 stealth 引入 |

## 不引入

| 工具 | 理由 |
|------|------|
| Marker (35.3K) | Docling 够用，PyTorch 依赖太重 |
| ScrapeGraphAI (25.7K) | S5 根因是 LLM 档位不够，升 M-tier 更直接 |

## 数量对比

- 淘汰前：~32 组件（7 scraper + 8 抓取依赖 + 5 pipeline + 12 toolbox）
- 淘汰后：~27 组件（2 scraper + 3 新工具 + 3 抓取依赖 + 5 pipeline + 10 toolbox + 门卫/CLI）

## 安装状态（2026-05-20 已完成）

| 工具 | 版本 | 来源 |
|------|------|------|
| docling | 2.94.0 | 新装 |
| scrapling | 0.4.8 | 新装 |
| firecrawl-py | 4.27.1 | 新装 |
| crawlee | 1.7.0 | 新装 |
| youtube-transcript-api | 1.2.4 | 已有→升级 |
| playwright | 1.60.0 | 已有→升级 |
| beautifulsoup4 | 4.14.3 | 已有→升级 |
| yt-dlp-ejs | 0.8.0 | 已有→升级 |
| trafilatura | 2.0.0 | 依赖冲突修复 |
| feedparser | 6.0.12 | 未变 |
| lxml | 6.1.1 | 未变 |
| httpx | 0.28.1 | 未变 |
| markitdown | 0.1.5 | 未变 |
| yt-dlp CLI | 2026.3.17 | 未变 |

全部 `import` 验证通过，CLI 工具正常。

## 抓取方式（2026-05-21，未锁定，会扩充）

**核心认知**：抓取方式不是单一选择，是「发现 + 过滤」两层组合，且抓取链路由源类型决定（API/RSS/sitemap/HTML/JS 等通道）。

### 当前确定肯定要用的发现方式（6 种，后续会扩充）

| 发现方式 | 说明 |
|---------|------|
| **订阅 + 作者/账号追踪** | RSS/Atom feed + 追踪特定人/组织（替代纯关键词搜源） |
| **引用/链接图遍历** | 已收录内容引用/链接的目标 → 发现新候选 |
| **社交信号过滤** | HN/GitHub star/转发 等热度阈值作为发现入口 |
| **知识图谱扩展** | 已有 wiki anchor → 找全网最近提到该 anchor 的内容 |
| **趋势/热度检测** | Google Trends / GitHub Trending / X 趋势话题 |
| **Bookmarklet / 手动投递** | 用户浏览时一键加入 staging（高质量、零误判） |

> **状态**：以上 6 种是当前讨论中确认要用的，但抓取方式池子还会继续扩充。讨论完一轮场景后回来补充。

### 过滤方式

待定 — 用户按具体抓取场景给出，再针对每个场景推荐过滤方式组合。

## 抓取场景（2026-05-22 用户提出，存档待讨论）

> 用户提出四条具体场景，过滤方式将按场景分别推荐。当前仅存档，未做技术决策。

### 时效性链路

**场景 1 — 社交热点日报**
- 抓取源：Twitter / Reddit（待补充其他时效性强的源）
- 抓取内容：每日前 20 热点话题
- 处理方式：用 NLM skill 生成每日报告
- 输出位置：AKB2.0 知识库 `AI TRENDS/` 目录
- 命名：按日期命名

**场景 2 — GitHub 项目日报**
- 抓取源：GitHub Trending
- 抓取内容：每日最火前 10 开源项目
- 处理要求：每个项目说明 ①功能 ②版本号 ③对用户的作用
- 输出位置：AKB2.0 知识库 `Github TRENDS/` 目录
- 命名：按日期命名

**场景 3 — 视频日报**
- 抓取源：从旧库读现有视频链路抓取源（21 个 video creators）
- **待评估**：直接用 NLM skill vs 走现有 NLM 链路（video_collector + video_researcher），哪个效率和输出品质更高
- 输出位置：AKB2.0 知识库 `RESEARCH/` 目录
- 命名：按日期命名

### 知识库主链路

**场景 4 — 知识库原始数据层抓取**
- 角色：AKB2.0 知识库主抓取链路，原始数据层（raw 层）
- 抓取目标：与用户需要的内容相关的知识源
- 用途：作为原始数据层，方便后续精读笔记提炼
- **待讨论**：如何更精准地匹配用户需要的内容（旧的关键词方式不够精准，新的抓取方式仍待讨论）

### 关键原则

- 抓取方式 ≠ 单一选择，是「发现层 × 过滤层」的组合
- 抓取链路由源类型决定（API > RSS > sitemap > HTML > JS > cookie）
- 发现层告诉链路"今天抓什么 URL"，链路按源类型分派到不同 fetcher
- 抓回后统一过滤再入库
