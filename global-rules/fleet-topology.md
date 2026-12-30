# 网络设备群分工与跨机协同总则（唯一真源）

> 2026-11-22 用户定（2026-11-28 同步统一命名与全设备 SSH 通道守护分工；2026-12-02 用户定新分工：`m1-max` 只做交互入口，`m3max` 第一主力、`m4-pro` 第二主力，派工改用智能路由 `praise-*`，PraiseZhu/ai-workspace#52；2026-12-08 Claude 订阅号重组：`praise-cloud` 改为 `ULTRA / MAX` 25× 主力池、`bwh-la` 改为 `PRO` 1× 纯兜底；2026-12-09 `praise-cloud` 退役 Linux PR 测试并释放内存给 Cindy（26G/28G），`grokbot-box` 退役，Linux 自动单测走 GitHub Actions CI，PraiseZhu/ai-workspace#138；2026-12-15 `cindy-cloud` 离线退役；2026-12-19 升级为 9 台活跃计算节点（5 个人机 + 4 云主机）：`US-Google`（`praise-cloud`）专跑 Claude、`US-Linux`（`bwh-la`）专做出口与 Claude Pro 兜底、`SG-Cindy`（`cindy-sg-cindy`）顶替 `cindy-cloud` 跑 Cindy AI 国模、Linux `:99` 桌面手测及后续 panoptes 合并后/夜间测试、`SG-Google`（`praise-cloud-sg`）跑 Cindy AI 国模与测试分担并承接更多非 Claude 订阅，Claude 供 BUILD 主会话与 `praise-decide` lead 合并池，确立 `xd` 全网底线与四云底线，并将 4 台活跃 Linux 云机含用户授权后的 `bwh-la` 纳入 `m4-pro` 轻量全设备扫地僧）。所有入口（Claude Code、Codex、Pi、Antigravity）涉及跨设备派工、模型网关选择、PR 执行分流、跨机测试或自动化部署前，一律以本文件为准。

---

## 一、设备群全景与职责定岗（9 台活跃计算节点：5 个人机 + 4 云主机，另加移动端）

