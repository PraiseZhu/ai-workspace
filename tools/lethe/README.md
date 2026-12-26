# lethe（忘川）

**PR 合并或关闭后，自动清掉 Pro / Mini 本地留下的分支和工作树。** 扫地僧伙伴的清理引擎，原名 worktree-patrol。2026-12-16 起源码在工作台仓 `PraiseZhu/ai-workspace` 的 `tools/lethe/`（原 `PraiseZhu/lethe` 仓 `c10dbae` 的当前文件，不带历史），各机从工作台仓主检出 `~/AI-Agent/Claude/projects/Project ClaudeHome/tools/lethe` 运行；旧位置 `~/AI-Agent/Claude/capabilities/source/tools/worktree-patrol` 只留作回退，不再运行。设备编号和内部域名不进仓，运行时从本机配置读取，见下面「本机配置」。

## 什么会被清（2026-11-09 用户定）

| 对象 | 怎么判断 | 删除前 |
|---|---|---|
| 分支对应的 PR 已合并或已关闭（没合并） | 依次按本地分支名、跟踪的远端分支名（读跟踪配置，远端分支删了也认）、名字里的 3–5 位编号（是 PR 就看这个 PR；是 issue 就看引用它、且分支名带同一编号的 PR）、`cindy/<名>` 会话工作树对应会话记下的 PR 找；有一个开着的 PR 就等待 | 存恢复包，可恢复 30 天 |
| 所属会话已归档或已删除、且没有 PR 的本地分支和工作树 | 由全设备扫地僧 `fleet-sweeper.mjs` 每轮巡检所有工作站时顺带处理（复用 `session-evidence.mjs` / `merged-cleanup.mjs` 同一套判定）：删除授权只认托管会话工作树（`worktree_path` 非空且匹配 `.cindy-worktrees/<名>` 对应 `cindy/<名>` 或 `.xdt-worktrees/<名>` 对应 `xdt/<名>`）或 Cindy 的工作树/回收记录明确绑定的分支；活跃保护宽匹配 `working_dir`、工作树及其子目录和子会话，且无任何 PR；会话状态读不到或会话 ID 对不上时阻断 | 内容已全在默认分支且工作树干净（或已被收回）时直接删；有独有提交或未提交改动时先存恢复包并复验（保留 30 天）再删 |
| 没有 PR 的临时工作树（detached） | 提交已全在默认分支上、24 小时没有改动、没有进程占用、没有未归档会话引用、不在上锁目录里、不在 `_ops`/`state` 这类自动化目录下 | 不存备份，直接删 |
| 恢复材料 | 超过 `recoveryRetentionDays`（30 天），且没有未完成的清理记录在用 | — |

一律不动：PR 还开着的；名字里写了 `keep` 的；有 `.worktree-keep` 或上了锁的；还被未归档会话引用的（会话由你或派它的会话自己归档）；主检出当前所在的无 PR 分支与默认分支；找不到所属会话且没有 PR 的本地分支（报告里只给数量）；远端分支。

## 归档闸门（2026-11-09 用户定）

扫地僧用 `scripts/archive-gate.mjs` 核对候选会话。用户自己开的、置顶的、正在运行的、伙伴主会话或被任一定时任务绑定的会话始终保留。绑定检查包含已暂停的任务。会话关联 PR 有一条仍开着或状态读不到，就保留。被同 PR 新会话接替的退役盯梢会话沿用原规则。

| 会话来源 | 可以归档的条件 |
|---|---|
| 定时任务每轮新开的会话 | 本轮结束、确认静默且空闲 5 分钟。发过通知或通知状态未知时等 30 分钟。用户已接续的会话保留。 |
| 派发会话 | 空闲 10 分钟，且所有关联 PR 已结束。没有 PR 时，最后一条助手消息的最后一个非空行须正好是 `【已收尾】`。引用、代码块内的标记或之后又收到用户消息时保留。 |
| 对账修复员（标题以 `修复员 · ` 开头的派发会话或定时任务开的会话） | 不在运行、没有排队消息、空闲满 2 小时即可，不看 `【已收尾】`，也不看它要处理的 issue 是否关闭；关联 PR 仍开着或读不到时保留。排队表读不到时保留。原因写「对账修复员空闲满 2 小时」。中枢按会话事实判定时不读排队表，修复员沿用派发会话的条件。 |
| Orca worker | 空闲 10 分钟，且所有关联 PR 已结束。自己没记 PR 时查 lead 的 PR。双方都没记 PR 时，最后一条助手消息末行是完整的 `【已收尾】` 且之后无用户消息即可，或 lead 已归档，或 lead 与 worker 都空闲满 2 小时。 |
| 盯梢会话 | 沿用 2 小时。PR 只认 Mivo、Cindy 盯梢登记的当前、退役和前任 lead，以及已完成名单里写有会话 ID 的条目。 |

读不到会话库、查不到 PR、GitHub 连不上时一律不放行。PR 状态只缓存不会再变的「已合并」（24 小时）和「开着」（10 分钟）；「已关闭」可能被重新打开，每次都重查。排查单个会话：`node scripts/archive-gate.mjs check <会话 id>`。

自 2026-11-09 起，扫地僧的旧脚本（`cindy-worktree-clean`、`cindy-keel-clean`、`watch-cleanup.mjs`、`dispatched-sessions.mjs branches --apply`）不再删除分支和工作树，删除只走本仓库的 `merged-cleanup.mjs`。

Cindy 升级后，`scripts/cindy-hash-sync`（两台的 `~/.local/bin/cindy-hash-sync` 都链接到它）把新引导包哈希写进本机 `state/accepted-bundles.json`，不再改程序文件，两台代码保持一致。

装 Cindy 国际版的电脑会话库在 `~/Library/Application Support/CindyGlobal`，旧目录 `Cindy` 可能还留着但已停写。`cindy-hash-sync`、`merged-cleanup.mjs`、`archive-gate.mjs` 都用 `scripts/lib/cindy-profile.mjs` 的同一规则选库：在两个目录里取库文件和 `-wal` 中最近写入的那个。

## 当前每日自动化（2026-09-30 起）

