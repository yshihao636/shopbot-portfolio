import type { RunView, SeatAction, Task } from '../shared/contracts.ts';
import { SUMMARY_HEADINGS } from '../shared/events.ts';
import { escape } from './dom.ts';
import { terminalLabels } from './chain.ts';
import { actionLabel, businessParams, eventText } from '../shared/presentation.ts';

const approveReasons = ['金额与订单核对无误', '退货已入库', '用户历史良好'];
const rejectReasons = ['未收到退货', '超出退款期限', '疑似欺诈', '金额不符'];

export class SeatPanel {
  private signature = '';
  private runId = '';
  private reasons = new Map<string, string>();
  private reply = '';
  private terminal = '';
  private selectedTask = '';
  constructor(private node: HTMLElement, private submit: (action: SeatAction) => void) {
    node.addEventListener('input', event => { if ((event.target as HTMLElement).id === 'seat-reply') this.reply = (event.target as HTMLTextAreaElement).value; });
    node.addEventListener('change', event => {
      const input = event.target as HTMLSelectElement;
      if (input.dataset.reason) { this.reasons.set(input.dataset.reason, input.value); this.reviewButtons(); }
      if (input.id === 'terminal') this.terminal = input.value;
      if (input.id === 'handback-task') this.selectedTask = input.value;
      const handback = node.querySelector<HTMLButtonElement>('[data-seat="handback"]');
      if (handback) handback.disabled = !this.terminal;
    });
    node.addEventListener('click', event => {
      const button = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-seat]');
      if (!button || button.disabled) return;
      const action = button.dataset.seat as SeatAction['action'];
      const request: SeatAction = { action, seat_id: 'seat-01' };
      if (action === 'review') {
        request.task_id = button.dataset.task; request.params_hash = button.dataset.hash;
        request.decision = button.dataset.decision as '通过' | '拒绝'; request.reason = this.reasons.get(request.task_id!);
        if (!request.reason) return;
      }
      if (action === 'message') { if (!this.reply.trim()) return; request.text = this.reply.trim(); }
      if (action === 'handback') { if (!this.terminal) return; request.terminal_state = this.terminal as SeatAction['terminal_state']; if (this.selectedTask) request.task_id = this.selectedTask; }
      this.submit(request);
    });
  }
  private reviewButtons(busy = false): void {
    this.node.querySelectorAll<HTMLButtonElement>('[data-seat="review"]').forEach(button => {
      const reason = this.reasons.get(button.dataset.task!);
      button.disabled = busy || !(button.dataset.decision === '通过' ? approveReasons : rejectReasons).includes(reason ?? '');
    });
  }
  render(view: RunView, busy: boolean): void {
    if (view.run_id !== this.runId) { this.runId = view.run_id; this.reasons.clear(); this.reply = ''; this.terminal = ''; this.selectedTask = ''; this.signature = ''; }
    const signature = JSON.stringify([view.run_id, view.taken_over, view.pending_reviews, view.tasks, view.goals, view.summary, view.recommended_reply]);
    if (signature !== this.signature) {
      this.signature = signature;
      if (!this.reply) this.reply = view.recommended_reply;
      const activeTasks = view.tasks.filter(task => !['已完成','已取消','阻断','已提交'].includes(task.state));
      if (this.selectedTask && !view.tasks.some(task => task.task_id === this.selectedTask)) this.selectedTask = '';
      const hasRegisteredGoals = view.events.some(event => {
        const output = event.payload.output;
        return event.type === 'tool_result' && event.payload.tool_name === 'register_goals' && output !== null && typeof output === 'object' && 'ok' in output && output.ok === true;
      });
      const summary = view.summary ? '<section class="handoff-summary"><h3>转人工摘要 <small>交接时刻快照</small></h3><dl>' + SUMMARY_HEADINGS.map((heading, index) => {
        const start = view.summary.indexOf(heading) + heading.length;
        const end = index === SUMMARY_HEADINGS.length - 1 ? view.summary.length : view.summary.indexOf(SUMMARY_HEADINGS[index + 1]);
        const content = view.summary.slice(start, end).trim();
        return '<div class="' + (index === 5 ? 'risk-field' : '') + '"><dt>' + heading.slice(1,-1) + '</dt><dd>' + (index === 3 ? '<details><summary>展开完整工具结果</summary><pre>' + escape(content) + '</pre></details>' : escape(content)) + '</dd></div>';
      }).join('') + '</dl></section>' : '<section class="seat-intro"><h3>需要时，再让人工介入</h3><p>仅审核：坐席给出决定，Agent 继续执行与回复。<br>完整接管：Agent 暂停，由坐席处理并交还。</p></section>';
      this.node.innerHTML = '<section class="collaboration ' + (view.taken_over ? 'takeover' : '') + '"><div><strong>' + (view.taken_over ? '完整接管' : '只审核 / Agent 自动处理') + '</strong><p>' + (view.taken_over ? '当前坐席 seat-01 · Agent 不主动回复、不执行' : '审批不改变会话归属；审核后 Agent 自动继续') + '</p></div>' + (!view.taken_over ? '<button data-seat="takeover" data-lock class="secondary">接管</button>' : '<span class="tag">人工处理中</span>') + '</section>' +
        view.pending_reviews.map(task => this.reviewCard(task, view)).join('') + summary +
        '<section class="work-section"><h3>本会话待处理问题 <span class="tag">' + view.goals.filter(goal => ['待处理','处理中'].includes(goal.status)).length + '</span></h3>' + (!hasRegisteredGoals ? '<p class="muted">尚未登记全部诉求，以对话为准</p>' : '') + (view.goals.length ? '<ul class="goal-list">' + view.goals.map(goal => '<li><div><strong>' + escape(actionLabel(goal.label)) + '</strong><small>' + escape(goal.order_id ?? '') + '</small></div><span>' + escape(goal.status) + '</span></li>').join('') + '</ul>' : '<p class="muted">用户提出诉求后，目标队列将在这里显示。</p>') + '</section>' +
        '<section class="work-section"><h3>Agent 推荐回复</h3><p class="muted">基于交接摘要；可编辑。仅完整接管后可发送。</p><label class="sr-only" for="seat-reply">坐席回复内容</label><textarea id="seat-reply" rows="3" placeholder="接管后可编辑并回复用户">' + escape(this.reply) + '</textarea><button class="secondary" data-seat="message" data-lock>发送坐席回复</button></section>' +
        (view.taken_over ? '<section class="work-section handback"><h3>结束人工处理</h3><p class="muted">只更新任务终态，不伪造工具执行或资金到账。</p><label>处理对象<select id="handback-task"><option value="">当前待处理任务</option>' + activeTasks.map(task => '<option value="' + escape(task.task_id) + '" ' + (this.selectedTask === task.task_id ? 'selected' : '') + '>' + escape(actionLabel(task.action)) + ' · ' + escape(task.params.order_id) + '</option>').join('') + '</select></label><label>选择终态<select id="terminal"><option value="">请选择实际处理结果</option>' + Object.entries(terminalLabels).map(([value,label]) => '<option value="' + value + '" ' + (this.terminal === value ? 'selected' : '') + '>' + label + '</option>').join('') + '</select></label><button data-seat="handback" data-lock>交还 Agent</button><p class="muted">交还后，Agent 先说明进度，再继续其他问题。</p></section>' : '') +
        (view.tasks.some(task => terminalLabels[task.state]) ? '<section class="work-section"><h3>任务结果</h3>' + view.tasks.filter(task => terminalLabels[task.state]).map(task => '<p class="task-outcome"><strong>' + escape(task.params.order_id ?? actionLabel(task.action)) + '</strong><span>' + escape(terminalLabels[task.state]) + '</span></p>').join('') + '</section>' : '');
    }
    this.node.querySelectorAll<HTMLButtonElement | HTMLTextAreaElement | HTMLSelectElement>('button, textarea, select').forEach(node => { node.disabled = busy; });
    const reply = this.node.querySelector<HTMLButtonElement>('[data-seat="message"]'); if (reply) reply.disabled = busy || !view.taken_over;
    const handback = this.node.querySelector<HTMLButtonElement>('[data-seat="handback"]'); if (handback) handback.disabled = busy || !this.terminal;
    this.reviewButtons(busy);
  }
  private reviewCard(task: Task, view: RunView): string {
    const reason = this.reasons.get(task.task_id) ?? '';
    const tools = view.events.filter(event => event.type === 'tool_result' && (event.task_id === task.task_id || event.goal_id === task.goal_id));
    const options = (reasons: string[]) => reasons.map(value => '<option ' + (value === reason ? 'selected' : '') + '>' + value + '</option>').join('');
    return '<section class="review-card"><div class="review-title"><h3>高风险操作审核</h3><span class="tag">R' + task.risk + ' / L' + task.capability + '</span></div><dl><dt>待执行动作</dt><dd>' + escape(actionLabel(task.action)) + ' · ' + escape(task.params.order_id) + (typeof task.params.amount === 'number' ? ' · <strong>¥' + task.params.amount.toLocaleString('zh-CN') + '</strong>' : '') + '</dd><dt>操作参数</dt><dd><pre>' + escape(businessParams(task.params)) + '</pre></dd><dt>命中规则</dt><dd class="rule-hit">' + escape(view.summary.split('【当前卡点】')[1]?.split('【风险提示】')[0]?.trim() || '需坐席核对后审核') + '</dd><dt>工具结果</dt><dd><details><summary>查看 ' + tools.length + ' 条已返回结果</summary>' + tools.map(event => '<pre>' + escape(eventText(event)) + '</pre>').join('') + '</details></dd></dl><label>审核原因 <small>通过、拒绝均必选</small><select data-reason="' + escape(task.task_id) + '"><option value="">请选择原因</option><optgroup label="通过原因">' + options(approveReasons) + '</optgroup><optgroup label="拒绝原因">' + options(rejectReasons) + '</optgroup></select></label><div class="actions"><button data-seat="review" data-task="' + escape(task.task_id) + '" data-hash="' + escape(task.params_hash) + '" data-decision="通过" data-lock>通过审核</button><button class="danger-button" data-seat="review" data-task="' + escape(task.task_id) + '" data-hash="' + escape(task.params_hash) + '" data-decision="拒绝" data-lock>拒绝</button></div><p class="muted">审批不等于业务完成，也不等于完整接管。</p></section>';
  }
}