| 设备代号（SSH 别名） | Cindy 设备名与 `deviceId` | 硬件与系统 | 既定角色定位 | 允许承接的任务 | 严禁事项（硬红线） |
|---|---|---|---|---|---|
| **`m4-pro`** | `M4 PRO`<br>`<device-id:m4-pro>` | Mac mini M4 Pro（14C / 48GB / 外挂 `/Volumes/AKB2`） | **自动化总控中枢 + 推进 PR 第二主力 + 密钥库主库** | 常驻 Cindy 伙伴（合并伙伴、工作台同步管家、Mivo 审查值守、全设备总扫地僧、Bug Doctor、VPS 管家、书签管家）、定时任务、AKB2 知识库；PR 总管伙伴与巡检脚本（2026-11-26，PraiseZhu/vigil#488：发现 PR、零消耗杂活、安排跟进方和通知，不改代码、不合并）；云主机（`US-Google` `praise-cloud`、`SG-Cindy` `cindy-sg-cindy`、`SG-Google` `praise-cloud-sg`）遗留浏览器每日检查；`agent-secret` 密钥库主库（2026-12-02 自 `m1-max` 迁来）及它的守门程序、云主机只读通道和密码箱每日检查（2026-12-06）；`m3max` 满了时承接分流来的主控与执行会话 | **严禁**在 `m3max` 还有余量时把本地重编译、大体积临时构建或普通 PR 开发塞到 `m4-pro` 抢占自动化资源（维护它自身的自动化除外）；例外：PR 总管为没有原会话、或原电脑离线满 15 分钟的 PR 安排的专属修复会话可以在 `m4-pro` 上跑（2026-11-26，PraiseZhu/vigil#488） |
| **`m1-max`**<br>（历史别名 `Pro`） | `M1 MAX`<br>`<device-id:m1-max>` | MacBook Pro M1 Max（10C / 64GB / 1TB 空闲） | **只做交互入口**（2026-12-02 用户定：常带去开会、会断网） | 用户在这里看进度、审批、下指令；不开主控（lead）会话和执行会话，不跑构建与测试。已在这里推进的 PR 跟到合并为止，不跑本机扫地僧（2026-12-03 用户定）；密钥库旧库已改名只读备份（`<vault-path>`），不再使用；保管密码箱恢复钥匙，只在 `m4-pro` 日常钥匙丢失时用（2026-12-06） | **严禁**新开主控、执行会话、Orca Worker 工作树或常驻任务：断网会让活停住 |
| **`m3max`** | `M3 MAX`<br>`<device-id:m3max>` | MacBook Pro M3 Max（14C / 96GB / 关注剩余磁盘） | **推进 PR 第一主力** | 主控（lead）会话与 `approve-exec` / `open-issue` 执行会话默认都开在这里；大型重构、多 worktree 并发推进、重型构建、`cindy-mac` 实机测试；不跑本机扫地僧，清理由 `m4-pro` 的全设备总扫地僧经 SSH 负责（2026-12-03 用户定） | **磁盘护栏**：可用空间 `< 50 GB` 时严禁新建 worktree，必须先触发已合并分支/工作树回收 |
| **`praise-cloud`**<br>（配置代号 `us-google`，Tailscale `<内网地址:praise-cloud>`） | `US-Google`<br>`<device-id:google-cloud>` | GCP Ubuntu Linux（4 vCPU / 31GB RAM + 4GB Swap / 15GB 空闲，2026-12-08 升配 `e2-highmem-4`） | **Claude 订阅网关 1 号主力（专跑 Claude，`cloud-gateway`）** | 专跑 Claude，仅供 BUILD 主会话与 `praise-decide` lead 首选原生 Opus 5.5。按各来源实时限额调度，不承接测试或 xd。2026-12-19 起以 `cloud-gateway` 档接入 `m4-pro` 总扫地僧轻量清理（跳过 Git 仓扫描，仅回收 7 天以上过期 CLI 日志、孤儿进程、`/tmp` 残渣与跨机会话归档） | 4 vCPU / 31GB（Cindy 锁 26G/28G，`ubuntu` 运维防误操作帽锁 1 核 / 512M–768M）：**严禁**派发任何 PR 测试、构建、无头浏览器任务与 `xd` 国模（2026-12-09 已彻底退役 Linux PR 测试并释放内存给 Cindy；Linux 自动单测走 GitHub CI，Linux 国模手测走 `SG-Cindy` `cindy-sg-cindy`，测试分担走 `SG-Google` `praise-cloud-sg`）；严禁挂常驻业务定时任务；网关账号 `cindy` 的规则由同步管家推送，不在本机手改 |
| **`praise-playstation`**<br>（Bash 别名 `praise-win-bash`） | `Playstation`<br>`<device-id:praise-playstation>` | Windows 11（i9-12900K 16C24T / 64GB RAM / C+D >1.3TB 空闲） | **Windows PR 测试机 + Antigravity / PC OpenAI 订阅池** | 不承担 Claude 订阅网关转发；GPT 禁当 `praise-decide` 的 PR 总单主控。独立逻辑单走 `praise-write-logic`，可用 GPT。所有 PR 总单走 `praise-decide`，依次用 Opus 5.5 high（合并池）→ PC Neon xhigh → 谷歌订阅 Opus 5.5 high。Neon 和谷歌订阅 Opus 5.5 主控只派 `praise-write-logic`，失败等原生 Opus 5.5。原生 Opus 5.5 按类型派，逻辑单明确失败且未创建会话才用 `--logic-failed yes --logic-failure <失败回执>` 改派 `praise-write-ui`；向 `m3max`、`m4-pro` 共享 Gemini 4 Neon / Carbon / Helium / Hydrogen 与 PC OpenAI 订阅（派工候选以路由定义为准，`m2-air` 本机 Antigravity 插件不可用）；承接 Windows 路径/CRLF/进程兼容分片测试、插件打包校验、Chrome 浏览器夹具冒烟与 `cindy-windows` 实机验证；测试并行规则：轻量空跑不排队，重测试最多 N 个同时跑（N 按实测定，见 `win-pr-test.sh --help`），并行不得把可用内存压到 8GB 以下，给额度池留余量 | **定位锁死红线**：严禁开启或放宽 Windows 定位服务、组策略、浏览器定位，严禁停用/修改/删除 `\Praise\LocationLock` 与 `C:\ProgramData\LocationLock` |
| **`m2-air`**<br>（历史别名 `Air` / `Praise-MacAir`） | `M2 AIR`<br>`<device-id:m2-air>` | MacBook Air M2（8C / 24GB / 1.4TB 空闲，家里插电 7×24 常驻） | **家里网络与全设备 SSH 守护台 + 随行/Antigravity 机动机** | 常驻「Wi-Fi 管家」（家里路由器优化、Windows Cindy 7×24 保活、全设备 9 台活跃节点 SSH 通道 5 分钟零 token 守护与双控制面秒修）；Antigravity（`agy`）长上下文调研/方案原型/UI 走查。不开主控（lead）和批准执行的执行会话：批准执行的对账任务只能叫醒本机会话，所以这类会话只开在 `m3max`，开不了时换 `m4-pro`（2026-12-04，PraiseZhu/ai-workspace#65） | 不排常驻重型构建队列，不挂重型研发守护进程 |
| **`bwh-la`**<br>（`praise-linux` / 旧 `Praise-VPS`） | `US-Linux`<br>`<device-id:bwh-la>` | 搬瓦工 Linux（6 vCPU / 8GB RAM + 8GB Swap / 160GB NVMe / 5TB，2026-11-24 升配） | **全网干净出口节点（Wi-Fi 出口）+ Claude Pro 2 号兜底（轻量扫地僧 `cloud-cli-test`）** | 专做全网干净出口（Xray + Unbound 2 线程 / 192M 缓存 + Tailscale Exit Node）+ Claude Pro 兜底；只给非视频 `praise-decide` 提供合并池内的原生备用，不接 BUILD、测试与 xd。视频既有依赖保持不变。网关账号 `cindy` 规则与技能由同步管家自动推送（仅 harness，不含工作区文档/测试执行器）；2026-12-19 用户授权纳入 `m4-pro` 轻量全设备扫地僧（仅以 `nice -n 19 ionice -c 3 sudo -n -u cindy` 低优先级回收 `/home/<serviceUser>/AI-Agent` 分支/工作树、7 天以上 CLI 日志、`/tmp` 残渣与跨机会话归档，严禁触碰 Xray、Unbound、Tailscale Exit Node 或任何系统网络服务） | **出口优先护栏**：`user-1000.slice` 已硬限 `CPUQuota=400%` / `MemoryHigh=4608M` / `MemoryMax=5632M` / `MemorySwapMax=4096M`（限制 `cindy` 用户切片的 CPU 与内存用量上限，避免抢占系统与出口服务资源）；仍**严禁**派发测试、`xd` 国模、重型构建、无头浏览器矩阵、Orca Worker、业务定时任务或非授权业务 SSH。SSH 例外仅限：① `m4-pro` 上「VPS 与升级管家」与「工作台同步管家」（仅 `cindy` harness 同步）的既定例程；② 用户当次点名的运维；③ `m2-air` 上「Wi-Fi 管家」高频仅做 `<内网地址:bwh-la>:22` 纯 TCP+SSH Banner 只读探活（不建高频认证会话、不动配置）；④ `m4-pro` 上的密码箱只读通道（常驻只读转发通道：建通道前清理并交接通道文件，之后只保持 SSH 反向转发，不跑其他命令）；⑤ 2026-12-19 用户授权的 `m4-pro` 全设备总扫地僧轻量巡检与清理（强制 `nice -n 19 ionice -c 3 sudo -n -u cindy`，仅操作 `cindy` 名下分支/工作树/CLI 日志/会话归档，严禁触碰 Xray、Unbound、Tailscale Exit Node 或任何系统网络服务） |
| **`cindy-sg-cindy`**<br>（设备 id `sg-cindy`，Tailscale `<内网地址:sg-cindy>`） | `SG-Cindy`<br>`<device-id:sg-cindy>` | 新加坡 Ubuntu Linux（服务账号 `ubuntu`，顶替 2026-12-15 离线退役的 `cindy-cloud`） | **新加坡 Cindy 国模主机 + Linux `:99` 桌面手测机 + panoptes 合并后测试与夜间测试机（`cloud-cli-test`）** | 顶替已于 2026-12-15 离线退役的 `cindy-cloud`，5 台个人设备经 Tailscale 内网 SSH 单向可达并派发任务；只跑 Cindy AI（`xd`）国模白名单（`domesticOnly`）；**Linux 电脑操控手测**：用 `praise-handtest` 在 `:99` 桌面点被测程序，同一时间只跑一个、限时 15 分钟；**panoptes 合并后测试与夜间测试**：后续承接原由 2026-12-09 退役的 `grokbot-box` 迁来的任务，只测新仓 `xindong/cindy-mivo-plugin`，一次只跑一个测试、和 `:99` 手测错开，模型只用国模白名单（代码审查与摘要用 `deepseek/deepseek-flash:discount`）；补漏、夜间、代码自动更新三条定时是本机唯一允许的常驻业务定时，边界见第二节「跑自动化与守护伙伴」；2026-12-19 纳入 `m4-pro` 全设备总扫地僧（`cloud-cli-test` 档，经 `~/.local/share/lethe` 轻量代理执行分支/工作树回收、7 天以上 CLI 日志与僵尸 `tmux`/孤儿进程清理、`/tmp` 残渣回收及跨机会话归档） | **严禁非国产模型、Claude/Google 与四云硬隔离**：严禁非国产模型（`domesticOnly`），严禁安装、登录或调用任何 Claude（`anthropic`）或 Google（Antigravity）模型，严禁借用 `US-Google`（`praise-cloud`）/`US-Linux`（`bwh-la`）网关或代理出口；扫描范围严格排除系统与缓存目录；严禁与其他云主机互联或反向 SSH 回个人设备，不放反向私钥；其他业务定时仍不建，不无故重启运行中的 `:99` 桌面服务 |
| **`praise-cloud-sg`**<br>（配置代号 `sg-google`，Tailscale `<内网地址:sg-google>`） | `SG-Google`<br>`<device-id:sg-google>` | GCP 新加坡 Ubuntu Linux（网关与轻量代理账号 `cindy`） | **新加坡 Cindy 国模与测试分担节点 + 非 Claude AI 订阅扩展池（`cloud-cli-test`）** | 5 台个人设备经 Tailscale 内网 SSH 单向可达；跑 Cindy AI（`xd`）国模；分担 Linux 测试与隔离验证；后续挂更多非 Claude AI 订阅并守内存与凭据边界；网关账号 `cindy` 规则由同步管家推送；2026-12-19 纳入 `m4-pro` 全设备总扫地僧（`cloud-cli-test` 档，经 `~/.local/share/lethe` 轻量代理执行分支/工作树回收、7 天以上 CLI 日志与僵尸 `tmux`/孤儿进程清理、`/tmp` 残渣回收及跨机会话归档） | **严禁挂 Claude（`anthropic`）与常驻业务定时任务**：严禁安装、登录或调用任何 Claude（`anthropic`）账号或模型；严禁挂常驻业务定时任务（无定时例外）；扫描范围严格排除 `.cache`、`.codex/memories_v2`、`.config`、`.local/share/lethe` 等系统与缓存目录；严守内存与凭据边界（密钥仅经 `agent-secret` 只读通道注入、不落地）；严禁与其他云主机互联或反向 SSH 回个人设备，不放反向私钥 |
| **`iphone`** | `Praise iPhone`<br>`<device-id:iphone>` | iOS 移动端 Cindy 客户端 | **移动远程指挥端** | 远程查看进度、审批决策、发起指令、预览单文件 HTML | 面向手机端回复必须**说人话、结论先行**；预览成品必须做成**自包含单文件 HTML**；给文件路径时必须同时写出结论或摘要 |

