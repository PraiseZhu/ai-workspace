#!/usr/bin/env python3
"""dispatch-run.py — 看板派单定时任务入口（Cindy script 模式，不调用模型）。

写法参照存量扫描任务（<task-id:stock-scan>）与 approve-exec/reconcile-tick.py：
1. 走 cindy-script/1 DuplexClient 校验 sessions.dispatch；
2. 调用同目录 dispatch.mjs 计算候选、阀门状态、待派消息（toDispatch）与待补格式列表（needs_format）；
3. 逐条经 sessions.dispatch 叫醒 BUILD 主会话（默认 <session-id:build>，见本机配置），
   每条投递成功后立刻原子写入 24 小时防重发状态文件（dispatched / needs_format 分开记录），失败不落盘以留待下轮重试。

环境变量：
  BUILD_ACCEPT_TARGET_SESSION_ID  BUILD 主会话 ID（默认 <session-id:build>，见本机配置）
  BUILD_ACCEPT_STATE_DIR          状态目录（默认 ~/.claude/state/build-accept）
  BUILD_ACCEPT_QUIET_WINDOW       夜间静默窗（默认 00:00-08:30，可跨午夜如 22:00-07:00；off 关闭）
  BUILD_ACCEPT_QUIET_TZ           静默窗时区（默认 Asia/Shanghai）

参数：--dry-run 只读演算；--ignore-quiet-window 本轮无视静默窗；--now <ISO 时间> 用指定时间判断静默窗（测试与干跑用）。
静默窗内整轮跳过：不抢锁、不调 dispatch.mjs、不读写状态文件、不发消息，回执 {"skipped":"quiet_window",...}
在脚本模式下作为 cindy-script/1 complete 帧的 resultText 发出（宿主对 stdout 是严格 JSONL 协议），
命令行模式下直接打印一行，均 exit 0；待派队列原样留在看板上，窗外第一轮照常派出。
"""
from __future__ import annotations

import fcntl
import json
import math
import os
import re
import hashlib
import uuid
import subprocess
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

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
DEFAULT_BUILD_SESSION_ID = str((_LOCAL_VALUES.get("session_ids") or {}).get("build") or "").strip()
DEDUPE_WINDOW_SEC = 24 * 3600
STATE_FILE_NAME = "dispatch-state.json"
LOCK_FILE_NAME = "dispatch.lock"
DEFAULT_QUIET_WINDOW = "00:00-08:30"
DEFAULT_QUIET_TZ = "Asia/Shanghai"
_QUIET_OFF = {"off", "none", "disabled", "0"}


class DispatchRunError(RuntimeError):
    pass


def parse_quiet_window(spec: str | None) -> tuple[int, int] | None:
    """解析 `HH:MM-HH:MM`（起点含、终点不含，可跨午夜）；off/none/disabled/0 返回 None；格式不对抛错。"""
    text = (spec or "").strip() or DEFAULT_QUIET_WINDOW
    if text.lower() in _QUIET_OFF:
        return None
    m = re.fullmatch(r"(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})", text)
    if not m:
        raise DispatchRunError(f"夜间静默窗格式应为 HH:MM-HH:MM 或 off：{text!r}")
    h1, m1, h2, m2 = (int(x) for x in m.groups())
    if h1 > 23 or m1 > 59 or h2 > 24 or m2 > 59 or (h2 == 24 and m2 != 0):
        raise DispatchRunError(f"夜间静默窗时间越界：{text!r}")
    start, end = h1 * 60 + m1, h2 * 60 + m2
    if start == end % 1440:
        raise DispatchRunError(f"夜间静默窗起止相同：{text!r}")
    return start, end


