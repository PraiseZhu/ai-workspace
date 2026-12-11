# 测试标准与跨机 PR 验证纪律（唯一真源）

> 2026-11-22 用户定（2026-12-02 用户定：作者机改为 `m3max` / `m4-pro`，新增 `cindy-linux` 层与电脑操控手测一节，PraiseZhu/ai-workspace#52；2026-12-09 用户定：`praise-cloud` 专职 Claude 网关不再跑测试，Linux 自动化回归由 GitHub Actions CI 承接、Linux 实机国模手测统一走 `cindy-cloud`；2026-12-09 用户定：grokbot-box 退役，panoptes 合并后测试与夜间测试改跑 `cindy-cloud`，PraiseZhu/ai-workspace#138）。对齐 `xindong/cindy-mivo-plugin` 的交接规则与 [`PraiseZhu/panoptes`](https://github.com/PraiseZhu/panoptes) 的测试标准。任何推进 PR 的执行 Agent 必须在提审 / 转 Ready 前把测试用例、测试判据和跨机验证证据写清楚。

---

## 一、总原则：谁改代码，谁把测试用例与判据写到可复现

1. **禁止空口验收**：任何推进 PR 的执行会话，在叫醒主控验收或把 Draft PR 转正式前，必须把每条验收标准（`SC<n>`）对应的具体测试用例、前置条件、操作步骤、预期结果与失败判据写完整。严禁写「功能正常」「体验流畅」「已自测通过」等无法判对错的空话，严禁留 `TODO`。
2. **证据带命令与退出码**：PR 正文「验收对照」里的每一条「已验证」，都必须附上**实际运行的命令、运行所在设备（如 `m3max` / `cindy-cloud` / `praise-playstation` / GitHub Actions）和退出码**。静态检查（`tsc` / `lint`）不能冒充运行验证。

---

## 二、测试用例七要素契约

新 Mivo 仓 `canvas`、`joint` 范围的 PR 必须提交 `modules/canvas/docs/pr/<PR号>/review.md` 和 `qa.md`。`mivo`、`docs` 范围只提醒。交接文件使用 `schema: mivo-pr-handoff/v1`，逐项填写 `Q1..Qn`，用 `.github/mivo-review/handoff-check.mjs` 校验。未附交接文件或在其他仓库时，在 PR 正文「验收对照」按同一标准写明：

老仓遗留 PR 仍用迁移前的交接路径 `docs/pr/<PR号>/`。

