# 网络设备群分工与跨机协同总则（唯一真源）

> 2026-11-22 用户定（2026-11-28 同步统一命名、`CindyCloud` 与全设备 SSH 通道守护分工；2026-12-01 `CindyCloud` 入网 Tailscale 内网并锁定模型白名单）。所有入口（Claude Code、Codex、Pi、Antigravity）涉及跨设备派工、模型网关选择、PR 执行分流、跨机测试或自动化部署前，一律以本文件为准。

---

## 一、设备群全景与职责定岗（8 台活跃计算节点 + 移动端）

| 设备代号（SSH 别名） | Cindy 设备名与 `deviceId` | 硬件与系统 | 既定角色定位 | 允许承接的任务 | 严禁事项（硬红线） |
|---|---|---|---|---|---|
| **`m4-pro`** | `M4 PRO`<br>`3413b2125731cc24445e82ffa2b91338f8272dbc2df89ff2c92ca7bfc05f5817` | Mac mini M4 Pro（14C / 48GB / 外挂 `/Volumes/AKB2`） | **自动化总控中枢 + Art Cindy GPT 网关宿主** | 常驻 Cindy 伙伴（合并伙伴、工作台同步管家、Mivo 审查值守、全设备总扫地僧、Bug Doctor、VPS 管家、产品规则、书签管家）、定时任务、AKB2 知识库、向全设备共享 `Art Cindy`（`gpt-6.2-*` / `gpt-6-luna` / `grok-4.6`）；PR 总管伙伴与巡检脚本（2026-11-26，PraiseZhu/vigil#488：发现 PR、零消耗杂活、安排跟进方和通知，不改代码、不合并） | **严禁**日常手工交互开发会话把本地重编译、大体积临时构建或普通 PR 开发塞到 `m4-pro` 抢占自动化资源（维护它自身的自动化除外）；例外：PR 总管为没有原会话、或原电脑离线满 15 分钟的 PR 安排的专属修复会话可以在 `m4-pro` 上跑（2026-11-26，PraiseZhu/vigil#488） |
| **`m1-max`**<br>（历史别名 `Pro`） | `M1 MAX`<br>`ebe5f4eaf460d82eaa551cfa63c4d4863a48d7864b9ea2fbf6855c6c2c479d06` | MacBook Pro M1 Max（10C / 64GB / 1TB 空闲） | **日常主控交互台 + 主力 PR 推进 1 号机 + 密码箱基准机** | 用户默认开主控（lead）会话的唯一主力入口；承接 ≤2 个并发活跃 PR 开发会话、快速单测与 `cindy-mac` 实机验证；`agent-secret` 密码箱当前唯一权威基准库 | 并发活跃 PR 超过 2 个或需跑全量重型浏览器/构建矩阵时，**禁止**继续堆在本机阻塞交互，必须分流至 `m3max` 或测试机 |
| **`m3max`** | `M3 MAX`<br>`ac3d59eb40a351f775db559b38583aaba8db229a44ad7494002ddb2863d38c76` | MacBook Pro M3 Max（14C / 96GB / 关注剩余磁盘） | **重算力并行推进 PR 2 号主力机** | `approve-exec` / `open-issue` 并行子 issue 溢出分流首选机、大型重构、多 worktree 并发推进、重型构建与第二台 `cindy-mac` 实机测试机 | **磁盘护栏**：可用空间 `< 50 GB` 时严禁新建 worktree，必须先触发已合并分支/工作树回收 |
| **`praise-cloud`**<br>（Tailscale `100.74.184.112`） | `GoogleCloud`<br>`6bb941d285b1eb9d01fd5dd6646561da18169bdb9a01411227853bf40e4d8774` | GCP Ubuntu Linux（2 vCPU / 15GB RAM + 4GB Swap / 25GB 空闲） | **Claude 订阅网关 1 号主力 + Linux PR 测试机** | 向全设备提供 Claude 订阅（`MAX / PRO`：`claude-opus-5-5` / `claude-sonnet-5-5`，供应商组并发上限 10；Max 5× 与 Pro 同池按权重 5:1，账号并发上限分别为 8 和 2）与 `Devin` 模型转发；执行 PR 的 Linux 沙盒（`bwrap`）、BFF 接口、Panoptes 探针与无头浏览器测试 | 仅 2 vCPU / 25GB 余量：**严禁**无锁并发跑多个重型测试（统一由作者 Mac 上的 `fleet-pr-test.sh` 送测，云端执行器 `/usr/local/bin/run-pr-test` 走 `flock` 单槽排队锁，跑完自动清临时目录）；严禁挂常驻业务定时任务；网关账号 `cindy` 的规则由同步管家推送，不在本机手改 |
| **`praise-playstation`**<br>（Bash 别名 `praise-win-bash`） | `Playstation`<br>`a2bd68643993d5249c010391da20a0af6dd292c6cfad8267f1dfb2bcb3e80701` | Windows 11（i9-12900K 16C24T / 64GB RAM / C+D >1.3TB 空闲） | **Devin 备选 + Windows PR 测试机** | 仅保留 `Devin` 备选；不承担 Claude 订阅转发；承接 Windows 路径/CRLF/进程兼容分片测试、插件打包校验、Chrome 浏览器夹具冒烟与 `cindy-windows` 实机验证 | **定位锁死红线**：严禁开启或放宽 Windows 定位服务、组策略、浏览器定位，严禁停用/修改/删除 `\Praise\LocationLock` 与 `C:\ProgramData\LocationLock` |
| **`m2-air`**<br>（历史别名 `Air` / `Praise-MacAir`） | `M2 AIR`<br>`4fd827c8e83946ed184d2b209cf6537d755ebc1744a6b7dc61109700a81dba16` | MacBook Air M2（8C / 24GB / 1.4TB 空闲，家里插电 7×24 常驻） | **家里网络与全设备 SSH 守护台 + 随行/Antigravity 机动机** | 常驻「Wi-Fi 管家」（家里路由器优化、Windows Cindy 7×24 保活、全设备 8 台 SSH 通道 5 分钟零 token 守护与双控制面秒修）；Antigravity（`agy`）长上下文调研/方案原型/UI 走查、`m1-max` 离线时的主控热备 | 不排常驻重型构建队列，不挂重型研发守护进程 |
| **`bwh-la`**<br>（`praise-linux` / 旧 `Praise-VPS`） | `Praise Linux`<br>`223920802ba780898ce76a84ca31b1cef79d37a1c67bf77f3967f51b1ee4492c` | 搬瓦工 Linux（6 vCPU / 8GB RAM + 8GB Swap / 160GB NVMe / 5TB，2026-11-24 升配） | **全网干净出口节点 + Claude 2 号兜底** | 运行 Xray + Unbound（2 线程 / 192M 缓存）+ Tailscale Exit Node 全网出口转发；Claude `MAX / PRO` 组保持 `order` 和自动切换：`praise-cloud` 首位（上限 10），PC 槽位暂停，搬瓦工本地兜底（上限 5）；`Devin` 组保持原顺序和上限（本地第 3 顺位、上限 3）；网关账号 `cindy` 规则与技能由同步管家自动推送（仅 harness，不含工作区文档/测试执行器） | **出口优先护栏**：`user-1000.slice` 已硬限 `CPUQuota=400%` / `MemoryHigh=4608M` / `MemoryMax=5632M` / `MemorySwapMax=4096M`（限制 `cindy` 用户切片的 CPU 与内存用量上限，避免抢占系统与出口服务资源）；仍**严禁**派发重型构建、无头浏览器矩阵、Orca Worker、业务定时任务或非授权业务 SSH。SSH 例外仅限：① `m4-pro` 上「VPS 与升级管家」与「工作台同步管家」（仅 `cindy` harness 同步）的既定例程；② 用户当次点名的运维；③ `m2-air` 上「Wi-Fi 管家」高频仅做 `100.70.168.2:22` 纯 TCP+SSH Banner 只读探活（不建高频认证会话、不动配置） |
| **`cindy-cloud`**<br>（Tailscale `100.79.54.16`） | `CindyCloud`<br>`28e396d120d89d1d16300b655167f9a3c1ad5b59df900a8a0886a2d434854d62` | 腾讯云 Ubuntu Linux（Tailscale `100.79.54.16`，公网应急 `43.159.132.211:22`） | **腾讯云 Cindy 沙盒主机（仅限指定模型白名单）** | 5 台个人设备经 Tailscale 内网 SSH 单向可达并派发任务（`ubuntu`，ED25519 指纹钉死 + `StrictHostKeyChecking yes` + `ForwardAgent no`）；仅允许使用本机保留白名单模型（`Cindy AI · 心动` 的 `DeepSeek Flash (Discount)` / `DeepSeek V4.1 Flash` / `千问 4 Max` / `Grok 4.6` / `MiMo V2.6 Pro` / `MiMo V2.6 Flash` / `GLM 5.4`，以及 `xAI Personal`） | **海外模型禁令与三云硬隔离**：严禁安装、登录或调用任何 Claude（Anthropic）或 Google（Gemini / Antigravity）模型，严禁借用 `praise-cloud` / `bwh-la` 网关或代理出口；严禁与 `praise-cloud` / `bwh-la` 互联或反向 SSH 回个人设备；`sshd` 强制读 `/home/ubuntu/.ssh/cindy-owner-authorized-keys`（默认 `authorized_keys` 无效）；不放反向私钥，不无故重启运行中的 `cindy-cloud-desktop.service`（`ubuntu` 用户级 unit） |
| **`iphone`** | `Praise iPhone`<br>`d969c3cc-f3b2-44c7-a566-3f3c2403a982` | iOS 移动端 Cindy 客户端 | **移动远程指挥端** | 远程查看进度、审批决策、发起指令、预览单文件 HTML | 面向手机端回复必须**说人话、结论先行**；预览成品必须做成**自包含单文件 HTML**；给文件路径时必须同时写出结论或摘要 |

