#!/usr/bin/env python3
"""vs-tick.py：视频对账定时任务的外壳（Cindy 定时任务脚本模式，cindy-script/1 协议，不调模型）。

每轮：
1. 运行 `node scripts/vs-reconcile.mjs`，拿到各片子的到期动作（纯计算，只读）；
2. 用门铃缓存记每个动作的叫醒级别与首次时间：第 0 分钟叫醒目标（level 0），
   第 20 分钟仍到期交本机修复员疏通（level 1），第 40 分钟仍到期往上报一层（level 2）；
   每级只发 1 次，24 小时内不重复；期限表里标「只 1 次」的动作永久只发 1 次；
3. 每个动作写一行 `due-log.jsonl`。

两条硬规矩：
- 只叫醒本机会话。目标会话的设备号不是本机（或未知）时，不调用 sessions.dispatch 叫它，
  直接记一行 level 2 上报（ring 模式下上报给本机的上一层，上一层也不在本机就只记日志）。
- `record` 模式（默认）只记日志，绝不调用 sessions.dispatch，也不调用任何宿主方法。

环境变量：
  VIDEO_STUDIO_TICK_MODE      record | ring（默认 record）
  VIDEO_STUDIO_SELF_DEVICE    本机设备号（必填，由定时任务传入，不写进代码）
  VIDEO_STUDIO_FILMS_ROOT     片子根目录，逗号分隔（传给 vs-reconcile.mjs）
  VIDEO_STUDIO_DIRECTOR_DEVICE 只写会话号的地址默认所在的设备（可选；缺省读本机配置 device_ids["m4-pro"]）
  VIDEO_STUDIO_BUILD_SESSION  BUILD 会话（导演的上一层；可选）
  VIDEO_STUDIO_FIXER_SESSION  常驻修复员会话（可选；未设时按需新建一次性静默修复员会话）
  VIDEO_STUDIO_QUEUE_TIMEOUT_MIN 排队超时分钟数（可选，默认 30）
  VIDEO_STUDIO_STATE_DIR      状态目录（默认 ~/.local/state/video-studio）
"""
from __future__ import annotations

import itertools
import json
import os
import subprocess
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import IO, Any, Callable

SKILL_ROOT = Path(__file__).resolve().parents[1]
RECONCILE = SKILL_ROOT / "scripts" / "vs-reconcile.mjs"

DEDUPE_SEC = 24 * 3600
ESCALATE_FIXER_SEC = 20 * 60
ESCALATE_UPPER_SEC = 40 * 60
PERMANENT = -1.0
UNDELIVERABLE = {"ARCHIVED", "DELETED", "NOT_FOUND", "AGENT_NOT_READY"}
SHANGHAI_TZ = timezone(timedelta(hours=8))
LEVEL_WAKE, LEVEL_UNSTICK, LEVEL_REPORT = 0, 1, 2

PROTOCOL = "cindy-script/1"
SUPPORTED_PROTOCOLS = {PROTOCOL, "xdt-maker-script/1"}


class TickError(RuntimeError):
    pass


# ---------------------------------------------------------------- cindy-script/1 客户端
# 写法参考 approve-exec 的 scripts/lib/cindy_script.py（按「不跨技能引用」的约定复制精简版到这里）。
class RpcError(Exception):
    def __init__(self, code: str, message: str):
        self.code = code
        self.message = message
        super().__init__(f"{code}: {message}" if code else message)


