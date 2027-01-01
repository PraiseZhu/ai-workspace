#!/usr/bin/env python3
"""reconcile-tick.py：批准执行 v3 对账任务的入口（PraiseZhu/approve-exec#108）。

挂在 Cindy 定时任务的脚本模式下，不调用模型。每轮：
1. 运行 `node scripts/reconcile.mjs --roots-from-search`，拿到本机负责的总 issue 的到期动作；
2. 用本地缓存记录叫醒级别与首次叫醒时间：第 0 分钟叫醒目标，第 20 分钟仍到期交修复员疏通，
   第 40 分钟仍到期往上报一层，报过上一层后 24 小时内不再重复；已提醒的广播笔记长期保留；
3. 按会话地址投递消息。`record` 模式（默认）预览投递，`ring` 模式用 sessions.dispatch 叫醒会话。两种模式都逐动作写日志。

不向 GitHub 写任何内容；进度状态全部由 reconcile.mjs 从 GitHub 现算，本脚本只存门铃缓存和一份动作日志。
环境变量：APPROVE_EXEC_TICK_MODE=record|ring、APPROVE_EXEC_SELF_DEVICE（本机设备号）、
APPROVE_EXEC_RECONCILE_DEVICES（逗号分隔的对账设备号集合；未设时所有异机目标均记 skipped）、
APPROVE_EXEC_FIXER_SESSION（部署过渡用常驻修复员会话 id，可选；未设时按需新建一次性静默修复员会话）、
APPROVE_EXEC_STATE_DIR（默认 ~/.claude/state/approve-exec）。
"""
from __future__ import annotations

import hashlib
import json
import math
import re
import os
import subprocess
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(Path(__file__).resolve().parent / "lib"))

DEDUPE_SEC = 24 * 3600
ESCALATE_FIXER_SEC = 20 * 60
ESCALATE_UPPER_SEC = 40 * 60
ALERT_FAIL_NOTIFY_THRESHOLD = 3
BUILD_ALERT_STATE_FILE = "build-alert-state.json"
PERMANENT = -1
UNDELIVERABLE = {"ARCHIVED", "DELETED", "NOT_FOUND", "AGENT_NOT_READY"}
# 新建时执行引擎暂不可用，保留当前级别等待恢复。已有会话的寻址规则不变。
PERMANENT_CREATE_ERRORS = (UNDELIVERABLE - {"AGENT_NOT_READY"}) | {"INVALID_ARGS", "PRECONDITION_FAILED", "UNSUPPORTED_CAPABILITY"}
SHANGHAI_TZ = timezone(timedelta(hours=8))
# 历史 Linux 网关（grokbot 箱子，2026-11-21 已停用），不给上面的会话发消息。原全局规则「Linux 主机只当网关」已由
# global-rules/fleet-topology.md 取代；现行网关与测试机分工以该文件为准，本集合只做防误发，不随网关变动扩充。
def _load_local_values() -> dict:
    p = os.environ.get("AI_WORKSPACE_LOCAL_VALUES") or str(Path.home() / ".config" / "ai-workspace" / "local-values.json")
    try:
        data = json.loads(Path(p).read_text(encoding="utf-8"))
        if isinstance(data, dict):
            return data
    except (OSError, json.JSONDecodeError):
        pass
    return {}
def _load_linux_gateways() -> set[str]:
    out: set[str] = set()
    raw = (_load_local_values().get("device_ids") or {}).get("linux_gateways")
    if isinstance(raw, list):
        out.update(str(x).strip() for x in raw if str(x).strip())
    env_val = os.environ.get("APPROVE_EXEC_LINUX_GATEWAYS", "")
    if env_val:
        out.update(x.strip() for x in env_val.split(",") if x.strip())
    return out


LINUX_GATEWAYS = _load_linux_gateways()
SECTION = {
    "wake_lead": "SKILL.md「被消息叫醒后」",
    "recheck": "SKILL.md「被消息叫醒后」的「对账：复核」",
    "request_merge": "SKILL.md「被消息叫醒后」的「对账：交合并请求」",
    "wake_owner": "references/owner-protocol.md「收到对账敲门」",
}


class TickError(RuntimeError):
    pass


def state_dir() -> Path:
    return Path(os.environ.get("APPROVE_EXEC_STATE_DIR") or Path.home() / ".claude" / "state" / "approve-exec")


def _parse_cache_entry(value: Any) -> dict[str, Any] | None:
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return {"level": 0, "first_at": float(value)}
    if isinstance(value, dict):
        level = value.get("level")
        first_at = value.get("first_at")
        if (
            isinstance(level, int) and not isinstance(level, bool) and level in (0, 1, 2)
            and isinstance(first_at, (int, float)) and not isinstance(first_at, bool)
        ):
            entry: dict[str, Any] = {"level": level, "first_at": float(first_at)}
            if value.get("delivery") in ("pending", "unknown", "queued", "busy", "received"):
                entry["delivery"] = value["delivery"]
            if value.get("waiting_fixer") is True:
                entry["waiting_fixer"] = True
            if value.get("fallback_to_lead") is True:
                entry["fallback_to_lead"] = True
                fallback_error = value.get("fallback_error")
                if isinstance(fallback_error, str) and fallback_error:
                    entry["fallback_error"] = fallback_error
            return entry
    return None


def _make_cache_entry(level: int, first_at: float, meta: dict[str, Any] | None = None) -> dict[str, Any]:
    entry: dict[str, Any] = {"level": level, "first_at": first_at}
    if meta and meta.get("delivery"):
        entry["delivery"] = meta["delivery"]
    if meta and meta.get("fallback_to_lead"):
        entry["fallback_to_lead"] = True
        fallback_error = meta.get("fallback_error")
        if isinstance(fallback_error, str) and fallback_error:
            entry["fallback_error"] = fallback_error
    return entry


def _is_owner_note(action: dict[str, Any], row: dict[str, Any]) -> bool:
    """是否是发给执行会话的广播笔记提醒。"""
    return action.get("action") == "wake_owner" and "|note|" in str(row.get("key", ""))


def _is_fallback_note(row: dict[str, Any], meta: dict[str, Any] | None) -> bool:
    """广播笔记兜底转给 lead 只是转告：笔记会一直留在 due 里，不能按 lead 链升级。"""
    return bool(meta and meta.get("fallback_to_lead")) and "|note|" in str(row.get("key", ""))


def read_cache(path: Path) -> dict[str, dict[str, Any]]:
    """门铃缓存读不到或坏了都当成空的；兼容旧版「key -> 数字时间戳」格式（按 level=0、first_at=该数字处理）。"""
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            return {}
        out: dict[str, dict[str, Any]] = {}
        for key, value in data.items():
            if not isinstance(key, str):
                continue
            parsed = _parse_cache_entry(value)
            if parsed is not None:
                out[key] = parsed
        return out
    except (OSError, ValueError, TypeError):
        return {}


