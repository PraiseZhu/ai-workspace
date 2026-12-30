#!/usr/bin/env bash
# new-project-init.sh — 原子创建新项目
# 用法: new-project-init.sh --codename <name> --tech <python|node|go|rust|generic> --desc <desc>
# 失败回滚: 任意步骤失败 → rm -rf 项目 + 还原 registry.json

set -uo pipefail

# === 参数解析 ===
CODENAME=""
TECH="generic"
DESC=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --codename) CODENAME="$2"; shift 2 ;;
    --tech) TECH="$2"; shift 2 ;;
    --desc) DESC="$2"; shift 2 ;;
    --update) shift ;;
    *) echo "❌ 未知参数: $1" >&2; exit 1 ;;
  esac
done

if [[ -z "$CODENAME" ]]; then
  echo "❌ 缺少 --codename 参数" >&2
  exit 1
fi

# Codename 校验：单字或两字 Title Case，禁止特殊字符
if ! [[ "$CODENAME" =~ ^[A-Z][a-zA-Z0-9]{0,15}([\ ][A-Z][a-zA-Z0-9]{0,15})?$ ]]; then
  echo "❌ Codename 格式错误：必须 Title Case，1-2 个单词，无特殊字符。当前: '$CODENAME'" >&2
  exit 1
fi

case "$TECH" in
  python|node|go|rust|generic) ;;
  *) echo "❌ Tech 必须是 python/node/go/rust/generic，当前: '$TECH'" >&2; exit 1 ;;
esac

# === 路径定义 ===
WORKSPACE="$HOME/AI-Agent/Claude"
PROJECTS_ROOT="${WORKSPACE}/projects"
PROJECT_DIR="${PROJECTS_ROOT}/Project ${CODENAME}"
TEMPLATE_DIR="$HOME/.claude/skills/new-project/templates"
REGISTRY="$HOME/.claude/history/registry.json"
DATE="$(date +%Y-%m-%d)"

# === 前置检查 ===
if [[ ! -d "$WORKSPACE" ]]; then
  echo "❌ AI-Agent/Claude 工作区不存在: $WORKSPACE" >&2
  exit 1
fi
mkdir -p "$PROJECTS_ROOT" || { echo "❌ projects 目录不可创建: $PROJECTS_ROOT" >&2; exit 1; }

if [[ -d "$PROJECT_DIR" ]]; then
  echo "❌ 项目已存在: $PROJECT_DIR" >&2
  exit 1
fi

if [[ ! -f "$TEMPLATE_DIR/CLAUDE.md.tpl" ]]; then
  echo "❌ 模板缺失: $TEMPLATE_DIR/CLAUDE.md.tpl" >&2
  exit 1
fi

if [[ ! -f "$TEMPLATE_DIR/gitignore/${TECH}.gitignore" ]]; then
  echo "❌ Gitignore 模板缺失: $TEMPLATE_DIR/gitignore/${TECH}.gitignore" >&2
  exit 1
fi

if ! command -v jq >/dev/null 2>&1; then
  echo "❌ jq 未安装" >&2
  exit 1
fi

if ! command -v git >/dev/null 2>&1; then
  echo "❌ git 未安装" >&2
  exit 1
fi

# === 备份 registry 用于回滚 ===
REGISTRY_BAK=""
if [[ -f "$REGISTRY" ]]; then
  REGISTRY_BAK="$(mktemp)"
  cp "$REGISTRY" "$REGISTRY_BAK"
fi

# === 回滚函数 ===
rollback() {
  local err="$1"
  echo "" >&2
  echo "❌ 失败: $err" >&2
  echo "🔄 回滚..." >&2
  if [[ "${GITHUB_REPO_CREATED:-0}" == "1" && -n "${GITHUB_REPO_FULL:-}" ]]; then
    if command -v gh >/dev/null 2>&1 && gh repo delete "$GITHUB_REPO_FULL" --yes 2>/dev/null; then
      echo "  - 删除已建远端 repo $GITHUB_REPO_FULL" >&2
    else
      echo "  - ⚠️  远端 repo $GITHUB_REPO_FULL 删除失败，请手动清理" >&2
    fi
  fi
  if [[ -d "$PROJECT_DIR" ]]; then
    rm -rf "$PROJECT_DIR"
    echo "  - 删除 $PROJECT_DIR" >&2
  fi
  if [[ -n "$REGISTRY_BAK" && -f "$REGISTRY_BAK" ]]; then
    cp "$REGISTRY_BAK" "$REGISTRY"
    rm -f "$REGISTRY_BAK"
    echo "  - 还原 registry.json" >&2
  fi
  exit 1
}