class DuplexClient:
    """向 stdout 写协议帧，从 stdin 读宿主回复。stdout 只留给协议，其余输出改道 stderr。"""

    def __init__(self, reader: IO[str] | None = None, writer: IO[str] | None = None):
        self._reader = reader if reader is not None else sys.stdin
        if reader is None and hasattr(self._reader, "reconfigure"):
            self._reader.reconfigure(encoding="utf-8")
        self._ids = itertools.count(1)
        self.context: dict[str, Any] = {}
        self._started = False
        self._write_protocol = PROTOCOL
        if writer is not None:
            self._writer = writer
            self._owns_stdout = False
        else:
            self._writer = sys.stdout
            self._owns_stdout = True

    def _hijack_stdout(self) -> None:
        if not self._owns_stdout:
            return
        sys.stdout.flush()
        protocol_fd = os.dup(1)
        os.dup2(2, 1)
        self._writer = os.fdopen(protocol_fd, "w", encoding="utf-8", newline="\n")
        self._owns_stdout = False

    def _read_frame(self) -> dict[str, Any]:
        while True:
            line = self._reader.readline()
            if line == "":
                raise RpcError("TRANSPORT_CLOSED", "host closed the script channel")
            if not line.strip():
                continue
            try:
                frame = json.loads(line)
            except json.JSONDecodeError:
                raise RpcError("BAD_FRAME", "host sent a non-JSON protocol frame") from None
            if frame.get("protocol") not in SUPPORTED_PROTOCOLS:
                raise RpcError("BAD_PROTOCOL", "unsupported script protocol version")
            return frame

    def start(self) -> None:
        if self._started:
            return
        self._hijack_stdout()
        frame = self._read_frame()
        if frame.get("type") != "start" or not isinstance(frame.get("context"), dict):
            raise RpcError("BAD_FRAME", "expected the host start frame")
        self._write_protocol = PROTOCOL if os.environ.get("CINDY_SCRIPT_PROTOCOL") == "1" else frame["protocol"]
        self.context = frame["context"]
        self._started = True

    def call(self, method: str, params: dict) -> Any:
        self.start()
        request_id = f"py-{next(self._ids)}"
        self._write_frame({"type": "call", "id": request_id, "method": method, "params": params})
        response = self._read_frame()
        if response.get("type") != "call_result" or response.get("id") != request_id:
            raise RpcError("BAD_FRAME", "unexpected host response frame")
        if response.get("ok") is True:
            return response.get("result")
        error = response.get("error") if isinstance(response.get("error"), dict) else {}
        raise RpcError(error.get("code", "INTERNAL"), error.get("message", "host call failed"))

    def emit_complete(self, result_text: str) -> None:
        self.start()
        self._write_frame({"type": "complete", "resultText": result_text, "primarySessionId": None})

    def _write_frame(self, frame: dict[str, Any]) -> None:
        self._writer.write(json.dumps({"protocol": self._write_protocol, **frame}, ensure_ascii=False) + "\n")
        self._writer.flush()


# ---------------------------------------------------------------- 工具函数
def state_dir() -> Path:
    raw = os.environ.get("VIDEO_STUDIO_STATE_DIR", "").strip()
    if raw:
        return Path(os.path.expanduser(raw))
    return Path.home() / ".local" / "state" / "video-studio"


def iso_utc(ts: float) -> str:
    return datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def read_cache(path: Path) -> dict[str, dict[str, Any]]:
    """门铃缓存读不到或坏了都当成空的。"""
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    if not isinstance(data, dict):
        return {}
    out: dict[str, dict[str, Any]] = {}
    for key, value in data.items():
        if not isinstance(key, str) or not isinstance(value, dict):
            continue
        level, first_at = value.get("level"), value.get("first_at")
        if level in (0, 1, 2) and not isinstance(level, bool) and isinstance(first_at, (int, float)) and not isinstance(first_at, bool):
            entry: dict[str, Any] = {"level": level, "first_at": float(first_at)}
            if value.get("once") is True:
                entry["once"] = True
            last_at = value.get("last_at")
            if isinstance(last_at, (int, float)) and not isinstance(last_at, bool):
                entry["last_at"] = float(last_at)
            out[key] = entry
    return out


