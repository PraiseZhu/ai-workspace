#!/bin/bash
# SOD-7: 写入工作状态
echo "{\"status\":\"working\",\"timestamp\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\"}" > ~/.claude/state/workday-status.json
