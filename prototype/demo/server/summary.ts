import type { DemoEvent, Goal, Task } from '../shared/contracts.ts';
import { row } from './matrix.ts';

const money = (value: unknown) => typeof value === 'number' ? `¥${value.toLocaleString('en-US')}` : '';
const terminal: Record<string, true> = { 已提交: true, 已完成: true, 已取消: true, 阻断: true };
const toolLabels: Record<string, string> = { T01: '查询商品', T02: '查询库存', T03: '查询价格', T04: '查询配送', T05: '查询订单', T06: '查询支付', T07: '查询物流', T08: '校验售后规则', T09: '查询售后', T10: '风控校验', T11: '查询优惠券', T12: '查询会员', T13: '查询发票', T14: '工单处理', T15: '身份验证', T16: '情绪识别', T17: '转人工', T18: '查询业务规则', register_goals: '登记会话诉求' };

function resultText(event: DemoEvent): string {
  const output = event.payload.output;
  if (!output || typeof output !== 'object' || !('ok' in output) || output.ok !== true) return '';
  const details: string[] = [];
  if ('data' in output && output.data && typeof output.data === 'object') {
    const data = output.data;
    if ('order_id' in data && typeof data.order_id === 'string') details.push(data.order_id);
    if ('product' in data && typeof data.product === 'string') details.push(data.product);
    if ('status' in data && typeof data.status === 'string') details.push(data.status);
    if ('amount' in data && typeof data.amount === 'number') details.push(`核算金额 ${money(data.amount)}`);
    if ('refundable_amount' in data && typeof data.refundable_amount === 'number' && !('amount' in data)) details.push(`可退金额 ${money(data.refundable_amount)}`);
    if ('allowed' in data && typeof data.allowed === 'boolean') details.push(data.allowed ? '符合业务条件' : '不符合业务条件');
    if (event.payload.tool_name === 'T10') details.push('已完成核查');
  }
  return `${toolLabels[String(event.payload.tool_name)] ?? '业务工具'}：${details.join('，') || '查询或处理成功'}`;
}

export function handoffSummary(events: DemoEvent[], tasks: Task[], goals: Goal[], reason: string, threshold: number, verified: boolean, currentTask?: Task | null): string {
  const current = currentTask === undefined ? tasks.find(task => !terminal[task.state]) : currentTask;
  const successful = [...new Set(events.filter(event => event.type === 'tool_result').map(resultText).filter(Boolean))];
  const checks = [...new Set(events.filter(event => event.type === 'check_result' && event.payload.result === true && ['身份', '归属', '状态', '规则', '风控', '阶段'].includes(String(event.payload.check))).map(event => `${event.payload.check}校验通过`))];
  const completed = tasks.filter(task => task.result).map(task => `${row(task.action).action}：${task.state}`);
  const orders = [...new Set([...goals.map(goal => goal.order_id), ...tasks.map(task => task.params.order_id)].filter(value => typeof value === 'string'))];
  const messages = events.filter(event => event.type === 'user_message').map(event => String(event.payload.text));
  const registered = goals.map(goal => `${goal.label}${goal.order_id ? `（${goal.order_id}）` : ''}：${goal.status}`).join('；');
  let blocker = '需要人工核对当前业务限制';
  if (reason === '完整接管') blocker = current ? `坐席完整接管；${row(current.action).action}当前${current.state}` : '坐席完整接管；请核对剩余诉求';
  else if (reason.includes('refund_amount_gt_threshold') && current) blocker = `退款 ${money(current.params.amount)} 超过自动退款阈值 ${money(threshold)}，需坐席审核`;
  else if (current?.risk === 5) blocker = '受限动作仅由专岗处理，Agent 不执行';
  else if (current?.state === '待审核') blocker = `${row(current.action).action}需坐席审核`;
  const next = reason === '完整接管'
    ? `核对${current ? `订单 ${current.params.order_id ?? ''} 的${row(current.action).action}` : '待处理问题'}；按实际处理结果选择终态并交还 Agent，继续${goals.filter(goal => goal.goal_id !== current?.goal_id && goal.status === '待处理').map(goal => goal.label).join('、') || '剩余诉求'}。`
    : current?.state === '待审核' ? `核对订单 ${current.params.order_id ?? ''} 的${row(current.action).action}${money(current.params.amount) ? ` ${money(current.params.amount)}` : ''}，选择原因后通过或拒绝审核；通过后由 Agent 继续执行。` : '核对订单和已完成步骤；明确处理结果后再回复用户。';
  const risks = tasks.map(task => `R${task.risk} ${task.risk === 4 && ['execute_refund', 'price_protect_payout'].includes(task.action) ? '资金动作' : task.risk === 5 ? '专岗受限动作' : '业务动作'}：${row(task.action).action}${task.required_review ? '；需审核' : ''}`);
  return `【用户问题】\n${registered || messages.join('；') || '尚待澄清'}\n【用户身份与订单】\n${verified ? '身份已验证' : '身份待验证'}；订单 ${orders.join('、') || '未指定'}\n【已完成步骤】\n${[...successful.map(text => text.split('：')[0] + '成功'), ...checks, ...completed].join('；') || '尚无成功步骤'}\n【工具结果】\n${successful.join('\n') || '尚无成功工具结果'}\n【当前卡点】\n${blocker}\n【风险提示】\n${risks.join('；') || '尚无写任务，需核对诉求后再处理'}\n【建议下一步】\n${next}`;
}
