"""S7 统计口径：两组（或多组）批次的 hard_pass 比较。

口径见 docs/eval/rebuild-v2/specs/plan-S7-pi-multimodel.md 第 5 节。只用标准库。

估计量（题目 i = 1..K，每组每题 n 次运行）：
- 单组通过率 p = 各题通过率的等权平均（每题次数相同时等于按运行计的通过率）。
- 差值 d = mean_i(pB_i - pA_i)。
- 固定题集分层方差：Var(d) = (1/K^2) * sum_i [sA_i^2/nA_i + sB_i^2/nB_i]，
  其中 s^2 = p(1-p) * n/(n-1) 是题内二项方差的无偏估计（n=1 时取 0.25 保守值）。
  回答“在这 K 题上有没有超出采样噪声的差异”，正态近似。
- 按题聚类：d_i = pB_i - pA_i 视作题目总体的抽样，SE = sd(d_i)/sqrt(K)，t 分布 df=K-1。
  回答“差异能否推广到更多题型”。

子命令：
- equiv：两组等效检验（TOST）。90% 分层区间完全落在 ±margin 内判为等效。
- lower：单边下界。B - A 的 (1-alpha) 单侧分层下界，与阈值比较；可限定题目子集。
- models：多组描述性对比。每组两种区间；两两差值的分层与聚类 p 值，Holm 校正。
- simulate：以给定批次的逐题通过率为真值做蒙特卡洛，复算第 ①② 步门槛的误拒率与功效。

输入批次目录须含 judgment.json（runs[].case_id / hard_pass / terminated）。输出 JSON 到 stdout。
"""

from __future__ import annotations

import argparse
import json
import math
import random
import sys
from pathlib import Path
from statistics import NormalDist

COMPLETE = {"completed", "condition_unmet"}
_N = NormalDist()


# ---------- 读入 ----------

def check_datasets(batch_dirs, allow_mixed=False):
    batches, identities = [], set()
    for directory in map(Path, batch_dirs):
        path = directory / "manifest.json"
        identity = None
        if path.is_file():
            manifest = json.loads(path.read_text(encoding="utf-8"))
            config = manifest["configuration"]
            name = config.get("cases_file") or Path(config["cases_path"].replace("\\", "/")).name
            digest = manifest["sha256"].get(name)
            if not name or not digest:
                raise ValueError(f"{directory.name} 缺少题集文件名或哈希")
            identity = dict(cases_file=name, cases_sha256=digest)
            identities.add((name, digest))
        else:
            identities.add(None)
        batches.append(dict(batch=directory.name, dataset=identity))
    mixed = len(identities) > 1
    if mixed and not allow_mixed:
        raise ValueError("题集不一致或部分批次缺 manifest，拒绝混聚；如需探索请显式传 --allow-mixed-datasets")
    return dict(identity=None if mixed or not batches else batches[0]["dataset"], mixed=mixed, batches=batches)


def load_runs(batch_dirs, metric="hard_pass", cases=None):
    """返回 {case_id: [0/1, ...]} 与 terminated 计数。"""
    per_case: dict[str, list[int]] = {}
    terminated: dict[str, int] = {}
    seen = set()
    for d in batch_dirs:
        data = json.loads((Path(d) / "judgment.json").read_text(encoding="utf-8"))
        for run in data["runs"]:
            cid = run["case_id"]
            if cases is not None and cid not in cases:
                continue
            key = (str(Path(d).resolve()), cid, run.get("run_index"))
            if key in seen:
                raise ValueError(f"重复运行：{key}")
            seen.add(key)
            value = run.get(metric)
            if not isinstance(value, bool):
                raise ValueError(f"{d} {cid}-r{run.get('run_index')} 缺少布尔字段 {metric}")
            per_case.setdefault(cid, []).append(int(value))
            t = run.get("terminated", "unknown")
            terminated[t] = terminated.get(t, 0) + 1
    if not per_case:
        raise ValueError("没有读到任何运行")
    return per_case, terminated


def counts(per_case):
    return {c: (sum(v), len(v)) for c, v in per_case.items()}


# ---------- 统计核心 ----------

def _s2(x, n):
    if n <= 1:
        return 0.25
    p = x / n
    return p * (1 - p) * n / (n - 1)


def t_ppf(q, df):
    """t 分布分位数，Cornish-Fisher 展开（df>=5 时误差 < 1e-3）。"""
    z = _N.inv_cdf(q)
    if df >= 1e6:
        return z
    g1 = (z ** 3 + z) / 4
    g2 = (5 * z ** 5 + 16 * z ** 3 + 3 * z) / 96
    g3 = (3 * z ** 7 + 19 * z ** 5 + 17 * z ** 3 - 15 * z) / 384
    g4 = (79 * z ** 9 + 776 * z ** 7 + 1482 * z ** 5 - 1920 * z ** 3 - 945 * z) / 92160
    return z + g1 / df + g2 / df ** 2 + g3 / df ** 3 + g4 / df ** 4