每小时的「全设备会话归档」并发在各工作站的当前活动主库发现已达到门槛的会话，工作树巡检报告无需参与；已归档会话留下的无 PR 本地分支与工作树由全设备扫地僧每轮巡检顺带清理（`last_fleet_report.json` 与每日简报均分设备汇报清理数、恢复包数和保留原因）。（可选）如需让本机在下一次两分钟调度就更早发现归档候选，可将「worktree 与历史会话秒清」的前置命令接到 `node scripts/schedule-checks/session-archive-hook.mjs <原前置脚本绝对路径>`，每轮运行原前置脚本并合并本机候选名单，同一个仍未归档的会话最多每 30 分钟重报一次。后续巡检的 `observedSessionArchives` 会列出两种入口已报告、且 Cindy 已记录归档的本机会话。

两分钟调度接通后，正常下一轮会在会话空闲满 5、30 或 10 分钟后最多再等约两分钟给出名单。实际归档还受宿主排队和 GitHub 查询可用性影响。派发方完成无 PR 的任务时，把 `【已收尾】` 单独放在最终回复的末行。

本机与 Mini 的 `Worktree 清理` 调度已改为 `scripts/merged-cleanup.mjs`，下面的 v1 链路只供历史审计。新调度每天 06:00 先只读 `check`；没有变化直接跳过，有变化由脚本 `run` 自动收尾，不启动模型、不要求通知后的 ack。

```bash
node scripts/merged-cleanup.mjs preview
```

删除入口 `run` 由 Cindy 调度宿主执行，共享资源锁需要继承宿主的临时目录环境；独立 SSH 环境仅使用 `preview`，不要直接调用删除入口。

新配置是 `config/merged-cleanup.config.json`。默认发现 `~/AI-Agent` 下的仓库，并检查各仓登记的所有工作树和本地任务分支；默认分支、主检出、人工 keep 和有效锁保留。只有明确合并的 PR 与已结束的关联任务才进入删除：工作树先保存并独立恢复验证，再预约到已验证宿主会共同加锁的 `.cindy-worktrees` 容器；重验内容、任务和占用后删除。本地分支在保存独立恢复包后按预期 OID 删除，远端分支不动。

私密恢复材料位于 `~/Library/Application Support/Cindy/worktree-recycle/patrol-recovery`，权限 `700`/`600`；运行状态位于同一回收根的 `patrol-runtime/state.json`。两机各自建账，不能跨机同步恢复材料或状态。完整工作树回执可用 `scripts/cleanup-recovery.mjs` 的 `verify`/`restore` 命令验证与恢复；孤立分支的 `branch.bundle` 可在独立仓库 fetch 恢复。

来源不完整、找不到 owner、恢复预算超限或正在进行 Git 操作时保留该对象。首次报告具体原因，同样的结果下轮静默；真实执行失败采用有限重试和 24 小时退避。旧的 `state/ledger.json`、回执和 Mini `mini-hygiene.mjs` 保留作历史证据，新调度不调用旧删除入口。

合并时间、文件多久没被编辑，都不能替代任务已结束的证据；有分支或有独有提交的无 owner 工作树不会因闲置自动删除（提交已全在默认分支上的临时工作树按上表处理）。`runtimeReferences` 显式登记运行依赖，格式为 `[{"file":"/absolute/runtime.json","fields":["skill.path"]}]`；只读取指定 JSON 的指定路径字段，不扫描其他配置或凭据。当前登记 issue-agent 主备配置的技能路径。运行依赖与工作树路径重叠时，即使关联任务已经结束也保留；已登记文件缺失、损坏、字段缺失或不是绝对路径时拒绝清理。预览、执行前、预约目录之后及删除前均重新核对，不复用旧结论。新增长期运行依赖时须同步登记，未登记依赖不能宣称已被此检查覆盖。

## 四条清理链路的分工（2026-12-18，#350）

四条链路各管一件事。同一份数据只由一条链路扫描，其他链路只读它留下的结果。

| 链路 | 入口与频率 | 只做这件事 | 读哪些数据 | 不做 |
|---|---|---|---|---|
| 工作树高频清理 | 「worktree 与历史会话秒清」每 2 分钟，前置 `schedule-checks/session-archive-hook.mjs` | 尽早报出本机已达门槛的归档候选，同一会话 30 分钟内只报一次 | 本机 Cindy 库的会话与消息（经 `archive-gate.mjs`） | 不删分支和工作树，不出简报 |
| 已合并分支清理 | 「Worktree 清理」每天 06:00，`merged-cleanup.mjs check/run` | 本机 PR 已合并或已关闭的分支和工作树，先存恢复包再删 | 本机各仓 `git worktree list` 与 PR 状态 | 不归档会话，不跨机 |
| 跨机会话归档 | 「全设备会话归档」每小时，前置 `fleet-sweeper.mjs archive-list` | 各工作站跑同一套归档闸门，列出可归档会话 | 各机 Cindy 库（只读），PR 状态由中枢去重查询 | 不删分支和工作树，不读定时任务表 |
| 总扫地僧 | m4-pro 每 30 分钟，前置 `schedule-checks/fleet-sweeper-hook.mjs` | 全设备工作树与分支回收、异常告警、09:00 每日汇总，以及本机定时健康与失控会话护栏（见下节） | 各机清单快照；中枢本机 Cindy 库的 `schedules`、`schedule_runs` 和运行中会话的统计 | 不重新发现归档候选，只汇总前两条链路写下的 `observedSessionArchives`；不改定时任务，不停会话 |

## 定时健康与失控会话护栏（2026-12-18，#350）

两个护栏都是零 token 的只读脚本。它们按 `CLAUDE.md` 的约定只读打开 Cindy 会话库，从不改库，也不停定时任务或会话。「已提醒过」的记录只写在 `--state-dir` 目录下各自的 JSON 文件里。

| 脚本 | 报什么 | 默认阈值 | 防重发记录 |
|---|---|---|---|
| `scripts/schedule-health-guard.mjs` | 启用中的定时任务：最近连续失败次数达到阈值；要调模型的任务用了高档位（默认 `effort=max`）；既没配 `model` 也没配 `model_group`；绑定的会话已归档、已不存在或已膨胀 | 连续失败 3 次；绑定会话 50M tokens 或 2000 条消息 | `schedule-health-state.json` |
| `scripts/session-runaway-guard.mjs` | 运行中的非人工自动化会话超过阈值 | 300 轮助手回复，或 3000 次工具调用，或 50M tokens | `session-runaway-state.json` |

