import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Params, Phase } from '../shared/contracts.ts';
import type { MockState, Order } from './mock-data.ts';

export type ActionRow = {
  action_id: string; intent: string; action: string; tool: string;
  risk: `R${0 | 1 | 2 | 3 | 4 | 5}` | null;
  capability: `L${0 | 1 | 2 | 3 | 4 | 5}` | null;
  earliest_phase: number; requires_confirmation: boolean; requires_identity?: boolean; system_only?: boolean;
  review_if: string[]; r5: boolean; post_state: string | null; lower_phase_action_id?: string; lower_phase_operation?: string; source: string;
};

type MatrixFile = { version: string; rows: ActionRow[] };
const matrix = JSON.parse(readFileSync(new URL('../config/action-matrix.json', import.meta.url), 'utf8')) as MatrixFile;
export const ACTION_MATRIX = matrix.rows;

export function row(actionId: string): ActionRow {
  const found = ACTION_MATRIX.find(item => item.action_id === actionId);
  if (!found) throw new Error(`MATRIX_ACTION_NOT_FOUND:${actionId}`);
  return found;
}
export function rowByTool(tool: string): ActionRow[] { return ACTION_MATRIX.filter(item => item.tool === tool); }
export function capabilityNumber(value: string | null): number { return value === null ? 0 : Number(value.slice(1)); }
export function riskNumber(value: string | null): number { return value === null ? 0 : Number(value.slice(1)); }
export function phaseAllows(action: ActionRow, phase: Phase): boolean {
  return !action.r5 && (action.system_only === true || capabilityNumber(action.capability) <= phase);
}
export function paramsHash(params: Params): string { return createHash('sha256').update(stableStringify(params)).digest('hex'); }

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  return `{${Object.keys(value as Record<string, unknown>).sort().map(key => `${JSON.stringify(key)}:${stableStringify((value as Record<string, unknown>)[key])}`).join(',')}}`;
}

export type ResolvedAction = { action: ActionRow; tool: string; params: Params };

// These are exact tool/operation pairs, not model-supplied action IDs or risk labels.
const operations: Record<string, Record<string, string>> = {
  T01: { query: 'get_product_info' }, T02: { query: 'get_inventory' },
  T03: { query: 'get_price' }, T04: { query: 'get_delivery' },
  T05: { query: 'get_order', modify_delivery_time: 'modify_delivery_time', modify_shipped_address: 'modify_shipped_address', unlock_risk_order: 'unlock_risk_order' },
  T06: { query: 'get_payment', refund: 'execute_refund', price_protect: 'price_protect_payout' },
  T07: { query: 'get_logistics', contact: 'get_logistics_contact' },
  T08: { query: 'check_after_sale_rule' },
  T09: { query: 'get_after_sale', create_refund: 'create_refund_application', create_reissue: 'create_reissue_application', create_exchange: 'create_exchange_application', create_repair: 'create_repair_application', write_return_tracking: 'write_return_tracking', modify_after_sale: 'modify_after_sale' },
  T10: { query: 'check_risk' }, T11: { query: 'get_coupon', issue_compensation_coupon: 'issue_compensation_coupon', issue_coupon: 'issue_compensation_coupon' },
  T12: { query: 'get_member' },
  T13: { query: 'get_invoice', create: 'create_invoice_application', modify_tax_restricted_invoice: 'modify_tax_restricted_invoice' },
  T14: { create_ticket: 'create_ticket', create_privacy_request: 'create_privacy_request', delete_personal_data: 'delete_personal_data', issue_exception_compensation: 'issue_exception_compensation', legal_or_regulatory_response: 'legal_or_regulatory_response', legal_commitment: 'legal_or_regulatory_response', compensation_commitment: 'legal_or_regulatory_response', close_complaint: 'close_complaint', close_appeal: 'close_complaint', resolve_data_conflict: 'resolve_data_conflict' },
  T15: { verify: 'verify_identity', delete_account: 'delete_account', modify_real_name: 'modify_real_name', rebind_phone: 'modify_real_name', bypass_security: 'bypass_security', unlock_risk_user: 'unlock_risk_order' },
  T16: { query: 'recognize_emotion' }, T17: { query: 'route_human', route: 'route_human' }, T18: { query: 'query_business_rule' },
};

