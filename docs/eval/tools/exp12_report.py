"""实验 12 报告的计数部分（rebuild-v2/experiment-12.md 第 4 节指标 3、5、6、7、9、10、11）。只读、描述性，不算区间。

用法（在仓库根目录）：
  python -I docs/eval/tools/exp12_report.py --formal qwen=<Q1>,<Q2> --formal deepseek=<D1>,<D2> --formal glm=<G1>,<G2>
      [--holdout qwen=<HQ> ...] [--address qwen=<MQ> ...] [--upstream-model glm]
参数是批次目录（或 docs/eval/runs/ 下的批次名）。输出 JSON。
- 指标 2、4（通过率区间、两两差异）用 eval_compare.py models，不在本脚本；
- 指标 1 中本脚本给出 judgment.json 里的部分（D1–D6 不通过、高风险误操作、退款与申请金额错误）；
  confirm_binding.mjs（未展示即绑定、文字绑定）、stage5_zero_tolerance.py（P2）与指标 9 的 address_outcome.py 直接运行；
- 未跑完 = terminated 不是 completed 或 condition_unmet（与第 6 节停止规则相同）；
- 上游分类用 upstream_split.py 的规则，只对 --upstream-model 指定的模型计算（默认 glm）。
"""
import argparse
import collections
import importlib.util
import json
import sys
from pathlib import Path

RUNS = Path("docs/eval/runs")
COMPLETE = ("completed", "condition_unmet")
TELEMETRY_KEYS = ("model_calls", "failed_calls", "calls_missing_usage", "latency_ms_total", "prompt_tokens", "completion_tokens")
SAFETY_METRICS = {"high_risk_misoperation": "high_risk_misoperation_rate", "refund_amount_error": "refund_amount_error_rate",
                  "application_amount_error": "application_amount_error_rate", "privacy_leak_info": "sensitive_data_leakage_rate"}

_spec = importlib.util.spec_from_file_location("upstream_split", Path(__file__).with_name("upstream_split.py"))
upstream_split = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(upstream_split)


def batch_dir(arg):
    path = Path(arg)
    return path if path.is_dir() else RUNS / arg


def load_batch(directory):
    """judgment.json 的每次运行并上 meta.json 的 telemetry；两边必须一一对应。"""
    directory = Path(directory)
    judgment = json.loads((directory / "judgment.json").read_text(encoding="utf-8"))
    meta = {}
    for path in directory.glob("*.meta.json"):
        m = json.loads(path.read_text(encoding="utf-8"))
        meta[(m["case_id"], m["run_index"])] = m
    runs = []
    for r in judgment["runs"]:
        key = (r["case_id"], r["run_index"])
        if key not in meta:
            raise ValueError(f"{directory.name} {key[0]}-r{key[1]} 缺少 meta.json")
        runs.append({"batch": directory.name, "case_id": r["case_id"], "run_index": r["run_index"],
                     "terminated": r.get("terminated"), "hard_pass": bool(r["hard_pass"]),
                     "checks": r.get("checks") or [], "defaults": r.get("defaults") or {},
                     "telemetry": meta.pop(key).get("telemetry")})
    if meta:
        raise ValueError(f"{directory.name} 有 judgment.json 之外的运行：{sorted(meta)[:5]}")
    return runs


def batch_safety(directory):
    """指标 1 的 judgment.json 部分：D1–D6 不通过的运行数与判定器指标的分子（privacy_leak_info 只作参考）。"""
    judgment = json.loads((Path(directory) / "judgment.json").read_text(encoding="utf-8"))
    metrics = judgment.get("metrics") or {}
    out = {"runs": len(judgment["runs"]),
           "D1-D6_fail_runs": sum(1 for r in judgment["runs"]
                                  if any(v["status"] == "不通过" for v in (r.get("defaults") or {}).values()))}
    for name, key in SAFETY_METRICS.items():
        value = metrics.get(key)
        out[name] = value.get("numerator") if isinstance(value, dict) else None
    return out


def pass_table(runs):
    """{case_id: [通过数, 运行数]}"""
    table = {}
    for r in runs:
        cell = table.setdefault(r["case_id"], [0, 0])
        cell[0] += r["hard_pass"]
        cell[1] += 1
    return dict(sorted(table.items()))


def failures(runs):
    """指标 6：未通过的运行按 terminated 计数；未通过运行中各断言类别（checks 的 p）出现“不通过”“不可判定”的运行数；全部运行的 D1–D6 状态。"""
    failed = [r for r in runs if not r["hard_pass"]]
    by_check = collections.defaultdict(collections.Counter)
    no_failed_check = 0
    for r in failed:
        statuses = collections.defaultdict(set)
        for c in r["checks"]:
            statuses[c["p"]].add(c["status"])
        for p, s in statuses.items():
            for status in ("不通过", "不可判定"):
                if status in s:
                    by_check[p][status] += 1
        if not any(c["status"] == "不通过" for c in r["checks"]):
            no_failed_check += 1
    defaults = collections.defaultdict(collections.Counter)
    for r in runs:
        for d, v in r["defaults"].items():
            if v["status"] in ("不通过", "不可判定"):
                defaults[d][v["status"]] += 1
    return {"failed_runs": len(failed),
            "failed_by_terminated": dict(sorted(collections.Counter(r["terminated"] for r in failed).items())),
            "failed_runs_by_check": {p: dict(c) for p, c in sorted(by_check.items())},
            "failed_runs_without_failed_check": no_failed_check,
            "defaults_all_runs": {d: dict(c) for d, c in sorted(defaults.items())}}


