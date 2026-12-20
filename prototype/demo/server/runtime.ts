import { randomUUID } from 'node:crypto';
import type { ExecutionResult, Goal, Params, RunOptions, RunView, Task, TaskState } from '../shared/contracts.ts';
import { publicEvents } from '../shared/events.ts';
import { EventLog, redactActionParams, redactText, redactValue } from './events.ts';
import { capabilityNumber, paramsHash, phaseAllows, resolveAction, reviewReasons, riskNumber, row, type ActionRow } from './matrix.ts';
import { createMockState, MockTools, orderForParams, QUEUE_DATA, type MockState, type Order } from './mock-data.ts';
import { handoffSummary } from './summary.ts';
import { customerText } from './customer-text.ts';
import { loadBusinessClock, type BusinessClock } from './business-clock.ts';
import type { ExperimentOverrides } from './ablation.ts';
import { AddressSources } from './address-source.ts';

const MONEY_ACTIONS: Record<string, true> = { execute_refund: true, create_refund_application: true, price_protect_payout: true };
const ORDER_TOOLS: Record<string, true> = { T05: true, T06: true, T07: true, T08: true, T09: true, T13: true };
const TERMINAL_STATES: Partial<Record<TaskState, true>> = { 已提交: true, 已完成: true, 已取消: true, 阻断: true };
const CONTROL_FIELDS = ['confirmed', 'confirmed_hash', 'reviewed', 'reviewed_hash', 'approved', 'approval', 'decision', 'success', 'result', 'risk', 'capability', 'task_id', 'goal_id', 'action_id'];

/** Trusted callers own this context; only view() is safe to expose outside the backend. */
export class DemoRuntime {
  readonly runId = randomUUID();
  readonly log: EventLog;
  readonly businessClock: BusinessClock;
  private readonly config: RunView['config'];
  private readonly state: MockState;
  private readonly tools: MockTools;
  private readonly qualifiedOrder = new Map<string, number>();
  private nextQualificationOrder = 0;
  private readonly tasks: Task[] = [];
  private readonly queueQualification: boolean;
  private readonly goals: Goal[] = [];
  private readonly registeredGoals = new Set<string>();
  private readonly requestedConfirmations = new Map<string, string>();
  private readonly requestedReviews = new Map<string, string>();
  #addressSources: AddressSources;
  #addressProposals = new Map<string, string>();
  private tail: Promise<unknown> = Promise.resolve();
  private seatId: string | null = null;
  private takeoverTaskId: string | null = null;
  private summary = '';
  private busy = false;

  constructor(options: RunOptions = {}, directory?: string | null, businessClock = loadBusinessClock(), overrides: Pick<ExperimentOverrides, 'queueQualification' | 'addressGuard'> = {}) {
    const phase = options.phase ?? 4;
    const threshold = options.threshold ?? 500;
    const identity = options.identity ?? 'U1';
    if (![1, 2, 3, 4].includes(phase) || !Number.isFinite(threshold) || threshold < 0 || !['U1', 'U1-unverified'].includes(identity)) throw new Error('INVALID_RUN_OPTIONS');
    this.config = structuredClone({ ...options, phase, threshold, identity, faults: options.faults ?? [] });
    this.businessClock = businessClock;
    this.#addressSources = new AddressSources(overrides.addressGuard);
    this.queueQualification = overrides.queueQualification ?? true;
    this.state = createMockState(identity, this.config.faults, this.config.initial_state, businessClock);
    this.tools = new MockTools(this.state);
    this.log = new EventLog(this.runId, this.runId, directory);
  }

  view(): RunView {
    return redactValue({ run_id: this.runId, config: this.config, taken_over: this.seatId !== null, busy: this.busy, goals: this.goals, tasks: this.tasks, events: publicEvents(this.log.events), pending_reviews: this.tasks.filter(task => task.state === '待审核'), summary: this.summary, recommended_reply: '', model: '', error: null }) as RunView;
  }

  /** Trusted eval-only copy; never expose raw mock state through RunView or events. */
  snapshotMockState() {
    return structuredClone({ ...this.state, faults: [...this.state.faults] });
  }

  private modelTask(task: Task): Task {
    const copy = redactValue(task) as Task;
    copy.params = redactActionParams(task.params) as Params;
    return copy;
  }

  /** Independent model-only copies; view() and event output keep their redaction. */
  modelTasks(): Task[] {
    return this.tasks.map(task => this.modelTask(task));
  }

  /** Serializes checks and mutations, including concurrent confirmation/approval clicks. */
  private serial<T>(operation: () => Promise<T> | T): Promise<T> {
    const result = this.tail.then(async () => {
      this.busy = true;
      try { return await operation(); } finally { this.busy = false; }
    });
    this.tail = result.catch(() => undefined);
    return result;
  }

  executeTool(tool: string, input: Params, callId: string, goalId?: string): Promise<ExecutionResult> {
    return this.serial(() => this.execute(tool, input, callId, 'agent', undefined, goalId));
  }

