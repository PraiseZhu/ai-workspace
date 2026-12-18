#!/usr/bin/env python3
"""dispatch-run.py — 看板派单定时任务入口（Cindy script 模式，不调用模型）。

写法参照存量扫描任务（<task-id:stock-scan>）与 approve-exec/reconcile-tick.py：
1. 走 cindy-script/1 DuplexClient，按已授能力读取 Opus 订阅池额度（授予 usage.read 时）并校验 sessions.dispatch；
2. 调用同目录 dispatch.mjs 计算候选、阀门状态、待派消息（toDispatch）与待补格式列表（needs_format）；
3. 逐条经 sessions.dispatch 叫醒 BUILD 主会话（默认 <session-id:build>，见本机配置），
   每条投递成功后立刻原子写入 24 小时防重发状态文件（dispatched / needs_format 分开记录），失败不落盘以留待下轮重试。

环境变量：
  BUILD_ACCEPT_TARGET_SESSION_ID  BUILD 主会话 ID（默认 <session-id:build>，见本机配置）
  BUILD_ACCEPT_STATE_DIR          状态目录（默认 ~/.claude/state/build-accept）
  BUILD_ACCEPT_OPUS_DEVICE_ID     Opus 订阅池设备 ID（默认 <device-id:google-cloud>，见本机配置）
"""
from __future__ import annotations

import fcntl
import json
import math
import os
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

SCRIPTS_DIR = Path(__file__).resolve().parent
APPROVE_EXEC_LIB = SCRIPTS_DIR.parents[1] / "approve-exec" / "scripts" / "lib"
sys.path.insert(0, str(APPROVE_EXEC_LIB))

def _load_local_values() -> dict:
    p = os.environ.get("AI_WORKSPACE_LOCAL_VALUES") or str(Path.home() / ".config" / "ai-workspace" / "local-values.json")
    try:
        data = json.loads(Path(p).read_text(encoding="utf-8"))
        if isinstance(data, dict):
            return data
    except (OSError, json.JSONDecodeError):
        pass
    return {}
_LOCAL_VALUES = _load_local_values()
_LOCAL_DEVICES = _LOCAL_VALUES.get("device_ids") or {}
DEFAULT_BUILD_SESSION_ID = str((_LOCAL_VALUES.get("session_ids") or {}).get("build") or "").strip()
DEFAULT_OPUS_DEVICE_ID = str(_LOCAL_DEVICES.get("google-cloud") or _LOCAL_DEVICES.get("google_cloud") or "").strip()
DEDUPE_WINDOW_SEC = 24 * 3600
STATE_FILE_NAME = "dispatch-state.json"
LOCK_FILE_NAME = "dispatch.lock"


class DispatchRunError(RuntimeError):
    pass


def state_dir() -> Path:
    return Path(os.environ.get("BUILD_ACCEPT_STATE_DIR") or Path.home() / ".claude" / "state" / "build-accept")


