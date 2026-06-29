---
name: User Profile
description: 统一用户画像 — 角色、偏好、工作模式的集中管理
type: user
budget: 4000
originSessionId: 66500314-344d-4335-becf-29dc71937cce
---
# User Profile

## 角色与背景

- Claude Code 深度使用者，构建 ECC (Enhanced Claude Code) 增强体系
- 管理多个项目（AKB 知识库、Chaku、Doki、Rosetta、Dolores 等）
- 熟悉 AI agent 架构，关注 Hermes/MCP/A2A 等前沿模式
- 兼顾技术实现和产品管理，有 PM 视角

## 工作模式

- 复杂任务走 P1-P7 工作流（辩论→PRD→派发→审查→集成→交付）
- PRD 两阶段：概念版（≤2KB 人审）+ 落地版（函数级规格）
- 任务批准后全自主执行，安全底线内不弹确认

## 沟通风格

- **中文为主**，即使上下文被压缩成英文也必须中文输出
- 简洁直接，不需要冗余确认和过渡语
- 方案以**目标和效果驱动**，不以改动量小作为卖点
- 诚实汇报 — 失败就是失败，不美化不模糊
- 出问题最多 2 步诊断就上报，不兜圈子

## 技术栈

- macOS (64GB Apple Silicon)
- Python + TypeScript/JavaScript
- Ollama (70b 量化模型，64GB 跑无压力)
- iCloud 同步工作区（路径含空格，脚本必须双引号包裹）
- 工具偏好：CLI/SQL/直接文件操作优先，能不用 MCP 就不用

## 操作习惯

- "收" = 收件箱处理，"收工" 才是 EOD
- SOD/EOD 流程全自动，不弹确认
- SOD 待办每条标注项目名
- EOD 合并写入，目标 ≤4 次工具调用
- 后台任务不要 sleep+tail 被动监控，设好监控后做其他事
- Skill 触发词必须扫描，命中必须 invoke，不可凭主观跳过
- MCP 工具参数先读 inputSchema 再映射，不猜

## 知识管理

- AKB 知识库（Obsidian vault Documents/Praise Space/AKB/）
- 工具库 MD 在 Obsidian Toolbox/ 目录，跨项目全局参考
- DeepLearning.AI 课程转录：侧边栏 URL 发现 + 并行 WebFetch 批量抓取
- Memory 归档：>30 天非 feedback/project/user 类自动归档
