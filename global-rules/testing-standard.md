# 测试标准与跨机 PR 验证纪律（唯一真源）

> 2026-11-22 用户定（2026-12-02 用户定：作者机改为 `m3max` / `m4-pro`，新增 `cindy-linux` 层与电脑操控手测一节，PraiseZhu/ai-workspace#52；2026-12-09 用户定：`praise-cloud` 专职 Claude 网关不再跑测试，Linux 自动化回归由 GitHub Actions CI 承接，`grokbot-box` 已于 2026-12-09 退役，PraiseZhu/ai-workspace#138；2026-12-15 `cindy-cloud` 离线退役；2026-12-19 确立四云测试边界：Linux `:99` 桌面手测与 panoptes 合并后测试/夜间测试由 `SG-Cindy`（`cindy-sg-cindy`）承接，`SG-Google`（`praise-cloud-sg`）分担 Linux 测试与 Cindy AI 国模验证，`US-Google`（`praise-cloud`）与 `US-Linux`（`bwh-la`）严禁跑测试）。对齐 `xindong/cindy-mivo-plugin` 的交接规则与 [`PraiseZhu/panoptes`](https://github.com/PraiseZhu/panoptes) 的测试标准。任何推进 PR 的执行 Agent 必须在提审 / 转 Ready 前把测试用例、测试判据和跨机验证证据写清楚。

---

## 一、总原则：谁改代码，谁把测试用例与判据写到可复现

1. **禁止空口验收**：任何推进 PR 的执行会话，在叫醒主控验收或把 Draft PR 转正式前，必须把每条验收标准（`SC<n>`）对应的具体测试用例、前置条件、操作步骤、预期结果与失败判据写完整。严禁写「功能正常」「体验流畅」「已自测通过」等无法判对错的空话，严禁留 `TODO`。
2. **证据带命令与退出码**：PR 正文「验收对照」里的每一条「已验证」，都必须附上**实际运行的命令、运行所在设备（如 `m3max` / `cindy-sg-cindy` / `praise-cloud-sg` / `praise-playstation` / GitHub Actions）和退出码**。静态检查（`tsc` / `lint`）不能冒充运行验证。

---

## 二、测试用例七要素契约

新 Mivo 仓交接文件要求与校验见目标仓 `.github/mivo-review/handoff-check.mjs`。未附交接文件或在其他仓库时，在 PR 正文「验收对照」按同一标准写明：