trap 'rollback "脚本被中断"' INT TERM

# === 步骤 1：创建目录结构 ===
echo "📁 创建项目目录..."
mkdir -p "$PROJECT_DIR"/{src,docs,tests,data,config,history/checkpoints,history/daily} \
  || rollback "mkdir 失败"

# === 步骤 2：拷贝 .gitignore ===
echo "📄 安装 .gitignore (${TECH} 模板)..."
cp "$TEMPLATE_DIR/gitignore/${TECH}.gitignore" "$PROJECT_DIR/.gitignore" \
  || rollback "拷贝 .gitignore 失败"

# === 步骤 3：生成 CLAUDE.md ===
echo "📝 生成 CLAUDE.md..."
sed \
  -e "s|{{Codename}}|${CODENAME}|g" \
  -e "s|{{Tech}}|${TECH}|g" \
  -e "s|{{Desc}}|${DESC}|g" \
  -e "s|{{Date}}|${DATE}|g" \
  "$TEMPLATE_DIR/CLAUDE.md.tpl" > "$PROJECT_DIR/CLAUDE.md" \
  || rollback "生成 CLAUDE.md 失败"

# === 步骤 4：生成 VERSIONING.md ===
echo "📝 生成 VERSIONING.md..."
sed \
  -e "s|{{Codename}}|${CODENAME}|g" \
  -e "s|{{Tech}}|${TECH}|g" \
  -e "s|{{Desc}}|${DESC}|g" \
  -e "s|{{Date}}|${DATE}|g" \
  "$TEMPLATE_DIR/VERSIONING.md.tpl" > "$PROJECT_DIR/VERSIONING.md" \
  || rollback "生成 VERSIONING.md 失败"

# === 步骤 5：placeholder README ===
cat > "$PROJECT_DIR/README.md" <<EOF
# Project ${CODENAME}

${DESC}

详细约定见 [CLAUDE.md](./CLAUDE.md)，版本管理见 [VERSIONING.md](./VERSIONING.md)。
EOF

# === 步骤 6：history/ 占位 ===
touch "$PROJECT_DIR/history/checkpoints/.gitkeep"
touch "$PROJECT_DIR/history/daily/.gitkeep"

# === 步骤 7：git init + 初始 commit ===
echo "🔧 初始化 git..."
cd "$PROJECT_DIR" || rollback "cd 失败"

git init -b main -q 2>/dev/null || git init -q || rollback "git init 失败"
git branch -m main 2>/dev/null || true

# 校验 git toplevel 是项目自身（防止沿用上层错误 repo）
ACTUAL_TL=$(realpath "$(git rev-parse --show-toplevel)" 2>/dev/null)
EXPECTED_TL=$(realpath "$PROJECT_DIR" 2>/dev/null)
[[ "$ACTUAL_TL" == "$EXPECTED_TL" ]] || rollback "git init 后 toplevel 错位: $ACTUAL_TL"

# 装 pre-commit hook（通用防护：大文件 + .icloud + secret）
HOOK_SRC="$HOME/.claude/scripts/pre-commit-generic.sh"
if [[ -f "$HOOK_SRC" ]]; then
  cp "$HOOK_SRC" "$PROJECT_DIR/.git/hooks/pre-commit" \
    && chmod +x "$PROJECT_DIR/.git/hooks/pre-commit" \
    && echo "🛡  pre-commit hook 已装"
fi

# 只 add 元数据文件（避免初始 commit 太大；history/ 由 .gitignore 控制）
git add .gitignore CLAUDE.md VERSIONING.md README.md \
  || rollback "git add 失败"

# 设置临时 author（避免依赖全局 git config）
GIT_AUTHOR_NAME="${GIT_AUTHOR_NAME:-PraiseZhu}" \
GIT_AUTHOR_EMAIL="${GIT_AUTHOR_EMAIL:-290989140+PraiseZhu@users.noreply.github.com}" \
GIT_COMMITTER_NAME="${GIT_COMMITTER_NAME:-PraiseZhu}" \
GIT_COMMITTER_EMAIL="${GIT_COMMITTER_EMAIL:-290989140+PraiseZhu@users.noreply.github.com}" \
git commit -q -m "chore: initialize project ${CODENAME}" \
  || rollback "git commit 失败"

