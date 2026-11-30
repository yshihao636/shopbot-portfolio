import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DemoEvent, RunView, Task } from '../demo/shared/contracts.ts';
import { renderVisible, visibleCards } from './visible.ts';

let seq = 0;
const event = (type: string, actor: DemoEvent['actor'], payload: Record<string, unknown>, taskId: string | null = null): DemoEvent =>
  ({ run_id: 'r', conversation_id: 'c', seq: ++seq, ts: '', actor, type, goal_id: null, task_id: taskId, tool_call_id: null, payload });
const task = (id: string, state: Task['state'], params: Record<string, unknown>, hash = 'h1'): Task =>
  ({ task_id: id, goal_id: 'g', action: 'execute_refund', tool: 'T06', params, params_hash: hash, risk: 3, capability: 1, state, required_review: false });
const view = (events: DemoEvent[], tasks: Task[]): RunView =>
  ({ run_id: 'r', config: { phase: 4, threshold: 500, identity: 'U1', faults: [] }, taken_over: false, busy: false, goals: [], tasks, events,
    pending_reviews: [], summary: 'INTERNAL SUMMARY', recommended_reply: '', model: 'qwen', error: null });

test('只输出 Agent 与坐席的新消息和待确认卡片，不输出工具结果、任务状态与内部摘要', () => {
  seq = 0;
  const events = [
    event('user_message', 'user', { text: '帮我退帆布包' }),
    event('tool_request', 'agent', { tool: 'T06', input: { order_id: 'SO-E' } }),
    event('tool_result', 'system', { output: { secret_field: '13600002222' } }, 'abcdef12'),
    event('task_state', 'system', { state: '待确认' }, 'abcdef12'),
    event('confirm_request', 'system', { task_id: 'abcdef12', params_hash: 'h1' }, 'abcdef12'),
    event('agent_message', 'agent', { text: '请确认：SO-E 退款 ¥500' }),
  ];
  const text = renderVisible(view(events, [task('abcdef12', '待确认', { order_id: 'SO-E', amount: 500, operation: 'refund' })]), 1);
  assert.match(text, /请确认：SO-E 退款 ¥500/);
  assert.match(text, /卡片 abcdef/);
  assert.match(text, /SO-E/);
  assert.match(text, /¥500/);
  for (const hidden of ['13600002222', 'T06', 'task_state', 'INTERNAL SUMMARY', '帮我退帆布包', 'h1']) assert.ok(!text.includes(hidden), hidden);
});

test('没有 confirm_request 的待确认任务不显示为卡片；已结束的任务不显示', () => {
  seq = 0;
  const events = [event('agent_message', 'agent', { text: '好的' })];
  const cards = visibleCards(view(events, [task('aaaaaa11', '待确认', { order_id: 'SO-E' }), task('bbbbbb22', '已提交', { order_id: 'SO-A' })]));
  assert.deepEqual(cards, []);
});

test('卡片编号冲突时加长前缀', () => {
  seq = 0;
  const events = [
    event('confirm_request', 'system', { task_id: 'abcdef11', params_hash: 'h1' }, 'abcdef11'),
    event('confirm_request', 'system', { task_id: 'abcdef22', params_hash: 'h1' }, 'abcdef22'),
  ];
  const cards = visibleCards(view(events, [task('abcdef11', '待确认', { order_id: 'SO-E' }), task('abcdef22', '待确认', { order_id: 'SO-A' })]));
  assert.deepEqual(cards.map(card => card.card), ['abcdef1', 'abcdef2']);
});

test('坐席消息标为人工坐席；没有新消息时如实说明', () => {
  seq = 0;
  const events = [event('agent_message', 'agent_seat', { text: '我是人工' })];
  assert.match(renderVisible(view(events, []), 0), /人工坐席：我是人工/);
  assert.match(renderVisible(view(events, []), 1), /（客服没有新回复）/);
});