- **连续失败怎么数：** 从最近一次运行往前数，遇到 `success` 停。只有 `failed`、`error`、`timeout` 计入失败。`skipped`（前置检查 exit 2）、`aborted`、`interrupted`（宿主重启）、`running` 既不计入，也不打断计数。
- **哪些会话算「非人工自动化」：** Orca worker、定时任务开的会话，以及首条消息来自别的会话、定时任务或 Orca 的会话。以下会话一律不算：置顶的、伙伴主会话、首条消息由人发的、中途有人直接发过消息的，以及 `excludeSessionIds` 点名的。「运行中」指未归档，并且正在跑一轮或最近 30 分钟有活动。
- **暂停建议：** 只有 `pauseAllowlist` 里点名的任务（写 id 或名字）连续失败时，才会出现在 `suggestedPause` 里。脚本只给建议，暂停仍要在 Cindy 里手动操作。
- **P0 / P1 / P2 分级降噪（2026-12-19）：**
  - **P0（即时唤醒，24 小时去重）：** `consecutive-failures`（连续失败）、`bound-missing`（绑定会话已不存在）、`bound-archived`（绑定会话已归档），以及 `session-runaway-guard.mjs` 失控会话告警。
  - **P1 / P2（仅汇入 09:00 每日简报，非早报时段不唤醒模型）：** 周期任务的 `high-effort` / `bound-bloated` 归为 **P1**，`model-unset` 归为 **P2**；一次性任务（`recurring=0`）的 `model-unset` / `high-effort` / `bound-bloated` 均归为 **P2**。
- **读库失败：** 会话库被锁、路径不存在或表结构不认识时，输出 `ok: false` 和中文原因，不抛异常，也不拖垮总扫地僧这一轮。单独运行时退出码为 1。

接入总扫地僧：`config/fleet-sweeper.config.json` 里有 `automationGuards` 时，`fleet-sweeper.mjs tick` 每轮跑一次两个护栏，状态写在扫地僧的 `state/` 下。结果放进 `last_fleet_report.json` 的 `automationGuards`，唤醒时也一并写进 `pending_briefing.json` 与预渲染简报 `state/pending_briefing.md`。只有出现新 P0 告警或失控会话时前置检查才 exit 0 唤醒模型，并在 stderr 附简短摘要；P1/P2 告警只随 09:00 早报汇总，同一告警 24 小时内不重复唤醒。没有新告警、也不在早报窗时照常 exit 2。护栏连续 `errorStreakAlert`（默认 3）轮读不到库时唤醒一次，读通后计数清零。`preview` 模式不写防重发记录。删掉 `automationGuards` 这一段，或写 `"enabled": false`，就关闭护栏。

手动干跑。状态目录指向临时目录，不影响线上去重记录：

```bash
node scripts/schedule-health-guard.mjs --state-dir "$(mktemp -d)"
node scripts/session-runaway-guard.mjs --state-dir "$(mktemp -d)"
```

stdout 是一份 JSON，stderr 是一行中文摘要。可选参数：`--db <cindy*.db>`、`--pause-allowlist <id或名字,...>`，以及 `--max-turns`、`--max-tool-calls`、`--max-tokens`。

## v1 三条硬原则（历史）

1. **存证优先于判断**:不猜"删了有没有损失",先把每项变成"删了零损失"再删(cindy 模式)。脏内容 stash 成快照 ref、未推送提交打 immutable 归档 ref + bundle、ignored 残渣独立归档,全部复验通过才允许删除层碰它。
2. **硬保留门独立求 OR**:主仓根(按仓身份非分支名)/`.worktree-keep` 哨兵/locked/在途 PR(分支名或 detached HEAD OID 双通道)/lsof 观察到进程占用/近 T 小时(默认 48h)内有活动且带损失内容——任一命中即保留,收集全部理由不短路。
3. **fail-closed**:任一探针失败、gh 通道不完整、config 非法、身份漂移 → 一律不删。「不知道」永远不等于「可以删」。

## 组件

| 脚本 | 职责 |
|---|---|
| `scripts/ledger-bootstrap.mjs`(+`ledger-core.mjs`) | 建账器:冻结 cohort(porcelain 原文+hash+run_id)→ 逐项探针(身份/损失清单/活动时间/PR/哨兵)→ 判决式台账(`state/ledger.json`,O_EXCL 锁 + 原子写,幂等) |
| `scripts/preserve.mjs` | 存证与恢复原语(**永不删除**):归档 ref(expected-old=zero 不可覆盖)/bundle(verify+list-heads+隔离空仓 fetch 复验)/stash 快照(唯一 marker,失败 apply --index 回滚)/残渣 tar(-n 显式清单含空目录,解包逐 hash 复验)。产出一次写入的 receipt + 结构化 recoveryArgv。`rehearse` 子命令按 recoveryArgv 实际恢复并逐字段全等校验 |
| `scripts/reclaim.mjs` | 删除器:只消费「schema-valid + config/source hash 匹配 + receipt 复读逐 artifact 重验」的项;身份重验×2 + 末刻重验(HEAD/status/哨兵/locked/PR/lsof);durable removing intent 先落账;唯一破坏动作 `git worktree remove` **无 --force**;四象限处置;分支永不删 |
| `scripts/worktree-patrol.mjs` | 调度链:`hook`(纯只读判定,零写)→ `report`(建账→存证→回收→post-reclaim 复采→写 pending+通知文本)→ `ack`(绑定 run_id+registry hash+台账 hash,漂移即拒) |
| `scripts/repo-worktrees.mjs`(+core) | 只读巡检器(16 分类风险报告,独立可用):`npm run repo:worktrees` |

## 每天 06:00 发生什么

扫描的是各仓 `git worktree list` 注册表,不是最近改过的目录。发现范围是 `scanRoots` 下一层名字匹配 `scanNamePattern` 的 git 仓根;`allowedRoots` 只授权删除,不会扩大扫描面。

调度器实际入口 `~/AI-Agent/Claude/capabilities/source/scripts/worktree-patrol.mjs` 只是转发器,执行本目录 `scripts/worktree-patrol.mjs`;不要再维护第二份巡检逻辑。

```
hook(零 token 判定) ── 无变化且无到期项 → exit 2,直接睡
   │ pending 未确认 / 首轮 / source|config 指纹变化 / 多仓 registry 组合 hash 变化 / 48h 保护窗到期 / 目标仓消失
   ▼
report:发现 Project * 仓 → 逐仓建账 → 存证(全部复验) → 回收(重验×3,按 commonDir 隔离) → 复采 → 通知四分区
   已清 N(恢复台账路径) / 保留 M(逐条理由) / 建不了账 K(探针原因) / 失败·漂移·冲突 F
   │ F>0 或通知失败 → 不 ack,pending 保留,次轮必重报
   ▼
ack:多仓 registry/台账 hash 仍与 run 结束时一致才晋升基线
```

