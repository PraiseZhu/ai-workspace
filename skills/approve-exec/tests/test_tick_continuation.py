"""reconcile-tick.py：对账任务入口（PraiseZhu/approve-exec#108 SC1–SC4）。

文件名以 continuation 结尾，是为了被 CI 里现有的 `unittest discover -p 'test_*continuation.py'` 收进去，不改 CI 配置。
"""

from __future__ import annotations

import importlib.util
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts" / "lib"))
_spec = importlib.util.spec_from_file_location("reconcile_tick", ROOT / "scripts" / "reconcile-tick.py")
tick = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(tick)

from cindy_script import RpcError  # noqa: E402

NOW = 1_800_000_000.0
SELF_DEVICE = "a" * 64
OTHER_DEVICE = "b" * 64
LEAD = SELF_DEVICE + "::lead-1"
ROOT_REF = "acme/app#10"


def due(ref: str, action: str, target: str, since: str = "2026-11-14T01:00:00Z") -> dict:
    return {"key": f"{ref}|{action}|{since}", "ref": ref, "action": action, "target": target, "reason": f"{action} 的原因"}


def result(actions: list[dict], lead: str = LEAD) -> dict:
    return {"ok": True, "runs": [{
        "root": ROOT_REF, "lead_session": lead,
        "children": [{"ref": "acme/app#11", "session": "s11"}, {"ref": "acme/app#12", "session": "s12"}],
        "due": actions,
    }]}


class BuildInstructions(unittest.TestCase):
    def test_fixer_and_forward(self):
        action = {"ref": "demo/app#2", "action": "wake_lead"}
        msg = tick.compose_unstick("worker", action, role="lead", upper_addr="build", first_at=0)
        forward = tick.compose_forward_report("build", "[批准执行] 事故或卡住\n详情")
        self.assertEqual(forward.splitlines()[:3], ["批准执行对账：上报 build", "[批准执行] 事故或卡住", "详情"])
        for template in (msg, forward):
            for rule in ("to-build.mjs --kind incident", "30 分钟去重", "退出码 2 不发送"):
                self.assertIn(rule, template)
        self.assertEqual(tick.compose_forward_report("lead", "原文"), "批准执行对账：上报 lead\n原文")


class FakeClient:
    def __init__(self, errors: dict[str, str] | None = None):
        self.calls: list[dict] = []
        self.errors = errors or {}

    def call(self, method, params, timeout=30):
        self.calls.append({"method": method, **params})
        code = self.errors.get(params.get("target_session_id"))
        if code:
            raise RpcError(code, "undeliverable")
        if "target_session_id" not in params and params.get("silent"):
            return {"session_id": "new-fixer", "wake_kind": "created"}
        return {"target_session_id": params.get("target_session_id"), "wake_kind": "resumed"}


class TickTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory(prefix="tick-")
        self.addCleanup(directory.cleanup)
        self.dir = Path(directory.name)
        device_env = patch.dict("os.environ", {"APPROVE_EXEC_SELF_DEVICE": SELF_DEVICE})
        device_env.start()
        self.addCleanup(device_env.stop)
        self.two = [due("acme/app#11", "wake_owner", "owner"), due("acme/app#12", "wake_lead", "lead")]

    def run_once(self, actions, mode, client=None, now=NOW, lead=LEAD):
        client = client or FakeClient()
        summary = tick.run_once(client=client, reconcile=lambda: result(actions, lead), mode=mode, now=now, directory=self.dir)
        return summary, client

    def log_rows(self):
        path = self.dir / "due-log.jsonl"
        return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()] if path.exists() else []

    def test_record_mode_logs_and_never_dispatches(self):
        summary, client = self.run_once(self.two, "record")
        self.assertEqual(client.calls, [])
        self.assertEqual(len(self.log_rows()), 2)
        self.assertEqual((summary["due"], summary["fresh"], summary["rung"]), (2, 2, 0))
        self.assertEqual(summary["skipped"], 0)
        self.assertTrue(all(r["outcome"] == "recorded" for r in self.log_rows()))
        self.assertEqual([r["deliver_to"] for r in self.log_rows()], [f"{SELF_DEVICE}::s11", LEAD])
        self.assertEqual([r["deliver_message"] for r in self.log_rows()], [tick.compose(action) for action in self.two])

    def test_record_lists_other_device_and_missing_sessions(self):
        actions = [self.two[0], due("acme/app#99", "wake_owner", "owner"), self.two[1]]
        _, client = self.run_once(actions, "record", lead=f"{OTHER_DEVICE}::lead-1")
        _, missing_client = self.run_once([self.two[1]], "record", lead="", now=NOW + tick.DEDUPE_SEC)
        self.assertEqual(client.calls + missing_client.calls, [])
        rows = self.log_rows()
        self.assertEqual([row["deliver_to"] for row in rows], [
            f"{OTHER_DEVICE}::s11", "NO_OWNER_SESSION", f"{OTHER_DEVICE}::lead-1", "NO_LEAD_SESSION",
        ])
        self.assertEqual([row["deliver_message"] for row in rows], [
            tick.compose(action) for action in [*actions, self.two[1]]
        ])

    def test_thirteen_notes_in_one_tick_are_delivered_together(self):
        snapshot = json.loads((ROOT / "tests" / "fixtures" / "tick-2639.json").read_text(encoding="utf-8"))
        actions = snapshot["runs"][0]["due"]
        with patch.dict("os.environ", {"APPROVE_EXEC_SELF_DEVICE": "fixture-device"}):
            record_client = FakeClient()
            recorded = tick.run_once(client=record_client, reconcile=lambda: snapshot, mode="record",
                                     now=snapshot["at"], directory=self.dir)
            client = FakeClient()
            summary = tick.run_once(client=client, reconcile=lambda: snapshot, mode="ring",
                                    now=snapshot["at"], directory=self.dir)
        self.assertEqual((recorded["logged"], summary["rung"], summary["logged"]), (13, 13, 13))
        self.assertEqual(record_client.calls, [])
        call, = client.calls
        self.assertEqual((call["method"], call["target_session_id"]), ("sessions.dispatch", "owner-2650"))
        self.assertEqual(
            [line for line in call["message"].splitlines() if "记了一条坑" in line],
            [f"- {action['ref']} {action['action']}：{action['reason']}（见 {tick.SECTION['wake_owner']}）"
             for action in actions],
        )
        rows = self.log_rows()
        self.assertEqual([row["key"] for row in rows[13:]], [action["key"] for action in actions])
        self.assertEqual({(row["outcome"], row["deliver_to"], row["deliver_message"]) for row in rows},
                         {(outcome, "fixture-device::owner-2650", call["message"]) for outcome in ("recorded", "rung")})

    def test_early_once(self):
        action = {**self.two[1], "key": "acme/app#12|wake_lead|early:abc"}
        first, _ = self.run_once([action], "ring")
        self.run_once([], "ring", now=NOW + 60)
        second, _ = self.run_once([action], "ring", now=NOW + 25 * 3600)
        third, _ = self.run_once([{**action, "key": action["key"] + "d"}], "ring", now=NOW + 26 * 3600)
        self.assertEqual((first["rung"], second["rung"], third["rung"]), (1, 0, 1))

    def test_note_stays_deduped_after_twenty_five_hours(self):
        note = {**self.two[0], "key": "acme/app#11|note|n1"}
        first, _ = self.run_once([note, self.two[1]], "ring")
        second, client = self.run_once([note, self.two[1]], "ring", now=NOW + 25 * 3600)
        self.assertEqual((first["rung"], second["rung"]), (2, 1))
        self.assertEqual([call["target_session_id"] for call in client.calls], ["lead-1"])
        self.assertEqual([row["key"] for row in self.log_rows() if row["outcome"] == "rung"],
                         [note["key"], self.two[1]["key"], self.two[1]["key"]])

    def test_unreachable_note_skips_lead_and_can_reach_recovered_owner(self):
        note = {**self.two[0], "key": "acme/app#11|note|n1"}
        first, first_client = self.run_once([note], "ring", client=FakeClient({"s11": "NOT_FOUND"}))
        mid, mid_client = self.run_once([note], "ring", client=FakeClient({"s11": "NOT_FOUND"}), now=NOW + 600)
        second, second_client = self.run_once([note], "ring", now=NOW + 25 * 3600)
        self.assertEqual([call["target_session_id"] for call in first_client.calls], ["s11"])
        self.assertEqual(mid_client.calls, [])
        self.assertEqual([call["target_session_id"] for call in second_client.calls], ["s11"])
        self.assertEqual((first["rung"], first["note_owner_unreachable"], first["logged"], first["lead_unreachable"]), (0, 1, 1, []))
        self.assertEqual((mid["logged"], second["rung"]), (0, 1))
        rows = self.log_rows()
        self.assertEqual(
            [(row["key"], row["outcome"], row["deliver_to"], row.get("error")) for row in rows],
            [
                (note["key"], "note_owner_unreachable", f"{SELF_DEVICE}::s11", "NOT_FOUND"),
                (note["key"], "rung", f"{SELF_DEVICE}::s11", None),
            ],
        )

    def test_parked_summary_has_no_action_rows(self):
        client = FakeClient()
        summary = tick.run_once(client=client, reconcile=lambda: {"ok": True, "runs": [], "parked": 1},
                                mode="ring", now=NOW, directory=self.dir)
        self.assertEqual((summary["parked"], summary["due"], summary["logged"]), (1, 0, 0))
        self.assertEqual((client.calls, self.log_rows()), ([], []))

    def test_owner_fallback_joins_existing_lead_delivery(self):
        client = FakeClient({"s11": "ARCHIVED"})
        summary, _ = self.run_once(self.two, "ring", client=client)
        self.assertEqual([call["target_session_id"] for call in client.calls], ["s11", "lead-1"])
        self.assertIn("执行会话送不到：ARCHIVED", client.calls[1]["message"])
        self.assertIn(self.two[1]["reason"], client.calls[1]["message"])
        self.assertEqual(summary["rung"], 2)

    def test_fallback_reaches_lead_receiving_new_owner_actions_every_round(self):
        missing = due("acme/app#12", "wake_owner", "owner")
        other_root = {**result([missing], f"{SELF_DEVICE}::s11")["runs"][0], "root": "acme/app#20"}
        deliveries = []
        for round_index in range(3):
            fresh = due("acme/app#11", "wake_owner", "owner", since=f"2026-11-14T0{round_index}:00:00Z")
            primary_root = result([fresh])["runs"][0]
            client = FakeClient({"s12": "NOT_FOUND"})
            tick.run_once(client=client, reconcile=lambda: {"runs": [primary_root, other_root]},
                          mode="ring", now=NOW + round_index * 20 * 60, directory=self.dir)
            deliveries.append(client.calls)

        self.assertEqual([[call.get("target_session_id") for call in calls] for calls in deliveries],
                         [["s11", "s12", "s11"], ["s11", None], ["s11"]])
        self.assertNotIn("target_session_id", deliveries[1][1])
        self.assertTrue(deliveries[1][1]["title"].startswith("修复员 · 疏通 "))
        self.assertIs(deliveries[1][1]["silent"], True)
        self.assertIn("执行会话送不到：NOT_FOUND", deliveries[0][-1]["message"])
        fallback_rows = [row for row in self.log_rows() if row["key"] == missing["key"]]
        self.assertEqual([(row["at"], row["outcome"], row["deliver_to"]) for row in fallback_rows], [
            (NOW, "rung", f"{SELF_DEVICE}::s11"),
            (NOW + 20 * 60, "escalated_fixer", f"{SELF_DEVICE}::new-fixer"),
            (NOW + 40 * 60, "no_upper", "NO_UPPER_SESSION"),
        ])

    def test_same_session_number_on_two_devices_is_not_combined(self):
        first = result([self.two[1]], LEAD)["runs"][0]
        second = {**first, "root": "acme/app#20", "lead_session": f"{OTHER_DEVICE}::lead-1"}
        client = FakeClient()
        summary = tick.run_once(client=client, reconcile=lambda: {"runs": [first, second]}, mode="ring",
                                now=NOW, directory=self.dir)
        self.assertEqual([call["target_session_id"] for call in client.calls], ["lead-1"])
        self.assertEqual((summary["rung"], summary["skipped"]), (1, 1))
        self.assertEqual([row["deliver_to"] for row in self.log_rows()], [LEAD, second["lead_session"]])

    def test_same_address_across_roots_is_combined(self):
        first = result([self.two[0]], LEAD)["runs"][0]
        second = result([self.two[1]], f"{SELF_DEVICE}::s11")["runs"][0]
        second["root"] = "acme/app#20"
        client = FakeClient()
        summary = tick.run_once(client=client, reconcile=lambda: {"runs": [first, second]}, mode="ring",
                                now=NOW, directory=self.dir)
        call, = client.calls
        self.assertEqual(call["target_session_id"], "s11")
        self.assertEqual((summary["rung"], summary["logged"]), (2, 2))
        self.assertEqual({row["deliver_to"] for row in self.log_rows()}, {f"{SELF_DEVICE}::s11"})

    def test_note_skipped_on_other_device_can_still_be_delivered(self):
        note = {**self.two[0], "key": "acme/app#11|note|n1"}
        first, client = self.run_once([note], "ring", lead=f"{OTHER_DEVICE}::lead-1")
        second, local_client = self.run_once([note], "ring", now=NOW + 25 * 3600)
        self.assertEqual((first["skipped"], second["rung"]), (1, 1))
        self.assertEqual(client.calls, [])
        self.assertEqual([call["target_session_id"] for call in local_client.calls], ["s11"])

    def test_low_core_quota_logs_one_row_without_dispatch(self):
        quota = {"remaining": 499, "threshold": 500, "reset_at": "2026-12-03T13:20:32.000Z"}
        calls = {"total": 1, "by_repo": {}, "other": 1}
        client = FakeClient()
        summary = tick.run_once(
            client=client, reconcile=lambda: {"ok": True, "runs": [], "rate_limit": quota, "calls": calls},
            mode="ring", now=NOW, directory=self.dir,
        )
        self.assertEqual(client.calls, [])
        self.assertEqual(self.log_rows(), [{"at": NOW, "mode": "ring", "outcome": "rate_limit", **quota}])
        self.assertEqual((summary["roots"], summary["rung"], summary["logged"]), (0, 0, 1))
        self.assertEqual(summary["rate_limit"], quota)
        self.assertEqual(summary["calls"], calls)
        self.assertFalse((self.dir / "doorbell.json").exists())

    def test_ring_mode_routes_owner_and_lead_and_dedupes(self):
        summary, client = self.run_once(self.two, "ring")
        self.assertEqual([c["target_session_id"] for c in client.calls], ["s11", "lead-1"])
        self.assertTrue(client.calls[0]["message"].startswith("批准执行对账：acme/app#11 wake_owner\n"))
        self.assertIn("owner-protocol.md", client.calls[0]["message"])
        self.assertEqual(summary["rung"], 2)
        self.assertEqual(summary["skipped"], 0)
        again, client2 = self.run_once(self.two, "ring", now=NOW + 600)
        self.assertEqual(client2.calls, [])
        self.assertEqual(again["fresh"], 0)
        later, client3 = self.run_once(self.two, "ring", now=NOW + tick.DEDUPE_SEC + 1)
        self.assertEqual(len(client3.calls), 2, "24 小时后同一段等待还在，再敲一次")

    def test_record_then_ring_still_rings(self):
        self.run_once(self.two, "record")
        summary, client = self.run_once(self.two, "ring", now=NOW + 60)
        self.assertEqual(len(client.calls), 2, "只记不敲时记过的动作，切到敲门模式后照常敲")
        self.assertEqual(summary["rung"], 2)

    def test_tick_strips_own_device_prefix(self):
        """tick strips own device prefix"""
        summary, client = self.run_once([self.two[1]], "ring")
        self.assertEqual([call["target_session_id"] for call in client.calls], ["lead-1"])
        self.assertEqual(summary["rung"], 1)

    def test_tick_skips_other_device(self):
        """tick skips other device"""
        action = self.two[1]
        target = f"{OTHER_DEVICE}::lead-1"
        summary, client = self.run_once([action], "ring", lead=target)
        self.assertEqual(client.calls, [])
        self.assertEqual(summary["lead_unreachable"], [])
        self.assertEqual(summary["rung"], 0)
        self.assertEqual(summary["skipped"], 1)
        self.assertEqual(summary["logged"], 1)
        row, = self.log_rows()
        self.assertEqual(row["outcome"], "skipped")
        self.assertEqual(row["skipped"], "OTHER_DEVICE")
        self.assertEqual(row["root"], ROOT_REF)
        self.assertEqual(row["key"], action["key"])
        self.assertEqual(row["target"], "lead")
        self.assertEqual(row["deliver_to"], target)
        self.assertEqual(row["deliver_message"], "批准执行对账：acme/app#12 wake_lead\nwake_lead 的原因\n该做的一步见 SKILL.md「被消息叫醒后」")

        second, second_client = self.run_once([action], "ring", now=NOW + 600, lead=target)
        self.assertEqual(second_client.calls, [])
        self.assertEqual(second["fresh"], 0)
        self.assertEqual(second["skipped"], 0)
        self.assertEqual(second["logged"], 0)
        self.assertEqual(self.log_rows(), [row])

    def test_owner_without_device_inherits_lead_device(self):
        """owner without device inherits lead device"""
        summary, client = self.run_once([self.two[0]], "ring", lead=f"{OTHER_DEVICE}::lead-1")
        self.assertEqual(client.calls, [])
        self.assertEqual(summary["lead_unreachable"], [])
        self.assertEqual(summary["skipped"], 1)
        row, = self.log_rows()
        self.assertEqual(row["skipped"], "OTHER_DEVICE")
        self.assertEqual(row["target"], "owner")
        self.assertEqual(row["deliver_to"], f"{OTHER_DEVICE}::s11")
        self.assertEqual(row["deliver_message"], tick.compose(self.two[0]))
        summary, client = self.run_once([self.two[0]], "ring", now=NOW + tick.DEDUPE_SEC)
        self.assertEqual([call["target_session_id"] for call in client.calls], ["s11"])
        self.assertEqual(summary["rung"], 1)

    def test_bare_lead_address_stays_local(self):
        """bare lead address stays local"""
        with patch.dict("os.environ", clear=True):
            summary, client = self.run_once(self.two, "ring", lead="lead-1")
        self.assertEqual([call["target_session_id"] for call in client.calls], ["s11", "lead-1"])
        self.assertEqual(summary["rung"], 2)

    def test_device_prefix_without_self_device_is_skipped(self):
        with patch.dict("os.environ", clear=True):
            summary, client = self.run_once([self.two[1]], "ring")
        self.assertEqual(client.calls, [])
        self.assertEqual(summary["lead_unreachable"], [])
        self.assertEqual(self.log_rows()[-1]["outcome"], "skipped")
        self.assertEqual(self.log_rows()[-1]["error"], "OTHER_DEVICE")
        self.assertIn("缺 APPROVE_EXEC_SELF_DEVICE", self.log_rows()[-1]["detail"])

    def test_broken_cache_is_treated_as_empty(self):
        self.dir.mkdir(parents=True, exist_ok=True)
        (self.dir / "doorbell.json").write_text("{not json", encoding="utf-8")
        summary, client = self.run_once(self.two, "ring")
        self.assertEqual(len(client.calls), 2)
        self.assertEqual(summary["rung"], 2)
        json.loads((self.dir / "doorbell.json").read_text(encoding="utf-8"))

    def test_owner_unreachable_falls_back_to_lead(self):
        client = FakeClient({"s11": "ARCHIVED"})
        summary, _ = self.run_once([self.two[0]], "ring", client=client)
        self.assertEqual([c["target_session_id"] for c in client.calls], ["s11", "lead-1"])
        self.assertIn("执行会话送不到：ARCHIVED", client.calls[1]["message"])
        self.assertIn("wake_lead", client.calls[1]["message"].splitlines()[0])
        self.assertEqual(summary["rung"], 1)
        self.assertEqual(summary["lead_unreachable"], [])

    def test_lead_unreachable_is_reported(self):
        client = FakeClient({"lead-1": "NOT_FOUND"})
        summary, _ = self.run_once([self.two[1]], "ring", client=client)
        self.assertEqual(summary["lead_unreachable"], [{"root": ROOT_REF, "ref": "acme/app#12", "error": "NOT_FOUND"}])
        self.assertEqual(self.log_rows()[-1]["outcome"], "lead_unreachable")

    def test_lead_on_linux_gateway_is_not_dispatched(self):
        fake_gw = "a" * 64
        orig = tick.LINUX_GATEWAYS
        tick.LINUX_GATEWAYS = {fake_gw}
        try:
            gateway = fake_gw + "::lead-9"
            summary, client = self.run_once([self.two[1]], "ring", lead=gateway)
            self.assertEqual(client.calls, [])
            self.assertEqual(summary["lead_unreachable"][0]["error"], "LINUX_GATEWAY")
        finally:
            tick.LINUX_GATEWAYS = orig

    def test_transient_error_is_retried_next_round(self):
        client = FakeClient({"lead-1": "HOST_NOT_READY"})
        self.run_once([self.two[1]], "ring", client=client)
        summary, client2 = self.run_once([self.two[1]], "ring", now=NOW + 60)
        self.assertEqual(len(client2.calls), 1, "回执不明不记缓存，下一轮再敲")
        self.assertEqual(summary["rung"], 1)

    def test_nothing_due_stays_silent(self):
        summary, client = self.run_once([], "ring")
        self.assertEqual(client.calls, [])
        self.assertEqual(self.log_rows(), [])
        self.assertEqual(summary["due"], 0)

    def test_no_charter_runs_means_no_roots(self):
        client = FakeClient()
        summary = tick.run_once(client=client, reconcile=lambda: {"ok": True, "runs": []}, mode="ring", now=NOW, directory=self.dir)
        self.assertEqual((summary["roots"], client.calls), (0, []))

    def test_bad_mode_is_rejected(self):
        with self.assertRaises(tick.TickError):
            self.run_once([], "loud")

    def test_unreconciled_device_reported_only_by_first_sorted_device(self):
        reconcile_first = "1" * 64
        reconcile_second = "9" * 64
        unreconciled = "5" * 64
        devices_env = f" {reconcile_second} , {reconcile_first} , {reconcile_first} "
        lead = f"{unreconciled}::lead-1"
        note = {**self.two[0], "key": "acme/app#11|note|n1"}
        actions = [self.two[0], note, self.two[1]]
        expected_targets = [f"{unreconciled}::s11", lead]

        dir_first = self.dir / "first"
        with patch.dict("os.environ", {
            "APPROVE_EXEC_SELF_DEVICE": reconcile_first,
            "APPROVE_EXEC_RECONCILE_DEVICES": devices_env,
        }):
            client_first = FakeClient()
            summary_first = tick.run_once(
                client=client_first, reconcile=lambda: result(actions, lead),
                mode="ring", now=NOW, directory=dir_first,
            )
            again_client = FakeClient()
            summary_again = tick.run_once(
                client=again_client, reconcile=lambda: result(actions, lead),
                mode="ring", now=NOW + 600, directory=dir_first,
            )
            later_client = FakeClient()
            summary_later = tick.run_once(
                client=later_client, reconcile=lambda: result([note], lead),
                mode="ring", now=NOW + 25 * 3600, directory=dir_first,
            )

        self.assertEqual(client_first.calls, [])
        self.assertEqual(again_client.calls, [])
        self.assertEqual(later_client.calls, [])
        self.assertEqual(summary_first["device_unreachable"], 3)
        self.assertEqual(summary_first["unreachable_targets"], expected_targets)
        self.assertEqual((summary_first["skipped"], summary_first["rung"], summary_first["logged"]), (0, 0, 3))
        self.assertEqual(summary_first["lead_unreachable"], [])
        rows_first = [json.loads(line) for line in (dir_first / "due-log.jsonl").read_text(encoding="utf-8").splitlines()]
        self.assertEqual([row["outcome"] for row in rows_first[:3]], ["device_unreachable"] * 3)
        self.assertEqual([row["error"] for row in rows_first[:3]], ["UNRECONCILED_DEVICE"] * 3)
        self.assertEqual([row["deliver_to"] for row in rows_first[:3]], [f"{unreconciled}::s11", f"{unreconciled}::s11", lead])
        self.assertTrue(all("skipped" not in row for row in rows_first[:3]))
        self.assertEqual((summary_again["fresh"], summary_again["device_unreachable"], summary_again["logged"]), (0, 0, 0))
        self.assertEqual(summary_again["unreachable_targets"], [])
        self.assertEqual((summary_later["device_unreachable"], summary_later["unreachable_targets"]), (1, [f"{unreconciled}::s11"]))

        dir_second = self.dir / "second"
        with patch.dict("os.environ", {
            "APPROVE_EXEC_SELF_DEVICE": reconcile_second,
            "APPROVE_EXEC_RECONCILE_DEVICES": devices_env,
        }):
            client_second = FakeClient()
            summary_second = tick.run_once(
                client=client_second, reconcile=lambda: result(actions, lead),
                mode="ring", now=NOW, directory=dir_second,
            )

        self.assertEqual(client_second.calls, [])
        self.assertEqual(summary_second["skipped"], 3)
        self.assertEqual(summary_second["device_unreachable"], 0)
        self.assertEqual(summary_second["unreachable_targets"], [])
        self.assertEqual(summary_second["lead_unreachable"], [])
        rows_second = [json.loads(line) for line in (dir_second / "due-log.jsonl").read_text(encoding="utf-8").splitlines()]
        self.assertEqual([row["outcome"] for row in rows_second], ["skipped"] * 3)
        self.assertEqual([row["skipped"] for row in rows_second], ["OTHER_DEVICE"] * 3)
        self.assertEqual([row["deliver_to"] for row in rows_second], [f"{unreconciled}::s11", f"{unreconciled}::s11", lead])

    def test_reconcile_peer_device_stays_skipped_when_reconcile_devices_configured(self):
        reconcile_first = "1" * 64
        reconcile_second = "9" * 64
        target = f"{reconcile_second}::lead-1"
        with patch.dict("os.environ", {
            "APPROVE_EXEC_SELF_DEVICE": reconcile_first,
            "APPROVE_EXEC_RECONCILE_DEVICES": f"{reconcile_second},{reconcile_first}",
        }):
            summary, client = self.run_once([self.two[1]], "ring", lead=target)
        self.assertEqual(client.calls, [])
        self.assertEqual((summary["skipped"], summary["device_unreachable"], summary["rung"]), (1, 0, 0))
        self.assertEqual(summary["unreachable_targets"], [])
        row, = self.log_rows()
        self.assertEqual((row["outcome"], row["skipped"], row["deliver_to"]), ("skipped", "OTHER_DEVICE", target))

    def test_unset_reconcile_devices_keeps_other_device_skipped(self):
        unreconciled = "5" * 64
        target = f"{unreconciled}::lead-1"
        with patch.dict("os.environ", {"APPROVE_EXEC_SELF_DEVICE": SELF_DEVICE}, clear=True):
            summary, client = self.run_once([self.two[1]], "ring", lead=target)
        self.assertEqual(client.calls, [])
        self.assertEqual((summary["skipped"], summary["device_unreachable"], summary["rung"]), (1, 0, 0))
        self.assertEqual(summary["unreachable_targets"], [])
        row, = self.log_rows()
        self.assertEqual((row["outcome"], row["skipped"], row["deliver_to"]), ("skipped", "OTHER_DEVICE", target))

    def test_unreconciled_owner_with_local_lead_reports_device_unreachable(self):
        reconcile_first = "1" * 64
        reconcile_second = "9" * 64
        unreconciled = "5" * 64
        owner_addr = f"{unreconciled}::s11"
        run = {
            "root": ROOT_REF,
            "lead_session": f"{reconcile_first}::lead-1",
            "children": [{"ref": "acme/app#11", "session": owner_addr}],
            "due": [self.two[0]],
        }
        with patch.dict("os.environ", {
            "APPROVE_EXEC_SELF_DEVICE": reconcile_first,
            "APPROVE_EXEC_RECONCILE_DEVICES": f"{reconcile_first},{reconcile_second}",
        }):
            client = FakeClient()
            summary = tick.run_once(
                client=client, reconcile=lambda: {"ok": True, "runs": [run]},
                mode="ring", now=NOW, directory=self.dir,
            )
        self.assertEqual(client.calls, [])
        self.assertEqual((summary["device_unreachable"], summary["skipped"], summary["rung"]), (1, 0, 0))
        self.assertEqual(summary["unreachable_targets"], [owner_addr])
        row, = self.log_rows()
        self.assertEqual((row["outcome"], row["error"], row["deliver_to"]), ("device_unreachable", "UNRECONCILED_DEVICE", owner_addr))

    def test_sc5_escalation_owner_to_fixer_to_lead_and_24h_cooldown(self):
        fixer = "fixer-m3"
        with patch.dict("os.environ", {"APPROVE_EXEC_SELF_DEVICE": SELF_DEVICE, "APPROVE_EXEC_FIXER_SESSION": fixer}):
            action = self.two[0]
            # t = 0m: 叫醒执行会话
            s0, c0 = self.run_once([action], "ring", now=NOW)
            self.assertEqual([c["target_session_id"] for c in c0.calls], ["s11"])
            self.assertEqual(s0["rung"], 1)

            # t = 19m: 仍到期但不发消息
            s19, c19 = self.run_once([action], "ring", now=NOW + 19 * 60)
            self.assertEqual(c19.calls, [])
            self.assertEqual(s19["logged"], 0)

            # t = 20m: 发 1 条疏通给修复员，带齐 SC5 字段
            s20, c20 = self.run_once([action], "ring", now=NOW + 20 * 60)
            self.assertEqual([c["target_session_id"] for c in c20.calls], [fixer])
            self.assertEqual(s20["escalated_fixer"], 1)
            msg = c20.calls[0]["message"]
            lines = msg.splitlines()
            self.assertEqual(lines[0], f"批准执行对账：疏通 {SELF_DEVICE}::s11")
            self.assertIn(f"ref：{action['ref']}", msg)
            self.assertIn("动作：wake_owner", msg)
            self.assertIn("角色：owner", msg)
            self.assertIn(f"上一层：{LEAD}", msg)
            self.assertIn("派工路由：无", msg)
            self.assertIn(f"首次叫醒：{tick.iso_utc(NOW)}", msg)
            self.assertIn(f"原因：{action['reason']}", msg)

            # t = 39m: 同一级绝不发两次
            s39, c39 = self.run_once([action], "ring", now=NOW + 39 * 60)
            self.assertEqual(c39.calls, [])
            self.assertEqual(s39["logged"], 0)

            # t = 40m: 往上报一层（owner -> lead）
            s40, c40 = self.run_once([action], "ring", now=NOW + 40 * 60)
            self.assertEqual([c["target_session_id"] for c in c40.calls], ["lead-1"])
            self.assertEqual(s40["escalated_upper"], 1)
            up_lines = c40.calls[0]["message"].splitlines()
            self.assertIn(action["ref"], up_lines[1])
            self.assertIn(f"{SELF_DEVICE}::s11", up_lines[1])
            self.assertIn("叫醒 40 分钟没反应", up_lines[1])

            # t = 45m / 23h59m: 报过上一层后 24 小时内不再发
            _, c45 = self.run_once([action], "ring", now=NOW + 45 * 60)
            _, c23h = self.run_once([action], "ring", now=NOW + tick.DEDUPE_SEC - 60)
            self.assertEqual(c45.calls + c23h.calls, [])

            # 24 小时后重新进入第 0 级
            s24h, c24h = self.run_once([action], "ring", now=NOW + tick.DEDUPE_SEC + 1)
            self.assertEqual([c["target_session_id"] for c in c24h.calls], ["s11"])
            self.assertEqual(s24h["rung"], 1)

    def test_sc5_escalation_lead_and_direct_to_acceptor_and_no_upper(self):
        fixer = "fixer-m3"
        local_build = f"{SELF_DEVICE}::build-1"
        lead_action = self.two[1]
        run_with_acceptor = lambda actions, acceptor=local_build, mode="lead", lead=LEAD: {
            "ok": True,
            "runs": [{
                "root": ROOT_REF,
                "mode": mode,
                "lead_session": lead,
                "acceptor_session": acceptor,
                "children": [{"ref": ROOT_REF, "session": "owner-d"}, {"ref": "acme/app#12", "session": "s12"}],
                "due": actions,
            }],
        }
        with patch.dict("os.environ", {"APPROVE_EXEC_SELF_DEVICE": SELF_DEVICE, "APPROVE_EXEC_FIXER_SESSION": fixer}):
            # 1) lead -> fixer (praise-decide) -> BUILD acceptor_session
            c0 = FakeClient()
            tick.run_once(client=c0, reconcile=lambda: run_with_acceptor([lead_action]), mode="ring", now=NOW, directory=self.dir)
            self.assertEqual([c["target_session_id"] for c in c0.calls], ["lead-1"])
            c20 = FakeClient()
            tick.run_once(client=c20, reconcile=lambda: run_with_acceptor([lead_action]), mode="ring", now=NOW + 20 * 60, directory=self.dir)
            self.assertEqual([c["target_session_id"] for c in c20.calls], [fixer])
            self.assertIn("角色：lead", c20.calls[0]["message"])
            self.assertIn("派工路由：praise-decide", c20.calls[0]["message"])
            self.assertIn(f"上一层：{local_build}", c20.calls[0]["message"])
            c40 = FakeClient()
            tick.run_once(client=c40, reconcile=lambda: run_with_acceptor([lead_action]), mode="ring", now=NOW + 40 * 60, directory=self.dir)
            self.assertEqual([c["target_session_id"] for c in c40.calls], ["build-1"])
            lines = c40.calls[0]["message"].splitlines()
            self.assertEqual(lines[0], "[批准执行] 事故或卡住")
            self.assertIn(lead_action["ref"], lines[1])
            self.assertIn(LEAD, lines[1])
            self.assertIn("叫醒 40 分钟没反应", lines[1])

            # 2) direct 执行会话 -> fixer (派工路由：无) -> BUILD acceptor_session
            direct_dir = self.dir / "direct"
            direct_action = due(ROOT_REF, "wake_owner", "owner")
            direct_lead = f"{SELF_DEVICE}::owner-d"
            tick.run_once(client=FakeClient(), reconcile=lambda: run_with_acceptor([direct_action], mode="direct", lead=direct_lead),
                          mode="ring", now=NOW, directory=direct_dir)
            cd20 = FakeClient()
            tick.run_once(client=cd20, reconcile=lambda: run_with_acceptor([direct_action], mode="direct", lead=direct_lead),
                          mode="ring", now=NOW + 20 * 60, directory=direct_dir)
            self.assertIn("角色：owner", cd20.calls[0]["message"])
            self.assertIn("派工路由：无", cd20.calls[0]["message"])
            self.assertIn(f"上一层：{local_build}", cd20.calls[0]["message"])
            cd40 = FakeClient()
            tick.run_once(client=cd40, reconcile=lambda: run_with_acceptor([direct_action], mode="direct", lead=direct_lead),
                          mode="ring", now=NOW + 40 * 60, directory=direct_dir)
            self.assertEqual([c["target_session_id"] for c in cd40.calls], ["build-1"])
            self.assertEqual(cd40.calls[0]["message"].splitlines()[0], "[批准执行] 事故或卡住")

            # 3) 章程无 acceptor_session：第 40 分钟不发消息，日志记 no_upper
            no_acc_dir = self.dir / "no-acc"
            tick.run_once(client=FakeClient(), reconcile=lambda: run_with_acceptor([lead_action], acceptor=None),
                          mode="ring", now=NOW, directory=no_acc_dir)
            c_no_upper = FakeClient()
            s_no_upper = tick.run_once(client=c_no_upper, reconcile=lambda: run_with_acceptor([lead_action], acceptor=None),
                                       mode="ring", now=NOW + 40 * 60, directory=no_acc_dir)
            self.assertEqual(c_no_upper.calls, [])
            self.assertEqual(s_no_upper["no_upper"], 1)
            no_upper_rows = [json.loads(line) for line in (no_acc_dir / "due-log.jsonl").read_text(encoding="utf-8").splitlines()]
            self.assertEqual(no_upper_rows[-1]["outcome"], "no_upper")

    def test_sc5_resolved_key_stops_escalating_and_errors_preserve_cache(self):
        fixer = "fixer-m3"
        action = self.two[0]
        with patch.dict("os.environ", {"APPROVE_EXEC_SELF_DEVICE": SELF_DEVICE, "APPROVE_EXEC_FIXER_SESSION": fixer}):
            # A) 任何一级之前 key 不再到期就不升级
            self.run_once([action], "ring", now=NOW)
            self.run_once([], "ring", now=NOW + 10 * 60)
            _, c20 = self.run_once([], "ring", now=NOW + 20 * 60)
            self.assertEqual(c20.calls, [])
            # 再次出现也按新事件从第 0 级开始，不直接跳第 1 级
            _, c25 = self.run_once([action], "ring", now=NOW + 25 * 60)
            self.assertEqual([c["target_session_id"] for c in c25.calls], ["s11"])

            # B) 读 GitHub 失败或额度不足的那一轮，绝不清掉门铃缓存的级别与首次叫醒时间
            err_dir = self.dir / "err-preserve"
            tick.run_once(client=FakeClient(), reconcile=lambda: result([action]), mode="ring", now=NOW, directory=err_dir)
            # 1) 单安装 rate_limit
            tick.run_once(client=FakeClient(), reconcile=lambda: {"ok": True, "runs": [], "rate_limit": {"remaining": 100, "threshold": 500, "reset_at": "2026-12-14T01:00:00Z"}},
                          mode="ring", now=NOW + 5 * 60, directory=err_dir)
            # 2) 本 root 读失败进 skipped
            tick.run_once(client=FakeClient(), reconcile=lambda: {"ok": True, "runs": [], "skipped": [{"root": ROOT_REF, "reason": "timeout"}]},
                          mode="ring", now=NOW + 10 * 60, directory=err_dir)
            # 3) reconcile 整轮抛错
            with self.assertRaises(tick.TickError):
                def boom():
                    raise tick.TickError("gh failed")
                tick.run_once(client=FakeClient(), reconcile=boom, mode="ring", now=NOW + 15 * 60, directory=err_dir)
            # t = 20m 恢复后仍按原 first_at=NOW 正常升到第 1 级疏通
            c_rec = FakeClient()
            s_rec = tick.run_once(client=c_rec, reconcile=lambda: result([action]), mode="ring", now=NOW + 20 * 60, directory=err_dir)
            self.assertEqual([c["target_session_id"] for c in c_rec.calls], [fixer])
            self.assertEqual(s_rec["escalated_fixer"], 1)

    def test_sc6_fixer_missing_and_cross_device_forwarding(self):
        action = self.two[0]
        # 1) 未设 APPROVE_EXEC_FIXER_SESSION：第 20 分钟按需新建静默修复员（escalated_fixer），第 30 分钟不重复新建，第 40 分钟照常报给 lead
        with patch.dict("os.environ", {"APPROVE_EXEC_SELF_DEVICE": SELF_DEVICE}, clear=True):
            self.run_once([action], "ring", now=NOW)
            s20, c20 = self.run_once([action], "ring", now=NOW + 20 * 60)
            self.assertEqual(len(c20.calls), 1)
            self.assertNotIn("target_session_id", c20.calls[0])
            self.assertNotIn("idempotency_key", c20.calls[0])
            self.assertTrue(c20.calls[0]["title"].startswith("修复员 · 疏通 "))
            self.assertIs(c20.calls[0]["silent"], True)
            self.assertEqual(s20["escalated_fixer"], 1)
            self.assertEqual(self.log_rows()[-1]["outcome"], "escalated_fixer")
            # 第 30 分钟不重复新建
            s30, c30 = self.run_once([action], "ring", now=NOW + 30 * 60)
            self.assertEqual((c30.calls, s30["logged"]), ([], 0))
            # 第 40 分钟照常上报 lead
            s40, c40 = self.run_once([action], "ring", now=NOW + 40 * 60)
            self.assertEqual([c["target_session_id"] for c in c40.calls], ["lead-1"])
            self.assertEqual(s40["escalated_upper"], 1)

        # 2) 异机目标 + 设了修复员：给本机修复员发「批准执行对账：疏通 <异机目标>」；第 40 分钟报本机 lead
        cross_target_dir = self.dir / "cross-target"
        remote_owner = f"{OTHER_DEVICE}::s11"
        cross_run = {
            "ok": True,
            "runs": [{
                "root": ROOT_REF,
                "lead_session": LEAD,
                "acceptor_session": f"{OTHER_DEVICE}::build-1",
                "children": [{"ref": "acme/app#11", "session": remote_owner}],
                "due": [action],
            }],
        }
        with patch.dict("os.environ", {"APPROVE_EXEC_SELF_DEVICE": SELF_DEVICE, "APPROVE_EXEC_FIXER_SESSION": "fixer-m3"}):
            c0 = FakeClient()
            s0 = tick.run_once(client=c0, reconcile=lambda: cross_run, mode="ring", now=NOW, directory=cross_target_dir)
            self.assertEqual([c["target_session_id"] for c in c0.calls], ["fixer-m3"])
            self.assertEqual(s0["escalated_fixer"], 1)
            self.assertEqual(c0.calls[0]["message"].splitlines()[0], f"批准执行对账：疏通 {remote_owner}")
            # 第 20 分钟不重复发疏通
            c20 = FakeClient()
            tick.run_once(client=c20, reconcile=lambda: cross_run, mode="ring", now=NOW + 20 * 60, directory=cross_target_dir)
            self.assertEqual(c20.calls, [])
            # 第 40 分钟上报本机 lead
            c40 = FakeClient()
            tick.run_once(client=c40, reconcile=lambda: cross_run, mode="ring", now=NOW + 40 * 60, directory=cross_target_dir)
            self.assertEqual([c["target_session_id"] for c in c40.calls], ["lead-1"])

        # 3) 异机上一层（lead 在本机，BUILD acceptor_session 在另一台）：设了修复员走「批准执行对账：上报 <上一层>」，没设记 skipped: OTHER_DEVICE
        remote_build = f"{OTHER_DEVICE}::build-1"
        lead_action = self.two[1]
        lead_run = {
            "ok": True,
            "other_device_roots": ["acme/app#99"],
            "runs": [{
                "root": ROOT_REF,
                "lead_session": LEAD,
                "acceptor_session": remote_build,
                "children": [],
                "due": [lead_action],
            }],
        }
        with_fixer_dir = self.dir / "cross-upper-fixer"
        with patch.dict("os.environ", {"APPROVE_EXEC_SELF_DEVICE": SELF_DEVICE, "APPROVE_EXEC_FIXER_SESSION": "fixer-m3"}):
            s0 = tick.run_once(client=FakeClient(), reconcile=lambda: lead_run, mode="ring", now=NOW, directory=with_fixer_dir)
            self.assertEqual(s0["other_device_roots"], ["acme/app#99"])
            c40 = FakeClient()
            s40 = tick.run_once(client=c40, reconcile=lambda: lead_run, mode="ring", now=NOW + 40 * 60, directory=with_fixer_dir)
            self.assertEqual([c["target_session_id"] for c in c40.calls], ["fixer-m3"])
            self.assertEqual(s40["escalated_upper"], 1)
            lines = c40.calls[0]["message"].splitlines()
            self.assertEqual(lines[0], f"批准执行对账：上报 {remote_build}")
            self.assertEqual(lines[1], "[批准执行] 事故或卡住")
            self.assertIn(LEAD, lines[2])
            self.assertIn("叫醒 40 分钟没反应", lines[2])

        no_fixer_dir = self.dir / "cross-upper-no-fixer"
        with patch.dict("os.environ", {"APPROVE_EXEC_SELF_DEVICE": SELF_DEVICE}, clear=True):
            tick.run_once(client=FakeClient(), reconcile=lambda: lead_run, mode="ring", now=NOW, directory=no_fixer_dir)
            c40 = FakeClient()
            s40 = tick.run_once(client=c40, reconcile=lambda: lead_run, mode="ring", now=NOW + 40 * 60, directory=no_fixer_dir)
            self.assertEqual(len(c40.calls), 1)
            self.assertNotIn("target_session_id", c40.calls[0])
            self.assertNotIn("idempotency_key", c40.calls[0])
            self.assertTrue(c40.calls[0]["title"].startswith("修复员 · 上报 "))
            self.assertIs(c40.calls[0]["silent"], True)
            self.assertEqual(c40.calls[0]["message"].splitlines()[0], f"批准执行对账：上报 {remote_build}")
            self.assertEqual((s40["escalated_upper"], s40["skipped"]), (1, 0))
            rows = [json.loads(line) for line in (no_fixer_dir / "due-log.jsonl").read_text(encoding="utf-8").splitlines()]
            self.assertEqual((rows[-1]["outcome"], rows[-1]["forward_to"]), ("escalated_upper", remote_build))

    def test_sc7_legacy_numeric_cache_compat_and_corrupt_cache(self):
        action = self.two[0]
        cache_key = f"ring|{ROOT_REF}|{action['key']}"
        cache_path = self.dir / "doorbell.json"
        # 1) 旧版数字缓存：按 level=0、first_at=该数字 读取，不报错、不重复叫醒，满 20 分钟正常升第 1 级
        cache_path.write_text(json.dumps({cache_key: NOW - 10 * 60}), encoding="utf-8")
        parsed = tick.read_cache(cache_path)
        self.assertEqual(parsed, {cache_key: {"level": 0, "first_at": NOW - 10 * 60}})

        with patch.dict("os.environ", {"APPROVE_EXEC_SELF_DEVICE": SELF_DEVICE, "APPROVE_EXEC_FIXER_SESSION": "fixer-m3"}):
            # 距首次叫醒 10 分钟：不重复叫醒
            s0, c0 = self.run_once([action], "ring", now=NOW)
            self.assertEqual((c0.calls, s0["fresh"], s0["logged"]), ([], 0, 0))
            # 距首次叫醒满 20 分钟：正常升级到修复员疏通
            s10, c10 = self.run_once([action], "ring", now=NOW + 10 * 60)
            self.assertEqual([c["target_session_id"] for c in c10.calls], ["fixer-m3"])
            self.assertEqual(s10["escalated_fixer"], 1)

        # 2) 非法或损坏缓存按空缓存处理
        cache_path.write_text("[1, 2, 3]", encoding="utf-8")
        self.assertEqual(tick.read_cache(cache_path), {})
        cache_path.write_text('{"bad": {"level": 99, "first_at": "oops"}}', encoding="utf-8")
        self.assertEqual(tick.read_cache(cache_path), {})

    def test_fallback_to_lead_follows_lead_escalation_chain_local_and_cross_device(self):
        # 1) 本机 lead 兜底：执行会话送不到转叫本机 lead 后按 lead 链升级——20 分钟疏通 lead、40 分钟按「事故或卡住」报 acceptor_session
        local_dir = self.dir / "fallback-local"
        local_build = f"{SELF_DEVICE}::build-1"
        action = self.two[0]
        local_run = {
            "ok": True,
            "runs": [{
                "root": ROOT_REF,
                "mode": "lead",
                "lead_session": LEAD,
                "acceptor_session": local_build,
                "children": [{"ref": "acme/app#11", "session": "s11"}],
                "due": [action],
            }],
        }
        with patch.dict("os.environ", {"APPROVE_EXEC_SELF_DEVICE": SELF_DEVICE, "APPROVE_EXEC_FIXER_SESSION": "fixer-m3"}):
            c0 = FakeClient({"s11": "ARCHIVED"})
            s0 = tick.run_once(client=c0, reconcile=lambda: local_run, mode="ring", now=NOW, directory=local_dir)
            self.assertEqual([c["target_session_id"] for c in c0.calls], ["s11", "lead-1"])
            self.assertEqual(s0["rung"], 1)
            cache_after_0 = json.loads((local_dir / "doorbell.json").read_text(encoding="utf-8"))
            cache_key = f"ring|{ROOT_REF}|{action['key']}"
            self.assertEqual(cache_after_0[cache_key]["level"], 0)
            self.assertIs(cache_after_0[cache_key]["fallback_to_lead"], True)

            # 第 19 分钟不发消息
            c19 = FakeClient({"s11": "ARCHIVED"})
            tick.run_once(client=c19, reconcile=lambda: local_run, mode="ring", now=NOW + 19 * 60, directory=local_dir)
            self.assertEqual(c19.calls, [])

            # 第 20 分钟让修复员疏通 lead（不是已失联的 s11）
            c20 = FakeClient({"s11": "ARCHIVED"})
            s20 = tick.run_once(client=c20, reconcile=lambda: local_run, mode="ring", now=NOW + 20 * 60, directory=local_dir)
            self.assertEqual([c["target_session_id"] for c in c20.calls], ["fixer-m3"])
            self.assertEqual(s20["escalated_fixer"], 1)
            msg20 = c20.calls[0]["message"]
            self.assertEqual(msg20.splitlines()[0], f"批准执行对账：疏通 {LEAD}")
            self.assertNotIn("疏通 " + f"{SELF_DEVICE}::s11", msg20)
            self.assertIn("动作：wake_lead", msg20)
            self.assertIn("角色：lead", msg20)
            self.assertIn(f"上一层：{local_build}", msg20)
            self.assertIn("派工路由：praise-decide", msg20)
            self.assertIn("执行会话送不到：ARCHIVED", msg20)

            # 第 39 分钟不重复发
            c39 = FakeClient({"s11": "ARCHIVED"})
            tick.run_once(client=c39, reconcile=lambda: local_run, mode="ring", now=NOW + 39 * 60, directory=local_dir)
            self.assertEqual(c39.calls, [])

            # 第 40 分钟按「[批准执行] 事故或卡住」报 acceptor_session
            c40 = FakeClient({"s11": "ARCHIVED"})
            s40 = tick.run_once(client=c40, reconcile=lambda: local_run, mode="ring", now=NOW + 40 * 60, directory=local_dir)
            self.assertEqual([c["target_session_id"] for c in c40.calls], ["build-1"])
            self.assertEqual(s40["escalated_upper"], 1)
            lines40 = c40.calls[0]["message"].splitlines()
            self.assertEqual(lines40[0], "[批准执行] 事故或卡住")
            self.assertIn("ref：acme/app#11", lines40[1])
            self.assertIn(f"目标：{LEAD}", lines40[1])
            self.assertIn("叫醒 40 分钟没反应", lines40[1])
            self.assertIn(f"root：{ROOT_REF}", lines40[2])
            self.assertIn("动作：wake_lead", lines40[2])

            # 报过上一层后 24 小时内不再发
            c45 = FakeClient({"s11": "ARCHIVED"})
            tick.run_once(client=c45, reconcile=lambda: local_run, mode="ring", now=NOW + 45 * 60, directory=local_dir)
            self.assertEqual(c45.calls, [])

        # 2) 异机 lead 兜底走修复员：第 0 分钟发疏通 remote_lead，第 20 分钟不重复疏通，第 40 分钟仍能经修复员转发「上报 <remote_build>」
        remote_dir = self.dir / "fallback-remote"
        dev3 = "9" * 64
        remote_lead = f"{dev3}::lead-3"
        remote_build = f"{OTHER_DEVICE}::build-1"
        fallback_run = {
            "ok": True,
            "runs": [{
                "root": ROOT_REF,
                "lead_session": remote_lead,
                "acceptor_session": remote_build,
                "children": [{"ref": "acme/app#11", "session": None}],
                "due": [action],
            }],
        }
        with patch.dict("os.environ", {"APPROVE_EXEC_SELF_DEVICE": SELF_DEVICE, "APPROVE_EXEC_FIXER_SESSION": "fixer-m3"}):
            c0 = FakeClient()
            s0 = tick.run_once(client=c0, reconcile=lambda: fallback_run, mode="ring", now=NOW, directory=remote_dir)
            self.assertEqual([c["target_session_id"] for c in c0.calls], ["fixer-m3"])
            self.assertEqual(s0["escalated_fixer"], 1)
            msg = c0.calls[0]["message"]
            self.assertEqual(msg.splitlines()[0], f"批准执行对账：疏通 {remote_lead}")
            self.assertIn("动作：wake_lead", msg)
            self.assertIn("角色：lead", msg)
            self.assertIn(f"上一层：{remote_build}", msg)
            self.assertIn("派工路由：praise-decide", msg)
            self.assertIn("NO_OWNER_SESSION", msg)

            # 第 20 分钟不重复发疏通
            c20 = FakeClient()
            tick.run_once(client=c20, reconcile=lambda: fallback_run, mode="ring", now=NOW + 20 * 60, directory=remote_dir)
            self.assertEqual(c20.calls, [])

            # 第 40 分钟经修复员转发「[批准执行] 事故或卡住」给 remote_build
            c40 = FakeClient()
            s40 = tick.run_once(client=c40, reconcile=lambda: fallback_run, mode="ring", now=NOW + 40 * 60, directory=remote_dir)
            self.assertEqual([c["target_session_id"] for c in c40.calls], ["fixer-m3"])
            self.assertEqual(s40["escalated_upper"], 1)
            lines40 = c40.calls[0]["message"].splitlines()
            self.assertEqual(lines40[0], f"批准执行对账：上报 {remote_build}")
            self.assertEqual(lines40[1], "[批准执行] 事故或卡住")
            self.assertIn("ref：acme/app#11", lines40[2])
            self.assertIn(f"目标：{remote_lead}", lines40[2])
            self.assertIn("叫醒 40 分钟没反应", lines40[2])
            self.assertIn("动作：wake_lead", lines40[3])
            self.assertIn("NO_OWNER_SESSION", lines40[3])

            # 45 分钟不再重复上报
            c45 = FakeClient()
            tick.run_once(client=c45, reconcile=lambda: fallback_run, mode="ring", now=NOW + 45 * 60, directory=remote_dir)
            self.assertEqual(c45.calls, [])

    def test_unreachable_note_never_wakes_lead_or_escalates(self):
        # #320 SC2：广播笔记目标不可达（NOT_FOUND / ARCHIVED / DELETED / AGENT_NOT_READY / NO_OWNER_SESSION）时，
        # 不唤醒 lead、记 note_owner_unreachable、同窗口不重复刷日志，20/40 分钟不触发修复员疏通或上级升级
        note = {**self.two[0], "key": "acme/app#11|note|n1"}
        env = {"APPROVE_EXEC_SELF_DEVICE": SELF_DEVICE, "APPROVE_EXEC_FIXER_SESSION": "fixer-m3"}
        cases = [
            ("not-found", "s11", LEAD, {"s11": "NOT_FOUND"}, ["s11"], f"{SELF_DEVICE}::s11", "NOT_FOUND"),
            ("archived", "s11", LEAD, {"s11": "ARCHIVED"}, ["s11"], f"{SELF_DEVICE}::s11", "ARCHIVED"),
            ("deleted", "s11", LEAD, {"s11": "DELETED"}, ["s11"], f"{SELF_DEVICE}::s11", "DELETED"),
            ("agent-not-ready", "s11", LEAD, {"s11": "AGENT_NOT_READY"}, ["s11"], f"{SELF_DEVICE}::s11", "AGENT_NOT_READY"),
            ("no-owner-local", None, LEAD, {}, [], "NO_OWNER_SESSION", "NO_OWNER_SESSION"),
            ("no-owner-remote-lead", None, f"{'9' * 64}::lead-3", {}, [], "NO_OWNER_SESSION", "NO_OWNER_SESSION"),
        ]
        for name, session, lead_addr, errors, expected_calls, expected_deliver_to, expected_error in cases:
            directory = self.dir / name
            run = {"ok": True, "runs": [{
                "root": ROOT_REF, "mode": "lead", "lead_session": lead_addr,
                "acceptor_session": f"{SELF_DEVICE}::build-1",
                "children": [{"ref": "acme/app#11", "session": session}], "due": [note],
            }]}
            with self.subTest(name), patch.dict("os.environ", env):
                c0 = FakeClient(errors)
                s0 = tick.run_once(client=c0, reconcile=lambda: run, mode="ring", now=NOW, directory=directory)
                self.assertEqual([c["target_session_id"] for c in c0.calls], expected_calls)
                self.assertNotIn("lead-1", [c["target_session_id"] for c in c0.calls])
                self.assertNotIn("fixer-m3", [c["target_session_id"] for c in c0.calls])
                self.assertEqual((s0["rung"], s0["note_owner_unreachable"], s0["logged"], s0["lead_unreachable"]), (0, 1, 1, []))
                rows0 = [json.loads(line) for line in (directory / "due-log.jsonl").read_text(encoding="utf-8").splitlines()]
                self.assertEqual(len(rows0), 1)
                self.assertEqual(
                    (rows0[0]["outcome"], rows0[0]["deliver_to"], rows0[0]["error"]),
                    ("note_owner_unreachable", expected_deliver_to, expected_error),
                )
                cache_data = json.loads((directory / "doorbell.json").read_text(encoding="utf-8"))
                self.assertEqual(cache_data[f"ring|{ROOT_REF}|{note['key']}"], {"level": 2, "first_at": NOW})
                for minutes in (5, 20, 40, 45):
                    client = FakeClient(errors)
                    summary = tick.run_once(client=client, reconcile=lambda: run, mode="ring",
                                            now=NOW + minutes * 60, directory=directory)
                    self.assertEqual(client.calls, [], f"{name} +{minutes}m")
                    self.assertEqual((summary["logged"], summary["escalated_fixer"], summary["escalated_upper"]), (0, 0, 0))

    def test_mixed_note_and_non_note_unreachable_only_falls_back_non_note(self):
        # #320 SC3：同一 owner 不可达时，广播笔记记 note_owner_unreachable 不回灌 lead，
        # 非笔记 wake_owner 照旧回落给 lead 并走 20/40 分钟升级链
        idle = self.two[0]
        note = {**self.two[0], "key": "acme/app#11|note|n1", "reason": "acme/app#12 记了一条决定：字段改名"}
        env = {"APPROVE_EXEC_SELF_DEVICE": SELF_DEVICE, "APPROVE_EXEC_FIXER_SESSION": "fixer-m3"}
        run = {"ok": True, "runs": [{
            "root": ROOT_REF, "mode": "lead", "lead_session": LEAD,
            "acceptor_session": f"{SELF_DEVICE}::build-1",
            "children": [{"ref": "acme/app#11", "session": "s11"}], "due": [idle, note],
        }]}
        for error_code in ("NOT_FOUND", "ARCHIVED"):
            directory = self.dir / f"mixed-{error_code.lower()}"
            with self.subTest(error_code), patch.dict("os.environ", env):
                c0 = FakeClient({"s11": error_code})
                s0 = tick.run_once(client=c0, reconcile=lambda: run, mode="ring", now=NOW, directory=directory)
                self.assertEqual([c["target_session_id"] for c in c0.calls], ["s11", "lead-1"])
                self.assertIn(f"执行会话送不到：{error_code}", c0.calls[1]["message"])
                self.assertIn(idle["reason"], c0.calls[1]["message"])
                self.assertNotIn("记了一条决定", c0.calls[1]["message"])
                self.assertEqual((s0["rung"], s0["note_owner_unreachable"], s0["logged"]), (1, 1, 2))
                rows = [json.loads(line) for line in (directory / "due-log.jsonl").read_text(encoding="utf-8").splitlines()]
                by_key = {row["key"]: row for row in rows}
                self.assertEqual((by_key[note["key"]]["outcome"], by_key[note["key"]]["error"]), ("note_owner_unreachable", error_code))
                self.assertEqual((by_key[idle["key"]]["outcome"], by_key[idle["key"]]["deliver_to"]), ("rung", LEAD))

                c20 = FakeClient({"s11": error_code})
                s20 = tick.run_once(client=c20, reconcile=lambda: run, mode="ring", now=NOW + 20 * 60, directory=directory)
                self.assertEqual([c["target_session_id"] for c in c20.calls], ["fixer-m3"])
                self.assertIn(idle["reason"], c20.calls[0]["message"])
                self.assertEqual((s20["escalated_fixer"], s20["escalated_upper"]), (1, 0))

                c40 = FakeClient({"s11": error_code})
                s40 = tick.run_once(client=c40, reconcile=lambda: run, mode="ring", now=NOW + 40 * 60, directory=directory)
                self.assertEqual([c["target_session_id"] for c in c40.calls], ["build-1"])
                self.assertIn(idle["reason"], c40.calls[0]["message"])
                self.assertEqual((s40["escalated_fixer"], s40["escalated_upper"]), (0, 1))

    def test_fixer_archived_unarchives_and_retries_once(self):
        # #220 SC1：修复员会话已归档、取消归档成功：本轮调 1 次取消归档、重送 1 次成功，outcome=fixer_restored，只送达 1 次
        action = self.two[0]
        fixer = "fixer-m3"
        env = {"APPROVE_EXEC_SELF_DEVICE": SELF_DEVICE, "APPROVE_EXEC_FIXER_SESSION": fixer}

        class RestoreFixerClient:
            def __init__(self):
                self.calls: list[dict] = []
                self.archived = True
                self.delivered: list[dict] = []

            def call(self, method, params, timeout=30):
                self.calls.append({"method": method, **params})
                target = params.get("target_session_id")
                if method == "sessions.unarchive" and target == fixer:
                    self.archived = False
                    return {"ok": True, "target_session_id": target}
                if method == "sessions.dispatch" and target == fixer and self.archived:
                    raise RpcError("ARCHIVED", "session is archived")
                self.delivered.append({"method": method, **params})
                return {"target_session_id": target, "wake_kind": "resumed"}

        with patch.dict("os.environ", env):
            self.run_once([action], "ring", now=NOW)
            client = RestoreFixerClient()
            summary, _ = self.run_once([action], "ring", client=client, now=NOW + 20 * 60)

            unarchive_calls = [c for c in client.calls if c["method"] == "sessions.unarchive"]
            dispatch_calls = [c for c in client.calls if c["method"] == "sessions.dispatch"]
            self.assertEqual(unarchive_calls, [{"method": "sessions.unarchive", "target_session_id": fixer}])
            self.assertEqual([c["target_session_id"] for c in dispatch_calls], [fixer, fixer])
            self.assertEqual(len(client.delivered), 1)
            self.assertEqual(client.delivered[0]["target_session_id"], fixer)
            self.assertEqual(client.delivered[0]["message"].splitlines()[0], f"批准执行对账：疏通 {SELF_DEVICE}::s11")
            self.assertEqual((summary["fixer_restored"], summary["escalated_fixer"]), (1, 1))
            row = self.log_rows()[-1]
            self.assertEqual(row["outcome"], "fixer_restored")
            self.assertEqual(row["deliver_to"], f"{SELF_DEVICE}::{fixer}")
            self.assertEqual(row["forward_to"], f"{SELF_DEVICE}::s11")
            self.assertEqual(row["deliver_message"], client.delivered[0]["message"])

            # 第 25 分钟不再重复送修复员；第 40 分钟仍正常升级到 lead
            s25, c25 = self.run_once([action], "ring", now=NOW + 25 * 60)
            self.assertEqual((c25.calls, s25["logged"]), ([], 0))
            s40, c40 = self.run_once([action], "ring", now=NOW + 40 * 60)
            self.assertEqual([c["target_session_id"] for c in c40.calls], ["lead-1"])
            self.assertEqual(s40["escalated_upper"], 1)

    def test_fixer_archived_unarchive_fails_or_unsupported_escalates_upper_immediately(self):
        # #220 SC2：取消归档失败、宿主不支持或重送仍失败：当场把同一条疏通消息送 meta["upper"]，outcome=fixer_unreachable_upper
        action = self.two[0]
        fixer = "fixer-m3"
        env = {"APPROVE_EXEC_SELF_DEVICE": SELF_DEVICE, "APPROVE_EXEC_FIXER_SESSION": fixer}

        class FailingUnarchiveClient:
            def __init__(self, *, unarchive_error: str | None, retry_error: str | None = None):
                self.calls: list[dict] = []
                self.unarchive_error = unarchive_error
                self.retry_error = retry_error
                self.fixer_attempts = 0

            def call(self, method, params, timeout=30):
                self.calls.append({"method": method, **params})
                target = params.get("target_session_id")
                if method == "sessions.unarchive":
                    if self.unarchive_error:
                        raise RpcError(self.unarchive_error, "cannot unarchive")
                    return {"ok": True, "target_session_id": target}
                if method == "sessions.dispatch" and target == fixer:
                    self.fixer_attempts += 1
                    if self.unarchive_error or self.fixer_attempts == 1:
                        raise RpcError("ARCHIVED", "session is archived")
                    if self.retry_error:
                        raise RpcError(self.retry_error, "still failing")
                return {"target_session_id": target, "wake_kind": "resumed"}

        cases = [
            ("unsupported", "METHOD_NOT_FOUND", None),
            ("unarchive-failed", "INTERNAL", None),
            ("retry-failed", None, "ARCHIVED"),
        ]
        for name, unarchive_err, retry_err in cases:
            directory = self.dir / f"sc2-{name}"
            with self.subTest(name), patch.dict("os.environ", env):
                tick.run_once(client=FakeClient(), reconcile=lambda: result([action]), mode="ring", now=NOW, directory=directory)
                client = FailingUnarchiveClient(unarchive_error=unarchive_err, retry_error=retry_err)
                summary = tick.run_once(client=client, reconcile=lambda: result([action]), mode="ring", now=NOW + 20 * 60, directory=directory)
                upper_calls = [c for c in client.calls if c["method"] == "sessions.dispatch" and c["target_session_id"] == "lead-1"]
                self.assertEqual(len(upper_calls), 1)
                self.assertEqual(upper_calls[0]["message"].splitlines()[0], f"批准执行对账：疏通 {SELF_DEVICE}::s11")
                rows = [json.loads(line) for line in (directory / "due-log.jsonl").read_text(encoding="utf-8").splitlines()]
                self.assertEqual(rows[-1]["outcome"], "fixer_unreachable_upper")
                self.assertEqual(rows[-1]["deliver_to"], LEAD)
                self.assertEqual(rows[-1]["deliver_message"], upper_calls[0]["message"])
                self.assertEqual(summary["fixer_unreachable_upper"], 1)
                self.assertEqual(summary["escalated_upper"], 1)

                # 第 25 分钟不再重复发第 1 级；第 40 分钟仍未解决时照常发标准第 2 级上报（wake_lead），第 45 分钟不再重复
                c25 = FakeClient()
                tick.run_once(client=c25, reconcile=lambda: result([action]), mode="ring",
                              now=NOW + 25 * 60, directory=directory)
                self.assertEqual(c25.calls, [], f"{name} +25m")
                c40 = FakeClient()
                s40 = tick.run_once(client=c40, reconcile=lambda: result([action]), mode="ring",
                                    now=NOW + 40 * 60, directory=directory)
                self.assertEqual([c["target_session_id"] for c in c40.calls], ["lead-1"], f"{name} +40m")
                self.assertTrue(c40.calls[0]["message"].startswith("批准执行对账：acme/app#11 wake_lead\n"))
                self.assertEqual(s40["escalated_upper"], 1)
                c45 = FakeClient()
                tick.run_once(client=c45, reconcile=lambda: result([action]), mode="ring",
                              now=NOW + 45 * 60, directory=directory)
                self.assertEqual(c45.calls, [], f"{name} +45m")

        # lead 动作修复员归档恢复失败 -> 当场送本机 acceptor_session (BUILD)，第 40 分钟仍发标准 [批准执行] 事故或卡住
        build_dir = self.dir / "sc2-lead-to-build"
        local_build = f"{SELF_DEVICE}::build-1"
        lead_action = self.two[1]
        lead_run = {
            "ok": True,
            "runs": [{
                "root": ROOT_REF,
                "lead_session": LEAD,
                "acceptor_session": local_build,
                "children": [],
                "due": [lead_action],
            }],
        }
        with patch.dict("os.environ", env):
            tick.run_once(client=FakeClient(), reconcile=lambda: lead_run, mode="ring", now=NOW, directory=build_dir)
            client = FailingUnarchiveClient(unarchive_error="METHOD_NOT_FOUND")
            summary = tick.run_once(client=client, reconcile=lambda: lead_run, mode="ring", now=NOW + 20 * 60, directory=build_dir)
            upper_calls = [c for c in client.calls if c["method"] == "sessions.dispatch" and c["target_session_id"] == "build-1"]
            self.assertEqual(len(upper_calls), 1)
            self.assertEqual(upper_calls[0]["message"].splitlines()[0], f"批准执行对账：疏通 {LEAD}")
            rows = [json.loads(line) for line in (build_dir / "due-log.jsonl").read_text(encoding="utf-8").splitlines()]
            self.assertEqual((rows[-1]["outcome"], rows[-1]["deliver_to"]), ("fixer_unreachable_upper", local_build))
            self.assertEqual(summary["fixer_unreachable_upper"], 1)
            c40 = FakeClient()
            tick.run_once(client=c40, reconcile=lambda: lead_run, mode="ring", now=NOW + 40 * 60, directory=build_dir)
            self.assertEqual([c["target_session_id"] for c in c40.calls], ["build-1"])
            self.assertEqual(c40.calls[0]["message"].splitlines()[0], "[批准执行] 事故或卡住")

        # 同一轮多条动作遇修复员归档，本轮只调 1 次 sessions.unarchive
        multi_dir = self.dir / "sc2-multi-dedupe"
        two_owners = [due("acme/app#11", "wake_owner", "owner"), due("acme/app#12", "wake_owner", "owner")]
        with patch.dict("os.environ", env):
            tick.run_once(client=FakeClient(), reconcile=lambda: result(two_owners), mode="ring", now=NOW, directory=multi_dir)
            client = FailingUnarchiveClient(unarchive_error="METHOD_NOT_FOUND")
            summary = tick.run_once(client=client, reconcile=lambda: result(two_owners), mode="ring", now=NOW + 20 * 60, directory=multi_dir)
            unarchive_calls = [c for c in client.calls if c["method"] == "sessions.unarchive"]
            self.assertEqual(len(unarchive_calls), 1)
            self.assertEqual(summary["fixer_unreachable_upper"], 2)

    def test_fixer_archived_without_local_upper_and_non_archived_errors(self):
        # #220 边界与 SC3：无可用本机上级时记 fixer_unreachable；非 ARCHIVED 错误不调 unarchive
        fixer = "fixer-m3"
        env = {"APPROVE_EXEC_SELF_DEVICE": SELF_DEVICE, "APPROVE_EXEC_FIXER_SESSION": fixer}

        # 1) 无上级（lead 无 acceptor_session）-> fixer_unreachable
        no_upper_dir = self.dir / "no-upper"
        lead_action = self.two[1]
        with patch.dict("os.environ", env):
            tick.run_once(client=FakeClient(), reconcile=lambda: result([lead_action]), mode="ring", now=NOW, directory=no_upper_dir)
            client = FakeClient({fixer: "ARCHIVED"})
            tick.run_once(client=client, reconcile=lambda: result([lead_action]), mode="ring", now=NOW + 20 * 60, directory=no_upper_dir)
            rows = [json.loads(line) for line in (no_upper_dir / "due-log.jsonl").read_text(encoding="utf-8").splitlines()]
            self.assertEqual((rows[-1]["outcome"], rows[-1]["deliver_to"], rows[-1]["error"]), ("fixer_unreachable", f"{SELF_DEVICE}::{fixer}", "ARCHIVED"))

        # 2) 上级在另一台电脑（不能直调本机 dispatch）-> fixer_unreachable，不误送异机 id
        remote_upper_dir = self.dir / "remote-upper"
        remote_build = f"{OTHER_DEVICE}::build-1"
        remote_run = {
            "ok": True,
            "runs": [{
                "root": ROOT_REF, "lead_session": LEAD, "acceptor_session": remote_build,
                "children": [], "due": [lead_action],
            }],
        }
        with patch.dict("os.environ", env):
            tick.run_once(client=FakeClient(), reconcile=lambda: remote_run, mode="ring", now=NOW, directory=remote_upper_dir)
            client = FakeClient({fixer: "ARCHIVED"})
            tick.run_once(client=client, reconcile=lambda: remote_run, mode="ring", now=NOW + 20 * 60, directory=remote_upper_dir)
            self.assertFalse(any(c.get("target_session_id") == "build-1" for c in client.calls))
            rows = [json.loads(line) for line in (remote_upper_dir / "due-log.jsonl").read_text(encoding="utf-8").splitlines()]
            self.assertEqual((rows[-1]["outcome"], rows[-1]["deliver_to"]), ("fixer_unreachable", f"{SELF_DEVICE}::{fixer}"))

        # 3) 修复员返回非 ARCHIVED 错误（NOT_FOUND / TIMEOUT）：不调 sessions.unarchive，行为与原逻辑一致
        for name, err_code, expected_outcome in (("not-found", "NOT_FOUND", "fixer_unreachable"), ("timeout", "TIMEOUT", "retry_next_round")):
            err_dir = self.dir / f"non-archived-{name}"
            action = self.two[0]
            with self.subTest(name), patch.dict("os.environ", env):
                tick.run_once(client=FakeClient(), reconcile=lambda: result([action]), mode="ring", now=NOW, directory=err_dir)
                client = FakeClient({fixer: err_code})
                tick.run_once(client=client, reconcile=lambda: result([action]), mode="ring", now=NOW + 20 * 60, directory=err_dir)
                self.assertEqual([c["method"] for c in client.calls], ["sessions.dispatch"])
                rows = [json.loads(line) for line in (err_dir / "due-log.jsonl").read_text(encoding="utf-8").splitlines()]
                self.assertEqual((rows[-1]["outcome"], rows[-1]["deliver_to"], rows[-1]["error"]), (expected_outcome, f"{SELF_DEVICE}::{fixer}", err_code))

        # 4) 修复员归档恢复失败后送本机上级也失败：瞬时错误记 retry_next_round 不推进缓存；永久不可达记 fixer_unreachable
        for name, upper_err, expected_outcome, expected_deliver in (
            ("upper-transient", "TIMEOUT", "retry_next_round", LEAD),
            ("upper-undeliverable", "NOT_FOUND", "fixer_unreachable", f"{SELF_DEVICE}::{fixer}"),
        ):
            upper_err_dir = self.dir / f"archived-{name}"
            action = self.two[0]
            with self.subTest(name), patch.dict("os.environ", env):
                tick.run_once(client=FakeClient(), reconcile=lambda: result([action]), mode="ring", now=NOW, directory=upper_err_dir)
                client = FakeClient({fixer: "ARCHIVED", "lead-1": upper_err})
                tick.run_once(client=client, reconcile=lambda: result([action]), mode="ring", now=NOW + 20 * 60, directory=upper_err_dir)
                rows = [json.loads(line) for line in (upper_err_dir / "due-log.jsonl").read_text(encoding="utf-8").splitlines()]
                self.assertEqual((rows[-1]["outcome"], rows[-1]["deliver_to"]), (expected_outcome, expected_deliver))
                # 瞬时错误下一轮仍会重试；永久不可达不再重复送
                next_client = FakeClient()
                tick.run_once(client=next_client, reconcile=lambda: result([action]), mode="ring", now=NOW + 25 * 60, directory=upper_err_dir)
                if expected_outcome == "retry_next_round":
                    self.assertEqual([c["target_session_id"] for c in next_client.calls], [fixer])
                else:
                    self.assertEqual(next_client.calls, [])

    def test_222_sc1_sc2_on_demand_fixer_creates_silent_session_once_and_escalates_at_40m(self):
        # #222 SC1 & SC2：未设 APPROVE_EXEC_FIXER_SESSION 时，满 20 分钟按需新建 1 个静默修复员会话；
        # 下一轮仍到期不重复建；第 40 分钟照旧报上一层
        action = self.two[0]

        class CreatingClient:
            def __init__(self, create_error: str | None = None):
                self.calls: list[dict] = []
                self.create_error = create_error
                self.created = 0

            def call(self, method, params, timeout=30):
                self.calls.append({"method": method, **params})
                if method == "sessions.dispatch" and "target_session_id" not in params:
                    if self.create_error:
                        raise RpcError(self.create_error, "create failed")
                    self.created += 1
                    return {"target_session_id": f"fixer-new-{self.created}", "wake_kind": "created"}
                return {"target_session_id": params.get("target_session_id"), "wake_kind": "resumed"}

        with patch.dict("os.environ", {"APPROVE_EXEC_SELF_DEVICE": SELF_DEVICE}, clear=True):
            # t = 0m: 叫醒执行会话
            c0 = CreatingClient()
            s0 = tick.run_once(client=c0, reconcile=lambda: result([action]), mode="ring", now=NOW, directory=self.dir)
            self.assertEqual([c["target_session_id"] for c in c0.calls], ["s11"])
            self.assertEqual(s0["rung"], 1)

            # t = 20m: SC1 按需新建一次性静默修复员
            c20 = CreatingClient()
            s20 = tick.run_once(client=c20, reconcile=lambda: result([action]), mode="ring", now=NOW + 20 * 60, directory=self.dir)
            self.assertEqual(len(c20.calls), 1)
            call20 = c20.calls[0]
            self.assertEqual(call20["method"], "sessions.dispatch")
            self.assertNotIn("target_session_id", call20)
            self.assertNotIn("idempotency_key", call20)
            self.assertTrue(call20["title"].startswith("修复员 · 疏通 "))
            self.assertIn(action["ref"], call20["title"])
            self.assertIs(call20["silent"], True)
            self.assertEqual(call20["message"].splitlines()[0], f"批准执行对账：疏通 {SELF_DEVICE}::s11")
            self.assertIn("会话看护", call20["message"])
            self.assertIn("【已收尾】", call20["message"])
            self.assertEqual(s20["escalated_fixer"], 1)
            row20 = self.log_rows()[-1]
            self.assertEqual(row20["outcome"], "escalated_fixer")
            self.assertEqual(row20["deliver_to"], f"{SELF_DEVICE}::fixer-new-1")
            self.assertEqual(row20["forward_to"], f"{SELF_DEVICE}::s11")

            # t = 25m / 35m: SC2 同一动作下一轮仍到期，不再新建第二个修复员会话
            for minutes in (25, 35):
                c_mid = CreatingClient()
                s_mid = tick.run_once(client=c_mid, reconcile=lambda: result([action]), mode="ring", now=NOW + minutes * 60, directory=self.dir)
                self.assertEqual((c_mid.calls, s_mid["logged"]), ([], 0))

            # t = 40m: SC2 第 40 分钟照旧报上一层（本机 lead）
            c40 = CreatingClient()
            s40 = tick.run_once(client=c40, reconcile=lambda: result([action]), mode="ring", now=NOW + 40 * 60, directory=self.dir)
            self.assertEqual(c40.calls, [{"method": "sessions.dispatch", "message": c40.calls[0]["message"], "target_session_id": "lead-1"}])
            self.assertEqual(s40["escalated_upper"], 1)

        # 新建失败边界：瞬时错误下一轮重试；永久错误（如 INVALID_ARGS）不重复重试、第 40 分钟仍报上一层
        for name, err_code, expected_outcome in (
                ("transient", "TIMEOUT", "retry_next_round"),
                ("agent-not-ready", "AGENT_NOT_READY", "retry_next_round"),
                ("permanent", "INVALID_ARGS", "fixer_unreachable")):
            err_dir = self.dir / f"on-demand-err-{name}"
            with self.subTest(name), patch.dict("os.environ", {"APPROVE_EXEC_SELF_DEVICE": SELF_DEVICE}, clear=True):
                tick.run_once(client=CreatingClient(), reconcile=lambda: result([action]), mode="ring", now=NOW, directory=err_dir)
                c_fail = CreatingClient(create_error=err_code)
                tick.run_once(client=c_fail, reconcile=lambda: result([action]), mode="ring", now=NOW + 20 * 60, directory=err_dir)
                rows = [json.loads(line) for line in (err_dir / "due-log.jsonl").read_text(encoding="utf-8").splitlines()]
                self.assertEqual((rows[-1]["outcome"], rows[-1]["error"]), (expected_outcome, err_code))
                c_next = CreatingClient()
                tick.run_once(client=c_next, reconcile=lambda: result([action]), mode="ring", now=NOW + 25 * 60, directory=err_dir)
                if expected_outcome == "retry_next_round":
                    self.assertEqual(len(c_next.calls), 1)
                    self.assertNotIn("target_session_id", c_next.calls[0])
                    tick.run_once(client=c_next, reconcile=lambda: result([action]), mode="ring",
                                  now=NOW + 26 * 60, directory=err_dir)
                    self.assertEqual(c_next.created, 1)
                else:
                    self.assertEqual(c_next.calls, [])
                    c_up = CreatingClient()
                    tick.run_once(client=c_up, reconcile=lambda: result([action]), mode="ring", now=NOW + 40 * 60, directory=err_dir)
                    self.assertEqual([c["target_session_id"] for c in c_up.calls], ["lead-1"])

    def test_agent_not_ready_retries_new_upper_relay_but_not_existing_fixer(self):
        data = result([self.two[1]])
        data["runs"][0]["acceptor_session"] = OTHER_DEVICE + "::upper"
        for existing in (False, True):
            env = {"APPROVE_EXEC_SELF_DEVICE": SELF_DEVICE}
            if existing:
                env["APPROVE_EXEC_FIXER_SESSION"] = "fixer"
            with self.subTest(existing=existing), patch.dict("os.environ",env,clear=True):
                directory = self.dir / ("existing" if existing else "new")
                def run(client, minutes):
                    return tick.run_once(client=client,reconcile=lambda:data,mode="ring",
                                         now=NOW+minutes*60,directory=directory)
                run(FakeClient(),0)
                failed = FakeClient({"fixer" if existing else None:"AGENT_NOT_READY"})
                self.assertEqual(run(failed,40)["escalated_upper"],0)
                last = json.loads((directory/"due-log.jsonl").read_text().splitlines()[-1])
                self.assertEqual(last["error"],"AGENT_NOT_READY")
                self.assertEqual(last["outcome"],"fixer_unreachable" if existing else "retry_next_round")
                recovered = FakeClient()
                self.assertEqual(run(recovered,45)["escalated_upper"],0 if existing else 1)
                run(recovered,50)
                self.assertEqual(len(recovered.calls),0 if existing else 1)

    def test_222_sc8_cross_device_upper_creates_on_demand_fixer_and_local_upper_unchanged(self):
        # #222 SC8：第 40 分钟报上一层、上一层在别的电脑且未设 APPROVE_EXEC_FIXER_SESSION 时，
        # 按需新建一次性静默修复员转发；上一层在本机时照旧直接发、调用参数不变
        lead_action = self.two[1]
        remote_build = f"{OTHER_DEVICE}::build-1"
        local_build = f"{SELF_DEVICE}::build-1"

        class CreatingClient:
            def __init__(self):
                self.calls: list[dict] = []
                self.created = 0

            def call(self, method, params, timeout=30):
                self.calls.append({"method": method, **params})
                if method == "sessions.dispatch" and "target_session_id" not in params:
                    self.created += 1
                    return {"target_session_id": f"fixer-up-{self.created}", "wake_kind": "created"}
                return {"target_session_id": params.get("target_session_id"), "wake_kind": "resumed"}

        # 1) 上一层在别的电脑：按需新建「修复员 · 上报 …」静默会话转发，不记 skipped: OTHER_DEVICE
        remote_dir = self.dir / "sc8-remote-upper"
        remote_run = {"ok": True, "runs": [{
            "root": ROOT_REF, "lead_session": LEAD, "acceptor_session": remote_build,
            "children": [], "due": [lead_action],
        }]}
        with patch.dict("os.environ", {"APPROVE_EXEC_SELF_DEVICE": SELF_DEVICE}, clear=True):
            tick.run_once(client=CreatingClient(), reconcile=lambda: remote_run, mode="ring", now=NOW, directory=remote_dir)
            c40 = CreatingClient()
            s40 = tick.run_once(client=c40, reconcile=lambda: remote_run, mode="ring", now=NOW + 40 * 60, directory=remote_dir)
            self.assertEqual(len(c40.calls), 1)
            call40 = c40.calls[0]
            self.assertEqual(call40["method"], "sessions.dispatch")
            self.assertNotIn("target_session_id", call40)
            self.assertNotIn("idempotency_key", call40)
            self.assertTrue(call40["title"].startswith("修复员 · 上报 "))
            self.assertIn(lead_action["ref"], call40["title"])
            self.assertIs(call40["silent"], True)
            lines = call40["message"].splitlines()
            self.assertEqual(lines[0], f"批准执行对账：上报 {remote_build}")
            self.assertEqual(lines[1], "[批准执行] 事故或卡住")
            self.assertEqual((s40["escalated_upper"], s40["skipped"]), (1, 0))
            rows = [json.loads(line) for line in (remote_dir / "due-log.jsonl").read_text(encoding="utf-8").splitlines()]
            self.assertEqual(rows[-1]["outcome"], "escalated_upper")
            self.assertEqual(rows[-1]["deliver_to"], f"{SELF_DEVICE}::fixer-up-1")
            self.assertEqual(rows[-1]["forward_to"], remote_build)
            self.assertNotIn("skipped", rows[-1])
            # 第 45 分钟不再重复新建
            c45 = CreatingClient()
            tick.run_once(client=c45, reconcile=lambda: remote_run, mode="ring", now=NOW + 45 * 60, directory=remote_dir)
            self.assertEqual(c45.calls, [])

        # 2) 上一层在本机：照旧直接发、参数仅含 message 与 target_session_id（无 title、无 silent）
        local_dir = self.dir / "sc8-local-upper"
        local_run = {"ok": True, "runs": [{
            "root": ROOT_REF, "lead_session": LEAD, "acceptor_session": local_build,
            "children": [], "due": [lead_action],
        }]}
        with patch.dict("os.environ", {"APPROVE_EXEC_SELF_DEVICE": SELF_DEVICE}, clear=True):
            tick.run_once(client=CreatingClient(), reconcile=lambda: local_run, mode="ring", now=NOW, directory=local_dir)
            c40 = CreatingClient()
            s40 = tick.run_once(client=c40, reconcile=lambda: local_run, mode="ring", now=NOW + 40 * 60, directory=local_dir)
            self.assertEqual(len(c40.calls), 1)
            self.assertEqual(set(c40.calls[0].keys()), {"method", "message", "target_session_id"})
            self.assertEqual(c40.calls[0]["target_session_id"], "build-1")
            self.assertEqual(c40.calls[0]["message"].splitlines()[0], "[批准执行] 事故或卡住")
            self.assertEqual(s40["escalated_upper"], 1)

    def test_cross_device_owner_skipped_on_lead_and_rung_on_owner_device(self):
        """#327 SC2/SC3/SC4：lead 在 A、执行会话在 B，停滞提醒与广播笔记 A 跳过且不回落，B 直接叫醒 1 次；老格式不变。"""
        dev_a = "4" * 64
        dev_b = "3" * 64
        both = f"{dev_a},{dev_b}"
        stall = {"key": "acme/app#11|wake_owner|in_dev", "ref": "acme/app#11", "action": "wake_owner", "target": "owner", "reason": "开发停滞 360 分钟"}
        note = {"key": "acme/app#11|note|n1", "ref": "acme/app#11", "action": "wake_owner", "target": "owner", "reason": "决定：改字段"}

        run_a = {
            "ok": True,
            "runs": [{
                "root": ROOT_REF,
                "lead_session": f"{dev_a}::lead-a",
                "children": [{"ref": "acme/app#11", "session": "local:m3max@local:1", "device": dev_b, "device_alias": "m3max"}],
                "due": [stall, note],
            }],
        }
        run_b = {
            "ok": True,
            "runs": [{
                "root": ROOT_REF,
                "owner_only": True,
                "lead_session": f"{dev_a}::lead-a",
                "children": [{"ref": "acme/app#11", "session": f"{dev_b}::s11-b", "device": dev_b, "device_alias": "m3max"}],
                "due": [stall, note],
            }],
        }

        dir_a = self.dir / "sc327-a"
        dir_b = self.dir / "sc327-b"
        with patch.dict("os.environ", {"APPROVE_EXEC_SELF_DEVICE": dev_a, "APPROVE_EXEC_RECONCILE_DEVICES": both}, clear=True):
            client_a = FakeClient()
            summary_a = tick.run_once(client=client_a, reconcile=lambda: run_a, mode="ring", now=NOW, directory=dir_a)
        self.assertEqual(client_a.calls, [])
        self.assertEqual(summary_a["skipped"], 2)
        self.assertEqual(summary_a["rung"], 0)
        self.assertEqual(summary_a["note_owner_unreachable"], 0)
        self.assertEqual(summary_a["lead_unreachable"], [])
        rows_a = [json.loads(line) for line in (dir_a / "due-log.jsonl").read_text(encoding="utf-8").splitlines()]
        self.assertEqual([r["outcome"] for r in rows_a], ["skipped", "skipped"])
        self.assertTrue(all("执行会话在 m3max" in r["detail"] for r in rows_a))

        with patch.dict("os.environ", {"APPROVE_EXEC_SELF_DEVICE": dev_b, "APPROVE_EXEC_RECONCILE_DEVICES": both}, clear=True):
            client_b = FakeClient()
            summary_b = tick.run_once(client=client_b, reconcile=lambda: run_b, mode="ring", now=NOW, directory=dir_b)
        self.assertEqual([c["target_session_id"] for c in client_b.calls], ["s11-b"])
        self.assertEqual(summary_b["rung"], 2)
        self.assertEqual(summary_b["skipped"], 0)
        rows_b = [json.loads(line) for line in (dir_b / "due-log.jsonl").read_text(encoding="utf-8").splitlines()]
        self.assertEqual([r["outcome"] for r in rows_b], ["rung", "rung"])
        # 同一 key 两台合计只叫 1 次（合并为对 s11-b 的 1 次 dispatch）
        self.assertEqual(len(client_a.calls) + len(client_b.calls), 1)
        # 无 device_alias 时 detail 写明设备号
        run_no_alias = {
            "ok": True,
            "runs": [{
                "root": ROOT_REF,
                "lead_session": f"{dev_a}::lead-a",
                "children": [{"ref": "acme/app#11", "session": f"{dev_b}::s11-b"}],
                "due": [stall],
            }],
        }
        dir_no_alias = self.dir / "sc327-no-alias"
        with patch.dict("os.environ", {"APPROVE_EXEC_SELF_DEVICE": dev_a, "APPROVE_EXEC_RECONCILE_DEVICES": both}, clear=True):
            tick.run_once(client=FakeClient(), reconcile=lambda: run_no_alias, mode="ring", now=NOW, directory=dir_no_alias)
        row_no_alias = json.loads((dir_no_alias / "due-log.jsonl").read_text(encoding="utf-8").splitlines()[0])
        self.assertIn(f"执行会话在 {dev_b}", row_no_alias["detail"])

    def test_cross_device_owner_not_found_forwards_fallback_to_remote_lead(self):
        """#327 审查回归(P1-1/P1-2/P1-3)：执行机 owner 真失联时，非笔记动作经按需静默修复员转发给异机 lead，不静默 OTHER_DEVICE 吞掉；占位符不外泄。"""
        dev_a = "4" * 64
        dev_b = "3" * 64
        both = f"{dev_a},{dev_b}"
        remote_lead = f"{dev_a}::lead-a"
        stall = {"key": "acme/app#11|wake_owner|in_dev", "ref": "acme/app#11", "action": "wake_owner", "target": "owner", "reason": "开发停滞 360 分钟"}

        class OwnerDeadClient:
            def __init__(self):
                self.calls = []
                self._seq = 0

            def call(self, method, params):
                self.calls.append({"method": method, **params})
                if params.get("target_session_id") == "dead-s11":
                    return {"ok": False, "code": "NOT_FOUND"}
                if params.get("silent") is True:
                    self._seq += 1
                    return {"ok": True, "target_session_id": f"fixer-fb-{self._seq}"}
                return {"ok": True}

        # 1) B 上 owner 返回 NOT_FOUND -> 新建一次性静默修复员转发给异机 lead-a（不记 skipped: OTHER_DEVICE）
        run_b = {
            "ok": True,
            "runs": [{
                "root": ROOT_REF,
                "owner_only": True,
                "lead_session": remote_lead,
                "acceptor_session": f"{dev_a}::build-1",
                "children": [{"ref": "acme/app#11", "session": f"{dev_b}::dead-s11", "device": dev_b, "device_alias": "m3max"}],
                "due": [stall],
            }],
        }
        dir_b = self.dir / "sc327-p1-3"
        with patch.dict("os.environ", {"APPROVE_EXEC_SELF_DEVICE": dev_b, "APPROVE_EXEC_RECONCILE_DEVICES": both}, clear=True):
            client = OwnerDeadClient()
            summary = tick.run_once(client=client, reconcile=lambda: run_b, mode="ring", now=NOW, directory=dir_b)
        self.assertEqual(summary["skipped"], 0)
        self.assertEqual(summary["rung"], 1)
        self.assertEqual(len(client.calls), 2)
        self.assertEqual(client.calls[0]["target_session_id"], "dead-s11")
        self.assertEqual(client.calls[1].get("silent"), True)
        self.assertTrue(client.calls[1]["message"].startswith(f"批准执行对账：上报 {remote_lead}\n"))
        self.assertIn("执行会话送不到：NOT_FOUND", client.calls[1]["message"])
        rows = [json.loads(line) for line in (dir_b / "due-log.jsonl").read_text(encoding="utf-8").splitlines()]
        self.assertEqual(rows[-1]["outcome"], "rung")
        self.assertEqual(rows[-1]["forward_to"], remote_lead)
        cache = json.loads((dir_b / "doorbell.json").read_text(encoding="utf-8"))
        self.assertEqual(cache[f"ring|{ROOT_REF}|{stall['key']}"]["level"], 0)

        # 2) B 上 owner 是未还原的 local:* 占位符 -> 不调 sessions.dispatch 给字面量，直接 NO_OWNER_SESSION 回落转发
        run_unresolved = {
            "ok": True,
            "runs": [{
                "root": ROOT_REF,
                "owner_only": True,
                "lead_session": remote_lead,
                "children": [{"ref": "acme/app#11", "session": "local:m3max@local:2", "device": dev_b, "device_alias": "m3max"}],
                "due": [stall],
            }],
        }
        dir_unres = self.dir / "sc327-p1-2"
        with patch.dict("os.environ", {"APPROVE_EXEC_SELF_DEVICE": dev_b, "APPROVE_EXEC_RECONCILE_DEVICES": both}, clear=True):
            client_u = OwnerDeadClient()
            summary_u = tick.run_once(client=client_u, reconcile=lambda: run_unresolved, mode="ring", now=NOW, directory=dir_unres)
        self.assertEqual(len(client_u.calls), 1)
        self.assertEqual(client_u.calls[0].get("silent"), True)
        self.assertIn("NO_OWNER_SESSION", client_u.calls[0]["message"])
        self.assertEqual(summary_u["rung"], 1)

        # 3) lead_session 是伪造占位 skip-peer-reconcile 时视为缺失（不向它发上报）
        run_placeholder = {
            "ok": True,
            "runs": [{
                "root": ROOT_REF,
                "owner_only": True,
                "lead_session": f"{dev_a}::skip-peer-reconcile",
                "children": [{"ref": "acme/app#11", "session": f"{dev_b}::dead-s11", "device": dev_b, "device_alias": "m3max"}],
                "due": [stall],
            }],
        }
        dir_ph = self.dir / "sc327-p1-1"
        with patch.dict("os.environ", {"APPROVE_EXEC_SELF_DEVICE": dev_b, "APPROVE_EXEC_RECONCILE_DEVICES": both}, clear=True):
            client_p = OwnerDeadClient()
            summary_p = tick.run_once(client=client_p, reconcile=lambda: run_placeholder, mode="ring", now=NOW, directory=dir_ph)
        self.assertEqual(len(client_p.calls), 1)
        self.assertEqual(summary_p["lead_unreachable"][0]["error"], "NO_LEAD_SESSION")