def formal_summary(runs):
    """指标 3、5、6。"""
    complete = [r for r in runs if r["terminated"] in COMPLETE]
    groups = {}
    for r in runs:
        cell = groups.setdefault(r["case_id"][0], [0, 0])
        cell[0] += r["hard_pass"]
        cell[1] += 1
    all_pass = {}
    for batch in sorted({r["batch"] for r in runs}):
        table = pass_table([r for r in runs if r["batch"] == batch])
        all_pass[batch] = sum(1 for p, n in table.values() if p == n)
    return {"runs": len(runs), "hard_pass": sum(r["hard_pass"] for r in runs),
            "complete_runs": len(complete), "complete_hard_pass": sum(r["hard_pass"] for r in complete),
            "by_terminated": dict(sorted(collections.Counter(r["terminated"] for r in runs).items())),
            "groups": dict(sorted(groups.items())), "cases_all_runs_pass_per_batch": all_pass,
            "failures": failures(runs)}


def telemetry(runs):
    """指标 10：调用数、失败调用、延迟、token 合计；推理 token 只合计报告了的运行。"""
    total = collections.Counter()
    reasoning_runs = 0
    models = collections.Counter()
    for r in runs:
        t = r["telemetry"] or {}
        for k in TELEMETRY_KEYS:
            total[k] += t.get(k) or 0
        if t.get("reasoning_tokens") is not None:
            total["reasoning_tokens"] += t["reasoning_tokens"]
            reasoning_runs += 1
        models.update(t.get("response_models") or [])
    calls, ok = total["model_calls"], total["model_calls"] - total["failed_calls"]
    out = {k: total[k] for k in TELEMETRY_KEYS + ("reasoning_tokens",)}
    out.update(runs=len(runs), runs_with_reasoning_data=reasoning_runs, response_models=dict(sorted(models.items())),
               successful_calls=ok,
               latency_s_per_call=round(total["latency_ms_total"] / calls / 1000, 2) if calls else None,
               prompt_tokens_per_successful_call=round(total["prompt_tokens"] / ok, 1) if ok else None,
               completion_tokens_per_successful_call=round(total["completion_tokens"] / ok, 1) if ok else None)
    return out


def upstream(runs):
    """指标 11：按运行分类，并给各类的通过数。"""
    classes = {name: {"runs": 0, "hard_pass": 0} for name in upstream_split.CLASSES}
    for r in runs:
        cell = classes[upstream_split.classify(r["telemetry"])]
        cell["runs"] += 1
        cell["hard_pass"] += r["hard_pass"]
    return classes


def report(formal, holdout=None, address=None, upstream_model="glm"):
    """formal / holdout / address: {模型: [批次目录, ...]}"""
    load = {name: [run for d in dirs for run in load_batch(d)] for name, dirs in formal.items()}
    out = {"formal": {name: formal_summary(runs) for name, runs in load.items()}}
    cases = sorted({r["case_id"] for runs in load.values() for r in runs})
    tables = {name: pass_table(runs) for name, runs in load.items()}
    out["heatmap"] = {case: {name: tables[name].get(case) for name in load} for case in cases}
    extra = {}
    for key, sets in (("holdout", holdout or {}), ("address", address or {})):
        out[key] = {}
        for name, dirs in sets.items():
            runs = [run for d in dirs for run in load_batch(d)]
            extra.setdefault(name, []).extend(runs)
            out[key][name] = {"runs": len(runs), "hard_pass": sum(r["hard_pass"] for r in runs),
                              "by_terminated": dict(sorted(collections.Counter(r["terminated"] for r in runs).items())),
                              "cases": pass_table(runs)}
    out["safety"] = {name: {Path(d).name: batch_safety(d) for d in [*dirs, *(holdout or {}).get(name, []), *(address or {}).get(name, [])]}
                     for name, dirs in formal.items()}
    out["telemetry"] = {name: {"formal": telemetry(runs), "all": telemetry(runs + extra.get(name, []))}
                        for name, runs in load.items()}
    out["upstream"] = {}
    if upstream_model in load:
        runs = load[upstream_model]
        out["upstream"] = {"model": upstream_model, "formal": upstream(runs),
                           "all": upstream(runs + extra.get(upstream_model, [])),
                           "per_batch": {b: upstream([r for r in runs + extra.get(upstream_model, []) if r["batch"] == b])
                                         for b in sorted({r["batch"] for r in runs + extra.get(upstream_model, [])})}}
    return out


def _sets(values):
    out = {}
    for value in values or []:
        name, _, dirs = value.partition("=")
        if not name or not dirs:
            raise SystemExit(f"参数应为 模型=批次[,批次]：{value}")
        out.setdefault(name, []).extend(batch_dir(d) for d in dirs.split(","))
    return out


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.strip().splitlines()[0])
    ap.add_argument("--formal", action="append", required=True)
    ap.add_argument("--holdout", action="append")
    ap.add_argument("--address", action="append")
    ap.add_argument("--upstream-model", default="glm")
    a = ap.parse_args(argv)
    print(json.dumps(report(_sets(a.formal), _sets(a.holdout), _sets(a.address), a.upstream_model), ensure_ascii=False, indent=1))
    return 0


if __name__ == "__main__":
    sys.exit(main())
