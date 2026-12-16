---
name: weekly-aigc-report
description: >-
  Use when 用户说「AIGC周报」「weekly aigc report」「周会纪要贴图」，
  或要汇总上周全仓 PR + Mivo 插件调研（mivo-canvas-plugin、cindy-mivo-plugin）并贴进飞书 AIGC 周会纪要 @本人 栏。
category: workflow
priority: high
project: global
---

# weekly-aigc-report · AIGC 周报

每周一把上周全仓 PR 和 Mivo 插件调研（mivo-canvas-plugin、cindy-mivo-plugin）做成两张表（空周改休假卡），贴进飞书《AIGC组周报》本周一纪要的 @本人 栏。

规则在 `config/`，判断不进散文。主会话不回读会话全文。

## 触发词

**直接触发**：AIGC周报 / weekly aigc report / 周会纪要贴图

## 七步

1. 脚本取数：`week-window` → `collect-prs` / `collect-research`（失败标 `fetch_failed`，禁止折成 0）。调研 live 读本机 Cindy `sessions` 库，不依赖 Mini。
2. 过滤：symlink 到 idea-outline `filter_sessions.py`，再只留 plugin lead；worktree 按 git remote
3. 模型只润色：`deepseek/deepseek-v4-flash` effort `max`，禁改数字
4. 出图：非空周走 Cindy 桌面「分享为图片」（单轮闭环，见下）。双零且两次 collect 成功才走休假卡。
5. 闸门：`check-gates.mjs` 对账数字；闸门之间用分号不用 `&&`
6. 贴图：只找独占 @本人 那一行的**右边一列**；`docx_append_blocks`(27) + `docx_upload_image`；格里已有图就叠在下面；script 模式只做 poll，不能写飞书
7. 调度：hook 零 token 轮询，agent 每周一轮。**须用户当次授权才 `schedule_create`**

## 空周 / 半休假

- PR==0 且调研==0 且两次 collect 成功 → 休假卡
- 有 PR 无调研 → 表，调研格写「本周无调研」
- 无 PR 有调研 → 表，PR 格写「本周无 PR」
- 任一 collect 失败 → 整轮失败，不出休假卡

## 定位

`locate.strategy=mention_only`。必须恰好一格独占 @本人；找不到、多人格或不止一格独占都报错，禁止回落参会名单。图贴在该名字**右边那一列**（工作内容格），不要贴进名字格。格里已有图则叠在下面，不当失败、不跳过。不做「纪要整天没建 / 表格还没这行」防御。

## 飞书工具

只认 `config/feishu-tools.json`。假工具名一律禁止，清单见该文件 `forbidden` 字段。

## 非空周出图（单轮闭环）

Cindy「分享为图片」没有 MCP，但本轮中间文本块会立刻渲染成聊天气泡，AX 树里已经带「分享为图片」按钮。agent 必须在**同一轮**完成：

1. `render-report.mjs` 只写 `prs.md` / `research.md`（按仓归纳的人话表）。**禁止**写 `prs.png` / `research.png`，禁止 Pillow / mivo-canvas / cindy-art 出表。
2. 把 `prs.md` 原文作为一段独立助手文本发出（数字不得改）。不要夹工具日志。
3. 立刻用 `cindy_computer`：`get_window_state` 找**刚发出的那条**消息上的「分享为图片」→ `click`。不要写死坐标。
4. 分享面板只勾选这条周报表 → 「下载到本地」→ 系统保存框用 Cmd+Shift+G 存到 `runs/<week>/prs.png`。
5. `node scripts/verify-share-png.mjs --max-age-sec 600 runs/<week>/prs.png` 不过关就停，不得用旧 PNG 或脚本图充数。
6. 调研表对 `research.md` 再走一遍，落到 `research.png`。
7. 再 `docx_append_blocks(27)` + `docx_upload_image` 贴进 @本人 右边那一格；已有图就叠在下面。

调度会话若不是当前 tab：先激活 Cindy、切到本轮会话，再点按钮。锁屏或 Cindy 没开由 hook 的 `desktop-ready.sh` 跳过本轮。

禁止用 mivo-canvas `canvas_export` 出表，也禁止用 cindy-art 文生图表格。

## 本机边界

调度、`gh search`、飞书读写、session 收割只在本机跑。不要把本 skill 同步或调度到 Mini。