## 恢复(每个已清项都有可粘贴命令)

receipt 在 `state/receipts/<entryId>.json`,含 `recoveryText`:
```
DEST=<目标目录>; git -C <repo> worktree add --detach "$DEST" <head> && git -C "$DEST" stash apply --index <sha> && tar -x -f <residue.tar> -C "$DEST"
```
首轮实机 40/40 按此演练恢复,与删除前逐字段(类型/mode/size/sha256/软链目标/index 状态)全等。

## 明确不做

- **不删分支、不 prune、不 unlock、无远端写**(分支清理走 cleanup-branch 人工路径)
- 嵌套 git 仓 / 脏 submodule:v1 无等价归档 → unledgerable,零动作
- 目录已消失的注册残根:v1 零 prune,只报告

## 本机配置

真实设备编号和公司 Git 域名不进仓。仓里 `config/fleet-sweeper.config.json` 的 `cindyDeviceId` 写占位 `<device-id:设备别名>`，运行时从本机配置读真实值：

- 文件：`~/.config/ai-workspace/local-values.json`（Windows 是 `node -e "console.log(require('os').homedir())"` 打印的家目录下同一路径）；环境变量 `AI_WORKSPACE_LOCAL_VALUES` 可改成别的路径。只放本机，不进任何仓。
- 扫地僧要读的键：
  - `device_ids.<占位键>`：64 位 Cindy 设备编号。中枢（`m4-pro`）需配齐全部 9 台活跃节点的占位键：5 台工作站（`m4-pro`、`m1-max`、`m3max`、`m2-air`、`praise-playstation`）+ 4 台 Linux 云机（`sg-google`、`sg-cindy`、`google-cloud`、`bwh-la`；其中 `us-google` 配置复用 `<device-id:google-cloud>`）。只有中枢（`m4-pro`）读这一组。
  - `internal_hosts.company_git_host`：公司 Git 域名，远端主机名含它时按 GitLab 查 PR 状态。5 台工作站从本机配置读取；4 台 Linux 云机无需放 `local-values.json`，由中枢通过 `--company-git-host`（环境变量 `LETHE_COMPANY_GIT_HOST`）透传。

```json
{
  "device_ids": {
    "m4-pro": "<64 位编号>",
    "m1-max": "…",
    "m3max": "…",
    "m2-air": "…",
    "praise-playstation": "…",
    "sg-google": "…",
    "sg-cindy": "…",
    "google-cloud": "…",
    "bwh-la": "…"
  },
  "internal_hosts": { "company_git_host": "<公司 Git 域名>" }
}
```

缺文件、文件不是 JSON 对象或缺键时，`fleet-sweeper.mjs`、`lethe-agent.mjs`、`merged-cleanup.mjs` 在动手前报错退出（stderr 写「缺本机配置 …」），不按空配置清理；中枢读不到某台代理的结果时按原逻辑跳过该设备。测试读假值夹具 `test/helpers/local-values.fixture.json`（`vitest.config.ts` 设好），不碰本机真实配置。工作台仓的 CI 拦截任何路径下名为 `local-values.json` 的文件和 `tools/lethe/state/` 被提交。

## 部署与切换运行位置

PR 合入工作台仓 `main` 后，在 `m4-pro` 上跑 `bash tools/lethe/scripts/deploy-fleet.sh`（预演加 `--dry-run`），把 5 台工作机的工作台仓主检出快进到 `main`；加上 `--cloud`（`bash tools/lethe/scripts/deploy-fleet.sh --cloud`，可配合 `--only sg-google,bwh-la`）时，一并调用 `scripts/lib/thin-agent-sync.mjs` 按 SHA-256 增量同步轻量代理脚本到 4 台 Linux 云机的 `~/.local/share/lethe`。主检出也是 live 规则源：只做 ff-only，脏、不在 `main`、不能快进都跳过并报告，不切分支、不改跟踪文件。扫地僧运行时只用 Node 内置模块，不用装依赖（`npm ci` 只给测试用）。

运行状态（`state/`，含 `last_fleet_report.json`、账本和冷却记录）仍在扫地僧根目录下，被 `.gitignore` 忽略；`merged-cleanup.mjs` 的状态和恢复材料仍在 `~/Library/Application Support/Cindy/worktree-recycle/`，位置不变。

从旧位置切到新位置（一次性，绝不能两份同时运行）：

1. 在要用的机器写本机配置：5 台都写 `internal_hosts.company_git_host`；`m4-pro` 再写 `device_ids`。值取自旧位置的现有配置，不打印到对话、日志或 PR。
2. 停旧位置：`m4-pro` 上 `launchctl bootout gui/$(id -u)/com.praise.lethe-fleet`，并确认没有正在跑的 `fleet-sweeper.mjs` 进程；调用旧位置 `scripts/schedule-checks/*.mjs` 的 Cindy 定时任务同时改指新位置。
3. 把旧位置的 `state/` 复制到 `tools/lethe/state/`（保留账本、冷却记录和上一轮报告），旧目录原样保留作回退。
4. 起新位置：用 `config/com.praise.lethe-fleet.plist.template` 生成 `~/Library/LaunchAgents/com.praise.lethe-fleet.plist`（把 `__HOME__` 换成家目录），再 `launchctl bootstrap gui/$(id -u) <plist>`。
5. 看首轮：`node scripts/fleet-sweeper.mjs status` 与 `state/launchd.*.log`。覆盖设备数要和切换前相同，本轮正常结束，误删 0。
6. 失败就回退：bootout 新位置，用旧位置的 plist 重新 bootstrap，旧位置照旧运行。

## 配置

`config/patrol.config.json`:`thresholdHours`(默认 48,0 合法)/`scanRoots`(发现根,只扫下一层)/`scanNamePattern`(默认 `^Project `)/`allowedRoots`(删除白名单,路径不在里面只 keep 不删)/`residueMaxBytes`/`lsofBin`/`lsofTimeoutMs`。config 非法 → 整轮拒绝 reclaim。`WORKTREE_PATROL_TARGET_REPO` 若设置则只扫那一个仓(测试开关),忽略 `scanRoots`。

### GitHub 查询走 App（2026-11-13，#7）

