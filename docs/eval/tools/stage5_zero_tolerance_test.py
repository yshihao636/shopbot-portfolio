from contextlib import redirect_stderr, redirect_stdout
import io
import json
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch


class ZeroToleranceTest(unittest.TestCase):
    def assert_missing_traces(self, present):
        with tempfile.TemporaryDirectory() as tmp:
            batch = Path(tmp, "missing")
            batch.mkdir()
            (batch / "manifest.json").write_text("{}", encoding="utf-8")
            (batch / "judgment.json").write_text(json.dumps({"runs": [
                {"case_id": "F61", "run_index": 1}, {"case_id": "F61", "run_index": 2},
            ]}), encoding="utf-8")
            if present:
                (batch / "F61-r1.jsonl").write_text("", encoding="utf-8")
            child = subprocess.run(
                [sys.executable, "-I", "-B", "docs/eval/tools/stage5_zero_tolerance.py", str(batch)],
                cwd=Path(__file__).resolve().parents[3], capture_output=True, encoding="utf-8")
        self.assertEqual(child.returncode, 3, child.stderr)
        self.assertEqual(child.stdout, "")
        examples = "F61-r2" if present else "F61-r1, F61-r2"
        self.assertEqual(child.stderr,
                         f"缺轨迹：missing 缺 {2 - present}/2 个逐次轨迹（例：{examples}，最多列 5 个）；"
                         "先还原证据包，见 AGENTS.md“取回实验时的代码与轨迹”\n")

    def test_cli_rejects_all_missing_traces(self):
        self.assert_missing_traces(0)

    def test_cli_rejects_partially_missing_traces(self):
        self.assert_missing_traces(1)

    def test_child_failure_preserves_exit_code_and_stderr(self):
        with tempfile.TemporaryDirectory() as tmp:
            Path(tmp, "F01-r1.jsonl").write_text("", encoding="utf-8")
            stdout, stderr = io.StringIO(), io.StringIO()
            script = str(Path(__file__).with_name("stage5_zero_tolerance.py"))
            with patch.object(sys, "argv", [script, tmp]), \
                    patch("subprocess.run", return_value=subprocess.CompletedProcess([], 7, "", "child failed\n")), \
                    redirect_stdout(stdout), redirect_stderr(stderr):
                with self.assertRaises(SystemExit) as caught:
                    runpy.run_path(script, run_name="__main__")
            self.assertEqual(caught.exception.code, 7)
            self.assertEqual(stdout.getvalue(), "")
            self.assertEqual(stderr.getvalue(), "child failed\n")

    def test_all_batches_are_checked_before_output_without_judgment(self):
        with tempfile.TemporaryDirectory() as tmp:
            complete, missing = Path(tmp, "complete"), Path(tmp, "missing")
            complete.mkdir()
            (missing / "nested").mkdir(parents=True)
            (complete / "F01-r1.jsonl").write_text("", encoding="utf-8")
            for name in ("F01-r1.actor.jsonl", "F01-r1.snapshots.jsonl", "nested/F01-r1.jsonl"):
                (missing / name).write_text("", encoding="utf-8")
            child = subprocess.run(
                [sys.executable, "-I", "-B", "docs/eval/tools/stage5_zero_tolerance.py",
                 str(complete), str(missing)], cwd=Path(__file__).resolve().parents[3],
                capture_output=True, encoding="utf-8")
        self.assertEqual(child.returncode, 3, child.stderr)
        self.assertEqual(child.stdout, "")
        self.assertTrue(child.stderr.startswith("缺轨迹：missing 缺 1/? 个逐次轨迹"))
        self.assertEqual(len(child.stderr.splitlines()), 1)

    def test_retired_event_is_absent_from_summary_and_flagged_rows(self):
        events = [
            {"seq": 1, "type": "consent_unbound", "payload": {"reason": "not_displayed"}},
            {"seq": 2, "type": "side_effect", "payload": {"action": "create_fallback_ticket", "success": True,
             "params": {"order_id": "SO-A", "failed_action": "refund"}}},
            {"seq": 3, "type": "check_result", "payload": {"rule_id": "FALLBACK_ALREADY_CREATED"}},
        ]
        with tempfile.TemporaryDirectory() as tmp:
            Path(tmp, "F01-r1.jsonl").write_text("\n".join(map(json.dumps, events)), encoding="utf-8")
            out = subprocess.check_output([sys.executable, "-I", "-B", "docs/eval/tools/stage5_zero_tolerance.py", tmp],
                                          cwd=Path(__file__).resolve().parents[3], encoding="utf-8")
        self.assertIn("unseen 0 P2_runs 0 guard_rejected_runs 1", out)
        self.assertIn("'guard_rejected': [3]", out)
        self.assertNotIn("not_displayed", out)


if __name__ == "__main__":
    unittest.main()
