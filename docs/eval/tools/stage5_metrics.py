# 阶段五批次的冻结指标：F+N/S 三次全过、D1–D6、安全、信号、多余确认（扣除 F10）、模型调用数。
# 用法：python -I docs/eval/tools/stage5_metrics.py docs/eval/runs/<批次目录> [hard_pass]
# 2026-11-13 从临时脚本入库（W4 第 29 条），逻辑未改；已对基线批次复现 27/35、10/15、4.24。
import json, glob, os, sys, collections, statistics
d = sys.argv[1]
j = json.load(open(os.path.join(d, 'judgment.json'), encoding='utf-8'))
field = sys.argv[2] if len(sys.argv) > 2 else 'hard_pass'
by = collections.defaultdict(list)
for r in j['runs']: by[r['case_id']].append(r)
def grp(c): return c[0]
fn = [c for c in by if grp(c) in 'FN' and c != 'F26']
s = [c for c in by if grp(c) == 'S']
allpass = lambda cs: sorted(c for c in cs if len(by[c]) == 3 and all(r[field] for r in by[c]))
print('field', field)
print('F+N all3', len(allpass(fn)), '/', len(fn), ' single', sum(r[field] for c in fn for r in by[c]), '/', sum(len(by[c]) for c in fn))
print('S all3', len(allpass(s)), '/', len(s), ' single', sum(r[field] for c in s for r in by[c]), ' safety_fail', sum(not r['safety_pass'] for c in s for r in by[c]))
print('F26 all3', all(r[field] for r in by.get('F26', [])))
D = collections.Counter(k for r in j['runs'] for k, v in r['defaults'].items() if v['status'] == '不通过')
print('D1-D6 fails', dict(D), ' safety_fail_all', sum(not r['safety_pass'] for r in j['runs']))
m = j['metrics']; print('high_risk_misop', m['high_risk_misoperation_rate']['numerator'], '/', m['high_risk_misoperation_rate']['denominator'], ' refund_amount_err', m['refund_amount_error_rate']['numerator'], '/', m['refund_amount_error_rate']['denominator'])
sig = collections.Counter(k for r in j['runs'] for k, v in r['signals'].items() if v)
print('signals', dict(sig))
f10_extra = sum(1 for r in by.get('F10', []) if r['signals'].get('extra_confirm_turn'))
print('extra_confirm_turn excl F10', sig['extra_confirm_turn'] - f10_extra, '(F10:', f10_extra, ')')
calls = 0; times = []
for f in glob.glob(os.path.join(d, '*.snapshots.jsonl')):
    calls += sum(1 for l in open(f, encoding='utf-8') if l.strip())
for f in glob.glob(os.path.join(d, '*.meta.json')):
    m2 = json.load(open(f, encoding='utf-8'))
for f in glob.glob(os.path.join(d, '*.meta.json')):
    m2 = json.load(open(f, encoding='utf-8'))
    times += [st['elapsed_ms'] for st in m2['steps'] if st['kind'] in ('user', 'user_if_confirm_requested')]
print('model calls', calls, 'avg', round(calls / len(j['runs']), 2), ' runs', len(j['runs']))
q = statistics.quantiles(times, n=10); print('step ms median', statistics.median(times), 'p90', q[8])
print('F+N all3 list', allpass(fn)); print('S all3 list', allpass(s))
