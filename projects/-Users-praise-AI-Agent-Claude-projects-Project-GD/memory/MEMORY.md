# Memory Index

- [codex review infra 状态](codex-review-infra-status-2026-06-23.md) — 传输栈可用非不可用；活性判据=watcher-alive/heartbeat/codex-watch.log（不看 launchd.log）；ps grep 假阴性 + launchd.log 粘性假信号是误判源（已 3 次复发）
