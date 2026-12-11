# Skill 与跨机习惯配置真源规则

## 当前真源与同步机制

技能、全局规则与四端共享配置的真源、挂载与五机同步机制见 `rules-lib/distribution.md` 与 `global-rules/fleet-topology.md`；本机立即装配运行 `node ~/AI-Agent/Claude/projects/Project ClaudeHome/sync/apply-harness-live.mjs`。

## Agent 禁止行为

- ❌ 不要在 `~/AI-Agent/Claude/` 顶层新建 `skills/` 目录（不在 `.workspace-allowlist`，会被 `workspace-root-guard.js` 拦截）。
- ❌ 不要把技能或规则复制成多份孤立副本，不要直接往 `Project Skills` 或 `Project ClaudeHome` 的 `main` 分支裸推提交，也不要重新安装或启动 Syncthing。