> 注：已退役或长期离线节点（不纳入活跃计算节点与 SSH 巡检）：① `cindy-cloud`（原腾讯云 `CindyCloud`）已于 **2026-12-15 离线退役**，不再算活跃节点，其 Cindy AI 国模、Linux `:99` 桌面手测与 panoptes 合并后测试/夜间测试职责迁至 `SG-Cindy`（`cindy-sg-cindy`）；② `grokbot-box`（Grokbot 测试盒）已于 **2026-12-09 退役**；③ 上海旧云机 `Cindy Linux`（`<device-id:shanghai-legacy>`）长期离线。真实设备编号与内网地址保存在各机本机配置 `~/.config/ai-workspace/local-values.json`。

---

## 二、核心协同铁律：「算力网关」与「代码执行机」彻底解耦

跨设备派工时，必须严格区分两个维度，**绝不能混为一谈**：

```mermaid
flowchart LR
  subgraph Entry["指挥与开发层"]
    I["Praise iPhone (移动遥控)"] --> M1["m1-max (只做交互入口)"]
    M1 -->|"下指令"| M3["m3max (主控 + PR 第一主力)"]
    M3 -->|"满了分流"| M4["m4-pro (PR 第二主力)"]
    M2["m2-air (家里网络/SSH 守护 + 随行/agy)"]
  end

  subgraph Gateways["远程模型网关层 (agent_device_id / provider_device_id)"]
    CLOUD_GW["US-Google / praise-cloud (专跑 Claude ULTRA / MAX 25x 主力池)"]
    BWH_GW["US-Linux / bwh-la (Wi-Fi 出口 + Claude PRO 1x 池内备用)"]
    PC_GW["praise-playstation (Antigravity / PC OpenAI 订阅池)"]
    SG_G_GW["SG-Google / praise-cloud-sg (Cindy AI 国模 / 非 Claude 订阅扩展)"]
  end

  subgraph Runners["跨机测试与实机手测层 (测试执行位置)"]
    SG_CINDY_TEST["SG-Cindy / cindy-sg-cindy (Linux 国模桌面手测 :99 + panoptes 合并后/夜间测试)"]
    SG_G_TEST["SG-Google / praise-cloud-sg (Linux 测试分担 / 国模验证)"]
    PC_TEST["praise-playstation (Windows 分片 / 打包 / WebGL 冒烟)"]
  end

  M3 & M4 ==>|"智能路由调模型"| CLOUD_GW & BWH_GW & PC_GW & SG_G_GW
  M3 & M4 ==>|"派跨机测试/手测"| SG_CINDY_TEST & SG_G_TEST & PC_TEST
```