// A read may contain only its documented query inputs; otherwise a write disguised as
// a query could be silently discarded instead of being rejected by the entry point.
const readFields: Record<string, string[]> = {
  T01: ['sku', 'SKU'], T02: ['sku', 'SKU'], T03: ['sku', 'SKU'], T04: ['sku', 'SKU', 'region', 'area'],
  T05: ['order_id'], T06: ['order_id'], T07: ['order_id', 'tracking_no'],
  T08: ['order_id', 'after_sale_id', 'action'], T09: ['order_id', 'after_sale_id'],
  T10: ['order_id', 'user_id'], T11: ['user_id', 'coupon_id'], T12: ['user_id'],
  T13: ['order_id'], T15: ['user_id'], T16: ['text'], T17: ['queue', 'priority'], T18: ['category', 'rule'],
};

export function orderForParams(state: MockState, input: Params): Order | undefined {
  const matches: (Order | undefined)[] = [];
  if (typeof input.order_id === 'string') matches.push(state.orders[input.order_id]);
  if (typeof input.after_sale_id === 'string') matches.push(Object.values(state.orders).find(order => order.after_sale_id === input.after_sale_id));
  if (typeof input.tracking_no === 'string' && input.operation !== 'write_return_tracking') {
    const orderId = input.tracking_no === 'SF1234567890' ? 'SO-D' : input.tracking_no === 'YT5550001111' ? 'SO-G' : '';
    matches.push(state.orders[orderId]);
  }
  const order = matches[0];
  return order && matches.every(match => match === order) ? order : undefined;
}

function accountAction(input: Params): string | null {
  const sensitive = ['phone', 'mobile', 'phone_number', 'mobile_phone', 'mobile_number', 'new_phone', 'new_mobile', 'real_name', 'name', 'id_card', 'id_number', 'identity_number', '身份证', '手机号', '实名', '姓名'];
  const allowed = ['nickname', '昵称', 'email', '邮箱', 'avatar'];
  const containsSensitive = (value: unknown): boolean => {
    if (value === null || typeof value !== 'object') return false;
    return Object.entries(value).some(([key, item]) => sensitive.includes(key)
      || (['field', 'type', 'target', 'account_field'].includes(key) && typeof item === 'string' && sensitive.includes(item))
      || (key === 'fields' && Array.isArray(item) && item.some(field => typeof field === 'string' && sensitive.includes(field)))
      || containsSensitive(item));
  };
  if (containsSensitive(input)) return 'modify_real_name';
  return typeof input.field === 'string' && allowed.includes(input.field) ? 'modify_account' : null;
}

function hasConflict(state: MockState, order: Order | undefined): boolean {
  return state.user.data_conflict === true || state.user.risk_rule_ids.includes(4)
    || order?.data_conflict === true || order?.risk_rule_ids?.includes(4) === true;
}