# === 步骤 8：创建 GitHub 仓库 + 配置 remote（软失败：不阻断项目创建） ===
REPO_SLUG="project-$(echo "$CODENAME" | tr '[:upper:]' '[:lower:]' | tr ' ' '-')"
GITHUB_OWNER="${NEW_PROJECT_GITHUB_OWNER:-PraiseZhu}"
if command -v gh >/dev/null 2>&1; then
  echo "🌐 创建 GitHub 仓库: ${GITHUB_OWNER}/${REPO_SLUG}..."
  GH_ERR="$(mktemp)"
  if gh repo create "${GITHUB_OWNER}/${REPO_SLUG}" --private --description "${DESC:-Project ${CODENAME}}" 2>"$GH_ERR"; then
    GITHUB_REPO_CREATED=1
    GITHUB_REPO_FULL="${GITHUB_OWNER}/${REPO_SLUG}"
    if ! gh repo edit "$GITHUB_REPO_FULL" --delete-branch-on-merge; then
      echo "❌ 无法开启合并后自动删除分支: $GITHUB_REPO_FULL" >&2
      rm -f "$GH_ERR"
      exit 1
    fi
    git remote add origin "https://github.com/${GITHUB_OWNER}/${REPO_SLUG}.git" 2>/dev/null || true
    # 确保 git 用 gh token 认证（幂等），并禁止交互提示卡住
    gh auth setup-git --hostname github.com 2>/dev/null || true
    if GIT_TERMINAL_PROMPT=0 git push -u origin main 2>&1; then
      echo "✅ GitHub 仓库已创建并推送: https://github.com/${GITHUB_OWNER}/${REPO_SLUG}"
    else
      echo "⚠️  GitHub 仓库已创建但推送失败，请手动 git push（或跑 gh auth setup-git 修复认证）" >&2
    fi
  else
    echo "⚠️  GitHub 仓库创建失败，跳过远程建仓（本地项目不受影响）：" >&2
    sed 's/^/    /' "$GH_ERR" >&2
  fi
  rm -f "$GH_ERR"
else
  echo "ℹ️  gh 未安装，跳过 GitHub 仓库创建（本地项目已就绪，可稍后手动添加 remote）"
fi

# === 步骤 9：注册到 registry.json ===
echo "📋 注册到 registry.json..."
SLUG="$(echo "$PROJECT_DIR" | sed 's|^/||;s|/|-|g;s|~|-|g;s|[^a-zA-Z0-9-]||g')"

mkdir -p "$(dirname "$REGISTRY")" || rollback "创建 registry 目录失败: $(dirname "$REGISTRY")"

# jq 写入：先去重再追加（处理 --update 模式 + 错误重跑）
TMP_REG="$(mktemp)"
if [[ -f "$REGISTRY" ]]; then
  jq \
    --arg name "Project ${CODENAME}" \
    --arg slug "$SLUG" \
    --arg path "$PROJECT_DIR" \
    --arg tech "$TECH" \
    --arg date "$DATE" \
    '
    .projects = (
      (.projects | map(select(.name != $name)))
      + [{
          name: $name,
          slug: $slug,
          path: $path,
          tech: $tech,
          last_active: $date,
          recent_topics: [],
          open_issues: [],
          has_git: true,
          has_checkpoints: false,
          cc_only: true
        }]
    ) | .last_updated = $date
    ' "$REGISTRY" > "$TMP_REG" \
    || rollback "jq 写 registry 失败"
  mv "$TMP_REG" "$REGISTRY" || rollback "替换 registry 失败"
else
  # registry 不存在则创建
  jq -n \
    --arg name "Project ${CODENAME}" \
    --arg slug "$SLUG" \
    --arg path "$PROJECT_DIR" \
    --arg tech "$TECH" \
    --arg date "$DATE" \
    '{
      last_updated: $date,
      projects: [{
        name: $name, slug: $slug, path: $path, tech: $tech,
        last_active: $date, recent_topics: [], open_issues: [],
        has_git: true, has_checkpoints: false, cc_only: true
      }]
    }' > "$REGISTRY" || rollback "创建 registry 失败"
fi

# === 完成 ===
rm -f "$REGISTRY_BAK"
trap - INT TERM

cat <<EOF

✅ Project ${CODENAME} 创建完成

路径: ${PROJECT_DIR}
技术栈: ${TECH}
描述: ${DESC}

已完成:
  ✓ 目录结构 (src/ docs/ tests/ data/ config/ history/)
  ✓ .gitignore (${TECH} 模板)
  ✓ CLAUDE.md
  ✓ VERSIONING.md
  ✓ README.md
  ✓ git 初始化 + 初始 commit
  ✓ 注册到 registry.json

下一步:
  cd "${PROJECT_DIR}"
  # 开发完成后喊 "提交代码" 触发批量 commit
EOF
