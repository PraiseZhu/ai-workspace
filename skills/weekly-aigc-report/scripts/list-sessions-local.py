#!/usr/bin/env python3
"""Read Cindy sessions from the local desktop DB (same window as helper list_sessions)."""
import argparse
import json
import os
import sqlite3
import sys
from datetime import datetime, timezone
from pathlib import Path

PAGE = 100
MAX_PAGES = 50


def parse_iso_ms(value):
    if not value:
        return None
    text = value.replace("Z", "+00:00")
    dt = datetime.fromisoformat(text)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return int(dt.timestamp() * 1000)


def iso(ms):
    return datetime.fromtimestamp(ms / 1000, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def find_db(explicit):
    if explicit:
        return Path(explicit)
    base = (
        Path(os.environ.get("APPDATA", str(Path.home() / "AppData" / "Roaming")))
        if sys.platform == "win32"
        else Path.home() / "Library/Application Support"
    )
    best, best_key = None, (-1.0, -1)
    for folder in ("CindyGlobal", "Cindy"):
        root = base / folder
        if not root.is_dir():
            continue
        for path in root.glob("cindy-*.db"):
            if ".bak." in path.name:
                continue
            st = path.stat()
            mtime = st.st_mtime
            wal = Path(f"{path}-wal")
            if wal.is_file():
                mtime = max(mtime, wal.stat().st_mtime)
            key = (mtime, st.st_size)
            if key > best_key:
                best, best_key = path, key
    return best


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--db")
    ap.add_argument("--from", dest="from_iso", required=True)
    ap.add_argument("--to", dest="to_iso", required=True)
    ap.add_argument("--out", required=True)
    args = ap.parse_args()

    db_path = find_db(args.db)
    if db_path is None or not db_path.is_file() or db_path.stat().st_size == 0:
        sys.stderr.write("fetch_failed no cindy db\n")
        return 2

    from_ms = parse_iso_ms(args.from_iso)
    to_ms = parse_iso_ms(args.to_iso)
    if from_ms is None or to_ms is None:
        sys.stderr.write("fetch_failed bad window\n")
        return 2

    try:
        con = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
        con.row_factory = sqlite3.Row
    except sqlite3.Error as exc:
        sys.stderr.write(f"fetch_failed db open: {exc}\n")
        return 2

    sessions = []
    pages = 0
    cursor_ms = -1
    cursor_id = ""
    has_more = True
    sql = """
        SELECT s.id, s.title, s.working_dir, s.source, s.created_at, s.updated_at,
               s.model, s.status, s.agent_kind, s.orca_role,
               (
                 SELECT COUNT(*) FROM messages m
                 WHERE m.session_id = s.id AND m.rewind_at IS NULL
               ) AS message_count
        FROM sessions s
        WHERE COALESCE(s.status, '') != 'deleted'
          AND s.created_at >= ? AND s.created_at < ?
          AND (s.created_at > ? OR (s.created_at = ? AND s.id > ?))
        ORDER BY s.created_at ASC, s.id ASC
        LIMIT ?
    """
    try:
        while has_more:
            pages += 1
            if pages > MAX_PAGES:
                sys.stderr.write("fetch_failed page_overflow\n")
                return 2
            rows = con.execute(
                sql, (from_ms, to_ms, cursor_ms, cursor_ms, cursor_id, PAGE + 1)
            ).fetchall()
            has_more = len(rows) > PAGE
            batch = rows[:PAGE]
            for row in batch:
                item = {
                    "id": row["id"],
                    "title": row["title"] or "",
                    "workingDir": row["working_dir"],
                    "source": row["source"],
                    "createdAt": iso(row["created_at"]),
                    "updatedAt": iso(row["updated_at"]),
                    "messageCount": int(row["message_count"] or 0),
                    "model": row["model"],
                    "status": row["status"],
                    "agentKind": row["agent_kind"],
                }
                if row["orca_role"]:
                    item["orcaRole"] = row["orca_role"]
                sessions.append(item)
            if batch:
                last = batch[-1]
                cursor_ms = last["created_at"]
                cursor_id = last["id"]
            else:
                has_more = False
    except sqlite3.Error as exc:
        sys.stderr.write(f"fetch_failed query: {exc}\n")
        return 2
    finally:
        con.close()

    body = {
        "query": {"from": args.from_iso, "to": args.to_iso},
        "pages": pages,
        "hasMore": False,
        "sessions": sessions,
        "query_coverage": {
            "requested_window": {"from": args.from_iso, "to": args.to_iso},
            "pages_fetched": pages,
            "total_raw": len(sessions),
            "hasMore": False,
        },
    }
    Path(args.out).write_text(json.dumps(body, ensure_ascii=False, indent=2) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
