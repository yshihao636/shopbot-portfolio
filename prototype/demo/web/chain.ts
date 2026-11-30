import type { DemoEvent, RunView } from '../shared/contracts.ts';
import { eventText } from '../shared/presentation.ts';
import { escape, scrollFollow } from './dom.ts';

const titles: Record<string, string> = { user_message: '用户提出问题', agent_message: '发送回复', tool_request: '工具请求', tool_result: '工具结果', check_result: '业务校验', confirm_request: '需要用户确认', user_confirm: '用户已确认', user_cancel: '用户已取消', review_request: '进入人工审核', review_decision: '坐席审核', takeover: '完整接管 · 客服助手暂停', handback: '交还客服助手', queue_enter: '进入队列', side_effect: '实际副作用', task_state: '任务状态变化', handoff_summary: '生成转人工摘要', model_error: '模型调用错误', chain_panel: '本步判断摘要' };
export const terminalLabels: Record<string, string> = { '已提交': '推进中 · 第 1 层：任务已提交，不等于到账', '已完成': '闭环完成 · 第 2 层：业务目标已完成', '阻断': '阻断但有出口 · 不计入完成' };

function eventHtml(event: DemoEvent): string {
  const p = event.payload;
  let tone = 'neutral';
  if (event.type === 'check_result') tone = p.result ? 'success' : 'danger';
  else if (event.type === 'task_state' && p.state === '阻断') tone = 'danger';
  else if (event.type === 'queue_enter') tone = p.queue === 'R5 专岗' ? 'specialist' : 'warning';
  else if (event.type === 'side_effect') tone = p.success ? 'success' : 'danger';
  else if (event.type === 'review_request' || event.type === 'confirm_request') tone = 'warning';
  else if (event.type === 'review_decision') tone = p.decision === '通过' ? 'success' : 'danger';
  else if (event.type === 'tool_result' && p.error_code || event.type === 'model_error') tone = 'danger';
  const title = titles[event.type] ?? '业务事件';
  const text = eventText(event);
  return '<article class="trace-event ' + tone + '" data-seq="' + event.seq + '"><div class="trace-heading"><strong>' + escape(title) + '</strong><span>#' + event.seq + '</span></div><div class="trace-text ' + (event.type === 'chain_panel' ? 'chain-summary' : '') + '">' + escape(text) + '</div><details><summary>原始事件 JSON</summary><pre>' + escape(JSON.stringify(event, null, 2)) + '</pre></details></article>';
}

export class ChainPanel {
  private runId = '';
  private lastSeq = 0;
  private node: HTMLElement;
  constructor(node: HTMLElement) { this.node = node; }
  /** Forget rendered events so the next render redraws from scratch (replay stepping back). */
  reset(): void { this.runId = ''; }
  render(view: RunView): void {
    if (view.run_id !== this.runId) { this.node.replaceChildren(); this.runId = view.run_id; this.lastSeq = 0; }
    const added = view.events.filter(event => event.seq > this.lastSeq);
    if (!view.events.length) { this.node.innerHTML = '<div class="empty"><span class="empty-symbol">⌁</span><p>判断过程将在这里实时追加</p><small>身份 → 归属 → 状态 → 规则 → 风控<br>阶段 → 确认 → 审核 → 幂等</small></div>'; return; }
    if (!added.length) return;
    scrollFollow(this.node, () => {
      this.node.querySelector('.empty')?.remove();
      this.node.insertAdjacentHTML('beforeend', added.map(eventHtml).join(''));
    });
    this.lastSeq = view.events.at(-1)!.seq;
  }
}
