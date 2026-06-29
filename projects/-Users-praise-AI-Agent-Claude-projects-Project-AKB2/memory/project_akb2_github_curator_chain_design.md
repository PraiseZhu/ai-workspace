---
name: project-akb2-github-curator-chain-design
description: AKB2 GitHub 高热项目日推链路设计 v3 — 独立平行链路；100 候选动态名单 + 每日 top10；twitter-cli 抓取走 @PraiseZhu00 新号（PraiseZhu 已 suspended）；三层 fallback 已验证 Layer1+Layer2；worktree=plan/akb2-gd-github-curator
metadata:
  node_type: memory
  type: project
  originSessionId: d66cb2e2-0006-4986-9c96-4cefe7531c73
---

# AKB2 GitHub Curator Chain — 设计快照（2026-05-27 v3）

链路定位：**独立平行链路**（与 social-trends 并行），数据源走 X 上 100 人候选池的"今日活跃"动态名单，避开 GitHub Trending HTML 作为主路。

**Why**：① trending HTML 不稳定无官方 API；② 博主已人工 curate 信号更干净；③ 用户已经否决"依赖 social-trends 派生"方案，要求做并行链路。

**How to apply**：所有后续 master-plan / step-plan / 代码 owned_paths 都按"独立子目录 + 共享 schema/validator"划分，下面 §"隔离边界"为契约源。

---

## ⚡ v3 关键变更（2026-05-27 基于 100 候选验证 + suspension 事件）

### A. 抓取账号历程纠正

| 时间 | CLI 认证账号 | 状态 | 备注 |
|------|--------------|------|------|
| v1 错记 | @PraiseZhu52 | — | 我误记，实际从未用过这号 |
| v2 真实 | @PraiseZhu | suspended | 100 候选抓取就是用它跑的（read 仍然可用）；delete/post 全部失败：`Missing TwitterUserNotSuspended` |
| **v3 当前** | **@PraiseZhu00** | 健康 | 用户新注册的辅助号（2026-05-27 12:16 UTC），0 推 / 0 fans / following 23 |

**新号风险**：< 7 天的新账号 X 有更严的 newcomer rate limit，配额比老号低 30-50%。早期 sleep ≥ 5s + 不 burst，"养"两天后再加压。

### B. 候选名单策略：动态而非固定

用户拍板：**不锁 30 人，每天谁更新谁就进当日抓取池**。

- 候选池规模：100 人（已验证，本次 60+ OK / 22 不可用 / 6 真死号）
- 每日 intake：扫 100 人，只对"近 24h 有新原创推"的子集做下游处理
- 每日产出：**top 10**（用户锁）

### C. 关键技术发现

1. **twitter-cli 是唯一可用工具** — AKB 知识库两次搜索 0 结果
2. **CLI 写能力完整** — `post/delete/like/follow/bookmark` 全有，签名 `delete <TWEET_ID> --yes --json`
3. **GitHub Trending HTML 兜底已验证** — `curl + Chrome UA → /trending` 拿到 16 articles
4. **automation_gate schema ≠ 简报 schema** — 门控管的是工具 promotion，简报内容 schema 需新写，无现成参考

### D. 100 候选验证结果（v2 30 人扩到 100 后重抓）

| 类别 | 数量 | 说明 |
|------|------|------|
| ✅ OK 可用 | 60+ | 跨 6 领域，AI/Agent 严重溢出 |
| ❌ CLI_ERR rate-limit | 24 | sleep=2s 不够，需提到 ≥5s |
| ❌ CLI_ERR not_found | 5 | typo: @LangChainAI/@dan_abramov/@emilkowalski_ 实际 handle 不同 |
| ❌ INACTIVE/OFF-TOPIC | 6 | @TrendingGithub(2018)/@JimmyLv(2014)/@sdan/@alexcst 等真死号 |
| ❌ NO_TWEETS | 5 | 可能私密或被 ban |

详见 `$CLAUDE_JOB_DIR/curator_check_v2/result2.txt`

**漏网漏选**：@GitTrend0x（每日 GitHub 中文盘点）— score 90，应该进任何"动态名单"

---

## 1. 候选博主名单（动态池，~100 人）

完整名单见 `$CLAUDE_JOB_DIR/curator_check_v2/fetch100.sh`，分领域如下：