| 要素 | 填写标准 |
|---|---|
| **1. `层次`** | 只能取固定 9 个枚举之一：`static` \| `unit` \| `contract` \| `browser-fixture` \| `cindy-mac` \| `cindy-windows` \| `cindy-linux` \| `paid` \| `github-live`（`cindy-linux` = Linux 实机，在 `SG-Cindy` `cindy-sg-cindy` 或 `SG-Google` `praise-cloud-sg` 上测）。其中 **`unit`、`contract`、`browser-fixture` 三层是验收方（lead 验子 PR、BUILD 验总 issue）可以直接拉起复跑的层**；`cindy-mac` / `cindy-windows` / `cindy-linux` / `paid` / `github-live` 属实机或外网黑盒层，需写明实机证据或标明人工手测范围。<br>**真机层（`cindy-mac` / `cindy-windows` / `cindy-linux`）的证据分「自动」和「看画面」**（2026-12-10 用户定，原技能仓 #138）。写 SC 时在验证层后接「，证据：自动（<来源>）」或「，证据：看画面」：<br>· **自动**：判据能由程序或测试 Worker 按写明的条件判对错，例如退出码、字段值、计数、日志行、界面元素是否出现及其文字。证据要附运行来源（报告文件、命令与退出码、检查结果链接）。常见来源：同步管家报告 `last_sync_report.json`（status、在线台数、各机自检结果）；送测脚本（`fleet-pr-test.sh`、`handtest-cindy-cloud.sh`）的命令、退出码与日志；`local-review` 里灰盒 e2e 脚本的退出码与完整 JSON。验收方（lead、BUILD）按证据直接判通过或不通过，不找用户确认；BUILD 在结果行写 `"evidence_kind": "auto"` 和非空的 `"evidence_source"`。<br>· **看画面**：判据是外观、观感、是否符合设计稿这类要人眼判断的，按下列方式验收。「看画面」和三层比对「请人看」由 原生 Opus 5.5 与 Muse 独立代看同一组确认稿与真机并排图，双方逐图一致仍须人工确认，校准前不得自动通过。用户注明「我自己看」或涉及 paid 时保留人工手测。标「要等真实使用」时同一行写「演练步骤：操作和通过判据」。派单前检查，验收当天演练并记录，关单后继续后台观察，仅异常通知。<br>界面档（样式档或交互档）涉及真机层验收项时，不论标「证据：自动」还是「证据：看画面」，均按 `global-rules/real-device-check.md` 出测试包、按清单截图并做三层比对发布对照页，再按比对结果与证据标记分流。<br>SC 没写标记的旧 issue 由验收方按上面的判据定。`paid` 层不分，仍由用户确认 |
| **2. `前置`** | 测试启动前必须满足的精确数据、夹具（fixture）、权限状态或服务条件（不写「正常环境」） |
| **3. `步骤`** | 具体调用的入口函数、CLI 命令或浏览器交互动作序列 |
| **4. `期望（看得见）`** | 用户界面、接口返回值、DOM 节点、截图或终端可见输出的精确断言 |
| **5. `期望（看不见）`** | 持久化落盘文件、状态库（Store）、并发写锁释放、日志记录、临时文件清理等内部不变量 |
| **6. `失败判据`** | 出现什么返回值、异常、超时、脏数据或控制台报错即判失败 |
| **7. `反证` + `自动化`** | **反证**：写清「撤掉 `<文件路径#函数或符号>` 的本次改动后，复跑 `<测试名>` 会因 `<具体断言失败原因>` 报错；作者已实测：是/否」；<br>**自动化**：写精确测试定位 `<测试文件路径> › <describe/it 用例名>`（确实无法自动化的写 `人工原因：<具体宿主限制>`） |

---

## 三、自动化测试编写 9 条铁律（对齐 Mivo 规范与 Panoptes 校验器）

1. **调真实业务代码，禁源码文本匹配**：测试必须真实 import 并调用被改的生产函数、组件或脚本；严禁在测试文件里重抄一遍生产逻辑自己测自己，非静态层的测试严禁用 `readFileSync` + 正则搜源码字符串冒充行为测试。
2. **手算期望值**：断言里的期望输出必须根据业务输入独立手算写出，严禁调用被测函数或同源公式动态算期望值（防止生产写错、测试跟着算错却绿灯放行）。
   - 写定向测试前，在原验收对照里选定 SC、具体输入、独立预期、会失败的断言和原因。例如两件单价 10 的商品应收 20，撤修后实收 10。准备数据完成并调用业务后才比较金额，另用单件作对照。文案变化、准备异常、缺导出、恒真、空跑、全跳过、混合失败或恢复后仍红都不能证明金额修复。
   - 从本轮撤修与恢复报告引用具体用例、失败阶段、实际执行与跳过数、版本、环境、真实执行者和来源。红转绿只描述进程结果，缺证标待判，交原审测方核对，不能凭用例名、退出码或顶层 ok 推断。相同输入、版本和环境下有效结果直接引用，失效只重测受影响项和原必测项。保留原回归豁免、文档、不适用、人工验收与最终测试要求。
   - Node spec/TAP 数值示例：在已有 `verify-pr.mjs` 调用中可传 `--target '{"sc":"SC1","input":"two","assertion":"amount","expected":20}'`。测试里用 `assert.equal(price(2), 20, 'SC1.amount:two')`，通过后紧接 `t.diagnostic('SC1.amount:two')`。标识只用脱敏短名。原报告的 `counterexample.evidence` 记录撤修断言和恢复命中，执行者指本地进程，引用时保留原审测者身份。没有明确目标、格式不支持或输出截断时沿用已有报告人工核对，勿为补字段重跑。
