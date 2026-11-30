import type { DemoEvent, RunView } from '../shared/contracts.ts';

// Pure derivations for the chat status bar (interface-S6-fix1 §2.3, §2.4, §5.2). No DOM access.

export type QueueStatus =
  | { kind: 'taken_over' }
  | { kind: 'queued'; queue: string; seq: number; position: number | null; eta_minutes: number | null };

const REVIEW_EXIT_STATES = new Set(['已完成', '阻断', '已取消']);
export const STATUS_EVENT_TYPES = ['queue_enter', 'takeover', 'handback', 'review_decision', 'task_state'] as const;
const CHAT_EVENT_TYPES = ['user_message', 'agent_message', 'confirm_request', 'user_cancel', 'user_confirm', ...STATUS_EVENT_TYPES];

type Waiting = Extract<QueueStatus, { kind: 'queued' }>;

function waiting(event: DemoEvent): Waiting {
  const { position, eta_minutes } = event.payload;
  const validPosition = typeof position === 'number' && Number.isSafeInteger(position) && position >= 0;
  const validEta = typeof eta_minutes === 'number' && Number.isFinite(eta_minutes) && eta_minutes >= 0;
  // Legacy events lack the numbers; never fill in 0. Both numbers are needed for the full label.
  const complete = validPosition && validEta;
  return { kind: 'queued', queue: String(event.payload.queue), seq: event.seq, position: complete ? position : null, eta_minutes: complete ? eta_minutes : null };
}

export function queueStatus(view: Pick<RunView, 'events' | 'tasks' | 'taken_over'>): QueueStatus | null {
  if (view.taken_over) return { kind: 'taken_over' };
  let session: Waiting | null = null;
  const reviews = new Map<string, Waiting>();
  for (const event of [...view.events].sort((a, b) => a.seq - b.seq)) {
    if (event.type === 'queue_enter') {
      const queue = event.payload.queue;
      if (queue === '普通' || queue === 'R5 专岗') session = waiting(event);
      else if (queue === '审核' && event.task_id) reviews.set(event.task_id, waiting(event));
    } else if (event.type === 'takeover' || event.type === 'handback') {
      session = null;
    } else if (event.type === 'review_decision' && event.task_id) {
      reviews.delete(event.task_id);
    } else if (event.type === 'task_state' && event.task_id && REVIEW_EXIT_STATES.has(String(event.payload.state))) {
      reviews.delete(event.task_id);
    }
  }
  const states = new Map(view.tasks.map(task => [task.task_id, task.state] as const));
  for (const [taskId] of reviews) {
    const state = states.get(taskId);
    if (state === undefined || REVIEW_EXIT_STATES.has(state)) reviews.delete(taskId);
  }
  const candidates = [...(session ? [session] : []), ...reviews.values()];
  return candidates.reduce<Waiting | null>((latest, item) => (!latest || item.seq > latest.seq ? item : latest), null);
}

export function queueLabel(status: QueueStatus | null): string | null {
  if (!status) return null;
  if (status.kind === 'taken_over') return '人工已接入';
  if (status.position === null || status.eta_minutes === null) return '排队中 · 暂无预计时间';
  return '排队中 · 前面 ' + status.position + ' 位 · 预计约 ' + status.eta_minutes + ' 分钟';
}

export function busyLabel(working: boolean, view: Pick<RunView, 'busy' | 'taken_over'> | undefined): string | null {
  if (!(working || view?.busy)) return null;
  return view?.taken_over ? '坐席操作处理中…' : '正在查询，请稍候';
}

export function chatSignature(view: RunView, busy: boolean): string {
  return JSON.stringify([view.run_id, view.events.filter(event => CHAT_EVENT_TYPES.includes(event.type)), view.tasks, busy, view.taken_over]);
}

// Polling keeps the same run's monotonic event prefix: an older snapshot never replaces a newer one.
export function acceptPolled(current: RunView | undefined, next: RunView, requestedRunId: string): boolean {
  if (!current || current.run_id !== requestedRunId || next.run_id !== requestedRunId) return false;
  return (next.events.at(-1)?.seq ?? 0) >= (current.events.at(-1)?.seq ?? 0);
}
