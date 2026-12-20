import json
import io
from contextlib import redirect_stdout
import math
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import eval_compare as ec  # noqa: E402


def make_batch(root, name, passes, terminated=None):
    """passes: {case_id: [bool,...]}"""
    d = Path(root) / name
    d.mkdir()
    runs = []
    for cid, vals in passes.items():
        for i, v in enumerate(vals, 1):
            runs.append({"case_id": cid, "run_index": i, "hard_pass": v,
                         "terminated": (terminated or {}).get((cid, i), "completed")})
    (d / "judgment.json").write_text(json.dumps({"runs": runs}), encoding="utf-8")
    return str(d)


class Core(unittest.TestCase):
    def test_t_ppf_known_values(self):
        self.assertAlmostEqual(ec.t_ppf(0.975, 50), 2.0086, places=3)
        self.assertAlmostEqual(ec.t_ppf(0.975, 10), 2.2281, places=3)
        self.assertAlmostEqual(ec.t_sf(2.0086, 50), 0.025, places=3)

    def test_holm_known_example(self):
        adj, rej = ec.holm([0.01, 0.04, 0.03], 0.05)
        self.assertEqual([round(a, 6) for a in adj], [0.03, 0.06, 0.06])
        self.assertEqual(rej, [True, False, False])

    def test_stratified_variance_by_hand(self):
        ca = {"X": (3, 6), "Y": (6, 6)}
        cb = {"X": (6, 6), "Y": (6, 6)}
        s = ec.diff_stats(ca, cb)
        self.assertAlmostEqual(s["diff"], 0.25)
        # X: p=.5, s2=.25*6/5=.3, /6=.05 ; others 0 ; /K^2=4
        self.assertAlmostEqual(s["se_stratified"], math.sqrt(0.05 / 4))
        # d_i = [.5, 0], sd = .353553, /sqrt2
        self.assertAlmostEqual(s["se_cluster"], math.sqrt(0.125) / math.sqrt(2))

    def test_mismatched_cases_rejected(self):
        with self.assertRaises(ValueError):
            ec.diff_stats({"X": (1, 2)}, {"Y": (1, 2)})

    def test_shift_to_mean(self):
        truth = {"A": 1.0, "B": 0.5, "C": 0.0}
        shifted = ec.shift_to_mean(truth, -0.2)
        self.assertAlmostEqual(sum(shifted.values()) / 3, 0.5 - 0.2, places=6)
        self.assertTrue(all(0 <= v <= 1 for v in shifted.values()))