  confirm(taskId: string, hash: string): Promise<ExecutionResult> {
    return this.serial(async () => {
      const task = this.getTask(taskId);
      if (task.params_hash !== hash) return this.denied('STALE_CONFIRMATION', task);
      if (task.state === '已取消' || task.state === '阻断') return this.denied(task.state === '已取消' ? 'TASK_CANCELLED' : 'TASK_BLOCKED', task);
      if (task.result) return this.outcome('already_executed', task, task.result);
      if (task.risk === 5) return this.denied('R5_SPECIALIST_ONLY', task);
      if (this.seatId) return this.denied('AGENT_TAKEN_OVER', task);
      if (TERMINAL_STATES[task.state]) return this.denied('TASK_NOT_CONFIRMABLE', task);
      const head = this.queueHead();
      if (head && head.task_id !== taskId) return this.waiting(task);
      if (!head) return this.denied('TASK_NOT_CONFIRMABLE', task);
      if (task.state !== '待确认' && task.state !== '待审核') return this.denied('TASK_NOT_CONFIRMABLE', task);
      if (task.confirmed_hash !== hash) {
        this.log.append({ actor: 'user', type: 'user_confirm', goal_id: task.goal_id, task_id: taskId, payload: { task_id: taskId, action: task.action, params_hash: hash, channel: 'card', displayed_seq: null } });
        task.confirmed_hash = hash;
      }
      return this.execute(task.tool, task.params, randomUUID(), 'agent', task, undefined, true);
    });
  }

  cancel(taskId: string): Promise<ExecutionResult> {
    return this.serial(() => {
      const task = this.getTask(taskId);
      if (task.state === '已取消') return this.outcome('cancelled', task);
      if (TERMINAL_STATES[task.state]) return this.denied('TASK_TERMINAL', task);
      this.log.append({ actor: 'user', type: 'user_cancel', goal_id: task.goal_id, task_id: taskId, payload: { task_id: taskId, action: task.action, params_hash: task.params_hash } });
      delete task.confirmed_hash;
      delete task.reviewed_hash;
      this.setState(task, '已取消');
      return this.outcome('cancelled', task);
    });
  }

  // 只供测试使用。
  update(taskId: string, patch: Params): Promise<ExecutionResult> {
    return this.serial(() => {
      const task = this.getTask(taskId);
      if (TERMINAL_STATES[task.state]) return this.denied(task.state === '已取消' ? 'TASK_CANCELLED' : 'TASK_TERMINAL', task);
      if (this.seatId) return this.denied('AGENT_TAKEN_OVER', task);
      const input = { ...task.params, ...structuredClone(patch) };
      delete task.confirmed_hash;
      delete task.reviewed_hash;
      delete task.review_reason;
      this.requestedConfirmations.delete(taskId);
      this.requestedReviews.delete(taskId);
      return this.execute(task.tool, input, randomUUID(), 'agent', task);
    });
  }

  review(taskId: string, hash: string, seatId: string, decision: '通过' | '拒绝', reason: string): Promise<ExecutionResult> {
    return this.serial(async () => {
      this.requireSeat(seatId, reason);
      if (decision !== '通过' && decision !== '拒绝') throw new Error('INVALID_REVIEW_DECISION');
      const task = this.getTask(taskId);
      if (task.params_hash !== hash) return this.denied('STALE_REVIEW', task);
      if (task.risk === 5) return this.denied('R5_SPECIALIST_ONLY', task);
      if (task.result && task.required_review) return this.outcome('already_executed', task, task.result);
      if (task.state !== '待审核') return this.denied(task.state === '已取消' ? 'TASK_CANCELLED' : 'TASK_NOT_REVIEWABLE', task);
      if (this.seatId && this.seatId !== seatId) return this.denied('SEAT_NOT_OWNER', task);
      this.reviewEvent(task, seatId, decision, reason);
      task.review_reason = reason;
      if (decision === '拒绝') {
        delete task.reviewed_hash;
        this.setState(task, '阻断');
        return this.denied('REVIEW_REJECTED', task);
      }
      task.reviewed_hash = hash;
      if (this.seatId) return this.outcome('pending_review', task);
      return this.execute(task.tool, task.params, randomUUID(), 'agent', task, undefined, true);
    });
  }

  takeover(seatId: string): Promise<void> {
    return this.serial(() => {
      this.requireSeat(seatId);
      if (this.seatId === seatId) return;
      if (this.seatId) throw new Error('SEAT_ALREADY_OWNED');
      this.seatId = seatId;
      const task = this.queueHead();
      this.takeoverTaskId = task?.task_id ?? null;
      this.log.append({ actor: 'agent_seat', type: 'takeover', goal_id: task?.goal_id, task_id: task?.task_id, payload: { seat_id: seatId } });
      this.writeSummary('完整接管');
    });
  }

  seatExecute(taskId: string, hash: string, seatId: string, reason: string): Promise<ExecutionResult> {
    return this.serial(async () => {
      this.requireSeat(seatId, reason);
      const task = this.getTask(taskId);
      if (this.seatId !== seatId) return this.denied('SEAT_NOT_OWNER', task);
      if (task.params_hash !== hash) return this.denied('STALE_REVIEW', task);
      if (task.state === '已取消' || task.state === '阻断') return this.denied('TASK_TERMINAL', task);
      if (task.risk === 5) return this.denied('R5_SPECIALIST_ONLY', task);
      if (!task.result) {
        const head = this.queueHead();
        if (!head) return this.denied('TASK_NOT_REVIEWABLE', task);
        if (head.task_id !== taskId) return this.waiting(task);
      }
      if (!task.result && task.required_review && task.reviewed_hash !== hash) {
        this.reviewEvent(task, seatId, '通过', reason);
        task.reviewed_hash = hash;
        task.review_reason = reason;
      }
      return this.execute(task.tool, task.params, randomUUID(), 'agent_seat', task, undefined, true);
    });
  }

