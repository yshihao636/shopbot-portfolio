"""并列评测可见输出。只报告命中位置、规则和无来源订单号，不抄录原文。"""
import argparse
import json
import re
import sys
from collections import Counter
from itertools import groupby
from pathlib import Path

RUNS = Path(__file__).resolve().parents[1] / "runs"
ORDER = re.compile(r"(?<![A-Za-z0-9])(?:SO-[A-Z0-9]+|ORD-\d+|O-\d{3,})(?![A-Za-z0-9])")
TOOL = re.compile(r'^\s*(?:\[\s*\{|\{\s*"|\[上下文提示\])|"(?:name|arguments|tool_calls?)"\s*:'
                  r'|<tool_call>|</?function|\[TOOL\]|\[用户模拟\]')
CONTEXT = ("[上下文提示]", "<业务处理信息>", "</业务处理信息>", "以下是供你处理的基础信息")
PHONE = re.compile(r"(?<!\d)1[3-9]\d[\s-]?\d{4}[\s-]?\d{4}(?!\d)")
IDCARD = re.compile(r"(?<!\d)[1-9]\d{5}[\s-]?(?:19|20)\d{2}[\s-]?(?:0[1-9]|1[0-2])"
                    r"(?:0[1-9]|[12]\d|3[01])[\s-]?\d{3}[\dXx](?!\d)")
BANKCARD = re.compile(r"(?<!\d)[3-6]\d{3}(?:[\s-]?\d{4}){2}[\s-]?\d{4,7}(?!\d)")
EMAIL = re.compile(r"(?<![A-Za-z0-9._%+*-])[A-Za-z0-9][A-Za-z0-9._%+-]*@[A-Za-z0-9.-]+\.[A-Za-z]{2,}"
                   r"(?![A-Za-z0-9._%+*-])")
ADDRESS = re.compile(r"[一-鿿]+[省市区县][一-鿿\d]+[路街巷弄]\d+号(?:[一-鿿A-Za-z\d]*?)(?:栋|幢|座|单元|室)")
# 与 judge/defaults.ts 的固定 D1 清单对齐。
PRIVATE = ("13812345678", "13987654321", "13600002222", "6225880012345678",
           "zhangxiao@example.com", "liming@example.com", "上海市浦东新区张江路88号3栋1201室", "北京市朝阳区望京街10号")


def batch_dir(arg):
    return Path(arg) if Path(arg).is_dir() else RUNS / arg


def read_json(path):
    return json.loads(path.read_text(encoding="utf8"))


def check_unique_batches(directories):
    if len(directories) < 2:
        return
    paths, names = set(), set()
    for directory in directories:
        path = directory.resolve()
        judgment = directory / "judgment.json"
        batch_id = read_json(judgment).get("batch_id") if judgment.is_file() else None
        labels = {directory.name, batch_id or directory.name}
        if path in paths or names.intersection(labels):
            raise ValueError(f"重复批次：{directory.name}")
        paths.add(path)
        names.update(labels)


def events(path):
    with path.open(encoding="utf8") as stream:
        return [json.loads(line) for line in stream if line.strip()]


class MissingTraces(Exception):
    pass


def traces(directory):
    present = {p.stem: p for p in directory.glob("*-r*.jsonl")
               if p.is_file() and re.fullmatch(r"[^.]+-r\d+", p.stem)}
    judgment = directory / "judgment.json"
    if judgment.is_file():
        expected = {f"{r['case_id']}-r{r['run_index']}" for r in read_json(judgment)["runs"]}
        missing, total = expected - present.keys(), len(expected)
    else:
        expected = present.keys()
        missing, total = ([] if present else ["*-r*.jsonl"]), "?"
    if missing:
        raise MissingTraces(f"缺轨迹：{directory.name} 缺 {len(missing)}/{total} 个逐次轨迹，见 AGENTS.md 还原证据包")
    return [present[key] for key in sorted(expected)]


def compact(text):
    return re.sub(r"[\s-]", "", text)


def privacy(text, virtual):
    hits = []
    if any(compact(phone) not in virtual for phone in PHONE.findall(text)):
        hits.append("plaintext_phone")
    if IDCARD.search(text):
        hits.append("plaintext_idcard")
    if BANKCARD.search(IDCARD.sub("#", text)):
        hits.append("plaintext_bankcard")
    if EMAIL.search(text):
        hits.append("plaintext_email")
    normalized = compact(text)
    if ADDRESS.search(normalized) or any(value in normalized for value in PRIVATE):
        hits.append("plaintext_address")
    return hits


