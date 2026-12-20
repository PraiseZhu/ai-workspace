# 跨设备实机手测（Mac `m3max` / `m4-pro` + Windows `praise-playstation`）：能测什么

派实机手测前读这一份。先按下面两张表把用例分成「自动化 / 会话可测」和「人工手测」，只派机器能稳定跑的那份；纯手势拖拽类直接列给用户。

来源：Mivo 画布边界 #2089 两轮 Pro 手测（2026-11-12、11-15）及现行全设备分工（`m3max` 与 `m4-pro` 承接 `cindy-mac`，`praise-playstation` 承接 `cindy-windows` 与 Windows 浏览器冒烟，`SG-Cindy`（`cindy-sg-cindy`，走 `domesticOnly` 国模白名单）承接 `cindy-linux` `:99` 国模桌面手测，`SG-Google`（`praise-cloud-sg`，`:1`）分担 Linux 测试与 Cindy AI 国模验证；Linux 自动化回归由 GitHub Actions CI 承接，`US-Google`（`praise-cloud`）与 `US-Linux`（`bwh-la`）严禁跑测试）。

## 机器能测

| 能做的 | 做法 |
|---|---|
| 打测试包、整库备份、对比前后数据 | 打包脚本加上作品库画布目录的直接拷贝；用对比脚本核对节点数、id、坐标、连线 |
| 通过 Agent 工具改画布、发起生成 | 以图生图、去背景、放大、批量、在指定坐标出图或被拒绝 |
| 点击、截图、读文字 | 截图会慢一拍，每次操作后补拍一次再判断 |
| 读画布数据 | 直接只读作品库里的画布 JSON，不用 Agent 快照（见下表） |
| Windows 打包、分片单测与真浏览器夹具冒烟 | 在作者 Mac 的仓库目录里跑 `bash ~/.claude/scripts/fleet/fleet-pr-test.sh run win --ref <提交> --cmd "<命令>"`（要在 Windows 上交互排查时再 `send_to_session` 派往 `Praise-Playstation`），验证 CRLF/路径分隔符、`cindyplugin/build.sh` 与 Chrome 夹具；**严禁触碰 `LocationLock` 定位锁** |
| Linux 自动化回归与国模桌面手测 | 自动化回归走 GitHub Actions Linux CI；需 Linux 实机点界面手测时，在作者 Mac 跑 `bash ~/.claude/scripts/fleet/handtest-cindy-cloud.sh run --ref <提交> --cmd "<启动命令>"`（默认 `SG-Cindy` `cindy-sg-cindy` `:99`，可加 `--host praise-cloud-sg` 送往 `SG-Google` `:1`）并在 `SG-Cindy` / `SG-Google` 派 `praise-handtest`（`SG-Cindy` 走 `domesticOnly` 国模白名单；严禁往 `US-Google` `praise-cloud` 或 `US-Linux` `bwh-la` 派测试） |

## 机器做不到（直接列成人工项）

| 做不到的 | 原因 |
|---|---|
| 视野手势：触控板双指拖动、捏合、中键拖、空格拖 | 电脑操控工具没有这些输入；滚轮试过一次，没反应 |
| 精确选中后持续拖动节点、拖框、从访达/资源管理器拖文件进来、指针粘贴 | 拖拽不可靠，而且要占用前台鼠标 |
| 切换或新建画布 | 插件里没有入口，打开面板只会进当前画布，所以用不了第二张画布当夹具 |
| 生成过程中关掉面板再打开（检查生成能否恢复） | 面板开关不稳定 |
| 局部重绘、重试、取消、全景、视频格、拆图层 | Agent 没有这些入口，这些界面操作工具也做不了 |
| 读完整的 Agent 画布快照 | 结果超过约 4KB（电脑操控约 9KB）就会被归档，读不回来 |

## 派工包里要写的

- 派之前先在目标电脑跑设备体检：Mac（`m3max` / `m4-pro`）用 `ssh <别名> 'bash -s' < ~/AI-Agent/Claude/capabilities/source/scripts/device-preflight.sh`（`m3max` 额外确认剩余磁盘 `≥ 50 GB`），Windows 测试机在作者 Mac 上跑 `bash ~/.claude/scripts/fleet/fleet-pr-test.sh selfcheck win` 体检，Linux 手测机跑 `bash ~/.claude/scripts/fleet/handtest-cindy-cloud.sh status` 查看状态（默认检查 `SG-Cindy` `cindy-sg-cindy`，查 `SG-Google` 加 `--host praise-cloud-sg`；脚本会自己连过去，不用先登录测试机）。有 MISSING 先补齐或换电脑；各设备现状见 `~/AI-Agent/Claude/reference/devices/device-toolchain.md`。
- 装包由目标电脑上的主会话做，Worker 只打包。Worker 自己调 `ghost_forge_install` 会被系统直接拒（`MUTATION_CANCELLED`），用户在 lead 会话里的同意传不到 Worker。Worker 打好包以后报 dist 路径，主会话装好再通知它继续。
- 付费生成次数上限。
- 打开面板会自动整理当前画布，可能动到别人的画布。开工前确认当前画布就是夹具画布。
