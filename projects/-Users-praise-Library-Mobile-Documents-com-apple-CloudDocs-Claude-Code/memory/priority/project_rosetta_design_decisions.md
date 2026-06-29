---
name: Project Rosetta — Figma 多语言批量插件设计决策
description: Rosetta 插件 MVP 设计的全部锁定决策（pipeline、text style 路线、溢出规则、组件策略、索引方案、UI 原型）
type: project
originSessionId: 146d967d-4ddb-4a25-a11a-d09e0d2af5db
---
**项目**: Project Rosetta（Figma 插件，对标准化中文设计稿做飞书多语言文档批量本地化）

**Why**: 用户每次出多语言版本要手工逐字段替换 12 种语言×N 个 frame，效率灾难，且容易漏改、改错字号、撑破 frame。Rosetta 把这件事自动化到一键完成 + 自查通过。

**How to apply**: 涉及 Rosetta 任何讨论、写代码、做 PRD、改插件 UI 时，参照本文件的锁定决策不要再 relitigate。如果用户提出与下列决策冲突的新需求，先在回复中明确指出"这与 [决策 X] 冲突"再继续，避免静默改方向。

## 锁定决策（不再改）

### 总体
- **Codename**: Rosetta
- **路径**: `/Users/praise/Library/Mobile Documents/com~apple~CloudDocs/Claude Code/Project Rosetta/`
- **技术栈**: node + TypeScript + Figma Plugin API
- **MVP 数据源**: 本地 CSV（飞书直连放 v2，原因：飞书 OpenAPI 鉴权要后端代理 app_secret，不能裸露在客户端）
- **12 语种**（全 LTR）: zh-CN/zh-TW/en/ko/ja/th/fr/de/es/pt/ru/id；不支持 ar/he RTL

### Pipeline（用户口述的核心需求）
P0 选源稿 → P1 自动加 text style → P2 右侧 +500px 复制副本 → P3 建索引 → P4 批量替换 + 溢出处理 → P5 自查通过才算交付

### Phase 1 — 自动加 Text Style
- **路线**: Pattern C（属性匹配现有 style + apply）。否决了"动态读取所有 style 配置"路线，因为用户要"自动加"必须有预定义目标
- **角色集（6 类）**: H1 / H2 / Body / Button-Large / Button-Small / Caption，每个有 Regular/Bold 变体
- **命名约定**: `Role/Variant`（如 `H1/Bold`、`Button-Large/Regular`），插件 split('/')[0] 归类。参考 Spectrum/Material/Carbon
- **父链消歧**: 在 main component "Button/*" 实例内 → Button 分支；否则按字号归 H/Body
- **规则配置方式（推荐 B — 首次配置）**: 每个 Figma 文件首次跑 [TEXT STYLE] 弹面板让用户输入各 style 的字号/字重规则，存 `clientStorage`，下次自动沿用可重配。否决了 A（硬编码，不通用）和 C（自动学习，空白项目无样本）
- **前置假设**: 设计稿要先有这套 style 库（一次性 30 分钟工作），不在插件里做"扫属性建 style"

### Phase 2 — 副本
- 位置: 原稿右侧 +500px 间距
- 命名: 目标语言名（`English`、`日本語` 等）
- 一次一种语言（UI 单选下拉）
- 组件库 main 不动，所有实例 detach 后再翻
- 状态变体全部翻

### Phase 4 — 溢出规则
```
overflow ≤ 5 字符（基准 = 超出原 frame 后的字符数）
  → 缩字号补回，最低 12px，到底→降级走下条
overflow > 5 字符
  → 字号不动，宽度死锁（死命令），高度自增，auto layout 推下方
任何时候 → 不截断
Button 类专属 → 缩到 12px 仍超 → 标红，禁止撑高（按钮变两行=UI 灾难）
```

### Phase 5 — 自查（不要报告）
5 项自查清单（待用户确认完整性）：
- 所有原稿文本节点都有对应副本节点（**hidden 节点除外，hidden 已在副本中删除**）
- 副本上每个节点 text 都被替换（**或保留中文 = 未在文档命中，正常情况**）
- 没有节点超出 frame 边界
- 没有 frame 宽度被改动
- 副本的 auto layout 配置 = 原稿配置（除被删除的 hidden 节点外）

任一失败 → Figma 选中失败节点 + 面板提示，不算交付完成。

### 索引方案（未最终定，但有强建议）
- 强建议: A 方案（纯中文匹配 + 表里强制去重）
- 理由: "标准化设计稿"的定义就是同中文同译文
- v1.x 逃生口: `node.setPluginData('i18n_override', '...')` 给特定节点打覆盖标记
- 用户对 A 方案有疑虑（未说明），等用户讲

---

## 2026-04-22 会话补充决策（基于 fileKey=Qp58sWSecg5y4HyScAqMQR 的 SS4 标准稿分析）

### 标准稿结构理解（锁定）
- **顶层 = 完整设计稿**：用户选 `简中Web` 这一个顶层 frame，里面包含：
  - 中间最长画布 = 主稿（如 `pc` 1097×16678 含 11 个纵向 section）
  - **右侧** = 组件的切换状态变体（如不同卡池的 hover/active 态）
  - **左侧** = 一些独立组件