| 要素 | 填写标准 |
|---|---|
| **1. `层次`** | 只能取固定 9 个枚举之一：`static` \| `unit` \| `contract` \| `browser-fixture` \| `cindy-mac` \| `cindy-windows` \| `cindy-linux` \| `paid` \| `github-live`（`cindy-linux` = Linux 实机，在 `cindy-cloud` 上测）。其中 **`unit`、`contract`、`browser-fixture` 三层是验收方（lead 验子 PR、BUILD 验总 issue）可以直接拉起复跑的层**；`cindy-mac` / `cindy-windows` / `cindy-linux` / `paid` / `github-live` 属实机或外网黑盒层，需写明实机证据或标明人工手测范围。<br>**真机层（`cindy-mac` / `cindy-windows` / `cindy-linux`）的证据分「自动」和「看画面」**（2026-12-10 用户定，PraiseZhu/project-skills#138）。写 SC 时在验证层后接「，证据：自动（<来源>）」或「，证据：看画面」：<br>· **自动**：判据能由程序或测试 Worker 按写明的条件判对错，例如退出码、字段值、计数、日志行、界面元素是否出现及其文字。证据要附运行来源（报告文件、命令与退出码、检查结果链接）。常见来源：同步管家报告 `last_sync_report.json`（status、在线台数、各机自检结果）；送测脚本（`fleet-pr-test.sh`、`handtest-cindy-cloud.sh`）的命令、退出码与日志；`local-review` 里灰盒 e2e 脚本的退出码与完整 JSON。验收方（lead、BUILD）按证据直接判通过或不通过，不找用户确认；BUILD 在结果行写 `"evidence_kind": "auto"` 和非空的 `"evidence_source"`。<br>· **看画面**：判据是外观、观感、是否符合设计稿这类要人眼判断的，留给用户确认。<br>SC 没写标记的旧 issue 由验收方按上面的判据定。`paid` 层不分，仍由用户确认 |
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
3. **零真实长等待（禁 `≥10ms` 真 sleep）**：新增或修改的单测严禁写 `setTimeout(r, 50)`、`new Promise(r => setTimeout(r, 100))` 等真实延时（Mivo `real-timer-guard.test.mjs` 直接红灯拦截）；一律使用 `vi.useFakeTimers()` 推进虚拟时钟，或用短周期条件轮询。
4. **统一经项目包装脚本跑单测**：Mivo 等前端/插件仓在 Node 25+ 下直接裸跑 `npx vitest` 会撞上实验性 WebStorage 差异，一律用 `npm run test:unit -- <测试文件>`（内部经 `scripts/run-vitest.mjs` 注入 `--no-experimental-webstorage`）。
5. **多调用方共享函数必配契约测试**：凡是被 `≥2` 处调用的公共函数、协议解析器或跨模块接口改动，至少补 1 条**不 mock 被改模块**的调用方契约测试（`contract` 层），防止单测全 mock 绿灯而真实拼装崩溃。
6. **修 Bug 必做「撤回反证」（Mutation 验证）**：Panoptes 的 `ai-test-validator.mjs` 会自动把生产改动回退到 base、保留新增测试复跑——如果撤掉修复后测试仍然通过，直接判为无效假测试。作者提交前必须确认「带修复绿、撤修复红」。
7. **并发、锁、重试与异步错误显式断言**：涉及写锁、超时、网络失败或文件落盘异常的改动，必须注入失败路径并断言错误提示/日志可见且状态不损坏，严禁空 `catch` 吞错。
8. **严守测试沙盒隔离**：自动化测试不得访问真实公网 API、不得读取本机真实密钥或用户作品库、不得在项目外或主工作树残留未清理的临时文件。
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

## 四、跨机三级 PR 测试分流规范（`m3max/m4-pro` → GitHub CI / `cindy-cloud` → `praise-playstation`）

不再把全量重型测试堆在主控交互机上，按改动性质分三级就近与跨机验证：

| 测试层级 | 执行设备 | 必跑内容与触发条件 | 执行方式与护栏 |
|---|---|---|---|
| **第 1 级：作者机快速门禁**<br>（每次提交必跑） | 作者所在 Mac（`m3max` 或 `m4-pro`） | 改动关联的定向单测、类型检查（`tsc --noEmit`）、Lint、交接文档校验（如新 Mivo 仓 `node .github/mivo-review/handoff-check.mjs <PR号>`） | 本机工作树直接跑，单次命令加超时保护（≤280 秒） |
| **第 2 级：Linux 隔离回归与实机手测**<br>（涉后端逻辑 / 沙盒 / BFF / 探针 / 全量回归或 Linux 界面时必跑） | **GitHub Actions Linux CI**（自动回归）<br>**`cindy-cloud`**（国模桌面手测） | 全量 `unit` + `contract` 回归、Linux 沙盒与 BFF/探针自动化门禁由 GitHub Actions Ubuntu Runner 执行；需 Linux 实机界面验证（`cindy-linux` 层）时统一派 `cindy-cloud` `:99` 桌面（只用国模 `praise-handtest`） | 推 Draft PR 触发 GitHub Actions CI；Linux 实机手测见第五节 `handtest-cindy-cloud.sh`。**硬红线**：2026-12-09 起 `praise-cloud` 纯作 Claude 订阅主力网关，严禁往 `praise-cloud` 派发任何测试 |
| **第 3 级：Windows 跨平台与浏览器实机测试**<br>（涉文件路径 / 进程调用 / 打包脚本 / 画布渲染 / Windows 兼容时必跑） | **`praise-playstation`**<br>（Windows 11，16C24T / 64GB） | Windows 路径分隔符与 CRLF 兼容单测分片、`bash cindyplugin/build.sh` 插件打包验证、Chrome 真浏览器夹具测试（如 `kv-write-lock-browser.mjs`、`ai-generation-status.browser.mjs`）、`cindy-windows` 层实机冒烟 | 在作者 Mac 上跑 `bash ~/.claude/scripts/fleet/fleet-pr-test.sh run win --ref <分支或SHA> --cmd "<命令>"`；需要在 Windows 上交互排查时再 `send_to_session` 派到 `Playstation`。**硬护栏**：严禁触碰或解锁 Windows 定位锁（`LocationLock`）；执行器的锁和临时目录在 `D:/Users/praise/_tmp/fleet-pr-test/`，不放进 `AI-Agent` 顶层 |