def write_atomic(path: Path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(f".{path.name}.tmp-{os.getpid()}")
    temp.write_text(json.dumps(value, ensure_ascii=False) + "\n", encoding="utf-8")
    os.replace(temp, path)


def append_log(path: Path, row: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(row, ensure_ascii=False) + "\n")


def run_reconcile() -> dict[str, Any]:
    owner = os.environ.get("APPROVE_EXEC_OWNER")
    command = ["node", str(ROOT / "scripts" / "reconcile.mjs"), "--roots-from-search"]
    if owner:
        command.extend(["--owner", owner])
    res = subprocess.run(
        command,
        capture_output=True, text=True, timeout=540,
    )
    if res.returncode != 0:
        raise TickError(f"reconcile.mjs 退出码 {res.returncode}: {res.stderr.strip()[:300]}")
    return json.loads(res.stdout)


def split_address(address: str | None) -> tuple[str | None, str | None]:
    if not address:
        return None, None
    if "::" in address:
        device, session = address.split("::", 1)
        return device, session
    return None, address


def format_target(target: tuple[str | None, str] | str) -> str:
    if isinstance(target, tuple):
        device, session = target
        return f"{device}::{session}" if device else session
    return target


def parse_reconcile_devices(raw: str | None) -> list[str]:
    if not raw:
        return []
    return sorted({item.strip() for item in raw.split(",") if item.strip()})


def resolve_local_fixer(raw: str | None, self_device: str | None) -> tuple[str | None, str | None]:
    value = (raw or "").strip()
    if not value:
        return None, None
    device, session = split_address(value)
    if not session:
        return None, None
    if device is not None and device != self_device:
        return None, None
    target = f"{device or self_device}::{session}" if (device or self_device) else session
    return target, session


def iso_utc(ts: float) -> str:
    return datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def compose(action: dict[str, Any]) -> str:
    if action.get("target") == "build":
        kind, _, detail = action["reason"].partition("\n")
        lines = [
            f"[批准执行] 事故或卡住 {action['ref']}",
            f"执行会话：{action.get('owner_session') or '未知'}，{kind}",
            detail,
        ]
        if action.get("blocker") == "need-user":
            lines.append("按规则执行会话应当场发「需要用户点名」，这次由对账代报")
        return "\n".join(lines)

    return "\n".join([
        f"批准执行对账：{action['ref']} {action['action']}",
        str(action.get("reason") or ""),
        f"该做的一步见 {SECTION.get(action['action'], 'SKILL.md')}",
    ])


def compose_group(actions: list[dict[str, Any]]) -> str:
    if len(actions) == 1:
        return compose(actions[0])
    lines = [f"批准执行对账：本轮有 {len(actions)} 条提醒"]
    for action in actions:
        reason = " ".join(str(action.get("reason") or "").splitlines())
        section = SECTION.get(action["action"], "SKILL.md")
        lines.append(f"- {action['ref']} {action['action']}：{reason}（见 {section}）")
    return "\n".join(lines)


def format_fixer_title(kind: str, ref: str, ts: float) -> str:
    mmdd = datetime.fromtimestamp(ts, tz=SHANGHAI_TZ).strftime("%m%d")
    return f"修复员 · {kind} {ref}丨{mmdd}"


def format_created_fixer(created_id: str | None, self_device: str | None) -> str:
    if created_id:
        if "::" in created_id or not self_device:
            return created_id
        return f"{self_device}::{created_id}"
    return "NEW_FIXER_SESSION"


BUILD_GUIDE = (
    "修复员指引：仅向 BUILD 报事故时，先用 to-build.mjs --kind incident --session <目标地址> "
    "--topic <ref及动作> --body <事故首行之后的正文> 做本机 30 分钟去重，退出码 2 不发送。"
    "成功只发 message，不转发本行。"
)


def compose_unstick(
    target_addr: str,
    action: dict[str, Any],
    *,
    role: str,
    upper_addr: str | None,
    first_at: float,
    on_demand: bool = False,
) -> str:
    route = "praise-decide" if role == "lead" else "无"
    upper = upper_addr or "无"
    reason = " ".join(str(action.get("reason") or "").splitlines())
    lines = [
        f"批准执行对账：疏通 {target_addr}",
        f"ref：{action['ref']}",
        f"动作：{action['action']}",
        f"角色：{role}",
        f"上一层：{upper}",
        f"派工路由：{route}",
        f"首次叫醒：{iso_utc(first_at)}",
        f"原因：{reason}",
        BUILD_GUIDE,
    ]
    if on_demand:
        lines.append(
            "做法：按 build-accept 技能（skills/build-accept/SKILL.md）「会话看护」一节处理，只办首行点名的这一个地址；办完后最后一条回复的最后一行单独写 `【已收尾】`。"
        )
    return "\n".join(lines)


def compose_escalate(
    target_addr: str,
    action: dict[str, Any],
    *,
    root: str,
    to_build: bool,
    first_at: float,
) -> str:
    reason = " ".join(str(action.get("reason") or "").splitlines())
    if to_build:
        return "\n".join([
            "[批准执行] 事故或卡住",
            f"ref：{action['ref']}｜目标：{target_addr}｜叫醒 40 分钟没反应",
            f"root：{root}｜动作：{action['action']}｜首次叫醒：{iso_utc(first_at)}｜原因：{reason}",
        ])
    return "\n".join([
        f"批准执行对账：{action['ref']} wake_lead",
        f"ref：{action['ref']}｜目标：{target_addr}｜叫醒 40 分钟没反应",
        f"原动作：{action['action']}｜首次叫醒：{iso_utc(first_at)}｜原因：{reason}",
        f"该做的一步见 {SECTION['wake_lead']}",
    ])


def compose_forward_report(upper_addr: str, body: str) -> str:
    if body.splitlines()[:1] == ["[批准执行] 事故或卡住"]:
        body += "\n" + BUILD_GUIDE
    return f"批准执行对账：上报 {upper_addr}\n{body}"


def _extract_error_code(exc: Exception) -> str:
    raw = getattr(exc, "code", None)
    if isinstance(raw, str):
        cleaned = raw.strip()
        if re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", cleaned):
            return cleaned
    if isinstance(exc, TimeoutError):
        return "TIMEOUT"
    code = probe_code(exc)
    return code if code != "BAD_RECEIPT" else "UNKNOWN"


def dispatch(client: Any, session: str, message: str, delivery: dict | None = None) -> str | None:
    """叫醒一个会话。送到了返回 None，送不到返回错误码。"""
    try:
        receipt = client.call("sessions.dispatch", {"message": message, "target_session_id": session})
    except Exception as exc:  # noqa: BLE001 — 按错误码分类
        return _extract_error_code(exc)
    if not isinstance(receipt, dict) or receipt.get("ok") is False:
        if isinstance(receipt, dict):
            raw = receipt.get("code")
            if isinstance(raw, str) and re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", raw.strip()):
                return raw.strip()
        return "BAD_RECEIPT"
    if receipt.get("target_session_id", session) != session:
        return "BAD_RECEIPT"
    if receipt.get("ok") is not True and not (
            "ok" not in receipt and receipt.get("target_session_id") == session
            and receipt.get("wake_kind") in ("queued", "resumed", "already-active")):
        return "BAD_RECEIPT"
    if delivery is not None:
        delivery["delivery"] = {"queued": "queued", "already-active": "busy", "resumed": "received"}.get(
            receipt.get("wake_kind"), "unknown")
    return None


class CreationWindow:
    """同一轮的疏通和转报共用新建额度。定向投递不消耗它。"""

    def __init__(self, directory, now):
        self.directory = directory
        self.fixed_now = now
        self.path = directory / "create-window.json"
        self.logged = False
        try:
            self.retry_at = json.loads(self.path.read_text())["retry_at"]
            if type(self.retry_at) not in (int, float) or not math.isfinite(self.retry_at):
                raise ValueError("新建恢复时间无效")
        except FileNotFoundError:
            self.retry_at = 0
        except (ValueError, TypeError, KeyError, OverflowError):
            # 损坏的额度记录不能中断定向投递，也不把损坏数据写入日志。
            now = time.time() if self.fixed_now is None else self.fixed_now
            append_log(directory / "due-log.jsonl", {"at": now, "outcome": "新建额度记录损坏"})
            self.path.rename(self.path.with_suffix(f".json.corrupt-{time.time_ns()}"))
            self.retry_at = now + 150
            write_atomic(self.path, {"retry_at": self.retry_at})

    def create(self, client, payload):
        now = time.time() if self.fixed_now is None else self.fixed_now
        if now >= self.retry_at and not self.logged:
            try:
                result = client.call("sessions.dispatch", payload)
            except Exception as exc:
                if probe_code(exc) != "RATE_LIMITED":
                    raise
                result = {**vars(exc), "code": "RATE_LIMITED"}
            if probe_code(result) != "RATE_LIMITED":
                return result
            data = result.get("data")
            breaker = result.get("breakerRejection")
            seconds = result.get("retryAfterSeconds")
            if seconds is None and isinstance(breaker, dict):
                seconds = breaker.get("retryAfterSeconds")
            if seconds is None and isinstance(data, dict):
                seconds = data.get("retry_after_seconds")
            # 只有错误码时等下一轮，禁止在当前轮反复探测。
            if type(seconds) not in (int, float) or not 0 <= seconds < 1e12:
                seconds = 150
            now = time.time() if self.fixed_now is None else self.fixed_now
            self.retry_at = now + seconds
            write_atomic(self.path, {"retry_at": self.retry_at})
        if not self.logged:
            append_log(self.directory / "due-log.jsonl", {"at": now, "outcome": "等待额度",
                       "error": "RATE_LIMITED", "retry_at": self.retry_at})
            self.logged = True
        return {"errorCode": "RATE_LIMITED"}


def dispatch_new_fixer(client: Any, window: CreationWindow, message: str, *, title: str) -> tuple[str | None, str | None]:
    """按需新建一个一次性静默修复员会话并投递消息。返回 (新会话 id, 错误码)。"""
    try:
        receipt = window.create(client, {"message": message, "title": title, "silent": True})
    except Exception as exc:  # noqa: BLE001 — 按错误码分类
        return None, _extract_error_code(exc)
    if not valid_delivery(receipt):
        return None, probe_code(receipt)
    raw_id = receipt.get("target_session_id") or receipt.get("session_id")
    created_id = raw_id.strip() if isinstance(raw_id, str) and raw_id.strip() else None
    return created_id, None


def unarchive(client: Any, session: str) -> str | None:
    """取消归档一个会话。成功返回 None，宿主不支持或失败返回错误码。"""
    try:
        receipt = client.call("sessions.unarchive", {"target_session_id": session})
    except Exception as exc:  # noqa: BLE001 — 按错误码分类
        return _extract_error_code(exc)
    if not isinstance(receipt, dict) or receipt.get("ok") is False:
        return str((receipt or {}).get("code") or "BAD_RECEIPT") if isinstance(receipt, dict) else "BAD_RECEIPT"
    return None


DENIED = {"PERMISSION", "DENIED", "PERMISSION_DENIED", "FORBIDDEN", "ACCESS_DENIED",
          "UNAUTHORIZED", "AUTH_REQUIRED", "401", "403"}
ARCHIVE_CODES = {"ARCHIVED", "SESSION_ARCHIVED", "TARGET_SESSION_ARCHIVED"}
MISSING = ARCHIVE_CODES | {"NOT_FOUND", "SESSION_NOT_FOUND", "SESSION_DELETED", "DELETED",
                           "TARGET_SESSION_NOT_FOUND", "TARGET_SESSION_DELETED"}
UNCERTAIN = {"DELIVERY_UNKNOWN", "SUBMIT_UNCERTAIN", "TIMEOUT", "DEADLINE_EXCEEDED", "BAD_RECEIPT",
             "NETWORK_ERROR", "UNKNOWN", "INTERRUPTED"}
PROBE_CODES = DENIED | MISSING | UNCERTAIN | PERMANENT_CREATE_ERRORS | {
    "HOST_NOT_READY", "AGENT_NOT_READY", "INVALID_PARAMS", "CREATE_FAILED", "RPC_ERROR",
    "MODEL_NOT_FOUND", "UNSUPPORTED_MODEL", "UNSUPPORTED_EFFORT", "INVALID_EFFORT",
    "NO_REPLY", "INVALID_DIGEST", "CHECK_FAILED", "RATE_LIMITED",
}


def probe_code(value):
    if isinstance(value, TimeoutError):
        return "TIMEOUT"
    if isinstance(value, dict):
        raw = value.get("code") or value.get("errorCode") or value.get("error") or value.get("status")
        if isinstance(raw, dict):
            raw = raw.get("code") or raw.get("status")
    else:
        raw = getattr(value, "code", None)
    code = str(raw or "").strip().upper()
    if code == "RATE_LIMITED" and isinstance(value, dict) and (
            value.get("session_id") or value.get("target_session_id") or value.get("ok") is True
            or not (value.get("code") or value.get("errorCode"))):
        return "BAD_RECEIPT"
    if code in PROBE_CODES:
        return code
    if re.search(r"(?:^|[^A-Z0-9])(PERMISSION|DENIED|FORBIDDEN|401|403)(?:$|[^A-Z0-9])", code):
        return "PERMISSION_DENIED"
    # 只记录可识别的结构化类别，绝不将宿主报错正文写进巡检日志。
    return "RPC_ERROR" if isinstance(value, Exception) and raw else "BAD_RECEIPT"



def valid_delivery(receipt, target=None):
    if (not isinstance(receipt, dict) or receipt.get("ok", True) is not True
            or receipt.get("error") or receipt.get("code") or receipt.get("errorCode")):
        return False
    tid, sid = receipt.get("target_session_id"), receipt.get("session_id")
    actual = tid if tid is not None else (sid if not target else None)
    return (isinstance(actual, str) and bool(actual.strip()) and (not target or actual == target)
            and (sid is None or sid == actual))


def _pending_alert_path(directory: Path, alert_key: str) -> Path:
    if re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", alert_key):
        safe = alert_key
    else:
        safe = hashlib.sha256(alert_key.encode("utf-8")).hexdigest()[:24]
    return directory / "to-build" / f"pending-{safe}.json"


def _build_alert_step(directory: Path, update: Callable[[dict[str, Any]], Any]) -> Any:
    import fcntl
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / BUILD_ALERT_STATE_FILE
    with (directory / "build-alert-state.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            states = json.loads(path.read_text(encoding="utf-8"))
            if not isinstance(states, dict) or not all(isinstance(v, dict) for v in states.values()):
                raise ValueError("BUILD 告警状态格式错误")
        except FileNotFoundError:
            states = {}
        except (OSError, ValueError) as exc:
            append_log(directory / "due-log.jsonl", {
                "at": time.time(), "outcome": "BUILD 告警状态损坏", "error": type(exc).__name__,
            })
            try:
                path.rename(path.with_suffix(f".json.corrupt-{time.time_ns()}"))
            except OSError:
                pass
            states = {}
            write_atomic(path, states)
        result = update(states)
        write_atomic(path, states)
        return result


def record_build_alert_failure(
    directory: Path,
    *,
    alert_key: str,
    now: float,
    error_code: str,
    deliver_to: str,
    target_device: str | None,
    target_session: str | None,
    message: str,
    ref: str,
    root: str,
    alert_failures: list[dict[str, Any]] | None = None,
    allow_trigger: bool = True,
) -> tuple[int, bool, bool]:
    """记录同一 alertKey 往 BUILD 的上报失败。第 3 轮落待送达记录并触发本轮按失败结束一次，第 4 轮起不再触发。"""
    pending_path = _pending_alert_path(directory, alert_key)

    def bump(states: dict[str, Any]) -> tuple[int, bool, bool]:
        pending_exists = pending_path.exists()
        raw_entry = states.get(alert_key)
        if raw_entry is None:
            entry: dict[str, Any] = {"count": 0, "notified": pending_exists}
            states[alert_key] = entry
        else:
            raw_count = raw_entry.get("count", 0) if isinstance(raw_entry, dict) else None
            raw_notified = raw_entry.get("notified", False) if isinstance(raw_entry, dict) else None
            valid_count = isinstance(raw_count, int) and not isinstance(raw_count, bool) and raw_count >= 0
            valid_notified = isinstance(raw_notified, bool)
            if not isinstance(raw_entry, dict) or not valid_count or not valid_notified:
                append_log(directory / "due-log.jsonl", {
                    "at": now, "outcome": "BUILD 告警状态字段损坏",
                    "alert_key": alert_key, "error": "INVALID_ENTRY",
                })
                entry = {"count": 0, "notified": pending_exists}
                states[alert_key] = entry
            else:
                entry = raw_entry
                entry["count"] = raw_count
                entry["notified"] = raw_notified or pending_exists
        if pending_exists:
            entry["notified"] = True
        count = entry["count"] + 1
        entry["count"] = count
        entry["last_at"] = now
        entry["error"] = error_code
        already_notified = bool(entry.get("notified"))
        should_trigger = allow_trigger and not already_notified and count >= ALERT_FAIL_NOTIFY_THRESHOLD
        needs_pending_rebuild = already_notified and not pending_exists
        return count, should_trigger, needs_pending_rebuild

    count, should_trigger, needs_pending_rebuild = _build_alert_step(directory, bump)
    if should_trigger or needs_pending_rebuild:
        write_atomic(pending_path, {
            "alertKey": alert_key,
            "at": now,
            "deliver_to": deliver_to,
            "target_device": target_device,
            "target_session": target_session,
            "message": message,
            "ref": ref,
            "root": root,
            "error": error_code,
            "consecutive_failures": count,
            "status": "pending",
        })

        def mark_notified(states: dict[str, Any]) -> None:
            entry = states.get(alert_key)
            if isinstance(entry, dict):
                entry["notified"] = True
                entry["pending_file"] = pending_path.name

        _build_alert_step(directory, mark_notified)
        if should_trigger and alert_failures is not None:
            alert_failures.append({
                "alert_key": alert_key,
                "ref": ref,
                "root": root,
                "error": error_code,
                "consecutive_failures": count,
                "pending_file": pending_path.name,
            })
    return count, should_trigger, pending_path.exists()


def clear_build_alert_failure(directory: Path, alert_key: str, *, flushed_at: float | None = None) -> None:
    def update(states: dict[str, Any]) -> None:
        if flushed_at is not None:
            states[alert_key] = {"flushed_at": flushed_at}
        else:
            states.pop(alert_key, None)

    if flushed_at is not None or (directory / BUILD_ALERT_STATE_FILE).exists():
        _build_alert_step(directory, update)
    try:
        _pending_alert_path(directory, alert_key).unlink(missing_ok=True)
    except OSError:
        pass


def was_recently_flushed_to_build(directory: Path, alert_key: str, now: float) -> bool:
    """同一 alertKey 在 24 小时内已由待送达补发成功送达 BUILD 时返回 True。"""
    if not (directory / BUILD_ALERT_STATE_FILE).exists():
        return False

    def check(states: dict[str, Any]) -> bool:
        entry = states.get(alert_key)
        if not isinstance(entry, dict):
            return False
        flushed_at = entry.get("flushed_at")
        if type(flushed_at) not in (int, float) or not math.isfinite(flushed_at):
            return False
        if 0 <= now - flushed_at < DEDUPE_SEC:
            return True
        if now - flushed_at >= DEDUPE_SEC and "count" not in entry and not entry.get("notified"):
            states.pop(alert_key, None)
        return False

    return bool(_build_alert_step(directory, check))


def prune_inactive_build_alert_failures(
    directory: Path, mode: str, active_keys_by_root: dict[str, set[str]],
) -> None:
    """本轮成功对账且不再到期的未落盘计数清零，保留仍有待送达文件的项。"""
    if not active_keys_by_root or not (directory / BUILD_ALERT_STATE_FILE).exists():
        return

    def prune(states: dict[str, Any]) -> None:
        for root, active_keys in active_keys_by_root.items():
            prefix = f"{mode}|{root}|"
            for alert_key in list(states):
                if alert_key.startswith(prefix) and alert_key not in active_keys:
                    if not _pending_alert_path(directory, alert_key).exists():
                        del states[alert_key]

    _build_alert_step(directory, prune)


def flush_pending_build_reports(
    client: Any,
    directory: Path,
    *,
    now: float,
    self_device: str | None,
    fixer_session: str | None,
    fixer_target: str | None,
    window: CreationWindow,
    log_path: Path,
    summary: dict[str, Any],
    cache: dict[str, Any] | None = None,
) -> tuple[set[str], set[str], bool]:
    """每轮先补发 to-build/pending-*.json 待送达记录，BUILD 可达补发成功即删除。"""
    flushed_keys: set[str] = set()
    attempted_keys: set[str] = set()
    cache_changed = False
    to_build_dir = directory / "to-build"
    if not to_build_dir.is_dir():
        return flushed_keys, attempted_keys, cache_changed
    for pending_path in sorted(to_build_dir.glob("pending-*.json")):
        try:
            record = json.loads(pending_path.read_text(encoding="utf-8"))
            if not isinstance(record, dict):
                raise ValueError("待送达记录格式错误")
            alert_key = record.get("alertKey")
            message = record.get("message")
            target_session = record.get("target_session")
            deliver_to = record.get("deliver_to") or ""
            if not all(isinstance(v, str) and v for v in (alert_key, message, target_session)):
                raise ValueError("待送达记录缺少必要字段")
        except (OSError, ValueError) as exc:
            append_log(log_path, {
                "at": now, "outcome": "BUILD 待送达记录损坏", "error": type(exc).__name__,
            })
            summary["logged"] += 1
            try:
                pending_path.rename(pending_path.with_suffix(f".json.corrupt-{time.time_ns()}"))
            except OSError:
                pass
            if cache is not None:
                for cached_key, cached_entry in cache.items():
                    if _pending_alert_path(directory, cached_key).name == pending_path.name:
                        if cached_entry.get("first_at") != PERMANENT and cached_entry.get("level", 0) >= 2:
                            cached_entry["level"] = 1
                            cache_changed = True
            continue

        attempted_keys.add(alert_key)
        target_device = record.get("target_device") if isinstance(record.get("target_device"), str) else None
        ref = str(record.get("ref") or "")
        root = str(record.get("root") or "")
        forward_to: str | None = None
        if target_device is not None and target_device != self_device:
            forward_msg = compose_forward_report(deliver_to or f"{target_device}::{target_session}", message)
            forward_to = deliver_to or f"{target_device}::{target_session}"
            if fixer_session:
                error = dispatch(client, fixer_session, forward_msg)
                actual_deliver_to = fixer_target or fixer_session
            else:
                title = format_fixer_title("上报", ref or alert_key, now)
                created_id, error = dispatch_new_fixer(client, window, forward_msg, title=title)
                if error == "RATE_LIMITED":
                    continue
                actual_deliver_to = format_created_fixer(created_id, self_device) if error is None else "NEW_FIXER_SESSION"
        else:
            error = dispatch(client, target_session, message)
            actual_deliver_to = deliver_to or target_session

        if error is None:
            try:
                pending_path.unlink(missing_ok=True)
            except OSError:
                pass
            clear_build_alert_failure(directory, alert_key, flushed_at=now)
            flushed_keys.add(alert_key)
            if cache is not None and alert_key in cache and cache[alert_key].get("first_at") != PERMANENT:
                if cache[alert_key].get("level", 0) < 2:
                    cache[alert_key]["level"] = 2
                    cache_changed = True
            log_row: dict[str, Any] = {
                "at": now, "outcome": "BUILD 待送达已补发", "alert_key": alert_key,
                "ref": ref, "root": root, "deliver_to": actual_deliver_to,
            }
            if forward_to:
                log_row["forward_to"] = forward_to
            append_log(log_path, log_row)
            summary["logged"] += 1
            summary["build_pending_flushed"] += 1
            continue

        fail_count, _, _ = record_build_alert_failure(
            directory,
            alert_key=alert_key,
            now=now,
            error_code=error,
            deliver_to=deliver_to or actual_deliver_to,
            target_device=target_device,
            target_session=target_session,
            message=message,
            ref=ref,
            root=root,
            alert_failures=summary["build_alert_failed"],
            allow_trigger=False,
        )
        log_row = {
            "at": now, "outcome": "BUILD 待送达补发未确认", "alert_key": alert_key,
            "ref": ref, "root": root, "deliver_to": actual_deliver_to,
            "error": error, "consecutive_failures": fail_count,
        }
        if forward_to:
            log_row["forward_to"] = forward_to
        append_log(log_path, log_row)
        summary["logged"] += 1
    return flushed_keys, attempted_keys, cache_changed

def run_once(*, client: Any, reconcile: Callable[[], dict[str, Any]] = run_reconcile, mode: str | None = None,
             now: float | None = None, directory: Path | None = None) -> dict[str, Any]:
    mode = mode or os.environ.get("APPROVE_EXEC_TICK_MODE") or "record"
    if mode not in {"record", "ring"}:
        raise TickError(f"APPROVE_EXEC_TICK_MODE 只能是 record 或 ring（当前：{mode}）")
    self_device = os.environ.get("APPROVE_EXEC_SELF_DEVICE")
    reconcile_devices = parse_reconcile_devices(os.environ.get("APPROVE_EXEC_RECONCILE_DEVICES"))
    reconcile_device_set = set(reconcile_devices)
    unreachable_reporter = reconcile_devices[0] if reconcile_devices else None
    fixer_target, fixer_session = resolve_local_fixer(os.environ.get("APPROVE_EXEC_FIXER_SESSION"), self_device)
    live_clock = now is None
    now = time.time() if live_clock else now
    directory = directory or state_dir()
    cache_path = directory / "doorbell.json"
    log_path = directory / "due-log.jsonl"
    cache = {
        key: entry
        for key, entry in read_cache(cache_path).items()
        if "|wake_owner|recovery:" in key or entry.get("waiting_fixer") or entry["first_at"] == PERMANENT or now - entry["first_at"] < DEDUPE_SEC
    }
    summary: dict[str, Any] = {
        "mode": mode, "roots": 0, "due": 0, "fresh": 0, "rung": 0, "skipped": 0,
        "device_unreachable": 0, "note_owner_unreachable": 0,
        "escalated_fixer": 0, "escalated_upper": 0,
        "fixer_missing": 0, "fixer_restored": 0, "fixer_unreachable_upper": 0,
        "no_upper": 0,
        "logged": 0, "lead_unreachable": [], "build_alert_failed": [], "build_pending_flushed": 0,
        "unreachable_targets": [],
    }
    window = CreationWindow(directory, None if live_clock else now)
    build_attempted_keys: set[str] = set()
    if mode == "ring":
        _, build_attempted_keys, cache_changed = flush_pending_build_reports(
            client, directory, now=now, self_device=self_device,
            fixer_session=fixer_session, fixer_target=fixer_target,
            window=window, log_path=log_path, summary=summary, cache=cache,
        )
        if cache_changed:
            write_atomic(cache_path, cache)
    result = reconcile()
    summary["parked"] = result.get("parked", 0)
    summary["cache_hits"] = result.get("cache_hits", 0)
    if "calls" in result:
        summary["calls"] = result["calls"]
    if "other_device_roots" in result:
        summary["other_device_roots"] = result["other_device_roots"]
    if result.get("skipped"):
        summary["skipped_roots"] = result["skipped"]
    if quota := result.get("rate_limit"):
        append_log(log_path, {"at": now, "mode": mode, "outcome": "rate_limit", **quota})
        summary["rate_limit"] = quota
        summary["logged"] += 1
        return summary
    if quotas := result.get("rate_limits"):
        summary["rate_limits"] = quotas
        for quota in quotas:
            append_log(log_path, {"at": now, "mode": mode, "outcome": "rate_limit", **quota})
            summary["logged"] += 1

    groups: dict[Any, list[tuple[str, dict[str, Any], dict[str, Any], Any, dict[str, Any]]]] = {}
    owner_addresses: dict[Any, None] = {}
    level1_escalations: list[tuple[str, dict[str, Any], dict[str, Any], dict[str, Any], float]] = []
    level2_escalations: list[tuple[str, dict[str, Any], dict[str, Any], dict[str, Any], float]] = []
    attempted: dict[Any, str | None] = {}
    fixer_unarchive_attempted = False
    fixer_unarchive_error: str | None = None
    active_keys_by_root: dict[str, set[str]] = {}
    children_by_root: dict[str, dict[str, dict[str, Any]]] = {}
    handled_keys: set[str] = set()

    def address(device: str | None, session: str | None, missing: str) -> tuple[str | None, str] | str:
        if not session:
            return missing
        return device or self_device, session

    def finish(items, target, message, outcome, **extra):
        target_str = format_target(target)
        if outcome == "device_unreachable" and target_str not in summary["unreachable_targets"]:
            summary["unreachable_targets"].append(target_str)
        for key, row, action, _, meta in items:
            append_log(log_path, {
                **row, "outcome": outcome, "deliver_to": target_str, "deliver_message": message, **extra,
            })
            summary["logged"] += 1
            if outcome in {"rung", "skipped", "device_unreachable", "note_owner_unreachable"}:
                summary[outcome] += 1
            if outcome == "lead_unreachable":
                summary["lead_unreachable"].append({"root": row["root"], "ref": row["ref"], "error": extra["error"]})
            if outcome != "retry_next_round":
                owner_note = _is_owner_note(action, row)
                early_delivered = outcome == "rung" and ("|wake_lead|early:" in key or "|wake_owner|draft:" in key)
                if early_delivered or (owner_note and outcome in {"recorded", "rung"}):
                    cache[key] = {"level": 0, "first_at": float(PERMANENT)}
                elif outcome in ("rung", "delivery_unknown") and not _is_fallback_note(row, meta):
                    cache[key] = _make_cache_entry(0, now, meta)
                else:
                    # recorded / skipped / device_unreachable / lead_unreachable / note_owner_unreachable 不再逐级升级
                    cache[key] = _make_cache_entry(2, now, meta)

    def queue_lead(key, row, lead, owner_error, meta):
        lead_action = {**row, "action": "wake_lead", "reason": f"执行会话送不到：{owner_error}。{row.get('reason', '')}"}
        fallback_meta = {
            **meta,
            "role": "lead",
            "target": lead,
            "upper": meta.get("acceptor"),
            "to_build": True,
            "fallback_to_lead": True,
            "fallback_error": owner_error,
        }
        groups.setdefault(lead, []).append((key, row, lead_action, None, fallback_meta))

    def send_unstick(key: str, row: dict[str, Any], action: dict[str, Any], meta: dict[str, Any], first_at: float) -> None:
        target_addr = format_target(meta["target"])
        upper = meta["upper"]
        upper_addr = format_target(upper) if upper else None
        message = compose_unstick(
            target_addr, action, role=meta["role"], upper_addr=upper_addr, first_at=first_at,
            on_demand=not fixer_session,
        )
        done_level = 2 if _is_fallback_note(row, meta) else 1
        owner_note = action["action"] == "wake_owner" and "|note|" in row["key"]
        if not fixer_session:
            title = format_fixer_title("疏通", str(action["ref"]), now)
            created_id, error = dispatch_new_fixer(client, window, message, title=title)
            if error is None:
                deliver_to = format_created_fixer(created_id, self_device)
                append_log(log_path, {
                    **row, "outcome": "escalated_fixer", "escalation_level": 1,
                    "deliver_to": deliver_to, "forward_to": target_addr, "deliver_message": message,
                })
                summary["logged"] += 1
                summary["escalated_fixer"] += 1
                cache[key] = {"level": 0, "first_at": float(PERMANENT)} if owner_note else _make_cache_entry(done_level, first_at, meta)
                return
            if error == "RATE_LIMITED":
                cache[key]["waiting_fixer"] = True
                return
            outcome = "fixer_unreachable" if error in PERMANENT_CREATE_ERRORS else "retry_next_round"
            append_log(log_path, {
                **row, "outcome": outcome, "escalation_level": 1,
                "deliver_to": "NEW_FIXER_SESSION", "forward_to": target_addr, "deliver_message": message,
                "error": error,
            })
            summary["logged"] += 1
            if outcome != "retry_next_round":
                cache[key] = _make_cache_entry(done_level, first_at, meta)
            return
        error = dispatch(client, fixer_session, message)
        if error is None:
            append_log(log_path, {
                **row, "outcome": "escalated_fixer", "escalation_level": 1,
                "deliver_to": fixer_target, "forward_to": target_addr, "deliver_message": message,
            })
            summary["logged"] += 1
            summary["escalated_fixer"] += 1
            cache[key] = {"level": 0, "first_at": float(PERMANENT)} if owner_note else _make_cache_entry(done_level, first_at, meta)
            return
        extra: dict[str, Any] = {}
        if error == "ARCHIVED":
            nonlocal fixer_unarchive_attempted, fixer_unarchive_error
            if not fixer_unarchive_attempted:
                fixer_unarchive_attempted = True
                fixer_unarchive_error = unarchive(client, fixer_session)
            unarchive_error = fixer_unarchive_error
            if unarchive_error is None:
                retry_error = dispatch(client, fixer_session, message)
                if retry_error is None:
                    append_log(log_path, {
                        **row, "outcome": "fixer_restored", "escalation_level": 1,
                        "deliver_to": fixer_target, "forward_to": target_addr, "deliver_message": message,
                    })
                    summary["logged"] += 1
                    summary["escalated_fixer"] += 1
                    summary["fixer_restored"] += 1
                    cache[key] = {"level": 0, "first_at": float(PERMANENT)} if owner_note else _make_cache_entry(done_level, first_at, meta)
                    return
                extra["retry_error"] = retry_error
            else:
                extra["unarchive_error"] = unarchive_error
            if isinstance(upper, tuple) and (upper[0] is None or upper[0] == self_device):
                upper_error = dispatch(client, upper[1], message)
                if upper_error is None:
                    append_log(log_path, {
                        **row, "outcome": "fixer_unreachable_upper", "escalation_level": 1,
                        "deliver_to": upper_addr, "forward_to": target_addr, "deliver_message": message,
                        "error": error, **extra,
                    })
                    summary["logged"] += 1
                    summary["escalated_upper"] += 1
                    summary["fixer_unreachable_upper"] += 1
                    cache[key] = _make_cache_entry(done_level, first_at, meta)
                    return
                if upper_error not in UNDELIVERABLE:
                    append_log(log_path, {
                        **row, "outcome": "retry_next_round", "escalation_level": 1,
                        "deliver_to": upper_addr, "forward_to": target_addr, "deliver_message": message,
                        "error": upper_error, **extra,
                    })
                    summary["logged"] += 1
                    return
                extra["upper_error"] = upper_error
        outcome = "fixer_unreachable" if error in UNDELIVERABLE else "retry_next_round"
        append_log(log_path, {
            **row, "outcome": outcome, "escalation_level": 1,
            "deliver_to": fixer_target, "forward_to": target_addr, "deliver_message": message,
            "error": error, **extra,
        })
        summary["logged"] += 1
        if outcome != "retry_next_round":
            cache[key] = _make_cache_entry(done_level, first_at, meta)

    def send_upper(key: str, row: dict[str, Any], action: dict[str, Any], meta: dict[str, Any], first_at: float) -> None:
        if meta["to_build"] and (key in build_attempted_keys or was_recently_flushed_to_build(directory, key, now)):
            cache[key] = _make_cache_entry(2, first_at, meta)
            return
        target_addr = format_target(meta["target"])
        upper = meta["upper"]
        if upper is None or upper in {"NO_LEAD_SESSION", "NO_UPPER_SESSION"}:
            append_log(log_path, {
                **row, "outcome": "no_upper", "escalation_level": 2,
                "deliver_to": "NO_UPPER_SESSION", "deliver_message": "",
            })
            summary["logged"] += 1
            summary["no_upper"] += 1
            cache[key] = _make_cache_entry(2, first_at, meta)
            return
        upper_addr = format_target(upper)
        body = compose_escalate(target_addr, action, root=meta["root"], to_build=meta["to_build"], first_at=first_at)
        if isinstance(upper, str):
            append_log(log_path, {
                **row, "outcome": "upper_unreachable", "escalation_level": 2,
                "deliver_to": upper_addr, "deliver_message": body, "error": upper,
            })
            summary["logged"] += 1
            cache[key] = _make_cache_entry(2, first_at, meta)
            return
        upper_device, upper_session = upper
        if upper_device is not None and upper_device != self_device:
            forward_msg = compose_forward_report(upper_addr, body)
            if fixer_session:
                error = dispatch(client, fixer_session, forward_msg)
                deliver_to = fixer_target
                permanent_errors = UNDELIVERABLE
            else:
                title = format_fixer_title("上报", str(action["ref"]), now)
                created_id, error = dispatch_new_fixer(client, window, forward_msg, title=title)
                deliver_to = format_created_fixer(created_id, self_device) if error is None else "NEW_FIXER_SESSION"
                if error == "RATE_LIMITED":
                    return
                permanent_errors = PERMANENT_CREATE_ERRORS
            if error is None:
                if meta["to_build"]:
                    clear_build_alert_failure(directory, key)
                append_log(log_path, {
                    **row, "outcome": "escalated_upper", "escalation_level": 2,
                    "deliver_to": deliver_to, "forward_to": upper_addr, "deliver_message": forward_msg,
                })
                summary["logged"] += 1
                summary["escalated_upper"] += 1
                cache[key] = _make_cache_entry(2, first_at, meta)
                return
            outcome = "fixer_unreachable" if error in permanent_errors else "retry_next_round"
            extra_log: dict[str, Any] = {}
            triggered = False
            has_pending = False
            if meta["to_build"]:
                fail_count, triggered, has_pending = record_build_alert_failure(
                    directory,
                    alert_key=key,
                    now=now,
                    error_code=error,
                    deliver_to=upper_addr,
                    target_device=upper_device,
                    target_session=upper_session,
                    message=body,
                    ref=str(action["ref"]),
                    root=meta["root"],
                    alert_failures=summary["build_alert_failed"],
                )
                extra_log.update(alert_key=key, consecutive_failures=fail_count)
            append_log(log_path, {
                **row, "outcome": outcome, "escalation_level": 2,
                "deliver_to": deliver_to, "forward_to": upper_addr, "deliver_message": forward_msg,
                "error": error, **extra_log,
            })
            summary["logged"] += 1
            # 固定 APPROVE_EXEC_FIXER_SESSION 遇 UNDELIVERABLE 须保持 level 2 不重试（受 test_tick_continuation.py 基线约束）；
            # 默认按需新建跨机上报路径（无固定 fixer_session）遇永久类错误仍走满 3 轮留痕补发，不吞 BUILD 告警。
            if (not (meta["to_build"] and not fixer_session) and outcome != "retry_next_round") or triggered or has_pending:
                cache[key] = _make_cache_entry(2, first_at, meta)
            return
        error = dispatch(client, upper_session, body)
        if error is None:
            if meta["to_build"]:
                clear_build_alert_failure(directory, key)
            append_log(log_path, {
                **row, "outcome": "escalated_upper", "escalation_level": 2,
                "deliver_to": upper_addr, "deliver_message": body,
            })
            summary["logged"] += 1
            summary["escalated_upper"] += 1
            cache[key] = _make_cache_entry(2, first_at, meta)
            return
        outcome = "upper_unreachable" if error in UNDELIVERABLE else "retry_next_round"
        extra_log = {}
        triggered = False
        has_pending = False
        if meta["to_build"]:
            fail_count, triggered, has_pending = record_build_alert_failure(
                directory,
                alert_key=key,
                now=now,
                error_code=error,
                deliver_to=upper_addr,
                target_device=upper_device,
                target_session=upper_session,
                message=body,
                ref=str(action["ref"]),
                root=meta["root"],
                alert_failures=summary["build_alert_failed"],
            )
            extra_log.update(alert_key=key, consecutive_failures=fail_count)
        append_log(log_path, {
            **row, "outcome": outcome, "escalation_level": 2,
            "deliver_to": upper_addr, "deliver_message": body, "error": error, **extra_log,
        })
        summary["logged"] += 1
        if (not meta["to_build"] and outcome != "retry_next_round") or triggered or has_pending:
            cache[key] = _make_cache_entry(2, first_at, meta)

    def deliver(target, items):
        message = compose_group([action for _, _, action, _, _ in items])
        if mode == "record":
            finish(items, target, message, "recorded")
            return
        if isinstance(target, str):
            error = target
        else:
            device, session = target
            if device is not None and device != self_device:
                if fixer_session:
                    for key, row, action, _, meta in items:
                        send_unstick(key, row, action, meta, now)
                    return
                fallback_items = [item for item in items if item[4].get("fallback_to_lead")]
                if fallback_items:
                    other_items = [item for item in items if not item[4].get("fallback_to_lead")]
                    target_addr = format_target(target)
                    fallback_msg = compose_forward_report(
                        target_addr,
                        compose_group([action for _, _, action, _, _ in fallback_items]),
                    )
                    title = format_fixer_title("上报", str(fallback_items[0][2]["ref"]), now)
                    created_id, err = dispatch_new_fixer(client, window, fallback_msg, title=title)
                    if err == "RATE_LIMITED":
                        pass  # 保留待转报项，不影响同组其他定向投递。
                    elif err is None:
                        finish(
                            fallback_items,
                            format_created_fixer(created_id, self_device),
                            fallback_msg,
                            "rung",
                            forward_to=target_addr,
                        )
                    else:
                        outcome = "fixer_unreachable" if err in PERMANENT_CREATE_ERRORS else "retry_next_round"
                        finish(
                            fallback_items,
                            "NEW_FIXER_SESSION",
                            fallback_msg,
                            outcome,
                            forward_to=target_addr,
                            error=err,
                        )
                    if not other_items:
                        return
                    items = other_items
                    message = compose_group([action for _, _, action, _, _ in items])
                if reconcile_device_set and device not in reconcile_device_set and self_device == unreachable_reporter:
                    finish(
                        items, target, message, "device_unreachable",
                        error="UNRECONCILED_DEVICE",
                        detail="device_unreachable: UNRECONCILED_DEVICE（目标设备不在对账设备集合中，定时脚本不能跨机叫醒）",
                    )
                    return
                detail = "skipped: OTHER_DEVICE"
                if not self_device:
                    detail += "（缺 APPROVE_EXEC_SELF_DEVICE）"
                elif items and all(meta.get("role") == "owner" for _, _, _, _, meta in items):
                    alias = next((meta.get("device_alias") for _, _, _, _, meta in items if meta.get("device_alias")), None)
                    detail = f"skipped: OTHER_DEVICE（执行会话在 {alias or device}）"
                finish(items, target, message, "skipped", error="OTHER_DEVICE", skipped="OTHER_DEVICE", detail=detail)
                return
            previous_error = attempted.get(target)
            if previous_error is not None:
                error = previous_error
            else:
                recovery = [item for item in items if "|wake_owner|recovery:" in item[0]]
                if recovery:
                    # 先占用原缓存键。派发期间退出时无法确认是否已入队，下一轮只核实，不补发。
                    for key, _, _, _, meta in recovery:
                        cache[key] = _make_cache_entry(0, now, {**meta, "delivery": "pending"})
                    write_atomic(cache_path, cache)
                    receipt = {"delivery": "unknown"}
                    error = attempted[target] = dispatch(client, session, message, receipt)
                    for _, row, _, _, meta in recovery:
                        meta.update(receipt)
                        row.update(receipt)
                    if error and error not in UNDELIVERABLE:
                        # 未知送达不能当作失败重发。保留首轮时间，沿原 20/40 分钟链路核实。
                        finish(recovery, target, message, "delivery_unknown", error=error)
                        items = [item for item in items if item not in recovery]
                        if not items:
                            return
                else:
                    error = attempted[target] = dispatch(client, session, message)

        if error is None:
            finish(items, target, message, "rung")
            return
        note_unreachable_items = []
        lead_items = []
        for key, row, action, lead, meta in items:
            if _is_owner_note(action, row) and error in UNDELIVERABLE | {"NO_OWNER_SESSION"}:
                note_unreachable_items.append((key, row, action, lead, meta))
            elif lead is not None:
                queue_lead(key, row, lead, error, meta)
            else:
                lead_items.append((key, row, action, lead, meta))
        if note_unreachable_items:
            finish(note_unreachable_items, target, message, "note_owner_unreachable", error=error)
        if lead_items:
            outcome = "lead_unreachable" if error in UNDELIVERABLE | {"NO_LEAD_SESSION", "LINUX_GATEWAY"} else "retry_next_round"
            finish(lead_items, target, message, outcome, error=error)

    for run in result.get("runs", []):
        summary["roots"] += 1
        root = run["root"]
        active_keys = active_keys_by_root.setdefault(root, set())
        is_direct = run.get("mode") == "direct"
        children_by_ref = {c["ref"]: c for c in run.get("children", [])}
        children_by_root.setdefault(root, {}).update(children_by_ref)
        lead_device, lead_session = split_address(run.get("lead_session"))
        if lead_session == "skip-peer-reconcile" or (lead_session and lead_session.startswith("local:") and "@" in lead_session):
            lead_device, lead_session = None, None
        lead = address(lead_device, lead_session, "NO_LEAD_SESSION")
        ring_lead = "LINUX_GATEWAY" if lead_session and lead_device in LINUX_GATEWAYS else lead
        acceptor_device, acceptor_session = split_address(run.get("acceptor_session"))
        acceptor_addr = address(acceptor_device, acceptor_session, "NO_UPPER_SESSION") if acceptor_session else None
        if acceptor_session and acceptor_device in LINUX_GATEWAYS:
            acceptor_addr = "LINUX_GATEWAY"

        for action in run.get("due", []):
            summary["due"] += 1
            # 两种模式的去重键分开：只记不敲时记过的动作，切到敲门模式后照常敲。
            key = f"{mode}|{root}|{action['key']}"
            active_keys.add(key)
            if key in handled_keys:
                continue
            handled_keys.add(key)
            row = {"at": now, "root": root, **action, "mode": mode}

            owner_alias = None
            if action.get("target") != "owner":
                role = "lead"
                target = lead if mode == "record" else ring_lead
                upper = acceptor_addr
                to_build = True
                fallback_lead = None
            else:
                role = "owner"
                child = children_by_ref.get(action["ref"]) or {}
                owner_device, owner_session = split_address(child.get("session"))
                owner_device = owner_device or child.get("device")
                owner_alias = child.get("device_alias")
                if (
                    owner_session
                    and owner_session.startswith("local:")
                    and (owner_device is None or owner_device == self_device)
                    and (owner_alias is None or owner_device == self_device)
                ):
                    owner_session = None
                resolved_owner_device = owner_device or owner_alias or lead_device
                target = address(resolved_owner_device, owner_session, "NO_OWNER_SESSION")
                direct_owner = is_direct or (owner_session is not None and format_target(target) == format_target(lead))
                if direct_owner:
                    upper = acceptor_addr
                    to_build = True
                    fallback_lead = None
                else:
                    upper = ring_lead if lead_session else None
                    to_build = False
                    fallback_lead = ring_lead

            meta = {
                "role": role,
                "target": target,
                "upper": upper,
                "acceptor": acceptor_addr,
                "to_build": to_build,
                "root": root,
                **({"device_alias": owner_alias} if owner_alias else {}),
            }
            cached = cache.get(key)
            if cached is not None:
                if mode != "ring" or cached["first_at"] == PERMANENT:
                    continue
                if cached.get("delivery"):
                    meta["delivery"] = row["delivery"] = cached["delivery"]
                elapsed = now - cached["first_at"]
                if cached.get("fallback_to_lead"):
                    fallback_error = cached.get("fallback_error")
                    lead_reason = (
                        f"执行会话送不到：{fallback_error}。{action.get('reason', '')}"
                        if fallback_error
                        else str(action.get("reason", ""))
                    )
                    escalate_action = {**action, "action": "wake_lead", "reason": lead_reason}
                    escalate_meta = {
                        **meta,
                        "role": "lead",
                        "target": ring_lead,
                        "upper": acceptor_addr,
                        "to_build": True,
                        "fallback_to_lead": True,
                        **({"fallback_error": fallback_error} if fallback_error else {}),
                    }
                else:
                    escalate_action = action
                    escalate_meta = meta
                if cached.pop("waiting_fixer", False):
                    # 额度等待不占用修复员处置时间，成功派出后再给足升级窗口。
                    level1_escalations.append((key, row, escalate_action, escalate_meta, now - ESCALATE_FIXER_SEC))
                elif cached["level"] < 2 and elapsed >= ESCALATE_UPPER_SEC:
                    level2_escalations.append((key, row, escalate_action, escalate_meta, cached["first_at"]))
                elif cached["level"] < 1 and elapsed >= ESCALATE_FIXER_SEC:
                    level1_escalations.append((key, row, escalate_action, escalate_meta, cached["first_at"]))
                continue

            summary["fresh"] += 1
            if action.get("target") == "build":
                # BUILD 按首行识别独立单，不能合并成通用对账摘要。
                deliver(target, [(key, row, action, None, meta)])
            elif action.get("target") != "owner":
                groups.setdefault(target, []).append((key, row, action, None, meta))
            elif mode == "record":
                groups.setdefault(target, []).append((key, row, action, None, meta))
            elif isinstance(target, tuple):
                groups.setdefault(target, []).append((key, row, action, fallback_lead, meta))
                owner_addresses[target] = None
            elif fallback_lead is not None and not _is_owner_note(action, row):
                queue_lead(key, row, fallback_lead, "NO_OWNER_SESSION", meta)
            else:
                groups.setdefault(target, []).append((key, row, action, None, meta))

    for target in owner_addresses:
        deliver(target, groups.pop(target))
    for target, items in groups.items():
        deliver(target, items)
    for key, row, action, meta, first_at in level1_escalations:
        send_unstick(key, row, action, meta, first_at)
    for key, row, action, meta, first_at in level2_escalations:
        send_upper(key, row, action, meta, first_at)

    # 只清理本轮成功对账过的总 issue 里不再到期的键；读失败或限流跳过的总 issue 保留原缓存继续算升级。
    # 讨论数读取失败（缺失 unresolved_review_threads）时保留该子单未解决讨论键，避免接口恢复后重复叫醒（#1066）。
    def _preserve_unknown_thread_key(cached_key: str, prefix: str, root_children: dict[str, dict[str, Any]]) -> bool:
        parts = cached_key[len(prefix):].split("|", 2)
        if len(parts) == 3 and parts[2].startswith("recovery:"):
            return bool(root_children.get(parts[0], {}).get("recovery_unknown"))
        if len(parts) != 3 or not parts[2].startswith("unresolved_threads:"):
            return False
        child = root_children.get(parts[0])
        if not child or child.get("stage") in ("closed", "merged"):
            return False
        return "unresolved_review_threads" not in child

    for root, active_keys in active_keys_by_root.items():
        prefix = f"{mode}|{root}|"
        root_children = children_by_root.get(root, {})
        for cached_key in list(cache):
            if (
                cached_key.startswith(prefix)
                and cache[cached_key]["first_at"] != PERMANENT
                and cached_key not in active_keys
                and not _preserve_unknown_thread_key(cached_key, prefix, root_children)
            ):
                del cache[cached_key]
    prune_inactive_build_alert_failures(directory, mode, active_keys_by_root)

    write_atomic(cache_path, cache)
    if window.logged:
        summary["logged"] += 1
    return summary


def main() -> None:
    try:
        if os.environ.get("CINDY_SCRIPT_PROTOCOL") != "1" and os.environ.get("XDT_MAKER_SCRIPT_PROTOCOL") != "1":
            raise TickError("必须在 Cindy 定时任务的脚本模式下运行（缺 CINDY_SCRIPT_PROTOCOL），拒绝空跑")
        from cindy_script import DuplexClient  # noqa: PLC0415 — 只在真跑时接管 stdout

        client = DuplexClient()
        client._ensure_started()
        mode = os.environ.get("APPROVE_EXEC_TICK_MODE") or "record"
        if mode == "ring":
            capabilities = client.call("host.capabilities", {})
            granted = capabilities.get("granted", []) if isinstance(capabilities, dict) else []
            if "sessions.dispatch" not in granted:
                raise TickError("宿主没有授予 sessions.dispatch，ring 模式无法叫醒会话")
        summary = run_once(client=client, mode=mode)
        client.emit_complete(json.dumps(summary, ensure_ascii=False, separators=(",", ":")))
        if summary["lead_unreachable"] or summary["build_alert_failed"]:
            if summary["build_alert_failed"]:
                refs = "、".join(dict.fromkeys(str(item["ref"]) for item in summary["build_alert_failed"]))
                codes = "、".join(dict.fromkeys(str(item["error"]) for item in summary["build_alert_failed"]))
                print(
                    f"[reconcile-tick] BUILD 上报连续 3 轮失败（{refs}，错误码：{codes}），已落 to-build 待送达记录",
                    file=sys.stderr,
                )
            sys.exit(1)
    except TickError as exc:
        print(f"[reconcile-tick] {exc}", file=sys.stderr)
        sys.exit(2)


if __name__ == "__main__":
    main()
