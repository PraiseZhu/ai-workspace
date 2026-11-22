# 任务 issue 范式 · 细则（看板同步、PR 关了没合）

> 由全局规则「任务 issue 范式」第 7、10、14 条指向本文件。对齐总 issue 的子 issue 清单、查验收机为什么还没验、改看板同步脚本、处理看板字段、或处理「PR 没合就关了」时读。

## 第 7 条 · 总 issue 清单对齐与验收机

**清单对齐：** 总 issue「## 子 issue」一节的勾选清单没人自动维护，子 issue 关闭后常常没勾，也会漏登。lead 回答「做完了么」、或宣布执行阶段完成前，先跑 `node ~/AI-Agent/Claude/capabilities/source/scripts/sync-parent-checklist.mjs <owner/repo#总 issue>`：它按 GitHub 实际状态报出「该勾没勾」「勾了但还开着」「GitHub 子 issue 里有、清单没写」。加 `--apply` 只勾已关闭的行；漏登和勾错的手工补正，并在变更记录写一行。完成度以 GitHub 子 issue 列表为准（2026-11-16 复盘：#1353 清单曾漏勾 17 项、漏登 7 个）。

**验收机为什么还没验：** 验收机是 `projects/Project Vigil/watchers/acceptance/`，部署在验收机自己的盒子上，每 180 秒盘点一次。先按下面三条判断，再决定是否去盒子上看：
- 用「批准执行」推进的总 issue（上面有「批准执行登记」评论）：要等 lead 发首行为 `[批准执行] 交接验收 · 第 n 次` 的评论才开验；子 issue 全关满 24 小时仍没交接才照常开验（`docs/acceptance-session.md`）。
- 开着超过 7 天、从没进过验收、这一拍又不触发的根 issue，不触发原因只写进盒子上的 `<home>/state/host/alerts.jsonl`（`kind: "stale-root"`，带人话 `reason`）。
- 在盒子上跑只读盘点 `ACCEPTANCE_WATCHER_HOME=<home> node watchers/acceptance/bin/poll.mjs --json` 看它是不是「该开始」（`docs/acceptance-operations.md` 第 6 节）。本机没有盒子的 home 时，向用户说明查不到，不猜原因。

## 第 10 条 · 任务看板

**任务看板：** 总 issue 标题必须以 `[总]` 开头。`m4-pro`（历史代号 Mini）上的定时任务「任务看板同步」每分钟跑 `capabilities/source/scripts/task-dashboard-sync.mjs`，把 PraiseZhu 建的所有 issue（任何仓，含组织仓和别人的仓）同步进项目 https://github.com/users/PraiseZhu/projects/1 ：30 天内有动静的开着的 issue 上看板；已关闭的只有父 issue 还开着的子 issue 上看板（等总 issue 验收），已关闭的独立 issue 和总 issue 不上。Kind 标「总issue」（标题以 `[总]` 开头）或「子issue」（有父 issue）；独立 issue 的 Kind 留空，和总 issue 排在一起。「分组」字段也由脚本写：aj / 天哥的 handoff 仓（aj0928/aj0928-handoff、zhongxingtian-ai/handover-mivo）归「Grok Bot Handoff」，其余都归「Praise Issue」；「Praise WorkSpace」视图按它分栏、按创建时间排，子 issue 嵌在父 issue 下面。「关联 PR」2026-10-31 起不再由本脚本写（Praise 定，改由箱上 prio-sync 写；脚本里 WRITE_LINKED_PR=false，只读不写），格式沿用：issue 被哪些 PR 关闭或提到（总 issue 并上子 issue 的 PR），🟣 已合并 🟢 开着 ⚪ 草稿 🔴 关了没合。「优先级」字段的填充逻辑待定，脚本暂不碰。读写都用 PraiseZhu 本机 gh，一次搜索拿全部候选。Status 由脚本往前推：issue 关闭 → Done；开着且有开着的、会关闭它的 PR（正文写 Closes）→ In Progress；总 issue 只要有子 issue 已关闭或在执行就是 In Progress，直到验收通过关闭；新加入或被重新打开且没有推进迹象 → Todo；手动设的 In Progress 不降回 Todo。「验收」「裁决」字段由验收方写，脚本不碰。**归档规则：** 一组（总 issue 或独立 issue，连同它的子 issue）30 天没有任何动静就从看板归档，之后有新动静自动放回；不是本人建的条目一律归档。归档只动看板，不关 issue。

## 第 14 条 · PR 没合就关了

**PR 没合就关了，要判断错在 PR 还是 issue（2026-10-26 用户定）。** 谁关的 PR 谁当场判断；agent 自己关 PR 时，在 PR 关闭评论里写明属于下面哪一类，并按该类处理 issue：
    - **换 PR 重做**：同一 issue 已有别的开着或已合并的 PR → issue 不动，在 issue 里记一行新 PR 链接。
    - **PR 做错了**（方案不对、被审查打回、实现走偏）→ issue 保持开着，按 issue 重新开 PR；issue 写错的部分（范围、验收）先改 issue。
    - **issue 本身错了**（需求不成立、重复、已被别处修好）→ 在 issue 评论写明原因和证据，关闭为「不做」（not planned）；有总 issue 的，同步更新总 issue 清单和决策记录。
      - **前提被后来的决定取代**也归这一类（2026-11-06 用户定）：PR 还没合，维护者先合入了别的 PR，让本 issue 要解决的问题或 PR 的挂载点不存在了。例：#1607 / PR #1679 给 pre-push「第 7 步单测失败」加比对，#1786（PR #1789）随后把本机单测整步删掉。处理：不解冲突、不修剩余审查意见；PR 和 issue 各留一条评论，写明被哪个 issue/PR 取代、证据（main 上现在的样子），PR 关闭不合并，issue 关成 not planned。2026-11-07 改版后的批准执行不建台账，到此为止；只有改版前开工、还在用台账的旧 run，才把台账里这一项记为 `closed`：`issue-run.mjs` 没有从 `awaiting_acceptance` 等状态直接改成 `closed` 的子命令，就在台账锁内追加一条 history（原因、日期、谁定），改 `state`，`version` 加 1，改前先备份台账。以后真要在别处做类似功能，另开新 issue 重新定验收，不复用旧 issue。
    - **不做了 / 说不清**：没有明确理由的放弃 → 不自动关 issue，问用户。
    别人或人工关掉的 PR 有兜底：Mini 上的「任务看板同步」脚本每分钟找出「issue 开着、关联 PR 全是关了没合、没有开着或已合并的 PR」的 issue（总 issue 除外），写进 `capabilities/source/scripts/task-dashboard-state/pending.json`；Pro 上的定时任务「PR 关了没合 · 判断（看板兜底）」每小时 17 分有待判断项才运行，按上面四类判断处理，结果记进同目录 `handled.json`，判断不了的提醒用户。