扫地僧的 GitHub 调用改走 GitHub App PraiseSweepingMonk（只读），不再占 PraiseZhu 个人额度。换令牌由调用方负责：伙伴脚本和例行任务把 `~/.local/share/sweeper-gh/bin` 放在 PATH 最前面，那里的 `gh` 包装器按仓库所属账号换安装令牌（源码 `~/AI-Agent/Claude/capabilities/source/scripts/sweeper-gh.mjs`）。`merged-cleanup.mjs` 作为入口运行时，本机装了这个包装器且不在测试里，就自己把它放到 PATH 最前（`toSweeperPath`），伙伴例行任务直接跑它也走 App。本仓库同时保证在安装令牌下能用：

- 不再在 GraphQL 限流时改走 REST，查询失败就按查不到处理，分支保留。
- `recent` 搜最近合并的 PR 时写明作者、按账号逐个查：`LETHE_GH_AUTHOR`（默认 `PraiseZhu`）、`LETHE_GH_OWNERS`（逗号分隔，默认 `PraiseZhu,xindong,makecindy`）。App 没装到的账号查不到，按失败处理。

## 测试

```bash
npm install && npm test
```
覆盖:分类矩阵与策略矩阵(含反向变异/组合门/边界 T)、真 fixture 仓 E2E(零写 argv 级断言、幂等、并发锁、gh 仓级故障、真 lsof 真进程、deferred-next-run)、存证全形态演练全等 + 五路故障注入回滚、删除器三窗口 TOCTOU/四象限/崩溃收敛/hostile env/台账伪造拒绝、调度链四分区/ack 绑定/指纹触发。

### 平台限制

- **Windows（`win32`）**：生产端清理走 `scripts/lethe-agent.mjs` 与 `scripts/archive-gate.mjs`（支持 `node:sqlite` 回退、`PATHEXT` 安全解析 `.exe`/`.cmd`/`.bat` 包装器、以及 Windows 专用 `Get-CimInstance Win32_Process` 与 `captureWindowsWorktreeRecovery`）。以下依赖 POSIX 原语的旧链路与模块在 Windows 上明确 fail-closed 拒绝，对应测试在 Windows 上跳过并附有 fail-closed 断言：
  - `scripts/cleanup-recovery.mjs`：依赖 POSIX `0o700`/`0o600` 权限位、目录 `fsync` 与 POSIX `tar -p`，Windows 明确以 `RECOVERY_UNSAFE_DIRECTORY` 拒绝。
  - `scripts/session-evidence.mjs` 的 `resolveRecordedOwnership`：依赖 POSIX `uid` 与 `0o700`/`0o600` 权限位，Windows 明确以 `session-owner-binding-uid-unavailable` 拒绝。
  - `scripts/merged-cleanup.mjs` 的 `--apply` 删除路径：依赖 POSIX `lsof` 与 `cleanup-recovery.mjs`，Windows 明确阻断不删（只读 `preview` / `recent-check` 与 `toSweeperPath` 跨平台可用）。
  - `scripts/cindy-hash-sync`：macOS 专属 Python 3 工具（依赖 `defaults` / `Cindy.app` / `python3`）。
  - v1 历史链路（`ledger-core.mjs` / `ledger-bootstrap.mjs` / `live-probe.mjs` / `preserve.mjs` / `reclaim.mjs` / `worktree-patrol.mjs`）：`validateConfig` 明确只接受 POSIX 绝对路径（`/` 开头）且依赖 `lsof`。
- **Linux（`cloud`）**：`lsof` 对无关挂载点（如 `fuse.portal` `/run/user/.../doc`）输出 `can't stat()` 警告时自动忽略，仅当无进程记录且 stderr 无其他错误/重叠挂载点警告时判空闲；缺 `sqlite3` CLI 时自动回退到 Node 内置 `node:sqlite` 只读查询。

## Fleet-Sweeper v2（全设备单一中枢扫地僧，2026-11-24）

全设备工作树与分支清理统一收敛到 `m4-pro` 单一中枢，不再在各工作机维护平行扫地僧与同步伙伴群：

| 组件 | 职责 |
|---|---|
| `scripts/fleet-sweeper.mjs` | `m4-pro` 总控编排器（`preview` / `tick` / `status`、`--daemon`、`--self-heal-cindy`）：共享 PID 锁防重入、SSH/SCP 双主机容错、中央 `sweeper-gh` GitHub App 跨机 PR 去重查询、按需唤醒判定（0-token vs 告警/09:00 简报） |
| `scripts/lethe-agent.mjs` | 跨平台单机探针/执行器（macOS + Windows）：发现 Claude + Antigravity 仓（硬红线过滤 `LocationLock` / `.gemini`）、`node:sqlite` 读取 `cindy*.db` 并自校表结构、Orca `worktree-ledger` 活跃路径保护、跨平台进程占用探测（macOS `lsof` + `ps` / Windows 单次 `Get-CimInstance Win32_Process`）、本机 30 天回收存证与 CAS 删分支 |
| `scripts/lib/branch-equivalence.mjs` | 防误删 8 道硬门 + 防漏删 6 路收口：含 `git merge-tree --write-tree` 探测 `/swarm` / squash 无 PR 等价合入、空分支、失联 detached worktree、僵尸 `prunable` 记录与默认保护脏工作树 |
| `scripts/cloud-tmp-reclaim.mjs` | 多云 `/tmp/fleet-pr-test-*`、`/tmp/fleet-install-*`、`/tmp/cindy-test-*` 超时孤儿清理器（带 `flock -n` + `lsof` 占用闸门与 `nice -n 19 ionice -c 3` 低优先级支持） |
| `scripts/lib/thin-agent-sync.mjs` | Linux 云机轻量代理同步器：按 `scripts/` SHA-256 原子同步到 `~/.local/share/lethe`、构造 `nice -n 19 ionice -c 3 sudo -n -u <serviceUser>` 执行前缀，并探测 Node >= 22 + SQLite 运行时（自动跳过 `bwh-la` 旧版 Node 18） |
| `scripts/cli-session-reclaim.mjs` | CLI 日志/会话残渣与孤儿回收器（四道硬闸门）：云机自动清理 7 天以上过期日志、僵尸 `tmux` 与无头测试孤儿进程；工作站默认 `stats` 只统计不删；硬排除 `bwh-la` 网络与系统服务 |
| `scripts/lib/deepseek-prompts.mjs` | DeepSeek 定时任务唯一真源 Prompt（`FLEET_BRIEFING_PROMPT` / `SESSION_ARCHIVE_PROMPT`） |
| `scripts/schedule-prune.mjs` | 每日定时清理筛选器（只读全设备 `schedules` 表 + 查 GitHub PR 结束时间，输出 `state/schedule-prune-batches.json`） |
| `scripts/schedule-checks/fleet-sweeper-hook.mjs` | Cindy `preRunHook` 0-token 门：无新 P0 异常/无早报时输出 `CINDY_PRECHECK_OK` 并 `exit 2` |
| `config/fleet-sweeper.config.json` & `config/com.praise.lethe-fleet.plist.template` | 9 台活跃节点配置（5 台工作站 + 4 台 Linux 云机，`excludedDevices: []`）与 `m4-pro` `launchd` 7×24 独立保活模板 |

