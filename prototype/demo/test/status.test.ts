import assert from 'node:assert/strict';
import test from 'node:test';
import type { DemoEvent, RunView, Task, TaskState } from '../shared/contracts.ts';
import { acceptPolled, busyLabel, chatSignature, queueLabel, queueStatus } from '../web/status.ts';

type Spec = { type: string; task_id?: string | null; actor?: DemoEvent['actor']; payload?: Record<string, unknown> };

function events(runId: string, specs: Spec[]): DemoEvent[] {
  return specs.map((spec, i) => ({ run_id: runId, conversation_id: runId, seq: i + 1, ts: new Date(Date.UTC(2026, 10, 14, 0, 0, i)).toISOString(), actor: spec.actor ?? 'system', type: spec.type, goal_id: spec.task_id ? 'G-' + spec.task_id : null, task_id: spec.task_id ?? null, tool_call_id: null, payload: spec.payload ?? {} }));
}
function task(task_id: string, state: TaskState): Task {
  return { task_id, goal_id: 'G-' + task_id, action: 'refund', tool: 'T06', params: { order_id: 'SO-A' }, params_hash: 'h-' + task_id, risk: 3, capability: 3, state, required_review: true };
}
function view(specs: Spec[], extra: Partial<RunView> = {}, runId = 'run-1'): RunView {
  return { run_id: runId, config: { phase: 4, threshold: 500, identity: 'U1', faults: [] }, taken_over: false, busy: false, goals: [], tasks: [], events: events(runId, specs), pending_reviews: [], summary: '', recommended_reply: '', model: '', error: null, ...extra };
}
const label = (v: RunView) => queueLabel(queueStatus(v));
const enter = (queue: string, position: number, eta: number, task_id: string | null = null): Spec => ({ type: 'queue_enter', task_id, payload: { queue, reason: 'r', position, eta_minutes: eta } });
const takeover: Spec = { type: 'takeover', actor: 'agent_seat', payload: { seat_id: 'S1' } };
const handback: Spec = { type: 'handback', actor: 'agent_seat', payload: { seat_id: 'S1', terminal_state: '已提交' } };
const decision = (task_id: string, value: '通过' | '拒绝'): Spec => ({ type: 'review_decision', task_id, actor: 'agent_seat', payload: { task_id, decision: value } });
const state = (task_id: string, value: TaskState): Spec => ({ type: 'task_state', task_id, payload: { task_id, state: value } });

for (const queue of ['普通', 'R5 专岗']) {
  test(queue + ' queue: enter → takeover → handback', () => {
    const tid = queue === 'R5 专岗' ? 'T-R5' : null;
    const tasks = tid ? [task(tid, '已提交')] : [];
    const entered = [enter(queue, 3, 5, tid)];
    assert.equal(label(view(entered, { tasks })), '排队中 · 前面 3 位 · 预计约 5 分钟');
    assert.equal(label(view([...entered, takeover], { tasks, taken_over: true })), '人工已接入');
    assert.equal(label(view([...entered, takeover, handback], { tasks })), null);
    // takeover consumes the wait even after the run reports taken_over false again.
    assert.equal(label(view([...entered, takeover], { tasks })), null);
  });
}

test('review queue: approve and reject both clear the wait', () => {
  const entered = [enter('审核', 1, 2, 'T1')];
  assert.equal(label(view(entered, { tasks: [task('T1', '待审核')] })), '排队中 · 前面 1 位 · 预计约 2 分钟');
  assert.equal(label(view([...entered, decision('T1', '通过')], { tasks: [task('T1', '已提交')] })), null);
  assert.equal(label(view([...entered, decision('T1', '拒绝')], { tasks: [task('T1', '阻断')] })), null);
});

for (const terminal of ['已完成', '阻断', '已取消'] as const) {
  test('review queue cleared when task reaches ' + terminal, () => {
    const specs = [enter('审核', 2, 10, 'T1'), state('T1', terminal)];
    // Even with a stale task list, the task_state event alone clears the wait.
    assert.equal(label(view(specs, { tasks: [task('T1', '待审核')] })), null);
    // The current task list also cross-checks terminal states without an event.
    assert.equal(label(view([enter('审核', 2, 10, 'T1')], { tasks: [task('T1', terminal)] })), null);
  });
}

test('review queue is not cleared by 已提交 nor shown for a vanished task', () => {
  assert.equal(label(view([enter('审核', 2, 10, 'T1'), state('T1', '已提交')], { tasks: [task('T1', '已提交')] })), '排队中 · 前面 2 位 · 预计约 10 分钟');
  assert.equal(label(view([enter('审核', 2, 10, 'T1')], { tasks: [] })), null);
});

