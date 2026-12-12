---
paths:
  - /Users/praise/AI-Agent/Claude/projects/**
---

# 代码审查标准

> 分级与批准标准见 `global-rules/CLAUDE.md`「统一审查分级与修复范围」。

## 目的

代码审查确保代码合并前的质量、安全性和可维护性。此规则定义何时以及如何进行代码审查。

## 何时审查

**强制审查触发条件：**

- 功能 PR、提交到共享分支之前、合并 pull request 之前（项目门禁要求时）
- 更改安全敏感代码时（认证、支付、用户数据）
- 进行架构更改时，或用户明确要求审查

普通局部实现按项目真实检查完成即可，不因「写过代码」就启动代理审查。

**审查前要求：**

在请求审查之前，确保：

- 所有自动化检查（CI/CD）已通过
- 合并冲突已解决
- 分支已与目标分支同步

## 安全审查触发条件

**使用 security-reviewer 当实际存在安全风险，或用户/项目门禁明确要求时。** 下列是风险线索，不是「出现该文件类型或 API 调用就必须停下换代理」：

- 认证、授权、会话、权限判定的新增或改动
- 支付或金融代码
- 加密、密钥处理
- 未净化的用户输入进入查询、路径、渲染或外部请求

普通读文件、既有内部 API 调用、常规 CRUD 不因此升级为 security-reviewer。项目安全扫描/CI 仍必须跑。

## 代理使用

代理用途以各 agent 文件 description 为准；选型见 `rules/agent-dispatch.md` 与 `rules-lib/agent-dispatch-detail.md`。

## 与其他规则的集成

此规则与以下规则配合（均在 `~/.claude/rules-lib/common/`，本目录只有本文件）：

- [security.md](../../rules-lib/common/security.md) - 安全问题响应
- [git-workflow.md](../../rules-lib/common/git-workflow.md) - 提交标准
- [agents.md](../../rules-lib/common/agents.md) - 代理委托
