---
name: cindy-pr-preflight
description: Cindy(makecindy/cindy，旧名 cindy-moved)仓 PR 推送前两段式预检：复刻 client-ci verify-checks/Linux 单测 + 对抗 review 按 Greptile 口径预扫。唯一触发词：cindy 预检（其他不触发），仅 cindy 仓/worktree 生效；裸"预检"不触发。
---

# cindy-pr-preflight — Cindy PR 推送前预检

目标：把云端返工消灭在本地。云端返工只有两个来源，本 skill 分别对应：

| 云端门禁 | 本地对应 | 谁执行 |
|---|---|---|
| `client-ci` 的 verify-checks + Linux 单测 | `preflight.sh`（同命令同顺序；只有 device-link 冒烟本地不跑，Windows 分片本机复现不了） | 脚本，确定性 |
| `Greptile Review`（AI 审查，Confidence ≥4/5） | 对抗性 review 子代理，按 Greptile 实测扣分口径预扫 | 子代理 |

CodeQL 无需本地对应（实测从不拦人）；Codex bot 不阻断。

## Phase 1 — 跑脚本（verify 等价物）

```bash
bash ~/AI-Agent/Claude/capabilities/source/skills/claude-active/cindy-pr-preflight/preflight.sh        # 默认全量
bash ~/AI-Agent/Claude/capabilities/source/skills/claude-active/cindy-pr-preflight/preflight.sh --fast # 开发中快检（跳过 test:unit）
```

默认全量，push 前必须通过。仅当比上次全量通过的 head 只多一次普通 `origin/main` 合并，且 `git diff origin/main...HEAD | git patch-id --stable` 的结果与上次记录的 patch-id 相同，才只跑快检 `preflight.sh --fast`。全量以该 head 的 PR CI 为准，在 PR 正文「怎么验证的」写明两次 patch-id 和上次全量通过的 head。

全量通过时保存 `git rev-parse HEAD` 和上面命令输出的第一列。推送前更新 `origin/main`，用 `git show -s --format=%P HEAD` 核对恰有两个父提交，依次为上次全量通过的 head 和当前 `git rev-parse origin/main`。用 `git show --remerge-diff HEAD` 核对合并时有无手工改动。新增我方提交、解决冲突改了我方文件、补丁变化、命令失败、结果为空或无法核实，均跑全量。

脚本自理：仓库识别、worktree 的 submodule 补齐、每次按 pnpm-lock.yaml 对齐依赖（本地 node_modules 过期会缺包报假失败）、按 diff 判断是否需要 db:validate + migration-replay、run-all 汇总。**有 FAIL 就地修复后重跑，全绿才进 Phase 2。**

## Phase 2 — 对抗性 review（Greptile 预扫）

脚本全绿后，派一个独立 subagent（Agent tool，code-reviewer 或 general-purpose）审查本次 PR 的完整 diff（`git diff origin/main...HEAD`）。子代理 prompt 必须包含以下审查口径（Greptile 实测扣分点，2026-07 PR#525 两轮验证）：

1. **三类高危边界（Greptile 零容忍，逐文件核对）**：
   - 启动时序竞态：初始化顺序依赖、bootstrap 与异步恢复（auth/存储读取）之间的窗口期；
   - 异步未决窗口的错误帧：任何"先按默认/透传渲染、异步结果回来再切"的 UI 路径——必须结构性消除（pending 态不渲染 / 同步线索前置），注释解释无效；
   - 异常边界态：localStorage/AsyncStorage 被清空、进程重启、首次启动、凭证过期——每个新状态机都要问"这四种情况下走哪条分支"。
2. **AGENTS.md 硬规**：i18n 四语言同步、颜色走 token 禁 hex pair、IPC 错误 throwIpcError、媒体走 cindy-media 总仓、main 侧业务逻辑带测试、migration append-only、凭证不入仓、常驻动画 compositor-only。
3. **PR Description 门禁**：功能 PR 必须含远程连接/手机版适配结论（缺 = P1）；"怎么验证的"如实填写。

子代理产出 P0/P1/P2 清单。**P0/P1/P2 修完并重跑 Phase 1 相关步骤后才允许 push**；P3 记录不阻断。

## Phase 3 — push 与收尾

- 按待推送的 HEAD 复核 Phase 1。默认全量，push 前必须通过。仅当比上次全量通过的 head 只多一次普通 `origin/main` 合并，且 `git diff origin/main...HEAD | git patch-id --stable` 的结果与上次记录的 patch-id 相同，才只跑快检 `preflight.sh --fast`。全量以该 head 的 PR CI 为准，在 PR 正文「怎么验证的」写明两次 patch-id 和上次全量通过的 head。
- 所选检查必须全绿，Phase 2 无未修 P0/P1/P2。修复产生新提交后重新跑全量。
- 攒 commit 一起推（云端 `cancel-in-progress` 会作废在跑的 verify）。
- push 后若 Greptile 仍 fail：读其 summary 的 "Prompt To Fix All" 逐条消掉——不改代码 re-run 基本同分。

## 边界

- 仅在 cindy-moved 仓（含 `.xdt-worktrees/*`）使用；脚本对非 cindy 仓 exit 2。
- 本 skill 不替代 AGENTS.md 的 push 确认规则：push 到远端仍需用户明确确认（feature 分支在用户已授权的任务链内除外）。
- 触发词只有「cindy 预检」；裸"预检"与"PR 预检"等变体均不触发本 skill。