def acquire_run_lock() -> Any | None:
    """对状态目录下的 dispatch.lock 加非阻塞排他锁；拿不到返回 None。拿到的文件对象须保持打开到进程退出。"""
    sdir = state_dir()
    sdir.mkdir(parents=True, exist_ok=True)
    fh = open(sdir / LOCK_FILE_NAME, "a")
    try:
        fcntl.flock(fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        fh.close()
        return None
    return fh


def build_env() -> dict[str, str]:
    env = os.environ.copy()
    extra = "/opt/homebrew/bin:/usr/local/bin"
    current = env.get("PATH", "")
    env["PATH"] = f"{extra}:{current}" if current else extra
    return env


def read_granted_capabilities(client: Any) -> set[str]:
    """查询宿主已授能力；RPC 失败或格式非法一律抛错（fail-closed，不静默降级）。"""
    caps = client.call("host.capabilities", {})
    if not isinstance(caps, dict) or not isinstance(caps.get("granted"), list):
        raise DispatchRunError("host.capabilities 返回格式非法（缺少 granted 数组）")
    return {str(c) for c in caps["granted"]}


def fetch_opus_quota_snapshot(client: Any, granted: set[str], device_id: str) -> dict[str, Any] | None:
    if "usage.read" not in granted:
        return None
    if not str(device_id or "").strip():
        return {"ok": False, "error": "未配置 device_ids.google-cloud / device_ids.google_cloud（或 BUILD_ACCEPT_OPUS_DEVICE_ID）"}
    try:
        resp = client.call(
            "usage.get_subscription_usage",
            {"providerId": "anthropic", "device": device_id},
            timeout=120,
        )
        if not isinstance(resp, dict):
            return {"ok": False, "error": "usage.get_subscription_usage 返回非对象"}
        if resp.get("ok") is False:
            return {"ok": False, "error": str(resp.get("message") or resp.get("errorCode") or "usage_unavailable")}
        return {"ok": True, "accounts": resp.get("accounts", [])}
    except Exception as exc:
        return {"ok": False, "error": str(exc)}


def run_dispatch_script(
    *,
    dry_run: bool = False,
    opus_quota: dict[str, Any] | None = None,
    state_dir_path: Path | None = None,
    runner: Any = subprocess.run,
) -> dict[str, Any]:
    cmd = ["node", str(SCRIPTS_DIR / "dispatch.mjs")]
    if dry_run:
        cmd.append("--dry-run")
    if state_dir_path is not None:
        cmd.extend(["--state-dir", str(state_dir_path)])
    if opus_quota is not None:
        cmd.extend(["--opus-quota-json", json.dumps(opus_quota, ensure_ascii=False, separators=(",", ":"))])

    res = runner(cmd, capture_output=True, text=True, timeout=120, env=build_env())
    if res.returncode != 0:
        detail = (res.stderr or res.stdout or f"exit {res.returncode}").strip()
        raise DispatchRunError(f"dispatch.mjs 失败（exit {res.returncode}）：{detail[:400]}")
    try:
        parsed = json.loads(res.stdout or "{}")
    except json.JSONDecodeError as exc:
        raise DispatchRunError(f"dispatch.mjs 输出不是合法 JSON：{exc}") from exc
    if not isinstance(parsed, dict):
        raise DispatchRunError("dispatch.mjs 输出顶层不是对象")
    return parsed


def _parse_iso_ms(raw: Any) -> int | None:
    if not isinstance(raw, str) or not raw.strip():
        return None
    text = raw.strip()
    if text.endswith("Z") or text.endswith("z"):
        text = text[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(text)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    ms = int(round(dt.timestamp() * 1000))
    return ms if ms > 0 else None


def _is_valid_positive_num(val: Any) -> bool:
    return isinstance(val, (int, float)) and not isinstance(val, bool) and math.isfinite(val) and val > 0


def _parse_entry_ts_ms(entry: Any) -> int | None:
    if _is_valid_positive_num(entry):
        return int(entry)
    if not isinstance(entry, dict):
        return None
    has_ts = "ts" in entry
    has_at = "at" in entry
    if not has_ts and not has_at:
        return None
    if has_ts:
        ts_val = entry["ts"]
        if not _is_valid_positive_num(ts_val):
            return None
        if has_at and _parse_iso_ms(entry["at"]) is None:
            return None
        return int(ts_val)
    return _parse_iso_ms(entry["at"])


def _parse_ts_map(raw_map: Any, field_name: str, path: Path) -> dict[str, int]:
    if not isinstance(raw_map, dict):
        raise DispatchRunError(f"状态文件 {field_name} 字段无效: {path}")
    normalized: dict[str, int] = {}
    for ref, entry in raw_map.items():
        ts = _parse_entry_ts_ms(entry)
        if ts is None:
            raise DispatchRunError(f"状态文件 {field_name} 条目时间戳无效（{ref}）: {path}")
        normalized[str(ref)] = ts
    return normalized


def read_state(path: Path) -> dict[str, dict[str, int]]:
    """严格读取并校验 24 小时去重状态文件（dispatched、needs_format 与 needs_ui_mockup）；损坏或任一条目时间戳非法一律抛 DispatchRunError。"""
    if not path.exists():
        return {"dispatched": {}, "needs_format": {}, "needs_ui_mockup": {}}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise DispatchRunError(f"读取状态文件失败 {path}: {exc}") from exc
    if not isinstance(data, dict):
        raise DispatchRunError(f"状态文件结构无效（顶层非对象）: {path}")
    dispatched = _parse_ts_map(data["dispatched"], "dispatched", path) if "dispatched" in data else {}
    needs_format = _parse_ts_map(data["needs_format"], "needs_format", path) if "needs_format" in data else {}
    needs_ui_mockup = _parse_ts_map(data["needs_ui_mockup"], "needs_ui_mockup", path) if "needs_ui_mockup" in data else {}
    return {"dispatched": dispatched, "needs_format": needs_format, "needs_ui_mockup": needs_ui_mockup}


def read_dispatched_state(path: Path) -> dict[str, int]:
    """严格读取并校验 24 小时去重状态文件的 dispatched 映射。"""
    return read_state(path)["dispatched"]


def read_needs_format_state(path: Path) -> dict[str, int]:
    """严格读取并校验 24 小时去重状态文件的 needs_format 映射。"""
    return read_state(path)["needs_format"]


def read_needs_ui_mockup_state(path: Path) -> dict[str, int]:
    """严格读取并校验 24 小时去重状态文件的 needs_ui_mockup 映射。"""
    return read_state(path)["needs_ui_mockup"]


def _format_ts_iso(ts_ms: int) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(ts_ms / 1000))


def _prune_and_merge_ts_map(
    existing: dict[str, int],
    refs: list[str],
    *,
    now_ms: int,
    window_ms: int,
) -> dict[str, Any]:
    cleaned: dict[str, Any] = {}
    lower_to_key: dict[str, str] = {}
    for ref, ts in existing.items():
        if now_ms - ts < window_ms:
            lower = ref.lower()
            prev_key = lower_to_key.get(lower)
            if prev_key is None or cleaned[prev_key]["ts"] < ts:
                if prev_key is not None:
                    del cleaned[prev_key]
                cleaned[ref] = {"ts": int(ts), "at": _format_ts_iso(int(ts))}
                lower_to_key[lower] = ref
    iso_now = _format_ts_iso(now_ms)
    for ref in refs:
        if isinstance(ref, str) and ref.strip():
            trimmed = ref.strip()
            lower = trimmed.lower()
            prev_key = lower_to_key.get(lower)
            if prev_key is not None:
                del cleaned[prev_key]
            cleaned[trimmed] = {"ts": now_ms, "at": iso_now}
            lower_to_key[lower] = trimmed
    return cleaned


def _write_state_file(
    path: Path,
    dispatched: dict[str, Any],
    needs_format: dict[str, Any],
    needs_ui_mockup: dict[str, Any] | None = None,
) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.tmp-{os.getpid()}")
    payload = {
        "schemaVersion": 1,
        "dispatched": dispatched,
        "needs_format": needs_format,
        "needs_ui_mockup": needs_ui_mockup if needs_ui_mockup is not None else {},
    }
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, path)