def write_atomic(path: Path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(f".{path.name}.tmp-{os.getpid()}")
    temp.write_text(json.dumps(value, ensure_ascii=False, sort_keys=True) + "\n", encoding="utf-8")
    os.replace(temp, path)


def append_log(path: Path, row: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(row, ensure_ascii=False) + "\n")


def run_reconcile(at_iso: str, env: dict[str, str]) -> dict[str, Any]:
    command = ["node", str(RECONCILE), "--at", at_iso]
    queue_min = env.get("VIDEO_STUDIO_QUEUE_TIMEOUT_MIN", "").strip()
    if queue_min:
        command.extend(["--queue-timeout-min", queue_min])
    try:
        res = subprocess.run(command, capture_output=True, text=True, timeout=240, env=env)
    except (OSError, subprocess.SubprocessError) as exc:
        raise TickError(f"运行 vs-reconcile.mjs 失败：{exc}") from exc
    if res.returncode != 0:
        raise TickError(f"vs-reconcile.mjs 退出码 {res.returncode}: {res.stderr.strip()[:400]}")
    try:
        data = json.loads(res.stdout)
    except json.JSONDecodeError as exc:
        raise TickError(f"vs-reconcile.mjs 输出不是 JSON：{exc}") from exc
    if not isinstance(data, dict) or not isinstance(data.get("due"), list):
        raise TickError("vs-reconcile.mjs 输出缺少 due 列表")
    return data


def addr(device: str | None, session: str | None) -> str:
    if not session:
        return "无"
    return f"{device}::{session}" if device else session


def compose_wake(action: dict[str, Any]) -> str:
    scope = action.get("shot") or "全片"
    return "\n".join([
        f"视频对账：{action.get('film')} {scope} {action.get('action_zh') or action.get('action')}",
        str(action.get("reason") or ""),
        f"规则：{action.get('rule')}｜到期：{action.get('due_at')}",
    ])


def compose_group(actions: list[dict[str, Any]]) -> str:
    if len(actions) == 1:
        return compose_wake(actions[0])
    lines = [f"视频对账：本轮有 {len(actions)} 条提醒"]
    for a in actions:
        reason = " ".join(str(a.get("reason") or "").splitlines())
        lines.append(f"- {a.get('film')} {a.get('shot') or '全片'} {a.get('action_zh') or a.get('action')}：{reason}")
    return "\n".join(lines)


def compose_unstick(action: dict[str, Any], first_at: float) -> str:
    return "\n".join([
        f"视频对账：疏通 {addr(action.get('target_device'), action.get('target'))}",
        f"片子：{action.get('film')}",
        f"动作：{action.get('action')}（{action.get('action_zh')}）",
        f"角色：{action.get('role')}",
        f"上一层：{addr(action.get('upper_device'), action.get('upper'))}",
        f"首次叫醒：{iso_utc(first_at)}",
        f"原因：{' '.join(str(action.get('reason') or '').splitlines())}",
    ])


def compose_report(action: dict[str, Any], why: str, first_at: float | None) -> str:
    target = addr(action.get("target_device"), action.get("target"))
    head = (
        f"[视频] 事故或卡住 {action.get('film')}"
        if action.get("upper_role") == "build" or action.get("role") == "build"
        else f"视频对账：{action.get('film')} {action.get('shot') or '全片'} 上报"
    )
    return "\n".join([
        head,
        f"目标：{target}｜{why}",
        f"动作：{action.get('action')}（{action.get('action_zh')}）｜首次：{iso_utc(first_at) if first_at else '本轮'}",
        f"原因：{' '.join(str(action.get('reason') or '').splitlines())}",
    ])


class Tick:
    def __init__(self, *, client: Any, mode: str, self_device: str, now: float, directory: Path,
                 fixer: str | None):
        self.client = client
        self.mode = mode
        self.self_device = self_device
        self.now = now
        self.log_path = directory / "due-log.jsonl"
        self.fixer = fixer
        self.summary: dict[str, Any] = {
            "mode": mode, "due": 0, "fresh": 0, "rung": 0, "recorded": 0, "reported": 0,
            "unstuck": 0, "not_local": 0, "failed": 0, "logged": 0, "dispatch_calls": 0,
        }

    # 只有 ring 模式会走到这里；record 模式在调用前就返回了。
    def _dispatch(self, session: str, message: str, *, title: str | None = None) -> tuple[str | None, str | None]:
        if self.mode != "ring":
            raise TickError("record 模式禁止调用 sessions.dispatch")
        params: dict[str, Any] = {"message": message}
        if title is None:
            params["target_session_id"] = session
        else:
            params.update({"title": title, "silent": True})
        self.summary["dispatch_calls"] += 1
        try:
            receipt = self.client.call("sessions.dispatch", params)
        except Exception as exc:  # noqa: BLE001 — 按错误码分类
            return None, getattr(exc, "code", "") or "UNKNOWN"
        if not isinstance(receipt, dict) or receipt.get("ok") is False:
            code = str(receipt.get("code") or "BAD_RECEIPT") if isinstance(receipt, dict) else "BAD_RECEIPT"
            return None, code
        created = receipt.get("target_session_id") or receipt.get("session_id")
        return (created if isinstance(created, str) and created else session), None

    def is_local(self, device: str | None) -> bool:
        return bool(device) and device == self.self_device

    def log(self, action: dict[str, Any], *, level: int, ok: bool | None, outcome: str, **extra: Any) -> None:
        row = {
            "at": iso_utc(self.now),
            "film": action.get("film"),
            "self_device": self.self_device,
            "target_device": action.get("target_device"),
            "target": action.get("target"),
            "action": action.get("action"),
            "level": level,
            "ok": ok,
            "mode": self.mode,
            "rule": action.get("rule"),
            "key": action.get("key"),
            "outcome": outcome,
            **extra,
        }
        append_log(self.log_path, row)
        self.summary["logged"] += 1
        if ok is False:
            self.summary["failed"] += 1

    def fixer_deliver(self, message: str, kind: str, film: str) -> tuple[str | None, str | None]:
        if self.fixer:
            return self._dispatch(self.fixer, message)
        mmdd = datetime.fromtimestamp(self.now, tz=SHANGHAI_TZ).strftime("%m%d")
        return self._dispatch("", message, title=f"修复员 · 视频对账{kind} {film}丨{mmdd}")

    @staticmethod
    def _transient(error: str | None) -> bool:
        return error is not None and error not in UNDELIVERABLE

    def _sent(self, action: dict[str, Any], level: int, error: str | None, ok_outcome: str, fail_outcome: str,
              **extra: Any) -> bool:
        """记一行投递结果；返回 True 表示临时错误、调用方不要推进缓存，下一轮重试。"""
        retry = self._transient(error)
        outcome = ok_outcome if error is None else ("retry_next_round" if retry else fail_outcome)
        self.log(action, level=level, ok=error is None, outcome=outcome, **extra, **({"error": error} if error else {}))
        return retry

    def report(self, action: dict[str, Any], why: str, first_at: float | None) -> bool:
        """level 2：上报上一层。上一层不在本机或不存在时只记日志，不跨机叫醒。

        返回 True 表示投递遇到临时错误，调用方不写缓存，下一轮重试。"""
        self.summary["reported"] += 1
        upper_role = action.get("upper_role")
        upper, upper_device = action.get("upper"), action.get("upper_device")
        message = compose_report(action, why, first_at)
        base = {"reason_code": why}
        if self.mode == "record":
            self.log(action, level=LEVEL_REPORT, ok=None, outcome="recorded",
                     deliver_to=addr(upper_device, upper), message=message, **base)
            return False
        if action.get("role") == "build" or upper_role == "build":
            # 报 BUILD 一律经本机修复员转发（`视频对账：上报 <BUILD 地址>`）。
            build_addr = addr(upper_device, upper) if upper_role == "build" else addr(action.get("target_device"), action.get("target"))
            build_device = upper_device if upper_role == "build" else action.get("target_device")
            if not (upper if upper_role == "build" else action.get("target")):
                self.log(action, level=LEVEL_REPORT, ok=False, outcome="no_upper", deliver_to="无", message=message, **base)
                return False
            if not self.is_local(build_device):
                self.log(action, level=LEVEL_REPORT, ok=False, outcome="upper_not_local",
                         deliver_to=build_addr, message=message, **base)
                return False
            forward = f"视频对账：上报 {build_addr}\n{message}"
            delivered, error = self.fixer_deliver(forward, "上报", str(action.get("film")))
            return self._sent(action, LEVEL_REPORT, error, "reported", "report_failed",
                              deliver_to=addr(self.self_device, delivered) if delivered else "NEW_FIXER_SESSION",
                              forward_to=build_addr, message=forward, **base)
        if not upper:
            self.log(action, level=LEVEL_REPORT, ok=False, outcome="no_upper", deliver_to="无", message=message, **base)
            return False
        if not self.is_local(upper_device):
            self.log(action, level=LEVEL_REPORT, ok=False, outcome="upper_not_local",
                     deliver_to=addr(upper_device, upper), message=message, **base)
            return False
        _, error = self._dispatch(upper, message)
        return self._sent(action, LEVEL_REPORT, error, "reported", "report_failed",
                          deliver_to=addr(upper_device, upper), message=message, **base)

    def unstick(self, action: dict[str, Any], first_at: float) -> bool:
        """level 1：交本机修复员疏通。返回 True 表示临时错误，下一轮重试。"""
        self.summary["unstuck"] += 1
        message = compose_unstick(action, first_at)
        delivered, error = self.fixer_deliver(message, "疏通", str(action.get("film")))
        return self._sent(action, LEVEL_UNSTICK, error, "unstuck", "unstick_failed",
                          deliver_to=addr(self.self_device, delivered) if delivered else "NEW_FIXER_SESSION",
                          message=message)

    def wake_group(self, session: str, device: str, items: list[dict[str, Any]],
                   cache: dict[str, dict[str, Any]], *, repeat: bool = False) -> None:
        """level 0：叫醒本机目标。repeat=True 是「每 N 分钟再提醒」的重敲，只更新 last_at，不动升级级别。"""
        message = compose_group(items)
        _, error = self._dispatch(session, message)
        for action in items:
            key = f"{self.mode}|{action['key']}"
            once_flag = {"once": True} if action.get("once") else {}
            if error is None:
                self.summary["rung"] += 1
                self.log(action, level=LEVEL_WAKE, ok=True, outcome="rewoke" if repeat else "rung",
                         deliver_to=addr(device, session), message=message)
                if repeat:
                    cache[key]["last_at"] = self.now
                else:
                    cache[key] = {"level": LEVEL_WAKE, "first_at": self.now, "last_at": self.now, **once_flag}
            elif repeat and error in UNDELIVERABLE:
                # 目标已送不到（归档、删除等）：停止重敲；还没上报过就立即上报，上报成功后记到 level 2。
                self.log(action, level=LEVEL_WAKE, ok=False, outcome="undeliverable", deliver_to=addr(device, session),
                         message=message, error=error)
                cache[key].pop("last_at", None)
                if cache[key]["level"] < LEVEL_REPORT and not self.report(action, f"叫不醒：{error}", self.now):
                    cache[key]["level"] = LEVEL_REPORT
            elif repeat:
                # 重敲遇临时错误不改缓存：升级照常按首次时间走，下一轮再敲。
                self.log(action, level=LEVEL_WAKE, ok=False, outcome="retry_next_round", deliver_to=addr(device, session),
                         message=message, error=error)
            elif error in UNDELIVERABLE:
                self.log(action, level=LEVEL_WAKE, ok=False, outcome="undeliverable", deliver_to=addr(device, session),
                         message=message, error=error)
                if not self.report(action, f"叫不醒：{error}", self.now):
                    cache[key] = {"level": LEVEL_REPORT, "first_at": self.now, **once_flag}
            else:
                # 临时错误：不写缓存，下一轮重试。
                self.log(action, level=LEVEL_WAKE, ok=False, outcome="retry_next_round", deliver_to=addr(device, session),
                         message=message, error=error)


def run_once(*, client: Any, reconcile: Callable[[str, dict[str, str]], dict[str, Any]] = run_reconcile, mode: str | None = None,
             now: float | None = None, directory: Path | None = None, env: dict[str, str] | None = None) -> dict[str, Any]:
    env = dict(os.environ) if env is None else env
    mode = mode or env.get("VIDEO_STUDIO_TICK_MODE") or "record"
    if mode not in {"record", "ring"}:
        raise TickError(f"VIDEO_STUDIO_TICK_MODE 只能是 record 或 ring（当前：{mode}）")
    self_device = (env.get("VIDEO_STUDIO_SELF_DEVICE") or "").strip()
    if not self_device:
        raise TickError("缺 VIDEO_STUDIO_SELF_DEVICE（本机设备号由定时任务的环境变量传入）")
    fixer = (env.get("VIDEO_STUDIO_FIXER_SESSION") or "").strip() or None
    if fixer and "::" in fixer:
        fixer_device, fixer_session = fixer.split("::", 1)
        fixer = fixer_session if fixer_device == self_device else None
    now = time.time() if now is None else now
    directory = directory or state_dir()
    cache_path = directory / "doorbell.json"
    cache = {
        k: v for k, v in read_cache(cache_path).items()
        if v.get("once") or v["first_at"] == PERMANENT or now - v["first_at"] < DEDUPE_SEC
    }
    result = reconcile(iso_utc(now), env)
    tick = Tick(client=client, mode=mode, self_device=self_device, now=now, directory=directory, fixer=fixer)
    summary = tick.summary
    summary["films"] = result.get("films", [])
    if result.get("warnings"):
        summary["warnings"] = result["warnings"]

    active: set[str] = set()
    groups: dict[tuple[str, str], list[dict[str, Any]]] = {}
    repeats: dict[tuple[str, str], list[dict[str, Any]]] = {}
    for action in result["due"]:
        if not isinstance(action, dict) or not isinstance(action.get("key"), str):
            raise TickError("vs-reconcile.mjs 的动作缺少 key")
        summary["due"] += 1
        key = f"{mode}|{action['key']}"
        active.add(key)
        cached = cache.get(key)
        if cached is not None:
            if mode != "ring" or cached.get("once") or cached["first_at"] == PERMANENT:
                continue
            elapsed = now - cached["first_at"]
            if cached["level"] < LEVEL_REPORT and elapsed >= ESCALATE_UPPER_SEC:
                if not tick.report(action, "叫醒 40 分钟仍到期", cached["first_at"]):
                    cached["level"] = LEVEL_REPORT
                continue
            if cached["level"] < LEVEL_UNSTICK and elapsed >= ESCALATE_FIXER_SEC:
                if not tick.unstick(action, cached["first_at"]):
                    cached["level"] = LEVEL_UNSTICK
                continue
            # 期限表写了「之后每 N 分钟」的动作：目标在本机就按间隔再敲一次（升级仍按首次时间算）。
            repeat_sec = action.get("repeat_sec")
            target, device = action.get("target"), action.get("target_device")
            if (
                isinstance(repeat_sec, (int, float)) and repeat_sec > 0
                and "last_at" in cached and now - cached["last_at"] >= repeat_sec
                and target and tick.is_local(device) and action.get("role") != "build"
            ):
                repeats.setdefault((device, target), []).append(action)
            continue

        summary["fresh"] += 1
        target, device = action.get("target"), action.get("target_device")
        once_flag = {"once": True} if action.get("once") else {}
        if not target or not tick.is_local(device):
            # 不是本机（或不知道在哪台）：绝不叫醒，直接记 level 2 上报。
            summary["not_local"] += 1
            if not tick.report(action, "目标会话不在本机，不跨机叫醒" if target else "没有目标会话", None):
                cache[key] = {"level": LEVEL_REPORT, "first_at": now, **once_flag}
            continue
        if action.get("role") == "build":
            # 找 BUILD 的动作（交片验收超时）按期限表经本机修复员上报，不直接敲 BUILD。
            if not tick.report(action, "经修复员上报 BUILD", None):
                cache[key] = {"level": LEVEL_REPORT, "first_at": now, **once_flag}
            continue
        if mode == "record":
            summary["recorded"] += 1
            tick.log(action, level=LEVEL_WAKE, ok=None, outcome="recorded",
                     deliver_to=addr(device, target), message=compose_wake(action))
            cache[key] = {"level": LEVEL_WAKE, "first_at": now, **once_flag}
            continue
        groups.setdefault((device, target), []).append(action)

    for (device, session), items in groups.items():
        tick.wake_group(session, device, items, cache)
    for (device, session), items in repeats.items():
        tick.wake_group(session, device, items, cache, repeat=True)

    if mode == "ring":
        import runpy
        shared = runpy.run_path(str(SKILL_ROOT.parent / "approve-exec/scripts/reconcile-tick.py"))
        notified = {sid for _, sid in (*groups, *repeats)}
        jobs = [j for j in result.get("watch", []) if j["address"].split("::")[-1] not in notified]
        summary["watch"] = shared["watch_sessions"](client, jobs, directory, now, self_device)

    # 只清理本轮不再到期的键；「只 1 次」的键永久保留。
    for key in list(cache):
        if key.startswith(f"{mode}|") and key not in active and not cache[key].get("once"):
            del cache[key]
    write_atomic(cache_path, cache)
    return summary


def main() -> None:
    try:
        if os.environ.get("CINDY_SCRIPT_PROTOCOL") != "1" and os.environ.get("XDT_MAKER_SCRIPT_PROTOCOL") != "1":
            raise TickError("必须在 Cindy 定时任务的脚本模式下运行（缺 CINDY_SCRIPT_PROTOCOL），拒绝空跑")
        client = DuplexClient()
        client.start()
        mode = os.environ.get("VIDEO_STUDIO_TICK_MODE") or "record"
        if mode == "ring":
            capabilities = client.call("host.capabilities", {})
            granted = capabilities.get("granted", []) if isinstance(capabilities, dict) else []
            if "sessions.dispatch" not in granted:
                raise TickError("宿主没有授予 sessions.dispatch，ring 模式无法叫醒会话")
        summary = run_once(client=client, mode=mode)
        client.emit_complete(json.dumps(summary, ensure_ascii=False, separators=(",", ":")))
    except (TickError, RpcError) as exc:
        print(f"[vs-tick] {exc}", file=sys.stderr)
        sys.exit(2)


if __name__ == "__main__":
    main()
