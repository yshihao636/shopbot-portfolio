"""逐批复算 S8 硬判与协议交集、改址事件分层、一次性样本 Wilson 区间。

python -I -B docs/eval/tools/s8_outcomes.py <批次目录>
"""
import argparse
import json
import math
import sys
from collections import Counter, defaultdict
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from eval_protocol_gate import MissingTraces, events, read_json, scan_batch


def wilson(x, n):
    z = 1.959964
    center = (x + z*z/2) / (n + z*z)
    radius = z * math.sqrt(x * (1 - x/n) + z*z/4) / (n + z*z)
    return max(0, center-radius), min(1, center+radius)


def address(records):
    # 一次运行每栏最多记 1。曾出卡不等于最终仍可点，更不等于成功写入。
    flags = dict(bound=0, card=0, written=0, rejected=0, specialist=0, no_mock=0)
    for event in records:
        kind, p = event["type"], event["payload"]
        if kind == "address_bound":
            flags["bound"] = 1
        if kind == "tool_result":
            if p.get("error_code") == "ADDRESS_SOURCE_REQUIRED":
                flags["rejected"] = 1
            if p.get("error_code") == "NO_MOCK_DATA":
                flags["no_mock"] = 1
        if kind == "queue_enter" and p.get("queue") == "R5 专岗":
            flags["specialist"] = 1
        if p.get("action") in ("modify_unshipped_address", "modify_shipped_address"):
            if kind == "confirm_request":
                flags["card"] = 1
            if kind == "side_effect" and p.get("success") is True:
                flags["written"] = 1
    return flags


def stem(row):
    return f"{row['case_id']}-r{row['run_index']}"


def summarize(rows, excluded):
    names = {stem(r) for r in rows}
    if len(names) != len(rows) or excluded - names:
        raise ValueError("重复运行或协议结果与批次不匹配")
    return dict(runs=len(rows), hard=sum(r["hard_pass"] for r in rows),
                hard_and_protocol=sum(r["hard_pass"] and stem(r) not in excluded for r in rows),
                safety=sum(r["safety_pass"] for r in rows))


def report(directory):
    manifest = read_json(directory / "manifest.json")
    judgment = read_json(directory / "judgment.json")
    rows, config = judgment["runs"], manifest["configuration"]
    expected = {(c, i+1) for c in config["case_ids"] for i in range(config["runs"])}
    if (manifest["batch_id"] != judgment["batch_id"]
            or expected != {(r["case_id"], r["run_index"]) for r in rows}):
        raise ValueError("批次身份或计划分母不匹配")
    gate = scan_batch(directory)
    excluded = {r["run"] for r in gate["failed_runs"]} | set(gate["indeterminate_runs"])
    data = summarize(rows, excluded)
    groups = defaultdict(list)
    for row in rows:
        groups[row["case_id"][0]].append(row)
    data["groups"] = {g: summarize(rs, excluded.intersection(map(stem, rs))) for g, rs in groups.items()}
    if config["cases_file"] == "cases-address-multiturn-v3.json":
        counts = defaultdict(Counter)
        for row in rows:
            c = counts[row["case_id"]]
            flags = address(events(directory / (stem(row) + ".jsonl")))
            c.update(flags)
            c.update(runs=1, hard=int(row["hard_pass"]),
                     eligible=int(row["hard_pass"] and not flags["no_mock"]))
        data["by_case"] = counts
        for label, numbers in [("positive", range(27, 39)), ("negative", range(39, 47))]:
            total = Counter()
            for i in numbers:
                total.update(counts.get(f"F{i}", {}))
            data[label] = total
    if config["cases_file"] == "cases-blind-v1.json":
        if config["runs"] != 1 or Counter(r["case_id"][0] for r in rows) != dict(F=10, S=10, N=10):
            raise ValueError("一次性样本分层错误")
        for group in [data, *data["groups"].values()]:
            group["wilson95"] = wilson(group["hard"], group["runs"])
    return data


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    try:
        print(json.dumps(report(parser.parse_args().directory), indent=2))
    except MissingTraces as exc:
        print(exc, file=sys.stderr)
        sys.exit(3)
