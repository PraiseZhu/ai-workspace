---
name: AKB 视频管线账号统一到 default
description: video_researcher 默认 profile 从 alt 翻为 default，与 notebooklm-py 对齐，根治"5天找不到 notebook"bug
type: project
originSessionId: f2b717dd-3535-444b-ba94-6033763a4adc
---
2026-04-21 修复：AKB `video_researcher` 默认 NLM profile `alt` (praisetodesign@gmail.com) → `default` (zhuzan@xd.com)，与 `notebooklm-py` CLI 单账号对齐。

**Why**: 两个 CLI 在不同 Google 账号 → notebooklm-py 永远看不到 nlm alt 创建的 notebook，5 天连续报 `RPC GET_NOTEBOOK failed`，13 个视频积压。`_sync_auth` 写 storage_state 因 Playwright persistent context 覆盖而失效。

**How to apply**:
- 所有 NLM 管线（video + reddit_digest）默认走 `default` profile
- alt profile 留作配额 fallback（quota exhausted 时切过去）
- 验证工具：`python3 -m scripts.toolbox.check_nlm_account_alignment` — 重合率 >= 50% = 对齐
- `_sync_auth` 调用已从 video_researcher.py:228 + reddit_digest.py:459 删除（同账号下无意义）；函数定义保留供未来跨账号场景
- 改账号前必跑对齐工具，避免重蹈覆辙
