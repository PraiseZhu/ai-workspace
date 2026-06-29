# My Environment — 已安装工具清单

> 从 CLAUDE.md 外置，减少每会话注入量。
> 更新此文件时同步更新 capabilities/source/environment-reference.md。

在尝试任何替代方案之前，先检查下方已安装工具。禁止用 WebFetch/curl 访问需要认证的服务（Twitter/X、私有 API），改用已安装的 CLI 工具。

## MCP Servers（可用）

| Server | 类型 | 用途 |
|--------|------|------|
| akb-search | stdio | AKB 知识库只读搜索 |
| nova-gateway | — | Nova AI Gateway 日志与用量查询 |
| figma | — | Figma 设计读写、Code Connect |
| pencil | — | .pen 文件设计编辑器 |
| context7 | stdio | 库/框架实时文档查询 |

## MCP Servers（已配置，按需启用）

见 `~/.claude/mcp-configs/mcp-servers.json`，包含：jira、github、firecrawl、supabase、memory、omega-memory、sequential-thinking、vercel、railway、cloudflare-docs/workers/observability、clickhouse、exa-web-search、magic、filesystem、playwright、fal-ai、browserbase、browser-use、devfleet、token-optimizer、laraplugins、confluence、evalview。

## CLI 工具

| 工具 | 路径 | 用途 |
|------|------|------|
| claude | ~/.local/bin/claude | Claude Code CLI |
| node | /usr/local/bin/node | Node.js 运行时 |
| bun | ~/.bun/bin/bun | Bun 运行时 |
| npx | /usr/local/bin/npx | npm 包执行器 |
| uvx | ~/.local/bin/uvx | Python 包执行器 |
| python3 | pyenv shim | Python 3 |
| pip3 | pyenv shim | Python 包管理 |
| gh | /opt/homebrew/bin/gh | GitHub CLI |
| jq | /usr/bin/jq | JSON 处理 |
| ffmpeg | /opt/homebrew/bin/ffmpeg | 音视频处理 |
| yt-dlp | pyenv shim | 视频下载 |
| markitdown | pyenv shim | 文件转 Markdown |
| nlm | pyenv shim | NotebookLM CLI |
| twitter | ~/.local/bin/twitter | 抓 X/Twitter **文本**（已认证 @PraiseZhu00，免费）：`twitter tweet <id\|url>` 看推文+回复、`twitter article <id> -m` 取长文 markdown、`twitter user-posts <handle> -n N --json`、`twitter search <query>`。加 `-c` compact LLM 友好。抓 X 文本一律用它，不要 WebFetch/curl。（x-dl 只下视频，不取文本）|
| osxphotos | ~/.local/bin/osxphotos | macOS 照片管理 |
| playwright | pyenv shim | 浏览器自动化 |
| cargo/rustc | ~/.cargo/bin/ | Rust 工具链 |
| swift/xcrun | /usr/bin/ | Swift/Xcode 工具链 |
| gcc/g++/make | /usr/bin/ | C/C++ 编译 |
| curl | /usr/bin/curl | HTTP 请求 |
| ollama | macOS app（非 PATH） | 本地 LLM 推理 |

## 工作区 CLI 脚本（`<workspace>/bin/`）

| 脚本 | 用途 |
|------|------|
| x-dl | 下载 X/Twitter 视频 |
| swap-key | 轮换 API key |
| rtk | RTK token 节省统计 |
| batch-review.sh | 批量 plan review 带重试 |
| convert_for_wewrite.py | 微信公众号格式转换 |
| publish-wechat | 微信公众号发布 |

## Claude Code 插件

agent-browser、claude-hud、superpowers、swift-lsp、claude-code-setup、andrej-karpathy-skills、warp、codex

## 工具使用优先级

1. **已安装 CLI** → 直接用（x-dl、gh、nlm、osxphotos 等）
2. **已启用 MCP** → 用 MCP 工具（akb-search、figma、pencil、context7）
3. **可配置 MCP** → 需要时启用（playwright、github、exa 等）
4. **WebFetch/curl** → 仅用于公开无认证的 URL
5. **安装新工具** → 最后手段，先问用户