3. **零真实长等待（禁 `≥10ms` 真 sleep）**：新增或修改的单测严禁写 `setTimeout(r, 50)`、`new Promise(r => setTimeout(r, 100))` 等真实延时（Mivo `real-timer-guard.test.mjs` 直接红灯拦截）；一律使用 `vi.useFakeTimers()` 推进虚拟时钟，或用短周期条件轮询。
4. **统一经项目包装脚本跑单测**：Mivo 等前端/插件仓在 Node 25+ 下直接裸跑 `npx vitest` 会撞上实验性 WebStorage 差异，一律用 `npm run test:unit -- <测试文件>`（内部经 `scripts/run-vitest.mjs` 注入 `--no-experimental-webstorage`）。
5. **多调用方共享函数必配契约测试**：凡是被 `≥2` 处调用的公共函数、协议解析器或跨模块接口改动，至少补 1 条**不 mock 被改模块**的调用方契约测试（`contract` 层），防止单测全 mock 绿灯而真实拼装崩溃。
6. **修 Bug 必做「撤回反证」（Mutation 验证）**：Panoptes 的 `ai-test-validator.mjs` 会自动把生产改动回退到 base、保留新增测试复跑——如果撤掉修复后测试仍然通过，直接判为无效假测试。作者提交前必须确认「带修复绿、撤修复红」。
7. **并发、锁、重试与异步错误显式断言**：涉及写锁、超时、网络失败或文件落盘异常的改动，必须注入失败路径并断言错误提示/日志可见且状态不损坏，严禁空 `catch` 吞错。
8. **严守测试沙盒隔离**：自动化测试不得访问真实公网 API、不得读取本机真实密钥或用户作品库、不得在项目外或主工作树残留未清理的临时文件。
   - 测试中新建 Git 目录（`git init`、克隆或合成仓）时，必须限制 Git 向上查找仓库的范围。给被测命令设置 `GIT_CEILING_DIRECTORIES` 为本次 `mkdtemp` 创建的临时根目录，或经 `scripts/test/run.mjs` 运行，由它自动追加系统临时目录的真实路径。在合成仓根目录执行 `git rev-parse --show-toplevel`，结果不等于该目录本身即判失败，禁止继续写入。起因是 #787 的 PR #799 测试从合成目录向上找到了主检出，误将其快进。
