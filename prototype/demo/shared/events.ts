import type { Actor, DemoEvent, Params } from './contracts.ts';

export const EVENT_TYPES = [
  'user_message', 'agent_message', 'chain_panel', 'tool_request', 'tool_result',
  'check_result', 'confirm_request', 'user_confirm', 'user_cancel',
  'review_request', 'review_decision', 'takeover', 'handback', 'queue_enter',
  'side_effect', 'task_state', 'handoff_summary', 'model_error', 'proposal_superseded', 'consent_unbound', 'consent_text_ignored', 'tool_retry', 'phantom_card_blocked', 'address_bound'
] as const;
export type EventType = typeof EVENT_TYPES[number];
export type EventPayload = Params;
export type EventInput = {
  actor: Actor;
  type: EventType;
  goal_id?: string | null;
  task_id?: string | null;
  tool_call_id?: string | null;
  payload: EventPayload;
};
export type EventWriter = (event: EventInput) => DemoEvent;

/** Removes payload.raw_text only; no other redaction or change. Never mutates its input. */
export function publicEvents(events: readonly DemoEvent[]): DemoEvent[] {
  return events.map(event => {
    if (!Object.hasOwn(event.payload, 'raw_text')) return event;
    const { raw_text, ...payload } = event.payload;
    return { ...event, payload };
  });
}

export const SUMMARY_HEADINGS = [
  '【用户问题】', '【用户身份与订单】', '【已完成步骤】', '【工具结果】',
  '【当前卡点】', '【风险提示】', '【建议下一步】',
] as const;

export function requiredFields(type: EventType): string[] {
  switch (type) {
    case 'user_message': case 'agent_message': case 'chain_panel': return ['text'];
    case 'tool_request': case 'tool_result': return ['tool_name', 'input'];
    case 'check_result': return ['check', 'result', 'rule_id'];
    case 'confirm_request': case 'user_confirm': case 'user_cancel': return ['task_id', 'action', 'params_hash'];
    case 'proposal_superseded': return ['task_id', 'action', 'superseded_by'];
    case 'consent_unbound': case 'phantom_card_blocked': return ['reason'];
    case 'consent_text_ignored': return ['category', 'pending_task_ids'];
    case 'tool_retry': return ['tool', 'attempt', 'error_code'];
    case 'address_bound': return ['rule'];
    case 'review_request': case 'review_decision': return ['task_id', 'action', 'params_hash', 'decision', 'reason', 'seat_id'];
    case 'takeover': return ['seat_id'];
    case 'handback': return ['seat_id', 'terminal_state'];
    case 'queue_enter': return ['queue', 'reason', 'position', 'eta_minutes'];
    case 'side_effect': return ['action', 'target', 'params', 'actor', 'success', 'params_hash'];
    case 'task_state': return ['task_id', 'state'];
    case 'handoff_summary': return ['summary', 'handoff_at', '引用seq'];
    case 'model_error': return ['error_class', 'elapsed_ms', 'retry_seq'];
  }
}