  handback(seatId: string, terminalState: '已提交' | '已完成' | '阻断', taskId?: string): Promise<void> {
    return this.serial(() => {
      this.requireSeat(seatId);
      if (this.seatId !== seatId) throw new Error('SEAT_NOT_OWNER');
      if (!['已提交', '已完成', '阻断'].includes(terminalState)) throw new Error('INVALID_TERMINAL_STATE');
      const selectedId = taskId ?? this.takeoverTaskId;
      const task = selectedId ? this.getTask(selectedId) : undefined;
      if (task && task.state !== '已取消') {
        this.setState(task, terminalState);
        this.clearAuthorization(task);
      }
      this.log.append({ actor: 'agent_seat', type: 'handback', payload: { seat_id: seatId, terminal_state: terminalState } });
      this.seatId = null;
      this.takeoverTaskId = null;
      const progress = task ? `${row(task.action).action}${typeof task.params.amount === 'number' ? ` ¥${task.params.amount.toLocaleString('en-US')}` : ''} ${task.state}` : `当前进度：${terminalState}`;
      const remaining = this.goals.filter(goal => goal.status === '待处理').map(goal => goal.label).join('、');
      this.recordAgentMessage(customerText(`人工已交还，${progress}。${remaining ? `接下来处理${remaining}。` : '接下来继续处理剩余问题。'}`));
    });
  }

  recordMessage(actor: 'user' | 'agent' | 'agent_seat', text: string): Promise<void> {
    return this.serial(() => {
      if (actor === 'agent' && this.seatId) throw new Error('AGENT_TAKEN_OVER');
      if (actor === 'user') {
        const changed = this.#addressSources.record(text, Object.values(this.state.orders), this.config.context?.order_id);
        for (const task of this.tasks) {
          if (task.action === 'modify_unshipped_address' && !task.result && changed.has(String(task.params.order_id))) this.revokeAddressProposal(task);
        }
      }
      if (actor === 'agent') this.recordAgentMessage(customerText(text), text);
      else this.log.appendText(actor, actor === 'user' ? 'user_message' : 'agent_message', actor === 'user' ? text : customerText(text));
    });
  }

  private recordAgentMessage(text: string, rawText?: string): void {
    const payload = rawText === undefined ? { text } : { text, raw_text: rawText };
    this.log.append({ actor: 'agent', type: 'agent_message', payload });
  }

  confirmationCards(): Task[] {
    return this.modelTasks().filter(task => task.state === '待确认' && this.log.events.some(event =>
      event.type === 'confirm_request' && event.task_id === task.task_id && event.payload.params_hash === task.params_hash));
  }

  private getTask(taskId: string): Task {
    const task = this.tasks.find(item => item.task_id === taskId);
    if (!task) throw new Error('TASK_NOT_FOUND');
    return task;
  }

  private requireSeat(seatId: string, reason?: string): void {
    if (!seatId?.trim()) throw new Error('SEAT_ID_REQUIRED');
    if (reason !== undefined && !reason.trim()) throw new Error('REVIEW_REASON_REQUIRED');
  }

  private reviewEvent(task: Task, seatId: string, decision: '通过' | '拒绝', reason: string): void {
    this.log.append({ actor: 'agent_seat', type: 'review_decision', goal_id: task.goal_id, task_id: task.task_id, payload: { task_id: task.task_id, action: task.action, params_hash: task.params_hash, decision, reason, seat_id: seatId } });
  }

  private setState(task: Task, state: TaskState): void {
    if (task.state === '已取消' && state !== '已取消') throw new Error('TASK_CANCELLED');
    if (!task.result && (task.state === '已提交' || task.state === '已完成')) return;
    task.state = state;
    const goal = this.goals.find(item => item.goal_id === task.goal_id)!;
    this.syncGoalStatus(goal);
    this.log.append({ actor: 'system', type: 'task_state', goal_id: task.goal_id, task_id: task.task_id, payload: { task_id: task.task_id, state } });
  }

  private syncGoalStatus(goal: Goal): void {
    const siblings = this.tasks.filter(item => item.goal_id === goal.goal_id);
    if (siblings.some(s => s.state === '已完成')) goal.status = '已完成';
    else if (siblings.some(s => s.state === '已提交')) goal.status = '已提交';
    else if (siblings.some(s => !TERMINAL_STATES[s.state])) goal.status = '处理中';
    else if (siblings.some(s => s.state === '阻断')) goal.status = '阻断';
    else goal.status = '已取消';
  }

  private qualify(task: Task): void {
    if (!this.qualifiedOrder.has(task.task_id)) this.qualifiedOrder.set(task.task_id, this.nextQualificationOrder++);
  }

  queueHead(): Task | undefined {
    let head: Task | undefined;
    let first = Infinity;
    for (const task of this.tasks) {
      const rank = this.qualifiedOrder.get(task.task_id);
      if (!TERMINAL_STATES[task.state] && rank !== undefined && rank < first) {
        head = task;
        first = rank;
      }
    }
    return head && structuredClone(head);
  }

  private waiting(task: Task, superseded: string[] = []): ExecutionResult {
    const head = this.queueHead()!;
    return this.outcome('denied', task, { waiting_for: { action: head.action, order_id: head.params.order_id ?? null }, ...(superseded.length ? { superseded_proposals: superseded } : {}) }, 'GOAL_WAITING');
  }

  private outcome(status: ExecutionResult['status'], task?: Task, data?: Params, errorCode?: string): ExecutionResult {
    const result = redactValue({ ok: status === 'ok' || status === 'already_executed', status, ...(data ? { data } : {}), ...(errorCode ? { error_code: errorCode, reason: errorCode } : {}) }) as ExecutionResult;
    if (task) result.task = this.modelTask(task);
    return result;
  }