def mark_dispatched_refs(
    refs: list[str],
    *,
    state_dir_path: Path,
    now_ms: int | None = None,
) -> None:
    if not refs:
        return
    now_ms = now_ms if now_ms is not None else int(time.time() * 1000)
    window_ms = DEDUPE_WINDOW_SEC * 1000
    path = state_dir_path / STATE_FILE_NAME
    existing = read_state(path)
    dispatched = _prune_and_merge_ts_map(existing["dispatched"], refs, now_ms=now_ms, window_ms=window_ms)
    needs_format = _prune_and_merge_ts_map(existing["needs_format"], [], now_ms=now_ms, window_ms=window_ms)
    needs_ui_mockup = _prune_and_merge_ts_map(existing["needs_ui_mockup"], [], now_ms=now_ms, window_ms=window_ms)
    _write_state_file(path, dispatched, needs_format, needs_ui_mockup)


def mark_needs_format_refs(
    refs: list[str],
    *,
    state_dir_path: Path,
    now_ms: int | None = None,
) -> None:
    if not refs:
        return
    now_ms = now_ms if now_ms is not None else int(time.time() * 1000)
    window_ms = DEDUPE_WINDOW_SEC * 1000
    path = state_dir_path / STATE_FILE_NAME
    existing = read_state(path)
    dispatched = _prune_and_merge_ts_map(existing["dispatched"], [], now_ms=now_ms, window_ms=window_ms)
    needs_format = _prune_and_merge_ts_map(existing["needs_format"], refs, now_ms=now_ms, window_ms=window_ms)
    needs_ui_mockup = _prune_and_merge_ts_map(existing["needs_ui_mockup"], [], now_ms=now_ms, window_ms=window_ms)
    _write_state_file(path, dispatched, needs_format, needs_ui_mockup)


