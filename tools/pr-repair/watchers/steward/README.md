# PR 总管

沿用 [vigil 的总管程序](https://github.com/PraiseZhu/vigil/tree/4be54263a810f3314e7836b07d656dff52509eb0/watchers/steward)。程序根目录为工作台的 `tools/pr-repair`。策略由外部 `STEWARD_PROFILE` 指定，状态与订单留在原配置解析出的同一个外部目录。程序版本按部署目录的 VERSION 核对工作台提交。合入不切换生产任务。

## 切换和回退

1. 先只读对照发现结果及自然产生的 local-review 的创建应用、提交和结论。没有样本或策略不一致时保留原入口。模拟巡检跳过检查创建，不能证明写入能力。
2. 获得切换授权后先停旧调度，等运行中的调用结束。逐条核对未确认订单、历史重试、未知投递和外部命令。不能确认是否已执行的订单先查原会话，禁止重发。核实新旧配置指向同一状态目录、同一应用和仓库范围后才启用单一写入方。
3. 旧指令的相对命令仍从程序根执行，保留原订单号和结果参数。旧目录不可用时切到新程序根运行 `node watchers/steward/bin/steward-ack.mjs --order <原编号> --result <核实的结果>`，按原指令补参数。不要重做业务动作。
4. 回退先停新调度，核对停机时在途调用、未知投递、超时和新增回执。未核清前保持停写。保留增量，旧程序指向同一外部状态目录，核实旧版不会重发后再单独恢复。不要用切换前的快照覆盖现状。

## 只读核对

在工作台的 `tools/pr-repair` 下使用 Node 24 和 Python 3。将 STEWARD_PROFILE 指向外部原配置，保留 authors、repos、policies 和 GitHub App 安装映射。仅将明确退役的完整仓库名加入 retiredRepos，不支持通配符。

- `node watchers/steward/deploy.mjs "$STAGED_ROOT" "$TOOL_SHA"` 将独立暂存根下 VERSION、watchers/steward/bin、策略和现存订单与原回执逐一核对。输出 pending 供人工逐项核对，不能据此自动切换。
- `node watchers/steward/bin/steward.mjs scan` 只读发现和事实。检查 discoveryErrors 中的 timeout、permission 和 other。
- 生产脚本仍从 watchers/steward/bin/steward-script.py 启动。last-scan.json 的 reviewErrors 记录检查失败，unresolved 区分投递未知、等待回执和回执超时。切换前未标记的指令也按未知核对。超时只沿用原通知范围，不再重发原业务动作。