9. **危险命令只在假 HOME 里测**（2026-12-11 定，起因是测试脚本在 M4 PRO 误删家目录，PraiseZhu/ai-workspace#159）：用例含 `rm`、`mv` 或覆盖写入，且目标是家目录本身、家目录第一层、`/` 或系统目录时，按下面四点写：
   - **假 HOME**：用 `mktemp -d` 新建临时目录，在里面建假家目录并放哨兵文件，把被测命令的 `HOME` 指向假家目录，只对它执行；测试里不出现指向真实 `~` 的删除或移动。
   - **`/` 和系统目录只测判定**：这类目标只调用判定函数（例如「这个路径该不该拒绝」），断言返回值，绝不真执行命令。
   - **测完核对目标仍在**：断言假家目录和哨兵文件还在（测拦截时），真实家目录 `os.homedir()` 也还在；最后只删本次 `mktemp -d` 建的临时目录。
   - **不用 heredoc 写**：含这类命令的测试文件和脚本用文件写入工具（Write/Edit）落盘，不用 shell heredoc。结束标记撞上正文时，后面的样例会被当成命令在真实终端执行。

   判据：子进程未启动（`error` 非空）或被信号终止（`status` 为 `null`）、用例跑完后哨兵文件或真实家目录缺失，或测试里出现不经假 HOME 的真实删除，即判失败。可照抄的假 HOME 写法（Node 测试）：

   ```js
   import assert from 'node:assert/strict';
   import { spawnSync } from 'node:child_process';
   import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
   import { homedir, tmpdir } from 'node:os';
   import { join } from 'node:path';

   const sandbox = mkdtempSync(join(tmpdir(), 'danger-test-'));
   const fakeHome = join(sandbox, 'home');
   const sentinel = join(fakeHome, 'Desktop', 'sentinel.txt');
   mkdirSync(join(fakeHome, 'Desktop'), { recursive: true });
   writeFileSync(sentinel, 'keep');
   // 换成被测命令；测守卫时先 source 守卫文件，因为假 HOME 下不会自动加载真实的 ~/.zshenv
   const command = 'rm -rf "$HOME/Desktop"';
   try {
     const run = spawnSync('zsh', ['-c', command],
       { env: { ...process.env, HOME: fakeHome }, encoding: 'utf8' });
     assert.ifError(run.error); // 子进程必须成功启动（防 ENOENT 等假通过）
     assert.equal(run.signal, null); // 未被信号终止
     assert.notEqual(run.status, null); // 必须拿到数字退出码
     assert.notEqual(run.status, 0); // 测拦截：期望被拒
     assert.ok(existsSync(sentinel)); // 目标仍在
     assert.ok(existsSync(homedir())); // 真实家目录仍在
   } finally {
     rmSync(sandbox, { recursive: true, force: true }); // 只删本次建的临时目录
   }
   ```

---

## 四、跨机三级 PR 测试分流规范（`m3max/m4-pro` → GitHub CI / `SG-Cindy` & `SG-Google` → `praise-playstation`）

不再把全量重型测试堆在主控交互机上，按改动性质分三级就近与跨机验证：

| 测试层级 | 执行设备 | 必跑内容与触发条件 | 执行方式与护栏 |
|---|---|---|---|
| **第 1 级：作者机快速门禁**<br>（每次提交必跑） | 作者所在 Mac（`m3max` 或 `m4-pro`） | 改动关联的定向单测、类型检查（`tsc --noEmit`）、Lint、交接文档校验（如新 Mivo 仓 `node .github/mivo-review/handoff-check.mjs <PR号>`） | 本机工作树直接跑，单次命令加超时保护（≤280 秒） |
| **第 2 级：Linux 隔离回归与实机手测**<br>（涉后端逻辑 / 沙盒 / BFF / 探针 / 全量回归或 Linux 界面时必跑） | **GitHub Actions Linux CI**（自动回归）<br>**`SG-Cindy`（`cindy-sg-cindy`）**（`:99` 国模桌面手测）<br>**`SG-Google`（`praise-cloud-sg`）**（Linux 测试分担） | 全量 `unit` + `contract` 回归、Linux 沙盒与 BFF/探针自动化门禁由 GitHub Actions Ubuntu Runner 执行；需 Linux 实机界面验证（`cindy-linux` 层）时统一派 `SG-Cindy`（`cindy-sg-cindy`）`:99` 桌面（走 `praise-handtest` 与国模白名单）；Linux 专项测试分担派 `SG-Google`（`praise-cloud-sg`）；严禁派往 `US-Google`（`praise-cloud`）或 `US-Linux`（`bwh-la`） | 推 Draft PR 触发 GitHub Actions CI；Linux 实机手测见第五节 |
| **第 3 级：Windows 跨平台与浏览器实机测试**<br>（涉文件路径 / 进程调用 / 打包脚本 / 画布渲染 / Windows 兼容时必跑） | **`praise-playstation`**<br>（Windows 11，16C24T / 64GB） | Windows 路径分隔符与 CRLF 兼容单测分片、`bash cindyplugin/build.sh` 插件打包验证、Chrome 真浏览器夹具测试（如 `<公司仓文件>`）、`cindy-windows` 层实机冒烟 | 在作者 Mac 上跑 `bash ~/.claude/scripts/fleet/fleet-pr-test.sh run win --ref <分支或SHA> --cmd "<命令>"`；需要在 Windows 上交互排查时再 `send_to_session` 派到 `Playstation`。执行器分两条通道：轻量空跑（如灰盒 G6，`--lane light`）不排队、随到随跑；重测试最多 N 个同时跑，位置都占满才排队（N 的默认值按实测定，见执行器 `win-pr-test.sh --help`，可在 PC 的 `~/.config/fleet-pr-test/heavy-slots` 改，PraiseZhu/ai-workspace#259）。执行器的位置占位和临时目录在 `D:/Users/<USER>/_tmp/fleet-pr-test/`，不放进 `AI-Agent` 顶层（PC 定位锁见 `global-rules/CLAUDE.md`「授权与执行」） |