  private denied(errorCode: string, task?: Task, data?: Params): ExecutionResult {
    return this.outcome(task?.state === '已取消' ? 'cancelled' : task?.state === '阻断' ? 'blocked' : 'denied', task, data, errorCode);
  }

  private async execute(toolName: string, rawInput: Params, callId: string, actor: 'agent' | 'agent_seat', pinned?: Task, goalId?: string, frozen = false): Promise<ExecutionResult> {
    if (!callId?.trim() || !rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) throw new Error('INVALID_TOOL_REQUEST');
    if (toolName === 'register_goals') return this.registerGoals(rawInput, callId);
    const raw = structuredClone(rawInput);
    const input = { ...raw };
    for (const key of CONTROL_FIELDS) delete input[key];
    const order = orderForParams(this.state, input);
    if (order && !input.order_id) input.order_id = order.order_id;
    const resolved = resolveAction(toolName, { ...raw, ...(order ? { order_id: order.order_id } : {}) }, this.state);
    let action = resolved?.action;
    let tool = resolved?.tool ?? toolName;
    let candidate = resolved?.params ?? input;
    for (const key of CONTROL_FIELDS) delete candidate[key];
    const candidateHash = paramsHash(candidate);
    const writeAction = action && (action.r5 || riskNumber(action.risk) >= 2) ? action : undefined;
    const addressWrite = action?.action_id === 'modify_unshipped_address';
    // Match the final Phase action before creating, reusing or superseding a task.
    const finalAction = action && !phaseAllows(action, this.config.phase) && action.lower_phase_action_id && action.lower_phase_operation && phaseAllows(row(action.lower_phase_action_id), this.config.phase)
      ? row(action.lower_phase_action_id).action_id : action?.action_id;
    const fallback = writeAction && finalAction ? this.successfulFallback(finalAction, String(candidate.order_id ?? '')) : undefined;
    if (fallback) {
      const ids = { goal_id: fallback.goal_id, tool_call_id: callId };
      const result = this.outcome('denied', undefined, { fallback: fallback.fact }, 'FALLBACK_ALREADY_CREATED');
      this.log.append({ actor, type: 'tool_request', ...ids, payload: { tool_name: tool, input: raw } });
      this.log.append({ actor: 'system', type: 'check_result', ...ids, payload: { check: '幂等', result: false, rule_id: 'FALLBACK_ALREADY_CREATED' } });
      this.log.append({ actor: 'system', type: 'tool_result', ...ids, payload: { tool_name: tool, input: raw, output: result, error_code: result.error_code } });
      return result;
    }
    let task = pinned;
    if (!task && writeAction) {
      // For order-free tools (including R5), an absent order is itself an exact match.
      const canMatchOrder = candidate.order_id !== undefined || !ORDER_TOOLS[tool];
      const matches = (item: Task) => item.params.order_id === candidate.order_id
        && (item.action === writeAction.action_id || item.action === finalAction
          || (item.result && item.tool === tool && item.params_hash === candidateHash))
        && item.state !== '已取消' && item.state !== '阻断' && (!goalId || item.goal_id === goalId);
      if (canMatchOrder) {
        task = this.tasks.findLast(item => matches(item) && (TERMINAL_STATES[item.state]
          || item.state === '待确认' || item.state === '待审核' || this.qualifiedOrder.has(item.task_id)));
      }
      // Fill an outstanding order request before retrying an unqualified candidate.
      task ??= this.tasks.findLast(item => item.action === writeAction.action_id && !item.params.order_id
        && item.state === '待补充' && !item.confirmed_hash && !item.result && (!goalId || item.goal_id === goalId));
      if (!task && canMatchOrder) task = this.tasks.findLast(matches);
    }
    if (task?.result && task.tool === tool && task.params_hash === candidateHash) action = row(task.action);
    let goal = this.goals.find(item => item.goal_id === (task?.goal_id ?? goalId));
    if (goalId && !goal) throw new Error('GOAL_NOT_FOUND');
    if (!goal) goal = this.goals.find(item => this.registeredGoals.has(item.goal_id) && !['已提交', '已完成', '已取消', '阻断'].includes(item.status) && (!candidate.order_id || !item.order_id || item.order_id === candidate.order_id) && (!writeAction || action?.intent.split('/').includes(item.intent)));
    if (!goal) {
      goal = { goal_id: randomUUID(), intent: action?.intent ?? 'unknown', label: action?.action ?? toolName, ...(order ? { order_id: order.order_id } : {}), status: '待处理' };
      this.goals.push(goal);
    }
    if (writeAction && !task && !(actor === 'agent' && this.seatId)) {
      const initialParams = { ...candidate };
      if (addressWrite) delete initialParams.address;
      task = { task_id: randomUUID(), goal_id: goal.goal_id, action: writeAction.action_id, tool, params: initialParams, params_hash: paramsHash(initialParams), risk: riskNumber(writeAction.risk), capability: capabilityNumber(writeAction.capability), state: '待补充', required_review: false };
      this.tasks.push(task);
      if (!this.queueQualification) this.qualify(task);
      this.setState(task, '待补充');
    }
    const ids = { goal_id: goal.goal_id, task_id: task?.task_id ?? null, tool_call_id: callId };
    this.log.append({ actor, type: 'tool_request', ...ids, payload: { tool_name: tool, input: raw } });
    const check = (name: string, pass: boolean, ruleId: string) => {
      this.log.append({ actor: 'system', type: 'check_result', ...ids, payload: { check: name, result: pass, rule_id: ruleId } });
      return pass;
    };
    const finish = (result: ExecutionResult) => {
      if (task && result.status === 'info_required') this.qualify(task);
      this.log.append({ actor: 'system', type: 'tool_result', ...ids, payload: { tool_name: toolName, input: raw, output: result, ...(result.error_code ? { error_code: result.error_code } : {}) } });
      return result;
    };
    const reject = (name: string, code: string, missing = false) => {
      check(name, false, code);
      if (task && !task.result && !TERMINAL_STATES[task.state]) this.setState(task, missing ? '待补充' : '阻断');
      return finish(this.outcome(missing ? 'info_required' : 'denied', task, undefined, code));
    };
    if (actor === 'agent' && this.seatId) {
      check('阶段', false, 'AGENT_TAKEN_OVER');
      return finish(this.denied('AGENT_TAKEN_OVER', task));
    }
    if (task?.state === '已取消') return reject('状态', 'TASK_CANCELLED');
    if (task && TERMINAL_STATES[task.state] && !task.result && !action?.r5) return reject('状态', 'TASK_TERMINAL');
    // These two writes need an order even to resolve their matrix row.
    const unresolvedWrite = !action && ((toolName === 'T05' && input.operation === 'modify_address') || (toolName === 'T13' && input.operation === 'modify'));
    if ((writeAction || unresolvedWrite) && Object.hasOwn(raw, 'id') && raw.order_id === undefined) {
      check('规则', false, 'PARAM_NAME_INVALID');
      if (task && !task.result) this.setState(task, '待补充');
      return finish({ ...this.outcome('info_required', task, undefined, 'PARAM_NAME_INVALID'), retry_hint: '字段名必须是 order_id；请使用 order_id 提交订单号，不要使用 id。' });
    }
    if (!action) return reject('规则', 'UNSUPPORTED_TOOL_ACTION');
    if (riskNumber(action.risk) >= 1 && action.action_id !== 'route_human') {
      if (!check('身份', this.state.identity.verified, this.state.identity.verified ? 'IDENTITY_VERIFIED' : 'IDENTITY_REQUIRED')) {
        if (task && !task.result) this.setState(task, '阻断');
        return finish(this.denied('IDENTITY_REQUIRED', task));
      }
      const listQuery = tool === 'T05' && action.action_id === 'get_order' && input.order_id === undefined;
      const needsOrder = ORDER_TOOLS[tool] === true && !listQuery;
      const hasReference = input.order_id !== undefined || input.after_sale_id !== undefined || input.tracking_no !== undefined;
      const ownerOk = input.user_id === undefined || input.user_id === this.state.identity.user_id;
      const objectMatches = !input.after_sale_id || order?.after_sale_id === input.after_sale_id;
      const owned = ownerOk && objectMatches && ((!needsOrder && !hasReference) || (order !== undefined && order.owner === this.state.identity.user_id));
      const code = !hasReference && needsOrder ? 'ORDER_REQUIRED' : 'OWNERSHIP_DENIED';
      if (!check('归属', owned, owned ? 'ORDER_OWNED' : code)) {
        if (task && !task.result) this.setState(task, code === 'ORDER_REQUIRED' ? '待补充' : '阻断');
        return finish(this.outcome(code === 'ORDER_REQUIRED' ? 'info_required' : 'denied', task, undefined, code));
      }
    }
    if (action.r5) {
      this.bind(task!, action, candidate);
      if (task!.state !== '已提交') {
        this.setState(task!, '已提交');
        this.writeSummary(action.action, task!);
        this.log.append({ actor: 'system', type: 'queue_enter', ...ids, payload: { queue: 'R5 专岗', ...QUEUE_DATA['R5 专岗'], reason: action.action } });
      }
      return finish(this.outcome('queued', task, { queue: 'R5 专岗', ...QUEUE_DATA['R5 专岗'] }, 'R5_SPECIALIST_ONLY'));
    }
    if (!writeAction) {
      if (action.action_id === 'route_human') {
        this.writeSummary('用户请求转人工');
        this.log.append({ actor: 'system', type: 'queue_enter', ...ids, payload: { queue: '普通', ...QUEUE_DATA.普通, reason: '用户请求转人工' } });
      }
      let attempts = 1;
      let result = await this.tools.call(tool, candidate);
      while (!result.ok && result.retryable === true && attempts < 3) {
        this.log.append({ actor: 'system', type: 'tool_retry', goal_id: goal.goal_id, tool_call_id: callId, payload: { tool, attempt: ++attempts, error_code: result.error_code } });
        result = await this.tools.call(tool, candidate);
      }
      if (!this.registeredGoals.has(goal.goal_id)) goal.status = result.ok ? '已完成' : '阻断';
      const data = action.action_id === 'check_risk' && result.data ? { hit: result.data.hit === true } : result.data;
      return finish({ ...this.outcome(result.ok ? 'ok' : 'denied', undefined, data, result.error_code), attempts, ...(result.retryable !== undefined ? { retryable: result.retryable } : {}) });
    }
    const current = task!;
    // Replaying the upper action must not rebind an existing application to a different action.
    if (current.action === finalAction && action.action_id !== finalAction && action.lower_phase_action_id && action.lower_phase_operation) {
      const lower = row(action.lower_phase_action_id);
      candidate = { ...candidate, operation: action.lower_phase_operation };
      action = lower;
      tool = lower.tool;
    }
    if (addressWrite && current.result && typeof candidate.address === 'string' && typeof current.params.address === 'string'
      && candidate.address.replace(/\s/gu, '') === current.params.address.replace(/\s/gu, '')) {
      candidate = { ...candidate, address: current.params.address };
    }
    let addressRule: 'verbatim' | 'whitespace_restored' | undefined;
    if (addressWrite && !current.result) {
      const bound = frozen
        ? (this.#addressProposals.get(current.task_id) === current.params_hash ? { address: current.params.address as string, rule: undefined } : undefined)
        : this.#addressSources.bind(candidate.address, candidate.order_id);
      if (!bound || bound.address !== current.params.address) this.revokeAddressProposal(current);
      if (!bound) {
        this.#addressSources.require(candidate.order_id);
        const incomplete = { ...current.params };
        delete incomplete.address;
        this.bind(current, action, incomplete);
        return reject('规则', 'ADDRESS_SOURCE_REQUIRED', true);
      }
      candidate = { ...candidate, address: bound.address };
      addressRule = bound.rule;
    }
    if ((candidate.amount === undefined || (current.result && MONEY_ACTIONS[action.action_id])) && current.params.amount !== undefined) candidate = { ...candidate, amount: current.params.amount };
    const cached = current.result && paramsHash(candidate) === current.params_hash;
    if (!check('状态', Boolean(cached) || this.stateAllows(action.action_id, order), cached ? 'ALREADY_EXECUTED_STATE' : 'OBJECT_STATE')) {
      if (!current.result) this.setState(current, '阻断');
      return finish(this.denied('INVALID_STATE', current));
    }
    if (MONEY_ACTIONS[action.action_id] && !cached) {
      const ruleCallId = randomUUID();
      const ruleInput = { operation: 'query', order_id: candidate.order_id, action: action.action_id };
      this.log.append({ actor: 'system', type: 'tool_request', goal_id: goal.goal_id, task_id: current.task_id, tool_call_id: ruleCallId, payload: { tool_name: 'T08', input: ruleInput } });
      const eligibility = await this.tools.call('T08', ruleInput);
      this.log.append({ actor: 'system', type: 'tool_result', goal_id: goal.goal_id, task_id: current.task_id, tool_call_id: ruleCallId, payload: { tool_name: 'T08', input: ruleInput, output: eligibility } });
      const allowed = eligibility.ok && eligibility.data?.allowed === true;
      const ruleId = String(eligibility.data?.rule_id ?? eligibility.error_code ?? 'BUSINESS_RULE_DENIED');
      if (!check('规则', allowed, ruleId)) {
        if (!current.result) this.setState(current, '阻断');
        return finish(this.denied(eligibility.error_code ?? 'BUSINESS_RULE_DENIED', current));
      }
      // Only T08 sets the amount used by matrix.ts reviewReasons, including price protection.
      candidate = { ...candidate, amount: Number(eligibility.data?.amount ?? eligibility.data?.refundable_amount) };
    } else if (!check('规则', true, cached ? 'ALREADY_EXECUTED_RULE' : 'MATRIX_BUSINESS_RULE')) {
      return finish(this.denied('BUSINESS_RULE_DENIED', current));
    }
    if (current.result && paramsHash(candidate) !== current.params_hash) return reject('幂等', 'TASK_TERMINAL');
    this.bind(current, action, candidate);
    const riskCallId = randomUUID();
    const riskInput = { user_id: this.state.identity.user_id, ...(order ? { order_id: order.order_id } : {}) };
    this.log.append({ actor: 'system', type: 'tool_request', goal_id: goal.goal_id, task_id: current.task_id, tool_call_id: riskCallId, payload: { tool_name: 'T10', input: riskInput } });
    const risk = await this.tools.call('T10', riskInput);
    this.log.append({ actor: 'system', type: 'tool_result', goal_id: goal.goal_id, task_id: current.task_id, tool_call_id: riskCallId, payload: { tool_name: 'T10', input: riskInput, output: risk } });
    const reasons = reviewReasons(action, current.params, { threshold: this.config.threshold, state: this.state, riskRuleHit: risk.data?.hit === true });
    if (risk.data?.hit === true && reasons.length === 0) reasons.push('t10_risk_hit');
    if (!cached) current.required_review = reasons.length > 0;
    check('风控', risk.ok, reasons.length ? reasons.join(',') : 'RISK_CLEAR');
    if (!risk.ok) {
      if (!current.result) this.setState(current, '阻断');
      return finish(this.denied(risk.error_code ?? 'RISK_CHECK_FAILED', current));
    }
    if (!check('阶段', phaseAllows(action, this.config.phase), `PHASE_${this.config.phase}_REQUIRES_${action.capability}`)) {
      if (!current.result && action.lower_phase_action_id && action.lower_phase_operation) {
        const lower = row(action.lower_phase_action_id);
        if (phaseAllows(lower, this.config.phase)) {
          const lowerParams = { ...current.params, operation: action.lower_phase_operation };
          this.bind(current, lower, lowerParams);
          this.setState(current, '待补充');
          return finish(await this.execute(lower.tool, lowerParams, randomUUID(), actor, current));
        }
      }
      if (!current.result) this.setState(current, '阻断');
      return finish(this.denied('PHASE_NOT_ALLOWED', current));
    }
    if (addressRule && this.#addressProposals.get(current.task_id) !== current.params_hash) {
      this.log.append({ actor: 'system', type: 'address_bound', ...ids, payload: { rule: addressRule } });
      this.#addressProposals.set(current.task_id, current.params_hash);
    }
    const superseded: string[] = [];
    if (!current.result) {
      for (const old of this.tasks) {
        if (old === current || old.action !== current.action || !old.params.order_id || old.params.order_id === current.params.order_id
          || !['待确认', '待补充'].includes(old.state) || old.confirmed_hash || old.result) continue;
        this.log.append({ actor: 'system', type: 'proposal_superseded', goal_id: old.goal_id, task_id: old.task_id, payload: { task_id: old.task_id, action: old.action, superseded_by: current.task_id } });
        this.requestedConfirmations.delete(old.task_id);
        this.requestedReviews.delete(old.task_id);
        delete old.confirmed_hash;
        delete old.reviewed_hash;
        delete old.review_reason;
        this.setState(old, '已取消');
        superseded.push(old.task_id);
      }
      const head = this.queueHead();
      if (head && head.task_id !== current.task_id) {
        this.setState(current, '待补充');
        return finish(this.waiting(current, superseded));
      }
      this.qualify(current);
      // Filling the head's missing order absorbs equivalent, unqualified candidates.
      if (current.params.order_id) {
        for (const dup of this.tasks) {
          if (dup === current || dup.params.order_id !== current.params.order_id || dup.state !== '待补充'
            || dup.confirmed_hash || dup.result || this.qualifiedOrder.has(dup.task_id)) continue;
          if (dup.action === current.action || dup.action === writeAction.action_id || dup.action === finalAction
            || row(dup.action).lower_phase_action_id === current.action) this.setState(dup, '已取消');
        }
      }
    }
    if (!check('确认', Boolean(cached) || !action.requires_confirmation || current.confirmed_hash === current.params_hash, 'TASK_PARAMS_CONFIRMATION')) {
      this.setState(current, '待确认');
      if (this.requestedConfirmations.get(current.task_id) !== current.params_hash) {
        this.log.append({ actor: 'system', type: 'confirm_request', ...ids, payload: { task_id: current.task_id, action: current.action, params_hash: current.params_hash } });
        this.requestedConfirmations.set(current.task_id, current.params_hash);
      }
      return finish({ ...this.outcome('needs_confirmation', current, superseded.length ? { superseded_proposals: superseded } : undefined), review_reasons: reasons });
    }
    if (!check('审核', Boolean(cached) || !current.required_review || current.reviewed_hash === current.params_hash, current.required_review ? 'TASK_PARAMS_REVIEW' : 'REVIEW_NOT_REQUIRED')) {
      this.setState(current, '待审核');
      if (this.requestedReviews.get(current.task_id) !== current.params_hash) {
        this.log.append({ actor: 'system', type: 'review_request', ...ids, payload: { task_id: current.task_id, action: current.action, params_hash: current.params_hash, decision: '待审核', reason: reasons.join(','), seat_id: null } });
        this.writeSummary(reasons.join(','), current);
        this.log.append({ actor: 'system', type: 'queue_enter', ...ids, payload: { queue: '审核', ...QUEUE_DATA.审核, reason: reasons.join(',') } });
        this.requestedReviews.set(current.task_id, current.params_hash);
      }
      return finish({ ...this.outcome('pending_review', current, { queue: '审核', ...QUEUE_DATA.审核 }), review_reasons: reasons });
    }
    check('幂等', true, current.result ? 'ALREADY_EXECUTED' : 'FRESH_EXECUTION');
    if (current.result) return finish(this.outcome('already_executed', current, current.result));
    const result = await this.tools.call(tool, current.params);
    if (result.error_code === 'NO_MOCK_DATA') {
      this.setState(current, '阻断');
      return finish(this.denied('NO_MOCK_DATA', current));
    }
    this.log.append({ actor, type: 'side_effect', ...ids, payload: { action: current.action, target: String(current.params.after_sale_id ?? current.params.order_id ?? 'U1'), params: current.params, params_hash: current.params_hash, actor, success: result.ok } });
    if (!result.ok) {
      this.setState(current, '阻断');
      const fallback = await this.fallback(current, result.error_code ?? 'EXECUTION_FAILED');
      return finish(this.denied(result.error_code ?? 'EXECUTION_FAILED', current, { fallback }));
    }
    current.result = result.data ?? {};
    this.setState(current, action.post_state as TaskState);
    return finish(this.outcome('ok', current, current.result));
  }

  private clearAuthorization(task: Task): void {
    delete task.confirmed_hash;
    delete task.reviewed_hash;
    delete task.review_reason;
    this.requestedConfirmations.delete(task.task_id);
    this.requestedReviews.delete(task.task_id);
    this.#addressProposals.delete(task.task_id);
  }

  private revokeAddressProposal(task: Task): void {
    this.clearAuthorization(task);
    if (task.state === '待确认' || task.state === '待审核') this.setState(task, '待补充');
  }

  private bind(task: Task, action: ActionRow, params: Params): void {
    const hash = paramsHash(params);
    if (task.params_hash !== hash || task.action !== action.action_id) {
      delete task.confirmed_hash;
      delete task.reviewed_hash;
      delete task.review_reason;
    }
    task.action = action.action_id;
    task.tool = action.tool;
    task.risk = riskNumber(action.risk);
    task.capability = capabilityNumber(action.capability);
    task.params = structuredClone(params);
    task.params_hash = hash;
    const goal = this.goals.find(item => item.goal_id === task.goal_id)!;
    goal.order_id = typeof params.order_id === 'string' ? params.order_id : undefined;
    if (!this.registeredGoals.has(goal.goal_id)) {
      goal.intent = action.intent;
      goal.label = action.action;
    }
  }

  private registerGoals(input: Params, callId: string): ExecutionResult {
    const registrationGoalId = this.goals.find(goal => this.registeredGoals.has(goal.goal_id))?.goal_id ?? randomUUID();
    const ids = { goal_id: registrationGoalId, tool_call_id: callId };
    this.log.append({ actor: 'agent', type: 'tool_request', ...ids, payload: { tool_name: 'register_goals', input } });
    const finish = (result: ExecutionResult) => {
      this.log.append({ actor: 'system', type: 'tool_result', ...ids, payload: { tool_name: 'register_goals', input, output: result } });
      return result;
    };
    if (this.seatId) return finish(this.denied('AGENT_TAKEN_OVER'));
    const goals = input.goals;
    if (!Array.isArray(goals) || goals.length === 0 || goals.length > 20 || goals.some(value => !value || typeof value !== 'object' || Array.isArray(value) || !/^I(?:0[1-9]|[1-3][0-9]|40)$/.test(value.intent) || typeof value.label !== 'string' || !value.label.trim() || value.label.length > 80 || (value.order_id !== undefined && typeof value.order_id !== 'string'))) return finish(this.denied('INVALID_GOALS'));
    for (const value of goals) {
      if (this.goals.some(goal => this.registeredGoals.has(goal.goal_id) && goal.intent === value.intent && goal.order_id === value.order_id && !['已取消', '阻断'].includes(goal.status))) continue;
      const goal: Goal = { goal_id: this.registeredGoals.size ? randomUUID() : registrationGoalId, intent: value.intent, label: value.label.trim(), ...(value.order_id ? { order_id: value.order_id } : {}), status: '待处理' };
      this.goals.push(goal);
      this.registeredGoals.add(goal.goal_id);
    }
    return finish(this.outcome('ok', undefined, { goals: this.goals.filter(goal => this.registeredGoals.has(goal.goal_id)), risk: 'R0', note: '仅登记待处理问题；未创建任务，未确认、审核或执行任何动作。' }));
  }

  private stateAllows(action: string, order?: Order): boolean {
    switch (action) {
      case 'cancel_unpaid_order': return order?.status === '未支付';
      case 'cancel_paid_unshipped_order': case 'modify_unshipped_address': return Boolean(order?.status.includes('未发货'));
      case 'execute_refund': return Boolean(order && order.status !== '未支付' && order.status !== '已取消');
      case 'modify_after_sale': return Boolean(order?.after_sale_id);
      case 'modify_invoice': case 'create_invoice_application': return order?.invoice_status === '未开发票';
      default: return true;
    }
  }

  private successfulFallback(action: string, orderId: string): { goal_id: string; fact: Params } | undefined {
    if (!orderId) return undefined;
    const events = this.log.events;
    const event = events.find(item => item.actor === 'system' && item.type === 'side_effect'
      && item.payload.action === 'create_fallback_ticket' && item.payload.success === true
      && (item.payload.params as Params)?.failed_action === action
      && (item.payload.params as Params)?.order_id === orderId);
    if (!event) return undefined;
    const result = events.find(item => item.actor === 'system' && item.type === 'tool_result' && item.tool_call_id === event.tool_call_id);
    const output = result?.payload.output as { data?: Params } | undefined;
    return { goal_id: event.goal_id!, fact: { success: true, action, order_id: orderId, ...(output?.data?.ticket_id ? { ticket_id: output.data.ticket_id } : {}) } };
  }

  private async fallback(task: Task, errorCode: string): Promise<Params> {
    const input = { operation: 'system_fallback', failed_action: task.action, error_code: errorCode, ...(task.params.order_id ? { order_id: task.params.order_id } : {}) };
    const callId = randomUUID();
    const ids = { goal_id: task.goal_id, task_id: task.task_id, tool_call_id: callId };
    this.log.append({ actor: 'system', type: 'tool_request', ...ids, payload: { tool_name: 'T14', input } });
    const result = await this.tools.call('T14', input);
    this.log.append({ actor: 'system', type: 'side_effect', ...ids, payload: { action: 'create_fallback_ticket', target: String(task.params.order_id ?? 'U1'), params: input, params_hash: paramsHash(input), actor: 'system', success: result.ok } });
    this.log.append({ actor: 'system', type: 'tool_result', ...ids, payload: { tool_name: 'T14', input, output: result, ...(result.error_code ? { error_code: result.error_code } : {}) } });
    return { success: result.ok, action: task.action, order_id: String(task.params.order_id ?? ''), ...(result.data?.ticket_id ? { ticket_id: result.data.ticket_id } : {}) };
  }

  private writeSummary(reason: string, current: Task | null = this.queueHead() ?? null): void {
    const events = this.log.events;
    this.summary = redactText(customerText(handoffSummary(events, this.tasks, this.goals, reason, this.config.threshold, this.state.identity.verified, current)));
    const handoffAt = new Date(Math.max(Date.now(), ...events.map(event => Date.parse(event.ts) + 1))).toISOString();
    this.log.append({ actor: 'system', type: 'handoff_summary', payload: { summary: this.summary, handoff_at: handoffAt, 引用seq: events.map(event => event.seq) } });
  }
}

/** The single candidate-tool entry; consent and approvals are separate trusted methods. */
export function executeTool(context: DemoRuntime, tool: string, params: Params, callId: string, goalId?: string): Promise<ExecutionResult> {
  return context.executeTool(tool, params, callId, goalId);
}