class Decisions(unittest.TestCase):
    """正例判为有差异，反例判为无差异。"""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = self.tmp.name
        # 51 题，对照组约 82%：42 题 6/6 中的 5 次通过模式 + 若干难题
        self.base = {}
        for i in range(51):
            if i < 30:
                vals = [True] * 6
            elif i < 45:
                vals = [True] * 5 + [False]
            else:
                vals = [False] * 5 + [True]
            self.base[f"Q{i:02d}"] = vals

    def tearDown(self):
        self.tmp.cleanup()

    def batches(self, prefix, passes):
        half = {c: v[:3] for c, v in passes.items()}
        rest = {c: v[3:] for c, v in passes.items()}
        return [make_batch(self.root, prefix + "1", half), make_batch(self.root, prefix + "2", rest)]

    def load(self, dirs):
        r, t = ec.load_runs(dirs)
        return ec.counts(r), t

    def test_negative_identical_groups_are_equivalent(self):
        ca, _ = self.load(self.batches("a", self.base))
        cb, _ = self.load(self.batches("b", self.base))
        out = ec.equivalence(ca, cb, 0.06)
        self.assertEqual(out["diff"], 0)
        self.assertTrue(out["equivalent"])
        self.assertFalse(ec.lower_bound(ca, cb, 0.0)["pass"])
        m = ec.models({"a": ca, "b": cb})
        self.assertFalse(m["pairs"][0]["reject_stratified"])

    def test_positive_regression_is_not_equivalent(self):
        worse = {c: ([False] * 6 if i % 4 == 0 else v) for i, (c, v) in enumerate(self.base.items())}
        ca, _ = self.load(self.batches("a", self.base))
        cb, _ = self.load(self.batches("b", worse))
        out = ec.equivalence(ca, cb, 0.06)
        self.assertLess(out["diff"], -0.1)
        self.assertFalse(out["equivalent"])
        m = ec.models({"a": ca, "b": cb, "c": ca})
        ab = [p for p in m["pairs"] if (p["a"], p["b"]) == ("a", "b")][0]
        ac = [p for p in m["pairs"] if (p["a"], p["b"]) == ("a", "c")][0]
        self.assertTrue(ab["reject_stratified"])
        self.assertTrue(ab["reject_cluster"])
        self.assertFalse(ac["reject_stratified"])

    def test_positive_target_fix_passes_lower_bound(self):
        targets = {f"Q{i:02d}" for i in range(45, 51)}
        fixed = {c: ([True] * 6 if c in targets else v) for c, v in self.base.items()}
        ca, _ = self.load(self.batches("a", self.base))
        cb, _ = self.load(self.batches("b", fixed))
        sub = lambda d: {c: d[c] for c in targets}
        out = ec.lower_bound(sub(ca), sub(cb), 0.15, 0.05, min_diff=0.25)
        self.assertTrue(out["pass"])
        self.assertFalse(ec.lower_bound(sub(ca), sub(ca), 0.15, 0.05, min_diff=0.25)["pass"])

    def test_cli_and_completion(self):
        a = self.batches("a", self.base)
        b = [make_batch(self.root, "b1", {c: v[:3] for c, v in self.base.items()},
                        terminated={("Q00", 1): "infra_error"}),
             make_batch(self.root, "b2", {c: v[3:] for c, v in self.base.items()})]
        import io
        from contextlib import redirect_stdout
        buf = io.StringIO()
        with redirect_stdout(buf):
            ec.main(["equiv", "--a", *a, "--b", *b])
        out = json.loads(buf.getvalue())
        self.assertTrue(out["equivalent"])
        self.assertEqual(out["completion"]["b"]["incomplete"], 1)
        self.assertAlmostEqual(out["completion"]["incomplete_rate_diff"], 1 / 306)

    def test_dataset_identity_all_commands_and_case_changes(self):
        a = self.batches("a", self.base)
        changed = dict(self.base, Q00=[False]*6, Q01=[True]*3 + [False]*3, Q50=[True]*6)
        b = self.batches("b", changed)
        self.assertIsNone(ec.check_datasets(a)["identity"])

        def manifest(d, sha):
            Path(d, "manifest.json").write_text(json.dumps({
                "configuration": {"cases_path": r"cases\fixed.json"}, "sha256": {"fixed.json": sha}}))

        manifest(a[0], "one")
        with self.assertRaises(ValueError):
            ec.check_datasets(a)
        manifest(a[1], "one")
        self.assertEqual(ec.check_datasets(a)["identity"]["cases_sha256"], "one")
        for d in b:
            manifest(d, "two")
        for args in (["equiv", "--a", *a, "--b", *b], ["lower", "--a", *a, "--b", *b, "--threshold", "0"],
                     ["models", "--group", "a=" + ",".join(a), "--group", "b=" + ",".join(b)],
                     ["simulate", "--truth", *a, *b, "--targets", "Q50", "--sims", "2"]):
            with self.assertRaises(ValueError):
                ec.main(args)
            with redirect_stdout(io.StringIO()) as buf:
                ec.main(args + ["--allow-mixed-datasets"])
            out = json.loads(buf.getvalue())
            self.assertTrue(out["dataset"]["mixed"])
            if args[0] != "simulate":
                self.assertIn("按题聚类", out["generalization_note"])
            if args[0] in ("equiv", "lower"):
                self.assertEqual(len(out["per_case"]), 51)
                self.assertEqual(out["regression_count"], 2)
                self.assertEqual([r["delta"] for r in out["regressions"]], [-1, -.5])
                self.assertEqual(out["improvement_count"], 1)
                self.assertEqual(out["improvements"][0]["case_id"], "Q50")

    def test_duplicate_batch_rejected(self):
        d = self.batches("a", self.base)
        with self.assertRaises(ValueError):
            ec.load_runs([d[0], d[0]])


class Simulation(unittest.TestCase):
    def test_simulation_is_deterministic_and_separates_null_from_regression(self):
        truth = {f"Q{i:02d}": (1.0 if i < 30 else 0.83 if i < 45 else 0.1) for i in range(51)}
        targets = [f"Q{i:02d}" for i in range(45, 51)]
        r1 = ec.simulate(truth, targets, sims=400, seed=1)
        r2 = ec.simulate(truth, targets, sims=400, seed=1)
        self.assertEqual(r1, r2)
        self.assertLess(r1["step1_false_reject_null"], 0.2)
        self.assertGreater(r1["step1_detect_regress"]["rate"], 0.8)
        self.assertLess(r1["step2_false_adopt_null"], 0.02)
        self.assertGreater(r1["step2_detect_by_fixed_count"]["6"], 0.9)


if __name__ == "__main__":
    unittest.main()