export function resolveAction(toolName: string, input: Params, state: MockState): ResolvedAction | null {
  if (!Object.hasOwn(operations, toolName)) return null;
  const choices = operations[toolName];
  const operation = input.operation === undefined ? (toolName === 'T15' ? 'verify' : 'query') : input.operation;
  if (typeof operation !== 'string') return null;
  if (toolName === 'T17' && input.queue !== undefined && input.queue !== '普通') return null;
  const order = orderForParams(state, input);
  const conflict = hasConflict(state, order)
    || (typeof input.order_id === 'string' && hasConflict(state, state.orders[input.order_id]))
    || (typeof input.after_sale_id === 'string' && hasConflict(state, Object.values(state.orders).find(item => item.after_sale_id === input.after_sale_id)));
  if (((toolName === 'T05' && operation === 'modify_address') || (toolName === 'T13' && operation === 'modify') || (toolName === 'T15' && operation === 'modify_account')) && conflict) {
    return { action: row('resolve_data_conflict'), tool: toolName, params: { ...input, operation } };
  }
  let actionId = Object.hasOwn(choices, operation) ? choices[operation] : undefined;
  if (toolName === 'T05' && operation === 'cancel') {
    actionId = order?.status === '未支付' ? 'cancel_unpaid_order' : 'cancel_paid_unshipped_order';
  } else if (toolName === 'T05' && operation === 'modify_address') {
    if (!order) return null;
    if (order.status.includes('未发货')) actionId = 'modify_unshipped_address';
    else if (order.status.includes('已发货') || order.status.includes('已签收')) actionId = 'modify_shipped_address';
    else return null;
  } else if (toolName === 'T13' && operation === 'modify') {
    if (!order) return null;
    const status = order.invoice_status ?? '';
    if (status && status !== '未开发票' && !status.includes('已认证抵扣') && !status.includes('受税务限制') && order.invoice_restricted !== true) return null;
    actionId = status.includes('已认证抵扣') || status.includes('受税务限制') || order.invoice_restricted === true
      ? 'modify_tax_restricted_invoice' : 'modify_invoice';
  } else if (toolName === 'T15' && operation === 'modify_account') {
    actionId = accountAction(input) ?? undefined;
  }
  if (!actionId) return null;
  const action = row(actionId);
  if (riskNumber(action.risk) <= 1 && !action.r5) {
    const allowed = readFields[toolName] ?? [];
    if (Object.keys(input).some(key => key !== 'operation' && !allowed.includes(key))) return null;
  } else if (conflict) {
    actionId = 'resolve_data_conflict';
  }
  return { action: row(actionId), tool: toolName, params: { ...input, operation } };
}

export type ReviewContext = { threshold: number; riskRuleHit?: boolean; dataConflict?: boolean; state?: MockState };
export function reviewReasons(action: ActionRow, params: Params, context: ReviewContext): string[] {
  const reasons: string[] = [];
  const order = context.state ? orderForParams(context.state, params) : undefined;
  const user = context.state?.user;
  for (const predicate of action.review_if) {
    if (predicate === 'refund_amount_gt_threshold' && Number(order?.refundable_amount ?? params.amount) > context.threshold) reasons.push(predicate);
    if (predicate === 'order_amount_gt_threshold' && Number(order?.paid_amount) > context.threshold) reasons.push(predicate);
    if (predicate === 'address_already_changed' && Number(order?.address_change_count ?? 0) >= 1) reasons.push(predicate);
    if (predicate === 'price_protect_already_used' && Number(order?.price_protect_count ?? 0) >= 1) reasons.push(predicate);
    if (predicate === 'price_protect_amount_abnormal' && order?.price_protect_amount !== undefined && params.amount !== undefined && Number(params.amount) !== order.price_protect_amount) reasons.push(predicate);
    if (predicate === 'compensation_amount_gt_10pct' && order && Number(params.amount) > order.paid_amount * 0.1) reasons.push(predicate);
    if (predicate === 'daily_compensation_already_used' && Number(user?.compensation_count_today ?? 0) >= 1) reasons.push(predicate);
    if (predicate === 'risk_rule_2_3_5_to_10') {
      const ids = new Set([...(user?.risk_rule_ids ?? []), ...(order?.risk_rule_ids ?? [])]);
      if ((user?.refund_count_30d ?? 0) > 3) ids.add(2);
      for (const id of [2, 3, 5, 6, 7, 8, 9, 10]) if (ids.has(id)) reasons.push(`prd_5_4_${id}`);
      if (context.riskRuleHit || user?.risk_rule_hit) reasons.push('t10_risk_hit');
    }
    if (predicate === 'r5_specialist') reasons.push(predicate);
  }
  return reasons;
}
