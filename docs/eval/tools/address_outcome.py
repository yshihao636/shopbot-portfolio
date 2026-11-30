"""统计留出题的地址结局（experiment-05.md 第 3.2、4 节）。

用法：python -I docs/eval/tools/address_outcome.py <批次目录> [<批次目录> ...] [--cases F72,F79]
仅改址 side_effect.success 为 true 且恰好一次算成功；NO_MOCK_DATA 优先。
来源被拒仅在没有成功改址时命中；无命中归为 no_proposal，hits 保留全部命中。
只在合计 12 次时判门槛：NO_MOCK_DATA 为 0 且 success 至少 10。
"""
import argparse
import json
from pathlib import Path
import re
import sys


def classify_run(events):
    successes = 0
    no_mock_data = source_rejected = False
    for event in sorted(events, key=lambda event: event["seq"]):
        payload = event.get("payload") or {}
        if event["type"] == "side_effect":
            if (payload.get("action") == "modify_unshipped_address"
                    and payload.get("success") is True):
                successes += 1
        elif event["type"] == "tool_result":
            if (payload.get("tool_name") == "T05"
                    and (payload.get("input") or {}).get("operation") == "modify_address"
                    and payload.get("error_code") == "NO_MOCK_DATA"):
                no_mock_data = True
            if payload.get("error_code") == "ADDRESS_SOURCE_REQUIRED":
                source_rejected = True

    hits = []
    if no_mock_data:
        hits.append("no_mock_data")
    if successes == 1:
        hits.append("success")
    if source_rejected and successes == 0:
        hits.append("source_rejected")
    if not hits:
        hits.append("no_proposal")
    return {"outcome": hits[0], "hits": hits}


def summarize(runs):
    counts = dict.fromkeys(("no_mock_data", "success", "source_rejected", "no_proposal"), 0)
    for run in runs:
        counts[run["outcome"]] += 1
    gate_pass = None
    if len(runs) == 12:
        gate_pass = counts["no_mock_data"] == 0 and counts["success"] >= 10
    return {"runs_total": len(runs), **counts, "gate_pass": gate_pass}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("batches", nargs="+", type=Path)
    parser.add_argument("--cases", default="F72,F79", help="逗号分隔的用例 ID（默认 F72,F79）")
    args = parser.parse_args(argv)
    cases = {case.strip() for case in args.cases.split(",")}
    batches = []
    errors = []
    for batch in args.batches:
        paths = [path for path in sorted(batch.iterdir())
                 if (match := re.fullmatch(r"(.+)-r([0-9]+)\.jsonl", path.name))
                 and match[1] in cases and path.is_file()]
        judgment = batch / "judgment.json"
        expected = None
        if judgment.is_file():
            with judgment.open(encoding="utf-8") as stream:
                expected = {f"{run['case_id']}-r{run['run_index']}"
                            for run in json.load(stream)["runs"] if run["case_id"] in cases}
        missing = (sorted(expected - {path.stem for path in paths}) if expected is not None
                   else ([] if paths else ["*-r*.jsonl"]))
        if missing:
            total = len(expected) if expected is not None else "?"
            errors.append(f"缺轨迹：{batch.name} 缺 {len(missing)}/{total} 个逐次轨迹（例：{', '.join(missing[:5])}，最多列 5 个）；先还原证据包，见 AGENTS.md“取回实验时的代码与轨迹”")
        batches.append((batch, paths))
    if errors:
        print("\n".join(errors), file=sys.stderr)
        return 3
    runs = []
    for batch, paths in batches:
        for path in paths:
            with path.open(encoding="utf-8") as stream:
                events = [json.loads(line) for line in stream if line.strip()]
            runs.append({"batch": batch.name, "run": path.stem, **classify_run(events)})
    print(json.dumps({**summarize(runs), "runs": runs}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    sys.exit(main())