| 领域 | 配额参考 | 主要候选（已验证 OK 部分）|
|------|----------|-------------------------|
| AI/Agent CN | 8-12 | @GitHub_Daily @dotey @op7418 @oran_ge @vista8 @goldengrape @lencx_ @GitTrend0x |
| AI/Agent EN | 12-15 | @simonw @swyx @karpathy @virattt @matthewberman @OfficialLoganK @ProfTomYeh @hwchase17 @jerryjliu0 @sdan |
| UI/Design | 6-8 | @shadcn @cassidoo @rasbt @lukyvj @raunofreiberg @argyleink @jh3yy @sarah_edo |
| Animation | 3-5 | @emilkowalski @jh3yy @akella (56d 慎用) |
| Effects/WebGL | 3-5 | @mrdoob @codrops @GreenSock @brunosimon |
| Building | 4-6 | @rauchg @cramforce @theo @midudev @taylorotwell @CalebPorzio @wesbos @idoubicc |
| Brand | 1-2 | @framer（公司号，individual brand designer 极少） |
| Aggregator | 2-3 | @GitHub_Daily @github @GitTrend0x |

---

## 2. 技术决策（13 项）

### ✅ RESOLVED

| 决策点 | 结论 |
|--------|------|
| X 抓取方式 | **本地 `/Users/praise/.local/bin/twitter`**（已认证 @PraiseZhu00；`user-posts <handle> -n N --json`；免费）|
| list 推文识别 | `isRetweet == false && text contains "github.com"` 即收 |
| URL 提取 | 主路：CLI `urls[]` 字段；空时 fallback regex 抓 `t.co/...` → `curl -sIL` 解 Location |
| 候选名单 | 100 人动态池，每日活跃子集进入下游 |
| 每日产出量 | top10 |
| 抓取频率 | 每日 1 次 |
| 抓取窗口 | 每人 -n 50 最近 2-3 天 |
| 去重周期 | 已推 repo 3 天滚动 |
| scoring `stars_velocity_7d` | 冷启动跳过；有 3 天数据后再加 |
| 工具替代品 | AKB 搜 0 结果，twitter-cli 是唯一可选；备选只能是付费 ScrapFly($30/月) 或 Playwright(慢 5-10x) |
| Layer 2 fallback | GitHub Trending HTML curl + Chrome UA，已验证可拿到 16 articles |
| 简报 schema 路径 | `automation_gate/` 是工具 promotion gate，与简报无关；需新建 `github_briefing_v1.json` |

### ⏸ PENDING

| 决策点 | 待办 |
|--------|------|
| 速率限制 sleep 临界值 | 用 @PraiseZhu00 跑生产节奏验证（sleep=5s/100次） |
| 三层 fallback 切换阈值 | 暂定 collector 返回候选 < 5 即降级 |
| synthesis 调用形态 | batch (10 repos 一次) vs per-repo (10 次)，待对比 token 成本 |
| 简报 schema 字段细化 | 草稿已有，进 master-plan 时锁定 |
| 与 social-trends 的 owned_paths 边界 | 需跟那边 worktree 握手 |
| GitHub API PAT 存储 | `.env` (dev) + launchd EnvironmentVariables (prod) |
| SQLite 去重表 schema | 进 master-plan 时定 |
| README 抓取截断 | 头 500 char |
| vault 路径 | `AKB2.0/AI TRENDS/GitHub/<日期> GitHub Briefing.md` |
| launchd 调度时间 | 08:00 UTC（错开 social-trends 09:00）|

---

## 3. 简报内容 schema 草案（github_briefing_v1）

```json
{
  "schema_version": "v1",
  "briefing_type": "github-curator",
  "generated_at": "<ISO>",
  "date": "<YYYY-MM-DD>",
  "candidate_pool_size": 100,
  "active_curators_today": ["@handle1", ...],
  "fallback_layer_used": "layer1|layer2|layer3",
  "top_repos": [
    {
      "repo_url": "https://github.com/owner/repo",
      "stars": 0,
      "language": "",
      "topic_tags": [],
      "mention_count": 0,
      "mentioners": ["@handle1"],
      "first_mention_at": "<ISO>",
      "score": 0.0,
      "summary": "DeepSeek 生成 200 字"
    }
  ]
}
```

`additionalProperties: false`，所有字段必填。

---

## 4. 三层 fallback 链路

```
Layer 1: twitter-cli user-posts (100 人池 → 今日活跃子集)
         ↓ candidates < 5
Layer 2: curl github.com/trending + HTML parse (16 articles 已验证)
         ↓ HTML 抓不到 OR 内容相关度 < 20%
Layer 3: 人工 JSON 注入 `data/manual/<YYYY-MM-DD>.json`
         ↓ 兜底文件不存在
         当日 skip，写 `briefing-skipped.json` 通知
```

切换判定：collector 模块返回 candidates 数量 < 5 即触发下一层。

---

## 5. 8 步流水线（与 v2 相同）

