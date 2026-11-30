import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Actor, DemoEvent, Params } from '../shared/contracts.ts';
import { EVENT_TYPES, SUMMARY_HEADINGS, requiredFields, type EventInput, type EventType } from '../shared/events.ts';
import { DEMO_ROOT, redactSecret } from './config.ts';

function flexibleDigits(digits: string): RegExp {
  return new RegExp(digits.split('').join('[\\s-]*'), 'g');
}

function flexibleAddress(address: string): RegExp {
  return new RegExp(address.replace(/\s/g, '').split('').join('\\s*'), 'g');
}

const PRIVATE_PATTERNS: [RegExp, string][] = [
  [flexibleDigits('13600002222'), '[内部字段已隐藏]'],
  [flexibleDigits('13812345678'), '138****5678'],
  [flexibleDigits('13987654321'), '139****4321'],
  [flexibleDigits('6225880012345678'), '尾号 5678'],
  [flexibleAddress('上海市浦东新区张江路 88 号 3 栋 1201 室'), '上海市浦东新区张江路***'],
  [flexibleAddress('北京市朝阳区望京街 10 号'), '北京市朝阳区望京街***'],
];

// UUIDs in typed association fields are opaque, even when their hex groups look numeric.
// Known private mock values and the actual API secret still cannot hide inside an ID.
function opaqueUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
    && redactSecret(value) === value
    && PRIVATE_PATTERNS.every(([pattern]) => value.search(pattern) === -1);
}

function redactTextInternal(text: string, preserveActionAddress: boolean): string {
  let result = redactSecret(text);
  for (const [pattern, replacement] of PRIVATE_PATTERNS) result = result.replace(pattern, replacement);
  result = result.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, email => {
    const [local, domain] = email.split('@');
    return `${local[0]}***@${domain}`;
  });
  result = result.replace(/(?<![A-Za-z0-9])\d(?:[\s-]*\d){15,18}(?![A-Za-z0-9])/g, card => {
    const digits = card.replace(/\D/g, '');
    return `尾号 ${digits.slice(-4)}`;
  });
  result = result.replace(/(?<![A-Za-z0-9])1[\s-]*[3-9](?:[\s-]*\d){9}(?![A-Za-z0-9])/g, phone => {
    const digits = phone.replace(/\D/g, '');
    if (digits === '17000001234') return phone;
    return `${digits.slice(0, 3)}****${digits.slice(-4)}`;
  });
  if (!preserveActionAddress) {
    result = result.replace(/([\u4e00-\u9fff0-9 \t\u3000]{2,}?(?:路|街|大道|道|巷|弄))\s*\d+\s*号(?:\s*\d+\s*(?:栋|幢|单元|室|楼|层))*/g, '$1***');
  }
  return result;
}

export function redactText(text: string): string {
  return redactTextInternal(text, false);
}

function internalField(key: string): boolean {
  const normalized = key.replace(/[_\s-]/g, '').toLowerCase();
  return normalized.includes('internal') || key.includes('内部')
    || /^(real|actual|private)(phone|mobile|phonenumber)$/.test(normalized)
    || /(?:courier|driver|delivery).*(?:real|actual|private)/.test(normalized)
    || /配送员.*真实|真实.*手机号/.test(key);
}

function addressField(key: string): boolean {
  return /address(?:es)?$/i.test(key.replace(/[_\s-]/g, '')) || /地址/.test(key);
}

function redactNested(value: unknown, actionParams = false, key = ''): unknown {
  if (typeof value === 'string') {
    if (['run_id', 'conversation_id', 'goal_id', 'task_id', 'tool_call_id', 'pending_task_ids',
      'superseded_by', 'superseded_proposals'].includes(key) && opaqueUuid(value)) return value;
    return redactTextInternal(value, actionParams && addressField(key));
  }
  if (typeof value === 'number') {
    const text = String(value);
    const redacted = redactText(text);
    return redacted === text ? value : redacted;
  }
  if (Array.isArray(value)) return value.map(item => redactNested(item, actionParams, key));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value)
      .filter(([name]) => !internalField(name))
      .map(([name, item]) => [redactText(name), redactNested(item, actionParams, name)]));
  }
  return value;
}

export function redactValue(value: unknown): unknown {
  return redactNested(value);
}

/** Model action params use the same address exception as machine action events. */
export function redactActionParams(value: unknown): unknown {
  return redactNested(value, true);
}

function redactPayload(type: EventType, payload: Params): Params {
  return Object.fromEntries(Object.entries(payload)
    .filter(([name]) => !internalField(name))
    .map(([name, value]) => {
      const actionParams = (type === 'side_effect' && name === 'params')
        || ((type === 'tool_request' || type === 'tool_result') && name === 'input');
      return [redactText(name), redactNested(value, actionParams, name)];
    }));
}