> 注：上海旧云机 `Cindy Linux`（`cloud-device-e70d11927f99417b99955208`）长期离线，不纳入本清单与 SSH 巡检。

---

## 二、核心协同铁律：「算力网关」与「代码执行机」彻底解耦

跨设备派工时，必须严格区分两个维度，**绝不能混为一谈**：

```mermaid
flowchart LR
  subgraph Entry["指挥与开发层"]
    I["Praise iPhone (移动遥控)"] --> M1["m1-max (主控交互 + PR 1号机)"]
    M1 -->|"并发 >2 或重型 PR"| M3["m3max (96GB PR 2号主力机)"]
    M2["m2-air (家里网络/SSH 守护 + 随行/agy)"] -.->|"热备"| M1
  end

  subgraph Gateways["远程模型网关层 (agent_device_id / provider_device_id)"]
    CLOUD_GW["praise-cloud (Claude 订阅 1 + Devin)"]
    BWH_GW["bwh-la (Claude 订阅兜底，上限 5)"]
    PC_GW["praise-playstation (Devin 备选)"]
    M4_GW["m4-pro (Art Cindy GPT 全系共享)"]
  end

  subgraph Runners["跨机 PR 测试层 (测试执行位置)"]
    CLOUD_TEST["praise-cloud (Linux bwrap / BFF / 探针 / 无头浏览器)"]
    PC_TEST["praise-playstation (Windows 分片 / 打包 / WebGL 冒烟)"]
  end

  M1 & M3 ==>|"调模型进程"| CLOUD_GW & BWH_GW & PC_GW & M4_GW
  M1 & M3 ==>|"派跨机测试"| CLOUD_TEST & PC_TEST
```

