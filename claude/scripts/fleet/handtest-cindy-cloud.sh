#!/usr/bin/env bash
# 装配副本可能没有执行位，交给 Bash 读取。
exec bash "$(dirname -- "${BASH_SOURCE[0]}")/handtest-linux.sh" "$@"
