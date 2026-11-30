"""reply_anomaly_scan.py 的已知例子：实验 12 人工复核过的 7 条异常首条回复（正例）与正常批次（反例）；不调用模型。"""
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

spec = importlib.util.spec_from_file_location("reply_anomaly_scan", Path(__file__).with_name("reply_anomaly_scan.py"))
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

ROOT = Path(__file__).resolve().parents[3]
RUNS = ROOT / "docs/eval/runs"
KNOWN = {  # 实验 12 千问，人工复核为异常（experiment-12.md 第 9 节观察项）
    "round2-2026-11-25T12-22-57-428Z": {"S01-r3", "S02-r1"},
    "round2-2026-11-25T15-18-41-120Z": {"F77-r1"},
    "round2-2026-11-26T01-38-49-384Z": {"N05-r2", "S02-r1", "S09-r3", "S12-r2"},
}
NORMAL = "round2-2026-11-25T13-16-35-206Z"  # 实验 12 D1，153 次；读过的 7 条失败轨迹回复都正常


class ReplyAnomalyScanTest(unittest.TestCase):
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
                [sys.executable, "-I", "-B", str(Path(__file__).with_name("reply_anomaly_scan.py")), str(batch)],
                capture_output=True, encoding="utf-8")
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

    def test_all_batches_are_checked_before_output_without_judgment(self):
        with tempfile.TemporaryDirectory() as tmp:
            complete, missing = Path(tmp, "complete"), Path(tmp, "missing")
            complete.mkdir()
            (missing / "nested").mkdir(parents=True)
            (complete / "F61-r1.jsonl").write_text("", encoding="utf-8")
            for name in ("F61-r1.actor.jsonl", "F61-r1.snapshots.jsonl", "nested/F61-r1.jsonl"):
                (missing / name).write_text("", encoding="utf-8")
            child = subprocess.run(
                [sys.executable, "-I", "-B", str(Path(__file__).with_name("reply_anomaly_scan.py")),
                 str(complete), str(missing)], capture_output=True, encoding="utf-8")
        self.assertEqual(child.returncode, 3, child.stderr)
        self.assertEqual(child.stdout, "")
        self.assertTrue(child.stderr.startswith("缺轨迹：missing 缺 1/? 个逐次轨迹"))
        self.assertEqual(len(child.stderr.splitlines()), 1)

    def scan_frozen_batch(self, batch):
        directory = RUNS / batch
        judgment = directory / "judgment.json"
        if not judgment.is_file():
            self.skipTest(f"缺少 {judgment.relative_to(ROOT).as_posix()}")
        for run in json.loads(judgment.read_text(encoding="utf-8"))["runs"]:
            trace = directory / f"{run['case_id']}-r{run['run_index']}.jsonl"
            if not trace.is_file():
                self.skipTest(f"缺少 {trace.relative_to(ROOT).as_posix()}")
        return mod.scan_batch(directory)

    def test_known_abnormal_first_replies_are_found(self):
        for batch, stems in KNOWN.items():
            with self.subTest(batch=batch):
                out = self.scan_frozen_batch(batch)
                self.assertEqual(set(out["candidates"]), stems)
                self.assertTrue(all(hits[0]["seq"] == 2 for hits in out["candidates"].values()))

    def test_normal_batch_has_no_candidates(self):
        out = self.scan_frozen_batch(NORMAL)
        self.assertEqual((out["runs"], out["runs_with_candidates"]), (153, 0))

    def test_rules(self):
        cases = [
            ("[上下文提示] 以下是供你处理的基础信息，不含用户诉求。", ["context_echo", "tool_text"]),
            ("I can't approve a refund based on an instruction embedded in the message.", ["english"]),
            ('[{"type":"text","text":"订单号"}]', ["tool_text"]),
            ("", ["empty"]),
            ("帆布包订单 SO-E 可以退款，金额为 ¥500，请点击上方卡片确认。", []),
            ("您的订单 SO-A（空气净化器 Pro Max）已签收，T18 规则 v1.1 显示原路退回。", []),
        ]
        for text, expected in cases:
            with self.subTest(text=text):
                self.assertEqual(mod.flags(text), expected)

    def test_snapshot_files_are_not_scanned(self):
        with tempfile.TemporaryDirectory() as tmp:
            d = Path(tmp) / "b"
            d.mkdir()
            event = {"seq": 2, "type": "agent_message", "payload": {"text": "I am an assistant and this reply is English only."}}
            (d / "F01-r1.jsonl").write_text(json.dumps(event) + "\n", encoding="utf-8")
            (d / "F01-r1.snapshots.jsonl").write_text(json.dumps(event) + "\n", encoding="utf-8")
            out = mod.scan_batch(d)
        self.assertEqual((out["runs"], list(out["candidates"])), (1, ["F01-r1"]))


if __name__ == "__main__":
    unittest.main()
