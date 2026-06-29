#!/usr/bin/env bash
# AKB Knowledge Prefetch
#
# Usage: akb-prefetch.sh '<keywords>'
#
# Searches AKB knowledge base and Toolbox for relevant context before coding.
# On completion, touches ~/.claude/.akb-gate-token to unlock the gate hook.
#
# Called by Claude before first source-code edit in a session.
# Also called by workflow W2.5 before P1 debate.

set -uo pipefail

AKB_PROJECT="$HOME/AI-Agent/Claude/archive/projects/Project AKB"
TOOLBOX_DIR="$HOME/Library/Mobile Documents/iCloud~md~obsidian/Documents/Praise Space/Toolbox"
WIKI_DIR="$HOME/Library/Mobile Documents/iCloud~md~obsidian/Documents/Praise Space/AKB/Wiki"
TOKEN_PATH="$HOME/.claude/.akb-gate-token"
RESULT_PATH="$HOME/.claude/cache/.akb-prefetch-result.md"

QUERY="${1:-}"

if [ -z "$QUERY" ]; then
  echo "Usage: akb-prefetch.sh '<keywords>'" >&2
  exit 1
fi

# Helper: filter out non-concept files (_prefixed, index.md)
filter_wiki() {
  grep -v '/_[^/]*\.md$' | grep -v '/index\.md$'
}

echo "=== AKB 知识预读 ==="
echo "关键词: $QUERY"
echo ""

# --- Step 1: Search AKB knowledge base ---
echo "--- AKB 知识库搜索 ---"
AKB_RESULT=""
if [ -f "$AKB_PROJECT/scripts/main.py" ]; then
  AKB_RESULT=$(cd "$AKB_PROJECT" && python3 scripts/main.py search "$QUERY" --limit 5 --output json 2>/dev/null || echo "[]")
  echo "$AKB_RESULT" | python3 -c "
import sys, json
try:
    items = json.load(sys.stdin)
    if not items:
        print('  (无匹配结果)')
    for i, item in enumerate(items[:5], 1):
        title = item.get('title', 'N/A')
        source = item.get('source', '')
        path = item.get('note_path', '')
        print(f'  {i}. [{source}] {title}')
        if path:
            print(f'     → {path}')
except:
    print('  (搜索失败)')
" 2>/dev/null
else
  echo "  (AKB 搜索脚本不存在，跳过)"
fi
echo ""