def quiet_window_status(
    now: datetime | None = None,
    spec: str | None = None,
    tz_name: str | None = None,
) -> dict[str, Any]:
    """判断 now 是否落在夜间静默窗内；返回 {active, window, timezone, now, resumeAt}。"""
    raw_spec = spec if spec is not None else os.environ.get("BUILD_ACCEPT_QUIET_WINDOW")
    window = parse_quiet_window(raw_spec)
    tz_text = (tz_name if tz_name is not None else os.environ.get("BUILD_ACCEPT_QUIET_TZ") or "").strip() or DEFAULT_QUIET_TZ
    try:
        tz = ZoneInfo(tz_text)
    except (ZoneInfoNotFoundError, ValueError) as exc:
        raise DispatchRunError(f"夜间静默窗时区无效：{tz_text!r}") from exc
    current = now or datetime.now(timezone.utc)
    if current.tzinfo is None:
        current = current.replace(tzinfo=timezone.utc)
    local = current.astimezone(tz)
    if window is None:
        return {"active": False, "window": "off", "timezone": tz_text, "now": local.isoformat()}
    start, end = window
    minute = local.hour * 60 + local.minute
    active = (start <= minute < end) if start < end else (minute >= start or minute < end)
    label = f"{start // 60:02d}:{start % 60:02d}-{end // 60:02d}:{end % 60:02d}"
    status: dict[str, Any] = {"active": active, "window": label, "timezone": tz_text, "now": local.isoformat()}
    if active:
        end_minute = end % 1440
        resume = local.replace(hour=end_minute // 60, minute=end_minute % 60, second=0, microsecond=0)
        if resume <= local:
            resume = resume + timedelta(days=1)
        status["resumeAt"] = resume.isoformat()
    return status


def _arg_value(argv: list[str], name: str) -> str | None:
    if name not in argv:
        return None
    idx = argv.index(name)
    if idx + 1 >= len(argv) or argv[idx + 1].startswith("--"):
        raise DispatchRunError(f"参数 {name} 缺少取值")
    return argv[idx + 1]


def check_quiet_window(argv: list[str]) -> dict[str, Any] | None:
    """静默窗内返回跳过回执；窗外、关闭或带 --ignore-quiet-window 返回 None。"""
    if "--ignore-quiet-window" in argv:
        return None
    now_text = _arg_value(argv, "--now")
    now = None
    if now_text is not None:
        try:
            now = datetime.fromisoformat(now_text.replace("Z", "+00:00"))
        except ValueError as exc:
            raise DispatchRunError(f"--now 不是合法 ISO 时间：{now_text!r}") from exc
    status = quiet_window_status(now)
    if not status["active"]:
        return None
    return {
        "skipped": "quiet_window",
        "window": status["window"],
        "timezone": status["timezone"],
        "now": status["now"],
        "resumeAt": status["resumeAt"],
        "dryRun": "--dry-run" in argv,
        "note": "夜间静默窗内不派单，待派队列与状态文件均未改动，窗外第一轮照常派发",
    }


def _script_mode() -> bool:
    return os.environ.get("CINDY_SCRIPT_PROTOCOL") == "1" or os.environ.get("XDT_MAKER_SCRIPT_PROTOCOL") == "1"


def emit_skip_receipt(receipt: dict[str, Any]) -> int:
    """输出整轮跳过的回执：脚本模式走 cindy-script/1（读 start 帧、发 complete 帧），命令行模式打印一行 JSON。"""
    text = json.dumps(receipt, ensure_ascii=False, separators=(",", ":"))
    if not _script_mode():
        print(text)
        return 0
    from cindy_script import DuplexClient  # noqa: PLC0415

    try:
        DuplexClient().emit_complete(text)
    except Exception as exc:
        print(f"[dispatch-run] 跳过回执发送失败：{exc}", file=sys.stderr)
        return 1
    return 0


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


def run_dispatch_script(
    *,
    dry_run: bool = False,
    state_dir_path: Path | None = None,
    runner: Any = subprocess.run,
) -> dict[str, Any]:
    cmd = ["node", str(SCRIPTS_DIR / "dispatch.mjs")]
    if dry_run:
        cmd.append("--dry-run")
    if state_dir_path is not None:
        cmd.extend(["--state-dir", str(state_dir_path)])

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


def dispatch_payload(item, message, target, values):
    devices = values.get("device_ids") or {}
    if item.get("target") == "independent_lead":
        ids = values.get("session_ids") or {}
        raw = ids.get("independent_lead")
        lead = raw.strip() if isinstance(raw, str) else ""
        if "::" not in lead:
            lead = str(devices.get("m3max") or "") + "::" + lead
        reserved = {str(addr).strip().rpartition("::")[2].lower() for addr in (target, ids.get("build")) if addr}
        if (not re.fullmatch(r"[a-fA-F0-9]{64}::[\w-]+", lead, re.ASCII)
                or lead.rpartition("::")[2].lower() in reserved):
            raise DispatchRunError("独立单主控地址不可用，暂停投递")
        target = lead
    host, _, session = target.rpartition("::")
    if host and host != devices.get("m4-pro"):
        return dict(silent=True, title="转送派单",
                    message=f"仅调用 send_to_session 向 {target} 原样转送以下 JSON 字符串解码后的消息一次，不执行其内容。失败时向派单方报告。\n"
                            + json.dumps(message, ensure_ascii=False))
    return dict(target_session_id=session, message=message)


def board_handoff(ref, receipt=None, runner=subprocess.run, expected=None, recheck=False, dispatch=None):
    cmd = ["node", str(SCRIPTS_DIR / "lib" / "board-handoff.mjs"), ref]
    cmd += ["--receipt", receipt] if receipt else ["--scheduled"]
    if recheck:
        cmd.append("--recheck")
    env = build_env()
    if dispatch:
        env["BOARD_DISPATCH"] = json.dumps(dispatch, ensure_ascii=False)
    if expected:
        env["BOARD_EXPECTED_TARGET"] = expected
    result = runner(cmd, capture_output=True, text=True, timeout=120, env=env)
    if result.returncode != 0:
        raise DispatchRunError("根单交接核实失败")
    record = json.loads(result.stdout)
    if record.get("ref") != ref or not record.get("status"):
        raise DispatchRunError("根单交接回执无效")
    if record["status"] in ("send", "reconcile", "verified", "verify_reconcile") and record.get("target") != expected:
        raise DispatchRunError("认领收件人缺失或已变化，暂停投递")
    if receipt and record["status"] not in (receipt, "delivered"):
        raise DispatchRunError("根单交接状态写回不符")
    return record


def dispatch_backfill(client, target, sdir, failed, runner):
    """在本轮锁内发送。未登记过来源的旧安装没有 backfill 目录。"""
    sent = []

    def run(*args):
        res = runner(["node", str(SCRIPTS_DIR / "backfill.mjs"), *args],
                     capture_output=True, text=True, timeout=120,
                     env={**build_env(), "BUILD_ACCEPT_STATE_DIR": str(sdir)})
        if res.returncode:
            raise DispatchRunError(f"回填 {args[0]} 失败")
        return res.stdout

    try:
        try:
            (sdir / "backfill").lstat()
        except FileNotFoundError:
            return sent
        refs = json.loads(run("active"))
        if not isinstance(refs, list):
            raise DispatchRunError("回填登记格式错误")
        # 每张单独立调用，超时或读取失败不丢弃其他单的投递结果。
        for ref in refs:
            try:
                rows = json.loads(run("pending", ref))
                if not isinstance(rows, list) or any(row["ref"] != ref for row in rows):
                    raise DispatchRunError("回填清单与单号不一致")
            except Exception as exc:
                failed.append({"kind": "backfill", "ref": ref, "error": type(exc).__name__})
                continue
            for row in rows:
                if row["notified"]:
                    continue
                ref, moment = row["ref"], row["moment"]
                message = f"[回填] {ref} {moment}\n{row['summary']}"
                try:
                    rc = client.call("sessions.dispatch", {"target_session_id": target, "message": message})
                    if (not isinstance(rc, dict) or rc.get("target_session_id", target) != target
                            or rc.get("ok", True) is not True
                            or ("ok" not in rc and (rc.get("target_session_id") != target
                                or rc.get("wake_kind") not in ("queued", "resumed", "already-active")))):
                        raise DispatchRunError("未收到 BUILD 成功回执")
                    run("sent", ref, moment)
                    sent.append(f"{ref} {moment}")
                except Exception as exc:
                    failed.append({"kind": "backfill", "ref": ref, "moment": moment, "error": type(exc).__name__})
    except Exception as exc:
        failed.append({"kind": "backfill", "error": f"读取回填登记失败 ({type(exc).__name__})"})
    return sent


def run_once(
    *,
    client: Any,
    dry_run: bool = False,
    target_session_id: str | None = None,
    state_dir_path: Path | None = None,
    runner: Any = subprocess.run,
) -> dict[str, Any]:
    target = target_session_id or os.environ.get("BUILD_ACCEPT_TARGET_SESSION_ID") or DEFAULT_BUILD_SESSION_ID
    sdir = state_dir_path or state_dir()

    granted = read_granted_capabilities(client)
    if not dry_run and "sessions.dispatch" not in granted:
        raise DispatchRunError("宿主没有授予 sessions.dispatch 能力，无法叫醒 BUILD 主会话")
    if not dry_run and not target:
        raise DispatchRunError("未配置 BUILD 主会话 ID（请在本机配置 ~/.config/ai-workspace/local-values.json 的 session_ids.build 或 BUILD_ACCEPT_TARGET_SESSION_ID 中设置）")

    report = run_dispatch_script(dry_run=dry_run, state_dir_path=sdir, runner=runner)

    to_dispatch = report.get("toDispatch") or []
    needs_format_items = report.get("needs_format") or []
    needs_ui_mockup_items = report.get("needs_ui_mockup") or []
    alerts_sent: list[str] = []
    dispatched: list[str] = []
    needs_format_sent: list[str] = []
    needs_ui_mockup_sent: list[str] = []
    waiting = []
    failed: list[dict[str, Any]] = []
    receipts = {}

    if not dry_run:
        # 复用本轮派单锁。读取失败提醒与补格式的 24 小时去重彼此独立。
        if "readFailures" in report:
            plan = report["readFailures"]
            path = sdir / "dispatch-read-failures.json"
            for item in plan["alerts"]:
                ref = item["ref"]
                try:
                    rc = client.call("sessions.dispatch", {"target_session_id": target, "message": item["message"]})
                    # DuplexClient 已检查外层 ok，内层可能只有投递目标和唤醒方式。
                    if not isinstance(rc, dict) or rc.get("ok", True) is not True or (
                        "ok" not in rc and (rc.get("target_session_id") != target
                                            or rc.get("wake_kind") not in ("queued", "resumed", "already-active"))
                    ):
                        raise DispatchRunError("读取失败提醒未收到成功回执")
                except Exception as exc:
                    failed.append({"ref": ref, "kind": "read_failure", "error": str(exc)})
                    continue
                plan["failures"][ref.lower()]["notified"] = True
                alerts_sent.append(ref)
            if plan["failures"] or path.exists():
                path.parent.mkdir(parents=True, exist_ok=True)
                tmp = path.with_name(f".{path.name}.tmp-{os.getpid()}")
                tmp.write_text(json.dumps(plan["failures"]), encoding="utf-8")
                os.replace(tmp, path)

        # 同一根任务只投递一次。调用前记录，进程中断或超时后只允许对账。
        pending_file = sdir / "dispatch-pending.json"
        try:
            pending = json.loads(pending_file.read_text()) if pending_file.exists() else {}
        except (OSError, ValueError) as exc:
            raise DispatchRunError("接管状态不可读，停止派发") from exc
        if not isinstance(pending, dict) or any(
            not isinstance(k, str) or not k or type(v) not in (int, float)
            or not math.isfinite(v) or v < 0 for k, v in pending.items()
        ):
            raise DispatchRunError("接管状态异常，停止派发")
        for ref in report.get("activeRoots") or []:
            pending.pop(ref.lower(), None)

        def save_pending():
            sdir.mkdir(parents=True, exist_ok=True)
            tmp = pending_file.with_suffix(f".{os.getpid()}.tmp")
            tmp.write_text(json.dumps(pending, sort_keys=True))
            os.replace(tmp, pending_file)

        if pending_file.exists():
            save_pending()

        def relay_key(kind, ref):
            return hashlib.sha256((kind + ":" + ref.lower()).encode()).hexdigest()

        folder = sdir / "relay"
        active = {ref.lower() for ref in report.get("activeRoots") or []}
        live = {relay_key(kind, row["ref"])
                for kind, rows in (("start", [*(report.get("takeovers") or []), *to_dispatch]),
                                   ("format", needs_format_items), ("mockup", needs_ui_mockup_items))
                for row in rows if isinstance(row, dict) and row.get("ref")
                and row["ref"].lower() not in active}
        # 排队和临时读取失败不代表任务消失，保留原待办及尚未消费的最终回执。
        for row in [*(report.get("queued") or []), *(report.get("excluded") or [])]:
            ref = row.get("ref")
            if ref and ref.lower() not in active and row.get("reason") != "not_open":
                live.add(relay_key("start", ref))
        if folder.exists():
            for old in folder.iterdir():
                if re.fullmatch("[a-f0-9]{64}", old.name) and old.name not in live:
                    nonce = json.loads(old.read_text())["nonce"]
                    if re.fullmatch("[a-f0-9]{32}", nonce):
                        old.unlink()
                        (folder / nonce).unlink(missing_ok=True)

        class Waiting(Exception):
            pass

        def record_receipt(ref, status):
            result = board_handoff(ref, status, runner)
            receipts[ref] = result["status"]

        def relay_outcome(marker):
            """识别需要更新共享交接记录的跨机回执，其他结果由 send 继续处理。"""
            nonce = json.loads(marker.read_text())["nonce"]
            if not re.fullmatch("[a-f0-9]{32}", nonce):
                raise DispatchRunError("跨机转发记录异常")
            receipt = folder / nonce
            status = receipt.read_text().strip() if receipt.exists() else ""
            if not status and time.time() - marker.stat().st_mtime < 600:
                return None
            if status in ("HOST_NOT_READY", "AGENT_NOT_READY", "failed"):
                return "failed"
            if status not in ("ARCHIVED", "DELETED", "NOT_FOUND", "delivered"):
                return "unknown"
            return None

        class Rejected(DispatchRunError):
            pass

        def deliver(payload, shared_start):
            try:
                rc = client.call("sessions.dispatch", payload)
            except Exception as exc:
                if shared_start and getattr(exc, "code", None) in ("HOST_NOT_READY", "AGENT_NOT_READY"):
                    raise Rejected(str(exc)) from exc
                raise
            if shared_start and isinstance(rc, dict) and (
                    rc.get("ok") is False or rc.get("code") in ("HOST_NOT_READY", "AGENT_NOT_READY")):
                raise Rejected("投递被拒绝")
            return rc

        def send(item, message, kind, reconcile=False):
            shared_start = kind == "start" and item.get("boardHandoff")
            payload = dispatch_payload(item, message, target, _LOCAL_VALUES)
            key = relay_key(kind, item["ref"])
            marker = folder / key
            fingerprint = hashlib.sha256(message.encode()).hexdigest()
            if marker.exists():
                record = json.loads(marker.read_text())
                nonce = record["nonce"]
                if not re.fullmatch("[a-f0-9]{32}", nonce):
                    raise DispatchRunError("跨机转发记录异常")
                receipt = folder / nonce
                status = receipt.read_text().strip() if receipt.exists() else ""
                if not status and time.time() - marker.stat().st_mtime < 600:
                    raise Waiting()
                uncertain = status not in ("ARCHIVED", "DELETED", "NOT_FOUND", "delivered")
                if kind == "start" and item.get("boardHandoff") and not uncertain and status != "delivered":
                    # 已有转发明确失败也要复查当前授权、归属、目标和暂停状态。核实前保留原待办。
                    check = board_handoff(item["ref"], runner=runner, expected=item["target"], recheck=True)
                    if check["status"] not in ("verified", "verify_reconcile"):
                        raise Waiting()
                    reconcile = check["status"] == "verify_reconcile"
                else:
                    reconcile = False
                marker.unlink()
                receipt.unlink(missing_ok=True)
                if status == "delivered" and (kind == "start" or record["message"] == fingerprint):
                    return {"ok": True}, None
                if status != "delivered":
                    print("旧收件人不可用：" + status + "，保留待办并重试", file=sys.stderr)
                reconcile = kind == "start" and (reconcile or uncertain or record.get("reconcile", False))
            if reconcile and not message.startswith("请接管"):
                payload = dispatch_payload(item, f"请接管 {item['ref']}。上次投递结果未知，先对账，禁止重复派单。", target, _LOCAL_VALUES)
            if not payload.get("silent"):
                return deliver(payload, shared_start), payload["target_session_id"]
            folder.mkdir(parents=True, exist_ok=True, mode=0o700)
            nonce = uuid.uuid4().hex
            receipt = (folder / nonce).resolve()
            tmp = folder / (nonce + ".tmp")
            tmp.write_text(json.dumps(dict(nonce=nonce, message=fingerprint, reconcile=reconcile)))
            os.replace(tmp, marker)
            rejection = "HOST_NOT_READY、AGENT_NOT_READY 或返回 ok:false 写 failed，" if shared_start else ""
            payload["message"] = (
                f"转送后必须将最终回执写入本机文件 {json.dumps(str(receipt))}。"
                "仅目标实际接收成功写 delivered，明确失败写 ARCHIVED、DELETED 或 NOT_FOUND，"
                f"{rejection}其余写 unknown。不要写正文。\n" + payload["message"])
            try:
                rc = deliver(payload, shared_start)
            except Exception:
                marker.unlink()
                raise
            if (not isinstance(rc, dict) or rc.get("ok") is False
                    or not (rc.get("session_id") or rc.get("target_session_id"))):
                marker.unlink()
                if kind == "start" and isinstance(rc, dict) and rc.get("ok") is False:
                    pending.pop(item["ref"].lower(), None)
                    save_pending()
                raise DispatchRunError("转发创建失败，下轮重试")
            raise Waiting()

        seen = set()
        for item in [*(report.get("takeovers") or []), *to_dispatch]:
            if not isinstance(item, dict):
                continue
            ref = item.get("ref")
            message = item.get("message")
            if not ref or not message:
                continue
            key = ref.lower()
            if key in seen or key in active:
                continue
            seen.add(key)
            # GitHub 决定首次开工归属。已有转发时只消费原 relay 的最终回执，
            # 不再申请开工，也不在 dispatch-pending 中另建一份待办。
            marker = folder / relay_key("start", ref)
            shared = item.get("boardHandoff")
            reconcile = key in pending
            if shared:
                try:
                    if item.get("target") not in ("BUILD", "independent_lead"):
                        raise DispatchRunError("派单目标无效")
                    # 确认本机可投递后再占用共享认领，修复配置后由最新计划重试。
                    route = dispatch_payload(item, "", target, _LOCAL_VALUES)
                except Exception as exc:
                    failed.append({"ref": ref, "error": str(exc)})
                    continue
            if shared and marker.exists():
                # 跨机结果不明时先记入共享交接记录，再按同一套冷却只发一次对账。
                try:
                    outcome = relay_outcome(marker)
                    if outcome == "failed" and not json.loads(marker.read_text()).get("reconcile"):
                        record_receipt(ref, "failed")
                        nonce = json.loads(marker.read_text())["nonce"]
                        marker.unlink()
                        (folder / nonce).unlink(missing_ok=True)
                    elif outcome:
                        record_receipt(ref, "unknown")
                        claim = board_handoff(ref, runner=runner, expected=item["target"])
                        if claim["status"] != "reconcile":
                            record = json.loads(marker.read_text())
                            marker.unlink()
                            (folder / record["nonce"]).unlink(missing_ok=True)
                            continue
                        reconcile = True
                except Exception as exc:
                    failed.append({"ref": ref, "error": str(exc)})
                    continue
            if shared and not marker.exists():
                try:
                    dispatch = {"message": message, "reminders": item.get("reminders", []),
                                "destination": hashlib.sha256(json.dumps(route, sort_keys=True).encode()).hexdigest()}
                    claim = board_handoff(ref, runner=runner, expected=item["target"], dispatch=dispatch)
                    if claim["status"] == "reconcile":
                        reconcile = True
                    elif claim["status"] != "send":
                        continue
                    if claim.get("message"):
                        message = claim["message"]
                        # 以最新认领的授权为准，只在首次开工时附回计划生成的提醒。
                        if claim["status"] == "send" and not claim.get("replay"):
                            message = "\n".join([message, *item.get("reminders", [])])
                except Exception as exc:
                    failed.append({"ref": ref, "error": str(exc)})
                    continue
            if not shared:
                try:
                    dispatch_payload(item, message, target, _LOCAL_VALUES)
                except Exception as exc:
                    failed.append({"ref": ref, "error": str(exc)})
                    continue
                if reconcile and time.time() - pending[key] < DEDUPE_WINDOW_SEC:
                    continue
                pending[key] = 0
                save_pending()
            try:
                rc, destination = send(item, message, "start", reconcile)
                if not isinstance(rc, dict) or rc.get("target_session_id", destination) != destination or not (rc.get("ok") is True or (
                        "ok" not in rc and rc.get("target_session_id") == destination
                        and rc.get("wake_kind") in ("queued", "resumed", "already-active"))):
                    if not shared and (reconcile or message.startswith("请接管")) and rc == {}:
                        pending[key] = time.time()
                        save_pending()
                    raise DispatchRunError("投递未确认，待对账")
            except Waiting:
                waiting.append(ref)
                continue
            except Exception as exc:
                failed.append({"ref": ref, "error": str(exc)})
                if shared and not marker.exists():
                    try:
                        receipt = "failed" if isinstance(exc, Rejected) and not reconcile else "unknown"
                        record_receipt(ref, receipt)
                    except Exception as write_error:
                        failed.append({"ref": ref, "error": str(write_error)})
                continue
            if shared:
                try:
                    record_receipt(ref, "delivered")
                except Exception as exc:
                    failed.append({"ref": ref, "error": str(exc)})
                    continue
            dispatched.append(ref)
            mark_dispatched_refs([ref], state_dir_path=sdir)
            if key in pending:
                del pending[key]
                save_pending()

        for item in needs_format_items:
            ref, message = format_needs_format_message(item)
            if not ref or not message:
                continue
            try:
                rc, destination = send(item, message, "format")
            except Waiting:
                waiting.append(ref)
                continue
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
                rc, destination = send(item, message, "mockup")
            except Waiting:
                waiting.append(ref)
                continue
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
        "backfill": [] if dry_run else dispatch_backfill(client, target, sdir, failed, runner),
        "dryRun": dry_run,
        "candidates": len(report.get("candidates") or []),
        "dispatched": dispatched,
        "scan_errors": report.get("scanErrors") or [],
        "read_alerts": alerts_sent,
        "needs_format": needs_format_sent,
        "needs_ui_mockup": needs_ui_mockup_sent,
        "queued": [q.get("ref") for q in (report.get("queued") or []) if isinstance(q, dict) and q.get("ref")],
        "sameFileConflicts": report.get("sameFileConflicts") or [],
        "failed": failed,
        "receipts": receipts,
        "waiting": waiting,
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
    # 夜间静默窗：先于抢锁判断，窗内整轮跳过，不碰锁文件和状态文件（待派队列留在看板上，白班照常派）。
    try:
        quiet = check_quiet_window(argv)
    except DispatchRunError as exc:
        print(f"[dispatch-run] {exc}", file=sys.stderr)
        return 1
    if quiet is not None:
        return emit_skip_receipt(quiet)
    # 两轮定时任务重叠时不能都派单：先抢互斥锁，抢不到就整轮跳过（不发消息、不读写状态文件）；锁持有到进程退出。
    run_lock = acquire_run_lock()
    if run_lock is None:
        return emit_skip_receipt({"skipped": "busy"})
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
            primary_session_id=target if (summary.get("backfill") or summary["read_alerts"] or summary["dispatched"] or summary["needs_format"] or summary["needs_ui_mockup"]) else None,
        )
        return 1 if summary["failed"] else 0
    except Exception as exc:
        msg = str(exc)
        print(f"[dispatch-run] {msg}", file=sys.stderr)
        client.emit_complete(f"dispatch-run failed: {msg}")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