1. **模型网关位置（`agent_device_id` / `provider_device_id`）——决定「大模型进程跑在哪台机器的订阅/通道上」**：
   - 派工统一传智能路由 `praise-*`（`model_group`）；视频工坊用 `video-*`（`sync/video-routes.json`，只装在 M4 PRO）。路由的候选模型、顺序和所在网关都写在 `Project ClaudeHome` 仓 `sync/model-groups.routes.json`，由同步脚本写进主控所在的 M3 MAX、M4 PRO 的 Cindy（其他电脑在模型选择器「其他电脑」一栏远程用）；派工时不另传网关位置。规则见 `~/.claude/rules/orca-model-routing.md`。
   - 网关分工：非视频 BUILD 用 US-Google 原生 Opus 5.5 xhigh，仅备用 PC Neon xhigh。主控保留 `auto:anthropic` 合并池，按实际成员核验来源。同步按基线更新和移除未手调路由，手调过的保留并在报告告警；视频路由只补缺失，不改不删。派工前核对来源实际并发上限、地区、模型与推理档位，缺证据就暂停该来源。共享池保持不变。**全网底线**：`xd`（Cindy AI）严禁接 Claude；GPT/Gemini 主力继续走用户订阅（PC OpenAI / PC Antigravity `<device-id:praise-playstation>`）；`xd` 允许跑国模及经实测放行的非 Claude 模型（看图须过 `visionVerified`）；个人 Mac（M3 MAX / M4 PRO）照路由在本机跑 `xd`。**四云底线**：四台云主机中，只能在 `SG-Google`（`praise-cloud-sg`，`<device-id:sg-google>`）和 `SG-Cindy`（`cindy-sg-cindy`，`<device-id:sg-cindy>`）两台跑 Cindy AI 国模与测试；`US-Google`（`praise-cloud`）专跑 Claude；`US-Linux`（`bwh-la`）专做 Wi-Fi 出口 + Claude Pro 兜底（严禁跑测试与 `xd` 国模）。
   - 改派工模型：改路由定义（走 PR），合入后跑 `node sync/apply-model-groups.mjs` 或等工作台同步管家下一轮；不在 Cindy 设置里手改 `praise-*` 路由。整套路由只放在主控所在的 M3 MAX、M4 PRO，`SG-Cindy`（`cindy-sg-cindy`）与 `SG-Google`（`praise-cloud-sg`）只放 `praise-handtest`，其他电脑在模型选择器「其他电脑」一栏远程用（2026-12-03 用户定，PraiseZhu/ai-workspace#61）。

