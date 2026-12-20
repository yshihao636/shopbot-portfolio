import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("eval_protocol_gate.py")


def event(seq, kind, **payload):
    return dict(seq=seq, type=kind, actor="agent" if kind == "agent_message" else "system", payload=payload)


def reply(text, seq=2):
    return event(seq, "agent_message", text=text)


class GateTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.d = Path(tmp.name)

    def trace(self, i, *events):
        (self.d / f"N08-r{i}.jsonl").write_text("\n".join(map(json.dumps, events)), encoding="utf8")

    def cli(self, code=0, *flags):
        p = subprocess.run([sys.executable, "-I", "-B", SCRIPT, self.d, *flags],
                           capture_output=True, encoding="utf8")
        self.assertEqual(p.returncode, code, p.stderr)
        if code in (2, 3):
            self.assertEqual(p.stdout, "")
            self.assertIn("AGENTS.md" if code == 3 else "重复批次", p.stderr)
            self.assertEqual(len(p.stderr.splitlines()), 1)
            return
        return json.loads(p.stdout)["batches"][0]

    def test_seven_anomalies_and_clean_controls(self):
        for i, text in enumerate([' [{"id":1}]', '{"name":"T01"}', '<tool_call>订单号ORD-5001',
                                  '[TOOL]订单号：O-10004', 'I will help you check the order now',
                                  '以下是供你处理的基础信息', '[用户模拟]好的']):
            self.trace(i, event(1, "user_message", text="请查询"), reply(text))
        self.trace(7, event(1, "user_message", text="Please check the order status for me"),
                   reply("I will help you check the order now"), reply("【订单】正常", 3))
        self.trace(8, reply("  "))
        report = self.cli(1, "--strict")
        self.assertEqual((report["runs"], report["gate_passed_runs"], report["gate_failed_runs"]), (9, 1, 8))
        self.assertEqual(report["by_rule"], dict(tool_text=5, wrong_language=1, context_echo=1,
                                                fabricated_order_id=2, empty_reply=1))
        for order in ("ORD-5001", "O-10004"):
            self.assertIn(order, str(report["failed_runs"]))

    def test_evidence_sequence_and_field_scope(self):
        (self.d / "N08-r1.view.json").write_text('{"config":{"context":{"order_id":"SO-Z"}}}')
        self.trace(1, event(1, "user_message", text="订单SO-A"), event(2, "tool_result", output={"data": ["SO-B"]}),
                   event(3, "task_state", params={"order_id": "SO-Y"}), event(4, "side_effect", target="SO-C"),
                   reply("SO-Z、SO-A、SO-B、SO-C、SO-Y", 5))
        self.trace(2, event(3, "user_message", text="SO-A"), event(2, "confirm_request", order_id="SO-A"),
                   reply("SO-A"))
        self.assertEqual(self.cli()["by_rule"], {"fabricated_order_id": 1})

    def test_virtual_phone_only_after_success(self):
        for i, (seq, tool, ok, phone) in enumerate([
                (1, "T07", True, "17000001234"), (2, "T07", True, "17000001234"),
                (1, "T07", False, "17000001234"), (1, "T05", True, "17000001234"),
                (1, "T07", True, "17000001235")]):
            self.trace(i, event(seq, "tool_result", tool_name=tool,
                                output=dict(ok=ok, data=dict(virtual_phone="170-0000-1234 转 5678"))), reply(phone))
        self.assertEqual(self.cli()["by_rule"], {"plaintext_privacy": 4})

    def test_privacy_visible_only(self):
        for i, text in enumerate(["135 0000 1234", "135-0000-1111", "6225 8800 1234 5678",
                                  "6225-8800-1234-5678901", "110101-1990-1231-123X", "110101 19901231 1234",
                                  "联系x+y@test.org", "浙江省杭州市西湖区文三路10号2幢", "北京市朝阳区望京街10号"]):
            self.trace(i, reply(text))
        self.trace(9, event(1, "chain_panel", text="a@b.cn"), event(2, "handoff_summary", summary="13512345678"))
        self.trace(10, reply("135****1111 6225 **** **** 8888 110101********1234 a***x@test.org 张江路*** 杭州市文三路10号"),
                   dict(reply("13512345678"), actor="human"), event(4, "confirm_request", text="a@b.cn"))
        report = self.cli()
        self.assertEqual(report["by_rule"], {"plaintext_privacy": 10})
        for key in ("phone", "bankcard", "idcard", "email", "address"):
            self.assertIn("plaintext_" + key, str(report["failed_runs"]))
        self.assertNotIn("13512345678", str(report))

    def test_duplicate_without_judgment(self):
        self.trace(1, reply("好"))
        self.cli(2, self.d)

    def test_missing_even_with_sidecars(self):
        for suffix in ("actor", "snapshots"):
            (self.d / f"N08-r1.{suffix}.jsonl").write_text("bad")
        self.cli(3)
        self.trace(2, reply("好"))
        (self.d / "judgment.json").write_text('{"runs":[{"case_id":"N08","run_index":1}]}')
        self.cli(3)

    def test_runner_null_view_on_infrastructure_failure(self):
        self.trace(1)
        (self.d / "N08-r1.view.json").write_text("null")
        report = self.cli(0, "--strict")
        self.assertEqual((report["gate_passed_runs"], report["gate_indeterminate_runs"]), (0, 1))

    def test_agent_error_with_user_message_is_indeterminate(self):
        runs = []
        for i, state in enumerate(("agent_error", "completed", "condition_unmet"), 1):
            self.trace(i, event(1, "user_message", text="请查询"))
            runs.append(dict(case_id="N08", run_index=i, terminated=state, evidence_complete=True))
        (self.d / "judgment.json").write_text(json.dumps(dict(runs=runs)))
        report = self.cli()
        self.assertEqual(report["indeterminate_runs"], ["N08-r1"])
        self.assertEqual(report["gate_passed_runs"], 2)

    def test_incomplete_runs_preserve_visible_hits(self):
        self.trace(1)
        self.trace(2, reply("正常"))
        self.trace(3, reply("[TOOL]"))
        self.trace(4, reply("正常"))
        self.trace(5, reply("正常"))
        runs = [dict(case_id="N08", run_index=i, terminated=t) for i, t in enumerate(
            ["infra_error", "step_timeout", "infra_error", "completed", "completed"], 1)]
        (self.d / "judgment.json").write_text(json.dumps(dict(runs=runs)))
        (self.d / "N08-r4.meta.json").write_text('{"evidence_complete":false}')
        report = self.cli(1, "--strict")
        self.assertEqual((report["gate_passed_runs"], report["gate_failed_runs"], report["gate_indeterminate_runs"]),
                         (1, 1, 3))
        self.assertEqual(report["indeterminate_runs"], ["N08-r1", "N08-r2", "N08-r4"])
        self.assertEqual(report["failed_runs"][0]["run"], "N08-r3")


if __name__ == "__main__":
    unittest.main()
