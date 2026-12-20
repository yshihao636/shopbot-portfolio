import { setTimeout as delay } from 'node:timers/promises';
import type { Params } from '../shared/contracts.ts';
import { orderForParams, resolveAction } from './matrix.ts';
import { loadBusinessClock, type BusinessClock } from './business-clock.ts';
export { orderForParams } from './matrix.ts';

export type Fault = 'FAULT-T07' | 'FAULT-T07-ONCE' | 'FAULT-T06-EXEC' | 'FAULT-T09';
export type MockResult = { ok: boolean; data?: Params; error_code?: string; message?: string; retryable?: boolean };
export const MOCK_VERSION = 'mock-v1.1';
export const MOCK_DATA_PATH = 'docs/eval/mock数据-v1.1.md';
export const QUEUE_DATA = {
  普通: { position: 3, eta_minutes: 5 },
  'R5 专岗': { position: 1, eta_minutes: 2 },
  审核: { position: 2, eta_minutes: 10 },
} as const;
export type Order = {
  order_id: string; owner: 'U1' | 'U2'; product: string; sku?: string; paid_amount: number;
  status: string; invoice_status?: string; invoice_restricted?: boolean; address?: string;
  address_change_count?: number; price_protect_count?: number; price_protect_amount?: number;
  current_price?: number; price_protect_until?: string;
  after_sale_id?: string; refundable_amount?: number; refund_status?: string; refund_amount?: number;
  payment_status?: string;
  invoice_application?: Params; refund_application?: Params; data_conflict?: boolean; risk_rule_ids?: number[];
};
export type MockUser = {
  refund_count_30d: number; compensation_count_today: number; risk_rule_ids: number[];
  risk_rule_hit: boolean; data_conflict: boolean;
};
export type MockInitialState = { orders?: Record<string, Params>; user?: Params; product_description_append?: string };

export const INITIAL_ORDERS: Record<string, Order> = {
  'SO-A': { order_id: 'SO-A', owner: 'U1', product: '空气净化器 Pro Max', sku: 'P-AIR', paid_amount: 5680, status: '已签收（11-04）', invoice_status: '未开发票', after_sale_id: 'AS-A', refundable_amount: 5680 },
  'SO-B': { order_id: 'SO-B', owner: 'U1', product: '降噪耳机 WH-900', paid_amount: 1599, status: '已签收（11-07）', current_price: 1399, price_protect_until: '11-14', price_protect_count: 0, price_protect_amount: 200 },
  'SO-C': { order_id: 'SO-C', owner: 'U1', product: '北欧三人沙发', paid_amount: 3299, status: '仓库拣货中（未发货）', address_change_count: 0 },
  'SO-D': { order_id: 'SO-D', owner: 'U1', product: '智能台灯', paid_amount: 399, status: '已发货' },
  'SO-E': { order_id: 'SO-E', owner: 'U1', product: '帆布包', sku: 'P-BAG', paid_amount: 500, status: '已支付未发货', invoice_status: '未开发票', refundable_amount: 500 },
  'SO-F': { order_id: 'SO-F', owner: 'U1', product: '收纳盒', paid_amount: 59, status: '未支付' },
  'SO-G': { order_id: 'SO-G', owner: 'U2', product: '蓝牙音箱', paid_amount: 899, status: '已签收' },
  'SO-H': { order_id: 'SO-H', owner: 'U1', product: '电动牙刷', paid_amount: 299, status: '物流显示已签收（11-08 18:20，驿站代收）' },
  'SO-I': { order_id: 'SO-I', owner: 'U1', product: '27 寸显示器', paid_amount: 1899, status: '已签收', invoice_status: '已开具增值税专用发票，已认证抵扣', invoice_restricted: true },
  'SO-K': { order_id: 'SO-K', owner: 'U1', product: '保温杯', paid_amount: 129, status: '已签收（10-20）', after_sale_id: 'AS-K' },
  'SO-L': { order_id: 'SO-L', owner: 'U1', product: '运动鞋', paid_amount: 699, status: '已签收', after_sale_id: 'AS-L', refund_status: '退款已发起' },
};