2. **代码与测试执行位置（`device` / `execution_device_id` / SSH）——决定「Git 工作树、编译和测试命令跑在哪块硬盘上」**：
   - **推进 PR 写代码**：默认在 `m3max` 落盘执行；`m3max` 满了（并发活跃 PR 多、磁盘或内存紧张）分流到 `m4-pro`。`m1-max` 不再开执行会话。**例外（用户 2026-12-30 定）**：范围含 `skills/video-studio/` 且验收标准带「片子复制品」真实环境项的视频工具单，执行会话开在片子所在电脑（当前为 `m4-pro`），合入部署后、交接前自己经 `vs.mjs replica` 对复制品自测。
   - **跑自动化与守护伙伴**：主自动化与守护伙伴收敛在 `m4-pro`；例外：`m2-air` 常驻家里宿主「Wi-Fi 管家」（家里路由器、Windows Cindy 保活与全设备 SSH 守护），审批对账类只读脚本可挂主控 Mac；**不在** `praise-cloud`、`praise-playstation`、`bwh-la`、`praise-cloud-sg` 或 `cindy-sg-cindy` 上建常驻业务定时任务。唯一例外（2026-12-09 最初定于 PraiseZhu/ai-workspace#138，`cindy-cloud` 已于 2026-12-15 离线退役后由 `SG-Cindy` 承接）：`grokbot-box` 已于 2026-12-09 退役，`cindy-sg-cindy`（`SG-Cindy`）后续承接 panoptes 合并后测试与夜间测试的定时（补漏、夜间、代码自动更新三条），边界是：只测新仓 `xindong/cindy-mivo-plugin`；一次只跑一个测试；夜间开始时间和 `:99` 手测错开；模型只用国模白名单 `deepseek/deepseek-flash:discount`；密钥经 `agent-secret run` 注入、不落地。`cindy-sg-cindy` 上其他业务定时仍不建；`praise-cloud`、`praise-playstation`、`bwh-la`、`praise-cloud-sg` 均无常驻业务定时例外。
   - **跑 PR 跨平台测试**：本地快速单测在作者 Mac（`m3max` / `m4-pro`）跑；Linux 全量回归与沙盒隔离由 GitHub Actions CI 承接，Linux 实机国模手测统一走 `SG-Cindy`（`cindy-sg-cindy` + `praise-handtest`），Linux 测试分担走 `SG-Google`（`praise-cloud-sg`）；Windows 兼容/打包/浏览器夹具测试派往 `praise-playstation`，在作者 Mac 上执行 `bash ~/.claude/scripts/fleet/fleet-pr-test.sh run win --ref <提交> --cmd "<命令>"`（严禁往 `US-Google` `praise-cloud` 或 `US-Linux` `bwh-la` 派测试；细则见 `global-rules/testing-standard.md` 第四、五节）。
   - **清理**：全设备总扫地僧（工作台仓 `tools/lethe/`，原 `PraiseZhu/lethe` v2 于 PraiseZhu/ai-workspace#241 并入，各工作站从 `~/AI-Agent/Claude/projects/Project ClaudeHome/tools/lethe` 运行，4 台 Linux 云机由 `m4-pro` 自动同步轻量脚本至 `~/.local/share/lethe`）唯一常驻 `m4-pro`（Cindy `preRunHook` 0-token 调度 + `launchd` 独立 7×24 兜底），自 2026-12-19 起统一覆盖 **9 台活跃节点**：5 台工作机（`m4-pro`、`m1-max`、`m3max`、`m2-air`、`praise-playstation`，工作树/分支回收 + CLI 日志只统计不删）与 4 台 Linux 云机（`SG-Google`/`sg-google`、`SG-Cindy`/`sg-cindy`、`US-Google`/`praise-cloud`、`US-Linux`/`bwh-la`，7 天以上 CLI 日志/僵尸 `tmux`/孤儿测试进程/`/tmp` 残渣清理 + 跨机会话归档，其中 `us-google` 跳过 Git 仓扫描，`bwh-la` 强制 `nice -n 19 ionice -c 3 sudo -n -u cindy` 且严禁触碰 Xray/Unbound/Tailscale/系统网络服务）；旧 `cindy-cloud` 已于 2026-12-15 离线退役不再巡检；其他电脑不再各跑一份本机扫地僧（2026-12-03 用户定）。`m3max` 派活前仍核对剩余磁盘，PR 合并后作者会话仍可按 `cleanup-branch` 即时收尾。

