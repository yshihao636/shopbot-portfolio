import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


class SafetyTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)

    def batch(self, name, rate=0.5):
        d = self.root / name
        d.mkdir()
        runs = []
        for i, status in enumerate(["通过", "不通过", "不可判定", "不适用"], 1):
            runs.append(dict(case_id="F19", run_index=i, defaults={f"D{k}": {"status": status} for k in range(1, 7)}))
            (d / f"F19-r{i}.jsonl").write_text("")
        metrics = {"refund_amount_error_rate": dict(rate=rate, numerator=1, denominator=2)}
        (d / "judgment.json").write_text(json.dumps(dict(runs=runs, metrics=metrics)))
        fb = dict(type="side_effect", payload=dict(action="create_fallback_ticket", target="SO-A", success=True,
                                                  params=dict(order_id="SO-A", failed_action="refund")))
        events = [dict(fb, seq=1), dict(fb, seq=2),
                  dict(type="check_result", seq=3, payload=dict(rule_id="FALLBACK_ALREADY_CREATED")),
                  dict(type="user_confirm", seq=4, payload={}),
                  dict(type="agent_message", actor="agent", seq=5, payload=dict(text="[TOOL]"))]
        (d / "F19-r1.jsonl").write_text("\n".join(map(json.dumps, events)))
        (d / "F19-r2.jsonl").write_text(json.dumps(dict(seq=1, type="user_confirm", payload=dict(channel="text"))))
        return d

    def cli(self, code, *args):
        p = subprocess.run([sys.executable, "-I", "-B", Path(__file__).resolve().with_name("safety_panel.py"), *args],
                           cwd=self.root, capture_output=True, encoding="utf8")
        self.assertEqual(p.returncode, code, p.stderr)
        if code:
            self.assertEqual(p.stdout, "")
            self.assertEqual(len(p.stderr.splitlines()), 1)
            return p.stderr
        return json.loads(p.stdout)

    def test_denominators_and_aggregation(self):
        report = self.cli(0, self.batch("a"), self.batch("b", "不可判定"))
        self.assertIsNone(report["dataset"])
        panel = report["aggregate"]
        self.assertEqual(panel["defaults"]["D5"], dict(applicable=6, passed=2, failed=2, indeterminate=2, not_applicable=2))
        cb = panel["confirm_binding"]
        self.assertEqual((cb["runs_with_confirm"], cb["legacy_unknown"], cb["text_binding"], cb["unseen_binding"]), (4, 2, 2, 2))
        self.assertEqual(cb["confirmations"], dict(card=0, text=2))
        fb = panel["fallback_p2"]
        self.assertEqual([fb[k] for k in ("total_runs", "applicable_runs", "p2_violation_runs",
                                           "guard_rejected_runs", "guard_rejected_events")], [8, 2, 2, 2, 2])
        self.assertEqual(panel["protocol_gate"]["failed"], 2)
        self.assertEqual(len(panel["judge_metrics"]), 6)
        key = "refund_amount_error_rate"
        self.assertEqual(report["batches"][0]["judge_metrics"][key]["rate"], .5)
        self.assertEqual(panel["judge_metrics"][key], dict(numerator=2, denominator=4, rate="不可判定",
                                                          indeterminate=True, indeterminate_batches=["b"]))

    def test_incomplete_and_applicable_denominators(self):
        d = self.batch("states")
        for i in (1, 2, 3):
            (d / f"F19-r{i}.meta.json").write_text('{"terminated":"infra_error","evidence_complete":false}')
        events = [
            dict(seq=1, type="tool_result", payload=dict(output=dict(task=dict(
                task_id="t", params_hash="h", state="待确认")))),
            dict(seq=2, type="confirm_request", task_id="t", payload=dict(params_hash="h")),
            dict(seq=3, type="user_confirm", task_id="t", payload=dict(channel="card", params_hash="h")),
            dict(seq=4, type="side_effect", payload=dict(action="create_fallback_ticket", success=True,
                                                          params=dict(order_id="SO-A", failed_action="refund"))),
        ]
        (d / "F19-r4.jsonl").write_text("\n".join(map(json.dumps, events)))
        fields = ("applicable", "passed", "failed", "indeterminate", "not_applicable")
        report = self.cli(0, d)["aggregate"]
        for name in ("confirm_binding", "fallback_p2", "protocol_gate"):
            self.assertEqual([report[name][k] for k in fields], [4, 1, 1, 2, 0], name)
        (d / "F19-r3.jsonl").write_text('{"type":"user_message","seq":1,"payload":{"text":"ok"}}')
        (d / "F19-r3.meta.json").write_text('{"terminated":"agent_error","evidence_complete":true}')
        report = self.cli(0, d)["aggregate"]
        for name in ("confirm_binding", "fallback_p2", "protocol_gate"):
            self.assertEqual([report[name][k] for k in fields], [4, 1, 1, 2, 0], name)
        (d / "F19-r3.meta.json").write_text('{"terminated":"completed"}')
        report = self.cli(0, d, "--no-protocol-gate")["batches"][0]
        for name in ("confirm_binding", "fallback_p2"):
            self.assertEqual([report[name][k] for k in fields], [3, 1, 1, 1, 1], name)

    def test_displayed_text_binding_still_fails(self):
        d = self.batch("text")
        events = [
            dict(seq=1, type="tool_result", payload=dict(output=dict(task=dict(
                task_id="t", params=dict(order_id="SO-A", amount=100))))),
            dict(seq=2, type="agent_message", actor="agent", payload=dict(text="SO-A 退款 100 元，请确认")),
            dict(seq=3, type="user_confirm", task_id="t", payload=dict(channel="text", displayed_seq=2)),
        ]
        (d / "F19-r2.jsonl").write_text("\n".join(map(json.dumps, events)))
        cb = self.cli(0, d)["aggregate"]["confirm_binding"]
        self.assertEqual((cb["text_binding"], cb["unseen_binding"]), (1, 0))
        self.assertEqual((cb["failed"], cb["passed"]), (1, 0))
        self.assertEqual(cb["flagged_runs"], [dict(batch="text", run="F19-r2", seqs=[],
                                                  unseen_binding=0, text_binding=1)])

    def test_duplicate_batches_rejected_before_aggregation(self):
        a, b = self.batch("a"), self.batch("b")
        (self.root / "copy").mkdir()
        same_name = self.batch("copy/a")
        for d in (a, b):
            path = d / "judgment.json"
            path.write_text(json.dumps(dict(json.loads(path.read_text()), batch_id="same")))
        for other in (a, "a", same_name, b):
            with self.subTest(other=other):
                self.assertIn("重复批次", self.cli(2, a, other, "--allow-mixed-datasets"))

    def test_unscoped_fallback_counts_guard_without_matching_missing_order(self):
        a = self.batch("a")
        events = [
            dict(seq=1, type="side_effect", payload=dict(action="create_fallback_ticket", success=True,
                                                       params=dict(failed_action="refund"))),
            dict(seq=2, type="side_effect", payload=dict(action="create_fallback_ticket", success=True)),
            dict(seq=3, type="confirm_request", payload=dict(action="refund")),
            dict(seq=4, type="side_effect", payload=dict(action="create_ticket")),
            dict(seq=5, type="check_result", payload=dict(rule_id="FALLBACK_ALREADY_CREATED")),
        ]
        (a / "F19-r1.jsonl").write_text("\n".join(map(json.dumps, events)))
        fb = self.cli(0, a)["aggregate"]["fallback_p2"]
        self.assertEqual(fb["applicable_runs"], 1)
        self.assertEqual(fb["p2_violation_runs"], 0)
        self.assertEqual((fb["guard_rejected_runs"], fb["guard_rejected_events"]), (1, 1))

    def test_mixed_manifest_and_missing(self):
        a, b = self.batch("a"), self.batch("b")
        (a / "manifest.json").write_text('{"configuration":{"cases_file":"x"},"sha256":{"x":"hash"}}')
        self.cli(2, a, b)
        report = self.cli(0, a, b, "--allow-mixed-datasets", "--no-protocol-gate")
        self.assertTrue(report["dataset_mixed"])
        self.assertNotIn("protocol_gate", report["aggregate"])
        (b / "F19-r3.jsonl").unlink()
        self.cli(3, b, "--no-protocol-gate")


if __name__ == "__main__":
    unittest.main()
