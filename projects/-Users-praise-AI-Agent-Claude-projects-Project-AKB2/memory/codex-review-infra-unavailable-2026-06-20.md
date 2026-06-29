---
name: codex-review-infra-unavailable-2026-06-20
description: Codex cross-review (review-result-writer.sh codex-send-wait) fails on this machine — exit 1 dispatch (2026-06-20) / exit 4 codex-exec timeout (2026-06-23); canonical review infra still down
metadata: 
  node_type: memory
  type: project
  originSessionId: eaa05b88-a975-484d-b62a-e34c5736e587
---

2026-06-20: `review-result-writer.sh --review-kind code` fails at `codex-send-wait exit 1`（空 error log，codex CLI 0.136.0 在位但派发失败）。两次重试一致，非瞬时。

**影响**：执行合约要求的 canonical code review（Codex cross-review）无法在本机跑通。approved-plan 收尾时「代码审查移交」只能填 DEGRADED，用测试+断言+SC 门替代。

**How to apply**：approved-plan 完成时若 review-result-writer 报 codex-send-wait exit 1，不视为代码质量问题；在 执行完成 模板记 DEGRADED + 说明 review infra 不可用 + 列替代证据（测试数、断言绑定行为、SC 验收、forbidden 边界）。重试 1 次确认非瞬时即可。相关 [[akb2-content-quality-loop-plan]]。

**2026-06-23 更新（plan review 实测，根因细化）**：跑 `gd-codex-bridge-review.py run-bridge --kind plan --live-transport` 送 AKB2 master-plan 给 codex，结果 `codex-send-wait exit 4` / `WATCH_REVIEW_FAILED: codex exec timeout (exit=124)`，attempt=2 两次都超时。关键：codex **实际启动了**（Codex v0.136.0、model `codex/gpt-5.5`、provider tapsvc、reasoning effort **xhigh**、sandbox read-only），不是派发失败——是 codex exec 在 xhigh reasoning + 较大 plan 下**跑不完、超过 codex-watch per-job 超时**。所以 transport 能连、codex 能起，但 review 跑不完。**纠正**：不能凭 `pgrep` 看到 codex 进程在跑就判 transport 可用——只有真送（run-bridge --live-transport）才是 ground truth。结论不变：canonical codex review 本机仍跑不通，dual review 无法 APPROVED（closure_ineligible），降级用 Claude self-review + 测试 + SC 门替代。可能解法（未验证）：writer `--send-timeout` 加大 / 降 codex reasoning effort，但改 codex-watch daemon 被 GD 合约禁止。

**2026-06-26 复验（仍挂，同一故障模式）**：对包 A master-plan 跑 `run-bridge --kind plan --live-transport --writer-timeout-sec 300`，6 分钟无任何 result 产出（review/ 空），`codex exec --sandbox read-only` 进程（PID 14943）启动后挂住不回。codex-watch launchctl 显示 PID 885 在跑但 **自 2026-06-15 无 heartbeat 文件**（healthcheck 日志反复 `UNHEALTHY: no heartbeat — kickstarting`），即 daemon 进程在、watcher 死。bridge `self-test` PASS 只证明解析/合并逻辑，不证明 live round-trip。**结论再确认：本机 codex transport 不可用，/gd review plan 必 fail-closed，不得伪造 dual review APPROVED。** 省时提示：下次别再花 6 分钟 live 探，先看本条 + `ls ~/.claude/handoff/state/ | grep heartbeat`（无 heartbeat 即仍挂）。