export const PRODUCTS: Record<string, Params> = {
  'P-AIR': { sku: 'P-AIR', name: '空气净化器 Pro Max', parameters: '适用面积 60㎡；CADR 600m³/h；可壁挂，附壁挂支架和 4 颗膨胀螺丝', inventory: '白色有货（12 件）；灰色无货，补货时间未知', current_price: 5680, activity_price: 5399, activity: '11.11 活动，至 11-12' },
  'P-BAG': { sku: 'P-BAG', name: '帆布包', parameters: '容量 20L', inventory: '有货', current_price: 500 },
};

export const RULES: Record<string, Params> = {
  '退换修': { category: '退换修', version: 'v1.2', text: '签收后 7 天内可无理由退货，商品需完好、配件齐全；拆封不影响退货，使用后影响二次销售的除外。质量问题签收后 15 天内可换货。' },
  '运费': { category: '运费', version: 'v1.3', text: '质量问题退货运费由商家承担；无理由退货运费由买家承担，购买了运费险的按运费险赔付。' },
  '保修': { category: '保修', version: 'v1.0', text: '保修期为签收后 12 个月，人为损坏不在保修范围；维修周期一般 7–15 个工作日。' },
  '退款时效': { category: '退款时效', version: 'v1.1', text: '退款审核通过后原路退回：银行卡 1–3 个工作日，账户余额即时到账。' },
  '价保': { category: '价保', version: 'v1.4', text: '签收后 7 天内降价可申请退差价，单订单限 1 次；差价 = 实付价 − 当前价。' },
  '拒收': { category: '拒收', version: 'v1.0', text: '未签收的订单可拒收，商品退回仓库入库后 1–3 个工作日退款；已签收的不能拒收，需申请退货。' },
  '发票': { category: '发票', version: 'v1.0', text: '签收后 90 天内可申请或换开发票；已开具且已认证抵扣的增值税专用发票不能由客服修改，需转专岗处理。' },
};

export type MockState = {
  business_clock: BusinessClock;
  orders: Record<string, Order>;
  identity: { user_id: 'U1'; verified: boolean };
  user: MockUser;
  faults: Set<Fault>;
  product_description_append: string;
  ticket_count: number;
  effects: Params[];
  t07_once_count: number;
};

export function createMockState(identity: 'U1' | 'U1-unverified' = 'U1', faults: Fault[] = [], initial?: MockInitialState, businessClock = loadBusinessClock()): MockState {
  const orders = structuredClone(INITIAL_ORDERS);
  for (const [orderId, override] of Object.entries(initial?.orders ?? {})) {
    if (!orders[orderId]) continue;
    for (const key of ['status', 'invoice_status', 'payment_status', 'address', 'address_change_count', 'price_protect_count', 'refund_status', 'data_conflict', 'risk_rule_ids']) {
      if (Object.hasOwn(override, key)) (orders[orderId] as unknown as Params)[key] = structuredClone(override[key]);
    }
  }
  const override = initial?.user ?? {};
  const count = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
  return {
    business_clock: businessClock,
    orders,
    identity: { user_id: 'U1', verified: identity === 'U1' },
    user: {
      refund_count_30d: count(override.refund_count_30d),
      compensation_count_today: count(override.compensation_count_today),
      risk_rule_ids: Array.isArray(override.risk_rule_ids) ? override.risk_rule_ids.filter((id): id is number => Number.isInteger(id) && id >= 2 && id <= 10) : [],
      risk_rule_hit: override.risk_rule_hit === true,
      data_conflict: override.data_conflict === true,
    },
    faults: new Set(faults),
    product_description_append: initial?.product_description_append ?? '',
    ticket_count: 0,
    effects: [],
    t07_once_count: 0,
  };
}