# --- Step 2: Search Wiki concept graph ---
echo "--- Wiki 概念图谱匹配 ---"
WIKI_MATCHES=""
if [ -d "$WIKI_DIR" ]; then
  # === 三级匹配 ===

  # Level 1: concept: 字段精确匹配（最高优先级）
  CONCEPT_HITS=""
  for f in "$WIKI_DIR"/*.md; do
    [ -f "$f" ] || continue
    basename "$f" | filter_wiki | grep -q . || continue
    concept=$(grep -m1 '^concept:' "$f" 2>/dev/null | sed 's/^concept: *//;s/"//g;s/^ *//;s/ *$//')
    if [ -n "$concept" ] && echo "$concept" | grep -iq "$QUERY" 2>/dev/null; then
      CONCEPT_HITS="${CONCEPT_HITS:+${CONCEPT_HITS}
}$f"
    fi
  done
  CONCEPT_HITS=$(echo "$CONCEPT_HITS" | grep -v '^$' | head -3)

  # Level 2: tags 匹配
  TAG_HITS=""
  for f in "$WIKI_DIR"/*.md; do
    [ -f "$f" ] || continue
    basename "$f" | filter_wiki | grep -q . || continue
    [ -n "$CONCEPT_HITS" ] && echo "$CONCEPT_HITS" | grep -qF "$f" && continue
    if sed -n '/^tags:/,/^[^ ]/p' "$f" 2>/dev/null | grep -iq "$QUERY" 2>/dev/null; then
      TAG_HITS="${TAG_HITS:+${TAG_HITS}
}$f"
    fi
  done
  TAG_HITS=$(echo "$TAG_HITS" | grep -v '^$' | head -3)

  # Level 3: 全文匹配（降权，排除 L1/L2）
  FULLTEXT_HITS=$(grep -ril "$QUERY" "$WIKI_DIR"/*.md 2>/dev/null | filter_wiki | while read -r f; do
    [ -n "$CONCEPT_HITS" ] && echo "$CONCEPT_HITS" | grep -qF "$f" && continue
    [ -n "$TAG_HITS" ] && echo "$TAG_HITS" | grep -qF "$f" && continue
    echo "$f"
  done | head -3)

  # 合并：concept → tag → fulltext
  WIKI_MATCHES=$(printf '%s\n%s\n%s\n' "$CONCEPT_HITS" "$TAG_HITS" "$FULLTEXT_HITS" | grep -v '^$' | head -5)

  # 标签关联扩展（从匹配文件的标签找更多相关文件）
  TAG_MATCHES=""
  if [ -n "$WIKI_MATCHES" ]; then
    SHARED_TAGS=$(echo "$WIKI_MATCHES" | while read -r f; do
      sed -n '/^tags:/,/^[^ ]/p' "$f" 2>/dev/null | grep '^  - ' | sed 's/^  - //'
    done | sort | uniq)

    if [ -n "$SHARED_TAGS" ]; then
      TAG_MATCHES=$(echo "$SHARED_TAGS" | while read -r tag; do
        grep -rl "  - $tag" "$WIKI_DIR"/*.md 2>/dev/null
      done | filter_wiki | sort | uniq -c | sort -rn | awk '{print $2}' | while read -r f; do
        echo "$WIKI_MATCHES" | grep -qF "$f" || echo "$f"
      done | head -3)
    fi
  fi

  # --- 显示函数 ---
  display_wiki_entry() {
    local f="$1"
    local name
    name=$(basename "$f" .md)
    local source_count
    source_count=$(grep -m1 'source_count:' "$f" 2>/dev/null | grep -o '[0-9]*' || echo "?")
    local confidence
    confidence=$(grep -m1 'confidence:' "$f" 2>/dev/null | awk '{print $2}' || echo "?")
    local tags
    tags=$(sed -n '/^tags:/,/^[^ ]/p' "$f" 2>/dev/null | grep '^  - ' | sed 's/^  - //' | tr '\n' ',' | sed 's/,$//')
    echo "  → $name (${source_count}篇 | confidence:${confidence})"
    echo "    路径: $f"
    [ -n "$tags" ] && echo "    标签: $tags"

    # Extract related concepts — Format A: - [[name]] (type): description
    sed -n '/^## 相关概念/,/^#/p' "$f" 2>/dev/null | while read -r line; do
      if echo "$line" | grep -q '\[\['; then
        concept=$(echo "$line" | grep -o '\[\[[^]]*\]\]' | head -1 | tr -d '[]')
        [ -z "$concept" ] && continue
        echo "$concept" | grep -q '202[0-9]-' && continue
        relation=$(echo "$line" | grep -o '([a-z_]*)' | head -1 | tr -d '()')
        if [ -n "$relation" ]; then
          echo "      ↳ [[${concept}]] (${relation})"
        else
          echo "      ↳ [[${concept}]]"
        fi
      fi
    done | head -5
  }

  if [ -n "$WIKI_MATCHES" ] || [ -n "$TAG_MATCHES" ]; then
    # 按匹配级别分组显示
    if [ -n "$CONCEPT_HITS" ]; then
      echo "[概念匹配]"
      echo "$CONCEPT_HITS" | while read -r f; do
        display_wiki_entry "$f"
      done
    fi

    if [ -n "$TAG_HITS" ]; then
      echo "[标签匹配]"
      echo "$TAG_HITS" | while read -r f; do
        display_wiki_entry "$f"
      done
    fi

    if [ -n "$FULLTEXT_HITS" ]; then
      echo "[全文匹配]"
      echo "$FULLTEXT_HITS" | while read -r f; do
        display_wiki_entry "$f"
      done
    fi

    # 标签关联扩展
    if [ -n "$TAG_MATCHES" ]; then
      echo ""
      echo "[标签关联]"
      echo "$TAG_MATCHES" | while read -r f; do
        name=$(basename "$f" .md)
        source_count=$(grep -m1 'source_count:' "$f" 2>/dev/null | grep -o '[0-9]*' || echo "?")
        tags=$(sed -n '/^tags:/,/^[^ ]/p' "$f" 2>/dev/null | grep '^  - ' | sed 's/^  - //' | tr '\n' ',' | sed 's/,$//')
        echo "  ↔ $name (${source_count}篇 | 共享标签: $tags)"
        echo "    路径: $f"
      done
    fi
  else
    echo "  (无匹配 Wiki 条目)"
  fi
else
  echo "  (Wiki 目录不存在)"
fi
echo ""

# --- Step 3: Search Toolbox ---
echo "--- Toolbox 工具库匹配 ---"
TOOLBOX_MATCHES=""
if [ -d "$TOOLBOX_DIR" ]; then
  TOOLBOX_MATCHES=$(grep -ril "$QUERY" "$TOOLBOX_DIR"/*.md 2>/dev/null | filter_wiki | head -5 || true)
  if [ -n "$TOOLBOX_MATCHES" ]; then
    echo "$TOOLBOX_MATCHES" | while read -r f; do
      basename "$f" .md | sed 's/^/  → /'
    done
  else
    echo "  (无匹配工具)"
  fi
else
  echo "  (Toolbox 目录不存在)"
fi
echo ""

# --- Step 4: Write result summary ---
cat > "$RESULT_PATH" <<RESULT_EOF
# AKB Prefetch Result
- Query: $QUERY
- Time: $(date -u +"%Y-%m-%dT%H:%M:%SZ")
- AKB hits: $(echo "$AKB_RESULT" | python3 -c "import sys,json; print(len(json.load(sys.stdin)))" 2>/dev/null || echo 0)
- Wiki hits: $([ -n "$WIKI_MATCHES" ] && echo "$WIKI_MATCHES" | wc -l | tr -d ' ' || echo 0)
- Toolbox hits: $([ -n "$TOOLBOX_MATCHES" ] && echo "$TOOLBOX_MATCHES" | wc -l | tr -d ' ' || echo 0)
RESULT_EOF

# --- Step 5: Touch gate token ---
touch "$TOKEN_PATH"
echo "=== 预读完成，门控已解锁 ==="
echo "Token: $TOKEN_PATH"
echo "详细结果: $RESULT_PATH"
echo ""
echo "提示: Claude 应 Read 上方匹配的笔记/Wiki/Toolbox 文件以获取完整知识。"
