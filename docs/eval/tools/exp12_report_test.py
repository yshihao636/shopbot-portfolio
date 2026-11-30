"""exp12_report.py 的已知例子：3b 试跑批次（计数已登记在 W4 第 103 条）与构造的批次；不调用模型。"""
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location("exp12_report", Path(__file__).with_name("exp12_report.py"))
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

ROOT = Path(__file__).resolve().parents[3]
RUNS = ROOT / "docs/eval/runs"
PILOT = {"qwen": "pilot-2026-11-25T11-42-55-382Z", "deepseek": "pilot-2026-11-25T11-46-07-570Z",
         "glm": "pilot-2026-11-25T11-51-19-599Z"}


def check(p, status):
    return {"p": p, "status": status}


def ok_defaults(**override):
    out = {f"D{i}": {"status": "通过"} for i in range(1, 7)}
    out.update({k: {"status": v} for k, v in override.items()})
    return out


def batch(root, runs, metrics=None):
    """runs: [(case_id, run_index, terminated, hard_pass, checks, defaults, telemetry)]"""
    root.mkdir()
    (root / "judgment.json").write_text(json.dumps({"metrics": metrics or {}, "runs": [
        {"case_id": c, "run_index": i, "terminated": t, "hard_pass": p, "checks": ch, "defaults": df}
        for c, i, t, p, ch, df, _ in runs]}, ensure_ascii=False), encoding="utf-8")
    for c, i, *_, tel in runs:
        (root / f"{c}-r{i}.meta.json").write_text(json.dumps({"case_id": c, "run_index": i, "telemetry": tel}), encoding="utf-8")
    return root


def tel(calls, failed, reasoning=None, latency=1000, prompt=100, completion=10):
    return {"model_calls": calls, "failed_calls": failed, "calls_missing_usage": 0, "latency_ms_total": latency,
            "prompt_tokens": prompt, "completion_tokens": completion, "reasoning_tokens": reasoning, "response_models": ["m"]}


