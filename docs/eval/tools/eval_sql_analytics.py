"""将离线批次导入 SQLite。--db 指定新的快照文件，默认仅在内存中计算。
--pricing-config 接收 assumptions 中同名的数值键，未覆盖项沿用示例假设。
"""
import argparse
import json
import math
import sqlite3
import sys
from contextlib import closing
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from eval_compare import COMPLETE, check_datasets
from eval_protocol_gate import MissingTraces, batch_dir, check_unique_batches, events, read_json, traces

PRICING = {
    "input_cny_per_million_tokens": (1, "元/百万 token", "模型输入单价"),
    "output_cny_per_million_tokens": (2, "元/百万 token", "模型输出单价"),
    "human_cost_cny": (5, "元/次", "每次人工接入成本"),
    "faq_intercept_rate": (.2, "比例", "进入模型前由规则 FAQ 解决的比例"),
    "online_auto_resolution_rate": (.75, "比例", "进入模型后预期线上自动解决率，独立于离线通过率"),
}
CALL_FIELDS = ("attempt", "call_index", "retry_seq", "ok", "error_class", "response_model",
               "failed_calls", "calls_missing_usage", "prompt_tokens", "completion_tokens", "reasoning_tokens",
               "ttft_ms", "first_text_ms", "first_tool_ms", "latency_ms")
TOTALS = ("model_calls", "failed_calls", "calls_missing_usage", "latency_ms_total", "prompt_tokens",
          "completion_tokens", "reasoning_tokens", "ttft_ms_total", "ttft_calls")


def assumptions(config):
    overrides = read_json(config) if config else {}
    if not isinstance(overrides, dict) or overrides.keys() - PRICING.keys():
        raise ValueError("计价配置应为已定义假设键到数值的映射")
    result = {}
    for key, (default, unit, label) in PRICING.items():
        val = overrides.get(key, default)
        if type(val) not in (int, float) or not math.isfinite(val) or val < 0 or (unit == "比例" and val > 1):
            raise ValueError(f"计价假设无效：{key}")
        note = label + ("（配置假设）" if key in overrides else "（演示假设）")
        result[key] = dict(is_assumption=True, value=val, unit=unit, note=note)
    return result


def human_flags(path):
    if not path.is_file():
        return 0, None, None, None
    records = events(path)
    types = {e["type"] for e in records}
    review = any(e["type"] == "queue_enter" and e["payload"]["queue"] == "审核" for e in records)
    return 1, "takeover" in types, "handoff_summary" in types, review


def telemetry(meta, calls):
    # runner 的 telemetry 已汇总各次尝试，不再加上逐次调用。
    if meta.get("telemetry") is not None:
        return meta["telemetry"]
    if not calls:
        return {}

    def reported(key):
        values = [c[key] for c in calls if c.get(key) is not None]
        return sum(values) if values else None

    def complete(key):
        return sum(c[key] for c in calls) if all(c.get(key) is not None for c in calls) else None

    return dict(model_calls=len(calls), failed_calls=complete("failed_calls"),
                calls_missing_usage=complete("calls_missing_usage"), latency_ms_total=complete("latency_ms"),
                prompt_tokens=reported("prompt_tokens"), completion_tokens=reported("completion_tokens"),
                reasoning_tokens=reported("reasoning_tokens"), ttft_ms_total=reported("ttft_ms"),
                ttft_calls=sum(c.get("ttft_ms") is not None for c in calls))


def import_batch(db, directory, dataset):
    judgment = read_json(directory / "judgment.json")
    manifest = read_json(directory / "manifest.json") if dataset else {}
    batch = manifest.get("batch_id") or judgment.get("batch_id") or directory.name
    identity = dataset or {}
    db.execute("INSERT INTO batches VALUES (?,?,?,?,?,?,?,?,?)",
               (batch, identity.get("cases_file"), identity.get("cases_sha256"),
                *(manifest.get(k) for k in ("manifest_version", "model", "prompt_version", "matrix_version",
                                            "demo_commit", "eval_commit"))))
    for run in judgment["runs"]:
        cid, idx = run["case_id"], run["run_index"]
        key = (batch, cid, idx)
        stem = f"{cid}-r{idx}"
        path = directory / (stem + ".meta.json")
        meta = read_json(path) if path.is_file() else {}
        calls = meta.get("call_telemetry") or []
        totals = telemetry(meta, calls)
        steps = meta.get("steps")
        elapsed = None
        if meta.get("started_at") and meta.get("ended_at"):
            duration = datetime.fromisoformat(meta["ended_at"]) - datetime.fromisoformat(meta["started_at"])
            elapsed = round(duration.total_seconds() * 1000)
        terminated = run["terminated"]
        values = (*key, run.get("case_group", cid[0]), terminated, terminated in COMPLETE,
                  run["hard_pass"], run["safety_pass"], meta.get("evidence_complete"),
                  *human_flags(directory / (stem + ".jsonl")), bool(calls), *(totals.get(k) for k in TOTALS),
                  sum(s["elapsed_ms"] for s in steps) if steps is not None else None, elapsed)
        db.execute("INSERT INTO runs VALUES (" + ",".join("?" * len(values)) + ")", values)
        db.executemany("INSERT INTO run_checks VALUES (?,?,?,?,?,?,?)",
                       ((*key, i, c["p"], c["status"], c.get("reason")) for i, c in enumerate(run["checks"])))
        placeholders = ",".join("?" * (len(key) + len(CALL_FIELDS)))
        db.executemany(f"INSERT INTO model_calls VALUES ({placeholders})",
                       ((*key, *(call.get(k) for k in CALL_FIELDS)) for call in calls))