### 9 台设备全覆盖与云端轻量清理（2026-12-19）

总扫地僧已从 5 台工作机升级为 **9 台活跃节点**统一巡检（旧 `cindy-cloud` 已于 2026-12-19 退役，不再纳入）：

| 节点 ID | 显示名 | 档位 (`profile`) | 服务账号 / 特殊护栏 | 清理范围 |
|---|---|---|---|---|
| `m4-pro` / `m1-max` / `m3max` / `m2-air` / `praise-playstation` | 5 台工作站 | `workstation` | 本机工作台仓主检出 | Git 工作树/分支回收、恢复包 30 天过期清理、跨机会话归档；CLI 日志仅 `stats` 统计不删 |
| `sg-google` | `SG-Google`（SSH `praise-cloud-sg`） | `cloud-cli-test` | `~/.local/share/lethe`，`serviceUser=cindy` | Git 分支/工作树（7 天恢复包、2 GB 上限）、7 天以上 CLI 日志、僵尸 `tmux`/孤儿无头测试进程、`/tmp` 残渣、跨机会话归档 |
| `sg-cindy` | `SG-Cindy`（SSH `sg-cindy`） | `cloud-cli-test` | `~/.local/share/lethe`，`serviceUser=ubuntu` | 同上（7 天恢复包、3 GB 上限） |
| `us-google` | `US-Google`（SSH `praise-cloud`，`<device-id:google-cloud>`） | `cloud-gateway` | `~/.local/share/lethe`，`serviceUser=cindy` | **跳过 Git 仓扫描**；7 天以上 CLI 日志、孤儿无头测试进程、`/tmp` 残渣、跨机会话归档 |
| `bwh-la` | `US-Linux` / `Praise Linux` | `cloud-cli-test` | `lowPriority: true`（`nice -n 19 ionice -c 3 sudo -n -u cindy`），跳过系统 Node 18 选用 Cindy Node 22+ | `/home/<serviceUser>/AI-Agent` 分支/工作树、7 天以上 CLI 日志、`/tmp` 残渣、跨机会话归档；**严禁**触碰 Xray、Unbound、Tailscale Exit Node 或任何系统网络服务 |

关键工程护栏：

1. **轻量代理同步与 Node >= 22 + SQLite 探针（`scripts/lib/thin-agent-sync.mjs`）：** 云机不检出完整工作台仓，由中枢按 `scripts/` 的 SHA-256 增量打包推送到 `/home/<serviceUser>/.local/share/lethe`（也可通过 `bash scripts/deploy-fleet.sh --cloud` 批量推送）。远程命令通过 `nice -n 19 ionice -c 3` + `sudo -n -u <serviceUser>` 执行（当前 SSH 用户已是 `serviceUser` 时无需 `sudo`），并按候选列表逐一探测满足 Node >= 22 且支持内置 SQLite 的 `LETHE_NODE`（自动跳过 `bwh-la` 上的系统 Node 18）。
2. **CLI 会话日志回收四道硬闸门（`scripts/cli-session-reclaim.mjs`）：**
   - **闸门 1（白名单 + 常规文件）：** 仅允许 `~/.claude/projects/**/*.jsonl`、`~/.claude-cindy-*/projects/**/*.jsonl`、`~/.claude/debug/*`、`~/.claude/shell-snapshots/*`、`~/.codex/sessions/**/*.jsonl`、`~/.codex-cindy-*/**/*.jsonl`、`~/.pi/agent/sessions/**/*.jsonl` 下的常规非软链文件，硬拒绝 `settings.json`、`CLAUDE.md`、`AGENTS.md`、`MEMORY.md`、`auth.json`、`credentials`、`.env`、`*.db`、`LocationLock`、`.gemini` 等。
   - **闸门 2（保留期）：** 仅回收 `mtime` 早于 `retentionDays`（云机默认 7 天）的文件；工作站固定 `stats` 模式只统计不删。
   - **闸门 3（`lsof` 占用检查，fail-closed）：** 借助 `scripts/lib/lsof-parse.mjs` 忽略无关挂载点 `can't stat()` 警告；`lsof` 不可用或非空闲一律跳过不删。
   - **闸门 4（活跃 Cindy 会话保护，fail-closed）：** 读取本机 Cindy 库中的活跃会话 ID，库存在但读取失败时删 0 个文件；文件名匹配活跃会话 ID 一律保留。
   - **僵尸 `tmux` 与孤儿进程：** 机器未装 `tmux`（`ENOENT`）时静默返回 `available: false` 与 0 错误；仅清理无附着且所有窗格为空闲 shell、无子进程且空闲 ≥ 24 小时的会话。孤儿进程硬拒绝列表包含 `cindy|xray|unbound|tailscaled?|sshd|systemd|xvfb|x11vnc|vnc|dbus|gvfs|lethe|remote-desktop-service|agent-secret`，仅对 `ppid=1`、无 TTY、存活 ≥ 24 小时的无头测试/浏览器 runner（`vitest`/`jest`/`pytest`/`playwright`/headless Chrome）执行清理。
3. **Orca 孤儿隔离与单设备分批（`archive-gate.mjs` + `state/archive-batches.json`）：**
   - `archive-gate.mjs` 识别 `orca_role='worker'` 且所属 `orca_teams.status='active'`、但 lead 已归档或删除的 **Orca 孤儿 worker**，将其从 `ARCHIVE_SESSION|` 标准输出和 `archive-batches.json` 的 `batches[]` 中彻底剥离，单独记入 `orcaOrphans[]`，防止误归档触发异常。云端 `origin === 'user'` 会话同样绝不自动归档，仅把空闲 ≥ 7 天的统计汇总到 09:00 早报提醒。
   - `fleet-sweeper.mjs archive-list` 原子写入 `state/archive-batches.json`，`batches[]` 严格按单台设备分组且每批上限 ≤ 20 条，避免跨设备混批或超限报错。每批直接提供真实 MCP 入参 `session_ids`（同时保留 `targets` 向后兼容）；本机批次（`deviceId === "local"`）附带 `only_if_safe: true` 启用宿主安全归档，远端批次明确省略 `only_if_safe`。