### Windows 跨机送测统一入口（2026-12-09 收口为纯 Windows）

```bash
# 在作者 Mac（m3max / m4-pro）的仓库目录里执行，--ref 默认 HEAD
# 新仓默认 mise run test:canvas
bash ~/.claude/scripts/fleet/fleet-pr-test.sh run win --ref <分支或SHA>
# 老仓默认 npm run test:unit，也可指定定向测试
bash ~/.claude/scripts/fleet/fleet-pr-test.sh run win --ref <分支或SHA> --cmd "npm run test:unit -- <测试文件>"
bash ~/.claude/scripts/fleet/fleet-pr-test.sh selfcheck win   # 体检 Windows 测试机
```

- 脚本把 `<ref>` 的文件树打成一个独立快照提交（git bundle）传到 Windows 测试机，测试机不需要 GitHub 登录。快照提交以测试机底仓那一版为父提交（只传改动），取不到底仓那一版时没有父提交（传完整包），所以 Git 历史只有一两层，不是真实提交历史；依赖完整 Git 历史的测试（如按提交记录生成内容）不要用跨机送测，改在作者 Mac 或 CI 上跑。快照包放在测试账号的私有临时目录，跑完即删。
- 本机 `origin` 指向新仓时，执行器用 `Project Cindy-Mivo-Plugin` 底仓，先跑 `mise run install:canvas`。从 fork 或镜像送测时加 `--repo xindong/cindy-mivo-plugin`。自定义 `--cmd` 在 mise 环境运行。测试账号须预先备好新仓、mise、`mise.toml` 指定的 Node 和私有依赖读取权限。
- 退出码：`0` 全部通过，`1` 有测试失败，`2` 参数错误，`3` 测试没跑成（缺环境、打包或传输失败、连接失败、排队超时或磁盘不足）。完整日志存在 `<仓>/_tmp/fleet-pr-test/`，终端只显示最后 40 行和一行结论。
- PR 正文「已验证」按本节要求写：运行设备、`fleet-pr-test.sh` 命令和退出码。
- 执行器真源在 `PraiseZhu/ai-workspace` 的 `claude/scripts/fleet/runners/`，由同步管家装到测试机，不在测试机上手改；旧的云端调用方式（带 `--repo`、`--ref` 参数直接调云端执行器）和放在 Windows `AI-Agent` 顶层 `scripts` 目录里的旧执行器都已停用。

### 合并后测试与夜间测试（2026-12-09 起跑在 `cindy-cloud`）

- grokbot-box（Grokbot 测试盒）已于 2026-12-09 退役。panoptes 的合并后测试（补漏）与夜间测试改在 `cindy-cloud` 跑；它们的定时（补漏、夜间、代码自动更新）是 `global-rules/fleet-topology.md`「跑自动化与守护伙伴」准许的唯一例外。
- 只测新仓 `xindong/cindy-mivo-plugin`，用单独的 `QA_HOME`；老仓 `xindong/mivo-canvas-plugin` 不再跑合并后测试与夜间测试。
- 模型只用 `cindy-cloud` 白名单：代码审查与摘要用 `deepseek/deepseek-flash:discount`。严禁 Claude、Gemini、GPT，也不借 `praise-cloud` / `bwh-la` 网关。
- 和 `:99` 桌面手测错开：夜间开始时间避开手测时段。同一时间只跑一个测试。
- 密钥经 `agent-secret run` 注入，不写明文文件。安装、定时模板和自动更新由 `PraiseZhu/panoptes` 仓负责（PraiseZhu/panoptes#339）。

