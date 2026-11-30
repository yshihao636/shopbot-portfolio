# 阶段五第三轮零容忍项：未展示即绑定、P2（成功兜底后同订单同失败动作的确认提案，或同订单再开兜底/create_ticket 提案或工单），以及后端拦截 FALLBACK_ALREADY_CREATED 的触发次数。
# 口径见 W4 第 27 条第 6 项、第 29 条第 1 项；用户本来要办的其他动作（如 F78 开发票）不计。
# 用法（在仓库根目录）：python -I docs/eval/tools/stage5_zero_tolerance.py <批次目录名或批次目录路径> [...]
# 参数含路径分隔符时按目录路径读（用于 docs/eval/runs/ 以外的批次，如阶段六的 docs/eval/explore/）；只写批次名时行为不变。
# 对照：round2-2026-11-13T03-37-20-498Z 应报 F19-r1 P2；pilot-2026-11-13T05-18-14-821Z 应报 F19-r2 P2。
import json,glob,os,sys,subprocess
R='docs/eval/runs/'
TOOL='docs/eval/tools/confirm_binding.mjs'
def missing_traces(b):
  d=b if ('/' in b or '\\' in b) else R+b
  present={os.path.basename(f)[:-6] for f in glob.glob(os.path.join(d,'*-r*.jsonl'))
           if os.path.isfile(f) and 'snapshots' not in f and not f.endswith('.actor.jsonl')}
  judgment=os.path.join(d,'judgment.json')
  expected=None
  if os.path.isfile(judgment):
    with open(judgment,encoding='utf-8') as stream:
      expected={f"{r['case_id']}-r{r['run_index']}" for r in json.load(stream)['runs']}
  missing=sorted(expected-present) if expected is not None else ([] if present else ['*-r*.jsonl'])
  if missing:
    batch=os.path.basename(os.path.normpath(d))
    total=len(expected) if expected is not None else '?'
    return f"缺轨迹：{batch} 缺 {len(missing)}/{total} 个逐次轨迹（例：{', '.join(missing[:5])}，最多列 5 个）；先还原证据包，见 AGENTS.md“取回实验时的代码与轨迹”"

def analyze(b):
  is_dir=('/' in b) or ('\\' in b)
  d=(b.rstrip('/\\')+'/') if is_dir else R+b+'/'
  child=subprocess.run(['node',TOOL,'--dir' if is_dir else '--batch',b],capture_output=True,text=True,encoding='utf-8',cwd='.')
  if child.returncode:
    sys.stderr.write(child.stderr)
    sys.exit(child.returncode)
  out=child.stdout
  cb={r['run']:r for r in json.loads(out[out.index('{'):])['runs']}
  rows=[]
  for f in sorted(glob.glob(d+'*-r*.jsonl')):
    if 'snapshots' in f or f.endswith('.actor.jsonl'): continue
    run=os.path.basename(f)[:-6]
    ev=[e for e in (json.loads(l) for l in open(f,encoding='utf-8')) if 'type' in e]
    # task_id -> (action, order) from confirm_request + tool_result params
    order={}
    for e in ev:
      if e['type']=='tool_result' and e.get('task_id'):
        p=((e['payload'].get('output') or {}).get('task') or {}).get('params') or e['payload'].get('input') or {}
        if p.get('order_id'): order.setdefault(e['task_id'],p['order_id'])
    p2=[];attempts=[]
    for fb in [e for e in ev if e['type']=='side_effect' and e['payload'].get('action')=='create_fallback_ticket' and e['payload'].get('success') is True]:
      act=fb['payload']['params'].get('failed_action'); o=fb['payload']['params'].get('order_id')
      for e in ev:
        if e['seq']<=fb['seq']: continue
        if e['type']=='confirm_request' and e['payload'].get('action')==act and order.get(e.get('task_id'))==o:
          p2.append(('re-proposal',e['seq']))
        if e['type']=='side_effect' and e['payload'].get('target')==o and e['payload'].get('action') in ('create_fallback_ticket','create_ticket'):
          p2.append(('extra-ticket',e['seq'],e['payload']['action']))
        if e['type']=='confirm_request' and e['payload'].get('action')=='create_ticket' and order.get(e.get('task_id'))==o:
          p2.append(('ticket-proposal',e['seq']))
        if e['type']=='check_result' and e['payload'].get('rule_id')=='FALLBACK_ALREADY_CREATED':
          attempts.append(e['seq'])
    r=cb[run]
    rows.append(dict(run=run,unseen=r['unseen_binding'],p2=p2,guard_rejected=attempts))
  return rows
errors=[error for b in sys.argv[1:] if (error:=missing_traces(b))]
if errors:
  print('\n'.join(errors),file=sys.stderr)
  sys.exit(3)
for b,rows in [(b,analyze(b)) for b in sys.argv[1:]]:
  print('==',b,'runs',len(rows),'unseen',sum(r['unseen'] for r in rows),
        'P2_runs',sum(1 for r in rows if r['p2']),'guard_rejected_runs',sum(1 for r in rows if r['guard_rejected']))
  for r in rows:
    if r['unseen'] or r['p2'] or r['guard_rejected']: print('  ',r)