- **规模参考**: SS4 ≈ 900+ 节点（含 hidden），具体数字重新分析 Figma 文件即可

### Phase 0 — 选择范围（锁定）
**强制要求用户选中 `简中Web` 这一个顶层 frame**。
- 检测：选中 ≠ 1 个、或选中节点不是顶层 frame、或宽度过小 → 报错"请选中完整设计稿的最外层 frame"
- 不允许多选、不允许选 `pc` 等子 frame

### 排除机制（锁定 — 取消硬编码排除清单）
**飞书文档 = 翻译唯一真理源**。逻辑单向：
- 设计稿文本节点 → 查飞书表 → **命中** → 替换为目标语言译文
- 设计稿文本节点 → 查飞书表 → **未命中** → **保留中文，跳过翻译**（不报错、不警告）

例如"多语言切换按钮"内的 `EN/日本語/한국어` 等产品自身的语言切换 UI，因为运营给的多语言文档里本来就没有这种条目（用户在交给插件前会先清理文档，删除不需要翻译的内容），自然就跳过保留原文。**不需要硬编码排除关键词、不需要 pluginData 标记、不需要白名单**。

### 缺失反向提醒（~~锁定~~ → 2026-04-23 取消）
**已取消**。理由：基准从"文档"反转为"设计稿"，文档多余的内容直接静默忽略，不产生任何提醒/注释 frame。补译属"二次任务范畴"，不在 MVP。

### Hidden 节点处理（锁定 — X 方案）
副本里**直接删掉** hidden 节点（`visible: false` 的图层），不复制、不翻译、不参与 Phase 5 校验。
- 理由：用户原话"隐藏的图层视为不要的"
- 边界确认：删除 hidden 不影响 auto layout（hidden 节点本来就不参与布局计算）
- Phase 5 影响：自查"原稿节点 vs 副本节点"对照时，hidden 节点不算缺失

### 翻译文档格式（2026-04-23 修正）
- **真实格式**：`.xlsx`（飞书自带"下载"功能输出，openpyxl/SheetJS 可直接读）
- **支持范围**：`.xlsx` + `.csv`；**.numbers 不支持**（Apple iWork 私有格式，JS 无成熟解析库；用户原话"以后会给 xlsx 格式"）
- **SS4 实测要点**：88 条简中（87 unique，1 处重复需弹窗消歧），繁中列有尾部空格须 strip()
- **MVP 按文档给几种支持几种**，SS4 给了 5 种（zh-CN/en/ko/ja/zh-TW），不强求 12 种全做

---

## 2026-04-23 阶段 A/B UI + 索引架构（最终锁定）

### 总体 UI 架构：两阶段按钮

```
阶段 A — [TEXT STYLE] 按钮（一次性准备）
  ↓
完成后 UI 才解锁阶段 B
  ↓
阶段 B — [目标语言下拉 + 6 个 style 字体字号配置 + 执行翻译] 按钮
```

### 阶段 A 完整流程（锁定）

1. 用户选中设计稿顶层 frame（如 `简中Web`）
2. 点 [TEXT STYLE]
3. 插件做 4 件事：
   - **a.** 扫描设计稿所有文本节点，按规则（待定）打 6 类 style（H1/H2/Body/Button-Large/Button-Small/Caption）
   - **b.** 列出所有 (zh, style) 唯一组合 = 翻译任务范围基准
   - **c.** 让用户选本地 xlsx 文档（首次：文件选择器；后续：使用记忆路径，可改）
   - **d.** 加载 xlsx → 按 (zh, style) 与设计稿对齐 → 输出状态报告
4. **状态报告 UI**：
   ```
   ✅ 已锚定 N 条
   ⚪ 文档多余 K 条（忽略，不参与翻译）
   ⚠ 设计稿有/文档无 M 条（保留中文，属二次任务范畴）
   ```
5. 100% 对应 OR 用户接受 M > 0 → 解锁阶段 B

### 索引架构：(zh, style) 双字段 key（锁定）

- **单字段 zh 索引** 不够，因为同 zh 不同 style 需要不同译文（如"体验优化" Body=`최적화` H1=`UX 최적화`）
- **双字段 (zh, style)** 通过 Phase 1 自动打 style 后天然区分语境，无需运营在文档手工标"语境"

### 文档无 style 列时（锁定 — 方案 b）

- 插件**内存里**自动加 style 列（在简中列**左侧**）
- 同时**触发下载新版 xlsx**（保存对话框默认同名 → 用户点"替换"覆盖原文件 → 上传飞书替换原文档 → 以后永久 7 列带 style）
- 浏览器安全限制：插件无法静默改本地文件，"下载替换"是最贴近"自动改"的方案

### 同 zh 多行无 style 时（锁定 — 方案 Z）

- 插件**弹窗逐条问**：「『体验优化』有 2 行译文：① `최적화`  ② `UX 최적화`，分别归 Body 还是 H1？」
- 用户点选后插件记录配对 → 写入新版 xlsx 的 style 列 → 下次跑零冲突
- SS4 全表只 1 处冲突，弹窗成本极低