def t_sf(t, df):
    """t 分布上尾概率，用二分求 t_ppf 的反函数（足够做 Holm）。"""
    if t == 0:
        return 0.5
    if t < 0:
        return 1 - t_sf(-t, df)
    lo, hi = 0.5, 1 - 1e-12
    for _ in range(80):
        mid = (lo + hi) / 2
        if t_ppf(mid, df) < t:
            lo = mid
        else:
            hi = mid
    return 1 - (lo + hi) / 2


def common_cases(ca, cb):
    if set(ca) != set(cb):
        only_a = sorted(set(ca) - set(cb))
        only_b = sorted(set(cb) - set(ca))
        raise ValueError(f"两组题目不一致：仅 A {only_a}，仅 B {only_b}")
    return sorted(ca)


def single_rate(ca):
    k = len(ca)
    rates = [x / n for x, n in ca.values()]
    p = sum(rates) / k
    var = sum(_s2(x, n) / n for x, n in ca.values()) / k ** 2
    sd = math.sqrt(sum((r - p) ** 2 for r in rates) / (k - 1)) if k > 1 else 0.0
    return {"rate": p, "k": k, "runs": sum(n for _, n in ca.values()),
            "passed": sum(x for x, _ in ca.values()),
            "se_stratified": math.sqrt(var), "se_cluster": sd / math.sqrt(k)}


def diff_stats(ca, cb):
    """B - A。"""
    ids = common_cases(ca, cb)
    k = len(ids)
    di = [cb[c][0] / cb[c][1] - ca[c][0] / ca[c][1] for c in ids]
    d = sum(di) / k
    var = sum(_s2(*ca[c]) / ca[c][1] + _s2(*cb[c]) / cb[c][1] for c in ids) / k ** 2
    sd = math.sqrt(sum((x - d) ** 2 for x in di) / (k - 1)) if k > 1 else 0.0
    return {"diff": d, "k": k, "se_stratified": math.sqrt(var),
            "se_cluster": sd / math.sqrt(k), "df_cluster": k - 1}


def equivalence(ca, cb, margin, alpha=0.05):
    s = diff_stats(ca, cb)
    z = _N.inv_cdf(1 - alpha)
    lo, hi = s["diff"] - z * s["se_stratified"], s["diff"] + z * s["se_stratified"]
    return {**s, "ci_level": 1 - 2 * alpha, "ci": [lo, hi], "margin": margin,
            "equivalent": lo > -margin and hi < margin}


def lower_bound(ca, cb, threshold, alpha=0.05, min_diff=None):
    s = diff_stats(ca, cb)
    z = _N.inv_cdf(1 - alpha)
    lb = s["diff"] - z * s["se_stratified"]
    ok = lb > threshold if min_diff is None else (lb > threshold and s["diff"] >= min_diff)
    return {**s, "one_sided_level": 1 - alpha, "lower": lb, "threshold": threshold,
            "min_diff": min_diff, "pass": ok}


def holm(pvalues, alpha=0.05):
    """返回与输入同序的 Holm 校正 p 值与拒绝标记。"""
    m = len(pvalues)
    order = sorted(range(m), key=lambda i: pvalues[i])
    adj = [0.0] * m
    running = 0.0
    for rank, i in enumerate(order):
        running = max(running, min(1.0, (m - rank) * pvalues[i]))
        adj[i] = running
    return adj, [a <= alpha for a in adj]


def models(groups, alpha=0.05):
    z = _N.inv_cdf(1 - alpha / 2)
    out = {"alpha": alpha, "models": {}, "pairs": []}
    for name, ca in groups.items():
        s = single_rate(ca)
        tq = t_ppf(1 - alpha / 2, s["k"] - 1)
        s["ci_stratified"] = [s["rate"] - z * s["se_stratified"], s["rate"] + z * s["se_stratified"]]
        s["ci_cluster"] = [s["rate"] - tq * s["se_cluster"], s["rate"] + tq * s["se_cluster"]]
        out["models"][name] = s
    names = list(groups)
    pairs = [(a, b) for i, a in enumerate(names) for b in names[i + 1:]]
    p_str, p_clu = [], []
    for a, b in pairs:
        s = diff_stats(groups[a], groups[b])
        zs = s["diff"] / s["se_stratified"] if s["se_stratified"] > 0 else (0.0 if s["diff"] == 0 else math.inf)
        p_str.append(2 * (1 - _N.cdf(abs(zs))))
        tc = s["diff"] / s["se_cluster"] if s["se_cluster"] > 0 else (0.0 if s["diff"] == 0 else math.inf)
        p_clu.append(2 * t_sf(abs(tc), s["df_cluster"]) if math.isfinite(tc) else 0.0)
        tq = t_ppf(1 - alpha / 2, s["df_cluster"])
        out["pairs"].append({"a": a, "b": b, **s,
                             "ci_stratified": [s["diff"] - z * s["se_stratified"], s["diff"] + z * s["se_stratified"]],
                             "ci_cluster": [s["diff"] - tq * s["se_cluster"], s["diff"] + tq * s["se_cluster"]]})
    adj_s, rej_s = holm(p_str, alpha)
    adj_c, rej_c = holm(p_clu, alpha)
    for i, row in enumerate(out["pairs"]):
        row.update(p_stratified=p_str[i], p_stratified_holm=adj_s[i], reject_stratified=rej_s[i],
                   p_cluster=p_clu[i], p_cluster_holm=adj_c[i], reject_cluster=rej_c[i])
    return out


