"""实验 12 指标 11：按推理 token ÷ 成功调用数给每次运行分上游类别，统计各类的 hard_pass。只读。

用法：python -I docs/eval/tools/upstream_split.py <批次目录> [<批次目录> ...]

规则（rebuild-v2/experiment-12.md 第 4 节指标 11，已冻结）：
- 成功调用数 = telemetry.model_calls − telemetry.failed_calls；
- 推理 token 为空，或成功调用数 ≤ 0 → unknown（无法判断）；
- 推理 token ÷ 成功调用数 ≤ 1 → sglang_only（全走 SGLang）；> 1 → other_upstream（含另一种上游）。
依据：GLM 中转站的 SGLang 上游每次调用报 1 个推理 token，另一种上游观察到 24–26 个（W4 第 102、103 条）。
规则只对 GLM 有意义；千问不报推理 token，全部为 unknown。

输出 JSON：每类的运行数与 hard_pass 通过数，以及逐次运行的分类。
"""
import json
import sys
from pathlib import Path

CLASSES = ("sglang_only", "other_upstream", "unknown")


def classify(telemetry):
    t = telemetry or {}
    ok = (t.get("model_calls") or 0) - (t.get("failed_calls") or 0)
    reasoning = t.get("reasoning_tokens")
    if reasoning is None or ok <= 0:
        return "unknown"
    return "sglang_only" if reasoning / ok <= 1 else "other_upstream"


def split(batch_dirs):
    classes = {name: {"runs": 0, "hard_pass": 0} for name in CLASSES}
    runs = []
    for directory in map(Path, batch_dirs):
        judgment = json.loads((directory / "judgment.json").read_text(encoding="utf-8"))
        judged = {(run["case_id"], run["run_index"]): bool(run["hard_pass"]) for run in judgment["runs"]}
        seen = set()
        for meta_path in sorted(directory.glob("*.meta.json")):
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
            key = (meta["case_id"], meta["run_index"])
            if key not in judged:
                raise ValueError(f"{directory.name} {key[0]}-r{key[1]} 不在 judgment.json 里")
            seen.add(key)
            name = classify(meta.get("telemetry"))
            classes[name]["runs"] += 1
            classes[name]["hard_pass"] += judged[key]
            runs.append({"batch": directory.name, "case_id": key[0], "run_index": key[1], "class": name, "hard_pass": judged[key]})
        if seen != set(judged):
            missing = sorted(set(judged) - seen)
            raise ValueError(f"{directory.name} 缺少 meta.json：{missing[:5]}")
    return {"classes": classes, "runs": runs}


def main(argv):
    if not argv:
        print(__doc__.strip().splitlines()[2], file=sys.stderr)
        return 2
    print(json.dumps(split(argv), ensure_ascii=False, indent=1))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