test('another task\'s review decision does not clear this task\'s wait', () => {
  const tasks = [task('T1', '待审核'), task('T2', '已提交')];
  assert.equal(label(view([enter('审核', 4, 8, 'T1'), decision('T2', '通过'), state('T2', '已完成')], { tasks })), '排队中 · 前面 4 位 · 预计约 8 分钟');
});

test('a fresh review entry after an old decision stays visible', () => {
  const specs = [enter('审核', 1, 2, 'T1'), decision('T1', '拒绝'), enter('审核', 0, 0, 'T1')];
  assert.equal(label(view(specs, { tasks: [task('T1', '待审核')] })), '排队中 · 前面 0 位 · 预计约 0 分钟');
  // Same for session queues: an old takeover/handback cannot clear a later entry.
  assert.equal(label(view([enter('普通', 3, 5), takeover, handback, enter('普通', 6, 12)])), '排队中 · 前面 6 位 · 预计约 12 分钟');
});

test('with several active waits, the most recent entry is shown and earlier ones remain', () => {
  const tasks = [task('T1', '待审核'), task('T2', '待审核')];
  const base = [enter('审核', 1, 2, 'T1'), enter('普通', 3, 5), enter('审核', 7, 9, 'T2')];
  assert.equal(label(view(base, { tasks })), '排队中 · 前面 7 位 · 预计约 9 分钟');
  assert.equal(label(view([...base, decision('T2', '通过')], { tasks })), '排队中 · 前面 3 位 · 预计约 5 分钟');
  assert.equal(label(view([...base, decision('T2', '通过'), takeover, handback], { tasks })), '排队中 · 前面 1 位 · 预计约 2 分钟');
});

test('events are replayed by seq, not array order', () => {
  const v = view([enter('普通', 3, 5), takeover, enter('普通', 2, 4)]);
  v.events.reverse();
  assert.equal(label(v), '排队中 · 前面 2 位 · 预计约 4 分钟');
});

test('an older polled snapshot does not overwrite a newer queue', () => {
  const newer = view([{ type: 'user_message', actor: 'user', payload: { text: '转人工' } }, enter('普通', 3, 5)]);
  const older = view([{ type: 'user_message', actor: 'user', payload: { text: '转人工' } }]);
  assert.equal(acceptPolled(newer, older, 'run-1'), false);
  assert.equal(acceptPolled(older, newer, 'run-1'), true);
  assert.equal(acceptPolled(newer, newer, 'run-1'), true);
  // A poll answer for a previous run is ignored after switching runs.
  assert.equal(acceptPolled(view([], {}, 'run-2'), newer, 'run-1'), false);
});

test('a new run carries nothing from the previous run', () => {
  const first = view([enter('普通', 3, 5)], {}, 'run-1');
  assert.ok(label(first));
  assert.equal(label(view([], {}, 'run-2')), null);
});

test('legacy events without numbers degrade without filling 0', () => {
  const legacy: Spec = { type: 'queue_enter', payload: { queue: '普通', reason: '用户请求转人工' } };
  assert.equal(label(view([legacy])), '排队中 · 暂无预计时间');
  assert.equal(label(view([{ type: 'queue_enter', payload: { queue: '普通', reason: 'r', position: '3', eta_minutes: 5 } }])), '排队中 · 暂无预计时间');
  assert.equal(label(view([{ type: 'queue_enter', task_id: 'T1', payload: { queue: '审核', reason: 'r', position: 2 } }], { tasks: [task('T1', '待审核')] })), '排队中 · 暂无预计时间');
});

test('busy hint shows while working or busy, and clears afterwards', () => {
  const idle = view([]);
  assert.equal(busyLabel(true, idle), '正在查询，请稍候');
  assert.equal(busyLabel(false, { ...idle, busy: true }), '正在查询，请稍候');
  assert.equal(busyLabel(false, idle), null);
  assert.equal(busyLabel(true, undefined), '正在查询，请稍候');
  assert.notEqual(busyLabel(true, { ...idle, taken_over: true }), '正在查询，请稍候');
});

test('render signature changes when only queue-related events change', () => {
  const base = [{ type: 'user_message', actor: 'user', payload: { text: '转人工' } } as Spec];
  const before = chatSignature(view(base), false);
  for (const extra of [enter('普通', 3, 5), takeover, handback, decision('T1', '通过'), state('T1', '已完成')]) {
    assert.notEqual(chatSignature(view([...base, extra]), false), before, extra.type);
  }
});
