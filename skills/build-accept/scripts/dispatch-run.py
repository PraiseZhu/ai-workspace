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
  BUILD_DISPATCH_TIMEOUT_SEC      调用 dispatch.mjs 的超时秒数（默认 240，上限外层整轮预算 300 秒减 60 秒即 240 秒）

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
OUTER_ROUND_BUDGET_SEC = 300
OUTER_RESERVE_SEC = 60
MAX_DISPATCH_TIMEOUT_SEC = OUTER_ROUND_BUDGET_SEC - OUTER_RESERVE_SEC
DEFAULT_DISPATCH_TIMEOUT_SEC = 240
DISPATCH_TIMEOUT_ENV = "BUILD_DISPATCH_TIMEOUT_SEC"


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


def resolve_dispatch_timeout_sec(
    raw: str | None = None,
    *,
    outer_budget_sec: int = OUTER_ROUND_BUDGET_SEC,
) -> int:
    """解析调用 dispatch.mjs 的超时秒数：默认 240 秒，上限不超过外层整轮预算减 60 秒。"""
    max_sec = int(outer_budget_sec) - OUTER_RESERVE_SEC
    if max_sec <= 0:
        raise DispatchRunError(f"外层整轮预算不足（{outer_budget_sec} 秒），无法预留 {OUTER_RESERVE_SEC} 秒收尾时间")
    text = (raw if raw is not None else os.environ.get(DISPATCH_TIMEOUT_ENV) or "").strip()
    if not text:
        return min(DEFAULT_DISPATCH_TIMEOUT_SEC, max_sec)
    try:
        value = int(text)
    except ValueError as exc:
        raise DispatchRunError(f"{DISPATCH_TIMEOUT_ENV} 须为正整数秒：{text!r}") from exc
    if value <= 0:
        raise DispatchRunError(f"{DISPATCH_TIMEOUT_ENV} 须大于 0：{text!r}")
    return min(value, max_sec)


def run_dispatch_script(
    *,
    dry_run: bool = False,
    state_dir_path: Path | None = None,
    runner: Any = subprocess.run,
    timeout_sec: int | None = None,
) -> dict[str, Any]:
    cmd = ["node", str(SCRIPTS_DIR / "dispatch.mjs")]
    if dry_run:
        cmd.append("--dry-run")
    if state_dir_path is not None:
        cmd.extend(["--state-dir", str(state_dir_path)])

    limit_sec = resolve_dispatch_timeout_sec(str(timeout_sec) if timeout_sec is not None else None)
    started = time.monotonic()
    try:
        res = runner(cmd, capture_output=True, text=True, timeout=limit_sec, env=build_env())
    except subprocess.TimeoutExpired as exc:
        elapsed = max(0.0, time.monotonic() - started)
        raise DispatchRunError(f"dispatch.mjs 执行超时（上限 {limit_sec} 秒，已用 {elapsed:.1f} 秒）") from exc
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


def dispatch_payload(item, message, target, values=None):
    _, _, session = str(target or "").strip().rpartition("::")
    if not session:
        raise DispatchRunError("未配置 BUILD 主会话 ID")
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


def aux_action_key(ref: str, action: str, item: dict[str, Any], message: str) -> str:
    """按「根单 + 动作 + 正文版本」生成幂等键，同一输入不重复启动。"""
    raw_version = item.get("bodyVersion") or item.get("updatedAt") or ""
    version = str(raw_version).strip() or hashlib.sha256(message.encode("utf-8")).hexdigest()[:16]
    return f"{ref.strip().lower()}|{action}|{version}"


