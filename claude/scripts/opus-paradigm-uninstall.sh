#!/usr/bin/env bash
# opus-paradigm-uninstall.sh — 定点回滚 opus 范式安装(不动 Haiku 等无关改动)
# 删 settings.json 里:UserPromptSubmit 块的 opus-paradigm.js entry + SessionStart 块的 opus-paradigm-start.js entry
# 可选删文件:opus-paradigm.md / opus-paradigm.js / opus-paradigm-start.js / .opus-paradigm-model / .opus-paradigm.log
# 用法:
#   ./opus-paradigm-uninstall.sh                # dry-run 预览将删的 entry
#   ./opus-paradigm-uninstall.sh --yes          # 执行(定点删 entry,保留其他改动,自动备份)
#   ./opus-paradigm-uninstall.sh --yes --purge  # 连范式/脚本/日志文件一起删
set -euo pipefail
SJSON="$HOME/.claude/settings.json"
TS=$(date +%s)
BAK="$HOME/.claude/settings.json.bak-uninstall-$TS"
YES=0; PURGE=0
for a in "$@"; do case "$a" in --yes) YES=1;; --purge) PURGE=1;; esac; done

python3 - "$SJSON" "$BAK" "$YES" "$PURGE" <<'PY'
import json, sys, shutil, os
sjson, bak, yes, purge = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4])
s = json.load(open(sjson))
removed = []
for block in ('UserPromptSubmit', 'SessionStart'):
    arr = s.get('hooks', {}).get(block, [])
    new = []
    for e in arr:
        cmds = [h.get('command', '') for h in e.get('hooks', [])]
        isopus = any('opus-paradigm' in c for c in cmds)
        if isopus:
            for c in cmds: removed.append((block, c))
        else:
            new.append(e)
    s['hooks'][block] = new
print("将删除的 entry:")
for b, c in removed: print(f"  [{b}] {c}")
if purge:
    print("将删文件:opus-paradigm.md / opus-paradigm.js / opus-paradigm-start.js / .opus-paradigm-model / .opus-paradigm.log")
if not yes:
    print("\n(dry-run;加 --yes 执行定点删除;加 --purge 连文件一起删)")
    sys.exit(0)
shutil.copy(sjson, bak); print(f"已备份 {bak}")
with open(sjson, 'w') as f:
    json.dump(s, f, indent=2, ensure_ascii=False); f.write('\n')
print("settings.json 已写回(定点删 opus entry,Haiku 等其他改动保留)")
if purge:
    base = os.path.expanduser('~/.claude')
    for f in ['prompts/opus-paradigm.md', 'scripts/hooks/opus-paradigm.js', 'scripts/hooks/opus-paradigm-start.js']:
        p = os.path.join(base, f)
        try: os.remove(p); print(f"  删 {p}")
        except FileNotFoundError: pass
    for f in ['.opus-paradigm-model', '.opus-paradigm.log']:
        p = os.path.join(base, f)
        try: os.remove(p)
        except FileNotFoundError: pass
print("done")
PY
