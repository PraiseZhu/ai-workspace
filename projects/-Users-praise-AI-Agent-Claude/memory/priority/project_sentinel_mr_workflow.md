---
name: project-sentinel-mr-workflow
description: Project Sentinel MR 审查工作流核心决策 — 3 skill 架构、审查维度、触发词
metadata:
  type: project
---

## 核心决策（2026-05-24）

用户从"直推 main"切换到分支工作流，需要 3 个 skill：

### 3 Skill 架构

| Skill | 触发词 | 做什么 | 状态 |
|-------|--------|--------|------|
| 创建 MR | 创建 MR、新功能、new feature | 从 main 拉 feature 分支 + GitLab 预创建 draft MR | 待建 |
| 提交代码 | 提交代码、commit（现有） | commit + Gate 4 轻量审查（grep 脚本） + push | 改造（加 Gate 4） |
| 提交 MR | 提交审查、提交 MR、submit MR | push + 8 维度深度审查（Claude agent）+ 发 GitLab 评论 | 待建 |

### 工作流

```
创建 MR（功能开始前）→ 提交代码（开发中，多次）→ 提交 MR（开发完成）→ 手动合并
```

两条路共存：
- 小改动：main 上直接"提交代码"，不走 MR
- 新功能：创建 MR → 开发 → 提交代码 → 提交 MR → 合并

### 审查维度

**Commit 级（Gate 4，bash 脚本 grep）**：debug prints / debugger / TODO / 空 catch / 空 except — 仅警告不阻断

**MR 级（Claude agent 推理，8 维度）**：
- D1 项目规范（对照 CLAUDE.md）
- D2 真实可用性
- D4 影响面分析（grep 调用方）
- D5 副作用/兼容性
- D6 错误处理
- D7 重复/抽象
- D8 日志规范
- D9 测试/验证

参考来源：xdt-maker review-mr 10 维度，去掉 D0（历史讨论，单人不需要）和 D3（跨平台，按需）

### 关键决策

- **不搭外部 bot 服务**：审查在当前 Claude 会话内执行
- **不自动合并**：审查后用户手动决定
- **不需要 GITLAB_TOKEN**：glab keyring 认证够用
- **MR 评论格式**：审查摘要表 + 问题清单（[必改]/[建议]四件套）+ 判定（APPROVED/REQUIRES_CHANGES）

**Why:** 用户单人开发多项目，直推 main 无审查环节，代码质量全靠自觉。分支工作流 + 自动审查给自己加一道关卡。

**How to apply:** 所有 Project* 项目通用。GitLab remote 已配好（git.xindong.com/zhuzan/project-*）。