def mark_needs_ui_mockup_refs(
    refs: list[str],
    *,
    state_dir_path: Path,
    now_ms: int | None = None,
) -> None:
    if not refs:
        return
    now_ms = now_ms if now_ms is not None else int(time.time() * 1000)
    window_ms = DEDUPE_WINDOW_SEC * 1000
    path = state_dir_path / STATE_FILE_NAME
    existing = read_state(path)
    dispatched = _prune_and_merge_ts_map(existing["dispatched"], [], now_ms=now_ms, window_ms=window_ms)
    needs_format = _prune_and_merge_ts_map(existing["needs_format"], [], now_ms=now_ms, window_ms=window_ms)
    needs_ui_mockup = _prune_and_merge_ts_map(existing["needs_ui_mockup"], refs, now_ms=now_ms, window_ms=window_ms)
    _write_state_file(path, dispatched, needs_format, needs_ui_mockup)


def format_needs_ui_mockup_message(item: Any) -> tuple[str | None, str | None]:
    """拼装补界面稿消息：首行 `补界面稿 <owner/repo#号>`，第二行起为缺稿原因。"""
    if not isinstance(item, dict):
        return None, None
    raw_ref = item.get("ref")
    if not isinstance(raw_ref, str) or not raw_ref.strip():
        return None, None
    ref = raw_ref.strip()
    raw_reason = item.get("reason")
    reason_text = ""
    if isinstance(raw_reason, str) and raw_reason.strip():
        reason_text = raw_reason.strip()
    elif isinstance(item.get("reasons"), list):
        lines: list[str] = []
        for entry in item["reasons"]:
            if isinstance(entry, dict):
                r_ref = str(entry.get("ref") or "").strip()
                r_msg = str(entry.get("reason") or "缺界面稿").strip() or "缺界面稿"
                lines.append(r_msg if (not r_ref or r_ref in r_msg) else f"{r_ref}: {r_msg}")
            elif isinstance(entry, str) and entry.strip():
                lines.append(entry.strip())
        reason_text = "\n".join(lines)
    if reason_text:
        return ref, f"补界面稿 {ref}\n{reason_text}"
    raw_msg = item.get("message")
    if isinstance(raw_msg, str) and raw_msg.strip():
        return ref, raw_msg.strip()
    return None, None


