---
name: project_akb2_how_refactor_model_split
description: "AKB2 How可靠性重构的模型选型定稿——maker=codex/gpt-5.4,checker=deepseek(异族分离,实测验证)"
metadata: 
  node_type: memory
  type: project
  originSessionId: eaa05b88-a975-484d-b62a-e34c5736e587
---

AKB2 主链路内容质量重构（目标：How 密度/准确/可靠/可执行第一，AI 读库有效）。2026-06-22 实测定稿模型选型：

**maker（提炼 Step C 产 segment）= codex/gpt-5.4**
- 网关 model_id，走 gpt-5.4 family，设 `OPENAI_MODEL_ID=codex/gpt-5.4`
- 实测：JSON 100% 合规、must_cover 3/3 全覆盖、跟裸 gpt-5.4 同稳还便宜、耗时均值 19s
- **关键**：用 response_schema=None（自由文本产 JSON，靠 prompt 引导），绕开 codex/gpt-5.4 不遵循 json_schema strict 的已知短板
- codex/gpt-5.4 当 checker ❌（strict 场景 0/2 parse_ok=False，不能用）

**checker（守卫 grader）= deepseek-v4-pro**
- 实测当 checker：产合规 grader JSON、缺陷 8/6（vs gpt-5.4 基准 13/8）、抓同一批真实缺陷（How密度/可执行性/证据诚实/解读分离/TLDR），**不放水假0缺陷**
- 跟 gemini 当年的假绿完全不同——deepseek 是真能抓缺陷的 checker
- 异族分离成立（maker=gpt系 codex/gpt-5.4，checker=deepseek），满足宪法原则7
- 待办：grader.py L42 `PRIMARY_GRADER_MODEL="gpt-5.4"` 改 `deepseek-v4-pro`，并处理 deepseek 不支持 strict 的机制（实测能产合规但需确认非侥幸，可能走 response_format=json_object + 校验重试）

**架构（Codex 修正后）**：Step A(代码扫raw建evidence inventory)→B(标must_cover)→C(codex/gpt-5.4填语义segment)→D(代码组装,must_cover代码直接渲染进正文,LLM无选择权)→E(coverage+机器校验+self-gate+fail-closed)

**三决策定稿**：1.must_cover=A窄起步+staged（核心操作+明示关键+结论句；配置/CLI进inventory不强制）；2.scanner=A独立模块`src/akb2/quality/source_ops_scanners/`；3.maker=codex/gpt-5.4,checker=deepseek

**边界**：能根治确定性How（协议/API/CLI/代码/配置/参数，scanner扫全+must_cover代码渲染+机器校验）；不能根治语义型How（隐含流程/决策/取舍，靠LLM+多取兜）

**第一步**：P0-1 建 scanner 独立模块（补 cli_commands/code_blocks/config_kv/api_signatures/numbered_steps），用 test-fresh 验捞全协议操作。

完整交接细节见 checkpoint：`/Users/praise/.claude/history/checkpoints/akb2-how-reliability-refactor-2026-06-22-interim.md`

相关：[[project_akb2_grader_tapsvc_env_conflict]]（外部官方key打tapsvc降级gemini根因，canary守卫已修）、[[codex-review-infra-unavailable-2026-06-20]]