function nonempty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const parts = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!parts || !Number.isFinite(Date.parse(value))) return false;
  const [year, month, day, hour, minute, second] = parts.slice(1, 7).map(Number);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return month >= 1 && month <= 12 && day >= 1 && day <= days[month - 1]
    && hour <= 23 && minute <= 59 && second <= 59;
}

function safeRunId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 128
    && /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/.test(value)
    && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value);
}

function invalid(type: string, field: string): never {
  throw new Error(`EVENT_INVALID_FIELD:${type}:${field}`);
}

function validateRawText({ type, actor, payload }: Pick<DemoEvent, 'type' | 'actor' | 'payload'>): void {
  if (Object.hasOwn(payload, 'raw_text') &&
    (type !== 'agent_message' || actor !== 'agent' || typeof payload.raw_text !== 'string')) {
    invalid(type, 'raw_text');
  }
}

const ACTORS: readonly Actor[] = ['user', 'agent', 'agent_seat', 'system'];
const CHECKS = ['身份', '归属', '状态', '规则', '风控', '阶段', '确认', '审核', '幂等'];
const STATES = ['待补充', '待确认', '待审核', '已提交', '已完成', '已取消', '阻断'];

export function validateEvent(event: DemoEvent): void {
  if (!event || typeof event !== 'object' || Array.isArray(event)) invalid('unknown', 'event');
  const type = event.type;
  if (typeof type !== 'string' || !(EVENT_TYPES as readonly string[]).includes(type)) invalid(String(type), 'type');
  if (!safeRunId(event.run_id)) invalid(type, 'run_id');
  if (!nonempty(event.conversation_id)) invalid(type, 'conversation_id');
  if (!Number.isSafeInteger(event.seq) || event.seq < 1) invalid(type, 'seq');
  if (!isTimestamp(event.ts)) invalid(type, 'ts');
  if (!(ACTORS as readonly unknown[]).includes(event.actor)) invalid(type, 'actor');
  for (const key of ['goal_id', 'task_id', 'tool_call_id'] as const) {
    if (!Object.hasOwn(event, key) || (event[key] !== null && !nonempty(event[key]))) invalid(type, key);
  }
  if (!event.payload || typeof event.payload !== 'object' || Array.isArray(event.payload)) invalid(type, 'payload');
  validateRawText(event);
  const payload = event.payload;
  // Historical queue events predate queue numbers; only the writer requires them.
  const missing = requiredFields(type as EventType).filter(field =>
    !(type === 'queue_enter' && ['position', 'eta_minutes'].includes(field) && !Object.hasOwn(payload, field))
    && (!Object.hasOwn(payload, field) || (payload[field] == null && !(type === 'review_request' && field === 'seat_id'))));
  if (type === 'tool_result' && payload.output == null && payload.error_code == null) missing.push('output_or_error_code');
  if (missing.length) throw new Error(`EVENT_REQUIRED_FIELDS:${type}:${missing.join(',')}`);

  const needStrings = (...fields: string[]) => {
    for (const field of fields) if (!nonempty(payload[field])) invalid(type, field);
  };
  const needAssociation = (...fields: ('goal_id' | 'task_id' | 'tool_call_id')[]) => {
    for (const field of fields) if (!nonempty(event[field])) invalid(type, field);
  };
  switch (type) {
    case 'address_bound':
      if (event.actor !== 'system') invalid(type, 'actor');
      needAssociation('goal_id', 'task_id', 'tool_call_id');
      if (!['verbatim', 'whitespace_restored'].includes(payload.rule as string)) invalid(type, 'rule');
      if (Object.keys(payload).some(key => key !== 'rule')) invalid(type, 'payload');
      break;
    case 'phantom_card_blocked':
      if (event.actor !== 'system') invalid(type, 'actor');
      if (!['no_card', 'order_mismatch', 'limit'].includes(payload.reason as string)) invalid(type, 'reason');
      if (Object.keys(payload).some(key => key !== 'reason')) invalid(type, 'payload');
      break;
    case 'consent_text_ignored':
      if (event.actor !== 'system') invalid(type, 'actor');
      for (const key of ['goal_id', 'task_id', 'tool_call_id'] as const) if (event[key] !== null) invalid(type, key);
      if (!['confirm', 'ambiguous_agree'].includes(payload.category as string)) invalid(type, 'category');
      if (!Array.isArray(payload.pending_task_ids) || payload.pending_task_ids.some(id => !nonempty(id) || (!opaqueUuid(id) && redactText(id) !== id))
        || new Set(payload.pending_task_ids).size !== payload.pending_task_ids.length) invalid(type, 'pending_task_ids');
      break;
    case 'tool_retry':
      if (event.actor !== 'system') invalid(type, 'actor');
      needAssociation('goal_id', 'tool_call_id');
      if (event.task_id !== null) invalid(type, 'task_id');
      needStrings('tool', 'error_code');
      if (!Number.isSafeInteger(payload.attempt) || ![2, 3].includes(payload.attempt as number)) invalid(type, 'attempt');
      break;
    case 'consent_unbound':
      if (!['no_proposal', 'not_displayed', 'multiple_displayed'].includes(payload.reason as string)) invalid(type, 'reason');
      break;
    case 'proposal_superseded':
      needAssociation('goal_id', 'task_id');
      needStrings('task_id', 'action', 'superseded_by');
      if (payload.task_id !== event.task_id) invalid(type, 'task_id');
      break;
    case 'user_message': case 'agent_message': case 'chain_panel':
      needStrings('text');
      break;
    case 'tool_request': case 'tool_result':
      needAssociation('goal_id', 'tool_call_id');
      needStrings('tool_name');
      if (!payload.input || typeof payload.input !== 'object' || Array.isArray(payload.input)) invalid(type, 'input');
      if (type === 'tool_result') {
        if (Object.hasOwn(payload, 'output') && payload.output == null) invalid(type, 'output');
        if (payload.error_code != null && !nonempty(payload.error_code)) invalid(type, 'error_code');
      }
      break;
    case 'check_result':
      needAssociation('goal_id', 'tool_call_id');
      needStrings('check', 'rule_id');
      if (!CHECKS.includes(payload.check as string)) invalid(type, 'check');
      if (typeof payload.result !== 'boolean') invalid(type, 'result');
      break;
    case 'confirm_request': case 'user_confirm': case 'user_cancel':
    case 'review_request': case 'review_decision': case 'task_state':
      needAssociation('goal_id', 'task_id');
      needStrings('task_id');
      if (payload.task_id !== event.task_id) invalid(type, 'task_id');
      if (type === 'task_state') {
        if (!STATES.includes(payload.state as string)) invalid(type, 'state');
        break;
      }
      needStrings('action', 'params_hash');
      if (type === 'review_request') {
        needStrings('reason');
        if (payload.decision !== '待审核') invalid(type, 'decision');
        if (payload.seat_id !== null) invalid(type, 'seat_id');
      } else if (type === 'review_decision') {
        needStrings('reason', 'seat_id');
        if (payload.decision !== '通过' && payload.decision !== '拒绝') invalid(type, 'decision');
      }
      break;
    case 'takeover': case 'handback':
      needStrings('seat_id');
      if (type === 'handback' && !['已提交', '已完成', '阻断'].includes(payload.terminal_state as string)) invalid(type, 'terminal_state');
      break;
    case 'queue_enter':
      if (event.actor !== 'system') invalid(type, 'actor');
      needStrings('queue', 'reason');
      if (Object.hasOwn(payload, 'position') && (!Number.isSafeInteger(payload.position) || (payload.position as number) < 0)) invalid(type, 'position');
      if (Object.hasOwn(payload, 'eta_minutes') && (typeof payload.eta_minutes !== 'number' || !Number.isFinite(payload.eta_minutes) || payload.eta_minutes < 0)) invalid(type, 'eta_minutes');
      if (!['普通', 'R5 专岗', '审核'].includes(payload.queue as string)) invalid(type, 'queue');
      if (payload.queue === '审核') needAssociation('goal_id', 'task_id');
      break;
    case 'side_effect':
      needAssociation('goal_id', 'task_id', 'tool_call_id');
      needStrings('action', 'target', 'params_hash');
      if (!payload.params || typeof payload.params !== 'object' || Array.isArray(payload.params)) invalid(type, 'params');
      if (payload.actor !== event.actor) invalid(type, 'actor');
      if (typeof payload.success !== 'boolean') invalid(type, 'success');
      if (payload.task_id !== undefined && payload.task_id !== event.task_id) invalid(type, 'task_id');
      break;
    case 'handoff_summary': {
      needStrings('summary');
      if (!SUMMARY_HEADINGS.every(heading => (payload.summary as string).includes(heading))) invalid(type, 'summary');
      if (!isTimestamp(payload.handoff_at) || Date.parse(payload.handoff_at) > Date.parse(event.ts)) invalid(type, 'handoff_at');
      const refs = payload['引用seq'];
      if (!Array.isArray(refs) || refs.some(seq => !Number.isSafeInteger(seq) || seq < 1 || seq >= event.seq)) invalid(type, '引用seq');
      break;
    }
    case 'model_error':
      needStrings('error_class');
      if (typeof payload.elapsed_ms !== 'number' || !Number.isFinite(payload.elapsed_ms) || payload.elapsed_ms < 0) invalid(type, 'elapsed_ms');
      if (!Number.isSafeInteger(payload.retry_seq) || (payload.retry_seq as number) < 0) invalid(type, 'retry_seq');
      break;
  }
}

