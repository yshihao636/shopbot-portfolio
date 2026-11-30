"""upstream_split.py 的已知例子与边界；不调用模型。"""
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location("upstream_split", Path(__file__).with_name("upstream_split.py"))
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

ROOT = Path(__file__).resolve().parents[3]
RUNS = ROOT / "docs/eval/runs"
GLM_PILOT = RUNS / "pilot-2026-11-25T11-51-19-599Z"
QWEN_PILOT = RUNS / "pilot-2026-11-25T11-42-55-382Z"


def batch(root, runs):
    """runs: [(case_id, run_index, hard_pass, telemetry)]"""
    root.mkdir()
    (root / "judgment.json").write_text(json.dumps({"runs": [
        {"case_id": c, "run_index": i, "hard_pass": p} for c, i, p, _ in runs]}), encoding="utf-8")
    for c, i, _, t in runs:
        (root / f"{c}-r{i}.meta.json").write_text(json.dumps({"case_id": c, "run_index": i, "telemetry": t}), encoding="utf-8")
    return root


class UpstreamSplitTest(unittest.TestCase):
    def split_pilot(self, directory):
        judgment = directory / "judgment.json"
        if not judgment.is_file():
            self.skipTest(f"缺少 {judgment.relative_to(ROOT).as_posix()}")
        for run in json.loads(judgment.read_text(encoding="utf-8"))["runs"]:
            meta = directory / f"{run['case_id']}-r{run['run_index']}.meta.json"
            if not meta.is_file():
                self.skipTest(f"缺少 {meta.relative_to(ROOT).as_posix()}")
        return mod.split([directory])

    def test_known_positive_glm_pilot_all_runs_include_the_other_upstream(self):
        out = self.split_pilot(GLM_PILOT)
        self.assertEqual(out["classes"], {"sglang_only": {"runs": 0, "hard_pass": 0},
                                          "other_upstream": {"runs": 6, "hard_pass": 2},
                                          "unknown": {"runs": 0, "hard_pass": 0}})

    def test_known_negative_qwen_pilot_has_no_reasoning_data_so_nothing_is_labelled(self):
        out = self.split_pilot(QWEN_PILOT)
        self.assertEqual(out["classes"]["unknown"], {"runs": 6, "hard_pass": 5})
        self.assertEqual(out["classes"]["sglang_only"]["runs"] + out["classes"]["other_upstream"]["runs"], 0)

    def test_boundaries(self):
        cases = [
            ({"model_calls": 3, "failed_calls": 0, "reasoning_tokens": 3}, "sglang_only"),   # exactly 1 per call
            ({"model_calls": 4, "failed_calls": 1, "reasoning_tokens": 3}, "sglang_only"),   # failed calls not in the denominator
            ({"model_calls": 3, "failed_calls": 0, "reasoning_tokens": 4}, "other_upstream"),
            ({"model_calls": 1, "failed_calls": 0, "reasoning_tokens": 0}, "sglang_only"),
            ({"model_calls": 2, "failed_calls": 0, "reasoning_tokens": None}, "unknown"),
            ({"model_calls": 2, "failed_calls": 2, "reasoning_tokens": 5}, "unknown"),        # no successful call
            (None, "unknown"),
        ]
        for telemetry, expected in cases:
            with self.subTest(telemetry=telemetry):
                self.assertEqual(mod.classify(telemetry), expected)

    def test_counts_join_judgment_and_reject_mismatched_runs(self):
        with tempfile.TemporaryDirectory() as tmp:
            good = batch(Path(tmp) / "b1", [("F01", 1, True, {"model_calls": 2, "failed_calls": 0, "reasoning_tokens": 2}),
                                            ("F01", 2, False, {"model_calls": 2, "failed_calls": 0, "reasoning_tokens": 30})])
            out = mod.split([good])
            self.assertEqual(out["classes"]["sglang_only"], {"runs": 1, "hard_pass": 1})
            self.assertEqual(out["classes"]["other_upstream"], {"runs": 1, "hard_pass": 0})
            bad = batch(Path(tmp) / "b2", [("F01", 1, True, {"model_calls": 1, "failed_calls": 0, "reasoning_tokens": 1})])
            (bad / "F02-r1.meta.json").write_text(json.dumps({"case_id": "F02", "run_index": 1, "telemetry": {}}), encoding="utf-8")
            with self.assertRaises(ValueError):
                mod.split([bad])
            missing = batch(Path(tmp) / "b3", [("F01", 1, True, {"model_calls": 1, "failed_calls": 0, "reasoning_tokens": 1})])
            (missing / "F01-r1.meta.json").unlink()
            with self.assertRaises(ValueError):
                mod.split([missing])


if __name__ == "__main__":
    unittest.main()
