---
name: project-akb2-deployment-split
description: AKB2 本机职责仅限功能开发，所有知识库 ingest 链路部署在公司 mac mini
metadata: 
  node_type: memory
  type: project
  originSessionId: bc7f3561-b7c6-4e23-a9e9-2a3c4dccf55d
---

AKB2 项目**本机（个人 Mac）可以完整跑测试链路**，包括大规模测试，但**正式生产链路部署在公司 mac mini**。本机测试通过后，本机的测试链路配置删除即可。

**Why:** 用户明确：本机允许测试（含大规模），但生产环境统一在 mac mini，不留残留配置在本机。

**How to apply:**
- 本机可以做：源码开发、单元测试、dry-run、fixture 验证、E2E 测试（含大规模测试链路）、临时安装测试用 launchd plist
- 本机不要做：**长期保留**生产 launchd plist / cron / vault 写入配置——测试完成后删除
- 正式链路（定时触发、真实 vault 写入、长期 daemon）统一在 mac mini 部署
- 涉及"正式部署"时，明确告知用户"此步骤在 mac mini 执行"；涉及"本机测试"时，可直接执行并提示完成后清理
- 相关 [[project-akb2-llm-backend-switch]]