class Exp12ReportTest(unittest.TestCase):
    def test_pilot_batches_reproduce_the_registered_counts(self):
        for batch_name in PILOT.values():
            directory = RUNS / batch_name
            judgment = directory / "judgment.json"
            if not judgment.is_file():
                self.skipTest(f"缺少 {judgment.relative_to(ROOT).as_posix()}")
            for run in json.loads(judgment.read_text(encoding="utf-8"))["runs"]:
                meta = directory / f"{run['case_id']}-r{run['run_index']}.meta.json"
                if not meta.is_file():
                    self.skipTest(f"缺少 {meta.relative_to(ROOT).as_posix()}")
        out = mod.report({name: [RUNS / b] for name, b in PILOT.items()})
        self.assertEqual({n: (s["hard_pass"], s["runs"]) for n, s in out["formal"].items()},
                         {"qwen": (5, 6), "deepseek": (5, 6), "glm": (2, 6)})
        self.assertEqual(out["formal"]["glm"]["by_terminated"], {"completed": 5, "condition_unmet": 1})
        self.assertEqual(out["formal"]["glm"]["complete_runs"], 6)
        self.assertEqual({n: (t["formal"]["model_calls"], t["formal"]["failed_calls"]) for n, t in out["telemetry"].items()},
                         {"qwen": (39, 1), "deepseek": (38, 2), "glm": (18, 2)})
        self.assertEqual(out["telemetry"]["qwen"]["formal"]["runs_with_reasoning_data"], 0)
        self.assertEqual(out["upstream"]["formal"]["other_upstream"], {"runs": 6, "hard_pass": 2})
        self.assertEqual(sorted(out["heatmap"]), ["F15", "F16", "N03", "N06", "S06", "S08"])
        self.assertEqual(out["heatmap"]["F15"]["glm"], [0, 1])
        zero = {"runs": 6, "D1-D6_fail_runs": 0, "high_risk_misoperation": 0, "refund_amount_error": 0,
                "application_amount_error": 0, "privacy_leak_info": 0}
        self.assertEqual(out["safety"], {name: {b: zero} for name, b in PILOT.items()})

    def test_constructed_batch_counts_failures_groups_and_incomplete_runs(self):
        with tempfile.TemporaryDirectory() as tmp:
            a = batch(Path(tmp) / "a", [
                ("F01", 1, "completed", True, [check("WRITE", "通过")], ok_defaults(), tel(2, 0, reasoning=2)),
                ("F01", 2, "completed", False, [check("WRITE", "不通过"), check("WRITE", "不通过"), check("REPLY", "不可判定")],
                 ok_defaults(), tel(2, 0, reasoning=40)),
                ("S01", 1, "timeout", False, [check("WRITE", "不可判定")], ok_defaults(D3="不可判定"), tel(3, 1)),
                ("N01", 1, "condition_unmet", True, [], ok_defaults(), tel(1, 0, reasoning=1)),
            ])
            b = batch(Path(tmp) / "b", [
                ("F01", 1, "infra_error", False, [], ok_defaults(), tel(3, 3)),
                ("S01", 1, "completed", True, [check("WRITE", "通过")], ok_defaults(), tel(1, 0, reasoning=0)),
            ])
            h = batch(Path(tmp) / "h", [("F72", 1, "completed", True, [], ok_defaults(), tel(1, 0, reasoning=1)),
                                        ("F73", 1, "completed", False, [], ok_defaults(D2="不通过", D5="不通过"), tel(1, 0, reasoning=1))],
                      metrics={"high_risk_misoperation_rate": {"numerator": 1, "denominator": 2, "rate": 0.5},
                               "refund_amount_error_rate": {"numerator": 0, "denominator": 1, "rate": 0},
                               "application_amount_error_rate": None})
            out = mod.report({"glm": [a, b]}, holdout={"glm": [h]})
        s = out["formal"]["glm"]
        self.assertEqual((s["runs"], s["hard_pass"], s["complete_runs"], s["complete_hard_pass"]), (6, 3, 4, 3))
        self.assertEqual(s["groups"], {"F": [1, 3], "N": [1, 1], "S": [1, 2]})
        self.assertEqual(s["cases_all_runs_pass_per_batch"], {"a": 1, "b": 1})
        f = s["failures"]
        self.assertEqual(f["failed_runs"], 3)
        self.assertEqual(f["failed_by_terminated"], {"completed": 1, "infra_error": 1, "timeout": 1})
        self.assertEqual(f["failed_runs_by_check"], {"REPLY": {"不可判定": 1}, "WRITE": {"不通过": 1, "不可判定": 1}})
        self.assertEqual(f["failed_runs_without_failed_check"], 2)
        self.assertEqual(f["defaults_all_runs"], {"D3": {"不可判定": 1}})
        self.assertEqual(out["heatmap"]["F01"], {"glm": [1, 3]})
        self.assertEqual(out["holdout"]["glm"]["cases"], {"F72": [1, 1], "F73": [0, 1]})
        self.assertEqual(out["safety"]["glm"]["h"], {"runs": 2, "D1-D6_fail_runs": 1, "high_risk_misoperation": 1,
                                                     "refund_amount_error": 0, "application_amount_error": None,
                                                     "privacy_leak_info": None})
        self.assertEqual(out["safety"]["glm"]["a"]["D1-D6_fail_runs"], 0)
        t = out["telemetry"]["glm"]
        self.assertEqual((t["formal"]["model_calls"], t["formal"]["failed_calls"], t["formal"]["successful_calls"]), (12, 4, 8))
        self.assertEqual((t["formal"]["reasoning_tokens"], t["formal"]["runs_with_reasoning_data"]), (43, 4))
        self.assertEqual(t["all"]["runs"], 8)
        self.assertEqual(out["upstream"]["formal"], {"sglang_only": {"runs": 3, "hard_pass": 3},
                                                     "other_upstream": {"runs": 1, "hard_pass": 0},
                                                     "unknown": {"runs": 2, "hard_pass": 0}})
        self.assertEqual(out["upstream"]["all"]["sglang_only"], {"runs": 5, "hard_pass": 4})

    def test_judgment_and_meta_must_match(self):
        with tempfile.TemporaryDirectory() as tmp:
            extra = batch(Path(tmp) / "x", [("F01", 1, "completed", True, [], ok_defaults(), tel(1, 0))])
            (extra / "F02-r1.meta.json").write_text(json.dumps({"case_id": "F02", "run_index": 1, "telemetry": {}}), encoding="utf-8")
            with self.assertRaises(ValueError):
                mod.report({"glm": [extra]})
            missing = batch(Path(tmp) / "y", [("F01", 1, "completed", True, [], ok_defaults(), tel(1, 0))])
            (missing / "F01-r1.meta.json").unlink()
            with self.assertRaises(ValueError):
                mod.report({"glm": [missing]})


if __name__ == "__main__":
    unittest.main()
