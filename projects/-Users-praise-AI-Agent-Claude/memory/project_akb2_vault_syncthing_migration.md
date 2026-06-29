---
name: project_akb2_vault_syncthing_migration
description: AKB2 vault 两机路径不同（主力 /Users/praise/Obsidian、mac mini /Volumes/AKB2/Obsidian），共享文件死结 + 长期 env 覆盖方案
metadata:
  node_type: memory
  type: project
  originSessionId: f0e8ae8c-4aa1-438f-8709-221c24c1ea00
---

AKB2 知识库底座（vault）路径迁移状态：**两机 vault 物理路径不同，存在共享文件死结**。主力设计 Mac（vault 根 `/Users/praise/Obsidian`，syncthing folder path，无外置卷）；Mac mini（`/Volumes/AKB2` 是**磁盘挂载点**（无 .obsidian / Praise Space），实际 vault 根是 `/Volumes/AKB2/Obsidian`（有 .obsidian / sortspec.md / CLAUDE.md / Praise Space/AKB2.0））。syncthing 同步的是**同一份数据**，但两机**访问路径不同**——因此 `vault.toml`、claude-active skills 这类**同步共享文件**写死的绝对路径只能对一台机器对。

**Why:** 项目文件（`/Users/praise/AI-Agent`）走 syncthing 双向同步，但两机 vault 路径不同（主力 `/Users/praise/Obsidian` vs mac mini `/Volumes/AKB2/Obsidian`）。AKB2 工程不在主力机部署，链路/飞书群发只在 Mac mini 跑；主力机做设计 + 开发（跑 pytest）。

**How to apply（决策：以 mac mini 生产值为准，主力机 env 覆盖）:**
- **共享文件（vault.toml、claude-active skills）默认值用 `/Volumes/AKB2/Obsidian`（mac mini 生产值）**。`config/vault.toml` akb2_root = `/Volumes/AKB2/Obsidian/Praise Space/AKB2.0`（已回退到此，对 mac mini 正确；git M 是历史遗留——HEAD committed 值是更老的 iCloud `${HOME}/Library/Mobile Documents/iCloud~md~obsidian/...`，工作区 /Volumes/AKB2 从未提交，与本次无关）。
- **主力机代价**：vault.toml 指 /Volumes/AKB2（主力机无此卷）。跑 pytest 大多用 `tmp_path` fixture 不依赖真 vault（不受影响）；需真 vault 时设 `VAULT_ROOT=/Users/praise/Obsidian` env 覆盖。**deep-research skill 已于 2026-06-20 改为 env+自动检测**（优先 `$VAULT_ROOT` → 检测 `/Users/praise/Obsidian/Praise Space` 存在 → fallback `/Volumes/AKB2/Obsidian`），两机零配置成立、不再主力机写失败。入库命令 `scripts.main research` 已验证可用（2026-06-20）：**在旧 `archive/projects/Project AKB`**（其 `index/catalog.db` 是 akb-search MCP 读取的正式库），不在 AKB2 工程——当前 AKB2（`projects/Project AKB2`）是新架构，不含知识库本体、无 catalog.db、无入库命令。用系统 `python3`（非 `.venv`/`find-python311.sh`，那是 AKB2 的）。architecture-diagram skill 仍写死 `/Volumes/AKB2`，偶尔跑需本地手改/副本。
- `~/.codex/skills` 是 `/Users/praise/.codex/skills` **独立副本，不同步、内容版本也不同**；`~/.claude/skills` 是 symlink → `capabilities/source/skills/claude-active`（同步范围）。改 claude-active 一处会同步给 mac mini —— **改前务必确认目标路径对两机都成立**（曾因误判"两机同路径"把 vault.toml+2 skill 改成 /Users/praise/Obsidian，同步到 mac mini 会破坏，已回退成 /Volumes/AKB2）。
- `Praise Space/` 下 `AKB`（architecture-diagram 归档 `AKB/diagrams`，非笔误）与 `AKB2.0`（deep-research 归档 `AKB2.0/AI TRENDS/Video`）都是真目录。
- AKB2 部署拓扑：mac mini 跑 plist/bootstrap/链路/飞书（mac mini `~/Library/LaunchAgents/` 运行时 plist 不进同步，已独立指向 `/Volumes/AKB2/Obsidian`；`~/.config/akb2/github-briefing.env` 已改）。主力机 LaunchAgents 无 akb2 daemon。
- **长期方案（已确认项目方向，技术债）**：把共享仓库 `vault.toml` 改成 env 覆盖机制（优先读 `AKB2_ROOT`/`VAULT_ROOT` env，生产机 mac mini env 给 `/Volumes/AKB2/Obsidian/...`，主力机 env 给 `/Users/praise/Obsidian/...`），彻底解决两机路径不同的共享文件死结。当前 vault.toml 写死 /Volumes/AKB2 是过渡态。**deep-research skill 已于 2026-06-20 实施此方案的 vault 路径部分**（env 优先 + 路径存在性自动检测，两机零配置，已确认同步到 mac mini 不破坏）；vault.toml 与 architecture-diagram skill 仍未改。
- 历史路径变迁：iCloud（`~/Library/Mobile Documents/iCloud~md~obsidian/`，HEAD committed 值） → `/Volumes/AKB2/Obsidian`（mac mini 现状、工作区值） → `/Users/praise/Obsidian`（主力机现状，**仅主力机**）。

相关：[[project_akb2_loops_design]]
