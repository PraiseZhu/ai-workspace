---
type: feedback
created: 2026-04-18
trigger_session: 2026-04-18 Dario NLM 评估
related: feedback_research_default_ingest.md
---

# 评估流程必须 Skill invoke + Vault 入库必须走门控

## 用户反馈原文

> 你反思一下  1 没走评估流程 2 没走门控入库

## 问题 1：触发词命中没 Skill invoke

**违规标识**：B1.5（触发词扫描缺失/命中未执行）

**错误模式**：
- 用户说「评估」/「深度研究」 → 没第一时间 `Skill(深度研究)` invoke
- 凭印象拼工具链（WebFetch + nlm + ingest），自创流程
- 中途反问用户已经在 skill 里定义好的参数（格式、入库与否）

**正确做法**：
1. 用户消息含触发词 → **第一个动作**是 `Skill` tool invoke 对应 skill
2. Skill 加载后**照着 Step 1-N 走**，不自创流程
3. Skill 已定义的参数（report_format、是否入库、产出位置）**不问用户**

**触发词速查**（来自 `rules/skill-trigger-scan.md`）：
- 评估 / 评审 / 报告 / 深度研究 / deep research → `深度研究` skill
- 命中即 invoke，不二次确认意图

---

## 问题 2：Vault 入库没走门控

**违规标识**：B1.4（未调研就造新方案）

**错误模式**：
- 把 Project AKB（数据层 DB+FTS）和 vault `Praise Space/AKB/`（呈现层）当成一件事
- 直接 `cp` 文件进 vault 目录，没 frontmatter、没 `00 Index.md` 注册
- 用户问「obsidian 链接」就贴路径，没意识到根本没注册

**Vault 入库门控（`Praise Space/AKB/research/` 标准）**：

1. **Frontmatter 必填字段**（参考同目录现有文件）：
   ```yaml
   ---
   tags: [research, ai, <主题相关>]
   date: YYYY-MM-DD
   updated: YYYY-MM-DD
   category: deep-research
   type: deep-research
   source: <来源标识，如 notebooklm>
   notebook_id: <NLM notebook UUID>
   source_url: <原文 URL>
   akb_id: <Project AKB 的 item_id>
   ---
   ```

2. **`00 Index.md` 注册**：
   - 在表格顶部追加新行：`| [[文件名\|展示标题]] | YYYY-MM-DD |`
   - 更新 callout 计数 + 头部计数（两处都要改）

3. **`_weekly.md` 不手动改**：自动生成报告，下次生成时会统计

**正确做法**：
- 任何向 vault 写文件前，先 `Read` 同目录任一现有文件做格式对照
- AKB skill 跑完 Step 8 后，**继续**走 vault 门控（frontmatter + index 注册），不在中间停
- 不把 `cp` 当入库

---

## 不要做的事

- ❌ 触发词命中后直接动手（必须先 `Skill` invoke）
- ❌ 问用户 skill 里已经定义好的参数
- ❌ 把 `cp` 进 vault 当作入库
- ❌ 写 vault 文件不带 frontmatter
- ❌ 写 vault 文件不更新对应的 `_index.md` / `00 Index.md`