def format_needs_format_message(item: Any) -> tuple[str | None, str | None]:
    """拼装补格式消息：首行 `补格式 <owner/repo#号>`，第二行起为 invalid 原因原文。"""
    if not isinstance(item, dict):
        return None, None
    raw_ref = item.get("ref")
    if not isinstance(raw_ref, str) or not raw_ref.strip():
        return None, None
    ref = raw_ref.strip()
    raw_reason = item.get("reason")
    reason_text = ""
    if isinstance(raw_reason, str) and raw_reason.strip():
        reason_text = raw_reason.strip()
    elif isinstance(item.get("reasons"), list):
        lines: list[str] = []
        for entry in item["reasons"]:
            if isinstance(entry, dict):
                r_ref = str(entry.get("ref") or "").strip()
                r_msg = str(entry.get("reason") or "invalid").strip() or "invalid"
                lines.append(r_msg if (not r_ref or r_ref in r_msg) else f"{r_ref}: {r_msg}")
            elif isinstance(entry, str) and entry.strip():
                lines.append(entry.strip())
        reason_text = "\n".join(lines)
    if reason_text:
        return ref, f"补格式 {ref}\n{reason_text}"
    raw_msg = item.get("message")
    if isinstance(raw_msg, str) and raw_msg.strip():
        return ref, raw_msg.strip()
    return None, None


def run_once(
    *,
    client: Any,
    dry_run: bool = False,
    target_session_id: str | None = None,
    opus_device_id: str | None = None,
    state_dir_path: Path | None = None,
    runner: Any = subprocess.run,
) -> dict[str, Any]:
    target = target_session_id or os.environ.get("BUILD_ACCEPT_TARGET_SESSION_ID") or DEFAULT_BUILD_SESSION_ID
    opus_device = opus_device_id or os.environ.get("BUILD_ACCEPT_OPUS_DEVICE_ID") or DEFAULT_OPUS_DEVICE_ID
    sdir = state_dir_path or state_dir()

    granted = read_granted_capabilities(client)
    if not dry_run and "sessions.dispatch" not in granted:
        raise DispatchRunError("宿主没有授予 sessions.dispatch 能力，无法叫醒 BUILD 主会话")
    if not dry_run and not target:
        raise DispatchRunError("未配置 BUILD 主会话 ID（请在本机配置 ~/.config/ai-workspace/local-values.json 的 session_ids.build 或 BUILD_ACCEPT_TARGET_SESSION_ID 中设置）")

    opus_quota = fetch_opus_quota_snapshot(client, granted, opus_device)
    report = run_dispatch_script(dry_run=dry_run, opus_quota=opus_quota, state_dir_path=sdir, runner=runner)

    to_dispatch = report.get("toDispatch") or []
    needs_format_items = report.get("needs_format") or []
    needs_ui_mockup_items = report.get("needs_ui_mockup") or []
    dispatched: list[str] = []
    needs_format_sent: list[str] = []
    needs_ui_mockup_sent: list[str] = []
    failed: list[dict[str, Any]] = []

    if not dry_run:
        for item in to_dispatch:
            if not isinstance(item, dict):
                continue
            ref = item.get("ref")
            message = item.get("message")
            if not ref or not message:
                continue
            try:
                rc = client.call("sessions.dispatch", {"target_session_id": target, "message": message})
            except Exception as exc:
                failed.append({"ref": ref, "error": str(exc)})
                continue
            if not isinstance(rc, dict) or rc.get("ok") is False:
                failed.append({"ref": ref, "error": json.dumps(rc, ensure_ascii=False) if rc is not None else "empty_receipt"})
                continue
            dispatched.append(ref)
            mark_dispatched_refs([ref], state_dir_path=sdir)

        for item in needs_format_items:
            ref, message = format_needs_format_message(item)
            if not ref or not message:
                continue
            try:
                rc = client.call("sessions.dispatch", {"target_session_id": target, "message": message})
            except Exception as exc:
                failed.append({"ref": ref, "kind": "needs_format", "error": str(exc)})
                continue
            if not isinstance(rc, dict) or rc.get("ok") is False:
                failed.append({
                    "ref": ref,
                    "kind": "needs_format",
                    "error": json.dumps(rc, ensure_ascii=False) if rc is not None else "empty_receipt",
                })
                continue
            needs_format_sent.append(ref)
            mark_needs_format_refs([ref], state_dir_path=sdir)

        for item in needs_ui_mockup_items:
            ref, message = format_needs_ui_mockup_message(item)
            if not ref or not message:
                continue
            try:
                rc = client.call("sessions.dispatch", {"target_session_id": target, "message": message})
            except Exception as exc:
                failed.append({"ref": ref, "kind": "needs_ui_mockup", "error": str(exc)})
                continue
            if not isinstance(rc, dict) or rc.get("ok") is False:
                failed.append({
                    "ref": ref,
                    "kind": "needs_ui_mockup",
                    "error": json.dumps(rc, ensure_ascii=False) if rc is not None else "empty_receipt",
                })
                continue
            needs_ui_mockup_sent.append(ref)
            mark_needs_ui_mockup_refs([ref], state_dir_path=sdir)

    return {
        "dryRun": dry_run,
        "candidates": len(report.get("candidates") or []),
        "dispatched": dispatched,
        "needs_format": needs_format_sent,
        "needs_ui_mockup": needs_ui_mockup_sent,
        "queued": [q.get("ref") for q in (report.get("queued") or []) if isinstance(q, dict) and q.get("ref")],
        "sameFileConflicts": report.get("sameFileConflicts") or [],
        "failed": failed,
        "closedValves": [
            {"id": v.get("id"), "repo": v.get("repo"), "ref": v.get("ref"), "reason": v.get("reason")}
            for v in (report.get("valves", {}).get("closed") or [])
        ],
        "disabledValves": [
            {"id": v.get("id"), "reason": v.get("reason")}
            for v in (report.get("valves", {}).get("disabled") or [])
        ],
        "summaryText": report.get("summaryText", ""),
    }