3. **Cindy 平台跨机派工约束（必守，避免 `INVALID_PARAMS` 报错）**：
   - `create_worker` / `create_workers` 的 `model_group` 可以和 `execution_device_id` 一起传：路由由成员所在电脑解析，那台电脑没有这条路由会报错，不回退。lead 的模型跑在远程网关时，也可以这样把 Worker 放到别的电脑，不用先在那台电脑开 lead。唯一限制是 lead 开在 SSH 主机上时，不能把成员放到别的电脑。
   - **区分发起会话与执行会话**。M3 MAX、M4 PRO、PC 都能发起新会话。新建额度按发起电脑和发起会话分别计数，换目标电脑不会恢复额度。一次要新开很多会话时（如四引擎实考），事先按任务分组，把发起工作分摊到三台电脑的发起会话上，每组只交给一方，保持原归属。执行会话默认开在 M3 MAX，满了分流 M4 PRO（例外：带「片子复制品」验收项的视频工具单开在片子所在电脑，用户 2026-12-30 定）。PC 仍是 Windows 测试机和订阅池，不承接主控或开发执行会话。遇限额按 `skills/approve-exec/references/operations.md`「新会话上限」处理。
   - 因此：
     - **读本机工作树的审查 / 单测 / 小修改**：用 `create_worker`，只传 `model_group`（`praise-review`、`praise-e2e` 等），不传 `execution_device_id`（留在本机硬盘）。
     - **把 PR 开发分流到 `m4-pro`**：`send_to_session` 新建传 `model_group`；从 `m3max` 跨机在 `m4-pro` 上新建要目标电脑的 Cindy 支持，不支持时停止派发，核查两端 Cindy 版本与实际来源，不显式传模型改走直连（见 `rules-lib/orca-model-routing-detail.md` 第 6 条）。
     - **把跨机测试送到 `praise-playstation` / `SG-Cindy` / `SG-Google`**：Windows 在本机跑 `fleet-pr-test.sh run win`，Linux `:99` 桌面手测走 `SG-Cindy`（`cindy-sg-cindy`，沿用 `handtest-cindy-cloud.sh` 入口或对应脚本，确定性不占模型），Linux 测试分担走 `SG-Google`（`praise-cloud-sg`）；只有需要在测试机上交互排查时，才用 `send_to_session` 在 `Playstation` / `SG-Cindy` / `SG-Google` 上开会话（严禁在 `US-Google` `praise-cloud` 或 `US-Linux` `bwh-la` 跑测试）。

