#!/usr/bin/env bash
# 检查 PR 正文是否逐段对上任务 issue（task-pr/v1，2026-10-26）。
# 用法：bash check-pr-body.sh --stage open|ready <正文文件 | owner/repo#PR号> <owner/repo#issue号> [--issue-file <issue 正文文件>]
# open：开 PR 前跑（结构、issue 行、SC 编号和 issue 一致）；ready：转 Ready 前跑（再查每条 SC 有状态和证据）。
# 通过：退出码 0，打印 ok。不通过：退出码 1，逐条打印原因。create-pr 和 KEEL pr_open / pr_ready 都要跑。
exec python3 "$(dirname "$0")/pr-body.py" check "$@"
