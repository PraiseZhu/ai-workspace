# 格式门提醒

由 Cindy 脚本入口 `bin/mivo-author-nudge-script.py` 调用同目录的 Node 检查器、通信协议和主分支巡检的只读模块。程序目录与外部数据目录分开。设置绝对路径 `MIVO_WATCHER_HOME`，在其 `config/profile.json` 配置 ghLogin、authorNudgeRepo、authorNudgeSenderSession 和 authorNudgeBuildSession。成员映射只放外部的 `config/author-nudge-map.json`（权限 0600）。

- authorNudgeSenderSession 只接收静默的发群请求，由原伙伴以自己的身份按指定群和成员发送。会话确认接单只能证明请求送到了伙伴，群内结果须另核。
- authorNudgeBuildSession 只接收缺少映射的报告。两个会话必须不同。补齐映射后正常检查，不把报告计入群提醒次数。

只处理当前版本仍被格式审查挡住的非草稿，排除本人和机器人。首次接单后满两小时仍受阻才追加一次。

切换和回退都先停原写入方，保留同一外部目录及最新的 `state/author-nudge.json`（或显式指定的 MIVO_AUTHOR_NUDGE_STATE_FILE），不要恢复旧快照。先核对在途请求、失败与未知结果，确认没有未决投递后再恢复唯一写入方。不得用真实群发验证。

状态文件旁的 `.dispatch` 保存每次请求的结果，必须和状态文件一起保留。明确拒绝（failed）可重试，未知（unknown）及已接单但进度写入未确认（accepted）均暂停该请求，其他请求继续。停写后按请求键核实原会话及群回执，已接单的补齐原进度，确认未投递的才将对应记录标为 failed。异常退出遗留的 `.lock` 目录须在确认进程已停后解除。旧版只认主状态文件，回退前须核清旁路记录并把当前提交的最新次数和首次接单时间保留在主文件中。
