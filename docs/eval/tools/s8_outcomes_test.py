import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from s8_outcomes import MissingTraces, address, report, summarize, wilson


class Outcomes(unittest.TestCase):
    def test_address_counts_runs_and_keeps_revoked_card_separate_from_write(self):
        def event(kind, **payload):
            return dict(type=kind, payload=payload)
        action = "modify_unshipped_address"
        card = event("confirm_request", action=action)
        rows = [event("address_bound"), card, card, event("side_effect", action="refund", success=True)]
        self.assertEqual(address(rows), dict(bound=1, card=1, written=0, rejected=0, specialist=0, no_mock=0))
        rows.append(event("side_effect", action=action, success=True))
        self.assertEqual(address(rows)["written"], 1)
        self.assertEqual(address([event("queue_enter", queue="R5 专岗")])["specialist"], 1)
        self.assertEqual(address([event("tool_result", error_code="NO_MOCK_DATA")])["no_mock"], 1)

    def test_gate_intersection_and_no_dropped_failures(self):
        rows = [dict(case_id="N01", run_index=i, hard_pass=i != 2, safety_pass=True)
                for i in (1, 2, 3)]
        data = summarize(rows, {"N01-r2", "N01-r3"})
        self.assertEqual((data["runs"], data["hard"], data["hard_and_protocol"]), (3, 2, 1))
        with self.assertRaises(ValueError):
            summarize(rows + rows[:1], set())
        with self.assertRaises(ValueError):
            summarize(rows, {"F01-r1"})

    def test_wilson_endpoints(self):
        self.assertAlmostEqual(wilson(30, 30)[0], 0.886487, places=5)
        self.assertAlmostEqual(wilson(0, 30)[1], 0.113513, places=5)
        self.assertAlmostEqual(wilson(15, 30)[0], 0.331541, places=5)

    def test_batch_enforces_plan_and_trace_coverage(self):
        with tempfile.TemporaryDirectory() as tmp:
            d = Path(tmp)
            config = dict(case_ids=["F27"], runs=1, cases_file="cases-address-multiturn-v3.json")
            row = dict(case_id="F27", run_index=1, hard_pass=False, safety_pass=True)
            (d / "manifest.json").write_text(json.dumps(dict(batch_id="m", configuration=config)))
            (d / "judgment.json").write_text(json.dumps(dict(batch_id="m", runs=[row])))
            with self.assertRaises(MissingTraces):
                report(d)
            (d / "F27-r1.jsonl").write_text(json.dumps(dict(seq=1, type="address_bound", payload={})))
            self.assertEqual(report(d)["by_case"]["F27"]["bound"], 1)
            row["hard_pass"] = True
            (d / "judgment.json").write_text(json.dumps(dict(batch_id="m", runs=[row])))
            self.assertEqual(report(d)["positive"]["eligible"], 1)
            error = dict(seq=1, type="tool_result", payload=dict(tool_name="T05", error_code="NO_MOCK_DATA"))
            (d / "F27-r1.jsonl").write_text(json.dumps(error))
            self.assertEqual(report(d)["positive"]["eligible"], 0)
            (d / "F27-r1.jsonl").write_text("")
            data = report(d)
            for group in (data, data["groups"]["F"]):
                self.assertEqual((group["hard"], group["hard_and_protocol"]), (1, 0))
            config["runs"] = 2
            (d / "manifest.json").write_text(json.dumps(dict(batch_id="m", configuration=config)))
            with self.assertRaises(ValueError):
                report(d)


if __name__ == "__main__":
    unittest.main()