1. **模型网关位置（`agent_device_id` / `provider_device_id`）——决定「大模型进程跑在哪台机器的订阅/通道上」**：
   - **Claude 主力（界面、混合、裁决）**：首选 `praise-cloud`（`6bb941d2...`，`anthropic` 订阅）→ 备选 1 `bwh-la`（`22392080...`，`anthropic` 订阅）→ 备选 2 `m1-max`（`ebe5f4ea...`，`Cindy AI / xd`）。
   - **GPT 主力（逻辑开发、端到端测试、Codex 裁决）**：首选 `m4-pro`（`3413b212...`，`art-cindy` 共享网关，全部设备均可直调 `gpt-6.2-sol` / `gpt-6.2-astra` / `gpt-6-luna`）→ 备选 `praise-cloud`（`devin/gpt-6-2-sol`）或 `m1-max`（`xd` 的 `openai/gpt-*`）。
   - 具体档位取值唯一真源为 `orca-fanout/routing.json`，修改必须经 `model-route set`，禁止手改或凭记忆填。

2. **代码与测试执行位置（`device` / `execution_device_id` / SSH）——决定「Git 工作树、编译和测试命令跑在哪块硬盘上」**：
   - **推进 PR 写代码**：默认在 `m1-max`（当前活跃 PR 会话 ≤2）与 `m3max`（第 3 个起或大内存需求）两台主力 Mac 上落盘执行。
   - **跑自动化与守护伙伴**：主自动化与守护伙伴收敛在 `m4-pro`；例外：`m2-air` 常驻家里宿主「Wi-Fi 管家」（家里路由器、Windows Cindy 保活与全设备 SSH 守护），审批对账类只读脚本可挂主控 Mac；**不在** `praise-cloud`、`praise-playstation`、`bwh-la` 或 `cindy-cloud` 上建常驻业务定时任务。
   - **跑 PR 跨平台测试**：本地快速单测在作者 Mac（`m1-max` / `m3max`）跑；Linux 沙盒/BFF/探针测试派往 `praise-cloud`；Windows 兼容/打包/浏览器夹具测试派往 `praise-playstation`。跨机送测统一在作者 Mac 上执行 `bash ~/.claude/scripts/fleet/fleet-pr-test.sh run <cloud|win|both> --ref <提交> --cmd "<命令>"`（细则见 `global-rules/testing-standard.md` 第四节）。
   - **清理**：全设备总扫地僧（`PraiseZhu/lethe` v2）唯一常驻 `m4-pro`（Cindy `preRunHook` 0-token 调度 + `launchd` 独立 7×24 兜底），统一覆盖 5 台工作机（`m4-pro`、`m1-max`、`m3max`、`m2-air`、`praise-playstation`）的 Claude + Antigravity 仓工作树/分支回收，以及 `praise-cloud` `/tmp` 跨机测试孤儿目录回收（带 `flock` 锁）；`bwh-la` 严格排除不触碰；原 `m1-max` 独立扫地僧与清理同步群已规划统一退役。`m3max` 派活前仍核对剩余磁盘，PR 合并后作者会话仍可按 `cleanup-branch` 即时收尾。

