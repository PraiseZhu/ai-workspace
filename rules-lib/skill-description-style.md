# Skill Description 写作规范

> 触发场景：创建新 skill / 修改 skill 的 frontmatter `description` 字段时
> 加载方式：lazy（不自动注入），由 skill-create skill 触发或人工 Read

## 硬约束

- description 长度 **≤ 40 tokens（中英混合粗估约 ≤ 80 字符）**
- 必须包含至少 1 个触发词（中文/英文）
- 单行 YAML（避免折叠语法 `>` `\|`）
- 不写"使用场景示例"、"参数说明"、"完整流程"——这些迁到 SKILL.md 正文

## 写作模板

```yaml
---
name: <skill-name>
description: <核心职责动词短语>。触发词：<词1>、<词2>、<英文trigger>。
---
```

例：

```yaml
description: 批量提交所有 Project*/ 改动。触发词：提交代码、提交项目、commit。
```

## 反模式（禁止）

❌ "Comprehensive design skill: brand identity, design tokens, UI styling, logo generation (55 styles), corporate identity program (50 deliverables), banner design..." — 列表/数字堆砌
❌ "UI/UX design intelligence for web and mobile. Includes 50+ styles, 161 color palettes, 57 font pairings..." — 把内容数据当卖点
❌ "Use when the user wants to..." 的多场景列举 — 触发词列表更紧凑

## 描述与触发词的关系

- description 里的触发词是**主路径**（Agent 看到 description 就匹配）
- `~/.claude/rules/skill-trigger-scan.md` 里的触发词表是**兜底**
- 二者尽量对齐，不要让某些触发词只存在于一处

## 压出的内容去哪

description 里被砍掉的"使用场景"、"参数列表"、"完整流程"，迁到 SKILL.md 正文：

```markdown
## Usage Notes
<这里写场景列表 / 参数说明>
```

如果正文已有 `## Usage` `## Examples` 等节，追加到对应节末尾，不重复创建。

## 检测

跑 `bash ~/.claude/scripts/maintenance/audit-skill-descriptions.sh --top 30` 看哪些超标。

## 历史

2026-05-08 Phase D 引入。背景：300+ skill descriptions 占 ~20.6k tokens（10% 上下文），其中 ~50 个超过 40 token 是主要膨胀源。
