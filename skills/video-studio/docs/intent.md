# 逐条核对用户要求

在片子目录用相对路径指定证据。以下示例从 video-studio 目录运行，假设合成片子 demo 已有 board.txt。登记时保留原话、来源消息号与时间，省略 --at 时记录当前时间。

```sh
node scripts/vs.mjs intent add --film demo --id a --quote '片尾留白' --message m1 --at 2026-01-01T00:00:00Z
node scripts/vs.mjs intent answer --film demo --id a --status 已做 --evidence board.txt
node scripts/vs.mjs intent list --film demo --json
node scripts/vs.mjs intent check --film demo --gate g0
node scripts/vs.mjs intent answer --film demo --id a --status 用户改了 --quote '改成黑场' --message m2
node scripts/vs.mjs intent check --film demo --gate g3 --json
```

开拍 g0 和成片 g3 都复核每条最新答复。已做要有片内证据文件，登记答复时计算 SHA-256，两次检查都重新计算。用户改了、用户不要了都要提供用户本人的原话和消息号。新要求另用 add 登记。工具只核对记录完整性，原话和证据内容由 BUILD 对照。

清单为空、记录损坏、未答复、证据缺失或不符、偏离缺原话或消息号时 check 退出 2，通过退出 0。普通输出只列问题，--json 提供 items 和 issues。旧片先用 intent add 补登。

intent/ledger.jsonl 只追加。每行包含 type、id、at、prev（上一行的 SHA-256，首行为 null）及 hash（本行除 hash 外的 JSON 摘要）。add 记录 quote 和 message，answer 记录 status 和 evidence、sha256 或 quote、message。重复答复保留历史。哈希链能发现旧行被改，不能证明来源真实性或发现完整截尾。
