# 许可与改动说明（AGPL-3.0）

- 上游仓库：`https://github.com/SeemSeam/claude_codex_bridge`（原 `bfly123/claude_code_bridge`，上游路径 `skills/ask/SKILL.md`）
- 对照上游提交：`63fd9a2`
- 许可证：GNU Affero General Public License v3.0（完整文本见同目录 [LICENSE](LICENSE)）
- 改动日期：2026-12-16
- 改动说明：在保留上游核心触发与委托模型的基础上，按个人工作台的多代理分工边界进行了中文改写与触发词收窄（限定仅用于显式 Claude CCB provider 委托，避免与 Orca Worker、原生子代理或普通问答冲突），并补充了 Codex 侧适配说明（`codex-skills/cc-ask/`）。本目录依据 AGPL-3.0 继续以相同许可公开。
