---
name: show-me-wrap
description: >-
  Use only when the user types the exact two-word phrase "show me" (space, not hyphen).
  Then invoke the installed show-me plugin skill. Do not use for /show-me, bare "show",
  "visualize", "diagram", "架构图", or any other visualization request.
origin: local
---

# show-me-wrap — 「show me」硬触发，转调 /show-me

本 skill 是已安装插件 `show-me@skills` 的窄门。插件 description 很宽，会语义召回；本 wrapper 只认精确短语，再把活交给插件。

## 触发词

**唯一触发词**：`show me`（大小写不敏感，必须带空格）。

不触发：

- `/show-me`、`show-me`（连字符）——那是插件自己的 slash
- 裸 `show`
- `visualize` / `diagram` / `架构图` / `画个图`

## 执行步骤

### Step 1: 核对触发词

用户消息必须含独立两词 `show me`（大小写不敏感）。不含 → 停，不当本 skill 处理。

剥掉触发短语，剩下的是可视化对象。剥完为空 → 可视化当前对话主题。

### Step 2: 转调插件 skill

立刻 `Skill` tool invoke 插件 skill，不要自己画、不要复述插件正文。

- 优先：`skill: "show-me"`
- 若当前会话清单是命名空间形式：`skill: "show-me:show-me"`
- `args`：Step 1 剥剩的可视化对象（可空）

插件未安装或 invoke 失败 → 停，告诉用户装 `show-me@skills`，不要本地顶替画图。

### Step 3: 额外约束（转调时一并遵守）

- 选能说清问题的最小视图，不堆格式
- **禁止**自动写 HTML 再 `open`。仅当用户本轮明确要求 HTML，且确认了工作区内落点后，才允许插件那条 HTML 路径

## 边界

- 不替代 `architecture-diagram`（正式架构图存档）
- 不修改插件缓存里的 `SKILL.md`
- 与 `architecture-diagram` 同时命中时本 wrapper 优先：用户写了 `show me` 就是要对话内可视化，不是出存档图