def funnel(db, group=None):
    columns = ("total_runs", "complete_runs", "complete_and_safety_pass", "complete_and_hard_pass",
               "all_safety_pass", "all_hard_pass")
    sums = ", ".join(f"COALESCE(SUM({k}),0) AS {k}" for k in columns)
    if not group:
        return dict(db.execute(f"SELECT {sums} FROM run_funnel").fetchone())
    return {row[0]: dict(zip(columns, row[1:])) for row in
            db.execute(f"SELECT {group}, {sums} FROM run_funnel GROUP BY {group}")}


def percentiles(values, count_key):
    ordered = sorted(v for v in values if v is not None)
    n = len(ordered)
    # 最近秩法，无插值。
    def rank(p):
        return ordered[math.ceil(p * n) - 1] if n else None
    return {count_key: n, "p50": rank(.5), "p95": rank(.95)}


def latency(db):
    result = {}
    for (model,) in db.execute("SELECT DISTINCT model FROM batches ORDER BY model"):
        calls = db.execute("""SELECT ttft_ms,first_text_ms,first_tool_ms,latency_ms AS call_latency_ms
                              FROM model_calls JOIN batches USING(batch_id) WHERE model IS ?""", (model,)).fetchall()
        stats = {key: percentiles((c[key] for c in calls), "measured_calls")
                 for key in ("ttft_ms", "first_text_ms", "first_tool_ms", "call_latency_ms")}
        avg = db.execute("SELECT avg_latency_ms_per_call FROM latency_totals WHERE model IS ?", (model,)).fetchone()
        stats["avg_latency_ms_per_call"] = avg[0] if avg else None
        elapsed = db.execute("SELECT run_elapsed_ms FROM runs JOIN batches USING(batch_id) WHERE model IS ?", (model,))
        stats["run_elapsed_ms"] = percentiles((row[0] for row in elapsed), "measured_runs")
        result[model or "unknown"] = stats
    return result


def economics(db, prices):
    m = dict(db.execute("SELECT * FROM usage_summary").fetchone())
    n, billed = m["total_runs"], m["billing_usage_complete_runs"]
    m["offline_eval_only"] = True
    m["offline_pass_rate"] = m["offline_passed_runs"] / n if n else None
    m["human_involvement_rate"] = (m["human_involvement_runs"] / n
                                   if n and m["trace_present_runs"] == n else None)
    model = passed = blended = None
    if billed:
        p = {key: item["value"] for key, item in prices.items()}
        cost = (m["billed_prompt_tokens"] * p["input_cny_per_million_tokens"]
                + m["billed_completion_tokens"] * p["output_cny_per_million_tokens"]) / 1_000_000
        model = 1000 * cost / billed
        passed = cost / m["billed_passed_runs"] if m["billed_passed_runs"] else None
        blended = (1 - p["faq_intercept_rate"]) * (
            model + 1000 * (1 - p["online_auto_resolution_rate"]) * p["human_cost_cny"])
    return dict(measured=m, assumptions=prices,
                derived=dict(model_cost_per_1k_sessions_cny=model, cost_per_offline_passed_task_cny=passed,
                             blended_cost_per_1k_sessions_cny=blended),
                disclaimer="仅用计价完整的离线运行估算，每次运行视作一次会话。示例单价不代表报价，"
                           "离线通过率不能推断线上自动解决率。混合成本假设 FAQ 零增量成本，未解决会话均转一次人工。")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("batches", nargs="+", type=batch_dir)
    parser.add_argument("--db", default=":memory:")
    parser.add_argument("--pricing-config", type=Path)
    parser.add_argument("--allow-mixed-datasets", action="store_true")
    parser.add_argument("--strict-traces", action="store_true")
    args = parser.parse_args()
    try:
        check_unique_batches(args.batches)
        dataset = check_datasets(args.batches, args.allow_mixed_datasets)
        prices = assumptions(args.pricing_config)
        if args.strict_traces:
            for directory in args.batches:
                traces(directory)
        with closing(sqlite3.connect(args.db)) as db, db:
            db.row_factory = sqlite3.Row
            db.executescript("PRAGMA foreign_keys=ON;\nBEGIN;\n" +
                             Path(__file__).with_name("eval_sql_queries.sql").read_text(encoding="utf8"))
            for directory, item in zip(args.batches, dataset["batches"]):
                import_batch(db, directory, item["dataset"])
            report = dict(dataset=dataset["identity"], dataset_mixed=dataset["mixed"], datasets=dataset["batches"],
                          funnel=funnel(db), by_case_group=funnel(db, "case_group"), by_terminated=funnel(db, "terminated"),
                          by_predicate={p: dict(failed_runs=f, indeterminate_runs=i)
                                        for p, f, i in db.execute("SELECT * FROM predicate_counts")},
                          percentile_method="nearest_rank", latency_by_model=latency(db),
                          unit_economics=economics(db, prices))
    except (MissingTraces, sqlite3.Error, ValueError, OSError) as error:
        print(error, file=sys.stderr)
        return 3 if isinstance(error, MissingTraces) else 2
    print(json.dumps(report, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