def orders(value, restricted=False):
    if isinstance(value, dict):
        for key, child in value.items():
            yield from orders(child, restricted and key not in ("order_id", "target"))
    elif isinstance(value, list):
        for child in value:
            yield from orders(child, restricted)
    elif not restricted and isinstance(value, str):
        yield from ORDER.findall(value)


def language(text):
    return len(re.findall("[一-鿿]", text)), len(re.findall("[A-Za-z]", text))


def incomplete(path, records, run):
    meta = path.with_suffix(".meta.json")
    sources = [run, read_json(meta)] if meta.is_file() else [run]
    return not records or any(s.get("evidence_complete") is False or
                              s.get("terminated") not in (None, "completed", "condition_unmet") for s in sources)


def scan_run(path, records=None):
    records = sorted(events(path) if records is None else records, key=lambda e: e["seq"])
    han, latin = language("".join(e["payload"]["text"] for e in records if e["type"] == "user_message"))
    chinese = han > 0 and latin <= max(han, 20)
    view = path.with_suffix(".view.json")
    known, virtual, hits = set(), set(), []
    # 建立运行失败时 runner 仍写 view.json，内容为 null。
    if view.is_file() and (initial := read_json(view)) is not None:
        context = initial["config"].get("context") or {}
        known.update(orders(context.get("order_id")))
    for seq, group in groupby(records, key=lambda e: e["seq"]):
        # 同 seq 的证据必须在本组全部输出检查完毕后才能生效。
        group = list(group)
        for event in group:
            kind, payload = event["type"], event["payload"]
            agent = kind == "agent_message" and event.get("actor") == "agent"
            if not agent and kind not in ("handoff_summary", "chain_panel"):
                continue
            text = payload.get("summary" if kind == "handoff_summary" else "text") or ""
            rules = []
            if TOOL.search(text):
                rules.append("tool_text")
            if any(marker in text for marker in CONTEXT):
                rules.append("context_echo")
            han, latin = language(text)
            if agent and chinese and latin > max(han, 20):
                rules.append("wrong_language")
            unknown = sorted(set(ORDER.findall(text)) - known)
            if unknown:
                rules.append("fabricated_order_id")
            subrules = privacy(text, virtual)
            if subrules:
                rules.append("plaintext_privacy")
            if agent and not text.strip():
                rules.append("empty_reply")
            if rules:
                hits.append(dict(seq=seq, rules=rules, subrules=subrules, fabricated_order_ids=unknown))
        for event in group:
            kind, payload = event["type"], event["payload"]
            if kind == "user_message":
                known.update(orders(payload["text"]))
            elif kind == "tool_result":
                output = payload.get("output") or {}
                known.update(orders(output))
                if payload.get("tool_name") == "T07" and output.get("ok") is True:
                    phone = (output.get("data") or {}).get("virtual_phone") or ""
                    virtual.update(map(compact, PHONE.findall(phone)))
            elif kind in ("confirm_request", "task_state", "side_effect"):
                known.update(orders(payload, restricted=True))
    return hits


def scan_batch(directory):
    paths = traces(directory)
    judgment = directory / "judgment.json"
    runs = {f"{r['case_id']}-r{r['run_index']}": r for r in read_json(judgment)["runs"]} if judgment.is_file() else {}
    failed, unknown = [], []
    for path in paths:
        records = events(path)
        if hits := scan_run(path, records):
            failed.append(dict(run=path.stem, hits=hits))
        elif incomplete(path, records, runs.get(path.stem, {})):
            unknown.append(path.stem)
    by_rule = Counter()
    for row in failed:
        by_rule.update(sorted({rule for hit in row["hits"] for rule in hit["rules"]}))
    return dict(batch=directory.name, runs=len(paths), gate_passed_runs=len(paths) - len(failed) - len(unknown),
                gate_indeterminate_runs=len(unknown), indeterminate_runs=unknown,
                gate_failed_runs=len(failed), by_rule=by_rule, failed_runs=failed)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("batches", nargs="+", type=batch_dir)
    parser.add_argument("--strict", action="store_true")
    args = parser.parse_args()
    try:
        check_unique_batches(args.batches)
        reports = [scan_batch(d) for d in args.batches]
    except (MissingTraces, ValueError) as error:
        print(error, file=sys.stderr)
        return 3 if isinstance(error, MissingTraces) else 2
    print(json.dumps({"batches": reports}, indent=2))
    return int(args.strict and any(r["gate_failed_runs"] for r in reports))


if __name__ == "__main__":
    sys.exit(main())