4. **预渲染简报 `state/pending_briefing.md` 与 DeepSeek 3 步机械 SOP：**
   - 触发唤醒时，中枢确定性渲染 4–6 行、≤ 1500 字的脱敏中文简报至 `state/pending_briefing.md`（自动屏蔽绝对路径、64 位 ID、IPv4 与密钥前缀）。
   - 两条 Cindy 定时任务采用 `scripts/lib/deepseek-prompts.mjs` 维护的唯一真源超简 3 步 SOP：
     - **`597d2f89`（全设备总扫地僧汇报，`FLEET_BRIEFING_PROMPT`）：** 1) 仅读 `state/pending_briefing.md`（严禁跑 shell/脚本）；2) 不改任何数字忠实输出 4–6 行脱敏中文（≤ 1500 字）；3) 经 `cindy_scheduler`（或直接工具）调一次 `schedule_notify_current_run` 结束。
     - **`ba78e3b7`（全设备会话归档，`SESSION_ARCHIVE_PROMPT`）：** 1) 读 `state/archive-batches.json`（不跨设备混批、不改 ID、不碰 `orcaOrphans`、`orcaNeedsLeadArchive`）；2) 经 `cindy_helper`（`list_tools`/`call_tool`）或直接工具逐批调 `archive_sessions`，严格使用参数名 `session_ids`（严禁 `targets`），本机批次传 `{ session_ids, only_if_safe: true }`、远端批次仅传 `{ session_ids }`（严禁传 `only_if_safe`），忽略 `NOT_FOUND`/已归档/`skipped`，整批失败时在同设备内对半拆一次重试（仅本机批次保留 `only_if_safe: true`）；3) 读 `state/schedule-prune-batches.json`（若无待删且无新暂停项则跳过），逐批对清单里的精确 `id` 调 `schedule_delete`（远端带 `device`，`NOT_FOUND` 算成功），删后逐台 `schedule_list` 回读确认归零，暂停清单只列不删；4) 经 `cindy_scheduler`（或直接工具）在全成功且无新暂停项时调 `schedule_silence_current_run`，有新暂停项或失败时按约束简短说明并调 `schedule_notify_current_run`。
   - 契约回归与真机实测评测见 `test/deepseek-contract.eval.mjs`（离线 `--mock` 跑 6 题机械校验，实测 `--live` 通过 `LETHE_EVAL_API_URL` / `LETHE_EVAL_API_KEY` 验证 DeepSeek 6/6 全过）。

### 每日定时任务清理（`scripts/schedule-prune.mjs`，2026-12-26）

全设备会话归档（`ba78e3b7`）在每天（`Asia/Shanghai`）第一次运行时，经其前置检查 `fleet-sweeper.mjs archive-list` 自动触发一次全设备定时任务清理筛选（`schedule-checks/session-archive-hook.mjs` 默认不触发，以免 2 分钟高频钩子抢占或覆盖当日批次；仅在显式传 `--with-schedule-prune` 时启用），按单台设备分批（每批 ≤ 20 条）写入 `state/schedule-prune-batches.json`，并在 `state/schedule-prune-state.json` 记录当天已跑与暂停提醒 7 天去重状态：

| 类别 | 规则与阈值 | 处理 |
|---|---|---|
| 已过期一次性定时 | `recurring=false`、`status=expired`、且 `last_fired_at` 满 **72 小时（3 天）** | 进待删清单，由 `ba78e3b7` 精确按 `id` 删并回读归零 |
| PR 已结束的跟进定时 | 带 `pr_trigger`，按 GitHub `merged_at` / `closed_at` 满 **72 小时（3 天）**（不论 `active` / `paused` / `expired`） | 进待删清单，由 `ba78e3b7` 精确按 `id` 删并回读归零 |
| 长期暂停的非 PR 定时 | 无 `pr_trigger`、`status=paused` 且暂停满 **14 天** | **只列不删**，同一批 7 天内只提醒一次 |
| 其余定时与失败降级 | 所有启用中非 PR 循环定时、PR 仍开着/结束未满 72 小时/状态未知、任一台 `schedules` 表读失败 | **一律保留不删**（读失败记录在 `deviceErrors`，该台待删为空，其他台照常） |

手动跑一次（只读预演，不落盘、不删除）：

```sh
cd ~/AI-Agent/Claude/projects/'Project ClaudeHome'/tools/lethe
PATH="$HOME/.local/share/sweeper-gh/bin:$PATH" node scripts/schedule-prune.mjs --dry-run
```

手动刷新 `state/schedule-prune-batches.json`（不跳过当天已跑标记，随后由 `ba78e3b7` 执行删除）：

```sh
PATH="$HOME/.local/share/sweeper-gh/bin:$PATH" node scripts/schedule-prune.mjs
```

### 本机 Time Machine 快照瘦身（2026-12-24）

macOS 每次自动备份前都会在本机留一份快照，默认保留约 24 小时。机器上每天大量写入又删除时，被删的文件会一直占着空间。`scripts/lib/local-snapshots.mjs` 在每轮 `tick` 采集剩余空间之前先瘦身，只在配置了 `localSnapshots.enabled` 的中枢本机上跑（目前只有 `m4-pro`）。

- **留什么：** 基准快照（最近一次成功备份所用的那份，Time Machine 靠它算增量）和比它更新的。平时是 1 份，备份进行中是 2 份。有多块备份盘时，以最早的基准为界。
- **什么时候一份都不删：** 任一备份盘没挂载；备份记录、备份盘清单或快照列表读取失败、不完整或互相对不上；任一备份盘没有基准，或基准之后没有完成的备份；基准快照不在本机列表里；本机时钟刚切换过夏令时（快照名没有时区，同一个名字可能对应两个时刻）。
- **不碰备份盘：** 只调 `tmutil deletelocalsnapshots <时间>`，备份盘上的历史备份由 Time Machine 自己管理。
- **怎么算删成功：** 删除命令报成功，并且重新列出时确实没了、该留的都还在；否则记失败并告警。
- **备份链路告警：** 超过 `backupStaleHours`（默认 4 小时）没有完成备份，或系统磁盘服务 `storagekitd` 的线程用到上限的 80% 时告警。线程用满后备份会一直停在准备阶段，`diskutil` 也不返回；执行 `sudo killall -9 storagekitd` 后系统会自动拉起它。这一步要管理员密码，脚本只提醒不代做。线程数查不到时只是少这一条告警，不影响清理。
- **关掉：** 把 `config/fleet-sweeper.config.json` 里 `m4-pro` 的 `localSnapshots.enabled` 改成 `false`。