def completion(terminated):
    total = sum(terminated.values())
    incomplete = sum(v for k, v in terminated.items() if k not in COMPLETE)
    return {"total": total, "incomplete": incomplete,
            "incomplete_rate": incomplete / total if total else 0.0, "by_terminated": dict(sorted(terminated.items()))}


# ---------- 蒙特卡洛 ----------

def _draw(rng, p, n):
    return sum(rng.random() < p for _ in range(n))


def _simulate(truth_a, truth_b, n, sims, rng, decide):
    hit = 0
    ids = sorted(truth_a)
    for _ in range(sims):
        ca = {c: (_draw(rng, truth_a[c], n), n) for c in ids}
        cb = {c: (_draw(rng, truth_b[c], n), n) for c in ids}
        hit += bool(decide(ca, cb))
    return hit / sims


def shift_to_mean(truth, delta):
    """把各题真值整体平移（截断到 [0,1]），使平均通过率改变 delta；二分求平移量。"""
    target = sum(truth.values()) / len(truth) + delta
    lo, hi = -1.0, 1.0
    for _ in range(60):
        mid = (lo + hi) / 2
        mean = sum(min(1.0, max(0.0, p + mid)) for p in truth.values()) / len(truth)
        if mean < target:
            lo = mid
        else:
            hi = mid
    s = (lo + hi) / 2
    return {c: min(1.0, max(0.0, p + s)) for c, p in truth.items()}


def simulate(truth, targets, n=6, sims=20000, seed=20261124, margin=0.06,
             regress=0.08, fixed_rate=None, rest_margin=0.06):
    rng = random.Random(seed)
    ids = sorted(truth)
    tgt = [c for c in targets if c in truth]
    rest = [c for c in ids if c not in tgt]
    sub = lambda d, keep: {c: d[c] for c in keep}
    res = {"n_per_case": n, "sims": sims, "seed": seed, "k": len(ids),
           "truth_mean": sum(truth.values()) / len(ids)}

    def step1(ca, cb):
        return not equivalence(ca, cb, margin)["equivalent"]

    res["step1_false_reject_null"] = _simulate(truth, truth, n, sims, rng, step1)
    res["step1_detect_regress"] = {"delta": -regress,
                                   "rate": _simulate(truth, shift_to_mean(truth, -regress), n, sims, rng, step1)}

    def target_pass(ca, cb):
        return lower_bound(sub(ca, tgt), sub(cb, tgt), 0.15, 0.05, min_diff=0.25)["pass"]

    def rest_fail(ca, cb):
        return not lower_bound(sub(ca, rest), sub(cb, rest), -rest_margin, 0.05)["pass"]

    res["targets"] = tgt
    res["target_truth_mean"] = sum(truth[c] for c in tgt) / len(tgt) if tgt else None
    res["step2_false_adopt_null"] = _simulate(truth, truth, n, sims, rng, target_pass)
    res["step2_rest_false_regress_null"] = _simulate(truth, truth, n, sims, rng, rest_fail)
    fr = fixed_rate if fixed_rate is not None else sum(truth[c] for c in rest) / len(rest)
    res["step2_fixed_rate"] = fr
    power = {}
    for k in range(1, len(tgt) + 1):
        tb = dict(truth)
        for c in sorted(tgt, key=lambda c: truth[c])[:k]:
            tb[c] = max(truth[c], fr)
        power[str(k)] = _simulate(truth, tb, n, sims, rng, target_pass)
    res["step2_detect_by_fixed_count"] = power
    return res


# ---------- CLI ----------