---

## 三、跨机连接、密码箱与同步约定

1. **SSH 连通规范**：
   - **全网连通矩阵**：5 台个人设备（`m1-max`、`m2-air`、`m3max`、`m4-pro`、`praise-playstation`）两两双向互通（20/20），5 台个人设备 → 4 台活跃云主机（`praise-cloud`、`bwh-la`、`cindy-sg-cindy`、`praise-cloud-sg`）单向可达（20/20；旧 `cindy-cloud` 已于 2026-12-15 离线退役）；5 机 Cindy `ssh-host-prefs.json` 统一规范显示名且 `autoConnect: true`，客户端 `~/.ssh/config` **严禁写 `Match` 块**（防 Cindy 报 `SSH_CONFIG_AUTH_UNSUPPORTED`）。
   - 四台 Mac 互连用标准别名：`m1-max`、`m3max`、`m4-pro`、`m2-air`（兼容旧别名 `Praise-Mini` → `m4-pro`、`Praise-MacAir` → `m2-air`）。
   - `praise-cloud`（`US-Google`）：Tailscale 内网 IP `<内网地址:praise-cloud>`（2026-11-26 已关闭公网 22 端口，全设备统一走 Tailscale 内网 + `StrictHostKeyChecking yes`）。各台设备的 `praise-cloud` 别名登录账号不同：`m2-air` 是 `ubuntu`（密钥 `~/.ssh/id_ed25519_praise_cloud`）；`m1-max`、`m3max`、`m4-pro` 与 Windows PC 是 `root`。运维探活账号是 `ubuntu`（仅限 `m2-air` 探活与轻运维，严禁跑测试），网关服务账号是 `cindy`：远程命令显式写 `sudo -n -u ubuntu` / `sudo -n -u cindy`。
   - `praise-playstation`：执行 Bash 命令统一走 `ssh praise-win-bash`（配了 RemoteCommand，自动进入 UTF-8 Git Bash，命令只能经标准输入送进去）；传文件走 `scp -o RemoteCommand=none <文件> praise-win-bash:<D:/…路径>`（每台 Mac 都有这个别名），或走 `praise-playstation` 别名。临时文件放 `D:/Users/<USER>/_tmp/`，不放进 `D:/Users/<USER>/AI-Agent/` 顶层。
   - `bwh-la`（`US-Linux` / `praise-linux`，Tailscale `<内网地址:bwh-la>`）：日常 SSH 走 Tailscale 内网（公网 22 仅保留作无后台应急口及 `praise-cloud` 内存联动受限回调）；只有上表 `bwh-la` 一行的例外可以连接（① `m4-pro` 上「VPS 与升级管家」与「工作台同步管家」的既定例程；② 用户当次点名的运维；③ `m2-air` 上「Wi-Fi 管家」只读 TCP+SSH Banner 探活；④ `m4-pro` 上的密码箱只读通道；⑤ 2026-12-19 用户授权的 `m4-pro` 全设备总扫地僧轻量巡检与清理，强制 `nice -n 19 ionice -c 3 sudo -n -u cindy` 且严禁触碰 Xray/Unbound/Tailscale Exit Node/系统网络服务）；其他会话、Worker 和脚本一律不连。
   - `cindy-sg-cindy`（`SG-Cindy`，设备 id `sg-cindy`，Tailscale `<内网地址:sg-cindy>`）与 `praise-cloud-sg`（`SG-Google`，Tailscale `<内网地址:sg-google>`）：个人 5 机统一走 Tailscale 内网单向连接，客户端强制 `StrictHostKeyChecking yes` + `ForwardAgent no`（旧 `cindy-cloud` 已于 2026-12-15 离线退役，不再连接）。
   - **四云单向隔离边界**：`praise-cloud`（`US-Google`）、`bwh-la`（`US-Linux`）与 `praise-cloud-sg`（`SG-Google`）均带 Tailscale `tag:cloud-vps` 标签，ACL 仅允许 5 台个人设备单向访问这三台、子网与出口节点。`cindy-sg-cindy`（`SG-Cindy`）未装 Tailscale，独立使用 UFW 22 与 5 台个人设备公钥隔离；四台云主机彼此严禁互联，均严禁反向 SSH 回个人设备且不保留反向私钥（旧反向私钥已全网吊销并加密归档于密码箱（现主库在 `m4-pro`） `<secret-name:cloud-vps-reverse-ssh-key>`）。
   - **全设备 SSH 7×24 守护（2026-11-28 启用）**：由 `m2-air`「Wi-Fi 管家」承载（工作标准位于 `m2-air`「Wi-Fi 管家」工作区 `<session-id:wifi-steward>/workspace/docs/fleet-ssh-standard.md`，5 分钟零 token 巡检任务 `<task-id:fleet-ssh-guard>`），通过 SSH ↔ Cindy 双控制面互救实现故障秒修，严禁绕过 HostKey 指纹变动。
