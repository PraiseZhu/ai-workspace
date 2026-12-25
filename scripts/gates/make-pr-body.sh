#!/usr/bin/env bash
# 从任务 issue 生成 PR 正文骨架（task-pr/v1，templates/pr-body.md，2026-10-26）。
# 用法：bash make-pr-body.sh <owner/repo#号> [--no-closes] [--repo-template <目标仓 PR 模板>] [--issue-file <issue 正文文件>] > pr-body.md
# SC 行照抄 issue，状态先填「待验证」；状态写法见生成正文内说明，补完后跑 check-pr-body.sh。
# issue 的 SC 改了：bash make-pr-body.sh <owner/repo#号> --refresh <现有正文> [--pr <owner/repo#PR号>] [--evidence <证据文件>] > 新正文（同步顺序与前置版本，原文或版本变化须复测）。
exec python3 "$(dirname "$0")/pr-body.py" make "$@"
