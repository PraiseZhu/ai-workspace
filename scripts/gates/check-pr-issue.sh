#!/usr/bin/env bash
# 开 PR 前检查关联 issue（任务 issue 范式第 1、3 条，2026-10-26）。
# 用法：bash check-pr-issue.sh <owner/repo#号> [--file <issue 正文文件>] [--build-owner <目标仓>]
# --file：issue 正文从本地文件读，不调 gh，也不查开关状态（离线检查、模板示例和测试用，2026-11-29）。
# 通过：退出码 0，打印 ok。不通过：退出码 1，打印原因。create-pr 开 PR 前要跑。
# 检查：格式 owner/repo#号；issue 存在且开着；正文有子 issue 模板的五个标题；验收标准有 SC<n> 编号项；
# 「范围」段每个 - 开头的行都有反引号括起来的路径（2026-11-18 复盘：写「同目录的样式文件」这类描述，验收时脚本认不出，判越界）；
# 「目标」或「范围」提到存档、同步、删除、迁移、写锁时，要有「## 绝不能发生的事」段（2026-12-12）。
set -uo pipefail

_CHECK_PR_ISSUE_PATH="${BASH_SOURCE[0]}"
while [ -L "$_CHECK_PR_ISSUE_PATH" ]; do
  _CHECK_PR_ISSUE_TARGET="$(readlink "$_CHECK_PR_ISSUE_PATH")"
  case "$_CHECK_PR_ISSUE_TARGET" in
    /*) _CHECK_PR_ISSUE_PATH="$_CHECK_PR_ISSUE_TARGET" ;;
    *) _CHECK_PR_ISSUE_PATH="$(dirname "$_CHECK_PR_ISSUE_PATH")/$_CHECK_PR_ISSUE_TARGET" ;;
  esac
done
_CHECK_PR_ISSUE_DIR="$(CDPATH='' cd -- "$(dirname "$_CHECK_PR_ISSUE_PATH")" && pwd -P)"
# shellcheck source=lib/gh-app.sh
. "$_CHECK_PR_ISSUE_DIR/lib/gh-app.sh"

ISSUE="${1:-}"
ISSUE_FILE=""
OWNER_REPO=""
if [ "$#" -gt 0 ]; then shift; fi
while [ "$#" -gt 0 ]; do
  [ -n "${2:-}" ] || { echo "缺少参数值：$1" >&2; exit 1; }
  case "$1" in
    --file) [ -z "$ISSUE_FILE" ] && [ -r "$2" ] || { echo "--file 后面要跟读得到的 issue 正文文件" >&2; exit 1; }
            ISSUE_FILE="$2" ;;
    --build-owner) [ -z "$OWNER_REPO" ] && [[ "$2" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || exit 1
                   OWNER_REPO="$2" ;;
    *) echo "不认识的参数：$1" >&2; exit 1 ;;
  esac
  shift 2
done
[[ "$ISSUE" =~ ^([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)#([0-9]+)$ ]] || { echo "❌ 必须给出本 PR 对应的 issue，格式 owner/repo#号（当前：'$ISSUE'）。还没有就先按 task-issue-child.md 建 issue" >&2; exit 1; }
ISSUE_REPO="${BASH_REMATCH[1]}"; ISSUE_NUM="${BASH_REMATCH[2]}"

if [ -n "$ISSUE_FILE" ]; then
  ISSUE_BODY="$(cat "$ISSUE_FILE")" || exit 1
  # 仅离线夹具允许注入，线上只能用 GitHub 的创建时间。
  CREATED_AT="${CHECK_PR_ISSUE_CREATED_AT:-}"
else
  ISSUE_JSON="$(gh_app_run --quiet-stderr issue view "$ISSUE_NUM" -R "$ISSUE_REPO" --json state,body,createdAt)" || { echo "❌ 读不到 issue ${ISSUE}（不存在或无权限）" >&2; exit 1; }
  CREATED_AT="$(jq -er '.createdAt // "unknown"' <<<"$ISSUE_JSON")" || { echo "❌ 读不到 issue 创建时间" >&2; exit 1; }
  ISSUE_STATE="$(jq -r .state <<<"$ISSUE_JSON")"
  [ "$ISSUE_STATE" = OPEN ] || { echo "❌ issue $ISSUE 不是打开状态（当前：${ISSUE_STATE}）" >&2; exit 1; }
  ISSUE_BODY="$(jq -r .body <<<"$ISSUE_JSON")"
fi

for h in '## 目标' '## 范围' '## 不做' '## 依赖' '## 验收标准'; do
  grep -q "^$h" <<<"$ISSUE_BODY" || { echo "❌ issue $ISSUE 没按 task-issue-child.md 写：缺「${h}」段，先补齐再开 PR" >&2; exit 1; }
done
grep -qE '^\s*[-*]\s*(\[[ xX]\])?\s*(\*\*)?SC[0-9]+\b' <<<"$ISSUE_BODY" || { echo "❌ issue $ISSUE 的验收标准没有 SC<n> 编号项，先补齐再开 PR" >&2; exit 1; }

if [ -n "$CREATED_AT" ] || [ -z "$ISSUE_FILE" ]; then
  python3 "$_CHECK_PR_ISSUE_DIR/pr-body.py" check-issue-layers "$CREATED_AT" <<<"$ISSUE_BODY" || exit 1
fi

# 「范围」段：每个 - 列表项都要有 `路径`；编号行（1.）写不进 diff 的改动，不查。
SCOPE_BAD="$(awk '/^## 范围/{f=1;next} /^## /{f=0} f && /^[[:space:]]*[-*][[:space:]]/ && !/`[^`]+`/' <<<"$ISSUE_BODY")"
if [ -n "$SCOPE_BAD" ]; then
  echo "❌ issue $ISSUE 的「范围」有列表项没写反引号路径（验收脚本只认 \`路径\` 或 glob）：" >&2
  printf '%s\n' "$SCOPE_BAD" | head -5 >&2
  exit 1
fi

# 改存档、同步、删除、迁移的 issue 要写「绝不能发生的事」（PraiseZhu/ai-workspace#176）：
# 「目标」或「范围」段出现这些词时，必须有「## 绝不能发生的事」段，且至少 1 个填了内容的 - 条目。
RISKY_WORDS='存档|同步|删除|迁移|写锁|persist|sync|delete|migrat'
GOAL_SCOPE="$(awk '/^## (目标|范围)/{f=1;next} /^## /{f=0} f' <<<"$ISSUE_BODY")"
RISKY_HIT="$(grep -oiE "$RISKY_WORDS" <<<"$GOAL_SCOPE" | head -1)"
if [ -n "$RISKY_HIT" ]; then
  INVARIANTS="$(awk '/^## 绝不能发生的事/{f=1;next} /^## /{f=0} f && /^[[:space:]]*-[[:space:]]+[^[:space:]<]/' <<<"$ISSUE_BODY")"
  if [ -z "$INVARIANTS" ]; then
    {
      echo "❌ issue $ISSUE 的「目标」或「范围」提到「${RISKY_HIT}」，要有「## 绝不能发生的事」段，且至少 1 个 - 条目，例："
      echo "## 绝不能发生的事"
      echo ""
      echo "- 读取失败时，绝不能把画布当成空的存回去"
    } >&2
    exit 1
  fi
fi

python3 "$_CHECK_PR_ISSUE_DIR/pr-body.py" check-deps "$ISSUE" <<<"$ISSUE_BODY" || exit 1

if [ -n "$OWNER_REPO" ]; then
  node "$_CHECK_PR_ISSUE_DIR/build-owner.mjs" "$ISSUE" "$OWNER_REPO" || exit 1
fi
echo "ok: $ISSUE${ISSUE_FILE:+（本地文件，未查开关状态）}"
