---
name: codex-review-infra-status-2026-06-23
description: "codex review 传输栈实际可用状态，纠正\"infra 不可用\"误记"
metadata: 
  node_type: memory
  type: project
  originSessionId: b648a1a9-c06e-4cd6-85e8-2f8a51dabfa2
---

本机 codex review 传输栈**可用**，非"不可用"。2026-06-23 核实事实：

- codex CLI v0.136.0 在 `/Users/praise/.local/bin/codex`，直接 `codex exec` 最小 prompt 秒回 exit 0，key 配好（OPENAI_API_KEY set，~/.codex/config.toml experimental_bearer_token 内联）
- codex-watch daemon 在线（com.praise.codex-watch，pid 49053，done=169）
- transport 脚本三处都在：`vendor/l3-transport/handoff/bin/`、live `${CLAUDE_PLUGIN_DATA}/gd-handoff/bin/`、旧 `~/.claude/handoff/bin/`
- `review-result-writer.sh` + `codex-send-wait` 可执行可跑

**纠正**：早期 observation 记"infra 不可用 / exit 1"是误判。实测 daemon log 里 `exit=124` 本次 **0 次实锤**，只有 3 次 `exit=1`（且 attempt 2 retry 兜住，最终 Completed）。偶发失败有 retry 机制，非 infra 不可用。

**真实 bug**（本轮定位，见 `vendor/l3-transport` B1/B2 修法）：
1. `review-result-writer.sh` 失败状态原本无 stdout 结构化终态行 → 调用方误判 transport_failed（B1 已修：加 `[REVIEW] STATUS: <status> reason=<reason>`）
2. `codex-watch` attempt 内 status mtime 不更新 → healthcheck WATCH_STUCK 误杀活跃长任务（B2 已修：attempt 内周期 touch `${base}.status`）

**调查纪律教训**：两轮误判"脚本不存在/infra 不可用"根因是没查 `vendor/l3-transport/handoff/bin/`。下次先查全三处部署点再下结论。

## 2026-06-26 第三次复发 + 活性判据（必读）

又一轮误判（"transport 死了，双审跑不了"）。实测：daemon PID 885 活着、`state/heartbeat` mtime 是当下、9 分钟前刚 `Completed` 真实任务（含 S944 discuss round-trip）。误判根因是两个假信号互相印证：

- `ps aux | grep codex-watch` 返回空 —— **假阴性**：ps 把命令行截断在 `…/codex-openai-codex/…`，没到 `codex-watch` 段，grep 自然不中。确认进程用 `ps -p <pid>` 或 `watcher-alive`，别信 grep 空结果。
- `tail codex-watch-launchd.log` 显示 Jun-16 `BASHPID: unbound variable` 崩溃 —— **粘性假信号**：那是旧二进制崩溃残留，launchd.log 冻在崩溃点；当前 34.2K 二进制已修（line 447 注释 + 用 `$$` 代替 `$BASHPID`，bash 3.2-safe）。**launchd.log 不是活性信号**，正常运行不写它。

**活性判据顺序（唯一可信，按此查，不看 launchd.log）**：
1. `<gd-handoff>/bin/watcher-alive` → `RUNNING/DEGRADED/STOPPED` exit 0/2/1（read-only 自检）
2. `state/heartbeat` mtime 是否接近当下（poll loop 每轮 touch）
3. `state/codex-watch.log` 近期有无 `Completed`

注：重审任务单个 6-7 分钟 + `max_parallel=2` 排队，客户端等 6 分钟没结果是**排队延迟，不是死**。slow ≠ dead。

**已落地（2026-06-26）**：钦定单一探针 `<gd-handoff>/bin/gd-codex-health`（live: `~/.claude/plugins/data/codex-openai-codex/gd-handoff/bin/gd-codex-health`），read-only 复用 `watch-state.sh`，一行输出 `CODEX_TRANSPORT: <state>` + verdict + heartbeat 年龄 + queue + 最近 Completed，exit 0/2/1。**排障只信它**，别再 ps grep / tail launchd.log。源在 `vendor/l3-transport/handoff/bin/`，经 `install-transport.sh` 部署。CLAUDE.md「codex 依赖链」段已写入「排障第一步」。stale launchd.log（Jun-16 BASHPID 残留）已清空。