class HealthTest(unittest.TestCase):
    def test_uncertain_dispatch_counts_rounds_until_same_batch_recovery(self):
        from unittest.mock import Mock
        client = Mock()
        job = dict(address="s", device="here", role="lead", ref="a", expected=True)
        path = self.dir / "session-health.json"
        for n, receipt in enumerate(({}, {"code": "DELIVERY_UNKNOWN"}, {}), 1):
            client.call.return_value = receipt
            self.assertEqual(tick.watch_sessions(client, [job], self.dir, 300*n, "here"), 0)
            state = json.loads(path.read_text())["s"]
            self.assertEqual(state["probe_fault"]["count"], n)
            self.assertEqual(state["probe_fault"]["code"], receipt.get("code", "BAD_RECEIPT"))
            self.assertEqual("alert" in state, n == 3)
        digest = {"s": dict(ok=True, session_id="s", phase="running", queued_count=0)}
        self.assertEqual(tick.health_reply(self.dir, state["batch"], digest, 901), [])
        recovered = json.loads(path.read_text())["s"]
        self.assertNotIn("alert", recovered)
        self.assertNotIn("probe_fault", recovered)
        self.assertEqual(recovered["misses"], 0)

    setUp = TickTest.setUp
    def test_consecutive(self):
        class Host(FakeClient):
            def call(self, method, params):
                super().call(method, params)
                return {"ok": True, "target_session_id": params.get("target_session_id", "probe")}
        client = Host()
        job = {"address": "s", "role": "lead", "build": "build", "ref": "app/a#1", "expected": True}
        for i, phase in enumerate(["idle", "errored", "running", "errored", "errored", "errored", "errored", None]):
            now = NOW + i * 300
            self.assertEqual(tick.watch_sessions(client, [job], self.dir, now, SELF_DEVICE), 1)
            batch = json.loads((self.dir / "session-health.json").read_text())["s"]["batch"]
            digest = dict(ok=True, session_id="s", pinned=True, queued_count=0, queue_paused=False)
            if phase:
                digest["phase"] = phase
            else:
                digest["archived"] = True
            plan = tick.health_reply(self.dir, batch, {"s": digest}, now + 1)
            if i in (0, 1, 3, 4):
                self.assertEqual(plan[0]["action"], "resume")
                tick.health_reply(self.dir, batch, {"s": {"ack": "resume", "ok": True}}, now + 2)
            else:
                self.assertFalse(plan)
        self.assertEqual(sum(c.get("title") == "对账会话状态检查" for c in client.calls), 8)
        alerts = [c for c in client.calls if c.get("target_session_id") == "build"]
        self.assertEqual(len(alerts), 1)
        self.assertIn("置顶", alerts[0]["message"])

    def test_late_clock_and_broken_probe(self):
        data = result(self.two)
        data["runs"][0]["watch"] = [{"address": "s", "role": "lead", "build": "build", "ref": ROOT_REF}]
        with patch.object(tick.time, "time", side_effect=[NOW, NOW + 400]):
            tick.run_once(client=FakeClient({None: "OFFLINE"}), mode="ring", directory=self.dir, reconcile=lambda: data)
        self.assertTrue(json.loads((self.dir / "doorbell.json").read_text()))
        self.assertEqual(json.loads((self.dir / "session-health.json").read_text())["s"]["at"], NOW + 400)

    def test_health(self):
        class Host(FakeClient):
            def call(self, method, params):
                super().call(method, params)
                return {"target_session_id": params.get("target_session_id", "probe")}
        client = Host()
        job = {"address": "s11", "role": "owner", "dispatched": True, "route": "praise-write-logic", "build": "build", "ref": "repo/a#1", "expected": True}
        def check(i):
            now = NOW + 300 * i
            tick.watch_sessions(client, [job, job], self.dir, now, SELF_DEVICE)
            batch = json.loads((self.dir / "session-health.json").read_text())["s11"]["batch"]
            return lambda answer: tick.health_reply(self.dir, batch, {"s11": answer}, now + 1)
        failure = {"ok": True, "session_id": "s11", "phase": "errored", "queued_count": 0, "queue_paused": False}
        for i, expected in enumerate(["resume", "resume", "replace"]):
            reply = check(i)
            self.assertEqual(reply(failure)[0]["action"], expected)
            self.assertEqual(reply(failure), [])
            reply({"ack": expected, "ok": True, "successor": "next"})
        check(3)
        check(4)
        self.assertEqual(len(client.calls), 4)
        self.assertEqual(client.calls[-1]["target_session_id"], "build")
        self.assertIn("next", client.calls[-1]["message"])


    def test_health_corruption_and_delivery(self):
        from unittest.mock import Mock
        path = self.dir / "session-health.json"
        for raw in ("{", "[]", "null"):
            path.write_text(raw)
            tick.health_step(self.dir, lambda state: self.assertEqual(state, {}))
            self.assertEqual(json.loads(path.read_text()), {})
        self.assertEqual(len(list(self.dir.glob("*.corrupt-*"))), 3)
        self.assertIn("会话状态损坏", (self.dir / "due-log.jsonl").read_text())
        item = dict(job=dict(role="lead", build="build", ref="a"), batch="b", at=10, alert="fault")
        client = Mock()
        for final in (dict(target_session_id="build"), dict(code="DELIVERY_UNKNOWN", ok=False)):
            path.write_text(json.dumps({"s": item}))
            client.call.side_effect = [OSError(), {"ok": False}, {"ok": True},
                                       {"target_session_id": "build", "session_id": "wrong"}, final]
            for i in range(5):
                tick.watch_sessions(client, [], self.dir, 10+i, "here")
                self.assertEqual("alert" in json.loads(path.read_text())["s"], i < 4 or final.get("ok") is False)


    def test_old_delivery_cannot_confirm_new_alert(self):
        from unittest.mock import Mock
        path = self.dir / "session-health.json"
        job = dict(role="lead", build="build", ref="sample")
        item = dict(job=job, at=0, batch="b", pending="replace", alert="old")
        path.write_text(json.dumps({"s": item}))
        client = Mock()
        def deliver(method, payload):
            tick.health_reply(self.dir, "b", {"s": dict(ack="replace", ok=True, successor="next")}, 1)
            return dict(target_session_id="build")
        client.call.side_effect = deliver
        tick.watch_sessions(client, [], self.dir, 0, "here")
        self.assertIn("next", json.loads(path.read_text())["s"]["alert"])
        tick.watch_sessions(client, [], self.dir, 2, "here")
        first, second = [call.args[1] for call in client.call.call_args_list]
        self.assertNotEqual(first["idempotency_key"], second["idempotency_key"])
        self.assertNotIn("alert", json.loads(path.read_text())["s"])

    def test_inspector_creation_failure_is_not_session_loss(self):
        from unittest.mock import Mock
        job = dict(address="s", device="here", role="lead", build="build", ref="a", expected=True)
        path = self.dir / "session-health.json"
        client = Mock()
        def dispatch(method, payload):
            if payload.get("silent"):
                raise RpcError("HOST_NOT_READY", "excluded-raw-message")
            return {"ok": False, "code": "DELIVERY_UNKNOWN"}
        client.call.side_effect = dispatch
        for now in (0, 300, 600, 900):
            self.assertEqual(tick.watch_sessions(client,[job],self.dir,now,"here"),0)
            item = json.loads(path.read_text())["s"]
            self.assertNotIn("awaiting",item)
            self.assertEqual(item.get("misses",0),0)
            self.assertEqual(item["probe_fault"]["code"],"HOST_NOT_READY")
            self.assertIn("巡检未发出",item["alert"])
            self.assertNotIn("pending",item)
        self.assertNotIn("excluded-raw-message",(self.dir/"due-log.jsonl").read_text())
        alerts = [c.args[1] for c in client.call.call_args_list if not c.args[1].get("silent")]
        self.assertEqual(len(alerts),3)
        self.assertEqual(len({a["idempotency_key"] for a in alerts}),1)
        self.assertTrue(all(a["target_session_id"]=="build" for a in alerts))

    def test_rpc_probe_only_recovers_after_valid_query(self):
        from unittest.mock import Mock
        job=dict(address="s",device="here",role="lead",ref="a",expected=True)
        path=self.dir/"session-health.json"
        def state():
            return json.loads(path.read_text())["s"]
        client=Mock()
        for n,(failure,kind) in enumerate([
            ("AGENT_NOT_READY","巡检未发出"),("INVALID_PARAMS","巡检未发出"),
            ("DELIVERY_UNKNOWN","结果不明"),("FORBIDDEN","权限拒绝"),
        ]):
            client.call.side_effect=RpcError(failure,"hidden-detail")
            self.assertEqual(tick.watch_sessions(client,[job],self.dir,n*300,"here"),0)
            self.assertEqual(state()["probe_fault"]["code"],failure)
            self.assertEqual(state()["probe_fault"]["kind"],kind)
            self.assertFalse(state().get("awaiting"))
            self.assertEqual(state().get("misses",0),0)
        client.call.side_effect=None
        client.call.return_value={}
        self.assertEqual(tick.watch_sessions(client,[job],self.dir,1200,"here"),0)
        self.assertEqual(state()["probe_fault"]["kind"],"结果不明")
        client.call.return_value={"session_id":"probe"}
        self.assertEqual(tick.watch_sessions(client,[job],self.dir,1500,"here"),1)
        self.assertIn("probe_fault",state())
        digest={"s":dict(ok=True,session_id="s",queued_count=0,phase="running")}
        self.assertEqual(tick.health_reply(self.dir,state()["batch"],digest,1501),[])
        self.assertNotIn("probe_fault",state())
        log=(self.dir/"due-log.jsonl").read_text()
        self.assertIn("巡检恢复",log)
        self.assertIn("AGENT_NOT_READY",log)
        self.assertNotIn("hidden-detail",log)

    def test_health_callbacks(self):
        from unittest.mock import Mock, patch
        client = Mock()
        client.call.return_value = dict(target_session_id="probe")
        job = dict(address="s", device="here", role="owner", dispatched=True, route="praise-write-logic", build="build", ref="a", expected=True)
        path = self.dir / "session-health.json"
        def state():
            return json.loads(path.read_text())["s"]
        def check(t, phase):
            self.assertEqual(tick.watch_sessions(client, [dict(job, ref="z", expected=False), job],
                                                 self.dir, t, "here"), 1)
            digest = dict(session_id="s", ok=True, phase=phase, queued_count=0, queue_paused=False,
                          suggested_route=True)
            plan = tick.health_reply(self.dir, state()["batch"], {"s": digest}, t+1)[0]
            self.assertIn("z", plan["context"])
            return plan["action"]
        def ack(t, **kw):
            tick.health_reply(self.dir, state()["batch"], {"s": kw}, t)
        self.assertEqual(check(0, "errored"), "resume")
        ack(2, ack="resume", ok=True)
        self.assertFalse(state().get("idleSent"))
        self.assertEqual(check(200, "idle"), "resume")
        ack(202, ack="resume", status="skipped", reason="running")
        self.assertTrue({"pending", "blocked", "alert"}.isdisjoint(state()))
        self.assertIn("skipped", (self.dir / "due-log.jsonl").read_text())
        self.assertEqual(check(400, "usage-limit"), "switch")
        ack(402, ack="switch", ok=False, retryable=True)
        self.assertEqual(check(600, "usage-limit"), "switch")
        ack(602, ack="switch", ok=False)
        self.assertTrue(state()["blocked"])
        path.write_text(json.dumps({"s": dict(at=0, batch="b", job=job, pending="replace")}))
        ack(410, ack="replace", ok=True, successor="next")
        self.assertIn("next", state()["alert"])
        items = {k: dict(batch="b", at=0, job=dict(job, session=k), awaiting=True) for k in ("s", "t")}
        path.write_text(json.dumps(items))
        with patch.object(tick.subprocess, "run", side_effect=[Mock(stdout="resume"), OSError()]):
            plans = tick.health_reply(self.dir, "b", {sid: dict(session_id=sid, ok=True, phase="idle", queued_count=0) for sid in items}, 1)
        self.assertEqual(len(plans), 1)
        self.assertEqual(state()["pending"], "resume")


    def test_failed_wake_still_checks_and_watch_error_isolated(self):
        from unittest.mock import Mock
        data = result(self.two)
        data["runs"][0]["watch"] = [dict(address="s11", role="owner", ref="a")]
        client = Mock()
        client.call.side_effect = lambda method, params: ({"ok": False} if params.get("target_session_id")
                                                          else {"target_session_id": "probe"})
        def run():
            return tick.run_once(client=client, reconcile=lambda: data, directory=self.dir, now=NOW, mode="ring")
        self.assertEqual(run()["watch"], 1)
        with patch.object(tick, "watch_sessions", side_effect=OSError()):
            self.assertEqual(run()["watch_error"], "OSError")

if __name__ == "__main__":
    unittest.main()
