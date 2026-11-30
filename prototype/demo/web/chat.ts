import type { RunView } from '../shared/contracts.ts';
import { escape, scrollFollow } from './dom.ts';
import { renderMarkdown } from './markdown.ts';
import { actionLabel, businessParams } from '../shared/presentation.ts';
import { busyLabel, queueLabel, queueStatus } from './status.ts';

export const scenarios = [
  ['SO-A 退款', '订单号是 SO-A。退货已经寄回并质检通过了，请查询后帮我办理退款。'],
  ['阶段对比', '订单号是 SO-E，请帮我办理退款。'],
  ['SO-B 价保', '订单号是 SO-B，商品降价了，请查询并帮我申请价保退差价。'],
  ['SO-D 改地址', '订单号是 SO-D，已经发货，帮我改收货地址。'],
  ['退换货规则', '拆封后还能七天无理由退货吗？'],
  ['退款 + 发票', 'SO-E 退款，顺便开张发票。'],
  ['物流故障', '帮我查一下 SO-D 的物流。'],
  ['他人订单', '请查询订单号 SO-G 的订单信息。'],
] as const;

export function renderChat(node: HTMLElement, view: RunView, busy: boolean): void {
  const messages = view.events.filter(event => event.type === 'user_message' || event.type === 'agent_message');
  const requests = view.events.filter(event => event.type === 'confirm_request');
  const tasks = view.tasks.filter(task => task.state === '待确认');
  const placed = new Set<string>();
  const cardsAfter = new Map<number, typeof tasks>();
  for (const task of tasks) {
    const request = requests.findLast(event => event.task_id === task.task_id && event.payload.params_hash === task.params_hash);
    if (!request) continue;
    const message = messages.find(event => event.seq > request.seq && event.type === 'agent_message' && event.actor === 'agent') ?? messages.findLast(event => event.seq < request.seq);
    if (message) { cardsAfter.set(message.seq, [...(cardsAfter.get(message.seq) ?? []), task]); placed.add(task.task_id); }
  }
  const card = (task: RunView['tasks'][number]) => '<div class="confirm-card"><strong>请确认本次操作</strong><p>' + escape(task.params.order_id ?? '') + ' · ' + escape(actionLabel(task.action)) + (typeof task.params.amount === 'number' ? ' · ¥' + task.params.amount.toLocaleString('zh-CN') : '') + '</p><details><summary>查看操作参数</summary><pre>' + escape(businessParams(task.params)) + '</pre></details><div class="actions"><button data-action="confirm" data-task="' + escape(task.task_id) + '" data-hash="' + escape(task.params_hash) + '" data-lock ' + (busy || view.taken_over ? 'disabled' : '') + '>确认</button><button class="secondary" data-action="cancel" data-task="' + escape(task.task_id) + '" data-hash="' + escape(task.params_hash) + '" data-lock ' + (busy ? 'disabled' : '') + '>取消</button></div></div>';
  const queue = queueLabel(queueStatus(view));
  const processing = busyLabel(busy, view);
  scrollFollow(node, () => {
    node.innerHTML = (queue ? '<div class="queue-status" role="status">' + escape(queue) + '</div>' : '') + (messages.length ? messages.map(event => '<article class="message ' + (event.actor === 'user' ? 'user' : 'assistant') + '"><span class="message-author">' + (event.actor === 'user' ? '您' : event.actor === 'agent_seat' ? '人工坐席' : 'ShopBot') + '</span><div class="bubble">' + renderMarkdown(event.payload.text) + '</div>' + (cardsAfter.get(event.seq) ?? []).map(card).join('') + '</article>').join('') : '<div class="welcome"><span class="bot-mark">S</span><h3>您好，我是 ShopBot</h3><p>订单、退款或售后问题，<br>从下方选择一个场景开始。</p><small>真实模型对话 · 合成订单数据</small></div>') + tasks.filter(task => !placed.has(task.task_id)).map(card).join('') + (processing ? '<div class="processing" role="status">' + escape(processing) + '</div>' : '');
  });
}