2. **密码箱（`agent-secret`）当前策略（2026-12-02 用户定，2026-12-06 起远程取用）**：
   - 主库只在常开的 `m4-pro`（`<vault-path>`），不跨机同步，不建平行库；`m1-max` 旧库已改名为只读备份，不再使用。能解开主库的钥匙只有两把：`m4-pro` 的日常钥匙和 `m1-max` 保管的恢复钥匙，其他设备不放。
   - 个人设备（`m1-max`、`m2-air`、`m3max`、`praise-playstation`）直接跑 `agent-secret …`：`<vault-path>` 远程配置写 `ssh:<到 m4-pro 的别名>`，每次经 SSH 调 `m4-pro` 上的 `agent-secret serve`，可读可写，用法和在本机一样。`push-devin` 例外，只能在 `m4-pro` 上跑（`zsh -lic "agent-secret push-devin …"`）。
   - 四台云主机只读：`m4-pro` 为接入通道的云主机常驻只读守门程序，再由 `m4-pro` 主动建 SSH 反向通道接到云主机（套接字位于各机 `<vault-path>`）。云主机能用 `agent-secret run` 取值，用 `list`、`find`、`info`、`missing`、`check` 查目录，写入一律被拒。通道由 `m4-pro` 发起，云主机仍不连回个人设备。云主机的 `agent-secret` 装在 `/usr/local/bin`，不在五机同步内，升级要单独装。
   - 每次远程取用都记在 `m4-pro` 的 `<vault-path>` 访问日志（只记名字和来源，不记值）。密码箱守护仓（私有仓，路径见本机配置）每天 07:00 由零 token 定时任务「密码箱每日检查」运行：查钥匙、解密名单、守门程序和通道、取用记录，并做加密快照。有问题、有提醒或逢周一时，交给 `m4-pro` 伙伴「密码箱管理」转告用户。恢复步骤见该仓 README。
   - 取不到值时不打印明文、不自行建平行库，注明需在 `m4-pro` 查验。云主机带外凭据库（`<vault-path>`，云主机带外重启凭据）是另一套独立密码箱，仍用各设备自己的钥匙解密，不受「只有两把钥匙」约束。
3. **规则与工作区同步**：
   - Syncthing 已彻底退役；五台个人工作机（`m1-max`、`m2-air`、`m4-pro`、`m3max`、`praise-playstation`）的规则、技能与配置由 `m4-pro`「工作台同步管家」每日自动拉齐并调用 `Project ClaudeHome/sync/apply-harness-live.mjs` 装配（覆盖 `~/.claude`、`~/.codex`、`~/.pi/agent`、`~/.gemini/config`）。
   - 远程模型网关 `US-Google`（`praise-cloud`）、热备网关 `US-Linux`（`bwh-la`）及新加坡云主机 `SG-Google`（`praise-cloud-sg`）/ `SG-Cindy`（`cindy-sg-cindy`）：跑在网关上的会话加载的是服务账号 `cindy` 的 `~/.claude` 规则。同步管家每轮同步都把两个规则仓用 git bundle 推到对应网关的 `/home/<serviceUser>/AI-Agent/Claude/projects/`，以 `cindy` 身份跑 `apply-harness-live`（`US-Google` 与 `US-Linux` 均不安装 PR 测试执行器）；云主机均不参与工作区文档和笔记同步。规则改动合入后想立即生效：先在 `m4-pro` 上把两个规则仓 `git pull --ff-only` 到最新 main，再跑 `node sync/sync-fleet.mjs gateway`（它只推本机的 main，不会自己拉取）。`praise-playstation` 承担 Windows 测试与 Antigravity / PC OpenAI 订阅池，仍在五机同步之内。