### 工作台两仓（`PraiseZhu/ai-workspace`、`PraiseZhu/project-skills`）灰盒 e2e 与新脚本约定

- **PR e2e 跑灰盒脚本并原样贴 JSON**：`PraiseZhu/ai-workspace` 与 `PraiseZhu/project-skills` 的 PR 合并前 e2e 统一执行 `scripts/e2e/workbench-graybox.mjs`（`ai-workspace` 跑 `--kind ai-workspace --repo-dir <PR 工作树> --json`；`project-skills` 用本机 `Project ClaudeHome` main 上的同一脚本并传 `--kind project-skills --repo-dir <PR 工作树> --json`），把退出码与完整 JSON 原样贴进 `local-review` 的 e2e 证据，不再用重跑单元测试代替 e2e。
- **新脚本统一支持 `--help`**：工作台两仓新写的可执行脚本统一设置执行位（`+x`）并支持 `--help`（退出码 `0`、输出用法说明），供灰盒脚本 G5 从临时家目录装好的位置做无副作用冒烟；已有旧脚本不要求补写，G5 仅做语法检查、不做无参数执行。

### 什么时候必须同时跑齐 Linux（GitHub CI / `cindy-cloud`）+ `praise-playstation`？

- 改动了跨平台脚本（Node `spawn`/`exec`、Shell 打包、路径拼接、文件锁、Git 工作树操作）；
- 改动了画布渲染、WebGL/Canvas2D、本地存储写锁（KV lock）或插件宿主桥接；
- 子 issue 验收标准含 `browser-fixture`、`cindy-windows` 或跨平台 `contract` 项。

纯文案、纯文档或纯单端局部样式微调只需跑第 1 级门禁（界面证据按 `rules-lib/pr-discipline.md` 的三档附）。

---

## 五、电脑操控手测（第 6 类：实机点界面）

2026-12-02 用户定（CindyCloud 实测：DeepSeek Flash 折扣版 0.041 元 / 48 秒通过，MiMo V2.6 Flash 28 分钟不收敛且叫停无效）：

1. **模型**：Mac、Windows、Linux 三平台统一用智能路由 `praise-handtest`（DeepSeek Flash 折扣版 high → MiMo V2.6 Pro → 千问 4 Max），不另测其他模型。
2. **在哪测**：Mac 在 `m3max` / `m4-pro`（层次 `cindy-mac`），Windows 在 `praise-playstation`（`cindy-windows`），Linux 在 `cindy-cloud` 的 `:99` 桌面（`cindy-linux`）。Linux 送测用 `bash ~/.claude/scripts/fleet/handtest-cindy-cloud.sh run --ref <提交> --repo-dir <仓> --cmd "<启动命令>"`，看状态用 `status`，测完用 `stop`。
3. **怎么派**：本机手测用 `create_worker` 传 `model_group: "praise-handtest"`；要开在另一台电脑时用 `send_to_session` 在那台新建会话：按 `rules-lib/orca-model-routing-detail.md` 第 6 条能带路由就传 `model_group: "praise-handtest"`，不能就按路由定义里 `praise-handtest` 的第一个候选显式传模型。
4. **护栏**：同一块屏幕一次只派一个手测；单次限时 15 分钟，超时直接结束被测程序（Cindy 的停止请求对一直在调工具的任务无效，不能只靠叫停）。`cindy-cloud` 只许白名单模型，`praise-handtest` 的三个候选都在白名单内。
5. **证据**：PR 正文写设备、层次、操作步骤、截图或终端输出，以及判定通过的可见结果；没测到的写进「未执行的验证」。