3. **Cindy 平台跨机派工约束（必守，避免 `INVALID_PARAMS` 报错）**：
   - 当主控（lead）自身的模型跑在远程网关（如 `praise-cloud` 或 `bwh-la`）时，Cindy 平台限制该 lead **不能**用 `create_worker(execution_device_id=<另一台机器>)` 把 Orca Worker 放到第三台电脑。
   - 因此：
     - **读本机工作树的审查 / 单测 / 小修改**：用 `create_worker`，不传 `execution_device_id`（留在本机硬盘），只传 `routing.json` 里的远程网关 `agent_device_id`。
     - **把 PR 开发分流到 `m3max`**：用 `cindy_helper` 的 `send_to_session` 在 `m3max` 上新建会话，并按 `routing.json` 指定模型路线。
     - **把测试送到 `praise-cloud` / `praise-playstation`**：在本机跑 `fleet-pr-test.sh`（确定性脚本，不占模型）；只有需要在测试机上交互排查时，才用 `send_to_session` 在 `GoogleCloud` / `Playstation` 上开会话。

---

## 三、跨机连接、密码箱与同步约定

1. **SSH 连通规范**：
   - **全网连通矩阵（2026-11-28 实测全绿）**：5 台个人设备（`m1-max`、`m2-air`、`m3max`、`m4-pro`、`praise-playstation`）两两双向互通（20/20），5 台个人设备 → 3 台云主机（`praise-cloud`、`bwh-la`、`cindy-cloud`）单向可达（15/15）；5 机 Cindy `ssh-host-prefs.json` 统一规范显示名且 `autoConnect: true`，客户端 `~/.ssh/config` **严禁写 `Match` 块**（防 Cindy 报 `SSH_CONFIG_AUTH_UNSUPPORTED`）。
   - 四台 Mac 互连用标准别名：`m1-max`、`m3max`、`m4-pro`、`m2-air`（兼容旧别名 `Praise-Mini` → `m4-pro`、`Praise-MacAir` → `m2-air`）。
   - `praise-cloud`：Tailscale 内网 IP `100.74.184.112`（2026-11-26 已关闭公网 22 端口，全设备统一走 Tailscale 内网 + `StrictHostKeyChecking yes`）。各台设备的 `praise-cloud` 别名登录账号不同：`m2-air` 是 `ubuntu`（密钥 `~/.ssh/id_ed25519_praise_cloud`）；`m1-max`、`m3max`、`m4-pro` 与 Windows PC 是 `root`。测试账号是 `ubuntu`，网关服务账号是 `cindy`：跑测试用 `fleet-pr-test.sh`（云端执行器遇到 root 自动切到 ubuntu），其他远程命令显式写 `sudo -n -u ubuntu` / `sudo -n -u cindy`。
   - `praise-playstation`：执行 Bash 命令统一走 `ssh praise-win-bash`（配了 RemoteCommand，自动进入 UTF-8 Git Bash，命令只能经标准输入送进去）；传文件走 `scp -o RemoteCommand=none <文件> praise-win-bash:<D:/…路径>`（每台 Mac 都有这个别名），或走 `praise-playstation` 别名。临时文件放 `D:/Users/praise/_tmp/`，不放进 `D:/Users/praise/AI-Agent/` 顶层。
   - `bwh-la`（`praise-linux`，Tailscale `100.70.168.2`）：日常 SSH 走 Tailscale 内网（公网 22 仅保留作无后台应急口及 `praise-cloud` 内存联动受限回调）；只有上表 `bwh-la` 一行的例外可以连接（`m4-pro` 上「VPS 与升级管家」与「工作台同步管家」的既定例程、用户当次点名的运维、`m2-air` 上「Wi-Fi 管家」只读 TCP+SSH Banner 探活）；其他会话、Worker 和脚本一律不连。
   - `cindy-cloud`（`CindyCloud`，腾讯云，Tailscale `100.79.54.16`，公网 `43.159.132.211:22` 仅留应急）：个人 5 机统一走 Tailscale 内网单向以 `ubuntu` 连接，目标端由 `00-cindy-cloud-owner.conf` 强制读 `/home/ubuntu/.ssh/cindy-owner-authorized-keys`，客户端强制 `StrictHostKeyChecking yes` + `HostKeyAlgorithms ssh-ed25519` + `ForwardAgent no`。
   - **三云单向隔离边界（2026-11-26 生效，2026-11-28 纳入 `CindyCloud`，2026-12-01 `CindyCloud` 挂 `tag:cloud-vps` 入网）**：`bwh-la`、`praise-cloud` 与 `cindy-cloud` 均带 Tailscale `tag:cloud-vps` 标签，ACL 仅允许个人设备单向访问三机、子网与出口节点；三台云主机（`praise-cloud`、`bwh-la`、`cindy-cloud`）彼此严禁互联，均严禁反向 SSH 回个人设备且不保留反向私钥（旧反向私钥已全网吊销并加密归档于 `m1-max` 密码箱 `CLOUD_VPS_CINDY_REVERSE_SSH_KEY`）。
   - **全设备 SSH 7×24 守护（2026-11-28 启用）**：由 `m2-air`「Wi-Fi 管家」承载（工作标准位于 `m2-air`「Wi-Fi 管家」工作区 `bot_1793463480757_cefx1m/workspace/docs/fleet-ssh-standard.md`，5 分钟零 token 巡检任务 `75852d87-391c-4bb2-8136-650e0146c75e`），通过 SSH ↔ Cindy 双控制面互救实现故障秒修，严禁绕过 HostKey 指纹变动。