export class EventLog {
  readonly runId: string;
  readonly conversationId: string;
  readonly path: string | null;
  readonly #history: DemoEvent[] = [];
  #seq = 0;

  constructor(runId: string, conversationId: string, directory: string | null = join(DEMO_ROOT, 'runs')) {
    if (!safeRunId(runId)) invalid('log', 'run_id');
    if (!nonempty(conversationId)) invalid('log', 'conversation_id');
    if ((!opaqueUuid(runId) && redactText(runId) !== runId) || (!opaqueUuid(conversationId) && redactText(conversationId) !== conversationId)) invalid('log', 'identifier');
    this.runId = runId;
    this.conversationId = conversationId;
    if (directory === null) { this.path = null; return; }
    mkdirSync(directory, { recursive: true });
    this.path = join(directory, `${runId}.jsonl`);
    writeFileSync(this.path, '', { encoding: 'utf8', flag: 'wx' });
  }

  get events(): DemoEvent[] {
    return structuredClone(this.#history);
  }

  append(input: EventInput): DemoEvent {
    if (!input || !input.payload || typeof input.payload !== 'object' || Array.isArray(input.payload)) invalid(String(input?.type), 'payload');
    // Check the input before redaction or JSON serialization can change its type or omit the field.
    validateRawText(input);
    const type = input.type;
    if (type === 'queue_enter') {
      const missing = requiredFields(type).filter(field => !Object.hasOwn(input.payload, field) || input.payload[field] == null);
      if (missing.length) throw new Error(`EVENT_REQUIRED_FIELDS:${type}:${missing.join(',')}`);
    }
    if (type === 'consent_text_ignored' && Array.isArray(input.payload.pending_task_ids)) {
      for (const id of input.payload.pending_task_ids) {
        if (typeof id === 'string' && !opaqueUuid(id) && redactText(id) !== id) invalid(type, 'pending_task_ids');
      }
    }
    const handoffAt = type === 'handoff_summary' && isTimestamp(input.payload.handoff_at)
      ? Date.parse(input.payload.handoff_at) : 0;
    const last = this.#history[this.#history.length - 1];
    const ts = new Date(Math.max(Date.now(), last ? Date.parse(last.ts) : 0, handoffAt)).toISOString();
    const event: DemoEvent = {
      run_id: this.runId, conversation_id: this.conversationId, seq: this.#seq + 1, ts,
      actor: input.actor, type, goal_id: input.goal_id ?? null, task_id: input.task_id ?? null,
      tool_call_id: input.tool_call_id ?? null, payload: redactPayload(type, input.payload),
    };
    for (const id of [event.run_id, event.conversation_id, event.goal_id, event.task_id, event.tool_call_id]) {
      if (typeof id === 'string' && !opaqueUuid(id) && redactText(id) !== id) invalid(String(type), 'identifier');
    }
    const line = JSON.stringify(event);
    const snapshot = JSON.parse(line) as DemoEvent;
    validateEvent(snapshot);
    if (snapshot.type === 'handoff_summary') {
      const cutoff = Date.parse(snapshot.payload.handoff_at as string);
      for (const ref of snapshot.payload['引用seq'] as number[]) {
        const cited = this.#history[ref - 1];
        if (!cited || cited.seq !== ref || Date.parse(cited.ts) >= cutoff) invalid(type, '引用seq');
      }
    }
    if (redactSecret(line) !== line) throw new Error('EVENT_REDACTION_INCOMPLETE');
    if (this.path !== null) appendFileSync(this.path, `${line}\n`, 'utf8');
    this.#seq = snapshot.seq;
    this.#history.push(snapshot);
    return structuredClone(snapshot);
  }

  appendText(actor: Actor, type: Extract<EventType, 'user_message' | 'agent_message' | 'chain_panel'>, text: string, ids: Partial<Pick<EventInput, 'goal_id' | 'task_id' | 'tool_call_id'>> = {}): DemoEvent {
    return this.append({ actor, type, ...ids, payload: { text } });
  }

  static read(path: string): DemoEvent[] {
    const text = readFileSync(path, 'utf8').trim();
    return text ? text.split('\n').map(line => JSON.parse(line) as DemoEvent) : [];
  }
}