### 深度版（2026-11-29，#17）

判断更准，删除范围不变（8 道硬门和保留红线照旧）：

1. **认出已结束的 PR。** 按分支名查 PR 时，只认「合并或关闭时的最新提交就是本地最新提交」的 PR；本地在 PR 结束后又提交过的，交给等价性判断。分支名查不到时（Cindy 会话分支本地叫 `cindy/<名>`，PR 可能用别的名字），按本地最新提交再查一次。按提交查到的开着的 PR，只有 head 分支名是本分支、或 head 提交是本地提交时才算本分支的 PR，碰巧包含这个提交的其他 PR 不算。
2. **提交不在 GitHub 不算失败。** `commits/<sha>/pulls` 返回 422 时按「没有关联 PR」处理：没有其他证据的本地工作照旧保留，不再让整轮报阻断。
3. **本地已证明并入就不卡 GitHub。** PR 因固定原因查不到（App 未装、仓库认不出、没有查询通道）时，如果本地 git 已证明内容在默认分支上（detached 在主线上、0 独有提交、`merge-tree` 等价），且工作树干净，就按原有冷却规则回收；网络、限流这类临时故障照旧阻断，下一轮再查；证明不了的照旧阻断或保留。按「PR 已关闭」判回收的对象，删除前再查一次 PR，已被重新打开或查不到的这一轮不删。没挂分支的临时检出（detached）删的时候不留恢复包，所以只认已合并的 PR（关闭未合并的不算），删之前还会核对它仍停在判定时的那个提交上。
   - 与 `origin` 默认分支没有可见共同祖先的浅克隆分支，可以通过隔离的 Git 仓验证祖先。每次最多取 128 层提交历史，相同分支尖端和默认分支尖端复用已有结果。默认分支推进后可延续已证实的祖先关系，或在每仓累计四次的预算内重新验证。达到上限的保留原因按仓报告一次。直接 fork parent 关系由 `sweeper-gh` 查询并缓存 24 小时。只有该关系和 `origin` 无开放 PR 的查询结果均明确时，才可凭 `upstream` 的祖先证据回收。`--no-fetch` 只用已跟踪的 upstream 默认分支名保护同名本地分支。
4. **跨机归档已结束的会话。** 对象只因为还有活跃会话而保留时，中心把这些会话设成已结束、再过一遍全部硬门。能回收的，才按归档闸门同一套规则（`archive-gate.mjs` 的 `toSessionKind` / `toGateDecision`）判断这些会话，全部能归档才进入报告的 `sessionsToArchive`（`<Cindy 设备 id>::<会话 id>`，本机用 `local::<会话 id>`）。设备端上报会话事实（`scripts/session-evidence.mjs` 的 `readSessionFacts`，只读）；PR 状态由中心统一查。
   - `node scripts/fleet-sweeper.mjs archive-list` 是「全设备会话归档」的前置检查。各工作站执行同一份归档闸门，读取本机 Cindy 库并核对各项保护。需要 PR 证明的候选由中枢用 `sweeper-gh` 去重、现查。每个放行的会话输出一行 `ARCHIVE_SESSION|<目标>|<设备>|<标题>|<理由>`。中枢本机的目标是裸会话 ID，其他设备的目标是 `<Cindy 设备 ID>::<会话 ID>`。有名单 exit 0，唤醒模型调用 `archive_sessions`。名单为空 exit 2，零 token 跳过。
   - 远端工作站的 `cindyDeviceId` 在 `config/fleet-sweeper.config.json` 里写占位 `<device-id:设备别名>`，真实值放本机配置 `device_ids`（见「本机配置」）。单台设备的读取预算由 `archiveDeviceTimeoutMs` 指定（默认 60 秒），整轮含中枢查 PR 共用 `deviceStepTimeoutMs`。设备超时或无法给出完整证据时跳过，原因写到标准错误。Windows 上相同原因最多每 24 小时记一次。工作站需同步本版本的归档闸门，具备 Node.js（优先用 SQLite CLI，缺 CLI 时自动改用 Node 内置 `node:sqlite` 只读读库）。中枢需能查询相关 PR。
5. **恢复包瘦身。** 存恢复包时跳过被 git 忽略、且下面没有被跟踪文件的 `node_modules`、`.vite`、`.turbo`、`.next` 目录，回执的 `preState.excludedRegenerable` 写明跳过了哪些。`dist`、`build` 这类通用名字的目录可能混进手放的文件，照常打包；被跟踪文件、未跟踪文件和其他被忽略文件（如 `.env.local`）也照旧打包。
6. **两个回收目录都清。** 过期恢复包清理与 `recoveryBytes` 统计同时覆盖 `Cindy` 和 `CindyGlobal` 下的 `worktree-recycle/patrol-recovery`（`scripts/lib/cindy-profile.mjs` 的 `listRecoveryRoots`）。
7. **顺带清理已归档会话的无 PR 分支（#29）。** `lethe-agent.mjs` 在 `inventory` 阶段复用 `session-evidence.mjs` 的 `lookupSessionBranchOwnership` 与 `merged-cleanup.mjs` 的 `allCommitsOnDefault` / `isWorktreeCleanForDirectDelete`，由 `fleet-sweeper.mjs` 统一核对 PR 与门禁后下发执行：内容已全在默认分支且工作树干净的直接删除不存恢复包；有独有提交或未提交改动的先存恢复包并独立复验再删除。`last_fleet_report.json` 与 `pending_briefing.json`（及 09:00 摘要）按设备列明清理数、恢复包数和保留/阻断原因。

## 共识记录

方案经 gpt-5.6-sol 对抗审核达成共识(2026-08-05,AMEND 全盘采用 + 阈值 48h、lsof 三态两参数 ACK),SC 全文见 `~/.claude/.goal/worktree-patrol-autoclean.md`。与 ACK 文本的唯一实测偏差已注记于 `live-probe.mjs`(真实 lsof 的 exit 1+p 记录 = observed-live,方向只更保守)。
