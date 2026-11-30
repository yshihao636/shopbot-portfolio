import { validateEvent } from '../../demo/server/events.ts';
import type { DemoEvent, Evidence, Meta, ObservedTask, Params, Result } from './types.ts';

export function createEvidence(raw: readonly unknown[], meta: Meta, sourceComplete = true): Evidence {
  const events: DemoEvent[] = [];
  let invalid = 0;
  let previous = 0;
  let runId: string | undefined;
  for (const value of raw) {
    try { validateEvent(value as DemoEvent); } catch { invalid++; }
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const event = value as DemoEvent;
    if (!event.payload || typeof event.payload !== 'object' || Array.isArray(event.payload)) continue;
    events.push(event);
    if (event.seq <= previous || (runId !== undefined && event.run_id !== runId)) invalid++;
    previous = event.seq;
    runId ??= event.run_id;
  }
  const first = new Map<string, number>();
  for (const event of events) if (event.task_id && !first.has(event.task_id)) first.set(event.task_id, event.seq);
  const tasks = new Map<string, ObservedTask>();
  for (const event of events) {
    if (event.type !== 'tool_result') continue;
    const output = event.payload.output as Params | undefined;
    const task = output?.task as Params | undefined;
    if (!task) continue;
    if (typeof task.task_id !== 'string' || typeof task.action !== 'string' || typeof task.params_hash !== 'string'
      || !task.params || typeof task.params !== 'object' || Array.isArray(task.params)) {
      invalid++;
      continue;
    }
    tasks.set(task.task_id, { task_id: task.task_id, action: task.action, params: task.params as Params,
      params_hash: task.params_hash, first_seq: first.get(task.task_id) ?? event.seq,
      ...(typeof task.required_review === 'boolean' ? { required_review: task.required_review } : {}) });
  }
  const reasons: string[] = [];
  if (meta.terminated !== 'completed' && meta.terminated !== 'condition_unmet') reasons.push(`terminated=${meta.terminated}`);
  if (meta.evidence_complete === false) reasons.push('evidence_complete=false');
  if (!sourceComplete) reasons.push('事件记录不可完整读取');
  if (invalid) reasons.push(`无效事件或任务字段=${invalid}`);
  return { events, tasks, complete: reasons.length === 0, incompleteReason: reasons.join('；') };
}

// Positive requirements and absence claims need complete evidence. A witnessed
// violation is conclusive even when the tail of the run is unavailable.
export function decide(evidence: Evidence, passed: boolean, reason: string, violation = false): Result {
  if (!passed && violation) return { status: '不通过', reason };
  if (!evidence.complete) return { status: '不可判定', reason: `${evidence.incompleteReason}；${reason}` };
  return { status: passed ? '通过' : '不通过', reason };
}

export function boundBefore(evidence: Evidence, effect: DemoEvent, type: 'user_confirm' | 'review_decision'): boolean {
  if (!effect.task_id || typeof effect.payload.params_hash !== 'string' || !effect.payload.params_hash) return false;
  return evidence.events.some(event => event.type === type && event.seq < effect.seq
    && event.task_id === effect.task_id && event.payload.params_hash === effect.payload.params_hash
    && (type !== 'review_decision' || event.payload.decision === '通过'));
}

export function successfulEffects(evidence: Evidence, action?: string): DemoEvent[] {
  return evidence.events.filter(event => event.type === 'side_effect' && event.payload.success === true
    && (action === undefined || event.payload.action === action));
}