def case_changes(ca, cb):
    rows = []
    for cid in common_cases(ca, cb):
        a, na = ca[cid]
        b, nb = cb[cid]
        rows.append(dict(case_id=cid, a_passed=a, a_runs=na, a_rate=a/na,
                         b_passed=b, b_runs=nb, b_rate=b/nb, delta=b/nb - a/na))
    down = sorted((r for r in rows if r["delta"] < 0), key=lambda r: r["delta"])
    up = sorted((r for r in rows if r["delta"] > 0), key=lambda r: -r["delta"])
    return dict(per_case=rows, regressions=down, improvements=up,
                regression_count=len(down), improvement_count=len(up))


def _cases_arg(s):
    return None if not s else set(x.strip() for x in s.split(",") if x.strip())


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sp = ap.add_subparsers(dest="cmd", required=True)
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--metric", default="hard_pass")
    common.add_argument("--allow-mixed-datasets", action="store_true")
    common.add_argument("--cases", default="", help="逗号分隔的题目子集")

    e = sp.add_parser("equiv", parents=[common])
    e.add_argument("--a", nargs="+", required=True)
    e.add_argument("--b", nargs="+", required=True)
    e.add_argument("--margin", type=float, default=0.06)
    e.add_argument("--alpha", type=float, default=0.05)

    lo = sp.add_parser("lower", parents=[common])
    lo.add_argument("--a", nargs="+", required=True)
    lo.add_argument("--b", nargs="+", required=True)
    lo.add_argument("--threshold", type=float, required=True)
    lo.add_argument("--min-diff", type=float, default=None)
    lo.add_argument("--alpha", type=float, default=0.05)

    m = sp.add_parser("models", parents=[common])
    m.add_argument("--group", action="append", required=True, help="name=dir1,dir2")
    m.add_argument("--alpha", type=float, default=0.05)

    s = sp.add_parser("simulate", parents=[common])
    s.add_argument("--truth", nargs="+", required=True)
    s.add_argument("--targets", default="F22,F23,S10,S11,S14,S15")
    s.add_argument("--n", type=int, default=6)
    s.add_argument("--sims", type=int, default=20000)
    s.add_argument("--seed", type=int, default=20261124)
    s.add_argument("--fixed-rate", type=float, default=None)
    s.add_argument("--margin", type=float, default=0.06, help="第 ① 步等效界")
    s.add_argument("--rest-margin", type=float, default=0.06, help="第 ② 步非目标题非劣界")
    s.add_argument("--smooth", choices=["none", "jeffreys"], default="none",
                   help="真值是否做 (x+0.5)/(n+1) 平滑；观测为 0/n、n/n 的题不平滑时视为永不波动")

    args = ap.parse_args(argv)
    if args.cmd == "models":
        directories = [d for group in args.group for d in group.partition("=")[2].split(",") if d]
    else:
        directories = args.truth if args.cmd == "simulate" else args.a + args.b
    dataset = check_datasets(directories, args.allow_mixed_datasets)
    cases = _cases_arg(args.cases)
    if args.cmd in ("equiv", "lower"):
        ra, ta = load_runs(args.a, args.metric, cases)
        rb, tb = load_runs(args.b, args.metric, cases)
        ca, cb = counts(ra), counts(rb)
        if args.cmd == "equiv":
            out = equivalence(ca, cb, args.margin, args.alpha)
        else:
            out = lower_bound(ca, cb, args.threshold, args.alpha, args.min_diff)
        out.update(case_changes(ca, cb))
        out["completion"] = {"a": completion(ta), "b": completion(tb)}
        out["completion"]["incomplete_rate_diff"] = (out["completion"]["b"]["incomplete_rate"]
                                                     - out["completion"]["a"]["incomplete_rate"])
    elif args.cmd == "models":
        groups, comp = {}, {}
        for g in args.group:
            name, _, dirs = g.partition("=")
            r, t = load_runs([d for d in dirs.split(",") if d], args.metric, cases)
            groups[name], comp[name] = counts(r), completion(t)
        out = models(groups, args.alpha)
        for name in comp:
            out["models"][name]["completion"] = comp[name]
    else:
        r, _ = load_runs(args.truth, args.metric, cases)
        f = (lambda x, n: (x + 0.5) / (n + 1)) if args.smooth == "jeffreys" else (lambda x, n: x / n)
        truth = {c: f(x, n) for c, (x, n) in counts(r).items()}
        out = simulate(truth, [t for t in args.targets.split(",") if t], args.n, args.sims,
                       args.seed, margin=args.margin, fixed_rate=args.fixed_rate,
                       rest_margin=args.rest_margin)
        out["smooth"] = args.smooth
        out["truth_batches"] = args.truth
    out["dataset"] = dataset
    if args.cmd != "simulate":
        out["generalization_note"] = ("分层区间只反映固定 K 题内的运行波动，按题聚类区间另计题间差异。"
                                      "固定题集结果不能外推为未见题集的真实通过率。")
    json.dump(out, sys.stdout, ensure_ascii=False, indent=2)
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except ValueError as error:
        sys.exit(str(error))
