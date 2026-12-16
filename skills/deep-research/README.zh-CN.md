# Deep Research Skill

一个面向通用代理的可复用研究型 skill，可用于 Codex、OpenClaw、Claude Code 等环境。

英文说明见 [README.md](README.md)。

这个 skill 的目标不是“帮你搜点资料”，而是把模糊的研究需求整理成可靠的结论、建议、实施路径或验证计划。它适合以下场景：

- 深度调研
- 技术调研
- 工具、供应商、模型或架构选型
- 代码库调查
- 实施规划
- 需要证据、权衡、风险和下一步建议的高风险决策

## 仓库内容

- [SKILL.md](SKILL.md)：主 skill 定义和完整工作流
- [AGENTS_SNIPPET.md](AGENTS_SNIPPET.md)：可迁移到 `AGENTS.md`、system prompt 或等效代理说明文件的精简版说明
- [references/search-playbook.md](references/search-playbook.md)：搜索计划与信息验证指南
- [references/evidence-log-template.md](references/evidence-log-template.md)：证据记录模板
- [references/subagent-playbook.md](references/subagent-playbook.md)：子代理 / 角色分工工作流说明

## 这个 skill 会做什么

它会推动代理：

- 把用户请求重构成“决策”或“交付物”
- 明确约束、假设和评估标准
- 对易变事实做当前验证
- 主动搜索限制、反例、价格、弃用信息和风险
- 比较真实可选项，而不是只总结搜索结果
- 给出建议、验证思路和明确的下一步

## 何时使用

当用户需要的是“经过研究的比较、调查、综合判断或建议”，而不是一次性直接回答时，就应该使用这个 skill。

常见触发表达包括：

- 英文：`deep research`, `compare these`, `investigate`, `evaluate`, `recommend`, `pros and cons`
- 中文：`研究一下`, `调研一下`, `深度调研`, `比较一下`, `评估一下`, `帮我选型`, `对比评估`, `尽调`

以下情况一般不需要使用：

- 简单事实查询
- 不需要研究的翻译、改写或润色
- 几乎没有不确定性的直接编码任务

## 研究深度

这个 skill 支持三档研究深度。

### Light

适合范围很窄、风险较低的问题。只需要确认少量事实，短答即可解决。

### Standard

默认档。适合大多数需要建议、对比或方案判断的问题。

### Deep

适合高风险、高成本、需要经得起质疑的任务，或者用户明确要求“深度调研 / 深入分析 / 尽调”。

典型会推到 `Deep` 的表达包括：

- `deep research`
- `thorough analysis`
- `due diligence`
- `深度调研`
- `深入分析`
- `全面分析`
- `详细评估`
- `尽调`

## 安装 / 接入

这个仓库本身不绑定某个特定运行时。具体怎么接入，取决于你在用什么代理系统。

通用接入方式：

- 把 `SKILL.md` 放进你的运行时所使用的 skill 或 prompt 目录
- 把 [AGENTS_SNIPPET.md](AGENTS_SNIPPET.md) 改写进仓库级 `AGENTS.md`、system prompt 或等效说明文件
- 保留 `references/` 目录，让代理在需要时可以继续读取这些辅助文件

如果你在用 Codex，一种简单做法是把这个目录放到 skills 目录里，让主文件落在：

```text
$CODEX_HOME/skills/deep-research/SKILL.md
```

一种简单做法：

```bash
mkdir -p "$CODEX_HOME/skills"
cp -R deep-research-skill "$CODEX_HOME/skills/deep-research"
```

如果你在用 OpenClaw、Claude Code 或其他代理运行时，也可以把同一套规则迁移到它们各自偏好的 skill、prompt 或仓库说明机制中。

## 示例提示词

- `Research whether we should use Postgres + pgvector or a dedicated vector database for our next release.`
- `Do a deep dive on OCR vendors for Chinese invoices and recommend one.`
- `研究一下当前这套鉴权架构，帮我找出风险和改造路径。`
- `帮我做个深度调研：对比 Anthropic、OpenAI 和 Gemini 作为内部 coding agent 的长期方案。`

## 设计目标

- 优先使用一手资料，而不是营销文案和二手摘要
- 区分事实、假设、判断和建议
- 输出与任务复杂度匹配，而不是一律生成长报告
- 同时支持真实子代理和顺序角色分工
- 保持对不同代理运行时的可移植性，而不是绑定单一平台
- 为英文和中文使用者都提供清晰示例