2. **密码箱（`agent-secret`）当前策略（2026-11-22 用户定）**：
   - 密码箱当前正在更新，多设备同步策略暂未启用，**全网统一以 `m1-max` 上的密码箱为唯一准绳，暂不跨机同步 `~/.config/agent-secrets/`**。
   - 在非 `m1-max` 设备上遇到缺失密钥时，不自行建平行库、不打印明文密钥，先核对环境变量或说明需在 `m1-max` 查验。
3. **规则与工作区同步**：
   - Syncthing 已彻底退役；五台个人工作机（`m1-max`、`m2-air`、`m4-pro`、`m3max`、`praise-playstation`）的规则、技能与配置由 `m4-pro`「工作台同步管家」每日自动拉齐并调用 `Project ClaudeHome/sync/apply-harness-live.mjs` 装配（覆盖 `~/.claude`、`~/.codex`、`~/.pi/agent`、`~/.gemini/config`）。
   - 远程模型网关 `praise-cloud` 与热备网关 `bwh-la`：跑在它们上面的会话加载的是网关服务账号 `cindy` 的 `~/.claude` 规则。同步管家每轮同步都把两个规则仓用 git bundle 推到两机的 `/home/cindy/AI-Agent/Claude/projects/`，以 `cindy` 身份跑 `apply-harness-live`（仅 `praise-cloud` 额外安装云端测试执行器 `/usr/local/bin/run-pr-test`，`bwh-la` 不装测试执行器）；两机均不参与工作区文档和笔记同步。规则改动合入后想立即生效：先在 `m4-pro` 上把两个规则仓 `git pull --ff-only` 到最新 main，再跑 `node sync/sync-fleet.mjs gateway`（它只推本机的 main，不会自己拉取）。`praise-playstation` 保留 Devin 备选与 Windows 测试，仍在五机同步之内。
