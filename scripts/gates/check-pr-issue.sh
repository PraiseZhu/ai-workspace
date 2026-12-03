#!/usr/bin/env bash
# 开 PR 前检查关联 issue（任务 issue 范式第 1、3 条，2026-10-26）。
# 用法：bash check-pr-issue.sh <owner/repo#号> [--file <issue 正文文件>]
# --file：issue 正文从本地文件读，不调 gh，也不查开关状态（离线检查、模板示例和测试用，2026-11-29）。
# 通过：退出码 0，打印 ok。不通过：退出码 1，打印原因。create-pr 和 KEEL pr_open 前都要跑。
# 检查：格式 owner/repo#号；issue 存在且开着；正文有子 issue 模板的五个标题；验收标准有 SC<n> 编号项；
# 「范围」段每个 - 开头的行都有反引号括起来的路径（2026-11-18 复盘：写「同目录的样式文件」这类描述，验收时脚本认不出，判越界）。
set -uo pipefail

ISSUE="${1:-}"
ISSUE_FILE=""
if [ "${2:-}" = "--file" ]; then
  ISSUE_FILE="${3:-}"
  [ -n "$ISSUE_FILE" ] && [ -r "$ISSUE_FILE" ] || { echo "❌ --file 后面要跟读得到的 issue 正文文件（当前：'$ISSUE_FILE'）" >&2; exit 1; }
elif [ -n "${2:-}" ]; then
  echo "❌ 不认识的参数：$2（用法：check-pr-issue.sh <owner/repo#号> [--file <issue 正文文件>]）" >&2; exit 1
fi
[[ "$ISSUE" =~ ^([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)#([0-9]+)$ ]] || { echo "❌ 必须给出本 PR 对应的 issue，格式 owner/repo#号（当前：'$ISSUE'）。还没有就先按 task-issue-child.md 建 issue" >&2; exit 1; }
ISSUE_REPO="${BASH_REMATCH[1]}"; ISSUE_NUM="${BASH_REMATCH[2]}"

if [ -n "$ISSUE_FILE" ]; then
  ISSUE_BODY="$(cat "$ISSUE_FILE")"
else
  ISSUE_JSON="$(gh issue view "$ISSUE_NUM" -R "$ISSUE_REPO" --json state,body 2>/dev/null)" || { echo "❌ 读不到 issue $ISSUE（不存在或无权限）" >&2; exit 1; }
  ISSUE_STATE="$(jq -r .state <<<"$ISSUE_JSON")"
  [ "$ISSUE_STATE" = OPEN ] || { echo "❌ issue $ISSUE 不是打开状态（当前：$ISSUE_STATE）" >&2; exit 1; }
  ISSUE_BODY="$(jq -r .body <<<"$ISSUE_JSON")"
fi

for h in '## 目标' '## 范围' '## 不做' '## 依赖' '## 验收标准'; do
  grep -q "^$h" <<<"$ISSUE_BODY" || { echo "❌ issue $ISSUE 没按 task-issue-child.md 写：缺「$h」段，先补齐再开 PR" >&2; exit 1; }
done
grep -qE '^\s*[-*]\s*(\[[ xX]\])?\s*(\*\*)?SC[0-9]+\b' <<<"$ISSUE_BODY" || { echo "❌ issue $ISSUE 的验收标准没有 SC<n> 编号项，先补齐再开 PR" >&2; exit 1; }

# 「范围」段：每个 - 列表项都要有 `路径`；编号行（1.）写不进 diff 的改动，不查。
SCOPE_BAD="$(awk '/^## 范围/{f=1;next} /^## /{f=0} f && /^[[:space:]]*[-*][[:space:]]/ && !/`[^`]+`/' <<<"$ISSUE_BODY")"
if [ -n "$SCOPE_BAD" ]; then
  echo "❌ issue $ISSUE 的「范围」有列表项没写反引号路径（验收脚本只认 \`路径\` 或 glob）：" >&2
  printf '%s\n' "$SCOPE_BAD" | head -5 >&2
  exit 1
fi

echo "ok: $ISSUE${ISSUE_FILE:+（本地文件，未查开关状态）}"