def run_once(
    *,
    client: Any,
    dry_run: bool = False,
    target_session_id: str | None = None,
    state_dir_path: Path | None = None,
    runner: Any = subprocess.run,
    verify_aux_delivered: Any = None,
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
    failed: list[dict[str, Any]] = []
    receipts = {}
    todo = []
    digest_sent = []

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

        active = {ref.lower() for ref in report.get("activeRoots") or []}

        def record_receipt(ref, status):
            result = board_handoff(ref, status, runner)
            receipts[ref] = result["status"]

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

        def is_confirmed_receipt(rc, destination):
            return isinstance(rc, dict) and rc.get("target_session_id", destination) == destination and (
                rc.get("ok") is True
                or (
                    "ok" not in rc
                    and rc.get("target_session_id") == destination
                    and rc.get("wake_kind") in ("queued", "resumed", "already-active")
                )
            )

        def send(item, message, kind, reconcile=False):
            shared_start = kind == "start" and item.get("boardHandoff")
            if reconcile and not message.startswith("请接管"):
                message = f"请接管 {item['ref']}。上次投递结果未知，先对账，禁止重复派单。"
            payload = dispatch_payload(item, message, target, _LOCAL_VALUES)
            return deliver(payload, shared_start), payload["target_session_id"]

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
            shared = item.get("boardHandoff")
            reconcile = key in pending
            if shared:
                try:
                    if item.get("target") != "BUILD":
                        raise DispatchRunError("派单目标无效")
                    # 确认本机可投递后再占用共享认领，修复配置后由最新计划重试。
                    route = dispatch_payload(item, "", target, _LOCAL_VALUES)
                    dispatch = {"message": message, "reminders": item.get("reminders", []),
                                "destination": hashlib.sha256(json.dumps(route, sort_keys=True).encode()).hexdigest()}
                    claim = board_handoff(ref, runner=runner, expected=item["target"], dispatch=dispatch)
                    if claim["status"] == "reconcile":
                        reconcile = True
                    elif claim["status"] == "todo":
                        todo.append(ref)
                        continue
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
                if not is_confirmed_receipt(rc, destination):
                    if not shared and (reconcile or message.startswith("请接管")) and rc == {}:
                        pending[key] = time.time()
                        save_pending()
                    raise DispatchRunError("投递未确认，待对账")
            except Exception as exc:
                failed.append({"ref": ref, "error": str(exc)})
                if shared:
                    try:
                        receipt = "failed" if isinstance(exc, Rejected) and not reconcile else "unknown"
                        record_receipt(ref, receipt)
                    except Exception as write_error:
                        failed.append({"ref": ref, "error": str(write_error)})
                continue
            if shared and reconcile:
                # 核实请求的回执不能证明原派单送达。
                receipts[ref] = "reconcile"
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

        aux_file = sdir / "dispatch-aux-state.json"
        now_ms = int(time.time() * 1000)
        try:
            raw_aux = json.loads(aux_file.read_text(encoding="utf-8")) if aux_file.exists() else {}
        except (OSError, ValueError) as exc:
            raise DispatchRunError("辅助动作去重状态不可读，停止派发") from exc
        if not isinstance(raw_aux, dict) or any(
            not isinstance(k, str) or not k or not isinstance(v, dict)
            or v.get("status") not in ("unconfirmed", "confirmed")
            or not _is_valid_positive_num(v.get("ts"))
            for k, v in raw_aux.items()
        ):
            raise DispatchRunError("辅助动作去重状态异常，停止派发")
        # 同一正文的补件记录跨天保留。仅每日汇总按上海日期轮换。
        day = datetime.fromtimestamp(now_ms / 1000, ZoneInfo("Asia/Shanghai")).date().isoformat()
        daily = f"todo|{day}|"
        aux_state = {k: v for k, v in raw_aux.items() if not k.startswith("todo|") or k.startswith(daily)}

        def save_aux_state():
            sdir.mkdir(parents=True, exist_ok=True)
            tmp = aux_file.with_suffix(f".{os.getpid()}.tmp")
            tmp.write_text(json.dumps(aux_state, ensure_ascii=False, sort_keys=True), encoding="utf-8")
            os.replace(tmp, aux_file)

        due = [ref for ref in todo if daily + ref.lower() not in aux_state]
        if due:
            try:
                rc, dest = send({}, "BUILD 每日待办 · 送达待核，仅核实原投递、授权和归属，禁止重派。\n" + "\n".join(due), "todo")
                if not is_confirmed_receipt(rc, dest):
                    raise DispatchRunError("待办汇总投递未确认")
                for ref in due:
                    aux_state[daily + ref.lower()] = {"status": "confirmed", "ts": now_ms}
                save_aux_state()
                digest_sent.extend(due)
            except Exception as exc:
                failed.append({"kind": "todo", "error": str(exc)})

        def check_aux_already_delivered(ref, action, key, message, destination):
            if verify_aux_delivered is not None:
                return verify_aux_delivered(
                    ref=ref, action=action, key=key, message=message, target_session_id=destination,
                )
            # 宿主没有收件箱读取能力。只有 BUILD 明确核实未收件才可重发。
            return None

        def process_aux_items(items, action, send_kind, formatter, sent_list, mark_fn):
            seen_aux: set[str] = set()
            for item in items:
                ref, message = formatter(item)
                if not ref or not message:
                    continue
                key = aux_action_key(ref, action, item, message)
                if key in seen_aux:
                    continue
                seen_aux.add(key)
                version = item.get("bodyVersion")
                cache_ref = f"{ref}|{version}" if version else ref
                stamp = hashlib.sha256(key.encode()).hexdigest()
                prev = aux_state.get(key)
                if prev and prev["status"] == "confirmed":
                    continue
                if prev and prev["status"] == "unconfirmed":
                    try:
                        already = check_aux_already_delivered(ref, action, key, message, target)
                    except Exception as exc:
                        failed.append({"ref": ref, "kind": action, "reason": "verify_failed", "error": str(exc)})
                        continue
                    if already is True:
                        aux_state[key] = {"status": "confirmed", "ts": now_ms}
                        save_aux_state()
                        mark_fn([cache_ref], state_dir_path=sdir)
                        continue
                    if already is not False:
                        if not prev.get("notified"):
                            query = (f"补件只核实 {ref} {action} {stamp}。查本会话是否已排队或已处理，禁止重复启动。"
                                     "确定已收或未收后在派单机运行 python3 ~/.claude/skills/build-accept/scripts/dispatch-run.py "
                                     f"--verify-aux {stamp} received 或将 received 改为 missing。不确定则保留待核。")
                            try:
                                ack, dest = send(item, query, "verify")
                                if is_confirmed_receipt(ack, dest):
                                    prev["notified"] = True
                                    save_aux_state()
                            except Exception as exc:
                                failed.append({"ref": ref, "kind": action, "reason": "verify_failed", "error": str(exc)})
                        failed.append({"ref": ref, "kind": action, "reason": "verify_unknown", "error": "无法确认是否已排队或已处理"})
                        continue
                try:
                    aux_state[key] = {"status": "unconfirmed", "ts": now_ms}
                    save_aux_state()
                    rc, destination = send(item, message + (f"\n补件核对编号 {stamp}" if version else ""), send_kind)
                except Exception as exc:
                    err_code = getattr(exc, "code", None)
                    if err_code in ("HOST_NOT_READY", "AGENT_NOT_READY"):
                        del aux_state[key]
                        save_aux_state()
                        failed.append({"ref": ref, "kind": action, "reason": "rejected", "error": str(exc)})
                    else:
                        aux_state[key] = {"status": "unconfirmed", "ts": now_ms}
                        save_aux_state()
                        failed.append({"ref": ref, "kind": action, "reason": "unconfirmed", "error": str(exc)})
                    continue
                if is_confirmed_receipt(rc, destination) and rc.get("ok") is True:
                    aux_state[key] = {"status": "confirmed", "ts": now_ms}
                    save_aux_state()
                    sent_list.append(ref)
                    mark_fn([cache_ref], state_dir_path=sdir)
                    continue
                if isinstance(rc, dict) and rc.get("target_session_id") not in (None, destination):
                    del aux_state[key]
                    save_aux_state()
                    failed.append({
                        "ref": ref,
                        "kind": action,
                        "reason": "wrong_target",
                        "error": json.dumps(rc, ensure_ascii=False),
                    })
                    continue
                if isinstance(rc, dict) and (
                    rc.get("ok") is False or rc.get("code") in ("HOST_NOT_READY", "AGENT_NOT_READY")
                ):
                    del aux_state[key]
                    save_aux_state()
                    failed.append({
                        "ref": ref,
                        "kind": action,
                        "reason": "rejected",
                        "error": json.dumps(rc, ensure_ascii=False),
                    })
                    continue
                aux_state[key] = {"status": "unconfirmed", "ts": now_ms}
                save_aux_state()
                failed.append({
                    "ref": ref,
                    "kind": action,
                    "reason": "unconfirmed",
                    "error": json.dumps(rc, ensure_ascii=False) if rc is not None else "empty_receipt",
                })

        process_aux_items(
            needs_format_items, "needs_format", "format",
            format_needs_format_message, needs_format_sent, mark_needs_format_refs,
        )
        process_aux_items(
            needs_ui_mockup_items, "needs_ui_mockup", "mockup",
            format_needs_ui_mockup_message, needs_ui_mockup_sent, mark_needs_ui_mockup_refs,
        )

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
        "todo": todo,
        "digest_sent": digest_sent,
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


def verify_aux(directory, stamp, decision):
    """在派单锁内核销一条尚未确认的补件。"""
    path = directory / "dispatch-aux-state.json"
    records = json.loads(path.read_text(encoding="utf-8"))
    for key, entry in records.items():
        if entry["status"] != "unconfirmed" or hashlib.sha256(key.encode()).hexdigest() != stamp:
            continue
        if decision == "received":
            entry["status"] = "confirmed"
        else:
            del records[key]
        tmp = path.with_suffix(f".{os.getpid()}.tmp")
        tmp.write_text(json.dumps(records, ensure_ascii=False, sort_keys=True), encoding="utf-8")
        os.replace(tmp, path)
        return 0
    return 2


def main(argv: list[str] | None = None) -> int:
    argv = argv if argv is not None else sys.argv[1:]
    if "--verify-aux" in argv:
        if len(argv) != 3 or argv[0] != "--verify-aux" or argv[2] not in ("received", "missing"):
            return 2
        lock = acquire_run_lock()
        if lock is None:
            return 1
        return verify_aux(state_dir(), argv[1], argv[2])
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
            primary_session_id=target if (summary.get("digest_sent") or summary.get("backfill") or summary["read_alerts"] or summary["dispatched"] or summary["needs_format"] or summary["needs_ui_mockup"]) else None,
        )
        return 1 if summary["failed"] else 0
    except Exception as exc:
        msg = str(exc)
        print(f"[dispatch-run] {msg}", file=sys.stderr)
        client.emit_complete(f"dispatch-run failed: {msg}")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
