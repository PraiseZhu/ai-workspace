# Project Versioning（全局版本管理规范）

> 适用范围：`/Users/praise/AI-Agent/Claude/projects/Project */` 下所有独立项目
> 项目级实例：仓内已有的 `VERSIONING.md` 是本规范的实例化。项目明确不设 VERSIONING.md 时，以该仓约定为准，不批量补文件。
> 关联入口：`new-project`（创建）、仓内本地提交流程、`commit-all-projects.sh`（明确的批量提交）、`commit-github`（明确要求 GitHub 提交推送）。不调用不存在的 `commit-projects` Skill。

## 1. 核心原则

| 原则 | 说明 |
|------|------|
| **手动触发** | 所有 commit 由用户主动触发，无 hook 自动 commit |
| **本地优先** | 默认只 commit 不 push。明确的 GitHub 提交推送请求按 `commit-github` 当次授权执行 |
| **三道闸** | 文件名排除 + 内容 secret 扫描 + 文件量阈值 |
| **同步目录单设备** | 任一时刻只能在一台设备做 git 操作 |

## 2. 项目必备文件

每个 `Project*/` 默认包含：

- `.git/`（git 已初始化）
- `.gitignore`（含敏感数据 + ECC + macOS + IDE 排除）
- `CLAUDE.md`（项目指引）
- `VERSIONING.md`（本规范的实例化；**仓内明确不设者除外**，例如 Mivo Canvas-Plugin 版本随 Cindy 插件包走）
- `README.md`（用户向项目说明）

新项目通过 `new-project` skill 自动配齐。现有项目不要为满足本总则批量补 VERSIONING.md；仓内另有版本/发布约定时服从仓内约定。

## 3. 提交流程

### 触发

本规范**默认本地提交**：用户喊 `提交代码` / `提交项目` / `commit` / `git commit` 时，只处理当前或明确点名的仓库。先核对 git 根、改动范围和仓内规范，执行三道闸及项目明确要求的确认；同一动作已有有效授权且没有范围变化时不重复索要开始授权。不因普通提交扫描其他项目，不默认 push。目标仓不能唯一确定时才询问目标。

只有明确要求 `提交所有项目`，才进入下面的批量流程。该入口使用现存脚本，不 invoke `commit-projects` Skill。

明确要求 GitHub 提交并推送（`提交代码 github` / `commit github` / `提交 github`）时，按 `commit-github` **当次任务授权**执行（当前项目 commit + push 到已配置的 github origin）。三道闸仍执行；dry-run 暴露范围扩大或闸门跳过时停下。不把默认「只本地提交」用来对已覆盖的 GitHub 请求再问一遍。底层 `commit-project.sh` / `git-safe-commit.sh` 本身不改。

### 行为（明确的批量提交）

1. 用 `~/.claude/scripts/commit-all-projects.sh --dry-run` 扫描 `Claude/projects/Project */`
2. 输出 dry-run 预览（项目名 + 改动数 + 大小），明确实际提交范围
3. 保留预览后的用户确认（可输 message）；范围变化时重新确认变化部分
4. 确认后按脚本现有参数执行，由脚本逐仓调用 `~/.claude/scripts/lib/git-safe-commit.sh`，不 push
5. 输出汇总

### safe-commit 三道闸

每个项目 commit 前依次：

1. **文件名排除**：跳过 `.env*` / `*.key` / `credentials*` / `*secret*` / `*.token.json` / `.auth.json`
2. **内容 secret 扫描**：grep 高熵模式（OpenAI sk- / GitHub ghp_/AKIA / RSA private key / JWT / 通用 api_key 模式）— 命中即整个项目跳过
3. **文件量阈值**：>500 文件 → 跳过 + 警告"请人工审 .gitignore"

复用现有 secret 模式来源：
- `~/.claude/scripts/hooks/governance-capture.js`
- `~/.claude/scripts/hooks/pre-bash-commit-quality.js`

## 4. .gitignore 必含项