### Windows 跨机送测统一入口

- 用法、快照机制与退出码见 `~/.claude/scripts/fleet/fleet-pr-test.sh --help` 及 `claude/scripts/fleet/runners/`；PR 正文「已验证」写运行设备、`fleet-pr-test.sh` 命令和退出码。

### 合并后测试与夜间测试（`cindy-cloud` 于 2026-12-15 离线退役，改由 `SG-Cindy` `cindy-sg-cindy` 承接）

- `grokbot-box` 已于 2026-12-09 退役，`cindy-cloud` 已于 2026-12-15 离线退役；panoptes 的合并后测试（补漏）与夜间测试后续改由 `SG-Cindy`（`cindy-sg-cindy`）承接，只测新仓 `xindong/cindy-mivo-plugin`，一次只跑一个测试、和 `:99` 手测错开，模型只用国模白名单 `deepseek/deepseek-flash:discount`（定时例外、白名单、密钥与安装配置见 `global-rules/fleet-topology.md`、`global-rules/CLAUDE.md` 与 PraiseZhu/panoptes#339）；`praise-cloud`、`praise-playstation`、`bwh-la`、`praise-cloud-sg` 均无常驻业务定时例外。

### 工作台仓（`PraiseZhu/ai-workspace`，含 `skills/`、`codex-skills/`）灰盒 e2e

- **PR e2e 跑灰盒脚本并原样贴 JSON**：`PraiseZhu/ai-workspace` 的 PR 合并前 e2e 统一在 PR 工作树执行 `scripts/e2e/workbench-graybox.mjs --kind ai-workspace --repo-dir <PR 工作树> --json`（改到 `skills/` 的 PR 同样走它，临时家目录里的技能链接解析到 PR 检出），把退出码与完整 JSON 原样贴进 `local-review` 的 e2e 证据，不再用重跑单元测试代替 e2e。

### 什么时候必须同时跑齐 Linux（GitHub CI / `SG-Cindy` & `SG-Google`）+ `praise-playstation`？

- 改动了跨平台脚本（Node `spawn`/`exec`、Shell 打包、路径拼接、文件锁、Git 工作树操作）；
- 改动了画布渲染、WebGL/Canvas2D、本地存储写锁（KV lock）或插件宿主桥接；
- 子 issue 验收标准含 `browser-fixture`、`cindy-windows` 或跨平台 `contract` 项。

纯文案、纯文档或纯单端局部样式微调只需跑第 1 级门禁（界面证据按 `rules-lib/pr-discipline.md` 的三档附）。

---

## 五、电脑操控手测（第 6 类：实机点界面）

2026-12-02 历史实测（原 `CindyCloud` 已于 2026-12-15 离线退役，现由 `SG-Cindy` `cindy-sg-cindy` 承接；实测数据：DeepSeek Flash 折扣版 0.041 元 / 48 秒通过，MiMo V2.6 Flash 28 分钟不收敛且叫停无效）：

