#!/usr/bin/env python3
"""Cindy script-mode patrol: nudge PR authors blocked by the Mivo format gate.

Runs mivo-author-nudge.mjs (read-only GitHub), hands each group-message request
to the teammate session that posts as the teammate, reports missing author-map
entries to the BUILD session, and writes dedupe state only after
sessions.dispatch confirms acceptance by the intended session, not group delivery.
"""
from __future__ import annotations

import importlib.util
import json
import tempfile
import os
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent


def node_path() -> str:
    configured = os.environ.get("MIVO_NODE_BIN")
    if configured:
        return configured
    discovered = shutil.which("node")
    if discovered:
        return discovered
    raise RuntimeError("node executable not found; set MIVO_NODE_BIN")


def _import_client():
    spec = importlib.util.spec_from_file_location("reminder_protocol", HERE / "protocol.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.DuplexClient()


def _receipt_matches_target(receipt: Any, target: str) -> bool:
    if not isinstance(receipt, dict):
        return False
    if "ok" in receipt and receipt["ok"] is not True:
        return False
    returned = receipt.get("target_session_id")
    if returned is None:
        return False
    if not isinstance(returned, str) or not returned.strip():
        return False
    bare_target = target.split("::", 1)[1] if "::" in target else target
    return returned in {target, bare_target}


def _run_node_json(
    node: str,
    script: Path,
    args: list[str],
    env: dict[str, str],
    stdin_payload: dict[str, Any] | None = None,
) -> dict[str, Any]:
    result = subprocess.run(
        [node, str(script), *args],
        env=env,
        input=json.dumps(stdin_payload, ensure_ascii=False) if stdin_payload is not None else None,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
    )
    if result.stderr:
        sys.stderr.write(result.stderr)
        sys.stderr.flush()
    if result.returncode != 0:
        detail = result.stderr.strip() or f"mivo-author-nudge exited {result.returncode}"
        raise RuntimeError(detail)
    stdout = result.stdout.strip()
    if not stdout:
        raise RuntimeError("mivo-author-nudge produced empty output")
    try:
        parsed = json.loads(stdout.splitlines()[-1])
    except json.JSONDecodeError as error:
        raise RuntimeError(f"mivo-author-nudge produced invalid JSON: {error}") from error
    if not isinstance(parsed, dict):
        raise RuntimeError("mivo-author-nudge output must be a JSON object")
    return parsed


REJECTED = {
    "DISPATCH_FAIL", "AGENT_NOT_READY", "HOST_NOT_READY", "NOT_FOUND", "SESSION_NOT_FOUND",
    "DELETED", "ARCHIVED", "PERMISSION_DENIED", "INVALID_ARGS", "RATE_LIMITED",
}


class Rejected(RuntimeError):
    """Host explicitly rejected the request before enqueueing."""


def _save_journal(path: Path, records: dict) -> None:
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False, mode="w") as tmp:
        json.dump(records, tmp)
        tmp.flush()
        os.fsync(tmp.fileno())
    os.replace(tmp.name, path)


def _dispatch(client: Any, target: str, item: dict[str, Any], *, silent: bool) -> None:
    params: dict[str, Any] = {
        "target_session_id": target,
        "message": str(item.get("message") or ""),
    }
    key = item.get("idempotencyKey") or item.get("key")
    if isinstance(key, str) and key.strip():
        params["idempotency_key"] = key.strip()[:512]
    if silent:
        params["silent"] = True
    try:
        receipt = client.call("sessions.dispatch", params)
    except Exception as error:
        if getattr(error, "code", None) in REJECTED:
            raise Rejected("dispatch rejected") from error
        raise
    if isinstance(receipt, dict) and receipt.get("ok") is False and receipt.get("errorCode") in REJECTED:
        raise Rejected("dispatch rejected")
    if not _receipt_matches_target(receipt, target):
        raise RuntimeError("unconfirmed dispatch")


def _summary(plan: dict[str, Any], delivered: list[dict[str, Any]], dispatch_errors: list[dict[str, Any]]) -> dict[str, Any]:
    # 摘要只写 PR 号与计数，不写群号、成员 ID、会话地址或账号对照。
    return {
        "repo": plan.get("repo"),
        "scanned": plan.get("scanned"),
        "blocked": [item.get("pr") for item in (plan.get("blocked") or []) if isinstance(item, dict)],
        "plannedNudges": len(plan.get("nudges") or []),
        "plannedReports": len(plan.get("reports") or []),
        "acceptedBySession": len(delivered),
        "dispatchErrors": [{"key": err.get("key"), "error": err.get("error")} for err in dispatch_errors],
        "errors": plan.get("errors") or [],
    }


