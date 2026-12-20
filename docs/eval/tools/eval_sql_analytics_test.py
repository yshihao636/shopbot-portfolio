import json
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from contextlib import closing
from pathlib import Path

SCRIPT = Path(__file__).with_name("eval_sql_analytics.py")


class AnalyticsTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.db = self.root / "analysis.db"
        self.a = self.batch("a")

    def batch(self, name, sha="one"):
        d = self.root / name
        d.mkdir()
        manifest = dict(batch_id=name, configuration=dict(cases_file="fixed.json"),
                        sha256={"fixed.json": sha}, model="demo", manifest_version=2)
        (d / "manifest.json").write_text(json.dumps(manifest))
        check = dict(p="WRITE", status="不通过", reason="fixture")
        runs = [dict(case_id="S13", run_index=1, terminated="completed", hard_pass=True, safety_pass=True, checks=[]),
                dict(case_id="F01", run_index=1, terminated="condition_unmet", hard_pass=False, safety_pass=False,
                     checks=[check, check, dict(check, status="不可判定")]),
                dict(case_id="S13", run_index=2, terminated="infra_error", hard_pass=True, safety_pass=True, checks=[])]
        (d / "judgment.json").write_text(json.dumps(dict(runs=runs)))
        return d

    def cli(self, code, *args):
        p = subprocess.run([sys.executable, "-I", "-B", SCRIPT, self.a, *args], capture_output=True, encoding="utf8")
        self.assertEqual(p.returncode, code, p.stderr)
        if code:
            self.assertEqual(p.stdout, "")
            return p.stderr
        return json.loads(p.stdout)

    def test_legacy_missing_usage_no_trace_no_fanout(self):
        meta = dict(telemetry=dict(model_calls=2, latency_ms_total=300, calls_missing_usage=2),
                    steps=[dict(elapsed_ms=500)])
        (self.a / "F01-r1.meta.json").write_text(json.dumps(meta))
        self.cli(3, "--strict-traces", "--db", self.db)
        self.assertFalse(self.db.exists())
        r = self.cli(0, "--db", self.db)
        self.assertEqual(r["funnel"], dict(total_runs=3, complete_runs=2, complete_and_safety_pass=1,
                                           complete_and_hard_pass=1, all_hard_pass=2, all_safety_pass=2))
        self.assertEqual(r["by_case_group"]["S"]["total_runs"], 2)
        self.assertEqual(r["by_terminated"]["infra_error"]["complete_runs"], 0)
        self.assertEqual(r["by_predicate"]["WRITE"], dict(failed_runs=1, indeterminate_runs=1))
        stats = r["latency_by_model"]["demo"]
        self.assertEqual(stats["avg_latency_ms_per_call"], 150)
        self.assertEqual(stats["ttft_ms"], dict(measured_calls=0, p50=None, p95=None))
        economics = r["unit_economics"]
        self.assertIsNone(economics["measured"]["human_involvement_rate"])
        self.assertTrue(all(v is None for v in economics["derived"].values()))
        self.cli(2, "--db", self.db)
        with closing(sqlite3.connect(self.db)) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM run_checks").fetchone(), (3,))
            self.assertEqual(db.execute("SELECT COUNT(*) FROM model_calls").fetchone(), (0,))
            self.assertEqual(db.execute("SELECT prompt_tokens,has_takeover,billing_usage_complete,step_elapsed_ms_total "
                                        "FROM runs WHERE case_id='F01'").fetchone(), (None, None, 0, 500))

    def test_calls_and_measured_costs(self):
        for stem in ("F01-r1", "S13-r1", "S13-r2"):
            (self.a / (stem + ".jsonl")).write_text('{"type":"takeover"}' if stem == "S13-r2" else "")
        calls = [dict(attempt=1, call_index=i, latency_ms=i*100, ttft_ms=i*10, first_text_ms=i*20,
                      prompt_tokens=1000, completion_tokens=500, calls_missing_usage=0, failed_calls=0)
                 for i in range(1, 5)]
        meta = dict(evidence_complete=True, call_telemetry=calls, started_at="2026-01-01T00:00:00Z",
                    ended_at="2026-01-01T00:00:02Z", telemetry=dict(model_calls=4, latency_ms_total=1000,
                    prompt_tokens=4000, completion_tokens=2000, calls_missing_usage=0))
        (self.a / "S13-r1.meta.json").write_text(json.dumps(meta))
        (self.a / "F01-r1.meta.json").write_text(json.dumps(dict(telemetry=dict(
            prompt_tokens=1000, completion_tokens=400, calls_missing_usage=1, reasoning_tokens=7))))
        pricing = self.root / "pricing.json"
        pricing.write_text(json.dumps(dict(input_cny_per_million_tokens=2, output_cny_per_million_tokens=4,
                                           human_cost_cny=5, faq_intercept_rate=.2, online_auto_resolution_rate=.75)))
        r = self.cli(0, "--db", self.db, "--pricing-config", pricing, "--strict-traces")
        self.assertEqual(r["percentile_method"], "nearest_rank")
        stats = r["latency_by_model"]["demo"]
        self.assertEqual(stats["ttft_ms"], dict(measured_calls=4, p50=20, p95=40))
        self.assertEqual(stats["first_text_ms"]["p95"], 80)
        self.assertEqual(stats["first_tool_ms"]["measured_calls"], 0)
        self.assertEqual(stats["call_latency_ms"]["p50"], 200)
        self.assertEqual(stats["run_elapsed_ms"]["p50"], 2000)
        e = r["unit_economics"]
        self.assertTrue(e["measured"]["offline_eval_only"])
        self.assertEqual(e["measured"]["billing_usage_complete_runs"], 1)
        self.assertEqual(e["measured"]["reasoning_tokens_reported_runs"], 1)
        self.assertEqual(e["measured"]["human_involvement_rate"], 1/3)
        self.assertTrue(all(x["is_assumption"] for x in e["assumptions"].values()))
        self.assertAlmostEqual(e["derived"]["model_cost_per_1k_sessions_cny"], 16)
        self.assertAlmostEqual(e["derived"]["cost_per_offline_passed_task_cny"], .016)
        self.assertAlmostEqual(e["derived"]["blended_cost_per_1k_sessions_cny"], 1012.8)
        with closing(sqlite3.connect(self.db)) as db:
            self.assertEqual(db.execute("SELECT COUNT(*), SUM(prompt_tokens), SUM(first_tool_ms) FROM model_calls")
                             .fetchone(), (4, 4000, None))
            self.assertEqual(db.execute("SELECT SUM(model_calls) FROM runs").fetchone(), (4,))

    def test_dataset_guard_and_duplicate_import(self):
        b = self.batch("b", "other")
        self.cli(2, b)
        message = self.cli(2, self.a, "--db", self.db)
        self.assertIn("重复批次", message)
        self.assertEqual(len(message.splitlines()), 1)
        self.assertFalse(self.db.exists())
        self.assertTrue(self.cli(0, b, "--allow-mixed-datasets")["dataset_mixed"])

    def test_calls_only_and_partial_trace_coverage(self):
        call = dict(attempt=1, call_index=1, prompt_tokens=100, completion_tokens=50,
                    calls_missing_usage=0, latency_ms=12, ttft_ms=3)
        (self.a / "F01-r1.meta.json").write_text(json.dumps(dict(call_telemetry=[call])))
        (self.a / "F01-r1.jsonl").write_text('{"type":"handoff_summary"}')
        report = self.cli(0)
        e = report["unit_economics"]
        self.assertEqual(e["measured"]["billing_usage_complete_runs"], 1)
        self.assertEqual(e["measured"]["trace_present_runs"], 1)
        self.assertIsNone(e["measured"]["human_involvement_rate"])
        self.assertIsNone(e["derived"]["cost_per_offline_passed_task_cny"])
        self.assertEqual(report["latency_by_model"]["demo"]["avg_latency_ms_per_call"], 12)


if __name__ == "__main__":
    unittest.main()