### 阶段 B 配置项（锁定）

- **目标语言下拉**：单选（一次跑一种语言）
- **字体配置**：插件加载 Figma 字体库供选择（不同语言要用不同字体：韩文 Apple SD Gothic、日文 Hiragino、英文 Inter 等）
- **字号配置**：6 个 style 角色各设字号（设计师给标准值；非沿用基准设计稿值，因为不同语言可读性需要微调）

### 改稿后处理（锁定）

- 设计师改了设计稿 → **重新点 [TEXT STYLE] 全量重跑**，无增量更新逻辑
- 每次跑都是无状态对比（不依赖"上次状态"），简单可靠

### 文件路径记忆（锁定）

- 插件用 `clientStorage` 持久化上次选的 xlsx 路径
- 下次跑默认带出，可改
- 插件在 Figma 文件维度记忆（每个 Figma 文件独立路径）

### PRD 流程（已取消）

- ~~原规划：进 `/workflow` 出 PRD（落地到 `Project Rosetta/docs/prd/`）~~
- **取消原因**: CCB 项目已归档，`/ask codex` 和 `/ask gemini` 不可用，多 AI 协作前提不存在（2026-04-27）
- ~~替代方案: 直接由 Claude 出 PRD 文档~~ → **完全取消**：CCB 归档后 Rosetta 插件 PRD 无意义（2026-04-27）

### 文件格式（锁定）

- ✅ `.xlsx`（主路径，飞书下载）
- ✅ `.csv`（顺手支持）
- ❌ `.numbers`（让用户先在 Numbers 里"导出 → Excel"再喂插件）

---

## 用户口头规则（避免反复 relitigate）

- frame 宽度不能变 = **死命令**
- 永远不截断字符
- 不要报告，但要自查后才交付
- 一次跑一种语言（不批量出 N 种）
- **设计稿是翻译范围基准**（基准方向已反转，2026-04-23）
- 文档多余内容静默忽略；设计稿未对应文案保留中文（不出清单不报告）
- **隐藏图层 = 不要的**（副本直接删，不复制不翻译不校验）
- 改稿后全量重跑，不做增量

---

## 2026-04-30 Codex 同步基线（覆盖旧 PRD 取消结论）

> 本节记录 Codex 会话后同步给 Claude 的当前项目基线。若与上方 2026-04-23/04-27 的“PRD 无意义 / 计划待批 / 6 类 style”旧内容冲突，以本节和 `Project Rosetta/docs/` 当前文件为准。

### 当前权威文件

- `Project Rosetta/docs/PRD.md`
- `Project Rosetta/docs/DECISIONS.md`
- `Project Rosetta/docs/rosetta-hi-fi-prototype.html`
- `Project Rosetta/docs/archive/rosetta-figma-rules-2026-04-28.md`
- Checkpoint：`~/.claude/history/checkpoints/rosetta-codex-sync-2026-04-30-interim.md`

### 当前原型基线

- 当前高保真原型回退到 git commit `8eb0a6b` 对应版本。
- 左侧为完整插件面板，右侧为“用户流程 + 产品流程高保真原型”工作台。
- 没有抽屉式 5 阶段主面板。
- 没有 `.stage-card`。
- 有底部 `.progress-track`。
- 有 `state-resolve-conflict` 文案确认状态。

### 当前业务规则更新

- MVP 只支持本地上传 `xlsx/csv`，不做文档链接。
- 不覆盖原上传文件，生成带 `style` 列的回写副本。
- `style` 列插入 `简中` 左侧。
- 组件文字的 `style` 值固定为 `组件文字`。
- 固定 12 个语言表头：`简中、繁中、韩语、日语、英语、西班牙语、葡萄牙语、俄语、德语、法语、印地语、泰语`。
- 表头不支持别名；对不上直接报错，由设计师改文档。
- 普通文字当前产品口径为四类：`大标题 / 小标题 / 正文 / 注释`。
- 字号从大到小归类；定义大标题、小标题、正文后，第四级及之后自然归为注释。
- 组件文字不再逐组件类型配置：统一选择目标语言组件字体，字号沿用简中组件原字号。
- 普通组件默认 `Regular`；按钮 / CTA 默认 `Bold`，缺 Bold 时降级 Regular 并提示检查。
- 同一个中文在同一类别里仍出现多条候选行时，在插件面板内逐条单选确认后再生成回写副本。
- 长译文只写入文本，不主动改 Frame 宽高；依赖 Figma Auto Layout 自己撑开。
- 目标 Frame 放在源 Frame 右侧 `500px`。
- 隐藏层在目标 Frame 删除。
- 锁定层有文案时先解锁再写入；写失败进入报告。

### Claude 续接要求

- 继续 Rosetta 时先读 `docs/PRD.md` 与 `docs/DECISIONS.md`，再看原型 HTML。
- 不要再沿用旧的 `plans/functional-churning-clover.md` 作为当前唯一待办；它已被 Codex 同步后的 PRD/DECISIONS 取代。
- 若要继续做任务计划，应从当前 PRD 重新拆 Figma 插件实现计划。