```
intake (100 人动态池抓取)
  ↓ tweets[].json
url_extractor (regex + LLM 兜底，t.co → github URL)
  ↓ mentions[].json
aggregator (按 repo 聚合 mention_count + mentioner_authority)
  ↓ candidates[].json
github_enricher (GitHub API 补元数据 + README 头 500 char)
  ↓ enriched[].json
filter (剔除已推 / 非项目仓库 / 黑名单)
  ↓ filtered[].json
scoring (6 维, cold-start 跳过 stars_velocity)
  ↓ scored[].json
synthesis (DeepSeek V4 Pro)
  ↓ briefing.json (过 schema validator)
pipeline render + gate + vault
  ↓ AKB2.0/AI TRENDS/GitHub/<next_day> GitHub Briefing.md
```

---

## 6. scoring 6 维权重（v3 重分配）

`stars_velocity_7d` 冷启动期跳过，那 20% 重分到 mention_count（+10）和 stars_velocity 启用前用 stars 绝对值代理（+10）。

| 维度 | v3 权重 | 含义 |
|------|---------|------|
| mention_count | 0.35 | 今日被多少博主推（最强信号） |
| mentioner_authority | 0.15 | 推的博主权重和（人类 > bot） |
| stars (proxy) | 0.10 | 冷启动期用绝对值代理（启用 velocity 后变 0） |
| recency_of_creation | 0.10 | repo 创建时间衰减 |
| readme_quality | 0.10 | README 长度 + 示例代码 |
| topic_relevance | 0.20 | 6 领域关键词命中 |
| safety | 强降权 | crypto-shill / NSFW / dotfiles → 0 |

启用 velocity 后：mention_count 回 0.25，stars(proxy) 归 0，stars_velocity_7d 拿 0.20。

---

## 7. 隔离/共享边界

| 资产 | 隔离 / 共享 |
|------|------------|
| `src/akb2/briefing/github/` | **隔离子目录** — 全部 github 链路代码住这里 |
| `src/akb2/briefing/{schemas,validator}.py` | **共享** — schema 多加 `github_briefing_v1.json` |
| `src/akb2/briefing/intake/github_curator_collector.py` | **独立 collector** |
| `scripts/daily_github_briefing.sh` | **新建** |
| `launchd/com.akb2.github.plist` | **新建**，08:00 UTC 错开 |
| `tests/fixtures/vault-stub/AKB2.0/AI TRENDS/GitHub/` | **新建** |

**协调动作**：跟 `akb2-gd-plan-social-trends` worktree 约定子目录边界 — 他们 root + intake/scoring/synthesis；我们 `github/` 子包。

---

## 8. 风险表

| 风险 | 应对 |
|------|------|
| @PraiseZhu00 新号严限流 | 早期 sleep ≥ 5s，养 2 天再加压；触发 429 立刻退避 + 当日跳过 |
| @PraiseZhu suspended 不可恢复 | 已切 @PraiseZhu00；如再被 ban，用 Layer 2/3 兜底 |
| 100 人 daily 全失活 | Layer 2 兜底（trending HTML 已验证可用）|
| 博主圈偏置（AI/EN 为主）| PHASE_GOAL 中标明"面向 AI 圈高热度项目"|
| GitHub Trending HTML 改版 | 季度回归测试 selector |
| synthesis token 成本超预算 | 优先 batch 模式（10 repos 一次 LLM call）|

---

## 9. 链接到相关 memory

- 后端：[[project-akb2-llm-backend-switch]] — synthesis 走 DeepSeek V4 Pro
- 部署：[[project-akb2-deployment-split]] — 本机开发，mac mini 部署，launchd 调度在 mac mini
- 隔壁链路：social-trends master-plan 在 `.claude/worktrees/akb2-gd-plan-social-trends/plans/gd/2026-05-27-akb2-social-trends-mvp/master-plan.md`

---

## 10. 当前状态（v3）

**已完成**：
- ✅ 100 人候选验证（fetch100.sh + analyze100.py + result2.txt）
- ✅ Layer 1 抓取路径验证（twitter-cli @PraiseZhu00）
- ✅ Layer 2 兜底验证（GitHub Trending HTML）
- ✅ 12 项关键决策 RESOLVED
- ✅ 新建 worktree `plan/akb2-gd-github-curator`（branch 同名，基于 main@31cf82b）

**进行中**：
- 速率限制生产节奏验证（@PraiseZhu00, sleep=5s）

**Pending user input**：
- master-plan v1 起草（所有决策已齐，等用户回"写 master-plan"即起）

**已知风险待补救**：
- @PraiseZhu00 新号风险，养号期 ≥ 2 天
- @PraiseZhu suspended 旧推删不掉（用户认同接受现状）
- @LangChainAI/@dan_abramov 等 5 个 typo handle 需找正确写法（动态名单可自然剔除）

代码尚未落地。新 worktree 已建空树，等 master-plan 锁定后再写代码。
