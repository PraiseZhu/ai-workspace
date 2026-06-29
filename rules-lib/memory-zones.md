# Memory 三区分层规则

> 生效日期：2026-04-14

## 目录结构

```
~/.claude/projects/-Users-praise-AI-Agent-Claude/memory/
├── priority/           ← 始终注入（SOD/compaction 后自动加载）
│   ├── USER.md         ← 用户画像，永久
│   ├── feedback_*.md   ← 行为纠正，永久
│   └── project_*.md   ← 项目决策，永久
├── workspace/          ← 7 天自动过期，工作区级别
│   └── ref_*.md        ← 参考信息，有时效性
├── manual/             ← 用户手动管理，永不自动清理
├── archive/            ← 已归档，不自动读取
└── MEMORY.md           ← 三区索引（三个区块：🔴/🟡/🟢）
```

## 分类规则

| 前缀/文件名 | 目标区 | 过期策略 | 理由 |
|------------|--------|---------|------|
| `USER.md` | priority | 永久 | 用户画像，每次必读 |
| `feedback_*` | priority | 永久（已被 USER.md 完整吸收且 >14 天的可聚合归档） | 行为纠正，长期有效 |
| `project_*` | priority | 永久 | 项目决策，长期有效 |
| `ref_*` | workspace | 7天 | 参考信息，有时效性 |
| `skill_*` | workspace | 7天 | 技能发现，可过期 |
| `lesson_*` | workspace | 7天 | 踩坑经验，可过期 |
| 用户显式标记 | manual | 永不 | 用户控制 |

## 加载规则（SOD 时）

1. **priority/ 索引化加载**（2026-05-08 Phase C 更新）：
   - 默认必读：MEMORY.md（索引）+ USER.md（画像）+ cwd 项目相关 project_*
   - 按命中再 Read：feedback_* 按当前任务关键词命中 MEMORY.md 描述行后 Read
   - 单次 SOD 最多 5 个非默认 feedback
   - 详细命中算法见 `context-guard.md` "Memory 索引化加载规则"
2. **按需读 workspace/**：当前任务关键词与条目描述语义匹配时读取
3. **忽略 manual/**：用户按需显式引用
4. **跳过 archive/**：永不自动读取

## 归档规则

| 区 | 触发条件 | 目标 | 频率上限 |
|----|---------|------|---------|
| priority | 文件创建 > 30 天 且 非永久前缀；或 feedback 聚合例外（见 auto-harvest.md） | archive/ | 每次 EOD 最多 2 个（聚合归档另计，每次最多 3 个） |
| workspace | 文件 mtime > 7 天 | archive/ | 每次 EOD 最多 3 个 |
| manual | 用户手动 mv | archive/ | 无限制 |

## 写入规则（新建 memory 文件时）

- `feedback_*` / `project_*` / `USER.md` → 直接写入 `priority/`
- `ref_*` / `skill_*` / `lesson_*` → 写入 `workspace/`
- 用户显式要求永久保留 → 写入 `manual/`
- 同步更新 `MEMORY.md` 对应区块索引

## MEMORY.md 索引格式

```markdown
## 🔴 Priority（SOD 始终读取，永不过期）
- [标题](priority/filename.md) — 一句话描述

## 🟡 Workspace（7天自动过期）
- [标题](workspace/filename.md) — 一句话描述

## 🟢 Manual（用户手动管理，永不自动清理）
- [标题](manual/filename.md) — 一句话描述

## 归档记录
- [标题](archive/filename.md) — 归档于 YYYY-MM-DD
```