1. **模型、设备与派法**：路由见 `rules/orca-model-routing.md`（`praise-handtest`），跨机派法见 `rules-lib/orca-model-routing-detail.md` 第 6 条，Linux 送测脚本见 `~/.claude/scripts/fleet/handtest-cindy-cloud.sh --help`（Mac `m3max`/`m4-pro` → `cindy-mac`，Windows `praise-playstation` → `cindy-windows`，Linux `SG-Cindy` `cindy-sg-cindy` `:99` → `cindy-linux`）。
2. **护栏**：同一块屏幕一次只派一个手测；单次限时 15 分钟，超时直接结束被测程序（Cindy 的停止请求对一直在调工具的任务无效，不能只靠叫停）；被测程序在 Cindy 里（如 Cindy 插件）时，「结束被测程序」只指关掉插件页面或结束插件自己起的进程，不指 Cindy 本身。`SG-Cindy`（`cindy-sg-cindy`）只许 Cindy AI（`xd`）国模白名单（`domesticOnly`，严禁 Claude、Antigravity 与非国模），`praise-handtest` 候选均在白名单内。要打开、关闭再打开插件独立页面（如测「重新打开默认进哪页」）时，按 `global-rules/real-device-check.md`「代测打开插件独立页面」一节操作。
3. **不退出、不重启 Cindy**（2026-12-19 定，PraiseZhu/ai-workspace#368：代测会话按 Cmd+Q 退出 Cindy 会打断这台电脑上所有正在跑的会话，在 Cindy 窗口按 Escape 会触发「停止当前任务」让代测自己停跑）：派去操控 Cindy 的会话（e2e、代测手测）不退出、不重启 Cindy，含 Cmd+Q、关主窗口、用 kill 或 AppleScript 退出 Cindy；不在 Cindy 窗口按 Escape，关插件弹窗或页面用插件自己的关闭按钮或 Cmd+W。确实要重启 Cindy 才能测的，停手报派单方，由派单方取得用户当次授权（写明最多几次）后再做；派单里已写明用户授权重启次数的照授权办。
4. **证据**：PR 正文写设备、层次、操作步骤、截图或终端输出，以及判定通过的可见结果；没测到的写进「未执行的验证」。界面档（样式档或交互档）的真机层验收项，须按 `global-rules/real-device-check.md` 出测试包、按清单只截插件区域并做三层比对发布对照页，再按比对结果写入交接或交给用户。

### 普通与灰盒端到端测试、真机代测的窗口验收

- **先核授权和空闲状态**。无界面测试不操作桌面。仅当验收需要且已获准时，用 `list_machines` 确认目标机 `idleSeconds >= 1800` 且不是用户所在电脑。用户开始操作就让出屏幕。禁止代点系统授权，不发起计费生成，不绕过工具拒绝。
- **在目标会话预检**。通过 `cindy_computer` 的 `list_tools` 查询当前动作和参数，检查 `status`、`check_permissions(prompt=false)`。用 `list_windows` 和 `get_window_state` 核实应用进程 `pid`、窗口 `window_id`、夹具与初态。权限不足或目标不明时停止，记录缺口。
- **按验收点拆分**。仅同窗低风险固定步骤可选 `run_steps`（1–8 步，带 `observe`），不支持批量时用已支持的安全单步。跨窗、分支或中途验收必须拆分，换窗后重新锁定目标。后一步依赖前一步结果时，先验再继续。
- **核对实际结果**。`ok`、`unknown` 或 `unverified_steps` 都不能单独证明生效。先复用有效动作读回，逐项对照目标窗口的预期变化。缺失、过期或不明确时用 `get_window_state` 补读，或对支持的条件用 `verify_state`（仅 `satisfied` 证明该条件）。截图或窗口变化使元素引用失效、或执行了 `verify_state` 后，下一次操作元素前取新树。部分执行先核实已生效的步骤，必验项无法证实时记录未验证及原因，不得报成功或盲重试。