def run_patrol(client: Any, *, env: dict[str, str] | None = None, checker: Path | None = None, node: str | None = None) -> dict[str, Any]:
    if hasattr(client, "_ensure_started"):
        client._ensure_started()
    capabilities = client.call("host.capabilities", {})
    granted = capabilities.get("granted") if isinstance(capabilities, dict) else []
    if "sessions.dispatch" not in (granted or []):
        raise RuntimeError("sessions.dispatch not granted")

    run_env = dict(os.environ if env is None else env)
    home = Path(run_env.get("MIVO_WATCHER_HOME", ""))
    if not home.is_absolute() or home.resolve().is_relative_to(HERE.parent):
        raise RuntimeError("external watcher home required")
    state = Path(run_env.get("MIVO_AUTHOR_NUDGE_STATE_FILE") or home / "state/author-nudge.json").resolve()
    if state.is_relative_to(HERE.parent):
        raise RuntimeError("external state required")
    run_env["MIVO_AUTHOR_NUDGE_STATE_FILE"] = str(state)
    state.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    lock = Path(str(state) + ".lock")
    lock.mkdir(mode=0o700)
    try:
        return _patrol(client, run_env, checker, node, state)
    finally:
        lock.rmdir()


def _patrol(client, run_env, checker, node, state):
    script = checker if checker is not None else HERE / "mivo-author-nudge.mjs"
    if not script.exists():
        raise RuntimeError(f"author-nudge script not found: {script}")
    node_bin = node if node is not None else node_path()

    plan = _run_node_json(node_bin, script, ["check"], run_env)
    sender = str(plan.get("senderSession") or "").strip()
    build = str(plan.get("buildSession") or "").strip()
    if not sender:
        raise RuntimeError("mivo-author-nudge plan missing senderSession")
    if not build:
        raise RuntimeError("mivo-author-nudge plan missing buildSession")
    state_path = str(plan.get("statePath") or "").strip()
    if state_path != str(state) or sender.split("::")[-1] == build.split("::")[-1]:
        raise RuntimeError("invalid dispatch configuration")
    journal = Path(state_path + ".dispatch")
    try:
        records = json.loads(journal.read_text(encoding="utf-8"))
    except FileNotFoundError:
        records = {}
    if not isinstance(records, dict):
        raise RuntimeError("invalid dispatch journal")
    nudges = plan["nudges"]
    reports = plan["reports"]
    if not isinstance(nudges, list) or not isinstance(reports, list):
        raise RuntimeError("mivo-author-nudge plan nudges/reports must be lists")

    delivered: list[dict[str, Any]] = []
    dispatch_errors: list[dict[str, Any]] = []
    queue = [(item, sender, True) for item in nudges] + [(item, build, False) for item in reports]

    for item, target, silent in queue:
        key = item["key"]
        if item["kind"] != ("nudge" if silent else "missing_map"):
            raise RuntimeError("unexpected dispatch kind")
        # 先写未知。进程退出、回执不明、接单后写入失败均不得自动再投。
        if key in records and records[key]["status"] != "failed":
            dispatch_errors.append({"key": key, "error": "reconcile dispatch before retry"})
            continue
        records[key] = {"status": "unknown", "request": item.get("idempotencyKey", key)}
        _save_journal(journal, records)
        try:
            _dispatch(client, target, item, silent=silent)
        except Exception as error:
            if isinstance(error, Rejected):
                records[key]["status"] = "failed"
                _save_journal(journal, records)
            dispatch_errors.append({"key": key, "error": records[key]["status"]})
            continue
        records[key]["status"] = "accepted"
        _save_journal(journal, records)
        result = _run_node_json(node_bin, script, ["record", "--state", state_path], run_env, {"items": [item]})
        if result.get("ok") is not True or result.get("recorded") != 1 or result.get("statePath") != state_path:
            raise RuntimeError("state write unconfirmed")
        delivered.append(item)

    if dispatch_errors:
        raise RuntimeError(f"sessions.dispatch failed for {len(dispatch_errors)} item(s): {dispatch_errors[0]['error']}")
    errors = plan.get("errors") or []
    if errors:
        first = errors[0]
        detail = first.get("error") if isinstance(first, dict) else str(first)
        raise RuntimeError(f"GitHub read failed: {detail}")

    summary = _summary(plan, delivered, dispatch_errors)
    client.emit_complete(json.dumps(summary, ensure_ascii=False, separators=(",", ":")))
    return summary


def main() -> None:
    if os.environ.get("CINDY_SCRIPT_PROTOCOL") != "1" and os.environ.get("XDT_MAKER_SCRIPT_PROTOCOL") != "1":
        raise SystemExit("必须在 Cindy script 调度下运行，拒绝空跑")
    client = _import_client()
    try:
        run_patrol(client)
    except Exception as error:
        print(f"mivo-author-nudge-script: {error}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
