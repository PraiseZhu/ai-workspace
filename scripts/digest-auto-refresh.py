#!/usr/bin/env python3
"""
digest-auto-refresh.py
LaunchAgent every 3h: mechanically refresh context-digest.md
Updates: date, index counts, known todos
"""

import json
import os
import re
import sys
from datetime import datetime
from pathlib import Path

HOME = Path.home()
WS = HOME / "AI-Agent/Claude"
HISTORY_DIR = HOME / ".claude/history"
DIGEST = HISTORY_DIR / "context-digest.md"
TRACKER = HISTORY_DIR / "harvest-tracker.json"
MEMORY_DIR = HOME / ".claude/projects/-Users-praise-AI-Agent-Claude/memory"
TODAY = datetime.now().strftime("%Y-%m-%d")


def count_files(directory: Path, pattern: str) -> int:
    if not directory.exists():
        return 0
    return len(list(directory.glob(pattern)))


def count_lessons(path: Path) -> int:
    if not path.exists():
        return 0
    return sum(1 for line in path.read_text(encoding="utf-8").splitlines() if line.startswith("## "))


def load_tracker(path: Path) -> dict:
    if not path.exists():
        return {}
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError):
        return {}


def main():
    if not DIGEST.exists():
        print("[digest-refresh] digest missing, skip")
        return

    content = DIGEST.read_text(encoding="utf-8")

    # --- 1. Update date ---
    content = re.sub(r"^> 上次更新：.*", f"> 上次更新：{TODAY}", content, flags=re.MULTILINE)

    # --- 2. Update index counts ---
    cp_count = count_files(WS / "history/checkpoints", "*.md")
    lesson_count = count_lessons(WS / "history/lessons.md")
    mem_count = sum(
        len(list((MEMORY_DIR / sub).glob("*.md")))
        for sub in ("priority", "workspace", "manual")
        if (MEMORY_DIR / sub).exists()
    ) if MEMORY_DIR.exists() else 0

    tracker = load_tracker(TRACKER)
    entries = tracker.get("entries", [])
    ht_total = len(entries)
    ht_created = sum(1 for e in entries if e.get("status") == "created")
    ht_archived = sum(1 for e in entries if e.get("status") == "archived")

    content = re.sub(r"\| checkpoints \| \d+ \|", f"| checkpoints | {cp_count} |", content)
    content = re.sub(r"\| lessons \| \d+ \|", f"| lessons | {lesson_count} |", content)
    content = re.sub(r"\| memory files \| \d+\+ \|", f"| memory files | {mem_count}+ |", content)
    content = re.sub(
        r"\| harvest-tracker entries \|.*",
        f"| harvest-tracker entries | {ht_total} | `history/harvest-tracker.json`（{ht_created} created, {ht_archived} archived）|",
        content,
    )

    # --- 3. Sync digest todos from todo files ---
    todos_dir = WS / "history/todos"
    if todos_dir.exists():
        # Find the latest todo file
        todo_files = sorted(todos_dir.glob("*.md"), reverse=True)
        if todo_files:
            todo_content = todo_files[0].read_text(encoding="utf-8")
            # Count statuses from todo file
            pending = len(re.findall(r"^- \[ \]", todo_content, re.MULTILINE))
            in_progress = len(re.findall(r"^- \[>\]", todo_content, re.MULTILINE))
            done = len(re.findall(r"^- \[x\]", todo_content, re.MULTILINE))
            cancelled = len(re.findall(r"^- \[~\]", todo_content, re.MULTILINE))

            # Update digest todos section with status summary from todo file
            # Replace individual [x] markers in digest if matching todo file
            for line in todo_content.splitlines():
                m = re.match(r"^- \[x\] (.+?)(?:\s*\{|$)", line)
                if m:
                    task_name = m.group(1).strip()
                    # Mark matching items in digest as done
                    content = re.sub(
                        rf"- \[ \] {re.escape(task_name)}",
                        f"- [x] {task_name}",
                        content,
                    )

    # --- Write ---
    DIGEST.write_text(content, encoding="utf-8")

    print(f"[digest-refresh] {TODAY} done | cp={cp_count} lessons={lesson_count} mem={mem_count} ht={ht_total}")


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        print(f"[digest-refresh] ERROR: {e}", file=sys.stderr)
        sys.exit(1)