def main(argv: list[str] | None = None) -> int:
    argv = argv if argv is not None else sys.argv[1:]
    # 两轮定时任务重叠时不能都派单：先抢互斥锁，抢不到就整轮跳过（不发消息、不读写状态文件）；锁持有到进程退出。
    run_lock = acquire_run_lock()
    if run_lock is None:
        print(json.dumps({"skipped": "busy"}, separators=(",", ":")))
        return 0
    dry_run = "--dry-run" in argv
    if not dry_run and os.environ.get("CINDY_SCRIPT_PROTOCOL") != "1" and os.environ.get("XDT_MAKER_SCRIPT_PROTOCOL") != "1":
        print("[dispatch-run] 必须在 Cindy 定时任务脚本模式下运行（或加 --dry-run）", file=sys.stderr)
        return 2

    if dry_run and os.environ.get("CINDY_SCRIPT_PROTOCOL") != "1" and os.environ.get("XDT_MAKER_SCRIPT_PROTOCOL") != "1":
        report = run_dispatch_script(dry_run=True)
        print(json.dumps(report, ensure_ascii=False, indent=2))
        return 0

    from cindy_script import DuplexClient  # noqa: PLC0415

    client = DuplexClient()
    client._ensure_started()
    target = os.environ.get("BUILD_ACCEPT_TARGET_SESSION_ID") or DEFAULT_BUILD_SESSION_ID
    try:
        summary = run_once(client=client, dry_run=dry_run, target_session_id=target)
        client.emit_complete(
            json.dumps(summary, ensure_ascii=False),
            primary_session_id=target if (summary["dispatched"] or summary["needs_format"] or summary["needs_ui_mockup"]) else None,
        )
        return 1 if summary["failed"] else 0
    except Exception as exc:
        msg = str(exc)
        print(f"[dispatch-run] {msg}", file=sys.stderr)
        client.emit_complete(f"dispatch-run failed: {msg}")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
