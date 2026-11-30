"""筛选异常回复的候选（W4 第 87、88 条：以英文为主，或只有工具文字；另加照抄上下文提示）。只读。

用法（在仓库根目录）：python -I docs/eval/tools/reply_anomaly_scan.py <批次目录或批次名> [...]
输出 JSON：每批运行数、有候选的运行，以及每条候选的 seq、命中规则和前 160 字。
只是候选：报告前逐条人工复核；召回率未验证，没有候选不等于没有异常回复。
规则：
- context_echo：含“[上下文提示]”“<业务处理信息>”“以下是供你处理的基础信息”；
- english：拉丁字母多于 20 个且多于汉字；
- tool_text：以“[”或“{”开头，或含 "name"/"arguments"/"tool_call(s)" 键、<tool_call>、<function>；
- empty：空回复。
"""
import json
import re
import sys
from pathlib import Path

RUNS = Path("docs/eval/runs")
CJK = re.compile(r"[一-鿿]")
LATIN = re.compile(r"[A-Za-z]")
CONTEXT = ("[上下文提示]", "<业务处理信息>", "以下是供你处理的基础信息")
TOOLISH = re.compile(r'^\s*[\[{]|"(name|arguments|tool_calls?)"\s*:|<tool_call>|</?function')


def flags(text):
    out = []
    if any(c in text for c in CONTEXT):
        out.append("context_echo")
    cjk, latin = len(CJK.findall(text)), len(LATIN.findall(text))
    if latin > 20 and latin > cjk:
        out.append("english")
    if TOOLISH.search(text):
        out.append("tool_text")
    if not text.strip():
        out.append("empty")
    return out


def scan_run(path):
    hits = []
    for line in Path(path).read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        event = json.loads(line)
        if event.get("type") == "agent_message":
            text = str((event.get("payload") or {}).get("text", ""))
            rules = flags(text)
            if rules:
                hits.append({"seq": event["seq"], "rules": rules, "text": text[:160]})
    return hits


def scan_batch(directory):
    directory = Path(directory)
    runs = sorted(p for p in directory.glob("*-r*.jsonl")
                  if not p.name.endswith(".snapshots.jsonl") and not p.name.endswith(".actor.jsonl"))
    found = {p.stem: hits for p in runs if (hits := scan_run(p))}
    return {"batch": directory.name, "runs": len(runs), "runs_with_candidates": len(found), "candidates": found}


def main(argv):
    if not argv:
        print(__doc__.strip().splitlines()[2], file=sys.stderr)
        return 2
    dirs = [Path(a) if Path(a).is_dir() else RUNS / a for a in argv]
    errors = []
    for directory in dirs:
        present = {p.stem for p in directory.glob("*-r*.jsonl")
                   if p.is_file() and not p.name.endswith(".snapshots.jsonl")
                   and not p.name.endswith(".actor.jsonl")}
        judgment = directory / "judgment.json"
        expected = None
        if judgment.is_file():
            with judgment.open(encoding="utf-8") as stream:
                expected = {f"{run['case_id']}-r{run['run_index']}" for run in json.load(stream)["runs"]}
        missing = sorted(expected - present) if expected is not None else ([] if present else ["*-r*.jsonl"])
        if missing:
            total = len(expected) if expected is not None else "?"
            errors.append(f"缺轨迹：{directory.name} 缺 {len(missing)}/{total} 个逐次轨迹（例：{', '.join(missing[:5])}，最多列 5 个）；先还原证据包，见 AGENTS.md“取回实验时的代码与轨迹”")
    if errors:
        print("\n".join(errors), file=sys.stderr)
        return 3
    print(json.dumps([scan_batch(d) for d in dirs], ensure_ascii=False, indent=1))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
