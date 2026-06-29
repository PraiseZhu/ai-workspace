---
name: project_akb2_loop1_calibration_2026-06-25
description: "AKB2 循环1 满仓校准 2026-06-25 定调——SC-3 仍 FAIL(0%),但主矛盾不是 repair/grader 修复无效,而是语料层+抓取 harness 三个独立问题"
metadata: 
  node_type: memory
  type: project
  originSessionId: 8af4536f-a630-4287-b110-4669b1eea06b
---

AKB2 循环1(唯一入库出口)2026-06-25 满仓校准(20篇 corpus.yaml)结果:**SC-3 FAIL**,positive_pass_rate=0.0,factory_acceptance=False,negative_reject_rate=1.0(2负样本都正确死在 admission),rounds_distribution={"0":20}(一篇都没走到 repair,同 6-13)。报告:reports/calibration/factory-2026-06-25.json(6-13 基线 factory.json 保留)。

**grader 未降级(结果可信)**:canary 实测 gpt-5.4 走 tapsvc 网关真通(model_used=gpt-5.4,返回 PONG);三家异族分离 deepseek-v4-pro(maker)/gpt-5.4(checker)/gemini-3.5-flash(fallback)全活。但本轮没有正样本走到 grade 段,所以"grader 真用 gpt-5.4"只在 canary 层验证,管线内未触发。

**主矛盾是三个独立的非-repair 问题(per_segment: intake_raw 16 / distill_compose 1 / admission 1)**:
1. **源 URL 大面积失效(~11篇真死链)**：anthropic /engineering/* 全 404、github blob docs 路径 404、ag2/langchain/vercel 404。属"源头失效该换源",非循环4抓取层、非 repair 能修。
2. **抓取 harness 元数据契约接线缺陷(~5篇 HTTP200 但判'无法抓取')**：crewai/aider/material/MCP/continue 这些页 httpx 探测 200、正文也抓到(wc 几百~33万),但 extract_content 要求元数据4件齐(title/author/published/url),技术文档天然无 author/published → metadata_complete=False → extraction_success=False → calibration 当"无法抓取"。根因=calibration 调 extract_content **不传 extraction_config(feed 元数据 fallback)**,而生产 briefing 链路走 feed 有 ExtractionContext 补 author/published 才能过。错误签名:"succeeded but metadata incomplete after feed fallback"。
3. **概念源 How 密度不足**：唯一走到 distill_compose 的 loop-engineering 死在 compose self-gate `SG-how-density 可执行 How 步骤 0<3` + `SG-must-cover raw_content 缺失`。印证 [[project_akb2_how_refactor_model_split]] 交接发现"golden 手工建、管线对概念源产不出同级、只有命令密集 how-to 才能过"。

**附带:scrapling 0.4.8 API 破损** `'Fetcher' object has no attribute 'fetch'`,第二层兜底废(extract.py:249 调 Fetcher().fetch)。

**结论**:本周 repair/grader/intake 修复无法在这版 corpus 上验证收口,因为绝大多数样本在 repair 之前就死了。要让循环1 真收口需先解 #1(换活源)+#2(calibration 补 feed fallback 或放宽元数据契约)+#3(语料换命令密集 how-to)。grader/repair 修复本身这轮无法证伪也无法证实。

tapsvc 网关本机可用配法见 [[project_akb2_grader_tapsvc_env_conflict]];env 文件在 ~/.config/akb2/github-briefing.env(OPENROUTER_API_KEY/BASE_URL + DEEPSEEK_API_KEY,同一把网关 key)。归一化逻辑见 scripts/akb2-main-pipeline.sh。