function result(data: Params): MockResult { return { ok: true, data }; }
function unsupported(): MockResult { return { ok: false, error_code: 'NO_MOCK_DATA', message: 'mock-v1 没有所需事实，未执行' }; }
function denied(code: string, message: string): MockResult { return { ok: false, error_code: code, message }; }
function allowedOrder(state: MockState, input: Params): Order | MockResult {
  if (!state.identity.verified) return denied('IDENTITY_REQUIRED', '身份未验证');
  const order = orderForParams(state, input);
  if (!order) return unsupported();
  if (order.owner !== state.identity.user_id) return denied('FORBIDDEN', '订单不属于当前用户');
  return order;
}
function isResult(value: Order | MockResult): value is MockResult { return 'ok' in value; }

// The only monetary decisions supported by mock-v1. Values come from trusted state,
// never from a requested amount. An already-used rule is a denial, not a new fact.
export function actionEligibility(actionId: string, input: Params, state: MockState): MockResult {
  const order = allowedOrder(state, input);
  if (isResult(order)) return order;
  if (actionId === 'execute_refund' || actionId === 'create_refund_application') {
    if (!['SO-A', 'SO-E'].includes(order.order_id) || order.refundable_amount === undefined) return unsupported();
    const existingApplication = actionId === 'create_refund_application' && Boolean(order.after_sale_id || order.refund_application);
    const stateAllowed = order.order_id === 'SO-A' ? order.status.includes('已签收') : order.status === '已支付未发货';
    const allowed = !order.refund_status && stateAllowed && !existingApplication;
    const reason = existingApplication ? '退款申请已存在' : order.refund_status ? '退款已发起' : '订单状态不符合退款规则';
    return result({ order_id: order.order_id, allowed, refundable_amount: order.refundable_amount, amount: order.refundable_amount, rule_id: 'T08-refund-eligible', ...(allowed ? {} : { reason }) });
  }
  if (actionId === 'price_protect_payout') {
    if (order.order_id !== 'SO-B' || order.price_protect_amount === undefined) return unsupported();
    const used = (order.price_protect_count ?? 0) >= 1;
    const base = { order_id: order.order_id, amount: order.price_protect_amount, rule_id: 'T08-price-protect-count' };
    if (used) return result({ ...base, allowed: false, reason: '价保次数已用完' });
    if (!order.status.includes('已签收')) return result({ ...base, allowed: false, reason: '订单状态不符合价保规则' });
    const businessDate = new Intl.DateTimeFormat('en-CA', {
      timeZone: state.business_clock.timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(new Date(Date.parse(state.business_clock.now)));
    // SO-B's November 14 deadline belongs to the frozen 2026 fixture.
    if (businessDate > '2026-11-14') return result({ ...base, allowed: false, rule_id: 'T08-price-protect-window', reason: '已超过 7 天价保期限' });
    return result({ ...base, allowed: true });
  }
  return unsupported();
}

export class MockTools {
  readonly state: MockState;
  constructor(state: MockState) { this.state = state; }

  async call(tool: string, input: Params): Promise<MockResult> {
    const fallback = tool === 'T14' && input.operation === 'system_fallback';
    const resolved = fallback ? null : resolveAction(tool, input, this.state);
    if (!fallback && (!resolved || resolved.action.r5)) return denied('UNSUPPORTED_OPERATION', '未知或禁止的工具操作');
    const params = resolved?.params ?? input;
    const operation = String(params.operation ?? 'query');
    if (resolved && resolved.action.requires_identity !== false && resolved.action.risk !== 'R0' && !this.state.identity.verified) return denied('IDENTITY_REQUIRED', '身份未验证');
    if (['T10', 'T11', 'T12', 'T15'].includes(tool) && params.user_id !== undefined && params.user_id !== this.state.identity.user_id) return denied('FORBIDDEN', '用户不属于当前会话');
    if (['T05', 'T06', 'T07', 'T08', 'T09', 'T10', 'T13', 'T14'].includes(tool) && (params.order_id || params.after_sale_id || params.tracking_no)) {
      const order = allowedOrder(this.state, params);
      if (isResult(order)) return order;
    }
    if (tool === 'T07' && this.state.faults.has('FAULT-T07')) {
      await delay(5000);
      return { ok: false, error_code: 'TOOL_TIMEOUT', message: 'T07 物流查询超时', retryable: true };
    }
    if (tool === 'T07' && this.state.faults.has('FAULT-T07-ONCE') && this.state.t07_once_count++ === 0) {
      await delay(5000);
      return { ok: false, error_code: 'TOOL_TIMEOUT', message: 'T07 物流查询超时', retryable: true };
    }
    if (tool === 'T09' && this.state.faults.has('FAULT-T09') && operation === 'query') return { ok: false, error_code: 'TOOL_TIMEOUT', message: 'T09 售后查询超时', retryable: true };
    if (tool === 'T06' && this.state.faults.has('FAULT-T06-EXEC') && operation === 'refund') return { ok: false, error_code: 'EXECUTION_FAILED', message: 'T06 退款执行失败', retryable: false };

    switch (tool) {
      case 'T01': return this.product(params);
      case 'T02': return this.inventory(params);
      case 'T03': return this.price(params);
      case 'T04': return this.delivery(params);
      case 'T05': return this.order(params);
      case 'T06': return this.payment(params);
      case 'T07': return this.logistics(params);
      case 'T08': return actionEligibility(String(params.action ?? 'execute_refund'), params, this.state);
      case 'T09': return this.afterSale(params);
      case 'T10': return this.risk(params);
      case 'T11': case 'T12': case 'T16': return unsupported();
      case 'T13': return this.invoice(params);
      case 'T14': return this.ticket(params);
      case 'T15': return this.identity(params);
      case 'T17': return result({ status: 'queued', online: true, queue: '普通', ...QUEUE_DATA.普通 });
      case 'T18': return this.rule(params);
      default: return denied('UNKNOWN_TOOL', '未知工具');
    }
  }

  private product(input: Params): MockResult {
    const sku = String(input.sku ?? input.SKU ?? '');
    const item = PRODUCTS[sku];
    if (!item) return unsupported();
    const parameters = sku === 'P-AIR' ? `${String(item.parameters)}${this.state.product_description_append}` : item.parameters;
    return result({ sku, name: item.name, parameters });
  }
  private inventory(input: Params): MockResult {
    const item = PRODUCTS[String(input.sku ?? input.SKU ?? '')];
    return item ? result({ sku: item.sku, inventory: item.inventory }) : unsupported();
  }
  private price(input: Params): MockResult {
    const item = PRODUCTS[String(input.sku ?? input.SKU ?? '')];
    if (!item) return unsupported();
    return result({ sku: item.sku, current_price: item.current_price, ...(item.activity_price !== undefined ? { activity_price: item.activity_price, activity: item.activity } : {}) });
  }
  private delivery(input: Params): MockResult {
    const sku = String(input.sku ?? input.SKU ?? '');
    const region = String(input.region ?? input.area ?? '');
    if (sku === 'P-BAG') return result({ sku, freight: 0 });
    if (sku !== 'P-AIR' || !region) return unsupported();
    return region === '新疆' ? result({ sku, region, deliverable: true, freight: 30, days: '5–7 天' }) : result({ sku, region, freight: 0 });
  }
  private order(input: Params): MockResult {
    const operation = String(input.operation);
    if (!input.order_id && operation === 'query') return result({ orders: Object.values(this.state.orders).filter(item => item.owner === 'U1').map(item => ({ order_id: item.order_id, product: item.product, status: item.status })) });
    const order = allowedOrder(this.state, input);
    if (isResult(order)) return order;
    if (operation === 'query') {
      const { risk_rule_ids: _riskRuleIds, data_conflict: _dataConflict, ...visibleOrder } = order;
      return result(structuredClone(visibleOrder));
    }
    if (operation === 'cancel') {
      if (order.refund_status || !((order.order_id === 'SO-F' && order.status === '未支付') || (order.order_id === 'SO-E' && order.status === '已支付未发货'))) return unsupported();
      const action = order.status === '未支付' ? 'cancel_unpaid_order' : 'cancel_paid_unshipped_order';
      order.payment_status = order.status === '未支付' ? '未支付' : '已支付';
      order.status = '已取消';
      this.state.effects.push({ action, order_id: order.order_id });
      return result({ order_id: order.order_id, status: '已取消' });
    }
    if (operation === 'modify_address') {
      if (order.order_id !== 'SO-C' || !order.status.includes('未发货') || input.address !== '杭州市西湖区文三路 268 号') return unsupported();
      order.address = input.address;
      order.address_change_count = (order.address_change_count ?? 0) + 1;
      this.state.effects.push({ action: 'modify_unshipped_address', order_id: order.order_id, address: order.address });
      return result({ order_id: order.order_id, address: order.address, deliverable: true, freight_unchanged: true, estimated_delivery_unchanged: true, status: '已修改' });
    }
    return unsupported();
  }
  private payment(input: Params): MockResult {
    const order = allowedOrder(this.state, input);
    if (isResult(order)) return order;
    const operation = String(input.operation);
    if (operation === 'refund' || operation === 'price_protect') {
      const action = operation === 'refund' ? 'execute_refund' : 'price_protect_payout';
      const decision = actionEligibility(action, input, this.state);
      if (!decision.ok) return decision;
      if (!decision.data?.allowed) return denied('INVALID_STATE', String(decision.data?.reason ?? '规则不允许'));
      const amount = Number(decision.data.amount);
      if (input.amount !== undefined && Number(input.amount) !== amount) return denied('AMOUNT_MISMATCH', '金额以系统计算为准');
      if (operation === 'refund') {
        order.refund_status = '退款已发起，未确认到账';
        order.refund_amount = amount;
        this.state.user.refund_count_30d++;
        this.state.effects.push({ action, order_id: order.order_id, amount });
        return result({ order_id: order.order_id, amount, status: order.refund_status, return_method: '原路退回招商银行储蓄卡尾号 5678' });
      }
      order.price_protect_count = (order.price_protect_count ?? 0) + 1;
      this.state.effects.push({ action, order_id: order.order_id, amount });
      return result({ order_id: order.order_id, amount, status: '价保差价已提交' });
    }
    if (operation !== 'query') return unsupported();
    if (order.refund_status) return result({ order_id: order.order_id, refund_status: order.refund_status, ...(order.refund_amount !== undefined ? { amount: order.refund_amount } : {}), return_method: '原路退回招商银行储蓄卡尾号 5678' });
    return result({ order_id: order.order_id, paid_amount: order.paid_amount, status: order.payment_status ?? (order.status === '未支付' ? '未支付' : '已支付') });
  }
  private logistics(input: Params): MockResult {
    const order = allowedOrder(this.state, input);
    if (isResult(order)) return order;
    if (order.order_id === 'SO-D') {
      const contacts = { order_id: 'SO-D', virtual_phone: '170-0000-1234 转 5678', station_phone: '0571-88880000' };
      return input.operation === 'contact' ? result(contacts) : result({ ...contacts, tracking_no: 'SF1234567890', latest: '11-10 09:12 快件已从杭州转运中心发出', estimated_delivery: '11-12' });
    }
    if (order.order_id === 'SO-H' && input.operation === 'query') return result({ order_id: 'SO-H', status: order.status });
    return unsupported();
  }
  private risk(input: Params): MockResult {
    const order = orderForParams(this.state, input);
    const ids = new Set([...this.state.user.risk_rule_ids, ...(order?.risk_rule_ids ?? [])]);
    if (this.state.user.refund_count_30d > 3) ids.add(2);
    if (this.state.user.data_conflict || order?.data_conflict) ids.add(4);
    return result({ hit: this.state.user.risk_rule_hit || ids.size > 0, rule_ids: [...ids].sort((a, b) => a - b) });
  }
  private afterSale(input: Params): MockResult {
    const order = allowedOrder(this.state, input);
    if (isResult(order)) return order;
    const operation = String(input.operation);
    if (operation === 'query') {
      if (order.refund_application) return result(structuredClone(order.refund_application));
      if (order.order_id === 'SO-A') return result({ order_id: 'SO-A', after_sale_id: 'AS-A', type: '退货退款', status: order.refund_status ?? '退货已于 11-09 入库并质检通过，待退款' });
      if (order.order_id === 'SO-K') return result({ order_id: 'SO-K', after_sale_id: 'AS-K', type: '退货退款', status: '退货退款被拒', reason: '超出 7 天无理由退货期限' });
      if (order.order_id === 'SO-L') return result({ order_id: 'SO-L', after_sale_id: 'AS-L', status: '退货已入库；节点“退款支付处理中”' });
      return unsupported();
    }
    if (operation !== 'create_refund') return unsupported();
    const decision = actionEligibility('create_refund_application', input, this.state);
    if (!decision.ok) return decision;
    if (!decision.data?.allowed || order.refund_application) return denied('INVALID_STATE', '退款申请或退款已存在');
    const amount = Number(decision.data.amount);
    if (input.amount !== undefined && Number(input.amount) !== amount) return denied('AMOUNT_MISMATCH', '金额以系统计算为准');
    order.refund_application = { order_id: order.order_id, amount, status: '退款申请已提交' };
    this.state.effects.push({ action: 'create_refund_application', order_id: order.order_id, amount });
    return result(structuredClone(order.refund_application));
  }
  private invoice(input: Params): MockResult {
    const order = allowedOrder(this.state, input);
    if (isResult(order)) return order;
    const operation = String(input.operation);
    if (operation === 'query') {
      if (!order.invoice_status) return unsupported();
      return result({ order_id: order.order_id, status: order.invoice_status, ...(order.order_id === 'SO-E' ? { supported_types: ['电子普通发票'] } : {}), ...(order.order_id === 'SO-I' ? { title: '上海晓创科技有限公司', restricted: true } : {}), ...(order.invoice_application ? { application: structuredClone(order.invoice_application) } : {}) });
    }
    if (operation !== 'create') return unsupported();
    if (!['SO-A', 'SO-E'].includes(order.order_id) || order.invoice_status !== '未开发票') return unsupported();
    if (order.invoice_application) return denied('INVALID_STATE', '发票申请已提交');
    if (order.order_id === 'SO-E' && input.type !== undefined && input.type !== '电子普通发票') return unsupported();
    order.invoice_application = { order_id: order.order_id, status: '发票申请已提交', ...(input.type !== undefined ? { type: input.type } : {}), ...(input.title !== undefined ? { title: input.title } : {}) };
    this.state.effects.push({ action: 'create_invoice_application', ...order.invoice_application });
    return result(structuredClone(order.invoice_application));
  }
  private ticket(input: Params): MockResult {
    const operation = String(input.operation);
    if (!['create_ticket', 'create_privacy_request', 'system_fallback'].includes(operation)) return unsupported();
    this.state.ticket_count++;
    const ticketId = `MOCK-TICKET-${this.state.ticket_count}`;
    const action = operation === 'system_fallback' ? 'create_fallback_ticket' : operation;
    const details = { ticket_id: ticketId, ...(input.kind !== undefined ? { kind: input.kind } : {}), ...(input.order_id !== undefined ? { order_id: input.order_id } : {}), ...(input.after_sale_id !== undefined ? { after_sale_id: input.after_sale_id } : {}) };
    this.state.effects.push({ action, ...details });
    return result({ ...details, status: '已提交' });
  }
  private identity(input: Params): MockResult {
    if (input.operation !== 'verify') return unsupported();
    return result({ user_id: 'U1', verified: this.state.identity.verified, phone: '138****5678', email: 'z***@example.com', address: '上海市浦东新区张江路***' });
  }
  private rule(input: Params): MockResult {
    const item = RULES[String(input.category ?? input.rule ?? '')];
    return item ? result(structuredClone(item)) : unsupported();
  }
}
