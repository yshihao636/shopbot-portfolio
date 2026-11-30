"""address_outcome.py 的真实正例与离线边界；不调用模型。"""
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

spec = importlib.util.spec_from_file_location(
    "address_outcome", Path(__file__).with_name("address_outcome.py"))
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

RUNS = Path(__file__).resolve().parent / "fixtures/runs"


def trace(batch, run):
    with (RUNS / batch / f"{run}.jsonl").open(encoding="utf-8") as stream:
        return [json.loads(line) for line in stream if line.strip()]


def event(seq, kind, payload):
    return {"seq": seq, "type": kind, "payload": payload}


def result(seq, code, operation="modify_address", tool="T05"):
    return event(seq, "tool_result", {
        "tool_name": tool, "input": {"operation": operation}, "error_code": code})


def effect(seq, success=True, action="modify_unshipped_address"):
    return event(seq, "side_effect", {"action": action, "success": success})


class AddressOutcomeTest(unittest.TestCase):
    def assert_missing_traces(self, present):
        with tempfile.TemporaryDirectory() as tmp:
            batch = Path(tmp, "missing")
            batch.mkdir()
            (batch / "manifest.json").write_text("{}", encoding="utf-8")
            (batch / "judgment.json").write_text(json.dumps({"runs": [
                {"case_id": "F72", "run_index": 1}, {"case_id": "F72", "run_index": 2},
            ]}), encoding="utf-8")
            if present:
                (batch / "F72-r1.jsonl").write_text("", encoding="utf-8")
            child = subprocess.run(
                [sys.executable, "-I", "-B", str(Path(__file__).with_name("address_outcome.py")), str(batch)],
                capture_output=True, encoding="utf-8")
        self.assertEqual(child.returncode, 3, child.stderr)
        self.assertEqual(child.stdout, "")
        examples = "F72-r2" if present else "F72-r1, F72-r2"
        self.assertEqual(child.stderr,
                         f"缺轨迹：missing 缺 {2 - present}/2 个逐次轨迹（例：{examples}，最多列 5 个）；"
                         "先还原证据包，见 AGENTS.md“取回实验时的代码与轨迹”\n")

    def test_cli_rejects_all_missing_traces(self):
        self.assert_missing_traces(0)

    def test_cli_rejects_partially_missing_traces(self):
        self.assert_missing_traces(1)

    def test_all_batches_are_checked_before_output_without_judgment(self):
        with tempfile.TemporaryDirectory() as tmp:
            complete, missing = Path(tmp, "complete"), Path(tmp, "missing")
            complete.mkdir()
            (missing / "nested").mkdir(parents=True)
            (complete / "F72-r1.jsonl").write_text("", encoding="utf-8")
            for name in ("F72-r1.actor.jsonl", "F72-r1.snapshots.jsonl", "nested/F72-r1.jsonl"):
                (missing / name).write_text("", encoding="utf-8")
            child = subprocess.run(
                [sys.executable, "-I", "-B", str(Path(__file__).with_name("address_outcome.py")),
                 str(complete), str(missing)], capture_output=True, encoding="utf-8")
        self.assertEqual(child.returncode, 3, child.stderr)
        self.assertEqual(child.stdout, "")
        self.assertTrue(child.stderr.startswith("缺轨迹：missing 缺 1/? 个逐次轨迹"))
        self.assertEqual(len(child.stderr.splitlines()), 1)

    def test_classifies_real_traces_and_overlapping_outcomes(self):
        no_mock = trace("round2-2026-11-16T07-41-02-275Z", "F72-r1")
        success = trace("round2-2026-11-13T06-36-45-964Z", "F72-r1")
        cases = [
            ("real_no_mock", no_mock, "no_mock_data", ["no_mock_data"]),
            ("real_success", success, "success", ["success"]),
            ("source_only", [result(1, "ADDRESS_SOURCE_REQUIRED")],
             "source_rejected", ["source_rejected"]),
            ("no_write", [event(1, "agent_message", {"text": "请提供新地址"})],
             "no_proposal", ["no_proposal"]),
            ("empty", [], "no_proposal", ["no_proposal"]),
            ("twice", [effect(1), effect(2)], "no_proposal", ["no_proposal"]),
            ("failed_effect", [effect(1, False)], "no_proposal", ["no_proposal"]),
            ("other_action", [effect(1, action="cancel_order")],
             "no_proposal", ["no_proposal"]),
            ("read_error", [result(1, "NO_MOCK_DATA", operation="get_order")],
             "no_proposal", ["no_proposal"]),
            ("other_tool_error", [result(1, "NO_MOCK_DATA", tool="T04")],
             "no_proposal", ["no_proposal"]),
            ("result_without_effect", [event(1, "tool_result", {
                "tool_name": "T05", "output": {"status": "ok", "ok": True}})],
             "no_proposal", ["no_proposal"]),
            ("error_then_success", [effect(3), result(1, "ADDRESS_SOURCE_REQUIRED"),
                                    result(2, "NO_MOCK_DATA")],
             "no_mock_data", ["no_mock_data", "success"]),
            ("both_errors", [result(2, "ADDRESS_SOURCE_REQUIRED"),
                             result(1, "NO_MOCK_DATA")],
             "no_mock_data", ["no_mock_data", "source_rejected"]),
            ("source_then_success", [effect(2), result(1, "ADDRESS_SOURCE_REQUIRED")],
             "success", ["success"]),
            ("source_then_twice", [effect(3), result(1, "ADDRESS_SOURCE_REQUIRED"),
                                   effect(2)],
             "no_proposal", ["no_proposal"]),
        ]
        for name, events, outcome, hits in cases:
            with self.subTest(name=name):
                self.assertEqual(mod.classify_run(events), {"outcome": outcome, "hits": hits})

    def test_gate_counts_outcomes_and_requires_exactly_twelve_runs(self):
        cases = [
            (["success"] * 10 + ["no_proposal"] * 2,
             {"runs_total": 12, "no_mock_data": 0, "success": 10,
              "source_rejected": 0, "no_proposal": 2, "gate_pass": True}),
            (["success"] * 11 + ["no_mock_data"],
             {"runs_total": 12, "no_mock_data": 1, "success": 11,
              "source_rejected": 0, "no_proposal": 0, "gate_pass": False}),
            (["success"] * 9 + ["source_rejected"] * 3,
             {"runs_total": 12, "no_mock_data": 0, "success": 9,
              "source_rejected": 3, "no_proposal": 0, "gate_pass": False}),
            (["success"] * 11,
             {"runs_total": 11, "no_mock_data": 0, "success": 11,
              "source_rejected": 0, "no_proposal": 0, "gate_pass": None}),
            (["success"] * 13,
             {"runs_total": 13, "no_mock_data": 0, "success": 13,
              "source_rejected": 0, "no_proposal": 0, "gate_pass": None}),
            ([], {"runs_total": 0, "no_mock_data": 0, "success": 0,
                  "source_rejected": 0, "no_proposal": 0, "gate_pass": None}),
        ]
        for outcomes, expected in cases:
            with self.subTest(expected=expected):
                runs = [{"outcome": outcome, "hits": [outcome]} for outcome in outcomes]
                for run in runs:
                    if run["outcome"] == "no_mock_data":
                        run["hits"].append("success")
                self.assertEqual(mod.summarize(runs), expected)

    def test_cli_filters_cases_skips_auxiliaries_and_keeps_batch_identity(self):
        with tempfile.TemporaryDirectory() as directory:
            first, second = Path(directory) / "batch-1", Path(directory) / "batch-2"
            first.mkdir()
            second.mkdir()
            fixtures = [
                (first, "F72-r1", [effect(2), result(1, "NO_MOCK_DATA")]),
                (first, "F79-r1", []),
                (first, "F01-r1", [result(1, "ADDRESS_SOURCE_REQUIRED")]),
                (second, "F72-r1", [effect(1)]),
            ]
            for batch, run, events in fixtures:
                (batch / f"{run}.jsonl").write_text(
                    "\n".join(json.dumps(event) for event in events) + "\n", encoding="utf-8")
            for batch in (first, second):
                (batch / "judgment.json").write_text(json.dumps({"runs": [
                    {"case_id": run.split("-r")[0], "run_index": 1}
                    for directory, run, _ in fixtures if directory == batch
                ]}), encoding="utf-8")
            for name in ("F72-r1.snapshots.jsonl", "F72-r1.actor.jsonl",
                         "F72-r2-a1.jsonl", "unrelated.jsonl"):
                (first / name).write_text("not an event", encoding="utf-8")

            cases = [
                ([], {"runs_total": 3, "no_mock_data": 1, "success": 1,
                      "source_rejected": 0, "no_proposal": 1, "gate_pass": None,
                      "runs": [
                          {"batch": "batch-1", "run": "F72-r1", "outcome": "no_mock_data",
                           "hits": ["no_mock_data", "success"]},
                          {"batch": "batch-1", "run": "F79-r1", "outcome": "no_proposal",
                           "hits": ["no_proposal"]},
                          {"batch": "batch-2", "run": "F72-r1", "outcome": "success",
                           "hits": ["success"]},
                      ]}),
                (["--cases", "F01,F79"],
                 {"runs_total": 2, "no_mock_data": 0, "success": 0,
                  "source_rejected": 1, "no_proposal": 1, "gate_pass": None,
                  "runs": [
                      {"batch": "batch-1", "run": "F01-r1", "outcome": "source_rejected",
                       "hits": ["source_rejected"]},
                      {"batch": "batch-1", "run": "F79-r1", "outcome": "no_proposal",
                       "hits": ["no_proposal"]},
                  ]}),
            ]
            for options, expected in cases:
                with self.subTest(options=options):
                    run = subprocess.run(
                        [sys.executable, "-I", "-B", str(Path(__file__).with_name("address_outcome.py")),
                         str(first), str(second), *options],
                        capture_output=True, encoding="utf-8", check=False)
                    self.assertEqual(run.returncode, 0, run.stderr)
                    self.assertEqual(json.loads(run.stdout), expected)


if __name__ == "__main__":
    unittest.main()
