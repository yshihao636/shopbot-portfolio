// 回合工具给演员看的内容：只取用户在聊天界面上能看到的部分（依据 demo/web/chat.ts 的渲染规则）。
// 不含工具结果、任务状态、事件、内部摘要与参数哈希。
import type { RunView } from '../demo/shared/contracts.ts';
import { actionLabel, businessParams } from '../demo/shared/presentation.ts';

export type Card = { card: string; task_id: string; params_hash: string; order_id: string; action: string; amount: number | null; params: string };

export function visibleCards(view: RunView): Card[] {
  const requests = view.events.filter(event => event.type === 'confirm_request');
  const shown = view.tasks.filter(task => task.state === '待确认'
    && requests.some(event => event.task_id === task.task_id && event.payload.params_hash === task.params_hash));
  let length = 6;
  while (length < 36 && new Set(shown.map(task => task.task_id.slice(0, length))).size !== shown.length) length++;
  return shown.map(task => ({
    card: task.task_id.slice(0, length), task_id: task.task_id, params_hash: task.params_hash,
    order_id: String(task.params.order_id ?? ''), action: actionLabel(task.action),
    amount: typeof task.params.amount === 'number' ? task.params.amount : null, params: businessParams(task.params),
  }));
}

export function lastSeq(view: RunView): number {
  return view.events.at(-1)?.seq ?? 0;
}

export function renderVisible(view: RunView, afterSeq: number): string {
  const lines: string[] = [];
  const replies = view.events.filter(event => event.seq > afterSeq && event.type === 'agent_message'
    && (event.actor === 'agent' || event.actor === 'agent_seat'));
  if (replies.length === 0) lines.push('（客服没有新回复）');
  for (const reply of replies) lines.push(`${reply.actor === 'agent_seat' ? '人工坐席' : '客服'}：${String(reply.payload.text)}`);
  const cards = visibleCards(view);
  if (cards.length) {
    lines.push('', '界面上的确认卡片：');
    for (const card of cards) {
      lines.push(`- 卡片 ${card.card}：${card.order_id} · ${card.action}${card.amount === null ? '' : ` · ¥${card.amount.toLocaleString('zh-CN')}`}`);
      if (card.params) lines.push(`  参数：${card.params.replace(/\n/g, '；')}`);
    }
  }
  return lines.join('\n');
}
