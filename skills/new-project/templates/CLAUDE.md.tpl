# {{Codename}}

> 创建日期：{{Date}}
> 技术栈：{{Tech}}

## 项目目标

{{Desc}}

## 技术栈

- **主语言**：{{Tech}}
- **框架/库**：（待补充）
- **运行环境**：（待补充）

## 目录约定

```
Project {{Codename}}/
├── CLAUDE.md           # 本文件 — 项目指引
├── VERSIONING.md       # 版本管理规范
├── README.md           # 用户向项目说明
├── .gitignore          # Git 忽略规则
├── src/                # 源代码
├── docs/               # 文档
├── tests/              # 测试
├── data/               # 数据文件（大数据用 Git LFS 或外置存储）
├── config/             # 配置（不含 .env）
└── history/            # ECC 会话数据（不入 git）
    ├── checkpoints/
    └── daily/
```

## 协作约定

- **AI 助手**：Claude Code（主），其他 provider 通过 `/ask` 调用
- **代码评审**：通过 `/review` 触发
- **测试覆盖**：参见 VERSIONING.md

## 代码规范

- 通用编码规范：`~/.claude/rules-lib/common/`（语言细则与教材：`~/AI-Agent/Claude/reference/code-style/`）
- 全局规范：`~/.claude/rules/common/`
- 项目特定 invariants：本节后续追加

## 敏感数据保护

**绝不入 git 的内容**：
- `.env`、`*.key`、`*.pem`、`credentials/`、`*.token.json`、`.auth.json`
- 任何含 API key / OAuth token / 密码的文件
- 用户个人信息（PII）

`.gitignore` 已配置基础排除。新增敏感文件类型时同步更新。

## 测试与守卫

（按项目实际填写）

- 运行测试：`（待定）`
- Lint：`（待定）`
- 类型检查：`（待定）`

## 版本管理

详见 `VERSIONING.md`。

**核心约定**：
- 提交触发：手动喊「提交代码」/「commit」→ 当前项目本地提交（不 push）；批量提交所有项目用 `~/.claude/scripts/commit-all-projects.sh`（先 dry-run）
- 分支策略：`main` 为主分支
- Push 策略：日常本地优先，push 到远端是独立决策；首次建仓例外由 init 脚本自动 push（见 VERSIONING.md §6）

---

## 项目特定记录

（在此追加项目的具体决策、踩坑、TODO）
