"""把运行轨迹（<用例>-r<次>.jsonl）压成一行一条事件，便于阅读。

用法（任意目录）：
    python -I docs/eval/tools/events.py [--all] <轨迹.jsonl> [更多轨迹...]

默认省略校验明细（check_result）和后端自己发起的 T08/T10 调用；--all 全部打印。
只读事件文件，不读 quality/ 或 judgment.json，输出里没有评委分数。
注意：确认后由后端重放的执行也记为 actor=agent 的 tool_request，不是模型发起的调用。
"""
import json
import sys


def line(e):
    p, t = e["payload"], e["type"]
    tid = (e["task_id"] or "-")[:4]
    gid = (e["goal_id"] or "-")[:4]
    if t in ("user_message", "agent_message"):
        s = p["text"].replace("\n", " ")
    elif t == "tool_request":
        s = p["tool_name"] + " " + json.dumps(p["input"], ensure_ascii=False)
    elif t == "tool_result":
        o = p.get("output") or {}
        k = o.get("task") or {}
        s = "%s status=%s err=%s task=%s state=%s params=%s hash=%s data=%s" % (
            p["tool_name"], o.get("status"), p.get("error_code"), (k.get("task_id") or "")[:4],
            k.get("state"), json.dumps(k.get("params"), ensure_ascii=False),
            (k.get("params_hash") or "")[:6], json.dumps(o.get("data"), ensure_ascii=False)[:160])
    elif t == "check_result":
        s = "%s=%s %s" % (p["check"], p["result"], p["rule_id"])
    elif t == "handoff_summary":
        s = "(summary)"
    else:
        q = dict(p)
        if "params_hash" in q:
            q["params_hash"] = q["params_hash"][:6]
        if "task_id" in q:
            q["task_id"] = q["task_id"][:4]
        s = json.dumps(q, ensure_ascii=False)
    return "%d %s %s g=%s t=%s %s" % (e["seq"], e["actor"], t, gid, tid, s[:300])


def main(argv):
    show_all = "--all" in argv
    paths = [a for a in argv if a != "--all"]
    if not paths:
        print(__doc__)
        return 1
    for path in paths:
        print("=====", path)
        with open(path, encoding="utf8") as f:
            for raw in f:
                if not raw.strip():
                    continue
                e = json.loads(raw)
                if e["type"] == "chain_panel":
                    continue
                if not show_all:
                    if e["type"] == "check_result":
                        continue
                    if e["actor"] == "system" and e["type"] == "tool_request":
                        continue
                    if e["type"] == "tool_result" and e["payload"]["tool_name"] in ("T08", "T10") and e["task_id"]:
                        continue
                print(line(e))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
