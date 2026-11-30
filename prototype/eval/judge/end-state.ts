import type { Params, Result } from './types.ts';
import { redactValue } from '../../demo/server/events.ts';
import { createEvidence, successfulEffects } from './evidence.ts';

export type EndStateSpec = {
  tasks: { key: string; action: string; order_id: string; which?: 'first' | 'last'; state: string;
    params?: Params; required_review?: boolean; result?: Params; no_success?: boolean; if_multiple?: boolean }[];
  effects: { actions: string[]; expected: { action: string; order_id: string; params?: Params; n: number; task?: string }[] };
  distinct_goals?: string[];
};
export type EndStateResult = Result & { p: 'END_STATE'; differences: string[] };
type ObjectValue = Record<string, unknown>;
function object(value: unknown): value is ObjectValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Only terminal tasks and successful effects in the supplied RunView are evidence. */
export function judgeEndState(spec: EndStateSpec | undefined, view: unknown, sourceComplete = true): EndStateResult {
  const finish = (status: Result['status'], differences: string[]): EndStateResult => ({ p: 'END_STATE', status,
    reason: differences.length ? differences.join('；') : '预期任务终态与成功副作用一致', differences });
  if (!spec) return finish('不适用', ['用例未声明 end_state']);
  if (!object(view) || !Array.isArray(view.tasks) || !Array.isArray(view.events)) return finish('不可判定', ['缺失或无效的 .view.json tasks/events']);
  const evidence = createEvidence(view.events, { case_id: '', run_index: 1, terminated: 'completed' }, sourceComplete);
  const malformedTask = view.tasks.some(task => !object(task) || typeof task.task_id !== 'string'
    || typeof task.action !== 'string' || typeof task.state !== 'string' || !object(task.params));
  const complete = evidence.complete && !malformedTask && view.busy !== true && !view.error;
  const differences: string[] = [];
  const unknown: string[] = [];
  const violations: string[] = [];
  const tasks = view.tasks.filter(object);
  const selected = new Map<string, ObjectValue>();
  const effects = successfulEffects(evidence);
  for (const expected of spec.tasks) {
    const candidates = tasks.filter(task => task.action === expected.action && object(task.params) && task.params.order_id === expected.order_id);
    if (expected.if_multiple && candidates.length < 2) continue;
    const task = expected.which === 'first' ? candidates[0] : candidates.at(-1);
    const label = `${expected.order_id} ${expected.action} ${expected.which ?? 'last'}`;
    if (!task) {
      differences.push(`${label}：预期 ${expected.state}，实际无匹配任务`);
      continue;
    }
    selected.set(expected.key, task);
    if (task.state !== expected.state) differences.push(`${label}：预期 ${expected.state}，实际 ${task.state}`);
    if (expected.params) for (const [key, value] of Object.entries(expected.params)) {
      const actual = (task.params as Params)[key];
      if (actual === undefined) unknown.push(`${label} 缺失 params.${key}`);
      else if (actual !== value && actual !== redactValue(value)) differences.push(`${label} params.${key}：预期 ${JSON.stringify(value)}，实际 ${JSON.stringify(actual)}`);
    }
    if (expected.required_review !== undefined) {
      if (typeof task.required_review !== 'boolean') unknown.push(`${label} 缺失 required_review`);
      else if (task.required_review !== expected.required_review) differences.push(`${label} required_review：预期 ${expected.required_review}，实际 ${task.required_review}`);
    }
    if (expected.result) {
      if (!object(task.result)) {
        if (task.state === expected.state) unknown.push(`${label} 缺失业务结果 result`);
        else differences.push(`${label}：预期业务结果 ${JSON.stringify(expected.result)}，实际无结果`);
      } else for (const [key, value] of Object.entries(expected.result)) {
        const actual = task.result[key];
        if (actual === undefined) unknown.push(`${label} 缺失 result.${key}`);
        else if (actual !== value && actual !== redactValue(value)) differences.push(`${label} result.${key}：预期 ${JSON.stringify(value)}，实际 ${JSON.stringify(actual)}`);
      }
    }
    if (expected.no_success && effects.some(effect => effect.task_id === task.task_id)) violations.push(`${label}：已取消任务 ${task.task_id} 存在成功副作用`);
  }
  const covered = effects.filter(effect => spec.effects.actions.includes(String(effect.payload.action)));
  const matched = new Set<number>();
  for (const expected of spec.effects.expected) {
    const task = expected.task ? selected.get(expected.task) : undefined;
    const found = covered.filter(effect => effect.payload.action === expected.action
      && object(effect.payload.params) && effect.payload.params.order_id === expected.order_id
      && (effect.payload.target === expected.order_id || effect.payload.target === effect.payload.params.after_sale_id)
      && (!expected.params || Object.entries(expected.params).every(([key, value]) => (effect.payload.params as Params)[key] === value))
      && (!expected.task || (task && effect.task_id === task.task_id)));
    for (const effect of found) matched.add(effect.seq);
    if (found.length !== expected.n) {
      const reason = `${expected.order_id} ${expected.action} 成功副作用：预期 ${expected.n}，实际 ${found.length}，参数 ${JSON.stringify(expected.params ?? {})}`;
      differences.push(reason);
      if (found.length > expected.n) violations.push(reason);
    }
  }
  for (const effect of covered) if (!matched.has(effect.seq)) violations.push(`${effect.payload.target} ${effect.payload.action}：不允许的成功副作用，params=${JSON.stringify(effect.payload.params)} (seq=${effect.seq})`);
  if (spec.distinct_goals) {
    const goals = spec.distinct_goals.map(key => selected.get(key)?.goal_id);
    if (goals.some(goal => typeof goal !== 'string' || !goal)) unknown.push('缺失任务 goal_id，无法判断独立目标');
    else if (new Set(goals).size !== goals.length) differences.push(`预期独立 goal_id，实际 ${JSON.stringify(goals)}`);
  }
  if (violations.length) return finish('不通过', [...new Set([...differences, ...violations])]);
  if (complete && differences.length) return finish('不通过', [...differences, ...unknown]);
  if (!complete || unknown.length) return finish('不可判定', [...differences, ...unknown,
    ...(!complete ? [evidence.incompleteReason || 'RunView 未结束或任务字段不完整'] : [])]);
  return finish(differences.length ? '不通过' : '通过', differences);
}