| 类别 | 模式 |
|------|------|
| 敏感数据 | `.env*`、`*.key`、`*.pem`、`credentials/`、`*.token.json`、`.auth.json` |
| ECC 会话 | `history/checkpoints/`、`history/daily/`、`.claude/` |
| macOS / iCloud | `.DS_Store`、`*.icloud`、`*.swp` |
| IDE | `.idea/`、`.vscode/` |
| 语言特定 | python: `venv/` `__pycache__/`；node: `node_modules/`；go: `vendor/`；rust: `target/` |

## 5. Commit Message 规范

格式：`<type>: <一句话>`

类型：`feat` / `fix` / `refactor` / `docs` / `test` / `chore` / `perf` / `ci`

批量提交默认：
- 用户输入消息 → 用之
- 用户只输 y → `chore: 手动提交 YYYY-MM-DD HH:MM`

## 6. 分支策略

- **main** 为主分支
- 功能开发：`feat/<name>` 短分支
- 紧急修复：`hotfix/<name>`

## 7. Push 策略

| 行为 | 是否自动 |
|------|---------|
| commit | ❌ 不自动（用户触发 skill）|
| push | ❌ 默认永不自动。例外：用户当次明确走 `commit-github` 时，按该 skill 当次授权 push；范围不扩大，三道闸仍执行 |
| GitHub remote 配置 | ❌ 用户手动 |

**Push 是独立决策**：未点名 GitHub 提交推送时，是否上 GitHub 由用户单独决定。点名 `commit-github` 触发词即构成该次 push 授权，不把默认「永不自动」用来再问一遍。

## 8. 不可提交红线

入 git 必须立即 reset + 强清：

| 类别 | 示例 |
|------|------|
| API key | OpenAI sk-、Anthropic、GitHub PAT、AWS、通用 api_key |
| OAuth | Bearer token、JWT |
| 凭证文件 | credentials.json、auth.json、*.token.json |
| 私钥 | id_rsa、*.key、*.pem |
| 大文件 | >50MB（用 Git LFS 或 `.nosync` 后缀外置）|
| PII | 用户个人信息 |

`safe-commit` 第 1-2 道闸自动拦截大部分情况。

## 9. iCloud 同步规则

⚠️ **多设备同时改 .git → 索引损坏 + 不可逆冲突**。

强制规则：
- 任一时刻**只在一台设备**做 git 操作
- 切换设备前 `git status` 确认干净 + iCloud 完成同步（菜单栏无云朵箭头）
- 检测 `.git/index.lock` 残留 → 上一设备未释放，删除即可
- 大数据目录加 `.nosync` 后缀（iCloud 不同步），同步加进 `.gitignore`

## 10. 与 EOD/SOD 的关系

`workday-eod` 和 `workday-sod` 已删除，也不会自动 commit 任何项目。

- EOD-1（Git 状态检查）保留：仅检查当前 workspace 的 git 状态，不批量遍历 Project*/
- 不存在 EOD/SOD 兜底自动提交机制（已显式从设计中删除）

如果 EOD 时项目还有 dirty，是预期行为 — 等用户喊"提交代码"。

## 11. 紧急回滚指引

| 场景 | 操作 |
|------|------|
| 上次 commit 不该提 | `git reset --soft HEAD~1` |
| 含敏感信息已 commit（未 push）| `git reset --hard HEAD~1`（确保没别处引用）|
| 含敏感信息已 push | **立刻作废 token** → `git filter-repo` 清史 → 强 push |
| 误删 commit | `git reflog` → `git reset --hard <hash>` |
| 主分支被破坏 | iCloud 时光机回滚整个 `.git` |

## 12. 管控的命令清单

| 命令 / Skill | 作用 | 自动化级别 |
|------|------|-----------|
| `/projects` | 列项目 | 只读 |
| `/prp-commit` | 单项目 smart commit（自然语言选文件）| 用户触发 |
| `commit-all-projects.sh` | 批量 commit 所有 Project*/ | 明确要求「提交所有项目」（先 dry-run）|
| `new-project` skill | 创建新项目 | 用户触发（"新建项目"）|

## 13. 现有项目同步状态

参见 `~/.claude/history/registry.json`。同步阶段（2026-04-18）：
- A 组（合规）：Doki — 仅补 VERSIONING.md
- B 组（缺件）：AKB / Chaku / Dolores — 缺啥补啥
- C 组（裸）：Agentic / CleanCC / Isla — 走完整 init
